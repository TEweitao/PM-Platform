/**
 * @module tools/importers/legacy-signal-adapter
 * @description 可选的独立离线样板适配器（不参与平台主构建，仅用于将历史项目导出 JSON 转为通用平台标准 Excel 导入包，验证通用模型承载力）。
 */

import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';

/**
 * 将历史导出的 meta.json / items.json 转换为通用平台标准导入工作簿 (.xlsx)
 */
export function convertLegacyJsonToWorkbook(sourceDir: string, outFile: string): void {
  const metaPath = path.join(sourceDir, 'meta.json');
  const itemsPath = path.join(sourceDir, 'items.json');
  if (!fs.existsSync(metaPath) || !fs.existsSync(itemsPath)) {
    throw new Error(`未在 ${sourceDir} 找到 meta.json 与 items.json`);
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
    records?: Array<Record<string, unknown>>;
  };
  const items = JSON.parse(fs.readFileSync(itemsPath, 'utf8')) as Array<Record<string, unknown>>;

  const wb = XLSX.utils.book_new();
  const unitRows = (meta.records || []).map((r) => ({
    编码: r.code ?? '',
    名称: r.name ?? '',
    所属标段编码: r.seg ?? '',
    所属区域: r.area ?? '',
    图纸号: r.drawingNo ?? '',
    估算金额: r.amount ?? 0,
  }));
  const boqRows = items.map((it) => ({
    清单编码: it.code ?? it.id ?? '',
    专业类别: it.category ?? '通用',
    清单项名称: it.name ?? '',
    规格特征: it.spec ?? '',
    单位: it.unit ?? '项',
    审定单价: it.price ?? 0,
  }));

  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(unitRows), '作业单元');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(boqRows), '工程量清单');
  XLSX.writeFile(wb, outFile);
}

if (process.argv[2] && process.argv[3]) {
  convertLegacyJsonToWorkbook(process.argv[2], process.argv[3]);
  console.log(`已转换输出至 ${process.argv[3]}`);
}
