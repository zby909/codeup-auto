import type { RunRecord, RunScreenshotItem, SafeTestEnvProfile, WorkitemPrefs } from '../types';
import { hasRunSupplementsClient, mergeConfirmedRunSnapshot } from './runContext';

export const MAX_BUG_EMBED_IMAGES = 4;
export const MAX_BUG_TOTAL_EMBED_BYTES = 3 * 1024 * 1024;

function compareRunRecency(a: RunRecord, b: RunRecord): number {
  if (a.updated_at !== b.updated_at) return a.updated_at - b.updated_at;
  if (a.created_at !== b.created_at) return a.created_at - b.created_at;
  return a.id.localeCompare(b.id);
}

/**
 * 3-axis monotonic merge of two confirmed snapshots for the SAME run ID:
 * - Runtime fields advance strictly by `(runtime_revision, updated_at)` so equal-timestamp snapshots NEVER roll back runtime state.
 * - Supplement draft fields (`user_notes`, `user_images`, `user_attachments`, `context_revision`) advance strictly by `context_revision`.
 * - Test verdict fields (`test_verdict`, `test_verdict_source`, `verdict_revision`) advance strictly by `verdict_revision`.
 */
export function mergeSameIdRunSnapshots(
  existing: RunRecord,
  candidate: RunRecord
): RunRecord {
  return mergeConfirmedRunSnapshot(existing, candidate);
}

function compareTestRunRecency(a: RunRecord, b: RunRecord): number {
  const aExec = a.test_executed_at || 0;
  const bExec = b.test_executed_at || 0;
  if (aExec !== bExec) return aExec - bExec;
  if (a.created_at !== b.created_at) return a.created_at - b.created_at;
  return a.id.localeCompare(b.id);
}

export function pickNextLatestRun(
  existing: RunRecord | null | undefined,
  candidate: RunRecord
): RunRecord {
  if (!existing) return candidate;
  if (existing.id === candidate.id) {
    return mergeSameIdRunSnapshots(existing, candidate);
  }
  return compareRunRecency(candidate, existing) >= 0 ? candidate : existing;
}

function isEligibleLatestTestRun(r: RunRecord): boolean {
  if ((r.test_executed_at || 0) <= 0) return false;
  if ((r.status === 'running' || r.status === 'queued') && !r.test_verdict) return false;
  return true;
}

/**
 * Matches backend SQL `getLatestTestRunsByWorkitem`:
 * - Only runs with `test_executed_at > 0` participate (plan runs stay excluded).
 * - In-progress retests (`status` in `running`/`queued` with empty `test_verdict`) do NOT replace
 *   the previous completed `latestTestRun`, so the sidebar can render "复测中 · 上次失败".
 * - If the current winning `existing` run itself becomes ineligible (e.g. same-ID continuation back
 *   to `running` with empty verdict), recompute the best remaining eligible run from `knownRuns`.
 */
export function pickNextLatestTestRun(
  existing: RunRecord | null | undefined,
  candidate: RunRecord,
  knownRuns?: RunRecord[]
): RunRecord | null | undefined {
  if (!isEligibleLatestTestRun(candidate)) {
    if (existing?.id === candidate.id) {
      if (candidate.updated_at < existing.updated_at) return existing;
      if (knownRuns && knownRuns.length > 0) {
        let best: RunRecord | null = null;
        for (const r of knownRuns) {
          if (r.workitem_id !== candidate.workitem_id || r.id === candidate.id) continue;
          if (!isEligibleLatestTestRun(r)) continue;
          if (!best || compareTestRunRecency(r, best) > 0) {
            best = r;
          }
        }
        return best;
      }
      return null;
    }
    return existing;
  }
  if (!existing) return candidate;
  if (existing.id === candidate.id) {
    return mergeSameIdRunSnapshots(existing, candidate);
  }
  return compareTestRunRecency(candidate, existing) >= 0 ? candidate : existing;
}

export function applyRunUpdateToListItem<
  T extends {
    latestRun?: RunRecord | null;
    latestTestRun?: RunRecord | null;
    hasCachedContext?: boolean;
  }
>(item: T, updated: RunRecord, knownRuns?: RunRecord[]): T {
  const nextLatestRun = pickNextLatestRun(item.latestRun, updated);
  const nextLatestTestRun = pickNextLatestTestRun(item.latestTestRun, updated, knownRuns);
  const nextHasCachedContext = nextLatestRun
    ? hasRunSupplementsClient(nextLatestRun)
    : item.hasCachedContext;
  if (
    nextLatestRun === item.latestRun &&
    nextLatestTestRun === item.latestTestRun &&
    nextHasCachedContext === item.hasCachedContext
  ) {
    return item;
  }
  return {
    ...item,
    latestRun: nextLatestRun,
    latestTestRun: nextLatestTestRun,
    ...(nextHasCachedContext !== undefined ? { hasCachedContext: nextHasCachedContext } : {}),
  };
}

/**
 * Evict a deleted run from a sidebar workitem/testcase card and recompute the best
 * remaining `latestRun` and `latestTestRun` from the remaining runs list.
 */
export function evictDeletedRunFromListItem<
  T extends {
    latestRun?: RunRecord | null;
    latestTestRun?: RunRecord | null;
    hasCachedContext?: boolean;
  }
>(
  item: T,
  workitemId: string,
  deletedRunId: string,
  remainingRuns: RunRecord[],
  fallbackHasPrefsSupplements?: boolean
): T {
  const hitLatest = item.latestRun?.id === deletedRunId;
  const hitTest = item.latestTestRun?.id === deletedRunId;
  if (!hitLatest && !hitTest) return item;

  let nextLatest: RunRecord | null | undefined = item.latestRun;
  let nextLatestTest: RunRecord | null | undefined = item.latestTestRun;

  if (hitLatest) {
    let best: RunRecord | null = null;
    for (const r of remainingRuns) {
      if (r.workitem_id !== workitemId || r.id === deletedRunId) continue;
      if (!best || compareRunRecency(r, best) > 0) {
        best = r;
      }
    }
    nextLatest = best;
  }

  if (hitTest) {
    let bestTest: RunRecord | null = null;
    for (const r of remainingRuns) {
      if (r.workitem_id !== workitemId || r.id === deletedRunId) continue;
      if (!isEligibleLatestTestRun(r)) continue;
      if (!bestTest || compareTestRunRecency(r, bestTest) > 0) {
        bestTest = r;
      }
    }
    nextLatestTest = bestTest;
  }

  const nextHasCachedContext =
    item.hasCachedContext !== undefined
      ? nextLatest
        ? hasRunSupplementsClient(nextLatest)
        : Boolean(fallbackHasPrefsSupplements)
      : undefined;
  return {
    ...item,
    latestRun: nextLatest,
    latestTestRun: nextLatestTest,
    ...(nextHasCachedContext !== undefined ? { hasCachedContext: nextHasCachedContext } : {}),
  };
}

/**
 * Merge a background `listWorkitems()` refresh without resurrecting locally deleted runs,
 * dropping newer SSE-observed `latestRun` / `latestTestRun` snapshots, or reverting higher
 * `context_revision` supplement drafts when `updated_at` is equal.
 */
export function mergeWorkitemRefreshItem<
  T extends {
    latestRun?: RunRecord | null;
    latestTestRun?: RunRecord | null;
    hasCachedContext?: boolean;
  }
>(
  fresh: T,
  old: T | undefined,
  recentlyDeletedRunIds?: Set<string>,
  fallbackHasPrefsSupplements?: boolean
): T {
  const freshLatestWasDeleted = Boolean(
    fresh.latestRun && recentlyDeletedRunIds?.has(fresh.latestRun.id)
  );
  const freshLatest = fresh.latestRun && !freshLatestWasDeleted ? fresh.latestRun : null;
  const freshLatestTestWasDeleted = Boolean(
    fresh.latestTestRun && recentlyDeletedRunIds?.has(fresh.latestTestRun.id)
  );
  const freshLatestTest =
    fresh.latestTestRun && !freshLatestTestWasDeleted ? fresh.latestTestRun : null;

  let nextLatest = freshLatest;
  if (old?.latestRun && !recentlyDeletedRunIds?.has(old.latestRun.id)) {
    if (freshLatest) {
      if (old.latestRun.id === freshLatest.id) {
        nextLatest = mergeSameIdRunSnapshots(old.latestRun, freshLatest);
      } else if (compareRunRecency(old.latestRun, freshLatest) > 0) {
        nextLatest = old.latestRun;
      }
    } else if (freshLatestWasDeleted) {
      // Stale server refresh still referenced the deleted run; preserve our locally restored history run!
      nextLatest = old.latestRun;
    }
  }

  let nextLatestTest = freshLatestTest;
  if (old?.latestTestRun && !recentlyDeletedRunIds?.has(old.latestTestRun.id)) {
    if (freshLatestTest && old.latestTestRun.id === freshLatestTest.id) {
      nextLatestTest = mergeSameIdRunSnapshots(old.latestTestRun, freshLatestTest);
    } else if (
      (!freshLatestTest || compareTestRunRecency(old.latestTestRun, freshLatestTest) > 0) &&
      (freshLatest || freshLatestTest || freshLatestWasDeleted || freshLatestTestWasDeleted)
    ) {
      nextLatestTest = old.latestTestRun;
    }
  }

  const nextHasCachedContext =
    fresh.hasCachedContext !== undefined || old?.hasCachedContext !== undefined
      ? nextLatest
        ? hasRunSupplementsClient(nextLatest)
        : freshLatestWasDeleted
          ? Boolean(fallbackHasPrefsSupplements)
          : fresh.hasCachedContext !== undefined
            ? fresh.hasCachedContext
            : Boolean(fallbackHasPrefsSupplements)
      : undefined;

  if (
    nextLatest === fresh.latestRun &&
    nextLatestTest === fresh.latestTestRun &&
    nextHasCachedContext === fresh.hasCachedContext
  ) {
    return fresh;
  }
  return {
    ...fresh,
    latestRun: nextLatest,
    latestTestRun: nextLatestTest,
    ...(nextHasCachedContext !== undefined ? { hasCachedContext: nextHasCachedContext } : {}),
  };
}

/**
 * Stable scope key for the currently committed workitem list (profile/mode + project + sprint).
 */
export function makeWorkitemScopeKey(
  profileScope: string,
  projectId: string,
  sprintId: string
): string {
  return `${profileScope}\0${projectId}\0${sprintId}`;
}

/**
 * When a same-scope workitem refresh returns a partial page or Yunxiao error, retain previously
 * loaded remote items not present in the truncated batch while still letting local tasks reflect
 * the authoritative SQLite response. Never mix remote items across different scopes.
 */
export function preservePartialRefreshWorkitems<T extends { id: string; isLocal?: boolean }>(
  prev: T[],
  refreshed: T[],
  opts?: { partial?: boolean; yunxiaoError?: string; sameScope?: boolean }
): T[] {
  if (opts?.sameScope === false || (!opts?.partial && !opts?.yunxiaoError)) return refreshed;
  const present = new Set(refreshed.map((item) => item.id));
  return refreshed.concat(prev.filter((item) => !item.isLocal && !present.has(item.id)));
}

export function resolveRetestTestEnvChoice(params: {
  workitemPrefs?: WorkitemPrefs | null;
  sourceRun: Pick<RunRecord, 'test_env_id' | 'test_env_name'>;
  testEnvProfiles: Array<Pick<SafeTestEnvProfile, 'id' | 'name'>>;
}): { envId: string; envName: string; missingHint: string } {
  const { workitemPrefs, sourceRun, testEnvProfiles } = params;
  const findEnv = (id: string) => testEnvProfiles.find((e) => e.id === id);

  // Explicit task preference (including '' = "不使用（通用模式）") takes highest priority
  if (workitemPrefs && workitemPrefs.test_env_id !== undefined) {
    const prefId = (workitemPrefs.test_env_id || '').trim();
    if (!prefId) {
      return { envId: '', envName: '', missingHint: '' };
    }
    const found = findEnv(prefId);
    if (found) {
      return { envId: found.id, envName: found.name, missingHint: '' };
    }
    return {
      envId: '',
      envName: '',
      missingHint: '当前任务配置的测试环境已被删除，本次复测未注入测试环境',
    };
  }

  // No explicit task preference saved -> inherit sourceRun's test environment
  const srcId = (sourceRun.test_env_id || '').trim();
  if (srcId) {
    const found = findEnv(srcId);
    if (found) {
      return { envId: found.id, envName: found.name, missingHint: '' };
    }
    return {
      envId: '',
      envName: '',
      missingHint: `原测试环境「${sourceRun.test_env_name || srcId}」已被删除，本次复测未注入测试环境`,
    };
  }

  return { envId: '', envName: '', missingHint: '' };
}

export function pickInitialBugScreenshots(
  shots: RunScreenshotItem[],
  opts: { isScratchRun: boolean; hasReportEventSeq: boolean }
): string[] {
  // When triggered from a specific AI reply card (`reportEventSeq` specified), OR on a bound code repo,
  // auto-select ONLY screenshots explicitly referenced by that report (never other rounds or repo assets).
  // When opened from the top bar on an independent scratch sandbox (no single reply scoped), allow workspace fallback.
  const ordered =
    opts.hasReportEventSeq || !opts.isScratchRun
      ? shots.filter((s) => s.source === 'referenced')
      : shots;
  const picked: string[] = [];
  let totalBytes = 0;
  for (const shot of ordered) {
    if (picked.length >= MAX_BUG_EMBED_IMAGES) break;
    if (!shot.canEmbedBase64) continue;
    if (totalBytes + shot.size > MAX_BUG_TOTAL_EMBED_BYTES) continue;
    picked.push(shot.path);
    totalBytes += shot.size;
  }
  return picked;
}

export interface RescannedBugScreenshotsResult {
  nextSelectedPaths: string[];
  newShotsCount: number;
  removedSelectedCount: number;
  changedSelectedNames: string[];
}

/**
 * Reconcile user's manual screenshot selection on manual "重新扫描":
 * - Preserves every still-existing, embeddable screenshot the user kept checked (NEVER re-checks user-unchecked items).
 * - Leaves newly discovered screenshots unchecked and reports `newShotsCount`.
 * - Flags any already-selected screenshot whose `mtime` or `size` changed on disk since the previous scan.
 */
export function reconcileRescannedBugScreenshots(params: {
  prevScreenshots: RunScreenshotItem[];
  prevSelectedPaths: string[];
  nextScreenshots: RunScreenshotItem[];
}): RescannedBugScreenshotsResult {
  const { prevScreenshots, prevSelectedPaths, nextScreenshots } = params;
  const prevByPath = new Map(prevScreenshots.map((s) => [s.path, s]));
  const nextByPath = new Map(nextScreenshots.map((s) => [s.path, s]));

  const nextSelectedPaths: string[] = [];
  const changedSelectedNames: string[] = [];
  let removedSelectedCount = 0;

  for (const p of prevSelectedPaths) {
    const nextShot = nextByPath.get(p);
    if (!nextShot || !nextShot.canEmbedBase64) {
      removedSelectedCount += 1;
      continue;
    }
    nextSelectedPaths.push(p);
    const prevShot = prevByPath.get(p);
    if (prevShot && (prevShot.mtime !== nextShot.mtime || prevShot.size !== nextShot.size)) {
      changedSelectedNames.push(nextShot.name);
    }
  }

  let newShotsCount = 0;
  for (const s of nextScreenshots) {
    if (!prevByPath.has(s.path)) {
      newShotsCount += 1;
    }
  }

  return {
    nextSelectedPaths,
    newShotsCount,
    removedSelectedCount,
    changedSelectedNames,
  };
}
