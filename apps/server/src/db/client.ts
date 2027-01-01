/**
 * @module server/db/client
 * @description 双引擎数据库客户端（开发/轻量默认使用 Node 24 原生 node:sqlite，生产使用 PostgreSQL）。
 * 通过统一接口与 ? -> $n 占位符自动转译，保证两套引擎业务 SQL 100% 行为一致。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Pool, PoolClient } from 'pg';

const require = createRequire(import.meta.url);

export type DbDialect = 'sqlite' | 'postgres';

export interface DbExecutor {
  readonly dialect: DbDialect;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
}

export interface DbClient extends DbExecutor {
  transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** 将内部通用的 ? 占位符安全转换为 PostgreSQL 的 $1, $2 ...（跳过单引号字符串内部） */
function toPgSql(sql: string): string {
  let out = '';
  let idx = 1;
  let inSingle = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'" && sql[i - 1] !== '\\') {
      inSingle = !inSingle;
      out += ch;
    } else if (ch === '?' && !inSingle) {
      out += `$${idx++}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** 将 JS 值规范化为 SQLite 可绑定的基础类型 */
function bindSqliteParams(params: unknown[] = []): Array<string | number | null | Uint8Array> {
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number' || typeof v === 'string' || v instanceof Uint8Array) return v;
    return JSON.stringify(v);
  });
}

/** 生成北京时间字符串（YYYY-MM-DD HH:mm:ss） */
export function nowTimestamp(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

/** 生成北京时间 ISO-8601 字符串（带 +08:00 偏移，如 2027-01-01T12:00:00+08:00） */
export function nowIsoTimestamp(ms = Date.now()): string {
  return `${new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 19)}+08:00`;
}

/** 生成今天北京时间日期（YYYY-MM-DD） */
export function todayDate(): string {
  return nowTimestamp().slice(0, 10);
}

/**
 * 宽松解析时间戳为毫秒数（支持毫秒/秒数字、ISO-8601、`YYYY-MM-DD HH:mm:ss`、`YYYY-MM-DD`）。
 * 非法输入返回 `NaN`；空串/null/undefined 返回 `NaN`。
 */
export function parseTimestampMs(raw: unknown): number {
  if (raw === null || raw === undefined) return Number.NaN;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return Number.NaN;
    return raw > 0 && raw < 1e11 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  const s = String(raw).trim();
  if (!s) return Number.NaN;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0) return Number.NaN;
    return n > 0 && n < 1e11 ? Math.floor(n * 1000) : Math.floor(n);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00+08:00`);
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
    const ms = Date.parse(`${s.replace(' ', 'T')}+08:00`);
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

export interface CreateDbOptions {
  dialect?: DbDialect;
  sqlitePath?: string;
  databaseUrl?: string;
}

/**
 * 创建数据库客户端实例
 */
export async function createDbClient(opts: CreateDbOptions = {}): Promise<DbClient> {
  const dialect: DbDialect =
    opts.dialect || (process.env.DB_DIALECT === 'postgres' || process.env.DATABASE_URL ? 'postgres' : 'sqlite');

  if (dialect === 'postgres') {
    const { Pool: PgPool } = require('pg') as typeof import('pg');
    const pool: Pool = new PgPool({
      connectionString: opts.databaseUrl || process.env.DATABASE_URL,
      max: 15,
    });

    const wrapPg = (runner: Pool | PoolClient): DbExecutor => ({
      dialect: 'postgres',
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        const res = await runner.query(toPgSql(sql), params);
        return res.rows as T[];
      },
      async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        const res = await runner.query(toPgSql(sql), params);
        return (res.rows[0] as T | undefined) ?? null;
      },
      async run(sql: string, params: unknown[] = []) {
        const res = await runner.query(toPgSql(sql), params);
        return { changes: res.rowCount ?? 0 };
      },
      async exec(sql: string) {
        await runner.query(sql);
      },
    });

    const root = wrapPg(pool);
    return {
      ...root,
      async transaction<T>(fn: (tx: DbExecutor) => Promise<T>) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const res = await fn(wrapPg(client));
          await client.query('COMMIT');
          return res;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
      async close() {
        await pool.end();
      },
    };
  }

  // SQLite 模式（Node.js 24 内置 node:sqlite，零 C++ 编译依赖）
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        all(...args: unknown[]): unknown[];
        get(...args: unknown[]): unknown;
        run(...args: unknown[]): { changes?: number | bigint };
      };
      close(): void;
    };
  };

  const sqlitePath = opts.sqlitePath || process.env.SQLITE_PATH || path.join(process.cwd(), 'data', 'pmp.db');
  if (sqlitePath !== ':memory:') {
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  }
  const rawDb = new DatabaseSync(sqlitePath);
  rawDb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

  const execSqlite: DbExecutor = {
    dialect: 'sqlite',
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const stmt = rawDb.prepare(sql);
      return stmt.all(...bindSqliteParams(params)) as T[];
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const stmt = rawDb.prepare(sql);
      return (stmt.get(...bindSqliteParams(params)) as T | undefined) ?? null;
    },
    async run(sql: string, params: unknown[] = []) {
      const stmt = rawDb.prepare(sql);
      const res = stmt.run(...bindSqliteParams(params));
      return { changes: Number(res?.changes ?? 0) };
    },
    async exec(sql: string) {
      rawDb.exec(sql);
    },
  };

  return {
    ...execSqlite,
    async transaction<T>(fn: (tx: DbExecutor) => Promise<T>) {
      rawDb.exec('BEGIN IMMEDIATE');
      try {
        const res = await fn(execSqlite);
        rawDb.exec('COMMIT');
        return res;
      } catch (err) {
        rawDb.exec('ROLLBACK');
        throw err;
      }
    },
    async close() {
      rawDb.close();
    },
  };
}
