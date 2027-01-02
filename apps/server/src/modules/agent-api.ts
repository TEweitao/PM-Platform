/**
 * @module server/modules/agent-api
 * @description 开放外部 Agent API（六大正交能力域、SSOT 注册表、单轨版本探测、严校验、双源 CDC、严格码点游标、多租户 API Key 与调用观测）。
 */

import crypto from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ALL_MODULE_KEYS,
  calcRatePercent,
  cleanIssueText,
  compareCodepoint,
  computeSettlementPayment,
  isPlaceholderIssue,
  isUnitCompleted,
  normalizeAuditAction,
  round2,
  toSafeNumber,
  unwrapRecordFields,
  type ApiKeyRecord,
  type ApiStatsSummary,
  type ChangeAssessItemInput,
  type ModuleKey,
  type ProjectAccessContext,
  type ProjectSettings,
  type UnitElectronicDossier,
} from '@pmp/shared';
import { nowIsoTimestamp, nowTimestamp, parseTimestampMs, todayDate } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { checkUserRateLimit } from '../core/ai-guard.js';
import { dispatchExternalNotify, summarizeProjectAlerts } from '../core/notify.js';
import { classifyClientVersion, PLATFORM_VERSION, type VersionStatus } from '../core/version.js';
import {
  buildAgentManifest,
  computeSchemaHash,
  filterEndpointsForKey,
  LEGACY_ENDPOINT_MAP,
  READONLY_POST_ALLOWLIST,
  renderAgentDocsMarkdown,
} from './agent-docs.js';
import { computeSectionPrepayMap } from './settlement.js';
import { syncMilestonesInternal } from './milestones.js';
import {
  analyzeLedgerRecords,
  analyzeUnitsByBoq,
  buildCsvWithBom,
  listBoqCatalog,
  parseStringListStrict,
  type LedgerAnalysisQuery,
  type UnitBoqAnalysisQuery,
} from './unit-analytics.js';
import { fetchProjectWeatherForecast } from './weather.js';
import { searchUserManual } from './user-manual.js';
import { buildDailyBriefPreview } from './daily-schedule.js';
import { buildDocVariableCatalog } from './doc-engine.js';
import { executeScheduledTask, rowToTask } from './scheduler.js';
import { executeSyncConnector } from './external-sync.js';
import { computePlanningClassify, computePlanningDifficulty } from './planning.js';

/** 登记中心允许外部 Agent 访问的 11 类台账白名单 */
const ALLOWED_LEDGER_RESOURCES = new Set([
  'contracts',
  'changes',
  'bonds',
  'permits',
  'meetings',
  'actions',
  'supervision',
  'wage-accounts',
  'wage_accounts',
  'settlement',
  'milestones',
]);

/** 导出接口公共信封白名单 */
const EXPORT_ENVELOPE_KEYS = new Set([
  'target',
  'format',
  'filename',
  'title',
  'params',
  'columns',
  'rows',
  'maxRows',
  'maxCols',
  'exportFilename',
  'exportTitle',
]);

/** 第三方 Agent 高频写接口 24h 幂等缓存（有界 5000 条） */
const AGENT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const AGENT_IDEMPOTENCY_MAX_ENTRIES = 5000;
const AGENT_IDEMPOTENCY_CACHE = new Map<
  string,
  { exp: number; bodyHash: string; statusCode: number; payload: unknown }
>();

function pruneIdempotencyCache(nowMs: number): void {
  if (AGENT_IDEMPOTENCY_CACHE.size < AGENT_IDEMPOTENCY_MAX_ENTRIES) return;
  for (const [k, v] of AGENT_IDEMPOTENCY_CACHE.entries()) {
    if (v.exp <= nowMs) AGENT_IDEMPOTENCY_CACHE.delete(k);
  }
  while (AGENT_IDEMPOTENCY_CACHE.size >= AGENT_IDEMPOTENCY_MAX_ENTRIES) {
    const oldestKey = AGENT_IDEMPOTENCY_CACHE.keys().next().value;
    if (!oldestKey) break;
    AGENT_IDEMPOTENCY_CACHE.delete(oldestKey);
  }
}

async function executeWithIdempotency(
  a: AgentAuthContext,
  req: FastifyRequest,
  reply: FastifyReply,
  handler: () => Promise<unknown>,
): Promise<unknown> {
  const rawKey = String(req.headers['idempotency-key'] || '').trim();
  if (!rawKey) return handler();
  if (rawKey.length > 128) {
    return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'Idempotency-Key 长度不得超过 128 字符', a.traceId);
  }
  const cleanPath = String(req.url || '').split('?')[0];
  const cacheKey = `${a.apiKey.id}:${req.method.toUpperCase()}:${cleanPath}:${rawKey}`;
  const bodyHash = crypto.createHash('sha256').update(JSON.stringify(req.body ?? {})).digest('hex');
  const nowMs = Date.now();
  const cached = AGENT_IDEMPOTENCY_CACHE.get(cacheKey);
  if (cached && cached.exp > nowMs) {
    if (cached.bodyHash !== bodyHash) {
      return sendAgentError(
        reply,
        409,
        'IDEMPOTENCY_CONFLICT',
        '相同的 Idempotency-Key 不得复用于不同的请求体参数',
        a.traceId,
      );
    }
    reply.header('X-Idempotent-Replayed', 'true');
    return reply.code(cached.statusCode).send(cached.payload);
  }
  const result = await handler();
  if (!reply.sent && result !== undefined && reply.statusCode >= 200 && reply.statusCode < 300) {
    pruneIdempotencyCache(nowMs);
    AGENT_IDEMPOTENCY_CACHE.set(cacheKey, {
      exp: nowMs + AGENT_IDEMPOTENCY_TTL_MS,
      bodyHash,
      statusCode: reply.statusCode || 200,
      payload: result,
    });
  }
  return result;
}

/** 导出 flat 模式允许的作业单元分析键 */
const EXPORT_UNITS_FLAT_KEYS = new Set([
  'sectionCodes',
  'stages',
  'stageGroup',
  'completedOnly',
  'uncompletedOnly',
  'region',
  'keyword',
  'includeAny',
  'includeAll',
  'exclude',
  'only',
  'onlyMode',
  'auxiliaryCategories',
  'hasIssue',
  'issueKeyword',
  'withDrawings',
  'fieldFilters',
  'groupBy',
  'includeRows',
  'limit',
  'offset',
  'compact',
]);

/** 导出 flat 模式允许的台账分析键 */
const EXPORT_LEDGER_FLAT_KEYS = new Set([
  'resource',
  'sectionCodes',
  'status',
  'dateFrom',
  'dateTo',
  'keyword',
  'fieldFilters',
  'groupBy',
  'sumFields',
  'limit',
  'offset',
]);

/** 受控附件上传白名单（禁传可执行脚本） */
const ALLOWED_UPLOAD_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt', '.md',
]);

/** 受控作业白名单 */
const ALLOWED_JOB_TYPES = new Set([
  'milestones.sync',
  'qty_change.audit',
  'external_sync.run',
  'plan.batch.activate',
  'scheduled_task',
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

/** 统一失败响应助手：始终同时输出 msg 与 message */
function sendAgentError(
  reply: FastifyReply,
  status: number,
  code: string,
  msg: string,
  traceId?: string,
) {
  return reply.code(status).send({
    ok: false,
    code,
    msg,
    message: msg,
    ...(traceId ? { traceId } : {}),
  });
}

function sanitizeFilename(raw: string, ext: 'csv' | 'json'): string {
  const base = String(raw || `export_${todayDate()}.${ext}`).replace(/[\\/:*?"<>|\r\n]/g, '_').trim();
  const stripped = base.replace(/\.(csv|json)$/i, '') || `export_${todayDate()}`;
  return `${stripped}.${ext}`;
}

function formatDateOnly(raw: unknown): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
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

/**
 * 解析标段标识（兼容 sectionId / sectionCode / sectionName），
 * 若显式传入但无权访问，抛出 403 FORBIDDEN_SCOPE。
 */
async function resolveSectionScope(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  raw: string | undefined | null,
): Promise<{ id: string; code: string; name: string } | null> {
  const input = String(raw || '').trim();
  if (!input) return null;
  const sections = await ctx.db.query<{ id: string; code: string; name: string }>(
    'SELECT id, code, name FROM sections WHERE project_id = ?',
    [projectId],
  );
  const found = sections.find(
    (s) => s.id === input || s.code.toLowerCase() === input.toLowerCase() || s.name.toLowerCase() === input.toLowerCase(),
  );
  if (!found) {
    if (!access.sectionScopes.includes('ALL')) {
      throw Object.assign(new Error(`无权访问标段: ${input}`), { statusCode: 403, code: 'FORBIDDEN_SCOPE' });
    }
    throw Object.assign(new Error(`标段不存在: ${input}`), { statusCode: 404, code: 'NOT_FOUND' });
  }
  if (!ctx.rbac.isSectionAllowed(access, found.id)) {
    throw Object.assign(new Error(`无权访问非授权标段: ${found.code || found.name}`), {
      statusCode: 403,
      code: 'FORBIDDEN_SCOPE',
    });
  }
  return found;
}

/** 校验多个标段参数是否存在越权项 */
async function validateSectionCodesScope(
  ctx: AppContext,
  projectId: string,
  access: ProjectAccessContext,
  codes: string[],
): Promise<string[]> {
  if (!codes.length) return [];
  const out: string[] = [];
  for (const c of codes) {
    const sec = await resolveSectionScope(ctx, projectId, access, c);
    if (sec) out.push(sec.code);
  }
  return out;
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

  const [proj, section, progressHistory, boqQuantities, attachments, issues, activePlan] = await Promise.all([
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
      `SELECT id, category, severity, title, description, status, resolution, owner_party, created_at, closed_at
       FROM unit_issues WHERE project_id = ? AND (work_unit_id = ? OR work_unit_code = ?) ORDER BY created_at DESC`,
      [projectId, String(unit.id), String(unit.code)],
    ),
    // 仅取最新「生效」(status = 'active') 计划批次中的该作业单元记录
    ctx.db.queryOne<Record<string, unknown>>(
      `SELECT pi.id, pi.batch_id, pi.difficulty_score, pi.difficulty_level, pi.seq_order,
              pi.planned_start_date, pi.planned_end_date, pi.planned_days, pi.actual_start_date,
              pi.actual_end_date, pi.actual_pct, pi.remark,
              pb.name AS batch_name, pb.plan_type, pb.status AS batch_status, pb.baseline_version, pb.updated_at AS batch_updated_at
       FROM plan_items pi
       INNER JOIN plan_batches pb ON pb.id = pi.batch_id
       WHERE pi.project_id = ? AND pb.project_id = ? AND pb.status = 'active'
         AND (pi.work_unit_id = ? OR pi.work_unit_code = ?)
       ORDER BY pb.updated_at DESC, pi.seq_order ASC
       LIMIT 1`,
      [projectId, projectId, String(unit.id), String(unit.code)],
    ),
  ]);

  const drawings = attachments
    .filter((a) => a.biz_type === 'drawing')
    .map((a) => ({
      ...a,
      url: `/api/agent/v1/assets/${encodeURIComponent(String(a.id))}`,
    }));
  const media = attachments
    .filter((a) => a.biz_type === 'media')
    .map((a) => ({
      ...a,
      url: `/api/agent/v1/assets/${encodeURIComponent(String(a.id))}`,
    }));

  // 统一清洗占位问题
  const cleanedIssues: Array<Record<string, unknown>> = issues
    .map((i): Record<string, unknown> => ({
      ...i,
      title: cleanIssueText(i.title),
      description: cleanIssueText(i.description),
    }))
    .filter((i) => !isPlaceholderIssue(i.title) || !isPlaceholderIssue(i.description));

  // 分类造价小计
  const subtotalMap = new Map<string, { category: string; itemCount: number; amount: number }>();
  for (const bq of boqQuantities) {
    const cat = String(bq.category || '未分类').trim() || '未分类';
    const cur = subtotalMap.get(cat) || { category: cat, itemCount: 0, amount: 0 };
    cur.itemCount += 1;
    cur.amount = round2(cur.amount + toSafeNumber(bq.amount));
    subtotalMap.set(cat, cur);
  }

  const planBaseline = activePlan
    ? {
        itemId: String(activePlan.id),
        batchId: String(activePlan.batch_id),
        batchName: String(activePlan.batch_name || ''),
        planType: String(activePlan.plan_type || ''),
        status: String(activePlan.batch_status || 'active'),
        baselineVersion: Number(activePlan.baseline_version || 1),
        plannedStartDate: formatDateOnly(activePlan.planned_start_date),
        plannedEndDate: formatDateOnly(activePlan.planned_end_date),
        actualStartDate: formatDateOnly(activePlan.actual_start_date),
        actualEndDate: formatDateOnly(activePlan.actual_end_date),
        plannedDays: Number(activePlan.planned_days || 0),
        actualPct: toSafeNumber(activePlan.actual_pct),
        difficultyScore: toSafeNumber(activePlan.difficulty_score),
        difficultyLevel: String(activePlan.difficulty_level || ''),
        remark: String(activePlan.remark || ''),
      }
    : null;

  const hasOpenCritical = cleanedIssues.some(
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
    generatedAt: nowIsoTimestamp(),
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
      extraFields: unwrapRecordFields(safeJsonParse<Record<string, unknown>>(unit.extra_fields_json, {})),
    },
    section: section || null,
    planBaseline,
    boqCategorySubtotals: Array.from(subtotalMap.values()).sort((a, b) => b.amount - a.amount),
    progressHistory,
    boqQuantities,
    drawings,
    media,
    issues: cleanedIssues,
    compliance,
  };
}

interface AgentAuthContext {
  apiKey: ApiKeyRecord;
  access: ProjectAccessContext;
  startMs: number;
  traceId: string;
  schemaHash: string;
  clientVersion: string;
  versionStatus: VersionStatus;
  isDeprecated: boolean;
}

/** 校验开放 Agent API Key、只读熔断、速率限制与版本指纹挂载 */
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
    sendAgentError(reply, 401, 'MISSING_API_KEY', '缺少 X-API-Key 或 Bearer 密钥', traceId);
    return null;
  }

  const keyHash = sha256(plainKey);
  const row = await ctx.db.queryOne<Record<string, unknown>>(
    'SELECT * FROM api_keys WHERE key_hash = ?',
    [keyHash],
  );
  if (!row) {
    sendAgentError(reply, 401, 'INVALID_API_KEY', 'API Key 无效', traceId);
    return null;
  }

  const apiKey = rowToApiKey(row);
  const isWrite = apiKey.permissionMode === 'write';
  const isAll = apiKey.sectionScopes.includes('ALL');
  const visibleEndpoints = filterEndpointsForKey(isWrite, isAll);
  const schemaHash = computeSchemaHash(visibleEndpoints);
  (req as unknown as { agentSchemaHash?: string }).agentSchemaHash = schemaHash;

  if (!apiKey.enabled) {
    sendAgentError(reply, 403, 'API_KEY_DISABLED', '该 API Key 已被停用', traceId);
    return null;
  }
  if (apiKey.expiresAt && apiKey.expiresAt < todayDate()) {
    sendAgentError(reply, 403, 'API_KEY_EXPIRED', '该 API Key 已过期', traceId);
    return null;
  }

  const cleanPath = req.url.split('?')[0];
  const isReadonlyPostAllowed = req.method === 'POST' && READONLY_POST_ALLOWLIST.has(cleanPath);
  if (
    !isWrite &&
    (requireWrite || (req.method !== 'GET' && req.method !== 'HEAD' && !isReadonlyPostAllowed))
  ) {
    sendAgentError(reply, 403, 'FORBIDDEN_METHOD', '只读密钥严禁调用写入接口', traceId);
    return null;
  }

  const rate = checkUserRateLimit(apiKey.id, 'agent_api', Math.max(1, apiKey.rateLimitPerMin || 60));
  if (!rate.allowed) {
    sendAgentError(reply, 429, 'RATE_LIMITED', `调用超出频率限制，请 ${rate.retryAfterSec} 秒后重试`, traceId);
    return null;
  }

  const clientVersion = String(req.headers['x-agent-client-version'] || '').trim();
  const versionStatus = classifyClientVersion(clientVersion, PLATFORM_VERSION);
  const routePattern = String((req.routeOptions as { url?: string } | undefined)?.url || cleanPath);
  const isDeprecated = LEGACY_ENDPOINT_MAP.has(`${req.method.toUpperCase()} ${routePattern}`);

  const perms = {} as Record<ModuleKey, { read: boolean; write: boolean }>;
  for (const k of ALL_MODULE_KEYS) {
    perms[k] = {
      read: k !== 'admin' || isAll,
      write: isWrite && k !== 'admin',
    };
  }
  const access: ProjectAccessContext = {
    projectId: apiKey.projectId,
    roleCode: isWrite ? 'owner_staff' : 'contractor_doc',
    sectionScopes: apiKey.sectionScopes,
    permissions: perms,
  };

  return { apiKey, access, startMs, traceId, schemaHash, clientVersion, versionStatus, isDeprecated };
}

/** 写入开放 API 访问监控流水（含客户端版本与废弃调用观测） */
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
        `INSERT INTO api_access_logs (
          id, project_id, api_key_id, agent_label, method, path, module, status_code, duration_ms, trace_id,
          client_version, version_status, is_deprecated, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          a.apiKey.projectId,
          a.apiKey.id,
          String(req.headers['x-agent-id'] || a.apiKey.name || ''),
          req.method,
          req.url.split('?')[0],
          moduleName,
          statusCode,
          Date.now() - a.startMs,
          a.traceId,
          a.clientVersion,
          a.versionStatus,
          a.isDeprecated ? 1 : 0,
          now,
        ],
      ),
      ctx.db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [now, a.apiKey.id]),
    ]);
  } catch (err) {
    console.error('[api_access_logs] write failed:', err instanceof Error ? err.message : String(err));
  }
}

/** 统一包装写操作审计日志（await 落库、ISO 时间戳与标准枚举） */
async function auditAgentWrite(
  ctx: AppContext,
  a: AgentAuthContext,
  action: string,
  resourceType: string,
  resourceId: string,
  summary: string,
  payload?: unknown,
): Promise<void> {
  await writeAuditLog(ctx.db, {
    projectId: a.apiKey.projectId,
    userId: `api:${a.apiKey.id}`,
    action: normalizeAuditAction(action),
    resourceType,
    resourceId,
    summary,
    payload,
  });
}

async function loadProjectAndSettings(ctx: AppContext, projectId: string) {
  const proj = await ctx.db.queryOne<{ id: string; code: string; name: string; settings_json: string }>(
    'SELECT id, code, name, settings_json FROM projects WHERE id = ?',
    [projectId],
  );
  const settings = safeJsonParse<ProjectSettings>(proj?.settings_json, {} as ProjectSettings);
  return { proj, settings };
}

function getBaseUrl(req: FastifyRequest): string {
  const host = String(req.headers.host || 'localhost:3000');
  const proto = String(req.headers['x-forwarded-proto'] || 'http');
  return `${proto}://${host}`;
}

export function registerAgentApiRoutes(app: FastifyInstance, ctx: AppContext): void {
  /* ---------------- 项目后台：多租户 API Key、文档预览与调用监控 ---------------- */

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
    if (!name) return sendAgentError(reply, 400, 'VALIDATION_FAILED', '密钥名称不能为空');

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
    if (!row) return sendAgentError(reply, 404, 'NOT_FOUND', 'API Key 不存在');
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

  /** 后台 SSOT 接入文档预览（始终使用 <YOUR_API_KEY> 占位符，绝不接收或回传明文密钥） */
  app.post('/api/v1/projects/:projectId/agent-docs/preview', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;

    const b = (req.body || {}) as {
      keyId?: string;
      name?: string;
      permissionMode?: 'read' | 'write';
      sectionScopes?: string[];
      rateLimitPerMin?: number;
      expiresAt?: string;
    };

    let keyProfile = {
      name: String(b.name || '外部 Agent 密钥'),
      permissionMode: (b.permissionMode === 'write' ? 'write' : 'read') as 'read' | 'write',
      sectionScopes: Array.isArray(b.sectionScopes) && b.sectionScopes.length ? b.sectionScopes.map(String) : ['ALL'],
      rateLimitPerMin: Math.max(1, Number(b.rateLimitPerMin) || 60),
      expiresAt: String(b.expiresAt || ''),
      keyText: '<YOUR_API_KEY>',
    };

    if (b.keyId) {
      const kRow = await ctx.db.queryOne<Record<string, unknown>>(
        'SELECT * FROM api_keys WHERE id = ? AND project_id = ?',
        [b.keyId, projectId],
      );
      if (!kRow) return sendAgentError(reply, 404, 'NOT_FOUND', 'API Key 不存在');
      const rec = rowToApiKey(kRow);
      keyProfile = {
        name: rec.name,
        permissionMode: rec.permissionMode,
        sectionScopes: rec.sectionScopes,
        rateLimitPerMin: rec.rateLimitPerMin,
        expiresAt: rec.expiresAt,
        keyText: '<YOUR_API_KEY>',
      };
    }

    const [{ proj, settings }, allSections] = await Promise.all([
      loadProjectAndSettings(ctx, projectId),
      ctx.db.query<{ id: string; code: string; name: string; section_type: string }>(
        'SELECT id, code, name, section_type FROM sections WHERE project_id = ? ORDER BY code ASC',
        [projectId],
      ),
    ]);
    const isAll = keyProfile.sectionScopes.includes('ALL');
    const visibleSections = allSections
      .filter((s) => isAll || keyProfile.sectionScopes.includes(s.id) || keyProfile.sectionScopes.includes(s.code))
      .map((s) => ({ code: s.code, name: s.name, sectionType: s.section_type }));

    const rendered = renderAgentDocsMarkdown({
      baseUrl: getBaseUrl(req),
      project: { id: proj?.id || projectId, code: proj?.code || '', name: proj?.name || '' },
      settings,
      keyProfile,
      visibleSections,
    });

    return {
      ok: true,
      data: {
        platformVersion: PLATFORM_VERSION,
        schemaHash: rendered.schemaHash,
        endpointCount: rendered.endpoints.length,
        markdown: rendered.markdown,
      },
    };
  });

  app.get('/api/v1/projects/:projectId/api-stats', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;
    const today = todayDate();
    const start7d = new Date(Date.now() + 8 * 3600 * 1000 - 6 * 86400 * 1000).toISOString().slice(0, 10);

    const [aggRow, dailyRows, modRows, verRows, logs, keys] = await Promise.all([
      ctx.db.queryOne<{
        total_calls: number;
        today_calls: number;
        ok_count: number;
        avg_duration: number | null;
        outdated_calls: number;
        deprecated_calls: number;
        outdated_agents: number;
      }>(
        `SELECT
           COUNT(*) AS total_calls,
           SUM(CASE WHEN SUBSTR(created_at, 1, 10) = ? THEN 1 ELSE 0 END) AS today_calls,
           SUM(CASE WHEN status_code < 400 THEN 1 ELSE 0 END) AS ok_count,
           AVG(duration_ms) AS avg_duration,
           SUM(CASE WHEN version_status IN ('outdated', 'major_mismatch') THEN 1 ELSE 0 END) AS outdated_calls,
           SUM(CASE WHEN is_deprecated = 1 THEN 1 ELSE 0 END) AS deprecated_calls,
           COUNT(DISTINCT CASE WHEN version_status IN ('outdated', 'major_mismatch') THEN COALESCE(NULLIF(agent_label, ''), api_key_id) END) AS outdated_agents
         FROM api_access_logs
         WHERE project_id = ?`,
        [today, projectId],
      ),
      ctx.db.query<{ day: string; cnt: number }>(
        `SELECT SUBSTR(created_at, 1, 10) AS day, COUNT(*) AS cnt
         FROM api_access_logs
         WHERE project_id = ? AND SUBSTR(created_at, 1, 10) >= ?
         GROUP BY SUBSTR(created_at, 1, 10)`,
        [projectId, start7d],
      ),
      ctx.db.query<{ module: string; cnt: number }>(
        `SELECT COALESCE(NULLIF(module, ''), 'other') AS module, COUNT(*) AS cnt
         FROM api_access_logs
         WHERE project_id = ?
         GROUP BY COALESCE(NULLIF(module, ''), 'other')`,
        [projectId],
      ),
      ctx.db.query<{ client_version: string; version_status: string; cnt: number }>(
        `SELECT COALESCE(client_version, '') AS client_version, COALESCE(NULLIF(version_status, ''), 'unknown') AS version_status, COUNT(*) AS cnt
         FROM api_access_logs
         WHERE project_id = ?
         GROUP BY COALESCE(client_version, ''), COALESCE(NULLIF(version_status, ''), 'unknown')`,
        [projectId],
      ),
      ctx.db.query<Record<string, unknown>>(
        'SELECT * FROM api_access_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 200',
        [projectId],
      ),
      ctx.db.query<{ enabled: number; expires_at: string }>(
        'SELECT enabled, expires_at FROM api_keys WHERE project_id = ?',
        [projectId],
      ),
    ]);

    const totalCalls = Number(aggRow?.total_calls || 0);
    const todayCalls = Number(aggRow?.today_calls || 0);
    const okCount = Number(aggRow?.ok_count || 0);
    const avgDurationMs = totalCalls ? Math.round(Number(aggRow?.avg_duration || 0)) : 0;
    const outdatedCalls = Number(aggRow?.outdated_calls || 0);
    const deprecatedCalls = Number(aggRow?.deprecated_calls || 0);
    const outdatedAgentCount = Number(aggRow?.outdated_agents || 0);

    const dailyMap = new Map<string, number>();
    for (let i = 6; i >= 0; i -= 1) {
      const d = new Date(Date.now() + 8 * 3600 * 1000 - i * 86400 * 1000).toISOString().slice(0, 10);
      dailyMap.set(d, 0);
    }
    for (const r of dailyRows) {
      const day = String(r.day || '');
      if (dailyMap.has(day)) dailyMap.set(day, Number(r.cnt || 0));
    }

    const activeKeys = keys.filter(
      (k) => Number(k.enabled) === 1 && (!k.expires_at || String(k.expires_at).slice(0, 10) >= today),
    ).length;

    const summary: ApiStatsSummary = {
      platformVersion: PLATFORM_VERSION,
      todayCalls,
      total7dCalls: Array.from(dailyMap.values()).reduce((s, v) => s + v, 0),
      successRate: totalCalls ? Math.round((okCount / totalCalls) * 100) : 100,
      avgDurationMs,
      activeKeys,
      outdatedCalls,
      deprecatedCalls,
      outdatedAgentCount,
      clientVersions: verRows
        .map((r) => ({
          version: String(r.client_version || '') || '(未声明)',
          status: String(r.version_status || 'unknown'),
          count: Number(r.cnt || 0),
        }))
        .sort((a, b) => b.count - a.count),
      dailyTrend: Array.from(dailyMap.entries()).map(([date, count]) => ({ date, count })),
      moduleShare: modRows.map((r) => ({ module: String(r.module || 'other'), count: Number(r.cnt || 0) })),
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
        clientVersion: String(l.client_version || ''),
        versionStatus: String(l.version_status || 'unknown'),
        isDeprecated: Number(l.is_deprecated || 0) === 1,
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
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '档案生成失败');
    }
  });

  /* ======================================================================
   * 开放外部 Agent API (/api/agent/v1/*) — 六大能力域
   * ====================================================================== */

  /* ---------------- Domain 1: meta (4 Core) ---------------- */

  app.get('/api/agent/v1/manifest', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const endpoints = filterEndpointsForKey(a.apiKey.permissionMode === 'write', a.apiKey.sectionScopes.includes('ALL'));
    const manifest = buildAgentManifest({ apiKey: a.apiKey, endpoints, schemaHash: a.schemaHash });
    await logAgentAccess(ctx, a, req, 'meta', 200);
    return { ok: true, traceId: a.traceId, data: manifest };
  });

  app.get('/api/agent/v1/docs', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { format?: string };
    const [{ proj, settings }, sections] = await Promise.all([
      loadProjectAndSettings(ctx, a.apiKey.projectId),
      ctx.db.query<{ id: string; code: string; name: string; section_type: string }>(
        'SELECT id, code, name, section_type FROM sections WHERE project_id = ? ORDER BY code ASC',
        [a.apiKey.projectId],
      ),
    ]);
    const visibleSections = sections
      .filter((s) => ctx.rbac.isSectionAllowed(a.access, String(s.id)))
      .map((s) => ({ code: s.code, name: s.name, sectionType: s.section_type }));

    const baseUrl = getBaseUrl(req);
    const rendered = renderAgentDocsMarkdown({
      baseUrl,
      project: { id: proj?.id || a.apiKey.projectId, code: proj?.code || '', name: proj?.name || '' },
      settings,
      keyProfile: {
        name: a.apiKey.name,
        permissionMode: a.apiKey.permissionMode,
        sectionScopes: a.apiKey.sectionScopes,
        rateLimitPerMin: a.apiKey.rateLimitPerMin,
        expiresAt: a.apiKey.expiresAt,
      },
      visibleSections,
    });

    await logAgentAccess(ctx, a, req, 'docs', 200);
    const wantsMd = q.format === 'markdown' || q.format === 'md' || String(req.headers.accept || '').includes('text/markdown');
    if (wantsMd) {
      reply.header('content-type', 'text/markdown; charset=utf-8');
      return reply.send(rendered.markdown);
    }

    const stages = settings.stageConfig?.stages || ['未开工', '主体施工', '已完工', '已验收'];
    const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
    return {
      ok: true,
      traceId: a.traceId,
      data: {
        baseUrl,
        platformVersion: PLATFORM_VERSION,
        apiVersion: PLATFORM_VERSION,
        schemaHash: rendered.schemaHash,
        project: { id: proj?.id, code: proj?.code, name: proj?.name, unitLabel: settings.unitLabel || '作业单元' },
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
        endpoints: rendered.endpoints,
        markdown: rendered.markdown,
      },
    };
  });

  app.get('/api/agent/v1/meta/context', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { sections?: string };
    const requested = q.sections
      ? new Set(String(q.sections).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
      : new Set(['config', 'sections', 'drawings', 'weather']);

    const { proj, settings } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
    const data: Record<string, unknown> = {
      platformVersion: PLATFORM_VERSION,
      project: { id: proj?.id || a.apiKey.projectId, code: proj?.code || '', name: proj?.name || '' },
    };

    if (requested.has('config')) {
      data.config = {
        unitLabel: settings.unitLabel || '作业单元',
        sectionLabel: settings.sectionLabel || '标段',
        stages: settings.stageConfig?.stages || [],
        completedStages: settings.stageConfig?.completedStages || [],
        settlementRates: settings.settlementRates || null,
        unitFields: (settings.unitFields || []).map((f) => ({ key: f.key, label: f.label, type: f.type })),
        boqFields: (settings.boqFields || []).map((f) => ({ key: f.key, label: f.label, type: f.type })),
      };
    }

    if (requested.has('sections')) {
      const rows = await ctx.db.query<Record<string, unknown>>(
        'SELECT id, code, name, section_type, contractor, contract_amount, planned_start_date, planned_end_date FROM sections WHERE project_id = ? ORDER BY code ASC',
        [a.apiKey.projectId],
      );
      data.sections = rows
        .filter((r) => ctx.rbac.isSectionAllowed(a.access, String(r.id)))
        .map((r) => ({
          id: String(r.id),
          code: String(r.code || ''),
          name: String(r.name || ''),
          sectionType: String(r.section_type || ''),
          contractor: String(r.contractor || ''),
          contractAmount: toSafeNumber(r.contract_amount),
          plannedStartDate: formatDateOnly(r.planned_start_date),
          plannedEndDate: formatDateOnly(r.planned_end_date),
        }));
    }

    if (requested.has('drawings')) {
      const rows = await ctx.db.query<Record<string, unknown>>(
        `SELECT id, section_id, biz_id, file_name, mime_type, file_size, created_at
         FROM attachments WHERE project_id = ? AND biz_type = 'drawing' ORDER BY created_at DESC LIMIT 200`,
        [a.apiKey.projectId],
      );
      const visible = rows.filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(a.access, String(r.section_id)));
      data.drawings = {
        total: visible.length,
        items: visible.map((r) => ({
          id: String(r.id),
          unitId: String(r.biz_id || ''),
          fileName: String(r.file_name || ''),
          mimeType: String(r.mime_type || ''),
          fileSize: Number(r.file_size || 0),
          url: `/api/agent/v1/assets/${encodeURIComponent(String(r.id))}`,
          createdAt: String(r.created_at || ''),
        })),
      };
    }

    if (requested.has('weather')) {
      data.weather = await fetchProjectWeatherForecast(settings);
    }

    await logAgentAccess(ctx, a, req, 'meta_context', 200);
    return { ok: true, traceId: a.traceId, data };
  });

  app.get('/api/agent/v1/meta/manual', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { mode?: string; q?: string; chapterId?: string; chapter?: string };
    const mode = String(q.mode || (q.chapterId || q.chapter ? 'chapter' : q.q ? 'search' : 'toc')).toLowerCase();
    const result = searchUserManual(a.access, {
      q: mode === 'toc' ? undefined : q.q,
      chapter: q.chapterId || q.chapter,
    });
    await logAgentAccess(ctx, a, req, 'meta_manual', 200);
    return { ok: true, traceId: a.traceId, data: { ...result, mode } };
  });

  /* ---------------- Domain 2: analytics (6 Core + 4 Legacy) ---------------- */

  app.get('/api/agent/v1/analytics/boq-catalog', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as Record<string, string | undefined>;
    try {
      const segRaw = q.sectionCode || q.seg;
      let resolvedSecCode: string | undefined;
      if (segRaw) {
        const sec = await resolveSectionScope(ctx, a.apiKey.projectId, a.access, segRaw);
        resolvedSecCode = sec?.code;
      }
      const catalog = await listBoqCatalog(
        ctx,
        a.apiKey.projectId,
        {
          keyword: q.keyword,
          category: q.category,
          sectionCode: resolvedSecCode,
          onlyUsed: q.onlyUsed === 'true' || q.onlyUsed === '1',
          includeBySection: q.includeBySection === 'true' || q.includeBySection === '1',
          includeSpec: q.includeSpec === 'true' || q.includeSpec === '1',
          limit: q.limit ? Number(q.limit) : 200,
          offset: q.offset ? Number(q.offset) : 0,
        },
        a.access,
      );
      await logAgentAccess(ctx, a, req, 'analytics_boq', 200);
      return { ok: true, traceId: a.traceId, data: catalog };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'analytics_boq', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '清单检索失败', a.traceId);
    }
  });

  async function handleAnalyticsUnits(a: AgentAuthContext, req: FastifyRequest, reply: FastifyReply, raw: Record<string, unknown>) {
    try {
      const { settings } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
      const sectionCodes = parseStringListStrict(raw.sectionCodes ?? raw.segs ?? raw.seg ?? raw.sectionCode, 'sectionCodes');
      const validatedCodes = await validateSectionCodesScope(ctx, a.apiKey.projectId, a.access, sectionCodes);
      const query: UnitBoqAnalysisQuery = {
        sectionCodes: validatedCodes,
        stages: parseStringListStrict(raw.stages, 'stages'),
        stageGroup: raw.stageGroup ? String(raw.stageGroup) : undefined,
        completedOnly: raw.completedOnly === true || raw.completedOnly === 'true' || raw.completedOnly === '1',
        uncompletedOnly: raw.uncompletedOnly === true || raw.uncompletedOnly === 'true' || raw.uncompletedOnly === '1',
        region: raw.region ? String(raw.region) : undefined,
        keyword: raw.keyword ? String(raw.keyword) : undefined,
        includeAny: parseStringListStrict(raw.includeAny, 'includeAny'),
        includeAll: parseStringListStrict(raw.includeAll, 'includeAll'),
        exclude: parseStringListStrict(raw.exclude, 'exclude'),
        only: parseStringListStrict(raw.only, 'only'),
        onlyMode: raw.onlyMode !== undefined ? String(raw.onlyMode) : undefined,
        auxiliaryCategories: parseStringListStrict(raw.auxiliaryCategories, 'auxiliaryCategories'),
        hasIssue: raw.hasIssue === undefined ? undefined : raw.hasIssue === true || raw.hasIssue === 'true' || raw.hasIssue === '1',
        issueKeyword: raw.issueKeyword ? String(raw.issueKeyword) : undefined,
        withDrawings: raw.withDrawings === true || raw.withDrawings === 'true' || raw.withDrawings === '1',
        fieldFilters: raw.fieldFilters as UnitBoqAnalysisQuery['fieldFilters'],
        groupBy: parseStringListStrict(raw.groupBy, 'groupBy'),
        includeRows: raw.includeRows === true || raw.includeRows === 'true' || raw.includeRows === '1',
        limit: Math.min(Math.max(Number(raw.limit) || 100, 1), 2000),
        offset: Math.max(Number(raw.offset) || 0, 0),
        compact: raw.compact === true || raw.compact === 'true',
      };
      const result = await analyzeUnitsByBoq(ctx, a.apiKey.projectId, a.access, settings, query);
      await logAgentAccess(ctx, a, req, 'analytics_units', 200);
      return { ok: true, traceId: a.traceId, data: result };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      const status = e.statusCode || 500;
      await logAgentAccess(ctx, a, req, 'analytics_units', status);
      return sendAgentError(reply, status, e.code || 'INTERNAL_ERROR', e.message || '分析查询失败', a.traceId);
    }
  }

  app.get('/api/agent/v1/analytics/units', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    return handleAnalyticsUnits(a, req, reply, (req.query || {}) as Record<string, unknown>);
  });

  app.post('/api/agent/v1/analytics/units', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    return handleAnalyticsUnits(a, req, reply, (req.body || {}) as Record<string, unknown>);
  });

  async function handleAnalyticsLedger(a: AgentAuthContext, req: FastifyRequest, reply: FastifyReply, raw: Record<string, unknown>) {
    try {
      const sectionCodes = parseStringListStrict(raw.sectionCodes ?? raw.segs ?? raw.seg ?? raw.sectionCode, 'sectionCodes');
      const validatedCodes = await validateSectionCodesScope(ctx, a.apiKey.projectId, a.access, sectionCodes);
      const resource = raw.resource ? String(raw.resource).trim() : raw.resourceType ? String(raw.resourceType).trim() : undefined;
      if (resource && !ALLOWED_LEDGER_RESOURCES.has(resource)) {
        return sendAgentError(reply, 400, 'VALIDATION_FAILED', `不支持的台账类型: ${resource}`, a.traceId);
      }
      const query: LedgerAnalysisQuery = {
        resource,
        sectionCodes: validatedCodes,
        status: raw.status ? String(raw.status) : undefined,
        dateFrom: raw.dateFrom ? String(raw.dateFrom) : undefined,
        dateTo: raw.dateTo ? String(raw.dateTo) : undefined,
        keyword: raw.keyword ? String(raw.keyword) : undefined,
        fieldFilters: raw.fieldFilters as LedgerAnalysisQuery['fieldFilters'],
        groupBy: parseStringListStrict(raw.groupBy, 'groupBy'),
        sumFields: parseStringListStrict(raw.sumFields, 'sumFields'),
        limit: Math.min(Math.max(Number(raw.limit) || 100, 1), 2000),
        offset: Math.max(Number(raw.offset) || 0, 0),
      };
      const result = await analyzeLedgerRecords(ctx, a.apiKey.projectId, a.access, query);
      await logAgentAccess(ctx, a, req, 'analytics_ledger', 200);
      return { ok: true, traceId: a.traceId, data: result };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      const status = e.statusCode || 500;
      await logAgentAccess(ctx, a, req, 'analytics_ledger', status);
      return sendAgentError(reply, status, e.code || 'INTERNAL_ERROR', e.message || '台账分析失败', a.traceId);
    }
  }

  app.get('/api/agent/v1/analytics/ledger', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    return handleAnalyticsLedger(a, req, reply, (req.query || {}) as Record<string, unknown>);
  });

  app.post('/api/agent/v1/analytics/ledger', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    return handleAnalyticsLedger(a, req, reply, (req.body || {}) as Record<string, unknown>);
  });

  app.post('/api/agent/v1/analytics/export', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      await logAgentAccess(ctx, a, req, 'analytics_export', 400);
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', '请求体必须为合法 JSON 对象', a.traceId);
    }
    const b = body as Record<string, unknown>;
    const target = String(b.target || '').trim().toLowerCase();
    if (target !== 'units' && target !== 'ledger' && target !== 'custom') {
      await logAgentAccess(ctx, a, req, 'analytics_export', 400);
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'target 必须为 units、ledger 或 custom', a.traceId);
    }

    const formatRaw = b.format === undefined ? 'csv' : String(b.format).trim().toLowerCase();
    if (formatRaw !== 'csv' && formatRaw !== 'json') {
      await logAgentAccess(ctx, a, req, 'analytics_export', 400);
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'format 仅允许 csv 或 json', a.traceId);
    }
    const format = formatRaw as 'csv' | 'json';

    const hasParams = b.params !== undefined;
    if (hasParams && (!b.params || typeof b.params !== 'object' || Array.isArray(b.params))) {
      await logAgentAccess(ctx, a, req, 'analytics_export', 400);
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'params 必须为非数组 JSON 对象', a.traceId);
    }

    // 严格校验顶层键白名单，杜绝误传 source/query 静默导出全量
    const unknownKeys: string[] = [];
    for (const k of Object.keys(b)) {
      if (EXPORT_ENVELOPE_KEYS.has(k)) continue;
      if (!hasParams && target === 'units' && EXPORT_UNITS_FLAT_KEYS.has(k)) continue;
      if (!hasParams && target === 'ledger' && EXPORT_LEDGER_FLAT_KEYS.has(k)) continue;
      unknownKeys.push(k);
    }
    if (unknownKeys.length > 0) {
      await logAgentAccess(ctx, a, req, 'analytics_export', 400);
      return sendAgentError(
        reply,
        400,
        'VALIDATION_FAILED',
        `存在未识别的顶层参数键: ${unknownKeys.join(', ')}（筛选参数请置于 params 内）`,
        a.traceId,
      );
    }

    const exportTitle = String(b.title || b.exportTitle || `${target}_export`).trim();
    const rawFile = String(b.filename || b.exportFilename || `${target}_export_${todayDate()}.${format}`).trim();
    const filename = sanitizeFilename(rawFile, format);
    const maxRows = Math.min(Math.max(Number(b.maxRows) || 5000, 1), 10000);
    const maxCols = Math.min(Math.max(Number(b.maxCols) || 80, 1), 200);
    const innerParams = hasParams ? (b.params as Record<string, unknown>) : b;

    try {
      let columns: Array<{ key: string; label: string }> = [];
      let rows: Array<Record<string, unknown>> = [];
      let totalSourceRows = 0;

      if (target === 'custom') {
        const rawCols = Array.isArray(b.columns) ? b.columns : [];
        const rawRows = Array.isArray(b.rows) ? b.rows : [];
        columns = rawCols.slice(0, maxCols).map((c, idx) => {
          if (typeof c === 'string') return { key: c, label: c };
          const obj = (c || {}) as Record<string, unknown>;
          const key = String(obj.key || obj.label || `col_${idx}`);
          return { key, label: String(obj.label || key) };
        });
        totalSourceRows = rawRows.length;
        rows = rawRows.slice(0, maxRows).map((r) => {
          if (Array.isArray(r)) {
            const obj: Record<string, unknown> = {};
            columns.forEach((c, i) => { obj[c.key] = r[i] ?? ''; });
            return obj;
          }
          return (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
        });
      } else if (target === 'units') {
        const { settings } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
        const sectionCodes = parseStringListStrict(innerParams.sectionCodes ?? innerParams.segs ?? innerParams.seg ?? innerParams.sectionCode, 'sectionCodes');
        const validatedCodes = await validateSectionCodesScope(ctx, a.apiKey.projectId, a.access, sectionCodes);
        const result = await analyzeUnitsByBoq(ctx, a.apiKey.projectId, a.access, settings, {
          sectionCodes: validatedCodes,
          stages: parseStringListStrict(innerParams.stages, 'stages'),
          stageGroup: innerParams.stageGroup ? String(innerParams.stageGroup) : undefined,
          completedOnly: innerParams.completedOnly === true || innerParams.completedOnly === 'true',
          uncompletedOnly: innerParams.uncompletedOnly === true || innerParams.uncompletedOnly === 'true' || innerParams.uncompletedOnly === '1',
          region: innerParams.region ? String(innerParams.region) : undefined,
          keyword: innerParams.keyword ? String(innerParams.keyword) : undefined,
          includeAny: parseStringListStrict(innerParams.includeAny, 'includeAny'),
          includeAll: parseStringListStrict(innerParams.includeAll, 'includeAll'),
          exclude: parseStringListStrict(innerParams.exclude, 'exclude'),
          only: parseStringListStrict(innerParams.only, 'only'),
          onlyMode: innerParams.onlyMode !== undefined ? String(innerParams.onlyMode) : undefined,
          auxiliaryCategories: parseStringListStrict(innerParams.auxiliaryCategories, 'auxiliaryCategories'),
          hasIssue: innerParams.hasIssue === undefined ? undefined : Boolean(innerParams.hasIssue),
          issueKeyword: innerParams.issueKeyword ? String(innerParams.issueKeyword) : undefined,
          withDrawings: Boolean(innerParams.withDrawings),
          fieldFilters: innerParams.fieldFilters as UnitBoqAnalysisQuery['fieldFilters'],
          groupBy: parseStringListStrict(innerParams.groupBy, 'groupBy'),
          includeRows: true,
          limit: maxRows,
          offset: 0,
        });
        columns = result.rowColumns.slice(0, maxCols);
        rows = result.rows;
        totalSourceRows = result.totalRowsAvailable;
      } else {
        const sectionCodes = parseStringListStrict(innerParams.sectionCodes ?? innerParams.segs ?? innerParams.seg ?? innerParams.sectionCode, 'sectionCodes');
        const validatedCodes = await validateSectionCodesScope(ctx, a.apiKey.projectId, a.access, sectionCodes);
        const result = await analyzeLedgerRecords(ctx, a.apiKey.projectId, a.access, {
          resource: innerParams.resource ? String(innerParams.resource) : undefined,
          sectionCodes: validatedCodes,
          status: innerParams.status ? String(innerParams.status) : undefined,
          dateFrom: innerParams.dateFrom ? String(innerParams.dateFrom) : undefined,
          dateTo: innerParams.dateTo ? String(innerParams.dateTo) : undefined,
          keyword: innerParams.keyword ? String(innerParams.keyword) : undefined,
          fieldFilters: innerParams.fieldFilters as LedgerAnalysisQuery['fieldFilters'],
          groupBy: parseStringListStrict(innerParams.groupBy, 'groupBy'),
          sumFields: parseStringListStrict(innerParams.sumFields, 'sumFields'),
          limit: maxRows,
          offset: 0,
        });
        rows = result.rows;
        totalSourceRows = result.totalMatched;
        const colSet = new Set<string>(['id', 'resourceType', 'sectionCode', 'title', 'recordNo', 'status', 'recordDate', 'dueDate', 'amount']);
        if (rows[0]) {
          for (const k of Object.keys(rows[0])) colSet.add(k);
        }
        columns = Array.from(colSet).slice(0, maxCols).map((k) => ({ key: k, label: k }));
      }

      const truncated = totalSourceRows > rows.length;
      await auditAgentWrite(ctx, a, 'EXPORT', 'analytics_export', target, `导出 ${target} (${format}, ${rows.length} 行)`);
      await logAgentAccess(ctx, a, req, 'analytics_export', 200);

      if (format === 'json') {
        return {
          ok: true,
          traceId: a.traceId,
          data: {
            exportId: `exp_${crypto.randomBytes(6).toString('hex')}`,
            title: exportTitle,
            filename,
            format: 'json',
            rowCount: rows.length,
            columnCount: columns.length,
            truncated,
            totalSourceRows,
            columns,
            previewRows: rows.slice(0, 20),
            rows,
          },
        };
      }

      const csv = buildCsvWithBom(columns, rows);
      reply.header('content-type', 'text/csv; charset=utf-8');
      reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      return reply.send(csv);
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      const status = e.statusCode || 500;
      await logAgentAccess(ctx, a, req, 'analytics_export', status);
      return sendAgentError(reply, status, e.code || 'INTERNAL_ERROR', e.message || '导出失败', a.traceId);
    }
  });

  /* ---------------- Domain 2 Legacy ---------------- */

  app.get('/api/agent/v1/boq', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { keyword?: string; category?: string; limit?: string; offset?: string };
    const hasFilter = Boolean(q.keyword || q.category || q.limit || q.offset);
    if (hasFilter) {
      const catalog = await listBoqCatalog(
        ctx,
        a.apiKey.projectId,
        {
          keyword: q.keyword,
          category: q.category,
          limit: q.limit ? Number(q.limit) : undefined,
          offset: q.offset ? Number(q.offset) : undefined,
        },
        a.access,
      );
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

  app.post('/api/agent/v1/export/units.csv', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { settings } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
    const q = (req.query || {}) as { format?: string };
    const body = (req.body || {}) as Omit<UnitBoqAnalysisQuery, 'completedOnly' | 'uncompletedOnly'> & {
      fileName?: string;
      uncompletedOnly?: boolean | string;
      completedOnly?: boolean | string;
    };
    const maxRows = Math.min(Math.max(Number(body.limit) || 2000, 1), 5000);
    const result = await analyzeUnitsByBoq(ctx, a.apiKey.projectId, a.access, settings, {
      ...body,
      completedOnly: body.completedOnly === true || body.completedOnly === 'true' || String(body.completedOnly) === '1',
      uncompletedOnly: body.uncompletedOnly === true || body.uncompletedOnly === 'true' || String(body.uncompletedOnly) === '1',
      includeRows: true,
      limit: maxRows,
      offset: 0,
    });
    const csv = buildCsvWithBom(result.rowColumns, result.rows);
    const fileName = sanitizeFilename(String(body.fileName || `units_export_${todayDate()}.csv`), 'csv');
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

  app.get('/api/agent/v1/planning/difficulty', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { sectionCode?: string; sectionId?: string };
    try {
      const sec = q.sectionCode || q.sectionId
        ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, q.sectionCode || q.sectionId)
        : null;
      const data = await computePlanningDifficulty(ctx, a.apiKey.projectId, a.access, sec?.id);
      await logAgentAccess(ctx, a, req, 'planning_difficulty', 200);
      return { ok: true, traceId: a.traceId, data };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'planning_difficulty', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '难度计算失败', a.traceId);
    }
  });

  app.get('/api/agent/v1/planning/classify', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { field?: string; sectionCode?: string; sectionId?: string };
    try {
      const sec = q.sectionCode || q.sectionId
        ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, q.sectionCode || q.sectionId)
        : null;
      const data = await computePlanningClassify(ctx, a.apiKey.projectId, a.access, { field: q.field, sectionId: sec?.id });
      await logAgentAccess(ctx, a, req, 'planning_classify', 200);
      return { ok: true, traceId: a.traceId, data };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'planning_classify', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '分类统计失败', a.traceId);
    }
  });

  /* ---------------- Domain 3: insights (4 Core + 1 Legacy) ---------------- */

  app.get('/api/agent/v1/overview', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const pid = a.apiKey.projectId;
    const [{ proj, settings }, units, alerts] = await Promise.all([
      loadProjectAndSettings(ctx, pid),
      ctx.db.query<{ section_id: string | null; current_stage: string; estimated_amount: number }>(
        'SELECT section_id, current_stage, estimated_amount FROM work_units WHERE project_id = ?',
        [pid],
      ),
      summarizeProjectAlerts(ctx.db, pid, a.access.sectionScopes),
    ]);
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

  app.get('/api/agent/v1/insights/alerts', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { types?: string; sectionCode?: string; seg?: string; includeItems?: string };
    const types = new Set(
      String(q.types || 'reminders,health,qty_change')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const includeItems = q.includeItems !== 'false' && q.includeItems !== '0';
    try {
      const sec = q.sectionCode || q.seg
        ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, q.sectionCode || q.seg)
        : null;
      const effScopes = sec ? [sec.id] : a.access.sectionScopes;
      const result: Record<string, unknown> = {};

      if (types.has('reminders')) {
        const reminders = await summarizeProjectAlerts(ctx.db, a.apiKey.projectId, effScopes);
        result.reminders = {
          total: reminders.total,
          overdue: reminders.overdue,
          urgent: reminders.urgent,
          watch: reminders.watch,
          ...(includeItems ? { items: reminders.items } : {}),
        };
      }

      if (types.has('health')) {
        if (!a.access.sectionScopes.includes('ALL')) {
          result.health = { skipped: true, reason: '100 分制跨表数据体检仅限全标段密钥查询' };
        } else {
          const [units, baselines] = await Promise.all([
            ctx.db.query<{ id: string; section_id: string | null; current_stage: string; is_settled: number }>(
              'SELECT id, section_id, current_stage, is_settled FROM work_units WHERE project_id = ?',
              [a.apiKey.projectId],
            ),
            ctx.db.query<{ baseline_qty: number; completed_qty: number }>(
              'SELECT baseline_qty, completed_qty FROM boq_section_baselines WHERE project_id = ?',
              [a.apiKey.projectId],
            ),
          ]);
          let score = 100;
          const issues: string[] = [];
          const orphanUnits = units.filter((u) => !u.section_id).length;
          if (orphanUnits > 0) {
            score -= Math.min(20, orphanUnits * 2);
            issues.push(`存在 ${orphanUnits} 个未归属标段的作业单元`);
          }
          const overQty = baselines.filter((b) => b.baseline_qty > 0 && b.completed_qty > b.baseline_qty * 1.2).length;
          if (overQty > 0) {
            score -= Math.min(30, overQty * 3);
            issues.push(`存在 ${overQty} 项工程量超基线 120%`);
          }
          const negQty = baselines.filter((b) => b.completed_qty < 0).length;
          if (negQty > 0) {
            score -= Math.min(30, negQty * 5);
            issues.push(`存在 ${negQty} 项负工程量异常`);
          }
          result.health = { score: Math.max(0, score), issuesCount: issues.length, ...(includeItems ? { issues } : {}) };
        }
      }

      if (types.has('qty_change')) {
        const rows = await ctx.db.query<Record<string, unknown>>(
          `SELECT bl.id, bl.section_id, s.code AS section_code, b.code AS boq_code, b.name AS boq_name, bl.baseline_qty, bl.completed_qty
           FROM boq_section_baselines bl
           INNER JOIN sections s ON s.id = bl.section_id
           INNER JOIN boq_items b ON b.id = bl.boq_item_id
           WHERE bl.project_id = ? AND bl.baseline_qty > 0 AND bl.completed_qty > bl.baseline_qty`,
          [a.apiKey.projectId],
        );
        const anomalies = rows
          .filter((r) => effScopes.includes('ALL') || effScopes.includes(String(r.section_id)))
          .map((r) => ({
            sectionCode: String(r.section_code || ''),
            boqCode: String(r.boq_code || ''),
            boqName: String(r.boq_name || ''),
            baselineQty: toSafeNumber(r.baseline_qty),
            completedQty: toSafeNumber(r.completed_qty),
            exceedQty: round2(toSafeNumber(r.completed_qty) - toSafeNumber(r.baseline_qty)),
          }));
        result.qty_change = {
          anomalyCount: anomalies.length,
          ...(includeItems ? { items: anomalies } : {}),
        };
      }

      await logAgentAccess(ctx, a, req, 'insights_alerts', 200);
      return { ok: true, traceId: a.traceId, data: result };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'insights_alerts', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '预警查询失败', a.traceId);
    }
  });

  app.get('/api/agent/v1/insights/brief', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { date?: string; sectionCode?: string; seg?: string };
    try {
      const sec = q.sectionCode || q.seg
        ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, q.sectionCode || q.seg)
        : null;
      const effScopes = sec ? [sec.id] : a.access.sectionScopes;
      const preview = await buildDailyBriefPreview(ctx, a.apiKey.projectId, effScopes, q.date);
      await logAgentAccess(ctx, a, req, 'insights_brief', 200);
      return { ok: true, traceId: a.traceId, data: preview };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'insights_brief', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '简报查询失败', a.traceId);
    }
  });

  app.post('/api/agent/v1/insights/brief/submit', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    return executeWithIdempotency(a, req, reply, async () => {
    const b = (req.body || {}) as Record<string, unknown>;
    // 安全红线：严禁外部 Agent 覆写全局天气配置
    if (b.weatherOnly === true || b.overrideWeather === true || b.globalWeather !== undefined) {
      await logAgentAccess(ctx, a, req, 'insights_brief_submit', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN', '外部 Agent 严禁修改全局天气覆写', a.traceId);
    }
    const progressSummary = String(b.progressSummary || '').trim();
    if (!progressSummary) {
      await logAgentAccess(ctx, a, req, 'insights_brief_submit', 400);
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'progressSummary 不能为空', a.traceId);
    }
    try {
      const sec = b.sectionCode || b.sectionId
        ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, String(b.sectionCode || b.sectionId))
        : null;
      if (!sec && !a.access.sectionScopes.includes('ALL')) {
        await logAgentAccess(ctx, a, req, 'insights_brief_submit', 403);
        return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '非全标段密钥提交速报必须指定授权标段', a.traceId);
      }
      const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.reportDate || '')) ? String(b.reportDate) : todayDate();
      const now = nowTimestamp();
      const id = crypto.randomUUID();
      await ctx.db.run(
        `INSERT INTO daily_reports (
          id, project_id, section_id, report_date, progress_summary, next_plan, issue_note, weather_note, metrics_json, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '{}', ?, ?, ?)`,
        [
          id,
          a.apiKey.projectId,
          sec?.id || null,
          reportDate,
          progressSummary,
          String(b.nextPlan || ''),
          cleanIssueText(b.issueNote),
          `api:${a.apiKey.id}`,
          now,
          now,
        ],
      );
      await auditAgentWrite(ctx, a, '新增', 'daily_report', id, `提交 ${reportDate} 标段速报`, { sectionCode: sec?.code || 'ALL' });
      await logAgentAccess(ctx, a, req, 'insights_brief_submit', 200);
      return { ok: true, traceId: a.traceId, data: { id, reportDate, sectionCode: sec?.code || null } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'insights_brief_submit', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '速报提交失败', a.traceId);
    }
    });
  });

  app.get('/api/agent/v1/health/audit', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    if (!a.access.sectionScopes.includes('ALL')) {
      await logAgentAccess(ctx, a, req, 'health', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '健康体检仅限全标段密钥调用', a.traceId);
    }
    const alerts = await summarizeProjectAlerts(ctx.db, a.apiKey.projectId, ['ALL']);
    await logAgentAccess(ctx, a, req, 'health', 200);
    return { ok: true, traceId: a.traceId, data: { overdueAlerts: alerts.overdue, totalAlerts: alerts.total } };
  });

  /* ---------------- Domain 4: execution RO ---------------- */

  app.get('/api/agent/v1/sync/changes', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { sinceUpdatedAt?: string; limit?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 500);
    const defaultSinceMs = Date.now() - 7 * 24 * 3600 * 1000;
    let sinceMs = defaultSinceMs;
    if (q.sinceUpdatedAt !== undefined && String(q.sinceUpdatedAt).trim() !== '' && String(q.sinceUpdatedAt).trim() !== '0') {
      const parsed = parseTimestampMs(q.sinceUpdatedAt);
      if (!Number.isFinite(parsed)) {
        await logAgentAccess(ctx, a, req, 'sync_changes', 400);
        return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'sinceUpdatedAt 参数格式非法（支持毫秒/秒时间戳、ISO-8601 或 YYYY-MM-DD）', a.traceId);
      }
      sinceMs = parsed;
    }

    const pid = a.apiKey.projectId;
    const [auditRows, unitRows, baselineRows, qtyLogRows, milestoneRows, planRows] = await Promise.all([
      ctx.db.query<Record<string, unknown>>(
        'SELECT id, action, resource_type, resource_id, summary, payload_json, created_at FROM audit_logs WHERE project_id = ?',
        [pid],
      ),
      ctx.db.query<Record<string, unknown>>(
        `SELECT u.id, u.code, u.section_id, u.current_stage, u.updated_at, s.code AS section_code
         FROM work_units u LEFT JOIN sections s ON s.id = u.section_id WHERE u.project_id = ?`,
        [pid],
      ),
      ctx.db.query<Record<string, unknown>>(
        `SELECT bl.id, bl.section_id, bl.completed_qty, bl.updated_at, s.code AS section_code, b.code AS boq_code
         FROM boq_section_baselines bl
         LEFT JOIN sections s ON s.id = bl.section_id
         LEFT JOIN boq_items b ON b.id = bl.boq_item_id
         WHERE bl.project_id = ?`,
        [pid],
      ),
      ctx.db.query<Record<string, unknown>>(
        `SELECT l.id, l.section_id, l.delta_qty, l.total_after, l.created_at, s.code AS section_code, b.code AS boq_code
         FROM qty_progress_logs l
         LEFT JOIN sections s ON s.id = l.section_id
         LEFT JOIN boq_items b ON b.id = l.boq_item_id
         WHERE l.project_id = ?`,
        [pid],
      ),
      ctx.db.query<Record<string, unknown>>(
        `SELECT m.id, m.section_id, m.dimension, m.target_percent, m.status, m.updated_at, s.code AS section_code
         FROM milestones m LEFT JOIN sections s ON s.id = m.section_id WHERE m.project_id = ?`,
        [pid],
      ),
      ctx.db.query<Record<string, unknown>>(
        `SELECT pb.id, pb.section_id, pb.name, pb.status, pb.updated_at, s.code AS section_code
         FROM plan_batches pb LEFT JOIN sections s ON s.id = pb.section_id
         WHERE pb.project_id = ? AND pb.status = 'active'`,
        [pid],
      ),
    ]);

    type CdcEvent = {
      changeType: 'CREATE' | 'UPDATE' | 'DELETE';
      objectType: string;
      recordId: string;
      businessCode: string;
      updatedAt: number;
      source: 'audit' | 'table_snapshot';
      payload: Record<string, unknown>;
    };

    const auditEvents: CdcEvent[] = [];
    const auditRecordIds = new Set<string>();
    const auditObjTimestamps = new Map<string, number[]>();
    let latestAuditTimestamp: number | null = null;

    for (const r of auditRows) {
      const ts = parseTimestampMs(r.created_at);
      if (!Number.isFinite(ts) || ts <= 0 || ts < sinceMs) continue;
      const payload = safeJsonParse<Record<string, unknown>>(r.payload_json, {});
      const recordId = String(r.resource_id || r.id || '');
      const objectType = String(r.resource_type || 'UNKNOWN').toUpperCase();
      const businessCode = String(payload.unitCode || payload.businessCode || payload.code || recordId);
      const actionStr = String(r.action || '');
      const changeType: CdcEvent['changeType'] =
        actionStr === '新增' ? 'CREATE' : actionStr === '删除' ? 'DELETE' : 'UPDATE';
      auditEvents.push({
        changeType,
        objectType,
        recordId,
        businessCode,
        updatedAt: ts,
        source: 'audit',
        payload: { ...payload, summary: String(r.summary || ''), action: actionStr },
      });
      if (recordId) auditRecordIds.add(recordId);
      const key = `${objectType}|${businessCode}`;
      const tsList = auditObjTimestamps.get(key) || [];
      tsList.push(ts);
      auditObjTimestamps.set(key, tsList);
      if (latestAuditTimestamp === null || ts > latestAuditTimestamp) latestAuditTimestamp = ts;
    }

    const derivedEvents: CdcEvent[] = [];
    let latestDerivedTimestamp: number | null = null;

    const pushDerived = (
      objectType: string,
      recordId: string,
      businessCode: string,
      rawTs: unknown,
      sectionId: string | null,
      payload: Record<string, unknown>,
    ) => {
      if (sectionId && !ctx.rbac.isSectionAllowed(a.access, sectionId)) return;
      const ts = parseTimestampMs(rawTs);
      // 严格排除从未更新过的历史记录（ts <= 0 或无效时间戳）
      if (!Number.isFinite(ts) || ts <= 0 || ts < sinceMs) return;
      if (auditRecordIds.has(recordId)) return;
      const key = `${objectType}|${businessCode}`;
      const matchedAuditTs = auditObjTimestamps.get(key);
      if (matchedAuditTs && matchedAuditTs.some((at) => Math.abs(at - ts) <= 60000)) return;
      derivedEvents.push({
        changeType: 'UPDATE',
        objectType,
        recordId,
        businessCode,
        updatedAt: ts,
        source: 'table_snapshot',
        payload,
      });
      if (latestDerivedTimestamp === null || ts > latestDerivedTimestamp) latestDerivedTimestamp = ts;
    };

    for (const u of unitRows) {
      pushDerived('WORK_UNIT', String(u.id), String(u.code || ''), u.updated_at, u.section_id ? String(u.section_id) : null, {
        sectionCode: String(u.section_code || ''),
        stage: String(u.current_stage || ''),
      });
    }
    for (const bl of baselineRows) {
      pushDerived('BOQ_BASELINE', String(bl.id), String(bl.boq_code || ''), bl.updated_at, bl.section_id ? String(bl.section_id) : null, {
        sectionCode: String(bl.section_code || ''),
        completedQty: toSafeNumber(bl.completed_qty),
      });
    }
    for (const ql of qtyLogRows) {
      pushDerived('QTY_PROGRESS_LOG', String(ql.id), String(ql.boq_code || ''), ql.created_at, ql.section_id ? String(ql.section_id) : null, {
        sectionCode: String(ql.section_code || ''),
        deltaQty: toSafeNumber(ql.delta_qty),
        totalAfter: toSafeNumber(ql.total_after),
      });
    }
    for (const m of milestoneRows) {
      pushDerived('MILESTONE', String(m.id), `${m.dimension}_${m.target_percent}`, m.updated_at, m.section_id ? String(m.section_id) : null, {
        sectionCode: String(m.section_code || ''),
        status: String(m.status || ''),
      });
    }
    for (const pb of planRows) {
      pushDerived('PLAN_BATCH', String(pb.id), String(pb.name || ''), pb.updated_at, pb.section_id ? String(pb.section_id) : null, {
        sectionCode: String(pb.section_code || ''),
        status: String(pb.status || ''),
      });
    }

    const merged = [...auditEvents, ...derivedEvents].sort((x, y) => {
      if (x.updatedAt !== y.updatedAt) return x.updatedAt - y.updatedAt;
      return compareCodepoint(x.recordId, y.recordId);
    });
    const hasMore = merged.length > limit;
    const events = merged.slice(0, limit);
    const sources: string[] = [];
    if (auditEvents.length > 0) sources.push('audit');
    if (derivedEvents.length > 0) sources.push('table_snapshot');
    const latestTimestamp = events.length ? events[events.length - 1].updatedAt : sinceMs;

    await logAgentAccess(ctx, a, req, 'sync_changes', 200);
    return {
      ok: true,
      traceId: a.traceId,
      data: {
        sinceUpdatedAt: sinceMs,
        latestTimestamp,
        totalAuditRows: auditRows.length,
        auditMatchedCount: auditEvents.length,
        derivedMatchedCount: derivedEvents.length,
        matchedCount: merged.length,
        hasMore,
        latestAuditTimestamp,
        latestDerivedTimestamp,
        sources,
        note: auditEvents.length === 0 && derivedEvents.length > 0 ? '审计表暂无窗口内记录，已自动通过业务表快照兜底返回变更。' : '',
        events,
      },
    };
  });

  app.get('/api/agent/v1/plan/items', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { batchId?: string; status?: string; sectionCode?: string; unitCode?: string };
    try {
      const sec = q.sectionCode ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, q.sectionCode) : null;
      const rows = await ctx.db.query<Record<string, unknown>>(
        `SELECT pi.*, pb.name AS batch_name, pb.status AS batch_status, s.code AS section_code
         FROM plan_items pi
         INNER JOIN plan_batches pb ON pb.id = pi.batch_id
         LEFT JOIN sections s ON s.id = pi.section_id
         WHERE pi.project_id = ?
         ORDER BY pb.updated_at DESC, pi.seq_order ASC
         LIMIT 500`,
        [a.apiKey.projectId],
      );
      const filtered = rows
        .filter((r) => ctx.rbac.isSectionAllowed(a.access, r.section_id ? String(r.section_id) : null))
        .filter((r) => !sec || String(r.section_id) === sec.id)
        .filter((r) => !q.batchId || String(r.batch_id) === q.batchId)
        .filter((r) => !q.status || String(r.batch_status) === q.status)
        .filter((r) => !q.unitCode || String(r.work_unit_code) === q.unitCode)
        .map((r) => ({
          id: String(r.id),
          batchId: String(r.batch_id),
          batchName: String(r.batch_name || ''),
          batchStatus: String(r.batch_status || ''),
          sectionCode: String(r.section_code || ''),
          workUnitId: r.work_unit_id ? String(r.work_unit_id) : null,
          workUnitCode: String(r.work_unit_code || ''),
          workUnitName: String(r.work_unit_name || ''),
          seqOrder: Number(r.seq_order || 0),
          plannedStartDate: formatDateOnly(r.planned_start_date),
          plannedEndDate: formatDateOnly(r.planned_end_date),
          plannedDays: Number(r.planned_days || 0),
          actualPct: toSafeNumber(r.actual_pct),
          remark: String(r.remark || ''),
        }));
      await logAgentAccess(ctx, a, req, 'plan', 200);
      return { ok: true, traceId: a.traceId, data: { total: filtered.length, items: filtered } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'plan', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '计划查询失败', a.traceId);
    }
  });

  app.get('/api/agent/v1/plan/items/:id', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { id } = req.params as { id: string };
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      `SELECT pi.*, pb.name AS batch_name, pb.status AS batch_status, s.code AS section_code
       FROM plan_items pi
       INNER JOIN plan_batches pb ON pb.id = pi.batch_id
       LEFT JOIN sections s ON s.id = pi.section_id
       WHERE pi.id = ? AND pi.project_id = ?`,
      [id, a.apiKey.projectId],
    );
    if (!row) {
      await logAgentAccess(ctx, a, req, 'plan', 404);
      return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '计划记录不存在', a.traceId);
    }
    if (row.section_id && !ctx.rbac.isSectionAllowed(a.access, String(row.section_id))) {
      await logAgentAccess(ctx, a, req, 'plan', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权访问非授权标段计划记录', a.traceId);
    }
    await logAgentAccess(ctx, a, req, 'plan', 200);
    return { ok: true, traceId: a.traceId, data: row };
  });

  app.get('/api/agent/v1/progress/units/:code/media', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { code } = req.params as { code: string };
    const unit = await ctx.db.queryOne<{ id: string; code: string; section_id: string | null }>(
      'SELECT id, code, section_id FROM work_units WHERE project_id = ? AND (id = ? OR code = ?) LIMIT 1',
      [a.apiKey.projectId, code, code],
    );
    if (!unit) {
      await logAgentAccess(ctx, a, req, 'media', 404);
      return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '作业单元不存在', a.traceId);
    }
    if (!ctx.rbac.isSectionAllowed(a.access, unit.section_id)) {
      await logAgentAccess(ctx, a, req, 'media', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权查看非授权标段影像', a.traceId);
    }
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT id, biz_type, stage_tag, file_name, mime_type, file_size, created_at
       FROM attachments WHERE project_id = ? AND biz_type = 'media' AND biz_id = ? ORDER BY created_at DESC`,
      [a.apiKey.projectId, unit.id],
    );
    await logAgentAccess(ctx, a, req, 'media', 200);
    return {
      ok: true,
      traceId: a.traceId,
      data: {
        unitCode: unit.code,
        items: rows.map((r) => ({ ...r, url: `/api/agent/v1/assets/${encodeURIComponent(String(r.id))}` })),
      },
    };
  });

  app.get('/api/agent/v1/ledgers/:resourceType', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { resourceType } = req.params as { resourceType: string };
    if (!ALLOWED_LEDGER_RESOURCES.has(resourceType)) {
      await logAgentAccess(ctx, a, req, 'ledger', 400);
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', `不支持的台账类型: ${resourceType}`, a.traceId);
    }
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT id, section_id, title, record_no, status, record_date, due_date, amount, work_unit_code, payload_json FROM ledger_records WHERE project_id = ? AND resource_type = ? ORDER BY created_at DESC LIMIT 200',
      [a.apiKey.projectId, resourceType],
    );
    const visible = rows.filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(a.access, String(r.section_id)));
    await logAgentAccess(ctx, a, req, 'ledger', 200);
    return { ok: true, traceId: a.traceId, data: visible };
  });

  app.get('/api/agent/v1/ledgers/:resourceType/:id', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { resourceType, id } = req.params as { resourceType: string; id: string };
    if (!ALLOWED_LEDGER_RESOURCES.has(resourceType)) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', `不支持的台账类型: ${resourceType}`, a.traceId);
    }
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM ledger_records WHERE project_id = ? AND resource_type = ? AND id = ?',
      [a.apiKey.projectId, resourceType, id],
    );
    if (!row) {
      await logAgentAccess(ctx, a, req, 'ledger', 404);
      return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '台账记录不存在', a.traceId);
    }
    if (row.section_id && !ctx.rbac.isSectionAllowed(a.access, String(row.section_id))) {
      await logAgentAccess(ctx, a, req, 'ledger', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权访问非授权标段台账', a.traceId);
    }
    await logAgentAccess(ctx, a, req, 'ledger', 200);
    return {
      ok: true,
      traceId: a.traceId,
      data: { ...row, payload: unwrapRecordFields(safeJsonParse<Record<string, unknown>>(row.payload_json, {})) },
    };
  });

  app.get('/api/agent/v1/settlement/summary', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { includePrepay?: string };
    const { settings } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
    const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };
    const prepay = await computeSectionPrepayMap(ctx, a.apiKey.projectId, rates, a.access.sectionScopes);
    const months = await ctx.db.query<Record<string, unknown>>(
      `SELECT sm.*, s.code AS section_code, s.name AS section_name
       FROM settlement_months sm
       INNER JOIN sections s ON s.id = sm.section_id
       WHERE sm.project_id = ?
       ORDER BY sm.month DESC`,
      [a.apiKey.projectId],
    );
    const visibleMonths = months.filter((m) => ctx.rbac.isSectionAllowed(a.access, String(m.section_id)));
    await logAgentAccess(ctx, a, req, 'settlement', 200);
    return {
      ok: true,
      traceId: a.traceId,
      data: {
        prepay: q.includePrepay === 'false' ? undefined : prepay,
        rates,
        months: visibleMonths,
      },
    };
  });

  app.get('/api/agent/v1/settlement/estimate', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { sectionCode?: string; seg?: string };
    try {
      const sec = q.sectionCode || q.seg
        ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, q.sectionCode || q.seg)
        : null;
      const { settings } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
      const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };
      const prepayMap = await computeSectionPrepayMap(ctx, a.apiKey.projectId, rates, a.access.sectionScopes);
      const units = await ctx.db.query<{
        id: string; code: string; section_id: string | null; current_stage: string;
        estimated_amount: number; stage_dates_json: string; is_settled: number;
      }>(
        'SELECT id, code, section_id, current_stage, estimated_amount, stage_dates_json, is_settled FROM work_units WHERE project_id = ? AND is_settled = 0',
        [a.apiKey.projectId],
      );
      const eligibleStages = new Set(['已验收', '已竣工']);
      const grouped = new Map<string, { sectionId: string; unitCount: number; qtyAmount: number; missingAcceptDate: number }>();
      for (const u of units) {
        if (!u.section_id || !ctx.rbac.isSectionAllowed(a.access, u.section_id)) continue;
        if (sec && u.section_id !== sec.id) continue;
        if (!eligibleStages.has(u.current_stage)) continue;
        const dates = safeJsonParse<Record<string, string>>(u.stage_dates_json, {});
        const cur = grouped.get(u.section_id) || { sectionId: u.section_id, unitCount: 0, qtyAmount: 0, missingAcceptDate: 0 };
        cur.unitCount += 1;
        cur.qtyAmount = round2(cur.qtyAmount + toSafeNumber(u.estimated_amount));
        if (!dates['已验收']) cur.missingAcceptDate += 1;
        grouped.set(u.section_id, cur);
      }
      const estimates = Array.from(grouped.values()).map((g) => {
        const pre = prepayMap[g.sectionId];
        const pay = computeSettlementPayment(g.qtyAmount, 0, pre?.balance ?? 0, rates);
        return {
          sectionId: g.sectionId,
          sectionCode: pre?.sectionCode || '',
          sectionName: pre?.sectionName || '',
          eligibleUnitCount: g.unitCount,
          missingAcceptDate: g.missingAcceptDate,
          ...pay,
        };
      });
      await logAgentAccess(ctx, a, req, 'settlement_estimate', 200);
      return { ok: true, traceId: a.traceId, data: { estimates, rates } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'settlement_estimate', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '结算预估失败', a.traceId);
    }
  });

  app.get('/api/agent/v1/settlement/months/:id', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { id } = req.params as { id: string };
    const month = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM settlement_months WHERE id = ? AND project_id = ?',
      [id, a.apiKey.projectId],
    );
    if (!month) {
      await logAgentAccess(ctx, a, req, 'settlement', 404);
      return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '结算单不存在', a.traceId);
    }
    if (!ctx.rbac.isSectionAllowed(a.access, String(month.section_id))) {
      await logAgentAccess(ctx, a, req, 'settlement', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权查看非授权标段结算单', a.traceId);
    }
    const items = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM settlement_items WHERE project_id = ? AND settlement_month_id = ?',
      [a.apiKey.projectId, id],
    );
    await logAgentAccess(ctx, a, req, 'settlement', 200);
    return { ok: true, traceId: a.traceId, data: { month, items } };
  });

  app.get('/api/agent/v1/changes', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT l.*, s.code AS section_code, s.name AS section_name
       FROM ledger_records l LEFT JOIN sections s ON s.id = l.section_id
       WHERE l.project_id = ? AND l.resource_type = 'changes'
       ORDER BY l.created_at DESC LIMIT 200`,
      [a.apiKey.projectId],
    );
    const visible = rows
      .filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(a.access, String(r.section_id)))
      .map((r) => ({ ...r, payload: safeJsonParse(r.payload_json, {}) }));
    await logAgentAccess(ctx, a, req, 'changes', 200);
    return { ok: true, traceId: a.traceId, data: { total: visible.length, items: visible } };
  });

  // 静态路径 /changes/summary 必须在通配 /changes/:id 之前注册
  app.get('/api/agent/v1/changes/summary', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT l.section_id, l.status, l.amount, l.work_unit_code, s.code AS section_code
       FROM ledger_records l LEFT JOIN sections s ON s.id = l.section_id
       WHERE l.project_id = ? AND l.resource_type = 'changes'`,
      [a.apiKey.projectId],
    );
    const visible = rows.filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(a.access, String(r.section_id)));
    const allUnits = new Set<string>();
    const bySectionMap = new Map<string, { sectionCode: string; count: number; totalAmount: number; unitSet: Set<string> }>();
    let totalAmount = 0;
    for (const r of visible) {
      const sc = String(r.section_code || '未分配');
      const amt = toSafeNumber(r.amount);
      totalAmount = round2(totalAmount + amt);
      const cur = bySectionMap.get(sc) || { sectionCode: sc, count: 0, totalAmount: 0, unitSet: new Set<string>() };
      cur.count += 1;
      cur.totalAmount = round2(cur.totalAmount + amt);
      if (r.work_unit_code) {
        const ucode = String(r.work_unit_code);
        cur.unitSet.add(ucode);
        allUnits.add(ucode);
      }
      bySectionMap.set(sc, cur);
    }
    await logAgentAccess(ctx, a, req, 'changes_summary', 200);
    return {
      ok: true,
      traceId: a.traceId,
      data: {
        totalChanges: visible.length,
        totalAmount,
        unitCount: allUnits.size,
        bySection: Array.from(bySectionMap.values()).map((s) => ({
          sectionCode: s.sectionCode,
          count: s.count,
          totalAmount: s.totalAmount,
          unitCount: s.unitSet.size,
        })),
      },
    };
  });

  app.get('/api/agent/v1/changes/:id', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { id } = req.params as { id: string };
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      `SELECT * FROM ledger_records WHERE id = ? AND project_id = ? AND resource_type = 'changes'`,
      [id, a.apiKey.projectId],
    );
    if (!row) {
      await logAgentAccess(ctx, a, req, 'changes', 404);
      return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '工程变更单不存在', a.traceId);
    }
    if (row.section_id && !ctx.rbac.isSectionAllowed(a.access, String(row.section_id))) {
      await logAgentAccess(ctx, a, req, 'changes', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权访问非授权标段变更单', a.traceId);
    }
    await logAgentAccess(ctx, a, req, 'changes', 200);
    return { ok: true, traceId: a.traceId, data: { ...row, payload: safeJsonParse(row.payload_json, {}) } };
  });

  /* ---------------- Domain 4: execution RW ---------------- */

  async function applySingleUnitUpdate(
    a: AgentAuthContext,
    unitKey: string,
    patch: { targetStage?: string; stageDate?: string; remark?: string; issue?: string; clearIssue?: boolean; allowRollback?: boolean; force?: boolean },
  ) {
    const unit = await ctx.db.queryOne<{
      id: string; code: string; name: string; section_id: string | null; current_stage: string; stage_dates_json: string;
    }>(
      'SELECT id, code, name, section_id, current_stage, stage_dates_json FROM work_units WHERE project_id = ? AND (id = ? OR code = ?) LIMIT 1',
      [a.apiKey.projectId, unitKey, unitKey],
    );
    if (!unit) throw Object.assign(new Error(`作业单元不存在: ${unitKey}`), { statusCode: 404, code: 'RECORD_NOT_FOUND' });
    if (!ctx.rbac.isSectionAllowed(a.access, unit.section_id)) {
      throw Object.assign(new Error(`无权更新非授权标段单元: ${unit.code}`), { statusCode: 403, code: 'FORBIDDEN_SCOPE' });
    }
    const now = nowIsoTimestamp();
    const dates = safeJsonParse<Record<string, string>>(unit.stage_dates_json, {});
    const targetStage = patch.targetStage ? String(patch.targetStage).trim() : unit.current_stage;
    let isRollback = false;
    if (patch.targetStage && targetStage !== unit.current_stage) {
      const { settings } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
      const stages = settings.stageConfig?.stages || [];
      const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];
      const curIdx = stages.indexOf(unit.current_stage);
      const targetIdx = stages.indexOf(targetStage);
      isRollback =
        (curIdx >= 0 && targetIdx >= 0 && targetIdx < curIdx) ||
        (isUnitCompleted(unit.current_stage, completedStages) && !isUnitCompleted(targetStage, completedStages));
      if (isRollback && !(patch.allowRollback || patch.force)) {
        throw Object.assign(
          new Error(`禁止将作业单元 ${unit.code} 从「${unit.current_stage}」回退至「${targetStage}」；如确需回退请显式传入 allowRollback: true`),
          { statusCode: 400, code: 'INVALID_TRANSITION' },
        );
      }
      dates[targetStage] = patch.stageDate || todayDate();
      await ctx.db.run(
        'UPDATE work_units SET current_stage = ?, stage_dates_json = ?, updated_at = ? WHERE id = ?',
        [targetStage, JSON.stringify(dates), now, unit.id],
      );
      await ctx.db.run(
        `INSERT INTO unit_progress_logs (id, project_id, work_unit_id, from_stage, to_stage, is_reset, team_name, remark, operator_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'Agent API', ?, ?, ?)`,
        [crypto.randomUUID(), a.apiKey.projectId, unit.id, unit.current_stage, targetStage, isRollback ? 1 : 0, patch.remark || '', `api:${a.apiKey.id}`, now],
      );
    }
    if (patch.clearIssue) {
      await ctx.db.run(
        `UPDATE unit_issues SET status = '已闭环', closed_at = ?, updated_at = ? WHERE project_id = ? AND (work_unit_id = ? OR work_unit_code = ?) AND status <> '已闭环'`,
        [now, now, a.apiKey.projectId, unit.id, unit.code],
      );
    } else if (patch.issue && !isPlaceholderIssue(patch.issue)) {
      await ctx.db.run(
        `INSERT INTO unit_issues (id, project_id, section_id, work_unit_id, work_unit_code, work_unit_name, category, severity, title, description, owner_party, status, resolution, reported_by, closed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '现场协调', '中', ?, '', '', '待处理', '', ?, '', ?, ?)`,
        [crypto.randomUUID(), a.apiKey.projectId, unit.section_id, unit.id, unit.code, unit.name, cleanIssueText(patch.issue), `api:${a.apiKey.id}`, now, now],
      );
    }
    if (unit.section_id && patch.targetStage) {
      await syncMilestonesInternal(ctx, a.apiKey.projectId, [unit.section_id]);
    }
    await auditAgentWrite(
      ctx,
      a,
      '修改',
      'work_unit',
      unit.id,
      `更新作业单元 ${unit.code} 阶段 ${unit.current_stage} -> ${targetStage}${isRollback ? ' [显式回退 allowRollback]' : ''}`,
      {
        unitCode: unit.code,
        fromStage: unit.current_stage,
        toStage: targetStage,
        isRollback,
      },
    );
    return { code: unit.code, fromStage: unit.current_stage, toStage: targetStage, isRollback };
  }

  app.post('/api/agent/v1/progress/units/update', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const b = (req.body || {}) as { items?: Array<Record<string, unknown>> } & Record<string, unknown>;
    const rawItems = Array.isArray(b.items) ? b.items : [b];
    if (!rawItems.length) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'items 不能为空', a.traceId);
    try {
      const results = [];
      for (const it of rawItems) {
        const key = String(it.unitId || it.unitCode || it.code || '').trim();
        if (!key) throw Object.assign(new Error('缺少 unitCode / unitId'), { statusCode: 400, code: 'VALIDATION_FAILED' });
        results.push(
          await applySingleUnitUpdate(a, key, {
            targetStage: it.targetStage ? String(it.targetStage) : it.stage ? String(it.stage) : undefined,
            stageDate: it.stageDate ? String(it.stageDate) : undefined,
            remark: it.remark ? String(it.remark) : undefined,
            issue: it.issue ? String(it.issue) : undefined,
            clearIssue: Boolean(it.clearIssue),
            allowRollback: Boolean(it.allowRollback || it.force),
          }),
        );
      }
      await logAgentAccess(ctx, a, req, 'progress_update', 200);
      return { ok: true, traceId: a.traceId, data: { updated: results.length, items: results } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'progress_update', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '进度更新失败', a.traceId);
    }
  });

  app.patch('/api/agent/v1/progress/units/:code', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const { code } = req.params as { code: string };
    const b = (req.body || {}) as Record<string, unknown>;
    try {
      const result = await applySingleUnitUpdate(a, code, {
        targetStage: b.targetStage ? String(b.targetStage) : b.stage ? String(b.stage) : undefined,
        stageDate: b.stageDate ? String(b.stageDate) : undefined,
        remark: b.remark ? String(b.remark) : undefined,
        issue: b.issue ? String(b.issue) : undefined,
        clearIssue: Boolean(b.clearIssue),
        allowRollback: Boolean(b.allowRollback || b.force),
      });
      await logAgentAccess(ctx, a, req, 'progress_patch', 200);
      return { ok: true, traceId: a.traceId, data: result };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'progress_patch', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '进度更新失败', a.traceId);
    }
  });

  app.post('/api/agent/v1/progress/qty/report', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    return executeWithIdempotency(a, req, reply, async () => {
    const b = (req.body || {}) as { baselineId?: string; deltaQty?: number; reportDate?: string; remark?: string };
    const delta = round2(toSafeNumber(b.deltaQty));
    if (!b.baselineId || delta === 0) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'baselineId 与非零 deltaQty 不能为空', a.traceId);
    }
    const bl = await ctx.db.queryOne<{ id: string; section_id: string; boq_item_id: string; completed_qty: number }>(
      'SELECT id, section_id, boq_item_id, completed_qty FROM boq_section_baselines WHERE id = ? AND project_id = ?',
      [b.baselineId, a.apiKey.projectId],
    );
    if (!bl) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '工程量基线记录不存在', a.traceId);
    if (!ctx.rbac.isSectionAllowed(a.access, bl.section_id)) {
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权填报非授权标段工程量', a.traceId);
    }
    const totalAfter = round2(Math.max(bl.completed_qty + delta, 0));
    const now = nowIsoTimestamp();
    await ctx.db.transaction(async (tx) => {
      await tx.run('UPDATE boq_section_baselines SET completed_qty = ?, updated_at = ? WHERE id = ?', [totalAfter, now, bl.id]);
      await tx.run(
        `INSERT INTO qty_progress_logs (id, project_id, baseline_id, section_id, boq_item_id, delta_qty, total_after, report_date, remark, operator_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [crypto.randomUUID(), a.apiKey.projectId, bl.id, bl.section_id, bl.boq_item_id, delta, totalAfter, b.reportDate || todayDate(), b.remark || '', `api:${a.apiKey.id}`, now],
      );
    });
    await syncMilestonesInternal(ctx, a.apiKey.projectId, [bl.section_id]);
    await auditAgentWrite(ctx, a, '修改', 'boq_baseline', bl.id, `工程量填报 delta=${delta}, total=${totalAfter}`);
    await logAgentAccess(ctx, a, req, 'qty_report', 200);
    return { ok: true, traceId: a.traceId, data: { baselineId: bl.id, totalAfter } };
    });
  });

  app.post('/api/agent/v1/progress/units/:code/media', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const { code } = req.params as { code: string };
    const unit = await ctx.db.queryOne<{ id: string; code: string; section_id: string | null }>(
      'SELECT id, code, section_id FROM work_units WHERE project_id = ? AND (id = ? OR code = ?) LIMIT 1',
      [a.apiKey.projectId, code, code],
    );
    if (!unit) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '作业单元不存在', a.traceId);
    if (!ctx.rbac.isSectionAllowed(a.access, unit.section_id)) {
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权操作非授权标段影像', a.traceId);
    }
    const b = (req.body || {}) as { fileName?: string; mimeType?: string; contentBase64?: string; stageTag?: string };
    const fileName = String(b.fileName || `media_${Date.now()}.png`).trim();
    const ext = path.extname(fileName).toLowerCase();
    if (!ALLOWED_UPLOAD_EXT.has(ext)) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', `不支持的文件扩展名: ${ext}`, a.traceId);
    }
    const buf = b.contentBase64 ? Buffer.from(String(b.contentBase64), 'base64') : Buffer.alloc(0);
    if (!buf.length || buf.length > 4 * 1024 * 1024) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', '影像内容不能为空且不超过 4MB', a.traceId);
    }
    const stored = await ctx.storage.putObject(a.apiKey.projectId, 'media', fileName, buf, b.mimeType || 'application/octet-stream');
    const id = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO attachments (id, project_id, section_id, biz_type, biz_id, stage_tag, file_name, mime_type, file_size, storage_driver, storage_key, uploaded_by, created_at)
       VALUES (?, ?, ?, 'media', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, a.apiKey.projectId, unit.section_id, unit.id, String(b.stageTag || ''), fileName, String(b.mimeType || 'application/octet-stream'), stored.size, stored.driver, stored.storageKey, `api:${a.apiKey.id}`, nowIsoTimestamp()],
    );
    await auditAgentWrite(ctx, a, '新增', 'media', id, `登记单元 ${unit.code} 影像 ${fileName}`, { unitCode: unit.code });
    await logAgentAccess(ctx, a, req, 'media_upload', 200);
    return { ok: true, traceId: a.traceId, data: { mediaId: id, fileToken: id, fileName, size: stored.size } };
  });

  app.delete('/api/agent/v1/progress/units/:code/media/:mediaId', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const { code, mediaId } = req.params as { code: string; mediaId: string };
    const unit = await ctx.db.queryOne<{ id: string; code: string; section_id: string | null }>(
      'SELECT id, code, section_id FROM work_units WHERE project_id = ? AND (id = ? OR code = ?) LIMIT 1',
      [a.apiKey.projectId, code, code],
    );
    if (!unit) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '作业单元不存在', a.traceId);
    if (!ctx.rbac.isSectionAllowed(a.access, unit.section_id)) {
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权删除非授权标段影像', a.traceId);
    }
    const att = await ctx.db.queryOne<{ id: string; storage_driver: string; storage_key: string }>(
      `SELECT id, storage_driver, storage_key FROM attachments WHERE id = ? AND project_id = ? AND biz_type = 'media' AND biz_id = ?`,
      [mediaId, a.apiKey.projectId, unit.id],
    );
    if (!att) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '影像附件不存在', a.traceId);
    await ctx.storage.deleteObject(att.storage_driver as 'local' | 's3', att.storage_key);
    await ctx.db.run('DELETE FROM attachments WHERE id = ? AND project_id = ?', [att.id, a.apiKey.projectId]);
    await auditAgentWrite(ctx, a, '删除', 'media', att.id, `删除单元 ${unit.code} 影像附件 ${att.id}`, { unitCode: unit.code });
    await logAgentAccess(ctx, a, req, 'media_delete', 200);
    return { ok: true, traceId: a.traceId, data: { deleted: true, mediaId: att.id } };
  });

  app.post('/api/agent/v1/plan/items', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    return executeWithIdempotency(a, req, reply, async () => {
    const b = (req.body || {}) as Record<string, unknown>;
    const batchId = String(b.batchId || '').trim();
    if (!batchId) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'batchId 不能为空', a.traceId);
    const batch = await ctx.db.queryOne<{ id: string; section_id: string }>(
      'SELECT id, section_id FROM plan_batches WHERE id = ? AND project_id = ?',
      [batchId, a.apiKey.projectId],
    );
    if (!batch) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '计划批次不存在', a.traceId);
    if (!ctx.rbac.isSectionAllowed(a.access, batch.section_id)) {
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权写入非授权标段计划', a.traceId);
    }
    const id = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO plan_items (id, project_id, batch_id, section_id, work_unit_id, work_unit_code, work_unit_name, seq_order, planned_start_date, planned_end_date, planned_days, remark)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, a.apiKey.projectId, batch.id, batch.section_id, b.workUnitId || null, String(b.workUnitCode || ''), String(b.workUnitName || ''), Number(b.seqOrder || 0), String(b.plannedStartDate || ''), String(b.plannedEndDate || ''), Number(b.plannedDays || 0), String(b.remark || '')],
    );
    await auditAgentWrite(ctx, a, '新增', 'plan_item', id, `新增计划排程明细 ${String(b.workUnitCode || id)}`);
    await logAgentAccess(ctx, a, req, 'plan_create', 200);
    return { ok: true, traceId: a.traceId, data: { id } };
    });
  });

  app.post('/api/agent/v1/plan/items/batch', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    return executeWithIdempotency(a, req, reply, async () => {
    const b = (req.body || {}) as { batchId?: string; items?: Array<Record<string, unknown>> };
    const batchId = String(b.batchId || '').trim();
    const items = Array.isArray(b.items) ? b.items : [];
    if (!batchId || !items.length) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'batchId 与 items 不能为空', a.traceId);
    const batch = await ctx.db.queryOne<{ id: string; section_id: string }>(
      'SELECT id, section_id FROM plan_batches WHERE id = ? AND project_id = ?',
      [batchId, a.apiKey.projectId],
    );
    if (!batch) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '计划批次不存在', a.traceId);
    if (!ctx.rbac.isSectionAllowed(a.access, batch.section_id)) {
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权写入非授权标段计划', a.traceId);
    }
    const ids: string[] = [];
    for (const it of items) {
      const id = crypto.randomUUID();
      ids.push(id);
      await ctx.db.run(
        `INSERT INTO plan_items (id, project_id, batch_id, section_id, work_unit_id, work_unit_code, work_unit_name, seq_order, planned_start_date, planned_end_date, planned_days, remark)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, a.apiKey.projectId, batch.id, batch.section_id, it.workUnitId || null, String(it.workUnitCode || ''), String(it.workUnitName || ''), Number(it.seqOrder || 0), String(it.plannedStartDate || ''), String(it.plannedEndDate || ''), Number(it.plannedDays || 0), String(it.remark || '')],
      );
    }
    await auditAgentWrite(ctx, a, '新增', 'plan_item', batch.id, `批量录入 ${ids.length} 条计划明细`);
    await logAgentAccess(ctx, a, req, 'plan_batch', 200);
    return { ok: true, traceId: a.traceId, data: { inserted: ids.length, ids } };
    });
  });

  app.patch('/api/agent/v1/plan/items/:id', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const { id } = req.params as { id: string };
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM plan_items WHERE id = ? AND project_id = ?',
      [id, a.apiKey.projectId],
    );
    if (!row) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '计划记录不存在', a.traceId);
    if (row.section_id && !ctx.rbac.isSectionAllowed(a.access, String(row.section_id))) {
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权修改非授权标段计划记录', a.traceId);
    }
    const b = (req.body || {}) as Record<string, unknown>;
    await ctx.db.run(
      `UPDATE plan_items SET planned_start_date = ?, planned_end_date = ?, planned_days = ?, actual_pct = ?, remark = ? WHERE id = ? AND project_id = ?`,
      [
        b.plannedStartDate !== undefined ? String(b.plannedStartDate) : String(row.planned_start_date || ''),
        b.plannedEndDate !== undefined ? String(b.plannedEndDate) : String(row.planned_end_date || ''),
        b.plannedDays !== undefined ? Number(b.plannedDays) : Number(row.planned_days || 0),
        b.actualPct !== undefined ? Number(b.actualPct) : Number(row.actual_pct || 0),
        b.remark !== undefined ? String(b.remark) : String(row.remark || ''),
        id,
        a.apiKey.projectId,
      ],
    );
    await auditAgentWrite(ctx, a, '修改', 'plan_item', id, `更新计划明细 ${id}`);
    await logAgentAccess(ctx, a, req, 'plan_patch', 200);
    return { ok: true, traceId: a.traceId, data: { id, updated: true } };
  });

  app.post('/api/agent/v1/ledgers/:resourceType', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    return executeWithIdempotency(a, req, reply, async () => {
    const { resourceType } = req.params as { resourceType: string };
    if (!ALLOWED_LEDGER_RESOURCES.has(resourceType)) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', `不支持的台账类型: ${resourceType}`, a.traceId);
    }
    const b = (req.body || {}) as Record<string, unknown>;
    const title = String(b.title || '').trim();
    if (!title) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'title 不能为空', a.traceId);
    let sectionId: string | null = null;
    try {
      const sec = await resolveSectionScope(
        ctx,
        a.apiKey.projectId,
        a.access,
        String(b.sectionCode || b.sectionId || ''),
      );
      sectionId = sec ? sec.id : null;
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'ledger', e.statusCode || 403);
      return sendAgentError(reply, e.statusCode || 403, e.code || 'FORBIDDEN_SCOPE', e.message || '无权写入非授权标段台账', a.traceId);
    }
    if (!sectionId && !a.access.sectionScopes.includes('ALL')) {
      await logAgentAccess(ctx, a, req, 'ledger', 403);
      return sendAgentError(
        reply,
        403,
        'FORBIDDEN_SCOPE',
        '非全标段密钥写入台账时必须指定已授权的 sectionCode 或 sectionId，禁止写入全项目公共台账',
        a.traceId,
      );
    }
    const id = crypto.randomUUID();
    const now = nowIsoTimestamp();
    await ctx.db.run(
      `INSERT INTO ledger_records (id, project_id, section_id, resource_type, title, record_no, status, record_date, due_date, amount, work_unit_code, payload_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, a.apiKey.projectId, sectionId, resourceType, title, String(b.recordNo || ''), String(b.status || '有效'), String(b.recordDate || todayDate()), String(b.dueDate || ''), toSafeNumber(b.amount), String(b.workUnitCode || ''), JSON.stringify(b.payload || {}), `api:${a.apiKey.id}`, now, now],
    );
    await auditAgentWrite(ctx, a, '新增', resourceType, id, `新增台账记录「${title}」`);
    await logAgentAccess(ctx, a, req, 'ledger', 200);
    return { ok: true, traceId: a.traceId, data: { id, sectionId } };
    });
  });

  app.post('/api/agent/v1/ledgers/:resourceType/batch', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    return executeWithIdempotency(a, req, reply, async () => {
    const { resourceType } = req.params as { resourceType: string };
    if (!ALLOWED_LEDGER_RESOURCES.has(resourceType)) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', `不支持的台账类型: ${resourceType}`, a.traceId);
    }
    const b = (req.body || {}) as { items?: Array<Record<string, unknown>> };
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'items 不能为空', a.traceId);

    // 先统一完成全部项的必填与标段权限校验，杜绝部分脏写
    const prepared: Array<{ item: Record<string, unknown>; title: string; sectionId: string | null }> = [];
    for (const it of items) {
      const title = String(it.title || '').trim();
      if (!title) return sendAgentError(reply, 400, 'VALIDATION_FAILED', '每条台账记录 title 不能为空', a.traceId);
      let sectionId: string | null = null;
      try {
        const sec = await resolveSectionScope(
          ctx,
          a.apiKey.projectId,
          a.access,
          String(it.sectionCode || it.sectionId || ''),
        );
        sectionId = sec ? sec.id : null;
      } catch (err) {
        const e = err as { statusCode?: number; code?: string; message?: string };
        await logAgentAccess(ctx, a, req, 'ledger_batch', e.statusCode || 403);
        return sendAgentError(reply, e.statusCode || 403, e.code || 'FORBIDDEN_SCOPE', e.message || '无权写入非授权标段台账', a.traceId);
      }
      if (!sectionId && !a.access.sectionScopes.includes('ALL')) {
        await logAgentAccess(ctx, a, req, 'ledger_batch', 403);
        return sendAgentError(
          reply,
          403,
          'FORBIDDEN_SCOPE',
          '非全标段密钥批量写入台账时必须指定已授权的 sectionCode 或 sectionId，禁止写入全项目公共台账',
          a.traceId,
        );
      }
      prepared.push({ item: it, title, sectionId });
    }

    const ids: string[] = [];
    const now = nowIsoTimestamp();
    await ctx.db.transaction(async (tx) => {
      for (const { item: it, title, sectionId } of prepared) {
        const id = crypto.randomUUID();
        ids.push(id);
        await tx.run(
          `INSERT INTO ledger_records (id, project_id, section_id, resource_type, title, record_no, status, record_date, due_date, amount, work_unit_code, payload_json, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, a.apiKey.projectId, sectionId, resourceType, title, String(it.recordNo || ''), String(it.status || '有效'), String(it.recordDate || todayDate()), String(it.dueDate || ''), toSafeNumber(it.amount), String(it.workUnitCode || ''), JSON.stringify(it.payload || {}), `api:${a.apiKey.id}`, now, now],
        );
      }
    });
    await auditAgentWrite(ctx, a, '新增', resourceType, ids[0], `批量新增 ${ids.length} 条台账记录`);
    await logAgentAccess(ctx, a, req, 'ledger_batch', 200);
    return { ok: true, traceId: a.traceId, data: { inserted: ids.length, ids } };
    });
  });

  async function handleLedgerUpdate(req: FastifyRequest, reply: FastifyReply) {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const { resourceType, id } = req.params as { resourceType: string; id: string };
    if (!ALLOWED_LEDGER_RESOURCES.has(resourceType)) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', `不支持的台账类型: ${resourceType}`, a.traceId);
    }
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM ledger_records WHERE id = ? AND project_id = ? AND resource_type = ?',
      [id, a.apiKey.projectId, resourceType],
    );
    if (!row) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '台账记录不存在', a.traceId);
    if (
      (!row.section_id && !a.access.sectionScopes.includes('ALL')) ||
      (row.section_id && !ctx.rbac.isSectionAllowed(a.access, String(row.section_id)))
    ) {
      await logAgentAccess(ctx, a, req, 'ledger_update', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权修改非授权标段或全项目公共台账', a.traceId);
    }
    const b = (req.body || {}) as Record<string, unknown>;
    const mergedPayload = b.payload && typeof b.payload === 'object'
      ? { ...safeJsonParse<Record<string, unknown>>(row.payload_json, {}), ...(b.payload as Record<string, unknown>) }
      : safeJsonParse<Record<string, unknown>>(row.payload_json, {});
    await ctx.db.run(
      `UPDATE ledger_records SET title = ?, status = ?, record_date = ?, due_date = ?, amount = ?, payload_json = ?, updated_at = ? WHERE id = ? AND project_id = ?`,
      [
        b.title !== undefined ? String(b.title) : String(row.title || ''),
        b.status !== undefined ? String(b.status) : String(row.status || ''),
        b.recordDate !== undefined ? String(b.recordDate) : String(row.record_date || ''),
        b.dueDate !== undefined ? String(b.dueDate) : String(row.due_date || ''),
        b.amount !== undefined ? toSafeNumber(b.amount) : toSafeNumber(row.amount),
        JSON.stringify(mergedPayload),
        nowIsoTimestamp(),
        id,
        a.apiKey.projectId,
      ],
    );
    await auditAgentWrite(ctx, a, '修改', resourceType, id, `更新台账记录 ${id}`);
    await logAgentAccess(ctx, a, req, 'ledger_update', 200);
    return { ok: true, traceId: a.traceId, data: { id, updated: true } };
  }

  app.patch('/api/agent/v1/ledgers/:resourceType/:id', handleLedgerUpdate);
  app.put('/api/agent/v1/ledgers/:resourceType/:id', handleLedgerUpdate);

  app.post('/api/agent/v1/settlement/verify', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const b = (req.body || {}) as {
      sectionId?: string; sectionCode?: string; month?: string;
      items?: Array<{ boqCode?: string; unitPrice?: number; quantity?: number; declaredAmount?: number }>;
    };
    try {
      const sec = await resolveSectionScope(ctx, a.apiKey.projectId, a.access, b.sectionCode || b.sectionId);
      if (!sec || !b.month || !Array.isArray(b.items) || !b.items.length) {
        return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'sectionCode/sectionId、month 与 items 不能为空', a.traceId);
      }
      const baselines = await ctx.db.query<{ boq_code: string; unit_price: number }>(
        `SELECT bi.code AS boq_code, bl.unit_price FROM boq_section_baselines bl INNER JOIN boq_items bi ON bi.id = bl.boq_item_id WHERE bl.project_id = ? AND bl.section_id = ?`,
        [a.apiKey.projectId, sec.id],
      );
      const blMap = new Map(baselines.map((x) => [String(x.boq_code).trim(), toSafeNumber(x.unit_price)]));
      let errorCount = 0;
      const rows = b.items.map((it, idx) => {
        const code = String(it.boqCode || '').trim();
        const price = round2(toSafeNumber(it.unitPrice));
        const qty = toSafeNumber(it.quantity);
        const computed = round2(price * qty);
        const expectedPrice = code && blMap.has(code) ? blMap.get(code)! : null;
        const errs: string[] = [];
        if (qty <= 0) errs.push('数量必须大于 0');
        if (expectedPrice !== null && Math.abs(price - expectedPrice) > 0.01) errs.push(`单价不符(期望 ${expectedPrice})`);
        if (it.declaredAmount !== undefined && Math.abs(toSafeNumber(it.declaredAmount) - computed) > 0.01) errs.push('合价勾稽不符');
        if (errs.length) errorCount += 1;
        return { rowIndex: idx + 1, boqCode: code, unitPrice: price, expectedPrice, quantity: qty, computedAmount: computed, errors: errs };
      });
      await logAgentAccess(ctx, a, req, 'settlement_verify', 200);
      return { ok: true, traceId: a.traceId, data: { ok: errorCount === 0, errorCount, totalRows: rows.length, rows, note: '仅核验不直接入账' } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '核验失败', a.traceId);
    }
  });

  app.post('/api/agent/v1/changes/assess', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const b = (req.body || {}) as { sectionId?: string; sectionCode?: string; items?: ChangeAssessItemInput[] };
    try {
      const sec = b.sectionCode || b.sectionId
        ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, b.sectionCode || b.sectionId)
        : null;
      const items = Array.isArray(b.items) ? b.items : [];
      if (!items.length) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'items 不能为空', a.traceId);
      const boqs = await ctx.db.query<{ code: string; name: string; unit_price: number }>(
        'SELECT code, name, unit_price FROM boq_items WHERE project_id = ?',
        [a.apiKey.projectId],
      );
      const boqMap = new Map(boqs.map((x) => [String(x.code), x]));
      let netAmount = 0;
      const assessed = items.map((it, idx) => {
        const ref = it.boqCode ? boqMap.get(String(it.boqCode)) : undefined;
        const unitPrice = ref && ref.unit_price > 0 ? round2(ref.unit_price) : round2(toSafeNumber(it.unitPrice));
        const deltaQty = toSafeNumber(it.deltaQty);
        const amount = round2(unitPrice * deltaQty);
        netAmount = round2(netAmount + amount);
        return { rowIndex: idx + 1, boqCode: String(it.boqCode || ''), name: ref?.name || it.name || '', unitPrice, deltaQty, amount };
      });
      await logAgentAccess(ctx, a, req, 'changes_assess', 200);
      return { ok: true, traceId: a.traceId, data: { sectionCode: sec?.code || null, netAmount, items: assessed } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '变更测算失败', a.traceId);
    }
  });

  app.post('/api/agent/v1/changes/commit', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    return executeWithIdempotency(a, req, reply, async () => {
    const b = (req.body || {}) as Record<string, unknown>;
    const title = String(b.title || '').trim();
    if (!title) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'title 不能为空', a.traceId);
    try {
      const sec = b.sectionCode || b.sectionId
        ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, String(b.sectionCode || b.sectionId))
        : null;
      const id = crypto.randomUUID();
      const now = nowIsoTimestamp();
      await ctx.db.run(
        `INSERT INTO ledger_records (id, project_id, section_id, resource_type, title, record_no, status, record_date, due_date, amount, work_unit_code, payload_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'changes', ?, ?, '待审批', ?, '', ?, ?, ?, ?, ?, ?)`,
        [id, a.apiKey.projectId, sec?.id || null, title, String(b.recordNo || `CHG-${todayDate().replace(/-/g, '')}`), todayDate(), toSafeNumber(b.amount), String(b.workUnitCode || ''), JSON.stringify(b.payload || {}), `api:${a.apiKey.id}`, now, now],
      );
      await auditAgentWrite(ctx, a, '新增', 'changes', id, `提交工程变更申报「${title}」`);
      await logAgentAccess(ctx, a, req, 'changes_commit', 200);
      return { ok: true, traceId: a.traceId, data: { id, status: '待审批' } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '变更提交失败', a.traceId);
    }
    });
  });

  app.patch('/api/agent/v1/changes/:id/audit', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const { id } = req.params as { id: string };
    const b = (req.body || {}) as { decision?: string; opinion?: string };
    if (b.decision !== '已批准' && b.decision !== '已驳回') {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'decision 仅允许 已批准 或 已驳回', a.traceId);
    }
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      `SELECT * FROM ledger_records WHERE id = ? AND project_id = ? AND resource_type = 'changes'`,
      [id, a.apiKey.projectId],
    );
    if (!row) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '工程变更单不存在', a.traceId);
    if (row.section_id && !ctx.rbac.isSectionAllowed(a.access, String(row.section_id))) {
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权审批非授权标段变更单', a.traceId);
    }
    const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
    payload.auditOpinion = b.opinion || '';
    payload.auditedBy = `api:${a.apiKey.id}`;
    payload.auditedAt = nowIsoTimestamp();
    await ctx.db.run(
      'UPDATE ledger_records SET status = ?, payload_json = ?, updated_at = ? WHERE id = ?',
      [b.decision, JSON.stringify(payload), nowIsoTimestamp(), id],
    );
    await auditAgentWrite(ctx, a, '修改', 'changes', id, `变更审批结果: ${b.decision}`);
    await logAgentAccess(ctx, a, req, 'changes_audit', 200);
    return { ok: true, traceId: a.traceId, data: { id, status: b.decision } };
  });

  /* ---------------- Domain 4 Legacy ---------------- */

  app.get('/api/agent/v1/units', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = req.query as { limit?: string; cursor?: string; stage?: string; sectionCode?: string; updatedSince?: string };
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT u.id, u.code, u.name, u.section_id, u.region, u.current_stage, u.estimated_amount, u.is_settled, u.updated_at, u.extra_fields_json, s.code AS section_code
       FROM work_units u LEFT JOIN sections s ON s.id = u.section_id
       WHERE u.project_id = ?`,
      [a.apiKey.projectId],
    );
    const updatedSinceMs = q.updatedSince ? parseTimestampMs(q.updatedSince) : Number.NaN;

    // 缺失更新时间稳定回退为 0；按 (updatedAtMs ASC, recordId 严格 ASCII 码点 ASC) 全序排列
    const normalized = rows
      .filter((r) => ctx.rbac.isSectionAllowed(a.access, r.section_id ? String(r.section_id) : null))
      .filter((r) => !q.stage || String(r.current_stage) === q.stage)
      .filter((r) => !q.sectionCode || String(r.section_code || '') === q.sectionCode)
      .map((r) => {
        const parsed = parseTimestampMs(r.updated_at);
        const tsMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        return { raw: r, id: String(r.id), tsMs };
      })
      .filter((it) => !Number.isFinite(updatedSinceMs) || it.tsMs >= updatedSinceMs)
      .sort((x, y) => {
        if (x.tsMs !== y.tsMs) return x.tsMs - y.tsMs;
        return compareCodepoint(x.id, y.id);
      });

    let afterCursor = normalized;
    if (q.cursor) {
      const sep = q.cursor.indexOf(':');
      if (sep > 0 && /^\d+$/.test(q.cursor.slice(0, sep))) {
        const cursorTs = Number(q.cursor.slice(0, sep));
        const cursorId = q.cursor.slice(sep + 1);
        afterCursor = normalized.filter((it) => it.tsMs > cursorTs || (it.tsMs === cursorTs && compareCodepoint(it.id, cursorId) > 0));
      } else {
        const idx = normalized.findIndex((it) => it.id === q.cursor);
        if (idx >= 0) afterCursor = normalized.slice(idx + 1);
      }
    }

    const page = afterCursor.slice(0, limit);
    const items = page.map(({ raw: r, tsMs }) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      sectionCode: r.section_code || '',
      region: r.region || '',
      currentStage: r.current_stage,
      estimatedAmount: toSafeNumber(r.estimated_amount),
      isSettled: Number(r.is_settled || 0) === 1,
      updatedAt: r.updated_at || '',
      updatedAtMs: tsMs,
      extraFields: unwrapRecordFields(safeJsonParse<Record<string, unknown>>(r.extra_fields_json, {})),
    }));
    const last = page[page.length - 1];
    const nextCursor = afterCursor.length > limit && last ? `${last.tsMs}:${last.id}` : '';
    await logAgentAccess(ctx, a, req, 'units', 200);
    return { ok: true, traceId: a.traceId, data: { items, nextCursor, hasMore: Boolean(nextCursor) } };
  });

  app.post('/api/agent/v1/units/progress', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const b = (req.body || {}) as { unitCode?: string; unitId?: string; targetStage?: string; stageDate?: string; remark?: string; allowRollback?: boolean; force?: boolean };
    const key = String(b.unitId || b.unitCode || '').trim();
    const targetStage = String(b.targetStage || '').trim();
    if (!key || !targetStage) {
      await logAgentAccess(ctx, a, req, 'progress', 400);
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'unitCode/unitId 与 targetStage 不能为空', a.traceId);
    }
    try {
      const result = await applySingleUnitUpdate(a, key, {
        targetStage,
        stageDate: b.stageDate,
        remark: b.remark,
        allowRollback: Boolean(b.allowRollback || b.force),
      });
      await logAgentAccess(ctx, a, req, 'progress', 200);
      return { ok: true, traceId: a.traceId, data: result };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'progress', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '阶段推进失败', a.traceId);
    }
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

  /* ---------------- Domain 5: assets (6 Core) ---------------- */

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
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '档案导出失败', a.traceId);
    }
  });

  app.post('/api/agent/v1/assets/upload', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const b = (req.body || {}) as { fileName?: string; mimeType?: string; contentBase64?: string; bizType?: string; bizId?: string; sectionCode?: string };
    const fileName = String(b.fileName || '').trim();
    if (!fileName || !b.contentBase64) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'fileName 与 contentBase64 不能为空', a.traceId);
    }
    const ext = path.extname(fileName).toLowerCase();
    if (!ALLOWED_UPLOAD_EXT.has(ext)) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', `不支持的附件扩展名: ${ext}`, a.traceId);
    }
    const buf = Buffer.from(String(b.contentBase64), 'base64');
    if (!buf.length || buf.length > 4 * 1024 * 1024) {
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', '附件大小必须大于 0 且不超过 4MB', a.traceId);
    }
    let sectionId: string | null = null;
    if (b.sectionCode) {
      try {
        const sec = await resolveSectionScope(ctx, a.apiKey.projectId, a.access, b.sectionCode);
        sectionId = sec?.id || null;
      } catch (err) {
        const e = err as { statusCode?: number; code?: string; message?: string };
        return sendAgentError(reply, e.statusCode || 403, e.code || 'FORBIDDEN_SCOPE', e.message || '无权上传至该标段', a.traceId);
      }
    }
    const stored = await ctx.storage.putObject(a.apiKey.projectId, 'agent_assets', fileName, buf, b.mimeType || 'application/octet-stream');
    const id = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO attachments (id, project_id, section_id, biz_type, biz_id, stage_tag, file_name, mime_type, file_size, storage_driver, storage_key, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`,
      [id, a.apiKey.projectId, sectionId, String(b.bizType || 'agent_asset'), String(b.bizId || id), fileName, String(b.mimeType || 'application/octet-stream'), stored.size, stored.driver, stored.storageKey, `api:${a.apiKey.id}`, nowIsoTimestamp()],
    );
    await auditAgentWrite(ctx, a, '新增', 'asset', id, `上传附件 ${fileName}`);
    await logAgentAccess(ctx, a, req, 'asset_upload', 200);
    return { ok: true, traceId: a.traceId, data: { file_token: id, id, fileName, size: stored.size } };
  });

  // 静态路径 /assets/templates、/assets/templates/resolve、/assets/verify/:code 必须在 /assets/:token 之前注册
  app.get('/api/agent/v1/assets/templates', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { category?: string; status?: string; keyword?: string; includeCatalog?: string };
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT id, name, category, biz_type, format, description, fields_schema_json, version, is_active, updated_at
       FROM doc_templates WHERE project_id = ? ORDER BY updated_at DESC`,
      [a.apiKey.projectId],
    );
    const kw = String(q.keyword || '').trim().toLowerCase();
    const filtered = rows
      .filter((r) => !q.category || String(r.category || '') === q.category)
      .filter((r) => !q.status || (q.status === 'active' ? Number(r.is_active) === 1 : Number(r.is_active) === 0))
      .filter((r) => !kw || `${r.name} ${r.description} ${r.category}`.toLowerCase().includes(kw))
      .map((r) => ({
        id: String(r.id),
        name: String(r.name || ''),
        category: String(r.category || ''),
        bizType: String(r.biz_type || ''),
        format: String(r.format || ''),
        description: String(r.description || ''),
        version: Number(r.version || 1),
        isActive: Number(r.is_active) === 1,
        fields: safeJsonParse(r.fields_schema_json, []),
        updatedAt: String(r.updated_at || ''),
      }));
    const out: Record<string, unknown> = { total: filtered.length, items: filtered };
    if (q.includeCatalog === 'true' || q.includeCatalog === '1') {
      const { settings } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
      out.catalog = buildDocVariableCatalog(settings);
    }
    await logAgentAccess(ctx, a, req, 'assets_templates', 200);
    return { ok: true, traceId: a.traceId, data: out };
  });

  app.post('/api/agent/v1/assets/templates/resolve', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const b = (req.body || {}) as { templateId?: string; sectionCode?: string; unitCode?: string; recordId?: string };
    if (!b.templateId) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'templateId 不能为空', a.traceId);
    const tpl = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT id, name, fields_schema_json FROM doc_templates WHERE id = ? AND project_id = ?',
      [b.templateId, a.apiKey.projectId],
    );
    if (!tpl) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '文档模板不存在', a.traceId);
    try {
      const { proj } = await loadProjectAndSettings(ctx, a.apiKey.projectId);
      const sec = b.sectionCode ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, b.sectionCode) : null;
      const unit = b.unitCode
        ? await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM work_units WHERE project_id = ? AND code = ?', [a.apiKey.projectId, b.unitCode])
        : null;
      if (unit && unit.section_id && !ctx.rbac.isSectionAllowed(a.access, String(unit.section_id))) {
        return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权读取非授权标段作业单元', a.traceId);
      }
      const ledger = b.recordId
        ? await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM ledger_records WHERE id = ? AND project_id = ?', [b.recordId, a.apiKey.projectId])
        : null;
      if (ledger && ledger.section_id && !ctx.rbac.isSectionAllowed(a.access, String(ledger.section_id))) {
        return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权读取非授权标段台账', a.traceId);
      }
      const ctxData: Record<string, unknown> = {
        today: todayDate(),
        project: { name: proj?.name || '', code: proj?.code || '' },
        section: sec || {},
        unit: unit ? { ...unit, extra: unwrapRecordFields(safeJsonParse<Record<string, unknown>>(unit.extra_fields_json, {})) } : {},
        ledger: ledger ? { ...ledger, payload: safeJsonParse(ledger.payload_json, {}) } : {},
      };
      const fields = safeJsonParse<Array<{ placeholder?: string; sourcePath?: string; defaultValue?: string }>>(tpl.fields_schema_json, []);
      const resolved: Record<string, string> = {};
      for (const f of fields) {
        if (!f.placeholder) continue;
        const parts = String(f.sourcePath || '').split('.').filter(Boolean);
        let cur: unknown = ctxData;
        for (const p of parts) {
          cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[p] : undefined;
        }
        resolved[f.placeholder] = cur !== undefined && cur !== null && String(cur) !== '' ? String(cur) : String(f.defaultValue || '');
      }
      await logAgentAccess(ctx, a, req, 'assets_templates_resolve', 200);
      return { ok: true, traceId: a.traceId, data: { templateId: String(tpl.id), templateName: String(tpl.name || ''), resolvedFields: resolved, persisted: false } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '模板字段水合失败', a.traceId);
    }
  });

  app.get('/api/agent/v1/assets/verify/:code', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { code } = req.params as { code: string };
    const cleanCode = String(code || '').trim().toUpperCase();
    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT id, section_id, title, doc_no, template_name, template_version, format, seal_ids_json, file_sha256, status, void_reason, voided_at, created_at FROM doc_generations WHERE project_id = ? AND verify_code = ?',
      [a.apiKey.projectId, cleanCode],
    );
    if (!row) {
      await logAgentAccess(ctx, a, req, 'assets_verify', 200);
      return { ok: true, traceId: a.traceId, data: { valid: false, status: 'not_found', verifyCode: cleanCode } };
    }
    if (row.section_id && !ctx.rbac.isSectionAllowed(a.access, String(row.section_id))) {
      await logAgentAccess(ctx, a, req, 'assets_verify', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权核验非授权标段文档', a.traceId);
    }
    const status = row.status === 'voided' ? 'voided' : 'issued';
    await logAgentAccess(ctx, a, req, 'assets_verify', 200);
    return {
      ok: true,
      traceId: a.traceId,
      data: {
        valid: status === 'issued',
        status,
        verifyCode: cleanCode,
        title: String(row.title || ''),
        docNo: String(row.doc_no || ''),
        templateName: String(row.template_name || ''),
        fileSha256: String(row.file_sha256 || ''),
        createdAt: String(row.created_at || ''),
        voidReason: String(row.void_reason || ''),
      },
    };
  });

  app.get('/api/agent/v1/assets/:token', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const { token } = req.params as { token: string };
    const att = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM attachments WHERE project_id = ? AND (id = ? OR storage_key = ?) LIMIT 1',
      [a.apiKey.projectId, token, token],
    );
    if (!att) {
      await logAgentAccess(ctx, a, req, 'asset_download', 404);
      return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '附件不存在', a.traceId);
    }
    if (att.section_id && !ctx.rbac.isSectionAllowed(a.access, String(att.section_id))) {
      await logAgentAccess(ctx, a, req, 'asset_download', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权下载非授权标段附件', a.traceId);
    }
    try {
      const buf = await ctx.storage.getObject(att.storage_driver as 'local' | 's3', String(att.storage_key));
      await logAgentAccess(ctx, a, req, 'asset_download', 200);
      reply.header('content-type', String(att.mime_type || 'application/octet-stream'));
      reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(String(att.file_name || 'file'))}`);
      return reply.send(buf);
    } catch {
      await logAgentAccess(ctx, a, req, 'asset_download', 404);
      return sendAgentError(reply, 404, 'NOT_FOUND', '附件底层文件缺失', a.traceId);
    }
  });

  /* ---------------- Domain 6: jobs (3 Core) ---------------- */

  app.get('/api/agent/v1/jobs', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, false);
    if (!a) return;
    const q = (req.query || {}) as { includeLogs?: string; taskId?: string; limit?: string };
    const tasks = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM scheduled_tasks WHERE project_id = ? ORDER BY created_at DESC',
      [a.apiKey.projectId],
    );
    const out: Record<string, unknown> = {
      availableJobTypes: Array.from(ALLOWED_JOB_TYPES),
      scheduledTasks: tasks.map(rowToTask),
    };
    if (q.includeLogs === 'true' || q.includeLogs === '1') {
      const lim = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
      const logs = q.taskId
        ? await ctx.db.query<Record<string, unknown>>(
            'SELECT * FROM scheduled_task_logs WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC LIMIT ?',
            [a.apiKey.projectId, q.taskId, lim],
          )
        : await ctx.db.query<Record<string, unknown>>(
            'SELECT * FROM scheduled_task_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
            [a.apiKey.projectId, lim],
          );
      out.logs = logs;
    }
    await logAgentAccess(ctx, a, req, 'jobs', 200);
    return { ok: true, traceId: a.traceId, data: out };
  });

  app.post('/api/agent/v1/jobs/run', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    const b = (req.body || {}) as { jobType?: string; taskId?: string; connectorId?: string; batchId?: string; sectionCode?: string };
    const jobType = String(b.jobType || '').trim();
    if (!ALLOWED_JOB_TYPES.has(jobType)) {
      await logAgentAccess(ctx, a, req, 'jobs_run', 400);
      return sendAgentError(reply, 400, 'VALIDATION_FAILED', `非法作业类型: ${jobType}`, a.traceId);
    }

    try {
      let result: unknown = null;
      if (jobType === 'milestones.sync') {
        const sec = b.sectionCode ? await resolveSectionScope(ctx, a.apiKey.projectId, a.access, b.sectionCode) : null;
        const updated = await syncMilestonesInternal(ctx, a.apiKey.projectId, sec ? [sec.id] : undefined);
        result = { updated };
      } else if (jobType === 'qty_change.audit') {
        const rows = await ctx.db.query<Record<string, unknown>>(
          'SELECT id, section_id, baseline_qty, completed_qty FROM boq_section_baselines WHERE project_id = ? AND baseline_qty > 0 AND completed_qty > baseline_qty',
          [a.apiKey.projectId],
        );
        const scoped = rows.filter((r) => ctx.rbac.isSectionAllowed(a.access, String(r.section_id)));
        result = { anomalyCount: scoped.length };
      } else if (jobType === 'external_sync.run') {
        if (!b.connectorId) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'external_sync.run 需要指定 connectorId', a.traceId);
        result = await executeSyncConnector(ctx, a.apiKey.projectId, b.connectorId, a.access.sectionScopes, {
          operatorId: `api:${a.apiKey.id}`,
        });
      } else if (jobType === 'plan.batch.activate') {
        if (!b.batchId) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'plan.batch.activate 需要指定 batchId', a.traceId);
        const batch = await ctx.db.queryOne<{ id: string; section_id: string }>(
          'SELECT id, section_id FROM plan_batches WHERE id = ? AND project_id = ?',
          [b.batchId, a.apiKey.projectId],
        );
        if (!batch) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '计划批次不存在', a.traceId);
        if (!ctx.rbac.isSectionAllowed(a.access, batch.section_id)) {
          return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '无权激活非授权标段计划批次', a.traceId);
        }
        const now = nowIsoTimestamp();
        await ctx.db.transaction(async (tx) => {
          await tx.run(`UPDATE plan_batches SET status = 'archived', updated_at = ? WHERE project_id = ? AND section_id = ? AND status = 'active'`, [now, a.apiKey.projectId, batch.section_id]);
          await tx.run(`UPDATE plan_batches SET status = 'active', updated_at = ? WHERE id = ?`, [now, batch.id]);
        });
        result = { batchId: batch.id, status: 'active' };
      } else if (jobType === 'scheduled_task') {
        if (!b.taskId) return sendAgentError(reply, 400, 'VALIDATION_FAILED', 'scheduled_task 需要指定 taskId', a.traceId);
        const row = await ctx.db.queryOne<Record<string, unknown>>(
          'SELECT * FROM scheduled_tasks WHERE id = ? AND project_id = ?',
          [b.taskId, a.apiKey.projectId],
        );
        if (!row) return sendAgentError(reply, 404, 'RECORD_NOT_FOUND', '定时任务不存在', a.traceId);
        result = await executeScheduledTask(ctx, rowToTask(row), 'manual');
      }

      await auditAgentWrite(ctx, a, '修改', 'job', jobType, `触发受控作业 ${jobType}`, b);
      await logAgentAccess(ctx, a, req, 'jobs_run', 200);
      return { ok: true, traceId: a.traceId, data: { jobType, result } };
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      await logAgentAccess(ctx, a, req, 'jobs_run', e.statusCode || 500);
      return sendAgentError(reply, e.statusCode || 500, e.code || 'INTERNAL_ERROR', e.message || '作业执行失败', a.traceId);
    }
  });

  app.post('/api/agent/v1/notifications/broadcast', async (req, reply) => {
    const a = await authenticateAgentKey(ctx, req, reply, true);
    if (!a) return;
    if (!a.access.sectionScopes.includes('ALL')) {
      await logAgentAccess(ctx, a, req, 'notify', 403);
      return sendAgentError(reply, 403, 'FORBIDDEN_SCOPE', '通知广播仅限全标段读写密钥', a.traceId);
    }
    const b = (req.body || {}) as { title?: string; content?: string };
    const results = await dispatchExternalNotify(
      ctx.configCenter,
      String(b.title || '外部 Agent 通知'),
      String(b.content || ''),
      { projectId: a.apiKey.projectId, apiKeyId: a.apiKey.id },
    );
    await auditAgentWrite(ctx, a, '新增', 'notification', a.apiKey.projectId, `发送外部通知广播「${String(b.title || '外部 Agent 通知')}」`);
    await logAgentAccess(ctx, a, req, 'notify', 200);
    return { ok: true, traceId: a.traceId, data: { results } };
  });
}
