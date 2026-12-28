<script setup lang="ts">
/**
 * @view LoginView
 * @description 统一登录入口：默认支持本地账号密码，若管理员已在配置中心启用飞书或 OIDC，则动态展示对应快捷按钮。
 */
import { onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest, setStoredToken } from '../api/client';
import { useAppStore } from '../stores/app';
import type { AuthUserContext } from '@pmp/shared';

const store = useAppStore();
const route = useRoute();
const router = useRouter();
const loading = ref(false);
const errorMsg = ref('');

const form = reactive({ username: '', password: '' });

onMounted(async () => {
  // 处理第三方 OAuth 回调
  const code = route.query.code as string | undefined;
  const provider = route.query.provider as 'feishu' | 'oidc' | undefined;
  if (code && (provider === 'feishu' || provider === 'oidc')) {
    loading.value = true;
    try {
      const res = await apiRequest<{ token: string; user: AuthUserContext }>('/api/v1/auth/external-callback', {
        method: 'POST',
        body: { provider, code, redirectUri: `${window.location.origin}/login?provider=${provider}` },
      });
      setStoredToken(res.token);
      store.user = res.user;
      await store.loadProjects();
      router.replace('/projects');
    } catch (err) {
      errorMsg.value = (err as Error).message;
    } finally {
      loading.value = false;
    }
  }
});

async function submitLocal() {
  errorMsg.value = '';
  loading.value = true;
  try {
    const res = await apiRequest<{ token: string; user: AuthUserContext }>('/api/v1/auth/login', {
      method: 'POST',
      body: { username: form.username, password: form.password },
    });
    setStoredToken(res.token);
    store.user = res.user;
    await store.loadProjects();
    router.push('/projects');
  } catch (err) {
    errorMsg.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}

async function loginWith(provider: 'feishu' | 'oidc') {
  try {
    const data = await apiRequest<{ url: string }>(
      `/api/v1/auth/external-url?provider=${provider}&origin=${encodeURIComponent(window.location.origin)}`,
    );
    window.location.href = data.url;
  } catch (err) {
    errorMsg.value = (err as Error).message;
  }
}
</script>

<template>
  <div class="auth-page">
    <div class="auth-card">
      <h2 style="margin: 0 0 4px">{{ store.publicConfig?.brand.siteTitle || '工程项目管理平台' }}</h2>
      <p style="margin: 0 0 18px; color: var(--muted); font-size: 13px">
        {{ store.publicConfig?.brand.subtitle || '通用多项目全过程工程管控系统' }}
      </p>

      <form v-if="store.publicConfig?.authProviders.local !== false" style="display: grid; gap: 12px" @submit.prevent="submitLocal">
        <div>
          <label class="field-label">账号</label>
          <input v-model="form.username" class="input" placeholder="请输入用户名" required />
        </div>
        <div>
          <label class="field-label">密码</label>
          <input v-model="form.password" type="password" class="input" placeholder="请输入密码" required />
        </div>

        <div v-if="errorMsg" class="tag tag-err" style="border-radius: 6px; padding: 8px 10px">{{ errorMsg }}</div>

        <button class="btn btn-primary" type="submit" :disabled="loading" style="height: 38px">
          {{ loading ? '登录中...' : '登 录' }}
        </button>
      </form>

      <div
        v-if="store.publicConfig?.authProviders.feishu || store.publicConfig?.authProviders.oidc"
        style="margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--line); display: grid; gap: 8px"
      >
        <button
          v-if="store.publicConfig?.authProviders.feishu"
          class="btn"
          type="button"
          @click="loginWith('feishu')"
        >
          使用飞书组织账号免登
        </button>
        <button
          v-if="store.publicConfig?.authProviders.oidc"
          class="btn"
          type="button"
          @click="loginWith('oidc')"
        >
          使用 {{ store.publicConfig.authProviders.oidcName || '企业统一认证' }} 登录
        </button>
      </div>
    </div>
  </div>
</template>
