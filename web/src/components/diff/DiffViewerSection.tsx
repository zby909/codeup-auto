import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileCode2,
  Loader2,
  Maximize2,
  Minimize2,
  PanelLeft,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type { DiffFileItem, WorktreeDiffResult } from '../../types';

const INITIAL_FILE_PREVIEW_COUNT = 4;
const INITIAL_FILE_LIST_LIMIT = 40;
const INITIAL_PATCH_LINES_LIMIT = 500;

function stripGitPathPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const trimmed = raw.trim();
  const unquoted =
    trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1).replace(/\\"/g, '"')
      : trimmed;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

/**
 * Split a unified git patch once into a Map<filePath, chunk> so switching files is O(1).
 * Reliably handles paths with spaces, Chinese UTF-8 characters, and renamed files.
 */
export function indexPatchByFile(patch: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!patch.trim()) return map;
  const chunks = patch.split(/(?=^diff --git )/m);
  for (const chunk of chunks) {
    if (!chunk.startsWith('diff --git ')) continue;
    const keys = new Set<string>();

    const renameFrom = chunk.match(/^rename from (.+)$/m);
    const renameTo = chunk.match(/^rename to (.+)$/m);
    if (renameTo?.[1]) keys.add(stripGitPathPrefix(renameTo[1], 'b/'));
    if (renameFrom?.[1]) keys.add(stripGitPathPrefix(renameFrom[1], 'a/'));

    const plusMatch = chunk.match(/^\+\+\+ (.+)$/m);
    if (plusMatch?.[1] && plusMatch[1].trim() !== '/dev/null') {
      keys.add(stripGitPathPrefix(plusMatch[1], 'b/'));
    }
    const minusMatch = chunk.match(/^--- (.+)$/m);
    if (minusMatch?.[1] && minusMatch[1].trim() !== '/dev/null') {
      keys.add(stripGitPathPrefix(minusMatch[1], 'a/'));
    }

    if (keys.size === 0) {
      const firstLine = chunk.split(/\r?\n/, 1)[0] || '';
      const rest = firstLine.slice('diff --git '.length);
      const bIdx = rest.lastIndexOf(' b/');
      if (bIdx > 0) {
        const aPart = rest.slice(0, bIdx);
        const bPart = rest.slice(bIdx + 1);
        keys.add(stripGitPathPrefix(aPart, 'a/'));
        keys.add(stripGitPathPrefix(bPart, 'b/'));
      }
    }

    for (const k of keys) {
      if (k) map.set(k, chunk);
    }
  }
  return map;
}

function getStatusBadgeMeta(status: string): { label: string; cls: string; title: string } {
  const code = (status || 'M').trim().toUpperCase()[0] || 'M';
  if (code === 'A' || code === '?') {
    return {
      label: 'A',
      cls: 'bg-[var(--diff-add-bg)] text-[var(--diff-add-marker)] border-[var(--success-border)]',
      title: '新增文件',
    };
  }
  if (code === 'D') {
    return {
      label: 'D',
      cls: 'bg-[var(--diff-del-bg)] text-[var(--diff-del-marker)] border-[var(--danger-border)]',
      title: '删除文件',
    };
  }
  if (code === 'R' || code === 'C') {
    return {
      label: code,
      cls: 'bg-[var(--reviewer-soft)] text-[var(--reviewer)] border-[var(--reviewer-border)]',
      title: code === 'R' ? '重命名文件' : '复制文件',
    };
  }
  return {
    label: 'M',
    cls: 'bg-[var(--surface-subtle)] text-[var(--ink-secondary)] border-[var(--line)]',
    title: '修改文件',
  };
}

interface ParsedPatchLine {
  text: string;
  kind: 'file' | 'hunk' | 'add' | 'del' | 'meta' | 'ctx';
  oldNum: string;
  newNum: string;
}

function parsePatchLines(patchText: string): ParsedPatchLine[] {
  if (!patchText.trim()) return [];
  const raw = patchText.split(/\r?\n/);
  const out: ParsedPatchLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of raw) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      out.push({ text: line, kind: 'file', oldNum: '', newNum: '' });
    } else if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
        inHunk = true;
      }
      out.push({ text: line, kind: 'hunk', oldNum: '…', newNum: '…' });
    } else if (
      !inHunk &&
      (line.startsWith('+++') ||
        line.startsWith('---') ||
        /^(?:index |new file|deleted file|rename |similarity |Binary files)/.test(line))
    ) {
      out.push({ text: line, kind: 'meta', oldNum: '', newNum: '' });
    } else if (line.startsWith('+') && inHunk) {
      out.push({ text: line, kind: 'add', oldNum: '', newNum: String(newLine++) });
    } else if (line.startsWith('-') && inHunk) {
      out.push({ text: line, kind: 'del', oldNum: String(oldLine++), newNum: '' });
    } else if (inHunk && !line.startsWith('\\')) {
      out.push({ text: line, kind: 'ctx', oldNum: String(oldLine++), newNum: String(newLine++) });
    } else {
      out.push({ text: line, kind: 'ctx', oldNum: '', newNum: '' });
    }
  }
  return out;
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

  const parsedLines = useMemo(() => parsePatchLines(patchText), [patchText]);

  if (parsedLines.length === 0) {
    return (
      <div className="p-10 text-center text-xs text-[var(--ink-muted)]">
        {emptyLabel || '当前工作区与基准分支相比尚无代码变更。'}
      </div>
    );
  }

  const visibleLines =
    parsedLines.length > lineLimit ? parsedLines.slice(0, lineLimit) : parsedLines;
  const remaining = parsedLines.length - visibleLines.length;

  return (
    <div className="font-mono text-[11.5px] sm:text-[12.5px] leading-[19px] sm:leading-[21px] overflow-x-auto bg-[var(--surface-editor)]">
      <div className="min-w-max">
        {visibleLines.map((row, idx) => {
          let rowCls = 'text-[var(--ink-body)]';
          let gutterCls = 'text-[var(--ink-muted)] border-[var(--line-subtle)]';
          if (row.kind === 'file') {
            rowCls =
              'bg-[var(--surface-nav)] text-[var(--ink-primary)] font-semibold py-1.5 mt-2 first:mt-0 border-y border-[var(--line)]';
          } else if (row.kind === 'hunk') {
            rowCls = 'diff-line-hunk py-0.5 font-medium';
            gutterCls = 'text-[var(--diff-hunk-ink)] border-[var(--line-subtle)]';
          } else if (row.kind === 'add') {
            rowCls = 'diff-line-add';
            gutterCls = 'diff-line-add-marker border-[var(--line-subtle)]';
          } else if (row.kind === 'del') {
            rowCls = 'diff-line-del';
            gutterCls = 'diff-line-del-marker border-[var(--line-subtle)]';
          } else if (row.kind === 'meta') {
            rowCls = 'text-[var(--ink-muted)] text-[11.5px]';
          }
          return (
            <div key={idx} className={`${rowCls} flex`}>
              <span
                className={`w-7 sm:w-10 shrink-0 select-none text-right pr-1 sm:pr-2 text-[10px] sm:text-[10.5px] border-r tabular-nums ${gutterCls}`}
              >
                {row.oldNum}
              </span>
              <span
                className={`w-7 sm:w-10 shrink-0 select-none text-right pr-1 sm:pr-2 text-[10px] sm:text-[10.5px] border-r tabular-nums ${gutterCls}`}
              >
                {row.newNum}
              </span>
              <span className="px-2 sm:px-3.5 whitespace-pre flex-1">{row.text || ' '}</span>
            </div>
          );
        })}
      </div>

      {remaining > 0 && (
        <div className="px-4 py-3 border-t border-[var(--line-subtle)] bg-[var(--surface-nav)] flex items-center justify-center gap-2 font-sans sticky left-0">
          <button
            type="button"
            onClick={() => setLineLimit((n) => n + 500)}
            className="btn-secondary h-7 px-3 text-xs"
          >
            继续显示 +500 行（剩余 {remaining} 行）
          </button>
          <button
            type="button"
            onClick={() => setLineLimit(parsedLines.length)}
            className="px-2.5 py-1 rounded-md text-xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer transition"
          >
            全部展开
          </button>
        </div>
      )}
    </div>
  );
});

/**
 * Compact-by-default memoized Diff Viewer:
 * Renders a whisper-quiet 1-row changed-files strip when collapsed (zero patch render cost),
 * and expands smoothly inline or directly into a full-screen review overlay on demand.
 */
export const DiffViewerSection = memo(function DiffViewerSection({
  runId,
  visible = true,
  diff,
  totalStats,
  loadingDiff,
  canRevert,
  revertingPath,
  onRevertFile,
  fullscreenFeedback = null,
  onDismissFeedback,
}: {
  runId: string;
  visible?: boolean;
  diff: WorktreeDiffResult | null;
  totalStats: { adds: number; dels: number };
  loadingDiff: boolean;
  canRevert: boolean;
  revertingPath: string | null;
  onRevertFile: (filePath: string, status: string, oldPath?: string) => void;
  fullscreenFeedback?: { type: 'ok' | 'err'; text: string } | null;
  onDismissFeedback?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fileDrawerOpen, setFileDrawerOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [showAllPatch, setShowAllPatch] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [fileFilter, setFileFilter] = useState('');

  useEffect(() => {
    setExpanded(false);
    setFullscreen(false);
    setFileDrawerOpen(false);
    setSelectedFile(null);
    setShowAllPatch(false);
    setShowAllFiles(false);
    setFileFilter('');
  }, [runId]);

  useEffect(() => {
    if (!visible && fullscreen) {
      setFullscreen(false);
    }
  }, [visible, fullscreen]);

  const fullscreenBackdropDownRef = useRef(false);
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  useEffect(() => {
    if (!diff || diff.files.length === 0) {
      setSelectedFile(null);
      setShowAllPatch(false);
      setFileFilter('');
      return;
    }
    if (diff.files.length <= 1) {
      setShowAllPatch(false);
    }
    if (!selectedFile || !diff.files.some((f) => f.path === selectedFile)) {
      setSelectedFile(diff.files[0].path);
    }
  }, [diff, selectedFile]);

  const isOpen = expanded || fullscreen;

  const patchIndex = useMemo(
    () => (isOpen ? indexPatchByFile(diff?.patch || '') : new Map<string, string>()),
    [isOpen, diff?.patch]
  );

  const files = diff?.files || [];
  const filteredFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (!q) return files;
    return files.filter(
      (f) =>
        f.path.toLowerCase().includes(q) ||
        (f.oldPath && f.oldPath.toLowerCase().includes(q))
    );
  }, [files, fileFilter]);

  const activeFile = showAllPatch
    ? null
    : selectedFile || filteredFiles[0]?.path || files[0]?.path || null;
  const activeFileIndex = useMemo(
    () => (activeFile ? files.findIndex((f) => f.path === activeFile) : -1),
    [files, activeFile]
  );
  const activeFileItem: DiffFileItem | undefined =
    activeFileIndex >= 0 ? files[activeFileIndex] : undefined;

  const isPatchTruncated = Boolean(
    diff?.truncated || (diff?.patch && diff.patch.includes('已截断前 250KB'))
  );

  const activePatchText = useMemo(() => {
    if (!isOpen || !diff?.patch) return '';
    if (showAllPatch) return diff.patch;
    if (!activeFile) return '';
    return (
      patchIndex.get(activeFile) ||
      (activeFileItem?.oldPath ? patchIndex.get(activeFileItem.oldPath) : '') ||
      ''
    );
  }, [isOpen, diff?.patch, showAllPatch, activeFile, activeFileItem?.oldPath, patchIndex]);

  const previewFiles = files.slice(0, INITIAL_FILE_PREVIEW_COUNT);
  const visibleFiles =
    showAllFiles || fileFilter.trim() || filteredFiles.length <= INITIAL_FILE_LIST_LIMIT
      ? filteredFiles
      : filteredFiles.slice(0, INITIAL_FILE_LIST_LIMIT);

  const selectFilePath = (filePath: string) => {
    setSelectedFile(filePath);
    setShowAllPatch(false);
    setFileDrawerOpen(false);
  };

  const openFileInline = (filePath: string) => {
    setSelectedFile(filePath);
    setShowAllPatch(false);
    setExpanded(true);
  };

  const navigateFile = (delta: -1 | 1) => {
    if (files.length <= 1) return;
    const baseIdx = activeFileIndex >= 0 ? activeFileIndex : 0;
    const nextIdx = (baseIdx + delta + files.length) % files.length;
    setSelectedFile(files[nextIdx].path);
    setShowAllPatch(false);
  };

  const fileListContent = (
    <>
      <div className="px-3 py-2 border-b border-[var(--line)] space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-[var(--ink-secondary)] tabular-nums">
            变更文件 ({filteredFiles.length}/{files.length})
          </span>
          <div className="flex items-center gap-1.5">
            {files.length > 1 && (
              <button
                type="button"
                onClick={() => setShowAllPatch((v) => !v)}
                className="text-[var(--accent)] hover:underline font-medium cursor-pointer shrink-0"
              >
                {showAllPatch ? '单文件' : '合并全部'}
              </button>
            )}
            {fileDrawerOpen && !fullscreen && (
              <button
                type="button"
                onClick={() => setFileDrawerOpen(false)}
                className="p-0.5 rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] @[920px]:hidden cursor-pointer"
                title="关闭文件列表"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
        {(files.length > 4 || Boolean(fileFilter)) && (
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[var(--ink-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              placeholder="过滤文件名或路径..."
              className="wb-input w-full rounded-md pl-8 pr-7 py-1 text-[11px] font-mono placeholder:text-[var(--ink-muted)]"
            />
            {fileFilter && (
              <button
                type="button"
                onClick={() => setFileFilter('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto min-h-0">
        {filteredFiles.length === 0 ? (
          <div className="p-5 text-xs text-[var(--ink-muted)]">
            {files.length === 0 ? '暂无改动文件' : '无匹配文件'}
          </div>
        ) : (
          <>
            <div className="divide-y divide-[var(--line-subtle)]">
              {visibleFiles.map((f) => {
                const slashIdx = f.path.lastIndexOf('/');
                const fileName = slashIdx >= 0 ? f.path.slice(slashIdx + 1) : f.path;
                const dirPath = slashIdx >= 0 ? f.path.slice(0, slashIdx) : '';
                const isActive = !showAllPatch && activeFile === f.path;
                const badge = getStatusBadgeMeta(f.status);
                return (
                  <div
                    key={f.path}
                    onClick={() => selectFilePath(f.path)}
                    className={`group w-full text-left px-2.5 py-2 flex items-center justify-between gap-2 text-xs transition cursor-pointer ${
                      isActive
                        ? 'bg-[var(--surface-editor)] text-[var(--ink-primary)] font-medium border-l-2 border-l-[var(--accent)] pl-[8px]'
                        : 'hover:bg-[var(--surface-hover)] text-[var(--ink-body)]'
                    }`}
                  >
                    <div className="flex items-start gap-2 min-w-0">
                      <span
                        className={`mt-0.5 px-1 py-0 rounded border font-mono text-[9.5px] font-semibold leading-tight shrink-0 ${badge.cls}`}
                        title={badge.title}
                      >
                        {badge.label}
                      </span>
                      <div
                        className="min-w-0 leading-tight"
                        title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                      >
                        <div className="font-mono text-[11.5px] font-medium text-[var(--ink-primary)] truncate">
                          {fileName}
                        </div>
                        {(dirPath || f.oldPath) && (
                          <div className="font-mono text-[10px] text-[var(--ink-muted)] truncate mt-0.5">
                            {f.oldPath ? `← ${f.oldPath}` : dirPath}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="text-[10px] font-mono tabular-nums">
                        <span className="diff-line-add-marker">+{f.additions}</span>{' '}
                        <span className="diff-line-del-marker">-{f.deletions}</span>
                      </span>
                      {canRevert && f.uncommitted !== false && (
                        <button
                          type="button"
                          disabled={revertingPath === f.path}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRevertFile(f.path, f.status, f.oldPath);
                          }}
                          className="p-1 rounded text-[var(--ink-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] opacity-0 group-hover:opacity-100 focus:opacity-100 transition cursor-pointer disabled:opacity-40"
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

            {!showAllFiles && !fileFilter.trim() && filteredFiles.length > INITIAL_FILE_LIST_LIMIT && (
              <div className="p-2.5 border-t border-[var(--line)] bg-[var(--surface-editor)] text-center">
                <button
                  type="button"
                  onClick={() => setShowAllFiles(true)}
                  className="text-[11px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                >
                  展开全部 {filteredFiles.length} 个变更文件（还有{' '}
                  {filteredFiles.length - INITIAL_FILE_LIST_LIMIT} 个）
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );

  const expandedSplitView = (
    <div className="flex-1 flex min-h-0 overflow-hidden relative">
      {/* Docked Left File List (>= 920px inline, or md+ in fullscreen) */}
      <div
        className={
          fullscreen
            ? 'hidden md:flex w-[260px] shrink-0 border-r border-[var(--line)] bg-[var(--surface-nav)] flex-col min-h-0'
            : 'hidden @[920px]:flex w-[236px] shrink-0 border-r border-[var(--line)] bg-[var(--surface-nav)] flex-col min-h-0'
        }
      >
        {fileListContent}
      </div>

      {/* Slide-over File List Overlay on narrow containers (and < md in fullscreen) */}
      {fileDrawerOpen && (
        <>
          <div
            className={
              fullscreen
                ? 'absolute inset-0 z-20 bg-black/20 md:hidden'
                : 'absolute inset-0 z-20 bg-black/20 @[920px]:hidden'
            }
            onClick={() => setFileDrawerOpen(false)}
          />
          <div
            className={
              fullscreen
                ? 'absolute inset-y-0 left-0 z-30 w-[260px] max-w-[85%] border-r border-[var(--line)] bg-[var(--surface-nav)] shadow-xl flex flex-col min-h-0 md:hidden'
                : 'absolute inset-y-0 left-0 z-30 w-[260px] max-w-[85%] border-r border-[var(--line)] bg-[var(--surface-nav)] shadow-xl flex flex-col min-h-0 @[920px]:hidden'
            }
          >
            {fileListContent}
          </div>
        </>
      )}

      {/* Patch Pane */}
      <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-[var(--surface-editor)]">
        {/* Crisp 34px Patch Toolbar */}
        <div className="h-[34px] px-3 border-b border-[var(--line)] bg-[var(--surface-nav)] flex items-center justify-between gap-2 shrink-0 text-[11px]">
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {files.length > 0 && (
              <div
                className={
                  fullscreen
                    ? 'flex items-center gap-1.5 md:hidden min-w-0'
                    : 'flex items-center gap-1.5 @[920px]:hidden min-w-0'
                }
              >
                <button
                  type="button"
                  onClick={() => setFileDrawerOpen((v) => !v)}
                  className={`inline-flex items-center gap-1 h-6 px-2 rounded border text-[11px] font-medium transition cursor-pointer shrink-0 ${
                    fileDrawerOpen
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--line)] bg-[var(--surface-editor)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                  }`}
                  title="展开变更文件列表"
                >
                  <PanelLeft className="w-3 h-3" />
                  <span className="tabular-nums">{files.length}</span>
                </button>
                <select
                  value={showAllPatch ? '__all__' : activeFile || ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === '__all__') {
                      setShowAllPatch(true);
                    } else if (val) {
                      setSelectedFile(val);
                      setShowAllPatch(false);
                    }
                  }}
                  className="wb-input h-6 rounded px-1.5 text-[11px] font-mono max-w-[240px] truncate cursor-pointer"
                >
                  {files.length > 1 && <option value="__all__">全部文件 ({files.length})</option>}
                  {files.map((f) => (
                    <option key={f.path} value={f.path}>
                      [{f.status || 'M'}] {f.path} (+{f.additions}/-{f.deletions})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div
              className={`${
                fullscreen ? 'hidden md:flex' : 'hidden @[920px]:flex'
              } items-center gap-1.5 min-w-0 flex-1`}
            >
              <FileCode2 className="w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0" />
              {showAllPatch ? (
                <span className="font-medium text-[var(--ink-primary)] truncate">
                  合并查看全部 {files.length} 个变更文件
                </span>
              ) : activeFile ? (
                <>
                  <span
                    className="font-mono text-[11.5px] font-medium text-[var(--ink-primary)] truncate"
                    title={activeFile}
                  >
                    {activeFile}
                  </span>
                  {activeFileItem?.oldPath && (
                    <span className="text-[10.5px] text-[var(--reviewer)] shrink-0 truncate max-w-[160px]">
                      ← {activeFileItem.oldPath}
                    </span>
                  )}
                  {activeFileItem && (
                    <span className="text-[10.5px] font-mono tabular-nums shrink-0 ml-1">
                      <span className="diff-line-add-marker font-semibold">
                        +{activeFileItem.additions}
                      </span>{' '}
                      <span className="diff-line-del-marker font-semibold">
                        -{activeFileItem.deletions}
                      </span>
                    </span>
                  )}
                </>
              ) : (
                <span className="text-[var(--ink-muted)]">
                  {loadingDiff ? '正在计算 Diff...' : '无代码变更'}
                </span>
              )}
            </div>

            {isPatchTruncated && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--warning-soft)] border border-[var(--warning-border)] text-[var(--warning)] text-[10px] font-medium shrink-0">
                截断前 250KB
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {files.length > 1 && !showAllPatch && (
              <div className="inline-flex items-center rounded border border-[var(--line)] bg-[var(--surface-editor)] overflow-hidden">
                <button
                  type="button"
                  onClick={() => navigateFile(-1)}
                  className="h-6 px-1.5 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] cursor-pointer transition"
                  title="上一个文件"
                  aria-label="上一个文件"
                >
                  <ChevronUp className="w-3.5 h-3.5" />
                </button>
                <span className="px-1.5 text-[10.5px] font-mono text-[var(--ink-muted)] tabular-nums border-x border-[var(--line-subtle)]">
                  {activeFileIndex >= 0 ? activeFileIndex + 1 : 1}/{files.length}
                </span>
                <button
                  type="button"
                  onClick={() => navigateFile(1)}
                  className="h-6 px-1.5 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] cursor-pointer transition"
                  title="下一个文件"
                  aria-label="下一个文件"
                >
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {canRevert && activeFileItem && activeFileItem.uncommitted !== false && !showAllPatch && (
              <button
                type="button"
                disabled={revertingPath === activeFileItem.path}
                onClick={() =>
                  onRevertFile(activeFileItem.path, activeFileItem.status, activeFileItem.oldPath)
                }
                className="inline-flex items-center gap-1 h-6 px-2 rounded border border-[var(--line)] bg-[var(--surface-editor)] hover:border-[var(--danger-border)] hover:bg-[var(--danger-soft)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--danger)] transition cursor-pointer disabled:opacity-40"
                title={`撤销此文件改动 (${activeFileItem.path})`}
              >
                {revertingPath === activeFileItem.path ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <RotateCcw className="w-3 h-3" />
                )}
                <span>撤销</span>
              </button>
            )}
          </div>
        </div>

        {/* Scrollable Patch Body */}
        <div className="flex-1 overflow-y-auto min-h-0">
          {loadingDiff ? (
            <div className="p-10 flex items-center justify-center gap-2 text-xs text-[var(--ink-muted)]">
              <Loader2 className="w-4 h-4 animate-spin text-[var(--accent)]" />
              <span>正在计算 Git Diff...</span>
            </div>
          ) : (
            <PatchLinesView
              patchText={activePatchText}
              emptyLabel={
                !diff
                  ? '暂未获取到代码变更，请查看上方提示或点击刷新重试。'
                  : activeFile
                  ? isPatchTruncated
                    ? `Diff 总体积超过 250KB 上限已截断，文件 ${activeFile} 未包含在预览片段中，请点击顶栏「VS Code」查看完整改动。`
                    : `文件 ${activeFile} 无文本 Diff（可能为二进制文件、纯重命名或空文件）`
                  : '当前工作区与基准分支相比尚无代码变更。'
              }
            />
          )}
        </div>
      </div>
    </div>
  );

  // Fullscreen Portal Modal (can be launched directly from collapsed bar!)
  if (fullscreen && typeof document !== 'undefined') {
    return createPortal(
      <div
        data-codeup-overlay="true"
        className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] p-0 sm:p-6 flex items-center justify-center"
        onMouseDown={(e) => {
          fullscreenBackdropDownRef.current = e.target === e.currentTarget;
        }}
        onClick={(e) => {
          const shouldClose =
            fullscreenBackdropDownRef.current && e.target === e.currentTarget;
          fullscreenBackdropDownRef.current = false;
          if (shouldClose) setFullscreen(false);
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="全屏 Diff 审阅"
          className="w-full h-full max-w-[1640px] rounded-none sm:rounded-xl border-0 sm:border border-[var(--line)] bg-[var(--surface-editor)] overflow-hidden flex flex-col shadow-2xl"
        >
          <div className="h-10 px-4 border-b border-[var(--line)] bg-[var(--surface-nav)] flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <h3 className="text-[13px] font-semibold text-[var(--ink-primary)]">全屏 Diff 审阅</h3>
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--surface-subtle)] text-[11px] font-mono text-[var(--ink-secondary)] tabular-nums">
                <span>{files.length} 个文件</span>
                <span className="diff-line-add-marker font-semibold">+{totalStats.adds}</span>
                <span className="diff-line-del-marker font-semibold">-{totalStats.dels}</span>
              </span>
            </div>
            <button
              type="button"
              onClick={() => setFullscreen(false)}
              className="btn-secondary h-7 px-2.5 text-[11.5px]"
              title="退出全屏 (Esc)"
            >
              <Minimize2 className="w-3.5 h-3.5" />
              <span>退出全屏</span>
            </button>
          </div>
          {fullscreenFeedback && (
            <div
              className={`shrink-0 border-b px-4 py-1.5 text-xs font-medium flex items-center justify-between gap-2 ${
                fullscreenFeedback.type === 'ok'
                  ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                  : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
              }`}
            >
              <span className="min-w-0 break-words">{fullscreenFeedback.text}</span>
              {onDismissFeedback && (
                <button
                  type="button"
                  onClick={onDismissFeedback}
                  className="p-0.5 rounded hover:bg-black/10 shrink-0 cursor-pointer"
                  aria-label="关闭提示"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
          {expandedSplitView}
        </div>
      </div>,
      document.body
    );
  }

  return (
    <section className="rounded-lg border border-[var(--line)] bg-[var(--surface-editor)] overflow-hidden">
      {/* Compact Single-Row Changed Files Header */}
      <div
        onClick={() => {
          if (!expanded && !selectedFile && files[0]) {
            setSelectedFile(files[0].path);
          }
          setExpanded((v) => !v);
        }}
        className="px-3.5 py-2 flex items-center justify-between gap-2.5 flex-wrap cursor-pointer hover:bg-[var(--surface-nav)]/70 transition select-none"
      >
        <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
          <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--ink-primary)] shrink-0">
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
            )}
            <span>变更文件</span>
          </span>

          {loadingDiff ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-muted)]">
              <Loader2 className="w-3 h-3 animate-spin text-[var(--accent)]" />
              <span>计算中...</span>
            </span>
          ) : !diff ? (
            <span className="inline-flex items-center px-2 py-0.5 rounded bg-[var(--surface-subtle)] text-[11px] text-[var(--ink-muted)] shrink-0">
              未获取 Diff
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--surface-subtle)] text-[11px] font-mono text-[var(--ink-secondary)] tabular-nums shrink-0">
              <span>{files.length} 文件</span>
              <span className="diff-line-add-marker font-semibold">+{totalStats.adds}</span>
              <span className="diff-line-del-marker font-semibold">-{totalStats.dels}</span>
            </span>
          )}

          {/* Quick File Preview Chips when collapsed */}
          {!expanded && previewFiles.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap min-w-0">
              {previewFiles.map((f) => {
                const slashIdx = f.path.lastIndexOf('/');
                const fileName = slashIdx >= 0 ? f.path.slice(slashIdx + 1) : f.path;
                const badge = getStatusBadgeMeta(f.status);
                return (
                  <button
                    key={f.path}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openFileInline(f.path);
                    }}
                    title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--line)] bg-[var(--surface-nav)] hover:bg-[var(--surface-hover)] text-[11px] font-mono text-[var(--ink-body)] hover:text-[var(--ink-primary)] transition cursor-pointer"
                  >
                    <span
                      className={`px-1 rounded border text-[9px] font-semibold leading-tight ${badge.cls}`}
                    >
                      {badge.label}
                    </span>
                    <span className="max-w-[150px] truncate">{fileName}</span>
                    <span className="text-[10px] tabular-nums">
                      <span className="diff-line-add-marker">+{f.additions}</span>{' '}
                      <span className="diff-line-del-marker">-{f.deletions}</span>
                    </span>
                  </button>
                );
              })}
              {files.length > previewFiles.length && (
                <span className="text-[11px] text-[var(--ink-muted)] font-mono">
                  +{files.length - previewFiles.length}
                </span>
              )}
            </div>
          )}

          {isPatchTruncated && (
            <span className="px-1.5 py-0.5 rounded bg-[var(--warning-soft)] border border-[var(--warning-border)] text-[var(--warning)] text-[10px] font-medium">
              截断前 250KB
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {files.length > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (!selectedFile && files[0]) setSelectedFile(files[0].path);
                setFullscreen(true);
              }}
              className="btn-secondary h-6 px-2 text-[11px]"
              title="直接全屏审阅 Diff"
            >
              <Maximize2 className="w-3 h-3 text-[var(--ink-muted)]" />
              <span>全屏</span>
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (!expanded && !selectedFile && files[0]) {
                setSelectedFile(files[0].path);
              }
              setExpanded((v) => !v);
            }}
            className="btn-secondary h-6 px-2 text-[11px]"
          >
            <span>{expanded ? '收起 Diff' : '展开 Diff'}</span>
          </button>
        </div>
      </div>

      {/* On-Demand Expandable Split Diff View */}
      {expanded && (
        <div className="h-[500px] border-t border-[var(--line)] flex flex-col min-h-0">
          {expandedSplitView}
        </div>
      )}
    </section>
  );
});
