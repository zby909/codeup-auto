import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });
}

function cleanInlineHtml(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li)>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '• ')
      .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const MAX_TABLE_ROWS = 400;
const MAX_TABLE_COLS = 40;
const MAX_TABLE_CELL_CHARS = 2_000;
const MAX_TABLE_OUTPUT_CHARS = 200_000;

function convertTableToMarkdown(tableHtml: string): string {
  const rows: string[][] = [];
  const rowMatches = tableHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  let truncated = false;

  for (const rowHtml of rowMatches) {
    if (rows.length >= MAX_TABLE_ROWS) {
      truncated = true;
      break;
    }
    const cells: string[] = [];
    const cellRegex = /<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
    let m: RegExpExecArray | null;
    while ((m = cellRegex.exec(rowHtml)) !== null) {
      if (cells.length >= MAX_TABLE_COLS) {
        truncated = true;
        break;
      }
      let text = cleanInlineHtml(m[1])
        .replace(/\|/g, '\\|')
        .replace(/\r?\n/g, ' %%CELL_BR%% ')
        .trim();
      if (text.length > MAX_TABLE_CELL_CHARS) {
        text = `${text.slice(0, MAX_TABLE_CELL_CHARS)}…`;
        truncated = true;
      }
      cells.push(text);
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }

  if (rows.length === 0) return '';
  const colCount = Math.min(MAX_TABLE_COLS, Math.max(...rows.map((r) => r.length)));
  if (colCount === 0) return '';

  const padRow = (r: string[]) => {
    const out = r.slice(0, colCount);
    while (out.length < colCount) out.push('');
    return `| ${out.join(' | ')} |`;
  };

  const lines: string[] = [];
  let totalChars = 0;
  const pushLine = (line: string): boolean => {
    if (totalChars + line.length > MAX_TABLE_OUTPUT_CHARS && lines.length >= 2) {
      truncated = true;
      return false;
    }
    lines.push(line);
    totalChars += line.length + 1;
    return true;
  };

  pushLine(padRow(rows[0]));
  pushLine(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`);
  for (let i = 1; i < rows.length; i++) {
    if (!pushLine(padRow(rows[i]))) break;
  }
  const suffix = truncated ? '\n\n（注：原 HTML 表格体积较大，已按安全上限截断多余行列）\n\n' : '\n\n';
  return `\n\n${lines.join('\n')}${suffix}`;
}

function extractTextFromHtml(html: string): string {
  if (!html || !html.trim()) return '';

  let body = html;
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    body = bodyMatch[1];
  }

  // Strip non-content tags completely
  body = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '');

  // Convert innermost tables to Markdown tables first
  let prev = '';
  let guard = 0;
  while (prev !== body && guard < 10) {
    prev = body;
    guard++;
    body = body.replace(
      /<table\b[^>]*>(?:(?!<table\b)[\s\S])*?<\/table>/gi,
      (tbl) => convertTableToMarkdown(tbl)
    );
  }

  // Convert structural tags to readable markdown
  body = body
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => {
      const text = cleanInlineHtml(inner).replace(/\n+/g, ' ');
      return text ? `\n\n${'#'.repeat(Number(lvl))} ${text}\n\n` : '';
    })
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
      const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
      return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : '';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(?:p|div|section|article|header|footer|aside|blockquote|dt|dd|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeHtmlEntities(body);

  // Clean whitespace and collapse noisy empty lines
  const lines = decoded
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, ' ').replace(/\s*%%CELL_BR%%\s*/g, '<br/>').trim())
    .filter((l, idx, arr) => {
      if (l.length > 0) return true;
      // Keep single blank line between blocks
      return idx > 0 && arr[idx - 1].length > 0;
    });

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function decodeQuotedPrintableUtf8(input: string): string {
  // Remove soft line breaks: "=\r\n" or "=\n"
  const joined = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i];
    if (ch === '=' && i + 2 < joined.length && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const cp = joined.codePointAt(i)!;
      if (cp <= 0x7f) {
        bytes.push(cp);
      } else {
        const str = String.fromCodePoint(cp);
        for (const b of Buffer.from(str, 'utf8')) bytes.push(b);
        if (cp > 0xffff) i++;
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function extractTextFromMhtml(raw: string): { markdown: string; htmlPartCount: number } {
  const boundaryMatch = raw.match(/boundary\s*=\s*"?([^"\r\n;]+)"?/i);
  if (!boundaryMatch) {
    const fallback = extractTextFromHtml(raw);
    return { markdown: fallback, htmlPartCount: fallback ? 1 : 0 };
  }

  const boundary = boundaryMatch[1].trim();
  const parts = raw.split(`--${boundary}`);
  const extractedSections: string[] = [];
  const seenFingerprints = new Set<string>();

  for (const part of parts) {
    if (!part || part.startsWith('--')) continue;
    const sepIdx = part.search(/\r?\n\r?\n/);
    if (sepIdx < 0) continue;

    const headersRaw = part.slice(0, sepIdx);
    const bodyRaw = part.slice(sepIdx).replace(/^\r?\n\r?\n/, '');

    const ctMatch = headersRaw.match(/Content-Type:\s*([^\r\n;]+)/i);
    const contentType = (ctMatch?.[1] || '').trim().toLowerCase();
    if (contentType !== 'text/html') continue;

    const encMatch = headersRaw.match(/Content-Transfer-Encoding:\s*([^\r\n]+)/i);
    const encoding = (encMatch?.[1] || '').trim().toLowerCase();
    const locMatch = headersRaw.match(/Content-Location:\s*([^\r\n]+)/i);
    const location = (locMatch?.[1] || '').trim();

    let html = bodyRaw;
    if (encoding === 'quoted-printable') {
      html = decodeQuotedPrintableUtf8(bodyRaw);
    } else if (encoding === 'base64') {
      try {
        html = Buffer.from(bodyRaw.replace(/\s+/g, ''), 'base64').toString('utf8');
      } catch {
        html = bodyRaw;
      }
    }

    const text = extractTextFromHtml(html);
    if (text.length < 20) continue;

    const fp = crypto.createHash('sha256').update(text).digest('hex');
    if (seenFingerprints.has(fp)) continue;
    seenFingerprints.add(fp);

    const header = location ? `<!-- source: ${location} -->\n` : '';
    extractedSections.push(`${header}${text}`);
  }

  // Prefer the richest sections (often nested Axure iframe has the actual PRD table)
  extractedSections.sort((a, b) => b.length - a.length);

  return {
    markdown: extractedSections.join('\n\n---\n\n').trim(),
    htmlPartCount: extractedSections.length,
  };
}

export interface ExtractedAttachment {
  kind: 'html' | 'mhtml' | 'text';
  extractedText: string;
  charCount: number;
  preview: string;
  warning?: string;
}

export function extractAttachmentFile(
  filePath: string,
  originalName: string
): ExtractedAttachment {
  const ext = path.extname(originalName).toLowerCase();
  const raw = fs.readFileSync(filePath, 'utf8');

  if (ext === '.mhtml' || ext === '.mht') {
    const { markdown } = extractTextFromMhtml(raw);
    const warning =
      markdown.length < 80
        ? '提取到的正文较少，请确认保存的是包含 Axure 原型内容的完整网页（.mhtml）'
        : undefined;
    return {
      kind: 'mhtml',
      extractedText: markdown,
      charCount: markdown.length,
      preview: markdown.slice(0, 800),
      warning,
    };
  }

  if (ext === '.html' || ext === '.htm') {
    const markdown = extractTextFromHtml(raw);
    const warning =
      markdown.length < 80
        ? '提取到的正文极少（可能只保存了空白 SPA 网页外壳，例如在线原型平台外框）。建议在 Chrome 中右键正文区域选「另存为」或保存为「网页，单个文件 (.mhtml)」'
        : undefined;
    return {
      kind: 'html',
      extractedText: markdown,
      charCount: markdown.length,
      preview: markdown.slice(0, 800),
      warning,
    };
  }

  const trimmed = raw.trim();
  return {
    kind: 'text',
    extractedText: trimmed,
    charCount: trimmed.length,
    preview: trimmed.slice(0, 800),
  };
}
