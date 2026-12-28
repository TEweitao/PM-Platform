/**
 * @module server/modules/milestones
 * @description 项目里程碑矩阵（按项目配置的百分比刻度与标段自动生成，支持人工修订与按实时完成率一键同步）。
 */

import type { FastifyInstance } from 'fastify';
import { calcRatePercent, isUnitCompleted, type ProjectSettings } from '@pmp/shared';
import { nowTimestamp, todayDate } from '../db/client.js';
import { requireProjectModule, type AppContext } from '../core/context.js';

/** 内部复用：根据当前实时单元完工率与工程量产值完成率重算里程碑状态 */
export async function syncMilestonesInternal(
  ctx: AppContext,
  projectId: string,
  sectionIds?: string[],
): Promise<number> {
  const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
    projectId,
  ]);
  const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
  const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];

  const [units, baselines, rows] = await Promise.all([
    ctx.db.query<{ section_id: string | null; current_stage: string }>(
      'SELECT section_id, current_stage FROM work_units WHERE project_id = ?',
      [projectId],
    ),
    ctx.db.query<{ section_id: string; unit_price: number; baseline_qty: number; completed_qty: number }>(
      'SELECT section_id, unit_price, baseline_qty, completed_qty FROM boq_section_baselines WHERE project_id = ?',
      [projectId],
    ),
    ctx.db.query<{ id: string; section_id: string; dimension: string; target_percent: number; planned_date: string; status: string }>(
      'SELECT id, section_id, dimension, target_percent, planned_date, status FROM milestones WHERE project_id = ?',
      [projectId],
    ),
  ]);

  const unitRateMap = new Map<string, number>();
  const qtyRateMap = new Map<string, number>();

  const secGroupUnit = new Map<string, { total: number; done: number }>();
  for (const u of units) {
    if (!u.section_id) continue;
    const g = secGroupUnit.get(u.section_id) || { total: 0, done: 0 };
    g.total += 1;
    if (isUnitCompleted(u.current_stage, completedStages)) g.done += 1;
    secGroupUnit.set(u.section_id, g);
  }
  for (const [sid, g] of secGroupUnit.entries()) {
    unitRateMap.set(sid, calcRatePercent(g.done, g.total));
  }

  const secGroupQty = new Map<string, { base: number; done: number }>();
  for (const b of baselines) {
    if (b.unit_price <= 0) continue;
    const g = secGroupQty.get(b.section_id) || { base: 0, done: 0 };
    g.base += b.baseline_qty * b.unit_price;
    g.done += b.completed_qty * b.unit_price;
    secGroupQty.set(b.section_id, g);
  }
  for (const [sid, g] of secGroupQty.entries()) {
    qtyRateMap.set(sid, calcRatePercent(g.done, g.base));
  }

  const today = todayDate();
  const now = nowTimestamp();
  let updated = 0;

  for (const m of rows) {
    if (sectionIds && !sectionIds.includes(m.section_id)) continue;
    const rate = m.dimension === 'unit' ? (unitRateMap.get(m.section_id) ?? 0) : (qtyRateMap.get(m.section_id) ?? 0);
    let nextStatus = '未到期';
    let actualDate = '';

    if (rate >= m.target_percent) {
      nextStatus = m.planned_date && today > m.planned_date ? '逾期完成' : '按期达成';
      actualDate = today;
    } else if (m.planned_date && today > m.planned_date) {
      nextStatus = '已延期';
    }

    if (nextStatus !== m.status) {
      await ctx.db.run(
        `UPDATE milestones SET status = ?, actual_date = CASE WHEN ? <> '' AND actual_date = '' THEN ? ELSE actual_date END, updated_at = ? WHERE id = ?`,
        [nextStatus, actualDate, actualDate, now, m.id],
      );
      updated += 1;
    }
  }
  return updated;
}

export function registerMilestoneRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 获取里程碑矩阵 */
  app.get('/api/v1/projects/:projectId/milestones', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'milestones', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT m.*, s.code AS section_code, s.name AS section_name
       FROM milestones m
       INNER JOIN sections s ON s.id = m.section_id
       WHERE m.project_id = ?
       ORDER BY s.code ASC, m.dimension ASC, m.target_percent ASC`,
      [projectId],
    );
    return {
      ok: true,
      data: rows.filter((r) => ctx.rbac.isSectionAllowed(auth.access, String(r.section_id))),
    };
  });

  /** 人工修改单个里程碑节点日期或状态 */
  app.patch('/api/v1/projects/:projectId/milestones/:milestoneId', async (req, reply) => {
    const { projectId, milestoneId } = req.params as { projectId: string; milestoneId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'milestones', 'write');
    if (!auth) return;

    const row = await ctx.db.queryOne<{ section_id: string }>(
      'SELECT section_id FROM milestones WHERE id = ? AND project_id = ?',
      [milestoneId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '里程碑不存在' });
    if (!ctx.rbac.isSectionAllowed(auth.access, row.section_id)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权修改非授权标段里程碑' });
    }

    const b = (req.body || {}) as { plannedDate?: string; actualDate?: string; status?: string; remark?: string };
    await ctx.db.run(
      `UPDATE milestones SET
        planned_date = COALESCE(?, planned_date),
        actual_date = COALESCE(?, actual_date),
        status = COALESCE(?, status),
        remark = COALESCE(?, remark),
        updated_at = ?
       WHERE id = ?`,
      [b.plannedDate ?? null, b.actualDate ?? null, b.status ?? null, b.remark ?? null, nowTimestamp(), milestoneId],
    );
    return { ok: true, data: { updated: true } };
  });

  /** 一键按完成率自动同步里程碑状态 */
  app.post('/api/v1/projects/:projectId/milestones/sync', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'milestones', 'write');
    if (!auth) return;
    const scopeIds = auth.access.sectionScopes.includes('ALL') ? undefined : auth.access.sectionScopes;
    const updatedCount = await syncMilestonesInternal(ctx, projectId, scopeIds);
    return { ok: true, data: { updatedCount } };
  });
}
