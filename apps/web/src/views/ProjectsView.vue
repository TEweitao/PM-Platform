<script setup lang="ts">
/**
 * @view ProjectsView
 * @description 多项目门户与空白状态 4 步建项向导：
 * 步骤 1：项目基本信息、业务术语（作业单元/标段称呼）
 * 步骤 2：作业单元与工程量清单自定义扩展字段配置
 * 步骤 3：结算三比例与里程碑刻度规则
 * 步骤 4：初始标段划分（可跳过，进入后补充）
 */
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { createDefaultProjectSettings } from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import FieldConfigEditor from '../components/FieldConfigEditor.vue';

const store = useAppStore();
const router = useRouter();
const showWizard = ref(false);
const step = ref(1);
const creating = ref(false);

const defaults = createDefaultProjectSettings();
const form = reactive({
  code: '',
  name: '',
  ownerOrg: '',
  projectType: '通用工程项目',
  description: '',
  plannedStartDate: '',
  plannedEndDate: '',
  qualityStandard: '合格',
  warrantyPeriod: '2年',
  unitLabel: defaults.unitLabel,
  sectionLabel: defaults.sectionLabel,
  boqCoreLabels: { ...defaults.boqCoreLabels },
  unitFields: [...defaults.unitFields],
  boqFields: [...defaults.boqFields],
  advancePercent: 30,
  progressPayPercent: 70,
  deductionPercent: 50,
  milestoneText: '25, 50, 75, 100',
  sections: [{ code: 'S01', name: '一标段', sectionType: '施工', contractor: '', contractAmount: 0, provisionalSum: 0 }],
});

onMounted(() => {
  store.loadProjects();
});

function openWizard() {
  step.value = 1;
  showWizard.value = true;
}

function addSectionRow() {
  const n = form.sections.length + 1;
  form.sections.push({
    code: `S0${n}`,
    name: `${n}标段`,
    sectionType: '施工',
    contractor: '',
    contractAmount: 0,
    provisionalSum: 0,
  });
}

async function createProject() {
  if (!form.code.trim() || !form.name.trim()) {
    store.toast('请填写项目编号与项目名称', 'warn');
    step.value = 1;
    return;
  }
  creating.value = true;
  try {
    const milestonePercents = form.milestoneText
      .split(/[,，\s]+/)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0 && n <= 100);

    const res = await apiRequest<{ id: string }>('/api/v1/projects', {
      method: 'POST',
      body: {
        code: form.code.trim(),
        name: form.name.trim(),
        ownerOrg: form.ownerOrg,
        projectType: form.projectType,
        description: form.description,
        plannedStartDate: form.plannedStartDate,
        plannedEndDate: form.plannedEndDate,
        qualityStandard: form.qualityStandard,
        warrantyPeriod: form.warrantyPeriod,
        settings: {
          unitLabel: form.unitLabel || '作业单元',
          sectionLabel: form.sectionLabel || '标段',
          boqCoreLabels: form.boqCoreLabels,
          unitFields: form.unitFields,
          boqFields: form.boqFields,
          settlementRates: {
            advanceRate: form.advancePercent / 100,
            progressPayRate: form.progressPayPercent / 100,
            deductionRate: form.deductionPercent / 100,
          },
          milestonePercents: milestonePercents.length > 0 ? milestonePercents : [25, 50, 75, 100],
        },
        initialSections: form.sections.filter((s) => s.code.trim() && s.name.trim()),
      },
    });
    showWizard.value = false;
    await store.loadProjects();
    store.toast('项目创建成功！', 'ok');
    router.push(`/p/${res.id}/dashboard`);
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    creating.value = false;
  }
}

const seedingDemo = ref(false);

async function loadDemoProject(refresh = false) {
  seedingDemo.value = true;
  try {
    const res = await apiRequest<{ id: string; alreadyExists: boolean; refreshedModules?: string[] }>('/api/v1/projects/demo-seed', {
      method: 'POST',
      body: { refresh },
    });
    await store.loadProjects();
    if (res.alreadyExists && refresh) {
      const cnt = res.refreshedModules?.length || 0;
      store.toast(cnt > 0 ? `已为教学示例项目补齐 ${cnt} 个新模块数据！` : '教学示例项目已是最新完整数据', 'ok');
    } else {
      store.toast(res.alreadyExists ? '教学示例项目已存在，正在为您进入...' : '教学示例项目已生成！', 'ok');
    }
    router.push(`/p/${res.id}/dashboard`);
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    seedingDemo.value = false;
  }
}
</script>

<template>
  <div class="page-wrap">
    <div class="page-head">
      <div>
        <h2 class="page-title">项目门户</h2>
        <div class="page-sub">多项目独立隔离空间，支持空白创建自定义字段项目或一键加载教学示例</div>
      </div>
      <div class="toolbar-row">
        <button class="btn" :disabled="seedingDemo" @click="loadDemoProject(false)">
          {{ seedingDemo ? '正在加载...' : '加载教学示例' }}
        </button>
        <button
          v-if="store.projects.some((p) => p.code === 'DEMO-2026-01')"
          class="btn"
          :disabled="seedingDemo"
          @click="loadDemoProject(true)"
        >
          补齐示例数据
        </button>
        <button class="btn btn-primary" @click="openWizard">新建工程项目</button>
      </div>
    </div>

    <!-- 空白状态引导 -->
    <div v-if="store.projects.length === 0" class="card" style="text-align: center; padding: 56px 20px">
      <h3 style="margin: 0 0 6px; font-size: 16px">当前暂无工程项目</h3>
      <p style="margin: 0 0 20px; color: var(--muted); font-size: 13px">
        您可以从空白状态通过 4 步向导创建新项目，或一键加载内置通用教学示例项目体验全流程。
      </p>
      <div style="display: flex; gap: 10px; justify-content: center; flex-wrap: wrap">
        <button class="btn" :disabled="seedingDemo" @click="loadDemoProject(false)">
          {{ seedingDemo ? '正在加载...' : '加载教学示例' }}
        </button>
        <button class="btn btn-primary" @click="openWizard">立即新建第一个项目</button>
      </div>
    </div>

    <!-- 项目卡片列表 -->
    <div v-else class="grid-12">
      <div v-for="p in store.projects" :key="p.id" class="card col-4" style="display: grid; gap: 10px">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px">
          <div>
            <span class="tag tag-info">{{ p.code }}</span>
            <h3 style="margin: 8px 0 2px; font-size: 16px">{{ p.name }}</h3>
            <div style="font-size: 12px; color: var(--muted)">{{ p.ownerOrg || '未填写建设单位' }} · {{ p.projectType }}</div>
          </div>
          <span class="tag tag-ok">{{ p.status === 'active' ? '进行中' : p.status }}</span>
        </div>

        <div style="display: flex; gap: 16px; font-size: 13px; color: var(--text-2); padding: 8px 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line)">
          <span>{{ p.settings.sectionLabel || '标段' }}数：<strong class="num">{{ p.sectionCount }}</strong></span>
          <span>{{ p.settings.unitLabel || '单元' }}数：<strong class="num">{{ p.unitCount }}</strong></span>
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <button class="btn btn-sm" @click="router.push(`/p/${p.id}/boq`)">清单与导入</button>
          <button class="btn btn-sm btn-primary" @click="router.push(`/p/${p.id}/dashboard`)">进入工作台</button>
        </div>
      </div>
    </div>

    <!-- 4 步空白新建项目向导 -->
    <div v-if="showWizard" class="overlay-mask center" @click.self="showWizard = false">
      <div class="modal-box" style="width: min(860px, 100%)">
        <div class="modal-head">
          <strong>新建工程项目向导（步骤 {{ step }} / 4）</strong>
          <button class="btn btn-sm" @click="showWizard = false">关闭</button>
        </div>

        <div class="modal-body" style="display: grid; gap: 14px">
          <div class="tabs">
            <button class="tab-btn" :class="{ active: step === 1 }" @click="step = 1">1. 基本信息与术语</button>
            <button class="tab-btn" :class="{ active: step === 2 }" @click="step = 2">2. 单元与清单字段配置</button>
            <button class="tab-btn" :class="{ active: step === 3 }" @click="step = 3">3. 结算与里程碑规则</button>
            <button class="tab-btn" :class="{ active: step === 4 }" @click="step = 4">4. 初始标段划分</button>
          </div>

          <!-- Step 1 -->
          <div v-if="step === 1" class="grid-12" style="gap: 12px">
            <div class="col-4">
              <label class="field-label">项目编号 *</label>
              <input v-model="form.code" class="input" placeholder="如：PRJ-2026-01" />
            </div>
            <div class="col-8">
              <label class="field-label">项目名称 *</label>
              <input v-model="form.name" class="input" placeholder="输入工程项目全称" />
            </div>
            <div class="col-6">
              <label class="field-label">建设/业主单位</label>
              <input v-model="form.ownerOrg" class="input" />
            </div>
            <div class="col-6">
              <label class="field-label">工程类型</label>
              <input v-model="form.projectType" class="input" placeholder="如：房建 / 市政 / 机电 / 弱电" />
            </div>
            <div class="col-6">
              <label class="field-label">作业单元称呼（按行业自定义）</label>
              <input v-model="form.unitLabel" class="input" placeholder="如：楼栋 / 桩号段 / 机房 / 点位" />
            </div>
            <div class="col-6">
              <label class="field-label">分包/分区称呼</label>
              <input v-model="form.sectionLabel" class="input" placeholder="如：标段 / 分包 / 片区" />
            </div>
            <div class="col-6">
              <label class="field-label">计划开工日期</label>
              <input v-model="form.plannedStartDate" type="date" class="input" />
            </div>
            <div class="col-6">
              <label class="field-label">计划竣工日期</label>
              <input v-model="form.plannedEndDate" type="date" class="input" />
            </div>
          </div>

          <!-- Step 2 -->
          <div v-if="step === 2" style="display: grid; gap: 14px">
            <div class="card" style="background: var(--fill-2)">
              <h4 class="card-title" style="margin-bottom: 10px">清单核心字段表头自定义（适配不同造价表格习惯）</h4>
              <div class="grid-12" style="gap: 8px">
                <div class="col-4"><label class="field-label">编码列名称</label><input v-model="form.boqCoreLabels.code" class="input" /></div>
                <div class="col-4"><label class="field-label">专业/分部列名称</label><input v-model="form.boqCoreLabels.category" class="input" /></div>
                <div class="col-4"><label class="field-label">清单项列名称</label><input v-model="form.boqCoreLabels.name" class="input" /></div>
                <div class="col-4"><label class="field-label">规格特征列名称</label><input v-model="form.boqCoreLabels.spec" class="input" /></div>
                <div class="col-4"><label class="field-label">单位列名称</label><input v-model="form.boqCoreLabels.unit" class="input" /></div>
                <div class="col-4"><label class="field-label">单价列名称</label><input v-model="form.boqCoreLabels.unitPrice" class="input" /></div>
              </div>
            </div>
            <FieldConfigEditor v-model="form.boqFields" title="工程量清单扩展字段配置" />
            <FieldConfigEditor v-model="form.unitFields" :title="`${form.unitLabel || '作业单元'}扩展字段配置`" />
          </div>

          <!-- Step 3 -->
          <div v-if="step === 3" class="grid-12" style="gap: 12px">
            <div class="col-4">
              <label class="field-label">预付款比例（%）</label>
              <input v-model.number="form.advancePercent" type="number" min="0" max="100" class="input" />
            </div>
            <div class="col-4">
              <label class="field-label">进度款支付比例（%）</label>
              <input v-model.number="form.progressPayPercent" type="number" min="0" max="100" class="input" />
            </div>
            <div class="col-4">
              <label class="field-label">每期预付款抵扣比例（%）</label>
              <input v-model.number="form.deductionPercent" type="number" min="0" max="100" class="input" />
            </div>
            <div class="col-12">
              <label class="field-label">里程碑考核百分比刻度（逗号分隔）</label>
              <input v-model="form.milestoneText" class="input" placeholder="25, 50, 75, 100" />
            </div>
          </div>

          <!-- Step 4 -->
          <div v-if="step === 4" style="display: grid; gap: 10px">
            <div style="display: flex; justify-content: space-between; align-items: center">
              <span style="font-size: 13px; color: var(--text-2)">可先添加主要施工/监理标段，也可以清空跳过、后续在后台随时补充。</span>
              <button type="button" class="btn btn-sm" @click="addSectionRow">+ 新增标段行</button>
            </div>
            <div
              v-for="(s, idx) in form.sections"
              :key="idx"
              class="grid-12"
              style="gap: 8px; padding: 10px; border: 1px solid var(--line); border-radius: 8px; align-items: end"
            >
              <div class="col-3"><label class="field-label">编码</label><input v-model="s.code" class="input" /></div>
              <div class="col-3"><label class="field-label">名称</label><input v-model="s.name" class="input" /></div>
              <div class="col-3"><label class="field-label">中标单位</label><input v-model="s.contractor" class="input" /></div>
              <div class="col-3"><label class="field-label">合同价(元)</label><input v-model.number="s.contractAmount" type="number" class="input" /></div>
            </div>
          </div>
        </div>

        <div class="modal-foot">
          <button v-if="step > 1" class="btn" @click="step -= 1">上一步</button>
          <button v-if="step < 4" class="btn btn-primary" @click="step += 1">下一步</button>
          <button v-else class="btn btn-primary" :disabled="creating" @click="createProject">
            {{ creating ? '创建中...' : '完成创建并进入工作台' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
