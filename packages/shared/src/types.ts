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
}

/** 项目角色编码 */
export type ProjectRoleCode =
  | 'owner_admin'
  | 'owner_staff'
  | 'supervisor'
  | 'contractor_pm'
  | 'contractor_doc';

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

/** 看板预设组件类型（8 类） */
export type DashboardWidgetType =
  | 'kpi_card'
  | 'progress_bar'
  | 'bar_chart'
  | 'pie_donut'
  | 'trend_line'
  | 'gantt_timeline'
  | 'alert_feed'
  | 'summary_table';

/** 看板内单个组件配置 */
export interface DashboardWidgetConfig {
  /** 组件实例唯一 ID */
  id: string;
  /** 组件类型 */
  type: DashboardWidgetType;
  /** 卡片标题 */
  title: string;
  /** 副标题或说明 */
  subtitle?: string;
  /** 12 列栅格跨度（3/4/6/8/12） */
  colSpan: 3 | 4 | 6 | 8 | 12;
  /** 组件目标指标键名 */
  metricKey: string;
  /** 分组维度（如 section / category / stage / month / custom:<key>） */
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
