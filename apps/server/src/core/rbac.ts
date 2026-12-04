/**
 * @module server/core/rbac
 * @description 两级权限与标段范围隔离引擎：
 * 1. 项目级隔离：校验用户是否归属当前 projectId（系统超管豁免或自动授予完整视图）；
 * 2. 标段级隔离：过滤或拦截非 ALL 范围用户对越权标段、作业单元、台账与附件的读写。
 */

import {
  ALL_MODULE_KEYS,
  createDefaultRolePermissions,
  type AuthUserContext,
  type ModuleKey,
  type ProjectAccessContext,
  type ProjectRoleCode,
} from '@pmp/shared';
import type { DbClient } from '../db/client.js';

export class RbacError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class RbacService {
  constructor(private readonly db: DbClient) {}

  /** 获取用户对指定项目的访问上下文与模块权限矩阵 */
  async getProjectAccess(user: AuthUserContext, projectId: string): Promise<ProjectAccessContext> {
    const proj = await this.db.queryOne<{ id: string }>('SELECT id FROM projects WHERE id = ?', [projectId]);
    if (!proj) {
      throw new RbacError(404, 'PROJECT_NOT_FOUND', '目标项目不存在');
    }

    const defaults = createDefaultRolePermissions();

    if (user.isSuperAdmin) {
      const perms = {} as Record<ModuleKey, { read: boolean; write: boolean }>;
      for (const k of ALL_MODULE_KEYS) perms[k] = { read: true, write: true };
      return {
        projectId,
        roleCode: 'owner_admin',
        sectionScopes: ['ALL'],
        permissions: perms,
      };
    }

    const member = await this.db.queryOne<{
      role_code: ProjectRoleCode;
      section_scopes_json: string;
      status: string;
    }>('SELECT role_code, section_scopes_json, status FROM project_members WHERE project_id = ? AND user_id = ?', [
      projectId,
      user.id,
    ]);

    if (!member || member.status !== 'active') {
      throw new RbacError(403, 'FORBIDDEN_PROJECT', '当前账号无权访问该项目');
    }

    const scopes = JSON.parse(member.section_scopes_json || '["ALL"]') as string[];
    const customPerm = await this.db.queryOne<{ permissions_json: string }>(
      'SELECT permissions_json FROM project_role_permissions WHERE project_id = ? AND role_code = ?',
      [projectId, member.role_code],
    );

    const rolePerms = customPerm
      ? (JSON.parse(customPerm.permissions_json) as Record<ModuleKey, { read: boolean; write: boolean }>)
      : defaults[member.role_code] || defaults.contractor_doc;

    // 标段受限用户强制不可操作项目系统管理模块
    if (!scopes.includes('ALL')) {
      rolePerms.admin = { read: false, write: false };
    }

    return {
      projectId,
      roleCode: member.role_code,
      sectionScopes: scopes,
      permissions: rolePerms,
    };
  }

  /** 校验模块读或写权限，失败抛出 403 */
  assertModuleAccess(access: ProjectAccessContext, mod: ModuleKey, mode: 'read' | 'write'): void {
    const p = access.permissions[mod];
    if (!p || !p[mode]) {
      throw new RbacError(403, 'FORBIDDEN_MODULE', `无权执行模块 [${mod}] 的 ${mode === 'write' ? '写入' : '读取'} 操作`);
    }
  }

  /** 判断某个标段 ID 是否在用户授权范围内 */
  isSectionAllowed(access: ProjectAccessContext, sectionId?: string | null): boolean {
    if (access.sectionScopes.includes('ALL')) return true;
    if (!sectionId) return false;
    return access.sectionScopes.includes(sectionId);
  }

  /** 强制断言标段写/读权限，越权抛出 403 FORBIDDEN_SCOPE */
  assertSectionAllowed(access: ProjectAccessContext, sectionId?: string | null): void {
    if (!this.isSectionAllowed(access, sectionId)) {
      throw new RbacError(403, 'FORBIDDEN_SCOPE', '无权访问或修改非授权标段数据');
    }
  }
}
