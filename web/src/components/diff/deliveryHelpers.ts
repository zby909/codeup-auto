import type { CrossReviewExecutionMode, QuickPromptPreset } from '../../types';
import { parseJsonMeta } from '../../utils/format';

export const REVIEW_PROMPT_PRESETS: QuickPromptPreset[] = [
  {
    label: '禁止过度防御',
    text: '严禁过度防御性编程：不要为极窄时序窗口或低概率假设场景扩写兜底代码，禁止顺着上轮修复继续套娃加复杂度，也不要为小概率边界去牵连改动无关组件；修补成本远大于收益的边缘风险请直接放行或采用最简局部方案。',
    source: 'system',
  },
  {
    label: '只查阻塞 Bug 忽略风格',
    text: '仅报告会导致功能错误、数据错乱、类型报错或回归的阻塞问题，忽略纯代码风格偏好。',
    source: 'system',
  },
  {
    label: '核对需求有无遗漏',
    text: '逐条核对本次代码改动是否完整覆盖工作项需求与验收点，指出任何遗漏或偏差。',
    source: 'system',
  },
  {
    label: '严查空值与边界态',
    text: '重点检查空数据、分页切换、异步竞态、接口失败重试与权限边界，防止运行时崩溃。',
    source: 'system',
  },
  {
    label: '检查性能与重复请求',
    text: '重点排查是否存在不必要的重复接口请求、全量重渲染或内存/监听泄漏风险。',
    source: 'system',
  },
];

export function parseEventMeta(raw?: string): Record<string, unknown> {
  return parseJsonMeta(raw);
}

/**
 * Pure precedence resolver for Reviewer execution mode (P1-06):
 * 1. Explicit in-session user click
 * 2. Explicitly saved workitem_prefs.review_execution_mode
 * 3. Current run's own latest cross-review banner (ignoring events from other runs)
 * 4. Default 'verify'
 */
export function resolveEffectiveReviewExecutionMode(input: {
  runId: string;
  userOverride?: CrossReviewExecutionMode | null;
  savedPrefMode?: CrossReviewExecutionMode | '' | null;
  events?: Array<{ run_id?: string; meta?: string }>;
}): CrossReviewExecutionMode {
  if (input.userOverride === 'static' || input.userOverride === 'verify') {
    return input.userOverride;
  }
  if (input.savedPrefMode === 'static' || input.savedPrefMode === 'verify') {
    return input.savedPrefMode;
  }
  const evs = input.events || [];
  for (let i = evs.length - 1; i >= 0; i--) {
    if (input.runId && evs[i].run_id && evs[i].run_id !== input.runId) continue;
    const m = parseEventMeta(evs[i].meta);
    if (m.isCrossBanner === true) {
      if (m.reviewExecutionMode === 'static' || m.reviewExecutionMode === 'verify') {
        return m.reviewExecutionMode;
      }
      break;
    }
  }
  return 'verify';
}

export function loadRecentMergeTargets(repoId?: string): string[] {
  if (!repoId) return [];
  try {
    const raw = localStorage.getItem(`codeup-auto:merge-targets:${repoId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 6)
      : [];
  } catch {
    return [];
  }
}

export function rememberMergeTarget(repoId: string | undefined, branch: string): string[] {
  const clean = branch.trim();
  if (!repoId || !clean) return loadRecentMergeTargets(repoId);
  const next = [clean, ...loadRecentMergeTargets(repoId).filter((b) => b !== clean)].slice(0, 6);
  try {
    localStorage.setItem(`codeup-auto:merge-targets:${repoId}`, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function normalizeLocalBranch(branch: string): string {
  return branch
    .trim()
    .replace(/^refs\/heads\//i, '')
    .replace(/^refs\/remotes\/origin\//i, '')
    .replace(/^origin\//i, '');
}

export const DEFAULT_PROTECTED_BRANCH_SPEC = 'main, master, prod/*, production';
export const DEFAULT_RELEASE_BRANCH_SPEC = 'release/*';

const DEFAULT_HARD_PROTECTED_PATTERNS = [
  /^main$/i,
  /^master$/i,
  /^prod\/.*/i,
  /^production$/i,
];
const DEFAULT_RELEASE_PATTERNS = [/^release\/.*/i];

function compileBranchPatternSpec(spec: string | undefined, defaults: RegExp[]): RegExp[] {
  const raw = (spec || '').trim();
  if (!raw) return defaults;
  if (/^(?:none|off|无)$/i.test(raw)) return [];
  const tokens = raw
    .split(/[,，;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) return defaults;
  return tokens.map((tok) => {
    const escaped = tok.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i');
  });
}

export function isReleaseBranchName(branch: string, releaseSpec?: string): boolean {
  const clean = normalizeLocalBranch(branch);
  if (!clean) return false;
  return compileBranchPatternSpec(releaseSpec, DEFAULT_RELEASE_PATTERNS).some((re) =>
    re.test(clean)
  );
}

export function isHardProtectedBranchName(branch: string, protectedSpec?: string): boolean {
  const clean = normalizeLocalBranch(branch);
  if (!clean) return false;
  return compileBranchPatternSpec(protectedSpec, DEFAULT_HARD_PROTECTED_PATTERNS).some((re) =>
    re.test(clean)
  );
}

export interface DeliveryDraftCacheEntry {
  commitMsg: string;
  mrTitle: string;
  commentBody: string;
  draftHint: {
    commit?: { text: string; isAi: boolean };
    comment?: { text: string; isAi: boolean };
  };
}

export const deliveryDraftsByRun = new Map<string, DeliveryDraftCacheEntry>();
const MAX_DELIVERY_DRAFT_CACHE = 50;

export function saveDeliveryDraft(runId: string, entry: DeliveryDraftCacheEntry): void {
  if (!runId) return;
  deliveryDraftsByRun.delete(runId);
  deliveryDraftsByRun.set(runId, entry);
  if (deliveryDraftsByRun.size > MAX_DELIVERY_DRAFT_CACHE) {
    const oldest = deliveryDraftsByRun.keys().next().value;
    if (oldest) deliveryDraftsByRun.delete(oldest);
  }
}

export interface CommitResultState {
  type: 'ok' | 'err';
  title: string;
  detail?: string;
}

export interface MergeResultState {
  type: 'ok' | 'warn' | 'err';
  text: string;
  chipLabel?: string;
  localMerged?: boolean;
  sourceBranch?: string;
  targetBranch?: string;
  targetSha?: string;
  canPromoteFromBase?: boolean;
}

export interface MergeApiResponseLike {
  sourceBranch: string;
  targetBranch: string;
  pushed: boolean;
  strategy?: 'existing-worktree' | 'temporary-worktree' | 'push-only';
  localMerged?: boolean;
  localResultPresent?: boolean;
  pushPerformed?: boolean;
  alreadyDelivered?: boolean;
  pushStatus?: 'not-requested' | 'succeeded' | 'failed' | 'unknown';
  targetWorktreePath?: string;
  sourceSha?: string;
  targetSha?: string;
  retryablePush?: boolean;
  pushError?: string;
  warnings?: string[];
  warningCodes?: string[];
  output: string;
}

const PROMOTE_BLOCKING_WARNING_CODES = new Set(['LOCAL_TARGET_AHEAD', 'REMOTE_BASE_UNVERIFIED']);

export function buildMergeResultState(
  res: MergeApiResponseLike,
  ctx: { requestBranchName?: string; requestBaseBranch?: string }
): MergeResultState {
  const isPushFailed = res.pushStatus === 'failed';
  const isPushUnknown = res.pushStatus === 'unknown';
  const isPushIncomplete = isPushFailed || isPushUnknown;
  const warningList = Array.isArray(res.warnings) ? res.warnings.filter(Boolean) : [];
  const warningCodes = Array.isArray(res.warningCodes) ? res.warningCodes : [];
  const localPresent = Boolean(res.localMerged || res.localResultPresent);
  const shaSuffix = res.targetSha ? `（${res.targetSha.slice(0, 7)}）` : '';

  let baseSummary: string;
  if (res.strategy === 'push-only') {
    if (isPushUnknown) {
      baseSummary = `本地 ${res.targetBranch}${shaSuffix} 已保留，但补推 origin/${res.targetBranch} 结果待确认，请检查远程后重试。`;
    } else if (isPushFailed) {
      baseSummary = `本地 ${res.targetBranch}${shaSuffix} 已保留，但补推 origin/${res.targetBranch} 失败（${
        res.retryablePush ? '可稍后重试「合并并推送」补推' : '请核对远程状态后手动处理'
      }）`;
    } else if (res.alreadyDelivered) {
      baseSummary = `远程 origin/${res.targetBranch} 已包含 ${res.sourceBranch}${shaSuffix}，无需重复推送`;
    } else {
      baseSummary = `已补推 origin/${res.targetBranch}（含 ${res.sourceBranch}${
        res.targetSha ? `，${res.targetSha.slice(0, 7)}` : ''
      }）`;
    }
  } else if (isPushUnknown) {
    baseSummary = `已本地合并 ${res.sourceBranch} → ${res.targetBranch}${shaSuffix}，但推送 origin/${res.targetBranch} 结果未知（连接中断或超时），请先确认远程状态再决定是否重试。`;
  } else if (isPushFailed) {
    baseSummary = `已本地合并 ${res.sourceBranch} → ${res.targetBranch}${shaSuffix}，但推送 origin/${res.targetBranch} 失败（${
      res.retryablePush ? '本地合并已保留，可重试「合并并推送」补推' : '请检查后手动推送'
    }）`;
  } else {
    const locNote =
      res.strategy === 'temporary-worktree'
        ? '（独立临时工作区完成，未切换主仓库）'
        : res.targetWorktreePath
          ? `（已原地更新：${res.targetWorktreePath}）`
          : '';
    baseSummary = `已将 ${res.sourceBranch} 合并到 ${res.targetBranch}${shaSuffix}${
      res.pushed ? ` 并推送 origin/${res.targetBranch}` : ''
    }${locNote}`;
  }

  const detailLines = [baseSummary];
  const rebaseLine = (res.output || '')
    .split(/\r?\n/)
    .find((line) => line.includes('已自动将隔离分支') && line.includes('rebase'));
  if (rebaseLine) {
    detailLines.push(rebaseLine.trim());
  }
  const seen = new Set(detailLines);
  for (const w of warningList) {
    const trimmed = w.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      detailLines.push(trimmed);
    }
  }
  if (isPushIncomplete && res.pushError) {
    const errTrim = res.pushError.trim();
    if (errTrim && !detailLines.some((l) => l.includes(errTrim))) {
      detailLines.push(`推送详情：${errTrim}`);
    }
  }

  const hasWarn = isPushIncomplete || warningList.length > 0;
  const hasBlockingWarn = warningCodes.some((c) => PROMOTE_BLOCKING_WARNING_CODES.has(c));
  const chipLabel = isPushUnknown
    ? '已合并 · 推送待确认'
    : isPushFailed
      ? '已合并 · 待推送'
      : hasWarn
        ? '已合并（含提示）'
        : '已合并';

  return {
    type: hasWarn ? 'warn' : 'ok',
    text: detailLines.join('\n'),
    chipLabel,
    localMerged: localPresent,
    sourceBranch: res.sourceBranch,
    targetBranch: res.targetBranch,
    targetSha: res.targetSha,
    canPromoteFromBase:
      !isPushIncomplete &&
      !hasBlockingWarn &&
      Boolean(ctx.requestBranchName && ctx.requestBaseBranch) &&
      res.sourceBranch === ctx.requestBranchName &&
      res.targetBranch === ctx.requestBaseBranch,
  };
}

export interface MrResultState {
  type: 'ok' | 'err';
  text: string;
  webUrl?: string;
}

export interface YunxiaoResultState {
  type: 'ok' | 'err';
  text: string;
}

export interface DeliveryFeedbackState {
  type: 'ok' | 'err';
  text: string;
}

export interface RunDeliveryState {
  submitting: string | null;
  commitResult: CommitResultState | null;
  mergeResult: MergeResultState | null;
  mrResult: MrResultState | null;
  yunxiaoResult: YunxiaoResultState | null;
  feedback: DeliveryFeedbackState | null;
  commentSynced: boolean;
  lastPostedComment: string;
}

const EMPTY_RUN_DELIVERY_STATE: RunDeliveryState = {
  submitting: null,
  commitResult: null,
  mergeResult: null,
  mrResult: null,
  yunxiaoResult: null,
  feedback: null,
  commentSynced: false,
  lastPostedComment: '',
};

type RunDeliveryListener = (next: RunDeliveryState, prev: RunDeliveryState) => void;

const deliveryStateByRun = new Map<string, RunDeliveryState>();
const deliveryListenersByRun = new Map<string, Set<RunDeliveryListener>>();

export function getRunDeliveryState(runId: string): RunDeliveryState {
  if (!runId) return EMPTY_RUN_DELIVERY_STATE;
  return deliveryStateByRun.get(runId) || EMPTY_RUN_DELIVERY_STATE;
}

export function patchRunDeliveryState(
  runId: string,
  patch: Partial<RunDeliveryState>
): RunDeliveryState {
  if (!runId) return EMPTY_RUN_DELIVERY_STATE;
  const prev = deliveryStateByRun.get(runId) || EMPTY_RUN_DELIVERY_STATE;
  const next: RunDeliveryState = { ...prev, ...patch };
  deliveryStateByRun.delete(runId);
  deliveryStateByRun.set(runId, next);
  if (deliveryStateByRun.size > MAX_DELIVERY_DRAFT_CACHE) {
    for (const [key, entry] of deliveryStateByRun.entries()) {
      if (key === runId) continue;
      if (entry.submitting !== null) continue;
      deliveryStateByRun.delete(key);
      if (deliveryStateByRun.size <= MAX_DELIVERY_DRAFT_CACHE) break;
    }
  }
  const listeners = deliveryListenersByRun.get(runId);
  if (listeners) {
    for (const listener of Array.from(listeners)) {
      listener(next, prev);
    }
  }
  return next;
}

export function subscribeRunDeliveryState(
  runId: string,
  listener: RunDeliveryListener
): () => void {
  if (!runId) return () => {};
  let set = deliveryListenersByRun.get(runId);
  if (!set) {
    set = new Set();
    deliveryListenersByRun.set(runId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      deliveryListenersByRun.delete(runId);
    }
  };
}

export function clearRunDeliveryDraft(runId: string): void {
  const prefix = `${runId}:`;
  for (const key of Array.from(deliveryDraftsByRun.keys())) {
    if (key === runId || key.startsWith(prefix)) {
      deliveryDraftsByRun.delete(key);
    }
  }
  for (const key of Array.from(deliveryStateByRun.keys())) {
    if (key === runId || key.startsWith(prefix)) {
      deliveryStateByRun.delete(key);
    }
  }
}
