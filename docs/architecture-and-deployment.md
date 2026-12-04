# 架构与部署手册

## 1. 运行模式对比

| 模式 | 数据库 | 文件存储 | 适用场景 | 启动命令 |
|---|---|---|---|---|
| 本地零配置开发模式 | Node.js 24 原生 `node:sqlite` | `./data/uploads` | 本机开发、测试、单机轻量部署 | `npm run dev` |
| Docker Compose 生产模式 | PostgreSQL 16 | Docker Volume `./data/uploads` 或 S3 | 团队长期生产运行 | `docker compose up -d --build` |

## 2. 同源前后端一体架构
- 构建产物由 `apps/server`（Fastify）统一在单端口提供 `/api/v1/*` 接口与 `apps/web/dist` 静态 SPA 资源，无 CORS 跨域烦恼。
- 生产环境如需启用域名与 HTTPS，参考 `deploy/Caddyfile.example` 或 `deploy/nginx.conf.example` 配置反向代理。

## 3. 首次启动向导
1. 启动服务后访问首页 `http://127.0.0.1:3000/`。
2. 检测到空库时自动进入 `/setup` 初始化向导，设置平台标题与首位超级管理员。
3. 主加密密钥优先读取环境变量 `APP_MASTER_KEY`；若未配置则自动生成 32 字节密钥保存于 `DATA_DIR/.master.key`（生产建议备份该文件）。
