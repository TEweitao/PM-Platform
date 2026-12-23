/**
 * @module web/router
 * @description Vue Router 路由表与守卫（未初始化强制跳转 Setup Wizard，未登录跳转 Login，切换项目自动加载权限上下文）。
 */
import { createRouter, createWebHistory } from 'vue-router';
import { useAppStore } from './stores/app';
import SetupView from './views/SetupView.vue';
import LoginView from './views/LoginView.vue';
import ProjectsView from './views/ProjectsView.vue';
import DashboardView from './views/DashboardView.vue';
import BoqView from './views/BoqView.vue';
import LedgerView from './views/LedgerView.vue';
import MilestonesView from './views/MilestonesView.vue';
import ProgressView from './views/ProgressView.vue';
import SettlementView from './views/SettlementView.vue';
import NoticePrintView from './views/NoticePrintView.vue';
import DocumentsView from './views/DocumentsView.vue';
import DailyScheduleView from './views/DailyScheduleView.vue';
import PlanningView from './views/PlanningView.vue';
import ProjectAdminView from './views/ProjectAdminView.vue';
import SystemAdminView from './views/SystemAdminView.vue';
import AgentConfigView from './views/AgentConfigView.vue';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/setup', component: SetupView, meta: { public: true, noShell: true } },
    { path: '/login', component: LoginView, meta: { public: true, noShell: true } },
    { path: '/projects', component: ProjectsView },
    { path: '/agent-config', component: AgentConfigView },
    { path: '/system-admin', component: SystemAdminView },
    { path: '/p/:projectId/dashboard', component: DashboardView },
    { path: '/p/:projectId/boq', component: BoqView },
    { path: '/p/:projectId/ledger', component: LedgerView },
    { path: '/p/:projectId/milestones', component: MilestonesView },
    { path: '/p/:projectId/progress', component: ProgressView },
    { path: '/p/:projectId/settlement', component: SettlementView },
    { path: '/p/:projectId/docs', component: DocumentsView },
    { path: '/p/:projectId/daily', component: DailyScheduleView },
    { path: '/p/:projectId/planning', component: PlanningView },
    { path: '/p/:projectId/notice/:recordId', component: NoticePrintView },
    { path: '/p/:projectId/admin', component: ProjectAdminView },
    { path: '/', redirect: '/projects' },
    { path: '/:pathMatch(.*)*', redirect: '/projects' },
  ],
});

let bootstrapped = false;

router.beforeEach(async (to) => {
  const store = useAppStore();
  if (!bootstrapped) {
    await store.loadPublicConfig();
    await store.restoreSession();
    if (store.user) await store.loadProjects();
    bootstrapped = true;
  }

  // 系统未初始化时强制引导至首次部署向导
  if (store.publicConfig && !store.publicConfig.initialized) {
    return to.path === '/setup' ? true : '/setup';
  }
  if (to.path === '/setup') {
    return store.user ? '/projects' : '/login';
  }

  if (!to.meta.public && !store.user) {
    return '/login';
  }

  const pid = to.params.projectId ? String(to.params.projectId) : '';
  if (pid && store.currentProject?.id !== pid) {
    try {
      await store.selectProject(pid);
    } catch {
      store.toast('无权访问该项目或项目不存在', 'err');
      return '/projects';
    }
  }
  return true;
});
