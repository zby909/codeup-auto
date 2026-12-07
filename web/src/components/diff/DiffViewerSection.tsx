import { memo, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Loader2,
  Maximize2,
  Minimize2,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type { DiffFileItem, WorktreeDiffResult } from '../../types';

const INITIAL_FILE_PREVIEW_COUNT = 5;
const INITIAL_FILE_LIST_LIMIT = 15;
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

    // Prefer explicit header lines which are never split by spaces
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

    // Fallback for binary/empty files without +++/--- headers: parse `diff --git a/... b/...`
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
      cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      title: '新增文件',
    };
  }
  if (code === 'D') {
    return {
      label: 'D',
      cls: 'bg-rose-50 text-rose-700 border-rose-200',
      title: '删除文件',
    };
  }
  if (code === 'R' || code === 'C') {
    return {
      label: code,
      cls: 'bg-violet-50 text-violet-700 border-violet-200',
      title: code === 'R' ? '重命名文件' : '复制文件',
    };
  }
  return {
    label: 'M',
    cls: 'bg-[#EEF4FF] text-[#052563] border-[#DCE8FF]',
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
      <div className="p-10 text-center text-xs text-[#94A3B8]">
        {emptyLabel || '当前工作区与基准分支相比尚无代码变更。'}
      </div>
    );
  }

  const visibleLines =
    parsedLines.length > lineLimit ? parsedLines.slice(0, lineLimit) : parsedLines;
  const remaining = parsedLines.length - visibleLines.length;

  return (
    <div className="font-mono text-[11px] leading-5 overflow-x-auto bg-white">
      <div className="min-w-max">
        {visibleLines.map((row, idx) => {
          let rowCls = 'text-[#3F3F46]';
          if (row.kind === 'file') {
            rowCls =
              'bg-[#F4F5F7] text-[#052563] font-semibold py-1.5 mt-2 border-y border-[#E5E7EB]';
          } else if (row.kind === 'hunk') {
            rowCls = 'bg-[#F8FAFC] text-[#64748B] py-0.5 font-semibold';
          } else if (row.kind === 'add') {
            rowCls = 'bg-emerald-50 text-emerald-800';
          } else if (row.kind === 'del') {
            rowCls = 'bg-rose-50 text-rose-800';
          } else if (row.kind === 'meta') {
            rowCls = 'text-[#94A3B8]';
          }
          return (
            <div key={idx} className={`${rowCls} flex`}>
              <span className="w-10 shrink-0 select-none text-right pr-2 text-[10px] text-[#52647A] border-r border-[#F1F5F9] tabular-nums">
                {row.oldNum}
              </span>
              <span className="w-10 shrink-0 select-none text-right pr-2 text-[10px] text-[#52647A] border-r border-[#F1F5F9] tabular-nums">
                {row.newNum}
              </span>
              <span className="px-3 whitespace-pre flex-1">{row.text || ' '}</span>
            </div>
          );
        })}
      </div>

      {remaining > 0 && (
        <div className="px-4 py-3 border-t border-[#F1F5F9] bg-[#F8FAFC] flex items-center justify-center gap-2 font-sans sticky left-0">
          <button
            type="button"
            onClick={() => setLineLimit((n) => n + 500)}
            className="px-3 py-1 rounded-full border border-[#E5E7EB] bg-white hover:bg-[#EEF4FF] hover:border-[#DCE8FF] text-xs font-medium text-[#052563] transition cursor-pointer"
          >
            继续显示 +500 行（剩余 {remaining} 行）
          </button>
          <button
            type="button"
            onClick={() => setLineLimit(parsedLines.length)}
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
export const DiffViewerSection = memo(function DiffViewerSection({
  runId,
  visible = true,
  diff,
  totalStats,
  loadingDiff,
  canRevert,
  revertingPath,
  onRevertFile,
}: {
  runId: string;
  visible?: boolean;
  diff: WorktreeDiffResult | null;
  totalStats: { adds: number; dels: number };
  loadingDiff: boolean;
  canRevert: boolean;
  revertingPath: string | null;
  onRevertFile: (filePath: string, status: string, oldPath?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [showAllPatch, setShowAllPatch] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [fileFilter, setFileFilter] = useState('');

  useEffect(() => {
    setExpanded(false);
    setFullscreen(false);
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
      return;
    }
    if (selectedFile && !diff.files.some((f) => f.path === selectedFile)) {
      setSelectedFile(diff.files[0].path);
    }
  }, [diff, selectedFile]);

  const patchIndex = useMemo(() => indexPatchByFile(diff?.patch || ''), [diff?.patch]);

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

  const activeFile = showAllPatch ? null : selectedFile || filteredFiles[0]?.path || files[0]?.path || null;
  const activeFileItem: DiffFileItem | undefined = useMemo(
    () => (activeFile ? files.find((f) => f.path === activeFile) : undefined),
    [files, activeFile]
  );

  const isPatchTruncated = Boolean(
    diff?.truncated || (diff?.patch && diff.patch.includes('已截断前 250KB'))
  );

  const activePatchText = useMemo(() => {
    if (!expanded || !diff?.patch) return '';
    if (showAllPatch) return diff.patch;
    if (!activeFile) return '';
    return (
      patchIndex.get(activeFile) ||
      (activeFileItem?.oldPath ? patchIndex.get(activeFileItem.oldPath) : '') ||
      ''
    );
  }, [expanded, diff?.patch, showAllPatch, activeFile, activeFileItem?.oldPath, patchIndex]);

  const previewFiles = files.slice(0, INITIAL_FILE_PREVIEW_COUNT);
  const visibleFiles =
    showAllFiles || fileFilter.trim() || filteredFiles.length <= INITIAL_FILE_LIST_LIMIT
      ? filteredFiles
      : filteredFiles.slice(0, INITIAL_FILE_LIST_LIMIT);

  const openFileInDiff = (filePath: string) => {
    setSelectedFile(filePath);
    setShowAllPatch(false);
    setExpanded(true);
  };

  const sectionBody = (
    <section
      className={
        fullscreen
          ? 'w-full h-full rounded-2xl border border-[#E5E7EB] bg-white overflow-hidden flex flex-col shadow-2xl'
          : 'rounded-2xl border border-[#E5E7EB] bg-white overflow-hidden transition-colors hover:border-[#D6DCE6]'
      }
    >
      <div
        onClick={() => {
          if (fullscreen) return;
          if (!expanded && !selectedFile && files[0]) {
            setSelectedFile(files[0].path);
          }
          setExpanded((v) => !v);
        }}
        className={`px-5 py-3.5 flex items-center justify-between gap-3 flex-wrap select-none shrink-0 ${
          fullscreen ? 'border-b border-[#E5E7EB] bg-white' : 'cursor-pointer hover:bg-[#F8FAFC]/80 transition'
        }`}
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
          {isPatchTruncated && (
            <span className="px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10.5px] font-medium">
              已截断至前 250KB
            </span>
          )}
          {!expanded && files.length > 0 && (
            <span className="text-[11px] text-[#94A3B8] hidden sm:inline">
              默认折叠以节省渲染开销 · 点击文件或展开按需查看
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {expanded && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setFullscreen((v) => !v);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-white text-[11.5px] font-medium text-[#52525B] hover:text-[#171717] transition cursor-pointer"
              title={fullscreen ? '退出大窗模式 (Esc)' : '大窗全屏审阅 Diff'}
            >
              {fullscreen ? (
                <>
                  <Minimize2 className="w-3.5 h-3.5" />
                  <span>退出大窗</span>
                </>
              ) : (
                <>
                  <Maximize2 className="w-3.5 h-3.5" />
                  <span>大窗查看</span>
                </>
              )}
            </button>
          )}

          {!fullscreen && (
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
              {expanded ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
            </button>
          )}
        </div>
      </div>

      {!expanded && files.length > 0 && (
        <div className="px-5 pb-3.5 pt-0.5 flex items-center gap-1.5 flex-wrap">
          {previewFiles.map((f) => {
            const slashIdx = f.path.lastIndexOf('/');
            const fileName = slashIdx >= 0 ? f.path.slice(slashIdx + 1) : f.path;
            const badge = getStatusBadgeMeta(f.status);
            return (
              <button
                key={f.path}
                type="button"
                onClick={() => openFileInDiff(f.path)}
                title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#EEF4FF] hover:border-[#C7DAFE] text-[11px] font-mono text-[#27272A] hover:text-[#052563] transition cursor-pointer"
              >
                <span
                  className={`px-1 py-0 rounded border text-[9.5px] font-semibold leading-tight ${badge.cls}`}
                  title={badge.title}
                >
                  {badge.label}
                </span>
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

      {expanded && (
        <div
          className={
            fullscreen
              ? 'flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12'
              : 'border-t border-[#E5E7EB] grid grid-cols-1 lg:grid-cols-12 min-h-[340px] max-h-[580px]'
          }
        >
          <div className="lg:col-span-4 2xl:col-span-3 border-b lg:border-b-0 lg:border-r border-[#E5E7EB] flex flex-col min-h-0 bg-[#F8FAFC]">
            <div className="px-3.5 py-2 border-b border-[#E5E7EB] space-y-2 shrink-0">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-medium text-[#52525B]">
                  变更文件 ({filteredFiles.length}/{files.length})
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
              {files.length > 5 && (
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-[#94A3B8] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={fileFilter}
                    onChange={(e) => setFileFilter(e.target.value)}
                    placeholder="过滤文件名或路径..."
                    className="w-full bg-white border border-[#E5E7EB] rounded-lg pl-8 pr-7 py-1 text-[11px] font-mono text-[#171717] placeholder:text-[#52647A] focus:outline-none focus:border-[#0757F3]"
                  />
                  {fileFilter && (
                    <button
                      type="button"
                      onClick={() => setFileFilter('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-[#94A3B8] hover:text-[#171717] cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto min-h-0">
              {filteredFiles.length === 0 ? (
                <div className="p-5 text-xs text-[#94A3B8]">
                  {files.length === 0 ? '暂无改动文件' : '无匹配文件'}
                </div>
              ) : (
                <>
                  <div className="divide-y divide-[#F1F5F9]">
                    {visibleFiles.map((f) => {
                      const slashIdx = f.path.lastIndexOf('/');
                      const fileName = slashIdx >= 0 ? f.path.slice(slashIdx + 1) : f.path;
                      const dirPath = slashIdx >= 0 ? f.path.slice(0, slashIdx) : '';
                      const isActive = !showAllPatch && activeFile === f.path;
                      const badge = getStatusBadgeMeta(f.status);
                      return (
                        <div
                          key={f.path}
                          onClick={() => {
                            setSelectedFile(f.path);
                            setShowAllPatch(false);
                          }}
                          className={`group w-full text-left px-3 py-2 flex items-center justify-between gap-2 text-xs transition cursor-pointer ${
                            isActive
                              ? 'bg-[#EEF4FF] text-[#052563] font-medium border-l-2 border-l-[#0757F3]'
                              : 'hover:bg-white text-[#3F3F46]'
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
                              <div className="font-mono text-[11.5px] font-medium text-[#171717] truncate">
                                {fileName}
                              </div>
                              {(dirPath || f.oldPath) && (
                                <div className="font-mono text-[10px] text-[#94A3B8] truncate mt-0.5">
                                  {f.oldPath ? `← ${f.oldPath}` : dirPath}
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
                                  onRevertFile(f.path, f.status, f.oldPath);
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

                  {!showAllFiles && !fileFilter.trim() && filteredFiles.length > INITIAL_FILE_LIST_LIMIT && (
                    <div className="p-2.5 border-t border-[#E5E7EB] bg-white text-center">
                      <button
                        type="button"
                        onClick={() => setShowAllFiles(true)}
                        className="text-[11px] font-medium text-[#0757F3] hover:text-[#052563] hover:underline cursor-pointer"
                      >
                        展开全部 {filteredFiles.length} 个变更文件（还有{' '}
                        {filteredFiles.length - INITIAL_FILE_LIST_LIMIT} 个）
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          <div className="lg:col-span-8 2xl:col-span-9 overflow-y-auto min-h-0 bg-white">
            {loadingDiff ? (
              <div className="p-10 flex items-center justify-center gap-2 text-xs text-[#71717A]">
                <Loader2 className="w-4 h-4 animate-spin text-[#0757F3]" />
                <span>正在计算 Git Diff...</span>
              </div>
            ) : (
              <>
                {activeFile && !showAllPatch && (
                  <div className="px-4 py-1.5 border-b border-[#F1F5F9] bg-[#F8FAFC] flex items-center justify-between gap-2 text-[11px] font-mono text-[#52525B] sticky top-0 z-10">
                    <span className="inline-flex items-center gap-1.5 truncate">
                      <FileCode2 className="w-3.5 h-3.5 text-[#94A3B8] shrink-0" />
                      <span className="truncate">{activeFile}</span>
                    </span>
                    {activeFileItem?.oldPath && (
                      <span className="text-[10px] text-violet-700 shrink-0">
                        重命名自 {activeFileItem.oldPath}
                      </span>
                    )}
                  </div>
                )}
                <PatchLinesView
                  patchText={activePatchText}
                  emptyLabel={
                    activeFile
                      ? isPatchTruncated
                        ? `Diff 总体积超过 250KB 上限已截断，文件 ${activeFile} 未包含在预览片段中，请点击顶栏「VS Code」查看完整改动。`
                        : `文件 ${activeFile} 无文本 Diff（可能为二进制文件、纯重命名或空文件）`
                      : '当前工作区与基准分支相比尚无代码变更。'
                  }
                />
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );

  if (fullscreen && typeof document !== 'undefined') {
    return createPortal(
      <div
        data-codeup-overlay="true"
        className="fixed inset-0 z-50 bg-slate-950/45 backdrop-blur-[2px] p-4 sm:p-6 flex items-center justify-center"
        onClick={() => setFullscreen(false)}
      >
        <div className="w-full h-full max-w-[1600px]" onClick={(e) => e.stopPropagation()}>
          {sectionBody}
        </div>
      </div>,
      document.body
    );
  }

  return sectionBody;
});
