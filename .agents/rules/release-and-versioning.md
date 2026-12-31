---
trigger: always_on
---

# 仓库说明与版本号更新标准（每次更新必执行）

每次对本仓库进行代码迭代、功能新增、缺陷修复或可视化验收闭环后，**必须**按以下 5 步标准同步更新仓库说明与版本号，不得遗漏：

1. **版本号判定（SemVer 2.0.0 · 方案 A）**
   - 1.0.0 正式版前采用 `0.x.y` 规则：
   - **新增功能 / 新模块**：升级次版本号至 `0.(x+1).0`（例如 `0.6.1` → `0.7.0`）。
   - **现有功能优化、增强、文档/交互打磨或验收修复**：递增修订号至 `0.x.(y+1)`（例如 `0.7.0` → `0.7.1`）。

2. **同步全部版本号清单文件（5 处保持完全一致）**
   - `package.json`（`version`）
   - `packages/shared/package.json`（`version`）
   - `apps/server/package.json`（`version` 与 `@pmp/shared` 依赖版本）
   - `apps/web/package.json`（`version` 与 `@pmp/shared` 依赖版本）
   - `package-lock.json`（根 `version`、`packages[""]`、`packages["apps/server"]`、`packages["apps/web"]`、`packages["packages/shared"]` 及其 `@pmp/shared` 依赖版本）

3. **同步仓库说明、更新日志与工程知识库**
   - `CHANGELOG.md`：按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/) 新增对应 `## [vX.Y.Z] - YYYY-MM-DD` 节，逐条写明 `Added` / `Changed` / `Fixed`。
   - `README.md`：同步顶部版本徽章、「当前版本说明」小节及表格、底部「版本里程碑」汇总表。
   - `wiki/topics/roadmap.md`：更新「最后更新」日期、状态与演进表。
   - `wiki/index.md`：同步版本范围及能力计数（如表数量、工具数量）。
   - `wiki/log.md`：在顶部追加本次迭代/验收记录。
   - **按需同步专题文档**：涉及开放 API、外部资源集成、数据表结构或架构变化时，同步更新 `docs/external-integrations.md`、`docs/architecture-and-deployment.md` 及 `wiki/topics/*.md` 对应专题页。

4. **零硬编码与通用性硬约束**
   - `apps/` 与 `packages/` 核心源码严禁写入特定城市/区划、业主/施工单位名、项目编号、写死标段数或单一行业专有术语。
   - 所有新增数据表与接口必须兼容 SQLite / PostgreSQL 双驱动，并落实 `project_id` + RBAC + `sectionScopes` 标段隔离。

5. **自动化与可视化验收门禁**
   - 依次通过：`npm run typecheck`、`npm run build`、`npm test`（含 Test 16 零硬编码静态扫描门禁）。
   - 涉及前端 UI、主题、弹窗、抽屉或交互流程变更时，使用隔离端口与临时 `DATA_DIR`/`SQLITE_PATH` 启动服务进行浏览器端到端可视化验收；验收完毕必须停止临时进程并删除临时目录，确保不污染工作区 `data/pmp.db`。
   - 若可视化验收发现并修复了代码缺陷，必须按第 1~3 步递增修订号并记录复测结论。
