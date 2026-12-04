/**
 * @module server/core/auth
 * @description 统一认证中心：默认本地账号密码 + JWT；按配置中心动态开关支持飞书 OAuth 与通用 OIDC 登录并自动绑定/入册。
 */

import crypto from 'node:crypto';
import type { AuthUserContext } from '@pmp/shared';
import type { DbClient } from '../db/client.js';
import { nowTimestamp } from '../db/client.js';
import type { ConfigCenterService } from './config-center.js';
import { hashPassword, signJwt, verifyJwt, verifyPassword } from './crypto.js';

export interface LoginResult {
  token: string;
  user: AuthUserContext;
}

export class AuthService {
  constructor(
    private readonly db: DbClient,
    private readonly configCenter: ConfigCenterService,
    private readonly dataDir?: string,
  ) {}

  /** 检查系统是否已完成初始化（存在至少 1 个用户） */
  async isInitialized(): Promise<boolean> {
    const row = await this.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
    return Number(row?.cnt ?? 0) > 0;
  }

  /** 本地账号密码登录 */
  async loginLocal(username: string, password: string): Promise<LoginResult | null> {
    const user = await this.db.queryOne<{
      id: string;
      username: string;
      password_hash: string;
      display_name: string;
      unit_name: string;
      is_super_admin: number;
      status: string;
    }>(
      'SELECT id, username, password_hash, display_name, unit_name, is_super_admin, status FROM users WHERE username = ?',
      [username.trim()],
    );
    if (!user || user.status !== 'active') return null;
    if (!verifyPassword(password, user.password_hash)) return null;

    const ctx: AuthUserContext = {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      unitName: user.unit_name || '',
      isSuperAdmin: Boolean(user.is_super_admin),
    };
    const token = signJwt(
      {
        sub: ctx.id,
        username: ctx.username,
        displayName: ctx.displayName,
        isSuperAdmin: ctx.isSuperAdmin,
      },
      7 * 24 * 3600,
      this.dataDir,
    );
    return { token, user: ctx };
  }

  /** 构造第三方登录跳转地址（feishu | oidc） */
  async getExternalAuthorizeUrl(provider: 'feishu' | 'oidc', origin: string): Promise<string> {
    const authCfg = await this.configCenter.getConfig('auth');
    const state = crypto.randomBytes(12).toString('hex');
    if (provider === 'feishu') {
      if (!authCfg.feishu.enabled || !authCfg.feishu.appId) {
        throw new Error('飞书登录尚未在系统配置中心启用');
      }
      const redirect = authCfg.feishu.redirectUri || `${origin}/login?provider=feishu`;
      const params = new URLSearchParams({
        app_id: authCfg.feishu.appId,
        redirect_uri: redirect,
        state,
      });
      return `https://accounts.feishu.cn/open-apis/authen/v1/authorize?${params.toString()}`;
    }

    if (!authCfg.oidc.enabled || !authCfg.oidc.issuerUrl || !authCfg.oidc.clientId) {
      throw new Error('OIDC 单点登录尚未在系统配置中心启用');
    }
    const redirect = authCfg.oidc.redirectUri || `${origin}/login?provider=oidc`;
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: authCfg.oidc.clientId,
      redirect_uri: redirect,
      scope: authCfg.oidc.scopes || 'openid profile email',
      state,
    });
    return `${authCfg.oidc.issuerUrl.replace(/\/$/, '')}/authorize?${params.toString()}`;
  }

  /** 第三方授权码回调换取本地平台 JWT */
  async loginExternalCallback(
    provider: 'feishu' | 'oidc',
    code: string,
    redirectUri: string,
  ): Promise<LoginResult> {
    const authCfg = await this.configCenter.getConfig('auth');
    let externalId = '';
    let displayName = '';
    let email = '';

    if (provider === 'feishu') {
      if (!authCfg.feishu.enabled) throw new Error('飞书登录未启用');
      const tokRes = await fetch('https://open.feishu.cn/open-apis/authen/v2/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: authCfg.feishu.appId,
          client_secret: authCfg.feishu.appSecret,
          code,
          redirect_uri: authCfg.feishu.redirectUri || redirectUri,
        }),
      });
      const tokJson = (await tokRes.json()) as { access_token?: string; msg?: string };
      if (!tokJson.access_token) throw new Error(`飞书换取令牌失败: ${tokJson.msg || ''}`);
      const infoRes = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
        headers: { authorization: `Bearer ${tokJson.access_token}` },
      });
      const infoJson = (await infoRes.json()) as { data?: { open_id?: string; name?: string; email?: string } };
      externalId = infoJson.data?.open_id || '';
      displayName = infoJson.data?.name || '飞书用户';
      email = infoJson.data?.email || '';
    } else {
      if (!authCfg.oidc.enabled) throw new Error('OIDC 登录未启用');
      const base = authCfg.oidc.issuerUrl.replace(/\/$/, '');
      const tokRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: authCfg.oidc.clientId,
          client_secret: authCfg.oidc.clientSecret,
          code,
          redirect_uri: authCfg.oidc.redirectUri || redirectUri,
        }),
      });
      const tokJson = (await tokRes.json()) as { access_token?: string };
      if (!tokJson.access_token) throw new Error('OIDC 换取令牌失败');
      const infoRes = await fetch(`${base}/userinfo`, {
        headers: { authorization: `Bearer ${tokJson.access_token}` },
      });
      const infoJson = (await infoRes.json()) as { sub?: string; name?: string; email?: string };
      externalId = infoJson.sub || '';
      displayName = infoJson.name || 'OIDC 用户';
      email = infoJson.email || '';
    }

    if (!externalId) throw new Error('未获取到外部用户唯一标识');

    // 查找已绑定账号，首次登录自动生成本地用户并绑定
    const bound = await this.db.queryOne<{ user_id: string }>(
      'SELECT user_id FROM user_identities WHERE provider = ? AND external_id = ?',
      [provider, externalId],
    );

    let userId = bound?.user_id;
    if (!userId) {
      const now = nowTimestamp();
      userId = crypto.randomUUID();
      const autoUsername = `${provider}_${externalId.slice(0, 12)}`;
      await this.db.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO users (id, username, password_hash, display_name, email, is_super_admin, status, created_at)
           VALUES (?, ?, ?, ?, ?, 0, 'active', ?)`,
          [userId, autoUsername, hashPassword(crypto.randomBytes(16).toString('hex')), displayName, email, now],
        );
        await tx.run(
          `INSERT INTO user_identities (id, user_id, provider, external_id, profile_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [crypto.randomUUID(), userId, provider, externalId, JSON.stringify({ displayName, email }), now],
        );
      });
    }

    const userRow = await this.db.queryOne<{
      id: string;
      username: string;
      display_name: string;
      unit_name: string;
      is_super_admin: number;
      status: string;
    }>('SELECT id, username, display_name, unit_name, is_super_admin, status FROM users WHERE id = ?', [userId]);

    if (!userRow || userRow.status !== 'active') throw new Error('账号已被停用');

    const ctx: AuthUserContext = {
      id: userRow.id,
      username: userRow.username,
      displayName: userRow.display_name,
      unitName: userRow.unit_name || '',
      isSuperAdmin: Boolean(userRow.is_super_admin),
    };
    const token = signJwt(
      { sub: ctx.id, username: ctx.username, displayName: ctx.displayName, isSuperAdmin: ctx.isSuperAdmin },
      7 * 24 * 3600,
      this.dataDir,
    );
    return { token, user: ctx };
  }

  /** 从 Bearer Header 或 URL Query（下载附件/导出时）解析并验证用户 */
  async authenticateToken(rawToken?: string): Promise<AuthUserContext | null> {
    if (!rawToken) return null;
    const token = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();
    const claims = verifyJwt(token, this.dataDir);
    if (!claims) return null;

    const row = await this.db.queryOne<{
      id: string;
      username: string;
      display_name: string;
      unit_name: string;
      is_super_admin: number;
      status: string;
    }>('SELECT id, username, display_name, unit_name, is_super_admin, status FROM users WHERE id = ?', [claims.sub]);

    if (!row || row.status !== 'active') return null;
    return {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      unitName: row.unit_name || '',
      isSuperAdmin: Boolean(row.is_super_admin),
    };
  }
}
