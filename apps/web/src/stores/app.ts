/**
 * @module web/stores/app
 * @description 全局状态仓库：系统公开配置、登录用户上下文、多项目列表及当前活动项目、全局 Toast 通知。
 */

import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { AuthUserContext, ModuleKey, ProjectAccessContext, ProjectSettings } from '@pmp/shared';
import { apiRequest, getStoredToken, setStoredToken } from '../api/client';

export interface PublicConfig {
  initialized: boolean;
  brand: { siteTitle: string; subtitle: string; timezone: string };
  authProviders: { local: boolean; feishu: boolean; oidc: boolean; oidcName: string };
}

export interface ProjectSummary {
  id: string;
  code: string;
  name: string;
  ownerOrg: string;
  projectType: string;
  status: string;
  sectionCount: number;
  unitCount: number;
  settings: ProjectSettings;
}

export interface ExternalAppItem {
  id: string;
  projectId: string | null;
  name: string;
  subtitle: string;
  url: string;
  openMode: 'new_tab' | 'iframe';
  allowedRoles: string[];
  passContext?: boolean;
}

export const useAppStore = defineStore('app', () => {
  const publicConfig = ref<PublicConfig | null>(null);
  const user = ref<AuthUserContext | null>(null);
  const projects = ref<ProjectSummary[]>([]);
  const currentProject = ref<ProjectSummary | null>(null);
  const currentAccess = ref<ProjectAccessContext | null>(null);
  const externalApps = ref<ExternalAppItem[]>([]);
  const toasts = ref<Array<{ id: number; msg: string; type: 'info' | 'ok' | 'warn' | 'err' }>>([]);
  const theme = ref<'light' | 'dark'>(localStorage.getItem('pmp_theme') === 'dark' ? 'dark' : 'light');

  function applyTheme(next: 'light' | 'dark') {
    theme.value = next;
    localStorage.setItem('pmp_theme', next);
    document.documentElement.setAttribute('data-theme', next);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', next === 'dark' ? '#17181c' : '#165DFF');
  }

  function toggleTheme() {
    applyTheme(theme.value === 'dark' ? 'light' : 'dark');
  }

  function toast(msg: string, type: 'info' | 'ok' | 'warn' | 'err' = 'info') {
    const id = Date.now() + Math.random();
    toasts.value.push({ id, msg, type });
    setTimeout(() => {
      toasts.value = toasts.value.filter((t) => t.id !== id);
    }, 3200);
  }

  async function loadPublicConfig() {
    publicConfig.value = await apiRequest<PublicConfig>('/api/v1/system/public-config');
    if (publicConfig.value?.brand?.siteTitle) {
      document.title = publicConfig.value.brand.siteTitle;
    }
  }

  async function restoreSession() {
    if (!getStoredToken()) return false;
    try {
      const data = await apiRequest<{ user: AuthUserContext }>('/api/v1/auth/me');
      user.value = data.user;
      return true;
    } catch {
      setStoredToken('');
      user.value = null;
      return false;
    }
  }

  async function loadProjects() {
    projects.value = await apiRequest<ProjectSummary[]>('/api/v1/projects');
  }

  async function selectProject(projectId: string) {
    const data = await apiRequest<{ project: ProjectSummary; access: ProjectAccessContext }>(
      `/api/v1/projects/${projectId}`,
    );
    currentProject.value = data.project;
    currentAccess.value = data.access;
    localStorage.setItem('pmp_last_project', projectId);
    externalApps.value = await apiRequest<ExternalAppItem[]>(
      `/api/v1/system/external-apps?projectId=${encodeURIComponent(projectId)}`,
    );
  }

  function canRead(mod: ModuleKey): boolean {
    if (user.value?.isSuperAdmin) return true;
    return Boolean(currentAccess.value?.permissions?.[mod]?.read);
  }

  function canWrite(mod: ModuleKey): boolean {
    if (user.value?.isSuperAdmin) return true;
    return Boolean(currentAccess.value?.permissions?.[mod]?.write);
  }

  function logout() {
    setStoredToken('');
    user.value = null;
    currentProject.value = null;
    currentAccess.value = null;
  }

  return {
    publicConfig,
    user,
    projects,
    currentProject,
    currentAccess,
    externalApps,
    toasts,
    theme,
    applyTheme,
    toggleTheme,
    toast,
    loadPublicConfig,
    restoreSession,
    loadProjects,
    selectProject,
    canRead,
    canWrite,
    logout,
  };
});
