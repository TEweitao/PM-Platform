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
  createDefaultProjectAgentConfig,
  type ModuleKey,
  type ProjectRoleCode,
  type ProjectSettings,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import FieldConfigEditor from '../components/FieldConfigEditor.vue';
import { compressLogoToDataUrl, generateWatermarkPreviewDataUrl } from '../utils/photo-watermark';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

const activeTab = ref<'settings' | 'agent' | 'watermark' | 'members' | 'rbac' | 'clauses' | 'health'>('settings');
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
const members = ref<Array<{ id: string; userId: string; username: string; displayName: string; roleCode: ProjectRoleCode; sectionScopes: string[] }>>([]);
const allUsers = ref<Array<{ id: string; username: string; displayName: string }>>([]);
const sections = ref<Array<{ id: string; code: string; name: string }>>([]);
const rbacMatrix = ref<Record<ProjectRoleCode, Record<ModuleKey, { read: boolean; write: boolean }>> | null>(null);
const clauses = ref<Array<{ id: string; clause_no: string; title: string; content: string; penalty_standard: string }>>([]);
const healthReport = ref<{ score: number; summary: Record<string, number>; issues: Array<{ severity: string; category: string; target: string; message: string }> } | null>(null);

const newMember = reactive<{ userId: string; roleCode: ProjectRoleCode; scopeMode: 'ALL' | 'CUSTOM'; sectionIds: string[] }>({
  userId: '',
  roleCode: 'contractor_pm',
  scopeMode: 'ALL',
  sectionIds: [],
});
const newClause = reactive({ clauseNo: '', title: '', content: '', penaltyStandard: '' });

async function loadAll() {
  if (store.currentProject) {
    settingsDraft.value = structuredClone(store.currentProject.settings);
    if (!settingsDraft.value.agent) {
      settingsDraft.value.agent = createDefaultProjectAgentConfig();
    }
    if (!settingsDraft.value.watermark) {
      settingsDraft.value.watermark = createDefaultPhotoWatermarkConfig();
    }
  }
  const [mRes, uRes, sRes, pRes, cRes, hRes] = await Promise.all([
    apiRequest<typeof members.value>(`/api/v1/projects/${projectId.value}/members`),
    apiRequest<typeof allUsers.value>('/api/v1/system/users'),
    apiRequest<typeof sections.value>(`/api/v1/projects/${projectId.value}/sections`),
    apiRequest<NonNullable<typeof rbacMatrix.value>>(`/api/v1/projects/${projectId.value}/permissions`),
    apiRequest<typeof clauses.value>(`/api/v1/projects/${projectId.value}/clauses`),
    apiRequest<NonNullable<typeof healthReport.value>>(`/api/v1/projects/${projectId.value}/health/audit`),
  ]);
  members.value = mRes;
  allUsers.value = uRes;
  sections.value = sRes;
  rbacMatrix.value = pRes;
  clauses.value = cRes;
  healthReport.value = hRes;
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
    gps: '23.1291°N, 113.2644°E',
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
    body: { userId: newMember.userId, roleCode: newMember.roleCode, sectionScopes: scopes },
  });
  await loadAll();
  store.toast('成员授权已保存', 'ok');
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
  <div class="card" style="display: grid; gap: 14px">
    <div class="tabs">
      <button class="tab-btn" :class="{ active: activeTab === 'settings' }" @click="activeTab = 'settings'">字段与规则配置</button>
      <button class="tab-btn" :class="{ active: activeTab === 'agent' }" @click="activeTab = 'agent'">🤖 Agent 业务配置</button>
      <button class="tab-btn" :class="{ active: activeTab === 'watermark' }" @click="activeTab = 'watermark'">📷 照片水印配置</button>
      <button class="tab-btn" :class="{ active: activeTab === 'members' }" @click="activeTab = 'members'">成员与标段授权</button>
      <button class="tab-btn" :class="{ active: activeTab === 'rbac' }" @click="activeTab = 'rbac'">角色权限矩阵</button>
      <button class="tab-btn" :class="{ active: activeTab === 'clauses' }" @click="activeTab = 'clauses'">合同条款库</button>
      <button class="tab-btn" :class="{ active: activeTab === 'health' }" @click="activeTab = 'health'">数据健康体检</button>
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
              <option v-for="ic in WATERMARK_ICON_OPTIONS" :key="ic.id" :value="ic.id">{{ ic.emoji }} {{ ic.label }}</option>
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
          <button class="btn btn-primary" @click="saveSettings">💾 保存水印配置</button>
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
    <div v-else-if="activeTab === 'members'" style="display: grid; gap: 12px">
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
            <option v-for="(label, code) in PROJECT_ROLE_LABELS" :key="code" :value="code">{{ label }}</option>
          </select>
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
          <thead><tr><th>姓名</th><th>账号</th><th>角色</th><th>数据范围</th></tr></thead>
          <tbody>
            <tr v-for="m in members" :key="m.id">
              <td>{{ m.displayName }}</td>
              <td>{{ m.username }}</td>
              <td>{{ PROJECT_ROLE_LABELS[m.roleCode] || m.roleCode }}</td>
              <td>{{ m.sectionScopes.join(', ') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 3. RBAC 矩阵 -->
    <div v-else-if="activeTab === 'rbac' && rbacMatrix" style="display: grid; gap: 12px">
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr><th>角色</th><th v-for="mod in ALL_MODULE_KEYS" :key="mod">{{ mod }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="(perms, roleCode) in rbacMatrix" :key="roleCode">
              <td><strong>{{ PROJECT_ROLE_LABELS[roleCode as ProjectRoleCode] }}</strong></td>
              <td v-for="mod in ALL_MODULE_KEYS" :key="mod">
                <label style="font-size: 12px"><input v-model="perms[mod].read" type="checkbox" /> 读</label>
                <label style="font-size: 12px; margin-left: 4px"><input v-model="perms[mod].write" type="checkbox" /> 写</label>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div style="display: flex; justify-content: flex-end"><button class="btn btn-primary" @click="saveRbac">保存权限矩阵</button></div>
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
  </div>
</template>
