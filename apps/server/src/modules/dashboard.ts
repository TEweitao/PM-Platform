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
  WIDGET_CATALOG,
  buildLocalFallbackLayout,
  calcRatePercent,
  isUnitCompleted,
  round2,
  toSafeNumber,
  type DashboardLayout,
  type ProjectSettings,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { collectProjectAlerts } from '../core/notify.js';
import { computeSectionPrepayMap } from './settlement.js';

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

    const [allSections, allUnits, allBaselines, allMonths, allMilestones, alerts, prepayMap] = await Promise.all([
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
        milestones,
        alerts,
      },
    };
  });

  /**
   * Agent 智能创建/排布总览视图：
   * - 若系统配置中心启用了 AI 网关，则携带项目元信息与 WIDGET_CATALOG 向 LLM 请求生成结构化 Layout JSON；
   * - 若未启用或 LLM 响应格式不合规，自动安全降级至本地意图解析引擎；
   * - 所有输出结果严格通过 DashboardLayoutSchema (Zod) 校验后返回给前端预览，由用户确认保存。
   */
  app.post('/api/v1/projects/:projectId/dashboards/agent-compose', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'write');
    if (!auth) return;

    const b = (req.body || {}) as { prompt?: string; currentLayout?: DashboardLayout };
    const prompt = String(b.prompt || '').trim();
    if (!prompt) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请输入视图编排指令' });

    const proj = await ctx.db.queryOne<{ name: string; settings_json: string }>(
      'SELECT name, settings_json FROM projects WHERE id = ?',
      [projectId],
    );
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const unitLabel = settings.unitLabel || '作业单元';
    const aiCfg = await ctx.configCenter.getConfig('ai');

    let mode: 'llm' | 'local_fallback' = 'local_fallback';
    let explanation = '已基于本地智能规则解析器生成看板布局（未配置外部 AI 网关时自动启用）。';
    let layout: DashboardLayout = buildLocalFallbackLayout(prompt, unitLabel);

    if (aiCfg.enabled && aiCfg.baseUrl && aiCfg.apiKey) {
      const systemPrompt = [
        '你是工程项目管理平台的总览视图编排 Agent。',
        '请严格输出合法的 JSON 对象（禁止任何 Markdown 代码块或多余文字），结构为 {"title":"视图建议名","explanation":"简短中文排布说明","layout":{"version":1,"widgets":[...]}}。',
        `当前项目名称：${proj?.name || ''}，作业单元称呼：${unitLabel}。`,
        `可用的预设组件与指标目录（仅允许使用下列 type 与 metricKey）：${JSON.stringify(WIDGET_CATALOG)}`,
        '约束：colSpan 仅允许 3, 4, 6, 8, 12；每个 widget 必须有唯一 id、type、title、colSpan、metricKey。',
      ].join('\n');

      try {
        const res = await fetch(`${aiCfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${aiCfg.apiKey}` },
          body: JSON.stringify({
            model: aiCfg.model,
            temperature: 0.2,
            messages: [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: `用户需求：${prompt}\n当前已有布局参考：${JSON.stringify(b.currentLayout || DEFAULT_DASHBOARD_LAYOUT)}`,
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
            const candidate = JSON.parse(jsonMatch[0]) as { explanation?: string; layout?: unknown };
            const validated = DashboardLayoutSchema.safeParse(candidate.layout ?? candidate);
            if (validated.success) {
              layout = validated.data;
              mode = 'llm';
              explanation = candidate.explanation || `已通过 [${aiCfg.providerName}] 智能生成看板布局。`;
            }
          }
        }
      } catch {
        // AI 网关超时或解析失败时无缝降级至本地规则引擎，保证可用性
      }
    }

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'AGENT_COMPOSE',
      resourceType: 'dashboard',
      summary: `使用 [${mode}] 编排总览视图：${prompt.slice(0, 60)}`,
    });

    return { ok: true, data: { mode, explanation, layout } };
  });
}
