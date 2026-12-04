<script setup lang="ts">
/**
 * @component App
 * @description 根组件：根据路由元信息决定是否包裹 AppShell 主导航外壳，并挂载全局 Toast 栈。
 */
import { useRoute } from 'vue-router';
import { useAppStore } from './stores/app';
import AppShell from './layouts/AppShell.vue';

const route = useRoute();
const store = useAppStore();
</script>

<template>
  <RouterView v-if="route.meta.noShell" />
  <AppShell v-else>
    <RouterView />
  </AppShell>

  <div class="toast-stack">
    <div v-for="t in store.toasts" :key="t.id" class="toast-item" :class="t.type">{{ t.msg }}</div>
  </div>
</template>
