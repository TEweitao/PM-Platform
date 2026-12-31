/**
 * @file 轻量级、零依赖且防 XSS 的 Markdown 转 HTML 渲染器
 * @description 支持标题、表格、围栏代码块、引用块、列表、分隔线及行内样式，适配工程 AI 助手输出格式
 */

/**
 * 转义 HTML 特殊字符，防止 XSS 注入
 * @param raw 原始文本
 * @returns 转义后的安全文本
 */
function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 渲染行内 Markdown 语法（行内代码、加粗、斜体、安全链接）
 * @param text 已经过 HTML 转义的单行或段落文本
 * @returns 渲染后的 HTML 片段
 */
function renderInline(text: string): string {
  // 先保护行内反引号代码，避免内部星号被误解析为加粗/斜体
  const codePlaceholders: string[] = [];
  let result = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // 渲染加粗（兼容模型偶发的尾部空格，例如 "**临期（7 日内） **"）
  result = result.replace(/\*\*([^*\n][^\n]*?)\*\*/g, (_m, inner: string) => {
    const trimmed = inner.trim();
    return trimmed ? `<strong>${trimmed}</strong>` : '';
  });

  // 渲染斜体
  result = result.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, (_m, prefix: string, inner: string) => {
    const trimmed = inner.trim();
    return trimmed ? `${prefix}<em>${trimmed}</em>` : `${prefix}*${inner}*`;
  });

  // 渲染安全链接（仅放行 http/https/站内相对路径，拦截 javascript: 等协议）
  result = result.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const safeUrl = url.trim();
    if (/^(https?:\/\/|\/)/i.test(safeUrl)) {
      return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    }
    return label;
  });

  // 还原行内代码占位符
  result = result.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codePlaceholders[Number(idx)] ?? '');
  return result;
}

/**
 * 拆分 Markdown 表格行单元格（忽略首尾管道符并去除空白）
 * @param line 表格单行文本
 * @returns 单元格文本数组
 */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

/**
 * 判断是否为 Markdown 表格分隔行（如 |---|---:|）
 * @param line 单行文本
 * @returns 是否为合法分隔行
 */
function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

/**
 * 将完整 Markdown 文本转换为带安全包裹结构的 HTML 字符串
 * @param md 原始 Markdown 文本
 * @returns 可直接用于 v-html 的 HTML 字符串
 */
export function renderMarkdown(md: string): string {
  if (!md) return '';

  // 统一换行符并预先进行全局 HTML 转义，从根源阻断 XSS
  const escaped = escapeHtml(md.replace(/\r\n?/g, '\n'));
  const lines = escaped.split('\n');
  const htmlBlocks: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // 1. 跳过空行
    if (!trimmed) {
      i += 1;
      continue;
    }

    // 2. 围栏代码块 ```
    const fenceMatch = /^```([^\s`]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      htmlBlocks.push(`<pre><code>${codeLines.join('\n')}</code></pre>`);
      continue;
    }

    // 3. 水平分隔线 --- / *** / ___
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      htmlBlocks.push('<hr />');
      i += 1;
      continue;
    }

    // 4. 标题 # ~ ####
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      htmlBlocks.push(`<h${level}>${renderInline(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // 5. GFM 表格（当前行含管道符且下一行为分隔行）
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      i += 2; // 跳过表头与分隔行
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows
            .map(
              (r) =>
                `<tr>${headers.map((_, colIdx) => `<td>${renderInline(r[colIdx] ?? '')}</td>`).join('')}</tr>`
            )
            .join('')}</tbody>`
        : '';
      htmlBlocks.push(
        `<div class="md-table-wrap"><div class="md-table-bar"><span>数据表格</span><button type="button" class="md-copy-tsv-btn">复制表格 (TSV)</button></div><table>${thead}${tbody}</table></div>`,
      );
      continue;
    }

    // 6. 引用块 > ...
    if (/^&gt;\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^&gt;\s?/.test(lines[i].trim())) {
        quoteLines.push(renderInline(lines[i].trim().replace(/^&gt;\s?/, '')));
        i += 1;
      }
      htmlBlocks.push(`<blockquote>${quoteLines.join('<br />')}</blockquote>`);
      continue;
    }

    // 7. 无序列表 - / * / +
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      htmlBlocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // 8. 有序列表 1. 2.
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i += 1;
      }
      htmlBlocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // 9. 普通段落（合并连续非块级文本行）
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (
        !cur ||
        /^```/.test(cur) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(cur) ||
        /^#{1,4}\s+/.test(cur) ||
        /^&gt;\s?/.test(cur) ||
        /^[-*+]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(renderInline(cur));
      i += 1;
    }
    htmlBlocks.push(`<p>${paraLines.join('<br />')}</p>`);
  }

  return htmlBlocks.join('\n');
}
