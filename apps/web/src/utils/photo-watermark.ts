/**
 * @module web/utils/photo-watermark
 * @description 通用工程现场照片水印 Canvas 渲染引擎（零行业硬编码）：
 * - 支持 5 套工程牌样式：classic / minimal / archival / gov_light / hud
 * - 支持自定义 Logo、4 方位、3 档尺寸、透明度、核验章、防伪短码
 * - 支持动态绑定项目作业单元自定义字段（extraFieldKeys）与固定自定义键值
 */

import { WATERMARK_ICON_OPTIONS, type PhotoWatermarkConfig } from '@pmp/shared';

export interface WatermarkRenderMeta {
  projectName: string;
  projectCode: string;
  sectionName?: string;
  unitCode?: string;
  unitName?: string;
  stage?: string;
  person?: string;
  gps?: string;
  remark?: string;
  timestamp?: Date;
  extraPairs?: Array<{ key: string; val: string }>;
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDateParts(d: Date) {
  return {
    date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
    weekday: WEEKDAYS[d.getDay()] || '',
  };
}

/** 根据时间、单元与坐标生成简短确定性防伪核验短码 */
function computeAntiFakeCode(meta: WatermarkRenderMeta, d: Date): string {
  const seed = `${meta.projectCode}|${meta.unitCode || ''}|${meta.gps || ''}|${Math.floor(d.getTime() / 60000)}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `VER-${(hash >>> 0).toString(36).toUpperCase().padStart(6, '0').slice(0, 6)}`;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (!text || ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function buildInfoRows(config: PhotoWatermarkConfig, meta: WatermarkRenderMeta, dt: ReturnType<typeof formatDateParts>, d: Date) {
  const rows: Array<{ label: string; value: string }> = [];
  if (config.fields.unit && (meta.unitCode || meta.unitName)) {
    rows.push({ label: '作业单元', value: [meta.unitCode, meta.unitName].filter(Boolean).join(' ') });
  }
  if (config.fields.section && meta.sectionName) {
    rows.push({ label: '所属标段', value: meta.sectionName });
  }
  if (config.fields.stage && meta.stage) {
    rows.push({ label: '当前阶段', value: meta.stage });
  }
  if (config.fields.datetime) {
    rows.push({ label: '拍摄时间', value: `${dt.date} ${dt.time} ${dt.weekday}` });
  }
  if (config.fields.person && meta.person) {
    rows.push({ label: '拍摄人员', value: meta.person });
  }
  if (config.fields.gps && meta.gps) {
    rows.push({ label: '定位坐标', value: meta.gps });
  }
  if (config.fields.remark && meta.remark) {
    rows.push({ label: '现场备注', value: meta.remark });
  }
  for (const ex of meta.extraPairs || []) {
    if (ex.key && ex.val) rows.push({ label: ex.key, value: ex.val });
  }
  for (const cf of config.customFields || []) {
    if (cf.key && cf.val) rows.push({ label: cf.key, value: cf.val });
  }
  if (config.antiFake) {
    rows.push({ label: '核验码', value: computeAntiFakeCode(meta, d) });
  }
  return rows;
}

function drawStampBadge(ctx: CanvasRenderingContext2D, cx: number, cy: number, radius: number, text: string) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-0.18);
  ctx.strokeStyle = 'rgba(220, 38, 38, 0.88)';
  ctx.fillStyle = 'rgba(220, 38, 38, 0.88)';
  ctx.lineWidth = Math.max(1.5, radius * 0.08);
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.lineWidth = Math.max(1, radius * 0.035);
  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.82, 0, Math.PI * 2);
  ctx.stroke();
  ctx.font = `700 ${Math.max(8, Math.round(radius * 0.34))}px "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text.slice(0, 5), 0, 0);
  ctx.restore();
}

/**
 * 在指定 Canvas 2D 上下文上渲染工程现场照片水印
 */
export function renderWatermarkOnCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  config: PhotoWatermarkConfig,
  meta: WatermarkRenderMeta,
  logoImg?: HTMLImageElement | null,
): void {
  if (!config.enabled) return;

  const d = meta.timestamp || new Date();
  const dt = formatDateParts(d);
  const title = config.titleOverride || meta.projectName || '工程项目管理平台';
  const code = config.codeOverride || meta.projectCode || '';
  const showTitle = config.fields.projectName ? title : '';
  const showCode = config.fields.projectCode ? code : '';
  const iconEmoji =
    config.icon === 'none' ? '' : WATERMARK_ICON_OPTIONS.find((i) => i.id === config.icon)?.emoji || '';

  const baseScale = config.size === 'sm' ? 0.82 : config.size === 'lg' ? 1.18 : 1.0;
  const unitPx = Math.max(10, Math.round(Math.min(width, height) * 0.024 * baseScale));
  const pad = Math.round(unitPx * 0.9);
  const margin = Math.round(Math.min(width, height) * 0.028);
  const alpha = Math.min(0.95, Math.max(0.35, config.opacity / 100));
  const rows = buildInfoRows(config, meta, dt, d);

  const fontStack = '"PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif';
  const lineH = Math.round(unitPx * 1.48);

  // 样式 3：全宽验收存档通栏
  if (config.style === 'archival') {
    const barH = Math.round(pad * 2 + Math.max(2, Math.ceil(rows.length / 2)) * lineH + unitPx * 1.6);
    const barY = config.position.startsWith('t') ? 0 : height - barH;
    ctx.save();
    ctx.fillStyle = `rgba(15, 23, 42, ${alpha})`;
    ctx.fillRect(0, barY, width, barH);
    ctx.fillStyle = '#165DFF';
    ctx.fillRect(0, config.position.startsWith('t') ? barH - 3 : barY, width, 3);

    let xCursor = margin;
    const headY = barY + pad + unitPx * 0.9;
    if (logoImg) {
      const lsz = Math.round(unitPx * 1.4);
      ctx.drawImage(logoImg, xCursor, headY - lsz * 0.82, lsz, lsz);
      xCursor += lsz + 8;
    } else if (iconEmoji) {
      ctx.font = `${Math.round(unitPx * 1.2)}px ${fontStack}`;
      ctx.fillText(iconEmoji, xCursor, headY);
      xCursor += Math.round(unitPx * 1.6);
    }

    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${Math.round(unitPx * 1.15)}px ${fontStack}`;
    ctx.fillText(truncateText(ctx, [showTitle, showCode].filter(Boolean).join(' · '), width - xCursor - margin * 2), xCursor, headY);

    const colW = (width - margin * 2) / 2;
    ctx.font = `400 ${Math.round(unitPx * 0.88)}px ${fontStack}`;
    rows.forEach((row, idx) => {
      const col = idx % 2;
      const rIdx = Math.floor(idx / 2);
      const rx = margin + col * colW;
      const ry = barY + pad + unitPx * 1.9 + rIdx * lineH;
      ctx.fillStyle = 'rgba(148, 163, 184, 0.95)';
      ctx.fillText(`${row.label}：`, rx, ry);
      const lw = ctx.measureText(`${row.label}：`).width;
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(truncateText(ctx, row.value, colW - lw - 12), rx + lw, ry);
    });

    if (config.showStamp) {
      drawStampBadge(ctx, width - margin - unitPx * 2.4, barY + barH / 2, unitPx * 2.1, config.stampText);
    }
    ctx.restore();
    return;
  }

  // 计算通用卡片尺寸
  const cardW = Math.min(width - margin * 2, Math.round(Math.max(240, width * 0.44) * baseScale));
  const headerH =
    config.style === 'minimal' ? Math.round(unitPx * 3.1) : Math.round(unitPx * 2.15 + (showCode ? unitPx * 0.35 : 0));
  const bodyRows = config.style === 'minimal' ? rows.filter((r) => r.label !== '拍摄时间') : rows;
  const cardH = Math.round(pad * 1.7 + headerH + bodyRows.length * lineH);

  const isRight = config.position.endsWith('r');
  const isTop = config.position.startsWith('t');
  const x = isRight ? width - margin - cardW : margin;
  const y = isTop ? margin : height - margin - cardH;

  ctx.save();

  if (config.style === 'minimal') {
    const grad = ctx.createLinearGradient(x, y, x, y + cardH);
    grad.addColorStop(0, `rgba(15, 23, 42, ${(alpha * 0.55).toFixed(2)})`);
    grad.addColorStop(1, `rgba(15, 23, 42, ${(alpha * 0.88).toFixed(2)})`);
    roundedRect(ctx, x, y, cardW, cardH, Math.round(unitPx * 0.7));
    ctx.fillStyle = grad;
    ctx.fill();

    // 超大时钟
    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${Math.round(unitPx * 2.35)}px ${fontStack}`;
    ctx.fillText(dt.time, x + pad, y + pad + Math.round(unitPx * 1.9));
    const timeW = ctx.measureText(dt.time).width;

    // 竖线与日期/标题
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(x + pad + timeW + 10, y + pad + Math.round(unitPx * 0.35), 3, Math.round(unitPx * 1.8));
    ctx.fillStyle = '#e2e8f0';
    ctx.font = `600 ${Math.round(unitPx * 0.88)}px ${fontStack}`;
    ctx.fillText(`${dt.date} ${dt.weekday}`, x + pad + timeW + 20, y + pad + Math.round(unitPx * 1.05));
    ctx.fillStyle = '#cbd5e1';
    ctx.font = `400 ${Math.round(unitPx * 0.82)}px ${fontStack}`;
    const subTitle = [iconEmoji, showTitle, showCode].filter(Boolean).join(' ');
    ctx.fillText(truncateText(ctx, subTitle, cardW - pad * 2 - timeW - 24), x + pad + timeW + 20, y + pad + Math.round(unitPx * 2.05));

    let curY = y + pad + headerH + Math.round(unitPx * 0.35);
    ctx.font = `400 ${Math.round(unitPx * 0.86)}px ${fontStack}`;
    for (const r of bodyRows) {
      ctx.fillStyle = 'rgba(203, 213, 225, 0.92)';
      ctx.fillText(`${r.label}：`, x + pad, curY);
      const lw = ctx.measureText(`${r.label}：`).width;
      ctx.fillStyle = '#ffffff';
      ctx.fillText(truncateText(ctx, r.value, cardW - pad * 2 - lw), x + pad + lw, curY);
      curY += lineH;
    }
  } else if (config.style === 'gov_light') {
    roundedRect(ctx, x, y, cardW, cardH, Math.round(unitPx * 0.45));
    ctx.fillStyle = `rgba(255, 255, 255, ${Math.max(0.84, alpha)})`;
    ctx.fill();
    ctx.strokeStyle = '#165DFF';
    ctx.lineWidth = 2;
    ctx.stroke();

    // 蓝色标头
    ctx.save();
    roundedRect(ctx, x, y, cardW, headerH, Math.round(unitPx * 0.4));
    ctx.clip();
    ctx.fillStyle = '#165DFF';
    ctx.fillRect(x, y, cardW, headerH);
    ctx.restore();

    let tx = x + pad;
    if (logoImg) {
      const lsz = Math.round(unitPx * 1.25);
      ctx.drawImage(logoImg, tx, y + (headerH - lsz) / 2, lsz, lsz);
      tx += lsz + 7;
    } else if (iconEmoji) {
      ctx.font = `${Math.round(unitPx * 1.05)}px ${fontStack}`;
      ctx.fillText(iconEmoji, tx, y + headerH * 0.68);
      tx += Math.round(unitPx * 1.45);
    }
    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${Math.round(unitPx * 0.98)}px ${fontStack}`;
    ctx.fillText(truncateText(ctx, [showTitle, showCode].filter(Boolean).join(' · ') || '工程现场记录', cardW - (tx - x) - pad), tx, y + headerH * 0.67);

    let curY = y + headerH + pad * 0.65 + unitPx * 0.7;
    ctx.font = `500 ${Math.round(unitPx * 0.85)}px ${fontStack}`;
    for (const r of rows) {
      ctx.fillStyle = '#475569';
      ctx.fillText(`${r.label}`, x + pad, curY);
      ctx.fillStyle = '#0f172a';
      const labelW = Math.round(unitPx * 5.1);
      ctx.fillText(truncateText(ctx, r.value, cardW - pad * 2 - labelW), x + pad + labelW, curY);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + pad, curY + lineH * 0.32);
      ctx.lineTo(x + cardW - pad, curY + lineH * 0.32);
      ctx.stroke();
      curY += lineH;
    }
  } else if (config.style === 'hud') {
    ctx.fillStyle = `rgba(10, 18, 34, ${Math.min(0.92, alpha + 0.08)})`;
    ctx.fillRect(x, y, cardW, cardH);

    // 四角青色 HUD 角标
    const corner = Math.round(unitPx * 1.1);
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = Math.max(2, Math.round(unitPx * 0.16));
    const drawCorner = (cx: number, cy: number, dx: number, dy: number) => {
      ctx.beginPath();
      ctx.moveTo(cx + dx * corner, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + dy * corner);
      ctx.stroke();
    };
    drawCorner(x, y, 1, 1);
    drawCorner(x + cardW, y, -1, 1);
    drawCorner(x, y + cardH, 1, -1);
    drawCorner(x + cardW, y + cardH, -1, -1);

    ctx.fillStyle = '#22d3ee';
    ctx.font = `700 ${Math.round(unitPx * 0.96)}px ${fontStack}`;
    ctx.fillText(truncateText(ctx, [iconEmoji, showTitle].filter(Boolean).join(' '), cardW - pad * 2 - (meta.stage ? unitPx * 5 : 0)), x + pad, y + pad + unitPx * 0.9);
    if (showCode) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = `500 ${Math.round(unitPx * 0.72)}px ${fontStack}`;
      ctx.fillText(showCode, x + pad, y + pad + unitPx * 1.8);
    }
    if (config.fields.stage && meta.stage) {
      const badge = meta.stage;
      ctx.font = `700 ${Math.round(unitPx * 0.76)}px ${fontStack}`;
      const bw = ctx.measureText(badge).width + 14;
      roundedRect(ctx, x + cardW - pad - bw, y + pad * 0.7, bw, unitPx * 1.4, 4);
      ctx.fillStyle = '#f59e0b';
      ctx.fill();
      ctx.fillStyle = '#0f172a';
      ctx.fillText(badge, x + cardW - pad - bw + 7, y + pad * 0.7 + unitPx * 1.02);
    }

    let curY = y + pad + headerH + unitPx * 0.5;
    ctx.font = `400 ${Math.round(unitPx * 0.84)}px ${fontStack}`;
    for (const r of rows) {
      ctx.fillStyle = '#38bdf8';
      ctx.fillText(`[${r.label}]`, x + pad, curY);
      const lw = ctx.measureText(`[${r.label}] `).width;
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(truncateText(ctx, r.value, cardW - pad * 2 - lw), x + pad + lw, curY);
      curY += lineH;
    }
  } else {
    // 样式 1：经典工程牌
    roundedRect(ctx, x, y, cardW, cardH, Math.round(unitPx * 0.55));
    ctx.fillStyle = `rgba(15, 23, 42, ${alpha})`;
    ctx.fill();

    // 蓝顶栏
    ctx.save();
    roundedRect(ctx, x, y, cardW, headerH, Math.round(unitPx * 0.5));
    ctx.clip();
    ctx.fillStyle = 'rgba(22, 93, 255, 0.92)';
    ctx.fillRect(x, y, cardW, headerH);
    ctx.restore();

    let tx = x + pad;
    if (logoImg) {
      const lsz = Math.round(unitPx * 1.25);
      ctx.drawImage(logoImg, tx, y + (headerH - lsz) / 2, lsz, lsz);
      tx += lsz + 8;
    } else if (iconEmoji) {
      ctx.font = `${Math.round(unitPx * 1.1)}px ${fontStack}`;
      ctx.fillText(iconEmoji, tx, y + headerH * 0.68);
      tx += Math.round(unitPx * 1.5);
    }
    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${Math.round(unitPx * 0.98)}px ${fontStack}`;
    ctx.fillText(truncateText(ctx, [showTitle, showCode].filter(Boolean).join(' · ') || '工程现场照片', cardW - (tx - x) - pad), tx, y + headerH * 0.66);

    let curY = y + headerH + pad * 0.7 + unitPx * 0.72;
    ctx.font = `400 ${Math.round(unitPx * 0.86)}px ${fontStack}`;
    for (const r of rows) {
      ctx.fillStyle = '#94a3b8';
      ctx.fillText(`${r.label}：`, x + pad, curY);
      const lw = ctx.measureText(`${r.label}：`).width;
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(truncateText(ctx, r.value, cardW - pad * 2 - lw), x + pad + lw, curY);
      curY += lineH;
    }
  }

  if (config.showStamp) {
    drawStampBadge(ctx, x + cardW - unitPx * 2.3, y + cardH - unitPx * 2.3, unitPx * 1.9, config.stampText);
  }
  ctx.restore();
}

/**
 * 生成用于后台配置页面的模拟现场底图水印预览 DataURL
 */
export async function generateWatermarkPreviewDataUrl(
  config: PhotoWatermarkConfig,
  meta: WatermarkRenderMeta,
): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 540;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  // 绘制通用工程施工现场模拟渐变底图（不含任何特定行业图形）
  const bg = ctx.createLinearGradient(0, 0, 960, 540);
  bg.addColorStop(0, '#334155');
  bg.addColorStop(0.55, '#475569');
  bg.addColorStop(1, '#1e293b');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 960, 540);

  // 轻微网格参考线模拟测绘/施工画面
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.lineWidth = 1;
  for (let gx = 0; gx < 960; gx += 48) {
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, 540);
    ctx.stroke();
  }
  for (let gy = 0; gy < 540; gy += 48) {
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(960, gy);
    ctx.stroke();
  }
  ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.font = '600 18px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('施工现场影像水印实时预览画布', 480, 180);
  ctx.textAlign = 'left';

  const logoImg = config.customLogoDataUrl ? await loadImage(config.customLogoDataUrl) : null;
  renderWatermarkOnCanvas(ctx, canvas.width, canvas.height, config, meta, logoImg);
  return canvas.toDataURL('image/jpeg', 0.86);
}

/**
 * 将工程水印压印到上传的照片文件中（自动将长边限制在 2400px 以内）
 */
export async function applyPhotoWatermarkToFile(
  file: File,
  config: PhotoWatermarkConfig,
  meta: WatermarkRenderMeta,
): Promise<File> {
  if (!config.enabled || !file.type.startsWith('image/')) return file;
  const objUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objUrl);
    if (!img) return file;

    const maxEdge = 2400;
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;

    ctx.drawImage(img, 0, 0, w, h);
    const logoImg = config.customLogoDataUrl ? await loadImage(config.customLogoDataUrl) : null;
    renderWatermarkOnCanvas(ctx, w, h, config, meta, logoImg);

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    if (!blob) return file;
    const baseName = file.name.replace(/\.[^.]+$/, '');
    return new File([blob], `${baseName}_wm.jpg`, { type: 'image/jpeg' });
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

/**
 * 将用户上传的 Logo 图片压缩为 <= 36KB 的 PNG/WebP DataURL（满足 <= 48000 字符校验）
 */
export async function compressLogoToDataUrl(file: File): Promise<string> {
  const objUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objUrl);
    if (!img) throw new Error('无法解析所选 Logo 图片');
    const maxDim = 128;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 Canvas 压缩');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    let dataUrl = canvas.toDataURL('image/webp', 0.82);
    if (dataUrl.length > 46000) dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    if (dataUrl.length > 48000) throw new Error('Logo 压缩后仍超过限制，请选择更简单的图片');
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}
