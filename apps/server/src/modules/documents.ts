/**
 * @module server/modules/documents
 * @description 自定义文档模板与电子签章中心路由：
 *              支持模板导入与字段映射、电子章授权管理、规格字段上下文自动装配、多格式文档渲染及自动归档。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  createDefaultProjectSettings,
  formatChineseDate,
  toChineseCurrency,
  type DocBizType,
  type DocFieldBinding,
  type DocGenerationRecord,
  type DocSealRecord,
  type DocSealSlot,
  type DocTemplateFormat,
  type DocTemplateRecord,
  type ProjectRoleCode,
  type ProjectSettings,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, writeAuditLog, type AppContext } from '../core/context.js';
import {
  buildDocVariableCatalog,
  buildDocxPreviewHtml,
  buildXlsxPreviewHtml,
  createPresetDocxChangeOrder,
  createPresetHtmlNotice,
  createPresetXlsxSettlement,
  parseDocxTemplate,
  parseHtmlTemplate,
  parseXlsxTemplate,
  renderDocxTemplate,
  renderHtmlTemplate,
  renderXlsxTemplate,
  resolveFieldValue,
  type SealRenderAsset,
} from './doc-engine.js';

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw) as T;
    if (raw && typeof raw === 'object') return raw as T;
  } catch {
    // 忽略脏 JSON
  }
  return fallback;
}

function rowToTemplate(r: Record<string, unknown>): DocTemplateRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    name: String(r.name),
    category: String(r.category || '通用文书'),
    bizType: (r.biz_type as DocBizType) || 'general',
    format: (r.format as DocTemplateFormat) || 'html',
    description: String(r.description || ''),
    fileName: String(r.file_name || ''),
    htmlContent: String(r.html_content || ''),
    fieldsSchema: safeJsonParse<DocFieldBinding[]>(r.fields_schema_json, []),
    sealSlots: safeJsonParse<DocSealSlot[]>(r.seal_slots_json, []),
    version: Number(r.version || 1),
    isActive: Number(r.is_active ?? 1) === 1,
    createdBy: String(r.created_by || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

function rowToSeal(r: Record<string, unknown>, isSuperAdmin: boolean, roleCode: string): DocSealRecord {
  const allowedRoles = safeJsonParse<ProjectRoleCode[]>(r.allowed_roles_json, ['owner_admin']);
  const isActive = Number(r.is_active ?? 1) === 1;
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    name: String(r.name),
    ownerOrg: String(r.owner_org || ''),
    sealType: String(r.seal_type || '公章'),
    widthMm: Number(r.width_mm || 42),
    heightMm: Number(r.height_mm || 42),
    allowedRoles,
    requireConfirm: Number(r.require_confirm ?? 1) === 1,
    isActive,
    canUse: isActive && (isSuperAdmin || allowedRoles.includes(roleCode as ProjectRoleCode)),
    createdBy: String(r.created_by || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

function rowToGeneration(r: Record<string, unknown>): DocGenerationRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    sectionId: r.section_id ? String(r.section_id) : null,
    templateId: String(r.template_id),
    templateName: String(r.template_name || ''),
    templateVersion: Number(r.template_version || 1),
    format: (r.format as DocTemplateFormat) || 'html',
    docNo: String(r.doc_no || ''),
    title: String(r.title || ''),
    bizType: String(r.biz_type || 'general'),
    bizId: String(r.biz_id || ''),
    fileName: String(r.file_name || ''),
    attachmentId: r.attachment_id ? String(r.attachment_id) : undefined,
    sealIds: safeJsonParse<string[]>(r.seal_ids_json, []),
    snapshot: safeJsonParse<Record<string, unknown>>(r.snapshot_json, {}),
    renderedHtml: String(r.rendered_html || ''),
    fileSha256: String(r.file_sha256 || ''),
    createdBy: String(r.created_by || ''),
    createdAt: String(r.created_at || ''),
  };
}

/** 读取项目主信息与动态配置 */
async function loadProjectWithSettings(
  ctx: AppContext,
  projectId: string,
): Promise<{ project: Record<string, unknown>; settings: ProjectSettings } | null> {
  const proj = await ctx.db.queryOne<Record<string, unknown>>(
    'SELECT id, code, name, description, settings_json FROM projects WHERE id = ?',
    [projectId],
  );
  if (!proj) return null;
  const parsed = safeJsonParse<Partial<ProjectSettings>>(proj.settings_json, {});
  const defaults = createDefaultProjectSettings();
  const settings: ProjectSettings = {
    ...defaults,
    ...parsed,
    boqCoreLabels: { ...defaults.boqCoreLabels, ...(parsed.boqCoreLabels || {}) },
    stageConfig: { ...defaults.stageConfig, ...(parsed.stageConfig || {}) },
    settlementRates: { ...defaults.settlementRates, ...(parsed.settlementRates || {}) },
  };
  return { project: proj, settings };
}

/** 根据业务类型与记录 ID 装配上下文变量字典、循环明细与归属标段 ID */
async function assembleBusinessContext(
  ctx: AppContext,
  projectId: string,
  proj: Record<string, unknown>,
  bizType: DocBizType,
  bizId: string,
): Promise<{
  ctxData: Record<string, unknown>;
  loops: Record<string, Record<string, unknown>[]>;
  sectionId: string | null;
  defaultTitle: string;
  defaultDocNo: string;
}> {
  const today = nowTimestamp().slice(0, 10);
  const ctxData: Record<string, unknown> = {
    project: {
      id: proj.id,
      code: proj.code,
      name: proj.name,
      description: proj.description || '',
      ownerOrg: proj.name,
    },
    today,
    today_cn: formatChineseDate(today),
    section: {},
    unit: { extra: {} },
    ledger: { payload: {} },
    settlement: {},
  };
  const loops: Record<string, Record<string, unknown>[]> = { items: [] };
  let sectionId: string | null = null;
  let defaultTitle = String(proj.name || '工程项目文档');
  let defaultDocNo = `DOC-${today.replace(/-/g, '')}`;

  const loadSection = async (sid: string | null) => {
    if (!sid) return;
    const sec = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM sections WHERE id = ? AND project_id = ?',
      [sid, projectId],
    );
    if (sec) {
      ctxData.section = {
        ...sec,
        contract_amount_cn: toChineseCurrency(Number(sec.contract_amount || 0)),
      };
    }
  };

  if (bizType === 'section' && bizId) {
    sectionId = bizId;
    await loadSection(sectionId);
    const sec = ctxData.section as Record<string, unknown>;
    defaultTitle = String(sec.name || defaultTitle);
    defaultDocNo = String(sec.code || defaultDocNo);
  } else if (bizType === 'unit' && bizId) {
    const unit = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM work_units WHERE id = ? AND project_id = ?',
      [bizId, projectId],
    );
    if (unit) {
      sectionId = unit.section_id ? String(unit.section_id) : null;
      await loadSection(sectionId);
      ctxData.unit = {
        ...unit,
        extra: safeJsonParse<Record<string, unknown>>(unit.extra_fields_json, {}),
      };
      defaultTitle = `[${unit.code}] ${unit.name}`;
      defaultDocNo = String(unit.code || defaultDocNo);

      const qRows = await ctx.db.query<Record<string, unknown>>(
        `SELECT q.quantity, q.amount, b.code AS boq_code, b.name AS boq_name, b.spec, b.unit, b.unit_price
         FROM unit_boq_quantities q
         JOIN boq_items b ON b.id = q.boq_item_id
         WHERE q.work_unit_id = ? AND q.project_id = ?
         ORDER BY b.sort_no ASC, b.code ASC`,
        [bizId, projectId],
      );
      loops.items = qRows;
    }
  } else if (bizType === 'ledger' && bizId) {
    const rec = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM ledger_records WHERE id = ? AND project_id = ?',
      [bizId, projectId],
    );
    if (rec) {
      sectionId = rec.section_id ? String(rec.section_id) : null;
      await loadSection(sectionId);
      const payload = safeJsonParse<Record<string, unknown>>(rec.payload_json, {});
      ctxData.ledger = {
        ...rec,
        amount_cn: toChineseCurrency(Number(rec.amount || 0)),
        record_date_cn: formatChineseDate(String(rec.record_date || today)),
        payload,
      };
      defaultTitle = String(rec.title || defaultTitle);
      defaultDocNo = String(rec.record_no || defaultDocNo);

      if (rec.work_unit_code) {
        const unit = await ctx.db.queryOne<Record<string, unknown>>(
          'SELECT * FROM work_units WHERE project_id = ? AND code = ?',
          [projectId, String(rec.work_unit_code)],
        );
        if (unit) {
          ctxData.unit = {
            ...unit,
            extra: safeJsonParse<Record<string, unknown>>(unit.extra_fields_json, {}),
          };
          const qRows = await ctx.db.query<Record<string, unknown>>(
            `SELECT q.quantity, q.amount, b.code AS boq_code, b.name AS boq_name, b.spec, b.unit, b.unit_price
             FROM unit_boq_quantities q
             JOIN boq_items b ON b.id = q.boq_item_id
             WHERE q.work_unit_id = ? AND q.project_id = ?`,
            [String(unit.id), projectId],
          );
          loops.items = qRows;
        }
      }
    }
  } else if (bizType === 'settlement' && bizId) {
    const sm = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM settlement_months WHERE id = ? AND project_id = ?',
      [bizId, projectId],
    );
    if (sm) {
      sectionId = sm.section_id ? String(sm.section_id) : null;
      await loadSection(sectionId);
      ctxData.settlement = {
        ...sm,
        actual_pay_cn: toChineseCurrency(Number(sm.actual_pay || 0)),
        output_value_cn: toChineseCurrency(Number(sm.output_value || 0)),
      };
      defaultTitle = `${sm.month} 月度结算审核表`;
      defaultDocNo = `SET-${String(sm.month || '').replace(/[^0-9]/g, '')}`;
      const sItems = await ctx.db.query<Record<string, unknown>>(
        'SELECT * FROM settlement_items WHERE settlement_month_id = ? AND project_id = ? ORDER BY boq_code ASC',
        [bizId, projectId],
      );
      loops.items = sItems;
    }
  }

  return { ctxData, loops, sectionId, defaultTitle, defaultDocNo };
}

export function registerDocumentRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 1. 获取当前项目文档变量字典（含动态自定义字段） */
  app.get('/api/v1/projects/:projectId/docs/variables', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;
    const loaded = await loadProjectWithSettings(ctx, projectId);
    if (!loaded) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '项目不存在' });
    return { ok: true, data: buildDocVariableCatalog(loaded.settings) };
  });

  /** 2. 查询模板列表 */
  app.get('/api/v1/projects/:projectId/docs/templates', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;
    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM doc_templates WHERE project_id = ? ORDER BY updated_at DESC',
      [projectId],
    );
    return { ok: true, data: rows.map(rowToTemplate) };
  });

  /** 3. 导入或新建文档模板（支持 multipart 文件上传 .docx/.xlsx/.html 或 JSON HTML 模板） */
  app.post('/api/v1/projects/:projectId/docs/templates', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'write');
    if (!auth) return;

    const loaded = await loadProjectWithSettings(ctx, projectId);
    if (!loaded) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '项目不存在' });

    let name = '';
    let category = '通用文书';
    let bizType: DocBizType = 'general';
    let format: DocTemplateFormat = 'html';
    let description = '';
    let htmlContent = '';
    let fileName = '';
    let fileBuf: Buffer | null = null;

    if (req.isMultipart()) {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          fileName = part.filename || 'template.docx';
          fileBuf = await part.toBuffer();
        } else {
          const val = String(part.value || '').trim();
          if (part.fieldname === 'name') name = val;
          else if (part.fieldname === 'category' && val) category = val;
          else if (part.fieldname === 'bizType' && val) bizType = val as DocBizType;
          else if (part.fieldname === 'description') description = val;
          else if (part.fieldname === 'format' && val) format = val as DocTemplateFormat;
          else if (part.fieldname === 'htmlContent') htmlContent = String(part.value || '');
        }
      }
      if (fileBuf && fileName) {
        const lower = fileName.toLowerCase();
        if (lower.endsWith('.docx')) format = 'docx';
        else if (lower.endsWith('.xlsx')) format = 'xlsx';
        else if (lower.endsWith('.html') || lower.endsWith('.htm')) {
          format = 'html';
          htmlContent = fileBuf.toString('utf8');
        } else {
          return reply.code(400).send({ ok: false, code: 'UNSUPPORTED_FORMAT', msg: '仅支持上传 .docx、.xlsx 或 .html 模板文件' });
        }
      }
    } else {
      const body = (req.body || {}) as Record<string, unknown>;
      name = String(body.name || '').trim();
      category = String(body.category || '通用文书').trim();
      bizType = (String(body.bizType || 'general') as DocBizType) || 'general';
      format = (String(body.format || 'html') as DocTemplateFormat) || 'html';
      description = String(body.description || '');
      htmlContent = String(body.htmlContent || '');
    }

    if (!name) name = fileName ? fileName.replace(/\.(docx|xlsx|html?)$/i, '') : '新建文档模板';
    if (format === 'html' && !htmlContent.trim()) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: 'HTML 模板内容不能为空' });
    }
    if ((format === 'docx' || format === 'xlsx') && !fileBuf) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请上传 .docx 或 .xlsx 模板文件' });
    }

    let parsed;
    try {
      if (format === 'docx' && fileBuf) {
        parsed = await parseDocxTemplate(fileBuf, loaded.settings);
      } else if (format === 'xlsx' && fileBuf) {
        parsed = await parseXlsxTemplate(fileBuf, loaded.settings);
      } else {
        parsed = parseHtmlTemplate(htmlContent, loaded.settings);
      }
    } catch (err) {
      return reply.code(400).send({ ok: false, code: 'PARSE_ERROR', msg: `模板解析失败：${(err as Error).message}` });
    }

    let storageDriver = 'local';
    let storageKey = '';
    if (fileBuf && (format === 'docx' || format === 'xlsx')) {
      const stored = await ctx.storage.putObject(
        projectId,
        'doc_templates',
        fileName || `template.${format}`,
        fileBuf,
        format === 'docx'
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      storageDriver = stored.driver;
      storageKey = stored.storageKey;
    }

    const id = crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO doc_templates (
        id, project_id, name, category, biz_type, format, description, file_name,
        storage_driver, storage_key, html_content, fields_schema_json, seal_slots_json,
        version, is_active, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        projectId,
        name,
        category,
        bizType,
        format,
        description,
        fileName || `${name}.${format}`,
        storageDriver,
        storageKey,
        htmlContent,
        JSON.stringify(parsed.fields),
        JSON.stringify(parsed.sealSlots),
        1,
        1,
        auth.user.id,
        now,
        now,
      ],
    );

    const created = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM doc_templates WHERE id = ?', [id]);
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'DOC_TEMPLATE_CREATE',
      resourceType: 'doc_template',
      resourceId: id,
      summary: `导入文档模板「${name}」(${format})，识别字段 ${parsed.fields.length} 个、章位 ${parsed.sealSlots.length} 个`,
    });

    return { ok: true, data: rowToTemplate(created!) };
  });

  /** 4. 一键导入内置预设样板（notice_html / change_docx / settlement_xlsx / all） */
  app.post('/api/v1/projects/:projectId/docs/templates/preset', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'write');
    if (!auth) return;

    const loaded = await loadProjectWithSettings(ctx, projectId);
    if (!loaded) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '项目不存在' });

    const body = (req.body || {}) as { preset?: 'notice_html' | 'change_docx' | 'settlement_xlsx' | 'all' };
    const targets = body.preset && body.preset !== 'all' ? [body.preset] : ['notice_html', 'change_docx', 'settlement_xlsx'];
    const now = nowTimestamp();
    const createdList: DocTemplateRecord[] = [];

    for (const key of targets) {
      const id = crypto.randomUUID();
      if (key === 'notice_html') {
        const html = createPresetHtmlNotice();
        const parsed = parseHtmlTemplate(html, loaded.settings);
        await ctx.db.run(
          `INSERT INTO doc_templates (
            id, project_id, name, category, biz_type, format, description, file_name,
            storage_driver, storage_key, html_content, fields_schema_json, seal_slots_json,
            version, is_active, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local', '', ?, ?, ?, 1, 1, ?, ?, ?)`,
          [
            id,
            projectId,
            '监理/履约工作通知书（标准A4）',
            '监理与履约函件',
            'ledger',
            'html',
            '支持直接带红章打印与导出 PDF 的标准工程通知书',
            '监理工作通知书.html',
            html,
            JSON.stringify(parsed.fields),
            JSON.stringify(parsed.sealSlots),
            auth.user.id,
            now,
            now,
          ],
        );
      } else if (key === 'change_docx') {
        const buf = await createPresetDocxChangeOrder();
        const parsed = await parseDocxTemplate(buf, loaded.settings);
        const stored = await ctx.storage.putObject(
          projectId,
          'doc_templates',
          '工程变更签证审批单.docx',
          buf,
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        );
        await ctx.db.run(
          `INSERT INTO doc_templates (
            id, project_id, name, category, biz_type, format, description, file_name,
            storage_driver, storage_key, html_content, fields_schema_json, seal_slots_json,
            version, is_active, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 1, 1, ?, ?, ?)`,
          [
            id,
            projectId,
            '工程变更签证审批单（Word）',
            '工程变更签证',
            'ledger',
            'docx',
            '包含人民币中文大写、明细循环表格与双电子章锚点',
            '工程变更签证审批单.docx',
            stored.driver,
            stored.storageKey,
            JSON.stringify(parsed.fields),
            JSON.stringify(parsed.sealSlots),
            auth.user.id,
            now,
            now,
          ],
        );
      } else if (key === 'settlement_xlsx') {
        const buf = await createPresetXlsxSettlement();
        const parsed = await parseXlsxTemplate(buf, loaded.settings);
        const stored = await ctx.storage.putObject(
          projectId,
          'doc_templates',
          '月度工程结算审核表.xlsx',
          buf,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
        await ctx.db.run(
          `INSERT INTO doc_templates (
            id, project_id, name, category, biz_type, format, description, file_name,
            storage_driver, storage_key, html_content, fields_schema_json, seal_slots_json,
            version, is_active, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 1, 1, ?, ?, ?)`,
          [
            id,
            projectId,
            '月度工程结算审核表（Excel）',
            '月度结算',
            'settlement',
            'xlsx',
            '包含应付实付金额大写、清单核验明细循环与电子盖章区',
            '月度工程结算审核表.xlsx',
            stored.driver,
            stored.storageKey,
            JSON.stringify(parsed.fields),
            JSON.stringify(parsed.sealSlots),
            auth.user.id,
            now,
            now,
          ],
        );
      }
      const row = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM doc_templates WHERE id = ?', [id]);
      if (row) createdList.push(rowToTemplate(row));
    }

    return { ok: true, data: createdList };
  });

  /** 5. 更新模板元数据、字段映射与印章槽位配置（版本号自增） */
  app.patch('/api/v1/projects/:projectId/docs/templates/:templateId', async (req, reply) => {
    const { projectId, templateId } = req.params as { projectId: string; templateId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'write');
    if (!auth) return;

    const existing = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM doc_templates WHERE id = ? AND project_id = ?',
      [templateId, projectId],
    );
    if (!existing) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '模板不存在' });

    const body = (req.body || {}) as Record<string, unknown>;
    const loaded = await loadProjectWithSettings(ctx, projectId);
    const nextHtml = body.htmlContent !== undefined ? String(body.htmlContent || '') : String(existing.html_content || '');
    let nextFields = body.fieldsSchema !== undefined
      ? (body.fieldsSchema as DocFieldBinding[])
      : safeJsonParse<DocFieldBinding[]>(existing.fields_schema_json, []);
    let nextSlots = body.sealSlots !== undefined
      ? (body.sealSlots as DocSealSlot[])
      : safeJsonParse<DocSealSlot[]>(existing.seal_slots_json, []);

    if (body.htmlContent !== undefined && existing.format === 'html' && loaded && body.fieldsSchema === undefined) {
      const parsed = parseHtmlTemplate(nextHtml, loaded.settings);
      nextFields = parsed.fields;
      nextSlots = parsed.sealSlots;
    }

    const now = nowTimestamp();
    await ctx.db.run(
      `UPDATE doc_templates SET
        name = ?, category = ?, biz_type = ?, description = ?, html_content = ?,
        fields_schema_json = ?, seal_slots_json = ?, is_active = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND project_id = ?`,
      [
        body.name !== undefined ? String(body.name) : String(existing.name),
        body.category !== undefined ? String(body.category) : String(existing.category),
        body.bizType !== undefined ? String(body.bizType) : String(existing.biz_type),
        body.description !== undefined ? String(body.description) : String(existing.description),
        nextHtml,
        JSON.stringify(nextFields),
        JSON.stringify(nextSlots),
        body.isActive !== undefined ? (body.isActive ? 1 : 0) : Number(existing.is_active ?? 1),
        now,
        templateId,
        projectId,
      ],
    );

    const updated = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM doc_templates WHERE id = ?', [templateId]);
    return { ok: true, data: rowToTemplate(updated!) };
  });

  /** 6. 删除文档模板 */
  app.delete('/api/v1/projects/:projectId/docs/templates/:templateId', async (req, reply) => {
    const { projectId, templateId } = req.params as { projectId: string; templateId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'write');
    if (!auth) return;
    await ctx.db.run('DELETE FROM doc_templates WHERE id = ? AND project_id = ?', [templateId, projectId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 7. 下载模板源文件 */
  app.get('/api/v1/projects/:projectId/docs/templates/:templateId/download', async (req, reply) => {
    const { projectId, templateId } = req.params as { projectId: string; templateId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;

    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM doc_templates WHERE id = ? AND project_id = ?',
      [templateId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '模板不存在' });

    const fname = String(row.file_name || `${row.name}.${row.format}`);
    if (row.format === 'html') {
      reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
      return reply.send(String(row.html_content || ''));
    }

    const buf = await ctx.storage.getObject(row.storage_driver as 'local' | 's3', String(row.storage_key));
    reply
      .header(
        'Content-Type',
        row.format === 'docx'
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      )
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
    return reply.send(buf);
  });

  /** 8. 查询电子章列表（标明当前角色是否具备用章授权） */
  app.get('/api/v1/projects/:projectId/docs/seals', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM doc_seals WHERE project_id = ? ORDER BY created_at DESC',
      [projectId],
    );
    return {
      ok: true,
      data: rows.map((r) => rowToSeal(r, auth.user.isSuperAdmin, auth.access.roleCode)),
    };
  });

  /** 9. 上传或注册电子章（PNG 透明图章，配置授权角色与默认尺寸） */
  app.post('/api/v1/projects/:projectId/docs/seals', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'write');
    if (!auth) return;

    let name = '';
    let ownerOrg = '';
    let sealType = '公章';
    let widthMm = 42;
    let heightMm = 42;
    let allowedRoles: ProjectRoleCode[] = ['owner_admin', 'owner_staff'];
    let requireConfirm = true;
    let pngBuf: Buffer | null = null;
    let fileName = 'seal.png';

    for await (const part of req.parts()) {
      if (part.type === 'file') {
        fileName = part.filename || 'seal.png';
        pngBuf = await part.toBuffer();
      } else {
        const val = String(part.value || '').trim();
        if (part.fieldname === 'name') name = val;
        else if (part.fieldname === 'ownerOrg') ownerOrg = val;
        else if (part.fieldname === 'sealType' && val) sealType = val;
        else if (part.fieldname === 'widthMm' && Number(val) > 0) widthMm = Number(val);
        else if (part.fieldname === 'heightMm' && Number(val) > 0) heightMm = Number(val);
        else if (part.fieldname === 'requireConfirm') requireConfirm = val !== 'false' && val !== '0';
        else if (part.fieldname === 'allowedRoles' && val) {
          allowedRoles = safeJsonParse<ProjectRoleCode[]>(val, allowedRoles);
        }
      }
    }

    if (!name) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请输入电子章名称' });
    if (!pngBuf || pngBuf.length === 0) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请上传 PNG 格式电子章图片' });
    }
    // 校验 PNG 魔数 89 50 4E 47，保证 Word/Excel DrawingML 稳定嵌入
    const isPng = pngBuf.length >= 8 && pngBuf[0] === 0x89 && pngBuf[1] === 0x50 && pngBuf[2] === 0x4e && pngBuf[3] === 0x47;
    if (!isPng) {
      return reply.code(400).send({ ok: false, code: 'UNSUPPORTED_IMAGE', msg: '电子章必须为透明背景 PNG 图片文件' });
    }

    const stored = await ctx.storage.putObject(projectId, 'doc_seals', fileName, pngBuf, 'image/png');
    const id = crypto.randomUUID();
    const now = nowTimestamp();

    await ctx.db.run(
      `INSERT INTO doc_seals (
        id, project_id, name, owner_org, seal_type, storage_driver, storage_key,
        width_mm, height_mm, allowed_roles_json, require_confirm, is_active, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [
        id,
        projectId,
        name,
        ownerOrg,
        sealType,
        stored.driver,
        stored.storageKey,
        widthMm,
        heightMm,
        JSON.stringify(allowedRoles),
        requireConfirm ? 1 : 0,
        auth.user.id,
        now,
        now,
      ],
    );

    const created = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM doc_seals WHERE id = ?', [id]);
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'DOC_SEAL_CREATE',
      resourceType: 'doc_seal',
      resourceId: id,
      summary: `登记电子章「${name}」（授权角色：${allowedRoles.join(', ')}）`,
    });

    return { ok: true, data: rowToSeal(created!, auth.user.isSuperAdmin, auth.access.roleCode) };
  });

  /** 10. 更新电子章授权角色、尺寸或启停状态 */
  app.patch('/api/v1/projects/:projectId/docs/seals/:sealId', async (req, reply) => {
    const { projectId, sealId } = req.params as { projectId: string; sealId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'write');
    if (!auth) return;

    const existing = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM doc_seals WHERE id = ? AND project_id = ?',
      [sealId, projectId],
    );
    if (!existing) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '电子章不存在' });

    const body = (req.body || {}) as Record<string, unknown>;
    const now = nowTimestamp();
    await ctx.db.run(
      `UPDATE doc_seals SET
        name = ?, owner_org = ?, seal_type = ?, width_mm = ?, height_mm = ?,
        allowed_roles_json = ?, require_confirm = ?, is_active = ?, updated_at = ?
       WHERE id = ? AND project_id = ?`,
      [
        body.name !== undefined ? String(body.name) : String(existing.name),
        body.ownerOrg !== undefined ? String(body.ownerOrg) : String(existing.owner_org),
        body.sealType !== undefined ? String(body.sealType) : String(existing.seal_type),
        body.widthMm !== undefined ? Number(body.widthMm) : Number(existing.width_mm),
        body.heightMm !== undefined ? Number(body.heightMm) : Number(existing.height_mm),
        body.allowedRoles !== undefined ? JSON.stringify(body.allowedRoles) : String(existing.allowed_roles_json),
        body.requireConfirm !== undefined ? (body.requireConfirm ? 1 : 0) : Number(existing.require_confirm ?? 1),
        body.isActive !== undefined ? (body.isActive ? 1 : 0) : Number(existing.is_active ?? 1),
        now,
        sealId,
        projectId,
      ],
    );

    const updated = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM doc_seals WHERE id = ?', [sealId]);
    return { ok: true, data: rowToSeal(updated!, auth.user.isSuperAdmin, auth.access.roleCode) };
  });

  /** 11. 删除电子章 */
  app.delete('/api/v1/projects/:projectId/docs/seals/:sealId', async (req, reply) => {
    const { projectId, sealId } = req.params as { projectId: string; sealId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'write');
    if (!auth) return;
    await ctx.db.run('DELETE FROM doc_seals WHERE id = ? AND project_id = ?', [sealId, projectId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 12. 鉴权预览电子章图片 */
  app.get('/api/v1/projects/:projectId/docs/seals/:sealId/image', async (req, reply) => {
    const { projectId, sealId } = req.params as { projectId: string; sealId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;

    const row = await ctx.db.queryOne<{ storage_driver: 'local' | 's3'; storage_key: string }>(
      'SELECT storage_driver, storage_key FROM doc_seals WHERE id = ? AND project_id = ?',
      [sealId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '电子章不存在' });

    const buf = await ctx.storage.getObject(row.storage_driver, row.storage_key);
    reply.header('Content-Type', 'image/png').header('Cache-Control', 'private, max-age=300');
    return reply.send(buf);
  });

  /** 13. 获取某模板与业务单据的预填上下文与明细行（用于生成前核对修订） */
  app.post('/api/v1/projects/:projectId/docs/preview-context', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;

    const loaded = await loadProjectWithSettings(ctx, projectId);
    if (!loaded) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '项目不存在' });

    const body = (req.body || {}) as { templateId?: string; bizType?: DocBizType; bizId?: string };
    const tplRow = body.templateId
      ? await ctx.db.queryOne<Record<string, unknown>>(
          'SELECT * FROM doc_templates WHERE id = ? AND project_id = ?',
          [body.templateId, projectId],
        )
      : null;

    const tpl = tplRow ? rowToTemplate(tplRow) : null;
    const bizType = body.bizType || tpl?.bizType || 'general';
    const bizId = body.bizId || '';

    const assembled = await assembleBusinessContext(ctx, projectId, loaded.project, bizType, bizId);
    if (assembled.sectionId && !ctx.rbac.isSectionAllowed(auth.access, assembled.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权读取非授权标段的业务数据' });
    }

    const prefilled: Record<string, string> = {};
    if (tpl) {
      for (const f of tpl.fieldsSchema) {
        if (!f.isLoopItem) {
          prefilled[f.placeholder] = resolveFieldValue(assembled.ctxData, f);
        }
      }
    }

    // 返回当前用户标段权限内可选的业务对象，辅助前端快速切换
    const [sections, units, ledgers, settlements] = await Promise.all([
      ctx.db.query<Record<string, unknown>>('SELECT id, code, name FROM sections WHERE project_id = ? ORDER BY code', [projectId]),
      ctx.db.query<Record<string, unknown>>('SELECT id, section_id, code, name FROM work_units WHERE project_id = ? ORDER BY code LIMIT 200', [projectId]),
      ctx.db.query<Record<string, unknown>>('SELECT id, section_id, resource_type, record_no, title FROM ledger_records WHERE project_id = ? ORDER BY created_at DESC LIMIT 200', [projectId]),
      ctx.db.query<Record<string, unknown>>('SELECT id, section_id, month, settle_type, actual_pay FROM settlement_months WHERE project_id = ? ORDER BY month DESC LIMIT 100', [projectId]),
    ]);

    const filterScope = (rows: Record<string, unknown>[], sidKey = 'section_id') =>
      rows.filter((r) => !r[sidKey] || ctx.rbac.isSectionAllowed(auth.access, String(r[sidKey])));

    return {
      ok: true,
      data: {
        bizType,
        bizId,
        defaultTitle: assembled.defaultTitle,
        defaultDocNo: assembled.defaultDocNo,
        prefilled,
        items: assembled.loops.items || [],
        options: {
          sections: filterScope(sections, 'id'),
          units: filterScope(units),
          ledgers: filterScope(ledgers),
          settlements: filterScope(settlements),
        },
      },
    };
  });

  /** 14. 按模板、人工校对字段与授权电子章渲染生成正式文档，并自动归档留痕 */
  app.post('/api/v1/projects/:projectId/docs/generate', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'write');
    if (!auth) return;

    const loaded = await loadProjectWithSettings(ctx, projectId);
    if (!loaded) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '项目不存在' });

    const body = (req.body || {}) as {
      templateId: string;
      bizType?: DocBizType;
      bizId?: string;
      title?: string;
      docNo?: string;
      values?: Record<string, unknown>;
      items?: Record<string, unknown>[];
      sealBindings?: Record<string, string>;
      archiveToAttachment?: boolean;
    };

    if (!body.templateId) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请选择要使用的文档模板' });
    }

    const tplRow = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM doc_templates WHERE id = ? AND project_id = ?',
      [body.templateId, projectId],
    );
    if (!tplRow) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '文档模板不存在' });
    const tpl = rowToTemplate(tplRow);

    const bizType = body.bizType || tpl.bizType || 'general';
    const bizId = body.bizId || '';
    const assembled = await assembleBusinessContext(ctx, projectId, loaded.project, bizType, bizId);
    if (assembled.sectionId && !ctx.rbac.isSectionAllowed(auth.access, assembled.sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权为非授权标段生成文档' });
    }

    // 合并上下文底层字段 + 模板映射默认字段 + 用户生成前手工修改值
    const renderValues: Record<string, unknown> = {
      ...assembled.ctxData,
    };
    for (const f of tpl.fieldsSchema) {
      if (!f.isLoopItem) {
        renderValues[f.placeholder] = resolveFieldValue(assembled.ctxData, f, body.values);
      }
    }
    if (body.values) {
      for (const [k, v] of Object.entries(body.values)) {
        renderValues[k] = v;
      }
    }

    const renderLoops: Record<string, Record<string, unknown>[]> = {
      items: Array.isArray(body.items) ? body.items : assembled.loops.items || [],
    };

    // 严格校验电子章授权并读取 PNG 字节
    const sealAssets: Record<string, SealRenderAsset> = {};
    const usedSealIds: string[] = [];
    for (const [slotCode, sealId] of Object.entries(body.sealBindings || {})) {
      if (!sealId) continue;
      const sealRow = await ctx.db.queryOne<Record<string, unknown>>(
        'SELECT * FROM doc_seals WHERE id = ? AND project_id = ?',
        [sealId, projectId],
      );
      if (!sealRow) {
        return reply.code(404).send({ ok: false, code: 'SEAL_NOT_FOUND', msg: `槽位 ${slotCode} 绑定的电子章不存在` });
      }
      const seal = rowToSeal(sealRow, auth.user.isSuperAdmin, auth.access.roleCode);
      if (!seal.canUse) {
        return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SEAL', msg: `当前角色无权加盖电子章「${seal.name}」` });
      }
      const slotMeta = tpl.sealSlots.find((s) => s.code === slotCode);
      const png = await ctx.storage.getObject(sealRow.storage_driver as 'local' | 's3', String(sealRow.storage_key));
      sealAssets[slotCode] = {
        sealId: seal.id,
        name: seal.name,
        png,
        widthMm: slotMeta?.widthMm || seal.widthMm || 42,
        heightMm: slotMeta?.heightMm || seal.heightMm || 42,
      };
      usedSealIds.push(seal.id);
    }

    const docTitle = (body.title || assembled.defaultTitle || tpl.name).trim();
    const docNo = (body.docNo || assembled.defaultDocNo || '').trim();
    const safeNameBase = docTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '工程文档';
    const outFileName = `${safeNameBase}.${tpl.format}`;

    let outBuffer: Buffer;
    let renderedHtml = '';
    let mimeType = 'text/html; charset=utf-8';

    if (tpl.format === 'docx') {
      const tplBuf = await ctx.storage.getObject(tplRow.storage_driver as 'local' | 's3', String(tplRow.storage_key));
      outBuffer = await renderDocxTemplate(tplBuf, renderValues, renderLoops, sealAssets);
      renderedHtml = await buildDocxPreviewHtml(outBuffer, docTitle, sealAssets);
      mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    } else if (tpl.format === 'xlsx') {
      const tplBuf = await ctx.storage.getObject(tplRow.storage_driver as 'local' | 's3', String(tplRow.storage_key));
      outBuffer = await renderXlsxTemplate(tplBuf, renderValues, renderLoops, sealAssets);
      renderedHtml = buildXlsxPreviewHtml(outBuffer, docTitle, sealAssets);
      mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    } else {
      renderedHtml = renderHtmlTemplate(tpl.htmlContent || '', renderValues, renderLoops, sealAssets);
      const htmlFull = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${docTitle}</title><style>body{font-family:"SimSun","Songti SC",serif;margin:0;padding:24px;background:#fff;color:#111}.doc-a4-sheet{max-width:794px;margin:0 auto;line-height:1.9}.doc-seal-anchor{position:relative;display:inline-block;vertical-align:middle;width:0;height:0;overflow:visible}.doc-seal-img{position:relative;left:-32px;top:-48px;opacity:.88;pointer-events:none;mix-blend-mode:multiply}</style></head><body>${renderedHtml}</body></html>`;
      outBuffer = Buffer.from(htmlFull, 'utf8');
    }

    const fileSha256 = crypto.createHash('sha256').update(outBuffer).digest('hex');
    const stored = await ctx.storage.putObject(projectId, 'doc_generations', outFileName, outBuffer, mimeType);
    const genId = crypto.randomUUID();
    const now = nowTimestamp();

    // 默认同步归档至项目 attachments 附件系统，便于业务台账随时追溯
    let attachmentId = '';
    if (body.archiveToAttachment !== false) {
      attachmentId = crypto.randomUUID();
      await ctx.db.run(
        `INSERT INTO attachments (
          id, project_id, section_id, biz_type, biz_id, stage_tag,
          file_name, mime_type, file_size, storage_driver, storage_key, uploaded_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          attachmentId,
          projectId,
          assembled.sectionId,
          bizType === 'ledger' || bizType === 'unit' || bizType === 'settlement' ? 'ledger' : 'document',
          bizId || genId,
          tpl.category || '自动成文',
          outFileName,
          mimeType,
          stored.size,
          stored.driver,
          stored.storageKey,
          auth.user.id,
          now,
        ],
      );
    }

    await ctx.db.run(
      `INSERT INTO doc_generations (
        id, project_id, section_id, template_id, template_name, template_version, format,
        doc_no, title, biz_type, biz_id, file_name, storage_driver, storage_key,
        attachment_id, seal_ids_json, snapshot_json, rendered_html, file_sha256, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        genId,
        projectId,
        assembled.sectionId,
        tpl.id,
        tpl.name,
        tpl.version,
        tpl.format,
        docNo,
        docTitle,
        bizType,
        bizId,
        outFileName,
        stored.driver,
        stored.storageKey,
        attachmentId,
        JSON.stringify(usedSealIds),
        JSON.stringify({ values: renderValues, itemsCount: renderLoops.items.length }),
        renderedHtml,
        fileSha256,
        auth.user.id,
        now,
      ],
    );

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: usedSealIds.length > 0 ? 'DOC_GENERATE_WITH_SEAL' : 'DOC_GENERATE',
      resourceType: 'doc_generation',
      resourceId: genId,
      summary: `生成文档「${docTitle}」(${tpl.format})，用章 ${usedSealIds.length} 枚，SHA256=${fileSha256.slice(0, 12)}`,
      payload: { templateId: tpl.id, templateVersion: tpl.version, sealIds: usedSealIds, fileSha256 },
    });

    const created = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM doc_generations WHERE id = ?', [genId]);
    return { ok: true, data: rowToGeneration(created!) };
  });

  /** 15. 查询文档生成与用章台账（受标段权限裁剪） */
  app.get('/api/v1/projects/:projectId/docs/generations', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM doc_generations WHERE project_id = ? ORDER BY created_at DESC LIMIT 100',
      [projectId],
    );
    return {
      ok: true,
      data: rows
        .filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(auth.access, String(r.section_id)))
        .map(rowToGeneration),
    };
  });

  /** 16. 查询单条生成记录详情 */
  app.get('/api/v1/projects/:projectId/docs/generations/:genId', async (req, reply) => {
    const { projectId, genId } = req.params as { projectId: string; genId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;

    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM doc_generations WHERE id = ? AND project_id = ?',
      [genId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '生成记录不存在' });
    if (row.section_id && !ctx.rbac.isSectionAllowed(auth.access, String(row.section_id))) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权查看非授权标段文档' });
    }
    return { ok: true, data: rowToGeneration(row) };
  });

  /** 17. 下载已生成的正式文档 */
  app.get('/api/v1/projects/:projectId/docs/generations/:genId/download', async (req, reply) => {
    const { projectId, genId } = req.params as { projectId: string; genId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'notice', 'read');
    if (!auth) return;

    const row = await ctx.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM doc_generations WHERE id = ? AND project_id = ?',
      [genId, projectId],
    );
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '生成记录不存在' });
    if (row.section_id && !ctx.rbac.isSectionAllowed(auth.access, String(row.section_id))) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权下载非授权标段文档' });
    }

    const buf = await ctx.storage.getObject(row.storage_driver as 'local' | 's3', String(row.storage_key));
    const fmt = String(row.format || 'html');
    const mime =
      fmt === 'docx'
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : fmt === 'xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'text/html; charset=utf-8';

    reply
      .header('Content-Type', mime)
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(String(row.file_name))}`);
    return reply.send(buf);
  });
}
