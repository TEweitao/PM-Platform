<script setup lang="ts">
/**
 * @view BoqView
 * @description 作业单元与工程量清单管理：支持自定义字段动态列展示与筛选、动态 Excel 模板与智能列映射导入、
 * 全屏图纸查看器、批量图纸 ZIP 打包导出以及标段×清单基线汇总。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import type { ProjectSettings } from '@pmp/shared';
import { apiRequest, apiUpload, authorizedUrl } from '../api/client';
import { useAppStore } from '../stores/app';
import ExcelImportModal from '../components/ExcelImportModal.vue';
import FieldConfigEditor from '../components/FieldConfigEditor.vue';
import ImageViewer, { type ViewerMediaItem } from '../components/ImageViewer.vue';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));
const settings = computed<ProjectSettings>(() => store.currentProject?.settings || ({} as ProjectSettings));

const activeTab = ref<'units' | 'boq' | 'baselines'>('units');
const sections = ref<Array<{ id: string; code: string; name: string }>>([]);
const units = ref<Array<Record<string, unknown>>>([]);
const boqItems = ref<Array<Record<string, unknown>>>([]);
const baselines = ref<Array<Record<string, unknown>>>([]);

const filters = reactive({ sectionId: '', stage: '', keyword: '' });
const selectedIds = ref<string[]>([]);

// 导入与字段配置弹窗
const importTarget = ref<'units' | 'boq' | 'unit_quantities' | null>(null);
const showFieldConfig = ref(false);
const draftSettings = ref<ProjectSettings | null>(null);

// 单点详情抽屉 & 图纸查看器
const detailUnit = ref<Record<string, unknown> | null>(null);
const detailQty = ref<Array<Record<string, unknown>>>([]);
const detailDrawings = ref<Array<{ id: string; file_name: string; mime_type: string }>>([]);
const viewerItems = ref<ViewerMediaItem[] | null>(null);
const viewerIdx = ref(0);

// 新增作业单元/清单弹窗
const showNewUnit = ref(false);
const newUnit = reactive({ code: '', name: '', sectionId: '', region: '', drawingNo: '', estimatedAmount: 0, extraFields: {} as Record<string, unknown> });

async function loadData() {
  const qs = new URLSearchParams();
  if (filters.sectionId) qs.set('sectionId', filters.sectionId);
  if (filters.stage) qs.set('stage', filters.stage);
  if (filters.keyword) qs.set('keyword', filters.keyword);

  const [secRes, unitRes, boqRes, blRes] = await Promise.all([
    apiRequest<Array<{ id: string; code: string; name: string }>>(`/api/v1/projects/${projectId.value}/sections`),
    apiRequest<Array<Record<string, unknown>>>(`/api/v1/projects/${projectId.value}/work-units?${qs.toString()}`),
    apiRequest<Array<Record<string, unknown>>>(`/api/v1/projects/${projectId.value}/boq-items`),
    apiRequest<Array<Record<string, unknown>>>(`/api/v1/projects/${projectId.value}/boq-baselines`),
  ]);
  sections.value = secRes;
  units.value = unitRes;
  boqItems.value = boqRes;
  baselines.value = blRes;
}

onMounted(loadData);
watch(projectId, loadData);

function toggleSelectAll(e: Event) {
  const checked = (e.target as HTMLInputElement).checked;
  selectedIds.value = checked ? units.value.map((u) => String(u.id)) : [];
}

async function openDetail(u: Record<string, unknown>) {
  const res = await apiRequest<{
    unit: Record<string, unknown>;
    quantities: Array<Record<string, unknown>>;
    drawings: Array<{ id: string; file_name: string; mime_type: string }>;
  }>(`/api/v1/projects/${projectId.value}/work-units/${u.id}/detail`);
  detailUnit.value = res.unit;
  detailQty.value = res.quantities;
  detailDrawings.value = res.drawings;
}

async function uploadDrawing(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file || !detailUnit.value) return;
  try {
    await apiUpload(
      `/api/v1/projects/${projectId.value}/attachments?bizType=drawing&bizId=${detailUnit.value.id}`,
      file,
    );
    store.toast('图纸上传成功', 'ok');
    await openDetail(detailUnit.value);
    await loadData();
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function openViewer(idx: number) {
  viewerItems.value = detailDrawings.value.map((d) => ({
    id: d.id,
    fileName: d.file_name,
    mimeType: d.mime_type,
    url: authorizedUrl(`/api/v1/projects/${projectId.value}/attachments/${d.id}/download`),
  }));
  viewerIdx.value = idx;
}

async function exportZip() {
  if (!selectedIds.value.length) return store.toast('请先勾选作业单元', 'warn');
  try {
    const res = await fetch(`/api/v1/projects/${projectId.value}/attachments/export-zip`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${localStorage.getItem('pmp_jwt_token') || ''}`,
      },
      body: JSON.stringify({ unitIds: selectedIds.value }),
    });
    if (!res.ok) throw new Error('导出失败');
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'drawings_bundle.zip';
    a.click();
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function openFieldConfigModal() {
  draftSettings.value = structuredClone(settings.value);
  showFieldConfig.value = true;
}

async function saveFieldConfig() {
  if (!draftSettings.value) return;
  try {
    const res = await apiRequest<{ settings: ProjectSettings }>(`/api/v1/projects/${projectId.value}/settings`, {
      method: 'PATCH',
      body: { settings: draftSettings.value },
    });
    if (store.currentProject) store.currentProject.settings = res.settings;
    showFieldConfig.value = false;
    store.toast('字段配置已保存并即时生效', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function saveNewUnit() {
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/work-units`, {
      method: 'POST',
      body: newUnit,
    });
    showNewUnit.value = false;
    newUnit.code = '';
    newUnit.name = '';
    await loadData();
    store.toast('保存成功', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}
</script>

<template>
  <div style="display: grid; gap: 16px">
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">{{ settings.unitLabel || '作业单元' }}与工程量清单管理</h3>
          <div style="font-size: 12px; color: var(--muted)">支持自定义扩展字段、动态 Excel 示例导出与列映射批量导入</div>
        </div>
        <div v-if="store.canWrite('boq')" style="display: flex; gap: 8px; flex-wrap: wrap">
          <button v-if="store.canWrite('admin')" class="btn btn-sm" @click="openFieldConfigModal">⚙️ 字段配置</button>
          <button class="btn btn-sm" @click="importTarget = 'boq'">导入清单字典</button>
          <button class="btn btn-sm" @click="importTarget = 'units'">导入{{ settings.unitLabel || '单元' }}</button>
          <button class="btn btn-sm btn-primary" @click="importTarget = 'unit_quantities'">导入单元工程量</button>
        </div>
      </div>

      <div class="tabs">
        <button class="tab-btn" :class="{ active: activeTab === 'units' }" @click="activeTab = 'units'">
          {{ settings.unitLabel || '作业单元' }}列表 ({{ units.length }})
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'boq' }" @click="activeTab = 'boq'">
          清单字典 ({{ boqItems.length }})
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'baselines' }" @click="activeTab = 'baselines'">
          {{ settings.sectionLabel || '标段' }}×清单汇总 ({{ baselines.length }})
        </button>
      </div>

      <!-- Tab 1: 作业单元 -->
      <div v-if="activeTab === 'units'" style="display: grid; gap: 12px">
        <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
          <input v-model="filters.keyword" class="input" style="max-width: 240px" placeholder="编码/名称关键字..." @keyup.enter="loadData" />
          <select v-model="filters.sectionId" class="select" style="max-width: 180px" @change="loadData">
            <option value="">全部{{ settings.sectionLabel || '标段' }}</option>
            <option v-for="s in sections" :key="s.id" :value="s.id">{{ s.code }} {{ s.name }}</option>
          </select>
          <select v-model="filters.stage" class="select" style="max-width: 150px" @change="loadData">
            <option value="">全部阶段</option>
            <option v-for="st in settings.stageConfig?.stages || []" :key="st" :value="st">{{ st }}</option>
          </select>
          <button class="btn btn-sm btn-primary" @click="loadData">查询</button>
          <button v-if="store.canWrite('boq')" class="btn btn-sm" @click="showNewUnit = true">+ 新增{{ settings.unitLabel || '单元' }}</button>
          <button class="btn btn-sm" @click="exportZip">📦 打包导出所选图纸 ({{ selectedIds.length }})</button>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th><input type="checkbox" @change="toggleSelectAll" /></th>
                <th>编码</th>
                <th>名称</th>
                <th>{{ settings.sectionLabel || '标段' }}</th>
                <th>区域</th>
                <th>阶段</th>
                <th v-for="cf in (settings.unitFields || []).filter((x) => x.showInTable)" :key="cf.key">{{ cf.label }}</th>
                <th>估算金额(元)</th>
                <th>图纸</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="units.length === 0">
                <td colspan="12" style="text-align: center; color: var(--muted); padding: 24px">暂无数据，可点击右上角“导入”或“新增”</td>
              </tr>
              <tr v-for="u in units" :key="String(u.id)">
                <td><input v-model="selectedIds" type="checkbox" :value="String(u.id)" /></td>
                <td><strong>{{ u.code }}</strong></td>
                <td>{{ u.name }}</td>
                <td>{{ u.sectionCode || '—' }}</td>
                <td>{{ u.region || '—' }}</td>
                <td><span class="tag tag-info">{{ u.currentStage }}</span></td>
                <td v-for="cf in (settings.unitFields || []).filter((x) => x.showInTable)" :key="cf.key">
                  {{ (u.extraFields as Record<string, unknown>)?.[cf.key] ?? '—' }}
                </td>
                <td class="num">{{ Number(u.estimatedAmount || 0).toLocaleString('zh-CN') }}</td>
                <td class="num">{{ u.drawingCount }}</td>
                <td><button class="btn btn-sm" @click="openDetail(u)">详情/图纸</button></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Tab 2: 清单字典 -->
      <div v-else-if="activeTab === 'boq'" class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>{{ settings.boqCoreLabels?.code || '清单编码' }}</th>
              <th>{{ settings.boqCoreLabels?.category || '类别' }}</th>
              <th>{{ settings.boqCoreLabels?.name || '名称' }}</th>
              <th>{{ settings.boqCoreLabels?.spec || '规格' }}</th>
              <th>{{ settings.boqCoreLabels?.unit || '单位' }}</th>
              <th>{{ settings.boqCoreLabels?.unitPrice || '单价' }}</th>
              <th v-for="cf in (settings.boqFields || []).filter((x) => x.showInTable)" :key="cf.key">{{ cf.label }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in boqItems" :key="String(b.id)">
              <td><strong>{{ b.code }}</strong></td>
              <td>{{ b.category }}</td>
              <td>{{ b.name }}</td>
              <td>{{ b.spec || '—' }}</td>
              <td>{{ b.unit }}</td>
              <td class="num">{{ Number(b.unitPrice || 0).toLocaleString('zh-CN') }}</td>
              <td v-for="cf in (settings.boqFields || []).filter((x) => x.showInTable)" :key="cf.key">
                {{ (b.extraFields as Record<string, unknown>)?.[cf.key] ?? '—' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Tab 3: 标段×清单基线 -->
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>{{ settings.sectionLabel || '标段' }}</th>
              <th>清单编码</th>
              <th>清单名称</th>
              <th>单位</th>
              <th>单价(元)</th>
              <th>基线总量</th>
              <th>基线金额(元)</th>
              <th>累计完成量</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="bl in baselines" :key="String(bl.id)">
              <td>{{ bl.section_code }} {{ bl.section_name }}</td>
              <td>{{ bl.boq_code }}</td>
              <td>{{ bl.boq_name }}</td>
              <td>{{ bl.unit }}</td>
              <td class="num">{{ Number(bl.unit_price || 0).toLocaleString('zh-CN') }}</td>
              <td class="num">{{ bl.baseline_qty }}</td>
              <td class="num">{{ Number(bl.baseline_amount || 0).toLocaleString('zh-CN') }}</td>
              <td class="num"><strong>{{ bl.completed_qty }}</strong></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 新增单元弹窗 -->
    <div v-if="showNewUnit" class="overlay-mask center" @click.self="showNewUnit = false">
      <div class="modal-box" style="width: min(560px, 100%)">
        <div class="modal-head"><strong>新增{{ settings.unitLabel || '作业单元' }}</strong><button class="btn btn-sm" @click="showNewUnit = false">关闭</button></div>
        <div class="modal-body grid-12" style="gap: 10px">
          <div class="col-6"><label class="field-label">编码 *</label><input v-model="newUnit.code" class="input" /></div>
          <div class="col-6"><label class="field-label">名称 *</label><input v-model="newUnit.name" class="input" /></div>
          <div class="col-6">
            <label class="field-label">所属{{ settings.sectionLabel || '标段' }}</label>
            <select v-model="newUnit.sectionId" class="select">
              <option value="">请选择</option>
              <option v-for="s in sections" :key="s.id" :value="s.id">{{ s.code }} {{ s.name }}</option>
            </select>
          </div>
          <div class="col-6"><label class="field-label">区域</label><input v-model="newUnit.region" class="input" /></div>
          <div v-for="cf in settings.unitFields || []" :key="cf.key" class="col-6">
            <label class="field-label">{{ cf.label }}</label>
            <input v-model="newUnit.extraFields[cf.key]" class="input" :placeholder="cf.placeholder || ''" />
          </div>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="showNewUnit = false">取消</button>
          <button class="btn btn-primary" @click="saveNewUnit">保存</button>
        </div>
      </div>
    </div>

    <!-- 详情抽屉 -->
    <div v-if="detailUnit" class="overlay-mask" @click.self="detailUnit = null">
      <div class="drawer-panel">
        <div class="drawer-head">
          <strong>{{ detailUnit.code }} · {{ detailUnit.name }}</strong>
          <button class="btn btn-sm" @click="detailUnit = null">关闭</button>
        </div>
        <div class="drawer-body" style="display: grid; gap: 16px">
          <div>
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px">
              <strong>图纸附件 ({{ detailDrawings.length }})</strong>
              <label v-if="store.canWrite('progress')" class="btn btn-sm btn-primary" style="cursor: pointer">
                上传图纸
                <input type="file" accept="image/*,.pdf" style="display: none" @change="uploadDrawing" />
              </label>
            </div>
            <div v-if="detailDrawings.length === 0" style="color: var(--muted); font-size: 13px">暂无图纸附件</div>
            <div v-else style="display: grid; gap: 6px">
              <div
                v-for="(d, idx) in detailDrawings"
                :key="d.id"
                style="display: flex; justify-content: space-between; align-items: center; padding: 8px; border: 1px solid var(--line); border-radius: 6px"
              >
                <span>📄 {{ d.file_name }}</span>
                <button class="btn btn-sm" @click="openViewer(idx)">全屏预览</button>
              </div>
            </div>
          </div>

          <div>
            <strong>工程量清单明细 ({{ detailQty.length }})</strong>
            <div class="table-wrap" style="margin-top: 8px; max-height: 300px">
              <table class="data-table">
                <thead><tr><th>编码</th><th>名称</th><th>数量</th><th>金额(元)</th></tr></thead>
                <tbody>
                  <tr v-for="q in detailQty" :key="String(q.id)">
                    <td>{{ q.boq_code }}</td>
                    <td>{{ q.boq_name }}</td>
                    <td class="num">{{ q.quantity }} {{ q.unit }}</td>
                    <td class="num">{{ Number(q.amount || 0).toLocaleString('zh-CN') }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 字段配置弹窗 -->
    <div v-if="showFieldConfig && draftSettings" class="overlay-mask center" @click.self="showFieldConfig = false">
      <div class="modal-box" style="width: min(860px, 100%)">
        <div class="modal-head"><strong>项目自定义字段配置</strong><button class="btn btn-sm" @click="showFieldConfig = false">关闭</button></div>
        <div class="modal-body" style="display: grid; gap: 14px">
          <FieldConfigEditor v-model="draftSettings.boqFields" title="工程量清单扩展字段" />
          <FieldConfigEditor v-model="draftSettings.unitFields" :title="`${draftSettings.unitLabel || '作业单元'}扩展字段`" />
        </div>
        <div class="modal-foot">
          <button class="btn" @click="showFieldConfig = false">取消</button>
          <button class="btn btn-primary" @click="saveFieldConfig">保存配置</button>
        </div>
      </div>
    </div>

    <ExcelImportModal
      v-if="importTarget"
      :project-id="projectId"
      :target="importTarget"
      :settings="settings"
      @close="importTarget = null"
      @imported="loadData"
    />

    <ImageViewer v-if="viewerItems" :items="viewerItems" :initial-index="viewerIdx" @close="viewerItems = null" />
  </div>
</template>
