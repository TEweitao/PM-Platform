<script setup lang="ts">
/**
 * @component PlanningConfigPanel
 * @description 显性化「施工规划与 Skill 配置中心」面板：
 * 1. 4 类规划方法全部可调参数编辑 + 一键恢复出厂默认；
 * 2. 通用开工就绪约束检查工具配置（许可/图纸/卡点级别 + 自定义准入项）；
 * 3. 内置预设 Skill 与自定义 Skill 编辑器（含出厂预设存档徽章与一键恢复预设）。
 */
import { computed, onMounted, ref, watch } from 'vue';
import {
  ENGINEERING_CATEGORIES,
  PLANNING_METHODS,
  createDefaultPlanningConfig,
  createDefaultPlanningMethodParams,
  createDefaultReadinessRules,
  type PlanningMethod,
  type PlanningSkillDef,
  type ProjectPlanningConfig,
  type ProjectSettings,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import { clonePlain } from '../utils/clone';

const props = defineProps<{ projectId: string; settings: ProjectSettings }>();
const emit = defineEmits<{ (e: 'saved'): void }>();
const store = useAppStore();

const planningDraft = ref<ProjectPlanningConfig>(createDefaultPlanningConfig());
const skills = ref<PlanningSkillDef[]>([]);
const editingSkill = ref<PlanningSkillDef | null>(null);
const newCheckLabel = ref('');

function syncFromProps() {
  const def = createDefaultPlanningConfig();
  const src = props.settings.planning;
  planningDraft.value = {
    engineeringCategory: src?.engineeringCategory || def.engineeringCategory,
    defaultMethod: src?.defaultMethod || def.defaultMethod,
    defaultSkillId: src?.defaultSkillId || def.defaultSkillId,
    methodParams: {
      cpm_wbs: { ...def.methodParams!.cpm_wbs, ...(src?.methodParams?.cpm_wbs || {}) },
      flow_section: { ...def.methodParams!.flow_section, ...(src?.methodParams?.flow_section || {}) },
      parallel_batch: { ...def.methodParams!.parallel_batch, ...(src?.methodParams?.parallel_batch || {}) },
      milestone_pull: { ...def.methodParams!.milestone_pull, ...(src?.methodParams?.milestone_pull || {}) },
    },
    readinessRules: {
      ...def.readinessRules!,
      ...(src?.readinessRules || {}),
      customChecks: clonePlain(src?.readinessRules?.customChecks || def.readinessRules!.customChecks),
    },
    difficultyFactors: clonePlain(src?.difficultyFactors?.length ? src.difficultyFactors : def.difficultyFactors),
    defaultProcess: { ...def.defaultProcess, ...(src?.defaultProcess || {}) },
  };
}

async function loadSkills() {
  skills.value = await apiRequest<PlanningSkillDef[]>(`/api/v1/projects/${props.projectId}/planning/skills`);
}

onMounted(() => {
  syncFromProps();
  loadSkills();
});
watch(() => props.projectId, () => {
  syncFromProps();
  loadSkills();
});

const enabledSkillOptions = computed(() => skills.value.filter((s) => s.enabled));

function resetMethodParamsToDefault() {
  planningDraft.value.methodParams = createDefaultPlanningMethodParams();
  planningDraft.value.readinessRules = createDefaultReadinessRules();
  store.toast('已载入出厂默认参数，点击「保存全部规划配置」生效', 'info');
}

function addCustomCheck() {
  const label = newCheckLabel.value.trim();
  if (!label) return;
  planningDraft.value.readinessRules!.customChecks.push({
    key: `chk_${Date.now().toString(36)}`,
    label,
    required: false,
  });
  newCheckLabel.value = '';
}

function removeCustomCheck(idx: number) {
  planningDraft.value.readinessRules!.customChecks.splice(idx, 1);
}

async function savePlanningSettings() {
  try {
    const nextSettings = clonePlain(props.settings);
    nextSettings.planning = clonePlain(planningDraft.value);
    await apiRequest(`/api/v1/projects/${props.projectId}/settings`, {
      method: 'PATCH',
      body: { settings: nextSettings },
    });
    if (store.currentProject) store.currentProject.settings = nextSettings;
    store.toast('规划方法参数与就绪检查规则已保存生效', 'ok');
    emit('saved');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function openSkillEditor(s: PlanningSkillDef) {
  editingSkill.value = clonePlain(s);
}

function createNewCustomSkill() {
  editingSkill.value = {
    id: `custom_${Date.now().toString(36)}`,
    name: '自定义工程规划 Skill',
    description: '适用于本项目特定工艺流程的规划方法',
    method: planningDraft.value.defaultMethod || 'cpm_wbs',
    engineeringCategories: [planningDraft.value.engineeringCategory || 'general'],
    triggerHint: '',
    systemPrompt: '你是本项目的施工计划专家。请依据项目清单与作业单元输出结构化 WBS 工序网络并提示关键风险。',
    defaultPhases: [
      { key: 'prep', name: '开工准备', weightPct: 15, depType: 'FS', lagDays: 0, note: '' },
      { key: 'exec', name: '主体实施', weightPct: 70, depType: 'FS', lagDays: 0, note: '' },
      { key: 'accept', name: '验收归档', weightPct: 15, depType: 'FS', lagDays: 0, note: '' },
    ],
    riskChecklist: ['前置审批与资源保障风险'],
    defaultParams: {},
    isBuiltin: false,
    enabled: true,
  };
}

function cloneSkill(s: PlanningSkillDef) {
  editingSkill.value = {
    ...clonePlain(s),
    id: `custom_${Date.now().toString(36)}`,
    name: `${s.name}（克隆）`,
    isBuiltin: false,
    isCustomized: true,
  };
}

function addPhaseRow() {
  if (!editingSkill.value) return;
  editingSkill.value.defaultPhases.push({
    key: `ph_${Date.now().toString(36)}`,
    name: '新工序阶段',
    weightPct: 10,
    depType: 'FS',
    lagDays: 0,
    note: '',
  });
}

async function saveEditingSkill() {
  if (!editingSkill.value) return;
  try {
    await apiRequest(`/api/v1/projects/${props.projectId}/planning/skills`, {
      method: 'POST',
      body: editingSkill.value,
    });
    editingSkill.value = null;
    await loadSkills();
    store.toast('规划 Skill 已保存生效', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function resetBuiltinSkill(skillId: string) {
  try {
    await apiRequest(`/api/v1/projects/${props.projectId}/planning/skills/${skillId}/reset`, { method: 'POST' });
    await loadSkills();
    store.toast('已恢复为不可变出厂预设存档', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function deleteCustomSkill(skillId: string) {
  try {
    await apiRequest(`/api/v1/projects/${props.projectId}/planning/skills/${skillId}`, { method: 'DELETE' });
    await loadSkills();
    store.toast('自定义 Skill 已删除', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function getMethodLabel(m: PlanningMethod) {
  return PLANNING_METHODS.find((x) => x.key === m)?.label || m;
}
</script>

<template>
  <div style="display: grid; gap: 16px">
    <!-- 区块 A: 默认工程类型、方法与 4 类方法全部可调参数 -->
    <div class="card" style="background: var(--fill-2); display: grid; gap: 12px">
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px">
        <div>
          <strong style="font-size: 14px">一、默认工程大类与规划方法参数配置</strong>
          <div style="font-size: 12px; color: var(--muted)">所有预设方法与工具的可调参数均显性化在此，修改后实时影响 AI 规划师与确定性排期引擎</div>
        </div>
        <div style="display: flex; gap: 8px">
          <button class="btn btn-sm" @click="resetMethodParamsToDefault">恢复出厂默认</button>
          <button class="btn btn-sm btn-primary" @click="savePlanningSettings">保存规划配置</button>
        </div>
      </div>

      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px">
        <div style="min-width: 0">
          <label class="field-label">默认工程大类</label>
          <select v-model="planningDraft.engineeringCategory" class="select">
            <option v-for="c in ENGINEERING_CATEGORIES" :key="c.key" :value="c.key">{{ c.label }}</option>
          </select>
        </div>
        <div style="min-width: 0">
          <label class="field-label">默认规划方法</label>
          <select v-model="planningDraft.defaultMethod" class="select">
            <option v-for="m in PLANNING_METHODS" :key="m.key" :value="m.key">{{ m.label }}</option>
          </select>
        </div>
        <div style="min-width: 0">
          <label class="field-label">默认规划 Skill</label>
          <select v-model="planningDraft.defaultSkillId" class="select">
            <option v-for="s in enabledSkillOptions" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </div>
      </div>

      <div v-if="planningDraft.methodParams" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 12px">
        <div v-for="m in PLANNING_METHODS" :key="m.key" class="card" style="background: var(--bg); display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px">
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap">
            <strong style="font-size: 13px">{{ m.label }}</strong>
            <span class="tag tag-info">{{ m.badge }}</span>
          </div>
          <div style="font-size: 11px; color: var(--muted)">{{ m.desc }}</div>
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px">
            <div v-for="pm in m.paramsMeta" :key="pm.key" style="min-width: 0">
              <label class="field-label" :title="pm.desc">{{ pm.label }}<span v-if="pm.unit"> ({{ pm.unit }})</span></label>
              <input
                v-if="pm.type === 'number'"
                v-model.number="(planningDraft.methodParams[m.key] as any)[pm.key]"
                type="number"
                :min="pm.min"
                :max="pm.max"
                :step="pm.step"
                class="input"
              />
              <input
                v-else-if="pm.type === 'date'"
                v-model="(planningDraft.methodParams[m.key] as any)[pm.key]"
                type="date"
                class="input"
              />
              <select
                v-else-if="pm.type === 'select'"
                v-model="(planningDraft.methodParams[m.key] as any)[pm.key]"
                class="select"
              >
                <option v-for="opt in pm.options || []" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
              </select>
              <label v-else style="display: flex; align-items: center; gap: 6px; font-size: 12px; padding-top: 6px">
                <input v-model="(planningDraft.methodParams[m.key] as any)[pm.key]" type="checkbox" /> 启用
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 区块 B: 通用开工就绪度检查规则配置 -->
    <div v-if="planningDraft.readinessRules" class="card" style="background: var(--fill-2); display: grid; gap: 10px">
      <strong style="font-size: 14px">二、通用开工就绪约束检查工具配置（替代硬编码许可冻结）</strong>
      <div class="grid-12" style="gap: 10px">
        <div class="col-4 card" style="background: var(--bg); display: flex; justify-content: space-between; align-items: center">
          <label style="font-size: 13px"><input v-model="planningDraft.readinessRules.checkPermits" type="checkbox" /> 检查有效审批许可</label>
          <select v-model="planningDraft.readinessRules.permitSeverity" class="select" style="width: 90px">
            <option value="warn">预警</option><option value="block">阻滞</option>
          </select>
        </div>
        <div class="col-4 card" style="background: var(--bg); display: flex; justify-content: space-between; align-items: center">
          <label style="font-size: 13px"><input v-model="planningDraft.readinessRules.checkDrawings" type="checkbox" /> 检查图纸到位</label>
          <select v-model="planningDraft.readinessRules.drawingSeverity" class="select" style="width: 90px">
            <option value="warn">预警</option><option value="block">阻滞</option>
          </select>
        </div>
        <div class="col-4 card" style="background: var(--bg); display: flex; justify-content: space-between; align-items: center">
          <label style="font-size: 13px"><input v-model="planningDraft.readinessRules.checkCriticalIssues" type="checkbox" /> 检查高危卡点清零</label>
          <select v-model="planningDraft.readinessRules.issueSeverity" class="select" style="width: 90px">
            <option value="warn">预警</option><option value="block">阻滞</option>
          </select>
        </div>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center">
        <input v-model="newCheckLabel" class="input" style="max-width: 300px" placeholder="新增自定义准入项，如：甲供材到货" />
        <button class="btn btn-sm" @click="addCustomCheck">+ 添加准入检查项</button>
      </div>
      <div style="display: flex; flex-wrap: wrap; gap: 8px">
        <div v-for="(cc, i) in planningDraft.readinessRules.customChecks" :key="cc.key" class="tag tag-info" style="display: flex; gap: 6px; align-items: center">
          <span>{{ cc.label }}</span>
          <label style="font-size: 11px"><input v-model="cc.required" type="checkbox" /> 必查</label>
          <a href="javascript:void(0)" style="color: var(--err)" @click="removeCustomCheck(i)">×</a>
        </div>
      </div>
    </div>

    <!-- 区块 C: 规划 Skill 管理与出厂预设存档恢复 -->
    <div class="card" style="background: var(--fill-2); display: grid; gap: 10px">
      <div style="display: flex; justify-content: space-between; align-items: center">
        <div>
          <strong style="font-size: 14px">三、规划方法 Skill 库与出厂预设存档</strong>
          <div style="font-size: 12px; color: var(--muted)">内置 Skill 支持自定义编辑与停用，原始出厂版本永久存档可随时一键恢复</div>
        </div>
        <button class="btn btn-sm btn-primary" @click="createNewCustomSkill">+ 新建自定义 Skill</button>
      </div>
      <div class="table-wrap">
        <table class="data-table" style="background: var(--bg)">
          <thead><tr><th>Skill 名称</th><th>绑定方法</th><th>来源 / 状态</th><th>默认阶段数</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="s in skills" :key="s.id">
              <td>
                <strong>{{ s.name }}</strong>
                <div style="font-size: 11px; color: var(--muted)">{{ s.description }}</div>
              </td>
              <td style="font-size: 12px">{{ getMethodLabel(s.method) }}</td>
              <td>
                <span class="tag" :class="s.isBuiltin ? (s.isCustomized ? 'tag-warn' : 'tag-info') : 'tag-ok'">
                  {{ s.isBuiltin ? (s.isCustomized ? '内置 · 已修改' : '内置预设') : '自定义' }}
                </span>
                <span v-if="!s.enabled" class="tag tag-err" style="margin-left: 4px">已停用</span>
              </td>
              <td class="num">{{ s.defaultPhases.length }}</td>
              <td style="display: flex; gap: 6px; flex-wrap: wrap">
                <button class="btn btn-sm" @click="openSkillEditor(s)">编辑</button>
                <button class="btn btn-sm" @click="cloneSkill(s)">克隆</button>
                <button v-if="s.isBuiltin && s.isCustomized" class="btn btn-sm" @click="resetBuiltinSkill(s.id)">恢复预设</button>
                <button v-if="!s.isBuiltin" class="btn btn-sm btn-danger" @click="deleteCustomSkill(s.id)">删</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Skill 编辑器弹窗 -->
    <div v-if="editingSkill" class="overlay-mask center" @click.self="editingSkill = null">
      <div class="modal-box" style="width: min(820px, 96vw)">
        <div class="modal-head">
          <strong>编辑规划 Skill：{{ editingSkill.name }}</strong>
          <button class="btn btn-sm" @click="editingSkill = null">关闭</button>
        </div>
        <div class="modal-body" style="display: grid; gap: 10px">
          <div class="grid-12" style="gap: 8px">
            <div class="col-5"><label class="field-label">Skill 名称 *</label><input v-model="editingSkill.name" class="input" /></div>
            <div class="col-4">
              <label class="field-label">关联规划方法</label>
              <select v-model="editingSkill.method" class="select">
                <option v-for="m in PLANNING_METHODS" :key="m.key" :value="m.key">{{ m.label }}</option>
              </select>
            </div>
            <div class="col-3" style="display: flex; align-items: end; padding-bottom: 6px">
              <label style="font-size: 13px"><input v-model="editingSkill.enabled" type="checkbox" /> 启用此 Skill</label>
            </div>
            <div class="col-12"><label class="field-label">适用说明</label><input v-model="editingSkill.description" class="input" /></div>
            <div class="col-12">
              <label class="field-label">AI 规划师 System Prompt（指导大模型按该工程方法编排工序）</label>
              <textarea v-model="editingSkill.systemPrompt" class="textarea" rows="4" />
            </div>
          </div>
          <div>
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px">
              <strong style="font-size: 13px">默认阶段模板（本地确定性引擎与 AI 参考骨架）</strong>
              <button class="btn btn-sm" @click="addPhaseRow">+ 添加阶段</button>
            </div>
            <div v-for="(ph, idx) in editingSkill.defaultPhases" :key="idx" style="display: grid; grid-template-columns: 2fr 0.7fr 0.7fr 0.7fr auto; gap: 6px; margin-bottom: 6px">
              <input v-model="ph.name" class="input" placeholder="阶段名称" />
              <input v-model.number="ph.weightPct" type="number" class="input" placeholder="占比%" />
              <select v-model="ph.depType" class="select"><option value="FS">FS</option><option value="SS">SS</option></select>
              <input v-model.number="ph.lagDays" type="number" class="input" placeholder="搭接天" />
              <button class="btn btn-sm btn-danger" @click="editingSkill.defaultPhases.splice(idx, 1)">删</button>
            </div>
          </div>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="editingSkill = null">取消</button>
          <button class="btn btn-primary" @click="saveEditingSkill">保存 Skill</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.card :deep(.input),
.card :deep(.select) {
  width: 100%;
}
.grid-12 > .card.col-6 {
  box-shadow: none;
}
</style>
