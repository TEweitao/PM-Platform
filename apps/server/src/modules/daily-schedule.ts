/**
 * @module server/modules/daily-schedule
 * @description 统一到期提醒路由、标段每日速报、通用作业单元问题卡点追踪与五段式项目日报拼装引擎。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  calcRatePercent,
  cleanIssueText,
  isPlaceholderIssue,
  isUnitCompleted,
  type DailyBriefPreview,
  type DailyReportRecord,
  type ProjectSettings,
  type UnitIssueRecord,
  type UnitIssueSeverity,
  type UnitIssueStatus,
} from '@pmp/shared';
import { nowTimestamp, todayDate } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { dispatchExternalNotify, formatAlertsMarkdown, summarizeProjectAlerts } from '../core/notify.js';

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw) as T;
  } catch {
    // 忽略异常 JSON
  }
  return fallback;
}

function rowToDailyReport(r: Record<string, unknown>): DailyReportRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    sectionId: r.section_id ? String(r.section_id) : null,
    sectionCode: String(r.section_code || ''),
    sectionName: String(r.section_name || ''),
    reportDate: String(r.report_date || ''),
    progressSummary: String(r.progress_summary || ''),
    nextPlan: String(r.next_plan || ''),
    issueNote: String(r.issue_note || ''),
    weatherNote: String(r.weather_note || ''),
    metrics: safeJsonParse<Record<string, unknown>>(r.metrics_json, {}),
    createdBy: String(r.created_by || ''),
    createdByName: String(r.created_by_name || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

function rowToUnitIssue(r: Record<string, unknown>): UnitIssueRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    sectionId: r.section_id ? String(r.section_id) : null,
    sectionCode: String(r.section_code || ''),
    sectionName: String(r.section_name || ''),
    workUnitId: r.work_unit_id ? String(r.work_unit_id) : null,
    workUnitCode: String(r.work_unit_code || ''),
    workUnitName: String(r.work_unit_name || ''),
    category: String(r.category || '现场协调'),
    severity: (r.severity as UnitIssueSeverity) || '中',
    title: String(r.title || ''),
    description: String(r.description || ''),
    ownerParty: String(r.owner_party || ''),
    status: (r.status as UnitIssueStatus) || '待处理',
    resolution: String(r.resolution || ''),
    reportedBy: String(r.reported_by || ''),
    closedAt: String(r.closed_at || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

/** 构建指定日期与标段范围的五段式项目日报预览（供界面、AI 工具与定时任务复用） */
export async function buildDailyBriefPreview(
  ctx: AppContext,
  projectId: string,
  allowedSections: string[],
  dateStr?: string,
): Promise<DailyBriefPreview> {
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '')) ? String(dateStr) : todayDate();
  const isAll = allowedSections.includes('ALL');
  const secAllowed = (secId: string | null) => isAll || Boolean(secId && allowedSections.includes(secId));

  const [proj, sections, units, reportRows, issueRows, alertsSummary] = await Promise.all([
    ctx.db.queryOne<{ name: string; code: string; settings_json: string }>(
      'SELECT name, code, settings_json FROM projects WHERE id = ?',
      [projectId],
    ),
    ctx.db.query<{ id: string; code: string; name: string }>(
      'SELECT id, code, name FROM sections WHERE project_id = ? ORDER BY code ASC',
      [projectId],
    ),
    ctx.db.query<{ id: string; section_id: string | null; current_stage: string; stage_dates_json: string }>(
      'SELECT id, section_id, current_stage, stage_dates_json FROM work_units WHERE project_id = ?',
      [projectId],
    ),
    ctx.db.query<Record<string, unknown>>(
      `SELECT dr.*, s.code AS section_code, s.name AS section_name, u.display_name AS created_by_name
       FROM daily_reports dr
       LEFT JOIN sections s ON s.id = dr.section_id
       LEFT JOIN users u ON u.id = dr.created_by
       WHERE dr.project_id = ? AND dr.report_date = ?
       ORDER BY s.code ASC, dr.updated_at DESC`,
      [projectId, targetDate],
    ),
    ctx.db.query<Record<string, unknown>>(
      `SELECT ui.*, s.code AS section_code, s.name AS section_name
       FROM unit_issues ui
       LEFT JOIN sections s ON s.id = ui.section_id
       WHERE ui.project_id = ?
       ORDER BY ui.created_at DESC`,
      [projectId],
    ),
    summarizeProjectAlerts(ctx.db, projectId, allowedSections),
  ]);

  const settings = safeJsonParse<Partial<ProjectSettings>>(proj?.settings_json, {});
  const unitLabel = settings.unitLabel || '作业单元';
  const sectionLabel = settings.sectionLabel || '标段';
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];

  const visibleSections = sections.filter((s) => secAllowed(s.id));
  const visibleUnits = units.filter((u) => secAllowed(u.section_id));
  const totalUnits = visibleUnits.length;
  let completedUnits = 0;
  let todayCompleted = 0;
  for (const u of visibleUnits) {
    if (isUnitCompleted(u.current_stage, completedStages)) completedUnits += 1;
    const dates = safeJsonParse<Record<string, string>>(u.stage_dates_json, {});
    if (completedStages.some((st) => dates[st] === targetDate)) todayCompleted += 1;
  }

  const sectionReports = reportRows.filter((r) => secAllowed(r.section_id ? String(r.section_id) : null)).map(rowToDailyReport);
  const reportedSecIds = new Set(sectionReports.map((r) => r.sectionId).filter(Boolean));
  const missingSections = visibleSections.filter((s) => !reportedSecIds.has(s.id));

  const visibleIssues = issueRows
    .filter((r) => secAllowed(r.section_id ? String(r.section_id) : null))
    .map(rowToUnitIssue)
    .map((iss) => ({
      ...iss,
      title: cleanIssueText(iss.title),
      description: cleanIssueText(iss.description),
    }))
    .filter((iss) => !isPlaceholderIssue(iss.title));
  const openIssues = visibleIssues.filter((i) => i.status !== '已闭环');
  const todayNewIssues = visibleIssues.filter((i) => i.createdAt.slice(0, 10) === targetDate).length;

  const stats = {
    totalUnits,
    completedUnits,
    completionRate: calcRatePercent(completedUnits, totalUnits),
    todayCompleted,
    openIssues: openIssues.length,
    todayNewIssues,
    submittedSections: reportedSecIds.size,
    totalSections: visibleSections.length,
  };

  const lines: string[] = [
    `【${proj?.name || '工程项目'}】日报简讯（${targetDate}）`,
    '',
    `一、总体进度`,
    `- ${unitLabel}累计完工：${stats.completedUnits} / ${stats.totalUnits}（${stats.completionRate}%），当日新增完工：${stats.todayCompleted} 项`,
    `- ${sectionLabel}速报上报：${stats.submittedSections} / ${stats.totalSections} 个${missingSections.length ? `（未报：${missingSections.map((m) => m.code || m.name).join('、')}）` : '（已全量上报）'}`,
    '',
    `二、各${sectionLabel}今日进展`,
  ];
  if (sectionReports.length === 0) {
    lines.push(`- 当日暂无${sectionLabel}提交速报。`);
  } else {
    for (const r of sectionReports) {
      const head = r.sectionCode ? `${r.sectionCode} ${r.sectionName || ''}`.trim() : '项目总控';
      lines.push(`- ${head}：${r.progressSummary || '无进展描述'}${r.weatherNote ? `（天气：${r.weatherNote}）` : ''}`);
    }
  }

  lines.push('', '三、后续工作计划');
  const plans = sectionReports.filter((r) => r.nextPlan.trim());
  if (plans.length === 0) {
    lines.push('- 暂无填报后续计划。');
  } else {
    for (const r of plans) {
      const head = r.sectionCode || '项目总控';
      lines.push(`- ${head}：${r.nextPlan}`);
    }
  }

  lines.push('', `四、问题卡点追踪（未闭环 ${openIssues.length} 项，当日新增 ${todayNewIssues} 项）`);
  if (openIssues.length === 0) {
    lines.push('- 当前无未闭环卡点问题。');
  } else {
    for (const iss of openIssues.slice(0, 12)) {
      lines.push(
        `- [${iss.severity}][${iss.status}] ${iss.workUnitCode ? `${iss.workUnitCode} ` : ''}${iss.title}${iss.ownerParty ? `（责任方：${iss.ownerParty}）` : ''}`,
      );
    }
  }

  lines.push('', `五、临期与逾期预警（共 ${alertsSummary.total} 项）`);
  if (alertsSummary.items.length === 0) {
    lines.push('- 当前无临期或逾期事项。');
  } else {
    lines.push(`- 逾期 ${alertsSummary.overdue} 项 ｜ 紧急(7天内) ${alertsSummary.urgent} 项 ｜ 关注(30天内) ${alertsSummary.watch} 项`);
    for (const al of alertsSummary.items.slice(0, 8)) {
      lines.push(`- [${al.category}] ${al.title}（期限：${al.dueDate}）`);
    }
  }

  return {
    date: targetDate,
    projectName: proj?.name || '工程项目',
    projectCode: proj?.code || '',
    stats,
    sectionReports,
    missingSections,
    openIssues,
    alerts: alertsSummary.items,
    markdownText: lines.join('\n'),
  };
}

export function registerDailyScheduleRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 1. 统一到期提醒查询（合同/保函/许可/待办/里程碑 5 大类） */
  app.get('/api/v1/projects/:projectId/reminders', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const summary = await summarizeProjectAlerts(ctx.db, projectId, auth.access.sectionScopes);
    return { ok: true, data: summary };
  });

  /** 2. 手动一键推送到期预警至已配置的外部渠道 */
  app.post('/api/v1/projects/:projectId/reminders/push', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'write');
    if (!auth) return;
    if (!auth.access.sectionScopes.includes('ALL') && !auth.user.isSuperAdmin) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '仅全标段管理员可一键广播到期提醒' });
    }
    const proj = await ctx.db.queryOne<{ name: string }>('SELECT name FROM projects WHERE id = ?', [projectId]);
    const summary = await summarizeProjectAlerts(ctx.db, projectId, ['ALL']);
    const text = formatAlertsMarkdown(proj?.name || '工程项目', summary);
    const results = await dispatchExternalNotify(ctx.configCenter, `${proj?.name || '工程项目'} · 到期预警提醒`, text, {
      projectId,
      type: 'due_reminder',
    });
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'REMINDER_PUSH',
      resourceType: 'reminder',
      summary: `推送项目到期提醒（共 ${summary.total} 项），渠道结果 ${results.length} 条`,
    });
    return { ok: true, data: { summary, text, results } };
  });

  /** 3. 查询标段/项目每日速报列表 */
  app.get('/api/v1/projects/:projectId/daily-reports', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;
    const q = req.query as { date?: string; sectionId?: string };
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT dr.*, s.code AS section_code, s.name AS section_name, u.display_name AS created_by_name
       FROM daily_reports dr
       LEFT JOIN sections s ON s.id = dr.section_id
       LEFT JOIN users u ON u.id = dr.created_by
       WHERE dr.project_id = ? ${q.date ? 'AND dr.report_date = ?' : ''}
       ORDER BY dr.report_date DESC, s.code ASC`,
      q.date ? [projectId, q.date] : [projectId],
    );
    const visible = rows
      .filter((r) => ctx.rbac.isSectionAllowed(auth.access, r.section_id ? String(r.section_id) : null))
      .filter((r) => !q.sectionId || String(r.section_id || '') === q.sectionId)
      .map(rowToDailyReport);
    return { ok: true, data: visible };
  });

  /** 4. 提交/更新当日标段速报（同项目+标段+日期幂等覆盖） */
  app.post('/api/v1/projects/:projectId/daily-reports', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;
    const b = (req.body || {}) as Record<string, unknown>;
    const sectionId = b.sectionId ? String(b.sectionId).trim() : null;
    if (sectionId && !ctx.rbac.isSectionAllowed(auth.access, sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权提交非授权标段每日速报' });
    }
    if (!sectionId && !auth.access.sectionScopes.includes('ALL') && !auth.user.isSuperAdmin) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '受限标段成员必须指定所属标段提交速报' });
    }
    const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.reportDate || '')) ? String(b.reportDate) : todayDate();
    const progressSummary = String(b.progressSummary || '').trim();
    if (!progressSummary) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请填写当日进展内容' });
    }

    const existing = await ctx.db.queryOne<{ id: string }>(
      sectionId
        ? 'SELECT id FROM daily_reports WHERE project_id = ? AND section_id = ? AND report_date = ?'
        : 'SELECT id FROM daily_reports WHERE project_id = ? AND section_id IS NULL AND report_date = ?',
      sectionId ? [projectId, sectionId, reportDate] : [projectId, reportDate],
    );
    const id = existing?.id || crypto.randomUUID();
    const now = nowTimestamp();
    if (existing) {
      await ctx.db.run(
        `UPDATE daily_reports SET progress_summary = ?, next_plan = ?, issue_note = ?, weather_note = ?, metrics_json = ?, created_by = ?, updated_at = ?
         WHERE id = ?`,
        [
          progressSummary,
          String(b.nextPlan || ''),
          String(b.issueNote || ''),
          String(b.weatherNote || ''),
          JSON.stringify(b.metrics || {}),
          auth.user.id,
          now,
          id,
        ],
      );
    } else {
      await ctx.db.run(
        `INSERT INTO daily_reports (
          id, project_id, section_id, report_date, progress_summary, next_plan, issue_note, weather_note, metrics_json, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          projectId,
          sectionId,
          reportDate,
          progressSummary,
          String(b.nextPlan || ''),
          String(b.issueNote || ''),
          String(b.weatherNote || ''),
          JSON.stringify(b.metrics || {}),
          auth.user.id,
          now,
          now,
        ],
      );
    }
    const saved = await ctx.db.queryOne<Record<string, unknown>>(
      `SELECT dr.*, s.code AS section_code, s.name AS section_name, u.display_name AS created_by_name
       FROM daily_reports dr LEFT JOIN sections s ON s.id = dr.section_id LEFT JOIN users u ON u.id = dr.created_by
       WHERE dr.id = ?`,
      [id],
    );
    return { ok: true, data: rowToDailyReport(saved!) };
  });

  /** 5. 五段式标准项目日报预览 */
  app.get('/api/v1/projects/:projectId/daily-brief/preview', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const q = req.query as { date?: string };
    const preview = await buildDailyBriefPreview(ctx, projectId, auth.access.sectionScopes, q.date);
    return { ok: true, data: preview };
  });

  /** 6. 一键推送项目日报简讯 */
  app.post('/api/v1/projects/:projectId/daily-brief/push', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'write');
    if (!auth) return;
    if (!auth.access.sectionScopes.includes('ALL') && !auth.user.isSuperAdmin) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '仅全标段管理员可推送项目日报简讯' });
    }
    const b = (req.body || {}) as { date?: string };
    const preview = await buildDailyBriefPreview(ctx, projectId, ['ALL'], b.date);
    const results = await dispatchExternalNotify(
      ctx.configCenter,
      `${preview.projectName} · 日报简讯 (${preview.date})`,
      preview.markdownText,
      { projectId, type: 'daily_brief', date: preview.date },
    );
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'DAILY_BRIEF_PUSH',
      resourceType: 'daily_brief',
      summary: `推送 ${preview.date} 项目日报简讯`,
    });
    return { ok: true, data: { preview, results } };
  });

  /** 7. 查询通用作业单元问题卡点列表 */
  app.get('/api/v1/projects/:projectId/unit-issues', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;
    const q = req.query as { status?: string; severity?: string; keyword?: string };
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT ui.*, s.code AS section_code, s.name AS section_name
       FROM unit_issues ui
       LEFT JOIN sections s ON s.id = ui.section_id
       WHERE ui.project_id = ?
       ORDER BY ui.created_at DESC`,
      [projectId],
    );
    const kw = String(q.keyword || '').trim().toLowerCase();
    const list = rows
      .filter((r) => ctx.rbac.isSectionAllowed(auth.access, r.section_id ? String(r.section_id) : null))
      .filter((r) => !q.status || String(r.status) === q.status)
      .filter((r) => !q.severity || String(r.severity) === q.severity)
      .filter((r) => !kw || `${r.work_unit_code} ${r.work_unit_name} ${r.title} ${r.description}`.toLowerCase().includes(kw))
      .map(rowToUnitIssue);
    return { ok: true, data: list };
  });

  /** 8. 新增作业单元卡点 */
  app.post('/api/v1/projects/:projectId/unit-issues', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;
    const b = (req.body || {}) as Record<string, unknown>;
    const title = String(b.title || '').trim();
    if (!title) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '卡点标题不能为空' });

    let sectionId = b.sectionId ? String(b.sectionId).trim() : null;
    let workUnitId = b.workUnitId ? String(b.workUnitId).trim() : null;
    let workUnitCode = String(b.workUnitCode || '').trim();
    let workUnitName = String(b.workUnitName || '').trim();

    if (workUnitId || workUnitCode) {
      const unit = await ctx.db.queryOne<{ id: string; code: string; name: string; section_id: string | null }>(
        workUnitId
          ? 'SELECT id, code, name, section_id FROM work_units WHERE id = ? AND project_id = ?'
          : 'SELECT id, code, name, section_id FROM work_units WHERE code = ? AND project_id = ?',
        [workUnitId || workUnitCode, projectId],
      );
      if (unit) {
        workUnitId = unit.id;
        workUnitCode = unit.code;
        workUnitName = unit.name;
        if (!sectionId) sectionId = unit.section_id;
      }
    }

    if (sectionId && !ctx.rbac.isSectionAllowed(auth.access, sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权登记非授权标段卡点问题' });
    }
    const id = crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO unit_issues (
        id, project_id, section_id, work_unit_id, work_unit_code, work_unit_name,
        category, severity, title, description, owner_party, status, resolution,
        reported_by, closed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '待处理', '', ?, '', ?, ?)`,
      [
        id,
        projectId,
        sectionId,
        workUnitId,
        workUnitCode,
        workUnitName,
        String(b.category || '现场协调'),
        String(b.severity || '中'),
        title,
        String(b.description || ''),
        String(b.ownerParty || ''),
        auth.user.displayName || auth.user.id,
        now,
        now,
      ],
    );
    const saved = await ctx.db.queryOne<Record<string, unknown>>(
      `SELECT ui.*, s.code AS section_code, s.name AS section_name
       FROM unit_issues ui LEFT JOIN sections s ON s.id = ui.section_id WHERE ui.id = ?`,
      [id],
    );
    return { ok: true, data: rowToUnitIssue(saved!) };
  });

  /** 9. 更新或闭环作业单元卡点 */
  app.patch('/api/v1/projects/:projectId/unit-issues/:issueId', async (req, reply) => {
    const { projectId, issueId } = req.params as { projectId: string; issueId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;
    const existing = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM unit_issues WHERE id = ? AND project_id = ?',
      [issueId, projectId],
    );
    if (!existing) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '卡点记录不存在' });
    if (existing.section_id && !ctx.rbac.isSectionAllowed(auth.access, String(existing.section_id))) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权修改非授权标段卡点' });
    }
    const b = (req.body || {}) as Record<string, unknown>;
    const nextStatus = b.status !== undefined ? String(b.status) : String(existing.status);
    const now = nowTimestamp();
    const closedAt = nextStatus === '已闭环' ? String(existing.closed_at || now) : '';
    await ctx.db.run(
      `UPDATE unit_issues SET title = ?, category = ?, severity = ?, description = ?, owner_party = ?, status = ?, resolution = ?, closed_at = ?, updated_at = ?
       WHERE id = ? AND project_id = ?`,
      [
        b.title !== undefined ? String(b.title) : String(existing.title),
        b.category !== undefined ? String(b.category) : String(existing.category),
        b.severity !== undefined ? String(b.severity) : String(existing.severity),
        b.description !== undefined ? String(b.description) : String(existing.description),
        b.ownerParty !== undefined ? String(b.ownerParty) : String(existing.owner_party),
        nextStatus,
        b.resolution !== undefined ? String(b.resolution) : String(existing.resolution),
        closedAt,
        now,
        issueId,
        projectId,
      ],
    );
    const updated = await ctx.db.queryOne<Record<string, unknown>>(
      `SELECT ui.*, s.code AS section_code, s.name AS section_name
       FROM unit_issues ui LEFT JOIN sections s ON s.id = ui.section_id WHERE ui.id = ?`,
      [issueId],
    );
    return { ok: true, data: rowToUnitIssue(updated!) };
  });

  /** 10. 删除卡点记录 */
  app.delete('/api/v1/projects/:projectId/unit-issues/:issueId', async (req, reply) => {
    const { projectId, issueId } = req.params as { projectId: string; issueId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;
    const existing = await ctx.db.queryOne<{ section_id: string | null }>(
      'SELECT section_id FROM unit_issues WHERE id = ? AND project_id = ?',
      [issueId, projectId],
    );
    if (!existing) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '卡点记录不存在' });
    if (existing.section_id && !ctx.rbac.isSectionAllowed(auth.access, existing.section_id)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权删除非授权标段卡点' });
    }
    await ctx.db.run('DELETE FROM unit_issues WHERE id = ? AND project_id = ?', [issueId, projectId]);
    return { ok: true, data: { deleted: true } };
  });
}
