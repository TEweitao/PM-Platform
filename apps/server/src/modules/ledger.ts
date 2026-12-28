/**
 * @module server/modules/ledger
 * @description 配置驱动的 11 类业务登记台账引擎（含工程变更审批流转与监理通知书记录）。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { round2, toSafeNumber, type ChangeAssessItemInput, type ChangeAssessResult } from '@pmp/shared';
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

  /** 工程变更造价前置自动测算（对照标段基线/清单字典校核单价并识别重大变更） */
  app.post('/api/v1/projects/:projectId/ledgers/changes/assess', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      sectionId?: string;
      majorThresholdPct?: number;
      items?: ChangeAssessItemInput[];
    };
    const sectionId = b.sectionId ? String(b.sectionId).trim() : '';
    if (sectionId && !ctx.rbac.isSectionAllowed(auth.access, sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权测算非授权标段工程变更' });
    }
    const items = Array.isArray(b.items) ? b.items : [];
    if (items.length === 0) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请至少填写一条变更分项明细' });
    }

    const majorThresholdPct = Number.isFinite(Number(b.majorThresholdPct)) && Number(b.majorThresholdPct) > 0
      ? Number(b.majorThresholdPct)
      : 5;

    const [boqRows, baselineRows, secRow] = await Promise.all([
      ctx.db.query<{ code: string; name: string; unit: string; unit_price: number }>(
        'SELECT code, name, unit, unit_price FROM boq_items WHERE project_id = ?',
        [projectId],
      ),
      sectionId
        ? ctx.db.query<{ boq_code: string; boq_name: string; unit: string; unit_price: number }>(
            `SELECT bi.code AS boq_code, bi.name AS boq_name, bi.unit, bl.unit_price
             FROM boq_section_baselines bl
             INNER JOIN boq_items bi ON bi.id = bl.boq_item_id
             WHERE bl.project_id = ? AND bl.section_id = ?`,
            [projectId, sectionId],
          )
        : Promise.resolve([]),
      sectionId
        ? ctx.db.queryOne<{ contract_amount: number }>(
            'SELECT contract_amount FROM sections WHERE id = ? AND project_id = ?',
            [sectionId, projectId],
          )
        : Promise.resolve(null),
    ]);

    const boqMap = new Map(boqRows.map((x) => [String(x.code).trim(), x]));
    const blMap = new Map(baselineRows.map((x) => [String(x.boq_code).trim(), x]));
    const warnings: string[] = [];

    let addAmount = 0;
    let deductAmount = 0;

    const assessedItems = items.map((it, idx) => {
      const boqCode = String(it.boqCode || '').trim();
      const bl = boqCode ? blMap.get(boqCode) : undefined;
      const bi = boqCode ? boqMap.get(boqCode) : undefined;
      const hasInputPrice = it.unitPrice !== undefined && it.unitPrice !== null && Number.isFinite(Number(it.unitPrice)) && Number(it.unitPrice) > 0;
      let unitPrice = 0;
      let priceSource: 'baseline' | 'boq' | 'input' = 'input';

      if (bl && Number(bl.unit_price) > 0) {
        unitPrice = round2(toSafeNumber(bl.unit_price));
        priceSource = 'baseline';
        if (hasInputPrice && Math.abs(Number(it.unitPrice) - unitPrice) > 0.01) {
          warnings.push(`第 ${idx + 1} 行 [${boqCode}] 填报单价 ${Number(it.unitPrice)} 与标段基线单价 ${unitPrice} 不一致，已按基线价测算`);
        }
      } else if (bi && Number(bi.unit_price) > 0) {
        unitPrice = round2(toSafeNumber(bi.unit_price));
        priceSource = 'boq';
        if (hasInputPrice && Math.abs(Number(it.unitPrice) - unitPrice) > 0.01) {
          warnings.push(`第 ${idx + 1} 行 [${boqCode}] 填报单价 ${Number(it.unitPrice)} 与清单单价 ${unitPrice} 不一致，已按清单价测算`);
        }
      } else {
        unitPrice = round2(Math.max(0, toSafeNumber(it.unitPrice)));
        priceSource = 'input';
        if (boqCode && !bi) {
          warnings.push(`第 ${idx + 1} 行清单编码 [${boqCode}] 未在字典中匹配，按新增项填报单价测算`);
        }
      }

      const deltaQty = toSafeNumber(it.deltaQty);
      const amount = round2(unitPrice * deltaQty);
      if (amount >= 0) addAmount = round2(addAmount + amount);
      else deductAmount = round2(deductAmount + Math.abs(amount));

      return {
        rowIndex: idx + 1,
        boqCode,
        name: String(it.name || bl?.boq_name || bi?.name || '').trim() || boqCode || `变更项 #${idx + 1}`,
        unit: String(it.unit || bl?.unit || bi?.unit || '项').trim(),
        unitPrice,
        priceSource,
        deltaQty,
        amount,
      };
    });

    const netAmount = round2(addAmount - deductAmount);
    const sectionContractAmount = round2(toSafeNumber(secRow?.contract_amount));
    const contractImpactPct =
      sectionContractAmount > 0 ? round2((Math.abs(netAmount) / sectionContractAmount) * 100) : 0;
    const isMajorChange = sectionContractAmount > 0 && contractImpactPct >= majorThresholdPct;
    if (isMajorChange) {
      warnings.push(`本次变更净额绝对值占标段合同价 ${contractImpactPct}%（达到 ${majorThresholdPct}% 阈值），建议按重大变更流程提级审批`);
    }

    const result: ChangeAssessResult = {
      items: assessedItems,
      addAmount,
      deductAmount,
      netAmount,
      sectionContractAmount,
      contractImpactPct,
      majorThresholdPct,
      isMajorChange,
      warnings,
    };
    return { ok: true, data: result };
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
