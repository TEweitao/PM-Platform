<script setup lang="ts">
/**
 * @view DashboardView
 * @description 可编排总览驾驶舱：
 * 支持多视图切换、可视化新建/编辑单张自定义口径看板卡片、调整栅格排布，以及 Agent 对话式新建卡片或重排整页。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { DashboardLayout, DashboardWidgetConfig, WidgetQueryResult } from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import DashboardWidgetRenderer, { type DashboardMetricsPayload } from '../components/DashboardWidgetRenderer.vue';
import WidgetBuilderModal from '../components/WidgetBuilderModal.vue';

interface DashboardViewRecord {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  layout: DashboardLayout;
}

const route = useRoute();
const router = useRouter();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));
const mobShowCharts = ref(false);

const views = ref<DashboardViewRecord[]>([]);
const activeViewId = ref('');
const editMode = ref(false);
const draftLayout = ref<DashboardLayout>({ version: 1, widgets: [] });
const metrics = ref<DashboardMetricsPayload | null>(null);
const customResults = ref<Record<string, WidgetQueryResult>>({});

// 新建 / 编辑卡片工作室弹窗
const showBuilder = ref(false);
const editingWidgetIdx = ref<number | null>(null);

// Agent 智能构建面板
const showAgent = ref(false);
const agentComposeMode = ref<'add_widget' | 'replace_layout'>('add_widget');
const agentPrompt = ref('');
const agentRunning = ref(false);
const agentExplanation = ref('');
const agentMode = ref('');

const activeView = computed(() => views.value.find((v) => v.id === activeViewId.value) || views.value[0]);
const displayedWidgets = computed(() =>
  editMode.value ? draftLayout.value.widgets : activeView.value?.layout?.widgets || [],
);

/** 为当前布局中所有带动态 query 的卡片批量拉取数据 */
async function refreshDynamicQueries(widgets: DashboardWidgetConfig[]) {
  const queryWidgets = widgets.filter((w) => Boolean(w.query)).map((w) => ({ id: w.id, type: w.type, query: w.query! }));
  if (!queryWidgets.length) return;
  const res = await apiRequest<{ results: Record<string, WidgetQueryResult> }>(
    `/api/v1/projects/${projectId.value}/dashboards/query`,
    { method: 'POST', body: { widgets: queryWidgets } },
  );
  customResults.value = { ...customResults.value, ...res.results };
}

async function loadAll() {
  const [dashRes, metricRes] = await Promise.all([
    apiRequest<{ views: DashboardViewRecord[] }>(`/api/v1/projects/${projectId.value}/dashboards`),
    apiRequest<DashboardMetricsPayload>(`/api/v1/projects/${projectId.value}/dashboards/metrics`),
  ]);
  views.value = dashRes.views;
  metrics.value = metricRes;
  if (!activeViewId.value && views.value.length > 0) {
    activeViewId.value = views.value[0].id;
  }
  if (activeView.value) {
    draftLayout.value = structuredClone(activeView.value.layout);
    await refreshDynamicQueries(activeView.value.layout.widgets);
  }
}

onMounted(loadAll);
watch(projectId, loadAll);

async function switchView(id: string) {
  activeViewId.value = id;
  const v = views.value.find((x) => x.id === id);
  if (v) {
    draftLayout.value = structuredClone(v.layout);
    await refreshDynamicQueries(v.layout.widgets);
  }
  editMode.value = false;
}

function openCreateWidget() {
  editingWidgetIdx.value = null;
  showBuilder.value = true;
}

function openEditWidget(idx: number) {
  editingWidgetIdx.value = idx;
  editMode.value = true;
  showBuilder.value = true;
}

async function onWidgetSaved(widget: DashboardWidgetConfig) {
  editMode.value = true;
  if (editingWidgetIdx.value === null) {
    draftLayout.value.widgets.push(widget);
  } else {
    draftLayout.value.widgets[editingWidgetIdx.value] = widget;
  }
  showBuilder.value = false;
  await refreshDynamicQueries([widget]);
  store.toast('卡片已写入当前草稿，记得点击“保存当前视图”持久化', 'info');
}

function moveWidget(idx: number, delta: number) {
  const arr = draftLayout.value.widgets;
  const target = idx + delta;
  if (target < 0 || target >= arr.length) return;
  [arr[idx], arr[target]] = [arr[target], arr[idx]];
}

function removeWidget(idx: number) {
  draftLayout.value.widgets.splice(idx, 1);
}

async function saveLayout(asNew = false) {
  const name = asNew ? prompt('请输入新视图名称', `${activeView.value?.name || '自定义视图'} 副本`) : activeView.value?.name;
  if (!name) return;
  try {
    const res = await apiRequest<{ id: string }>(`/api/v1/projects/${projectId.value}/dashboards`, {
      method: 'POST',
      body: {
        id: asNew ? undefined : activeView.value?.id,
        name,
        isDefault: asNew ? false : activeView.value?.isDefault,
        layout: draftLayout.value,
      },
    });
    editMode.value = false;
    await loadAll();
    activeViewId.value = res.id;
    store.toast('总览视图已保存', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function pushReminders() {
  try {
    const res = await apiRequest<{ summary: { total: number; overdue: number; urgent: number } }>(
      `/api/v1/projects/${projectId.value}/reminders/push`,
      { method: 'POST' },
    );
    store.toast(`已推送到期提醒：共 ${res.summary.total} 项（逾期 ${res.summary.overdue} / 紧急 ${res.summary.urgent}）`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function runAgentCompose() {
  if (!agentPrompt.value.trim()) return;
  agentRunning.value = true;
  try {
    const res = await apiRequest<{
      mode: string;
      composeMode: string;
      explanation: string;
      widget?: DashboardWidgetConfig;
      layout?: DashboardLayout;
    }>(`/api/v1/projects/${projectId.value}/dashboards/agent-compose`, {
      method: 'POST',
      body: { prompt: agentPrompt.value, mode: agentComposeMode.value, currentLayout: draftLayout.value },
    });
    agentExplanation.value = res.explanation;
    agentMode.value = res.mode;
    editMode.value = true;

    if (res.composeMode === 'add_widget' && res.widget) {
      draftLayout.value.widgets.push(res.widget);
      await refreshDynamicQueries([res.widget]);
      store.toast('Agent 已创建定制卡片并追加到画布，请预览后保存', 'ok');
    } else if (res.layout) {
      draftLayout.value = res.layout;
      await refreshDynamicQueries(res.layout.widgets);
      store.toast('Agent 已重排整页视图，请预览后保存', 'ok');
    }
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    agentRunning.value = false;
  }
}
</script>

<template>
  <div style="display: grid; gap: 16px">
    <!-- 移动端专属首屏驾驶舱（桌面端自动隐藏） -->
    <div v-if="metrics" class="mob-hero-card mob-only">
      <div style="font-size: 12px; opacity: 0.85">{{ store.currentProject?.name }}</div>
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 10px">
        <div>
          <div style="font-size: 11px; opacity: 0.8">单元完工率</div>
          <div class="kpi-value" style="font-size: 26px; font-weight: 700">
            {{ metrics.kpis.unit_completion?.value ?? 0 }}{{ metrics.kpis.unit_completion?.unit || '%' }}
          </div>
          <div style="font-size: 11px; opacity: 0.85">{{ metrics.kpis.unit_completion?.sub }}</div>
        </div>
        <div>
          <div style="font-size: 11px; opacity: 0.8">合同产值进度</div>
          <div class="kpi-value" style="font-size: 26px; font-weight: 700">
            {{ metrics.kpis.contract_progress?.value ?? 0 }}{{ metrics.kpis.contract_progress?.unit || '%' }}
          </div>
          <div style="font-size: 11px; opacity: 0.85">{{ metrics.kpis.contract_progress?.sub }}</div>
        </div>
      </div>
    </div>

    <div class="mob-quick-grid mob-only">
      <button type="button" class="mob-quick-item" @click="router.push(`/p/${projectId}/progress`)"><span>🚧</span><span>施工进度</span></button>
      <button type="button" class="mob-quick-item" @click="router.push(`/p/${projectId}/ledger`)"><span>🗂️</span><span>登记台账</span></button>
      <button type="button" class="mob-quick-item" @click="router.push(`/p/${projectId}/boq`)"><span>📋</span><span>单元图纸</span></button>
      <button type="button" class="mob-quick-item" @click="router.push(`/p/${projectId}/docs`)"><span>📜</span><span>文档签章</span></button>
    </div>

    <div
      v-if="metrics && metrics.alerts.length > 0"
      class="card mob-only"
      style="background: #fff7ed; border-color: #fed7aa; padding: 10px 12px; font-size: 13px; color: #9a3412"
      @click="router.push(`/p/${projectId}/ledger`)"
    >
      ⚠️ 当前有 <strong>{{ metrics.alerts.length }}</strong> 项临期/逾期预警，点击查看台账 →
    </div>

    <div v-if="metrics && metrics.sectionMetrics.length > 0" class="card mob-only" style="padding: 12px">
      <div style="font-size: 13px; font-weight: 600; margin-bottom: 8px">各标段执行进度</div>
      <div style="display: grid; gap: 8px">
        <div v-for="s in metrics.sectionMetrics" :key="s.sectionId">
          <div style="display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 3px">
            <span>{{ s.code }} {{ s.name }}</span>
            <span class="num">{{ s.unitRate }}% ({{ s.unitDone }}/{{ s.unitTotal }})</span>
          </div>
          <div class="mob-prog-bar"><div class="mob-prog-fill" :style="{ width: `${Math.min(100, s.unitRate)}%` }"></div></div>
        </div>
      </div>
    </div>

    <button type="button" class="btn mob-only" style="width: 100%" @click="mobShowCharts = !mobShowCharts">
      {{ mobShowCharts ? '收起完整驾驶舱图表 ▴' : '展开完整驾驶舱图表与编排 ▾' }}
    </button>

    <div class="desktop-reports-wrap" :class="{ 'mob-collapsed': !mobShowCharts }" style="display: grid; gap: 16px">
    <div class="card" style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px">
      <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
        <strong style="font-size: 16px">项目总览</strong>
        <button
          v-for="v in views"
          :key="v.id"
          class="btn btn-sm"
          :class="{ 'btn-primary': v.id === activeView?.id }"
          @click="switchView(v.id)"
        >
          {{ v.name }}
        </button>
      </div>

      <div v-if="store.canWrite('dashboard')" style="display: flex; gap: 8px; flex-wrap: wrap">
        <button class="btn btn-sm" @click="pushReminders">🔔 推送提醒</button>
        <button class="btn btn-sm btn-primary" @click="openCreateWidget">+ 新建看板卡片</button>
        <button class="btn btn-sm" @click="showAgent = !showAgent">✨ Agent 智能构建</button>
        <button class="btn btn-sm" @click="editMode = !editMode">{{ editMode ? '退出编辑' : '🛠️ 编辑排布' }}</button>
        <template v-if="editMode">
          <button class="btn btn-sm btn-primary" @click="saveLayout(false)">保存当前视图</button>
          <button class="btn btn-sm" @click="saveLayout(true)">另存为新视图</button>
        </template>
      </div>
    </div>

    <!-- Agent 对话式创建卡片 / 视图编排面板 -->
    <div v-if="showAgent" class="card" style="background: var(--brand-weak-2); border-color: var(--brand-weak)">
      <div class="card-header">
        <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap">
          <h4 class="card-title">✨ Agent 智能看板构建助手</h4>
          <select v-model="agentComposeMode" class="select" style="width: auto; font-size: 12px; padding: 4px 8px">
            <option value="add_widget">新建并追加自定义卡片</option>
            <option value="replace_layout">生成并替换整页视图</option>
          </select>
        </div>
        <span class="tag tag-info">{{ agentMode === 'llm' ? '外部 AI 网关模式' : '自动适配本地/AI 模式' }}</span>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <input
          v-model="agentPrompt"
          class="input"
          style="flex: 1; min-width: 240px"
          placeholder="例如：按施工片区统计作业区段估算金额，使用纵向柱状图展示"
          @keyup.enter="runAgentCompose"
        />
        <button class="btn btn-primary" :disabled="agentRunning" @click="runAgentCompose">
          {{ agentRunning ? '生成中...' : agentComposeMode === 'add_widget' ? '生成新卡片' : '生成整页布局' }}
        </button>
      </div>
      <div style="display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px">
        <button
          v-for="sample in [
            '按施工片区统计估算造价，纵向柱状图',
            '统计涉及管线迁改的区段完工率，环形仪表盘',
            '按专业类别统计基线金额，实心饼图',
            '月度实付结算趋势，面积折线图',
          ]"
          :key="sample"
          type="button"
          class="btn btn-sm"
          style="font-size: 11px"
          @click="agentPrompt = sample"
        >
          {{ sample }}
        </button>
      </div>
      <div v-if="agentExplanation" style="margin-top: 8px; font-size: 12px; color: var(--brand)">
        {{ agentExplanation }}
      </div>
    </div>

    <!-- 12列响应式看板画布 -->
    <div class="grid-12">
      <div v-for="(w, idx) in displayedWidgets" :key="w.id" :class="`col-${w.colSpan}`">
        <DashboardWidgetRenderer :widget="w" :metrics="metrics" :query-result="customResults[w.id]">
          <template v-if="editMode" #actions>
            <div style="display: flex; gap: 4px; align-items: center">
              <button class="btn btn-sm" title="编辑数据口径与图表表达" @click="openEditWidget(idx)">✎</button>
              <select v-model.number="w.colSpan" class="select" style="width: auto; padding: 2px 6px; font-size: 12px">
                <option :value="3">1/4宽</option>
                <option :value="4">1/3宽</option>
                <option :value="6">半宽</option>
                <option :value="8">2/3宽</option>
                <option :value="12">通栏</option>
              </select>
              <button class="btn btn-sm" @click="moveWidget(idx, -1)">↑</button>
              <button class="btn btn-sm" @click="moveWidget(idx, 1)">↓</button>
              <button class="btn btn-sm btn-danger" @click="removeWidget(idx)">✕</button>
            </div>
          </template>
        </DashboardWidgetRenderer>
      </div>
    </div>

    <WidgetBuilderModal
      v-if="showBuilder"
      :project-id="projectId"
      :initial-widget="editingWidgetIdx !== null ? draftLayout.widgets[editingWidgetIdx] : null"
      :metrics="metrics"
      @close="showBuilder = false"
      @save="onWidgetSaved"
    />
    </div>
  </div>
</template>
