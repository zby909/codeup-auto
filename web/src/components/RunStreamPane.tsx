import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  ArrowRight,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Code2,
  Copy,
  Download,
  FolderOpen,
  GitBranch,
  ImagePlus,
  ListPlus,
  Loader2,
  MessageSquarePlus,
  Pencil,
  Play,
  RotateCcw,
  ScanSearch,
  Send,
  SlidersHorizontal,
  Square,
  Terminal,
  TerminalSquare,
  User,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import type {
  CliInfo,
  CrossReviewCheckpoint,
  OpenWorktreeTarget,
  PermissionMode,
  QueuedFollowupItem,
  RunEventRecord,
  RunMode,
  RunnerModelsCatalog,
  RunnerType,
  RunRecord,
  RunUsageTelemetry,
  StreamDeltaState,
  UploadedImage,
  WorkitemDetail,
} from '../types';
import { MarkdownView } from './MarkdownView';
import { getPermissionShortLabel, PermissionSelect } from './PermissionSelect';

interface FollowupPayload {
  message: string;
  mode?: RunMode;
  runner?: RunnerType;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  userImageFiles?: string[];
}

interface RunStreamPaneProps {
  run: RunRecord | null;
  events: RunEventRecord[];
  streamingDelta: StreamDeltaState | null;
  clis: CliInfo[];
  modelsCatalog: RunnerModelsCatalog | null;
  workitem?: WorkitemDetail | null;
  hasPendingContextSync?: boolean;
  crossCheckpoint?: CrossReviewCheckpoint | null;
  queuedFollowups?: QueuedFollowupItem[];
  onPostPlanToYunxiao?: (markdown: string) => Promise<void>;
  onContinue: (payload: FollowupPayload) => Promise<void>;
  onEnqueue?: (payload: FollowupPayload) => Promise<void>;
  onSteer?: (payload: FollowupPayload) => Promise<void>;
  onRunQueuedNow?: (itemId: string) => Promise<void>;
  onRemoveQueued?: (itemId: string) => Promise<QueuedFollowupItem | null>;
  onClearQueue?: () => Promise<void>;
  onResumeCrossReview?: () => Promise<void>;
  onAbort: () => Promise<void>;
  onGoToDiff: () => void;
}

function formatTok(n?: number): string {
  if (typeof n !== 'number') return '-';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function formatDuration(secs?: number): string {
  if (typeof secs !== 'number' || !Number.isFinite(secs) || secs < 0) return '';
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const totalSec = Math.round(secs);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s}s`;
}

function parseUsage(raw?: string): RunUsageTelemetry {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as RunUsageTelemetry;
  } catch {
    return {};
  }
}

function parseMeta(raw?: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function permissionLabel(runner: RunnerType, p?: PermissionMode): string {
  return getPermissionShortLabel(runner, p);
}

const AssistantMessageCard = memo(function AssistantMessageCard({
  ev,
  serialNumber,
  canPostYunxiao,
  onPostYunxiao,
}: {
  ev: RunEventRecord;
  serialNumber?: string;
  canPostYunxiao?: boolean;
  onPostYunxiao?: (markdown: string) => Promise<void>;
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
    const ok = window.confirm(
      `确认将这份 AI 输出（约 ${ev.content.length} 字）直接发表为 ${serialNumber || '当前工作项'} 的云效评论吗？`
    );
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
  const cardBorderCls =
    actor === 'reviewer'
      ? 'border-[#E5E7EB] border-l-[3px] border-l-[#052563] bg-white'
      : actor === 'coder' && isCrossDialogue
        ? 'border-[#E5E7EB] border-l-[3px] border-l-emerald-600 bg-white'
        : 'border-[#E5E7EB] bg-white';

  return (
    <div
      className={`jdix-cv-auto animate-msg-enter mr-auto w-full max-w-[92%] rounded-2xl rounded-tl-[6px] border ${cardBorderCls} px-5 py-4 space-y-3 transition-colors hover:border-[#D6DCE6]`}
    >
      <div className="flex items-center justify-between text-[11.5px] text-[#171717] font-semibold border-b border-[#F1F5F9] pb-2.5 gap-2 flex-wrap">
        <span className="inline-flex items-center gap-2 flex-wrap">
          {actor === 'reviewer' ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#052563] text-white text-[10px] font-semibold">
              <ScanSearch className="w-3 h-3" />
              Reviewer
            </span>
          ) : actor === 'coder' && isCrossDialogue ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-semibold">
              <Wrench className="w-3 h-3" />
              Coder
            </span>
          ) : (
            <span className="w-5 h-5 rounded-md bg-[#EEF4FF] text-[#0757F3] inline-flex items-center justify-center">
              <Bot className="w-3.5 h-3.5" />
            </span>
          )}
          <span>{ev.title}</span>
          {typeof meta.model === 'string' && meta.model && isCrossDialogue && (
            <span className="font-mono text-[10.5px] font-normal text-[#71717A]">
              {meta.model}
            </span>
          )}
        </span>
        <div className="flex items-center gap-1 font-normal flex-wrap">
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] text-[#71717A] hover:text-[#171717] hover:bg-[#F4F5F7] transition cursor-pointer"
          >
            <Code2 className="w-3 h-3" />
            <span>{showRaw ? '渲染视图' : '原文'}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] text-[#71717A] hover:text-[#171717] hover:bg-[#F4F5F7] transition cursor-pointer"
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
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] text-[#71717A] hover:text-[#171717] hover:bg-[#F4F5F7] transition cursor-pointer"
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
              className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] text-[#052563] hover:bg-[#EEF4FF] font-medium cursor-pointer disabled:opacity-50 transition"
              title="直接同步发表为当前云效工作项的评论"
            >
              {posting ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : posted ? (
                <Check className="w-3 h-3 text-emerald-600" />
              ) : (
                <MessageSquarePlus className="w-3 h-3 text-[#0757F3]" />
              )}
              <span>{posting ? '同步中...' : posted ? '已发云效' : '发到云效'}</span>
            </button>
          )}
          <span className="text-[#94A3B8] font-mono text-[10.5px] ml-1 tabular-nums">
            {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
          </span>
        </div>
      </div>

      {postErr && (
        <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-1.5">
          同步云效失败：{postErr}
        </div>
      )}

      {showRaw ? (
        <pre className="text-xs font-mono text-[#3F3F46] whitespace-pre-wrap break-words leading-relaxed bg-[#F8FAFC] p-3.5 rounded-xl border border-[#E5E7EB]">
          {ev.content}
        </pre>
      ) : (
        <MarkdownView content={ev.content} />
      )}
    </div>
  );
});

const CollapsibleBlock = memo(function CollapsibleBlock({
  iconKind,
  title,
  content,
  defaultOpen = false,
  tone = 'zinc',
  compact = false,
}: {
  iconKind: 'thinking' | 'command' | 'tool' | 'error';
  title: string;
  content: string;
  defaultOpen?: boolean;
  tone?: 'zinc' | 'amber' | 'rose' | 'sky';
  compact?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const toneClass =
    tone === 'rose'
      ? 'border-rose-200 bg-rose-50/75 text-rose-800'
      : 'border-[#E5E7EB] bg-white text-[#52525B]';

  const icon =
    iconKind === 'thinking' ? (
      <Brain className="w-3.5 h-3.5 text-[#94A3B8] shrink-0" />
    ) : iconKind === 'command' ? (
      <Terminal className="w-3.5 h-3.5 text-[#64748B] shrink-0" />
    ) : iconKind === 'tool' ? (
      <Wrench className="w-3.5 h-3.5 text-[#94A3B8] shrink-0" />
    ) : (
      <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
    );

  return (
    <div className={`rounded-xl border ${toneClass} overflow-hidden`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`w-full flex items-center justify-between gap-2 text-left hover:bg-[#F8FAFC] transition cursor-pointer ${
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
        <pre className="px-3.5 pb-3 pt-2 text-[11px] font-mono whitespace-pre-wrap break-words border-t border-[#F1F5F9] max-h-72 overflow-y-auto bg-[#F8FAFC] text-[#3F3F46]">
          {content}
        </pre>
      )}
    </div>
  );
});

const TOOL_ERROR_TITLE_RE =
  /^(?:\[[^\]]+\]\s*)?(?:[a-zA-Z0-9_.-]+\s*失败(?:\s*·.*)?|stderr)$/i;

const HARMLESS_STDERR_CONTENT_RE =
  /http:\s*TLS handshake error from 127\.0\.0\.1|client sent an HTTP request to an HTTPS server|Warning:\s*No project session found with id|creating a new session with that id/i;

function isToolErrorEvent(ev: RunEventRecord): boolean {
  const m = parseMeta(ev.meta);
  if (m.isToolError === true || m.isStderr === true) return true;
  if (ev.kind === 'error' && TOOL_ERROR_TITLE_RE.test((ev.title || '').trim())) {
    return true;
  }
  return false;
}

function isIgnorableNoiseEvent(ev: RunEventRecord): boolean {
  const t = (ev.title || '').trim();
  if (/^(?:\[[^\]]+\]\s*)?stderr$/i.test(t) && HARMLESS_STDERR_CONTENT_RE.test(ev.content || '')) {
    return true;
  }
  return false;
}

function isProcessActivityEvent(ev: RunEventRecord): boolean {
  return (
    ev.kind === 'tool_call' ||
    ev.kind === 'tool_result' ||
    ev.kind === 'command' ||
    ev.kind === 'thinking' ||
    isToolErrorEvent(ev)
  );
}

function summarizeActivityGroup(events: RunEventRecord[]): {
  actorPrefix: string;
  toolOps: number;
  cmdOps: number;
  thinkOps: number;
  toolErrOps: number;
  touchedFiles: string[];
  latestTitle: string;
} {
  let toolCalls = 0;
  let toolResults = 0;
  let cmdOps = 0;
  let thinkOps = 0;
  let toolErrOps = 0;
  const actorCounts = new Map<string, number>();
  const fileSet = new Set<string>();

  for (const ev of events) {
    if (isToolErrorEvent(ev)) {
      toolErrOps++;
      toolResults++;
    } else if (ev.kind === 'tool_call') toolCalls++;
    else if (ev.kind === 'tool_result') toolResults++;
    else if (ev.kind === 'command') cmdOps++;
    else if (ev.kind === 'thinking') thinkOps++;

    const t = ev.title || '';
    const actorMatch = t.match(/^\[([^\]]+)\]\s*/);
    if (actorMatch) {
      actorCounts.set(actorMatch[1], (actorCounts.get(actorMatch[1]) || 0) + 1);
    }
    const fileMatches = t.match(
      /[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|vue|css|scss|json|md|html|py|go|java|yml|yaml)\b/g
    );
    if (fileMatches) {
      for (const f of fileMatches) {
        if (fileSet.size < 3) fileSet.add(f);
      }
    }
  }

  let actorPrefix = '';
  let maxCount = 0;
  for (const [label, cnt] of actorCounts.entries()) {
    if (cnt > maxCount) {
      maxCount = cnt;
      actorPrefix = label;
    }
  }

  const latestTitle = (events[events.length - 1]?.title || '').replace(/^\[[^\]]+\]\s*/, '');
  const toolOps = Math.max(toolCalls, toolResults);
  return {
    actorPrefix,
    toolOps,
    cmdOps,
    thinkOps,
    toolErrOps,
    touchedFiles: Array.from(fileSet),
    latestTitle,
  };
}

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
      className={`relative mr-auto w-full max-w-[92%] rounded-xl border overflow-hidden transition ${
        isLive
          ? 'border-[#DCE8FF] bg-white shadow-[0_2px_10px_-4px_rgba(7,87,243,0.12)]'
          : 'border-dashed border-[#CBD5E1] bg-white/75 hover:bg-white hover:border-[#94A3B8]'
      }`}
    >
      {isLive && <div className="h-[2px] w-full jdix-live-filament" />}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-3.5 py-2 flex items-center justify-between gap-2 text-left text-[11px] text-[#64748B] transition cursor-pointer"
        title="点击展开查看期间的工具调用、命令执行与思考详情"
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          {isLive ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0757F3] shrink-0" />
          ) : (
            <Wrench className="w-3.5 h-3.5 text-[#94A3B8] shrink-0" />
          )}

          {stats.actorPrefix && (
            <span className="px-2 py-0.5 rounded-full bg-[#EEF4FF] text-[#052563] text-[10px] font-medium shrink-0">
              {stats.actorPrefix}
            </span>
          )}

          {isLive ? (
            <span className="font-medium text-[#171717] truncate">
              正在执行：{stats.latestTitle || '工具调用'}
            </span>
          ) : (
            <span className="font-medium text-[#52525B] shrink-0">
              已折叠 {events.length} 条调用过程
            </span>
          )}

          {breakdownParts.length > 0 && (
            <span className="text-[10.5px] text-[#94A3B8] font-mono tabular-nums shrink-0">
              · {breakdownParts.join(' · ')}
            </span>
          )}

          {!isLive && stats.touchedFiles.length > 0 && (
            <span className="hidden md:inline-flex items-center gap-1 min-w-0 truncate">
              {stats.touchedFiles.map((f) => (
                <span
                  key={f}
                  className="px-1.5 py-0.5 rounded-md bg-[#F8FAFC] border border-[#E5E7EB] font-mono text-[10px] text-[#64748B] truncate max-w-[140px]"
                >
                  {f}
                </span>
              ))}
            </span>
          )}
        </div>

        <div className="inline-flex items-center gap-1 text-[10.5px] text-[#94A3B8] shrink-0">
          <span>{isOpen ? '收起' : '展开'}</span>
          {isOpen ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
        </div>
      </button>

      {isOpen && (
        <div className="border-t border-[#E5E7EB] bg-[#F8FAFC] px-3 py-2.5 space-y-1.5">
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
});

type TimelineSegment =
  | { type: 'single'; ev: RunEventRecord }
  | { type: 'activity_group'; key: string; events: RunEventRecord[] };

const INITIAL_VISIBLE_SEGMENTS = 50;

const EventsTimelineList = memo(function EventsTimelineList({
  events,
  runId,
  serialNumber,
  canPostYunxiao,
  onPostYunxiao,
  isRunning = false,
  expandAllProcess = false,
}: {
  events: RunEventRecord[];
  runId?: string;
  serialNumber: string;
  canPostYunxiao: boolean;
  onPostYunxiao?: (markdown: string) => Promise<void>;
  isRunning?: boolean;
  expandAllProcess?: boolean;
}) {
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_SEGMENTS);

  useEffect(() => {
    setVisibleLimit(INITIAL_VISIBLE_SEGMENTS);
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
          // Stable key anchored on first event seq so live tool calls never unmount/remount the block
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

  const hiddenCount = Math.max(0, segments.length - visibleLimit);
  const visibleSegments = hiddenCount > 0 ? segments.slice(hiddenCount) : segments;

  return (
    <>
      {hiddenCount > 0 && (
        <div className="flex items-center justify-center gap-2 py-1">
          <button
            type="button"
            onClick={() => setVisibleLimit((n) => n + 50)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full border border-[#E5E7EB] bg-white hover:bg-[#F8FAFC] hover:border-[#CBD5E1] text-[11px] font-medium text-[#52525B] hover:text-[#052563] shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition cursor-pointer"
          >
            <span>加载更早 50 条记录（还有 {hiddenCount} 条已折叠）</span>
          </button>
          {hiddenCount > 50 && (
            <button
              type="button"
              onClick={() => setVisibleLimit(segments.length)}
              className="px-2.5 py-1 rounded-full text-[11px] font-medium text-[#71717A] hover:text-[#052563] hover:bg-[#EEF4FF] transition cursor-pointer"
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
              className="jdix-banner-sheen animate-msg-enter mr-auto w-full max-w-[92%] rounded-2xl bg-gradient-to-r from-[#052563] to-[#0A41B3] text-white px-4 py-3 flex items-center justify-between gap-3 text-xs shadow-[0_4px_16px_-4px_rgba(7,87,243,0.3)]"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <ArrowLeftRight className="w-4 h-4 text-[#93C5FD] shrink-0" />
                <div className="min-w-0">
                  <div className="font-semibold truncate">{ev.title}</div>
                  <div className="text-[11px] text-blue-100/85 font-mono truncate">{ev.content}</div>
                </div>
              </div>
              <span className="text-[10.5px] font-mono text-blue-200/80 shrink-0 tabular-nums">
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
              className={`mr-auto w-full max-w-[92%] rounded-xl border px-4 py-2.5 flex items-center justify-between gap-3 text-xs ${
                toCoder
                  ? 'border-emerald-200 bg-emerald-50/75 text-emerald-800'
                  : 'border-[#DCE8FF] bg-[#EEF4FF]/80 text-[#052563]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <ArrowLeftRight
                  className={`w-3.5 h-3.5 shrink-0 ${toCoder ? 'text-emerald-600' : 'text-[#0757F3]'}`}
                />
                <div className="min-w-0">
                  <div className="font-semibold">{ev.title}</div>
                  {ev.content && <div className="text-[11px] opacity-80">{ev.content}</div>}
                </div>
              </div>
              <span className="text-[10px] font-mono opacity-60 shrink-0 tabular-nums">
                {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
              </span>
            </div>
          );
        }

        if (ev.kind === 'system' && meta.isConfigSwitch === true) {
          return (
            <div
              key={ev.seq}
              className="mr-auto w-full max-w-[92%] rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] px-4 py-2.5 flex items-start justify-between gap-3 text-xs text-[#3F3F46]"
            >
              <div className="flex items-start gap-2">
                <SlidersHorizontal className="w-3.5 h-3.5 text-[#0757F3] shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-semibold text-[#171717]">{ev.title}</div>
                  <div className="font-mono text-[11px] text-[#71717A]">{ev.content}</div>
                </div>
              </div>
              <span className="text-[10.5px] font-mono text-[#94A3B8] shrink-0 tabular-nums">
                {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
              </span>
            </div>
          );
        }

        if (ev.kind === 'user') {
          return (
            <div key={ev.seq} className="flex justify-end w-full">
              <div className="jdix-cv-auto animate-msg-enter w-fit max-w-[78%] min-w-[240px] rounded-2xl rounded-tr-[6px] border border-[#C7DAFE] bg-[#EEF4FF]/95 text-[#171717] px-4 py-3 space-y-1.5 shadow-[0_2px_10px_-4px_rgba(7,87,243,0.14)]">
                <div className="flex items-center justify-between gap-4 text-[11px] text-[#52525B] font-medium">
                  <span className="text-[#71717A] font-mono text-[10.5px] tabular-nums">
                    {new Date(ev.created_at).toLocaleTimeString('zh-CN')}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="text-[#052563] font-semibold">{ev.title}</span>
                    <span className="w-4 h-4 rounded-full bg-[#052563] text-white inline-flex items-center justify-center">
                      <User className="w-2.5 h-2.5" />
                    </span>
                  </span>
                </div>
                <div className="text-[13px] text-[#171717] whitespace-pre-wrap break-words leading-[1.68]">
                  {ev.content}
                </div>
              </div>
            </div>
          );
        }

        if (ev.kind === 'message') {
          return (
            <AssistantMessageCard
              key={ev.seq}
              ev={ev}
              serialNumber={serialNumber}
              canPostYunxiao={canPostYunxiao}
              onPostYunxiao={onPostYunxiao}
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
              />
            </div>
          );
        }

        if (ev.kind === 'command') {
          return (
            <div key={ev.seq} className="mr-auto w-full max-w-[92%]">
              <CollapsibleBlock iconKind="command" title={ev.title} content={ev.content} />
            </div>
          );
        }

        if (ev.kind === 'tool_call' || ev.kind === 'tool_result') {
          return (
            <div key={ev.seq} className="mr-auto w-full max-w-[92%]">
              <CollapsibleBlock iconKind="tool" title={ev.title} content={ev.content} />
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
          return (
            <div
              key={ev.seq}
              className="mr-auto w-full max-w-[92%] rounded-xl border border-emerald-200 bg-emerald-50/80 px-4 py-2.5 flex items-center justify-between gap-2 text-xs text-emerald-800"
            >
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <div>
                  <div className="font-semibold">{ev.title}</div>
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

/**
 * Module-scoped per-run composer draft cache (capped to 50 entries) so switching tabs
 * preserves each run's unsent draft without leaking memory or crossing runs.
 */
const composerDraftsByRun = new Map<string, { text: string; images: UploadedImage[] }>();
const MAX_COMPOSER_DRAFT_CACHE = 50;

function saveComposerDraft(runId: string, draft: { text: string; images: UploadedImage[] }) {
  if (!runId) return;
  if (!draft.text && draft.images.length === 0) {
    composerDraftsByRun.delete(runId);
    return;
  }
  composerDraftsByRun.delete(runId);
  composerDraftsByRun.set(runId, draft);
  if (composerDraftsByRun.size > MAX_COMPOSER_DRAFT_CACHE) {
    const oldestKey = composerDraftsByRun.keys().next().value;
    if (oldestKey) composerDraftsByRun.delete(oldestKey);
  }
}

export function clearRunComposerDraft(runId: string): void {
  composerDraftsByRun.delete(runId);
}

/**
 * Isolated floating bottom composer so typing, pasting, and vertical
 * drag-resizing NEVER trigger re-renders of the timeline events or MarkdownView cards above.
 */
const RunComposer = memo(function RunComposer({
  run,
  clis,
  modelsCatalog,
  wasCrossInterrupted,
  crossCheckpoint,
  hasPendingContextSync,
  queuedFollowups,
  onContinue,
  onEnqueue,
  onSteer,
  onRunQueuedNow,
  onRemoveQueued,
  onClearQueue,
  onResumeCrossReview,
  onAfterSend,
  onGoToDiff,
}: {
  run: RunRecord;
  clis: CliInfo[];
  modelsCatalog: RunnerModelsCatalog | null;
  wasCrossInterrupted: boolean;
  crossCheckpoint: CrossReviewCheckpoint | null;
  hasPendingContextSync: boolean;
  queuedFollowups: QueuedFollowupItem[];
  onContinue: RunStreamPaneProps['onContinue'];
  onEnqueue?: RunStreamPaneProps['onEnqueue'];
  onSteer?: RunStreamPaneProps['onSteer'];
  onRunQueuedNow?: RunStreamPaneProps['onRunQueuedNow'];
  onRemoveQueued?: RunStreamPaneProps['onRemoveQueued'];
  onClearQueue?: RunStreamPaneProps['onClearQueue'];
  onResumeCrossReview?: () => Promise<void>;
  onAfterSend: () => void;
  onGoToDiff: () => void;
}) {
  const [followup, setFollowup] = useState(() => composerDraftsByRun.get(run.id)?.text || '');
  const [followupImages, setFollowupImages] = useState<UploadedImage[]>(
    () => composerDraftsByRun.get(run.id)?.images || []
  );
  const activeDraftRunIdRef = useRef<string>(run.id);
  const latestDraftRef = useRef<{ text: string; images: UploadedImage[] }>({
    text: followup,
    images: followupImages,
  });
  latestDraftRef.current = { text: followup, images: followupImages };
  const [uploadingImg, setUploadingImg] = useState(false);
  const [nextMode, setNextMode] = useState<RunMode>(run.mode || 'execute');
  const [nextRunner, setNextRunner] = useState<RunnerType>(run.runner || 'agy');
  const [nextModel, setNextModel] = useState<string>(run.model || '');
  const [nextEffort, setNextEffort] = useState<string>(run.effort || '');
  const [nextPerm, setNextPerm] = useState<PermissionMode>(run.permission_mode || 'workspace');
  const [sending, setSending] = useState<'send' | 'queue' | 'steer' | null>(null);
  const [busyQueueId, setBusyQueueId] = useState<string | null>(null);
  const [resumingCross, setResumingCross] = useState(false);
  const [err, setErr] = useState('');
  const [inputHeight, setInputHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('codeup_chatInputHeight'));
      if (Number.isFinite(saved) && saved >= 44 && saved <= 360) return saved;
    } catch {
      // ignore
    }
    return 56;
  });
  const [isResizingInput, setIsResizingInput] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  // Isolate unsent follow-up drafts per run.id across run switches AND tab/component unmounts
  useEffect(() => {
    if (activeDraftRunIdRef.current !== run.id) {
      saveComposerDraft(activeDraftRunIdRef.current, latestDraftRef.current);
      activeDraftRunIdRef.current = run.id;
      const saved = composerDraftsByRun.get(run.id);
      setFollowup(saved?.text || '');
      setFollowupImages(saved?.images || []);
      setErr('');
    }
  }, [run.id]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      saveComposerDraft(activeDraftRunIdRef.current, latestDraftRef.current);
    };
  }, []);

  useEffect(() => {
    setNextMode(run.mode);
    setNextRunner(run.runner);
    setNextModel(run.model || '');
    setNextEffort(run.effort || '');
    setNextPerm(run.permission_mode || 'workspace');
  }, [run.id, run.mode, run.runner, run.model, run.effort, run.permission_mode]);

  useEffect(() => {
    try {
      localStorage.setItem('codeup_chatInputHeight', String(inputHeight));
    } catch {
      // ignore
    }
  }, [inputHeight]);

  const handleStartInputResize = (e: React.MouseEvent) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startY = e.clientY;
    const startH = inputHeight;
    setIsResizingInput(true);
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      const next = Math.min(360, Math.max(44, startH + delta));
      setInputHeight(next);
    };
    const cleanup = () => {
      setIsResizingInput(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      window.removeEventListener('blur', cleanup);
      resizeCleanupRef.current = null;
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    window.addEventListener('blur', cleanup);
  };

  const runnerModels = modelsCatalog?.models?.[nextRunner] || [];
  const runnerDefaultModel = modelsCatalog?.defaults?.[nextRunner] || '';
  const selectedNextModelOption = useMemo(() => {
    if (nextModel) {
      return (
        runnerModels.find(
          (m) => m.id === nextModel || Object.values(m.variantMap || {}).includes(nextModel)
        ) || null
      );
    }
    if (!runnerDefaultModel) return runnerModels[0] || null;
    return (
      runnerModels.find(
        (m) =>
          m.id === runnerDefaultModel ||
          Object.values(m.variantMap || {}).includes(runnerDefaultModel)
      ) || null
    );
  }, [nextModel, runnerModels, runnerDefaultModel]);

  const runnerEfforts = useMemo(() => {
    if (selectedNextModelOption && Array.isArray(selectedNextModelOption.efforts)) {
      return selectedNextModelOption.efforts;
    }
    return modelsCatalog?.efforts?.[nextRunner] || [];
  }, [selectedNextModelOption, modelsCatalog, nextRunner]);

  useEffect(() => {
    if (nextEffort && runnerEfforts.length > 0 && !runnerEfforts.includes(nextEffort)) {
      setNextEffort('');
    }
  }, [nextEffort, runnerEfforts]);

  const isRunning = run.status === 'running';
  const willSwitchConfig = Boolean(
    nextRunner !== run.runner ||
      nextModel !== (run.model || '') ||
      nextEffort !== (run.effort || '') ||
      nextPerm !== (run.permission_mode || 'workspace')
  );

  const handleUploadFiles = async (files: File[]) => {
    const imgFiles = files.filter((f) => f.type.startsWith('image/'));
    if (imgFiles.length === 0) return;
    const targetRunId = run.id;
    setUploadingImg(true);
    setErr('');
    const added: UploadedImage[] = [];
    try {
      for (const file of imgFiles) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('读取图片失败'));
          reader.readAsDataURL(file);
        });
        const res = await api.uploadImage(dataUrl, file.name);
        added.push(res.image);
      }
    } catch (e) {
      if (activeDraftRunIdRef.current === targetRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (added.length > 0) {
        if (activeDraftRunIdRef.current === targetRunId) {
          setFollowupImages((prev) => [...prev, ...added]);
        } else {
          const prev = composerDraftsByRun.get(targetRunId) || { text: '', images: [] };
          saveComposerDraft(targetRunId, { text: prev.text, images: [...prev.images, ...added] });
        }
      }
      setUploadingImg(false);
    }
  };

  const buildCurrentPayload = (customMessage?: string, overrideMode?: RunMode): FollowupPayload | null => {
    const text = (customMessage ?? followup).trim();
    const imgFiles = customMessage ? [] : followupImages.map((i) => i.filename);
    if (!text && imgFiles.length === 0) return null;
    return {
      message: text || '请查看我附带的截图并按图调整。',
      mode: overrideMode ?? nextMode,
      runner: nextRunner,
      model: nextModel,
      effort: nextEffort,
      permissionMode: nextPerm,
      userImageFiles: imgFiles,
    };
  };

  const clearComposerDraft = (targetRunId: string) => {
    composerDraftsByRun.delete(targetRunId);
    if (activeDraftRunIdRef.current === targetRunId) {
      setFollowup('');
      setFollowupImages([]);
    }
  };

  const handleSendFollowup = async (customMessage?: string, overrideMode?: RunMode) => {
    const payload = buildCurrentPayload(customMessage, overrideMode);
    if (!payload) return;
    const reqRunId = run.id;
    setSending('send');
    setErr('');
    try {
      await onContinue(payload);
      if (!customMessage) clearComposerDraft(reqRunId);
      onAfterSend();
    } catch (e) {
      if (activeDraftRunIdRef.current === reqRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setSending(null);
    }
  };

  const handleQueueFollowup = async () => {
    const payload = buildCurrentPayload();
    if (!payload) return;
    const reqRunId = run.id;
    setSending('queue');
    setErr('');
    try {
      if (onEnqueue) {
        await onEnqueue(payload);
      } else {
        await onContinue(payload);
      }
      clearComposerDraft(reqRunId);
    } catch (e) {
      if (activeDraftRunIdRef.current === reqRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setSending(null);
    }
  };

  const handleSteerNow = async () => {
    const payload = buildCurrentPayload();
    if (!payload) return;
    const reqRunId = run.id;
    setSending('steer');
    setErr('');
    try {
      if (onSteer) {
        await onSteer(payload);
      } else {
        await onContinue(payload);
      }
      clearComposerDraft(reqRunId);
      onAfterSend();
    } catch (e) {
      if (activeDraftRunIdRef.current === reqRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setSending(null);
    }
  };

  const handleRunQueuedItemNow = async (itemId: string) => {
    if (!onRunQueuedNow) return;
    setBusyQueueId(itemId);
    setErr('');
    try {
      await onRunQueuedNow(itemId);
      onAfterSend();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyQueueId(null);
    }
  };

  const handleEditQueuedItem = async (item: QueuedFollowupItem) => {
    if (!onRemoveQueued) return;
    setBusyQueueId(item.id);
    setErr('');
    try {
      const removed = await onRemoveQueued(item.id);
      if (!removed) return;
      setFollowup((prev) => (prev.trim() ? `${removed.message}\n${prev}` : removed.message));
      if (removed.userImageFiles && removed.userImageFiles.length > 0) {
        setFollowupImages((prev) => {
          const seen = new Set(prev.map((x) => x.filename));
          const restored: UploadedImage[] = [];
          for (const fn of removed.userImageFiles || []) {
            if (!fn || seen.has(fn)) continue;
            seen.add(fn);
            restored.push({
              filename: fn,
              name: fn,
              size: 0,
              url: `/api/uploads/${encodeURIComponent(fn)}`,
            });
          }
          return [...restored, ...prev];
        });
      }
      if (removed.mode) setNextMode(removed.mode);
      if (removed.runner) setNextRunner(removed.runner);
      if (removed.model !== undefined) setNextModel(removed.model);
      if (removed.effort !== undefined) setNextEffort(removed.effort);
      if (removed.permissionMode) setNextPerm(removed.permissionMode);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyQueueId(null);
    }
  };

  const handleDeleteQueuedItem = async (itemId: string) => {
    if (!onRemoveQueued) return;
    setBusyQueueId(itemId);
    setErr('');
    try {
      await onRemoveQueued(itemId);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyQueueId(null);
    }
  };

  const effectiveNextDefaultEffort =
    selectedNextModelOption?.defaultEffort ||
    (runnerEfforts.length > 0 ? runnerEfforts[runnerEfforts.length - 1] : '');

  return (
    <div className="bg-[#F8FAFC]/55 px-6 pb-3.5 pt-2 shrink-0">
      <div className="w-full space-y-2">
        {!isRunning && run.mode === 'plan' && run.status === 'waiting_review' && (
          <div className="flex items-center justify-between gap-3 rounded-2xl border border-[#DCE8FF] bg-[#EEF4FF]/80 px-4 py-2.5">
            <div className="text-xs text-[#052563]">
              {run.workspace_mode === 'direct'
                ? '方案已生成！认可上方方案即可一键切换为「编码执行」在主目录当前分支直接写代码。'
                : '方案已生成！认可上方方案即可一键切换为「编码执行」在当前隔离分支直接写代码。'}
            </div>
            <button
              type="button"
              disabled={Boolean(sending)}
              onClick={() =>
                void handleSendFollowup(
                  '方案确认，请严格按照上方规划直接完成代码修改并执行必要校验。',
                  'execute'
                )
              }
              className="btn-jdix-primary px-4 py-1.5 text-xs shrink-0"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>确认方案 → 开始编码</span>
            </button>
          </div>
        )}

        {!isRunning && (run.status === 'failed' || run.status === 'aborted') && run.worktree_path && (
          <div className="flex items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50/90 px-4 py-2.5 flex-wrap">
            {crossCheckpoint && onResumeCrossReview ? (
              <>
                <div className="text-xs text-amber-950 min-w-0">
                  <span className="font-semibold">
                    双 AI 互审在「第 {crossCheckpoint.pass} 轮 ·{' '}
                    {crossCheckpoint.stage === 'coder' ? 'Coder 自动修复' : 'Reviewer 只读审查'}」处中断
                  </span>
                  <span className="text-amber-800/90">
                    （已保留代码改动与双方会话，续跑将自动衔接后续复核轮次）。
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={resumingCross || Boolean(sending)}
                    onClick={async () => {
                      setResumingCross(true);
                      setErr('');
                      try {
                        await onResumeCrossReview();
                        onAfterSend();
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : String(e));
                      } finally {
                        setResumingCross(false);
                      }
                    }}
                    className="btn-jdix-primary px-3.5 py-1.5 text-xs shrink-0"
                  >
                    {resumingCross ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Play className="w-3.5 h-3.5 fill-current" />
                    )}
                    <span>{resumingCross ? '续跑中...' : '一键断点续跑'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={onGoToDiff}
                    className="btn-jdix-secondary px-3 py-1.5 text-xs shrink-0"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5" />
                    <span>去审阅页重配</span>
                  </button>
                </div>
              </>
            ) : wasCrossInterrupted ? (
              <>
                <div className="text-xs text-amber-900">
                  双 AI 交叉验证被中断（已保留全部代码改动与互审配置），可一键前往「03 审阅与交付」重跑互审，或在下方直接给 Coder 发追问。
                </div>
                <button
                  type="button"
                  onClick={onGoToDiff}
                  className="btn-jdix-secondary px-3.5 py-1.5 text-xs shrink-0"
                >
                  <ArrowLeftRight className="w-3.5 h-3.5" />
                  <span>去审阅页重跑互审</span>
                </button>
              </>
            ) : (
              <>
                <div className="text-xs text-amber-900">
                  本轮执行未完成，可直接一键重试（保留现有
                  {run.workspace_mode === 'direct' ? '主目录当前分支' : '隔离 Worktree'}
                  、截图与附件上下文）。
                </div>
                <button
                  type="button"
                  disabled={Boolean(sending)}
                  onClick={() =>
                    void handleSendFollowup(
                      run.mode === 'plan'
                        ? '请继续完成上一步未完成的只读分析，并输出完整清晰的技术方案（Markdown 格式）。'
                        : '请继续完成上一步未完成的代码修改并进行校验。',
                      run.mode
                    )
                  }
                  className="btn-jdix-secondary px-3.5 py-1.5 text-xs shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>一键重试本轮</span>
                </button>
              </>
            )}
          </div>
        )}

        {(willSwitchConfig || hasPendingContextSync) && (
          <div className="flex items-center gap-2 flex-wrap">
            {hasPendingContextSync && (
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-800">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                <span>检测到「01 需求与补充」有新修改，下轮追问将自动同步给 AI</span>
              </div>
            )}
            {willSwitchConfig && (
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#EEF4FF] border border-[#DCE8FF] text-[11px] text-[#052563]">
                <SlidersHorizontal className="w-3 h-3 text-[#0757F3]" />
                <span>
                  下轮切换：{nextRunner.toUpperCase()} · {nextModel || runnerDefaultModel || '默认'} · 思考{' '}
                  {nextEffort || (effectiveNextDefaultEffort ? `最高(${effectiveNextDefaultEffort})` : '最高')} ·{' '}
                  {permissionLabel(nextRunner, nextPerm)}
                  {nextRunner !== run.runner ? '（将自动交接任务上下文）' : ''}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Floating JDIX Composer Card */}
        <div className="relative rounded-2xl bg-white border border-[#E5E7EB] shadow-[0_6px_24px_-6px_rgba(15,23,42,0.08)] focus-within:border-[#0757F3]/75 focus-within:shadow-[0_8px_28px_-6px_rgba(7,87,243,0.16)] transition">
          {/* Subtle top drag-resize bar (double-click to reset) */}
          <div
            onMouseDown={handleStartInputResize}
            onDoubleClick={() => setInputHeight(56)}
            title="上下拖动调整输入框高度（双击恢复默认 2 行）"
            className="group absolute -top-1.5 left-12 right-12 h-3 cursor-row-resize z-20 flex items-center justify-center"
          >
            <div
              className={`w-10 h-1 rounded-full transition-colors ${
                isResizingInput
                  ? 'bg-[#0757F3]'
                  : 'bg-[#CBD5E1] group-hover:bg-[#94A3B8]'
              }`}
            />
          </div>

          {/* Pending Follow-up Queue Tray */}
          {queuedFollowups.length > 0 && (
            <div
              className={`rounded-t-2xl border-b px-3.5 py-2 space-y-1.5 ${
                isRunning
                  ? 'bg-[#F8FAFC] border-[#E5E7EB]/80'
                  : 'bg-amber-50/75 border-amber-200/80'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span
                  className={`inline-flex items-center gap-1.5 font-medium ${
                    isRunning ? 'text-[#052563]' : 'text-amber-900'
                  }`}
                >
                  <Clock className={`w-3 h-3 ${isRunning ? 'text-[#0757F3]' : 'text-amber-600'}`} />
                  <span>
                    {isRunning
                      ? `待发送队列 (${queuedFollowups.length}) · 本轮完成后自动按序执行`
                      : `待发送队列已暂停 (${queuedFollowups.length}) · 可点「立即执行」继续或清空`}
                  </span>
                </span>
                {onClearQueue && (
                  <button
                    type="button"
                    disabled={Boolean(busyQueueId || sending)}
                    onClick={() => void onClearQueue()}
                    className="text-[11px] text-[#71717A] hover:text-rose-600 cursor-pointer disabled:opacity-40 transition"
                  >
                    清空
                  </button>
                )}
              </div>

              <div className="space-y-1 max-h-32 overflow-y-auto">
                {queuedFollowups.map((item, idx) => {
                  const isBusy = busyQueueId === item.id;
                  return (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[#E5E7EB]/90 bg-white px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <span className="px-1.5 py-0.5 rounded-md bg-[#EEF4FF] text-[#052563] font-mono text-[10px] font-semibold shrink-0">
                          #{idx + 1}
                        </span>
                        <span
                          className="text-[#27272A] truncate text-[11.5px]"
                          title={item.message}
                        >
                          {item.message}
                        </span>
                        {item.mode && item.mode !== run.mode && (
                          <span className="px-1.5 py-0.5 rounded-full bg-[#F4F5F7] text-[#52525B] text-[10px] shrink-0">
                            {item.mode === 'plan' ? '只读规划' : '编码执行'}
                          </span>
                        )}
                        {item.runner && item.runner !== run.runner && (
                          <span className="px-1.5 py-0.5 rounded-full bg-[#EEF4FF] text-[#052563] text-[10px] font-mono shrink-0">
                            {item.runner.toUpperCase()}
                          </span>
                        )}
                        {item.userImageFiles && item.userImageFiles.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-[10px] shrink-0">
                            {item.userImageFiles.length}张图
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={Boolean(busyQueueId || sending)}
                          onClick={() => void handleRunQueuedItemNow(item.id)}
                          title={
                            isRunning
                              ? '安全中止当前轮并立即插队执行此条追问'
                              : '立即执行此条追问'
                          }
                          className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-800 text-[10.5px] font-medium cursor-pointer disabled:opacity-40 transition"
                        >
                          {isBusy ? (
                            <Loader2 className="w-2.5 h-2.5 animate-spin" />
                          ) : (
                            <Zap className="w-2.5 h-2.5" />
                          )}
                          <span>立即执行</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyQueueId || sending)}
                          onClick={() => void handleEditQueuedItem(item)}
                          title="移回输入框修改"
                          className="p-1 rounded-full text-[#71717A] hover:text-[#052563] hover:bg-[#EEF4FF] cursor-pointer disabled:opacity-40 transition"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyQueueId || sending)}
                          onClick={() => void handleDeleteQueuedItem(item.id)}
                          title="移出队列"
                          className="p-1 rounded-full text-[#94A3B8] hover:text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-40 transition"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {followupImages.length > 0 && (
            <div className="flex flex-wrap gap-2 px-4 pt-3">
              {followupImages.map((img) => (
                <div
                  key={img.filename}
                  className="relative rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] p-0.5"
                >
                  <img
                    src={img.url}
                    alt={img.name}
                    className="h-12 w-16 object-cover rounded-lg bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setFollowupImages((prev) => prev.filter((x) => x.filename !== img.filename));
                      void api.deleteUploadedImage(img.filename).catch(() => {});
                    }}
                    className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-[#052563] text-white hover:bg-rose-600 flex items-center justify-center cursor-pointer transition"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            value={followup}
            rows={2}
            style={{ height: `${inputHeight}px` }}
            disabled={Boolean(sending) || !run.worktree_path}
            onChange={(e) => setFollowup(e.target.value)}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items || []);
              const files: File[] = [];
              for (const it of items) {
                if (it.type.startsWith('image/')) {
                  const f = it.getAsFile();
                  if (f) files.push(f);
                }
              }
              if (files.length > 0) {
                e.preventDefault();
                void handleUploadFiles(files);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (isRunning) {
                  if (e.ctrlKey || e.metaKey) {
                    void handleSteerNow();
                  } else {
                    void handleQueueFollowup();
                  }
                } else {
                  void handleSendFollowup();
                }
              }
            }}
            placeholder={
              !run.worktree_path
                ? '该任务 Worktree 已清理，请重新启动新运行'
                : isRunning
                  ? 'AI 正在回复中：可随时输入追问（Enter 加入排队 · Ctrl+Enter 立即打断执行 · Shift+Enter 换行）...'
                  : '继续追问、指出细节调整，或 Ctrl+V 粘贴截图（Enter 发送，Shift+Enter 换行，顶部横条可拖动调高）...'
            }
            className="w-full bg-transparent px-4 pt-3 pb-2 text-[13px] leading-relaxed text-[#171717] placeholder:text-[#94A3B8] focus:outline-none disabled:opacity-50 resize-none overflow-y-auto"
          />

          {/* Borderless Inline Controls Footer */}
          <div className="px-3 py-2 border-t border-[#F1F5F9] flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1 flex-wrap">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  if (files.length > 0) void handleUploadFiles(files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={Boolean(sending) || uploadingImg || !run.worktree_path}
                onClick={() => fileInputRef.current?.click()}
                className="p-1.5 rounded-full text-[#71717A] hover:text-[#052563] hover:bg-[#EEF4FF] disabled:opacity-40 cursor-pointer shrink-0 transition"
                title="上传或 Ctrl+V 粘贴截图"
              >
                {uploadingImg ? (
                  <Loader2 className="w-4 h-4 animate-spin text-[#0757F3]" />
                ) : (
                  <ImagePlus className="w-4 h-4" />
                )}
              </button>

              <span className="h-3.5 w-px bg-[#E5E7EB] mx-0.5" />

              <select
                value={nextRunner}
                onChange={(e) => {
                  const r = e.target.value as RunnerType;
                  setNextRunner(r);
                  setNextModel('');
                  setNextEffort('');
                }}
                disabled={Boolean(sending)}
                className="bg-transparent hover:bg-[#F4F5F7] focus:bg-[#F4F5F7] rounded-lg px-2 py-1 text-[11px] font-semibold text-[#171717] focus:outline-none cursor-pointer transition"
                title="本轮/下轮追问引擎"
              >
                {clis.map((c) => (
                  <option key={c.id} value={c.id} disabled={!c.available}>
                    {c.id.toUpperCase()}
                    {c.available ? '' : ' (未装)'}
                  </option>
                ))}
              </select>

              <select
                value={nextModel}
                onChange={(e) => {
                  setNextModel(e.target.value);
                  setNextEffort('');
                }}
                disabled={Boolean(sending)}
                className="bg-transparent hover:bg-[#F4F5F7] focus:bg-[#F4F5F7] rounded-lg px-2 py-1 text-[11px] font-mono text-[#52525B] max-w-[210px] truncate focus:outline-none cursor-pointer transition"
                title="切换本轮/下轮模型"
              >
                <option value="">
                  默认{runnerDefaultModel ? ` (${runnerDefaultModel})` : ''}
                </option>
                {runnerModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>

              {runnerEfforts.length > 0 && (
                <select
                  value={nextEffort}
                  onChange={(e) => setNextEffort(e.target.value)}
                  disabled={Boolean(sending)}
                  className="bg-transparent hover:bg-[#F4F5F7] focus:bg-[#F4F5F7] rounded-lg px-2 py-1 text-[11px] font-medium text-[#52525B] focus:outline-none cursor-pointer transition"
                  title="默认使用该模型真实支持的最高思考/推理档位"
                >
                  <option value="">
                    思考: 最高
                    {effectiveNextDefaultEffort ? ` (${effectiveNextDefaultEffort})` : ''}
                  </option>
                  {runnerEfforts.map((ef) => (
                    <option key={ef} value={ef}>
                      思考: {ef}
                    </option>
                  ))}
                </select>
              )}

              <PermissionSelect
                runner={nextRunner}
                value={nextPerm}
                onChange={setNextPerm}
                disabled={Boolean(sending)}
                size="xs"
                popoverDirection="up"
                variant="ghost"
              />

              <select
                value={nextMode}
                onChange={(e) => setNextMode(e.target.value as RunMode)}
                disabled={Boolean(sending)}
                className="bg-transparent hover:bg-[#F4F5F7] focus:bg-[#F4F5F7] rounded-lg px-2 py-1 text-[11px] font-medium text-[#52525B] focus:outline-none cursor-pointer transition"
                title="本轮/下轮追问模式"
              >
                <option value="plan">只读规划</option>
                <option value="execute">编码执行</option>
              </select>
            </div>

            {isRunning ? (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={
                    Boolean(sending) ||
                    (!followup.trim() && followupImages.length === 0) ||
                    !run.worktree_path
                  }
                  onClick={() => void handleSteerNow()}
                  title="安全中止当前轮并立即按此指令续跑 (Ctrl+Enter)"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium cursor-pointer transition shrink-0"
                >
                  {sending === 'steer' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Zap className="w-3.5 h-3.5 text-amber-600" />
                  )}
                  <span>{sending === 'steer' ? '切换中...' : '立即执行'}</span>
                </button>
                <button
                  type="button"
                  disabled={
                    Boolean(sending) ||
                    (!followup.trim() && followupImages.length === 0) ||
                    !run.worktree_path
                  }
                  onClick={() => void handleQueueFollowup()}
                  title="加入待发送队列，当前轮结束后自动按序执行 (Enter)"
                  className="btn-jdix-primary px-3.5 py-1.5 text-xs shrink-0"
                >
                  {sending === 'queue' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ListPlus className="w-3.5 h-3.5" />
                  )}
                  <span>{sending === 'queue' ? '排队中...' : '加入排队'}</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={
                  Boolean(sending) ||
                  (!followup.trim() && followupImages.length === 0) ||
                  !run.worktree_path
                }
                onClick={() => void handleSendFollowup()}
                className="btn-jdix-primary px-4 py-1.5 text-xs shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{sending === 'send' ? '发送中' : '发送'}</span>
              </button>
            )}
          </div>
        </div>

        {err && <div className="text-[11px] text-rose-600 px-1">{err}</div>}
      </div>
    </div>
  );
});

export const RunStreamPane = memo(function RunStreamPane({
  run,
  events,
  streamingDelta,
  clis,
  modelsCatalog,
  workitem,
  hasPendingContextSync = false,
  crossCheckpoint = null,
  queuedFollowups = [],
  onPostPlanToYunxiao,
  onContinue,
  onEnqueue,
  onSteer,
  onRunQueuedNow,
  onRemoveQueued,
  onClearQueue,
  onResumeCrossReview,
  onAbort,
  onGoToDiff,
}: RunStreamPaneProps) {
  const streamingText = streamingDelta?.text || '';
  const [openingTarget, setOpeningTarget] = useState<OpenWorktreeTarget | null>(null);
  const [openToast, setOpenToast] = useState('');
  const [openErr, setOpenErr] = useState('');
  const [expandAllProcess, setExpandAllProcess] = useState(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const openToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollContainerRef.current;
    if (!el) return;
    autoScrollRef.current = true;
    setShowJumpToBottom(false);
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleAfterSend = useCallback(() => {
    scrollToBottom(true);
  }, [scrollToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom <= 72;
    autoScrollRef.current = atBottom;
    setShowJumpToBottom((prev) => (prev === !atBottom ? prev : !atBottom));
  }, []);

  useEffect(() => {
    if (openToastTimerRef.current) {
      clearTimeout(openToastTimerRef.current);
      openToastTimerRef.current = null;
    }
    autoScrollRef.current = true;
    setShowJumpToBottom(false);
    setOpenErr('');
    setOpenToast('');
    setExpandAllProcess(false);
    requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => {
      if (openToastTimerRef.current) {
        clearTimeout(openToastTimerRef.current);
        openToastTimerRef.current = null;
      }
    };
  }, [run?.id]);

  useEffect(() => {
    if (!autoScrollRef.current) return;
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [events.length, streamingText.length]);

  const usage = useMemo(() => parseUsage(run?.last_usage), [run?.last_usage]);

  const liveActorLabel = useMemo(() => {
    if (streamingDelta?.label) return streamingDelta.label;
    if (!run || run.status !== 'running') return '';
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const m = parseMeta(ev.meta);
      if (m.isCrossDialogue === true) {
        if (ev.kind === 'done') return '';
        const actorRole = m.actor === 'reviewer' ? 'Reviewer' : m.actor === 'coder' ? 'Coder' : '';
        const runnerName =
          typeof m.runner === 'string' && m.runner
            ? m.runner.toUpperCase()
            : typeof m.reviewerRunner === 'string' && m.reviewerRunner
              ? m.reviewerRunner.toUpperCase()
              : '';
        const modelName =
          typeof m.model === 'string' && m.model
            ? m.model
            : typeof m.reviewerModel === 'string' && m.reviewerModel
              ? m.reviewerModel
              : '';
        const phase = typeof m.phaseLabel === 'string' ? m.phaseLabel : '';
        if (actorRole || runnerName) {
          const head = [actorRole, runnerName].filter(Boolean).join(' · ');
          const detail = [modelName ? `(${modelName})` : '', phase].filter(Boolean).join(' · ');
          return detail ? `${head} ${detail}` : head;
        }
        return '双 AI 交叉验证';
      }
      if (ev.kind === 'user' || ev.kind === 'system' || ev.kind === 'tool_call' || ev.kind === 'tool_result') {
        return '';
      }
    }
    return '';
  }, [streamingDelta?.label, run?.status, events]);

  const wasCrossInterrupted = useMemo(() => {
    if (!run || (run.status !== 'aborted' && run.status !== 'failed')) return false;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const m = parseMeta(ev.meta);
      if (m.isInterruptedCross === true) return true;
      // Skip legacy server-restart error event without cross meta to inspect the actual interrupted turn
      if (ev.kind === 'error' && m.isCrossDialogue !== true && ev.title.startsWith('进程中断')) {
        continue;
      }
      if (m.isCrossDialogue === true) {
        return ev.kind !== 'done' || ev.title.includes('已中止');
      }
      return false;
    }
    return false;
  }, [run?.status, events]);

  if (!run) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-10 text-center bg-[#F8FAFC]/55 space-y-3">
        <div className="w-12 h-12 rounded-2xl bg-[#EEF4FF] border border-[#DCE8FF] flex items-center justify-center">
          <Bot className="w-5 h-5 text-[#0757F3]" />
        </div>
        <div className="font-serif text-[18px] font-medium tracking-[-0.015em] text-[#171717]">
          尚未启动 AI 执行
        </div>
        <div className="text-xs text-[#71717A] max-w-md leading-relaxed">
          在顶部配置栏选好本地仓库与 AI 引擎（默认启用各模型最高思考档位），建议先点「只读出方案」读懂需求与代码，确认后再一键进入「开始编码」。
        </div>
      </div>
    );
  }

  const isRunning = run.status === 'running';
  const displayedModel =
    run.actual_model ||
    run.model ||
    modelsCatalog?.defaults?.[run.runner] ||
    '本机默认模型';
  const displayedEffort = run.actual_effort || run.effort || 'max';
  const hasUsageStats =
    typeof usage.input_tokens === 'number' ||
    typeof usage.output_tokens === 'number' ||
    typeof usage.thinking_tokens === 'number';
  const canPostYunxiao = Boolean(workitem && !workitem.isLocal && onPostPlanToYunxiao);

  const handleOpenExternal = async (target: OpenWorktreeTarget) => {
    if (!run.worktree_path) return;
    setOpeningTarget(target);
    setOpenErr('');
    setOpenToast('');
    try {
      await api.openRunWorktree(run.id, target);
      const label =
        target === 'vscode'
          ? '已调用 VS Code 打开工作目录'
          : target === 'explorer'
            ? '已在资源管理器中打开目录'
            : '已在终端中打开当前目录';
      setOpenToast(label);
      if (openToastTimerRef.current) clearTimeout(openToastTimerRef.current);
      openToastTimerRef.current = setTimeout(() => setOpenToast(''), 2500);
    } catch (e) {
      setOpenErr(e instanceof Error ? e.message : String(e));
    } finally {
      setOpeningTarget(null);
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[#F8FAFC]/55">
      {/* Crisp Single-line Telemetry & Action Ribbon */}
      <div className="px-6 py-1.5 border-b border-[#E5E7EB] bg-white flex items-center justify-between gap-2 text-[11px] shrink-0 flex-wrap xl:flex-nowrap">
        <div className="flex items-center gap-1.5 text-[#71717A] min-w-0 overflow-hidden">
          {/* Branch */}
          <span
            className={`inline-flex items-center gap-1 font-mono shrink-0 ${
              run.workspace_mode === 'direct' ? 'text-amber-700 font-medium' : 'text-[#3F3F46]'
            }`}
            title={run.worktree_path || ''}
          >
            <GitBranch className="w-3 h-3 shrink-0 opacity-75" />
            <span className="truncate max-w-[155px] 2xl:max-w-[220px]">
              {run.workspace_mode === 'direct'
                ? `主目录 · ${run.branch_name || '当前分支'}`
                : run.branch_name || '准备分支...'}
            </span>
          </span>

          <span className="text-[#CBD5E1] shrink-0">·</span>

          {/* Engine / Model / Effort */}
          <span
            className="inline-flex items-center gap-1.5 min-w-0"
            title={`${
              usage.verified
                ? 'CLI 运行时已回传确认当前模型'
                : '当前请求/默认模型（CLI 完成后将同步实测确认）'
            } · ${
              run.mode === 'plan'
                ? '只读规划'
                : `编码 · ${permissionLabel(run.runner, run.permission_mode)}`
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                usage.verified ? 'bg-emerald-500' : 'bg-[#94A3B8]'
              }`}
            />
            <span className="uppercase font-semibold text-[#52525B] shrink-0">{run.runner}</span>
            <span className="font-mono text-[#052563] font-medium truncate max-w-[150px] 2xl:max-w-[220px]">
              {displayedModel}
            </span>
            <span className="text-[#71717A] shrink-0">({displayedEffort})</span>
          </span>

          {/* Mode & Permission on ultra-wide */}
          <span className="text-[#CBD5E1] hidden 2xl:inline shrink-0">·</span>
          <span className="text-[#71717A] hidden 2xl:inline shrink-0">
            {run.mode === 'plan'
              ? '只读规划'
              : `编码 · ${permissionLabel(run.runner, run.permission_mode)}`}
          </span>

          {/* Token Telemetry */}
          {hasUsageStats && (
            <>
              <span className="text-[#CBD5E1] hidden lg:inline shrink-0">·</span>
              <span
                className="hidden lg:inline-flex items-center gap-1.5 font-mono text-[10.5px] text-[#71717A] tabular-nums shrink-0"
                title={`输入: ${usage.input_tokens ?? '-'} | 缓存命中: ${usage.cache_read_tokens ?? '-'} | 思考: ${usage.thinking_tokens ?? '-'} | 输出: ${usage.output_tokens ?? '-'}`}
              >
                {typeof usage.thinking_tokens === 'number' && (
                  <span className="text-[#052563] font-medium">
                    思考 {formatTok(usage.thinking_tokens)}
                  </span>
                )}
                <span>
                  入 {formatTok(usage.input_tokens)} / 出 {formatTok(usage.output_tokens)}
                </span>
                {typeof usage.duration_seconds === 'number' && (
                  <span className="text-[#94A3B8] hidden 2xl:inline">
                    {formatDuration(usage.duration_seconds)}
                  </span>
                )}
              </span>
            </>
          )}
        </div>

        {/* Quiet Ghost Actions */}
        <div className="flex items-center gap-1 flex-wrap shrink-0">
          {events.length > 0 && (
            <button
              type="button"
              onClick={() => setExpandAllProcess((v) => !v)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium transition cursor-pointer ${
                expandAllProcess
                  ? 'bg-[#EEF4FF] text-[#052563] border border-[#DCE8FF]'
                  : 'text-[#52525B] hover:text-[#171717] hover:bg-[#F4F5F7]'
              }`}
              title={expandAllProcess ? '折叠连续的工具调用与命令记录' : '展开全部工具调用与命令记录'}
            >
              {expandAllProcess ? (
                <ChevronsDownUp className="w-3 h-3" />
              ) : (
                <ChevronsUpDown className="w-3 h-3" />
              )}
              <span>{expandAllProcess ? '折叠过程' : '展开过程'}</span>
            </button>
          )}

          {run.worktree_path && (
            <>
              {events.length > 0 && <span className="h-3.5 w-px bg-[#E5E7EB] mx-0.5" />}
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('vscode')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium text-[#52525B] hover:text-[#171717] hover:bg-[#F4F5F7] transition cursor-pointer disabled:opacity-45"
                title={`在 VS Code 中打开 ${run.worktree_path}`}
              >
                <Code2 className="w-3 h-3 text-[#71717A]" />
                <span>VS Code</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('explorer')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium text-[#52525B] hover:text-[#171717] hover:bg-[#F4F5F7] transition cursor-pointer disabled:opacity-45"
                title={`在资源管理器中打开 ${run.worktree_path}`}
              >
                <FolderOpen className="w-3 h-3 text-[#71717A]" />
                <span>目录</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('terminal')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium text-[#52525B] hover:text-[#171717] hover:bg-[#F4F5F7] transition cursor-pointer disabled:opacity-45"
                title={`在终端中打开 ${run.worktree_path}`}
              >
                <TerminalSquare className="w-3 h-3 text-[#71717A]" />
                <span>终端</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(run.worktree_path)
                    .then(() => {
                      setOpenToast(`已复制路径：${run.worktree_path}`);
                      if (openToastTimerRef.current) clearTimeout(openToastTimerRef.current);
                      openToastTimerRef.current = setTimeout(() => setOpenToast(''), 2500);
                    })
                    .catch(() => {
                      setOpenErr('浏览器剪贴板写入失败，请手动复制路径');
                    });
                }}
                className="p-1.5 rounded-full text-[#71717A] hover:text-[#171717] hover:bg-[#F4F5F7] transition cursor-pointer"
                title={`复制目录路径：${run.worktree_path}`}
              >
                <Copy className="w-3 h-3" />
              </button>
            </>
          )}

          {isRunning && (
            <button
              type="button"
              onClick={() => void onAbort()}
              className="ml-1 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-[11px] font-medium cursor-pointer transition"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
              <span>中止</span>
            </button>
          )}
          {!isRunning && run.mode === 'execute' && (
            <button
              type="button"
              onClick={onGoToDiff}
              className="group ml-1 btn-jdix-secondary px-3 py-1 text-[11px] !rounded-full"
            >
              <span>去审阅 Diff</span>
              <ArrowRight className="w-3 h-3 transition-transform duration-200 group-hover:translate-x-0.5" />
            </button>
          )}
        </div>
      </div>

      {/* External open status toast / error */}
      {openToast && (
        <div className="px-6 py-1.5 bg-emerald-50 border-b border-emerald-200 text-[11px] text-emerald-800 font-medium shrink-0">
          ✓ {openToast}
        </div>
      )}
      {openErr && (
        <div className="px-6 py-1.5 bg-rose-50 border-b border-rose-200 text-[11px] text-rose-700 shrink-0">
          打开目录失败：{openErr}
        </div>
      )}

      {/* Full-Width Rail Events Timeline */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          onWheel={(e) => {
            if (e.deltaY < 0) {
              autoScrollRef.current = false;
            }
          }}
          className="flex-1 overflow-y-auto px-6 py-4"
        >
          <div className="w-full space-y-3 animate-panel-enter">
            <EventsTimelineList
              events={events}
              runId={run.id}
              serialNumber={run.workitem_serial}
              canPostYunxiao={canPostYunxiao}
              onPostYunxiao={onPostPlanToYunxiao}
              isRunning={isRunning}
              expandAllProcess={expandAllProcess}
            />

            {/* Live streaming Markdown preview while AI is typing */}
            {isRunning && streamingText.trim() && (
              <div
                className={`animate-msg-enter mr-auto w-full max-w-[92%] overflow-hidden rounded-2xl rounded-tl-[6px] border bg-white shadow-[0_4px_18px_-6px_rgba(7,87,243,0.14)] ${
                  streamingDelta?.actor === 'reviewer'
                    ? 'border-[#DCE8FF] border-l-[3px] border-l-[#052563]'
                    : streamingDelta?.actor === 'coder'
                      ? 'border-emerald-200 border-l-[3px] border-l-emerald-600'
                      : 'border-[#DCE8FF]'
                }`}
              >
                <div className="h-[2px] w-full jdix-live-filament" />
                <div className="px-5 py-4 space-y-2.5">
                  <div
                    className={`flex items-center justify-between text-[11.5px] font-semibold border-b border-[#F1F5F9] pb-2 ${
                      streamingDelta?.actor === 'coder' ? 'text-emerald-700' : 'text-[#052563]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Loader2
                        className={`w-3.5 h-3.5 animate-spin ${
                          streamingDelta?.actor === 'coder' ? 'text-emerald-600' : 'text-[#0757F3]'
                        }`}
                      />
                      <span>{streamingDelta?.label || '正在实时输出...'}</span>
                    </span>
                    <span className="font-mono text-[10.5px] text-[#94A3B8] tabular-nums">
                      {streamingText.length} 字
                    </span>
                  </div>
                  <MarkdownView content={streamingText} />
                </div>
              </div>
            )}

            {isRunning && !streamingText.trim() && (
              <div className="flex items-center gap-2.5 text-xs text-[#52525B] py-2 font-medium">
                <Loader2 className="w-4 h-4 animate-spin text-[#0757F3] shrink-0" />
                <span>
                  {liveActorLabel
                    ? `${liveActorLabel} 正在分析与处理中...`
                    : `${run.runner.toUpperCase()} (${displayedModel} · 思考 ${displayedEffort}) 正在${
                        run.workspace_mode === 'direct' ? '主目录当前分支' : '隔离 Worktree '
                      }中分析与处理...`}
                </span>
              </div>
            )}
          </div>
        </div>

        {showJumpToBottom && (
          <button
            type="button"
            onClick={() => scrollToBottom(true)}
            className="animate-msg-enter absolute bottom-3 right-6 z-10 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-white/95 backdrop-blur-xs hover:bg-white border border-[#E5E7EB] shadow-[0_8px_24px_-6px_rgba(15,23,42,0.14)] text-xs font-medium text-[#171717] transition cursor-pointer"
          >
            {isRunning && <span className="w-1.5 h-1.5 rounded-full bg-[#0757F3] animate-pulse" />}
            <ArrowDown className="w-3.5 h-3.5 text-[#71717A]" />
            <span>{isRunning ? '回到底部看实时输出' : '回到底部'}</span>
          </button>
        )}
      </div>

      {/* Isolated Floating Composer */}
      <RunComposer
        run={run}
        clis={clis}
        modelsCatalog={modelsCatalog}
        wasCrossInterrupted={wasCrossInterrupted}
        crossCheckpoint={crossCheckpoint}
        hasPendingContextSync={hasPendingContextSync}
        queuedFollowups={queuedFollowups}
        onContinue={onContinue}
        onEnqueue={onEnqueue}
        onSteer={onSteer}
        onRunQueuedNow={onRunQueuedNow}
        onRemoveQueued={onRemoveQueued}
        onClearQueue={onClearQueue}
        onResumeCrossReview={onResumeCrossReview}
        onAfterSend={handleAfterSend}
        onGoToDiff={onGoToDiff}
      />
    </div>
  );
});
