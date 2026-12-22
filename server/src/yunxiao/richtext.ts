import type { YunxiaoImageRef } from './types.js';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function escapeHtmlAttr(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function decodeHtmlNumericEntities(input: string): string {
  return decodeHtmlEntities(
    input
      .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#(\d+);?/g, (_m, dec: string) => {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
  );
}

const DANGEROUS_CONTAINER_TAG_RE =
  /<(script|style|iframe|object|embed|applet|form|svg|math|meta|link|base|template|noscript|portal|frameset|frame)\b[^>]*>[\s\S]*?<\/\1>/gi;
const DANGEROUS_SINGLE_TAG_RE =
  /<\/?(script|style|iframe|object|embed|applet|form|svg|math|meta|link|base|template|noscript|portal|frameset|frame|input|button|textarea|select|option)\b[^>]*\/?>/gi;
const ALLOWED_HTML_TAGS = new Set([
  'p',
  'br',
  'hr',
  'wbr',
  'div',
  'span',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'sub',
  'sup',
  'mark',
  'small',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'a',
  'img',
]);
const VOID_TAGS = new Set(['br', 'hr', 'img', 'wbr']);
const SAFE_CLASS_RE = /^[a-zA-Z0-9 _:/.\-[\]]+$/;
const SAFE_DIM_RE = /^\d{1,5}(?:px|%)?$/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[a-z0-9+/=]+$/i;

function isSafeUrl(rawVal: string, allowSafeDataImage: boolean): boolean {
  const decoded = decodeHtmlNumericEntities(rawVal).trim();
  if (!decoded) return false;
  const compact = decoded.replace(/[\u0000-\u0020]+/g, '');
  const lower = compact.toLowerCase();
  if (
    lower.startsWith('https://') ||
    lower.startsWith('http://') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('#') ||
    lower.startsWith('?') ||
    (lower.startsWith('/') && !lower.startsWith('//'))
  ) {
    return true;
  }
  if (allowSafeDataImage && SAFE_DATA_IMAGE_RE.test(compact)) {
    return true;
  }
  return false;
}

function parseTagAttributes(rawAttrs: string): Array<{ name: string; value: string }> {
  const attrs: Array<{ name: string; value: string }> = [];
  let i = 0;
  const len = rawAttrs.length;
  while (i < len) {
    while (i < len && (/[\s/]/.test(rawAttrs[i]))) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>"'`]/.test(rawAttrs[i])) i++;
    const name = rawAttrs.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(rawAttrs[i])) i++;
    let value = '';
    if (i < len && rawAttrs[i] === '=') {
      i++;
      while (i < len && /\s/.test(rawAttrs[i])) i++;
      if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        const quote = rawAttrs[i++];
        const valStart = i;
        while (i < len && rawAttrs[i] !== quote) i++;
        value = rawAttrs.slice(valStart, i);
        if (i < len && rawAttrs[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(rawAttrs[i])) i++;
        value = rawAttrs.slice(valStart, i);
      }
    }
    attrs.push({ name, value });
  }
  return attrs;
}

function sanitizeRichHtml(input: string): string {
  // Strip NUL bytes (used below for safe tag placeholders) and loop stripping dangerous tags/comments until stable
  let out = input.replace(/\u0000/g, '');
  for (let pass = 0; pass < 6; pass++) {
    const next = out
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(DANGEROUS_CONTAINER_TAG_RE, '')
      .replace(DANGEROUS_SINGLE_TAG_RE, '');
    if (next === out) break;
    out = next;
  }

  // Rebuild ONLY explicitly allowlisted HTML tags (including custom tags with _/-/: stripped completely)
  // and tokenize emitted safe tags so any stray/unclosed `<` or `>` is entity-escaped afterwards.
  const safeTags: string[] = [];
  out = out.replace(/<(\/?)([a-z][a-z0-9:_-]*)(?=[\s/>]|$)([^>]*)>/gi, (_full, slash: string, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_HTML_TAGS.has(tag)) {
      return '';
    }
    if (slash) {
      if (VOID_TAGS.has(tag)) return '';
      const idx = safeTags.push(`</${tag}>`) - 1;
      return `\u0000T${idx}\u0000`;
    }

    const parsedAttrs = parseTagAttributes(rawAttrs);
    const safePairs: string[] = [];
    let hasHref = false;

    for (const { name, value } of parsedAttrs) {
      const decodedVal = decodeHtmlEntities(value).trim();
      if (tag === 'a' && name === 'href') {
        hasHref = true;
        const safeHref = isSafeUrl(value, false) ? decodedVal : '#';
        safePairs.push(`href="${escapeHtmlAttr(safeHref)}"`);
      } else if (tag === 'img' && name === 'src') {
        if (isSafeUrl(value, true)) {
          safePairs.push(`src="${escapeHtmlAttr(decodedVal)}"`);
        }
      } else if (tag === 'img' && (name === 'alt' || name === 'title')) {
        safePairs.push(`${name}="${escapeHtmlAttr(decodedVal)}"`);
      } else if (tag === 'img' && (name === 'width' || name === 'height')) {
        if (SAFE_DIM_RE.test(decodedVal)) {
          safePairs.push(`${name}="${escapeHtmlAttr(decodedVal)}"`);
        }
      } else if (name === 'title') {
        safePairs.push(`title="${escapeHtmlAttr(decodedVal)}"`);
      } else if (name === 'class') {
        if (SAFE_CLASS_RE.test(decodedVal)) {
          safePairs.push(`class="${escapeHtmlAttr(decodedVal)}"`);
        }
      } else if ((tag === 'td' || tag === 'th') && (name === 'colspan' || name === 'rowspan')) {
        if (/^\d{1,3}$/.test(decodedVal)) {
          safePairs.push(`${name}="${decodedVal}"`);
        }
      } else if (tag === 'ol' && name === 'start') {
        if (/^\d{1,5}$/.test(decodedVal)) {
          safePairs.push(`start="${decodedVal}"`);
        }
      }
    }

    if (tag === 'a') {
      if (!hasHref) {
        safePairs.push('href="#"');
      }
      safePairs.push('target="_blank"', 'rel="noreferrer noopener"');
    }

    const attrOut = safePairs.length > 0 ? ` ${safePairs.join(' ')}` : '';
    const rebuilt = VOID_TAGS.has(tag) ? `<${tag}${attrOut} />` : `<${tag}${attrOut}>`;
    const idx = safeTags.push(rebuilt) - 1;
    return `\u0000T${idx}\u0000`;
  });

  // Escape any unclosed/malformed raw angle brackets left in text nodes before restoring safe tags
  out = out.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  out = out.replace(/\u0000T(\d+)\u0000/g, (_m, idxStr: string) => safeTags[Number(idxStr)] || '');

  return out;
}

function extractFileIdFromSrc(rawSrc: string): string | null {
  const src = rawSrc.replace(/&amp;/gi, '&').trim();
  try {
    const parsed = new URL(src, 'https://devops.aliyun.com');
    const fid = parsed.searchParams.get('fileIdentifier');
    if (fid) return fid;
  } catch {
    // ignore malformed URL
  }
  const m = src.match(/fileIdentifier=([a-zA-Z0-9._-]+)/);
  return m ? m[1] : null;
}

export function parseYunxiaoRichText(
  raw: string | null | undefined,
  workitemId: string
): { markdown: string; html: string; images: YunxiaoImageRef[] } {
  if (!raw || !raw.trim()) {
    return { markdown: '', html: '', images: [] };
  }

  let html = '';
  let plainFallback = raw;
  const imagesMap = new Map<string, YunxiaoImageRef>();

  const registerImage = (fileId: string, name?: string) => {
    if (!fileId) return;
    if (!imagesMap.has(fileId)) {
      imagesMap.set(fileId, {
        fileId,
        name: name || `image-${imagesMap.size + 1}.png`,
        proxyUrl: `/api/yunxiao/workitems/${encodeURIComponent(workitemId)}/files/${encodeURIComponent(fileId)}`,
      });
    }
  };

  // Try parsing Yunxiao RICHTEXT JSON wrapper: {"htmlValue": "...", "jsonMLValue": [...]}
  if (raw.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(raw) as {
        htmlValue?: string;
        jsonMLValue?: unknown;
      };
      if (typeof obj.htmlValue === 'string') {
        html = obj.htmlValue;
      }
      if (obj.jsonMLValue) {
        walkJsonML(obj.jsonMLValue, registerImage);
      }
    } catch {
      // treat as markdown or HTML string
    }
  }

  if (!html && /<[a-z][\s\S]*>/i.test(raw)) {
    html = raw;
  }

  if (html) {
    // Extract image tags from HTML and rewrite src to our local proxy
    const rewrittenHtml = sanitizeRichHtml(
      html.replace(/<img\b[^>]*>/gi, (tag) => {
        const srcMatch = tag.match(/\bsrc=["']([^"']+)["']/i);
        const altMatch = tag.match(/\b(?:alt|name|data-name)=["']([^"']+)["']/i);
        if (srcMatch) {
          const fid = extractFileIdFromSrc(srcMatch[1]);
          if (fid) {
            registerImage(fid, altMatch?.[1]);
            const ref = imagesMap.get(fid)!;
            return `<img src="${ref.proxyUrl}" alt="${escapeHtmlAttr(ref.name)}" class="rounded-lg border border-zinc-200 bg-zinc-50 max-w-full my-2" />`;
          }
        }
        return tag;
      })
    );

    const markdown = htmlToMarkdown(html, (src, alt) => {
      const fid = extractFileIdFromSrc(src);
      if (fid) {
        registerImage(fid, alt);
        const ref = imagesMap.get(fid)!;
        return `\n![${ref.name}](${ref.proxyUrl})\n`;
      }
      if (!isSafeUrl(src, true)) return '';
      return `\n![${alt || 'image'}](${src})\n`;
    });

    return {
      markdown: markdown.trim(),
      html: rewrittenHtml,
      images: Array.from(imagesMap.values()),
    };
  }

  // Plain text / Markdown: scan outside fenced code blocks & inline code so code examples are never rewritten
  // or misregistered, and rewrite Yunxiao `fileIdentifier=` image URLs to local authenticated proxy URLs.
  const rewrittenLines: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of plainFallback.split('\n')) {
    const trimmed = line.trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      rewrittenLines.push(line);
      continue;
    }
    if (inFence) {
      rewrittenLines.push(line);
      continue;
    }

    const parts = line.split(/(`+[^`]*`+)/g);
    for (let pIdx = 0; pIdx < parts.length; pIdx += 2) {
      const seg = parts[pIdx];
      let out = '';
      let pos = 0;
      while (pos < seg.length) {
        const bangIdx = seg.indexOf('![', pos);
        if (bangIdx < 0) {
          out += seg.slice(pos);
          break;
        }
        // Parse balanced [...] alt text (supports filenames like `[测试]报错.png`)
        let bDepth = 1;
        let closeBracket = -1;
        for (let k = bangIdx + 2; k < seg.length; k++) {
          if (seg[k] === '\\' && k + 1 < seg.length) {
            k++;
            continue;
          }
          if (seg[k] === '[') bDepth++;
          else if (seg[k] === ']') {
            bDepth--;
            if (bDepth === 0) {
              closeBracket = k;
              break;
            }
          }
        }
        if (closeBracket < 0 || seg[closeBracket + 1] !== '(') {
          out += seg.slice(pos, bangIdx + 2);
          pos = bangIdx + 2;
          continue;
        }
        const alt = seg.slice(bangIdx + 2, closeBracket);
        let j = closeBracket + 2;
        let rawDest = '';
        let endPos = -1;
        let suffixTitle = '';
        if (seg[j] === '<') {
          const gt = seg.indexOf('>', j + 1);
          const closeP = gt >= 0 ? seg.indexOf(')', gt + 1) : -1;
          if (gt > j && closeP > gt) {
            rawDest = seg.slice(j + 1, gt).trim();
            suffixTitle = seg.slice(gt + 1, closeP);
            endPos = closeP + 1;
          }
        } else {
          let depth = 1;
          let inner = '';
          while (j < seg.length && depth > 0) {
            if (seg[j] === '(') depth++;
            else if (seg[j] === ')') depth--;
            if (depth > 0) inner += seg[j];
            j++;
          }
          if (depth === 0) {
            endPos = j;
            const titleMatch = inner.match(/^([\s\S]*?)(\s+(?:"[^"]*"|'[^']*'))\s*$/);
            if (titleMatch) {
              rawDest = titleMatch[1].trim();
              suffixTitle = titleMatch[2];
            } else {
              rawDest = inner.trim();
            }
          }
        }
        if (endPos < 0 || !rawDest) {
          out += seg.slice(pos, closeBracket + 2);
          pos = closeBracket + 2;
          continue;
        }
        const fid = extractFileIdFromSrc(rawDest);
        if (fid) {
          registerImage(fid, alt);
          const ref = imagesMap.get(fid)!;
          out += seg.slice(pos, bangIdx);
          out += `![${alt || ref.name}](${ref.proxyUrl}${suffixTitle})`;
        } else {
          out += seg.slice(pos, endPos);
        }
        pos = endPos;
      }
      parts[pIdx] = out;
    }
    rewrittenLines.push(parts.join(''));
  }

  return {
    markdown: rewrittenLines.join('\n').trim(),
    html: '',
    images: Array.from(imagesMap.values()),
  };
}

function walkJsonML(
  node: unknown,
  registerImage: (fileId: string, name?: string) => void
): void {
  if (!Array.isArray(node)) return;
  const tag = node[0];
  const attrs = node[1];
  if (tag === 'img' && attrs && typeof attrs === 'object') {
    const rec = attrs as Record<string, unknown>;
    const src = typeof rec.src === 'string' ? rec.src : '';
    const name = typeof rec.name === 'string' ? rec.name : undefined;
    const fid = extractFileIdFromSrc(src);
    if (fid) registerImage(fid, name);
  }
  for (let i = 2; i < node.length; i++) {
    walkJsonML(node[i], registerImage);
  }
}

function htmlToMarkdown(
  html: string,
  onImage: (src: string, alt?: string) => string
): string {
  let out = html
    .replace(/<(script|style|iframe|object|embed|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\bsrc=["']([^"']+)["']/i);
    const altMatch = tag.match(/\b(?:alt|name)=["']([^"']+)["']/i);
    return srcMatch ? onImage(srcMatch[1], altMatch?.[1]) : '';
  });
  out = out.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
    const clean = text.replace(/<[^>]+>/g, '').trim();
    if (!isSafeUrl(href, false)) return clean;
    return clean ? `[${clean}](${href})` : href;
  });
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<\/(?:td|th)>/gi, ' | ');
  out = out.replace(/<\/(?:p|div|li|tr|h[1-6]|article|blockquote)>/gi, '\n');
  out = out.replace(/<li\b[^>]*>/gi, '- ');
  out = out.replace(/<h([1-6])\b[^>]*>/gi, (_m, lvl) => `${'#'.repeat(Number(lvl))} `);
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  out = out.replace(/<[^>]+>/g, '');
  out = decodeHtmlEntities(out);
  out = out.replace(/\n{3,}/g, '\n\n');
  return out;
}
