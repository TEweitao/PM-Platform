<script setup lang="ts">
/**
 * @component AppShell
 * @description Material Design 3 浅色 Navigation Drawer 主导航外壳：
 * 精简 3 组 7+1 信息架构、统一线性图标 <MdIcon />、36px 顶栏对齐与外部应用上下文透传。
 */
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '../stores/app';
import type { ModuleKey } from '@pmp/shared';
import MdIcon from '../components/MdIcon.vue';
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
const projectId = computed(() => String(route.params.projectId || store.currentProject?.id || ''));

const showAiAssistant = computed(
  () => Boolean(projectId.value) && !route.path.includes('/notice/') && store.currentProject?.settings?.agent?.chatEnabled !== false,
);

interface NavItem {
  key: ModuleKey;
  label: string;
  path: string;
  group: 'overview' | 'exec' | 'gov';
  icon: string;
}

const navItems = computed<NavItem[]>(() => {
  const pid = projectId.value;
  if (!pid) return [];
  return [
    { key: 'dashboard', label: '总览驾驶舱', path: `/p/${pid}/dashboard`, group: 'overview', icon: 'dashboard' },
    { key: 'boq', label: '工程主数据', path: `/p/${pid}/boq`, group: 'overview', icon: 'inventory' },
    { key: 'progress', label: '计划与排期', path: `/p/${pid}/planning`, group: 'exec', icon: 'schedule' },
    { key: 'progress', label: '现场执行', path: `/p/${pid}/progress`, group: 'exec', icon: 'construction' },
    { key: 'ledger', label: '合同与台账', path: `/p/${pid}/ledger`, group: 'exec', icon: 'folder' },
    { key: 'settlement', label: '造价与结算', path: `/p/${pid}/settlement`, group: 'exec', icon: 'payments' },
    { key: 'notice', label: '文档与签章', path: `/p/${pid}/docs`, group: 'exec', icon: 'description' },
    { key: 'admin', label: '项目设置', path: `/p/${pid}/admin`, group: 'gov', icon: 'settings' },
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
          <MdIcon name="home" :size="18" />
          <span class="nav-label">项目门户</span>
        </RouterLink>

        <template v-if="projectId">
          <div v-if="visibleNav.some((n) => n.group === 'overview')" class="nav-group-label">概览与底座</div>
          <RouterLink
            v-for="item in visibleNav.filter((n) => n.group === 'overview')"
            :key="item.path"
            class="nav-item"
            :class="{ active: route.path === item.path }"
            :to="item.path"
            @click="mobileOpen = false"
          >
            <MdIcon :name="item.icon" :size="18" />
            <span class="nav-label">{{ item.label }}</span>
          </RouterLink>

          <div v-if="visibleNav.some((n) => n.group === 'exec')" class="nav-group-label">计划与履约</div>
          <RouterLink
            v-for="item in visibleNav.filter((n) => n.group === 'exec')"
            :key="item.path"
            class="nav-item"
            :class="{ active: route.path === item.path }"
            :to="item.path"
            @click="mobileOpen = false"
          >
            <MdIcon :name="item.icon" :size="18" />
            <span class="nav-label">{{ item.label }}</span>
          </RouterLink>

          <div v-if="visibleNav.some((n) => n.group === 'gov') || store.user?.isSuperAdmin" class="nav-group-label">
            治理与系统
          </div>
          <RouterLink
            v-for="item in visibleNav.filter((n) => n.group === 'gov')"
            :key="item.path"
            class="nav-item"
            :class="{ active: route.path === item.path }"
            :to="item.path"
            @click="mobileOpen = false"
          >
            <MdIcon :name="item.icon" :size="18" />
            <span class="nav-label">{{ item.label }}</span>
          </RouterLink>
        </template>

        <RouterLink
          v-if="store.user?.isSuperAdmin"
          class="nav-item"
          :class="{ active: route.path === '/system-admin' }"
          to="/system-admin"
          @click="mobileOpen = false"
        >
          <MdIcon name="admin" :size="18" />
          <span class="nav-label">系统管理</span>
        </RouterLink>
      </nav>

      <!-- 通用外部扩展应用插槽 -->
      <div v-if="store.externalApps.length > 0" class="ext-box">
        <div class="ext-box-text" style="font-size: 11px; font-weight: 600; color: var(--muted); margin-bottom: 4px">
          外部扩展应用
        </div>
        <template v-for="appItem in store.externalApps" :key="appItem.id">
          <a
            v-if="appItem.openMode === 'new_tab'"
            class="ext-link"
            :href="resolveExternalUrl(appItem)"
            target="_blank"
            rel="noopener noreferrer"
          >
            <span class="ext-box-text">{{ appItem.name }}</span>
            <MdIcon name="open_in_new" :size="14" />
          </a>
          <a
            v-else
            class="ext-link"
            href="javascript:void(0)"
            @click="iframeApp = { name: appItem.name, url: resolveExternalUrl(appItem) }"
          >
            <span class="ext-box-text">{{ appItem.name }}</span>
            <MdIcon name="apps" :size="14" />
          </a>
        </template>
      </div>
    </aside>

    <div class="main-area">
      <header class="topbar">
        <div class="topbar-left">
          <button class="btn btn-text btn-icon mobile-menu-btn" title="展开导航" @click="mobileOpen = !mobileOpen">
            <MdIcon name="menu" :size="20" />
          </button>
          <button class="btn btn-text btn-icon" title="折叠或展开侧边栏" @click="toggleCollapse">
            <MdIcon name="sidebar" :size="18" />
          </button>
          <select
            v-if="store.projects.length > 0"
            class="select topbar-project-select"
            :value="projectId"
            @change="switchProject"
          >
            <option value="" disabled>选择当前工程项目</option>
            <option v-for="p in store.projects" :key="p.id" :value="p.id">[{{ p.code }}] {{ p.name }}</option>
          </select>
        </div>
        <div class="topbar-right">
          <button
            class="btn btn-text btn-icon"
            :title="store.theme === 'dark' ? '切换浅色主题' : '切换深色主题'"
            @click="store.toggleTheme"
          >
            <MdIcon :name="store.theme === 'dark' ? 'sun' : 'moon'" :size="17" />
          </button>
          <button v-if="projectId" class="btn btn-text" @click="helpOpen = true">
            <MdIcon name="help" :size="16" />
            <span>手册与反馈</span>
          </button>
          <button v-if="showAiAssistant" class="btn btn-tonal" @click="aiOpen = true">
            <MdIcon name="sparkle" :size="16" />
            <span>AI 助手</span>
            <span v-if="aiPendingDrafts > 0" class="ai-badge">{{ aiPendingDrafts }}</span>
          </button>
          <span class="user-chip">{{ store.user?.displayName }}</span>
          <button class="btn btn-text" @click="handleLogout">退出</button>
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
      <MdIcon name="sparkle" :size="16" />
      <span>AI 助手</span>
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
