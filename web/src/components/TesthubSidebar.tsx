import { memo, useEffect, useMemo, useState, type RefObject } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FlaskConical,
  Folder,
  FolderOpen,
  Loader2,
  Search,
  X,
  XCircle,
} from 'lucide-react';
import type {
  RunRecord,
  YunxiaoTestDirectory,
  YunxiaoTestcaseSummary,
} from '../types';
import {
  formatCompactDate,
  formatItemTimestampsTooltip,
} from '../utils/timeFormat';

export type SidebarMode = 'projex' | 'testhub';

interface TesthubSidebarProps {
  active: boolean;
  selectedTestRepoId: string;
  directories: YunxiaoTestDirectory[];
  selectedDirectoryId: string;
  onSelectDirectory: (dirId: string) => void;
  items: YunxiaoTestcaseSummary[];
  total: number;
  page: number;
  perPage: number;
  loading: boolean;
  error: string;
  keyword: string;
  onKeywordChange: (v: string) => void;
  onlyMine: boolean;
  onOnlyMineChange: (v: boolean) => void;
  onPageChange: (page: number) => void;
  selectedWorkitemId: string;
  onSelectTestcase: (item: YunxiaoTestcaseSummary) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
}

interface DirNode {
  id: string;
  name: string;
  parentId: string | null;
  children: DirNode[];
}

function buildDirTree(dirs: YunxiaoTestDirectory[]): DirNode[] {
  const map = new Map<string, DirNode>();
  for (const d of dirs) {
    map.set(d.id, { id: d.id, name: d.name, parentId: d.parentId, children: [] });
  }
  const roots: DirNode[] = [];
  for (const node of map.values()) {
    if (node.parentId && map.has(node.parentId)) {
      map.get(node.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function priorityTone(priority: string): string {
  const p = (priority || '').toUpperCase();
  if (p === 'P0' || p === 'P1' || p.includes('高')) {
    return 'bg-rose-50 text-rose-700 border-rose-200';
  }
  if (p === 'P2' || p.includes('中')) {
    return 'bg-sky-50 text-sky-700 border-sky-200';
  }
  return 'bg-[#F4F4F5] text-[#52525B] border-[#E4E4E7]';
}

function verdictShortLabel(verdict?: string): string {
  if (verdict === 'pass') return '通过';
  if (verdict === 'fail') return '失败';
  if (verdict === 'blocked') return '阻塞';
  return '';
}

function renderRunBadge(latestRun?: RunRecord | null, latestTestRun?: RunRecord | null) {
  const effectiveTest = latestTestRun || latestRun;
  if (!latestRun && !effectiveTest) return null;

  // When a retest/new run is currently active, show "复测中 · 上次失败" if there was a prior verdict
  if (latestRun && (latestRun.status === 'running' || latestRun.status === 'queued')) {
    const prevLabel =
      effectiveTest && effectiveTest.id !== latestRun.id
        ? verdictShortLabel(effectiveTest.test_verdict)
        : '';
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[#2563EB]">
        <Loader2 className="w-2.5 h-2.5 animate-spin" />
        <span>{prevLabel ? `复测中 · 上次${prevLabel}` : 'AI 测试中'}</span>
      </span>
    );
  }
  if (effectiveTest?.test_verdict === 'pass') {
    return (
      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded bg-emerald-50 border border-emerald-200 text-[10px] font-semibold text-emerald-700">
        <CheckCircle2 className="w-2.5 h-2.5" />
        通过
      </span>
    );
  }
  if (effectiveTest?.test_verdict === 'fail') {
    return (
      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded bg-rose-50 border border-rose-200 text-[10px] font-semibold text-rose-700">
        <XCircle className="w-2.5 h-2.5" />
        失败
      </span>
    );
  }
  if (effectiveTest?.test_verdict === 'blocked') {
    return (
      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded bg-amber-50 border border-amber-200 text-[10px] font-semibold text-amber-800">
        <AlertTriangle className="w-2.5 h-2.5" />
        阻塞
      </span>
    );
  }
  const run = effectiveTest || latestRun!;
  if (run.status === 'waiting_review') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-700">
        <Clock className="w-2.5 h-2.5" />
        已出报告
      </span>
    );
  }
  if (run.status === 'completed') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-700">
        <CheckCircle2 className="w-2.5 h-2.5" />
        已完成
      </span>
    );
  }
  if (run.status === 'failed' || run.status === 'aborted') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-rose-600">
        <XCircle className="w-2.5 h-2.5" />
        {run.status === 'aborted' ? '已中止' : '异常'}
      </span>
    );
  }
  return null;
}

export const TesthubSidebar = memo(function TesthubSidebar({
  active,
  selectedTestRepoId,
  directories,
  selectedDirectoryId,
  onSelectDirectory,
  items,
  total,
  page,
  perPage,
  loading,
  error,
  keyword,
  onKeywordChange,
  onlyMine,
  onOnlyMineChange,
  onPageChange,
  selectedWorkitemId,
  onSelectTestcase,
  searchInputRef,
}: TesthubSidebarProps) {
  const [dirTreeOpen, setDirTreeOpen] = useState(false);
  const [dirFilter, setDirFilter] = useState('');
  const [expandedDirIds, setExpandedDirIds] = useState<Set<string>>(() => new Set());
  const [verdictFilter, setVerdictFilter] = useState<'all' | 'untested' | 'pass' | 'fail' | 'blocked'>('all');
  const [priorityFilter, setPriorityFilter] = useState<string>('all');
  const [labelFilter, setLabelFilter] = useState<string>('all');

  useEffect(() => {
    setDirFilter('');
    setExpandedDirIds(new Set());
    setVerdictFilter('all');
    setPriorityFilter('all');
    setLabelFilter('all');
  }, [selectedTestRepoId]);

  const availablePriorities = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      const p = (item.priority || '').trim();
      if (p && p !== '-') set.add(p);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [items]);

  const availableLabels = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      for (const lbl of item.labels || []) {
        if (lbl.name) set.add(lbl.name);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [items]);

  const hasClientFilters =
    verdictFilter !== 'all' || priorityFilter !== 'all' || labelFilter !== 'all';

  const visibleItems = useMemo(() => {
    if (!hasClientFilters) return items;
    return items.filter((item) => {
      if (verdictFilter !== 'all') {
        const v = (item.latestTestRun || item.latestRun)?.test_verdict || '';
        if (verdictFilter === 'untested') {
          if (v) return false;
        } else if (v !== verdictFilter) {
          return false;
        }
      }
      if (priorityFilter !== 'all' && (item.priority || '').trim() !== priorityFilter) {
        return false;
      }
      if (
        labelFilter !== 'all' &&
        !(item.labels || []).some((l) => l.name === labelFilter)
      ) {
        return false;
      }
      return true;
    });
  }, [items, hasClientFilters, verdictFilter, priorityFilter, labelFilter]);

  const dirTree = useMemo(() => buildDirTree(directories), [directories]);
  const rootDirId = dirTree[0]?.id || '';
  const selectedDirName = useMemo(() => {
    if (!selectedDirectoryId) return '全部用例';
    return directories.find((d) => d.id === selectedDirectoryId)?.name || '全部用例';
  }, [directories, selectedDirectoryId]);

  const filteredFlatDirs = useMemo(() => {
    if (directories.length <= 12) return null;
    const q = dirFilter.trim().toLowerCase();
    if (!q) return null;
    return directories.filter((d) => d.name.toLowerCase().includes(q)).slice(0, 60);
  }, [directories, dirFilter]);

  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, perPage)));

  const toggleExpandDir = (id: string) => {
    setExpandedDirIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderDirNode = (node: DirNode, depth: number) => {
    const hasChildren = node.children.length > 0;
    const isExpanded = depth === 0 || expandedDirIds.has(node.id);
    const isSelected =
      selectedDirectoryId === node.id || (!selectedDirectoryId && node.id === rootDirId);

    return (
      <div key={node.id}>
        <div
          className={`flex items-center gap-1 py-1 pr-2 rounded-md text-[11.5px] cursor-pointer transition ${
            isSelected
              ? 'bg-[#EFF6FF] text-[#1D4ED8] font-medium'
              : 'text-[#3F3F46] hover:bg-[#F4F4F5]'
          }`}
          style={{ paddingLeft: `${8 + depth * 12}px` }}
          onClick={() => {
            onSelectDirectory(node.id === rootDirId ? '' : node.id);
            setDirTreeOpen(false);
          }}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleExpandDir(node.id);
              }}
              className="p-0.5 -ml-1 rounded hover:bg-black/5 text-[#71717A] shrink-0 cursor-pointer"
              aria-label={isExpanded ? '折叠目录' : '展开目录'}
            >
              {isExpanded ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronRight className="w-3 h-3" />
              )}
            </button>
          ) : (
            <span className="w-4 shrink-0" />
          )}
          {isExpanded && hasChildren ? (
            <FolderOpen className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
          ) : (
            <Folder className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
          )}
          <span className="truncate flex-1">{node.name}</span>
        </div>
        {hasChildren && isExpanded && (
          <div>{node.children.map((child) => renderDirNode(child, depth + 1))}</div>
        )}
      </div>
    );
  };

  return (
    <div className={`flex-1 flex flex-col min-h-0 ${active ? '' : 'hidden'}`}>
      {/* Header + Search + Directory Controls */}
      <div
        className="px-2.5 pt-2.5 pb-2 space-y-2 shrink-0"
        style={{ borderBottom: '1px solid var(--line)' }}
      >
        <div className="flex items-center justify-between gap-2 px-0.5">
          <span
            className="text-[12px] font-semibold tracking-tight"
            style={{ color: 'var(--ink-primary)' }}
          >
            测试用例库
          </span>
          <span
            className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums"
            style={{ color: 'var(--ink-muted)' }}
          >
            {loading && items.length > 0 && <Loader2 className="w-3 h-3 animate-spin" />}
            <span>{total.toLocaleString()} 条</span>
          </span>
        </div>

        {/* Search Input */}
        <div className="relative">
          <Search
            className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--ink-muted)' }}
          />
          <input
            ref={searchInputRef}
            type="text"
            value={keyword}
            onChange={(e) => onKeywordChange(e.target.value)}
            placeholder="搜索标题或准确编号 (Ctrl+K)"
            className="w-full h-8 rounded-md pl-8 pr-6 text-[12.5px] wb-input"
          />
          {keyword && (
            <button
              type="button"
              onClick={() => {
                onKeywordChange('');
                searchInputRef?.current?.focus();
              }}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-[var(--surface-hover)] transition cursor-pointer"
              style={{ color: 'var(--ink-muted)' }}
              title="清空搜索"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* Directory Picker Toggle + Only Mine */}
        <div className="flex items-center justify-between gap-1.5 flex-wrap">
          <div className="flex items-center gap-1 min-w-0">
            <button
              type="button"
              onClick={() => setDirTreeOpen((v) => !v)}
              className="inline-flex h-6 items-center gap-1 px-2 rounded-md text-[11.5px] font-medium transition cursor-pointer max-w-[185px]"
              style={
                selectedDirectoryId || dirTreeOpen
                  ? {
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent)',
                      border: '1px solid var(--accent-border)',
                    }
                  : {
                      backgroundColor: 'var(--surface-editor)',
                      color: 'var(--ink-secondary)',
                      border: '1px solid var(--line)',
                    }
              }
              title={`按目录筛选（当前：${selectedDirName}）`}
            >
              <Folder className="w-3 h-3 shrink-0" />
              <span className="truncate">{selectedDirName}</span>
              <ChevronDown
                className={`w-3 h-3 shrink-0 transition-transform ${dirTreeOpen ? 'rotate-180' : ''}`}
              />
            </button>
            {selectedDirectoryId && (
              <button
                type="button"
                onClick={() => onSelectDirectory('')}
                className="h-6 w-5 inline-flex items-center justify-center rounded hover:bg-[var(--surface-hover)] cursor-pointer"
                style={{ color: 'var(--ink-muted)' }}
                title="重置为全部用例"
              >
                <X className="w-3 h-3" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onOnlyMineChange(!onlyMine)}
              title="仅显示负责人是我的测试用例"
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
              <span>我的用例</span>
            </button>
          </div>
        </div>

        {/* Verdict + Priority + Label Filters */}
        <div className="flex items-center gap-1 flex-wrap">
          <select
            value={verdictFilter}
            onChange={(e) =>
              setVerdictFilter(
                e.target.value as 'all' | 'untested' | 'pass' | 'fail' | 'blocked'
              )
            }
            aria-label="按实测结论筛选"
            className="h-6 rounded-md px-1.5 text-[11px] wb-input cursor-pointer"
            style={
              verdictFilter !== 'all'
                ? {
                    backgroundColor: 'var(--accent-soft)',
                    borderColor: 'var(--accent-border)',
                    color: 'var(--accent)',
                  }
                : undefined
            }
          >
            <option value="all">全部结论</option>
            <option value="fail">失败</option>
            <option value="pass">通过</option>
            <option value="blocked">阻塞</option>
            <option value="untested">未标注</option>
          </select>

          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
            aria-label="按优先级筛选"
            className="h-6 rounded-md px-1.5 text-[11px] wb-input cursor-pointer"
            style={
              priorityFilter !== 'all'
                ? {
                    backgroundColor: 'var(--accent-soft)',
                    borderColor: 'var(--accent-border)',
                    color: 'var(--accent)',
                  }
                : undefined
            }
          >
            <option value="all">优先级</option>
            {(availablePriorities.length > 0 ? availablePriorities : ['P0', 'P1', 'P2', 'P3']).map(
              (p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              )
            )}
          </select>

          {availableLabels.length > 0 && (
            <select
              value={labelFilter}
              onChange={(e) => setLabelFilter(e.target.value)}
              aria-label="按标签筛选"
              className="h-6 max-w-[92px] rounded-md px-1.5 text-[11px] wb-input cursor-pointer"
              style={
                labelFilter !== 'all'
                  ? {
                      backgroundColor: 'var(--accent-soft)',
                      borderColor: 'var(--accent-border)',
                      color: 'var(--accent)',
                    }
                  : undefined
              }
            >
              <option value="all">全部标签</option>
              {availableLabels.map((lbl) => (
                <option key={lbl} value={lbl}>
                  {lbl}
                </option>
              ))}
            </select>
          )}

          {hasClientFilters && (
            <button
              type="button"
              onClick={() => {
                setVerdictFilter('all');
                setPriorityFilter('all');
                setLabelFilter('all');
              }}
              className="h-6 px-1.5 rounded text-[10.5px] text-[#2563EB] hover:underline cursor-pointer"
            >
              清空
            </button>
          )}
        </div>

        {hasClientFilters && total > perPage && (
          <div className="text-[10.5px] text-[#71717A] px-0.5">
            当前页筛选命中 {visibleItems.length}/{items.length} 条（跨页时建议先选定模块目录）
          </div>
        )}

        {/* Collapsible Directory Tree */}
        {dirTreeOpen && (
          <div className="rounded-lg border border-[#E4E4E7] bg-white p-1.5 space-y-1.5">
            {directories.length > 12 && (
              <div className="relative">
                <Search className="w-3 h-3 text-[#71717A] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={dirFilter}
                  onChange={(e) => setDirFilter(e.target.value)}
                  placeholder="快速定位目录名..."
                  className="w-full h-6.5 bg-[#FAFAFA] border border-[#E4E4E7] rounded px-6 text-[11px] text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B]"
                />
                {dirFilter && (
                  <button
                    type="button"
                    onClick={() => setDirFilter('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[#71717A] hover:text-[#111113] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            )}
            <div className="max-h-56 overflow-y-auto space-y-0.5 pr-0.5">
              {filteredFlatDirs ? (
                filteredFlatDirs.length === 0 ? (
                  <div className="py-3 text-center text-[11px] text-[#71717A]">未匹配到目录</div>
                ) : (
                  filteredFlatDirs.map((d) => {
                    const isSelected = selectedDirectoryId === d.id;
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => {
                          onSelectDirectory(d.id === rootDirId ? '' : d.id);
                          setDirTreeOpen(false);
                        }}
                        className={`w-full flex items-center gap-1.5 px-2 py-1 rounded-md text-left text-[11.5px] cursor-pointer transition ${
                          isSelected
                            ? 'bg-[#EFF6FF] text-[#1D4ED8] font-medium'
                            : 'text-[#3F3F46] hover:bg-[#F4F4F5]'
                        }`}
                      >
                        <Folder className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
                        <span className="truncate">{d.name}</span>
                      </button>
                    );
                  })
                )
              ) : dirTree.length === 0 ? (
                <div className="py-3 text-center text-[11px] text-[#71717A]">暂无目录</div>
              ) : (
                dirTree.map((root) => renderDirNode(root, 0))
              )}
            </div>
          </div>
        )}
      </div>

      {/* Testcase List */}
      <div
        className={`flex-1 overflow-y-auto px-2 py-2 space-y-1 transition-opacity ${
          loading && items.length > 0 ? 'opacity-60' : ''
        }`}
      >
        {error ? (
          <div className="m-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700 leading-relaxed">
            {error}
          </div>
        ) : loading && items.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-xs text-[#71717A] gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-[#52525B]" />
            <span>正在加载云效测试用例...</span>
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 px-4 text-center text-xs text-[#71717A] gap-2">
            <FlaskConical className="w-5 h-5 text-[#A1A1AA]" />
            <span>当前条件下没有匹配的测试用例</span>
            {(keyword || selectedDirectoryId || onlyMine || hasClientFilters) && (
              <button
                type="button"
                onClick={() => {
                  onKeywordChange('');
                  onSelectDirectory('');
                  onOnlyMineChange(false);
                  setVerdictFilter('all');
                  setPriorityFilter('all');
                  setLabelFilter('all');
                }}
                className="text-[#2563EB] hover:underline cursor-pointer"
              >
                重置筛选条件
              </button>
            )}
          </div>
        ) : (
          visibleItems.map((item) => {
            const selected = item.workitemId === selectedWorkitemId;
            return (
              <button
                key={item.workitemId}
                type="button"
                onClick={() => onSelectTestcase(item)}
                className={`relative w-full text-left rounded-lg px-2.5 py-2 border transition cursor-pointer space-y-1 ${
                  selected
                    ? 'bg-white border-[#E4E4E7] shadow-xs'
                    : 'bg-transparent border-transparent hover:bg-white hover:border-[#E4E4E7]'
                }`}
              >
                {selected && (
                  <span
                    className="absolute left-0 top-2 bottom-2 w-[2.5px] rounded-r"
                    style={{ backgroundColor: 'var(--accent)' }}
                  />
                )}
                <div className="flex items-center justify-between gap-1.5 text-[10.5px]">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-mono font-semibold text-[#52525B] shrink-0">
                      {item.customCode}
                    </span>
                    {item.priority && item.priority !== '-' && (
                      <span
                        className={`px-1 py-0 rounded border text-[9.5px] font-medium shrink-0 ${priorityTone(item.priority)}`}
                      >
                        {item.priority}
                      </span>
                    )}
                    {item.labels.slice(0, 2).map((lbl) => (
                      <span
                        key={lbl.id || lbl.name}
                        className="px-1 py-0 rounded bg-[#F4F4F5] text-[#52525B] text-[9.5px] truncate max-w-[54px]"
                      >
                        {lbl.name}
                      </span>
                    ))}
                  </div>
                  {item.hasCachedContext && (
                    <span
                      className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
                      title="已填写人工测试补充说明"
                    />
                  )}
                </div>

                <div
                  className={`text-[13px] line-clamp-2 leading-[1.42] ${
                    selected ? 'font-semibold text-[#111113]' : 'font-medium text-[#27272A]'
                  }`}
                >
                  {item.subject}
                </div>

                <div className="flex items-center justify-between gap-2 text-[11px] text-[#71717A]">
                  <div className="flex items-center gap-1.5 truncate">
                    <span className="truncate">{item.assignedToName}</span>
                    {item.directoryName && (
                      <span className="text-[#A1A1AA] truncate max-w-[120px]" title={item.directoryName}>
                        · {item.directoryName}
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
          })
        )}
      </div>

      {/* Pagination Bar */}
      {total > perPage && (
        <div className="shrink-0 border-t border-[#E4E4E7] bg-white px-2.5 py-1.5 flex items-center justify-between text-[11px] text-[#52525B]">
          <button
            type="button"
            disabled={loading || page <= 1}
            onClick={() => onPageChange(page - 1)}
            className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-[#E4E4E7] hover:bg-[#F4F4F5] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            <ChevronLeft className="w-3 h-3" />
            <span>上一页</span>
          </button>
          <span className="font-mono text-[11px] tabular-nums">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            disabled={loading || page >= totalPages}
            onClick={() => onPageChange(page + 1)}
            className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-[#E4E4E7] hover:bg-[#F4F4F5] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            <span>下一页</span>
            <ChevronRight className="w-3 h-3" />
          </button>
        </div>
      )}
    </div>
  );
});
