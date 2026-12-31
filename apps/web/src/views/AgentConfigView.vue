<script setup lang="ts">
/**
 * @view AgentConfigView
 * @description 系统级「Agent 配置中心」（超级管理员专属）：
 * 包含 4 个完整配置页签：
 * 1. 供应商与模型路由（主模型 + 可选多模态识图 / 看板编排覆盖模型 + 独立连通性测试）
 * 2. 运行护栏与安全红线（轮次/超时/附件限制 + 强制两段式与敏感写保护）
 * 3. 全局人格与提示词（助手名称、回复风格、全局补充指令）
 * 4. 调用监控与审计流水（实时调用统计 KPI + 流水检索）
 */
import { onMounted, ref } from 'vue';
import { AI_PROVIDER_PRESETS, type AiGuardrailsConfig, type AiScenarioModelOverride } from '@pmp/shared';
import { apiRequest } from '../api/client';
import { useAppStore } from '../stores/app';

interface AiConfigPayload {
  enabled: boolean;
  localFallbackEnabled: boolean;
  providerPreset: string;
  providerName: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  visionModel: AiScenarioModelOverride;
  dashboardModel: AiScenarioModelOverride;
  guardrails: AiGuardrailsConfig;
  assistantName: string;
  replyStyle: 'concise' | 'detailed' | 'mobile_compact';
  globalSystemPrompt: string;
}

interface AiStatsPayload {
  summary: {
    totalCalls: number;
    successRate: number;
    llmCalls: number;
    fallbackCalls: number;
    avgDurationMs: number;
  };
  logs: Array<{
    id: string;
    project_id: string;
    user_id: string;
    scene: string;
    mode: string;
    model: string;
    tools: string[];
    duration_ms: number;
    ok: boolean;
    error_msg: string;
    created_at: string;
  }>;
}

const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });
const store = useAppStore();
const activeTab = ref<'models' | 'guardrails' | 'persona' | 'stats'>('models');
const ai = ref<AiConfigPayload | null>(null);
const stats = ref<AiStatsPayload | null>(null);
const testingTarget = ref<string>('');
const loading = ref(false);
const loadError = ref('');

function normalizeAiConfig(raw?: Partial<AiConfigPayload> | null): AiConfigPayload {
  const s = raw || {};
  return {
    enabled: Boolean(s.enabled),
    localFallbackEnabled: s.localFallbackEnabled !== false,
    providerPreset: s.providerPreset || 'custom',
    providerName: s.providerName || 'OpenAI 兼容网关',
    baseUrl: s.baseUrl || '',
    model: s.model || 'gpt-4o-mini',
    apiKey: s.apiKey || '',
    temperature: typeof s.temperature === 'number' ? s.temperature : 0.2,
    maxTokens: typeof s.maxTokens === 'number' ? s.maxTokens : 4096,
    timeoutMs: typeof s.timeoutMs === 'number' ? s.timeoutMs : 45000,
    visionModel: { enabled: false, providerName: '跟随主模型', baseUrl: '', model: '', apiKey: '', ...(s.visionModel || {}) },
    dashboardModel: { enabled: false, providerName: '跟随主模型', baseUrl: '', model: '', apiKey: '', ...(s.dashboardModel || {}) },
    guardrails: {
      maxToolRounds: 8,
      deadlineMs: 55000,
      maxHistoryTurns: 14,
      maxHistoryMsgChars: 3600,
      toolOutputMaxChars: 16000,
      maxImages: 3,
      imageMaxEdge: 1280,
      pdfMaxPages: 5,
      pdfMaxChars: 6000,
      idempotentTtlMinutes: 10,
      blockSensitiveWrites: true,
      ...(s.guardrails || {}),
    },
    assistantName: s.assistantName || '工程项目 AI 助手',
    replyStyle: s.replyStyle || 'concise',
    globalSystemPrompt: s.globalSystemPrompt || '',
  };
}

async function loadAll() {
  loading.value = true;
  loadError.value = '';
  const [cfgRes, statRes] = await Promise.allSettled([
    apiRequest<{ ai: AiConfigPayload }>('/api/v1/system/configs'),
    apiRequest<AiStatsPayload>('/api/v1/system/ai-stats'),
  ]);
  const errs: string[] = [];
  if (cfgRes.status === 'fulfilled') ai.value = normalizeAiConfig(cfgRes.value?.ai);
  else errs.push(`模型配置: ${(cfgRes.reason as Error)?.message || '加载失败'}`);
  if (statRes.status === 'fulfilled') stats.value = statRes.value;
  else errs.push(`调用监控: ${(statRes.reason as Error)?.message || '加载失败'}`);
  if (errs.length > 0) loadError.value = errs.join('；');
  loading.value = false;
}

onMounted(loadAll);

function applyPreset(presetId: string) {
  if (!ai.value) return;
  const p = AI_PROVIDER_PRESETS.find((x) => x.id === presetId);
  if (!p) return;
  ai.value.providerPreset = p.id;
  ai.value.providerName = p.name;
  if (p.baseUrl) ai.value.baseUrl = p.baseUrl;
  if (p.models.length > 0) ai.value.model = p.models[0] || '';
}

async function saveAiConfig() {
  if (!ai.value) return;
  try {
    ai.value = await apiRequest<AiConfigPayload>('/api/v1/system/configs/ai', {
      method: 'PUT',
      body: ai.value,
    });
    store.toast('Agent 全局配置已加密保存并即时生效', 'ok');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  }
}

async function testModel(target: 'primary' | 'vision' | 'dashboard') {
  testingTarget.value = target;
  try {
    // 先保存当前输入以便测试最新参数
    if (ai.value) {
      ai.value = await apiRequest<AiConfigPayload>('/api/v1/system/configs/ai', {
        method: 'PUT',
        body: ai.value,
      });
    }
    const res = await apiRequest<{ ok: boolean; message: string }>('/api/v1/system/configs/ai/test', {
      method: 'POST',
      body: { target },
    });
    store.toast(res.message, res.ok ? 'ok' : 'err');
  } catch (err) {
    store.toast((err as Error).message, 'err');
  } finally {
    testingTarget.value = '';
  }
}
</script>

<template>
  <div :class="props.embedded ? '' : 'card'" style="display: grid; gap: 16px">
    <div class="card-header" style="margin-bottom: 0">
      <div>
        <h3 class="card-title">AI 与 Agent 引擎配置</h3>
        <div style="font-size: 12px; color: var(--muted); margin-top: 2px">
          统一管理大模型路由、多模态识图、运行护栏与调用监控；所有 API Key 采用 AES-256-GCM 加密存库
        </div>
      </div>
      <button v-if="activeTab !== 'stats'" class="btn btn-primary" @click="saveAiConfig">保存全部配置</button>
    </div>

    <div class="tabs" style="margin-bottom: 4px">
      <button class="tab-btn" :class="{ active: activeTab === 'models' }" @click="activeTab = 'models'">模型路由</button>
      <button class="tab-btn" :class="{ active: activeTab === 'guardrails' }" @click="activeTab = 'guardrails'">运行护栏</button>
      <button class="tab-btn" :class="{ active: activeTab === 'persona' }" @click="activeTab = 'persona'">全局提示词</button>
      <button class="tab-btn" :class="{ active: activeTab === 'stats' }" @click="activeTab = 'stats'">调用监控</button>
    </div>

    <div
      v-if="loadError"
      style="display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 8px; background: var(--warn-weak); font-size: 12px"
    >
      <span>{{ loadError }}</span>
      <button type="button" class="btn btn-sm" @click="loadAll">重新加载</button>
    </div>

    <div v-if="activeTab !== 'stats' && !ai" style="text-align: center; padding: 28px; color: var(--muted)">
      <div>{{ loading ? '正在加载 Agent 引擎配置...' : '未能加载 Agent 配置（仅超级管理员可查看和修改）' }}</div>
      <button v-if="!loading" type="button" class="btn btn-sm" style="margin-top: 10px" @click="loadAll">重新加载</button>
    </div>
    <template v-else-if="ai">
      <!-- Tab 1: 供应商与模型路由 -->
      <div v-if="activeTab === 'models'" style="display: grid; gap: 14px">
        <div class="card" style="background: var(--brand-weak-2); display: flex; flex-wrap: wrap; gap: 18px">
          <label style="font-weight: 600">
            <input v-model="ai.enabled" type="checkbox" /> 启用外部 AI 大模型网关
          </label>
          <label>
            <input v-model="ai.localFallbackEnabled" type="checkbox" /> 未配置外部 Key 时启用本地语义规则兜底（保障零依赖可测）
          </label>
        </div>

        <div class="card" style="background: var(--fill-2); display: grid; gap: 10px">
          <div style="display: flex; justify-content: space-between; align-items: center">
            <strong>默认主模型（对话查数、草稿起草与默认编排）</strong>
            <button class="btn btn-sm" :disabled="testingTarget === 'primary'" @click="testModel('primary')">
              {{ testingTarget === 'primary' ? '测试中...' : '测试主模型连通性' }}
            </button>
          </div>

          <div class="grid-12" style="gap: 10px">
            <div class="col-4">
              <label class="field-label">供应商预设</label>
              <select v-model="ai.providerPreset" class="select" @change="applyPreset(ai.providerPreset)">
                <option v-for="p in AI_PROVIDER_PRESETS" :key="p.id" :value="p.id">{{ p.name }}</option>
              </select>
            </div>
            <div class="col-4">
              <label class="field-label">Base URL</label>
              <input v-model="ai.baseUrl" class="input" placeholder="https://api.deepseek.com/v1" />
            </div>
            <div class="col-4">
              <label class="field-label">主模型标识</label>
              <input v-model="ai.model" class="input" placeholder="如 deepseek-chat / gpt-4o-mini" />
            </div>
            <div class="col-6">
              <label class="field-label">API Key（密文存库，留空或掩码不覆盖原密钥）</label>
              <input v-model="ai.apiKey" class="input" placeholder="sk-..." />
            </div>
            <div class="col-2">
              <label class="field-label">温度 (0~1)</label>
              <input v-model.number="ai.temperature" type="number" step="0.1" min="0" max="1" class="input" />
            </div>
            <div class="col-2">
              <label class="field-label">最大 Tokens</label>
              <input v-model.number="ai.maxTokens" type="number" class="input" />
            </div>
            <div class="col-2">
              <label class="field-label">超时 (ms)</label>
              <input v-model.number="ai.timeoutMs" type="number" class="input" />
            </div>
          </div>
        </div>

        <!-- 可选场景覆盖：多模态识图 -->
        <div class="card" style="background: var(--fill-2); display: grid; gap: 10px">
          <div style="display: flex; justify-content: space-between; align-items: center">
            <label style="font-weight: 600">
              <input v-model="ai.visionModel.enabled" type="checkbox" /> 单独配置「多模态识图」模型（主模型不支持看图时启用）
            </label>
            <button v-if="ai.visionModel.enabled" class="btn btn-sm" :disabled="testingTarget === 'vision'" @click="testModel('vision')">
              {{ testingTarget === 'vision' ? '测试中...' : '测试识图模型' }}
            </button>
          </div>
          <div v-if="ai.visionModel.enabled" class="grid-12" style="gap: 10px">
            <div class="col-4"><label class="field-label">识图 Base URL（留空跟随主模型）</label><input v-model="ai.visionModel.baseUrl" class="input" /></div>
            <div class="col-4"><label class="field-label">视觉模型名</label><input v-model="ai.visionModel.model" class="input" placeholder="如 qwen-vl-max / gpt-4o" /></div>
            <div class="col-4"><label class="field-label">API Key（留空跟随主模型）</label><input v-model="ai.visionModel.apiKey" class="input" /></div>
          </div>
        </div>

        <!-- 可选场景覆盖：看板编排 -->
        <div class="card" style="background: var(--fill-2); display: grid; gap: 10px">
          <div style="display: flex; justify-content: space-between; align-items: center">
            <label style="font-weight: 600">
              <input v-model="ai.dashboardModel.enabled" type="checkbox" /> 单独配置「总览看板编排」模型（可选）
            </label>
            <button v-if="ai.dashboardModel.enabled" class="btn btn-sm" :disabled="testingTarget === 'dashboard'" @click="testModel('dashboard')">
              {{ testingTarget === 'dashboard' ? '测试中...' : '测试编排模型' }}
            </button>
          </div>
          <div v-if="ai.dashboardModel.enabled" class="grid-12" style="gap: 10px">
            <div class="col-4"><label class="field-label">编排 Base URL（留空跟随主模型）</label><input v-model="ai.dashboardModel.baseUrl" class="input" /></div>
            <div class="col-4"><label class="field-label">编排模型名</label><input v-model="ai.dashboardModel.model" class="input" /></div>
            <div class="col-4"><label class="field-label">API Key（留空跟随主模型）</label><input v-model="ai.dashboardModel.apiKey" class="input" /></div>
          </div>
        </div>
      </div>

      <!-- Tab 2: 运行护栏 -->
      <div v-else-if="activeTab === 'guardrails'" style="display: grid; gap: 14px">
        <div class="grid-12" style="gap: 12px">
          <div class="col-4"><label class="field-label">单轮最大 Tool 调用轮次 (1~12)</label><input v-model.number="ai.guardrails.maxToolRounds" type="number" min="1" max="12" class="input" /></div>
          <div class="col-4"><label class="field-label">单次对话硬超时 (ms)</label><input v-model.number="ai.guardrails.deadlineMs" type="number" class="input" /></div>
          <div class="col-4"><label class="field-label">保留上下文历史轮数 (2~30)</label><input v-model.number="ai.guardrails.maxHistoryTurns" type="number" min="2" max="30" class="input" /></div>
          <div class="col-4"><label class="field-label">单条历史消息字符上限</label><input v-model.number="ai.guardrails.maxHistoryMsgChars" type="number" min="800" max="12000" class="input" /></div>
          <div class="col-4"><label class="field-label">工具返回序列化字符预算</label><input v-model.number="ai.guardrails.toolOutputMaxChars" type="number" min="2000" max="60000" class="input" /></div>
          <div class="col-4"><label class="field-label">确认提交幂等防重窗口 (分钟)</label><input v-model.number="ai.guardrails.idempotentTtlMinutes" type="number" class="input" /></div>
          <div class="col-4"><label class="field-label">单次最多附带图片数</label><input v-model.number="ai.guardrails.maxImages" type="number" min="1" max="5" class="input" /></div>
          <div class="col-4"><label class="field-label">图片端侧压缩长边 (px)</label><input v-model.number="ai.guardrails.imageMaxEdge" type="number" class="input" /></div>
          <div class="col-4"><label class="field-label">PDF 提取最大页数</label><input v-model.number="ai.guardrails.pdfMaxPages" type="number" class="input" /></div>
        </div>

        <div class="card" style="background: var(--warn-weak); border-color: var(--warn)">
          <strong>平台强制安全红线（不可关闭）</strong>
          <ul style="margin: 6px 0 0; padding-left: 18px; font-size: 13px; color: var(--text-2)">
            <li>写操作强制走「两段式草稿确认卡片 → 确定性 `/ai/commit` 幂等落库」，模型绝不直接修改数据库。</li>
            <li>所有工具严格按登录用户项目 RBAC 与标段 `sectionScopes` 动态收缩，越权操作强制拦截 403。</li>
            <li>保护性资源隔离：会话助手禁止修改合同主表、标段合同价及月度结算入账（仅支持查询）。</li>
          </ul>
        </div>
      </div>

      <!-- Tab 3: 全局人格与提示词 -->
      <div v-else-if="activeTab === 'persona'" class="grid-12" style="gap: 12px">
        <div class="col-6">
          <label class="field-label">助手显示名称</label>
          <input v-model="ai.assistantName" class="input" />
        </div>
        <div class="col-6">
          <label class="field-label">默认回复风格</label>
          <select v-model="ai.replyStyle" class="select">
            <option value="concise">精简要点（推荐）</option>
            <option value="detailed">详细分析说明</option>
            <option value="mobile_compact">移动端紧凑短表</option>
          </select>
        </div>
        <div class="col-12">
          <label class="field-label">全局补充系统指令（追加注入所有项目会话的 System Prompt）</label>
          <textarea v-model="ai.globalSystemPrompt" class="textarea" rows="5" placeholder="如：汇报金额默认保留两位小数，重点关注即将到期的保函与逾期任务。" />
        </div>
      </div>
    </template>

    <!-- Tab 4: 调用监控与审计 -->
    <div v-if="activeTab === 'stats' && !stats" style="text-align: center; padding: 28px; color: var(--muted)">
      <div>{{ loading ? '正在加载调用监控数据...' : '暂无调用监控数据，请重试加载' }}</div>
      <button v-if="!loading" type="button" class="btn btn-sm" style="margin-top: 10px" @click="loadAll">刷新流水</button>
    </div>
    <div v-else-if="activeTab === 'stats' && stats" style="display: grid; gap: 14px">
      <div class="grid-12">
        <div class="card col-3"><div style="font-size: 12px; color: var(--muted)">总调用次数</div><div class="kpi-value" style="font-size: 24px; font-weight: 700">{{ stats.summary.totalCalls }}</div></div>
        <div class="card col-3"><div style="font-size: 12px; color: var(--muted)">调用成功率</div><div class="kpi-value" style="font-size: 24px; font-weight: 700; color: var(--ok)">{{ stats.summary.successRate }}%</div></div>
        <div class="card col-3"><div style="font-size: 12px; color: var(--muted)">LLM / 本地兜底</div><div class="kpi-value" style="font-size: 24px; font-weight: 700">{{ stats.summary.llmCalls }} / {{ stats.summary.fallbackCalls }}</div></div>
        <div class="card col-3"><div style="font-size: 12px; color: var(--muted)">平均耗时</div><div class="kpi-value" style="font-size: 24px; font-weight: 700">{{ stats.summary.avgDurationMs }} ms</div></div>
      </div>
      <div style="display: flex; justify-content: flex-end"><button class="btn btn-sm" @click="loadAll">刷新流水</button></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>时间</th><th>场景</th><th>模式</th><th>模型</th><th>调用工具</th><th>耗时</th><th>状态</th></tr></thead>
          <tbody>
            <tr v-if="!stats.logs.length"><td colspan="7" style="text-align: center; color: var(--muted)">暂无调用流水</td></tr>
            <tr v-for="l in stats.logs" :key="l.id">
              <td class="num">{{ l.created_at }}</td>
              <td>{{ l.scene }}</td>
              <td>{{ l.mode }}</td>
              <td>{{ l.model }}</td>
              <td>{{ l.tools.join(', ') || '—' }}</td>
              <td class="num">{{ l.duration_ms }}ms</td>
              <td><span class="tag" :class="l.ok ? 'tag-ok' : 'tag-err'">{{ l.ok ? '成功' : l.error_msg || '失败' }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
