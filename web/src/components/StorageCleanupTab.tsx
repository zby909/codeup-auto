import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileImage,
  FolderGit2,
  HardDrive,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import { formatBytes } from '../utils/format';
import { confirmDialog } from './ConfirmDialogHost';
import type { StorageCleanupResult, StorageOverview, StorageWorktreeItem } from '../types';

function formatRunStatusLabel(status?: string): string {
  switch (status) {
    case 'completed':
      return '已完成';
    case 'failed':
      return '已失败';
    case 'aborted':
      return '已中止';
    case 'waiting_review':
      return '待验收';
    case 'running':
      return '运行中';
    default:
      return status || '';
  }
}

interface StorageCleanupTabProps {
  onCleaned?: () => Promise<void>;
}

export function StorageCleanupTab({ onCleaned }: StorageCleanupTabProps) {
  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [cleaning, setCleaning] = useState(false);
  const [cleaningMergeOrphans, setCleaningMergeOrphans] = useState(false);
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [lastResult, setLastResult] = useState<StorageCleanupResult | null>(null);
  const [manualResult, setManualResult] = useState<{
    name: string;
    freedBytes: number;
    metadataOnly?: boolean;
  } | null>(null);
  const [mergeSweepMsg, setMergeSweepMsg] = useState('');

  const [optWorktrees, setOptWorktrees] = useState(true);
  const [optPiSessions, setOptPiSessions] = useState(true);
  const [optRunAssets, setOptRunAssets] = useState(true);
  const [optUploads, setOptUploads] = useState(true);
  const [optVacuumDb, setOptVacuumDb] = useState(true);

  const fetchOverview = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.getStorageOverview();
      setOverview(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchOverview();
  }, [fetchOverview]);

  const selectedBytes = overview
    ? (optWorktrees ? overview.worktrees.cleanableBytes : 0) +
      (optPiSessions ? overview.piSessions.cleanableBytes : 0) +
      (optRunAssets ? overview.runAssets.cleanableBytes : 0) +
      (optUploads ? overview.uploads.cleanableBytes : 0)
    : 0;

  const canVacuumDb = optVacuumDb && (overview?.activeRunCount ?? 0) === 0;

  const hasSelectedAction =
    Boolean(overview) &&
    ((optWorktrees && (overview?.worktrees.cleanableCount ?? 0) > 0) ||
      (optPiSessions && (overview?.piSessions.cleanableCount ?? 0) > 0) ||
      (optRunAssets && (overview?.runAssets.cleanableCount ?? 0) > 0) ||
      (optUploads && (overview?.uploads.cleanableCount ?? 0) > 0) ||
      canVacuumDb);

  const handleCleanup = async () => {
    if (!overview || cleaning || cleaningMergeOrphans || deletingName !== null || !hasSelectedAction) {
      return;
    }
    const summaryParts: string[] = [];
    if (optWorktrees && overview.worktrees.cleanableCount > 0) {
      summaryParts.push(
        `Worktree 目录 ${overview.worktrees.cleanableCount} 项（${formatBytes(overview.worktrees.cleanableBytes)}）`
      );
    }
    if (optPiSessions && overview.piSessions.cleanableCount > 0) {
      summaryParts.push(
        `Pi 遗留会话 ${overview.piSessions.cleanableCount} 项（${formatBytes(overview.piSessions.cleanableBytes)}）`
      );
    }
    if (optRunAssets && overview.runAssets.cleanableCount > 0) {
      summaryParts.push(
        `临时素材 ${overview.runAssets.cleanableCount} 项（${formatBytes(overview.runAssets.cleanableBytes)}）`
      );
    }
    if (optUploads && overview.uploads.cleanableCount > 0) {
      summaryParts.push(
        `孤立上传文件 ${overview.uploads.cleanableCount} 项（${formatBytes(overview.uploads.cleanableBytes)}）`
      );
    }
    if (canVacuumDb) {
      summaryParts.push('SQLite 数据库压缩 (VACUUM)');
    }
    const confirmText = `确认清理以下本地缓存数据吗？\n\n- ${summaryParts.join('\n- ')}\n\n预计释放：${formatBytes(selectedBytes)}\n运行中与待验收任务对应的数据会自动保留，且绝不会影响你的主代码仓库。`;
    const ok = await confirmDialog({
      title: '确认一键安全瘦身',
      message: confirmText,
      confirmLabel: '开始清理',
      tone: 'default',
    });
    if (!ok) return;

    setCleaning(true);
    setError('');
    setLastResult(null);
    setManualResult(null);
    try {
      const res = await api.cleanupStorage({
        worktrees: optWorktrees,
        piSessions: optPiSessions,
        runAssets: optRunAssets,
        uploads: optUploads,
        vacuumDb: canVacuumDb,
      });
      setOverview(res.overview);
      setLastResult(res);
      if (onCleaned) {
        await onCleaned();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCleaning(false);
    }
  };

  const handleRemoveWorktree = async (item: StorageWorktreeItem) => {
    if (!item.canManualForceDelete || cleaning || cleaningMergeOrphans || deletingName !== null) return;
    const hasUncommittedWarning =
      item.protectionCode === 'dirty' ||
      item.protectionCode === 'waiting_review' ||
      item.protectionReason.includes('未提交改动');

    const lines = item.metadataOnly
      ? [
          `确认重试清理残留的 Git Worktree 元数据「${item.name}」吗？`,
          '',
          `状态说明：${item.protectionReason}`,
          ...(item.workitemSerial
            ? [
                `关联任务：${item.workitemSerial}${item.branchName ? ` · 分支 ${item.branchName}` : ''}`,
              ]
            : []),
          '',
          '安全保证：',
          '• 仅清理主仓库 .git/worktrees/ 中与该路径绑定的残留元数据，不会删除本地目录或任何 Git 分支',
          '• 若原路径下已出现新建目录，服务端会自动拦截（409）以防误删',
        ]
      : [
          `确认手动清理 Worktree 隔离目录「${item.name}」（占用 ${formatBytes(item.bytes)}）吗？`,
          '',
          `状态说明：${item.protectionReason}`,
          ...(item.workitemSerial
            ? [
                `关联任务：${item.workitemSerial}${item.branchName ? ` · 分支 ${item.branchName}` : ''}`,
              ]
            : []),
          '',
          '安全保证：',
          '• 仅删除 .data/worktrees/ 下的该隔离目录，绝不会触碰主代码仓库及主仓库 node_modules',
          '• 不会删除任何 Git 分支（已提交的代码仍保留在本地/远程分支中）',
          ...(hasUncommittedWarning
            ? ['• 注意：该目录内尚未提交的本地修改将被永久删除']
            : []),
        ];
    const ok = await confirmDialog({
      title: item.metadataOnly ? '重试清理 Git 元数据' : '手动清理 Worktree 目录',
      message: lines.join('\n'),
      confirmLabel: item.metadataOnly ? '重试清理' : '确认清理',
      tone: 'danger',
    });
    if (!ok) return;

    setDeletingName(item.name);
    setError('');
    setLastResult(null);
    setManualResult(null);
    try {
      const res = await api.removeStorageWorktree(item.name, {
        metadataOnly: Boolean(item.metadataOnly),
      });
      setOverview(res.overview);
      setManualResult({
        name: res.name,
        freedBytes: res.freedBytes,
        metadataOnly: Boolean(item.metadataOnly),
      });
      if (onCleaned) {
        await onCleaned();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      const status = (e as { status?: number })?.status;
      if (status === 404 || status === 409) {
        void api
          .getStorageOverview()
          .then((fresh) => setOverview(fresh))
          .catch(() => {});
      }
    } finally {
      setDeletingName(null);
    }
  };

  const handleSweepOrphanMergeWorktrees = async () => {
    if (cleaning || cleaningMergeOrphans || deletingName !== null) return;
    setCleaningMergeOrphans(true);
    setError('');
    setMergeSweepMsg('');
    try {
      const res = await api.cleanupMergeWorktrees();
      setOverview(res.overview);
      setMergeSweepMsg(
        `已完成安全巡检：清理 ${res.removed} 个孤儿临时合并目录，保留 ${res.remaining} 个（待人工核对与隔离记录均不会被删除）。`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCleaningMergeOrphans(false);
    }
  };

  if (loading && !overview) {
    return (
      <div className="py-16 flex flex-col items-center justify-center gap-2 text-xs text-[#71717A]">
        <Loader2 className="w-5 h-5 animate-spin text-[#0757F3]" />
        <span>正在扫描工作台 .data/ 空间占用（安全跳过 node_modules 符号链接）...</span>
      </div>
    );
  }

  const totalBytes = overview?.totalBytes || 0;
  const segments = overview
    ? [
        { label: 'Worktree 隔离目录', bytes: overview.worktrees.bytes, color: 'bg-[#0757F3]' },
        { label: 'Pi 历史会话（遗留）', bytes: overview.piSessions.bytes, color: 'bg-violet-500' },
        { label: '上传截图与附件', bytes: overview.uploads.bytes, color: 'bg-amber-500' },
        { label: '任务临时素材', bytes: overview.runAssets.bytes, color: 'bg-teal-500' },
        { label: 'SQLite 数据库', bytes: overview.database.bytes, color: 'bg-slate-500' },
      ]
    : [];

  return (
    <div className="space-y-4">
      {/* Summary Header Card */}
      <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-4 space-y-3">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-[#52525B] shrink-0" />
              <span className="text-sm font-semibold text-[#111113]">
                工作台本地存储空间（.data/）
              </span>
              {overview && overview.activeRunCount > 0 && (
                <span className="px-2 py-0.5 rounded bg-white border border-[#E4E4E7] text-[10.5px] font-medium text-[#2563EB]">
                  {overview.activeRunCount} 个任务运行中（受保护）
                </span>
              )}
            </div>
            <p className="text-[11px] text-[#71717A] font-mono truncate">
              {overview?.dataDir || '.data'}
            </p>
          </div>
          <button
            type="button"
            disabled={loading || cleaning || cleaningMergeOrphans || deletingName !== null}
            onClick={() => void fetchOverview()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] text-[11px] font-medium text-[#111113] cursor-pointer transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            <span>重新扫描</span>
          </button>
        </div>

        {/* Big Numbers */}
        {overview && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="rounded-lg bg-white border border-[#E5E7EB] px-3 py-2.5">
              <div className="text-[11px] text-[#71717A]">当前总占用</div>
              <div className="text-lg font-semibold font-mono tabular-nums text-[#171717] mt-0.5">
                {formatBytes(overview.totalBytes)}
              </div>
            </div>
            <div className="rounded-lg bg-white border border-[#E5E7EB] px-3 py-2.5">
              <div className="text-[11px] text-[#71717A]">可安全释放</div>
              <div className="text-lg font-semibold font-mono tabular-nums text-emerald-700 mt-0.5">
                {formatBytes(overview.cleanableBytes)}
              </div>
            </div>
            <div className="rounded-lg bg-white border border-[#E5E7EB] px-3 py-2.5">
              <div className="text-[11px] text-[#71717A]">数据库记录</div>
              <div className="text-xs font-mono tabular-nums text-[#171717] mt-1.5">
                {overview.database.runCount} 次任务 · {overview.database.eventCount.toLocaleString()} 条事件
                {overview.database.queueCount > 0 && ` · ${overview.database.queueCount} 条排队`}
              </div>
            </div>
          </div>
        )}

        {/* Proportional Bar */}
        {overview && totalBytes > 0 && (
          <div className="space-y-1.5">
            <div className="h-2.5 w-full rounded-full bg-white border border-[#E5E7EB] overflow-hidden flex">
              {segments.map((seg) => {
                const pct = (seg.bytes / totalBytes) * 100;
                if (pct < 0.3) return null;
                return (
                  <div
                    key={seg.label}
                    className={`${seg.color} h-full transition-all duration-300`}
                    style={{ width: `${Math.max(1.5, pct)}%` }}
                    title={`${seg.label}: ${formatBytes(seg.bytes)} (${pct.toFixed(1)}%)`}
                  />
                );
              })}
            </div>
            <div className="flex items-center gap-3 flex-wrap text-[11px] text-[#52525B]">
              {segments.map((seg) => (
                <span key={seg.label} className="inline-flex items-center gap-1.5">
                  <span className={`w-2 h-2 rounded-full ${seg.color}`} />
                  <span>{seg.label}</span>
                  <span className="font-mono tabular-nums text-[#171717]">
                    {formatBytes(seg.bytes)}
                  </span>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Feedback banners */}
      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {manualResult && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-900 flex items-center gap-2 font-medium">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>
            {manualResult.metadataOnly ? (
              <>
                已清理残留 Git 元数据{' '}
                <code className="font-mono text-[11.5px]">{manualResult.name}</code>
              </>
            ) : (
              <>
                已手动清理目录{' '}
                <code className="font-mono text-[11.5px]">{manualResult.name}</code>，释放{' '}
                <strong className="font-mono tabular-nums">
                  {formatBytes(manualResult.freedBytes)}
                </strong>
              </>
            )}
          </span>
        </div>
      )}

      {lastResult && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-900 space-y-1">
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              瘦身完成！共释放{' '}
              <strong className="font-mono tabular-nums">{formatBytes(lastResult.freedBytes)}</strong>
              （Worktree {lastResult.removedWorktrees} 个 · Pi 遗留会话 {lastResult.removedPiSessions} 个 ·
              临时素材 {lastResult.removedRunAssets} 个 · 孤儿上传 {lastResult.removedUploads} 个
              {lastResult.vacuumed ? ' · 已完成 SQLite VACUUM' : ''}）
            </span>
          </div>
          {lastResult.warnings.length > 0 && (
            <ul className="pl-6 list-disc text-[11px] text-amber-800 space-y-0.5">
              {lastResult.warnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Safety Notice */}
      <div className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] px-3.5 py-2.5 text-[11.5px] text-[#52525B] flex items-start gap-2">
        <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
        <span>
          <strong className="text-[#171717]">多重安全护栏：</strong>
          自动跳过所有「运行中」和「待验收」任务的 Worktree / 会话 / 素材，永不触碰主代码仓库与
          `node_modules` 符号链接，也保留所有需求已引用及 30 分钟内新上传的草稿图片与文档。
        </span>
      </div>

      {/* Category Selection Cards */}
      {overview && (
        <div className="space-y-2">
          <div className="rounded-xl border border-[#E5E7EB] bg-white overflow-hidden transition hover:border-[#DCE8FF]">
            <label className="flex items-start justify-between gap-3 px-3.5 py-3 cursor-pointer">
              <div className="flex items-start gap-2.5 min-w-0">
                <input
                  type="checkbox"
                  checked={optWorktrees}
                  onChange={(e) => setOptWorktrees(e.target.checked)}
                  className="mt-0.5 accent-[#0757F3]"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#171717]">
                    <FolderGit2 className="w-3.5 h-3.5 text-[#0757F3]" />
                    <span>清理已结束 / 孤儿 Worktree 隔离目录</span>
                  </div>
                  <p className="text-[11px] text-[#71717A] mt-0.5">
                    共 {overview.worktrees.count} 个目录（总计 {formatBytes(overview.worktrees.bytes)}），
                    受保护 {overview.worktrees.protectedCount} 个，可自动清理 {overview.worktrees.cleanableCount} 个
                  </p>
                </div>
              </div>
              <span className="text-xs font-mono tabular-nums font-semibold text-emerald-700 shrink-0">
                {formatBytes(overview.worktrees.cleanableBytes)}
              </span>
            </label>

            {overview.worktreeItems && overview.worktreeItems.length > 0 && (
              <div className="border-t border-[#E5E7EB] bg-[#FAFAFA] px-3.5 py-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2 text-[11px] text-[#71717A]">
                  <span>目录明细（按占用降序，自动瘦身跳过的旧版/残留目录可在此确认后手动清理）</span>
                  <span className="font-mono tabular-nums shrink-0">
                    {overview.worktreeItems.length} 项
                  </span>
                </div>
                <div className="space-y-1.5">
                  {overview.worktreeItems.map((item) => {
                    const isDeletingThis = deletingName === item.name;
                    const statusLabel = formatRunStatusLabel(item.runStatus);
                    const badgeClass = item.metadataOnly
                      ? 'bg-amber-50 border-amber-200 text-amber-800'
                      : item.protectionCode === 'cleanable'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                        : !item.canManualForceDelete
                          ? 'bg-[#F4F4F5] border-[#E4E4E7] text-[#52525B]'
                          : 'bg-amber-50 border-amber-200 text-amber-800';
                    const badgeText = item.metadataOnly
                      ? '元数据残留'
                      : item.protectionCode === 'cleanable'
                        ? '可自动清理'
                        : !item.canManualForceDelete
                          ? '安全保护'
                          : '需手动确认';

                    return (
                      <div
                        key={item.name}
                        className="rounded-lg border border-[#E5E7EB] bg-white px-3 py-2 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span
                              className="font-mono text-xs font-medium text-[#171717] truncate max-w-[240px]"
                              title={item.fullPath}
                            >
                              {item.name}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded border text-[10px] font-medium leading-none ${badgeClass}`}
                            >
                              {badgeText}
                            </span>
                            {item.repoName && (
                              <span className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-[10px] font-medium text-sky-700 leading-none">
                                {item.repoName}
                              </span>
                            )}
                            {item.workitemSerial && (
                              <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[10px] font-mono text-[#52525B] leading-none">
                                {item.workitemSerial}
                                {statusLabel ? ` · ${statusLabel}` : ''}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-[#71717A] truncate" title={item.protectionReason}>
                            {item.protectionReason}
                            {item.branchName ? ` · 分支 ${item.branchName}` : ''}
                          </p>
                        </div>

                        <div className="flex items-center gap-2.5 shrink-0">
                          <span className="text-xs font-mono tabular-nums font-medium text-[#171717]">
                            {item.metadataOnly ? '元数据' : formatBytes(item.bytes)}
                          </span>
                          {item.canManualForceDelete ? (
                            <button
                              type="button"
                              disabled={cleaning || cleaningMergeOrphans || deletingName !== null}
                              onClick={() => void handleRemoveWorktree(item)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-rose-50 hover:border-rose-200 hover:text-rose-700 text-[11px] font-medium text-[#52525B] cursor-pointer transition disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                            >
                              {isDeletingThis ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Trash2 className="w-3 h-3" />
                              )}
                              <span>
                                {isDeletingThis
                                  ? '清理中...'
                                  : item.metadataOnly
                                    ? '重试清理元数据'
                                    : '手动清理'}
                              </span>
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#F4F4F5] text-[10.5px] text-[#71717A] whitespace-nowrap">
                              <Lock className="w-3 h-3" />
                              <span>禁止删除</span>
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <label className="flex items-start justify-between gap-3 rounded-xl border border-[#E5E7EB] bg-white hover:border-[#DCE8FF] px-3.5 py-3 cursor-pointer transition">
            <div className="flex items-start gap-2.5 min-w-0">
              <input
                type="checkbox"
                checked={optPiSessions}
                onChange={(e) => setOptPiSessions(e.target.checked)}
                className="mt-0.5 accent-[#0757F3]"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#171717]">
                  <Terminal className="w-3.5 h-3.5 text-violet-600" />
                  <span>清理历史遗留的 Pi CLI 本地会话（.data/pi-sessions）</span>
                </div>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  新会话默认写入 Pi 全局目录（~/.pi/agent/sessions，供 CC-Switch 等工具识别）；此处仅清理旧版遗留文件。
                  共 {overview.piSessions.count} 项（总计 {formatBytes(overview.piSessions.bytes)}），
                  受保护 {overview.piSessions.protectedCount} 项，可清理 {overview.piSessions.cleanableCount} 项
                </p>
              </div>
            </div>
            <span className="text-xs font-mono tabular-nums font-semibold text-emerald-700 shrink-0">
              {formatBytes(overview.piSessions.cleanableBytes)}
            </span>
          </label>

          <label className="flex items-start justify-between gap-3 rounded-xl border border-[#E5E7EB] bg-white hover:border-[#DCE8FF] px-3.5 py-3 cursor-pointer transition">
            <div className="flex items-start gap-2.5 min-w-0">
              <input
                type="checkbox"
                checked={optRunAssets}
                onChange={(e) => setOptRunAssets(e.target.checked)}
                className="mt-0.5 accent-[#0757F3]"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#171717]">
                  <Sparkles className="w-3.5 h-3.5 text-teal-600" />
                  <span>清理已结束任务的临时运行副本（run-assets）</span>
                </div>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  共 {overview.runAssets.count} 个任务目录（总计 {formatBytes(overview.runAssets.bytes)}），
                  受保护 {overview.runAssets.protectedCount} 个，可清理 {overview.runAssets.cleanableCount} 个
                </p>
              </div>
            </div>
            <span className="text-xs font-mono tabular-nums font-semibold text-emerald-700 shrink-0">
              {formatBytes(overview.runAssets.cleanableBytes)}
            </span>
          </label>

          <label className="flex items-start justify-between gap-3 rounded-xl border border-[#E5E7EB] bg-white hover:border-[#DCE8FF] px-3.5 py-3 cursor-pointer transition">
            <div className="flex items-start gap-2.5 min-w-0">
              <input
                type="checkbox"
                checked={optUploads}
                onChange={(e) => setOptUploads(e.target.checked)}
                className="mt-0.5 accent-[#0757F3]"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#171717]">
                  <FileImage className="w-3.5 h-3.5 text-amber-600" />
                  <span>清理未被引用的孤儿上传截图与文档（uploads）</span>
                </div>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  共 {overview.uploads.count} 个文件（总计 {formatBytes(overview.uploads.bytes)}），
                  需求引用/草稿受保护 {overview.uploads.protectedCount} 个，可清理 {overview.uploads.cleanableCount} 个
                </p>
              </div>
            </div>
            <span className="text-xs font-mono tabular-nums font-semibold text-emerald-700 shrink-0">
              {formatBytes(overview.uploads.cleanableBytes)}
            </span>
          </label>

          <label className="flex items-start justify-between gap-3 rounded-xl border border-[#E5E7EB] bg-white hover:border-[#DCE8FF] px-3.5 py-3 cursor-pointer transition">
            <div className="flex items-start gap-2.5 min-w-0">
              <input
                type="checkbox"
                checked={optVacuumDb}
                onChange={(e) => setOptVacuumDb(e.target.checked)}
                className="mt-0.5 accent-[#0757F3]"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#171717]">
                  <Database className="w-3.5 h-3.5 text-slate-600" />
                  <span>执行 SQLite 日志归档与压缩整理（WAL Checkpoint + VACUUM）</span>
                </div>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  主库 {formatBytes(overview.database.dbBytes)} + WAL 日志{' '}
                  {formatBytes(overview.database.walBytes)}（空闲时执行，自动回收删除记录后的碎片空间）
                </p>
              </div>
            </div>
            <span className="text-[11px] font-mono text-[#71717A] shrink-0">
              {overview.activeRunCount > 0 ? '运行中跳过' : '安全可执行'}
            </span>
          </label>
        </div>
      )}

      {overview?.mergeArtifacts &&
        (overview.mergeArtifacts.mergeWorktreesCount > 0 ||
          overview.mergeArtifacts.manualReviewItems.length > 0 ||
          overview.mergeArtifacts.quarantineItems.length > 0 ||
          overview.mergeArtifacts.receiptCount > 0 ||
          overview.mergeArtifacts.warnings.length > 0) && (() => {
          const ma = overview.mergeArtifacts;
          return (
          <div className="rounded-xl border border-[#E5E7EB] bg-[#FAFAFA] px-3.5 py-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[#171717]">
                <FolderGit2 className="w-3.5 h-3.5 text-[#52525B]" />
                <span>合并临时工作区与保护记录诊断（只读安全视图）</span>
              </div>
              <button
                type="button"
                disabled={cleaning || cleaningMergeOrphans || deletingName !== null}
                onClick={() => void handleSweepOrphanMergeWorktrees()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#171717] cursor-pointer transition disabled:opacity-45"
                title="仅安全清理已无活动合并任务的孤儿临时目录；自动跳过所有待人工核对（manual-review）与隔离记录"
              >
                {cleaningMergeOrphans ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <RefreshCw className="w-3 h-3" />
                )}
                <span>清理孤儿合并目录</span>
              </button>
            </div>
            <div className="text-[11px] text-[#52525B] flex items-center gap-3 flex-wrap">
              <span>
                临时合并目录：
                <strong className="font-mono text-[#171717]">
                  {ma.mergeWorktreesCount}
                </strong>{' '}
                个（{formatBytes(ma.mergeWorktreesBytes)}）
              </span>
              <span>
                合并凭据：
                <strong className="font-mono text-[#171717]">
                  {ma.receiptCount}
                </strong>{' '}
                条
              </span>
              <span>
                待人工核对：
                <strong className="font-mono text-[#171717]">
                  {ma.manualReviewItems.length}
                </strong>{' '}
                项
              </span>
              <span>
                Rebase 隔离记录：
                <strong className="font-mono text-[#171717]">
                  {ma.quarantineItems.length}
                </strong>{' '}
                项
              </span>
            </div>
            {mergeSweepMsg && (
              <div className="text-[11px] text-emerald-700 font-medium">{mergeSweepMsg}</div>
            )}
            {ma.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800 space-y-0.5">
                {ma.warnings.map((w, idx) => (
                  <div key={idx}>• {w}</div>
                ))}
              </div>
            )}
            {ma.manualReviewItems.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-amber-800">
                  待人工核对的临时合并工作区（自动清理已保护保留）：
                </div>
                {ma.manualReviewItems.map((item) => (
                  <div
                    key={item.worktreePath}
                    className="rounded-lg border border-amber-200 bg-white px-2.5 py-1.5 text-[11px] space-y-0.5"
                  >
                    <div className="font-mono text-[#171717] break-all">
                      {item.worktreePath} ({item.targetBranch})
                    </div>
                    <div className="text-[#52525B]">{item.reason}</div>
                  </div>
                ))}
              </div>
            )}
            {ma.quarantineItems.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-rose-700">
                  已隔离的异常 Rebase 提交（重试合并会自动拦截，核对/回滚源分支后自动解除）：
                </div>
                {ma.quarantineItems.map((q) => (
                  <div
                    key={`${q.sourceBranch}-${q.taintedSha}`}
                    className="rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-[11px] space-y-0.5"
                  >
                    <div className="font-mono text-[#171717]">
                      {q.sourceBranch} · {q.taintedSha.slice(0, 7)}（原提交 {q.origSha.slice(0, 7)}）
                    </div>
                    <div className="text-[#52525B]">{q.reason}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
          );
        })()}

      {/* Action Footer */}
      <div className="flex items-center justify-between gap-3 pt-1">
        <div className="text-xs text-[#52525B]">
          本次预计释放约{' '}
          <strong className="font-mono tabular-nums text-[#052563]">
            {formatBytes(selectedBytes)}
          </strong>
          {optVacuumDb ? '（另含数据库碎片整理）' : ''}
        </div>
        <button
          type="button"
          disabled={cleaning || cleaningMergeOrphans || deletingName !== null || !hasSelectedAction}
          onClick={() => void handleCleanup()}
          className="btn-jdix-primary px-4 py-2 text-xs disabled:opacity-45"
        >
          {cleaning ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Trash2 className="w-3.5 h-3.5" />
          )}
          <span>{cleaning ? '正在安全清理...' : '一键安全瘦身'}</span>
        </button>
      </div>
    </div>
  );
}
