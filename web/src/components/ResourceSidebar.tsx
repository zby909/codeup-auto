import { memo, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Loader2,
  Sparkles,
} from 'lucide-react';
import { SCRATCH_REPO_ID, type RunRecord } from '../types';
import {
  formatSilentBadgeShort,
  formatSilentDurationZh,
  RUN_STALL_WARN_MS,
  type StalledRunInfo,
} from '../utils/runStall';

interface ResourceSidebarProps {
  width: number;
  collapsed: boolean;
  mobileVisible?: boolean;
  isResizing: boolean;
  allRuns: RunRecord[];
  activeRunId: string | null;
  stalledByRunId?: Record<string, StalledRunInfo>;
  onStartResize: (e: React.MouseEvent) => void;
  onResetWidth: () => void;
  onSelectRun: (run: RunRecord, tab: 'stream' | 'diff') => void;
  onOpenRunsDrawer: () => void;
  children: ReactNode;
}

function getMiniRunLabel(run: RunRecord): string {
  const isTc = run.workitem_id.startsWith('tc:');
  if (run.status === 'running') {
    if (isTc) return run.mode === 'plan' ? '分析中' : '实测中';
    return run.mode === 'plan' ? '规划中' : '编码中';
  }
  if (run.status === 'queued') return '排队中';
  if (run.status === 'waiting_review') {
    if (isTc) return '报告待看';
    return run.mode === 'plan' ? '方案待确认' : '待验收';
  }
  return run.status;
}

export const ResourceSidebar = memo(function ResourceSidebar({
  width,
  collapsed,
  mobileVisible = true,
  isResizing,
  allRuns,
  activeRunId,
  stalledByRunId,
  onStartResize,
  onResetWidth,
  onSelectRun,
  onOpenRunsDrawer,
  children,
}: ResourceSidebarProps) {
  const [miniOpen, setMiniOpen] = useState(true);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 768px)').matches
      : true
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const liveRuns = useMemo(() => {
    const active = allRuns.filter(
      (r) => r.status === 'running' || r.status === 'queued' || r.status === 'waiting_review'
    );
    active.sort((a, b) => {
      const rank = (s: RunRecord['status']) => (s === 'running' ? 0 : s === 'queued' ? 1 : 2);
      const diff = rank(a.status) - rank(b.status);
      if (diff !== 0) return diff;
      return b.updated_at - a.updated_at;
    });
    return active;
  }, [allRuns]);

  const runningCount = useMemo(
    () => liveRuns.filter((r) => r.status === 'running' || r.status === 'queued').length,
    [liveRuns]
  );
  const reviewCount = useMemo(
    () => liveRuns.filter((r) => r.status === 'waiting_review').length,
    [liveRuns]
  );

  const visibleMiniRuns = liveRuns.slice(0, 3);

  const sidebarStyle: CSSProperties = {
    ['--sidebar-w' as string]: collapsed ? '0px' : `${width}px`,
    backgroundColor: 'var(--surface-nav)',
  };

  const isHiddenFromTree = isDesktop ? collapsed : !mobileVisible;

  return (
    <aside
      style={sidebarStyle}
      className={`relative shrink-0 h-full flex-col min-h-0 overflow-hidden w-full md:w-[var(--sidebar-w)] ${
        collapsed ? 'md:border-r-0 md:pointer-events-none' : 'md:border-r md:border-[var(--line)]'
      } ${mobileVisible ? 'flex' : 'hidden md:flex'}`}
      aria-hidden={isHiddenFromTree}
      inert={isHiddenFromTree}
    >
      {/* Main Sidebar List Content (kept mounted even while collapsed to preserve local filter state) */}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">{children}</div>

      {/* Collapsible Mini Parallel Runs Dock — hidden cleanly when zero active/review runs */}
      {liveRuns.length > 0 && (
        <div
          className={`shrink-0 ${collapsed ? 'md:hidden' : ''}`}
          style={{
            borderTop: '1px solid var(--line)',
            backgroundColor: 'var(--surface-editor)',
          }}
        >
          <div className="h-[30px] px-2.5 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setMiniOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold cursor-pointer min-w-0"
              style={{ color: 'var(--ink-primary)' }}
            >
              <Activity className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
              <span>并行运行</span>
              {runningCount > 0 && (
                <span
                  className="px-1.5 py-0.25 rounded text-[10px] font-mono tabular-nums"
                  style={{ backgroundColor: 'var(--running-soft)', color: 'var(--running)' }}
                >
                  {runningCount} 运行
                </span>
              )}
              {reviewCount > 0 && (
                <span
                  className="px-1.5 py-0.25 rounded text-[10px] font-mono tabular-nums"
                  style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                >
                  {reviewCount} 待处理
                </span>
              )}
              {miniOpen ? (
                <ChevronDown className="w-3 h-3 shrink-0" style={{ color: 'var(--ink-muted)' }} />
              ) : (
                <ChevronUp className="w-3 h-3 shrink-0" style={{ color: 'var(--ink-muted)' }} />
              )}
            </button>

            <button
              type="button"
              onClick={onOpenRunsDrawer}
              className="text-[11px] font-medium hover:underline cursor-pointer shrink-0"
              style={{ color: 'var(--accent)' }}
            >
              全部 ({liveRuns.length})
            </button>
          </div>

          {miniOpen && (
            <div
              className="max-h-[112px] overflow-y-auto px-1.5 pb-1.5 space-y-0.5"
              style={{ borderTop: '1px solid var(--line-subtle)' }}
            >
              {visibleMiniRuns.map((run) => {
                const isRunning = run.status === 'running' || run.status === 'queued';
                const isCurrent = run.id === activeRunId;
                const isTcOrScratch =
                  run.workitem_id.startsWith('tc:') ||
                  run.repo_id === SCRATCH_REPO_ID ||
                  !run.branch_name;
                const targetTab: 'stream' | 'diff' =
                  !isTcOrScratch && run.status === 'waiting_review' && run.mode === 'execute'
                    ? 'diff'
                    : 'stream';

                const isPlanConfirm =
                  !isRunning && !run.workitem_id.startsWith('tc:') && run.mode === 'plan';
                const stallInfo = isRunning ? stalledByRunId?.[run.id] : undefined;
                const isStalled = Boolean(stallInfo && stallInfo.silentMs >= RUN_STALL_WARN_MS);
                return (
                  <button
                    key={run.id}
                    type="button"
                    onClick={() => onSelectRun(run, targetTab)}
                    className={`w-full h-9 px-2 rounded-md flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                      isCurrent ? '' : 'hover:bg-[var(--surface-hover)]'
                    }`}
                    style={{
                      backgroundColor: isCurrent ? 'var(--accent-soft)' : undefined,
                    }}
                    title={
                      isStalled && stallInfo
                        ? `${run.workitem_serial} · 已连续 ${formatSilentDurationZh(stallInfo.silentMs)} 无新输出（点击查看或中止）`
                        : `${run.workitem_serial} · ${run.workitem_subject} (${run.runner.toUpperCase()})`
                    }
                  >
                    <div className="min-w-0 flex items-center gap-1.5">
                      {isStalled ? (
                        <AlertTriangle
                          className="w-3 h-3 shrink-0"
                          style={{ color: 'var(--warning)' }}
                        />
                      ) : isRunning ? (
                        <Loader2
                          className="w-3 h-3 animate-spin shrink-0"
                          style={{ color: 'var(--running)' }}
                        />
                      ) : (
                        <Sparkles
                          className="w-3 h-3 shrink-0"
                          style={{
                            color: isPlanConfirm ? 'var(--warning)' : 'var(--success)',
                          }}
                        />
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[11.5px] leading-tight">
                          <span
                            className="font-mono font-semibold shrink-0"
                            style={{ color: 'var(--ink-primary)' }}
                          >
                            {run.workitem_serial}
                          </span>
                          <span
                            className="truncate"
                            style={{ color: 'var(--ink-secondary)' }}
                          >
                            {run.workitem_subject}
                          </span>
                        </div>
                      </div>
                    </div>

                    <span
                      className="text-[10.5px] font-medium px-1.5 py-0.5 rounded shrink-0"
                      style={
                        isStalled
                          ? { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
                          : isRunning
                            ? { backgroundColor: 'var(--running-soft)', color: 'var(--running)' }
                            : isPlanConfirm
                              ? { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
                              : { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                      }
                    >
                      {isStalled && stallInfo
                        ? `静默 ${formatSilentBadgeShort(stallInfo.silentMs)}`
                        : getMiniRunLabel(run)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Draggable Right Resizer Handle (desktop only) */}
      {!collapsed && (
        <div
          role="separator"
          aria-orientation="vertical"
          onMouseDown={onStartResize}
          onDoubleClick={onResetWidth}
          title="左右拖动调整资源栏宽度（双击恢复默认 304px）"
          className="hidden md:block absolute top-0 right-0 bottom-0 w-1.5 translate-x-1/2 z-20 cursor-col-resize transition-colors"
          style={{
            backgroundColor: isResizing ? 'var(--accent)' : 'transparent',
            opacity: isResizing ? 0.55 : 1,
          }}
        />
      )}
    </aside>
  );
});
