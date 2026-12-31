<script setup lang="ts">
/**
 * @component AiChatDrawer
 * @description 全局悬浮 AI 查数与两段式登记助手抽屉：
 * - 支持多会话历史切换、新建对话与 localStorage 实时未提交草稿防丢；
 * - 支持图片压缩与文本/PDF 附件上传识别，并渲染三态视觉核对框（recognized 浅绿 / missing 浅红 / 人工手改消色）；
 * - 支持作业单元消歧按钮、可编辑确认卡片与 /ai/commit 幂等落库。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type {
  AiCandidateItem,
  AiChatMessage,
  AiDraftCard,
  AiExportCard,
  AiGuardrailsConfig,
  AiSessionRecord,
  ProjectAgentConfig,
} from '@pmp/shared';
import { apiRequest, apiUpload } from '../api/client';
import { useAppStore } from '../stores/app';
import { clonePlain } from '../utils/clone';
import { renderMarkdown } from '../utils/markdown';

const props = defineProps<{
  projectId: string;
  open: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'pendingCount', count: number): void;
}>();

interface AiStatusData {
  gatewayEnabled: boolean;
  localFallbackEnabled: boolean;
  assistantName: string;
  model: string;
  visionEnabled: boolean;
  guardrails: AiGuardrailsConfig;
  projectAgent: ProjectAgentConfig;
  readToolLabels: string[];
  writableLabels: string[];
}

interface PendingAttachment {
  id?: string;
  name: string;
  mimeType: string;
  textContent?: string;
  imageBase64?: string;
}

const router = useRouter();
const store = useAppStore();

const status = ref<AiStatusData | null>(null);
const sessions = ref<AiSessionRecord[]>([]);
const showHistory = ref(false);

const activeSessionId = ref<string>(crypto.randomUUID());
const messages = ref<AiChatMessage[]>([]);
const drafts = ref<AiDraftCard[]>([]);
const inputText = ref('');
const pendingAttachments = ref<PendingAttachment[]>([]);
const sending = ref(false);
const committingId = ref('');

/** 会话切换与项目加载单调序号：防止异步回调把新建空白会话覆写回旧会话或串台 */
let sessionSwitchSeq = 0;
let projectLoadSeq = 0;

const pendingDraftCount = computed(() => drafts.value.filter((d) => d.status !== 'committed').length);

watch(
  pendingDraftCount,
  (val) => {
    emit('pendingCount', val);
  },
  { immediate: true },
);

const localCacheKey = computed(() => `pmp_ai_cache_${props.projectId}_${store.user?.id || 'anon'}`);

function saveLocalSnapshot() {
  try {
    localStorage.setItem(
      localCacheKey.value,
      JSON.stringify({
        activeSessionId: activeSessionId.value,
        messages: messages.value.slice(-30),
        drafts: drafts.value.slice(-10),
      }),
    );
  } catch {
    // 忽略配额限制
  }
}

function restoreLocalSnapshot() {
  try {
    const raw = localStorage.getItem(localCacheKey.value);
    if (!raw) {
      activeSessionId.value = crypto.randomUUID();
      messages.value = [];
      drafts.value = [];
      return;
    }
    const parsed = JSON.parse(raw) as { activeSessionId?: string; messages?: AiChatMessage[]; drafts?: AiDraftCard[] };
    activeSessionId.value = parsed.activeSessionId || crypto.randomUUID();
    messages.value = Array.isArray(parsed.messages) ? parsed.messages : [];
    drafts.value = Array.isArray(parsed.drafts) ? parsed.drafts : [];
  } catch {
    activeSessionId.value = crypto.randomUUID();
    messages.value = [];
    drafts.value = [];
  }
}

async function loadStatusAndSessions(fromProjectChange = false) {
  if (!props.projectId) return;
  const targetProjectId = props.projectId;
  const myLoadSeq = ++projectLoadSeq;
  if (fromProjectChange) {
    sessionSwitchSeq += 1;
    restoreLocalSnapshot();
  }
  try {
    const [stRes, sesRes] = await Promise.all([
      apiRequest<AiStatusData>(`/api/v1/projects/${targetProjectId}/ai/status`),
      apiRequest<AiSessionRecord[]>(`/api/v1/projects/${targetProjectId}/ai/sessions`),
    ]);
    if (targetProjectId !== props.projectId || myLoadSeq !== projectLoadSeq) return;
    status.value = stRes;
    sessions.value = sesRes;
  } catch {
    // 忽略瞬时网络错误，保留当前内存会话状态
  }
}

const bodyRef = ref<HTMLElement | null>(null);

/** 滚动对话区到底部，确保新消息和回复及时可见 */
async function scrollToBottom(): Promise<void> {
  await nextTick();
  if (bodyRef.value) {
    bodyRef.value.scrollTop = bodyRef.value.scrollHeight;
  }
}

onMounted(() => loadStatusAndSessions(true));
watch(() => props.projectId, () => loadStatusAndSessions(true));
watch(
  () => props.open,
  async (val) => {
    if (val) {
      await loadStatusAndSessions(false);
      await scrollToBottom();
    }
  },
);

async function syncCurrentSession(
  targetSessionId = activeSessionId.value,
  targetSeq = sessionSwitchSeq,
  targetProjectId = props.projectId,
) {
  if (!messages.value.length && targetSeq === sessionSwitchSeq) return;
  if (targetSeq === sessionSwitchSeq && targetProjectId === props.projectId) {
    saveLocalSnapshot();
  }
  const snapshotMsgs = targetSeq === sessionSwitchSeq ? messages.value : [];
  if (!snapshotMsgs.length) return;
  const firstUserMsg = snapshotMsgs.find((m) => m.role === 'user')?.content || '会话记录';
  try {
    await apiRequest(`/api/v1/projects/${targetProjectId}/ai/sessions`, {
      method: 'POST',
      body: {
        id: targetSessionId,
        title: firstUserMsg.slice(0, 30),
        messages: snapshotMsgs,
        drafts: drafts.value,
      },
    });
    const refreshed = await apiRequest<AiSessionRecord[]>(`/api/v1/projects/${targetProjectId}/ai/sessions`);
    if (targetProjectId === props.projectId) {
      sessions.value = refreshed;
    }
  } catch {
    // 离线容错
  }
}

function startNewSession() {
  sessionSwitchSeq += 1;
  activeSessionId.value = crypto.randomUUID();
  messages.value = [];
  drafts.value = [];
  showHistory.value = false;
  saveLocalSnapshot();
}

function switchSession(s: AiSessionRecord) {
  sessionSwitchSeq += 1;
  activeSessionId.value = s.id;
  messages.value = clonePlain(s.messages);
  drafts.value = clonePlain(s.drafts || []);
  showHistory.value = false;
  saveLocalSnapshot();
}

async function deleteSession(id: string) {
  const targetProjectId = props.projectId;
  await apiRequest(`/api/v1/projects/${targetProjectId}/ai/sessions/${id}`, { method: 'DELETE' });
  if (targetProjectId !== props.projectId) return;
  sessions.value = sessions.value.filter((s) => s.id !== id);
  if (activeSessionId.value === id) startNewSession();
}

/** 将图片在端侧 Canvas 缩放压至 guardrails.imageMaxEdge */
function compressImageBase64(file: File, maxEdge: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result || ''));
      img.onload = () => {
        const ratio = Math.min(1, maxEdge / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * ratio));
        canvas.height = Math.max(1, Math.round(img.height * ratio));
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

async function onFileSelected(e: Event) {
  const files = Array.from((e.target as HTMLInputElement).files || []);
  if (!files.length) return;
  const maxEdge = status.value?.guardrails?.imageMaxEdge || 1280;

  for (const file of files) {
    try {
      const uploaded = await apiUpload<{ id: string }>(
        `/api/v1/projects/${props.projectId}/attachments?bizType=ledger&bizId=ai_chat`,
        file,
      );
      const isImg = file.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(file.name);
      if (isImg) {
        const b64 = await compressImageBase64(file, maxEdge);
        pendingAttachments.value.push({ id: uploaded.id, name: file.name, mimeType: file.type, imageBase64: b64 });
      } else {
        const text = /\.(txt|md|csv|json|log)$/i.test(file.name) ? await file.text() : `已上传文件 ${file.name}`;
        pendingAttachments.value.push({ id: uploaded.id, name: file.name, mimeType: file.type, textContent: text });
      }
    } catch (err) {
      store.toast((err as Error).message, 'err');
    }
  }
  (e.target as HTMLInputElement).value = '';
}

async function sendMessage(overrideText?: string) {
  const msgText = (overrideText ?? inputText.value).trim();
  if (!msgText && pendingAttachments.value.length === 0) return;
  if (sending.value) return;

  // 在 push 当前 userMsg 之前截取历史，防止当前问题被重复送入模型
  const historySnapshot = messages.value.slice(-20).map((m) => ({ role: m.role, content: m.content }));
  const mySeq = sessionSwitchSeq;
  const mySessionId = activeSessionId.value;
  const myProjectId = props.projectId;

  const userMsg: AiChatMessage = {
    id: crypto.randomUUID(),
    role: 'user',
    content: msgText || `上传附件：${pendingAttachments.value.map((a) => a.name).join('、')}`,
    attachments: pendingAttachments.value.map((a) => ({ id: a.id, name: a.name, mimeType: a.mimeType })),
    createdAt: new Date().toISOString(),
  };
  messages.value.push(userMsg);
  await scrollToBottom();
  const attsToSend = [...pendingAttachments.value];
  if (!overrideText) inputText.value = '';
  pendingAttachments.value = [];
  sending.value = true;

  try {
    const res = await apiRequest<{
      reply: string;
      drafts: AiDraftCard[];
      exports?: AiExportCard[];
      candidates: AiCandidateItem[];
      toolTrace: AiChatMessage['toolTrace'];
      mode: string;
    }>(`/api/v1/projects/${myProjectId}/ai/chat`, {
      method: 'POST',
      body: {
        message: msgText,
        history: historySnapshot,
        drafts: drafts.value.filter((d) => d.status !== 'committed'),
        attachments: attsToSend,
      },
    });

    // 若请求期间用户已切换/新建会话或切换了项目，丢弃旧回复避免污染当前视图
    if (mySeq !== sessionSwitchSeq || myProjectId !== props.projectId) {
      return;
    }

    // 原地替换或追加草稿卡片
    for (const d of res.drafts || []) {
      const idx = drafts.value.findIndex((x) => x.draftId === d.draftId);
      if (idx >= 0) drafts.value[idx] = d;
      else drafts.value.push(d);
    }

    messages.value.push({
      id: crypto.randomUUID(),
      role: 'assistant',
      content: res.reply,
      candidates: res.candidates,
      toolTrace: res.toolTrace,
      exports: res.exports,
      createdAt: new Date().toISOString(),
    });
    await scrollToBottom();
    await syncCurrentSession(mySessionId, mySeq, myProjectId);
  } catch (err) {
    if (mySeq === sessionSwitchSeq && myProjectId === props.projectId) {
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content: `处理失败：${(err as Error).message}`,
        createdAt: new Date().toISOString(),
      });
      await scrollToBottom();
    }
  } finally {
    sending.value = false;
  }
}

/** 下载对话内旁路生成的 UTF-8 BOM CSV 导出卡片 */
function downloadExportCard(exp: AiExportCard) {
  if (!exp.csvContent) {
    store.toast('该导出文件已归档元数据，请重新向助手发起导出', 'warn');
    return;
  }
  const content = exp.csvContent.startsWith('\uFEFF') ? exp.csvContent : `\uFEFF${exp.csvContent}`;
  const blob = new Blob([content], { type: exp.mimeType || 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = exp.fileName || 'export.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  store.toast(`已开始下载 ${exp.fileName}`, 'ok');
}

function formatByteSize(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** 委托处理 Markdown 表格内「复制表格 (TSV)」按钮点击 */
async function onBodyClick(e: MouseEvent) {
  const btn = (e.target as HTMLElement | null)?.closest('.md-copy-tsv-btn') as HTMLElement | null;
  if (!btn) return;
  const wrap = btn.closest('.md-table-wrap');
  const table = wrap?.querySelector('table');
  if (!table) return;
  const lines: string[] = [];
  for (const tr of Array.from(table.querySelectorAll('tr'))) {
    const cells = Array.from(tr.querySelectorAll('th, td')).map((el) =>
      (el.textContent || '').replace(/\r?\n|\t/g, ' ').trim(),
    );
    lines.push(cells.join('\t'));
  }
  const tsv = lines.join('\n');
  try {
    await navigator.clipboard.writeText(tsv);
    store.toast('已复制表格为 TSV（可直接粘贴至 Excel）', 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = tsv;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    store.toast('已复制表格为 TSV（可直接粘贴至 Excel）', 'ok');
  }
}

function selectCandidate(c: AiCandidateItem) {
  sendMessage(`将 [${c.code}] ${c.name} 推进到 ${c.targetStage || '已完工'}`);
}

/** 用户手动修改草稿字段后，原地清除该字段的三态高亮框 */
function clearFieldState(d: AiDraftCard, key: string) {
  if (d.extractionMeta?.fieldStates?.[key]) {
    delete d.extractionMeta.fieldStates[key];
  }
  saveLocalSnapshot();
}

function fieldStateClass(d: AiDraftCard, key: string): string {
  const st = d.extractionMeta?.fieldStates?.[key];
  if (st === 'recognized') return 'field-recognized';
  if (st === 'missing') return 'field-missing';
  return '';
}

async function commitDraft(d: AiDraftCard) {
  committingId.value = d.draftId;
  try {
    const res = await apiRequest<{ summary: string; jumpUrl: string; idempotentReplay?: boolean }>(
      `/api/v1/projects/${props.projectId}/ai/commit`,
      {
        method: 'POST',
        body: {
          clientRequestId: d.clientRequestId,
          kind: d.kind,
          data: d.data,
        },
      },
    );
    d.status = 'committed';
    d.committedInfo = { summary: res.summary, jumpUrl: res.jumpUrl };
    await syncCurrentSession();
    store.toast(res.summary, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    committingId.value = '';
  }
}

function removeDraft(draftId: string) {
  drafts.value = drafts.value.filter((d) => d.draftId !== draftId);
  saveLocalSnapshot();
}
</script>

<template>
  <div v-if="open" class="overlay-mask" @click.self="emit('close')">
    <div class="drawer-panel" style="width: min(620px, 100vw)">
      <div class="drawer-head">
        <div>
          <strong>{{ status?.assistantName || '工程项目 AI 助手' }}</strong>
          <div style="font-size: 11px; color: var(--muted)">
            {{ status?.gatewayEnabled ? `已连接模型：${status.model}` : '本地智能规则模式（未配网关密钥时自动兜底）' }}
          </div>
        </div>
        <div style="display: flex; gap: 6px">
          <button class="btn btn-sm" @click="showHistory = !showHistory">历史 ({{ sessions.length }})</button>
          <button class="btn btn-sm" @click="startNewSession">新对话</button>
          <button class="btn btn-sm" @click="emit('close')">关闭</button>
        </div>
      </div>

      <!-- 未配网关提示条（超级管理员一键直达 Agent 配置中心） -->
      <div
        v-if="status && !status.gatewayEnabled"
        style="padding: 8px 14px; background: var(--warn-weak); font-size: 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px"
      >
        <span>当前未启用外部大模型，已开启本地规则查数与草稿演示。</span>
        <button
          v-if="store.user?.isSuperAdmin"
          class="btn btn-sm btn-primary"
          @click="
            emit('close');
            router.push('/agent-config');
          "
        >
          去配置网关 →
        </button>
      </div>

      <!-- 多会话历史面板 -->
      <div v-if="showHistory" style="padding: 12px 16px; border-bottom: 1px solid var(--line); background: var(--fill-2); max-height: 220px; overflow-y: auto">
        <div v-if="!sessions.length" style="font-size: 12px; color: var(--muted)">暂无云端保存的历史会话</div>
        <div
          v-for="s in sessions"
          :key="s.id"
          style="display: flex; justify-content: space-between; align-items: center; padding: 6px 0; border-bottom: 1px dashed var(--line)"
        >
          <a href="javascript:void(0)" style="font-size: 13px; color: var(--brand); text-decoration: none" @click="switchSession(s)">
            {{ s.title }} <span style="font-size: 11px; color: var(--muted)">({{ s.updatedAt }})</span>
          </a>
          <button class="btn btn-sm btn-danger" @click="deleteSession(s.id)">删</button>
        </div>
      </div>

      <div ref="bodyRef" class="drawer-body" style="display: flex; flex-direction: column; gap: 12px" @click="onBodyClick">
        <!-- 空态：展示当前用户可用能力与项目快捷提问芯片 -->
        <div v-if="messages.length === 0 && drafts.length === 0" class="card" style="background: var(--fill-2); display: grid; gap: 10px">
          <div style="font-size: 13px; font-weight: 600">已为您开通的当前项目能力</div>
          <div style="font-size: 12px; color: var(--text-2)">
            <div><strong>查数：</strong>{{ status?.readToolLabels.join('、') || '暂无' }}</div>
            <div style="margin-top: 4px"><strong>起草登记：</strong>{{ status?.writableLabels.join('、') || '只读（无写权限）' }}</div>
          </div>
          <div v-if="status?.projectAgent?.quickPrompts?.length" style="display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px">
            <button
              v-for="qp in status.projectAgent.quickPrompts"
              :key="qp"
              class="btn btn-sm"
              style="font-size: 12px; text-align: left"
              @click="sendMessage(qp)"
            >
              {{ qp }}
            </button>
          </div>
        </div>

        <!-- 消息气泡流 -->
        <div v-for="m in messages" :key="m.id" style="display: grid; gap: 6px">
          <div
            :style="{
              alignSelf: m.role === 'user' ? 'end' : 'start',
              marginLeft: m.role === 'user' ? '48px' : '0',
              marginRight: m.role === 'assistant' ? '12px' : '0',
              background: m.role === 'user' ? 'var(--brand-solid)' : 'var(--fill-2)',
              color: m.role === 'user' ? '#fff' : 'var(--text)',
              padding: '10px 12px',
              borderRadius: '10px',
              fontSize: '13px',
              whiteSpace: m.role === 'user' ? 'pre-wrap' : 'normal',
              maxWidth: m.role === 'assistant' ? '100%' : undefined,
              overflowX: m.role === 'assistant' ? 'auto' : undefined,
            }"
          >
            <div v-if="m.role === 'assistant'" class="md-body" v-html="renderMarkdown(m.content)" />
            <template v-else>{{ m.content }}</template>
            <div v-if="m.attachments?.length" style="margin-top: 6px; font-size: 11px; opacity: 0.85">
              📎 {{ m.attachments.map((a) => a.name).join('、') }}
            </div>
          </div>

          <!-- 工具调用轨迹 -->
          <div v-if="m.toolTrace?.length" style="display: flex; flex-wrap: wrap; gap: 4px">
            <span v-for="(tt, i) in m.toolTrace" :key="i" class="tag tag-info" style="font-size: 11px">
              ✓ {{ tt.label }} · {{ tt.summary }}
            </span>
          </div>

          <!-- 对话内旁路 CSV 导出下载卡片 -->
          <div v-if="m.exports?.length" style="display: grid; gap: 6px">
            <div v-for="exp in m.exports" :key="exp.exportId" class="ai-export-card">
              <div style="min-width: 0">
                <div style="font-size: 13px; font-weight: 600; color: var(--text); word-break: break-all">{{ exp.fileName }}</div>
                <div style="font-size: 11px; color: var(--muted)">
                  {{ exp.rowCount }} 行 × {{ exp.columns.length }} 列 · {{ formatByteSize(exp.byteSize) }}
                  <span v-if="exp.archived"> · 已归档元数据</span>
                </div>
              </div>
              <button class="btn btn-sm btn-primary" :disabled="!exp.csvContent" @click="downloadExportCard(exp)">
                {{ exp.csvContent ? '下载 CSV' : '已归档' }}
              </button>
            </div>
          </div>

          <!-- 模糊单元消歧候选按钮 -->
          <div v-if="m.candidates?.length" style="display: flex; flex-wrap: wrap; gap: 6px">
            <button
              v-for="c in m.candidates"
              :key="c.id"
              class="btn btn-sm"
              style="border-color: var(--brand); color: var(--brand)"
              @click="selectCandidate(c)"
            >
              [{{ c.code }}] {{ c.name }} ({{ c.currentStage }})
            </button>
          </div>
        </div>

        <!-- 两段式可编辑确认草稿卡片列表 -->
        <div v-for="d in drafts" :key="d.draftId" class="card" style="border: 1.5px solid var(--brand); background: var(--card); display: grid; gap: 10px">
          <div style="display: flex; justify-content: space-between; align-items: center">
            <div>
              <span class="tag" :class="d.status === 'committed' ? 'tag-ok' : 'tag-warn'">
                {{ d.status === 'committed' ? '已落库' : '待确认提交' }}
              </span>
              <strong style="margin-left: 8px; font-size: 14px">{{ d.title }}</strong>
            </div>
            <button v-if="d.status !== 'committed'" class="btn btn-sm" @click="removeDraft(d.draftId)">丢弃</button>
          </div>

          <div v-if="d.extractionMeta?.fromAttachment" style="font-size: 11px; color: var(--text-2)">
            附件识别三态提示：<span style="color: var(--ok)">绿框=已识别</span> / <span style="color: var(--err)">红框=缺失待补全</span> / 改写后恢复普通框
          </div>

          <!-- 1) 会议+待办复合卡片 -->
          <template v-if="d.kind === 'meeting_bundle'">
            <div class="grid-12" style="gap: 8px">
              <div class="col-8">
                <label class="field-label">会议主题</label>
                <input
                  v-model="(d.data as any).meetingTitle"
                  class="input"
                  :class="fieldStateClass(d, 'meetingTitle')"
                  :disabled="d.status === 'committed'"
                  @input="clearFieldState(d, 'meetingTitle')"
                />
              </div>
              <div class="col-4">
                <label class="field-label">会议日期</label>
                <input
                  v-model="(d.data as any).meetingDate"
                  type="date"
                  class="input"
                  :class="fieldStateClass(d, 'meetingDate')"
                  :disabled="d.status === 'committed'"
                  @input="clearFieldState(d, 'meetingDate')"
                />
              </div>
              <div class="col-6">
                <label class="field-label">主持人</label>
                <input
                  v-model="(d.data as any).host"
                  class="input"
                  :class="fieldStateClass(d, 'host')"
                  :disabled="d.status === 'committed'"
                  @input="clearFieldState(d, 'host')"
                />
              </div>
              <div class="col-6">
                <label class="field-label">所属标段编码</label>
                <input v-model="(d.data as any).sectionCode" class="input" placeholder="如 S01（可选）" :disabled="d.status === 'committed'" />
              </div>
              <div class="col-12">
                <label class="field-label">会议纪要内容</label>
                <textarea
                  v-model="(d.data as any).summary"
                  class="textarea"
                  rows="2"
                  :class="fieldStateClass(d, 'summary')"
                  :disabled="d.status === 'committed'"
                  @input="clearFieldState(d, 'summary')"
                />
              </div>
            </div>
            <div style="font-size: 12px; font-weight: 600">拆解决议待办 ({{ ((d.data.actions as any[]) || []).length }} 条)：</div>
            <div v-for="(act, idx) in ((d.data.actions as any[]) || [])" :key="idx" style="display: flex; gap: 6px">
              <input v-model="act.title" class="input" placeholder="待办任务" :disabled="d.status === 'committed'" />
              <input v-model="act.assignee" class="input" style="max-width: 100px" placeholder="责任人" :disabled="d.status === 'committed'" />
              <input v-model="act.dueDate" type="date" class="input" style="max-width: 140px" :disabled="d.status === 'committed'" />
            </div>
          </template>

          <!-- 2) 监理/违约记录卡片 -->
          <template v-else-if="d.kind === 'supervision'">
            <div class="grid-12" style="gap: 8px">
              <div class="col-8">
                <label class="field-label">记录标题</label>
                <input
                  v-model="(d.data as any).title"
                  class="input"
                  :class="fieldStateClass(d, 'title')"
                  :disabled="d.status === 'committed'"
                  @input="clearFieldState(d, 'title')"
                />
              </div>
              <div class="col-4">
                <label class="field-label">标段编码</label>
                <input v-model="(d.data as any).sectionCode" class="input" :disabled="d.status === 'committed'" />
              </div>
              <div class="col-4">
                <label class="field-label">日期</label>
                <input
                  v-model="(d.data as any).recordDate"
                  type="date"
                  class="input"
                  :class="fieldStateClass(d, 'recordDate')"
                  :disabled="d.status === 'committed'"
                  @input="clearFieldState(d, 'recordDate')"
                />
              </div>
              <div class="col-4">
                <label class="field-label">整改期限</label>
                <input
                  v-model="(d.data as any).dueDate"
                  type="date"
                  class="input"
                  :class="fieldStateClass(d, 'dueDate')"
                  :disabled="d.status === 'committed'"
                  @input="clearFieldState(d, 'dueDate')"
                />
              </div>
              <div class="col-4">
                <label class="field-label">核扣金额(元)</label>
                <input v-model.number="(d.data as any).amount" type="number" class="input" :disabled="d.status === 'committed'" />
              </div>
              <div class="col-12">
                <label class="field-label">现场事实描述</label>
                <textarea
                  v-model="(d.data as any).facts"
                  class="textarea"
                  rows="2"
                  :class="fieldStateClass(d, 'facts')"
                  :disabled="d.status === 'committed'"
                  @input="clearFieldState(d, 'facts')"
                />
              </div>
            </div>
          </template>

          <!-- 3) 工程变更申请 -->
          <template v-else-if="d.kind === 'change_request'">
            <div class="grid-12" style="gap: 8px">
              <div class="col-6"><label class="field-label">变更名称</label><input v-model="(d.data as any).title" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-3"><label class="field-label">标段编码</label><input v-model="(d.data as any).sectionCode" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-3"><label class="field-label">估算金额(元)</label><input v-model.number="(d.data as any).amount" type="number" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-12"><label class="field-label">变更原因</label><textarea v-model="(d.data as any).reason" class="textarea" rows="2" :disabled="d.status === 'committed'" /></div>
            </div>
          </template>

          <!-- 3.5) 文档起草跳转 -->
          <template v-else-if="d.kind === 'document_draft'">
            <div class="grid-12" style="gap: 8px">
              <div class="col-6"><label class="field-label">匹配模板</label><input :value="(d.data as any).templateName" class="input" disabled /></div>
              <div class="col-6"><label class="field-label">文档标题</label><input v-model="(d.data as any).title" class="input" :disabled="d.status === 'committed'" /></div>
            </div>
          </template>

          <!-- 3.6) 标段每日速报 -->
          <template v-else-if="d.kind === 'daily_report'">
            <div class="grid-12" style="gap: 8px">
              <div class="col-6"><label class="field-label">标段编码</label><input v-model="(d.data as any).sectionCode" class="input" placeholder="如 S01" :disabled="d.status === 'committed'" /></div>
              <div class="col-6"><label class="field-label">日期</label><input v-model="(d.data as any).reportDate" type="date" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-12"><label class="field-label">今日进展</label><textarea v-model="(d.data as any).progressSummary" class="textarea" rows="2" :disabled="d.status === 'committed'" /></div>
              <div class="col-12"><label class="field-label">后续计划</label><input v-model="(d.data as any).nextPlan" class="input" :disabled="d.status === 'committed'" /></div>
            </div>
          </template>

          <!-- 3.7) 作业单元卡点登记 -->
          <template v-else-if="d.kind === 'unit_issue'">
            <div class="grid-12" style="gap: 8px">
              <div class="col-6"><label class="field-label">卡点标题</label><input v-model="(d.data as any).title" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-3"><label class="field-label">单元编码</label><input v-model="(d.data as any).workUnitCode" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-3">
                <label class="field-label">级别</label>
                <select v-model="(d.data as any).severity" class="select" :disabled="d.status === 'committed'">
                  <option value="低">低</option><option value="中">中</option><option value="高">高</option><option value="紧急">紧急</option>
                </select>
              </div>
              <div class="col-12"><label class="field-label">问题描述</label><textarea v-model="(d.data as any).description" class="textarea" rows="2" :disabled="d.status === 'committed'" /></div>
            </div>
          </template>

          <!-- 3.8) 定时任务起草 -->
          <template v-else-if="d.kind === 'scheduled_task'">
            <div class="grid-12" style="gap: 8px">
              <div class="col-6"><label class="field-label">任务名称</label><input v-model="(d.data as any).name" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-3"><label class="field-label">周期</label><input v-model="(d.data as any).scheduleKind" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-3"><label class="field-label">时间</label><input v-model="(d.data as any).runTime" class="input" :disabled="d.status === 'committed'" /></div>
            </div>
          </template>

          <!-- 3.9) 问题反馈工单 -->
          <template v-else-if="d.kind === 'user_feedback'">
            <div class="grid-12" style="gap: 8px">
              <div class="col-4">
                <label class="field-label">类型</label>
                <select v-model="(d.data as any).category" class="select" :disabled="d.status === 'committed'">
                  <option value="Bug报错">Bug报错</option><option value="功能建议">功能建议</option><option value="使用疑问">使用疑问</option><option value="手册纠错">手册纠错</option><option value="权限申请">权限申请</option>
                </select>
              </div>
              <div class="col-3">
                <label class="field-label">优先级</label>
                <select v-model="(d.data as any).priority" class="select" :disabled="d.status === 'committed'">
                  <option value="低">低</option><option value="中">中</option><option value="高">高</option><option value="紧急">紧急</option>
                </select>
              </div>
              <div class="col-5"><label class="field-label">标题</label><input v-model="(d.data as any).title" class="input" :disabled="d.status === 'committed'" /></div>
              <div class="col-12"><label class="field-label">描述</label><textarea v-model="(d.data as any).description" class="textarea" rows="2" :disabled="d.status === 'committed'" /></div>
            </div>
          </template>

          <!-- 3.95) 施工规划草案卡片 -->
          <template v-else-if="d.kind === 'construction_plan'">
            <div style="font-size: 13px; background: var(--fill-2); padding: 10px; border-radius: 6px; display: grid; gap: 4px">
              <div><strong>规划方案：</strong>{{ (d.data as any).preview?.skillName || '通用规划 Skill' }}（{{ (d.data as any).preview?.method }}）</div>
              <div><strong>规模区间：</strong>{{ (d.data as any).preview?.taskCount }} 项任务（关键路径 {{ (d.data as any).preview?.criticalCount }} 项） · {{ (d.data as any).preview?.startDate }} ~ {{ (d.data as any).preview?.endDate }}</div>
              <label style="font-size: 12px; margin-top: 4px">
                <input v-model="(d.data as any).lockAsBaseline" type="checkbox" :disabled="d.status === 'committed'" /> 落库时同步锁定为基准基线并驱动序时曲线
              </label>
            </div>
          </template>

          <!-- 4) 单元阶段推进 / 5) 看板卡片 -->
          <template v-else>
            <div style="font-size: 13px; color: var(--text-2); background: var(--fill-2); padding: 8px 10px; border-radius: 6px">
              {{ d.summary }}
            </div>
          </template>

          <div v-if="d.status === 'committed' && d.committedInfo" style="display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: var(--ok)">
            <span>✓ {{ d.committedInfo.summary }}</span>
            <button
              v-if="d.committedInfo.jumpUrl"
              class="btn btn-sm"
              @click="
                emit('close');
                router.push(d.committedInfo!.jumpUrl!);
              "
            >
              前往查看 →
            </button>
          </div>
          <div v-else style="display: flex; justify-content: flex-end">
            <button class="btn btn-sm btn-primary" :disabled="committingId === d.draftId" @click="commitDraft(d)">
              {{ committingId === d.draftId ? '正在提交...' : '✓ 确认提交入库' }}
            </button>
          </div>
        </div>
      </div>

      <!-- 底部输入区 -->
      <div class="drawer-foot ai-composer">
        <div v-if="pendingAttachments.length" style="display: flex; flex-wrap: wrap; gap: 6px">
          <span v-for="(a, idx) in pendingAttachments" :key="idx" class="tag tag-info">
            📎 {{ a.name }}
            <a href="javascript:void(0)" style="margin-left: 4px; color: inherit" @click="pendingAttachments.splice(idx, 1)">✕</a>
          </span>
        </div>
        <div class="ai-composer-row">
          <label
            v-if="status?.projectAgent?.attachmentRecognitionEnabled !== false"
            class="btn btn-sm"
            style="cursor: pointer; border-radius: 99px; width: 36px; height: 36px; padding: 0; flex-shrink: 0"
            title="上传图片、会议通知或PDF附件"
          >
            +
            <input type="file" multiple accept="image/*,.pdf,.txt,.md,.csv" style="display: none" @change="onFileSelected" />
          </label>
          <input
            v-model="inputText"
            class="input"
            style="flex: 1; min-width: 0"
            placeholder="提问查数，或说“登记今天协调会/把某区段推进到已完工”..."
            @keyup.enter="sendMessage()"
          />
          <button class="btn btn-primary ai-send-btn" :disabled="sending" @click="sendMessage()">
            {{ sending ? '思考中...' : '发送' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
