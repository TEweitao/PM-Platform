# 自定义文档模板与电子签章中心专题

> 相关链接：[index.md](../index.md) · [architecture.md](architecture.md) · [data-model.md](data-model.md)

## 1. 核心架构与格式支持
文档中心遵循 **「用户自带模板格式 + 规格字段自动装配 + 受控电子章压字嵌入」** 原则，底层零重型依赖，直接基于 `JSZip` + `xlsx` + 浏览器 Canvas 实现：
- **Word (`.docx`) 引擎**：自动对 `<w:p>` 内被 Word 样式拆分到多个 `<w:r><w:t>` 的 `{{...}}` 占位符执行跨 Run 合并归一化，100% 保留原有页眉红头、字体字号、合并单元格与边框；支持 `<w:tr>` 表格循环行（`{{#items}}...{{/items}}`）；电子章通过标准 DrawingML `<wp:anchor wrapNone>` **浮于文字上方**，不撑开落款行距。
- **Excel (`.xlsx`) 引擎**：读取 `xl/sharedStrings.xml` 与工作表单元格坐标，支持 `{{#items}}` 行克隆与自动向下顺移后续 `<row>`、单元格坐标、`<mergeCells>` 及 `<dimension>`，保留原单元格样式索引 `s`；电子章写入 `xl/drawings/drawing*.xml` `<xdr:oneCellAnchor>` 浮盖在对应盖章格上方。
- **HTML / A4 引擎**：防 XSS 全局 HTML 转义替换、支持循环块与 `.doc-seal-anchor` 红章压字定位，适配浏览器端打印与另存 PDF（方案 A）。

## 2. 规格字段字典与人民币中文大写
- 支持上下文变量路径：`project.*`、`section.*`、`unit.*`、`unit.extra.<key>`（项目自定义扩展字段）、`ledger.*`、`settlement.*` 及明细循环字段。
- `packages/shared/src/formulas.ts` 内置 `toChineseCurrency` 与 `formatChineseDate`，自动派生 `amount_cn` 人民币大写及中文日期。

## 3. 电子章工坊与权限/审计护栏
- **前端 Canvas 处理（`seal-canvas.ts`）**：支持白底/浅灰扫描红章一键抠除背景转为透明通道 PNG，并支持矢量绘制标准圆形五角星章与椭圆形工程专用章。
- **三层安全控制**：
  1. 印章图片存入受控对象存储（无公开匿名直链），预览需鉴权；
  2. 绑定项目角色授权列表 `allowed_roles_json`，越权用章服务端强制拦截返回 `403 FORBIDDEN_SEAL`；
  3. 每次成文计算产物 `SHA-256` 摘要并落库 `doc_generations`、`attachments` 与 `audit_logs`（`DOC_GENERATE_WITH_SEAL`）。
