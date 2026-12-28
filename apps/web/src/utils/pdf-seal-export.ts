/**
 * @module web/utils/pdf-seal-export
 * @description 基于 pdf-lib 的真实盖章与多页骑缝章 PDF 导出引擎（纯浏览器离线运行，零中文字体包体积负担）。
 */

import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import type { DocSealPlacement } from '@pmp/shared';

const A4_PT_W = 595.28;
const A4_PT_H = 841.89;
const MM_TO_PT = 72 / 25.4;

export interface SealExportAsset {
  sealId: string;
  name: string;
  imageUrl: string;
  widthMm: number;
  heightMm: number;
}

/** 将 HTML 纯文本/表格安全渲染成若干张 A4 比例高清底图 PNG DataURL（支持中文无乱码） */
function renderTextLinesToA4Pages(title: string, htmlOrText: string, verifyCode?: string): Uint8Array[] {
  const plain = htmlOrText
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '    ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

  const W = 1240;
  const H = 1754;
  const padX = 96;
  const padTop = 120;
  const padBottom = 110;
  const lineH = 42;
  const maxW = W - padX * 2;
  const font = '26px "SimSun", "Songti SC", "Microsoft YaHei", sans-serif';

  // 先利用离屏 canvas 逐行自动折行
  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d')!;
  mctx.font = font;

  const wrapped: string[] = [];
  for (const rawLine of plain.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      wrapped.push('');
      continue;
    }
    let cur = '';
    for (const ch of line) {
      if (mctx.measureText(cur + ch).width > maxW) {
        wrapped.push(cur);
        cur = ch;
      } else {
        cur += ch;
      }
    }
    if (cur) wrapped.push(cur);
  }

  const linesPerPage = Math.max(12, Math.floor((H - padTop - padBottom - 80) / lineH));
  const pages: Uint8Array[] = [];
  const totalPages = Math.max(1, Math.ceil(wrapped.length / linesPerPage));

  for (let p = 0; p < totalPages; p += 1) {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);

    // 标题仅在首页绘制
    let y = padTop;
    if (p === 0 && title) {
      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 38px "SimSun", "Songti SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(title.slice(0, 32), W / 2, y);
      ctx.textAlign = 'left';
      y += 66;
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(padX, y - 24);
      ctx.lineTo(W - padX, y - 24);
      ctx.stroke();
    }

    ctx.fillStyle = '#1e293b';
    ctx.font = font;
    const slice = wrapped.slice(p * linesPerPage, (p + 1) * linesPerPage);
    for (const ln of slice) {
      if (ln) ctx.fillText(ln, padX, y);
      y += lineH;
    }

    // 页码标记
    ctx.fillStyle = '#64748b';
    ctx.font = '20px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`${p + 1} / ${totalPages}`, W / 2, H - 46);
    if (verifyCode) {
      ctx.textAlign = 'left';
      ctx.fillText(`VER: ${verifyCode}`, padX, H - 46);
    }

    const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    const bin = atob(dataUrl.split(',')[1]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    pages.push(bytes);
  }
  return pages;
}

/** 加载带鉴权的电子章 PNG 到 HTMLImageElement */
async function loadSealImage(url: string): Promise<{ img: HTMLImageElement; rawBytes: Uint8Array }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error('无法拉取电子章透明图像');
  const buf = await res.arrayBuffer();
  const rawBytes = new Uint8Array(buf);
  const blobUrl = URL.createObjectURL(new Blob([rawBytes], { type: 'image/png' }));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('电子章图像解码失败'));
      el.src = blobUrl;
    });
    return { img, rawBytes };
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

/** 将透明 PNG 印章竖向等宽切片用于多页骑缝章 */
function sliceSealVertically(img: HTMLImageElement, pageCount: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  const srcW = img.naturalWidth || 300;
  const srcH = img.naturalHeight || 300;
  const sliceW = Math.max(1, srcW / pageCount);
  for (let i = 0; i < pageCount; i += 1) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(sliceW));
    canvas.height = srcH;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, i * sliceW, 0, sliceW, srcH, 0, 0, canvas.width, srcH);
    const dataUrl = canvas.toDataURL('image/png');
    const bin = atob(dataUrl.split(',')[1]);
    const bytes = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j += 1) bytes[j] = bin.charCodeAt(j);
    out.push(bytes);
  }
  return out;
}

/**
 * 生成并触发下载真实盖章 PDF（含自由摆放普通章、多页右侧骑缝章切片与页脚防伪核验码）
 */
export async function exportSealedPdf(opts: {
  title: string;
  htmlContent: string;
  verifyCode?: string;
  placements: DocSealPlacement[];
  sealAssets: Record<string, SealExportAsset>;
  fileName?: string;
}): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const basePages = renderTextLinesToA4Pages(opts.title, opts.htmlContent, opts.verifyCode);
  const pdfPages = [];

  for (const jpgBytes of basePages) {
    const page = pdfDoc.addPage([A4_PT_W, A4_PT_H]);
    const jpg = await pdfDoc.embedJpg(jpgBytes);
    page.drawImage(jpg, { x: 0, y: 0, width: A4_PT_W, height: A4_PT_H });
    pdfPages.push(page);
  }

  // 嵌入独立防伪核验码矢量文本（ASCII 安全）
  if (opts.verifyCode) {
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    pdfPages[pdfPages.length - 1].drawText(`Verify: ${opts.verifyCode}`, {
      x: A4_PT_W - 180,
      y: 16,
      size: 8,
      font,
      color: rgb(0.39, 0.45, 0.55),
    });
  }

  // 缓存加载的电子章
  const loadedMap = new Map<string, { img: HTMLImageElement; rawBytes: Uint8Array }>();
  for (const p of opts.placements) {
    const asset = opts.sealAssets[p.sealId];
    if (!asset || loadedMap.has(p.sealId)) continue;
    loadedMap.set(p.sealId, await loadSealImage(asset.imageUrl));
  }

  const pageCount = pdfPages.length;
  for (const p of opts.placements) {
    const asset = opts.sealAssets[p.sealId];
    const loaded = loadedMap.get(p.sealId);
    if (!asset || !loaded) continue;

    const sealW = (p.widthMm || asset.widthMm || 42) * MM_TO_PT;
    const aspect = asset.widthMm > 0 ? asset.heightMm / asset.widthMm : 1;
    const sealH = sealW * aspect;

    if (p.isStraddle) {
      // 多页骑缝章：按总页数竖切并依次贴在每页右侧边缘
      const slices = sliceSealVertically(loaded.img, pageCount);
      const yCenter = A4_PT_H * (1 - (p.yPct ?? 55) / 100);
      for (let i = 0; i < pageCount; i += 1) {
        const sImg = await pdfDoc.embedPng(slices[i]);
        const sW = sealW / pageCount;
        pdfPages[i].drawImage(sImg, {
          x: A4_PT_W - sW,
          y: yCenter - sealH / 2,
          width: sW,
          height: sealH,
          opacity: 0.88,
        });
      }
    } else {
      const targetPage = pdfPages[Math.min(Math.max(0, p.pageIndex || 0), pageCount - 1)];
      const pngImg = await pdfDoc.embedPng(loaded.rawBytes);
      const cx = A4_PT_W * ((p.xPct ?? 72) / 100);
      const cy = A4_PT_H * (1 - (p.yPct ?? 75) / 100);
      targetPage.drawImage(pngImg, {
        x: cx - sealW / 2,
        y: cy - sealH / 2,
        width: sealW,
        height: sealH,
        opacity: 0.88,
        rotate: degrees(-(p.rotateDeg || 0)),
      });
    }
  }

  const outBytes = await pdfDoc.save();
  const blob = new Blob([outBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = opts.fileName || `${(opts.title || 'sealed_doc').replace(/[\\/:*?"<>|]/g, '_')}.pdf`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  return outBytes;
}
