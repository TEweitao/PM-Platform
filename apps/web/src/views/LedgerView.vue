<script setup lang="ts">
/**
 * @view LedgerView
 * @description 配置驱动的多类型台账登记中心（合同、工程变更、工资账户、履约保函、许可证、会议、决议待办、监理记录、结算资料）。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { ChangeAssessResult } from '@pmp/shared';
import { apiRequest, apiUpload, authorizedUrl } from '../api/client';
import { useAppStore } from '../stores/app';

const LEDGER_GROUPS = [
  { key: 'commercial', label: '合约商务', types: [{ key: 'contracts', label: '合同登记' }, { key: 'settlement_docs', label: '结算资料' }] },
  { key: 'compliance', label: '许可与保函', types: [{ key: 'bonds', label: '履约保函' }, { key: 'permits', label: '许可证' }, { key: 'wage_accounts', label: '工资账户' }] },
  { key: 'change', label: '变更与待办', types: [{ key: 'changes', label: '工程变更' }, { key: 'actions', label: '决议待办' }] },
  { key: 'oversight', label: '监理与会议', types: [{ key: 'supervision', label: '监理记录' }, { key: 'meetings', label: '会议纪要' }] },
] as const;

const route = useRoute();
const router = useRouter();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

const activeGroup = ref<string>('commercial');
const activeType = ref<string>('contracts');
const activeGroupTypes = computed(() => LEDGER_GROUPS.find((g) => g.key === activeGroup.value)?.types || LEDGER_GROUPS[0].types);

function switchGroup(groupKey: string) {
  activeGroup.value = groupKey;
  const g = LEDGER_GROUPS.find((x) => x.key === groupKey);
  if (g && g.types.length > 0 && !g.types.some((t) => t.key === activeType.value)) {
    activeType.value = g.types[0].key;
  }
}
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
  penaltyStandard: '',
  notifySectionIds: [] as string[],
});

// 台账附件管理
const ledgerAttachments = ref<Array<{ id: string; file_name: string; file_size: number; created_at: string }>>([]);

// 工程变更造价自动测算
const assessItems = ref<Array<{ boqCode: string; name: string; unit: string; unitPrice: number; deltaQty: number }>>([]);
const assessResult = ref<ChangeAssessResult | null>(null);
const assessing = ref(false);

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
    noticeType: activeType.value === 'supervision' ? '巡视记录' : '监理通知书',
    clauseNo: '',
    facts: '',
    requirement: '',
    penaltyStandard: '',
    notifySectionIds: [],
  });
  ledgerAttachments.value = [];
  assessItems.value = [{ boqCode: '', name: '', unit: '项', unitPrice: 0, deltaQty: 1 }];
  assessResult.value = null;
  showDrawer.value = true;
}

async function loadLedgerAttachments(recordId: string) {
  if (!recordId) {
    ledgerAttachments.value = [];
    return;
  }
  try {
    ledgerAttachments.value = await apiRequest<typeof ledgerAttachments.value>(
      `/api/v1/projects/${projectId.value}/attachments?bizType=ledger&bizId=${encodeURIComponent(recordId)}`,
    );
  } catch {
    ledgerAttachments.value = [];
  }
}

async function uploadLedgerAttachment(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file || !form.id) return;
  try {
    await apiUpload(
      `/api/v1/projects/${projectId.value}/attachments?bizType=ledger&bizId=${encodeURIComponent(form.id)}`,
      file,
    );
    await loadLedgerAttachments(form.id);
    store.toast('台账附件已上传', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function deleteLedgerAttachment(attachId: string) {
  if (!form.id) return;
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/attachments/${attachId}`, { method: 'DELETE' });
    await loadLedgerAttachments(form.id);
    store.toast('附件已删除', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function onClauseChange() {
  const hit = clauses.value.find((c) => c.clause_no === form.clauseNo);
  if (hit) {
    if (!form.facts) form.facts = hit.content;
    if (!form.penaltyStandard && hit.penalty_standard) form.penaltyStandard = hit.penalty_standard;
  }
}

function toggleNotifySection(secId: string) {
  const idx = form.notifySectionIds.indexOf(secId);
  if (idx >= 0) form.notifySectionIds.splice(idx, 1);
  else form.notifySectionIds.push(secId);
}

async function runChangeAssess() {
  if (!assessItems.value.length) return;
  assessing.value = true;
  try {
    const res = await apiRequest<ChangeAssessResult>(
      `/api/v1/projects/${projectId.value}/ledgers/changes/assess`,
      {
        method: 'POST',
        body: {
          sectionId: form.sectionId || undefined,
          items: assessItems.value,
        },
      },
    );
    assessResult.value = res;
    form.amount = res.netAmount;
    store.toast(`测算完成：净增减 ¥${res.netAmount.toLocaleString('zh-CN')}，已回填金额`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    assessing.value = false;
  }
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
    penaltyStandard: String(p.penaltyStandard || ''),
    notifySectionIds: Array.isArray(p.notifySectionIds) ? p.notifySectionIds.map(String) : [],
  });
  assessItems.value = Array.isArray(p.assessItems) && p.assessItems.length
    ? (p.assessItems as typeof assessItems.value)
    : [{ boqCode: '', name: '', unit: '项', unitPrice: 0, deltaQty: 1 }];
  assessResult.value = null;
  loadLedgerAttachments(String(r.id));
  showDrawer.value = true;
}

function isNoticeRecord(r: Record<string, unknown>): boolean {
  const nt = String((r.payload as Record<string, unknown> | undefined)?.noticeType || '监理通知书');
  return nt.includes('通知');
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
          penaltyStandard: form.penaltyStandard,
          notifySectionIds: form.notifySectionIds,
          notifySectionNames: sections.value
            .filter((s) => form.notifySectionIds.includes(s.id))
            .map((s) => `${s.code} ${s.name}`),
          assessItems: activeType.value === 'changes' ? assessItems.value : undefined,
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
  <div class="page-wrap">
    <div class="page-head">
      <div>
        <h2 class="page-title">合同与台账</h2>
        <div class="page-sub">按业务域集中归档合同、保函、许可、工程变更、监理通知及会议决议</div>
      </div>
      <div class="toolbar-row">
        <input v-model="keyword" class="input" style="width: 240px" placeholder="搜索标题或编号" @keyup.enter="loadData" />
        <button class="btn" @click="loadData">查询</button>
        <button v-if="store.canWrite('ledger')" class="btn btn-primary" @click="openCreate">新增登记</button>
      </div>
    </div>

    <div class="card">
      <div class="tabs">
        <button
          v-for="g in LEDGER_GROUPS"
          :key="g.key"
          class="tab-btn"
          :class="{ active: activeGroup === g.key }"
          @click="switchGroup(g.key)"
        >
          {{ g.label }}
        </button>
      </div>

      <div class="chip-bar">
        <button
          v-for="t in activeGroupTypes"
          :key="t.key"
          class="chip-btn"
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
                <button v-if="activeType === 'supervision' && isNoticeRecord(r)" class="btn btn-sm btn-primary" @click="openNoticePrint(String(r.id))">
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
              <label class="field-label">记录类型（三档自适应表单）</label>
              <select v-model="form.noticeType" class="select">
                <option value="旁站记录">旁站记录（纯记录）</option>
                <option value="巡视记录">巡视记录（纯记录）</option>
                <option value="验收记录">验收记录（纯记录）</option>
                <option value="监理通知书">监理通知书（可多标段联合）</option>
                <option value="违约通知书">违约通知书（关联违约条款）</option>
              </select>
            </div>

            <div v-if="form.noticeType === '监理通知书' && sections.length > 0">
              <label class="field-label">联合通知标段范围（胶囊多选）</label>
              <div style="display: flex; flex-wrap: wrap; gap: 6px">
                <button
                  v-for="s in sections"
                  :key="s.id"
                  type="button"
                  class="btn btn-sm"
                  :class="form.notifySectionIds.includes(s.id) ? 'btn-primary' : ''"
                  @click="toggleNotifySection(s.id)"
                >
                  {{ s.code }} {{ s.name }}
                </button>
              </div>
            </div>

            <template v-if="form.noticeType === '违约通知书'">
              <div v-if="clauses.length > 0">
                <label class="field-label">依据违约条款（选择自动带出情形与标准）</label>
                <select v-model="form.clauseNo" class="select" @change="onClauseChange">
                  <option value="">不引用</option>
                  <option v-for="c in clauses" :key="c.id" :value="c.clause_no">{{ c.clause_no }} {{ c.title }}</option>
                </select>
              </div>
              <div><label class="field-label">违约金标准</label><input v-model="form.penaltyStandard" class="input" placeholder="如：按合同约定扣减" /></div>
            </template>

            <div><label class="field-label">{{ form.noticeType === '违约通知书' ? '违约事实与情形' : '现场情况/检查记录' }}</label><textarea v-model="form.facts" class="textarea" rows="3" /></div>
            <div v-if="form.noticeType.includes('通知')"><label class="field-label">整改及履约要求</label><textarea v-model="form.requirement" class="textarea" rows="3" /></div>
          </template>

          <template v-if="activeType === 'changes'">
            <div class="card" style="background: var(--fill-2); display: grid; gap: 8px; padding: 12px">
              <div style="display: flex; justify-content: space-between; align-items: center">
                <strong style="font-size: 13px">🧮 变更造价前置自动测算</strong>
                <div style="display: flex; gap: 6px">
                  <button type="button" class="btn btn-sm" @click="assessItems.push({ boqCode: '', name: '', unit: '项', unitPrice: 0, deltaQty: 1 })">+ 加行</button>
                  <button type="button" class="btn btn-sm btn-primary" :disabled="assessing" @click="runChangeAssess">
                    {{ assessing ? '测算中...' : '计算并回填' }}
                  </button>
                </div>
              </div>
              <div v-for="(it, idx) in assessItems" :key="idx" style="display: grid; grid-template-columns: 1fr 1fr 0.7fr 0.7fr auto; gap: 6px">
                <input v-model="it.boqCode" class="input" placeholder="清单编码" />
                <input v-model="it.name" class="input" placeholder="项名称" />
                <input v-model.number="it.unitPrice" type="number" class="input" placeholder="单价" />
                <input v-model.number="it.deltaQty" type="number" class="input" placeholder="增减量" />
                <button type="button" class="btn btn-sm btn-danger" @click="assessItems.splice(idx, 1)">删</button>
              </div>
              <div v-if="assessResult" style="font-size: 12px; display: grid; gap: 4px">
                <div>
                  增项：<strong>¥{{ assessResult.addAmount.toLocaleString('zh-CN') }}</strong> ·
                  减项：<strong>¥{{ assessResult.deductAmount.toLocaleString('zh-CN') }}</strong> ·
                  净额：<strong style="color: var(--brand)">¥{{ assessResult.netAmount.toLocaleString('zh-CN') }}</strong>
                  <span v-if="assessResult.sectionContractAmount > 0">（占标段合同 {{ assessResult.contractImpactPct }}%）</span>
                  <span v-if="assessResult.isMajorChange" class="tag tag-err" style="margin-left: 6px">重大变更</span>
                </div>
                <div v-for="(w, wi) in assessResult.warnings" :key="wi" style="color: var(--warn)">⚠️ {{ w }}</div>
              </div>
            </div>
          </template>

          <div class="card" style="background: var(--fill-2); display: grid; gap: 8px; padding: 12px">
            <div style="display: flex; justify-content: space-between; align-items: center">
              <strong style="font-size: 13px">📎 台账附件 ({{ ledgerAttachments.length }})</strong>
              <label v-if="form.id && store.canWrite('progress')" class="btn btn-sm btn-primary" style="cursor: pointer">
                上传附件
                <input type="file" style="display: none" @change="uploadLedgerAttachment" />
              </label>
            </div>
            <div v-if="!form.id" style="font-size: 12px; color: var(--muted)">请先保存本条台账记录，再上传关联附件。</div>
            <div v-else-if="ledgerAttachments.length === 0" style="font-size: 12px; color: var(--muted)">暂无附件</div>
            <div
              v-for="att in ledgerAttachments"
              :key="att.id"
              style="display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; background: var(--card); padding: 6px 8px; border-radius: 6px; border: 1px solid var(--line)"
            >
              <span>📄 {{ att.file_name }}</span>
              <span style="display: flex; gap: 6px">
                <a class="btn btn-sm" :href="authorizedUrl(`/api/v1/projects/${projectId}/attachments/${att.id}/download`)" target="_blank">下载</a>
                <button v-if="store.canWrite('progress')" type="button" class="btn btn-sm btn-danger" @click="deleteLedgerAttachment(att.id)">删</button>
              </span>
            </div>
          </div>
        </div>
        <div class="drawer-foot">
          <button class="btn" @click="showDrawer = false">取消</button>
          <button class="btn btn-primary" @click="saveRecord">保存</button>
        </div>
      </div>
    </div>
  </div>
</template>
