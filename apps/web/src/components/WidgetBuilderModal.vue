<script setup lang="ts">
/**
 * @component WidgetBuilderModal
 * @description 可视化「新建 / 编辑看板卡片」工作室：
 * 左侧正交配置「数据口径（实体、聚合、自定义字段分组、多条件筛选）」与「表达方式及样式（9种图形与专属参数）」；
 * 右侧实时向服务端发送试算请求并预览真实渲染效果。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import {
  WIDGET_CATALOG,
  type DashboardWidgetConfig,
  type QueryEntityMeta,
  type WidgetQueryResult,
  type WidgetQuerySpec,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { clonePlain } from '../utils/clone';
import DashboardWidgetRenderer, { type DashboardMetricsPayload } from './DashboardWidgetRenderer.vue';

const props = defineProps<{
  projectId: string;
  initialWidget?: DashboardWidgetConfig | null;
  metrics: DashboardMetricsPayload | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'save', widget: DashboardWidgetConfig): void;
}>();

const entities = ref<QueryEntityMeta[]>([]);
const previewResult = ref<WidgetQueryResult | null>(null);
const loadingPreview = ref(false);

const defaultQuery: WidgetQuerySpec = {
  entity: 'work_units',
  metric: 'count',
  groupBy: 'sectionCode',
  filters: [],
  sortBy: 'value',
  sortOrder: 'desc',
};

const draft = reactive<DashboardWidgetConfig>({
  id: props.initialWidget?.id || `w_${Date.now().toString(36)}`,
  type: props.initialWidget?.type || 'bar_chart',
  title: props.initialWidget?.title || '新建统计看板卡片',
  subtitle: props.initialWidget?.subtitle || '',
  colSpan: props.initialWidget?.colSpan || 6,
  tone: props.initialWidget?.tone || 'brand',
  metricKey: props.initialWidget?.metricKey,
  query: clonePlain(props.initialWidget?.query || defaultQuery),
  visual: clonePlain(
    props.initialWidget?.visual || { orientation: 'vertical', donut: true, area: false, unit: '', targetValue: undefined },
  ),
});

const currentEntityMeta = computed(() => entities.value.find((e) => e.entity === draft.query?.entity));

async function loadSchema() {
  const res = await apiRequest<{ entities: QueryEntityMeta[] }>(`/api/v1/projects/${props.projectId}/dashboards/schema`);
  entities.value = res.entities;
}

async function runPreview() {
  if (!draft.query) return;
  loadingPreview.value = true;
  try {
    const res = await apiRequest<{ result: WidgetQueryResult }>(`/api/v1/projects/${props.projectId}/dashboards/query`, {
      method: 'POST',
      body: { query: draft.query, type: draft.type },
    });
    previewResult.value = res.result;
  } finally {
    loadingPreview.value = false;
  }
}

onMounted(async () => {
  await loadSchema();
  if (draft.query) await runPreview();
});

let timer: ReturnType<typeof setTimeout> | null = null;
watch(
  () => [draft.type, draft.query],
  () => {
    if (!draft.query) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(runPreview, 260);
  },
  { deep: true },
);

function selectType(nextType: DashboardWidgetConfig['type']) {
  draft.type = nextType;
  if (nextType === 'schedule_curve') {
    draft.metricKey = 'schedule_curve';
    draft.colSpan = 12;
    return;
  }
  if (!draft.query) return;
  if (nextType === 'kpi_card' || nextType === 'gauge_ring') {
    draft.query.groupBy = undefined;
  } else if (
    (nextType === 'bar_chart' || nextType === 'pie_donut' || nextType === 'progress_bar' || nextType === 'trend_line') &&
    !draft.query.groupBy
  ) {
    draft.query.groupBy = currentEntityMeta.value?.groupFields?.[0]?.key;
  }
}

function onEntityChange() {
  if (!draft.query) return;
  const meta = currentEntityMeta.value;
  draft.query.metricField = meta?.numericFields?.[0]?.key;
  draft.query.groupBy =
    draft.type === 'kpi_card' || draft.type === 'gauge_ring' ? undefined : meta?.groupFields?.[0]?.key;
  draft.query.filters = [];
}

function addFilter() {
  if (!draft.query) return;
  if (!draft.query.filters) draft.query.filters = [];
  const defaultField = currentEntityMeta.value?.filterFields?.[0]?.key || 'sectionCode';
  draft.query.filters.push({ field: defaultField, op: 'eq', value: '' });
}

function removeFilter(idx: number) {
  draft.query?.filters?.splice(idx, 1);
}

function submitSave() {
  const out = clonePlain(draft);
  if (out.type === 'schedule_curve') {
    out.metricKey = 'schedule_curve';
    delete out.query;
  } else if (out.query) {
    // 保存自定义查询时移除旧 preset metricKey 避免冲突
    delete out.metricKey;
  }
  emit('save', out);
}
</script>

<template>
  <div class="overlay-mask center" @click.self="emit('close')">
    <div class="modal-box" style="width: min(1060px, 96vw)">
      <div class="modal-head">
        <strong>{{ initialWidget ? '编辑看板卡片（口径与表达）' : '新建自定义看板卡片' }}</strong>
        <button class="btn btn-sm" @click="emit('close')">关闭</button>
      </div>

      <div class="modal-body grid-12" style="gap: 18px; align-items: start">
        <!-- 左侧配置区 -->
        <div class="col-7" style="display: grid; gap: 14px; min-width: 0">
          <div class="grid-12" style="gap: 8px">
            <div class="col-6">
              <label class="field-label">卡片标题 *</label>
              <input v-model="draft.title" class="input" placeholder="如：各施工片区估算造价对比" />
            </div>
            <div class="col-3">
              <label class="field-label">宽度 (12列栅格)</label>
              <select v-model.number="draft.colSpan" class="select">
                <option :value="3">1/4 宽 (3列)</option>
                <option :value="4">1/3 宽 (4列)</option>
                <option :value="6">半宽 (6列)</option>
                <option :value="8">2/3 宽 (8列)</option>
                <option :value="12">通栏 (12列)</option>
              </select>
            </div>
            <div class="col-3">
              <label class="field-label">主题色</label>
              <select v-model="draft.tone" class="select">
                <option value="brand">品牌蓝</option>
                <option value="ok">成功绿</option>
                <option value="warn">警示橙</option>
                <option value="purple">分类紫</option>
                <option value="err">红警</option>
              </select>
            </div>
          </div>

          <!-- 1. 视觉表达方式选择 -->
          <div class="card" style="background: var(--fill-2)">
            <div style="font-weight: 600; font-size: 13px; margin-bottom: 8px">一、选择表达方式与视觉样式</div>
            <div style="display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px">
              <button
                v-for="cat in WIDGET_CATALOG.filter((c) => c.type !== 'alert_feed')"
                :key="cat.type"
                type="button"
                class="btn btn-sm"
                :class="{ 'btn-primary': draft.type === cat.type }"
                @click="selectType(cat.type)"
              >
                {{ cat.label }}
              </button>
            </div>

            <div v-if="draft.visual" style="display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; align-items: center">
              <template v-if="draft.type === 'bar_chart'">
                <label>柱图方向：</label>
                <select v-model="draft.visual.orientation" class="select" style="width: auto">
                  <option value="vertical">纵向柱状图</option>
                  <option value="horizontal">横向条形图</option>
                </select>
              </template>
              <template v-else-if="draft.type === 'pie_donut'">
                <label><input v-model="draft.visual.donut" type="checkbox" /> 空心环状图（取消勾选为实心饼图）</label>
              </template>
              <template v-else-if="draft.type === 'trend_line'">
                <label><input v-model="draft.visual.area" type="checkbox" /> 填充面积阴影</label>
              </template>
              <template v-else-if="draft.type === 'gauge_ring' || draft.type === 'kpi_card'">
                <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
                  <span style="white-space: nowrap">自定义单位：</span>
                  <input v-model="draft.visual.unit" class="input" style="width: 90px" placeholder="默认自动" />
                  <span style="white-space: nowrap">目标参考值：</span>
                  <input v-model.number="draft.visual.targetValue" type="number" class="input" style="width: 110px" placeholder="可选" />
                </div>
              </template>
            </div>
          </div>

          <!-- 2. 数据口径配置 -->
          <div v-if="draft.type === 'schedule_curve'" class="card" style="background: var(--fill-2); font-size: 13px; color: var(--text-2)">
            此卡片自动绑定当前项目的「施工规划引擎」，实时展示计划基准、实际累计与时间消耗警戒线三轨对比（支持单元数/估算造价双口径切换）。
          </div>
          <div v-else-if="draft.query" class="card" style="background: var(--fill-2); display: grid; gap: 10px">
            <div style="font-weight: 600; font-size: 13px">二、配置数据口径（实体 · 聚合 · 自定义字段分组 · 筛选）</div>
            <div class="grid-12" style="gap: 8px">
              <div class="col-4">
                <label class="field-label">数据实体</label>
                <select v-model="draft.query.entity" class="select" @change="onEntityChange">
                  <option v-for="e in entities" :key="e.entity" :value="e.entity">{{ e.label }}</option>
                </select>
              </div>
              <div class="col-4">
                <label class="field-label">统计口径</label>
                <select v-model="draft.query.metric" class="select">
                  <option value="count">记录数量 (count)</option>
                  <option value="sum">数值求和 (sum)</option>
                  <option value="avg">平均值 (avg)</option>
                  <option v-if="currentEntityMeta?.supportsCompletionRate" value="completion_rate">完工率 (%)</option>
                </select>
              </div>
              <div class="col-4">
                <label class="field-label">分组维度</label>
                <select
                  v-model="draft.query.groupBy"
                  class="select"
                  :disabled="draft.type === 'kpi_card' || draft.type === 'gauge_ring'"
                >
                  <option :value="undefined">不分组（单值 / 明细）</option>
                  <option v-for="gf in currentEntityMeta?.groupFields || []" :key="gf.key" :value="gf.key">{{ gf.label }}</option>
                </select>
              </div>
              <div v-if="draft.query.metric === 'sum' || draft.query.metric === 'avg'" class="col-6">
                <label class="field-label">求和 / 均值字段</label>
                <select v-model="draft.query.metricField" class="select">
                  <option v-for="nf in currentEntityMeta?.numericFields || []" :key="nf.key" :value="nf.key">{{ nf.label }}</option>
                </select>
              </div>
              <div class="col-6">
                <label class="field-label">排序方式</label>
                <select v-model="draft.query.sortOrder" class="select">
                  <option value="desc">按数值降序</option>
                  <option value="asc">按数值升序</option>
                </select>
              </div>
            </div>

            <!-- 筛选条件 -->
            <div>
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px">
                <span style="font-size: 12px; color: var(--text-2)">筛选条件（支持本项目自定义字段）</span>
                <button type="button" class="btn btn-sm" @click="addFilter">+ 添加条件</button>
              </div>
              <div v-for="(flt, idx) in draft.query.filters || []" :key="idx" style="display: flex; gap: 6px; margin-bottom: 6px">
                <select v-model="flt.field" class="select" style="flex: 1.2">
                  <option v-for="ff in currentEntityMeta?.filterFields || []" :key="ff.key" :value="ff.key">{{ ff.label }}</option>
                </select>
                <select v-model="flt.op" class="select" style="flex: 0.8">
                  <option value="eq">等于</option>
                  <option value="neq">不等于</option>
                  <option value="contains">包含</option>
                  <option value="gt">大于</option>
                  <option value="lt">小于</option>
                </select>
                <input v-model="flt.value" class="input" style="flex: 1" placeholder="筛选值" />
                <button type="button" class="btn btn-sm btn-danger" @click="removeFilter(idx)">删</button>
              </div>
            </div>
          </div>
        </div>

        <!-- 右侧实时预览区 -->
        <div class="col-5" style="display: flex; flex-direction: column; gap: 8px; position: sticky; top: 0; min-width: 0">
          <div style="display: flex; justify-content: space-between; align-items: center; font-size: 13px">
            <strong>实时效果预览</strong>
            <span v-if="loadingPreview" style="color: var(--brand); font-size: 12px">查询计算中...</span>
          </div>
          <div style="background: var(--bg); padding: 14px; border-radius: 10px; border: 1px dashed var(--line-2); min-height: 200px">
            <DashboardWidgetRenderer :widget="draft" :metrics="metrics" :query-result="previewResult" />
          </div>
        </div>
      </div>

      <div class="modal-foot">
        <button class="btn" @click="emit('close')">取消</button>
        <button class="btn btn-primary" @click="submitSave">确认写入看板</button>
      </div>
    </div>
  </div>
</template>
