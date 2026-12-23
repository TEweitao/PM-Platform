/**
 * @module server/app
 * @description Fastify 应用构造工厂（支持无网络注入测试与生产同源前端静态资源托管）。
 */

import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { createDbClient, type CreateDbOptions, type DbClient } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { ConfigCenterService } from './core/config-center.js';
import { AuthService } from './core/auth.js';
import { RbacService } from './core/rbac.js';
import { StorageService } from './core/storage.js';
import type { AppContext } from './core/context.js';
import { registerSetupRoutes } from './modules/setup.js';
import { registerSystemRoutes } from './modules/system.js';
import { registerProjectRoutes } from './modules/projects.js';
import { registerMasterRoutes } from './modules/master.js';
import { registerAttachmentRoutes } from './modules/attachments.js';
import { registerLedgerRoutes } from './modules/ledger.js';
import { registerMilestoneRoutes } from './modules/milestones.js';
import { registerProgressRoutes } from './modules/progress.js';
import { registerSettlementRoutes } from './modules/settlement.js';
import { registerDashboardRoutes } from './modules/dashboard.js';
import { registerHealthRoutes } from './modules/health.js';
import { registerDemoRoutes } from './modules/demo.js';
import { registerAiAssistantRoutes } from './modules/ai-assistant.js';
import { registerDocumentRoutes } from './modules/documents.js';
import { registerDailyScheduleRoutes } from './modules/daily-schedule.js';
import { registerSchedulerRoutes, startTaskScheduler } from './modules/scheduler.js';
import { registerAgentApiRoutes } from './modules/agent-api.js';
import { registerUserManualRoutes } from './modules/user-manual.js';
import { registerFeedbackRoutes } from './modules/feedback.js';
import { registerWeatherRoutes } from './modules/weather.js';
import { registerPlanningRoutes } from './modules/planning.js';
import { registerExternalSyncRoutes } from './modules/external-sync.js';

export interface BuildAppOptions extends CreateDbOptions {
  dataDir?: string;
  webDistDir?: string;
  disableScheduler?: boolean;
}

/**
 * 构建完整可用的 Fastify 实例与底层上下文
 */
export async function buildApp(opts: BuildAppOptions = {}): Promise<{ app: FastifyInstance; ctx: AppContext; db: DbClient }> {
  const db = await createDbClient(opts);
  await runMigrations(db);

  const dataDir = opts.dataDir || process.env.DATA_DIR || path.join(process.cwd(), 'data');
  const configCenter = new ConfigCenterService(db, dataDir);
  const auth = new AuthService(db, configCenter, dataDir);
  const rbac = new RbacService(db);
  const storage = new StorageService(configCenter);

  const ctx: AppContext = { db, configCenter, auth, rbac, storage, dataDir };

  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  await app.register(fastifyMultipart);

  // 健康检查端点
  app.get('/api/v1/healthz', async () => ({ ok: true, data: { status: 'healthy', ts: Date.now() } }));

  // 注册全部业务路由
  registerSetupRoutes(app, ctx);
  registerSystemRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerMasterRoutes(app, ctx);
  registerAttachmentRoutes(app, ctx);
  registerLedgerRoutes(app, ctx);
  registerMilestoneRoutes(app, ctx);
  registerProgressRoutes(app, ctx);
  registerSettlementRoutes(app, ctx);
  registerDashboardRoutes(app, ctx);
  registerHealthRoutes(app, ctx);
  registerDemoRoutes(app, ctx);
  registerAiAssistantRoutes(app, ctx);
  registerDocumentRoutes(app, ctx);
  registerDailyScheduleRoutes(app, ctx);
  registerSchedulerRoutes(app, ctx);
  registerAgentApiRoutes(app, ctx);
  registerUserManualRoutes(app, ctx);
  registerFeedbackRoutes(app, ctx);
  registerWeatherRoutes(app, ctx);
  registerPlanningRoutes(app, ctx);
  registerExternalSyncRoutes(app, ctx);

  // 非测试环境启动内置定时任务心跳调度器，停机时自动清理定时器
  if (!opts.disableScheduler && !process.env.VITEST) {
    const stopScheduler = startTaskScheduler(ctx);
    app.addHook('onClose', async () => {
      stopScheduler();
    });
  }

  // 生产模式或存在前端构建产物时，同源托管 Vue SPA
  const candidateWebDir =
    opts.webDistDir || path.resolve(process.cwd(), 'apps/web/dist');
  const altWebDir = path.resolve(process.cwd(), '../web/dist');
  const staticRoot = fs.existsSync(candidateWebDir) ? candidateWebDir : fs.existsSync(altWebDir) ? altWebDir : '';

  if (staticRoot) {
    await app.register(fastifyStatic, { root: staticRoot, wildcard: true });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.code(404).send({ ok: false, code: 'NOT_FOUND', msg: '接口不存在' });
      }
      const cleanPath = req.url.split('?')[0];
      // 静态资源缺失返回 404，防止浏览器把 HTML 当作 JS/CSS 加载导致白屏
      if (cleanPath.startsWith('/assets/') || /\.[a-zA-Z0-9]+$/.test(cleanPath)) {
        return reply.code(404).send({ ok: false, code: 'ASSET_NOT_FOUND', msg: '静态资源不存在' });
      }
      return reply.sendFile('index.html');
    });
  }

  // 全局异常兜底
  app.setErrorHandler((err: unknown, _req, reply) => {
    const e = err as { statusCode?: number; code?: string; message?: string };
    const status = e.statusCode || 500;
    reply.code(status).send({
      ok: false,
      code: e.code || 'INTERNAL_ERROR',
      msg: e.message || '服务器内部错误',
    });
  });

  return { app, ctx, db };
}
