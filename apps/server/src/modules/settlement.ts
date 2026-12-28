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
  type SettlementVerifyItemInput,
  type SettlementVerifyReport,
  type SettlementVerifyRowResult,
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
   * 月结表逐项智能核验（只读预审，对照清单字典/标段基线单价/合价勾稽/单元归属与防重结算）
   */
  app.post('/api/v1/projects/:projectId/settlement/verify', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'settlement', 'read');
    if (!auth) return;

    const b = (req.body || {}) as {
      sectionId?: string;
      month?: string;
      allowance?: number;
      items?: SettlementVerifyItemInput[];
    };
    const sectionId = String(b.sectionId || '').trim();
    const month = String(b.month || '').trim();
    const items = Array.isArray(b.items) ? b.items : [];
    if (!sectionId || !month || items.length === 0) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '标段、结算月份与明细行不能为空' });
    }
    if (!ctx.rbac.isSectionAllowed(auth.access, sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权核验非授权标段月度结算' });
    }

    const [proj, dup, baselines, boqItems, units] = await Promise.all([
      ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [projectId]),
      ctx.db.queryOne(
        `SELECT id FROM settlement_months
         WHERE project_id = ? AND section_id = ? AND month = ? AND settle_type = '实际' AND status = '已入账'`,
        [projectId, sectionId, month],
      ),
      ctx.db.query<{ boq_code: string; unit_price: number; boq_name: string; spec: string; unit: string }>(
        `SELECT b.code AS boq_code, bl.unit_price, b.name AS boq_name, b.spec, b.unit
         FROM boq_section_baselines bl
         INNER JOIN boq_items b ON b.id = bl.boq_item_id
         WHERE bl.project_id = ? AND bl.section_id = ?`,
        [projectId, sectionId],
      ),
      ctx.db.query<{ code: string; name: string; spec: string; unit: string; unit_price: number }>(
        'SELECT code, name, spec, unit, unit_price FROM boq_items WHERE project_id = ?',
        [projectId],
      ),
      ctx.db.query<{ code: string; section_id: string | null; current_stage: string; is_settled: number }>(
        'SELECT code, section_id, current_stage, is_settled FROM work_units WHERE project_id = ?',
        [projectId],
      ),
    ]);

    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const rates = settings.settlementRates || { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 };
    const completedStages = new Set(settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算']);
    const prepayMap = await computeSectionPrepayMap(ctx, projectId, rates, ['ALL']);
    const prepayBalanceBefore = prepayMap[sectionId]?.balance ?? 0;

    const baselineByCode = new Map(baselines.map((x) => [String(x.boq_code).trim(), x]));
    const boqByCode = new Map(boqItems.map((x) => [String(x.code).trim(), x]));
    const unitByCode = new Map(units.map((x) => [String(x.code).trim(), x]));

    let okCount = 0;
    let warningCount = 0;
    let errorCount = 0;
    let qtyAmount = 0;

    const rows: SettlementVerifyRowResult[] = items.map((raw, idx) => {
      const workUnitCode = String(raw.workUnitCode || '').trim();
      const boqCode = String(raw.boqCode || '').trim();
      const boqName = String(raw.boqName || '').trim();
      const spec = String(raw.spec || '').trim();
      const unit = String(raw.unit || '').trim();
      const unitPrice = round2(toSafeNumber(raw.unitPrice));
      const quantity = toSafeNumber(raw.quantity);
      const computedAmount = round2(unitPrice * quantity);
      const declaredAmount =
        raw.declaredAmount !== undefined && raw.declaredAmount !== null && String(raw.declaredAmount) !== ''
          ? round2(toSafeNumber(raw.declaredAmount))
          : null;

      const state: { hasError: boolean; hasWarn: boolean } = { hasError: false, hasWarn: false };
      let expectedPrice: number | null = null;
      const messages: string[] = [];
      const mark = (lvl: 'warn' | 'error', msg: string) => {
        messages.push(msg);
        if (lvl === 'error') state.hasError = true;
        else state.hasWarn = true;
      };

      // 1. 数量有效性
      if (!(quantity > 0)) {
        mark('error', '工程数量必须大于 0');
      }

      // 2. 清单编码与单价/名称/单位/规格比对
      if (boqCode) {
        const bl = baselineByCode.get(boqCode);
        const bi = boqByCode.get(boqCode);
        if (!bl && !bi) {
          mark('error', `清单编码 [${boqCode}] 不在当前项目字典中`);
        } else {
          expectedPrice = round2(toSafeNumber(bl ? bl.unit_price : bi!.unit_price));
          if (Math.abs(unitPrice - expectedPrice) > 0.01) {
            mark('error', `单价与审定${bl ? '标段基线' : '清单'}不符（申报 ${unitPrice} / 期望 ${expectedPrice}）`);
          }
          const refName = String((bl ? bl.boq_name : bi!.name) || '').trim();
          const refUnit = String((bl ? bl.unit : bi!.unit) || '').trim();
          const refSpec = String((bl ? bl.spec : bi!.spec) || '').trim();
          if (boqName && refName && boqName !== refName) {
            mark('warn', `清单名称差异（申报「${boqName}」/ 字典「${refName}」）`);
          }
          if (unit && refUnit && unit !== refUnit) {
            mark('warn', `计量单位差异（申报「${unit}」/ 字典「${refUnit}」）`);
          }
          if (spec && refSpec && spec !== refSpec) {
            mark('warn', `规格特征与字典不完全一致`);
          }
        }
      }

      // 3. 合价勾稽
      if (declaredAmount !== null && Math.abs(declaredAmount - computedAmount) > 0.01) {
        mark('error', `合价勾稽错误（申报 ${declaredAmount} ≠ 单价×数量 ${computedAmount}）`);
      }

      // 4. 作业单元归属与防重结算
      if (workUnitCode) {
        const u = unitByCode.get(workUnitCode);
        if (!u) {
          mark('error', `作业单元 [${workUnitCode}] 不存在`);
        } else {
          if (u.section_id && u.section_id !== sectionId) {
            mark('error', `作业单元 [${workUnitCode}] 属于其他标段，严禁跨标段结算`);
          }
          if (u.is_settled) {
            mark('error', `作业单元 [${workUnitCode}] 已结算，严禁重复结算`);
          } else if (!completedStages.has(u.current_stage)) {
            mark('warn', `作业单元 [${workUnitCode}] 当前处于「${u.current_stage}」，尚未达到完工统计口径`);
          }
        }
      }

      const status: 'ok' | 'warn' | 'error' = state.hasError ? 'error' : state.hasWarn ? 'warn' : 'ok';
      if (status === 'error') errorCount += 1;
      else if (status === 'warn') warningCount += 1;
      else okCount += 1;
      qtyAmount = round2(qtyAmount + computedAmount);

      return {
        rowIndex: idx + 1,
        status,
        workUnitCode,
        boqCode,
        boqName,
        spec,
        unit,
        unitPrice,
        expectedPrice,
        quantity,
        computedAmount,
        declaredAmount,
        messages,
      };
    });

    const pay = computeSettlementPayment(qtyAmount, toSafeNumber(b.allowance), prepayBalanceBefore, rates);
    const duplicateMonth = Boolean(dup);
    const report: SettlementVerifyReport = {
      ok: errorCount === 0 && !duplicateMonth,
      duplicateMonth,
      totalRows: rows.length,
      okCount,
      warningCount,
      errorCount,
      calc: {
        qtyAmount: pay.qtyAmount,
        allowance: pay.allowance,
        outputValue: pay.outputValue,
        payableAmount: pay.payableAmount,
        advanceDeduction: pay.advanceDeduction,
        actualPay: pay.actualPay,
        prepayBalanceBefore,
        prepayBalanceAfter: round2(Math.max(prepayBalanceBefore - pay.advanceDeduction, 0)),
      },
      rows,
    };

    return { ok: true, data: report };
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
