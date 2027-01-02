<script setup lang="ts">
/**
 * @view ProjectAdminView
 * @description 项目级治理面板：项目动态字段与结算设置、成员与标段 Range 授权、角色模块 RBAC 矩阵、条款库及 100 分制健康体检。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import {
  AGENT_READ_TOOLS,
  AGENT_WRITABLE_KINDS,
  ALL_MODULE_KEYS,
  PROJECT_ROLE_LABELS,
  WATERMARK_ICON_OPTIONS,
  WATERMARK_STYLE_PRESETS,
  createDefaultPhotoWatermarkConfig,
  createDefaultPlanningConfig,
  createDefaultProjectAgentConfig,
  createDefaultProjectSettings,
  createDefaultWeatherConfig,
  type ApiKeyRecord,
  type ApiStatsSummary,
  type ExternalSyncConnectorRecord,
  type ExternalSyncLogRecord,
  type ModuleKey,
  type ProjectCustomRole,
  type ProjectRoleCode,
  type ProjectSettings,
  type UserFeedbackRecord,
  type UserPermissionOverrides,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import { clonePlain } from '../utils/clone';
import FieldConfigEditor from '../components/FieldConfigEditor.vue';
import PlanningConfigPanel from '../components/PlanningConfigPanel.vue';
import MdIcon from '../components/MdIcon.vue';
import { compressLogoToDataUrl, generateWatermarkPreviewDataUrl } from '../utils/photo-watermark';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

type AdminTab = 'settings' | 'agent' | 'planning' | 'watermark' | 'sync' | 'members' | 'rbac' | 'api' | 'feedback' | 'clauses' | 'health';
const VALID_TABS: AdminTab[] = ['settings', 'agent', 'planning', 'watermark', 'sync', 'members', 'rbac', 'api', 'feedback', 'clauses', 'health'];
const initTab = String(route.query.tab || 'settings') as AdminTab;
const activeTab = ref<AdminTab>(VALID_TABS.includes(initTab) ? initTab : 'settings');
watch(
  () => route.query.tab,
  (t) => {
    const k = String(t || '') as AdminTab;
    if (VALID_TABS.includes(k)) activeTab.value = k;
  },
);

const ADMIN_NAV_GROUPS = computed<Array<{ title: string; items: Array<{ key: AdminTab; label: string; icon: string }> }>>(() => [
  {
    title: '基础模型',
    items: [
      { key: 'settings', label: '字段与规则', icon: 'tune' },
      { key: 'clauses', label: '合同条款库', icon: 'description' },
      { key: 'watermark', label: '照片水印', icon: 'photo' },
    ],
  },
  {
    title: '智能与规划',
    items: [
      { key: 'agent', label: 'AI 助手', icon: 'sparkle' },
      { key: 'planning', label: '规划方法与 Skill', icon: 'schedule' },
    ],
  },
  {
    title: '成员与安全',
    items: [
      { key: 'members', label: '成员与标段', icon: 'users' },
      { key: 'rbac', label: '角色与权限', icon: 'shield' },
      { key: 'api', label: '开放 API 与监控', icon: 'key' },
    ],
  },
  {
    title: '集成与运维',
    items: [
      { key: 'sync', label: '外部同步与天气', icon: 'sync' },
      { key: 'feedback', label: `反馈工单 (${feedbackList.value.length})`, icon: 'feedback' },
      { key: 'health', label: '数据健康体检', icon: 'health' },
    ],
  },
]);
const settingsDraft = ref<ProjectSettings | null>(null);
const wmPreviewUrl = ref('');
const wmFieldLabels: Array<{ key: keyof NonNullable<ProjectSettings['watermark']>['fields']; label: string }> = [
  { key: 'projectName', label: '项目名称' },
  { key: 'projectCode', label: '项目编号' },
  { key: 'datetime', label: '日期时间' },
  { key: 'unit', label: '作业单元' },
  { key: 'section', label: '所属标段' },
  { key: 'stage', label: '当前阶段' },
  { key: 'person', label: '拍摄人员' },
  { key: 'gps', label: '定位坐标' },
  { key: 'remark', label: '现场备注' },
];
const members = ref<Array<{ id: string; userId: string; username: string; displayName: string; unitName?: string; roleCode: ProjectRoleCode; sectionScopes: string[] }>>([]);
const allUsers = ref<Array<{ id: string; username: string; displayName: string }>>([]);
const sections = ref<Array<{ id: string; code: string; name: string }>>([]);
const roles = ref<ProjectCustomRole[]>([]);
const rbacMatrix = ref<Record<string, Record<ModuleKey, { read: boolean; write: boolean }>> | null>(null);
const clauses = ref<Array<{ id: string; clause_no: string; title: string; content: string; penalty_standard: string }>>([]);
const healthReport = ref<{ score: number; summary: Record<string, number>; issues: Array<{ severity: string; category: string; target: string; message: string }> } | null>(null);
const apiKeys = ref<ApiKeyRecord[]>([]);
const apiStats = ref<ApiStatsSummary | null>(null);
const feedbackList = ref<UserFeedbackRecord[]>([]);
const syncConnectors = ref<ExternalSyncConnectorRecord[]>([]);
const syncLogs = ref<ExternalSyncLogRecord[]>([]);
const weatherTestMsg = ref('');
const newlyCreatedKey = ref('');
const newlyCreatedKeyRecord = ref<ApiKeyRecord | null>(null);

const newSync = reactive({
  name: '',
  connectorType: 'http_json' as 'wps_airscript' | 'http_json',
  webhookUrl: '',
  token: '',
  sheetName: '',
  syncTarget: 'unit_progress' as 'unit_progress' | 'daily_report' | 'unit_issue',
  sectionId: '',
  headerMapText: '{"unitCode":"unitCode","stage":"stage","progressNote":"progressNote"}',
});

const newRole = reactive({ roleCode: '', roleName: '', description: '' });
const newApiKey = reactive({ name: '', permissionMode: 'read' as 'read' | 'write', rateLimitPerMin: 60, expiresAt: '', scopeMode: 'ALL' as 'ALL' | 'CUSTOM', sectionIds: [] as string[] });

const overrideModalUser = ref<{ userId: string; displayName: string } | null>(null);
const overrideDraft = ref<UserPermissionOverrides>({});

const newMember = reactive<{ userId: string; roleCode: ProjectRoleCode; unitName: string; scopeMode: 'ALL' | 'CUSTOM'; sectionIds: string[] }>({
  userId: '',
  roleCode: 'contractor_pm',
  unitName: '',
  scopeMode: 'ALL',
  sectionIds: [],
});
const newClause = reactive({ clauseNo: '', title: '', content: '', penaltyStandard: '' });

const loading = ref(false);
const loadErrors = ref<string[]>([]);

function normalizeDraft(raw?: Partial<ProjectSettings> | null): ProjectSettings {
  const def = createDefaultProjectSettings();
  const src = clonePlain(raw || {});
  const defAgent = createDefaultProjectAgentConfig();
  const defWm = createDefaultPhotoWatermarkConfig();
  const defWeather = createDefaultWeatherConfig();
  const defPlan = createDefaultPlanningConfig();
  return {
    ...def,
    ...src,
    boqCoreLabels: { ...def.boqCoreLabels, ...(src.boqCoreLabels || {}) },
    stageConfig: {
      stages: Array.isArray(src.stageConfig?.stages) && src.stageConfig.stages.length > 0 ? src.stageConfig.stages : def.stageConfig.stages,
      completedStages: Array.isArray(src.stageConfig?.completedStages) && src.stageConfig.completedStages.length > 0 ? src.stageConfig.completedStages : def.stageConfig.completedStages,
    },
    settlementRates: { ...def.settlementRates, ...(src.settlementRates || {}) },
    unitFields: Array.isArray(src.unitFields) ? src.unitFields : def.unitFields,
    boqFields: Array.isArray(src.boqFields) ? src.boqFields : def.boqFields,
    milestonePercents: Array.isArray(src.milestonePercents) && src.milestonePercents.length > 0 ? src.milestonePercents : def.milestonePercents,
    enabledModules: Array.isArray(src.enabledModules) && src.enabledModules.length > 0 ? src.enabledModules : def.enabledModules,
    agent: {
      ...defAgent,
      ...(src.agent || {}),
      readTools: Array.isArray(src.agent?.readTools) ? src.agent.readTools : defAgent.readTools,
      writableKinds: Array.isArray(src.agent?.writableKinds) ? src.agent.writableKinds : defAgent.writableKinds,
      quickPrompts: Array.isArray(src.agent?.quickPrompts) ? src.agent.quickPrompts : defAgent.quickPrompts,
    },
    watermark: {
      ...defWm,
      ...(src.watermark || {}),
      fields: { ...defWm.fields, ...(src.watermark?.fields || {}) },
      extraFieldKeys: Array.isArray(src.watermark?.extraFieldKeys) ? src.watermark.extraFieldKeys : defWm.extraFieldKeys,
      customFields: Array.isArray(src.watermark?.customFields) ? src.watermark.customFields : defWm.customFields,
    },
    weather: { ...defWeather, ...(src.weather || {}) },
    planning: {
      ...defPlan,
      ...(src.planning || {}),
      methodParams: {
        cpm_wbs: { ...defPlan.methodParams!.cpm_wbs, ...(src.planning?.methodParams?.cpm_wbs || {}) },
        flow_section: { ...defPlan.methodParams!.flow_section, ...(src.planning?.methodParams?.flow_section || {}) },
        parallel_batch: { ...defPlan.methodParams!.parallel_batch, ...(src.planning?.methodParams?.parallel_batch || {}) },
        milestone_pull: { ...defPlan.methodParams!.milestone_pull, ...(src.planning?.methodParams?.milestone_pull || {}) },
      },
      readinessRules: {
        ...defPlan.readinessRules!,
        ...(src.planning?.readinessRules || {}),
        customChecks: Array.isArray(src.planning?.readinessRules?.customChecks)
          ? src.planning.readinessRules.customChecks
          : defPlan.readinessRules!.customChecks,
      },
      difficultyFactors: Array.isArray(src.planning?.difficultyFactors) && src.planning.difficultyFactors.length > 0
        ? src.planning.difficultyFactors
        : defPlan.difficultyFactors,
      defaultProcess: { ...defPlan.defaultProcess, ...(src.planning?.defaultProcess || {}) },
    },
  };
}

async function loadAll() {
  loading.value = true;
  loadErrors.value = [];
  settingsDraft.value = normalizeDraft(store.currentProject?.settings);
  if (!store.currentProject || store.currentProject.id !== projectId.value) {
    try {
      await store.selectProject(projectId.value);
      settingsDraft.value = normalizeDraft(store.currentProject?.settings);
    } catch (err) {
      loadErrors.value.push(`项目信息: ${(err as Error).message}`);
    }
  }
  const results = await Promise.allSettled([
    apiRequest<typeof members.value>(`/api/v1/projects/${projectId.value}/members`),
    apiRequest<typeof allUsers.value>('/api/v1/system/users'),
    apiRequest<typeof sections.value>(`/api/v1/projects/${projectId.value}/sections`),
    apiRequest<ProjectCustomRole[]>(`/api/v1/projects/${projectId.value}/roles`),
    apiRequest<NonNullable<typeof rbacMatrix.value>>(`/api/v1/projects/${projectId.value}/permissions`),
    apiRequest<typeof clauses.value>(`/api/v1/projects/${projectId.value}/clauses`),
    apiRequest<NonNullable<typeof healthReport.value>>(`/api/v1/projects/${projectId.value}/health/audit`),
    apiRequest<ApiKeyRecord[]>(`/api/v1/projects/${projectId.value}/api-keys`),
    apiRequest<ApiStatsSummary>(`/api/v1/projects/${projectId.value}/api-stats`),
    apiRequest<UserFeedbackRecord[]>(`/api/v1/projects/${projectId.value}/feedback`),
    apiRequest<ExternalSyncConnectorRecord[]>(`/api/v1/projects/${projectId.value}/sync-connectors`),
    apiRequest<ExternalSyncLogRecord[]>(`/api/v1/projects/${projectId.value}/sync-connectors/logs`),
  ]);
  const labels = ['成员列表', '全局用户', '标段', '角色', '权限矩阵', '条款库', '健康体检', 'API密钥', 'API监控', '反馈工单', '同步连接器', '同步日志'];
  const errs: string[] = [];
  const take = <T>(idx: number, assign: (val: T) => void) => {
    const r = results[idx];
    if (r.status === 'fulfilled') assign(r.value as T);
    else errs.push(`${labels[idx]}: ${(r.reason as Error)?.message || '加载失败'}`);
  };
  take<typeof members.value>(0, (v) => (members.value = v));
  take<typeof allUsers.value>(1, (v) => (allUsers.value = v));
  take<typeof sections.value>(2, (v) => (sections.value = v));
  take<ProjectCustomRole[]>(3, (v) => (roles.value = v));
  take<NonNullable<typeof rbacMatrix.value>>(4, (v) => (rbacMatrix.value = v));
  take<typeof clauses.value>(5, (v) => (clauses.value = v));
  take<NonNullable<typeof healthReport.value>>(6, (v) => (healthReport.value = v));
  take<ApiKeyRecord[]>(7, (v) => (apiKeys.value = v));
  take<ApiStatsSummary>(8, (v) => (apiStats.value = v));
  take<UserFeedbackRecord[]>(9, (v) => (feedbackList.value = v));
  take<ExternalSyncConnectorRecord[]>(10, (v) => (syncConnectors.value = v));
  take<ExternalSyncLogRecord[]>(11, (v) => (syncLogs.value = v));
  if (errs.length > 0) {
    loadErrors.value.push(...errs);
    store.toast(`部分设置数据加载失败：${errs[0]}`, 'warn');
  }
  loading.value = false;
  if (activeTab.value === 'watermark') refreshWmPreview();
}

onMounted(loadAll);
watch(projectId, loadAll);

async function refreshWmPreview() {
  if (!settingsDraft.value?.watermark) return;
  const unitPairs = (settingsDraft.value.unitFields || [])
    .filter((f) => settingsDraft.value!.watermark!.extraFieldKeys.includes(f.key))
    .map((f) => ({ key: f.label, val: `示例${f.label}` }));
  wmPreviewUrl.value = await generateWatermarkPreviewDataUrl(settingsDraft.value.watermark, {
    projectName: store.currentProject?.name || '示例工程项目',
    projectCode: store.currentProject?.code || 'PRJ-2026-01',
    sectionName: '标段 A',
    unitCode: 'U-001',
    unitName: `示例${settingsDraft.value.unitLabel || '作业单元'}`,
    stage: settingsDraft.value.stageConfig?.stages?.[2] || '施工中',
    person: store.user?.displayName || '巡检员',
    gps: '30.0000°N, 120.0000°E',
    remark: '现场工序检查正常',
    extraPairs: unitPairs,
  });
}

watch(
  () => [activeTab.value, settingsDraft.value?.watermark],
  () => {
    if (activeTab.value === 'watermark') {
      refreshWmPreview();
    }
  },
  { deep: true },
);

async function onWmLogoChange(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file || !settingsDraft.value?.watermark) return;
  try {
    settingsDraft.value.watermark.customLogoDataUrl = await compressLogoToDataUrl(file);
    store.toast('Logo 已压缩加载，点击保存水印配置生效', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function saveSettings() {
  if (!settingsDraft.value) return;
  try {
    const res = await apiRequest<{ settings: ProjectSettings }>(`/api/v1/projects/${projectId.value}/settings`, {
      method: 'PATCH',
      body: { settings: settingsDraft.value },
    });
    if (store.currentProject) store.currentProject.settings = res.settings;
    store.toast('项目设置与自定义字段已保存', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function addMember() {
  if (!newMember.userId) return;
  const scopes = newMember.scopeMode === 'ALL' ? ['ALL'] : newMember.sectionIds;
  if (!scopes.length) return store.toast('请至少选择一个授权标段', 'warn');
  await apiRequest(`/api/v1/projects/${projectId.value}/members`, {
    method: 'POST',
    body: { userId: newMember.userId, roleCode: newMember.roleCode, sectionScopes: scopes, unitName: newMember.unitName || undefined },
  });
  newMember.unitName = '';
  await loadAll();
  store.toast('成员授权已保存', 'ok');
}

function roleLabelOf(code: string): string {
  return roles.value.find((r) => r.roleCode === code)?.roleName || PROJECT_ROLE_LABELS[code] || code;
}

async function createCustomRole() {
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/roles`, { method: 'POST', body: newRole });
    Object.assign(newRole, { roleCode: '', roleName: '', description: '' });
    await loadAll();
    store.toast('自定义角色已创建', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function deleteCustomRole(roleCode: string) {
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/roles/${roleCode}`, { method: 'DELETE' });
    await loadAll();
    store.toast('自定义角色已删除', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function openUserOverrides(m: { userId: string; displayName: string }) {
  overrideModalUser.value = m;
  const ov = await apiRequest<UserPermissionOverrides>(`/api/v1/projects/${projectId.value}/members/${m.userId}/overrides`);
  const draft: UserPermissionOverrides = {};
  for (const mod of ALL_MODULE_KEYS) draft[mod] = { ...(ov[mod] || {}) };
  overrideDraft.value = draft;
}

async function saveUserOverrides() {
  if (!overrideModalUser.value) return;
  const clean: UserPermissionOverrides = {};
  for (const mod of ALL_MODULE_KEYS) {
    const r = overrideDraft.value[mod];
    if (r?.read || r?.write) clean[mod] = { ...(r.read ? { read: r.read } : {}), ...(r.write ? { write: r.write } : {}) };
  }
  await apiRequest(`/api/v1/projects/${projectId.value}/members/${overrideModalUser.value.userId}/overrides`, {
    method: 'PUT',
    body: clean,
  });
  overrideModalUser.value = null;
  store.toast('单用户权限微调已保存生效', 'ok');
}

function formatSectionScopes(scopes: string[]): string {
  if (!Array.isArray(scopes) || !scopes.length) return '—';
  return scopes
    .map((sc) => {
      if (sc === 'ALL') return '全部标段';
      const found = sections.value.find((s) => s.id === sc || s.code === sc);
      return found ? `${found.code} ${found.name}` : sc;
    })
    .join('、');
}

function isKeyExpired(k: { expiresAt?: string }): boolean {
  if (!k.expiresAt) return false;
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return k.expiresAt.slice(0, 10) < today;
}

async function issueApiKey() {
  if (!newApiKey.name.trim()) return store.toast('请输入密钥名称', 'warn');
  const sectionScopes = newApiKey.scopeMode === 'ALL' ? ['ALL'] : newApiKey.sectionIds;
  if (!sectionScopes.length) return store.toast('请选择至少一个授权标段', 'warn');
  try {
    const res = await apiRequest<ApiKeyRecord & { plainKey: string }>(`/api/v1/projects/${projectId.value}/api-keys`, {
      method: 'POST',
      body: {
        name: newApiKey.name,
        permissionMode: newApiKey.permissionMode,
        rateLimitPerMin: newApiKey.rateLimitPerMin,
        expiresAt: newApiKey.expiresAt,
        sectionScopes,
      },
    });
    newlyCreatedKey.value = res.plainKey;
    newlyCreatedKeyRecord.value = res;
    newApiKey.name = '';
    await loadAll();
    store.toast('API Key 已颁发，请立即复制保存明文密钥或接入文档', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function copyAgentIntegrationDoc(k: ApiKeyRecord, plainKey?: string) {
  try {
    const res = await apiRequest<{ platformVersion: string; schemaHash: string; endpointCount: number; markdown: string }>(
      `/api/v1/projects/${projectId.value}/agent-docs/preview`,
      {
        method: 'POST',
        body: { keyId: k.id },
      },
    );
    // API Key 明文仅允许在浏览器本地内存替换占位符，绝不回传服务端
    const finalMd = plainKey ? res.markdown.replaceAll('<YOUR_API_KEY>', plainKey) : res.markdown;
    await copyText(finalMd, ` Agent 接入文档 (v${res.platformVersion} / ${res.endpointCount} 端点)`);
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function copyText(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text);
    store.toast(`已复制${label}`, 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    store.toast(`已复制${label}`, 'ok');
  }
}

async function toggleApiKey(k: ApiKeyRecord) {
  await apiRequest(`/api/v1/projects/${projectId.value}/api-keys/${k.id}`, {
    method: 'PATCH',
    body: { enabled: !k.enabled },
  });
  await loadAll();
}

async function testWeatherFetch() {
  const res = await apiRequest<{ enabled: boolean; rainyDays: Array<{ date: string }>; note?: string; offlineFallback?: boolean }>(
    `/api/v1/projects/${projectId.value}/weather/forecast`,
  );
  weatherTestMsg.value = res.note || (res.enabled ? `强降雨预警 ${res.rainyDays.length} 天` : '天气插件未启用');
  store.toast(weatherTestMsg.value, res.offlineFallback ? 'warn' : 'ok');
}

async function createSyncConnector() {
  try {
    let headerMap: Record<string, string> = {};
    if (newSync.headerMapText.trim()) headerMap = JSON.parse(newSync.headerMapText);
    await apiRequest(`/api/v1/projects/${projectId.value}/sync-connectors`, {
      method: 'POST',
      body: {
        name: newSync.name,
        connectorType: newSync.connectorType,
        webhookUrl: newSync.webhookUrl,
        token: newSync.token,
        sheetName: newSync.sheetName,
        syncTarget: newSync.syncTarget,
        sectionId: newSync.sectionId || null,
        headerMap,
        enabled: true,
      },
    });
    Object.assign(newSync, { name: '', webhookUrl: '', token: '', sheetName: '', sectionId: '' });
    await loadAll();
    store.toast('外部同步连接器已加密保存', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function runSyncConnector(id: string) {
  try {
    const res = await apiRequest<{ ok: boolean; summary: string }>(`/api/v1/projects/${projectId.value}/sync-connectors/${id}/run`, {
      method: 'POST',
      body: {},
    });
    await loadAll();
    store.toast(res.summary, res.ok ? 'ok' : 'warn');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function toggleSyncConnector(c: ExternalSyncConnectorRecord) {
  await apiRequest(`/api/v1/projects/${projectId.value}/sync-connectors/${c.id}`, {
    method: 'PATCH',
    body: { enabled: !c.enabled },
  });
  await loadAll();
}

async function deleteSyncConnector(id: string) {
  await apiRequest(`/api/v1/projects/${projectId.value}/sync-connectors/${id}`, { method: 'DELETE' });
  await loadAll();
}

async function deleteApiKey(id: string) {
  await apiRequest(`/api/v1/projects/${projectId.value}/api-keys/${id}`, { method: 'DELETE' });
  await loadAll();
}

async function replyFeedback(fb: UserFeedbackRecord, status: string) {
  const replyText = prompt(`回复工单 [${fb.feedbackNo}]`, fb.replyText || '已处理完成');
  if (replyText === null) return;
  await apiRequest(`/api/v1/projects/${projectId.value}/feedback/${fb.id}`, {
    method: 'PATCH',
    body: { status, replyText },
  });
  await loadAll();
  store.toast('反馈工单已更新并回复', 'ok');
}

async function saveRbac() {
  if (!rbacMatrix.value) return;
  await apiRequest(`/api/v1/projects/${projectId.value}/permissions`, { method: 'PUT', body: rbacMatrix.value });
  store.toast('角色权限矩阵已保存', 'ok');
}

async function addClause() {
  if (!newClause.clauseNo || !newClause.title || !newClause.content) return;
  await apiRequest(`/api/v1/projects/${projectId.value}/clauses`, { method: 'POST', body: newClause });
  Object.assign(newClause, { clauseNo: '', title: '', content: '', penaltyStandard: '' });
  await loadAll();
  store.toast('条款已添加', 'ok');
}
</script>

<template>
  <div class="page-wrap">
    <div class="page-head">
      <div>
        <h2 class="page-title">项目设置</h2>
        <div class="page-sub">{{ store.currentProject?.name || '当前项目' }} · 基础字段、规划 Skill、成员权限与外部集成配置</div>
      </div>
    </div>

    <div class="settings-shell">
      <nav class="settings-nav" aria-label="项目设置导航">
        <template v-for="grp in ADMIN_NAV_GROUPS" :key="grp.title">
          <div class="settings-group-label">{{ grp.title }}</div>
          <button
            v-for="it in grp.items"
            :key="it.key"
            type="button"
            class="settings-nav-item"
            :class="{ active: activeTab === it.key }"
            @click="activeTab = it.key"
          >
            <MdIcon :name="it.icon" :size="16" />
            <span>{{ it.label }}</span>
          </button>
        </template>
      </nav>

      <div class="settings-pane">
        <div class="card stack-grid">
          <div
            v-if="loadErrors.length > 0"
            style="display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 8px; background: var(--warn-weak); color: var(--text-1); font-size: 12px"
          >
            <span>部分配置数据未完整加载：{{ loadErrors.slice(0, 2).join('；') }}</span>
            <button type="button" class="btn btn-sm" @click="loadAll">重试加载</button>
          </div>

    <!-- 1. 字段与规则 -->
    <div v-if="activeTab === 'settings' && settingsDraft" style="display: grid; gap: 14px">
      <div class="grid-12" style="gap: 10px">
        <div class="col-4"><label class="field-label">作业单元称呼</label><input v-model="settingsDraft.unitLabel" class="input" /></div>
        <div class="col-4"><label class="field-label">标段/分区称呼</label><input v-model="settingsDraft.sectionLabel" class="input" /></div>
        <div class="col-4"><label class="field-label">预付款比例(0~1)</label><input v-model.number="settingsDraft.settlementRates.advanceRate" type="number" step="0.05" class="input" /></div>
      </div>
      <FieldConfigEditor v-model="settingsDraft.boqFields" title="清单字典扩展字段" />
      <FieldConfigEditor v-model="settingsDraft.unitFields" :title="`${settingsDraft.unitLabel}扩展字段`" />
      <div style="display: flex; justify-content: flex-end">
        <button class="btn btn-primary" @click="saveSettings">保存项目配置</button>
      </div>
    </div>

    <!-- 1.5 本项目 Agent 业务配置 -->
    <div v-else-if="activeTab === 'agent' && settingsDraft?.agent" style="display: grid; gap: 14px">
      <div class="card" style="background: var(--fill-2); display: flex; flex-wrap: wrap; gap: 18px">
        <label><input v-model="settingsDraft.agent.chatEnabled" type="checkbox" /> 启用本项目悬浮 AI 助手</label>
        <label><input v-model="settingsDraft.agent.dashboardAgentEnabled" type="checkbox" /> 启用本项目总览看板 Agent 编排</label>
        <label><input v-model="settingsDraft.agent.attachmentRecognitionEnabled" type="checkbox" /> 启用图片/PDF 附件识别填单</label>
        <label><input v-model="settingsDraft.agent.planningAgentEnabled" type="checkbox" /> 启用施工规划 AI 规划师</label>
      </div>

      <div class="grid-12" style="gap: 14px">
        <div class="card col-6" style="background: var(--fill-2)">
          <h4 class="card-title" style="margin-bottom: 10px">允许查数能力范围（运行时与用户 RBAC 取交集）</h4>
          <div style="display: grid; gap: 8px; font-size: 13px">
            <label v-for="t in AGENT_READ_TOOLS" :key="t.key">
              <input v-model="settingsDraft.agent.readTools" type="checkbox" :value="t.key" />
              <strong> {{ t.label }}</strong>
              <span style="color: var(--muted); font-size: 12px"> — {{ t.desc }}</span>
            </label>
          </div>
        </div>

        <div class="card col-6" style="background: var(--fill-2)">
          <h4 class="card-title" style="margin-bottom: 10px">允许起草登记类型（均需人工确认提交）</h4>
          <div style="display: grid; gap: 8px; font-size: 13px">
            <label v-for="w in AGENT_WRITABLE_KINDS" :key="w.key">
              <input v-model="settingsDraft.agent.writableKinds" type="checkbox" :value="w.key" />
              <strong> {{ w.label }}</strong>
              <span style="color: var(--muted); font-size: 12px"> — {{ w.desc }}</span>
            </label>
          </div>
        </div>
      </div>

      <div>
        <label class="field-label">本项目专属口径提示词（注入本项目对话上下文）</label>
        <textarea v-model="settingsDraft.agent.projectPromptHint" class="textarea" rows="3" placeholder="例如：本项目一标段负责土建管网，登记变更时需注明是否涉及管线迁改。" />
        <label class="field-label" style="margin-top: 8px">施工规划 AI 规划师专属提示词（显性化配置，叠加在所选 Skill Prompt 之后）</label>
        <textarea v-model="settingsDraft.agent.planningPromptHint" class="textarea" rows="2" placeholder="例如：雨季尽量避开深基坑大面积开挖；优先安排已完成迁改的标段进场。" />
      </div>

      <div>
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px">
          <label class="field-label" style="margin: 0">本项目快捷提问芯片列表</label>
          <button type="button" class="btn btn-sm" @click="settingsDraft.agent.quickPrompts.push('请输入常用提问指令')">+ 添加快捷提问</button>
        </div>
        <div style="display: grid; gap: 6px">
          <div v-for="(_, idx) in settingsDraft.agent.quickPrompts" :key="idx" style="display: flex; gap: 8px">
            <input v-model="settingsDraft.agent.quickPrompts[idx]" class="input" />
            <button type="button" class="btn btn-sm btn-danger" @click="settingsDraft.agent.quickPrompts.splice(idx, 1)">删</button>
          </div>
        </div>
      </div>

      <div style="display: flex; justify-content: flex-end">
        <button class="btn btn-primary" @click="saveSettings">保存项目 Agent 配置</button>
      </div>
    </div>

    <!-- 1.8 现场照片工程水印配置 -->
    <div v-else-if="activeTab === 'watermark' && settingsDraft?.watermark" class="grid-12" style="gap: 16px">
      <div class="col-7" style="display: grid; gap: 12px">
        <div class="card" style="background: var(--fill-2); display: flex; flex-wrap: wrap; gap: 18px; align-items: center">
          <label style="font-weight: 600"><input v-model="settingsDraft.watermark.enabled" type="checkbox" /> 启用上传照片自动压印工程水印</label>
          <label><input v-model="settingsDraft.watermark.showStamp" type="checkbox" /> 叠加核验红章</label>
          <label><input v-model="settingsDraft.watermark.antiFake" type="checkbox" /> 叠加防伪短码</label>
        </div>

        <div>
          <label class="field-label">水印样式预设（5 套通用工程牌）</label>
          <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 8px">
            <label
              v-for="preset in WATERMARK_STYLE_PRESETS"
              :key="preset.id"
              class="card"
              style="padding: 10px; cursor: pointer; font-size: 12px"
              :style="settingsDraft.watermark.style === preset.id ? 'border-color: var(--brand); background: var(--brand-weak-2)' : ''"
            >
              <div style="display: flex; align-items: center; gap: 6px; font-weight: 600">
                <input v-model="settingsDraft.watermark.style" type="radio" :value="preset.id" />
                <span>{{ preset.name }}</span>
              </div>
              <div style="color: var(--muted); margin-top: 4px">{{ preset.desc }}</div>
            </label>
          </div>
        </div>

        <div class="grid-12" style="gap: 10px">
          <div class="col-4">
            <label class="field-label">工程图标</label>
            <select v-model="settingsDraft.watermark.icon" class="select">
              <option v-for="ic in WATERMARK_ICON_OPTIONS" :key="ic.id" :value="ic.id">{{ ic.label }}</option>
            </select>
          </div>
          <div class="col-4">
            <label class="field-label">摆放位置</label>
            <select v-model="settingsDraft.watermark.position" class="select">
              <option value="bl">左下角</option>
              <option value="br">右下角</option>
              <option value="tl">左上角</option>
              <option value="tr">右上角</option>
            </select>
          </div>
          <div class="col-4">
            <label class="field-label">尺寸档位</label>
            <select v-model="settingsDraft.watermark.size" class="select">
              <option value="sm">紧凑 (小)</option>
              <option value="md">标准 (中)</option>
              <option value="lg">醒目 (大)</option>
            </select>
          </div>
          <div class="col-6">
            <label class="field-label">覆盖显示标题（留空取项目名）</label>
            <input v-model="settingsDraft.watermark.titleOverride" class="input" maxlength="32" />
          </div>
          <div class="col-6">
            <label class="field-label">覆盖显示编号（留空取项目编码）</label>
            <input v-model="settingsDraft.watermark.codeOverride" class="input" maxlength="32" />
          </div>
          <div class="col-6">
            <label class="field-label">底板不透明度：{{ settingsDraft.watermark.opacity }}%</label>
            <input v-model.number="settingsDraft.watermark.opacity" type="range" min="35" max="95" style="width: 100%" />
          </div>
          <div class="col-6">
            <label class="field-label">核验红章文案</label>
            <input v-model="settingsDraft.watermark.stampText" class="input" maxlength="12" />
          </div>
        </div>

        <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap">
          <label class="btn btn-sm" style="cursor: pointer">
            上传自定义 Logo（自动压缩）
            <input type="file" accept="image/png,image/jpeg,image/webp" style="display: none" @change="onWmLogoChange" />
          </label>
          <button
            v-if="settingsDraft.watermark.customLogoDataUrl"
            type="button"
            class="btn btn-sm btn-danger"
            @click="settingsDraft.watermark.customLogoDataUrl = ''"
          >
            清除 Logo
          </button>
        </div>

        <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
          <div style="font-size: 13px; font-weight: 600">展示字段开关</div>
          <div style="display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px">
            <label v-for="fl in wmFieldLabels" :key="fl.key">
              <input v-model="settingsDraft.watermark.fields[fl.key]" type="checkbox" /> {{ fl.label }}
            </label>
          </div>
          <template v-if="(settingsDraft.unitFields || []).length > 0">
            <div style="font-size: 12px; font-weight: 600; margin-top: 6px">动态绑定{{ settingsDraft.unitLabel }}自定义字段</div>
            <div style="display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px">
              <label v-for="uf in settingsDraft.unitFields" :key="uf.key">
                <input v-model="settingsDraft.watermark.extraFieldKeys" type="checkbox" :value="uf.key" /> {{ uf.label }}
              </label>
            </div>
          </template>
        </div>

        <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
          <div style="display: flex; justify-content: space-between; align-items: center">
            <strong style="font-size: 13px">固定自定义键值（最多 6 条）</strong>
            <button
              type="button"
              class="btn btn-sm"
              :disabled="settingsDraft.watermark.customFields.length >= 6"
              @click="settingsDraft.watermark.customFields.push({ key: '', val: '' })"
            >
              + 添加
            </button>
          </div>
          <div v-for="(cf, idx) in settingsDraft.watermark.customFields" :key="idx" style="display: flex; gap: 8px">
            <input v-model="cf.key" class="input" placeholder="字段名" maxlength="16" style="max-width: 140px" />
            <input v-model="cf.val" class="input" placeholder="固定内容" maxlength="40" />
            <button type="button" class="btn btn-sm btn-danger" @click="settingsDraft.watermark.customFields.splice(idx, 1)">删</button>
          </div>
        </div>

        <div style="display: flex; justify-content: flex-end">
          <button class="btn btn-primary" @click="saveSettings">保存水印配置</button>
        </div>
      </div>

      <div class="col-5">
        <div class="card" style="position: sticky; top: 72px; background: var(--fill-2)">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px">
            <strong style="font-size: 13px">实时效果预览</strong>
            <button type="button" class="btn btn-sm" @click="refreshWmPreview">刷新</button>
          </div>
          <img
            v-if="wmPreviewUrl"
            :src="wmPreviewUrl"
            alt="水印预览"
            style="width: 100%; border-radius: 6px; border: 1px solid var(--line)"
          />
          <div style="font-size: 12px; color: var(--muted); margin-top: 8px">
            提示：在「施工进度」上传现场照片时，如开启自动水印，将按本配置实时压印到图片并随原图归档。
          </div>
        </div>
      </div>
    </div>

    <!-- 2. 成员授权 -->
    <div v-else-if="activeTab === 'members'" class="stack-grid-sm">
      <div class="card" style="background: var(--fill-2); display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end">
        <div>
          <label class="field-label">选择账号</label>
          <select v-model="newMember.userId" class="select">
            <option value="">请选择用户</option>
            <option v-for="u in allUsers" :key="u.id" :value="u.id">{{ u.displayName }} ({{ u.username }})</option>
          </select>
        </div>
        <div>
          <label class="field-label">项目角色</label>
          <select v-model="newMember.roleCode" class="select">
            <option v-for="r in roles" :key="r.roleCode" :value="r.roleCode">{{ r.roleName }}{{ r.isBuiltin ? '' : ' (自定义)' }}</option>
          </select>
        </div>
        <div>
          <label class="field-label">所属单位（可选）</label>
          <input v-model="newMember.unitName" class="input" placeholder="如：施工单位A" style="max-width: 150px" />
        </div>
        <div>
          <label class="field-label">标段范围</label>
          <select v-model="newMember.scopeMode" class="select">
            <option value="ALL">全部标段 (ALL)</option>
            <option value="CUSTOM">指定标段</option>
          </select>
        </div>
        <div v-if="newMember.scopeMode === 'CUSTOM'" style="display: flex; gap: 8px; flex-wrap: wrap">
          <label v-for="s in sections" :key="s.id" style="font-size: 12px">
            <input v-model="newMember.sectionIds" type="checkbox" :value="s.id" /> {{ s.code }}
          </label>
        </div>
        <button class="btn btn-primary btn-sm" @click="addMember">授权保存</button>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>姓名</th><th>账号</th><th>所属单位</th><th>角色</th><th>数据范围</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="m in members" :key="m.id">
              <td>{{ m.displayName }}</td>
              <td>{{ m.username }}</td>
              <td>{{ m.unitName || '—' }}</td>
              <td>{{ roleLabelOf(m.roleCode) }}</td>
              <td>{{ formatSectionScopes(m.sectionScopes) }}</td>
              <td><button class="btn btn-sm" @click="openUserOverrides(m)">权限微调</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 3. RBAC 矩阵 -->
    <div v-else-if="activeTab === 'rbac' && !rbacMatrix" class="card" style="text-align: center; padding: 32px; color: var(--muted)">
      <div>{{ loading ? '正在加载角色权限矩阵...' : '暂无权限矩阵数据或当前账号无访问权限' }}</div>
      <button v-if="!loading" type="button" class="btn btn-sm" style="margin-top: 10px" @click="loadAll">重新加载</button>
    </div>
    <div v-else-if="activeTab === 'rbac' && rbacMatrix" class="stack-grid-sm">
      <div class="card" style="background: var(--fill-2); display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end">
        <input v-model="newRole.roleCode" class="input" style="max-width: 170px" placeholder="角色编码 如 qa_auditor" />
        <input v-model="newRole.roleName" class="input" style="max-width: 150px" placeholder="角色中文名" />
        <input v-model="newRole.description" class="input" style="flex: 1; min-width: 180px" placeholder="职责说明(可选)" />
        <button class="btn btn-primary btn-sm" @click="createCustomRole">+ 新增自定义角色</button>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr><th>角色</th><th v-for="mod in ALL_MODULE_KEYS" :key="mod">{{ mod }}</th><th>操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="(perms, roleCode) in rbacMatrix" :key="roleCode">
              <td><strong>{{ roleLabelOf(String(roleCode)) }}</strong><div style="font-size: 11px; color: var(--muted)">{{ roleCode }}</div></td>
              <td v-for="mod in ALL_MODULE_KEYS" :key="mod">
                <label style="font-size: 12px"><input v-model="perms[mod].read" type="checkbox" /> 读</label>
                <label style="font-size: 12px; margin-left: 4px"><input v-model="perms[mod].write" type="checkbox" /> 写</label>
              </td>
              <td>
                <button
                  v-if="roles.some((r) => r.roleCode === roleCode && !r.isBuiltin)"
                  class="btn btn-sm btn-danger"
                  @click="deleteCustomRole(String(roleCode))"
                >删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div style="display: flex; justify-content: flex-end"><button class="btn btn-primary" @click="saveRbac">保存权限矩阵</button></div>
    </div>

    <!-- 3.5 开放 API Key 与调用监控 -->
    <div v-else-if="activeTab === 'api'" style="display: grid; gap: 14px">
      <div v-if="apiStats" class="card" style="background: var(--fill-2); display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; padding: 10px 14px">
        <div style="font-size: 13px">
          <strong>开放 Agent API 单轨版本基线：</strong>
          <code>v{{ apiStats.platformVersion || '—' }}</code>
          <span style="color: var(--muted); margin-left: 8px">（URL 前缀 <code>/api/agent/v1</code>，文档与清单均由服务端 SSOT 注册表动态生成）</span>
        </div>
        <div v-if="(apiStats.outdatedCalls || 0) > 0 || (apiStats.deprecatedCalls || 0) > 0" style="display: flex; gap: 6px; flex-wrap: wrap">
          <span v-if="(apiStats.outdatedCalls || 0) > 0" class="tag tag-warn">
            旧版客户端调用 {{ apiStats.outdatedCalls }} 次（{{ apiStats.outdatedAgentCount || 0 }} 个 Agent）
          </span>
          <span v-if="(apiStats.deprecatedCalls || 0) > 0" class="tag tag-warn">
            历史兼容端点调用 {{ apiStats.deprecatedCalls }} 次
          </span>
        </div>
        <span v-else class="tag tag-ok">无旧版/废弃调用告警</span>
      </div>

      <div v-if="apiStats" class="grid-12" style="gap: 10px">
        <div class="card col-3" style="background: var(--fill-2)"><div style="font-size:12px;color:var(--muted)">今日调用</div><div class="kpi-value" style="font-size:22px;font-weight:700">{{ apiStats.todayCalls }}</div></div>
        <div class="card col-3" style="background: var(--fill-2)"><div style="font-size:12px;color:var(--muted)">近 7 日调用</div><div class="kpi-value" style="font-size:22px;font-weight:700">{{ apiStats.total7dCalls }}</div></div>
        <div class="card col-3" style="background: var(--fill-2)"><div style="font-size:12px;color:var(--muted)">成功率 / 耗时</div><div class="kpi-value" style="font-size:20px;font-weight:700">{{ apiStats.successRate }}% / {{ apiStats.avgDurationMs }}ms</div></div>
        <div class="card col-3" style="background: var(--fill-2)"><div style="font-size:12px;color:var(--muted)">启用中密钥</div><div class="kpi-value" style="font-size:22px;font-weight:700;color:var(--brand)">{{ apiStats.activeKeys }}</div></div>
      </div>

      <div v-if="newlyCreatedKey" class="card" style="background: var(--ok-weak); border-color: var(--ok); display: grid; gap: 8px">
        <strong style="color: var(--ok)">新 API Key 明文仅展示一次，请立即复制保存：</strong>
        <code style="word-break: break-all; font-size: 13px; color: var(--text)">{{ newlyCreatedKey }}</code>
        <div style="display: flex; flex-wrap: wrap; gap: 8px">
          <button class="btn btn-sm btn-primary" @click="copyText(newlyCreatedKey, ' API Key')">复制密钥</button>
          <button
            v-if="newlyCreatedKeyRecord"
            class="btn btn-sm"
            @click="copyAgentIntegrationDoc(newlyCreatedKeyRecord, newlyCreatedKey)"
          >
            一键复制 Agent 接入文档 (Markdown)
          </button>
          <button class="btn btn-sm" @click="newlyCreatedKey = ''; newlyCreatedKeyRecord = null">我已保存，关闭提示</button>
        </div>
      </div>

      <div class="card" style="background: var(--fill-2); display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end">
        <div><label class="field-label">密钥名称 *</label><input v-model="newApiKey.name" class="input" placeholder="如：外部报表系统" /></div>
        <div>
          <label class="field-label">权限模式</label>
          <select v-model="newApiKey.permissionMode" class="select">
            <option value="read">只读 (read)</option>
            <option value="write">读写 (write)</option>
          </select>
        </div>
        <div><label class="field-label">限流(次/分)</label><input v-model.number="newApiKey.rateLimitPerMin" type="number" class="input" style="max-width: 90px" /></div>
        <div><label class="field-label">过期日(可选)</label><input v-model="newApiKey.expiresAt" type="date" class="input" /></div>
        <div>
          <label class="field-label">标段范围</label>
          <select v-model="newApiKey.scopeMode" class="select">
            <option value="ALL">全标段</option>
            <option value="CUSTOM">指定标段</option>
          </select>
        </div>
        <div v-if="newApiKey.scopeMode === 'CUSTOM'" style="display: flex; gap: 6px">
          <label v-for="s in sections" :key="s.id" style="font-size: 12px"><input v-model="newApiKey.sectionIds" type="checkbox" :value="s.id" /> {{ s.code }}</label>
        </div>
        <button class="btn btn-primary btn-sm" @click="issueApiKey">+ 颁发密钥</button>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>名称</th><th>脱敏前缀</th><th>模式</th><th>范围</th><th>限流</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="k in apiKeys" :key="k.id">
              <td><strong>{{ k.name }}</strong></td>
              <td><code>{{ k.keyPrefix }}</code></td>
              <td><span class="tag" :class="k.permissionMode === 'write' ? 'tag-warn' : 'tag-info'">{{ k.permissionMode }}</span></td>
              <td>{{ formatSectionScopes(k.sectionScopes) }}</td>
              <td class="num">{{ k.rateLimitPerMin }}/分</td>
              <td>
                <span v-if="!k.enabled" class="tag">停用</span>
                <span v-else-if="isKeyExpired(k)" class="tag tag-warn" :title="`已于 ${k.expiresAt} 过期`">已过期</span>
                <span v-else class="tag tag-ok">启用</span>
              </td>
              <td style="display: flex; gap: 6px">
                <button class="btn btn-sm" @click="copyAgentIntegrationDoc(k)">复制接入文档</button>
                <button class="btn btn-sm" @click="toggleApiKey(k)">{{ k.enabled ? '停用' : '启用' }}</button>
                <button class="btn btn-sm btn-danger" @click="deleteApiKey(k.id)">删</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="apiStats?.logs.length" class="table-wrap" style="max-height: 240px">
        <table class="data-table">
          <thead><tr><th>时间</th><th>密钥</th><th>方法</th><th>路径</th><th>客户端版本</th><th>状态</th><th>耗时</th></tr></thead>
          <tbody>
            <tr v-for="lg in apiStats.logs.slice(0, 50)" :key="lg.id">
              <td class="num">{{ lg.createdAt }}</td>
              <td>{{ lg.agentLabel }}</td>
              <td><code>{{ lg.method }}</code></td>
              <td><code>{{ lg.path }}</code><span v-if="lg.isDeprecated" class="tag tag-warn" style="margin-left: 4px">legacy</span></td>
              <td>
                <code v-if="lg.clientVersion">{{ lg.clientVersion }}</code>
                <span v-else style="color: var(--muted)">未声明</span>
                <span v-if="lg.versionStatus === 'outdated' || lg.versionStatus === 'major_mismatch'" class="tag tag-warn" style="margin-left: 4px">{{ lg.versionStatus }}</span>
              </td>
              <td><span class="tag" :class="lg.statusCode < 400 ? 'tag-ok' : 'tag-err'">{{ lg.statusCode }}</span></td>
              <td class="num">{{ lg.durationMs }}ms</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 3.8 反馈工单管理 -->
    <div v-else-if="activeTab === 'feedback'" class="table-wrap">
      <table class="data-table">
        <thead><tr><th>单号</th><th>类型/优先级</th><th>标题/描述</th><th>提交人</th><th>状态</th><th>回复</th><th>操作</th></tr></thead>
        <tbody>
          <tr v-if="feedbackList.length === 0"><td colspan="7" style="text-align: center; color: var(--muted); padding: 18px">暂无反馈工单</td></tr>
          <tr v-for="fb in feedbackList" :key="fb.id">
            <td><code>{{ fb.feedbackNo }}</code></td>
            <td>{{ fb.category }} / {{ fb.priority }}</td>
            <td><strong>{{ fb.title }}</strong><div style="font-size:11px;color:var(--muted)">{{ fb.description }}</div></td>
            <td>{{ fb.createdByName }}</td>
            <td><span class="tag" :class="fb.status === '已解决' || fb.status === '已采纳' ? 'tag-ok' : 'tag-info'">{{ fb.status }}</span></td>
            <td style="font-size:12px">{{ fb.replyText || '—' }}</td>
            <td style="display: flex; gap: 4px">
              <button class="btn btn-sm btn-primary" @click="replyFeedback(fb, '已解决')">解决回复</button>
              <button class="btn btn-sm" @click="replyFeedback(fb, '处理中')">跟进</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 4. 条款库 -->
    <div v-else-if="activeTab === 'clauses'" style="display: grid; gap: 12px">
      <div class="grid-12" style="gap: 8px; background: var(--fill-2); padding: 12px; border-radius: 8px">
        <div class="col-3"><input v-model="newClause.clauseNo" class="input" placeholder="条款号，如 12.1" /></div>
        <div class="col-4"><input v-model="newClause.title" class="input" placeholder="条款标题" /></div>
        <div class="col-5"><input v-model="newClause.penaltyStandard" class="input" placeholder="违约金标准(可选)" /></div>
        <div class="col-12" style="display: flex; gap: 8px">
          <input v-model="newClause.content" class="input" placeholder="条款正文内容..." />
          <button class="btn btn-primary btn-sm" @click="addClause">添加条款</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>条款号</th><th>标题</th><th>正文</th><th>标准</th></tr></thead>
          <tbody>
            <tr v-for="c in clauses" :key="c.id"><td>{{ c.clause_no }}</td><td>{{ c.title }}</td><td>{{ c.content }}</td><td>{{ c.penalty_standard }}</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 5. 数据健康体检 -->
    <div v-else-if="activeTab === 'health' && !healthReport" class="card" style="text-align: center; padding: 32px; color: var(--muted)">
      <div>{{ loading ? '正在扫描项目数据健康状况...' : '暂无健康体检报告，请重试扫描' }}</div>
      <button v-if="!loading" type="button" class="btn btn-sm" style="margin-top: 10px" @click="loadAll">重新扫描</button>
    </div>
    <div v-else-if="activeTab === 'health' && healthReport" style="display: grid; gap: 12px">
      <div class="card" style="background: var(--brand-weak-2); display: flex; justify-content: space-between; align-items: center">
        <div>
          <div style="font-size: 13px; color: var(--text-2)">跨表一致性健康评分</div>
          <div class="kpi-value" style="font-size: 32px; font-weight: 700; color: var(--brand)">{{ healthReport.score }} / 100</div>
        </div>
        <button class="btn btn-sm btn-primary" @click="loadAll">重新扫描</button>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>等级</th><th>类别</th><th>对象</th><th>诊断说明</th></tr></thead>
          <tbody>
            <tr v-if="healthReport.issues.length === 0"><td colspan="4" style="text-align: center; color: var(--ok); padding: 20px">全部勾稽检查正常</td></tr>
            <tr v-for="(it, i) in healthReport.issues" :key="i">
              <td><span class="tag" :class="it.severity === 'high' ? 'tag-err' : 'tag-warn'">{{ it.severity }}</span></td>
              <td>{{ it.category }}</td>
              <td>{{ it.target }}</td>
              <td>{{ it.message }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 1.8 施工规划方法参数、就绪检查与 Skill 存档配置 -->
    <PlanningConfigPanel
      v-else-if="activeTab === 'planning' && settingsDraft"
      :project-id="projectId"
      :settings="settingsDraft"
      @saved="loadAll"
    />

    <!-- 外部同步与插件化天气 -->
    <div v-else-if="activeTab === 'sync' && settingsDraft?.weather" style="display: grid; gap: 14px">
      <div class="card" style="background: var(--fill-2); display: grid; gap: 10px">
        <div style="display: flex; justify-content: space-between; align-items: center">
          <strong>插件化天气适配器（Open-Meteo，默认关闭）</strong>
          <label style="font-size: 13px"><input v-model="settingsDraft.weather.enabled" type="checkbox" /> 启用天气预报与降雨缓冲</label>
        </div>
        <div class="grid-12" style="gap: 8px">
          <div class="col-3"><label class="field-label">地点标签</label><input v-model="settingsDraft.weather.cityLabel" class="input" placeholder="如：项目所在区" /></div>
          <div class="col-3"><label class="field-label">纬度 (Latitude)</label><input v-model.number="settingsDraft.weather.latitude" type="number" step="0.001" class="input" /></div>
          <div class="col-3"><label class="field-label">经度 (Longitude)</label><input v-model.number="settingsDraft.weather.longitude" type="number" step="0.001" class="input" /></div>
          <div class="col-1"><label class="field-label">阈值mm</label><input v-model.number="settingsDraft.weather.rainThresholdMm" type="number" class="input" /></div>
          <div class="col-2"><label class="field-label">预报天数</label><input v-model.number="settingsDraft.weather.forecastDays" type="number" min="1" max="16" class="input" /></div>
        </div>
        <div style="display: flex; justify-content: space-between; align-items: center">
          <span style="font-size: 12px; color: var(--muted)">{{ weatherTestMsg || '未启用时零外部请求；断网环境自动回退不报错。' }}</span>
          <div style="display: flex; gap: 8px">
            <button class="btn btn-sm" @click="testWeatherFetch">即时拉取天气预报</button>
            <button class="btn btn-sm btn-primary" @click="saveSettings">保存天气配置</button>
          </div>
        </div>
      </div>

      <div class="card stack-grid-sm" style="background: var(--fill-2)">
        <strong>外部云表格 / Webhook 同步连接器（Token AES-256-GCM 加密）</strong>
        <div class="grid-12" style="gap: 8px">
          <div class="col-3"><input v-model="newSync.name" class="input" placeholder="连接器名称" /></div>
          <div class="col-2">
            <select v-model="newSync.connectorType" class="select">
              <option value="http_json">HTTP JSON</option>
              <option value="wps_airscript">WPS AirScript</option>
            </select>
          </div>
          <div class="col-4"><input v-model="newSync.webhookUrl" class="input" placeholder="https:// 外部 Webhook 地址" /></div>
          <div class="col-3"><input v-model="newSync.token" class="input" placeholder="Bearer Token (加密存储)" /></div>
          <div class="col-3"><input v-model="newSync.sheetName" class="input" placeholder="工作表名(可选)" /></div>
          <div class="col-3">
            <select v-model="newSync.syncTarget" class="select">
              <option value="unit_progress">作业单元阶段推进</option>
              <option value="daily_report">标段每日速报</option>
              <option value="unit_issue">作业单元卡点</option>
            </select>
          </div>
          <div class="col-3">
            <select v-model="newSync.sectionId" class="select">
              <option value="">不限标段</option>
              <option v-for="s in sections" :key="s.id" :value="s.id">{{ s.code }} {{ s.name }}</option>
            </select>
          </div>
          <div class="col-3"><button class="btn btn-primary" style="width: 100%" @click="createSyncConnector">+ 添加连接器</button></div>
          <div class="col-12"><input v-model="newSync.headerMapText" class="input" placeholder='字段映射 JSON，如 {"unitCode":"编码","stage":"阶段"}' /></div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>名称</th><th>类型</th><th>目标</th><th>凭据</th><th>最近状态</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-if="!syncConnectors.length"><td colspan="6" style="text-align: center; color: var(--muted)">暂无外部同步连接器</td></tr>
              <tr v-for="c in syncConnectors" :key="c.id">
                <td><strong>{{ c.name }}</strong></td>
                <td>{{ c.connectorType }}</td>
                <td>{{ c.syncTarget }}</td>
                <td style="font-size: 12px">{{ c.hasToken ? c.tokenMasked : '无' }}</td>
                <td style="font-size: 12px">{{ c.lastSummary || '未执行' }}</td>
                <td style="display: flex; gap: 6px">
                  <button class="btn btn-sm" @click="toggleSyncConnector(c)">{{ c.enabled ? '停用' : '启用' }}</button>
                  <button class="btn btn-sm btn-primary" @click="runSyncConnector(c.id)">执行</button>
                  <button class="btn btn-sm btn-danger" @click="deleteSyncConnector(c.id)">删</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="syncLogs.length" class="table-wrap">
          <table class="data-table">
            <thead><tr><th>时间</th><th>连接器</th><th>结果</th><th>读/写</th><th>摘要</th></tr></thead>
            <tbody>
              <tr v-for="l in syncLogs.slice(0, 10)" :key="l.id">
                <td style="font-size: 12px">{{ l.createdAt.slice(0, 16) }}</td>
                <td>{{ l.connectorName }}</td>
                <td><span class="tag" :class="l.ok ? 'tag-ok' : 'tag-err'">{{ l.ok ? '成功' : '失败' }}</span></td>
                <td class="num">{{ l.rowsRead }} / {{ l.rowsApplied }}</td>
                <td style="font-size: 12px">{{ l.summary }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- 单用户权限微调弹窗 -->
    <div v-if="overrideModalUser" class="overlay-mask center" @click.self="overrideModalUser = null">
      <div class="modal-box" style="width: min(600px, 95vw)">
        <div class="modal-head"><strong>权限微调：{{ overrideModalUser.displayName }}</strong><button class="btn btn-sm" @click="overrideModalUser = null">关闭</button></div>
        <div class="modal-body table-wrap">
          <div style="font-size: 12px; color: var(--muted); margin-bottom: 8px">优先级：(角色权限 ∪ grant 开通) \ revoke 禁止；受限标段账号仍强制禁用后台管理。</div>
          <table class="data-table">
            <thead><tr><th>模块</th><th>读权限</th><th>写权限</th></tr></thead>
            <tbody>
              <tr v-for="mod in ALL_MODULE_KEYS" :key="mod">
                <td><strong>{{ mod }}</strong></td>
                <td>
                  <select v-model="overrideDraft[mod]!.read" class="select">
                    <option :value="undefined">继承角色</option>
                    <option value="grant">强制开通 (grant)</option>
                    <option value="revoke">强制禁止 (revoke)</option>
                  </select>
                </td>
                <td>
                  <select v-model="overrideDraft[mod]!.write" class="select">
                    <option :value="undefined">继承角色</option>
                    <option value="grant">强制开通 (grant)</option>
                    <option value="revoke">强制禁止 (revoke)</option>
                  </select>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="overrideModalUser = null">取消</button>
          <button class="btn btn-primary" @click="saveUserOverrides">保存覆写</button>
        </div>
      </div>
    </div>
        </div>
      </div>
    </div>
  </div>
</template>
