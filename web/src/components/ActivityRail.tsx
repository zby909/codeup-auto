import { memo } from 'react';
import {
  Activity,
  BookOpen,
  FlaskConical,
  Layers,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Sun,
} from 'lucide-react';
import type { ThemeMode } from '../types';
import type { SidebarMode } from './TesthubSidebar';

interface ActivityRailProps {
  sidebarMode: SidebarMode;
  sidebarCollapsed: boolean;
  activeRunCount: number;
  waitingReviewCount: number;
  needsSetupDot: boolean;
  isDark: boolean;
  themeMode: ThemeMode;
  onSelectMode: (mode: SidebarMode) => void;
  onToggleSidebar: () => void;
  onOpenRunsDrawer: () => void;
  onToggleTheme: () => void;
  onOpenHelp: () => void;
  onOpenSettings: (tab?: 'repos' | 'yunxiao' | 'ai') => void;
}

export const ActivityRail = memo(function ActivityRail({
  sidebarMode,
  sidebarCollapsed,
  activeRunCount,
  waitingReviewCount,
  needsSetupDot,
  isDark,
  themeMode,
  onSelectMode,
  onToggleSidebar,
  onOpenRunsDrawer,
  onToggleTheme,
  onOpenHelp,
  onOpenSettings,
}: ActivityRailProps) {
  const handleModeClick = (mode: SidebarMode) => {
    if (sidebarMode === mode) {
      onToggleSidebar();
      return;
    }
    onSelectMode(mode);
    if (sidebarCollapsed) {
      onToggleSidebar();
    }
  };

  const navBtnBase =
    'relative w-9 h-9 rounded-lg flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--rail-indicator)]';

  return (
    <nav
      aria-label="主功能导航轨"
      className="hidden md:flex w-12 shrink-0 h-full flex-col items-center justify-between py-2.5 select-none z-20"
      style={{
        backgroundColor: 'var(--rail)',
        borderRight: '1px solid var(--rail-border)',
      }}
    >
      {/* Top Primary Work Modes */}
      <div className="flex flex-col items-center gap-1.5">
        <button
          type="button"
          onClick={() => handleModeClick('projex')}
          aria-label="研发工作项"
          aria-pressed={sidebarMode === 'projex' && !sidebarCollapsed}
          title={
            sidebarMode === 'projex'
              ? sidebarCollapsed
                ? '研发工作项（点击展开列表 · Ctrl+B）'
                : '研发工作项（点击收起列表 · Ctrl+B）'
              : '切换到研发工作项'
          }
          className={`${navBtnBase} ${
            sidebarMode === 'projex'
              ? 'bg-[var(--rail-active)] text-[var(--rail-ink-active)]'
              : 'text-[var(--rail-ink)] hover:text-[var(--rail-ink-active)] hover:bg-[var(--rail-hover)]'
          }`}
        >
          {sidebarMode === 'projex' && (
            <span
              className="absolute -left-[6px] top-2 bottom-2 w-[3px] rounded-r-full"
              style={{ backgroundColor: 'var(--rail-indicator)' }}
            />
          )}
          <Layers className="w-[18px] h-[18px]" />
        </button>

        <button
          type="button"
          onClick={() => handleModeClick('testhub')}
          aria-label="测试用例库"
          aria-pressed={sidebarMode === 'testhub' && !sidebarCollapsed}
          title={
            sidebarMode === 'testhub'
              ? sidebarCollapsed
                ? '测试用例库（点击展开列表 · Ctrl+B）'
                : '测试用例库（点击收起列表 · Ctrl+B）'
              : '切换到测试用例库'
          }
          className={`${navBtnBase} ${
            sidebarMode === 'testhub'
              ? 'bg-[var(--rail-active)] text-[var(--rail-ink-active)]'
              : 'text-[var(--rail-ink)] hover:text-[var(--rail-ink-active)] hover:bg-[var(--rail-hover)]'
          }`}
        >
          {sidebarMode === 'testhub' && (
            <span
              className="absolute -left-[6px] top-2 bottom-2 w-[3px] rounded-r-full"
              style={{ backgroundColor: 'var(--rail-indicator)' }}
            />
          )}
          <FlaskConical className="w-[18px] h-[18px]" />
        </button>

        <div className="w-5 h-px my-1" style={{ backgroundColor: 'var(--rail-border)' }} />

        <button
          type="button"
          onClick={onOpenRunsDrawer}
          aria-label="全局运行中心"
          title={`打开全局运行中心${activeRunCount > 0 ? `（${activeRunCount} 运行中）` : waitingReviewCount > 0 ? `（${waitingReviewCount} 待验收）` : ''}`}
          className={`${navBtnBase} hover:bg-[var(--rail-hover)] hover:text-[var(--rail-ink-active)]`}
          style={{
            color:
              activeRunCount > 0 || waitingReviewCount > 0
                ? 'var(--rail-ink-active)'
                : 'var(--rail-ink)',
          }}
        >
          <Activity className="w-[18px] h-[18px]" />
          {activeRunCount > 0 ? (
            <span
              className="absolute top-1 right-1 min-w-[14px] h-[14px] px-0.5 rounded-full text-[9px] font-mono font-bold flex items-center justify-center leading-none"
              style={{ backgroundColor: 'var(--running)', color: 'var(--primary-on)' }}
            >
              {activeRunCount > 9 ? '9+' : activeRunCount}
            </span>
          ) : waitingReviewCount > 0 ? (
            <span
              className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full"
              style={{ backgroundColor: 'var(--success)' }}
            />
          ) : null}
        </button>
      </div>

      {/* Bottom Utility Controls */}
      <div className="flex flex-col items-center gap-1.5">
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label={sidebarCollapsed ? '展开资源栏' : '收起资源栏'}
          title={sidebarCollapsed ? '展开左侧列表栏 (Ctrl+B)' : '收起左侧列表栏 (Ctrl+B)'}
          className={`${navBtnBase} text-[var(--rail-ink)] hover:text-[var(--rail-ink-active)] hover:bg-[var(--rail-hover)]`}
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen className="w-[17px] h-[17px]" />
          ) : (
            <PanelLeftClose className="w-[17px] h-[17px]" />
          )}
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={isDark ? '切换为浅色模式' : '切换为暗色模式'}
          title={
            isDark
              ? `当前暗色模式${themeMode === 'system' ? '（跟随系统）' : ''} · 点击切换为浅色`
              : `当前浅色模式${themeMode === 'system' ? '（跟随系统）' : ''} · 点击切换为暗色`
          }
          className={`${navBtnBase} text-[var(--rail-ink)] hover:text-[var(--rail-ink-active)] hover:bg-[var(--rail-hover)]`}
        >
          {isDark ? <Sun className="w-[17px] h-[17px]" /> : <Moon className="w-[17px] h-[17px]" />}
        </button>

        <button
          type="button"
          onClick={onOpenHelp}
          aria-label="使用说明与配置手册"
          title="使用说明与配置手册（含云效 Token 获取与权限清单）"
          className={`${navBtnBase} text-[var(--rail-ink)] hover:text-[var(--rail-ink-active)] hover:bg-[var(--rail-hover)]`}
        >
          <BookOpen className="w-[17px] h-[17px]" />
        </button>

        <button
          type="button"
          onClick={() => onOpenSettings('repos')}
          aria-label="打开工作台设置"
          title="工作台设置（仓库、云效主体、AI 引擎与快捷指令）"
          className={`${navBtnBase} text-[var(--rail-ink)] hover:text-[var(--rail-ink-active)] hover:bg-[var(--rail-hover)]`}
        >
          <Settings className="w-[17px] h-[17px]" />
          {needsSetupDot && (
            <span
              className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full"
              style={{ backgroundColor: 'var(--warning)' }}
            />
          )}
        </button>
      </div>
    </nav>
  );
});

interface MobileBottomNavProps {
  sidebarMode: SidebarMode;
  activeRunCount: number;
  waitingReviewCount: number;
  needsSetupDot: boolean;
  hasUpdate?: boolean;
  onSelectMode: (mode: SidebarMode) => void;
  onOpenRunsDrawer: () => void;
  onOpenSettings: () => void;
}

export const MobileBottomNav = memo(function MobileBottomNav({
  sidebarMode,
  activeRunCount,
  waitingReviewCount,
  needsSetupDot,
  hasUpdate = false,
  onSelectMode,
  onOpenRunsDrawer,
  onOpenSettings,
}: MobileBottomNavProps) {
  const itemCls =
    'relative flex-1 flex flex-col items-center justify-center gap-0.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer active:scale-95';

  return (
    <nav
      aria-label="移动端底部导航"
      data-testid="mobile-bottom-nav"
      className="md:hidden shrink-0 flex items-stretch select-none pb-safe z-20"
      style={{
        backgroundColor: 'var(--surface-editor)',
        borderTop: '1px solid var(--line)',
      }}
    >
      <button
        type="button"
        onClick={() => onSelectMode('projex')}
        className={itemCls}
        style={{
          color: sidebarMode === 'projex' ? 'var(--accent)' : 'var(--ink-muted)',
        }}
      >
        <Layers className="w-[18px] h-[18px]" />
        <span>工作项</span>
      </button>

      <button
        type="button"
        onClick={() => onSelectMode('testhub')}
        className={itemCls}
        style={{
          color: sidebarMode === 'testhub' ? 'var(--accent)' : 'var(--ink-muted)',
        }}
      >
        <FlaskConical className="w-[18px] h-[18px]" />
        <span>用例库</span>
      </button>

      <button
        type="button"
        onClick={onOpenRunsDrawer}
        className={itemCls}
        style={{
          color:
            activeRunCount > 0
              ? 'var(--running)'
              : waitingReviewCount > 0
                ? 'var(--success)'
                : 'var(--ink-muted)',
        }}
      >
        <span className="relative inline-flex">
          <Activity className="w-[18px] h-[18px]" />
          {activeRunCount > 0 ? (
            <span
              className="absolute -top-1 -right-2 min-w-[14px] h-[14px] px-0.5 rounded-full text-[9px] font-mono font-bold flex items-center justify-center leading-none"
              style={{ backgroundColor: 'var(--running)', color: 'var(--primary-on)' }}
            >
              {activeRunCount > 9 ? '9+' : activeRunCount}
            </span>
          ) : waitingReviewCount > 0 ? (
            <span
              className="absolute -top-1 -right-2 min-w-[14px] h-[14px] px-0.5 rounded-full text-[9px] font-mono font-bold flex items-center justify-center leading-none"
              style={{ backgroundColor: 'var(--success)', color: 'var(--primary-on)' }}
            >
              {waitingReviewCount > 9 ? '9+' : waitingReviewCount}
            </span>
          ) : null}
        </span>
        <span>运行</span>
      </button>

      <button
        type="button"
        onClick={onOpenSettings}
        className={itemCls}
        style={{ color: 'var(--ink-muted)' }}
      >
        <span className="relative inline-flex">
          <Settings className="w-[18px] h-[18px]" />
          {(hasUpdate || needsSetupDot) && (
            <span
              className={`absolute -top-0.5 -right-1 w-2 h-2 rounded-full ${
                hasUpdate ? 'animate-pulse' : ''
              }`}
              style={{ backgroundColor: hasUpdate ? 'var(--accent)' : 'var(--warning)' }}
            />
          )}
        </span>
        <span>设置</span>
      </button>
    </nav>
  );
});
