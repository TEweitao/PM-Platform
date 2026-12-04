<script setup lang="ts">
/**
 * @view DashboardView
 * @description 可编排总览驾驶舱：支持多视图切换、手动编辑排布（增删组件/调整栅格跨度/上下移位）以及 Agent 对话式一键布局。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { WIDGET_CATALOG, type DashboardLayout, type DashboardWidgetConfig } from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import DashboardWidgetRenderer, { type DashboardMetricsPayload } from '../components/DashboardWidgetRenderer.vue';

interface DashboardViewRecord {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  layout: DashboardLayout;
}

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

const views = ref<DashboardViewRecord[]>([]);
const activeViewId = ref('');
const editMode = ref(false);
const draftLayout = ref<DashboardLayout>({ version: 1, widgets: [] });
const metrics = ref<DashboardMetricsPayload | null>(null);

// Agent 智能排布状态
const showAgent = ref(false);
const agentPrompt = ref('');
const agentRunning = ref(false);
const agentExplanation = ref('');
const agentMode = ref('');

const activeView = computed(() => views.value.find((v) => v.id === activeViewId.value) || views.value[0]);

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
  }
}

onMounted(loadAll);
watch(projectId, loadAll);

function switchView(id: string) {
  activeViewId.value = id;
  const v = views.value.find((x) => x.id === id);
  if (v) draftLayout.value = structuredClone(v.layout);
  editMode.value = false;
}

function addWidgetFromCatalog(entryIndex: number) {
  const cat = WIDGET_CATALOG[entryIndex];
  const metric = cat.supportedMetrics[0];
  const next: DashboardWidgetConfig = {
    id: `w_${Date.now().toString(36)}`,
    type: cat.type,
    title: metric.label,
    colSpan: cat.defaultColSpan,
    metricKey: metric.key,
    groupBy: metric.defaultGroupBy,
    tone: 'brand',
  };
  draftLayout.value.widgets.push(next);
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

async function runAgentCompose() {
  if (!agentPrompt.value.trim()) return;
  agentRunning.value = true;
  try {
    const res = await apiRequest<{ mode: string; explanation: string; layout: DashboardLayout }>(
      `/api/v1/projects/${projectId.value}/dashboards/agent-compose`,
      {
        method: 'POST',
        body: { prompt: agentPrompt.value, currentLayout: draftLayout.value },
      },
    );
    draftLayout.value = res.layout;
    agentExplanation.value = res.explanation;
    agentMode.value = res.mode;
    editMode.value = true;
    store.toast('Agent 已生成建议布局，请确认后点击保存', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    agentRunning.value = false;
  }
}
</script>

<template>
  <div style="display: grid; gap: 16px">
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
        <button class="btn btn-sm" @click="showAgent = !showAgent">✨ Agent 智能排布</button>
        <button class="btn btn-sm" @click="editMode = !editMode">{{ editMode ? '取消编辑' : '🛠️ 编辑排布' }}</button>
        <template v-if="editMode">
          <button class="btn btn-sm btn-primary" @click="saveLayout(false)">保存当前视图</button>
          <button class="btn btn-sm" @click="saveLayout(true)">另存为新视图</button>
        </template>
      </div>
    </div>

    <!-- Agent 对话式视图生成面板 -->
    <div v-if="showAgent" class="card" style="background: var(--brand-weak-2); border-color: var(--brand-weak)">
      <div class="card-header">
        <h4 class="card-title">✨ Agent 智能看板编排助手</h4>
        <span class="tag tag-info">{{ agentMode === 'llm' ? '外部 AI 网关模式' : '自动适配本地/AI 模式' }}</span>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <input
          v-model="agentPrompt"
          class="input"
          style="flex: 1; min-width: 240px"
          placeholder="例如：顶部放4个关键指标块，中间放各标段进度条和专业占比环状图，底部放甘特图和月度结算趋势"
          @keyup.enter="runAgentCompose"
        />
        <button class="btn btn-primary" :disabled="agentRunning" @click="runAgentCompose">
          {{ agentRunning ? '生成排布中...' : '生成视图布局' }}
        </button>
      </div>
      <div v-if="agentExplanation" style="margin-top: 8px; font-size: 12px; color: var(--brand)">
        {{ agentExplanation }}
      </div>
    </div>

    <!-- 组件库快速添加条（仅编辑模式展示） -->
    <div v-if="editMode" class="card" style="background: var(--fill-2)">
      <div style="font-size: 12px; color: var(--text-2); margin-bottom: 8px">
        点击预设组件一键添加到当前画布，或直接在下方卡片调整列宽（3/4/6/8/12）与顺序：
      </div>
      <div style="display: flex; flex-wrap: wrap; gap: 8px">
        <button v-for="(cat, idx) in WIDGET_CATALOG" :key="cat.type" class="btn btn-sm" @click="addWidgetFromCatalog(idx)">
          + {{ cat.label }}
        </button>
      </div>
    </div>

    <!-- 12列响应式看板画布 -->
    <div class="grid-12">
      <div
        v-for="(w, idx) in (editMode ? draftLayout.widgets : activeView?.layout?.widgets || [])"
        :key="w.id"
        :class="`col-${w.colSpan}`"
      >
        <DashboardWidgetRenderer :widget="w" :metrics="metrics">
          <template v-if="editMode" #actions>
            <div style="display: flex; gap: 4px; align-items: center">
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
  </div>
</template>
