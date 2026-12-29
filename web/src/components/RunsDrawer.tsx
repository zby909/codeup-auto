import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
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
import { confirmDialog } from './ConfirmDialogHost';
import { SCRATCH_REPO_ID, type RepoRecord, type RunRecord } from '../types';
import {
  formatSilentBadgeShort,
  formatSilentDurationZh,
  RUN_STALL_WARN_MS,
  type StalledRunInfo,
} from '../utils/runStall';

interface RunsDrawerProps {
  open: boolean;
  runs: RunRecord[];
  repos: RepoRecord[];
  activeRunId: string | null;
  stalledByRunId?: Record<string, StalledRunInfo>;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onSelectRun: (run: RunRecord, tab: 'stream' | 'diff') => void;
}

type FilterKey = 'active' | 'completed' | 'failed' | 'all';

function statusMeta(run: RunRecord, isNonGit: boolean): { label: string; cls: string } {
  switch (run.status) {
    case 'running':
      return {
        label: '运行中',
        cls: 'bg-[var(--running-soft)] border-[var(--running-border)] text-[var(--running)]',
      };
    case 'waiting_review':
      return {
        label: isNonGit ? '报告待看' : run.mode === 'plan' ? '方案待确认' : '代码待验收',
        cls: 'bg-[var(--success-soft)] border-[var(--success-border)] text-[var(--success)]',
      };
    case 'completed':
      return {
        label: '已完成',
        cls: 'bg-[var(--surface-subtle)] border-[var(--line)] text-[var(--ink-secondary)]',
      };
    case 'failed':
      return {
        label: '失败',
        cls: 'bg-[var(--danger-soft)] border-[var(--danger-border)] text-[var(--danger)]',
      };
    case 'aborted':
      return {
        label: '已中止',
        cls: 'bg-[var(--warning-soft)] border-[var(--warning-border)] text-[var(--warning)]',
      };
    default:
      return {
        label: '排队中',
        cls: 'bg-[var(--surface-nav)] border-[var(--line)] text-[var(--ink-muted)]',
      };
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
  stalledByRunId,
  onClose,
  onRefresh,
  onSelectRun,
}: RunsDrawerProps) {
  const [filter, setFilter] = useState<FilterKey>('active');
  const [refreshing, setRefreshing] = useState(false);
  const [batchCleaning, setBatchCleaning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const backdropDownRef = useRef(false);

  useEffect(() => {
    if (open) {
      setToast(null);
      setFilter('active');
    }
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
      if (r.status === 'running' || r.status === 'queued') running++;
      else if (r.status === 'waiting_review') waiting++;
      else if (r.status === 'completed') completed++;
      else if (r.status === 'failed' || r.status === 'aborted') failed++;

      if (r.status !== 'running' && r.status !== 'waiting_review') {
        const wsList = r.workspaces || [];
        const cleanableCountForRun =
          wsList.length > 0
            ? wsList.filter(
                (w) =>
                  w.access === 'write' &&
                  w.workspace_mode !== 'direct' &&
                  Boolean(w.worktree_path)
              ).length
            : r.worktree_path && r.workspace_mode !== 'direct'
              ? 1
              : 0;
        if (cleanableCountForRun > 0) {
          cleanableWorktrees += cleanableCountForRun;
          cleanableRunIds.push(r.id);
        }
      }
    }
    return {
      active: running + waiting,
      running,
      waiting,
      completed,
      failed,
      cleanableWorktrees,
      cleanableRunIds,
    };
  }, [runs]);

  const filtered = useMemo(() => {
    if (filter === 'all') return runs;
    if (filter === 'active') {
      return runs.filter(
        (r) => r.status === 'running' || r.status === 'queued' || r.status === 'waiting_review'
      );
    }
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
    const ok = await confirmDialog({
      title: '批量清理 Worktree 目录',
      message: `确认清理 ${counts.cleanableWorktrees} 个已完成/失败任务的 Worktree 目录吗？\n\n运行中与待验收任务的目录会自动保留，不会被清理。`,
      confirmLabel: '确认清理',
      tone: 'warning',
    });
    if (!ok) {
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

  const handleMarkCompleted = async (run: RunRecord) => {
    setBusyId(run.id);
    setToast(null);
    try {
      await api.completeRun(run.id);
      setToast({ type: 'ok', text: `已标记完成：${run.workitem_serial}` });
      await onRefresh();
    } catch (e) {
      setToast({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyId(null);
    }
  };

  const getCleanableWorktrees = (run: RunRecord) => {
    const ws = run.workspaces || [];
    if (ws.length > 0) {
      return ws.filter(
        (w) => w.access === 'write' && w.workspace_mode !== 'direct' && Boolean(w.worktree_path)
      );
    }
    return [];
  };

  const handleCleanupOne = async (run: RunRecord) => {
    const cleanableWs = getCleanableWorktrees(run);
    const hasLegacyWt =
      (run.workspaces || []).length === 0 && run.workspace_mode !== 'direct' && Boolean(run.worktree_path);
    if (cleanableWs.length === 0 && !hasLegacyWt) return;
    const dirDesc =
      cleanableWs.length > 1
        ? `共 ${cleanableWs.length} 个隔离目录：\n${cleanableWs
            .map((w) => `- ${w.repo_name || w.repo_id}: ${w.worktree_path}`)
            .join('\n')}`
        : `目录：${cleanableWs[0]?.worktree_path || run.worktree_path}`;
    const ok = await confirmDialog({
      title: '清理 Worktree 隔离目录',
      message: `确认清理 ${run.workitem_serial} 的 Worktree 目录吗？\n\n${dirDesc}\n\n⚠️ 目录内未提交的代码改动将会永久丢失（保留本地分支，不影响主仓库目录）。`,
      confirmLabel: '放弃未提交改动并清理',
      tone: 'danger',
    });
    if (!ok) return;
    setBusyId(run.id);
    setToast(null);
    try {
      if (cleanableWs.length > 0) {
        const failed: string[] = [];
        let removedCount = 0;
        for (const ws of cleanableWs) {
          try {
            await api.cleanupRun(run.id, false, ws.id);
            removedCount++;
          } catch (err) {
            failed.push(`${ws.repo_name || ws.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (failed.length > 0) {
          setToast({
            type: 'err',
            text: `已清理 ${removedCount}/${cleanableWs.length} 个目录；部分失败：${failed.join('；')}`,
          });
        } else {
          setToast({
            type: 'ok',
            text:
              cleanableWs.length > 1
                ? `已清理 ${run.workitem_serial} 的全部 ${cleanableWs.length} 个隔离目录`
                : `已清理 ${run.workitem_serial} 的隔离目录`,
          });
        }
      } else {
        await api.cleanupRun(run.id, false);
        setToast({ type: 'ok', text: `已清理 ${run.workitem_serial} 的隔离目录` });
      }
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
      const res = await api.openRunWorktree(run.id, 'vscode');
      setToast({
        type: 'ok',
        text: res.multiRoot
          ? `已调用 VS Code 打开 ${run.workitem_serial} 的多根工作区`
          : `已调用 VS Code 打开 ${run.workitem_serial} 的${run.workspace_mode === 'direct' ? '本地主目录' : '隔离 Worktree'}`,
      });
    } catch (e) {
      setToast({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      data-codeup-overlay="true"
      className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex justify-end"
      onMouseDown={(e) => {
        backdropDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const shouldClose = backdropDownRef.current && e.target === e.currentTarget;
        backdropDownRef.current = false;
        if (shouldClose) onClose();
      }}
    >
      <aside
        className="w-full max-w-xl h-full bg-[var(--surface-nav)] border-l border-[var(--line)] shadow-2xl flex flex-col"
      >
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 bg-[var(--surface-editor)] border-b border-[var(--line)] flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0 space-y-0.5">
            <div className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--ink-primary)]">
              全局运行中心
            </div>
            <div className="text-[11px] text-[var(--ink-muted)] tabular-nums">
              共 {runs.length} 条记录 · {counts.running} 运行中 · {counts.waiting} 待处理
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={batchCleaning}
              onClick={() => void handleBatchCleanup()}
              className="btn-secondary h-7 px-2.5 text-[11px]"
              title="清理所有已完成/失败任务的 Worktree（保留运行中与待验收目录）"
            >
              {batchCleaning ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)]" />
              ) : (
                <Trash2 className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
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
              className="btn-secondary h-7 w-7 p-0"
              title="刷新运行列表"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin text-[var(--accent)]' : ''}`} />
            </button>

            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] cursor-pointer transition"
              title="关闭抽屉"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Filter bar — Crisp Segmented Control */}
        <div className="px-4 sm:px-5 py-2.5 bg-[var(--surface-editor)] border-b border-[var(--line)] shrink-0">
          <div className="inline-flex items-center gap-0.5 p-0.5 rounded-md border border-[var(--line)] bg-[var(--surface-subtle)] flex-wrap">
            {(
              [
                { id: 'active', label: `运行中 + 待处理 ${counts.active}` },
                { id: 'completed', label: `已完成 ${counts.completed}` },
                { id: 'failed', label: `失败 ${counts.failed}` },
                { id: 'all', label: `全部 ${runs.length}` },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={`px-2.5 py-1 rounded-[4px] text-[11px] font-medium transition cursor-pointer tabular-nums ${
                  filter === f.id
                    ? 'bg-[var(--surface-editor)] text-[var(--ink-primary)] font-semibold shadow-xs'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {toast && (
          <div
            className={`mx-5 mt-3 rounded-lg border px-3.5 py-2 text-xs flex items-center justify-between gap-2 ${
              toast.type === 'ok'
                ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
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
        <div className="flex-1 overflow-y-auto p-3 sm:p-4 pb-[max(1rem,env(safe-area-inset-bottom))] space-y-2.5">
          {filtered.length === 0 ? (
            <div className="rounded-lg border border-[var(--line)] bg-[var(--surface-editor)] p-10 text-center text-xs text-[var(--ink-muted)]">
              当前筛选条件下暂无 AI 运行记录
            </div>
          ) : (
            filtered.map((run) => {
              const isScratch = run.repo_id === SCRATCH_REPO_ID;
              const repoObj = repos.find((r) => r.id === run.repo_id);
              const runWs = run.workspaces || [];
              const isMultiWs = runWs.length > 1;
              const cleanableWorktrees = getCleanableWorktrees(run);
              const hasCleanableWorktree =
                cleanableWorktrees.length > 0 ||
                (runWs.length === 0 && run.workspace_mode !== 'direct' && Boolean(run.worktree_path));
              const hasAnyWritableGit = isMultiWs
                ? runWs.some((w) => w.access === 'write' && w.is_git)
                : !isScratch &&
                  repoObj?.is_git !== false &&
                  !(run.workspace_mode === 'direct' && !run.branch_name);
              const isNonGit = isScratch || !hasAnyWritableGit;
              const hasAnyOpenablePath =
                runWs.length > 0
                  ? runWs.some((w) =>
                      w.workspace_mode === 'worktree'
                        ? Boolean(w.worktree_path)
                        : Boolean(w.worktree_path || w.source_path)
                    )
                  : Boolean(run.worktree_path);
              const st = statusMeta(run, isNonGit);
              const primaryRepoName = isScratch
                ? '独立测试工作区'
                : repoNameMap.get(run.repo_id) || runWs[0]?.repo_name || '未知目录';
              const repoName = isMultiWs
                ? `${primaryRepoName} +${runWs.length - 1}`
                : primaryRepoName;
              const isCurrent = run.id === activeRunId;
              const isBusy = busyId === run.id;
              const stallInfo = run.status === 'running' ? stalledByRunId?.[run.id] : undefined;
              const isStalled = Boolean(stallInfo && stallInfo.silentMs >= RUN_STALL_WARN_MS);

              return (
                <div
                  key={run.id}
                  className={`rounded-lg border bg-[var(--surface-editor)] p-4 space-y-2.5 transition ${
                    isCurrent
                      ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]/20'
                      : 'border-[var(--line)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono text-[11px] font-semibold text-[var(--ink-primary)]">
                          {run.workitem_serial}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium ${st.cls}`}
                        >
                          {run.status === 'running' && (
                            <span className="w-1.5 h-1.5 rounded-full bg-[var(--running)] animate-pulse" />
                          )}
                          {run.status === 'waiting_review' && (
                            <CheckCircle2 className="w-2.5 h-2.5" />
                          )}
                          {run.status === 'failed' && <XCircle className="w-2.5 h-2.5" />}
                          <span>{st.label}</span>
                        </span>
                        {isStalled && stallInfo && (
                          <span
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50 text-amber-800 text-[10px] font-medium tabular-nums"
                            title={`已连续 ${formatSilentDurationZh(stallInfo.silentMs)} 无新输出${stallInfo.lastEventTitle ? `（最后动态：${stallInfo.lastEventTitle}）` : ''}`}
                          >
                            <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                            <span>静默 {formatSilentBadgeShort(stallInfo.silentMs)}</span>
                          </span>
                        )}
                        <span className="text-[10.5px] text-[var(--ink-muted)] font-mono">
                          {run.mode === 'plan' ? 'Plan' : 'Execute'}
                        </span>
                        {isScratch ? (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--running-soft)] border border-[var(--running-border)] text-[var(--running)] font-medium">
                            独立测试沙盒
                          </span>
                        ) : isNonGit ? (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--running-soft)] border border-[var(--running-border)] text-[var(--running)] font-medium">
                            非 Git 目录
                          </span>
                        ) : run.workspace_mode === 'direct' ? (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--warning-soft)] border border-[var(--warning-border)] text-[var(--warning)] font-medium">
                            主目录直连
                          </span>
                        ) : null}
                      </div>

                      <div
                        className="text-[13px] font-semibold text-[var(--ink-primary)] leading-snug line-clamp-2 cursor-pointer hover:text-[var(--accent)] transition"
                        onClick={() => onSelectRun(run, 'stream')}
                      >
                        {run.workitem_subject}
                      </div>
                    </div>

                    <span className="text-[10.5px] font-mono text-[var(--ink-muted)] shrink-0 tabular-nums">
                      {formatTime(run.updated_at)}
                    </span>
                  </div>

                  {/* Quiet inline metadata row */}
                  <div className="flex items-center gap-2 flex-wrap text-[11px] text-[var(--ink-muted)]">
                    {!isScratch && (
                      <>
                        <span className="inline-flex items-center gap-1">
                          <FolderGit2 className="w-3 h-3 text-[var(--ink-muted)]" />
                          <span className="text-[var(--ink-body)] font-medium">{repoName}</span>
                        </span>
                        {run.branch_name && (
                          <>
                            <span className="text-[var(--line-control)]">·</span>
                            <span className="inline-flex items-center gap-1 font-mono text-[10.5px]">
                              <GitBranch className="w-3 h-3 text-[var(--ink-muted)]" />
                              <span className="max-w-[160px] truncate">{run.branch_name}</span>
                            </span>
                          </>
                        )}
                        <span className="text-[var(--line-control)]">·</span>
                      </>
                    )}
                    <span className="font-mono text-[10.5px] text-[var(--ink-muted)]">
                      {run.runner.toUpperCase()} / {run.actual_model || run.model || '默认'}
                    </span>
                    {!hasAnyOpenablePath && (
                      <span className="text-[10.5px] text-[var(--ink-muted)]">· 目录已清理</span>
                    )}
                  </div>

                  {run.error_message && (
                    <div className="text-[11px] text-[var(--danger)] bg-[var(--danger-soft)] border border-[var(--danger-border)] rounded-md px-3 py-1.5 line-clamp-2">
                      {run.error_message}
                    </div>
                  )}

                  {/* Quick actions */}
                  <div className="flex items-center justify-between gap-2 flex-wrap pt-2.5 border-t border-[var(--line-subtle)]">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={() => onSelectRun(run, 'stream')}
                        className="btn-primary px-2.5 py-1 text-[11px]"
                      >
                        <ArrowUpRight className="w-3 h-3" />
                        <span>定位查看</span>
                      </button>

                      {hasAnyOpenablePath && (
                        <>
                          {!isNonGit && (
                            <button
                              type="button"
                              onClick={() => onSelectRun(run, 'diff')}
                              className="btn-secondary px-2.5 py-1 text-[11px]"
                            >
                              <FileDiff className="w-3 h-3 text-[var(--ink-muted)]" />
                              <span>Diff</span>
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleOpenVscode(run)}
                            className="hidden md:inline-flex btn-secondary px-2.5 py-1 text-[11px]"
                            title={
                              isMultiWs
                                ? `在 VS Code 中以多根工作区打开全部 ${runWs.length} 个目录`
                                : run.workspace_mode === 'direct'
                                  ? '在 VS Code 中打开本地主目录'
                                  : '在 VS Code 中打开隔离 Worktree'
                            }
                          >
                            <Code2 className="w-3 h-3 text-[var(--ink-muted)]" />
                            <span>VS Code</span>
                          </button>
                        </>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      {run.status === 'running' || run.status === 'queued' ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleAbort(run)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] hover:brightness-95 text-[11px] font-medium text-[var(--danger)] cursor-pointer disabled:opacity-45 transition"
                        >
                          <Square className="w-2.5 h-2.5 fill-current" />
                          <span>中止</span>
                        </button>
                      ) : (
                        <>
                          {run.status !== 'completed' && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleMarkCompleted(run)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[var(--success-border)] bg-[var(--success-soft)] hover:brightness-95 text-[11px] font-medium text-[var(--success)] cursor-pointer disabled:opacity-45 transition"
                              title="若已在外部手动提交或无需再处理，直接标记为已完成"
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              <span>标记完成</span>
                            </button>
                          )}
                          {hasCleanableWorktree && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleCleanupOne(run)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-[var(--ink-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer disabled:opacity-45 transition"
                              title={
                                cleanableWorktrees.length > 1
                                  ? `清理此运行的全部 ${cleanableWorktrees.length} 个 Worktree 目录`
                                  : '清理此运行的 Worktree 目录'
                              }
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>
                                {cleanableWorktrees.length > 1
                                  ? `清理目录 (${cleanableWorktrees.length})`
                                  : '清理目录'}
                              </span>
                            </button>
                          )}
                        </>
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
