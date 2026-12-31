<script setup lang="ts">
/**
 * @component HelpFeedbackModal
 * @description 全局「使用手册与问题反馈」弹窗：
 * 1. 内置 10 章通用操作手册检索（实时展示当前账号 RBAC 与标段权限提示）
 * 2. 一键提交 Bug/功能建议/权限申请工单，并追踪本人提交的处理状态与管理员回复
 */
import { onMounted, reactive, ref, watch } from 'vue';
import type { ManualSearchResponse, UserFeedbackRecord } from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';

const props = defineProps<{
  projectId: string;
  currentPath?: string;
}>();
const emit = defineEmits<{ (e: 'close'): void }>();

const store = useAppStore();
const tab = ref<'manual' | 'feedback'>('manual');
const keyword = ref('');
const manual = ref<ManualSearchResponse | null>(null);
const feedbackList = ref<UserFeedbackRecord[]>([]);
const submitting = ref(false);

const fbForm = reactive({
  category: '功能建议',
  priority: '中',
  title: '',
  description: '',
});

async function loadManual(chapter?: string) {
  if (!props.projectId) return;
  const qs = new URLSearchParams();
  if (chapter) qs.set('chapter', chapter);
  else if (keyword.value.trim()) qs.set('q', keyword.value.trim());
  manual.value = await apiRequest<ManualSearchResponse>(`/api/v1/projects/${props.projectId}/manual?${qs.toString()}`);
}

async function loadFeedback() {
  if (!props.projectId) return;
  feedbackList.value = await apiRequest<UserFeedbackRecord[]>(`/api/v1/projects/${props.projectId}/feedback`);
}

onMounted(() => {
  loadManual();
  loadFeedback();
});
watch(() => props.projectId, () => {
  loadManual();
  loadFeedback();
});

async function submitFeedback() {
  if (!fbForm.title.trim()) return store.toast('请填写反馈标题', 'warn');
  submitting.value = true;
  try {
    const created = await apiRequest<UserFeedbackRecord>(`/api/v1/projects/${props.projectId}/feedback`, {
      method: 'POST',
      body: { ...fbForm, pagePath: props.currentPath || '' },
    });
    Object.assign(fbForm, { title: '', description: '' });
    await loadFeedback();
    store.toast(`已提交反馈工单 [${created.feedbackNo}]`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="overlay-mask center" style="z-index: 140" @click.self="emit('close')">
    <div class="modal-box" style="width: min(760px, 95vw); max-height: 86vh; display: flex; flex-direction: column">
      <div class="modal-head">
        <strong>❓ 使用手册与问题反馈</strong>
        <button class="btn btn-sm" @click="emit('close')">关闭</button>
      </div>
      <div class="tabs" style="padding: 8px 16px 0; margin: 0">
        <button class="tab-btn" :class="{ active: tab === 'manual' }" @click="tab = 'manual'">操作手册检索</button>
        <button class="tab-btn" :class="{ active: tab === 'feedback' }" @click="tab = 'feedback'">提报反馈与进度 ({{ feedbackList.length }})</button>
      </div>

      <div class="modal-body" style="overflow-y: auto; flex: 1; display: grid; gap: 12px; align-content: start">
        <!-- Tab 1: 手册 -->
        <template v-if="tab === 'manual'">
          <div style="display: flex; gap: 8px">
            <input v-model="keyword" class="input" placeholder="输入关键词：如 盖章 / 骑缝章 / 水印 / 核验 / 权限 / API" @keyup.enter="loadManual()" />
            <button class="btn btn-primary btn-sm" @click="loadManual()">检索</button>
          </div>
          <div v-if="manual" style="font-size: 12px; color: var(--muted)">{{ manual.accessHint }}</div>
          <div v-if="manual" style="display: flex; flex-wrap: wrap; gap: 6px">
            <button v-for="ch in manual.chapters" :key="ch.id" class="btn btn-sm" style="font-size: 11px" @click="loadManual(ch.id)">
              {{ ch.title }}
            </button>
          </div>
          <div v-if="manual?.sections.length === 0" style="color: var(--muted); font-size: 13px">未找到匹配章节，可换用更短关键词或切换「反馈」直接咨询管理员。</div>
          <div v-for="sec in manual?.sections || []" :key="sec.chapterId" class="card" style="background: var(--fill-2); padding: 12px; display: grid; gap: 6px">
            <div style="font-weight: 600; font-size: 14px">{{ sec.chapterTitle }} · {{ sec.heading }}</div>
            <div style="font-size: 13px; line-height: 1.6">{{ sec.content }}</div>
            <div style="font-size: 11px; padding: 4px 8px; border-radius: 4px" :style="sec.hasAccess ? 'background:var(--ok-weak);color:var(--ok)' : 'background:var(--warn-weak);color:var(--warn)'">
              {{ sec.accessHint }}
            </div>
          </div>
        </template>

        <!-- Tab 2: 反馈工单 -->
        <template v-else>
          <div class="card" style="background: var(--fill-2); display: grid; gap: 8px; padding: 12px">
            <div class="grid-12" style="gap: 8px">
              <div class="col-4">
                <select v-model="fbForm.category" class="select">
                  <option value="Bug报错">Bug报错</option>
                  <option value="功能建议">功能建议</option>
                  <option value="使用疑问">使用疑问</option>
                  <option value="手册纠错">手册纠错</option>
                  <option value="权限申请">权限申请</option>
                </select>
              </div>
              <div class="col-3">
                <select v-model="fbForm.priority" class="select">
                  <option value="低">低</option><option value="中">中</option><option value="高">高</option><option value="紧急">紧急</option>
                </select>
              </div>
              <div class="col-5"><input v-model="fbForm.title" class="input" placeholder="简明反馈标题 *" /></div>
              <div class="col-12"><textarea v-model="fbForm.description" class="textarea" rows="2" placeholder="描述现象、复现步骤或改进建议..." /></div>
            </div>
            <div style="display: flex; justify-content: flex-end">
              <button class="btn btn-primary btn-sm" :disabled="submitting" @click="submitFeedback">{{ submitting ? '提交中...' : '提交反馈工单' }}</button>
            </div>
          </div>

          <div v-if="feedbackList.length === 0" style="color: var(--muted); font-size: 13px; text-align: center; padding: 12px">暂无反馈记录</div>
          <div v-for="fb in feedbackList" :key="fb.id" class="card" style="padding: 10px; font-size: 12px; display: grid; gap: 4px">
            <div style="display: flex; justify-content: space-between; align-items: center">
              <strong>[{{ fb.feedbackNo }}] {{ fb.title }}</strong>
              <span class="tag" :class="fb.status === '已解决' || fb.status === '已采纳' ? 'tag-ok' : 'tag-info'">{{ fb.status }}</span>
            </div>
            <div style="color: var(--muted)">{{ fb.category }} · {{ fb.priority }} · {{ fb.createdAt }}</div>
            <div v-if="fb.description">{{ fb.description }}</div>
            <div v-if="fb.replyText" style="background: var(--brand-weak-2); padding: 6px 8px; border-radius: 4px; color: var(--brand)">
              回复（{{ fb.repliedBy }}）：{{ fb.replyText }}
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
