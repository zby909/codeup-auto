import { memo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const REMARK_PLUGINS = [remarkGfm];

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

export const MarkdownView = memo(function MarkdownView({
  content,
  onPreviewImg,
}: {
  content: string;
  onPreviewImg?: (url: string) => void;
}) {
  return (
    <div
      onClick={
        onPreviewImg
          ? (e) => {
              const target = e.target as HTMLElement;
              if (target.tagName === 'IMG') {
                const src = (target as HTMLImageElement).src;
                if (src) onPreviewImg(src);
              }
            }
          : undefined
      }
      className={`text-[13px] text-[#27272A] leading-[1.72] space-y-2 break-words${
        onPreviewImg ? ' [&_img]:cursor-zoom-in' : ''
      }`}
    >
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {content}
      </ReactMarkdown>
    </div>
  );
});
