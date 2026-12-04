<script setup lang="ts">
/**
 * @view ProgressView
 * @description 施工进度管理：作业单元阶段批量推进（含强制重置）与施工影像画廊 + 工程量本期填报。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import type { ProjectSettings } from '@pmp/shared';
import { apiRequest, apiUpload, authorizedUrl } from '../api/client';
import { useAppStore } from '../stores/app';
import ImageViewer, { type ViewerMediaItem } from '../components/ImageViewer.vue';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));
const settings = computed<ProjectSettings>(() => store.currentProject?.settings || ({} as ProjectSettings));

const activeTab = ref<'units' | 'qty'>('units');
const units = ref<Array<Record<string, unknown>>>([]);
const baselines = ref<Array<Record<string, unknown>>>([]);
const selectedIds = ref<string[]>([]);

const advanceForm = reactive({ targetStage: '', stageDate: new Date().toISOString().slice(0, 10), teamName: '', force: false });

// 施工影像弹窗
const mediaUnit = ref<Record<string, unknown> | null>(null);
const mediaList = ref<Array<{ id: string; stage_tag: string; file_name: string; mime_type: string }>>([]);
const mediaStageTag = ref('');
const viewerItems = ref<ViewerMediaItem[] | null>(null);

async function loadData() {
  const [uRes, bRes] = await Promise.all([
    apiRequest<Array<Record<string, unknown>>>(`/api/v1/projects/${projectId.value}/work-units`),
    apiRequest<Array<Record<string, unknown>>>(`/api/v1/projects/${projectId.value}/boq-baselines`),
  ]);
  units.value = uRes;
  baselines.value = bRes;
  if (!advanceForm.targetStage && settings.value.stageConfig?.stages?.length) {
    advanceForm.targetStage = settings.value.stageConfig.stages[1] || settings.value.stageConfig.stages[0];
  }
}

onMounted(loadData);
watch(projectId, loadData);

async function batchAdvance() {
  if (!selectedIds.value.length || !advanceForm.targetStage) return store.toast('请先勾选作业单元并选择目标阶段', 'warn');
  try {
    const res = await apiRequest<{ updatedCount: number }>(`/api/v1/projects/${projectId.value}/progress/units/batch`, {
      method: 'POST',
      body: { unitIds: selectedIds.value, ...advanceForm },
    });
    selectedIds.value = [];
    await loadData();
    store.toast(`成功更新 ${res.updatedCount} 个单元阶段`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function openMedia(u: Record<string, unknown>) {
  mediaUnit.value = u;
  mediaStageTag.value = String(u.currentStage || '');
  const res = await apiRequest<{ media: Array<{ id: string; stage_tag: string; file_name: string; mime_type: string }> }>(
    `/api/v1/projects/${projectId.value}/progress/units/${u.id}/history`,
  );
  mediaList.value = res.media;
}

async function uploadMedia(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file || !mediaUnit.value) return;
  try {
    await apiUpload(
      `/api/v1/projects/${projectId.value}/attachments?bizType=media&bizId=${mediaUnit.value.id}&stageTag=${encodeURIComponent(mediaStageTag.value)}`,
      file,
    );
    store.toast('施工影像上传成功', 'ok');
    await openMedia(mediaUnit.value);
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function reportQty(baselineId: string) {
  const input = prompt('请输入本期完成工程数量（可填正数累加）');
  if (!input) return;
  const deltaQty = Number(input);
  if (!Number.isFinite(deltaQty) || deltaQty === 0) return;
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/progress/qty`, {
      method: 'POST',
      body: { baselineId, deltaQty },
    });
    await loadData();
    store.toast('工程量填报成功', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}
</script>

<template>
  <div class="card" style="display: grid; gap: 14px">
    <div class="tabs">
      <button class="tab-btn" :class="{ active: activeTab === 'units' }" @click="activeTab = 'units'">
        {{ settings.unitLabel || '作业单元' }}进度与影像
      </button>
      <button class="tab-btn" :class="{ active: activeTab === 'qty' }" @click="activeTab = 'qty'">
        工程量累计填报
      </button>
    </div>

    <div v-if="activeTab === 'units'" style="display: grid; gap: 12px">
      <div
        v-if="store.canWrite('progress')"
        style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center; background: var(--fill-2); padding: 10px; border-radius: 8px"
      >
        <span style="font-size: 13px">已选 <strong>{{ selectedIds.length }}</strong> 项 → 目标阶段：</span>
        <select v-model="advanceForm.targetStage" class="select" style="max-width: 160px">
          <option v-for="st in settings.stageConfig?.stages || []" :key="st" :value="st">{{ st }}</option>
        </select>
        <input v-model="advanceForm.stageDate" type="date" class="input" style="max-width: 150px" />
        <input v-model="advanceForm.teamName" class="input" style="max-width: 140px" placeholder="施工班组(可选)" />
        <label style="font-size: 12px"><input v-model="advanceForm.force" type="checkbox" /> 强制重置</label>
        <button class="btn btn-sm btn-primary" @click="batchAdvance">批量推进</button>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>选择</th>
              <th>编码</th>
              <th>名称</th>
              <th>标段</th>
              <th>当前阶段</th>
              <th>是否已结算</th>
              <th>施工影像</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="u in units" :key="String(u.id)">
              <td><input v-model="selectedIds" type="checkbox" :value="String(u.id)" /></td>
              <td><strong>{{ u.code }}</strong></td>
              <td>{{ u.name }}</td>
              <td>{{ u.sectionCode || '—' }}</td>
              <td><span class="tag tag-info">{{ u.currentStage }}</span></td>
              <td>
                <span class="tag" :class="u.isSettled ? 'tag-ok' : ''">{{ u.isSettled ? '已结算' : '未结算' }}</span>
              </td>
              <td><button class="btn btn-sm" @click="openMedia(u)">📷 影像画廊</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-else class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>标段</th>
            <th>清单编码</th>
            <th>清单名称</th>
            <th>基线总量</th>
            <th>累计完成量</th>
            <th>完成率</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="b in baselines" :key="String(b.id)">
            <td>{{ b.section_code }}</td>
            <td>{{ b.boq_code }}</td>
            <td>{{ b.boq_name }}</td>
            <td class="num">{{ b.baseline_qty }} {{ b.unit }}</td>
            <td class="num"><strong>{{ b.completed_qty }}</strong></td>
            <td class="num">
              {{ Number(b.baseline_qty) > 0 ? Math.round((Number(b.completed_qty) / Number(b.baseline_qty)) * 100) : 0 }}%
            </td>
            <td>
              <button v-if="store.canWrite('progress')" class="btn btn-sm btn-primary" @click="reportQty(String(b.id))">
                填报本期
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 施工影像弹窗 -->
    <div v-if="mediaUnit" class="overlay-mask center" @click.self="mediaUnit = null">
      <div class="modal-box">
        <div class="modal-head">
          <strong>📷 {{ mediaUnit.code }} {{ mediaUnit.name }} · 施工影像画廊</strong>
          <button class="btn btn-sm" @click="mediaUnit = null">关闭</button>
        </div>
        <div class="modal-body" style="display: grid; gap: 12px">
          <div v-if="store.canWrite('progress')" style="display: flex; gap: 8px; align-items: center">
            <select v-model="mediaStageTag" class="select" style="max-width: 160px">
              <option v-for="st in settings.stageConfig?.stages || []" :key="st" :value="st">{{ st }}</option>
            </select>
            <label class="btn btn-sm btn-primary" style="cursor: pointer">
              上传现场照片
              <input type="file" accept="image/*" style="display: none" @change="uploadMedia" />
            </label>
          </div>
          <div v-if="mediaList.length === 0" style="color: var(--muted)">暂无现场施工照片</div>
          <div v-else style="display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px">
            <div
              v-for="(m, idx) in mediaList"
              :key="m.id"
              class="card"
              style="padding: 8px; cursor: pointer"
              @click="
                viewerItems = mediaList.map((x) => ({
                  id: x.id,
                  fileName: x.file_name,
                  mimeType: x.mime_type,
                  url: authorizedUrl(`/api/v1/projects/${projectId}/attachments/${x.id}/download`),
                }))
              "
            >
              <img
                :src="authorizedUrl(`/api/v1/projects/${projectId}/attachments/${m.id}/download`)"
                style="width: 100%; height: 110px; object-fit: cover; border-radius: 4px"
              />
              <div style="font-size: 12px; margin-top: 4px">{{ m.stage_tag || '现场' }} · #{{ idx + 1 }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <ImageViewer v-if="viewerItems" :items="viewerItems" @close="viewerItems = null" />
  </div>
</template>
