<script setup lang="ts">
/**
 * @view DocumentsView
 * @description 自定义文档模板与电子签章中心：
 *              支持 .docx / .xlsx / HTML 模板导入与字段映射、PNG 印章去白底与在线制章、
 *              规格字段预填与手工微调、权限用章与自动归档留痕、方案 A 在线 A4 预览及打印 PDF。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import type {
  DocBizType,
  DocGenerationRecord,
  DocSealPlacement,
  DocSealRecord,
  DocTemplateRecord,
  DocVariableItem,
  ProjectRoleCode,
} from '@pmp/shared';
import { apiRequest, apiUploadForm, authorizedUrl } from '../api/client';
import { useAppStore } from '../stores/app';
import { clonePlain } from '../utils/clone';
import { generateOfficialSealPng, removeWhiteBgToPngFile } from '../utils/seal-canvas';
import DocSealStudio from '../components/DocSealStudio.vue';

const route = useRoute();
const store = useAppStore();
const projectId = computed(() => String(route.params.projectId));

const activeTab = ref<'generate' | 'templates' | 'seals' | 'generations'>('generate');

const templates = ref<DocTemplateRecord[]>([]);
const seals = ref<DocSealRecord[]>([]);
const generations = ref<DocGenerationRecord[]>([]);
const variables = ref<DocVariableItem[]>([]);

// ================== 生成文档工作台 ==================
const genForm = reactive<{
  templateId: string;
  bizType: DocBizType;
  bizId: string;
  title: string;
  docNo: string;
  archiveToAttachment: boolean;
}>({
  templateId: '',
  bizType: 'general',
  bizId: '',
  title: '',
  docNo: '',
  archiveToAttachment: true,
});

const fieldValues = ref<Record<string, string>>({});
const loopItems = ref<Record<string, unknown>[]>([]);
const sealBindings = ref<Record<string, string>>({});
const contextOptions = ref<{
  sections: Array<Record<string, unknown>>;
  units: Array<Record<string, unknown>>;
  ledgers: Array<Record<string, unknown>>;
  settlements: Array<Record<string, unknown>>;
}>({ sections: [], units: [], ledgers: [], settlements: [] });
const generating = ref(false);
const activePreviewGen = ref<DocGenerationRecord | null>(null);

const selectedTemplate = computed(() => templates.value.find((t) => t.id === genForm.templateId) || null);
const canWriteDoc = computed(() => store.canWrite('notice'));

const roleLabels: Array<{ code: ProjectRoleCode; label: string }> = [
  { code: 'owner_admin', label: '建设单位管理员' },
  { code: 'owner_staff', label: '建设单位成员' },
  { code: 'supervisor', label: '监理工程师' },
  { code: 'contractor_pm', label: '施工项目经理' },
  { code: 'contractor_doc', label: '施工资料员' },
];

async function loadAll() {
  const [tplRes, sealRes, genRes, varRes] = await Promise.all([
    apiRequest<DocTemplateRecord[]>(`/api/v1/projects/${projectId.value}/docs/templates`),
    apiRequest<DocSealRecord[]>(`/api/v1/projects/${projectId.value}/docs/seals`),
    apiRequest<DocGenerationRecord[]>(`/api/v1/projects/${projectId.value}/docs/generations`),
    apiRequest<DocVariableItem[]>(`/api/v1/projects/${projectId.value}/docs/variables`),
  ]);
  templates.value = tplRes;
  seals.value = sealRes;
  generations.value = genRes;
  variables.value = varRes;

  const qBizType = route.query.bizType ? (String(route.query.bizType) as DocBizType) : undefined;
  const qBizId = route.query.bizId ? String(route.query.bizId) : undefined;
  const qTplId = route.query.templateId ? String(route.query.templateId) : undefined;
  const qTitle = route.query.title ? String(route.query.title) : undefined;
  if (qBizType) genForm.bizType = qBizType;
  if (qBizId) genForm.bizId = qBizId;
  if (qTplId && templates.value.some((t) => t.id === qTplId)) {
    genForm.templateId = qTplId;
  } else if (!genForm.templateId && templates.value.length > 0) {
    const matched = qBizType
      ? templates.value.find((t) => t.bizType === qBizType && t.isActive)
      : undefined;
    genForm.templateId = (matched || templates.value[0]).id;
  }

  await refreshPreviewContext();
  if (qTitle) genForm.title = qTitle;
}

async function refreshPreviewContext() {
  try {
    const res = await apiRequest<{
      bizType: DocBizType;
      bizId: string;
      defaultTitle: string;
      defaultDocNo: string;
      prefilled: Record<string, string>;
      items: Record<string, unknown>[];
      options: typeof contextOptions.value;
    }>(`/api/v1/projects/${projectId.value}/docs/preview-context`, {
      method: 'POST',
      body: {
        templateId: genForm.templateId || undefined,
        bizType: genForm.bizType,
        bizId: genForm.bizId || undefined,
      },
    });
    contextOptions.value = res.options;
    genForm.title = res.defaultTitle;
    genForm.docNo = res.defaultDocNo;
    fieldValues.value = { ...res.prefilled };
    loopItems.value = res.items || [];

    // 重置槽位默认电子章
    const nextSealMap: Record<string, string> = {};
    for (const slot of selectedTemplate.value?.sealSlots || []) {
      const def = seals.value.find((s) => s.id === slot.defaultSealId && s.canUse);
      nextSealMap[slot.code] = def ? def.id : sealBindings.value[slot.code] || '';
    }
    sealBindings.value = nextSealMap;
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

watch(() => [genForm.templateId, genForm.bizType, genForm.bizId], () => {
  if (activeTab.value === 'generate') {
    refreshPreviewContext();
  }
});

async function handleGenerate() {
  if (!genForm.templateId) {
    store.toast('请先选择或导入至少一个文档模板', 'err');
    return;
  }
  // 检查选中的印章是否需要二次确认
  const usedSeals = Object.values(sealBindings.value)
    .map((id) => seals.value.find((s) => s.id === id))
    .filter((s): s is DocSealRecord => Boolean(s));
  if (usedSeals.some((s) => s.requireConfirm)) {
    const names = usedSeals.map((s) => `「${s.name}」`).join('、');
    if (!window.confirm(`确认加盖电子章 ${names} 并生成正式文档「${genForm.title}」？本次用章将记入安全审计台账。`)) {
      return;
    }
  }

  generating.value = true;
  try {
    const created = await apiRequest<DocGenerationRecord>(`/api/v1/projects/${projectId.value}/docs/generate`, {
      method: 'POST',
      body: {
        templateId: genForm.templateId,
        bizType: genForm.bizType,
        bizId: genForm.bizId,
        title: genForm.title,
        docNo: genForm.docNo,
        values: fieldValues.value,
        items: loopItems.value,
        sealBindings: sealBindings.value,
        archiveToAttachment: genForm.archiveToAttachment,
      },
    });
    activePreviewGen.value = created;
    generations.value = [created, ...generations.value];
    store.toast('文档已生成并登记留痕', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    generating.value = false;
  }
}

function addLoopRow() {
  loopItems.value.push({ boq_code: '', boq_name: '', spec: '', unit: '', unit_price: 0, quantity: 0, amount: 0 });
}

function removeLoopRow(idx: number) {
  loopItems.value.splice(idx, 1);
}

function printPreview() {
  window.print();
}

// ================== 模板中心 ==================
const showUploadModal = ref(false);
const uploadForm = reactive<{
  name: string;
  category: string;
  bizType: DocBizType;
  format: 'docx' | 'xlsx' | 'html';
  description: string;
  tagsText: string;
  htmlContent: string;
}>({
  name: '',
  category: '工程文书',
  bizType: 'ledger',
  format: 'docx',
  description: '',
  tagsText: '',
  htmlContent: '',
});
const uploadFile = ref<File | null>(null);
const uploadingTpl = ref(false);
const analyzingTpl = ref(false);
const tplTagFilter = ref('');

// 可视化盖章工坊 & 防伪核验
const showStudio = ref(false);
const showVerifyModal = ref(false);
const verifyInputCode = ref('');
const verifyResult = ref<Record<string, unknown> | null>(null);
const studioPlacements = ref<DocSealPlacement[]>([]);

const filteredTemplates = computed(() => {
  const kw = tplTagFilter.value.trim().toLowerCase();
  if (!kw) return templates.value;
  return templates.value.filter((t) => `${t.name} ${t.category} ${(t.tags || []).join(' ')}`.toLowerCase().includes(kw));
});

async function runAnalyzeTemplate() {
  analyzingTpl.value = true;
  try {
    let res: { suggestedName: string; category: string; bizType: DocBizType; tags: string[]; mode: string };
    if (uploadFile.value) {
      const fd = new FormData();
      fd.append('file', uploadFile.value);
      res = await apiUploadForm(`/api/v1/projects/${projectId.value}/docs/templates/analyze`, fd);
    } else {
      res = await apiRequest(`/api/v1/projects/${projectId.value}/docs/templates/analyze`, {
        method: 'POST',
        body: { fileName: uploadForm.name || 'template.html', textContent: uploadForm.htmlContent },
      });
    }
    if (!uploadForm.name && res.suggestedName) uploadForm.name = res.suggestedName;
    if (res.category) uploadForm.category = res.category;
    if (res.bizType) uploadForm.bizType = res.bizType;
    if (Array.isArray(res.tags)) uploadForm.tagsText = res.tags.join(', ');
    store.toast(`模板分析完成（${res.mode === 'llm' ? 'AI 智能' : '本地规则'}），已填充推荐分类与标签`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    analyzingTpl.value = false;
  }
}

async function runVerifyCode() {
  if (!verifyInputCode.value.trim()) return;
  try {
    verifyResult.value = await apiRequest<Record<string, unknown>>(
      `/api/v1/projects/${projectId.value}/docs/verify/${encodeURIComponent(verifyInputCode.value.trim())}`,
    );
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function voidGeneration(g: DocGenerationRecord) {
  const reason = prompt(`请输入作废「${g.title}」的原因`, '信息变更重新签发');
  if (!reason) return;
  await apiRequest(`/api/v1/projects/${projectId.value}/docs/generations/${g.id}/void`, {
    method: 'PATCH',
    body: { reason },
  });
  await loadAll();
  store.toast('已作废该签发记录并写入审计日志', 'ok');
}

async function handleStudioIssue(payload: { placements: DocSealPlacement[]; sealGrantTokens: Record<string, string> }) {
  showStudio.value = false;
  studioPlacements.value = payload.placements;
  try {
    const created = await apiRequest<DocGenerationRecord>(`/api/v1/projects/${projectId.value}/docs/generate`, {
      method: 'POST',
      body: {
        templateId: genForm.templateId,
        bizType: genForm.bizType,
        bizId: genForm.bizId || undefined,
        title: genForm.title,
        docNo: genForm.docNo,
        values: fieldValues.value,
        items: loopItems.value,
        sealBindings: sealBindings.value,
        sealGrantTokens: payload.sealGrantTokens,
        placements: payload.placements,
        archiveToAttachment: genForm.archiveToAttachment,
      },
    });
    activePreviewGen.value = created;
    await loadAll();
    store.toast(`签发成功！防伪核验码：${created.verifyCode || ''}`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

const editingTpl = ref<DocTemplateRecord | null>(null);
const showVarDrawer = ref(false);

async function importPresets(preset: 'all' | 'notice_html' | 'change_docx' | 'settlement_xlsx') {
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/docs/templates/preset`, {
      method: 'POST',
      body: { preset },
    });
    await loadAll();
    store.toast('内置通用样板模板已加载到本项目', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function onTplFilePicked(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0] || null;
  uploadFile.value = f;
  if (f) {
    if (!uploadForm.name) uploadForm.name = f.name.replace(/\.(docx|xlsx|html?)$/i, '');
    const lower = f.name.toLowerCase();
    if (lower.endsWith('.xlsx')) uploadForm.format = 'xlsx';
    else if (lower.endsWith('.html') || lower.endsWith('.htm')) uploadForm.format = 'html';
    else uploadForm.format = 'docx';
  }
}

async function submitTemplateUpload() {
  uploadingTpl.value = true;
  try {
    if (uploadFile.value) {
      const fd = new FormData();
      fd.append('name', uploadForm.name);
      fd.append('category', uploadForm.category);
      fd.append('bizType', uploadForm.bizType);
      fd.append('description', uploadForm.description);
      fd.append('tags', uploadForm.tagsText);
      fd.append('file', uploadFile.value);
      await apiUploadForm(`/api/v1/projects/${projectId.value}/docs/templates`, fd);
    } else {
      await apiRequest(`/api/v1/projects/${projectId.value}/docs/templates`, {
        method: 'POST',
        body: {
          ...uploadForm,
          tags: uploadForm.tagsText.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
        },
      });
    }
    showUploadModal.value = false;
    uploadFile.value = null;
    uploadForm.name = '';
    uploadForm.htmlContent = '';
    await loadAll();
    store.toast('模板已导入并自动扫描字段映射', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    uploadingTpl.value = false;
  }
}

function openEditTemplate(t: DocTemplateRecord) {
  editingTpl.value = clonePlain(t);
}

async function saveTemplateMapping() {
  if (!editingTpl.value) return;
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/docs/templates/${editingTpl.value.id}`, {
      method: 'PATCH',
      body: {
        name: editingTpl.value.name,
        category: editingTpl.value.category,
        bizType: editingTpl.value.bizType,
        description: editingTpl.value.description,
        htmlContent: editingTpl.value.htmlContent,
        fieldsSchema: editingTpl.value.fieldsSchema,
        sealSlots: editingTpl.value.sealSlots,
        isActive: editingTpl.value.isActive,
      },
    });
    editingTpl.value = null;
    await loadAll();
    store.toast('模板映射与版本号已更新', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function deleteTemplate(id: string) {
  if (!window.confirm('确认删除该文档模板？已生成的历史记录仍会保留。')) return;
  try {
    await apiRequest(`/api/v1/projects/${projectId.value}/docs/templates/${id}`, { method: 'DELETE' });
    await loadAll();
    store.toast('模板已删除', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

function copyVarToken(path: string) {
  const token = `{{${path}}}`;
  navigator.clipboard?.writeText(token);
  store.toast(`已复制占位符 ${token}`, 'ok');
}

// ================== 电子章库 ==================
const sealUploadForm = reactive({
  name: '',
  ownerOrg: '',
  sealType: '公章',
  widthMm: 42,
  heightMm: 42,
  autoRemoveBg: true,
  requireConfirm: true,
  pin: '',
  allowedRoles: ['owner_admin', 'owner_staff'] as ProjectRoleCode[],
});
const sealPickedFile = ref<File | null>(null);
const sealPickedPreview = ref('');

const sealMakerForm = reactive({
  orgName: '建设单位工程管理部',
  subText: '工程资料专用章',
  code: '',
  shape: 'circle' as 'circle' | 'oval',
  color: '#d92121',
  widthMm: 42,
  heightMm: 42,
  pin: '',
  allowedRoles: ['owner_admin', 'owner_staff'] as ProjectRoleCode[],
});
const sealMakerPreview = ref('');
const sealMakerFile = ref<File | null>(null);

async function onSealFileSelected(e: Event) {
  const raw = (e.target as HTMLInputElement).files?.[0] || null;
  if (!raw) return;
  try {
    if (sealUploadForm.autoRemoveBg) {
      const processed = await removeWhiteBgToPngFile(raw);
      sealPickedFile.value = processed.file;
      sealPickedPreview.value = processed.previewUrl;
    } else {
      sealPickedFile.value = raw;
      sealPickedPreview.value = URL.createObjectURL(raw);
    }
    if (!sealUploadForm.name) sealUploadForm.name = raw.name.replace(/\.[^.]+$/, '');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function submitUploadedSeal() {
  if (!sealPickedFile.value || !sealUploadForm.name) {
    store.toast('请填写印章名称并选择印章图片', 'err');
    return;
  }
  try {
    const fd = new FormData();
    fd.append('name', sealUploadForm.name);
    fd.append('ownerOrg', sealUploadForm.ownerOrg);
    fd.append('sealType', sealUploadForm.sealType);
    fd.append('widthMm', String(sealUploadForm.widthMm));
    fd.append('heightMm', String(sealUploadForm.heightMm));
    fd.append('requireConfirm', String(sealUploadForm.requireConfirm));
    fd.append('allowedRoles', JSON.stringify(sealUploadForm.allowedRoles));
    if (sealUploadForm.pin.trim()) fd.append('pin', sealUploadForm.pin.trim());
    fd.append('file', sealPickedFile.value);
    await apiUploadForm(`/api/v1/projects/${projectId.value}/docs/seals`, fd);
    sealPickedFile.value = null;
    sealPickedPreview.value = '';
    sealUploadForm.name = '';
    sealUploadForm.pin = '';
    await loadAll();
    store.toast('电子章已入库并完成权限绑定', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function previewGeneratedSeal() {
  const res = await generateOfficialSealPng({
    orgName: sealMakerForm.orgName,
    subText: sealMakerForm.subText,
    code: sealMakerForm.code,
    shape: sealMakerForm.shape,
    color: sealMakerForm.color,
  });
  sealMakerFile.value = res.file;
  sealMakerPreview.value = res.previewUrl;
}

async function submitGeneratedSeal() {
  if (!sealMakerFile.value) await previewGeneratedSeal();
  if (!sealMakerFile.value) return;
  try {
    const fd = new FormData();
    fd.append('name', `${sealMakerForm.orgName}-${sealMakerForm.subText}`);
    fd.append('ownerOrg', sealMakerForm.orgName);
    fd.append('sealType', sealMakerForm.subText);
    fd.append('widthMm', String(sealMakerForm.widthMm));
    fd.append('heightMm', String(sealMakerForm.shape === 'oval' ? Math.round(sealMakerForm.widthMm * 0.72) : sealMakerForm.heightMm));
    fd.append('requireConfirm', 'true');
    fd.append('allowedRoles', JSON.stringify(sealMakerForm.allowedRoles));
    if (sealMakerForm.pin.trim()) fd.append('pin', sealMakerForm.pin.trim());
    fd.append('file', sealMakerFile.value);
    await apiUploadForm(`/api/v1/projects/${projectId.value}/docs/seals`, fd);
    sealMakerForm.pin = '';
    await loadAll();
    store.toast('在线制作电子章已入库', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function toggleSealActive(s: DocSealRecord) {
  await apiRequest(`/api/v1/projects/${projectId.value}/docs/seals/${s.id}`, {
    method: 'PATCH',
    body: { isActive: !s.isActive },
  });
  await loadAll();
}

async function deleteSeal(id: string) {
  if (!window.confirm('确认删除该电子章？')) return;
  await apiRequest(`/api/v1/projects/${projectId.value}/docs/seals/${id}`, { method: 'DELETE' });
  await loadAll();
  store.toast('电子章已删除', 'ok');
}

function toggleRole(list: ProjectRoleCode[], role: ProjectRoleCode) {
  const idx = list.indexOf(role);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(role);
}

onMounted(async () => {
  await loadAll();
  await previewGeneratedSeal();
});
watch(projectId, loadAll);
</script>

<template>
  <div class="page-wrap">
    <div class="page-head no-print">
      <div>
        <h2 class="page-title">文档与签章</h2>
        <div class="page-sub">支持 Word / Excel / HTML 模板导入、规格字段填充、受控电子签章与防伪核验</div>
      </div>
      <div class="toolbar-row">
        <button class="btn" @click="showVerifyModal = true; verifyResult = null">防伪核验</button>
        <button class="btn" @click="showVarDrawer = !showVarDrawer">字段字典</button>
        <button v-if="canWriteDoc" class="btn" @click="importPresets('all')">加载内置样板</button>
        <button v-if="canWriteDoc" class="btn btn-primary" @click="activeTab = 'templates'; showUploadModal = true">
          导入模板
        </button>
      </div>
    </div>

    <div class="card no-print" style="padding-top: 4px; padding-bottom: 4px">
      <div class="tabs" style="margin-bottom: 0; border-bottom: none">
        <button class="tab-btn" :class="{ active: activeTab === 'generate' }" @click="activeTab = 'generate'">生成与签发</button>
        <button class="tab-btn" :class="{ active: activeTab === 'templates' }" @click="activeTab = 'templates'">
          模板库 <span class="tab-badge">{{ templates.length }}</span>
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'seals' }" @click="activeTab = 'seals'">
          电子印章 <span class="tab-badge">{{ seals.length }}</span>
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'generations' }" @click="activeTab = 'generations'">
          签发台账 <span class="tab-badge">{{ generations.length }}</span>
        </button>
      </div>
    </div>

    <!-- 规格变量字典速查面板 -->
    <div v-if="showVarDrawer" class="card no-print">
      <div class="card-header">
        <strong>项目规格字段与占位符字典（点击可直接复制写入 Word/Excel 模板）</strong>
        <button class="btn btn-sm" @click="showVarDrawer = false">收起</button>
      </div>
      <div style="display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px">
        <span class="tag tag-info">明细行循环语法：&#123;&#123;#items&#125;&#125; ... &#123;&#123;/items&#125;&#125;</span>
        <span class="tag tag-warn">电子章占位语法：&#123;&#123;%seal:owner&#125;&#125;（发包人） / &#123;&#123;%seal:supervisor&#125;&#125;（监理）</span>
      </div>
      <div class="grid-12" style="gap: 8px; max-height: 220px; overflow-y: auto">
        <button
          v-for="v in variables"
          :key="v.path"
          class="col-4 btn btn-sm"
          style="justify-content: space-between; text-align: left"
          @click="copyVarToken(v.path)"
        >
          <span>{{ v.label }}</span>
          <code style="font-size: 11px; color: var(--brand)">&#123;&#123;{{ v.path }}&#125;&#125;</code>
        </button>
      </div>
    </div>

    <!-- ==================== Tab 1: 生成文档 ==================== -->
    <div v-if="activeTab === 'generate'" class="grid-12" style="gap: 16px">
      <!-- 左侧配置与表单 -->
      <div class="col-5 card no-print" style="display: grid; gap: 12px; align-content: start">
        <div v-if="templates.length === 0" style="padding: 18px; background: var(--fill-2); border-radius: 8px; text-align: center">
          <p style="margin: 0 0 10px; color: var(--muted)">当前项目还没有文档模板，可先一键加载 3 套通用样板或上传自有模板。</p>
          <button v-if="canWriteDoc" class="btn btn-primary btn-sm" @click="importPresets('all')">一键加载 3 套通用样板</button>
        </div>

        <template v-else>
          <div>
            <label class="field-label">1. 选择文档模板</label>
            <select v-model="genForm.templateId" class="select">
              <option v-for="t in templates" :key="t.id" :value="t.id">
                [{{ t.format.toUpperCase() }}] {{ t.name }} (v{{ t.version }})
              </option>
            </select>
          </div>

          <div class="grid-12" style="gap: 8px">
            <div class="col-5">
              <label class="field-label">2. 关联数据源类型</label>
              <select v-model="genForm.bizType" class="select">
                <option value="general">项目基础数据</option>
                <option value="section">标段合同信息</option>
                <option value="unit">作业单元及工程量</option>
                <option value="ledger">台账与通知单据</option>
                <option value="settlement">月度结算核验单</option>
              </select>
            </div>
            <div class="col-7">
              <label class="field-label">选择关联记录</label>
              <select v-if="genForm.bizType === 'section'" v-model="genForm.bizId" class="select">
                <option value="">-- 请选择标段 --</option>
                <option v-for="s in contextOptions.sections" :key="String(s.id)" :value="String(s.id)">
                  {{ s.code }} {{ s.name }}
                </option>
              </select>
              <select v-else-if="genForm.bizType === 'unit'" v-model="genForm.bizId" class="select">
                <option value="">-- 请选择作业单元 --</option>
                <option v-for="u in contextOptions.units" :key="String(u.id)" :value="String(u.id)">
                  {{ u.code }} {{ u.name }}
                </option>
              </select>
              <select v-else-if="genForm.bizType === 'ledger'" v-model="genForm.bizId" class="select">
                <option value="">-- 请选择台账记录 --</option>
                <option v-for="l in contextOptions.ledgers" :key="String(l.id)" :value="String(l.id)">
                  [{{ l.record_no || '无号' }}] {{ l.title }}
                </option>
              </select>
              <select v-else-if="genForm.bizType === 'settlement'" v-model="genForm.bizId" class="select">
                <option value="">-- 请选择结算记录 --</option>
                <option v-for="sm in contextOptions.settlements" :key="String(sm.id)" :value="String(sm.id)">
                  {{ sm.month }}（实付 ¥{{ Number(sm.actual_pay || 0).toLocaleString('zh-CN') }}）
                </option>
              </select>
              <input v-else class="input" disabled value="使用项目全局上下文" />
            </div>
          </div>

          <div class="grid-12" style="gap: 8px">
            <div class="col-8"><label class="field-label">文档输出标题</label><input v-model="genForm.title" class="input" /></div>
            <div class="col-4"><label class="field-label">文档编号</label><input v-model="genForm.docNo" class="input" /></div>
          </div>

          <!-- 3. 规格字段预填与微调 -->
          <div style="border-top: 1px solid var(--border); padding-top: 10px">
            <div style="font-weight: 600; font-size: 13px; margin-bottom: 8px">
              3. 规格字段校对（已自动填充，可临时微调）
            </div>
            <div style="display: grid; gap: 8px; max-height: 260px; overflow-y: auto; padding-right: 4px">
              <div v-for="f in (selectedTemplate?.fieldsSchema || []).filter((x) => !x.isLoopItem)" :key="f.placeholder">
                <label class="field-label">
                  {{ f.label }}
                  <span style="color: var(--muted); font-weight: 400">({{ f.sourcePath || '人工填写' }})</span>
                </label>
                <input v-model="fieldValues[f.placeholder]" class="input" />
              </div>
            </div>
          </div>

          <!-- 明细循环表 -->
          <div v-if="(selectedTemplate?.fieldsSchema || []).some((x) => x.isLoopItem)" style="border-top: 1px solid var(--border); padding-top: 10px">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px">
              <strong style="font-size: 13px">明细行数据 ({{ loopItems.length }} 行)</strong>
              <button class="btn btn-sm" @click="addLoopRow">+ 加一行</button>
            </div>
            <div class="table-wrap" style="max-height: 180px">
              <table class="data-table">
                <thead>
                  <tr><th>编码</th><th>名称</th><th>数量</th><th>合价</th><th></th></tr>
                </thead>
                <tbody>
                  <tr v-for="(row, idx) in loopItems" :key="idx">
                    <td><input v-model="row.boq_code" class="input" style="padding: 3px 6px" /></td>
                    <td><input v-model="row.boq_name" class="input" style="padding: 3px 6px" /></td>
                    <td><input v-model.number="row.quantity" type="number" class="input" style="padding: 3px 6px; width: 70px" /></td>
                    <td><input v-model.number="row.amount" type="number" class="input" style="padding: 3px 6px; width: 85px" /></td>
                    <td><button class="btn btn-sm" @click="removeLoopRow(idx)">删</button></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <!-- 4. 电子章加盖选择 -->
          <div v-if="(selectedTemplate?.sealSlots || []).length > 0" style="border-top: 1px solid var(--border); padding-top: 10px">
            <div style="font-weight: 600; font-size: 13px; margin-bottom: 8px">4. 选择加盖电子章（仅展示当前角色可用印章）</div>
            <div style="display: grid; gap: 8px">
              <div v-for="slot in selectedTemplate?.sealSlots || []" :key="slot.code">
                <label class="field-label">{{ slot.label }} (&#123;&#123;%seal:{{ slot.code }}&#125;&#125;)</label>
                <select v-model="sealBindings[slot.code]" class="select">
                  <option value="">暂不加盖电子章（保留空白落款）</option>
                  <option v-for="s in seals" :key="s.id" :value="s.id" :disabled="!s.canUse">
                    {{ s.name }} {{ s.canUse ? `(${s.widthMm}mm)` : '【当前角色无用章权限/已停用】' }}
                  </option>
                </select>
              </div>
            </div>
          </div>

          <label style="display: flex; align-items: center; gap: 6px; font-size: 13px">
            <input v-model="genForm.archiveToAttachment" type="checkbox" />
            <span>同步归档为项目/关联单据附件</span>
          </label>

          <button v-if="canWriteDoc" class="btn btn-primary" :disabled="generating" @click="handleGenerate">
            {{ generating ? '正在生成文档并加盖印章...' : `一键生成 ${selectedTemplate?.format.toUpperCase() || ''} 文档` }}
          </button>
        </template>
      </div>

      <!-- 右侧实时生成结果与方案 A A4 在线预览/打印区 -->
      <div class="col-7 card">
        <div class="card-header no-print">
          <strong>在线预览与 PDF 导出（方案 A 高保真打印）</strong>
          <div v-if="activePreviewGen" style="display: flex; gap: 8px">
            <a
              class="btn btn-sm btn-primary"
              :href="authorizedUrl(`/api/v1/projects/${projectId}/docs/generations/${activePreviewGen.id}/download`)"
            >
              下载 {{ activePreviewGen.format.toUpperCase() }} 原文件
            </a>
            <button class="btn btn-sm" @click="studioPlacements = activePreviewGen.placements || []; showStudio = true">盖章工坊 / 导出 PDF</button>
            <button class="btn btn-sm" @click="printPreview">打印 / 另存 PDF</button>
          </div>
        </div>

        <div v-if="!activePreviewGen" style="padding: 48px 20px; text-align: center; color: var(--muted)">
          <div style="font-size: 13px; color: var(--muted); margin-bottom: 8px">待预览</div>
          <div>在左侧选择模板与关联记录并点击“一键生成”，即可在此实时预览 A4 排版效果、加盖红章印迹并下载源文件。</div>
        </div>

        <div v-else>
          <div class="no-print" style="margin-bottom: 10px; font-size: 12px; color: var(--muted); display: flex; gap: 14px; flex-wrap: wrap">
            <span>文件名：<strong>{{ activePreviewGen.fileName }}</strong></span>
            <span>用章数：<strong>{{ activePreviewGen.sealIds.length }} 枚</strong></span>
            <span>SHA-256：<code>{{ activePreviewGen.fileSha256.slice(0, 16) }}...</code></span>
          </div>
          <div class="doc-a4-preview-stage" v-html="activePreviewGen.renderedHtml" />
        </div>
      </div>
    </div>

    <!-- ==================== Tab 2: 模板中心 ==================== -->
    <div v-else-if="activeTab === 'templates'" class="stack-grid">
      <div class="card">
        <div style="display: flex; gap: 8px; margin-bottom: 10px">
          <input v-model="tplTagFilter" class="input" style="max-width: 280px" placeholder="按名称、分类或定义标签检索模板..." />
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>模板名称</th>
                <th>格式</th>
                <th>适用业务</th>
                <th>识别字段</th>
                <th>电子章槽位</th>
                <th>版本</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredTemplates.length === 0">
                <td colspan="7" style="text-align: center; color: var(--muted); padding: 24px">
                  暂无匹配模板，请点击右上角“导入文档模板”或“加载内置样板”
                </td>
              </tr>
              <tr v-for="t in filteredTemplates" :key="t.id">
                <td>
                  <strong>{{ t.name }}</strong>
                  <div style="font-size: 11px; color: var(--muted)">{{ t.description || t.fileName }}</div>
                  <div v-if="t.tags?.length" style="display: flex; gap: 4px; flex-wrap: wrap; margin-top: 3px">
                    <span v-for="tg in t.tags" :key="tg" class="tag" style="font-size: 10px">{{ tg }}</span>
                  </div>
                </td>
                <td><span class="tag tag-info">{{ t.format.toUpperCase() }}</span></td>
                <td>{{ t.bizType }}</td>
                <td class="num">{{ t.fieldsSchema.length }} 个</td>
                <td class="num">{{ t.sealSlots.length }} 个</td>
                <td class="num">v{{ t.version }}</td>
                <td style="display: flex; gap: 6px; flex-wrap: nowrap; white-space: nowrap">
                  <button class="btn btn-sm btn-primary" @click="genForm.templateId = t.id; activeTab = 'generate'">使用</button>
                  <button v-if="canWriteDoc" class="btn btn-sm" @click="openEditTemplate(t)">配置映射</button>
                  <a class="btn btn-sm" :href="authorizedUrl(`/api/v1/projects/${projectId}/docs/templates/${t.id}/download`)">下载</a>
                  <button v-if="canWriteDoc" class="btn btn-sm btn-danger" @click="deleteTemplate(t.id)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 编辑模板映射抽屉 -->
      <div v-if="editingTpl" class="card">
        <div class="card-header">
          <strong>编辑模板配置：{{ editingTpl.name }}</strong>
          <div style="display: flex; gap: 8px">
            <button class="btn btn-sm" @click="editingTpl = null">取消</button>
            <button class="btn btn-sm btn-primary" @click="saveTemplateMapping">保存并递增版本</button>
          </div>
        </div>
        <div class="grid-12" style="gap: 10px; margin-bottom: 12px">
          <div class="col-4"><label class="field-label">模板名称</label><input v-model="editingTpl.name" class="input" /></div>
          <div class="col-4">
            <label class="field-label">适用业务</label>
            <select v-model="editingTpl.bizType" class="select">
              <option value="general">通用项目</option>
              <option value="section">标段</option>
              <option value="unit">作业单元</option>
              <option value="ledger">台账/通知单据</option>
              <option value="settlement">月度结算</option>
            </select>
          </div>
          <div class="col-4"><label class="field-label">分类标签</label><input v-model="editingTpl.category" class="input" /></div>
        </div>

        <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">占位符映射配置</div>
        <div class="table-wrap" style="margin-bottom: 12px">
          <table class="data-table">
            <thead>
              <tr><th>模板占位符</th><th>字段显示名称</th><th>绑定规格字段（留空即生成时手填）</th><th>默认固定值</th></tr>
            </thead>
            <tbody>
              <tr v-for="f in editingTpl.fieldsSchema" :key="f.placeholder">
                <td><code>&#123;&#123;{{ f.placeholder }}&#125;&#125;</code></td>
                <td><input v-model="f.label" class="input" /></td>
                <td>
                  <select v-model="f.sourcePath" class="select">
                    <option value="">（人工填写 / 自定义输入）</option>
                    <option v-for="v in variables" :key="v.path" :value="v.path">{{ v.group }} · {{ v.label }} ({{ v.path }})</option>
                  </select>
                </td>
                <td><input v-model="f.defaultValue" class="input" placeholder="可选默认值" /></td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="editingTpl.sealSlots.length > 0" style="margin-bottom: 12px">
          <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">电子章槽位与默认章配置</div>
          <div class="grid-12" style="gap: 8px">
            <div v-for="slot in editingTpl.sealSlots" :key="slot.code" class="col-6 card" style="padding: 10px">
              <div><code>&#123;&#123;%seal:{{ slot.code }}&#125;&#125;</code></div>
              <label class="field-label" style="margin-top: 6px">槽位名称</label>
              <input v-model="slot.label" class="input" />
              <label class="field-label" style="margin-top: 6px">默认推荐电子章</label>
              <select v-model="slot.defaultSealId" class="select">
                <option value="">不默认指定</option>
                <option v-for="s in seals" :key="s.id" :value="s.id">{{ s.name }}</option>
              </select>
            </div>
          </div>
        </div>

        <div v-if="editingTpl.format === 'html'">
          <label class="field-label">HTML 模板源码</label>
          <textarea v-model="editingTpl.htmlContent" class="textarea" rows="10" style="font-family: monospace; font-size: 12px" />
        </div>
      </div>
    </div>

    <!-- ==================== Tab 3: 电子章库 ==================== -->
    <div v-else-if="activeTab === 'seals'" style="display: grid; gap: 16px">
      <div v-if="canWriteDoc" class="grid-12" style="gap: 16px">
        <!-- 上传透明或白底印章 -->
        <div class="col-6 card" style="display: grid; gap: 10px">
          <h4 style="margin: 0">方式一：上传已有电子章（支持自动去白底抠红章）</h4>
          <div class="grid-12" style="gap: 8px">
            <div class="col-6"><label class="field-label">电子章名称 *</label><input v-model="sealUploadForm.name" class="input" placeholder="如：建设单位公章" /></div>
            <div class="col-6"><label class="field-label">所属单位</label><input v-model="sealUploadForm.ownerOrg" class="input" /></div>
            <div class="col-4"><label class="field-label">章类型</label><input v-model="sealUploadForm.sealType" class="input" /></div>
            <div class="col-4"><label class="field-label">宽度(mm)</label><input v-model.number="sealUploadForm.widthMm" type="number" class="input" /></div>
            <div class="col-4"><label class="field-label">高度(mm)</label><input v-model.number="sealUploadForm.heightMm" type="number" class="input" /></div>
          </div>
          <label style="display: flex; align-items: center; gap: 6px; font-size: 13px">
            <input v-model="sealUploadForm.autoRemoveBg" type="checkbox" />
            <span>上传时自动抠除白色背景（将白底扫描红章转为透明 PNG）</span>
          </label>
          <div style="display: flex; gap: 10px; align-items: center">
            <input type="file" accept="image/png,image/jpeg,image/webp" @change="onSealFileSelected" />
            <img v-if="sealPickedPreview" :src="sealPickedPreview" style="width: 56px; height: 56px; object-fit: contain; border: 1px dashed var(--border); border-radius: 6px" />
          </div>
          <div>
            <div class="field-label">授权可用角色</div>
            <div style="display: flex; flex-wrap: wrap; gap: 8px">
              <label v-for="r in roleLabels" :key="r.code" style="font-size: 12px; display: flex; align-items: center; gap: 4px">
                <input type="checkbox" :checked="sealUploadForm.allowedRoles.includes(r.code)" @change="toggleRole(sealUploadForm.allowedRoles, r.code)" />
                {{ r.label }}
              </label>
            </div>
          </div>
          <div><label class="field-label">独立用印 PIN 口令（可选，设置后每次用章需先解锁）</label><input v-model="sealUploadForm.pin" type="password" class="input" placeholder="留空表示免口令" /></div>
          <button class="btn btn-primary btn-sm" @click="submitUploadedSeal">保存上传的电子章</button>
        </div>

        <!-- 在线矢量制章 -->
        <div class="col-6 card" style="display: grid; gap: 10px">
          <h4 style="margin: 0">方式二：在线制作标准透明红章</h4>
          <div class="grid-12" style="gap: 8px">
            <div class="col-6"><label class="field-label">单位全称（上弧文字）</label><input v-model="sealMakerForm.orgName" class="input" @input="previewGeneratedSeal" /></div>
            <div class="col-6"><label class="field-label">章内副文（如工程专用章）</label><input v-model="sealMakerForm.subText" class="input" @input="previewGeneratedSeal" /></div>
            <div class="col-4">
              <label class="field-label">章型</label>
              <select v-model="sealMakerForm.shape" class="select" @change="previewGeneratedSeal">
                <option value="circle">标准圆形带五角星</option>
                <option value="oval">椭圆形工程专用章</option>
              </select>
            </div>
            <div class="col-4"><label class="field-label">底部编号（可选）</label><input v-model="sealMakerForm.code" class="input" placeholder="如 01" @input="previewGeneratedSeal" /></div>
            <div class="col-4"><label class="field-label">物理直径(mm)</label><input v-model.number="sealMakerForm.widthMm" type="number" class="input" /></div>
          </div>
          <div style="display: flex; gap: 12px; align-items: center">
            <img v-if="sealMakerPreview" :src="sealMakerPreview" style="width: 82px; height: 82px; object-fit: contain; background: repeating-conic-gradient(#f1f5f9 0% 25%, #fff 0% 50%) 50%/12px 12px; border: 1px solid var(--border); border-radius: 8px" />
            <div style="display: grid; gap: 6px; flex: 1">
              <div class="field-label">授权可用角色</div>
              <div style="display: flex; flex-wrap: wrap; gap: 8px">
                <label v-for="r in roleLabels" :key="r.code" style="font-size: 12px; display: flex; align-items: center; gap: 4px">
                  <input type="checkbox" :checked="sealMakerForm.allowedRoles.includes(r.code)" @change="toggleRole(sealMakerForm.allowedRoles, r.code)" />
                  {{ r.label }}
                </label>
              </div>
              <input v-model="sealMakerForm.pin" type="password" class="input" placeholder="可选：独立用印 PIN 口令" style="margin-top: 4px" />
              <button class="btn btn-primary btn-sm" style="margin-top: 4px" @click="submitGeneratedSeal">生成并写入电子章库</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 已入库电子章列表 -->
      <div class="grid-12" style="gap: 12px">
        <div v-if="seals.length === 0" class="col-12 card" style="text-align: center; color: var(--muted); padding: 28px">
          暂无电子章，请通过上方上传或在线制作。
        </div>
        <div v-for="s in seals" :key="s.id" class="col-4 card" style="display: flex; gap: 12px; align-items: center">
          <img
            :src="authorizedUrl(`/api/v1/projects/${projectId}/docs/seals/${s.id}/image`)"
            style="width: 72px; height: 72px; object-fit: contain; background: #fff; border: 1px solid var(--border); border-radius: 8px"
          />
          <div style="flex: 1; min-width: 0">
            <div style="font-weight: 600">{{ s.name }}</div>
            <div style="font-size: 12px; color: var(--muted)">{{ s.ownerOrg || s.sealType }} · {{ s.widthMm }}×{{ s.heightMm }}mm</div>
            <div style="display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0">
              <span class="tag" :class="s.canUse ? 'tag-ok' : 'tag-warn'">{{ s.canUse ? '当前角色可用' : '当前无权/已停用' }}</span>
            </div>
            <div v-if="canWriteDoc" style="display: flex; gap: 6px">
              <button class="btn btn-sm" @click="toggleSealActive(s)">{{ s.isActive ? '停用' : '启用' }}</button>
              <button class="btn btn-sm btn-danger" @click="deleteSeal(s.id)">删除</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- ==================== Tab 4: 生成与用章台账 ==================== -->
    <div v-else class="card">
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>生成时间</th>
              <th>文档名称 / 编号</th>
              <th>使用模板</th>
              <th>格式</th>
              <th>用章数</th>
              <th>防伪码 / 状态</th>
              <th>SHA-256 指纹</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="generations.length === 0">
              <td colspan="8" style="text-align: center; color: var(--muted); padding: 24px">暂无文档生成记录</td>
            </tr>
            <tr v-for="g in generations" :key="g.id">
              <td class="num">{{ g.createdAt.slice(0, 16).replace('T', ' ') }}</td>
              <td>
                <strong>{{ g.title }}</strong>
                <div style="font-size: 11px; color: var(--muted)">{{ g.docNo || g.fileName }}</div>
              </td>
              <td>{{ g.templateName }} (v{{ g.templateVersion }})</td>
              <td><span class="tag tag-info">{{ g.format.toUpperCase() }}</span></td>
              <td class="num">{{ g.sealIds.length }} 枚</td>
              <td>
                <code v-if="g.verifyCode" style="font-size: 11px">{{ g.verifyCode }}</code>
                <span class="tag" :class="g.status === 'voided' ? 'tag-err' : 'tag-ok'" style="margin-left: 4px">
                  {{ g.status === 'voided' ? '已作废' : '已签发' }}
                </span>
              </td>
              <td><code>{{ g.fileSha256.slice(0, 14) }}...</code></td>
              <td style="display: flex; gap: 6px; flex-wrap: wrap">
                <button class="btn btn-sm btn-primary" @click="activePreviewGen = g; activeTab = 'generate'">预览</button>
                <button class="btn btn-sm" @click="activePreviewGen = g; studioPlacements = g.placements || []; showStudio = true">工坊/PDF</button>
                <button v-if="canWriteDoc && g.status !== 'voided'" class="btn btn-sm btn-danger" @click="voidGeneration(g)">作废</button>
                <a class="btn btn-sm" :href="authorizedUrl(`/api/v1/projects/${projectId}/docs/generations/${g.id}/download`)">下载</a>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 导入模板弹窗 -->
    <div v-if="showUploadModal" class="overlay-mask" @click.self="showUploadModal = false">
      <div class="modal-panel" style="max-width: 580px">
        <div class="modal-head">
          <strong>导入自定义文档模板 (.docx / .xlsx / .html)</strong>
          <button class="btn btn-sm" @click="showUploadModal = false">关闭</button>
        </div>
        <div class="modal-body" style="display: grid; gap: 10px">
          <div style="font-size: 12px; color: var(--muted); background: var(--fill-2); padding: 8px 10px; border-radius: 6px">
            提示：在 Word 或 Excel 中写入 <code>&#123;&#123;project.name&#125;&#125;</code> 等字段占位符、<code>&#123;&#123;#items&#125;&#125;...&#123;&#123;/items&#125;&#125;</code> 循环行与 <code>&#123;&#123;%seal:owner&#125;&#125;</code> 盖章锚点，上传后系统自动扫描并保留原有全部样式。
          </div>
          <div class="grid-12" style="gap: 8px">
            <div class="col-6"><label class="field-label">模板名称</label><input v-model="uploadForm.name" class="input" placeholder="留空自动取文件名" /></div>
            <div class="col-6">
              <label class="field-label">适用业务范围</label>
              <select v-model="uploadForm.bizType" class="select">
                <option value="general">通用项目</option>
                <option value="section">标段合同</option>
                <option value="unit">作业单元及工程量</option>
                <option value="ledger">台账与通知单据</option>
                <option value="settlement">月度结算核验单</option>
              </select>
            </div>
            <div class="col-12"><label class="field-label">定义标签（逗号分隔，可点击下方智能解析自动生成）</label><input v-model="uploadForm.tagsText" class="input" placeholder="如：变更, 造价, 签章" /></div>
          </div>
          <div>
            <label class="field-label">上传模板文件 (.docx / .xlsx / .html)</label>
            <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
              <input type="file" accept=".docx,.xlsx,.html,.htm" @change="onTplFilePicked" />
              <button type="button" class="btn btn-sm" :disabled="analyzingTpl" @click="runAnalyzeTemplate">
                {{ analyzingTpl ? '分析中...' : '智能解析分类与标签' }}
              </button>
            </div>
          </div>
          <div v-if="!uploadFile">
            <label class="field-label">或直接粘贴 HTML 模板内容</label>
            <textarea v-model="uploadForm.htmlContent" class="textarea" rows="6" placeholder="粘贴带 {{变量}} 的 A4 HTML 模板..." />
          </div>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="showUploadModal = false">取消</button>
          <button class="btn btn-primary" :disabled="uploadingTpl" @click="submitTemplateUpload">
            {{ uploadingTpl ? '解析中...' : '上传并解析字段' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 防伪核验码查验弹窗 -->
    <div v-if="showVerifyModal" class="overlay-mask center" @click.self="showVerifyModal = false">
      <div class="modal-box" style="width: min(460px, 100%)">
        <div class="modal-head"><strong>文档防伪核验码查验</strong><button class="btn btn-sm" @click="showVerifyModal = false">关闭</button></div>
        <div class="modal-body" style="display: grid; gap: 10px">
          <div style="display: flex; gap: 8px">
            <input v-model="verifyInputCode" class="input" placeholder="输入 VER-YYYYMMDD-XXXXXX" @keyup.enter="runVerifyCode" />
            <button class="btn btn-primary btn-sm" @click="runVerifyCode">核验</button>
          </div>
          <div v-if="verifyResult" class="card" style="background: var(--fill-2); font-size: 13px; display: grid; gap: 4px">
            <div>
              核验结果：
              <span class="tag" :class="verifyResult.valid ? 'tag-ok' : 'tag-err'">
                {{ verifyResult.status === 'issued' ? '真伪有效（已签发）' : verifyResult.status === 'voided' ? '该文件已作废' : '未查到对应签发记录' }}
              </span>
            </div>
            <template v-if="verifyResult.status !== 'not_found'">
              <div>文档标题：<strong>{{ verifyResult.title }}</strong></div>
              <div>模板版本：{{ verifyResult.templateName }} v{{ verifyResult.templateVersion }} · 用章 {{ verifyResult.sealCount }} 枚</div>
              <div>SHA-256：<code>{{ String(verifyResult.fileSha256 || '').slice(0, 20) }}...</code></div>
              <div v-if="verifyResult.status === 'voided'" style="color: var(--err)">作废原因：{{ verifyResult.voidReason }}（{{ verifyResult.voidedAt }}）</div>
            </template>
          </div>
        </div>
      </div>
    </div>

    <!-- 全屏可视化盖章工坊 -->
    <DocSealStudio
      v-if="showStudio && activePreviewGen"
      :project-id="projectId"
      :title="activePreviewGen.title"
      :rendered-html="activePreviewGen.renderedHtml"
      :seals="seals"
      :verify-code="activePreviewGen.verifyCode"
      :initial-placements="studioPlacements"
      :can-issue="canWriteDoc"
      @close="showStudio = false"
      @issue="handleStudioIssue"
    />
  </div>
</template>
