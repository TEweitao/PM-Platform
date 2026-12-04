<script setup lang="ts">
/**
 * @view SetupView
 * @description 首次启动零配置初始化向导：设置平台品牌名称并创建首位超级管理员账号。
 */
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest, setStoredToken } from '../api/client';
import { useAppStore } from '../stores/app';
import type { AuthUserContext } from '@pmp/shared';

const store = useAppStore();
const router = useRouter();
const submitting = ref(false);
const errorMsg = ref('');

const form = reactive({
  siteTitle: '工程项目管理平台',
  subtitle: '通用多项目全过程工程管控系统',
  username: 'admin',
  displayName: '系统管理员',
  unitName: '建设管理单位',
  password: '',
  confirmPassword: '',
});

async function submit() {
  errorMsg.value = '';
  if (form.password.length < 6) {
    errorMsg.value = '密码长度至少 6 位';
    return;
  }
  if (form.password !== form.confirmPassword) {
    errorMsg.value = '两次输入的密码不一致';
    return;
  }
  submitting.value = true;
  try {
    const res = await apiRequest<{ token: string; user: AuthUserContext }>('/api/v1/setup/initialize', {
      method: 'POST',
      body: {
        siteTitle: form.siteTitle,
        subtitle: form.subtitle,
        username: form.username,
        displayName: form.displayName,
        unitName: form.unitName,
        password: form.password,
      },
    });
    setStoredToken(res.token);
    store.user = res.user;
    await store.loadPublicConfig();
    await store.loadProjects();
    store.toast('系统初始化完成，欢迎进入多项目门户！', 'ok');
    router.push('/projects');
  } catch (err) {
    errorMsg.value = (err as Error).message;
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="auth-page">
    <div class="auth-card">
      <div style="margin-bottom: 18px">
        <span class="tag tag-info">首次启动引导</span>
        <h2 style="margin: 10px 0 4px">欢迎部署工程项目管理平台</h2>
        <p style="margin: 0; color: var(--muted); font-size: 13px">
          当前数据库处于空白状态。请设置平台名称并创建首位超级管理员，无需任何外部账号即可开始使用。
        </p>
      </div>

      <form style="display: grid; gap: 12px" @submit.prevent="submit">
        <div>
          <label class="field-label">平台名称</label>
          <input v-model="form.siteTitle" class="input" required />
        </div>
        <div class="grid-12" style="gap: 10px">
          <div class="col-6">
            <label class="field-label">管理员登录名</label>
            <input v-model="form.username" class="input" required />
          </div>
          <div class="col-6">
            <label class="field-label">显示姓名</label>
            <input v-model="form.displayName" class="input" required />
          </div>
        </div>
        <div>
          <label class="field-label">所属单位（可选）</label>
          <input v-model="form.unitName" class="input" />
        </div>
        <div class="grid-12" style="gap: 10px">
          <div class="col-6">
            <label class="field-label">设置密码（至少6位）</label>
            <input v-model="form.password" type="password" class="input" required />
          </div>
          <div class="col-6">
            <label class="field-label">确认密码</label>
            <input v-model="form.confirmPassword" type="password" class="input" required />
          </div>
        </div>

        <div v-if="errorMsg" class="tag tag-err" style="border-radius: 6px; padding: 8px 10px">{{ errorMsg }}</div>

        <button class="btn btn-primary" type="submit" :disabled="submitting" style="height: 38px; margin-top: 6px">
          {{ submitting ? '正在初始化...' : '完成初始化并进入系统' }}
        </button>
      </form>
    </div>
  </div>
</template>
