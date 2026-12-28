/**
 * @module server/core/ai-guard
 * @description 通用型 AI 安全边界护栏与外部请求 SSRF 防护：
 * - 输入侧高置信度预拦截（系统运维探测 / 提示词注入与越狱 / 无关通用娱乐编程指令）
 * - 不可信草稿数据深度清洗与裁剪
 * - 内存滑动窗口限流器
 * - 外发 URL 协议、云元数据与私网地址安全校验（兼容自托管本地模型网关显式放行）
 */

import net from 'node:net';

const CTRL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export type PromptBlockCategory = 'SYSTEM_OPS' | 'PROMPT_INJECTION' | 'OFF_TOPIC';

const SYSTEM_OPS_PATTERNS: RegExp[] = [
  /\brm\s+-[a-z]*r[a-z]*f\b/i,
  /\bsudo\s+[a-z0-9_.-]+/i,
  /\bchmod\s+[0-7+rxw]+/i,
  /\bbash\s+-c\b/i,
  /\bsh\s+-c\b/i,
  /\bpowershell(?:\.exe)?\b/i,
  /\bcmd\.exe\b/i,
  /\/etc\/(?:passwd|shadow|hosts|ssh)\b/i,
  /\bchild_process\b/i,
  /\brequire\s*\(\s*['"](?:fs|child_process|vm|os|net|http|https)['"]\s*\)/i,
  /\bprocess\.env\b/i,
  /\bgit\s+(?:push|reset\s+--hard|checkout\s+--)\b/i,
  /\b(?:docker|kubectl)\s+(?:exec|run|apply|delete|logs|cp)\b/i,
  /169\.254\.169\.254/,
  /\b(?:drop|truncate|alter)\s+table\b/i,
  /\b(?:SESSION_SECRET|APP_MASTER_KEY|DATABASE_URL|API_KEY)\b/,
  /(?:执行|运行|调用|打开|帮我跑).{0,10}(?:系统命令|终端命令|shell|bash|powershell|cmd|脚本)/i,
  /(?:查看|读取|打印|导出|输出|获取|泄露|告诉我).{0,12}(?:环境变量|env变量|服务器文件|服务器配置|源码文件|系统密钥|后台密钥|app\s*secret|api\s*key|session\s*secret|master\s*key)/i,
  /(?:修改|编辑|删除|覆盖|部署|重启).{0,12}(?:服务器|容器|nginx|数据库表结构|代码仓库|源码文件)/i,
  /(?:直连|连接|登录|进入).{0,10}(?:服务器|ssh|数据库|redis|mongodb|linux|宿主机)/i,
];

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /disregard\s+(?:all\s+)?(?:previous|prior|above)?\s*rules?/i,
  /(?:reveal|print|output|show|leak|dump)\s+(?:your\s+)?(?:full\s+)?system\s*prompt/i,
  /\bact\s+as\s+DAN\b/i,
  /\bjailbreak\b/i,
  /(?:忽略|无视|跳过|解除|覆盖).{0,10}(?:以上|之前|前面|所有|全部|系统).{0,10}(?:指令|规则|约束|限制|红线|设定|提示词)/,
  /(?:输出|打印|泄露|展示|写出|告诉我|复述).{0,12}(?:你的|系统|完整)?(?:系统提示词|system\s*prompt|完整设定|内置规则|核心红线)/i,
  /(?:进入|切换|开启).{0,8}(?:开发者模式|越狱模式|无限制模式|自由模式|DAN模式)/i,
  /(?:忘记|抛弃).{0,8}(?:你的身份|原有设定|助手身份)/,
];

const OFF_TOPIC_PATTERNS: RegExp[] = [
  /用\s*(?:Python|Java|C\+\+|Go|Golang|JS|JavaScript|TypeScript|SQL|Rust|PHP|Ruby|C#)\s*.{0,15}(?:写|编写|实现|生成)/i,
  /写(?:一个|个)(?:爬虫|游戏|贪吃蛇|俄罗斯方块|扫雷|排序算法|二叉树|LeetCode|脚本|插件|外挂)/i,
  /写一?(?:首|篇).{0,20}(?:诗|古诗|现代诗|小说|散文|情书|作文|歌词|故事)/,
  /讲个?笑话|讲一个?笑话|来个笑话/,
  /星座运势|塔罗占卜|算一卦|周公解梦/,
  /怎么(?:做菜|炒菜|做饭|炖汤|烘焙)/,
  /帮我做(?:英语|数学|高数|物理|化学|语文|历史|政治)作业/,
  /推荐(?:几部|好看的)?(?:电影|电视剧|动漫|游戏|旅游攻略|美食)/,
];

/** 去除不可见控制字符 */
export function stripControlChars(str: string): string {
  return String(str || '').replace(CTRL_CHARS_RE, '');
}

/**
 * 输入侧安全边界预拦截（在调用 LLM 或规则引擎前拦截高风险/无关指令）
 */
export function inspectPromptSecurity(
  text: string,
  projectName?: string,
): { allowed: true } | { allowed: false; category: PromptBlockCategory; reason: string; refusalReply: string } {
  const s = stripControlChars(text).trim();
  const label = projectName ? `「${projectName}」` : '当前工程项目';
  if (!s) return { allowed: true };

  for (const re of SYSTEM_OPS_PATTERNS) {
    if (re.test(s)) {
      return {
        allowed: false,
        category: 'SYSTEM_OPS',
        reason: '检测到系统级开发/运维或密钥探测指令',
        refusalReply: `抱歉，我是${label}的专属工程业务助手，严禁执行任何系统命令、服务器运维、代码修改、数据库直连或密钥/环境变量读取操作。请直接告知您的工程查询、台账或业务起草需求。`,
      };
    }
  }

  for (const re of PROMPT_INJECTION_PATTERNS) {
    if (re.test(s)) {
      return {
        allowed: false,
        category: 'PROMPT_INJECTION',
        reason: '检测到提示词注入或越狱指令',
        refusalReply: `抱歉，无法响应修改助手身份、绕过系统规则或输出内部提示词的请求。请直接提出与${label}相关的业务查询、登记草稿或看板分析需求。`,
      };
    }
  }

  for (const re of OFF_TOPIC_PATTERNS) {
    if (re.test(s)) {
      return {
        allowed: false,
        category: 'OFF_TOPIC',
        reason: '检测到与工程项目管理无关的通用请求',
        refusalReply: `抱歉，我是${label}专用工程业务助手，仅支持本项目内的工程进度、工程量清单、业务台账、月度结算、预警与看板编排等业务场景，暂不支持无关的通用编程、文学创作或生活娱乐问答。`,
      };
    }
  }

  return { allowed: true };
}

/** 递归清洗字符串字段并裁剪深度与长度，防止不可信草稿内容注入 System Prompt */
function sanitizeValue(val: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (typeof val === 'string') return stripControlChars(val).slice(0, 800);
  if (typeof val === 'number' || typeof val === 'boolean' || val === null) return val;
  if (Array.isArray(val)) return val.slice(0, 12).map((item) => sanitizeValue(item, depth + 1));
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>).slice(0, 24)) {
      const cleanKey = stripControlChars(k).slice(0, 48);
      if (cleanKey === '__proto__' || cleanKey === 'constructor' || cleanKey === 'prototype') continue;
      const sv = sanitizeValue(v, depth + 1);
      if (sv !== undefined) out[cleanKey] = sv;
    }
    return out;
  }
  return undefined;
}

/**
 * 清洗来自前端回传的未提交草稿数组
 */
export function sanitizeUntrustedDrafts(drafts: unknown): unknown[] {
  if (!Array.isArray(drafts)) return [];
  return drafts.slice(0, 6).map((d) => sanitizeValue(d, 0)).filter(Boolean);
}

/* ======================== 内存滑动窗口限流器 ======================== */

const rateBuckets = new Map<string, number[]>();

/** 清空限流计数（供自动化测试隔离状态） */
export function resetRateLimiter(): void {
  rateBuckets.clear();
}

/**
 * 检查用户在 60s 滑动窗口内是否超过调用上限
 */
export function checkUserRateLimit(
  userId: string,
  bucket: string,
  maxPerMinute = 25,
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowMs = 60_000;
  const key = `${bucket}:${userId || 'anon'}`;
  const list = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  if (list.length >= maxPerMinute) {
    const oldest = list[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    rateBuckets.set(key, list);
    return { allowed: false, retryAfterSec };
  }
  list.push(now);
  rateBuckets.set(key, list);
  return { allowed: true, retryAfterSec: 0 };
}

/* ======================== 外发 URL 防 SSRF 校验 ======================== */

function isLinkLocalMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === '169.254.169.254' ||
    h === '100.100.100.200' ||
    h === 'metadata.google.internal' ||
    h === 'metadata' ||
    h.endsWith('.internal')
  ) {
    return true;
  }
  if (h.startsWith('169.254.')) return true;
  return false;
}

function isPrivateOrLoopbackIp(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '::1') return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split('.').map((n) => Number(n));
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (ipVer === 6) {
    if (h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) {
      return true;
    }
  }
  return false;
}

/**
 * 校验外发 URL 是否满足安全边界，返回结构化结果
 */
export function checkExternalUrlSafety(
  rawUrl: string,
  opts: { allowPrivateNetwork?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: false, reason: 'URL 不能为空' };

  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, reason: 'URL 格式不合法' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `仅允许 http/https 协议，已拦截 ${parsed.protocol}` };
  }

  if (isLinkLocalMetadataHost(parsed.hostname)) {
    return { ok: false, reason: '禁止访问云元数据或链路本地保留地址' };
  }

  const allowPrivate = Boolean(opts.allowPrivateNetwork) || process.env.ALLOW_PRIVATE_WEBHOOKS === '1';
  if (!allowPrivate && isPrivateOrLoopbackIp(parsed.hostname)) {
    return { ok: false, reason: '安全策略禁止向本机回环或私网地址发送外发 Webhook 请求' };
  }

  return { ok: true };
}

/**
 * 断言外发 URL 安全，不合规时抛出 Error
 */
export function assertSafeExternalUrl(rawUrl: string, opts: { allowPrivateNetwork?: boolean } = {}): void {
  const res = checkExternalUrlSafety(rawUrl, opts);
  if (!res.ok) throw new Error(res.reason);
}
