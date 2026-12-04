# LLM-Wiki 工程知识库维护规范 (SCHEMA)

本目录遵循 Karpathy **LLM-Wiki** 三层持久化知识库模式构建，作为本平台架构演进、技术决策与开发过程的权威记忆底座。

## 1. 目录结构与层级职责

```text
wiki/
├─ SCHEMA.md          # Layer 3：本规范文件（治理规则与工作流）
├─ index.md           # 知识总目录（每页一行摘要与链接，检索优先读取）
├─ log.md             # 只增不删（Append-Only）的时序开发日志
├─ raw/               # Layer 1：不可变原始需求、调研材料与决策记录
│  └─ requirements.md
└─ topics/            # Layer 2：持续精炼与互链的工程专题页
   ├─ architecture.md
   ├─ data-model.md
   ├─ config-center.md
   ├─ dashboard-agent.md
   └─ deployment.md
```

## 2. 维护约定

- **`raw/` 只读原则**：原始需求确认或外部参考材料归档于 `raw/` 后不得随意改写，新增需求应追加新节或新文件。
- **`topics/` 持续精炼**：随代码实现推进，更新各专题页中的接口契约、表结构与约束条件，并保持交叉链接准确，杜绝孤立页面。
- **`log.md` 追加格式**：每次里程碑完成、重要重构或问题排查后，必须在 `log.md` 顶部或末尾按以下可检索格式追加一条记录：
  ```markdown
  ## [YYYY-MM-DD] <ingest|milestone|refactor|lint> | <标题>
  - 变更要点...
  - 涉及专题页：`topics/xxx.md`
  - 验证结果：...
  ```
- **Lint 巡检**：阶段收尾时检查是否存在悬空链接、过时描述或与当前源码不一致的数据表/路由记录。
