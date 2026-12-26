<script setup lang="ts">
/**
 * @view SystemAdminView
 * @description 全局系统治理与外部资源加密配置中心：
 * 脱离环境变量硬编码，集中管理品牌、身份认证(本地/飞书/OIDC)、文件存储(本地/S3)、通知渠道、AI 网关、外部扩展应用插槽与全局用户。
 */
import { onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';
import MdIcon from '../components/MdIcon.vue';
import AgentConfigView from './AgentConfigView.vue';

const route = useRoute();
const store = useAppStore();
type SysTab = 'brand' | 'users' | 'auth' | 'storage' | 'notify' | 'ext' | 'agent';
const VALID_SYS_TABS: SysTab[] = ['brand', 'users', 'auth', 'storage', 'notify', 'ext', 'agent'];
const initTab = String(route.query.tab || 'brand') as SysTab;
const activeTab = ref<SysTab>(VALID_SYS_TABS.includes(initTab) ? initTab : 'brand');
watch(
  () => route.query.tab,
  (t) => {
    const k = String(t || '') as SysTab;
    if (VALID_SYS_TABS.includes(k)) activeTab.value = k;
  },
);

const NAV_GROUPS: Array<{ title: string; items: Array<{ key: SysTab; label: string; icon: string }> }> = [
  {
    title: '平台与账号',
    items: [
      { key: 'brand', label: '基础品牌', icon: 'brand' },
      { key: 'users', label: '全局用户', icon: 'users' },
    ],
  },
  {
    title: '认证与集成',
    items: [
      { key: 'auth', label: '身份认证', icon: 'shield' },
      { key: 'storage', label: '文件存储', icon: 'cloud' },
      { key: 'notify', label: '通知渠道', icon: 'bell' },
      { key: 'ext', label: '外部扩展插槽', icon: 'apps' },
    ],
  },
  {
    title: '智能引擎',
    items: [{ key: 'agent', label: 'AI 与 Agent 引擎', icon: 'sparkle' }],
  },
];

const configs = ref<Record<string, Record<string, unknown>> | null>(null);
const users = ref<Array<{ id: string; username: string; displayName: string; unitName: string; isSuperAdmin: boolean; status: string }>>([]);
const extApps = ref<Array<{ id: string; projectId: string | null; name: string; subtitle: string; url: string; openMode: 'new_tab' | 'iframe'; enabled: boolean; passContext?: boolean }>>([]);
const loading = ref(false);
const loadError = ref('');

const newUser = reactive({ username: '', displayName: '', password: '', unitName: '', isSuperAdmin: false });
const newExt = reactive({ name: '', subtitle: '', url: '', openMode: 'new_tab' as 'new_tab' | 'iframe', projectId: '', passContext: false });

function normalizeSystemConfigs(raw?: Record<string, Record<string, unknown>> | null): Record<string, Record<string, unknown>> {
  const src = raw || {};
  const auth = (src.auth || {}) as Record<string, unknown>;
  const storage = (src.storage || {}) as Record<string, unknown>;
  const notify = (src.notify || {}) as Record<string, unknown>;
  return {
    brand: { siteTitle: '工程项目管理平台', subtitle: '', timezone: 'Asia/Shanghai', ...(src.brand || {}) },
    auth: {
      localEnabled: true,
      ...auth,
      feishu: { enabled: false, appId: '', appSecret: '', redirectUri: '', ...((auth.feishu as Record<string, unknown>) || {}) },
      oidc: { enabled: false, providerName: '', issuerUrl: '', clientId: '', clientSecret: '', redirectUri: '', ...((auth.oidc as Record<string, unknown>) || {}) },
    },
    storage: {
      driver: 'local',
      localBaseDir: './data/uploads',
      maxUploadMb: 50,
      ...storage,
      s3: { endpoint: '', region: 'auto', bucket: '', accessKeyId: '', secretAccessKey: '', ...((storage.s3 as Record<string, unknown>) || {}) },
    },
    notify: {
      ...notify,
      feishuWebhook: { enabled: false, url: '', secret: '', ...((notify.feishuWebhook as Record<string, unknown>) || {}) },
      dingtalkWebhook: { enabled: false, url: '', secret: '', ...((notify.dingtalkWebhook as Record<string, unknown>) || {}) },
      customWebhook: { enabled: false, url: '', hmacSecret: '', ...((notify.customWebhook as Record<string, unknown>) || {}) },
    },
    ai: { ...(src.ai || {}) },
  };
}

async function loadAll() {
  loading.value = true;
  loadError.value = '';
  const [cfgRes, uRes, eRes] = await Promise.allSettled([
    apiRequest<Record<string, Record<string, unknown>>>('/api/v1/system/configs'),
    apiRequest<typeof users.value>('/api/v1/system/users'),
    apiRequest<typeof extApps.value>('/api/v1/system/external-apps?includeDisabled=1'),
  ]);
  const errs: string[] = [];
  if (cfgRes.status === 'fulfilled') configs.value = normalizeSystemConfigs(cfgRes.value);
  else errs.push(`系统配置: ${(cfgRes.reason as Error)?.message || '加载失败'}`);
  if (uRes.status === 'fulfilled') users.value = uRes.value;
  else errs.push(`用户列表: ${(uRes.reason as Error)?.message || '加载失败'}`);
  if (eRes.status === 'fulfilled') extApps.value = eRes.value;
  else errs.push(`外部应用: ${(eRes.reason as Error)?.message || '加载失败'}`);
  if (errs.length > 0) loadError.value = errs.join('；');
  loading.value = false;
}

onMounted(loadAll);

async function saveCategory(cat: string) {
  if (!configs.value) return;
  try {
    configs.value[cat] = await apiRequest(`/api/v1/system/configs/${cat}`, {
      method: 'PUT',
      body: configs.value[cat],
    });
    await store.loadPublicConfig();
    store.toast(`配置 [${cat}] 已加密保存并热生效`, 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function testCategory(cat: string) {
  try {
    const res = await apiRequest<{ ok?: boolean; message?: string; results?: Array<{ channel: string; ok: boolean; detail: string }> }>(
      `/api/v1/system/configs/${cat}/test`,
      { method: 'POST' },
    );
    if (res.results) {
      store.toast(res.results.map((r) => `${r.channel}:${r.ok ? '成功' : r.detail}`).join(' | ') || '未启用任何通知渠道', 'info');
    } else {
      store.toast(res.message || '测试完成', res.ok ? 'ok' : 'err');
    }
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function createUser() {
  try {
    await apiRequest('/api/v1/system/users', { method: 'POST', body: newUser });
    Object.assign(newUser, { username: '', displayName: '', password: '', unitName: '', isSuperAdmin: false });
    await loadAll();
    store.toast('用户创建成功', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function addExtApp() {
  try {
    await apiRequest('/api/v1/system/external-apps', {
      method: 'POST',
      body: { ...newExt, projectId: newExt.projectId || null, enabled: true },
    });
    Object.assign(newExt, { name: '', subtitle: '', url: '', openMode: 'new_tab', projectId: '', passContext: false });
    await loadAll();
    store.toast('外部扩展应用已挂载', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function removeExtApp(id: string) {
  await apiRequest(`/api/v1/system/external-apps/${id}`, { method: 'DELETE' });
  await loadAll();
}
</script>

<template>
  <div class="page-wrap">
    <div class="page-head">
      <div>
        <h2 class="page-title">系统管理</h2>
        <div class="page-sub">全局品牌、认证存储、外部扩展与 AI 引擎配置（凭据均通过 AES-256-GCM 加密存库）</div>
      </div>
    </div>

    <div class="settings-shell">
      <nav class="settings-nav" aria-label="系统管理导航">
        <template v-for="grp in NAV_GROUPS" :key="grp.title">
          <div class="settings-group-label">{{ grp.title }}</div>
          <button
            v-for="it in grp.items"
            :key="it.key"
            type="button"
            class="settings-nav-item"
            :class="{ active: activeTab === it.key }"
            @click="activeTab = it.key"
          >
            <MdIcon :name="it.icon" :size="16" />
            <span>{{ it.label }}</span>
          </button>
        </template>
      </nav>

      <div class="settings-pane">
        <div class="card" style="display: grid; gap: 14px">
          <div
            v-if="loadError"
            style="display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 8px; background: var(--warn-weak); font-size: 12px"
          >
            <span>{{ loadError }}</span>
            <button type="button" class="btn btn-sm" @click="loadAll">重新加载</button>
          </div>
          <!-- AI 与 Agent 统一配置中心（独立加载，不阻塞也不依赖 configs） -->
          <AgentConfigView v-if="activeTab === 'agent'" :embedded="true" />
          <div
            v-else-if="['brand', 'auth', 'storage', 'notify'].includes(activeTab) && !configs"
            style="text-align: center; padding: 32px; color: var(--muted)"
          >
            <div>{{ loading ? '正在加载系统配置...' : '未能加载系统配置（仅超级管理员可查看和修改）' }}</div>
            <button v-if="!loading" type="button" class="btn btn-sm" style="margin-top: 10px" @click="loadAll">重新加载</button>
          </div>
          <template v-else-if="configs">
      <!-- Brand -->
      <div v-if="activeTab === 'brand'" class="grid-12" style="gap: 12px">
        <div class="col-6"><label class="field-label">平台标题</label><input v-model="configs.brand.siteTitle" class="input" /></div>
        <div class="col-6"><label class="field-label">副标题</label><input v-model="configs.brand.subtitle" class="input" /></div>
        <div class="col-12" style="display: flex; justify-content: flex-end">
          <button class="btn btn-primary" @click="saveCategory('brand')">保存基础设置</button>
        </div>
      </div>

      <!-- Auth -->
      <div v-else-if="activeTab === 'auth'" style="display: grid; gap: 14px">
        <label><input v-model="configs.auth.localEnabled" type="checkbox" /> 启用内置本地账号密码登录</label>
        <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
          <label><input v-model="(configs.auth.feishu as any).enabled" type="checkbox" /> 启用飞书企业自建应用免登</label>
          <div class="grid-12" style="gap: 8px">
            <div class="col-4"><label class="field-label">App ID</label><input v-model="(configs.auth.feishu as any).appId" class="input" /></div>
            <div class="col-4"><label class="field-label">App Secret</label><input v-model="(configs.auth.feishu as any).appSecret" class="input" placeholder="留空或掩码则保持原密钥" /></div>
            <div class="col-4"><label class="field-label">回调 URI</label><input v-model="(configs.auth.feishu as any).redirectUri" class="input" /></div>
          </div>
        </div>
        <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
          <label><input v-model="(configs.auth.oidc as any).enabled" type="checkbox" /> 启用通用 OIDC 单点登录</label>
          <div class="grid-12" style="gap: 8px">
            <div class="col-4"><label class="field-label">显示名称</label><input v-model="(configs.auth.oidc as any).providerName" class="input" /></div>
            <div class="col-4"><label class="field-label">Issuer URL</label><input v-model="(configs.auth.oidc as any).issuerUrl" class="input" /></div>
            <div class="col-4"><label class="field-label">Client ID</label><input v-model="(configs.auth.oidc as any).clientId" class="input" /></div>
            <div class="col-6"><label class="field-label">Client Secret</label><input v-model="(configs.auth.oidc as any).clientSecret" class="input" /></div>
            <div class="col-6"><label class="field-label">回调 URI</label><input v-model="(configs.auth.oidc as any).redirectUri" class="input" /></div>
          </div>
        </div>
        <div style="display: flex; justify-content: flex-end"><button class="btn btn-primary" @click="saveCategory('auth')">保存认证配置</button></div>
      </div>

      <!-- Storage -->
      <div v-else-if="activeTab === 'storage'" style="display: grid; gap: 12px">
        <div class="grid-12" style="gap: 10px">
          <div class="col-4">
            <label class="field-label">存储驱动</label>
            <select v-model="configs.storage.driver" class="select">
              <option value="local">本地持久化磁盘 (默认零依赖)</option>
              <option value="s3">S3 兼容对象存储 (OSS / COS / MinIO)</option>
            </select>
          </div>
          <div class="col-4"><label class="field-label">本地目录</label><input v-model="configs.storage.localBaseDir" class="input" /></div>
          <div class="col-4"><label class="field-label">单文件上限 (MB)</label><input v-model.number="configs.storage.maxUploadMb" type="number" class="input" /></div>
        </div>
        <div v-if="configs.storage.driver === 's3'" class="grid-12" style="gap: 8px; background: var(--fill-2); padding: 12px; border-radius: 8px">
          <div class="col-6"><label class="field-label">Endpoint</label><input v-model="(configs.storage.s3 as any).endpoint" class="input" /></div>
          <div class="col-3"><label class="field-label">Region</label><input v-model="(configs.storage.s3 as any).region" class="input" /></div>
          <div class="col-3"><label class="field-label">Bucket</label><input v-model="(configs.storage.s3 as any).bucket" class="input" /></div>
          <div class="col-6"><label class="field-label">AccessKeyId</label><input v-model="(configs.storage.s3 as any).accessKeyId" class="input" /></div>
          <div class="col-6"><label class="field-label">SecretAccessKey</label><input v-model="(configs.storage.s3 as any).secretAccessKey" class="input" /></div>
        </div>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <button class="btn" @click="testCategory('storage')">读写探针测试</button>
          <button class="btn btn-primary" @click="saveCategory('storage')">保存存储配置</button>
        </div>
      </div>

      <!-- Notify -->
      <div v-else-if="activeTab === 'notify'" style="display: grid; gap: 12px">
        <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
          <label><input v-model="(configs.notify.feishuWebhook as any).enabled" type="checkbox" /> 飞书群机器人 Webhook</label>
          <input v-model="(configs.notify.feishuWebhook as any).url" class="input" placeholder="Webhook URL" />
        </div>
        <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
          <label><input v-model="(configs.notify.dingtalkWebhook as any).enabled" type="checkbox" /> 钉钉群机器人 Webhook</label>
          <input v-model="(configs.notify.dingtalkWebhook as any).url" class="input" placeholder="Webhook URL" />
        </div>
        <div class="card" style="background: var(--fill-2); display: grid; gap: 8px">
          <label><input v-model="(configs.notify.customWebhook as any).enabled" type="checkbox" /> 通用 HMAC-SHA256 Webhook</label>
          <input v-model="(configs.notify.customWebhook as any).url" class="input" placeholder="接收地址 URL" />
          <input v-model="(configs.notify.customWebhook as any).hmacSecret" class="input" placeholder="签名密钥 (可选)" />
        </div>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <button class="btn" @click="testCategory('notify')">发送测试通知</button>
          <button class="btn btn-primary" @click="saveCategory('notify')">保存通知配置</button>
        </div>
      </div>
    </template>

    <!-- 外部扩展应用插槽 -->
    <div v-if="activeTab === 'ext'" style="display: grid; gap: 12px">
      <div class="grid-12" style="gap: 8px; background: var(--fill-2); padding: 12px; border-radius: 8px; align-items: center">
        <div class="col-3"><input v-model="newExt.name" class="input" placeholder="应用名称，如 BIM 看板" /></div>
        <div class="col-4"><input v-model="newExt.url" class="input" placeholder="https://..." /></div>
        <div class="col-2">
          <select v-model="newExt.openMode" class="select">
            <option value="new_tab">新标签打开</option>
            <option value="iframe">弹窗内嵌</option>
          </select>
        </div>
        <div class="col-2"><label style="font-size: 12px"><input v-model="newExt.passContext" type="checkbox" /> 透传项目上下文</label></div>
        <div class="col-1"><button class="btn btn-primary btn-sm" style="width: 100%" @click="addExtApp">添加</button></div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>名称</th><th>地址</th><th>方式</th><th>上下文透传</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="e in extApps" :key="e.id">
              <td>{{ e.name }}</td>
              <td>{{ e.url }}</td>
              <td>{{ e.openMode }}</td>
              <td><span class="tag" :class="e.passContext ? 'tag-ok' : 'tag-info'">{{ e.passContext ? '已开启' : '关闭' }}</span></td>
              <td><button class="btn btn-sm btn-danger" @click="removeExtApp(e.id)">删除</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 全局用户 -->
    <div v-if="activeTab === 'users'" style="display: grid; gap: 12px">
      <div class="grid-12" style="gap: 8px; background: var(--fill-2); padding: 12px; border-radius: 8px; align-items: center">
        <div class="col-3"><input v-model="newUser.username" class="input" placeholder="登录用户名" /></div>
        <div class="col-3"><input v-model="newUser.displayName" class="input" placeholder="显示姓名" /></div>
        <div class="col-3"><input v-model="newUser.password" type="password" class="input" placeholder="初始密码(>=6位)" /></div>
        <div class="col-2"><label style="font-size: 12px"><input v-model="newUser.isSuperAdmin" type="checkbox" /> 超级管理员</label></div>
        <div class="col-1"><button class="btn btn-primary btn-sm" @click="createUser">新增</button></div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>账号</th><th>姓名</th><th>单位</th><th>超管</th><th>状态</th></tr></thead>
          <tbody>
            <tr v-for="u in users" :key="u.id">
              <td>{{ u.username }}</td>
              <td>{{ u.displayName }}</td>
              <td>{{ u.unitName || '—' }}</td>
              <td>{{ u.isSuperAdmin ? '是' : '否' }}</td>
              <td><span class="tag tag-ok">{{ u.status }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
        </div>
      </div>
    </div>
  </div>
</template>
