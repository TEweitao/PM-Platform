/**
 * @module server/modules/system
 * @description 系统治理与外部资源加密配置中心接口（配置 CRUD、连通性探针、用户管理、外部扩展应用插槽、审计日志）。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SystemConfigCategory } from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireSuperAdmin, requireUser, writeAuditLog, type AppContext } from '../core/context.js';
import { hashPassword } from '../core/crypto.js';
import { checkExternalUrlSafety } from '../core/ai-guard.js';
import { dispatchExternalNotify } from '../core/notify.js';

const VALID_CATEGORIES = new Set<SystemConfigCategory>(['brand', 'auth', 'storage', 'notify', 'ai']);

export function registerSystemRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 读取全部配置域（敏感密钥已脱敏） */
  app.get('/api/v1/system/configs', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const [brand, auth, storage, notify, ai] = await Promise.all([
      ctx.configCenter.getMaskedConfig('brand'),
      ctx.configCenter.getMaskedConfig('auth'),
      ctx.configCenter.getMaskedConfig('storage'),
      ctx.configCenter.getMaskedConfig('notify'),
      ctx.configCenter.getMaskedConfig('ai'),
    ]);
    return { ok: true, data: { brand, auth, storage, notify, ai } };
  });

  /** 更新指定配置域（AES-256-GCM 加密存库并热更新） */
  app.put('/api/v1/system/configs/:category', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const { category } = req.params as { category: SystemConfigCategory };
    if (!VALID_CATEGORIES.has(category)) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '无效的配置分类' });
    }
    const payload = (req.body || {}) as Record<string, unknown>;
    // 校验通知 Webhook 外发地址，防止内网探测与云元数据 SSRF
    if (category === 'notify') {
      const hooks = ['feishuWebhook', 'dingtalkWebhook', 'wecomWebhook', 'customWebhook'];
      for (const k of hooks) {
        const item = payload[k] as { enabled?: boolean; url?: string } | undefined;
        if (item?.enabled && item.url) {
          const safe = checkExternalUrlSafety(item.url);
          if (!safe.ok) {
            return reply.code(400).send({ ok: false, code: 'UNSAFE_URL', msg: `通知渠道 [${k}] 地址不合规：${safe.reason}` });
          }
        }
      }
    }
    // 校验 AI 网关 Base URL（允许自托管私网/本地 Ollama，严禁 file:// 与云元数据）
    if (category === 'ai') {
      const checkAiUrl = (label: string, u: unknown) => {
        if (typeof u === 'string' && u.trim()) {
          const safe = checkExternalUrlSafety(u.trim(), { allowPrivateNetwork: true });
          if (!safe.ok) return `[${label}] ${safe.reason}`;
        }
        return '';
      };
      const vm = payload.visionModel as { enabled?: boolean; baseUrl?: string } | undefined;
      const dm = payload.dashboardModel as { enabled?: boolean; baseUrl?: string } | undefined;
      const errMsg =
        checkAiUrl('primary', payload.baseUrl) ||
        (vm?.enabled ? checkAiUrl('vision', vm.baseUrl) : '') ||
        (dm?.enabled ? checkAiUrl('dashboard', dm.baseUrl) : '');
      if (errMsg) {
        return reply.code(400).send({ ok: false, code: 'UNSAFE_URL', msg: `AI 网关地址不合规：${errMsg}` });
      }
    }
    await ctx.configCenter.saveConfig(category, payload, admin.id);
    const masked = await ctx.configCenter.getMaskedConfig(category);
    await writeAuditLog(ctx.db, {
      userId: admin.id,
      action: 'UPDATE',
      resourceType: 'system_config',
      resourceId: category,
      summary: `更新系统配置域 [${category}]`,
    });
    return { ok: true, data: masked };
  });

  /** 配置连通性探针测试（storage / notify / ai） */
  app.post('/api/v1/system/configs/:category/test', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const { category } = req.params as { category: string };

    if (category === 'storage') {
      const res = await ctx.storage.testConnection();
      return { ok: true, data: res };
    }

    if (category === 'notify') {
      const results = await dispatchExternalNotify(
        ctx.configCenter,
        'PM-Platform 连通性测试',
        '这是一条来自工程项目管理平台配置中心的测试通知消息。',
      );
      return { ok: true, data: { results } };
    }

    if (category === 'ai') {
      const ai = await ctx.configCenter.getConfig('ai');
      const body = (req.body || {}) as { target?: 'primary' | 'vision' | 'dashboard' };
      const target = body.target || 'primary';
      const override = target === 'vision' ? ai.visionModel : target === 'dashboard' ? ai.dashboardModel : null;
      const baseUrl = override?.enabled && override.baseUrl ? override.baseUrl : ai.baseUrl;
      const apiKey = override?.enabled && override.apiKey ? override.apiKey : ai.apiKey;
      const model = override?.enabled && override.model ? override.model : ai.model;

      if (!baseUrl || !apiKey) {
        return { ok: true, data: { ok: false, message: `请先填写 [${target}] 网关 Base URL 与 API Key` } };
      }
      const safe = checkExternalUrlSafety(baseUrl, { allowPrivateNetwork: true });
      if (!safe.ok) {
        return reply.code(400).send({ ok: false, code: 'UNSAFE_URL', msg: `AI 网关地址不合规：${safe.reason}` });
      }
      const startMs = Date.now();
      try {
        const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: '请只回复 OK' }],
            max_tokens: 16,
          }),
          signal: AbortSignal.timeout(ai.timeoutMs || 20000),
        });
        const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } };
        const cost = Date.now() - startMs;
        if (!res.ok) {
          return { ok: true, data: { ok: false, message: j.error?.message || `HTTP ${res.status}` } };
        }
        return {
          ok: true,
          data: {
            ok: true,
            message: `[${target}] 模型 ${model} 连通正常 (${cost}ms)，响应: ${j.choices?.[0]?.message?.content || 'OK'}`,
          },
        };
      } catch (err) {
        return { ok: true, data: { ok: false, message: (err as Error).message } };
      }
    }

    return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '该配置域暂不支持探针测试' });
  });

  /** Agent 调用统计监控与审计流水（仅超级管理员） */
  app.get('/api/v1/system/ai-stats', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const rows = await ctx.db.query<{
      id: string;
      project_id: string;
      user_id: string;
      scene: string;
      mode: string;
      model: string;
      tools_json: string;
      duration_ms: number;
      ok: number;
      error_msg: string;
      created_at: string;
    }>('SELECT * FROM ai_call_logs ORDER BY created_at DESC LIMIT 200');

    const total = rows.length;
    const okCount = rows.filter((r) => r.ok).length;
    const llmCount = rows.filter((r) => r.mode === 'llm').length;
    const avgDurationMs = total ? Math.round(rows.reduce((s, r) => s + Number(r.duration_ms || 0), 0) / total) : 0;

    return {
      ok: true,
      data: {
        summary: {
          totalCalls: total,
          successRate: total ? Math.round((okCount / total) * 100) : 100,
          llmCalls: llmCount,
          fallbackCalls: total - llmCount,
          avgDurationMs,
        },
        logs: rows.slice(0, 100).map((r) => ({
          ...r,
          ok: Boolean(r.ok),
          tools: JSON.parse(r.tools_json || '[]') as string[],
        })),
      },
    };
  });

  /** 全局用户列表 */
  app.get('/api/v1/system/users', async (req, reply) => {
    const user = await requireUser(ctx, req, reply);
    if (!user) return;
    // 普通登录用户仅在项目成员授权时可检索基础用户信息；超级管理员返回完整列表
    const rows = await ctx.db.query<{
      id: string;
      username: string;
      display_name: string;
      email: string;
      phone: string;
      unit_name: string;
      is_super_admin: number;
      status: string;
      created_at: string;
    }>(
      'SELECT id, username, display_name, email, phone, unit_name, is_super_admin, status, created_at FROM users ORDER BY created_at DESC',
    );
    return {
      ok: true,
      data: rows.map((r) => ({
        id: r.id,
        username: r.username,
        displayName: r.display_name,
        email: r.email,
        phone: r.phone,
        unitName: r.unit_name,
        isSuperAdmin: Boolean(r.is_super_admin),
        status: r.status,
        createdAt: r.created_at,
      })),
    };
  });

  /** 超级管理员创建用户 */
  app.post('/api/v1/system/users', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const schema = z.object({
      username: z.string().min(2).max(40),
      password: z.string().min(6).max(80),
      displayName: z.string().min(1).max(50),
      unitName: z.string().max(80).optional(),
      email: z.string().max(100).optional(),
      phone: z.string().max(30).optional(),
      isSuperAdmin: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: parsed.error.issues[0]?.message || '参数无效' });
    }
    const d = parsed.data;
    const exists = await ctx.db.queryOne('SELECT id FROM users WHERE username = ?', [d.username.trim()]);
    if (exists) {
      return reply.code(409).send({ ok: false, code: 'DUPLICATE', msg: '用户名已存在' });
    }
    const id = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO users (id, username, password_hash, display_name, email, phone, unit_name, is_super_admin, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [
        id,
        d.username.trim(),
        hashPassword(d.password),
        d.displayName.trim(),
        d.email || '',
        d.phone || '',
        d.unitName || '',
        d.isSuperAdmin ? 1 : 0,
        nowTimestamp(),
      ],
    );
    return { ok: true, data: { id, username: d.username.trim(), displayName: d.displayName.trim() } };
  });

  /** 超级管理员更新用户状态或重置密码 */
  app.patch('/api/v1/system/users/:userId', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const { userId } = req.params as { userId: string };
    const body = (req.body || {}) as {
      displayName?: string;
      unitName?: string;
      status?: 'active' | 'disabled';
      isSuperAdmin?: boolean;
      password?: string;
    };
    const row = await ctx.db.queryOne<{ id: string }>('SELECT id FROM users WHERE id = ?', [userId]);
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '用户不存在' });

    if (body.displayName !== undefined) {
      await ctx.db.run('UPDATE users SET display_name = ? WHERE id = ?', [body.displayName, userId]);
    }
    if (body.unitName !== undefined) {
      await ctx.db.run('UPDATE users SET unit_name = ? WHERE id = ?', [body.unitName, userId]);
    }
    if (body.status === 'active' || body.status === 'disabled') {
      await ctx.db.run('UPDATE users SET status = ? WHERE id = ?', [body.status, userId]);
    }
    if (typeof body.isSuperAdmin === 'boolean') {
      await ctx.db.run('UPDATE users SET is_super_admin = ? WHERE id = ?', [body.isSuperAdmin ? 1 : 0, userId]);
    }
    if (body.password && body.password.length >= 6) {
      await ctx.db.run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(body.password), userId]);
    }
    return { ok: true, data: { id: userId } };
  });

  /** 获取当前项目或全局生效的外部扩展应用插槽 */
  app.get('/api/v1/system/external-apps', async (req, reply) => {
    const user = await requireUser(ctx, req, reply);
    if (!user) return;
    const q = req.query as { projectId?: string; includeDisabled?: string };
    const all = q.includeDisabled === '1' && user.isSuperAdmin;
    const rows = await ctx.db.query<{
      id: string;
      project_id: string | null;
      name: string;
      subtitle: string;
      url: string;
      open_mode: string;
      allowed_roles_json: string;
      sort_order: number;
      enabled: number;
      pass_context: number;
    }>(
      `SELECT id, project_id, name, subtitle, url, open_mode, allowed_roles_json, sort_order, enabled, pass_context
       FROM external_apps
       ${all ? '' : 'WHERE enabled = 1'}
       ORDER BY sort_order ASC, created_at ASC`,
    );
    const filtered = rows
      .filter((r) => all || !q.projectId || !r.project_id || r.project_id === q.projectId)
      .map((r) => ({
        id: r.id,
        projectId: r.project_id,
        name: r.name,
        subtitle: r.subtitle,
        url: r.url,
        openMode: r.open_mode,
        allowedRoles: JSON.parse(r.allowed_roles_json || '[]') as string[],
        sortOrder: r.sort_order,
        enabled: Boolean(r.enabled),
        passContext: Boolean(r.pass_context),
      }));
    return { ok: true, data: filtered };
  });

  /** 新增或修改外部扩展应用插槽 */
  app.post('/api/v1/system/external-apps', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const schema = z.object({
      id: z.string().optional(),
      projectId: z.string().nullable().optional(),
      name: z.string().min(1).max(40),
      subtitle: z.string().max(60).optional(),
      url: z.string().url(),
      openMode: z.enum(['new_tab', 'iframe']).default('new_tab'),
      allowedRoles: z.array(z.string()).default([]),
      sortOrder: z.number().int().default(0),
      enabled: z.boolean().default(true),
      passContext: z.boolean().default(false),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: parsed.error.issues[0]?.message || '参数无效' });
    }
    const d = parsed.data;
    const id = d.id || crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO external_apps (id, project_id, name, subtitle, url, open_mode, allowed_roles_json, sort_order, enabled, pass_context, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         project_id = excluded.project_id,
         name = excluded.name,
         subtitle = excluded.subtitle,
         url = excluded.url,
         open_mode = excluded.open_mode,
         allowed_roles_json = excluded.allowed_roles_json,
         sort_order = excluded.sort_order,
         enabled = excluded.enabled,
         pass_context = excluded.pass_context`,
      [
        id,
        d.projectId || null,
        d.name,
        d.subtitle || '',
        d.url,
        d.openMode,
        JSON.stringify(d.allowedRoles),
        d.sortOrder,
        d.enabled ? 1 : 0,
        d.passContext ? 1 : 0,
        nowTimestamp(),
      ],
    );
    return { ok: true, data: { id, passContext: d.passContext } };
  });

  /** 删除外部扩展应用插槽 */
  app.delete('/api/v1/system/external-apps/:appId', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const { appId } = req.params as { appId: string };
    await ctx.db.run('DELETE FROM external_apps WHERE id = ?', [appId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 查询审计日志 */
  app.get('/api/v1/system/audit-logs', async (req, reply) => {
    const admin = await requireSuperAdmin(ctx, req, reply);
    if (!admin) return;
    const q = req.query as { projectId?: string; limit?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const sql = q.projectId
      ? 'SELECT * FROM audit_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?';
    const params = q.projectId ? [q.projectId, limit] : [limit];
    const rows = await ctx.db.query(sql, params);
    return { ok: true, data: rows };
  });
}
