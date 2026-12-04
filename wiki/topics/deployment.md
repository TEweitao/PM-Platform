# 部署与离线导入工具专题

> 相关链接：[index.md](../index.md) · [architecture.md](architecture.md)

## 1. 生产容器化编排
- `Dockerfile` 两阶段构建，最终产出单容器 `node:24-alpine` 镜像同源托管前端 `apps/web/dist` 与后端 `apps/server/dist`。
- `docker-compose.yml` 编排 `postgres:16-alpine` 与 `app` 容器，数据卷持久化 `/var/lib/postgresql/data` 与 `/app/data`。

## 2. 独立解耦工具 (`tools/importers/`)
- `generic-excel-import.ts`：通用 Excel CLI 导入脚本。
- `legacy-signal-adapter.ts`：可选离线脚本，仅用于把历史 JSON 转为通用平台 `.xlsx` 测试包，不进入主构建镜像。
