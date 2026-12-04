# 可编排总览与 Agent 智能布局专题

> 相关链接：[index.md](../index.md) · [architecture.md](architecture.md)

## 1. 正交声明式看板架构（动态口径 × 多元表达）
- 布局持久化于 `project_dashboards.layout_json`，支持两种数据源：兼容经典 `metricKey` 以及正交的动态查询 `query: WidgetQuerySpec` + 样式参数 `visual: WidgetVisualOptions`，通过 Zod `DashboardLayoutSchema` 校验。
- 内置 **9 类无重型依赖预设表达**：`kpi_card`（数据块）、`gauge_ring`（环形仪表盘）、`progress_bar`（进度条组）、`bar_chart`（支持横向/纵向切换）、`pie_donut`（支持实心饼/空心环切换）、`trend_line`（支持折线/面积切换）、`gantt_timeline`（甘特时间轴）、`alert_feed`（预警清单）、`summary_table`（动态汇总与明细表）。
- 动态查询引擎（`apps/server/src/modules/dashboard-query.ts`）：支持 7 大工程实体与任意项目自定义字段 `extra:<key>` 的多条件筛选与分组聚合，且严格受 `RbacService.isSectionAllowed` 标段 Scope 隔离。

## 2. 双模式 Agent 编排流程
- 接口：`POST /api/v1/projects/:projectId/dashboards/agent-compose`（支持 `mode: 'add_widget' | 'replace_layout'`）
- 启用 AI 网关时：携带项目真实的 `unitFields`、`boqFields` 与 `QUERY_ENTITY_CATALOG` 请求 LLM 生成结构化 `query + visual`；
- 未启用或超时时：自动走 `buildLocalFallbackWidget` / `buildLocalFallbackLayout` 本地规则引擎，确保零外部依赖下依然能按自然语言新建自定义卡片与整页布局。
