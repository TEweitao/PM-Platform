/**
 * @module shared/agent-utils
 * @description 外部 Agent API 与通用数据处理共享工具：
 * 占位问题清洗、富文本单元格解包、严格 ASCII 码点排序、审计动作枚举归一化与 onlyMode 双向别名归一化。
 */

const PLACEHOLDER_SYMBOL_RE = /^[\\/\-—–_~·.,，。、:;；|+=*?!！？()（）【】[\]\s]+$/;

const PLACEHOLDER_WORDS = new Set([
  '无',
  '暂无',
  '没有',
  '正常',
  '无问题',
  '无异常',
  '无障碍',
  '无卡点',
  'none',
  'n/a',
  'na',
  'nil',
  'null',
  'undefined',
  'empty',
]);

/** 判断问题/备注文本是否为无效占位值（空串、纯符号或“无/暂无/none”等占位词） */
export function isPlaceholderIssue(text: unknown): boolean {
  if (text === null || text === undefined) return true;
  const s = String(text).trim();
  if (!s) return true;
  if (PLACEHOLDER_SYMBOL_RE.test(s)) return true;
  if (PLACEHOLDER_WORDS.has(s.toLowerCase())) return true;
  return false;
}

/** 清洗问题文本：若为占位值则返回空串，否则返回 trim 后字符串 */
export function cleanIssueText(text: unknown): string {
  if (isPlaceholderIssue(text)) return '';
  return String(text).trim();
}

/** 判断对象是否为带 link 属性的 URL 单元格对象 */
function isLinkObject(val: unknown): val is { link: string; text?: string } {
  return Boolean(
    val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      typeof (val as Record<string, unknown>).link === 'string' &&
      String((val as Record<string, unknown>).link).trim().length > 0,
  );
}

/**
 * 解包外部表格（如多维表格 Search 接口）返回的富文本数组单元格：
 * - `[{ text: "A", type: "text" }, { text: "B" }]` -> `"AB"`
 * - 含 `link` 的 URL 对象（`{ text, link }` 或 `[{ text, link }]`）原样保留不被破坏为 `"[object Object]"`
 * - 普通标量/数组/对象保持语义不变
 */
export function unwrapRichTextValue(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (isLinkObject(val)) return val;
  if (Array.isArray(val)) {
    if (val.length === 0) return '';
    const hasLinkItem = val.some((item) => isLinkObject(item));
    if (hasLinkItem) {
      return val.length === 1 ? val[0] : val;
    }
    const allRichTextSegments = val.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        typeof (item as Record<string, unknown>).text === 'string',
    );
    if (allRichTextSegments) {
      return val.map((item) => String((item as Record<string, unknown>).text)).join('').trim();
    }
    return val;
  }
  if (
    typeof val === 'object' &&
    typeof (val as Record<string, unknown>).text === 'string' &&
    !('id' in (val as Record<string, unknown>)) &&
    !('code' in (val as Record<string, unknown>)) &&
    Object.keys(val as Record<string, unknown>).every((k) => k === 'text' || k === 'type')
  ) {
    return String((val as Record<string, unknown>).text).trim();
  }
  return val;
}

/** 批量归一化记录对象的顶层字段（解包富文本数组，保留 link 对象） */
export function unwrapRecordFields<T extends Record<string, unknown>>(rec: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec || {})) {
    out[k] = unwrapRichTextValue(v);
  }
  return out as T;
}

/**
 * 严格 ASCII/Unicode 码点比较函数（绝不使用 localeCompare）
 * 用于保证游标排序与游标过滤 `id > cursorId` 在混合大小写 ID 下 100% 全序一致。
 */
export function compareCodepoint(a: string, b: string): number {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export type CanonicalAuditAction = '新增' | '修改' | '删除' | '登录' | '导出';

/** 将自由文本审计动作归一化为 5 类标准枚举（兼容中英文动作名） */
export function normalizeAuditAction(action: string): CanonicalAuditAction {
  const raw = String(action || '').trim();
  if (raw === '新增' || raw === '修改' || raw === '删除' || raw === '登录' || raw === '导出') {
    return raw;
  }
  const upper = raw.toUpperCase();
  if (upper.includes('DELETE') || upper.includes('REMOVE') || upper.includes('VOID') || upper.includes('DROP')) {
    return '删除';
  }
  if (upper.includes('LOGIN') || upper.includes('AUTH') || upper.includes('SETUP') || upper.includes('SSO')) {
    return '登录';
  }
  if (upper.includes('EXPORT') || upper.includes('DOWNLOAD') || upper.includes('PRINT')) {
    return '导出';
  }
  if (
    upper.includes('CREATE') ||
    upper.includes('INSERT') ||
    upper.includes('ADD') ||
    upper.includes('COMMIT') ||
    upper.includes('ISSUE') ||
    upper.includes('SUBMIT') ||
    upper.includes('UPLOAD') ||
    upper.includes('BROADCAST') ||
    upper.includes('POST')
  ) {
    return '新增';
  }
  return '修改';
}

export type InternalOnlyMode = 'strict' | 'same_category' | 'ignore_auxiliary';

/**
 * 双向归一化 onlyMode 枚举：
 * - `strict` -> `strict`
 * - `same_category` / `within_categories` -> `same_category`
 * - `ignore_auxiliary` / `ignore_aux` -> `ignore_auxiliary`
 */
export function normalizeOnlyMode(
  raw: unknown,
  fallback: InternalOnlyMode = 'strict',
): InternalOnlyMode | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (v === 'strict') return 'strict';
  if (v === 'same_category' || v === 'within_categories') return 'same_category';
  if (v === 'ignore_auxiliary' || v === 'ignore_aux') return 'ignore_auxiliary';
  return null;
}
