<script setup lang="ts">
/**
 * @view PlanningView
 * @description 通用施工规划与分类分析工作台（零行业硬编码）：
 * ① 难度排序与滚动计划；② 工序排期与基准计划（含许可自动解冻与效率反推）；
 * ③ 计划批次管理；④ 自定义维度分类汇总看板与大纲导出。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import {
  createDefaultPlanningConfig,
  type DifficultyFactorDef,
  type PlanBatchRecord,
  type PlanItemRecord,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));
const canWrite = computed(() => store.canWrite('progress'));

const activeTab = ref<'rolling' | 'baseline' | 'batches' | 'classify'>('rolling');
const sections = ref<Array<{ id: string; code: string; name: string }>>([]);
const selectedSectionId = ref('');

const diffItems = ref<
  Array<{
    id: string;
    code: string;
    name: string;
    sectionId: string | null;
    sectionCode: string;
    region: string;
    currentStage: string;
    estimatedAmount: number;
    plannedStartDate: string;
    plannedEndDate: string;
    difficultyScore: number;
    difficultyLevel: '高' | '中' | '低';
  }>
>([]);
const factorsDraft = ref<DifficultyFactorDef[]>([]);
const selectedUnitIds = ref<string[]>([]);
const rollingName = ref('');

const baselineForm = reactive({
  name: '',
  crewCount: 2,
  avgDaysPerUnit: 12,
  efficiencyFactor: 1.0,
  permitFreezeDays: 15,
  weatherDelayEnabled: false,
  startDate: new Date().toISOString().slice(0, 10),
});
const weatherInfo = ref<{ enabled: boolean; cityLabel: string; rainyDays: Array<{ date: string; precipitationMm: number }>; note?: string } | null>(null);
const calibrationNote = ref('');

const batches = ref<PlanBatchRecord[]>([]);
const activeBatchDetail = ref<{ batch: PlanBatchRecord; items: PlanItemRecord[] } | null>(null);

const classifyField = ref('region');
const classifyData = ref<{
  field: string;
  fieldLabel: string;
  totalUnits: number;
  availableFields: Array<{ key: string; label: string }>;
  buckets: Array<{ label: string; unitCount: number; completedCount: number; completionRate: number; estimatedAmount: number }>;
  outlineMarkdown: string;
} | null>(null);

const filteredDiffItems = computed(() =>
  selectedSectionId.value ? diffItems.value.filter((u) => u.sectionId === selectedSectionId.value) : diffItems.value,
);

async function loadAll() {
  const secRes = await apiRequest<typeof sections.value>(`/api/v1/projects/${projectId.value}/sections`);
  sections.value = secRes;
  if (!selectedSectionId.value && secRes.length > 0) {
    selectedSectionId.value = secRes[0].id;
  }
  const [dRes, bRes, wRes, cRes] = await Promise.all([
    apiRequest<{ factors: DifficultyFactorDef[]; items: typeof diffItems.value }>(
      `/api/v1/projects/${projectId.value}/planning/difficulty`,
    ),
    apiRequest<PlanBatchRecord[]>(`/api/v1/projects/${projectId.value}/planning/batches`),
    apiRequest<NonNullable<typeof weatherInfo.value>>(`/api/v1/projects/${projectId.value}/weather/forecast`),
    apiRequest<NonNullable<typeof classifyData.value>>(
      `/api/v1/projects/${projectId.value}/planning/classify?field=${encodeURIComponent(classifyField.value)}`,
    ),
  ]);
  factorsDraft.value = structuredClone(dRes.factors);
  diffItems.value = dRes.items;
  batches.value = bRes;
  weatherInfo.value = wRes;
  classifyData.value = cRes;
  const defProc = store.currentProject?.settings?.planning?.defaultProcess || createDefaultPlanningConfig().defaultProcess;
  baselineForm.crewCount = defProc.crewCount;
  baselineForm.avgDaysPerUnit = defProc.avgDaysPerUnit;
  baselineForm.efficiencyFactor = defProc.efficiencyFactor;
  baselineForm.permitFreezeDays = defProc.permitFreezeDays;
  baselineForm.weatherDelayEnabled = defProc.weatherDelayEnabled;
  if (defProc.startDate) baselineForm.startDate = defProc.startDate;
}

onMounted(loadAll);
watch(projectId, loadAll);

async function loadClassify() {
  classifyData.value = await apiRequest<NonNullable<typeof classifyData.value>>(
    `/api/v1/projects/${projectId.value}/planning/classify?field=${encodeURIComponent(classifyField.value)}${selectedSectionId.value ? `&sectionId=${encodeURIComponent(selectedSectionId.value)}` : ''}`,
  );
}

async function saveFactors() {
  if (!store.currentProject) return;
  try {
    const nextSettings = structuredClone(store.currentProject.settings);
    nextSettings.planning = {
      difficultyFactors: factorsDraft.value,
      defaultProcess: {
        crewCount: baselineForm.crewCount,
        avgDaysPerUnit: baselineForm.avgDaysPerUnit,
        efficiencyFactor: baselineForm.efficiencyFactor,
        permitFreezeDays: baselineForm.permitFreezeDays,
        weatherDelayEnabled: baselineForm.weatherDelayEnabled,
        startDate: baselineForm.startDate,
      },
    };
    await apiRequest(`/api/v1/projects/${projectId.value}/settings`, { method: 'PATCH', body: { settings: nextSettings } });
    await store.selectProject(projectId.value);
    await loadAll();
    store.toast('难度因子与默认工序参数已保存', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function generateRolling() {
  if (!selectedSectionId.value) return store.toast('请先选择标段', 'warn');
  try {
    const res = await apiRequest<{ name: string; unitCount: number }>(`/api/v1/projects/${projectId.value}/planning/generate`, {
      method: 'POST',
      body: {
        sectionId: selectedSectionId.value,
        planType: 'rolling',
        name: rollingName.value.trim() || undefined,
        unitIds: selectedUnitIds.value.length > 0 ? selectedUnitIds.value : undefined,
      },
    });
    rollingName.value = '';
    selectedUnitIds.value = [];
    await loadAll();
    store.toast(`滚动计划「${res.name}」已生成（${res.unitCount} 项）`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function generateBaseline() {
  if (!selectedSectionId.value) return store.toast('请先选择标段', 'warn');
  try {
    const res = await apiRequest<{
      name: string;
      unitCount: number;
      startDate: string;
      endDate: string;
      permitUnlocked: boolean;
      weatherDelayDays: number;
    }>(`/api/v1/projects/${projectId.value}/planning/generate`, {
      method: 'POST',
      body: {
        sectionId: selectedSectionId.value,
        planType: 'baseline',
        name: baselineForm.name.trim() || undefined,
        crewCount: baselineForm.crewCount,
        avgDaysPerUnit: baselineForm.avgDaysPerUnit,
        efficiencyFactor: baselineForm.efficiencyFactor,
        permitFreezeDays: baselineForm.permitFreezeDays,
        weatherDelayEnabled: baselineForm.weatherDelayEnabled,
        startDate: baselineForm.startDate,
      },
    });
    await loadAll();
    store.toast(
      `基准计划已生成：${res.startDate} ~ ${res.endDate}（${res.unitCount} 项${res.permitUnlocked ? '，许可已自动解冻' : ''}${res.weatherDelayDays > 0 ? `，含降雨缓冲 ${res.weatherDelayDays} 天` : ''}）`,
      'ok',
    );
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function calibrateEfficiency() {
  try {
    const res = await apiRequest<{ suggestedEfficiencyFactor: number; note: string }>(
      `/api/v1/projects/${projectId.value}/planning/calibrate`,
      { method: 'POST', body: { sectionId: selectedSectionId.value || undefined, avgDaysPerUnit: baselineForm.avgDaysPerUnit } },
    );
    baselineForm.efficiencyFactor = res.suggestedEfficiencyFactor;
    calibrationNote.value = res.note;
    store.toast(`建议效率系数已更新为 ${res.suggestedEfficiencyFactor}`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function openBatch(b: PlanBatchRecord) {
  activeBatchDetail.value = await apiRequest<{ batch: PlanBatchRecord; items: PlanItemRecord[] }>(
    `/api/v1/projects/${projectId.value}/planning/batches/${b.id}/items`,
  );
}

async function activateBatch(b: PlanBatchRecord) {
  await apiRequest(`/api/v1/projects/${projectId.value}/planning/batches/${b.id}/activate`, { method: 'PATCH' });
  await loadAll();
  store.toast(`批次「${b.name}」已激活`, 'ok');
}

async function deleteBatch(b: PlanBatchRecord) {
  await apiRequest(`/api/v1/projects/${projectId.value}/planning/batches/${b.id}`, { method: 'DELETE' });
  if (activeBatchDetail.value?.batch.id === b.id) activeBatchDetail.value = null;
  await loadAll();
  store.toast('批次已删除', 'ok');
}

async function resetSectionPlans() {
  if (!selectedSectionId.value) return;
  await apiRequest(`/api/v1/projects/${projectId.value}/planning/reset`, {
    method: 'POST',
    body: { sectionId: selectedSectionId.value },
  });
  activeBatchDetail.value = null;
  await loadAll();
  store.toast('当前标段规划批次已重置', 'ok');
}

async function copyOutline() {
  if (!classifyData.value?.outlineMarkdown) return;
  await navigator.clipboard.writeText(classifyData.value.outlineMarkdown);
  store.toast('分类汇报大纲已复制到剪贴板', 'ok');
}

function exportClassifyCsv() {
  if (!classifyData.value) return;
  const rows = [
    ['分类名称', '单元总数', '已完工数', '完工率(%)', '估算造价(元)'].join(','),
    ...classifyData.value.buckets.map((b) => [JSON.stringify(b.label), b.unitCount, b.completedCount, b.completionRate, b.estimatedAmount].join(',')),
  ];
  const blob = new Blob([`\uFEFF${rows.join('\n')}`], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `分类汇总_${classifyData.value.fieldLabel}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}
</script>

<template>
  <div class="card" style="display: grid; gap: 14px">
    <div class="card-header">
      <div>
        <h3 class="card-title">📐 通用施工规划与分类分析</h3>
        <div style="font-size: 12px; color: var(--muted)">可配置难度评分、滚动/基准排期、许可自动解冻、天气缓冲与自定义维度分类看板</div>
      </div>
      <div style="display: flex; gap: 8px; align-items: center">
        <span style="font-size: 12px; color: var(--muted)">当前标段：</span>
        <select v-model="selectedSectionId" class="select" style="width: auto; min-width: 180px" @change="loadClassify">
          <option value="">全部授权标段</option>
          <option v-for="s in sections" :key="s.id" :value="s.id">{{ s.code }} {{ s.name }}</option>
        </select>
      </div>
    </div>

    <div class="tabs">
      <button class="tab-btn" :class="{ active: activeTab === 'rolling' }" @click="activeTab = 'rolling'">① 难度排序与滚动计划</button>
      <button class="tab-btn" :class="{ active: activeTab === 'baseline' }" @click="activeTab = 'baseline'">② 工序排期与基准计划</button>
      <button class="tab-btn" :class="{ active: activeTab === 'batches' }" @click="activeTab = 'batches'">③ 计划批次管理 ({{ batches.length }})</button>
      <button class="tab-btn" :class="{ active: activeTab === 'classify' }" @click="activeTab = 'classify'; loadClassify()">④ 自定义维度分类看板</button>
    </div>

    <!-- Tab 1: 难度排序与滚动计划 -->
    <div v-if="activeTab === 'rolling'" style="display: grid; gap: 12px">
      <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
        <div style="display: flex; justify-content: space-between; align-items: center">
          <strong style="font-size: 13px">难度评估权重因子（自动归一化至 0~100）</strong>
          <button v-if="canWrite" class="btn btn-sm" @click="saveFactors">保存因子权重</button>
        </div>
        <div style="display: flex; flex-wrap: wrap; gap: 10px">
          <div v-for="f in factorsDraft" :key="f.key" style="display: flex; align-items: center; gap: 6px; font-size: 12px">
            <span>{{ f.label }}</span>
            <input v-model.number="f.weight" type="number" class="input" style="width: 72px" />
          </div>
        </div>
      </div>

      <div v-if="canWrite" style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center">
        <input v-model="rollingName" class="input" style="max-width: 280px" placeholder="滚动计划名称（可选）" />
        <button class="btn btn-primary" @click="generateRolling">
          生成滚动计划（{{ selectedUnitIds.length > 0 ? `已选 ${selectedUnitIds.length} 项` : '当前标段未完工单元' }}）
        </button>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width: 40px">选</th>
              <th>编码</th>
              <th>名称</th>
              <th>标段</th>
              <th>当前阶段</th>
              <th>估算造价</th>
              <th>难度得分</th>
              <th>等级</th>
              <th>计划起止</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!filteredDiffItems.length">
              <td colspan="9" style="text-align: center; color: var(--muted); padding: 20px">暂无作业单元数据</td>
            </tr>
            <tr v-for="u in filteredDiffItems" :key="u.id">
              <td><input v-model="selectedUnitIds" type="checkbox" :value="u.id" /></td>
              <td><strong>{{ u.code }}</strong></td>
              <td>{{ u.name }}</td>
              <td>{{ u.sectionCode || '—' }}</td>
              <td>{{ u.currentStage }}</td>
              <td class="num">¥{{ u.estimatedAmount.toLocaleString('zh-CN') }}</td>
              <td class="num">{{ u.difficultyScore }}</td>
              <td>
                <span class="tag" :class="u.difficultyLevel === '高' ? 'tag-err' : u.difficultyLevel === '中' ? 'tag-warn' : 'tag-ok'">
                  {{ u.difficultyLevel }}
                </span>
              </td>
              <td class="num" style="font-size: 12px">{{ u.plannedStartDate || '—' }} ~ {{ u.plannedEndDate || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Tab 2: 工序排期与基准计划 -->
    <div v-else-if="activeTab === 'baseline'" style="display: grid; gap: 14px">
      <div class="grid-12" style="gap: 10px; background: var(--fill-2); padding: 14px; border-radius: 8px">
        <div class="col-4"><label class="field-label">基准批次名称</label><input v-model="baselineForm.name" class="input" placeholder="留空自动命名" /></div>
        <div class="col-4"><label class="field-label">计划开工日期</label><input v-model="baselineForm.startDate" type="date" class="input" /></div>
        <div class="col-4"><label class="field-label">并行班组数</label><input v-model.number="baselineForm.crewCount" type="number" min="1" class="input" /></div>
        <div class="col-4"><label class="field-label">单单元基准工期(天)</label><input v-model.number="baselineForm.avgDaysPerUnit" type="number" min="1" class="input" /></div>
        <div class="col-4"><label class="field-label">效率系数 (0.3~3.0)</label><input v-model.number="baselineForm.efficiencyFactor" type="number" step="0.05" class="input" /></div>
        <div class="col-4"><label class="field-label">许可冻结缓冲(天)</label><input v-model.number="baselineForm.permitFreezeDays" type="number" min="0" class="input" /></div>
        <div class="col-12" style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px">
          <label style="font-size: 13px">
            <input v-model="baselineForm.weatherDelayEnabled" type="checkbox" />
            计入插件化天气降雨缓冲
            <span style="color: var(--muted); font-size: 12px">
              （{{ weatherInfo?.enabled ? `已启用 · 强降雨预警 ${weatherInfo.rainyDays.length} 天` : '当前天气插件未启用，默认 0 天' }}）
            </span>
          </label>
          <div v-if="canWrite" style="display: flex; gap: 8px">
            <button class="btn" @click="calibrateEfficiency">反推历史效率系数</button>
            <button class="btn btn-primary" @click="generateBaseline">生成基准计划并回写工期</button>
          </div>
        </div>
      </div>
      <div v-if="calibrationNote" class="card" style="background: var(--brand-weak-2); font-size: 13px">
        📈 校准结果：{{ calibrationNote }}
      </div>
      <div style="font-size: 12px; color: var(--muted)">
        说明：生成基准计划时，系统会自动检测当前标段台账中的有效许可记录；若存在有效许可，冻结期将自动解冻为 0 天，并同步回写作业单元的计划起止日期以驱动总览「序时进度警戒线」。
      </div>
    </div>

    <!-- Tab 3: 计划批次管理 -->
    <div v-else-if="activeTab === 'batches'" style="display: grid; gap: 12px">
      <div style="display: flex; justify-content: flex-end">
        <button v-if="canWrite && selectedSectionId" class="btn btn-sm btn-danger" @click="resetSectionPlans">重置当前标段全部批次</button>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>批次名称</th>
              <th>标段</th>
              <th>类型</th>
              <th>状态</th>
              <th>单元数</th>
              <th>起止区间</th>
              <th>更新时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!batches.length">
              <td colspan="8" style="text-align: center; color: var(--muted); padding: 20px">暂无计划批次</td>
            </tr>
            <tr v-for="b in batches" :key="b.id">
              <td><strong>{{ b.name }}</strong></td>
              <td>{{ b.sectionCode || '—' }}</td>
              <td><span class="tag tag-info">{{ b.planType === 'baseline' ? '基准计划' : '滚动计划' }}</span></td>
              <td><span class="tag" :class="b.status === 'active' ? 'tag-ok' : 'tag-warn'">{{ b.status === 'active' ? '激活中' : '已归档' }}</span></td>
              <td class="num">{{ b.unitCount }}</td>
              <td class="num" style="font-size: 12px">{{ b.startDate }} ~ {{ b.endDate }}</td>
              <td style="font-size: 12px">{{ b.updatedAt.slice(0, 16) }}</td>
              <td style="display: flex; gap: 6px">
                <button class="btn btn-sm" @click="openBatch(b)">明细</button>
                <button v-if="canWrite && b.status !== 'active'" class="btn btn-sm btn-primary" @click="activateBatch(b)">激活</button>
                <button v-if="canWrite" class="btn btn-sm btn-danger" @click="deleteBatch(b)">删</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="activeBatchDetail" class="card" style="background: var(--fill-2); display: grid; gap: 8px">
        <div style="display: flex; justify-content: space-between; align-items: center">
          <strong>批次明细：{{ activeBatchDetail.batch.name }}（{{ activeBatchDetail.items.length }} 项）</strong>
          <button class="btn btn-sm" @click="activeBatchDetail = null">收起</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>序</th><th>编码</th><th>名称</th><th>难度</th><th>计划开始</th><th>计划结束</th><th>工期(天)</th><th>备注</th></tr></thead>
            <tbody>
              <tr v-for="it in activeBatchDetail.items" :key="it.id">
                <td class="num">{{ it.seqOrder }}</td>
                <td>{{ it.workUnitCode }}</td>
                <td>{{ it.workUnitName }}</td>
                <td>{{ it.difficultyScore }} ({{ it.difficultyLevel }})</td>
                <td class="num">{{ it.plannedStartDate }}</td>
                <td class="num">{{ it.plannedEndDate }}</td>
                <td class="num">{{ it.plannedDays }}</td>
                <td>{{ it.remark }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Tab 4: 自定义维度分类看板 -->
    <div v-else-if="activeTab === 'classify'" style="display: grid; gap: 12px">
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px">
        <div style="display: flex; align-items: center; gap: 8px">
          <span style="font-size: 13px">分类维度：</span>
          <select v-model="classifyField" class="select" style="width: auto; min-width: 180px" @change="loadClassify">
            <option v-for="f in classifyData?.availableFields || []" :key="f.key" :value="f.key">{{ f.label }}</option>
          </select>
        </div>
        <div style="display: flex; gap: 8px">
          <button class="btn btn-sm" @click="copyOutline">📋 复制汇报大纲</button>
          <button class="btn btn-sm btn-primary" @click="exportClassifyCsv">导出 CSV</button>
        </div>
      </div>

      <div v-if="classifyData" class="grid-12" style="gap: 12px">
        <div v-for="b in classifyData.buckets" :key="b.label" class="card col-4" style="background: var(--fill-2)">
          <div style="display: flex; justify-content: space-between; margin-bottom: 6px">
            <strong>{{ b.label }}</strong>
            <span class="tag tag-info">{{ b.unitCount }} 项</span>
          </div>
          <div style="font-size: 12px; color: var(--muted); margin-bottom: 6px">
            完工 {{ b.completedCount }}/{{ b.unitCount }}（{{ b.completionRate }}%） · ¥{{ b.estimatedAmount.toLocaleString('zh-CN') }}
          </div>
          <div style="height: 8px; border-radius: 4px; background: var(--line); overflow: hidden">
            <div :style="{ width: `${b.completionRate}%`, height: '100%', background: 'var(--brand)' }" />
          </div>
        </div>
      </div>

      <pre v-if="classifyData" class="card" style="background: var(--fill-2); font-size: 12px; white-space: pre-wrap; margin: 0">{{ classifyData.outlineMarkdown }}</pre>
    </div>
  </div>
</template>
