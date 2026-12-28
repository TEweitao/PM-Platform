/**
 * @module server/modules/doc-engine
 * @description 通用文档模板解析与渲染引擎：支持 Word(.docx)、Excel(.xlsx) 及 HTML/A4 三种格式，
 *              支持变量字典映射、明细行循环渲染、跨 Run 占位符归一化及浮于文字上方的电子签章嵌入。
 */

import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import type { DocFieldBinding, DocSealSlot, DocVariableItem, ProjectSettings } from '@pmp/shared';
import { formatChineseDate, round2, toChineseCurrency } from '@pmp/shared';

export interface ParsedTemplateResult {
  fields: DocFieldBinding[];
  sealSlots: DocSealSlot[];
}

export interface SealRenderAsset {
  sealId: string;
  name: string;
  png: Buffer;
  widthMm: number;
  heightMm: number;
}

const EMU_PER_MM = 36000;

/** XML 安全转义 */
export function escapeXml(val: unknown): string {
  const s = val == null ? '' : String(val);
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** HTML 安全转义（防 XSS） */
export function escapeHtml(val: unknown): string {
  const s = val == null ? '' : String(val);
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 从嵌套上下文对象按点分路径读取字段值（如 project.name / unit.extra.location_desc） */
export function getByPath(ctx: Record<string, unknown>, path: string): unknown {
  if (!path) return '';
  if (Object.prototype.hasOwnProperty.call(ctx, path)) return ctx[path];
  const parts = path.split('.');
  let cur: unknown = ctx;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return '';
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur ?? '';
}

/** 根据项目动态字段与业务实体构造规格变量字典 */
export function buildDocVariableCatalog(settings: ProjectSettings): DocVariableItem[] {
  const items: DocVariableItem[] = [
    { path: 'project.name', label: '项目名称', group: '项目与日期', sample: '示范工程项目' },
    { path: 'project.code', label: '项目编码', group: '项目与日期', sample: 'DEMO-2026-01' },
    { path: 'project.ownerOrg', label: '建设单位/发包人', group: '项目与日期' },
    { path: 'today', label: '当前日期 (YYYY-MM-DD)', group: '项目与日期', sample: '2026-12-08' },
    { path: 'today_cn', label: '当前中文日期', group: '项目与日期', sample: '2026年12月08日' },

    { path: 'section.code', label: `${settings.sectionLabel}编码`, group: `${settings.sectionLabel}信息` },
    { path: 'section.name', label: `${settings.sectionLabel}名称`, group: `${settings.sectionLabel}信息` },
    { path: 'section.contractor', label: '施工/承建单位', group: `${settings.sectionLabel}信息` },
    { path: 'section.pm_name', label: '项目经理', group: `${settings.sectionLabel}信息` },
    { path: 'section.pm_phone', label: '联系电话', group: `${settings.sectionLabel}信息` },
    { path: 'section.contract_amount', label: '合同金额(元)', group: `${settings.sectionLabel}信息` },
    { path: 'section.contract_amount_cn', label: '合同金额(人民币大写)', group: `${settings.sectionLabel}信息` },

    { path: 'unit.code', label: `${settings.unitLabel}编码`, group: `${settings.unitLabel}与清单` },
    { path: 'unit.name', label: `${settings.unitLabel}名称`, group: `${settings.unitLabel}与清单` },
    { path: 'unit.drawing_no', label: '图号', group: `${settings.unitLabel}与清单` },
    { path: 'unit.current_stage', label: '当前阶段', group: `${settings.unitLabel}与清单` },
    { path: 'unit.estimated_amount', label: '估算金额(元)', group: `${settings.unitLabel}与清单` },

    { path: 'ledger.record_no', label: '单据/通知编号', group: '台账与通知单据' },
    { path: 'ledger.title', label: '单据标题/主题', group: '台账与通知单据' },
    { path: 'ledger.status', label: '当前状态', group: '台账与通知单据' },
    { path: 'ledger.record_date', label: '签发/登记日期', group: '台账与通知单据' },
    { path: 'ledger.record_date_cn', label: '签发/登记中文日期', group: '台账与通知单据' },
    { path: 'ledger.due_date', label: '整改/办理期限', group: '台账与通知单据' },
    { path: 'ledger.amount', label: '涉及金额(元)', group: '台账与通知单据' },
    { path: 'ledger.amount_cn', label: '涉及金额(人民币大写)', group: '台账与通知单据' },
    { path: 'ledger.payload.noticeType', label: '文书标题类别', group: '台账与通知单据' },
    { path: 'ledger.payload.clauseNo', label: '依据条款编号', group: '台账与通知单据' },
    { path: 'ledger.payload.facts', label: '现场核查事实/变更原因', group: '台账与通知单据' },
    { path: 'ledger.payload.requirement', label: '整改及履约要求/审批意见', group: '台账与通知单据' },

    { path: 'settlement.month', label: '结算期次(月份)', group: '月度结算' },
    { path: 'settlement.settle_type', label: '结算类别', group: '月度结算' },
    { path: 'settlement.qty_amount', label: '核定工程量金额(元)', group: '月度结算' },
    { path: 'settlement.allowance', label: '其他调增/调减金额(元)', group: '月度结算' },
    { path: 'settlement.output_value', label: '本期核定产值(元)', group: '月度结算' },
    { path: 'settlement.payable_amount', label: '应付进度款(元)', group: '月度结算' },
    { path: 'settlement.advance_deduction', label: '预付款抵扣(元)', group: '月度结算' },
    { path: 'settlement.actual_pay', label: '本期实付金额(元)', group: '月度结算' },
    { path: 'settlement.actual_pay_cn', label: '本期实付(人民币大写)', group: '月度结算' },
    { path: 'settlement.remark', label: '结算备注', group: '月度结算' },

    { path: '_index', label: '明细序号（仅{{#items}}循环内）', group: '明细循环字段' },
    { path: 'boq_code', label: '清单编码（循环内）', group: '明细循环字段' },
    { path: 'boq_name', label: '项目/清单名称（循环内）', group: '明细循环字段' },
    { path: 'spec', label: '规格特征（循环内）', group: '明细循环字段' },
    { path: 'unit', label: '计量单位（循环内）', group: '明细循环字段' },
    { path: 'unit_price', label: '单价（循环内）', group: '明细循环字段' },
    { path: 'quantity', label: '数量（循环内）', group: '明细循环字段' },
    { path: 'amount', label: '合价金额（循环内）', group: '明细循环字段' },
  ];

  // 追加本项目自定义的作业单元扩展字段
  for (const uf of settings.unitFields || []) {
    items.push({
      path: `unit.extra.${uf.key}`,
      label: `${settings.unitLabel}·${uf.label}`,
      group: '项目自定义扩展字段',
    });
  }
  return items;
}

/** 根据扫描出的占位符，自动生成绑定建议与印章槽位 */
export function buildBindingsFromPlaceholders(
  rawTokens: Array<{ token: string; isLoopItem: boolean }>,
  settings: ProjectSettings,
): ParsedTemplateResult {
  const catalog = buildDocVariableCatalog(settings);
  const byPath = new Map(catalog.map((c) => [c.path, c]));
  const byLabel = new Map(catalog.map((c) => [c.label, c]));

  const fields: DocFieldBinding[] = [];
  const seenFields = new Set<string>();
  const sealSlots: DocSealSlot[] = [];
  const seenSeals = new Set<string>();

  const labelHints: Record<string, string> = {
    owner: '建设单位 / 发包人签章',
    supervisor: '监理单位签章',
    contractor: '施工单位签章',
    audit: '造价/审核机构签章',
  };

  for (const entry of rawTokens) {
    const raw = entry.token.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('/')) continue;

    // 识别电子章占位符 {{%seal:owner}} 或 {{seal:owner}}
    const sealMatch = /^%?seal:([a-zA-Z0-9_-]+)$/.exec(raw);
    if (sealMatch) {
      const code = sealMatch[1];
      if (!seenSeals.has(code)) {
        seenSeals.add(code);
        sealSlots.push({
          code,
          label: labelHints[code] || `电子章 (${code})`,
          widthMm: 42,
          heightMm: 42,
        });
      }
      continue;
    }

    if (seenFields.has(raw)) continue;
    seenFields.add(raw);

    const matched = byPath.get(raw) || byLabel.get(raw);
    fields.push({
      placeholder: raw,
      label: matched?.label || raw,
      sourcePath: matched ? matched.path : '',
      isLoopItem: entry.isLoopItem,
      required: false,
    });
  }

  return { fields, sealSlots };
}

/** 从一段纯文本中提取占位符并标注是否处于 {{#items}}...{{/items}} 循环块内 */
function extractTokensFromText(text: string): Array<{ token: string; isLoopItem: boolean }> {
  const result: Array<{ token: string; isLoopItem: boolean }> = [];
  let inLoop = false;
  const re = /\{\{\s*([^{}]+?)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const tok = m[1].trim();
    if (tok.startsWith('#')) {
      inLoop = true;
      continue;
    }
    if (tok.startsWith('/')) {
      inLoop = false;
      continue;
    }
    result.push({ token: tok, isLoopItem: inLoop });
  }
  return result;
}

/** 扁平化提取某上下文值对应的字符串（用于前端预填表单与模板渲染） */
export function resolveFieldValue(
  ctx: Record<string, unknown>,
  binding: DocFieldBinding,
  overrides?: Record<string, unknown>,
): string {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, binding.placeholder)) {
    const ov = overrides[binding.placeholder];
    return ov == null ? '' : String(ov);
  }
  const sourceVal = binding.sourcePath ? getByPath(ctx, binding.sourcePath) : getByPath(ctx, binding.placeholder);
  if (sourceVal !== '' && sourceVal !== undefined && sourceVal !== null) {
    return String(sourceVal);
  }
  return binding.defaultValue || '';
}

/* ========================================================================== *
 *                             1. HTML / A4 引擎                              *
 * ========================================================================== */

/** 解析 HTML 模板占位符与电子章槽位 */
export function parseHtmlTemplate(html: string, settings: ProjectSettings): ParsedTemplateResult {
  const tokens = extractTokensFromText(html);
  return buildBindingsFromPlaceholders(tokens, settings);
}

/** 渲染 HTML/A4 模板（防 XSS 转义 + 循环行展开 + 电子章压字锚点） */
export function renderHtmlTemplate(
  html: string,
  values: Record<string, unknown>,
  loops: Record<string, Record<string, unknown>[]>,
  seals: Record<string, SealRenderAsset>,
): string {
  // 1. 展开 {{#arrayKey}}...{{/arrayKey}} 循环块
  let out = html.replace(/\{\{#([a-zA-Z0-9_]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_m, key: string, inner: string) => {
    const rows = loops[key] || [];
    if (!rows.length) return '';
    return rows
      .map((row, idx) =>
        inner.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_im, tok: string) => {
          if (tok === '_index') return String(idx + 1);
          const v = Object.prototype.hasOwnProperty.call(row, tok) ? row[tok] : getByPath(row, tok);
          return escapeHtml(v ?? '');
        }),
      )
      .join('\n');
  });

  // 2. 替换印章与标量字段
  out = out.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, rawTok: string) => {
    const tok = rawTok.trim();
    const sealMatch = /^%?seal:([a-zA-Z0-9_-]+)$/.exec(tok);
    if (sealMatch) {
      const code = sealMatch[1];
      const asset = seals[code];
      if (!asset) return '';
      const b64 = asset.png.toString('base64');
      const wPx = Math.round(asset.widthMm * 3.78);
      const hPx = Math.round(asset.heightMm * 3.78);
      return `<span class="doc-seal-anchor" data-seal-code="${escapeHtml(code)}" title="${escapeHtml(asset.name)}"><img class="doc-seal-img" src="data:image/png;base64,${b64}" style="width:${wPx}px;height:${hPx}px;" alt="${escapeHtml(asset.name)}" /></span>`;
    }
    const v = Object.prototype.hasOwnProperty.call(values, tok) ? values[tok] : getByPath(values, tok);
    return escapeHtml(v ?? '').replace(/\n/g, '<br />');
  });

  return out;
}

/* ========================================================================== *
 *                             2. Word (.docx) 引擎                           *
 * ========================================================================== */

/** 解码常见 XML 实体以还原纯文本占位符 */
function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 合并同一段落 `<w:p>` 内被 Word 样式拆分到多个 `<w:r><w:t>` 的 `{{...}}` 占位符，
 * 保留首个 `<w:r>` 的格式属性（字体/字号/加粗），同时不破坏其余普通文本与已有图形。
 */
function normalizeDocxParagraph(pXml: string): string {
  const tMatches = [...pXml.matchAll(/<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>/g)];
  if (tMatches.length <= 1) return pXml;

  const pieces = tMatches.map((m) => decodeXmlEntities(m[1]));
  const combined = pieces.join('');
  if (!combined.includes('{{')) return pXml;

  // 若每个完整 {{...}} 都各自落在单个 <w:t> 中，无需跨节点拼接
  const singleValid = pieces.every((txt) => {
    const opens = (txt.match(/\{\{/g) || []).length;
    const closes = (txt.match(/\}\}/g) || []).length;
    return opens === closes;
  });
  if (singleValid) return pXml;

  // 计算每个 <w:t> 在整段字符串中的偏移区间
  const spans: Array<{ start: number; end: number; text: string }> = [];
  let cursor = 0;
  for (const txt of pieces) {
    spans.push({ start: cursor, end: cursor + txt.length, text: txt });
    cursor += txt.length;
  }

  // 把跨节点拆分的 {{...}} 整段拉回起始节点，清掉后半段碎片
  const mutPieces = [...pieces];
  const tokenRegex = /\{\{[\s\S]*?\}\}/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRegex.exec(combined)) !== null) {
    const tokStart = tm.index;
    const tokEnd = tm.index + tm[0].length;
    const startIdx = spans.findIndex((sp) => tokStart >= sp.start && tokStart < sp.end);
    const endIdx = spans.findIndex((sp) => tokEnd > sp.start && tokEnd <= sp.end);
    if (startIdx >= 0 && endIdx > startIdx) {
      const startSpan = spans[startIdx];
      const endSpan = spans[endIdx];
      const prefix = startSpan.text.slice(0, tokStart - startSpan.start);
      const suffix = endSpan.text.slice(tokEnd - endSpan.start);
      mutPieces[startIdx] = prefix + tm[0];
      for (let k = startIdx + 1; k < endIdx; k++) {
        mutPieces[k] = '';
      }
      mutPieces[endIdx] = suffix;
    }
  }

  let idx = 0;
  return pXml.replace(/<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>/g, () => {
    const next = mutPieces[idx++] ?? '';
    return `<w:t xml:space="preserve">${escapeXml(next)}</w:t>`;
  });
}

function normalizeDocxXml(xml: string): string {
  return xml.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (pXml) => normalizeDocxParagraph(pXml));
}

/** 解析 Word (.docx) 模板中全部字段与电子章槽位 */
export async function parseDocxTemplate(buf: Buffer, settings: ProjectSettings): Promise<ParsedTemplateResult> {
  const zip = await JSZip.loadAsync(buf);
  const xmlPaths = Object.keys(zip.files).filter((p) =>
    /^word\/(document|header\d*|footer\d*)\.xml$/i.test(p),
  );
  const allTokens: Array<{ token: string; isLoopItem: boolean }> = [];
  for (const p of xmlPaths) {
    const raw = await zip.files[p].async('string');
    const normalized = normalizeDocxXml(raw);
    const plain = decodeXmlEntities(normalized.replace(/<[^>]+>/g, ''));
    allTokens.push(...extractTokensFromText(plain));
  }
  return buildBindingsFromPlaceholders(allTokens, settings);
}

/** 构造 Word 浮于文字上方（不撑开行距）的标准 DrawingML 电子章 Run */
function buildWordSealRunXml(relId: string, docPrId: number, name: string, widthMm: number, heightMm: number): string {
  const cx = Math.round(Math.max(widthMm, 15) * EMU_PER_MM);
  const cy = Math.round(Math.max(heightMm, 15) * EMU_PER_MM);
  const posH = Math.round(-cx * 0.15);
  const posV = Math.round(-cy * 0.38);
  return (
    `<w:r><w:drawing>` +
    `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
    `<wp:simplePos x="0" y="0"/>` +
    `<wp:positionH relativeFrom="column"><wp:posOffset>${posH}</wp:posOffset></wp:positionH>` +
    `<wp:positionV relativeFrom="line"><wp:posOffset>${posV}</wp:posOffset></wp:positionV>` +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:effectExtent l="0" t="0" r="0" b="0"/>` +
    `<wp:wrapNone/>` +
    `<wp:docPr id="${docPrId}" name="${escapeXml(name)}"/>` +
    `<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="${docPrId}" name="${escapeXml(name)}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${escapeXml(relId)}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`
  );
}

/** 确保 [Content_Types].xml 包含 png 与 rels/xml 等必要声明 */
function ensurePngContentType(ctXml: string): string {
  if (/Extension="png"/i.test(ctXml)) return ctXml;
  return ctXml.replace(/<\/Types>/i, '<Default Extension="png" ContentType="image/png"/></Types>');
}

/** 确保 Word document.xml 根节点声明 DrawingML 与关系命名空间 */
function ensureDocxNamespaces(xml: string): string {
  const nsMap: Array<[string, string]> = [
    ['xmlns:r', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'],
    ['xmlns:wp', 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'],
    ['xmlns:a', 'http://schemas.openxmlformats.org/drawingml/2006/main'],
    ['xmlns:pic', 'http://schemas.openxmlformats.org/drawingml/2006/picture'],
  ];
  return xml.replace(/<w:document\b([^>]*)>/, (_m, attrs: string) => {
    let nextAttrs = attrs;
    for (const [k, v] of nsMap) {
      if (!new RegExp(`\\b${k}=`).test(nextAttrs)) {
        nextAttrs += ` ${k}="${v}"`;
      }
    }
    return `<w:document${nextAttrs}>`;
  });
}

/** 渲染 Word (.docx) 模板：合并 Run、展开明细表行循环、替换字段、浮盖透明电子章 */
export async function renderDocxTemplate(
  buf: Buffer,
  values: Record<string, unknown>,
  loops: Record<string, Record<string, unknown>[]>,
  seals: Record<string, SealRenderAsset>,
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buf);
  const xmlPaths = Object.keys(zip.files).filter((p) =>
    /^word\/(document|header\d*|footer\d*)\.xml$/i.test(p),
  );

  // 为 document.xml 预先管理电子章媒体文件与关系
  let relsPath = 'word/_rels/document.xml.rels';
  let relsXml = zip.files[relsPath]
    ? await zip.files[relsPath].async('string')
    : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  const existingRelIds = [...relsXml.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
  let nextRelNum = (existingRelIds.length ? Math.max(...existingRelIds) : 10) + 1;
  let docPrSeq = 500;
  let mediaSeq = 1;
  const sealRelMap = new Map<string, string>();
  let usedSealPng = false;

  const getOrAddSealRel = (code: string): { relId: string; asset: SealRenderAsset } | null => {
    const asset = seals[code];
    if (!asset) return null;
    usedSealPng = true;
    let relId = sealRelMap.get(code);
    if (!relId) {
      relId = `rId${nextRelNum++}`;
      const mediaName = `media/pmp_seal_${mediaSeq++}.png`;
      zip.file(`word/${mediaName}`, asset.png);
      relsXml = relsXml.replace(
        /<\/Relationships>/i,
        `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${mediaName}"/></Relationships>`,
      );
      sealRelMap.set(code, relId);
    }
    return { relId, asset };
  };

  const replaceScalarsInXml = (xml: string, rowCtx?: Record<string, unknown>): string => {
    return xml.replace(/<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>/g, (_m, inner: string) => {
      const decoded = decodeXmlEntities(inner);
      if (!decoded.includes('{{')) return `<w:t xml:space="preserve">${inner}</w:t>`;

      const replaced = decoded.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_tm, rawTok: string) => {
        const tok = rawTok.trim();
        if (tok.startsWith('#') || tok.startsWith('/') || /^%?seal:/.test(tok)) {
          return `{{${tok}}}`;
        }
        if (rowCtx) {
          const rv = Object.prototype.hasOwnProperty.call(rowCtx, tok) ? rowCtx[tok] : getByPath(rowCtx, tok);
          return rv == null ? '' : String(rv);
        }
        const v = Object.prototype.hasOwnProperty.call(values, tok) ? values[tok] : getByPath(values, tok);
        return v == null ? '' : String(v);
      });

      // 支持字段内多行换行符转成 <w:br/>
      const parts = replaced.split('\n');
      if (parts.length <= 1) {
        return `<w:t xml:space="preserve">${escapeXml(replaced)}</w:t>`;
      }
      return parts.map((p) => `<w:t xml:space="preserve">${escapeXml(p)}</w:t>`).join('<w:br/>');
    });
  };

  for (const xmlPath of xmlPaths) {
    let xml = normalizeDocxXml(await zip.files[xmlPath].async('string'));

    // 1. 展开表格行 <w:tr> 内的 {{#items}}...{{/items}} 循环
    xml = xml.replace(/<w:tr\b[\s\S]*?<\/w:tr>/g, (trXml) => {
      const openMatch = /\{\{#([a-zA-Z0-9_]+)\}\}/.exec(trXml);
      if (!openMatch) return trXml;
      const loopKey = openMatch[1];
      const rows = loops[loopKey] || [];
      const cleanTemplateRow = trXml
        .replace(new RegExp(`\\{\\{#${loopKey}\\}\\}`, 'g'), '')
        .replace(new RegExp(`\\{\\{/${loopKey}\\}\\}`, 'g'), '');

      if (!rows.length) {
        // 无明细行时清空行内其余占位符保留一空行，避免破坏表格边框结构
        return cleanTemplateRow.replace(/\{\{\s*[^{}]+\s*\}\}/g, '');
      }

      return rows
        .map((row, idx) => replaceScalarsInXml(cleanTemplateRow, { ...row, _index: idx + 1 }))
        .join('');
    });

    // 2. 替换正文中普通标量字段
    xml = replaceScalarsInXml(xml);

    // 3. 在正文中为 {{%seal:code}} 嵌入浮于文字上方的透明 PNG 电子章（header/footer 仅清掉标记，主体在 document.xml）
    if (xmlPath === 'word/document.xml') {
      xml = ensureDocxNamespaces(xml);
      xml = xml.replace(/<w:r\b(?:(?!<\/w:r>).)*\{\{\s*%?seal:[a-zA-Z0-9_-]+\s*\}\}[\s\S]*?<\/w:r>/g, (rXml) => {
        let outRuns = '';
        let cursorXml = rXml;
        cursorXml = cursorXml.replace(/\{\{\s*%?seal:([a-zA-Z0-9_-]+)\s*\}\}/g, (_sm, code: string) => {
          const entry = getOrAddSealRel(code);
          if (entry) {
            outRuns += buildWordSealRunXml(
              entry.relId,
              docPrSeq++,
              entry.asset.name,
              entry.asset.widthMm,
              entry.asset.heightMm,
            );
          }
          return '';
        });
        return cursorXml + outRuns;
      });
    } else {
      xml = xml.replace(/\{\{\s*%?seal:[a-zA-Z0-9_-]+\s*\}\}/g, '');
    }

    zip.file(xmlPath, xml);
  }

  if (usedSealPng) {
    zip.file(relsPath, relsXml);
    if (zip.files['[Content_Types].xml']) {
      const ct = await zip.files['[Content_Types].xml'].async('string');
      zip.file('[Content_Types].xml', ensurePngContentType(ct));
    }
  }

  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

/**
 * 为已渲染的 .docx 生成方案 A 浏览器高保真 A4 预览与打印 HTML
 */
export async function buildDocxPreviewHtml(
  renderedBuf: Buffer,
  title: string,
  seals: Record<string, SealRenderAsset>,
): Promise<string> {
  const zip = await JSZip.loadAsync(renderedBuf);
  const docXml = zip.files['word/document.xml'] ? await zip.files['word/document.xml'].async('string') : '';
  const bodyMatch = /<w:body>([\s\S]*)<\/w:body>/.exec(docXml);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  const chunks: string[] = [];
  let sealInserted = false;
  const sealPreviewBadges = Object.entries(seals)
    .map(([code, asset]) => {
      const wPx = Math.round(asset.widthMm * 3.78);
      const hPx = Math.round(asset.heightMm * 3.78);
      return `<span class="doc-seal-anchor" data-seal-code="${escapeHtml(code)}"><img class="doc-seal-img" src="data:image/png;base64,${asset.png.toString('base64')}" style="width:${wPx}px;height:${hPx}px;" alt="${escapeHtml(asset.name)}" /></span>`;
    })
    .join(' ');

  // 顺序提取段落与表格，维持原有文档阅读顺序
  const blockRegex = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  let bm: RegExpExecArray | null;
  while ((bm = blockRegex.exec(bodyXml)) !== null) {
    const block = bm[0];
    if (block.startsWith('<w:tbl')) {
      const rows = [...block.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)].map((r) => {
        const cells = [...r[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)].map((c) => {
          const txt = decodeXmlEntities(c[0].replace(/<w:br\s*\/>/g, '\n').replace(/<[^>]+>/g, '')).trim();
          const hasDrawing = /<w:drawing>/.test(c[0]);
          const sealCodeMatch = /name="([^"]+)"/.exec(c[0]);
          const matchedSeal = hasDrawing && sealCodeMatch
            ? Object.values(seals).find((s) => s.name === sealCodeMatch[1])
            : undefined;
          const sealTag = matchedSeal
            ? `<span class="doc-seal-anchor"><img class="doc-seal-img" src="data:image/png;base64,${matchedSeal.png.toString('base64')}" style="width:${Math.round(matchedSeal.widthMm * 3.78)}px;height:${Math.round(matchedSeal.heightMm * 3.78)}px;" /></span>`
            : '';
          if (sealTag) sealInserted = true;
          return `<td>${escapeHtml(txt).replace(/\n/g, '<br />')}${sealTag}</td>`;
        });
        return `<tr>${cells.join('')}</tr>`;
      });
      chunks.push(`<table class="doc-preview-table">${rows.join('')}</table>`);
    } else {
      const txt = decodeXmlEntities(block.replace(/<w:br\s*\/>/g, '\n').replace(/<[^>]+>/g, '')).trim();
      const hasDrawing = /<w:drawing>/.test(block);
      const isCenter = /<w:jc\s+w:val="center"/.test(block);
      const isBold = /<w:b\s*\/>|<w:b\s+w:val="1"/.test(block);
      const sealCodeMatch = /name="([^"]+)"/.exec(block);
      const matchedSeal = hasDrawing && sealCodeMatch
        ? Object.values(seals).find((s) => s.name === sealCodeMatch[1])
        : undefined;
      const sealTag = matchedSeal
        ? `<span class="doc-seal-anchor"><img class="doc-seal-img" src="data:image/png;base64,${matchedSeal.png.toString('base64')}" style="width:${Math.round(matchedSeal.widthMm * 3.78)}px;height:${Math.round(matchedSeal.heightMm * 3.78)}px;" /></span>`
        : '';
      if (sealTag) sealInserted = true;
      if (txt || sealTag) {
        chunks.push(
          `<p style="${isCenter ? 'text-align:center;' : ''}${isBold ? 'font-weight:700;' : ''}">${escapeHtml(txt).replace(/\n/g, '<br />')}${sealTag}</p>`,
        );
      }
    }
  }

  return `<div class="doc-a4-sheet">
    ${chunks.length ? chunks.join('\n') : `<h2>${escapeHtml(title)}</h2>`}
    ${!sealInserted && sealPreviewBadges ? `<div style="margin-top:28px;text-align:right">${sealPreviewBadges}</div>` : ''}
  </div>`;
}

/* ========================================================================== *
 *                             3. Excel (.xlsx) 引擎                          *
 * ========================================================================== */

/** 列字母转 0-based 索引（如 A -> 0, AA -> 26） */
function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/** 从 xl/sharedStrings.xml 提取共享字符串表 */
function parseSharedStrings(xml: string): string[] {
  const result: string[] = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRegex.exec(xml)) !== null) {
    const tParts = [...m[1].matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1]));
    result.push(tParts.join(''));
  }
  return result;
}

/** 读取某个 `<c ...>...</c>` 单元格当前展示文本 */
function getXlsxCellText(cXml: string, sst: string[]): string {
  const tMatch = /\bt="([^"]+)"/.exec(cXml);
  const t = tMatch ? tMatch[1] : '';
  if (t === 's') {
    const vMatch = /<v>(\d+)<\/v>/.exec(cXml);
    return vMatch ? sst[Number(vMatch[1])] ?? '' : '';
  }
  if (t === 'inlineStr') {
    const tParts = [...cXml.matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1]));
    return tParts.join('');
  }
  const vMatch = /<v>([\s\S]*?)<\/v>/.exec(cXml);
  return vMatch ? decodeXmlEntities(vMatch[1]) : '';
}

/** 重写单元格为内联字符串（保留原有样式索引 s="..." 与新坐标 ref） */
function buildInlineStrCell(newRef: string, styleAttr: string, text: string): string {
  const numVal = text.trim() !== '' && /^-?\d+(\.\d+)?$/.test(text.trim()) && !/^0\d+/.test(text.trim());
  if (numVal && text.trim().length <= 15) {
    return `<c r="${newRef}"${styleAttr}><v>${text.trim()}</v></c>`;
  }
  return `<c r="${newRef}"${styleAttr} t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

/** 解析 Excel (.xlsx) 模板中的字段与电子章槽位 */
export async function parseXlsxTemplate(buf: Buffer, settings: ProjectSettings): Promise<ParsedTemplateResult> {
  const zip = await JSZip.loadAsync(buf);
  const sstXml = zip.files['xl/sharedStrings.xml'] ? await zip.files['xl/sharedStrings.xml'].async('string') : '';
  const sst = sstXml ? parseSharedStrings(sstXml) : [];

  const sheetPaths = Object.keys(zip.files)
    .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
    .sort();
  const allTokens: Array<{ token: string; isLoopItem: boolean }> = [];

  for (const sp of sheetPaths) {
    const sXml = await zip.files[sp].async('string');
    const rowMatches = [...sXml.matchAll(/<row\b[^>]*>[\s\S]*?<\/row>/g)];
    for (const rm of rowMatches) {
      const cells = [...rm[0].matchAll(/<c\b[^>]*>(?:[\s\S]*?<\/c>|\s*\/>)|<c\b[^/>]*\/>/g)];
      const rowText = cells.map((cm) => getXlsxCellText(cm[0], sst)).join(' ');
      if (rowText.includes('{{')) {
        allTokens.push(...extractTokensFromText(rowText));
      }
    }
  }

  return buildBindingsFromPlaceholders(allTokens, settings);
}

/**
 * 渲染 Excel (.xlsx) 模板：支持 {{#items}} 行克隆并顺移后续行与合并单元格，同时贴入浮盖电子章
 */
export async function renderXlsxTemplate(
  buf: Buffer,
  values: Record<string, unknown>,
  loops: Record<string, Record<string, unknown>[]>,
  seals: Record<string, SealRenderAsset>,
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buf);
  const sstXml = zip.files['xl/sharedStrings.xml'] ? await zip.files['xl/sharedStrings.xml'].async('string') : '';
  const sst = sstXml ? parseSharedStrings(sstXml) : [];

  const sheetPaths = Object.keys(zip.files)
    .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
    .sort();

  let sealSeq = 1;
  let drawingSeq = 10;
  let usedPng = false;
  let usedDrawing = false;

  const replaceRowText = (
    rowXml: string,
    targetRowNum: number,
    rowCtx: Record<string, unknown> | null,
    sealAnchors: Array<{ colIdx: number; rowIdx0: number; asset: SealRenderAsset }>,
  ): string => {
    const updatedRowHeader = rowXml.replace(/<row\b([^>]*?)r="(\d+)"/, `<row$1r="${targetRowNum}"`);
    return updatedRowHeader.replace(/<c\b([^>]*?)>([\s\S]*?)<\/c>|<c\b([^>]*?)\/>/g, (full, a1?: string, body?: string, a2?: string) => {
      const attrs = a1 ?? a2 ?? '';
      const refMatch = /\br="([A-Z]+)(\d+)"/.exec(attrs);
      if (!refMatch) return full;
      const colLetters = refMatch[1];
      const newRef = `${colLetters}${targetRowNum}`;
      const styleMatch = /\bs="(\d+)"/.exec(attrs);
      const styleAttr = styleMatch ? ` s="${styleMatch[1]}"` : '';

      const rawCellXml = a1 !== undefined ? `<c ${attrs}>${body}</c>` : `<c ${attrs}/>`;
      const curText = getXlsxCellText(rawCellXml, sst);

      if (!curText.includes('{{')) {
        // 仅顺移单元格坐标引用
        if (refMatch[2] === String(targetRowNum)) return full;
        const shiftedAttrs = attrs.replace(/\br="[A-Z]+\d+"/, `r="${newRef}"`);
        return a1 !== undefined ? `<c${shiftedAttrs}>${body}</c>` : `<c${shiftedAttrs}/>`;
      }

      const cleaned = curText
        .replace(/\{\{#([a-zA-Z0-9_]+)\}\}/g, '')
        .replace(/\{\{\/([a-zA-Z0-9_]+)\}\}/g, '');

      const finalVal = cleaned.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_tm, rawTok: string) => {
        const tok = rawTok.trim();
        const sealMatch = /^%?seal:([a-zA-Z0-9_-]+)$/.exec(tok);
        if (sealMatch) {
          const asset = seals[sealMatch[1]];
          if (asset) {
            sealAnchors.push({
              colIdx: colLettersToIndex(colLetters),
              rowIdx0: targetRowNum - 1,
              asset,
            });
          }
          return '';
        }
        if (rowCtx) {
          const rv = Object.prototype.hasOwnProperty.call(rowCtx, tok) ? rowCtx[tok] : getByPath(rowCtx, tok);
          return rv == null ? '' : String(rv);
        }
        const v = Object.prototype.hasOwnProperty.call(values, tok) ? values[tok] : getByPath(values, tok);
        return v == null ? '' : String(v);
      });

      return buildInlineStrCell(newRef, styleAttr, finalVal);
    });
  };

  for (const sp of sheetPaths) {
    let sXml = await zip.files[sp].async('string');
    const sheetMatch = /sheet(\d+)\.xml$/i.exec(sp);
    const sheetIdx = sheetMatch ? sheetMatch[1] : '1';
    const sealAnchors: Array<{ colIdx: number; rowIdx0: number; asset: SealRenderAsset }> = [];

    const rowOffsetMap: Array<{ origRow: number; deltaAfter: number }> = [];
    let delta = 0;

    sXml = sXml.replace(/<sheetData>([\s\S]*?)<\/sheetData>/, (_m, sdInner: string) => {
      const renderedRows: string[] = [];
      const rowMatches = [...sdInner.matchAll(/<row\b[\s\S]*?<\/row>/g)];
      for (const rm of rowMatches) {
        const rXml = rm[0];
        const rNumMatch = /\br="(\d+)"/.exec(rXml);
        const origRow = rNumMatch ? Number(rNumMatch[1]) : 1;

        // 拼接整行文本查看是否含 {{#arrayKey}} 循环标记
        const cells = [...rXml.matchAll(/<c\b[^>]*>(?:[\s\S]*?<\/c>|\s*\/>)|<c\b[^/>]*\/>/g)];
        const rowCombinedText = cells.map((cm) => getXlsxCellText(cm[0], sst)).join(' ');
        const loopMatch = /\{\{#([a-zA-Z0-9_]+)\}\}/.exec(rowCombinedText);

        if (loopMatch) {
          const loopKey = loopMatch[1];
          const items = loops[loopKey] || [];
          if (!items.length) {
            renderedRows.push(replaceRowText(rXml, origRow + delta, {}, sealAnchors));
          } else {
            items.forEach((item, idx) => {
              renderedRows.push(replaceRowText(rXml, origRow + delta + idx, { ...item, _index: idx + 1 }, sealAnchors));
            });
            const added = items.length - 1;
            if (added > 0) {
              rowOffsetMap.push({ origRow, deltaAfter: added });
              delta += added;
            }
          }
        } else {
          renderedRows.push(replaceRowText(rXml, origRow + delta, null, sealAnchors));
        }
      }
      return `<sheetData>${renderedRows.join('')}</sheetData>`;
    });

    // 若插入了明细行，顺移 <mergeCells> 中的行号与 <dimension ref>
    if (delta > 0) {
      const shiftRowNum = (origR: number): number => {
        let extra = 0;
        for (const step of rowOffsetMap) {
          if (origR > step.origRow) extra += step.deltaAfter;
        }
        return origR + extra;
      };
      sXml = sXml.replace(/<mergeCell\s+ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"\s*\/>/g, (_mm, c1, r1, c2, r2) => {
        return `<mergeCell ref="${c1}${shiftRowNum(Number(r1))}:${c2}${shiftRowNum(Number(r2))}"/>`;
      });
      sXml = sXml.replace(/<dimension\s+ref="([A-Z]+\d+:)?([A-Z]+)(\d+)"\s*\/>/, (_dm, left, c2, r2) => {
        return `<dimension ref="${left || 'A1:'}${c2}${Number(r2) + delta}"/>`;
      });
    }

    // 贴入电子章 DrawingML
    if (sealAnchors.length > 0) {
      usedPng = true;
      usedDrawing = true;
      const dNum = drawingSeq++;
      const drawingFile = `xl/drawings/drawing${dNum}.xml`;
      const drawingRelsFile = `xl/drawings/_rels/drawing${dNum}.xml.rels`;
      const sheetRelsPath = `xl/worksheets/_rels/sheet${sheetIdx}.xml.rels`;

      let dRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
      const anchorsXml: string[] = [];

      sealAnchors.forEach((sa, idx) => {
        const mediaFile = `xl/media/pmp_seal_${sealSeq++}.png`;
        zip.file(mediaFile, sa.asset.png);
        const rId = `rId${idx + 1}`;
        dRels += `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaFile.split('/').pop()}"/>`;
        const cx = Math.round(Math.max(sa.asset.widthMm, 15) * EMU_PER_MM);
        const cy = Math.round(Math.max(sa.asset.heightMm, 15) * EMU_PER_MM);
        anchorsXml.push(
          `<xdr:oneCellAnchor>` +
            `<xdr:from><xdr:col>${sa.colIdx}</xdr:col><xdr:colOff>120000</xdr:colOff><xdr:row>${sa.rowIdx0}</xdr:row><xdr:rowOff>60000</xdr:rowOff></xdr:from>` +
            `<xdr:ext cx="${cx}" cy="${cy}"/>` +
            `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${100 + idx}" name="${escapeXml(sa.asset.name)}"/><xdr:cNvPicPr/></xdr:nvPicPr>` +
            `<xdr:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
            `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>` +
            `<xdr:clientData/></xdr:oneCellAnchor>`,
        );
      });
      dRels += '</Relationships>';

      const drawingXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
        anchorsXml.join('') +
        `</xdr:wsDr>`;

      zip.file(drawingFile, drawingXml);
      zip.file(drawingRelsFile, dRels);

      // 绑定工作表关系与 <drawing r:id="..."/>
      let sRels = zip.files[sheetRelsPath]
        ? await zip.files[sheetRelsPath].async('string')
        : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
      const sheetRelId = `rId${dNum}`;
      sRels = sRels.replace(
        /<\/Relationships>/i,
        `<Relationship Id="${sheetRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${dNum}.xml"/></Relationships>`,
      );
      zip.file(sheetRelsPath, sRels);

      if (!/\bxmlns:r=/.test(sXml)) {
        sXml = sXml.replace(/<worksheet\b/, '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"');
      }
      if (!/<drawing\b/.test(sXml)) {
        sXml = sXml.replace(/<\/worksheet>/i, `<drawing r:id="${sheetRelId}"/></worksheet>`);
      }

      if (usedDrawing && zip.files['[Content_Types].xml']) {
        let ct = await zip.files['[Content_Types].xml'].async('string');
        if (usedPng) ct = ensurePngContentType(ct);
        const partName = `/xl/drawings/drawing${dNum}.xml`;
        if (!ct.includes(partName)) {
          ct = ct.replace(
            /<\/Types>/i,
            `<Override PartName="${partName}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>`,
          );
        }
        zip.file('[Content_Types].xml', ct);
      }
    }

    zip.file(sp, sXml);
  }

  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

/** 为已渲染的 .xlsx 生成方案 A 浏览器预览 HTML */
export function buildXlsxPreviewHtml(
  renderedBuf: Buffer,
  title: string,
  seals: Record<string, SealRenderAsset>,
): string {
  const wb = XLSX.read(renderedBuf, { type: 'buffer' });
  const firstSheet = wb.SheetNames[0];
  const rawTable = firstSheet ? XLSX.utils.sheet_to_html(wb.Sheets[firstSheet], { editable: false }) : '';
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/i.exec(rawTable);
  const innerTable = bodyMatch ? bodyMatch[1] : rawTable;
  const sealBadges = Object.entries(seals)
    .map(([code, asset]) => {
      const wPx = Math.round(asset.widthMm * 3.78);
      const hPx = Math.round(asset.heightMm * 3.78);
      return `<div style="display:inline-flex;align-items:center;gap:8px;margin-left:16px"><span>${escapeHtml(asset.name)}：</span><span class="doc-seal-anchor" data-seal-code="${escapeHtml(code)}"><img class="doc-seal-img" src="data:image/png;base64,${asset.png.toString('base64')}" style="width:${wPx}px;height:${hPx}px;" /></span></div>`;
    })
    .join('');

  return `<div class="doc-a4-sheet doc-xlsx-preview">
    <div style="font-size:12px;color:#64748b;margin-bottom:8px">工作表预览：${escapeHtml(firstSheet || title)}</div>
    ${innerTable}
    ${sealBadges ? `<div style="margin-top:24px;text-align:right">${sealBadges}</div>` : ''}
  </div>`;
}

/* ========================================================================== *
 *                        4. 内置三套通用工程模板工厂                           *
 * ========================================================================== */

/** 预设 1：通用 A4 HTML 模板《工程履约 / 监理工作通知书》 */
export function createPresetHtmlNotice(): string {
  return `<div class="doc-a4-sheet">
  <div style="text-align:center;margin-bottom:20px;border-bottom:2px solid #b91c1c;padding-bottom:14px">
    <div style="font-size:14px;color:#555;letter-spacing:1px">{{project.name}}</div>
    <h1 style="margin:6px 0;font-size:24px;letter-spacing:4px;color:#111">{{ledger.payload.noticeType}}</h1>
    <div style="font-size:13px;color:#444">文件编号：{{ledger.record_no}} &nbsp;|&nbsp; 签发日期：{{ledger.record_date_cn}}</div>
  </div>

  <p><strong>致：</strong>{{section.contractor}}</p>
  <p><strong>项目编码：</strong>{{project.code}} &nbsp;&nbsp;&nbsp; <strong>所属标段：</strong>{{section.name}}</p>
  <p><strong>通知主题：</strong>{{ledger.title}}</p>
  <p><strong>依据条款：</strong>第 {{ledger.payload.clauseNo}} 条</p>

  <div style="border:1px solid #222;padding:14px 16px;margin:16px 0;min-height:140px">
    <div><strong>一、现场核查及情况说明：</strong></div>
    <div style="margin-top:4px">{{ledger.payload.facts}}</div>
    <div style="margin-top:14px"><strong>二、整改及履约要求：</strong></div>
    <div style="margin-top:4px">{{ledger.payload.requirement}}</div>
    <div style="margin-top:14px"><strong>三、涉及核扣 / 违约金额：</strong>人民币 {{ledger.amount}} 元（大写：{{ledger.amount_cn}}）</div>
  </div>

  <p><strong>要求回复/整改完成期限：</strong>{{ledger.due_date}}</p>

  <div style="display:flex;justify-content:space-between;margin-top:52px;padding:0 12px">
    <div>建设单位（签章）：{{%seal:owner}}</div>
    <div>监理单位（签章）：{{%seal:supervisor}}</div>
  </div>
</div>`;
}

/** 预设 2：标准合法的最小 OOXML Word 模板《工程变更签证审批单》 */
export async function createPresetDocxChangeOrder(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`,
  );

  const cell = (text: string, w = 2200) =>
    `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:color="333333"/><w:left w:val="single" w:sz="4" w:color="333333"/><w:bottom w:val="single" w:sz="4" w:color="333333"/><w:right w:val="single" w:sz="4" w:color="333333"/></w:tcBorders></w:tcPr><w:p><w:r><w:t>${escapeXml(text)}</w:t></w:r></w:p></w:tc>`;

  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t>工程变更签证审批单</w:t></w:r></w:p>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>项目名称：{{project.name}}    单据编号：{{ledger.record_no}}</w:t></w:r></w:p>
    <w:p><w:r><w:t>所属标段：{{section.name}}    施工单位：{{section.contractor}}    签发日期：{{ledger.record_date_cn}}</w:t></w:r></w:p>
    <w:p><w:r><w:t>变更主题：{{ledger.title}}</w:t></w:r></w:p>
    <w:p><w:r><w:t>变更原因及事实：{{ledger.payload.facts}}</w:t></w:r></w:p>
    <w:p><w:r><w:t>审定金额：人民币 {{ledger.amount}} 元（大写：{{ledger.amount_cn}}）</w:t></w:r></w:p>
    <w:tbl>
      <w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="2200"/><w:gridCol w:w="2800"/><w:gridCol w:w="1400"/><w:gridCol w:w="1600"/></w:tblGrid>
      <w:tr>${cell('序号', 1000)}${cell('清单编码', 2200)}${cell('项目名称', 2800)}${cell('数量', 1400)}${cell('合价(元)', 1600)}</w:tr>
      <w:tr>${cell('{{#items}}{{_index}}', 1000)}${cell('{{boq_code}}', 2200)}${cell('{{boq_name}}', 2800)}${cell('{{quantity}}', 1400)}${cell('{{amount}}{{/items}}', 1600)}</w:tr>
    </w:tbl>
    <w:p><w:r><w:t>审批与实施要求：{{ledger.payload.requirement}}</w:t></w:r></w:p>
    <w:p><w:r><w:t>建设单位（签章）：{{%seal:owner}}                    监理单位（签章）：{{%seal:supervisor}}</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`,
  );
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

/** 预设 3：标准合法的最小 OOXML Excel 模板《月度工程结算审核表》 */
export async function createPresetXlsxSettlement(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
  );
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="月度结算审核表" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
  );
  zip.file(
    'xl/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2"><font><sz val="11"/><name val="SimSun"/></font><font><b/><sz val="13"/><name val="SimSun"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="2"><border/><border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>
  </cellXfs>
</styleSheet>`,
  );

  const cellStr = (ref: string, text: string, style = 2) =>
    `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;

  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <dimension ref="A1:F11"/>
  <cols><col min="1" max="1" width="10" customWidth="1"/><col min="2" max="2" width="16" customWidth="1"/><col min="3" max="3" width="28" customWidth="1"/><col min="4" max="4" width="14" customWidth="1"/><col min="5" max="5" width="14" customWidth="1"/><col min="6" max="6" width="18" customWidth="1"/></cols>
  <sheetData>
    <row r="1">${cellStr('A1', '月度工程款结算审核表', 1)}</row>
    <row r="2">${cellStr('A2', '项目：', 0)}${cellStr('B2', '{{project.name}}', 0)}${cellStr('D2', '结算期次：', 0)}${cellStr('E2', '{{settlement.month}}', 0)}</row>
    <row r="3">${cellStr('A3', '标段：', 0)}${cellStr('B3', '{{section.name}}', 0)}${cellStr('D3', '施工单位：', 0)}${cellStr('E3', '{{section.contractor}}', 0)}</row>
    <row r="4">${cellStr('A4', '核定产值(元)：', 0)}${cellStr('B4', '{{settlement.output_value}}', 0)}${cellStr('D4', '本期实付(元)：', 0)}${cellStr('E4', '{{settlement.actual_pay}}', 0)}</row>
    <row r="5">${cellStr('A5', '实付大写：', 0)}${cellStr('B5', '{{settlement.actual_pay_cn}}', 0)}</row>
    <row r="7">${cellStr('A7', '序号')}${cellStr('B7', '清单编码')}${cellStr('C7', '项目名称')}${cellStr('D7', '单价')}${cellStr('E7', '核定数量')}${cellStr('F7', '合价(元)')}</row>
    <row r="8">${cellStr('A8', '{{#items}}{{_index}}')}${cellStr('B8', '{{boq_code}}')}${cellStr('C8', '{{boq_name}}')}${cellStr('D8', '{{unit_price}}')}${cellStr('E8', '{{quantity}}')}${cellStr('F8', '{{amount}}{{/items}}')}</row>
    <row r="10">${cellStr('A10', '建设单位签章：', 0)}${cellStr('B10', '{{%seal:owner}}', 0)}${cellStr('D10', '生成日期：', 0)}${cellStr('E10', '{{today_cn}}', 0)}</row>
  </sheetData>
  <mergeCells count="1"><mergeCell ref="A1:F1"/></mergeCells>
</worksheet>`,
  );
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

/** 根据项目业务实体构建完整上下文与可选循环行 */
export function normalizeNumericCurrencyFields(rawAmount: unknown): { num: number; cn: string } {
  const num = round2(Number(rawAmount || 0));
  return { num, cn: toChineseCurrency(num) };
}

export { formatChineseDate, toChineseCurrency };
