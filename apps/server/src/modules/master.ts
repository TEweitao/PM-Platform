/**
 * @module server/modules/master
 * @description 工程主数据管理：标段、通用作业单元（支持自定义扩展字段筛选）、清单字典（BOQ）、
 * 标段基线、单元工程量明细，以及动态 Excel 示例模板导出与智能列映射导入。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import * as XLSX from 'xlsx';
import {
  calcAdvanceTotal,
  round2,
  toSafeNumber,
  type CustomFieldDef,
  type ProjectSettings,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import { RbacError } from '../core/rbac.js';

/** 读取项目 settings_json */
async function loadProjectSettings(ctx: AppContext, projectId: string): Promise<ProjectSettings> {
  const row = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
    projectId,
  ]);
  return JSON.parse(row?.settings_json || '{}') as ProjectSettings;
}

export function registerMasterRoutes(app: FastifyInstance, ctx: AppContext): void {
  /* ---------------- 标段 / 分包 ---------------- */
  app.get('/api/v1/projects/:projectId/sections', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM sections WHERE project_id = ? ORDER BY code ASC',
      [projectId],
    );
    const filtered = rows.filter((r) => ctx.rbac.isSectionAllowed(auth.access, String(r.id)));
    return { ok: true, data: filtered };
  });

  app.post('/api/v1/projects/:projectId/sections', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'write');
    if (!auth) return;
    if (!auth.access.sectionScopes.includes('ALL')) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '仅全局权限角色可新增标段' });
    }
    const b = (req.body || {}) as Record<string, unknown>;
    const code = String(b.code || '').trim();
    const name = String(b.name || '').trim();
    if (!code || !name) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '标段编码与名称不能为空' });

    const settings = await loadProjectSettings(ctx, projectId);
    const contractAmount = toSafeNumber(b.contractAmount ?? b.contract_amount);
    const provisionalSum = toSafeNumber(b.provisionalSum ?? b.provisional_sum);
    const advanceAmount =
      b.advanceAmount !== undefined
        ? toSafeNumber(b.advanceAmount)
        : calcAdvanceTotal(contractAmount, provisionalSum, settings.settlementRates.advanceRate);

    const id = String(b.id || '') || crypto.randomUUID();
    const now = nowTimestamp();

    await ctx.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO sections (
          id, project_id, code, name, section_type, region_scope, contractor, credit_code, legal_rep,
          pm_name, pm_phone, contract_amount, control_price, float_rate, provisional_sum, safety_fee,
          labor_fee, duration_months, duration_days, bond_amount, advance_amount,
          planned_start_date, planned_end_date, remark, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, code) DO UPDATE SET
          name = excluded.name,
          section_type = excluded.section_type,
          region_scope = excluded.region_scope,
          contractor = excluded.contractor,
          credit_code = excluded.credit_code,
          legal_rep = excluded.legal_rep,
          pm_name = excluded.pm_name,
          pm_phone = excluded.pm_phone,
          contract_amount = excluded.contract_amount,
          control_price = excluded.control_price,
          float_rate = excluded.float_rate,
          provisional_sum = excluded.provisional_sum,
          safety_fee = excluded.safety_fee,
          labor_fee = excluded.labor_fee,
          duration_months = excluded.duration_months,
          duration_days = excluded.duration_days,
          bond_amount = excluded.bond_amount,
          advance_amount = excluded.advance_amount,
          planned_start_date = excluded.planned_start_date,
          planned_end_date = excluded.planned_end_date,
          remark = excluded.remark`,
        [
          id,
          projectId,
          code,
          name,
          String(b.sectionType || b.section_type || '施工'),
          String(b.regionScope || b.region_scope || ''),
          String(b.contractor || ''),
          String(b.creditCode || b.credit_code || ''),
          String(b.legalRep || b.legal_rep || ''),
          String(b.pmName || b.pm_name || ''),
          String(b.pmPhone || b.pm_phone || ''),
          contractAmount,
          toSafeNumber(b.controlPrice ?? b.control_price),
          toSafeNumber(b.floatRate ?? b.float_rate),
          provisionalSum,
          toSafeNumber(b.safetyFee ?? b.safety_fee),
          toSafeNumber(b.laborFee ?? b.labor_fee),
          toSafeNumber(b.durationMonths ?? b.duration_months),
          Math.trunc(toSafeNumber(b.durationDays ?? b.duration_days)),
          toSafeNumber(b.bondAmount ?? b.bond_amount),
          advanceAmount,
          String(b.plannedStartDate || b.planned_start_date || ''),
          String(b.plannedEndDate || b.planned_end_date || ''),
          String(b.remark || ''),
          now,
        ],
      );

      // 施工标段确保自动补齐里程碑矩阵行
      const secRow = await tx.queryOne<{ id: string; section_type: string }>(
        'SELECT id, section_type FROM sections WHERE project_id = ? AND code = ?',
        [projectId, code],
      );
      if (secRow && secRow.section_type === '施工') {
        for (const dim of ['unit', 'qty']) {
          for (const pct of settings.milestonePercents || [25, 50, 75, 100]) {
            await tx.run(
              `INSERT INTO milestones (id, project_id, section_id, dimension, target_percent, status, updated_at)
               VALUES (?, ?, ?, ?, ?, '未到期', ?)
               ON CONFLICT(project_id, section_id, dimension, target_percent) DO NOTHING`,
              [crypto.randomUUID(), projectId, secRow.id, dim, pct, now],
            );
          }
        }
      }
    });

    return { ok: true, data: { code, name, advanceAmount } };
  });

  /* ---------------- 通用作业单元 ---------------- */
  app.get('/api/v1/projects/:projectId/work-units', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;

    const q = req.query as {
      sectionId?: string;
      region?: string;
      stage?: string;
      keyword?: string;
      boqItemId?: string;
      customFilter?: string;
    };

    if (q.sectionId && !ctx.rbac.isSectionAllowed(auth.access, q.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权访问该标段数据' });
    }

    let rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT u.*, s.code AS section_code, s.name AS section_name
       FROM work_units u
       LEFT JOIN sections s ON s.id = u.section_id
       WHERE u.project_id = ?
       ORDER BY u.code ASC`,
      [projectId],
    );

    // 标段数据范围裁剪
    rows = rows.filter((r) => ctx.rbac.isSectionAllowed(auth.access, r.section_id ? String(r.section_id) : null));

    if (q.sectionId) rows = rows.filter((r) => r.section_id === q.sectionId);
    if (q.region) rows = rows.filter((r) => r.region === q.region);
    if (q.stage) rows = rows.filter((r) => r.current_stage === q.stage);

    if (q.keyword) {
      const tokens = q.keyword
        .split(/[\s,;，；\n]+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      if (tokens.length > 0) {
        rows = rows.filter((r) => {
          const hay = `${r.code} ${r.name} ${r.region} ${r.drawing_no} ${r.extra_fields_json}`.toLowerCase();
          return tokens.some((t) => hay.includes(t));
        });
      }
    }

    // 支持按包含某清单项筛选作业单元
    if (q.boqItemId) {
      const matched = await ctx.db.query<{ work_unit_id: string }>(
        'SELECT work_unit_id FROM unit_boq_quantities WHERE project_id = ? AND boq_item_id = ? AND quantity > 0',
        [projectId, q.boqItemId],
      );
      const idSet = new Set(matched.map((m) => m.work_unit_id));
      rows = rows.filter((r) => idSet.has(String(r.id)));
    }

    // 支持自定义字段 JSON 键值过滤（格式 key:value）
    if (q.customFilter && q.customFilter.includes(':')) {
      const [fk, fv] = q.customFilter.split(':');
      rows = rows.filter((r) => {
        const extra = JSON.parse(String(r.extra_fields_json || '{}')) as Record<string, unknown>;
        return String(extra[fk] ?? '') === fv;
      });
    }

    // 查询各单元关联的图纸数量，避免 N+1 查询
    const drawingCounts = await ctx.db.query<{ biz_id: string; cnt: number }>(
      `SELECT biz_id, COUNT(*) AS cnt FROM attachments
       WHERE project_id = ? AND biz_type = 'drawing' GROUP BY biz_id`,
      [projectId],
    );
    const dMap = new Map(drawingCounts.map((d) => [d.biz_id, Number(d.cnt)]));

    return {
      ok: true,
      data: rows.map((r) => ({
        id: r.id,
        sectionId: r.section_id,
        sectionCode: r.section_code || '',
        sectionName: r.section_name || '',
        code: r.code,
        name: r.name,
        region: r.region,
        drawingNo: r.drawing_no,
        estimatedAmount: r.estimated_amount,
        currentStage: r.current_stage,
        stageDates: JSON.parse(String(r.stage_dates_json || '{}')),
        isSettled: Boolean(r.is_settled),
        settledMonthId: r.settled_month_id || '',
        plannedStartDate: r.planned_start_date || '',
        plannedEndDate: r.planned_end_date || '',
        extraFields: JSON.parse(String(r.extra_fields_json || '{}')),
        drawingCount: dMap.get(String(r.id)) || 0,
      })),
    };
  });

  app.post('/api/v1/projects/:projectId/work-units', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'write');
    if (!auth) return;

    const b = (req.body || {}) as Record<string, unknown>;
    const code = String(b.code || '').trim();
    const name = String(b.name || '').trim();
    const sectionId = b.sectionId ? String(b.sectionId) : null;
    if (!code || !name) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '编码与名称不能为空' });

    try {
      if (sectionId) ctx.rbac.assertSectionAllowed(auth.access, sectionId);
      else if (!auth.access.sectionScopes.includes('ALL')) {
        return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '标段受限账号必须归属到授权标段' });
      }
    } catch (err) {
      if (err instanceof RbacError) return reply.code(err.statusCode).send({ ok: false, code: err.code, msg: err.message });
      throw err;
    }

    const id = String(b.id || '') || crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO work_units (
        id, project_id, section_id, code, name, region, drawing_no, estimated_amount,
        current_stage, planned_start_date, planned_end_date, extra_fields_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, code) DO UPDATE SET
        section_id = excluded.section_id,
        name = excluded.name,
        region = excluded.region,
        drawing_no = excluded.drawing_no,
        estimated_amount = excluded.estimated_amount,
        planned_start_date = excluded.planned_start_date,
        planned_end_date = excluded.planned_end_date,
        extra_fields_json = excluded.extra_fields_json,
        updated_at = excluded.updated_at`,
      [
        id,
        projectId,
        sectionId,
        code,
        name,
        String(b.region || ''),
        String(b.drawingNo || ''),
        round2(toSafeNumber(b.estimatedAmount)),
        String(b.currentStage || '未开工'),
        String(b.plannedStartDate || ''),
        String(b.plannedEndDate || ''),
        JSON.stringify(b.extraFields || {}),
        now,
        now,
      ],
    );
    return { ok: true, data: { code, name } };
  });

  app.delete('/api/v1/projects/:projectId/work-units/:unitId', async (req, reply) => {
    const { projectId, unitId } = req.params as { projectId: string; unitId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'write');
    if (!auth) return;
    const row = await ctx.db.queryOne<{ section_id: string | null }>(
      'SELECT section_id FROM work_units WHERE id = ? AND project_id = ?',
      [unitId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '记录不存在' });
    if (!ctx.rbac.isSectionAllowed(auth.access, row.section_id)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权删除非授权标段单元' });
    }
    await ctx.db.run('DELETE FROM work_units WHERE id = ? AND project_id = ?', [unitId, projectId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 查询单个作业单元的工程量清单明细与图纸附件列表 */
  app.get('/api/v1/projects/:projectId/work-units/:unitId/detail', async (req, reply) => {
    const { projectId, unitId } = req.params as { projectId: string; unitId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;

    const unit = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM work_units WHERE id = ? AND project_id = ?',
      [unitId, projectId],
    );
    if (!unit) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '单元不存在' });
    if (!ctx.rbac.isSectionAllowed(auth.access, unit.section_id ? String(unit.section_id) : null)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权查看非授权标段单元详情' });
    }

    const [quantities, drawings] = await Promise.all([
      ctx.db.query<Record<string, unknown>>(
        `SELECT q.*, b.code AS boq_code, b.name AS boq_name, b.category, b.spec, b.unit
         FROM unit_boq_quantities q
         INNER JOIN boq_items b ON b.id = q.boq_item_id
         WHERE q.project_id = ? AND q.work_unit_id = ?
         ORDER BY b.sort_no ASC, b.code ASC`,
        [projectId, unitId],
      ),
      ctx.db.query<Record<string, unknown>>(
        `SELECT id, file_name, mime_type, file_size, created_at
         FROM attachments WHERE project_id = ? AND biz_type = 'drawing' AND biz_id = ?
         ORDER BY created_at DESC`,
        [projectId, unitId],
      ),
    ]);

    return {
      ok: true,
      data: {
        unit: {
          ...unit,
          extraFields: JSON.parse(String(unit.extra_fields_json || '{}')),
          stageDates: JSON.parse(String(unit.stage_dates_json || '{}')),
        },
        quantities,
        drawings,
      },
    };
  });

  /* ---------------- 工程量清单字典 & 标段基线 ---------------- */
  app.get('/api/v1/projects/:projectId/boq-items', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM boq_items WHERE project_id = ? ORDER BY sort_no ASC, code ASC',
      [projectId],
    );
    return {
      ok: true,
      data: rows.map((r) => ({
        id: r.id,
        code: r.code,
        sortNo: r.sort_no,
        category: r.category,
        name: r.name,
        spec: r.spec,
        unit: r.unit,
        unitPrice: r.unit_price,
        workContent: r.work_content,
        calcRule: r.calc_rule,
        extraFields: JSON.parse(String(r.extra_fields_json || '{}')),
      })),
    };
  });

  app.post('/api/v1/projects/:projectId/boq-items', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'write');
    if (!auth) return;
    const b = (req.body || {}) as Record<string, unknown>;
    const code = String(b.code || '').trim();
    const name = String(b.name || '').trim();
    if (!code || !name) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '清单编码与名称不能为空' });

    await ctx.db.run(
      `INSERT INTO boq_items (
        id, project_id, code, sort_no, category, name, spec, unit, unit_price,
        work_content, calc_rule, extra_fields_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, code) DO UPDATE SET
        sort_no = excluded.sort_no,
        category = excluded.category,
        name = excluded.name,
        spec = excluded.spec,
        unit = excluded.unit,
        unit_price = excluded.unit_price,
        work_content = excluded.work_content,
        calc_rule = excluded.calc_rule,
        extra_fields_json = excluded.extra_fields_json`,
      [
        crypto.randomUUID(),
        projectId,
        code,
        Math.trunc(toSafeNumber(b.sortNo)),
        String(b.category || '通用分部'),
        name,
        String(b.spec || ''),
        String(b.unit || '项'),
        round2(toSafeNumber(b.unitPrice)),
        String(b.workContent || ''),
        String(b.calcRule || ''),
        JSON.stringify(b.extraFields || {}),
        nowTimestamp(),
      ],
    );
    return { ok: true, data: { code, name } };
  });

  /** 标段×清单基线汇总矩阵 */
  app.get('/api/v1/projects/:projectId/boq-baselines', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT bl.*, s.code AS section_code, s.name AS section_name,
              b.code AS boq_code, b.name AS boq_name, b.category, b.spec, b.unit
       FROM boq_section_baselines bl
       INNER JOIN sections s ON s.id = bl.section_id
       INNER JOIN boq_items b ON b.id = bl.boq_item_id
       WHERE bl.project_id = ?
       ORDER BY s.code ASC, b.sort_no ASC, b.code ASC`,
      [projectId],
    );
    return { ok: true, data: rows.filter((r) => ctx.rbac.isSectionAllowed(auth.access, String(r.section_id))) };
  });

  /* ---------------- 动态 Excel 示例模板下载 & 智能列映射导入 ---------------- */

  /** 根据项目当前配置的自定义字段实时生成 .xlsx 示例表格 */
  app.get('/api/v1/projects/:projectId/import/template', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;

    const q = req.query as { target?: 'units' | 'boq' | 'unit_quantities' };
    const target = q.target || 'boq';
    const settings = await loadProjectSettings(ctx, projectId);
    const wb = XLSX.utils.book_new();

    if (target === 'boq') {
      const labels = settings.boqCoreLabels;
      const customCols = (settings.boqFields || []).filter((f) => f.includeInTemplate !== false);
      const header = [
        labels.code || '清单编码',
        labels.category || '专业/分部类别',
        labels.name || '清单项名称',
        labels.spec || '规格特征',
        labels.unit || '单位',
        labels.unitPrice || '审定单价(元)',
        '工作内容',
        '计算规则',
        ...customCols.map((f) => f.label),
      ];
      const sample1 = [
        'BOQ-001',
        '主体工程',
        '示例清单项目一',
        '标准规格',
        '项',
        1250.5,
        '含材料供应与安装调试',
        '按设计图示数量计算',
        ...customCols.map((f) => f.placeholder || `示例_${f.label}`),
      ];
      const ws = XLSX.utils.aoa_to_sheet([header, sample1]);
      XLSX.utils.book_append_sheet(wb, ws, '工程量清单字典');
    } else if (target === 'units') {
      const customCols = (settings.unitFields || []).filter((f) => f.includeInTemplate !== false);
      const header = [
        `${settings.unitLabel}编码`,
        `${settings.unitLabel}名称`,
        `所属${settings.sectionLabel}编码`,
        '所属区域',
        '图纸号',
        '估算金额(元)',
        '计划开始日期',
        '计划完成日期',
        ...customCols.map((f) => f.label),
      ];
      const sample1 = [
        'U-001',
        `示例${settings.unitLabel}01`,
        'S01',
        '一区',
        'DWG-001',
        50000,
        '2026-01-15',
        '2026-03-30',
        ...customCols.map((f) => f.placeholder || `示例_${f.label}`),
      ];
      const ws = XLSX.utils.aoa_to_sheet([header, sample1]);
      XLSX.utils.book_append_sheet(wb, ws, `${settings.unitLabel}导入`);
    } else {
      const header = [`${settings.unitLabel}编码`, '清单编码', '工程数量', '单价(元,留空取清单价)'];
      const sample1 = ['U-001', 'BOQ-001', 10, ''];
      const ws = XLSX.utils.aoa_to_sheet([header, sample1]);
      XLSX.utils.book_append_sheet(wb, ws, '单元工程量明细');
    }

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="template_${target}.xlsx"`);
    return reply.send(buf);
  });

  /**
   * 通用列映射导入接口（支持任意表头映射 + 自动将新发现的列注册为项目自定义字段）
   */
  app.post('/api/v1/projects/:projectId/import/commit', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'write');
    if (!auth) return;

    const b = (req.body || {}) as {
      target: 'units' | 'boq' | 'unit_quantities';
      rows: Array<Record<string, unknown>>;
      /** 映射规则：{ [excelColumnName]: targetFieldKey }；custom:<key> 表示扩展字段 */
      columnMap: Record<string, string>;
      /** 需要自动新增并持久化到项目设置的自定义字段定义 */
      newCustomFields?: CustomFieldDef[];
    };

    if (!Array.isArray(b.rows) || b.rows.length === 0) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '导入数据行不能为空' });
    }

    const now = nowTimestamp();
    const settings = await loadProjectSettings(ctx, projectId);
    let insertedOrUpdated = 0;
    const skippedRows: Array<{ row: number; code: string; reason: string }> = [];

    await ctx.db.transaction(async (tx) => {
      // 若本次导入附带新增扩展字段，先持久化至 projects.settings_json
      if (b.newCustomFields?.length && (b.target === 'boq' || b.target === 'units')) {
        const list = b.target === 'boq' ? [...(settings.boqFields || [])] : [...(settings.unitFields || [])];
        for (const nf of b.newCustomFields) {
          if (!list.some((x) => x.key === nf.key)) list.push(nf);
        }
        if (b.target === 'boq') settings.boqFields = list;
        else settings.unitFields = list;
        await tx.run('UPDATE projects SET settings_json = ?, updated_at = ? WHERE id = ?', [
          JSON.stringify(settings),
          now,
          projectId,
        ]);
      }

      if (b.target === 'boq') {
        for (let idx = 0; idx < b.rows.length; idx += 1) {
          const raw = b.rows[idx];
          const mapped: Record<string, unknown> = {};
          const extra: Record<string, unknown> = {};
          for (const [col, targetKey] of Object.entries(b.columnMap || {})) {
            if (!targetKey || raw[col] === undefined) continue;
            if (targetKey.startsWith('custom:')) {
              extra[targetKey.slice(7)] = raw[col];
            } else {
              mapped[targetKey] = raw[col];
            }
          }
          const code = String(mapped.code || '').trim();
          const name = String(mapped.name || '').trim();
          if (!code || !name) {
            skippedRows.push({
              row: idx + 2,
              code: code || '(空)',
              reason: !code ? '缺少必填清单编码' : '缺少必填清单名称',
            });
            continue;
          }
          await tx.run(
            `INSERT INTO boq_items (
              id, project_id, code, sort_no, category, name, spec, unit, unit_price,
              work_content, calc_rule, extra_fields_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(project_id, code) DO UPDATE SET
              category = excluded.category,
              name = excluded.name,
              spec = excluded.spec,
              unit = excluded.unit,
              unit_price = excluded.unit_price,
              work_content = excluded.work_content,
              calc_rule = excluded.calc_rule,
              extra_fields_json = excluded.extra_fields_json`,
            [
              crypto.randomUUID(),
              projectId,
              code,
              idx + 1,
              String(mapped.category || '通用分部'),
              name,
              String(mapped.spec || ''),
              String(mapped.unit || '项'),
              round2(toSafeNumber(mapped.unitPrice)),
              String(mapped.workContent || ''),
              String(mapped.calcRule || ''),
              JSON.stringify(extra),
              now,
            ],
          );
          insertedOrUpdated += 1;
        }
      } else if (b.target === 'units') {
        const secs = await tx.query<{ id: string; code: string }>('SELECT id, code FROM sections WHERE project_id = ?', [
          projectId,
        ]);
        const secByCode = new Map(secs.map((s) => [s.code, s.id]));

        for (let idx = 0; idx < b.rows.length; idx += 1) {
          const raw = b.rows[idx];
          const mapped: Record<string, unknown> = {};
          const extra: Record<string, unknown> = {};
          for (const [col, targetKey] of Object.entries(b.columnMap || {})) {
            if (!targetKey || raw[col] === undefined) continue;
            if (targetKey.startsWith('custom:')) {
              extra[targetKey.slice(7)] = raw[col];
            } else {
              mapped[targetKey] = raw[col];
            }
          }
          const code = String(mapped.code || '').trim();
          const name = String(mapped.name || '').trim();
          if (!code || !name) {
            skippedRows.push({
              row: idx + 2,
              code: code || '(空)',
              reason: !code ? '缺少必填编码' : '缺少必填名称',
            });
            continue;
          }
          const secCode = String(mapped.sectionCode || '').trim();
          let secId: string | null = null;
          if (secCode) {
            const matchedSecId = secByCode.get(secCode);
            if (!matchedSecId) {
              skippedRows.push({
                row: idx + 2,
                code,
                reason: `所属标段编码 [${secCode}] 在本项目中不存在`,
              });
              continue;
            }
            if (!ctx.rbac.isSectionAllowed(auth.access, matchedSecId)) {
              throw new RbacError(403, 'FORBIDDEN_SCOPE', `无权向非授权标段 [${secCode}] 导入数据`);
            }
            secId = matchedSecId;
          } else if (!auth.access.sectionScopes.includes('ALL')) {
            throw new RbacError(403, 'FORBIDDEN_SCOPE', '非全标段权限账号导入作业单元时必须填写已授权的标段编码');
          }
          await tx.run(
            `INSERT INTO work_units (
              id, project_id, section_id, code, name, region, drawing_no, estimated_amount,
              current_stage, planned_start_date, planned_end_date, extra_fields_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '未开工', ?, ?, ?, ?, ?)
            ON CONFLICT(project_id, code) DO UPDATE SET
              section_id = COALESCE(excluded.section_id, work_units.section_id),
              name = excluded.name,
              region = excluded.region,
              drawing_no = excluded.drawing_no,
              estimated_amount = excluded.estimated_amount,
              planned_start_date = excluded.planned_start_date,
              planned_end_date = excluded.planned_end_date,
              extra_fields_json = excluded.extra_fields_json,
              updated_at = excluded.updated_at`,
            [
              crypto.randomUUID(),
              projectId,
              secId,
              code,
              name,
              String(mapped.region || ''),
              String(mapped.drawingNo || ''),
              round2(toSafeNumber(mapped.estimatedAmount)),
              String(mapped.plannedStartDate || ''),
              String(mapped.plannedEndDate || ''),
              JSON.stringify(extra),
              now,
              now,
            ],
          );
          insertedOrUpdated += 1;
        }
      } else if (b.target === 'unit_quantities') {
        const units = await tx.query<{ id: string; code: string; section_id: string | null }>(
          'SELECT id, code, section_id FROM work_units WHERE project_id = ?',
          [projectId],
        );
        const boqs = await tx.query<{ id: string; code: string; unit_price: number }>(
          'SELECT id, code, unit_price FROM boq_items WHERE project_id = ?',
          [projectId],
        );
        const unitMap = new Map(units.map((u) => [u.code, u]));
        const boqMap = new Map(boqs.map((x) => [x.code, x]));

        for (let idx = 0; idx < b.rows.length; idx += 1) {
          const raw = b.rows[idx];
          const mapped: Record<string, unknown> = {};
          for (const [col, targetKey] of Object.entries(b.columnMap || {})) {
            if (targetKey && raw[col] !== undefined) mapped[targetKey] = raw[col];
          }
          const unitCode = String(mapped.unitCode || '').trim();
          const boqCode = String(mapped.boqCode || '').trim();
          const u = unitMap.get(unitCode);
          const item = boqMap.get(boqCode);
          if (!u || !item) {
            skippedRows.push({
              row: idx + 2,
              code: unitCode || '(空)',
              reason: !u
                ? `作业单元编码 [${unitCode || '(空)'}] 不存在`
                : `清单编码 [${boqCode || '(空)'}] 不存在`,
            });
            continue;
          }
          if (!ctx.rbac.isSectionAllowed(auth.access, u.section_id)) {
            throw new RbacError(403, 'FORBIDDEN_SCOPE', `无权向非授权标段单元 [${u.code}] 导入工程量`);
          }
          const qty = toSafeNumber(mapped.quantity);
          const price = mapped.unitPrice !== undefined && mapped.unitPrice !== ''
            ? round2(toSafeNumber(mapped.unitPrice))
            : round2(item.unit_price);
          const amount = round2(qty * price);
          await tx.run(
            `INSERT INTO unit_boq_quantities (id, project_id, work_unit_id, boq_item_id, quantity, unit_price, amount)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(project_id, work_unit_id, boq_item_id) DO UPDATE SET
               quantity = excluded.quantity,
               unit_price = excluded.unit_price,
               amount = excluded.amount`,
            [crypto.randomUUID(), projectId, u.id, item.id, qty, price, amount],
          );
          insertedOrUpdated += 1;
        }

        // 重算标段×清单基线总量与单元估算金额
        await tx.run(
          `UPDATE work_units SET estimated_amount = COALESCE((
            SELECT SUM(amount) FROM unit_boq_quantities q WHERE q.work_unit_id = work_units.id
          ), estimated_amount) WHERE project_id = ?`,
          [projectId],
        );

        const aggBaselines = await tx.query<{
          section_id: string;
          boq_item_id: string;
          total_qty: number;
          unit_price: number;
        }>(
          `SELECT u.section_id, q.boq_item_id, SUM(q.quantity) AS total_qty, MAX(b.unit_price) AS unit_price
           FROM unit_boq_quantities q
           INNER JOIN work_units u ON u.id = q.work_unit_id
           INNER JOIN boq_items b ON b.id = q.boq_item_id
           WHERE q.project_id = ? AND u.section_id IS NOT NULL
           GROUP BY u.section_id, q.boq_item_id`,
          [projectId],
        );
        for (const ab of aggBaselines) {
          const blAmount = round2(ab.total_qty * ab.unit_price);
          await tx.run(
            `INSERT INTO boq_section_baselines (
              id, project_id, section_id, boq_item_id, unit_price, baseline_qty, baseline_amount, completed_qty, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
            ON CONFLICT(project_id, section_id, boq_item_id) DO UPDATE SET
              baseline_qty = excluded.baseline_qty,
              baseline_amount = excluded.baseline_amount,
              unit_price = excluded.unit_price,
              updated_at = excluded.updated_at`,
            [crypto.randomUUID(), projectId, ab.section_id, ab.boq_item_id, ab.unit_price, ab.total_qty, blAmount, now],
          );
        }
      }
    });

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'IMPORT',
      resourceType: b.target,
      summary: `通过列映射导入 ${insertedOrUpdated} 条 [${b.target}] 数据${skippedRows.length > 0 ? `（跳过 ${skippedRows.length} 条异常行）` : ''}`,
    });

    return {
      ok: true,
      data: {
        count: insertedOrUpdated,
        skippedCount: skippedRows.length,
        errors: skippedRows,
        settings,
      },
    };
  });
}
