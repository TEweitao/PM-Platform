/**
 * @module server/modules/unit-analytics
 * @description 跨表作业单元 × 工程量清单集合聚合引擎、清单字典查询、UTF-8 BOM CSV 构建及工具输出安全序列化器。
 * 供内置 AI Agent（ai-tools.ts）与开放外部 Agent API（agent-api.ts）共同复用，严格落实标段 Scope 隔离。
 */

import {
  cleanIssueText,
  isPlaceholderIssue,
  isUnitCompleted,
  normalizeOnlyMode,
  round2,
  toSafeNumber,
  unwrapRecordFields,
  type ProjectAccessContext,
  type ProjectSettings,
} from '@pmp/shared';
import type { AppContext } from '../core/context.js';

export type OnlyMode = 'strict' | 'same_category' | 'ignore_auxiliary';

export interface FieldFilterCondition {
  field: string;
  op: 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'in';
  value: unknown;
}

export interface BoqCatalogQuery {
  keyword?: string;
  category?: string;
  sectionCode?: string;
  onlyUsed?: boolean;
  includeBySection?: boolean;
  includeSpec?: boolean;
  limit?: number;
  offset?: number;
}

export interface UnitBoqAnalysisQuery {
  sectionCodes?: string[];
  stages?: string[];
  stageGroup?: string;
  completedOnly?: boolean;
  uncompletedOnly?: boolean;
  region?: string;
  keyword?: string;
  includeAny?: string[];
  includeAll?: string[];
  exclude?: string[];
  only?: string[];
  onlyMode?: OnlyMode | string;
  auxiliaryCategories?: string[];
  hasIssue?: boolean;
  issueKeyword?: string;
  withDrawings?: boolean;
  fieldFilters?: FieldFilterCondition[] | Record<string, unknown> | string;
  groupBy?: string[];
  includeRows?: boolean;
  limit?: number;
  offset?: number;
  compact?: boolean;
}

export interface LedgerAnalysisQuery {
  resource?: string;
  sectionCodes?: string[];
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  keyword?: string;
  fieldFilters?: FieldFilterCondition[] | Record<string, unknown> | string;
  groupBy?: string[];
  sumFields?: string[];
  limit?: number;
  offset?: number;
}

export interface CoOccurringItem {
  code: string;
  name: string;
  category: string;
  unitCount: number;
}

export interface OnlyDiagnostics {
  requestedMode: OnlyMode;
  strictCount: number;
  sameCategoryCount: number;
  ignoreAuxiliaryCount: number;
  coOccurringItems: CoOccurringItem[];
  note: string;
}

export interface UnitAnalysisGroup {
  key: string;
  dimensions: Record<string, string>;
  unitCount: number;
  completedCount: number;
  estimatedAmount: number;
  matchedBoqQtySum: number;
}

export interface UnitBoqAnalysisResult {
  totalVisibleUnits: number;
  matchedUnitCount: number;
  matchedCompletedCount: number;
  totalEstimatedAmount: number;
  totalMatchedBoqQty: number;
  groupBy: string[];
  groups: UnitAnalysisGroup[];
  onlyDiagnostics: OnlyDiagnostics | null;
  rows: Array<Record<string, unknown>>;
  rowColumns: Array<{ key: string; label: string }>;
  totalRowsAvailable: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
  diagnostics?: OnlyDiagnostics | null;
}

export const DEFAULT_AUXILIARY_CATEGORIES = ['辅材', '辅助材料', '耗材', '安装辅材', '其他'];

/** 构造参数校验失败错误（统一 400 VALIDATION_FAILED） */
function validationError(msg: string): Error {
  return Object.assign(new Error(msg), { statusCode: 400, code: 'VALIDATION_FAILED' });
}

/** 严格解析多值字符串列表（支持数组、JSON 数组字符串、逗号分隔字符串；JSON 解析失败直接抛 400） */
export function parseStringListStrict(raw: unknown, fieldName = 'param'): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (!Array.isArray(parsed)) {
          throw validationError(`${fieldName} 必须为数组格式`);
        }
        return parsed.map((v) => String(v ?? '').trim()).filter(Boolean);
      } catch (err) {
        if ((err as { code?: string }).code === 'VALIDATION_FAILED') throw err;
        throw validationError(`${fieldName} JSON 数组解析失败`);
      }
    }
    return trimmed
      .split(/[,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  throw validationError(`${fieldName} 必须为数组或逗号分隔字符串`);
}

const VALID_FILTER_OPS = new Set(['eq', 'neq', 'contains', 'gt', 'gte', 'lt', 'lte', 'in']);

/**
 * 严格解析 fieldFilters：支持对象数组、键值对象与 JSON 字符串。
 * JSON 解析失败或结构非法时严格抛出 400 VALIDATION_FAILED，绝不静默忽略。
 */
export function parseFieldFiltersStrict(raw: unknown): FieldFilterCondition[] {
  if (raw === undefined || raw === null || raw === '') return [];
  let source: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      source = JSON.parse(trimmed);
    } catch {
      throw validationError('fieldFilters JSON 解析失败，请传入合法的对象或条件数组');
    }
  }
  if (Array.isArray(source)) {
    const out: FieldFilterCondition[] = [];
    for (const item of source) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw validationError('fieldFilters 数组元素必须为对象 { field, op, value }');
      }
      const obj = item as Record<string, unknown>;
      const field = String(obj.field || '').trim();
      if (!field) {
        throw validationError('fieldFilters 条件缺少有效的 field 字段名');
      }
      const rawOp = obj.op !== undefined ? String(obj.op).trim().toLowerCase() : 'eq';
      const op = (rawOp === '=' ? 'eq' : rawOp === '!=' ? 'neq' : rawOp) as FieldFilterCondition['op'];
      if (!VALID_FILTER_OPS.has(op)) {
        throw validationError(`fieldFilters 不支持的操作符: ${rawOp}`);
      }
      out.push({ field, op, value: obj.value });
    }
    return out;
  }
  if (typeof source === 'object') {
    const out: FieldFilterCondition[] = [];
    for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
      const field = k.trim();
      if (!field) continue;
      out.push({ field, op: Array.isArray(v) ? 'in' : 'eq', value: v });
    }
    return out;
  }
  throw validationError('fieldFilters 结构非法，必须为对象、对象数组或 JSON 字符串');
}

function matchFieldFilter(actual: unknown, cond: FieldFilterCondition): boolean {
  const target = cond.value;
  if (cond.op === 'in') {
    const list = Array.isArray(target) ? target.map((v) => String(v)) : [String(target)];
    return list.includes(String(actual ?? ''));
  }
  if (cond.op === 'contains') {
    return String(actual ?? '').toLowerCase().includes(String(target ?? '').toLowerCase());
  }
  if (cond.op === 'eq') {
    return String(actual ?? '').trim() === String(target ?? '').trim();
  }
  if (cond.op === 'neq') {
    return String(actual ?? '').trim() !== String(target ?? '').trim();
  }
  const numA = Number(actual);
  const numB = Number(target);
  if (Number.isFinite(numA) && Number.isFinite(numB)) {
    if (cond.op === 'gt') return numA > numB;
    if (cond.op === 'gte') return numA >= numB;
    if (cond.op === 'lt') return numA < numB;
    if (cond.op === 'lte') return numA <= numB;
  }
  const sa = String(actual ?? '');
  const sb = String(target ?? '');
  if (cond.op === 'gt') return sa > sb;
  if (cond.op === 'gte') return sa >= sb;
  if (cond.op === 'lt') return sa < sb;
  return sa <= sb;
}

/** 安全解析 JSON 字符串 */
function safeParseObj(raw: unknown): Record<string, unknown> {
  try {
    if (typeof raw === 'string' && raw.trim()) {
      const p = JSON.parse(raw);
      return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
    }
  } catch {
    // 忽略损坏 JSON
  }
  return {};
}

/** 归一化字符串数组 */
function normalizeTermList(input: unknown): string[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.map((v) => String(v || '').trim()).filter(Boolean);
  }
  if (typeof input === 'string') {
    return input
      .split(/[,，;；\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/** 判断某条清单项是否命中筛选词（默认仅匹配编码与名称，避免规格文本污染主设备判定；includeSpec=true 时纳入规格） */
function boqMatchesTerm(
  item: { boqCode: string; boqName: string; boqSpec: string; boqCategory: string },
  term: string,
  includeSpec = false,
): boolean {
  const t = term.trim().toLowerCase();
  if (!t) return false;
  if (item.boqCode.toLowerCase() === t) return true;
  if (item.boqName.toLowerCase() === t) return true;
  const hay = includeSpec ? `${item.boqCode} ${item.boqName} ${item.boqSpec}` : `${item.boqCode} ${item.boqName}`;
  return hay.toLowerCase().includes(t);
}

/** 递归精简对象中的超长字符串及大数组元素中的 extra 字段 */
function slimValueForBudget(val: unknown, stripExtra: boolean, maxStrLen: number): unknown {
  if (typeof val === 'string') {
    return val.length > maxStrLen ? `${val.slice(0, maxStrLen)}…(已省略${val.length - maxStrLen}字)` : val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => slimValueForBudget(item, stripExtra, maxStrLen));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (stripExtra && (k === 'extra' || k === 'extraFields' || k === 'extra_fields_json')) {
        continue;
      }
      out[k] = slimValueForBudget(v, stripExtra, maxStrLen);
    }
    return out;
  }
  return val;
}

/**
 * 安全序列化工具返回结果给 LLM（严禁对 JSON 字符串直接 .slice() 截断）
 * 保证输出始终为 100% 合法 JSON，超预算时按语义逐步裁剪数组并附带 _meta 说明。
 */
export function serializeToolOutput(data: unknown, maxChars = 16000): string {
  const budget = Math.max(1000, Math.floor(maxChars || 16000));
  let serialized = JSON.stringify(data);
  if (serialized.length <= budget) return serialized;

  // 阶段 A：保留全部结构与条目，优先瘦身长字符串并剥离 extra 扩展字段
  const slimmed = slimValueForBudget(data, true, 500);
  serialized = JSON.stringify(slimmed);
  if (serialized.length <= budget) return serialized;

  // 阶段 B：如果是普通对象，对其中的数组字段执行二分安全裁剪
  if (slimmed && typeof slimmed === 'object' && !Array.isArray(slimmed)) {
    const base = { ...(slimmed as Record<string, unknown>) };
    const arrayEntries = Object.entries(base)
      .filter(([, v]) => Array.isArray(v) && v.length > 1)
      .sort((a, b) => JSON.stringify(b[1]).length - JSON.stringify(a[1]).length);

    const truncatedMeta: Array<{ field: string; originalCount: number; returnedCount: number }> = [];

    for (const [key, rawArr] of arrayEntries) {
      if (JSON.stringify(base).length <= budget) break;
      const arr = rawArr as unknown[];
      const origLen = arr.length;
      const shortHint = '已按预算安全裁剪（合法JSON），请用分页或聚合工具查询。';
      const buildTrial = (count: number) => ({
        ...base,
        [key]: arr.slice(0, count),
        _meta: {
          truncated: true,
          truncatedFields: [...truncatedMeta, { field: key, originalCount: origLen, returnedCount: count }],
          hint: shortHint,
        },
      });
      let lo = 1;
      let hi = origLen - 1;
      let best = 1;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (JSON.stringify(buildTrial(mid)).length <= budget) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      base[key] = arr.slice(0, best);
      truncatedMeta.push({ field: key, originalCount: origLen, returnedCount: best });
      base._meta = {
        truncated: true,
        truncatedFields: truncatedMeta,
        hint: shortHint,
      };
    }

    serialized = JSON.stringify(base);
    if (serialized.length <= budget) return serialized;

    // 阶段 B2：进一步压缩长字符串并只保留主要统计标量与首条样本
    const harder = slimValueForBudget(base, true, 160) as Record<string, unknown>;
    serialized = JSON.stringify(harder);
    if (serialized.length <= budget) return serialized;

    const scalarOnly: Record<string, unknown> = {
      _truncated: true,
      _hint: '结果过大，仅保留关键统计摘要。请缩小筛选条件或使用导出工具下载完整 CSV。',
    };
    for (const [k, v] of Object.entries(base)) {
      if (v === null || typeof v === 'number' || typeof v === 'boolean') {
        scalarOnly[k] = v;
      } else if (typeof v === 'string') {
        scalarOnly[k] = v.slice(0, 120);
      } else if (Array.isArray(v)) {
        scalarOnly[`${k}Count`] = v.length;
      }
    }
    const fallbackStr = JSON.stringify(scalarOnly);
    if (fallbackStr.length <= budget) return fallbackStr;
  }

  // 阶段 C：兜底（始终返回合法紧凑 JSON）
  const keys = data && typeof data === 'object' ? Object.keys(data as Record<string, unknown>).slice(0, 20) : [];
  return JSON.stringify({
    _truncated: true,
    summary: '工具输出超出字符预算，已降级为结构摘要',
    keys,
    hint: '请缩小筛选范围、增加 groupBy 聚合维度或调用 export_dataset_csv 导出完整数据。',
  });
}

/** RFC 4180 CSV 单元格转义 */
function csvCell(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** 构建带 UTF-8 BOM 的 CSV 字符串（Excel 打开不乱码） */
export function buildCsvWithBom(
  columns: Array<{ key: string; label: string }>,
  rows: Array<Record<string, unknown>>,
): string {
  const header = columns.map((c) => csvCell(c.label)).join(',');
  const lines = rows.map((r) => columns.map((c) => csvCell(r[c.key])).join(','));
  return `\uFEFF${[header, ...lines].join('\r\n')}`;
}

/**
 * 查询工程量清单字典（支持类别汇总、默认名称优先检索、标段覆盖单元数与工程量分离统计、分页）
 */
export async function listBoqCatalog(
  ctx: AppContext,
  projectId: string,
  opts: BoqCatalogQuery = {},
  access?: ProjectAccessContext,
) {
  const kw = String(opts.keyword || '').trim().toLowerCase();
  const catFilter = String(opts.category || '').trim().toLowerCase();
  const secFilter = String(opts.sectionCode || '').trim().toLowerCase();
  const onlyUsed = Boolean(opts.onlyUsed);
  const includeBySection = Boolean(opts.includeBySection);
  const includeSpec = Boolean(opts.includeSpec);
  const limit = Math.min(Math.max(Number(opts.limit) || 200, 1), 1000);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  const rows = await ctx.db.query<Record<string, unknown>>(
    'SELECT id, code, category, name, spec, unit, unit_price FROM boq_items WHERE project_id = ? ORDER BY sort_no ASC, code ASC',
    [projectId],
  );

  let usageMap: Map<
    string,
    {
      unitIds: Set<string>;
      bySectionUnits: Map<string, Set<string>>;
      bySectionQty: Map<string, number>;
      totalQty: number;
    }
  > | null = null;

  if (onlyUsed || includeBySection || secFilter) {
    const qtyRows = await ctx.db.query<{
      boq_item_id: string;
      work_unit_id: string;
      quantity: number;
      section_id: string | null;
      section_code: string | null;
    }>(
      `SELECT q.boq_item_id, q.work_unit_id, q.quantity, u.section_id, s.code AS section_code
       FROM unit_boq_quantities q
       INNER JOIN work_units u ON u.id = q.work_unit_id
       LEFT JOIN sections s ON s.id = u.section_id
       WHERE q.project_id = ? AND q.quantity > 0`,
      [projectId],
    );
    usageMap = new Map();
    for (const q of qtyRows) {
      if (access && !ctx.rbac.isSectionAllowed(access, q.section_id ? String(q.section_id) : null)) continue;
      const sc = String(q.section_code || '未分配');
      if (secFilter && sc.toLowerCase() !== secFilter) continue;
      const bid = String(q.boq_item_id);
      const uid = String(q.work_unit_id);
      let stat = usageMap.get(bid);
      if (!stat) {
        stat = { unitIds: new Set(), bySectionUnits: new Map(), bySectionQty: new Map(), totalQty: 0 };
        usageMap.set(bid, stat);
      }
      stat.unitIds.add(uid);
      stat.totalQty = round2(stat.totalQty + toSafeNumber(q.quantity));
      let sSet = stat.bySectionUnits.get(sc);
      if (!sSet) {
        sSet = new Set();
        stat.bySectionUnits.set(sc, sSet);
      }
      sSet.add(uid);
      stat.bySectionQty.set(sc, round2((stat.bySectionQty.get(sc) || 0) + toSafeNumber(q.quantity)));
    }
  }

  // 统计全项目类别分布，方便模型先看结构再精确筛选
  const catMap = new Map<string, number>();
  for (const r of rows) {
    const cat = String(r.category || '未分类').trim() || '未分类';
    catMap.set(cat, (catMap.get(cat) || 0) + 1);
  }
  const categories = Array.from(catMap.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);

  const filtered = rows.filter((r) => {
    const cat = String(r.category || '未分类');
    if (catFilter && !cat.toLowerCase().includes(catFilter)) return false;
    if (kw) {
      const code = String(r.code || '').toLowerCase();
      const name = String(r.name || '').toLowerCase();
      const spec = String(r.spec || '').toLowerCase();
      const hit = includeSpec ? `${code} ${name} ${spec}`.includes(kw) : code === kw || name.includes(kw);
      if (!hit) return false;
    }
    if ((onlyUsed || secFilter) && usageMap) {
      const stat = usageMap.get(String(r.id));
      if (!stat || stat.unitIds.size === 0) return false;
    }
    return true;
  });

  const sliced = filtered.slice(offset, offset + limit).map((r) => {
    const stat = usageMap?.get(String(r.id));
    const base: Record<string, unknown> = {
      code: String(r.code || ''),
      category: String(r.category || '未分类'),
      name: String(r.name || ''),
      spec: String(r.spec || ''),
      unit: String(r.unit || ''),
      unitPrice: toSafeNumber(r.unit_price),
    };
    if (usageMap) {
      const unitCount = stat ? stat.unitIds.size : 0;
      base.unitCount = unitCount;
      base.pointCount = unitCount;
      base.totalQty = stat ? stat.totalQty : 0;
    }
    if (includeBySection && usageMap) {
      const bySection: Record<string, number> = {};
      const bySectionQty: Record<string, number> = {};
      if (stat) {
        for (const [sc, sSet] of stat.bySectionUnits.entries()) {
          bySection[sc] = sSet.size;
        }
        for (const [sc, qSum] of stat.bySectionQty.entries()) {
          bySectionQty[sc] = qSum;
        }
      }
      base.bySection = bySection;
      base.bySectionQty = bySectionQty;
    }
    return base;
  });

  const hasMore = offset + sliced.length < filtered.length;
  return {
    totalCatalogCount: rows.length,
    total: filtered.length,
    returned: sliced.length,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + sliced.length : null,
    categories,
    items: sliced,
  };
}

interface UnitJoinedBoqItem {
  boqCode: string;
  boqName: string;
  boqSpec: string;
  boqCategory: string;
  quantity: number;
  amount: number;
}

/** 评估某个点位的清单项集合是否满足指定的 only 口径 */
function evaluateOnlyMatch(
  boqItems: UnitJoinedBoqItem[],
  onlyTerms: string[],
  mode: OnlyMode,
  onlyCategories: Set<string>,
  auxCategories: Set<string>,
): boolean {
  if (onlyTerms.length === 0) return true;
  if (boqItems.length === 0) return false;

  let scopeItems = boqItems;
  if (mode === 'same_category' && onlyCategories.size > 0) {
    scopeItems = boqItems.filter((it) => onlyCategories.has(it.boqCategory));
  } else if (mode === 'ignore_auxiliary') {
    scopeItems = boqItems.filter((it) => !auxCategories.has(it.boqCategory));
  }
  if (scopeItems.length === 0) return false;

  // 范围集合内必须至少有一项命中 only，且不能存在未命中 only 的其他项
  const allMatchOnly = scopeItems.every((it) => onlyTerms.some((term) => boqMatchesTerm(it, term)));
  return allMatchOnly;
}

/**
 * 跨表聚合分析：联查作业单元 + 标段 + 工程量清单明细
 * 支持 includeAny / includeAll / exclude / only（三种口径）+ 共现项诊断 + 多维 groupBy + 标段隔离
 */
export async function analyzeUnitsByBoq(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  settings: ProjectSettings,
  query: UnitBoqAnalysisQuery = {},
): Promise<UnitBoqAnalysisResult> {
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
  const unitLabel = settings.unitLabel || '作业单元';

  const sectionCodes = normalizeTermList(query.sectionCodes).map((s) => s.toLowerCase());
  const stages = normalizeTermList(query.stages);
  const completedOnly = Boolean(query.completedOnly) || query.stageGroup === 'completed';
  const uncompletedOnly = !completedOnly && (Boolean(query.uncompletedOnly) || query.stageGroup === 'uncompleted');
  const regionFilter = String(query.region || '').trim().toLowerCase();
  const kw = String(query.keyword || '').trim().toLowerCase();
  const includeAny = normalizeTermList(query.includeAny);
  const includeAll = normalizeTermList(query.includeAll);
  const exclude = normalizeTermList(query.exclude);
  const only = normalizeTermList(query.only);
  const normalizedOnlyMode = normalizeOnlyMode(query.onlyMode, 'strict');
  if (normalizedOnlyMode === null) {
    throw validationError(`非法 onlyMode: ${String(query.onlyMode)}（支持 strict / within_categories / same_category / ignore_aux / ignore_auxiliary）`);
  }
  const onlyMode: OnlyMode = normalizedOnlyMode;
  const auxList = normalizeTermList(query.auxiliaryCategories);
  const auxCategories = new Set(auxList.length ? auxList : DEFAULT_AUXILIARY_CATEGORIES);
  const hasIssueFilter = typeof query.hasIssue === 'boolean' ? query.hasIssue : undefined;
  const issueKeyword = String(query.issueKeyword || '').trim().toLowerCase();
  const withDrawings = Boolean(query.withDrawings);
  const fieldFilters = parseFieldFiltersStrict(query.fieldFilters);

  const rawGroupBy = normalizeTermList(query.groupBy);
  const groupBy = rawGroupBy.length ? rawGroupBy.slice(0, 4) : ['sectionCode'];

  const includeRows = Boolean(query.includeRows);
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 5000);
  const offset = Math.max(Number(query.offset) || 0, 0);
  const compact = Boolean(query.compact);

  const [unitsRaw, qtyRaw, issueRows, drawingRows] = await Promise.all([
    ctx.db.query<Record<string, unknown>>(
      `SELECT u.id, u.code, u.name, u.section_id, u.region, u.current_stage, u.estimated_amount, u.is_settled, u.extra_fields_json,
              s.code AS section_code, s.name AS section_name
       FROM work_units u
       LEFT JOIN sections s ON s.id = u.section_id
       WHERE u.project_id = ?
       ORDER BY s.code ASC, u.code ASC`,
      [projectId],
    ),
    ctx.db.query<Record<string, unknown>>(
      `SELECT q.work_unit_id, q.quantity, q.amount,
              b.code AS boq_code, b.name AS boq_name, b.spec AS boq_spec, b.category AS boq_category
       FROM unit_boq_quantities q
       INNER JOIN boq_items b ON b.id = q.boq_item_id
       WHERE q.project_id = ? AND q.quantity > 0`,
      [projectId],
    ),
    hasIssueFilter !== undefined || Boolean(issueKeyword) || includeRows
      ? ctx.db.query<{ work_unit_id: string | null; work_unit_code: string; title: string; description: string; status: string }>(
          `SELECT work_unit_id, work_unit_code, title, description, status FROM unit_issues WHERE project_id = ? AND status <> '已闭环'`,
          [projectId],
        )
      : Promise.resolve([]),
    withDrawings
      ? ctx.db.query<{ id: string; biz_id: string; file_name: string }>(
          `SELECT id, biz_id, file_name FROM attachments WHERE project_id = ? AND biz_type = 'drawing'`,
          [projectId],
        )
      : Promise.resolve([]),
  ]);

  // 预构建问题与图纸索引（统一过滤脏占位问题）
  const unitIssuesMap = new Map<string, string[]>();
  for (const iss of issueRows) {
    const cleanedTitle = cleanIssueText(iss.title);
    const cleanedDesc = cleanIssueText(iss.description);
    if (!cleanedTitle && !cleanedDesc) continue;
    const text = cleanedTitle || cleanedDesc;
    if (isPlaceholderIssue(text)) continue;
    const key = String(iss.work_unit_id || iss.work_unit_code || '');
    if (!key) continue;
    const list = unitIssuesMap.get(key);
    if (list) list.push(text);
    else unitIssuesMap.set(key, [text]);
    if (iss.work_unit_code && String(iss.work_unit_code) !== key) {
      const codeList = unitIssuesMap.get(String(iss.work_unit_code));
      if (codeList) codeList.push(text);
      else unitIssuesMap.set(String(iss.work_unit_code), [text]);
    }
  }

  const unitDrawingMap = new Map<string, Array<{ id: string; fileName: string; url: string }>>();
  if (withDrawings) {
    for (const d of drawingRows) {
      const bid = String(d.biz_id || '');
      if (!bid) continue;
      const entry = { id: String(d.id), fileName: String(d.file_name || ''), url: `/api/agent/v1/assets/${encodeURIComponent(String(d.id))}` };
      const list = unitDrawingMap.get(bid);
      if (list) list.push(entry);
      else unitDrawingMap.set(bid, [entry]);
    }
  }

  // 严守标段 Scope 隔离 + 在循环外预分类清单字典缓存（热路径优化）
  const visibleUnits = unitsRaw.filter((u) => ctx.rbac.isSectionAllowed(access, u.section_id ? String(u.section_id) : null));
  const unitBoqMap = new Map<string, UnitJoinedBoqItem[]>();
  const onlyCategories = new Set<string>();
  const boqMetaCache = new Map<string, { item: UnitJoinedBoqItem; isAux: boolean }>();

  for (const q of qtyRaw) {
    const uid = String(q.work_unit_id || '');
    const code = String(q.boq_code || '');
    let cachedMeta = boqMetaCache.get(code);
    if (!cachedMeta) {
      const category = String(q.boq_category || '未分类').trim() || '未分类';
      cachedMeta = {
        item: {
          boqCode: code,
          boqName: String(q.boq_name || ''),
          boqSpec: String(q.boq_spec || ''),
          boqCategory: category,
          quantity: 0,
          amount: 0,
        },
        isAux: auxCategories.has(category),
      };
      boqMetaCache.set(code, cachedMeta);
    }
    const item: UnitJoinedBoqItem = {
      ...cachedMeta.item,
      quantity: toSafeNumber(q.quantity),
      amount: toSafeNumber(q.amount),
    };
    const arr = unitBoqMap.get(uid);
    if (arr) arr.push(item);
    else unitBoqMap.set(uid, [item]);

    if (only.length > 0 && only.some((term) => boqMatchesTerm(item, term))) {
      onlyCategories.add(item.boqCategory);
    }
  }

  // 先执行基础条件过滤（标段/阶段/区域/关键词/问题/自定义字段/includeAny/includeAll/exclude）
  const baseMatched: Array<{
    unit: Record<string, unknown>;
    extra: Record<string, unknown>;
    boqItems: UnitJoinedBoqItem[];
    completed: boolean;
    issues: string[];
  }> = [];

  for (const u of visibleUnits) {
    const secCode = String(u.section_code || '未分配');
    if (sectionCodes.length > 0 && !sectionCodes.includes(secCode.toLowerCase())) continue;

    const stage = String(u.current_stage || '未开工');
    if (stages.length > 0 && !stages.includes(stage)) continue;

    const completed = isUnitCompleted(stage, completedStages);
    if (completedOnly && !completed) continue;
    if (uncompletedOnly && completed) continue;

    const region = String(u.region || '');
    if (regionFilter && !region.toLowerCase().includes(regionFilter)) continue;

    const extra = unwrapRecordFields(safeParseObj(u.extra_fields_json));
    const boqItems = unitBoqMap.get(String(u.id)) || [];
    const mergedIssues = Array.from(
      new Set([...(unitIssuesMap.get(String(u.id)) || []), ...(unitIssuesMap.get(String(u.code)) || [])]),
    );

    if (hasIssueFilter !== undefined) {
      if (hasIssueFilter && mergedIssues.length === 0) continue;
      if (!hasIssueFilter && mergedIssues.length > 0) continue;
    }
    if (issueKeyword && !mergedIssues.some((t) => t.toLowerCase().includes(issueKeyword))) continue;

    if (fieldFilters.length > 0) {
      let allFieldOk = true;
      for (const ff of fieldFilters) {
        let actual: unknown;
        if (ff.field === 'sectionCode') actual = secCode;
        else if (ff.field === 'sectionName') actual = u.section_name;
        else if (ff.field === 'currentStage' || ff.field === 'stage') actual = stage;
        else if (ff.field === 'region') actual = region;
        else if (ff.field === 'isSettled') actual = Number(u.is_settled || 0) === 1;
        else if (ff.field.startsWith('extra:')) actual = extra[ff.field.slice(6)];
        else actual = u[ff.field] !== undefined ? u[ff.field] : extra[ff.field];
        if (!matchFieldFilter(actual, ff)) {
          allFieldOk = false;
          break;
        }
      }
      if (!allFieldOk) continue;
    }

    if (kw) {
      const unitText = `${u.code} ${u.name} ${region} ${secCode} ${u.section_name || ''} ${u.extra_fields_json || ''}`.toLowerCase();
      const boqHit = boqItems.some((it) => `${it.boqCode} ${it.boqName} ${it.boqCategory} ${it.boqSpec}`.toLowerCase().includes(kw));
      if (!unitText.includes(kw) && !boqHit) continue;
    }

    if (includeAny.length > 0) {
      const ok = boqItems.some((it) => includeAny.some((term) => boqMatchesTerm(it, term)));
      if (!ok) continue;
    }

    if (includeAll.length > 0) {
      const ok = includeAll.every((term) => boqItems.some((it) => boqMatchesTerm(it, term)));
      if (!ok) continue;
    }

    if (exclude.length > 0) {
      const hitExclude = boqItems.some((it) => exclude.some((term) => boqMatchesTerm(it, term)));
      if (hitExclude) continue;
    }

    baseMatched.push({ unit: u, extra, boqItems, completed, issues: mergedIssues });
  }

  // 若指定了 only，自动计算三种口径对比 + 共现项诊断
  let onlyDiagnostics: OnlyDiagnostics | null = null;
  let finalMatched = baseMatched;

  if (only.length > 0) {
    let strictCount = 0;
    let sameCategoryCount = 0;
    let ignoreAuxiliaryCount = 0;
    const coOccurCounter = new Map<string, CoOccurringItem>();

    const picked: typeof baseMatched = [];
    for (const row of baseMatched) {
      const passStrict = evaluateOnlyMatch(row.boqItems, only, 'strict', onlyCategories, auxCategories);
      const passSameCat = evaluateOnlyMatch(row.boqItems, only, 'same_category', onlyCategories, auxCategories);
      const passIgnoreAux = evaluateOnlyMatch(row.boqItems, only, 'ignore_auxiliary', onlyCategories, auxCategories);
      if (passStrict) strictCount += 1;
      if (passSameCat) sameCategoryCount += 1;
      if (passIgnoreAux) ignoreAuxiliaryCount += 1;

      const hasAnyTarget = row.boqItems.some((it) => only.some((term) => boqMatchesTerm(it, term)));
      if (hasAnyTarget && !passStrict) {
        const seenCodes = new Set<string>();
        for (const it of row.boqItems) {
          const isTarget = only.some((term) => boqMatchesTerm(it, term));
          if (isTarget || seenCodes.has(it.boqCode)) continue;
          seenCodes.add(it.boqCode);
          const cur = coOccurCounter.get(it.boqCode);
          if (cur) cur.unitCount += 1;
          else {
            coOccurCounter.set(it.boqCode, {
              code: it.boqCode,
              name: it.boqName,
              category: it.boqCategory,
              unitCount: 1,
            });
          }
        }
      }

      const ok =
        onlyMode === 'same_category'
          ? passSameCat
          : onlyMode === 'ignore_auxiliary'
            ? passIgnoreAux
            : passStrict;
      if (ok) picked.push(row);
    }

    finalMatched = picked;
    const coOccurringItems = Array.from(coOccurCounter.values())
      .sort((a, b) => b.unitCount - a.unitCount)
      .slice(0, 15);

    onlyDiagnostics = {
      requestedMode: onlyMode,
      strictCount,
      sameCategoryCount,
      ignoreAuxiliaryCount,
      coOccurringItems,
      note: `当前按 ${onlyMode} 口径命中 ${finalMatched.length} 个${unitLabel}。三口径对比：strict=${strictCount}，same_category=${sameCategoryCount}，ignore_auxiliary=${ignoreAuxiliaryCount}。`,
    };
  }

  // 多维分组聚合
  const groupMap = new Map<string, UnitAnalysisGroup>();
  let totalEstimatedAmount = 0;
  let totalMatchedBoqQty = 0;
  let matchedCompletedCount = 0;

  const targetTermsForQty = includeAny.length ? includeAny : includeAll.length ? includeAll : only;

  for (const row of finalMatched) {
    const u = row.unit;
    const est = toSafeNumber(u.estimated_amount);
    const matchedQty = row.boqItems
      .filter((it) => targetTermsForQty.length === 0 || targetTermsForQty.some((term) => boqMatchesTerm(it, term)))
      .reduce((acc, it) => acc + it.quantity, 0);

    totalEstimatedAmount += est;
    totalMatchedBoqQty += matchedQty;
    if (row.completed) matchedCompletedCount += 1;

    const dims: Record<string, string> = {};
    for (const gKey of groupBy) {
      if (gKey === 'sectionCode') dims[gKey] = String(u.section_code || '未分配');
      else if (gKey === 'sectionName') dims[gKey] = String(u.section_name || '未分配');
      else if (gKey === 'currentStage' || gKey === 'stage') dims[gKey] = String(u.current_stage || '未开工');
      else if (gKey === 'region') dims[gKey] = String(u.region || '未分区');
      else if (gKey === 'isSettled') dims[gKey] = Number(u.is_settled || 0) === 1 ? '已结算' : '未结算';
      else if (gKey.startsWith('extra:')) {
        const ek = gKey.slice(6);
        dims[gKey] = String(row.extra[ek] ?? '未填写');
      } else {
        dims[gKey] = String(u[gKey] ?? row.extra[gKey] ?? '未填写');
      }
    }
    const key = groupBy.map((g) => `${dims[g]}`).join(' / ');
    const cur = groupMap.get(key);
    if (cur) {
      cur.unitCount += 1;
      if (row.completed) cur.completedCount += 1;
      cur.estimatedAmount = round2(cur.estimatedAmount + est);
      cur.matchedBoqQtySum = round2(cur.matchedBoqQtySum + matchedQty);
    } else {
      groupMap.set(key, {
        key,
        dimensions: dims,
        unitCount: 1,
        completedCount: row.completed ? 1 : 0,
        estimatedAmount: round2(est),
        matchedBoqQtySum: round2(matchedQty),
      });
    }
  }

  const groups = Array.from(groupMap.values()).sort((a, b) => b.unitCount - a.unitCount);

  const rowColumns = compact
    ? [
        { key: 'code', label: '编码' },
        { key: 'name', label: '名称' },
        { key: 'sectionCode', label: '标段' },
        { key: 'currentStage', label: '阶段' },
        { key: 'boqSummary', label: '关联清单项' },
      ]
    : [
        { key: 'code', label: '编码' },
        { key: 'name', label: '名称' },
        { key: 'sectionCode', label: '标段编码' },
        { key: 'sectionName', label: '标段名称' },
        { key: 'region', label: '区域' },
        { key: 'currentStage', label: '当前阶段' },
        { key: 'estimatedAmount', label: '估算造价(元)' },
        { key: 'isSettled', label: '是否结算' },
        { key: 'boqSummary', label: '关联清单项明细' },
      ];

  const rows = includeRows
    ? finalMatched.slice(offset, offset + limit).map((row) => {
        const u = row.unit;
        const boqSummary = row.boqItems.map((it) => `${it.boqName}(${it.quantity})`).join('；');
        const drawings = withDrawings ? unitDrawingMap.get(String(u.id)) || [] : undefined;
        if (compact) {
          const rec: Record<string, unknown> = {
            code: String(u.code || ''),
            name: String(u.name || ''),
            sectionCode: String(u.section_code || ''),
            currentStage: String(u.current_stage || ''),
            boqSummary,
          };
          if (withDrawings) {
            rec.drawingCount = drawings!.length;
            rec.drawingUrls = drawings!.map((d) => d.url);
          }
          return rec;
        }
        const rec: Record<string, unknown> = {
          code: String(u.code || ''),
          name: String(u.name || ''),
          sectionCode: String(u.section_code || ''),
          sectionName: String(u.section_name || ''),
          region: String(u.region || ''),
          currentStage: String(u.current_stage || ''),
          estimatedAmount: toSafeNumber(u.estimated_amount),
          isSettled: Number(u.is_settled || 0) === 1 ? '已结算' : '未结算',
          openIssueCount: row.issues.length,
          openIssueSummary: row.issues.join('；'),
          boqSummary,
        };
        if (withDrawings) {
          rec.drawingCount = drawings!.length;
          rec.drawingUrls = drawings!.map((d) => d.url);
        }
        return rec;
      })
    : [];

  const hasMore = includeRows && offset + rows.length < finalMatched.length;

  return {
    totalVisibleUnits: visibleUnits.length,
    matchedUnitCount: finalMatched.length,
    matchedCompletedCount,
    totalEstimatedAmount: round2(totalEstimatedAmount),
    totalMatchedBoqQty: round2(totalMatchedBoqQty),
    groupBy,
    groups,
    onlyDiagnostics,
    diagnostics: onlyDiagnostics,
    rows,
    rowColumns,
    totalRowsAvailable: finalMatched.length,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + rows.length : null,
  };
}

/**
 * 通用台账分析引擎（覆盖 11 类 ledger_records 及 milestones）
 * 支持日期区间、状态、关键字、fieldFilters 严校验、多维 groupBy 与 sumFields 汇总。
 */
export async function analyzeLedgerRecords(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  query: LedgerAnalysisQuery = {},
) {
  const resource = String(query.resource || '').trim();
  const sectionCodes = parseStringListStrict(query.sectionCodes, 'sectionCodes').map((s) => s.toLowerCase());
  const statusFilter = String(query.status || '').trim();
  const dateFrom = String(query.dateFrom || '').trim();
  const dateTo = String(query.dateTo || '').trim();
  const kw = String(query.keyword || '').trim().toLowerCase();
  const fieldFilters = parseFieldFiltersStrict(query.fieldFilters);
  const groupBy = parseStringListStrict(query.groupBy, 'groupBy').slice(0, 4);
  const sumFields = parseStringListStrict(query.sumFields, 'sumFields');
  const limit = Math.min(Math.max(Number(query.limit) || 100, 1), 2000);
  const offset = Math.max(Number(query.offset) || 0, 0);

  let records: Array<Record<string, unknown>> = [];

  if (resource === 'milestones') {
    const msRows = await ctx.db.query<Record<string, unknown>>(
      `SELECT m.*, s.code AS section_code, s.name AS section_name
       FROM milestones m
       LEFT JOIN sections s ON s.id = m.section_id
       WHERE m.project_id = ?
       ORDER BY s.code ASC, m.dimension ASC, m.target_percent ASC`,
      [projectId],
    );
    records = msRows
      .filter((r) => ctx.rbac.isSectionAllowed(access, r.section_id ? String(r.section_id) : null))
      .map((r) => ({
        id: String(r.id),
        resourceType: 'milestones',
        sectionCode: String(r.section_code || '未分配'),
        sectionName: String(r.section_name || '未分配'),
        title: `${r.dimension === 'unit' ? '单元里程碑' : '工程量里程碑'} ${r.target_percent}%`,
        dimension: String(r.dimension || ''),
        targetPercent: Number(r.target_percent || 0),
        status: String(r.status || ''),
        recordDate: String(r.planned_date || ''),
        actualDate: String(r.actual_date || ''),
        dueDate: String(r.planned_date || ''),
        amount: 0,
        remark: String(r.remark || ''),
      }));
  } else {
    const params: unknown[] = [projectId];
    let sql = `SELECT l.*, s.code AS section_code, s.name AS section_name
               FROM ledger_records l
               LEFT JOIN sections s ON s.id = l.section_id
               WHERE l.project_id = ?`;
    if (resource) {
      sql += ' AND l.resource_type = ?';
      params.push(resource);
    }
    sql += ' ORDER BY l.created_at DESC';
    const rawRows = await ctx.db.query<Record<string, unknown>>(sql, params);
    records = rawRows
      .filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(access, String(r.section_id)))
      .map((r) => {
        const payload = unwrapRecordFields(safeParseObj(r.payload_json));
        return {
          ...payload,
          id: String(r.id),
          resourceType: String(r.resource_type || ''),
          sectionCode: String(r.section_code || '未分配'),
          sectionName: String(r.section_name || '未分配'),
          title: String(r.title || ''),
          recordNo: String(r.record_no || ''),
          status: String(r.status || ''),
          recordDate: String(r.record_date || ''),
          dueDate: String(r.due_date || ''),
          amount: toSafeNumber(r.amount),
          workUnitCode: String(r.work_unit_code || ''),
          createdAt: String(r.created_at || ''),
          updatedAt: String(r.updated_at || ''),
        };
      });
  }

  const matched = records.filter((rec) => {
    if (sectionCodes.length > 0 && !sectionCodes.includes(String(rec.sectionCode || '').toLowerCase())) return false;
    if (statusFilter && String(rec.status || '') !== statusFilter) return false;
    const d = String(rec.recordDate || rec.dueDate || '');
    if (dateFrom && d && d < dateFrom) return false;
    if (dateTo && d && d > dateTo) return false;
    if (kw && !JSON.stringify(rec).toLowerCase().includes(kw)) return false;
    for (const ff of fieldFilters) {
      if (!matchFieldFilter(rec[ff.field], ff)) return false;
    }
    return true;
  });

  const totals: Record<string, number> = {};
  const effectiveSumFields = sumFields.length ? sumFields : ['amount'];
  for (const sf of effectiveSumFields) {
    totals[sf] = round2(matched.reduce((acc, r) => acc + toSafeNumber(r[sf]), 0));
  }

  let groups: Array<{ key: string; dimensions: Record<string, string>; count: number; sums: Record<string, number> }> = [];
  if (groupBy.length > 0) {
    const gMap = new Map<string, { key: string; dimensions: Record<string, string>; count: number; sums: Record<string, number> }>();
    for (const rec of matched) {
      const dims: Record<string, string> = {};
      for (const gk of groupBy) {
        dims[gk] = String(rec[gk] ?? '未填写');
      }
      const key = groupBy.map((gk) => dims[gk]).join(' / ');
      let cur = gMap.get(key);
      if (!cur) {
        const initSums: Record<string, number> = {};
        for (const sf of effectiveSumFields) initSums[sf] = 0;
        cur = { key, dimensions: dims, count: 0, sums: initSums };
        gMap.set(key, cur);
      }
      cur.count += 1;
      for (const sf of effectiveSumFields) {
        cur.sums[sf] = round2(cur.sums[sf] + toSafeNumber(rec[sf]));
      }
    }
    groups = Array.from(gMap.values()).sort((a, b) => b.count - a.count);
  }

  const sliced = matched.slice(offset, offset + limit);
  const hasMore = offset + sliced.length < matched.length;
  return {
    resource: resource || 'ALL',
    totalMatched: matched.length,
    totals,
    groupBy,
    sumFields: effectiveSumFields,
    groups,
    rows: sliced,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? offset + sliced.length : null,
  };
}
