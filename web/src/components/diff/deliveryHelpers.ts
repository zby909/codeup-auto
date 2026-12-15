export const REVIEW_PROMPT_PRESETS: Array<{ label: string; text: string }> = [
  {
    label: '禁止过度防御',
    text: '严禁过度防御性编程：不要为极窄时序窗口或低概率假设场景扩写兜底代码，禁止顺着上轮修复继续套娃加复杂度，也不要为小概率边界去牵连改动无关组件；修补成本远大于收益的边缘风险请直接放行或采用最简局部方案。',
  },
  {
    label: '只查阻塞 Bug 忽略风格',
    text: '仅报告会导致功能错误、数据错乱、类型报错或回归的阻塞问题，忽略纯代码风格偏好。',
  },
  {
    label: '核对需求有无遗漏',
    text: '逐条核对本次代码改动是否完整覆盖工作项需求与验收点，指出任何遗漏或偏差。',
  },
  {
    label: '严查空值与边界态',
    text: '重点检查空数据、分页切换、异步竞态、接口失败重试与权限边界，防止运行时崩溃。',
  },
  {
    label: '检查性能与重复请求',
    text: '重点排查是否存在不必要的重复接口请求、全量重渲染或内存/监听泄漏风险。',
  },
];

export function parseEventMeta(raw?: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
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
  type: 'ok' | 'err';
  text: string;
  canPromoteFromBase?: boolean;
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

export interface CheckResultState {
  exitCode: number;
  output: string;
  durationMs: number;
}

export interface RunDeliveryState {
  submitting: string | null;
  checking: boolean;
  checkResult: CheckResultState | null;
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
  checking: false,
  checkResult: null,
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
      if (entry.submitting !== null || entry.checking) continue;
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
  deliveryDraftsByRun.delete(runId);
  deliveryStateByRun.delete(runId);
}
