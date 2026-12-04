# 可编排总览与 Agent 智能布局专题

> 相关链接：[index.md](../index.md) · [architecture.md](architecture.md)

## 1. 声明式看板 Schema (`@pmp/shared`)
- 布局持久化于 `project_dashboards.layout_json`，通过 Zod `DashboardLayoutSchema` 校验 12 列响应式栅格（`colSpan: 3|4|6|8|12`）。
- 内置 8 类无重型依赖预设组件：`kpi_card`、`progress_bar`、`bar_chart`、`pie_donut`、`trend_line`、`gantt_timeline`、`alert_feed`、`summary_table`。

## 2. 双模式 Agent 编排流程
- 接口：`POST /api/v1/projects/:projectId/dashboards/agent-compose`
- 启用 AI 网关时：携带项目元信息与 `WIDGET_CATALOG` 请求 OpenAI 兼容接口返回结构化布局；
- 未启用或超时时：自动走 `buildLocalFallbackLayout` 本地规则引擎，确保零外部依赖下依然可用。
