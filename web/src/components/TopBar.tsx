import { memo, useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  Bell,
  BellOff,
  BookOpen,
  Building2,
  Check,
  ChevronDown,
  Layers,
  Link2,
  Moon,
  Plus,
  RefreshCw,
  Settings,
  Sun,
} from 'lucide-react';
import type {
  SafeYunxiaoProfile,
  ThemeMode,
  YunxiaoIdentity,
  YunxiaoProject,
  YunxiaoSprint,
} from '../types';

interface TopBarProps {
  identity: YunxiaoIdentity | null;
  yunxiaoProfiles: SafeYunxiaoProfile[];
  projects: YunxiaoProject[];
  sprints: YunxiaoSprint[];
  projectId: string;
  sprintId: string;
  loading: boolean;
  activeRunCount: number;
  waitingReviewCount: number;
  totalRunCount: number;
  repoCount: number;
  notificationsEnabled: boolean;
  notificationSupported: boolean;
  isDark: boolean;
  themeMode: ThemeMode;
  hasUpdate: boolean;
  updateBusy: boolean;
  updateLatestVersion?: string;
  onSwitchYunxiaoProfile: (profileId: string) => Promise<void>;
  onChangeProject: (projectId: string) => void;
  onChangeSprint: (sprintId: string) => void;
  onParseUrl: (url: string) => Promise<void>;
  onRefresh: () => void;
  onToggleNotifications: () => void;
  onToggleTheme: () => void;
  onOpenHelp: () => void;
  onOpenUpdateModal: () => void;
  onOpenRunsDrawer: () => void;
  onOpenSettings: (tab?: 'repos' | 'yunxiao' | 'ai') => void;
  onOpenNewLocalTask: () => void;
}

export const TopBar = memo(function TopBar({
  identity,
  yunxiaoProfiles,
  projects,
  sprints,
  projectId,
  sprintId,
  loading,
  activeRunCount,
  waitingReviewCount,
  totalRunCount,
  repoCount,
  notificationsEnabled,
  notificationSupported,
  isDark,
  themeMode,
  hasUpdate,
  updateBusy,
  updateLatestVersion,
  onSwitchYunxiaoProfile,
  onChangeProject,
  onChangeSprint,
  onParseUrl,
  onRefresh,
  onToggleNotifications,
  onToggleTheme,
  onOpenHelp,
  onOpenUpdateModal,
  onOpenRunsDrawer,
  onOpenSettings,
  onOpenNewLocalTask,
}: TopBarProps) {
  const [urlOpen, setUrlOpen] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [urlError, setUrlError] = useState('');
  const [parsing, setParsing] = useState(false);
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
    if (!urlInput.trim()) return;
    setParsing(true);
    setUrlError('');
    try {
      await onParseUrl(urlInput.trim());
      setUrlInput('');
      setUrlOpen(false);
    } catch (e) {
      setUrlError(e instanceof Error ? e.message : String(e));
    } finally {
      setParsing(false);
    }
  };

  const userInitial = identity?.user?.name?.trim().slice(-1) || 'U';

  return (
    <header className="h-12 shrink-0 bg-white/95 backdrop-blur-md border-b border-[#E5E7EB] px-4 flex items-center justify-between gap-3 relative z-30 select-none">
      {/* Left: JDIX-style Brand Wordmark + Pill Source Selector */}
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-[15px] font-black tracking-[-0.045em] text-[#052563] leading-none">
            CODEUP
          </span>
          <span className="h-3.5 w-px bg-[#E5E7EB]" />
          <span className="text-[12.5px] font-medium text-[#171717] tracking-[-0.01em] hidden sm:inline">
            AI Workbench
          </span>
        </div>

        {/* JDIX Rounded-Full Pill Selector for Company Entity, Project & Sprint */}
        <div className="flex items-center gap-0.5 rounded-full border border-[#EAECEF] bg-[#F4F5F7] p-0.5 min-w-0 ml-0.5">
          {yunxiaoProfiles.length > 1 && (
            <select
              value={activeProfile?.id || ''}
              disabled={switchingProfile || loading}
              onChange={(e) => void handleSelectProfile(e.target.value)}
              className="bg-[#EEF4FF] hover:bg-[#E1ECFF] rounded-full px-2.5 py-1 text-[11.5px] font-semibold text-[#052563] border border-[#DCE8FF] focus:outline-none max-w-[130px] truncate transition cursor-pointer disabled:opacity-50"
              title="切换公司云效主体"
            >
              {yunxiaoProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}

          <select
            value={projectId}
            onChange={(e) => onChangeProject(e.target.value)}
            className="bg-white hover:bg-white rounded-full px-2.5 py-1 text-[11.5px] font-medium text-[#052563] shadow-[0_1px_2px_rgba(15,23,42,0.05)] focus:outline-none max-w-[155px] truncate transition cursor-pointer"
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

          <select
            value={sprintId}
            onChange={(e) => onChangeSprint(e.target.value)}
            className="bg-transparent hover:bg-white/75 focus:bg-white rounded-full px-2.5 py-1 text-[11.5px] font-medium text-[#52525B] hover:text-[#171717] focus:outline-none max-w-[165px] truncate transition cursor-pointer"
            title="选择云效迭代"
          >
            <option value="">全部迭代</option>
            {sprints.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>

        {/* Subtle Utility Actions */}
        <div className="flex items-center gap-1">
          <div className="relative" ref={urlMenuRef}>
            <button
              type="button"
              onClick={() => {
                setUrlOpen((v) => !v);
                setUrlError('');
              }}
              className={`inline-flex h-7 items-center gap-1.5 px-2.5 rounded-full border text-[11.5px] font-medium transition cursor-pointer ${
                urlOpen
                  ? 'border-[#0757F3] bg-[#EEF4FF] text-[#052563]'
                  : 'border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[#52525B] hover:text-[#171717]'
              }`}
              title="粘贴云效迭代或工作项链接快速定位"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span className="hidden md:inline">粘贴链接</span>
            </button>

            {urlOpen && (
              <div className="absolute left-0 top-9 w-96 rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_16px_44px_-8px_rgba(15,23,42,0.14)] p-4 z-50">
                <div className="text-xs font-semibold text-[#171717] mb-2">
                  粘贴云效迭代或任务页面 URL
                </div>
                <input
                  type="text"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleParse();
                    if (e.key === 'Escape') setUrlOpen(false);
                  }}
                  placeholder="https://devops.aliyun.com/projex/project/.../sprint/..."
                  className="w-full bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-3 py-2 text-xs text-[#171717] focus:outline-none focus:border-[#0757F3] focus:bg-white transition"
                  autoFocus
                />
                {urlError && <div className="text-[11px] text-rose-600 mt-1.5">{urlError}</div>}
                <div className="flex justify-end gap-2 mt-3">
                  <button
                    type="button"
                    onClick={() => setUrlOpen(false)}
                    className="px-3 py-1.5 rounded-lg text-xs text-[#52525B] hover:text-[#171717] hover:bg-[#F4F5F7] cursor-pointer transition"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={parsing || !urlInput.trim()}
                    onClick={() => void handleParse()}
                    className="btn-jdix-primary px-3.5 py-1.5 text-xs"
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
            disabled={loading}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[#52525B] hover:text-[#171717] disabled:opacity-40 transition cursor-pointer"
            title="刷新云效任务列表"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-[#0757F3]' : ''}`} />
          </button>
        </div>
      </div>

      {/* Right: JDIX Rounded-Full Status & Utility Pills */}
      <div className="flex items-center gap-1.5 shrink-0">
        {/* Runs Center Pill */}
        <button
          type="button"
          onClick={onOpenRunsDrawer}
          className={`inline-flex h-7 items-center gap-1.5 px-2.5 rounded-full border text-[11.5px] font-medium transition cursor-pointer ${
            activeRunCount > 0
              ? 'border-[#DCE8FF] bg-[#EEF4FF] text-[#052563] hover:bg-[#E1ECFF]'
              : waitingReviewCount > 0
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100/70'
                : 'border-[#E5E7EB] bg-[#F8FAFC] text-[#52525B] hover:bg-[#F1F5F9] hover:text-[#171717]'
          }`}
          title="打开全局运行中心：查看所有并行/历史任务、一键跳转与批量清理 Worktree"
        >
          {activeRunCount > 0 ? (
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#0757F3] opacity-65" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-[#0757F3]" />
            </span>
          ) : waitingReviewCount > 0 ? (
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
          ) : (
            <Layers className="w-3.5 h-3.5 text-[#71717A]" />
          )}
          <span className="tabular-nums">
            {activeRunCount > 0
              ? `${activeRunCount} 运行中`
              : waitingReviewCount > 0
                ? `${waitingReviewCount} 待验收`
                : '运行中心'}
          </span>
          {activeRunCount === 0 && waitingReviewCount === 0 && totalRunCount > 0 && (
            <span className="text-[11px] font-mono text-[#71717A] tabular-nums">
              {totalRunCount}
            </span>
          )}
        </button>

        {repoCount === 0 && (
          <button
            type="button"
            onClick={() => onOpenSettings('repos')}
            className="inline-flex h-7 items-center gap-1 px-2.5 rounded-full border border-amber-300/85 bg-amber-50/90 text-amber-800 hover:bg-amber-100/80 text-[11.5px] font-medium transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>绑定仓库</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenNewLocalTask}
          className="inline-flex h-7 items-center gap-1 px-2.5 rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[11.5px] text-[#52525B] hover:text-[#171717] font-medium transition cursor-pointer"
          title="新建本地自定义任务"
        >
          <Plus className="w-3.5 h-3.5" />
          <span className="hidden lg:inline">本地任务</span>
        </button>

        {notificationSupported && (
          <button
            type="button"
            onClick={onToggleNotifications}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-full border transition cursor-pointer ${
              notificationsEnabled
                ? 'border-[#DCE8FF] bg-[#EEF4FF] text-[#052563]'
                : 'border-[#E5E7EB] bg-[#F8FAFC] text-[#71717A] hover:text-[#171717] hover:bg-[#F1F5F9]'
            }`}
            title={
              notificationsEnabled
                ? '已开启浏览器桌面通知（AI 规划/编码完成或报错时自动提醒）'
                : '点击开启浏览器桌面通知（AI 后台执行完成时自动弹窗提醒）'
            }
          >
            {notificationsEnabled ? (
              <Bell className="w-3.5 h-3.5" />
            ) : (
              <BellOff className="w-3.5 h-3.5" />
            )}
          </button>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          className={`inline-flex h-7 w-7 items-center justify-center rounded-full border transition cursor-pointer ${
            isDark
              ? 'border-[#DCE8FF] bg-[#EEF4FF] text-amber-400 hover:bg-[#E1ECFF]'
              : 'border-[#E5E7EB] bg-[#F8FAFC] text-[#52525B] hover:text-[#171717] hover:bg-[#F1F5F9]'
          }`}
          title={
            isDark
              ? `当前暗色模式${themeMode === 'system' ? '（跟随系统）' : ''} · 点击切换为浅色模式`
              : `当前浅色模式${themeMode === 'system' ? '（跟随系统）' : ''} · 点击切换为暗色模式`
          }
          aria-label={isDark ? '切换为浅色模式' : '切换为暗色模式'}
        >
          {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
        </button>

        {(hasUpdate || updateBusy) && (
          <button
            type="button"
            onClick={onOpenUpdateModal}
            className="inline-flex h-7 items-center gap-1.5 px-2.5 rounded-full border border-[#DCE8FF] bg-[#EEF4FF] hover:bg-[#E1ECFF] text-[11.5px] font-semibold text-[#052563] transition cursor-pointer"
            title={
              updateBusy
                ? '正在更新工作台，点击查看进度'
                : `发现新版本${updateLatestVersion ? ` v${updateLatestVersion}` : ''}，点击查看更新内容并一键升级`
            }
          >
            <ArrowUpCircle className={`w-3.5 h-3.5 text-[#0757F3] ${updateBusy ? 'animate-pulse' : ''}`} />
            <span className="hidden lg:inline">{updateBusy ? '更新中...' : '有新版本'}</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenHelp}
          className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[#52525B] hover:text-[#171717] transition cursor-pointer"
          title="使用说明与配置手册（含云效 Token 获取与权限清单）"
          aria-label="打开使用说明与配置手册"
        >
          <BookOpen className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={() => onOpenSettings('repos')}
          className="inline-flex h-7 items-center gap-1.5 px-2.5 rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[11.5px] text-[#52525B] hover:text-[#171717] font-medium transition cursor-pointer"
          title="打开工作台设置"
        >
          <Settings className="w-3.5 h-3.5" />
          <span className="hidden md:inline">设置</span>
        </button>

        {(identity || yunxiaoProfiles.length > 0) && (
          <div className="relative" ref={profileMenuRef}>
            <button
              type="button"
              onClick={() => setProfileMenuOpen((v) => !v)}
              className={`inline-flex h-7 items-center gap-1.5 pl-0.5 pr-2 rounded-full border text-[11.5px] transition cursor-pointer ${
                profileMenuOpen
                  ? 'border-[#0757F3] bg-[#EEF4FF] text-[#052563]'
                  : 'border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[#3F3F46]'
              }`}
              title={`${identity?.user?.name || activeProfile?.name || '云效连接'} · ${activeProfile ? `当前主体: ${activeProfile.name}` : `凭证来源: ${identity?.tokenSource || '未连接'}`}（点击切换或新增公司云效主体）`}
            >
              <span className="w-5 h-5 rounded-full bg-[#EEF4FF] text-[#052563] text-[10px] font-semibold flex items-center justify-center shrink-0">
                {userInitial}
              </span>
              <span className="font-medium hidden xl:inline max-w-[96px] truncate">
                {activeProfile && (yunxiaoProfiles.length > 1 || !identity)
                  ? activeProfile.name
                  : identity?.user?.name || '未连接'}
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
              <ChevronDown className="w-3 h-3 text-[#94A3B8] shrink-0" />
            </button>

            {profileMenuOpen && (
              <div className="absolute right-0 top-9 w-72 rounded-2xl border border-[#E5E7EB] bg-white shadow-[0_16px_44px_-8px_rgba(15,23,42,0.16)] p-2 z-50 space-y-1.5">
                <div className="px-2.5 py-1.5 border-b border-[#F1F5F9]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#171717] truncate">
                      {identity?.user?.name || activeProfile?.name || '云效主体'}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium ${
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
                          className={`w-full text-left px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 transition cursor-pointer disabled:opacity-50 ${
                            isCur
                              ? 'bg-[#EEF4FF] text-[#052563]'
                              : 'hover:bg-[#F8FAFC] text-[#3F3F46]'
                          }`}
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <Building2
                              className={`w-3.5 h-3.5 shrink-0 ${
                                isCur ? 'text-[#0757F3]' : 'text-[#94A3B8]'
                              }`}
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-medium truncate">{p.name}</div>
                              <div className="text-[10px] font-mono text-[#94A3B8] truncate">
                                {p.has_token ? p.token_masked : '未配置 Token'}
                              </div>
                            </div>
                          </div>
                          {isCur && <Check className="w-3.5 h-3.5 text-[#0757F3] shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="pt-1 border-t border-[#F1F5F9]">
                  <button
                    type="button"
                    onClick={() => {
                      setProfileMenuOpen(false);
                      onOpenSettings('yunxiao');
                    }}
                    className="w-full px-2.5 py-1.5 rounded-xl text-left text-[11.5px] font-medium text-[#0757F3] hover:bg-[#EEF4FF] flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>管理 / 新增其他公司主体...</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
});
