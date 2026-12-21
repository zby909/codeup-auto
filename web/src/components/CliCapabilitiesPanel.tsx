import { useMemo, useState } from 'react';
import {
  Blocks,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FolderOpen,
  Plug,
  Puzzle,
  Sparkles,
} from 'lucide-react';
import type { CliInfo, CliPluginItem, CliSkillItem, RunnerType } from '../types';
import { copyTextSafe } from '../utils/clipboard';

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
  claude: 'Claude Code',
  pi: 'Pi',
};

function getSkillBadgeClass(source: CliSkillItem['source']): string {
  if (source === 'shared') {
    return 'border-[#BFDBFE] bg-[#EFF6FF] text-[#2563EB]';
  }
  if (source === 'config') {
    return 'border-amber-200 bg-amber-50 text-amber-700';
  }
  return 'border-[#E4E4E7] bg-[#F4F4F5] text-[#52525B]';
}

function getPluginBadgeClass(source: CliPluginItem['source']): string {
  if (source === 'remote') {
    return 'border-[#BFDBFE] bg-[#EFF6FF] text-[#2563EB]';
  }
  if (source === 'user' || source === 'extension') {
    return 'border-violet-200 bg-violet-50 text-violet-700';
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
  const [copiedKey, setCopiedKey] = useState('');

  const activeCli = useMemo(
    () => clis.find((c) => c.id === selectedCliId) || clis[0] || null,
    [clis, selectedCliId]
  );

  const capabilities = activeCli?.capabilities;
  const skills = capabilities?.skills || [];
  const plugins = capabilities?.plugins || [];
  const mcps = capabilities?.mcps || [];
  const locations = capabilities?.locations || [];

  const { primaryPlugins, systemPlugins } = useMemo(() => {
    const primary: CliPluginItem[] = [];
    const system: CliPluginItem[] = [];
    for (const p of plugins) {
      if (p.source === 'bundled' || p.source === 'runtime') {
        system.push(p);
      } else {
        primary.push(p);
      }
    }
    return { primaryPlugins: primary, systemPlugins: system };
  }, [plugins]);

  const copyPath = (fullPath: string, key: string) => {
    void copyTextSafe(fullPath).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? '' : prev));
      }, 1500);
    });
  };

  if (!activeCli) return null;

  const enabledMcpCount = mcps.filter((m) => m.enabled).length;
  const enabledPluginCount = plugins.filter((p) => p.enabled).length;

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
          <span>全局 Skills、插件与 MCP 能力</span>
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
        <div
          className="inline-flex items-center rounded-lg border border-[#E4E4E7] bg-[#F4F4F5] p-0.5"
          title="数字依次代表：Skills / 插件 / MCP"
        >
          {clis.map((c) => {
            const isSelected = expanded && c.id === activeCli.id;
            const sCount = c.capabilities?.skills.length ?? 0;
            const pCount = c.capabilities?.plugins.length ?? 0;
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
                  {sCount}/{pCount}/{mCount}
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
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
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

          {/* 2. Installed Plugins */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#52525B]">
                <Blocks className="w-3.5 h-3.5 text-[#71717A]" />
                <span>
                  已安装插件（{plugins.length}
                  {plugins.length > 0 && enabledPluginCount !== plugins.length
                    ? `，${enabledPluginCount} 已启用`
                    : ''}
                  ）
                </span>
              </span>
              <span className="text-[10px] text-[#71717A]">仅列出插件本身，不展开插件内部 Skill</span>
            </div>

            {plugins.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#E4E4E7] bg-white/75 px-3 py-2.5 text-[11px] text-[#71717A]">
                当前未检测到已安装的全局插件或扩展。
              </div>
            ) : (
              <div className="space-y-2">
                {primaryPlugins.length > 0 && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {primaryPlugins.map((p) => {
                      const copyId = `plugin:${activeCli.id}:${p.id}`;
                      const copied = copiedKey === copyId;
                      return (
                        <div
                          key={p.id}
                          className={`rounded-lg border px-3 py-2 space-y-1 min-w-0 transition ${
                            p.enabled
                              ? 'border-[#E4E4E7] bg-white'
                              : 'border-[#E4E4E7] bg-[#F8FAFC] opacity-70'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  p.enabled ? 'bg-emerald-500' : 'bg-[#94A3B8]'
                                }`}
                              />
                              <span className="text-xs font-semibold text-[#171717] truncate">
                                {p.name}
                              </span>
                              {p.version && (
                                <span className="text-[10px] font-mono text-[#71717A] shrink-0">
                                  v{p.version}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              {!p.enabled && (
                                <span className="px-1.5 py-0.5 rounded border border-[#E4E4E7] bg-[#F4F4F5] text-[10px] font-medium text-[#71717A]">
                                  已停用
                                </span>
                              )}
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${getPluginBadgeClass(
                                  p.source
                                )}`}
                              >
                                {p.sourceLabel}
                              </span>
                            </div>
                          </div>

                          {p.description && (
                            <div
                              className="text-[11px] text-[#71717A] line-clamp-1"
                              title={p.description}
                            >
                              {p.description}
                            </div>
                          )}

                          <div className="flex items-center justify-between gap-1.5 pt-0.5">
                            <span
                              className="text-[10px] font-mono text-[#71717A] truncate"
                              title={p.fullPath}
                            >
                              {p.path}
                            </span>
                            <button
                              type="button"
                              onClick={() => copyPath(p.fullPath, copyId)}
                              title={`复制插件目录：${p.fullPath}`}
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

                {systemPlugins.length > 0 && (
                  <div className="rounded-lg border border-[#E4E4E7] bg-white px-3 py-2 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-[10.5px] text-[#71717A]">
                      <span>内置 / 运行时插件（{systemPlugins.length}）</span>
                      <span>点击标签可复制插件路径</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {systemPlugins.map((p) => {
                        const copyId = `sysplugin:${activeCli.id}:${p.id}`;
                        const copied = copiedKey === copyId;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => copyPath(p.fullPath, copyId)}
                            title={`${p.name}${p.version ? ` v${p.version}` : ''} (${p.sourceLabel})\n${p.description ? `${p.description}\n` : ''}${p.fullPath}`}
                            className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] transition cursor-pointer ${
                              p.enabled
                                ? 'border-[#E4E4E7] bg-[#FAFAFA] hover:bg-[#F4F4F5] text-[#171717]'
                                : 'border-[#E4E4E7] bg-[#F8FAFC] text-[#71717A] opacity-65'
                            }`}
                          >
                            <span
                              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                p.enabled ? 'bg-emerald-500' : 'bg-[#94A3B8]'
                              }`}
                            />
                            <span className="font-medium">{p.name}</span>
                            {!p.enabled && <span className="text-[10px] text-[#71717A]">已停用</span>}
                            {copied && <Check className="w-3 h-3 text-emerald-600" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 3. Global MCP Servers */}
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

          {/* 4. Global User Skills */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#52525B]">
                <Puzzle className="w-3.5 h-3.5 text-[#71717A]" />
                <span>全局 Skills（{skills.length}）</span>
              </span>
            </div>

            {skills.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#E4E4E7] bg-white/75 px-3 py-2.5 text-[11px] text-[#71717A]">
                当前扫描目录下未发现用户级 SKILL.md。
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {skills.map((s) => {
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
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0 ${getSkillBadgeClass(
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
          </div>
        </div>
      )}
    </div>
  );
}
