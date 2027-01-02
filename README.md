# 通用型工程项目管理平台 (PM-Platform)

> 零外部依赖开箱即用 · 三层精细权限与标段隔离 · 文档签章 2.0 · 通用施工规划 · 10 类正交驾驶舱 · 开放 Agent API · 全站深色主题 · Docker 一键独立部署

[![Version: v0.8.19](https://img.shields.io/badge/Version-v0.8.19-orange.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22%20(推荐%2024%2B)-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x%20Monorepo-3178C6.svg)](tsconfig.base.json)

PM-Platform 是一套前后端同源一体、完全解耦的通用型工程项目管理平台。无论是市政、房建、机电、信息化改造还是多标段代建工程，均可在空白状态下直接新建项目并自定义作业单元称呼、属性字段与工程量清单（BOQ）结构，结合可编排驾驶舱与 Agent 辅助能力实现工程全生命周期数字化管控。

## 当前版本说明（v0.8.19）

**v0.8.14–v0.8.19** 基于 `v0.8.13` 第三轮开放 Agent API（59/59 端点）全覆盖专项测试报告逐项关闭全部 3 项中危缺陷与 3 项工程化/监控/UI 改进：`analytics/units` 与 `analytics/export` 支持 `uncompletedOnly`（`v0.8.14`）、进度更新默认禁回退护栏与 `allowRollback`（`v0.8.15`）、禁止单标段 API Key 越权写公共台账并统一支持 `sectionCode`（`v0.8.16`）、高频写接口 `Idempotency-Key` 24h 幂等去重（`v0.8.17`）、`api-stats` SQL 全量聚合突破 `LIMIT 200`（`v0.8.18`）、管理后台可读标段名与已过期徽标（`v0.8.19`）：

| 维度 | v0.8.19 已交付能力 | 说明 |
|---|---|---|
| **底座、权限与开放生态** | SQLite/PG 双驱动（**41 张表**）、三层精细权限、**开放 `/api/agent/v1/*` 六大能力域 SSOT 注册表（含 `GET /api/version`、`GET /manifest`、双源 CDC、严校验导出、后台 SSOT 预览与版本观测）**、外部云表格/Webhook 同步、零硬编码门禁 | 单轨版本号跟随主版本，Token AES-256-GCM 加密 + SSRF 防护 + 多项目/标段双重隔离 |
| **工程业务与施工规划** | 动态单元/BOQ、一图一档（仅取最新生效计划 + 清洗占位问题）、照片水印、月结核验、文档签章 2.0、AI 规划师 + WBS 横道图 + 7 套内置 Skill 存档与恢复 + 显性参数配置 + 通用就绪检查 | 支持 CPM 关键路径、流水施工、并行批排、倒排拉动 4 法 |
| **协同、智能化与体验** | 10 类正交驾驶舱 + PWA、定时任务调度、日报卡点、内置手册与反馈工单、**AI 助手（15 只读 + 11 草稿，跨表集合统计 + 共现诊断 + CSV/TSV 导出 + 防泄漏兜底）**、**天气三态高可用适配器**、**全站深色主题（`color-scheme: dark`）** | 默认零外部依赖离线可运行，多会话防竞态隔离 |

---

## 核心能力全景

1. **零外部依赖开箱即用**
   - 内置本地账号密码鉴权、本地磁盘持久化存储与首次启动初始化向导（`/setup`）。
   - 开发与轻量单机场景基于 Node.js 原生 `node:sqlite` 零配置直跑；生产环境通过 Docker Compose + PostgreSQL 16 一键独立部署，内置 **41 张**多项目关系型数据表与双驱动幂等迁移。
2. **原生多项目与三层精细权限隔离**
   - 全业务表严格按 `project_id` 隔离，支持在空白状态下通过 4 步新建向导创建任意工程项目。
   - 落实「自定义角色 + 模块矩阵 + 单用户 `grant`/`revoke` 特例覆写 + 标段级范围 `section_scopes`」三层权限体系，并强制锁定「非全标段账号禁用 `admin` 后台」安全红线。
3. **动态工程模型、智能 Excel 导入与交付档案**
   - 支持按项目自定义作业单元称呼（如“标段/区段/点位/单体”）与扩展属性字段，以及工程量清单（BOQ）自定义扩展字段；支持实时导出标准 `.xlsx` 示例模板与智能表头列映射导入。
   - 支持多编号批量筛选与 2-sheet Excel/CSV 导出、25× 全屏图纸查看器（旋转/快捷键/双指捏合），以及按单元一键导出 **“一图一档”电子交付档案**（含交付合规判定）。
4. **全过程工程管控、照片水印与文档签章中心 2.0**
   - 覆盖 11 类可配置登记台账（含抽屉附件、监理三档与多标段联合通知、工程变更造价自动测算）、里程碑矩阵、施工进度单向流转与影像画廊。
   - 内置**现场照片工程水印中心**（5 套通用样式、自定义 Logo 压缩、动态字段绑定、GPS 与防伪短码），以及**月度结算逐项核验引擎**（服务端重算防重与 CSV 导出）和通用 A4 通知书打印。
   - **文档签章中心 2.0**：支持 Word/Excel/HTML 模板标签与智能解析（`/docs/templates/analyze`）、全屏三栏可视化盖章工坊（拖拽/缩放/微旋/正片叠底）、`pdf-lib` 导出真实盖章 PDF 与**多页右侧骑缝章自动切片**、电子章白名单与独立 `scrypt` PIN 口令、`VER-` 防伪核验码及签发作废留痕。
5. **Agent 驱动通用施工规划与分类分析中心**
   - 提供「AI 规划师 + 交互式 WBS 横道图」双栏工作台（`/p/:projectId/planning`，合并「里程碑节点」页签），支持 6 大通用工程大类、4 类核心规划方法（关键路径法 `cpm_wbs`、流水施工法 `flow_section`、并行批排法 `parallel_batch`、里程碑倒排拉动法 `milestone_pull`）及 **7 套不可变内置 Skill 存档**（支持在线编辑、克隆、新建与一键恢复出厂预设）。
   - 全部方法参数与通用开工就绪检查规则（有效许可、图纸到位、高危卡点清零与自定义准入项）显性化可配置；LLM 仅输出结构化草案，日期/FS-SS 依赖/关键路径/总时差均由后端确定性 CPM 引擎计算并支持行内编辑级联重算。
   - 保留计划批次切换激活/归档/删除/历史效率反推校准，以及按任意标准或自定义字段（`extra:<key>`）聚类的通用分类汇报看板（含 Markdown 大纲复制与 CSV 导出）。
6. **正交可编排总览驾驶舱与移动端 PWA**
   - 基于声明式 `WidgetQuerySpec + WidgetVisualOptions` 正交架构，支持 7 大工程实体及任意自定义字段（`extra:<key>`）多条件筛选与分组聚合。
   - 内置 **10 类**零重型依赖可视化组件：数据指标块（`kpi_card`）、环形仪表盘（`gauge_ring`）、进度条组（`progress_bar`）、柱状/条形图（`bar_chart`）、饼/环状图（`pie_donut`）、折线/面积图（`trend_line`）、甘特时间轴（`gantt_timeline`）、**序时进度警戒线（`schedule_curve`，计划/实际/时间警戒线三轨双口径对比）**、预警列表（`alert_feed`）与汇总明细表（`summary_table`），并配套所见即所得卡片工作室、移动端专属首屏驾驶舱与 PWA `manifest.json`。
7. **统一提醒、项目日报、卡点追踪与内置定时调度**
   - 统一聚合合同、保函、许可、决议待办与里程碑 **5 大类到期提醒**；内置标段每日速报、未报标段识别、单元问题卡点闭环与五段式项目日报简讯（集成于「现场执行」`/p/:projectId/progress`，兼容 `/daily` 重定向）。
   - 内置原生 Node 心跳定时任务调度中心，按北京时间支持 `daily`/`workdays`/`weekly`/`monthly`/`once` 周期幂等执行到期提醒、日报简讯、催报、无头只读 AI 巡检与外部同步 **5 类任务**。
8. **通用型工程 AI 助手 2.0 与安全边界护栏**
   - 全局悬浮对话抽屉集成 **15 大只读查数 Tool 与 11 大两段式草稿 Tool**（覆盖清单字典 `list_boq_catalog`、跨表集合统计 `analyze_units_by_boq`（`includeAny`/`includeAll`/`exclude`/`only` 三口径与共现诊断）、对话内 UTF-8 BOM CSV 旁路导出 `export_dataset_csv`、Markdown 表格一键复制 TSV、施工规划草案、附件识别三态核对、文档起草直达签章工坊、日报/卡点/定时任务/问手册/反馈工单等），未接入外部模型密钥时自动切换本地规则引擎兜底。
   - 内置 **工具编排护栏加固**（默认 `8` 轮上限且达上限强制无 `tools` 兜底总结、`<tool_call>`/`<tool_calls:...>` 裸协议标签清洗与重试、`serializeToolOutput` 安全合法 JSON 预算裁剪、多会话 `sessionSwitchSeq` 防竞态与云端大 CSV 自动归档）、**AI 安全边界护栏 2.0**（提示词注入/越狱/系统命令/离题预拦截、滑动窗口限流与 SSRF 外发防护）及两层 Agent 配置中心（系统管理 `/system-admin?tab=agent` + 项目设置级业务开关）。
9. **开放 Agent API 生态、外部同步、深色主题与内置手册/反馈闭环**
   - 开放标准化 `/api/agent/v1/*` 接口与多租户 API Key（仅存 `SHA-256` 哈希、标段作用域、限流、调用监控看板、**只读分析/导出 POST 白名单** `POST /analytics/units` 与 `POST /export/units.csv`，其余写/删接口保持 403 物理熔断）；提供 **`GET /api/agent/v1/docs`** 自描述规范接口与颁发后 **「一键复制 Agent 接入文档 (Markdown)」**。
   - 提供**全站深色主题（M3 Dark）**（`html[data-theme="dark"]` + `color-scheme: dark;`，顶栏一键切换并持久化 `localStorage.pmp_theme`、防首屏闪烁，全面适配原生表单控件与可视化图表对比度）。
   - 提供通用外部云表格 / WPS AirScript / Webhook 同步连接器（Token `AES-256-GCM` 加密、SSRF 拦截、`mockRows` 试算与标段隔离）、默认关闭的 Open-Meteo 天气适配器（30 分钟缓存 + 离线自动回退）及外部扩展应用插槽 `passContext` 上下文透传。
   - 内置 **10 章 RBAC 权限感知交互式使用手册** 与 `FB-` 用户反馈/Issue 工单闭环；所有第三方凭据（飞书/OIDC/S3/Webhook/AI）均在后台可视化配置并通过 `AES-256-GCM` 加密存库。

---

## 仓库架构与目录结构

平台采用前后端同源单端口一体架构：由 `@pmp/server`（Fastify）统一提供 `/api/v1/*` 接口及 `@pmp/web`（Vue 3 SPA）生产静态资源托管，无跨域配置负担。

```text
PM-Platform/
├── packages/
│   └── shared/                 # @pmp/shared：共享类型、Zod 看板与工具校验 Schema、结算/完工纯函数
├── apps/
│   ├── server/                 # @pmp/server：Fastify 后端、41 张表双驱动迁移、三层 RBAC、规划/签章/调度/外部同步/开放 API 与 AI 工具
│   └── web/                    # @pmp/web：Vue 3 + Vite 前端、10 类看板、签章工坊、施工规划、手册反馈与双层配置中心
├── samples/
│   └── demo-project/           # 通用脱敏教学示例 Excel 样板包（4 份标准 .xlsx + 使用手册）
├── tools/
│   ├── generate-demo-samples.ts# 一键生成/刷新 samples/demo-project/ 示例表格脚本
│   └── importers/              # 独立离线 Excel 批量数据导入工具
├── deploy/                     # Caddyfile 与 Nginx 生产反向代理配置示例
├── docs/                       # 架构部署、外部资源接入与 Excel 动态导入说明
├── wiki/                       # 按 llm-wiki 规范沉淀的需求基线、架构专题与追加式开发日志
├── Dockerfile                  # 多阶段构建生产镜像
└── docker-compose.yml          # PostgreSQL 16 + 应用主服务一键编排
```

---

## 快速开始

### 环境要求
- **Node.js**：`>= 22.0.0`（开发使用原生 `node:sqlite` 时推荐使用 **Node.js 24+**）
- **Docker**（可选）：生产环境推荐使用 Docker + Docker Compose v2

### 方式 A：本地生产同源一键体验（零配置直跑）

```bash
# 1. 安装依赖
npm install

# 2. 构建共享包、前端静态产物与后端服务
npm run build

# 3. 启动同源一体化服务（默认监听 3000 端口，自动初始化 SQLite 与 ./data 目录）
npm start
```

启动后在浏览器访问 `http://127.0.0.1:3000/` 即可进入初始化向导。

### 方式 B：前后端分离热更新开发联调

```bash
# 终端 1：启动后端 API 服务（默认 3000 端口）
npm run dev:server

# 终端 2：启动 Vite 前端开发服务（5173 端口，自动将 /api 代理至 http://127.0.0.1:3000）
npm run dev:web
```

开发联调时访问 `http://127.0.0.1:5173/`。

### 方式 C：Docker Compose 生产一键部署

```bash
# 建议先在环境变量或 .env 中设置强密码 POSTGRES_PASSWORD 与 APP_MASTER_KEY
export POSTGRES_PASSWORD="请替换为强随机密码"
docker compose up -d --build
```

- 默认通过宿主 `3000` 端口对外提供服务（可通过 `PORT` 环境变量覆盖），上传附件与加密主密钥挂载在 `./data`，PostgreSQL 数据保存在命名卷 `pg_data`。
- 如需配置 HTTPS 与域名接入，请参阅 [deploy/Caddyfile.example](deploy/Caddyfile.example) 与 [deploy/nginx.conf.example](deploy/nginx.conf.example)。

---

## 首次使用与教学示例项目

1. **完成系统初始化**：空库首次访问首页会自动引导进入 `/setup` 向导，设置平台名称并创建首位超级管理员账号。
2. **一键加载脱敏教学示例项目（推荐体验方式）**：登录进入「项目门户」后，点击 **「加载教学示例」**，即可秒级创建通用脱敏示范工程 `DEMO-2026-01`（完整覆盖 3 个标段、10 项工程量清单、12 个作业区段、2 套总览驾驶舱视图含序时进度曲线、9 类全过程台账、2 笔月度结算、文档签章 2.0 演示件与 `VER-` 防伪核验码、S01/S02 WBS 基准计划、日报卡点、定时巡检任务、照片水印预配、自定义角色与反馈工单；存量旧库可点击「补齐示例数据」幂等升级）。
3. **手工体验动态导入流程**：也可空白新建项目后，使用 [samples/demo-project/](samples/demo-project/README.md) 随仓附带的 4 份通用脱敏 `.xlsx` 样板文件逐一导入；运行 `npm run demo:samples` 可随时重新生成样板文件。

---

## 环境变量说明

所有环境变量均提供开箱即用默认值，完整模板见 [.env.example](.env.example)：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | HTTP 服务监听端口 |
| `HOST` | `0.0.0.0` | HTTP 服务绑定地址 |
| `NODE_ENV` | `development` | 运行环境（`development` / `production`） |
| `DB_DIALECT` | `sqlite` | 数据库驱动：`sqlite`（默认零配置）或 `postgres` |
| `SQLITE_PATH` | `./data/pmp.db` | SQLite 数据库文件路径（仅 `sqlite` 模式生效） |
| `DATABASE_URL` | — | PostgreSQL 连接串（`postgres` 模式必填） |
| `DATA_DIR` | `./data` | 本地运行时目录，未配置 `APP_MASTER_KEY` 时自动生成持久化 `.master.key` |
| `APP_MASTER_KEY` | — | 外部密钥加密主密钥（建议生产环境显式注入强随机串） |
| `SESSION_SECRET` | — | 会话签名密钥（未设置时自动基于持久化主密钥派生） |
| `TZ` | `Asia/Shanghai` | 运行时区锁定 |
| `ALLOW_PRIVATE_WEBHOOKS` | — | 设为 `1` 时允许外发 Webhook/同步连接器访问私网地址（默认拦截，防 SSRF） |
| `POSTGRES_PASSWORD` | `pmp_change_me` | 仅 `docker-compose.yml` 使用的 PostgreSQL 密码（**生产必改**） |

---

## 质量校验与自动化测试

```bash
# 全仓 Monorepo 类型检查（@pmp/shared + @pmp/server + @pmp/web vue-tsc）
npm run typecheck

# 生产全量构建
npm run build

# 运行全链路自动化集成测试（42 项平台场景 + 14 大类开放 Agent API 验收测试，含 Test 16 零硬编码静态扫描门禁）
npm test
```

---

## 版本演进与质量红线

| 版本 | 里程碑摘要 |
|---|---|
| `v0.1.0` | 解耦底座、多项目动态字段、9 类可编排看板、AI 助手 v1 与 Docker 部署 |
| `v0.2.0` | 文档签章 v1、AI 安全护栏 2.0、现场照片水印、结算逐项核验、变更测算与移动端 PWA |
| `v0.3.0` | 文档签章 2.0（可视化盖章工坊/骑缝章 PDF/PIN/防伪核验）、统一 5 类提醒、日报卡点与内置定时调度 |
| `v0.4.0` | 开放 Agent API（`/api/agent/v1/*`）、多租户 API Key 监控、一图一档、三层精细权限与内置手册/反馈闭环 |
| `v0.5.0` | 通用施工规划引擎 v1、第 10 类序时进度警戒线组件、插件化天气、外部云表格/Webhook 同步与外链上下文透传 |
| **`v0.6.0`** | Agent 驱动通用施工规划中心（7 套内置 Skill 存档与恢复、4 类方法显性参数、确定性 CPM 引擎、通用就绪检查）+ Material Design 3（M3）浅色全局 UI 与信息架构规整 + 教学示例项目全模块补齐与一键升级 |
| **`v0.6.1`** | 全站浏览器可视化验收 7 项打磨修复（高 DPI 顶栏与表格防溢出、`<select>` 防折行、FAB 防遮挡、预警全中文与里程碑去重、横道图「今日」分层与业务区 Emoji 清零） |
| **`v0.7.0`** | AI Agent 编排护栏加固与 `<tool_call>` 清洗、跨表集合统计（三口径+共现诊断）与对话内 CSV/TSV 旁路导出、多会话防竞态修复、外部 Agent 只读 POST 白名单与 `GET /docs` 自描述文档、全站深色主题（`color-scheme: dark`）与硬编码色值清理 |
| **`v0.8.0`** | 开放外部 Agent API 六大能力域 SSOT 注册表（单轨跟随主版本）、`GET /api/version` 与 `GET /manifest`、`schemaHash` 与 4 版本响应头、严格参数校验与只读 `/docs` 精确裁剪、双源 CDC 与严格码点游标、富文本解包与脏问题清洗、天气三态高可用状态机、管理后台 SSOT 文档预览与旧版调用监控 |
| **`v0.8.1`** | 第三方外部 Agent 真实 HTTP 黑盒端到端联调验收修复：兼容无 body 的 `DELETE`/`POST` 携带 `Content-Type: application/json` 并统一非法 JSON 错误信封为 `400 VALIDATION_FAILED` |
| **`v0.8.2`** | 修复作业单元 Excel 导入未校验不存在 `sectionCode` 导致的脏数据静默入库，补齐逐行错误明细回显与非全标段留空标段 RBAC 拦截 |
| **`v0.8.3`** | AI 助手离线 `local_fallback` 新增跨表统计与旁路 CSV 导出卡片（`exports`）支持，并修复查询/导出语句误触进度草稿问题 |
| **`v0.8.4`** | 修复 AI 助手离线清单检索读取蛇形 `unit_price` 导致单价渲染为 `¥undefined` 的缺陷 |
| **`v0.8.5`** | 补充内置 `favicon.svg` 与合法 32×32 `favicon.ico` 图标资源及 manifest icons，消除浏览器首屏 404 控制台报错 |
| **`v0.8.6`** | 修复 AI 规划师首次生成缺 `method`/`planLevel` 枚举导致 Zod 静默回退，新增 `normalizeLlmPlanningDraft` 归一化与 `fallbackReason` 透传 |
| **`v0.8.7`** | AI 规划师 `agent-plan` 调用纳入 `ai_call_logs`（`scene="planning"`），补齐 `/api/v1/system/ai-stats` 监控与回退率统计 |
| **`v0.8.8`** | `analyze_units_by_boq`、`export_dataset_csv` 与离线助手新增 `uncompletedOnly` 未完工筛选，并补齐 `source="units"` 过滤一致性 |
| **`v0.8.9`** | `draft_dashboard_widget` 支持显式 `widgetType` / `orientation` 参数，修复「柱状图表」因单字 `表` 误匹配为 `summary_table` |
| **`v0.8.10`** | 工程规划页自动衔接项目级总控规划批次并在空态卡片提供一键切换按钮 |
| **`v0.8.11`** | 优化 `query_boq` 批量查询指引与 `list_doc_templates` 已发布（`is_active=1`）提示，完成第二轮 Agent 专项验收闭环 |
| **`v0.8.12`** | AI 规划师 `max_tokens` 由 `2400` 提升至 `4096`，补充精简输出硬约束并在长度截断时以 `6144` 自动精简重试 1 次 |
| **`v0.8.13`** | 项目级规划 `apply-draft` 优先落库至施工标段（避开监理标段 `J01`），`PlanningView` 自动展示跨标段现有批次 |
| **`v0.8.14`** | 开放 API `analytics/units`、`analytics/export` 与 legacy `export/units.csv` 同步支持 `uncompletedOnly` 未完工筛选 |
| **`v0.8.15`** | 开放 API 进度更新默认禁止阶段回退（`400 INVALID_TRANSITION`），仅显式 `allowRollback=true` 放行并记强审计 |
| **`v0.8.16`** | 安全修复：禁止单标段 API Key 省略标段越权写/改全项目公共台账（`section_id=NULL`），统一支持 `sectionCode` |
| **`v0.8.17`** | 开放 API 7 大高频写接口支持可选 `Idempotency-Key` 24h 幂等去重与 `409 IDEMPOTENCY_CONFLICT` 检测 |
| **`v0.8.18`** | `GET /api/v1/projects/:projectId/api-stats` 改用 SQL 全量聚合突破 `LIMIT 200` 截断并排除已过期密钥 |
| **`v0.8.19`** | **「开放 API 与监控」与成员列表展示可读标段名称及橙色「已过期」徽标，完成第三轮全覆盖验收闭环** |

本项目遵循严格 **SemVer 2.0.0** 与**零硬编码通用性硬约束**（核心源码严禁出现硬编码密钥、个人路径、个人邮箱及私有云域名，由 `platform.test.ts` Test 16 自动化静态门禁持续验收），详情参见 [CONTRIBUTING.md](CONTRIBUTING.md)、[wiki/topics/roadmap.md](wiki/topics/roadmap.md) 与 [CHANGELOG.md](CHANGELOG.md)。

---

## 文档、安全与开源协议

- 架构与部署手册：[docs/architecture-and-deployment.md](docs/architecture-and-deployment.md)
- 外部资源与 Agent 接入指南：[docs/external-integrations.md](docs/external-integrations.md)
- Excel 动态模板与导入说明：[docs/excel-import-guide.md](docs/excel-import-guide.md)
- 教学示例 Excel 样板说明：[samples/demo-project/README.md](samples/demo-project/README.md)
- LLM-Wiki 工程知识库与演进日志：[wiki/index.md](wiki/index.md) · [wiki/log.md](wiki/log.md)
- 更新日志与贡献指南：[CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md)
- 安全架构与漏洞反馈：[SECURITY.md](SECURITY.md)
- 开源许可：[MIT License](LICENSE)
