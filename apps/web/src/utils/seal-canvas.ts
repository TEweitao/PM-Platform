/**
 * @module web/utils/seal-canvas
 * @description 浏览器端 Canvas 电子印章处理工具：
 *              1. 上传印章图片一键去白底转为透明通道 PNG；
 *              2. 纯前端矢量绘制高清标准圆形/椭圆形工程专用章 PNG。
 */

/**
 * 将白底/浅灰底印章照片或扫描件转换为透明背景 PNG 文件
 * @param file 原始上传图片
 * @param threshold 亮度过滤阈值（默认 215，越大保留越浅的像素）
 */
export async function removeWhiteBgToPngFile(
  file: File,
  threshold = 215,
): Promise<{ file: File; previewUrl: string }> {
  const imgUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法读取印章图片'));
      el.src = imgUrl;
    });

    const maxSide = 600;
    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 上下文初始化失败');
    ctx.drawImage(img, 0, 0, w, h);

    const imgData = ctx.getImageData(0, 0, w, h);
    const data = imgData.data;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const brightness = (r + g + b) / 3;
      const maxDiff = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));

      // 偏白或浅灰中性底色直接设为透明，保留红章/蓝章等有色彩或深色线条像素
      if (brightness >= threshold && maxDiff < 38) {
        data[i + 3] = 0;
      } else if (brightness >= threshold - 25 && maxDiff < 25) {
        data[i + 3] = Math.round(data[i + 3] * 0.25);
      }
    }

    ctx.putImageData(imgData, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('导出 PNG 失败'))), 'image/png');
    });
    const outName = file.name.replace(/\.[^.]+$/, '') + '_transparent.png';
    const outFile = new File([blob], outName, { type: 'image/png' });
    return { file: outFile, previewUrl: canvas.toDataURL('image/png') };
  } finally {
    URL.revokeObjectURL(imgUrl);
  }
}

export interface OfficialSealOptions {
  /** 主体单位名称（沿上弧排布） */
  orgName: string;
  /** 章内副文（如：工程资料专用章） */
  subText: string;
  /** 底部编号（可选） */
  code?: string;
  /** 形状：标准圆形带五角星 / 椭圆形工程专用章 */
  shape: 'circle' | 'oval';
  /** 印泥主色（默认标准朱红） */
  color?: string;
}

/**
 * 纯 Canvas 绘制高清透明背景电子印章 PNG
 */
export async function generateOfficialSealPng(
  opts: OfficialSealOptions,
): Promise<{ file: File; previewUrl: string }> {
  const size = 480;
  const cx = size / 2;
  const cy = size / 2;
  const color = opts.color || '#d92121';
  const orgName = (opts.orgName || '示范工程建设单位').trim();
  const subText = (opts.subText || '工程专用章').trim();
  const code = (opts.code || '').trim();

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = opts.shape === 'oval' ? 360 : size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 上下文初始化失败');

  const centerY = canvas.height / 2;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;

  if (opts.shape === 'circle') {
    const outerR = 216;
    // 外圆环
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.arc(cx, centerY, outerR, 0, Math.PI * 2);
    ctx.stroke();

    // 细内圈
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(cx, centerY, outerR - 12, 0, Math.PI * 2);
    ctx.stroke();

    // 中心五角星
    drawStar(ctx, cx, centerY, 54, 21, color);

    // 环形单位文字（占约 240 度上弧）
    const chars = Array.from(orgName);
    const totalArc = Math.min(Math.PI * 1.48, Math.max(Math.PI * 0.75, chars.length * 0.19));
    const startAngle = -Math.PI / 2 - totalArc / 2;
    const step = chars.length > 1 ? totalArc / (chars.length - 1) : 0;
    const textR = outerR - 46;

    ctx.font = 'bold 34px "SimSun", "Songti SC", "Microsoft YaHei", serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    chars.forEach((ch, idx) => {
      const angle = chars.length === 1 ? -Math.PI / 2 : startAngle + idx * step;
      ctx.save();
      ctx.translate(cx + Math.cos(angle) * textR, centerY + Math.sin(angle) * textR);
      ctx.rotate(angle + Math.PI / 2);
      ctx.fillText(ch, 0, 0);
      ctx.restore();
    });

    // 中下部副文
    ctx.font = 'bold 26px "SimHei", "Microsoft YaHei", sans-serif';
    ctx.fillText(subText, cx, centerY + 105);

    if (code) {
      ctx.font = 'bold 18px "Arial", sans-serif';
      ctx.fillText(code, cx, centerY + 150);
    }
  } else {
    // 椭圆工程章
    const rx = 214;
    const ry = 152;
    ctx.lineWidth = 9;
    ctx.beginPath();
    ctx.ellipse(cx, centerY, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();

    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(cx, centerY, rx - 10, ry - 10, 0, 0, Math.PI * 2);
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 28px "SimSun", "Microsoft YaHei", serif';
    ctx.fillText(orgName.slice(0, 14), cx, centerY - 52);

    drawStar(ctx, cx, centerY - 4, 24, 10, color);

    ctx.font = 'bold 26px "SimHei", "Microsoft YaHei", sans-serif';
    ctx.fillText(subText, cx, centerY + 52);

    if (code) {
      ctx.font = 'bold 17px "Arial", sans-serif';
      ctx.fillText(code, cx, centerY + 95);
    }
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('导出 PNG 失败'))), 'image/png');
  });
  const safeName = `${orgName}_${subText}`.replace(/[\\/:*?"<>|\s]/g, '_') + '.png';
  return {
    file: new File([blob], safeName, { type: 'image/png' }),
    previewUrl: canvas.toDataURL('image/png'),
  };
}

function drawStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  color: string,
): void {
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const x = cx + Math.cos(angle) * r;
    const y = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}
