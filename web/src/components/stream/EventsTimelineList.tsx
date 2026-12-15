import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Image as ImageIcon,
  Loader2,
  MessageSquarePlus,
  ScanSearch,
  SlidersHorizontal,
  Terminal,
  User,
  Wrench,
} from 'lucide-react';
import type { RunEventRecord } from '../../types';
import { confirmDialog } from '../ConfirmDialogHost';
import { MarkdownView } from '../MarkdownView';
import {
  isIgnorableNoiseEvent,
  isProcessActivityEvent,
  isToolErrorEvent,
  parseMeta,
  summarizeActivityGroup,
} from './streamHelpers';

const UserMessageImageStrip = memo(function UserMessageImageStrip({
  filenames,
  onPreviewImage,
}: {
  filenames: string[];
  onPreviewImage?: (url: string) => void;
}) {
  const [brokenSet, setBrokenSet] = useState<Record<string, true>>({});
  if (filenames.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2 pt-1">
      {filenames.map((fn) => {
        const url = `/api/uploads/${encodeURIComponent(fn)}`;
        if (brokenSet[fn]) {
          return (
            <span
              key={fn}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E5E7EB] bg-white text-[10.5px] text-[#71717A]"
              title={`图片文件 ${fn} 已被清理或不存在`}
            >
              <ImageIcon className="w-3 h-3 opacity-70" />
              <span>图片已清理</span>
            </span>
          );
        }
        return (
          <button
            key={fn}
            type="button"
            onClick={() => onPreviewImage?.(url)}
            className="group relative rounded-lg border border-[#E4E4E7] hover:border-[#18181B] bg-white p-0.5 overflow-hidden transition cursor-zoom-in"
            title="点击查看大图"
          >
            <img
              src={url}
              alt={fn}
              loading="lazy"
              onError={() =>
                setBrokenSet((prev) => (prev[fn] ? prev : { ...prev, [fn]: true }))
              }
              className="h-20 max-w-[168px] min-w-[56px] object-cover rounded-md bg-white group-hover:opacity-95 transition"
            />
          </button>
        );
      })}
    </div>
  );
});

const AssistantMessageCard = memo(function AssistantMessageCard({
  ev,
  runId,
  serialNumber,
  canPostYunxiao,
  onPostYunxiao,
  onPreviewImage,
}: {
  ev: RunEventRecord;
  runId?: string;
  serialNumber?: string;
  canPostYunxiao?: boolean;
  onPostYunxiao?: (markdown: string) => Promise<void>;
  onPreviewImage?: (url: string) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const [posting, setPosting] = useState(false);
  const [posted, setPosted] = useState(false);
  const [postErr, setPostErr] = useState('');

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(ev.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  const handleExportMd = () => {
    const safeSerial = (serialNumber || 'ai-output').replace(/[^a-zA-Z0-9_-]+/g, '-');
    const blob = new Blob([ev.content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeSerial}-plan.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handlePostToYunxiao = async () => {
    if (!onPostYunxiao) return;
    const ok = await confirmDialog({
      title: '发表至云效评论',
      message: `确认将这份 AI 输出（约 ${ev.content.length} 字）直接发表为 ${serialNumber || '当前工作项'} 的云效评论吗？`,
      confirmLabel: '确认发表',
      tone: 'default',
    });
    if (!ok) return;
    setPosting(true);
    setPostErr('');
    try {
      await onPostYunxiao(ev.content);
      setPosted(true);
      setTimeout(() => setPosted(false), 3000);
    } catch (e) {
      setPostErr(e instanceof Error ? e.message : String(e));
    } finally {
      setPosting(false);
    }
  };

  const meta = useMemo(() => parseMeta(ev.meta), [ev.meta]);
  const isCrossDialogue = meta.isCrossDialogue === true;
  const actor = meta.actor === 'reviewer' ? 'reviewer' : meta.actor === 'coder' ? 'coder' : null;

  return (
    <div
      className={`group jdix-cv-auto animate-msg-enter w-full max-w-[920px] ${
        actor === 'reviewer'
          ? 'rounded-r-xl pl-4 pr-3 py-3 space-y-2.5'
          : actor === 'coder' && isCrossDialogue
            ? 'rounded-r-xl pl-4 pr-3 py-3 space-y-2.5'
            : 'py-2 space-y-2.5'
      }`}
      style={
        actor === 'reviewer'
          ? {
              borderLeft: '3px solid var(--reviewer)',
              backgroundColor: 'color-mix(in srgb, var(--reviewer-soft) 42%, var(--surface-editor))',
            }
          : actor === 'coder' && isCrossDialogue
            ? {
                borderLeft: '3px solid var(--accent)',
                backgroundColor: 'color-mix(in srgb, var(--accent-soft) 36%, var(--surface-editor))',
              }
            : undefined
      }
    >
      <div className="flex items-center justify-between text-[12px] font-semibold gap-2 flex-wrap">
        <span className="inline-flex items-center gap-2 flex-wrap" style={{ color: 'var(--ink-primary)' }}>
          {actor === 'reviewer' ? (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-semibold"
              style={{
                backgroundColor: 'var(--reviewer-soft)',
                border: '1px solid var(--reviewer-border)',
                color: 'var(--reviewer)',
              }}
            >
              <ScanSearch className="w-3 h-3" />
              Reviewer
            </span>
          ) : actor === 'coder' && isCrossDialogue ? (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-semibold"
              style={{
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              <Wrench className="w-3 h-3" />
              Coder
            </span>
          ) : (
            <span
              className="w-5 h-5 rounded-md inline-flex items-center justify-center"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <Bot className="w-3.5 h-3.5" />
            </span>
          )}
          <span>{ev.title}</span>
          {typeof meta.model === 'string' && meta.model && isCrossDialogue && (
            <span
              className="font-mono text-[11px] font-normal"
              style={{ color: 'var(--ink-muted)' }}
            >
              {meta.model}
            </span>
          )}
        </span>
        <div className="flex items-center gap-0.5 font-normal flex-wrap opacity-80 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10.5px] text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
          >
            <Code2 className="w-3 h-3" />
            <span>{showRaw ? '渲染视图' : '原文'}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10.5px] text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
          >
            {copied ? (
              <Check className="w-3 h-3 text-emerald-600 animate-pop-spring" />
            ) : (
              <Copy className="w-3 h-3" />
            )}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
          <button
            type="button"
            onClick={handleExportMd}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10.5px] text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
            title="导出为本地 .md Markdown 文件"
          >
            <Download className="w-3 h-3" />
            <span>.md</span>
          </button>
          {canPostYunxiao && onPostYunxiao && (
            <button
              type="button"
              disabled={posting}
              onClick={() => void handlePostToYunxiao()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10.5px] text-[#2563EB] hover:bg-[#EFF6FF] font-medium cursor-pointer disabled:opacity-50 transition"
              title="直接同步发表为当前云效工作项的评论"
            >
              {posting ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : posted ? (
                <Check className="w-3 h-3 text-emerald-600" />
              ) : (
                <MessageSquarePlus className="w-3 h-3" />
              )}
              <span>{posting ? '同步中...' : posted ? '已发云效' : '发到云效'}</span>
            </button>
          )}
          <span className="text-[#71717A] font-mono text-[10.5px] ml-1 tabular-nums">
            {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
          </span>
        </div>
      </div>

      {postErr && (
        <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-1.5">
          同步云效失败：{postErr}
        </div>
      )}

      {showRaw ? (
        <pre className="text-xs font-mono text-[#3F3F46] whitespace-pre-wrap break-words leading-relaxed bg-[#FAFAFA] p-3.5 rounded-lg border border-[#E4E4E7]">
          {ev.content}
        </pre>
      ) : (
        <MarkdownView content={ev.content} runId={runId} onPreviewImg={onPreviewImage} />
      )}
    </div>
  );
});

const CollapsibleBlock = memo(function CollapsibleBlock({
  iconKind,
  title,
  content,
  defaultOpen = false,
  forceExpanded,
  tone = 'zinc',
  compact = false,
}: {
  iconKind: 'thinking' | 'command' | 'tool' | 'error';
  title: string;
  content: string;
  defaultOpen?: boolean;
  forceExpanded?: boolean;
  tone?: 'zinc' | 'amber' | 'rose' | 'sky';
  compact?: boolean;
}) {
  const [open, setOpen] = useState(forceExpanded ?? defaultOpen);
  useEffect(() => {
    if (forceExpanded !== undefined) {
      setOpen(forceExpanded);
    }
  }, [forceExpanded]);
  const toneClass =
    tone === 'rose'
      ? 'border-rose-200 bg-rose-50 text-rose-800'
      : 'border-[#E4E4E7] bg-white text-[#52525B]';

  const icon =
    iconKind === 'thinking' ? (
      <Brain className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
    ) : iconKind === 'command' ? (
      <Terminal className="w-3.5 h-3.5 text-[#52525B] shrink-0" />
    ) : iconKind === 'tool' ? (
      <Wrench className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
    ) : (
      <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
    );

  return (
    <div className={`rounded-lg border ${toneClass} overflow-hidden`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`w-full flex items-center justify-between gap-2 text-left hover:bg-[#FAFAFA] transition cursor-pointer ${
          compact ? 'px-3 py-1.5 text-[11px]' : 'px-3.5 py-2 text-xs'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {icon}
          <span className="font-mono text-[11px] truncate">{title}</span>
        </div>
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-50" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-50" />
        )}
      </button>
      {open && content && (
        <pre className="px-3.5 pb-3 pt-2 text-[11px] font-mono whitespace-pre-wrap break-words border-t border-[#F0F0F2] max-h-72 overflow-y-auto bg-[#FAFAFA] text-[#3F3F46]">
          {content}
        </pre>
      )}
    </div>
  );
});

const ActivityGroupBlock = memo(function ActivityGroupBlock({
  events,
  isLive = false,
  forceExpanded = false,
}: {
  events: RunEventRecord[];
  isLive?: boolean;
  forceExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(forceExpanded);
  useEffect(() => {
    setExpanded(forceExpanded);
  }, [forceExpanded]);
  const isOpen = expanded;
  const stats = useMemo(() => summarizeActivityGroup(events), [events]);

  const breakdownParts: string[] = [];
  if (stats.toolOps > 0) breakdownParts.push(`工具 ${stats.toolOps}`);
  if (stats.cmdOps > 0) breakdownParts.push(`命令 ${stats.cmdOps}`);
  if (stats.thinkOps > 0) breakdownParts.push(`思考 ${stats.thinkOps}`);
  if (stats.toolErrOps > 0) breakdownParts.push(`重试/空路径 ${stats.toolErrOps}`);

  return (
    <div
      className="relative w-full max-w-[920px] rounded-lg overflow-hidden transition"
      style={{
        border: isLive ? '1px solid var(--accent-border)' : '1px solid var(--line)',
        backgroundColor: 'var(--surface-nav)',
      }}
    >
      {isLive && <div className="h-[2px] w-full jdix-live-filament" />}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full min-h-8 px-3 py-1.5 flex items-center justify-between gap-2 text-left text-[11.5px] transition cursor-pointer hover:bg-[var(--surface-hover)]"
        style={{ color: 'var(--ink-secondary)' }}
        title="点击展开查看期间的工具调用、命令执行与思考详情"
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          {isLive ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#2563EB] shrink-0" />
          ) : (
            <Wrench className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
          )}

          {stats.actorPrefix && (
            <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#3F3F46] text-[10px] font-medium shrink-0">
              {stats.actorPrefix}
            </span>
          )}

          {isLive ? (
            <span className="font-medium text-[#111113] truncate">
              正在执行：{stats.latestTitle || '工具调用'}
            </span>
          ) : (
            <span className="font-medium text-[#52525B] shrink-0">
              已折叠 {events.length} 条调用过程
            </span>
          )}

          {breakdownParts.length > 0 && (
            <span className="text-[10.5px] text-[#71717A] font-mono tabular-nums shrink-0">
              · {breakdownParts.join(' · ')}
            </span>
          )}

          {!isLive && stats.touchedFiles.length > 0 && (
            <span className="hidden md:inline-flex items-center gap-1 min-w-0 truncate">
              {stats.touchedFiles.map((f) => (
                <span
                  key={f}
                  className="px-1.5 py-0.5 rounded bg-[#FAFAFA] border border-[#E4E4E7] font-mono text-[10px] text-[#52525B] truncate max-w-[140px]"
                >
                  {f}
                </span>
              ))}
            </span>
          )}
        </div>

        <div className="inline-flex items-center gap-1 text-[10.5px] text-[#71717A] shrink-0">
          <span>{isOpen ? '收起' : '展开'}</span>
          {isOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </div>
      </button>

      {isOpen && (
        <div className="border-t border-[#E4E4E7] bg-[#FAFAFA] px-3 py-2.5 space-y-1.5">
          {events.map((ev) => {
            if (ev.kind === 'thinking') {
              return (
                <CollapsibleBlock
                  key={ev.seq}
                  iconKind="thinking"
                  title={ev.title || '思考过程'}
                  content={ev.content}
                  compact
                />
              );
            }
            if (ev.kind === 'command') {
              return (
                <CollapsibleBlock
                  key={ev.seq}
                  iconKind="command"
                  title={ev.title}
                  content={ev.content}
                  compact
                />
              );
            }
            if (isToolErrorEvent(ev)) {
              return (
                <CollapsibleBlock
                  key={ev.seq}
                  iconKind="error"
                  title={ev.title}
                  content={ev.content}
                  tone="rose"
                  compact
                />
              );
            }
            return (
              <CollapsibleBlock
                key={ev.seq}
                iconKind="tool"
                title={ev.title}
                content={ev.content}
                compact
              />
            );
          })}
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  if (prev.isLive !== next.isLive || prev.forceExpanded !== next.forceExpanded) return false;
  if (prev.events.length !== next.events.length) return false;
  if (prev.events.length === 0) return true;
  return (
    prev.events[0]?.seq === next.events[0]?.seq &&
    prev.events[prev.events.length - 1]?.seq === next.events[next.events.length - 1]?.seq
  );
});

type TimelineSegment =
  | { type: 'single'; ev: RunEventRecord }
  | { type: 'activity_group'; key: string; events: RunEventRecord[] };

const INITIAL_VISIBLE_SEGMENTS = 50;

export const EventsTimelineList = memo(function EventsTimelineList({
  events,
  runId,
  windowStartSeq = 0,
  serialNumber,
  canPostYunxiao,
  onPostYunxiao,
  onPreviewImage,
  isRunning = false,
  expandAllProcess = false,
}: {
  events: RunEventRecord[];
  runId?: string;
  windowStartSeq?: number;
  serialNumber: string;
  canPostYunxiao: boolean;
  onPostYunxiao?: (markdown: string) => Promise<void>;
  onPreviewImage?: (url: string) => void;
  isRunning?: boolean;
  expandAllProcess?: boolean;
}) {
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_SEGMENTS);
  const prevRunIdRef = useRef<string | undefined>(runId);
  const prevFirstSeqRef = useRef<number>(events[0]?.seq ?? 0);
  const prevWindowStartSeqRef = useRef<number>(windowStartSeq);

  useEffect(() => {
    setVisibleLimit(INITIAL_VISIBLE_SEGMENTS);
    prevRunIdRef.current = runId;
    prevFirstSeqRef.current = events[0]?.seq ?? 0;
    prevWindowStartSeqRef.current = windowStartSeq;
  }, [runId]);

  const segments = useMemo<TimelineSegment[]>(() => {
    const out: TimelineSegment[] = [];
    let buffer: RunEventRecord[] = [];

    const flush = () => {
      if (buffer.length === 0) return;
      if (buffer.length === 1) {
        out.push({ type: 'single', ev: buffer[0] });
      } else {
        out.push({
          type: 'activity_group',
          key: `grp-${buffer[0].seq}`,
          events: buffer,
        });
      }
      buffer = [];
    };

    for (const ev of events) {
      if (isIgnorableNoiseEvent(ev)) {
        continue;
      }
      if (isProcessActivityEvent(ev)) {
        buffer.push(ev);
      } else {
        flush();
        out.push({ type: 'single', ev });
      }
    }
    flush();
    return out;
  }, [events]);

  // When server pagination prepends older events (windowStartSeq or firstSeq decreases on the same run),
  // immediately reveal them instead of hiding them behind a second client collapse button.
  useEffect(() => {
    const firstSeq = events[0]?.seq ?? 0;
    const sameRun = prevRunIdRef.current === runId;
    const windowExpanded =
      prevWindowStartSeqRef.current > 0 &&
      windowStartSeq > 0 &&
      windowStartSeq < prevWindowStartSeqRef.current;
    const firstSeqDecreased =
      prevFirstSeqRef.current > 0 && firstSeq > 0 && firstSeq < prevFirstSeqRef.current;
    if (sameRun && (windowExpanded || firstSeqDecreased)) {
      setVisibleLimit((prev) => Math.max(prev, segments.length));
    }
    prevRunIdRef.current = runId;
    prevFirstSeqRef.current = firstSeq;
    prevWindowStartSeqRef.current = windowStartSeq;
  }, [runId, windowStartSeq, events, segments.length]);

  const hiddenCount = Math.max(0, segments.length - visibleLimit);
  const visibleSegments = hiddenCount > 0 ? segments.slice(hiddenCount) : segments;

  return (
    <>
      {hiddenCount > 0 && (
        <div className="flex items-center justify-center gap-2 py-1">
          <button
            type="button"
            onClick={() => setVisibleLimit((n) => n + 50)}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#52525B] hover:text-[#111113] transition cursor-pointer"
          >
            <span>加载更早 50 条记录（还有 {hiddenCount} 条已折叠）</span>
          </button>
          {hiddenCount > 50 && (
            <button
              type="button"
              onClick={() => setVisibleLimit(segments.length)}
              className="px-2.5 py-1 rounded-md text-[11px] font-medium text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
            >
              全部展开
            </button>
          )}
        </div>
      )}

      {visibleSegments.map((seg, idx) => {
        if (seg.type === 'activity_group') {
          const isLastAndLive = isRunning && idx === visibleSegments.length - 1;
          return (
            <ActivityGroupBlock
              key={seg.key}
              events={seg.events}
              isLive={isLastAndLive}
              forceExpanded={expandAllProcess}
            />
          );
        }

        const ev = seg.ev;
        const meta = parseMeta(ev.meta);

        if (ev.kind === 'system' && meta.isCrossBanner === true) {
          return (
            <div
              key={ev.seq}
              className="animate-msg-enter w-full max-w-[920px] rounded-lg px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
              style={{
                backgroundColor: 'var(--cross-banner-bg)',
                border: '1px solid var(--cross-banner-border)',
                color: 'var(--cross-banner-ink)',
              }}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <ArrowLeftRight
                  className="w-4 h-4 shrink-0"
                  style={{ color: 'var(--cross-banner-icon)' }}
                />
                <div className="min-w-0">
                  <div className="font-semibold truncate">{ev.title}</div>
                  <div
                    className="text-[11px] font-mono truncate"
                    style={{ color: 'var(--cross-banner-muted)' }}
                  >
                    {ev.content}
                  </div>
                </div>
              </div>
              <span
                className="text-[10.5px] font-mono shrink-0 tabular-nums"
                style={{ color: 'var(--cross-banner-muted)' }}
              >
                {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
              </span>
            </div>
          );
        }

        if (ev.kind === 'system' && meta.isCrossHandoff === true) {
          const toCoder = meta.to === 'coder';
          return (
            <div
              key={ev.seq}
              className="w-full max-w-[920px] rounded-lg px-3.5 py-2 flex items-center justify-between gap-3 text-xs"
              style={
                toCoder
                  ? {
                      backgroundColor: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                    }
                  : {
                      backgroundColor: 'var(--reviewer-soft)',
                      border: '1px solid var(--reviewer-border)',
                      color: 'var(--reviewer)',
                    }
              }
            >
              <div className="flex items-center gap-2 min-w-0">
                <ArrowLeftRight className="w-3.5 h-3.5 shrink-0" />
                <div className="min-w-0">
                  <div className="font-semibold">{ev.title}</div>
                  {ev.content && <div className="text-[11px] opacity-85">{ev.content}</div>}
                </div>
              </div>
              <span className="text-[10.5px] font-mono opacity-70 shrink-0 tabular-nums">
                {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
              </span>
            </div>
          );
        }

        if (ev.kind === 'system' && meta.isConfigSwitch === true) {
          return (
            <div
              key={ev.seq}
              className="mr-auto w-full max-w-[92%] rounded-lg border border-[#E4E4E7] bg-white px-4 py-2.5 flex items-start justify-between gap-3 text-xs text-[#3F3F46]"
            >
              <div className="flex items-start gap-2">
                <SlidersHorizontal className="w-3.5 h-3.5 text-[#71717A] shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-semibold text-[#111113]">{ev.title}</div>
                  <div className="font-mono text-[11px] text-[#71717A]">{ev.content}</div>
                </div>
              </div>
              <span className="text-[10.5px] font-mono text-[#71717A] shrink-0 tabular-nums">
                {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
              </span>
            </div>
          );
        }

        if (ev.kind === 'user') {
          const isCrossInterjection = meta.isCrossInterjection === true;
          const userImageFiles = Array.isArray(meta.userImageFiles)
            ? (meta.userImageFiles as unknown[]).filter(
                (x): x is string => typeof x === 'string' && x.trim().length > 0
              )
            : [];
          return (
            <div key={ev.seq} className="flex justify-end w-full">
              <div
                className="jdix-cv-auto animate-msg-enter w-fit max-w-[76%] min-w-[220px] rounded-xl rounded-tr-[4px] px-3.5 py-2.5 space-y-1.5"
                style={
                  isCrossInterjection
                    ? {
                        backgroundColor: 'var(--warning-soft)',
                        border: '1px solid var(--warning-border)',
                        borderLeft: '3px solid var(--warning)',
                        color: 'var(--ink-primary)',
                      }
                    : {
                        backgroundColor: 'var(--surface-subtle)',
                        border: '1px solid var(--line)',
                        color: 'var(--ink-primary)',
                      }
                }
              >
                <div
                  className="flex items-center justify-between gap-4 text-[11px] font-medium"
                  style={{ color: 'var(--ink-secondary)' }}
                >
                  <span className="font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--ink-muted)' }}>
                    {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    {isCrossInterjection && (
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] font-semibold"
                        style={{ backgroundColor: 'var(--warning)', color: 'var(--accent-on)' }}
                      >
                        人工裁决
                      </span>
                    )}
                    <span className="font-semibold" style={{ color: 'var(--ink-primary)' }}>
                      {ev.title}
                    </span>
                    <span
                      className="w-4 h-4 rounded-md inline-flex items-center justify-center"
                      style={{ backgroundColor: 'var(--primary)', color: 'var(--primary-on)' }}
                    >
                      <User className="w-2.5 h-2.5" />
                    </span>
                  </span>
                </div>
                <div
                  className="text-[13.5px] whitespace-pre-wrap break-words leading-[1.68]"
                  style={{ color: 'var(--ink-primary)' }}
                >
                  {ev.content}
                </div>
                {userImageFiles.length > 0 && (
                  <UserMessageImageStrip
                    filenames={userImageFiles}
                    onPreviewImage={onPreviewImage}
                  />
                )}
              </div>
            </div>
          );
        }

        if (ev.kind === 'message') {
          return (
            <AssistantMessageCard
              key={ev.seq}
              ev={ev}
              runId={runId}
              serialNumber={serialNumber}
              canPostYunxiao={canPostYunxiao}
              onPostYunxiao={onPostYunxiao}
              onPreviewImage={onPreviewImage}
            />
          );
        }

        if (ev.kind === 'thinking') {
          return (
            <div key={ev.seq} className="mr-auto w-full max-w-[92%]">
              <CollapsibleBlock
                iconKind="thinking"
                title={ev.title || '思考过程'}
                content={ev.content}
                defaultOpen={false}
                forceExpanded={expandAllProcess}
              />
            </div>
          );
        }

        if (ev.kind === 'command') {
          return (
            <div key={ev.seq} className="mr-auto w-full max-w-[92%]">
              <CollapsibleBlock
                iconKind="command"
                title={ev.title}
                content={ev.content}
                forceExpanded={expandAllProcess}
              />
            </div>
          );
        }

        if (ev.kind === 'tool_call' || ev.kind === 'tool_result') {
          return (
            <div key={ev.seq} className="mr-auto w-full max-w-[92%]">
              <CollapsibleBlock
                iconKind="tool"
                title={ev.title}
                content={ev.content}
                forceExpanded={expandAllProcess}
              />
            </div>
          );
        }

        if (ev.kind === 'error') {
          return (
            <div key={ev.seq} className="mr-auto w-full max-w-[92%]">
              <CollapsibleBlock
                iconKind="error"
                title={ev.title || '错误'}
                content={ev.content}
                defaultOpen={true}
                tone="rose"
              />
            </div>
          );
        }

        if (ev.kind === 'done') {
          const isWarnDone =
            meta.verdict === 'NEEDS_FIX' ||
            meta.stagnated === true ||
            /已中止|熔断|上限|中断/.test(ev.title || '');
          return (
            <div
              key={ev.seq}
              className={`mr-auto w-full max-w-[92%] rounded-xl border px-4 py-2.5 flex items-center justify-between gap-2 text-xs ${
                isWarnDone
                  ? 'border-amber-200 bg-amber-50/85 text-amber-900'
                  : 'border-emerald-200 bg-emerald-50/80 text-emerald-800'
              }`}
            >
              <div className="flex items-center gap-2">
                {isWarnDone ? (
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                )}
                <div>
                  <div className="font-semibold flex items-center gap-1.5 flex-wrap">
                    <span>{ev.title}</span>
                    {meta.verdict === 'PASS' && (
                      <span className="px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-mono">
                        PASS
                      </span>
                    )}
                    {meta.verdict === 'NEEDS_FIX' && (
                      <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-mono">
                        NEEDS_FIX
                      </span>
                    )}
                  </div>
                  {ev.content && <div className="text-[11px] opacity-85">{ev.content}</div>}
                </div>
              </div>
            </div>
          );
        }

        // system
        return (
          <div
            key={ev.seq}
            className="mr-auto w-full max-w-[92%] rounded-xl border border-[#E5E7EB] bg-white px-3.5 py-2 text-[11px] text-[#71717A]"
          >
            <span className="font-semibold text-[#3F3F46] mr-2">{ev.title}</span>
            <span className="whitespace-pre-wrap">{ev.content}</span>
          </div>
        );
      })}
    </>
  );
});
