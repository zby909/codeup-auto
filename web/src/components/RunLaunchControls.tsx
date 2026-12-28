import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Chrome,
  Clock,
  Compass,
  Eraser,
  FileCode2,
  FlaskConical,
  FolderGit2,
  ImagePlus,
  KeyRound,
  Loader2,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../api';
import { confirmDialog } from './ConfirmDialogHost';
import { PermissionSelect } from './PermissionSelect';
import {
  DEFAULT_QUICK_PROMPT_PRESETS,
  DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS,
} from './TaskDetailPane';
import { DOC_ACCEPT, readFileAsDataUrl } from '../utils/format';
import { hasPresetInText, togglePresetInText } from '../utils/quickPrompts';
import { countSupplementsDraft, type RunSupplementsDraft } from '../utils/runContext';
import {
  SCRATCH_REPO_ID,
  type CdpStatusResult,
  type CliInfo,
  type LinkedWorkspaceDraft,
  type ModelOption,
  type PermissionMode,
  type QuickPromptPreset,
  type RepoRecord,
  type RunMode,
  type RunnerModelsCatalog,
  type RunnerType,
  type RunRecord,
  type SafeTestEnvProfile,
  type UploadedAttachment,
  type UploadedImage,
  type WorkspaceAccess,
  type WorkspaceMode,
} from '../types';

export interface LaunchConfigProps {
  isTestcase?: boolean;
  repos: RepoRecord[];
  selectedRepoId: string;
  selectedRepoObj?: RepoRecord;
  selectedWorkspaceMode: WorkspaceMode;
  baseBranchOverride: string;
  linkedWorkspaces: LinkedWorkspaceDraft[];
  testEnvProfiles: SafeTestEnvProfile[];
  selectedTestEnvId: string;
  clis: CliInfo[];
  selectedRunner: RunnerType;
  selectedModel: string;
  selectedEffort: string;
  selectedPermission: PermissionMode;
  modelsCatalog: RunnerModelsCatalog | null;
  selectedRunnerModels: ModelOption[];
  selectedRunnerEfforts: string[];
  effectiveDefaultEffort: string;
  launching: boolean;
  launchDisabled: boolean;
  onChangeRepo: (repoId: string) => void;
  onChangeWorkspaceMode: (mode: WorkspaceMode) => void;
  onChangeBaseBranch: (branch: string) => void;
  onBlurBaseBranch: () => void;
  onChangeLinkedWorkspaces: (next: LinkedWorkspaceDraft[]) => void;
  onChangeTestEnv: (envId: string) => void;
  onTestEnvProfilesUpdated?: (next: SafeTestEnvProfile[]) => void;
  onChangeRunner: (runner: RunnerType) => void;
  onChangeModel: (model: string) => void;
  onChangeEffort: (effort: string) => void;
  onChangePermission: (perm: PermissionMode) => void;
  onOpenRepoSettings: () => void;
  onOpenTestEnvSettings: () => void;
  onLaunch: (
    mode: RunMode,
    supplementsOverride?: RunSupplementsDraft
  ) => Promise<boolean> | boolean | void;
}

export interface StepOneLaunchBarProps extends LaunchConfigProps {
  activeRun: RunRecord | null;
  hasPendingContextSync: boolean;
  hasPendingYunxiaoSync?: boolean;
  pendingYunxiaoSyncSummary?: string;
  onReturnToActiveRun: () => void;
  onOpenNewRunModal: () => void;
}

const DECK_FIELD_CLS =
  'w-full h-8 rounded-md px-2.5 text-[12px] wb-input cursor-pointer disabled:opacity-50';

const MAX_LINKED_WORKSPACES = 4;

type LinkedModeValue = 'worktree' | 'direct' | 'readonly';

function toLinkedModeValue(item: LinkedWorkspaceDraft, isGit: boolean): LinkedModeValue {
  if (item.access === 'readonly') return 'readonly';
  if (!isGit) return 'direct';
  return item.workspaceMode === 'direct' ? 'direct' : 'worktree';
}

function LinkedWorkspacesEditor({
  repos,
  primaryRepoId,
  linkedWorkspaces,
  onChange,
  variant = 'deck',
}: {
  repos: RepoRecord[];
  primaryRepoId: string;
  linkedWorkspaces: LinkedWorkspaceDraft[];
  onChange: (next: LinkedWorkspaceDraft[]) => void;
  variant?: 'deck' | 'modal';
}) {
  if (!primaryRepoId || primaryRepoId === SCRATCH_REPO_ID || repos.length < 2) {
    return null;
  }

  const usedIds = new Set<string>([primaryRepoId, ...linkedWorkspaces.map((w) => w.repoId)]);
  const availableRepos = repos.filter((r) => !usedIds.has(r.id));
  const canAddMore = linkedWorkspaces.length < MAX_LINKED_WORKSPACES && availableRepos.length > 0;

  const handleAdd = () => {
    const candidate = availableRepos[0];
    if (!candidate) return;
    const isGit = candidate.is_git !== false;
    onChange([
      ...linkedWorkspaces,
      {
        repoId: candidate.id,
        access: 'write',
        workspaceMode: isGit ? 'worktree' : 'direct',
        baseBranch: isGit ? candidate.base_branch || 'develop' : undefined,
      },
    ]);
  };

  const handleUpdate = (idx: number, patch: Partial<LinkedWorkspaceDraft>) => {
    onChange(
      linkedWorkspaces.map((item, i) => (i === idx ? { ...item, ...patch } : item))
    );
  };

  const handleRemove = (idx: number) => {
    onChange(linkedWorkspaces.filter((_, i) => i !== idx));
  };

  const selectCls =
    variant === 'modal'
      ? 'h-7 bg-white border border-[#E4E4E7] rounded-md px-2 text-[11.5px] text-[#111113] focus:outline-none focus:border-[#18181B] transition cursor-pointer'
      : 'h-7 rounded-md px-2 text-[11.5px] wb-input cursor-pointer';

  if (linkedWorkspaces.length === 0) {
    return (
      <div className={variant === 'deck' ? 'grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2' : ''}>
        {variant === 'deck' && <span />}
        <button
          type="button"
          data-testid={`add-linked-workspace-btn-${variant}`}
          onClick={handleAdd}
          className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[#2563EB] hover:text-[#1D4ED8] hover:underline cursor-pointer w-fit"
          title="同时挂载其他本地仓库或目录（如用户端 + 管理端或只读参考目录），最多联动 4 个"
        >
          <Plus className="w-3 h-3" />
          <span>联动目录（多仓库协作）</span>
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid={`linked-workspaces-editor-${variant}`}
      className={
        variant === 'modal'
          ? 'rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-2.5 space-y-2'
          : 'rounded-lg border border-[var(--line)] bg-[var(--surface-editor)] p-2 space-y-2'
      }
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className="text-[11px] font-semibold inline-flex items-center gap-1"
          style={{ color: 'var(--ink-primary)' }}
        >
          <FolderGit2 className="w-3 h-3 text-[#2563EB]" />
          <span>联动目录（{linkedWorkspaces.length}/{MAX_LINKED_WORKSPACES}）</span>
        </span>
        {canAddMore && (
          <button
            type="button"
            data-testid={`add-linked-workspace-btn-${variant}`}
            onClick={handleAdd}
            className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[#2563EB] hover:underline cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>再加一个</span>
          </button>
        )}
      </div>

      <div className="space-y-1.5">
        {linkedWorkspaces.map((item, idx) => {
          const repoObj = repos.find((r) => r.id === item.repoId);
          const isGit = repoObj ? repoObj.is_git !== false : true;
          const modeVal = toLinkedModeValue(item, isGit);
          const otherUsed = new Set<string>([
            primaryRepoId,
            ...linkedWorkspaces.filter((_, i) => i !== idx).map((w) => w.repoId),
          ]);

          return (
            <div
              key={`${item.repoId}-${idx}`}
              data-testid={`linked-workspace-row-${variant}-${idx}`}
              className="rounded-md border border-[var(--line-subtle)] bg-[var(--surface-nav)]/60 p-1.5 space-y-1.5"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <select
                  value={item.repoId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    const nextRepo = repos.find((r) => r.id === nextId);
                    const nextIsGit = nextRepo ? nextRepo.is_git !== false : true;
                    const nextAccess: WorkspaceAccess = item.access;
                    // P2-06: When switching from a non-Git repo to a Git repo, restore default 'worktree' mode
                    const nextWorkspaceMode: WorkspaceMode =
                      nextAccess === 'readonly' || !nextIsGit
                        ? 'direct'
                        : !isGit
                          ? 'worktree'
                          : item.workspaceMode;
                    handleUpdate(idx, {
                      repoId: nextId,
                      workspaceMode: nextWorkspaceMode,
                      baseBranch:
                        nextIsGit && nextAccess === 'write' && nextWorkspaceMode === 'worktree'
                          ? nextRepo?.base_branch || 'develop'
                          : undefined,
                    });
                  }}
                  className={`${selectCls} flex-1 min-w-0 font-medium`}
                  title="选择联动项目目录"
                >
                  {repos.map((r) => {
                    const disabled = otherUsed.has(r.id);
                    return (
                      <option key={r.id} value={r.id} disabled={disabled}>
                        {r.name}
                        {r.is_git === false ? ' [非Git]' : ''}
                        {disabled ? ' (已选)' : ''}
                      </option>
                    );
                  })}
                </select>
                <button
                  type="button"
                  onClick={() => handleRemove(idx)}
                  aria-label="移除联动目录"
                  title="移除此联动目录"
                  className="h-7 w-7 shrink-0 rounded-md inline-flex items-center justify-center text-[#71717A] hover:text-rose-600 hover:bg-rose-50 transition cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="flex items-center gap-1.5 min-w-0">
                <select
                  value={modeVal}
                  onChange={(e) => {
                    const val = e.target.value as LinkedModeValue;
                    if (val === 'readonly') {
                      handleUpdate(idx, {
                        access: 'readonly',
                        workspaceMode: 'direct',
                        baseBranch: undefined,
                      });
                    } else if (val === 'direct') {
                      handleUpdate(idx, {
                        access: 'write',
                        workspaceMode: 'direct',
                        baseBranch: undefined,
                      });
                    } else {
                      handleUpdate(idx, {
                        access: 'write',
                        workspaceMode: 'worktree',
                        baseBranch: item.baseBranch || repoObj?.base_branch || 'develop',
                      });
                    }
                  }}
                  className={`${selectCls} flex-1 min-w-0`}
                  title="选择该联动目录的隔离模式或只读参考模式"
                >
                  {isGit ? (
                    <>
                      <option value="worktree">隔离 Worktree（可写）</option>
                      <option value="direct">主目录直连（可写）</option>
                      <option value="readonly">只读参考（不建 Worktree）</option>
                    </>
                  ) : (
                    <>
                      <option value="direct">普通目录（可写）</option>
                      <option value="readonly">只读参考</option>
                    </>
                  )}
                </select>

                {isGit && modeVal === 'worktree' && (
                  <input
                    type="text"
                    value={item.baseBranch || ''}
                    onChange={(e) => handleUpdate(idx, { baseBranch: e.target.value })}
                    onBlur={() =>
                      handleUpdate(idx, {
                        baseBranch: (item.baseBranch || '').trim() || repoObj?.base_branch || 'develop',
                      })
                    }
                    placeholder={repoObj?.base_branch || 'develop'}
                    className={`${selectCls} w-[84px] font-mono shrink-0 cursor-text`}
                    title="该联动仓库创建 Worktree 的基准分支"
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
      {linkedWorkspaces.some((w) => w.access === 'readonly') && (
        <div className="text-[10.5px] leading-relaxed text-[var(--ink-muted)] px-0.5">
          只读参考目录不建 Worktree、不参与 Git 交付且禁选「完全放开 (Full)」权限；Codex 默认模式由沙盒硬拦截写入，其余引擎将在执行后自动核验变更。
        </div>
      )}
    </div>
  );
}

function formatShortMs(absMs: number): string {
  const mins = Math.max(1, Math.round(absMs / 60_000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = absMs / 3_600_000;
  if (hours < 48) {
    return `${hours >= 10 ? Math.round(hours) : Number(hours.toFixed(1))} 小时`;
  }
  const days = absMs / 86_400_000;
  return `${days >= 10 ? Math.round(days) : Number(days.toFixed(1))} 天`;
}

function computeLiveJwtSummary(env: SafeTestEnvProfile, nowMs: number) {
  const jwtEntries = env.storage_entries.filter((e) => e.jwt.isJwt);
  if (jwtEntries.length === 0) return env.jwt_summary;
  const expired: Array<{ expiresAt: number; remainingMs: number }> = [];
  const soon: Array<{ expiresAt: number; remainingMs: number }> = [];
  const valid: Array<{ expiresAt: number; remainingMs: number }> = [];
  for (const e of jwtEntries) {
    if (typeof e.jwt.expiresAt !== 'number') continue;
    const rem = e.jwt.expiresAt - nowMs;
    if (rem <= 0) expired.push({ expiresAt: e.jwt.expiresAt, remainingMs: rem });
    else if (rem <= 30 * 60_000) soon.push({ expiresAt: e.jwt.expiresAt, remainingMs: rem });
    else valid.push({ expiresAt: e.jwt.expiresAt, remainingMs: rem });
  }
  expired.sort((a, b) => a.expiresAt - b.expiresAt);
  soon.sort((a, b) => a.expiresAt - b.expiresAt);
  valid.sort((a, b) => a.expiresAt - b.expiresAt);
  if (expired.length > 0) {
    return {
      ...env.jwt_summary,
      status: 'expired' as const,
      expiredCount: expired.length,
      soonExpiringCount: soon.length,
      label:
        expired.length > 1
          ? `${expired.length} 个 Token 已过期`
          : `Token 已过期 ${formatShortMs(Math.abs(expired[0].remainingMs))}`,
    };
  }
  if (soon.length > 0) {
    return {
      ...env.jwt_summary,
      status: 'soon' as const,
      expiredCount: 0,
      soonExpiringCount: soon.length,
      label: `Token 即将过期（剩 ${formatShortMs(soon[0].remainingMs)}）`,
    };
  }
  if (valid.length > 0) {
    return {
      ...env.jwt_summary,
      status: 'valid' as const,
      expiredCount: 0,
      soonExpiringCount: 0,
      label: `Token 未到期（剩 ${formatShortMs(valid[0].remainingMs)}）`,
    };
  }
  return {
    ...env.jwt_summary,
    status: 'unknown' as const,
    label: '无法判断有效期（无 exp）',
  };
}

function pickPreferredTokenEntryId(env: SafeTestEnvProfile, nowMs: number): string {
  const entries = env.storage_entries;
  if (entries.length === 0) return '';
  const withLive = entries.map((e) => {
    const exp = e.jwt.expiresAt;
    const rem = typeof exp === 'number' ? exp - nowMs : undefined;
    return { e, rem };
  });
  const expired = withLive
    .filter((x) => x.rem !== undefined && x.rem <= 0)
    .sort((a, b) => (a.rem ?? 0) - (b.rem ?? 0));
  if (expired.length > 0) return expired[0].e.id;
  const soon = withLive
    .filter((x) => x.rem !== undefined && x.rem > 0 && x.rem <= 30 * 60_000)
    .sort((a, b) => (a.rem ?? 0) - (b.rem ?? 0));
  if (soon.length > 0) return soon[0].e.id;
  const anyJwt = withLive.find((x) => x.e.jwt.isJwt);
  return anyJwt?.e.id || entries[0].id;
}

function TestEnvInlineStatusCard({
  env,
  onTestEnvProfilesUpdated,
}: {
  env: SafeTestEnvProfile;
  onTestEnvProfilesUpdated?: (next: SafeTestEnvProfile[]) => void;
}) {
  const [tokenEditorOpen, setTokenEditorOpen] = useState(false);
  const [selectedEntryId, setSelectedEntryId] = useState('');
  const [tokenDraft, setTokenDraft] = useState('');
  const [savingToken, setSavingToken] = useState(false);
  const [tokenMsg, setTokenMsg] = useState('');
  const [tokenErr, setTokenErr] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [cdpStatus, setCdpStatus] = useState<CdpStatusResult | null>(null);
  const [probingCdp, setProbingCdp] = useState(false);
  const [launchingCdp, setLaunchingCdp] = useState(false);
  const [cdpErr, setCdpErr] = useState('');
  const cdpSeqRef = useRef(0);

  // Refresh JWT remaining countdown every minute and on window focus
  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    const onFocus = () => setNowMs(Date.now());
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [env.id, env.updated_at]);

  useEffect(() => {
    setTokenEditorOpen(false);
    setSelectedEntryId(pickPreferredTokenEntryId(env, Date.now()));
    setTokenDraft('');
    setTokenMsg('');
    setTokenErr('');
    setCdpErr('');
    setLaunchingCdp(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [env.id]);

  const liveJwtSummary = computeLiveJwtSummary(env, nowMs);

  const probeCdp = async (port: number) => {
    const seq = ++cdpSeqRef.current;
    setProbingCdp(true);
    setCdpErr('');
    try {
      const res = await api.getCdpStatus(port);
      if (seq !== cdpSeqRef.current) return;
      setCdpStatus(res);
    } catch (e) {
      if (seq !== cdpSeqRef.current) return;
      setCdpStatus({ reachable: false, port });
      setCdpErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === cdpSeqRef.current) {
        setProbingCdp(false);
      }
    }
  };

  useEffect(() => {
    if (env.browser_mode !== 'cdp_reuse') {
      setCdpStatus(null);
      return;
    }
    void probeCdp(env.cdp_port || 9222);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [env.id, env.browser_mode, env.cdp_port]);

  const handleSaveToken = async () => {
    const val = tokenDraft.trim();
    if (!val || savingToken) return;
    setSavingToken(true);
    setTokenErr('');
    setTokenMsg('');
    try {
      let entry = selectedEntryId
        ? env.storage_entries.find((e) => e.id === selectedEntryId)
        : env.storage_entries.length === 1
          ? env.storage_entries[0]
          : undefined;
      if (selectedEntryId && !entry) {
        setTokenErr('目标存储项已变更或已删除，请重新选择要更新的 Key');
        return;
      }
      if (!entry && env.storage_entries.length > 1) {
        setTokenErr('该环境包含多个存储项，请先选择要更新的 Key');
        return;
      }
      const res = await api.patchTestEnvToken(env.id, {
        entryId: entry?.id,
        key: entry?.key || 'token',
        storage: entry?.storage || 'localStorage',
        value: val,
      });
      onTestEnvProfilesUpdated?.(res.testEnvProfiles);
      setTokenDraft('');
      setTokenEditorOpen(false);
      setTokenMsg('Token 已更新');
      setTimeout(() => setTokenMsg(''), 2500);
    } catch (e) {
      setTokenErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingToken(false);
    }
  };

  const handleLaunchCdp = async () => {
    if (launchingCdp) return;
    const seq = ++cdpSeqRef.current;
    const targetPort = env.cdp_port || 9222;
    setLaunchingCdp(true);
    setCdpErr('');
    try {
      const res = await api.launchCdpBrowser({
        port: targetPort,
        initialUrl: env.base_url || undefined,
      });
      if (seq !== cdpSeqRef.current) return;
      setCdpStatus(res);
      if (!res.reachable && res.error) {
        setCdpErr(res.error);
      }
    } catch (e) {
      if (seq !== cdpSeqRef.current) return;
      setCdpErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === cdpSeqRef.current) {
        setLaunchingCdp(false);
      }
    }
  };

  const modeBadge =
    env.browser_mode === 'fresh_headed'
      ? '独立可见浏览器 · 可并行'
      : env.browser_mode === 'fresh_headless'
        ? '独立无头浏览器 · 可并行'
        : `复用 CDP :${env.cdp_port || 9222}`;

  return (
    <div
      className="rounded-lg px-2.5 py-2 space-y-1.5 text-[11px]"
      style={{
        backgroundColor: 'var(--surface-editor)',
        border:
          liveJwtSummary.status === 'expired'
            ? '1px solid #FECDD3'
            : '1px solid var(--line)',
      }}
    >
      <div className="flex items-center justify-between gap-1.5 flex-wrap">
        <span
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-medium text-[10px]"
          style={{
            backgroundColor:
              env.browser_mode === 'cdp_reuse' ? 'var(--surface-subtle)' : 'var(--running-soft)',
            color: env.browser_mode === 'cdp_reuse' ? 'var(--ink-secondary)' : 'var(--running)',
          }}
        >
          <Chrome className="w-2.5 h-2.5 shrink-0" />
          <span>{modeBadge}</span>
        </span>

        {env.auth_type === 'storage' && env.storage_entries.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setSelectedEntryId(pickPreferredTokenEntryId(env, Date.now()));
              setTokenEditorOpen((v) => !v);
              setTokenErr('');
            }}
            className="inline-flex items-center gap-1 text-[10.5px] font-medium text-[#2563EB] hover:underline cursor-pointer"
          >
            <KeyRound className="w-2.5 h-2.5" />
            <span>{tokenEditorOpen ? '收起' : '更新 Token'}</span>
          </button>
        )}
      </div>

      {env.base_url && (
        <div
          className="font-mono text-[10.5px] truncate"
          style={{ color: 'var(--ink-muted)' }}
          title={env.base_url}
        >
          {env.base_url}
        </div>
      )}

      {/* JWT Expiry Status & Token Update Feedback */}
      {liveJwtSummary.status !== 'none' ? (
        <div
          className={`flex items-center gap-1 text-[10.5px] font-medium ${
            liveJwtSummary.status === 'expired'
              ? 'text-rose-600'
              : liveJwtSummary.status === 'soon'
                ? 'text-amber-700'
                : liveJwtSummary.status === 'unknown'
                  ? 'text-[#52525B]'
                  : 'text-emerald-700'
          }`}
        >
          {liveJwtSummary.status === 'expired' ? (
            <AlertTriangle className="w-3 h-3 shrink-0" />
          ) : liveJwtSummary.status === 'soon' || liveJwtSummary.status === 'unknown' ? (
            <Clock className="w-3 h-3 shrink-0" />
          ) : (
            <ShieldCheck className="w-3 h-3 shrink-0" />
          )}
          <span>{liveJwtSummary.label}</span>
          {tokenMsg && <span className="text-emerald-700 ml-1">· {tokenMsg}</span>}
        </div>
      ) : tokenMsg ? (
        <div className="flex items-center gap-1 text-[10.5px] font-medium text-emerald-700">
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          <span>{tokenMsg}</span>
        </div>
      ) : null}

      {/* CDP Probe & 1-Click Launch */}
      {env.browser_mode === 'cdp_reuse' && (
        <div className="flex items-center justify-between gap-1.5 flex-wrap pt-0.5">
          <div className="flex items-center gap-1 text-[10.5px]">
            {probingCdp ? (
              <span className="inline-flex items-center gap-1 text-[#71717A]">
                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                <span>探测端口...</span>
              </span>
            ) : cdpStatus?.reachable ? (
              <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                <CheckCircle2 className="w-3 h-3" />
                <span>
                  端口 :{env.cdp_port || 9222} 已就绪
                  {typeof cdpStatus.tabsCount === 'number' ? ` (${cdpStatus.tabsCount}页)` : ''}
                </span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-amber-700 font-medium">
                <AlertTriangle className="w-3 h-3" />
                <span>调试端口未开启</span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={probingCdp}
              onClick={() => void probeCdp(env.cdp_port || 9222)}
              className="p-1 rounded hover:bg-[var(--surface-hover)] text-[#71717A] cursor-pointer"
              title="重新探测 CDP 端口"
            >
              <RefreshCw className={`w-2.5 h-2.5 ${probingCdp ? 'animate-spin' : ''}`} />
            </button>
            {!cdpStatus?.reachable && (
              <button
                type="button"
                disabled={launchingCdp}
                onClick={() => void handleLaunchCdp()}
                className="px-2 py-0.5 rounded bg-[#18181B] hover:bg-[#27272A] text-white text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                {launchingCdp && <Loader2 className="w-2.5 h-2.5 animate-spin" />}
                <span>一键启动浏览器</span>
              </button>
            )}
          </div>
        </div>
      )}

      {cdpErr && <div className="text-[10.5px] text-rose-600">{cdpErr}</div>}

      {/* Inline Token Quick Update */}
      {tokenEditorOpen && (
        <div className="pt-1 space-y-1.5 border-t border-[var(--line-subtle)]">
          {env.storage_entries.length > 1 && (
            <select
              value={selectedEntryId}
              onChange={(e) => setSelectedEntryId(e.target.value)}
              className="w-full h-6.5 rounded px-1.5 text-[10.5px] font-mono wb-input"
            >
              {env.storage_entries.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.storage}.{e.key}
                </option>
              ))}
            </select>
          )}
          <div className="flex items-center gap-1">
            <input
              type="password"
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveToken();
                }
              }}
              placeholder="粘贴新的 Token 值..."
              className="flex-1 min-w-0 h-7 rounded px-2 text-[11px] font-mono wb-input"
            />
            <button
              type="button"
              disabled={savingToken || !tokenDraft.trim()}
              onClick={() => void handleSaveToken()}
              className="h-7 px-2 rounded bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-[10.5px] font-medium cursor-pointer disabled:opacity-50 shrink-0"
            >
              {savingToken ? '...' : '保存'}
            </button>
          </div>
          {tokenErr && <div className="text-[10.5px] text-rose-600">{tokenErr}</div>}
        </div>
      )}
    </div>
  );
}

/**
 * Vertical Launch Configuration & Active Session Card for the 356px Right Command Deck in View 01.
 */
export function StepOneCommandBody(props: StepOneLaunchBarProps) {
  const {
    isTestcase = false,
    activeRun,
    hasPendingContextSync,
    hasPendingYunxiaoSync = false,
    pendingYunxiaoSyncSummary = '',
    repos,
    selectedRepoId,
    selectedRepoObj,
    selectedWorkspaceMode,
    baseBranchOverride,
    linkedWorkspaces,
    testEnvProfiles,
    selectedTestEnvId,
    clis,
    selectedRunner,
    selectedModel,
    selectedEffort,
    selectedPermission,
    modelsCatalog,
    selectedRunnerModels,
    selectedRunnerEfforts,
    effectiveDefaultEffort,
    launching,
    onChangeRepo,
    onChangeWorkspaceMode,
    onChangeBaseBranch,
    onBlurBaseBranch,
    onChangeLinkedWorkspaces,
    onChangeTestEnv,
    onTestEnvProfilesUpdated,
    onChangeRunner,
    onChangeModel,
    onChangeEffort,
    onChangePermission,
    onOpenRepoSettings,
    onOpenTestEnvSettings,
  } = props;

  if (activeRun) {
    const runModel = activeRun.actual_model || activeRun.model || activeRun.runner.toUpperCase();
    const isScratchRun = activeRun.repo_id === SCRATCH_REPO_ID;
    const activeRunRepo = isScratchRun ? undefined : repos.find((r) => r.id === activeRun.repo_id);
    const isActiveRunning = activeRun.status === 'running' || activeRun.status === 'queued';

    return (
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span
            className="text-[12px] font-semibold tracking-tight"
            style={{ color: 'var(--ink-primary)' }}
          >
            {isActiveRunning ? '当前运行中会话' : '当前最新会话'}
          </span>
          <span
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-medium"
            style={
              isActiveRunning
                ? { backgroundColor: 'var(--running-soft)', color: 'var(--running)' }
                : activeRun.status === 'failed'
                  ? { backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }
                  : activeRun.status === 'aborted'
                    ? { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
                    : { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
            }
          >
            {isActiveRunning && (
              <span
                className="w-1.5 h-1.5 rounded-full animate-pulse"
                style={{ backgroundColor: 'var(--running)' }}
              />
            )}
            <span>
              {isActiveRunning
                ? '执行中'
                : activeRun.status === 'failed'
                  ? '执行异常'
                  : activeRun.status === 'aborted'
                    ? '已中止'
                    : activeRun.status === 'completed'
                      ? '已完成'
                      : isTestcase
                        ? '报告待看'
                        : activeRun.mode === 'plan'
                          ? '方案待确认'
                          : '待验收'}
            </span>
          </span>
        </div>

        <div
          className="rounded-lg p-3 space-y-2 text-[12px]"
          style={{
            backgroundColor: 'var(--surface-editor)',
            border: '1px solid var(--line)',
          }}
        >
          <div className="flex items-center gap-1.5 flex-wrap">
            {isScratchRun ? (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium"
                style={{ backgroundColor: 'var(--running-soft)', color: 'var(--running)' }}
                title={activeRun.worktree_path || '独立测试沙盒'}
              >
                <FlaskConical className="w-3 h-3 shrink-0" />
                <span>独立测试沙盒</span>
              </span>
            ) : activeRunRepo?.name ? (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium"
                style={{ backgroundColor: 'var(--surface-subtle)', color: 'var(--ink-primary)' }}
                title={
                  (activeRun.workspaces?.length || 0) > 1
                    ? activeRun.workspaces!
                        .map((w) => `${w.repo_name}${w.access === 'readonly' ? '(只读)' : ''}`)
                        .join(' + ')
                    : activeRunRepo.local_path
                }
              >
                <FolderGit2 className="w-3 h-3 shrink-0" style={{ color: 'var(--ink-muted)' }} />
                <span className="truncate max-w-[140px]">{activeRunRepo.name}</span>
                {(activeRun.workspaces?.length || 0) > 1 && (
                  <span className="px-1 rounded text-[10px] font-mono bg-[#EFF6FF] text-[#2563EB] shrink-0">
                    +{activeRun.workspaces!.length - 1}
                  </span>
                )}
              </span>
            ) : null}
            <span
              className="font-mono font-medium truncate"
              style={{ color: 'var(--ink-primary)' }}
            >
              {activeRun.runner.toUpperCase()} / {runModel}
            </span>
          </div>

          {activeRun.branch_name && (
            <div
              className="font-mono text-[11.5px] truncate"
              style={{ color: 'var(--ink-secondary)' }}
              title={activeRun.branch_name}
            >
              分支：{activeRun.branch_name}
            </div>
          )}

          {activeRun.test_env_name && (
            <div
              className="text-[11px] truncate flex items-center gap-1"
              style={{ color: 'var(--ink-secondary)' }}
              title={`已应用测试环境：${activeRun.test_env_name}`}
            >
              <FlaskConical className="w-3 h-3 shrink-0 text-[#2563EB]" />
              <span className="truncate">测试环境：{activeRun.test_env_name}</span>
            </div>
          )}

          {(hasPendingContextSync || hasPendingYunxiaoSync) && (
            <div className="space-y-1.5 pt-1">
              {hasPendingYunxiaoSync && (
                <div
                  className="flex items-start gap-1.5 px-2 py-1.5 rounded-md text-[11px] font-medium"
                  style={{
                    backgroundColor: 'var(--running-soft)',
                    border: '1px solid var(--running-border)',
                    color: 'var(--running)',
                  }}
                >
                  <Sparkles className="w-3 h-3 shrink-0 mt-0.5" />
                  <span>
                    云效原单有新更新{pendingYunxiaoSyncSummary ? `（${pendingYunxiaoSyncSummary}）` : ''}，回到会话追问时自动同步
                  </span>
                </div>
              )}
              {hasPendingContextSync && (
                <div
                  className="flex items-start gap-1.5 px-2 py-1.5 rounded-md text-[11px] font-medium"
                  style={{
                    backgroundColor: 'var(--warning-soft)',
                    border: '1px solid var(--warning-border)',
                    color: 'var(--warning)',
                  }}
                >
                  <Sparkles className="w-3 h-3 shrink-0 mt-0.5" />
                  <span>上方补充说明或附件已更新，下次追问/互审时自动同步给 AI</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  const isScratch =
    selectedRepoId === SCRATCH_REPO_ID ||
    (isTestcase && !selectedRepoId) ||
    (!selectedRepoId && repos.length === 0);
  const isNonGit = isScratch || Boolean(selectedRepoObj && selectedRepoObj.is_git === false);
  const selectedTestEnv = selectedTestEnvId
    ? testEnvProfiles.find((e) => e.id === selectedTestEnvId) || null
    : null;

  return (
    <div className="space-y-3">
      <div
        className="text-[12px] font-semibold tracking-tight"
        style={{ color: 'var(--ink-primary)' }}
      >
        执行环境与 AI 引擎
      </div>

      <fieldset disabled={launching} className="space-y-2.5 text-[12px] min-w-0 disabled:opacity-65">
        {/* Repo / Workspace */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            工作目录
          </span>
          <div className="flex items-center gap-1 min-w-0">
            <select
              value={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
              onChange={(e) => onChangeRepo(e.target.value)}
              className={`${DECK_FIELD_CLS} flex-1 min-w-0`}
              title="可免绑仓库使用独立测试沙盒，或选择本地 Git 仓库 / 普通目录"
            >
              <option value={SCRATCH_REPO_ID}>免绑仓库（独立测试沙盒）</option>
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                  {r.is_git === false ? ' [非Git]' : ''}
                </option>
              ))}
            </select>
            {repos.length === 0 && (
              <button
                type="button"
                onClick={onOpenRepoSettings}
                className="h-8 w-8 shrink-0 rounded-md inline-flex items-center justify-center transition cursor-pointer hover:bg-[var(--surface-hover)]"
                style={{
                  border: '1px solid var(--line)',
                  color: 'var(--ink-secondary)',
                }}
                title="添加本地代码仓库或非 Git 目录"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Workspace Isolation Mode & Base Branch */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            工作模式
          </span>
          {isNonGit ? (
            <div
              className="h-8 px-2.5 rounded-md inline-flex items-center gap-1.5 text-[11.5px] font-medium"
              style={{
                backgroundColor: 'var(--running-soft)',
                border: '1px solid var(--running-border)',
                color: 'var(--running)',
              }}
              title={
                isScratch
                  ? '独立测试工作区：无需绑定 Git 仓库，AI 可直接调浏览器/接口并保存截图'
                  : `非 Git 普通本地目录：直接工作在 ${selectedRepoObj?.local_path || '该目录'}`
              }
            >
              <FlaskConical className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{isScratch ? '独立测试沙盒（免 Git）' : '普通目录直连'}</span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <select
                value={selectedWorkspaceMode}
                onChange={(e) => onChangeWorkspaceMode(e.target.value as WorkspaceMode)}
                className="flex-1 min-w-0 h-8 rounded-md px-2 text-[12px] font-medium cursor-pointer wb-input"
                style={
                  selectedWorkspaceMode === 'direct'
                    ? {
                        backgroundColor: 'var(--warning-soft)',
                        borderColor: 'var(--warning-border)',
                        color: 'var(--warning)',
                      }
                    : undefined
                }
              >
                <option value="worktree">隔离 Worktree</option>
                <option value="direct">主目录直连</option>
              </select>
              {selectedWorkspaceMode === 'worktree' ? (
                <input
                  type="text"
                  value={baseBranchOverride}
                  onChange={(e) => onChangeBaseBranch(e.target.value)}
                  onBlur={onBlurBaseBranch}
                  className="w-[82px] h-8 rounded-md px-2 font-mono text-[11.5px] wb-input shrink-0"
                  placeholder="develop"
                  title="从该基准分支创建独立 Worktree"
                />
              ) : (
                <span
                  className="h-8 px-2 rounded-md inline-flex items-center font-mono text-[11px] font-semibold max-w-[92px] truncate shrink-0"
                  style={{
                    backgroundColor: 'var(--warning-soft)',
                    border: '1px solid var(--warning-border)',
                    color: 'var(--warning)',
                  }}
                  title={`直接工作在主目录当前分支：${selectedRepoObj?.inspection?.currentBranch || '当前分支'}`}
                >
                  {selectedRepoObj?.inspection?.currentBranch || '当前分支'}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Linked Workspaces (Optional Multi-Directory Support) */}
        <LinkedWorkspacesEditor
          repos={repos}
          primaryRepoId={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
          linkedWorkspaces={linkedWorkspaces}
          onChange={onChangeLinkedWorkspaces}
          variant="deck"
        />

        {/* Test Environment Profile (Optional for workitems, super handy for QA / testcases) */}
        <div className="space-y-1.5">
          <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
            <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
              测试环境
            </span>
            <div className="flex items-center gap-1 min-w-0">
              <select
                value={selectedTestEnv ? selectedTestEnv.id : ''}
                onChange={(e) => onChangeTestEnv(e.target.value)}
                className={`${DECK_FIELD_CLS} flex-1 min-w-0`}
                title="可选：注入预设的入口 URL、浏览器启动模式（独立窗口/CDP）与 Token 登录态"
              >
                <option value="">不使用（通用模式）</option>
                {testEnvProfiles.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.name}
                    {env.jwt_summary.status === 'expired'
                      ? ' [Token已过期]'
                      : env.jwt_summary.status === 'soon'
                        ? ' [即将过期]'
                        : ''}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={onOpenTestEnvSettings}
                className="h-8 w-8 shrink-0 rounded-md inline-flex items-center justify-center transition cursor-pointer hover:bg-[var(--surface-hover)]"
                style={{
                  border: '1px solid var(--line)',
                  color: 'var(--ink-secondary)',
                }}
                title="管理测试环境预设（URL / 独立浏览器 / Token 注入）"
              >
                <Settings2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
          {selectedTestEnv && (
            <TestEnvInlineStatusCard
              env={selectedTestEnv}
              onTestEnvProfilesUpdated={onTestEnvProfilesUpdated}
            />
          )}
        </div>

        {/* AI Runner */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            AI 引擎
          </span>
          <select
            value={selectedRunner}
            onChange={(e) => onChangeRunner(e.target.value as RunnerType)}
            className={DECK_FIELD_CLS}
          >
            {clis.map((c) => (
              <option key={c.id} value={c.id} disabled={!c.available}>
                {c.available ? '● ' : '○ '}
                {SHORT_RUNNER_LABEL[c.id] || c.name}
                {c.available ? '' : ' (未安装)'}
              </option>
            ))}
          </select>
        </div>

        {/* Model */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            执行模型
          </span>
          <select
            value={selectedModel}
            onChange={(e) => onChangeModel(e.target.value)}
            className={`${DECK_FIELD_CLS} font-mono text-[11.5px]`}
          >
            <option value="">
              默认
              {modelsCatalog?.defaults?.[selectedRunner]
                ? ` (${modelsCatalog.defaults[selectedRunner]})`
                : ''}
            </option>
            {selectedRunnerModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
            {selectedModel && !selectedRunnerModels.some((m) => m.id === selectedModel) && (
              <option value={selectedModel}>{selectedModel} (自定义)</option>
            )}
          </select>
        </div>

        {/* Thinking Effort */}
        {selectedRunnerEfforts.length > 0 && (
          <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
            <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
              思考档位
            </span>
            <select
              value={selectedEffort}
              onChange={(e) => onChangeEffort(e.target.value)}
              className={DECK_FIELD_CLS}
            >
              <option value="">
                最高{effectiveDefaultEffort ? ` (${effectiveDefaultEffort})` : ''}
              </option>
              {selectedRunnerEfforts.map((ef) => (
                <option key={ef} value={ef}>
                  {ef}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Execution Permission */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            执行权限
          </span>
          <div className="min-w-0">
            <PermissionSelect
              runner={selectedRunner}
              value={selectedPermission}
              onChange={onChangePermission}
              disableFull={linkedWorkspaces.some((w) => w.access === 'readonly')}
              size="sm"
              popoverDirection="up"
              popoverAlign="right"
            />
          </div>
        </div>
        {selectedPermission === 'readonly' && (isTestcase || isScratch) && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 flex items-start gap-1.5 leading-snug">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
            <span>
              当前执行权限为「严格只读」，启动实测时会禁用浏览器与 MCP 工具。如需 AI 操作浏览器实测，请先切换为「工作区可写」。
            </span>
          </div>
        )}
      </fieldset>
    </div>
  );
}

/**
 * Fixed Bottom CTA Footer for the 356px Right Command Deck in View 01.
 */
export function StepOneCommandFooter(props: StepOneLaunchBarProps) {
  const {
    isTestcase = false,
    repos,
    selectedRepoId,
    activeRun,
    launching,
    launchDisabled,
    onReturnToActiveRun,
    onOpenNewRunModal,
    onLaunch,
  } = props;
  const isScratch =
    selectedRepoId === SCRATCH_REPO_ID ||
    (isTestcase && !selectedRepoId) ||
    (!selectedRepoId && repos.length === 0);

  if (activeRun) {
    return (
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenNewRunModal}
          className="btn-secondary flex-1 h-[34px] px-3 text-[12.5px] whitespace-nowrap shrink-0"
          title="另起一个全新上下文或新分支的会话（不影响当前会话）"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          <span>新开会话</span>
        </button>
        <button
          type="button"
          onClick={onReturnToActiveRun}
          className="btn-primary flex-1 h-[34px] px-3 text-[12.5px] whitespace-nowrap shrink-0"
        >
          <span>返回会话</span>
          <ArrowRight className="w-3.5 h-3.5 shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        disabled={launchDisabled}
        onClick={() => onLaunch('plan')}
        className="btn-secondary flex-1 h-[34px] px-3 text-[12.5px] whitespace-nowrap shrink-0"
        title={
          isTestcase
            ? '仅只读分析用例前置条件、步骤与检查点，不执行实测'
            : isScratch
              ? '免绑代码仓库，仅只读分析需求/缺陷、梳理测试点或设计测试用例'
              : '只读分析代码并输出改造方案，不会修改任何文件'
        }
      >
        <Compass className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ink-muted)' }} />
        <span>
          {launching
            ? '启动中...'
            : isTestcase
              ? '仅分析用例'
              : isScratch
                ? '分析 / 出用例'
                : '只读出方案'}
        </span>
      </button>
      <button
        type="button"
        disabled={launchDisabled}
        onClick={() => onLaunch('execute')}
        className="btn-primary flex-1 h-[34px] px-3 text-[12.5px] whitespace-nowrap shrink-0"
        title={
          isTestcase
            ? '让 AI 按前置条件与测试步骤执行实际验证并输出测试报告与截图'
            : isScratch
              ? '在独立测试沙盒中让 AI 按测试环境实测验收、复现缺陷或输出产物'
              : '立即让 AI 编写代码并自动执行校验'
        }
      >
        <Play className="w-3 h-3 fill-current shrink-0" />
        <span>{isTestcase ? '开始 AI 测试' : isScratch ? '开始 AI 实测' : '开始编码'}</span>
      </button>
    </div>
  );
}

const SHORT_RUNNER_LABEL: Record<RunnerType, string> = {
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude Code',
  pi: 'Pi CLI',
};

const MODAL_FIELD_CLS =
  'w-full bg-white border border-[#E4E4E7] rounded-md px-2.5 py-1.5 text-xs text-[#111113] focus:outline-none focus:border-[#18181B] transition';

const MODAL_DOC_ACCEPT = DOC_ACCEPT;

const readModalFileAsDataUrl = readFileAsDataUrl;

interface NewRunModalProps extends LaunchConfigProps {
  taskLabel: string;
  hasExistingRuns?: boolean;
  initialSupplements: RunSupplementsDraft;
  importableSessionSupplements?: RunSupplementsDraft | null;
  importableLegacyPrefsSupplements?: RunSupplementsDraft | null;
  restoredFromStash?: boolean;
  launchError?: string;
  quickPromptPresets?: QuickPromptPreset[];
  onManageQuickPrompts?: () => void;
  onStashDraft?: (draft: RunSupplementsDraft) => void;
  onClose: () => void;
}

export function NewRunModal(props: NewRunModalProps) {
  const {
    isTestcase = false,
    taskLabel,
    hasExistingRuns = false,
    initialSupplements,
    importableSessionSupplements = null,
    importableLegacyPrefsSupplements = null,
    restoredFromStash = false,
    launchError = '',
    quickPromptPresets,
    onManageQuickPrompts,
    onStashDraft,
    onClose,
    repos,
    selectedRepoId,
    selectedRepoObj,
    selectedWorkspaceMode,
    baseBranchOverride,
    linkedWorkspaces,
    testEnvProfiles,
    selectedTestEnvId,
    clis,
    selectedRunner,
    selectedModel,
    selectedEffort,
    selectedPermission,
    modelsCatalog,
    selectedRunnerModels,
    selectedRunnerEfforts,
    effectiveDefaultEffort,
    launching,
    launchDisabled,
    onChangeRepo,
    onChangeWorkspaceMode,
    onChangeBaseBranch,
    onBlurBaseBranch,
    onChangeLinkedWorkspaces,
    onChangeTestEnv,
    onTestEnvProfilesUpdated,
    onChangeRunner,
    onChangeModel,
    onChangeEffort,
    onChangePermission,
    onOpenRepoSettings,
    onOpenTestEnvSettings,
    onLaunch,
  } = props;

  // Strictly isolated local draft state for this modal instance — never mutates existing runs or shared prefs
  const [draftNotes, setDraftNotes] = useState(initialSupplements.userNotes);
  const [draftImages, setDraftImages] = useState<UploadedImage[]>(() => [
    ...initialSupplements.userImages,
  ]);
  const [draftAttachments, setDraftAttachments] = useState<UploadedAttachment[]>(() => [
    ...initialSupplements.userAttachments,
  ]);
  const [showAllPresets, setShowAllPresets] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [uploadErr, setUploadErr] = useState('');
  const [importedNotice, setImportedNotice] = useState(() =>
    restoredFromStash ? '已恢复跳转设置前暂存的补充草稿' : ''
  );
  const uploadingFiles = uploadingCount > 0;
  const imgInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const latestDraftRef = useRef<RunSupplementsDraft>({
    userNotes: draftNotes,
    userImages: draftImages,
    userAttachments: draftAttachments,
  });
  latestDraftRef.current = {
    userNotes: draftNotes,
    userImages: draftImages,
    userAttachments: draftAttachments,
  };

  const handleClose = async () => {
    if (launching) return;
    if (uploadingFiles) {
      const ok = await confirmDialog({
        title: '文件仍在上传中',
        message: '关闭弹窗将放弃尚未添加到草稿的上传结果，确定关闭吗？',
        confirmLabel: '放弃并关闭',
        cancelLabel: '继续等待',
      });
      if (!ok) return;
    }
    onClose();
  };

  const handleJumpToSettings = async (openSettingsFn: () => void) => {
    if (launching) return;
    if (uploadingFiles) {
      const ok = await confirmDialog({
        title: '文件仍在上传中',
        message: '现在前往设置会暂存已完成的草稿，但进行中的文件上传结果可能会丢失。确定继续吗？',
        confirmLabel: '继续前往设置',
        cancelLabel: '继续等待',
      });
      if (!ok || !mountedRef.current) return;
    }
    // Read latestDraftRef AFTER awaiting confirmDialog so any uploads completed while the modal was open are kept
    onStashDraft?.(latestDraftRef.current);
    openSettingsFn();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !launching && !uploadingFiles) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [launching, uploadingFiles, onClose]);

  const handleMixedUpload = async (files: File[]) => {
    if (files.length === 0) return;
    setUploadingCount((c) => c + 1);
    setUploadErr('');
    try {
      for (const file of files) {
        if (!mountedRef.current) break;
        const dataUrl = await readModalFileAsDataUrl(file);
        if (!mountedRef.current) break;
        if (file.type.startsWith('image/')) {
          const res = await api.uploadImage(dataUrl, file.name);
          if (mountedRef.current) {
            latestDraftRef.current = {
              ...latestDraftRef.current,
              userImages: [...latestDraftRef.current.userImages, res.image],
            };
            setDraftImages((prev) => [...prev, res.image]);
          }
        } else {
          const res = await api.uploadFile(file.name, dataUrl);
          if (mountedRef.current) {
            latestDraftRef.current = {
              ...latestDraftRef.current,
              userAttachments: [...latestDraftRef.current.userAttachments, res.file],
            };
            setDraftAttachments((prev) => [...prev, res.file]);
          }
        }
      }
    } catch (e) {
      if (mountedRef.current) {
        setUploadErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    }
  };

  const handleSupplementsPaste = (e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData?.items || []);
    const files: File[] = [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleMixedUpload(files);
    }
  };

  const handleApplyImportedDraft = async (source: RunSupplementsDraft, label: string) => {
    const currentHasDraft = countSupplementsDraft(latestDraftRef.current) > 0;
    if (currentHasDraft) {
      const ok = await confirmDialog({
        title: `替换当前补充草稿`,
        message: `当前弹窗内已填写或上传了补充内容，确认用「${label}」替换现有草稿吗？`,
        confirmLabel: '确认替换',
        cancelLabel: '取消',
      });
      if (!ok || !mountedRef.current) return;
    }
    setDraftNotes(source.userNotes);
    setDraftImages([...source.userImages]);
    setDraftAttachments([...source.userAttachments]);
    setImportedNotice(`已带入${label}（仅作用于新会话）`);
  };

  const handleLaunchClick = async (mode: RunMode) => {
    const ok = await onLaunch(mode, {
      userNotes: draftNotes,
      userImages: draftImages,
      userAttachments: draftAttachments,
    });
    if (ok !== false && mountedRef.current) {
      onClose();
    }
  };

  const isScratch =
    selectedRepoId === SCRATCH_REPO_ID ||
    (isTestcase && !selectedRepoId) ||
    (!selectedRepoId && repos.length === 0);
  const isNonGit = isScratch || Boolean(selectedRepoObj && selectedRepoObj.is_git === false);
  const selectedTestEnv = selectedTestEnvId
    ? testEnvProfiles.find((e) => e.id === selectedTestEnvId) || null
    : null;
  const effectiveLaunchDisabled = launchDisabled || uploadingFiles;
  const allPresets =
    quickPromptPresets ??
    (isTestcase || isScratch
      ? DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS
      : DEFAULT_QUICK_PROMPT_PRESETS);
  const visiblePresets = showAllPresets ? allPresets : allPresets.slice(0, 5);
  const canImportSession = Boolean(
    hasExistingRuns &&
      importableSessionSupplements &&
      countSupplementsDraft(importableSessionSupplements) > 0
  );
  const canImportLegacyPrefs = Boolean(
    hasExistingRuns &&
      importableLegacyPrefsSupplements &&
      countSupplementsDraft(importableLegacyPrefsSupplements) > 0
  );

  const content = (
    <div
      data-codeup-overlay="true"
      className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-0 sm:p-4"
      onClick={() => void handleClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="新建 AI 会话"
        className="w-full h-dvh sm:h-auto sm:max-w-xl sm:max-h-[92dvh] rounded-none sm:rounded-xl border-0 sm:border border-[#E4E4E7] bg-white shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-[#E4E4E7] flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[#111113]">新建 AI 会话</h3>
            <p className="text-[11px] text-[#71717A] truncate mt-0.5">{taskLabel}</p>
          </div>
          <button
            type="button"
            onClick={() => void handleClose()}
            className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer shrink-0"
            title="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-3.5 sm:py-4 space-y-3.5">
          {/* Repo & Workspace Mode */}
          <div className={isNonGit ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 sm:grid-cols-2 gap-3'}>
            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                工作目录 / 独立测试沙盒
              </label>
              <div className="flex items-center gap-1.5">
                <select
                  value={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
                  onChange={(e) => onChangeRepo(e.target.value)}
                  className={`${MODAL_FIELD_CLS} flex-1 min-w-0`}
                >
                  <option value={SCRATCH_REPO_ID}>免绑仓库（独立测试沙盒）</option>
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                      {r.is_git === false ? ' [非Git目录]' : ''}
                    </option>
                  ))}
                </select>
                {repos.length === 0 && (
                  <button
                    type="button"
                    onClick={() => handleJumpToSettings(onOpenRepoSettings)}
                    className="h-8 px-2.5 rounded-md border border-[#E4E4E7] bg-[#FAFAFA] hover:bg-[#F4F4F5] text-[11px] font-medium text-[#2563EB] cursor-pointer shrink-0 transition"
                  >
                    + 项目
                  </button>
                )}
              </div>
            </div>

            {!isNonGit && (
              <div>
                <label className="block text-[11px] font-medium text-[#52525B] mb-1">工作目录模式</label>
                <select
                  value={selectedWorkspaceMode}
                  onChange={(e) => onChangeWorkspaceMode(e.target.value as WorkspaceMode)}
                  className={MODAL_FIELD_CLS}
                >
                  <option value="worktree">隔离 Worktree（推荐）</option>
                  <option value="direct">主目录当前分支</option>
                </select>
              </div>
            )}
          </div>

          {isNonGit ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] text-sky-800">
              {isScratch
                ? '独立测试工作区：无需绑定 Git 仓库，将创建专属目录存放 AI 测试截图与日志，绝不影响业务代码。'
                : `非 Git 普通本地目录：将直接工作在 ${selectedRepoObj?.local_path || '所选目录'}，自动跳过所有 Git 分支与 Worktree 操作。`}
            </div>
          ) : selectedWorkspaceMode === 'worktree' ? (
            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                Worktree 基准分支
              </label>
              <input
                type="text"
                value={baseBranchOverride}
                onChange={(e) => onChangeBaseBranch(e.target.value)}
                onBlur={onBlurBaseBranch}
                placeholder="develop"
                className={`${MODAL_FIELD_CLS} font-mono`}
              />
            </div>
          ) : (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
              主目录直连模式：将直接在{' '}
              <span className="font-mono font-semibold">
                {selectedRepoObj?.inspection?.currentBranch || '当前分支'}
              </span>{' '}
              上工作，保留本地所有未入 Git 文件。
            </div>
          )}

          {/* Linked Workspaces (Optional Multi-Directory Support) */}
          <LinkedWorkspacesEditor
            repos={repos}
            primaryRepoId={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
            linkedWorkspaces={linkedWorkspaces}
            onChange={onChangeLinkedWorkspaces}
            variant="modal"
          />

          {/* Test Environment Profile */}
          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium text-[#52525B]">
              测试环境预设（可选：自动注入入口 URL、独立浏览器模式与 Token 登录态）
            </label>
            <div className="flex items-center gap-1.5">
              <select
                value={selectedTestEnv ? selectedTestEnv.id : ''}
                onChange={(e) => onChangeTestEnv(e.target.value)}
                className={`${MODAL_FIELD_CLS} flex-1 min-w-0`}
              >
                <option value="">不使用（通用模式）</option>
                {testEnvProfiles.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.name}
                    {env.jwt_summary.status === 'expired'
                      ? ' [Token已过期]'
                      : env.jwt_summary.status === 'soon'
                        ? ' [即将过期]'
                        : ''}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => handleJumpToSettings(onOpenTestEnvSettings)}
                className="h-8 px-2.5 rounded-md border border-[#E4E4E7] bg-[#FAFAFA] hover:bg-[#F4F4F5] text-[11px] font-medium text-[#52525B] hover:text-[#111113] cursor-pointer shrink-0 transition"
              >
                管理环境
              </button>
            </div>
            {selectedTestEnv && (
              <TestEnvInlineStatusCard
                env={selectedTestEnv}
                onTestEnvProfilesUpdated={onTestEnvProfilesUpdated}
              />
            )}
          </div>

          {/* Isolated AI Supplements for this new session (never mutates existing sessions or shared prefs) */}
          <div
            onPaste={handleSupplementsPaste}
            className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-3 space-y-2"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 min-w-0">
                <label
                  htmlFor="new-run-supplements-input"
                  className="text-[11.5px] font-semibold text-[#111113]"
                >
                  {isTestcase || isScratch ? '给 AI 的测试补充' : '给 AI 的补充'}
                </label>
                <span
                  className="px-1.5 py-0.25 rounded text-[10px] font-medium shrink-0"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                >
                  仅本新会话
                </span>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                {canImportSession && (
                  <button
                    type="button"
                    data-testid="new-run-import-session-btn"
                    onClick={() =>
                      void handleApplyImportedDraft(importableSessionSupplements!, '当前会话补充')
                    }
                    className="text-[11px] font-medium text-[#2563EB] hover:text-[#1D4ED8] hover:underline cursor-pointer"
                  >
                    带入当前会话补充
                  </button>
                )}
                {canImportLegacyPrefs && (
                  <button
                    type="button"
                    data-testid="new-run-import-prefs-btn"
                    onClick={() =>
                      void handleApplyImportedDraft(importableLegacyPrefsSupplements!, '历史任务草稿')
                    }
                    className="text-[11px] text-[#52525B] hover:text-[#111113] hover:underline cursor-pointer"
                  >
                    带入历史任务草稿
                  </button>
                )}
                {!canImportSession && !canImportLegacyPrefs && (
                  <span className="text-[10.5px] text-[#71717A]">
                    {hasExistingRuns ? '仅用于新会话，不影响已有记录' : '可选 · 启动时自动带入'}
                  </span>
                )}
              </div>
            </div>

            {importedNotice && (
              <div className="text-[10.5px] text-[#2563EB]">{importedNotice}</div>
            )}

            <textarea
              id="new-run-supplements-input"
              data-testid="new-run-supplements-input"
              value={draftNotes}
              onChange={(e) => {
                setDraftNotes(e.target.value);
                if (importedNotice) setImportedNotice('');
              }}
              rows={3}
              placeholder={
                isTestcase || isScratch
                  ? '补充测试入口、测试账号、重点验证路径或注意事项（支持 Ctrl+V 贴图）...'
                  : '补充修改约束、边界条件或需求重点（支持 Ctrl+V 贴图）...'
              }
              className={`${MODAL_FIELD_CLS} min-h-[76px] resize-y leading-relaxed`}
            />

            {/* Compact toolbar: upload doc / image + manage presets / clear */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5">
                <input
                  ref={docInputRef}
                  type="file"
                  accept={MODAL_DOC_ACCEPT}
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files || []);
                    if (files.length > 0) void handleMixedUpload(files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingFiles}
                  onClick={() => docInputRef.current?.click()}
                  className="btn-secondary h-7 px-2 text-[11px]"
                  title="上传 .html / .md / .txt / .json 等文档作为 AI 参考上下文"
                >
                  {uploadingFiles ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Paperclip className="w-3 h-3 text-[#71717A]" />
                  )}
                  <span>文档</span>
                </button>

                <input
                  ref={imgInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files || []);
                    if (files.length > 0) void handleMixedUpload(files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingFiles}
                  onClick={() => imgInputRef.current?.click()}
                  className="btn-secondary h-7 px-2 text-[11px]"
                  title="上传参考截图（也可在输入框内直接 Ctrl+V 粘贴）"
                >
                  <ImagePlus className="w-3 h-3 text-[#71717A]" />
                  <span>贴图</span>
                </button>
              </div>

              <div className="flex items-center gap-2.5">
                {onManageQuickPrompts && (
                  <button
                    type="button"
                    onClick={() => handleJumpToSettings(onManageQuickPrompts)}
                    className="inline-flex items-center gap-1 text-[11px] text-[#71717A] hover:text-[#111113] hover:underline cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3 h-3" />
                    <span>指令管理</span>
                  </button>
                )}
                {(draftNotes.trim() || draftImages.length > 0 || draftAttachments.length > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftNotes('');
                      setDraftImages([]);
                      setDraftAttachments([]);
                      setImportedNotice('');
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-[#71717A] hover:text-[#111113] hover:underline cursor-pointer"
                  >
                    <Eraser className="w-3 h-3" />
                    <span>清空</span>
                  </button>
                )}
              </div>
            </div>

            {/* Quick Prompt Presets */}
            {allPresets.length > 0 && (
              <div className="flex items-center gap-1 flex-wrap">
                {visiblePresets.map((preset, idx) => {
                  const alreadyAdded = hasPresetInText(draftNotes, preset.text);
                  return (
                    <button
                      key={`${preset.label}-${idx}`}
                      type="button"
                      onClick={() => {
                        const { next } = togglePresetInText(draftNotes, preset.text);
                        setDraftNotes(next);
                      }}
                      className="px-2 py-0.5 rounded-md text-[11px] transition cursor-pointer"
                      style={
                        alreadyAdded
                          ? {
                              backgroundColor: 'var(--accent-soft)',
                              border: '1px solid var(--accent-border)',
                              color: 'var(--accent)',
                              fontWeight: 500,
                            }
                          : {
                              backgroundColor: 'var(--surface-editor)',
                              border: '1px solid var(--line)',
                              color: 'var(--ink-secondary)',
                            }
                      }
                      title={alreadyAdded ? `再次点击移除：${preset.text}` : preset.text}
                    >
                      {alreadyAdded ? `✓ ${preset.label}` : `+ ${preset.label}`}
                    </button>
                  );
                })}
                {allPresets.length > 5 && (
                  <button
                    type="button"
                    onClick={() => setShowAllPresets((v) => !v)}
                    className="px-1.5 py-0.5 text-[11px] hover:underline cursor-pointer"
                    style={{ color: 'var(--accent)' }}
                  >
                    {showAllPresets ? '收起' : `+${allPresets.length - 5} 更多`}
                  </button>
                )}
              </div>
            )}

            {uploadErr && <div className="text-[11px] text-rose-600">{uploadErr}</div>}

            {/* Local Doc Attachments & Images */}
            {draftAttachments.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {draftAttachments.map((att) => (
                  <span
                    key={att.filename}
                    className="inline-flex items-center gap-1.5 max-w-full px-2 py-1 rounded-md bg-white border border-[#E4E4E7] text-[11px] text-[#27272A]"
                  >
                    <FileCode2 className="w-3 h-3 text-[#71717A] shrink-0" />
                    <span className="truncate max-w-[180px]" title={att.name}>
                      {att.name}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftAttachments((prev) =>
                          prev.filter((x) => x.filename !== att.filename)
                        )
                      }
                      className="text-[#71717A] hover:text-rose-600 cursor-pointer shrink-0"
                      title="仅从本次新会话中移除此文档"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {draftImages.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {draftImages.map((img) => (
                  <div
                    key={img.filename}
                    className="group relative rounded-md p-0.5 bg-white border border-[#E4E4E7]"
                  >
                    <img
                      src={img.url}
                      alt={img.name}
                      className="h-12 w-16 object-cover rounded"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setDraftImages((prev) => prev.filter((x) => x.filename !== img.filename))
                      }
                      title="仅从本次新会话中移除此截图"
                      className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-[#18181B] text-white hover:bg-rose-600 flex items-center justify-center shadow cursor-pointer"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* AI Engine & Model */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">AI 执行引擎</label>
              <select
                value={selectedRunner}
                onChange={(e) => onChangeRunner(e.target.value as RunnerType)}
                className={MODAL_FIELD_CLS}
              >
                {clis.map((c) => (
                  <option key={c.id} value={c.id} disabled={!c.available}>
                    {c.available ? '● ' : '○ '}
                    {SHORT_RUNNER_LABEL[c.id] || c.name}
                    {c.available ? '' : '（未安装）'}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">模型</label>
              <select
                value={selectedModel}
                onChange={(e) => onChangeModel(e.target.value)}
                className={`${MODAL_FIELD_CLS} font-mono`}
              >
                <option value="">
                  默认
                  {modelsCatalog?.defaults?.[selectedRunner]
                    ? ` (${modelsCatalog.defaults[selectedRunner]})`
                    : ''}
                </option>
                {selectedRunnerModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                {selectedModel && !selectedRunnerModels.some((m) => m.id === selectedModel) && (
                  <option value={selectedModel}>{selectedModel} (自定义)</option>
                )}
              </select>
            </div>
          </div>

          {/* Effort & Permission */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            {selectedRunnerEfforts.length > 0 && (
              <div>
                <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                  思考 / 推理档位
                </label>
                <select
                  value={selectedEffort}
                  onChange={(e) => onChangeEffort(e.target.value)}
                  className={MODAL_FIELD_CLS}
                >
                  <option value="">
                    最高{effectiveDefaultEffort ? ` (${effectiveDefaultEffort})` : ''}
                  </option>
                  {selectedRunnerEfforts.map((ef) => (
                    <option key={ef} value={ef}>
                      {ef}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className={selectedRunnerEfforts.length > 0 ? '' : 'sm:col-span-2'}>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                编码权限模式（方案模式始终只读）
              </label>
              <PermissionSelect
                runner={selectedRunner}
                value={selectedPermission}
                onChange={onChangePermission}
                disableFull={linkedWorkspaces.some((w) => w.access === 'readonly')}
                size="sm"
                popoverDirection="up"
                popoverAlign={selectedRunnerEfforts.length > 0 ? 'right' : 'left'}
              />
            </div>
          </div>
          {selectedPermission === 'readonly' && (isTestcase || isScratch) && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 flex items-start gap-1.5 leading-snug">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
              <span>
                当前执行权限为「严格只读」，启动实测时会禁用浏览器与 MCP 工具。如需 AI 实际操作浏览器，请切回「工作区可写」。
              </span>
            </div>
          )}
          {launchError && (
            <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[11.5px] text-rose-700 flex items-start gap-1.5 leading-snug">
              <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />
              <span>{launchError}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:py-3 border-t border-[#E4E4E7] bg-[#FAFAFA] sm:rounded-b-xl flex items-center justify-between gap-2 flex-wrap shrink-0">
          <span className="hidden sm:inline text-[11px] text-[#71717A]">
            独立新会话，不影响已有记录
          </span>
          <div className="flex items-center gap-2 shrink-0 w-full sm:w-auto sm:ml-auto">
            <button
              type="button"
              disabled={launching}
              onClick={() => void handleClose()}
              className="hidden sm:inline-flex items-center justify-center h-8 px-3 rounded-md text-xs text-[#52525B] hover:text-[#111113] hover:bg-[#EAECEF] transition cursor-pointer disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              disabled={effectiveLaunchDisabled}
              onClick={() => void handleLaunchClick('plan')}
              className="btn-secondary flex-1 sm:flex-none h-9 sm:h-8 px-3 text-xs"
            >
              <Compass className="w-3.5 h-3.5 text-[#71717A]" />
              <span>
                {launching
                  ? '启动中...'
                  : isTestcase
                    ? '仅分析用例'
                    : isScratch
                      ? '分析 / 出用例'
                      : '只读出方案'}
              </span>
            </button>
            <button
              type="button"
              disabled={effectiveLaunchDisabled}
              onClick={() => void handleLaunchClick('execute')}
              className="btn-primary flex-1 sm:flex-none h-9 sm:h-8 px-3.5 text-xs"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>{isTestcase ? '开始 AI 测试' : isScratch ? '开始 AI 实测' : '开始编码'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
