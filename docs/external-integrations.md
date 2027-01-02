# 外部资源接入配置指南

本平台遵循 **「零外部依赖开箱即用，外部能力全插件化动态启停」** 原则。所有敏感密钥在后台通过 `AES-256-GCM` 加密（密文格式 `v1:<iv>:<tag>:<cipher>`）后持久化到数据库 `system_configs` 表。

## 配置优先级与防覆盖保护
- **生效优先级**：`数据库配置中心密文 > 环境变量 (.env) > 安全默认/关闭`
- **脱敏掩码防覆盖**：接口仅向前端回传 `xxx****xxxx` 掩码；提交保存时若检测到掩码或空串，服务端自动保留数据库原有密文。

## 一、平台级外部资源配置（系统管理 -> 外部配置中心）
1. **身份认证 (IdP)**：支持飞书企业自建应用 OAuth、通用 OIDC/OAuth2，支持与本地账号密码登录共存。
2. **文件存储**：默认使用本地磁盘（`./data/uploads`）；可随时切换为阿里云 OSS / 腾讯云 COS / MinIO 等 S3 兼容对象存储（配置中心提供实时读写探针按钮）。
3. **事件通知**：支持飞书机器人、钉钉机器人、企业微信机器人与通用 HMAC-SHA256 Webhook（签名头 `x-pmp-signature`）。
4. **外部扩展应用插槽**：独立管理第三方 Web 系统地址，支持新标签页跳转或模态框内嵌，可按全局或具体项目动态呈现在侧边栏。

## 二、两层 Agent 配置中心（平台级 + 项目级）
1. **系统级 Agent 配置中心（`/agent-config`）**
   - **三模型路由与密钥管理**：支持独立配置主对话模型、多模态识图模型（用于施工图片/会议纪要/PDF 识别）与看板编排模型，均支持任意 OpenAI `/chat/completions` 兼容网关，各自密钥独立加密存储。
   - **运行护栏锁定**：可强制开启“写入必经两段式确认卡片”、敏感高危操作（如资金结算）二次锁定与图片压缩最大边长限制。
   - **调用监控与审计**：实时记录每次 AI 请求耗时、Token 消耗、Tool 轨迹与状态（支持脱敏查看）。
2. **项目级 Agent 业务配置（项目后台 -> Agent 业务配置）**
   - 按项目独立配置项目专属提示词补充、是否启用查数/两段式登记/附件识图能力，以及悬浮窗预设快捷提问芯片。
3. **零密钥安全降级**
   - 未接入外部大模型网关或请求超时时，看板自动切换内置规则引擎生成默认视图，AI 助手也会保留基础本地统计查数响应，确保平台在完全离线内网环境仍可用。
4. **工具编排护栏、跨表统计与旁路导出（v0.7.0）**
   - 内置 AI 助手提供 **15 只读 + 11 草稿工具**，新增 `list_boq_catalog`（清单字典查询）、`analyze_units_by_boq`（跨表集合统计，支持 `includeAny`/`includeAll`/`exclude`/`only` 三口径与共现项诊断）及 `export_dataset_csv`（UTF-8 BOM CSV 旁路透传给前端卡片、仅传轻量元数据给 LLM、云端会话自动归档大文件）。
   - 工具循环达上限强制触发无 `tools` 兜底总结，并对输出执行 `<tool_call>`/`<tool_calls:...>` 裸协议标签检测清洗；工具返回统一经过 `serializeToolOutput` 预算裁剪（保证合法 JSON）。

## 三、开放外部 Agent API（`/api/agent/v1/*`，单轨跟随平台主版本 `v0.8.19`）

1. **单轨版本治理与响应头契约**
   - 开源版不设独立 API 版本号，`X-Platform-Version` 与 `X-Agent-API-Version` 均统一输出平台主版本（`0.8.19`），`X-Agent-API-Major` 为 `1`（表达 URL 前缀 `/api/agent/v1`）。
   - 免鉴权探测：`GET /api/version`；鉴权轻量清单：`GET /api/agent/v1/manifest`（含 SHA-256 前 12 位 `schemaHash`，启动比对即可决定是否重新拉取文档）。
   - 所有 `/api/agent/v1/*` 响应（含 `401`/`403`/CSV/二进制）均携带 `X-Platform-Version`、`X-Agent-API-Version`、`X-Agent-API-Major`、`X-Agent-Schema-Hash`；客户端声明低版本 `X-Agent-Client-Version` 时非阻断返回 `X-Agent-Upgrade-Available`；命中历史兼容端点时返回 `Deprecation` 与 `X-Agent-Replaced-By`。
2. **六大正交能力域与 SSOT 注册表（`apps/server/src/modules/agent-docs.ts`）**
   - 后端 `/manifest`、`/docs`、后台预览接口 `POST /api/v1/projects/:projectId/agent-docs/preview` 以及双向路由防漂移单测均由同一注册表派生；前端严禁硬编码端点副本，API Key 明文仅在浏览器本地内存替换 `<YOUR_API_KEY>`。
   - **六大域（通用命名，严守多项目 + 标段双重隔离）**：
     - `meta`（4 Core）：`manifest`、`docs`、`meta/context`、`meta/manual`；
     - `analytics`（6 Core + 4 Legacy）：`analytics/boq-catalog`、`GET/POST analytics/units`、`GET/POST analytics/ledger`、`POST analytics/export`（及兼容 `boq`、`export/units.csv`、`planning/difficulty`、`planning/classify`）；
     - `insights`（4 Core + 1 Legacy）：`overview`、`insights/alerts`（单标段 `health` 优雅降级 `skipped: true`）、`insights/brief`、`insights/brief/submit`（禁止全局天气覆写）（及兼容 `health/audit`）；
     - `execution`（28 Core + 3 Legacy）：`sync/changes`（双源 CDC：`audit_logs` 主源 + `table_snapshot` 兜底 60s 去重）、`plan/items`、进度/工程量/影像增删、`ledgers/:resourceType`、`settlement/*`（仅核验预估，禁止直接入账）、`changes/*`（及兼容 `units` 严格码点复合游标、`units/progress`、`milestones`）；
     - `assets`（6 Core）：`export/unit-dossier/:code`（仅取最新生效计划与已清洗问题）、`assets/upload`、`assets/templates`、`assets/templates/resolve`、`assets/verify/:code`、`assets/:token`；
     - `jobs`（3 Core）：`jobs`、`jobs/run`（5 类白名单）、`notifications/broadcast`（全标段读写密钥）。
3. **只读物理熔断、严校验与错误体规范**
   - 只读 API Key 仅放行 `GET`/`HEAD` 及从注册表动态派生的 **`READONLY_POST_ALLOWLIST`**（`POST /analytics/units`、`POST /analytics/ledger`、`POST /analytics/export`、`POST /assets/templates/resolve`、`POST /export/units.csv`），其余写/删请求一律返回 `403 FORBIDDEN_METHOD`。
   - `fieldFilters`、`sectionCodes`、`groupBy` 等多值参数及 `POST /analytics/export` 顶层键均执行严校验，非法 JSON 或未识别键（如误传 `source`/`query`）一律返回 `400 VALIDATION_FAILED` 且错误体同时提供 `msg` 与 `message`。
   - 只读版 `GET /api/agent/v1/docs` 严格裁剪导言不含「写入」、`execution` 分组渲染为「工程执行与台账查询」、全文不含 `POST /api/agent/v1/jobs/run` 及任何写操作示例。
4. **安全性、防回退与幂等可靠性（v0.8.14–v0.8.19）**
   - `analytics/units`、`analytics/export`（平铺与 `params` 嵌套）及 `export/units.csv` 统一支持 `uncompletedOnly` 未完工筛选；
   - `progress/units/update`、`PATCH /progress/units/:code` 与 legacy `units/progress` 默认禁止阶段倒退（`400 INVALID_TRANSITION`），仅显式 `allowRollback: true`（兼容 `force: true`）放行并记 `is_reset = 1` 与强审计；
   - `POST /ledgers/:resourceType` 与 `/batch` 统一解析 `sectionCode`/`sectionId`，严禁非全标段密钥写入或修改 `section_id IS NULL` 的全项目公共台账（`403 FORBIDDEN_SCOPE`）；
   - 高频写接口支持可选 `Idempotency-Key`（24h 缓存，重复相同请求体返回原结果并带 `X-Idempotent-Replayed: true`，异体返回 `409 IDEMPOTENCY_CONFLICT`）；
   - `api-stats` 使用双驱动兼容 SQL 全量聚合统计（仅明细列表 `LIMIT 200`）并排除已过期密钥。
