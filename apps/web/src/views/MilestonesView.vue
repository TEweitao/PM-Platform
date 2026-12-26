<script setup lang="ts">
/**
 * @view MilestonesView
 * @description 里程碑考核矩阵：按项目百分比刻度与维度展示，支持人工修正计划日期及一键按完成率同步。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';

const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });
const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));
const rows = ref<Array<Record<string, unknown>>>([]);

async function loadData() {
  rows.value = await apiRequest<Array<Record<string, unknown>>>(`/api/v1/projects/${projectId.value}/milestones`);
}

onMounted(loadData);
watch(projectId, loadData);

async function syncAll() {
  try {
    const res = await apiRequest<{ updatedCount: number }>(`/api/v1/projects/${projectId.value}/milestones/sync`, {
      method: 'POST',
    });
    await loadData();
    store.toast(`里程碑同步完成，更新 ${res.updatedCount} 项`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function updateDate(id: string, plannedDate: string) {
  await apiRequest(`/api/v1/projects/${projectId.value}/milestones/${id}`, {
    method: 'PATCH',
    body: { plannedDate },
  });
  store.toast('计划日期已保存', 'ok');
}
</script>

<template>
  <div :class="props.embedded ? '' : 'card'" style="display: grid; gap: 14px">
    <div class="card-header" style="margin-bottom: 0">
      <div>
        <h3 class="card-title">里程碑考核矩阵</h3>
        <div style="font-size: 12px; color: var(--muted); margin-top: 2px">考核刻度由项目设置自动生成，可按实时完工率自动判定达成或延期</div>
      </div>
      <button v-if="store.canWrite('milestones')" class="btn btn-primary btn-sm" @click="syncAll">按完成率同步状态</button>
    </div>

    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>标段</th>
            <th>考核维度</th>
            <th>目标节点</th>
            <th>计划完成日</th>
            <th>实际达成日</th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="rows.length === 0">
            <td colspan="6" style="text-align: center; color: var(--muted); padding: 24px">请先创建施工标段以生成里程碑考核矩阵</td>
          </tr>
          <tr v-for="m in rows" :key="String(m.id)">
            <td><strong>{{ m.section_code }}</strong> {{ m.section_name }}</td>
            <td>{{ m.dimension === 'unit' ? '作业单元进度' : '工程量产值' }}</td>
            <td class="num"><strong>{{ m.target_percent }}%</strong></td>
            <td>
              <input
                type="date"
                class="input"
                style="max-width: 150px"
                :value="String(m.planned_date || '')"
                :disabled="!store.canWrite('milestones')"
                @change="updateDate(String(m.id), ($event.target as HTMLInputElement).value)"
              />
            </td>
            <td class="num">{{ m.actual_date || '—' }}</td>
            <td>
              <span
                class="tag"
                :class="m.status === '按期达成' ? 'tag-ok' : m.status === '已延期' ? 'tag-err' : 'tag-warn'"
              >
                {{ m.status }}
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
