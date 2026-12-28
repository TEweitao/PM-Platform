/**
 * @module shared/planning-skills
 * @description 通用施工规划方法、工程大类字典、内置预设 Skill 出厂存档与 Zod 校验 Schema。
 * 遵循零行业硬编码红线：所有工序骨架均为国标通用工程分类，支持用户在项目配置中覆写、克隆及一键恢复出厂预设。
 */

import { z } from 'zod';
import type {
  EngineeringCategory,
  PlanningMethod,
  PlanningMethodParams,
  PlanningSkillDef,
  ReadinessRuleConfig,
} from './types.js';

/** 6 大通用工程类型预设字典 */
export const ENGINEERING_CATEGORIES: ReadonlyArray<{
  key: EngineeringCategory;
  label: string;
  desc: string;
  recommendedSkillId: string;
  recommendedMethod: PlanningMethod;
}> = [
  {
    key: 'building',
    label: '房屋建筑工程',
    desc: '基础、主体结构、二次结构、机电安装、装修及竣工验收全流程',
    recommendedSkillId: 'skill_cpm_building',
    recommendedMethod: 'cpm_wbs',
  },
  {
    key: 'municipal_linear',
    label: '市政管网与道路工程',
    desc: '线性分段作业，适合流水穿插（勘察迁改、沟槽路基、管网构筑物、恢复验收）',
    recommendedSkillId: 'skill_flow_municipal',
    recommendedMethod: 'flow_section',
  },
  {
    key: 'mep_smart',
    label: '机电安装与智能化工程',
    desc: '深化采购、管线桥架、设备安装、单点调试、系统联调与试运行',
    recommendedSkillId: 'skill_cpm_mep_smart',
    recommendedMethod: 'cpm_wbs',
  },
  {
    key: 'renovation',
    label: '维修改造与装饰装修',
    desc: '勘察保护、拆除清理、隐蔽水电、基层饰面、设备复位及验收',
    recommendedSkillId: 'skill_flow_renovation',
    recommendedMethod: 'flow_section',
  },
  {
    key: 'distributed_sites',
    label: '分布式多点位/多区段工程',
    desc: '离散多单元改造，支持多因子优先级排序、多班组并行批排与效率校准',
    recommendedSkillId: 'skill_parallel_distributed',
    recommendedMethod: 'parallel_batch',
  },
  {
    key: 'general',
    label: '通用综合工程',
    desc: '按本项目 BOQ 专业类别与作业单元自动推导 WBS 工序网络',
    recommendedSkillId: 'skill_general_auto',
    recommendedMethod: 'cpm_wbs',
  },
];

/** 4 类通用施工规划核心方法及显性化可调参数元数据 */
export const PLANNING_METHODS: ReadonlyArray<{
  key: PlanningMethod;
  label: string;
  badge: string;
  desc: string;
  paramsMeta: Array<{
    key: string;
    label: string;
    unit?: string;
    desc: string;
    type: 'number' | 'boolean' | 'select' | 'date';
    min?: number;
    max?: number;
    step?: number;
    options?: Array<{ value: string; label: string }>;
  }>;
}> = [
  {
    key: 'cpm_wbs',
    label: '关键路径法 (WBS 工序网络)',
    badge: '默认推荐',
    desc: '基于 FS/SS 前后置依赖网络进行正/反向推算，自动识别关键路径与总时差',
    paramsMeta: [
      { key: 'workingDaysPerWeek', label: '每周有效工作日', unit: '天', type: 'number', min: 5, max: 7, step: 1, desc: '用于折算自然日与有效施工周' },
      { key: 'defaultBufferDays', label: '工序默认缓冲期', unit: '天', type: 'number', min: 0, max: 30, step: 1, desc: '无特殊说明时的默认间隔缓冲' },
      { key: 'criticalFloatThresholdDays', label: '关键路径总时差阈值', unit: '天', type: 'number', min: 0, max: 15, step: 1, desc: '总时差 <= 该值标记为关键任务' },
      { key: 'defaultDependencyType', label: '默认依赖关系', type: 'select', desc: 'FS=完成后开始，SS=开始后并行跟进', options: [{ value: 'FS', label: 'FS（完成后开始）' }, { value: 'SS', label: 'SS（开始后搭接）' }] },
      { key: 'autoCascadeOnEdit', label: '编辑工期自动级联重算', type: 'boolean', desc: '修改单任务工期或依赖时自动顺延下游任务' },
    ],
  },
  {
    key: 'flow_section',
    label: '流水施工法 (分段节拍穿插)',
    badge: '线性/多层优选',
    desc: '将工程划分为施工段，按流水步距与搭接系数安排各专业穿插作业，压缩总工期',
    paramsMeta: [
      { key: 'flowStepDays', label: '默认流水步距', unit: '天', type: 'number', min: 1, max: 60, step: 1, desc: '相邻施工段错开启动的默认间隔天数' },
      { key: 'overlapRatio', label: '工序搭接系数', type: 'number', min: 0, max: 0.8, step: 0.05, desc: '0=严格串行，0.5=可搭接一半工期' },
      { key: 'parallelCrews', label: '并行流水队数量', unit: '队', type: 'number', min: 1, max: 20, step: 1, desc: '同时投入的专业施工队数量' },
      { key: 'sectionOrder', label: '施工段排序策略', type: 'select', desc: '决定各单元进入流水线的先后顺序', options: [{ value: 'code', label: '按编码顺序' }, { value: 'priority', label: '按难度优先级' }, { value: 'amount', label: '按造价降序' }] },
    ],
  },
  {
    key: 'parallel_batch',
    label: '多作业面并行批排法 (优先级产能)',
    badge: '离散单元优选',
    desc: '按多因子权重评估优先级，结合多班组并行产能、历史效率校准与可选天气缓冲批量排布',
    paramsMeta: [
      { key: 'crewCount', label: '并行施工班组数', unit: '组', type: 'number', min: 1, max: 50, step: 1, desc: '同时并发推进的作业班组数量' },
      { key: 'avgDaysPerUnit', label: '单单元基准工期', unit: '天', type: 'number', min: 1, max: 180, step: 1, desc: '标准难度作业单元的平均施工周期' },
      { key: 'efficiencyFactor', label: '施工效率系数', type: 'number', min: 0.3, max: 3.0, step: 0.05, desc: '>1 表示提效缩短，<1 表示偏保守延长' },
      { key: 'weatherDelayEnabled', label: '计入插件化天气降雨缓冲', type: 'boolean', desc: '启用天气插件后自动将强降雨日纳入缓冲' },
    ],
  },
  {
    key: 'milestone_pull',
    label: '里程碑倒排拉动法 (目标工期反推)',
    badge: '抢工保交付',
    desc: '以合同竣工日或指定里程碑为硬锚点倒排最晚开/完工日，自动定位工期缺口与赶工建议',
    paramsMeta: [
      { key: 'targetEndDate', label: '刚性目标完工日期', type: 'date', desc: '留空时自动取标段或项目计划竣工日期' },
      { key: 'reserveBufferDays', label: '竣工预留缓冲期', unit: '天', type: 'number', min: 0, max: 90, step: 1, desc: '预留用于联调整改与预验收的缓冲天数' },
      { key: 'maxCompressionPct', label: '单任务最大允许压缩率', unit: '%', type: 'number', min: 5, max: 50, step: 5, desc: '用于评估是否存在可行的赶工压缩空间' },
      { key: 'warnGapDays', label: '缺口红警阈值', unit: '天', type: 'number', min: 0, max: 60, step: 1, desc: '预计超期天数 > 该值时触发红色缺口预警' },
    ],
  },
];

/** 创建出厂默认的 4 类规划方法可调参数 */
export function createDefaultPlanningMethodParams(): PlanningMethodParams {
  return {
    cpm_wbs: {
      workingDaysPerWeek: 6,
      defaultBufferDays: 2,
      criticalFloatThresholdDays: 0,
      autoCascadeOnEdit: true,
      defaultDependencyType: 'FS',
    },
    flow_section: {
      flowStepDays: 7,
      overlapRatio: 0.35,
      parallelCrews: 2,
      sectionOrder: 'code',
    },
    parallel_batch: {
      crewCount: 2,
      avgDaysPerUnit: 12,
      efficiencyFactor: 1.0,
      weatherDelayEnabled: false,
    },
    milestone_pull: {
      targetEndDate: '',
      reserveBufferDays: 10,
      maxCompressionPct: 25,
      warnGapDays: 3,
    },
  };
}

/** 创建出厂默认的通用开工就绪检查规则 */
export function createDefaultReadinessRules(): ReadinessRuleConfig {
  return {
    checkPermits: true,
    permitSeverity: 'warn',
    checkDrawings: true,
    drawingSeverity: 'warn',
    checkCriticalIssues: true,
    issueSeverity: 'block',
    customChecks: [
      { key: 'site_handover', label: '施工场地移交与临水临电确认', required: false },
      { key: 'material_arrival', label: '主要材料/甲供设备进场报验', required: false },
    ],
  };
}

/**
 * 不可变出厂预设规划 Skill 存档（7 套纯通用模板，覆盖 4 种方法 × 6 大工程大类）
 * 用户可在项目后台克隆/覆写任意 Skill，并随时一键恢复为本存档版本。
 */
export const BUILTIN_PLANNING_SKILLS: readonly PlanningSkillDef[] = Object.freeze([
  {
    id: 'skill_cpm_building',
    name: '房屋建筑工程 · 关键路径法',
    description: '适用于房建总包、厂房及综合楼工程，按标准分部分项建立 FS/SS 工序网络与关键路径。',
    method: 'cpm_wbs',
    engineeringCategories: ['building'],
    triggerHint: '房建、主体结构、综合楼、厂房、土建总包',
    systemPrompt:
      '你是资深房屋建筑施工计划总工。请依据当前项目的合同工期、标段划分、清单专业构成与作业单元，采用关键路径法(CPM)输出结构化 WBS 工序网络：先基础与土方，再主体结构，二次结构与机电安装采用 SS 合理搭接，最后装饰装修、系统调试与竣工验收。严禁编造不存在的单元编码，必须给出工期测算依据与主要风险。',
    defaultPhases: [
      { key: 'prep', name: '图纸会审与临设准备', weightPct: 8, depType: 'FS', lagDays: 0, note: '场地移交、定位放线、临水临电' },
      { key: 'foundation', name: '基础与地下工程', weightPct: 18, depType: 'FS', lagDays: 0, note: '基坑支护、桩基、基础结构及回填' },
      { key: 'structure', name: '主体结构施工', weightPct: 28, depType: 'FS', lagDays: 0, note: '分层分段推进，含结构验收' },
      { key: 'mep', name: '机电安装与管线预埋', weightPct: 20, depType: 'SS', lagDays: 10, note: '与主体二次结构穿插搭接' },
      { key: 'finish', name: '装饰装修与室外工程', weightPct: 16, depType: 'SS', lagDays: 7, note: '抹灰、饰面、幕墙与总平恢复' },
      { key: 'closeout', name: '系统联调与竣工验收', weightPct: 10, depType: 'FS', lagDays: 0, note: '单机试运行、联合验收与档案归档' },
    ],
    riskChecklist: ['深基坑支护与降水方案专家论证', '主体结构混凝土养护周期不可压缩', '机电与装修界面穿插交叉成品保护'],
    defaultParams: {
      cpm_wbs: { workingDaysPerWeek: 6, defaultBufferDays: 2, criticalFloatThresholdDays: 0, autoCascadeOnEdit: true, defaultDependencyType: 'FS' },
    },
    isBuiltin: true,
    enabled: true,
  },
  {
    id: 'skill_flow_municipal',
    name: '市政管网与道路工程 · 流水施工法',
    description: '适用于综合管网、园区道路与线性工程，按作业区段划分施工段并等步距流水穿插。',
    method: 'flow_section',
    engineeringCategories: ['municipal_linear'],
    triggerHint: '管网、道路、排水、综合管沟、室外总平、线性工程',
    systemPrompt:
      '你是资深市政工程施工组织专家。请结合项目清单专业占比与各作业区段，采用流水施工法按区段/标段组织流水穿插：勘察放线与管线迁改前置，沟槽开挖支护、管网构筑物施工、试验回填及面层恢复之间按合理步距搭接，重点提示审批许可、管线迁改与降雨缓冲风险。',
    defaultPhases: [
      { key: 'survey', name: '勘察放线与障碍迁改', weightPct: 12, depType: 'FS', lagDays: 0, note: '地下物探、迁改协调及施工准入核验' },
      { key: 'excavation', name: '沟槽开挖与支护降排水', weightPct: 22, depType: 'FS', lagDays: 0, note: '分段开挖减少作业面暴露时间' },
      { key: 'pipeline', name: '管网铺设与构筑物砌筑', weightPct: 28, depType: 'SS', lagDays: 4, note: '与支护工序流水搭接' },
      { key: 'testing', name: '功能性试验与分层回填', weightPct: 14, depType: 'FS', lagDays: 0, note: '闭水/通球/压实度检测合格后回填' },
      { key: 'restore', name: '路面基层恢复与面层摊铺', weightPct: 16, depType: 'SS', lagDays: 3, note: '分段恢复保障周边通行' },
      { key: 'accept', name: '分段验收与结算资料归档', weightPct: 8, depType: 'FS', lagDays: 0, note: '竣工测量、影像及一图一档核验' },
    ],
    riskChecklist: ['地下未知管线冲突与迁改审批周期', '雨季沟槽积水与边坡稳定风险', '临时导行与恢复验收标准衔接'],
    defaultParams: {
      flow_section: { flowStepDays: 6, overlapRatio: 0.35, parallelCrews: 2, sectionOrder: 'code' },
    },
    isBuiltin: true,
    enabled: true,
  },
  {
    id: 'skill_cpm_mep_smart',
    name: '机电安装与智能化工程 · 关键路径法',
    description: '适用于机电成套、弱电智能化、配电与自动化改造，突出设备长周期采购与联调收口。',
    method: 'cpm_wbs',
    engineeringCategories: ['mep_smart'],
    triggerHint: '机电、智能化、配电、弱电、信息化、自动化、弱电接入',
    systemPrompt:
      '你是机电与智能化工程项目经理。请优先识别甲供或长周期核心设备采购与到货报验前置链路，合理编排桥架套管敷设、缆线敷设、柜体/终端安装、单点测试、系统联调及试运行验收，确保关键调试窗口不受前置土建或到货延误挤压。',
    defaultPhases: [
      { key: 'design_proc', name: '深化设计与设备采购报验', weightPct: 18, depType: 'FS', lagDays: 0, note: '接口确认、出厂检验及进场报验' },
      { key: 'conduit', name: '桥架保护套管与线缆敷设', weightPct: 24, depType: 'SS', lagDays: 7, note: '具备工作面即启动管线敷设' },
      { key: 'install', name: '主机设备与终端安装', weightPct: 26, depType: 'SS', lagDays: 5, note: '基础验收后同步开展挂装接线' },
      { key: 'unit_test', name: '单点通电与功能检测', weightPct: 14, depType: 'FS', lagDays: 0, note: '绝缘电阻、点表核对与单机调试' },
      { key: 'integration', name: '系统联调与平台接入测试', weightPct: 12, depType: 'FS', lagDays: 0, note: '全链路联调与可靠性试运行' },
      { key: 'handover', name: '培训交付与竣工验收', weightPct: 6, depType: 'FS', lagDays: 0, note: '运维手册移交及竣工验收签认' },
    ],
    riskChecklist: ['核心设备供货周期波动与复检延迟', '跨标段土建基础移交条件不满足', '联调窗口期网络/供电条件保障'],
    defaultParams: {
      cpm_wbs: { workingDaysPerWeek: 6, defaultBufferDays: 2, criticalFloatThresholdDays: 0, autoCascadeOnEdit: true, defaultDependencyType: 'FS' },
    },
    isBuiltin: true,
    enabled: true,
  },
  {
    id: 'skill_flow_renovation',
    name: '维修改造与装饰装修 · 流水施工法',
    description: '适用于存量建筑改造、局部翻新与精装修，突出场地保护、隐蔽验收与快速穿插。',
    method: 'flow_section',
    engineeringCategories: ['renovation'],
    triggerHint: '改造、装修、翻新、维修、整治',
    systemPrompt:
      '你是维修改造与装饰装修规划师。请按照先勘察保护、再拆除清理、隐蔽水电验收后进入基层饰面与设备复位的顺序，结合项目分区安排流水穿插，提醒噪声时段限制与成品保护风险。',
    defaultPhases: [
      { key: 'protect', name: '现状勘察与成品保护', weightPct: 10, depType: 'FS', lagDays: 0, note: '既有设施排查与隔离围护' },
      { key: 'demo', name: '拆除清理与渣土清运', weightPct: 15, depType: 'FS', lagDays: 0, note: '注意结构安全与静音作业窗口' },
      { key: 'hidden', name: '隐蔽工程与水电改造', weightPct: 25, depType: 'FS', lagDays: 0, note: '隐蔽验收签认后方可封板' },
      { key: 'surface', name: '基层处理与饰面施工', weightPct: 28, depType: 'SS', lagDays: 4, note: '多分区流水推进' },
      { key: 'fixture', name: '器具设备安装与保洁', weightPct: 14, depType: 'SS', lagDays: 3, note: '灯具、终端与五金精调' },
      { key: 'final', name: '联合验收与整改消项', weightPct: 8, depType: 'FS', lagDays: 0, note: '环保检测、观感验收及移交' },
    ],
    riskChecklist: ['既有隐蔽现状与原图纸不一致导致变更', '在用区域错峰施工导致有效工时不足', '饰面交叉作业成品污染返工'],
    defaultParams: {
      flow_section: { flowStepDays: 5, overlapRatio: 0.3, parallelCrews: 2, sectionOrder: 'code' },
    },
    isBuiltin: true,
    enabled: true,
  },
  {
    id: 'skill_parallel_distributed',
    name: '分布式多点位/多区段 · 并行批排法',
    description: '适用于大量相对独立的区段、站点或分散改造单元，按多因子优先级与并行班组产能批量排布。',
    method: 'parallel_batch',
    engineeringCategories: ['distributed_sites'],
    triggerHint: '多点位、分布式、批量改造、站点、分散区段',
    systemPrompt:
      '你是多作业面并发统筹专家。针对本项目相对独立的作业单元，请基于多因子优先级权重（造价规模、图纸完备度、风险等级）安排分批进场，依据并行班组产能与效率系数排布起止日期，优先启动高就绪度单元并预留天气与协调缓冲。',
    defaultPhases: [
      { key: 'batch_prep', name: '勘察准入与分批排序', weightPct: 15, depType: 'FS', lagDays: 0, note: '核查许可/图纸/卡点就绪度' },
      { key: 'batch_exec', name: '多班组并行现场实施', weightPct: 60, depType: 'FS', lagDays: 0, note: '按班组槽位均衡负载' },
      { key: 'batch_test', name: '分批验收与调试消项', weightPct: 15, depType: 'SS', lagDays: 5, note: '完工一批验收一批' },
      { key: 'batch_settle', name: '批量归档与计量结算', weightPct: 10, depType: 'SS', lagDays: 3, note: '同步补全一图一档交付档案' },
    ],
    riskChecklist: ['前置审批/场地移交不全导致班组窝工', '多点分散管理质量巡检覆盖不足', '材料集中配送与现场转运冲突'],
    defaultParams: {
      parallel_batch: { crewCount: 2, avgDaysPerUnit: 12, efficiencyFactor: 1.0, weatherDelayEnabled: false },
    },
    isBuiltin: true,
    enabled: true,
  },
  {
    id: 'skill_pull_milestone',
    name: '工期刚性/抢工保交付 · 里程碑倒排法',
    description: '以合同竣工日期或硬性节点为锚点倒排最晚开/完工日期，量化识别工期缺口并给出赶工策略。',
    method: 'milestone_pull',
    engineeringCategories: ['general', 'building', 'municipal_linear', 'mep_smart'],
    triggerHint: '倒排、抢工、保交付、赶工、刚性工期、里程碑锚定',
    systemPrompt:
      '你是重大工程节点保交付控制经理。请以目标竣工日期为硬约束扣除预留验收缓冲期，反向推导各关键工序与作业单元的最晚完成时间；若出现工期缺口，请明确量化超期天数，并给出优先增加作业面、SS 搭接或资源倾斜的具体压缩建议。',
    defaultPhases: [
      { key: 'm1_lock', name: '关键前置清零与资源锁定', weightPct: 12, depType: 'FS', lagDays: 0, note: '优先解除阻滞卡点与物资锁定' },
      { key: 'm2_core', name: '关键路径集中攻坚阶段', weightPct: 48, depType: 'FS', lagDays: 0, note: '双班/多班组并行推进关键任务' },
      { key: 'm3_link', name: '交叉收口与系统联调', weightPct: 25, depType: 'SS', lagDays: 5, note: '提前插入预调试与预检' },
      { key: 'm4_buffer', name: '整改缓冲与节点验收交付', weightPct: 15, depType: 'FS', lagDays: 0, note: '保留竣工预留缓冲期' },
    ],
    riskChecklist: ['过度压缩导致质量安全隐患与返工', '加班赶工引发人工与措施费用上升', '外部联合验收预约周期不可控'],
    defaultParams: {
      milestone_pull: { targetEndDate: '', reserveBufferDays: 10, maxCompressionPct: 25, warnGapDays: 3 },
    },
    isBuiltin: true,
    enabled: true,
  },
  {
    id: 'skill_general_auto',
    name: '通用综合工程 · 清单专业自动推导',
    description: '适用于混合型或非标准工程，直接读取本项目 BOQ 专业分类与作业单元自动构建 WBS。',
    method: 'cpm_wbs',
    engineeringCategories: ['general'],
    triggerHint: '通用、综合、混合工程、自动推导',
    systemPrompt:
      '你是通用工程总承包计划专家。请直接根据本项目工程量清单（BOQ）中的专业分部占比和作业单元清单，合理拆解施工准备、各专业实施、调试收口与验收归档任务链，明确前置依赖与主要工期控制点。',
    defaultPhases: [
      { key: 'g_prep', name: '前期准备与开工核验', weightPct: 12, depType: 'FS', lagDays: 0, note: '合同交底、图纸确认与就绪核验' },
      { key: 'g_main', name: '主体专业施工实施', weightPct: 60, depType: 'FS', lagDays: 0, note: '按 BOQ 专业类别与标段推进' },
      { key: 'g_test', name: '综合测试与收尾消项', weightPct: 18, depType: 'SS', lagDays: 5, note: '穿插检查与问题闭环' },
      { key: 'g_close', name: '竣工验收与结算归档', weightPct: 10, depType: 'FS', lagDays: 0, note: '文档签章与电子档案移交' },
    ],
    riskChecklist: ['跨专业接口界面责任不清', '清单工程量变更影响关键工期', '前期准入条件缺失造成待工'],
    defaultParams: {
      cpm_wbs: { workingDaysPerWeek: 6, defaultBufferDays: 2, criticalFloatThresholdDays: 0, autoCascadeOnEdit: true, defaultDependencyType: 'FS' },
    },
    isBuiltin: true,
    enabled: true,
  },
]);

/** 根据 skillId 获取不可变出厂预设 Skill 深拷贝 */
export function getBuiltinSkillPreset(skillId: string): PlanningSkillDef | null {
  const found = BUILTIN_PLANNING_SKILLS.find((s) => s.id === skillId);
  return found ? structuredClone(found) : null;
}

/** 根据项目类型文本与 BOQ 专业分布自动推荐最匹配的工程大类与 Skill */
export function recommendEngineeringSkill(projectType: string, boqCategories: string[]): {
  category: EngineeringCategory;
  skillId: string;
  method: PlanningMethod;
  reason: string;
} {
  const text = `${projectType} ${boqCategories.join(' ')}`.toLowerCase();
  if (/房建|建筑|主体|住宅|厂房|办公楼|钢结构|装修/.test(text) && !/改造|翻新|维修/.test(text)) {
    return { category: 'building', skillId: 'skill_cpm_building', method: 'cpm_wbs', reason: '识别为房屋建筑类工程，推荐关键路径法' };
  }
  if (/改造|翻新|维修|装修|装饰|整治/.test(text)) {
    return { category: 'renovation', skillId: 'skill_flow_renovation', method: 'flow_section', reason: '识别为维修改造/装饰类工程，推荐流水施工法' };
  }
  if (/管网|道路|市政|排水|给水|管沟|路面|土建管网/.test(text)) {
    return { category: 'municipal_linear', skillId: 'skill_flow_municipal', method: 'flow_section', reason: '识别为市政管网与道路类线性工程，推荐流水施工法' };
  }
  if (/机电|智能化|弱电|强电|配电|照明|监控|信息化|自动化/.test(text)) {
    return { category: 'mep_smart', skillId: 'skill_cpm_mep_smart', method: 'cpm_wbs', reason: '识别为机电安装与智能化类工程，推荐关键路径法' };
  }
  if (/多点位|分布式|站点|批排|分散/.test(text)) {
    return { category: 'distributed_sites', skillId: 'skill_parallel_distributed', method: 'parallel_batch', reason: '识别为分布式多点位工程，推荐并行批排法' };
  }
  return { category: 'general', skillId: 'skill_general_auto', method: 'cpm_wbs', reason: '通用综合工程，按清单专业与单元自动推导' };
}

/** 规划任务前置依赖 Zod 校验器 */
export const PlanPredecessorSchema = z.object({
  key: z.string().min(1).max(64),
  type: z.enum(['FS', 'SS']).default('FS'),
  lagDays: z.number().int().min(-30).max(180).default(0),
});

/** 规划草案单条任务 Zod 校验器 */
export const PlanningDraftTaskSchema = z.object({
  taskKey: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  groupName: z.string().max(64).default('通用分部'),
  workUnitCode: z.string().max(64).optional(),
  durationDays: z.number().int().min(1).max(365),
  predecessors: z.array(PlanPredecessorSchema).max(10).default([]),
  assignee: z.string().max(60).optional(),
  remark: z.string().max(240).optional(),
  difficultyScore: z.number().min(0).max(100).optional(),
});

/** AI 规划师输出的结构化施工规划草案 Zod 强校验器 */
export const PlanningDraftSchema = z.object({
  name: z.string().min(1).max(100),
  sectionId: z.string().optional(),
  planLevel: z.enum(['master', 'phase', 'rolling']).default('phase'),
  method: z.enum(['cpm_wbs', 'flow_section', 'parallel_batch', 'milestone_pull']),
  skillId: z.string().min(1).max(64),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  targetEndDate: z.string().optional(),
  rationale: z.string().max(1000).default(''),
  risks: z.array(z.string().max(200)).max(12).default([]),
  tasks: z.array(PlanningDraftTaskSchema).min(1).max(200),
});

export type PlanningDraftSpec = z.infer<typeof PlanningDraftSchema>;
