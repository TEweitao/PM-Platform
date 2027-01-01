/**
 * @module server/modules/scheduler
 * @description 内置定时任务调度中心（原生 Node 心跳驱动，支持周期幂等防重、标段权限裁剪与只读 AI 巡检任务）。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type {
  ProjectRoleCode,
  ScheduledTaskKind,
  ScheduledTaskLogRecord,
  ScheduledTaskRecord,
  ScheduledTaskType,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { inspectPromptSecurity } from '../core/ai-guard.js';
import { dispatchExternalNotify, formatAlertsMarkdown, summarizeProjectAlerts } from '../core/notify.js';
import { buildDailyBriefPreview } from './daily-schedule.js';
import { executeSyncConnector } from './external-sync.js';
import { detectAndCleanLeakedToolTags } from './ai-assistant.js';

const VALID_TYPES = new Set<ScheduledTaskType>(['due_reminder', 'daily_brief', 'daily_chase', 'agent_prompt', 'external_sync']);
const VALID_KINDS = new Set<ScheduledTaskKind>(['daily', 'workdays', 'weekly', 'monthly', 'once']);

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw) as T;
  } catch {
    // 忽略脏 JSON
  }
  return fallback;
}

export function rowToTask(r: Record<string, unknown>): ScheduledTaskRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    name: String(r.name || ''),
    taskType: (r.task_type as ScheduledTaskType) || 'daily_brief',
    scheduleKind: (r.schedule_kind as ScheduledTaskKind) || 'daily',
    runTime: String(r.run_time || '08:30'),
    weekdays: safeJsonParse<number[]>(r.weekdays_json, []),
    dayOfMonth: Number(r.day_of_month || 1),
    runDate: String(r.run_date || ''),
    recipientMode: (r.recipient_mode as ScheduledTaskRecord['recipientMode']) || 'self',
    recipientRoles: safeJsonParse<ProjectRoleCode[]>(r.recipient_roles_json, []),
    prompt: String(r.prompt || ''),
    enabled: Number(r.enabled ?? 1) === 1,
    ownerUserId: String(r.owner_user_id || ''),
    ownerName: String(r.owner_name || ''),
    ownerRole: String(r.owner_role || ''),
    ownerScopes: safeJsonParse<string[]>(r.owner_scopes_json, ['ALL']),
    lastRunSlot: String(r.last_run_slot || ''),
    lastRunAt: String(r.last_run_at || ''),
    lastStatus: String(r.last_status || ''),
    lastSummary: String(r.last_summary || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

function rowToLog(r: Record<string, unknown>): ScheduledTaskLogRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    taskId: String(r.task_id || ''),
    taskName: String(r.task_name || ''),
    taskType: (r.task_type as ScheduledTaskType) || 'daily_brief',
    triggerSource: r.trigger_source === 'manual' ? 'manual' : 'cron',
    ok: Number(r.ok ?? 1) === 1,
    summary: String(r.summary || ''),
    outputPreview: String(r.output_preview || ''),
    errorMsg: String(r.error_msg || ''),
    durationMs: Number(r.duration_ms || 0),
    createdAt: String(r.created_at || ''),
  };
}

function getBeijingClock(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hhmm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return { dateStr, hhmm, weekday: d.getUTCDay(), dayOfMonth: d.getUTCDate(), slot: `${dateStr} ${hhmm}` };
}

function shouldTaskTriggerNow(task: ScheduledTaskRecord, clock: ReturnType<typeof getBeijingClock>): boolean {
  if (!task.enabled) return false;
  if (task.runTime !== clock.hhmm) return false;
  if (task.lastRunSlot === clock.slot) return false;
  if (task.scheduleKind === 'daily') return true;
  if (task.scheduleKind === 'workdays') return clock.weekday >= 1 && clock.weekday <= 5;
  if (task.scheduleKind === 'weekly') return task.weekdays.includes(clock.weekday);
  if (task.scheduleKind === 'monthly') return task.dayOfMonth === clock.dayOfMonth;
  if (task.scheduleKind === 'once') return task.runDate === clock.dateStr;
  return false;
}

/**
 * 执行单条定时任务并记录日志（严格按任务所有者标段范围裁剪数据，绝不允许写库副作用）
 */
export async function executeScheduledTask(
  ctx: AppContext,
  task: ScheduledTaskRecord,
  triggerSource: 'cron' | 'manual',
): Promise<ScheduledTaskLogRecord> {
  const startMs = Date.now();
  const clock = getBeijingClock();
  const scopes = task.ownerScopes.length ? task.ownerScopes : ['ALL'];
  let ok = true;
  let summary = '';
  let outputPreview = '';
  let errorMsg = '';

  try {
    const proj = await ctx.db.queryOne<{ name: string }>('SELECT name FROM projects WHERE id = ?', [task.projectId]);
    const projName = proj?.name || '工程项目';

    if (task.taskType === 'due_reminder') {
      const alertSum = await summarizeProjectAlerts(ctx.db, task.projectId, scopes);
      outputPreview = formatAlertsMarkdown(projName, alertSum);
      summary = `到期提醒汇总完成：共 ${alertSum.total} 项（逾期 ${alertSum.overdue} / 紧急 ${alertSum.urgent}）`;
    } else if (task.taskType === 'daily_brief') {
      const brief = await buildDailyBriefPreview(ctx, task.projectId, scopes, clock.dateStr);
      outputPreview = brief.markdownText;
      summary = `日报简讯汇总完成：完工 ${brief.stats.completedUnits}/${brief.stats.totalUnits}，未闭环卡点 ${brief.stats.openIssues}`;
    } else if (task.taskType === 'daily_chase') {
      const brief = await buildDailyBriefPreview(ctx, task.projectId, scopes, clock.dateStr);
      if (brief.missingSections.length === 0) {
        outputPreview = `【${projName}】${clock.dateStr} 速报已全部上报完成（${brief.stats.submittedSections}/${brief.stats.totalSections}）。`;
        summary = '当日全部标段已完成速报，无需催报';
      } else {
        outputPreview = [
          `【${projName}】${clock.dateStr} 每日速报催报提醒`,
          `尚有 ${brief.missingSections.length} 个标段未提交当日速报：`,
          ...brief.missingSections.map((m) => `- ${m.code} ${m.name}`),
        ].join('\n');
        summary = `识别未报标段 ${brief.missingSections.length} 个`;
      }
    } else if (task.taskType === 'agent_prompt') {
      const guard = inspectPromptSecurity(task.prompt, projName);
      if (!guard.allowed) {
        throw new Error(`安全护栏拦截：${guard.reason}`);
      }
      const brief = await buildDailyBriefPreview(ctx, task.projectId, scopes, clock.dateStr);
      const alertSum = await summarizeProjectAlerts(ctx.db, task.projectId, scopes);
      const aiCfg = await ctx.configCenter.getConfig('ai');
      if (aiCfg.enabled && aiCfg.baseUrl && aiCfg.apiKey) {
        try {
          const res = await fetch(`${aiCfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${aiCfg.apiKey}` },
            body: JSON.stringify({
              model: aiCfg.model,
              temperature: 0.2,
              max_tokens: 1200,
              messages: [
                {
                  role: 'system',
                  content: `你是「${projName}」只读定时巡检助手，只能基于提供的项目真实快照生成简要汇报，严禁编造数据或提出执行写操作。`,
                },
                {
                  role: 'user',
                  content: `定时指令：${task.prompt}\n\n最新快照：\n${brief.markdownText}\n\n预警统计：${JSON.stringify({ total: alertSum.total, overdue: alertSum.overdue, urgent: alertSum.urgent })}`,
                },
              ],
            }),
            signal: AbortSignal.timeout(Math.min(aiCfg.timeoutMs || 30000, 45000)),
          });
          if (res.ok) {
            const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
            const cleaned = detectAndCleanLeakedToolTags(j.choices?.[0]?.message?.content || '').cleaned;
            outputPreview = cleaned || brief.markdownText;
            summary = '已完成无头只读 AI 巡检汇报';
          } else {
            outputPreview = brief.markdownText;
            summary = `AI 网关 HTTP ${res.status}，已自动回退标准快照汇报`;
          }
        } catch {
          outputPreview = brief.markdownText;
          summary = 'AI 网关不可用，已自动回退标准快照汇报';
        }
      } else {
        outputPreview = `【定时只读巡检 · 本地规则摘要】\n指令：${task.prompt}\n\n${brief.markdownText}`;
        summary = '已完成本地只读巡检汇总';
      }
    } else if (task.taskType === 'external_sync') {
      const connectors = await ctx.db.query<{ id: string; name: string }>(
        'SELECT id, name FROM external_sync_connectors WHERE project_id = ? AND enabled = 1',
        [task.projectId],
      );
      if (connectors.length === 0) {
        outputPreview = '当前项目无已启用的外部同步连接器。';
        summary = '无可执行的外部同步连接器';
      } else {
        const lines: string[] = [];
        let okCount = 0;
        for (const c of connectors) {
          const r = await executeSyncConnector(ctx, task.projectId, c.id, scopes, { operatorId: task.ownerUserId });
          if (r.ok) okCount += 1;
          lines.push(`- ${c.name}: ${r.summary}`);
        }
        outputPreview = lines.join('\n');
        summary = `外部同步完成：${okCount}/${connectors.length} 个连接器成功`;
      }
    }

    // 广播任务向已配置的外部渠道派发通知
    if (task.recipientMode !== 'self' && outputPreview) {
      await dispatchExternalNotify(ctx.configCenter, `${projName} · ${task.name}`, outputPreview, {
        projectId: task.projectId,
        taskId: task.id,
        taskType: task.taskType,
      });
    }
  } catch (err) {
    ok = false;
    errorMsg = err instanceof Error ? err.message : String(err);
    summary = `执行失败：${errorMsg}`;
  }

  const now = nowTimestamp();
  const durationMs = Date.now() - startMs;
  const logId = crypto.randomUUID();
  await ctx.db.run(
    `INSERT INTO scheduled_task_logs (
      id, project_id, task_id, task_name, task_type, trigger_source, ok, summary, output_preview, error_msg, duration_ms, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      logId,
      task.projectId,
      task.id,
      task.name,
      task.taskType,
      triggerSource,
      ok ? 1 : 0,
      summary,
      outputPreview.slice(0, 4000),
      errorMsg,
      durationMs,
      now,
    ],
  );

  const shouldDisableOnce = triggerSource === 'cron' && task.scheduleKind === 'once' && ok;
  await ctx.db.run(
    `UPDATE scheduled_tasks SET last_run_slot = ?, last_run_at = ?, last_status = ?, last_summary = ?, enabled = ?, updated_at = ?
     WHERE id = ?`,
    [
      triggerSource === 'cron' ? clock.slot : task.lastRunSlot,
      now,
      ok ? 'ok' : 'failed',
      summary,
      shouldDisableOnce ? 0 : task.enabled ? 1 : 0,
      now,
      task.id,
    ],
  );

  const savedLog = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM scheduled_task_logs WHERE id = ?', [logId]);
  return rowToLog(savedLog!);
}

/** 启动后台 60s 心跳调度器（返回停止函数） */
export function startTaskScheduler(ctx: AppContext): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const clock = getBeijingClock();
      const rows = await ctx.db.query<Record<string, unknown>>('SELECT * FROM scheduled_tasks WHERE enabled = 1');
      for (const r of rows) {
        const task = rowToTask(r);
        if (shouldTaskTriggerNow(task, clock)) {
          await executeScheduledTask(ctx, task, 'cron');
        }
      }
    } catch {
      // 定时心跳异常不崩溃主进程
    } finally {
      running = false;
    }
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

function isGlobalManager(isSuperAdmin: boolean, roleCode: string, scopes: string[]): boolean {
  return isSuperAdmin || ((roleCode === 'owner_admin' || roleCode === 'owner_staff') && scopes.includes('ALL'));
}

export function registerSchedulerRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 1. 查询当前用户可见定时任务列表 */
  app.get('/api/v1/projects/:projectId/scheduled-tasks', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM scheduled_tasks WHERE project_id = ? ORDER BY created_at DESC',
      [projectId],
    );
    const canSeeAll = isGlobalManager(auth.user.isSuperAdmin, auth.access.roleCode, auth.access.sectionScopes);
    const list = rows
      .map(rowToTask)
      .filter((t) => canSeeAll || t.ownerUserId === auth.user.id);
    return { ok: true, data: list };
  });

  /** 2. 创建定时任务（普通成员仅限个人任务；广播任务仅全标段管理员） */
  app.post('/api/v1/projects/:projectId/scheduled-tasks', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const b = (req.body || {}) as Record<string, unknown>;
    const name = String(b.name || '').trim();
    const taskType = String(b.taskType || 'daily_brief') as ScheduledTaskType;
    const scheduleKind = String(b.scheduleKind || 'daily') as ScheduledTaskKind;
    const runTime = /^\d{2}:\d{2}$/.test(String(b.runTime || '')) ? String(b.runTime) : '08:30';
    const recipientMode = String(b.recipientMode || 'self') as ScheduledTaskRecord['recipientMode'];
    const prompt = String(b.prompt || '').trim();

    if (!name) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '任务名称不能为空' });
    if (!VALID_TYPES.has(taskType)) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '无效的任务类型' });
    if (!VALID_KINDS.has(scheduleKind)) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '无效的调度周期' });

    const canBroadcast = isGlobalManager(auth.user.isSuperAdmin, auth.access.roleCode, auth.access.sectionScopes);
    if (recipientMode !== 'self' && !canBroadcast) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_ROLE', msg: '仅全标段管理员可创建广播推送定时任务' });
    }

    if (taskType === 'agent_prompt') {
      if (!prompt) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: 'AI 巡检任务必须填写只读指令内容' });
      const proj = await ctx.db.queryOne<{ name: string }>('SELECT name FROM projects WHERE id = ?', [projectId]);
      const guard = inspectPromptSecurity(prompt, proj?.name);
      if (!guard.allowed) {
        return reply.code(400).send({ ok: false, code: 'PROMPT_BLOCKED', msg: guard.refusalReply });
      }
    }

    const id = crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO scheduled_tasks (
        id, project_id, name, task_type, schedule_kind, run_time, weekdays_json, day_of_month, run_date,
        recipient_mode, recipient_roles_json, prompt, enabled, owner_user_id, owner_name, owner_role, owner_scopes_json,
        last_run_slot, last_run_at, last_status, last_summary, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', ?, ?)`,
      [
        id,
        projectId,
        name,
        taskType,
        scheduleKind,
        runTime,
        JSON.stringify(Array.isArray(b.weekdays) ? b.weekdays : []),
        Math.min(28, Math.max(1, Number(b.dayOfMonth) || 1)),
        String(b.runDate || ''),
        canBroadcast ? recipientMode : 'self',
        JSON.stringify(Array.isArray(b.recipientRoles) ? b.recipientRoles : []),
        prompt,
        b.enabled === false ? 0 : 1,
        auth.user.id,
        auth.user.displayName,
        auth.access.roleCode,
        JSON.stringify(auth.access.sectionScopes),
        now,
        now,
      ],
    );
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'SCHEDULE_CREATE',
      resourceType: 'scheduled_task',
      resourceId: id,
      summary: `创建定时任务「${name}」(${taskType}/${scheduleKind} ${runTime})`,
    });
    const saved = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM scheduled_tasks WHERE id = ?', [id]);
    return { ok: true, data: rowToTask(saved!) };
  });

  /** 3. 更新/启停定时任务 */
  app.patch('/api/v1/projects/:projectId/scheduled-tasks/:taskId', async (req, reply) => {
    const { projectId, taskId } = req.params as { projectId: string; taskId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM scheduled_tasks WHERE id = ? AND project_id = ?',
      [taskId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '定时任务不存在' });
    const existing = rowToTask(row);
    const canBroadcast = isGlobalManager(auth.user.isSuperAdmin, auth.access.roleCode, auth.access.sectionScopes);
    if (!canBroadcast && existing.ownerUserId !== auth.user.id) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN', msg: '无权修改他人创建的定时任务' });
    }
    const b = (req.body || {}) as Record<string, unknown>;
    const nextPrompt = b.prompt !== undefined ? String(b.prompt).trim() : existing.prompt;
    if (existing.taskType === 'agent_prompt' && nextPrompt) {
      const proj = await ctx.db.queryOne<{ name: string }>('SELECT name FROM projects WHERE id = ?', [projectId]);
      const guard = inspectPromptSecurity(nextPrompt, proj?.name);
      if (!guard.allowed) {
        return reply.code(400).send({ ok: false, code: 'PROMPT_BLOCKED', msg: guard.refusalReply });
      }
    }
    const now = nowTimestamp();
    await ctx.db.run(
      `UPDATE scheduled_tasks SET name = ?, schedule_kind = ?, run_time = ?, weekdays_json = ?, day_of_month = ?, run_date = ?, prompt = ?, enabled = ?, updated_at = ?
       WHERE id = ? AND project_id = ?`,
      [
        b.name !== undefined ? String(b.name).trim() || existing.name : existing.name,
        b.scheduleKind !== undefined ? String(b.scheduleKind) : existing.scheduleKind,
        b.runTime !== undefined && /^\d{2}:\d{2}$/.test(String(b.runTime)) ? String(b.runTime) : existing.runTime,
        b.weekdays !== undefined ? JSON.stringify(b.weekdays) : JSON.stringify(existing.weekdays),
        b.dayOfMonth !== undefined ? Number(b.dayOfMonth) : existing.dayOfMonth,
        b.runDate !== undefined ? String(b.runDate) : existing.runDate,
        nextPrompt,
        b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        now,
        taskId,
        projectId,
      ],
    );
    const updated = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM scheduled_tasks WHERE id = ?', [taskId]);
    return { ok: true, data: rowToTask(updated!) };
  });

  /** 4. 删除定时任务 */
  app.delete('/api/v1/projects/:projectId/scheduled-tasks/:taskId', async (req, reply) => {
    const { projectId, taskId } = req.params as { projectId: string; taskId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM scheduled_tasks WHERE id = ? AND project_id = ?',
      [taskId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '定时任务不存在' });
    const canBroadcast = isGlobalManager(auth.user.isSuperAdmin, auth.access.roleCode, auth.access.sectionScopes);
    if (!canBroadcast && String(row.owner_user_id) !== auth.user.id) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN', msg: '无权删除他人创建的定时任务' });
    }
    await ctx.db.run('DELETE FROM scheduled_tasks WHERE id = ? AND project_id = ?', [taskId, projectId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 5. 手动立即试跑定时任务 */
  app.post('/api/v1/projects/:projectId/scheduled-tasks/:taskId/run', async (req, reply) => {
    const { projectId, taskId } = req.params as { projectId: string; taskId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM scheduled_tasks WHERE id = ? AND project_id = ?',
      [taskId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '定时任务不存在' });
    const task = rowToTask(row);
    const canBroadcast = isGlobalManager(auth.user.isSuperAdmin, auth.access.roleCode, auth.access.sectionScopes);
    if (!canBroadcast && task.ownerUserId !== auth.user.id) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN', msg: '无权执行他人定时任务' });
    }
    const log = await executeScheduledTask(ctx, task, 'manual');
    return { ok: true, data: log };
  });

  /** 6. 查询定时任务执行日志 */
  app.get('/api/v1/projects/:projectId/scheduled-tasks/logs', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM scheduled_task_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 100',
      [projectId],
    );
    return { ok: true, data: rows.map(rowToLog) };
  });
}
