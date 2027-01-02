# 更新日志 (Changelog)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [v0.8.19] - 2027-01-02

基于 `v0.8.13` 第三轮开放 Agent API 全覆盖专项测试报告 UI 改进 #3 与全量文档同步。

### Improved
- **「开放 API 与监控」与成员列表展示可读标段名称及已过期徽标**（`apps/web/src/views/ProjectAdminView.vue`）：
  - 新增 `formatSectionScopes` 将 `'ALL'` 与标段 UUID 映射为「全部标段」或 `编码 名称`；
  - 新增 `isKeyExpired`，对 `enabled && expiresAt < today` 的密钥渲染橙色「已过期」徽标并附带到期提示。

### Verified
- `npm run typecheck`、`npm run build`、`npm test`：**56/56 PASS**（`platform.test.ts` 42/42 含 Test 16 零硬编码静态扫描、`agent-api.test.ts` 14/14 含新增 Test 10–14）。
- 隔离端口 `http://127.0.0.1:3024` 生产构建 HTTP 黑盒实测通过（临时 `DATA_DIR`/`SQLITE_PATH`，测后已清理）：`GET /api/version` 返回 `0.8.19`；`uncompletedOnly=true` 返回 `4`（导出同步为 `4`）；阶段回退默认返回 `400 INVALID_TRANSITION`、`allowRollback: true` 返回 `200`（`isRollback: true`）；单标段 Key 省略标段写台账返回 `403 FORBIDDEN_SCOPE`、传 `sectionCode: "S01"` 返回 `200`；重复 `Idempotency-Key` 返回同一 `id` 且携带 `X-Idempotent-Replayed: true`。

## [v0.8.18] - 2027-01-02

基于 `v0.8.13` 第三轮开放 Agent API 全覆盖专项测试报告监控改进 #2。

### Fixed
- **`GET /api/v1/projects/:projectId/api-stats` 改用 SQL 全量聚合突破 `LIMIT 200` 截断**（`apps/server/src/modules/agent-api.ts`）：
  - 今日调用、近 7 日趋势、成功率、平均耗时、模块占比与客户端版本分布均通过 SQLite/PG 双驱动兼容 SQL 聚合计算，仅 `logs` 明细保留 `LIMIT 200`；
  - `activeKeys` 同步排除已过期密钥（`expires_at < today`）。

## [v0.8.17] - 2027-01-02

基于 `v0.8.13` 第三轮开放 Agent API 全覆盖专项测试报告工程化改进 #1。

### Added
- **高频写接口支持可选 `Idempotency-Key` 24h 幂等去重**（`apps/server/src/modules/agent-api.ts`、`apps/server/src/app.ts`）：
  - 覆盖 `POST /plan/items`、`/plan/items/batch`、`/ledgers/:resourceType`、`/ledgers/:resourceType/batch`、`/progress/qty/report`、`/changes/commit`、`/insights/brief/submit`；
  - 相同 Key 且相同请求体回放原 `2xx` 响应并附加 `X-Idempotent-Replayed: true`；不同请求体返回 `409 IDEMPOTENCY_CONFLICT`。

## [v0.8.16] - 2027-01-02

基于 `v0.8.13` 第三轮开放 Agent API 全覆盖专项测试报告安全缺陷 #3（中危）修复。

### Fixed
- **禁止单标段 API Key 越权写入/修改全项目公共台账并统一支持 `sectionCode`**（`apps/server/src/modules/agent-api.ts`）：
  - `POST /ledgers/:resourceType` 与 `/batch` 统一调用 `resolveSectionScope` 同时兼容 `sectionCode` 与 `sectionId`；非全标段密钥未指定标段时直接返回 `403 FORBIDDEN_SCOPE`，批量写入改为先全量校验再事务落库；
  - `PATCH`/`PUT /ledgers/:resourceType/:id` 禁止非全标段密钥修改 `section_id IS NULL` 的全项目公共台账。

## [v0.8.15] - 2027-01-02

基于 `v0.8.13` 第三轮开放 Agent API 全覆盖专项测试报告缺陷 Bug #2（中危）修复。

### Fixed
- **开放 API 进度更新增加阶段防回退护栏**（`apps/server/src/modules/agent-api.ts`、`apps/server/src/modules/agent-docs.ts`）：
  - `applySingleUnitUpdate` 按项目 `stageConfig.stages` 与 `completedStages` 拦截默认阶段倒退并返回 `400 INVALID_TRANSITION`；
  - 仅显式传入 `allowRollback: true`（兼容 `force: true`）时放行，并在 `unit_progress_logs` 记 `is_reset = 1` 及强审计摘要。

## [v0.8.14] - 2027-01-02

基于 `v0.8.13` 第三轮开放 Agent API 全覆盖专项测试报告缺陷 Bug #1（中危）修复。

### Fixed
- **开放 API `analytics/units` 与 `analytics/export` 同步支持 `uncompletedOnly`**（`apps/server/src/modules/agent-api.ts`、`apps/server/src/modules/agent-docs.ts`）：
  - 在 `EXPORT_UNITS_FLAT_KEYS`、`handleAnalyticsUnits`、`POST /analytics/export`（`target="units"`）及 legacy `POST /export/units.csv` 透传 `uncompletedOnly` 参数，并同步更新注册表 `keyParams`。

## [v0.8.13] - 2027-01-02

基于 `v0.8.11` 回归复测报告残留问题 #2（低危）修复与全量文档同步。

### Fixed
- **项目级规划落库不再误挂监理标段且规划页自动展示现有批次**（`apps/server/src/modules/planning.ts`、`apps/web/src/views/PlanningView.vue`）：
  - `applyPlanningDraftInternal` 未传 `sectionId` 时，优先选用草案关联作业单元所属唯一授权标段，其次优先选用首个 `section_type='施工'` 的授权标段，不再按编码顺序误挂到监理标段（如 `J01`）；
  - `PlanningView.vue` 在首次进入且当前默认标段无批次、但本项目已有任何批次时自动切换至「全部授权标段（含项目总控）」，空态提示横幅同步放宽为 `batches.length > 0`。

### Verified
- `npm run typecheck`、`npm run build`、`npm test`：**51/51 PASS**（`platform.test.ts` 42/42 含 Test 16 零硬编码扫描与新增 Test 41–42、`agent-api.test.ts` 9/9）。
- 隔离端口 `http://127.0.0.1:3023` 生产构建 HTTP 实测通过（临时 `DATA_DIR`/`SQLITE_PATH`，测后已清理）：`GET /api/version` 返回 `0.8.13`；创建含 `J01(监理)` + `S01(施工)` 的项目后未传 `sectionId` 执行 `apply-draft` 精准落库到 `S01`（`landedOnS01: true, landedOnJ01: false`）。

## [v0.8.12] - 2027-01-02

基于 `v0.8.11` 回归复测报告残留问题 #1（中危）修复。

### Fixed
- **AI 规划师 `max_tokens` 扩容与截断自动精简重试**（`apps/server/src/modules/planning.ts`）：
  - 提示词新增精简输出硬约束（限制 `rationale`、`risks`、`remark` 与任务总数，要求紧凑 JSON 一次性闭合）；
  - 首次请求 `max_tokens` 由 `2400` 提升至 `4096`（超时上限升至 `60s`）；
  - 检测到 `finish_reason="length"` 或 JSON 截断错误时自动以 `max_tokens=6144` 精简重试 1 次，并在回退时以 `truncated_length` 写入 `fallbackReason` / `ai_call_logs`。

## [v0.8.11] - 2027-01-02

基于 `v0.8.5` 第二轮真实 DeepSeek Agent 深度专项测试报告工具指引优化 #4 与全量文档同步。

### Changed
- **优化 `query_boq` 与 `list_doc_templates` 工具描述与返回指引**（`apps/server/src/modules/ai-tools.ts`）：
  - `query_boq` 引导模型优先批量查询或使用 `analyze_units_by_boq`，避免单轮对多单元逐一循环调用；
  - `list_doc_templates` 明确说明仅检索已发布（`is_active=1`）状态模板并在结果中附带 `note` 引导。

### Verified
- `npm run typecheck`、`npm run build`、`npm test`：**49/49 PASS**（`platform.test.ts` 40/40 含 Test 16 零硬编码扫描与新增 Test 37–40、`agent-api.test.ts` 9/9）。
- 隔离端口 `http://127.0.0.1:3022` 生产构建 HTTP 黑盒实测通过（临时 `DATA_DIR`/`SQLITE_PATH`，测后已清理）：`GET /api/version` 返回 `0.8.11`；调用 `POST /planning/agent-plan` 后 `GET /api/v1/system/ai-stats` 准确出现 `scene="planning"` 日志（`tools: ["skill_cpm_building"]`）；离线 AI 助手发送「导出未完工区段CSV」返回 `rowCount=4`（精准过滤掉 `DEMO-2026-01` 全部 8 个已完工区段）。

## [v0.8.10] - 2027-01-02

基于 `v0.8.5` 第二轮真实 DeepSeek Agent 深度专项测试报告交互优化 #3。

### Fixed
- **工程规划页自动衔接项目级总控规划批次**（`apps/web/src/views/PlanningView.vue`）：
  - 首次进入默认选中首个施工标段时，若该标段无独立排期但本项目已存在项目级总控批次（`sectionId` 为空），自动切换至「全部授权标段（含项目总控）」并加载激活计划；
  - 手动切换至无独立排期的标段时，空态卡片明确提示已有项目级总控规划数量并提供一键切换按钮。

## [v0.8.9] - 2027-01-02

基于 `v0.8.5` 第二轮真实 DeepSeek Agent 深度专项测试报告工具编排优化 #2。

### Added
- **`draft_dashboard_widget` 支持显式 `widgetType` 与 `orientation` 参数**（`packages/shared/src/dashboard-schema.ts`、`apps/server/src/modules/ai-tools.ts`）：允许 LLM 直接指定组件类型与柱状图方向。

### Fixed
- **修复「柱状图表」「报表」因单字 `表` 被误判为 `summary_table`**（`packages/shared/src/dashboard-schema.ts`）：提升 `bar_chart` 匹配优先级并收紧表格正则。

## [v0.8.8] - 2027-01-02

基于 `v0.8.5` 第二轮真实 DeepSeek Agent 深度专项测试报告工具编排优化 #1。

### Added
- **跨表分析与 CSV 导出新增 `uncompletedOnly` 未完工筛选**（`apps/server/src/modules/unit-analytics.ts`、`apps/server/src/modules/ai-tools.ts`、`apps/server/src/modules/ai-assistant.ts`）：
  - `analyze_units_by_boq` 与 `export_dataset_csv` 支持 `uncompletedOnly` 参数（与 `completedOnly` 互斥）；
  - 补齐 `export_dataset_csv` 在 `source="units"` 下的 `sectionCodes` / `stages` / `completedOnly` / `uncompletedOnly` 过滤，与跨表口径完全一致；
  - 离线 `local_fallback` 同步识别「未完工 / 在建」并透传 `uncompletedOnly`。

## [v0.8.7] - 2027-01-02

基于 `v0.8.5` 第二轮真实 DeepSeek Agent 深度专项测试报告缺陷 Bug #2 修复。

### Added
- **AI 规划师 `agent-plan` 调用纳入 `ai_call_logs` 监控统计**（`apps/server/src/modules/planning.ts`）：记录 `scene: 'planning'`、`mode`（`llm` / `local_fallback` / `guard_blocked`）、所用 `skillId`、耗时与脱敏回退原因，自动汇入 `GET /api/v1/system/ai-stats`。

## [v0.8.6] - 2027-01-02

基于 `v0.8.5` 第二轮真实 DeepSeek Agent 深度专项测试报告缺陷 Bug #1 修复。

### Fixed
- **修复 AI 规划师首次生成因提示词缺枚举导致 Zod 校验失败静默回退本地引擎**（`apps/server/src/modules/planning.ts`）：
  - 在 `POST /api/v1/projects/:projectId/planning/agent-plan` 系统提示词与 `user` payload 中显式声明 `method` / `planLevel` 合法枚举与 `selectedSkill` 信息；
  - 新增 `normalizeLlmPlanningDraft` 归一化兜底，兼容 `"CPM"` 等简称、缺失 `skillId`/`planLevel`、非规范 `startDate`/`predecessors.type` 及小数工期；
  - 捕获并记录脱敏 `fallbackReason`（如 `schema_validation_failed` / `http_*` / `error`），避免静默吞错。

## [v0.8.5] - 2027-01-02

基于 `v0.8.1` 全量离线端到端（E2E）测试报告观察项 #4 修复。

### Fixed
- **补充内置 `favicon.svg` 与 `favicon.ico` 静态图标资源**（`apps/web/public/favicon.svg`、`apps/web/public/favicon.ico`、`apps/web/index.html`、`apps/web/public/manifest.json`）：新增品牌蓝圆角矢量图标与合法 32×32 PNG-in-ICO 图标，并在 HTML `<head>` 与 PWA manifest 声明，消除浏览器首次加载常驻 `/favicon.ico` 404 控制台报错。

### Verified
- `npm run typecheck`、`npm run build`、`npm test`：**45/45 PASS**（`platform.test.ts` 36/36 含 Test 16 零硬编码静态扫描与新增 Test 35–36、`agent-api.test.ts` 9/9）。
- 隔离端口 `http://127.0.0.1:3021` 生产构建 HTTP 黑盒实测通过（临时 `DATA_DIR`/`SQLITE_PATH`，测后已清理）：`GET /api/version` 返回 `0.8.5`、`/favicon.svg` 与 `/favicon.ico`（229 bytes，头 `[0,0,1,0]`）均 200、`DEMO-2026-01` 异常导入拦截返回 `count=1, skippedCount=2` 且未写入 `Q-ERR-99`、离线 AI 助手返回 Markdown 汇总表与 UTF-8 BOM CSV 导出卡片（13 行）且清单单价正常显示无 `¥undefined`。
- 说明：因当前主机未开启 Chrome 远程调试（缺少 `DevToolsActivePort`），`chrome_devtools` 浏览器可视化 UI 巡检未连接成功；开启 Chrome 远程调试后可按需补跑前端弹窗与深色主题目视验收。

## [v0.8.4] - 2027-01-02

基于 `v0.8.1` 全量离线端到端（E2E）测试报告缺陷 Bug #3 修复。

### Fixed
- **修复 AI 助手离线 `local_fallback` 清单检索单价渲染为 `¥undefined` 的缺陷**（`apps/server/src/modules/ai-assistant.ts`）：`query_boq` 无 `unitCode` 返回 `listBoqCatalog` 的驼峰字段 `unitPrice`，统一兼容 `b.unitPrice ?? b.unit_price ?? 0` 并使用千分位格式化显示。

## [v0.8.3] - 2027-01-02

基于 `v0.8.1` 全量离线端到端（E2E）测试报告缺陷 Bug #2 修复。

### Added
- **AI 助手离线 `local_fallback` 支持跨表统计与旁路 CSV 导出卡片**（`apps/server/src/modules/ai-assistant.ts`）：`runLocalFallbackChat` 与 `guard_blocked` 统一返回 `exports: AiExportCard[]`；新增 CSV 导出与纯跨表统计意图匹配（按标段/区域/阶段联动 `analyze_units_by_boq` 与 `export_dataset_csv`），在无外部 LLM 网关时也可渲染 Markdown 汇总表与可下载 UTF-8 BOM CSV 卡片。

### Fixed
- **修复离线查询/导出语句误触进度更新草稿**（`apps/server/src/modules/ai-assistant.ts`）：为 `unit_progress` 草稿规则增加排除词，避免「按标段统计已完工区段」「导出已完工区段CSV」被误判为阶段推进操作。

## [v0.8.2] - 2027-01-02

基于 `v0.8.1` 全量离线端到端（E2E）测试报告缺陷 Bug #1 修复。

### Fixed
- **修复作业单元 Excel 导入未校验不存在标段编码导致的脏数据静默入库**（`apps/server/src/modules/master.ts`、`apps/web/src/components/ExcelImportModal.vue`）：
  - 导入 `units` 时若行内指定 `sectionCode` 但在本项目 `sections` 中不存在，记录行号与原因至 `errors` 并跳过写入，严禁静默降级为 `section_id = NULL`；
  - 同步收紧 RBAC 边界：非全标段权限账号导入作业单元留空 `sectionCode` 时直接抛出 `403 FORBIDDEN_SCOPE`；
  - 导入 `boq` / `units` / `unit_quantities` 均返回 `{ count, skippedCount, errors, settings }`，并写入审计日志；
  - 前端 `ExcelImportModal.vue` 在存在跳过/异常行时保持弹窗打开，使用浅/深色主题语义变量展示逐行告警明细。

## [v0.8.1] - 2027-01-01

基于真实第三方外部 Agent HTTP 黑盒端到端联调（`DEMO-2026-01` 全 6 域 33 组用例）发现并修复客户端请求体解析兼容性问题。

### Fixed
- **兼容空 body 携带 `Content-Type: application/json` 的 `DELETE`/`POST` 请求**（`apps/server/src/app.ts`）：覆盖 Fastify 默认 JSON 解析器，避免统一附带 JSON 请求头的第三方 HTTP 客户端在调用无 body 端点时被鉴权前拦截为 `400 FST_ERR_CTP_EMPTY_JSON_BODY`；非空非法 JSON 统一返回 `{ ok: false, code: 'VALIDATION_FAILED', msg, message }` 信封。
- **补充回归单测**（`apps/server/test/agent-api.test.ts` Test 9）：验证空 body `DELETE` + `application/json` 正常穿透至鉴权层、非法 JSON 统一返回标准 400 错误信封。
- **修复全局异常处理器注册顺序**（`apps/server/src/app.ts`）：将 `app.setErrorHandler(...)` 提前至全部插件与路由注册之前，确保 JSON 解析异常同样返回 `{ ok: false, code, msg, message }`。

### Verified
- `npm run typecheck`、`npm run build`、`npm test`：**43/43 PASS**（`platform.test.ts` 34/34 含 Test 16 零硬编码扫描、`agent-api.test.ts` 9/9）。
- 第三方外部 Agent 纯 HTTP 黑盒端到端联调（`http://127.0.0.1:3019`，`DEMO-2026-01` 全 6 域 33 组用例，含空 body `DELETE` 带 `Content-Type: application/json`）：**33/33 PASS**（`todayCalls=87, outdated=1, deprecated=12` 准确入库回显）。

## [v0.8.0] - 2027-01-01

按外部 Agent API 架构设计规范（方案 A：开源通用命名 + 单轨跟随平台主版本）全面升级开放 Agent API、可靠性避坑机制、管理后台 SSOT 预览与版本观测看板。

### Added
- **单轨版本治理与六大能力域 SSOT 注册表**：
  - 新增 `apps/server/src/core/version.ts`（统一从根 `package.json` 读取 `PLATFORM_VERSION` 作为单轨版本源，不设立独立 API 版本号）；
  - 新增 `GET /api/version`（免鉴权版本探测）与 `GET /api/agent/v1/manifest`（鉴权轻量清单与 `schemaHash` 指纹）；
  - 新增 `apps/server/src/modules/agent-docs.ts` 收敛 **6 大正交能力域**（`meta` / `analytics` / `insights` / `execution` / `assets` / `jobs`）与 `core` / `legacy` 分层，统一驱动 `/manifest`、`/docs`、后台 `/agent-docs/preview` 与双向路由防漂移单测；
  - 全局 `onSend` hook 为 `/api/version` 与全部 `/api/agent/v1/*`（含 401/403/CSV/二进制）注入 4 个版本头、非阻断 `X-Agent-Upgrade-Available`、废弃端点的 `Deprecation` / `X-Agent-Replaced-By` 及 `Access-Control-Expose-Headers`。
- **补齐六大能力域核心端点（通用命名，严守多项目 + 标段双重隔离）**：
  - `meta`：`GET /meta/context`、`GET /meta/manual`；
  - `analytics`：`GET /analytics/boq-catalog`（默认名称优先匹配、`includeSpec`、`bySection`/`bySectionQty` 分离）、`GET /analytics/units`（`stageGroup`、`hasIssue`、`withDrawings`、`fieldFilters`）、`GET/POST /analytics/ledger`、`POST /analytics/export`（严格顶层白名单校验 CSV/JSON 导出）；
  - `insights`：`GET /insights/alerts`（单标段 `health` 优雅降级 `skipped: true`）、`GET /insights/brief`、`POST /insights/brief/submit`（物理禁止 `weatherOnly` 等全局天气覆写）；
  - `execution`：`GET /sync/changes`（双源 CDC：`audit_logs` 主源 + `table_snapshot` 兜底去重）、`GET/POST/PATCH /plan/items`、进度/工程量/影像增删、`GET/POST/PATCH/PUT /ledgers/:resourceType`、`settlement/estimate` & `verify` & `months/:id`、`changes` 列表/汇总/详情/测算/提交/审批；
  - `assets`：`POST /assets/upload`、`GET /assets/templates`、`POST /assets/templates/resolve`（纯计算只读 POST 白名单）、`GET /assets/verify/:code`、`GET /assets/:token`；
  - `jobs`：`GET /jobs`、`POST /jobs/run`（5 类白名单受控作业）。
- **共享清洗与解包工具**（`packages/shared/src/agent-utils.ts`）：新增 `isPlaceholderIssue`/`cleanIssueText`、`unwrapRichTextValue`/`unwrapRecordFields`（保留 `link` 对象）、`compareCodepoint`、`normalizeAuditAction` 与 `normalizeOnlyMode`（双向兼容 `within_categories`↔`same_category`、`ignore_aux`↔`ignore_auxiliary`）。
- **客户端版本观测与后台 SSOT 预览**：
  - `api_access_logs` 经 `ensureColumn` 幂等补齐 `client_version`、`version_status`、`is_deprecated`（兼容 SQLite / PostgreSQL）；
  - 新增 `POST /api/v1/projects/:projectId/agent-docs/preview`，`ProjectAdminView.vue` 移除硬编码端点副本并新增版本基线与旧版/废弃调用告警统计（API Key 明文仅在浏览器本地内存替换占位符）。
- **全量自动化验收测试**（`apps/server/test/agent-api.test.ts`）：覆盖双向路由防漂移、4 响应头与升级提示、权限裁剪与物理熔断、严校验与口径、富文本解包与生效计划、混合大小写码点游标、CDC 审计与兜底及天气三态状态机。

### Changed & Fixed
- **天气适配器升级为三态高可用状态机**（`apps/server/src/modules/weather.ts`）：维持默认关闭零外发；启用时走 Open-Meteo（3.5s + 重试 1 次）→ `wttr.in`（3.0s）→ 72h 历史成功缓存回退（`stale: true, degraded: true`）→ 无缓存全失败（`available: false, degraded: true, days: [], today: null` + 30s 负向冷却）与 SingleFlight 防穿透。
- **审计写入与一图一档可靠性加固**：`writeAuditLog` 统一 `await` 写入北京时间 ISO-8601 字符串与规范动作枚举，失败打日志不阻断；所有 Agent 写操作补齐审计留痕；`buildUnitDossier` 仅挂载最新 `active` 批次计划并清洗占位问题；`GET /api/agent/v1/units` 改用 `(updatedAtMs, recordId)` 严格 ASCII 码点复合游标分页。
- **统一错误体契约**：全部错误响应同时返回 `msg` 与 `message`；`fieldFilters` 与 `/analytics/export` 非法参数一律返回 `400 VALIDATION_FAILED`，杜绝静默退化为全量。
- **分析引擎热路径优化**：`unit-analytics.ts` 在循环外预分类清单字典缓存，减少重复规则判定。
- **只读 `/docs` 精确裁剪**：只读密钥生成的接入文档导言不含「写入」，`execution` 标题渲染为「工程执行与台账查询」，全文不包含 `POST /api/agent/v1/jobs/run` 及任何写示例。

### Verified
- **自动化测试与构建门禁全绿**：`npm run typecheck`、`npm run build`、`npm test`（`platform.test.ts` 34/34 含 Test 16 零硬编码扫描、`agent-api.test.ts` 8/8，合计 **42/42 PASS**）。
- **隔离实例端到端浏览器可视化验收通过（`http://127.0.0.1:3018`，0 console/page error，0 HTTP ≥400，43 条请求）**：完成 `/setup` 初始化、生成 `DEMO-2026-01`、「项目设置 → 开放 API」版本基线 `v0.8.0` 与告警标签核验、颁发只读密钥并成功一键复制服务端 SSOT 接入文档（`v0.8.0 / 38 端点`），深色模式 `961x917` 与 `1440x900` 对比度与溢出核验通过。

## [v0.7.0] - 2026-12-31

全面加固内置 AI Agent、开放外部 Agent API、多会话防竞态同步与全站深色主题体系。

### Added
- **跨表集合聚合引擎与安全序列化器**（`apps/server/src/modules/unit-analytics.ts`）：
  - 新增 `listBoqCatalog` 清单字典全量查询（类别汇总 + 分页 + 关键词），避免模型盲猜清单名称；
  - 新增 `analyzeUnitsByBoq` 联查 `work_units + sections + unit_boq_quantities + boq_items`，支持 `includeAny`/`includeAll`/`exclude`/`only`（区分 `strict` / `same_category` / `ignore_auxiliary` 三口径）、共现项 Top-15 自动诊断、多维 `groupBy` 及标段隔离；
  - 新增 `serializeToolOutput` 结构化预算裁剪器（严禁对 JSON 字符串直接 `.slice()`，始终输出合法 JSON 并附带 `_meta` 裁剪说明）；
  - 新增 `buildCsvWithBom`（RFC 4180 转义 + UTF-8 BOM）。
- **内置 AI 助手升级至 15 只读 + 11 草稿工具与对话内导出**：
  - 新增 `list_boq_catalog`、`analyze_units_by_boq`、`export_dataset_csv` 工具（老项目经 `readToolsVersion` 自动平滑补齐）；
  - 完整 CSV 通过 `exports` 旁路透传给前端渲染下载卡片（仅轻量元数据喂给 LLM），会话云端持久化自动归档超大导出内容防止撑爆存储；
  - Markdown GFM 表格新增顶部「复制表格 (TSV)」一键复制工具条。
- **外部 Agent API 只读分析/导出 POST 白名单与自描述接入文档**：
  - 新增 `READONLY_POST_ALLOWLIST`，允许只读密钥调用 `POST /api/agent/v1/analytics/units` 与 `POST /api/agent/v1/export/units.csv`，其余写/删接口保持严格 `403 FORBIDDEN_METHOD` 熔断；
  - 新增 `GET /api/agent/v1/docs`（支持 `?format=markdown|json`），凭密钥动态返回权限边界、阶段枚举、自定义字段与可用端点清单；`GET /api/agent/v1/boq` 补充可选过滤与分页；
  - `ProjectAdminView.vue` 颁发 API Key 卡片及密钥列表新增「复制密钥」与「一键复制 Agent 接入文档 (Markdown)」按钮。
- **全站深色主题（M3 Dark）**：
  - `tokens.css` 新增 `html[data-theme="dark"]` 完整深色令牌组并强制声明 `color-scheme: dark;`；
  - 顶栏新增深色/浅色切换按钮（持久化 `localStorage.pmp_theme` 并在首屏挂载前应用防闪烁），适配原生 `<select>/<option>/<optgroup>` 与输入框 hover/focus 防闪白。

### Fixed
- **工具循环上限兜底与裸 `<tool_call>` 协议标签清洗**：`maxToolRounds` 默认升至 `8`（上限 `12`），`maxHistoryTurns` 默认 `14`（单条 `3600` 字、总预算 `24k`）；达轮次上限强制触发无 `tools` 总结请求，新增 `detectAndCleanLeakedToolTags` 清洗与空回复重试并接入 `scheduler.ts`；修复前端 `sendMessage` 先 push 当前消息再截 `history` 导致的重复提问。
- **多会话竞态与跨项目 ID 串台修复**：`AiChatDrawer.vue` 引入 `sessionSwitchSeq`/`projectLoadSeq` 防异步旧回复覆写新建空白会话，新建会话同步清空 `drafts`，无缓存切换项目重置 UUID；服务端 `POST /ai/sessions` 校验归属防跨项目/跨用户覆写。
- **清理深色主题下硬编码浅底/深字隐患**：修复 `AiChatDrawer` 草稿卡、`DashboardWidgetRenderer` SVG 环形仪表盘中心文字（`#1d2129`）与环心（`#fff`）、`ProjectAdminView` 密钥卡、`DashboardView` 预警条、`HelpFeedbackModal`、`FieldConfigEditor`、`DocSealStudio` 侧栏及 `DocumentsView` 未定义 `var(--border)`。

### Verified
- **隔离实例端到端浏览器可视化验收通过（`http://127.0.0.1:3011`，0 console/page error，0 HTTP ≥400）**：完成初始化向导、示例项目 `DEMO-2026-01` 生成、深色主题切换与刷新持久化（`html[data-theme="dark"]` + `color-scheme: dark;`）、总览驾驶舱环形图与曲线对比度、AI 助手抽屉草稿卡与「新对话」防跳回旧会话、开放 API Key 颁发与一键复制接入文档按钮、系统管理运行护栏 3×3 网格及工程主数据/计划与排期/文档与签章/手册与反馈弹窗巡检。

## [v0.6.1] - 2026-12-27

基于 `v0.6.0` 全站浏览器端到端可视化验收结果，一次性修复 7 项响应式布局、交互防遮挡、预警国际化/去重与 M3 视觉一致性细节。

### Fixed
- **窄列 `<select>` 选项单行截断防压字**：为全局 `.input`/`.select` 补充 `min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`，移除「照片水印 → 工程图标」下拉项中易折行撑高的 Emoji 前缀，修复 `模型路由` 与 `照片水印` 下拉文字竖向溢出压住下方标签问题。
- **全局顶栏防溢出与高 DPI 响应式优化**：收紧 `.topbar` 弹性布局并为项目选择器配置 `.topbar-project-select` 单行弹性截断，新增 `<=1180px` 笔记本断点（`.grid-12 > .col-3` → 2 列、设置区 `.col-5`/`.col-7` 堆叠），彻底消除等效 `~946px` 布局宽度下顶栏「退出」按钮被裁切及项目下拉框换行问题。
- **悬浮 AI 助手 FAB 防遮挡与宽表格防撑破**：`.page-content` 底部预留 `88px` 安全空间并收紧 `.ai-fab` 尺寸，确保「角色与权限 → 保存权限矩阵」等底部主按钮不被遮挡；新增 `.stack-grid` / `.stack-grid-sm` 并加固 `.page-wrap`、`.settings-pane`、`.card`、`.table-wrap` 的 `minmax(0, 1fr)` 约束，消除 `/docs` 与 `/admin` 宽表格撑破卡片裁切操作按钮问题。
- **总览驾驶舱预警中文映射与里程碑去重**（`apps/server/src/core/notify.ts`）：补齐全部 9 类台账中文分类映射（修复透出 `supervision`、`changes` 原始英文键名），并正确区分 `qty`（`工程量里程碑`）与 `unit`（`单元里程碑`），消除重复预警条目；KPI 卡片标题与大金额支持单行 `clamp()` 缩放不折行。
- **规划配置卡片舒展排布与横道图「今日」角标分层**：`PlanningConfigPanel.vue` 方法参数卡片与顶部默认配置下拉框改用 `auto-fit` 自适应网格避免窄栏拥挤折行与文字截断；`PlanningView.vue` 横道图时间刻度高度增至 `42px`，将红色「今日」角标与日期刻度上下分层，彻底避免重叠。
- **清理非导航业务区残留装饰性 Emoji**：统一清理 `BoqView`、`ProgressView`、`DailyScheduleView`、`SettlementView`、`DashboardView`、`DocumentsView`、`DocSealStudio`、`LedgerView`、`ProjectAdminView`、`AgentConfigView`、`AiChatDrawer`、`ExcelImportModal`、`HelpFeedbackModal`、`NoticePrintView`、`PlanningView` 等 15 个文件中的残留彩色 Emoji，保持全局 M3 专业克制质感。

## [v0.6.0] - 2026-12-26

重构通用施工规划中心为「可配置规划 Skill 存档 + 显性方法参数 + 确定性 CPM 引擎 + 交互式 AI 规划师」架构，并一次性补齐教学示例项目 `DEMO-2026-01` 在 `v0.2.0`–`v0.6.0` 的全部模块演示数据。

### Added
- **Material Design 3（M3）全局 UI 统一与信息架构规整**：
  - 全面切换为浅色 Tonal Navigation Drawer（`#f0f4f9` + `#d3e3fd` 选中胶囊）、单一 Google Blue `#0b57d0` 主色与低饱和语义色，新增离线零依赖 `<MdIcon />` 线性 SVG 图标库，清零导航/Tab/按钮彩色 Emoji；
  - 全局锁定交互控件数学统一高度（标准 `36px` / 紧凑 `30px` / Tab `40px` / 顶栏 `56px`），彻底解决高低错落与按钮文字折行；
  - 主菜单由 12 项精简为清晰的 3 组 7+1 结构（合并 `里程碑` → `计划与排期`、`日报与调度` → `现场执行`、`Agent 配置中心` → `系统管理` 并保留旧路由重定向）；
  - `项目设置` 与 `系统管理` 统一升级为 Google Console 风格左侧二级分组导航（告别 11 个横排折行 Tab），`合同与台账` 收口为 4 组一级 Tab + 轻分类胶囊，全站单页平铺 Tab 严格 ≤ 4 个。
- **规划方法 Skill 体系与不可变出厂预设存档**（`packages/shared/src/planning-skills.ts`、`planning_skills` 表）：
  - 内置 7 套纯通用国标工程分类 Skill，覆盖 6 大工程大类（房建、市政管网/道路、机电智能化、维修改造、分布式多点位、通用综合）与 4 类核心规划方法（关键路径法 `cpm_wbs`、流水施工法 `flow_section`、多作业面并行批排法 `parallel_batch`、里程碑倒排拉动法 `milestone_pull`）；
  - 支持项目内在线编辑、克隆、新建自定义 Skill、内置 Skill 防误删保护及一键 **「恢复预设存档」**。
- **显性化可调参数与通用开工就绪检查工具**（`PlanningConfigPanel.vue`）：
  - 4 类规划方法的全部可调参数及就绪检查规则（有效许可、图纸到位、高危卡点清零与自定义准入项）全部显性化到「项目设置 → 📐 施工规划与 Skill」配置中心，支持一键恢复出厂默认参数；
  - 替代原硬编码“许可冻结天数”假设，自动联动台账、图纸与未闭环卡点实时评估单元就绪状态（就绪/预警/阻滞）。
- **确定性 CPM 排期引擎与交互式 AI 规划师**（`planning-engine.ts`、`PlanningView.vue`）：
  - LLM 仅输出经 Zod 校验的结构化草案，日期、FS/SS 依赖、循环断环保护、关键路径、总时差与倒排缺口均由后端确定性 CPM 引擎计算；
  - 重构 `/p/:projectId/planning` 为「AI 规划师 + 交互式 WBS 横道图」双栏工作台，支持多轮自然语言微调、参数面板即时调优、两段式确认锁定基线及行内编辑工期自动级联重算；
  - 全局悬浮 AI 助手同步打通 `query_construction_plan` 与 `construction_plan` 两段式草稿卡片（12 只读 + 11 草稿工具）。
- **教学示例项目 `DEMO-2026-01` 全模块补齐与一键升级**：
  - 补齐总览 `schedule_curve` 序时曲线卡片、文档签章 2.0（2 套模板 + 2 枚透明 PNG 示例章 + 1 份带 `VER-` 防伪核验码演示件）、日报/卡点/定时任务与日志、进度流水、照片水印预配、自定义角色、反馈工单、外部同步连接器模板与 S01/S02 WBS 基准计划；
  - 项目门户新增「🔄 补齐/升级示例数据」入口，支持存量本地库幂等刷新。

### Fixed
- **修复项目设置与系统配置页签大面积空白问题**：
  - 新增 `apps/web/src/utils/clone.ts`（`clonePlain`），替换前端 8 个文件 14 处对 Vue 3 响应式 `Proxy` 直接调用原生 `structuredClone` 引发的 `DataCloneError`，消除 `loadAll()` 同步中断导致多个配置页签空白的根因；
  - 服务端 `apps/server/src/modules/projects.ts` 新增 `normalizeProjectSettings`，统一为历史项目 `settings_json` 补齐缺失的新版配置子对象默认值（`agent`/`watermark`/`weather`/`planning`/`settlementRates` 等）；
  - 加固项目设置、系统管理、Agent 配置中心三大视图的 `Promise.allSettled` 局部容错与加载/重试状态提示，独立挂载 `AgentConfigView`，杜绝单接口异常导致的静默白屏。

## [v0.5.0] - 2026-12-23

v0.2.0–v0.5.0 演进路线图收官版本：上线通用施工规划引擎、第 10 类驾驶舱组件「序时进度警戒线」、插件化天气适配器、通用外部云表格/Webhook 同步连接器与外部扩展插槽上下文透传。

### Added
- **通用施工规划与分类分析引擎**（`apps/server/src/modules/planning.ts`、`apps/web/src/views/PlanningView.vue`）：
  - 新增 `plan_batches`、`plan_items` 数据表及 `/p/:projectId/planning` 四栏工作台；
  - 支持可配置多因子权重难度评分（归一化 0~100 / 高中低分级）与滚动计划生成；
  - 支持工序/班组并行基准排期、台账有效许可自动解冻检测、可选降雨缓冲与历史完工效率反推校准；
  - 支持计划批次切换激活/归档/删除/重置，以及按任意标准或自定义字段（`extra:<key>`）聚类的通用分类汇报看板（含 Markdown 大纲复制与 CSV 导出）。
- **总览驾驶舱新增第 10 类组件「序时进度警戒线」**（`schedule_curve`）：
  - 基于计划基准、实际完工累计与时间消耗线性警戒线三轨对比（支持单元数 / 估算造价双口径切换）。
- **插件化天气适配器**（`apps/server/src/modules/weather.ts`）：
  - 默认关闭、零外部请求；启用后对接 Open-Meteo 公开接口（30 分钟内存缓存、超时或断网自动优雅回退不报错）。
- **通用外部云表格 / Webhook 同步连接器**（`apps/server/src/modules/external-sync.ts`）：
  - 新增 `external_sync_connectors` 与 `external_sync_logs` 表，Token 使用 AES-256-GCM 加密存库、读取脱敏，Webhook 地址强制经过 SSRF 安全校验；
  - 支持字段映射 JSON、live 拉取或 `mockRows` 试算/单向同步至作业单元阶段、每日速报与卡点追踪，严格按标段隔离并接入内置定时任务（`external_sync`）。
- **外部扩展应用插槽上下文透传**：
  - `external_apps` 新增 `pass_context` 选项及 `work_units` 可选 `lng`/`lat` 坐标列，开启后外链/内嵌自动附加 `projectId`、`projectCode` 与 `sectionScopes` 参数。

## [v0.4.0] - 2026-12-23

上线开放 Agent API 生态（`/api/agent/v1/*`）、多租户 API Key 与调用监控、作业单元“一图一档”电子交付档案导出、三层精细权限治理及内置交互式用户手册与反馈工单闭环。

### Added
- **开放 Agent API 生态与多租户 API Key 治理**（`apps/server/src/modules/agent-api.ts`）：
  - 新增 `api_keys` 与 `api_access_logs` 表，支持按项目颁发只读/读写、指定标段作用域、速率限制与有效期的多租户密钥（仅存 `SHA-256` 哈希，明文仅创建时返回一次）；
  - 开放 `/api/agent/v1/*`（`overview`、`units` 游标分页、`units/progress`、`boq`、`ledgers`、`milestones`、`settlement/summary`、`health/audit`、`notifications/broadcast`、`export/unit-dossier/:code`），落实只读密钥写操作 403 物理熔断与调用监控看板（今日/7 日调用、成功率、平均耗时、趋势与审计流水）。
- **作业单元“一图一档”电子交付档案**：
  - 整合单元主档、标段、进度历史、清单工程量、图纸、影像、卡点与交付合规判定；支持登录态（`BoqView` 详情抽屉）与开放 Agent API 双通道导出（跨标段 403 拦截）。
- **三层精细权限架构**（`project_custom_roles` + `project_user_overrides`）：
  - 升级 `rbac.ts` 按 `(角色基础权限 ∪ grant) \ revoke` 计算有效权限，并强制保留「非全标段用户禁止 `admin`」安全红线；
  - 项目后台支持新增/删除自定义角色、成员所属单位维护与单用户模块级权限微调弹窗。
- **内置交互式使用手册（RBAC 权限感知）与反馈工单闭环**（`user-manual.ts`、`feedback.ts`、`HelpFeedbackModal.vue`）：
  - 内置 10 章通用开源版操作指南与同义词加权检索，结合当前角色/标段实时展示权限透明提示；
  - 全员可在顶栏「手册与反馈」或悬浮 AI 助手提报 Bug/功能建议/权限申请生成 `FB-` 单号，管理员在项目后台「反馈工单」分派处理并回复；
  - AI 助手扩展至 11 只读 + 10 草稿工具（新增 `search_user_manual`、`query_user_feedback`、`user_feedback`）。

## [v0.3.0] - 2026-12-23

上线文档签章中心 2.0、统一 5 大类到期提醒、内置定时任务调度中心与项目日报/卡点追踪闭环，并全面接入 AI 会话助手新工具链。

### Added
- **文档模板与电子签章中心 2.0**：
  - 模板支持定义标签（`tags`）检索及 `/docs/templates/analyze` 智能解析（自动识别分类、适用业务域与标签，支持 AI 与本地启发式双模式）；
  - 电子章升级支持归属标段、授权用户白名单及独立用印 PIN 口令（`scrypt` 哈希 + `timingSafeEqual` 校验 + 10 分钟绑定令牌 `sealGrantToken`）；
  - 新增全屏三栏**可视化预览与电子盖章工坊**（`DocSealStudio.vue`）：多章自由拖拽、物理 mm 缩放、微旋与 `multiply` 正片叠底，基于 `pdf-lib` 导出真实盖章 PDF 与**多页右侧骑缝章自动切片**；
  - 签发台账新增唯一防伪核验码（`VER-YYYYMMDD-XXXXXX`）、在线防伪查验弹窗（`/docs/verify/:code`）及签发作废留痕（`/void`）。
- **统一到期提醒引擎**（`GET /reminders`、`POST /reminders/push`）：
  - 在原有合同、保函、许可、决议待办基础上纳入延期/临期里程碑（5 大类统一聚合），支持标段隔离与总览页一键推送。
- **项目日报简讯与通用作业单元卡点中心**（`/p/:projectId/daily`）：
  - 新增 `daily_reports` 与 `unit_issues` 数据表，支持标段每日速报（幂等覆盖）、未报标段识别、单元问题卡点登记与闭环处置，实时拼装通用五段式项目日报简讯（一键复制与推送）。
- **内置定时任务调度中心**（`apps/server/src/modules/scheduler.ts`）：
  - 新增 `scheduled_tasks` 与 `scheduled_task_logs` 表，原生 Node 心跳驱动（按北京时间 `daily`/`workdays`/`weekly`/`monthly`/`once` 周期幂等防重）；
  - 支持到期提醒、日报简讯、未报标段催报及经安全护栏预检的无头只读 AI 巡检指令 4 类任务，严格区分个人任务与管理员广播任务。
- **AI 助手 2.0 工具链扩展**：
  - 新增只读 Tool：`list_doc_templates`、`query_daily_brief`、`query_scheduled_tasks`；新增两段式草稿 Tool：`document_draft`（直达可视化盖章工坊）、`daily_report`、`unit_issue`、`scheduled_task`。

### Fixed
- **CI 空白检出类型检查失败修复**：将根 `package.json` 的 `typecheck` 调整为先执行 `@pmp/shared` 构建生成 `dist/index.d.ts` 再校验 `server` 与 `web`，并调整 `.github/workflows/ci.yml` 顺序为 `build` → `typecheck` → `test`。

## [v0.2.0] - 2026-12-23

正式收口自定义文档模板与电子签章 v1，并合入安全护栏 2.0、现场照片工程水印中心、月度结算逐项核验引擎、高频工程量/台账/变更测算能力与移动端专属首屏驾驶舱（PWA）。

### Added
- **自定义文档模板与电子签章中心（v1 正式发布）**（`/p/:projectId/docs`）：
  - 支持用户自主导入 Word（`.docx`）、Excel（`.xlsx`）与 HTML/A4 模板并自动扫描字段映射与盖章槽位（支持 Word 跨 Run 拆分归一化、表格明细循环及 Excel 合并单元格顺移），提供 3 套内置通用工程样板一键加载；
  - 规格字段支持自动填充项目/标段/单元自定义字段/台账/月度结算与人民币中文大写，生成前支持人工修订与明细增删；
  - 支持 PNG 透明电子章上传（前端 Canvas 一键抠除白底）与在线矢量制章（圆形五角星章/椭圆工程章），通过 OOXML DrawingML 浮于文字上方嵌入不撑行距，落实角色用章授权控制、同步归档 `attachments` 与产物 `SHA-256` 审计留痕；
  - 支持高保真在线 A4 预览与浏览器打印/另存 PDF（方案 A），并在台账中心与月度结算页面增加快捷生成入口。
- **AI 安全边界护栏 2.0 与 SSRF 防护**（`apps/server/src/core/ai-guard.ts`）：
  - 输入侧预拦截系统命令/密钥探测（`SYSTEM_OPS`）、提示词注入与越狱（`PROMPT_INJECTION`）及无关通用指令（`OFF_TOPIC`），同时接入 `/ai/chat` 与 `/dashboards/agent-compose`；
  - 新增不可信草稿数据递归清洗、60s 用户级内存滑动窗口限流及外发 Webhook/AI 网关 URL 防 SSRF 安全校验（兼容自托管私网模型网关，强制阻断 `file://` 与云元数据地址）。
- **现场照片工程水印中心**：
  - 支持按项目配置 5 套通用工程牌水印样式（经典工程牌 / 极简大时钟巡检 / 验收存档通栏 / 蓝白实体铭牌 / 夜间 HUD 框）、4 种通用图标及自定义 Logo（自动压缩）、4 方位定位、尺寸/透明度、核验红章与防伪短码；
  - 支持动态绑定项目作业单元自定义字段（`extraFieldKeys`）及最多 6 条固定自定义键值；进度影像上传支持实时定位坐标（GPS）与自动压印归档。
- **月度结算逐项智能核验引擎与 CSV 导出**（`POST /api/v1/projects/:projectId/settlement/verify`）：
  - 上传月结 Excel 后逐行比对清单编码、审定单价（标段基线优先）、名称/单位/规格、合价勾稽、作业单元标段归属与防重复结算，异常行高亮筛选且存在错误/重复月份时自动拦截入账；结算台账新增 UTF-8 BOM CSV 导出。
- **工程量批量筛选、所选导出与图纸查看器增强**：
  - 搜索框支持多编号分隔检索，新增「批量筛选」弹窗（自动去重与命中/未命中预览）；已选操作条支持全选结果、导出所选 Excel（单元汇总 + 分项明细双工作表）、导出 CSV 及图纸 ZIP；
  - 图纸查看器最高缩放升至 25×，新增双击切换、完整键盘快捷键（`+`/`-`/`0`/`1`/`R`/`Esc`/方向键）与移动端双指捏合缩放。
- **台账附件、监理三档联合通知与工程变更造价测算**（`POST /api/v1/projects/:projectId/ledgers/changes/assess`）：
  - 台账抽屉支持直传、下载与删除关联附件；监理记录支持三档自适应表单（纯记录/监理通知书/违约通知书）、条款自动带出罚款标准及多标段胶囊联合通知；变更表单支持按清单/基线单价自动测算增减净额与重大变更提醒。
- **移动端专属首屏驾驶舱与 PWA**：
  - 新增 `manifest.json`、`theme-color`、`viewport-fit=cover` 与移动端专属 Hero 驾驶舱、4 宫格快捷入口、预警横幅、标段进度条及图表折叠切换。
- **治理与硬约束门禁**：
  - 在 `CONTRIBUTING.md` 与 `wiki/topics/roadmap.md` 固化严格 SemVer 版本号规则（方案 A）与 5 条零硬编码通用性硬约束；在自动化测试中永久加入第 16 项硬编码静态扫描门禁。

## [v0.1 (0.1.0)] - 2026-12-04

首个完整可用的通用型工程项目管理平台开源基础版本，实现全业务解耦、空白多项目创建、动态字段与智能导入、正交可编排看板及 AI 查数/登记全链路闭环。

### Added
- **全栈 TypeScript Monorepo 架构**：建立 `@pmp/shared`、`@pmp/server`、`@pmp/web` 三包协同工程，采用前后端同源单端口托管（支持 `@fastify/static` `wildcard` 路由与 SPA 智能回退）。
- **零外部依赖开箱即用**：内置首次启动 `/setup` 初始化向导、本地账号密码鉴权、`node:sqlite` 零配置开发驱动与 PostgreSQL 16 生产双驱动自动建表迁移（含 `ai_sessions`、`ai_call_logs` 等 24 张数据表）。
- **原生多项目与两级权限体系**：支持 4 步空白新建项目向导、`project_id` 全链路隔离，以及「项目角色 RBAC + 标段级范围 `section_scopes`」服务端双重拦截。
- **动态工程模型与 Excel 智能导入导出**：支持作业单元称呼与自定义字段配置、工程量清单（BOQ）扩展字段管理、实时生成项目定制 `.xlsx` 示例模板，以及现成 Excel 智能表头映射与一键自动增字段。
- **全过程工程业务闭环**：
  - 单元与清单查询、全屏图纸查看器（缩放/拖拽/轮播）与按单元批量 ZIP 导出；
  - 11 类可配置全过程台账（含工程变更与监理记录）、里程碑矩阵、施工进度单向推进与影像画廊；
  - 服务端按项目可配置比例自动重算并防重入账的月度结算、通用 A4 通知书打印与 100 分制跨表健康体检。
- **正交可编排总览驾驶舱（动态口径 × 多元视觉表达）**：
  - 落地 9 类零重型依赖组件（数据块 `kpi_card`、环形仪表盘 `gauge_ring`、进度条组 `progress_bar`、柱/条形图 `bar_chart`、饼/环状图 `pie_donut`、折线/面积图 `trend_line`、甘特时间轴 `gantt_timeline`、预警列表 `alert_feed`、汇总明细表 `summary_table`）；
  - 落地动态聚合查询引擎 `dashboard-query`（7 大工程实体 + 任意 `extra:<key>` 自定义字段筛选/分组 + 4 类统计口径）与所见即所得新建/编辑卡片工作室（`WidgetBuilderModal`），支持完整 12 列响应式栅格；
  - 支持自然语言 Agent 动态建卡（`add_widget`）与整版排布（`replace_layout`），未配置大模型时自动启用本地规则兜底。
- **通用型工程 AI 助手与两层 Agent 配置中心**：
  - 上线全局悬浮 `AiChatDrawer`，支持 6 大只读查数 Tool、5 大两段式登记草稿 Tool、作业单元消歧按钮、端侧图片压缩与多模态附件识别三态核对框（`recognized` / `missing` / 手改消色）、`/ai/commit` 幂等防重落库、多会话持久化及无密钥本地规则降级；
  - 自研零依赖、防 XSS 的 `renderMarkdown` 渲染器与自适应底部输入栏，完整呈现 AI 输出的标题、加粗、引用、代码块与可横向滚动 Markdown 表格；
  - 上线系统级「Agent 配置中心」（`/agent-config`，主模型/识图模型/看板编排模型三密钥 AES-256-GCM 路由、运行护栏与调用审计日志）及项目级 Agent 业务配置页。
- **外部资源加密配置中心与独立部署套件**：
  - 支持飞书 OAuth、通用 OIDC、S3/OSS/COS 对象存储（含读写探针）、多渠道 Webhook（飞书/钉钉/企微/HMAC-SHA256）及外部扩展应用插槽；
  - 交付 `Dockerfile`、`docker-compose.yml`、Caddy/Nginx 反向代理示例、独立离线 Excel/迁移工具及 `11` 项 Vitest 全链路自动化集成测试。
- **脱敏教学示例项目与工程知识库**：内置无地域性通用示例项目（`DEMO-2026-01`）一键初始化入口、`samples/demo-project/` 4 份标准 `.xlsx` 教学样板文件，以及遵循 `llm-wiki` 规范的技术知识库与追加式开发日志。
