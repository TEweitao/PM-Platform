<script setup lang="ts">
/**
 * @view ProgressView
 * @description 施工进度管理：作业单元阶段批量推进（含强制重置）与施工影像画廊 + 工程量本期填报。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { createDefaultPhotoWatermarkConfig, type ProjectSettings } from '@pmp/shared';
import { apiRequest, apiUpload, authorizedUrl } from '../api/client';
import { useAppStore } from '../stores/app';
import ImageViewer, { type ViewerMediaItem } from '../components/ImageViewer.vue';
import DailyScheduleView from './DailyScheduleView.vue';
import { applyPhotoWatermarkToFile } from '../utils/photo-watermark';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));
const settings = computed<ProjectSettings>(() => store.currentProject?.settings || ({} as ProjectSettings));

type ExecTab = 'units' | 'qty' | 'daily' | 'tasks';
const VALID_EXEC_TABS: ExecTab[] = ['units', 'qty', 'daily', 'tasks'];
const initExecTab = String(route.query.tab || 'units') as ExecTab;
const activeTab = ref<ExecTab>(VALID_EXEC_TABS.includes(initExecTab) ? initExecTab : 'units');
watch(
  () => route.query.tab,
  (t) => {
    const k = String(t || '') as ExecTab;
    if (VALID_EXEC_TABS.includes(k)) activeTab.value = k;
  },
);
const units = ref<Array<Record<string, unknown>>>([]);
const baselines = ref<Array<Record<string, unknown>>>([]);
const selectedIds = ref<string[]>([]);

const advanceForm = reactive({ targetStage: '', stageDate: new Date().toISOString().slice(0, 10), teamName: '', force: false });

// 施工影像弹窗
const mediaUnit = ref<Record<string, unknown> | null>(null);
const mediaList = ref<Array<{ id: string; stage_tag: string; file_name: string; mime_type: string }>>([]);
const mediaStageTag = ref('');
const wmEnabled = ref(true);
const wmRemark = ref('');
const wmGps = ref('');
const locating = ref(false);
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
  wmEnabled.value = settings.value.watermark ? settings.value.watermark.enabled : true;
  const res = await apiRequest<{ media: Array<{ id: string; stage_tag: string; file_name: string; mime_type: string }> }>(
    `/api/v1/projects/${projectId.value}/progress/units/${u.id}/history`,
  );
  mediaList.value = res.media;
}

function captureGps() {
  if (!navigator.geolocation) {
    store.toast('当前设备/浏览器不支持定位', 'warn');
    return;
  }
  locating.value = true;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      wmGps.value = `${pos.coords.latitude.toFixed(5)}°N, ${pos.coords.longitude.toFixed(5)}°E`;
      locating.value = false;
      store.toast('已获取当前定位坐标', 'ok');
    },
    () => {
      locating.value = false;
      store.toast('定位权限被拒绝或获取超时，已跳过定位', 'warn');
    },
    { timeout: 6000 },
  );
}

async function uploadMedia(e: Event) {
  const rawFile = (e.target as HTMLInputElement).files?.[0];
  if (!rawFile || !mediaUnit.value) return;
  try {
    let uploadFile = rawFile;
    if (wmEnabled.value && rawFile.type.startsWith('image/')) {
      const wmCfg = settings.value.watermark || createDefaultPhotoWatermarkConfig();
      const extraObj = (mediaUnit.value.extraFields || {}) as Record<string, unknown>;
      const extraPairs = (settings.value.unitFields || [])
        .filter((f) => wmCfg.extraFieldKeys.includes(f.key) && extraObj[f.key] !== undefined && String(extraObj[f.key]).trim())
        .map((f) => ({ key: f.label, val: String(extraObj[f.key]) }));
      uploadFile = await applyPhotoWatermarkToFile(rawFile, { ...wmCfg, enabled: true }, {
        projectName: store.currentProject?.name || '工程项目',
        projectCode: store.currentProject?.code || '',
        sectionName: String(mediaUnit.value.sectionName || mediaUnit.value.sectionCode || ''),
        unitCode: String(mediaUnit.value.code || ''),
        unitName: String(mediaUnit.value.name || ''),
        stage: mediaStageTag.value,
        person: store.user?.displayName || '',
        gps: wmGps.value,
        remark: wmRemark.value,
        extraPairs,
      });
    }
    await apiUpload(
      `/api/v1/projects/${projectId.value}/attachments?bizType=media&bizId=${mediaUnit.value.id}&stageTag=${encodeURIComponent(mediaStageTag.value)}`,
      uploadFile,
    );
    store.toast(wmEnabled.value ? '施工影像已加盖水印并上传' : '施工影像上传成功', 'ok');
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
  <div class="page-wrap">
    <div class="page-head">
      <div>
        <h2 class="page-title">现场执行</h2>
        <div class="page-sub">统一推进作业单元阶段、影像水印上传、工程量填报、日报卡点与定时巡检</div>
      </div>
    </div>

    <div class="card" style="display: grid; gap: 14px">
      <div class="tabs" style="margin-bottom: 0">
        <button class="tab-btn" :class="{ active: activeTab === 'units' }" @click="activeTab = 'units'">单元进度与影像</button>
        <button class="tab-btn" :class="{ active: activeTab === 'qty' }" @click="activeTab = 'qty'">工程量填报</button>
        <button class="tab-btn" :class="{ active: activeTab === 'daily' }" @click="activeTab = 'daily'">日报与卡点</button>
        <button class="tab-btn" :class="{ active: activeTab === 'tasks' }" @click="activeTab = 'tasks'">定时巡检</button>
      </div>

      <DailyScheduleView v-if="activeTab === 'daily'" embedded-mode="daily" />
      <DailyScheduleView v-else-if="activeTab === 'tasks'" embedded-mode="tasks" />

      <div v-else-if="activeTab === 'units'" style="display: grid; gap: 12px">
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
          <div v-if="store.canWrite('progress')" style="display: grid; gap: 8px; background: var(--fill-2); padding: 10px; border-radius: 6px">
            <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
              <select v-model="mediaStageTag" class="select" style="max-width: 150px">
                <option v-for="st in settings.stageConfig?.stages || []" :key="st" :value="st">{{ st }}</option>
              </select>
              <input v-model="wmRemark" class="input" style="max-width: 180px" placeholder="现场备注(可选)" />
              <button type="button" class="btn btn-sm" :disabled="locating" @click="captureGps">
                {{ locating ? '定位中...' : wmGps ? `📍 ${wmGps}` : '📍 获取定位' }}
              </button>
              <label style="font-size: 12px"><input v-model="wmEnabled" type="checkbox" /> 自动加盖工程水印</label>
              <label class="btn btn-sm btn-primary" style="cursor: pointer">
                上传现场照片
                <input type="file" accept="image/*" style="display: none" @change="uploadMedia" />
              </label>
            </div>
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
  </div>
</template>
