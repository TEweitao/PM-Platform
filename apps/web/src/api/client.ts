/**
 * @module web/api/client
 * @description 前端统一 HTTP 请求客户端（自动注入 JWT 令牌、处理 401 登录态过期及统一错误解析）。
 */

const TOKEN_STORAGE_KEY = 'pmp_jwt_token';

export function getStoredToken(): string {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

export function setStoredToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
  else localStorage.removeItem(TOKEN_STORAGE_KEY);
}

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  code?: string;
  msg?: string;
}

/** 通用 JSON 请求 */
export async function apiRequest<T = unknown>(
  url: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const token = getStoredToken();
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const res = await fetch(url, { method: options.method || 'GET', headers, body });
  if (res.status === 401) {
    setStoredToken('');
    if (!window.location.pathname.startsWith('/login') && !window.location.pathname.startsWith('/setup')) {
      window.location.href = '/login';
    }
    throw new Error('登录已失效，请重新登录');
  }

  const json = (await res.json()) as ApiResponse<T>;
  if (!res.ok || !json.ok) {
    throw new Error(json.msg || `请求失败 (HTTP ${res.status})`);
  }
  return json.data as T;
}

/** 文件 multipart 上传 */
export async function apiUpload<T = unknown>(url: string, file: File): Promise<T> {
  const fd = new FormData();
  fd.append('file', file);
  return apiUploadForm<T>(url, fd);
}

/** 自定义 FormData 上传（支持附带元字段与文件） */
export async function apiUploadForm<T = unknown>(url: string, fd: FormData): Promise<T> {
  const token = getStoredToken();
  const res = await fetch(url, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: fd,
  });
  const json = (await res.json()) as ApiResponse<T>;
  if (!res.ok || !json.ok) {
    throw new Error(json.msg || `上传失败 (HTTP ${res.status})`);
  }
  return json.data as T;
}

/** 生成带鉴权参数的下载/预览 URL */
export function authorizedUrl(path: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}token=${encodeURIComponent(getStoredToken())}`;
}
