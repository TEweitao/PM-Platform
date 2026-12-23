<script setup lang="ts">
/**
 * @view NoticePrintView
 * @description 通用 A4《监理通知书》与《违约通知书》打印视图：完全读取当前项目与监理记录，无行业硬编码。
 */
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';

const route = useRoute();
const router = useRouter();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));
const recordId = computed(() => String(route.params.recordId));

const record = ref<Record<string, unknown> | null>(null);

onMounted(async () => {
  record.value = await apiRequest<Record<string, unknown>>(
    `/api/v1/projects/${projectId.value}/ledgers/supervision/${recordId.value}`,
  );
});

function printPage() {
  window.print();
}
</script>

<template>
  <div style="display: grid; gap: 14px">
    <div class="no-print" style="display: flex; justify-content: space-between">
      <button class="btn" @click="router.back()">← 返回登记中心</button>
      <button class="btn btn-primary" @click="printPage">🖨️ 打印 / 另存 PDF</button>
    </div>

    <div
      v-if="record"
      class="card"
      style="max-width: 794px; margin: 0 auto; padding: 48px 52px; font-family: 'SimSun', 'Songti SC', serif; line-height: 1.9"
    >
      <div style="text-align: center; margin-bottom: 24px">
        <div style="font-size: 14px; color: #555">{{ store.currentProject?.name }}</div>
        <h1 style="margin: 6px 0; font-size: 24px; letter-spacing: 4px">
          {{ (record.payload as Record<string, unknown>)?.noticeType || '监理工作通知书' }}
        </h1>
        <div style="font-size: 13px">编号：{{ record.record_no || '—' }}</div>
      </div>

      <p>
        <strong>致：</strong>
        <template v-if="Array.isArray((record.payload as Record<string, unknown>)?.notifySectionNames) && ((record.payload as Record<string, unknown>)?.notifySectionNames as string[]).length > 0">
          {{ ((record.payload as Record<string, unknown>)?.notifySectionNames as string[]).join('、') }}
        </template>
        <template v-else>{{ record.contractor || `${record.section_name || '相关'}施工单位` }}</template>
      </p>
      <p><strong>项目编号：</strong>{{ store.currentProject?.code }} &nbsp;&nbsp; <strong>日期：</strong>{{ record.record_date || '—' }}</p>
      <p><strong>通知主题：</strong>{{ record.title }}</p>
      <p v-if="(record.payload as Record<string, unknown>)?.clauseNo">
        <strong>依据条款：</strong>第 {{ (record.payload as Record<string, unknown>)?.clauseNo }} 条
      </p>
      <p v-if="(record.payload as Record<string, unknown>)?.penaltyStandard">
        <strong>违约金标准：</strong>{{ (record.payload as Record<string, unknown>)?.penaltyStandard }}
      </p>

      <div style="border: 1px solid #222; padding: 14px; margin: 16px 0; min-height: 120px">
        <div><strong>一、现场核查事实：</strong></div>
        <div>{{ (record.payload as Record<string, unknown>)?.facts || '详见附表检查情况。' }}</div>
        <div style="margin-top: 12px"><strong>二、整改及履约要求：</strong></div>
        <div>{{ (record.payload as Record<string, unknown>)?.requirement || '请按合同约定及技术标准限期整改并回复复核。' }}</div>
        <div v-if="Number(record.amount || 0) > 0" style="margin-top: 10px">
          <strong>三、涉及违约/核扣金额：</strong>人民币 {{ Number(record.amount).toLocaleString('zh-CN') }} 元
        </div>
      </div>

      <p v-if="record.due_date"><strong>要求回复/整改完成期限：</strong>{{ record.due_date }}</p>

      <div style="display: flex; justify-content: space-between; margin-top: 48px">
        <div>发包人/建设单位（签章）：________________</div>
        <div>监理单位（签章）：________________</div>
      </div>
    </div>
  </div>
</template>
