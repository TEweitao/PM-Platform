# 外部资源加密配置中心专题

> 相关链接：[index.md](../index.md) · [architecture.md](architecture.md)

## 1. 安全机制
- 加密算法：AES-256-GCM（密文格式 `v1:<iv>:<tag>:<cipher>`）。
- 脱敏防覆盖：前台仅返回 `xxx****xxxx` 掩码；提交保存时若检测到掩码或空串，自动保留数据库原有真实密钥不被覆盖。
- 主密钥来源：优先 `APP_MASTER_KEY` / `SESSION_SECRET` 环境变量，未设时自动在 `DATA_DIR/.master.key` 生成持久化随机密钥。

## 2. 五大配置域 + 两层 Agent 配置中心
- `brand` / `auth` / `storage` / `notify` / `ai` 存于 `system_configs`；其中 `ai` 配置域拆分为独立的系统级 **「Agent 配置中心」**（`/agent-config`），支持主模型、多模态识图模型与看板编排模型三密钥加密路由、运行护栏（强制两段式与敏感写保护）及调用监控审计。
- 项目级配置存放于 `projects.settings_json.agent`，控制各项目独立开放的查数工具、可起草类型、项目提示词与快捷提问芯片。
- `external_apps` 独立表管理第三方子系统挂载（支持按项目灵活挂载第三方外部扩展子系统）。
