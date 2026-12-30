import { memo, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ExternalLink,
  FlaskConical,
  Folder,
  Loader2,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import {
  SCRATCH_REPO_ID,
  type RepoRecord,
  type RunRecord,
  type WorkitemDetail,
} from '../types';
import { formatDateTime } from '../utils/timeFormat';

export type WorkspaceTab = 'context' | 'stream' | 'diff';

interface WorkspaceHeaderProps {
  detail: WorkitemDetail;
  workspaceTab: WorkspaceTab;
  showStep3Tab: boolean;
  currentSupplementsCount: number;
  activeRun: RunRecord | null;
  activeRunId: string | null;
  taskRuns: RunRecord[];
  repos: RepoRecord[];
  runEventCount: number;
  bannerError: string;
  onMobileBack?: () => void;
  onChangeTab: (tab: WorkspaceTab) => void;
  onChangeStatus: (statusId: string) => void;
  onSelectRunId: (runId: string) => void;
  onOpenNewRunModal: () => void;
  updatingStatus?: boolean;
  deletingRun?: boolean;
  deletingLocalTask?: boolean;
  onDeleteRun: (runId: string) => void;
  onEditLocalTask: (detail: WorkitemDetail) => void;
  onTogglePin: (detail: WorkitemDetail) => void;
  onDeleteLocalTask: (detail: WorkitemDetail) => void;
}

export const WorkspaceHeader = memo(function WorkspaceHeader({
  detail,
  workspaceTab,
  showStep3Tab,
  currentSupplementsCount,
  activeRun,
  activeRunId,
  taskRuns,
  repos,
  runEventCount,
  bannerError,
  onMobileBack,
  onChangeTab,
  onChangeStatus,
  onSelectRunId,
  onOpenNewRunModal,
  updatingStatus = false,
  deletingRun = false,
  deletingLocalTask = false,
  onDeleteRun,
  onEditLocalTask,
  onTogglePin,
  onDeleteLocalTask,
}: WorkspaceHeaderProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const localBusy = updatingStatus || deletingLocalTask;
  useEffect(() => setMoreOpen(false), [detail.id]);

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);

  const isRunning = activeRun?.status === 'running' || activeRun?.status === 'queued';
  const isFailed = activeRun?.status === 'failed';
  const isAborted = activeRun?.status === 'aborted';
  const isDiffWaiting = Boolean(
    activeRun && activeRun.mode === 'execute' && activeRun.status === 'waiting_review'
  );
  const isDelivered = Boolean(activeRun && activeRun.status === 'completed');

  const extraParticipants = (detail.participantNames || []).filter(
    (n) => n && n !== detail.assignedToName
  );

  return (
    <header
      className="shrink-0"
      style={{
        backgroundColor: 'var(--surface-editor)',
        borderBottom: '1px solid var(--line)',
      }}
    >
      {/* Row 1 (40px): Mobile Back + Serial + Priority + Single-Line Title | Status + External Link + More Menu */}
      <div className="h-11 md:h-10 px-2.5 md:px-4 flex items-center justify-between gap-2 md:gap-3">
        <div className="flex items-center gap-1.5 md:gap-2.5 min-w-0 flex-1">
          {onMobileBack && (
            <button
              type="button"
              onClick={onMobileBack}
              data-testid="mobile-back-btn"
              aria-label="返回列表"
              title="返回任务列表"
              className="md:hidden h-8 w-8 -ml-1 inline-flex items-center justify-center rounded-md shrink-0 cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
              style={{ color: 'var(--ink-primary)' }}
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}

          <span
            className={`${detail.isLocal ? 'hidden sm:inline-flex' : 'inline-flex'} items-center gap-1.5 px-1.5 md:px-2 py-0.5 rounded font-mono text-[11px] md:text-[12px] font-semibold shrink-0 select-text`}
            style={{
              backgroundColor: 'var(--surface-subtle)',
              color: 'var(--ink-primary)',
              border: '1px solid var(--line)',
            }}
          >
            {isRunning && (
              <span
                className="w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
                style={{ backgroundColor: 'var(--running)' }}
              />
            )}
            <span>{detail.serialNumber}</span>
          </span>

          {detail.isTestcase && detail.priority && detail.priority !== '-' && (
            <span
              className="hidden sm:inline-flex px-1.5 py-0.5 rounded font-mono text-[11px] font-semibold shrink-0"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              {detail.priority}
            </span>
          )}

          <h1
            className="text-[14px] md:text-[16px] font-semibold leading-snug tracking-[-0.015em] truncate select-text"
            style={{ color: 'var(--ink-primary)' }}
            title={detail.subject}
          >
            {detail.subject}
          </h1>
        </div>

        {/* Right Primary Object Controls */}
        <div className="flex items-center gap-1 md:gap-1.5 shrink-0">
          {detail.isTestcase && (
            <span
              className="hidden sm:inline-flex h-7 items-center gap-1 px-2.5 rounded-md text-[11.5px] font-medium"
              style={{
                backgroundColor: 'var(--surface-subtle)',
                border: '1px solid var(--line)',
                color: 'var(--ink-secondary)',
              }}
              title="当前版本对云效用例库保持只读，不会修改或回写用例"
            >
              <FlaskConical className="w-3 h-3" />
              <span>只读用例</span>
            </span>
          )}

          {detail.isLocal && (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
              title={detail.serialNumber}
            >
              {detail.isPinned && <Pin size={11} fill="currentColor" />}本地
            </span>
          )}

          {!detail.isTestcase && detail.workflowStatuses.length > 0 ? (
            <select
              value={detail.statusId}
              disabled={updatingStatus || deletingLocalTask}
              aria-label="切换工作项状态"
              onChange={(e) => onChangeStatus(e.target.value)}
              className="h-7 max-w-[92px] sm:max-w-none truncate rounded-md px-1.5 sm:px-2 text-[11.5px] sm:text-[12px] font-medium cursor-pointer wb-input disabled:opacity-60 disabled:cursor-wait"
              title={updatingStatus ? '正在更新…' : detail.isLocal ? '切换本地任务状态' : '直接切换云效任务状态'}
            >
              {detail.workflowStatuses.map((st) => (
                <option key={st.id} value={st.id}>
                  {updatingStatus && st.id === detail.statusId
                    ? `${st.displayName} (更新中...)`
                    : st.displayName}
                </option>
              ))}
            </select>
          ) : !detail.isLocal && !detail.isTestcase && detail.statusName ? (
            <span
              className="inline-flex h-7 items-center px-2.5 rounded-md text-[11.5px] font-medium"
              style={{
                backgroundColor: 'var(--surface-subtle)',
                border: '1px solid var(--line)',
                color: 'var(--ink-secondary)',
              }}
              title="工作流状态列表暂未拉取成功，可点击「原单」前往云效修改状态"
            >
              {detail.statusName}
            </span>
          ) : null}

          {detail.isLocal && (
            <button type="button" disabled={localBusy} title="编辑本地任务" aria-label="编辑本地任务"
              onClick={() => onEditLocalTask(detail)}
              className="hidden sm:inline-flex items-center justify-center w-7 h-7 text-[var(--ink-secondary)] rounded-md hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-50">
              <Pencil size={14} />
            </button>
          )}

          {detail.webUrl && (
            <a
              href={detail.webUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 px-2 rounded-md text-[12px] font-medium transition-colors hover:bg-[var(--surface-hover)]"
              style={{
                color: 'var(--ink-secondary)',
                border: '1px solid var(--line)',
              }}
              title={detail.isTestcase ? '在云效用例库中打开此用例' : '在云效中打开原单'}
            >
              <span className="hidden @3xl:inline">
                {detail.isTestcase ? '云效用例' : '云效原单'}
              </span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}

          {(deletingRun || deletingLocalTask) && (
            <span
              className="inline-flex h-7 items-center gap-1.5 px-2.5 rounded-md text-[11.5px] font-medium shrink-0"
              style={{
                backgroundColor: 'var(--warning-soft)',
                border: '1px solid var(--warning-border)',
                color: 'var(--warning)',
              }}
            >
              <Loader2 className="w-3 h-3 animate-spin shrink-0" />
              <span className="sm:hidden">删除中…</span>
              <span className="hidden sm:inline">{deletingRun ? '正在删除会话...' : '正在删除任务...'}</span>
            </span>
          )}

          {/* Object More Menu (Full Metadata + Danger Actions) */}
          <div ref={moreRef} className="relative">
            <button
              type="button"
              onClick={() => setMoreOpen((v) => !v)}
              aria-label="更多任务信息与操作"
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              title="查看更多元信息与删除操作"
              className="h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors cursor-pointer hover:bg-[var(--surface-hover)]"
              style={{
                color: 'var(--ink-secondary)',
                backgroundColor: moreOpen ? 'var(--surface-hover)' : 'transparent',
              }}
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>

            {moreOpen && (
              <div
                className="absolute right-0 top-8 w-72 max-w-[calc(100vw-24px)] max-h-[min(75vh,calc(100vh-110px))] overflow-y-auto rounded-xl shadow-xl z-40 animate-panel-enter"
                style={{
                  backgroundColor: 'var(--surface-raised)',
                  border: '1px solid var(--line)',
                }}
              >
                <div
                  className="px-3.5 py-2.5 space-y-1.5 text-[12px]"
                  style={{ borderBottom: '1px solid var(--line-subtle)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span style={{ color: 'var(--ink-muted)' }}>类型</span>
                    <span className="font-medium" style={{ color: 'var(--ink-primary)' }}>
                      {detail.workitemTypeName}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span style={{ color: 'var(--ink-muted)' }}>负责人</span>
                    <span className="font-medium" style={{ color: 'var(--ink-primary)' }}>
                      {detail.assignedToName || '未指派'}
                    </span>
                  </div>
                  {detail.verifierName && (
                    <div className="flex items-center justify-between gap-2">
                      <span style={{ color: 'var(--ink-muted)' }}>验证人</span>
                      <span className="font-medium" style={{ color: 'var(--success)' }}>
                        {detail.verifierName}
                      </span>
                    </div>
                  )}
                  {extraParticipants.length > 0 && (
                    <div className="flex items-start justify-between gap-2">
                      <span className="shrink-0" style={{ color: 'var(--ink-muted)' }}>
                        参与者
                      </span>
                      <span
                        className="text-right break-words"
                        style={{ color: 'var(--ink-body)' }}
                      >
                        {extraParticipants.join('、')}
                      </span>
                    </div>
                  )}
                  {detail.directoryName && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0" style={{ color: 'var(--ink-muted)' }}>
                        所属目录
                      </span>
                      <span className="truncate font-medium" style={{ color: 'var(--ink-body)' }}>
                        {detail.directoryName}
                      </span>
                    </div>
                  )}
                  {detail.createdAt > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0" style={{ color: 'var(--ink-muted)' }}>
                        创建时间
                      </span>
                      <span
                        className="font-mono text-[11px] tabular-nums"
                        style={{ color: 'var(--ink-body)' }}
                      >
                        {formatDateTime(detail.createdAt)}
                      </span>
                    </div>
                  )}
                  {detail.updatedAt > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0" style={{ color: 'var(--ink-muted)' }}>
                        更新时间
                      </span>
                      <span
                        className="font-mono text-[11px] tabular-nums"
                        style={{ color: 'var(--ink-body)' }}
                      >
                        {formatDateTime(detail.updatedAt)}
                      </span>
                    </div>
                  )}
                </div>

                {(activeRunId || detail.isLocal) && (
                  <div className="p-1.5 space-y-0.5">
                    {detail.isLocal && (
                      <>
                        <button type="button" disabled={localBusy}
                          onClick={() => { setMoreOpen(false); onEditLocalTask(detail); }}
                          className="w-full px-2.5 py-1.5 rounded-md text-xs inline-flex items-center gap-2 hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-50">
                          <Pencil size={14} /> 编辑本地任务
                        </button>
                        <button type="button" disabled={localBusy}
                          onClick={() => { setMoreOpen(false); onTogglePin(detail); }}
                          className="w-full px-2.5 py-1.5 rounded-md text-xs inline-flex items-center gap-2 hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-50">
                          {detail.isPinned ? <PinOff size={14} /> : <Pin size={14} />}
                          {detail.isPinned ? '取消置顶' : '置顶'}
                        </button>
                      </>
                    )}
                    {activeRunId && (
                      <button
                        type="button"
                        disabled={deletingRun}
                        onClick={() => {
                          if (deletingRun) return;
                          setMoreOpen(false);
                          onDeleteRun(activeRunId);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-md text-left text-[12px] font-medium inline-flex items-center gap-2 transition-colors cursor-pointer hover:bg-[var(--danger-soft)] disabled:opacity-55 disabled:cursor-not-allowed"
                        style={{ color: 'var(--danger)' }}
                      >
                        {deletingRun ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                        <span>{deletingRun ? '正在删除当前会话...' : '删除当前运行会话'}</span>
                      </button>
                    )}
                    {detail.isLocal && (
                      <button
                        type="button"
                        disabled={localBusy}
                        onClick={() => {
                          if (deletingLocalTask) return;
                          setMoreOpen(false);
                          onDeleteLocalTask(detail);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-md text-left text-[12px] font-medium inline-flex items-center gap-2 transition-colors cursor-pointer hover:bg-[var(--danger-soft)] disabled:opacity-55 disabled:cursor-not-allowed"
                        style={{ color: 'var(--danger)' }}
                      >
                        {deletingLocalTask ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                        <span>{deletingLocalTask ? '正在删除此本地任务...' : '删除此本地任务'}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Row 2 (36px): Object View Switcher Tabs + High-Signal Inline Meta + Session Picker */}
      <div className="h-9 px-2.5 md:px-4 flex items-center justify-between gap-1.5 sm:gap-2 md:gap-3 overflow-hidden">
        <nav
          aria-label="工作区视图切换"
          className="flex items-center gap-2 sm:gap-3 md:gap-4 h-full min-w-0 flex-1 overflow-x-auto no-scrollbar select-none"
        >
          {/* View 1: Task/Testcase Brief */}
          <button
            type="button"
            onClick={() => onChangeTab('context')}
            title={`${detail.isTestcase ? '用例简报' : '任务简报'} (Alt+1)`}
            className="relative h-full inline-flex items-center gap-1 md:gap-1.5 text-[12.5px] md:text-[13px] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            style={{
              color: workspaceTab === 'context' ? 'var(--ink-primary)' : 'var(--ink-secondary)',
              fontWeight: workspaceTab === 'context' ? 600 : 500,
            }}
          >
            <span>{detail.isTestcase ? '用例简报' : '任务简报'}</span>
            {currentSupplementsCount > 0 && (
              <span
                className="px-1.5 py-0 rounded text-[10.5px] font-mono tabular-nums"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent)',
                }}
              >
                +{currentSupplementsCount}
              </span>
            )}
            {workspaceTab === 'context' && (
              <span
                className="absolute left-0 right-0 bottom-0 h-[2px] rounded-t-full"
                style={{ backgroundColor: 'var(--accent)' }}
              />
            )}
          </button>

          {/* View 2: Execution / Test Session */}
          <button
            type="button"
            onClick={() => onChangeTab('stream')}
            title={`${detail.isTestcase ? '测试会话' : '执行会话'} (Alt+2)`}
            className="relative h-full inline-flex items-center gap-1 md:gap-1.5 text-[12.5px] md:text-[13px] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            style={{
              color: workspaceTab === 'stream' ? 'var(--ink-primary)' : 'var(--ink-secondary)',
              fontWeight: workspaceTab === 'stream' ? 600 : 500,
            }}
          >
            <span>{detail.isTestcase ? '测试会话' : '执行会话'}</span>
            {isRunning ? (
              <span
                className="inline-flex items-center gap-1 px-1 sm:px-1.5 py-0 rounded text-[10px] sm:text-[10.5px] font-medium"
                style={{ backgroundColor: 'var(--running-soft)', color: 'var(--running)' }}
              >
                <span
                  className="w-1.5 h-1.5 rounded-full animate-pulse"
                  style={{ backgroundColor: 'var(--running)' }}
                />
                <span className="hidden sm:inline">运行中</span>
              </span>
            ) : isFailed ? (
              <span
                className="px-1.5 py-0 rounded text-[10.5px] font-medium"
                style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
              >
                失败
              </span>
            ) : isAborted ? (
              <span
                className="px-1.5 py-0 rounded text-[10.5px] font-medium"
                style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
              >
                已中止
              </span>
            ) : runEventCount > 0 ? (
              <span
                className="text-[11px] font-mono tabular-nums"
                style={{ color: 'var(--ink-muted)' }}
              >
                {runEventCount}
              </span>
            ) : null}
            {workspaceTab === 'stream' && (
              <span
                className="absolute left-0 right-0 bottom-0 h-[2px] rounded-t-full"
                style={{ backgroundColor: 'var(--accent)' }}
              />
            )}
          </button>

          {/* View 3: Diff & Delivery */}
          {showStep3Tab && (
            <button
              type="button"
              onClick={() => onChangeTab('diff')}
              title="审阅交付 (Alt+3)"
              className="relative h-full inline-flex items-center gap-1 md:gap-1.5 text-[12.5px] md:text-[13px] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              style={{
                color: workspaceTab === 'diff' ? 'var(--ink-primary)' : 'var(--ink-secondary)',
                fontWeight: workspaceTab === 'diff' ? 600 : 500,
              }}
            >
              <span>审阅交付</span>
              {isDiffWaiting && (
                <span
                  className="px-1.5 py-0 rounded text-[10.5px] font-medium"
                  style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                >
                  待验收
                </span>
              )}
              {isDelivered && (
                <span
                  className="px-1.5 py-0 rounded text-[10.5px] font-medium"
                  style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                >
                  已完成
                </span>
              )}
              {workspaceTab === 'diff' && (
                <span
                  className="absolute left-0 right-0 bottom-0 h-[2px] rounded-t-full"
                  style={{ backgroundColor: 'var(--accent)' }}
                />
              )}
            </button>
          )}
        </nav>

        {/* Right: Visible High-Frequency Meta + Session Picker */}
        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0 shrink-0">
          {/* Visible High-Signal Meta (Assignee, Verifier, Directory) */}
          <div
            className="hidden @2xl:flex items-center gap-2.5 min-w-0 text-[12px]"
            style={{ color: 'var(--ink-secondary)' }}
          >
            {detail.assignedToName && (
              <span className="truncate max-w-[84px]" title={`负责人：${detail.assignedToName}`}>
                {detail.assignedToName}
              </span>
            )}
            {detail.verifierName && (
              <span
                className="inline-flex items-center gap-1 truncate max-w-[130px] font-medium"
                style={{ color: 'var(--success)' }}
                title={`验证人 / 测试负责：${detail.verifierName}`}
              >
                <UserCheck className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">验: {detail.verifierName}</span>
              </span>
            )}
            {detail.isTestcase && detail.directoryName && (
              <span
                className="inline-flex items-center gap-1 truncate max-w-[150px]"
                style={{ color: 'var(--ink-secondary)' }}
                title={`所属目录：${detail.directoryName}`}
              >
                <Folder className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ink-muted)' }} />
                <span className="truncate">{detail.directoryName}</span>
              </span>
            )}
            {extraParticipants.length > 0 && (
              <span
                className="hidden @5xl:inline-flex items-center gap-1 truncate max-w-[120px]"
                style={{ color: 'var(--ink-muted)' }}
                title={`参与者：${extraParticipants.join('、')}`}
              >
                <Users className="w-3 h-3 shrink-0" />
                <span className="truncate">{extraParticipants.slice(0, 2).join('、')}</span>
              </span>
            )}
          </div>

          {/* Session Switcher & New Session */}
          {taskRuns.length > 0 && (
            <div className="flex items-center gap-1 shrink-0">
              <select
                value={activeRunId || ''}
                onChange={(e) => onSelectRunId(e.target.value)}
                className="h-[26px] rounded-md px-1 sm:px-2 text-[11px] sm:text-[11.5px] font-mono max-w-[74px] sm:max-w-[144px] @4xl:max-w-[212px] truncate cursor-pointer wb-input"
                title="切换当前任务的独立运行会话"
              >
                {taskRuns.map((r) => {
                  const runRepoName =
                    r.repo_id === SCRATCH_REPO_ID
                      ? '独立沙盒'
                      : repos.find((repo) => repo.id === r.repo_id)?.name;
                  const dt = new Date(r.created_at);
                  const ts = `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
                  const verdictTag =
                    r.test_verdict === 'pass'
                      ? '通过'
                      : r.test_verdict === 'fail'
                        ? '失败'
                        : r.test_verdict === 'blocked'
                          ? '阻塞'
                          : '';
                  const statusTag =
                    verdictTag ||
                    (r.status === 'running'
                      ? '运行中'
                      : r.status === 'waiting_review'
                        ? '待验收'
                        : r.status === 'completed'
                          ? '已完成'
                          : r.status === 'aborted'
                            ? '已中止'
                            : r.status === 'failed'
                              ? '失败'
                              : r.status);
                  const linkedCount = Math.max(0, (r.workspaces?.length || 0) - 1);
                  const envOrBranch =
                    r.test_env_name ||
                    (linkedCount > 0 && runRepoName
                      ? `${runRepoName}+${linkedCount}`
                      : r.branch_name || runRepoName || r.id.slice(0, 6));
                  return (
                    <option key={r.id} value={r.id}>
                      {ts} · {r.runner.toUpperCase()} · {envOrBranch} ({statusTag})
                    </option>
                  );
                })}
              </select>
              <button
                type="button"
                onClick={onOpenNewRunModal}
                className="inline-flex h-[26px] items-center gap-1 px-1.5 sm:px-2 rounded-md text-[11.5px] font-medium transition-colors cursor-pointer btn-secondary"
                title="新建独立 AI 会话（不影响当前会话）"
                aria-label="新建独立 AI 会话"
              >
                <Plus className="w-3.5 h-3.5" />
                <span className="hidden @3xl:inline">新会话</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {bannerError && (
        <div
          className="mx-2.5 md:mx-4 mb-2 rounded-lg px-3 py-1.5 text-xs break-words select-text"
          style={{
            backgroundColor: 'var(--danger-soft)',
            border: '1px solid var(--danger-border)',
            color: 'var(--danger)',
          }}
        >
          {bannerError}
        </div>
      )}
    </header>
  );
});
