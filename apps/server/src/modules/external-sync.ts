/**
 * @module server/modules/external-sync
 * @description 通用外部云表格 / Webhook 单向同步连接器：
 * - Token 采用 AES-256-GCM 加密存库、读取脱敏；
 * - 所有外发 URL 强制经过 SSRF 安全校验（拦截 file://、云元数据与默认私网地址）；
 * - 支持实时 HTTP Webhook 拉取或 mockRows 确定性试算/同步，严格按标段 Scope 隔离写库。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { unwrapRecordFields, unwrapRichTextValue, type ExternalSyncConnectorRecord, type ExternalSyncLogRecord, type ExternalSyncTarget } from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { decryptText, encryptText, maskSecret } from '../core/crypto.js';
import { checkExternalUrlSafety } from '../core/ai-guard.js';

const VALID_TARGETS = new Set<ExternalSyncTarget>(['unit_progress', 'daily_report', 'unit_issue']);

function safeJson<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw) as T;
  } catch {
    // 忽略脏 JSON
  }
  return fallback;
}

function rowToConnector(r: Record<string, unknown>, dataDir?: string): ExternalSyncConnectorRecord {
  const enc = String(r.encrypted_token || '');
  const plain = enc ? decryptText(enc, dataDir) : '';
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    sectionId: r.section_id ? String(r.section_id) : null,
    name: String(r.name || ''),
    connectorType: r.connector_type === 'wps_airscript' ? 'wps_airscript' : 'http_json',
    webhookUrl: String(r.webhook_url || ''),
    hasToken: Boolean(enc),
    tokenMasked: plain ? maskSecret(plain) : '',
    sheetName: String(r.sheet_name || ''),
    headerMap: safeJson<Record<string, string>>(r.header_map_json, {}),
    syncTarget: VALID_TARGETS.has(r.sync_target as ExternalSyncTarget)
      ? (r.sync_target as ExternalSyncTarget)
      : 'unit_progress',
    enabled: Number(r.enabled ?? 1) === 1,
    lastSyncAt: String(r.last_sync_at || ''),
    lastStatus: String(r.last_status || ''),
    lastSummary: String(r.last_summary || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

function rowToLog(r: Record<string, unknown>): ExternalSyncLogRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    connectorId: String(r.connector_id || ''),
    connectorName: String(r.connector_name || ''),
    ok: Number(r.ok ?? 1) === 1,
    rowsRead: Number(r.rows_read || 0),
    rowsApplied: Number(r.rows_applied || 0),
    summary: String(r.summary || ''),
    errorMsg: String(r.error_msg || ''),
    durationMs: Number(r.duration_ms || 0),
    createdAt: String(r.created_at || ''),
  };
}

function pickMapped(row: Record<string, unknown>, headerMap: Record<string, string>, targetKey: string): string {
  const mappedCol = headerMap[targetKey];
  const raw = mappedCol && row[mappedCol] !== undefined && row[mappedCol] !== null ? row[mappedCol] : row[targetKey];
  if (raw === undefined || raw === null) return '';
  const unwrapped = unwrapRichTextValue(raw);
  if (unwrapped && typeof unwrapped === 'object' && 'link' in (unwrapped as Record<string, unknown>)) {
    const obj = unwrapped as { text?: string; link?: string };
    return String(obj.link || obj.text || '').trim();
  }
  return String(unwrapped).trim();
}

/**
 * 执行单条外部同步连接器（支持 live Webhook 拉取与 mockRows 试跑）
 */
export async function executeSyncConnector(
  ctx: AppContext,
  projectId: string,
  connectorId: string,
  allowedScopes: string[],
  opts: { mockRows?: Array<Record<string, unknown>>; dryRun?: boolean; operatorId?: string } = {},
): Promise<ExternalSyncLogRecord & { skippedOutOfScope: number; dryRun: boolean }> {
  const startMs = Date.now();
  const row = await ctx.db.queryOne<Record<string, unknown>>(
    'SELECT * FROM external_sync_connectors WHERE id = ? AND project_id = ?',
    [connectorId, projectId],
  );
  if (!row) {
    throw new Error('同步连接器不存在');
  }
  const connector = rowToConnector(row, ctx.dataDir);
  const allowAll = allowedScopes.includes('ALL');
  const scopeAllowed = (sid: string | null) => {
    if (connector.sectionId && sid !== connector.sectionId) return false;
    if (allowAll) return true;
    return Boolean(sid && allowedScopes.includes(sid));
  };

  let ok = true;
  let rowsRead = 0;
  let rowsApplied = 0;
  let skippedOutOfScope = 0;
  let summary = '';
  let errorMsg = '';

  try {
    let sourceRows: Array<Record<string, unknown>> = [];
    if (Array.isArray(opts.mockRows)) {
      sourceRows = opts.mockRows;
    } else {
      const urlCheck = checkExternalUrlSafety(connector.webhookUrl);
      if (!urlCheck.ok) {
        throw new Error(`SSRF 安全拦截：${urlCheck.reason}`);
      }
      const token = row.encrypted_token ? decryptText(String(row.encrypted_token), ctx.dataDir) : '';
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(connector.webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sheetName: connector.sheetName || undefined, action: 'read' }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`外部接口返回 HTTP ${res.status}`);
      const json = (await res.json()) as unknown;
      if (Array.isArray(json)) sourceRows = json as Array<Record<string, unknown>>;
      else if (json && typeof json === 'object') {
        const j = json as Record<string, unknown>;
        if (Array.isArray(j.rows)) sourceRows = j.rows as Array<Record<string, unknown>>;
        else if (Array.isArray(j.data)) sourceRows = j.data as Array<Record<string, unknown>>;
      }
    }

    rowsRead = sourceRows.length;
    const now = nowTimestamp();
    const operatorId = opts.operatorId || 'external_sync';

    for (const rawSrc of sourceRows) {
      const src = unwrapRecordFields(rawSrc);
      if (connector.syncTarget === 'unit_progress') {
        const unitCode = pickMapped(src, connector.headerMap, 'unitCode');
        const stage = pickMapped(src, connector.headerMap, 'stage');
        const note = pickMapped(src, connector.headerMap, 'progressNote');
        if (!unitCode || !stage) continue;

        const unit = await ctx.db.queryOne<{ id: string; section_id: string | null; current_stage: string; stage_dates_json: string }>(
          'SELECT id, section_id, current_stage, stage_dates_json FROM work_units WHERE project_id = ? AND code = ?',
          [projectId, unitCode],
        );
        if (!unit) continue;
        if (!scopeAllowed(unit.section_id)) {
          skippedOutOfScope += 1;
          continue;
        }
        if (!opts.dryRun) {
          const dates = safeJson<Record<string, string>>(unit.stage_dates_json, {});
          dates[stage] = pickMapped(src, connector.headerMap, 'reportDate') || now.slice(0, 10);
          await ctx.db.run(
            'UPDATE work_units SET current_stage = ?, stage_dates_json = ?, updated_at = ? WHERE id = ? AND project_id = ?',
            [stage, JSON.stringify(dates), now, unit.id, projectId],
          );
          await ctx.db.run(
            `INSERT INTO unit_progress_logs (
              id, project_id, work_unit_id, from_stage, to_stage, is_reset, team_name, remark, operator_id, created_at
            ) VALUES (?, ?, ?, ?, ?, 0, '外部同步', ?, ?, ?)`,
            [crypto.randomUUID(), projectId, unit.id, unit.current_stage, stage, note || `同步自 ${connector.name}`, operatorId, now],
          );
        }
        rowsApplied += 1;
      } else if (connector.syncTarget === 'daily_report') {
        const reportDate = pickMapped(src, connector.headerMap, 'reportDate') || now.slice(0, 10);
        const progressSummary = pickMapped(src, connector.headerMap, 'progressNote');
        if (!progressSummary) continue;
        const secId = connector.sectionId;
        if (secId && !scopeAllowed(secId)) {
          skippedOutOfScope += 1;
          continue;
        }
        if (!opts.dryRun) {
          const existing = await ctx.db.queryOne<{ id: string }>(
            'SELECT id FROM daily_reports WHERE project_id = ? AND report_date = ? AND (section_id = ? OR (? IS NULL AND section_id IS NULL))',
            [projectId, reportDate, secId, secId],
          );
          if (existing) {
            await ctx.db.run('UPDATE daily_reports SET progress_summary = ?, updated_at = ? WHERE id = ?', [
              progressSummary,
              now,
              existing.id,
            ]);
          } else {
            await ctx.db.run(
              `INSERT INTO daily_reports (
                id, project_id, section_id, report_date, progress_summary, next_plan, issue_note, weather_note, metrics_json, created_by, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, '', '', '', '{}', ?, ?, ?)`,
              [crypto.randomUUID(), projectId, secId, reportDate, progressSummary, operatorId, now, now],
            );
          }
        }
        rowsApplied += 1;
      } else if (connector.syncTarget === 'unit_issue') {
        const unitCode = pickMapped(src, connector.headerMap, 'unitCode');
        const title = pickMapped(src, connector.headerMap, 'issueTitle');
        const severity = pickMapped(src, connector.headerMap, 'severity') || '中';
        if (!title) continue;
        let unitId: string | null = null;
        let secId: string | null = connector.sectionId;
        let unitName = '';
        if (unitCode) {
          const unit = await ctx.db.queryOne<{ id: string; section_id: string | null; name: string }>(
            'SELECT id, section_id, name FROM work_units WHERE project_id = ? AND code = ?',
            [projectId, unitCode],
          );
          if (unit) {
            unitId = unit.id;
            secId = unit.section_id;
            unitName = unit.name;
          }
        }
        if (!scopeAllowed(secId)) {
          skippedOutOfScope += 1;
          continue;
        }
        if (!opts.dryRun) {
          const dup = await ctx.db.queryOne<{ id: string }>(
            'SELECT id FROM unit_issues WHERE project_id = ? AND work_unit_code = ? AND title = ?',
            [projectId, unitCode, title],
          );
          if (!dup) {
            await ctx.db.run(
              `INSERT INTO unit_issues (
                id, project_id, section_id, work_unit_id, work_unit_code, work_unit_name,
                category, severity, title, description, owner_party, status, resolution, reported_by, closed_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, '外部同步', ?, ?, ?, '', '待处理', '', ?, '', ?, ?)`,
              [
                crypto.randomUUID(),
                projectId,
                secId,
                unitId,
                unitCode,
                unitName,
                severity,
                title,
                pickMapped(src, connector.headerMap, 'progressNote'),
                operatorId,
                now,
                now,
              ],
            );
          }
        }
        rowsApplied += 1;
      }
    }

    summary = `${opts.dryRun ? '[试算] ' : ''}读取 ${rowsRead} 行，生效 ${rowsApplied} 行${skippedOutOfScope > 0 ? `，跨标段跳过 ${skippedOutOfScope} 行` : ''}`;
  } catch (err) {
    ok = false;
    errorMsg = err instanceof Error ? err.message : String(err);
    summary = `同步失败：${errorMsg}`;
  }

  const now = nowTimestamp();
  const durationMs = Date.now() - startMs;
  const logId = crypto.randomUUID();
  await ctx.db.run(
    `INSERT INTO external_sync_logs (
      id, project_id, connector_id, connector_name, ok, rows_read, rows_applied, summary, error_msg, duration_ms, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [logId, projectId, connector.id, connector.name, ok ? 1 : 0, rowsRead, rowsApplied, summary, errorMsg, durationMs, now],
  );
  if (!opts.dryRun) {
    await ctx.db.run(
      'UPDATE external_sync_connectors SET last_sync_at = ?, last_status = ?, last_summary = ?, updated_at = ? WHERE id = ?',
      [now, ok ? 'ok' : 'failed', summary, now, connector.id],
    );
  }

  const saved = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM external_sync_logs WHERE id = ?', [logId]);
  return { ...rowToLog(saved!), skippedOutOfScope, dryRun: Boolean(opts.dryRun) };
}

export function registerExternalSyncRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 列出项目外部同步连接器（Token 脱敏） */
  app.get('/api/v1/projects/:projectId/sync-connectors', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM external_sync_connectors WHERE project_id = ? ORDER BY updated_at DESC',
      [projectId],
    );
    return { ok: true, data: rows.map((r) => rowToConnector(r, ctx.dataDir)) };
  });

  /** 新增外部同步连接器（SSRF 校验 + AES-256-GCM 加密凭据） */
  app.post('/api/v1/projects/:projectId/sync-connectors', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      name?: string;
      sectionId?: string | null;
      connectorType?: 'wps_airscript' | 'http_json';
      webhookUrl?: string;
      token?: string;
      sheetName?: string;
      headerMap?: Record<string, string>;
      syncTarget?: ExternalSyncTarget;
      enabled?: boolean;
    };
    const name = String(b.name || '').trim();
    const webhookUrl = String(b.webhookUrl || '').trim();
    if (!name || !webhookUrl) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '连接器名称与 Webhook 地址不能为空' });
    }
    const urlCheck = checkExternalUrlSafety(webhookUrl);
    if (!urlCheck.ok) {
      return reply.code(400).send({ ok: false, code: 'SSRF_BLOCKED', msg: urlCheck.reason });
    }
    const syncTarget: ExternalSyncTarget = VALID_TARGETS.has(b.syncTarget as ExternalSyncTarget)
      ? (b.syncTarget as ExternalSyncTarget)
      : 'unit_progress';

    const id = crypto.randomUUID();
    const now = nowTimestamp();
    const encryptedToken = b.token?.trim() ? encryptText(b.token.trim(), ctx.dataDir) : '';
    await ctx.db.run(
      `INSERT INTO external_sync_connectors (
        id, project_id, section_id, name, connector_type, webhook_url, encrypted_token, sheet_name,
        header_map_json, sync_target, enabled, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        projectId,
        b.sectionId || null,
        name,
        b.connectorType === 'wps_airscript' ? 'wps_airscript' : 'http_json',
        webhookUrl,
        encryptedToken,
        String(b.sheetName || '').trim(),
        JSON.stringify(b.headerMap || {}),
        syncTarget,
        b.enabled === false ? 0 : 1,
        auth.user.id,
        now,
        now,
      ],
    );
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'EXT_SYNC_CREATE_CONNECTOR',
      resourceType: 'external_sync_connector',
      resourceId: id,
      summary: `新建外部同步连接器「${name}」（${syncTarget}）`,
      payload: { name, syncTarget },
    });
    const created = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM external_sync_connectors WHERE id = ?',
      [id],
    );
    return { ok: true, data: rowToConnector(created!, ctx.dataDir) };
  });

  /** 更新外部同步连接器 */
  app.patch('/api/v1/projects/:projectId/sync-connectors/:connectorId', async (req, reply) => {
    const { projectId, connectorId } = req.params as { projectId: string; connectorId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;

    const existing = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM external_sync_connectors WHERE id = ? AND project_id = ?',
      [connectorId, projectId],
    );
    if (!existing) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '连接器不存在' });

    const b = (req.body || {}) as {
      name?: string;
      webhookUrl?: string;
      token?: string;
      sheetName?: string;
      headerMap?: Record<string, string>;
      enabled?: boolean;
      sectionId?: string | null;
    };
    if (b.webhookUrl !== undefined) {
      const check = checkExternalUrlSafety(b.webhookUrl);
      if (!check.ok) return reply.code(400).send({ ok: false, code: 'SSRF_BLOCKED', msg: check.reason });
      await ctx.db.run('UPDATE external_sync_connectors SET webhook_url = ? WHERE id = ?', [b.webhookUrl.trim(), connectorId]);
    }
    if (b.name !== undefined) {
      await ctx.db.run('UPDATE external_sync_connectors SET name = ? WHERE id = ?', [b.name.trim(), connectorId]);
    }
    if (b.token !== undefined && b.token.trim() && !b.token.includes('****')) {
      await ctx.db.run('UPDATE external_sync_connectors SET encrypted_token = ? WHERE id = ?', [
        encryptText(b.token.trim(), ctx.dataDir),
        connectorId,
      ]);
    }
    if (b.sheetName !== undefined) {
      await ctx.db.run('UPDATE external_sync_connectors SET sheet_name = ? WHERE id = ?', [b.sheetName.trim(), connectorId]);
    }
    if (b.headerMap !== undefined) {
      await ctx.db.run('UPDATE external_sync_connectors SET header_map_json = ? WHERE id = ?', [
        JSON.stringify(b.headerMap || {}),
        connectorId,
      ]);
    }
    if (typeof b.enabled === 'boolean') {
      await ctx.db.run('UPDATE external_sync_connectors SET enabled = ? WHERE id = ?', [b.enabled ? 1 : 0, connectorId]);
    }
    if (b.sectionId !== undefined) {
      await ctx.db.run('UPDATE external_sync_connectors SET section_id = ? WHERE id = ?', [b.sectionId || null, connectorId]);
    }
    await ctx.db.run('UPDATE external_sync_connectors SET updated_at = ? WHERE id = ?', [nowTimestamp(), connectorId]);

    const updated = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM external_sync_connectors WHERE id = ?',
      [connectorId],
    );
    return { ok: true, data: rowToConnector(updated!, ctx.dataDir) };
  });

  /** 删除外部同步连接器 */
  app.delete('/api/v1/projects/:projectId/sync-connectors/:connectorId', async (req, reply) => {
    const { projectId, connectorId } = req.params as { projectId: string; connectorId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    await ctx.db.run('DELETE FROM external_sync_connectors WHERE id = ? AND project_id = ?', [connectorId, projectId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 手动执行外部同步（支持 dryRun 与 mockRows 试跑） */
  app.post('/api/v1/projects/:projectId/sync-connectors/:connectorId/run', async (req, reply) => {
    const { projectId, connectorId } = req.params as { projectId: string; connectorId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;

    const b = (req.body || {}) as { dryRun?: boolean; mockRows?: Array<Record<string, unknown>> };
    try {
      const log = await executeSyncConnector(ctx, projectId, connectorId, auth.access.sectionScopes, {
        dryRun: b.dryRun,
        mockRows: b.mockRows,
        operatorId: auth.user.id,
      });
      return { ok: true, data: log };
    } catch (err) {
      return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: (err as Error).message });
    }
  });

  /** 查询外部同步日志 */
  app.get('/api/v1/projects/:projectId/sync-connectors/logs', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM external_sync_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 50',
      [projectId],
    );
    return { ok: true, data: rows.map(rowToLog) };
  });
}
