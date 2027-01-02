/**
 * @module server/modules/ai-tools
 * @description 通用型 Agent 会话助手 Tool 引擎与确定性幂等落库模块：
 * 1. 按「项目配置 ∩ 用户 RBAC ∩ 标段 Scope」动态收缩暴露给模型的 Tool 清单；
 * 2. 只读 Tool 严格受标段隔离裁剪；
 * 3. 写操作一律先生成可编辑确认卡片草稿（含单元消歧与附件识别三态标记），再经 commitAiDraft 绕过大模型幂等落库。
 */

import crypto from 'node:crypto';
import {
  AGENT_READ_TOOLS,
  AGENT_WRITABLE_KINDS,
  DashboardWidgetSchema,
  buildLocalFallbackWidget,
  calcRatePercent,
  createDefaultProjectAgentConfig,
  isUnitCompleted,
  round2,
  toSafeNumber,
  type AgentReadToolKey,
  type AiCandidateItem,
  type AiDraftCard,
  type AiDraftKind,
  type AiExportCard,
  type AiExtractionMeta,
  type AuthUserContext,
  type ProjectAccessContext,
  type ProjectAgentConfig,
  type ProjectSettings,
} from '@pmp/shared';
import type { AppContext } from '../core/context.js';
import { writeAuditLog } from '../core/context.js';
import { collectProjectAlerts } from '../core/notify.js';
import { inspectPromptSecurity } from '../core/ai-guard.js';
import { nowTimestamp, todayDate } from '../db/client.js';
import { syncMilestonesInternal } from './milestones.js';
import { computeSectionPrepayMap } from './settlement.js';
import { buildDailyBriefPreview } from './daily-schedule.js';
import { searchUserManual } from './user-manual.js';
import { createFeedbackInternal } from './feedback.js';
import { applyPlanningDraftInternal } from './planning.js';
import {
  buildLocalSkillDraft,
  buildProjectPlanningProfile,
  computeCpmSchedule,
  evaluateProjectReadiness,
  listProjectPlanningSkills,
  resolveMethodParams,
} from './planning-engine.js';
import { PlanningDraftSchema } from '@pmp/shared';
import {
  analyzeUnitsByBoq,
  buildCsvWithBom,
  listBoqCatalog,
  type OnlyMode,
} from './unit-analytics.js';

/** 幂等提交缓存（clientRequestId -> 已提交结果与过期时间戳） */
const COMMIT_IDEMPOTENT_CACHE = new Map<
  string,
  { exp: number; result: { summary: string; createdIds: string[]; jumpUrl: string } }
>();

/** 构造草稿卡片通用 ID */
export function makeDraftId(replaceId?: string): string {
  if (replaceId && /^dft_[a-zA-Z0-9_-]{4,40}$/.test(replaceId)) return replaceId;
  return `dft_${crypto.randomBytes(6).toString('hex')}`;
}

export function makeClientRequestId(): string {
  return `req_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

/** 计算当前用户在本项目内实际被允许使用的只读 Tool 与可起草登记类型 */
export function resolveAvailableCapabilities(
  access: ProjectAccessContext,
  settings: ProjectSettings,
): {
  agentCfg: ProjectAgentConfig;
  readTools: AgentReadToolKey[];
  writableKinds: AiDraftKind[];
} {
  const agentCfg = { ...createDefaultProjectAgentConfig(), ...(settings.agent || {}) };
  const perms = access.permissions;
  const isAllScope = access.sectionScopes.includes('ALL');

  const allowedReads: AgentReadToolKey[] = [];
  for (const t of agentCfg.readTools) {
    if (t === 'search_units' && (perms.boq?.read || perms.progress?.read || perms.dashboard?.read)) {
      allowedReads.push(t);
    } else if (t === 'query_boq' && perms.boq?.read) {
      allowedReads.push(t);
    } else if (t === 'query_progress_and_alerts' && (perms.dashboard?.read || perms.progress?.read || perms.milestones?.read)) {
      allowedReads.push(t);
    } else if (t === 'query_ledger' && perms.ledger?.read) {
      allowedReads.push(t);
    } else if (t === 'query_settlement' && perms.settlement?.read) {
      allowedReads.push(t);
    } else if (t === 'query_health' && perms.admin?.read && isAllScope) {
      allowedReads.push(t);
    } else if (t === 'list_doc_templates' && perms.notice?.read) {
      allowedReads.push(t);
    } else if (t === 'query_daily_brief' && (perms.dashboard?.read || perms.progress?.read)) {
      allowedReads.push(t);
    } else if (t === 'query_scheduled_tasks' && perms.dashboard?.read) {
      allowedReads.push(t);
    } else if (t === 'search_user_manual' && perms.dashboard?.read) {
      allowedReads.push(t);
    } else if (t === 'query_user_feedback' && perms.dashboard?.read) {
      allowedReads.push(t);
    } else if (t === 'query_construction_plan' && (perms.progress?.read || perms.dashboard?.read)) {
      allowedReads.push(t);
    } else if (t === 'list_boq_catalog' && perms.boq?.read) {
      allowedReads.push(t);
    } else if (t === 'analyze_units_by_boq' && perms.boq?.read && (perms.progress?.read || perms.dashboard?.read)) {
      allowedReads.push(t);
    } else if (t === 'export_dataset_csv' && (perms.boq?.read || perms.progress?.read || perms.dashboard?.read)) {
      allowedReads.push(t);
    }
  }

  const allowedWrites: AiDraftKind[] = [];
  for (const w of agentCfg.writableKinds) {
    if (w === 'meeting_bundle' && perms.ledger?.write) {
      allowedWrites.push(w);
    } else if (
      w === 'supervision' &&
      perms.ledger?.write &&
      ['owner_admin', 'owner_staff', 'supervisor'].includes(access.roleCode)
    ) {
      allowedWrites.push(w);
    } else if (w === 'change_request' && perms.ledger?.write) {
      allowedWrites.push(w);
    } else if (w === 'unit_progress' && perms.progress?.write) {
      allowedWrites.push(w);
    } else if (w === 'dashboard_widget' && agentCfg.dashboardAgentEnabled && perms.dashboard?.write) {
      allowedWrites.push(w);
    } else if (w === 'document_draft' && perms.notice?.read) {
      allowedWrites.push(w);
    } else if (w === 'daily_report' && perms.progress?.write) {
      allowedWrites.push(w);
    } else if (w === 'unit_issue' && perms.progress?.write) {
      allowedWrites.push(w);
    } else if (w === 'scheduled_task' && perms.dashboard?.read) {
      allowedWrites.push(w);
    } else if (w === 'user_feedback' && perms.dashboard?.read) {
      allowedWrites.push(w);
    } else if (w === 'construction_plan' && perms.progress?.write) {
      allowedWrites.push(w);
    }
  }

  return { agentCfg, readTools: allowedReads, writableKinds: allowedWrites };
}

/** 根据授权 Tool 集合生成 OpenAI Function Calling Tool Schema */
export function buildOpenAiTools(readTools: AgentReadToolKey[], writableKinds: AiDraftKind[], settings: ProjectSettings) {
  const unitLabel = settings.unitLabel || '作业单元';
  const stageList = settings.stageConfig?.stages || ['未开工', '主体施工', '已完工', '已验收'];
  const tools: Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> = [];

  if (readTools.includes('search_units')) {
    tools.push({
      type: 'function',
      function: {
        name: 'search_units',
        description: `按编码、名称、区域、阶段、自定义字段或关联清单项名称检索本项目${unitLabel}（自动按用户标段过滤，支持分页与 compact 精简字段）`,
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '编码、名称、区域、扩展字段或关联清单项名称关键字' },
            sectionCode: { type: 'string', description: '标段编码，如 S01' },
            stage: { type: 'string', description: '施工阶段名称' },
            limit: { type: 'number', description: '每页返回条数，默认 30，最大 100' },
            offset: { type: 'number', description: '分页偏移量，默认 0' },
            compact: { type: 'boolean', description: '是否仅返回精简核心字段（推荐大列表开启）' },
          },
        },
      },
    });
  }

  if (readTools.includes('query_boq')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_boq',
        description: `查询工程量清单字典、标段基线完成情况或指定${unitLabel}的清单工程量明细（支持分页与精简字段）。查全量清单请省略 unitCode 或直接调用 list_boq_catalog；做跨单元/按标段汇总工程量请优先调用 analyze_units_by_boq，避免在单轮中对多个单元逐一循环调用 query_boq。`,
        parameters: {
          type: 'object',
          properties: {
            unitCode: { type: 'string', description: `指定${unitLabel}编码（可选）` },
            keyword: { type: 'string', description: '清单编码、名称或类别关键字（可选）' },
            category: { type: 'string', description: '按清单类别筛选（可选）' },
            limit: { type: 'number', description: '每页返回条数，默认 50，最大 200' },
            offset: { type: 'number', description: '分页偏移量，默认 0' },
            compact: { type: 'boolean', description: '精简模式（默认 false）' },
          },
        },
      },
    });
  }

  if (readTools.includes('list_boq_catalog')) {
    tools.push({
      type: 'function',
      function: {
        name: 'list_boq_catalog',
        description: '查询项目全量工程量清单字典（含类别分布统计、去重编码与名称）。在做清单集合筛选统计前建议先调用本工具确认准确清单名称或编码，避免盲猜。',
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '名称、编码、规格或类别关键词（可选）' },
            category: { type: 'string', description: '清单类别（可选）' },
            limit: { type: 'number', description: '默认 100，最大 500' },
            offset: { type: 'number', description: '分页偏移量，默认 0' },
          },
        },
      },
    });
  }

  if (readTools.includes('analyze_units_by_boq')) {
    tools.push({
      type: 'function',
      function: {
        name: 'analyze_units_by_boq',
        description: `跨表联合统计${unitLabel}进度与工程量清单明细。支持按标段、阶段/完工状态过滤，支持清单集合条件 includeAny/includeAll/exclude/only（三种 onlyMode 口径：strict=严格全部仅含、same_category=仅在目标清单所属类别内判断、ignore_auxiliary=忽略辅材分类），自动返回三口径对比与共现项诊断，并支持多维 groupBy 汇总。`,
        parameters: {
          type: 'object',
          properties: {
            sectionCodes: { type: 'array', items: { type: 'string' }, description: '限定标段编码列表' },
            stages: { type: 'array', items: { type: 'string' }, description: '限定施工阶段列表' },
            completedOnly: { type: 'boolean', description: '仅统计已完工阶段' },
            uncompletedOnly: { type: 'boolean', description: '仅统计未完工阶段（与 completedOnly 互斥，筛选未完工/在建/未开工单元时设为 true）' },
            region: { type: 'string', description: '区域关键词' },
            keyword: { type: 'string', description: '匹配单元字段或关联清单项名称' },
            includeAny: { type: 'array', items: { type: 'string' }, description: '至少包含其中任一清单项' },
            includeAll: { type: 'array', items: { type: 'string' }, description: '必须同时包含全部清单项' },
            exclude: { type: 'array', items: { type: 'string' }, description: '排除包含任意这些清单项的单元' },
            only: { type: 'array', items: { type: 'string' }, description: '仅含这些清单项（默认配合 onlyMode 与诊断分析）' },
            onlyMode: { type: 'string', enum: ['strict', 'same_category', 'ignore_auxiliary'], description: 'only 判定口径' },
            auxiliaryCategories: { type: 'array', items: { type: 'string' }, description: '自定义忽略的辅材类别名称' },
            groupBy: { type: 'array', items: { type: 'string' }, description: '分组维度，如 ["sectionCode", "currentStage"]，支持 extra:<key>' },
            includeRows: { type: 'boolean', description: '是否同时返回样本明细行' },
            limit: { type: 'number', description: '样本明细返回上限（默认 30，最大 200）' },
            offset: { type: 'number', description: '样本明细偏移量' },
            compact: { type: 'boolean', description: '明细使用精简列' },
          },
        },
      },
    });
  }

  if (readTools.includes('export_dataset_csv')) {
    tools.push({
      type: 'function',
      function: {
        name: 'export_dataset_csv',
        description: '生成带 UTF-8 BOM 的可下载 CSV 文件卡片并旁路透传给前端（不占用 LLM 上下文）。当用户要求“导出/下载表格或清单明细”时调用。',
        parameters: {
          type: 'object',
          properties: {
            source: { type: 'string', enum: ['unit_boq_analysis', 'units', 'boq', 'ledger'], description: '导出数据源类型' },
            fileName: { type: 'string', description: '建议文件名（不含路径）' },
            keyword: { type: 'string' },
            sectionCodes: { type: 'array', items: { type: 'string' } },
            stages: { type: 'array', items: { type: 'string' } },
            completedOnly: { type: 'boolean', description: '仅导出已完工阶段' },
            uncompletedOnly: { type: 'boolean', description: '仅导出未完工阶段（需要导出未完工/在建单元时直接设为 true，无需手写阶段列表）' },
            includeAny: { type: 'array', items: { type: 'string' } },
            includeAll: { type: 'array', items: { type: 'string' } },
            exclude: { type: 'array', items: { type: 'string' } },
            only: { type: 'array', items: { type: 'string' } },
            onlyMode: { type: 'string', enum: ['strict', 'same_category', 'ignore_auxiliary'] },
            resourceType: { type: 'string', description: '当 source=ledger 时指定台账类型' },
            limit: { type: 'number', description: '最大导出行数，默认 2000，上限 5000' },
          },
          required: ['source'],
        },
      },
    });
  }

  if (readTools.includes('query_progress_and_alerts')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_progress_and_alerts',
        description: `查询项目总体完工率、各标段进度对比、里程碑达成及到期/逾期预警事项`,
        parameters: { type: 'object', properties: {} },
      },
    });
  }

  if (readTools.includes('query_ledger')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_ledger',
        description: '查询业务登记台账（合同/变更/工资账户/保函/许可/会议/待办/监理记录/结算资料）',
        parameters: {
          type: 'object',
          properties: {
            resourceType: {
              type: 'string',
              enum: ['contracts', 'changes', 'wage_accounts', 'bonds', 'permits', 'meetings', 'actions', 'supervision', 'settlement_docs'],
            },
            keyword: { type: 'string' },
          },
        },
      },
    });
  }

  if (readTools.includes('query_settlement')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_settlement',
        description: '查询月度结算已入账台账、各标段预付款抵扣余额以及已验收未结算产值预估（只读）',
        parameters: { type: 'object', properties: {} },
      },
    });
  }

  if (readTools.includes('query_health')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_health',
        description: '执行跨表数据一致性健康体检并获取 100 分制评分与异常清单',
        parameters: { type: 'object', properties: {} },
      },
    });
  }

  if (writableKinds.includes('meeting_bundle')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_meeting_and_actions',
        description: '生成「会议纪要 + 决议待办」复合草稿卡片（用户确认后才会落库，绝不直接写入）',
        parameters: {
          type: 'object',
          properties: {
            replaceDraftId: { type: 'string', description: '若是修改已有草稿请传入其 draftId' },
            meetingTitle: { type: 'string', description: '会议主题' },
            meetingDate: { type: 'string', description: '会议日期 YYYY-MM-DD（仅当原文或附件明确提及才填写）' },
            sectionCode: { type: 'string', description: '所属标段编码（可选）' },
            host: { type: 'string', description: '主持人（仅提及才填）' },
            summary: { type: 'string', description: '会议主要纪要内容' },
            actions: {
              type: 'array',
              description: '拆解的决议待办事项列表',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: '待办任务描述' },
                  assignee: { type: 'string', description: '责任人' },
                  dueDate: { type: 'string', description: '完成期限 YYYY-MM-DD' },
                },
                required: ['title'],
              },
            },
          },
        },
      },
    });
  }

  if (writableKinds.includes('supervision')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_supervision',
        description: '生成监理记录或违约通知书草稿卡片（含现场事实与整改要求）',
        parameters: {
          type: 'object',
          properties: {
            replaceDraftId: { type: 'string' },
            title: { type: 'string', description: '记录标题' },
            noticeType: { type: 'string', enum: ['旁站记录', '巡视记录', '监理通知书', '违约通知书'] },
            sectionCode: { type: 'string', description: '涉及标段编码' },
            workUnitCode: { type: 'string', description: `关联${unitLabel}编码` },
            recordDate: { type: 'string', description: '检查日期 YYYY-MM-DD' },
            dueDate: { type: 'string', description: '整改期限 YYYY-MM-DD' },
            clauseNo: { type: 'string', description: '引用违约条款编号（可选）' },
            amount: { type: 'number', description: '涉及核扣/违约金额(元)' },
            facts: { type: 'string', description: '现场核查事实描述' },
            requirement: { type: 'string', description: '整改及处理要求' },
          },
          required: ['title'],
        },
      },
    });
  }

  if (writableKinds.includes('change_request')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_change_request',
        description: '生成工程变更申请草稿卡片（确认后进入待审批流转）',
        parameters: {
          type: 'object',
          properties: {
            replaceDraftId: { type: 'string' },
            title: { type: 'string', description: '工程变更名称' },
            sectionCode: { type: 'string', description: '所属标段编码' },
            amount: { type: 'number', description: '预估增减造价金额(元)' },
            reason: { type: 'string', description: '变更原因与技术说明' },
          },
          required: ['title'],
        },
      },
    });
  }

  if (writableKinds.includes('unit_progress')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_unit_progress',
        description: `根据名称或编码推进${unitLabel}施工阶段；若关键词命中多个候选则返回消歧列表`,
        parameters: {
          type: 'object',
          properties: {
            replaceDraftId: { type: 'string' },
            keyword: { type: 'string', description: `${unitLabel}编码或名称关键词` },
            targetStage: { type: 'string', enum: stageList, description: '目标施工阶段' },
            stageDate: { type: 'string', description: '完成日期 YYYY-MM-DD' },
            teamName: { type: 'string', description: '施工班组（可选）' },
          },
          required: ['keyword', 'targetStage'],
        },
      },
    });
  }

  if (writableKinds.includes('dashboard_widget')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_dashboard_widget',
        description: '根据用户自然语言描述在总览驾驶舱生成一张定制口径与图表表达的看板卡片草稿',
        parameters: {
          type: 'object',
          properties: {
            replaceDraftId: { type: 'string' },
            prompt: { type: 'string', description: '对要生成看板卡片的数据口径、分组和图形表达的完整描述' },
            widgetType: {
              type: 'string',
              enum: [
                'bar_chart',
                'pie_donut',
                'trend_line',
                'kpi_card',
                'gauge_ring',
                'progress_bar',
                'gantt_timeline',
                'schedule_curve',
                'alert_feed',
                'summary_table',
              ],
              description: '期望的图表组件类型；当用户明确指定“柱状图/饼图/折线图/表格”等图形时务必显式传入',
            },
            orientation: {
              type: 'string',
              enum: ['vertical', 'horizontal'],
              description: '柱状图方向（仅 widgetType="bar_chart" 时生效，可选）',
            },
          },
          required: ['prompt'],
        },
      },
    });
  }

  if (readTools.includes('list_doc_templates')) {
    tools.push({
      type: 'function',
      function: {
        name: 'list_doc_templates',
        description: '仅检索本项目已发布（is_active=1）的文档模板库（支持按关键词或标签过滤）',
        parameters: {
          type: 'object',
          properties: { keyword: { type: 'string', description: '模板名称、分类或标签关键字' } },
        },
      },
    });
  }

  if (readTools.includes('query_daily_brief')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_daily_brief',
        description: '查询指定日期的五段式项目日报简讯、未报标段及未闭环问题卡点',
        parameters: {
          type: 'object',
          properties: { date: { type: 'string', description: '日期 YYYY-MM-DD（默认今日）' } },
        },
      },
    });
  }

  if (readTools.includes('query_scheduled_tasks')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_scheduled_tasks',
        description: '查看本项目已创建的周期提醒、日报汇总与巡检定时任务',
        parameters: { type: 'object', properties: {} },
      },
    });
  }

  if (writableKinds.includes('document_draft')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_document',
        description: '匹配文档模板并生成起草卡片，确认后一键跳转可视化盖章工坊',
        parameters: {
          type: 'object',
          properties: {
            templateKeyword: { type: 'string', description: '模板名称/标签关键词' },
            title: { type: 'string', description: '建议输出标题' },
            sectionCode: { type: 'string', description: '关联标段编码（可选）' },
          },
        },
      },
    });
  }

  if (writableKinds.includes('daily_report')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_daily_report',
        description: '起草标段每日速报卡片（确认后写入 daily_reports）',
        parameters: {
          type: 'object',
          properties: {
            sectionCode: { type: 'string', description: '标段编码' },
            reportDate: { type: 'string', description: '日期 YYYY-MM-DD' },
            progressSummary: { type: 'string', description: '今日进展摘要' },
            nextPlan: { type: 'string', description: '后续计划' },
            issueNote: { type: 'string', description: '问题说明' },
            weatherNote: { type: 'string', description: '天气备注' },
          },
          required: ['progressSummary'],
        },
      },
    });
  }

  if (writableKinds.includes('unit_issue')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_unit_issue',
        description: '起草作业单元问题卡点卡片（确认后写入 unit_issues）',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '卡点标题' },
            workUnitCode: { type: 'string', description: '关联作业单元编码' },
            sectionCode: { type: 'string', description: '所属标段编码' },
            category: { type: 'string', description: '问题类别' },
            severity: { type: 'string', enum: ['低', '中', '高', '紧急'] },
            description: { type: 'string', description: '问题描述' },
            ownerParty: { type: 'string', description: '责任推进方' },
          },
          required: ['title'],
        },
      },
    });
  }

  if (writableKinds.includes('scheduled_task')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_scheduled_task',
        description: '起草定时任务卡片（确认后写入 scheduled_tasks）',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '任务名称' },
            taskType: { type: 'string', enum: ['due_reminder', 'daily_brief', 'daily_chase', 'agent_prompt'] },
            scheduleKind: { type: 'string', enum: ['daily', 'workdays', 'weekly', 'monthly', 'once'] },
            runTime: { type: 'string', description: '执行时间 HH:mm' },
            prompt: { type: 'string', description: '当 taskType=agent_prompt 时的只读指令' },
          },
          required: ['name'],
        },
      },
    });
  }

  if (readTools.includes('search_user_manual')) {
    tools.push({
      type: 'function',
      function: {
        name: 'search_user_manual',
        description: '检索内置通用使用手册，并返回与当前用户角色相关的权限透明提示',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string', description: '操作疑问或关键词' } },
        },
      },
    });
  }

  if (readTools.includes('query_user_feedback')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_user_feedback',
        description: '查询反馈工单的处理状态与管理员回复',
        parameters: { type: 'object', properties: {} },
      },
    });
  }

  if (readTools.includes('query_construction_plan')) {
    tools.push({
      type: 'function',
      function: {
        name: 'query_construction_plan',
        description: '查询当前项目已激活的施工规划批次、关键路径任务、偏差与开工就绪阻滞情况',
        parameters: { type: 'object', properties: {} },
      },
    });
  }

  if (writableKinds.includes('construction_plan')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_construction_plan',
        description: '依据本项目画像与内置/定制规划 Skill 生成结构化施工规划草案（两段式确认后落库）',
        parameters: {
          type: 'object',
          properties: {
            instruction: { type: 'string', description: '用户的规划或工期要求' },
            skillId: { type: 'string', description: '可选指定的规划 Skill ID' },
            planLevel: { type: 'string', enum: ['master', 'phase', 'rolling'] },
          },
        },
      },
    });
  }

  if (writableKinds.includes('user_feedback')) {
    tools.push({
      type: 'function',
      function: {
        name: 'draft_user_feedback',
        description: '起草 Bug 报错、功能建议或权限申请反馈工单（确认后入库）',
        parameters: {
          type: 'object',
          properties: {
            category: { type: 'string', enum: ['Bug报错', '功能建议', '使用疑问', '手册纠错', '权限申请'] },
            priority: { type: 'string', enum: ['低', '中', '高', '紧急'] },
            title: { type: 'string', description: '简明反馈标题' },
            description: { type: 'string', description: '复现步骤或建议详情' },
          },
          required: ['title'],
        },
      },
    });
  }

  return tools;
}

/** 构造附件识别三态字段标记：明确提及标 recognized，空白核心项标 missing */
function buildExtractionMeta(
  fromAttachment: boolean,
  sourceNames: string[],
  checkKeys: Array<{ key: string; val: unknown }>,
): AiExtractionMeta | null {
  if (!fromAttachment) return null;
  const fieldStates: Record<string, 'recognized' | 'missing'> = {};
  const invalidWords = new Set(['无', '待定', '未提及', '未知', '暂无', 'N/A']);
  for (const item of checkKeys) {
    const s = String(item.val ?? '').trim();
    if (!s || invalidWords.has(s)) {
      fieldStates[item.key] = 'missing';
    } else {
      fieldStates[item.key] = 'recognized';
    }
  }
  return { fromAttachment: true, sourceNames, fieldStates };
}

export interface ToolExecOutput {
  resultForLlm: Record<string, unknown>;
  draft?: AiDraftCard;
  candidates?: AiCandidateItem[];
  exportCard?: AiExportCard;
  label: string;
  summary: string;
}

/** 进程内执行单个只读或草稿 Tool（严格执行 RBAC + 标段 Scope 过滤） */
export async function executeToolCall(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  settings: ProjectSettings,
  toolName: string,
  args: Record<string, unknown>,
  attachmentContext: { fromAttachment: boolean; sourceNames: string[]; attachmentIds: string[] },
): Promise<ToolExecOutput> {
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];

  if (toolName === 'search_units') {
    const kw = String(args.keyword || '').trim().toLowerCase();
    const secCode = String(args.sectionCode || '').trim().toLowerCase();
    const stage = String(args.stage || '').trim();
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
    const offset = Math.max(Number(args.offset) || 0, 0);
    const compact = Boolean(args.compact);

    const [rows, boqQtyRows] = await Promise.all([
      ctx.db.query<Record<string, unknown>>(
        `SELECT u.id, u.code, u.name, u.section_id, u.region, u.current_stage, u.estimated_amount, u.extra_fields_json,
                s.code AS section_code
         FROM work_units u LEFT JOIN sections s ON s.id = u.section_id
         WHERE u.project_id = ? ORDER BY u.code ASC`,
        [projectId],
      ),
      kw
        ? ctx.db.query<{ work_unit_id: string; boq_name: string; boq_code: string; boq_category: string }>(
            `SELECT q.work_unit_id, b.name AS boq_name, b.code AS boq_code, b.category AS boq_category
             FROM unit_boq_quantities q INNER JOIN boq_items b ON b.id = q.boq_item_id
             WHERE q.project_id = ? AND q.quantity > 0`,
            [projectId],
          )
        : Promise.resolve([]),
    ]);

    const boqHitUnitIds = new Set<string>();
    const boqMatchNames = new Map<string, string[]>();
    if (kw) {
      for (const bq of boqQtyRows) {
        if (`${bq.boq_code} ${bq.boq_name} ${bq.boq_category}`.toLowerCase().includes(kw)) {
          boqHitUnitIds.add(bq.work_unit_id);
          const arr = boqMatchNames.get(bq.work_unit_id) || [];
          if (arr.length < 5 && !arr.includes(bq.boq_name)) arr.push(bq.boq_name);
          boqMatchNames.set(bq.work_unit_id, arr);
        }
      }
    }

    const filtered = rows
      .filter((r) => ctx.rbac.isSectionAllowed(access, r.section_id ? String(r.section_id) : null))
      .filter((r) => !secCode || String(r.section_code || '').toLowerCase() === secCode)
      .filter((r) => !stage || String(r.current_stage) === stage)
      .filter(
        (r) =>
          !kw ||
          `${r.code} ${r.name} ${r.region} ${r.extra_fields_json}`.toLowerCase().includes(kw) ||
          boqHitUnitIds.has(String(r.id)),
      );

    const sliced = filtered.slice(offset, offset + limit);
    const hasMore = offset + sliced.length < filtered.length;

    return {
      label: '检索作业单元',
      summary: `命中 ${filtered.length} 条，返回 ${sliced.length} 条`,
      resultForLlm: {
        totalMatched: filtered.length,
        offset,
        returned: sliced.length,
        hasMore,
        nextOffset: hasMore ? offset + sliced.length : null,
        items: sliced.map((r) =>
          compact
            ? {
                code: r.code,
                name: r.name,
                sectionCode: r.section_code || '',
                stage: r.current_stage,
                ...(kw && boqMatchNames.has(String(r.id)) ? { matchedBoq: boqMatchNames.get(String(r.id)) } : {}),
              }
            : {
                code: r.code,
                name: r.name,
                sectionCode: r.section_code || '',
                region: r.region || '',
                stage: r.current_stage,
                estimatedAmount: r.estimated_amount,
                extra: JSON.parse(String(r.extra_fields_json || '{}')),
                ...(kw && boqMatchNames.has(String(r.id)) ? { matchedBoq: boqMatchNames.get(String(r.id)) } : {}),
              },
        ),
      },
    };
  }

  if (toolName === 'query_boq') {
    const unitCode = String(args.unitCode || '').trim();
    const kw = String(args.keyword || '').trim().toLowerCase();
    const category = String(args.category || '').trim().toLowerCase();
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
    const offset = Math.max(Number(args.offset) || 0, 0);
    const compact = Boolean(args.compact);
    if (unitCode) {
      const unit = await ctx.db.queryOne<{ id: string; code: string; name: string; section_id: string | null }>(
        'SELECT id, code, name, section_id FROM work_units WHERE project_id = ? AND code = ?',
        [projectId, unitCode],
      );
      if (!unit) return { label: '查询单元工程量', summary: '未找到指定单元', resultForLlm: { error: `未找到编码 ${unitCode}` } };
      if (!ctx.rbac.isSectionAllowed(access, unit.section_id)) {
        return { label: '查询单元工程量', summary: '无权访问该标段', resultForLlm: { error: '403 无权查看非授权标段单元' } };
      }
      const items = await ctx.db.query<Record<string, unknown>>(
        `SELECT b.code, b.name, b.category, b.unit, q.quantity, q.unit_price, q.amount
         FROM unit_boq_quantities q INNER JOIN boq_items b ON b.id = q.boq_item_id
         WHERE q.project_id = ? AND q.work_unit_id = ?`,
        [projectId, unit.id],
      );
      const filteredItems = items.filter((it) => {
        if (category && !String(it.category || '').toLowerCase().includes(category)) return false;
        if (kw && !`${it.code} ${it.name} ${it.category}`.toLowerCase().includes(kw)) return false;
        return true;
      });
      const sliced = filteredItems.slice(offset, offset + limit);
      const hasMore = offset + sliced.length < filteredItems.length;
      return {
        label: '查询单元工程量',
        summary: `${unit.code} 共 ${filteredItems.length} 项清单`,
        resultForLlm: {
          unit,
          total: filteredItems.length,
          offset,
          hasMore,
          nextOffset: hasMore ? offset + sliced.length : null,
          items: compact
            ? sliced.map((it) => ({ code: it.code, name: it.name, category: it.category, quantity: it.quantity }))
            : sliced,
        },
      };
    }

    const catalog = await listBoqCatalog(ctx, projectId, {
      keyword: kw,
      category,
      limit,
      offset,
    });
    return {
      label: '查询工程量清单',
      summary: `命中 ${catalog.total} 项，返回 ${catalog.returned} 项`,
      resultForLlm: compact
        ? {
            ...catalog,
            items: catalog.items.map((it) => ({ code: it.code, name: it.name, category: it.category })),
          }
        : (catalog as unknown as Record<string, unknown>),
    };
  }

  if (toolName === 'list_boq_catalog') {
    const catalog = await listBoqCatalog(ctx, projectId, {
      keyword: String(args.keyword || ''),
      category: String(args.category || ''),
      limit: Number(args.limit) || 100,
      offset: Number(args.offset) || 0,
    });
    return {
      label: '查询清单字典',
      summary: `共 ${catalog.totalCatalogCount} 项，命中 ${catalog.total} 项`,
      resultForLlm: catalog as unknown as Record<string, unknown>,
    };
  }

  if (toolName === 'analyze_units_by_boq') {
    const result = await analyzeUnitsByBoq(ctx, projectId, access, settings, {
      sectionCodes: Array.isArray(args.sectionCodes) ? args.sectionCodes.map(String) : undefined,
      stages: Array.isArray(args.stages) ? args.stages.map(String) : undefined,
      completedOnly: Boolean(args.completedOnly),
      uncompletedOnly: Boolean(args.uncompletedOnly),
      region: args.region ? String(args.region) : undefined,
      keyword: args.keyword ? String(args.keyword) : undefined,
      includeAny: Array.isArray(args.includeAny) ? args.includeAny.map(String) : undefined,
      includeAll: Array.isArray(args.includeAll) ? args.includeAll.map(String) : undefined,
      exclude: Array.isArray(args.exclude) ? args.exclude.map(String) : undefined,
      only: Array.isArray(args.only) ? args.only.map(String) : undefined,
      onlyMode: args.onlyMode as OnlyMode | undefined,
      auxiliaryCategories: Array.isArray(args.auxiliaryCategories) ? args.auxiliaryCategories.map(String) : undefined,
      groupBy: Array.isArray(args.groupBy) ? args.groupBy.map(String) : undefined,
      includeRows: Boolean(args.includeRows),
      limit: Math.min(Math.max(Number(args.limit) || 30, 1), 200),
      offset: Math.max(Number(args.offset) || 0, 0),
      compact: Boolean(args.compact),
    });
    return {
      label: '跨表集合统计分析',
      summary: `匹配 ${result.matchedUnitCount} 个，分 ${result.groups.length} 组`,
      resultForLlm: result as unknown as Record<string, unknown>,
    };
  }

  if (toolName === 'export_dataset_csv') {
    const source = String(args.source || 'unit_boq_analysis');
    const maxRows = Math.min(Math.max(Number(args.limit) || 2000, 1), 5000);
    let columns: Array<{ key: string; label: string }> = [];
    let rows: Array<Record<string, unknown>> = [];
    let defaultName = 'export.csv';

    if (source === 'unit_boq_analysis') {
      const res = await analyzeUnitsByBoq(ctx, projectId, access, settings, {
        sectionCodes: Array.isArray(args.sectionCodes) ? args.sectionCodes.map(String) : undefined,
        stages: Array.isArray(args.stages) ? args.stages.map(String) : undefined,
        completedOnly: Boolean(args.completedOnly),
        uncompletedOnly: Boolean(args.uncompletedOnly),
        keyword: args.keyword ? String(args.keyword) : undefined,
        includeAny: Array.isArray(args.includeAny) ? args.includeAny.map(String) : undefined,
        includeAll: Array.isArray(args.includeAll) ? args.includeAll.map(String) : undefined,
        exclude: Array.isArray(args.exclude) ? args.exclude.map(String) : undefined,
        only: Array.isArray(args.only) ? args.only.map(String) : undefined,
        onlyMode: args.onlyMode as OnlyMode | undefined,
        includeRows: true,
        limit: maxRows,
      });
      columns = res.rowColumns;
      rows = res.rows;
      defaultName = `unit_boq_export_${todayDate()}.csv`;
    } else if (source === 'units') {
      const kw = String(args.keyword || '').trim().toLowerCase();
      const secFilter = Array.isArray(args.sectionCodes)
        ? new Set(args.sectionCodes.map((s) => String(s).trim().toLowerCase()).filter(Boolean))
        : null;
      const stageFilter = Array.isArray(args.stages)
        ? new Set(args.stages.map((s) => String(s).trim()).filter(Boolean))
        : null;
      const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
      const completedOnly = Boolean(args.completedOnly);
      const uncompletedOnly = !completedOnly && Boolean(args.uncompletedOnly);
      const raw = await ctx.db.query<Record<string, unknown>>(
        `SELECT u.code, u.name, u.section_id, u.region, u.current_stage, u.estimated_amount, u.is_settled, s.code AS section_code
         FROM work_units u LEFT JOIN sections s ON s.id = u.section_id
         WHERE u.project_id = ? ORDER BY s.code ASC, u.code ASC`,
        [projectId],
      );
      rows = raw
        .filter((r) => ctx.rbac.isSectionAllowed(access, r.section_id ? String(r.section_id) : null))
        .filter((r) => !secFilter || secFilter.size === 0 || secFilter.has(String(r.section_code || '').toLowerCase()))
        .filter((r) => !stageFilter || stageFilter.size === 0 || stageFilter.has(String(r.current_stage || '')))
        .filter((r) => {
          const done = isUnitCompleted(String(r.current_stage || ''), completedStages);
          if (completedOnly && !done) return false;
          if (uncompletedOnly && done) return false;
          return true;
        })
        .filter((r) => !kw || `${r.code} ${r.name} ${r.region} ${r.section_code}`.toLowerCase().includes(kw))
        .slice(0, maxRows)
        .map((r) => ({
          code: r.code,
          name: r.name,
          sectionCode: r.section_code || '',
          region: r.region || '',
          currentStage: r.current_stage || '',
          estimatedAmount: toSafeNumber(r.estimated_amount),
          isSettled: Number(r.is_settled || 0) === 1 ? '已结算' : '未结算',
        }));
      columns = [
        { key: 'code', label: '编码' },
        { key: 'name', label: '名称' },
        { key: 'sectionCode', label: '标段' },
        { key: 'region', label: '区域' },
        { key: 'currentStage', label: '当前阶段' },
        { key: 'estimatedAmount', label: '估算造价(元)' },
        { key: 'isSettled', label: '是否结算' },
      ];
      defaultName = `units_export_${todayDate()}.csv`;
    } else if (source === 'boq') {
      const cat = await listBoqCatalog(ctx, projectId, {
        keyword: String(args.keyword || ''),
        limit: Math.min(maxRows, 500),
      });
      rows = cat.items;
      columns = [
        { key: 'code', label: '清单编码' },
        { key: 'category', label: '类别' },
        { key: 'name', label: '名称' },
        { key: 'spec', label: '规格型号' },
        { key: 'unit', label: '单位' },
        { key: 'unitPrice', label: '单价(元)' },
      ];
      defaultName = `boq_catalog_${todayDate()}.csv`;
    } else if (source === 'ledger') {
      const rType = String(args.resourceType || '').trim();
      const kw = String(args.keyword || '').trim().toLowerCase();
      const raw = await ctx.db.query<Record<string, unknown>>(
        `SELECT l.resource_type, l.title, l.record_no, l.status, l.record_date, l.due_date, l.amount, l.section_id, s.code AS section_code
         FROM ledger_records l LEFT JOIN sections s ON s.id = l.section_id
         WHERE l.project_id = ? ${rType ? 'AND l.resource_type = ?' : ''}
         ORDER BY l.created_at DESC`,
        rType ? [projectId, rType] : [projectId],
      );
      rows = raw
        .filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(access, String(r.section_id)))
        .filter((r) => !kw || `${r.title} ${r.record_no} ${r.status}`.toLowerCase().includes(kw))
        .slice(0, maxRows)
        .map((r) => ({
          resourceType: r.resource_type,
          sectionCode: r.section_code || '',
          title: r.title,
          recordNo: r.record_no || '',
          status: r.status || '',
          recordDate: r.record_date || '',
          dueDate: r.due_date || '',
          amount: toSafeNumber(r.amount),
        }));
      columns = [
        { key: 'resourceType', label: '台账类别' },
        { key: 'sectionCode', label: '标段' },
        { key: 'title', label: '标题' },
        { key: 'recordNo', label: '编号' },
        { key: 'status', label: '状态' },
        { key: 'recordDate', label: '登记日期' },
        { key: 'dueDate', label: '到期日期' },
        { key: 'amount', label: '金额(元)' },
      ];
      defaultName = `ledger_${rType || 'all'}_${todayDate()}.csv`;
    }

    const rawFileName = String(args.fileName || defaultName).trim().replace(/[\\/:*?"<>|]/g, '_') || defaultName;
    const fileName = rawFileName.toLowerCase().endsWith('.csv') ? rawFileName : `${rawFileName}.csv`;
    const csvContent = buildCsvWithBom(columns, rows);
    const byteSize = Buffer.byteLength(csvContent, 'utf8');
    const exportId = `exp_${crypto.randomBytes(6).toString('hex')}`;
    const exportCard: AiExportCard = {
      exportId,
      fileName,
      mimeType: 'text/csv;charset=utf-8',
      rowCount: rows.length,
      columns: columns.map((c) => c.label),
      byteSize,
      csvContent,
      summary: `共 ${rows.length} 行 × ${columns.length} 列（UTF-8 BOM）`,
    };

    return {
      label: '生成 CSV 导出卡片',
      summary: `${fileName}（${rows.length} 行）`,
      exportCard,
      resultForLlm: {
        exportCreated: true,
        exportId,
        fileName,
        rowCount: rows.length,
        columns: exportCard.columns,
        byteSize,
        note: '完整 CSV 文件已通过旁路透传给前端渲染可下载卡片，请直接告知用户点击下方卡片下载即可。',
      },
    };
  }

  if (toolName === 'query_progress_and_alerts') {
    const [sections, units, baselines, alerts] = await Promise.all([
      ctx.db.query<Record<string, unknown>>('SELECT id, code, name, section_type, contract_amount FROM sections WHERE project_id = ? ORDER BY code ASC', [projectId]),
      ctx.db.query<Record<string, unknown>>('SELECT id, section_id, current_stage FROM work_units WHERE project_id = ?', [projectId]),
      ctx.db.query<Record<string, unknown>>('SELECT section_id, unit_price, completed_qty FROM boq_section_baselines WHERE project_id = ?', [projectId]),
      collectProjectAlerts(ctx.db, projectId, access.sectionScopes),
    ]);
    const visUnits = units.filter((u) => ctx.rbac.isSectionAllowed(access, u.section_id ? String(u.section_id) : null));
    const visSecs = sections.filter((s) => ctx.rbac.isSectionAllowed(access, String(s.id)));
    const doneUnits = visUnits.filter((u) => isUnitCompleted(String(u.current_stage), completedStages)).length;
    const totalContract = round2(visSecs.filter((s) => s.section_type === '施工').reduce((a, s) => a + toSafeNumber(s.contract_amount), 0));
    const totalOutput = round2(
      baselines
        .filter((b) => ctx.rbac.isSectionAllowed(access, String(b.section_id)))
        .reduce((a, b) => a + toSafeNumber(b.completed_qty) * toSafeNumber(b.unit_price), 0),
    );
    const sectionStats = visSecs.map((s) => {
      const sid = String(s.id);
      const sUnits = visUnits.filter((u) => String(u.section_id || '') === sid);
      const sDone = sUnits.filter((u) => isUnitCompleted(String(u.current_stage), completedStages)).length;
      const sOut = round2(
        baselines
          .filter((b) => String(b.section_id || '') === sid)
          .reduce((a, b) => a + toSafeNumber(b.completed_qty) * toSafeNumber(b.unit_price), 0),
      );
      const sContract = round2(toSafeNumber(s.contract_amount));
      return {
        code: String(s.code || ''),
        name: String(s.name || ''),
        sectionType: String(s.section_type || ''),
        unitTotal: sUnits.length,
        completedUnits: sDone,
        completionRatePercent: calcRatePercent(sDone, sUnits.length),
        contractAmount: sContract,
        accumulatedOutputValue: sOut,
        contractProgressPercent: calcRatePercent(sOut, sContract),
      };
    });
    return {
      label: '查询项目进度与预警',
      summary: `完工 ${doneUnits}/${visUnits.length}，预警 ${alerts.length} 项`,
      resultForLlm: {
        unitTotal: visUnits.length,
        completedUnits: doneUnits,
        completionRatePercent: calcRatePercent(doneUnits, visUnits.length),
        totalContractAmount: totalContract,
        accumulatedOutputValue: totalOutput,
        contractProgressPercent: calcRatePercent(totalOutput, totalContract),
        sections: sectionStats,
        alerts: alerts.slice(0, 15),
      },
    };
  }

  if (toolName === 'query_ledger') {
    const rType = String(args.resourceType || '').trim();
    const kw = String(args.keyword || '').trim().toLowerCase();
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
    const offset = Math.max(Number(args.offset) || 0, 0);
    const compact = Boolean(args.compact);
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT l.resource_type, l.title, l.record_no, l.status, l.record_date, l.due_date, l.amount, l.section_id, s.code AS section_code
       FROM ledger_records l LEFT JOIN sections s ON s.id = l.section_id
       WHERE l.project_id = ? ${rType ? 'AND l.resource_type = ?' : ''}
       ORDER BY l.created_at DESC`,
      rType ? [projectId, rType] : [projectId],
    );
    const filtered = rows
      .filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(access, String(r.section_id)))
      .filter((r) => !kw || `${r.title} ${r.record_no} ${r.status}`.toLowerCase().includes(kw));
    const sliced = filtered.slice(offset, offset + limit);
    const hasMore = offset + sliced.length < filtered.length;
    return {
      label: '查询登记台账',
      summary: `命中 ${filtered.length} 条台账，返回 ${sliced.length} 条`,
      resultForLlm: {
        total: filtered.length,
        offset,
        returned: sliced.length,
        hasMore,
        nextOffset: hasMore ? offset + sliced.length : null,
        items: compact
          ? sliced.map((r) => ({ resourceType: r.resource_type, title: r.title, status: r.status, dueDate: r.due_date }))
          : sliced,
      },
    };
  }

  if (toolName === 'query_settlement') {
    const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };
    const [prepay, months] = await Promise.all([
      computeSectionPrepayMap(ctx, projectId, rates, access.sectionScopes),
      ctx.db.query<Record<string, unknown>>(
        `SELECT sm.month, sm.section_id, s.code AS section_code, sm.output_value, sm.advance_deduction, sm.actual_pay, sm.status
         FROM settlement_months sm INNER JOIN sections s ON s.id = sm.section_id
         WHERE sm.project_id = ? ORDER BY sm.month DESC`,
        [projectId],
      ),
    ]);
    const visMonths = months.filter((m) => ctx.rbac.isSectionAllowed(access, String(m.section_id)));
    return {
      label: '查询月度结算与预付款',
      summary: `已入账 ${visMonths.length} 期`,
      resultForLlm: { prepay: Object.values(prepay), recentMonths: visMonths.slice(0, 12) },
    };
  }

  if (toolName === 'query_health') {
    const alerts = await collectProjectAlerts(ctx.db, projectId, ['ALL']);
    const overdue = alerts.filter((a) => a.level === 'overdue');
    return {
      label: '执行跨表健康检查',
      summary: `发现 ${overdue.length} 条逾期预警`,
      resultForLlm: { overdueCount: overdue.length, alertsCount: alerts.length, overdueItems: overdue.slice(0, 10) },
    };
  }

  /* ---------------- 5 大草稿起草工具（绝不直接写库） ---------------- */

  if (toolName === 'draft_meeting_and_actions') {
    const data = {
      meetingTitle: String(args.meetingTitle || '').trim(),
      meetingDate: String(args.meetingDate || (!attachmentContext.fromAttachment ? todayDate() : '')).trim(),
      sectionCode: String(args.sectionCode || '').trim(),
      host: String(args.host || '').trim(),
      summary: String(args.summary || '').trim(),
      actions: Array.isArray(args.actions) ? args.actions : [],
      attachmentIds: attachmentContext.attachmentIds,
    };
    const extractionMeta = buildExtractionMeta(attachmentContext.fromAttachment, attachmentContext.sourceNames, [
      { key: 'meetingTitle', val: data.meetingTitle },
      { key: 'meetingDate', val: data.meetingDate },
      { key: 'host', val: data.host },
      { key: 'summary', val: data.summary },
    ]);
    const draft: AiDraftCard = {
      draftId: makeDraftId(String(args.replaceDraftId || '')),
      clientRequestId: makeClientRequestId(),
      kind: 'meeting_bundle',
      title: '会议纪要与决议待办草稿',
      summary: `${data.meetingTitle || '待补充会议主题'}（含 ${data.actions.length} 条待办）`,
      data,
      extractionMeta,
      status: 'pending',
    };
    return {
      label: '生成会议与待办草稿',
      summary: draft.summary || '草稿已就绪',
      draft,
      resultForLlm: { draftCreated: true, draftId: draft.draftId, needUserConfirm: true },
    };
  }

  if (toolName === 'draft_supervision') {
    const data = {
      title: String(args.title || '').trim(),
      noticeType: String(args.noticeType || '监理通知书'),
      sectionCode: String(args.sectionCode || '').trim(),
      workUnitCode: String(args.workUnitCode || '').trim(),
      recordDate: String(args.recordDate || (!attachmentContext.fromAttachment ? todayDate() : '')).trim(),
      dueDate: String(args.dueDate || '').trim(),
      clauseNo: String(args.clauseNo || '').trim(),
      amount: toSafeNumber(args.amount),
      facts: String(args.facts || '').trim(),
      requirement: String(args.requirement || '').trim(),
      attachmentIds: attachmentContext.attachmentIds,
    };
    const extractionMeta = buildExtractionMeta(attachmentContext.fromAttachment, attachmentContext.sourceNames, [
      { key: 'title', val: data.title },
      { key: 'recordDate', val: data.recordDate },
      { key: 'dueDate', val: data.dueDate },
      { key: 'facts', val: data.facts },
      { key: 'requirement', val: data.requirement },
    ]);
    const draft: AiDraftCard = {
      draftId: makeDraftId(String(args.replaceDraftId || '')),
      clientRequestId: makeClientRequestId(),
      kind: 'supervision',
      title: `${data.noticeType}草稿`,
      summary: data.title || '待补充记录标题',
      data,
      extractionMeta,
      status: 'pending',
    };
    return {
      label: '生成监理记录草稿',
      summary: draft.summary || '草稿已就绪',
      draft,
      resultForLlm: { draftCreated: true, draftId: draft.draftId, needUserConfirm: true },
    };
  }

  if (toolName === 'draft_change_request') {
    const data = {
      title: String(args.title || '').trim(),
      sectionCode: String(args.sectionCode || '').trim(),
      amount: toSafeNumber(args.amount),
      reason: String(args.reason || '').trim(),
      recordDate: todayDate(),
      attachmentIds: attachmentContext.attachmentIds,
    };
    const draft: AiDraftCard = {
      draftId: makeDraftId(String(args.replaceDraftId || '')),
      clientRequestId: makeClientRequestId(),
      kind: 'change_request',
      title: '工程变更申请草稿',
      summary: `${data.title || '变更申请'}（估算 ¥${data.amount.toLocaleString('zh-CN')}）`,
      data,
      status: 'pending',
    };
    return {
      label: '生成工程变更草稿',
      summary: draft.summary || '草稿已就绪',
      draft,
      resultForLlm: { draftCreated: true, draftId: draft.draftId, needUserConfirm: true },
    };
  }

  if (toolName === 'draft_unit_progress') {
    const kw = String(args.keyword || '').trim().toLowerCase();
    const targetStage = String(args.targetStage || '已完工').trim();
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT u.id, u.code, u.name, u.section_id, u.current_stage, s.code AS section_code
       FROM work_units u LEFT JOIN sections s ON s.id = u.section_id
       WHERE u.project_id = ?`,
      [projectId],
    );
    const hits = rows
      .filter((r) => ctx.rbac.isSectionAllowed(access, r.section_id ? String(r.section_id) : null))
      .filter((r) => `${r.code} ${r.name}`.toLowerCase().includes(kw));

    if (hits.length === 0) {
      return {
        label: '单元进度草稿',
        summary: '未匹配到作业单元',
        resultForLlm: { found: 0, msg: `未在您授权标段内找到匹配 [${args.keyword}] 的作业单元` },
      };
    }

    // 命中多个时返回消歧候选按钮，绝不替用户瞎猜
    const exact = hits.find((h) => String(h.code).toLowerCase() === kw || String(h.name).toLowerCase() === kw);
    if (hits.length > 1 && !exact) {
      const candidates: AiCandidateItem[] = hits.slice(0, 8).map((h) => ({
        id: String(h.id),
        code: String(h.code),
        name: String(h.name),
        sectionCode: String(h.section_code || ''),
        currentStage: String(h.current_stage),
        targetStage,
      }));
      return {
        label: '作业单元消歧',
        summary: `命中 ${hits.length} 个候选，请点击确认`,
        candidates,
        resultForLlm: { needDisambiguation: true, candidates },
      };
    }

    const picked = exact || hits[0];
    const draft: AiDraftCard = {
      draftId: makeDraftId(String(args.replaceDraftId || '')),
      clientRequestId: makeClientRequestId(),
      kind: 'unit_progress',
      title: `${settings.unitLabel || '作业单元'}阶段推进草稿`,
      summary: `[${picked.code}] ${picked.name}：${picked.current_stage} → ${targetStage}`,
      data: {
        unitId: String(picked.id),
        unitCode: String(picked.code),
        unitName: String(picked.name),
        fromStage: String(picked.current_stage),
        targetStage,
        stageDate: String(args.stageDate || todayDate()),
        teamName: String(args.teamName || ''),
      },
      status: 'pending',
    };
    return {
      label: '生成进度推进草稿',
      summary: draft.summary || '草稿已就绪',
      draft,
      resultForLlm: { draftCreated: true, draftId: draft.draftId, needUserConfirm: true },
    };
  }

  if (toolName === 'draft_dashboard_widget') {
    const prompt = String(args.prompt || '').trim();
    const validWidgetTypes = [
      'bar_chart',
      'pie_donut',
      'trend_line',
      'kpi_card',
      'gauge_ring',
      'progress_bar',
      'gantt_timeline',
      'schedule_curve',
      'alert_feed',
      'summary_table',
    ];
    const rawType = String(args.widgetType || '').trim();
    const preferredType = validWidgetTypes.includes(rawType) ? (rawType as never) : undefined;
    const rawOrient = String(args.orientation || '').trim();
    const preferredOrientation = rawOrient === 'vertical' || rawOrient === 'horizontal' ? rawOrient : undefined;
    const widget = buildLocalFallbackWidget(prompt, {
      unitLabel: settings.unitLabel,
      unitFields: settings.unitFields,
      boqFields: settings.boqFields,
      preferredType,
      preferredOrientation,
    });
    const draft: AiDraftCard = {
      draftId: makeDraftId(String(args.replaceDraftId || '')),
      clientRequestId: makeClientRequestId(),
      kind: 'dashboard_widget',
      title: '新建总览看板卡片草稿',
      summary: `${widget.title} (${widget.type})`,
      data: { widget },
      status: 'pending',
    };
    return {
      label: '生成看板卡片草稿',
      summary: draft.summary || '草稿已就绪',
      draft,
      resultForLlm: { draftCreated: true, draftId: draft.draftId, widget },
    };
  }

  if (toolName === 'list_doc_templates') {
    const kw = String(args.keyword || '').trim().toLowerCase();
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT id, name, category, biz_type, format, tags_json, version, is_active FROM doc_templates WHERE project_id = ? AND is_active = 1 ORDER BY updated_at DESC',
      [projectId],
    );
    const items = rows
      .filter((r) => !kw || `${r.name} ${r.category} ${r.tags_json} ${r.format}`.toLowerCase().includes(kw))
      .map((r) => ({
        id: r.id,
        name: r.name,
        category: r.category,
        bizType: r.biz_type,
        format: r.format,
        tags: JSON.parse(String(r.tags_json || '[]')),
        version: r.version,
      }));
    return {
      label: '检索文档模板',
      summary: `命中 ${items.length} 个已发布模板`,
      resultForLlm: {
        total: items.length,
        templates: items,
        note: items.length
          ? '仅返回当前项目中已发布（is_active=1）的文档模板。'
          : '当前项目暂无已发布（is_active=1）的文档模板；请先在「文档与签章」中心创建并发布模板，或确认是否改用文本草稿。',
      },
    };
  }

  if (toolName === 'query_daily_brief') {
    const preview = await buildDailyBriefPreview(ctx, projectId, access.sectionScopes, String(args.date || ''));
    return {
      label: '查询项目日报与卡点',
      summary: `完工 ${preview.stats.completedUnits}/${preview.stats.totalUnits}，未闭环卡点 ${preview.stats.openIssues}`,
      resultForLlm: {
        date: preview.date,
        stats: preview.stats,
        missingSections: preview.missingSections.map((m) => `${m.code} ${m.name}`),
        openIssues: preview.openIssues.slice(0, 10),
        markdownText: preview.markdownText,
      },
    };
  }

  if (toolName === 'query_scheduled_tasks') {
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT id, name, task_type, schedule_kind, run_time, recipient_mode, enabled, last_status, last_summary FROM scheduled_tasks WHERE project_id = ? ORDER BY created_at DESC LIMIT 20',
      [projectId],
    );
    return {
      label: '查询定时任务',
      summary: `共 ${rows.length} 条任务`,
      resultForLlm: { total: rows.length, tasks: rows },
    };
  }

  if (toolName === 'draft_document') {
    const kw = String(args.templateKeyword || '').trim().toLowerCase();
    const rows = await ctx.db.query<{ id: string; name: string; format: string; biz_type: string; tags_json: string }>(
      'SELECT id, name, format, biz_type, tags_json FROM doc_templates WHERE project_id = ? AND is_active = 1 ORDER BY updated_at DESC',
      [projectId],
    );
    const hit = rows.find((r) => !kw || `${r.name} ${r.tags_json} ${r.format}`.toLowerCase().includes(kw)) || rows[0];
    const draft: AiDraftCard = {
      draftId: makeDraftId(args.replaceDraftId ? String(args.replaceDraftId) : undefined),
      clientRequestId: makeClientRequestId(),
      kind: 'document_draft',
      title: `起草文档：${String(args.title || hit?.name || '工程文档')}`,
      data: {
        templateId: hit?.id || '',
        templateName: hit?.name || '未找到启用模板（请先前往文档中心导入）',
        title: String(args.title || hit?.name || '工程文档'),
        sectionCode: String(args.sectionCode || ''),
      },
      status: 'pending',
    };
    return {
      label: '起草文档跳转卡片',
      summary: hit ? `已匹配模板「${hit.name}」` : '暂未找到启用模板',
      draft,
      resultForLlm: { matchedTemplate: hit?.name || null, draftId: draft.draftId },
    };
  }

  if (toolName === 'draft_daily_report') {
    const draft: AiDraftCard = {
      draftId: makeDraftId(args.replaceDraftId ? String(args.replaceDraftId) : undefined),
      clientRequestId: makeClientRequestId(),
      kind: 'daily_report',
      title: '标段每日速报草稿',
      data: {
        sectionCode: String(args.sectionCode || ''),
        reportDate: String(args.reportDate || todayDate()),
        progressSummary: String(args.progressSummary || ''),
        nextPlan: String(args.nextPlan || ''),
        issueNote: String(args.issueNote || ''),
        weatherNote: String(args.weatherNote || ''),
      },
      status: 'pending',
    };
    return {
      label: '起草每日速报',
      summary: `已生成 ${draft.data.reportDate} 速报草稿`,
      draft,
      resultForLlm: { draftId: draft.draftId },
    };
  }

  if (toolName === 'draft_unit_issue') {
    const draft: AiDraftCard = {
      draftId: makeDraftId(args.replaceDraftId ? String(args.replaceDraftId) : undefined),
      clientRequestId: makeClientRequestId(),
      kind: 'unit_issue',
      title: `卡点登记：${String(args.title || '现场协调问题')}`,
      data: {
        title: String(args.title || ''),
        workUnitCode: String(args.workUnitCode || ''),
        sectionCode: String(args.sectionCode || ''),
        category: String(args.category || '现场协调'),
        severity: String(args.severity || '中'),
        description: String(args.description || ''),
        ownerParty: String(args.ownerParty || ''),
      },
      status: 'pending',
    };
    return {
      label: '起草单元卡点',
      summary: `已生成卡点草稿「${draft.data.title}」`,
      draft,
      resultForLlm: { draftId: draft.draftId },
    };
  }

  if (toolName === 'draft_scheduled_task') {
    const draft: AiDraftCard = {
      draftId: makeDraftId(args.replaceDraftId ? String(args.replaceDraftId) : undefined),
      clientRequestId: makeClientRequestId(),
      kind: 'scheduled_task',
      title: `定时任务：${String(args.name || '项目提醒任务')}`,
      data: {
        name: String(args.name || '每日项目简讯提醒'),
        taskType: String(args.taskType || 'daily_brief'),
        scheduleKind: String(args.scheduleKind || 'daily'),
        runTime: String(args.runTime || '08:30'),
        prompt: String(args.prompt || ''),
      },
      status: 'pending',
    };
    return {
      label: '起草定时任务',
      summary: `已生成定时任务草稿「${draft.data.name}」`,
      draft,
      resultForLlm: { draftId: draft.draftId },
    };
  }

  if (toolName === 'search_user_manual') {
    const res = searchUserManual(access, { q: String(args.query || '') });
    return {
      label: '检索使用手册',
      summary: `命中 ${res.sections.length} 个相关章节`,
      resultForLlm: res as unknown as Record<string, unknown>,
    };
  }

  if (toolName === 'query_user_feedback') {
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT feedback_no, category, priority, title, status, reply_text, created_at FROM user_feedback WHERE project_id = ? ORDER BY created_at DESC LIMIT 15',
      [projectId],
    );
    return {
      label: '查询反馈工单',
      summary: `共 ${rows.length} 条工单`,
      resultForLlm: { total: rows.length, items: rows },
    };
  }

  if (toolName === 'query_construction_plan') {
    const batches = await ctx.db.query<Record<string, unknown>>(
      `SELECT id, section_id, name, plan_type, plan_level, method, skill_id, baseline_version, start_date, end_date, unit_count
       FROM plan_batches WHERE project_id = ? AND status = 'active' ORDER BY updated_at DESC`,
      [projectId],
    );
    const scopedBatches = batches.filter((b) => ctx.rbac.isSectionAllowed(access, String(b.section_id)));
    const criticalTasks = scopedBatches.length
      ? await ctx.db.query<Record<string, unknown>>(
          `SELECT work_unit_name, planned_start_date, planned_end_date, planned_days
           FROM plan_items WHERE batch_id = ? AND is_critical = 1 ORDER BY seq_order ASC LIMIT 12`,
          [String(scopedBatches[0].id)],
        )
      : [];
    const readiness = await evaluateProjectReadiness(ctx, projectId, access.sectionScopes, settings);
    return {
      label: '查询施工规划与就绪度',
      summary: `激活批次 ${scopedBatches.length} 个，就绪 ${readiness.summary.ready}/${readiness.summary.total}，阻滞 ${readiness.summary.blocked}`,
      resultForLlm: { activeBatches: scopedBatches, criticalTasks, readinessSummary: readiness.summary },
    };
  }

  if (toolName === 'draft_construction_plan') {
    const profile = await buildProjectPlanningProfile(ctx, projectId, access.sectionScopes);
    const skills = await listProjectPlanningSkills(ctx, projectId);
    const skill =
      skills.find((s) => s.id === String(args.skillId || profile.recommendedSkillId)) ||
      skills.find((s) => s.enabled) ||
      skills[0];
    const params = resolveMethodParams(settings, skill.defaultParams);
    const { draft } = buildLocalSkillDraft(profile, skill, params, {
      planLevel: (args.planLevel as 'master' | 'phase' | 'rolling') || 'phase',
      message: String(args.instruction || ''),
    });
    const cpm = computeCpmSchedule(draft.tasks, draft.startDate, {
      criticalFloatThresholdDays: params.cpm_wbs.criticalFloatThresholdDays,
    });
    const card: AiDraftCard = {
      draftId: makeDraftId(args.replaceDraftId ? String(args.replaceDraftId) : undefined),
      clientRequestId: makeClientRequestId(),
      kind: 'construction_plan',
      title: `施工规划草案：${draft.name}`,
      summary: `${skill.name} · ${cpm.tasks.length} 项任务 · 关键路径 ${cpm.criticalCount} 项（${cpm.startDate} ~ ${cpm.endDate}）`,
      data: {
        draft,
        lockAsBaseline: true,
        preview: {
          method: draft.method,
          skillName: skill.name,
          taskCount: cpm.tasks.length,
          criticalCount: cpm.criticalCount,
          startDate: cpm.startDate,
          endDate: cpm.endDate,
          totalDays: cpm.totalDays,
        },
      },
    };
    return {
      label: '起草施工规划',
      summary: `已生成「${draft.name}」（${cpm.tasks.length} 项任务，关键路径 ${cpm.criticalCount} 项）`,
      draft: card,
      resultForLlm: { draftId: card.draftId, preview: card.data.preview },
    };
  }

  if (toolName === 'draft_user_feedback') {
    const draft: AiDraftCard = {
      draftId: makeDraftId(args.replaceDraftId ? String(args.replaceDraftId) : undefined),
      clientRequestId: makeClientRequestId(),
      kind: 'user_feedback',
      title: `提交反馈：${String(args.title || '功能建议')}`,
      data: {
        category: String(args.category || '功能建议'),
        priority: String(args.priority || '中'),
        title: String(args.title || ''),
        description: String(args.description || ''),
      },
      status: 'pending',
    };
    return {
      label: '起草反馈工单',
      summary: `已生成反馈工单草稿「${draft.data.title}」`,
      draft,
      resultForLlm: { draftId: draft.draftId },
    };
  }

  return {
    label: toolName,
    summary: '未知工具',
    resultForLlm: { error: `不支持的 Tool: ${toolName}` },
  };
}

/**
 * 确定性幂等落库入口（完全绕过大模型，执行二次 RBAC + 标段 Scope 校验）
 */
export async function commitAiDraft(
  ctx: AppContext,
  projectId: string,
  user: AuthUserContext,
  access: ProjectAccessContext,
  settings: ProjectSettings,
  input: { clientRequestId: string; kind: AiDraftKind; data: Record<string, unknown> },
  idempotentTtlMinutes = 10,
): Promise<{ summary: string; createdIds: string[]; jumpUrl: string; idempotentReplay?: boolean }> {
  const reqKey = `${projectId}:${user.id}:${input.clientRequestId}`;
  const hit = COMMIT_IDEMPOTENT_CACHE.get(reqKey);
  if (hit && hit.exp > Date.now()) {
    return { ...hit.result, idempotentReplay: true };
  }

  const { writableKinds } = resolveAvailableCapabilities(access, settings);
  if (!writableKinds.includes(input.kind)) {
    throw new Error(`403:当前账号或项目未开放 [${input.kind}] 的起草落库权限`);
  }

  const now = nowTimestamp();
  const createdIds: string[] = [];
  let summary = '';
  let jumpUrl = `/p/${projectId}/ledger`;

  // 根据 sectionCode 解析 sectionId 并执行严格标段越权拦截
  const resolveSectionId = async (codeRaw?: unknown): Promise<string | null> => {
    const code = String(codeRaw || '').trim();
    if (!code) {
      if (!access.sectionScopes.includes('ALL')) {
        return access.sectionScopes[0] || null;
      }
      return null;
    }
    const sec = await ctx.db.queryOne<{ id: string }>('SELECT id FROM sections WHERE project_id = ? AND code = ?', [
      projectId,
      code,
    ]);
    if (!sec) throw new Error(`400:未找到标段编码 [${code}]`);
    if (!ctx.rbac.isSectionAllowed(access, sec.id)) {
      throw new Error(`403:无权向非授权标段 [${code}] 提交登记`);
    }
    return sec.id;
  };

  if (input.kind === 'meeting_bundle') {
    const d = input.data;
    const secId = await resolveSectionId(d.sectionCode);
    const mTitle = String(d.meetingTitle || '').trim();
    if (mTitle) {
      const mid = crypto.randomUUID();
      await ctx.db.run(
        `INSERT INTO ledger_records (
          id, project_id, section_id, resource_type, title, status, record_date, payload_json, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, 'meetings', ?, '已归档', ?, ?, ?, ?, ?)`,
        [
          mid,
          projectId,
          secId,
          mTitle,
          String(d.meetingDate || todayDate()),
          JSON.stringify({ host: d.host || '', summary: d.summary || '', attachmentIds: d.attachmentIds || [] }),
          user.id,
          now,
          now,
        ],
      );
      createdIds.push(mid);
    }
    const actions = Array.isArray(d.actions) ? d.actions : [];
    for (const act of actions as Array<Record<string, unknown>>) {
      if (!act?.title) continue;
      const aid = crypto.randomUUID();
      await ctx.db.run(
        `INSERT INTO ledger_records (
          id, project_id, section_id, resource_type, title, status, record_date, due_date, payload_json, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, 'actions', ?, '待办中', ?, ?, ?, ?, ?, ?)`,
        [
          aid,
          projectId,
          secId,
          String(act.title),
          todayDate(),
          String(act.dueDate || ''),
          JSON.stringify({ assignee: act.assignee || '', fromMeeting: mTitle }),
          user.id,
          now,
          now,
        ],
      );
      createdIds.push(aid);
    }
    summary = `已落库会议纪要及 ${actions.length} 条决议待办`;
    jumpUrl = `/p/${projectId}/ledger`;
  } else if (input.kind === 'supervision') {
    const d = input.data;
    const secId = await resolveSectionId(d.sectionCode);
    const sid = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO ledger_records (
        id, project_id, section_id, resource_type, title, record_no, status, record_date, due_date, amount, work_unit_code, payload_json, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, 'supervision', ?, ?, '待回复', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sid,
        projectId,
        secId,
        String(d.title || '现场工作记录'),
        `AI-${Date.now().toString(36).slice(-4).toUpperCase()}`,
        String(d.recordDate || todayDate()),
        String(d.dueDate || ''),
        toSafeNumber(d.amount),
        String(d.workUnitCode || ''),
        JSON.stringify({
          noticeType: d.noticeType || '监理通知书',
          clauseNo: d.clauseNo || '',
          facts: d.facts || '',
          requirement: d.requirement || '',
          attachmentIds: d.attachmentIds || [],
        }),
        user.id,
        now,
        now,
      ],
    );
    createdIds.push(sid);
    summary = `已登记 ${String(d.noticeType || '监理记录')}：${String(d.title || '')}`;
    jumpUrl = `/p/${projectId}/ledger`;
  } else if (input.kind === 'change_request') {
    const d = input.data;
    const secId = await resolveSectionId(d.sectionCode);
    const cid = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO ledger_records (
        id, project_id, section_id, resource_type, title, record_no, status, record_date, amount, payload_json, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, 'changes', ?, ?, '待审批', ?, ?, ?, ?, ?, ?)`,
      [
        cid,
        projectId,
        secId,
        String(d.title || '工程变更申请'),
        `BG-AI-${Date.now().toString(36).slice(-4).toUpperCase()}`,
        todayDate(),
        toSafeNumber(d.amount),
        JSON.stringify({ reason: d.reason || '', attachmentIds: d.attachmentIds || [] }),
        user.id,
        now,
        now,
      ],
    );
    createdIds.push(cid);
    summary = `已提交工程变更申请（待审批）：${String(d.title || '')}`;
    jumpUrl = `/p/${projectId}/ledger`;
  } else if (input.kind === 'unit_progress') {
    const d = input.data;
    const unitId = String(d.unitId || '');
    const targetStage = String(d.targetStage || '');
    const unit = await ctx.db.queryOne<{ id: string; code: string; section_id: string | null; current_stage: string; stage_dates_json: string }>(
      'SELECT id, code, section_id, current_stage, stage_dates_json FROM work_units WHERE id = ? AND project_id = ?',
      [unitId, projectId],
    );
    if (!unit) throw new Error('404:目标作业单元不存在');
    if (!ctx.rbac.isSectionAllowed(access, unit.section_id)) {
      throw new Error('403:无权推进非授权标段作业单元进度');
    }
    const stages = settings.stageConfig?.stages || [];
    const curIdx = stages.indexOf(unit.current_stage);
    const nextIdx = stages.indexOf(targetStage);
    if (nextIdx < 0) throw new Error(`400:未知阶段 [${targetStage}]`);
    if (curIdx >= 0 && nextIdx < curIdx) {
      throw new Error(`400:阶段 [${unit.current_stage}] 不能直接回退至 [${targetStage}]`);
    }

    const dates = JSON.parse(unit.stage_dates_json || '{}') as Record<string, string>;
    dates[targetStage] = String(d.stageDate || todayDate());

    await ctx.db.run('UPDATE work_units SET current_stage = ?, stage_dates_json = ?, updated_at = ? WHERE id = ?', [
      targetStage,
      JSON.stringify(dates),
      now,
      unit.id,
    ]);
    await ctx.db.run(
      `INSERT INTO unit_progress_logs (
        id, project_id, work_unit_id, from_stage, to_stage, is_reset, team_name, remark, operator_id, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, '通过 AI 会话助手确认推进', ?, ?)`,
      [crypto.randomUUID(), projectId, unit.id, unit.current_stage, targetStage, String(d.teamName || ''), user.id, now],
    );
    if (unit.section_id) await syncMilestonesInternal(ctx, projectId, [unit.section_id]);
    createdIds.push(unit.id);
    summary = `已将 [${unit.code}] 状态推进至 ${targetStage}`;
    jumpUrl = `/p/${projectId}/progress`;
  } else if (input.kind === 'dashboard_widget') {
    const widget = DashboardWidgetSchema.parse(input.data.widget);
    const view = await ctx.db.queryOne<{ id: string; layout_json: string }>(
      'SELECT id, layout_json FROM project_dashboards WHERE project_id = ? ORDER BY is_default DESC, updated_at DESC LIMIT 1',
      [projectId],
    );
    if (!view) throw new Error('404:未找到默认总览视图');
    const layout = JSON.parse(view.layout_json || '{"version":1,"widgets":[]}') as { version: 1; widgets: unknown[] };
    layout.widgets.push(widget);
    await ctx.db.run('UPDATE project_dashboards SET layout_json = ?, updated_at = ? WHERE id = ?', [
      JSON.stringify(layout),
      now,
      view.id,
    ]);
    createdIds.push(widget.id);
    summary = `已将卡片「${widget.title}」追加到项目默认总览驾驶舱`;
    jumpUrl = `/p/${projectId}/dashboard`;
  } else if (input.kind === 'document_draft') {
    const d = input.data;
    const tplId = String(d.templateId || '');
    const title = String(d.title || '工程文档');
    createdIds.push(tplId || 'doc');
    summary = `已准备文档「${title}」，可点击跳转进入文档中心可视化盖章工坊`;
    jumpUrl = `/p/${projectId}/docs?templateId=${encodeURIComponent(tplId)}&title=${encodeURIComponent(title)}`;
  } else if (input.kind === 'daily_report') {
    const d = input.data;
    const secId = await resolveSectionId(d.sectionCode);
    const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(String(d.reportDate || '')) ? String(d.reportDate) : todayDate();
    const progressSummary = String(d.progressSummary || '').trim();
    if (!progressSummary) throw new Error('400:每日速报进展内容不能为空');
    const existing = await ctx.db.queryOne<{ id: string }>(
      secId
        ? 'SELECT id FROM daily_reports WHERE project_id = ? AND section_id = ? AND report_date = ?'
        : 'SELECT id FROM daily_reports WHERE project_id = ? AND section_id IS NULL AND report_date = ?',
      secId ? [projectId, secId, reportDate] : [projectId, reportDate],
    );
    const rid = existing?.id || crypto.randomUUID();
    if (existing) {
      await ctx.db.run(
        'UPDATE daily_reports SET progress_summary = ?, next_plan = ?, issue_note = ?, weather_note = ?, updated_at = ? WHERE id = ?',
        [progressSummary, String(d.nextPlan || ''), String(d.issueNote || ''), String(d.weatherNote || ''), now, rid],
      );
    } else {
      await ctx.db.run(
        `INSERT INTO daily_reports (id, project_id, section_id, report_date, progress_summary, next_plan, issue_note, weather_note, metrics_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
        [rid, projectId, secId, reportDate, progressSummary, String(d.nextPlan || ''), String(d.issueNote || ''), String(d.weatherNote || ''), user.id, now, now],
      );
    }
    createdIds.push(rid);
    summary = `已落库 ${reportDate} 每日速报`;
    jumpUrl = `/p/${projectId}/daily`;
  } else if (input.kind === 'unit_issue') {
    const d = input.data;
    let secId = await resolveSectionId(d.sectionCode);
    let unitId: string | null = null;
    let unitCode = String(d.workUnitCode || '').trim();
    let unitName = '';
    if (unitCode) {
      const unit = await ctx.db.queryOne<{ id: string; code: string; name: string; section_id: string | null }>(
        'SELECT id, code, name, section_id FROM work_units WHERE project_id = ? AND code = ?',
        [projectId, unitCode],
      );
      if (unit) {
        if (!ctx.rbac.isSectionAllowed(access, unit.section_id)) {
          throw new Error(`403:无权登记非授权标段单元 [${unitCode}] 的卡点`);
        }
        unitId = unit.id;
        unitCode = unit.code;
        unitName = unit.name;
        if (!secId) secId = unit.section_id;
      }
    }
    const iid = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO unit_issues (id, project_id, section_id, work_unit_id, work_unit_code, work_unit_name, category, severity, title, description, owner_party, status, resolution, reported_by, closed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '待处理', '', ?, '', ?, ?)`,
      [
        iid,
        projectId,
        secId,
        unitId,
        unitCode,
        unitName,
        String(d.category || '现场协调'),
        String(d.severity || '中'),
        String(d.title || '现场协调卡点'),
        String(d.description || ''),
        String(d.ownerParty || ''),
        user.displayName || user.id,
        now,
        now,
      ],
    );
    createdIds.push(iid);
    summary = `已登记单元卡点：${String(d.title || '')}`;
    jumpUrl = `/p/${projectId}/daily`;
  } else if (input.kind === 'scheduled_task') {
    const d = input.data;
    const taskType = String(d.taskType || 'daily_brief');
    const prompt = String(d.prompt || '').trim();
    if (taskType === 'agent_prompt') {
      const guard = inspectPromptSecurity(prompt);
      if (!guard.allowed) throw new Error(`400:${guard.reason}`);
    }
    const tid = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO scheduled_tasks (id, project_id, name, task_type, schedule_kind, run_time, weekdays_json, day_of_month, run_date, recipient_mode, recipient_roles_json, prompt, enabled, owner_user_id, owner_name, owner_role, owner_scopes_json, last_run_slot, last_run_at, last_status, last_summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', 1, '', 'self', '[]', ?, 1, ?, ?, ?, ?, '', '', '', '', ?, ?)`,
      [
        tid,
        projectId,
        String(d.name || '个人定时提醒'),
        taskType,
        String(d.scheduleKind || 'daily'),
        /^\d{2}:\d{2}$/.test(String(d.runTime || '')) ? String(d.runTime) : '08:30',
        prompt,
        user.id,
        user.displayName,
        access.roleCode,
        JSON.stringify(access.sectionScopes),
        now,
        now,
      ],
    );
    createdIds.push(tid);
    summary = `已创建个人定时任务：${String(d.name || '')}`;
    jumpUrl = `/p/${projectId}/daily`;
  } else if (input.kind === 'user_feedback') {
    const d = input.data;
    const title = String(d.title || '').trim();
    if (!title) throw new Error('400:反馈标题不能为空');
    const created = await createFeedbackInternal(ctx, projectId, user, {
      category: String(d.category || '功能建议'),
      priority: String(d.priority || '中'),
      title,
      description: String(d.description || ''),
    });
    createdIds.push(created.id);
    summary = `已提交反馈工单 [${created.feedbackNo}]：${created.title}`;
    jumpUrl = `/p/${projectId}/dashboard`;
  } else if (input.kind === 'construction_plan') {
    const d = input.data;
    const rawDraft = d.draft && typeof d.draft === 'object' ? d.draft : d;
    const parsed = PlanningDraftSchema.safeParse(rawDraft);
    if (!parsed.success) {
      throw new Error(`400:规划草案校验失败：${parsed.error.issues[0]?.message || ''}`);
    }
    const applied = await applyPlanningDraftInternal(ctx, projectId, user.id, access.sectionScopes, {
      draft: parsed.data,
      lockAsBaseline: Boolean(d.lockAsBaseline ?? true),
    });
    createdIds.push(applied.batchId);
    summary = `已落库施工规划「${applied.name}」V${applied.baselineVersion}（${applied.taskCount} 项任务，关键路径 ${applied.criticalCount} 项）`;
    jumpUrl = `/p/${projectId}/planning`;
  }

  await writeAuditLog(ctx.db, {
    projectId,
    userId: user.id,
    action: 'AI_COMMIT',
    resourceType: input.kind,
    resourceId: createdIds[0] || '',
    summary,
  });

  const out = { summary, createdIds, jumpUrl };
  COMMIT_IDEMPOTENT_CACHE.set(reqKey, {
    exp: Date.now() + Math.max(idempotentTtlMinutes, 1) * 60 * 1000,
    result: out,
  });
  return out;
}

/** 导出供前端展示的可用能力名称映射 */
export function describeCapabilities(readTools: AgentReadToolKey[], writableKinds: AiDraftKind[]) {
  return {
    readToolLabels: AGENT_READ_TOOLS.filter((t) => readTools.includes(t.key)).map((t) => t.label),
    writableLabels: AGENT_WRITABLE_KINDS.filter((w) => writableKinds.includes(w.key)).map((w) => w.label),
  };
}
