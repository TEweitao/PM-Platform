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

## 三、开放外部 Agent API（`/api/agent/v1/*`）

1. **多租户 API Key 治理与一键接入文档**
   - 项目管理员在「项目设置 → 开放 API」按项目颁发独立密钥（仅存 `SHA-256` 哈希，明文仅创建时展示一次），支持配置 `read`/`write` 权限模式、标段范围 `sectionScopes`、每分钟限流与有效期。
   - 颁发成功后提示卡及密钥表格操作列均提供 **「一键复制 Agent 接入文档 (Markdown)」**，文档内容按当前 Key 实际权限范围动态生成。
2. **认证方式与自描述接口规范**
   - 所有 `/api/agent/v1/*` 接口支持请求头 `X-API-Key: <API_KEY>` 或 `Authorization: Bearer <API_KEY>`。
   - **`GET /api/agent/v1/docs`**（支持 `?format=markdown|json` 或 `Accept: text/markdown`）：外部 Agent 可凭密钥自拉取当前密钥权限边界、授权标段、施工阶段枚举、自定义扩展字段字典与可用端点清单。
3. **只读 API Key 的分析/导出 POST 白名单**
   - 平台维持严格只读熔断原则：只读 Key 仅放行 `GET`/`HEAD` 及精确白名单 **`READONLY_POST_ALLOWLIST`** 中的纯只读分析/导出 POST 端点，其余任何写入/删除请求一律返回 `403 FORBIDDEN_METHOD`：
     - `POST /api/agent/v1/analytics/units`：传入 JSON 筛选条件（`sectionCodes`、`stages`、`completedOnly`、`includeAny`/`includeAll`/`exclude`/`only`、`onlyMode`: `strict | same_category | ignore_auxiliary`、`groupBy`）执行跨表联合统计与共现诊断；
     - `POST /api/agent/v1/export/units.csv`：按分析条件导出带 UTF-8 BOM 的 CSV（默认返回 `text/csv; charset=utf-8`，追加 `?format=json` 返回 JSON 包装）。
   - `GET /api/agent/v1/boq` 支持可选 `?keyword=&category=&limit=&offset=` 过滤与分页（无参数时保持返回数组兼容旧调用方）。
