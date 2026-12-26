<script setup lang="ts">
/**
 * @view DailyScheduleView
 * @description 项目日报简讯、标段每日速报、通用单元问题卡点追踪与内置定时任务调度中心（4 页签一体化）。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import type {
  DailyBriefPreview,
  DailyReportRecord,
  ScheduledTaskLogRecord,
  ScheduledTaskRecord,
  UnitIssueRecord,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';

const props = defineProps<{ embeddedMode?: 'daily' | 'tasks' }>();
const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

const activeTab = ref<'brief' | 'reports' | 'issues' | 'tasks'>(props.embeddedMode === 'tasks' ? 'tasks' : 'brief');
watch(
  () => props.embeddedMode,
  (m) => {
    if (m === 'tasks') activeTab.value = 'tasks';
    else if (m === 'daily' && activeTab.value === 'tasks') activeTab.value = 'brief';
  },
);
const selectedDate = ref(new Date().toISOString().slice(0, 10));

const sections = ref<Array<{ id: string; code: string; name: string }>>([]);
const brief = ref<DailyBriefPreview | null>(null);
const reports = ref<DailyReportRecord[]>([]);
const issues = ref<UnitIssueRecord[]>([]);
const tasks = ref<ScheduledTaskRecord[]>([]);
const logs = ref<ScheduledTaskLogRecord[]>([]);

const reportForm = reactive({
  sectionId: '',
  reportDate: new Date().toISOString().slice(0, 10),
  progressSummary: '',
  nextPlan: '',
  issueNote: '',
  weatherNote: '',
});

const issueFilterStatus = ref('');
const issueForm = reactive({
  sectionId: '',
  workUnitCode: '',
  category: '现场协调',
  severity: '中',
  title: '',
  description: '',
  ownerParty: '',
});

const taskForm = reactive({
  name: '',
  taskType: 'daily_brief',
  scheduleKind: 'daily',
  runTime: '08:30',
  recipientMode: 'self',
  prompt: '',
});
const lastRunPreview = ref('');

async function loadAll() {
  const [secRes, briefRes, repRes, issRes, taskRes, logRes] = await Promise.all([
    apiRequest<Array<{ id: string; code: string; name: string }>>(`/api/v1/projects/${projectId.value}/sections`),
    apiRequest<DailyBriefPreview>(`/api/v1/projects/${projectId.value}/daily-brief/preview?date=${selectedDate.value}`),
    apiRequest<DailyReportRecord[]>(`/api/v1/projects/${projectId.value}/daily-reports`),
    apiRequest<UnitIssueRecord[]>(
      `/api/v1/projects/${projectId.value}/unit-issues${issueFilterStatus.value ? `?status=${encodeURIComponent(issueFilterStatus.value)}` : ''}`,
    ),
    apiRequest<ScheduledTaskRecord[]>(`/api/v1/projects/${projectId.value}/scheduled-tasks`),
    apiRequest<ScheduledTaskLogRecord[]>(`/api/v1/projects/${projectId.value}/scheduled-tasks/logs`),
  ]);
  sections.value = secRes;
  brief.value = briefRes;
  reports.value = repRes;
  issues.value = issRes;
  tasks.value = taskRes;
  logs.value = logRes;
  if (!reportForm.sectionId && secRes.length > 0 && !store.currentAccess?.sectionScopes.includes('ALL')) {
    reportForm.sectionId = secRes[0].id;
  }
}

onMounted(loadAll);
watch([projectId, selectedDate, issueFilterStatus], loadAll);

async function copyBriefText() {
  if (!brief.value) return;
  await navigator.clipboard.writeText(brief.value.markdownText);
  store.toast('已复制五段式项目日报简讯', 'ok');
}

async function pushBrief() {
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/daily-brief/push`, {
      method: 'POST',
      body: { date: selectedDate.value },
    });
    store.toast('项目日报简讯已触发推送', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function submitDailyReport() {
  if (!reportForm.progressSummary.trim()) return store.toast('请填写当日进展描述', 'warn');
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/daily-reports`, { method: 'POST', body: reportForm });
    reportForm.progressSummary = '';
    reportForm.nextPlan = '';
    reportForm.issueNote = '';
    await loadAll();
    store.toast('标段每日速报已保存', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function createIssue() {
  if (!issueForm.title.trim()) return store.toast('请输入卡点标题', 'warn');
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/unit-issues`, { method: 'POST', body: issueForm });
    Object.assign(issueForm, { workUnitCode: '', title: '', description: '', ownerParty: '' });
    await loadAll();
    store.toast('卡点已登记', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function closeIssue(iss: UnitIssueRecord) {
  const resolution = prompt(`请输入「${iss.title}」的处置闭环说明`, '已完成协调处置');
  if (resolution === null) return;
  await apiRequest(`/api/v1/projects/${projectId.value}/unit-issues/${iss.id}`, {
    method: 'PATCH',
    body: { status: '已闭环', resolution },
  });
  await loadAll();
  store.toast('卡点已闭环', 'ok');
}

async function createTask() {
  if (!taskForm.name.trim()) return store.toast('请输入定时任务名称', 'warn');
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/scheduled-tasks`, { method: 'POST', body: taskForm });
    Object.assign(taskForm, { name: '', prompt: '' });
    await loadAll();
    store.toast('定时任务已创建', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function toggleTask(t: ScheduledTaskRecord) {
  await apiRequest(`/api/v1/projects/${projectId.value}/scheduled-tasks/${t.id}`, {
    method: 'PATCH',
    body: { enabled: !t.enabled },
  });
  await loadAll();
}

async function runTaskNow(t: ScheduledTaskRecord) {
  try {
    const log = await apiRequest<ScheduledTaskLogRecord>(
      `/api/v1/projects/${projectId.value}/scheduled-tasks/${t.id}/run`,
      { method: 'POST' },
    );
    lastRunPreview.value = log.outputPreview || log.summary;
    await loadAll();
    store.toast(`试跑完成：${log.summary}`, log.ok ? 'ok' : 'err');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function deleteTask(id: string) {
  await apiRequest(`/api/v1/projects/${projectId.value}/scheduled-tasks/${id}`, { method: 'DELETE' });
  await loadAll();
}
</script>

<template>
  <div :class="props.embeddedMode ? '' : 'card'" style="display: grid; gap: 14px">
    <div v-if="props.embeddedMode !== 'tasks'" style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px">
      <div class="chip-bar" style="margin-bottom: 0">
        <button class="chip-btn" :class="{ active: activeTab === 'brief' }" @click="activeTab = 'brief'">日报简讯</button>
        <button class="chip-btn" :class="{ active: activeTab === 'reports' }" @click="activeTab = 'reports'">标段速报 ({{ reports.length }})</button>
        <button class="chip-btn" :class="{ active: activeTab === 'issues' }" @click="activeTab = 'issues'">卡点追踪 ({{ issues.length }})</button>
        <button v-if="!props.embeddedMode" class="chip-btn" :class="{ active: activeTab === 'tasks' }" @click="activeTab = 'tasks'">定时巡检 ({{ tasks.length }})</button>
      </div>
      <input v-model="selectedDate" type="date" class="input" style="width: 160px" />
    </div>
    <div v-else class="card-header" style="margin-bottom: 0">
      <div>
        <h3 class="card-title">定时巡检与推送任务</h3>
        <div style="font-size: 12px; color: var(--muted); margin-top: 2px">管理到期提醒、日报简讯、催报及外部同步周期任务与执行日志</div>
      </div>
    </div>

    <!-- Tab 1: 五段式日报简讯 -->
    <div v-if="activeTab === 'brief' && brief" style="display: grid; gap: 12px">
      <div class="grid-12" style="gap: 10px">
        <div class="card col-3" style="background: var(--fill-2)">
          <div style="font-size: 12px; color: var(--muted)">累计完工率</div>
          <div class="kpi-value" style="font-size: 22px; font-weight: 700">{{ brief.stats.completionRate }}%</div>
          <div style="font-size: 11px; color: var(--muted)">{{ brief.stats.completedUnits }} / {{ brief.stats.totalUnits }}</div>
        </div>
        <div class="card col-3" style="background: var(--fill-2)">
          <div style="font-size: 12px; color: var(--muted)">标段速报上报</div>
          <div class="kpi-value" style="font-size: 22px; font-weight: 700">{{ brief.stats.submittedSections }} / {{ brief.stats.totalSections }}</div>
          <div style="font-size: 11px; color: var(--warn)">未报 {{ brief.missingSections.length }} 个</div>
        </div>
        <div class="card col-3" style="background: var(--fill-2)">
          <div style="font-size: 12px; color: var(--muted)">未闭环卡点</div>
          <div class="kpi-value" style="font-size: 22px; font-weight: 700; color: var(--err)">{{ brief.stats.openIssues }}</div>
          <div style="font-size: 11px; color: var(--muted)">当日新增 {{ brief.stats.todayNewIssues }} 项</div>
        </div>
        <div class="card col-3" style="background: var(--fill-2)">
          <div style="font-size: 12px; color: var(--muted)">临期/逾期预警</div>
          <div class="kpi-value" style="font-size: 22px; font-weight: 700; color: var(--warn)">{{ brief.alerts.length }}</div>
          <div style="font-size: 11px; color: var(--muted)">含合同/保函/许可/里程碑</div>
        </div>
      </div>

      <div style="display: flex; gap: 8px">
        <button class="btn btn-sm" @click="copyBriefText">📋 复制日报文本</button>
        <button v-if="store.canWrite('dashboard')" class="btn btn-sm btn-primary" @click="pushBrief">🔔 一键推送日报简讯</button>
      </div>
      <pre style="white-space: pre-wrap; background: var(--fill-2); padding: 14px; border-radius: 8px; font-size: 13px; margin: 0">{{ brief.markdownText }}</pre>
    </div>

    <!-- Tab 2: 标段每日速报 -->
    <div v-else-if="activeTab === 'reports'" style="display: grid; gap: 14px">
      <div v-if="brief?.missingSections.length" style="font-size: 12px; color: var(--warn)">
        当日（{{ selectedDate }}）未上报标段：{{ brief.missingSections.map((m) => `${m.code} ${m.name}`).join('、') }}
      </div>
      <div v-if="store.canWrite('progress')" class="card" style="background: var(--fill-2); display: grid; gap: 8px">
        <strong style="font-size: 13px">填报每日速报</strong>
        <div class="grid-12" style="gap: 8px">
          <div class="col-4">
            <select v-model="reportForm.sectionId" class="select">
              <option value="">项目总控（全标段）</option>
              <option v-for="s in sections" :key="s.id" :value="s.id">{{ s.code }} {{ s.name }}</option>
            </select>
          </div>
          <div class="col-4"><input v-model="reportForm.reportDate" type="date" class="input" /></div>
          <div class="col-4"><input v-model="reportForm.weatherNote" class="input" placeholder="天气备注（可选）" /></div>
          <div class="col-12"><textarea v-model="reportForm.progressSummary" class="textarea" rows="2" placeholder="今日进展汇总 *" /></div>
          <div class="col-6"><input v-model="reportForm.nextPlan" class="input" placeholder="明日/后续计划" /></div>
          <div class="col-6"><input v-model="reportForm.issueNote" class="input" placeholder="异常或协调事项" /></div>
        </div>
        <div style="display: flex; justify-content: flex-end">
          <button class="btn btn-primary btn-sm" @click="submitDailyReport">提交速报</button>
        </div>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>日期</th><th>标段</th><th>今日进展</th><th>后续计划</th><th>填报人</th></tr></thead>
          <tbody>
            <tr v-if="reports.length === 0"><td colspan="5" style="text-align: center; color: var(--muted); padding: 18px">暂无速报记录</td></tr>
            <tr v-for="r in reports" :key="r.id">
              <td class="num">{{ r.reportDate }}</td>
              <td>{{ r.sectionCode || '总控' }}</td>
              <td>{{ r.progressSummary }}</td>
              <td>{{ r.nextPlan || '—' }}</td>
              <td>{{ r.createdByName || r.createdBy }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Tab 3: 单元卡点追踪 -->
    <div v-else-if="activeTab === 'issues'" style="display: grid; gap: 14px">
      <div v-if="store.canWrite('progress')" class="card" style="background: var(--fill-2); display: grid; gap: 8px">
        <strong style="font-size: 13px">登记新卡点问题</strong>
        <div class="grid-12" style="gap: 8px">
          <div class="col-3"><input v-model="issueForm.workUnitCode" class="input" placeholder="关联单元编码" /></div>
          <div class="col-3">
            <select v-model="issueForm.sectionId" class="select">
              <option value="">自动派生/选标段</option>
              <option v-for="s in sections" :key="s.id" :value="s.id">{{ s.code }} {{ s.name }}</option>
            </select>
          </div>
          <div class="col-3">
            <select v-model="issueForm.severity" class="select">
              <option value="低">低</option><option value="中">中</option><option value="高">高</option><option value="紧急">紧急</option>
            </select>
          </div>
          <div class="col-3"><input v-model="issueForm.ownerParty" class="input" placeholder="责任协调方" /></div>
          <div class="col-6"><input v-model="issueForm.title" class="input" placeholder="卡点标题 *" /></div>
          <div class="col-4"><input v-model="issueForm.description" class="input" placeholder="详细说明" /></div>
          <div class="col-2"><button class="btn btn-primary" style="width: 100%" @click="createIssue">登记</button></div>
        </div>
      </div>

      <div style="display: flex; gap: 8px">
        <select v-model="issueFilterStatus" class="select" style="max-width: 150px">
          <option value="">全部状态</option><option value="待处理">待处理</option><option value="跟进中">跟进中</option><option value="已闭环">已闭环</option>
        </select>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>级别</th><th>单元</th><th>标题</th><th>责任方</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="issues.length === 0"><td colspan="6" style="text-align: center; color: var(--muted); padding: 18px">暂无卡点记录</td></tr>
            <tr v-for="iss in issues" :key="iss.id">
              <td><span class="tag" :class="iss.severity === '紧急' || iss.severity === '高' ? 'tag-err' : 'tag-warn'">{{ iss.severity }}</span></td>
              <td>{{ iss.workUnitCode || iss.sectionCode || '—' }}</td>
              <td><strong>{{ iss.title }}</strong><div v-if="iss.resolution" style="font-size: 11px; color: var(--ok)">闭环：{{ iss.resolution }}</div></td>
              <td>{{ iss.ownerParty || '—' }}</td>
              <td><span class="tag" :class="iss.status === '已闭环' ? 'tag-ok' : 'tag-info'">{{ iss.status }}</span></td>
              <td>
                <button v-if="iss.status !== '已闭环' && store.canWrite('progress')" class="btn btn-sm btn-primary" @click="closeIssue(iss)">闭环</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Tab 4: 定时任务与日志 -->
    <div v-else style="display: grid; gap: 14px">
      <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
        <strong style="font-size: 13px">新建定时任务</strong>
        <div class="grid-12" style="gap: 8px">
          <div class="col-3"><input v-model="taskForm.name" class="input" placeholder="任务名称 *" /></div>
          <div class="col-3">
            <select v-model="taskForm.taskType" class="select">
              <option value="daily_brief">日报简讯汇总</option>
              <option value="due_reminder">到期与逾期提醒</option>
              <option value="daily_chase">未报标段催报</option>
              <option value="agent_prompt">只读 AI 巡检指令</option>
            </select>
          </div>
          <div class="col-2">
            <select v-model="taskForm.scheduleKind" class="select">
              <option value="daily">每日</option><option value="workdays">工作日</option><option value="weekly">每周</option><option value="monthly">每月</option><option value="once">单次</option>
            </select>
          </div>
          <div class="col-2"><input v-model="taskForm.runTime" type="time" class="input" /></div>
          <div class="col-2">
            <select v-model="taskForm.recipientMode" class="select">
              <option value="self">仅个人记录</option>
              <option value="all_channels">广播外部渠道</option>
            </select>
          </div>
          <div v-if="taskForm.taskType === 'agent_prompt'" class="col-10">
            <input v-model="taskForm.prompt" class="input" placeholder="输入只读巡检指令（经安全护栏校验）" />
          </div>
          <div :class="taskForm.taskType === 'agent_prompt' ? 'col-2' : 'col-12'" style="display: flex; justify-content: flex-end">
            <button class="btn btn-primary btn-sm" @click="createTask">+ 创建任务</button>
          </div>
        </div>
      </div>

      <div v-if="lastRunPreview" class="card" style="background: var(--brand-weak-2)">
        <div style="display: flex; justify-content: space-between; margin-bottom: 4px">
          <strong style="font-size: 12px">最近一次试跑输出预览</strong>
          <button class="btn btn-sm" @click="lastRunPreview = ''">收起</button>
        </div>
        <pre style="white-space: pre-wrap; margin: 0; font-size: 12px">{{ lastRunPreview }}</pre>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>任务名</th><th>类型</th><th>周期/时间</th><th>范围</th><th>状态</th><th>最近结果</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="tasks.length === 0"><td colspan="7" style="text-align: center; color: var(--muted); padding: 18px">暂无定时任务</td></tr>
            <tr v-for="t in tasks" :key="t.id">
              <td><strong>{{ t.name }}</strong></td>
              <td>{{ t.taskType }}</td>
              <td class="num">{{ t.scheduleKind }} {{ t.runTime }}</td>
              <td>{{ t.recipientMode === 'self' ? '个人' : '广播' }}</td>
              <td><span class="tag" :class="t.enabled ? 'tag-ok' : ''">{{ t.enabled ? '启用' : '停用' }}</span></td>
              <td style="font-size: 12px">{{ t.lastSummary || '尚未运行' }}</td>
              <td style="display: flex; gap: 6px">
                <button class="btn btn-sm btn-primary" @click="runTaskNow(t)">试跑</button>
                <button class="btn btn-sm" @click="toggleTask(t)">{{ t.enabled ? '停用' : '启用' }}</button>
                <button class="btn btn-sm btn-danger" @click="deleteTask(t.id)">删</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div>
        <strong style="font-size: 13px">执行日志（最近 {{ logs.length }} 条）</strong>
        <div class="table-wrap" style="margin-top: 6px; max-height: 220px">
          <table class="data-table">
            <thead><tr><th>时间</th><th>任务</th><th>触发</th><th>结果</th><th>摘要</th><th>耗时</th></tr></thead>
            <tbody>
              <tr v-for="lg in logs" :key="lg.id">
                <td class="num">{{ lg.createdAt }}</td>
                <td>{{ lg.taskName }}</td>
                <td>{{ lg.triggerSource }}</td>
                <td><span class="tag" :class="lg.ok ? 'tag-ok' : 'tag-err'">{{ lg.ok ? '成功' : '失败' }}</span></td>
                <td>{{ lg.summary }}</td>
                <td class="num">{{ lg.durationMs }}ms</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>
