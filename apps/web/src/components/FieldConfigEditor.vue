<script setup lang="ts">
/**
 * @component FieldConfigEditor
 * @description 通用自定义字段 Schema 编辑器（同时服务于新建项目向导与项目设置，支持作业单元与清单字典动态扩展字段）。
 */
import type { CustomFieldDef, CustomFieldType } from '@pmp/shared';

const props = defineProps<{
  modelValue: CustomFieldDef[];
  title: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', val: CustomFieldDef[]): void;
}>();

const typeOptions: Array<{ value: CustomFieldType; label: string }> = [
  { value: 'text', label: '单行文本' },
  { value: 'textarea', label: '多行文本' },
  { value: 'number', label: '数值' },
  { value: 'money', label: '金额' },
  { value: 'select', label: '下拉单选' },
  { value: 'date', label: '日期' },
  { value: 'boolean', label: '是/否' },
];

function addField() {
  const idx = props.modelValue.length + 1;
  emit('update:modelValue', [
    ...props.modelValue,
    {
      key: `ext_${Date.now().toString(36).slice(-4)}_${idx}`,
      label: `扩展字段${idx}`,
      type: 'text',
      showInTable: true,
      filterable: false,
      includeInTemplate: true,
    },
  ]);
}

function removeField(idx: number) {
  const next = [...props.modelValue];
  next.splice(idx, 1);
  emit('update:modelValue', next);
}

function updateOptions(field: CustomFieldDef, raw: string) {
  field.options = raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}
</script>

<template>
  <div class="card" style="background: var(--fill-2)">
    <div class="card-header">
      <h4 class="card-title">{{ title }}</h4>
      <button type="button" class="btn btn-sm btn-primary" @click="addField">+ 添加字段</button>
    </div>

    <div v-if="modelValue.length === 0" style="color: var(--muted); font-size: 13px">
      暂未配置扩展字段，仅使用系统标准基础字段。
    </div>

    <div v-else style="display: grid; gap: 8px">
      <div
        v-for="(f, idx) in modelValue"
        :key="idx"
        style="display: grid; grid-template-columns: 1.2fr 1.2fr 1fr auto; gap: 8px; align-items: center; background: var(--card); padding: 8px; border-radius: 6px; border: 1px solid var(--line)"
      >
        <div>
          <label class="field-label">中文显示名</label>
          <input v-model="f.label" class="input" placeholder="如：材质要求" />
        </div>
        <div>
          <label class="field-label">字段英文键</label>
          <input v-model="f.key" class="input" placeholder="如：material_req" />
        </div>
        <div>
          <label class="field-label">控件类型</label>
          <select v-model="f.type" class="select">
            <option v-for="t in typeOptions" :key="t.value" :value="t.value">{{ t.label }}</option>
          </select>
        </div>
        <div style="display: flex; flex-direction: column; gap: 4px; align-items: flex-end">
          <button type="button" class="btn btn-sm btn-danger" @click="removeField(idx)">删除</button>
        </div>

        <div style="grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; color: var(--text-2)">
          <label><input v-model="f.showInTable" type="checkbox" /> 列表展示</label>
          <label><input v-model="f.filterable" type="checkbox" /> 顶部可筛选</label>
          <label><input v-model="f.includeInTemplate" type="checkbox" /> 纳入示例模板</label>
          <label><input v-model="f.required" type="checkbox" /> 必填</label>
          <input
            v-if="f.type === 'select'"
            class="input"
            style="max-width: 260px"
            :value="(f.options || []).join(',')"
            placeholder="下拉选项，逗号分隔，如：甲供,乙供"
            @change="updateOptions(f, ($event.target as HTMLInputElement).value)"
          />
        </div>
      </div>
    </div>
  </div>
</template>
