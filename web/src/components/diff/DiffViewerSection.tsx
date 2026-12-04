import { memo, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, Loader2, RotateCcw } from 'lucide-react';
import type { WorktreeDiffResult } from '../../types';

const INITIAL_FILE_PREVIEW_COUNT = 5;
const INITIAL_FILE_LIST_LIMIT = 10;
const INITIAL_PATCH_LINES_LIMIT = 500;

function stripGitPathPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted =
    raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replace(/\\"/g, '"') : raw;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

/**
 * Split a unified git patch once into a Map<filePath, chunk> so switching files is O(1).
 * Handles both unquoted and double-quoted git paths (spaces / special chars).
 */
export function indexPatchByFile(patch: string): Map<string, string> {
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
          cls =
            'bg-[#F4F5F7] text-[#052563] font-semibold px-3.5 py-1.5 mt-2 border-y border-[#E5E7EB]';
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
export const DiffViewerSection = memo(function DiffViewerSection({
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

  useEffect(() => {
    setExpanded(false);
    setSelectedFile(null);
    setShowAllPatch(false);
    setShowAllFiles(false);
  }, [runId]);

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

      {expanded && (
        <div className="border-t border-[#E5E7EB] grid grid-cols-1 lg:grid-cols-12 min-h-[320px] max-h-[540px]">
          <div className="lg:col-span-4 2xl:col-span-3 border-b lg:border-b-0 lg:border-r border-[#E5E7EB] overflow-y-auto bg-[#F8FAFC]">
            <div className="px-4 py-2 border-b border-[#E5E7EB] flex items-center justify-between gap-2 text-[11px]">
              <span className="font-medium text-[#52525B]">点击文件切换（单文件渲染）</span>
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
