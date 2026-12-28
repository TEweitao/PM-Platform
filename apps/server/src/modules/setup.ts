/**
 * @module server/modules/setup
 * @description 首次启动初始化向导与公开元信息接口（无需外部配置，开箱即用）。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { nowTimestamp } from '../db/client.js';
import type { AppContext } from '../core/context.js';
import { hashPassword } from '../core/crypto.js';

const initSchema = z.object({
  siteTitle: z.string().min(1).max(60).default('工程项目管理平台'),
  subtitle: z.string().max(120).optional(),
  username: z.string().min(2).max(40),
  password: z.string().min(6).max(80),
  displayName: z.string().min(1).max(50),
  unitName: z.string().max(80).optional(),
});

export function registerSetupRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 公开运行信息：供前端启动时获取品牌名、初始化状态及已启用的登录渠道（绝不下发任何密钥） */
  app.get('/api/v1/system/public-config', async () => {
    const [initialized, brand, authCfg] = await Promise.all([
      ctx.auth.isInitialized(),
      ctx.configCenter.getConfig('brand'),
      ctx.configCenter.getConfig('auth'),
    ]);
    return {
      ok: true,
      data: {
        initialized,
        brand: { siteTitle: brand.siteTitle, subtitle: brand.subtitle, timezone: brand.timezone },
        authProviders: {
          local: authCfg.localEnabled,
          feishu: authCfg.feishu.enabled && Boolean(authCfg.feishu.appId),
          oidc: authCfg.oidc.enabled && Boolean(authCfg.oidc.issuerUrl && authCfg.oidc.clientId),
          oidcName: authCfg.oidc.providerName,
        },
      },
    };
  });

  /** 首次初始化系统（仅当 users 表为空时允许调用一次） */
  app.post('/api/v1/setup/initialize', async (req, reply) => {
    const already = await ctx.auth.isInitialized();
    if (already) {
      return reply.code(409).send({ ok: false, code: 'ALREADY_INITIALIZED', msg: '系统已完成初始化，请直接登录' });
    }
    const parsed = initSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: parsed.error.issues[0]?.message || '参数无效' });
    }
    const d = parsed.data;
    const now = nowTimestamp();
    const userId = crypto.randomUUID();

    await ctx.db.run(
      `INSERT INTO users (id, username, password_hash, display_name, unit_name, is_super_admin, status, created_at)
       VALUES (?, ?, ?, ?, ?, 1, 'active', ?)`,
      [userId, d.username.trim(), hashPassword(d.password), d.displayName.trim(), d.unitName || '', now],
    );

    await ctx.configCenter.saveConfig(
      'brand',
      { siteTitle: d.siteTitle.trim(), subtitle: d.subtitle?.trim() || '通用多项目全过程工程管控系统' },
      userId,
    );

    const loginRes = await ctx.auth.loginLocal(d.username.trim(), d.password);
    return { ok: true, data: loginRes };
  });

  /** 本地账号密码登录 */
  app.post('/api/v1/auth/login', async (req, reply) => {
    const body = (req.body || {}) as { username?: string; password?: string };
    const authCfg = await ctx.configCenter.getConfig('auth');
    if (!authCfg.localEnabled) {
      return reply.code(403).send({ ok: false, code: 'LOCAL_DISABLED', msg: '本地密码登录已关闭，请使用统一认证' });
    }
    if (!body.username || !body.password) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请输入用户名与密码' });
    }
    const res = await ctx.auth.loginLocal(body.username, body.password);
    if (!res) {
      return reply.code(401).send({ ok: false, code: 'INVALID_CREDENTIALS', msg: '用户名或密码错误，或账号已停用' });
    }
    return { ok: true, data: res };
  });

  /** 获取第三方登录授权跳转地址 */
  app.get('/api/v1/auth/external-url', async (req, reply) => {
    const q = req.query as { provider?: 'feishu' | 'oidc'; origin?: string };
    if (q.provider !== 'feishu' && q.provider !== 'oidc') {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '不支持的认证提供方' });
    }
    try {
      const url = await ctx.auth.getExternalAuthorizeUrl(q.provider, q.origin || `${req.protocol}://${req.hostname}`);
      return { ok: true, data: { url } };
    } catch (err) {
      return reply.code(400).send({ ok: false, code: 'PROVIDER_DISABLED', msg: (err as Error).message });
    }
  });

  /** 第三方登录回调换取 JWT */
  app.post('/api/v1/auth/external-callback', async (req, reply) => {
    const body = (req.body || {}) as { provider?: 'feishu' | 'oidc'; code?: string; redirectUri?: string };
    if ((body.provider !== 'feishu' && body.provider !== 'oidc') || !body.code) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '缺少授权码或提供方参数' });
    }
    try {
      const res = await ctx.auth.loginExternalCallback(body.provider, body.code, body.redirectUri || '');
      return { ok: true, data: res };
    } catch (err) {
      return reply.code(400).send({ ok: false, code: 'OAUTH_ERROR', msg: (err as Error).message });
    }
  });

  /** 查询当前登录用户与所属项目概况 */
  app.get('/api/v1/auth/me', async (req, reply) => {
    const q = req.query as { token?: string };
    const user = await ctx.auth.authenticateToken(req.headers.authorization || q.token);
    if (!user) return reply.code(401).send({ ok: false, code: 'UNAUTHORIZED', msg: '未登录' });
    return { ok: true, data: { user } };
  });
}
