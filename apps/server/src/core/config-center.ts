/**
 * @module server/core/config-center
 * @description 统一外部资源配置中心：遵循「数据库密文配置 > 环境变量 > 安全默认/关闭」三层优先级，
 * 覆盖品牌、身份认证(本地/飞书/OIDC)、存储(本地/S3)、通知(Webhook/机器人)及 AI 网关五大配置域。
 */

import type { DbClient } from '../db/client.js';
import { nowTimestamp } from '../db/client.js';
import type { AiGuardrailsConfig, AiScenarioModelOverride, SystemConfigCategory } from '@pmp/shared';
import { decryptText, encryptText, maskSecret } from './crypto.js';

export interface BrandConfig {
  siteTitle: string;
  subtitle: string;
  timezone: string;
  publicBaseUrl: string;
}

export interface AuthConfig {
  localEnabled: boolean;
  feishu: {
    enabled: boolean;
    appId: string;
    appSecret: string;
    redirectUri: string;
  };
  oidc: {
    enabled: boolean;
    providerName: string;
    issuerUrl: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    scopes: string;
  };
}

export interface StorageConfig {
  driver: 'local' | 's3';
  localBaseDir: string;
  maxUploadMb: number;
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    keyPrefix: string;
    forcePathStyle: boolean;
  };
}

export interface NotifyConfig {
  feishuWebhook: { enabled: boolean; url: string; secret: string };
  dingtalkWebhook: { enabled: boolean; url: string; secret: string };
  wecomWebhook: { enabled: boolean; url: string };
  customWebhook: { enabled: boolean; url: string; hmacSecret: string };
}

export interface AiGatewayConfig {
  enabled: boolean;
  /** 未配置外部 Key 时是否启用内置本地规则引擎兜底 */
  localFallbackEnabled: boolean;
  providerPreset: string;
  providerName: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  /** 可选场景覆盖：多模态识图模型 */
  visionModel: AiScenarioModelOverride;
  /** 可选场景覆盖：总览看板编排模型 */
  dashboardModel: AiScenarioModelOverride;
  /** 全局运行护栏与安全红线 */
  guardrails: AiGuardrailsConfig;
  /** 助手名称与回复风格 */
  assistantName: string;
  replyStyle: 'concise' | 'detailed' | 'mobile_compact';
  globalSystemPrompt: string;
}

export interface ConfigMap {
  brand: BrandConfig;
  auth: AuthConfig;
  storage: StorageConfig;
  notify: NotifyConfig;
  ai: AiGatewayConfig;
}

/** 构造各配置域零外部依赖默认值 */
function defaultConfigs(): ConfigMap {
  return {
    brand: {
      siteTitle: '工程项目管理平台',
      subtitle: '通用多项目全过程工程管控系统',
      timezone: 'Asia/Shanghai',
      publicBaseUrl: '',
    },
    auth: {
      localEnabled: true,
      feishu: {
        enabled: Boolean(process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET),
        appId: process.env.FEISHU_APP_ID || '',
        appSecret: process.env.FEISHU_APP_SECRET || '',
        redirectUri: process.env.FEISHU_REDIRECT_URI || '',
      },
      oidc: {
        enabled: false,
        providerName: '企业统一认证',
        issuerUrl: '',
        clientId: '',
        clientSecret: '',
        redirectUri: '',
        scopes: 'openid profile email',
      },
    },
    storage: {
      driver: 'local',
      localBaseDir: process.env.UPLOAD_DIR || './data/uploads',
      maxUploadMb: 50,
      s3: {
        endpoint: process.env.S3_ENDPOINT || '',
        region: process.env.S3_REGION || 'auto',
        bucket: process.env.S3_BUCKET || '',
        accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
        keyPrefix: 'pmp/',
        forcePathStyle: true,
      },
    },
    notify: {
      feishuWebhook: { enabled: false, url: '', secret: '' },
      dingtalkWebhook: { enabled: false, url: '', secret: '' },
      wecomWebhook: { enabled: false, url: '' },
      customWebhook: { enabled: false, url: '', hmacSecret: '' },
    },
    ai: {
      enabled: Boolean(process.env.AI_API_KEY && process.env.AI_BASE_URL),
      localFallbackEnabled: true,
      providerPreset: 'custom',
      providerName: 'OpenAI 兼容网关',
      baseUrl: process.env.AI_BASE_URL || '',
      model: process.env.AI_MODEL || 'gpt-4o-mini',
      apiKey: process.env.AI_API_KEY || '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutMs: 45000,
      visionModel: {
        enabled: false,
        providerName: '跟随主模型',
        baseUrl: '',
        model: '',
        apiKey: '',
      },
      dashboardModel: {
        enabled: false,
        providerName: '跟随主模型',
        baseUrl: '',
        model: '',
        apiKey: '',
      },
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
      },
      assistantName: '工程项目 AI 助手',
      replyStyle: 'concise',
      globalSystemPrompt: '',
    },
  };
}

/** 分离各域的明文配置与加密密钥字段 */
function splitSecrets<T extends SystemConfigCategory>(category: T, full: ConfigMap[T]) {
  const pub = structuredClone(full) as unknown as Record<string, unknown>;
  const secrets: Record<string, string> = {};

  if (category === 'auth') {
    const a = pub as unknown as AuthConfig;
    secrets.feishuAppSecret = a.feishu.appSecret;
    secrets.oidcClientSecret = a.oidc.clientSecret;
    a.feishu.appSecret = '';
    a.oidc.clientSecret = '';
  } else if (category === 'storage') {
    const s = pub as unknown as StorageConfig;
    secrets.s3AccessKeyId = s.s3.accessKeyId;
    secrets.s3SecretAccessKey = s.s3.secretAccessKey;
    s.s3.accessKeyId = '';
    s.s3.secretAccessKey = '';
  } else if (category === 'notify') {
    const n = pub as unknown as NotifyConfig;
    secrets.feishuSecret = n.feishuWebhook.secret;
    secrets.dingtalkSecret = n.dingtalkWebhook.secret;
    secrets.customHmacSecret = n.customWebhook.hmacSecret;
    n.feishuWebhook.secret = '';
    n.dingtalkWebhook.secret = '';
    n.customWebhook.hmacSecret = '';
  } else if (category === 'ai') {
    const ai = pub as unknown as AiGatewayConfig;
    secrets.apiKey = ai.apiKey;
    secrets.visionApiKey = ai.visionModel?.apiKey || '';
    secrets.dashboardApiKey = ai.dashboardModel?.apiKey || '';
    ai.apiKey = '';
    if (ai.visionModel) ai.visionModel.apiKey = '';
    if (ai.dashboardModel) ai.dashboardModel.apiKey = '';
  }

  return { pub, secrets };
}

/** 合并解密密钥到完整运行时配置 */
function mergeSecrets<T extends SystemConfigCategory>(
  category: T,
  base: ConfigMap[T],
  secrets: Record<string, string>,
): ConfigMap[T] {
  const out = structuredClone(base);
  if (category === 'auth') {
    const a = out as AuthConfig;
    if (secrets.feishuAppSecret) a.feishu.appSecret = secrets.feishuAppSecret;
    if (secrets.oidcClientSecret) a.oidc.clientSecret = secrets.oidcClientSecret;
  } else if (category === 'storage') {
    const s = out as StorageConfig;
    if (secrets.s3AccessKeyId) s.s3.accessKeyId = secrets.s3AccessKeyId;
    if (secrets.s3SecretAccessKey) s.s3.secretAccessKey = secrets.s3SecretAccessKey;
  } else if (category === 'notify') {
    const n = out as NotifyConfig;
    if (secrets.feishuSecret) n.feishuWebhook.secret = secrets.feishuSecret;
    if (secrets.dingtalkSecret) n.dingtalkWebhook.secret = secrets.dingtalkSecret;
    if (secrets.customHmacSecret) n.customWebhook.hmacSecret = secrets.customHmacSecret;
  } else if (category === 'ai') {
    const ai = out as AiGatewayConfig;
    if (secrets.apiKey) ai.apiKey = secrets.apiKey;
    if (secrets.visionApiKey && ai.visionModel) ai.visionModel.apiKey = secrets.visionApiKey;
    if (secrets.dashboardApiKey && ai.dashboardModel) ai.dashboardModel.apiKey = secrets.dashboardApiKey;
  }
  return out;
}

/** 深度合并，保留未传入的新值或回退原有密钥 */
function deepMerge<T extends Record<string, unknown>>(target: T, patch: Record<string, unknown>): T {
  const res: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof res[k] === 'object' && res[k] !== null) {
      res[k] = deepMerge(res[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else if (v !== undefined) {
      res[k] = v;
    }
  }
  return res as T;
}

export class ConfigCenterService {
  private readonly cache = new Map<SystemConfigCategory, ConfigMap[SystemConfigCategory]>();

  constructor(
    private readonly db: DbClient,
    private readonly dataDir?: string,
  ) {}

  /** 读取某个配置域的完整解密配置（仅限服务端内部使用） */
  async getConfig<T extends SystemConfigCategory>(category: T): Promise<ConfigMap[T]> {
    const hit = this.cache.get(category);
    if (hit) return structuredClone(hit) as ConfigMap[T];

    const defaults = defaultConfigs()[category];
    const row = await this.db.queryOne<{
      value_json: string;
      encrypted_secrets: string;
    }>('SELECT value_json, encrypted_secrets FROM system_configs WHERE config_key = ?', [category]);

    let resolved = defaults;
    if (row) {
      const parsedVal = JSON.parse(row.value_json || '{}') as Record<string, unknown>;
      const mergedVal = deepMerge(defaults as unknown as Record<string, unknown>, parsedVal) as unknown as ConfigMap[T];
      const secretRaw = row.encrypted_secrets ? decryptText(row.encrypted_secrets, this.dataDir) : '';
      const secrets = secretRaw ? (JSON.parse(secretRaw) as Record<string, string>) : {};
      resolved = mergeSecrets(category, mergedVal, secrets);
    }

    this.cache.set(category, resolved);
    return structuredClone(resolved);
  }

  /** 保存某个配置域；若前端传回掩码或空串则保留库内原密钥不覆盖 */
  async saveConfig<T extends SystemConfigCategory>(
    category: T,
    patch: Partial<ConfigMap[T]>,
    updatedBy: string,
  ): Promise<ConfigMap[T]> {
    const current = await this.getConfig(category);
    const merged = deepMerge(
      current as unknown as Record<string, unknown>,
      patch as unknown as Record<string, unknown>,
    ) as unknown as ConfigMap[T];

    // 防止前端提交脱敏掩码 **** 覆盖真实密钥
    const restoreIfMasked = (nextVal: string, oldVal: string) =>
      !nextVal || nextVal.includes('****') ? oldVal : nextVal;

    if (category === 'auth') {
      const n = merged as AuthConfig;
      const o = current as AuthConfig;
      n.feishu.appSecret = restoreIfMasked(n.feishu.appSecret, o.feishu.appSecret);
      n.oidc.clientSecret = restoreIfMasked(n.oidc.clientSecret, o.oidc.clientSecret);
    } else if (category === 'storage') {
      const n = merged as StorageConfig;
      const o = current as StorageConfig;
      n.s3.accessKeyId = restoreIfMasked(n.s3.accessKeyId, o.s3.accessKeyId);
      n.s3.secretAccessKey = restoreIfMasked(n.s3.secretAccessKey, o.s3.secretAccessKey);
    } else if (category === 'notify') {
      const n = merged as NotifyConfig;
      const o = current as NotifyConfig;
      n.feishuWebhook.secret = restoreIfMasked(n.feishuWebhook.secret, o.feishuWebhook.secret);
      n.dingtalkWebhook.secret = restoreIfMasked(n.dingtalkWebhook.secret, o.dingtalkWebhook.secret);
      n.customWebhook.hmacSecret = restoreIfMasked(n.customWebhook.hmacSecret, o.customWebhook.hmacSecret);
    } else if (category === 'ai') {
      const n = merged as AiGatewayConfig;
      const o = current as AiGatewayConfig;
      n.apiKey = restoreIfMasked(n.apiKey, o.apiKey);
      if (n.visionModel && o.visionModel) {
        n.visionModel.apiKey = restoreIfMasked(n.visionModel.apiKey, o.visionModel.apiKey);
      }
      if (n.dashboardModel && o.dashboardModel) {
        n.dashboardModel.apiKey = restoreIfMasked(n.dashboardModel.apiKey, o.dashboardModel.apiKey);
      }
      // 安全红线强制锁定，不允许通过配置接口关闭敏感写入拦截
      if (n.guardrails) n.guardrails.blockSensitiveWrites = true;
    }

    const { pub, secrets } = splitSecrets(category, merged);
    const encrypted = Object.values(secrets).some(Boolean)
      ? encryptText(JSON.stringify(secrets), this.dataDir)
      : '';

    const now = nowTimestamp();
    await this.db.run(
      `INSERT INTO system_configs (category, config_key, value_json, encrypted_secrets, enabled, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(config_key) DO UPDATE SET
         value_json = excluded.value_json,
         encrypted_secrets = excluded.encrypted_secrets,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
      [category, category, JSON.stringify(pub), encrypted, updatedBy, now],
    );

    this.cache.delete(category);
    return this.getConfig(category);
  }

  /** 返回供管理后台展示的脱敏配置 */
  async getMaskedConfig<T extends SystemConfigCategory>(category: T): Promise<ConfigMap[T]> {
    const cfg = await this.getConfig(category);
    if (category === 'auth') {
      const a = cfg as AuthConfig;
      a.feishu.appSecret = maskSecret(a.feishu.appSecret);
      a.oidc.clientSecret = maskSecret(a.oidc.clientSecret);
    } else if (category === 'storage') {
      const s = cfg as StorageConfig;
      s.s3.accessKeyId = maskSecret(s.s3.accessKeyId);
      s.s3.secretAccessKey = maskSecret(s.s3.secretAccessKey);
    } else if (category === 'notify') {
      const n = cfg as NotifyConfig;
      n.feishuWebhook.secret = maskSecret(n.feishuWebhook.secret);
      n.dingtalkWebhook.secret = maskSecret(n.dingtalkWebhook.secret);
      n.customWebhook.hmacSecret = maskSecret(n.customWebhook.hmacSecret);
    } else if (category === 'ai') {
      const ai = cfg as AiGatewayConfig;
      ai.apiKey = maskSecret(ai.apiKey);
      if (ai.visionModel) ai.visionModel.apiKey = maskSecret(ai.visionModel.apiKey);
      if (ai.dashboardModel) ai.dashboardModel.apiKey = maskSecret(ai.dashboardModel.apiKey);
    }
    return cfg;
  }

  /** 清除内存缓存（测试或更新后调用） */
  clearCache(): void {
    this.cache.clear();
  }
}
