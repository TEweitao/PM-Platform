/**
 * @module server/modules/dashboard-query
 * @description 通用声明式看板指标查询执行器：
 * 将前端或 Agent 传入的 WidgetQuerySpec 编译为安全的内存投影、标段隔离过滤与多维聚合计算，
 * 支持 7 大核心工程实体以及任意项目自定义扩展字段（extra:<key>）。
 */

import {
  calcRatePercent,
  isUnitCompleted,
  round2,
  toSafeNumber,
  type DashboardWidgetType,
  type ProjectAccessContext,
  type ProjectSettings,
  type WidgetFilterCondition,
  type WidgetQueryResult,
  type WidgetQuerySpec,
} from '@pmp/shared';
import type { AppContext } from '../core/context.js';

interface NormalizedRow {
  [key: string]: unknown;
  extra?: Record<string, unknown>;
}

/** 提取记录中的标准字段或自定义扩展字段（extra:xxx） */
function pickField(row: NormalizedRow, field: string): unknown {
  if (field.startsWith('extra:')) {
    const key = field.slice(6);
    return row.extra?.[key];
  }
  return row[field];
}

/** 校验单条动态筛选条件 */
function matchFilter(row: NormalizedRow, cond: WidgetFilterCondition): boolean {
  const actual = pickField(row, cond.field);
  const actStr = String(actual ?? '').trim();
  const actNum = Number(actual);

  switch (cond.op) {
    case 'eq':
      return actStr === String(cond.value ?? '').trim();
    case 'neq':
      return actStr !== String(cond.value ?? '').trim();
    case 'contains':
      return actStr.toLowerCase().includes(String(cond.value ?? '').toLowerCase());
    case 'in': {
      const list = Array.isArray(cond.value) ? cond.value : String(cond.value).split(',').map((s) => s.trim());
      return list.includes(actStr);
    }
    case 'gt':
      return Number.isFinite(actNum) && actNum > Number(cond.value);
    case 'gte':
      return Number.isFinite(actNum) && actNum >= Number(cond.value);
    case 'lt':
      return Number.isFinite(actNum) && actNum < Number(cond.value);
    case 'lte':
      return Number.isFinite(actNum) && actNum <= Number(cond.value);
    default:
      return true;
  }
}

/** 从数据库拉取实体全量可见行（严格在读取源头执行标段 Scope 隔离） */
async function loadScopedEntityRows(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  entity: WidgetQuerySpec['entity'],
): Promise<{ rows: NormalizedRow[]; defaultColumns: Array<{ key: string; label: string }> }> {
  const allowSec = (sid: unknown) => ctx.rbac.isSectionAllowed(access, sid ? String(sid) : null);

  if (entity === 'work_units') {
    const raw = await ctx.db.query<Record<string, unknown>>(
      `SELECT u.*, s.code AS section_code, s.name AS section_name
       FROM work_units u LEFT JOIN sections s ON s.id = u.section_id
       WHERE u.project_id = ?`,
      [projectId],
    );
    const rows = raw
      .filter((r) => allowSec(r.section_id))
      .map((r) => ({
        code: r.code,
        name: r.name,
        sectionCode: r.section_code || '未分配',
        sectionName: r.section_name || '',
        region: r.region || '未分区',
        currentStage: r.current_stage || '未开工',
        isSettled: r.is_settled ? '1' : '0',
        estimatedAmount: toSafeNumber(r.estimated_amount),
        plannedStartDate: r.planned_start_date || '',
        plannedEndDate: r.planned_end_date || '',
        extra: JSON.parse(String(r.extra_fields_json || '{}')) as Record<string, unknown>,
      }));
    return {
      rows,
      defaultColumns: [
        { key: 'code', label: '编码' },
        { key: 'name', label: '名称' },
        { key: 'sectionCode', label: '标段' },
        { key: 'currentStage', label: '当前阶段' },
        { key: 'estimatedAmount', label: '估算造价(元)' },
      ],
    };
  }

  if (entity === 'sections') {
    const raw = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM sections WHERE project_id = ? ORDER BY code ASC',
      [projectId],
    );
    const rows = raw
      .filter((r) => allowSec(r.id))
      .map((r) => ({
        code: r.code,
        name: r.name,
        sectionType: r.section_type,
        contractor: r.contractor || '',
        contractAmount: toSafeNumber(r.contract_amount),
        controlPrice: toSafeNumber(r.control_price),
        advanceAmount: toSafeNumber(r.advance_amount),
        bondAmount: toSafeNumber(r.bond_amount),
        plannedStartDate: r.planned_start_date || '',
        plannedEndDate: r.planned_end_date || '',
      }));
    return {
      rows,
      defaultColumns: [
        { key: 'code', label: '标段编码' },
        { key: 'name', label: '标段名称' },
        { key: 'sectionType', label: '类型' },
        { key: 'contractor', label: '中标单位' },
        { key: 'contractAmount', label: '合同价(元)' },
      ],
    };
  }

  if (entity === 'boq_items') {
    const raw = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM boq_items WHERE project_id = ? ORDER BY sort_no ASC, code ASC',
      [projectId],
    );
    const rows = raw.map((r) => ({
      code: r.code,
      category: r.category || '通用分部',
      name: r.name,
      spec: r.spec || '',
      unit: r.unit || '',
      unitPrice: toSafeNumber(r.unit_price),
      extra: JSON.parse(String(r.extra_fields_json || '{}')) as Record<string, unknown>,
    }));
    return {
      rows,
      defaultColumns: [
        { key: 'code', label: '清单编码' },
        { key: 'category', label: '专业类别' },
        { key: 'name', label: '清单名称' },
        { key: 'unit', label: '单位' },
        { key: 'unitPrice', label: '单价(元)' },
      ],
    };
  }

  if (entity === 'boq_baselines') {
    const raw = await ctx.db.query<Record<string, unknown>>(
      `SELECT bl.*, s.code AS section_code, b.code AS boq_code, b.name AS boq_name, b.category
       FROM boq_section_baselines bl
       INNER JOIN sections s ON s.id = bl.section_id
       INNER JOIN boq_items b ON b.id = bl.boq_item_id
       WHERE bl.project_id = ?`,
      [projectId],
    );
    const rows = raw
      .filter((r) => allowSec(r.section_id))
      .map((r) => {
        const unitPrice = toSafeNumber(r.unit_price);
        const completedQty = toSafeNumber(r.completed_qty);
        return {
          sectionCode: r.section_code,
          boqCode: r.boq_code,
          boqName: r.boq_name,
          category: r.category || '通用',
          unitPrice,
          baselineQty: toSafeNumber(r.baseline_qty),
          completedQty,
          baselineAmount: toSafeNumber(r.baseline_amount),
          completedAmount: round2(completedQty * unitPrice),
        };
      });
    return {
      rows,
      defaultColumns: [
        { key: 'sectionCode', label: '标段' },
        { key: 'boqCode', label: '清单编码' },
        { key: 'boqName', label: '清单名称' },
        { key: 'baselineAmount', label: '基线金额(元)' },
        { key: 'completedAmount', label: '完成产值(元)' },
      ],
    };
  }

  if (entity === 'ledger_records') {
    const raw = await ctx.db.query<Record<string, unknown>>(
      `SELECT l.*, s.code AS section_code
       FROM ledger_records l LEFT JOIN sections s ON s.id = l.section_id
       WHERE l.project_id = ?`,
      [projectId],
    );
    const rows = raw
      .filter((r) => !r.section_id || allowSec(r.section_id))
      .map((r) => ({
        resourceType: r.resource_type,
        sectionCode: r.section_code || '全局',
        title: r.title,
        recordNo: r.record_no || '',
        status: r.status || '',
        recordDate: r.record_date || '',
        dueDate: r.due_date || '',
        amount: toSafeNumber(r.amount),
      }));
    return {
      rows,
      defaultColumns: [
        { key: 'resourceType', label: '台账类型' },
        { key: 'title', label: '标题' },
        { key: 'sectionCode', label: '标段' },
        { key: 'status', label: '状态' },
        { key: 'amount', label: '金额(元)' },
      ],
    };
  }

  if (entity === 'settlement_months') {
    const raw = await ctx.db.query<Record<string, unknown>>(
      `SELECT sm.*, s.code AS section_code
       FROM settlement_months sm INNER JOIN sections s ON s.id = sm.section_id
       WHERE sm.project_id = ? ORDER BY sm.month ASC`,
      [projectId],
    );
    const rows = raw
      .filter((r) => allowSec(r.section_id))
      .map((r) => ({
        month: r.month,
        sectionCode: r.section_code,
        status: r.status,
        outputValue: toSafeNumber(r.output_value),
        payableAmount: toSafeNumber(r.payable_amount),
        advanceDeduction: toSafeNumber(r.advance_deduction),
        actualPay: toSafeNumber(r.actual_pay),
      }));
    return {
      rows,
      defaultColumns: [
        { key: 'month', label: '月份' },
        { key: 'sectionCode', label: '标段' },
        { key: 'outputValue', label: '核定产值(元)' },
        { key: 'advanceDeduction', label: '预付抵扣(元)' },
        { key: 'actualPay', label: '实付金额(元)' },
      ],
    };
  }

  // milestones
  const raw = await ctx.db.query<Record<string, unknown>>(
    `SELECT m.*, s.code AS section_code
     FROM milestones m INNER JOIN sections s ON s.id = m.section_id
     WHERE m.project_id = ?`,
    [projectId],
  );
  const rows = raw
    .filter((r) => allowSec(r.section_id))
    .map((r) => ({
      sectionCode: r.section_code,
      dimension: r.dimension,
      targetPercent: toSafeNumber(r.target_percent),
      plannedDate: r.planned_date || '',
      actualDate: r.actual_date || '',
      status: r.status,
    }));
  return {
    rows,
    defaultColumns: [
      { key: 'sectionCode', label: '标段' },
      { key: 'dimension', label: '维度' },
      { key: 'targetPercent', label: '目标刻度(%)' },
      { key: 'plannedDate', label: '计划日期' },
      { key: 'status', label: '状态' },
    ],
  };
}

/** 计算一组行在指定口径下的数值 */
function aggregateGroupValue(
  items: NormalizedRow[],
  query: WidgetQuerySpec,
  completedStages: string[],
): { value: number; numerator?: number; denominator?: number } {
  if (query.metric === 'count') {
    return { value: items.length };
  }
  if (query.metric === 'completion_rate') {
    const done = items.filter((r) => isUnitCompleted(String(r.currentStage || ''), completedStages)).length;
    return { value: calcRatePercent(done, items.length), numerator: done, denominator: items.length };
  }
  const field = query.metricField || 'amount';
  const sum = round2(items.reduce((acc, r) => acc + toSafeNumber(pickField(r, field)), 0));
  if (query.metric === 'avg') {
    return { value: items.length > 0 ? round2(sum / items.length) : 0 };
  }
  return { value: sum };
}

/**
 * 执行单张动态卡片的数据查询，并按目标视觉类型输出标准化结构
 */
export async function executeWidgetQuery(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  settings: ProjectSettings,
  query: WidgetQuerySpec,
  widgetType?: DashboardWidgetType,
): Promise<WidgetQueryResult> {
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
  const { rows: allRows, defaultColumns } = await loadScopedEntityRows(ctx, projectId, access, query.entity);

  const filtered = (query.filters || []).length
    ? allRows.filter((r) => query.filters!.every((cond) => matchFilter(r, cond)))
    : allRows;

  // 甘特图时间轴模式
  if (widgetType === 'gantt_timeline') {
    const timeline = filtered
      .filter((r) => r.plannedStartDate || r.plannedEndDate)
      .slice(0, query.limit || 25)
      .map((r) => ({
        label: `${r.code || ''} ${r.name || ''}`.trim(),
        startDate: String(r.plannedStartDate || ''),
        endDate: String(r.plannedEndDate || ''),
        pct:
          query.entity === 'work_units'
            ? isUnitCompleted(String(r.currentStage || ''), completedStages)
              ? 100
              : 40
            : 50,
      }));
    return { kind: 'timeline', timeline };
  }

  // 明细表格模式且未指定分组时，返回行明细（支持自动带上自定义扩展列）
  if (widgetType === 'summary_table' && !query.groupBy) {
    const extraCols =
      query.entity === 'work_units'
        ? (settings.unitFields || []).filter((f) => f.showInTable).map((f) => ({ key: `extra:${f.key}`, label: f.label }))
        : query.entity === 'boq_items'
          ? (settings.boqFields || []).filter((f) => f.showInTable).map((f) => ({ key: `extra:${f.key}`, label: f.label }))
          : [];
    const columns = [...defaultColumns, ...extraCols];
    const flatRows = filtered.slice(0, query.limit || 50).map((r) => {
      const obj: Record<string, unknown> = {};
      for (const c of columns) obj[c.key] = pickField(r, c.key) ?? '—';
      return obj;
    });
    return { kind: 'rows', columns, rows: flatRows };
  }

  // 分组聚合模式（或分组表格）
  if (query.groupBy) {
    const groups = new Map<string, NormalizedRow[]>();
    for (const r of filtered) {
      const rawKey = pickField(r, query.groupBy);
      const label = rawKey === undefined || rawKey === null || rawKey === '' ? '未填写' : String(rawKey);
      const arr = groups.get(label) || [];
      arr.push(r);
      groups.set(label, arr);
    }

    let series = Array.from(groups.entries()).map(([label, items]) => {
      const agg = aggregateGroupValue(items, query, completedStages);
      return { label, value: agg.value, secondaryValue: agg.numerator ?? items.length };
    });

    const sortDir = query.sortOrder === 'asc' ? 1 : -1;
    series.sort((a, b) =>
      query.sortBy === 'label' ? a.label.localeCompare(b.label) * sortDir : (a.value - b.value) * sortDir,
    );
    if (query.limit) series = series.slice(0, query.limit);

    if (widgetType === 'summary_table') {
      return {
        kind: 'rows',
        columns: [
          { key: 'label', label: '分组项' },
          { key: 'count', label: '记录数' },
          { key: 'value', label: query.metric === 'completion_rate' ? '完工率(%)' : '统计值' },
        ],
        rows: series.map((s) => ({ label: s.label, count: s.secondaryValue ?? 0, value: s.value })),
      };
    }

    return { kind: 'series', series };
  }

  // 单值标量模式（KPI 卡片 / 环形仪表盘）
  const agg = aggregateGroupValue(filtered, query, completedStages);
  const unit =
    query.metric === 'completion_rate'
      ? '%'
      : query.metric === 'count'
        ? '项'
        : /Amount|Pay|Price|Value|Deduction/.test(query.metricField || '')
          ? '元'
          : '';
  const sub =
    query.metric === 'completion_rate'
      ? `已完工 ${agg.numerator ?? 0} / 共 ${agg.denominator ?? 0}`
      : `统计样本共 ${filtered.length} 条记录`;

  return {
    kind: 'scalar',
    scalar: {
      value: agg.value,
      unit,
      sub,
      numerator: agg.numerator,
      denominator: agg.denominator,
    },
  };
}
