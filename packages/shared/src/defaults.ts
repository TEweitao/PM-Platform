/**
 * @module shared/defaults
 * @description 通用工程项目默认配置工厂（不包含任何特定行业或历史项目硬编码）。
 */

import type {
  CustomFieldDef,
  DashboardLayout,
  ModuleKey,
  ProjectRoleCode,
  ProjectSettings,
} from './types.js';

/** 默认作业单元通用自定义字段示例（新建项目可自由增删改） */
export const DEFAULT_UNIT_FIELDS: CustomFieldDef[] = [
  {
    key: 'location_desc',
    label: '详细位置/桩号',
    type: 'text',
    showInTable: true,
    includeInTemplate: true,
    placeholder: '如：K1+200 或 A栋3层',
  },
  {
    key: 'work_scope',
    label: '主要作业内容',
    type: 'text',
    showInTable: false,
    includeInTemplate: true,
  },
];

/** 默认工程量清单通用自定义字段（新建项目可自由增删改） */
export const DEFAULT_BOQ_FIELDS: CustomFieldDef[] = [
  {
    key: 'brand_req',
    label: '品牌/材质要求',
    type: 'text',
    showInTable: false,
    includeInTemplate: true,
  },
];

/** 所有可用业务模块列表 */
export const ALL_MODULE_KEYS: ModuleKey[] = [
  'dashboard',
  'boq',
  'ledger',
  'milestones',
  'progress',
  'settlement',
  'notice',
  'admin',
];

/**
 * 创建空白通用项目的默认设置
 */
export function createDefaultProjectSettings(): ProjectSettings {
  return {
    unitLabel: '作业单元',
    sectionLabel: '标段',
    boqCoreLabels: {
      code: '清单编码',
      category: '专业/分部类别',
      name: '清单项名称',
      spec: '规格特征',
      unit: '单位',
      unitPrice: '审定单价(元)',
    },
    unitFields: [...DEFAULT_UNIT_FIELDS],
    boqFields: [...DEFAULT_BOQ_FIELDS],
    stageConfig: {
      stages: ['未开工', '施工准备', '主体施工', '整改中', '已完工', '已验收', '已竣工', '已结算'],
      completedStages: ['已完工', '已验收', '已竣工', '已结算'],
    },
    settlementRates: {
      advanceRate: 0.3,
      progressPayRate: 0.7,
      deductionRate: 0.5,
    },
    milestonePercents: [25, 50, 75, 100],
    enabledModules: ['dashboard', 'boq', 'ledger', 'milestones', 'progress', 'settlement', 'notice', 'admin'],
  };
}

/**
 * 创建项目默认角色权限矩阵
 */
export function createDefaultRolePermissions(): Record<
  ProjectRoleCode,
  Record<ModuleKey, { read: boolean; write: boolean }>
> {
  return {
    owner_admin: {
      dashboard: { read: true, write: true },
      boq: { read: true, write: true },
      ledger: { read: true, write: true },
      milestones: { read: true, write: true },
      progress: { read: true, write: true },
      settlement: { read: true, write: true },
      notice: { read: true, write: true },
      admin: { read: true, write: true },
    },
    owner_staff: {
      dashboard: { read: true, write: true },
      boq: { read: true, write: true },
      ledger: { read: true, write: true },
      milestones: { read: true, write: true },
      progress: { read: true, write: true },
      settlement: { read: true, write: true },
      notice: { read: true, write: true },
      admin: { read: false, write: false },
    },
    supervisor: {
      dashboard: { read: true, write: false },
      boq: { read: true, write: false },
      ledger: { read: true, write: true },
      milestones: { read: true, write: true },
      progress: { read: true, write: true },
      settlement: { read: true, write: false },
      notice: { read: true, write: true },
      admin: { read: false, write: false },
    },
    contractor_pm: {
      dashboard: { read: true, write: false },
      boq: { read: true, write: false },
      ledger: { read: true, write: true },
      milestones: { read: true, write: false },
      progress: { read: true, write: true },
      settlement: { read: true, write: false },
      notice: { read: true, write: false },
      admin: { read: false, write: false },
    },
    contractor_doc: {
      dashboard: { read: true, write: false },
      boq: { read: true, write: false },
      ledger: { read: true, write: true },
      milestones: { read: true, write: false },
      progress: { read: true, write: true },
      settlement: { read: true, write: false },
      notice: { read: true, write: false },
      admin: { read: false, write: false },
    },
  };
}

/** 角色中文名称字典 */
export const PROJECT_ROLE_LABELS: Record<ProjectRoleCode, string> = {
  owner_admin: '发包人管理员',
  owner_staff: '发包人管理人员',
  supervisor: '监理工程师',
  contractor_pm: '承包人项目负责人',
  contractor_doc: '承包人资料员',
};

/** 通用默认总览视图布局（开箱即用，用户可随时手动调整或由 Agent 重新生成） */
export const DEFAULT_DASHBOARD_LAYOUT: DashboardLayout = {
  version: 1,
  widgets: [
    { id: 'w_kpi_units', type: 'kpi_card', title: '作业单元完工进度', colSpan: 3, metricKey: 'unit_completion', tone: 'brand' },
    { id: 'w_kpi_contract', type: 'kpi_card', title: '合同产值进度', colSpan: 3, metricKey: 'contract_progress', tone: 'ok' },
    { id: 'w_kpi_output', type: 'kpi_card', title: '累计核定产值', colSpan: 3, metricKey: 'total_output_value', tone: 'purple' },
    { id: 'w_kpi_alerts', type: 'kpi_card', title: '待办与到期预警', colSpan: 3, metricKey: 'alert_count', tone: 'warn' },
    { id: 'w_sec_bar', type: 'progress_bar', title: '各标段完工率对比', colSpan: 6, metricKey: 'section_progress', groupBy: 'section', tone: 'brand' },
    { id: 'w_cat_pie', type: 'pie_donut', title: '清单专业类别金额占比', colSpan: 6, metricKey: 'boq_category_share', groupBy: 'category', tone: 'purple' },
    { id: 'w_gantt', type: 'gantt_timeline', title: '标段工期与里程碑甘特图', colSpan: 12, metricKey: 'section_gantt', groupBy: 'section', tone: 'brand' },
    { id: 'w_alerts', type: 'alert_feed', title: '风险与待办预警中心', colSpan: 6, metricKey: 'alerts_feed', tone: 'warn' },
    { id: 'w_table', type: 'summary_table', title: '标段执行汇总矩阵', colSpan: 6, metricKey: 'section_summary', groupBy: 'section', tone: 'brand' },
  ],
};
