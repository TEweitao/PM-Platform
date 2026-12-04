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
  createDefaultProjectAgentConfig,
  type ModuleKey,
  type ProjectRoleCode,
  type ProjectSettings,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import FieldConfigEditor from '../components/FieldConfigEditor.vue';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

const activeTab = ref<'settings' | 'agent' | 'members' | 'rbac' | 'clauses' | 'health'>('settings');
const settingsDraft = ref<ProjectSettings | null>(null);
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
