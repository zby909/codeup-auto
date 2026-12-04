import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eraser,
  ExternalLink,
  FileCode2,
  FolderOpen,
  GitBranch,
  GitMerge,
  Loader2,
  MessageSquarePlus,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  TerminalSquare,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api';
import type {
  CliInfo,
  CrossReviewCheckpoint,
  OpenWorktreeTarget,
  RepoBranchItem,
  RepoRecord,
  RunEventRecord,
  RunnerModelsCatalog,
  RunnerType,
  RunRecord,
  WorkitemDetail,
  WorkitemPrefs,
  WorktreeDiffResult,
} from '../types';

interface DiffDeliveryPaneProps {
  run: RunRecord | null;
  repo: RepoRecord | undefined;
  workitem: WorkitemDetail;
  workitemPrefs: WorkitemPrefs | null;
  events: RunEventRecord[];
  crossStreamingLabel: string | null;
  crossCheckpoint?: CrossReviewCheckpoint | null;
  diffRefreshSeq: number;
  clis: CliInfo[];
  modelsCatalog: RunnerModelsCatalog | null;
  onSaveReviewPrefs: (workitemId: string, patch: Partial<WorkitemPrefs>) => void;
  onBeforeCrossReview?: () => Promise<void>;
  onResumeCrossReview?: () => Promise<void>;
  onRunUpdated: () => Promise<void>;
  onWorkitemUpdated: () => Promise<void>;
  onAbort: () => Promise<void>;
  onGoToStream: () => void;
  onSendReviewToFix: (reviewMarkdown: string, customPrompt?: string) => Promise<void>;
}

const REVIEW_PROMPT_PRESETS: Array<{ label: string; text: string }> = [
  {
    label: '核对需求有无遗漏',
    text: '逐条核对本次代码改动是否完整覆盖工作项需求与验收点，指出任何遗漏或偏差。',
  },
  {
    label: '严查空值与边界态',
    text: '重点检查空数据、分页切换、异步竞态、接口失败重试与权限边界，防止运行时崩溃。',
  },
  {
    label: '只查阻塞 Bug 忽略风格',
    text: '仅报告会导致功能错误、数据错乱、类型报错或回归的阻塞问题，忽略纯代码风格偏好。',
  },
  {
    label: '检查性能与重复请求',
    text: '重点排查是否存在不必要的重复接口请求、全量重渲染或内存/监听泄漏风险。',
  },
];

const INITIAL_FILE_PREVIEW_COUNT = 5;
const INITIAL_FILE_LIST_LIMIT = 10;
const INITIAL_PATCH_LINES_LIMIT = 500;

function parseEventMeta(raw?: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Split a unified git patch once into a Map<filePath, chunk> so switching files is O(1).
 * Handles both unquoted and double-quoted git paths (spaces / special chars).
 */
function stripGitPathPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted =
    raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replace(/\\"/g, '"') : raw;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function indexPatchByFile(patch: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!patch.trim()) return map;
  const chunks = patch.split(/(?=^diff --git )/m);
  for (const chunk of chunks) {
    const firstLine = chunk.split(/\r?\n/, 1)[0] || '';
    const quotedMatch = firstLine.match(/^diff --git ("a\/.+?"|a\/.+?) ("b\/.+?"|b\/.+?)$/);
    if (quotedMatch) {
      const aPath = stripGitPathPrefix(quotedMatch[1].trim(), 'a/');
      const bPath = stripGitPathPrefix(quotedMatch[2].trim(), 'b/');
      if (bPath) map.set(bPath, chunk);
      if (aPath && aPath !== bPath) map.set(aPath, chunk);
      continue;
    }
    const plusMatch = chunk.match(/^\+\+\+ ("?b\/.+?"?)(?:\r?\n|$)/m);
    if (plusMatch) {
      const bPath = stripGitPathPrefix(plusMatch[1].trim(), 'b/');
      if (bPath) map.set(bPath, chunk);
    }
  }
  return map;
}

const PatchLinesView = memo(function PatchLinesView({
  patchText,
  emptyLabel,
}: {
  patchText: string;
  emptyLabel?: string;
}) {
  const [lineLimit, setLineLimit] = useState(INITIAL_PATCH_LINES_LIMIT);

  useEffect(() => {
    setLineLimit(INITIAL_PATCH_LINES_LIMIT);
  }, [patchText]);

  const lines = useMemo(() => {
    if (!patchText.trim()) return [];
    return patchText.split(/\r?\n/);
  }, [patchText]);

  if (lines.length === 0) {
    return (
      <div className="p-10 text-center text-xs text-[#94A3B8]">
        {emptyLabel || '当前工作区与基准分支相比尚无代码变更。'}
      </div>
    );
  }

  const visibleLines = lines.length > lineLimit ? lines.slice(0, lineLimit) : lines;
  const remaining = lines.length - visibleLines.length;

  return (
    <div className="font-mono text-[11px] leading-5 overflow-x-auto bg-white">
      {visibleLines.map((line, idx) => {
        let cls = 'text-[#3F3F46] px-3.5';
        if (line.startsWith('diff --git ')) {
          cls = 'bg-[#F4F5F7] text-[#052563] font-semibold px-3.5 py-1.5 mt-2 border-y border-[#E5E7EB]';
        } else if (line.startsWith('@@')) {
          cls = 'bg-[#F8FAFC] text-[#64748B] px-3.5 py-0.5 font-semibold';
        } else if (line.startsWith('+') && !line.startsWith('+++')) {
          cls = 'bg-emerald-50 text-emerald-800 px-3.5';
        } else if (line.startsWith('-') && !line.startsWith('---')) {
          cls = 'bg-rose-50 text-rose-800 px-3.5';
        } else if (line.startsWith('+++') || line.startsWith('---')) {
          cls = 'text-[#94A3B8] px-3.5';
        }
        return (
          <div key={idx} className={`${cls} whitespace-pre`}>
            {line || ' '}
          </div>
        );
      })}

      {remaining > 0 && (
        <div className="px-4 py-3 border-t border-[#F1F5F9] bg-[#F8FAFC] flex items-center justify-center gap-2 font-sans">
          <button
            type="button"
            onClick={() => setLineLimit((n) => n + 500)}
            className="px-3 py-1 rounded-full border border-[#E5E7EB] bg-white hover:bg-[#EEF4FF] hover:border-[#DCE8FF] text-xs font-medium text-[#052563] transition cursor-pointer"
          >
            继续显示 +500 行（剩余 {remaining} 行）
          </button>
          <button
            type="button"
            onClick={() => setLineLimit(lines.length)}
            className="px-2.5 py-1 rounded-full text-xs text-[#71717A] hover:text-[#171717] cursor-pointer"
          >
            全部展开
          </button>
        </div>
      )}
    </div>
  );
});

/**
 * Isolated memoized Diff Viewer (Default Collapsed + On-Demand Single-File Rendering)
 * so typing in Commit / Prompt / Yunxiao Comment NEVER triggers Diff re-rendering!
 */
const DiffViewerSection = memo(function DiffViewerSection({
  runId,
  diff,
  totalStats,
  loadingDiff,
  canRevert,
  revertingPath,
  onRevertFile,
}: {
  runId: string;
  diff: WorktreeDiffResult | null;
  totalStats: { adds: number; dels: number };
  loadingDiff: boolean;
  canRevert: boolean;
  revertingPath: string | null;
  onRevertFile: (filePath: string, status: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [showAllPatch, setShowAllPatch] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);

  // Reset collapse state when switching runs
  useEffect(() => {
    setExpanded(false);
    setSelectedFile(null);
    setShowAllPatch(false);
    setShowAllFiles(false);
  }, [runId]);

  // If selectedFile no longer exists after revert/refresh, fallback to first file
  useEffect(() => {
    if (!diff || diff.files.length === 0) {
      setSelectedFile(null);
      return;
    }
    if (selectedFile && !diff.files.some((f) => f.path === selectedFile)) {
      setSelectedFile(diff.files[0].path);
    }
  }, [diff, selectedFile]);

  const patchIndex = useMemo(() => indexPatchByFile(diff?.patch || ''), [diff?.patch]);

  const files = diff?.files || [];
  const activeFile = showAllPatch ? null : selectedFile || files[0]?.path || null;
  const activePatchText = useMemo(() => {
    if (!expanded || !diff?.patch) return '';
    if (showAllPatch) return diff.patch;
    if (!activeFile) return '';
    return patchIndex.get(activeFile) || '';
  }, [expanded, diff?.patch, showAllPatch, activeFile, patchIndex]);

  const previewFiles = files.slice(0, INITIAL_FILE_PREVIEW_COUNT);
  const visibleFiles =
    showAllFiles || files.length <= INITIAL_FILE_LIST_LIMIT
      ? files
      : files.slice(0, INITIAL_FILE_LIST_LIMIT);

  const openFileInDiff = (filePath: string) => {
    setSelectedFile(filePath);
    setShowAllPatch(false);
    setExpanded(true);
  };

  return (
    <section className="rounded-2xl border border-[#E5E7EB] bg-white overflow-hidden transition-colors hover:border-[#D6DCE6]">
      {/* Always-visible lightweight header bar */}
      <div
        onClick={() => {
          if (!expanded && !selectedFile && files[0]) {
            setSelectedFile(files[0].path);
          }
          setExpanded((v) => !v);
        }}
        className="px-5 py-3.5 flex items-center justify-between gap-3 flex-wrap cursor-pointer hover:bg-[#F8FAFC]/80 transition select-none"
      >
        <div className="flex items-center gap-2.5 flex-wrap min-w-0">
          <span className="jdix-section-dot" />
          <h3 className="font-serif text-[15.5px] font-medium text-[#171717] tracking-[-0.015em]">
            变更文件与 Diff
          </h3>
          {loadingDiff ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-[#71717A]">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0757F3]" />
              <span>计算中...</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border border-[#E5E7EB] bg-[#F8FAFC] text-[11px] font-mono text-[#52525B] tabular-nums">
              <span>{files.length} 个文件</span>
              <span className="text-emerald-600 font-semibold">+{totalStats.adds}</span>
              <span className="text-rose-600 font-semibold">-{totalStats.dels}</span>
            </span>
          )}
          {!expanded && files.length > 0 && (
            <span className="text-[11px] text-[#94A3B8] hidden sm:inline">
              默认折叠以节省渲染开销 · 点击文件或展开按需查看
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (!expanded && !selectedFile && files[0]) {
              setSelectedFile(files[0].path);
            }
            setExpanded((v) => !v);
          }}
          className={`inline-flex items-center gap-1 px-3 py-1 rounded-full border text-[11.5px] font-medium transition cursor-pointer ${
            expanded
              ? 'border-[#DCE8FF] bg-[#EEF4FF] text-[#052563]'
              : 'border-[#E5E7EB] bg-[#F8FAFC] hover:bg-white text-[#52525B] hover:text-[#171717]'
          }`}
        >
          <span>{expanded ? '收起 Diff' : '展开查看 Diff'}</span>
          {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </button>
      </div>

      {/* Collapsed Quick Preview Strip: top 5 changed files clickable on-demand */}
      {!expanded && files.length > 0 && (
        <div className="px-5 pb-3.5 pt-0.5 flex items-center gap-1.5 flex-wrap">
          {previewFiles.map((f) => {
            const slashIdx = f.path.lastIndexOf('/');
            const fileName = slashIdx >= 0 ? f.path.slice(slashIdx + 1) : f.path;
            return (
              <button
                key={f.path}
                type="button"
                onClick={() => openFileInDiff(f.path)}
                title={f.path}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#EEF4FF] hover:border-[#C7DAFE] text-[11px] font-mono text-[#27272A] hover:text-[#052563] transition cursor-pointer"
              >
                <FileCode2 className="w-3 h-3 text-[#94A3B8] shrink-0" />
                <span className="max-w-[200px] truncate">{fileName}</span>
                <span className="text-[10px] tabular-nums">
                  <span className="text-emerald-600">+{f.additions}</span>{' '}
                  <span className="text-rose-600">-{f.deletions}</span>
                </span>
              </button>
            );
          })}
          {files.length > previewFiles.length && (
            <button
              type="button"
              onClick={() => {
                if (!selectedFile && files[0]) setSelectedFile(files[0].path);
                setShowAllFiles(true);
                setExpanded(true);
              }}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium text-[#0757F3] hover:text-[#052563] hover:bg-[#EEF4FF] transition cursor-pointer"
            >
              +{files.length - previewFiles.length} 个更多文件 →
            </button>
          )}
        </div>
      )}

      {/* Expanded On-Demand Diff Viewer (Renders 1 file at a time by default!) */}
      {expanded && (
        <div className="border-t border-[#E5E7EB] grid grid-cols-1 lg:grid-cols-12 min-h-[320px] max-h-[540px]">
          {/* Files list */}
          <div className="lg:col-span-4 2xl:col-span-3 border-b lg:border-b-0 lg:border-r border-[#E5E7EB] overflow-y-auto bg-[#F8FAFC]">
            <div className="px-4 py-2 border-b border-[#E5E7EB] flex items-center justify-between gap-2 text-[11px]">
              <span className="font-medium text-[#52525B]">
                点击文件切换（单文件渲染）
              </span>
              {files.length > 1 && (
                <button
                  type="button"
                  onClick={() => setShowAllPatch((v) => !v)}
                  className="text-[#0757F3] hover:text-[#052563] hover:underline font-medium cursor-pointer shrink-0"
                >
                  {showAllPatch ? '切回单文件' : '合并看全部'}
                </button>
              )}
            </div>

            {files.length === 0 ? (
              <div className="p-5 text-xs text-[#94A3B8]">暂无改动文件</div>
            ) : (
              <>
                <div className="divide-y divide-[#F1F5F9]">
                  {visibleFiles.map((f) => {
                    const slashIdx = f.path.lastIndexOf('/');
                    const fileName = slashIdx >= 0 ? f.path.slice(slashIdx + 1) : f.path;
                    const dirPath = slashIdx >= 0 ? f.path.slice(0, slashIdx) : '';
                    const isActive = !showAllPatch && activeFile === f.path;
                    return (
                      <div
                        key={f.path}
                        onClick={() => {
                          setSelectedFile(f.path);
                          setShowAllPatch(false);
                        }}
                        className={`group w-full text-left px-3.5 py-2 flex items-center justify-between gap-2 text-xs transition cursor-pointer ${
                          isActive
                            ? 'bg-[#EEF4FF] text-[#052563] font-medium border-l-2 border-l-[#0757F3]'
                            : 'hover:bg-white text-[#3F3F46]'
                        }`}
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <FileCode2 className="w-3.5 h-3.5 text-[#94A3B8] shrink-0 mt-0.5" />
                          <div className="min-w-0 leading-tight" title={f.path}>
                            <div className="font-mono text-[11.5px] font-medium text-[#171717] truncate">
                              {fileName}
                            </div>
                            {dirPath && (
                              <div className="font-mono text-[10px] text-[#94A3B8] truncate mt-0.5">
                                {dirPath}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="text-[10px] font-mono tabular-nums">
                            <span className="text-emerald-600">+{f.additions}</span>{' '}
                            <span className="text-rose-600">-{f.deletions}</span>
                          </span>
                          {canRevert && (
                            <button
                              type="button"
                              disabled={revertingPath === f.path}
                              onClick={(e) => {
                                e.stopPropagation();
                                onRevertFile(f.path, f.status);
                              }}
                              className="p-1 rounded-md text-[#94A3B8] hover:text-rose-600 hover:bg-white opacity-70 group-hover:opacity-100 transition cursor-pointer disabled:opacity-40"
                              title={`撤销此文件改动 (${f.path})`}
                            >
                              {revertingPath === f.path ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <RotateCcw className="w-3 h-3" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {!showAllFiles && files.length > INITIAL_FILE_LIST_LIMIT && (
                  <div className="p-2.5 border-t border-[#E5E7EB] bg-white text-center">
                    <button
                      type="button"
                      onClick={() => setShowAllFiles(true)}
                      className="text-[11px] font-medium text-[#0757F3] hover:text-[#052563] hover:underline cursor-pointer"
                    >
                      展开全部 {files.length} 个变更文件（还有 {files.length - INITIAL_FILE_LIST_LIMIT} 个）
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Patch view */}
          <div className="lg:col-span-8 2xl:col-span-9 overflow-y-auto bg-white">
            {loadingDiff ? (
              <div className="p-10 flex items-center justify-center gap-2 text-xs text-[#71717A]">
                <Loader2 className="w-4 h-4 animate-spin text-[#0757F3]" />
                <span>正在计算 Git Diff...</span>
              </div>
            ) : (
              <PatchLinesView
                patchText={activePatchText}
                emptyLabel={
                  activeFile
                    ? `文件 ${activeFile} 无文本 Diff（可能为二进制文件或空文件）`
                    : '当前工作区与基准分支相比尚无代码变更。'
                }
              />
            )}
          </div>
        </div>
      )}
    </section>
  );
});

function loadRecentMergeTargets(repoId?: string): string[] {
  if (!repoId) return [];
  try {
    const raw = localStorage.getItem(`codeup-auto:merge-targets:${repoId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 6)
      : [];
  } catch {
    return [];
  }
}

function rememberMergeTarget(repoId: string | undefined, branch: string): string[] {
  const clean = branch.trim();
  if (!repoId || !clean) return loadRecentMergeTargets(repoId);
  const next = [clean, ...loadRecentMergeTargets(repoId).filter((b) => b !== clean)].slice(0, 6);
  try {
    localStorage.setItem(`codeup-auto:merge-targets:${repoId}`, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

function normalizeLocalBranch(branch: string): string {
  return branch
    .trim()
    .replace(/^refs\/heads\//i, '')
    .replace(/^refs\/remotes\/origin\//i, '')
    .replace(/^origin\//i, '');
}

function isReleaseBranchName(branch: string): boolean {
  return /^release\/.*/i.test(normalizeLocalBranch(branch));
}

function isHardProtectedBranchName(branch: string): boolean {
  return /^(main|master|production|prod\/.*)$/i.test(normalizeLocalBranch(branch));
}

interface DeliveryDraftCacheEntry {
  commitMsg: string;
  mrTitle: string;
  commentBody: string;
  draftHint: {
    commit?: { text: string; isAi: boolean };
    comment?: { text: string; isAi: boolean };
  };
}

const deliveryDraftsByRun = new Map<string, DeliveryDraftCacheEntry>();
const MAX_DELIVERY_DRAFT_CACHE = 50;

function saveDeliveryDraft(runId: string, entry: DeliveryDraftCacheEntry) {
  if (!runId) return;
  deliveryDraftsByRun.delete(runId);
  deliveryDraftsByRun.set(runId, entry);
  if (deliveryDraftsByRun.size > MAX_DELIVERY_DRAFT_CACHE) {
    const oldest = deliveryDraftsByRun.keys().next().value;
    if (oldest) deliveryDraftsByRun.delete(oldest);
  }
}

export function clearRunDeliveryDraft(runId: string): void {
  deliveryDraftsByRun.delete(runId);
}

export const DiffDeliveryPane = memo(function DiffDeliveryPane({
  run,
  repo,
  workitem,
  workitemPrefs,
  events,
  crossStreamingLabel,
  crossCheckpoint = null,
  diffRefreshSeq,
  clis,
  modelsCatalog,
  onSaveReviewPrefs,
  onBeforeCrossReview,
  onResumeCrossReview,
  onRunUpdated,
  onWorkitemUpdated,
  onAbort,
  onGoToStream,
  onSendReviewToFix,
}: DiffDeliveryPaneProps) {
  const [diff, setDiff] = useState<WorktreeDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [openingTarget, setOpeningTarget] = useState<OpenWorktreeTarget | null>(null);
  const [revertingPath, setRevertingPath] = useState<string | null>(null);

  const [checkCmd, setCheckCmd] = useState(repo?.check_command || '');
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<{
    exitCode: number;
    output: string;
    durationMs: number;
  } | null>(null);

  // Cross-engine Live Dual-AI config (hydrated & persisted per workitem)
  const [reviewRunner, setReviewRunner] = useState<RunnerType>('codex');
  const [reviewModel, setReviewModel] = useState('');
  const [reviewEffort, setReviewEffort] = useState('');
  const [dialogueMode, setDialogueMode] = useState<'single' | 'loop-1' | 'loop-2'>('loop-1');
  const [reviewCustomPrompt, setReviewCustomPrompt] = useState('');
  const [startingReview, setStartingReview] = useState(false);
  const [copiedReview, setCopiedReview] = useState(false);
  const [sendingFix, setSendingFix] = useState(false);
  const reviewPromptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingReviewPromptRef = useRef<{ wid: string; val: string } | null>(null);
  const onSaveReviewPrefsRef = useRef(onSaveReviewPrefs);
  onSaveReviewPrefsRef.current = onSaveReviewPrefs;
  const hydratedHistoryRunRef = useRef<string>('');

  // Flush any pending review prompt edit on unmount or workitem switch so rapid navigation never drops text
  useEffect(() => {
    return () => {
      if (reviewPromptTimerRef.current) {
        clearTimeout(reviewPromptTimerRef.current);
        reviewPromptTimerRef.current = null;
      }
      if (pendingReviewPromptRef.current) {
        const { wid, val } = pendingReviewPromptRef.current;
        pendingReviewPromptRef.current = null;
        onSaveReviewPrefsRef.current(wid, { review_custom_prompt: val });
      }
    };
  }, [workitem.id]);

  const [commitMsg, setCommitMsg] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [mrTitle, setMrTitle] = useState('');
  const [draftingTarget, setDraftingTarget] = useState<'commit' | 'comment' | null>(null);
  const [draftHint, setDraftHint] = useState<{
    commit?: { text: string; isAi: boolean };
    comment?: { text: string; isAi: boolean };
  }>({});
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [pushBaseOnMerge, setPushBaseOnMerge] = useState(false);
  const [repoBranches, setRepoBranches] = useState<RepoBranchItem[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [branchRefreshNote, setBranchRefreshNote] = useState<string | null>(null);
  const [recentMergeTargets, setRecentMergeTargets] = useState<string[]>([]);
  const [mergeSourceBranch, setMergeSourceBranch] = useState('');
  const [mergeTargetBranch, setMergeTargetBranch] = useState('');
  const [targetQuery, setTargetQuery] = useState('');
  const [targetDropdownOpen, setTargetDropdownOpen] = useState(false);
  const [mergeResult, setMergeResult] = useState<{
    type: 'ok' | 'err';
    text: string;
    canPromoteFromBase?: boolean;
  } | null>(null);
  const targetPickerRef = useRef<HTMLDivElement | null>(null);
  const [nextStatusId, setNextStatusId] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const activeRunIdRef = useRef<string>(run?.id || '');
  activeRunIdRef.current = run?.id || '';
  const diffReqSeqRef = useRef(0);
  const branchReqSeqRef = useRef(0);
  const lastHandledDiffSeqRef = useRef(diffRefreshSeq);
  const latestDraftFieldsRef = useRef<{ runId: string; entry: DeliveryDraftCacheEntry }>({
    runId: run?.id || '',
    entry: { commitMsg, mrTitle, commentBody, draftHint },
  });
  latestDraftFieldsRef.current = {
    runId: run?.id || '',
    entry: { commitMsg, mrTitle, commentBody, draftHint },
  };

  // Persist user-edited Commit / MR / Comment drafts per run across tab switches
  useEffect(() => {
    return () => {
      const cur = latestDraftFieldsRef.current;
      if (cur.runId) {
        saveDeliveryDraft(cur.runId, cur.entry);
      }
    };
  }, [run?.id]);

  const loadRepoBranches = useCallback(async (repoId: string, refresh = false) => {
    const seq = ++branchReqSeqRef.current;
    setLoadingBranches(true);
    if (refresh) setBranchRefreshNote(null);
    try {
      const res = await api.listRepoBranches(repoId, refresh);
      if (seq !== branchReqSeqRef.current) return;
      setRepoBranches(res.branches);
      if (res.fetchWarning) {
        setBranchRefreshNote(res.fetchWarning);
      } else if (refresh) {
        setBranchRefreshNote(`已刷新分支列表（共 ${res.branches.length} 个）`);
      } else {
        setBranchRefreshNote(null);
      }
    } catch (e) {
      if (seq !== branchReqSeqRef.current) return;
      setBranchRefreshNote(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === branchReqSeqRef.current) {
        setLoadingBranches(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!targetDropdownOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      if (targetPickerRef.current && !targetPickerRef.current.contains(ev.target as Node)) {
        setTargetDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [targetDropdownOpen]);

  useEffect(() => {
    setCheckCmd(repo?.check_command || '');
  }, [repo?.id, repo?.check_command]);

  useEffect(() => {
    const targetRepoId = repo?.id || run?.repo_id;
    if (targetRepoId) {
      setRecentMergeTargets(loadRecentMergeTargets(targetRepoId));
      void loadRepoBranches(targetRepoId, false);
    } else {
      setRepoBranches([]);
      setRecentMergeTargets([]);
    }
  }, [repo?.id, run?.repo_id, loadRepoBranches]);

  const loadDiff = useCallback(async (runId: string) => {
    const seq = ++diffReqSeqRef.current;
    setLoadingDiff(true);
    try {
      const res = await api.getRunDiff(runId);
      if (seq !== diffReqSeqRef.current || activeRunIdRef.current !== runId) return;
      setDiff(res.diff);
    } catch (e) {
      if (seq !== diffReqSeqRef.current || activeRunIdRef.current !== runId) return;
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      if (seq === diffReqSeqRef.current) {
        setLoadingDiff(false);
      }
    }
  }, []);

  useEffect(() => {
    setCheckResult(null);
    setFeedback(null);
    setMergeResult(null);
    setNextStatusId('');
    setPushBaseOnMerge(false);
    setTargetDropdownOpen(false);
    setTargetQuery('');
    hydratedHistoryRunRef.current = '';
    lastHandledDiffSeqRef.current = diffRefreshSeq;
    if (run) {
      const savedRunner = workitemPrefs?.review_runner;
      const validSavedRunner =
        savedRunner === 'agy' || savedRunner === 'codex' || savedRunner === 'pi'
          ? savedRunner
          : null;
      const availableClis = clis.filter((c) => c.available);
      const different = availableClis.find((c) => c.id !== run.runner);
      const nextRevRunner = (validSavedRunner || different?.id || availableClis[0]?.id || 'codex') as RunnerType;
      setReviewRunner(nextRevRunner);
      setReviewModel(validSavedRunner ? workitemPrefs?.review_model || '' : '');
      setReviewEffort(validSavedRunner ? workitemPrefs?.review_effort || '' : '');
      const savedMode = workitemPrefs?.review_dialogue_mode;
      setDialogueMode(
        savedMode === 'single' || savedMode === 'loop-1' || savedMode === 'loop-2'
          ? savedMode
          : 'loop-1'
      );
      setReviewCustomPrompt(workitemPrefs?.review_custom_prompt || '');

      const srcBranch = run.branch_name || run.base_branch || 'develop';
      setMergeSourceBranch(srcBranch);
      const recents = loadRecentMergeTargets(repo?.id || run.repo_id);
      setRecentMergeTargets(recents);
      if (run.workspace_mode !== 'direct' && run.base_branch && run.base_branch !== srcBranch) {
        setMergeTargetBranch(run.base_branch);
      } else {
        const firstOther = recents.find(
          (b) => b !== srcBranch && !isHardProtectedBranchName(b)
        );
        setMergeTargetBranch(firstOther || '');
      }

      const cachedDraft = deliveryDraftsByRun.get(run.id);
      if (cachedDraft) {
        setCommitMsg(cachedDraft.commitMsg);
        setMrTitle(cachedDraft.mrTitle);
        setCommentBody(cachedDraft.commentBody);
        setDraftHint(cachedDraft.draftHint);
      } else {
        const prefix =
          workitem.category === 'Bug' || workitem.workitemTypeName.includes('缺陷') ? 'fix' : 'feat';
        setCommitMsg(`${prefix}(${run.workitem_serial}): ${run.workitem_subject}`);
        setMrTitle(`[${run.workitem_serial}] ${run.workitem_subject}`);
        setCommentBody(
          run.summary
            ? `已完成 **${run.workitem_serial}** 修改（分支 \`${run.branch_name}\`）：\n\n${run.summary.slice(0, 600)}`
            : `已完成 **${run.workitem_serial}** 修改（分支 \`${run.branch_name}\`）。`
        );
        setDraftHint({});
      }
      void loadDiff(run.id);
    } else {
      setDiff(null);
      setDraftHint({});
    }
  }, [run?.id, workitem.id]);

  // Fallback hydration from legacy cross-review banner if no saved review_runner in SQLite yet
  useEffect(() => {
    if (!run || workitemPrefs?.review_runner) return;
    if (hydratedHistoryRunRef.current === run.id) return;
    for (let i = events.length - 1; i >= 0; i--) {
      const m = parseEventMeta(events[i].meta);
      if (m.isCrossBanner === true && typeof m.reviewerRunner === 'string') {
        const rr = m.reviewerRunner;
        if (rr === 'agy' || rr === 'codex' || rr === 'pi') {
          hydratedHistoryRunRef.current = run.id;
          setReviewRunner(rr);
          if (typeof m.reviewerModel === 'string') setReviewModel(m.reviewerModel);
          if (typeof m.customPrompt === 'string' && !reviewCustomPrompt) {
            setReviewCustomPrompt(m.customPrompt);
          }
          if (m.autoFix === false) setDialogueMode('single');
          else if (typeof m.maxFixRounds === 'number' && m.maxFixRounds >= 2) setDialogueMode('loop-2');
          else setDialogueMode('loop-1');
        }
        break;
      }
    }
  }, [run?.id, events, workitemPrefs?.review_runner]);

  // Auto-refresh Git diff whenever Coder finishes a fix round during dual-AI dialogue
  useEffect(() => {
    if (run && diffRefreshSeq > 0 && diffRefreshSeq !== lastHandledDiffSeqRef.current) {
      lastHandledDiffSeqRef.current = diffRefreshSeq;
      void loadDiff(run.id);
    }
  }, [diffRefreshSeq, run?.id, loadDiff]);

  // Featherweight cross-review summary (zero duplicate timeline/Markdown rendering in Tab 03!)
  const crossSummary = useMemo(() => {
    const sessionIds = new Set<string>();
    let latestReviewerMarkdown = '';
    let lastCrossKind: RunEventRecord['kind'] | null = null;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev.meta || !ev.meta.includes('isCrossDialogue')) continue;
      const m = parseEventMeta(ev.meta);
      if (m.isCrossDialogue !== true) continue;
      if (typeof m.crossSessionId === 'string' && m.crossSessionId) {
        sessionIds.add(m.crossSessionId);
      }
      lastCrossKind = ev.kind;
      if (ev.kind === 'message' && m.actor === 'reviewer' && ev.content.trim()) {
        latestReviewerMarkdown = ev.content;
      }
    }

    let latestEventIsCross = false;
    if (events.length > 0) {
      const lastEv = events[events.length - 1];
      if (lastEv.meta && lastEv.meta.includes('isCrossDialogue')) {
        latestEventIsCross = parseEventMeta(lastEv.meta).isCrossDialogue === true;
      }
    }

    return {
      sessionCount: sessionIds.size,
      latestReviewerMarkdown,
      lastCrossKind,
      latestEventIsCross,
    };
  }, [events]);

  const isCrossRunning = Boolean(
    run?.status === 'running' &&
      (crossStreamingLabel ||
        (crossSummary.latestEventIsCross &&
          crossSummary.lastCrossKind !== 'done' &&
          crossSummary.lastCrossKind !== 'error'))
  );

  const reviewRunnerModels = modelsCatalog?.models?.[reviewRunner] || [];
  const reviewRunnerDefault = modelsCatalog?.defaults?.[reviewRunner] || '';
  const selectedReviewModelOpt = useMemo(() => {
    if (reviewModel) {
      return (
        reviewRunnerModels.find(
          (m) => m.id === reviewModel || Object.values(m.variantMap || {}).includes(reviewModel)
        ) || null
      );
    }
    if (!reviewRunnerDefault) return reviewRunnerModels[0] || null;
    return (
      reviewRunnerModels.find(
        (m) =>
          m.id === reviewRunnerDefault ||
          Object.values(m.variantMap || {}).includes(reviewRunnerDefault)
      ) || null
    );
  }, [reviewModel, reviewRunnerModels, reviewRunnerDefault]);

  const reviewRunnerEfforts = useMemo(() => {
    if (selectedReviewModelOpt && Array.isArray(selectedReviewModelOpt.efforts)) {
      return selectedReviewModelOpt.efforts;
    }
    return modelsCatalog?.efforts?.[reviewRunner] || [];
  }, [selectedReviewModelOpt, modelsCatalog, reviewRunner]);

  useEffect(() => {
    if (reviewEffort && reviewRunnerEfforts.length > 0 && !reviewRunnerEfforts.includes(reviewEffort)) {
      setReviewEffort('');
    }
  }, [reviewEffort, reviewRunnerEfforts]);

  const totalStats = useMemo(() => {
    if (!diff) return { adds: 0, dels: 0 };
    return diff.files.reduce(
      (acc, f) => ({ adds: acc.adds + f.additions, dels: acc.dels + f.deletions }),
      { adds: 0, dels: 0 }
    );
  }, [diff]);

  const effectiveSourceBranch = (mergeSourceBranch || run?.branch_name || '').trim();
  const effectiveTargetBranch = mergeTargetBranch.trim();

  const selectableTargetBranches = useMemo(() => {
    return repoBranches.filter(
      (b) => !b.isHardProtected && b.name !== effectiveSourceBranch
    );
  }, [repoBranches, effectiveSourceBranch]);

  const filteredTargetBranches = useMemo(() => {
    const q = targetQuery.trim().toLowerCase();
    const list = q
      ? selectableTargetBranches.filter((b) => b.name.toLowerCase().includes(q))
      : selectableTargetBranches;
    return list.slice(0, 60);
  }, [selectableTargetBranches, targetQuery]);

  const quickTargetBranches = useMemo(() => {
    const picked: string[] = [];
    const addIfValid = (name?: string) => {
      const clean = (name || '').trim();
      if (
        !clean ||
        clean === effectiveSourceBranch ||
        isHardProtectedBranchName(clean) ||
        picked.includes(clean)
      ) {
        return;
      }
      picked.push(clean);
    };
    if (run?.base_branch) addIfValid(run.base_branch);
    for (const r of recentMergeTargets) addIfValid(r);
    for (const b of selectableTargetBranches) {
      if (picked.length >= 4) break;
      if (/^(ai|agents)\//i.test(b.name)) continue;
      addIfValid(b.name);
    }
    return picked.slice(0, 4);
  }, [run?.base_branch, recentMergeTargets, selectableTargetBranches, effectiveSourceBranch]);

  const otherLocalSourceBranches = useMemo(() => {
    return repoBranches.filter(
      (b) =>
        b.hasLocal &&
        !b.isHardProtected &&
        b.name !== run?.branch_name &&
        b.name !== run?.base_branch
    );
  }, [repoBranches, run?.branch_name, run?.base_branch]);

  const selectedTargetIsRelease = useMemo(
    () => Boolean(effectiveTargetBranch && isReleaseBranchName(effectiveTargetBranch)),
    [effectiveTargetBranch]
  );
  const selectedTargetIsHardProtected = useMemo(
    () => Boolean(effectiveTargetBranch && isHardProtectedBranchName(effectiveTargetBranch)),
    [effectiveTargetBranch]
  );

  const handleRevertFile = useCallback(
    async (filePath: string, status: string) => {
      if (!run) return;
      const isUntracked = status === '?' || status === '??' || status === 'A';
      const ok = window.confirm(
        `确认撤销文件 ${filePath} 的改动吗？${
          isUntracked ? '（如果是未提交的新增文件，该文件将被删除）' : '（将还原为当前分支 HEAD 版本）'
        }`
      );
      if (!ok) return;
      setRevertingPath(filePath);
      setFeedback(null);
      try {
        const res = await api.revertRunFile(run.id, filePath);
        setFeedback({
          type: 'ok',
          text:
            res.action === 'deleted'
              ? `已删除新增文件：${res.filePath}`
              : `已撤销文件改动：${res.filePath}`,
        });
        await loadDiff(run.id);
        await onRunUpdated();
      } catch (e) {
        setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
      } finally {
        setRevertingPath(null);
      }
    },
    [run, loadDiff, onRunUpdated]
  );

  if (!run) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-[#71717A] bg-[#F8FAFC]/55">
        请先启动一次 AI 运行后再审阅代码 Diff 与交付。
      </div>
    );
  }

  const handleRunCheck = async () => {
    if (!checkCmd.trim()) return;
    setChecking(true);
    setFeedback(null);
    try {
      const res = await api.runCheck(run.id, checkCmd.trim());
      setCheckResult(res);
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setChecking(false);
    }
  };

  const handleGenerateDraft = async (target: 'commit' | 'comment') => {
    const requestRunId = run.id;
    setDraftingTarget(target);
    setFeedback(null);
    try {
      const { draft } = await api.draftDelivery(requestRunId, target);
      if (activeRunIdRef.current !== requestRunId) return;

      const sourceLabel =
        draft.source === 'openai'
          ? '公司 GPT API'
          : draft.source === 'pi'
            ? '本机 PI CLI'
            : draft.source === 'codex'
              ? '本机 Codex CLI'
              : draft.usedLlm
                ? 'AI 模型'
                : '内置模板';

      if (target === 'commit') {
        if (draft.commitMessage) setCommitMsg(draft.commitMessage);
        if (draft.mrTitle) setMrTitle(draft.mrTitle);
        setDraftHint((prev) => ({
          ...prev,
          commit: { text: `已由 ${sourceLabel} 生成`, isAi: draft.usedLlm },
        }));
        setFeedback({
          type: 'ok',
          text:
            draft.source === 'template'
              ? '已用内置模板生成 Commit Message（配置 GPT API 或本机 PI / Codex CLI 可启用智能提炼）'
              : `已通过 ${sourceLabel} 根据当前 Diff 生成 Commit Message 与 MR 标题`,
        });
      } else {
        if (draft.commentBody) setCommentBody(draft.commentBody);
        setDraftHint((prev) => ({
          ...prev,
          comment: { text: `已由 ${sourceLabel} 生成`, isAi: draft.usedLlm },
        }));
        setFeedback({
          type: 'ok',
          text:
            draft.source === 'template'
              ? '已用内置模板生成云效评论草稿（配置 GPT API 或本机 PI / Codex CLI 可启用智能总结）'
              : `已通过 ${sourceLabel} 生成云效工作项评论草稿`,
        });
      }
    } catch (e) {
      if (activeRunIdRef.current !== requestRunId) return;
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setDraftingTarget((prev) => (prev === target ? null : prev));
    }
  };

  const handleCommitPush = async (push: boolean) => {
    setSubmitting(push ? 'push' : 'commit');
    setFeedback(null);
    try {
      const res = await api.commitPush(run.id, commitMsg, push);
      setFeedback({
        type: 'ok',
        text: `${push ? '提交并推送分支成功' : '本地提交成功'} (${res.commitHash})：${res.output.slice(0, 180)}`,
      });
      await loadDiff(run.id);
      await onRunUpdated();
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSubmitting(null);
    }
  };

  const handleMergeLocal = async () => {
    const source = effectiveSourceBranch;
    const target = effectiveTargetBranch;
    if (!source || !target) {
      setMergeResult({ type: 'err', text: '请先选择要合并的目标分支' });
      return;
    }
    if (source === target) {
      setMergeResult({ type: 'err', text: `源分支与目标分支相同（${source}），请选择其他目标分支` });
      return;
    }
    if (isHardProtectedBranchName(target)) {
      setMergeResult({
        type: 'err',
        text: `硬护栏拦截：禁止一键合并到受保护主干/生产分支 ${target}（main / master / prod/*）`,
      });
      return;
    }

    const isRelease = isReleaseBranchName(target);
    const confirmMsg = isRelease
      ? `⚠️ 发布分支二次确认：\n\n即将执行本地合并：${source} → ${target}${
          pushBaseOnMerge
            ? `\n并推送远程：git push origin ${target}（可能触发自动发版/测试环境流水线）`
            : '\n（仅本地合并，暂不推送远程）'
        }\n\n合并完成后，主仓库会自动切回原分支。确认继续吗？`
      : `确认执行本地合并：${source} → ${target}${
          pushBaseOnMerge ? `，并执行 git push origin ${target}` : ''
        } 吗？\n（若当前主仓库不在 ${target}，合并完成后将自动切回原分支）`;

    const ok = window.confirm(confirmMsg);
    if (!ok) return;

    setSubmitting('merge');
    setFeedback(null);
    setMergeResult(null);
    try {
      const res = await api.mergeLocal(run.id, {
        sourceBranch: source,
        targetBranch: target,
        pushTarget: pushBaseOnMerge,
        allowReleaseTarget: isRelease,
      });
      const targetRepoId = repo?.id || run.repo_id;
      setRecentMergeTargets(rememberMergeTarget(targetRepoId, res.targetBranch));
      const summaryText = `已将 ${res.sourceBranch} 合并到 ${res.targetBranch}${
        res.pushed ? ` 并推送 origin/${res.targetBranch}` : ''
      }${res.restoredBranch ? `（主仓库已切回 ${res.restoredBranch}）` : ''}`;
      setFeedback({ type: 'ok', text: `${summaryText}\n${res.output}` });
      setMergeResult({
        type: 'ok',
        text: summaryText,
        canPromoteFromBase:
          res.sourceBranch === run.branch_name && res.targetBranch === run.base_branch,
      });
      if (targetRepoId) {
        void loadRepoBranches(targetRepoId, false);
      }
      await onRunUpdated();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setFeedback({ type: 'err', text: msg });
      setMergeResult({ type: 'err', text: msg });
    } finally {
      setSubmitting(null);
    }
  };

  const handlePromoteFromBase = () => {
    const base = run.base_branch || 'develop';
    setMergeSourceBranch(base);
    const nextRecent = recentMergeTargets.find(
      (b) => b !== base && !isHardProtectedBranchName(b)
    );
    setMergeTargetBranch(nextRecent || '');
    setPushBaseOnMerge(true);
    setMergeResult(null);
    if (!nextRecent) {
      setTargetDropdownOpen(true);
    }
  };

  const handleSyncYunxiao = async () => {
    setSubmitting('yunxiao');
    setFeedback(null);
    try {
      const doneNotes: string[] = [];
      if (commentBody.trim() && !workitem.isLocal) {
        await api.postWorkitemComment(workitem.id, commentBody.trim());
        doneNotes.push('已发表云效评论');
      }
      if (nextStatusId && !workitem.isLocal) {
        await api.updateWorkitemStatus(workitem.id, nextStatusId);
        doneNotes.push('已更新云效任务状态');
      }
      if (doneNotes.length === 0) {
        setFeedback({ type: 'err', text: '请填写评论内容或选择目标状态' });
      } else {
        setFeedback({ type: 'ok', text: doneNotes.join('，') });
        await onWorkitemUpdated();
      }
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSubmitting(null);
    }
  };

  const handleCreateMr = async () => {
    setSubmitting('mr');
    setFeedback(null);
    try {
      const mrSource = effectiveSourceBranch || run.branch_name;
      const mrTarget =
        effectiveTargetBranch && effectiveTargetBranch !== mrSource
          ? effectiveTargetBranch
          : run.base_branch;
      const { mr } = await api.createMr(run.id, {
        title: mrTitle,
        description: commentBody,
        sourceBranch: mrSource,
        targetBranch: mrTarget,
      });
      setFeedback({
        type: 'ok',
        text: mr.webUrl
          ? `Codeup MR (${mrSource} → ${mrTarget}) 已创建：${mr.webUrl}`
          : `Codeup MR (${mrSource} → ${mrTarget}) 已创建`,
      });
      await onRunUpdated();
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSubmitting(null);
    }
  };

  const handleCleanup = async () => {
    const ok = window.confirm(
      `确认清理隔离目录 ${run.worktree_path} 吗？（保留本地分支 ${run.branch_name}，未提交的改动会丢失）`
    );
    if (!ok) return;
    setSubmitting('cleanup');
    setFeedback(null);
    try {
      await api.cleanupRun(run.id, false);
      setFeedback({ type: 'ok', text: 'Worktree 隔离目录已清理' });
      await onRunUpdated();
      setDiff(null);
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSubmitting(null);
    }
  };

  const handleOpenExternal = async (target: OpenWorktreeTarget) => {
    if (!run.worktree_path) return;
    setOpeningTarget(target);
    setFeedback(null);
    try {
      await api.openRunWorktree(run.id, target);
      setFeedback({
        type: 'ok',
        text:
          target === 'vscode'
            ? '已调用 VS Code 打开工作区'
            : target === 'explorer'
              ? '已在资源管理器中打开目录'
              : '已在终端中打开当前目录',
      });
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setOpeningTarget(null);
    }
  };

  const persistReviewPrompt = (val: string, immediate = false) => {
    const wid = workitem.id;
    if (reviewPromptTimerRef.current) {
      clearTimeout(reviewPromptTimerRef.current);
      reviewPromptTimerRef.current = null;
    }
    if (immediate) {
      pendingReviewPromptRef.current = null;
      onSaveReviewPrefs(wid, { review_custom_prompt: val });
    } else {
      pendingReviewPromptRef.current = { wid, val };
      reviewPromptTimerRef.current = setTimeout(() => {
        reviewPromptTimerRef.current = null;
        pendingReviewPromptRef.current = null;
        onSaveReviewPrefsRef.current(wid, { review_custom_prompt: val });
      }, 350);
    }
  };

  const handleCrossReview = async () => {
    setStartingReview(true);
    setFeedback(null);
    const trimmedPrompt = reviewCustomPrompt.trim();
    if (reviewPromptTimerRef.current) {
      clearTimeout(reviewPromptTimerRef.current);
      reviewPromptTimerRef.current = null;
    }
    pendingReviewPromptRef.current = null;
    onSaveReviewPrefs(workitem.id, {
      review_runner: reviewRunner,
      review_model: reviewModel,
      review_effort: reviewEffort,
      review_dialogue_mode: dialogueMode,
      review_custom_prompt: reviewCustomPrompt,
    });
    try {
      if (onBeforeCrossReview) {
        await onBeforeCrossReview();
      }
      const autoFix = dialogueMode !== 'single';
      const maxFixRounds = dialogueMode === 'loop-2' ? 2 : 1;
      await api.reviewRunDiff(run.id, {
        runner: reviewRunner,
        model: reviewModel || undefined,
        effort: reviewEffort || undefined,
        autoFix,
        maxFixRounds,
        customPrompt: trimmedPrompt || undefined,
      });
      // Jump straight to Tab 02 so the user watches the live Dual-AI dialogue full-screen with zero duplicate rendering!
      onGoToStream();
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setStartingReview(false);
    }
  };

  const handleSendReviewFix = async () => {
    if (!crossSummary.latestReviewerMarkdown) return;
    setSendingFix(true);
    setFeedback(null);
    const trimmedPrompt = reviewCustomPrompt.trim();
    persistReviewPrompt(reviewCustomPrompt, true);
    try {
      await onSendReviewToFix(crossSummary.latestReviewerMarkdown, trimmedPrompt || undefined);
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSendingFix(false);
    }
  };

  const effectiveReviewDefaultEffort =
    selectedReviewModelOpt?.defaultEffort ||
    (reviewRunnerEfforts.length > 0 ? reviewRunnerEfforts[reviewRunnerEfforts.length - 1] : '');

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[#F8FAFC]/55">
      {/* Crisp Single-line Header Ribbon */}
      <div className="px-6 py-1.5 border-b border-[#E5E7EB] bg-white flex items-center justify-between gap-3 flex-wrap shrink-0 text-[11px]">
        <div className="flex items-center gap-2.5 flex-wrap text-[#71717A]">
          <span
            className={`inline-flex items-center gap-1 font-mono ${
              run.workspace_mode === 'direct' ? 'text-amber-700 font-medium' : 'text-[#052563] font-medium'
            }`}
            title={run.worktree_path || ''}
          >
            <GitBranch className="w-3 h-3 opacity-75" />
            {run.workspace_mode === 'direct'
              ? `主目录 · ${run.branch_name || '当前分支'}`
              : `${run.branch_name || '-'} → ${run.base_branch}`}
          </span>

          {diff && (
            <>
              <span className="text-[#CBD5E1]">·</span>
              <span className="tabular-nums">
                {diff.files.length} 个文件 (
                <span className="text-emerald-600 font-semibold">+{totalStats.adds}</span> /{' '}
                <span className="text-rose-600 font-semibold">-{totalStats.dels}</span>)
                {diff.commitCountAhead > 0 && ` · 领先 ${diff.commitCountAhead} commit`}
                {diff.hasUncommitted && ' · 未提交改动'}
              </span>
            </>
          )}

          <span className="text-[#CBD5E1] hidden md:inline">·</span>
          <span
            className="hidden md:inline-flex items-center gap-1 text-emerald-700 font-medium"
            title="AI 禁止直改 main / master / prod/* / release/*；人工合并到 release/* 需二次确认，main/master/prod/* 始终锁定"
          >
            <ShieldCheck className="w-3 h-3" />
            <span>生产分支护栏已锁定</span>
          </span>
        </div>

        <div className="flex items-center gap-1 flex-wrap">
          {run.worktree_path && (
            <>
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
                      setFeedback({ type: 'ok', text: `已复制目录路径：${run.worktree_path}` });
                    })
                    .catch(() => {
                      setFeedback({ type: 'err', text: '浏览器剪贴板写入失败，请手动复制路径' });
                    });
                }}
                className="p-1.5 rounded-full text-[#71717A] hover:text-[#171717] hover:bg-[#F4F5F7] transition cursor-pointer"
                title={`复制目录路径：${run.worktree_path}`}
              >
                <Copy className="w-3 h-3" />
              </button>
              <span className="h-3.5 w-px bg-[#E5E7EB] mx-0.5" />
            </>
          )}

          <button
            type="button"
            disabled={loadingDiff}
            onClick={() => void loadDiff(run.id)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium text-[#52525B] hover:text-[#052563] hover:bg-[#EEF4FF] cursor-pointer transition"
          >
            <RefreshCw className={`w-3 h-3 ${loadingDiff ? 'animate-spin text-[#0757F3]' : ''}`} />
            <span>刷新 Diff</span>
          </button>
          {run.worktree_path && run.workspace_mode !== 'direct' && (
            <button
              type="button"
              disabled={submitting === 'cleanup' || run.status === 'running'}
              onClick={() => void handleCleanup()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium text-[#71717A] hover:text-rose-600 hover:bg-rose-50 disabled:opacity-40 cursor-pointer transition"
            >
              <Trash2 className="w-3 h-3" />
              <span>清理目录</span>
            </button>
          )}
        </div>
      </div>

      {/* Full-Width Rail JDIX Delivery Scroll Body */}
      <div className="flex-1 overflow-y-auto px-6 py-4">
        <div className="w-full space-y-4 animate-panel-enter">
          {feedback && (
            <div
              className={`animate-msg-enter rounded-2xl border px-4 py-2.5 text-xs font-medium whitespace-pre-wrap ${
                feedback.type === 'ok'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-700'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {/* Sub-step 1: Check Command Runner */}
          <section className="rounded-2xl border border-[#E5E7EB] bg-white p-4 sm:px-5 space-y-3 transition-colors hover:border-[#D6DCE6]">
            <div className="flex items-center gap-3 flex-wrap">
              <h3 className="flex items-center gap-2 font-serif text-[15.5px] font-medium text-[#171717] tracking-[-0.015em] shrink-0">
                <span className="jdix-section-dot" />
                <span>验收校验命令</span>
              </h3>
              <input
                type="text"
                value={checkCmd}
                onChange={(e) => setCheckCmd(e.target.value)}
                placeholder="例如：pnpm typecheck && pnpm build"
                className="flex-1 min-w-[220px] bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-3.5 py-1.5 text-xs font-mono text-[#171717] placeholder:text-[#94A3B8] focus:outline-none focus:border-[#0757F3] focus:bg-white transition"
              />
              <button
                type="button"
                disabled={checking || !checkCmd.trim() || !run.worktree_path || run.status === 'running'}
                onClick={() => void handleRunCheck()}
                className="btn-jdix-secondary px-3.5 py-1.5 text-xs shrink-0"
              >
                {checking ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5" />
                )}
                <span>{checking ? '校验中...' : '运行校验'}</span>
              </button>
            </div>
            {checkResult && (
              <div
                className={`rounded-xl border p-3 text-[11px] font-mono ${
                  checkResult.exitCode === 0
                    ? 'border-emerald-200 bg-emerald-50/75 text-emerald-900'
                    : 'border-rose-200 bg-rose-50/80 text-rose-900'
                }`}
              >
                <div className="font-sans font-semibold mb-1">
                  {checkResult.exitCode === 0 ? '校验通过' : `校验失败 (exit ${checkResult.exitCode})`} ·{' '}
                  {(checkResult.durationMs / 1000).toFixed(1)}s
                </div>
                <pre className="whitespace-pre-wrap max-h-48 overflow-y-auto text-[#3F3F46]">
                  {checkResult.output || '(无输出)'}
                </pre>
              </div>
            )}
          </section>

          {/* Sub-step 2: Default-Collapsed & On-Demand Memoized Diff Viewer */}
          <DiffViewerSection
            runId={run.id}
            diff={diff}
            totalStats={totalStats}
            loadingDiff={loadingDiff}
            canRevert={Boolean(run.worktree_path && run.status !== 'running')}
            revertingPath={revertingPath}
            onRevertFile={handleRevertFile}
          />

          {/* Sub-step 3: Cross-Engine Dual-AI Trigger & Lightweight Control Strip (Full dialogue lives in Tab 02!) */}
          <section className="jdix-card-sheen rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-3.5 transition-colors hover:border-[#D6DCE6]">
            <div className="relative z-10 flex items-start justify-between gap-3 flex-wrap">
              <div className="space-y-0.5">
                <h3 className="font-serif text-[16px] font-medium text-[#171717] tracking-[-0.015em] flex items-center gap-2">
                  <span className="jdix-section-dot" />
                  <span>双 AI 实时交叉验证（Reviewer ⇄ Coder）</span>
                </h3>
                <p className="text-xs text-[#71717A] pl-[17px]">
                  启动后自动跳转至「02 AI 规划与编码」观看 Reviewer ({reviewRunner.toUpperCase()}) 与 Coder ({run.runner.toUpperCase()}) 实时对话（自动记住本任务互审配置）。
                </p>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <select
                  value={reviewRunner}
                  onChange={(e) => {
                    const nextR = e.target.value as RunnerType;
                    setReviewRunner(nextR);
                    setReviewModel('');
                    setReviewEffort('');
                    onSaveReviewPrefs(workitem.id, {
                      review_runner: nextR,
                      review_model: '',
                      review_effort: '',
                    });
                  }}
                  disabled={startingReview || run.status === 'running'}
                  className="bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-[#171717] focus:outline-none focus:border-[#0757F3] cursor-pointer transition"
                  title="选择 Reviewer 引擎（按任务自动记忆）"
                >
                  {clis.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.available}>
                      Reviewer: {c.id.toUpperCase()}
                      {c.id === run.runner ? ' (同引擎)' : ''}
                      {c.available ? '' : ' (未装)'}
                    </option>
                  ))}
                </select>

                <select
                  value={reviewModel}
                  onChange={(e) => {
                    const nextM = e.target.value;
                    setReviewModel(nextM);
                    setReviewEffort('');
                    onSaveReviewPrefs(workitem.id, {
                      review_runner: reviewRunner,
                      review_model: nextM,
                      review_effort: '',
                    });
                  }}
                  disabled={startingReview || run.status === 'running'}
                  className="bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-2.5 py-1.5 text-[11px] font-mono text-[#171717] max-w-[190px] truncate focus:outline-none focus:border-[#0757F3] cursor-pointer transition"
                  title="选择 Reviewer 模型（按任务自动记忆）"
                >
                  <option value="">
                    默认模型{reviewRunnerDefault ? ` (${reviewRunnerDefault})` : ''}
                  </option>
                  {reviewRunnerModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>

                {reviewRunnerEfforts.length > 0 && (
                  <select
                    value={reviewEffort}
                    onChange={(e) => {
                      const nextEf = e.target.value;
                      setReviewEffort(nextEf);
                      onSaveReviewPrefs(workitem.id, {
                        review_runner: reviewRunner,
                        review_model: reviewModel,
                        review_effort: nextEf,
                      });
                    }}
                    disabled={startingReview || run.status === 'running'}
                    className={`rounded-lg px-2.5 py-1.5 text-[11px] font-medium focus:outline-none border transition cursor-pointer ${
                      !reviewEffort
                        ? 'bg-[#EEF4FF] border-[#DCE8FF] text-[#052563]'
                        : 'bg-[#F8FAFC] border-[#E5E7EB] text-[#171717]'
                    }`}
                    title="默认启用 Reviewer 模型的最高思考强度（按任务自动记忆）"
                  >
                    <option value="">
                      思考: 最高
                      {effectiveReviewDefaultEffort ? ` (${effectiveReviewDefaultEffort})` : ''}
                    </option>
                    {reviewRunnerEfforts.map((ef) => (
                      <option key={ef} value={ef}>
                        思考: {ef}
                      </option>
                    ))}
                  </select>
                )}

                <select
                  value={dialogueMode}
                  onChange={(e) => {
                    const nextDm = e.target.value as 'single' | 'loop-1' | 'loop-2';
                    setDialogueMode(nextDm);
                    onSaveReviewPrefs(workitem.id, { review_dialogue_mode: nextDm });
                  }}
                  disabled={startingReview || run.status === 'running'}
                  className="bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-[#171717] focus:outline-none focus:border-[#0757F3] cursor-pointer transition"
                  title="选择只读单轮审查，还是让 Reviewer 与 Coder 自动来回修复并复核"
                >
                  <option value="loop-1">双 AI 互审修复 (1轮+复核)</option>
                  <option value="loop-2">双 AI 互审修复 (最多2轮)</option>
                  <option value="single">仅单轮只读 Review</option>
                </select>

                {isCrossRunning ? (
                  <button
                    type="button"
                    onClick={() => void onAbort()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-xs font-medium text-rose-700 transition cursor-pointer"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    <span>中止对话</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      startingReview ||
                      !run.worktree_path ||
                      !diff ||
                      diff.files.length === 0 ||
                      run.status === 'running'
                    }
                    onClick={() => void handleCrossReview()}
                    className="btn-jdix-primary px-4 py-1.5 text-xs"
                  >
                    {startingReview ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ScanSearch className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {startingReview
                        ? '启动中...'
                        : dialogueMode === 'single'
                          ? '开始只读 Review'
                          : '启动双 AI 实时互审'}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {/* Custom User Prompt for Cross-Review & Follow-up Fix (Highest Priority) */}
            <div className="relative z-10 rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#52525B]">
                    <Sparkles className="w-3 h-3 text-[#0757F3]" />
                    <span>互审 / 修复补充 Prompt（可选，最高优先级，互审与发回修复均会携带）：</span>
                  </span>
                  {REVIEW_PROMPT_PRESETS.map((preset) => {
                    const added = reviewCustomPrompt.includes(preset.text);
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        disabled={startingReview || run.status === 'running'}
                        onClick={() => {
                          if (added) return;
                          const trimmed = reviewCustomPrompt.trim();
                          const next = trimmed ? `${trimmed}\n- ${preset.text}` : `- ${preset.text}`;
                          setReviewCustomPrompt(next);
                          persistReviewPrompt(next, true);
                        }}
                        className={`px-2.5 py-0.5 rounded-full border text-[10.5px] transition cursor-pointer disabled:opacity-40 ${
                          added
                            ? 'animate-pop-spring bg-[#EEF4FF] border-[#DCE8FF] text-[#052563] font-medium'
                            : 'bg-white hover:bg-[#F4F5F7] border-[#E5E7EB] text-[#52525B] hover:text-[#171717]'
                        }`}
                        title={preset.text}
                      >
                        {added ? `✓ ${preset.label}` : `+ ${preset.label}`}
                      </button>
                    );
                  })}
                </div>
                {reviewCustomPrompt.trim() && (
                  <button
                    type="button"
                    disabled={startingReview || run.status === 'running'}
                    onClick={() => {
                      setReviewCustomPrompt('');
                      persistReviewPrompt('', true);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-[#94A3B8] hover:text-[#171717] cursor-pointer disabled:opacity-40 transition"
                    title="清空互审补充 Prompt"
                  >
                    <Eraser className="w-3 h-3" />
                    <span>清空</span>
                  </button>
                )}
              </div>

              <textarea
                value={reviewCustomPrompt}
                disabled={startingReview || run.status === 'running'}
                onChange={(e) => {
                  const val = e.target.value;
                  setReviewCustomPrompt(val);
                  persistReviewPrompt(val, false);
                }}
                onBlur={() => persistReviewPrompt(reviewCustomPrompt, true)}
                rows={2}
                placeholder="可选：输入你希望 Reviewer 重点审查或 Coder 优先遵循的意见（例如：重点核查接口异常兜底、第 3 条建议先不改动、不要改某公共组件）..."
                className="w-full bg-white border border-[#E5E7EB] rounded-lg px-3.5 py-2 text-xs text-[#171717] placeholder:text-[#94A3B8] focus:outline-none focus:border-[#0757F3] resize-y transition disabled:opacity-50"
              />
            </div>

            {/* Lightweight 1-Row Status & Action Strip (Full live stream rendered cleanly in Tab 02!) */}
            {(crossSummary.sessionCount > 0 || isCrossRunning || Boolean(crossCheckpoint)) && (
              <div className="relative z-10 rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] overflow-hidden">
                {isCrossRunning && <div className="h-[2px] w-full jdix-live-filament" />}
                <div className="px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2 text-xs">
                    {isCrossRunning ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#EEF4FF] border border-[#DCE8FF] text-[#052563] text-[11px] font-medium">
                        <Loader2 className="w-3 h-3 animate-spin text-[#0757F3]" />
                        <span>{crossStreamingLabel || '双 AI 实时对话进行中...'}</span>
                      </span>
                    ) : crossCheckpoint ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-medium">
                        <RotateCcw className="w-3 h-3 text-amber-600" />
                        <span>
                          第 {crossCheckpoint.pass} 轮 ·{' '}
                          {crossCheckpoint.stage === 'coder' ? 'Coder 自动修复' : 'Reviewer 只读审查'} 中断（可断点续跑）
                        </span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-[#171717] font-medium">
                        <ArrowLeftRight className="w-3.5 h-3.5 text-[#0757F3]" />
                        <span>已完成 {crossSummary.sessionCount} 次交叉验证</span>
                      </span>
                    )}
                    <span className="text-[11px] text-[#71717A] hidden sm:inline">
                      完整实时对话与结论可在「02 AI 规划与编码」中全屏查看
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {!isCrossRunning && crossCheckpoint && onResumeCrossReview && (
                      <button
                        type="button"
                        disabled={startingReview || run.status === 'running'}
                        onClick={async () => {
                          setStartingReview(true);
                          setFeedback(null);
                          try {
                            await onResumeCrossReview();
                            onGoToStream();
                          } catch (e) {
                            setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
                          } finally {
                            setStartingReview(false);
                          }
                        }}
                        className="btn-jdix-primary px-3 py-1 !rounded-full text-[11px]"
                      >
                        {startingReview ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Play className="w-3 h-3 fill-current" />
                        )}
                        <span>断点续跑第 {crossCheckpoint.pass} 轮</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={onGoToStream}
                      className="group inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-[#E5E7EB] bg-white hover:bg-[#EEF4FF] hover:border-[#DCE8FF] text-[11px] font-medium text-[#052563] cursor-pointer transition"
                    >
                      <span>去执行流看完整对话</span>
                      <ArrowRight className="w-3 h-3 transition-transform duration-200 group-hover:translate-x-0.5" />
                    </button>

                    {crossSummary.latestReviewerMarkdown && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(crossSummary.latestReviewerMarkdown)
                              .then(() => {
                                setCopiedReview(true);
                                setTimeout(() => setCopiedReview(false), 1500);
                              })
                              .catch(() => {
                                setFeedback({ type: 'err', text: '浏览器剪贴板写入失败，请手动复制' });
                              });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-[#E5E7EB] bg-white hover:bg-[#F4F5F7] text-[11px] font-medium text-[#52525B] hover:text-[#171717] cursor-pointer transition"
                        >
                          {copiedReview ? (
                            <Check className="w-3 h-3 text-emerald-600 animate-pop-spring" />
                          ) : (
                            <Copy className="w-3 h-3 text-[#71717A]" />
                          )}
                          <span>{copiedReview ? '已复制' : '复制最新 Review'}</span>
                        </button>

                        {!isCrossRunning && (
                          <button
                            type="button"
                            disabled={sendingFix || run.status === 'running'}
                            onClick={() => void handleSendReviewFix()}
                            className="btn-jdix-secondary px-3 py-1 text-[11px]"
                            title={
                              reviewCustomPrompt.trim()
                                ? '将最新 Review 报告与上方补充 Prompt 一并发送给 Coder 修复'
                                : '将最新 Review 报告发送给 Coder 直接修复'
                            }
                          >
                            {sendingFix ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Send className="w-3 h-3" />
                            )}
                            <span>{sendingFix ? '发送中...' : '发回 Coder 修复'}</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* Sub-step 4: Delivery Controls */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {/* Git Commit / Push / Local Merge */}
            <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-3.5 transition-colors hover:border-[#D6DCE6]">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-serif text-[16px] font-medium text-[#171717] tracking-[-0.015em] flex items-center gap-2">
                  <span className="jdix-section-dot" />
                  <span>代码提交与合并</span>
                </h3>
                <button
                  type="button"
                  disabled={Boolean(draftingTarget)}
                  onClick={() => void handleGenerateDraft('commit')}
                  title="根据当前 Git Diff 自动提炼 Commit Message 与 MR 标题"
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-[#DCE8FF] bg-[#EEF4FF]/70 hover:bg-[#EEF4FF] disabled:opacity-50 disabled:cursor-not-allowed text-[#052563] text-[11px] font-medium cursor-pointer transition shrink-0"
                >
                  {draftingTarget === 'commit' ? (
                    <Loader2 className="w-3 h-3 text-[#0757F3] animate-spin" />
                  ) : (
                    <Sparkles className="w-3 h-3 text-[#0757F3]" />
                  )}
                  <span>{draftingTarget === 'commit' ? '生成 Commit 中...' : 'AI 生成 Commit'}</span>
                </button>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block text-[11px] font-medium text-[#52525B]">
                    Commit Message
                  </label>
                  {draftHint.commit && (
                    <span
                      className={`text-[11px] px-2 py-0.5 rounded-full border ${
                        draftHint.commit.isAi
                          ? 'text-emerald-700 bg-emerald-50 border-emerald-200/80'
                          : 'text-amber-700 bg-amber-50 border-amber-200/80'
                      }`}
                    >
                      {draftHint.commit.text}
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.target.value)}
                  className="w-full bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-3.5 py-2 text-xs font-mono text-[#171717] focus:outline-none focus:border-[#0757F3] focus:bg-white transition"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={
                    Boolean(submitting) ||
                    !commitMsg.trim() ||
                    !run.worktree_path ||
                    run.status === 'running'
                  }
                  onClick={() => void handleCommitPush(false)}
                  className="btn-jdix-secondary px-3.5 py-1.5 text-xs"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{submitting === 'commit' ? '提交中...' : '仅本地 Commit'}</span>
                </button>
                <button
                  type="button"
                  disabled={
                    Boolean(submitting) ||
                    !commitMsg.trim() ||
                    !run.worktree_path ||
                    run.status === 'running'
                  }
                  onClick={() => void handleCommitPush(true)}
                  className="btn-jdix-primary px-4 py-1.5 text-xs"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{submitting === 'push' ? '推送中...' : `Commit 并推送 ${run.branch_name}`}</span>
                </button>
              </div>

              {run.workspace_mode === 'direct' && (
                <div className="text-[11px] text-amber-800 bg-amber-50/80 border border-amber-200/80 rounded-xl px-3.5 py-2 leading-relaxed">
                  当前为「主目录当前分支」直连模式，Commit / Push 会直接作用在{' '}
                  <code className="px-1.5 py-0.5 rounded bg-white text-amber-900 font-mono">
                    {run.branch_name}
                  </code>
                  ；提交后也可直接用下方功能将其合并到测试 / 发版流水线分支。
                </div>
              )}

              <div className="pt-3 border-t border-[#F1F5F9] space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-[11px] font-medium text-[#52525B] flex items-center gap-1.5">
                    <GitMerge className="w-3.5 h-3.5 text-[#0757F3]" />
                    <span>合并到指定分支（支持触发测试 / 发版流水线）</span>
                  </div>
                  <button
                    type="button"
                    disabled={loadingBranches || !(repo?.id || run.repo_id)}
                    onClick={() => {
                      const rid = repo?.id || run.repo_id;
                      if (rid) void loadRepoBranches(rid, true);
                    }}
                    title="执行 git fetch --prune origin 刷新最新远程分支列表"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] text-[#52525B] hover:text-[#052563] hover:bg-[#EEF4FF] disabled:opacity-45 cursor-pointer transition"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingBranches ? 'animate-spin text-[#0757F3]' : ''}`} />
                    <span>{loadingBranches ? '同步中...' : '刷新分支'}</span>
                  </button>
                </div>

                {/* Source Branch -> Target Branch */}
                <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.25fr)] items-end gap-2">
                  <div className="min-w-0">
                    <label className="block text-[10px] font-medium text-[#71717A] mb-1">
                      源分支
                    </label>
                    <select
                      value={effectiveSourceBranch}
                      onChange={(e) => {
                        const nextSrc = e.target.value;
                        setMergeSourceBranch(nextSrc);
                        setMergeResult(null);
                        if (nextSrc === mergeTargetBranch) {
                          const alt = recentMergeTargets.find(
                            (b) => b !== nextSrc && !isHardProtectedBranchName(b)
                          );
                          setMergeTargetBranch(alt || '');
                        }
                      }}
                      className="w-full bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-2.5 py-1.5 text-xs font-mono text-[#171717] focus:outline-none focus:border-[#0757F3] focus:bg-white cursor-pointer transition"
                    >
                      {run.branch_name && (
                        <option value={run.branch_name}>
                          {run.branch_name}
                          {run.workspace_mode === 'direct' ? '（当前分支）' : '（本次运行）'}
                        </option>
                      )}
                      {run.base_branch && run.base_branch !== run.branch_name && (
                        <option value={run.base_branch}>
                          {run.base_branch}（基准分支）
                        </option>
                      )}
                      {otherLocalSourceBranches.length > 0 && (
                        <optgroup label="其他本地分支">
                          {otherLocalSourceBranches.map((b) => (
                            <option key={b.name} value={b.name}>
                              {b.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                  </div>

                  <div className="hidden sm:flex items-center justify-center pb-2 text-[#94A3B8]">
                    <ArrowRight className="w-3.5 h-3.5" />
                  </div>

                  <div className="min-w-0 relative" ref={targetPickerRef}>
                    <label className="block text-[10px] font-medium text-[#71717A] mb-1">
                      目标分支（支持搜索或手动输入）
                    </label>
                    <div className="relative">
                      <input
                        type="text"
                        value={targetDropdownOpen ? targetQuery : mergeTargetBranch}
                        placeholder={
                          targetDropdownOpen && mergeTargetBranch
                            ? `当前: ${mergeTargetBranch}（输入关键字筛选，或直接输入新分支名）`
                            : '选择或输入目标分支，如 develop / uat / release/...'
                        }
                        onFocus={() => {
                          setTargetQuery('');
                          setTargetDropdownOpen(true);
                        }}
                        onChange={(e) => {
                          setTargetQuery(e.target.value);
                          setMergeTargetBranch(e.target.value);
                          setMergeResult(null);
                          if (!targetDropdownOpen) setTargetDropdownOpen(true);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            setTargetDropdownOpen(false);
                          } else if (
                            e.key === 'Enter' &&
                            targetDropdownOpen &&
                            targetQuery.trim() &&
                            filteredTargetBranches.length > 0
                          ) {
                            e.preventDefault();
                            const first = filteredTargetBranches[0].name;
                            setMergeTargetBranch(first);
                            setTargetQuery(first);
                            setTargetDropdownOpen(false);
                          }
                        }}
                        className="w-full bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg pl-2.5 pr-7 py-1.5 text-xs font-mono text-[#171717] focus:outline-none focus:border-[#0757F3] focus:bg-white transition"
                      />
                      <button
                        type="button"
                        tabIndex={-1}
                        onClick={() => {
                          setTargetDropdownOpen((open) => {
                            if (!open) setTargetQuery('');
                            return !open;
                          });
                        }}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-[#71717A] hover:text-[#171717] cursor-pointer"
                        title="展开目标分支列表"
                      >
                        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${targetDropdownOpen ? 'rotate-180' : ''}`} />
                      </button>
                    </div>

                    {targetDropdownOpen && (
                      <div className="absolute left-0 right-0 bottom-full mb-1.5 rounded-xl border border-[#E5E7EB] bg-white shadow-xl z-30 overflow-hidden">
                        <div className="px-2.5 py-1.5 border-b border-[#F1F5F9] bg-[#F8FAFC] flex items-center gap-1.5 text-[11px] text-[#71717A]">
                          <Search className="w-3 h-3 shrink-0" />
                          <span>
                            {filteredTargetBranches.length > 0
                              ? `按最近提交排序，匹配 ${filteredTargetBranches.length} 个分支`
                              : '未匹配到已有分支（可点击「刷新分支」同步远程）'}
                          </span>
                        </div>
                        <div className="max-h-56 overflow-y-auto py-1">
                          {filteredTargetBranches.map((b) => {
                            const isSelected = b.name === mergeTargetBranch;
                            const isRecent = recentMergeTargets.includes(b.name);
                            return (
                              <button
                                key={b.name}
                                type="button"
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  setMergeTargetBranch(b.name);
                                  setTargetQuery(b.name);
                                  setTargetDropdownOpen(false);
                                  setMergeResult(null);
                                }}
                                className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 text-xs hover:bg-[#EEF4FF]/70 cursor-pointer transition ${
                                  isSelected ? 'bg-[#EEF4FF] text-[#052563] font-medium' : 'text-[#171717]'
                                }`}
                              >
                                <span className="font-mono truncate flex items-center gap-1.5">
                                  {isSelected ? (
                                    <Check className="w-3 h-3 text-[#0757F3] shrink-0" />
                                  ) : (
                                    <GitBranch className="w-3 h-3 text-[#94A3B8] shrink-0" />
                                  )}
                                  <span className="truncate">{b.name}</span>
                                </span>
                                <span className="flex items-center gap-1 shrink-0">
                                  {b.isBase && (
                                    <span className="px-1.5 py-0.5 rounded bg-[#EEF4FF] text-[#0757F3] text-[10px]">
                                      基准
                                    </span>
                                  )}
                                  {isRecent && !b.isBase && (
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px]">
                                      常用
                                    </span>
                                  )}
                                  {b.isReleaseBranch && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200/70 text-[10px]">
                                      发布
                                    </span>
                                  )}
                                  {!b.hasLocal && b.hasRemote && (
                                    <span className="px-1.5 py-0.5 rounded bg-[#F4F5F7] text-[#71717A] text-[10px]">
                                      远程
                                    </span>
                                  )}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                        <div className="px-2.5 py-1.5 border-t border-[#F1F5F9] bg-[#F8FAFC] text-[10px] text-[#94A3B8]">
                          已自动保护 main / master / prod/* 主干与生产分支
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Quick target branch pills */}
                {quickTargetBranches.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10px] text-[#71717A]">快捷目标:</span>
                    {quickTargetBranches.map((branchName) => {
                      const active = effectiveTargetBranch === branchName;
                      const isRel = isReleaseBranchName(branchName);
                      return (
                        <button
                          key={branchName}
                          type="button"
                          onClick={() => {
                            setMergeTargetBranch(branchName);
                            setTargetQuery(branchName);
                            setTargetDropdownOpen(false);
                            setMergeResult(null);
                          }}
                          className={`px-2 py-0.5 rounded-full text-[11px] font-mono border cursor-pointer transition ${
                            active
                              ? isRel
                                ? 'bg-amber-50 border-amber-300 text-amber-800 font-medium'
                                : 'bg-[#EEF4FF] border-[#BFDBFE] text-[#052563] font-medium'
                              : 'bg-[#F8FAFC] border-[#E5E7EB] text-[#52525B] hover:border-[#CBD5E1] hover:bg-white'
                          }`}
                        >
                          {branchName}
                        </button>
                      );
                    })}
                  </div>
                )}

                {branchRefreshNote && (
                  <div className="text-[11px] text-[#71717A]">{branchRefreshNote}</div>
                )}

                {selectedTargetIsHardProtected && (
                  <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2 flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>
                      硬护栏拦截：禁止一键本地合并到受保护主干/生产分支{' '}
                      <code className="font-mono font-semibold">{effectiveTargetBranch}</code>。
                    </span>
                  </div>
                )}

                {selectedTargetIsRelease && (
                  <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 flex items-start gap-1.5 leading-relaxed">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                    <span>
                      <code className="font-mono font-semibold">{effectiveTargetBranch}</code>{' '}
                      属于发布分支，合并并推送后可能触发测试/发版流水线（点击后需二次确认；完成后主仓库会自动切回原分支）。
                    </span>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
                  <label className="inline-flex items-center gap-1.5 text-xs text-[#52525B] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pushBaseOnMerge}
                      onChange={(e) => setPushBaseOnMerge(e.target.checked)}
                      className="rounded border-[#CBD5E1] accent-[#0757F3]"
                    />
                    <span>
                      合并后同步 push origin/{effectiveTargetBranch || '目标分支'}
                    </span>
                  </label>
                  <button
                    type="button"
                    disabled={
                      Boolean(submitting) ||
                      run.status === 'running' ||
                      !effectiveSourceBranch ||
                      !effectiveTargetBranch ||
                      effectiveSourceBranch === effectiveTargetBranch ||
                      selectedTargetIsHardProtected
                    }
                    onClick={() => void handleMergeLocal()}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium cursor-pointer transition ${
                      selectedTargetIsRelease
                        ? 'bg-amber-50 hover:bg-amber-100 border-amber-300 text-amber-800'
                        : 'bg-emerald-50 hover:bg-emerald-100 border-emerald-200 text-emerald-700'
                    }`}
                  >
                    {submitting === 'merge' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <GitMerge className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {submitting === 'merge'
                        ? '合并中...'
                        : effectiveTargetBranch
                          ? pushBaseOnMerge
                            ? `合并并推送 ${effectiveTargetBranch}`
                            : `本地合并到 ${effectiveTargetBranch}`
                          : '请先选择目标分支'}
                    </span>
                  </button>
                </div>

                {mergeResult && (
                  <div
                    className={`rounded-xl border px-3 py-2 text-[11px] flex items-center justify-between gap-2 flex-wrap ${
                      mergeResult.type === 'ok'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-rose-200 bg-rose-50 text-rose-700'
                    }`}
                  >
                    <span>{mergeResult.text}</span>
                    {mergeResult.type === 'ok' && mergeResult.canPromoteFromBase && (
                      <button
                        type="button"
                        onClick={handlePromoteFromBase}
                        className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100/60 font-medium cursor-pointer transition shrink-0"
                      >
                        <span>继续从 {run.base_branch} 合并到发版/测试分支</span>
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                )}
              </div>

              {repo?.codeup_repo_id && (
                <div className="pt-3 border-t border-[#F1F5F9] space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11px] text-[#71717A]">
                      Codeup MR（{effectiveSourceBranch || run.branch_name} →{' '}
                      {effectiveTargetBranch && effectiveTargetBranch !== effectiveSourceBranch
                        ? effectiveTargetBranch
                        : run.base_branch}
                      ）
                    </span>
                    {run.mr_url && (
                      <a
                        href={run.mr_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-[#0757F3] hover:text-[#052563] underline"
                      >
                        打开 MR <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={mrTitle}
                      onChange={(e) => setMrTitle(e.target.value)}
                      className="flex-1 bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-3 py-1.5 text-xs text-[#171717]"
                    />
                    <button
                      type="button"
                      disabled={Boolean(submitting) || run.status === 'running'}
                      onClick={() => void handleCreateMr()}
                      className="btn-jdix-secondary px-3.5 py-1.5 text-xs shrink-0"
                    >
                      创建 MR
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* Yunxiao Comment & Status Writeback */}
            <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-3.5 transition-colors hover:border-[#D6DCE6]">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-serif text-[16px] font-medium text-[#171717] tracking-[-0.015em] flex items-center gap-2">
                  <span className="jdix-section-dot" />
                  <span>云效工作项回写（评论 + 状态流转）</span>
                </h3>
                <button
                  type="button"
                  disabled={Boolean(draftingTarget) || workitem.isLocal}
                  onClick={() => void handleGenerateDraft('comment')}
                  title={
                    workitem.isLocal
                      ? '本地临时任务不支持云效评论回写'
                      : '根据当前代码改动与 AI 摘要自动生成云效工作项评论'
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-[#DCE8FF] bg-[#EEF4FF]/70 hover:bg-[#EEF4FF] disabled:opacity-50 disabled:cursor-not-allowed text-[#052563] text-[11px] font-medium cursor-pointer transition shrink-0"
                >
                  {draftingTarget === 'comment' ? (
                    <Loader2 className="w-3 h-3 text-[#0757F3] animate-spin" />
                  ) : (
                    <Sparkles className="w-3 h-3 text-[#0757F3]" />
                  )}
                  <span>{draftingTarget === 'comment' ? '生成评论中...' : 'AI 生成评论'}</span>
                </button>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block text-[11px] font-medium text-[#52525B]">
                    评论内容（Markdown）
                  </label>
                  {draftHint.comment && (
                    <span
                      className={`text-[11px] px-2 py-0.5 rounded-full border ${
                        draftHint.comment.isAi
                          ? 'text-emerald-700 bg-emerald-50 border-emerald-200/80'
                          : 'text-amber-700 bg-amber-50 border-amber-200/80'
                      }`}
                    >
                      {draftHint.comment.text}
                    </span>
                  )}
                </div>
                <textarea
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                  rows={4}
                  className="w-full bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-3.5 py-2.5 text-xs text-[#171717] focus:outline-none focus:border-[#0757F3] focus:bg-white resize-y transition"
                />
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-[#71717A]">同步修改状态：</span>
                  <select
                    value={nextStatusId}
                    onChange={(e) => setNextStatusId(e.target.value)}
                    disabled={workitem.isLocal || workitem.workflowStatuses.length === 0}
                    className="bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-2.5 py-1.5 text-xs text-[#171717] focus:outline-none focus:border-[#0757F3] cursor-pointer"
                  >
                    <option value="">（不修改状态）</option>
                    {workitem.workflowStatuses.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.displayName}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  disabled={Boolean(submitting) || workitem.isLocal}
                  onClick={() => void handleSyncYunxiao()}
                  className="btn-jdix-primary px-4 py-1.5 text-xs"
                >
                  <MessageSquarePlus className="w-3.5 h-3.5" />
                  <span>{submitting === 'yunxiao' ? '同步中...' : '回写到云效'}</span>
                </button>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
});
