# PM-Platform 开发与知识演进日志 (Append-Only)

## [2026-12-04] ingest | 需求对齐、解耦基线确定与仓库初始化
- 归档原始需求与全部访谈确认结论至 `raw/requirements.md`。
- 建立 `wiki/SCHEMA.md`、`wiki/index.md` 及首篇架构专题 `topics/architecture.md`。
- 初始化本地 Git 仓库（`main` 分支）并关联远端 `https://github.com/TEweitao/PM-Platform.git`，同步建立 MIT License、CI 工作流及 Issue/PR 开源模板。

## [2026-12-04] milestone | M1-M5 全量开发落地与本地集成测试闭环
- 完成 `@pmp/shared` 共享类型、结算/完工纯函数与 8 类看板组件 Schema 及本地兜底生成引擎。
- 完成 `@pmp/server` 双驱动数据库客户端（`node:sqlite` + `pg`）、22 张表幂等迁移、AES-256-GCM 加密配置中心、本地/飞书/OIDC 认证、两级权限与标段隔离、本地/S3 存储适配器及全部工程业务模块。
- 完成 `@pmp/web` UI v3.0 设计系统、Setup Wizard、4 步空白新建项目向导、单元与清单自定义字段编辑器、动态 Excel 模板与智能列映射导入、可编排总览与 Agent 智能排布、全过程台账/进度/结算/A4 通知书及系统配置中心。
- 完成 `Dockerfile`、`docker-compose.yml`、反向代理示例、独立离线工具 `tools/importers/` 与工程专题文档。
- 涉及专题页：`topics/architecture.md`、`topics/data-model.md`、`topics/config-center.md`、`topics/dashboard-agent.md`、`topics/deployment.md`。

## [2026-12-04] lint | 全量构建、7项端到端集成测试、生产同源启动与解耦审计通过
- `npm run typecheck`：`@pmp/shared`、`@pmp/server`、`@pmp/web`（`vue-tsc`）全部零报错通过。
- `npm run build`：生成生产前端产物 `apps/web/dist` 与后端产物 `apps/server/dist`。
- `npm test`：Vitest 7 项端到端集成测试（556ms）全部通过（零配置空白启动与 Setup Wizard、AES-256-GCM 配置中心加密与存储探针、动态 Excel 模板与智能列映射自动增字段、两级 RBAC 与标段隔离 403 拦截、进度单向流转与月度结算双比例服务端重算防重、可编排看板与 Agent 本地兜底及 Zod 拦截、跨表健康体检）。
- 生产同源静态服务实测：`node apps/server/dist/index.js` 空库拉起后 `GET /`（HTTP 200）与 `GET /api/v1/system/public-config`（HTTP 200，`initialized: false`）均正常。
- 解耦静态审计：`apps/` 与 `packages/` 零旧项目环境 ID、Base Token、路网代理及特定行业硬编码残留。
