/**
 * @module shared/defaults
 * @description 通用工程项目默认配置工厂（不包含任何特定行业或历史项目硬编码）。
 */

import type {
  AgentReadToolKey,
  AiDraftKind,
  CustomFieldDef,
  DashboardLayout,
  ModuleKey,
  ProjectAgentConfig,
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
    agent: createDefaultProjectAgentConfig(),
  };
}

/* ======================== Agent 默认配置与预设字典 ======================== */

/** 常见 OpenAI 兼容供应商预设 */
export const AI_PROVIDER_PRESETS = [
  { id: 'deepseek', name: 'DeepSeek 官方 API', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'dashscope', name: '阿里云百炼 (通义千问)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-plus', 'qwen-vl-max', 'qwen-turbo'] },
  { id: 'siliconflow', name: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-VL-72B-Instruct'] },
  { id: 'openai', name: 'OpenAI 官方接口', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o-mini', 'gpt-4o'] },
  { id: 'custom', name: '自定义 OpenAI 兼容网关', baseUrl: '', models: [] },
] as const;

/** 6 类只读查数 Tool 元数据 */
export const AGENT_READ_TOOLS: Array<{ key: AgentReadToolKey; label: string; desc: string }> = [
  { key: 'search_units', label: '作业单元检索与自定义字段查询', desc: '按编码、名称、标段或扩展字段检索作业单元' },
  { key: 'query_boq', label: '工程量清单与造价查询', desc: '查询清单字典、标段基线及单元工程量构成' },
  { key: 'query_progress_and_alerts', label: '进度统计、里程碑与到期预警', desc: '汇总项目完工率、里程碑达成及保函/许可到期预警' },
  { key: 'query_ledger', label: '9 类业务台账与工程变更查询', desc: '检索合同、变更、保函、许可、会议、待办与监理记录' },
  { key: 'query_settlement', label: '月度结算与预付款周转查询', desc: '查询已入账月结台账、预付款余额与待结算产值预估' },
  { key: 'query_health', label: '跨表数据健康体检', desc: '查看 100 分制健康评分与勾稽异常（仅全标段管理员）' },
];

/** 5 类两段式可起草登记类型元数据 */
export const AGENT_WRITABLE_KINDS: Array<{ key: AiDraftKind; label: string; desc: string }> = [
  { key: 'meeting_bundle', label: '会议纪要 + 决议待办拆解', desc: '一次拆解会议主记录与多条决议待办草稿' },
  { key: 'supervision', label: '监理 / 违约工作记录', desc: '起草巡视、旁站、监理通知或引用条款的违约记录' },
  { key: 'change_request', label: '工程变更申请', desc: '起草变更申请及估算增减额进入待审批流程' },
  { key: 'unit_progress', label: '作业单元阶段推进', desc: '支持模糊名称消歧后单向推进施工阶段' },
  { key: 'dashboard_widget', label: '总览自定义看板卡片', desc: '对话生成新卡片并确认追加到总览驾驶舱' },
];

/** 创建项目默认 Agent 业务配置 */
export function createDefaultProjectAgentConfig(): ProjectAgentConfig {
  return {
    chatEnabled: true,
    dashboardAgentEnabled: true,
    attachmentRecognitionEnabled: true,
    readTools: [
      'search_units',
      'query_boq',
      'query_progress_and_alerts',
      'query_ledger',
      'query_settlement',
      'query_health',
    ],
    writableKinds: ['meeting_bundle', 'supervision', 'change_request', 'unit_progress', 'dashboard_widget'],
    projectPromptHint: '',
    quickPrompts: [
      '目前项目整体完工率是多少？有哪些临期或逾期预警？',
      '查看各标段预付款抵扣情况与待结算预估',
      '帮我登记今天开的标段协调会，确定两项待办事项',
      '按施工片区统计估算造价，生成纵向柱状图卡片',
    ],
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
