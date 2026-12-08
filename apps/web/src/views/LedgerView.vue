<script setup lang="ts">
/**
 * @view LedgerView
 * @description 配置驱动的多类型台账登记中心（合同、工程变更、工资账户、履约保函、许可证、会议、决议待办、监理记录、结算资料）。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';

const LEDGER_TYPES = [
  { key: 'contracts', label: '合同登记' },
  { key: 'changes', label: '工程变更' },
  { key: 'wage_accounts', label: '工资账户' },
  { key: 'bonds', label: '履约保函' },
  { key: 'permits', label: '许可证' },
  { key: 'meetings', label: '会议纪要' },
  { key: 'actions', label: '决议待办' },
  { key: 'supervision', label: '监理记录' },
  { key: 'settlement_docs', label: '结算资料' },
] as const;

const route = useRoute();
const router = useRouter();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

const activeType = ref<string>('contracts');
const keyword = ref('');
const records = ref<Array<Record<string, unknown>>>([]);
const sections = ref<Array<{ id: string; code: string; name: string }>>([]);
const clauses = ref<Array<{ id: string; clause_no: string; title: string; content: string; penalty_standard: string }>>([]);

const showDrawer = ref(false);
const form = reactive({
  id: '',
  sectionId: '',
  title: '',
  recordNo: '',
  status: '有效',
  recordDate: '',
  dueDate: '',
  amount: 0,
  workUnitCode: '',
  noticeType: '监理通知书',
  clauseNo: '',
  facts: '',
  requirement: '',
});

async function loadData() {
  const [list, secs, cls] = await Promise.all([
    apiRequest<Array<Record<string, unknown>>>(
      `/api/v1/projects/${projectId.value}/ledgers/${activeType.value}?keyword=${encodeURIComponent(keyword.value)}`,
    ),
    apiRequest<Array<{ id: string; code: string; name: string }>>(`/api/v1/projects/${projectId.value}/sections`),
    apiRequest<Array<{ id: string; clause_no: string; title: string; content: string; penalty_standard: string }>>(
      `/api/v1/projects/${projectId.value}/clauses`,
    ),
  ]);
  records.value = list;
  sections.value = secs;
  clauses.value = cls;
}

onMounted(loadData);
watch([projectId, activeType], loadData);

function openCreate() {
  Object.assign(form, {
    id: '',
    sectionId: '',
    title: '',
    recordNo: '',
    status: activeType.value === 'changes' ? '待审批' : '有效',
    recordDate: new Date().toISOString().slice(0, 10),
    dueDate: '',
    amount: 0,
    workUnitCode: '',
    noticeType: '监理通知书',
    clauseNo: '',
    facts: '',
    requirement: '',
  });
  showDrawer.value = true;
}

function openEdit(r: Record<string, unknown>) {
  const p = (r.payload || {}) as Record<string, unknown>;
  Object.assign(form, {
    id: String(r.id),
    sectionId: String(r.sectionId || ''),
    title: String(r.title || ''),
    recordNo: String(r.recordNo || ''),
    status: String(r.status || ''),
    recordDate: String(r.recordDate || ''),
    dueDate: String(r.dueDate || ''),
    amount: Number(r.amount || 0),
    workUnitCode: String(r.workUnitCode || ''),
    noticeType: String(p.noticeType || '监理通知书'),
    clauseNo: String(p.clauseNo || ''),
    facts: String(p.facts || ''),
    requirement: String(p.requirement || ''),
  });
  showDrawer.value = true;
}

async function saveRecord() {
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/ledgers/${activeType.value}`, {
      method: 'POST',
      body: {
        id: form.id || undefined,
        sectionId: form.sectionId || null,
        title: form.title,
        recordNo: form.recordNo,
        status: form.status,
        recordDate: form.recordDate,
        dueDate: form.dueDate,
        amount: form.amount,
        workUnitCode: form.workUnitCode,
        payload: {
          noticeType: form.noticeType,
          clauseNo: form.clauseNo,
          facts: form.facts,
          requirement: form.requirement,
        },
      },
    });
    showDrawer.value = false;
    await loadData();
    store.toast('台账已保存', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function auditChange(id: string, decision: '已批准' | '已驳回') {
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/ledgers/changes/${id}/audit`, {
      method: 'PATCH',
      body: { decision },
    });
    await loadData();
    store.toast(`变更已${decision}`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function openNoticePrint(id: string) {
  router.push(`/p/${projectId.value}/notice/${id}`);
}

function openDocCenter(id: string) {
  router.push(`/p/${projectId.value}/docs?bizType=ledger&bizId=${encodeURIComponent(id)}`);
}
</script>

<template>
  <div style="display: grid; gap: 16px">
    <div class="card">
      <div class="card-header">
        <h3 class="card-title">业务登记中心</h3>
        <div style="display: flex; gap: 8px">
          <input v-model="keyword" class="input" style="max-width: 220px" placeholder="搜索标题/编号..." @keyup.enter="loadData" />
          <button v-if="store.canWrite('ledger')" class="btn btn-primary btn-sm" @click="openCreate">+ 新增登记</button>
        </div>
      </div>

      <div class="tabs">
        <button
          v-for="t in LEDGER_TYPES"
          :key="t.key"
          class="tab-btn"
          :class="{ active: activeType === t.key }"
          @click="activeType = t.key"
        >
          {{ t.label }}
        </button>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>编号</th>
              <th>标题/摘要</th>
              <th>标段</th>
              <th>状态</th>
              <th>登记日期</th>
              <th>到期日期</th>
              <th>金额(元)</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="records.length === 0">
              <td colspan="8" style="text-align: center; color: var(--muted); padding: 24px">当前分类暂无台账记录</td>
            </tr>
            <tr v-for="r in records" :key="String(r.id)">
              <td>{{ r.recordNo || '—' }}</td>
              <td><strong>{{ r.title }}</strong></td>
              <td>{{ r.sectionCode || '全局' }}</td>
              <td><span class="tag tag-info">{{ r.status }}</span></td>
              <td class="num">{{ r.recordDate || '—' }}</td>
              <td class="num">{{ r.dueDate || '—' }}</td>
              <td class="num">{{ Number(r.amount || 0).toLocaleString('zh-CN') }}</td>
              <td style="display: flex; gap: 6px">
                <button class="btn btn-sm" @click="openEdit(r)">编辑</button>
                <button class="btn btn-sm" @click="openDocCenter(String(r.id))">生成文档</button>
                <button v-if="activeType === 'supervision'" class="btn btn-sm btn-primary" @click="openNoticePrint(String(r.id))">
                  打印A4通知书
                </button>
                <template v-if="activeType === 'changes' && r.status === '待审批' && store.canWrite('ledger')">
                  <button class="btn btn-sm btn-primary" @click="auditChange(String(r.id), '已批准')">批准</button>
                  <button class="btn btn-sm btn-danger" @click="auditChange(String(r.id), '已驳回')">驳回</button>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 录入抽屉 -->
    <div v-if="showDrawer" class="overlay-mask" @click.self="showDrawer = false">
      <div class="drawer-panel">
        <div class="drawer-head">
          <strong>{{ form.id ? '编辑台账' : '新增台账' }}</strong>
          <button class="btn btn-sm" @click="showDrawer = false">关闭</button>
        </div>
        <div class="drawer-body" style="display: grid; gap: 12px">
          <div><label class="field-label">标题/摘要 *</label><input v-model="form.title" class="input" /></div>
          <div class="grid-12" style="gap: 10px">
            <div class="col-6"><label class="field-label">编号</label><input v-model="form.recordNo" class="input" /></div>
            <div class="col-6">
              <label class="field-label">所属标段</label>
              <select v-model="form.sectionId" class="select">
                <option value="">全局 / 不指定</option>
                <option v-for="s in sections" :key="s.id" :value="s.id">{{ s.code }} {{ s.name }}</option>
              </select>
            </div>
            <div class="col-6"><label class="field-label">登记日期</label><input v-model="form.recordDate" type="date" class="input" /></div>
            <div class="col-6"><label class="field-label">到期/整改期限</label><input v-model="form.dueDate" type="date" class="input" /></div>
            <div class="col-6"><label class="field-label">涉及金额(元)</label><input v-model.number="form.amount" type="number" class="input" /></div>
            <div class="col-6"><label class="field-label">状态</label><input v-model="form.status" class="input" /></div>
          </div>

          <template v-if="activeType === 'supervision'">
            <div>
              <label class="field-label">通知书类型</label>
              <select v-model="form.noticeType" class="select">
                <option value="监理通知书">监理通知书</option>
                <option value="违约通知书">违约通知书</option>
              </select>
            </div>
            <div v-if="clauses.length > 0">
              <label class="field-label">引用合同/违约条款</label>
              <select v-model="form.clauseNo" class="select">
                <option value="">不引用</option>
                <option v-for="c in clauses" :key="c.id" :value="c.clause_no">{{ c.clause_no }} {{ c.title }}</option>
              </select>
            </div>
            <div><label class="field-label">检查事实描述</label><textarea v-model="form.facts" class="textarea" rows="3" /></div>
            <div><label class="field-label">整改要求</label><textarea v-model="form.requirement" class="textarea" rows="3" /></div>
          </template>
        </div>
        <div class="drawer-foot">
          <button class="btn" @click="showDrawer = false">取消</button>
          <button class="btn btn-primary" @click="saveRecord">保存</button>
        </div>
      </div>
    </div>
  </div>
</template>
