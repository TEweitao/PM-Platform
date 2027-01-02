/**
 * @module server/modules/planning
 * @description 通用施工规划与分类分析引擎（零行业硬编码）：
 * 1. 可配置权重难度评分与滚动计划生成；
 * 2. 工序/班组排期模型、许可自动解冻检测、插件化天气顺延与历史效率反推校准；
 * 3. 计划批次管理（激活/归档/删除/重置）；
 * 4. 通用自定义维度分类汇总看板与汇报大纲导出；
 * 5. 三轨序时进度警戒线计算（计划基准 / 实际累计 / 时间消耗警戒线）。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  BUILTIN_PLANNING_SKILLS,
  PlanningDraftSchema,
  createDefaultPlanningConfig,
  getBuiltinSkillPreset,
  isUnitCompleted,
  round2,
  toSafeNumber,
  type DifficultyFactorDef,
  type PlanBatchRecord,
  type PlanItemRecord,
  type PlanLevel,
  type PlanPredecessor,
  type ProjectAccessContext,
  type PlanningDraftSpec,
  type PlanningMethod,
  type PlanningMethodParams,
  type ProjectSettings,
  type ScheduleCurvePayload,
  type ScheduleCurvePoint,
  type TaskReadinessResult,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { inspectPromptSecurity } from '../core/ai-guard.js';
import { fetchProjectWeatherForecast } from './weather.js';
import {
  buildLocalSkillDraft,
  buildProjectPlanningProfile,
  computeCpmSchedule,
  evaluateProjectReadiness,
  listProjectPlanningSkills,
  resolveMethodParams,
} from './planning-engine.js';

function safeJson<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw) as T;
  } catch {
    // 忽略脏 JSON
  }
  return fallback;
}

const VALID_PLANNING_METHODS: PlanningMethod[] = ['cpm_wbs', 'flow_section', 'parallel_batch', 'milestone_pull'];
const VALID_PLAN_LEVELS: PlanLevel[] = ['master', 'phase', 'rolling'];

/**
 * 对 LLM 输出的施工规划草案进行枚举与边界归一化兜底，
 * 避免模型输出 "CPM" 等简称或缺失可选默认字段导致 Zod 校验失败而静默回退。
 */
export function normalizeLlmPlanningDraft(
  raw: unknown,
  fallback: {
    name: string;
    method: PlanningMethod;
    skillId: string;
    planLevel: PlanLevel;
    startDate: string;
    sectionId?: string;
  },
): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = { ...(raw as Record<string, unknown>) };

  const rawMethod = String(obj.method || '').trim();
  if ((VALID_PLANNING_METHODS as string[]).includes(rawMethod)) {
    obj.method = rawMethod;
  } else if (/flow|流水/i.test(rawMethod)) {
    obj.method = 'flow_section';
  } else if (/parallel|并行|批排/i.test(rawMethod)) {
    obj.method = 'parallel_batch';
  } else if (/pull|倒排|里程碑/i.test(rawMethod)) {
    obj.method = 'milestone_pull';
  } else if (/cpm|wbs|关键路径/i.test(rawMethod)) {
    obj.method = 'cpm_wbs';
  } else {
    obj.method = fallback.method;
  }

  const rawLevel = String(obj.planLevel || '').trim();
  obj.planLevel = (VALID_PLAN_LEVELS as string[]).includes(rawLevel) ? rawLevel : fallback.planLevel;

  const rawSkillId = String(obj.skillId || '').trim();
  obj.skillId = rawSkillId ? rawSkillId.slice(0, 64) : fallback.skillId;

  const rawName = String(obj.name || '').trim();
  obj.name = rawName ? rawName.slice(0, 100) : fallback.name;

  const rawStart = String(obj.startDate || '').trim();
  obj.startDate = /^\d{4}-\d{2}-\d{2}$/.test(rawStart) ? rawStart : fallback.startDate;

  if (obj.sectionId === null || obj.sectionId === '') {
    delete obj.sectionId;
  } else if (obj.sectionId === undefined && fallback.sectionId) {
    obj.sectionId = fallback.sectionId;
  }

  if (obj.targetEndDate === null || obj.targetEndDate === '') {
    delete obj.targetEndDate;
  }

  obj.rationale = String(obj.rationale ?? '').slice(0, 1000);
  obj.risks = Array.isArray(obj.risks)
    ? obj.risks
        .map((r) => String(r || '').trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 12)
    : [];

  if (Array.isArray(obj.tasks)) {
    obj.tasks = obj.tasks.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const t = { ...(item as Record<string, unknown>) };
      const durNum = Math.round(Number(t.durationDays));
      t.durationDays = Number.isFinite(durNum) ? Math.min(Math.max(durNum, 1), 365) : 1;
      const grp = String(t.groupName ?? '').trim();
      t.groupName = grp ? grp.slice(0, 64) : '通用分部';
      if (t.workUnitCode === null || String(t.workUnitCode ?? '').trim() === '') {
        delete t.workUnitCode;
      } else {
        t.workUnitCode = String(t.workUnitCode).trim().slice(0, 64);
      }
      if (t.assignee === null || String(t.assignee ?? '').trim() === '') delete t.assignee;
      if (t.remark === null || String(t.remark ?? '').trim() === '') delete t.remark;
      t.predecessors = Array.isArray(t.predecessors)
        ? t.predecessors
            .filter((p) => p && typeof p === 'object' && !Array.isArray(p))
            .slice(0, 10)
            .map((p) => {
              const pred = p as Record<string, unknown>;
              const pType = String(pred.type || '').trim().toUpperCase();
              const lag = Math.round(Number(pred.lagDays ?? 0));
              return {
                key: String(pred.key || '').trim().slice(0, 64),
                type: pType === 'SS' ? 'SS' : 'FS',
                lagDays: Number.isFinite(lag) ? Math.min(Math.max(lag, -30), 180) : 0,
              };
            })
            .filter((p) => p.key.length > 0)
        : [];
      return t;
    });
  }

  return obj;
}

/** 写入 ai_call_logs 调用监控流水（供 /api/v1/system/ai-stats 聚合规划师调用量、耗时与回退率） */
async function recordPlanningAiLog(
  ctx: AppContext,
  entry: {
    projectId: string;
    userId: string;
    mode: string;
    model: string;
    skillId: string;
    durationMs: number;
    ok: boolean;
    errorMsg?: string;
  },
) {
  try {
    await ctx.db.run(
      `INSERT INTO ai_call_logs (id, project_id, user_id, scene, mode, model, tools_json, duration_ms, ok, error_msg, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        entry.projectId,
        entry.userId,
        'planning',
        entry.mode,
        entry.model,
        JSON.stringify(entry.skillId ? [entry.skillId] : []),
        entry.durationMs,
        entry.ok ? 1 : 0,
        entry.errorMsg || '',
        nowTimestamp(),
      ],
    );
  } catch {
    // 监控记录失败不阻断规划返回
  }
}

function addDays(dateStr: string, days: number): string {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? new Date(`${dateStr}T00:00:00Z`) : new Date();
  base.setUTCDate(base.getUTCDate() + Math.round(days));
  return base.toISOString().slice(0, 10);
}

function diffDays(startStr: string, endStr: string): number {
  const a = Date.parse(`${startStr}T00:00:00Z`);
  const b = Date.parse(`${endStr}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86400000));
}

function isDateValid(d: unknown): d is string {
  return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
}

function getUnitFieldValue(unit: Record<string, unknown>, fieldKey: string): unknown {
  if (fieldKey === 'estimatedAmount') return unit.estimated_amount;
  if (fieldKey === 'drawingCount') {
    const raw = String(unit.drawing_no || '').trim();
    if (!raw) return 0;
    return raw.split(/[,，;；\s]+/).filter(Boolean).length;
  }
  if (fieldKey === 'region') return unit.region;
  if (fieldKey === 'currentStage') return unit.current_stage;
  if (fieldKey.startsWith('extra:')) {
    const extra = safeJson<Record<string, unknown>>(unit.extra_fields_json, {});
    return extra[fieldKey.slice(6)];
  }
  return unit[fieldKey];
}

function scoreUnitsByFactors(
  units: Array<Record<string, unknown>>,
  factors: DifficultyFactorDef[],
): Array<{ unit: Record<string, unknown>; score: number; level: '高' | '中' | '低'; breakdown: Record<string, number> }> {
  const active = factors.length > 0 ? factors : createDefaultPlanningConfig().difficultyFactors;
  const totalWeight = active.reduce((s, f) => s + Math.max(0, Number(f.weight) || 0), 0) || 1;

  // 预计算 numeric 因子的最大值用于归一化
  const maxByKey = new Map<string, number>();
  for (const f of active) {
    if (f.mode === 'numeric') {
      let mx = 0;
      for (const u of units) {
        const v = Math.max(0, toSafeNumber(getUnitFieldValue(u, f.fieldKey)));
        if (v > mx) mx = v;
      }
      maxByKey.set(f.key, mx || 1);
    }
  }

  return units
    .map((u) => {
      let weightedSum = 0;
      const breakdown: Record<string, number> = {};
      for (const f of active) {
        const w = Math.max(0, Number(f.weight) || 0);
        const val = getUnitFieldValue(u, f.fieldKey);
        let rawScore = 0;
        if (f.mode === 'numeric') {
          rawScore = Math.min(100, (Math.max(0, toSafeNumber(val)) / (maxByKey.get(f.key) || 1)) * 100);
        } else if (f.mode === 'non_empty') {
          rawScore = val !== null && val !== undefined && String(val).trim() !== '' && String(val) !== 'false' ? 100 : 0;
        } else if (f.mode === 'match_values') {
          const text = String(val ?? '').trim();
          rawScore = (f.matchValues || []).some((m) => m && text.includes(m)) ? 100 : 0;
        }
        breakdown[f.key] = round2(rawScore);
        weightedSum += rawScore * (w / totalWeight);
      }
      const score = round2(Math.min(100, Math.max(0, weightedSum)));
      const level: '高' | '中' | '低' = score >= 70 ? '高' : score >= 40 ? '中' : '低';
      return { unit: u, score, level, breakdown };
    })
    .sort((a, b) => b.score - a.score || String(a.unit.code).localeCompare(String(b.unit.code)));
}

function getCompletedDate(unit: Record<string, unknown>, completedStages: string[]): string {
  const stageDates = safeJson<Record<string, string>>(unit.stage_dates_json, {});
  for (const st of completedStages) {
    if (isDateValid(stageDates[st])) return stageDates[st];
  }
  const cur = String(unit.current_stage || '');
  if (isDateValid(stageDates[cur])) return stageDates[cur];
  const upd = String(unit.updated_at || '').slice(0, 10);
  return isDateValid(upd) ? upd : new Date().toISOString().slice(0, 10);
}

function getUnitStartDate(unit: Record<string, unknown>, stages: string[]): string {
  const stageDates = safeJson<Record<string, string>>(unit.stage_dates_json, {});
  const ordered = stages.length > 0 ? stages : [];
  for (const st of ordered) {
    if (st === '未开工') continue;
    if (isDateValid(stageDates[st])) return stageDates[st];
  }
  const vals = Object.values(stageDates).filter(isDateValid).sort();
  if (vals.length > 0) return vals[0];
  return isDateValid(unit.planned_start_date) ? String(unit.planned_start_date) : '';
}

function rowToBatch(r: Record<string, unknown>): PlanBatchRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    sectionId: String(r.section_id),
    sectionCode: r.section_code ? String(r.section_code) : undefined,
    sectionName: r.section_name ? String(r.section_name) : undefined,
    name: String(r.name || ''),
    planType: r.plan_type === 'baseline' ? 'baseline' : 'rolling',
    planLevel: (r.plan_level as PlanLevel) || 'phase',
    method: (r.method as PlanningMethod) || 'cpm_wbs',
    skillId: String(r.skill_id || ''),
    baselineVersion: Number(r.baseline_version || 1),
    aiRationale: String(r.ai_rationale || ''),
    status: r.status === 'archived' ? 'archived' : 'active',
    params: safeJson<Record<string, unknown>>(r.params_json, {}),
    unitCount: Number(r.unit_count || 0),
    startDate: String(r.start_date || ''),
    endDate: String(r.end_date || ''),
    createdBy: String(r.created_by || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

function rowToItem(r: Record<string, unknown>): PlanItemRecord {
  const lvl = String(r.difficulty_level || '低');
  const today = new Date().toISOString().slice(0, 10);
  const pEnd = String(r.planned_end_date || '');
  const aPct = toSafeNumber(r.actual_pct);
  const varianceDays = pEnd && aPct < 100 && today > pEnd ? diffDays(pEnd, today) : 0;
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    batchId: String(r.batch_id),
    sectionId: String(r.section_id),
    workUnitId: r.work_unit_id ? String(r.work_unit_id) : '',
    workUnitCode: String(r.work_unit_code || ''),
    workUnitName: String(r.work_unit_name || ''),
    taskKey: String(r.task_key || ''),
    groupName: String(r.group_name || '通用分部'),
    predecessors: safeJson<PlanPredecessor[]>(r.predecessors_json, []),
    isCritical: Number(r.is_critical || 0) === 1,
    totalFloatDays: Number(r.total_float_days || 0),
    actualStartDate: String(r.actual_start_date || ''),
    actualEndDate: String(r.actual_end_date || ''),
    actualPct: aPct,
    varianceDays,
    readiness: safeJson<TaskReadinessResult | undefined>(r.readiness_json, undefined),
    assignee: String(r.assignee || ''),
    difficultyScore: toSafeNumber(r.difficulty_score),
    difficultyLevel: lvl === '高' || lvl === '中' ? lvl : '低',
    seqOrder: Number(r.seq_order || 0),
    plannedStartDate: String(r.planned_start_date || ''),
    plannedEndDate: pEnd,
    plannedDays: Number(r.planned_days || 0),
    remark: String(r.remark || ''),
  };
}

/**
 * 确定性落库一份结构化规划草案（供 planning 路由、AI 助手 commit 与 demo 初始化共用）
 */
export async function applyPlanningDraftInternal(
  ctx: AppContext,
  projectId: string,
  userId: string,
  sectionScopes: string[],
  input: {
    draft: PlanningDraftSpec;
    sectionId?: string;
    lockAsBaseline?: boolean;
    methodParams?: Partial<PlanningMethodParams>;
  },
): Promise<{
  batchId: string;
  name: string;
  planType: 'rolling' | 'baseline';
  baselineVersion: number;
  startDate: string;
  endDate: string;
  taskCount: number;
  criticalCount: number;
  gapDays: number;
}> {
  const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [projectId]);
  const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
  const params = resolveMethodParams(settings, input.methodParams);

  let targetSecId = String(input.sectionId || input.draft.sectionId || '').trim();
  if (!targetSecId) {
    const secs = await ctx.db.query<{ id: string; section_type: string }>(
      'SELECT id, section_type FROM sections WHERE project_id = ? ORDER BY code ASC',
      [projectId],
    );
    const allowedSecs = secs.filter((s) => sectionScopes.includes('ALL') || sectionScopes.includes(s.id));
    if (!allowedSecs.length) throw new Error('400:请先创建或指定授权标段');

    // 若草案关联了作业单元，且全部关联单元归属同一授权标段，则优先落到该标段
    const unitCodes = Array.from(
      new Set(
        (input.draft.tasks || [])
          .map((t) => String(t.workUnitCode || '').trim())
          .filter(Boolean),
      ),
    );
    if (unitCodes.length > 0) {
      const unitRows = await ctx.db.query<{ code: string; section_id: string | null }>(
        'SELECT code, section_id FROM work_units WHERE project_id = ?',
        [projectId],
      );
      const codeSet = new Set(unitCodes);
      const secIdSet = new Set(
        unitRows
          .filter((u) => codeSet.has(u.code) && u.section_id)
          .map((u) => String(u.section_id)),
      );
      if (secIdSet.size === 1) {
        const onlySecId = Array.from(secIdSet)[0];
        if (allowedSecs.some((s) => s.id === onlySecId)) {
          targetSecId = onlySecId;
        }
      }
    }

    // 否则优先选择首个“施工”类授权标段，避免挂靠到编码排序靠前的监理标段（如 J01）
    if (!targetSecId) {
      const preferred = allowedSecs.find((s) => s.section_type === '施工') || allowedSecs[0];
      targetSecId = preferred.id;
    }
  }
  if (!sectionScopes.includes('ALL') && !sectionScopes.includes(targetSecId)) {
    throw new Error('403:无权写入非授权标段的施工规划');
  }

  const cpm = computeCpmSchedule(input.draft.tasks, input.draft.startDate, {
    criticalFloatThresholdDays: params.cpm_wbs.criticalFloatThresholdDays,
    targetEndDate: input.draft.method === 'milestone_pull'
      ? (params.milestone_pull.targetEndDate || input.draft.targetEndDate)
      : undefined,
    reserveBufferDays: params.milestone_pull.reserveBufferDays,
  });

  const readinessReport = await evaluateProjectReadiness(ctx, projectId, sectionScopes, settings, targetSecId);
  const readinessByCode = new Map(readinessReport.units.map((u) => [u.workUnitCode, u.readiness]));

  const secUnits = await ctx.db.query<{ id: string; code: string; name: string; current_stage: string }>(
    'SELECT id, code, name, current_stage FROM work_units WHERE project_id = ?',
    [projectId],
  );
  const unitByCode = new Map(secUnits.map((u) => [u.code, u]));

  const planType: 'rolling' | 'baseline' = input.lockAsBaseline || input.draft.planLevel !== 'rolling' ? 'baseline' : 'rolling';
  const verRow = await ctx.db.queryOne<{ max_ver: number }>(
    'SELECT COALESCE(MAX(baseline_version), 0) AS max_ver FROM plan_batches WHERE project_id = ? AND section_id = ? AND plan_type = ?',
    [projectId, targetSecId, planType],
  );
  const baselineVersion = Number(verRow?.max_ver || 0) + 1;
  const batchId = crypto.randomUUID();
  const now = nowTimestamp();

  await ctx.db.transaction(async (tx) => {
    await tx.run(
      `UPDATE plan_batches SET status = 'archived', updated_at = ?
       WHERE project_id = ? AND section_id = ? AND plan_type = ? AND status = 'active'`,
      [now, projectId, targetSecId, planType],
    );
    await tx.run(
      `INSERT INTO plan_batches (
        id, project_id, section_id, name, plan_type, plan_level, method, skill_id, baseline_version, ai_rationale,
        status, params_json, unit_count, start_date, end_date, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
      [
        batchId,
        projectId,
        targetSecId,
        input.draft.name,
        planType,
        input.draft.planLevel,
        input.draft.method,
        input.draft.skillId,
        baselineVersion,
        input.draft.rationale || '',
        JSON.stringify({ methodParams: params, risks: input.draft.risks || [], gapDays: cpm.gapDays, warnings: cpm.warnings }),
        cpm.tasks.length,
        cpm.startDate,
        cpm.endDate,
        userId,
        now,
        now,
      ],
    );

    for (let i = 0; i < cpm.tasks.length; i += 1) {
      const t = cpm.tasks[i];
      const u = t.workUnitCode ? unitByCode.get(t.workUnitCode) : undefined;
      const done = u ? isUnitCompleted(u.current_stage, completedStages) : false;
      const actualPct = u ? (done ? 100 : u.current_stage === '未开工' ? 0 : 45) : 0;
      const score = t.difficultyScore ?? 50;
      const level: '高' | '中' | '低' = score >= 70 ? '高' : score >= 40 ? '中' : '低';
      const rd = u ? readinessByCode.get(u.code) : { status: 'ready', missingItems: [], checks: [] };

      await tx.run(
        `INSERT INTO plan_items (
          id, project_id, batch_id, section_id, work_unit_id, work_unit_code, work_unit_name,
          task_key, group_name, predecessors_json, is_critical, total_float_days,
          actual_start_date, actual_end_date, actual_pct, readiness_json, assignee,
          difficulty_score, difficulty_level, seq_order, planned_start_date, planned_end_date, planned_days, remark
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          projectId,
          batchId,
          targetSecId,
          u ? u.id : null,
          u ? u.code : t.taskKey,
          t.name,
          t.taskKey,
          t.groupName,
          JSON.stringify(t.predecessors),
          t.isCritical ? 1 : 0,
          t.totalFloatDays,
          actualPct,
          JSON.stringify(rd || { status: 'ready', missingItems: [], checks: [] }),
          t.assignee || '',
          score,
          level,
          i + 1,
          t.plannedStartDate,
          t.plannedEndDate,
          t.durationDays,
          t.remark || '',
        ],
      );

      if (planType === 'baseline' && u) {
        await tx.run(
          'UPDATE work_units SET planned_start_date = ?, planned_end_date = ?, updated_at = ? WHERE id = ? AND project_id = ?',
          [t.plannedStartDate, t.plannedEndDate, now, u.id, projectId],
        );
      }
    }
  });

  await writeAuditLog(ctx.db, {
    projectId,
    userId,
    action: 'PLAN_APPLY_DRAFT',
    resourceType: 'plan_batch',
    resourceId: batchId,
    summary: `应用施工规划「${input.draft.name}」V${baselineVersion}（${cpm.tasks.length} 项任务，关键路径 ${cpm.criticalCount} 项）`,
    payload: { method: input.draft.method, skillId: input.draft.skillId, planType, gapDays: cpm.gapDays },
  });

  return {
    batchId,
    name: input.draft.name,
    planType,
    baselineVersion,
    startDate: cpm.startDate,
    endDate: cpm.endDate,
    taskCount: cpm.tasks.length,
    criticalCount: cpm.criticalCount,
    gapDays: cpm.gapDays,
  };
}

/**
 * 计算三轨序时进度警戒线（供规划模块与总览驾驶舱共用）
 */
export async function computeScheduleCurve(
  ctx: AppContext,
  projectId: string,
  sectionScopes: string[],
  sectionId?: string,
): Promise<ScheduleCurvePayload> {
  const proj = await ctx.db.queryOne<{ planned_start_date: string; planned_end_date: string; settings_json: string }>(
    'SELECT planned_start_date, planned_end_date, settings_json FROM projects WHERE id = ?',
    [projectId],
  );
  const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
  const allowAll = sectionScopes.includes('ALL');

  const [allSections, allUnits, activeBatches, activeItems] = await Promise.all([
    ctx.db.query<Record<string, unknown>>('SELECT id, planned_start_date, planned_end_date FROM sections WHERE project_id = ?', [
      projectId,
    ]),
    ctx.db.query<Record<string, unknown>>('SELECT * FROM work_units WHERE project_id = ?', [projectId]),
    ctx.db.query<Record<string, unknown>>(
      "SELECT id, section_id, start_date, end_date FROM plan_batches WHERE project_id = ? AND plan_type = 'baseline' AND status = 'active'",
      [projectId],
    ),
    ctx.db.query<Record<string, unknown>>(
      `SELECT pi.work_unit_id, pi.planned_end_date, pi.section_id
       FROM plan_items pi
       INNER JOIN plan_batches pb ON pb.id = pi.batch_id
       WHERE pi.project_id = ? AND pb.plan_type = 'baseline' AND pb.status = 'active'`,
      [projectId],
    ),
  ]);

  const scopeOk = (sid: string | null) => {
    if (sectionId && sid !== sectionId) return false;
    if (allowAll) return true;
    return Boolean(sid && sectionScopes.includes(sid));
  };

  const units = allUnits.filter((u) => scopeOk(u.section_id ? String(u.section_id) : null));
  const sections = allSections.filter((s) => scopeOk(String(s.id)));
  const batches = activeBatches.filter((b) => scopeOk(String(b.section_id)));
  const items = activeItems.filter((i) => scopeOk(String(i.section_id)));

  const plannedEndByUnit = new Map<string, string>();
  for (const it of items) {
    if (isDateValid(it.planned_end_date)) {
      plannedEndByUnit.set(String(it.work_unit_id), String(it.planned_end_date));
    }
  }
  for (const u of units) {
    const uid = String(u.id);
    if (!plannedEndByUnit.has(uid) && isDateValid(u.planned_end_date)) {
      plannedEndByUnit.set(uid, String(u.planned_end_date));
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  const year = today.slice(0, 4);
  const candidateStarts: string[] = [];
  const candidateEnds: string[] = [];
  for (const b of batches) {
    if (isDateValid(b.start_date)) candidateStarts.push(String(b.start_date));
    if (isDateValid(b.end_date)) candidateEnds.push(String(b.end_date));
  }
  for (const s of sections) {
    if (isDateValid(s.planned_start_date)) candidateStarts.push(String(s.planned_start_date));
    if (isDateValid(s.planned_end_date)) candidateEnds.push(String(s.planned_end_date));
  }
  if (candidateStarts.length === 0 && isDateValid(proj?.planned_start_date)) {
    candidateStarts.push(String(proj!.planned_start_date));
  }
  if (candidateEnds.length === 0 && isDateValid(proj?.planned_end_date)) {
    candidateEnds.push(String(proj!.planned_end_date));
  }
  for (const u of units) {
    if (isDateValid(u.planned_start_date)) candidateStarts.push(String(u.planned_start_date));
    const pe = plannedEndByUnit.get(String(u.id));
    if (pe) candidateEnds.push(pe);
  }

  candidateStarts.sort();
  candidateEnds.sort();
  let startDate = candidateStarts[0] || `${year}-01-01`;
  let endDate = candidateEnds[candidateEnds.length - 1] || `${year}-12-31`;
  if (endDate <= startDate) endDate = addDays(startDate, 90);

  const spanDays = Math.max(1, diffDays(startDate, endDate));
  const stepCount = 12;
  const dateSet = new Set<string>([startDate, endDate]);
  for (let i = 1; i < stepCount; i += 1) {
    dateSet.add(addDays(startDate, Math.round((spanDays * i) / stepCount)));
  }
  if (today >= startDate && today <= endDate) dateSet.add(today);
  const dates = Array.from(dateSet).sort();

  const totalUnits = units.length;
  const totalAmount = round2(units.reduce((s, u) => s + toSafeNumber(u.estimated_amount), 0));
  const hasExplicitPlanned = plannedEndByUnit.size > 0;

  const unitMeta = units.map((u) => {
    const uid = String(u.id);
    const done = isUnitCompleted(String(u.current_stage), completedStages);
    return {
      amount: toSafeNumber(u.estimated_amount),
      plannedEnd: plannedEndByUnit.get(uid) || '',
      done,
      actualEnd: done ? getCompletedDate(u, completedStages) : '',
    };
  });

  const currentDoneCount = unitMeta.filter((m) => m.done).length;
  const currentDoneAmount = round2(unitMeta.filter((m) => m.done).reduce((s, m) => s + m.amount, 0));

  const points: ScheduleCurvePoint[] = dates.map((date) => {
    const elapsedRatio = Math.min(1, Math.max(0, diffDays(startDate, date) / spanDays));
    const warningCount = Math.round(totalUnits * elapsedRatio * 10) / 10;
    const warningAmount = round2(totalAmount * elapsedRatio);

    let plannedCount = warningCount;
    let plannedAmount = warningAmount;
    if (hasExplicitPlanned) {
      plannedCount = unitMeta.filter((m) => m.plannedEnd && m.plannedEnd <= date).length;
      plannedAmount = round2(unitMeta.filter((m) => m.plannedEnd && m.plannedEnd <= date).reduce((s, m) => s + m.amount, 0));
    }

    const actualCount =
      date <= today ? unitMeta.filter((m) => m.done && m.actualEnd <= date).length : currentDoneCount;
    const actualAmount =
      date <= today
        ? round2(unitMeta.filter((m) => m.done && m.actualEnd <= date).reduce((s, m) => s + m.amount, 0))
        : currentDoneAmount;

    return { date, plannedCount, actualCount, warningCount, plannedAmount, actualAmount, warningAmount };
  });

  return {
    startDate,
    endDate,
    today,
    totalUnits,
    totalAmount,
    points,
    sourceLabel: batches.length > 0 ? `激活基准计划 (${batches.length} 批次)` : hasExplicitPlanned ? '作业单元计划日期' : '工期线性均摊',
  };
}

/** 可复用：计算作业单元多因子施工难度评分 */
export async function computePlanningDifficulty(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  sectionId?: string,
) {
  const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
    projectId,
  ]);
  const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
  const factors = settings.planning?.difficultyFactors?.length
    ? settings.planning.difficultyFactors
    : createDefaultPlanningConfig().difficultyFactors;

  const allUnits = await ctx.db.query<Record<string, unknown>>(
    `SELECT u.*, s.code AS section_code, s.name AS section_name
     FROM work_units u
     LEFT JOIN sections s ON s.id = u.section_id
     WHERE u.project_id = ?`,
    [projectId],
  );
  const scoped = allUnits.filter(
    (u) =>
      ctx.rbac.isSectionAllowed(access, u.section_id ? String(u.section_id) : null) &&
      (!sectionId || u.section_id === sectionId),
  );
  const scored = scoreUnitsByFactors(scoped, factors);
  return {
    factors,
    items: scored.map((s) => ({
      id: String(s.unit.id),
      code: String(s.unit.code),
      name: String(s.unit.name),
      sectionId: s.unit.section_id ? String(s.unit.section_id) : null,
      sectionCode: String(s.unit.section_code || ''),
      sectionName: String(s.unit.section_name || ''),
      region: String(s.unit.region || ''),
      currentStage: String(s.unit.current_stage || ''),
      estimatedAmount: toSafeNumber(s.unit.estimated_amount),
      plannedStartDate: String(s.unit.planned_start_date || ''),
      plannedEndDate: String(s.unit.planned_end_date || ''),
      difficultyScore: s.score,
      difficultyLevel: s.level,
      breakdown: s.breakdown,
    })),
  };
}

/** 可复用：按标准或自定义维度进行分类汇总统计 */
export async function computePlanningClassify(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  opts: { field?: string; sectionId?: string } = {},
) {
  const field = String(opts.field || 'region').trim();
  const proj = await ctx.db.queryOne<{ name: string; settings_json: string }>(
    'SELECT name, settings_json FROM projects WHERE id = ?',
    [projectId],
  );
  const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];

  const units = await ctx.db.query<Record<string, unknown>>(
    `SELECT u.*, s.code AS section_code, s.name AS section_name
     FROM work_units u
     LEFT JOIN sections s ON s.id = u.section_id
     WHERE u.project_id = ?`,
    [projectId],
  );
  const scoped = units.filter(
    (u) =>
      ctx.rbac.isSectionAllowed(access, u.section_id ? String(u.section_id) : null) &&
      (!opts.sectionId || u.section_id === opts.sectionId),
  );

  const bucketMap = new Map<
    string,
    {
      label: string;
      unitCount: number;
      completedCount: number;
      estimatedAmount: number;
      units: Array<{ code: string; name: string; sectionCode: string; stage: string; amount: number }>;
    }
  >();

  for (const u of scoped) {
    const rawVal: unknown = field === 'sectionCode' ? u.section_code || '未分配标段' : getUnitFieldValue(u, field);
    const label = rawVal !== null && rawVal !== undefined && String(rawVal).trim() !== '' ? String(rawVal).trim() : '未填写';
    const cur = bucketMap.get(label) || { label, unitCount: 0, completedCount: 0, estimatedAmount: 0, units: [] };
    const done = isUnitCompleted(String(u.current_stage), completedStages);
    cur.unitCount += 1;
    if (done) cur.completedCount += 1;
    cur.estimatedAmount = round2(cur.estimatedAmount + toSafeNumber(u.estimated_amount));
    if (cur.units.length < 20) {
      cur.units.push({
        code: String(u.code),
        name: String(u.name),
        sectionCode: String(u.section_code || ''),
        stage: String(u.current_stage || ''),
        amount: toSafeNumber(u.estimated_amount),
      });
    }
    bucketMap.set(label, cur);
  }

  const buckets = Array.from(bucketMap.values())
    .map((b) => ({
      ...b,
      completionRate: b.unitCount > 0 ? round2((b.completedCount / b.unitCount) * 100) : 0,
    }))
    .sort((a, b) => b.unitCount - a.unitCount);

  const fieldLabel = field.startsWith('extra:')
    ? settings.unitFields?.find((f) => f.key === field.slice(6))?.label || field.slice(6)
    : field === 'sectionCode'
      ? settings.sectionLabel || '标段'
      : field === 'currentStage'
        ? '当前阶段'
        : '所属区域';

  return {
    field,
    fieldLabel,
    totalUnits: scoped.length,
    availableFields: [
      { key: 'region', label: '所属区域' },
      { key: 'currentStage', label: '当前阶段' },
      { key: 'sectionCode', label: settings.sectionLabel || '标段' },
      ...(settings.unitFields || []).map((f) => ({ key: `extra:${f.key}`, label: `[自定义] ${f.label}` })),
    ],
    buckets,
    outlineMarkdown: [
      `# ${proj?.name || '工程项目'} · 按「${fieldLabel}」分类汇报大纲`,
      `统计单元总数：${scoped.length} 个，分类数量：${buckets.length} 类`,
      '',
      ...buckets.map(
        (b, i) =>
          `${i + 1}. **${b.label}**：共 ${b.unitCount} 项（已完工 ${b.completedCount} 项，完工率 ${b.completionRate}%，估算造价 ¥${b.estimatedAmount.toLocaleString('zh-CN')}）`,
      ),
    ].join('\n'),
  };
}

export function registerPlanningRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 获取作业单元难度评估评分表（可配置因子，严格标段隔离） */
  app.get('/api/v1/projects/:projectId/planning/difficulty', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;
    const q = req.query as { sectionId?: string };

    if (q.sectionId && !ctx.rbac.isSectionAllowed(auth.access, q.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权访问该标段' });
    }
    const data = await computePlanningDifficulty(ctx, projectId, auth.access, q.sectionId);
    return { ok: true, data };
  });

  /** 生成滚动计划或工序基准计划（含许可自动解冻检测与插件化天气顺延） */
  app.post('/api/v1/projects/:projectId/planning/generate', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      sectionId?: string;
      planType?: 'rolling' | 'baseline';
      name?: string;
      unitIds?: string[];
      crewCount?: number;
      avgDaysPerUnit?: number;
      efficiencyFactor?: number;
      permitFreezeDays?: number;
      weatherDelayEnabled?: boolean;
      startDate?: string;
    };

    const sectionId = String(b.sectionId || '').trim();
    if (!sectionId) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请选择目标标段' });
    if (!ctx.rbac.isSectionAllowed(auth.access, sectionId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权操作该标段规划' });
    }
    const sec = await ctx.db.queryOne<{ id: string; code: string; name: string; planned_start_date: string }>(
      'SELECT id, code, name, planned_start_date FROM sections WHERE id = ? AND project_id = ?',
      [sectionId, projectId],
    );
    if (!sec) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '目标标段不存在' });

    const planType: 'rolling' | 'baseline' = b.planType === 'baseline' ? 'baseline' : 'rolling';
    const proj = await ctx.db.queryOne<{ settings_json: string; planned_start_date: string }>(
      'SELECT settings_json, planned_start_date FROM projects WHERE id = ?',
      [projectId],
    );
    const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
    const defaults = createDefaultPlanningConfig();
    const factors = settings.planning?.difficultyFactors?.length
      ? settings.planning.difficultyFactors
      : defaults.difficultyFactors;
    const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];

    const secUnits = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM work_units WHERE project_id = ? AND section_id = ? ORDER BY code ASC',
      [projectId, sectionId],
    );
    let targetUnits = secUnits;
    if (Array.isArray(b.unitIds) && b.unitIds.length > 0) {
      const idSet = new Set(b.unitIds.map(String));
      targetUnits = secUnits.filter((u) => idSet.has(String(u.id)));
    } else if (planType === 'rolling') {
      targetUnits = secUnits.filter((u) => !isUnitCompleted(String(u.current_stage), completedStages));
    }
    if (targetUnits.length === 0) {
      return reply.code(400).send({ ok: false, code: 'NO_UNITS', msg: '该标段暂无可用于排期的作业单元' });
    }

    const scored = scoreUnitsByFactors(targetUnits, factors);
    const crewCount = Math.min(Math.max(Math.round(Number(b.crewCount ?? settings.planning?.defaultProcess?.crewCount ?? 2)), 1), 50);
    const avgDays = Math.min(Math.max(Number(b.avgDaysPerUnit ?? settings.planning?.defaultProcess?.avgDaysPerUnit ?? 12), 1), 365);
    const eff = Math.min(Math.max(Number(b.efficiencyFactor ?? settings.planning?.defaultProcess?.efficiencyFactor ?? 1), 0.3), 3.0);
    const rawFreeze = Math.min(Math.max(Math.round(Number(b.permitFreezeDays ?? settings.planning?.defaultProcess?.permitFreezeDays ?? 0)), 0), 180);
    const weatherDelayEnabled = Boolean(b.weatherDelayEnabled ?? settings.planning?.defaultProcess?.weatherDelayEnabled);

    const baseStart = isDateValid(b.startDate)
      ? b.startDate
      : isDateValid(sec.planned_start_date)
        ? sec.planned_start_date
        : isDateValid(proj?.planned_start_date)
          ? proj!.planned_start_date
          : new Date().toISOString().slice(0, 10);

    // 许可自动解冻检测：若该标段已存在有效许可台账，自动将冻结期归零
    let effectiveFreezeDays = rawFreeze;
    let permitUnlocked = false;
    let weatherDelayDays = 0;
    if (planType === 'baseline') {
      const permitRow = await ctx.db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM ledger_records
         WHERE project_id = ? AND section_id = ? AND resource_type = 'permits'
           AND status NOT IN ('已失效', '已退回', '已取消')`,
        [projectId, sectionId],
      );
      if (Number(permitRow?.cnt || 0) > 0) {
        permitUnlocked = true;
        effectiveFreezeDays = 0;
      }
      if (weatherDelayEnabled) {
        const w = await fetchProjectWeatherForecast(settings);
        weatherDelayDays = w.rainyDays.length;
      }
    }

    const startAfterFreeze = planType === 'baseline' ? addDays(baseStart, effectiveFreezeDays + weatherDelayDays) : baseStart;
    const crewCursors = Array.from({ length: crewCount }, () => startAfterFreeze);
    const now = nowTimestamp();
    const batchId = crypto.randomUUID();
    const batchName =
      b.name?.trim() || `${sec.code} ${planType === 'baseline' ? '基准排期' : '滚动计划'} ${now.slice(0, 10)}`;

    const planItems: Array<{
      id: string;
      workUnitId: string;
      workUnitCode: string;
      workUnitName: string;
      score: number;
      level: '高' | '中' | '低';
      seq: number;
      start: string;
      end: string;
      days: number;
      remark: string;
    }> = [];

    for (let i = 0; i < scored.length; i += 1) {
      const s = scored[i];
      const days = Math.max(1, Math.round((avgDays * (0.7 + s.score / 150)) / eff));
      // 选当前最早空闲的班组槽位
      let minIdx = 0;
      for (let c = 1; c < crewCursors.length; c += 1) {
        if (crewCursors[c] < crewCursors[minIdx]) minIdx = c;
      }
      const uStart = planType === 'baseline' ? crewCursors[minIdx] : addDays(startAfterFreeze, i * 2);
      const uEnd = addDays(uStart, days - 1);
      if (planType === 'baseline') crewCursors[minIdx] = addDays(uEnd, 1);

      planItems.push({
        id: crypto.randomUUID(),
        workUnitId: String(s.unit.id),
        workUnitCode: String(s.unit.code),
        workUnitName: String(s.unit.name),
        score: s.score,
        level: s.level,
        seq: i + 1,
        start: uStart,
        end: uEnd,
        days,
        remark: planType === 'baseline' ? `班组${minIdx + 1}${permitUnlocked ? '·许可已解冻' : ''}` : `难度${s.level}`,
      });
    }

    const batchStart = planItems.map((p) => p.start).sort()[0] || startAfterFreeze;
    const batchEnd = planItems.map((p) => p.end).sort().slice(-1)[0] || startAfterFreeze;
    const params = {
      crewCount,
      avgDaysPerUnit: avgDays,
      efficiencyFactor: eff,
      permitFreezeDays: rawFreeze,
      effectiveFreezeDays,
      permitUnlocked,
      weatherDelayEnabled,
      weatherDelayDays,
      startDate: baseStart,
    };

    await ctx.db.transaction(async (tx) => {
      await tx.run(
        `UPDATE plan_batches SET status = 'archived', updated_at = ?
         WHERE project_id = ? AND section_id = ? AND plan_type = ? AND status = 'active'`,
        [now, projectId, sectionId, planType],
      );
      await tx.run(
        `INSERT INTO plan_batches (
          id, project_id, section_id, name, plan_type, status, params_json, unit_count, start_date, end_date, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
        [batchId, projectId, sectionId, batchName, planType, JSON.stringify(params), planItems.length, batchStart, batchEnd, auth.user.id, now, now],
      );
      for (const it of planItems) {
        await tx.run(
          `INSERT INTO plan_items (
            id, project_id, batch_id, section_id, work_unit_id, work_unit_code, work_unit_name,
            difficulty_score, difficulty_level, seq_order, planned_start_date, planned_end_date, planned_days, remark
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [it.id, projectId, batchId, sectionId, it.workUnitId, it.workUnitCode, it.workUnitName, it.score, it.level, it.seq, it.start, it.end, it.days, it.remark],
        );
        if (planType === 'baseline') {
          await tx.run(
            'UPDATE work_units SET planned_start_date = ?, planned_end_date = ?, updated_at = ? WHERE id = ? AND project_id = ?',
            [it.start, it.end, now, it.workUnitId, projectId],
          );
        }
      }
    });

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: `PLAN_GENERATE_${planType.toUpperCase()}`,
      resourceType: 'plan_batch',
      resourceId: batchId,
      summary: `生成${planType === 'baseline' ? '基准' : '滚动'}计划「${batchName}」（${planItems.length} 项）`,
      payload: { sectionCode: sec.code, unitCount: planItems.length, permitUnlocked, weatherDelayDays },
    });

    return {
      ok: true,
      data: {
        batchId,
        name: batchName,
        planType,
        unitCount: planItems.length,
        startDate: batchStart,
        endDate: batchEnd,
        permitUnlocked,
        effectiveFreezeDays,
        weatherDelayDays,
      },
    };
  });

  /** 基于历史已完工单元反推实际施工效率系数 */
  app.post('/api/v1/projects/:projectId/planning/calibrate', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const b = (req.body || {}) as { sectionId?: string; avgDaysPerUnit?: number };
    if (b.sectionId && !ctx.rbac.isSectionAllowed(auth.access, b.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权访问该标段' });
    }
    const avgDays = Math.max(1, Number(b.avgDaysPerUnit || 12));

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
    const stages = settings.stageConfig?.stages || [];
    const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];

    const units = await ctx.db.query<Record<string, unknown>>('SELECT * FROM work_units WHERE project_id = ?', [
      projectId,
    ]);
    const durations: number[] = [];
    for (const u of units) {
      if (!ctx.rbac.isSectionAllowed(auth.access, u.section_id ? String(u.section_id) : null)) continue;
      if (b.sectionId && u.section_id !== b.sectionId) continue;
      if (!isUnitCompleted(String(u.current_stage), completedStages)) continue;
      const st = getUnitStartDate(u, stages);
      const ed = getCompletedDate(u, completedStages);
      if (isDateValid(st) && isDateValid(ed) && ed >= st) {
        durations.push(Math.max(1, diffDays(st, ed)));
      }
    }

    if (durations.length === 0) {
      return {
        ok: true,
        data: {
          sampleCount: 0,
          actualAvgDays: avgDays,
          suggestedEfficiencyFactor: 1.0,
          note: '暂无包含完整起止日期的已完工样本，维持基准效率系数 1.0',
        },
      };
    }

    const actualAvgDays = round2(durations.reduce((s, d) => s + d, 0) / durations.length);
    const suggested = round2(Math.min(3.0, Math.max(0.3, avgDays / actualAvgDays)));
    return {
      ok: true,
      data: {
        sampleCount: durations.length,
        actualAvgDays,
        suggestedEfficiencyFactor: suggested,
        note: `基于 ${durations.length} 个已完工单元反推，实际平均周期 ${actualAvgDays} 天`,
      },
    };
  });

  /** 查询计划批次列表 */
  app.get('/api/v1/projects/:projectId/planning/batches', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT pb.*, s.code AS section_code, s.name AS section_name
       FROM plan_batches pb
       LEFT JOIN sections s ON s.id = pb.section_id
       WHERE pb.project_id = ?
       ORDER BY pb.updated_at DESC`,
      [projectId],
    );
    const filtered = rows.filter((r) => ctx.rbac.isSectionAllowed(auth.access, String(r.section_id)));
    return { ok: true, data: filtered.map(rowToBatch) };
  });

  /** 查询指定批次明细 */
  app.get('/api/v1/projects/:projectId/planning/batches/:batchId/items', async (req, reply) => {
    const { projectId, batchId } = req.params as { projectId: string; batchId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;

    const batch = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM plan_batches WHERE id = ? AND project_id = ?',
      [batchId, projectId],
    );
    if (!batch) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '计划批次不存在' });
    if (!ctx.rbac.isSectionAllowed(auth.access, String(batch.section_id))) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权查看该标段批次' });
    }

    const items = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM plan_items WHERE batch_id = ? AND project_id = ? ORDER BY seq_order ASC',
      [batchId, projectId],
    );
    return { ok: true, data: { batch: rowToBatch(batch), items: items.map(rowToItem) } };
  });

  /** 激活历史批次（同标段同类型旧批次自动归档，基准计划同步回写 unit 日期） */
  app.patch('/api/v1/projects/:projectId/planning/batches/:batchId/activate', async (req, reply) => {
    const { projectId, batchId } = req.params as { projectId: string; batchId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const batch = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM plan_batches WHERE id = ? AND project_id = ?',
      [batchId, projectId],
    );
    if (!batch) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '计划批次不存在' });
    const secId = String(batch.section_id);
    if (!ctx.rbac.isSectionAllowed(auth.access, secId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权操作该标段批次' });
    }

    const now = nowTimestamp();
    await ctx.db.transaction(async (tx) => {
      await tx.run(
        `UPDATE plan_batches SET status = 'archived', updated_at = ?
         WHERE project_id = ? AND section_id = ? AND plan_type = ?`,
        [now, projectId, secId, String(batch.plan_type)],
      );
      await tx.run("UPDATE plan_batches SET status = 'active', updated_at = ? WHERE id = ?", [now, batchId]);
      if (batch.plan_type === 'baseline') {
        const items = await tx.query<{ work_unit_id: string; planned_start_date: string; planned_end_date: string }>(
          'SELECT work_unit_id, planned_start_date, planned_end_date FROM plan_items WHERE batch_id = ?',
          [batchId],
        );
        for (const it of items) {
          if (!it.work_unit_id) continue;
          await tx.run(
            'UPDATE work_units SET planned_start_date = ?, planned_end_date = ?, updated_at = ? WHERE id = ? AND project_id = ?',
            [it.planned_start_date, it.planned_end_date, now, it.work_unit_id, projectId],
          );
        }
      }
    });

    return { ok: true, data: { id: batchId, status: 'active' } };
  });

  /** 删除单个计划批次 */
  app.delete('/api/v1/projects/:projectId/planning/batches/:batchId', async (req, reply) => {
    const { projectId, batchId } = req.params as { projectId: string; batchId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const batch = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM plan_batches WHERE id = ? AND project_id = ?',
      [batchId, projectId],
    );
    if (!batch) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '计划批次不存在' });
    if (!ctx.rbac.isSectionAllowed(auth.access, String(batch.section_id))) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权删除该标段批次' });
    }
    await ctx.db.transaction(async (tx) => {
      await tx.run('DELETE FROM plan_items WHERE batch_id = ? AND project_id = ?', [batchId, projectId]);
      await tx.run('DELETE FROM plan_batches WHERE id = ? AND project_id = ?', [batchId, projectId]);
    });
    return { ok: true, data: { deleted: true } };
  });

  /** 重置标段规划数据 */
  app.post('/api/v1/projects/:projectId/planning/reset', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;
    const b = (req.body || {}) as { sectionId?: string };
    const secId = String(b.sectionId || '').trim();
    if (!secId) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '需指定 sectionId' });
    if (!ctx.rbac.isSectionAllowed(auth.access, secId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权重置该标段规划' });
    }
    await ctx.db.transaction(async (tx) => {
      await tx.run('DELETE FROM plan_items WHERE project_id = ? AND section_id = ?', [projectId, secId]);
      await tx.run('DELETE FROM plan_batches WHERE project_id = ? AND section_id = ?', [projectId, secId]);
    });
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'PLAN_RESET_SECTION',
      resourceType: 'section',
      resourceId: secId,
      summary: `重置标段规划批次与明细`,
    });
    return { ok: true, data: { reset: true } };
  });

  /** 通用自定义维度分类汇总看板（支持 region/currentStage/sectionCode 或任意 extra:<key>） */
  app.get('/api/v1/projects/:projectId/planning/classify', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;

    const q = req.query as { field?: string; sectionId?: string };
    if (q.sectionId && !ctx.rbac.isSectionAllowed(auth.access, q.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权访问该标段' });
    }
    const data = await computePlanningClassify(ctx, projectId, auth.access, {
      field: q.field,
      sectionId: q.sectionId,
    });
    return { ok: true, data };
  });

  /** 获取序时进度三轨对比数据 */
  app.get('/api/v1/projects/:projectId/planning/schedule-curve', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const q = req.query as { sectionId?: string };
    if (q.sectionId && !ctx.rbac.isSectionAllowed(auth.access, q.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权访问该标段' });
    }
    const data = await computeScheduleCurve(ctx, projectId, auth.access.sectionScopes, q.sectionId);
    return { ok: true, data };
  });

  /* ==================== v0.6.0：项目画像、可配置 Skill 存档、就绪检查与 AI 规划师 ==================== */

  /** 获取当前项目完整画像与自动推荐的工程大类/Skill */
  app.get('/api/v1/projects/:projectId/planning/profile', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;
    const q = req.query as { sectionId?: string };
    if (q.sectionId && !ctx.rbac.isSectionAllowed(auth.access, q.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权访问该标段' });
    }
    const data = await buildProjectPlanningProfile(ctx, projectId, auth.access.sectionScopes, q.sectionId);
    return { ok: true, data };
  });

  /** 列出合并后的规划 Skill（出厂存档 + 项目定制覆盖 + 自定义新增） */
  app.get('/api/v1/projects/:projectId/planning/skills', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;
    const skills = await listProjectPlanningSkills(ctx, projectId);
    return { ok: true, data: skills };
  });

  /** 保存/覆盖内置 Skill 或新增自定义规划 Skill */
  app.post('/api/v1/projects/:projectId/planning/skills', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const b = (req.body || {}) as Record<string, unknown>;
    const rawId = String(b.id || b.skillId || '').trim() || `custom_${Date.now().toString(36)}`;
    const name = String(b.name || '').trim();
    const systemPrompt = String(b.systemPrompt || '').trim();
    const method = String(b.method || 'cpm_wbs');
    if (!name) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: 'Skill 名称不能为空' });
    if (!['cpm_wbs', 'flow_section', 'parallel_batch', 'milestone_pull'].includes(method)) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '无效的规划方法类型' });
    }
    const isBuiltin = BUILTIN_PLANNING_SKILLS.some((s) => s.id === rawId);
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO planning_skills (
        id, project_id, skill_id, name, description, method, engineering_categories_json,
        trigger_hint, system_prompt, default_phases_json, risk_checklist_json, default_params_json,
        is_builtin, enabled, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, skill_id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        method = excluded.method,
        engineering_categories_json = excluded.engineering_categories_json,
        trigger_hint = excluded.trigger_hint,
        system_prompt = excluded.system_prompt,
        default_phases_json = excluded.default_phases_json,
        risk_checklist_json = excluded.risk_checklist_json,
        default_params_json = excluded.default_params_json,
        enabled = excluded.enabled,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at`,
      [
        crypto.randomUUID(),
        projectId,
        rawId,
        name,
        String(b.description || ''),
        method,
        JSON.stringify(Array.isArray(b.engineeringCategories) ? b.engineeringCategories : ['general']),
        String(b.triggerHint || ''),
        systemPrompt,
        JSON.stringify(Array.isArray(b.defaultPhases) ? b.defaultPhases : []),
        JSON.stringify(Array.isArray(b.riskChecklist) ? b.riskChecklist : []),
        JSON.stringify(b.defaultParams && typeof b.defaultParams === 'object' ? b.defaultParams : {}),
        isBuiltin ? 1 : 0,
        b.enabled === false ? 0 : 1,
        auth.user.id,
        now,
        now,
      ],
    );
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: isBuiltin ? 'PLAN_SKILL_OVERRIDE' : 'PLAN_SKILL_UPSERT',
      resourceType: 'planning_skill',
      resourceId: rawId,
      summary: `${isBuiltin ? '自定义覆盖内置' : '保存自定义'}规划 Skill「${name}」`,
    });
    const skills = await listProjectPlanningSkills(ctx, projectId);
    return { ok: true, data: skills.find((s) => s.id === rawId) };
  });

  /** 一键恢复内置 Skill 为不可变出厂预设存档 */
  app.post('/api/v1/projects/:projectId/planning/skills/:skillId/reset', async (req, reply) => {
    const { projectId, skillId } = req.params as { projectId: string; skillId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;
    const preset = getBuiltinSkillPreset(skillId);
    if (!preset) {
      return reply.code(404).send({ ok: false, code: 'NOT_BUILTIN', msg: '该 Skill 不是内置预设，无法恢复存档' });
    }
    await ctx.db.run('DELETE FROM planning_skills WHERE project_id = ? AND skill_id = ?', [projectId, skillId]);
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'PLAN_SKILL_RESET',
      resourceType: 'planning_skill',
      resourceId: skillId,
      summary: `恢复内置规划 Skill「${preset.name}」为出厂预设存档`,
    });
    return { ok: true, data: { ...preset, isCustomized: false } };
  });

  /** 删除自定义规划 Skill（内置 Skill 禁止删除） */
  app.delete('/api/v1/projects/:projectId/planning/skills/:skillId', async (req, reply) => {
    const { projectId, skillId } = req.params as { projectId: string; skillId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;
    if (BUILTIN_PLANNING_SKILLS.some((s) => s.id === skillId)) {
      return reply.code(400).send({ ok: false, code: 'BUILTIN_PROTECTED', msg: '内置预设 Skill 禁止删除，可停用或恢复预设存档' });
    }
    await ctx.db.run('DELETE FROM planning_skills WHERE project_id = ? AND skill_id = ?', [projectId, skillId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 通用开工就绪度检查报告 */
  app.get('/api/v1/projects/:projectId/planning/readiness', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;
    const q = req.query as { sectionId?: string };
    if (q.sectionId && !ctx.rbac.isSectionAllowed(auth.access, q.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权访问该标段' });
    }
    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [projectId]);
    const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
    const data = await evaluateProjectReadiness(ctx, projectId, auth.access.sectionScopes, settings, q.sectionId);
    return { ok: true, data };
  });

  /** AI 规划师核心编排接口（LLM + Skill 提示词，离线自动优雅回退本地确定性 Skill 引擎，统一走 CPM 算日期） */
  app.post('/api/v1/projects/:projectId/planning/agent-plan', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;
    const startMs = Date.now();

    const b = (req.body || {}) as {
      sectionId?: string;
      skillId?: string;
      planLevel?: PlanLevel;
      startDate?: string;
      message?: string;
      currentDraft?: PlanningDraftSpec | null;
      methodParamsOverride?: Partial<PlanningMethodParams>;
    };
    if (b.sectionId && !ctx.rbac.isSectionAllowed(auth.access, b.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权操作该标段' });
    }

    const proj = await ctx.db.queryOne<{ name: string; settings_json: string }>('SELECT name, settings_json FROM projects WHERE id = ?', [projectId]);
    const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);

    if (b.message?.trim()) {
      const guard = inspectPromptSecurity(b.message, proj?.name);
      if (!guard.allowed) {
        await recordPlanningAiLog(ctx, {
          projectId,
          userId: auth.user.id,
          mode: 'guard_blocked',
          model: 'ai-guard',
          skillId: b.skillId || '',
          durationMs: Date.now() - startMs,
          ok: true,
          errorMsg: `${guard.category}: ${guard.reason}`.slice(0, 180),
        });
        return reply.code(400).send({ ok: false, code: 'PROMPT_BLOCKED', msg: guard.refusalReply });
      }
    }

    const profile = await buildProjectPlanningProfile(ctx, projectId, auth.access.sectionScopes, b.sectionId);
    const skills = await listProjectPlanningSkills(ctx, projectId);
    const selectedSkill =
      skills.find((s) => s.id === (b.skillId || profile.recommendedSkillId)) ||
      skills.find((s) => s.enabled) ||
      BUILTIN_PLANNING_SKILLS[0];
    const methodParams = resolveMethodParams(settings, {
      ...(selectedSkill.defaultParams || {}),
      ...(b.methodParamsOverride || {}),
    });

    let weatherDelayDays = 0;
    if (methodParams.parallel_batch.weatherDelayEnabled && settings.weather?.enabled) {
      const w = await fetchProjectWeatherForecast(settings);
      weatherDelayDays = w.rainyDays.length;
    }

    let draft: PlanningDraftSpec | null = null;
    let assistantReply = '';
    let usedAi = false;
    let fallbackReason = '';

    const aiCfg = await ctx.configCenter.getConfig('ai');
    const planningAiOn = settings.agent?.planningAgentEnabled !== false && aiCfg.enabled && aiCfg.baseUrl && aiCfg.apiKey;
    if (planningAiOn) {
      try {
        const targetPlanLevel: PlanLevel = b.planLevel || 'phase';
        const targetStartDate = b.startDate || profile.plannedStartDate;
        const promptParts = [
          selectedSkill.systemPrompt,
          settings.agent?.planningPromptHint ? `项目专属规划口径：${settings.agent.planningPromptHint}` : '',
          `请仅输出合法 JSON，严格匹配 Schema：{name, planLevel, method, skillId, startDate, targetEndDate?, rationale, risks:[], tasks:[{taskKey,name,groupName,workUnitCode?,durationDays,predecessors:[{key,type:"FS"|"SS",lagDays}],remark?}]}`,
          `枚举硬约束：method 必须严格取 "cpm_wbs" | "flow_section" | "parallel_batch" | "milestone_pull" 之一（默认使用 "${selectedSkill.method}"）；planLevel 必须严格取 "master" | "phase" | "rolling" 之一（默认使用 "${targetPlanLevel}"）；skillId 必须填写 "${selectedSkill.id}"。`,
          `输出精简约束：rationale 不超过 120 字，risks 最多 4 条且每条不超过 40 字，每条任务的 remark 不超过 30 字（可省略），任务总数控制在 8–20 项；必须输出紧凑 JSON，严禁附带任何额外说明文字，确保 JSON 一次性完整闭合。`,
          `严禁编造不存在的 workUnitCode，只允许从给定 units[].code 中选取。日期与关键路径将由后端确定性 CPM 引擎重算。`,
        ].filter(Boolean).join('\n');

        const baseUserPayload = {
          userInstruction: b.message || `请按 ${selectedSkill.name} 生成施工规划`,
          selectedSkill: {
            id: selectedSkill.id,
            name: selectedSkill.name,
            method: selectedSkill.method,
          },
          planLevel: targetPlanLevel,
          startDate: targetStartDate,
          methodParams,
          profile: {
            projectName: profile.projectName,
            projectType: profile.projectType,
            plannedStartDate: profile.plannedStartDate,
            plannedEndDate: profile.plannedEndDate,
            totalContractAmount: profile.totalContractAmount,
            boqCategories: profile.boqCategories,
            activePermitCount: profile.activePermitCount,
            openCriticalIssueCount: profile.openCriticalIssueCount,
            units: profile.units.slice(0, 24).map((u) => ({ code: u.code, name: u.name, region: u.region, amount: u.estimatedAmount, stage: u.currentStage })),
          },
          currentDraft: b.currentDraft || undefined,
        };

        const invokePlanningLlm = async (maxTokens: number, extraUserNote?: string) => {
          const messages: Array<{ role: 'system' | 'user'; content: string }> = [
            { role: 'system', content: promptParts },
            { role: 'user', content: JSON.stringify(baseUserPayload) },
          ];
          if (extraUserNote) {
            messages.push({ role: 'user', content: extraUserNote });
          }
          const res = await fetch(`${aiCfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${aiCfg.apiKey}` },
            body: JSON.stringify({
              model: aiCfg.model,
              temperature: 0.2,
              max_tokens: maxTokens,
              messages,
            }),
            signal: AbortSignal.timeout(Math.min(aiCfg.timeoutMs || 45000, 60000)),
          });
          if (!res.ok) {
            return { ok: false as const, status: res.status, finishReason: '', content: '' };
          }
          const j = (await res.json()) as {
            choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
          };
          const choice = j.choices?.[0];
          return {
            ok: true as const,
            status: res.status,
            finishReason: String(choice?.finish_reason || ''),
            content: String(choice?.message?.content || '').trim(),
          };
        };

        const tryParsePlanningDraft = (rawContent: string, finishReason: string) => {
          const jsonText = rawContent.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
          let rawObj: unknown;
          try {
            rawObj = JSON.parse(jsonText);
          } catch (err) {
            const msg = (err as Error)?.message || 'JSON parse error';
            const truncated = finishReason === 'length' || /unterminated string|unexpected end/i.test(msg);
            return {
              ok: false as const,
              truncated,
              reason: truncated ? `truncated_length: ${msg}` : `error: ${msg}`,
            };
          }
          if (finishReason === 'length') {
            return {
              ok: false as const,
              truncated: true,
              reason: 'truncated_length: finish_reason=length',
            };
          }
          const normalized = normalizeLlmPlanningDraft(rawObj, {
            name: `${profile.projectName}-${selectedSkill.name}`,
            method: selectedSkill.method,
            skillId: selectedSkill.id,
            planLevel: targetPlanLevel,
            startDate: targetStartDate,
            sectionId: b.sectionId,
          });
          const parsed = PlanningDraftSchema.safeParse(normalized);
          if (!parsed.success) {
            const firstErr = parsed.error.issues[0];
            return {
              ok: false as const,
              truncated: false,
              reason: `schema_validation_failed: ${firstErr?.path?.join('.') || 'root'} ${firstErr?.message || ''}`,
            };
          }
          return { ok: true as const, draft: parsed.data };
        };

        let callRes = await invokePlanningLlm(4096);
        if (!callRes.ok) {
          fallbackReason = `http_${callRes.status}`;
        } else {
          let attempt = tryParsePlanningDraft(callRes.content, callRes.finishReason);
          if (!attempt.ok && attempt.truncated) {
            callRes = await invokePlanningLlm(
              6144,
              '上次输出因长度达到上限被截断，请输出紧凑单行 JSON、省略非必要 remark 并将任务总数精简至 12–16 项，确保完整闭合。',
            );
            if (!callRes.ok) {
              fallbackReason = `http_${callRes.status}`;
            } else {
              attempt = tryParsePlanningDraft(callRes.content, callRes.finishReason);
            }
          }
          if (attempt.ok) {
            draft = attempt.draft;
            usedAi = true;
            assistantReply = `已通过 AI 模型结合「${selectedSkill.name}」生成结构化规划草案（共 ${draft.tasks.length} 项任务），并经后端 CPM 引擎完成日期与关键路径校验。`;
          } else if (!fallbackReason) {
            fallbackReason = attempt.reason.slice(0, 180);
          }
        }
      } catch (err) {
        // AI 不可用或结构校验未过时自动回退本地确定性 Skill 引擎
        fallbackReason = `error: ${(err as Error)?.message || 'unknown'}`.slice(0, 180);
      }
    }

    if (!draft) {
      const local = buildLocalSkillDraft(profile, selectedSkill, methodParams, {
        sectionId: b.sectionId,
        planLevel: b.planLevel,
        startDate: b.startDate,
        message: b.message,
        currentDraft: b.currentDraft,
        weatherDelayDays,
      });
      draft = local.draft;
      assistantReply = local.reply;
    }

    const cpm = computeCpmSchedule(draft.tasks, draft.startDate, {
      criticalFloatThresholdDays: methodParams.cpm_wbs.criticalFloatThresholdDays,
      targetEndDate: draft.method === 'milestone_pull' ? (methodParams.milestone_pull.targetEndDate || draft.targetEndDate || profile.plannedEndDate) : undefined,
      reserveBufferDays: methodParams.milestone_pull.reserveBufferDays,
    });

    const readiness = await evaluateProjectReadiness(ctx, projectId, auth.access.sectionScopes, settings, b.sectionId);
    const rdByCode = new Map(readiness.units.map((u) => [u.workUnitCode, u.readiness]));

    await recordPlanningAiLog(ctx, {
      projectId,
      userId: auth.user.id,
      mode: usedAi ? 'llm' : 'local_fallback',
      model: usedAi ? aiCfg.model : 'local-rules',
      skillId: selectedSkill.id,
      durationMs: Date.now() - startMs,
      ok: true,
      errorMsg: fallbackReason,
    });

    return {
      ok: true,
      data: {
        draft,
        usedAi,
        fallbackReason: fallbackReason || undefined,
        skillUsed: { id: selectedSkill.id, name: selectedSkill.name, method: selectedSkill.method, isCustomized: Boolean(selectedSkill.isCustomized) },
        methodParams,
        schedule: {
          ...cpm,
          tasks: cpm.tasks.map((t) => ({
            ...t,
            readiness: t.workUnitCode ? rdByCode.get(t.workUnitCode) : undefined,
          })),
        },
        reply: assistantReply,
      },
    };
  });

  /** 两段式确认：将预览草案正式落库并可选锁定为基准基线 */
  app.post('/api/v1/projects/:projectId/planning/apply-draft', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      draft?: unknown;
      sectionId?: string;
      lockAsBaseline?: boolean;
      methodParams?: Partial<PlanningMethodParams>;
    };
    const parsed = PlanningDraftSchema.safeParse(b.draft);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, code: 'INVALID_DRAFT', msg: `规划草案结构非法：${parsed.error.issues[0]?.message || ''}` });
    }
    try {
      const result = await applyPlanningDraftInternal(ctx, projectId, auth.user.id, auth.access.sectionScopes, {
        draft: parsed.data,
        sectionId: b.sectionId,
        lockAsBaseline: b.lockAsBaseline,
        methodParams: b.methodParams,
      });
      return { ok: true, data: result };
    } catch (err) {
      const msg = (err as Error).message;
      const code = msg.startsWith('403:') ? 403 : 400;
      return reply.code(code).send({ ok: false, code: code === 403 ? 'SECTION_FORBIDDEN' : 'VALIDATION', msg: msg.replace(/^\d+:/, '') });
    }
  });

  /** 修改单条计划任务（工期/依赖/责任人/备注），默认触发整批 CPM 级联重算 */
  app.patch('/api/v1/projects/:projectId/planning/items/:itemId', async (req, reply) => {
    const { projectId, itemId } = req.params as { projectId: string; itemId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const item = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM plan_items WHERE id = ? AND project_id = ?',
      [itemId, projectId],
    );
    if (!item) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '计划任务不存在' });
    if (!ctx.rbac.isSectionAllowed(auth.access, String(item.section_id))) {
      return reply.code(403).send({ ok: false, code: 'SECTION_FORBIDDEN', msg: '无权修改该标段任务' });
    }

    const b = (req.body || {}) as {
      plannedDays?: number;
      assignee?: string;
      remark?: string;
      predecessors?: PlanPredecessor[];
    };
    if (b.plannedDays !== undefined) {
      await ctx.db.run('UPDATE plan_items SET planned_days = ? WHERE id = ?', [Math.max(1, Math.round(Number(b.plannedDays))), itemId]);
    }
    if (b.assignee !== undefined) {
      await ctx.db.run('UPDATE plan_items SET assignee = ? WHERE id = ?', [String(b.assignee).trim(), itemId]);
    }
    if (b.remark !== undefined) {
      await ctx.db.run('UPDATE plan_items SET remark = ? WHERE id = ?', [String(b.remark).trim(), itemId]);
    }
    if (Array.isArray(b.predecessors)) {
      await ctx.db.run('UPDATE plan_items SET predecessors_json = ? WHERE id = ?', [JSON.stringify(b.predecessors), itemId]);
    }

    const batchId = String(item.batch_id);
    const batch = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM plan_batches WHERE id = ?', [batchId]);
    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [projectId]);
    const settings = safeJson<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
    const methodParams = resolveMethodParams(settings);
    const autoCascade = methodParams.cpm_wbs.autoCascadeOnEdit !== false;

    const allItems = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM plan_items WHERE batch_id = ? ORDER BY seq_order ASC',
      [batchId],
    );

    if (autoCascade && batch) {
      const cpm = computeCpmSchedule(
        allItems.map((r, i) => ({
          taskKey: String(r.task_key || `T${i + 1}`),
          name: String(r.work_unit_name || ''),
          groupName: String(r.group_name || '通用分部'),
          workUnitCode: r.work_unit_id ? String(r.work_unit_code || '') : undefined,
          durationDays: Math.max(1, Number(r.planned_days || 1)),
          predecessors: safeJson<PlanPredecessor[]>(r.predecessors_json, []),
          difficultyScore: toSafeNumber(r.difficulty_score),
        })),
        String(batch.start_date || new Date().toISOString().slice(0, 10)),
        { criticalFloatThresholdDays: methodParams.cpm_wbs.criticalFloatThresholdDays },
      );

      const now = nowTimestamp();
      await ctx.db.transaction(async (tx) => {
        for (let i = 0; i < allItems.length; i += 1) {
          const r = allItems[i];
          const ct = cpm.tasks[i];
          await tx.run(
            `UPDATE plan_items SET planned_start_date = ?, planned_end_date = ?, is_critical = ?, total_float_days = ? WHERE id = ?`,
            [ct.plannedStartDate, ct.plannedEndDate, ct.isCritical ? 1 : 0, ct.totalFloatDays, String(r.id)],
          );
          if (batch.plan_type === 'baseline' && r.work_unit_id) {
            await tx.run(
              'UPDATE work_units SET planned_start_date = ?, planned_end_date = ?, updated_at = ? WHERE id = ? AND project_id = ?',
              [ct.plannedStartDate, ct.plannedEndDate, now, String(r.work_unit_id), projectId],
            );
          }
        }
        await tx.run('UPDATE plan_batches SET start_date = ?, end_date = ?, updated_at = ? WHERE id = ?', [
          cpm.startDate,
          cpm.endDate,
          now,
          batchId,
        ]);
      });
    }

    const refreshed = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM plan_items WHERE batch_id = ? ORDER BY seq_order ASC',
      [batchId],
    );
    const updatedBatch = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM plan_batches WHERE id = ?', [batchId]);
    return {
      ok: true,
      data: {
        cascaded: autoCascade,
        batch: updatedBatch ? rowToBatch(updatedBatch) : null,
        items: refreshed.map(rowToItem),
      },
    };
  });
}
