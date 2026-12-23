<script setup lang="ts">
/**
 * @view SettlementView
 * @description 月度结算中心：预付款周转看板、已验收未结算单元产值预估、前端 SheetJS 月结表解析核验及服务端防重入账。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import * as XLSX from 'xlsx';
import {
  round2,
  toSafeNumber,
  type SettlementRates,
  type SettlementVerifyReport,
} from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';

const route = useRoute();
const router = useRouter();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

const activeTab = ref<'ledger' | 'estimate' | 'verify'>('ledger');
const sections = ref<Array<{ id: string; code: string; name: string }>>([]);
const list = ref<Array<Record<string, unknown>>>([]);
const prepayMap = ref<Record<string, { sectionId: string; sectionCode: string; sectionName: string; total: number; used: number; balance: number }>>({});
const rates = ref<SettlementRates>({ advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 });
const estimates = ref<Array<Record<string, unknown>>>([]);

// 核验入账表单
const verifyForm = reactive({ sectionId: '', month: new Date().toISOString().slice(0, 7), allowance: 0, remark: '' });
const parsedItems = ref<
  Array<{
    workUnitCode: string;
    boqCode: string;
    boqName: string;
    spec: string;
    unit: string;
    unitPrice: number;
    quantity: number;
    amount: number;
    declaredAmount?: number;
  }>
>([]);
const verifyReport = ref<SettlementVerifyReport | null>(null);
const verifying = ref(false);
const onlyErrors = ref(false);
const committing = ref(false);

const displayedVerifyRows = computed(() => {
  if (!verifyReport.value) return [];
  return onlyErrors.value ? verifyReport.value.rows.filter((r) => r.status !== 'ok') : verifyReport.value.rows;
});

const canCommitVerify = computed(() => {
  if (!verifyReport.value || parsedItems.value.length === 0) return false;
  return verifyReport.value.errorCount === 0 && !verifyReport.value.duplicateMonth;
});

async function loadData() {
  const [secRes, sumRes, estRes] = await Promise.all([
    apiRequest<Array<{ id: string; code: string; name: string }>>(`/api/v1/projects/${projectId.value}/sections`),
    apiRequest<{ list: Array<Record<string, unknown>>; prepay: typeof prepayMap.value; rates: SettlementRates }>(
      `/api/v1/projects/${projectId.value}/settlement/summary`,
    ),
    apiRequest<{ estimates: Array<Record<string, unknown>> }>(`/api/v1/projects/${projectId.value}/settlement/estimate`),
  ]);
  sections.value = secRes;
  list.value = sumRes.list;
  prepayMap.value = sumRes.prepay;
  rates.value = sumRes.rates;
  estimates.value = estRes.estimates;
  if (!verifyForm.sectionId && secRes.length > 0) verifyForm.sectionId = secRes[0].id;
}

onMounted(loadData);
watch(projectId, loadData);

async function runServerVerify() {
  if (!verifyForm.sectionId || !parsedItems.value.length) {
    verifyReport.value = null;
    return;
  }
  verifying.value = true;
  try {
    verifyReport.value = await apiRequest<SettlementVerifyReport>(
      `/api/v1/projects/${projectId.value}/settlement/verify`,
      {
        method: 'POST',
        body: {
          sectionId: verifyForm.sectionId,
          month: verifyForm.month,
          allowance: verifyForm.allowance,
          items: parsedItems.value,
        },
      },
    );
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    verifying.value = false;
  }
}

watch(() => [verifyForm.sectionId, verifyForm.month, verifyForm.allowance], () => {
  if (parsedItems.value.length > 0) runServerVerify();
});

async function onExcelUpload(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  parsedItems.value = rows.map((r) => {
    const unitPrice = round2(toSafeNumber(r['单价'] ?? r['审定单价'] ?? r['unitPrice']));
    const quantity = toSafeNumber(r['数量'] ?? r['工程量'] ?? r['quantity']);
    const rawAmt = r['合价'] ?? r['金额'] ?? r['declaredAmount'];
    const declaredAmount = rawAmt !== '' && rawAmt !== undefined ? round2(toSafeNumber(rawAmt)) : undefined;
    return {
      workUnitCode: String(r['单元编码'] ?? r['作业单元编码'] ?? r['workUnitCode'] ?? '').trim(),
      boqCode: String(r['清单编码'] ?? r['boqCode'] ?? '').trim(),
      boqName: String(r['清单名称'] ?? r['项目名称'] ?? r['boqName'] ?? '').trim(),
      spec: String(r['规格'] ?? r['spec'] ?? '').trim(),
      unit: String(r['单位'] ?? r['unit'] ?? '').trim(),
      unitPrice,
      quantity,
      amount: round2(unitPrice * quantity),
      declaredAmount,
    };
  });
  await runServerVerify();
}

function exportLedgerCsv() {
  const headers = ['月份', '标段编码', '标段名称', '核定产值', '应付进度款', '预付抵扣', '实付金额', '状态'];
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [
    headers.map(esc).join(','),
    ...list.value.map((m) =>
      [m.month, m.section_code, m.section_name, m.output_value, m.payable_amount, m.advance_deduction, m.actual_pay, m.status]
        .map(esc)
        .join(','),
    ),
  ];
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'settlement_ledger.csv';
  a.click();
}

async function commitSettlement() {
  if (!verifyForm.sectionId || !parsedItems.value.length || !canCommitVerify.value) return;
  committing.value = true;
  try {
    const res = await apiRequest<{ outputValue: number; actualPay: number }>(
      `/api/v1/projects/${projectId.value}/settlement/commit`,
      {
        method: 'POST',
        body: {
          sectionId: verifyForm.sectionId,
          month: verifyForm.month,
          allowance: verifyForm.allowance,
          remark: verifyForm.remark,
          items: parsedItems.value,
        },
      },
    );
    parsedItems.value = [];
    verifyReport.value = null;
    await loadData();
    activeTab.value = 'ledger';
    store.toast(`入账成功：核定产值 ¥${res.outputValue.toLocaleString()}，实付 ¥${res.actualPay.toLocaleString()}`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    committing.value = false;
  }
}
</script>

<template>
  <div class="card" style="display: grid; gap: 14px">
    <div class="card-header">
      <div>
        <h3 class="card-title">月度结算中心</h3>
        <div style="font-size: 12px; color: var(--muted)">
          当前项目口径：预付款 {{ Math.round(rates.advanceRate * 100) }}% · 进度款 {{ Math.round(rates.progressPayRate * 100) }}% · 预付抵扣 {{ Math.round(rates.deductionRate * 100) }}%
        </div>
      </div>
      <div style="display: flex; gap: 8px">
        <button class="btn btn-sm" @click="exportLedgerCsv">⬇ 导出结算台账 CSV</button>
      </div>
    </div>

    <!-- 预付款周转卡片 -->
    <div class="grid-12">
      <div v-for="p in Object.values(prepayMap)" :key="p.sectionId" class="card col-4" style="background: var(--fill-2)">
        <div style="font-weight: 600">{{ p.sectionCode }} {{ p.sectionName }}</div>
        <div style="font-size: 12px; color: var(--muted); margin: 4px 0">
          预付总额 ¥{{ p.total.toLocaleString('zh-CN') }} · 已抵 ¥{{ p.used.toLocaleString('zh-CN') }}
        </div>
        <div style="font-size: 15px; font-weight: 700; color: var(--brand)">剩余待抵：¥{{ p.balance.toLocaleString('zh-CN') }}</div>
      </div>
    </div>

    <div class="tabs">
      <button class="tab-btn" :class="{ active: activeTab === 'ledger' }" @click="activeTab = 'ledger'">结算台账 ({{ list.length }})</button>
      <button class="tab-btn" :class="{ active: activeTab === 'estimate' }" @click="activeTab = 'estimate'">待结算产值预估</button>
      <button v-if="store.canWrite('settlement')" class="tab-btn" :class="{ active: activeTab === 'verify' }" @click="activeTab = 'verify'">
        月结表核验入账
      </button>
    </div>

    <!-- Tab 1 -->
    <div v-if="activeTab === 'ledger'" class="table-wrap">
      <table class="data-table">
        <thead>
          <tr><th>月份</th><th>标段</th><th>核定产值</th><th>应付进度款</th><th>预付抵扣</th><th>实付金额</th><th>状态</th><th>操作</th></tr>
        </thead>
        <tbody>
          <tr v-if="list.length === 0"><td colspan="8" style="text-align: center; color: var(--muted); padding: 20px">暂无入账结算记录</td></tr>
          <tr v-for="m in list" :key="String(m.id)">
            <td class="num"><strong>{{ m.month }}</strong></td>
            <td>{{ m.section_code }} {{ m.section_name }}</td>
            <td class="num">{{ Number(m.output_value || 0).toLocaleString('zh-CN') }}</td>
            <td class="num">{{ Number(m.payable_amount || 0).toLocaleString('zh-CN') }}</td>
            <td class="num">{{ Number(m.advance_deduction || 0).toLocaleString('zh-CN') }}</td>
            <td class="num"><strong>{{ Number(m.actual_pay || 0).toLocaleString('zh-CN') }}</strong></td>
            <td><span class="tag tag-ok">{{ m.status }}</span></td>
            <td>
              <button class="btn btn-sm" @click="router.push(`/p/${projectId}/docs?bizType=settlement&bizId=${m.id}`)">
                📄 生成结算表
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Tab 2 -->
    <div v-else-if="activeTab === 'estimate'" class="table-wrap">
      <table class="data-table">
        <thead>
          <tr><th>标段</th><th>已验收未结算单元数</th><th>预估产值(元)</th><th>应付进度款</th><th>预付抵扣</th><th>预计实付</th></tr>
        </thead>
        <tbody>
          <tr v-if="estimates.length === 0"><td colspan="6" style="text-align: center; color: var(--muted); padding: 20px">暂无待结算的已验收单元</td></tr>
          <tr v-for="e in estimates" :key="String(e.sectionId)">
            <td>{{ e.sectionCode }} {{ e.sectionName }}</td>
            <td class="num">{{ e.eligibleUnitCount }}</td>
            <td class="num">{{ Number(e.outputValue || 0).toLocaleString('zh-CN') }}</td>
            <td class="num">{{ Number(e.payableAmount || 0).toLocaleString('zh-CN') }}</td>
            <td class="num">{{ Number(e.advanceDeduction || 0).toLocaleString('zh-CN') }}</td>
            <td class="num"><strong>{{ Number(e.actualPay || 0).toLocaleString('zh-CN') }}</strong></td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Tab 3 -->
    <div v-else style="display: grid; gap: 12px">
      <div class="grid-12" style="gap: 10px">
        <div class="col-4">
          <label class="field-label">结算标段</label>
          <select v-model="verifyForm.sectionId" class="select">
            <option v-for="s in sections" :key="s.id" :value="s.id">{{ s.code }} {{ s.name }}</option>
          </select>
        </div>
        <div class="col-4"><label class="field-label">结算月份</label><input v-model="verifyForm.month" type="month" class="input" /></div>
        <div class="col-4"><label class="field-label">调增/调减金额(元)</label><input v-model.number="verifyForm.allowance" type="number" class="input" /></div>
      </div>

      <div>
        <label class="field-label">上传月结明细 Excel（支持列：单元编码、清单编码、清单名称、规格、单位、单价、数量、合价）</label>
        <input type="file" accept=".xlsx,.xls,.csv" class="input" @change="onExcelUpload" />
      </div>

      <div v-if="verifying" style="font-size: 13px; color: var(--muted)">正在服务端逐项核验单价、合价、单元归属与防重结算…</div>

      <div v-if="verifyReport" class="card" style="background: var(--brand-weak-2); display: grid; gap: 12px">
        <div style="display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; align-items: center">
          <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 13px">
            <span class="tag tag-ok">通过 {{ verifyReport.okCount }}</span>
            <span class="tag tag-warn">警告 {{ verifyReport.warningCount }}</span>
            <span class="tag" :class="verifyReport.errorCount > 0 ? 'tag-err' : ''">错误 {{ verifyReport.errorCount }}</span>
            <span v-if="verifyReport.duplicateMonth" class="tag tag-err">该标段该月份已入账，禁止重复提交</span>
            <label style="font-size: 12px; margin-left: 6px"><input v-model="onlyErrors" type="checkbox" /> 仅看异常行</label>
          </div>
          <button class="btn btn-primary" :disabled="committing || !canCommitVerify" @click="commitSettlement">
            {{ committing ? '正在服务端入账...' : canCommitVerify ? '核验通过 · 确认入账' : '存在错误，已拦截入账' }}
          </button>
        </div>

        <div style="font-size: 13px">
          共 <strong>{{ verifyReport.totalRows }}</strong> 行 ·
          核定产值：<strong>¥{{ verifyReport.calc.outputValue.toLocaleString() }}</strong> ·
          应付进度款：<strong>¥{{ verifyReport.calc.payableAmount.toLocaleString() }}</strong> ·
          预付抵扣：<strong>¥{{ verifyReport.calc.advanceDeduction.toLocaleString() }}</strong> ·
          预计实付：<strong style="color: var(--brand)">¥{{ verifyReport.calc.actualPay.toLocaleString() }}</strong>
        </div>

        <div class="table-wrap" style="max-height: 360px">
          <table class="data-table">
            <thead>
              <tr><th>行</th><th>结果</th><th>单元</th><th>清单编码</th><th>单价(申报/审定)</th><th>数量</th><th>合价</th><th>核查说明</th></tr>
            </thead>
            <tbody>
              <tr v-for="row in displayedVerifyRows" :key="row.rowIndex">
                <td class="num">{{ row.rowIndex }}</td>
                <td>
                  <span class="tag" :class="row.status === 'error' ? 'tag-err' : row.status === 'warn' ? 'tag-warn' : 'tag-ok'">
                    {{ row.status === 'error' ? '错误' : row.status === 'warn' ? '警告' : '通过' }}
                  </span>
                </td>
                <td>{{ row.workUnitCode || '—' }}</td>
                <td>{{ row.boqCode || '—' }}</td>
                <td class="num">{{ row.unitPrice }} / {{ row.expectedPrice ?? '—' }}</td>
                <td class="num">{{ row.quantity }}</td>
                <td class="num">{{ row.computedAmount.toLocaleString('zh-CN') }}</td>
                <td style="font-size: 12px">{{ row.messages.length ? row.messages.join('；') : '核验一致' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>
