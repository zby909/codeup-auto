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

function sanitizeRichHtml(input: string): string {
  let out = input
    // Strip dangerous container elements completely
    .replace(/<(script|style|iframe|object|embed|applet|form|svg|math|meta|link|base)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|applet|form|svg|math|meta|link|base|input|button|textarea|select)\b[^>]*\/?>/gi, '')
    // Strip HTML comments that might smuggle markup
    .replace(/<!--[\s\S]*?-->/g, '');

  // Strip inline event handlers (on*="...", on*='...', on*=unquoted) and dangerous srcdoc/formaction
  out = out.replace(
    /\s+(?:on[a-z]+|srcdoc|formaction)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
    ''
  );

  // Neutralize javascript:/vbscript:/data:text/html URLs in href/src
  out = out.replace(
    /\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (full, attr, dqVal, sqVal) => {
      const val = (dqVal ?? sqVal ?? '').trim();
      const normalized = val.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
      if (
        normalized.startsWith('javascript:') ||
        normalized.startsWith('vbscript:') ||
        normalized.startsWith('data:text/html') ||
        normalized.startsWith('data:application/')
      ) {
        return `${attr}="#"`;
      }
      return full;
    }
  );

  // Force external links to open safely in a new tab
  out = out.replace(/<a\b([^>]*)>/gi, (_m, attrs: string) => {
    const cleaned = attrs
      .replace(/\s+target\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/\s+rel\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    return `<a${cleaned} target="_blank" rel="noreferrer noopener">`;
  });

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
      return `\n![${alt || 'image'}](${src})\n`;
    });

    return {
      markdown: markdown.trim(),
      html: rewrittenHtml,
      images: Array.from(imagesMap.values()),
    };
  }

  // Plain text / Markdown
  const mdImgRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = mdImgRegex.exec(plainFallback)) !== null) {
    const fid = extractFileIdFromSrc(match[2]);
    if (fid) {
      registerImage(fid, match[1]);
    }
  }

  return {
    markdown: plainFallback.trim(),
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
  let out = html;
  out = out.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\bsrc=["']([^"']+)["']/i);
    const altMatch = tag.match(/\b(?:alt|name)=["']([^"']+)["']/i);
    return srcMatch ? onImage(srcMatch[1], altMatch?.[1]) : '';
  });
  out = out.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
    const clean = text.replace(/<[^>]+>/g, '').trim();
    return clean ? `[${clean}](${href})` : href;
  });
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<\/(?:p|div|li|tr|h[1-6]|article|blockquote)>/gi, '\n');
  out = out.replace(/<li\b[^>]*>/gi, '- ');
  out = out.replace(/<h([1-6])\b[^>]*>/gi, (_m, lvl) => `${'#'.repeat(Number(lvl))} `);
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  out = out.replace(/<[^>]+>/g, '');
  out = decodeHtmlEntities(out);
  out = out.replace(/\n{3,}/g, '\n\n');
  return out;
}
