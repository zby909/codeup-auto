import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Code2,
  FileDiff,
  FolderGit2,
  GitBranch,
  Loader2,
  RefreshCw,
  Square,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import type { RepoRecord, RunRecord, RunStatus } from '../types';

interface RunsDrawerProps {
  open: boolean;
  runs: RunRecord[];
  repos: RepoRecord[];
  activeRunId: string | null;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onSelectRun: (run: RunRecord, tab: 'stream' | 'diff') => void;
}

type FilterKey = 'all' | 'running' | 'waiting_review' | 'completed' | 'failed';

function statusMeta(status: RunStatus): { label: string; cls: string } {
  switch (status) {
    case 'running':
      return { label: '运行中', cls: 'bg-[#EEF4FF] border-[#DCE8FF] text-[#052563]' };
    case 'waiting_review':
      return { label: '待验收', cls: 'bg-emerald-50 border-emerald-200 text-emerald-700' };
    case 'completed':
      return { label: '已完成', cls: 'bg-[#F4F5F7] border-[#E5E7EB] text-[#52525B]' };
    case 'failed':
      return { label: '失败', cls: 'bg-rose-50 border-rose-200 text-rose-700' };
    case 'aborted':
      return { label: '已中止', cls: 'bg-amber-50 border-amber-200 text-amber-800' };
    default:
      return { label: '排队中', cls: 'bg-[#F8FAFC] border-[#E5E7EB] text-[#71717A]' };
  }
}

function formatTime(ts: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}

export function RunsDrawer({
  open,
  runs,
  repos,
  activeRunId,
  onClose,
  onRefresh,
  onSelectRun,
}: RunsDrawerProps) {
  const [filter, setFilter] = useState<FilterKey>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [batchCleaning, setBatchCleaning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (open) setToast(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const repoNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of repos) map.set(r.id, r.name);
    return map;
  }, [repos]);

  const counts = useMemo(() => {
    let running = 0;
    let waiting = 0;
    let completed = 0;
    let failed = 0;
    let cleanableWorktrees = 0;
    const cleanableRunIds: string[] = [];
    for (const r of runs) {
      if (r.status === 'running') running++;
      else if (r.status === 'waiting_review') waiting++;
      else if (r.status === 'completed') completed++;
      else if (r.status === 'failed' || r.status === 'aborted') failed++;

      if (
        r.worktree_path &&
        r.workspace_mode !== 'direct' &&
        r.status !== 'running' &&
        r.status !== 'waiting_review'
      ) {
        cleanableWorktrees++;
        cleanableRunIds.push(r.id);
      }
    }
    return { running, waiting, completed, failed, cleanableWorktrees, cleanableRunIds };
  }, [runs]);

  const filtered = useMemo(() => {
    if (filter === 'all') return runs;
    if (filter === 'failed') {
      return runs.filter((r) => r.status === 'failed' || r.status === 'aborted');
    }
    return runs.filter((r) => r.status === filter);
  }, [runs, filter]);

  if (!open) return null;

  const handleRefresh = async () => {
    setRefreshing(true);
    setToast(null);
    try {
      await onRefresh();
    } catch (e) {
      setToast({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setRefreshing(false);
    }
  };

  const handleBatchCleanup = async () => {
    if (counts.cleanableWorktrees === 0) {
      setToast({ type: 'ok', text: '没有可批量清理的已完成/失败 Worktree 目录' });
      return;
    }
    if (
      !window.confirm(
        `确认清理 ${counts.cleanableWorktrees} 个已完成/失败任务的 Worktree 目录吗？（运行中与待验收任务的目录不会被清理）`
      )
    ) {
      return;
    }
    setBatchCleaning(true);
    setToast(null);
    try {
      const res = await api.cleanupCompletedRuns(counts.cleanableRunIds);
      const reasonParts: string[] = [];
      if (res.skippedReasons?.dirty) reasonParts.push(`${res.skippedReasons.dirty} 个含未提交改动`);
      if (res.skippedReasons?.resumable) reasonParts.push(`${res.skippedReasons.resumable} 个含互审断点`);
      if (res.skippedReasons?.queued) reasonParts.push(`${res.skippedReasons.queued} 个含排队指令`);
      const skippedMsg =
        res.skippedProtected && res.skippedProtected > 0
          ? `（已自动保护 ${res.skippedProtected} 个目录${reasonParts.length > 0 ? `：${reasonParts.join('、')}` : ''}）`
          : '';
      setToast({
        type: 'ok',
        text: `已清理 ${res.cleaned} 个 Worktree 隔离目录${skippedMsg}`,
      });
      await onRefresh();
    } catch (e) {
      setToast({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBatchCleaning(false);
    }
  };

  const handleAbort = async (run: RunRecord) => {
    setBusyId(run.id);
    setToast(null);
    try {
      await api.abortRun(run.id);
      setToast({ type: 'ok', text: `已发送中止信号：${run.workitem_serial}` });
      await onRefresh();
    } catch (e) {
      setToast({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyId(null);
    }
  };

  const handleCleanupOne = async (run: RunRecord) => {
    if (!window.confirm(`确认清理 ${run.workitem_serial} 的 Worktree 目录吗？`)) return;
    setBusyId(run.id);
    setToast(null);
    try {
      await api.cleanupRun(run.id, false);
      setToast({ type: 'ok', text: `已清理 ${run.workitem_serial} 的隔离目录` });
      await onRefresh();
    } catch (e) {
      setToast({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenVscode = async (run: RunRecord) => {
    setBusyId(run.id);
    setToast(null);
    try {
      await api.openRunWorktree(run.id, 'vscode');
      setToast({
        type: 'ok',
        text: `已调用 VS Code 打开 ${run.workitem_serial} 的${run.workspace_mode === 'direct' ? '本地主目录' : '隔离 Worktree'}`,
      });
    } catch (e) {
      setToast({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/25 backdrop-blur-[2px] flex justify-end"
      onClick={onClose}
    >
      <aside
        className="w-full max-w-xl h-full bg-[#F8FAFC] border-l border-[#E5E7EB] shadow-[0_0_48px_rgba(15,23,42,0.14)] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 bg-white border-b border-[#E5E7EB] flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2.5 font-serif text-[18px] font-medium tracking-[-0.015em] text-[#171717]">
              <span className="jdix-section-dot" />
              <span>全局运行中心</span>
            </div>
            <div className="text-[11px] text-[#71717A] tabular-nums pl-[19px]">
              共 {runs.length} 条记录 · {counts.running} 运行中 · {counts.waiting} 待验收
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={batchCleaning}
              onClick={() => void handleBatchCleanup()}
              className="inline-flex h-8 items-center gap-1 px-3 rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] disabled:opacity-45 text-[11px] font-medium text-[#52525B] hover:text-[#171717] transition cursor-pointer"
              title="清理所有已完成/失败任务的 Worktree（保留运行中与待验收目录）"
            >
              {batchCleaning ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0757F3]" />
              ) : (
                <Trash2 className="w-3.5 h-3.5 text-[#71717A]" />
              )}
              <span>
                清理目录
                {counts.cleanableWorktrees > 0 ? ` (${counts.cleanableWorktrees})` : ''}
              </span>
            </button>

            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[#52525B] hover:text-[#171717] cursor-pointer transition"
              title="刷新运行列表"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin text-[#0757F3]' : ''}`} />
            </button>

            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[#E5E7EB] bg-white hover:bg-[#F4F5F7] text-[#71717A] hover:text-[#171717] cursor-pointer transition"
              title="关闭抽屉"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Filter bar — JDIX Rounded-Full Pill */}
        <div className="px-5 py-3 bg-white border-b border-[#F1F5F9] shrink-0">
          <div className="inline-flex items-center gap-0.5 p-1 rounded-full border border-[#EAECEF] bg-[#F4F5F7] flex-wrap">
            {(
              [
                { id: 'all', label: `全部 ${runs.length}` },
                { id: 'running', label: `运行中 ${counts.running}` },
                { id: 'waiting_review', label: `待验收 ${counts.waiting}` },
                { id: 'completed', label: `已完成 ${counts.completed}` },
                { id: 'failed', label: `失败 ${counts.failed}` },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={`px-3 py-1 rounded-full text-[11px] font-medium transition cursor-pointer tabular-nums ${
                  filter === f.id
                    ? 'bg-white text-[#052563] font-semibold shadow-[0_1px_2px_rgba(15,23,42,0.06)]'
                    : 'text-[#52525B] hover:text-[#171717]'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {toast && (
          <div
            className={`mx-5 mt-3 rounded-xl border px-3.5 py-2 text-xs flex items-center justify-between gap-2 ${
              toast.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-700'
            }`}
          >
            <span>{toast.text}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              className="opacity-60 hover:opacity-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Runs List */}
        <div className="flex-1 overflow-y-auto p-5 space-y-3">
          {filtered.length === 0 ? (
            <div className="rounded-2xl border border-[#E5E7EB] bg-white p-10 text-center text-xs text-[#94A3B8]">
              当前筛选条件下暂无 AI 运行记录
            </div>
          ) : (
            filtered.map((run) => {
              const st = statusMeta(run.status);
              const repoName = repoNameMap.get(run.repo_id) || '未知仓库';
              const isCurrent = run.id === activeRunId;
              const isBusy = busyId === run.id;

              return (
                <div
                  key={run.id}
                  className={`rounded-2xl border bg-white p-4 space-y-2.5 transition ${
                    isCurrent
                      ? 'border-[#0757F3]/50 ring-2 ring-[#0757F3]/10'
                      : 'border-[#E5E7EB] hover:border-[#CBD5E1]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono text-[11px] font-semibold text-[#052563]">
                          {run.workitem_serial}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-medium ${st.cls}`}
                        >
                          {run.status === 'running' && (
                            <span className="w-1.5 h-1.5 rounded-full bg-[#0757F3] animate-pulse" />
                          )}
                          {run.status === 'waiting_review' && (
                            <CheckCircle2 className="w-2.5 h-2.5" />
                          )}
                          {run.status === 'failed' && <XCircle className="w-2.5 h-2.5" />}
                          <span>{st.label}</span>
                        </span>
                        <span className="text-[10.5px] text-[#71717A] font-mono">
                          {run.mode === 'plan' ? 'Plan' : 'Execute'}
                        </span>
                        {run.workspace_mode === 'direct' && (
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 font-medium">
                            主目录直连
                          </span>
                        )}
                      </div>

                      <div
                        className="text-[13px] font-semibold text-[#171717] leading-snug line-clamp-2 cursor-pointer hover:text-[#0757F3] transition"
                        onClick={() => onSelectRun(run, 'stream')}
                      >
                        {run.workitem_subject}
                      </div>
                    </div>

                    <span className="text-[10.5px] font-mono text-[#94A3B8] shrink-0 tabular-nums">
                      {formatTime(run.updated_at)}
                    </span>
                  </div>

                  {/* Quiet inline metadata row */}
                  <div className="flex items-center gap-2 flex-wrap text-[11px] text-[#71717A]">
                    <span className="inline-flex items-center gap-1">
                      <FolderGit2 className="w-3 h-3 text-[#94A3B8]" />
                      <span className="text-[#3F3F46] font-medium">{repoName}</span>
                    </span>
                    {run.branch_name && (
                      <>
                        <span className="text-[#CBD5E1]">·</span>
                        <span className="inline-flex items-center gap-1 font-mono text-[10.5px]">
                          <GitBranch className="w-3 h-3 text-[#94A3B8]" />
                          <span className="max-w-[160px] truncate">{run.branch_name}</span>
                        </span>
                      </>
                    )}
                    <span className="text-[#CBD5E1]">·</span>
                    <span className="font-mono text-[10.5px] text-[#71717A]">
                      {run.runner.toUpperCase()} / {run.actual_model || run.model || '默认'}
                    </span>
                    {!run.worktree_path && (
                      <span className="text-[10.5px] text-[#94A3B8]">· 目录已清理</span>
                    )}
                  </div>

                  {run.error_message && (
                    <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-1.5 line-clamp-2">
                      {run.error_message}
                    </div>
                  )}

                  {/* Quick actions */}
                  <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-[#F1F5F9]">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={() => onSelectRun(run, 'stream')}
                        className="btn-jdix-primary px-3 py-1 text-[11px]"
                      >
                        <ArrowUpRight className="w-3 h-3" />
                        <span>定位查看</span>
                      </button>

                      {run.worktree_path && (
                        <>
                          <button
                            type="button"
                            onClick={() => onSelectRun(run, 'diff')}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F8FAFC] text-[11px] font-medium text-[#52525B] hover:text-[#171717] cursor-pointer transition"
                          >
                            <FileDiff className="w-3 h-3 text-[#71717A]" />
                            <span>Diff</span>
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleOpenVscode(run)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F8FAFC] text-[11px] font-medium text-[#52525B] hover:text-[#171717] cursor-pointer disabled:opacity-45 transition"
                            title={
                              run.workspace_mode === 'direct'
                                ? '在 VS Code 中打开本地主目录'
                                : '在 VS Code 中打开隔离 Worktree'
                            }
                          >
                            <Code2 className="w-3 h-3 text-[#71717A]" />
                            <span>VS Code</span>
                          </button>
                        </>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      {run.status === 'running' ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleAbort(run)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-[11px] font-medium text-rose-700 cursor-pointer disabled:opacity-45 transition"
                        >
                          <Square className="w-2.5 h-2.5 fill-current" />
                          <span>中止</span>
                        </button>
                      ) : (
                        run.worktree_path && run.workspace_mode !== 'direct' && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleCleanupOne(run)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-[#71717A] hover:text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-45 transition"
                            title="清理此运行的 Worktree 目录"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>清理目录</span>
                          </button>
                        )
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
