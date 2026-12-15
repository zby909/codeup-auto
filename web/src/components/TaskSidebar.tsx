import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bug,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardList,
  FlaskConical,
  Layers,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type { RepoRecord, RunRecord, WorkitemSummary } from '../types';
import type { SidebarMode } from './TesthubSidebar';

interface TaskSidebarProps {
  sidebarMode?: SidebarMode;
  onSidebarModeChange?: (mode: SidebarMode) => void;
  items: WorkitemSummary[];
  repos: RepoRecord[];
  selectedId: string | null;
  width: number;
  collapsed: boolean;
  isResizing: boolean;
  loading: boolean;
  search: string;
  onlyMine: boolean;
  hideClosed: boolean;
  categoryFilter: string;
  statusFilters: string[];
  onSearchChange: (v: string) => void;
  onOnlyMineChange: (v: boolean) => void;
  onHideClosedChange: (v: boolean) => void;
  onCategoryChange: (v: string) => void;
  onStatusFiltersChange: (v: string[]) => void;
  onSelect: (id: string) => void;
  onToggleCollapse: () => void;
  onStartResize: (e: React.MouseEvent) => void;
  onResetWidth: () => void;
}

const CLOSED_KEYWORDS = ['已关闭', '暂不修复', '已完成', 'Closed', "Won't Fix"];

function isClosedStatus(name: string): boolean {
  return CLOSED_KEYWORDS.some((k) => name.includes(k));
}

function getStatusColor(name: string): string {
  if (name.includes('处理中') || name.includes('开发中')) {
    return 'bg-[#EFF6FF] text-[#2563EB]';
  }
  if (name.includes('测试') || name.includes('验证')) {
    return 'bg-emerald-50 text-emerald-700';
  }
  if (name.includes('已修复')) {
    return 'bg-amber-50 text-amber-800';
  }
  if (name.includes('关闭') || name.includes('完成')) {
    return 'bg-[#F4F4F5] text-[#71717A]';
  }
  return 'bg-[#F4F4F5] text-[#52525B]';
}

function renderRunBadge(run: RunRecord | null | undefined) {
  if (!run) return null;
  if (run.status === 'running') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#EFF6FF] text-[#2563EB] text-[10px] font-medium shrink-0">
        <Loader2 className="w-2.5 h-2.5 animate-spin" />
        {run.mode === 'plan' ? '规划中' : '编码中'}
      </span>
    );
  }
  if (run.status === 'waiting_review') {
    return run.mode === 'plan' ? (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 text-[10px] font-medium shrink-0">
        <Sparkles className="w-2.5 h-2.5" />
        方案待确认
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px] font-medium shrink-0">
        <Sparkles className="w-2.5 h-2.5" />
        Diff 待验收
      </span>
    );
  }
  if (run.status === 'completed') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px] font-medium shrink-0">
        <CheckCircle2 className="w-2.5 h-2.5" />
        已交付
      </span>
    );
  }
  if (run.status === 'failed') {
    return (
      <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 text-[10px] font-medium shrink-0">
        执行失败
      </span>
    );
  }
  if (run.status === 'aborted') {
    return (
      <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 text-[10px] font-medium shrink-0">
        已中止
      </span>
    );
  }
  return null;
}

export const TaskSidebar = memo(function TaskSidebar({
  sidebarMode = 'projex',
  onSidebarModeChange,
  items,
  repos,
  selectedId,
  width,
  collapsed,
  isResizing,
  loading,
  search,
  onlyMine,
  hideClosed,
  categoryFilter,
  statusFilters,
  onSearchChange,
  onOnlyMineChange,
  onHideClosedChange,
  onCategoryChange,
  onStatusFiltersChange,
  onSelect,
  onToggleCollapse,
  onStartResize,
  onResetWidth,
}: TaskSidebarProps) {
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [onlyActiveRuns, setOnlyActiveRuns] = useState(false);
  const statusMenuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Listen for Ctrl+K / Cmd+K focus-search event dispatched by App
  useEffect(() => {
    const onFocusSearch = () => {
      setTimeout(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }, 30);
    };
    window.addEventListener('codeup:focus-search', onFocusSearch);
    return () => window.removeEventListener('codeup:focus-search', onFocusSearch);
  }, []);

  useEffect(() => {
    if (!statusMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (statusMenuRef.current && !statusMenuRef.current.contains(e.target as Node)) {
        setStatusMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setStatusMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [statusMenuOpen]);

  const baseMatched = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (onlyMine && !item.isMine) return false;
      if (categoryFilter !== 'ALL') {
        if (categoryFilter === 'Bug' && item.category !== 'Bug' && !item.workitemTypeName.includes('缺陷')) return false;
        if (categoryFilter === 'Req' && item.category !== 'Req' && !item.workitemTypeName.includes('需求')) return false;
        if (categoryFilter === 'Task' && item.category !== 'Task' && !item.workitemTypeName.includes('任务')) return false;
      }
      if (q) {
        const hay = `${item.serialNumber} ${item.subject} ${item.assignedToName} ${item.creatorName} ${item.verifierName || ''} ${(item.participantNames || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, search, onlyMine, categoryFilter]);

  const statusOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const i of items) {
      if (i.statusName && !counts.has(i.statusName)) {
        counts.set(i.statusName, 0);
      }
    }
    for (const i of baseMatched) {
      if (i.statusName) {
        counts.set(i.statusName, (counts.get(i.statusName) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count, closed: isClosedStatus(name) }))
      .sort((a, b) => {
        if (a.closed !== b.closed) return a.closed ? 1 : -1;
        return b.count - a.count;
      });
  }, [items, baseMatched]);

  const activeStatusFilters = useMemo(() => {
    const validNames = new Set(statusOptions.map((s) => s.name));
    return statusFilters.filter((st) => validNames.has(st));
  }, [statusFilters, statusOptions]);

  const activeRunItemCount = useMemo(
    () =>
      items.filter(
        (item) =>
          item.latestRun?.status === 'running' || item.latestRun?.status === 'waiting_review'
      ).length,
    [items]
  );

  const filtered = useMemo(() => {
    let list = baseMatched;
    if (activeStatusFilters.length > 0) {
      const allowed = new Set(activeStatusFilters);
      list = list.filter((item) => allowed.has(item.statusName));
    } else if (hideClosed && !onlyActiveRuns) {
      list = list.filter((item) => !isClosedStatus(item.statusName));
    }
    if (onlyActiveRuns) {
      list = list.filter(
        (item) =>
          item.latestRun?.status === 'running' || item.latestRun?.status === 'waiting_review'
      );
    }
    return list;
  }, [baseMatched, activeStatusFilters, hideClosed, onlyActiveRuns]);

  const toggleStatus = (name: string) => {
    if (activeStatusFilters.includes(name)) {
      onStatusFiltersChange(activeStatusFilters.filter((s) => s !== name));
    } else {
      onStatusFiltersChange([...activeStatusFilters, name]);
    }
  };

  if (collapsed) {
    return (
      <aside className="w-11 shrink-0 bg-[#FAFAFA] border-r border-[#E4E4E7] flex flex-col items-center py-3 gap-2.5 h-full select-none">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
          title="展开左侧任务栏 (Ctrl+B)"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>
        {onSidebarModeChange && (
          <>
            <div className="w-5 h-px bg-[#E4E4E7]" />
            <button
              type="button"
              onClick={onToggleCollapse}
              className="p-1.5 rounded-md bg-white border border-[#E4E4E7] text-[#111113] shadow-xs cursor-pointer"
              title="当前：研发工作项（点击展开）"
            >
              <Layers className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                onSidebarModeChange('testhub');
                onToggleCollapse();
              }}
              className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
              title="切换并展开「测试用例库」"
            >
              <FlaskConical className="w-3.5 h-3.5" />
            </button>
          </>
        )}
        <div className="px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[10px] font-mono font-semibold text-[#52525B] tabular-nums">
          {filtered.length}
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="text-[11px] text-[#71717A] hover:text-[#111113] tracking-widest cursor-pointer font-medium"
          style={{ writingMode: 'vertical-rl' }}
          title="点击展开任务列表"
        >
          迭代任务
        </button>
      </aside>
    );
  }

  return (
    <aside
      style={{ width }}
      className="relative shrink-0 bg-[#FAFAFA] border-r border-[#E4E4E7] flex flex-col h-full"
    >
      {/* Crisp Minimal Filter Zone */}
      <div className="p-2.5 pb-2 border-b border-[#E4E4E7] space-y-2 shrink-0">
        {onSidebarModeChange && (
          <div className="flex items-center gap-1.5">
            <div className="flex-1 inline-flex items-center rounded-md border border-[#E4E4E7] bg-[#F4F4F5] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => onSidebarModeChange('projex')}
                className={`flex-1 inline-flex items-center justify-center gap-1 py-1 rounded-[4px] transition cursor-pointer ${
                  sidebarMode === 'projex'
                    ? 'bg-white text-[#111113] font-semibold shadow-xs'
                    : 'text-[#52525B] hover:text-[#111113]'
                }`}
              >
                <Layers className="w-3 h-3" />
                <span>研发工作项</span>
              </button>
              <button
                type="button"
                onClick={() => onSidebarModeChange('testhub')}
                className={`flex-1 inline-flex items-center justify-center gap-1 py-1 rounded-[4px] transition cursor-pointer ${
                  sidebarMode === 'testhub'
                    ? 'bg-white text-[#111113] font-semibold shadow-xs'
                    : 'text-[#52525B] hover:text-[#111113]'
                }`}
              >
                <FlaskConical className="w-3 h-3" />
                <span>测试用例库</span>
              </button>
            </div>
            <button
              type="button"
              onClick={onToggleCollapse}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition shrink-0 cursor-pointer"
              title="收起左侧任务栏 (Ctrl+B)"
            >
              <PanelLeftClose className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1 min-w-0">
            <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="搜索编号、标题、负责人... (Ctrl+K)"
              className="w-full h-7.5 bg-white border border-[#E4E4E7] focus:border-[#18181B] rounded-md pl-8 pr-6 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none transition"
            />
            {search && (
              <button
                type="button"
                onClick={() => {
                  onSearchChange('');
                  searchInputRef.current?.focus();
                }}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
                title="清空搜索词"
                aria-label="清空搜索词"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          {!onSidebarModeChange && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="h-7.5 w-7.5 inline-flex items-center justify-center rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition shrink-0 cursor-pointer"
              title="收起左侧任务栏 (Ctrl+B)"
            >
              <PanelLeftClose className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center justify-between gap-1.5 flex-wrap">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onOnlyMineChange(!onlyMine)}
              title="仅显示我是负责人、参与者或验证者的工作项"
              className={`inline-flex h-6 items-center gap-1 px-2 rounded-md text-[11px] font-medium transition cursor-pointer ${
                onlyMine
                  ? 'bg-[#F4F4F5] text-[#111113] border border-[#D4D4D8]'
                  : 'text-[#52525B] hover:bg-[#F4F4F5] hover:text-[#111113] border border-transparent'
              }`}
            >
              {onlyMine && <span className="w-1.5 h-1.5 rounded-full bg-[#2563EB]" />}
              <span>与我相关</span>
            </button>
            <button
              type="button"
              onClick={() => onHideClosedChange(!hideClosed)}
              className={`inline-flex h-6 items-center px-2 rounded-md text-[11px] font-medium transition cursor-pointer ${
                hideClosed && activeStatusFilters.length === 0 && !onlyActiveRuns
                  ? 'bg-[#F4F4F5] text-[#111113] border border-[#D4D4D8]'
                  : 'text-[#71717A] hover:bg-[#F4F4F5] hover:text-[#111113] border border-transparent'
              }`}
              title={
                activeStatusFilters.length > 0
                  ? '当前已按多选状态精准筛选；清空多选状态后将恢复生效'
                  : '隐藏已关闭/已完成状态的工作项'
              }
            >
              隐藏已关闭
            </button>
            <button
              type="button"
              onClick={() => setOnlyActiveRuns((v) => !v)}
              className={`inline-flex h-6 items-center gap-1 px-2 rounded-md text-[11px] font-medium transition cursor-pointer ${
                onlyActiveRuns
                  ? 'border border-emerald-300 bg-emerald-50 text-emerald-700'
                  : 'text-[#52525B] hover:bg-[#F4F4F5] hover:text-[#111113] border border-transparent'
              }`}
              title="仅显示 AI 正在运行中或待验收的任务"
            >
              <span>活跃</span>
              {activeRunItemCount > 0 && (
                <span
                  className={`px-1 rounded text-[10px] font-mono tabular-nums ${
                    onlyActiveRuns
                      ? 'bg-emerald-600 text-white'
                      : 'bg-[#EFF6FF] text-[#2563EB]'
                  }`}
                >
                  {activeRunItemCount}
                </span>
              )}
            </button>
          </div>

          <span className="text-[11px] text-[#71717A] font-mono tabular-nums">
            {filtered.length}/{items.length}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex h-7 items-center rounded-md border border-[#E4E4E7] bg-[#F4F4F5] p-0.5 text-[11px] shrink-0">
            {[
              { id: 'ALL', label: '全部' },
              { id: 'Req', label: '需求' },
              { id: 'Bug', label: '缺陷' },
              { id: 'Task', label: '任务' },
            ].map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => onCategoryChange(c.id)}
                className={`h-full px-2 rounded-[4px] transition cursor-pointer ${
                  categoryFilter === c.id
                    ? 'bg-white text-[#111113] font-medium shadow-xs'
                    : 'text-[#52525B] hover:text-[#111113]'
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>

          {/* Multi-Select Yunxiao Status Filter */}
          <div ref={statusMenuRef} className="relative flex-1 min-w-0">
            <div
              className={`w-full h-7 flex items-center rounded-md border transition ${
                activeStatusFilters.length > 0
                  ? 'border-[#BFDBFE] bg-[#EFF6FF] text-[#2563EB] font-medium'
                  : 'border-[#E4E4E7] bg-white hover:border-[#D4D4D8] text-[#52525B]'
              }`}
            >
              <button
                type="button"
                onClick={() => setStatusMenuOpen((v) => !v)}
                className="flex-1 min-w-0 h-full flex items-center justify-between gap-1 pl-2 pr-1.5 text-[11px] cursor-pointer"
                title={
                  activeStatusFilters.length > 0
                    ? `已选状态：${activeStatusFilters.join('、')}`
                    : '点击多选云效任务状态'
                }
              >
                <span className="truncate">
                  {activeStatusFilters.length === 0
                    ? '全部状态'
                    : activeStatusFilters.length === 1
                      ? activeStatusFilters[0]
                      : `状态 (${activeStatusFilters.length})`}
                </span>
                <ChevronDown
                  className={`w-3 h-3 text-[#71717A] shrink-0 transition-transform ${
                    statusMenuOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
              {activeStatusFilters.length > 0 && (
                <button
                  type="button"
                  onClick={() => onStatusFiltersChange([])}
                  className="mr-1 p-0.5 rounded hover:bg-white/80 text-[#2563EB] cursor-pointer shrink-0"
                  title="清空状态筛选"
                  aria-label="清空状态筛选"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            {statusMenuOpen && (
              <div className="absolute right-0 top-full mt-1.5 w-60 rounded-xl border border-[#E4E4E7] bg-white shadow-xl z-40 overflow-hidden">
                <div className="px-3 py-2 border-b border-[#F0F0F2] flex items-center justify-between bg-[#FAFAFA]">
                  <span className="text-[11px] font-semibold text-[#111113]">
                    任务状态（多选）
                  </span>
                  <div className="flex items-center gap-2 text-[10.5px]">
                    <button
                      type="button"
                      onClick={() =>
                        onStatusFiltersChange(
                          statusOptions.filter((s) => !s.closed).map((s) => s.name)
                        )
                      }
                      className="text-[#2563EB] hover:underline cursor-pointer"
                    >
                      仅未关闭
                    </button>
                    {activeStatusFilters.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onStatusFiltersChange([])}
                        className="text-[#71717A] hover:text-rose-600 cursor-pointer"
                      >
                        清空
                      </button>
                    )}
                  </div>
                </div>

                <div className="max-h-64 overflow-y-auto p-1 space-y-0.5">
                  {statusOptions.length === 0 ? (
                    <div className="px-2 py-3 text-center text-[11px] text-[#71717A]">
                      暂无状态选项
                    </div>
                  ) : (
                    statusOptions.map((st) => {
                      const checked = activeStatusFilters.includes(st.name);
                      return (
                        <button
                          key={st.name}
                          type="button"
                          onClick={() => toggleStatus(st.name)}
                          className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-left transition cursor-pointer ${
                            checked ? 'bg-[#F4F4F5]' : 'hover:bg-[#FAFAFA]'
                          }`}
                        >
                          <span className="inline-flex items-center gap-2 min-w-0">
                            <span
                              className={`w-3.5 h-3.5 rounded-[4px] border flex items-center justify-center shrink-0 transition ${
                                checked
                                  ? 'animate-pop-spring bg-[#2563EB] border-[#2563EB] text-white'
                                  : 'bg-white border-[#D4D4D8]'
                              }`}
                            >
                              {checked && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium truncate ${getStatusColor(
                                st.name
                              )}`}
                            >
                              {st.name}
                            </span>
                          </span>
                          <span className="text-[10.5px] font-mono text-[#71717A] tabular-nums shrink-0">
                            {st.count}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Selected multi-status tags */}
        {activeStatusFilters.length > 0 && (
          <div className="flex items-center gap-1 flex-wrap pt-0.5">
            {activeStatusFilters.map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => toggleStatus(st)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#EFF6FF] text-[10px] font-medium text-[#2563EB] hover:bg-[#EFF6FF] cursor-pointer transition"
                title={`点击移除「${st}」筛选`}
              >
                <span>{st}</span>
                <X className="w-2.5 h-2.5 opacity-75" />
              </button>
            ))}
            {activeStatusFilters.length > 1 && (
              <button
                type="button"
                onClick={() => onStatusFiltersChange([])}
                className="text-[10px] text-[#71717A] hover:text-[#111113] px-1 cursor-pointer"
              >
                清除
              </button>
            )}
          </div>
        )}
      </div>

      {/* Crisp Flat Task List */}
      <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
        {loading && items.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-[#71717A] gap-2 text-xs">
            <Loader2 className="w-4 h-4 animate-spin text-[#2563EB]" />
            <span>正在拉取迭代工作项...</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 px-6 text-center text-[#71717A] gap-2 text-xs">
            <div>当前筛选条件下没有匹配的任务</div>
            <div className="flex items-center gap-3">
              {activeStatusFilters.length > 0 && (
                <button
                  type="button"
                  onClick={() => onStatusFiltersChange([])}
                  className="text-[#2563EB] hover:underline font-medium cursor-pointer"
                >
                  清空状态筛选
                </button>
              )}
              {onlyMine && (
                <button
                  type="button"
                  onClick={() => onOnlyMineChange(false)}
                  className="text-[#111113] hover:underline font-medium cursor-pointer"
                >
                  查看全部任务
                </button>
              )}
            </div>
          </div>
        ) : (
          filtered.map((item) => {
            const selected = item.id === selectedId;
            const isBug = item.category === 'Bug' || item.workitemTypeName.includes('缺陷');
            const isReq = item.category === 'Req' || item.workitemTypeName.includes('需求');
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelect(item.id)}
                className={`relative w-full text-left px-2.5 py-2 rounded-lg border transition-colors flex flex-col gap-1 cursor-pointer ${
                  selected
                    ? 'bg-white border-[#E4E4E7] shadow-xs'
                    : 'bg-transparent border-transparent hover:bg-[#F4F4F5]/80'
                }`}
              >
                {selected && (
                  <span className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r bg-[#2563EB]" />
                )}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {isBug ? (
                      <Bug className="w-3 h-3 text-rose-500 shrink-0" />
                    ) : isReq ? (
                      <ClipboardList className="w-3 h-3 text-[#2563EB] shrink-0" />
                    ) : (
                      <Wrench className="w-3 h-3 text-[#71717A] shrink-0" />
                    )}
                    <span
                      className={`font-mono text-[11px] shrink-0 ${
                        selected ? 'text-[#111113] font-semibold' : 'text-[#71717A] font-medium'
                      }`}
                    >
                      {item.serialNumber}
                    </span>
                    {item.isLocal && (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px] font-medium">
                        本地
                      </span>
                    )}
                  </div>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 ${getStatusColor(
                      item.statusName
                    )}`}
                  >
                    {item.statusName}
                  </span>
                </div>

                <div
                  className={`text-[12.5px] line-clamp-2 leading-[1.45] ${
                    selected ? 'font-semibold text-[#111113]' : 'font-medium text-[#27272A]'
                  }`}
                >
                  {item.subject}
                </div>

                <div className="flex items-center justify-between gap-2 text-[11px] text-[#71717A]">
                  <div className="flex items-center gap-1.5 truncate">
                    <span className={item.isMine ? 'text-[#3F3F46] font-medium' : ''}>
                      {item.assignedToName}
                    </span>
                    {item.priority && item.priority !== '-' && (
                      <span className="text-[#A1A1AA]">· {item.priority}</span>
                    )}
                    {item.verifierName && (
                      <span
                        className="text-emerald-700/90 truncate max-w-[92px]"
                        title={`验证人 / 测试负责：${item.verifierName}`}
                      >
                        · 验: {item.verifierName}
                      </span>
                    )}
                    {item.cachedRepoId && (
                      <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#52525B] text-[10px] font-mono truncate max-w-[128px]">
                        {repos.find((r) => r.id === item.cachedRepoId)?.name || '已绑仓'}
                      </span>
                    )}
                  </div>
                  {renderRunBadge(item.latestRun)}
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Subtle Draggable Resizer */}
      <div
        role="separator"
        aria-orientation="vertical"
        onMouseDown={onStartResize}
        onDoubleClick={onResetWidth}
        title="左右拖动调整任务栏宽度（双击恢复默认）"
        className={`absolute top-0 right-0 bottom-0 w-1.5 translate-x-1/2 z-10 cursor-col-resize transition-colors ${
          isResizing ? 'bg-[#2563EB]/45' : 'hover:bg-[#2563EB]/20 bg-transparent'
        }`}
      />
    </aside>
  );
});
