import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { Check, Copy, Image as ImageIcon } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api } from '../api';
import { copyTextSafe, formatLocalPathForCopy } from '../utils/clipboard';

const REMARK_PLUGINS = [remarkGfm];
const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;

/**
 * CommonMark treats `\` before ASCII punctuation (e.g. `\.data`, `\.gemini`, `\_`, `\-`)
 * as a backslash escape inside `[label](destination)`, silently corrupting Windows paths
 * like `D:\app\.data\worktrees\foo.png` into `D:\app.data\worktrees\foo.png`.
 * Convert backslashes to forward slashes inside Windows-path Markdown link destinations
 * outside fenced code blocks and inline code spans before handing off to ReactMarkdown.
 */
export function normalizeWindowsMarkdownLinkPaths(markdown: string): string {
  if (!markdown || !markdown.includes('\\')) return markdown;
  const rewriteLine = (line: string): string => {
    // Preserve inline code spans (`...`) verbatim
    const parts = line.split(/(`+[^`]*`+)/g);
    for (let i = 0; i < parts.length; i += 2) {
      parts[i] = parts[i].replace(
        /(\!?\[[^\]]*\]\()(<)?((?:file:\/\/\/?)?(?:[A-Za-z]:\\|\.\.?\\)[^)>\r\n]+)(>)?(\))/g,
        (_m, prefix: string, lt: string | undefined, dest: string, gt: string | undefined, suffix: string) =>
          `${prefix}${lt || ''}${dest.replace(/\\/g, '/')}${gt || ''}${suffix}`
      );
    }
    return parts.join('');
  };

  const lines = markdown.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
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
      continue;
    }
    if (!inFence) {
      lines[i] = rewriteLine(lines[i]);
    }
  }
  return lines.join('\n');
}

function safeMarkdownUrlTransform(url: string): string {
  const trimmed = String(url || '').trim();
  if (!trimmed) return '';
  if (/^(?:https?:|mailto:|file:)/i.test(trimmed)) return trimmed;
  if (/^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i.test(trimmed)) return trimmed;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/') || trimmed.startsWith('#') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  const slashIdx = trimmed.search(/[\\/?#]/);
  // Allow relative paths without a dangerous URL scheme (also allow foo.vue:12 line suffixes)
  if (colonIdx === -1 || (slashIdx !== -1 && colonIdx > slashIdx)) {
    return trimmed;
  }
  if (/:\d+(?::\d+)?(?:$|[?#])/.test(trimmed) && !/^(?:javascript|vbscript|data):/i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

function stripHrefSuffix(href: string): string {
  let clean = href.trim();
  const hashIdx = clean.indexOf('#');
  if (hashIdx >= 0) clean = clean.slice(0, hashIdx);
  const qIdx = clean.indexOf('?');
  if (qIdx >= 0) clean = clean.slice(0, qIdx);
  clean = clean.replace(/:(\d+)(?::\d+)?$/, '');
  return clean;
}

function classifyHref(href?: string): 'external' | 'local-image' | 'local-file' {
  const raw = (href || '').trim();
  if (
    !raw ||
    /^(?:https?:|mailto:|data:)/i.test(raw) ||
    raw.startsWith('#') ||
    raw.startsWith('/api/')
  ) {
    return 'external';
  }
  const cleanPath = stripHrefSuffix(raw);
  if (LOCAL_IMAGE_EXT_RE.test(cleanPath)) {
    return 'local-image';
  }
  if (
    /^file:\/\//i.test(raw) ||
    /^[A-Za-z]:[\\/]/.test(raw) ||
    raw.startsWith('/') ||
    raw.startsWith('./') ||
    raw.startsWith('../') ||
    /\.[a-z0-9]{1,8}$/i.test(cleanPath)
  ) {
    return 'local-file';
  }
  return 'external';
}

function buildRunLocalImageUrl(runId: string, rawPath: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/local-image?path=${encodeURIComponent(rawPath)}`;
}

/**
 * Extract ordered, deduplicated previewable image items from Markdown content
 * (both `![alt](url)` images and `[label](local/screenshot.png)` links when `runId` is given)
 * so ImageLightbox can support prev/next navigation across all screenshots in a conversation.
 */
export function extractPreviewImagesFromMarkdown(
  markdown: string,
  runId?: string
): Array<{ src: string; caption?: string }> {
  if (!markdown) return [];
  const normalized = normalizeWindowsMarkdownLinkPaths(markdown);
  const results: Array<{ src: string; caption?: string }> = [];
  const seen = new Set<string>();
  const lines = normalized.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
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
      continue;
    }
    if (inFence) continue;

    // Strip inline code spans so code examples aren't misparsed as images;
    // parse balanced parentheses inside destinations so paths like `./shot(1).png` work cleanly.
    const parts = line.split(/(`+[^`]*`+)/g);
    for (let pIdx = 0; pIdx < parts.length; pIdx += 2) {
      const seg = parts[pIdx];
      let pos = 0;
      while (pos < seg.length) {
        const openBracket = seg.indexOf('[', pos);
        if (openBracket < 0) break;
        // Support balanced nested brackets inside alt/label text (e.g. `![[测试]报错.png](url)`)
        let bDepth = 1;
        let closeBracket = -1;
        for (let k = openBracket + 1; k < seg.length; k++) {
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
        if (closeBracket < 0) break;
        if (seg[closeBracket + 1] !== '(') {
          pos = closeBracket + 1;
          continue;
        }
        const isImg = openBracket > 0 && seg[openBracket - 1] === '!';
        const label = seg.slice(openBracket + 1, closeBracket).trim();
        let j = closeBracket + 2;
        let rawDest = '';
        if (seg[j] === '<') {
          const gt = seg.indexOf('>', j + 1);
          const closeP = gt >= 0 ? seg.indexOf(')', gt + 1) : -1;
          if (gt > j && closeP > gt) {
            rawDest = seg.slice(j + 1, gt).trim();
            pos = closeP + 1;
          } else {
            pos = closeBracket + 2;
            continue;
          }
        } else {
          let depth = 1;
          while (j < seg.length && depth > 0) {
            if (seg[j] === '(') depth++;
            else if (seg[j] === ')') depth--;
            if (depth > 0) rawDest += seg[j];
            j++;
          }
          pos = j;
          rawDest = rawDest.trim().replace(/\s+(?:"[^"]*"|'[^']*')$/, '').trim();
        }
        if (!rawDest) continue;
        const safeDest = safeMarkdownUrlTransform(rawDest);
        if (!safeDest) continue;

        let resolved = '';
        const kind = classifyHref(safeDest);
        if (runId && kind === 'local-image') {
          resolved = buildRunLocalImageUrl(runId, safeDest);
        } else if (isImg) {
          resolved = safeDest;
        }
        if (!resolved || seen.has(resolved)) continue;
        seen.add(resolved);
        const fileName = stripHrefSuffix(safeDest).split(/[\\/]/).filter(Boolean).pop() || '';
        const caption =
          label && fileName && label !== fileName
            ? `${label} (${fileName})`
            : label || fileName || undefined;
        results.push({ src: resolved, caption });
      }
    }
  }
  return results;
}

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children?: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const text = String(children ?? '').replace(/\n$/, '');
  const lang = className?.replace(/^language-/, '') || '';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="my-3 rounded-lg border border-[#27272A] bg-[#141417] text-[#F4F4F5] overflow-hidden">
      <div className="px-3.5 py-1.5 border-b border-[#27272A] bg-[#0E0E11] flex items-center justify-between text-[10.5px] font-mono text-[#A1A1AA]">
        <span>{lang || 'code'}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 hover:text-white transition cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="p-3.5 overflow-x-auto text-[11.5px] leading-relaxed font-mono">
        <code>{text}</code>
      </pre>
    </div>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children }) => (
    <h1 className="text-[16px] font-semibold tracking-[-0.02em] text-[#111113] mt-4 mb-2 pb-1.5 border-b border-[#E4E4E7]">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="text-[14.5px] font-semibold tracking-[-0.015em] text-[#111113] mt-3.5 mb-1.5 pb-1 border-b border-[#F0F0F2]">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="text-[13.5px] font-semibold text-[#111113] mt-3 mb-1">
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4 className="text-[12.5px] font-semibold text-[#27272A] mt-2.5 mb-1">
      {children}
    </h4>
  ),
  p: ({ children }) => <p className="my-1.5 leading-[1.72]">{children}</p>,
  ul: ({ children }) => (
    <ul className="list-disc pl-5 my-1.5 space-y-1">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="list-decimal pl-5 my-1.5 space-y-1">{children}</ol>
  ),
  li: ({ children }) => <li className="leading-[1.7]">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-2.5 pl-3.5 py-1.5 border-l-2 border-[#D4D4D8] bg-[#FAFAFA] text-[#52525B] rounded-r-md">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3.5 border-[#E4E4E7]" />,
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-[#2563EB] underline decoration-[#2563EB]/35 hover:text-[#1D4ED8] hover:decoration-[#1D4ED8] underline-offset-[3px] transition"
    >
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-lg border border-[#E4E4E7]">
      <table className="min-w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="bg-[#FAFAFA] text-[#3F3F46] font-semibold border-b border-[#E4E4E7]">
      {children}
    </thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-[#F0F0F2] bg-white">{children}</tbody>
  ),
  tr: ({ children }) => <tr className="hover:bg-[#FAFAFA]">{children}</tr>,
  th: ({ children }) => (
    <th className="px-3 py-2 text-left font-semibold text-[#111113] border-r border-[#F0F0F2] last:border-r-0">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="px-3 py-2 text-[#3F3F46] align-top border-r border-[#F0F0F2] last:border-r-0">
      {children}
    </td>
  ),
  pre: ({ children }) => <>{children}</>,
  img: ({ src, alt }) => (
    <img
      src={src}
      alt={alt || ''}
      loading="lazy"
      className="max-w-full max-h-96 rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] my-2 object-contain"
    />
  ),
  code: ({ node: _node, className, children, ...rest }) => {
    const raw = String(children ?? '');
    const isBlock = Boolean(className) || raw.includes('\n');
    if (isBlock) {
      return <CodeBlock className={className}>{children}</CodeBlock>;
    }
    return (
      <code
        {...rest}
        className="px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[#111113] font-mono text-[11.5px]"
      >
        {children}
      </code>
    );
  },
  strong: ({ children }) => (
    <strong className="font-semibold text-[#111113]">{children}</strong>
  ),
};

const InsideInteractiveContext = createContext(false);

function RunLocalImage({
  proxyUrl,
  rawPath,
  alt,
  onPreviewImg,
}: {
  proxyUrl: string;
  rawPath: string;
  alt?: string;
  onPreviewImg?: (url: string) => void;
}) {
  const insideInteractive = useContext(InsideInteractiveContext);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setFailed(false);
    setCopied(false);
  }, [proxyUrl]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  if (!failed) {
    return (
      <img
        src={proxyUrl}
        alt={alt || ''}
        loading="lazy"
        onError={() => setFailed(true)}
        className="max-w-full max-h-96 rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] my-2 object-contain"
      />
    );
  }

  const displayPath = formatLocalPathForCopy(rawPath);
  const fileName = displayPath.split(/[\\/]/).filter(Boolean).pop() || displayPath;
  const titleText = alt && alt.trim() && alt.trim() !== fileName ? alt.trim() : fileName;

  const handlePreviewClick = (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onPreviewImg?.(proxyUrl);
  };

  const handleCopyPath = async (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const ok = await copyTextSafe(displayPath || rawPath);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
  };

  const handleKeyActivate = (action: (e: KeyboardEvent) => void) => (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      action(e);
    }
  };

  return (
    <span
      data-testid="run-local-image-fallback"
      className="inline-flex items-center gap-2 max-w-full rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-2.5 py-1.5 my-1 text-xs text-[#52525B] align-middle flex-wrap"
    >
      <ImageIcon className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
      <span className="font-medium text-[#111113] truncate max-w-[260px]" title={titleText}>
        {titleText || '本地截图'}
      </span>
      {fileName && titleText !== fileName && (
        <span className="font-mono text-[11px] text-[#71717A] truncate max-w-[200px]" title={displayPath}>
          {fileName}
        </span>
      )}
      <span className="text-[11px] text-[#71717A]">· 无法内嵌预览</span>
      <span className="inline-flex items-center gap-1.5 shrink-0">
        {onPreviewImg &&
          (insideInteractive ? (
            <span
              role="button"
              tabIndex={0}
              onClick={handlePreviewClick}
              onKeyDown={handleKeyActivate(handlePreviewClick)}
              className="text-[11px] font-medium text-[#2563EB] hover:underline cursor-pointer"
            >
              查看原因
            </span>
          ) : (
            <button
              type="button"
              onClick={handlePreviewClick}
              className="text-[11px] font-medium text-[#2563EB] hover:underline cursor-pointer"
            >
              查看原因
            </button>
          ))}
        {insideInteractive ? (
          <span
            role="button"
            tabIndex={0}
            onClick={(e) => void handleCopyPath(e)}
            onKeyDown={handleKeyActivate((e) => void handleCopyPath(e))}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] text-[#3F3F46] cursor-pointer transition"
            title={`复制路径：${displayPath}`}
          >
            {copied ? (
              <>
                <Check className="w-3 h-3 text-emerald-600" />
                <span>已复制</span>
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                <span>复制路径</span>
              </>
            )}
          </span>
        ) : (
          <button
            type="button"
            onClick={(e) => void handleCopyPath(e)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] text-[#3F3F46] cursor-pointer transition"
            title={`复制路径：${displayPath}`}
          >
            {copied ? (
              <>
                <Check className="w-3 h-3 text-emerald-600" />
                <span>已复制</span>
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                <span>复制路径</span>
              </>
            )}
          </button>
        )}
      </span>
    </span>
  );
}

export const MarkdownView = memo(function MarkdownView({
  content,
  runId,
  onPreviewImg,
}: {
  content: string;
  runId?: string;
  onPreviewImg?: (url: string) => void;
}) {
  const [openFileErr, setOpenFileErr] = useState<{ text: string; path?: string } | null>(null);
  const [copiedErrPath, setCopiedErrPath] = useState(false);
  const errTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (errTimerRef.current) clearTimeout(errTimerRef.current);
    };
  }, []);

  const showFileErr = useCallback((text: string, rawPath?: string) => {
    setCopiedErrPath(false);
    setOpenFileErr({ text, path: rawPath ? formatLocalPathForCopy(rawPath) : undefined });
    if (errTimerRef.current) clearTimeout(errTimerRef.current);
    errTimerRef.current = setTimeout(() => setOpenFileErr(null), 6000);
  }, []);

  const components = useMemo<Components>(() => {
    if (!runId) return MARKDOWN_COMPONENTS;
    return {
      ...MARKDOWN_COMPONENTS,
      a: ({ href, children }) => {
        const kind = classifyHref(href);
        if (href && kind === 'local-image') {
          const proxyUrl = buildRunLocalImageUrl(runId, href);
          return (
            <InsideInteractiveContext.Provider value={true}>
              <button
                type="button"
                onClick={() => {
                  if (onPreviewImg) {
                    onPreviewImg(proxyUrl);
                  } else {
                    window.open(proxyUrl, '_blank', 'noopener,noreferrer');
                  }
                }}
                className="inline-flex items-center gap-1 align-baseline text-[#2563EB] underline decoration-[#2563EB]/35 hover:text-[#1D4ED8] hover:decoration-[#1D4ED8] underline-offset-[3px] cursor-pointer transition"
                title="点击预览本地截图"
              >
                <ImageIcon className="w-3 h-3 shrink-0 self-center opacity-80" />
                <span>{children}</span>
              </button>
            </InsideInteractiveContext.Provider>
          );
        }
        if (href && kind === 'local-file') {
          return (
            <InsideInteractiveContext.Provider value={true}>
              <button
                type="button"
                onClick={() => {
                  void api.openRunFile(runId, href).catch((err) => {
                    showFileErr(err instanceof Error ? err.message : String(err), href);
                  });
                }}
                className="inline text-left text-[#2563EB] underline decoration-[#2563EB]/35 hover:text-[#1D4ED8] hover:decoration-[#1D4ED8] underline-offset-[3px] cursor-pointer transition"
                title="在 VS Code 中打开本地文件"
              >
                {children}
              </button>
            </InsideInteractiveContext.Provider>
          );
        }
        return (
          <InsideInteractiveContext.Provider value={true}>
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-[#2563EB] underline decoration-[#2563EB]/35 hover:text-[#1D4ED8] hover:decoration-[#1D4ED8] underline-offset-[3px] transition"
            >
              {children}
            </a>
          </InsideInteractiveContext.Provider>
        );
      },
      img: ({ src, alt }) => {
        if (src && classifyHref(src) === 'local-image') {
          const proxyUrl = buildRunLocalImageUrl(runId, src);
          return (
            <RunLocalImage
              key={proxyUrl}
              proxyUrl={proxyUrl}
              rawPath={src}
              alt={alt}
              onPreviewImg={onPreviewImg}
            />
          );
        }
        return (
          <img
            src={src}
            alt={alt || ''}
            loading="lazy"
            className="max-w-full max-h-96 rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] my-2 object-contain"
          />
        );
      },
    };
  }, [runId, onPreviewImg, showFileErr]);

  const normalizedContent = useMemo(
    () => normalizeWindowsMarkdownLinkPaths(content),
    [content]
  );

  return (
    <div
      onClick={
        onPreviewImg
          ? (e) => {
              const target = e.target as HTMLElement;
              if (target.tagName === 'IMG') {
                const src = target.getAttribute('src') || (target as HTMLImageElement).src;
                if (src) onPreviewImg(src);
              }
            }
          : undefined
      }
      className={`text-[13px] text-[#27272A] leading-[1.72] space-y-2 break-words${
        onPreviewImg ? ' [&_img]:cursor-zoom-in' : ''
      }`}
    >
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={safeMarkdownUrlTransform}
        components={components}
      >
        {normalizedContent}
      </ReactMarkdown>
      {openFileErr && (
        <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
          <span className="min-w-0 break-all">{openFileErr.text}</span>
          {openFileErr.path && (
            <button
              type="button"
              onClick={() => {
                void copyTextSafe(openFileErr.path!).then((ok) => {
                  if (ok) setCopiedErrPath(true);
                });
              }}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-amber-300 bg-white hover:bg-amber-100 text-[10.5px] font-medium text-amber-900 shrink-0 cursor-pointer transition"
              title={`复制路径：${openFileErr.path}`}
            >
              {copiedErrPath ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
              <span>{copiedErrPath ? '已复制路径' : '复制路径'}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
});
