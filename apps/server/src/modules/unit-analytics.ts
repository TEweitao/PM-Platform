/**
 * @module server/modules/unit-analytics
 * @description 跨表作业单元 × 工程量清单集合聚合引擎、清单字典查询、UTF-8 BOM CSV 构建及工具输出安全序列化器。
 * 供内置 AI Agent（ai-tools.ts）与开放外部 Agent API（agent-api.ts）共同复用，严格落实标段 Scope 隔离。
 */

import {
  isUnitCompleted,
  round2,
  toSafeNumber,
  type ProjectAccessContext,
  type ProjectSettings,
} from '@pmp/shared';
import type { AppContext } from '../core/context.js';

export type OnlyMode = 'strict' | 'same_category' | 'ignore_auxiliary';

export interface BoqCatalogQuery {
  keyword?: string;
  category?: string;
  limit?: number;
  offset?: number;
}

export interface UnitBoqAnalysisQuery {
  sectionCodes?: string[];
  stages?: string[];
  completedOnly?: boolean;
  region?: string;
  keyword?: string;
  includeAny?: string[];
  includeAll?: string[];
  exclude?: string[];
  only?: string[];
  onlyMode?: OnlyMode;
  auxiliaryCategories?: string[];
  groupBy?: string[];
  includeRows?: boolean;
  limit?: number;
  offset?: number;
  compact?: boolean;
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
}

export const DEFAULT_AUXILIARY_CATEGORIES = ['辅材', '辅助材料', '耗材', '安装辅材', '其他'];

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

/** 判断某条清单项是否命中筛选词（精确匹配编码或大小写不敏感子串匹配编码/名称/规格） */
function boqMatchesTerm(
  item: { boqCode: string; boqName: string; boqSpec: string; boqCategory: string },
  term: string,
): boolean {
  const t = term.trim().toLowerCase();
  if (!t) return false;
  if (item.boqCode.toLowerCase() === t) return true;
  if (item.boqName.toLowerCase() === t) return true;
  return `${item.boqCode} ${item.boqName} ${item.boqSpec}`.toLowerCase().includes(t);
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
 * 查询工程量清单字典（支持类别汇总、去重关键词搜索与分页）
 */
export async function listBoqCatalog(
  ctx: AppContext,
  projectId: string,
  opts: BoqCatalogQuery = {},
) {
  const kw = String(opts.keyword || '').trim().toLowerCase();
  const catFilter = String(opts.category || '').trim().toLowerCase();
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  const rows = await ctx.db.query<Record<string, unknown>>(
    'SELECT code, category, name, spec, unit, unit_price FROM boq_items WHERE project_id = ? ORDER BY sort_no ASC, code ASC',
    [projectId],
  );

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
    if (kw && !`${r.code} ${r.name} ${r.spec} ${cat}`.toLowerCase().includes(kw)) return false;
    return true;
  });

  const sliced = filtered.slice(offset, offset + limit).map((r) => ({
    code: String(r.code || ''),
    category: String(r.category || '未分类'),
    name: String(r.name || ''),
    spec: String(r.spec || ''),
    unit: String(r.unit || ''),
    unitPrice: toSafeNumber(r.unit_price),
  }));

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
  const completedOnly = Boolean(query.completedOnly);
  const regionFilter = String(query.region || '').trim().toLowerCase();
  const kw = String(query.keyword || '').trim().toLowerCase();
  const includeAny = normalizeTermList(query.includeAny);
  const includeAll = normalizeTermList(query.includeAll);
  const exclude = normalizeTermList(query.exclude);
  const only = normalizeTermList(query.only);
  const onlyMode: OnlyMode =
    query.onlyMode === 'same_category' || query.onlyMode === 'ignore_auxiliary' ? query.onlyMode : 'strict';
  const auxList = normalizeTermList(query.auxiliaryCategories);
  const auxCategories = new Set(auxList.length ? auxList : DEFAULT_AUXILIARY_CATEGORIES);

  const rawGroupBy = normalizeTermList(query.groupBy);
  const groupBy = rawGroupBy.length ? rawGroupBy.slice(0, 4) : ['sectionCode'];

  const includeRows = Boolean(query.includeRows);
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 5000);
  const offset = Math.max(Number(query.offset) || 0, 0);
  const compact = Boolean(query.compact);

  const [unitsRaw, qtyRaw] = await Promise.all([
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
  ]);

  // 严守标段 Scope 隔离
  const visibleUnits = unitsRaw.filter((u) => ctx.rbac.isSectionAllowed(access, u.section_id ? String(u.section_id) : null));
  const unitBoqMap = new Map<string, UnitJoinedBoqItem[]>();
  const onlyCategories = new Set<string>();

  for (const q of qtyRaw) {
    const uid = String(q.work_unit_id || '');
    const item: UnitJoinedBoqItem = {
      boqCode: String(q.boq_code || ''),
      boqName: String(q.boq_name || ''),
      boqSpec: String(q.boq_spec || ''),
      boqCategory: String(q.boq_category || '未分类').trim() || '未分类',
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

  // 先执行基础条件过滤（标段/阶段/区域/关键词/includeAny/includeAll/exclude）
  const baseMatched: Array<{
    unit: Record<string, unknown>;
    extra: Record<string, unknown>;
    boqItems: UnitJoinedBoqItem[];
    completed: boolean;
  }> = [];

  for (const u of visibleUnits) {
    const secCode = String(u.section_code || '未分配');
    if (sectionCodes.length > 0 && !sectionCodes.includes(secCode.toLowerCase())) continue;

    const stage = String(u.current_stage || '未开工');
    if (stages.length > 0 && !stages.includes(stage)) continue;

    const completed = isUnitCompleted(stage, completedStages);
    if (completedOnly && !completed) continue;

    const region = String(u.region || '');
    if (regionFilter && !region.toLowerCase().includes(regionFilter)) continue;

    const extra = safeParseObj(u.extra_fields_json);
    const boqItems = unitBoqMap.get(String(u.id)) || [];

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

    baseMatched.push({ unit: u, extra, boqItems, completed });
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
        if (compact) {
          return {
            code: String(u.code || ''),
            name: String(u.name || ''),
            sectionCode: String(u.section_code || ''),
            currentStage: String(u.current_stage || ''),
            boqSummary,
          };
        }
        return {
          code: String(u.code || ''),
          name: String(u.name || ''),
          sectionCode: String(u.section_code || ''),
          sectionName: String(u.section_name || ''),
          region: String(u.region || ''),
          currentStage: String(u.current_stage || ''),
          estimatedAmount: toSafeNumber(u.estimated_amount),
          isSettled: Number(u.is_settled || 0) === 1 ? '已结算' : '未结算',
          boqSummary,
        };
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
    rows,
    rowColumns,
    totalRowsAvailable: finalMatched.length,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + rows.length : null,
  };
}
