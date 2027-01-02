<script setup lang="ts">
/**
 * @view PlanningView
 * @description 现代工程级「施工规划与进度排期」工作台：
 * - 修复默认优先选中施工标段（避免监理标段空屏）；
 * - 4 列顶栏 KPI 指标带 + 分段胶囊 Tab；
 * - 左侧专业 WBS 横道图（日期标尺、虚线网格、分组标题、关键路径红标、实际覆盖、滞后提示与一键策略空态）；
 * - 右侧星夜蓝顶栏 AI 施工规划师协作面板（可折叠 2 列参数表单、气泡对话、不折行发送栏）。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import {
  ENGINEERING_CATEGORIES,
  PLANNING_METHODS,
  createDefaultPlanningMethodParams,
  type PlanBatchRecord,
  type PlanItemRecord,
  type PlanLevel,
  type PlanningDraftSpec,
  type PlanningMethod,
  type PlanningMethodParams,
  type PlanningSkillDef,
  type TaskReadinessResult,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import { renderMarkdown } from '../utils/markdown';
import MilestonesView from './MilestonesView.vue';
import MdIcon from '../components/MdIcon.vue';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));
const canWrite = computed(() => store.canWrite('progress'));

type PlanTab = 'studio' | 'milestones' | 'batches' | 'insights';
const VALID_PLAN_TABS: PlanTab[] = ['studio', 'milestones', 'batches', 'insights'];
const initPlanTab = String(route.query.tab || 'studio') as PlanTab;
const activeTab = ref<PlanTab>(VALID_PLAN_TABS.includes(initPlanTab) ? initPlanTab : 'studio');
const insightView = ref<'readiness' | 'classify'>('readiness');
watch(
  () => route.query.tab,
  (t) => {
    const k = String(t || '') as PlanTab;
    if (VALID_PLAN_TABS.includes(k)) activeTab.value = k;
  },
);
const ganttFilter = ref<'all' | 'critical' | 'alert'>('all');
const sections = ref<Array<{ id: string; code: string; name: string; section_type?: string }>>([]);
const selectedSectionId = ref('');
const userSelectedSection = ref(false);

const profile = ref<{
  projectName: string;
  projectType: string;
  plannedStartDate: string;
  plannedEndDate: string;
  unitCount: number;
  activePermitCount: number;
  openCriticalIssueCount: number;
  boqCategories: Array<{ category: string; pct: number }>;
  recommendedCategory: string;
  recommendedSkillId: string;
  recommendedMethod: PlanningMethod;
  recommendReason: string;
} | null>(null);

const skills = ref<PlanningSkillDef[]>([]);
const batches = ref<PlanBatchRecord[]>([]);
const projectLevelBatches = computed(() => batches.value.filter((b) => !b.sectionId));
const currentBatch = ref<PlanBatchRecord | null>(null);
const currentItems = ref<PlanItemRecord[]>([]);

// AI 规划师协作状态
const selectedSkillId = ref('');
const userPickedSkill = ref(false);
const selectedPlanLevel = ref<PlanLevel>('phase');
const planStartDate = ref(new Date().toISOString().slice(0, 10));
const showParamTuning = ref(false);
const paramOverrides = ref<PlanningMethodParams>(createDefaultPlanningMethodParams());
const chatInput = ref('');
const planningBusy = ref(false);
const chatScrollEl = ref<HTMLElement | null>(null);
const chatMessages = ref<Array<{ role: 'user' | 'assistant'; text: string }>>([]);

// 两段式草案预览状态
const previewDraft = ref<PlanningDraftSpec | null>(null);
const previewSchedule = ref<{
  startDate: string;
  endDate: string;
  totalDays: number;
  criticalCount: number;
  gapDays: number;
  warnings: string[];
  tasks: Array<{
    taskKey: string;
    name: string;
    groupName: string;
    workUnitCode?: string;
    durationDays: number;
    predecessors: Array<{ key: string; type: 'FS' | 'SS'; lagDays: number }>;
    isCritical: boolean;
    totalFloatDays: number;
    plannedStartDate: string;
    plannedEndDate: string;
    remark?: string;
    readiness?: TaskReadinessResult;
  }>;
} | null>(null);

const readinessData = ref<{
  summary: { total: number; ready: number; warn: number; blocked: number };
  units: Array<{ workUnitId: string; workUnitCode: string; workUnitName: string; sectionCode: string; currentStage: string; readiness: TaskReadinessResult }>;
} | null>(null);
const classifyField = ref('region');
const classifyData = ref<{
  fieldLabel: string;
  availableFields: Array<{ key: string; label: string }>;
  buckets: Array<{ label: string; unitCount: number; completedCount: number; completionRate: number; estimatedAmount: number }>;
  outlineMarkdown: string;
} | null>(null);
const calibrationNote = ref('');
const editTaskForm = reactive<{ id: string; name: string; plannedDays: number; assignee: string; remark: string }>({
  id: '',
  name: '',
  plannedDays: 1,
  assignee: '',
  remark: '',
});
const showEditModal = ref(false);

const selectedSkillObj = computed(() => skills.value.find((s) => s.id === selectedSkillId.value) || skills.value[0]);
const activeMethodMeta = computed(() =>
  PLANNING_METHODS.find((m) => m.key === (selectedSkillObj.value?.method || 'cpm_wbs')),
);
const categoryLabel = computed(
  () => ENGINEERING_CATEGORIES.find((c) => c.key === profile.value?.recommendedCategory)?.label || '通用综合工程',
);

const METHOD_SHORT_LABEL: Record<string, string> = {
  cpm_wbs: '关键路径法',
  flow_section: '流水施工法',
  parallel_batch: '并行批排法',
  milestone_pull: '里程碑倒排',
};

function getMethodShort(m?: string) {
  return METHOD_SHORT_LABEL[m || ''] || '关键路径法';
}

interface GanttRowItem {
  id: string;
  key: string;
  name: string;
  group: string;
  start: string;
  end: string;
  days: number;
  isCritical: boolean;
  floatDays: number;
  pct: number;
  variance: number;
  preds: string;
  readiness?: TaskReadinessResult;
  assignee: string;
  remark: string;
}

const allGanttRows = computed<GanttRowItem[]>(() => {
  if (previewSchedule.value) {
    return previewSchedule.value.tasks.map((t) => ({
      id: '',
      key: t.taskKey,
      name: t.name,
      group: t.groupName || '通用分部',
      start: t.plannedStartDate,
      end: t.plannedEndDate,
      days: t.durationDays,
      isCritical: t.isCritical,
      floatDays: t.totalFloatDays,
      pct: 0,
      variance: 0,
      preds: t.predecessors.map((p) => `${p.key}(${p.type}${p.lagDays ? `+${p.lagDays}` : ''})`).join(', '),
      readiness: t.readiness,
      assignee: '',
      remark: t.remark || '',
    }));
  }
  return currentItems.value.map((it) => ({
    id: it.id,
    key: it.taskKey || it.workUnitCode,
    name: it.workUnitName,
    group: it.groupName || '通用分部',
    start: it.plannedStartDate,
    end: it.plannedEndDate,
    days: it.plannedDays,
    isCritical: Boolean(it.isCritical),
    floatDays: Number(it.totalFloatDays || 0),
    pct: Number(it.actualPct || 0),
    variance: Number(it.varianceDays || 0),
    preds: (it.predecessors || []).map((p) => `${p.key}(${p.type}${p.lagDays ? `+${p.lagDays}` : ''})`).join(', '),
    readiness: it.readiness,
    assignee: it.assignee || '',
    remark: it.remark || '',
  }));
});

const filteredGanttRows = computed(() => {
  if (ganttFilter.value === 'critical') return allGanttRows.value.filter((r) => r.isCritical);
  if (ganttFilter.value === 'alert') {
    return allGanttRows.value.filter((r) => r.variance > 0 || r.readiness?.status === 'blocked' || r.readiness?.status === 'warn');
  }
  return allGanttRows.value;
});

/** 按 WBS groupName 分组展示 */
const groupedGanttRows = computed(() => {
  const map = new Map<string, GanttRowItem[]>();
  for (const r of filteredGanttRows.value) {
    const g = r.group || '通用分部';
    const arr = map.get(g) || [];
    arr.push(r);
    map.set(g, arr);
  }
  return Array.from(map.entries()).map(([group, rows]) => ({ group, rows }));
});

const kpiTotalDays = computed(() => {
  if (previewSchedule.value) return previewSchedule.value.totalDays;
  if (!currentBatch.value?.startDate || !currentBatch.value?.endDate) return 0;
  const a = Date.parse(`${currentBatch.value.startDate}T00:00:00Z`);
  const b = Date.parse(`${currentBatch.value.endDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0;
  return Math.round((b - a) / 86400000) + 1;
});

const kpiDateRange = computed(() => {
  if (previewSchedule.value) return `${previewSchedule.value.startDate} ~ ${previewSchedule.value.endDate}`;
  if (currentBatch.value?.startDate && currentBatch.value?.endDate) return `${currentBatch.value.startDate} ~ ${currentBatch.value.endDate}`;
  return '暂未生成排期';
});

const kpiCriticalCount = computed(() =>
  previewSchedule.value ? previewSchedule.value.criticalCount : allGanttRows.value.filter((r) => r.isCritical).length,
);

const kpiReadinessPct = computed(() => {
  const s = readinessData.value?.summary;
  if (!s || s.total === 0) return 0;
  return Math.round((s.ready / s.total) * 100);
});

const ganttBounds = computed(() => {
  const dates = allGanttRows.value
    .flatMap((r) => [r.start, r.end])
    .filter(Boolean)
    .map((d) => Date.parse(`${d}T00:00:00Z`))
    .filter(Number.isFinite);
  const minTs = dates.length ? Math.min(...dates) : Date.now();
  const maxTs = dates.length ? Math.max(...dates) : Date.now() + 60 * 86400000;
  const span = Math.max(maxTs - minTs + 86400000, 86400000 * 7);
  const todayTs = Date.now();
  const todayVisible = todayTs >= minTs && todayTs <= maxTs + 86400000;
  const todayLeft = Math.min(100, Math.max(0, ((todayTs - minTs) / span) * 100));
  const tickCount = 5;
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) => {
    const ts = minTs + (span * i) / tickCount;
    const d = new Date(ts);
    return {
      left: (i / tickCount) * 100,
      label: `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`,
    };
  });
  return { minTs, span, todayLeft, todayVisible, ticks };
});

function barStyle(start: string, end: string) {
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return { left: '0%', width: '4%' };
  const left = Math.max(0, ((s - ganttBounds.value.minTs) / ganttBounds.value.span) * 100);
  const width = Math.max(2.6, Math.min(100 - left, ((Math.max(e, s) + 86400000 - s) / ganttBounds.value.span) * 100));
  return { left: `${left.toFixed(2)}%`, width: `${width.toFixed(2)}%` };
}

function quickStartWithSkill(method: PlanningMethod) {
  const hit = skills.value.find((s) => s.enabled && s.method === method) || skills.value.find((s) => s.enabled);
  if (hit) {
    selectedSkillId.value = hit.id;
    userPickedSkill.value = true;
  }
  runAgentPlan(`请按「${hit?.name || getMethodShort(method)}」生成施工规划草案`);
}

async function scrollChatBottom() {
  await nextTick();
  if (chatScrollEl.value) chatScrollEl.value.scrollTop = chatScrollEl.value.scrollHeight;
}

async function loadAll() {
  const secRes = await apiRequest<typeof sections.value>(`/api/v1/projects/${projectId.value}/sections`);
  sections.value = secRes;
  if (!selectedSectionId.value && secRes.length > 0) {
    // 优先选中第一个「施工」类标段，避免监理标段排在前面导致默认空屏
    const firstBuild = secRes.find((s) => s.section_type === '施工') || secRes[0];
    selectedSectionId.value = firstBuild.id;
  }
  await loadScoped();
}

async function loadScoped() {
  const sq = selectedSectionId.value ? `?sectionId=${encodeURIComponent(selectedSectionId.value)}` : '';
  const [pRes, sRes, bRes, rRes, cRes] = await Promise.all([
    apiRequest<NonNullable<typeof profile.value>>(`/api/v1/projects/${projectId.value}/planning/profile${sq}`),
    apiRequest<PlanningSkillDef[]>(`/api/v1/projects/${projectId.value}/planning/skills`),
    apiRequest<PlanBatchRecord[]>(`/api/v1/projects/${projectId.value}/planning/batches`),
    apiRequest<NonNullable<typeof readinessData.value>>(`/api/v1/projects/${projectId.value}/planning/readiness${sq}`),
    apiRequest<NonNullable<typeof classifyData.value>>(
      `/api/v1/projects/${projectId.value}/planning/classify?field=${encodeURIComponent(classifyField.value)}${selectedSectionId.value ? `&sectionId=${encodeURIComponent(selectedSectionId.value)}` : ''}`,
    ),
  ]);
  profile.value = pRes;
  skills.value = sRes;
  batches.value = bRes;
  readinessData.value = rRes;
  classifyData.value = cRes;
  if (!selectedSkillId.value || !userPickedSkill.value) {
    selectedSkillId.value = pRes.recommendedSkillId;
  }
  if (pRes.plannedStartDate) planStartDate.value = pRes.plannedStartDate;
  const sp = store.currentProject?.settings?.planning?.methodParams;
  if (sp) {
    const def = createDefaultPlanningMethodParams();
    paramOverrides.value = {
      cpm_wbs: { ...def.cpm_wbs, ...sp.cpm_wbs },
      flow_section: { ...def.flow_section, ...sp.flow_section },
      parallel_batch: { ...def.parallel_batch, ...sp.parallel_batch },
      milestone_pull: { ...def.milestone_pull, ...sp.milestone_pull },
    };
  }

  const active = bRes.find((b) => b.status === 'active' && (!selectedSectionId.value || b.sectionId === selectedSectionId.value))
    || bRes.find((b) => !selectedSectionId.value || b.sectionId === selectedSectionId.value);
  if (!active && selectedSectionId.value && !userSelectedSection.value && bRes.some((b) => !b.sectionId)) {
    selectedSectionId.value = '';
    await loadScoped();
    return;
  }
  if (active) {
    await openBatch(active, false);
  } else {
    currentBatch.value = null;
    currentItems.value = [];
  }
}

onMounted(loadAll);
watch(projectId, () => {
  selectedSectionId.value = '';
  userSelectedSection.value = false;
  userPickedSkill.value = false;
  loadAll();
});

async function openBatch(b: PlanBatchRecord, switchToStudio = true) {
  const detail = await apiRequest<{ batch: PlanBatchRecord; items: PlanItemRecord[] }>(
    `/api/v1/projects/${projectId.value}/planning/batches/${b.id}/items`,
  );
  currentBatch.value = detail.batch;
  currentItems.value = detail.items;
  if (switchToStudio) {
    previewDraft.value = null;
    previewSchedule.value = null;
    activeTab.value = 'studio';
  }
}

async function runAgentPlan(promptText?: string) {
  const msg = (promptText ?? chatInput.value).trim();
  planningBusy.value = true;
  if (msg) chatMessages.value.push({ role: 'user', text: msg });
  chatInput.value = '';
  await scrollChatBottom();
  try {
    const res = await apiRequest<{
      draft: PlanningDraftSpec;
      schedule: NonNullable<typeof previewSchedule.value>;
      reply: string;
      usedAi: boolean;
      skillUsed: { name: string };
    }>(`/api/v1/projects/${projectId.value}/planning/agent-plan`, {
      method: 'POST',
      body: {
        sectionId: selectedSectionId.value || undefined,
        skillId: selectedSkillId.value || undefined,
        planLevel: selectedPlanLevel.value,
        startDate: planStartDate.value,
        message: msg || undefined,
        currentDraft: previewDraft.value || undefined,
        methodParamsOverride: paramOverrides.value,
      },
    });
    previewDraft.value = res.draft;
    previewSchedule.value = res.schedule;
    chatMessages.value.push({
      role: 'assistant',
      text: `${res.reply}\n\n*引擎：${res.usedAi ? 'AI 大模型 + CPM 确定性校核' : '内置 Skill 规则引擎 + CPM'}*`,
    });
    activeTab.value = 'studio';
    await scrollChatBottom();
  } catch (err) {
    const m = (err as Error).message;
    chatMessages.value.push({ role: 'assistant', text: m });
    store.toast(m, 'err');
    await scrollChatBottom();
  } finally {
    planningBusy.value = false;
  }
}

async function applyPreview(lockAsBaseline: boolean) {
  if (!previewDraft.value) return;
  try {
    const res = await apiRequest<{ name: string; baselineVersion: number; taskCount: number }>(
      `/api/v1/projects/${projectId.value}/planning/apply-draft`,
      {
        method: 'POST',
        body: {
          draft: previewDraft.value,
          sectionId: selectedSectionId.value || undefined,
          lockAsBaseline,
          methodParams: paramOverrides.value,
        },
      },
    );
    previewDraft.value = null;
    previewSchedule.value = null;
    await loadScoped();
    store.toast(`已落库「${res.name}」V${res.baselineVersion}（${res.taskCount} 项任务）`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function discardPreview() {
  previewDraft.value = null;
  previewSchedule.value = null;
}

function openEditItem(r: GanttRowItem) {
  if (!r.id || !canWrite.value) return;
  editTaskForm.id = r.id;
  editTaskForm.name = r.name;
  editTaskForm.plannedDays = r.days;
  editTaskForm.assignee = r.assignee;
  editTaskForm.remark = r.remark;
  showEditModal.value = true;
}

async function saveEditItem() {
  try {
    const res = await apiRequest<{ cascaded: boolean; batch: PlanBatchRecord | null; items: PlanItemRecord[] }>(
      `/api/v1/projects/${projectId.value}/planning/items/${editTaskForm.id}`,
      {
        method: 'PATCH',
        body: {
          plannedDays: editTaskForm.plannedDays,
          assignee: editTaskForm.assignee,
          remark: editTaskForm.remark,
        },
      },
    );
    if (res.batch) currentBatch.value = res.batch;
    currentItems.value = res.items;
    showEditModal.value = false;
    store.toast(res.cascaded ? '任务已更新并自动触发下游级联重算' : '任务已更新', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function activateBatch(b: PlanBatchRecord) {
  await apiRequest(`/api/v1/projects/${projectId.value}/planning/batches/${b.id}/activate`, { method: 'PATCH' });
  await loadScoped();
  store.toast(`批次「${b.name}」已激活`, 'ok');
}

async function deleteBatch(b: PlanBatchRecord) {
  await apiRequest(`/api/v1/projects/${projectId.value}/planning/batches/${b.id}`, { method: 'DELETE' });
  await loadScoped();
  store.toast('批次已删除', 'ok');
}

async function calibrateEfficiency() {
  const res = await apiRequest<{ suggestedEfficiencyFactor: number; note: string }>(
    `/api/v1/projects/${projectId.value}/planning/calibrate`,
    { method: 'POST', body: { sectionId: selectedSectionId.value || undefined, avgDaysPerUnit: paramOverrides.value.parallel_batch.avgDaysPerUnit } },
  );
  paramOverrides.value.parallel_batch.efficiencyFactor = res.suggestedEfficiencyFactor;
  calibrationNote.value = res.note;
  store.toast(`已反推建议效率系数：${res.suggestedEfficiencyFactor}`, 'ok');
}

async function loadClassify() {
  classifyData.value = await apiRequest<NonNullable<typeof classifyData.value>>(
    `/api/v1/projects/${projectId.value}/planning/classify?field=${encodeURIComponent(classifyField.value)}${selectedSectionId.value ? `&sectionId=${encodeURIComponent(selectedSectionId.value)}` : ''}`,
  );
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
  <div class="plan-page">
    <!-- 顶部标题与控制条 -->
    <div class="plan-hero">
      <div class="plan-hero-left">
        <div class="plan-hero-title-row">
          <h2 class="page-title">计划与排期</h2>
          <span v-if="profile" class="plan-pill">推荐：{{ categoryLabel }}</span>
        </div>
        <div class="page-sub">
          <template v-if="profile">
            {{ profile.projectName }} · {{ profile.recommendReason }} · 覆盖 {{ profile.unitCount }} 个作业单元
          </template>
          <template v-else>正在加载项目画像...</template>
        </div>
      </div>
      <div class="toolbar-row">
        <select v-model="selectedSectionId" class="select plan-sec-select" @change="userSelectedSection = true; userPickedSkill = false; loadScoped()">
          <option value="">全部授权标段（含项目总控）</option>
          <option v-for="s in sections" :key="s.id" :value="s.id">
            [{{ s.section_type || '施工' }}] {{ s.code }} {{ s.name }}
          </option>
        </select>
        <RouterLink class="btn" :to="`/p/${projectId}/admin?tab=planning`">
          <MdIcon name="tune" :size="15" />
          <span>Skill 与参数配置</span>
        </RouterLink>
      </div>
    </div>

    <!-- 4 列克制 M3 KPI 指标带 -->
    <div class="kpi-strip">
      <div class="kpi-tile">
        <div class="kpi-tile-label">当前排期总工期</div>
        <div class="kpi-tile-value">{{ kpiTotalDays > 0 ? `${kpiTotalDays} 天` : '—' }}</div>
        <div class="kpi-tile-sub">{{ kpiDateRange }}</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-tile-label">关键路径任务</div>
        <div class="kpi-tile-value" :style="previewSchedule?.gapDays ? 'color: var(--err)' : ''">
          {{ kpiCriticalCount }} / {{ allGanttRows.length }}
        </div>
        <div class="kpi-tile-sub">
          {{ previewSchedule?.gapDays ? `超目标工期 ${previewSchedule.gapDays} 天` : (allGanttRows.length ? '总时差为 0 的主控链' : '待生成规划') }}
        </div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-tile-label">开工就绪率</div>
        <div class="kpi-tile-value">{{ readinessData?.summary.total ? `${kpiReadinessPct}%` : '—' }}</div>
        <div class="kpi-tile-sub">
          就绪 {{ readinessData?.summary.ready ?? 0 }} · 预警 {{ readinessData?.summary.warn ?? 0 }} · 阻滞 {{ readinessData?.summary.blocked ?? 0 }}
        </div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-tile-label">当前规划版本</div>
        <div class="kpi-tile-value">
          <template v-if="previewDraft">草案预览</template>
          <template v-else-if="currentBatch">V{{ currentBatch.baselineVersion || 1 }}（{{ currentBatch.status === 'active' ? '激活' : '归档' }}）</template>
          <template v-else>未建基线</template>
        </div>
        <div class="kpi-tile-sub">方法：{{ getMethodShort(previewDraft?.method || currentBatch?.method || selectedSkillObj?.method) }}</div>
      </div>
    </div>

    <!-- M3 Primary Underline Tabs（严格 4 个） -->
    <div class="tabs" style="margin-bottom: 0">
      <button class="tab-btn" :class="{ active: activeTab === 'studio' }" @click="activeTab = 'studio'">
        WBS 横道图与 AI 规划
      </button>
      <button class="tab-btn" :class="{ active: activeTab === 'milestones' }" @click="activeTab = 'milestones'">
        里程碑节点
      </button>
      <button class="tab-btn" :class="{ active: activeTab === 'batches' }" @click="activeTab = 'batches'">
        批次与基线 <span class="tab-badge">{{ batches.length }}</span>
      </button>
      <button class="tab-btn" :class="{ active: activeTab === 'insights' }" @click="activeTab = 'insights'; loadClassify()">
        就绪度与分类
      </button>
    </div>

    <div v-if="activeTab === 'milestones'" class="card">
      <MilestonesView :embedded="true" />
    </div>

    <!-- Tab 1: 专业双栏排期工作室 -->
    <div v-else-if="activeTab === 'studio'" class="studio-grid">
      <!-- 左栏：专业 WBS 横道图 -->
      <section class="gantt-panel">
        <div class="gantt-toolbar">
          <div class="gantt-toolbar-left">
            <strong class="gantt-title">
              {{ previewDraft ? previewDraft.name : (currentBatch?.name || 'WBS 进度横道图') }}
            </strong>
            <span v-if="previewDraft" class="tag tag-warn">预览中 · 未落库</span>
            <span v-else-if="currentBatch" class="tag tag-ok">V{{ currentBatch.baselineVersion || 1 }} · 激活</span>
          </div>
          <div class="gantt-toolbar-right">
            <div class="seg-filter">
              <button :class="{ active: ganttFilter === 'all' }" @click="ganttFilter = 'all'">全部</button>
              <button :class="{ active: ganttFilter === 'critical' }" @click="ganttFilter = 'critical'">关键路径</button>
              <button :class="{ active: ganttFilter === 'alert' }" @click="ganttFilter = 'alert'">预警/滞后</button>
            </div>
            <div class="gantt-legend">
              <span><i class="lg-dot is-crit" />关键路径</span>
              <span><i class="lg-dot is-norm" />常规</span>
              <span><i class="lg-dot is-done" />实际</span>
            </div>
          </div>
        </div>

        <!-- 预览草案确认栏 -->
        <div v-if="previewDraft && previewSchedule" class="preview-banner">
          <div class="preview-banner-info">
            <strong>草案已生成，可直接预览并确认：</strong>
            <span>{{ previewSchedule.startDate }} ~ {{ previewSchedule.endDate }}（{{ previewSchedule.totalDays }} 天，关键路径 {{ previewSchedule.criticalCount }} 项）</span>
            <span v-if="previewSchedule.gapDays > 0" class="gap-warn"> · 较目标超期 {{ previewSchedule.gapDays }} 天</span>
          </div>
          <div v-if="canWrite" class="preview-banner-actions">
            <button class="btn btn-sm" @click="discardPreview">放弃</button>
            <button class="btn btn-sm" @click="applyPreview(false)">确认落库</button>
            <button class="btn btn-sm btn-primary" @click="applyPreview(true)">锁定基准基线</button>
          </div>
        </div>

        <!-- 空态：3 张一键启动策略卡 -->
        <div v-if="!allGanttRows.length" class="gantt-empty">
          <h4>当前标段尚无施工规划</h4>
          <div
            v-if="selectedSectionId && projectLevelBatches.length > 0"
            class="card"
            style="margin-bottom: 12px; background: var(--brand-weak-2); border-color: var(--brand-weak); color: var(--text); display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 10px"
          >
            <span style="font-size: 13px">
              当前标段暂无独立排期，但本项目已有 <strong>{{ projectLevelBatches.length }}</strong> 套项目级总控规划。
            </span>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              @click="selectedSectionId = ''; userSelectedSection = true; userPickedSkill = false; loadScoped()"
            >
              切换至全部标段查看总控规划
            </button>
          </div>
          <p>点击下方任意规划策略即可基于项目真实清单与作业单元一键生成草案，或在右侧与 AI 规划师多轮对话调整。</p>
          <div class="strategy-cards">
            <button type="button" class="strategy-card" @click="quickStartWithSkill('flow_section')">
              <strong>流水施工法</strong>
              <small>按区段等步距穿插，压缩线性工程总工期</small>
            </button>
            <button type="button" class="strategy-card" @click="quickStartWithSkill('cpm_wbs')">
              <strong>关键路径法</strong>
              <small>建立标准 WBS 与 FS/SS 依赖，精准识别主控链</small>
            </button>
            <button type="button" class="strategy-card" @click="quickStartWithSkill('parallel_batch')">
              <strong>并行批排法</strong>
              <small>多班组产能轮转排期，适合分散多单元改造</small>
            </button>
          </div>
        </div>

        <!-- 专业横道图主体 -->
        <div v-else class="gantt-scroll">
          <div class="gantt-head">
            <div class="gantt-head-label">WBS 任务 / 依赖</div>
            <div class="gantt-head-days">工期</div>
            <div class="gantt-head-scale">
              <div
                v-for="(tk, idx) in ganttBounds.ticks"
                :key="idx"
                class="scale-tick"
                :style="{ left: `${tk.left}%` }"
              >
                {{ tk.label }}
              </div>
              <div v-if="ganttBounds.todayVisible" class="scale-today" :style="{ left: `${ganttBounds.todayLeft}%` }">
                今日
              </div>
            </div>
          </div>

          <div v-if="!filteredGanttRows.length" class="gantt-filter-empty">当前筛选条件下暂无匹配任务</div>

          <template v-for="grp in groupedGanttRows" :key="grp.group">
            <div class="gantt-group-row">
              <span>{{ grp.group }}</span>
              <span class="group-count">{{ grp.rows.length }} 项</span>
            </div>
            <div
              v-for="r in grp.rows"
              :key="r.key"
              class="gantt-row"
              :class="{ editable: Boolean(r.id && canWrite) }"
              @click="openEditItem(r)"
            >
              <div class="gantt-cell-name" :title="`${r.name}${r.preds ? ` | 前置: ${r.preds}` : ''}${r.remark ? ` | ${r.remark}` : ''}`">
                <div class="name-line">
                  <i
                    class="rd-dot"
                    :class="r.readiness?.status === 'blocked' ? 'is-err' : r.readiness?.status === 'warn' ? 'is-warn' : 'is-ok'"
                    :title="r.readiness?.missingItems?.join('；') || '就绪'"
                  />
                  <span class="task-name" :class="{ 'is-crit': r.isCritical }">{{ r.name }}</span>
                </div>
                <div class="meta-line">
                  <span v-if="r.isCritical" class="mini-tag is-err">关键</span>
                  <span v-if="r.preds" class="mini-text">前置 {{ r.preds }}</span>
                  <span v-else class="mini-text">时差 {{ r.floatDays }}d</span>
                  <span v-if="r.variance > 0" class="mini-tag is-err">滞后 {{ r.variance }}d</span>
                </div>
              </div>
              <div class="gantt-cell-days num">{{ r.days }}d</div>
              <div class="gantt-cell-track">
                <div
                  v-for="(tk, idx) in ganttBounds.ticks"
                  :key="idx"
                  class="grid-line"
                  :style="{ left: `${tk.left}%` }"
                />
                <div v-if="ganttBounds.todayVisible" class="today-line" :style="{ left: `${ganttBounds.todayLeft}%` }" />
                <div
                  class="gantt-bar"
                  :class="r.isCritical ? 'is-crit' : 'is-norm'"
                  :style="barStyle(r.start, r.end)"
                  :title="`${r.name}：${r.start} ~ ${r.end}（${r.days} 天，进度 ${r.pct}%）`"
                >
                  <div class="gantt-bar-fill" :style="{ width: `${Math.min(100, Math.max(0, r.pct))}%` }" />
                </div>
              </div>
            </div>
          </template>
        </div>
      </section>

      <!-- 右栏：克制 M3 AI 施工规划师 -->
      <aside class="copilot-panel">
        <div class="copilot-head">
          <div>
            <div class="copilot-title">
              <MdIcon name="sparkle" :size="16" />
              <span>AI 施工规划师</span>
            </div>
            <div class="copilot-sub">结合项目画像与 Skill 推导工序网络</div>
          </div>
          <span class="tag tag-info">Skill 驱动</span>
        </div>

        <div class="copilot-controls">
          <div class="ctrl-field">
            <div class="ctrl-label-row">
              <label>规划 Skill</label>
              <span v-if="selectedSkillObj" class="skill-chip" :class="selectedSkillObj.isCustomized ? 'is-custom' : ''">
                {{ selectedSkillObj.isBuiltin ? (selectedSkillObj.isCustomized ? '已定制' : '内置预设') : '自定义' }}
              </span>
            </div>
            <select v-model="selectedSkillId" class="select" @change="userPickedSkill = true">
              <option v-for="s in skills.filter((x) => x.enabled)" :key="s.id" :value="s.id">
                {{ s.name }}
              </option>
            </select>
          </div>

          <div class="ctrl-row-2">
            <div class="ctrl-field">
              <label>计划级别</label>
              <select v-model="selectedPlanLevel" class="select">
                <option value="master">项目总控计划</option>
                <option value="phase">标段分项计划</option>
                <option value="rolling">滚动执行计划</option>
              </select>
            </div>
            <div class="ctrl-field">
              <label>开工基准日</label>
              <input v-model="planStartDate" type="date" class="input" />
            </div>
          </div>

          <!-- 可折叠方法参数微调区 -->
          <div class="tune-box">
            <button type="button" class="tune-toggle" @click="showParamTuning = !showParamTuning">
              <span>方法参数微调 · {{ getMethodShort(activeMethodMeta?.key) }}</span>
              <span class="tune-arrow" :class="{ open: showParamTuning }">▾</span>
            </button>
            <div v-if="showParamTuning && activeMethodMeta" class="tune-grid">
              <div v-for="pm in activeMethodMeta.paramsMeta" :key="pm.key" class="tune-item">
                <label>{{ pm.label }}<span v-if="pm.unit" class="tune-unit">({{ pm.unit }})</span></label>
                <input
                  v-if="pm.type === 'number'"
                  v-model.number="(paramOverrides[activeMethodMeta.key] as any)[pm.key]"
                  type="number"
                  :min="pm.min"
                  :max="pm.max"
                  :step="pm.step"
                  class="input"
                />
                <input
                  v-else-if="pm.type === 'date'"
                  v-model="(paramOverrides[activeMethodMeta.key] as any)[pm.key]"
                  type="date"
                  class="input"
                />
                <select
                  v-else-if="pm.type === 'select'"
                  v-model="(paramOverrides[activeMethodMeta.key] as any)[pm.key]"
                  class="select"
                >
                  <option v-for="opt in pm.options || []" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
                </select>
                <label v-else class="tune-check">
                  <input v-model="(paramOverrides[activeMethodMeta.key] as any)[pm.key]" type="checkbox" />
                  <span>启用</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        <!-- 快捷操作胶囊 -->
        <div class="copilot-quick">
          <button type="button" class="quick-pill is-primary" :disabled="planningBusy" @click="runAgentPlan('按当前 Skill 生成施工规划草案')">
            生成规划草案
          </button>
          <button type="button" class="quick-pill" :disabled="planningBusy" @click="runAgentPlan('压缩 10 天工期')">
            压缩10天
          </button>
          <button type="button" class="quick-pill" :disabled="planningBusy" @click="runAgentPlan('添加一个前置节点：图纸会审')">
            加前置节点
          </button>
          <button type="button" class="quick-pill" :disabled="planningBusy" @click="runAgentPlan('改用流水施工法')">
            改流水
          </button>
        </div>

        <!-- 对话气泡区 -->
        <div ref="chatScrollEl" class="copilot-messages">
          <div v-if="!chatMessages.length" class="copilot-hint">
            <strong>使用提示</strong>
            <p>{{ profile?.recommendReason || '选择 Skill 开始规划。' }}生成后可继续输入如“压缩 15%”“添加一个前置节点：场地移交”进行多轮微调。</p>
          </div>
          <div
            v-for="(m, idx) in chatMessages"
            :key="idx"
            class="chat-bubble"
            :class="m.role"
          >
            <div v-if="m.role === 'assistant'" class="md-body" v-html="renderMarkdown(m.text)" />
            <div v-else>{{ m.text }}</div>
          </div>
        </div>

        <!-- 底部输入条（严禁发送按钮折行） -->
        <div class="copilot-composer">
          <input
            v-model="chatInput"
            class="input composer-input"
            placeholder="输入微调指令，如：压缩 10 天..."
            @keyup.enter="runAgentPlan()"
          />
          <button class="btn btn-primary composer-send" :disabled="planningBusy" @click="runAgentPlan()">
            {{ planningBusy ? '推演中' : '发送' }}
          </button>
        </div>
      </aside>
    </div>

    <!-- Tab 2: 批次与基线管理 -->
    <div v-else-if="activeTab === 'batches'" class="plan-sub-card">
      <div class="sub-head">
        <div>
          <strong>计划批次与基线版本</strong>
          <div class="sub-desc">{{ calibrationNote || '支持切换激活历史版本，或基于已完工单元反推实际施工效率系数。' }}</div>
        </div>
        <button v-if="canWrite" class="btn btn-sm" @click="calibrateEfficiency">反推历史效率系数</button>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>批次名称</th><th>标段</th><th>级别 / 方法</th><th>版本</th><th>状态</th><th>任务数</th><th>起止区间</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!batches.length"><td colspan="8" style="text-align: center; color: var(--muted); padding: 24px">暂无计划批次</td></tr>
            <tr v-for="b in batches" :key="b.id">
              <td><strong>{{ b.name }}</strong></td>
              <td>{{ b.sectionCode || '—' }}</td>
              <td style="font-size: 12px">{{ b.planLevel === 'master' ? '总控' : b.planLevel === 'rolling' ? '滚动' : '分项' }} · {{ getMethodShort(b.method) }}</td>
              <td><span class="tag tag-info">V{{ b.baselineVersion || 1 }}</span></td>
              <td><span class="tag" :class="b.status === 'active' ? 'tag-ok' : 'tag-warn'">{{ b.status === 'active' ? '激活中' : '已归档' }}</span></td>
              <td class="num">{{ b.unitCount }}</td>
              <td class="num" style="font-size: 12px">{{ b.startDate }} ~ {{ b.endDate }}</td>
              <td style="display: flex; gap: 6px">
                <button class="btn btn-sm" @click="openBatch(b)">查看横道图</button>
                <button v-if="canWrite && b.status !== 'active'" class="btn btn-sm btn-primary" @click="activateBatch(b)">激活</button>
                <button v-if="canWrite" class="btn btn-sm btn-danger" @click="deleteBatch(b)">删</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Tab 4: 就绪度与分类（轻胶囊二级切换） -->
    <div v-else-if="activeTab === 'insights'" class="plan-sub-card">
      <div class="chip-bar" style="margin-bottom: 0">
        <button class="chip-btn" :class="{ active: insightView === 'readiness' }" @click="insightView = 'readiness'">
          开工就绪核验
        </button>
        <button class="chip-btn" :class="{ active: insightView === 'classify' }" @click="insightView = 'classify'; loadClassify()">
          多维分类看板
        </button>
      </div>

      <template v-if="insightView === 'readiness' && readinessData">
        <div class="rd-stat-row">
          <div class="rd-stat"><strong>{{ readinessData.summary.ready }}</strong><span>已就绪单元</span></div>
          <div class="rd-stat"><strong>{{ readinessData.summary.warn }}</strong><span>存在预警</span></div>
          <div class="rd-stat"><strong :style="readinessData.summary.blocked ? 'color: var(--err)' : ''">{{ readinessData.summary.blocked }}</strong><span>开工阻滞</span></div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>编码</th><th>作业单元</th><th>标段</th><th>当前阶段</th><th>就绪状态</th><th>缺失 / 阻滞说明</th></tr></thead>
            <tbody>
              <tr v-if="!readinessData.units.length"><td colspan="6" style="text-align: center; color: var(--muted); padding: 24px">当前标段无作业单元</td></tr>
              <tr v-for="u in readinessData.units" :key="u.workUnitId">
                <td><strong>{{ u.workUnitCode }}</strong></td>
                <td>{{ u.workUnitName }}</td>
                <td>{{ u.sectionCode || '—' }}</td>
                <td>{{ u.currentStage }}</td>
                <td>
                  <span class="tag" :class="u.readiness.status === 'ready' ? 'tag-ok' : u.readiness.status === 'warn' ? 'tag-warn' : 'tag-err'">
                    {{ u.readiness.status === 'ready' ? '已就绪' : u.readiness.status === 'warn' ? '预警' : '阻滞' }}
                  </span>
                </td>
                <td style="font-size: 12px">{{ u.readiness.missingItems.join('；') || '全部检查项通过' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <template v-else-if="insightView === 'classify'">
        <div class="sub-head">
          <div class="toolbar-row">
            <span style="font-size: 13px; color: var(--text-2)">分类维度</span>
            <select v-model="classifyField" class="select" style="width: 180px" @change="loadClassify">
              <option v-for="f in classifyData?.availableFields || []" :key="f.key" :value="f.key">{{ f.label }}</option>
            </select>
          </div>
          <div class="toolbar-row">
            <button class="btn" @click="copyOutline">复制汇报大纲</button>
            <button class="btn btn-primary" @click="exportClassifyCsv">导出 CSV</button>
          </div>
        </div>
        <div v-if="classifyData" class="cls-grid">
          <div v-for="b in classifyData.buckets" :key="b.label" class="cls-card">
            <div class="cls-card-head">
              <strong>{{ b.label }}</strong>
              <span class="tag tag-info">{{ b.unitCount }} 项</span>
            </div>
            <div class="cls-card-sub num">完工 {{ b.completedCount }}/{{ b.unitCount }}（{{ b.completionRate }}%） · ¥{{ b.estimatedAmount.toLocaleString('zh-CN') }}</div>
            <div class="cls-bar"><div class="cls-bar-fill" :style="{ width: `${b.completionRate}%` }" /></div>
          </div>
        </div>
        <pre v-if="classifyData" class="cls-outline">{{ classifyData.outlineMarkdown }}</pre>
      </template>
    </div>

    <!-- 单任务编辑弹窗 -->
    <div v-if="showEditModal" class="overlay-mask center" @click.self="showEditModal = false">
      <div class="modal-box" style="width: min(460px, 95vw)">
        <div class="modal-head"><strong>编辑计划任务：{{ editTaskForm.name }}</strong><button class="btn btn-sm" @click="showEditModal = false">关闭</button></div>
        <div class="modal-body" style="display: grid; gap: 10px">
          <div><label class="field-label">计划工期（天）</label><input v-model.number="editTaskForm.plannedDays" type="number" min="1" class="input" /></div>
          <div><label class="field-label">责任人 / 班组</label><input v-model="editTaskForm.assignee" class="input" /></div>
          <div><label class="field-label">备注</label><input v-model="editTaskForm.remark" class="input" /></div>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="showEditModal = false">取消</button>
          <button class="btn btn-primary" @click="saveEditItem">保存并级联重算</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.plan-page {
  display: grid;
  gap: 16px;
}

/* 顶部标题区 */
.plan-hero {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
.plan-hero-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.plan-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: var(--text);
}
.plan-pill {
  font-size: 12px;
  padding: 2px 10px;
  border-radius: 999px;
  background: rgba(22, 93, 255, 0.1);
  color: var(--brand);
  font-weight: 500;
}
.plan-subtitle {
  margin-top: 4px;
  font-size: 13px;
  color: var(--muted);
}
.plan-hero-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.plan-sec-select {
  width: auto;
  min-width: 240px;
  background: var(--card);
}
.plan-cfg-btn {
  background: var(--card);
  white-space: nowrap;
}

/* 4 列 KPI 指标带 */
.plan-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.plan-kpi {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 14px 16px;
  position: relative;
  overflow: hidden;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}
.plan-kpi::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  background: var(--brand);
}
.plan-kpi.is-ok::before { background: var(--ok); }
.plan-kpi.is-warn::before { background: var(--warn); }
.plan-kpi.is-err::before { background: var(--err); }
.plan-kpi.is-purple::before { background: #722ed1; }
.plan-kpi-label {
  font-size: 12px;
  color: var(--muted);
}
.plan-kpi-val {
  margin-top: 4px;
  font-size: 24px;
  font-weight: 700;
  color: var(--text);
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.plan-kpi-val > span {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}
.ver-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(0, 180, 42, 0.12);
  color: var(--ok) !important;
}
.plan-kpi-sub {
  margin-top: 4px;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 分段胶囊 Tab */
.plan-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--card);
  border: 1px solid var(--line);
  width: fit-content;
}
.plan-tab {
  border: none;
  background: transparent;
  padding: 7px 14px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 500;
  color: var(--muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: all 0.15s ease;
}
.plan-tab:hover {
  color: var(--text);
  background: var(--fill-2);
}
.plan-tab.active {
  background: var(--brand);
  color: #fff;
}
.tab-count {
  font-size: 11px;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.08);
  color: inherit;
}
.plan-tab.active .tab-count {
  background: rgba(255, 255, 255, 0.22);
}
.tab-count.is-err {
  background: rgba(245, 63, 63, 0.14);
  color: var(--err);
}

/* 双栏工作室 */
.studio-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 390px;
  gap: 16px;
  align-items: start;
}

/* 左侧横道图面板 */
.gantt-panel {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
  min-width: 0;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
}
.gantt-toolbar {
  padding: 12px 16px;
  border-bottom: 1px solid var(--line);
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.gantt-toolbar-left,
.gantt-toolbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.gantt-title {
  font-size: 14px;
}
.seg-filter {
  display: inline-flex;
  background: var(--fill-2);
  padding: 2px;
  border-radius: 6px;
}
.seg-filter button {
  border: none;
  background: transparent;
  padding: 3px 10px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
}
.seg-filter button.active {
  background: var(--card);
  color: var(--text);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}
.gantt-legend {
  display: flex;
  gap: 10px;
  font-size: 11px;
  color: var(--muted);
}
.gantt-legend span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.lg-dot {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  display: inline-block;
}
.lg-dot.is-crit { background: #f53f3f; }
.lg-dot.is-norm { background: #165dff; }
.lg-dot.is-done { background: #00b42a; }

.preview-banner {
  margin: 12px 16px 0;
  padding: 10px 14px;
  border-radius: 8px;
  background: rgba(22, 93, 255, 0.07);
  border: 1px solid rgba(22, 93, 255, 0.3);
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
}
.gap-warn {
  color: var(--err);
  font-weight: 600;
}
.preview-banner-actions {
  display: flex;
  gap: 6px;
}

/* 精致空态 */
.gantt-empty {
  padding: 46px 28px;
  text-align: center;
}
.empty-icon {
  font-size: 40px;
  margin-bottom: 8px;
}
.gantt-empty h4 {
  margin: 0 0 6px;
  font-size: 16px;
}
.gantt-empty p {
  margin: 0 auto 22px;
  max-width: 480px;
  font-size: 13px;
  color: var(--muted);
}
.strategy-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  max-width: 680px;
  margin: 0 auto;
}
.strategy-card {
  border: 1px solid var(--line);
  background: var(--fill-2);
  border-radius: 10px;
  padding: 16px 12px;
  display: grid;
  gap: 6px;
  text-align: left;
  cursor: pointer;
  transition: all 0.16s ease;
}
.strategy-card:hover {
  border-color: var(--brand);
  background: rgba(22, 93, 255, 0.05);
  transform: translateY(-1px);
}
.sc-icon { font-size: 20px; }
.strategy-card strong { font-size: 14px; color: var(--text); }
.strategy-card small { font-size: 12px; color: var(--muted); line-height: 1.4; }

/* 横道图表格 */
.gantt-scroll {
  overflow-x: auto;
  max-height: 620px;
  overflow-y: auto;
}
.gantt-head {
  position: sticky;
  top: 0;
  z-index: 5;
  display: grid;
  grid-template-columns: 240px 54px minmax(340px, 1fr);
  background: var(--fill-2);
  border-bottom: 1px solid var(--line);
  font-size: 11px;
  color: var(--muted);
  font-weight: 600;
}
.gantt-head-label { padding: 8px 14px; border-right: 1px solid var(--line); }
.gantt-head-days { padding: 8px 6px; text-align: center; border-right: 1px solid var(--line); }
.gantt-head-scale { position: relative; height: 42px; }
.scale-tick {
  position: absolute;
  top: 21px;
  transform: translateX(-50%);
  white-space: nowrap;
}
.scale-tick:first-child { transform: translateX(4px); }
.scale-tick:nth-last-child(2) { transform: translateX(-100%); }
.scale-today {
  position: absolute;
  top: 2px;
  line-height: 15px;
  z-index: 2;
  transform: translateX(-50%);
  font-size: 10px;
  color: #fff;
  background: var(--err);
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
}
.gantt-group-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 14px;
  background: rgba(15, 23, 42, 0.03);
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}
.group-count {
  font-size: 11px;
  font-weight: 400;
  color: var(--muted);
}
.gantt-row {
  display: grid;
  grid-template-columns: 240px 54px minmax(340px, 1fr);
  border-bottom: 1px solid var(--line);
  min-height: 48px;
  align-items: stretch;
  transition: background 0.12s ease;
}
.gantt-row.editable { cursor: pointer; }
.gantt-row:hover { background: rgba(22, 93, 255, 0.03); }
.gantt-cell-name {
  padding: 7px 14px;
  border-right: 1px solid var(--line);
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
}
.name-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.rd-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.rd-dot.is-ok { background: var(--ok); }
.rd-dot.is-warn { background: var(--warn); }
.rd-dot.is-err { background: var(--err); }
.task-name {
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.task-name.is-crit { color: var(--err); font-weight: 600; }
.meta-line {
  display: flex;
  align-items: center;
  gap: 5px;
  padding-left: 13px;
  font-size: 10.5px;
  color: var(--muted);
}
.mini-tag {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 10px;
  line-height: 15px;
}
.mini-tag.is-err { background: rgba(245, 63, 63, 0.12); color: var(--err); }
.mini-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gantt-cell-days {
  display: grid;
  place-items: center;
  font-size: 12px;
  color: var(--muted);
  border-right: 1px solid var(--line);
}
.gantt-cell-track {
  position: relative;
  display: flex;
  align-items: center;
}
.grid-line {
  position: absolute;
  top: 0;
  bottom: 0;
  border-left: 1px dashed rgba(100, 116, 139, 0.18);
}
.today-line {
  position: absolute;
  top: 0;
  bottom: 0;
  border-left: 1.5px dashed rgba(245, 63, 63, 0.7);
  z-index: 2;
}
.gantt-bar {
  position: absolute;
  height: 18px;
  border-radius: 5px;
  overflow: hidden;
  z-index: 3;
}
.gantt-bar.is-crit {
  background: var(--err-weak);
  border: 1px solid rgba(197, 34, 31, 0.72);
}
.gantt-bar.is-norm {
  background: var(--brand-weak-2);
  border: 1px solid rgba(11, 87, 208, 0.58);
}
.gantt-bar-fill {
  height: 100%;
  background: var(--ok);
  opacity: 0.72;
}
.gantt-filter-empty {
  padding: 28px;
  text-align: center;
  color: var(--muted);
  font-size: 13px;
}

/* 右侧 AI 施工规划师面板 */
.copilot-panel {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.06);
  position: sticky;
  top: 72px;
}
.copilot-head {
  padding: 12px 16px;
  background: var(--fill-2);
  border-bottom: 1px solid var(--line);
  color: var(--text);
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.copilot-title {
  font-size: 14px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--brand);
}
.copilot-sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; }
.copilot-badge {
  font-size: 10.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.3);
  border: 1px solid rgba(147, 197, 253, 0.4);
  white-space: nowrap;
}
.copilot-controls {
  padding: 12px 14px;
  display: grid;
  gap: 10px;
  border-bottom: 1px solid var(--line);
}
.ctrl-field {
  display: grid;
  gap: 4px;
}
.ctrl-field label {
  font-size: 11.5px;
  color: var(--muted);
  font-weight: 500;
}
.ctrl-label-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.skill-chip {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(22, 93, 255, 0.1);
  color: var(--brand);
}
.skill-chip.is-custom {
  background: rgba(255, 125, 0, 0.14);
  color: var(--warn);
}
.ctrl-row-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.tune-box {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--fill-2);
  overflow: hidden;
}
.tune-toggle {
  width: 100%;
  border: none;
  background: transparent;
  padding: 8px 10px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  font-weight: 500;
  color: var(--text);
  cursor: pointer;
}
.tune-arrow { transition: transform 0.15s ease; }
.tune-arrow.open { transform: rotate(180deg); }
.tune-grid {
  padding: 8px 10px 10px;
  border-top: 1px solid var(--line);
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.tune-item {
  display: grid;
  gap: 3px;
}
.tune-item label {
  font-size: 11px;
  color: var(--muted);
}
.tune-unit { opacity: 0.8; }
.tune-item .input,
.tune-item .select {
  height: 30px;
  padding: 2px 8px;
  font-size: 12px;
  width: 100%;
}
.tune-check {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  font-size: 12px;
  color: var(--text) !important;
}

.copilot-quick {
  padding: 10px 14px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  border-bottom: 1px solid var(--line);
}
.quick-pill {
  border: 1px solid var(--line);
  background: var(--card);
  color: var(--text);
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.14s ease;
}
.quick-pill:hover { border-color: var(--brand); color: var(--brand); }
.quick-pill.is-primary {
  background: var(--brand);
  border-color: var(--brand);
  color: #fff;
  font-weight: 500;
}

.copilot-messages {
  padding: 12px 14px;
  min-height: 150px;
  max-height: 260px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--fill-2);
}
.copilot-hint {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--card);
  border: 1px dashed var(--line);
  font-size: 12px;
  color: var(--muted);
}
.copilot-hint p { margin: 4px 0 0; line-height: 1.5; }
.chat-bubble {
  padding: 8px 11px;
  border-radius: 10px;
  font-size: 12.5px;
  line-height: 1.5;
  max-width: 92%;
}
.chat-bubble.user {
  align-self: flex-end;
  background: rgba(22, 93, 255, 0.12);
  color: var(--text);
  border-bottom-right-radius: 2px;
}
.chat-bubble.assistant {
  align-self: flex-start;
  background: var(--card);
  border: 1px solid var(--line);
  border-bottom-left-radius: 2px;
}

.copilot-composer {
  padding: 10px 12px;
  border-top: 1px solid var(--line);
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--card);
}
.composer-input {
  flex: 1;
  min-width: 0;
  height: 36px;
}
.composer-send {
  flex-shrink: 0;
  white-space: nowrap;
  height: 36px;
  padding: 0 18px;
}

/* 其他 Tab 卡片 */
.plan-sub-card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 16px;
  display: grid;
  gap: 14px;
}
.sub-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.sub-desc {
  font-size: 12px;
  color: var(--muted);
  margin-top: 2px;
}
.rd-stat-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.rd-stat {
  border-radius: 10px;
  padding: 14px 16px;
  display: flex;
  align-items: baseline;
  gap: 10px;
  border: 1px solid var(--line);
  background: var(--fill-2);
}
.rd-stat strong { font-size: 26px; }
.rd-stat span { font-size: 13px; color: var(--muted); }
.rd-stat.is-ok { background: rgba(0, 180, 42, 0.06); }
.rd-stat.is-warn { background: rgba(255, 125, 0, 0.07); }
.rd-stat.is-err { background: rgba(245, 63, 63, 0.06); }

.cls-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.cls-card {
  background: var(--fill-2);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 14px;
  display: grid;
  gap: 8px;
}
.cls-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.cls-card-sub {
  font-size: 12px;
  color: var(--muted);
}
.cls-bar {
  height: 8px;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
}
.cls-bar-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--brand) 0%, #3b82f6 100%);
}
.cls-outline {
  margin: 0;
  padding: 14px;
  background: var(--fill-2);
  border: 1px solid var(--line);
  border-radius: 8px;
  font-size: 12px;
  white-space: pre-wrap;
}

@media (max-width: 1180px) {
  .studio-grid { grid-template-columns: 1fr; }
  .copilot-panel { position: static; }
  .plan-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 680px) {
  .strategy-cards,
  .cls-grid,
  .rd-stat-row { grid-template-columns: 1fr; }
}
</style>
