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
  PhotoWatermarkConfig,
  PhotoWatermarkFields,
  ProjectAgentConfig,
  ProjectPlanningConfig,
  ProjectRoleCode,
  ProjectSettings,
  WatermarkIconId,
  WatermarkPosition,
  WatermarkSize,
  WatermarkStyleId,
  WeatherPluginConfig,
} from './types.js';
import { createDefaultPlanningMethodParams, createDefaultReadinessRules } from './planning-skills.js';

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
    watermark: createDefaultPhotoWatermarkConfig(),
    weather: createDefaultWeatherConfig(),
    planning: createDefaultPlanningConfig(),
  };
}

/** 创建默认插件化天气配置（默认关闭，零外部请求） */
export function createDefaultWeatherConfig(): WeatherPluginConfig {
  return {
    enabled: false,
    provider: 'open_meteo',
    latitude: 0,
    longitude: 0,
    cityLabel: '',
    rainThresholdMm: 10,
    forecastDays: 7,
  };
}

/** 创建默认通用施工规划配置（纯通用工程维度，显性化全部方法参数与就绪检查） */
export function createDefaultPlanningConfig(): ProjectPlanningConfig {
  return {
    engineeringCategory: 'general',
    defaultMethod: 'cpm_wbs',
    defaultSkillId: 'skill_general_auto',
    methodParams: createDefaultPlanningMethodParams(),
    readinessRules: createDefaultReadinessRules(),
    difficultyFactors: [
      { key: 'amount', label: '估算造价权重', fieldKey: 'estimatedAmount', weight: 60, mode: 'numeric' },
      { key: 'drawings', label: '图纸份数权重', fieldKey: 'drawingCount', weight: 40, mode: 'numeric' },
    ],
    defaultProcess: {
      crewCount: 2,
      avgDaysPerUnit: 12,
      efficiencyFactor: 1.0,
      permitFreezeDays: 15,
      weatherDelayEnabled: false,
      startDate: '',
    },
  };
}

/* ======================== 现场照片工程水印预设与校验 ======================== */

/** 5 套通用工程牌水印样式预设 */
export const WATERMARK_STYLE_PRESETS: Array<{
  id: WatermarkStyleId;
  name: string;
  badge: string;
  desc: string;
}> = [
  { id: 'classic', name: '样式 1 · 经典工程牌', badge: '通用标准', desc: '深蓝顶栏 + 半透明信息卡片，结构清晰，适用面广' },
  { id: 'minimal', name: '样式 2 · 极简大时钟巡检', badge: '默认推荐', desc: '轻柔贴边渐变 + 超大时间数字，最大限度保留现场画面' },
  { id: 'archival', name: '样式 3 · 验收存档通栏', badge: '适合归档', desc: '全宽工业图签横幅，适合隐蔽工程、验收与会签资料' },
  { id: 'gov_light', name: '样式 4 · 蓝白实体铭牌', badge: '暗场醒目', desc: '纯白实体底 + 深蓝标头表格，在暗光或阴影环境中醒目清晰' },
  { id: 'hud', name: '样式 5 · 夜间 HUD 框', badge: '夜间施工', desc: '深空磨砂底 + 四角定位角标 + 琥珀阶段徽章，夜间辨识度高' },
];

/** 通用工程水印图标选项 */
export const WATERMARK_ICON_OPTIONS: Array<{ id: WatermarkIconId; label: string; emoji: string }> = [
  { id: 'hardhat', label: '安全帽', emoji: '⛑️' },
  { id: 'building', label: '工程建筑', emoji: '🏗️' },
  { id: 'shield', label: '质量盾牌', emoji: '🛡️' },
  { id: 'compass', label: '测绘罗盘', emoji: '🧭' },
  { id: 'none', label: '无图案', emoji: '🚫' },
];

const VALID_WATERMARK_STYLES = new Set<string>(WATERMARK_STYLE_PRESETS.map((s) => s.id));
const VALID_WATERMARK_ICONS = new Set<string>(WATERMARK_ICON_OPTIONS.map((i) => i.id));
const VALID_WATERMARK_POSITIONS = new Set<string>(['bl', 'tl', 'br', 'tr']);
const VALID_WATERMARK_SIZES = new Set<string>(['sm', 'md', 'lg']);

const DEFAULT_WATERMARK_FIELDS: PhotoWatermarkFields = {
  projectName: true,
  projectCode: true,
  datetime: true,
  unit: true,
  section: true,
  stage: true,
  person: true,
  gps: true,
  remark: false,
};

/** 创建默认现场照片工程水印配置 */
export function createDefaultPhotoWatermarkConfig(): PhotoWatermarkConfig {
  return {
    enabled: true,
    style: 'minimal',
    icon: 'hardhat',
    customLogoDataUrl: '',
    showStamp: false,
    stampText: '现场核验章',
    position: 'bl',
    size: 'md',
    opacity: 78,
    antiFake: false,
    titleOverride: '',
    codeOverride: '',
    fields: { ...DEFAULT_WATERMARK_FIELDS },
    extraFieldKeys: [],
    customFields: [],
  };
}

/**
 * 清洗并严格校验照片工程水印配置（前后端共用）
 */
export function sanitizePhotoWatermarkConfig(
  raw: unknown,
  fallback?: PhotoWatermarkConfig,
): { ok: true; config: PhotoWatermarkConfig } | { ok: false; error: string } {
  const fb = fallback || createDefaultPhotoWatermarkConfig();
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};

  const styleRaw = typeof src.style === 'string' ? src.style : fb.style;
  const style: WatermarkStyleId = VALID_WATERMARK_STYLES.has(styleRaw) ? (styleRaw as WatermarkStyleId) : fb.style;

  const iconRaw = typeof src.icon === 'string' ? src.icon : fb.icon;
  const icon: WatermarkIconId = VALID_WATERMARK_ICONS.has(iconRaw) ? (iconRaw as WatermarkIconId) : fb.icon;

  const posRaw = typeof src.position === 'string' ? src.position : fb.position;
  const position: WatermarkPosition = VALID_WATERMARK_POSITIONS.has(posRaw)
    ? (posRaw as WatermarkPosition)
    : fb.position;

  const sizeRaw = typeof src.size === 'string' ? src.size : fb.size;
  const size: WatermarkSize = VALID_WATERMARK_SIZES.has(sizeRaw) ? (sizeRaw as WatermarkSize) : fb.size;

  let opacity = Number(src.opacity !== undefined ? src.opacity : fb.opacity);
  if (!Number.isFinite(opacity)) opacity = fb.opacity;
  opacity = Math.max(35, Math.min(95, Math.round(opacity)));

  const customLogoDataUrl =
    src.customLogoDataUrl !== undefined
      ? String(src.customLogoDataUrl || '').trim()
      : String(fb.customLogoDataUrl || '').trim();
  if (customLogoDataUrl) {
    const validLogo = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(customLogoDataUrl);
    if (!validLogo || customLogoDataUrl.length > 48000) {
      return {
        ok: false,
        error: '自定义 Logo 格式不受支持或体积超过上限（需为 PNG/JPG/WebP DataURL 且长度不超过 48000 字符）',
      };
    }
  }

  const rawFields =
    src.fields && typeof src.fields === 'object'
      ? (src.fields as Record<string, unknown>)
      : (fb.fields as unknown as Record<string, unknown>);
  const fields: PhotoWatermarkFields = {
    projectName: rawFields.projectName !== undefined ? Boolean(rawFields.projectName) : fb.fields.projectName,
    projectCode: rawFields.projectCode !== undefined ? Boolean(rawFields.projectCode) : fb.fields.projectCode,
    datetime: rawFields.datetime !== undefined ? Boolean(rawFields.datetime) : fb.fields.datetime,
    unit: rawFields.unit !== undefined ? Boolean(rawFields.unit) : fb.fields.unit,
    section: rawFields.section !== undefined ? Boolean(rawFields.section) : fb.fields.section,
    stage: rawFields.stage !== undefined ? Boolean(rawFields.stage) : fb.fields.stage,
    person: rawFields.person !== undefined ? Boolean(rawFields.person) : fb.fields.person,
    gps: rawFields.gps !== undefined ? Boolean(rawFields.gps) : fb.fields.gps,
    remark: rawFields.remark !== undefined ? Boolean(rawFields.remark) : fb.fields.remark,
  };

  const rawExtraKeys = Array.isArray(src.extraFieldKeys) ? src.extraFieldKeys : fb.extraFieldKeys || [];
  const extraFieldKeys = Array.from(
    new Set(rawExtraKeys.map((k) => String(k || '').trim().slice(0, 40)).filter(Boolean)),
  ).slice(0, 8);

  const rawCustom = Array.isArray(src.customFields) ? src.customFields : fb.customFields || [];
  const customFields: Array<{ key: string; val: string }> = [];
  for (let i = 0; i < rawCustom.length && customFields.length < 6; i += 1) {
    const item = rawCustom[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const key = String(rec.key ?? '').trim().slice(0, 16);
    const val = String(rec.val ?? '').trim().slice(0, 40);
    if (!key && !val) continue;
    customFields.push({ key: key || '自定义', val: val || '-' });
  }

  return {
    ok: true,
    config: {
      enabled: typeof src.enabled === 'boolean' ? src.enabled : fb.enabled,
      style,
      icon,
      customLogoDataUrl,
      showStamp: typeof src.showStamp === 'boolean' ? src.showStamp : fb.showStamp,
      stampText: String(src.stampText !== undefined ? src.stampText : fb.stampText).trim().slice(0, 12) || '现场核验章',
      position,
      size,
      opacity,
      antiFake: typeof src.antiFake === 'boolean' ? src.antiFake : fb.antiFake,
      titleOverride: String(src.titleOverride !== undefined ? src.titleOverride : fb.titleOverride).trim().slice(0, 32),
      codeOverride: String(src.codeOverride !== undefined ? src.codeOverride : fb.codeOverride).trim().slice(0, 32),
      fields,
      extraFieldKeys,
      customFields,
    },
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
  { key: 'list_doc_templates', label: '文档模板库检索', desc: '检索本项目已发布的 Word/Excel/HTML 文档模板与标签' },
  { key: 'query_daily_brief', label: '项目日报与卡点查询', desc: '汇总指定日期五段式日报、未报标段与未闭环问题卡点' },
  { key: 'query_scheduled_tasks', label: '定时任务查询', desc: '查看当前用户可见的周期提醒与日报推送任务' },
  { key: 'search_user_manual', label: '内置使用手册检索', desc: '检索通用平台操作指南并提示当前角色权限边界' },
  { key: 'query_user_feedback', label: '反馈工单进度查询', desc: '查询本人或全项目反馈工单处理状态与回复' },
  { key: 'query_construction_plan', label: '施工规划与关键路径查询', desc: '查询当前激活 WBS 计划、关键路径、偏差及就绪阻滞' },
  { key: 'list_boq_catalog', label: '工程量清单字典查询', desc: '检索去重后的清单编码、类别与名称，辅助精确统计' },
  { key: 'analyze_units_by_boq', label: '跨表单元与清单集合统计', desc: '按完工状态、标段与清单集合条件（含共现诊断）聚合分析' },
  { key: 'export_dataset_csv', label: '对话内数据导出 CSV', desc: '生成带 UTF-8 BOM 的可下载 CSV 文件卡片（旁路透传）' },
];

/** 可起草登记类型元数据 */
export const AGENT_WRITABLE_KINDS: Array<{ key: AiDraftKind; label: string; desc: string }> = [
  { key: 'meeting_bundle', label: '会议纪要 + 决议待办拆解', desc: '一次拆解会议主记录与多条决议待办草稿' },
  { key: 'supervision', label: '监理 / 违约工作记录', desc: '起草巡视、旁站、监理通知或引用条款的违约记录' },
  { key: 'change_request', label: '工程变更申请', desc: '起草变更申请及估算增减额进入待审批流程' },
  { key: 'unit_progress', label: '作业单元阶段推进', desc: '支持模糊名称消歧后单向推进施工阶段' },
  { key: 'dashboard_widget', label: '总览自定义看板卡片', desc: '对话生成新卡片并确认追加到总览驾驶舱' },
  { key: 'document_draft', label: '文档起草与直达签章工坊', desc: '匹配模板并预填业务字段，一键跳转可视化盖章工坊' },
  { key: 'daily_report', label: '标段每日速报登记', desc: '起草当日进展、后续计划、卡点与天气备注' },
  { key: 'unit_issue', label: '作业单元卡点登记', desc: '支持单元消歧并登记现场阻工或待协调卡点' },
  { key: 'scheduled_task', label: '定时任务创建', desc: '起草周期提醒、日报汇总或无头只读 AI 巡检任务' },
  { key: 'user_feedback', label: '问题反馈 / 建议提报', desc: '提报 Bug、功能建议或权限申请进入工单闭环' },
  { key: 'construction_plan', label: 'AI 施工规划草案生成与落库', desc: '结合规划 Skill 与项目画像生成 WBS 排期草案并两段式落库' },
];

/** 创建项目默认 Agent 业务配置 */
export function createDefaultProjectAgentConfig(): ProjectAgentConfig {
  return {
    chatEnabled: true,
    dashboardAgentEnabled: true,
    attachmentRecognitionEnabled: true,
    planningAgentEnabled: true,
    planningPromptHint: '',
    readTools: [
      'search_units',
      'query_boq',
      'query_progress_and_alerts',
      'query_ledger',
      'query_settlement',
      'query_health',
      'list_doc_templates',
      'query_daily_brief',
      'query_scheduled_tasks',
      'search_user_manual',
      'query_user_feedback',
      'query_construction_plan',
      'list_boq_catalog',
      'analyze_units_by_boq',
      'export_dataset_csv',
    ],
    readToolsVersion: 2,
    writableKinds: [
      'meeting_bundle',
      'supervision',
      'change_request',
      'unit_progress',
      'dashboard_widget',
      'document_draft',
      'daily_report',
      'unit_issue',
      'scheduled_task',
      'user_feedback',
      'construction_plan',
    ],
    projectPromptHint: '',
    quickPrompts: [
      '目前项目整体完工率是多少？有哪些临期或逾期预警？',
      '查看各标段预付款抵扣情况与待结算预估',
      '帮我登记今天开的标段协调会，确定两项待办事项',
      '按施工片区统计估算造价，生成纵向柱状图卡片',
    ],
  };
}

/** 内置 5 大角色编码清单 */
export const BUILTIN_ROLE_CODES = [
  'owner_admin',
  'owner_staff',
  'supervisor',
  'contractor_pm',
  'contractor_doc',
] as const;

/**
 * 创建项目默认角色权限矩阵
 */
export function createDefaultRolePermissions(): Record<
  string,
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
export const PROJECT_ROLE_LABELS: Record<string, string> = {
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
