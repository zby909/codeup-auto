import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FolderOpen,
  Plug,
  Puzzle,
  Sparkles,
} from 'lucide-react';
import type { CliInfo, CliSkillItem, RunnerType } from '../types';

interface CliCapabilitiesPanelProps {
  clis: CliInfo[];
  selectedCliId: RunnerType;
  expanded: boolean;
  onToggleExpanded: () => void;
  onSelectCli: (id: RunnerType) => void;
}

const SHORT_NAMES: Record<RunnerType, string> = {
  agy: 'AGY',
  codex: 'Codex',
  pi: 'Pi',
};

function getParentDisplayDir(displayPath: string): string {
  const normalized = displayPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : normalized;
}

function getSourceBadgeClass(source: CliSkillItem['source']): string {
  if (source === 'shared') {
    return 'border-[#BFDBFE] bg-[#EFF6FF] text-[#2563EB]';
  }
  if (source === 'plugin') {
    return 'border-violet-200 bg-violet-50 text-violet-700';
  }
  if (source === 'config') {
    return 'border-amber-200 bg-amber-50 text-amber-700';
  }
  return 'border-[#E4E4E7] bg-[#F4F4F5] text-[#52525B]';
}

export function CliCapabilitiesPanel({
  clis,
  selectedCliId,
  expanded,
  onToggleExpanded,
  onSelectCli,
}: CliCapabilitiesPanelProps) {
  const [expandedPlugins, setExpandedPlugins] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState('');

  const activeCli = useMemo(
    () => clis.find((c) => c.id === selectedCliId) || clis[0] || null,
    [clis, selectedCliId]
  );

  const capabilities = activeCli?.capabilities;
  const skills = capabilities?.skills || [];
  const mcps = capabilities?.mcps || [];
  const locations = capabilities?.locations || [];

  const { directSkills, pluginGroups } = useMemo(() => {
    const direct: CliSkillItem[] = [];
    const grouped = new Map<string, { label: string; dirPath: string; fullDirPath: string; items: CliSkillItem[] }>();
    for (const s of skills) {
      if (s.source === 'plugin') {
        const key = `${activeCli?.id || ''}:${s.sourceLabel}`;
        const existing = grouped.get(key);
        if (existing) {
          existing.items.push(s);
        } else {
          grouped.set(key, {
            label: s.sourceLabel,
            dirPath: getParentDisplayDir(s.path),
            fullDirPath: getParentDisplayDir(s.fullPath),
            items: [s],
          });
        }
      } else {
        direct.push(s);
      }
    }
    return {
      directSkills: direct,
      pluginGroups: Array.from(grouped.entries()).map(([key, val]) => ({ key, ...val })),
    };
  }, [skills, activeCli?.id]);

  const copyPath = (fullPath: string, key: string) => {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(fullPath).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? '' : prev));
      }, 1500);
    });
  };

  if (!activeCli) return null;

  const enabledMcpCount = mcps.filter((m) => m.enabled).length;

  return (
    <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] overflow-hidden">
      {/* Header */}
      <div className="px-4 py-2.5 flex items-center justify-between gap-2.5 flex-wrap">
        <button
          type="button"
          onClick={onToggleExpanded}
          className="inline-flex items-center gap-2 text-xs font-semibold text-[#111113] cursor-pointer"
        >
          <Sparkles className="w-3.5 h-3.5 text-[#52525B] shrink-0" />
          <span>全局 Skills 与 MCP 能力</span>
          <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[10px] font-medium text-[#71717A]">
            只读
          </span>
          {expanded ? (
            <ChevronUp className="w-3.5 h-3.5 text-[#71717A]" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 text-[#71717A]" />
          )}
        </button>

        {/* CLI Switcher */}
        <div className="inline-flex items-center rounded-lg border border-[#E4E4E7] bg-[#F4F4F5] p-0.5">
          {clis.map((c) => {
            const isSelected = expanded && c.id === activeCli.id;
            const sCount = c.capabilities?.skills.length ?? 0;
            const mCount = c.capabilities?.mcps.length ?? 0;
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => {
                  onSelectCli(c.id);
                  if (!expanded) onToggleExpanded();
                }}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1.5 ${
                  isSelected
                    ? 'bg-white text-[#111113] shadow-xs'
                    : 'text-[#71717A] hover:text-[#171717]'
                }`}
              >
                <span>{SHORT_NAMES[c.id]}</span>
                <span className="text-[10px] font-mono text-[#71717A]">
                  {sCount}/{mCount}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {expanded && (
        <div className="px-4 pb-4 pt-3 border-t border-[#E4E4E7] space-y-4">
          {/* 1. Scanned Directories & Config Files */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#52525B]">
                <FolderOpen className="w-3.5 h-3.5 text-[#71717A]" />
                <span>扫描目录与配置文件（{activeCli.name}）</span>
              </span>
              <span className="text-[10px] text-[#71717A]">悬停查看完整路径 · 点击可复制</span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {locations.map((loc) => {
                const copyId = `loc:${activeCli.id}:${loc.fullPath}`;
                const copied = copiedKey === copyId;
                return (
                  <div
                    key={`${loc.kind}:${loc.fullPath}`}
                    className="rounded-lg border border-[#E4E4E7] bg-white px-2.5 py-2 flex items-start justify-between gap-2 min-w-0"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            loc.exists ? 'bg-emerald-500' : 'bg-[#CBD5E1]'
                          }`}
                        />
                        <span className="text-[11px] font-medium text-[#171717] truncate">
                          {loc.label}
                        </span>
                        {!loc.exists && (
                          <span className="text-[10px] text-[#94A3B8] shrink-0">未创建</span>
                        )}
                      </div>
                      <div
                        className="text-[10.5px] font-mono text-[#71717A] truncate"
                        title={loc.fullPath}
                      >
                        {loc.path}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyPath(loc.fullPath, copyId)}
                      title={`复制路径：${loc.fullPath}`}
                      className="p-1 rounded text-[#94A3B8] hover:text-[#171717] hover:bg-[#F4F4F5] transition cursor-pointer shrink-0"
                    >
                      {copied ? (
                        <Check className="w-3 h-3 text-emerald-600" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 2. Global MCP Servers */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#52525B]">
                <Plug className="w-3.5 h-3.5 text-[#71717A]" />
                <span>
                  全局 MCP 服务（{mcps.length}
                  {mcps.length > 0 && enabledMcpCount !== mcps.length
                    ? `，${enabledMcpCount} 已启用`
                    : ''}
                  ）
                </span>
              </span>
              <span className="text-[10px] text-[#71717A]">仅展示元信息，不读取环境变量与密钥</span>
            </div>

            {mcps.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#E4E4E7] bg-white/75 px-3 py-2.5 text-[11px] text-[#71717A]">
                暂未检测到用户级 MCP 服务。
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {mcps.map((m) => {
                  const copyId = `mcp:${activeCli.id}:${m.name}`;
                  const copied = copiedKey === copyId;
                  return (
                    <div
                      key={`${m.source}:${m.name}`}
                      className={`rounded-lg border px-3 py-2 space-y-1 transition ${
                        m.enabled
                          ? 'border-[#E4E4E7] bg-white'
                          : 'border-[#E4E4E7] bg-[#F8FAFC] opacity-70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                              m.enabled ? 'bg-emerald-500' : 'bg-[#94A3B8]'
                            }`}
                          />
                          <span className="text-xs font-mono font-semibold text-[#171717] truncate">
                            {m.name}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${
                              m.enabled
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-[#E4E4E7] bg-[#F4F4F5] text-[#71717A]'
                            }`}
                          >
                            {m.enabled ? '已启用' : '已停用'}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${
                              m.source === 'plugin'
                                ? 'border-violet-200 bg-violet-50 text-violet-700'
                                : 'border-[#E4E4E7] bg-[#F4F4F5] text-[#52525B]'
                            }`}
                          >
                            {m.sourceLabel}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 text-[11px] text-[#52525B] min-w-0">
                        <span className="px-1.5 py-0.2 rounded bg-[#F4F4F5] font-mono text-[10px] text-[#52525B] shrink-0 uppercase">
                          {m.transport}
                        </span>
                        {m.target && (
                          <span className="font-mono text-[10.5px] text-[#3F3F46] truncate" title={m.target}>
                            {m.target}
                          </span>
                        )}
                      </div>

                      {m.description && (
                        <div className="text-[11px] text-[#71717A] line-clamp-1" title={m.description}>
                          {m.description}
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-1.5 pt-0.5">
                        <span className="text-[10px] font-mono text-[#71717A] truncate" title={m.fullPath}>
                          {m.path}
                        </span>
                        <button
                          type="button"
                          onClick={() => copyPath(m.fullPath, copyId)}
                          title={`复制配置文件路径：${m.fullPath}`}
                          className="p-0.5 rounded text-[#94A3B8] hover:text-[#171717] hover:bg-[#F4F4F5] transition cursor-pointer shrink-0"
                        >
                          {copied ? (
                            <Check className="w-3 h-3 text-emerald-600" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 3. Global Skills */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#52525B]">
                <Puzzle className="w-3.5 h-3.5 text-[#71717A]" />
                <span>
                  全局 Skills（{skills.length}
                  {pluginGroups.length > 0
                    ? `，其中用户目录 ${directSkills.length} / 已装插件 ${skills.length - directSkills.length}`
                    : ''}
                  ）
                </span>
              </span>
            </div>

            {skills.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#E4E4E7] bg-white/75 px-3 py-2.5 text-[11px] text-[#71717A]">
                当前扫描目录下未发现用户级 SKILL.md。
              </div>
            ) : (
              <div className="space-y-2.5">
                {directSkills.length > 0 && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {directSkills.map((s) => {
                      const copyId = `skill:${activeCli.id}:${s.fullPath}`;
                      const copied = copiedKey === copyId;
                      return (
                        <div
                          key={`${s.source}:${s.fullPath}`}
                          className="rounded-lg border border-[#E4E4E7] bg-white px-3 py-2 space-y-1 min-w-0"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-mono font-semibold text-[#171717] truncate">
                              {s.name}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0 ${getSourceBadgeClass(
                                s.source
                              )}`}
                            >
                              {s.sourceLabel}
                            </span>
                          </div>
                          {s.description && (
                            <div
                              className="text-[11px] text-[#71717A] leading-relaxed line-clamp-2"
                              title={s.description}
                            >
                              {s.description}
                            </div>
                          )}
                          <div className="flex items-center justify-between gap-1.5 pt-0.5">
                            <span
                              className="text-[10px] font-mono text-[#71717A] truncate"
                              title={s.fullPath}
                            >
                              {s.path}
                            </span>
                            <button
                              type="button"
                              onClick={() => copyPath(s.fullPath, copyId)}
                              title={`复制目录路径：${s.fullPath}`}
                              className="p-0.5 rounded text-[#94A3B8] hover:text-[#171717] hover:bg-[#F4F4F5] transition cursor-pointer shrink-0"
                            >
                              {copied ? (
                                <Check className="w-3 h-3 text-emerald-600" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {pluginGroups.length > 0 && (
                  <div className="space-y-1.5">
                    {pluginGroups.map((grp) => {
                      const isOpen = Boolean(expandedPlugins[grp.key]);
                      const groupCopyId = `plugindir:${grp.key}`;
                      const groupCopied = copiedKey === groupCopyId;
                      return (
                        <div
                          key={grp.key}
                          className="rounded-lg border border-[#E4E4E7] bg-white overflow-hidden"
                        >
                          <div className="px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedPlugins((prev) => ({
                                  ...prev,
                                  [grp.key]: !prev[grp.key],
                                }))
                              }
                              className="inline-flex items-center gap-2 text-xs font-medium text-[#171717] cursor-pointer min-w-0"
                            >
                              <span className="px-1.5 py-0.5 rounded border border-violet-200 bg-violet-50 text-violet-700 text-[10px] font-medium shrink-0">
                                {grp.label}
                              </span>
                              <span className="text-[11px] text-[#52525B] shrink-0">
                                {grp.items.length} 个 Skill
                              </span>
                              {isOpen ? (
                                <ChevronUp className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
                              ) : (
                                <ChevronDown className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
                              )}
                            </button>
                            <div className="flex items-center gap-1 min-w-0">
                              <span
                                className="text-[10px] font-mono text-[#71717A] truncate max-w-[260px]"
                                title={grp.fullDirPath}
                              >
                                {grp.dirPath}
                              </span>
                              <button
                                type="button"
                                onClick={() => copyPath(grp.fullDirPath, groupCopyId)}
                                title={`复制插件 Skills 目录：${grp.fullDirPath}`}
                                className="p-0.5 rounded text-[#94A3B8] hover:text-[#171717] hover:bg-[#F4F4F5] transition cursor-pointer shrink-0"
                              >
                                {groupCopied ? (
                                  <Check className="w-3 h-3 text-emerald-600" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                              </button>
                            </div>
                          </div>

                          {isOpen && (
                            <div className="px-3 pb-3 pt-2 border-t border-[#E4E4E7] bg-[#FAFAFA] grid grid-cols-1 md:grid-cols-2 gap-2">
                              {grp.items.map((s) => {
                                const copyId = `pskill:${activeCli.id}:${s.fullPath}`;
                                const copied = copiedKey === copyId;
                                return (
                                  <div
                                    key={s.fullPath}
                                    className="rounded-lg border border-[#E4E4E7] bg-white px-2.5 py-1.5 space-y-0.5 min-w-0"
                                  >
                                    <div className="flex items-center justify-between gap-1.5">
                                      <span className="text-[11.5px] font-mono font-semibold text-[#171717] truncate">
                                        {s.name}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => copyPath(s.fullPath, copyId)}
                                        title={`复制路径：${s.fullPath}`}
                                        className="p-0.5 rounded text-[#94A3B8] hover:text-[#171717] hover:bg-[#F4F4F5] transition cursor-pointer shrink-0"
                                      >
                                        {copied ? (
                                          <Check className="w-3 h-3 text-emerald-600" />
                                        ) : (
                                          <Copy className="w-3 h-3" />
                                        )}
                                      </button>
                                    </div>
                                    {s.description && (
                                      <div
                                        className="text-[10.5px] text-[#71717A] leading-snug line-clamp-2"
                                        title={s.description}
                                      >
                                        {s.description}
                                      </div>
                                    )}
                                    <div
                                      className="text-[10px] font-mono text-[#71717A] truncate"
                                      title={s.fullPath}
                                    >
                                      {s.path}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
