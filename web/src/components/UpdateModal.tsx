import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Loader2,
  Package,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { UpdateCheckResult, UpdateJobState, UpdatePhase } from '../types';

interface UpdateModalProps {
  open: boolean;
  updateInfo: UpdateCheckResult | null;
  updateJob: UpdateJobState | null;
  activeRunCount: number;
  onCheckUpdates: (
    force: boolean
  ) => Promise<{ update: UpdateCheckResult; job: UpdateJobState; committed: boolean } | null>;
  onUpdateJobState: (job: UpdateJobState) => void;
  onClose: () => void;
}

const BUSY_PHASES: UpdatePhase[] = [
  'checking',
  'downloading',
  'applying',
  'installing',
  'building',
  'restarting',
];

const STEPS: Array<{ id: UpdatePhase; label: string }> = [
  { id: 'downloading', label: '拉取代码' },
  { id: 'applying', label: '同步文件' },
  { id: 'installing', label: '检查依赖' },
  { id: 'building', label: '重新构建' },
  { id: 'restarting', label: '平滑重启' },
];

function formatShortDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}`;
}

export function UpdateModal({
  open,
  updateInfo,
  updateJob,
  activeRunCount,
  onCheckUpdates,
  onUpdateJobState,
  onClose,
}: UpdateModalProps) {
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectTimedOut, setReconnectTimedOut] = useState(false);
  const [localError, setLocalError] = useState('');
  const logEndRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  const checkOpIdRef = useRef(0);
  openRef.current = open;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      checkOpIdRef.current += 1;
    };
  }, []);

  const isBusy =
    !reconnectTimedOut &&
    (starting || Boolean(updateJob && BUSY_PHASES.includes(updateJob.phase)) || reconnecting);
  const awaitingManualRestart = Boolean(
    updateJob?.phase === 'completed' && updateJob?.needsManualRestart
  );

  // Escape to close when not mid-update
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!isBusy) onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, isBusy, onClose]);

  // Refresh check when opened if not busy (sequenced via shared coordinator in App)
  useEffect(() => {
    if (!open) {
      checkOpIdRef.current += 1;
      setChecking(false);
      return;
    }
    setLocalError('');
    if (isBusy || updateJobRef.current?.phase === 'completed') return;
    let cancelled = false;
    const opId = ++checkOpIdRef.current;
    setChecking(true);
    void onCheckUpdates(false)
      .catch((e) => {
        if (!cancelled && mountedRef.current && openRef.current && checkOpIdRef.current === opId) {
          setLocalError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && checkOpIdRef.current === opId) setChecking(false);
      });
    return () => {
      cancelled = true;
      checkOpIdRef.current += 1;
    };
  }, [open, onCheckUpdates]);

  const sawServerDownRef = useRef(false);
  const initialServerPidRef = useRef<number | null>(null);
  const pollInFlightRef = useRef(false);
  const updateInfoRef = useRef(updateInfo);
  updateInfoRef.current = updateInfo;
  const updateJobRef = useRef(updateJob);
  updateJobRef.current = updateJob;

  // Capture initial backend PID when modal opens so fast restarts (between 1s poll ticks)
  // are still detected reliably via PID change on `/api/health`.
  useEffect(() => {
    if (!open) {
      sawServerDownRef.current = false;
      initialServerPidRef.current = null;
      pollInFlightRef.current = false;
      setReconnecting(false);
      setReconnectTimedOut(false);
      return;
    }
    let cancelled = false;
    void api
      .healthCheck()
      .then((h) => {
        if (!cancelled && typeof h.pid === 'number') {
          initialServerPidRef.current = h.pid;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Refresh version metadata once manual-restart update transitions to completed (unified with checking/checkOpIdRef)
  useEffect(() => {
    if (!open || updateJob?.phase !== 'completed') return;
    let cancelled = false;
    const opId = ++checkOpIdRef.current;
    setChecking(true);
    void onCheckUpdates(true)
      .catch(() => {
        // Keep completed banner intact if post-build metadata refresh fails transiently
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && checkOpIdRef.current === opId) {
          setChecking(false);
        }
      });
    return () => {
      cancelled = true;
      checkOpIdRef.current += 1;
    };
  }, [open, updateJob?.phase, onCheckUpdates]);

  // Poll update status while job is running; once restarting or server drops, wait for real server restart & reload
  const isPollingPhase =
    Boolean(updateJob && BUSY_PHASES.includes(updateJob.phase)) && !reconnectTimedOut && !starting;
  useEffect(() => {
    if (!open || !isPollingPhase) return;

    let cancelled = false;
    let restartAttempts = 0;
    let statusFailCount = 0;

    const timer = setInterval(() => {
      if (cancelled || pollInFlightRef.current) return;
      const curPhase = updateJobRef.current?.phase;
      if (curPhase === 'restarting' || sawServerDownRef.current) {
        setReconnecting(true);
        restartAttempts += 1;
        if (restartAttempts > 60) {
          clearInterval(timer);
          sawServerDownRef.current = false;
          setReconnecting(false);
          setReconnectTimedOut(true);
          setLocalError('等待服务重启超时（已超过 60 秒）。请检查工作台后端窗口是否仍在运行，或手动刷新页面重试。');
          return;
        }
        pollInFlightRef.current = true;
        void api
          .healthCheck()
          .then((h) => {
            if (cancelled) return;
            const pidChanged =
              initialServerPidRef.current !== null &&
              typeof h.pid === 'number' &&
              h.pid !== initialServerPidRef.current;
            // When initial PID is known, require a REAL PID change (prevent transient network blips from
            // prematurely reloading the same un-restarted backend); fall back only if PID wasn't captured.
            const confirmedRestart =
              initialServerPidRef.current !== null
                ? pidChanged
                : sawServerDownRef.current || restartAttempts >= 5;
            if (confirmedRestart) {
              clearInterval(timer);
              sawServerDownRef.current = false;
              setReconnecting(false);
              window.location.reload();
            } else if (curPhase !== 'restarting' && sawServerDownRef.current) {
              // Backend answered with the SAME PID after a transient poll error -> recover back to status polling
              sawServerDownRef.current = false;
              statusFailCount = 0;
              setReconnecting(false);
            }
          })
          .catch(() => {
            sawServerDownRef.current = true;
          })
          .finally(() => {
            pollInFlightRef.current = false;
          });
        return;
      }

      pollInFlightRef.current = true;
      void api
        .getUpdateStatus()
        .then(async (res) => {
          if (cancelled) return;
          statusFailCount = 0;
          if (sawServerDownRef.current) {
            const h = await api.healthCheck().catch(() => null);
            if (cancelled) return;
            const pidChanged =
              initialServerPidRef.current !== null &&
              typeof h?.pid === 'number' &&
              h.pid !== initialServerPidRef.current;
            if (pidChanged || initialServerPidRef.current === null) {
              clearInterval(timer);
              sawServerDownRef.current = false;
              setReconnecting(false);
              window.location.reload();
              return;
            }
          }
          // If a busy update phase suddenly jumped to `idle`, the backend may have completed a fast
          // restart between poll ticks (new process starts with `phase: 'idle'`). Verify via PID!
          if (res.job.phase === 'idle' && curPhase && BUSY_PHASES.includes(curPhase)) {
            const h = await api.healthCheck().catch(() => null);
            if (cancelled) return;
            if (
              initialServerPidRef.current !== null &&
              typeof h?.pid === 'number' &&
              h.pid !== initialServerPidRef.current
            ) {
              clearInterval(timer);
              sawServerDownRef.current = false;
              setReconnecting(false);
              window.location.reload();
              return;
            }
          }
          onUpdateJobState(res.job);
          if (res.job.phase === 'completed' || res.job.phase === 'failed') {
            sawServerDownRef.current = false;
            setReconnecting(false);
          }
        })
        .catch(() => {
          statusFailCount += 1;
          // Require 3 consecutive poll failures before assuming server restart so a transient glitch never triggers premature reload
          if (statusFailCount >= 3) {
            sawServerDownRef.current = true;
            setReconnecting(true);
          }
        })
        .finally(() => {
          pollInFlightRef.current = false;
        });
    }, 1000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, isPollingPhase, onUpdateJobState]);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ block: 'nearest' });
  }, [updateJob?.logs?.length]);

  if (!open) return null;

  const handleForceCheck = async () => {
    if (checking || isBusy) return;
    const opId = ++checkOpIdRef.current;
    setChecking(true);
    setLocalError('');
    try {
      await onCheckUpdates(true);
    } catch (e) {
      if (mountedRef.current && openRef.current && checkOpIdRef.current === opId) {
        setLocalError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current && checkOpIdRef.current === opId) {
        setChecking(false);
      }
    }
  };

  const handleApply = async () => {
    if (checking || starting || isBusy || awaitingManualRestart || activeRunCount > 0) return;
    const wasTimedOut = reconnectTimedOut;
    setStarting(true);
    setLocalError('');
    sawServerDownRef.current = false;
    setReconnecting(false);
    setReconnectTimedOut(false);
    try {
      if (initialServerPidRef.current === null) {
        const h = await api.healthCheck().catch(() => null);
        if (typeof h?.pid === 'number') {
          initialServerPidRef.current = h.pid;
        }
      }
      const res = await api.applyUpdate();
      onUpdateJobState(res.job);
    } catch (e) {
      if (wasTimedOut && updateJobRef.current && BUSY_PHASES.includes(updateJobRef.current.phase)) {
        setReconnectTimedOut(true);
      }
      if (mountedRef.current) {
        setLocalError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) {
        setStarting(false);
      }
    }
  };

  const stepIndex = updateJob ? STEPS.findIndex((s) => s.id === updateJob.phase) : -1;

  return (
    <div
      data-codeup-overlay="true"
      className="fixed inset-0 z-50 bg-slate-950/30 backdrop-blur-[2px] flex items-center justify-center p-0 sm:p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="工作台版本与在线更新"
        className="w-full h-dvh sm:h-auto sm:max-w-2xl sm:max-h-[88dvh] rounded-none sm:rounded-xl border-0 sm:border border-[#E4E4E7] bg-white shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-4 sm:px-6 py-3.5 border-b border-[#E4E4E7] bg-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <h2 className="text-[15px] font-semibold tracking-[-0.015em] text-[#111113]">
              工作台版本与在线更新
            </h2>
            {updateInfo && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[10.5px] font-mono text-[#52525B]">
                {updateInfo.installMode === 'git' ? (
                  <>
                    <GitBranch className="w-3 h-3 text-[#71717A]" />
                    <span>Git 仓库</span>
                  </>
                ) : (
                  <>
                    <Package className="w-3 h-3 text-[#71717A]" />
                    <span>发布包</span>
                  </>
                )}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer disabled:opacity-40 transition"
            aria-label="关闭更新弹窗"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4 text-xs">
          {/* Version Summary Card */}
          <div className="rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-4 flex items-center justify-between gap-4 flex-wrap">
            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[#52525B]">当前版本：</span>
                <span className="font-mono font-semibold text-[#171717]">
                  {updateInfo?.currentVersion ? `v${updateInfo.currentVersion}` : '-'}
                </span>
                {updateInfo?.currentCommitShort && (
                  <span className="px-1.5 py-0.5 rounded-md bg-white border border-[#E5E7EB] font-mono text-[10.5px] text-[#52525B]">
                    {updateInfo.currentCommitShort}
                  </span>
                )}
                {updateInfo?.hasUpdate ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#EEF4FF] border border-[#DCE8FF] text-[#052563] text-[10.5px] font-semibold">
                    <Sparkles className="w-3 h-3 text-[#0757F3]" />
                    <span>
                      发现新版本 v{updateInfo.latestVersion}
                      {updateInfo.behindCount > 0 ? `（领先 ${updateInfo.behindCount} 个提交）` : ''}
                    </span>
                  </span>
                ) : updateInfo?.configured && !updateInfo.error && !checking ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10.5px] font-medium">
                    <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                    <span>已是最新版本</span>
                  </span>
                ) : null}
                {updateInfo?.prebuiltReady && (
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10.5px] font-medium"
                    title={`GitHub Actions 已产出预编译包（SHA-256: ${updateInfo.prebuiltSha256.slice(0, 12)}…），更新时免本机编译`}
                  >
                    <Package className="w-3 h-3 text-emerald-600" />
                    <span>
                      预编译秒更
                      {updateInfo.prebuiltSizeBytes > 0
                        ? ` (${(updateInfo.prebuiltSizeBytes / 1024).toFixed(0)} KB)`
                        : ''}
                    </span>
                  </span>
                )}
              </div>

              {updateInfo?.configured ? (
                <div className="flex items-center gap-2.5 flex-wrap text-[11px] text-[#71717A]">
                  <span>更新源：</span>
                  <a
                    href={updateInfo.repoUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-mono text-[#0757F3] hover:text-[#052563] hover:underline"
                  >
                    <span>
                      {updateInfo.githubRepo} ({updateInfo.branch})
                    </span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                  {updateInfo.releasesUrl && (
                    <a
                      href={updateInfo.releasesUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[#52525B] hover:text-[#0757F3] hover:underline"
                    >
                      <span>Releases 预编译包</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              ) : (
                <div className="text-[11px] text-amber-800">
                  当前尚未绑定 GitHub 更新仓库，发布到 GitHub 后即可一键检查并升级。
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={checking || isBusy}
              onClick={() => void handleForceCheck()}
              className="btn-jdix-secondary px-3 py-1.5 text-xs shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
              <span>{checking ? '检查中...' : '重新检查'}</span>
            </button>
          </div>

          {/* Errors */}
          {(localError || updateInfo?.error || (updateJob?.phase === 'failed' && updateJob.error)) && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-rose-700 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="min-w-0 break-words">
                {localError || (updateJob?.phase === 'failed' ? updateJob.error : '') || updateInfo?.error}
              </div>
            </div>
          )}

          {/* Active runs blocker */}
          {activeRunCount > 0 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50/90 px-3.5 py-2.5 text-amber-900 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>
                当前有 <strong>{activeRunCount}</strong> 个 AI 任务正在运行。为避免中断编码进度，请等待任务完成或先中止后再点击「立即更新」。
              </span>
            </div>
          )}

          {/* Update Progress Panel */}
          {updateJob && updateJob.phase !== 'idle' && (
            <div className="rounded-2xl border border-[#DCE8FF] bg-[#EEF4FF]/60 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 font-semibold text-[#052563]">
                  {isBusy ? (
                    <Loader2 className="w-4 h-4 animate-spin text-[#0757F3]" />
                  ) : updateJob.phase === 'completed' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-rose-600" />
                  )}
                  <span>{reconnecting ? '正在等待新版服务就绪并自动刷新页面...' : updateJob.message}</span>
                </div>
              </div>

              {/* Compact 5-step progress track */}
              <div className="flex items-center gap-1.5 flex-wrap">
                {STEPS.map((st, idx) => {
                  const done =
                    updateJob.phase === 'completed' ||
                    (stepIndex >= 0 && idx < stepIndex) ||
                    (updateJob.phase === 'restarting' && idx < STEPS.length - 1);
                  const current = updateJob.phase === st.id;
                  return (
                    <span
                      key={st.id}
                      className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[10.5px] font-medium ${
                        current
                          ? 'border-[#0757F3] bg-[#0757F3] text-white'
                          : done
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                            : 'border-[#E5E7EB] bg-white text-[#71717A]'
                      }`}
                    >
                      <span>{idx + 1}.</span>
                      <span>{st.label}</span>
                    </span>
                  );
                })}
              </div>

              {updateJob.logs.length > 0 && (
                <div className="rounded-lg border border-[#27272A] bg-[#141417] text-[#D4D4D8] p-3 font-mono text-[11px] leading-relaxed max-h-44 overflow-y-auto space-y-0.5">
                  {updateJob.logs.map((line, idx) => (
                    <div key={idx} className="break-all">
                      {line}
                    </div>
                  ))}
                  <div ref={logEndRef} />
                </div>
              )}
            </div>
          )}

          {/* Commit Changelog */}
          {updateInfo && updateInfo.commits.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-semibold text-[#171717]">
                更新内容（共 {updateInfo.commits.length} 条提交）
              </div>
              <div className="rounded-2xl border border-[#E5E7EB] divide-y divide-[#F1F5F9] bg-white max-h-56 overflow-y-auto">
                {updateInfo.commits.map((c) => (
                  <div
                    key={c.sha}
                    className="px-3.5 py-2.5 flex items-start justify-between gap-3 hover:bg-[#F8FAFC] transition"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-medium text-[#171717] break-words">
                        {c.message}
                      </div>
                      <div className="text-[10.5px] text-[#71717A] flex items-center gap-2">
                        {c.author && <span>{c.author}</span>}
                        {c.date && <span>{formatShortDate(c.date)}</span>}
                      </div>
                    </div>
                    <a
                      href={c.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#EEF4FF] hover:border-[#DCE8FF] font-mono text-[10.5px] text-[#052563] shrink-0 transition"
                    >
                      <span>{c.shortSha}</span>
                      <ExternalLink className="w-2.5 h-2.5" />
                    </a>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Data Safety Notice */}
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/75 px-3.5 py-2.5 text-[11px] text-emerald-800 flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            <span>
              <strong>安全原地升级：</strong>
              更新过程仅同步源码与构建产物，<strong>严格保留</strong>本机{' '}
              <code className="font-mono">.data/</code>（SQLite 数据库、上传截图、Worktree）与{' '}
              <code className="font-mono">.local/</code>（云效 Token）。
              {updateInfo?.canAutoRestart
                ? '更新完成后会在原桌面窗口自动平滑重启并刷新页面。'
                : '更新完成后请重启工作台服务使新版后端生效。'}
            </span>
          </div>
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-6 pt-3 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:py-3.5 border-t border-[#F1F5F9] bg-[#F8FAFC] flex items-center justify-between gap-3 flex-wrap shrink-0">
          <span className="text-[11px] text-[#71717A]">
            {updateInfo?.checkedAt
              ? `上次检查：${new Date(updateInfo.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
              : ''}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-[#52525B] hover:text-[#171717] hover:bg-[#EAECEF] cursor-pointer disabled:opacity-40 transition"
            >
              关闭
            </button>
            <button
              type="button"
              disabled={
                !updateInfo?.configured ||
                Boolean(updateInfo.error) ||
                Boolean(updateInfo.isDowngradeTarget) ||
                checking ||
                starting ||
                isBusy ||
                awaitingManualRestart ||
                activeRunCount > 0 ||
                !updateInfo.hasUpdate
              }
              onClick={() => void handleApply()}
              className="btn-jdix-primary px-4 py-1.5 text-xs"
            >
              {starting || isBusy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ArrowUpCircle className="w-3.5 h-3.5" />
              )}
              <span>
                {isBusy
                  ? '更新进行中...'
                  : awaitingManualRestart
                    ? '请先重启服务'
                    : updateInfo?.hasUpdate
                      ? '一键更新并重启'
                    : '已是最新版本'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
