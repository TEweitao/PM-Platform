/**
 * @module server/modules/planning-engine
 * @description 确定性施工规划排期引擎（CPM 关键路径、流水步距穿插、并行批排、里程碑倒排）
 * + 通用开工就绪约束检查器 + 零外部 AI 依赖本地 Skill 规划器与自然语言草案微调器。
 */

import {
  BUILTIN_PLANNING_SKILLS,
  createDefaultPlanningMethodParams,
  createDefaultReadinessRules,
  isUnitCompleted,
  recommendEngineeringSkill,
  round2,
  toSafeNumber,
  type EngineeringCategory,
  type PlanLevel,
  type PlanPredecessor,
  type PlanningDraftSpec,
  type PlanningMethod,
  type PlanningMethodParams,
  type PlanningSkillDef,
  type ProjectSettings,
  type ReadinessRuleConfig,
  type TaskReadinessResult,
} from '@pmp/shared';
import type { AppContext } from '../core/context.js';

export interface CpmComputedTask {
  taskKey: string;
  name: string;
  groupName: string;
  workUnitCode?: string;
  durationDays: number;
  predecessors: PlanPredecessor[];
  assignee?: string;
  remark?: string;
  difficultyScore: number;
  earlyStartDay: number;
  earlyFinishDay: number;
  lateStartDay: number;
  lateFinishDay: number;
  totalFloatDays: number;
  isCritical: boolean;
  plannedStartDate: string;
  plannedEndDate: string;
}

export interface CpmScheduleResult {
  startDate: string;
  endDate: string;
  totalDays: number;
  criticalCount: number;
  gapDays: number;
  targetEndDate: string;
  warnings: string[];
  tasks: CpmComputedTask[];
}

export interface ProjectPlanningProfile {
  projectId: string;
  projectCode: string;
  projectName: string;
  projectType: string;
  plannedStartDate: string;
  plannedEndDate: string;
  targetSectionId: string | null;
  targetSectionCode: string;
  targetSectionName: string;
  totalContractAmount: number;
  unitCount: number;
  completedUnitCount: number;
  boqCategories: Array<{ category: string; amount: number; pct: number }>;
  units: Array<{
    id: string;
    code: string;
    name: string;
    region: string;
    currentStage: string;
    sectionId: string | null;
    sectionCode: string;
    drawingNo: string;
    estimatedAmount: number;
    hasDrawingAttachment: boolean;
  }>;
  activePermitCount: number;
  openCriticalIssueCount: number;
  recommendedCategory: EngineeringCategory;
  recommendedSkillId: string;
  recommendedMethod: PlanningMethod;
  recommendReason: string;
}

function safeJson<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw) as T;
  } catch {
    // 忽略脏 JSON
  }
  return fallback;
}

export function isIsoDate(d: unknown): d is string {
  return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
}

export function addDaysIso(dateStr: string, days: number): string {
  const base = isIsoDate(dateStr) ? new Date(`${dateStr}T00:00:00Z`) : new Date();
  base.setUTCDate(base.getUTCDate() + Math.round(days));
  return base.toISOString().slice(0, 10);
}

export function diffDaysIso(startStr: string, endStr: string): number {
  const a = Date.parse(`${startStr}T00:00:00Z`);
  const b = Date.parse(`${endStr}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

/** 合并显性规划方法参数（确保所有字段始终存在默认值） */
export function resolveMethodParams(settings?: ProjectSettings | null, overrides?: Partial<PlanningMethodParams>): PlanningMethodParams {
  const def = createDefaultPlanningMethodParams();
  const saved = settings?.planning?.methodParams;
  return {
    cpm_wbs: { ...def.cpm_wbs, ...(saved?.cpm_wbs || {}), ...(overrides?.cpm_wbs || {}) },
    flow_section: { ...def.flow_section, ...(saved?.flow_section || {}), ...(overrides?.flow_section || {}) },
    parallel_batch: { ...def.parallel_batch, ...(saved?.parallel_batch || {}), ...(overrides?.parallel_batch || {}) },
    milestone_pull: { ...def.milestone_pull, ...(saved?.milestone_pull || {}), ...(overrides?.milestone_pull || {}) },
  };
}

/** 合并显性开工就绪检查规则 */
export function resolveReadinessRules(settings?: ProjectSettings | null): ReadinessRuleConfig {
  const def = createDefaultReadinessRules();
  const saved = settings?.planning?.readinessRules;
  if (!saved) return def;
  return {
    checkPermits: saved.checkPermits ?? def.checkPermits,
    permitSeverity: saved.permitSeverity || def.permitSeverity,
    checkDrawings: saved.checkDrawings ?? def.checkDrawings,
    drawingSeverity: saved.drawingSeverity || def.drawingSeverity,
    checkCriticalIssues: saved.checkCriticalIssues ?? def.checkCriticalIssues,
    issueSeverity: saved.issueSeverity || def.issueSeverity,
    customChecks: Array.isArray(saved.customChecks) ? saved.customChecks : def.customChecks,
  };
}

/**
 * 确定性 CPM 关键路径计算引擎（支持 FS / SS + lagDays、循环依赖自动断环保护、倒排缺口分析）
 */
export function computeCpmSchedule(
  rawTasks: PlanningDraftSpec['tasks'],
  startDateInput: string,
  opts: {
    criticalFloatThresholdDays?: number;
    targetEndDate?: string;
    reserveBufferDays?: number;
  } = {},
): CpmScheduleResult {
  const startDate = isIsoDate(startDateInput) ? startDateInput : new Date().toISOString().slice(0, 10);
  const floatThreshold = Math.max(0, Math.round(Number(opts.criticalFloatThresholdDays ?? 0)));
  const warnings: string[] = [];

  if (!rawTasks.length) {
    return { startDate, endDate: startDate, totalDays: 0, criticalCount: 0, gapDays: 0, targetEndDate: opts.targetEndDate || '', warnings, tasks: [] };
  }

  // 去重并建立任务索引
  const seenKeys = new Set<string>();
  const tasks = rawTasks.map((t, idx) => {
    let key = String(t.taskKey || `T${idx + 1}`).trim();
    if (seenKeys.has(key)) key = `${key}_${idx + 1}`;
    seenKeys.add(key);
    return {
      ...t,
      taskKey: key,
      durationDays: Math.max(1, Math.round(Number(t.durationDays) || 1)),
      predecessors: Array.isArray(t.predecessors) ? t.predecessors.filter((p) => p.key !== key) : [],
    };
  });
  const keySet = new Set(tasks.map((t) => t.taskKey));
  for (const t of tasks) {
    t.predecessors = t.predecessors.filter((p) => keySet.has(p.key));
  }

  // Kahn 拓扑排序（遇到环路则自动断环并记录警告）
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const t of tasks) {
    inDegree.set(t.taskKey, t.predecessors.length);
    adj.set(t.taskKey, []);
  }
  for (const t of tasks) {
    for (const p of t.predecessors) {
      adj.get(p.key)?.push(t.taskKey);
    }
  }
  const queue: string[] = [];
  for (const t of tasks) {
    if ((inDegree.get(t.taskKey) || 0) === 0) queue.push(t.taskKey);
  }
  const topoOrder: string[] = [];
  const taskByKey = new Map(tasks.map((t) => [t.taskKey, t]));
  while (queue.length > 0) {
    const k = queue.shift()!;
    topoOrder.push(k);
    for (const nextKey of adj.get(k) || []) {
      const nd = (inDegree.get(nextKey) || 0) - 1;
      inDegree.set(nextKey, nd);
      if (nd === 0) queue.push(nextKey);
    }
  }
  if (topoOrder.length < tasks.length) {
    warnings.push('检测到依赖环路，已自动忽略成环引用以完成排期');
    const inOrder = new Set(topoOrder);
    for (const t of tasks) {
      if (!inOrder.has(t.taskKey)) {
        t.predecessors = t.predecessors.filter((p) => inOrder.has(p.key));
        topoOrder.push(t.taskKey);
        inOrder.add(t.taskKey);
      }
    }
  }

  // 正向推算（Early Start / Early Finish，采用 0-based 天偏移）
  const es = new Map<string, number>();
  const ef = new Map<string, number>();
  for (const k of topoOrder) {
    const t = taskByKey.get(k)!;
    let startOffset = 0;
    for (const p of t.predecessors) {
      const pEs = es.get(p.key) ?? 0;
      const pEf = ef.get(p.key) ?? 0;
      const lag = Math.round(Number(p.lagDays) || 0);
      const candidate = p.type === 'SS' ? pEs + lag : pEf + lag;
      if (candidate > startOffset) startOffset = candidate;
    }
    const safeStart = Math.max(0, startOffset);
    es.set(k, safeStart);
    ef.set(k, safeStart + t.durationDays);
  }

  const totalDays = Math.max(1, ...Array.from(ef.values()));
  const targetEndDate = isIsoDate(opts.targetEndDate) ? opts.targetEndDate : '';
  const reserveDays = Math.max(0, Math.round(Number(opts.reserveBufferDays ?? 0)));
  let projectHorizon = totalDays;
  let gapDays = 0;
  if (targetEndDate) {
    const allowedDays = Math.max(1, diffDaysIso(startDate, targetEndDate) - reserveDays);
    if (totalDays > allowedDays) {
      gapDays = totalDays - allowedDays;
      warnings.push(`当前排期需 ${totalDays} 天，超出目标工期（含预留 ${reserveDays} 天缓冲）${gapDays} 天，建议增加并行作业面或压缩关键路径`);
    }
    projectHorizon = Math.max(totalDays, allowedDays);
  }

  // 反向推算（Late Start / Late Finish & Total Float）
  const succs = new Map<string, Array<{ succKey: string; type: 'FS' | 'SS'; lag: number }>>();
  for (const t of tasks) succs.set(t.taskKey, []);
  for (const t of tasks) {
    for (const p of t.predecessors) {
      succs.get(p.key)?.push({ succKey: t.taskKey, type: p.type, lag: Math.round(Number(p.lagDays) || 0) });
    }
  }
  const ls = new Map<string, number>();
  const lf = new Map<string, number>();
  for (let i = topoOrder.length - 1; i >= 0; i -= 1) {
    const k = topoOrder[i];
    const t = taskByKey.get(k)!;
    let latestFinish = projectHorizon;
    for (const sc of succs.get(k) || []) {
      const sLs = ls.get(sc.succKey) ?? projectHorizon;
      const candidateLf = sc.type === 'SS' ? sLs - sc.lag + t.durationDays : sLs - sc.lag;
      if (candidateLf < latestFinish) latestFinish = candidateLf;
    }
    lf.set(k, latestFinish);
    ls.set(k, latestFinish - t.durationDays);
  }

  const computed: CpmComputedTask[] = tasks.map((t) => {
    const s = es.get(t.taskKey) ?? 0;
    const f = ef.get(t.taskKey) ?? t.durationDays;
    const lS = ls.get(t.taskKey) ?? s;
    const lF = lf.get(t.taskKey) ?? f;
    const totalFloat = Math.max(0, Math.min(lS - s, lF - f));
    const isCritical = totalFloat <= floatThreshold || (gapDays > 0 && f >= totalDays);
    return {
      taskKey: t.taskKey,
      name: t.name,
      groupName: t.groupName || '通用分部',
      workUnitCode: t.workUnitCode,
      durationDays: t.durationDays,
      predecessors: t.predecessors,
      assignee: t.assignee,
      remark: t.remark,
      difficultyScore: round2(Number(t.difficultyScore ?? 50)),
      earlyStartDay: s,
      earlyFinishDay: f,
      lateStartDay: lS,
      lateFinishDay: lF,
      totalFloatDays: totalFloat,
      isCritical,
      plannedStartDate: addDaysIso(startDate, s),
      plannedEndDate: addDaysIso(startDate, Math.max(s, f - 1)),
    };
  });

  const endDate = addDaysIso(startDate, totalDays - 1);
  return {
    startDate,
    endDate,
    totalDays,
    criticalCount: computed.filter((c) => c.isCritical).length,
    gapDays,
    targetEndDate,
    warnings,
    tasks: computed,
  };
}

/** 采集当前项目完整画像（供 AI 规划师与本地 Skill 引擎共用） */
export async function buildProjectPlanningProfile(
  ctx: AppContext,
  projectId: string,
  sectionScopes: string[],
  sectionId?: string,
): Promise<ProjectPlanningProfile> {
  const proj = await ctx.db.queryOne<{
    id: string;
    code: string;
    name: string;
    project_type: string;
    planned_start_date: string;
    planned_end_date: string;
    settings_json: string;
  }>(
    'SELECT id, code, name, project_type, planned_start_date, planned_end_date, settings_json FROM projects WHERE id = ?',
    [projectId],
  );
  if (!proj) throw new Error('项目不存在');
  const settings = safeJson<ProjectSettings>(proj.settings_json, {} as ProjectSettings);
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
  const allowAll = sectionScopes.includes('ALL');

  const [allSections, allUnits, baselines, permitRows, issueRows, drawAttRows] = await Promise.all([
    ctx.db.query<Record<string, unknown>>('SELECT * FROM sections WHERE project_id = ? ORDER BY code ASC', [projectId]),
    ctx.db.query<Record<string, unknown>>(
      `SELECT u.*, s.code AS section_code FROM work_units u LEFT JOIN sections s ON s.id = u.section_id WHERE u.project_id = ? ORDER BY u.code ASC`,
      [projectId],
    ),
    ctx.db.query<{ section_id: string; category: string; amt: number }>(
      `SELECT bl.section_id, b.category, (bl.baseline_qty * bl.unit_price) AS amt
       FROM boq_section_baselines bl INNER JOIN boq_items b ON b.id = bl.boq_item_id
       WHERE bl.project_id = ?`,
      [projectId],
    ),
    ctx.db.query<{ section_id: string | null }>(
      `SELECT section_id FROM ledger_records WHERE project_id = ? AND resource_type = 'permits' AND status NOT IN ('已失效','已退回','已取消')`,
      [projectId],
    ),
    ctx.db.query<{ section_id: string | null; severity: string; status: string }>(
      `SELECT section_id, severity, status FROM unit_issues WHERE project_id = ? AND status != '已闭环'`,
      [projectId],
    ),
    ctx.db.query<{ biz_id: string }>(
      `SELECT biz_id FROM attachments WHERE project_id = ? AND biz_type IN ('unit_drawing', 'drawing')`,
      [projectId],
    ),
  ]);

  const inScope = (sid: string | null) => {
    if (sectionId && sid !== sectionId) return false;
    if (allowAll) return true;
    return Boolean(sid && sectionScopes.includes(sid));
  };

  const targetSec = sectionId ? allSections.find((s) => String(s.id) === sectionId) : null;
  const scopedSecs = allSections.filter((s) => inScope(String(s.id)));
  const scopedUnits = allUnits.filter((u) => inScope(u.section_id ? String(u.section_id) : null));
  const scopedBaselines = baselines.filter((b) => inScope(b.section_id));
  const drawSet = new Set(drawAttRows.map((a) => a.biz_id));

  const catMap = new Map<string, number>();
  let totalBoq = 0;
  for (const b of scopedBaselines) {
    const amt = Math.max(0, toSafeNumber(b.amt));
    catMap.set(b.category || '其他', round2((catMap.get(b.category || '其他') || 0) + amt));
    totalBoq = round2(totalBoq + amt);
  }
  const boqCategories = Array.from(catMap.entries())
    .map(([category, amount]) => ({ category, amount, pct: totalBoq > 0 ? round2((amount / totalBoq) * 100) : 0 }))
    .sort((a, b) => b.amount - a.amount);

  const rec = recommendEngineeringSkill(
    `${proj.project_type || ''} ${targetSec ? String(targetSec.name || '') : ''}`,
    boqCategories.map((c) => c.category),
  );

  return {
    projectId,
    projectCode: proj.code,
    projectName: proj.name,
    projectType: proj.project_type || '通用工程',
    plannedStartDate: String(targetSec?.planned_start_date || proj.planned_start_date || new Date().toISOString().slice(0, 10)),
    plannedEndDate: String(targetSec?.planned_end_date || proj.planned_end_date || addDaysIso(new Date().toISOString().slice(0, 10), 120)),
    targetSectionId: targetSec ? String(targetSec.id) : null,
    targetSectionCode: targetSec ? String(targetSec.code) : '',
    targetSectionName: targetSec ? String(targetSec.name) : '全项目授权范围',
    totalContractAmount: round2(scopedSecs.reduce((s, r) => s + toSafeNumber(r.contract_amount), 0)),
    unitCount: scopedUnits.length,
    completedUnitCount: scopedUnits.filter((u) => isUnitCompleted(String(u.current_stage), completedStages)).length,
    boqCategories,
    units: scopedUnits.map((u) => ({
      id: String(u.id),
      code: String(u.code),
      name: String(u.name),
      region: String(u.region || ''),
      currentStage: String(u.current_stage || ''),
      sectionId: u.section_id ? String(u.section_id) : null,
      sectionCode: String(u.section_code || ''),
      drawingNo: String(u.drawing_no || ''),
      estimatedAmount: toSafeNumber(u.estimated_amount),
      hasDrawingAttachment: drawSet.has(String(u.id)),
    })),
    activePermitCount: permitRows.filter((p) => inScope(p.section_id)).length,
    openCriticalIssueCount: issueRows.filter((i) => inScope(i.section_id) && ['高', '紧急'].includes(i.severity)).length,
    recommendedCategory: settings.planning?.engineeringCategory && settings.planning.engineeringCategory !== 'general'
      ? settings.planning.engineeringCategory
      : rec.category,
    recommendedSkillId: settings.planning?.defaultSkillId || rec.skillId,
    recommendedMethod: settings.planning?.defaultMethod || rec.method,
    recommendReason: rec.reason,
  };
}

/** 评估项目或标段及各作业单元的通用开工就绪度（读取显性配置 readinessRules） */
export async function evaluateProjectReadiness(
  ctx: AppContext,
  projectId: string,
  sectionScopes: string[],
  settings: ProjectSettings,
  sectionId?: string,
): Promise<{
  rules: ReadinessRuleConfig;
  summary: { total: number; ready: number; warn: number; blocked: number };
  sectionPermits: Record<string, number>;
  units: Array<{
    workUnitId: string;
    workUnitCode: string;
    workUnitName: string;
    sectionId: string | null;
    sectionCode: string;
    currentStage: string;
    readiness: TaskReadinessResult;
  }>;
}> {
  const rules = resolveReadinessRules(settings);
  const allowAll = sectionScopes.includes('ALL');

  const [units, permits, issues, drawAtts] = await Promise.all([
    ctx.db.query<Record<string, unknown>>(
      `SELECT u.id, u.code, u.name, u.section_id, u.current_stage, u.drawing_no, s.code AS section_code
       FROM work_units u LEFT JOIN sections s ON s.id = u.section_id
       WHERE u.project_id = ? ORDER BY u.code ASC`,
      [projectId],
    ),
    ctx.db.query<{ section_id: string | null }>(
      `SELECT section_id FROM ledger_records WHERE project_id = ? AND resource_type = 'permits' AND status NOT IN ('已失效','已退回','已取消')`,
      [projectId],
    ),
    ctx.db.query<{ work_unit_id: string | null; work_unit_code: string; section_id: string | null; severity: string }>(
      `SELECT work_unit_id, work_unit_code, section_id, severity FROM unit_issues WHERE project_id = ? AND status != '已闭环'`,
      [projectId],
    ),
    ctx.db.query<{ biz_id: string }>(
      `SELECT biz_id FROM attachments WHERE project_id = ? AND biz_type IN ('unit_drawing', 'drawing')`,
      [projectId],
    ),
  ]);

  const permitCountBySec: Record<string, number> = {};
  for (const p of permits) {
    const k = p.section_id || '_ALL';
    permitCountBySec[k] = (permitCountBySec[k] || 0) + 1;
  }
  const drawSet = new Set(drawAtts.map((a) => a.biz_id));

  const scopedUnits = units.filter((u) => {
    const sid = u.section_id ? String(u.section_id) : null;
    if (sectionId && sid !== sectionId) return false;
    return allowAll || Boolean(sid && sectionScopes.includes(sid));
  });

  let ready = 0;
  let warn = 0;
  let blocked = 0;
  const outUnits = scopedUnits.map((u) => {
    const uid = String(u.id);
    const sid = u.section_id ? String(u.section_id) : null;
    const code = String(u.code);
    const checks: TaskReadinessResult['checks'] = [];
    const missingItems: string[] = [];

    if (rules.checkPermits) {
      const hasPermit = Boolean((sid && permitCountBySec[sid]) || permitCountBySec._ALL);
      checks.push({ key: 'permits', label: '有效审批许可', passed: hasPermit, severity: rules.permitSeverity });
      if (!hasPermit) missingItems.push('缺少有效审批许可');
    }
    if (rules.checkDrawings) {
      const hasDrawing = Boolean(String(u.drawing_no || '').trim() || drawSet.has(uid));
      checks.push({ key: 'drawings', label: '图纸编号/图纸附件到位', passed: hasDrawing, severity: rules.drawingSeverity });
      if (!hasDrawing) missingItems.push('缺少图纸信息');
    }
    if (rules.checkCriticalIssues) {
      const critCount = issues.filter(
        (i) => (i.work_unit_id === uid || i.work_unit_code === code) && ['高', '紧急'].includes(i.severity),
      ).length;
      const passed = critCount === 0;
      checks.push({ key: 'critical_issues', label: '高危/紧急卡点清零', passed, severity: rules.issueSeverity });
      if (!passed) missingItems.push(`存在 ${critCount} 项高危未闭环卡点`);
    }
    for (const cc of rules.customChecks) {
      if (cc.required) {
        checks.push({ key: cc.key, label: cc.label, passed: true, severity: 'warn' });
      }
    }

    const hasBlock = checks.some((c) => !c.passed && c.severity === 'block');
    const hasWarn = checks.some((c) => !c.passed && c.severity === 'warn');
    const status: TaskReadinessResult['status'] = hasBlock ? 'blocked' : hasWarn ? 'warn' : 'ready';
    if (status === 'ready') ready += 1;
    else if (status === 'warn') warn += 1;
    else blocked += 1;

    return {
      workUnitId: uid,
      workUnitCode: code,
      workUnitName: String(u.name),
      sectionId: sid,
      sectionCode: String(u.section_code || ''),
      currentStage: String(u.current_stage || ''),
      readiness: { status, missingItems, checks },
    };
  });

  return {
    rules,
    summary: { total: outUnits.length, ready, warn, blocked },
    sectionPermits: permitCountBySec,
    units: outUnits,
  };
}

/** 合并出厂预设 Skill 存档与项目数据库覆盖/自定义 Skill */
export async function listProjectPlanningSkills(ctx: AppContext, projectId: string): Promise<PlanningSkillDef[]> {
  const rows = await ctx.db.query<Record<string, unknown>>(
    'SELECT * FROM planning_skills WHERE project_id = ? ORDER BY updated_at DESC',
    [projectId],
  );
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of rows) byId.set(String(r.skill_id), r);

  const result: PlanningSkillDef[] = [];
  for (const preset of BUILTIN_PLANNING_SKILLS) {
    const ov = byId.get(preset.id);
    if (ov) {
      byId.delete(preset.id);
      result.push({
        id: preset.id,
        name: String(ov.name || preset.name),
        description: String(ov.description || preset.description),
        method: (String(ov.method || preset.method) as PlanningMethod),
        engineeringCategories: safeJson(ov.engineering_categories_json, preset.engineeringCategories),
        triggerHint: String(ov.trigger_hint || preset.triggerHint),
        systemPrompt: String(ov.system_prompt || preset.systemPrompt),
        defaultPhases: safeJson(ov.default_phases_json, preset.defaultPhases),
        riskChecklist: safeJson(ov.risk_checklist_json, preset.riskChecklist),
        defaultParams: safeJson(ov.default_params_json, preset.defaultParams),
        isBuiltin: true,
        isCustomized: true,
        enabled: Number(ov.enabled ?? 1) === 1,
      });
    } else {
      result.push(structuredClone({ ...preset, isCustomized: false }));
    }
  }
  for (const custom of byId.values()) {
    result.push({
      id: String(custom.skill_id),
      name: String(custom.name || '自定义规划 Skill'),
      description: String(custom.description || ''),
      method: (String(custom.method || 'cpm_wbs') as PlanningMethod),
      engineeringCategories: safeJson(custom.engineering_categories_json, ['general']),
      triggerHint: String(custom.trigger_hint || ''),
      systemPrompt: String(custom.system_prompt || ''),
      defaultPhases: safeJson(custom.default_phases_json, []),
      riskChecklist: safeJson(custom.risk_checklist_json, []),
      defaultParams: safeJson(custom.default_params_json, {}),
      isBuiltin: false,
      isCustomized: true,
      enabled: Number(custom.enabled ?? 1) === 1,
    });
  }
  return result;
}

/**
 * 零外部 AI 依赖的本地确定性 Skill 规划器与自然语言草案微调器
 */
export function buildLocalSkillDraft(
  profile: ProjectPlanningProfile,
  skill: PlanningSkillDef,
  methodParams: PlanningMethodParams,
  opts: {
    sectionId?: string;
    planLevel?: PlanLevel;
    startDate?: string;
    message?: string;
    currentDraft?: PlanningDraftSpec | null;
    weatherDelayDays?: number;
  } = {},
): { draft: PlanningDraftSpec; reply: string } {
  const startDate = isIsoDate(opts.startDate) ? opts.startDate : profile.plannedStartDate;
  const planLevel: PlanLevel = opts.planLevel || 'phase';
  const msg = String(opts.message || '').trim();

  // 若用户携带现有草案并提出常见修改指令，则执行确定性局部修改！
  if (opts.currentDraft && opts.currentDraft.tasks.length > 0 && msg) {
    const next = structuredClone(opts.currentDraft);
    const changes: string[] = [];

    const shrinkMatch = msg.match(/(?:压缩|缩短|提前)\s*(\d+)\s*天/);
    if (shrinkMatch) {
      const n = Number(shrinkMatch[1]);
      let left = n;
      // 优先从工期最长的任务逐天压减，保留最短 1 天
      const sortedIdx = next.tasks
        .map((t, i) => ({ i, d: t.durationDays }))
        .sort((a, b) => b.d - a.d);
      while (left > 0) {
        let progressed = false;
        for (const it of sortedIdx) {
          if (left <= 0) break;
          if (next.tasks[it.i].durationDays > 2) {
            next.tasks[it.i].durationDays -= 1;
            left -= 1;
            progressed = true;
          }
        }
        if (!progressed) break;
      }
      changes.push(`已尝试压缩工期 ${n - left} 天`);
    }

    const extendMatch = msg.match(/(?:延长|增加|顺延)\s*(\d+)\s*天/);
    if (extendMatch) {
      const n = Number(extendMatch[1]);
      if (next.tasks.length > 0) {
        next.tasks[next.tasks.length - 1].durationDays += n;
      }
      changes.push(`已将收尾/主控工期顺延 ${n} 天`);
    }

    const addPreMatch = msg.match(/(?:添加|新增|增加)(?:一个|个)?(?:前置)?(?:节点|任务)[：:\s]*([\u4e00-\u9fa5a-zA-Z0-9_-]{2,20})/);
    if (addPreMatch) {
      const nodeName = addPreMatch[1];
      const newKey = `T_PRE_${Date.now().toString(36).slice(-4)}`;
      const firstKey = next.tasks[0]?.taskKey;
      next.tasks.unshift({
        taskKey: newKey,
        name: nodeName,
        groupName: '前置准入',
        durationDays: 5,
        predecessors: [],
        remark: '由对话指令新增的前置控制节点',
      });
      if (firstKey) {
        next.tasks[1].predecessors = [{ key: newKey, type: 'FS', lagDays: 0 }, ...next.tasks[1].predecessors];
      }
      changes.push(`已在计划最前新增前置节点「${nodeName}」（5 天）并建立 FS 依赖`);
    }

    if (/流水/.test(msg)) {
      next.method = 'flow_section';
      changes.push('已切换为流水施工法策略');
    } else if (/并行|批排/.test(msg)) {
      next.method = 'parallel_batch';
      changes.push('已切换为多作业面并行批排策略');
    } else if (/倒排/.test(msg)) {
      next.method = 'milestone_pull';
      next.targetEndDate = methodParams.milestone_pull.targetEndDate || profile.plannedEndDate;
      changes.push('已切换为里程碑倒排核验策略');
    }

    const pctMatch = msg.match(/(?:压缩|加速)\s*(\d+)\s*%/);
    if (pctMatch && !shrinkMatch) {
      const pct = Math.min(50, Math.max(5, Number(pctMatch[1])));
      next.tasks.forEach((t) => {
        t.durationDays = Math.max(1, Math.round(t.durationDays * (1 - pct / 100)));
      });
      changes.push(`已按 ${pct}% 比例压减各任务工期`);
    }

    if (changes.length > 0) {
      next.rationale = `${next.rationale}\n[对话调整] ${changes.join('；')}。`.trim();
      return {
        draft: next,
        reply: `已按您的指令调整当前规划草案并重算 CPM 关键路径：\n- ${changes.join('\n- ')}\n请查看左侧横道图，确认无误后可点击「确认应用并落库」或「锁定为基准基线」。`,
      };
    }
  }

  // 全新按 Skill 方法生成结构化规划草案
  const phases = skill.defaultPhases.length > 0 ? skill.defaultPhases : BUILTIN_PLANNING_SKILLS[6].defaultPhases;
  const totalSpan = Math.max(30, diffDaysIso(startDate, profile.plannedEndDate) || 90);
  const weatherBuf = Math.max(0, Number(opts.weatherDelayDays || 0));
  const tasks: PlanningDraftSpec['tasks'] = [];
  const units = profile.units;

  if (skill.method === 'parallel_batch' && units.length > 0) {
    // 多作业面并行批排法：按显性配置参数 + 班组轮转槽位建立链式任务
    const p = methodParams.parallel_batch;
    const crews = Math.max(1, Math.round(p.crewCount));
    const eff = Math.min(3, Math.max(0.3, Number(p.efficiencyFactor || 1)));
    const avgDays = Math.max(1, Number(p.avgDaysPerUnit || 12));
    const maxAmt = Math.max(1, ...units.map((u) => u.estimatedAmount));
    const sorted = [...units].sort((a, b) => b.estimatedAmount - a.estimatedAmount);
    const crewLastKey: Array<string | null> = Array.from({ length: crews }, () => null);

    sorted.forEach((u, idx) => {
      const score = round2(Math.min(100, (u.estimatedAmount / maxAmt) * 80 + (u.drawingNo ? 20 : 0)));
      const days = Math.max(1, Math.round((avgDays * (0.7 + score / 150)) / eff));
      const crewIdx = idx % crews;
      const key = `U_${idx + 1}`;
      const prevKey = crewLastKey[crewIdx];
      tasks.push({
        taskKey: key,
        name: `${u.code} ${u.name}`,
        groupName: `班组 ${crewIdx + 1}`,
        workUnitCode: u.code,
        durationDays: days,
        predecessors: prevKey ? [{ key: prevKey, type: 'FS', lagDays: 0 }] : [],
        difficultyScore: score,
        remark: `并行班组${crewIdx + 1}${weatherBuf > 0 && idx === 0 ? `·含降雨缓冲${weatherBuf}天` : ''}`,
      });
      crewLastKey[crewIdx] = key;
    });
  } else if (skill.method === 'flow_section' && units.length > 0) {
    // 流水施工法：先放 1 个公共准备节点，再按显性流水步距错开推进各作业单元
    const fp = methodParams.flow_section;
    const stepDays = Math.max(1, Math.round(fp.flowStepDays));
    const crews = Math.max(1, Math.round(fp.parallelCrews));
    const orderedUnits = [...units];
    if (fp.sectionOrder === 'amount') orderedUnits.sort((a, b) => b.estimatedAmount - a.estimatedAmount);
    else if (fp.sectionOrder === 'priority') orderedUnits.sort((a, b) => Number(b.drawingNo ? 1 : 0) - Number(a.drawingNo ? 1 : 0));

    const prepDays = Math.max(3, Math.round(totalSpan * 0.08));
    tasks.push({
      taskKey: 'FLOW_PREP',
      name: phases[0]?.name || '勘察放线与开工准入准备',
      groupName: '前期准备',
      durationDays: prepDays + weatherBuf,
      predecessors: [],
      remark: '核查许可、图纸及高危卡点就绪条件',
    });

    const perUnitDays = Math.max(5, Math.round(((totalSpan - prepDays) / Math.max(1, Math.ceil(orderedUnits.length / crews))) * (1 + fp.overlapRatio * 0.25)));
    orderedUnits.forEach((u, idx) => {
      const key = `F_${idx + 1}`;
      const laneIdx = idx % crews;
      const preds: PlanPredecessor[] = idx < crews
        ? [{ key: 'FLOW_PREP', type: 'FS', lagDays: laneIdx * stepDays }]
        : [{ key: `F_${idx + 1 - crews}`, type: 'SS', lagDays: stepDays }];
      tasks.push({
        taskKey: key,
        name: `${u.code} ${u.name}`,
        groupName: u.region || `流水段 ${laneIdx + 1}`,
        workUnitCode: u.code,
        durationDays: Math.min(perUnitDays, 45),
        predecessors: preds,
        difficultyScore: 55,
        remark: `流水队${laneIdx + 1} · 步距 ${stepDays} 天`,
      });
    });

    tasks.push({
      taskKey: 'FLOW_CLOSE',
      name: phases[phases.length - 1]?.name || '联合验收与归档',
      groupName: '验收收口',
      durationDays: Math.max(5, Math.round(totalSpan * 0.08)),
      predecessors: orderedUnits.slice(-Math.min(crews, orderedUnits.length)).map((_, i) => ({
        key: `F_${orderedUnits.length - i}`,
        type: 'FS' as const,
        lagDays: 0,
      })),
      remark: '汇总分段验收资料与一图一档归档',
    });
  } else {
    // 关键路径法 (cpm_wbs) / 倒排拉动法 (milestone_pull)：构建标准 WBS 阶段主干 + 挂载代表性单元工作包
    const cp = methodParams.cpm_wbs;
    const totalWeight = phases.reduce((s, ph) => s + Math.max(1, ph.weightPct), 0);
    let prevKey = '';
    const effectiveSpan = skill.method === 'milestone_pull'
      ? Math.max(20, totalSpan - Math.max(0, methodParams.milestone_pull.reserveBufferDays))
      : totalSpan;

    phases.forEach((ph, idx) => {
      const key = `P_${ph.key || idx + 1}`;
      const dur = Math.max(3, Math.round((effectiveSpan * Math.max(1, ph.weightPct)) / totalWeight));
      const unitRef = idx === Math.floor(phases.length / 2) && units.length > 0 ? undefined : undefined;
      tasks.push({
        taskKey: key,
        name: ph.name,
        groupName: '主控阶段',
        workUnitCode: unitRef,
        durationDays: dur + (idx === 0 ? weatherBuf : 0),
        predecessors: prevKey
          ? [{ key: prevKey, type: ph.depType || cp.defaultDependencyType, lagDays: ph.lagDays || (ph.depType === 'FS' ? cp.defaultBufferDays : 0) }]
          : [],
        remark: ph.note,
      });
      prevKey = key;
    });

    // 若有作业单元且数量适中（<=12），挂接在主体实施阶段形成完整 WBS 视图
    const mainPhaseKey = tasks[Math.min(1, tasks.length - 1)]?.taskKey;
    const mountUnits = units.slice(0, 12);
    if (mountUnits.length > 0 && mainPhaseKey) {
      const perDays = Math.max(4, Math.round(effectiveSpan * 0.25));
      mountUnits.forEach((u, idx) => {
        tasks.push({
          taskKey: `WU_${idx + 1}`,
          name: `${u.code} ${u.name}`,
          groupName: u.region || '作业单元包',
          workUnitCode: u.code,
          durationDays: perDays,
          predecessors: [{ key: mainPhaseKey, type: 'SS', lagDays: idx * 3 }],
          remark: '关联真实作业单元，自动联动实际进度',
        });
      });
    }
  }

  const draft: PlanningDraftSpec = {
    name: `${profile.targetSectionCode || profile.projectCode} · ${skill.name}`,
    sectionId: opts.sectionId || profile.targetSectionId || undefined,
    planLevel,
    method: skill.method,
    skillId: skill.id,
    startDate,
    targetEndDate: skill.method === 'milestone_pull'
      ? (methodParams.milestone_pull.targetEndDate || profile.plannedEndDate)
      : profile.plannedEndDate,
    rationale: `依据项目画像（${profile.unitCount} 个作业单元、${profile.boqCategories.length} 个清单专业、有效许可 ${profile.activePermitCount} 份、高危卡点 ${profile.openCriticalIssueCount} 项），采用 Skill「${skill.name}」与当前显性化方法参数生成。`,
    risks: skill.riskChecklist.slice(0, 6),
    tasks,
  };

  return {
    draft,
    reply: `已使用 **${skill.name}** 基于项目真实画像为您生成结构化施工规划草案（共 **${tasks.length}** 项任务）。\n- 您可以继续对话微调，例如：「压缩 10 天」「添加一个前置节点：图纸会审」「改用流水施工法」；\n- 满意后点击左侧 **「确认应用并落库」** 或 **「锁定为基准基线」** 正式生效。`,
  };
}
