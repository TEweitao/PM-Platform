/**
 * @module tools/generate-demo-samples
 * @description 教学示例 Excel 表格生成器：直接复用服务端 getDemoDataset() 同源数据，
 * 生成 4 份可直接在前端导入或核验的标准 .xlsx 文件到 samples/demo-project/ 目录。
 */

import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { getDemoDataset } from '../apps/server/src/modules/demo.js';

function writeSheetFile(outPath: string, sheetName: string, rows: Array<Record<string, unknown>>) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  XLSX.writeFile(wb, outPath);
}

function main() {
  const ds = getDemoDataset();
  const outDir = path.resolve(process.cwd(), 'samples', 'demo-project');
  fs.mkdirSync(outDir, { recursive: true });

  // 1. 清单字典示例（含项目自定义扩展列：推荐材质/标准、供货方式）
  const boqRows = ds.boqItems.map((b) => ({
    清单编码: b.code,
    '专业/分部类别': b.category,
    清单项名称: b.name,
    规格特征: b.spec,
    单位: b.unit,
    '审定单价(元)': b.unitPrice,
    '推荐材质/标准': b.std_material,
    供货方式: b.supply_mode,
  }));
  writeSheetFile(path.join(outDir, '01_清单字典示例.xlsx'), '工程量清单字典', boqRows);

  // 2. 作业区段示例（含项目自定义扩展列：施工片区、涉及管线迁改、作业风险等级）
  const unitRows = ds.units.map((u) => ({
    作业区段编码: u.code,
    作业区段名称: u.name,
    所属标段编码: u.sectionCode,
    所属区域: u.region,
    图纸号: u.drawingNo,
    计划开始日期: ds.offsetDate(u.start),
    计划完成日期: ds.offsetDate(u.end),
    施工片区: u.zone_area,
    涉及管线迁改: u.pipe_relocation,
    作业风险等级: u.risk_level,
  }));
  writeSheetFile(path.join(outDir, '02_作业区段示例.xlsx'), '作业区段导入', unitRows);

  // 3. 单元工程量明细示例
  const unitQtyRows: Array<Record<string, unknown>> = [];
  const priceMap = new Map(ds.boqItems.map((b) => [b.code, b.unitPrice]));
  for (const u of ds.units) {
    for (const [bCode, qty] of Object.entries(u.qty)) {
      unitQtyRows.push({
        作业区段编码: u.code,
        清单编码: bCode,
        工程数量: qty,
        '单价(元,留空取清单价)': priceMap.get(bCode) ?? '',
      });
    }
  }
  writeSheetFile(path.join(outDir, '03_单元工程量明细示例.xlsx'), '单元工程量明细', unitQtyRows);

  // 4. 月度结算核验示例（针对 S02 两个已验收未结算区段 ZN-B04、ZN-B05，可直接上传月结核验页面入账）
  const boqMap = new Map(ds.boqItems.map((b) => [b.code, b]));
  const settleRows: Array<Record<string, unknown>> = [];
  for (const u of ds.units.filter((x) => x.sectionCode === 'S02' && x.stage === '已验收')) {
    for (const [bCode, qty] of Object.entries(u.qty)) {
      const b = boqMap.get(bCode)!;
      settleRows.push({
        单元编码: u.code,
        清单编码: bCode,
        清单名称: b.name,
        规格: b.spec,
        单位: b.unit,
        单价: b.unitPrice,
        数量: qty,
      });
    }
  }
  writeSheetFile(path.join(outDir, '04_月度结算核验示例.xlsx'), 'S02月度结算明细', settleRows);

  console.log(`已生成 4 份教学示例表格至: ${outDir}`);
}

main();
