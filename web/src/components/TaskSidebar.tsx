import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bug,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Loader2,
  Pin,
  Plus,
  Search,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { SCRATCH_REPO_ID, type RepoRecord, type RunRecord, type WorkitemSummary } from '../types';
import { groupSidebarTasks, isClosedStatus } from '../utils/localTasks';
import {
  formatCompactDate,
  formatItemTimestampsTooltip,
} from '../utils/timeFormat';

interface TaskSidebarProps {
  active: boolean;
  items: WorkitemSummary[];
  repos: RepoRecord[];
  selectedId: string | null;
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
  localCollapsed: boolean;
  onLocalCollapsedChange: (value: boolean) => void;
  onlyActiveRuns: boolean;
  onOnlyActiveRunsChange: (value: boolean) => void;
  onNewLocalTask: () => void;
  onTogglePin: (item: WorkitemSummary) => void;
  busyTaskIds: string[];
}

function getStatusColor(name: string): string {
  if (name.includes('处理中') || name.includes('开发中')) {
    return 'bg-[#EFF6FF] text-[#2563EB]';
  }
  if (name.includes('测试') || name.includes('验证') || name === '待验收') {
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

function renderRunBadge(run: RunRecord | null | undefined, latestTestRun?: RunRecord | null) {
  if (!run) return null;
  const isScratch = run.repo_id === SCRATCH_REPO_ID;
  if (run.status === 'running') {
    const runningLabel =
      run.mode === 'plan'
        ? isScratch
          ? '分析中'
          : '规划中'
        : isScratch
          ? '实测中'
          : '编码中';
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#EFF6FF] text-[#2563EB] text-[10px] font-medium shrink-0">
        <Loader2 className="w-2.5 h-2.5 animate-spin" />
        {runningLabel}
      </span>
    );
  }
  const verdict = run.test_verdict || (isScratch ? latestTestRun?.test_verdict : '');
  if (run.status === 'waiting_review') {
    if (run.mode === 'plan') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 text-[10px] font-medium shrink-0">
          <Sparkles className="w-2.5 h-2.5" />
          {isScratch ? '分析待确认' : '方案待确认'}
        </span>
      );
    }
    if (verdict === 'fail') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 text-[10px] font-medium shrink-0">
          <XCircle className="w-2.5 h-2.5" />
          实测失败
        </span>
      );
    }
    if (verdict === 'pass') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px] font-medium shrink-0">
          <CheckCircle2 className="w-2.5 h-2.5" />
          实测通过
        </span>
      );
    }
    if (verdict === 'blocked') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 text-[10px] font-medium shrink-0">
          <AlertTriangle className="w-2.5 h-2.5" />
          实测阻塞
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px] font-medium shrink-0">
        <Sparkles className="w-2.5 h-2.5" />
        {isScratch ? '实测待确认' : 'Diff 待验收'}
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
  active,
  items,
  repos,
  selectedId,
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
  localCollapsed,
  onLocalCollapsedChange,
  onlyActiveRuns,
  onOnlyActiveRunsChange,
  onNewLocalTask,
  onTogglePin,
  busyTaskIds,
}: TaskSidebarProps) {
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [searchCollapsed, setSearchCollapsed] = useState(false);
  const selectedLocalRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selectedLocalRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);
  useEffect(() => setSearchCollapsed(false), [search]);
  const statusMenuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Listen for Ctrl+K / Cmd+K focus-search event dispatched by App (only when active)
  useEffect(() => {
    if (!active) return;
    const onFocusSearch = () => {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener('codeup:focus-search', onFocusSearch);
    return () => window.removeEventListener('codeup:focus-search', onFocusSearch);
  }, [active]);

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

  const { localItems, visibleLocal, visibleCloud, running, reviewing } = useMemo(
    () => groupSidebarTasks(items, filtered), [items, filtered]
  );
  const totalLocalCount = localItems.length;
  const searchingLocal = Boolean(search.trim() && visibleLocal.length);
  const collapsed = searchingLocal ? searchCollapsed : localCollapsed;
  const highlightGroup = collapsed && localItems.some((item) => item.id === selectedId);
  const displayed = collapsed ? visibleCloud : [...visibleLocal, ...visibleCloud];

  const toggleStatus = (name: string) => {
    if (activeStatusFilters.includes(name)) {
      onStatusFiltersChange(activeStatusFilters.filter((s) => s !== name));
    } else {
      onStatusFiltersChange([...activeStatusFilters, name]);
    }
  };

  return (
    <div className={`task-sidebar flex-1 flex flex-col min-h-0 min-w-0 ${active ? '' : 'hidden'}`}>
      {/* Crisp Header + Filter Zone */}
      <div
        className="px-2.5 pt-2.5 pb-2 space-y-2 shrink-0"
        style={{ borderBottom: '1px solid var(--line)' }}
      >
        <div className="flex items-center justify-between gap-2 px-0.5">
          <span
            className="text-[12px] font-semibold tracking-tight"
            style={{ color: 'var(--ink-primary)' }}
          >
            研发工作项
          </span>
          <span
            className="text-[11px] font-mono tabular-nums"
            style={{ color: 'var(--ink-muted)' }}
          >
            {filtered.length}/{items.length}
          </span>
        </div>

        <div className="relative">
          <Search
            className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--ink-muted)' }}
          />
          <input
            ref={searchInputRef}
            type="text"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索编号、标题、负责人... (Ctrl+K)"
            className="w-full h-8 rounded-md pl-8 pr-6 text-[12.5px] wb-input"
          />
          {search && (
            <button
              type="button"
              onClick={() => {
                onSearchChange('');
                searchInputRef.current?.focus();
              }}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-[var(--surface-hover)] transition cursor-pointer"
              style={{ color: 'var(--ink-muted)' }}
              title="清空搜索词"
              aria-label="清空搜索词"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        <div className="flex items-center justify-between gap-1.5 flex-wrap">
          <div className="flex items-center gap-1 whitespace-nowrap task-filter-buttons">
            <button
              type="button"
              aria-pressed={onlyMine}
              onClick={() => onOnlyMineChange(!onlyMine)}
              title="仅显示我是负责人、参与者或验证者的工作项"
              className="inline-flex h-6 items-center gap-1 px-2 rounded-md text-[11.5px] font-medium transition cursor-pointer"
              style={
                onlyMine
                  ? {
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent)',
                      border: '1px solid var(--accent-border)',
                    }
                  : {
                      color: 'var(--ink-secondary)',
                      border: '1px solid transparent',
                    }
              }
            >
              {onlyMine && (
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{ backgroundColor: 'var(--accent)' }}
                />
              )}
              <span>与我相关</span>
            </button>
            <button
              type="button"
              aria-pressed={hideClosed}
              onClick={() => onHideClosedChange(!hideClosed)}
              className="inline-flex h-6 items-center px-2 rounded-md text-[11.5px] font-medium transition cursor-pointer"
              style={
                hideClosed && activeStatusFilters.length === 0 && !onlyActiveRuns
                  ? {
                      backgroundColor: 'var(--surface-editor)',
                      color: 'var(--ink-primary)',
                      border: '1px solid var(--line)',
                    }
                  : {
                      color: 'var(--ink-muted)',
                      border: '1px solid transparent',
                    }
              }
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
              aria-pressed={onlyActiveRuns}
              onClick={() => onOnlyActiveRunsChange(!onlyActiveRuns)}
              className="inline-flex h-6 items-center gap-1 px-2 rounded-md text-[11.5px] font-medium transition cursor-pointer"
              style={
                onlyActiveRuns
                  ? {
                      backgroundColor: 'var(--success-soft)',
                      color: 'var(--success)',
                      border: '1px solid var(--success-border)',
                    }
                  : {
                      color: 'var(--ink-secondary)',
                      border: '1px solid transparent',
                    }
              }
              title="仅显示 AI 正在运行中或待验收的任务"
            >
              <span>活跃</span>
              {activeRunItemCount > 0 && (
                <span
                  className="px-1 rounded text-[10px] font-mono tabular-nums"
                  style={
                    onlyActiveRuns
                      ? { backgroundColor: 'var(--success)', color: 'var(--accent-on)' }
                      : { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
                  }
                >
                  {activeRunItemCount}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="task-filter-buttons flex h-7 items-center rounded-md border border-[#E4E4E7] bg-[#F4F4F5] p-0.5 text-[11px] shrink-0">
            {[
              { id: 'ALL', label: '全部' },
              { id: 'Req', label: '需求' },
              { id: 'Bug', label: '缺陷' },
              { id: 'Task', label: '任务' },
            ].map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={categoryFilter === c.id}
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
                aria-expanded={statusMenuOpen}
                aria-haspopup="listbox"
                onClick={() => setStatusMenuOpen((v) => !v)}
                className="flex-1 min-w-0 h-full flex items-center justify-between gap-1 pl-2 pr-1.5 text-[11px] cursor-pointer"
                title={
                  activeStatusFilters.length > 0
                    ? `已选状态：${activeStatusFilters.join('、')}`
                    : '点击多选工作项状态'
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
              <div className="absolute right-0 top-full mt-1.5 w-60 max-w-[calc(100cqw-20px)] rounded-xl border border-[#E4E4E7] bg-white shadow-xl z-40 overflow-hidden">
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

                <div role="listbox" aria-label="工作项状态" aria-multiselectable="true" className="max-h-64 overflow-y-auto p-1 space-y-0.5">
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
                          role="option"
                          aria-selected={checked}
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
                                  ? 'animate-pop-spring bg-[var(--accent)] border-[var(--accent)] text-[var(--accent-on)]'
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
        {totalLocalCount > 0 && (
          <div className={`local-task-group ${highlightGroup ? 'is-selected' : ''}`}>
            <button type="button" aria-expanded={!collapsed}
              onClick={() => searchingLocal ? setSearchCollapsed(!collapsed) : onLocalCollapsedChange(!collapsed)}
              className="flex-1 min-w-0 flex items-center flex-wrap gap-x-1 gap-y-0.5 px-1.5 py-1.5 cursor-pointer rounded-md hover:bg-[var(--surface-hover)]">
              <span className="inline-flex items-center gap-1 font-semibold text-[12px]">
                {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                本地工作项
                <span className="rounded px-1 bg-[var(--surface-subtle)] text-[var(--ink-muted)] font-mono text-[10.5px]">
                  {visibleLocal.length === totalLocalCount ? totalLocalCount : `${visibleLocal.length}/${totalLocalCount}`}
                </span>
              </span>
              {collapsed && (running > 0 || reviewing > 0) && (
                <span className="inline-flex items-center gap-1 text-[10px] font-medium tabular-nums">
                  {running > 0 && <span className="rounded px-1 bg-[var(--running-soft)] text-[var(--running)]">{running} 运行中</span>}
                  {reviewing > 0 && <span className="rounded px-1 bg-[var(--success-soft)] text-[var(--success)]">{reviewing} 待验收</span>}
                </span>
              )}
            </button>
            <button type="button" title="新建本地任务" aria-label="新建本地任务"
              className="shrink-0 p-1.5 rounded-md cursor-pointer hover:bg-[var(--surface-hover)] hover:text-[var(--accent)]"
              onClick={(e) => { e.stopPropagation(); onNewLocalTask(); }}>
              <Plus size={15} />
            </button>
          </div>
        )}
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
          displayed.map((item) => {
            const selected = item.id === selectedId;
            const isBug = item.category === 'Bug' || item.workitemTypeName.includes('缺陷');
            const isReq = item.category === 'Req' || item.workitemTypeName.includes('需求');
            const card = (
              <button
                ref={selected && item.isLocal ? selectedLocalRef : undefined}
                type="button"
                onClick={() => onSelect(item.id)}
                className={`relative w-full text-left px-2.5 py-2 rounded-lg border transition-colors flex flex-col gap-1 cursor-pointer ${
                  selected
                    ? 'bg-white border-[#E4E4E7] shadow-xs'
                    : 'bg-transparent border-transparent hover:bg-[#F4F4F5]/80'
                }`}
              >
                {selected && (
                  <span
                    className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r"
                    style={{ backgroundColor: 'var(--accent)' }}
                  />
                )}
                <div className={`flex items-center justify-between gap-1 min-w-0 ${item.isLocal ? 'pr-7' : ''}`}>
                  <div className="flex items-center gap-1.5 min-w-0">
                    {isBug ? (
                      <Bug className="w-3 h-3 text-rose-500 shrink-0" />
                    ) : isReq ? (
                      <ClipboardList className="w-3 h-3 text-[#2563EB] shrink-0" />
                    ) : (
                      <Wrench className="w-3 h-3 text-[#71717A] shrink-0" />
                    )}
                    <span
                      className={`font-mono text-[11px] truncate ${
                        selected ? 'text-[#111113] font-semibold' : 'text-[#71717A] font-medium'
                      }`}
                    >
                      {item.serialNumber}
                    </span>
                  </div>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 max-w-[48%] truncate ${getStatusColor(
                      item.statusName
                    )}`}
                  >
                    {item.statusName}
                  </span>
                </div>

                <div
                  className={`text-[13px] line-clamp-2 [overflow-wrap:anywhere] leading-[1.42] ${
                    selected ? 'font-semibold text-[#111113]' : 'font-medium text-[#27272A]'
                  }`}
                >
                  {item.subject}
                </div>

                <div className="flex items-center justify-between gap-2 text-[11px] text-[#71717A]">
                  <div className="flex items-center gap-1.5 truncate">
                    <span className={`truncate ${item.isMine ? 'text-[#3F3F46] font-medium' : ''}`}>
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
                        {item.cachedRepoId === SCRATCH_REPO_ID
                          ? '独立沙盒'
                          : repos.find((r) => r.id === item.cachedRepoId)?.name || '已绑仓'}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {renderRunBadge(item.latestRun, item.latestTestRun) ||
                      ((item.updatedAt > 0 || item.createdAt > 0) && (
                        <span
                          className="text-[10.5px] font-mono tabular-nums text-[#71717A]"
                          title={formatItemTimestampsTooltip(item.createdAt, item.updatedAt)}
                        >
                          {formatCompactDate(item.updatedAt || item.createdAt)}
                        </span>
                      ))}
                  </div>
                </div>
              </button>
            );
            return (
              <div key={item.id}>
                {totalLocalCount > 0 && item === visibleCloud[0] && (
                  <div className="mt-1.5 border-t border-[var(--line)] px-2 py-1.5 text-[11px] font-medium text-[var(--ink-muted)]">
                    云效工作项 · {visibleCloud.length}
                  </div>
                )}
                <div className="relative group">
                  {card}
                  {item.isLocal && (
                    <button type="button" aria-pressed={!!item.isPinned}
                      title={item.isPinned ? '取消置顶' : '置顶'} aria-label={item.isPinned ? '取消置顶' : '置顶'}
                      disabled={busyTaskIds.includes(item.id)}
                      onClick={(e) => { e.stopPropagation(); onTogglePin(item); }}
                      className="local-task-pin absolute top-1.5 right-1.5 p-1.5 rounded-md cursor-pointer hover:bg-[var(--surface-hover)] disabled:cursor-wait">
                      <Pin size={12} fill={item.isPinned ? 'currentColor' : 'none'} />
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});
