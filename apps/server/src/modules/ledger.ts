/**
 * @module server/modules/ledger
 * @description 配置驱动的 11 类业务登记台账引擎（含工程变更审批流转与监理通知书记录）。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { toSafeNumber } from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';

export function registerLedgerRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 查询指定台账列表（支持按标段、关键字与状态过滤） */
  app.get('/api/v1/projects/:projectId/ledgers/:resourceType', async (req, reply) => {
    const { projectId, resourceType } = req.params as { projectId: string; resourceType: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'read');
    if (!auth) return;

    const q = req.query as { sectionId?: string; keyword?: string };
    if (q.sectionId && !ctx.rbac.isSectionAllowed(auth.access, q.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权查看该标段台账' });
    }

    let rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT l.*, s.code AS section_code, s.name AS section_name
       FROM ledger_records l
       LEFT JOIN sections s ON s.id = l.section_id
       WHERE l.project_id = ? AND l.resource_type = ?
       ORDER BY l.created_at DESC`,
      [projectId, resourceType],
    );

    rows = rows.filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(auth.access, String(r.section_id)));
    if (q.sectionId) rows = rows.filter((r) => r.section_id === q.sectionId);
    if (q.keyword) {
      const kw = q.keyword.toLowerCase();
      rows = rows.filter((r) =>
        `${r.title} ${r.record_no} ${r.work_unit_code} ${r.payload_json}`.toLowerCase().includes(kw),
      );
    }

    return {
      ok: true,
      data: rows.map((r) => ({
        id: r.id,
        sectionId: r.section_id,
        sectionCode: r.section_code || '',
        sectionName: r.section_name || '',
        resourceType: r.resource_type,
        title: r.title,
        recordNo: r.record_no,
        status: r.status,
        recordDate: r.record_date,
        dueDate: r.due_date,
        amount: r.amount,
        workUnitCode: r.work_unit_code,
        payload: JSON.parse(String(r.payload_json || '{}')),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    };
  });

  /** 获取单条台账记录（供 A4 通知书打印等详情场景） */
  app.get('/api/v1/projects/:projectId/ledgers/:resourceType/:recordId', async (req, reply) => {
    const { projectId, resourceType, recordId } = req.params as {
      projectId: string;
      resourceType: string;
      recordId: string;
    };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'read');
    if (!auth) return;

    const r = await ctx.db.queryOne<Record<string, unknown>>(
      `SELECT l.*, s.code AS section_code, s.name AS section_name, s.contractor, s.pm_name
       FROM ledger_records l
       LEFT JOIN sections s ON s.id = l.section_id
       WHERE l.id = ? AND l.project_id = ? AND l.resource_type = ?`,
      [recordId, projectId, resourceType],
    );
    if (!r) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '台账记录不存在' });
    if (r.section_id && !ctx.rbac.isSectionAllowed(auth.access, String(r.section_id))) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权访问非授权标段记录' });
    }
    return {
      ok: true,
      data: {
        ...r,
        payload: JSON.parse(String(r.payload_json || '{}')),
      },
    };
  });

  /** 新增或更新台账记录 */
  app.post('/api/v1/projects/:projectId/ledgers/:resourceType', async (req, reply) => {
    const { projectId, resourceType } = req.params as { projectId: string; resourceType: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'write');
    if (!auth) return;

    const b = (req.body || {}) as Record<string, unknown>;
    const title = String(b.title || '').trim();
    if (!title) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '标题/名称不能为空' });

    const sectionId = b.sectionId ? String(b.sectionId) : null;
    if (sectionId && !ctx.rbac.isSectionAllowed(auth.access, sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权写入非授权标段台账' });
    }

    const id = String(b.id || '') || crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO ledger_records (
        id, project_id, section_id, resource_type, title, record_no, status,
        record_date, due_date, amount, work_unit_code, payload_json, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        section_id = excluded.section_id,
        title = excluded.title,
        record_no = excluded.record_no,
        status = excluded.status,
        record_date = excluded.record_date,
        due_date = excluded.due_date,
        amount = excluded.amount,
        work_unit_code = excluded.work_unit_code,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at`,
      [
        id,
        projectId,
        sectionId,
        resourceType,
        title,
        String(b.recordNo || ''),
        String(b.status || '待处理'),
        String(b.recordDate || ''),
        String(b.dueDate || ''),
        toSafeNumber(b.amount),
        String(b.workUnitCode || ''),
        JSON.stringify(b.payload || {}),
        auth.user.id,
        now,
        now,
      ],
    );

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: b.id ? 'UPDATE' : 'CREATE',
      resourceType: `ledger:${resourceType}`,
      resourceId: id,
      summary: `${b.id ? '更新' : '登记'}台账 [${resourceType}] ${title}`,
    });

    return { ok: true, data: { id } };
  });

  /** 工程变更审批（仅发包人/监理可执行） */
  app.patch('/api/v1/projects/:projectId/ledgers/changes/:recordId/audit', async (req, reply) => {
    const { projectId, recordId } = req.params as { projectId: string; recordId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'write');
    if (!auth) return;

    if (!['owner_admin', 'owner_staff', 'supervisor'].includes(auth.access.roleCode)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_ROLE', msg: '仅发包人或监理可执行变更审批' });
    }
    const b = (req.body || {}) as { decision: '已批准' | '已驳回'; opinion?: string };
    if (b.decision !== '已批准' && b.decision !== '已驳回') {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '无效的审批结果' });
    }

    const row = await ctx.db.queryOne<{ payload_json: string }>(
      "SELECT payload_json FROM ledger_records WHERE id = ? AND project_id = ? AND resource_type = 'changes'",
      [recordId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '变更记录不存在' });
    const payload = JSON.parse(row.payload_json || '{}') as Record<string, unknown>;
    payload.auditOpinion = b.opinion || '';
    payload.auditedBy = auth.user.displayName;
    payload.auditedAt = nowTimestamp();

    await ctx.db.run('UPDATE ledger_records SET status = ?, payload_json = ?, updated_at = ? WHERE id = ?', [
      b.decision,
      JSON.stringify(payload),
      nowTimestamp(),
      recordId,
    ]);
    return { ok: true, data: { status: b.decision } };
  });

  /** 删除台账记录 */
  app.delete('/api/v1/projects/:projectId/ledgers/:resourceType/:recordId', async (req, reply) => {
    const { projectId, resourceType, recordId } = req.params as {
      projectId: string;
      resourceType: string;
      recordId: string;
    };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'write');
    if (!auth) return;
    const row = await ctx.db.queryOne<{ section_id: string | null }>(
      'SELECT section_id FROM ledger_records WHERE id = ? AND project_id = ? AND resource_type = ?',
      [recordId, projectId, resourceType],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '记录不存在' });
    if (row.section_id && !ctx.rbac.isSectionAllowed(auth.access, row.section_id)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权删除非授权标段台账' });
    }
    await ctx.db.run('DELETE FROM ledger_records WHERE id = ? AND project_id = ?', [recordId, projectId]);
    return { ok: true, data: { deleted: true } };
  });
}
