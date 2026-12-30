import { memo, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  Bell,
  BellOff,
  BookOpen,
  Building2,
  Check,
  ChevronDown,
  FlaskConical,
  Link2,
  Moon,
  Plus,
  RefreshCw,
  Sun,
} from 'lucide-react';
import type {
  SafeYunxiaoProfile,
  YunxiaoIdentity,
  YunxiaoProject,
  YunxiaoSprint,
  YunxiaoTestRepo,
} from '../types';
import type { SidebarMode } from './TesthubSidebar';
import { formatAvatarInitial } from '../utils/format';

interface TopBarProps {
  sidebarMode: SidebarMode;
  mobileHidden?: boolean;
  identity: YunxiaoIdentity | null;
  yunxiaoProfiles: SafeYunxiaoProfile[];
  projects: YunxiaoProject[];
  sprints: YunxiaoSprint[];
  projectId: string;
  sprintId: string;
  testRepos: YunxiaoTestRepo[];
  selectedTestRepoId: string;
  loadingTestRepos: boolean;
  loading: boolean;
  activeRunCount: number;
  waitingReviewCount: number;
  totalRunCount: number;
  repoCount: number;
  notificationsEnabled: boolean;
  notificationSupported: boolean;
  hasUpdate: boolean;
  updateBusy: boolean;
  updateLatestVersion?: string;
  isDark?: boolean;
  onToggleTheme?: () => void;
  onOpenHelp?: () => void;
  onSwitchYunxiaoProfile: (profileId: string) => Promise<void>;
  onChangeProject: (projectId: string) => void;
  onChangeSprint: (sprintId: string) => void;
  onSelectTestRepo: (repoId: string) => void;
  onParseUrl: (url: string) => Promise<void>;
  onRefresh: () => void;
  onToggleNotifications: () => void;
  onOpenUpdateModal: () => void;
  onOpenRunsDrawer: () => void;
  onOpenSettings: (tab?: 'repos' | 'test-envs' | 'yunxiao' | 'ai') => void;
  onOpenNewLocalTask: () => void;
}

export const TopBar = memo(function TopBar({
  sidebarMode,
  mobileHidden = false,
  identity,
  yunxiaoProfiles,
  projects,
  sprints,
  projectId,
  sprintId,
  testRepos,
  selectedTestRepoId,
  loadingTestRepos,
  loading,
  activeRunCount,
  waitingReviewCount,
  totalRunCount,
  repoCount,
  notificationsEnabled,
  notificationSupported,
  hasUpdate,
  updateBusy,
  updateLatestVersion,
  isDark = false,
  onToggleTheme,
  onOpenHelp,
  onSwitchYunxiaoProfile,
  onChangeProject,
  onChangeSprint,
  onSelectTestRepo,
  onParseUrl,
  onRefresh,
  onToggleNotifications,
  onOpenUpdateModal,
  onOpenRunsDrawer,
  onOpenSettings,
  onOpenNewLocalTask,
}: TopBarProps) {
  const [urlOpen, setUrlOpen] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [urlError, setUrlError] = useState('');
  const [parsing, setParsing] = useState(false);
  const parseSeqRef = useRef(0);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [switchingProfile, setSwitchingProfile] = useState(false);
  const profileMenuRef = useRef<HTMLDivElement>(null);
  const urlMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!urlOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (urlMenuRef.current && !urlMenuRef.current.contains(e.target as Node)) {
        setUrlOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setUrlOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [urlOpen]);

  useEffect(() => {
    if (!profileMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(e.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setProfileMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [profileMenuOpen]);

  const activeProfile =
    yunxiaoProfiles.find((p) => p.is_active) ||
    yunxiaoProfiles.find((p) => p.id === identity?.profileId) ||
    yunxiaoProfiles[0] ||
    null;

  const handleSelectProfile = async (nextId: string) => {
    if (!nextId || switchingProfile) return;
    if (nextId === activeProfile?.id && identity?.mode === 'live') {
      setProfileMenuOpen(false);
      return;
    }
    setSwitchingProfile(true);
    try {
      await onSwitchYunxiaoProfile(nextId);
      setProfileMenuOpen(false);
    } finally {
      setSwitchingProfile(false);
    }
  };

  const handleParse = async () => {
    const trimmed = urlInput.trim();
    if (parsing || !trimmed) return;
    const seq = ++parseSeqRef.current;
    setParsing(true);
    setUrlError('');
    try {
      await onParseUrl(trimmed);
      if (seq !== parseSeqRef.current) return;
      setUrlInput('');
      setUrlOpen(false);
    } catch (e) {
      if (seq !== parseSeqRef.current) return;
      setUrlError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === parseSeqRef.current) {
        setParsing(false);
      }
    }
  };

  const userInitial = formatAvatarInitial(identity?.user?.name, 'U');

  return (
    <header
      className={`h-11 md:h-10 shrink-0 px-2.5 md:px-3 ${
        mobileHidden ? 'hidden md:flex' : 'flex'
      } items-center justify-between gap-1.5 md:gap-3 relative z-30 select-none`}
      style={{
        backgroundColor: 'var(--surface-editor)',
        borderBottom: '1px solid var(--line)',
      }}
    >
      {/* Left: Crisp Monochrome Brand Mark + Source Context Breadcrumb */}
      <div className="flex items-center gap-1 md:gap-1.5 min-w-0 flex-1">
        <div className="flex items-center gap-2 shrink-0 md:pr-1.5">
          <span
            className="w-5 h-5 rounded-[5px] flex items-center justify-center text-[10px] font-mono font-bold shrink-0"
            style={{
              backgroundColor: 'var(--primary)',
              color: 'var(--primary-on)',
            }}
          >
            C
          </span>
          <span
            className="hidden sm:inline text-[13px] font-bold tracking-[-0.025em] leading-none"
            style={{ color: 'var(--ink-primary)' }}
          >
            CODEUP
          </span>
        </div>

        <span className="hidden sm:inline-block h-3.5 w-px shrink-0" style={{ backgroundColor: 'var(--line)' }} />

        {/* Dynamic Source Breadcrumb (Projex: Profile/Project/Sprint | Testhub: Profile/TestRepo) */}
        <div className="flex items-center gap-0.5 min-w-0 flex-1 sm:flex-initial overflow-hidden">
          {yunxiaoProfiles.length > 1 && (
            <>
              <select
                value={activeProfile?.id || ''}
                disabled={switchingProfile || loading}
                onChange={(e) => void handleSelectProfile(e.target.value)}
                className="hidden md:block bg-transparent hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)] rounded-md px-2 py-1 text-[12.5px] font-medium focus:outline-none max-w-[130px] truncate transition cursor-pointer disabled:opacity-50"
                style={{ color: 'var(--ink-primary)' }}
                title="切换公司云效主体"
              >
                {yunxiaoProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <span className="hidden md:inline text-xs select-none" style={{ color: 'var(--border-strong)' }}>
                /
              </span>
            </>
          )}

          {sidebarMode === 'testhub' ? (
            <div className="inline-flex items-center gap-1 min-w-0 flex-1 sm:flex-initial">
              <FlaskConical
                className="w-3.5 h-3.5 shrink-0 ml-0.5 sm:ml-1"
                style={{ color: 'var(--accent)' }}
              />
              <select
                value={selectedTestRepoId}
                disabled={loadingTestRepos || testRepos.length === 0}
                onChange={(e) => onSelectTestRepo(e.target.value)}
                className="min-w-0 flex-1 sm:flex-initial bg-transparent hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)] rounded-md px-1 sm:px-1.5 py-1 text-[12px] sm:text-[12.5px] font-medium focus:outline-none max-w-[165px] sm:max-w-[240px] truncate transition cursor-pointer disabled:opacity-50"
                style={{ color: 'var(--ink-primary)' }}
                title="选择云效测试用例库"
              >
                {testRepos.length === 0 ? (
                  <option value="">{loadingTestRepos ? '加载用例库...' : '暂无用例库'}</option>
                ) : (
                  testRepos.map((repo) => (
                    <option key={repo.id} value={repo.id}>
                      {repo.name}
                    </option>
                  ))
                )}
              </select>
            </div>
          ) : (
            <>
              <select
                value={projectId}
                onChange={(e) => onChangeProject(e.target.value)}
                className="min-w-0 flex-1 sm:flex-initial bg-transparent hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)] rounded-md px-1 sm:px-2 py-1 text-[12px] sm:text-[12.5px] font-medium focus:outline-none max-w-[105px] sm:max-w-[175px] truncate transition cursor-pointer"
                style={{ color: 'var(--ink-primary)' }}
                title="选择云效项目"
              >
                {projects.length === 0 && (
                  <option value={projectId}>{loading ? '加载项目中...' : '暂无项目'}</option>
                )}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              <span className="text-xs select-none shrink-0" style={{ color: 'var(--border-strong)' }}>
                /
              </span>

              <select
                value={sprintId}
                onChange={(e) => onChangeSprint(e.target.value)}
                className="min-w-0 flex-1 sm:flex-initial bg-transparent hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)] rounded-md px-1 sm:px-2 py-1 text-[12px] sm:text-[12.5px] font-normal focus:outline-none max-w-[92px] sm:max-w-[170px] truncate transition cursor-pointer"
                style={{ color: 'var(--ink-secondary)' }}
                title="选择云效迭代"
              >
                <option value="">全部迭代</option>
                {sprints.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>

        <span
          className="h-3.5 w-px mx-0.5 shrink-0 hidden sm:inline-block"
          style={{ backgroundColor: 'var(--line)' }}
        />

        {/* Source Utility Actions */}
        <div className="flex items-center gap-0.5 shrink-0">
          <div className="relative" ref={urlMenuRef}>
            <button
              type="button"
              onClick={() => {
                setUrlOpen((v) => !v);
                setUrlError('');
              }}
              className="inline-flex h-7 items-center gap-1.5 px-1.5 sm:px-2 rounded-md text-[12px] font-medium transition cursor-pointer hover:bg-[var(--surface-hover)]"
              style={{
                backgroundColor: urlOpen ? 'var(--surface-hover)' : 'transparent',
                color: urlOpen ? 'var(--ink-primary)' : 'var(--ink-secondary)',
              }}
              title="粘贴云效迭代、工作项或测试用例链接快速定位"
              aria-label="粘贴云效链接"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span className="hidden md:inline">粘贴链接</span>
            </button>

            {urlOpen && (
              <div
                className="fixed inset-x-3 top-12 sm:absolute sm:inset-x-auto sm:left-0 sm:top-9 sm:w-96 rounded-xl shadow-xl p-4 z-50 animate-panel-enter select-text"
                style={{
                  backgroundColor: 'var(--surface-raised)',
                  border: '1px solid var(--line)',
                }}
              >
                <div className="text-xs font-semibold mb-1" style={{ color: 'var(--ink-primary)' }}>
                  粘贴云效链接快速定位
                </div>
                <div className="text-[11.5px] mb-2.5" style={{ color: 'var(--ink-muted)' }}>
                  支持云效迭代、研发工作项以及测试用例库单条用例 URL
                </div>
                <input
                  type="text"
                  value={urlInput}
                  disabled={parsing}
                  onChange={(e) => setUrlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleParse();
                    }
                    if (e.key === 'Escape' && !parsing) setUrlOpen(false);
                  }}
                  placeholder="https://devops.aliyun.com/projex/... 或 /testhub/repo/..."
                  className="w-full rounded-md px-3 py-2 text-xs wb-input disabled:opacity-60"
                  autoFocus
                />
                {urlError && (
                  <div className="text-[11.5px] mt-1.5" style={{ color: 'var(--danger)' }}>
                    {urlError}
                  </div>
                )}
                <div className="flex justify-end gap-2 mt-3">
                  <button
                    type="button"
                    onClick={() => setUrlOpen(false)}
                    className="px-3 py-1.5 rounded-md text-xs cursor-pointer transition hover:bg-[var(--surface-hover)]"
                    style={{ color: 'var(--ink-secondary)' }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={parsing || !urlInput.trim()}
                    onClick={() => void handleParse()}
                    className="btn-primary px-3 py-1.5 text-xs"
                  >
                    {parsing ? '解析中...' : '识别并切换'}
                  </button>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading || (sidebarMode === 'testhub' && loadingTestRepos)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md disabled:opacity-40 transition cursor-pointer hover:bg-[var(--surface-hover)]"
            style={{ color: 'var(--ink-secondary)' }}
            title={sidebarMode === 'testhub' ? '刷新当前用例库目录与用例列表' : '刷新云效任务列表'}
            aria-label={sidebarMode === 'testhub' ? '刷新测试用例库' : '刷新任务列表'}
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${
                loading || (sidebarMode === 'testhub' && loadingTestRepos) ? 'animate-spin' : ''
              }`}
              style={
                loading || (sidebarMode === 'testhub' && loadingTestRepos)
                  ? { color: 'var(--accent)' }
                  : undefined
              }
            />
          </button>
        </div>
      </div>

      {/* Right: Simultaneous Parallel Status Chips + Local Task + Notifications + Account */}
      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
        {/* Parallel Run & Review Status Chips — compact on mobile, full on desktop */}
        <div className="flex items-center gap-1">
          {activeRunCount > 0 && (
            <button
              type="button"
              onClick={onOpenRunsDrawer}
              className="inline-flex h-7 items-center gap-1 sm:gap-1.5 px-1.5 sm:px-2.5 rounded-md text-[11.5px] sm:text-[12px] font-medium transition cursor-pointer"
              style={{
                backgroundColor: 'var(--running-soft)',
                color: 'var(--running)',
                border: '1px solid var(--running-border)',
              }}
              title="查看正在运行中的 AI 会话"
            >
              <span
                className="w-1.5 h-1.5 rounded-full animate-pulse"
                style={{ backgroundColor: 'var(--running)' }}
              />
              <span className="tabular-nums">
                <span className="hidden sm:inline">运行 </span>
                {activeRunCount}
              </span>
            </button>
          )}

          {waitingReviewCount > 0 && (
            <button
              type="button"
              onClick={onOpenRunsDrawer}
              className="hidden sm:inline-flex h-7 items-center gap-1.5 px-2.5 rounded-md text-[12px] font-medium transition cursor-pointer hover:bg-[var(--surface-hover)]"
              style={{
                backgroundColor: 'var(--surface-subtle)',
                color: 'var(--ink-primary)',
                border: '1px solid var(--line)',
              }}
              title="查看待确认方案 / 待验收 Diff / 待看报告"
            >
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ backgroundColor: 'var(--success)' }}
              />
              <span className="tabular-nums">待处理 {waitingReviewCount}</span>
            </button>
          )}

          {activeRunCount === 0 && waitingReviewCount === 0 && (
            <button
              type="button"
              onClick={onOpenRunsDrawer}
              className="hidden md:inline-flex h-7 items-center gap-1.5 px-2 rounded-md text-[12px] font-medium transition cursor-pointer hover:bg-[var(--surface-hover)]"
              style={{ color: 'var(--ink-secondary)' }}
              title="打开全局运行中心：查看所有历史会话与清理 Worktree"
            >
              <Activity className="w-3.5 h-3.5" style={{ color: 'var(--ink-muted)' }} />
              <span className="hidden lg:inline">运行中心</span>
              {totalRunCount > 0 && (
                <span
                  className="text-[11px] font-mono tabular-nums"
                  style={{ color: 'var(--ink-muted)' }}
                >
                  {totalRunCount}
                </span>
              )}
            </button>
          )}
        </div>

        {repoCount === 0 && sidebarMode === 'projex' && (
          <button
            type="button"
            onClick={() => onOpenSettings('repos')}
            className="hidden md:inline-flex h-7 items-center gap-1 px-2.5 rounded-md text-[12px] font-medium transition cursor-pointer"
            style={{
              backgroundColor: 'var(--warning-soft)',
              border: '1px solid var(--warning-border)',
              color: 'var(--warning)',
            }}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>添加本地项目</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenNewLocalTask}
          className="inline-flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded-md text-[12px] font-medium transition cursor-pointer hover:bg-[var(--surface-hover)]"
          style={{ color: 'var(--ink-secondary)' }}
          title="新建本地自定义任务"
          aria-label="新建本地自定义任务"
        >
          <Plus className="w-3.5 h-3.5" />
          <span className="hidden lg:inline">本地任务</span>
        </button>

        <span className="hidden sm:inline-block h-3.5 w-px mx-0.5" style={{ backgroundColor: 'var(--line)' }} />

        {notificationSupported && (
          <button
            type="button"
            onClick={onToggleNotifications}
            aria-label={notificationsEnabled ? '关闭桌面通知' : '开启桌面通知'}
            className="hidden sm:inline-flex h-7 w-7 items-center justify-center rounded-md transition cursor-pointer hover:bg-[var(--surface-hover)]"
            style={
              notificationsEnabled
                ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
                : { color: 'var(--ink-muted)' }
            }
            title={
              notificationsEnabled
                ? '已开启浏览器桌面通知（AI 规划/编码/测试完成或报错时自动提醒；点击可关闭）'
                : typeof Notification !== 'undefined' && Notification.permission === 'denied'
                  ? '浏览器已拦截本站桌面通知，点击查看恢复说明'
                  : '点击开启浏览器桌面通知并发送测试提醒'
            }
          >
            {notificationsEnabled ? (
              <Bell className="w-3.5 h-3.5" />
            ) : (
              <BellOff className="w-3.5 h-3.5" />
            )}
          </button>
        )}

        {(hasUpdate || updateBusy) && (
          <button
            type="button"
            data-testid="topbar-update-btn"
            onClick={onOpenUpdateModal}
            className="relative inline-flex h-7 items-center gap-1.5 px-1 sm:px-2 rounded-md text-[12px] font-medium transition cursor-pointer"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
              border: '1px solid var(--accent-border)',
            }}
            title={
              updateBusy
                ? '正在更新工作台，点击查看进度'
                : `发现新版本${updateLatestVersion ? ` v${updateLatestVersion}` : ''}，点击查看更新内容并一键升级`
            }
          >
            <span className="relative inline-flex shrink-0">
              <ArrowUpCircle className={`w-3.5 h-3.5 ${updateBusy ? 'animate-pulse' : ''}`} />
              {hasUpdate && !updateBusy && (
                <span
                  className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full animate-pulse"
                  style={{ backgroundColor: 'var(--accent)' }}
                />
              )}
            </span>
            <span className="hidden lg:inline">
              {updateBusy
                ? '更新中...'
                : updateLatestVersion
                  ? `更新 v${updateLatestVersion.replace(/^v/i, '')}`
                  : '更新'}
            </span>
          </button>
        )}

        {(identity || yunxiaoProfiles.length > 0) && (
          <div className="relative" ref={profileMenuRef}>
            <button
              type="button"
              onClick={() => setProfileMenuOpen((v) => !v)}
              className="inline-flex h-7 items-center gap-1 sm:gap-1.5 px-0.5 sm:pl-1 sm:pr-1.5 rounded-md text-[12px] transition cursor-pointer hover:bg-[var(--surface-hover)]"
              style={{
                backgroundColor: profileMenuOpen ? 'var(--surface-hover)' : 'transparent',
                color: 'var(--ink-body)',
              }}
              title={`${identity?.user?.name || activeProfile?.name || '云效连接'} · ${activeProfile ? `当前主体: ${activeProfile.name}` : `凭证来源: ${identity?.tokenSource || '未连接'}`}（点击切换或新增公司云效主体）`}
            >
              <span
                className="w-5 h-5 rounded-md text-[10px] font-semibold leading-none whitespace-nowrap overflow-hidden flex items-center justify-center shrink-0"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                {userInitial}
              </span>
              <span className="font-medium hidden xl:inline max-w-[96px] truncate">
                {identity?.user?.name || activeProfile?.name || '未连接'}
              </span>
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  identity?.mode === 'live'
                    ? 'bg-emerald-500'
                    : identity?.mode === 'mock'
                      ? 'bg-amber-500'
                      : 'bg-rose-500'
                }`}
              />
              <ChevronDown className="hidden sm:block w-3 h-3 shrink-0" style={{ color: 'var(--ink-muted)' }} />
            </button>

            {profileMenuOpen && (
              <div className="absolute right-0 top-9 w-72 max-w-[calc(100vw-24px)] rounded-xl border border-[#E4E4E7] bg-white shadow-xl p-1.5 z-50 space-y-1">
                <div className="px-2.5 py-1.5 border-b border-[#F0F0F2]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#111113] truncate">
                      {identity?.user?.name || activeProfile?.name || '云效主体'}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                        identity?.mode === 'live'
                          ? 'bg-emerald-50 text-emerald-700'
                          : identity?.mode === 'mock'
                            ? 'bg-amber-50 text-amber-700'
                            : 'bg-rose-50 text-rose-700'
                      }`}
                    >
                      {identity?.mode === 'live'
                        ? '已连接云效'
                        : identity?.mode === 'mock'
                          ? '演示模式'
                          : '连接异常'}
                    </span>
                  </div>
                  <div className="text-[10.5px] text-[#71717A] truncate mt-0.5">
                    切换公司主体云效连接
                  </div>
                </div>

                {yunxiaoProfiles.length === 0 ? (
                  <div className="px-2.5 py-2 text-[11px] text-[#71717A]">
                    尚未配置公司云效主体，点击下方按钮添加。
                  </div>
                ) : (
                  <div className="max-h-56 overflow-y-auto space-y-0.5">
                    {yunxiaoProfiles.map((p) => {
                      const isCur = p.id === activeProfile?.id && identity?.mode === 'live';
                      return (
                        <button
                          key={p.id}
                          type="button"
                          disabled={switchingProfile}
                          onClick={() => void handleSelectProfile(p.id)}
                          className={`w-full text-left px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 transition cursor-pointer disabled:opacity-50 ${
                            isCur
                              ? 'bg-[#F4F4F5] text-[#111113]'
                              : 'hover:bg-[#FAFAFA] text-[#3F3F46]'
                          }`}
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <Building2
                              className={`w-3.5 h-3.5 shrink-0 ${
                                isCur ? 'text-[#111113]' : 'text-[#71717A]'
                              }`}
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-medium truncate">{p.name}</div>
                              <div className="text-[10px] font-mono text-[#71717A] truncate">
                                {p.has_token ? p.token_masked : '未配置 Token'}
                              </div>
                            </div>
                          </div>
                          {isCur && <Check className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="pt-1 border-t border-[#F0F0F2] space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setProfileMenuOpen(false);
                      onOpenSettings('yunxiao');
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg text-left text-[11.5px] font-medium text-[#2563EB] hover:bg-[#F4F4F5] flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>管理 / 新增其他公司主体...</span>
                  </button>
                  {onToggleTheme && (
                    <button
                      type="button"
                      onClick={() => {
                        onToggleTheme();
                        setProfileMenuOpen(false);
                      }}
                      className="md:hidden w-full px-2.5 py-1.5 rounded-lg text-left text-[11.5px] font-medium text-[#3F3F46] hover:bg-[#F4F4F5] flex items-center gap-1.5 transition cursor-pointer"
                    >
                      {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                      <span>{isDark ? '切换为浅色模式' : '切换为暗色模式'}</span>
                    </button>
                  )}
                  {onOpenHelp && (
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        onOpenHelp();
                      }}
                      className="md:hidden w-full px-2.5 py-1.5 rounded-lg text-left text-[11.5px] font-medium text-[#3F3F46] hover:bg-[#F4F4F5] flex items-center gap-1.5 transition cursor-pointer"
                    >
                      <BookOpen className="w-3.5 h-3.5" />
                      <span>使用说明与 Token 权限</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
});
