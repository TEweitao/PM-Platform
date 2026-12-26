# PM-Platform 工程知识库总索引

> 启动任何研发、排查或重构任务前，优先阅读本索引定位相关专题。

## 治理与日志
- [SCHEMA.md](SCHEMA.md) — LLM-Wiki 目录结构、写入规范与巡检流程
- [log.md](log.md) — 平台全阶段开发、架构决策与验证追加式日志

## 原始材料 (`raw/`)
- [raw/requirements.md](raw/requirements.md) — 原始解耦诉求、架构访谈结论与产品边界基线

## 工程专题 (`topics/`)
- [topics/architecture.md](topics/architecture.md) — 总体解耦架构、Monorepo 分层、安全与三层精细权限（含标段隔离）设计
- [topics/data-model.md](topics/data-model.md) — 多项目关系型数据库 Schema（41 张表，SQLite/PostgreSQL 双驱动）与动态字段设计
- [topics/config-center.md](topics/config-center.md) — 外部资源加密配置中心与可插拔适配器契约
- [topics/dashboard-agent.md](topics/dashboard-agent.md) — 正交动态总览看板（10 类预设组件含序时进度警戒线）、Agent 智能编排与 AI 助手 2.0（12 只读 + 11 草稿工具）
- [topics/document-center.md](topics/document-center.md) — 文档签章中心 2.0（Word/Excel/HTML 智能解析、可视化盖章工坊、骑缝章 PDF、PIN 口令与防伪核验）
- [topics/roadmap.md](topics/roadmap.md) — 版本号规范（方案 A）、`v0.2.0`→`v0.5.0` 演进路线图（已全量交付）与零硬编码通用性硬约束
- [topics/deployment.md](topics/deployment.md) — 本地开发、Docker Compose 生产部署与离线导入工具
