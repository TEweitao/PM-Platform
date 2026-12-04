# 贡献指南 (Contributing Guide)

感谢关注并参与 **PM-Platform** 开源工程！

## 开发约定

1. **分支与提交规范**：
   - 采用 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)：`feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:`。
   - 提交前请确保执行 `npm run typecheck`、`npm run build` 与 `npm test` 全部通过。
2. **代码简洁与注释规范**：
   - 优先复用 `packages/shared` 中的类型、校验器与业务口径纯函数，避免重复逻辑。
   - 所有源码采用规范简体中文注释（文件模块头说明、导出函数 JSDoc、关键业务/权限逻辑行内注释）。
3. **Wiki 同步机制**：
   - 任何架构调整、数据表结构变更或关键特性上线，需同步更新 `wiki/topics/` 对应专题页、`wiki/index.md` 并向 `wiki/log.md` 追加记录。
4. **安全与解耦红线**：
   - 严禁将任何生产密钥、真实业务数据或特定行业的硬编码常量写入公共核心代码。
