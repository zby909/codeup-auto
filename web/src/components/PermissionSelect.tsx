import { useEffect, useRef, useState } from 'react';
import { HelpCircle, Shield, X } from 'lucide-react';
import type { PermissionMode, RunnerType } from '../types';

export interface PermissionTierInfo {
  mode: PermissionMode;
  optionLabel: string;
  shortLabel: string;
  clientEquivalent: string;
  summary: string;
}

const PERMISSION_META: Record<RunnerType, PermissionTierInfo[]> = {
  codex: [
    {
      mode: 'workspace',
      optionLabel: '权限: 帮我批准 (隔离区)',
      shortLabel: '帮我批准 (隔离区)',
      clientEquivalent: '对应 Codex 客户端「帮我批准」',
      summary: '传参 --approve-for-me（内置 workspace-write 沙箱）：仅允许读写当前 Worktree 目录，自动审批常规操作，默认禁止联网与修改外部文件（日常编码推荐）。',
    },
    {
      mode: 'full',
      optionLabel: '权限: 完全访问 (不限)',
      shortLabel: '完全访问',
      clientEquivalent: '对应 Codex 客户端「完全访问权限」',
      summary: '传参 --dangerously-bypass-approvals-and-sandbox：关闭沙箱与审批，可联网装包、访问本地端口/MCP 及读写任意路径。',
    },
    {
      mode: 'readonly',
      optionLabel: '权限: 严格只读 (禁写)',
      shortLabel: '严格只读',
      clientEquivalent: '仅读代码与文档，严禁修改文件',
      summary: '传参 -s read-only + 全盘只读：可读取代码与你附带的外部文档/截图，但禁止写入任何文件，适合排查分析与 Review。',
    },
  ],
  claude: [
    {
      mode: 'workspace',
      optionLabel: '权限: 工作区自动 (AcceptEdits)',
      shortLabel: '工作区自动',
      clientEquivalent: '对应 Claude Code「Accept Edits + 工作区工具」',
      summary: '传参 --permission-mode acceptEdits 并放行读写与终端工具：自动完成编码与测试校验，同时遵守本机 ~/.claude/settings.json 拒绝规则（日常编码推荐）。',
    },
    {
      mode: 'full',
      optionLabel: '权限: 完全放行 (Skip Perms)',
      shortLabel: '完全放行',
      clientEquivalent: '对应 Claude Code「--dangerously-skip-permissions」',
      summary: '跳过所有交互审批与权限拦截，可自由执行任意命令与 MCP 工具，适合完全隔离的 Worktree 或自动化任务。',
    },
    {
      mode: 'readonly',
      optionLabel: '权限: 严格只读 (Plan)',
      shortLabel: '严格只读',
      clientEquivalent: '对应 Claude Code「Plan 只读模式」',
      summary: '传参 --permission-mode plan 并禁用 Edit/Write/MultiEdit/NotebookEdit：仅可阅读与检索代码，严禁改写文件，适合方案规划与只读审查。',
    },
  ],
  agy: [
    {
      mode: 'workspace',
      optionLabel: '权限: Turbo (自动执行)',
      shortLabel: 'Turbo 自动执行',
      clientEquivalent: '对应反重力客户端「Turbo」',
      summary: '传参 --mode auto --dangerously-skip-permissions：自动读写隔离 Worktree、执行命令与联网，不弹审批中断（AGY 无头模式下仅区分自动执行与严格只读）。',
    },
    {
      mode: 'readonly',
      optionLabel: '权限: 严格只读 (禁写)',
      shortLabel: '严格只读',
      clientEquivalent: '对应反重力 Plan 只读规则',
      summary: '传参 --mode plan + deny: write_file(*) 与删改/提交命令黑名单：允许读文件、列目录与代码检索，硬性禁止改写文件与执行破坏性命令。',
    },
  ],
  pi: [
    {
      mode: 'workspace',
      optionLabel: '权限: 默认读写',
      shortLabel: '默认读写',
      clientEquivalent: '开放 Pi 默认编码工具集',
      summary: '在当前隔离 Worktree 中开放完整读写与终端工具，自动执行编码与校验。',
    },
    {
      mode: 'readonly',
      optionLabel: '权限: 严格只读 (禁写)',
      shortLabel: '严格只读',
      clientEquivalent: '仅开放只读检索工具',
      summary: '传参 --tools read,grep,find,ls --no-mcp：仅保留只读文件/目录/检索工具并禁用 MCP，严禁写入任何文件。',
    },
  ],
};

export function normalizePermissionForRunner(
  runner: RunnerType,
  mode?: PermissionMode
): PermissionMode {
  if (mode === 'readonly') return 'readonly';
  if ((runner === 'codex' || runner === 'claude') && mode === 'full') return 'full';
  return 'workspace';
}

export function getPermissionMeta(runner: RunnerType): PermissionTierInfo[] {
  return PERMISSION_META[runner] || PERMISSION_META.agy;
}

export function getPermissionShortLabel(
  runner: RunnerType,
  mode?: PermissionMode
): string {
  const effective = normalizePermissionForRunner(runner, mode);
  const item = getPermissionMeta(runner).find((x) => x.mode === effective);
  return item?.shortLabel || '隔离区写入';
}

interface PermissionSelectProps {
  runner: RunnerType;
  value: PermissionMode;
  onChange: (next: PermissionMode) => void;
  disabled?: boolean;
  forcedReadonly?: boolean;
  disableFull?: boolean;
  disableFullReason?: string;
  size?: 'sm' | 'xs';
  popoverDirection?: 'down' | 'up';
  popoverAlign?: 'left' | 'right';
  variant?: 'ghost' | 'boxed';
}

export function PermissionSelect({
  runner,
  value,
  onChange,
  disabled = false,
  forcedReadonly = false,
  disableFull = false,
  disableFullReason = '当前会话挂载了只读参考目录，为保障只读隔离已禁用「完全放开 (Full)」权限。',
  size = 'sm',
  popoverDirection = 'down',
  popoverAlign,
  variant = 'ghost',
}: PermissionSelectProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const options = getPermissionMeta(runner);
  const rawEffective = normalizePermissionForRunner(runner, value);
  const effectiveValue: PermissionMode =
    disableFull && rawEffective === 'full' ? 'workspace' : rawEffective;
  const activeOption = options.find((o) => o.mode === effectiveValue) || options[0];

  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const runnerTitle =
    runner === 'codex'
      ? 'Codex CLI'
      : runner === 'claude'
        ? 'Claude Code CLI'
        : runner === 'pi'
          ? 'Pi CLI'
          : 'Antigravity CLI (agy)';

  return (
    <div
      ref={wrapRef}
      className={`relative items-center gap-0.5 ${
        popoverAlign === 'right' ? 'flex w-full justify-between' : 'inline-flex'
      }`}
    >
      {forcedReadonly ? (
        <span
          className={`inline-flex items-center rounded-lg text-[#71717A] bg-[#F4F5F7] border border-[#E5E7EB]/80 select-none ${
            size === 'xs' ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1 text-xs'
          }`}
          title="当前处于「只读规划」模式，将强制以只读权限执行；切换右侧模式为「编码执行」后可调整写入权限"
        >
          权限: 只读规划 (自动禁写)
        </span>
      ) : (
        <select
          value={effectiveValue}
          disabled={disabled}
          onChange={(e) => {
            const nextVal = e.target.value as PermissionMode;
            if (disableFull && nextVal === 'full') return;
            onChange(nextVal);
          }}
          className={`rounded-lg text-[#52525B] hover:text-[#171717] focus:outline-none disabled:opacity-50 transition cursor-pointer ${
            variant === 'ghost'
              ? 'bg-transparent hover:bg-white focus:bg-white'
              : 'bg-white border border-[#E5E7EB] hover:border-[#CBD5E1]'
          } ${size === 'xs' ? 'px-1.5 py-1 text-[11px]' : 'px-2 py-1 text-xs'}`}
          title={`${activeOption.clientEquivalent} — ${activeOption.summary}`}
        >
          {options.map((opt) => {
            const optDisabled = disableFull && opt.mode === 'full';
            return (
              <option key={opt.mode} value={opt.mode} disabled={optDisabled}>
                {opt.optionLabel}
                {optDisabled ? '（只读目录禁用）' : ''}
              </option>
            );
          })}
        </select>
      )}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`rounded-md transition cursor-pointer flex items-center justify-center p-1 ${
          open
            ? 'bg-[#F4F4F5] text-[#111113]'
            : 'text-[#71717A] hover:text-[#111113] hover:bg-white'
        }`}
        title="查看当前引擎各权限档位的具体说明与客户端对照"
        aria-label="查看权限档位说明"
      >
        <HelpCircle className="w-3.5 h-3.5" />
      </button>

      {open && (
        <div
          className={`max-sm:fixed max-sm:inset-x-3 max-sm:bottom-4 sm:absolute z-50 sm:w-[min(316px,calc(100vw-24px))] max-h-[75dvh] overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--surface-raised)] shadow-xl p-4 space-y-2.5 text-left ${
            popoverDirection === 'up' ? 'sm:bottom-full sm:mb-2' : 'sm:top-full sm:mt-2'
          } ${
            (popoverAlign ?? (popoverDirection === 'up' ? 'left' : 'right')) === 'right'
              ? 'sm:right-0'
              : 'sm:left-0'
          }`}
        >
          <div className="flex items-center justify-between gap-2 border-b border-[#F0F0F2] pb-2.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#111113]">
              <Shield className="w-3.5 h-3.5 text-[#52525B]" />
              <span>{runnerTitle} 权限模式对照</span>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="p-1 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer transition"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {forcedReadonly && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-[10.5px] text-amber-800 leading-relaxed">
              当前模式为 <strong>「只读规划」</strong>，本轮将强制使用只读权限；如需修改代码，请先把右侧模式切为「编码执行」。
            </div>
          )}

          {!forcedReadonly && disableFull && options.some((o) => o.mode === 'full') && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-[10.5px] text-amber-800 leading-relaxed">
              {disableFullReason}
            </div>
          )}

          <div className="space-y-2">
            {options.map((opt) => {
              const selected = forcedReadonly ? opt.mode === 'readonly' : opt.mode === effectiveValue;
              const optDisabled = disableFull && opt.mode === 'full';
              return (
                <button
                  key={opt.mode}
                  type="button"
                  disabled={disabled || forcedReadonly || optDisabled}
                  onClick={() => {
                    if (optDisabled) return;
                    onChange(opt.mode);
                    setOpen(false);
                  }}
                  className={`w-full text-left rounded-lg border p-2.5 space-y-1 transition ${
                    optDisabled
                      ? 'border-[#E4E4E7] bg-[#F4F4F5] opacity-55 cursor-not-allowed'
                      : selected
                        ? 'border-[#BFDBFE] bg-[#EFF6FF] cursor-pointer disabled:cursor-default'
                        : 'border-[#E4E4E7] bg-[#FAFAFA] hover:bg-white hover:border-[#D4D4D8] cursor-pointer disabled:cursor-default'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-semibold text-[#111113]">
                      {opt.optionLabel.replace(/^权限:\s*/, '')}
                    </span>
                    {optDisabled ? (
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[9.5px] font-medium">
                        含只读目录已禁用
                      </span>
                    ) : selected ? (
                      <span className="px-1.5 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-on)] text-[9.5px] font-medium">
                        当前选中
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[10.5px] font-medium text-[#2563EB]">
                    {opt.clientEquivalent}
                  </div>
                  <div className="text-[11px] text-[#52525B] leading-relaxed">
                    {opt.summary}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="rounded-lg bg-[#FAFAFA] border border-[#E4E4E7] px-3 py-2 text-[10.5px] text-[#71717A] leading-relaxed">
            提示：<strong className="text-[#111113]">「只读出方案」</strong>
            下无论选哪一档都会强制只读；日常编码保持第一档即可，仅 Codex / Claude Code 需要越过工作区限制或联网装包时切「完全访问」。
          </div>
        </div>
      )}
    </div>
  );
}
