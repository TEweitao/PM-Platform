/**
 * @module server/core/context
 * @description 后端应用共享上下文、统一鉴权/项目权限守卫及审计日志工具。
 */

import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { normalizeAuditAction, type AuthUserContext, type ModuleKey, type ProjectAccessContext } from '@pmp/shared';
import type { DbClient } from '../db/client.js';
import { nowIsoTimestamp } from '../db/client.js';
import type { ConfigCenterService } from './config-center.js';
import type { AuthService } from './auth.js';
import { RbacError, RbacService } from './rbac.js';
import type { StorageService } from './storage.js';

export interface AppContext {
  db: DbClient;
  configCenter: ConfigCenterService;
  auth: AuthService;
  rbac: RbacService;
  storage: StorageService;
  dataDir?: string;
}

/** 统一提取当前请求登录用户；未认证时自动返回 401 */
export async function requireUser(
  ctx: AppContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthUserContext | null> {
  const q = req.query as Record<string, string | undefined>;
  const token = req.headers.authorization || q?.token;
  const user = await ctx.auth.authenticateToken(token);
  if (!user) {
    reply.code(401).send({ ok: false, code: 'UNAUTHORIZED', msg: '登录已失效，请重新登录' });
    return null;
  }
  return user;
}

/** 要求系统超级管理员权限 */
export async function requireSuperAdmin(
  ctx: AppContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthUserContext | null> {
  const user = await requireUser(ctx, req, reply);
  if (!user) return null;
  if (!user.isSuperAdmin) {
    reply.code(403).send({ ok: false, code: 'FORBIDDEN_ADMIN', msg: '仅系统超级管理员可执行此操作' });
    return null;
  }
  return user;
}

/** 要求项目内模块读/写权限，自动拦截跨项目与未授权模块访问 */
export async function requireProjectModule(
  ctx: AppContext,
  req: FastifyRequest,
  reply: FastifyReply,
  projectId: string,
  mod: ModuleKey,
  mode: 'read' | 'write',
): Promise<{ user: AuthUserContext; access: ProjectAccessContext } | null> {
  const user = await requireUser(ctx, req, reply);
  if (!user) return null;
  try {
    const access = await ctx.rbac.getProjectAccess(user, projectId);
    ctx.rbac.assertModuleAccess(access, mod, mode);
    return { user, access };
  } catch (err) {
    if (err instanceof RbacError) {
      reply.code(err.statusCode).send({ ok: false, code: err.code, msg: err.message });
      return null;
    }
    throw err;
  }
}

/** 写入审计日志（await 落库、ISO-8601 时间字符串、标准动作归一化；失败打印日志但不阻断主流程） */
export async function writeAuditLog(
  db: DbClient,
  entry: {
    projectId?: string;
    userId: string;
    action: string;
    resourceType: string;
    resourceId?: string;
    summary: string;
    payload?: unknown;
  },
): Promise<void> {
  try {
    const normalizedAction = normalizeAuditAction(entry.action);
    const payloadObj =
      entry.payload && typeof entry.payload === 'object' && !Array.isArray(entry.payload)
        ? { ...(entry.payload as Record<string, unknown>), rawAction: entry.action, normalizedAction }
        : { data: entry.payload ?? null, rawAction: entry.action, normalizedAction };
    await db.run(
      `INSERT INTO audit_logs (id, project_id, user_id, action, resource_type, resource_id, summary, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        entry.projectId || '',
        entry.userId,
        entry.action,
        entry.resourceType,
        entry.resourceId || '',
        entry.summary,
        JSON.stringify(payloadObj),
        nowIsoTimestamp(),
      ],
    );
  } catch (err) {
    console.error('[audit_logs] write failed:', err instanceof Error ? err.message : String(err));
  }
}
