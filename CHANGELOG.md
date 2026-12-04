# 更新日志 (Changelog)

All notable changes to this project will be documented in this file.

## [1.0.0] - 2026-12-04

### Added
- 初始化全栈 TypeScript Monorepo（`@pmp/shared`、`@pmp/server`、`@pmp/web`）。
- 支持零外部依赖开箱即用：首次启动 Setup Wizard、本地密码登录与 SQLite / PostgreSQL 双驱动自动建表。
- 支持多项目空白新建向导、`project_id` 数据隔离及「项目角色 RBAC + 标段范围」两级权限拦截。
- 支持作业单元与工程量清单（BOQ）自定义字段配置、动态 `.xlsx` 示例模板导出与智能列映射导入。
- 支持本地磁盘与 S3 兼容存储适配器、全屏图纸查看器及按单元批量 ZIP 导出。
- 落地 11 类登记台账、里程碑矩阵、施工进度与影像画廊、服务端可配置比例月度结算及通用 A4 通知书打印。
- 落地可编排总览驾驶舱（8 类预设组件含甘特图）与 Agent 智能布局编排器（AI 网关 + 本地规则兜底）。
- 落地 AES-256-GCM 加密配置中心、外部扩展应用插槽、100 分制跨表健康体检及 Docker Compose 一键部署方案。
- 内置完全通用脱敏的教学示例项目（门户一键加载）及 `samples/demo-project/` 4 份配套 `.xlsx` 教学导入样板表。
