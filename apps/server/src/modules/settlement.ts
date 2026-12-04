/**
 * @module server/modules/settlement
 * @description 月度结算模块：预付款周转、已验收未结算单元产值预估、服务端按项目配置比例重算入账与防重复回写。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  calcAdvanceTotal,
  computeSettlementPayment,
  round2,
  toSafeNumber,
  type ProjectSettings,
  type SettlementRates,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';

/** 汇总项目各标段预付款周转状态 */
export async function computeSectionPrepayMap(
  ctx: AppContext,
  projectId: string,
  rates: SettlementRates,
  allowedSections: string[],
) {
  const [sections, months] = await Promise.all([
    ctx.db.query<{
      id: string;
      code: string;
      name: string;
      contract_amount: number;
      provisional_sum: number;
      advance_amount: number;
    }>('SELECT id, code, name, contract_amount, provisional_sum, advance_amount FROM sections WHERE project_id = ?', [
      projectId,
    ]),
    ctx.db.query<{ section_id: string; settle_type: string; status: string; advance_deduction: number }>(
      'SELECT section_id, settle_type, status, advance_deduction FROM settlement_months WHERE project_id = ?',
      [projectId],
    ),
  ]);

  const out: Record<
    string,
    {
      sectionId: string;
      sectionCode: string;
      sectionName: string;
      total: number;
      used: number;
      balance: number;
      contractAmount: number;
      provisionalSum: number;
    }
  > = {};

  for (const s of sections) {
    if (!allowedSections.includes('ALL') && !allowedSections.includes(s.id)) continue;
    const total =
      s.advance_amount > 0
        ? round2(s.advance_amount)
        : calcAdvanceTotal(s.contract_amount, s.provisional_sum, rates.advanceRate);
    out[s.id] = {
      sectionId: s.id,
      sectionCode: s.code,
      sectionName: s.name,
      total,
      used: 0,
      balance: total,
      contractAmount: s.contract_amount,
      provisionalSum: s.provisional_sum,
    };
  }

  for (const m of months) {
    if (m.settle_type !== '实际' || m.status !== '已入账') continue;
    const item = out[m.section_id];
    if (!item) continue;
    item.used = round2(item.used + toSafeNumber(m.advance_deduction));
    item.balance = round2(Math.max(item.total - item.used, 0));
  }

  return out;
}

export function registerSettlementRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 获取结算台账、预付款周转状态及当前项目结算比例 */
  app.get('/api/v1/projects/:projectId/settlement/summary', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'settlement', 'read');
    if (!auth) return;

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };

    const [prepayMap, months] = await Promise.all([
      computeSectionPrepayMap(ctx, projectId, rates, auth.access.sectionScopes),
      ctx.db.query<Record<string, unknown>>(
        `SELECT sm.*, s.code AS section_code, s.name AS section_name
         FROM settlement_months sm
         INNER JOIN sections s ON s.id = sm.section_id
         WHERE sm.project_id = ?
         ORDER BY sm.month DESC, s.code ASC`,
        [projectId],
      ),
    ]);

    const visibleMonths = months.filter((m) => ctx.rbac.isSectionAllowed(auth.access, String(m.section_id)));
    return {
      ok: true,
      data: {
        list: visibleMonths,
        prepay: prepayMap,
        rates,
      },
    };
  });

  /** 结算产值预估（统计已验收/已竣工但尚未结算的作业单元） */
  app.get('/api/v1/projects/:projectId/settlement/estimate', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'settlement', 'read');
    if (!auth) return;

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };
    const prepayMap = await computeSectionPrepayMap(ctx, projectId, rates, auth.access.sectionScopes);

    const units = await ctx.db.query<{
      id: string;
      section_id: string | null;
      code: string;
      name: string;
      current_stage: string;
      estimated_amount: number;
      is_settled: number;
    }>(
      `SELECT id, section_id, code, name, current_stage, estimated_amount, is_settled
       FROM work_units
       WHERE project_id = ? AND is_settled = 0`,
      [projectId],
    );

    const eligibleStages = new Set(['已验收', '已竣工']);
    const grouped: Record<string, { sectionId: string; unitCount: number; qtyAmount: number }> = {};

    for (const u of units) {
      if (!u.section_id || !ctx.rbac.isSectionAllowed(auth.access, u.section_id)) continue;
      if (!eligibleStages.has(u.current_stage)) continue;
      const g = grouped[u.section_id] || { sectionId: u.section_id, unitCount: 0, qtyAmount: 0 };
      g.unitCount += 1;
      g.qtyAmount = round2(g.qtyAmount + toSafeNumber(u.estimated_amount));
      grouped[u.section_id] = g;
    }

    const estimates = Object.values(grouped).map((g) => {
      const pre = prepayMap[g.sectionId];
      const pay = computeSettlementPayment(g.qtyAmount, 0, pre?.balance ?? 0, rates);
      return {
        sectionId: g.sectionId,
        sectionCode: pre?.sectionCode || '',
        sectionName: pre?.sectionName || '',
        eligibleUnitCount: g.unitCount,
        ...pay,
      };
    });

    return { ok: true, data: { estimates, rates } };
  });

  /**
   * 核验入账（核心红线：绝不信任前端传入总额，全部在服务端重新逐行求和并按项目配置比例计算；
   * 同一标段同一月份防重复；已结算作业单元防重复并自动回写 is_settled = 1）
   */
  app.post('/api/v1/projects/:projectId/settlement/commit', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'settlement', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      sectionId: string;
      month: string;
      allowance?: number;
      remark?: string;
      items: Array<{
        workUnitCode?: string;
        boqCode?: string;
        boqName?: string;
        spec?: string;
        unit?: string;
        unitPrice: number;
        quantity: number;
      }>;
    };

    if (!b.sectionId || !b.month || !Array.isArray(b.items) || b.items.length === 0) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '标段、结算月份与明细行不能为空' });
    }
    if (!ctx.rbac.isSectionAllowed(auth.access, b.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权提交非授权标段月度结算' });
    }

    // 防重复：同标段同月份已入账拦截
    const dup = await ctx.db.queryOne(
      `SELECT id FROM settlement_months
       WHERE project_id = ? AND section_id = ? AND month = ? AND settle_type = '实际' AND status = '已入账'`,
      [projectId, b.sectionId, b.month.trim()],
    );
    if (dup) {
      return reply.code(409).send({ ok: false, code: 'DUPLICATE_SETTLEMENT', msg: '该标段该月份已入账，严禁重复提交' });
    }

    // 校验待入账涉及的作业单元是否已被结算过
    const unitCodes = Array.from(new Set(b.items.map((x) => String(x.workUnitCode || '').trim()).filter(Boolean)));
    if (unitCodes.length > 0) {
      const units = await ctx.db.query<{ code: string; is_settled: number }>(
        'SELECT code, is_settled FROM work_units WHERE project_id = ?',
        [projectId],
      );
      const settledSet = new Set(units.filter((u) => u.is_settled).map((u) => u.code));
      const conflict = unitCodes.find((c) => settledSet.has(c));
      if (conflict) {
        return reply.code(409).send({
          ok: false,
          code: 'UNIT_ALREADY_SETTLED',
          msg: `作业单元 [${conflict}] 已完成结算入账，禁止重复结算`,
        });
      }
    }

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };
    const prepayMap = await computeSectionPrepayMap(ctx, projectId, rates, ['ALL']);
    const balance = prepayMap[b.sectionId]?.balance ?? 0;

    // 服务端逐行重新计算小计与合价，严禁信任前端传入金额
    const cleanItems = b.items.map((it) => {
      const price = round2(toSafeNumber(it.unitPrice));
      const qty = toSafeNumber(it.quantity);
      const amt = round2(price * qty);
      return { ...it, unitPrice: price, quantity: qty, amount: amt };
    });
    const qtyAmount = round2(cleanItems.reduce((s, it) => s + it.amount, 0));
    const calc = computeSettlementPayment(qtyAmount, toSafeNumber(b.allowance), balance, rates);

    const monthId = crypto.randomUUID();
    const now = nowTimestamp();

    await ctx.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO settlement_months (
          id, project_id, section_id, month, settle_type, status,
          qty_amount, allowance, output_value, payable_amount, advance_deduction, actual_pay,
          rates_snapshot_json, remark, created_by, created_at
        ) VALUES (?, ?, ?, ?, '实际', '已入账', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          monthId,
          projectId,
          b.sectionId,
          b.month.trim(),
          calc.qtyAmount,
          calc.allowance,
          calc.outputValue,
          calc.payableAmount,
          calc.advanceDeduction,
          calc.actualPay,
          JSON.stringify(rates),
          b.remark || '',
          auth.user.id,
          now,
        ],
      );

      for (const it of cleanItems) {
        await tx.run(
          `INSERT INTO settlement_items (
            id, project_id, settlement_month_id, work_unit_code, boq_code, boq_name, spec, unit, unit_price, quantity, amount
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            crypto.randomUUID(),
            projectId,
            monthId,
            it.workUnitCode || '',
            it.boqCode || '',
            it.boqName || '',
            it.spec || '',
            it.unit || '',
            it.unitPrice,
            it.quantity,
            it.amount,
          ],
        );
      }

      for (const code of unitCodes) {
        await tx.run(
          `UPDATE work_units SET is_settled = 1, settled_month_id = ?, current_stage = '已结算', updated_at = ?
           WHERE project_id = ? AND code = ?`,
          [monthId, now, projectId, code],
        );
      }
    });

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'SETTLE_COMMIT',
      resourceType: 'settlement',
      resourceId: monthId,
      summary: `提交 ${b.month} 月度结算入账，核定产值 ${calc.outputValue} 元，实付 ${calc.actualPay} 元`,
    });

    return { ok: true, data: { id: monthId, ...calc } };
  });
}
