<script setup lang="ts">
/**
 * @component ExcelImportModal
 * @description 智能 Excel 导入与列映射弹窗：
 * 1. 支持下载根据本项目自定义字段实时生成的 .xlsx 示例表格；
 * 2. 支持上传任意 Excel，自动识别表头并映射核心列/扩展列，未识别列可一键转为新增自定义字段。
 */
import { computed, ref } from 'vue';
import * as XLSX from 'xlsx';
import type { CustomFieldDef, ProjectSettings } from '@pmp/shared';
import { apiRequest, authorizedUrl } from '../api/client';
import { useAppStore } from '../stores/app';

const props = defineProps<{
  projectId: string;
  target: 'boq' | 'units' | 'unit_quantities';
  settings: ProjectSettings;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'imported'): void;
}>();

const store = useAppStore();
const headers = ref<string[]>([]);
const rows = ref<Array<Record<string, unknown>>>([]);
const columnMap = ref<Record<string, string>>({});
const autoCreateCols = ref<Record<string, boolean>>({});
const importing = ref(false);
const importReport = ref<{
  count: number;
  skippedCount: number;
  errors: Array<{ row: number; code: string; reason: string }>;
} | null>(null);

const targetTitle = computed(() => {
  if (props.target === 'boq') return '工程量清单字典导入';
  if (props.target === 'units') return `${props.settings.unitLabel || '作业单元'}导入`;
  return '单元工程量明细导入';
});

const targetFields = computed<Array<{ value: string; label: string }>>(() => {
  if (props.target === 'boq') {
    const l = props.settings.boqCoreLabels;
    const base = [
      { value: 'code', label: `${l.code}（必填）` },
      { value: 'category', label: l.category },
      { value: 'name', label: `${l.name}（必填）` },
      { value: 'spec', label: l.spec },
      { value: 'unit', label: l.unit },
      { value: 'unitPrice', label: l.unitPrice },
      { value: 'workContent', label: '工作内容' },
      { value: 'calcRule', label: '计算规则' },
    ];
    const ext = (props.settings.boqFields || []).map((f) => ({ value: `custom:${f.key}`, label: `[扩展] ${f.label}` }));
    return [...base, ...ext];
  }
  if (props.target === 'units') {
    const base = [
      { value: 'code', label: `${props.settings.unitLabel}编码（必填）` },
      { value: 'name', label: `${props.settings.unitLabel}名称（必填）` },
      { value: 'sectionCode', label: `所属${props.settings.sectionLabel}编码` },
      { value: 'region', label: '所属区域' },
      { value: 'drawingNo', label: '图纸号' },
      { value: 'estimatedAmount', label: '估算金额(元)' },
      { value: 'plannedStartDate', label: '计划开始日期' },
      { value: 'plannedEndDate', label: '计划完成日期' },
    ];
    const ext = (props.settings.unitFields || []).map((f) => ({ value: `custom:${f.key}`, label: `[扩展] ${f.label}` }));
    return [...base, ...ext];
  }
  return [
    { value: 'unitCode', label: `${props.settings.unitLabel}编码（必填）` },
    { value: 'boqCode', label: '清单编码（必填）' },
    { value: 'quantity', label: '工程数量（必填）' },
    { value: 'unitPrice', label: '单价(元,留空取清单价)' },
  ];
});

function downloadTemplate() {
  window.open(authorizedUrl(`/api/v1/projects/${props.projectId}/import/template?target=${props.target}`), '_blank');
}

async function onFileChange(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const parsed = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
  rows.value = parsed;
  headers.value = parsed.length > 0 ? Object.keys(parsed[0]) : [];
  importReport.value = null;

  // 按中文标签或别名自动匹配表头
  const nextMap: Record<string, string> = {};
  const nextAuto: Record<string, boolean> = {};
  for (const h of headers.value) {
    const norm = h.replace(/（.*?）|\(.*?\)|\s+/g, '').toLowerCase();
    const matched = targetFields.value.find((tf) => {
      const tNorm = tf.label.replace(/（.*?）|\(.*?\)|\[扩展\]|\s+/g, '').toLowerCase();
      return norm === tNorm || norm.includes(tNorm) || tNorm.includes(norm);
    });
    if (matched) {
      nextMap[h] = matched.value;
    } else {
      nextMap[h] = '';
      if (props.target !== 'unit_quantities') nextAuto[h] = false;
    }
  }
  columnMap.value = nextMap;
  autoCreateCols.value = nextAuto;
}

async function commitImport() {
  if (rows.value.length === 0) return;
  importing.value = true;
  try {
    const finalMap = { ...columnMap.value };
    const newCustomFields: CustomFieldDef[] = [];

    for (const [col, shouldCreate] of Object.entries(autoCreateCols.value)) {
      if (shouldCreate && !finalMap[col]) {
        const key = `col_${Math.abs(
          col.split('').reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) | 0, 7),
        ).toString(36)}`;
        finalMap[col] = `custom:${key}`;
        newCustomFields.push({
          key,
          label: col,
          type: 'text',
          showInTable: true,
          includeInTemplate: true,
        });
      }
    }

    const res = await apiRequest<{
      count: number;
      skippedCount?: number;
      errors?: Array<{ row: number; code: string; reason: string }>;
      settings: ProjectSettings;
    }>(
      `/api/v1/projects/${props.projectId}/import/commit`,
      {
        method: 'POST',
        body: {
          target: props.target,
          rows: rows.value,
          columnMap: finalMap,
          newCustomFields,
        },
      },
    );
    if (store.currentProject) {
      store.currentProject.settings = res.settings;
    }
    const skippedCount = res.skippedCount || 0;
    if (skippedCount > 0) {
      importReport.value = {
        count: res.count,
        skippedCount,
        errors: res.errors || [],
      };
      if (res.count > 0) {
        emit('imported');
        store.toast(`已导入 ${res.count} 条，跳过 ${skippedCount} 条异常行`, 'warn');
      } else {
        store.toast(`未导入任何记录，共拦截 ${skippedCount} 条异常行`, 'err');
      }
      return;
    }
    store.toast(`成功导入 ${res.count} 条记录`, 'ok');
    emit('imported');
    emit('close');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    importing.value = false;
  }
}
</script>

<template>
  <div class="overlay-mask center" @click.self="emit('close')">
    <div class="modal-box" style="width: min(860px, 100%)">
      <div class="modal-head">
        <strong>{{ targetTitle }}（动态模板 & 智能列映射）</strong>
        <button class="btn btn-sm" @click="emit('close')">关闭</button>
      </div>

      <div class="modal-body" style="display: grid; gap: 14px">
        <div class="card" style="background: var(--brand-weak-2); border-color: var(--brand-weak)">
          <div style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px">
            <div style="font-size: 13px">
              <strong>第一步：</strong>可下载本项目专属动态模板填写，或直接上传您现有的 Excel 文件进行表头映射。
            </div>
            <button type="button" class="btn btn-sm btn-primary" @click="downloadTemplate">下载本项目示例表格 (.xlsx)</button>
          </div>
        </div>

        <div>
          <label class="field-label">第二步：选择本地 Excel / CSV 文件（解析首张工作表）</label>
          <input type="file" accept=".xlsx,.xls,.csv" class="input" @change="onFileChange" />
        </div>

        <div v-if="headers.length > 0">
          <div style="display: flex; justify-content: space-between; margin-bottom: 8px; font-size: 13px">
            <strong>第三步：确认列映射关系（共解析 {{ rows.length }} 行数据）</strong>
            <span style="color: var(--muted)">未匹配列可勾选“自动新增为扩展字段”</span>
          </div>

          <div class="table-wrap" style="max-height: 260px">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Excel 原列名</th>
                  <th>首行示例值</th>
                  <th>映射至系统/扩展字段</th>
                  <th v-if="target !== 'unit_quantities'">未匹配时自动建字段</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="h in headers" :key="h">
                  <td><strong>{{ h }}</strong></td>
                  <td style="color: var(--muted)">{{ String(rows[0]?.[h] ?? '').slice(0, 30) }}</td>
                  <td>
                    <select v-model="columnMap[h]" class="select">
                      <option value="">-- 忽略该列 --</option>
                      <option v-for="tf in targetFields" :key="tf.value" :value="tf.value">{{ tf.label }}</option>
                    </select>
                  </td>
                  <td v-if="target !== 'unit_quantities'">
                    <label v-if="!columnMap[h]" style="font-size: 12px; color: var(--brand)">
                      <input v-model="autoCreateCols[h]" type="checkbox" /> 新增为扩展字段
                    </label>
                    <span v-else style="color: var(--ok); font-size: 12px">已映射</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <div
          v-if="importReport"
          class="card"
          :style="{
            background: importReport.count > 0 ? 'var(--warn-weak)' : 'var(--err-weak)',
            borderColor: importReport.count > 0 ? 'var(--warn)' : 'var(--err)',
            color: 'var(--text)',
          }"
        >
          <div style="font-size: 13px; margin-bottom: 6px">
            <strong>导入校验结果：</strong>
            成功入库 <strong>{{ importReport.count }}</strong> 条，跳过/拦截
            <strong :style="{ color: importReport.count > 0 ? 'var(--warn)' : 'var(--err)' }">
              {{ importReport.skippedCount }}
            </strong>
            条异常行。
          </div>
          <ul style="margin: 0; padding-left: 18px; font-size: 12px; display: grid; gap: 4px; max-height: 160px; overflow-y: auto">
            <li v-for="(err, idx) in importReport.errors.slice(0, 50)" :key="idx">
              第 {{ err.row }} 行 [<code>{{ err.code }}</code>]：{{ err.reason }}
            </li>
            <li v-if="importReport.errors.length > 50" style="color: var(--muted)">
              …其余 {{ importReport.errors.length - 50 }} 条已省略
            </li>
          </ul>
        </div>
      </div>

      <div class="modal-foot">
        <button class="btn" @click="emit('close')">{{ importReport ? '关闭' : '取消' }}</button>
        <button class="btn btn-primary" :disabled="rows.length === 0 || importing" @click="commitImport">
          {{ importing ? '正在导入...' : `确认导入 (${rows.length} 行)` }}
        </button>
      </div>
    </div>
  </div>
</template>
