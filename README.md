# 通用型工程项目管理平台 (PM-Platform)

> 零外部依赖开箱即用 · 支持空白状态多项目新建与隔离 · 动态工程清单字段配置 · 可编排智能总览看板 · Docker 一键独立部署

## 核心特性

- **零外部依赖开箱即用**：内置本地账号密码鉴权、本地持久化存储与首次启动初始化向导（Setup Wizard），开发模式基于 Node.js 24 原生 `node:sqlite` 零配置直跑，生产模式通过 Docker Compose + PostgreSQL 16 一键部署。
- **原生多项目与两级隔离**：所有业务数据严格按 `project_id` 隔离，支持在空白状态下通过 4 步向导新建任意项目，并落实「项目角色 RBAC + 标段级范围 `section_scopes`」服务端双重权限隔离。
- **动态工程模型与智能 Excel 导入**：作业单元称呼与自定义属性、清单字典扩展字段均可按项目动态配置；支持按项目配置实时生成 `.xlsx` 示例模板，并支持上传任意现成 Excel 进行智能表头列映射与一键新增字段。
- **全过程工程管控闭环**：覆盖项目总览、单元与清单查询（含全屏图纸查看器与批量 ZIP 导出）、11 类可配置登记台账（含工程变更与监理记录）、里程碑矩阵、施工进度与影像画廊、月度结算（服务端按项目可配置比例重算防重入账）及通用 A4 通知书打印。
- **可编排总览与 Agent 智能布局**：内置 8 类预设工程可视化组件（指标块、进度条、柱状图、环状图、折线图、甘特图、预警列表、汇总表），支持手动拖拽调优及自然语言 Agent 一键生成/重排视图（支持接入 OpenAI 兼容网关或零依赖本地兜底）。
- **外部资源加密配置中心**：飞书 OAuth、通用 OIDC、S3/OSS/COS 对象存储、多渠道 Webhook、AI 网关及外部扩展应用插槽均在后台可视化按需配置，敏感凭据以 AES-256-GCM 加密存库。

## 快速开始

```bash
# 1. 安装依赖（Node.js >= 22，推荐 Node 24+）
npm install

# 2. 启动开发服务（默认 SQLite 零配置直跑）
npm run dev

# 3. 运行类型检查、全量构建与自动化测试
npm run typecheck
npm run build
npm test
```

## 教学示例项目与快速体验

为降低本地试用与测试成本，仓库内置了一套完全通用、无地域性信息的脱敏教学示例项目（`DEMO-2026-01`）：

- **一键加载**：登录后在「工程项目门户」点击 **「📘 一键加载教学示例项目」**，即可秒级生成包含 3 个标段、10 项清单、12 个作业区段、多套总览视图、9 类台账（含 A4 通知书）与月度结算记录的完整工程项目。
- **手工导入样板包**：[samples/demo-project/README.md](samples/demo-project/README.md) 随仓附带 4 份标准 `.xlsx` 教学样板文件（清单字典、作业区段、单元工程量明细、月度结算核验明细），也可随时运行 `npm run demo:samples` 重新生成。

## 文档与知识库

- 架构与部署手册：[docs/architecture-and-deployment.md](docs/architecture-and-deployment.md)
- 外部资源接入指南：[docs/external-integrations.md](docs/external-integrations.md)
- Excel 动态导入说明：[docs/excel-import-guide.md](docs/excel-import-guide.md)
- LLM-Wiki 工程知识库与开发日志：[wiki/index.md](wiki/index.md) · [wiki/log.md](wiki/log.md)

## 开源协议

[MIT License](LICENSE)
