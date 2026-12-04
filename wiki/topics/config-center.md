# 外部资源加密配置中心专题

> 相关链接：[index.md](../index.md) · [architecture.md](architecture.md)

## 1. 安全机制
- 加密算法：AES-256-GCM（密文格式 `v1:<iv>:<tag>:<cipher>`）。
- 脱敏防覆盖：前台仅返回 `xxx****xxxx` 掩码；提交保存时若检测到掩码或空串，自动保留数据库原有真实密钥不被覆盖。
- 主密钥来源：优先 `APP_MASTER_KEY` / `SESSION_SECRET` 环境变量，未设时自动在 `DATA_DIR/.master.key` 生成持久化随机密钥。

## 2. 五大配置域 + 外部扩展插槽
- `brand` / `auth` / `storage` / `notify` / `ai` 存于 `system_configs`；
- `external_apps` 独立表管理第三方子系统挂载（彻底取代原硬编码的路网入口与代理接口）。
