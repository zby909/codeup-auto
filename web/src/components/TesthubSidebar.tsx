import { useEffect, useMemo, useState, type RefObject } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FlaskConical,
  Folder,
  FolderOpen,
  Layers,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  X,
  XCircle,
} from 'lucide-react';
import type {
  RunRecord,
  YunxiaoTestDirectory,
  YunxiaoTestRepo,
  YunxiaoTestcaseSummary,
} from '../types';

export type SidebarMode = 'projex' | 'testhub';

interface TesthubSidebarProps {
  width: number;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onResizeStart: (e: React.MouseEvent) => void;
  sidebarMode: SidebarMode;
  onSidebarModeChange: (mode: SidebarMode) => void;
  testRepos: YunxiaoTestRepo[];
  selectedTestRepoId: string;
  onSelectTestRepo: (repoId: string) => void;
  directories: YunxiaoTestDirectory[];
  selectedDirectoryId: string;
  onSelectDirectory: (dirId: string) => void;
  items: YunxiaoTestcaseSummary[];
  total: number;
  page: number;
  perPage: number;
  loading: boolean;
  loadingRepos: boolean;
  error: string;
  keyword: string;
  onKeywordChange: (v: string) => void;
  onlyMine: boolean;
  onOnlyMineChange: (v: boolean) => void;
  onPageChange: (page: number) => void;
  onRefresh: () => void;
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

function renderRunBadge(run?: RunRecord | null) {
  if (!run) return null;
  if (run.status === 'running' || run.status === 'queued') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[#2563EB]">
        <Loader2 className="w-2.5 h-2.5 animate-spin" />
        AI 测试中
      </span>
    );
  }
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
        {run.status === 'aborted' ? '已中止' : '失败'}
      </span>
    );
  }
  return null;
}

export function TesthubSidebar({
  width,
  collapsed,
  onToggleCollapse,
  onResizeStart,
  sidebarMode,
  onSidebarModeChange,
  testRepos,
  selectedTestRepoId,
  onSelectTestRepo,
  directories,
  selectedDirectoryId,
  onSelectDirectory,
  items,
  total,
  page,
  perPage,
  loading,
  loadingRepos,
  error,
  keyword,
  onKeywordChange,
  onlyMine,
  onOnlyMineChange,
  onPageChange,
  onRefresh,
  selectedWorkitemId,
  onSelectTestcase,
  searchInputRef,
}: TesthubSidebarProps) {
  const [dirTreeOpen, setDirTreeOpen] = useState(false);
  const [dirFilter, setDirFilter] = useState('');
  const [expandedDirIds, setExpandedDirIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setDirFilter('');
    setExpandedDirIds(new Set());
  }, [selectedTestRepoId]);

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

  if (collapsed) {
    return (
      <aside className="w-11 shrink-0 bg-[#FAFAFA] border-r border-[#E4E4E7] flex flex-col items-center py-2.5 gap-3">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
          title="展开左侧用例栏 (Ctrl+B)"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>
        <div className="px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[10px] font-mono font-semibold text-[#52525B] tabular-nums">
          {total > 999 ? '999+' : total}
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="text-[11px] text-[#71717A] hover:text-[#111113] tracking-widest cursor-pointer font-medium"
          style={{ writingMode: 'vertical-rl' }}
          title="点击展开测试用例库"
        >
          测试用例
        </button>
      </aside>
    );
  }

  return (
    <aside
      style={{ width }}
      className="relative shrink-0 bg-[#FAFAFA] border-r border-[#E4E4E7] flex flex-col h-full"
    >
      {/* Top Mode Switcher + Controls */}
      <div className="p-2.5 pb-2 border-b border-[#E4E4E7] space-y-2 shrink-0">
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
            title="收起左侧栏 (Ctrl+B)"
          >
            <PanelLeftClose className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* TestRepo Selector */}
        <div className="flex items-center gap-1.5">
          <select
            value={selectedTestRepoId}
            onChange={(e) => onSelectTestRepo(e.target.value)}
            disabled={loadingRepos || testRepos.length === 0}
            className="flex-1 min-w-0 h-7.5 bg-white border border-[#E4E4E7] focus:border-[#18181B] rounded-md px-2 text-xs font-medium text-[#111113] focus:outline-none truncate cursor-pointer"
            title="选择云效测试用例库"
          >
            {testRepos.length === 0 ? (
              <option value="">{loadingRepos ? '加载用例库...' : '未找到可用用例库'}</option>
            ) : (
              testRepos.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.name}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading || loadingRepos}
            className="h-7.5 w-7.5 inline-flex items-center justify-center rounded-md border border-[#E4E4E7] bg-white text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition shrink-0 cursor-pointer disabled:opacity-50"
            title="刷新当前用例列表与目录"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* Search Input */}
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="text"
            value={keyword}
            onChange={(e) => onKeywordChange(e.target.value)}
            placeholder="搜索标题或准确编号（如 JSTC-4230）"
            className="w-full h-7.5 bg-white border border-[#E4E4E7] focus:border-[#18181B] rounded-md pl-8 pr-6 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none transition"
          />
          {keyword && (
            <button
              type="button"
              onClick={() => {
                onKeywordChange('');
                searchInputRef?.current?.focus();
              }}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
              title="清空搜索"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* Directory Picker Toggle + Only Mine + Count */}
        <div className="flex items-center justify-between gap-1.5 flex-wrap">
          <div className="flex items-center gap-1 min-w-0">
            <button
              type="button"
              onClick={() => setDirTreeOpen((v) => !v)}
              className={`inline-flex h-6 items-center gap-1 px-2 rounded-md text-[11px] font-medium transition cursor-pointer max-w-[175px] ${
                selectedDirectoryId || dirTreeOpen
                  ? 'bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]'
                  : 'bg-white text-[#52525B] hover:text-[#111113] border border-[#E4E4E7]'
              }`}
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
                className="h-6 w-5 inline-flex items-center justify-center rounded text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer"
                title="重置为全部用例"
              >
                <X className="w-3 h-3" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onOnlyMineChange(!onlyMine)}
              title="仅显示负责人是我的测试用例"
              className={`inline-flex h-6 items-center gap-1 px-2 rounded-md text-[11px] font-medium transition cursor-pointer ${
                onlyMine
                  ? 'bg-[#F4F4F5] text-[#111113] border border-[#D4D4D8]'
                  : 'text-[#52525B] hover:bg-[#F4F4F5] hover:text-[#111113] border border-transparent'
              }`}
            >
              {onlyMine && <span className="w-1.5 h-1.5 rounded-full bg-[#2563EB]" />}
              <span>我的用例</span>
            </button>
          </div>
          <span className="text-[11px] font-mono text-[#71717A] tabular-nums shrink-0">
            {total.toLocaleString()} 条
          </span>
        </div>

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
      <div className="flex-1 overflow-y-auto px-2 py-2 space-y-1">
        {error ? (
          <div className="m-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700 leading-relaxed">
            {error}
          </div>
        ) : loading && items.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-xs text-[#71717A] gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-[#52525B]" />
            <span>正在加载云效测试用例...</span>
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 px-4 text-center text-xs text-[#71717A] gap-2">
            <FlaskConical className="w-5 h-5 text-[#A1A1AA]" />
            <span>当前条件下没有匹配的测试用例</span>
            {(keyword || selectedDirectoryId || onlyMine) && (
              <button
                type="button"
                onClick={() => {
                  onKeywordChange('');
                  onSelectDirectory('');
                  onOnlyMineChange(false);
                }}
                className="text-[#2563EB] hover:underline cursor-pointer"
              >
                重置筛选条件
              </button>
            )}
          </div>
        ) : (
          items.map((item) => {
            const selected = item.workitemId === selectedWorkitemId;
            return (
              <button
                key={item.workitemId}
                type="button"
                onClick={() => onSelectTestcase(item)}
                className={`w-full text-left rounded-lg px-2.5 py-2 border transition cursor-pointer space-y-1 ${
                  selected
                    ? 'bg-white border-[#18181B]/35 shadow-xs'
                    : 'bg-transparent border-transparent hover:bg-white hover:border-[#E4E4E7]'
                }`}
              >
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
                  className={`text-[12.5px] line-clamp-2 leading-[1.45] ${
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
                  {renderRunBadge(item.latestRun)}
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

      {/* Drag Resize Handle */}
      <div
        onMouseDown={onResizeStart}
        className="absolute top-0 right-0 w-1 h-full cursor-col-resize hover:bg-[#2563EB]/40 transition"
        title="拖动调整侧栏宽度"
      />
    </aside>
  );
}
