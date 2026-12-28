/**
 * @module web/utils/clone
 * @description 兼容 Vue 3 响应式 Proxy 的安全深拷贝（避免原生 structuredClone 抛出 DataCloneError）。
 */
export function clonePlain<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}
