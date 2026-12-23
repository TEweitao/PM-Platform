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
  createDefaultPlanningConfig,
  isUnitCompleted,
  round2,
  toSafeNumber,
  type DifficultyFactorDef,
  type PlanBatchRecord,
  type PlanItemRecord,
  type ProjectSettings,
  type ScheduleCurvePayload,
  type ScheduleCurvePoint,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { fetchProjectWeatherForecast } from './weather.js';

function safeJson<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw) as T;
  } catch {
    // 忽略脏 JSON
  }
  return fallback;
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
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    batchId: String(r.batch_id),
    sectionId: String(r.section_id),
    workUnitId: String(r.work_unit_id),
    workUnitCode: String(r.work_unit_code || ''),
    workUnitName: String(r.work_unit_name || ''),
    difficultyScore: toSafeNumber(r.difficulty_score),
    difficultyLevel: lvl === '高' || lvl === '中' ? lvl : '低',
    seqOrder: Number(r.seq_order || 0),
    plannedStartDate: String(r.planned_start_date || ''),
    plannedEndDate: String(r.planned_end_date || ''),
    plannedDays: Number(r.planned_days || 0),
    remark: String(r.remark || ''),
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
        ctx.rbac.isSectionAllowed(auth.access, u.section_id ? String(u.section_id) : null) &&
        (!q.sectionId || u.section_id === q.sectionId),
    );
    const scored = scoreUnitsByFactors(scoped, factors);

    return {
      ok: true,
      data: {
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
      },
    };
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
    const field = String(q.field || 'region').trim();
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
        ctx.rbac.isSectionAllowed(auth.access, u.section_id ? String(u.section_id) : null) &&
        (!q.sectionId || u.section_id === q.sectionId),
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
      let rawVal: unknown = '';
      if (field === 'sectionCode') rawVal = u.section_code || '未分配标段';
      else rawVal = getUnitFieldValue(u, field);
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

    const outlineMarkdown = [
      `# ${proj?.name || '工程项目'} · 按「${fieldLabel}」分类汇报大纲`,
      `统计单元总数：${scoped.length} 个，分类数量：${buckets.length} 类`,
      '',
      ...buckets.map(
        (b, i) =>
          `${i + 1}. **${b.label}**：共 ${b.unitCount} 项（已完工 ${b.completedCount} 项，完工率 ${b.completionRate}%，估算造价 ¥${b.estimatedAmount.toLocaleString('zh-CN')}）`,
      ),
    ].join('\n');

    return {
      ok: true,
      data: {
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
        outlineMarkdown,
      },
    };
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
}
