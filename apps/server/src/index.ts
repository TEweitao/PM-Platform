/**
 * @module server/index
 * @description 后端服务启动入口：监听端口并在退出信号时优雅关闭数据库连接。
 */

import { buildApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const { app, db } = await buildApp();

  const shutdown = async () => {
    await app.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port, host });
  console.log(`[PM-Platform] Server listening on http://${host}:${port}`);
}

main().catch((err) => {
  console.error('[PM-Platform] Fatal startup error:', err);
  process.exit(1);
});
