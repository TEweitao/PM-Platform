# PM-Platform 工程知识库总索引

> 启动任何研发、排查或重构任务前，优先阅读本索引定位相关专题。

## 治理与日志
- [SCHEMA.md](SCHEMA.md) — LLM-Wiki 目录结构、写入规范与巡检流程
- [log.md](log.md) — 平台全阶段开发、架构决策与验证追加式日志

## 原始材料 (`raw/`)
- [raw/requirements.md](raw/requirements.md) — 原始解耦诉求、架构访谈结论与产品边界基线

## 工程专题 (`topics/`)
- [topics/architecture.md](topics/architecture.md) — 总体解耦架构、Monorepo 分层、安全与两级 RBAC 设计
- [topics/data-model.md](topics/data-model.md) — 多项目关系型数据库 Schema（SQLite/PostgreSQL 双驱动）与动态字段设计
- [topics/config-center.md](topics/config-center.md) — 外部资源加密配置中心与可插拔适配器契约
- [topics/dashboard-agent.md](topics/dashboard-agent.md) — 正交动态总览看板（9 类预设组件 × 动态口径）、Agent 智能编排与全平台 AI 查数/登记助手
- [topics/document-center.md](topics/document-center.md) — 自定义文档模板（Word/Excel/HTML）导入、规格字段映射、电子章管理与用章审计
- [topics/roadmap.md](topics/roadmap.md) — 版本号规范（方案 A）、`v0.2.0`→`v0.5.0` 演进路线图与零硬编码通用性硬约束
- [topics/deployment.md](topics/deployment.md) — 本地开发、Docker Compose 生产部署与离线导入工具
