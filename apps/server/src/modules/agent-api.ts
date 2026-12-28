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
  if (requireWrite && apiKey.permissionMode !== 'write') {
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
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT code, category, name, spec, unit, unit_price, extra_fields_json FROM boq_items WHERE project_id = ? ORDER BY sort_no ASC, code ASC',
      [a.apiKey.projectId],
    );
    await logAgentAccess(ctx, a, req, 'boq', 200);
    return { ok: true, traceId: a.traceId, data: rows };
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
