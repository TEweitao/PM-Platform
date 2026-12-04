/**
 * @module server/core/storage
 * @description 统一文件与图纸存储适配器：默认使用本地持久化磁盘（零外部依赖），
 * 按配置中心切换支持任意 S3 兼容对象存储（阿里云 OSS / 腾讯云 COS / MinIO / AWS S3），采用 Node 原生 SigV4 签名零额外 SDK。
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ConfigCenterService, StorageConfig } from './config-center.js';

export interface StoredFileMeta {
  driver: 'local' | 's3';
  storageKey: string;
  size: number;
}

/** 计算 SHA-256 十六进制摘要 */
function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** HMAC-SHA256 */
function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/** 构造 AWS S3 Signature Version 4 签名请求头 */
function signS3Request(
  method: string,
  urlStr: string,
  payload: Buffer | string,
  s3: StorageConfig['s3'],
  contentType = 'application/octet-stream',
): Record<string, string> {
  const url = new URL(urlStr);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = s3.region || 'us-east-1';
  const payloadHash = sha256Hex(payload);

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${url.host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname,
    url.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac(`AWS4${s3.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    'content-type': contentType,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${s3.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function buildS3ObjectUrl(s3: StorageConfig['s3'], key: string): string {
  const cleanEndpoint = s3.endpoint.replace(/\/$/, '');
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  if (s3.forcePathStyle) {
    return `${cleanEndpoint}/${encodeURIComponent(s3.bucket)}/${encodedKey}`;
  }
  const u = new URL(cleanEndpoint);
  return `${u.protocol}//${s3.bucket}.${u.host}/${encodedKey}`;
}

export class StorageService {
  constructor(private readonly configCenter: ConfigCenterService) {}

  /** 安全规范化相对路径，防止路径穿越 */
  private resolveLocalPath(baseDir: string, storageKey: string): string {
    const safeRel = storageKey.replace(/\.\./g, '').replace(/^\/+/, '');
    const full = path.resolve(baseDir, safeRel);
    const root = path.resolve(baseDir);
    if (!full.startsWith(root)) throw new Error('非法存储路径');
    return full;
  }

  /** 保存文件（自动选择本地磁盘或 S3 兼容存储） */
  async putObject(
    projectId: string,
    bizType: string,
    fileName: string,
    buffer: Buffer,
    mimeType: string,
  ): Promise<StoredFileMeta> {
    const cfg = await this.configCenter.getConfig('storage');
    const ext = path.extname(fileName).slice(0, 16) || '';
    const uniqueKey = `${projectId}/${bizType}/${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;

    if (cfg.driver === 's3' && cfg.s3.endpoint && cfg.s3.bucket && cfg.s3.accessKeyId && cfg.s3.secretAccessKey) {
      const fullKey = `${(cfg.s3.keyPrefix || '').replace(/^\/+/, '')}${uniqueKey}`;
      const url = buildS3ObjectUrl(cfg.s3, fullKey);
      const headers = signS3Request('PUT', url, buffer, cfg.s3, mimeType);
      const res = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(buffer) });
      if (!res.ok) {
        throw new Error(`S3 上传失败: HTTP ${res.status}`);
      }
      return { driver: 's3', storageKey: fullKey, size: buffer.length };
    }

    const abs = this.resolveLocalPath(cfg.localBaseDir, uniqueKey);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, buffer);
    return { driver: 'local', storageKey: uniqueKey, size: buffer.length };
  }

  /** 读取文件内容（兼容读取历史写入的 local 或 s3 对象） */
  async getObject(driver: 'local' | 's3', storageKey: string): Promise<Buffer> {
    const cfg = await this.configCenter.getConfig('storage');
    if (driver === 's3') {
      const url = buildS3ObjectUrl(cfg.s3, storageKey);
      const headers = signS3Request('GET', url, '', cfg.s3);
      const res = await fetch(url, { method: 'GET', headers });
      if (!res.ok) throw new Error(`S3 读取失败: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }

    const abs = this.resolveLocalPath(cfg.localBaseDir, storageKey);
    return fs.readFile(abs);
  }

  /** 删除存储对象（忽略文件已不存在的情况） */
  async deleteObject(driver: 'local' | 's3', storageKey: string): Promise<void> {
    const cfg = await this.configCenter.getConfig('storage');
    if (driver === 's3') {
      const url = buildS3ObjectUrl(cfg.s3, storageKey);
      const headers = signS3Request('DELETE', url, '', cfg.s3);
      await fetch(url, { method: 'DELETE', headers }).catch(() => undefined);
      return;
    }
    const abs = this.resolveLocalPath(cfg.localBaseDir, storageKey);
    await fs.unlink(abs).catch(() => undefined);
  }

  /** 测试当前配置的存储探针（写入并删除小文件） */
  async testConnection(): Promise<{ ok: boolean; driver: string; message: string }> {
    const cfg = await this.configCenter.getConfig('storage');
    const probeKey = `_health_probe/${Date.now()}.txt`;
    const sample = Buffer.from('pm-platform storage probe');
    try {
      if (cfg.driver === 's3') {
        const fullKey = `${(cfg.s3.keyPrefix || '').replace(/^\/+/, '')}${probeKey}`;
        const url = buildS3ObjectUrl(cfg.s3, fullKey);
        const putHeaders = signS3Request('PUT', url, sample, cfg.s3, 'text/plain');
        const putRes = await fetch(url, { method: 'PUT', headers: putHeaders, body: new Uint8Array(sample) });
        if (!putRes.ok) return { ok: false, driver: 's3', message: `写入失败 HTTP ${putRes.status}` };
        const delHeaders = signS3Request('DELETE', url, '', cfg.s3);
        await fetch(url, { method: 'DELETE', headers: delHeaders }).catch(() => undefined);
        return { ok: true, driver: 's3', message: `S3 存储 (${cfg.s3.bucket}) 读写探针正常` };
      }

      const abs = this.resolveLocalPath(cfg.localBaseDir, probeKey);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, sample);
      await fs.unlink(abs);
      return { ok: true, driver: 'local', message: `本地目录 (${cfg.localBaseDir}) 可正常读写` };
    } catch (err) {
      return { ok: false, driver: cfg.driver, message: err instanceof Error ? err.message : '存储连接失败' };
    }
  }
}
