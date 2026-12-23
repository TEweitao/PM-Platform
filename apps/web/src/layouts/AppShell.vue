<script setup lang="ts">
/**
 * @component AppShell
 * @description 平台主导航外壳：星夜墨蓝可折叠侧边栏、顶部项目切换器、通用外部扩展插槽与移动端抽屉。
 */
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '../stores/app';
import type { ModuleKey } from '@pmp/shared';
import AiChatDrawer from '../components/AiChatDrawer.vue';
import HelpFeedbackModal from '../components/HelpFeedbackModal.vue';

const store = useAppStore();
const route = useRoute();
const router = useRouter();

const collapsed = ref(localStorage.getItem('pmp_sidebar_collapsed') === '1');
const mobileOpen = ref(false);
const iframeApp = ref<{ name: string; url: string } | null>(null);
const aiOpen = ref(false);
const helpOpen = ref(false);
const aiPendingDrafts = ref(0);
const showAiAssistant = computed(
  () => Boolean(projectId.value) && !route.path.includes('/notice/') && store.currentProject?.settings?.agent?.chatEnabled !== false,
);

const projectId = computed(() => String(route.params.projectId || store.currentProject?.id || ''));

interface NavItem {
  key: ModuleKey;
  label: string;
  path: string;
  group: 'core' | 'exec' | 'gov';
  icon: string;
}

const navItems = computed<NavItem[]>(() => {
  const pid = projectId.value;
  if (!pid) return [];
  const unitLabel = store.currentProject?.settings?.unitLabel || '作业单元';
  return [
    { key: 'dashboard', label: '项目总览', path: `/p/${pid}/dashboard`, group: 'core', icon: '📊' },
    { key: 'boq', label: `${unitLabel}与清单`, path: `/p/${pid}/boq`, group: 'core', icon: '📋' },
    { key: 'ledger', label: '登记中心', path: `/p/${pid}/ledger`, group: 'core', icon: '🗂️' },
    { key: 'milestones', label: '里程碑矩阵', path: `/p/${pid}/milestones`, group: 'exec', icon: '🚩' },
    { key: 'progress', label: '施工进度', path: `/p/${pid}/progress`, group: 'exec', icon: '🚧' },
    { key: 'progress', label: '施工规划', path: `/p/${pid}/planning`, group: 'exec', icon: '📐' },
    { key: 'settlement', label: '月度结算', path: `/p/${pid}/settlement`, group: 'exec', icon: '💰' },
    { key: 'notice', label: '文档与签章', path: `/p/${pid}/docs`, group: 'exec', icon: '📜' },
    { key: 'dashboard', label: '日报与调度', path: `/p/${pid}/daily`, group: 'exec', icon: '📅' },
    { key: 'admin', label: '项目设置与权限', path: `/p/${pid}/admin`, group: 'gov', icon: '⚙️' },
  ];
});

const visibleNav = computed(() => navItems.value.filter((i) => store.canRead(i.key)));

function toggleCollapse() {
  collapsed.value = !collapsed.value;
  localStorage.setItem('pmp_sidebar_collapsed', collapsed.value ? '1' : '0');
}

function switchProject(e: Event) {
  const pid = (e.target as HTMLSelectElement).value;
  if (pid) router.push(`/p/${pid}/dashboard`);
}

function handleLogout() {
  store.logout();
  router.push('/login');
}

function resolveExternalUrl(appItem: { url: string; passContext?: boolean }): string {
  if (!appItem.passContext || !store.currentProject) return appItem.url;
  try {
    const u = new URL(appItem.url);
    u.searchParams.set('projectId', store.currentProject.id);
    u.searchParams.set('projectCode', store.currentProject.code);
    u.searchParams.set('sectionScopes', (store.currentAccess?.sectionScopes || ['ALL']).join(','));
    return u.toString();
  } catch {
    return appItem.url;
  }
}
</script>

<template>
  <div class="app-shell" :class="{ collapsed }">
    <aside class="sidebar" :class="{ 'mobile-open': mobileOpen }">
      <div class="sidebar-brand">
        <div class="brand-mark">PM</div>
        <div class="brand-text">
          <div class="brand-title">{{ store.publicConfig?.brand.siteTitle || '工程项目管理平台' }}</div>
          <div class="brand-sub">{{ store.currentProject?.code || '多项目门户' }}</div>
        </div>
      </div>

      <nav class="sidebar-nav">
        <RouterLink class="nav-item" :class="{ active: route.path === '/projects' }" to="/projects" @click="mobileOpen = false">
          <span>🏢</span>
          <span class="nav-label">项目门户</span>
        </RouterLink>

        <template v-if="projectId">
          <div class="nav-group-label">核心业务</div>
          <RouterLink
            v-for="item in visibleNav.filter((n) => n.group === 'core')"
            :key="item.path"
            class="nav-item"
            :class="{ active: route.path === item.path }"
            :to="item.path"
            @click="mobileOpen = false"
          >
            <span>{{ item.icon }}</span>
            <span class="nav-label">{{ item.label }}</span>
          </RouterLink>

          <div class="nav-group-label">履约执行</div>
          <RouterLink
            v-for="item in visibleNav.filter((n) => n.group === 'exec')"
            :key="item.path"
            class="nav-item"
            :class="{ active: route.path === item.path }"
            :to="item.path"
            @click="mobileOpen = false"
          >
            <span>{{ item.icon }}</span>
            <span class="nav-label">{{ item.label }}</span>
          </RouterLink>

          <div v-if="visibleNav.some((n) => n.group === 'gov') || store.user?.isSuperAdmin" class="nav-group-label">
            治理与配置
          </div>
          <RouterLink
            v-for="item in visibleNav.filter((n) => n.group === 'gov')"
            :key="item.path"
            class="nav-item"
            :class="{ active: route.path === item.path }"
            :to="item.path"
            @click="mobileOpen = false"
          >
            <span>{{ item.icon }}</span>
            <span class="nav-label">{{ item.label }}</span>
          </RouterLink>
        </template>

        <RouterLink
          v-if="store.user?.isSuperAdmin"
          class="nav-item"
          :class="{ active: route.path === '/agent-config' }"
          to="/agent-config"
          @click="mobileOpen = false"
        >
          <span>🤖</span>
          <span class="nav-label">Agent 配置中心</span>
        </RouterLink>
        <RouterLink
          v-if="store.user?.isSuperAdmin"
          class="nav-item"
          :class="{ active: route.path === '/system-admin' }"
          to="/system-admin"
          @click="mobileOpen = false"
        >
          <span>🔌</span>
          <span class="nav-label">系统配置中心</span>
        </RouterLink>
      </nav>

      <!-- 通用外部扩展应用插槽（仅当管理员配置且启用时出现） -->
      <div v-if="store.externalApps.length > 0" class="ext-box">
        <div class="ext-box-text" style="font-size: 11px; color: #93c5fd; margin-bottom: 4px">外部扩展系统</div>
        <template v-for="appItem in store.externalApps" :key="appItem.id">
          <a
            v-if="appItem.openMode === 'new_tab'"
            class="ext-link"
            :href="resolveExternalUrl(appItem)"
            target="_blank"
            rel="noopener noreferrer"
          >
            <span class="ext-box-text">{{ appItem.name }}</span>
            <span>↗</span>
          </a>
          <a
            v-else
            class="ext-link"
            href="javascript:void(0)"
            @click="iframeApp = { name: appItem.name, url: resolveExternalUrl(appItem) }"
          >
            <span class="ext-box-text">{{ appItem.name }}</span>
            <span>▣</span>
          </a>
        </template>
      </div>
    </aside>

    <div class="main-area">
      <header class="topbar">
        <div class="topbar-left">
          <button class="btn btn-sm mobile-menu-btn" @click="mobileOpen = !mobileOpen">☰</button>
          <button class="btn btn-sm" title="折叠/展开侧边栏" @click="toggleCollapse">⇄</button>
          <select
            v-if="store.projects.length > 0"
            class="select"
            style="width: auto; min-width: 210px"
            :value="projectId"
            @change="switchProject"
          >
            <option value="" disabled>-- 选择当前工程项目 --</option>
            <option v-for="p in store.projects" :key="p.id" :value="p.id">[{{ p.code }}] {{ p.name }}</option>
          </select>
        </div>
        <div class="topbar-right">
          <button v-if="projectId" class="btn btn-sm" @click="helpOpen = true">❓ 手册与反馈</button>
          <button v-if="showAiAssistant" class="btn btn-sm btn-primary" @click="aiOpen = true">
            ✨ AI 助手
            <span v-if="aiPendingDrafts > 0" class="ai-badge">{{ aiPendingDrafts }}</span>
          </button>
          <span class="tag tag-info">{{ store.user?.displayName }}</span>
          <button class="btn btn-sm" @click="handleLogout">退出</button>
        </div>
      </header>

      <main class="page-content">
        <slot />
      </main>
    </div>

    <!-- 内嵌外部扩展系统弹窗 -->
    <div v-if="iframeApp" class="overlay-mask center" @click.self="iframeApp = null">
      <div class="modal-box" style="width: 92vw; height: 88vh">
        <div class="modal-head">
          <strong>{{ iframeApp.name }}</strong>
          <button class="btn btn-sm" @click="iframeApp = null">关闭</button>
        </div>
        <iframe :src="iframeApp.url" style="flex: 1; border: none; width: 100%" />
      </div>
    </div>

    <!-- 右下角 AI 助手悬浮入口与对话抽屉 -->
    <button
      v-if="showAiAssistant && !aiOpen"
      class="ai-fab no-print"
      title="打开工程 AI 助手"
      @click="aiOpen = true"
    >
      ✨ AI
      <span v-if="aiPendingDrafts > 0" class="ai-badge">{{ aiPendingDrafts }}</span>
    </button>
    <AiChatDrawer
      v-if="showAiAssistant"
      :project-id="projectId"
      :open="aiOpen"
      @close="aiOpen = false"
      @pending-count="aiPendingDrafts = $event"
    />
    <HelpFeedbackModal
      v-if="helpOpen && projectId"
      :project-id="projectId"
      :current-path="route.fullPath"
      @close="helpOpen = false"
    />
  </div>
</template>
