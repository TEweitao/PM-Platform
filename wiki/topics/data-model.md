# 多项目关系型数据模型专题

> 相关链接：[index.md](../index.md) · [architecture.md](architecture.md)

## 1. 数据隔离设计
- 全部 18 张业务域表均携带强外键 `project_id` 并建立组合索引，支持任意数量的工程项目并发独立运行。
- 双驱动客户端（`apps/server/src/db/client.ts`）通过统一 `?` 占位符向 PostgreSQL `$n` 自动转译，保障 SQLite 与 PostgreSQL 行为完全一致。

## 2. 通用作业单元与动态扩展字段
- `projects.settings_json` 保存各项目独有的业务术语（`unitLabel`、`sectionLabel`、`boqCoreLabels`）、自定义字段定义（`unitFields`、`boqFields`）、阶段口径（`stageConfig`）、结算三比例（`settlementRates`）和里程碑刻度（`milestonePercents`）。
- 业务表 `work_units.extra_fields_json` 与 `boq_items.extra_fields_json` 存储扩展列值，结合动态导入器实现跨行业零代码适配。
