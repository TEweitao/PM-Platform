/**
 * @module server/modules/dashboard
 * @description 可编排总览驾驶舱核心引擎：
 * 1. 多视图布局持久化 CRUD；
 * 2. 统一指标聚合 API（为 8 类预设组件提供受标段 Scope 严格过滤的数据）；
 * 3. Agent 智能编排器（启用 AI 网关时调用大模型生成合规结构化 JSON，未启用时走本地意图兜底规则，均经 Zod 强校验）。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_DASHBOARD_LAYOUT,
  DashboardLayoutSchema,
  DashboardWidgetSchema,
  QUERY_ENTITY_CATALOG,
  WIDGET_CATALOG,
  buildLocalFallbackLayout,
  buildLocalFallbackWidget,
  calcRatePercent,
  isUnitCompleted,
  round2,
  toSafeNumber,
  type DashboardLayout,
  type DashboardWidgetConfig,
  type DashboardWidgetType,
  type ProjectSettings,
  type WidgetQueryResult,
  type WidgetQuerySpec,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { checkUserRateLimit, inspectPromptSecurity } from '../core/ai-guard.js';
import { collectProjectAlerts } from '../core/notify.js';
import { executeWidgetQuery } from './dashboard-query.js';
import { computeSectionPrepayMap } from './settlement.js';
import { computeScheduleCurve } from './planning.js';

export function registerDashboardRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 获取项目下全部总览视图与预设组件目录 */
  app.get('/api/v1/projects/:projectId/dashboards', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<{
      id: string;
      name: string;
      description: string;
      is_default: number;
      layout_json: string;
      updated_at: string;
    }>('SELECT id, name, description, is_default, layout_json, updated_at FROM project_dashboards WHERE project_id = ? ORDER BY is_default DESC, updated_at DESC', [
      projectId,
    ]);

    return {
      ok: true,
      data: {
        views: rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          isDefault: Boolean(r.is_default),
          layout: JSON.parse(r.layout_json || '{}') as DashboardLayout,
          updatedAt: r.updated_at,
        })),
        catalog: WIDGET_CATALOG,
      },
    };
  });

  /** 保存或新建总览视图布局 */
  app.post('/api/v1/projects/:projectId/dashboards', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      id?: string;
      name: string;
      description?: string;
      isDefault?: boolean;
      layout: unknown;
    };
    const parsedLayout = DashboardLayoutSchema.safeParse(b.layout);
    if (!parsedLayout.success) {
      return reply.code(400).send({
        ok: false,
        code: 'INVALID_LAYOUT',
        msg: `看板布局结构非法: ${parsedLayout.error.issues[0]?.message || ''}`,
      });
    }
    if (!b.name?.trim()) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '视图名称不能为空' });
    }

    const id = b.id || crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.transaction(async (tx) => {
      if (b.isDefault) {
        await tx.run('UPDATE project_dashboards SET is_default = 0 WHERE project_id = ?', [projectId]);
      }
      await tx.run(
        `INSERT INTO project_dashboards (id, project_id, name, description, is_default, layout_json, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           is_default = excluded.is_default,
           layout_json = excluded.layout_json,
           updated_at = excluded.updated_at`,
        [
          id,
          projectId,
          b.name.trim(),
          b.description || '',
          b.isDefault ? 1 : 0,
          JSON.stringify(parsedLayout.data),
          auth.user.id,
          now,
        ],
      );
    });

    return { ok: true, data: { id, layout: parsedLayout.data } };
  });

  /** 删除总览视图（禁止删除最后一个视图） */
  app.delete('/api/v1/projects/:projectId/dashboards/:viewId', async (req, reply) => {
    const { projectId, viewId } = req.params as { projectId: string; viewId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'write');
    if (!auth) return;
    const cnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM project_dashboards WHERE project_id = ?', [
      projectId,
    ]);
    if (Number(cnt?.cnt ?? 0) <= 1) {
      return reply.code(400).send({ ok: false, code: 'LAST_VIEW', msg: '至少需保留一套总览视图' });
    }
    await ctx.db.run('DELETE FROM project_dashboards WHERE id = ? AND project_id = ?', [viewId, projectId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 统一聚合总览指标数据包（支撑所有 8 类预设组件实时渲染，严格按标段 Scope 裁剪） */
  app.get('/api/v1/projects/:projectId/dashboards/metrics', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const proj = await ctx.db.queryOne<{ name: string; planned_start_date: string; planned_end_date: string; settings_json: string }>(
      'SELECT name, planned_start_date, planned_end_date, settings_json FROM projects WHERE id = ?',
      [projectId],
    );
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
    const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };

    const [allSections, allUnits, allBaselines, allMonths, allMilestones, alerts, prepayMap, scheduleCurve] = await Promise.all([
      ctx.db.query<Record<string, unknown>>('SELECT * FROM sections WHERE project_id = ? ORDER BY code ASC', [projectId]),
      ctx.db.query<Record<string, unknown>>('SELECT * FROM work_units WHERE project_id = ?', [projectId]),
      ctx.db.query<Record<string, unknown>>(
        `SELECT bl.*, b.category FROM boq_section_baselines bl
         INNER JOIN boq_items b ON b.id = bl.boq_item_id WHERE bl.project_id = ?`,
        [projectId],
      ),
      ctx.db.query<Record<string, unknown>>(
        "SELECT * FROM settlement_months WHERE project_id = ? AND settle_type = '实际' AND status = '已入账' ORDER BY month ASC",
        [projectId],
      ),
      ctx.db.query<Record<string, unknown>>('SELECT * FROM milestones WHERE project_id = ?', [projectId]),
      collectProjectAlerts(ctx.db, projectId, auth.access.sectionScopes),
      computeSectionPrepayMap(ctx, projectId, rates, auth.access.sectionScopes),
      computeScheduleCurve(ctx, projectId, auth.access.sectionScopes),
    ]);

    const sections = allSections.filter((s) => ctx.rbac.isSectionAllowed(auth.access, String(s.id)));
    const units = allUnits.filter((u) => ctx.rbac.isSectionAllowed(auth.access, u.section_id ? String(u.section_id) : null));
    const baselines = allBaselines.filter((b) => ctx.rbac.isSectionAllowed(auth.access, String(b.section_id)));
    const months = allMonths.filter((m) => ctx.rbac.isSectionAllowed(auth.access, String(m.section_id)));
    const milestones = allMilestones.filter((m) => ctx.rbac.isSectionAllowed(auth.access, String(m.section_id)));

    const totalUnits = units.length;
    const completedUnits = units.filter((u) => isUnitCompleted(String(u.current_stage), completedStages)).length;
    const totalContract = round2(
      sections.filter((s) => s.section_type === '施工').reduce((sum, s) => sum + toSafeNumber(s.contract_amount), 0),
    );
    const totalOutputFromQty = round2(
      baselines.reduce((sum, b) => sum + toSafeNumber(b.completed_qty) * toSafeNumber(b.unit_price), 0),
    );
    const totalSettledOutput = round2(months.reduce((sum, m) => sum + toSafeNumber(m.output_value), 0));
    const effectiveOutput = totalOutputFromQty > 0 ? totalOutputFromQty : totalSettledOutput;
    const totalSettledPay = round2(months.reduce((sum, m) => sum + toSafeNumber(m.actual_pay), 0));

    // 按标段聚合
    const sectionMetrics = sections.map((s) => {
      const sid = String(s.id);
      const secUnits = units.filter((u) => u.section_id === sid);
      const secDone = secUnits.filter((u) => isUnitCompleted(String(u.current_stage), completedStages)).length;
      const secOut = round2(
        baselines
          .filter((b) => b.section_id === sid)
          .reduce((sum, b) => sum + toSafeNumber(b.completed_qty) * toSafeNumber(b.unit_price), 0),
      );
      const pre = prepayMap[sid];
      return {
        sectionId: sid,
        code: String(s.code),
        name: String(s.name),
        contractor: String(s.contractor || ''),
        unitTotal: secUnits.length,
        unitDone: secDone,
        unitRate: calcRatePercent(secDone, secUnits.length),
        contractAmount: toSafeNumber(s.contract_amount),
        outputValue: secOut,
        contractRate: calcRatePercent(secOut, toSafeNumber(s.contract_amount)),
        prepayTotal: pre?.total ?? 0,
        prepayUsed: pre?.used ?? 0,
        prepayRate: calcRatePercent(pre?.used ?? 0, pre?.total ?? 0),
        plannedStartDate: String(s.planned_start_date || proj?.planned_start_date || ''),
        plannedEndDate: String(s.planned_end_date || proj?.planned_end_date || ''),
      };
    });

    // 清单专业类别金额占比
    const catMap = new Map<string, number>();
    for (const b of baselines) {
      const cat = String(b.category || '其他');
      catMap.set(cat, round2((catMap.get(cat) || 0) + toSafeNumber(b.baseline_qty) * toSafeNumber(b.unit_price)));
    }
    const categoryShare = Array.from(catMap.entries()).map(([label, value]) => ({ label, value }));

    // 阶段分布 & 区域分布
    const stageMap = new Map<string, number>();
    const regionMap = new Map<string, number>();
    for (const u of units) {
      const st = String(u.current_stage || '未开工');
      stageMap.set(st, (stageMap.get(st) || 0) + 1);
      const reg = String(u.region || '未分区');
      regionMap.set(reg, (regionMap.get(reg) || 0) + 1);
    }

    // 月度趋势
    const monthAgg = new Map<string, { outputValue: number; actualPay: number }>();
    for (const m of months) {
      const mk = String(m.month);
      const cur = monthAgg.get(mk) || { outputValue: 0, actualPay: 0 };
      cur.outputValue = round2(cur.outputValue + toSafeNumber(m.output_value));
      cur.actualPay = round2(cur.actualPay + toSafeNumber(m.actual_pay));
      monthAgg.set(mk, cur);
    }

    // 重点作业单元甘特数据（最多展示前 20 条有计划日期的单元）
    const unitGantt = units
      .filter((u) => u.planned_start_date || u.planned_end_date)
      .slice(0, 20)
      .map((u) => ({
        code: String(u.code),
        name: String(u.name),
        stage: String(u.current_stage),
        done: isUnitCompleted(String(u.current_stage), completedStages),
        startDate: String(u.planned_start_date || proj?.planned_start_date || ''),
        endDate: String(u.planned_end_date || proj?.planned_end_date || ''),
      }));

    return {
      ok: true,
      data: {
        kpis: {
          unit_completion: {
            value: calcRatePercent(completedUnits, totalUnits),
            unit: '%',
            sub: `${completedUnits} / ${totalUnits} ${settings.unitLabel || '单元'}`,
          },
          contract_progress: {
            value: calcRatePercent(effectiveOutput, totalContract),
            unit: '%',
            sub: `合同总额 ¥${totalContract.toLocaleString('zh-CN')}`,
          },
          total_output_value: {
            value: effectiveOutput,
            unit: '元',
            sub: `结算确认 ¥${totalSettledOutput.toLocaleString('zh-CN')}`,
          },
          total_settled_pay: {
            value: totalSettledPay,
            unit: '元',
            sub: `累计 ${months.length} 笔已入账`,
          },
          alert_count: {
            value: alerts.length,
            unit: '项',
            sub: `逾期 ${alerts.filter((a) => a.level === 'overdue').length} 项`,
          },
        },
        sectionMetrics,
        categoryShare,
        stageDistribution: Array.from(stageMap.entries()).map(([label, value]) => ({ label, value })),
        regionDistribution: Array.from(regionMap.entries()).map(([label, value]) => ({ label, value })),
        monthlyTrend: Array.from(monthAgg.entries()).map(([month, v]) => ({ month, ...v })),
        unitGantt,
        scheduleCurve,
        milestones,
        alerts,
      },
    };
  });

  /** 获取当前项目可用的动态查询目录（7大实体 + 项目自身自定义字段）及9类视觉表达 */
  app.get('/api/v1/projects/:projectId/dashboards/schema', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;

    // 把项目自身的自定义字段注入对应实体的可用分组/筛选目录
    const entities = QUERY_ENTITY_CATALOG.map((meta) => {
      const cloned = structuredClone(meta);
      if (meta.entity === 'work_units' && settings.unitFields?.length) {
        for (const f of settings.unitFields) {
          cloned.groupFields.push({ key: `extra:${f.key}`, label: `[自定义] ${f.label}` });
          cloned.filterFields.push({ key: `extra:${f.key}`, label: `[自定义] ${f.label}` });
          if (f.type === 'number' || f.type === 'money') {
            cloned.numericFields.push({ key: `extra:${f.key}`, label: `[自定义] ${f.label}` });
          }
        }
      }
      if (meta.entity === 'boq_items' && settings.boqFields?.length) {
        for (const f of settings.boqFields) {
          cloned.groupFields.push({ key: `extra:${f.key}`, label: `[自定义] ${f.label}` });
          cloned.filterFields.push({ key: `extra:${f.key}`, label: `[自定义] ${f.label}` });
          if (f.type === 'number' || f.type === 'money') {
            cloned.numericFields.push({ key: `extra:${f.key}`, label: `[自定义] ${f.label}` });
          }
        }
      }
      return cloned;
    });

    return {
      ok: true,
      data: {
        entities,
        widgets: WIDGET_CATALOG,
        unitFields: settings.unitFields || [],
        boqFields: settings.boqFields || [],
      },
    };
  });

  /** 批量或单张执行自定义口径卡片查询（严格按当前用户标段 Scope 裁剪） */
  app.post('/api/v1/projects/:projectId/dashboards/query', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;

    const b = (req.body || {}) as {
      widgets?: Array<{ id: string; type?: DashboardWidgetType; query: WidgetQuerySpec }>;
      query?: WidgetQuerySpec;
      type?: DashboardWidgetType;
    };

    if (b.query) {
      const result = await executeWidgetQuery(ctx, projectId, auth.access, settings, b.query, b.type);
      return { ok: true, data: { result } };
    }

    const list = Array.isArray(b.widgets) ? b.widgets : [];
    const results: Record<string, WidgetQueryResult> = {};
    for (const item of list) {
      if (!item?.id || !item?.query) continue;
      results[item.id] = await executeWidgetQuery(ctx, projectId, auth.access, settings, item.query, item.type);
    }
    return { ok: true, data: { results } };
  });

  /**
   * Agent 智能创建卡片 / 编排整页视图：
   * - mode = 'add_widget'：根据自然语言生成一张带自定义口径 query + 表达 visual 的新卡片（可追加到现有看板）；
   * - mode = 'replace_layout'：生成整套多卡片总览视图；
   * - 启用外部 AI 网关时携带项目真实的 unitFields/boqFields 与实体目录请求 LLM，未启用或超时自动走本地规则引擎。
   */
  app.post('/api/v1/projects/:projectId/dashboards/agent-compose', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      prompt?: string;
      mode?: 'add_widget' | 'replace_layout';
      currentLayout?: DashboardLayout;
    };
    const prompt = String(b.prompt || '').trim();
    const composeMode = b.mode === 'add_widget' ? 'add_widget' : 'replace_layout';
    if (!prompt) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请输入视图编排指令' });

    const proj = await ctx.db.queryOne<{ name: string; settings_json: string }>(
      'SELECT name, settings_json FROM projects WHERE id = ?',
      [projectId],
    );
    const rate = checkUserRateLimit(auth.user.id, 'dashboard_agent', 20);
    if (!rate.allowed) {
      return reply.code(429).send({
        ok: false,
        code: 'RATE_LIMITED',
        msg: `看板编排请求过于频繁，请在 ${rate.retryAfterSec} 秒后重试`,
      });
    }
    const guard = inspectPromptSecurity(prompt, proj?.name);
    if (!guard.allowed) {
      return reply.code(400).send({
        ok: false,
        code: 'PROMPT_BLOCKED',
        msg: guard.refusalReply,
      });
    }
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    if (settings.agent && settings.agent.dashboardAgentEnabled === false) {
      return reply.code(403).send({ ok: false, code: 'PROJECT_AGENT_DISABLED', msg: '本项目已关闭总览看板 Agent 编排' });
    }
    const unitLabel = settings.unitLabel || '作业单元';
    const aiCfg = await ctx.configCenter.getConfig('ai');
    const startMs = Date.now();
    const useDashOverride = Boolean(aiCfg.dashboardModel?.enabled && aiCfg.dashboardModel.model);
    const targetBaseUrl = useDashOverride && aiCfg.dashboardModel.baseUrl ? aiCfg.dashboardModel.baseUrl : aiCfg.baseUrl;
    const targetApiKey = useDashOverride && aiCfg.dashboardModel.apiKey ? aiCfg.dashboardModel.apiKey : aiCfg.apiKey;
    const targetModel = useDashOverride ? aiCfg.dashboardModel.model : aiCfg.model;

    let engineMode: 'llm' | 'local_fallback' = 'local_fallback';
    let explanation = '已基于本地智能语义规则生成（支持自定义字段筛选分组与 9 类图形表达）。';
    let widget: DashboardWidgetConfig | undefined;
    let layout: DashboardLayout | undefined;

    if (composeMode === 'add_widget') {
      widget = buildLocalFallbackWidget(prompt, {
        unitLabel,
        unitFields: settings.unitFields,
        boqFields: settings.boqFields,
      });
    } else {
      layout = buildLocalFallbackLayout(prompt, unitLabel);
    }

    if (aiCfg.enabled && targetBaseUrl && targetApiKey) {
      const customMeta = {
        unitFields: settings.unitFields || [],
        boqFields: settings.boqFields || [],
      };
      const systemPrompt = [
        '你是工程项目管理平台的总览看板架构 Agent。',
        composeMode === 'add_widget'
          ? '请严格输出合法 JSON：{"explanation":"说明","widget":{"id":"w_ai_1","type":"...","title":"...","colSpan":6,"tone":"brand","query":{...},"visual":{...}}}'
          : '请严格输出合法 JSON：{"explanation":"说明","layout":{"version":1,"widgets":[...]}}',
        `当前项目：${proj?.name || ''}，作业单元称呼：${unitLabel}。`,
        `本项目自定义字段：${JSON.stringify(customMeta)}（筛选或分组自定义字段时使用 "extra:<key>"）。`,
        `可查询数据实体目录：${JSON.stringify(QUERY_ENTITY_CATALOG)}`,
        `9类视觉表达组件：${JSON.stringify(WIDGET_CATALOG)}`,
        'visual 可选属性：{"orientation":"horizontal"|"vertical","donut":true|false,"area":true|false,"targetValue":数字}。',
      ].join('\n');

      try {
        const res = await fetch(`${targetBaseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${targetApiKey}` },
          body: JSON.stringify({
            model: targetModel,
            temperature: aiCfg.temperature ?? 0.2,
            messages: [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: `用户需求：${prompt}`,
              },
            ],
          }),
          signal: AbortSignal.timeout(aiCfg.timeoutMs || 35000),
        });
        if (res.ok) {
          const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
          const rawText = j.choices?.[0]?.message?.content || '';
          const jsonMatch = rawText.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const candidate = JSON.parse(jsonMatch[0]) as { explanation?: string; widget?: unknown; layout?: unknown };
            if (composeMode === 'add_widget' && candidate.widget) {
              const vw = DashboardWidgetSchema.safeParse(candidate.widget);
              if (vw.success) {
                widget = vw.data;
                engineMode = 'llm';
                explanation = candidate.explanation || `已通过 [${aiCfg.providerName}] 创建定制看板卡片。`;
              }
            } else if (composeMode === 'replace_layout') {
              const vl = DashboardLayoutSchema.safeParse(candidate.layout ?? candidate);
              if (vl.success) {
                layout = vl.data;
                engineMode = 'llm';
                explanation = candidate.explanation || `已通过 [${aiCfg.providerName}] 智能生成整页视图。`;
              }
            }
          }
        }
      } catch {
        // AI 网关异常时自动安全降级至本地规则引擎
      }
    }

    try {
      await ctx.db.run(
        `INSERT INTO ai_call_logs (id, project_id, user_id, scene, mode, model, tools_json, duration_ms, ok, error_msg, created_at)
         VALUES (?, ?, ?, 'dashboard_compose', ?, ?, ?, ?, 1, '', ?)`,
        [
          crypto.randomUUID(),
          projectId,
          auth.user.id,
          engineMode,
          engineMode === 'llm' ? targetModel : 'local-rules',
          JSON.stringify([composeMode]),
          Date.now() - startMs,
          nowTimestamp(),
        ],
      );
    } catch {
      // 忽略监控写入异常
    }

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'AGENT_COMPOSE',
      resourceType: 'dashboard',
      summary: `使用 [${engineMode}/${composeMode}] 编排总览：${prompt.slice(0, 60)}`,
    });

    return { ok: true, data: { mode: engineMode, composeMode, explanation, widget, layout } };
  });
}
