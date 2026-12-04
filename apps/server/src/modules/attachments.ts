/**
 * @module server/modules/attachments
 * @description 统一附件、图纸与施工影像服务：流式 multipart 上传、标段权限受控下载、多单元图纸批量 ZIP 打包。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import JSZip from 'jszip';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, type AppContext } from '../core/context.js';

export function registerAttachmentRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 流式上传附件（图纸 drawing / 施工影像 media / 台账附件 ledger） */
  app.post('/api/v1/projects/:projectId/attachments', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const q = req.query as { bizType?: string; bizId?: string; sectionId?: string; stageTag?: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;

    const bizType = q.bizType || 'ledger';
    const bizId = q.bizId || 'general';
    let sectionId = q.sectionId || null;

    // 若关联到作业单元，自动派生标段并做标段级越权校验
    if ((bizType === 'drawing' || bizType === 'media') && bizId !== 'general') {
      const unit = await ctx.db.queryOne<{ section_id: string | null }>(
        'SELECT section_id FROM work_units WHERE id = ? AND project_id = ?',
        [bizId, projectId],
      );
      if (!unit) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '关联作业单元不存在' });
      sectionId = unit.section_id;
    }

    if (sectionId && !ctx.rbac.isSectionAllowed(auth.access, sectionId)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权向非授权标段上传附件' });
    }

    const cfg = await ctx.configCenter.getConfig('storage');
    const maxBytes = Math.max(cfg.maxUploadMb || 50, 1) * 1024 * 1024;
    const part = await req.file({ limits: { fileSize: maxBytes } });
    if (!part) return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请选择要上传的文件' });

    const buffer = await part.toBuffer();
    const stored = await ctx.storage.putObject(
      projectId,
      bizType,
      part.filename || 'file.bin',
      buffer,
      part.mimetype || 'application/octet-stream',
    );

    const id = crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO attachments (
        id, project_id, section_id, biz_type, biz_id, stage_tag,
        file_name, mime_type, file_size, storage_driver, storage_key, uploaded_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        projectId,
        sectionId,
        bizType,
        bizId,
        q.stageTag || '',
        part.filename || 'file.bin',
        part.mimetype || 'application/octet-stream',
        stored.size,
        stored.driver,
        stored.storageKey,
        auth.user.id,
        now,
      ],
    );

    return {
      ok: true,
      data: {
        id,
        fileName: part.filename,
        mimeType: part.mimetype,
        fileSize: stored.size,
        stageTag: q.stageTag || '',
        createdAt: now,
      },
    };
  });

  /** 查询指定业务的附件列表 */
  app.get('/api/v1/projects/:projectId/attachments', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;
    const q = req.query as { bizType?: string; bizId?: string };
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT id, section_id, biz_type, biz_id, stage_tag, file_name, mime_type, file_size, created_at
       FROM attachments
       WHERE project_id = ? ${q.bizType ? 'AND biz_type = ?' : ''} ${q.bizId ? 'AND biz_id = ?' : ''}
       ORDER BY created_at DESC`,
      [projectId, ...(q.bizType ? [q.bizType] : []), ...(q.bizId ? [q.bizId] : [])],
    );
    return {
      ok: true,
      data: rows.filter((r) => !r.section_id || ctx.rbac.isSectionAllowed(auth.access, String(r.section_id))),
    };
  });

  /** 受权限控制的附件/图纸流式下载 */
  app.get('/api/v1/projects/:projectId/attachments/:attachId/download', async (req, reply) => {
    const { projectId, attachId } = req.params as { projectId: string; attachId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;

    const row = await ctx.db.queryOne<{
      section_id: string | null;
      file_name: string;
      mime_type: string;
      storage_driver: 'local' | 's3';
      storage_key: string;
    }>('SELECT section_id, file_name, mime_type, storage_driver, storage_key FROM attachments WHERE id = ? AND project_id = ?', [
      attachId,
      projectId,
    ]);
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '附件不存在' });

    if (row.section_id && !ctx.rbac.isSectionAllowed(auth.access, row.section_id)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权访问非授权标段附件' });
    }

    const buf = await ctx.storage.getObject(row.storage_driver, row.storage_key);
    reply
      .header('Content-Type', row.mime_type || 'application/octet-stream')
      .header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(row.file_name)}`);
    return reply.send(buf);
  });

  /** 批量将所选作业单元图纸打包为 ZIP 下载 */
  app.post('/api/v1/projects/:projectId/attachments/export-zip', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'boq', 'read');
    if (!auth) return;

    const b = (req.body || {}) as { unitIds?: string[] };
    const unitIds = Array.isArray(b.unitIds) ? b.unitIds : [];
    if (!unitIds.length) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '请选择至少一个作业单元' });
    }

    const units = await ctx.db.query<{ id: string; code: string; name: string; section_id: string | null }>(
      'SELECT id, code, name, section_id FROM work_units WHERE project_id = ?',
      [projectId],
    );
    const unitMap = new Map(units.map((u) => [u.id, u]));
    const zip = new JSZip();

    for (const uid of unitIds) {
      const u = unitMap.get(uid);
      if (!u) continue;
      if (!ctx.rbac.isSectionAllowed(auth.access, u.section_id)) {
        return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: `无权导出非授权标段单元 [${u.code}]` });
      }
      const files = await ctx.db.query<{
        file_name: string;
        storage_driver: 'local' | 's3';
        storage_key: string;
      }>(
        `SELECT file_name, storage_driver, storage_key FROM attachments
         WHERE project_id = ? AND biz_type = 'drawing' AND biz_id = ?`,
        [projectId, uid],
      );
      for (const f of files) {
        try {
          const buf = await ctx.storage.getObject(f.storage_driver, f.storage_key);
          zip.file(`${u.code}_${u.name}/${f.file_name}`, buf);
        } catch {
          // 跳过丢失物理文件的记录
        }
      }
    }

    const outBuf = await zip.generateAsync({ type: 'nodebuffer' });
    reply
      .header('Content-Type', 'application/zip')
      .header('Content-Disposition', 'attachment; filename="drawings_bundle.zip"');
    return reply.send(outBuf);
  });

  /** 删除附件 */
  app.delete('/api/v1/projects/:projectId/attachments/:attachId', async (req, reply) => {
    const { projectId, attachId } = req.params as { projectId: string; attachId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'progress', 'write');
    if (!auth) return;
    const row = await ctx.db.queryOne<{
      section_id: string | null;
      storage_driver: 'local' | 's3';
      storage_key: string;
    }>('SELECT section_id, storage_driver, storage_key FROM attachments WHERE id = ? AND project_id = ?', [
      attachId,
      projectId,
    ]);
    if (!row) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '附件不存在' });
    if (row.section_id && !ctx.rbac.isSectionAllowed(auth.access, row.section_id)) {
      return reply.code(403).send({ ok: false, code: 'FORBIDDEN_SCOPE', msg: '无权删除非授权标段附件' });
    }
    await ctx.storage.deleteObject(row.storage_driver, row.storage_key);
    await ctx.db.run('DELETE FROM attachments WHERE id = ? AND project_id = ?', [attachId, projectId]);
    return { ok: true, data: { deleted: true } };
  });
}
