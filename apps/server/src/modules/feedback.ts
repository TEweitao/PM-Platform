/**
 * @module server/modules/feedback
 * @description 用户反馈 / Issue 与优化建议工单闭环：支持全员提报与本人进度追踪、管理员筛选分派与回复留痕。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type {
  UserFeedbackCategory,
  UserFeedbackPriority,
  UserFeedbackRecord,
  UserFeedbackStatus,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { dispatchExternalNotify } from '../core/notify.js';

function rowToFeedback(r: Record<string, unknown>): UserFeedbackRecord {
  let attachmentIds: string[] = [];
  try {
    attachmentIds = JSON.parse(String(r.attachment_ids_json || '[]')) as string[];
  } catch {
    attachmentIds = [];
  }
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    feedbackNo: String(r.feedback_no || ''),
    category: (r.category as UserFeedbackCategory) || '功能建议',
    moduleName: String(r.module_name || '通用'),
    priority: (r.priority as UserFeedbackPriority) || '中',
    title: String(r.title || ''),
    description: String(r.description || ''),
    pagePath: String(r.page_path || ''),
    attachmentIds,
    status: (r.status as UserFeedbackStatus) || '待受理',
    replyText: String(r.reply_text || ''),
    repliedBy: String(r.replied_by || ''),
    repliedAt: String(r.replied_at || ''),
    createdBy: String(r.created_by || ''),
    createdByName: String(r.created_by_name || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

export async function createFeedbackInternal(
  ctx: AppContext,
  projectId: string,
  user: { id: string; displayName: string },
  input: {
    category?: string;
    moduleName?: string;
    priority?: string;
    title: string;
    description?: string;
    pagePath?: string;
    attachmentIds?: string[];
  },
): Promise<UserFeedbackRecord> {
  const id = crypto.randomUUID();
  const now = nowTimestamp();
  const ymd = now.slice(0, 10).replace(/-/g, '');
  const feedbackNo = `FB-${ymd}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  await ctx.db.run(
    `INSERT INTO user_feedback (
      id, project_id, feedback_no, category, module_name, priority, title, description, page_path,
      attachment_ids_json, status, reply_text, replied_by, replied_at, created_by, created_by_name, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '待受理', '', '', '', ?, ?, ?, ?)`,
    [
      id,
      projectId,
      feedbackNo,
      input.category || '功能建议',
      input.moduleName || '通用',
      input.priority || '中',
      input.title.trim(),
      (input.description || '').trim(),
      input.pagePath || '',
      JSON.stringify(Array.isArray(input.attachmentIds) ? input.attachmentIds : []),
      user.id,
      user.displayName,
      now,
      now,
    ],
  );

  // 静默异步派发外部通知，绝不阻塞主流程
  void dispatchExternalNotify(
    ctx.configCenter,
    `新用户反馈 [${feedbackNo}] ${input.title}`,
    `类型：${input.category || '功能建议'} ｜ 优先级：${input.priority || '中'}\n提交人：${user.displayName}\n描述：${input.description || '—'}`,
    { projectId, feedbackNo },
  ).catch(() => {});

  const saved = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM user_feedback WHERE id = ?', [id]);
  return rowToFeedback(saved!);
}

export function registerFeedbackRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 查询反馈工单列表（全标段管理员看全部，普通成员仅看本人提交） */
  app.get('/api/v1/projects/:projectId/feedback', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const q = req.query as { status?: string; category?: string };
    const isAdmin =
      auth.user.isSuperAdmin ||
      (auth.access.permissions.admin?.read && auth.access.sectionScopes.includes('ALL'));

    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM user_feedback WHERE project_id = ? ORDER BY created_at DESC LIMIT 200',
      [projectId],
    );
    const list = rows
      .filter((r) => isAdmin || String(r.created_by) === auth.user.id)
      .filter((r) => !q.status || String(r.status) === q.status)
      .filter((r) => !q.category || String(r.category) === q.category)
      .map(rowToFeedback);
    return { ok: true, data: list };
  });

  /** 提交新反馈 / Issue */
  app.post('/api/v1/projects/:projectId/feedback', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const b = (req.body || {}) as Record<string, unknown>;
    const title = String(b.title || '').trim();
    if (!title) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '反馈标题不能为空' });

    const created = await createFeedbackInternal(ctx, projectId, auth.user, {
      category: String(b.category || '功能建议'),
      moduleName: String(b.moduleName || '通用'),
      priority: String(b.priority || '中'),
      title,
      description: String(b.description || ''),
      pagePath: String(b.pagePath || ''),
      attachmentIds: Array.isArray(b.attachmentIds) ? b.attachmentIds.map(String) : [],
    });
    return { ok: true, data: created };
  });

  /** 管理员分派处理反馈状态、优先级并回复 */
  app.patch('/api/v1/projects/:projectId/feedback/:feedbackId', async (req, reply) => {
    const { projectId, feedbackId } = req.params as { projectId: string; feedbackId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    const existing = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM user_feedback WHERE id = ? AND project_id = ?',
      [feedbackId, projectId],
    );
    if (!existing) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '反馈工单不存在' });

    const b = (req.body || {}) as Record<string, unknown>;
    const now = nowTimestamp();
    const replyText = b.replyText !== undefined ? String(b.replyText) : String(existing.reply_text || '');
    const repliedBy = b.replyText !== undefined ? auth.user.displayName : String(existing.replied_by || '');
    const repliedAt = b.replyText !== undefined ? now : String(existing.replied_at || '');

    await ctx.db.run(
      `UPDATE user_feedback SET status = ?, priority = ?, reply_text = ?, replied_by = ?, replied_at = ?, updated_at = ?
       WHERE id = ? AND project_id = ?`,
      [
        b.status !== undefined ? String(b.status) : String(existing.status),
        b.priority !== undefined ? String(b.priority) : String(existing.priority),
        replyText,
        repliedBy,
        repliedAt,
        now,
        feedbackId,
        projectId,
      ],
    );
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'FEEDBACK_UPDATE',
      resourceType: 'user_feedback',
      resourceId: feedbackId,
      summary: `处理反馈工单 [${existing.feedback_no}] 状态=${b.status || existing.status}`,
    });
    const updated = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM user_feedback WHERE id = ?', [feedbackId]);
    return { ok: true, data: rowToFeedback(updated!) };
  });
}
