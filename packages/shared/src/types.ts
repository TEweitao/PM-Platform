/**
 * @module shared/types
 * @description 前后端共享核心领域类型定义，覆盖多项目、动态字段、工程量、台账、结算、配置中心与可编排看板。
 */

/** 支持的自定义字段控件类型 */
export type CustomFieldType = 'text' | 'textarea' | 'number' | 'money' | 'select' | 'date' | 'boolean';

/**
 * 项目级自定义字段定义（可用于作业单元与工程量清单）
 */
export interface CustomFieldDef {
  /** 字段唯一英文键名（用于存入 extra_fields_json） */
  key: string;
  /** 前端展示中文标题 */
  label: string;
  /** 数据类型 */
  type: CustomFieldType;
  /** 是否必填 */
  required?: boolean;
  /** 下拉选项列表（type === 'select' 时生效） */
  options?: string[];
  /** 是否在列表表格中作为默认展示列 */
  showInTable?: boolean;
  /** 是否允许在列表顶部作为筛选条件 */
  filterable?: boolean;
  /** 是否包含在生成的 Excel 示例模板中 */
  includeInTemplate?: boolean;
  /** 字段输入提示或模板批注 */
  placeholder?: string;
}

/** 结算比例配置 */
export interface SettlementRates {
  /** 预付款占（合同价 - 暂列金）的比例，默认 0.30 */
  advanceRate: number;
  /** 进度款占本期核定产值的支付比例，默认 0.70 */
  progressPayRate: number;
  /** 每次进度款抵扣预付款的比例，默认 0.50 */
  deductionRate: number;
}

/** 作业单元阶段定义 */
export interface StageConfig {
  /** 施工阶段有序流转列表 */
  stages: string[];
  /** 计入“已完工”统计口径的阶段名称集合 */
  completedStages: string[];
}

/** 项目核心业务模块标识 */
export type ModuleKey =
  | 'dashboard'
  | 'boq'
  | 'ledger'
  | 'milestones'
  | 'progress'
  | 'settlement'
  | 'notice'
  | 'admin';

/** 项目级个性化配置（存放在 projects.settings_json） */
export interface ProjectSettings {
  /** 作业单元称呼（例如：作业单元、点位、楼栋、桩号段、机房） */
  unitLabel: string;
  /** 标段/分区称呼（例如：标段、分包、片区） */
  sectionLabel: string;
  /** 清单核心字段表头重命名映射 */
  boqCoreLabels: {
    code: string;
    category: string;
    name: string;
    spec: string;
    unit: string;
    unitPrice: string;
  };
  /** 作业单元自定义扩展字段列表 */
  unitFields: CustomFieldDef[];
  /** 工程量清单自定义扩展字段列表 */
  boqFields: CustomFieldDef[];
  /** 作业单元阶段配置 */
  stageConfig: StageConfig;
  /** 结算计算比例 */
  settlementRates: SettlementRates;
  /** 里程碑百分比刻度（例如 [25, 50, 75, 100]） */
  milestonePercents: number[];
  /** 启用的业务模块 */
  enabledModules: ModuleKey[];
  /** 项目级 Agent 业务配置 */
  agent?: ProjectAgentConfig;
  /** 项目级现场照片工程水印配置 */
  watermark?: PhotoWatermarkConfig;
  /** 项目级插件化天气配置（默认关闭） */
  weather?: WeatherPluginConfig;
  /** 项目级通用施工规划配置 */
  planning?: ProjectPlanningConfig;
}

/* ======================== 现场照片工程水印配置 ======================== */

/** 工程水印卡片样式标识（5 套通用预设） */
export type WatermarkStyleId = 'classic' | 'minimal' | 'archival' | 'gov_light' | 'hud';

/** 通用工程水印图标标识 */
export type WatermarkIconId = 'hardhat' | 'building' | 'shield' | 'compass' | 'none';

/** 水印放置方位 */
export type WatermarkPosition = 'bl' | 'tl' | 'br' | 'tr';

/** 水印整体尺寸档位 */
export type WatermarkSize = 'sm' | 'md' | 'lg';

/** 水印标准字段开关 */
export interface PhotoWatermarkFields {
  projectName: boolean;
  projectCode: boolean;
  datetime: boolean;
  unit: boolean;
  section: boolean;
  stage: boolean;
  person: boolean;
  gps: boolean;
  remark: boolean;
}

/** 自定义静态键值条目 */
export interface PhotoWatermarkCustomField {
  key: string;
  val: string;
}

/** 项目级现场照片工程水印配置（存放在 projects.settings_json.watermark） */
export interface PhotoWatermarkConfig {
  enabled: boolean;
  style: WatermarkStyleId;
  icon: WatermarkIconId;
  /** 可选自定义 Logo（PNG/JPEG/WebP Base64 DataURL，长度 <= 48000） */
  customLogoDataUrl: string;
  showStamp: boolean;
  stampText: string;
  position: WatermarkPosition;
  size: WatermarkSize;
  /** 不透明度百分比（35 ~ 95） */
  opacity: number;
  /** 是否在水印中叠加防伪核验短码 */
  antiFake: boolean;
  /** 覆盖显示的项目标题（留空取项目名称） */
  titleOverride: string;
  /** 覆盖显示的项目编号（留空取项目编码） */
  codeOverride: string;
  fields: PhotoWatermarkFields;
  /** 动态绑定的项目作业单元扩展字段 key 列表（对应 settings.unitFields） */
  extraFieldKeys: string[];
  /** 固定静态扩展键值（最多 6 条） */
  customFields: PhotoWatermarkCustomField[];
}

/* ======================== 月度结算逐项核验与变更测算 ======================== */

/** 月度结算核验明细输入行 */
export interface SettlementVerifyItemInput {
  workUnitCode?: string;
  boqCode?: string;
  boqName?: string;
  spec?: string;
  unit?: string;
  unitPrice: number;
  quantity: number;
  /** Excel 原表填写的合价（可选，用于勾稽校核） */
  declaredAmount?: number;
}

/** 月度结算核验单行结果 */
export interface SettlementVerifyRowResult {
  rowIndex: number;
  status: 'ok' | 'warn' | 'error';
  workUnitCode: string;
  boqCode: string;
  boqName: string;
  spec: string;
  unit: string;
  unitPrice: number;
  expectedPrice: number | null;
  quantity: number;
  computedAmount: number;
  declaredAmount: number | null;
  messages: string[];
}

/** 月度结算逐项核验报告 */
export interface SettlementVerifyReport {
  ok: boolean;
  duplicateMonth: boolean;
  totalRows: number;
  okCount: number;
  warningCount: number;
  errorCount: number;
  calc: {
    qtyAmount: number;
    allowance: number;
    outputValue: number;
    payableAmount: number;
    advanceDeduction: number;
    actualPay: number;
    prepayBalanceBefore: number;
    prepayBalanceAfter: number;
  };
  rows: SettlementVerifyRowResult[];
}

/** 工程变更造价测算输入行 */
export interface ChangeAssessItemInput {
  boqCode?: string;
  name?: string;
  unit?: string;
  unitPrice?: number;
  /** 增减数量（正数=增项，负数=减项） */
  deltaQty: number;
}

/** 工程变更造价测算结果 */
export interface ChangeAssessResult {
  items: Array<{
    rowIndex: number;
    boqCode: string;
    name: string;
    unit: string;
    unitPrice: number;
    priceSource: 'baseline' | 'boq' | 'input';
    deltaQty: number;
    amount: number;
  }>;
  addAmount: number;
  deductAmount: number;
  netAmount: number;
  sectionContractAmount: number;
  contractImpactPct: number;
  majorThresholdPct: number;
  isMajorChange: boolean;
  warnings: string[];
}

/** 内置项目角色编码 */
export type BuiltinProjectRoleCode =
  | 'owner_admin'
  | 'owner_staff'
  | 'supervisor'
  | 'contractor_pm'
  | 'contractor_doc';

/** 项目角色编码（支持内置 5 角色与项目自定义角色） */
export type ProjectRoleCode = BuiltinProjectRoleCode | (string & {});

/** 台账资源类型（11 类） */
export type LedgerResourceType =
  | 'contracts'
  | 'changes'
  | 'wage_accounts'
  | 'bonds'
  | 'permits'
  | 'meetings'
  | 'actions'
  | 'supervision'
  | 'settlement_docs';

/** 看板预设组件类型（10 类） */
export type DashboardWidgetType =
  | 'kpi_card'
  | 'gauge_ring'
  | 'progress_bar'
  | 'bar_chart'
  | 'pie_donut'
  | 'trend_line'
  | 'gantt_timeline'
  | 'schedule_curve'
  | 'alert_feed'
  | 'summary_table';

/** 支持动态查询的工程数据实体 */
export type QueryEntityType =
  | 'work_units'
  | 'sections'
  | 'boq_items'
  | 'boq_baselines'
  | 'ledger_records'
  | 'settlement_months'
  | 'milestones';

/** 筛选操作符 */
export type QueryFilterOp = 'eq' | 'neq' | 'in' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte';

/** 单条动态筛选条件 */
export interface WidgetFilterCondition {
  /** 字段键名，如 sectionCode / currentStage / extra:zone_area */
  field: string;
  op: QueryFilterOp;
  value: string | number | string[];
}

/** 声明式数据查询口径 */
export interface WidgetQuerySpec {
  entity: QueryEntityType;
  /** 聚合方式：计数 / 求和 / 均值 / 完工率(%) */
  metric: 'count' | 'sum' | 'avg' | 'completion_rate';
  /** 求和或均值的数值字段名（如 estimatedAmount / contractAmount / outputValue） */
  metricField?: string;
  /** 分组维度（如 sectionCode / currentStage / category / month / extra:xxx） */
  groupBy?: string;
  /** 动态过滤条件列表（AND 组合） */
  filters?: WidgetFilterCondition[];
  sortBy?: 'value' | 'label';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
}

/** 视觉表达与样式定制参数 */
export interface WidgetVisualOptions {
  /** 柱状图方向：横向条形 / 纵向柱状 */
  orientation?: 'horizontal' | 'vertical';
  /** 饼图是否空心（true=环状图，false=实心饼图） */
  donut?: boolean;
  /** 折线图是否填充面积 */
  area?: boolean;
  /** 自定义数值后缀单位 */
  unit?: string;
  /** 仪表盘或 KPI 的目标参考值 */
  targetValue?: number;
  /** 是否在图形上展示具体数值 */
  showValues?: boolean;
  /** 表格指定展示列 */
  columns?: string[];
}

/** 统一动态查询执行结果（供 9 类组件统一消费） */
export interface WidgetQueryResult {
  kind: 'scalar' | 'series' | 'timeline' | 'rows';
  scalar?: {
    value: number;
    unit: string;
    sub: string;
    numerator?: number;
    denominator?: number;
  };
  series?: Array<{ label: string; value: number; secondaryValue?: number }>;
  timeline?: Array<{ label: string; startDate: string; endDate: string; pct: number }>;
  columns?: Array<{ key: string; label: string }>;
  rows?: Array<Record<string, unknown>>;
}

/** 看板内单个组件配置（同时兼容经典 metricKey 与正交 query + visual 模式） */
export interface DashboardWidgetConfig {
  /** 组件实例唯一 ID */
  id: string;
  /** 视觉表达类型 */
  type: DashboardWidgetType;
  /** 卡片标题 */
  title: string;
  /** 副标题或说明 */
  subtitle?: string;
  /** 12 列栅格跨度（3/4/6/8/12） */
  colSpan: 3 | 4 | 6 | 8 | 12;
  /** 经典预设指标键名（可选，与 query 二选一） */
  metricKey?: string;
  /** 动态声明式查询口径 */
  query?: WidgetQuerySpec;
  /** 视觉样式扩展选项 */
  visual?: WidgetVisualOptions;
  /** 分组维度（兼容旧版字段） */
  groupBy?: string;
  /** 主题强调色（brand / ok / warn / err / purple） */
  tone?: 'brand' | 'ok' | 'warn' | 'err' | 'purple';
  /** 附加展示选项 */
  options?: Record<string, unknown>;
}

/** 看板完整布局定义 */
export interface DashboardLayout {
  version: 1;
  widgets: DashboardWidgetConfig[];
}

/** 配置中心分类 */
export type SystemConfigCategory =
  | 'brand'
  | 'auth'
  | 'storage'
  | 'notify'
  | 'ai';

/** 当前登录用户上下文 */
export interface AuthUserContext {
  id: string;
  username: string;
  displayName: string;
  unitName: string;
  isSuperAdmin: boolean;
}

/** 项目内用户权限上下文 */
export interface ProjectAccessContext {
  projectId: string;
  roleCode: ProjectRoleCode;
  /** "ALL" 或具体允许访问的标段 ID 列表 */
  sectionScopes: string[];
  permissions: Record<ModuleKey, { read: boolean; write: boolean }>;
}

/* ======================== Agent 配置与会话助手领域类型 ======================== */

/** 只读 Tool 能力标识 */
export type AgentReadToolKey =
  | 'search_units'
  | 'query_boq'
  | 'query_progress_and_alerts'
  | 'query_ledger'
  | 'query_settlement'
  | 'query_health'
  | 'list_doc_templates'
  | 'query_daily_brief'
  | 'query_scheduled_tasks'
  | 'search_user_manual'
  | 'query_user_feedback'
  | 'query_construction_plan'
  | 'list_boq_catalog'
  | 'analyze_units_by_boq'
  | 'export_dataset_csv';

/** 可起草登记类型标识 */
export type AiDraftKind =
  | 'meeting_bundle'
  | 'supervision'
  | 'change_request'
  | 'unit_progress'
  | 'dashboard_widget'
  | 'document_draft'
  | 'daily_report'
  | 'unit_issue'
  | 'scheduled_task'
  | 'user_feedback'
  | 'construction_plan';

/** 场景覆盖模型配置（多模态识图 / 看板编排） */
export interface AiScenarioModelOverride {
  enabled: boolean;
  providerName: string;
  baseUrl: string;
  model: string;
  apiKey: string;
}

/** 全局 Agent 运行护栏与安全红线 */
export interface AiGuardrailsConfig {
  /** 单轮对话最大 Tool 调用轮次（1~12） */
  maxToolRounds: number;
  /** 单次请求硬超时（毫秒） */
  deadlineMs: number;
  /** 历史保留轮数（2~30） */
  maxHistoryTurns: number;
  /** 单条历史消息保留字符上限（默认 3600） */
  maxHistoryMsgChars?: number;
  /** 单个工具输出序列化字符预算（默认 16000） */
  toolOutputMaxChars?: number;
  /** 单次最大附带图片数（1~5） */
  maxImages: number;
  /** 图片端侧压缩长边上限（px） */
  imageMaxEdge: number;
  /** PDF 文本提取最大页数 */
  pdfMaxPages: number;
  /** PDF 文本最大提取字符数 */
  pdfMaxChars: number;
  /** 确认提交幂等防重窗口（分钟） */
  idempotentTtlMinutes: number;
  /** 保护红线：禁止会话修改合同与月度结算入账（强制锁定 true） */
  blockSensitiveWrites: boolean;
}

/** 项目级 Agent 业务配置（存放在 projects.settings_json.agent） */
export interface ProjectAgentConfig {
  /** 是否开启悬浮会话助手 */
  chatEnabled: boolean;
  /** 是否开启总览看板 Agent 编排 */
  dashboardAgentEnabled: boolean;
  /** 是否允许在会话中上传图片/PDF 识别填单 */
  attachmentRecognitionEnabled: boolean;
  /** 是否启用施工规划 AI 规划师（默认开启） */
  planningAgentEnabled?: boolean;
  /** 施工规划专属补充提示词 */
  planningPromptHint?: string;
  /** 本项目开放的只读查数 Tool 列表 */
  readTools: AgentReadToolKey[];
  /** 只读工具清单迁移版本（用于老项目平滑补齐新工具） */
  readToolsVersion?: number;
  /** 本项目开放的两段式草稿登记类型 */
  writableKinds: AiDraftKind[];
  /** 项目专属口径补充提示词 */
  projectPromptHint: string;
  /** 悬浮助手空态快捷提问芯片 */
  quickPrompts: string[];
}

/** 附件识别三态字段标记 */
export interface AiExtractionMeta {
  fromAttachment: boolean;
  sourceNames: string[];
  fieldStates: Record<string, 'recognized' | 'missing'>;
}

/** 两段式确认草稿卡片 */
export interface AiDraftCard {
  draftId: string;
  clientRequestId: string;
  kind: AiDraftKind;
  title: string;
  summary?: string;
  data: Record<string, unknown>;
  extractionMeta?: AiExtractionMeta | null;
  status?: 'pending' | 'committed';
  committedInfo?: { summary: string; jumpUrl?: string };
}

/** 模糊单元消歧候选按钮 */
export interface AiCandidateItem {
  id: string;
  code: string;
  name: string;
  sectionCode: string;
  currentStage: string;
  targetStage?: string;
}

/** Tool 执行轨迹 */
export interface AiToolTraceItem {
  tool: string;
  label: string;
  ok: boolean;
  summary: string;
}

/** 对话内旁路 CSV 导出卡片 */
export interface AiExportCard {
  exportId: string;
  fileName: string;
  mimeType: string;
  rowCount: number;
  columns: string[];
  byteSize: number;
  csvContent?: string;
  archived?: boolean;
  summary?: string;
}

/** 会话单条消息 */
export interface AiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: Array<{ id?: string; name: string; mimeType?: string }>;
  drafts?: AiDraftCard[];
  candidates?: AiCandidateItem[];
  toolTrace?: AiToolTraceItem[];
  exports?: AiExportCard[];
  createdAt: string;
}

/** 持久化会话记录 */
export interface AiSessionRecord {
  id: string;
  projectId: string;
  title: string;
  messages: AiChatMessage[];
  drafts: AiDraftCard[];
  updatedAt: string;
}

/** 支持的自定义文档模板格式 */
export type DocTemplateFormat = 'docx' | 'xlsx' | 'html';

/** 文档模板适用业务实体范围 */
export type DocBizType = 'general' | 'project' | 'section' | 'unit' | 'ledger' | 'settlement';

/** 文档占位符字段映射绑定定义 */
export interface DocFieldBinding {
  /** 模板中的占位符键名（例如 project.name 或 ledger.amount_cn） */
  placeholder: string;
  /** 字段中文显示标签 */
  label: string;
  /** 绑定数据源路径（如 project.name / unit.extra.location / 空串表示人工填写） */
  sourcePath: string;
  /** 默认填充值 */
  defaultValue?: string;
  /** 是否必填 */
  required?: boolean;
  /** 是否属于明细行循环内部字段（位于 {{#items}}...{{/items}} 中） */
  isLoopItem?: boolean;
}

/** 文档电子章盖章槽位定义 */
export interface DocSealSlot {
  /** 槽位编码（例如 owner / supervisor，对应模板中的 {{%seal:owner}}） */
  code: string;
  /** 槽位显示名称 */
  label: string;
  /** 默认推荐加盖的印章 ID */
  defaultSealId?: string;
  /** 盖章宽度（毫米），未填取印章默认尺寸 */
  widthMm?: number;
  /** 盖章高度（毫米） */
  heightMm?: number;
}

/** 文档变量字典条目 */
export interface DocVariableItem {
  path: string;
  label: string;
  group: string;
  sample?: string;
}

/** 文档盖章工坊摆放位置快照（含普通章与多页骑缝章） */
export interface DocSealPlacement {
  id: string;
  sealId: string;
  sealName?: string;
  /** 0-indexed 页码（骑缝章忽略单页索引，自动切片覆盖所有页） */
  pageIndex: number;
  /** 水平位置百分比（0~100） */
  xPct: number;
  /** 垂直位置百分比（0~100） */
  yPct: number;
  /** 印章宽度（mm） */
  widthMm: number;
  /** 旋转角度（度） */
  rotateDeg: number;
  /** 是否为多页右侧骑缝章 */
  isStraddle?: boolean;
}

/** 自定义文档模板记录 */
export interface DocTemplateRecord {
  id: string;
  projectId: string;
  name: string;
  category: string;
  bizType: DocBizType;
  format: DocTemplateFormat;
  description: string;
  fileName: string;
  htmlContent?: string;
  fieldsSchema: DocFieldBinding[];
  sealSlots: DocSealSlot[];
  /** 文档定义标签（供检索与 AI 匹配） */
  tags?: string[];
  version: number;
  isActive: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 项目电子章记录 */
export interface DocSealRecord {
  id: string;
  projectId: string;
  sectionId?: string | null;
  name: string;
  ownerOrg: string;
  sealType: string;
  widthMm: number;
  heightMm: number;
  allowedRoles: ProjectRoleCode[];
  /** 指定授权用户白名单（为空表示仅按角色与标段授权） */
  allowedUserIds?: string[];
  /** 是否启用独立用印 PIN 口令保护 */
  hasPin?: boolean;
  requireConfirm: boolean;
  isActive: boolean;
  canUse?: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 文档生成与用章台账记录 */
export interface DocGenerationRecord {
  id: string;
  projectId: string;
  sectionId?: string | null;
  templateId: string;
  templateName: string;
  templateVersion: number;
  format: DocTemplateFormat;
  docNo: string;
  title: string;
  bizType: string;
  bizId: string;
  fileName: string;
  attachmentId?: string;
  sealIds: string[];
  placements?: DocSealPlacement[];
  /** 唯一防伪核验码（如 VER-20261223-A1B2C3） */
  verifyCode?: string;
  status?: 'issued' | 'voided';
  voidReason?: string;
  voidedBy?: string;
  voidedAt?: string;
  snapshot: Record<string, unknown>;
  renderedHtml: string;
  fileSha256: string;
  createdBy: string;
  createdAt: string;
}

/* ======================== 统一提醒、项目日报、单元卡点与定时任务 ======================== */

/** 统一到期提醒汇总结构 */
export interface ReminderSummary {
  total: number;
  overdue: number;
  urgent: number;
  watch: number;
  items: Array<{
    id: string;
    level: 'overdue' | 'urgent' | 'watch';
    category: string;
    title: string;
    dueDate: string;
    sectionId?: string;
    sectionCode?: string;
  }>;
}

/** 标段/项目每日速报记录 */
export interface DailyReportRecord {
  id: string;
  projectId: string;
  sectionId: string | null;
  sectionCode?: string;
  sectionName?: string;
  reportDate: string;
  progressSummary: string;
  nextPlan: string;
  issueNote: string;
  weatherNote: string;
  metrics: Record<string, unknown>;
  createdBy: string;
  createdByName?: string;
  updatedAt: string;
}

/** 作业单元问题卡点状态与严重程度 */
export type UnitIssueStatus = '待处理' | '跟进中' | '已闭环';
export type UnitIssueSeverity = '低' | '中' | '高' | '紧急';

/** 通用作业单元问题卡点记录 */
export interface UnitIssueRecord {
  id: string;
  projectId: string;
  sectionId: string | null;
  sectionCode?: string;
  sectionName?: string;
  workUnitId: string | null;
  workUnitCode: string;
  workUnitName: string;
  category: string;
  severity: UnitIssueSeverity;
  title: string;
  description: string;
  ownerParty: string;
  status: UnitIssueStatus;
  resolution: string;
  reportedBy: string;
  closedAt: string;
  createdAt: string;
  updatedAt: string;
}

/** 五段式标准项目日报预览汇总 */
export interface DailyBriefPreview {
  date: string;
  projectName: string;
  projectCode: string;
  stats: {
    totalUnits: number;
    completedUnits: number;
    completionRate: number;
    todayCompleted: number;
    openIssues: number;
    todayNewIssues: number;
    submittedSections: number;
    totalSections: number;
  };
  sectionReports: DailyReportRecord[];
  missingSections: Array<{ id: string; code: string; name: string }>;
  openIssues: UnitIssueRecord[];
  alerts: ReminderSummary['items'];
  markdownText: string;
}

/** 内置定时任务类型 */
export type ScheduledTaskType = 'due_reminder' | 'daily_brief' | 'daily_chase' | 'agent_prompt' | 'external_sync';
/** 内置定时任务调度周期 */
export type ScheduledTaskKind = 'daily' | 'workdays' | 'weekly' | 'monthly' | 'once';

/** 内置定时任务记录 */
export interface ScheduledTaskRecord {
  id: string;
  projectId: string;
  name: string;
  taskType: ScheduledTaskType;
  scheduleKind: ScheduledTaskKind;
  runTime: string;
  weekdays: number[];
  dayOfMonth: number;
  runDate: string;
  recipientMode: 'self' | 'roles' | 'all_channels';
  recipientRoles: ProjectRoleCode[];
  prompt: string;
  enabled: boolean;
  ownerUserId: string;
  ownerName: string;
  ownerRole: string;
  ownerScopes: string[];
  lastRunSlot: string;
  lastRunAt: string;
  lastStatus: string;
  lastSummary: string;
  createdAt: string;
  updatedAt: string;
}

/** 定时任务执行日志记录 */
export interface ScheduledTaskLogRecord {
  id: string;
  projectId: string;
  taskId: string;
  taskName: string;
  taskType: ScheduledTaskType;
  triggerSource: 'cron' | 'manual';
  ok: boolean;
  summary: string;
  outputPreview: string;
  errorMsg: string;
  durationMs: number;
  createdAt: string;
}

/* ======================== 三层精细权限、开放 API、手册与反馈工单 ======================== */

/** 项目角色定义（含内置与自定义角色） */
export interface ProjectCustomRole {
  id: string;
  projectId: string;
  roleCode: string;
  roleName: string;
  description: string;
  isBuiltin?: boolean;
  createdAt?: string;
}

/** 单用户模块级覆写规则（grant 强制开通 / revoke 强制禁止） */
export interface UserModuleOverride {
  read?: 'grant' | 'revoke';
  write?: 'grant' | 'revoke';
}

export type UserPermissionOverrides = Partial<Record<ModuleKey, UserModuleOverride>>;

/** 项目多租户 API Key 记录（不含明文密钥） */
export interface ApiKeyRecord {
  id: string;
  projectId: string;
  name: string;
  keyPrefix: string;
  permissionMode: 'read' | 'write';
  sectionScopes: string[];
  rateLimitPerMin: number;
  expiresAt: string;
  enabled: boolean;
  lastUsedAt: string;
  createdBy: string;
  createdAt: string;
}

/** 开放 API 调用监控汇总与流水 */
export interface ApiStatsSummary {
  platformVersion?: string;
  todayCalls: number;
  total7dCalls: number;
  successRate: number;
  avgDurationMs: number;
  activeKeys: number;
  outdatedCalls?: number;
  deprecatedCalls?: number;
  outdatedAgentCount?: number;
  clientVersions?: Array<{ version: string; status: string; count: number }>;
  dailyTrend: Array<{ date: string; count: number }>;
  moduleShare: Array<{ module: string; count: number }>;
  logs: Array<{
    id: string;
    apiKeyId: string;
    agentLabel: string;
    method: string;
    path: string;
    module: string;
    statusCode: number;
    durationMs: number;
    traceId: string;
    clientVersion?: string;
    versionStatus?: string;
    isDeprecated?: boolean;
    createdAt: string;
  }>;
}

/** 作业单元“一图一档”电子交付档案 */
export interface UnitElectronicDossier {
  generatedAt: string;
  project: { id: string; code: string; name: string };
  unit: Record<string, unknown>;
  section: Record<string, unknown> | null;
  planBaseline?: Record<string, unknown> | null;
  boqCategorySubtotals?: Array<{ category: string; itemCount: number; amount: number }>;
  progressHistory: Array<Record<string, unknown>>;
  boqQuantities: Array<Record<string, unknown>>;
  drawings: Array<Record<string, unknown>>;
  media: Array<Record<string, unknown>>;
  issues: Array<Record<string, unknown>>;
  compliance: {
    hasDrawing: boolean;
    hasMedia: boolean;
    noOpenCriticalIssue: boolean;
    isSettled: boolean;
    readyForHandover: boolean;
  };
}

export type UserFeedbackCategory = 'Bug报错' | '功能建议' | '使用疑问' | '手册纠错' | '权限申请';
export type UserFeedbackPriority = '低' | '中' | '高' | '紧急';
export type UserFeedbackStatus = '待受理' | '处理中' | '已解决' | '已采纳' | '暂不采纳';

/** 用户反馈 / Issue 工单记录 */
export interface UserFeedbackRecord {
  id: string;
  projectId: string;
  feedbackNo: string;
  category: UserFeedbackCategory;
  moduleName: string;
  priority: UserFeedbackPriority;
  title: string;
  description: string;
  pagePath: string;
  attachmentIds: string[];
  status: UserFeedbackStatus;
  replyText: string;
  repliedBy: string;
  repliedAt: string;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
}

/** 内置使用手册检索响应（含 RBAC 权限透明提示） */
export interface ManualSearchResponse {
  mode: 'toc' | 'chapter' | 'search';
  accessHint: string;
  chapters: Array<{ id: string; title: string; keywords: string[]; relatedModules: ModuleKey[] }>;
  sections: Array<{
    chapterId: string;
    chapterTitle: string;
    heading: string;
    content: string;
    hasAccess: boolean;
    accessHint: string;
  }>;
}

/* ======================== 通用施工规划引擎、插件化天气与外部同步连接器 ======================== */

/** 难度评估可配置因子（零行业硬编码） */
export interface DifficultyFactorDef {
  key: string;
  label: string;
  /** 对应标准字段（estimatedAmount/drawingCount/region/currentStage）或自定义字段（extra:<key>） */
  fieldKey: string;
  /** 权重（相对值，系统自动归一化至 0~100） */
  weight: number;
  mode: 'numeric' | 'non_empty' | 'match_values';
  matchValues?: string[];
}

/** 工序排期模型默认参数 */
export interface PlanProcessConfig {
  crewCount: number;
  avgDaysPerUnit: number;
  efficiencyFactor: number;
  permitFreezeDays: number;
  weatherDelayEnabled: boolean;
  startDate: string;
}

/** 通用施工规划核心方法 */
export type PlanningMethod = 'cpm_wbs' | 'flow_section' | 'parallel_batch' | 'milestone_pull';

/** 6 大通用工程大类 */
export type EngineeringCategory =
  | 'building'
  | 'municipal_linear'
  | 'mep_smart'
  | 'renovation'
  | 'distributed_sites'
  | 'general';

/** 三级通用计划级别 */
export type PlanLevel = 'master' | 'phase' | 'rolling';

/** 计划任务前置依赖 */
export interface PlanPredecessor {
  key: string;
  type: 'FS' | 'SS';
  lagDays: number;
}

/** 4 类规划方法的显性化可调参数配置 */
export interface PlanningMethodParams {
  cpm_wbs: {
    workingDaysPerWeek: number;
    defaultBufferDays: number;
    criticalFloatThresholdDays: number;
    autoCascadeOnEdit: boolean;
    defaultDependencyType: 'FS' | 'SS';
  };
  flow_section: {
    flowStepDays: number;
    overlapRatio: number;
    parallelCrews: number;
    sectionOrder: 'code' | 'priority' | 'amount';
  };
  parallel_batch: {
    crewCount: number;
    avgDaysPerUnit: number;
    efficiencyFactor: number;
    weatherDelayEnabled: boolean;
  };
  milestone_pull: {
    targetEndDate: string;
    reserveBufferDays: number;
    maxCompressionPct: number;
    warnGapDays: number;
  };
}

/** 通用开工就绪检查规则（显性化配置，替代硬编码许可冻结） */
export interface ReadinessRuleConfig {
  checkPermits: boolean;
  permitSeverity: 'block' | 'warn';
  checkDrawings: boolean;
  drawingSeverity: 'block' | 'warn';
  checkCriticalIssues: boolean;
  issueSeverity: 'block' | 'warn';
  customChecks: Array<{ key: string; label: string; required: boolean }>;
}

/** 单个任务/单元的开工就绪检查结果 */
export interface TaskReadinessResult {
  status: 'ready' | 'warn' | 'blocked';
  missingItems: string[];
  checks: Array<{ key: string; label: string; passed: boolean; severity: 'block' | 'warn' }>;
}

/** 规划 Skill 的默认阶段模板项 */
export interface PlanningSkillPhase {
  key: string;
  name: string;
  weightPct: number;
  depType: 'FS' | 'SS';
  lagDays: number;
  note: string;
}

/** 规划方法 Skill 定义（内置存档 + 项目自定义覆盖） */
export interface PlanningSkillDef {
  id: string;
  name: string;
  description: string;
  method: PlanningMethod;
  engineeringCategories: EngineeringCategory[];
  triggerHint: string;
  systemPrompt: string;
  defaultPhases: PlanningSkillPhase[];
  riskChecklist: string[];
  defaultParams: Partial<PlanningMethodParams>;
  isBuiltin: boolean;
  /** 若为内置 Skill 且被项目覆盖修改，前端展示「已自定义 · 可恢复预设」 */
  isCustomized?: boolean;
  enabled: boolean;
}

/** 项目级施工规划配置（显性化全部方法参数、就绪检查与优先级权重） */
export interface ProjectPlanningConfig {
  engineeringCategory?: EngineeringCategory;
  defaultMethod?: PlanningMethod;
  defaultSkillId?: string;
  methodParams?: PlanningMethodParams;
  readinessRules?: ReadinessRuleConfig;
  difficultyFactors: DifficultyFactorDef[];
  defaultProcess: PlanProcessConfig;
}

/** 插件化天气适配器配置（默认关闭，零外部依赖） */
export interface WeatherPluginConfig {
  enabled: boolean;
  provider: 'open_meteo';
  latitude: number;
  longitude: number;
  cityLabel: string;
  rainThresholdMm: number;
  forecastDays: number;
}

/** 施工规划批次记录（rolling 滚动计划 / baseline 基准计划，支持三级 WBS 与基线版本） */
export interface PlanBatchRecord {
  id: string;
  projectId: string;
  sectionId: string;
  sectionCode?: string;
  sectionName?: string;
  name: string;
  planType: 'rolling' | 'baseline';
  planLevel?: PlanLevel;
  method?: PlanningMethod;
  skillId?: string;
  baselineVersion?: number;
  aiRationale?: string;
  status: 'active' | 'archived';
  params: Record<string, unknown>;
  unitCount: number;
  startDate: string;
  endDate: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 施工规划批次明细记录（支持 WBS 分组、依赖关系、CPM 关键路径与就绪状态） */
export interface PlanItemRecord {
  id: string;
  projectId: string;
  batchId: string;
  sectionId: string;
  workUnitId: string;
  workUnitCode: string;
  workUnitName: string;
  taskKey?: string;
  groupName?: string;
  predecessors?: PlanPredecessor[];
  isCritical?: boolean;
  totalFloatDays?: number;
  actualStartDate?: string;
  actualEndDate?: string;
  actualPct?: number;
  varianceDays?: number;
  readiness?: TaskReadinessResult;
  assignee?: string;
  difficultyScore: number;
  difficultyLevel: '高' | '中' | '低';
  seqOrder: number;
  plannedStartDate: string;
  plannedEndDate: string;
  plannedDays: number;
  remark: string;
}

/** 序时进度警戒线单日/节点数据 */
export interface ScheduleCurvePoint {
  date: string;
  plannedCount: number;
  actualCount: number;
  warningCount: number;
  plannedAmount: number;
  actualAmount: number;
  warningAmount: number;
}

/** 序时进度三轨对比数据包 */
export interface ScheduleCurvePayload {
  startDate: string;
  endDate: string;
  today: string;
  totalUnits: number;
  totalAmount: number;
  points: ScheduleCurvePoint[];
  sourceLabel: string;
}

/** 外部表格 / Webhook 同步目标业务 */
export type ExternalSyncTarget = 'unit_progress' | 'daily_report' | 'unit_issue';

/** 外部云表格 / Webhook 同步连接器记录（Token 加密存库、读取脱敏） */
export interface ExternalSyncConnectorRecord {
  id: string;
  projectId: string;
  sectionId: string | null;
  name: string;
  connectorType: 'wps_airscript' | 'http_json';
  webhookUrl: string;
  hasToken: boolean;
  tokenMasked: string;
  sheetName: string;
  headerMap: Record<string, string>;
  syncTarget: ExternalSyncTarget;
  enabled: boolean;
  lastSyncAt: string;
  lastStatus: string;
  lastSummary: string;
  createdAt: string;
  updatedAt: string;
}

/** 外部同步执行日志记录 */
export interface ExternalSyncLogRecord {
  id: string;
  projectId: string;
  connectorId: string;
  connectorName: string;
  ok: boolean;
  rowsRead: number;
  rowsApplied: number;
  summary: string;
  errorMsg: string;
  durationMs: number;
  createdAt: string;
}
