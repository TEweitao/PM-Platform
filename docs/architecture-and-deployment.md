# 架构与部署手册

## 1. 运行模式对比

| 模式 | 数据库 | 文件存储 | 适用场景 | 启动命令 |
|---|---|---|---|---|
| 本地开发分离联调 | Node.js 24 原生 `node:sqlite` | `./data/uploads` | 日常前端/后端热更新开发 | 终端 1 `npm run dev:server` + 终端 2 `npm run dev:web`（访问 `5173`） |
| 本地同源一体体验 | Node.js 24 原生 `node:sqlite` | `./data/uploads` | 本机免 Docker 快速预览与验证 | `npm run build && npm start`（访问 `3000`） |
| Docker Compose 生产模式 | PostgreSQL 16 | Docker 卷 `./data/uploads` 或 S3 | 团队长期生产独立部署 | `docker compose up -d --build`（访问 `3000`） |

## 2. 同源前后端一体架构
- 生产构建后由 `@pmp/server`（Fastify）通过 `@fastify/static`（开启 `wildcard: true`）在单端口同时提供 `/api/v1/*` 接口与 `apps/web/dist` 前端 SPA 资源，无需配置 CORS。
- 内置 SPA 智能回退策略：无扩展名的前端路由回退至 `index.html`，而 `/api/*`、`/assets/*` 或带文件扩展名的缺失资源直接返回 `404`，避免静态资源加载异常时静默返回 HTML。
- 生产环境启用域名与 HTTPS 时，可参考 [deploy/Caddyfile.example](../deploy/Caddyfile.example) 或 [deploy/nginx.conf.example](../deploy/nginx.conf.example) 配置反向代理。

## 3. 首次启动向导与安全持久化
1. 启动服务后访问首页 `http://127.0.0.1:3000/`。
2. 检测到空库时自动引导进入 `/setup` 初始化向导，设置平台标题与首位超级管理员。
3. 加密主密钥优先读取环境变量 `APP_MASTER_KEY`；若未配置则自动生成 32 字节密钥保存于 `DATA_DIR/.master.key`。**生产环境务必妥善备份 `.master.key` 或显式固定 `APP_MASTER_KEY`**。
4. 使用 `docker compose` 部署生产环境时，请在启动前替换默认的 `POSTGRES_PASSWORD` 环境变量。
