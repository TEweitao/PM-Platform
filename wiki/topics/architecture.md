# 总体架构设计

> 相关链接：[index.md](../index.md) · [raw/requirements.md](../raw/requirements.md)

## 1. 技术选型（极简高性能）
- **Monorepo 管理**：原生 `npm workspaces`，分为 `packages/shared`（`@pmp/shared`）、`apps/server`（`@pmp/server`）、`apps/web`（`@pmp/web`）。
- **后端引擎**：Node.js 24 + Fastify + TypeScript；数据库层封装统一双驱动客户端（开发默认原生 `node:sqlite`，生产 `pg` PostgreSQL 16），无复杂 ORM 黑盒，零编译期原生插件风险。
- **前端引擎**：Vue 3 + Vite + Pinia + Vue Router + TypeScript；完整继承 UI v3.0 设计令牌（星夜墨蓝侧边栏 + 品牌蓝主色 + 高可读数值等宽规范）。
- **安全与外部集成**：使用 Node 原生 `crypto` 实现 scrypt 密码哈希、HS256 JWT、AES-256-GCM 配置中心加密与 S3 SigV4 签名，使用原生 `fetch` 对接外部 OAuth/Webhook/AI 网关。

## 2. 两级权限与数据隔离模型
1. **系统级**：`users.is_super_admin` 拥有初始化系统配置、全局用户管理与跨项目治理权。
2. **项目级 (`project_members`)**：用户在每个项目独立分配角色（`owner_admin` / `owner_staff` / `supervisor` / `contractor_pm` / `contractor_doc`），并通过 `project_role_permissions` 控制模块级菜单与读写边界。
3. **标段级 (`section_scopes`)**：除包含 `"ALL"` 的全局授权成员外，所有作业单元、清单基线、台账、进度、结算、总览指标及附件下载均在服务端按授权标段过滤，越权统一返回 `403 FORBIDDEN_SCOPE`。
