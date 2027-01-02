/**
 * @module server/modules/ai-assistant
 * @description 通用型项目 AI 会话助手后端编排接口：
 * - GET  /api/v1/projects/:projectId/ai/status   返回助手运行态与当前用户可用能力边界
 * - POST /api/v1/projects/:projectId/ai/chat     多轮 Tool-Calling 编排（含视觉模型路由与纯文本降级、未配 Key 本地兜底）
 * - POST /api/v1/projects/:projectId/ai/commit   确定性两段式确认落库
 * - GET/POST/DELETE /api/v1/projects/:projectId/ai/sessions  多会话历史与未提交草稿持久化
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  type AiCandidateItem,
  type AiDraftCard,
  type AiDraftKind,
  type AiExportCard,
  type AiToolTraceItem,
  type ProjectSettings,
} from '@pmp/shared';
import { requireProjectModule, type AppContext } from '../core/context.js';
import { checkUserRateLimit, inspectPromptSecurity, sanitizeUntrustedDrafts } from '../core/ai-guard.js';
import { nowTimestamp, todayDate } from '../db/client.js';
import {
  buildOpenAiTools,
  commitAiDraft,
  describeCapabilities,
  executeToolCall,
  resolveAvailableCapabilities,
} from './ai-tools.js';
import { serializeToolOutput } from './unit-analytics.js';

const LEAKED_TOOL_TAG_PATTERNS: RegExp[] = [
  /<tool_calls?\b[^>]*>[\s\S]*?<\/tool_calls?>/gi,
  /<function_calls?\b[^>]*>[\s\S]*?<\/function_calls?>/gi,
  /<\|tool_call_begin\|>[\s\S]*?<\|tool_call_end\|>/gi,
  /<\|tool_calls_section_begin\|>[\s\S]*?<\|tool_calls_section_end\|>/gi,
  /<\/?(?:tool_calls?|function_calls?)(?::[^>\s]*)?[^>]*>/gi,
  /<\|tool_call(?:s_section)?_(?:begin|end)\|>/gi,
];

/**
 * 检测并剥离上游网关未解析的原始 <tool_call> / <tool_calls:...> / <function_calls> 等协议标记
 */
export function detectAndCleanLeakedToolTags(raw: string): { cleaned: string; hadLeak: boolean } {
  const input = String(raw || '');
  let cleaned = input;
  let hadLeak = false;
  for (const re of LEAKED_TOOL_TAG_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(cleaned)) {
      hadLeak = true;
      re.lastIndex = 0;
      cleaned = cleaned.replace(re, '');
    }
  }
  if (hadLeak) {
    cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  }
  return { cleaned, hadLeak };
}

/** 清洗待持久化的历史消息：剥离残留 base64 图片，并对超大 CSV 导出内容归档防止撑爆存储 */
function sanitizeMessagesForPersistence(rawMessages: unknown[]): unknown[] {
  const list = Array.isArray(rawMessages) ? rawMessages.slice(-40) : [];
  const MAX_SINGLE_CSV_CHARS = 24000;
  const MAX_TOTAL_BYTES = 200000;

  const cleaned = list.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const msg = { ...(item as Record<string, unknown>) };
    if (Array.isArray(msg.attachments)) {
      msg.attachments = msg.attachments.map((att) => {
        if (!att || typeof att !== 'object') return att;
        const a = { ...(att as Record<string, unknown>) };
        delete a.imageBase64;
        return a;
      });
    }
    if (Array.isArray(msg.exports)) {
      msg.exports = msg.exports.map((exp) => {
        if (!exp || typeof exp !== 'object') return exp;
        const e = { ...(exp as Record<string, unknown>) };
        if (typeof e.csvContent === 'string' && e.csvContent.length > MAX_SINGLE_CSV_CHARS) {
          delete e.csvContent;
          e.archived = true;
          e.summary = `${String(e.summary || '')}（文件较大已自动归档元数据，如需再次下载请重新发起导出）`.trim();
        }
        return e;
      });
    }
    return msg;
  });

  if (JSON.stringify(cleaned).length > MAX_TOTAL_BYTES) {
    for (const item of cleaned) {
      if (!item || typeof item !== 'object') continue;
      const msg = item as Record<string, unknown>;
      if (!Array.isArray(msg.exports)) continue;
      for (const exp of msg.exports) {
        if (!exp || typeof exp !== 'object') continue;
        const e = exp as Record<string, unknown>;
        if (typeof e.csvContent === 'string') {
          delete e.csvContent;
          e.archived = true;
          e.summary = `${String(e.summary || '')}（会话总体积超限，已归档导出内容）`.trim();
        }
      }
    }
  }
  return cleaned;
}

interface ChatAttachmentInput {
  id?: string;
  name: string;
  mimeType?: string;
  textContent?: string;
  imageBase64?: string;
}

/** 写入 ai_call_logs 调用监控流水 */
async function recordAiCallLog(
  ctx: AppContext,
  entry: {
    projectId: string;
    userId: string;
    scene: string;
    mode: string;
    model: string;
    tools: string[];
    durationMs: number;
    ok: boolean;
    errorMsg?: string;
  },
) {
  try {
    await ctx.db.run(
      `INSERT INTO ai_call_logs (id, project_id, user_id, scene, mode, model, tools_json, duration_ms, ok, error_msg, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        entry.projectId,
        entry.userId,
        entry.scene,
        entry.mode,
        entry.model,
        JSON.stringify(entry.tools),
        entry.durationMs,
        entry.ok ? 1 : 0,
        entry.errorMsg || '',
        nowTimestamp(),
      ],
    );
  } catch {
    // 监控记录失败不阻断对话返回
  }
}

/** 未配置外部 AI 网关时的本地规则智能兜底处理器（完整支持查数、单元消歧与两段式草稿演示） */
async function runLocalFallbackChat(
  ctx: AppContext,
  projectId: string,
  access: Parameters<typeof resolveAvailableCapabilities>[0],
  settings: ProjectSettings,
  message: string,
  readTools: ReturnType<typeof resolveAvailableCapabilities>['readTools'],
  writableKinds: ReturnType<typeof resolveAvailableCapabilities>['writableKinds'],
  attachmentCtx: { fromAttachment: boolean; sourceNames: string[]; attachmentIds: string[] },
): Promise<{
  reply: string;
  drafts: AiDraftCard[];
  exports: AiExportCard[];
  candidates: AiCandidateItem[];
  toolTrace: AiToolTraceItem[];
}> {
  const text = message.trim();
  const drafts: AiDraftCard[] = [];
  const exports: AiExportCard[] = [];
  let candidates: AiCandidateItem[] = [];
  const toolTrace: AiToolTraceItem[] = [];

  const buildAnalysisMarkdownTable = (res: Record<string, unknown>, groupBy: string[]): string => {
    const groups = (res.groups as Array<{
      key: string;
      unitCount: number;
      completedCount: number;
      estimatedAmount: number;
    }>) || [];
    const dimLabel =
      groupBy[0] === 'region'
        ? '区域'
        : groupBy[0] === 'stage' || groupBy[0] === 'currentStage'
          ? '当前阶段'
          : '标段';
    const header = `| ${dimLabel} | 总数 | 已完工 | 完工率 | 估算造价(元) |\n|---|---:|---:|---:|---:|`;
    const body = groups.map((g) => {
      const rate = g.unitCount > 0 ? ((g.completedCount / g.unitCount) * 100).toFixed(1) : '0.0';
      return `| ${g.key} | ${g.unitCount} | ${g.completedCount} | ${rate}% | ¥${Number(g.estimatedAmount || 0).toLocaleString('zh-CN')} |`;
    });
    return groups.length ? [header, ...body].join('\n') : '暂无匹配统计数据。';
  };

  // 1. 识别写意图（生成两段式草稿卡片）
  if (/会议|纪要|协调会|待办/.test(text) && writableKinds.includes('meeting_bundle')) {
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_meeting_and_actions',
      {
        meetingTitle: text.slice(0, 32),
        summary: text,
        actions: [{ title: text.length > 10 ? `跟进落实：${text.slice(0, 28)}` : '待补充决议待办事项' }],
      },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_meeting_and_actions', label: out.label, ok: true, summary: out.summary });
    return {
      reply: '已为您整理**会议纪要与决议待办草稿**（当前使用内置本地解析模式）。请核对下方卡片内容并按需增改，确认无误后点击 **「确认提交」** 落库。',
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/监理|违约|巡视|旁站|整改通知/.test(text) && writableKinds.includes('supervision')) {
    const isBreach = /违约/.test(text);
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_supervision',
      {
        title: text.slice(0, 32),
        noticeType: isBreach ? '违约通知书' : '监理通知书',
        facts: text,
        requirement: '请相关施工单位按合同要求限期整改并报监理复核。',
      },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_supervision', label: out.label, ok: true, summary: out.summary });
    return {
      reply: `已为您起草 **${isBreach ? '违约通知书' : '监理通知书'}** 草稿，请在下方卡片核对条款、金额与事实描述后点击 **「确认提交」**。`,
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/变更|签证/.test(text) && /申请|登记|新增|发起/.test(text) && writableKinds.includes('change_request')) {
    const amtMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:元|万)/);
    const rawAmt = amtMatch ? Number(amtMatch[1]) * (amtMatch[0].includes('万') ? 10000 : 1) : 0;
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_change_request',
      { title: text.slice(0, 32), amount: rawAmt, reason: text },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_change_request', label: out.label, ok: true, summary: out.summary });
    return {
      reply: '已起草**工程变更申请**，请核对估算金额与所属标段后点击 **「确认提交」**。',
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/(生成|制定|起草|做个?|编制).{0,8}(施工规划|排期|基准计划|流水计划|进度计划)/.test(text) && writableKinds.includes('construction_plan')) {
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_construction_plan',
      { instruction: text },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_construction_plan', label: out.label, ok: true, summary: out.summary });
    return {
      reply: `已结合本项目画像与推荐规划 Skill 生成结构化 **施工规划草案**。\n点击 **「确认提交」** 即可落库为基准计划并联动横道图与序时曲线，或前往「施工规划」工作台进行多轮对话精调。`,
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/施工规划|关键路径|流水施工|排期|就绪度|开工就绪/.test(text) && readTools.includes('query_construction_plan')) {
    const out = await executeToolCall(ctx, projectId, access, settings, 'query_construction_plan', {}, attachmentCtx);
    toolTrace.push({ tool: 'query_construction_plan', label: out.label, ok: true, summary: out.summary });
    const rd = out.resultForLlm.readinessSummary as { total: number; ready: number; warn: number; blocked: number };
    const batches = (out.resultForLlm.activeBatches as Array<{ name: string; method: string; start_date: string; end_date: string; baseline_version: number }>) || [];
    const lines = [
      `### 当前施工规划概览`,
      `- 激活计划批次：**${batches.length}** 个`,
      ...batches.map((b) => `  - **${b.name}**（V${b.baseline_version || 1} · ${b.method} · ${b.start_date} ~ ${b.end_date}）`),
      `- 作业单元开工就绪度：就绪 **${rd?.ready ?? 0}** / 预警 **${rd?.warn ?? 0}** / 阻滞 **${rd?.blocked ?? 0}**（共 ${rd?.total ?? 0}）`,
    ];
    return { reply: lines.join('\n'), drafts, exports, candidates, toolTrace };
  }

  if (/反馈|报\s*bug|报错|提建议|优化建议|权限申请/i.test(text) && writableKinds.includes('user_feedback')) {
    const isBug = /bug|报错|异常|错误/i.test(text);
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_user_feedback',
      {
        category: /权限/.test(text) ? '权限申请' : isBug ? 'Bug报错' : '功能建议',
        priority: /紧急|严重/.test(text) ? '高' : '中',
        title: text.slice(0, 32),
        description: text,
      },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_user_feedback', label: out.label, ok: true, summary: out.summary });
    return {
      reply: '已为您起草**用户反馈工单**，确认分类与描述后点击 **「确认提交」** 即可生成工单号并通知管理员。',
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/怎么|如何|使用手册|操作步骤|在哪|找不到|看不到/.test(text) && readTools.includes('search_user_manual')) {
    const out = await executeToolCall(ctx, projectId, access, settings, 'search_user_manual', { query: text }, attachmentCtx);
    toolTrace.push({ tool: 'search_user_manual', label: out.label, ok: true, summary: out.summary });
    const sections = (out.resultForLlm.sections as Array<{ chapterTitle: string; content: string; accessHint: string }>) || [];
    return {
      reply: sections.length
        ? sections.map((s) => `### ${s.chapterTitle}\n${s.content}\n\n> ${s.accessHint}`).join('\n\n')
        : '暂未在手册中找到直接匹配章节，可点击顶栏「手册与反馈」浏览完整 10 章目录或直接提交反馈。',
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/日报|速报/.test(text) && /登记|提交|填报|汇报|上报/.test(text) && writableKinds.includes('daily_report')) {
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_daily_report',
      { progressSummary: text, nextPlan: '', reportDate: todayDate() },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_daily_report', label: out.label, ok: true, summary: out.summary });
    return {
      reply: '已为您整理**每日速报草稿**，请补充所属标段与后续计划后点击 **「确认提交」**。',
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/卡点|阻工|协调问题/.test(text) && writableKinds.includes('unit_issue')) {
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_unit_issue',
      { title: text.slice(0, 32), description: text, severity: /紧急|严重/.test(text) ? '高' : '中' },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_unit_issue', label: out.label, ok: true, summary: out.summary });
    return {
      reply: '已为您起草**作业单元卡点登记**卡片，请核对严重度与关联编码后点击 **「确认提交」**。',
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/定时任务|每天.*提醒|每周.*汇报|自动推送/.test(text) && writableKinds.includes('scheduled_task')) {
    const tMatch = text.match(/(\d{1,2}:\d{2})/);
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_scheduled_task',
      {
        name: text.slice(0, 24),
        taskType: /预警|到期/.test(text) ? 'due_reminder' : /催报/.test(text) ? 'daily_chase' : 'daily_brief',
        scheduleKind: /工作日/.test(text) ? 'workdays' : 'daily',
        runTime: tMatch ? tMatch[1].padStart(5, '0') : '08:30',
      },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_scheduled_task', label: out.label, ok: true, summary: out.summary });
    return {
      reply: '已为您起草**个人定时任务**卡片，请核对周期与执行时间后点击 **「确认提交」**。',
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/文档模板|模板库|起草文档|生成.*单|生成.*函/.test(text)) {
    if (/起草|生成/.test(text) && writableKinds.includes('document_draft')) {
      const out = await executeToolCall(
        ctx,
        projectId,
        access,
        settings,
        'draft_document',
        { templateKeyword: text.slice(0, 12), title: text.slice(0, 30) },
        attachmentCtx,
      );
      if (out.draft) drafts.push(out.draft);
      toolTrace.push({ tool: 'draft_document', label: out.label, ok: true, summary: out.summary });
      return {
        reply: '已为您匹配文档模板并生成跳转卡片，点击 **「确认提交」** 后可直接跳转至可视化盖章工坊。',
        drafts,
        exports,
        candidates,
        toolTrace,
      };
    }
    if (readTools.includes('list_doc_templates')) {
      const out = await executeToolCall(ctx, projectId, access, settings, 'list_doc_templates', {}, attachmentCtx);
      toolTrace.push({ tool: 'list_doc_templates', label: out.label, ok: true, summary: out.summary });
      const list = (out.resultForLlm.templates as Array<{ name: string; format: string; category: string }>) || [];
      return {
        reply: list.length
          ? `当前项目共启用 **${list.length}** 个文档模板：\n` + list.map((t) => `- **[${t.format.toUpperCase()}]** ${t.name}（${t.category}）`).join('\n')
          : '当前项目暂无启用的文档模板，可前往「文档与签章」导入或加载内置样板。',
        drafts,
        exports,
        candidates,
        toolTrace,
      };
    }
  }

  if (/日报|简讯/.test(text) && readTools.includes('query_daily_brief')) {
    const out = await executeToolCall(ctx, projectId, access, settings, 'query_daily_brief', {}, attachmentCtx);
    toolTrace.push({ tool: 'query_daily_brief', label: out.label, ok: true, summary: out.summary });
    return {
      reply: String(out.resultForLlm.markdownText || '暂无日报数据。'),
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (
    /推进|标记|已完工|已验收|已竣工|开工/.test(text) &&
    /把|将|区段|单元|推进|标记/.test(text) &&
    !/导出|下载|csv|统计|汇总|查询|列出|有多少/i.test(text) &&
    writableKinds.includes('unit_progress')
  ) {
    const stages = settings.stageConfig?.stages || [];
    const targetStage = stages.find((st) => text.includes(st)) || '已完工';
    const cleanedKw = text
      .replace(/把|将|标记为|推进到|改为|设为|的进度|这个|那个/g, ' ')
      .replace(new RegExp(targetStage, 'g'), ' ')
      .trim()
      .split(/\s+/)[0] || '';
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_unit_progress',
      { keyword: cleanedKw, targetStage },
      attachmentCtx,
    );
    if (out.candidates) candidates = out.candidates;
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_unit_progress', label: out.label, ok: true, summary: out.summary });
    return {
      reply: out.candidates
        ? `关键词「${cleanedKw}」匹配到多个作业单元，请点击下方对应按钮精准选择后再提交：`
        : out.draft
          ? '已生成阶段推进确认卡片，请核对目标阶段与日期后点击 **「确认提交」**。'
          : String(out.resultForLlm.msg || '未找到匹配的作业单元，请换用更具体的编码或名称。'),
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/看板|卡片|柱状图|饼图|仪表盘|甘特图/.test(text) && writableKinds.includes('dashboard_widget')) {
    const out = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'draft_dashboard_widget',
      { prompt: text },
      attachmentCtx,
    );
    if (out.draft) drafts.push(out.draft);
    toolTrace.push({ tool: 'draft_dashboard_widget', label: out.label, ok: true, summary: out.summary });
    return {
      reply: '已为您生成总览看板卡片草稿，点击 **「确认提交」** 即可追加到本项目默认总览驾驶舱。',
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  // 2. 查数意图
  // 2a. CSV 导出意图（支持跨表统计联动 + 旁路导出卡片）
  if (
    /(导出|下载|生成).{0,18}(csv|表格|明细表|汇总表|清单表)|csv/i.test(text) &&
    readTools.includes('export_dataset_csv')
  ) {
    const uncompletedOnly = /未完工|未完成|在建|尚未完工/.test(text);
    const completedOnly = !uncompletedOnly && /已完工|已完成|仅完工|只看完工/.test(text);
    const wantsStats = /按标段|按区域|按阶段|分标段|统计|汇总|完工情况/.test(text);
    let source: 'ledger' | 'boq' | 'unit_boq_analysis' | 'units' = 'units';
    if (/台账|合同|保函|许可|会议|监理|变更/.test(text) && !/区段|单元|工程量|清单/.test(text)) {
      source = 'ledger';
    } else if (/工程量清单|清单字典|清单目录|单价/.test(text) && !/区段|单元|标段|完工|进度/.test(text)) {
      source = 'boq';
    } else if (/按标段|按区域|按阶段|分标段|统计|汇总|完工|工程量|清单/.test(text)) {
      source = 'unit_boq_analysis';
    }

    const parts: string[] = [];
    if (source === 'unit_boq_analysis' && wantsStats && readTools.includes('analyze_units_by_boq')) {
      const groupBy = /按区域/.test(text) ? ['region'] : /按阶段/.test(text) ? ['stage'] : ['sectionCode'];
      const anaOut = await executeToolCall(
        ctx,
        projectId,
        access,
        settings,
        'analyze_units_by_boq',
        { groupBy, completedOnly, uncompletedOnly },
        attachmentCtx,
      );
      toolTrace.push({ tool: 'analyze_units_by_boq', label: anaOut.label, ok: true, summary: anaOut.summary });
      const unitLabel = settings.unitLabel || '作业单元';
      const matchedCount = Number(anaOut.resultForLlm.matchedUnitCount || 0);
      parts.push(
        `### ${unitLabel}跨表统计汇总（匹配 ${matchedCount} 个）\n${buildAnalysisMarkdownTable(anaOut.resultForLlm, groupBy)}`,
      );
    }

    const expOut = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'export_dataset_csv',
      { source, completedOnly, uncompletedOnly },
      attachmentCtx,
    );
    if (expOut.exportCard) exports.push(expOut.exportCard);
    toolTrace.push({ tool: 'export_dataset_csv', label: expOut.label, ok: true, summary: expOut.summary });

    const card = expOut.exportCard;
    parts.push(
      card
        ? `已生成 CSV 导出文件：**${card.fileName}**（${card.summary}），请点击下方导出卡片下载。`
        : '未能生成导出文件，请检查当前账号数据权限后重试。',
    );
    return {
      reply: parts.join('\n\n'),
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  // 2b. 纯跨表聚合统计意图（不带导出）
  if (
    /(按标段|按区域|按阶段|分标段|各标段.{0,6}(统计|汇总|完工情况)|统计.{0,10}(区段|单元|完工)|汇总.{0,10}(区段|单元|完工))/.test(text) &&
    readTools.includes('analyze_units_by_boq')
  ) {
    const uncompletedOnly = /未完工|未完成|在建|尚未完工/.test(text);
    const completedOnly = !uncompletedOnly && /已完工|已完成|仅完工|只看完工/.test(text);
    const groupBy = /按区域/.test(text) ? ['region'] : /按阶段/.test(text) ? ['stage'] : ['sectionCode'];
    const anaOut = await executeToolCall(
      ctx,
      projectId,
      access,
      settings,
      'analyze_units_by_boq',
      { groupBy, completedOnly, uncompletedOnly },
      attachmentCtx,
    );
    toolTrace.push({ tool: 'analyze_units_by_boq', label: anaOut.label, ok: true, summary: anaOut.summary });
    const unitLabel = settings.unitLabel || '作业单元';
    const matchedCount = Number(anaOut.resultForLlm.matchedUnitCount || 0);
    return {
      reply: `### ${unitLabel}跨表统计汇总（匹配 ${matchedCount} 个）\n${buildAnalysisMarkdownTable(anaOut.resultForLlm, groupBy)}`,
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/结算|预付|实付|抵扣/.test(text) && readTools.includes('query_settlement')) {
    const out = await executeToolCall(ctx, projectId, access, settings, 'query_settlement', {}, attachmentCtx);
    toolTrace.push({ tool: 'query_settlement', label: out.label, ok: true, summary: out.summary });
    const prepay = (out.resultForLlm.prepay as Array<Record<string, unknown>>) || [];
    const lines = prepay.map(
      (p) => `- **${p.sectionCode} ${p.sectionName}**：预付总额 ¥${Number(p.total).toLocaleString()}，已抵 ¥${Number(p.used).toLocaleString()}，剩余余额 **¥${Number(p.balance).toLocaleString()}**`,
    );
    return {
      reply: `### 标段预付款与结算概况\n${lines.join('\n') || '暂无标段结算数据'}`,
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/清单|单价|工程量/.test(text) && readTools.includes('query_boq')) {
    const out = await executeToolCall(ctx, projectId, access, settings, 'query_boq', {}, attachmentCtx);
    toolTrace.push({ tool: 'query_boq', label: out.label, ok: true, summary: out.summary });
    const items = (out.resultForLlm.items as Array<Record<string, unknown>>) || [];
    const lines = items.slice(0, 8).map((b) => {
      const price = Number(b.unitPrice ?? b.unit_price ?? 0);
      return `- \`${b.code}\` ${b.name}（${b.unit}，单价 ¥${Number.isFinite(price) ? price.toLocaleString('zh-CN') : 0}）`;
    });
    return {
      reply: `### 工程量清单检索（共 ${out.resultForLlm.total} 项，展示前 8 项）\n${lines.join('\n')}`,
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  if (/台账|合同|保函|许可/.test(text) && readTools.includes('query_ledger')) {
    const out = await executeToolCall(ctx, projectId, access, settings, 'query_ledger', {}, attachmentCtx);
    toolTrace.push({ tool: 'query_ledger', label: out.label, ok: true, summary: out.summary });
    const items = (out.resultForLlm.items as Array<Record<string, unknown>>) || [];
    const lines = items.slice(0, 8).map((l) => `- [${l.resource_type}] **${l.title}**（状态：${l.status}）`);
    return {
      reply: `### 台账记录汇总（共 ${out.resultForLlm.total} 条）\n${lines.join('\n') || '暂无台账记录'}`,
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  // 默认返回项目整体完工进度与预警汇总
  if (readTools.includes('query_progress_and_alerts')) {
    const out = await executeToolCall(ctx, projectId, access, settings, 'query_progress_and_alerts', {}, attachmentCtx);
    toolTrace.push({ tool: 'query_progress_and_alerts', label: out.label, ok: true, summary: out.summary });
    const d = out.resultForLlm;
    const alertList = (d.alerts as Array<{ category: string; title: string; dueDate: string }>) || [];
    const alertLines = alertList.slice(0, 5).map((a) => `- [${a.category}] ${a.title}（到期：${a.dueDate}）`);
    return {
      reply: [
        `### 项目实时进度与预警总览`,
        `- **${settings.unitLabel || '作业单元'}完工进度**：${d.completedUnits} / ${d.unitTotal}（**${d.completionRatePercent}%**）`,
        `- **累计完成产值**：¥${Number(d.accumulatedOutputValue).toLocaleString('zh-CN')} / 合同额 ¥${Number(d.totalContractAmount).toLocaleString('zh-CN')}（**${d.contractProgressPercent}%**）`,
        alertLines.length ? `\n**近期预警与待办（${alertList.length} 项）**：\n${alertLines.join('\n')}` : '\n当前无待处理到期预警。',
      ].join('\n'),
      drafts,
      exports,
      candidates,
      toolTrace,
    };
  }

  return {
    reply: '当前您的账号在本项目暂未开通查询能力，或可前往「系统配置中心 → Agent 配置中心」配置外部大模型解锁全自由语义对话。',
    drafts,
    exports,
    candidates,
    toolTrace,
  };
}

export function registerAiAssistantRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 获取本项目助手状态、已授权能力列表与快捷指令 */
  app.get('/api/v1/projects/:projectId/ai/status', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const [proj, aiCfg] = await Promise.all([
      ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [projectId]),
      ctx.configCenter.getConfig('ai'),
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const { agentCfg, readTools, writableKinds } = resolveAvailableCapabilities(auth.access, settings);
    const labels = describeCapabilities(readTools, writableKinds);

    return {
      ok: true,
      data: {
        gatewayEnabled: aiCfg.enabled && Boolean(aiCfg.baseUrl && aiCfg.apiKey),
        localFallbackEnabled: aiCfg.localFallbackEnabled,
        assistantName: aiCfg.assistantName || '工程项目 AI 助手',
        model: aiCfg.model,
        visionEnabled: Boolean(aiCfg.visionModel?.enabled && aiCfg.visionModel?.apiKey) || aiCfg.enabled,
        guardrails: aiCfg.guardrails,
        projectAgent: agentCfg,
        readTools,
        writableKinds,
        readToolLabels: labels.readToolLabels,
        writableLabels: labels.writableLabels,
      },
    };
  });

  /** 会话对话主接口（Tool-Calling 循环 + 视觉路由/降级 + 未配 Key 本地兜底） */
  app.post('/api/v1/projects/:projectId/ai/chat', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const b = (req.body || {}) as {
      message?: string;
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
      drafts?: AiDraftCard[];
      attachments?: ChatAttachmentInput[];
    };
    const message = String(b.message || '').trim();
    const attachments = Array.isArray(b.attachments) ? b.attachments : [];
    if (!message && attachments.length === 0) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请输入提问内容或上传附件' });
    }

    const [proj, aiCfg] = await Promise.all([
      ctx.db.queryOne<{ name: string; settings_json: string }>('SELECT name, settings_json FROM projects WHERE id = ?', [
        projectId,
      ]),
      ctx.configCenter.getConfig('ai'),
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const { agentCfg, readTools, writableKinds } = resolveAvailableCapabilities(auth.access, settings);

    if (!agentCfg.chatEnabled) {
      return reply.code(403).send({ ok: false, code: 'PROJECT_AGENT_DISABLED', msg: '本项目已关闭 AI 会话助手' });
    }

    const attachmentCtx = {
      fromAttachment: attachments.length > 0,
      sourceNames: attachments.map((a) => a.name).filter(Boolean),
      attachmentIds: attachments.map((a) => a.id).filter((id): id is string => Boolean(id)),
    };

    const startMs = Date.now();
    const rate = checkUserRateLimit(auth.user.id, 'ai_chat', 25);
    if (!rate.allowed) {
      return reply.code(429).send({
        ok: false,
        code: 'RATE_LIMITED',
        msg: `请求过于频繁，请在 ${rate.retryAfterSec} 秒后重试`,
      });
    }

    // 输入侧安全边界预拦截（严禁系统级探测、越狱注入与无关指令触达 LLM）
    if (message) {
      const guard = inspectPromptSecurity(message, proj?.name);
      if (!guard.allowed) {
        await recordAiCallLog(ctx, {
          projectId,
          userId: auth.user.id,
          scene: 'chat',
          mode: 'guard_blocked',
          model: 'ai-guard',
          tools: [],
          durationMs: Date.now() - startMs,
          ok: true,
          errorMsg: `${guard.category}: ${guard.reason}`,
        });
        return {
          ok: true,
          data: {
            reply: guard.refusalReply,
            blocked: true,
            blockCategory: guard.category,
            drafts: [],
            exports: [],
            candidates: [],
            toolTrace: [],
            mode: 'guard_blocked',
            model: 'ai-guard',
          },
        };
      }
    }

    const safeDrafts = sanitizeUntrustedDrafts(b.drafts);
    const hasGateway = aiCfg.enabled && Boolean(aiCfg.baseUrl && aiCfg.apiKey);

    // 未配置外部大模型网关：按策略走本地规则兜底或提示配置
    if (!hasGateway) {
      if (!aiCfg.localFallbackEnabled) {
        return reply.code(503).send({
          ok: false,
          code: 'AI_NOT_CONFIGURED',
          msg: '尚未配置外部 AI 大模型网关，请超级管理员前往「Agent 配置中心」完成配置',
        });
      }
      const fb = await runLocalFallbackChat(
        ctx,
        projectId,
        auth.access,
        settings,
        message || `请识别附件 ${attachmentCtx.sourceNames.join('、')}`,
        readTools,
        writableKinds,
        attachmentCtx,
      );
      await recordAiCallLog(ctx, {
        projectId,
        userId: auth.user.id,
        scene: 'chat',
        mode: 'local_fallback',
        model: 'local-rules',
        tools: fb.toolTrace.map((t) => t.tool),
        durationMs: Date.now() - startMs,
        ok: true,
      });
      return { ok: true, data: { ...fb, mode: 'local_fallback', model: 'local-rules' } };
    }

    // 选择模型路由：若携带图片且启用了多模态识图覆盖模型，优先使用视觉模型
    const imageAtts = attachments.filter((a) => Boolean(a.imageBase64)).slice(0, aiCfg.guardrails?.maxImages || 3);
    const useVisionOverride = imageAtts.length > 0 && aiCfg.visionModel?.enabled && aiCfg.visionModel.apiKey;
    const targetBaseUrl = useVisionOverride ? aiCfg.visionModel.baseUrl || aiCfg.baseUrl : aiCfg.baseUrl;
    const targetApiKey = useVisionOverride ? aiCfg.visionModel.apiKey : aiCfg.apiKey;
    const targetModel = useVisionOverride ? aiCfg.visionModel.model || aiCfg.model : aiCfg.model;

    const systemPrompt = [
      `你是「${proj?.name || '工程项目'}」的${aiCfg.assistantName || '工程项目 AI 助手'}。`,
      `当前北京时间：${todayDate()}；当前登录人：${auth.user.displayName}（项目角色：${auth.access.roleCode}）。`,
      `核心红线：1) 所有数据必须调用只读 Tool 真实获取，严禁编造；2) 任何登记/修改请求必须调用 draft_* 工具生成草稿卡片，绝不声称已直接入库；3) 合同主表与月度结算禁止修改；4) 附件未提及字段必须留空，绝不猜测或填“待定/未知”。`,
      aiCfg.replyStyle === 'mobile_compact'
        ? '回复风格：尽量紧凑短句与列表，便于手机端阅读。'
        : aiCfg.replyStyle === 'detailed'
          ? '回复风格：给出较详尽的分析与数据支撑。'
          : '回复风格：结构化清晰要点，简洁专业。',
      aiCfg.globalSystemPrompt ? `全局附加指令：${aiCfg.globalSystemPrompt}` : '',
      agentCfg.projectPromptHint ? `本项目专属口径：${agentCfg.projectPromptHint}` : '',
      safeDrafts.length
        ? `当前界面未提交草稿（如用户要求修改请传 replaceDraftId）：${JSON.stringify(safeDrafts.slice(0, 4))}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    const textAttachmentNotes = attachments
      .filter((a) => Boolean(a.textContent))
      .map((a) => `【附件文本：${a.name}】\n${String(a.textContent).slice(0, aiCfg.guardrails?.pdfMaxChars || 6000)}`)
      .join('\n\n');

    const userText = [message || '请根据上传附件提取核心信息并生成对应登记草稿卡片', textAttachmentNotes]
      .filter(Boolean)
      .join('\n\n');

    const maxHistTurns = Math.min(Math.max(aiCfg.guardrails?.maxHistoryTurns || 14, 2), 30);
    const maxHistMsgChars = Math.min(Math.max(aiCfg.guardrails?.maxHistoryMsgChars || 3600, 800), 12000);
    const maxHistTotalChars = 24000;
    const rawHistory = (Array.isArray(b.history) ? b.history : []).filter(
      (h) => h && (h.role === 'user' || h.role === 'assistant'),
    );
    // 兼容旧前端：若末尾 history 与当前 user message 完全重复，则剔除避免重复喂入模型
    if (
      rawHistory.length > 0 &&
      rawHistory[rawHistory.length - 1].role === 'user' &&
      String(rawHistory[rawHistory.length - 1].content || '').trim() === message
    ) {
      rawHistory.pop();
    }
    const trimmedHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    let histCharSum = 0;
    for (let i = rawHistory.length - 1; i >= 0 && trimmedHistory.length < maxHistTurns; i -= 1) {
      const h = rawHistory[i];
      const content = String(h.content || '').slice(0, maxHistMsgChars);
      if (histCharSum + content.length > maxHistTotalChars && trimmedHistory.length >= 2) break;
      trimmedHistory.unshift({ role: h.role, content });
      histCharSum += content.length;
    }
    const historyMsgs = trimmedHistory;

    const userContent: unknown =
      imageAtts.length > 0 && agentCfg.attachmentRecognitionEnabled
        ? [
            { type: 'text', text: userText },
            ...imageAtts.map((img) => ({
              type: 'image_url',
              image_url: { url: img.imageBase64!.startsWith('data:') ? img.imageBase64 : `data:image/jpeg;base64,${img.imageBase64}` },
            })),
          ]
        : userText;

    const llmMessages: Array<Record<string, unknown>> = [
      { role: 'system', content: systemPrompt },
      ...historyMsgs,
      { role: 'user', content: userContent },
    ];

    const openAiTools = buildOpenAiTools(readTools, writableKinds, settings);
    const maxRounds = Math.min(Math.max(aiCfg.guardrails?.maxToolRounds || 8, 1), 12);
    const toolOutputMaxChars = Math.min(Math.max(aiCfg.guardrails?.toolOutputMaxChars || 16000, 2000), 60000);
    const drafts: AiDraftCard[] = [];
    const exports: AiExportCard[] = [];
    let candidates: AiCandidateItem[] = [];
    const toolTrace: AiToolTraceItem[] = [];
    let finalReply = '';
    let downgradedFromVision = false;

    const callNoToolsFinalSummary = async (instruction: string): Promise<string> => {
      const summaryMessages = [...llmMessages, { role: 'user', content: instruction }];
      const sumRes = await fetch(`${targetBaseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${targetApiKey}` },
        body: JSON.stringify({
          model: targetModel,
          temperature: aiCfg.temperature ?? 0.2,
          max_tokens: aiCfg.maxTokens ?? 4096,
          messages: summaryMessages,
        }),
        signal: AbortSignal.timeout(Math.min(aiCfg.guardrails?.deadlineMs || 55000, 45000)),
      });
      if (!sumRes.ok) return '';
      const sumJson = (await sumRes.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return String(sumJson.choices?.[0]?.message?.content || '');
    };

    try {
      for (let round = 0; round < maxRounds; round += 1) {
        const res = await fetch(`${targetBaseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${targetApiKey}` },
          body: JSON.stringify({
            model: targetModel,
            temperature: aiCfg.temperature ?? 0.2,
            max_tokens: aiCfg.maxTokens ?? 4096,
            messages: llmMessages,
            tools: openAiTools.length ? openAiTools : undefined,
            tool_choice: openAiTools.length ? 'auto' : undefined,
          }),
          signal: AbortSignal.timeout(aiCfg.guardrails?.deadlineMs || 55000),
        });

        // 若首轮携带图片因上游模型不支持视觉报错，自动剥离图片降级纯文本重试一次
        if (!res.ok && round === 0 && Array.isArray(userContent)) {
          downgradedFromVision = true;
          llmMessages[llmMessages.length - 1] = { role: 'user', content: userText };
          round -= 1;
          continue;
        }

        const j = (await res.json()) as {
          choices?: Array<{
            message?: {
              content?: string;
              tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
            };
          }>;
          error?: { message?: string };
        };
        if (!res.ok) throw new Error(j.error?.message || `AI 网关 HTTP ${res.status}`);

        const msg = j.choices?.[0]?.message;
        if (!msg) throw new Error('AI 网关返回为空');

        const toolCalls = msg.tool_calls || [];
        if (toolCalls.length === 0) {
          const check = detectAndCleanLeakedToolTags(msg.content || '');
          if (check.hadLeak && check.cleaned.length < 8) {
            const retried = await callNoToolsFinalSummary(
              '请勿输出任何 <tool_call>、<tool_calls> 或 XML 协议标签，请直接用中文基于已有工具结果向用户给出完整、清晰的总结回答。',
            );
            const retriedClean = detectAndCleanLeakedToolTags(retried).cleaned;
            finalReply = retriedClean || check.cleaned || '已完成数据处理，但模型输出格式异常，请稍后重试或简化提问。';
          } else {
            finalReply = check.cleaned || '已完成处理。';
          }
          break;
        }

        llmMessages.push({ role: 'assistant', content: msg.content || '', tool_calls: toolCalls });

        for (const tc of toolCalls) {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }
          const exec = await executeToolCall(
            ctx,
            projectId,
            auth.access,
            settings,
            tc.function.name,
            parsedArgs,
            attachmentCtx,
          );
          if (exec.draft) drafts.push(exec.draft);
          if (exec.exportCard) exports.push(exec.exportCard);
          if (exec.candidates) candidates = exec.candidates;
          toolTrace.push({ tool: tc.function.name, label: exec.label, ok: true, summary: exec.summary });
          llmMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: serializeToolOutput(exec.resultForLlm, toolOutputMaxChars),
          });
        }
      }

      // 达到工具调用轮次上限仍未给出最终答复时，强制执行一次无 tools 兜底总结
      if (!finalReply) {
        const rawFallback = await callNoToolsFinalSummary(
          `已达工具调用上限（${maxRounds} 轮），严禁再调用任何工具或输出 <tool_call> / <tool_calls> 等任何协议标记。请仅依据上述已获取的工具结果，用简洁清晰的中文直接向用户汇总结论与数据。`,
        );
        finalReply = detectAndCleanLeakedToolTags(rawFallback).cleaned;
        if (!finalReply) {
          finalReply = toolTrace.length
            ? `已执行 ${toolTrace.length} 次工具查询，但已达单轮调用上限未能生成完整总结。已完成步骤：${toolTrace.map((t) => `${t.label}（${t.summary}）`).join('、')}。请缩小问题范围或补充具体条件后追问。`
            : '已达单轮处理上限，请稍后重试或简化提问。';
        }
      }

      if (downgradedFromVision) {
        finalReply = `> 提示：当前模型不支持图片识图，已自动回退纯文本模式（可在「Agent 配置中心」单独配置多模态识图模型）。\n\n${finalReply}`;
      }

      await recordAiCallLog(ctx, {
        projectId,
        userId: auth.user.id,
        scene: 'chat',
        mode: 'llm',
        model: targetModel,
        tools: toolTrace.map((t) => t.tool),
        durationMs: Date.now() - startMs,
        ok: true,
      });

      return { ok: true, data: { reply: finalReply, drafts, exports, candidates, toolTrace, mode: 'llm', model: targetModel } };
    } catch (err) {
      await recordAiCallLog(ctx, {
        projectId,
        userId: auth.user.id,
        scene: 'chat',
        mode: 'llm',
        model: targetModel,
        tools: toolTrace.map((t) => t.tool),
        durationMs: Date.now() - startMs,
        ok: false,
        errorMsg: (err as Error).message,
      });
      return reply.code(502).send({ ok: false, code: 'AI_UPSTREAM_ERROR', msg: `模型调用异常: ${(err as Error).message}` });
    }
  });

  /** 两段式确认提交落库（完全绕过大模型，幂等防重 + 二次 RBAC 校验） */
  app.post('/api/v1/projects/:projectId/ai/commit', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const b = (req.body || {}) as {
      clientRequestId?: string;
      kind?: AiDraftKind;
      data?: Record<string, unknown>;
    };
    if (!b.clientRequestId || !b.kind || !b.data) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '缺少 clientRequestId / kind / data 参数' });
    }

    const [proj, aiCfg] = await Promise.all([
      ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [projectId]),
      ctx.configCenter.getConfig('ai'),
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;

    try {
      const res = await commitAiDraft(
        ctx,
        projectId,
        auth.user,
        auth.access,
        settings,
        { clientRequestId: b.clientRequestId, kind: b.kind, data: b.data },
        aiCfg.guardrails?.idempotentTtlMinutes || 10,
      );
      await recordAiCallLog(ctx, {
        projectId,
        userId: auth.user.id,
        scene: 'commit',
        mode: 'deterministic',
        model: 'commit-engine',
        tools: [b.kind],
        durationMs: 1,
        ok: true,
      });
      return { ok: true, data: res };
    } catch (err) {
      const msg = (err as Error).message;
      const code = msg.startsWith('403:') ? 403 : msg.startsWith('404:') ? 404 : 400;
      return reply.code(code).send({ ok: false, code: 'COMMIT_FAILED', msg: msg.replace(/^\d+:/, '') });
    }
  });

  /** 获取当前用户在当前项目保存的多会话历史 */
  app.get('/api/v1/projects/:projectId/ai/sessions', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<{
      id: string;
      project_id: string;
      title: string;
      messages_json: string;
      drafts_json: string;
      updated_at: string;
    }>(
      'SELECT id, project_id, title, messages_json, drafts_json, updated_at FROM ai_sessions WHERE project_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 20',
      [projectId, auth.user.id],
    );
    return {
      ok: true,
      data: rows.map((r) => ({
        id: r.id,
        projectId: r.project_id,
        title: r.title,
        messages: JSON.parse(r.messages_json || '[]'),
        drafts: JSON.parse(r.drafts_json || '[]'),
        updatedAt: r.updated_at,
      })),
    };
  });

  /** 保存或更新会话（剥离历史大体积 Base64，仅保留轻量元数据与草稿） */
  app.post('/api/v1/projects/:projectId/ai/sessions', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const b = (req.body || {}) as {
      id?: string;
      title?: string;
      messages?: unknown[];
      drafts?: unknown[];
    };
    let id = b.id || crypto.randomUUID();
    // 防止跨项目/跨用户 session ID 冲突覆写他人或旧项目会话
    const existing = await ctx.db.queryOne<{ project_id: string; user_id: string }>(
      'SELECT project_id, user_id FROM ai_sessions WHERE id = ?',
      [id],
    );
    if (existing && (existing.project_id !== projectId || existing.user_id !== auth.user.id)) {
      id = crypto.randomUUID();
    }
    const safeMessages = sanitizeMessagesForPersistence(b.messages || []);
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO ai_sessions (id, project_id, user_id, title, messages_json, drafts_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         messages_json = excluded.messages_json,
         drafts_json = excluded.drafts_json,
         updated_at = excluded.updated_at`,
      [
        id,
        projectId,
        auth.user.id,
        (b.title || '新对话').slice(0, 60),
        JSON.stringify(safeMessages),
        JSON.stringify((b.drafts || []).slice(0, 10)),
        now,
        now,
      ],
    );
    return { ok: true, data: { id, updatedAt: now } };
  });

  /** 删除指定历史会话 */
  app.delete('/api/v1/projects/:projectId/ai/sessions/:sessionId', async (req, reply) => {
    const { projectId, sessionId } = req.params as { projectId: string; sessionId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    await ctx.db.run('DELETE FROM ai_sessions WHERE id = ? AND project_id = ? AND user_id = ?', [
      sessionId,
      projectId,
      auth.user.id,
    ]);
    return { ok: true, data: { deleted: true } };
  });
}
