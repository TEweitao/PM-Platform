/**
 * @module server/modules/projects
 * @description 多项目底座与空白建项向导模块：项目 CRUD、动态字段与结算比例设置、成员与标段授权、RBAC 矩阵、条款库。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ALL_MODULE_KEYS,
  BUILTIN_ROLE_CODES,
  DEFAULT_DASHBOARD_LAYOUT,
  PROJECT_ROLE_LABELS,
  createDefaultPhotoWatermarkConfig,
  createDefaultPlanningConfig,
  createDefaultProjectAgentConfig,
  createDefaultProjectSettings,
  createDefaultRolePermissions,
  createDefaultWeatherConfig,
  sanitizePhotoWatermarkConfig,
  type ModuleKey,
  type ProjectRoleCode,
  type ProjectSettings,
  type UserPermissionOverrides,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireProjectModule, requireUser, writeAuditLog, type AppContext } from '../core/context.js';

const customFieldSchema = z.object({
  key: z.string().min(1).max(40),
  label: z.string().min(1).max(40),
  type: z.enum(['text', 'textarea', 'number', 'money', 'select', 'date', 'boolean']),
  required: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  showInTable: z.boolean().optional(),
  filterable: z.boolean().optional(),
  includeInTemplate: z.boolean().optional(),
  placeholder: z.string().max(100).optional(),
});

const createProjectSchema = z.object({
  code: z.string().min(1).max(40),
  name: z.string().min(1).max(120),
  ownerOrg: z.string().max(120).optional(),
  projectType: z.string().max(60).optional(),
  description: z.string().max(500).optional(),
  plannedStartDate: z.string().max(20).optional(),
  plannedEndDate: z.string().max(20).optional(),
  qualityStandard: z.string().max(40).optional(),
  warrantyPeriod: z.string().max(40).optional(),
  settings: z
    .object({
      unitLabel: z.string().min(1).max(20).optional(),
      sectionLabel: z.string().min(1).max(20).optional(),
      boqCoreLabels: z
        .object({
          code: z.string().min(1).max(20),
          category: z.string().min(1).max(20),
          name: z.string().min(1).max(20),
          spec: z.string().min(1).max(20),
          unit: z.string().min(1).max(20),
          unitPrice: z.string().min(1).max(20),
        })
        .optional(),
      unitFields: z.array(customFieldSchema).optional(),
      boqFields: z.array(customFieldSchema).optional(),
      stageConfig: z
        .object({
          stages: z.array(z.string().min(1)).min(2),
          completedStages: z.array(z.string().min(1)).min(1),
        })
        .optional(),
      settlementRates: z
        .object({
          advanceRate: z.number().min(0).max(1),
          progressPayRate: z.number().min(0).max(1),
          deductionRate: z.number().min(0).max(1),
        })
        .optional(),
      milestonePercents: z.array(z.number().int().min(1).max(100)).min(1).optional(),
    })
    .optional(),
  initialSections: z
    .array(
      z.object({
        code: z.string().min(1).max(40),
        name: z.string().min(1).max(80),
        sectionType: z.string().default('施工'),
        contractor: z.string().optional(),
        contractAmount: z.number().min(0).default(0),
        provisionalSum: z.number().min(0).default(0),
      }),
    )
    .optional(),
});

/** 规范化历史项目 settings_json，确保所有新增子模块配置均具备安全默认值 */
function normalizeProjectSettings(raw?: Partial<ProjectSettings> | null): ProjectSettings {
  const def = createDefaultProjectSettings();
  const src = raw || {};
  const defAgent = createDefaultProjectAgentConfig();
  const defWm = createDefaultPhotoWatermarkConfig();
  const defWeather = createDefaultWeatherConfig();
  const defPlan = createDefaultPlanningConfig();
  return {
    ...def,
    ...src,
    boqCoreLabels: { ...def.boqCoreLabels, ...(src.boqCoreLabels || {}) },
    stageConfig: {
      stages: Array.isArray(src.stageConfig?.stages) && src.stageConfig.stages.length > 0 ? src.stageConfig.stages : def.stageConfig.stages,
      completedStages: Array.isArray(src.stageConfig?.completedStages) && src.stageConfig.completedStages.length > 0 ? src.stageConfig.completedStages : def.stageConfig.completedStages,
    },
    settlementRates: { ...def.settlementRates, ...(src.settlementRates || {}) },
    unitFields: Array.isArray(src.unitFields) ? src.unitFields : def.unitFields,
    boqFields: Array.isArray(src.boqFields) ? src.boqFields : def.boqFields,
    milestonePercents: Array.isArray(src.milestonePercents) && src.milestonePercents.length > 0 ? src.milestonePercents : def.milestonePercents,
    enabledModules: Array.isArray(src.enabledModules) && src.enabledModules.length > 0 ? src.enabledModules : def.enabledModules,
    agent: (() => {
      const hasCustomReadTools = Array.isArray(src.agent?.readTools);
      const readTools = hasCustomReadTools ? [...src.agent!.readTools!] : [...defAgent.readTools];
      const prevVersion = Number(src.agent?.readToolsVersion ?? 1);
      if (hasCustomReadTools && prevVersion < 2) {
        if (readTools.includes('query_boq') || readTools.includes('search_units')) {
          for (const extra of ['list_boq_catalog', 'analyze_units_by_boq', 'export_dataset_csv'] as const) {
            if (!readTools.includes(extra)) readTools.push(extra);
          }
        }
      }
      return {
        ...defAgent,
        ...(src.agent || {}),
        readTools,
        readToolsVersion: Math.max(prevVersion, 2),
        writableKinds: Array.isArray(src.agent?.writableKinds) ? src.agent.writableKinds : defAgent.writableKinds,
        quickPrompts: Array.isArray(src.agent?.quickPrompts) ? src.agent.quickPrompts : defAgent.quickPrompts,
      };
    })(),
    watermark: {
      ...defWm,
      ...(src.watermark || {}),
      fields: { ...defWm.fields, ...(src.watermark?.fields || {}) },
      extraFieldKeys: Array.isArray(src.watermark?.extraFieldKeys) ? src.watermark.extraFieldKeys : defWm.extraFieldKeys,
      customFields: Array.isArray(src.watermark?.customFields) ? src.watermark.customFields : defWm.customFields,
    },
    weather: { ...defWeather, ...(src.weather || {}) },
    planning: {
      ...defPlan,
      ...(src.planning || {}),
      methodParams: {
        cpm_wbs: { ...defPlan.methodParams!.cpm_wbs, ...(src.planning?.methodParams?.cpm_wbs || {}) },
        flow_section: { ...defPlan.methodParams!.flow_section, ...(src.planning?.methodParams?.flow_section || {}) },
        parallel_batch: { ...defPlan.methodParams!.parallel_batch, ...(src.planning?.methodParams?.parallel_batch || {}) },
        milestone_pull: { ...defPlan.methodParams!.milestone_pull, ...(src.planning?.methodParams?.milestone_pull || {}) },
      },
      readinessRules: {
        ...defPlan.readinessRules!,
        ...(src.planning?.readinessRules || {}),
        customChecks: Array.isArray(src.planning?.readinessRules?.customChecks)
          ? src.planning.readinessRules.customChecks
          : defPlan.readinessRules!.customChecks,
      },
      difficultyFactors: Array.isArray(src.planning?.difficultyFactors) && src.planning.difficultyFactors.length > 0
        ? src.planning.difficultyFactors
        : defPlan.difficultyFactors,
      defaultProcess: { ...defPlan.defaultProcess, ...(src.planning?.defaultProcess || {}) },
    },
  };
}

/** 合并部分项目配置到完整默认配置 */
function mergeProjectSettings(base: ProjectSettings, patch?: Partial<ProjectSettings>): ProjectSettings {
  const normBase = normalizeProjectSettings(base);
  if (!patch) return normBase;
  return normalizeProjectSettings({
    ...normBase,
    ...patch,
    boqCoreLabels: { ...normBase.boqCoreLabels, ...(patch.boqCoreLabels || {}) },
    stageConfig: patch.stageConfig || normBase.stageConfig,
    settlementRates: { ...normBase.settlementRates, ...(patch.settlementRates || {}) },
    unitFields: patch.unitFields || normBase.unitFields,
    boqFields: patch.boqFields || normBase.boqFields,
    milestonePercents: patch.milestonePercents || normBase.milestonePercents,
    enabledModules: patch.enabledModules || normBase.enabledModules,
    agent: patch.agent ? { ...normBase.agent!, ...patch.agent } : normBase.agent,
    watermark: patch.watermark ? { ...normBase.watermark!, ...patch.watermark } : normBase.watermark,
    weather: patch.weather ? { ...normBase.weather!, ...patch.weather } : normBase.weather,
    planning: patch.planning ? { ...normBase.planning!, ...patch.planning } : normBase.planning,
  });
}

export function registerProjectRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 列出当前登录用户有权限访问的项目列表 */
  app.get('/api/v1/projects', async (req, reply) => {
    const user = await requireUser(ctx, req, reply);
    if (!user) return;

    const rows = user.isSuperAdmin
      ? await ctx.db.query<Record<string, unknown>>('SELECT * FROM projects ORDER BY created_at DESC')
      : await ctx.db.query<Record<string, unknown>>(
          `SELECT p.*, pm.role_code AS member_role, pm.section_scopes_json AS member_scopes
           FROM projects p
           INNER JOIN project_members pm ON pm.project_id = p.id
           WHERE pm.user_id = ? AND pm.status = 'active'
           ORDER BY p.created_at DESC`,
          [user.id],
        );

    const out = await Promise.all(
      rows.map(async (r) => {
        const pid = String(r.id);
        const [secCnt, unitCnt] = await Promise.all([
          ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM sections WHERE project_id = ?', [pid]),
          ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM work_units WHERE project_id = ?', [pid]),
        ]);
        return {
          id: pid,
          code: r.code,
          name: r.name,
          ownerOrg: r.owner_org,
          projectType: r.project_type,
          description: r.description,
          plannedStartDate: r.planned_start_date,
          plannedEndDate: r.planned_end_date,
          qualityStandard: r.quality_standard,
          warrantyPeriod: r.warranty_period,
          status: r.status,
          settings: normalizeProjectSettings(JSON.parse(String(r.settings_json || '{}')) as ProjectSettings),
          sectionCount: Number(secCnt?.cnt ?? 0),
          unitCount: Number(unitCnt?.cnt ?? 0),
          myRole: user.isSuperAdmin ? 'owner_admin' : String(r.member_role || 'contractor_doc'),
          createdAt: r.created_at,
        };
      }),
    );

    return { ok: true, data: out };
  });

  /** 空白状态新建项目（自动创建默认总览视图、默认角色权限，并将创建者设为发包人管理员） */
  app.post('/api/v1/projects', async (req, reply) => {
    const user = await requireUser(ctx, req, reply);
    if (!user) return;
    const parsed = createProjectSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: parsed.error.issues[0]?.message || '参数无效' });
    }
    const d = parsed.data;
    const dup = await ctx.db.queryOne('SELECT id FROM projects WHERE code = ?', [d.code.trim()]);
    if (dup) {
      return reply.code(409).send({ ok: false, code: 'DUPLICATE_CODE', msg: `项目编码 ${d.code} 已存在` });
    }

    const projectId = crypto.randomUUID();
    const now = nowTimestamp();
    const settings = mergeProjectSettings(createDefaultProjectSettings(), d.settings as Partial<ProjectSettings>);

    await ctx.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO projects (
          id, code, name, owner_org, project_type, description,
          planned_start_date, planned_end_date, quality_standard, warranty_period,
          status, settings_json, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        [
          projectId,
          d.code.trim(),
          d.name.trim(),
          d.ownerOrg || '',
          d.projectType || '通用工程',
          d.description || '',
          d.plannedStartDate || '',
          d.plannedEndDate || '',
          d.qualityStandard || '合格',
          d.warrantyPeriod || '2年',
          JSON.stringify(settings),
          user.id,
          now,
          now,
        ],
      );

      // 创建者默认为该项目发包人管理员（全部标段权限）
      await tx.run(
        `INSERT INTO project_members (id, project_id, user_id, role_code, section_scopes_json, status, created_at)
         VALUES (?, ?, ?, 'owner_admin', '["ALL"]', 'active', ?)`,
        [crypto.randomUUID(), projectId, user.id, now],
      );

      // 初始化默认角色权限矩阵
      const rolePerms = createDefaultRolePermissions();
      for (const [roleCode, perms] of Object.entries(rolePerms)) {
        await tx.run(
          `INSERT INTO project_role_permissions (id, project_id, role_code, permissions_json, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          [crypto.randomUUID(), projectId, roleCode, JSON.stringify(perms), now],
        );
      }

      // 初始化默认总览视图
      await tx.run(
        `INSERT INTO project_dashboards (id, project_id, name, description, is_default, layout_json, created_by, updated_at)
         VALUES (?, ?, '综合管理驾驶舱', '系统自动生成的默认可编排总览视图', 1, ?, ?, ?)`,
        [crypto.randomUUID(), projectId, JSON.stringify(DEFAULT_DASHBOARD_LAYOUT), user.id, now],
      );

      // 若向导中填写了初始标段，一并建入并生成里程碑矩阵骨架
      if (d.initialSections?.length) {
        for (const sec of d.initialSections) {
          const secId = crypto.randomUUID();
          const adv =
            Math.round(
              Math.max(sec.contractAmount - sec.provisionalSum, 0) * settings.settlementRates.advanceRate * 100,
            ) / 100;
          await tx.run(
            `INSERT INTO sections (
              id, project_id, code, name, section_type, contractor,
              contract_amount, provisional_sum, advance_amount, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              secId,
              projectId,
              sec.code.trim(),
              sec.name.trim(),
              sec.sectionType,
              sec.contractor || '',
              sec.contractAmount,
              sec.provisionalSum,
              adv,
              now,
            ],
          );
          if (sec.sectionType === '施工') {
            for (const dim of ['unit', 'qty']) {
              for (const pct of settings.milestonePercents) {
                await tx.run(
                  `INSERT INTO milestones (id, project_id, section_id, dimension, target_percent, status, updated_at)
                   VALUES (?, ?, ?, ?, ?, '未到期', ?)`,
                  [crypto.randomUUID(), projectId, secId, dim, pct, now],
                );
              }
            }
          }
        }
      }
    });

    await writeAuditLog(ctx.db, {
      projectId,
      userId: user.id,
      action: 'CREATE',
      resourceType: 'project',
      resourceId: projectId,
      summary: `新建项目 [${d.code}] ${d.name}`,
    });

    return { ok: true, data: { id: projectId, code: d.code.trim(), name: d.name.trim(), settings } };
  });

  /** 获取单个项目详情及当前用户权限上下文 */
  app.get('/api/v1/projects/:projectId', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const r = await ctx.db.queryOne<Record<string, unknown>>('SELECT * FROM projects WHERE id = ?', [projectId]);
    if (!r) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '项目不存在' });

    return {
      ok: true,
      data: {
        project: {
          id: r.id,
          code: r.code,
          name: r.name,
          ownerOrg: r.owner_org,
          projectType: r.project_type,
          description: r.description,
          plannedStartDate: r.planned_start_date,
          plannedEndDate: r.planned_end_date,
          qualityStandard: r.quality_standard,
          warrantyPeriod: r.warranty_period,
          status: r.status,
          settings: normalizeProjectSettings(JSON.parse(String(r.settings_json || '{}')) as ProjectSettings),
        },
        access: auth.access,
      },
    };
  });

  /** 更新项目基础信息或动态字段/结算/里程碑配置 */
  app.patch('/api/v1/projects/:projectId/settings', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;

    const r = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    if (!r) return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '项目不存在' });

    const body = (req.body || {}) as {
      name?: string;
      ownerOrg?: string;
      projectType?: string;
      description?: string;
      plannedStartDate?: string;
      plannedEndDate?: string;
      status?: string;
      settings?: Partial<ProjectSettings>;
    };

    const currentSettings = JSON.parse(r.settings_json || '{}') as ProjectSettings;
    let sanitizedPatch: Partial<ProjectSettings> | undefined = body.settings;
    if (body.settings && body.settings.watermark !== undefined) {
      const checked = sanitizePhotoWatermarkConfig(
        body.settings.watermark,
        currentSettings.watermark || createDefaultPhotoWatermarkConfig(),
      );
      if (!checked.ok) {
        return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: checked.error });
      }
      sanitizedPatch = { ...body.settings, watermark: checked.config };
    }
    const nextSettings = mergeProjectSettings(currentSettings, sanitizedPatch);
    const now = nowTimestamp();

    await ctx.db.run(
      `UPDATE projects SET
        name = COALESCE(?, name),
        owner_org = COALESCE(?, owner_org),
        project_type = COALESCE(?, project_type),
        description = COALESCE(?, description),
        planned_start_date = COALESCE(?, planned_start_date),
        planned_end_date = COALESCE(?, planned_end_date),
        status = COALESCE(?, status),
        settings_json = ?,
        updated_at = ?
       WHERE id = ?`,
      [
        body.name ?? null,
        body.ownerOrg ?? null,
        body.projectType ?? null,
        body.description ?? null,
        body.plannedStartDate ?? null,
        body.plannedEndDate ?? null,
        body.status ?? null,
        JSON.stringify(nextSettings),
        now,
        projectId,
      ],
    );

    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'UPDATE',
      resourceType: 'project_settings',
      resourceId: projectId,
      summary: '更新项目配置与动态字段定义',
    });

    return { ok: true, data: { settings: nextSettings } };
  });

  /** 项目成员列表 */
  app.get('/api/v1/projects/:projectId/members', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;

    const rows = await ctx.db.query<{
      id: string;
      user_id: string;
      username: string;
      display_name: string;
      unit_name: string;
      role_code: ProjectRoleCode;
      section_scopes_json: string;
      status: string;
    }>(
      `SELECT pm.id, pm.user_id, u.username, u.display_name, u.unit_name, pm.role_code, pm.section_scopes_json, pm.status
       FROM project_members pm
       INNER JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = ?
       ORDER BY pm.created_at ASC`,
      [projectId],
    );
    return {
      ok: true,
      data: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        username: r.username,
        displayName: r.display_name,
        unitName: r.unit_name,
        roleCode: r.role_code,
        sectionScopes: JSON.parse(r.section_scopes_json || '["ALL"]') as string[],
        status: r.status,
      })),
    };
  });

  /** 添加或更新项目成员授权与标段范围 */
  app.post('/api/v1/projects/:projectId/members', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;

    const schema = z.object({
      userId: z.string().min(1),
      roleCode: z.string().min(2).max(40),
      sectionScopes: z.array(z.string().min(1)).min(1),
      status: z.enum(['active', 'disabled']).default('active'),
      unitName: z.string().max(120).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: parsed.error.issues[0]?.message || '参数无效' });
    }
    const d = parsed.data;
    const isBuiltin = (BUILTIN_ROLE_CODES as readonly string[]).includes(d.roleCode);
    if (!isBuiltin) {
      const customRole = await ctx.db.queryOne(
        'SELECT id FROM project_custom_roles WHERE project_id = ? AND role_code = ?',
        [projectId, d.roleCode],
      );
      if (!customRole) {
        return reply.code(400).send({ ok: false, code: 'INVALID_ROLE', msg: `角色编码 [${d.roleCode}] 不存在` });
      }
    }
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO project_members (id, project_id, user_id, role_code, section_scopes_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, user_id) DO UPDATE SET
         role_code = excluded.role_code,
         section_scopes_json = excluded.section_scopes_json,
         status = excluded.status`,
      [crypto.randomUUID(), projectId, d.userId, d.roleCode, JSON.stringify(d.sectionScopes), d.status, now],
    );
    if (d.unitName !== undefined) {
      await ctx.db.run('UPDATE users SET unit_name = ? WHERE id = ?', [d.unitName.trim(), d.userId]);
    }
    return { ok: true, data: { saved: true } };
  });

  /** 查询项目角色定义清单（内置 5 角色 + 自定义角色） */
  app.get('/api/v1/projects/:projectId/roles', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;
    const builtins = BUILTIN_ROLE_CODES.map((code) => ({
      id: `builtin_${code}`,
      projectId,
      roleCode: code,
      roleName: PROJECT_ROLE_LABELS[code] || code,
      description: '系统内置角色',
      isBuiltin: true,
    }));
    const customs = await ctx.db.query<Record<string, unknown>>(
      'SELECT * FROM project_custom_roles WHERE project_id = ? ORDER BY created_at ASC',
      [projectId],
    );
    return {
      ok: true,
      data: [
        ...builtins,
        ...customs.map((c) => ({
          id: String(c.id),
          projectId,
          roleCode: String(c.role_code),
          roleName: String(c.role_name),
          description: String(c.description || ''),
          isBuiltin: false,
          createdAt: String(c.created_at || ''),
        })),
      ],
    };
  });

  /** 新增项目自定义角色 */
  app.post('/api/v1/projects/:projectId/roles', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    const schema = z.object({
      roleCode: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/, '角色编码须为 2-32 位小写字母、数字或下划线'),
      roleName: z.string().min(1).max(40),
      description: z.string().max(200).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: parsed.error.issues[0]?.message || '参数无效' });
    }
    const { roleCode, roleName, description } = parsed.data;
    if ((BUILTIN_ROLE_CODES as readonly string[]).includes(roleCode)) {
      return reply.code(409).send({ ok: false, code: 'DUPLICATE_ROLE', msg: '不能与内置角色编码重名' });
    }
    const dup = await ctx.db.queryOne(
      'SELECT id FROM project_custom_roles WHERE project_id = ? AND role_code = ?',
      [projectId, roleCode],
    );
    if (dup) {
      return reply.code(409).send({ ok: false, code: 'DUPLICATE_ROLE', msg: `角色编码 [${roleCode}] 已存在` });
    }
    const id = crypto.randomUUID();
    const now = nowTimestamp();
    await ctx.db.run(
      'INSERT INTO project_custom_roles (id, project_id, role_code, role_name, description, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, projectId, roleCode, roleName.trim(), (description || '').trim(), now],
    );
    // 初始化默认权限矩阵（全读不可写，禁止 admin）
    const initPerms = {} as Record<ModuleKey, { read: boolean; write: boolean }>;
    for (const k of ALL_MODULE_KEYS) initPerms[k] = { read: k !== 'admin', write: false };
    await ctx.db.run(
      `INSERT INTO project_role_permissions (id, project_id, role_code, permissions_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, role_code) DO UPDATE SET permissions_json = excluded.permissions_json, updated_at = excluded.updated_at`,
      [crypto.randomUUID(), projectId, roleCode, JSON.stringify(initPerms), now],
    );
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'ROLE_CREATE',
      resourceType: 'project_role',
      resourceId: id,
      summary: `新建自定义角色「${roleName}」(${roleCode})`,
    });
    return { ok: true, data: { id, projectId, roleCode, roleName, description: description || '', isBuiltin: false, createdAt: now } };
  });

  /** 删除项目自定义角色（禁止删除内置角色） */
  app.delete('/api/v1/projects/:projectId/roles/:roleCode', async (req, reply) => {
    const { projectId, roleCode } = req.params as { projectId: string; roleCode: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    if ((BUILTIN_ROLE_CODES as readonly string[]).includes(roleCode)) {
      return reply.code(400).send({ ok: false, code: 'BUILTIN_PROTECTED', msg: '系统内置角色不允许删除' });
    }
    await ctx.db.run('DELETE FROM project_custom_roles WHERE project_id = ? AND role_code = ?', [projectId, roleCode]);
    await ctx.db.run('DELETE FROM project_role_permissions WHERE project_id = ? AND role_code = ?', [projectId, roleCode]);
    return { ok: true, data: { deleted: true } };
  });

  /** 读取单用户模块级特例权限覆写 */
  app.get('/api/v1/projects/:projectId/members/:userId/overrides', async (req, reply) => {
    const { projectId, userId } = req.params as { projectId: string; userId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;
    const row = await ctx.db.queryOne<{ overrides_json: string }>(
      'SELECT overrides_json FROM project_user_overrides WHERE project_id = ? AND user_id = ?',
      [projectId, userId],
    );
    return { ok: true, data: row?.overrides_json ? (JSON.parse(row.overrides_json) as UserPermissionOverrides) : {} };
  });

  /** 保存单用户模块级特例权限覆写（grant/revoke） */
  app.put('/api/v1/projects/:projectId/members/:userId/overrides', async (req, reply) => {
    const { projectId, userId } = req.params as { projectId: string; userId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    const overrides = (req.body || {}) as UserPermissionOverrides;
    const now = nowTimestamp();
    await ctx.db.run(
      `INSERT INTO project_user_overrides (id, project_id, user_id, overrides_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, user_id) DO UPDATE SET overrides_json = excluded.overrides_json, updated_at = excluded.updated_at`,
      [crypto.randomUUID(), projectId, userId, JSON.stringify(overrides), now],
    );
    await writeAuditLog(ctx.db, {
      projectId,
      userId: auth.user.id,
      action: 'USER_OVERRIDE_UPDATE',
      resourceType: 'project_member',
      resourceId: userId,
      summary: `更新成员特例权限微调`,
      payload: overrides as Record<string, unknown>,
    });
    return { ok: true, data: overrides };
  });

  /** 删除项目成员 */
  app.delete('/api/v1/projects/:projectId/members/:userId', async (req, reply) => {
    const { projectId, userId } = req.params as { projectId: string; userId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    await ctx.db.run('DELETE FROM project_members WHERE project_id = ? AND user_id = ?', [projectId, userId]);
    return { ok: true, data: { deleted: true } };
  });

  /** 读取项目角色权限矩阵 */
  app.get('/api/v1/projects/:projectId/permissions', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'read');
    if (!auth) return;
    const [rows, customRoles] = await Promise.all([
      ctx.db.query<{ role_code: ProjectRoleCode; permissions_json: string }>(
        'SELECT role_code, permissions_json FROM project_role_permissions WHERE project_id = ?',
        [projectId],
      ),
      ctx.db.query<{ role_code: string }>(
        'SELECT role_code FROM project_custom_roles WHERE project_id = ?',
        [projectId],
      ),
    ]);
    const out = createDefaultRolePermissions();
    for (const cr of customRoles) {
      if (!out[cr.role_code]) {
        const init = {} as Record<ModuleKey, { read: boolean; write: boolean }>;
        for (const k of ALL_MODULE_KEYS) init[k] = { read: k !== 'admin', write: false };
        out[cr.role_code] = init;
      }
    }
    for (const r of rows) {
      out[r.role_code] = JSON.parse(r.permissions_json) as Record<ModuleKey, { read: boolean; write: boolean }>;
    }
    return { ok: true, data: out };
  });

  /** 保存项目角色权限矩阵 */
  app.put('/api/v1/projects/:projectId/permissions', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'admin', 'write');
    if (!auth) return;
    const body = (req.body || {}) as Record<ProjectRoleCode, Record<ModuleKey, { read: boolean; write: boolean }>>;
    const now = nowTimestamp();
    for (const [roleCode, perms] of Object.entries(body)) {
      await ctx.db.run(
        `INSERT INTO project_role_permissions (id, project_id, role_code, permissions_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, role_code) DO UPDATE SET
           permissions_json = excluded.permissions_json,
           updated_at = excluded.updated_at`,
        [crypto.randomUUID(), projectId, roleCode, JSON.stringify(perms), now],
      );
    }
    return { ok: true, data: { saved: true } };
  });

  /** 项目合同/违约条款库查询 */
  app.get('/api/v1/projects/:projectId/clauses', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'read');
    if (!auth) return;
    const rows = await ctx.db.query('SELECT * FROM project_clauses WHERE project_id = ? ORDER BY sort_order ASC, clause_no ASC', [
      projectId,
    ]);
    return { ok: true, data: rows };
  });

  /** 新增或更新条款 */
  app.post('/api/v1/projects/:projectId/clauses', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'write');
    if (!auth) return;
    const body = (req.body || {}) as {
      id?: string;
      clauseNo: string;
      title: string;
      content: string;
      penaltyStandard?: string;
      sortOrder?: number;
    };
    if (!body.clauseNo || !body.title || !body.content) {
      return reply.code(400).send({ ok: false, code: 'VALIDATION', msg: '条款编号、标题与正文不能为空' });
    }
    const id = body.id || crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO project_clauses (id, project_id, clause_no, title, content, penalty_standard, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         clause_no = excluded.clause_no,
         title = excluded.title,
         content = excluded.content,
         penalty_standard = excluded.penalty_standard,
         sort_order = excluded.sort_order`,
      [id, projectId, body.clauseNo, body.title, body.content, body.penaltyStandard || '', body.sortOrder || 0],
    );
    return { ok: true, data: { id } };
  });

  /** 删除条款 */
  app.delete('/api/v1/projects/:projectId/clauses/:clauseId', async (req, reply) => {
    const { projectId, clauseId } = req.params as { projectId: string; clauseId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'ledger', 'write');
    if (!auth) return;
    await ctx.db.run('DELETE FROM project_clauses WHERE project_id = ? AND id = ?', [projectId, clauseId]);
    return { ok: true, data: { deleted: true } };
  });
}
