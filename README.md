# 通用型工程项目管理平台 (PM-Platform)

> 零外部依赖开箱即用 · 原生多项目与标段隔离 · 动态工程清单字段配置 · 正交可编排智能总览看板 · 全平台 AI 查数与两段式登记助手 · Docker 一键独立部署

[![Version: v0.2.0](https://img.shields.io/badge/Version-v0.2.0-orange.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22%20(推荐%2024%2B)-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x%20Monorepo-3178C6.svg)](tsconfig.base.json)

PM-Platform 是一套前后端同源一体、完全解耦的通用型工程项目管理平台。无论是市政、房建、机电、信息化改造还是多标段代建工程，均可在空白状态下直接新建项目并自定义作业单元称呼、属性字段与工程量清单（BOQ）结构，结合可编排驾驶舱与 Agent 辅助能力实现工程全生命周期数字化管控。

## 当前版本说明（v0.2.0）

**v0.2.0** 正式收口自定义文档模板与电子签章 v1，并合入安全护栏、现场水印、月结核验与移动端驾驶舱等一线通用能力（详见 [版本路线图](wiki/topics/roadmap.md)）：

| 维度 | v0.2.0 已交付能力 | 后续演进方向 |
|---|---|---|
| **基础底座与安全** | SQLite 零配置直跑 / PostgreSQL 16 + Docker Compose 部署、Setup Wizard、RBAC + 标段隔离、**AI 安全护栏 2.0 与 SSRF 防护**、**零硬编码自动化门禁** | 开放 Agent API / 多租户 API Key 与三层精细权限（`v0.4.0`） |
| **工程业务** | 动态作业单元/BOQ 字段、智能 Excel 映射与**批量多编号筛选/双表导出**、9 类台账（含**附件与变更造价自动测算**）、监理三档与多标段联合通知、**现场照片工程水印中心**、**月度结算逐项核验**、**文档模板与电子签章 v1** | 文档签章 2.0、定时任务与项目日报（`v0.3.0`）、通用施工规划引擎（`v0.5.0`） |
| **驾驶舱与 AI** | 9 类正交可编排组件、**移动端专属首屏驾驶舱与 PWA**、全平台 AI 查数与两段式登记助手、两层 Agent 与加密配置中心 | 内置用户手册检索与问题反馈工单闭环（`v0.4.0`） |

---

## 核心能力全景

1. **零外部依赖开箱即用**
   - 内置本地账号密码鉴权、本地磁盘持久化存储与首次启动初始化向导（`/setup`）。
   - 开发与轻量单机场景基于 Node.js 原生 `node:sqlite` 零配置直跑；生产环境通过 Docker Compose + PostgreSQL 16 一键独立部署。
2. **原生多项目与两级权限隔离**
   - 全业务表严格按 `project_id` 隔离，支持在空白状态下通过 4 步新建向导创建任意工程项目。
   - 服务端落实「项目角色 RBAC + 标段级范围 `section_scopes`」双重隔离拦截，非授权标段数据与查询聚合自动裁剪。
3. **动态工程模型与智能 Excel 导入**
   - 支持按项目自定义作业单元称呼（如“标段/区段/点位/单体”）与扩展属性字段，以及工程量清单（BOQ）自定义扩展字段。
   - 支持根据项目当前字段实时导出标准 `.xlsx` 示例模板；同时支持上传任意现成造价/清单 Excel 进行智能表头列映射，并一键将未知列注册为项目扩展字段。
4. **全过程工程管控闭环**
   - 覆盖单元与清单查询（含全屏图纸查看器与按单元批量 ZIP 导出）、11 类可配置登记台账（含工程变更与监理记录）、里程碑矩阵、施工进度单向流转与影像画廊。
   - 内置月度结算（服务端按项目可配置比例自动重算并防重入账）、通用 A4 通知书打印及 100 分制跨表健康体检。
   - **自定义文档模板与电子签章中心**：支持自主导入 Word（`.docx`）、Excel（`.xlsx`）与 HTML/A4 模板并自动扫描字段映射，支持按规格字段及中文大写金额自动生成并加盖透明电子章（含一键抠白底与在线制章、角色用章授权与 `SHA-256` 审计留痕）。
5. **正交可编排总览驾驶舱（动态口径 × 多元视觉表达）**
   - 基于声明式 `WidgetQuerySpec + WidgetVisualOptions` 正交架构，支持 7 大工程实体及任意自定义字段（`extra:<key>`）多条件筛选与分组聚合。
   - 内置 **9 类**零重型依赖工程可视化组件：数据指标块（`kpi_card`）、环形仪表盘（`gauge_ring`）、进度条组（`progress_bar`）、柱状/条形图（`bar_chart`，支持横/纵向切换）、饼/环状图（`pie_donut`）、折线/面积图（`trend_line`）、甘特时间轴（`gantt_timeline`）、预警列表（`alert_feed`）与汇总明细表（`summary_table`）。
   - 提供所见即所得新建/编辑卡片工作室（`WidgetBuilderModal`），并支持通过自然语言 Agent 一键新建或重排整套看板视图。
6. **通用型工程 AI 助手与两层 Agent 配置中心**
   - **全局悬浮对话抽屉**：集成 6 大只读查数 Tool 与 5 大两段式登记草稿 Tool，支持作业单元模糊消歧按钮、图片端侧压缩与 PDF/文本附件识别三态核对框、`/ai/commit` 幂等防重落库、零依赖防 XSS Markdown 表格渲染及多会话持久保存；未接入外部模型密钥时自动切换本地规则引擎兜底。
   - **两层 Agent 配置中心**：系统级「Agent 配置中心」（`/agent-config`）支持主对话模型、多模态识图模型、看板编排模型三路由加密管理、运行护栏锁定与调用监控审计；项目级后台支持按项目独立开关查数/起草/识图工具与自定义提示词。
7. **外部资源 AES-256-GCM 加密配置中心**
   - 飞书企业应用 OAuth、通用 OIDC/OAuth2、S3/OSS/COS 对象存储（含读写探针）、飞书/钉钉/企微/HMAC-SHA256 Webhook 及外部扩展应用插槽均在后台可视化按需启停，所有密钥通过 `AES-256-GCM` 加密落库并脱敏防覆盖回显。

---

## 仓库架构与目录结构

平台采用前后端同源单端口一体架构：由 `@pmp/server`（Fastify）统一提供 `/api/v1/*` 接口及 `@pmp/web`（Vue 3 SPA）生产静态资源托管，无跨域配置负担。

```text
PM-Platform/
├── packages/
│   └── shared/                 # @pmp/shared：共享类型、Zod 看板与工具校验 Schema、结算/完工纯函数
├── apps/
│   ├── server/                 # @pmp/server：Fastify 后端、SQLite/PG 双驱动迁移、RBAC、AI 工具与模块路由
│   └── web/                    # @pmp/web：Vue 3 + Vite 前端、看板编排器、AI 悬浮助手与双层配置中心
├── samples/
│   └── demo-project/           # 通用脱敏教学示例 Excel 样板包（4 份标准 .xlsx + 使用手册）
├── tools/
│   ├── generate-demo-samples.ts# 一键生成/刷新 samples/demo-project/ 示例表格脚本
│   └── importers/              # 独立离线数据导入工具与旧库迁移适配器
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
2. **一键加载脱敏教学示例项目（推荐体验方式）**：登录进入「工程项目门户」后，点击 **「📘 一键加载教学示例项目」**，即可秒级创建通用脱敏示范工程 `DEMO-2026-01`（含 3 个标段、10 项工程量清单、12 个作业区段、2 套总览驾驶舱视图、9 类全过程台账含预警与 A4 通知书及 2 笔月度结算）。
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
| `POSTGRES_PASSWORD` | `pmp_change_me` | 仅 `docker-compose.yml` 使用的 PostgreSQL 密码（**生产必改**） |

---

## 质量校验与自动化测试

```bash
# 全仓 Monorepo 类型检查（@pmp/shared + @pmp/server + @pmp/web vue-tsc）
npm run typecheck

# 生产全量构建
npm run build

# 运行全链路自动化集成测试（11 项核心场景覆盖）
npm test
```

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
