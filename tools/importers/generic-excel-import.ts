/**
 * @module tools/importers/generic-excel-import
 * @description 独立离线命令行工具：读取任意标准化工程 Excel 文件并调用平台 API 批量导入到指定项目。
 * 用法示例：
 *   npx tsx tools/importers/generic-excel-import.ts --base http://127.0.0.1:3000 --token <JWT> --project <ID> --target boq --file ./boq.xlsx
 */

import fs from 'node:fs';
import * as XLSX from 'xlsx';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i]?.replace(/^--/, '');
    const v = argv[i + 1];
    if (k && v) out[k] = v;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { base, token, project, target, file } = args;
  if (!base || !token || !project || !target || !file) {
    console.error('参数缺失，需要: --base --token --project --target(boq|units|unit_quantities) --file');
    process.exit(1);
  }
  const buf = fs.readFileSync(file);
  const wb = XLSX.read(buf, { type: 'buffer' });
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  if (!rows.length) {
    console.log('Excel 文件为空');
    return;
  }

  // 自动恒等映射表头：支持编码/名称/category/unit/unitPrice 等常用列名
  const headers = Object.keys(rows[0]);
  const columnMap: Record<string, string> = {};
  for (const h of headers) {
    if (/清单编码|code/i.test(h)) columnMap[h] = target === 'unit_quantities' ? 'boqCode' : 'code';
    else if (/单元编码|unitCode/i.test(h)) columnMap[h] = 'unitCode';
    else if (/名称|name/i.test(h)) columnMap[h] = 'name';
    else if (/类别|category/i.test(h)) columnMap[h] = 'category';
    else if (/规格|spec/i.test(h)) columnMap[h] = 'spec';
    else if (/单位|unit$/i.test(h)) columnMap[h] = 'unit';
    else if (/单价|unitPrice/i.test(h)) columnMap[h] = 'unitPrice';
    else if (/数量|quantity/i.test(h)) columnMap[h] = 'quantity';
    else if (/标段|sectionCode/i.test(h)) columnMap[h] = 'sectionCode';
  }

  const res = await fetch(`${base.replace(/\/$/, '')}/api/v1/projects/${project}/import/commit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ target, rows, columnMap }),
  });
  console.log(await res.json());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
