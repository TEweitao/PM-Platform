# 可编排总览与 Agent 智能布局专题

> 相关链接：[index.md](../index.md) · [architecture.md](architecture.md)

## 1. 正交声明式看板架构（动态口径 × 多元表达）
- 布局持久化于 `project_dashboards.layout_json`，支持两种数据源：兼容经典 `metricKey` 以及正交的动态查询 `query: WidgetQuerySpec` + 样式参数 `visual: WidgetVisualOptions`，通过 Zod `DashboardLayoutSchema` 校验。
- 内置 **9 类无重型依赖预设表达**：`kpi_card`（数据块）、`gauge_ring`（环形仪表盘）、`progress_bar`（进度条组）、`bar_chart`（支持横向/纵向切换）、`pie_donut`（支持实心饼/空心环切换）、`trend_line`（支持折线/面积切换）、`gantt_timeline`（甘特时间轴）、`alert_feed`（预警清单）、`summary_table`（动态汇总与明细表）。
- 动态查询引擎（`apps/server/src/modules/dashboard-query.ts`）：支持 7 大工程实体与任意项目自定义字段 `extra:<key>` 的多条件筛选与分组聚合，且严格受 `RbacService.isSectionAllowed` 标段 Scope 隔离。

## 2. 双模式 Agent 编排流程
- 接口：`POST /api/v1/projects/:projectId/dashboards/agent-compose`（支持 `mode: 'add_widget' | 'replace_layout'`）
- 启用 AI 网关时：优先路由 `dashboardModel` 覆盖模型或主模型，携带项目真实自定义字段生成结构化 `query + visual`；
- 未启用或超时时：自动走 `buildLocalFallbackWidget` / `buildLocalFallbackLayout` 本地规则引擎。

## 3. 全平台 Agent 会话助手（查数 + 两段式登记）
- 后端模块：`apps/server/src/modules/ai-tools.ts` + `ai-assistant.ts`；前端抽屉：`AiChatDrawer.vue`。
- 严格按照「项目 `settings.agent` ∩ 用户 RBAC ∩ 标段 `sectionScopes`」动态收缩 6 大只读 Tool 与 5 大草稿 Tool；所有登记通过 `/ai/commit` 绕过大模型实现 10 分钟幂等防重与二次校验落库。
- 支持多会话持久化（`ai_sessions` + `localStorage` 草稿快照）、图片端侧压缩与附件识别三态视觉反馈框（`recognized` / `missing` / 人工修改消色）。
