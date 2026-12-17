import type { RunRecord, RunScreenshotItem, SafeTestEnvProfile, WorkitemPrefs } from '../types';

export const MAX_BUG_EMBED_IMAGES = 4;
export const MAX_BUG_TOTAL_EMBED_BYTES = 3 * 1024 * 1024;

function compareRunRecency(a: RunRecord, b: RunRecord): number {
  if (a.updated_at !== b.updated_at) return a.updated_at - b.updated_at;
  if (a.created_at !== b.created_at) return a.created_at - b.created_at;
  return a.id.localeCompare(b.id);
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
    return candidate.updated_at >= existing.updated_at ? candidate : existing;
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
    return candidate.updated_at >= existing.updated_at ? candidate : existing;
  }
  return compareTestRunRecency(candidate, existing) >= 0 ? candidate : existing;
}

export function applyRunUpdateToListItem<
  T extends { latestRun?: RunRecord | null; latestTestRun?: RunRecord | null }
>(item: T, updated: RunRecord, knownRuns?: RunRecord[]): T {
  const nextLatestRun = pickNextLatestRun(item.latestRun, updated);
  const nextLatestTestRun = pickNextLatestTestRun(item.latestTestRun, updated, knownRuns);
  if (nextLatestRun === item.latestRun && nextLatestTestRun === item.latestTestRun) {
    return item;
  }
  return {
    ...item,
    latestRun: nextLatestRun,
    latestTestRun: nextLatestTestRun,
  };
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
