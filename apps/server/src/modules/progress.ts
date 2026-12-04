/**
 * @module server/modules/progress
 * @description 施工进度管理：作业单元阶段批量推进（默认单向流转，force=true 才允许回退重置）与工程量填报流水。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { round2, toSafeNumber, type ProjectSettings } from '@pmp/shared';
import { nowTimestamp, todayDate } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { syncMilestonesInternal } from './milestones.js';

export function registerProgressRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 批量推进或重置作业单元施工阶段 */
  app.post('/api/v1/projects/:projectId/progress/units/batch', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      unitIds: string[];
      targetStage: string;
      stageDate?: string;
      teamName?: string;
      remark?: string;
      force?: boolean;
    };

    if (!Array.isArray(b.unitIds) || !b.unitIds.length || !b.targetStage) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请选择作业单元与目标阶段' });
    }

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const stages = settings.stageConfig?.stages || [];
    const targetIdx = stages.indexOf(b.targetStage);
    if (targetIdx < 0) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: `目标阶段 [${b.targetStage}] 不在项目阶段配置中` });
    }

    const dateStr = b.stageDate || todayDate();
    const now = nowTimestamp();
    const touchedSections = new Set<string>();
    let updatedCount = 0;

    for (const uid of b.unitIds) {
      const unit = await ctx.db.queryOne<{
        id: string;
        section_id: string | null;
        current_stage: string;
        stage_dates_json: string;
      }>('SELECT id, section_id, current_stage, stage_dates_json FROM work_units WHERE id = ? AND project_id = ?', [
        uid,
        projectId,
      ]);
      if (!unit) continue;
      if (!ctx.rbac.isSectionAllowed(auth.access, unit.section_id)) {
        return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '包含非授权标段单元，禁止批量操作' });
      }

      const curIdx = stages.indexOf(unit.current_stage);
      const isReset = Boolean(b.force && targetIdx === 0);
      // 默认不允许阶段倒退，必须显式传入 force=true 重置回初始阶段
      if (!isReset && curIdx >= 0 && targetIdx < curIdx) {
        return reply.code(400).send({
          ok: false,
          code: 'INVALID_TRANSITION',
          msg: `阶段 [${unit.current_stage}] 不能直接回退到 [${b.targetStage}]，如需重置请启用强制重置`,
        });
      }

      const dates = JSON.parse(unit.stage_dates_json || '{}') as Record<string, string>;
      if (isReset) {
        Object.keys(dates).forEach((k) => delete dates[k]);
      } else {
        dates[b.targetStage] = dateStr;
      }

      await ctx.db.run(
        `UPDATE work_units SET current_stage = ?, stage_dates_json = ?, updated_at = ? WHERE id = ?`,
        [b.targetStage, JSON.stringify(dates), now, unit.id],
      );

      await ctx.db.run(
        `INSERT INTO unit_progress_logs (
          id, project_id, work_unit_id, from_stage, to_stage, is_reset, team_name, remark, operator_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          projectId,
          unit.id,
          unit.current_stage,
          b.targetStage,
          isReset ? 1 : 0,
          b.teamName || '',
          b.remark || '',
          auth.user.id,
          now,
        ],
      );

      if (unit.section_id) touchedSections.add(unit.section_id);
      updatedCount += 1;
    }

    if (touchedSections.size > 0) {
      await syncMilestonesInternal(ctx, projectId, Array.from(touchedSections));
    }

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: b.force ? 'RESET_STAGE' : 'ADVANCE_STAGE',
      resourceType: 'work_unit',
      summary: `批量将 ${updatedCount} 个作业单元状态更新为 [${b.targetStage}]`,
    });

    return { ok: true, data: { updatedCount } };
  });

  /** 查询单个作业单元的流转历史与分阶段施工影像 */
  app.get('/api/v1/projects/:projectId/progress/units/:unitId/history', async (req, reply) => {
    const { projectId, unitId } = req.params as { projectId: string; unitId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;

    const unit = await ctx.db.queryOne<{ section_id: string | null }>(
      'SELECT section_id FROM work_units WHERE id = ? AND project_id = ?',
      [unitId, projectId],
    );
    if (!unit) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '单元不存在' });
    if (!ctx.rbac.isSectionAllowed(auth.access, unit.section_id)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权查看非授权标段进度' });
    }

    const [logs, media] = await Promise.all([
      ctx.db.query(
        `SELECT l.*, u.display_name AS operator_name
         FROM unit_progress_logs l
         LEFT JOIN users u ON u.id = l.operator_id
         WHERE l.project_id = ? AND l.work_unit_id = ?
         ORDER BY l.created_at DESC`,
        [projectId, unitId],
      ),
      ctx.db.query(
        `SELECT id, stage_tag, file_name, mime_type, file_size, created_at
         FROM attachments
         WHERE project_id = ? AND biz_type = 'media' AND biz_id = ?
         ORDER BY created_at DESC`,
        [projectId, unitId],
      ),
    ]);

    return { ok: true, data: { logs, media } };
  });

  /** 工程量本期完成量填报（自动累加并触发里程碑同步） */
  app.post('/api/v1/projects/:projectId/progress/qty', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      baselineId: string;
      deltaQty: number;
      reportDate?: string;
      remark?: string;
    };
    const delta = round2(toSafeNumber(b.deltaQty));
    if (!b.baselineId || delta === 0) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请提供有效的基线行 ID 与非零本期工程量' });
    }

    const bl = await ctx.db.queryOne<{
      id: string;
      section_id: string;
      boq_item_id: string;
      completed_qty: number;
    }>('SELECT id, section_id, boq_item_id, completed_qty FROM boq_section_baselines WHERE id = ? AND project_id = ?', [
      b.baselineId,
      projectId,
    ]);
    if (!bl) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '工程量基线记录不存在' });
    if (!ctx.rbac.isSectionAllowed(auth.access, bl.section_id)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权填报非授权标段工程量' });
    }

    const totalAfter = round2(Math.max(bl.completed_qty + delta, 0));
    const now = nowTimestamp();

    await ctx.db.transaction(async (tx) => {
      await tx.run('UPDATE boq_section_baselines SET completed_qty = ?, updated_at = ? WHERE id = ?', [
        totalAfter,
        now,
        bl.id,
      ]);
      await tx.run(
        `INSERT INTO qty_progress_logs (
          id, project_id, baseline_id, section_id, boq_item_id, delta_qty, total_after, report_date, remark, operator_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          projectId,
          bl.id,
          bl.section_id,
          bl.boq_item_id,
          delta,
          totalAfter,
          b.reportDate || todayDate(),
          b.remark || '',
          auth.user.id,
          now,
        ],
      );
    });

    await syncMilestonesInternal(ctx, projectId, [bl.section_id]);
    return { ok: true, data: { baselineId: bl.id, totalAfter } };
  });

  /** 查询工程量填报流水 */
  app.get('/api/v1/projects/:projectId/progress/qty/logs', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT l.*, s.code AS section_code, b.code AS boq_code, b.name AS boq_name, b.unit
       FROM qty_progress_logs l
       INNER JOIN sections s ON s.id = l.section_id
       INNER JOIN boq_items b ON b.id = l.boq_item_id
       WHERE l.project_id = ?
       ORDER BY l.created_at DESC
       LIMIT 200`,
      [projectId],
    );
    return {
      ok: true,
      data: rows.filter((r) => ctx.rbac.isSectionAllowed(auth.access, String(r.section_id))),
    };
  });
}
