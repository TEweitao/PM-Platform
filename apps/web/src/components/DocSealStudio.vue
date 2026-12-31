<script setup lang="ts">
/**
 * @component DocSealStudio
 * @description 全屏三栏可视化文档预览与电子签章工坊：
 * - 支持多章自由拖拽、缩放（mm）、微旋与正片叠底
 * - 支持多页右侧骑缝章可视化切片叠加
 * - 支持独立用印 PIN 口令解锁验证与 pdf-lib 真实盖章 PDF 导出
 */
import { computed, reactive, ref } from 'vue';
import type { DocSealPlacement, DocSealRecord } from '@pmp/shared';
import { apiRequest, authorizedUrl } from '../api/client';
import { useAppStore } from '../stores/app';
import { clonePlain } from '../utils/clone';
import { exportSealedPdf } from '../utils/pdf-seal-export';

const props = defineProps<{
  projectId: string;
  title: string;
  renderedHtml: string;
  seals: DocSealRecord[];
  verifyCode?: string;
  initialPlacements?: DocSealPlacement[];
  canIssue?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'issue', payload: { placements: DocSealPlacement[]; sealGrantTokens: Record<string, string> }): void;
}>();

const store = useAppStore();
const placements = ref<DocSealPlacement[]>(
  props.initialPlacements?.length ? clonePlain(props.initialPlacements) : [],
);
const activePlacementId = ref('');
const activePage = ref(0);
const exporting = ref(false);
const sealGrantTokens = reactive<Record<string, string>>({});

// PIN 解锁弹窗状态
const pinModalSeal = ref<DocSealRecord | null>(null);
const pinInput = ref('');
const pinVerifying = ref(false);

const stageRef = ref<HTMLElement | null>(null);
let draggingId = '';

const usableSeals = computed(() => props.seals.filter((s) => s.canUse));
const activePlacement = computed(() => placements.value.find((p) => p.id === activePlacementId.value) || null);
const currentPagePlacements = computed(() =>
  placements.value.filter((p) => p.isStraddle || p.pageIndex === activePage.value),
);

function sealImageUrl(sealId: string): string {
  return authorizedUrl(`/api/v1/projects/${props.projectId}/docs/seals/${sealId}/image`);
}

function needPinUnlock(seal: DocSealRecord): boolean {
  return Boolean(seal.hasPin) && !sealGrantTokens[seal.id];
}

function openPinUnlock(seal: DocSealRecord) {
  pinModalSeal.value = seal;
  pinInput.value = '';
}

async function submitPinVerify() {
  if (!pinModalSeal.value || !pinInput.value.trim()) return;
  pinVerifying.value = true;
  try {
    const res = await apiRequest<{ sealGrantToken: string }>(
      `/api/v1/projects/${props.projectId}/docs/seals/${pinModalSeal.value.id}/verify-pin`,
      { method: 'POST', body: { pin: pinInput.value.trim() } },
    );
    sealGrantTokens[pinModalSeal.value.id] = res.sealGrantToken;
    store.toast(`电子章「${pinModalSeal.value.name}」PIN 解锁成功（10 分钟有效）`, 'ok');
    pinModalSeal.value = null;
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    pinVerifying.value = false;
  }
}

function addPlacement(seal: DocSealRecord, isStraddle: boolean) {
  if (needPinUnlock(seal)) {
    openPinUnlock(seal);
    return;
  }
  const p: DocSealPlacement = {
    id: `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    sealId: seal.id,
    sealName: seal.name,
    pageIndex: activePage.value,
    xPct: isStraddle ? 98 : 72,
    yPct: isStraddle ? 55 : 74,
    widthMm: seal.widthMm || 42,
    rotateDeg: 0,
    isStraddle,
  };
  placements.value.push(p);
  activePlacementId.value = p.id;
}

function removePlacement(id: string) {
  placements.value = placements.value.filter((p) => p.id !== id);
  if (activePlacementId.value === id) activePlacementId.value = '';
}

function startDrag(p: DocSealPlacement, e: MouseEvent) {
  if (p.isStraddle) return;
  draggingId = p.id;
  activePlacementId.value = p.id;
  e.preventDefault();
}

function onStageMouseMove(e: MouseEvent) {
  if (!draggingId || !stageRef.value) return;
  const p = placements.value.find((x) => x.id === draggingId);
  if (!p) return;
  const rect = stageRef.value.getBoundingClientRect();
  p.xPct = Math.min(96, Math.max(4, Math.round(((e.clientX - rect.left) / rect.width) * 1000) / 10));
  p.yPct = Math.min(96, Math.max(4, Math.round(((e.clientY - rect.top) / rect.height) * 1000) / 10));
}

function onStageMouseUp() {
  draggingId = '';
}

async function handleExportPdf() {
  exporting.value = true;
  try {
    const assets: Record<string, { sealId: string; name: string; imageUrl: string; widthMm: number; heightMm: number }> = {};
    for (const s of props.seals) {
      assets[s.id] = {
        sealId: s.id,
        name: s.name,
        imageUrl: sealImageUrl(s.id),
        widthMm: s.widthMm || 42,
        heightMm: s.heightMm || 42,
      };
    }
    await exportSealedPdf({
      title: props.title,
      htmlContent: props.renderedHtml,
      verifyCode: props.verifyCode,
      placements: placements.value,
      sealAssets: assets,
    });
    store.toast('已导出真实盖章 PDF 文件', 'ok');
  } catch (err) {
    store.toast(`导出 PDF 失败：${(err as Error).message}`, 'err');
  } finally {
    exporting.value = false;
  }
}

function handleIssueClick() {
  for (const p of placements.value) {
    const seal = props.seals.find((s) => s.id === p.sealId);
    if (seal && needPinUnlock(seal)) {
      openPinUnlock(seal);
      store.toast(`请先验证印章「${seal.name}」的 PIN 口令`, 'warn');
      return;
    }
  }
  emit('issue', { placements: placements.value, sealGrantTokens: { ...sealGrantTokens } });
}
</script>

<template>
  <div
    style="position: fixed; inset: 0; z-index: 120; background: #0f172a; display: flex; flex-direction: column; color: var(--text)"
    @mousemove="onStageMouseMove"
    @mouseup="onStageMouseUp"
  >
    <!-- 顶部工具栏 -->
    <div style="height: 54px; background: #1e293b; color: #fff; padding: 0 18px; display: flex; align-items: center; justify-content: space-between; gap: 12px">
      <div style="display: flex; align-items: center; gap: 10px">
        <strong style="font-size: 15px">可视化预览与电子盖章工坊</strong>
        <span style="font-size: 12px; color: #94a3b8">{{ title }}</span>
        <span v-if="verifyCode" class="tag tag-info">{{ verifyCode }}</span>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <button class="btn btn-sm" :disabled="exporting" @click="handleExportPdf">
          {{ exporting ? '正在合成 PDF...' : '导出盖章 PDF' }}
        </button>
        <button v-if="canIssue" class="btn btn-sm btn-primary" @click="handleIssueClick">
          正式签发并保存印章位置
        </button>
        <button class="btn btn-sm btn-danger" @click="emit('close')">关闭工坊</button>
      </div>
    </div>

    <!-- 三栏工作台 -->
    <div style="flex: 1; display: grid; grid-template-columns: 280px 1fr 270px; overflow: hidden">
      <!-- 左栏：已授权电子章库 -->
      <div style="background: var(--fill-2); border-right: 1px solid var(--line); padding: 14px; overflow-y: auto; display: grid; gap: 10px; align-content: start">
        <strong style="font-size: 13px">已授权电子章（点击加盖）</strong>
        <div v-if="usableSeals.length === 0" style="font-size: 12px; color: var(--muted)">当前角色暂无可用电子章</div>
        <div v-for="s in usableSeals" :key="s.id" class="card" style="padding: 10px; display: grid; gap: 8px">
          <div style="display: flex; gap: 8px; align-items: center">
            <img :src="sealImageUrl(s.id)" style="width: 44px; height: 44px; object-fit: contain" />
            <div style="font-size: 12px; flex: 1">
              <div style="font-weight: 600">{{ s.name }}</div>
              <div style="color: var(--muted)">{{ s.widthMm }}mm · {{ s.hasPin ? (sealGrantTokens[s.id] ? '已解锁' : '需 PIN') : '免口令' }}</div>
            </div>
          </div>
          <div style="display: flex; gap: 6px">
            <button class="btn btn-sm btn-primary" style="flex: 1" @click="addPlacement(s, false)">+ 盖普通章</button>
            <button class="btn btn-sm" style="flex: 1" @click="addPlacement(s, true)">+ 骑缝章</button>
          </div>
        </div>
      </div>

      <!-- 中栏：A4 物理比例画布 -->
      <div style="overflow: auto; padding: 24px; display: flex; justify-content: center; align-items: flex-start; background: #334155">
        <div
          ref="stageRef"
          style="position: relative; width: 680px; min-height: 960px; background: #fff; color: #111827; box-shadow: 0 8px 32px rgba(0,0,0,0.45); padding: 48px 52px; font-family: 'SimSun', 'Songti SC', serif; line-height: 1.85; user-select: none"
        >
          <div v-html="renderedHtml"></div>

          <!-- 叠印在画布上的电子章 -->
          <div
            v-for="p in currentPagePlacements"
            :key="p.id"
            :style="{
              position: 'absolute',
              left: p.isStraddle ? 'auto' : `${p.xPct}%`,
              right: p.isStraddle ? '0' : 'auto',
              top: `${p.yPct}%`,
              width: p.isStraddle ? `${Math.round(p.widthMm * 1.1)}px` : `${Math.round(p.widthMm * 2.55)}px`,
              transform: p.isStraddle
                ? 'translateY(-50%)'
                : `translate(-50%, -50%) rotate(${p.rotateDeg}deg)`,
              cursor: p.isStraddle ? 'default' : 'move',
              mixBlendMode: 'multiply',
              opacity: 0.88,
              border: activePlacementId === p.id ? '1.5px dashed #165DFF' : 'none',
              padding: '2px',
              overflow: p.isStraddle ? 'hidden' : 'visible',
            }"
            @mousedown="startDrag(p, $event)"
            @click.stop="activePlacementId = p.id"
          >
            <img
              :src="sealImageUrl(p.sealId)"
              draggable="false"
              :style="{
                width: p.isStraddle ? `${Math.round(p.widthMm * 2.55)}px` : '100%',
                display: 'block',
                pointerEvents: 'none',
              }"
            />
            <span
              v-if="p.isStraddle"
              style="position: absolute; top: 0; right: 0; background: #dc2626; color: #fff; font-size: 9px; padding: 1px 3px"
            >骑缝</span>
          </div>
        </div>
      </div>

      <!-- 右栏：当前已放置印章参数微调 -->
      <div style="background: var(--fill-2); border-left: 1px solid var(--line); padding: 14px; overflow-y: auto; display: grid; gap: 10px; align-content: start">
        <strong style="font-size: 13px">已盖印章列表 ({{ placements.length }})</strong>
        <div v-if="placements.length === 0" style="font-size: 12px; color: var(--muted)">点击左侧印章添加到 A4 画布后可拖拽定位。</div>
        <div
          v-for="p in placements"
          :key="p.id"
          class="card"
          style="padding: 8px; cursor: pointer; font-size: 12px"
          :style="activePlacementId === p.id ? 'border-color: var(--brand); background: var(--brand-weak-2)' : ''"
          @click="activePlacementId = p.id"
        >
          <div style="display: flex; justify-content: space-between; align-items: center">
            <strong>{{ p.sealName }} {{ p.isStraddle ? '(骑缝)' : '' }}</strong>
            <button class="btn btn-sm btn-danger" @click.stop="removePlacement(p.id)">删</button>
          </div>
          <div style="color: var(--muted); margin-top: 4px">
            尺寸 {{ p.widthMm }}mm · 旋转 {{ p.rotateDeg }}°
          </div>
        </div>

        <div v-if="activePlacement" class="card" style="padding: 10px; display: grid; gap: 8px; background: var(--card)">
          <strong style="font-size: 12px">微调选中印章</strong>
          <div>
            <label class="field-label">尺寸宽度 (mm)：{{ activePlacement.widthMm }}</label>
            <input v-model.number="activePlacement.widthMm" type="range" min="24" max="65" style="width: 100%" />
          </div>
          <div v-if="!activePlacement.isStraddle">
            <label class="field-label">旋转角度 (°)：{{ activePlacement.rotateDeg }}</label>
            <input v-model.number="activePlacement.rotateDeg" type="range" min="-45" max="45" style="width: 100%" />
          </div>
          <div>
            <label class="field-label">垂直位置 (%)：{{ activePlacement.yPct }}</label>
            <input v-model.number="activePlacement.yPct" type="range" min="5" max="95" style="width: 100%" />
          </div>
        </div>
      </div>
    </div>

    <!-- PIN 口令解锁弹窗 -->
    <div v-if="pinModalSeal" class="overlay-mask center" style="z-index: 160" @click.self="pinModalSeal = null">
      <div class="modal-box" style="width: min(380px, 100%)">
        <div class="modal-head"><strong>验证电子章用印口令</strong></div>
        <div class="modal-body" style="display: grid; gap: 10px">
          <div style="font-size: 13px">印章「<strong>{{ pinModalSeal.name }}</strong>」受独立口令保护，请输入 PIN 码解锁：</div>
          <input v-model="pinInput" type="password" class="input" placeholder="请输入用印 PIN 口令" @keyup.enter="submitPinVerify" />
        </div>
        <div class="modal-foot">
          <button class="btn" @click="pinModalSeal = null">取消</button>
          <button class="btn btn-primary" :disabled="pinVerifying" @click="submitPinVerify">
            {{ pinVerifying ? '验证中...' : '确认解锁' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
