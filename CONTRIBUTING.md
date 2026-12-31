# 贡献指南 (Contributing Guide)

感谢关注并参与 **PM-Platform** 开源工程！

## 开发约定

1. **分支与提交规范**：
   - 采用 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)：`feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:`。
   - 提交前请确保执行 `npm run typecheck`、`npm run build` 与 `npm test` 全部通过。
2. **代码简洁与注释规范**：
   - 优先复用 `packages/shared` 中的类型、校验器与业务口径纯函数，避免重复逻辑。
   - 所有源码采用规范简体中文注释（文件模块头说明、导出函数 JSDoc、关键业务/权限逻辑行内注释）。
3. **Wiki 与仓库说明同步机制**：
   - 任何架构调整、数据表结构变更、对外 API 变更或关键特性上线，需同步更新 `docs/` 对应文档、`wiki/topics/` 对应专题页、`wiki/index.md` 并向 `wiki/log.md` 追加记录。
4. **版本号规范与每次发版必做清单（SemVer 2.0.0 · 方案 A）**：
   - 1.0.0 发布前采用 `0.x.y` 规则管理版本迭代；
   - **新增功能或新模块**：升级次版本号至 `0.(x+1).0`（例如 `0.6.1` → `0.7.0`）；
   - **现有功能优化、增强或验收缺陷修复**：每次发版修订号递增 `0.x.(y+1)`（例如 `0.7.0` → `0.7.1`）；
   - **5 步发版同步清单（详见 `.agents/rules/release-and-versioning.md`）**：
     1. 同步 5 处版本清单：`package.json`、`packages/shared/package.json`、`apps/server/package.json`、`apps/web/package.json`、`package-lock.json`（含内部 `@pmp/shared` 依赖版本）；
     2. 更新 `CHANGELOG.md`（按 Keep a Changelog 逐条列明 `Added`/`Changed`/`Fixed`）；
     3. 更新 `README.md`（顶部版本徽章、当前版本说明表、版本里程碑表）；
     4. 更新 `wiki/topics/roadmap.md`、`wiki/index.md`、`wiki/log.md` 及涉及变更的专题文档（如 `docs/external-integrations.md`）；
     5. 执行 `npm run typecheck`、`npm run build`、`npm test`；涉及界面/主题/交互改动时在隔离临时库上完成浏览器可视化验收并清理临时实例。
5. **零硬编码与通用性硬约束（发版必检门禁）**：
   - **零特定项目/行业硬编码**：`apps/` 与 `packages/` 核心代码中严禁出现特定城市/区划、特定业主或施工单位名称、固定项目编号、写死标段数量，或单一细分行业专用术语。脱敏演示数据仅允许存于 `apps/server/src/modules/demo.ts`、`samples/` 与独立离线导入工具 `tools/importers/`。
   - **原生多项目与双级权限隔离**：所有新增业务表必须包含 `project_id` 强关联；所有读写接口、导出包、文档签发、水印配置、通知与对外能力必须严格执行 `project_id` 隔离 + 项目 RBAC + `section_scopes` 标段裁剪。
   - **外部依赖 100% 可插拔与零依赖兜底**：第三方认证、对象存储、AI 模型、消息通知、外部表格同步与天气源必须默认关闭、后台可视化配置、密钥 `AES-256-GCM` 加密落库；未配置任何外部服务时，平台仍可完整离线启动并通过全部测试。
   - **双驱动与共享契约一致**：所有新表 DDL 与 SQL 必须兼容 SQLite / PostgreSQL 双驱动；共享类型、校验 Schema 与纯计算函数统一收口至 `packages/shared`。
   - **发版前自动化验收门禁**：每次发版必须依次通过 `npm run typecheck`、`npm run build`、`npm test`（含端到端、越权拦截及自动化硬编码静态扫描门禁）。
6. **安全与解耦红线**：
   - 严禁将任何生产密钥、真实业务数据或特定行业的硬编码常量写入公共核心代码。
