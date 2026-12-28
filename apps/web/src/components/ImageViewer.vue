<script setup lang="ts">
/**
 * @component ImageViewer
 * @description 全屏图纸与施工影像查看器：支持滚轮/双指缩放（0.2x~25x）、拖拽平移、90°旋转、双击/1:1重置、快捷键与一键下载。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';

export interface ViewerMediaItem {
  id: string;
  fileName: string;
  url: string;
  mimeType?: string;
}

const props = defineProps<{
  items: ViewerMediaItem[];
  initialIndex?: number;
}>();

const emit = defineEmits<{ (e: 'close'): void }>();

const index = ref(props.initialIndex || 0);
const scale = ref(1);
const rotate = ref(0);
const tx = ref(0);
const ty = ref(0);
const dragging = ref(false);
let startX = 0;
let startY = 0;
let pinchStartDist = 0;
let pinchStartScale = 1;

const current = computed(() => props.items[index.value]);
const isPdf = computed(() => (current.value?.mimeType || '').includes('pdf') || /\.pdf$/i.test(current.value?.fileName || ''));

function resetTransform() {
  scale.value = 1;
  rotate.value = 0;
  tx.value = 0;
  ty.value = 0;
}

function prev() {
  if (index.value > 0) {
    index.value -= 1;
    resetTransform();
  }
}

function next() {
  if (index.value < props.items.length - 1) {
    index.value += 1;
    resetTransform();
  }
}

function onWheel(e: WheelEvent) {
  const delta = e.deltaY < 0 ? 1.18 : 0.85;
  scale.value = Math.min(25, Math.max(0.2, Number((scale.value * delta).toFixed(2))));
}

function toggleFitOrActual() {
  if (Math.abs(scale.value - 1) < 0.05) {
    scale.value = 2.5;
  } else {
    resetTransform();
  }
}

function touchDist(t1: Touch, t2: Touch) {
  return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
}

function onTouchStart(e: TouchEvent) {
  if (e.touches.length === 2) {
    dragging.value = false;
    pinchStartDist = touchDist(e.touches[0], e.touches[1]);
    pinchStartScale = scale.value;
  } else if (e.touches.length === 1) {
    dragging.value = true;
    startX = e.touches[0].clientX - tx.value;
    startY = e.touches[0].clientY - ty.value;
  }
}

function onTouchMove(e: TouchEvent) {
  if (e.touches.length === 2 && pinchStartDist > 0) {
    const ratio = touchDist(e.touches[0], e.touches[1]) / pinchStartDist;
    scale.value = Math.min(25, Math.max(0.2, Number((pinchStartScale * ratio).toFixed(2))));
  } else if (e.touches.length === 1 && dragging.value) {
    tx.value = e.touches[0].clientX - startX;
    ty.value = e.touches[0].clientY - startY;
  }
}

function onTouchEnd() {
  dragging.value = false;
  pinchStartDist = 0;
}

function onMouseDown(e: MouseEvent) {
  dragging.value = true;
  startX = e.clientX - tx.value;
  startY = e.clientY - ty.value;
}

function onMouseMove(e: MouseEvent) {
  if (!dragging.value) return;
  tx.value = e.clientX - startX;
  ty.value = e.clientY - startY;
}

function onMouseUp() {
  dragging.value = false;
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === 'Escape') emit('close');
  else if (e.key === 'ArrowLeft') prev();
  else if (e.key === 'ArrowRight') next();
  else if (e.key === '+' || e.key === '=') scale.value = Math.min(25, Number((scale.value * 1.25).toFixed(2)));
  else if (e.key === '-' || e.key === '_') scale.value = Math.max(0.2, Number((scale.value * 0.8).toFixed(2)));
  else if (e.key === '0' || e.key === '1') resetTransform();
  else if (e.key === 'r' || e.key === 'R') rotate.value = (rotate.value + 90) % 360;
}

onMounted(() => window.addEventListener('keydown', onKeyDown));
onUnmounted(() => window.removeEventListener('keydown', onKeyDown));
</script>

<template>
  <div
    style="position: fixed; inset: 0; background: rgba(6, 12, 24, 0.92); z-index: 150; display: flex; flex-direction: column; color: #fff"
    @mousemove="onMouseMove"
    @mouseup="onMouseUp"
  >
    <div style="padding: 12px 18px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(255,255,255,0.12)">
      <div style="font-size: 14px; font-weight: 600">
        {{ current?.fileName }} <span style="color: #94a3b8; font-weight: 400">({{ index + 1 }} / {{ items.length }})</span>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <button class="btn btn-sm" @click="prev" :disabled="index === 0">上一张</button>
        <button class="btn btn-sm" @click="next" :disabled="index >= items.length - 1">下一张</button>
        <button class="btn btn-sm" @click="scale = Math.min(25, Number((scale * 1.25).toFixed(2)))">放大 (+)</button>
        <button class="btn btn-sm" @click="scale = Math.max(0.2, Number((scale * 0.8).toFixed(2)))">缩小 (-)</button>
        <button class="btn btn-sm" @click="rotate = (rotate + 90) % 360">旋转 (R)</button>
        <button class="btn btn-sm" @click="resetTransform">复位 (0)</button>
        <a class="btn btn-sm btn-primary" :href="current?.url" :download="current?.fileName" target="_blank">下载原件</a>
        <button class="btn btn-sm btn-danger" @click="emit('close')">关闭 (Esc)</button>
      </div>
    </div>

    <div
      style="flex: 1; overflow: hidden; display: grid; place-items: center; cursor: grab; touch-action: none"
      @wheel.prevent="onWheel"
      @mousedown="onMouseDown"
      @dblclick="toggleFitOrActual"
      @touchstart.prevent="onTouchStart"
      @touchmove.prevent="onTouchMove"
      @touchend="onTouchEnd"
    >
      <iframe
        v-if="isPdf && current"
        :src="current.url"
        style="width: 90%; height: 92%; border: none; background: #fff; border-radius: 6px"
      />
      <img
        v-else-if="current"
        :src="current.url"
        :alt="current.fileName"
        draggable="false"
        :style="{
          maxWidth: '92vw',
          maxHeight: '84vh',
          transform: `translate(${tx}px, ${ty}px) scale(${scale}) rotate(${rotate}deg)`,
          transition: dragging ? 'none' : 'transform 0.12s ease',
        }"
      />
    </div>
  </div>
</template>
