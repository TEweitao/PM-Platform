/**
 * @module shared/dashboard-schema
 * @description 可编排总览看板 Zod Schema、8 类预设组件元数据字典，以及零外部 AI 依赖时的本地规则布局生成器。
 */

import { z } from 'zod';
import type { DashboardLayout, DashboardWidgetConfig, DashboardWidgetType } from './types.js';

/** 组件枚举值 */
export const WIDGET_TYPES = [
  'kpi_card',
  'progress_bar',
  'bar_chart',
  'pie_donut',
  'trend_line',
  'gantt_timeline',
  'alert_feed',
  'summary_table',
] as const;

/** 组件配置 Zod 校验器（拦截非法组件、未知指标与越界列宽） */
export const DashboardWidgetSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(WIDGET_TYPES),
  title: z.string().min(1).max(80),
  subtitle: z.string().max(160).optional(),
  colSpan: z.union([z.literal(3), z.literal(4), z.literal(6), z.literal(8), z.literal(12)]),
  metricKey: z.string().min(1).max(64),
  groupBy: z.string().max(64).optional(),
  tone: z.enum(['brand', 'ok', 'warn', 'err', 'purple']).optional(),
  options: z.record(z.unknown()).optional(),
});

/** 完整看板布局 Zod 校验器 */
export const DashboardLayoutSchema = z.object({
  version: z.literal(1).default(1),
  widgets: z.array(DashboardWidgetSchema).min(1).max(24),
});

/** 预设组件与可用指标目录（同时提供给前端编排器与 Agent Prompt） */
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
    description: '展示单一核心汇总指标、完成率或预警计数',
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
    type: 'progress_bar',
    label: '进度条组',
    description: '按标段/专业展示横向对比进度条',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'section_progress', label: '各标段完工率进度条', defaultGroupBy: 'section' },
      { key: 'prepay_deduction', label: '各标段预付款抵扣进度', defaultGroupBy: 'section' },
      { key: 'milestone_progress', label: '里程碑达成进度', defaultGroupBy: 'section' },
    ],
  },
  {
    type: 'bar_chart',
    label: '柱状对比图',
    description: '多标段/多阶段/多专业数量与金额对比',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'stage_distribution', label: '各阶段作业单元分布', defaultGroupBy: 'stage' },
      { key: 'section_amount_compare', label: '各标段合同额与累计产值对比', defaultGroupBy: 'section' },
      { key: 'region_distribution', label: '各区域作业单元数量分布', defaultGroupBy: 'region' },
    ],
  },
  {
    type: 'pie_donut',
    label: '饼图 / 环状图',
    description: '展示专业类别占比或阶段构成结构',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'boq_category_share', label: '清单专业类别金额占比', defaultGroupBy: 'category' },
      { key: 'stage_distribution', label: '作业单元阶段构成', defaultGroupBy: 'stage' },
    ],
  },
  {
    type: 'trend_line',
    label: '折线趋势图',
    description: '展示月度结算产值走势与序时进度变化',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'monthly_settlement_trend', label: '月度核定产值与实付趋势', defaultGroupBy: 'month' },
      { key: 'unit_completion_trend', label: '作业单元完工累计曲线', defaultGroupBy: 'month' },
    ],
  },
  {
    type: 'gantt_timeline',
    label: '甘特图 / 时间轴',
    description: '展示标段工期跨度、实际进度条与今日基线',
    defaultColSpan: 12,
    supportedMetrics: [
      { key: 'section_gantt', label: '标段工期与进度甘特图', defaultGroupBy: 'section' },
      { key: 'unit_gantt', label: '重点作业单元排期甘特图', defaultGroupBy: 'unit' },
    ],
  },
  {
    type: 'alert_feed',
    label: '待办与风险预警卡',
    description: '聚合保函/许可到期、决议逾期与变更待审清单',
    defaultColSpan: 6,
    supportedMetrics: [{ key: 'alerts_feed', label: '待办与到期预警列表' }],
  },
  {
    type: 'summary_table',
    label: '汇总矩阵表',
    description: '结构化展示标段合同、产值、完工数与回款汇总',
    defaultColSpan: 6,
    supportedMetrics: [
      { key: 'section_summary', label: '标段执行汇总表', defaultGroupBy: 'section' },
      { key: 'milestone_matrix', label: '里程碑达成矩阵表', defaultGroupBy: 'section' },
    ],
  },
];

/**
 * 本地意图解析兜底生成器：当系统未配置外部 AI 大模型网关时，
 * 根据用户自然语言描述中的关键词智能组合合规的 DashboardLayout JSON。
 */
export function buildLocalFallbackLayout(prompt: string, unitLabel = '作业单元'): DashboardLayout {
  const text = (prompt || '').toLowerCase();
  const widgets: DashboardWidgetConfig[] = [];
  let seq = 1;
  const nextId = (prefix: string) => `${prefix}_${seq++}`;

  const wantsAll = !text.trim() || /全面|默认|驾驶舱|综合|全套/.test(text);

  // 1. 数据指标块
  if (wantsAll || /kpi|指标|数据块|概览|产值|合同|总览/.test(text)) {
    widgets.push(
      { id: nextId('kpi'), type: 'kpi_card', title: `${unitLabel}完工率`, colSpan: 3, metricKey: 'unit_completion', tone: 'brand' },
      { id: nextId('kpi'), type: 'kpi_card', title: '合同产值进度', colSpan: 3, metricKey: 'contract_progress', tone: 'ok' },
      { id: nextId('kpi'), type: 'kpi_card', title: '累计核定产值', colSpan: 3, metricKey: 'total_output_value', tone: 'purple' },
      { id: nextId('kpi'), type: 'kpi_card', title: '累计实付结算款', colSpan: 3, metricKey: 'total_settled_pay', tone: 'warn' },
    );
  }

  // 2. 进度条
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

  // 3. 饼图/柱状图
  if (wantsAll || /饼|环|占比|专业|分类|清单/.test(text)) {
    widgets.push({
      id: nextId('pie'),
      type: 'pie_donut',
      title: '清单专业类别金额占比',
      colSpan: 6,
      metricKey: 'boq_category_share',
      groupBy: 'category',
      tone: 'purple',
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
    });
  }

  // 4. 折线趋势（结算/资金）
  if (/趋势|折线|曲线|月度|资金|结算|回款|造价/.test(text)) {
    widgets.push({
      id: nextId('line'),
      type: 'trend_line',
      title: '月度核定产值与实付趋势',
      colSpan: 6,
      metricKey: 'monthly_settlement_trend',
      groupBy: 'month',
      tone: 'ok',
    });
  }

  // 5. 甘特图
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

  // 6. 预警与汇总表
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

  // 兜底保证至少有基础卡片
  if (widgets.length === 0) {
    widgets.push(
      { id: nextId('kpi'), type: 'kpi_card', title: `${unitLabel}完工进度`, colSpan: 4, metricKey: 'unit_completion', tone: 'brand' },
      { id: nextId('kpi'), type: 'kpi_card', title: '合同产值进度', colSpan: 4, metricKey: 'contract_progress', tone: 'ok' },
      { id: nextId('kpi'), type: 'kpi_card', title: '风险预警数', colSpan: 4, metricKey: 'alert_count', tone: 'warn' },
      { id: nextId('gantt'), type: 'gantt_timeline', title: '标段工期甘特图', colSpan: 12, metricKey: 'section_gantt', groupBy: 'section', tone: 'brand' },
    );
  }

  return { version: 1, widgets };
}
