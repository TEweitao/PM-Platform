/**
 * @module shared/dashboard-schema
 * @description 可编排总览看板 Zod Schema、9 类视觉表达目录、7 大可查询数据实体目录，
 * 以及零外部 AI 依赖时的本地规则卡片/布局生成器。
 */

import { z } from 'zod';
import type {
  CustomFieldDef,
  DashboardLayout,
  DashboardWidgetConfig,
  DashboardWidgetType,
  QueryEntityType,
} from './types.js';

/** 组件枚举值（10 类视觉表达方式） */
export const WIDGET_TYPES = [
  'kpi_card',
  'gauge_ring',
  'progress_bar',
  'bar_chart',
  'pie_donut',
  'trend_line',
  'gantt_timeline',
  'schedule_curve',
  'alert_feed',
  'summary_table',
] as const;

export const QUERY_ENTITIES = [
  'work_units',
  'sections',
  'boq_items',
  'boq_baselines',
  'ledger_records',
  'settlement_months',
  'milestones',
] as const;

export const WidgetFilterSchema = z.object({
  field: z.string().min(1).max(64),
  op: z.enum(['eq', 'neq', 'in', 'contains', 'gt', 'gte', 'lt', 'lte']),
  value: z.union([z.string(), z.number(), z.array(z.string())]),
});

export const WidgetQuerySchema = z.object({
  entity: z.enum(QUERY_ENTITIES),
  metric: z.enum(['count', 'sum', 'avg', 'completion_rate']),
  metricField: z.string().max(64).optional(),
  groupBy: z.string().max(64).optional(),
  filters: z.array(WidgetFilterSchema).max(12).optional(),
  sortBy: z.enum(['value', 'label']).optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const WidgetVisualSchema = z.object({
  orientation: z.enum(['horizontal', 'vertical']).optional(),
  donut: z.boolean().optional(),
  area: z.boolean().optional(),
  unit: z.string().max(24).optional(),
  targetValue: z.number().optional(),
  showValues: z.boolean().optional(),
  columns: z.array(z.string().max(64)).optional(),
});

/** 组件配置 Zod 校验器（拦截非法组件、越界列宽及缺失数据源） */
export const DashboardWidgetSchema = z
  .object({
    id: z.string().min(1).max(64),
    type: z.enum(WIDGET_TYPES),
    title: z.string().min(1).max(80),
    subtitle: z.string().max(160).optional(),
    colSpan: z.union([z.literal(3), z.literal(4), z.literal(6), z.literal(8), z.literal(12)]),
    metricKey: z.string().max(64).optional(),
    query: WidgetQuerySchema.optional(),
    visual: WidgetVisualSchema.optional(),
    groupBy: z.string().max(64).optional(),
    tone: z.enum(['brand', 'ok', 'warn', 'err', 'purple']).optional(),
    options: z.record(z.unknown()).optional(),
  })
  .refine((w) => Boolean(w.metricKey || w.query), {
    message: '组件必须指定 metricKey 或 query 数据口径',
  });

/** 完整看板布局 Zod 校验器 */
export const DashboardLayoutSchema = z.object({
  version: z.literal(1).default(1),
  widgets: z.array(DashboardWidgetSchema).min(1).max(30),
});

/** 9 类预设视觉表达目录（供前端选择器与 Agent 共用） */
export interface WidgetCatalogEntry {
  type: DashboardWidgetType;
  label: string;
  description: string;
  defaultColSpan: 3 | 4 | 6 | 8 | 12;
  supportedMetrics: Array<{ key: string; label: string; defaultGroupBy?: string }>;
}

export const WIDGET_CATALOG: WidgetCatalogEntry[] = [
  {
    type: 'kpi_card',
    label: '数据指标块',
    description: '醒目数字指标卡片，适合展示总数、总额与单点KPI',
    defaultColSpan: 3,
    supportedMetrics: [
      { key: 'unit_completion', label: '作业单元完工进度' },
      { key: 'contract_progress', label: '合同产值进度率' },
      { key: 'total_output_value', label: '累计核定产值' },
      { key: 'total_settled_pay', label: '累计实付结算款' },
      { key: 'alert_count', label: '待办与到期预警数' },
    ],
  },
  {
    type: 'gauge_ring',
    label: '环形仪表盘',
    description: '百分比达成率圆环仪表盘，支持目标值与阈值着色',
    defaultColSpan: 3,
    supportedMetrics: [
      { key: 'unit_completion', label: '完工率仪表盘' },
      { key: 'contract_progress', label: '合同履约进度仪表盘' },
    ],
  },
  {
    type: 'progress_bar',
    label: '进度条组',
    description: '多分组横向对比进度条，直观展示达成占比',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'section_progress', label: '各标段完工率进度条', defaultGroupBy: 'section' },
      { key: 'prepay_deduction', label: '各标段预付款抵扣进度', defaultGroupBy: 'section' },
    ],
  },
  {
    type: 'bar_chart',
    label: '柱状/条形图',
    description: '支持横向条形图与纵向柱状图切换，适合多维度对比',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'stage_distribution', label: '各阶段作业单元分布', defaultGroupBy: 'stage' },
      { key: 'section_amount_compare', label: '各标段产值对比', defaultGroupBy: 'section' },
      { key: 'region_distribution', label: '各区域作业单元分布', defaultGroupBy: 'region' },
    ],
  },
  {
    type: 'pie_donut',
    label: '饼图 / 环状图',
    description: '支持空心环状图与实心饼图切换，展示结构占比',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'boq_category_share', label: '清单专业类别金额占比', defaultGroupBy: 'category' },
      { key: 'stage_distribution', label: '作业单元阶段构成', defaultGroupBy: 'stage' },
    ],
  },
  {
    type: 'trend_line',
    label: '折线 / 面积图',
    description: '支持普通折线图与填充面积图切换，展示时序变化',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'monthly_settlement_trend', label: '月度核定产值与实付趋势', defaultGroupBy: 'month' },
    ],
  },
  {
    type: 'gantt_timeline',
    label: '甘特图 / 时间轴',
    description: '展示工期起止时间跨度、完成填充与今日基准线',
    defaultColSpan: 12,
    supportedMetrics: [
      { key: 'section_gantt', label: '标段工期与进度甘特图', defaultGroupBy: 'section' },
      { key: 'unit_gantt', label: '重点作业单元排期甘特图', defaultGroupBy: 'unit' },
    ],
  },
  {
    type: 'schedule_curve',
    label: '序时进度警戒线',
    description: '按计划基准曲线、实际完工累计与时间消耗警戒线三轨对比（支持单元数/产值双口径）',
    defaultColSpan: 12,
    supportedMetrics: [
      { key: 'schedule_curve', label: '序时进度三轨对比（计划/实际/警戒线）' },
    ],
  },
  {
    type: 'alert_feed',
    label: '风险与待办预警',
    description: '聚合保函/许可到期、决议逾期与变更待审清单',
    defaultColSpan: 6,
    supportedMetrics: [{ key: 'alerts_feed', label: '待办与到期预警列表' }],
  },
  {
    type: 'summary_table',
    label: '汇总与明细表',
    description: '结构化表格展示任意查询口径明细或分组汇总',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'section_summary', label: '标段执行汇总表', defaultGroupBy: 'section' },
    ],
  },
];

/** 7 大动态查询实体元信息目录 */
export interface QueryEntityMeta {
  entity: QueryEntityType;
  label: string;
  numericFields: Array<{ key: string; label: string }>;
  groupFields: Array<{ key: string; label: string }>;
  filterFields: Array<{ key: string; label: string }>;
  supportsCompletionRate?: boolean;
  supportsTimeline?: boolean;
}

export const QUERY_ENTITY_CATALOG: QueryEntityMeta[] = [
  {
    entity: 'work_units',
    label: '作业单元',
    numericFields: [{ key: 'estimatedAmount', label: '估算造价(元)' }],
    groupFields: [
      { key: 'sectionCode', label: '所属标段' },
      { key: 'region', label: '所属区域' },
      { key: 'currentStage', label: '当前阶段' },
      { key: 'isSettled', label: '结算状态' },
    ],
    filterFields: [
      { key: 'sectionCode', label: '标段编码' },
      { key: 'region', label: '区域' },
      { key: 'currentStage', label: '当前阶段' },
      { key: 'isSettled', label: '是否已结算(1/0)' },
    ],
    supportsCompletionRate: true,
    supportsTimeline: true,
  },
  {
    entity: 'sections',
    label: '标段/分包',
    numericFields: [
      { key: 'contractAmount', label: '合同价(元)' },
      { key: 'controlPrice', label: '招标控制价(元)' },
      { key: 'advanceAmount', label: '预付款总额(元)' },
      { key: 'bondAmount', label: '履约担保(元)' },
    ],
    groupFields: [
      { key: 'code', label: '标段编码' },
      { key: 'sectionType', label: '标段类型' },
    ],
    filterFields: [
      { key: 'code', label: '标段编码' },
      { key: 'sectionType', label: '标段类型' },
    ],
    supportsTimeline: true,
  },
  {
    entity: 'boq_items',
    label: '工程量清单字典',
    numericFields: [{ key: 'unitPrice', label: '审定单价(元)' }],
    groupFields: [
      { key: 'category', label: '专业/分部类别' },
      { key: 'unit', label: '计量单位' },
    ],
    filterFields: [
      { key: 'category', label: '专业/分部类别' },
      { key: 'code', label: '清单编码' },
      { key: 'name', label: '清单名称' },
    ],
  },
  {
    entity: 'boq_baselines',
    label: '标段×清单基线',
    numericFields: [
      { key: 'baselineAmount', label: '基线金额(元)' },
      { key: 'completedAmount', label: '累计完成产值(元)' },
      { key: 'baselineQty', label: '基线总量' },
      { key: 'completedQty', label: '累计完成量' },
    ],
    groupFields: [
      { key: 'sectionCode', label: '所属标段' },
      { key: 'category', label: '专业/分部类别' },
      { key: 'boqName', label: '清单项名称' },
    ],
    filterFields: [
      { key: 'sectionCode', label: '标段编码' },
      { key: 'category', label: '专业类别' },
    ],
  },
  {
    entity: 'ledger_records',
    label: '登记台账记录',
    numericFields: [{ key: 'amount', label: '涉及金额(元)' }],
    groupFields: [
      { key: 'resourceType', label: '台账分类' },
      { key: 'sectionCode', label: '所属标段' },
      { key: 'status', label: '记录状态' },
    ],
    filterFields: [
      { key: 'resourceType', label: '台账分类(contracts/changes/bonds/permits/supervision/actions)' },
      { key: 'sectionCode', label: '标段编码' },
      { key: 'status', label: '状态' },
    ],
  },
  {
    entity: 'settlement_months',
    label: '月度结算台账',
    numericFields: [
      { key: 'outputValue', label: '核定产值(元)' },
      { key: 'payableAmount', label: '应付进度款(元)' },
      { key: 'advanceDeduction', label: '预付款抵扣(元)' },
      { key: 'actualPay', label: '当期实付(元)' },
    ],
    groupFields: [
      { key: 'month', label: '结算月份' },
      { key: 'sectionCode', label: '所属标段' },
    ],
    filterFields: [
      { key: 'month', label: '结算月份(YYYY-MM)' },
      { key: 'sectionCode', label: '标段编码' },
      { key: 'status', label: '状态' },
    ],
  },
  {
    entity: 'milestones',
    label: '里程碑矩阵',
    numericFields: [{ key: 'targetPercent', label: '目标刻度(%)' }],
    groupFields: [
      { key: 'status', label: '达成状态' },
      { key: 'sectionCode', label: '所属标段' },
      { key: 'dimension', label: '考核维度' },
    ],
    filterFields: [
      { key: 'sectionCode', label: '标段编码' },
      { key: 'status', label: '达成状态' },
      { key: 'dimension', label: '考核维度(unit/qty)' },
    ],
  },
];

/**
 * 本地意图解析兜底：根据自然语言和项目自身自定义字段生成单个正交卡片（query + visual）
 */
export function buildLocalFallbackWidget(
  prompt: string,
  context: {
    unitLabel?: string;
    unitFields?: CustomFieldDef[];
    boqFields?: CustomFieldDef[];
    preferredType?: DashboardWidgetType;
    preferredOrientation?: 'vertical' | 'horizontal';
  } = {},
): DashboardWidgetConfig {
  const text = (prompt || '').trim();
  const unitLabel = context.unitLabel || '作业单元';

  // 1. 识别视觉表达方式与专属样式参数
  let type: DashboardWidgetType = 'bar_chart';
  let colSpan: 3 | 4 | 6 | 8 | 12 = 6;
  const visual: DashboardWidgetConfig['visual'] = {};

  if (/仪表盘|圆环指标|gauge/i.test(text)) {
    type = 'gauge_ring';
    colSpan = 3;
  } else if (/指标块|kpi|数字卡|卡片|总数|总额/i.test(text) && !/按|分组|对比|占比|分布/.test(text)) {
    type = 'kpi_card';
    colSpan = 3;
  } else if (/进度条/.test(text)) {
    type = 'progress_bar';
    colSpan = 6;
  } else if (/实心饼|饼图|pie/i.test(text)) {
    type = 'pie_donut';
    visual.donut = false;
    colSpan = 6;
  } else if (/环状|环形|占比|构成|donut/i.test(text)) {
    type = 'pie_donut';
    visual.donut = true;
    colSpan = 6;
  } else if (/面积|area/i.test(text)) {
    type = 'trend_line';
    visual.area = true;
    colSpan = 6;
  } else if (/折线|趋势|走势|曲线/.test(text)) {
    type = 'trend_line';
    visual.area = false;
    colSpan = 6;
  } else if (/甘特|时间轴|工期|排期/.test(text)) {
    type = 'gantt_timeline';
    colSpan = 12;
  } else if (/柱状|条形|直方|bar/i.test(text)) {
    type = 'bar_chart';
    visual.orientation = /横向|水平|条形/.test(text) ? 'horizontal' : 'vertical';
    colSpan = 6;
  } else if (/明细|列表|矩阵|数据表|汇总表|统计表|表格/.test(text)) {
    type = 'summary_table';
    colSpan = 6;
  } else {
    type = 'bar_chart';
    visual.orientation = /纵向|竖向|垂直|柱状/.test(text) ? 'vertical' : 'horizontal';
    colSpan = 6;
  }

  if (context.preferredType) {
    type = context.preferredType;
    if (type === 'kpi_card' || type === 'gauge_ring') colSpan = 3;
    else if (type === 'gantt_timeline' || type === 'schedule_curve') colSpan = 12;
    else colSpan = 6;
    if (type === 'bar_chart' && context.preferredOrientation) {
      visual.orientation = context.preferredOrientation;
    }
    if (type === 'pie_donut' && visual.donut === undefined) {
      visual.donut = !/实心饼/.test(text);
    }
  }

  // 2. 识别数据实体与聚合口径
  let entity: QueryEntityType = 'work_units';
  let metric: 'count' | 'sum' | 'avg' | 'completion_rate' = 'count';
  let metricField: string | undefined;
  let groupBy: string | undefined;
  const filters: Array<{ field: string; op: 'eq' | 'contains'; value: string }> = [];

  if (/结算|实付|回款|抵扣/.test(text)) {
    entity = 'settlement_months';
    metric = 'sum';
    metricField = /抵扣/.test(text) ? 'advanceDeduction' : /产值/.test(text) ? 'outputValue' : 'actualPay';
    groupBy = /标段/.test(text) ? 'sectionCode' : type === 'kpi_card' ? undefined : 'month';
  } else if (/基线|已完成产值|完成量/.test(text)) {
    entity = 'boq_baselines';
    metric = 'sum';
    metricField = /基线/.test(text) ? 'baselineAmount' : 'completedAmount';
    groupBy = /专业|类别/.test(text) ? 'category' : 'sectionCode';
  } else if (/清单/.test(text)) {
    entity = 'boq_items';
    metric = /单价|金额|造价/.test(text) ? 'sum' : 'count';
    metricField = metric === 'sum' ? 'unitPrice' : undefined;
    groupBy = /单位/.test(text) ? 'unit' : 'category';
  } else if (/合同|变更|保函|许可|监理|台账|待办/.test(text)) {
    entity = 'ledger_records';
    metric = /金额/.test(text) ? 'sum' : 'count';
    metricField = metric === 'sum' ? 'amount' : undefined;
    groupBy = /状态/.test(text) ? 'status' : 'resourceType';
    if (/变更/.test(text)) filters.push({ field: 'resourceType', op: 'eq', value: 'changes' });
    else if (/保函/.test(text)) filters.push({ field: 'resourceType', op: 'eq', value: 'bonds' });
    else if (/监理/.test(text)) filters.push({ field: 'resourceType', op: 'eq', value: 'supervision' });
  } else if (/标段/.test(text) && /合同价|预付款|工期/.test(text)) {
    entity = 'sections';
    metric = 'sum';
    metricField = /预付/.test(text) ? 'advanceAmount' : 'contractAmount';
    groupBy = 'code';
  } else {
    entity = 'work_units';
    if (/完工率|完成率/.test(text)) {
      metric = 'completion_rate';
    } else if (/金额|造价|产值/.test(text)) {
      metric = 'sum';
      metricField = 'estimatedAmount';
    } else {
      metric = 'count';
    }
    if (type !== 'kpi_card' && type !== 'gauge_ring') {
      groupBy = /区域/.test(text) ? 'region' : /阶段/.test(text) ? 'currentStage' : 'sectionCode';
    }
  }

  // 3. 匹配项目自定义扩展字段（优先匹配分组维度与筛选值）
  const customFields = entity === 'boq_items' ? context.boqFields || [] : context.unitFields || [];
  for (const cf of customFields) {
    if (text.includes(cf.label) || text.includes(cf.key)) {
      if (new RegExp(`按${cf.label}|分${cf.label}`).test(text)) {
        groupBy = `extra:${cf.key}`;
      } else if (cf.options?.length) {
        const hitOpt = cf.options.find((opt) => text.includes(opt));
        if (hitOpt) {
          filters.push({ field: `extra:${cf.key}`, op: 'eq', value: hitOpt });
        } else if (text.includes(cf.label)) {
          // 例如“涉及管线迁改的区段”默认取第一个正向选项“是”
          const posOpt = cf.options.find((opt) => opt === '是') || cf.options[0];
          filters.push({ field: `extra:${cf.key}`, op: 'eq', value: posOpt });
        }
      }
    }
  }

  return {
    id: `w_custom_${Date.now().toString(36)}`,
    type,
    title: text.slice(0, 32) || `${unitLabel}自定义统计`,
    colSpan,
    tone: metric === 'completion_rate' ? 'ok' : 'brand',
    query: {
      entity,
      metric,
      metricField,
      groupBy,
      filters: filters.length ? filters : undefined,
      sortBy: 'value',
      sortOrder: 'desc',
    },
    visual,
  };
}

/**
 * 本地意图解析兜底生成器：生成整套多卡片总览视图
 */
export function buildLocalFallbackLayout(prompt: string, unitLabel = '作业单元'): DashboardLayout {
  const text = (prompt || '').toLowerCase();
  const widgets: DashboardWidgetConfig[] = [];
  let seq = 1;
  const nextId = (prefix: string) => `${prefix}_${seq++}`;

  const wantsAll = !text.trim() || /全面|默认|驾驶舱|综合|全套/.test(text);

  if (wantsAll || /kpi|指标|数据块|概览|产值|合同|总览|仪表盘/.test(text)) {
    widgets.push(
      {
        id: nextId('gauge'),
        type: /仪表盘/.test(text) ? 'gauge_ring' : 'kpi_card',
        title: `${unitLabel}完工率`,
        colSpan: 3,
        metricKey: 'unit_completion',
        tone: 'brand',
      },
      { id: nextId('kpi'), type: 'kpi_card', title: '合同产值进度', colSpan: 3, metricKey: 'contract_progress', tone: 'ok' },
      { id: nextId('kpi'), type: 'kpi_card', title: '累计核定产值', colSpan: 3, metricKey: 'total_output_value', tone: 'purple' },
      { id: nextId('kpi'), type: 'kpi_card', title: '累计实付结算款', colSpan: 3, metricKey: 'total_settled_pay', tone: 'warn' },
    );
  }

  if (wantsAll || /进度条|对比|进度|标段/.test(text)) {
    widgets.push({
      id: nextId('prog'),
      type: 'progress_bar',
      title: `各标段${unitLabel}完工进度条`,
      colSpan: 6,
      metricKey: 'section_progress',
      groupBy: 'section',
      tone: 'brand',
    });
  }

  if (wantsAll || /饼|环|占比|专业|分类|清单/.test(text)) {
    widgets.push({
      id: nextId('pie'),
      type: 'pie_donut',
      title: '清单专业类别金额占比',
      colSpan: 6,
      metricKey: 'boq_category_share',
      groupBy: 'category',
      tone: 'purple',
      visual: { donut: !/实心饼/.test(text) },
    });
  }

  if (/柱状|分布|阶段|区域/.test(text)) {
    widgets.push({
      id: nextId('bar'),
      type: 'bar_chart',
      title: `${unitLabel}施工阶段分布`,
      colSpan: 6,
      metricKey: 'stage_distribution',
      groupBy: 'stage',
      tone: 'brand',
      visual: { orientation: /纵向|竖向/.test(text) ? 'vertical' : 'horizontal' },
    });
  }

  if (/趋势|折线|曲线|面积|月度|资金|结算|回款|造价/.test(text)) {
    widgets.push({
      id: nextId('line'),
      type: 'trend_line',
      title: '月度核定产值与实付趋势',
      colSpan: 6,
      metricKey: 'monthly_settlement_trend',
      groupBy: 'month',
      tone: 'ok',
      visual: { area: /面积/.test(text) },
    });
  }

  if (wantsAll || /甘特|时间轴|排期|工期|计划/.test(text)) {
    widgets.push({
      id: nextId('gantt'),
      type: 'gantt_timeline',
      title: '标段工期与执行甘特图',
      colSpan: 12,
      metricKey: 'section_gantt',
      groupBy: 'section',
      tone: 'brand',
    });
  }

  if (wantsAll || /预警|提醒|保函|到期|待办|风险/.test(text)) {
    widgets.push({
      id: nextId('alert'),
      type: 'alert_feed',
      title: '待办与风险预警列表',
      colSpan: 6,
      metricKey: 'alerts_feed',
      tone: 'warn',
    });
  }

  if (wantsAll || /表|矩阵|汇总|明细|里程碑/.test(text)) {
    widgets.push({
      id: nextId('tbl'),
      type: 'summary_table',
      title: '标段执行汇总表',
      colSpan: 6,
      metricKey: 'section_summary',
      groupBy: 'section',
      tone: 'brand',
    });
  }

  if (widgets.length === 0) {
    widgets.push(buildLocalFallbackWidget(prompt, { unitLabel }));
  }

  return { version: 1, widgets };
}
