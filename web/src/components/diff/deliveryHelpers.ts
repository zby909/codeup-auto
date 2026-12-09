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

export function isReleaseBranchName(branch: string): boolean {
  return /^release\/.*/i.test(normalizeLocalBranch(branch));
}

export function isHardProtectedBranchName(branch: string): boolean {
  return /^(main|master|production|prod\/.*)$/i.test(normalizeLocalBranch(branch));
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

export function clearRunDeliveryDraft(runId: string): void {
  deliveryDraftsByRun.delete(runId);
}
