# 安全策略 (Security Policy)

## 安全设计原则

**PM-Platform** 在设计上高度重视多项目工程数据与外部集成凭据的安全性，内置以下核心防护机制：

1. **外部凭据强加密存储**
   - 配置中心内所有敏感密钥（AI 网关 API Key、对象存储 SecretKey、OAuth ClientSecret、Webhook 密钥等）均采用 `AES-256-GCM` 加密后存入数据库，密文格式为 `v1:<iv>:<tag>:<cipher>`。
   - 后台接口仅向前端回传脱敏掩码（`xxx****xxxx`），保存配置时若识别到未变更的掩码或空字符串，自动保留数据库原有密文防止误覆盖。
2. **多项目与标段级双重权限隔离**
   - 全部核心查询、统计看板聚合、AI Tool 查数及业务落库均在服务端按 `project_id`、项目角色 RBAC 及标段级范围 `section_scopes` 进行强制校验与数据裁剪。
3. **AI 写操作两段式护栏与 XSS 防护**
   - AI 助手默认启用强制两段式登记确认（大模型仅生成结构化草稿，最终落库经由 `/ai/commit` 独立接口完成二次参数校验与 10 分钟幂等去重）。
   - AI 回复与 Markdown 渲染器（`apps/web/src/utils/markdown.ts`）先对全部内容执行严格 HTML 转义，并限制链接协议仅允许 `http://`、`https://` 与站内相对路径，从源头阻断 XSS 注入。

## 生产部署安全检查清单

在将本平台部署至公网或企业生产环境前，请务必确认以下事项：

- **修改默认数据库密码**：部署 `docker-compose.yml` 前，必须将 `POSTGRES_PASSWORD` 替换为高强度随机密码（切勿使用示例默认值）。
- **保护并备份加密主密钥**：建议通过环境变量显式注入强随机 `APP_MASTER_KEY`；若使用自动生成的 `DATA_DIR/.master.key`，请将其纳入持久化卷备份并设置严格文件权限（丢失主密钥将导致已加密的外部资源凭据无法解密）。
- **启用 HTTPS**：通过 [deploy/Caddyfile.example](deploy/Caddyfile.example) 或 [deploy/nginx.conf.example](deploy/nginx.conf.example) 配置 TLS 反向代理，避免在明文 HTTP 下传输登录口令与会话 Cookie。
- **定期升级依赖**：关注 Node.js 与 npm 依赖安全公告，并及时应用更新。

## 漏洞上报

如果您在代码中发现了安全漏洞或潜在风险，请**不要直接在公开 Issue 中披露利用细节**，建议通过以下方式联系维护者：

- 前往 GitHub 仓库的 **Security -> Advisories** 提交私密安全报告（Private Vulnerability Reporting），或通过仓库主页公开联系方式与维护团队取得联系。
- 我们会在收到报告后尽快核实、评估影响并发布修复补丁。
