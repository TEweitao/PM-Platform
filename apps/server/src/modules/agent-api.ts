/**
 * @module server/modules/agent-api
 * @description 开放 Agent API 生态、多租户 API Key 生命周期管理、调用监控看板与作业单元“一图一档”电子交付档案导出。
 */

import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ALL_MODULE_KEYS,
  calcRatePercent,
  isUnitCompleted,
  toSafeNumber,
  type ApiKeyRecord,
  type ApiStatsSummary,
  type ModuleKey,
  type ProjectAccessContext,
  type ProjectSettings,
  type UnitElectronicDossier,
} from '@pmp/shared';
import { nowTimestamp, todayDate } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { checkUserRateLimit } from '../core/ai-guard.js';
import { dispatchExternalNotify, summarizeProjectAlerts } from '../core/notify.js';
import { computeSectionPrepayMap } from './settlement.js';
import { syncMilestonesInternal } from './milestones.js';
import {
  analyzeUnitsByBoq,
  buildCsvWithBom,
  listBoqCatalog,
  type UnitBoqAnalysisQuery,
} from './unit-analytics.js';

/** 只读 API Key 允许调用的非 GET 端点精确白名单（保持其余写/删端点严格 403 熔断） */
const READONLY_POST_ALLOWLIST = new Set([
  '/api/agent/v1/analytics/units',
  '/api/agent/v1/export/units.csv',
]);

function sha256(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw) as T;
  } catch {
    // 忽略损坏 JSON
  }
  return fallback;
}

function rowToApiKey(r: Record<string, unknown>): ApiKeyRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    name: String(r.name || ''),
    keyPrefix: String(r.key_prefix || ''),
    permissionMode: r.permission_mode === 'write' ? 'write' : 'read',
    sectionScopes: safeJsonParse<string[]>(r.section_scopes_json, ['ALL']),
    rateLimitPerMin: Number(r.rate_limit_per_min || 60),
    expiresAt: String(r.expires_at || ''),
    enabled: Number(r.enabled ?? 1) === 1,
    lastUsedAt: String(r.last_used_at || ''),
    createdBy: String(r.created_by || ''),
    createdAt: String(r.created_at || ''),
  };
}

/** 构建作业单元“一图一档”电子交付档案（供登录态与开放 Agent API 复用） */
export async function buildUnitDossier(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  unitIdOrCode: string,
): Promise<UnitElectronicDossier> {
  const unit = await ctx.db.queryOne<Record<string, unknown>>(
    'SELECT * FROM work_units WHERE project_id = ? AND (id = ? OR code = ?) LIMIT 1',
    [projectId, unitIdOrCode, unitIdOrCode],
  );
  if (!unit) {
    throw Object.assign(new Error('目标作业单元不存在'), { statusCode: 404, code: 'NOT_FOUND' });
  }
  const sectionId = unit.section_id ? String(unit.section_id) : null;
  if (!ctx.rbac.isSectionAllowed(access, sectionId)) {
    throw Object.assign(new Error('无权访问非授权标段作业单元档案'), { statusCode: 403, code: 'FORBIDDEN_SCOPE' });
  }

  const [proj, section, progressHistory, boqQuantities, attachments, issues] = await Promise.all([
    ctx.db.queryOne<{ id: string; code: string; name: string }>('SELECT id, code, name FROM projects WHERE id = ?', [projectId]),
    sectionId
      ? ctx.db.queryOne<Record<string, unknown>>('SELECT id, code, name, contractor, pm_name FROM sections WHERE id = ?', [sectionId])
      : Promise.resolve(null),
    ctx.db.query<Record<string, unknown>>(
      'SELECT from_stage, to_stage, is_reset, team_name, remark, operator_id, created_at FROM unit_progress_logs WHERE project_id = ? AND work_unit_id = ? ORDER BY created_at DESC',
      [projectId, String(unit.id)],
    ),
    ctx.db.query<Record<string, unknown>>(
      `SELECT q.quantity, q.unit_price, q.amount, b.code AS boq_code, b.name AS boq_name, b.spec, b.unit, b.category
       FROM unit_boq_quantities q
       INNER JOIN boq_items b ON b.id = q.boq_item_id
       WHERE q.project_id = ? AND q.work_unit_id = ?`,
      [projectId, String(unit.id)],
    ),
    ctx.db.query<Record<string, unknown>>(
      `SELECT id, biz_type, stage_tag, file_name, mime_type, file_size, created_at
       FROM attachments WHERE project_id = ? AND biz_id = ? ORDER BY created_at DESC`,
      [projectId, String(unit.id)],
    ),
    ctx.db.query<Record<string, unknown>>(
      `SELECT id, category, severity, title, status, resolution, owner_party, created_at, closed_at
       FROM unit_issues WHERE project_id = ? AND (work_unit_id = ? OR work_unit_code = ?) ORDER BY created_at DESC`,
      [projectId, String(unit.id), String(unit.code)],
    ),
  ]);

  const drawings = attachments.filter((a) => a.biz_type === 'drawing');
  const media = attachments.filter((a) => a.biz_type === 'media');
  const hasOpenCritical = issues.some(
    (i) => i.status !== '已闭环' && (i.severity === '高' || i.severity === '紧急'),
  );
  const isSettled = Number(unit.is_settled || 0) === 1;
  const compliance = {
    hasDrawing: drawings.length > 0,
    hasMedia: media.length > 0,
    noOpenCriticalIssue: !hasOpenCritical,
    isSettled,
    readyForHandover: drawings.length > 0 && media.length > 0 && !hasOpenCritical,
  };

  return {
    generatedAt: nowTimestamp(),
    project: { id: proj?.id || projectId, code: proj?.code || '', name: proj?.name || '' },
    unit: {
      id: unit.id,
      code: unit.code,
      name: unit.name,
      region: unit.region,
      drawingNo: unit.drawing_no,
      currentStage: unit.current_stage,
      stageDates: safeJsonParse(unit.stage_dates_json, {}),
      estimatedAmount: unit.estimated_amount,
      isSettled,
      extraFields: safeJsonParse(unit.extra_fields_json, {}),
    },
    section: section || null,
    progressHistory,
    boqQuantities,
    drawings,
    media,
    issues,
    compliance,
  };
}

interface AgentAuthContext {
  apiKey: ApiKeyRecord;
  access: ProjectAccessContext;
  startMs: number;
  traceId: string;
}

/** 校验开放 Agent API Key、只读熔断与速率限制 */
async function authenticateAgentKey(
  ctx: AppContext,
  req: FastifyRequest,
  reply: FastifyReply,
  requireWrite = false,
): Promise<AgentAuthContext | null> {
  const startMs = Date.now();
  const traceId = crypto.randomBytes(8).toString('hex');
  const headerKey = String(req.headers['x-api-key'] || req.headers['x-agent-secret'] || '').trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerKey = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const plainKey = headerKey || bearerKey;

  if (!plainKey) {
    reply.code(401).send({ ok: false, code: 'MISSING_API_KEY', msg: '缺少 X-API-Key 或 Bearer 密钥', traceId });
    return null;
  }

  const keyHash = sha256(plainKey);
  const row = await ctx.db.queryOne<Record<string, unknown>>(
    'SELECT * FROM api_keys WHERE key_hash = ?',
    [keyHash],
  );
  if (!row) {
    reply.code(401).send({ ok: false, code: 'INVALID_API_KEY', msg: 'API Key 无效', traceId });
    return null;
  }

  const apiKey = rowToApiKey(row);
  if (!apiKey.enabled) {
    reply.code(403).send({ ok: false, code: 'API_KEY_DISABLED', msg: '该 API Key 已被停用', traceId });
    return null;
  }
  if (apiKey.expiresAt && apiKey.expiresAt < todayDate()) {
    reply.code(403).send({ ok: false, code: 'API_KEY_EXPIRED', msg: '该 API Key 已过期', traceId });
    return null;
  }
  const cleanPath = req.url.split('?')[0];
  const isReadonlyPostAllowed = req.method === 'POST' && READONLY_POST_ALLOWLIST.has(cleanPath);
  if (
    apiKey.permissionMode !== 'write' &&
    (requireWrite || (req.method !== 'GET' && req.method !== 'HEAD' && !isReadonlyPostAllowed))
  ) {
    reply.code(403).send({ ok: false, code: 'FORBIDDEN_METHOD', msg: '只读密钥严禁调用写入接口', traceId });
    return null;
  }

  const rate = checkUserRateLimit(apiKey.id, 'agent_api', Math.max(1, apiKey.rateLimitPerMin || 60));
  if (!rate.allowed) {
    reply.code(429).send({ ok: false, code: 'RATE_LIMITED', msg: `调用超出频率限制，请 ${rate.retryAfterSec} 秒后重试`, traceId });
    return null;
  }

  const perms = {} as Record<ModuleKey, { read: boolean; write: boolean }>;
  for (const k of ALL_MODULE_KEYS) {
    perms[k] = {
      read: k !== 'admin' || apiKey.sectionScopes.includes('ALL'),
      write: apiKey.permissionMode === 'write' && k !== 'admin',
    };
  }
  const access: ProjectAccessContext = {
    projectId: apiKey.projectId,
    roleCode: apiKey.permissionMode === 'write' ? 'owner_staff' : 'contractor_doc',
    sectionScopes: apiKey.sectionScopes,
    permissions: perms,
  };

  return { apiKey, access, startMs, traceId };
}

/** 写入开放 API 访问监控流水 */
async function logAgentAccess(
  ctx: AppContext,
  a: AgentAuthContext,
  req: FastifyRequest,
  moduleName: string,
  statusCode: number,
): Promise<void> {
  const now = nowTimestamp();
  try {
    await Promise.all([
      ctx.db.run(
        `INSERT INTO api_access_logs (id, project_id, api_key_id, agent_label, method, path, module, status_code, duration_ms, trace_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          a.apiKey.projectId,
          a.apiKey.id,
          a.apiKey.name,
          req.method,
          req.url.split('?')[0],
          moduleName,
          statusCode,
          Date.now() - a.startMs,
          a.traceId,
          now,
        ],
      ),
      ctx.db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [now, a.apiKey.id]),
    ]);
  } catch {
    // 日志异常不阻断主响应
  }
}

export function registerAgentApiRoutes(app: FastifyInstance, ctx: AppContext): void {
  /* ---------------- 项目后台：多租户 API Key 与调用监控管理 ---------------- */

  app.get('/api/v1/projects/:projectId/api-keys', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM api_keys WHERE project_id = ? ORDER BY created_at DESC',
      [projectId],
    );
    return { ok: true, data: rows.map(rowToApiKey) };
  });

  app.post('/api/v1/projects/:projectId/api-keys', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    const b = (req.body || {}) as Record<string, unknown>;
    const name = String(b.name || '').trim();
    if (!name) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '密钥名称不能为空' });

    const plainKey = `pmp_live_${crypto.randomBytes(16).toString('hex')}`;
    const keyPrefix = `${plainKey.slice(0, 14)}...${plainKey.slice(-4)}`;
    const keyHash = sha256(plainKey);
    const id = crypto.randomUUID();
    const now = nowTimestamp();
    const sectionScopes = Array.isArray(b.sectionScopes) && b.sectionScopes.length
      ? b.sectionScopes.map(String)
      : ['ALL'];
    const permissionMode = b.permissionMode === 'write' ? 'write' : 'read';
    const rateLimitPerMin = Math.min(600, Math.max(5, Number(b.rateLimitPerMin) || 60));

    await ctx.db.run(
      `INSERT INTO api_keys (id, project_id, name, key_prefix, key_hash, permission_mode, section_scopes_json, rate_limit_per_min, expires_at, enabled, last_used_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '', ?, ?)`,
      [id, projectId, name, keyPrefix, keyHash, permissionMode, JSON.stringify(sectionScopes), rateLimitPerMin, String(b.expiresAt || ''), auth.user.id, now],
    );
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'API_KEY_CREATE',
      resourceType: 'api_key',
      resourceId: id,
      summary: `颁发 API Key「${name}」（${permissionMode} / 范围 ${sectionScopes.join(',')}）`,
    });
    const saved = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM api_keys WHERE id = ?', [id]);
    return { ok: true, data: { ...rowToApiKey(saved!), plainKey } };
  });

  app.patch('/api/v1/projects/:projectId/api-keys/:keyId', async (req, reply) => {
    const { projectId, keyId } = req.params as { projectId: string; keyId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    const row = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM api_keys WHERE id = ? AND project_id = ?', [keyId, projectId]);
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: 'API Key 不存在' });
    const b = (req.body || {}) as Record<string, unknown>;
    await ctx.db.run(
      'UPDATE api_keys SET name = ?, enabled = ?, rate_limit_per_min = ?, expires_at = ?, section_scopes_json = ? WHERE id = ? AND project_id = ?',
      [
        b.name !== undefined ? String(b.name) : String(row.name),
        b.enabled !== undefined ? (b.enabled ? 1 : 0) : Number(row.enabled ?? 1),
        b.rateLimitPerMin !== undefined ? Number(b.rateLimitPerMin) : Number(row.rate_limit_per_min || 60),
        b.expiresAt !== undefined ? String(b.expiresAt) : String(row.expires_at || ''),
        b.sectionScopes !== undefined ? JSON.stringify(b.sectionScopes) : String(row.section_scopes_json),
        keyId,
        projectId,
      ],
    );
    const updated = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM api_keys WHERE id = ?', [keyId]);
    return { ok: true, data: rowToApiKey(updated!) };
  });

  app.delete('/api/v1/projects/:projectId/api-keys/:keyId', async (req, reply) => {
    const { projectId, keyId } = req.params as { projectId: string; keyId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    await ctx.db.run('DELETE FROM api_keys WHERE id = ? AND project_id = ?', [keyId, projectId]);
    return { ok: true, data: { deleted: true } };
  });

  app.get('/api/v1/projects/:projectId/api-stats', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;
    const [logs, keys] = await Promise.all([
      ctx.db.query<Record<string, unknown>>(
        'SELECT * FROM api_access_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 200',
        [projectId],
      ),
      ctx.db.query<{ enabled: number }>('SELECT enabled FROM api_keys WHERE project_id = ?', [projectId]),
    ]);
    const today = todayDate();
    const todayCalls = logs.filter((l) => String(l.created_at || '').slice(0, 10) === today).length;
    const okCount = logs.filter((l) => Number(l.status_code || 0) < 400).length;
    const avgDurationMs = logs.length
      ? Math.round(logs.reduce((s, l) => s + Number(l.duration_ms || 0), 0) / logs.length)
      : 0;

    const dailyMap = new Map<string, number>();
    for (let i = 6; i >= 0; i -= 1) {
      const d = new Date(Date.now() + 8 * 3600 * 1000 - i * 86400 * 1000).toISOString().slice(0, 10);
      dailyMap.set(d, 0);
    }
    const modMap = new Map<string, number>();
    for (const l of logs) {
      const day = String(l.created_at || '').slice(0, 10);
      if (dailyMap.has(day)) dailyMap.set(day, (dailyMap.get(day) || 0) + 1);
      const m = String(l.module || 'other');
      modMap.set(m, (modMap.get(m) || 0) + 1);
    }

    const summary: ApiStatsSummary = {
      todayCalls,
      total7dCalls: Array.from(dailyMap.values()).reduce((s, v) => s + v, 0),
      successRate: logs.length ? Math.round((okCount / logs.length) * 100) : 100,
      avgDurationMs,
      activeKeys: keys.filter((k) => Number(k.enabled) === 1).length,
      dailyTrend: Array.from(dailyMap.entries()).map(([date, count]) => ({ date, count })),
      moduleShare: Array.from(modMap.entries()).map(([module, count]) => ({ module, count })),
      logs: logs.map((l) => ({
        id: String(l.id),
        apiKeyId: String(l.api_key_id || ''),
        agentLabel: String(l.agent_label || ''),
        method: String(l.method || 'GET'),
        path: String(l.path || ''),
        module: String(l.module || ''),
        statusCode: Number(l.status_code || 200),
        durationMs: Number(l.duration_ms || 0),
        traceId: String(l.trace_id || ''),
        createdAt: String(l.created_at || ''),
      })),
    };
    return { ok: true, data: summary };
  });

  /* ---------------- 登录态：导出单元“一图一档”电子交付档案 ---------------- */

  app.get('/api/v1/projects/:projectId/work-units/:unitId/dossier', async (req, reply) => {
    const { projectId, unitId } = req.params as { projectId: string; unitId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;
    try {
      const dossier = await buildUnitDossier(ctx, projectId, auth.access, unitId);
      return { ok: true, data: dossier };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.code(e.statusCode || 500).send({ ok: false, code: e.code || 'INTERNAL_ERROR', msg: e.message });
    }
  });

  /* ---------------- 开放外部 Agent API (/api/agent/v1/*) ---------------- */

  app.get('/api/agent/v1/overview', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const pid = a.apiKey.projectId;
    const [proj, units, alerts] = await Promise.all([
      ctx.db.queryOne<{ id: string; code: string; name: string; settings_json: string }>(
        'SELECT id, code, name, settings_json FROM projects WHERE id = ?',
        [pid],
      ),
      ctx.db.query<{ section_id: string | null; current_stage: string; estimated_amount: number }>(
        'SELECT section_id, current_stage, estimated_amount FROM work_units WHERE project_id = ?',
        [pid],
      ),
      summarizeProjectAlerts(ctx.db, pid, a.access.sectionScopes),
    ]);
    const settings = safeJsonParse<Partial<ProjectSettings>>(proj?.settings_json, {});
    const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
    const visibleUnits = units.filter((u) => ctx.rbac.isSectionAllowed(a.access, u.section_id));
    const completedCount = visibleUnits.filter((u) => isUnitCompleted(u.current_stage, completedStages)).length;
    await logAgentAccess(ctx, a, req, 'overview', 200);
    return {
      ok: true,
      traceId: a.traceId,
      data: {
        project: { id: proj?.id, code: proj?.code, name: proj?.name },
        unitTotal: visibleUnits.length,
        completedUnitCount: completedCount,
        completionRate: calcRatePercent(completedCount, visibleUnits.length),
        alertsSummary: { total: alerts.total, overdue: alerts.overdue, urgent: alerts.urgent },
      },
    };
  });

  app.get('/api/agent/v1/units', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = req.query as { limit?: string; cursor?: string; stage?: string; sectionCode?: string; updatedSince?: string };
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT u.id, u.code, u.name, u.section_id, u.region, u.current_stage, u.estimated_amount, u.is_settled, u.updated_at, u.extra_fields_json, s.code AS section_code
       FROM work_units u LEFT JOIN sections s ON s.id = u.section_id
       WHERE u.project_id = ?
       ORDER BY u.updated_at ASC, u.id ASC`,
      [a.apiKey.projectId],
    );
    let filtered = rows
      .filter((r) => ctx.rbac.isSectionAllowed(a.access, r.section_id ? String(r.section_id) : null))
      .filter((r) => !q.stage || String(r.current_stage) === q.stage)
      .filter((r) => !q.sectionCode || String(r.section_code || '') === q.sectionCode)
      .filter((r) => !q.updatedSince || String(r.updated_at || '') >= q.updatedSince);
    if (q.cursor) {
      const idx = filtered.findIndex((r) => String(r.id) === q.cursor);
      if (idx >= 0) filtered = filtered.slice(idx + 1);
    }
    const items = filtered.slice(0, limit).map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      sectionCode: r.section_code || '',
      region: r.region || '',
      currentStage: r.current_stage,
      estimatedAmount: toSafeNumber(r.estimated_amount),
      isSettled: Number(r.is_settled || 0) === 1,
      updatedAt: r.updated_at,
      extraFields: safeJsonParse(r.extra_fields_json, {}),
    }));
    const nextCursor = filtered.length > limit ? String(items[items.length - 1]?.id || '') : '';
    await logAgentAccess(ctx, a, req, 'units', 200);
    return { ok: true, traceId: a.traceId, data: { items, nextCursor, hasMore: Boolean(nextCursor) } };
  });

  app.post('/api/agent/v1/units/progress', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const b = (req.body || {}) as { unitCode?: string; unitId?: string; targetStage?: string; stageDate?: string; remark?: string };
    const key = String(b.unitId || b.unitCode || '').trim();
    const targetStage = String(b.targetStage || '').trim();
    if (!key || !targetStage) {
      await logAgentAccess(ctx, a, req, 'progress', 400);
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: 'unitCode/unitId 与 targetStage 不能为空' });
    }
    const unit = await ctx.db.queryOne<{ id: string; code: string; section_id: string | null; current_stage: string; stage_dates_json: string }>(
      'SELECT id, code, section_id, current_stage, stage_dates_json FROM work_units WHERE project_id = ? AND (id = ? OR code = ?) LIMIT 1',
      [a.apiKey.projectId, key, key],
    );
    if (!unit) {
      await logAgentAccess(ctx, a, req, 'progress', 404);
      return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '作业单元不存在' });
    }
    if (!ctx.rbac.isSectionAllowed(a.access, unit.section_id)) {
      await logAgentAccess(ctx, a, req, 'progress', 403);
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权推进非授权标段单元' });
    }
    const now = nowTimestamp();
    const dates = safeJsonParse<Record<string, string>>(unit.stage_dates_json, {});
    dates[targetStage] = b.stageDate || todayDate();
    await ctx.db.run('UPDATE work_units SET current_stage = ?, stage_dates_json = ?, updated_at = ? WHERE id = ?', [
      targetStage,
      JSON.stringify(dates),
      now,
      unit.id,
    ]);
    await ctx.db.run(
      `INSERT INTO unit_progress_logs (id, project_id, work_unit_id, from_stage, to_stage, is_reset, team_name, remark, operator_id, created_at)
       VALUES (?, ?, ?, ?, ?, 0, 'Agent API', ?, ?, ?)`,
      [crypto.randomUUID(), a.apiKey.projectId, unit.id, unit.current_stage, targetStage, b.remark || '', `api:${a.apiKey.id}`, now],
    );
    if (unit.section_id) await syncMilestonesInternal(ctx, a.apiKey.projectId, [unit.section_id]);
    await logAgentAccess(ctx, a, req, 'progress', 200);
    return { ok: true, traceId: a.traceId, data: { code: unit.code, fromStage: unit.current_stage, toStage: targetStage } };
  });

  app.get('/api/agent/v1/boq', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { keyword?: string; category?: string; limit?: string; offset?: string };
    const hasFilter = Boolean(q.keyword || q.category || q.limit || q.offset);
    if (hasFilter) {
      const catalog = await listBoqCatalog(ctx, a.apiKey.projectId, {
        keyword: q.keyword,
        category: q.category,
        limit: q.limit ? Number(q.limit) : undefined,
        offset: q.offset ? Number(q.offset) : undefined,
      });
      await logAgentAccess(ctx, a, req, 'boq', 200);
      return { ok: true, traceId: a.traceId, data: catalog };
    }
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT code, category, name, spec, unit, unit_price, extra_fields_json FROM boq_items WHERE project_id = ? ORDER BY sort_no ASC, code ASC',
      [a.apiKey.projectId],
    );
    await logAgentAccess(ctx, a, req, 'boq', 200);
    return { ok: true, traceId: a.traceId, data: rows };
  });

  app.post('/api/agent/v1/analytics/units', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      a.apiKey.projectId,
    ]);
    const settings = safeJsonParse<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
    const body = (req.body || {}) as UnitBoqAnalysisQuery;
    const result = await analyzeUnitsByBoq(ctx, a.apiKey.projectId, a.access, settings, {
      ...body,
      limit: Math.min(Math.max(Number(body.limit) || 100, 1), 1000),
    });
    await logAgentAccess(ctx, a, req, 'analytics', 200);
    return { ok: true, traceId: a.traceId, data: result };
  });

  app.post('/api/agent/v1/export/units.csv', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      a.apiKey.projectId,
    ]);
    const settings = safeJsonParse<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
    const q = (req.query || {}) as { format?: string };
    const body = (req.body || {}) as UnitBoqAnalysisQuery & { fileName?: string };
    const maxRows = Math.min(Math.max(Number(body.limit) || 2000, 1), 5000);
    const result = await analyzeUnitsByBoq(ctx, a.apiKey.projectId, a.access, settings, {
      ...body,
      includeRows: true,
      limit: maxRows,
      offset: 0,
    });
    const csv = buildCsvWithBom(result.rowColumns, result.rows);
    const rawName = String(body.fileName || `units_export_${todayDate()}.csv`).replace(/[\\/:*?"<>|]/g, '_');
    const fileName = rawName.toLowerCase().endsWith('.csv') ? rawName : `${rawName}.csv`;
    await logAgentAccess(ctx, a, req, 'export_csv', 200);
    if (q.format === 'json') {
      return {
        ok: true,
        traceId: a.traceId,
        data: { fileName, rowCount: result.rows.length, columns: result.rowColumns.map((c) => c.label), csv },
      };
    }
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    return reply.send(csv);
  });

  app.get('/api/agent/v1/docs', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { format?: string };
    const [proj, sections] = await Promise.all([
      ctx.db.queryOne<{ id: string; code: string; name: string; settings_json: string }>(
        'SELECT id, code, name, settings_json FROM projects WHERE id = ?',
        [a.apiKey.projectId],
      ),
      ctx.db.query<{ id: string; code: string; name: string; section_type: string }>(
        'SELECT id, code, name, section_type FROM sections WHERE project_id = ? ORDER BY code ASC',
        [a.apiKey.projectId],
      ),
    ]);
    const settings = safeJsonParse<Partial<ProjectSettings>>(proj?.settings_json, {});
    const unitLabel = settings.unitLabel || '作业单元';
    const stages = settings.stageConfig?.stages || ['未开工', '主体施工', '已完工', '已验收'];
    const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
    const visibleSections = sections
      .filter((s) => ctx.rbac.isSectionAllowed(a.access, String(s.id)))
      .map((s) => ({ code: s.code, name: s.name, sectionType: s.section_type }));
    const isWrite = a.apiKey.permissionMode === 'write';
    const isAll = a.apiKey.sectionScopes.includes('ALL');

    const endpoints: Array<{ method: string; path: string; access: 'read' | 'write'; desc: string; note?: string }> = [
      { method: 'GET', path: '/api/agent/v1/docs', access: 'read', desc: '获取当前密钥自描述接口规范（支持 ?format=markdown|json）' },
      { method: 'GET', path: '/api/agent/v1/overview', access: 'read', desc: '项目总览、完工率与预警汇总' },
      { method: 'GET', path: '/api/agent/v1/units', access: 'read', desc: `游标分页查询${unitLabel}列表（limit/cursor/stage/sectionCode/updatedSince）` },
      { method: 'GET', path: '/api/agent/v1/boq', access: 'read', desc: '查询工程量清单字典（可选 keyword/category/limit/offset）' },
      { method: 'POST', path: '/api/agent/v1/analytics/units', access: 'read', desc: `跨表联合统计${unitLabel}×清单（includeAny/includeAll/exclude/only/onlyMode/groupBy/共现诊断）`, note: '只读 POST 白名单' },
      { method: 'POST', path: '/api/agent/v1/export/units.csv', access: 'read', desc: '按分析条件导出带 UTF-8 BOM 的 CSV（加 ?format=json 返回 JSON 包装）', note: '只读 POST 白名单' },
      { method: 'GET', path: '/api/agent/v1/ledgers/:resourceType', access: 'read', desc: '查询业务台账记录（contracts/changes/bonds/permits/meetings/actions/supervision 等）' },
      { method: 'GET', path: '/api/agent/v1/milestones', access: 'read', desc: '查询里程碑节点达成情况' },
      { method: 'GET', path: '/api/agent/v1/settlement/summary', access: 'read', desc: '查询各标段预付款抵扣与结算汇总' },
      { method: 'GET', path: '/api/agent/v1/export/unit-dossier/:code', access: 'read', desc: `导出指定${unitLabel}“一图一档”电子交付档案` },
    ];
    if (isAll) {
      endpoints.push({ method: 'GET', path: '/api/agent/v1/health/audit', access: 'read', desc: '跨表数据健康体检（仅全标段密钥）' });
    }
    if (isWrite) {
      endpoints.push(
        { method: 'POST', path: '/api/agent/v1/units/progress', access: 'write', desc: `推进${unitLabel}施工阶段` },
        { method: 'POST', path: '/api/agent/v1/ledgers/:resourceType', access: 'write', desc: '新增业务台账记录' },
      );
      if (isAll) {
        endpoints.push({ method: 'POST', path: '/api/agent/v1/notifications/broadcast', access: 'write', desc: '发送外部通知广播（仅全标段读写密钥）' });
      }
    }

    const host = String(req.headers.host || 'localhost:3000');
    const proto = String(req.headers['x-forwarded-proto'] || 'http');
    const baseUrl = `${proto}://${host}`;
    const markdown = [
      `# ${proj?.name || '工程项目'} Agent API 接入规范`,
      '',
      `- **Base URL**: \`${baseUrl}\``,
      `- **认证方式**: 请求头携带 \`X-API-Key: <API_KEY>\` 或 \`Authorization: Bearer <API_KEY>\``,
      `- **当前密钥**: \`${a.apiKey.name}\`（模式：\`${a.apiKey.permissionMode}\`，限流：\`${a.apiKey.rateLimitPerMin} 次/分钟\`，有效期：\`${a.apiKey.expiresAt || '永久'}\`）`,
      `- **授权标段**: ${visibleSections.map((s) => `\`${s.code}\` ${s.name}`).join('、') || (isAll ? '全标段' : '无')}`,
      `- **${unitLabel}阶段枚举**: ${stages.map((s) => `\`${s}\``).join('、')}（完工口径：${completedStages.map((s) => `\`${s}\``).join('、')}）`,
      '',
      '## 可用接口清单（按当前密钥权限动态裁剪）',
      '',
      '| 方法 | 路径 | 权限 | 说明 |',
      '| :--- | :--- | :---: | :--- |',
      ...endpoints.map((ep) => `| \`${ep.method}\` | \`${ep.path}\` | ${ep.access}${ep.note ? ` (${ep.note})` : ''} | ${ep.desc} |`),
      '',
      ...(isWrite
        ? []
        : ['> 注意：当前为 **只读密钥**，仅允许调用 GET 及白名单内的只读分析/导出 POST 接口；其余写入或删除接口一律返回 `403 FORBIDDEN_METHOD`。', '']),
      '## 复杂跨表集合分析示例',
      '',
      '```bash',
      `curl -X POST "${baseUrl}/api/agent/v1/analytics/units" \\`,
      '  -H "X-API-Key: <API_KEY>" \\',
      '  -H "Content-Type: application/json" \\',
      '  -d \'{"completedOnly":true,"only":["清单项A","清单项B"],"onlyMode":"ignore_auxiliary","groupBy":["sectionCode"]}\'',
      '```',
      '',
      '## 自定义扩展字段字典',
      '',
      ...(Array.isArray(settings.unitFields) && settings.unitFields.length
        ? settings.unitFields.map((f) => `- \`extra:${f.key}\` — ${f.label}`)
        : ['- 当前无自定义扩展字段']),
    ].join('\n');

    await logAgentAccess(ctx, a, req, 'docs', 200);
    const wantsMd = q.format === 'markdown' || String(req.headers.accept || '').includes('text/markdown');
    if (wantsMd) {
      reply.header('content-type', 'text/markdown; charset=utf-8');
      return reply.send(markdown);
    }
    return {
      ok: true,
      traceId: a.traceId,
      data: {
        baseUrl,
        project: { id: proj?.id, code: proj?.code, name: proj?.name, unitLabel },
        keyProfile: {
          name: a.apiKey.name,
          permissionMode: a.apiKey.permissionMode,
          sectionScopes: a.apiKey.sectionScopes,
          rateLimitPerMin: a.apiKey.rateLimitPerMin,
          expiresAt: a.apiKey.expiresAt || null,
        },
        stages,
        completedStages,
        visibleSections,
        unitFields: (settings.unitFields || []).map((f) => ({ key: f.key, label: f.label, type: f.type })),
        boqFields: (settings.boqFields || []).map((f) => ({ key: f.key, label: f.label, type: f.type })),
        readonlyPostAllowlist: Array.from(READONLY_POST_ALLOWLIST),
        endpoints,
        markdown,
      },
    };
  });

  app.get('/api/agent/v1/ledgers/:resourceType', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { resourceType } = req.params as { resourceType: string };
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT id, section_id, title, record_no, status, record_date, due_date, amount, work_unit_code, payload_json FROM ledger_records WHERE project_id = ? AND resource_type = ? ORDER BY created_at DESC LIMIT 200',
      [a.apiKey.projectId, resourceType],
    );
    const visible = rows.filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(a.access, String(r.section_id)));
    await logAgentAccess(ctx, a, req, 'ledger', 200);
    return { ok: true, traceId: a.traceId, data: visible };
  });

  app.post('/api/agent/v1/ledgers/:resourceType', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const { resourceType } = req.params as { resourceType: string };
    const b = (req.body || {}) as Record<string, unknown>;
    const title = String(b.title || '').trim();
    if (!title) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: 'title 不能为空' });
    const sectionId = b.sectionId ? String(b.sectionId) : null;
    if (sectionId && !ctx.rbac.isSectionAllowed(a.access, sectionId)) {
      await logAgentAccess(ctx, a, req, 'ledger', 403);
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权写入非授权标段台账' });
    }
    const id = crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO ledger_records (id, project_id, section_id, resource_type, title, record_no, status, record_date, due_date, amount, work_unit_code, payload_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, a.apiKey.projectId, sectionId, resourceType, title, String(b.recordNo || ''), String(b.status || '有效'), String(b.recordDate || todayDate()), String(b.dueDate || ''), toSafeNumber(b.amount), String(b.workUnitCode || ''), JSON.stringify(b.payload || {}), `api:${a.apiKey.id}`, now, now],
    );
    await logAgentAccess(ctx, a, req, 'ledger', 200);
    return { ok: true, traceId: a.traceId, data: { id } };
  });

  app.get('/api/agent/v1/milestones', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT m.*, s.code AS section_code FROM milestones m LEFT JOIN sections s ON s.id = m.section_id WHERE m.project_id = ?`,
      [a.apiKey.projectId],
    );
    await logAgentAccess(ctx, a, req, 'milestones', 200);
    return { ok: true, traceId: a.traceId, data: rows.filter((r) => ctx.rbac.isSectionAllowed(a.access, String(r.section_id))) };
  });

  app.get('/api/agent/v1/settlement/summary', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [a.apiKey.projectId]);
    const settings = safeJsonParse<Partial<ProjectSettings>>(proj?.settings_json, {});
    const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };
    const prepay = await computeSectionPrepayMap(ctx, a.apiKey.projectId, rates, a.access.sectionScopes);
    await logAgentAccess(ctx, a, req, 'settlement', 200);
    return { ok: true, traceId: a.traceId, data: { prepay, rates } };
  });

  app.get('/api/agent/v1/health/audit', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    if (!a.access.sectionScopes.includes('ALL')) {
      await logAgentAccess(ctx, a, req, 'health', 403);
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '健康体检仅限全标段密钥调用' });
    }
    const alerts = await summarizeProjectAlerts(ctx.db, a.apiKey.projectId, ['ALL']);
    await logAgentAccess(ctx, a, req, 'health', 200);
    return { ok: true, traceId: a.traceId, data: { overdueAlerts: alerts.overdue, totalAlerts: alerts.total } };
  });

  app.post('/api/agent/v1/notifications/broadcast', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    if (!a.access.sectionScopes.includes('ALL')) {
      await logAgentAccess(ctx, a, req, 'notify', 403);
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '通知广播仅限全标段读写密钥' });
    }
    const b = (req.body || {}) as { title?: string; content?: string };
    const results = await dispatchExternalNotify(
      ctx.configCenter,
      String(b.title || '外部 Agent 通知'),
      String(b.content || ''),
      { projectId: a.apiKey.projectId, apiKeyId: a.apiKey.id },
    );
    await logAgentAccess(ctx, a, req, 'notify', 200);
    return { ok: true, traceId: a.traceId, data: { results } };
  });

  app.get('/api/agent/v1/export/unit-dossier/:code', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { code } = req.params as { code: string };
    try {
      const dossier = await buildUnitDossier(ctx, a.apiKey.projectId, a.access, code);
      await logAgentAccess(ctx, a, req, 'export_dossier', 200);
      return { ok: true, traceId: a.traceId, data: dossier };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'export_dossier', e.statusCode || 500);
      return reply.code(e.statusCode || 500).send({ ok: false, code: e.code || 'INTERNAL_ERROR', msg: e.message });
    }
  });
}
