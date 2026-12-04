/**
 * @module server/modules/health
 * @description 100 分制跨表数据健康体检模块：排查异常工程量、完工滞后结算、缺失单价及超期预警。
 */

import type { FastifyInstance } from 'fastify';
import { isUnitCompleted, type ProjectSettings } from '@pmp/shared';
import { requireProjectModule, type AppContext } from '../core/context.js';
import { collectProjectAlerts } from '../core/notify.js';

export interface HealthIssue {
  severity: 'high' | 'medium' | 'low';
  category: string;
  target: string;
  message: string;
}

export function registerHealthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/projects/:projectId/health/audit', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const completedStages = settings.stageConfig?.completedStages || ['已完工', '已验收', '已竣工', '已结算'];

    const [units, baselines, boqItems, alerts] = await Promise.all([
      ctx.db.query<{ id: string; code: string; name: string; section_id: string | null; current_stage: string; is_settled: number }>(
        'SELECT id, code, name, section_id, current_stage, is_settled FROM work_units WHERE project_id = ?',
        [projectId],
      ),
      ctx.db.query<{ id: string; baseline_qty: number; completed_qty: number; unit_price: number }>(
        'SELECT id, baseline_qty, completed_qty, unit_price FROM boq_section_baselines WHERE project_id = ?',
        [projectId],
      ),
      ctx.db.query<{ code: string; name: string; unit_price: number }>(
        'SELECT code, name, unit_price FROM boq_items WHERE project_id = ?',
        [projectId],
      ),
      collectProjectAlerts(ctx.db, projectId, ['ALL']),
    ]);

    const issues: HealthIssue[] = [];
    let score = 100;

    // 1. 作业单元未绑定标段检查
    for (const u of units) {
      if (!u.section_id) {
        issues.push({
          severity: 'medium',
          category: '主数据归属',
          target: `${u.code} ${u.name}`,
          message: '作业单元未归属到任何标段，将无法被标段权限或结算统计纳入',
        });
        score -= 2;
      }
      if (isUnitCompleted(u.current_stage, completedStages) && u.current_stage !== '已结算' && !u.is_settled) {
        issues.push({
          severity: 'low',
          category: '完工待结算',
          target: `${u.code} ${u.name}`,
          message: `当前处于 [${u.current_stage}] 但尚未办理月度结算入账`,
        });
        score -= 1;
      }
    }

    // 2. 工程量完成超 120% 或异常负数
    for (const bl of baselines) {
      if (bl.completed_qty < 0) {
        issues.push({ severity: 'high', category: '工程量异常', target: bl.id, message: '累计完成工程量为负数' });
        score -= 5;
      } else if (bl.baseline_qty > 0 && bl.completed_qty > bl.baseline_qty * 1.2) {
        issues.push({
          severity: 'medium',
          category: '工程量超限',
          target: bl.id,
          message: `累计完成量 (${bl.completed_qty}) 超过基线总量 (${bl.baseline_qty}) 的 120%`,
        });
        score -= 3;
      }
    }

    // 3. 清单缺失审定单价提醒
    for (const item of boqItems) {
      if (item.unit_price <= 0) {
        issues.push({
          severity: 'low',
          category: '单价缺失',
          target: `${item.code} ${item.name}`,
          message: '清单审定单价为 0，产值计算将按 0.00 计入',
        });
        score -= 1;
      }
    }

    // 4. 逾期台账事项
    for (const a of alerts.filter((x) => x.level === 'overdue')) {
      issues.push({
        severity: 'high',
        category: a.category,
        target: a.title,
        message: `已超过到期日 (${a.dueDate})，请及时处理或续期`,
      });
      score -= 4;
    }

    return {
      ok: true,
      data: {
        score: Math.max(score, 0),
        summary: {
          unitCount: units.length,
          boqCount: boqItems.length,
          issueCount: issues.length,
          highCount: issues.filter((i) => i.severity === 'high').length,
        },
        issues: issues.slice(0, 200),
      },
    };
  });
}
