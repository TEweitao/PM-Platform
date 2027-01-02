# PM-Platform 开发与知识演进日志 (Append-Only)

## [2027-01-02] fix | 发布 v0.8.14–v0.8.19（第三轮开放 Agent API 59/59 全覆盖报告 3 缺陷 + 3 改进闭环）
- 基于 `v0.8.13` 开放 Agent API（59/59 端点）全覆盖实测报告，拆分为 6 次独立提交逐项修复：
  - **v0.8.14**（Bug #1）：`agent-api.ts` / `agent-docs.ts` 为 `analytics/units`、`analytics/export` 与 legacy `export/units.csv` 补齐 `uncompletedOnly`（新增 `agent-api.test.ts` Test 10）。
  - **v0.8.15**（Bug #2）：`applySingleUnitUpdate` 增加默认阶段防回退护栏（`400 INVALID_TRANSITION`），仅显式 `allowRollback: true` 放行并记 `is_reset = 1` 与强审计（Test 11）。
  - **v0.8.16**（安全缺陷 #3）：`POST /ledgers/:resourceType` 与 `/batch` 统一解析 `sectionCode`/`sectionId`，禁止单标段 Key 省略标段写入或修改 `section_id=NULL` 公共台账（Test 12）。
  - **v0.8.17**（工程化改进 #1）：`app.ts` / `agent-api.ts` 7 大高频写接口支持可选 `Idempotency-Key` 24h 幂等去重与 `409 IDEMPOTENCY_CONFLICT` 检测（Test 13）。
  - **v0.8.18**（监控改进 #2）：`api-stats` 改用双驱动兼容 SQL 全量聚合统计突破 `LIMIT 200` 截断并排除已过期密钥（Test 14）。
  - **v0.8.19**（UI 改进 #3）：`ProjectAdminView.vue` 将标段 UUID 映射为可读编码/名称，并为已过期 Key 渲染橙色「已过期」徽标，同步全部文档。

## [2027-01-02] fix | 发布 v0.8.12–v0.8.13（v0.8.11 回归复测 2 项残留问题闭环）
- 基于 `v0.8.11` 回归复测报告定位并关闭全部 2 项残留问题：
  - **v0.8.12**（中危残留 #1）：`apps/server/src/modules/planning.ts` 提高 `agent-plan` `max_tokens` 至 `4096`、补充精简输出硬约束，并在 `finish_reason="length"` 或 JSON 截断时自动以 `6144` 精简重试 1 次，新增 Test 41 mock fetch 回归校验。
  - **v0.8.13**（低危残留 #2）：`apps/server/src/modules/planning.ts` 修复 `applyPlanningDraftInternal` 未指定 `sectionId` 时误挂到字典序靠前的监理标段（如 `J01`）问题，优先选择关联单元唯一标段或首个施工类标段；`apps/web/src/views/PlanningView.vue` 放宽默认空态自动切换至「全部授权标段（含项目总控）」条件；新增 Test 42 回归校验。

## [2027-01-02] fix | 发布 v0.8.6–v0.8.11（第二轮真实 DeepSeek Agent 专项报告 2 缺陷 + 4 优化逐项闭环）
- 按方案 2 将 6 项改动拆分为 6 个独立提交（`v0.8.6`–`v0.8.11`）：
  - **v0.8.6**（Bug #1）：`apps/server/src/modules/planning.ts` 补齐 `agent-plan` 提示词/payload 枚举声明，新增 `normalizeLlmPlanningDraft` 归一化兜底与脱敏 `fallbackReason`。
  - **v0.8.7**（Bug #2）：`apps/server/src/modules/planning.ts` 将 `agent-plan` 写入 `ai_call_logs`（`scene="planning"`），纳入 `/api/v1/system/ai-stats`。
  - **v0.8.8**（优化 #1）：`unit-analytics.ts` / `ai-tools.ts` / `ai-assistant.ts` 新增 `uncompletedOnly` 未完工筛选并补齐 `source="units"` 过滤一致性。
  - **v0.8.9**（优化 #2）：`dashboard-schema.ts` / `ai-tools.ts` 支持显式 `widgetType` / `orientation` 并修复「柱状图表」误判为 `summary_table`。
  - **v0.8.10**（优化 #3）：`PlanningView.vue` 自动衔接项目级总控规划批次并增加空态一键切换引导。
  - **v0.8.11**（优化 #4）：`ai-tools.ts` 优化 `query_boq` 批量指引与 `list_doc_templates` 已发布（`is_active=1`）提示，补充回归单测 Test 37–40。

## [2027-01-02] fix | 发布 v0.8.2–v0.8.5（v0.8.1 全量离线 E2E 报告 4 项问题逐个修复）
- 基于第三方 `v0.8.1` 全量离线 E2E 测试报告（53 项中 50 PASS / 2 FAIL / 1 SKIPPED），按「1 个缺陷 = 末位修订号 +1」依次递增至 `v0.8.5`：
  - **v0.8.2**（Bug #1）：`apps/server/src/modules/master.ts` 与 `ExcelImportModal.vue` 修复作业单元导入未校验不存在 `sectionCode` 导致的脏数据静默入库，补齐逐行 `skippedCount`/`errors` 返回与弹窗告警明细，并拦截非全标段权限账号留空 `sectionCode` 的 `403 FORBIDDEN_SCOPE` 越权导入。
  - **v0.8.3**（Bug #2）：`apps/server/src/modules/ai-assistant.ts` 在离线 `local_fallback` 补充跨表统计与旁路 CSV 导出卡片（`exports`）支持，并排除查询/导出语句误触 `unit_progress` 草稿。
  - **v0.8.4**（Bug #3）：`apps/server/src/modules/ai-assistant.ts` 修复离线清单检索读取 `unit_price` 导致渲染 `¥undefined` 的缺陷，统一兼容 `unitPrice ?? unit_price ?? 0`。
  - **v0.8.5**（观察项 #4）：补充 `apps/web/public/favicon.svg`、32×32 PNG-in-ICO `apps/web/public/favicon.ico` 及 `index.html`/`manifest.json` 声明，消除浏览器 `/favicon.ico` 404 控制台报错。
- 补充 `apps/server/test/platform.test.ts` Test 35–36 回归单测。

## [2027-01-01] fix | 发布 v0.8.1（第三方外部 Agent 真实 HTTP 黑盒联调修复）
- 通过独立 `fetch()` 脚本在隔离端口 `3019` 对 `DEMO-2026-01` 示例项目完成全 6 域 33 组真实 HTTP 黑盒端到端联调。
- 发现并修复 Fastify 5 对无 body 但携带 `Content-Type: application/json` 的 `DELETE`/`POST` 直接在鉴权前抛 `400 FST_ERR_CTP_EMPTY_JSON_BODY` 且绕过统一错误信封的问题（`apps/server/src/app.ts`）；补充 `agent-api.test.ts` Test 9 回归覆盖。

## [2027-01-01] feat | 发布 v0.8.0（开放外部 Agent API 六大域 SSOT 升级与可靠性避坑加固）
- 按《开源版Agent_API_v1.8.4_架构与接口设计规范.md》并结合开源版通用性约束（方案 A，不设独立 API 版本号，单轨跟随主版本升至 `0.8.0`）完成全面升级。
- 新增 `packages/shared/src/agent-utils.ts`（占位问题清洗、富文本数组解包并保留 `link` 对象、严格 ASCII 码点比较、审计动作归一化、`onlyMode` 双向别名归一化）、`apps/server/src/core/version.ts`（单轨版本 SSOT）与 `apps/server/src/modules/agent-docs.ts`（6 大能力域唯一端点注册表、`schemaHash`、`manifest` 与严格权限裁剪 `/docs`）。
- 升级 `weather.ts` 为三态高可用状态机（Open-Meteo 重试 → `wttr.in` 备源 → 72h 陈旧缓存 → 无缓存全失败 + 30s 冷却 + SingleFlight）；升级 `unit-analytics.ts` 支持 `boq-catalog` 名称优先与标段覆盖/数量分离、严格参数校验、热路径预分类缓存及通用台账分析；升级 `agent-api.ts` 覆盖全部 6 大域端点、双源 CDC、严格码点复合游标、一图一档仅取最新生效计划及后台 `POST /agent-docs/preview`。
- 同步升级 `api_access_logs` 版本观测增量列（SQLite/PG 双驱动幂等兼容）及 `ProjectAdminView.vue` SSOT 预览与版本告警 UI；新增 `apps/server/test/agent-api.test.ts` 全量验收套件。

## [2026-12-31] feat | 发布 v0.7.0（AI 护栏加固、跨表分析导出、外部 API 自描述与深色主题）
- 新增 `apps/server/src/modules/unit-analytics.ts`（`serializeToolOutput` 安全 JSON 预算裁剪、`buildCsvWithBom`、`listBoqCatalog`、`analyzeUnitsByBoq` 三口径与共现诊断）。
- AI 助手升级至 15 只读 + 11 草稿工具（新增 `list_boq_catalog`/`analyze_units_by_boq`/`export_dataset_csv`），支持旁路 CSV 导出与归档；加固 `maxToolRounds` 兜底总结与裸 `<tool_call>` 清洗。
- 外部 Agent API 新增 `READONLY_POST_ALLOWLIST`（`POST /analytics/units`、`POST /export/units.csv`）及 `GET /api/agent/v1/docs`；前端新增一键复制接入文档。
- 修复 `AiChatDrawer.vue` 多会话竞态/重复 history/跨项目 ID 串台与 `POST /ai/sessions` 归属校验；Markdown 表格新增 TSV 复制工具条。
- 落地全站深色主题 `html[data-theme="dark"]`（含 `color-scheme: dark;`）并清理 SVG 环形图、草稿卡及弹窗硬编码色值。
- 完成隔离实例 `http://127.0.0.1:3011` 浏览器端到端可视化验收（0 console/page error，0 HTTP ≥400，全流程 PASS）；新增永久工作区规则 `.agents/rules/release-and-versioning.md` 固化 5 步发版与仓库说明更新标准，并同步更新 `CONTRIBUTING.md`、`docs/external-integrations.md`。

## [2026-12-27] fix | 发布 v0.6.1（全站浏览器可视化验收 7 项响应式/预警/视觉修复）
- 通过隔离实例 `http://127.0.0.1:3010/` 完成端到端浏览器可视化验收与复测（全程 0 console/page error）。
- 修复窄列 `<select>` 折行压字、高 DPI（~946px）顶栏溢出裁切「退出」、FAB 遮挡保存按钮、宽表格撑破卡片裁切操作按钮；补齐 `notify.ts` 9 类台账中文映射并区分 `工程量里程碑`/`单元里程碑` 去重；优化规划配置卡片与顶部下拉框 `auto-fit` 排版、横道图「今日」角标上下分层，并清理 15 个业务视图残留彩色 Emoji。

## [2026-12-24] feat | 发布 v0.6.0（通用 Agent 施工规划引擎、可配置 Skill 存档与示例项目全模块补齐）
- 共享层新增 `packages/shared/src/planning-skills.ts`（6 大工程大类、4 类规划方法显性参数、7 套不可变内置 Skill 存档与 Zod 草案校验）。
- 数据库升级至 41 张表（新增 `planning_skills`）并为 `plan_batches`/`plan_items` 增量补齐 WBS、依赖、关键路径与就绪状态列，兼容存量库 `plan_items.work_unit_id` 可空升级。
- 实现 `planning-engine.ts` 确定性 CPM 引擎、通用开工就绪检查器、AI 规划师与多轮草案微调；打通全局 AI 助手 `query_construction_plan` 与 `construction_plan`。
- 重构 `PlanningView.vue` 为 AI 规划师 + WBS 横道图双栏工作台；新增 `PlanningConfigPanel.vue` 显性化配置 Skill 存档/恢复、方法参数与就绪检查规则；补齐 `demo.ts` 全模块演示数据与门户「补齐/升级示例数据」入口。
- 新增 Vitest 测试 29–32（32/32 PASS，含 Test 16 零硬编码门禁 PASS）。
- 同步完成 **Material Design 3 全局 UI 统一与信息架构规整**（并入 `v0.6.0`）：浅色 Tonal 导航栏、`<MdIcon />` 线性图标库、数学统一 `36px/30px` 控件高度、3 组 7+1 主菜单、设置中心左侧二级分组导航、台账 4 组收口及全业务工作台去噪。

## [2026-12-23] release | 发布 v0.5.0（通用施工规划引擎、序时进度曲线、天气插件与外部同步收官）
- 扩展 `@pmp/shared`：新增 `schedule_curve` 第 10 类看板组件、`external_sync` 定时任务类型及施工规划/天气/外部同步共享类型与默认配置。
- 数据库升级至 40 张表（新增 `plan_batches`、`plan_items`、`external_sync_connectors`、`external_sync_logs`）并增量补齐 `external_apps.pass_context` 与 `work_units.lng/lat`。
- 新增后端 `weather.ts`、`planning.ts`、`external-sync.ts`，联动 `dashboard.ts`、`system.ts`、`scheduler.ts` 与前端 `PlanningView.vue`、`DashboardWidgetRenderer.vue`、`WidgetBuilderModal.vue`、`ProjectAdminView.vue`、`SystemAdminView.vue`、`AppShell.vue`。
- 新增 Vitest 测试 25–28，全量纯净 CI 模拟（typecheck / build / 28 tests）全部通过（28/28 PASS）。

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
- 通用性静态审计：`apps/` 与 `packages/` 零硬编码密钥、个人路径与特定行业常量残留。

## [2026-12-04] milestone | 新增完全脱敏通用教学示例项目与配套样本 Excel 包
- 新增 `apps/server/src/modules/demo.ts`（`POST /api/v1/projects/demo-seed`），生成无地域性通用工程项目 `DEMO-2026-01`（3 标段、10 项清单、12 个作业区段、2 套总览视图、9 类台账含预警与 A4 通知书、2 笔月度结算）。
- 在 `apps/web/src/views/ProjectsView.vue` 新增一键加载教学示例项目入口。
- 新增 `tools/generate-demo-samples.ts` 与 `samples/demo-project/`（含 4 份标准 `.xlsx` 教学样板表及说明手册），并更新 `platform.test.ts` 第 8 项集成测试。

## [2026-12-04] refactor | 升级总览看板为「动态口径 × 多元视觉表达」正交架构
- 扩展 `@pmp/shared`：新增 `WidgetQuerySpec`（7 大实体 + 自定义字段筛选/分组 + 4 类聚合口径）、`WidgetVisualOptions`（横/纵柱图、饼/环切换、折线/面积、目标参考值）及 `gauge_ring` 环形仪表盘。
- 新增 `apps/server/src/modules/dashboard-query.ts` 动态查询执行器及 `/dashboards/schema`、`/dashboards/query` 路由，严格执行标段 Scope 裁剪；升级 `/dashboards/agent-compose` 支持 `add_widget` 新建自定义口径卡片。
- 新增 `apps/web/src/components/WidgetBuilderModal.vue` 所见即所得新建/编辑卡片工作室，升级 `DashboardWidgetRenderer.vue` 与 `DashboardView.vue`。
- 涉及专题页：`topics/dashboard-agent.md`。

## [2026-12-04] feat | 落地通用型 Agent 会话助手（查数+两段式登记）与两层配置中心
- 扩展 `@pmp/shared` 及数据库（新增 `ai_sessions` 与 `ai_call_logs` 表），升级 `config-center.ts` 支持主模型/多模态识图模型/看板编排模型三密钥 AES-256-GCM 加密存库与运行护栏锁定。
- 新增 `apps/server/src/modules/ai-tools.ts` 与 `ai-assistant.ts`，实现 6 大只读 Tool、5 大可编辑草稿 Tool、单元消歧、附件识别三态核对、`/ai/commit` 幂等防重落库与未配 Key 本地兜底。
- 新增前端 `AgentConfigView.vue`（4 大配置域+监控）、`ProjectAdminView.vue` 项目级 Agent 业务配置页及全局悬浮 `AiChatDrawer.vue`。
- 涉及专题页：`topics/config-center.md`、`topics/dashboard-agent.md`。

## [2026-12-04] fix | 修复 AI 助手 Markdown 渲染与底部输入栏宽度及发送按钮折行
- 新增零依赖且防 XSS 的 `apps/web/src/utils/markdown.ts`（`renderMarkdown`），支持标题、GFM 表格（含 `.md-table-wrap` 横向滚动容器）、围栏代码块、引用块、列表、分隔线、行内代码及容错空格的加粗/斜体解析。
- 修复 `apps/web/src/components/AiChatDrawer.vue` 与 `apps/web/src/styles/app.css`：助手消息改为 `.md-body` HTML 排版渲染、覆盖 `.drawer-foot` 右对齐使 `.ai-composer-row` 占满宽度且 `.ai-send-btn` 不折行，并补充消息发送/回复后自动滚底。
- 通过 `npm run typecheck`、`npm run build`、`npm test`（11/11 通过）及 `:3000` 线上静态资源实测（`HTTP 200`）。

## [2026-12-04] docs | 开源文档全面完善、脱敏巡检与 GitHub 推送就绪
- 全面升级 `README.md` 与 `CHANGELOG.md`，补齐正交 9 类组件总览驾驶舱、通用 AI 助手（查数/两段式登记/防 XSS Markdown 渲染）及两层 Agent 配置中心、本地启动模式与环境变量完整说明。
- 扩充 `docs/architecture-and-deployment.md`、`docs/external-integrations.md`、`docs/excel-import-guide.md`，并新增开源 `SECURITY.md` 安全策略文档。
- 完成 `wiki/index.md` 同步与 `wiki/raw/requirements.md` 公开路径脱敏自检，确保无任何本机路径或密钥泄露风险。

## [2026-12-04] release | 仓库转回标准 SHA-1 格式并发布 v0.1 开源版本
- 将本地仓库无损转换回标准 Git SHA-1 对象格式（清理临时 SHA-256 转换分支），对齐重建后的 GitHub 远端主分支以保障广泛生态兼容性。
- 统一根目录与全 Monorepo 子包版本号至 `v0.1`（`0.1.0`），完善 `package.json` 描述、`README.md` `v0.1` 版本说明及 `CHANGELOG.md` 发布记录。
- 完成 `npm install --package-lock-only`、`npm run typecheck`、`npm test` 全绿校验，并发布 `v0.1` 标签与 `main` 分支至 `https://github.com/TEweitao/PM-Platform.git`。

## [2026-12-08] feat | 上线自定义文档模板(Word/Excel/HTML)与电子签章中心
- 扩展 `@pmp/shared`：新增 `DocTemplateRecord`、`DocSealRecord`、`DocGenerationRecord` 等领域类型，以及人民币中文大写 `toChineseCurrency` 与中文日期 `formatChineseDate` 纯函数。
- 新增数据库表 25~27（`doc_templates`、`doc_seals`、`doc_generations`），覆盖模板版本、电子章授权角色与生成产物 `SHA-256` 指纹。
- 实现 `apps/server/src/modules/doc-engine.ts` 与 `documents.ts`：支持 `.docx` 跨 Run 合并/表格行循环/`<wp:anchor>` 浮盖电子章、`.xlsx` 行循环顺移合并单元格/`<xdr:oneCellAnchor>` 贴章、HTML/A4 引擎、3 套一键内置样板及标段+角色用章双重鉴权。
- 新增前端 `seal-canvas.ts`（白底抠红章 + 矢量圆形/椭圆制章）与 `DocumentsView.vue` 四页签工作台，并在 `LedgerView.vue`、`SettlementView.vue` 增加快捷生成入口；新增专题 `topics/document-center.md` 及第 12 项端到端集成测试。

## [2026-12-23] milestone | 固化版本规范/路线图/通用性硬约束并发布 v0.2.0
- 在 `CONTRIBUTING.md`、`wiki/topics/roadmap.md` 与 `wiki/index.md` 固化 SemVer 2.0.0 版本规则（方案 A）、`v0.2.0 → v0.5.0` 路线图与 5 条零硬编码通用性硬约束。
- 正式收口 `Unreleased` 自定义文档模板与电子签章 v1，并新增 AI 安全边界护栏 2.0（`core/ai-guard.ts` + SSRF 防护 + 限流）、现场照片工程水印中心（5 套通用样式 + 动态单元字段 + GPS 定位）、月度结算逐项智能核验引擎（`/settlement/verify` + CSV 导出）、工程变更造价自动测算（`/ledgers/changes/assess`）、工程量多编号批量筛选与双表 Excel 导出、图纸查看器 25×/快捷键/双指捏合、台账抽屉附件与监理三档多标段联合通知、以及移动端专属首屏驾驶舱与 PWA `manifest.json`。
- 全仓 Monorepo 版本号升级至 `0.2.0`，在 `platform.test.ts` 新增第 13~16 项自动化测试（含零硬编码静态扫描门禁）。
- 涉及专题页：`topics/roadmap.md`、`topics/document-center.md`、`topics/dashboard-agent.md`。

## [2026-12-23] milestone | 发布 v0.3.0（文档签章 2.0 + 提醒 + 定时调度 + 项目日报与卡点）
- 升级 `@pmp/shared` 与 `migrate.ts`（双驱动 `ensureColumn` 增量迁移 + 新增 `daily_reports`、`unit_issues`、`scheduled_tasks`、`scheduled_task_logs` 共 4 张表，累计 31 张业务表）。
- 升级文档中心 2.0：模板定义标签与 `/docs/templates/analyze` 智能解析、电子章标段/用户白名单/`scrypt` PIN 口令与一次性授权令牌、`DocSealStudio.vue` 三栏可视化盖章工坊、`pdf-lib` 真实盖章与多页骑缝章 PDF 导出、`VER-` 防伪核验码与作废流程。
- 新增统一 5 类到期提醒引擎、标段每日速报、单元卡点闭环、五段式项目日报简讯、原生 Node 定时任务心跳调度器（`modules/scheduler.ts`）与 AI 助手 2.0 新工具链（`list_doc_templates`、`query_daily_brief`、`query_scheduled_tasks` 与 4 类新草稿）。
- 在 `platform.test.ts` 新增第 17~20 项集成测试，并升级全仓版本号至 `0.3.0`。

## [2026-12-23] milestone | 发布 v0.4.0（开放 Agent API + 三层精细权限 + 手册与反馈闭环）
- 新增 5 张业务表（`api_keys`、`api_access_logs`、`project_custom_roles`、`project_user_overrides`、`user_feedback`），累计 36 张表。
- 实现 `modules/agent-api.ts`（多租户 API Key、只读 403 熔断、`/api/agent/v1/*` 游标增量与“一图一档”交付档案、`/api-stats` 监控统计）；升级 `core/rbac.ts` 支持自定义角色与单用户 `grant`/`revoke` 微调（非全标段强制禁用 `admin`）。
- 新增通用版 10 章手册检索（`modules/user-manual.ts`）、反馈工单闭环（`modules/feedback.ts`）、全局弹窗 `HelpFeedbackModal.vue` 并扩充 AI 工具至 11 只读 + 10 草稿。
- 在 `platform.test.ts` 新增第 21~24 项端到端测试并同步升级版本号至 `0.4.0`。
