/**
 * @module server/modules/agent-docs
 * @description 外部 Agent API 六大能力域唯一端点注册表（SSOT）、schemaHash 指纹、manifest 生成与动态权限裁剪接入文档引擎。
 * 后端 /manifest、/docs、后台 /agent-docs/preview 及双向路由防漂移单测均必须从此单一注册表派生。
 */

import crypto from 'node:crypto';
import type { ApiKeyRecord, ProjectSettings } from '@pmp/shared';
import { AGENT_API_MAJOR, PLATFORM_VERSION, RECENT_CHANGES, RELEASE_DATE } from '../core/version.js';

export type AgentDomainId = 'meta' | 'analytics' | 'insights' | 'execution' | 'assets' | 'jobs';
export type AgentEndpointTier = 'core' | 'legacy';
export type AgentAccessLevel = 'ro' | 'rw';

export interface AgentDomainMeta {
  id: AgentDomainId;
  label: string;
  readonlyLabel?: string;
  description: string;
}

export const AGENT_DOMAINS: AgentDomainMeta[] = [
  { id: 'meta', label: '自描述与元数据', description: '版本探测、动态接入文档、项目上下文与使用手册检索' },
  { id: 'analytics', label: '统一分析与导出', description: '清单字典、作业单元宽表交叉筛选、通用台账分析与 CSV/JSON 导出' },
  { id: 'insights', label: '态势洞察与每日简报', description: '项目总览、聚合预警体检、每日简报汇总与速报提交' },
  {
    id: 'execution',
    label: '工程执行与台账写面',
    readonlyLabel: '工程执行与台账查询',
    description: '增量同步 CDC、施工计划、进度影像、登记台账、结算核验与工程变更',
  },
  { id: 'assets', label: '数字资产与档案', description: '一图一档电子交付档案、受控附件读写、模板水合与防伪码核验' },
  { id: 'jobs', label: '受控作业与消息通知', description: '作业清单与白名单触发器、全项目外部通知广播' },
];

export interface AgentEndpointMeta {
  id: string;
  domain: AgentDomainId;
  tier: AgentEndpointTier;
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  access: AgentAccessLevel;
  readonlyPostAllowed?: boolean;
  allScopeOnly?: boolean;
  sinceVersion: string;
  deprecated?: boolean;
  preferredReplacement?: string;
  sunset?: string | null;
  summary: string;
  keyParams?: string[];
}

/**
 * 外部 Agent API 全量端点注册表（SSOT，与 agent-api.ts 静态注册路由 100% 一一对应）
 */
export const AGENT_ENDPOINT_REGISTRY: AgentEndpointMeta[] = [
  // ---- Domain 1: meta (4 Core) ----
  {
    id: 'meta.manifest',
    domain: 'meta',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/manifest',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '获取当前密钥可见的能力清单、版本基线与 schemaHash',
  },
  {
    id: 'meta.docs',
    domain: 'meta',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/docs',
    access: 'ro',
    sinceVersion: '0.7.0',
    summary: '获取按当前密钥权限动态裁剪的接入文档',
    keyParams: ['format=markdown|json'],
  },
  {
    id: 'meta.context',
    domain: 'meta',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/meta/context',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '聚合项目配置、授权标段、图纸摘要与天气顺延预报',
    keyParams: ['sections=config,sections,drawings,weather'],
  },
  {
    id: 'meta.manual',
    domain: 'meta',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/meta/manual',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '检索平台使用手册与业务口径（感知权限范围）',
    keyParams: ['mode=toc|chapter|search', 'q', 'chapterId'],
  },

  // ---- Domain 2: analytics (6 Core + 4 Legacy) ----
  {
    id: 'analytics.boqCatalog',
    domain: 'analytics',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/analytics/boq-catalog',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '工程量清单字典检索（默认按名称匹配，支持标段覆盖与用量统计）',
    keyParams: ['keyword', 'category', 'sectionCode', 'onlyUsed', 'includeBySection', 'includeSpec', 'limit'],
  },
  {
    id: 'analytics.unitsGet',
    domain: 'analytics',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/analytics/units',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '作业单元 × 清单 × 进度 × 计划 × 图纸宽表交叉筛选与分组（GET）',
    keyParams: ['sectionCodes', 'stages', 'stageGroup', 'completedOnly', 'uncompletedOnly', 'includeAny', 'includeAll', 'exclude', 'only', 'onlyMode', 'hasIssue', 'issueKeyword', 'withDrawings', 'fieldFilters', 'groupBy', 'includeRows', 'limit', 'offset'],
  },
  {
    id: 'analytics.unitsPost',
    domain: 'analytics',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/analytics/units',
    access: 'ro',
    readonlyPostAllowed: true,
    sinceVersion: '0.7.0',
    summary: '作业单元 × 清单宽表交叉筛选、集合判定与共现诊断（只读 POST 白名单）',
    keyParams: ['sectionCodes', 'stages', 'stageGroup', 'completedOnly', 'uncompletedOnly', 'includeAny', 'includeAll', 'exclude', 'only', 'onlyMode', 'fieldFilters', 'groupBy', 'includeRows'],
  },
  {
    id: 'analytics.ledgerGet',
    domain: 'analytics',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/analytics/ledger',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '11 类登记台账与里程碑通用筛选、日期区间、分组与求和（GET）',
    keyParams: ['resource', 'sectionCodes', 'status', 'dateFrom', 'dateTo', 'keyword', 'fieldFilters', 'groupBy', 'sumFields'],
  },
  {
    id: 'analytics.ledgerPost',
    domain: 'analytics',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/analytics/ledger',
    access: 'ro',
    readonlyPostAllowed: true,
    sinceVersion: '0.8.0',
    summary: '11 类登记台账与里程碑通用筛选与分组聚合（只读 POST 白名单）',
    keyParams: ['resource', 'sectionCodes', 'status', 'dateFrom', 'dateTo', 'keyword', 'fieldFilters', 'groupBy', 'sumFields'],
  },
  {
    id: 'analytics.export',
    domain: 'analytics',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/analytics/export',
    access: 'ro',
    readonlyPostAllowed: true,
    sinceVersion: '0.8.0',
    summary: '导出作业单元 / 台账 / 自定义二维表为 UTF-8 BOM CSV 或规范 JSON（只读 POST 白名单）',
    keyParams: ['target=units|ledger|custom', 'format=csv|json', 'filename', 'title', 'params', 'columns', 'rows'],
  },
  {
    id: 'legacy.boq',
    domain: 'analytics',
    tier: 'legacy',
    method: 'GET',
    path: '/api/agent/v1/boq',
    access: 'ro',
    sinceVersion: '0.4.0',
    deprecated: true,
    preferredReplacement: '/api/agent/v1/analytics/boq-catalog',
    summary: '查询工程量清单字典（兼容旧路径）',
  },
  {
    id: 'legacy.exportUnitsCsv',
    domain: 'analytics',
    tier: 'legacy',
    method: 'POST',
    path: '/api/agent/v1/export/units.csv',
    access: 'ro',
    readonlyPostAllowed: true,
    sinceVersion: '0.7.0',
    deprecated: true,
    preferredReplacement: '/api/agent/v1/analytics/export',
    summary: '按分析条件导出作业单元 CSV（兼容旧路径，只读 POST 白名单）',
  },
  {
    id: 'legacy.planningDifficulty',
    domain: 'analytics',
    tier: 'legacy',
    method: 'GET',
    path: '/api/agent/v1/planning/difficulty',
    access: 'ro',
    sinceVersion: '0.8.0',
    deprecated: true,
    preferredReplacement: '/api/agent/v1/analytics/units',
    summary: '多因子施工难度评分排序（兼容层）',
  },
  {
    id: 'legacy.planningClassify',
    domain: 'analytics',
    tier: 'legacy',
    method: 'GET',
    path: '/api/agent/v1/planning/classify',
    access: 'ro',
    sinceVersion: '0.8.0',
    deprecated: true,
    preferredReplacement: '/api/agent/v1/analytics/units',
    summary: '按标准或自定义维度分类汇总统计（兼容层）',
    keyParams: ['field', 'sectionCode'],
  },

  // ---- Domain 3: insights (4 Core + 1 Legacy) ----
  {
    id: 'insights.overview',
    domain: 'insights',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/overview',
    access: 'ro',
    sinceVersion: '0.4.0',
    summary: '项目与标段综合总览（单元数、完工率、预警汇总与产值统计）',
  },
  {
    id: 'insights.alerts',
    domain: 'insights',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/insights/alerts',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '聚合到期预警 reminders、100 分制体检 health（全标段）与工程量异常评估 qty_change',
    keyParams: ['types=reminders,health,qty_change', 'sectionCode', 'includeItems'],
  },
  {
    id: 'insights.brief',
    domain: 'insights',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/insights/brief',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '每日工程简报汇总、标段填报进度与未闭环卡点（已清洗占位问题）',
    keyParams: ['date', 'sectionCode', 'include=summary,submissions,issues'],
  },
  {
    id: 'insights.briefSubmit',
    domain: 'insights',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/insights/brief/submit',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '按授权标段提交施工日报速报（禁止全局天气覆写，传 weatherOnly 返回 403）',
    keyParams: ['sectionCode', 'reportDate', 'progressSummary', 'nextPlan', 'issueNote'],
  },
  {
    id: 'legacy.healthAudit',
    domain: 'insights',
    tier: 'legacy',
    method: 'GET',
    path: '/api/agent/v1/health/audit',
    access: 'ro',
    allScopeOnly: true,
    sinceVersion: '0.4.0',
    deprecated: true,
    preferredReplacement: '/api/agent/v1/insights/alerts?types=health',
    summary: '全项目跨表数据健康体检（仅全标段密钥）',
  },

  // ---- Domain 4: execution (28 Core + 3 Legacy) ----
  {
    id: 'execution.syncChanges',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/sync/changes',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '双源 CDC 增量变更同步（audit_logs 主源 + table_snapshot 兜底去重）',
    keyParams: ['sinceUpdatedAt', 'limit'],
  },
  {
    id: 'execution.planItemsList',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/plan/items',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '施工计划明细查询（支持批次状态、标段、单元编码筛选）',
    keyParams: ['batchId', 'status', 'sectionCode', 'unitCode'],
  },
  {
    id: 'execution.planItemGet',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/plan/items/:id',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '获取单条施工计划明细',
  },
  {
    id: 'execution.unitMediaList',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/progress/units/:code/media',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '查询指定作业单元施工影像附件列表',
  },
  {
    id: 'execution.ledgerList',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/ledgers/:resourceType',
    access: 'ro',
    sinceVersion: '0.4.0',
    summary: '登记中心台账列表（11 类白名单）',
  },
  {
    id: 'execution.ledgerGet',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/ledgers/:resourceType/:id',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '登记中心单条台账详情',
  },
  {
    id: 'execution.settlementSummary',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/settlement/summary',
    access: 'ro',
    sinceVersion: '0.4.0',
    summary: '月度结算台账与预付款周转汇总',
    keyParams: ['includePrepay'],
  },
  {
    id: 'execution.settlementEstimate',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/settlement/estimate',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '符合结算阶段规则的未结算产值预估（含缺失验收日标记）',
    keyParams: ['sectionCode'],
  },
  {
    id: 'execution.settlementMonthGet',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/settlement/months/:id',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '单期月度结算单及明细清单',
  },
  {
    id: 'execution.changesList',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/changes',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '工程变更单列表检索',
  },
  {
    id: 'execution.changesSummary',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/changes/summary',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '工程变更台账分标段与总体汇总',
  },
  {
    id: 'execution.changesGet',
    domain: 'execution',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/changes/:id',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '单条工程变更单详情',
  },
  {
    id: 'execution.progressUnitsUpdate',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/progress/units/update',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '批量推进作业单元施工阶段、日期与问题记录（默认禁回退，显式 allowRollback=true 可回退；支持 issue/clearIssue）',
    keyParams: ['items[]', 'targetStage', 'stageDate', 'remark', 'allowRollback', 'issue', 'clearIssue'],
  },
  {
    id: 'execution.progressUnitPatch',
    domain: 'execution',
    tier: 'core',
    method: 'PATCH',
    path: '/api/agent/v1/progress/units/:code',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '单个作业单元进度与问题增量更新（默认禁回退，显式 allowRollback=true 可回退）',
    keyParams: ['targetStage', 'stageDate', 'remark', 'allowRollback', 'issue', 'clearIssue'],
  },
  {
    id: 'execution.progressQtyReport',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/progress/qty/report',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '填报分标段清单工程量完成数并同步里程碑',
  },
  {
    id: 'execution.unitMediaAdd',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/progress/units/:code/media',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '登记或追加作业单元施工影像附件',
  },
  {
    id: 'execution.unitMediaDelete',
    domain: 'execution',
    tier: 'core',
    method: 'DELETE',
    path: '/api/agent/v1/progress/units/:code/media/:mediaId',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '删除单张受控施工影像附件',
  },
  {
    id: 'execution.planItemCreate',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/plan/items',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '新增单条施工计划排程记录',
  },
  {
    id: 'execution.planItemsBatch',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/plan/items/batch',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '批量录入施工计划排程记录',
  },
  {
    id: 'execution.planItemPatch',
    domain: 'execution',
    tier: 'core',
    method: 'PATCH',
    path: '/api/agent/v1/plan/items/:id',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '增量修改单条施工计划排程记录',
  },
  {
    id: 'execution.ledgerCreate',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/ledgers/:resourceType',
    access: 'rw',
    sinceVersion: '0.4.0',
    summary: '登记中心新增单条台账记录（11 类白名单）',
  },
  {
    id: 'execution.ledgerBatch',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/ledgers/:resourceType/batch',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '登记中心批量新增台账记录',
  },
  {
    id: 'execution.ledgerPatch',
    domain: 'execution',
    tier: 'core',
    method: 'PATCH',
    path: '/api/agent/v1/ledgers/:resourceType/:id',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '登记中心增量更新单条台账记录',
  },
  {
    id: 'execution.ledgerPut',
    domain: 'execution',
    tier: 'core',
    method: 'PUT',
    path: '/api/agent/v1/ledgers/:resourceType/:id',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '登记中心更新单条台账记录（PUT 兼容）',
  },
  {
    id: 'execution.settlementVerify',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/settlement/verify',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '报审清单单价与合价自动比对核验（不直接入账）',
  },
  {
    id: 'execution.changesAssess',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/changes/assess',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '工程变更造价前置测算与单价校核',
  },
  {
    id: 'execution.changesCommit',
    domain: 'execution',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/changes/commit',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '正式提交工程变更申报记录',
  },
  {
    id: 'execution.changesAudit',
    domain: 'execution',
    tier: 'core',
    method: 'PATCH',
    path: '/api/agent/v1/changes/:id/audit',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '工程变更审批流转（已批准 / 已驳回）',
  },
  {
    id: 'legacy.unitsList',
    domain: 'execution',
    tier: 'legacy',
    method: 'GET',
    path: '/api/agent/v1/units',
    access: 'ro',
    sinceVersion: '0.4.0',
    deprecated: true,
    preferredReplacement: '/api/agent/v1/analytics/units',
    summary: '作业单元复合游标分页列表（严格 ASCII 码点排序，兼容旧路径）',
    keyParams: ['limit', 'cursor', 'stage', 'sectionCode', 'updatedSince'],
  },
  {
    id: 'legacy.unitsProgress',
    domain: 'execution',
    tier: 'legacy',
    method: 'POST',
    path: '/api/agent/v1/units/progress',
    access: 'rw',
    sinceVersion: '0.4.0',
    deprecated: true,
    preferredReplacement: '/api/agent/v1/progress/units/update',
    summary: '推进单个作业单元阶段（兼容旧路径）',
  },
  {
    id: 'legacy.milestones',
    domain: 'execution',
    tier: 'legacy',
    method: 'GET',
    path: '/api/agent/v1/milestones',
    access: 'ro',
    sinceVersion: '0.4.0',
    deprecated: true,
    preferredReplacement: '/api/agent/v1/analytics/ledger?resource=milestones',
    summary: '查询里程碑节点达成情况（兼容旧路径）',
  },

  // ---- Domain 5: assets (6 Core) ----
  {
    id: 'assets.unitDossier',
    domain: 'assets',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/export/unit-dossier/:code',
    access: 'ro',
    sinceVersion: '0.4.0',
    summary: '单作业单元一图一档电子交付档案（仅取最新生效计划与已清洗问题）',
  },
  {
    id: 'assets.upload',
    domain: 'assets',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/assets/upload',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '受控上传图片/PDF/Office 附件（<=4MB，白名单校验），返回 file_token',
  },
  {
    id: 'assets.templatesList',
    domain: 'assets',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/assets/templates',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '查询文档模板列表与可选变量目录（不含电子印章）',
    keyParams: ['category', 'status', 'keyword', 'includeCatalog'],
  },
  {
    id: 'assets.templatesResolve',
    domain: 'assets',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/assets/templates/resolve',
    access: 'ro',
    readonlyPostAllowed: true,
    sinceVersion: '0.8.0',
    summary: '纯计算水合填充文档模板业务字段（不落库、不盖章，只读 POST 白名单）',
    keyParams: ['templateId', 'sectionCode', 'unitCode', 'recordId'],
  },
  {
    id: 'assets.verifyCode',
    domain: 'assets',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/assets/verify/:code',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '公文签发防伪核验码真伪校验（VER-*）',
  },
  {
    id: 'assets.download',
    domain: 'assets',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/assets/:token',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '按附件 token 鉴权代理读取本项目授权附件二进制内容',
  },

  // ---- Domain 6: jobs (3 Core) ----
  {
    id: 'jobs.list',
    domain: 'jobs',
    tier: 'core',
    method: 'GET',
    path: '/api/agent/v1/jobs',
    access: 'ro',
    sinceVersion: '0.8.0',
    summary: '查询可见作业类型、定时任务清单与可选执行日志',
    keyParams: ['includeLogs', 'taskId', 'limit'],
  },
  {
    id: 'jobs.run',
    domain: 'jobs',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/jobs/run',
    access: 'rw',
    sinceVersion: '0.8.0',
    summary: '受控作业触发器（白名单：milestones.sync / qty_change.audit / external_sync.run / plan.batch.activate / scheduled_task）',
  },
  {
    id: 'jobs.notifyBroadcast',
    domain: 'jobs',
    tier: 'core',
    method: 'POST',
    path: '/api/agent/v1/notifications/broadcast',
    access: 'rw',
    allScopeOnly: true,
    sinceVersion: '0.4.0',
    summary: '向项目群发送外部通知广播（仅全标段读写密钥）',
  },
];

/** 按注册表动态派生的只读 POST 白名单 */
export const READONLY_POST_ALLOWLIST: ReadonlySet<string> = new Set(
  AGENT_ENDPOINT_REGISTRY.filter((ep) => ep.method === 'POST' && ep.readonlyPostAllowed).map((ep) => ep.path),
);

/** 按注册表动态派生的 legacy 路由映射表（键：METHOD path） */
export const LEGACY_ENDPOINT_MAP: ReadonlyMap<string, AgentEndpointMeta> = new Map(
  AGENT_ENDPOINT_REGISTRY.filter((ep) => ep.tier === 'legacy').map((ep) => [`${ep.method} ${ep.path}`, ep]),
);

/** 根据密钥权限与标段范围过滤可见端点 */
export function filterEndpointsForKey(isWrite: boolean, isAllScope: boolean): AgentEndpointMeta[] {
  return AGENT_ENDPOINT_REGISTRY.filter((ep) => {
    if (ep.access === 'rw' && !isWrite) return false;
    if (ep.allScopeOnly && !isAllScope) return false;
    return true;
  });
}

/** 计算端点集合的 schemaHash（SHA-256 前 12 位小写 hex） */
export function computeSchemaHash(endpoints: AgentEndpointMeta[]): string {
  const payload = {
    apiVersion: PLATFORM_VERSION,
    endpoints: endpoints.map((ep) => ({
      id: ep.id,
      domain: ep.domain,
      tier: ep.tier,
      method: ep.method,
      path: ep.path,
      access: ep.access,
      sinceVersion: ep.sinceVersion,
      deprecated: Boolean(ep.deprecated),
      preferredReplacement: ep.preferredReplacement || null,
      sunset: ep.sunset || null,
      keyParams: ep.keyParams || [],
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
}

/** 全量注册表默认指纹（供 401 等未鉴权响应头使用，确保 4 个版本头永不缺位） */
export const DEFAULT_SCHEMA_HASH = computeSchemaHash(AGENT_ENDPOINT_REGISTRY);

export interface AgentDocsRenderInput {
  baseUrl: string;
  project: { id: string; code: string; name: string };
  settings: Partial<ProjectSettings>;
  keyProfile: {
    name: string;
    permissionMode: 'read' | 'write';
    sectionScopes: string[];
    rateLimitPerMin: number;
    expiresAt: string;
    keyText?: string;
  };
  visibleSections: Array<{ code: string; name: string; sectionType: string }>;
}

/** 生成 GET /api/agent/v1/manifest 响应体 */
export function buildAgentManifest(input: {
  apiKey: Pick<ApiKeyRecord, 'name' | 'permissionMode' | 'sectionScopes' | 'rateLimitPerMin' | 'expiresAt'>;
  endpoints: AgentEndpointMeta[];
  schemaHash: string;
}) {
  const { apiKey, endpoints, schemaHash } = input;
  const isReadOnly = apiKey.permissionMode !== 'write';
  const isAllScope = apiKey.sectionScopes.includes('ALL');

  const domains = AGENT_DOMAINS.map((d) => {
    const items = endpoints.filter((ep) => ep.domain === d.id);
    const coreCount = items.filter((ep) => ep.tier === 'core').length;
    const legacyCount = items.filter((ep) => ep.tier === 'legacy').length;
    return {
      id: d.id,
      label: isReadOnly && d.readonlyLabel ? d.readonlyLabel : d.label,
      coreCount,
      legacyCount,
      totalCount: items.length,
      endpointIds: items.map((ep) => ep.id),
    };
  });

  const coreEndpointCount = endpoints.filter((ep) => ep.tier === 'core').length;
  const legacyEndpointCount = endpoints.filter((ep) => ep.tier === 'legacy').length;
  const deprecations = endpoints
    .filter((ep) => ep.deprecated)
    .map((ep) => ({
      id: ep.id,
      method: ep.method,
      path: ep.path,
      preferredReplacement: ep.preferredReplacement || null,
      sunset: ep.sunset || null,
    }));

  return {
    apiVersion: PLATFORM_VERSION,
    majorVersion: AGENT_API_MAJOR,
    platformVersion: PLATFORM_VERSION,
    releaseDate: RELEASE_DATE,
    schemaHash,
    versionPolicy: 'single-track-follows-platform',
    subVersions: {
      schemaRegistry: '6-domain',
    },
    auth: {
      authType: 'api_key',
      isReadOnly,
      isAllScope,
      scopes: apiKey.sectionScopes,
      rateLimit: apiKey.rateLimitPerMin,
      keyLabel: apiKey.name,
      expireAt: apiKey.expiresAt || null,
    },
    upgradePolicy: {
      strategy: 'non-breaking-within-major',
      clientVersionHeader: 'X-Agent-Client-Version',
      responseHeaders: [
        'X-Platform-Version',
        'X-Agent-API-Version',
        'X-Agent-API-Major',
        'X-Agent-Schema-Hash',
        'X-Agent-Upgrade-Available',
      ],
      blocking: false,
      note: '同大版本 /v1 内仅做增量兼容扩展；若 X-Agent-Client-Version 低于当前版本，响应头返回非阻断升级提示。',
    },
    domains,
    capabilities: domains.filter((d) => d.totalCount > 0).map((d) => ({ domain: d.id, label: d.label, count: d.totalCount })),
    endpointCount: endpoints.length,
    coreEndpointCount,
    legacyEndpointCount,
    endpoints: endpoints.map((ep) => ({
      id: ep.id,
      domain: ep.domain,
      tier: ep.tier,
      method: ep.method,
      path: ep.path,
      access: ep.access,
      readonlyPostAllowed: Boolean(ep.readonlyPostAllowed),
      allScopeOnly: Boolean(ep.allScopeOnly),
      sinceVersion: ep.sinceVersion,
      deprecated: Boolean(ep.deprecated),
      preferredReplacement: ep.preferredReplacement || null,
      sunset: ep.sunset || null,
      summary: ep.summary,
      keyParams: ep.keyParams || [],
    })),
    deprecations,
    recentChanges: RECENT_CHANGES,
    docsUrl: '/api/agent/v1/docs',
    manifestUrl: '/api/agent/v1/manifest',
  };
}

/**
 * 渲染按当前密钥权限严格裁剪的 Markdown 接入规范。
 * 只读密钥约束：导言不得出现「写入」；execution 分组标题渲染为「工程执行与台账查询」；
 * 全文不包含 POST /api/agent/v1/jobs/run 或任何写操作 curl 示例。
 */
export function renderAgentDocsMarkdown(input: AgentDocsRenderInput): {
  markdown: string;
  endpoints: AgentEndpointMeta[];
  schemaHash: string;
} {
  const { baseUrl, project, settings, keyProfile, visibleSections } = input;
  const isWrite = keyProfile.permissionMode === 'write';
  const isReadOnly = !isWrite;
  const isAll = keyProfile.sectionScopes.includes('ALL');
  const endpoints = filterEndpointsForKey(isWrite, isAll);
  const schemaHash = computeSchemaHash(endpoints);

  const unitLabel = settings.unitLabel || '作业单元';
  const stages = settings.stageConfig?.stages || ['未开工', '主体施工', '已完工', '已验收'];
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
  const keyPlaceholder = keyProfile.keyText || '<YOUR_API_KEY>';
  const scopeLabel = visibleSections.map((s) => `\`${s.code}\` ${s.name}`).join('、') || (isAll ? '全标段' : '无');

  const coreEndpoints = endpoints.filter((ep) => ep.tier === 'core');
  const legacyEndpoints = endpoints.filter((ep) => ep.tier === 'legacy');

  const lines: string[] = [
    `# ${project.name || '工程项目'} 外部 Agent API 接入规范（v${PLATFORM_VERSION}）`,
    '',
    isReadOnly
      ? '本规范基于单一端点注册表动态生成，当前密钥仅用于项目只读查询、跨表统计分析、数据导出与模板字段水合计算。'
      : '本规范基于单一端点注册表动态生成，当前密钥支持在授权标段范围内执行查询分析与受控业务写入操作。',
    '',
    `- **Base URL**: \`${baseUrl}\``,
    `- **平台版本 / API 版本**: \`${PLATFORM_VERSION}\`（URL 主版本前缀：\`/api/agent/v1\`，单轨跟随主版本）`,
    `- **Schema 指纹 (\`schemaHash\`)**: \`${schemaHash}\``,
    `- **认证方式**: \`x-api-key: ${keyPlaceholder}\`（或 \`Authorization: Bearer ${keyPlaceholder}\`）`,
    `- **推荐版本头**: \`X-Agent-Client-Version: ${PLATFORM_VERSION}\`、\`x-agent-id: <AGENT_INSTANCE_ID>\``,
    `- **当前密钥**: \`${keyProfile.name}\`（权限：${isReadOnly ? '仅允许 GET 查询及纯只读 POST 分析/导出/模板水合端点' : '授权标段读写（rw）'}，限流：\`${keyProfile.rateLimitPerMin} 次/分钟\`，有效期：\`${keyProfile.expiresAt || '永久'}\`）`,
    `- **授权标段**: ${scopeLabel}`,
    `- **${unitLabel}阶段枚举**: ${stages.map((s) => `\`${s}\``).join('、')}（完工口径：${completedStages.map((s) => `\`${s}\``).join('、')}）`,
    '',
    '## 1. 版本探测与响应头契约',
    '',
    '- 免鉴权探测：`GET /api/version`；鉴权轻量清单：`GET /api/agent/v1/manifest`（比对 `schemaHash` 决定是否重新拉取本指南）。',
    '- 所有 `/api/agent/v1/*` 响应（含 `401` / `403` / CSV / 二进制流）均携带：`X-Platform-Version`、`X-Agent-API-Version`、`X-Agent-API-Major`、`X-Agent-Schema-Hash`。',
    '- 客户端声明低于当前版本时非阻断返回 `X-Agent-Upgrade-Available`；命中历史兼容端点时返回 `Deprecation` 与 `X-Agent-Replaced-By`。',
    '',
    '## 2. 跨表集合分析口径（`onlyMode`）',
    '',
    '调用 `GET/POST /api/agent/v1/analytics/units` 传入 `only` 关键词时，支持三种判定口径（返回体 `diagnostics` / `onlyDiagnostics` 自动给出三口径命中数对比与共现项）：',
    '',
    '- `strict`（默认）：要求该作业单元所有非零工程量清单项均命中 `only` 集合（最严格，适合纯单一类别核对）。',
    '- `within_categories`（别名 `same_category`）：仅在命中项所属的清单专业类别内排除其他项，忽略其他无关专业项。',
    '- `ignore_aux`（别名 `ignore_auxiliary`）：忽略辅材/辅助材料/耗材/安装辅材/其他等辅助项后，要求剩余主项全部命中 `only` 集合。',
    '',
    '## 3. 核心能力域端点清单',
  ];

  for (const domain of AGENT_DOMAINS) {
    const items = coreEndpoints.filter((ep) => ep.domain === domain.id);
    if (!items.length) continue;
    const title = isReadOnly && domain.readonlyLabel ? domain.readonlyLabel : domain.label;
    lines.push('', `### ${title}（\`${domain.id}\`，${items.length} 个）`, '');
    lines.push('| 方法 | 路径 | 权限 | 起始版本 | 说明 |');
    lines.push('| :--- | :--- | :---: | :---: | :--- |');
    for (const ep of items) {
      const accessTag = ep.readonlyPostAllowed ? 'ro（只读POST白名单）' : ep.allScopeOnly ? `${ep.access}（全标段）` : ep.access;
      lines.push(`| \`${ep.method}\` | \`${ep.path}\` | ${accessTag} | \`${ep.sinceVersion}\` | ${ep.summary} |`);
    }
  }

  lines.push(
    '',
    '## 4. 典型调用示例',
    '',
    '```bash',
    '# 1) 启动时拉取轻量能力清单',
    `curl -H "x-api-key: ${keyPlaceholder}" -H "X-Agent-Client-Version: ${PLATFORM_VERSION}" "${baseUrl}/api/agent/v1/manifest"`,
    '',
    '# 2) 跨表集合统计（三口径诊断 + 按标段分组）',
    `curl -X POST "${baseUrl}/api/agent/v1/analytics/units" \\`,
    `  -H "x-api-key: ${keyPlaceholder}" \\`,
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"stageGroup":"completed","only":["清单项关键字"],"onlyMode":"within_categories","groupBy":["sectionCode"]}\'',
    '',
    '# 3) 导出 UTF-8 BOM CSV（规范 target/params 信封）',
    `curl -X POST "${baseUrl}/api/agent/v1/analytics/export" \\`,
    `  -H "x-api-key: ${keyPlaceholder}" \\`,
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"target":"units","format":"csv","filename":"units_completed.csv","params":{"stageGroup":"completed"}}\'',
    '```',
  );

  if (isWrite) {
    lines.push(
      '',
      '```bash',
      '# 4) 推进作业单元阶段（仅限读写密钥）',
      `curl -X POST "${baseUrl}/api/agent/v1/progress/units/update" \\`,
      `  -H "x-api-key: ${keyPlaceholder}" \\`,
      '  -H "Content-Type: application/json" \\',
      '  -d \'{"items":[{"unitCode":"UNIT-001","targetStage":"已完工","remark":"现场完工确认"}]}\'',
      '```',
    );
  }

  if (legacyEndpoints.length > 0) {
    lines.push(
      '',
      '## 附录：历史兼容端点（`legacy`）',
      '',
      '| 方法 | 路径 | 推荐替代主干端点 | 说明 |',
      '| :--- | :--- | :--- | :--- |',
    );
    for (const ep of legacyEndpoints) {
      lines.push(`| \`${ep.method}\` | \`${ep.path}\` | \`${ep.preferredReplacement || '-'}\` | ${ep.summary} |`);
    }
  }

  lines.push('', '## 扩展字段字典', '');
  const unitFields = Array.isArray(settings.unitFields) ? settings.unitFields : [];
  if (unitFields.length) {
    for (const f of unitFields) {
      lines.push(`- \`extra:${f.key}\` — ${f.label}`);
    }
  } else {
    lines.push('- 当前无自定义扩展字段');
  }

  return { markdown: lines.join('\n'), endpoints, schemaHash };
}
