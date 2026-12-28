/**
 * @module server/core/crypto
 * @description 安全密码学基础设施：AES-256-GCM 配置密钥加密、scrypt 密码哈希、HS256 JWT 签发与校验。
 * 遵循零外部依赖启动原则：未设置环境变量时自动生成并持久化本地主密钥文件。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

let cachedMasterKey: Buffer | null = null;

/**
 * 获取或自动初始化主密钥（32 字节）：优先读取 APP_MASTER_KEY / SESSION_SECRET，其次读取或创建数据卷密钥文件
 */
export function getMasterKey(dataDir?: string): Buffer {
  if (cachedMasterKey) return cachedMasterKey;
  const envSecret = process.env.APP_MASTER_KEY || process.env.SESSION_SECRET;
  if (envSecret && envSecret.trim().length >= 8) {
    cachedMasterKey = crypto.createHash('sha256').update(envSecret.trim()).digest();
    return cachedMasterKey;
  }

  const baseDir = dataDir || process.env.DATA_DIR || path.join(process.cwd(), 'data');
  const keyFile = path.join(baseDir, '.master.key');
  try {
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      if (hex.length === 64) {
        cachedMasterKey = Buffer.from(hex, 'hex');
        return cachedMasterKey;
      }
    }
    fs.mkdirSync(baseDir, { recursive: true });
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, generated.toString('hex'), { mode: 0o600 });
    cachedMasterKey = generated;
    return cachedMasterKey;
  } catch {
    // 内存测试或只读目录场景回退
    cachedMasterKey = crypto.randomBytes(32);
    return cachedMasterKey;
  }
}

/** 测试或切换数据目录时重置密钥缓存 */
export function resetMasterKeyCache(): void {
  cachedMasterKey = null;
}

/**
 * 使用 AES-256-GCM 加密敏感 JSON 或文本，返回 `v1:<iv>:<tag>:<cipher>`
 */
export function encryptText(plain: string, dataDir?: string): string {
  const clean = String(plain || '');
  if (!clean) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getMasterKey(dataDir), iv);
  const enc = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

/**
 * 解密 `v1:...` 密文；非法或篡改数据返回空串
 */
export function decryptText(payload: string, dataDir?: string): string {
  const s = String(payload || '').trim();
  if (!s || !s.startsWith('v1:')) return '';
  const parts = s.split(':');
  if (parts.length !== 4) return '';
  try {
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const data = Buffer.from(parts[3], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getMasterKey(dataDir), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

/** 对敏感凭证进行脱敏掩码 */
export function maskSecret(plain: string): string {
  const s = String(plain || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '********';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

/** 使用 Node 原生 scrypt 生成加盐密码哈希 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

/** 恒定时间比对验证密码 */
export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const derived = crypto.scryptSync(password, parts[1], 64);
    const expected = Buffer.from(parts[2], 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface JwtClaims {
  sub: string;
  username: string;
  displayName: string;
  isSuperAdmin: boolean;
  iat: number;
  exp: number;
}

/** 签发 HS256 JWT（默认 7 天有效期） */
export function signJwt(
  payload: Omit<JwtClaims, 'iat' | 'exp'>,
  ttlSeconds = 7 * 24 * 3600,
  dataDir?: string,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const sig = b64url(crypto.createHmac('sha256', getMasterKey(dataDir)).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

/** 校验并解析 HS256 JWT */
export function verifyJwt(token: string, dataDir?: string): JwtClaims | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const expect = b64url(
    crypto.createHmac('sha256', getMasterKey(dataDir)).update(`${parts[0]}.${parts[1]}`).digest(),
  );
  if (expect.length !== parts[2].length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(parts[2]))) return null;
  try {
    const raw = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as JwtClaims;
    if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) return null;
    return claims;
  } catch {
    return null;
  }
}
