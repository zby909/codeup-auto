import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  MERGE_WORKTREES_DIR,
  normalizePathForCompare,
  type BranchProtectionRules,
} from '../config.js';
import { listRepos } from '../db/index.js';
import {
  createHttpError,
  isPathOverlapping,
  redactSecretsInGitText,
  runGit,
  writeJsonFileAtomic,
} from './exec.js';
import { inspectGitWorkspaceStatus } from './status.js';

export interface MergeBranchesLocalOptions {
  repoLocalPath: string;
  sourceBranch: string;
  targetBranch: string;
  pushTarget: boolean;
  allowReleaseTarget?: boolean;
  sourceWorktreePath?: string;
  /** When true, fail closed if sourceWorktreePath vanishes or cannot be verified */
  requireSourceWorktree?: boolean;
  expectedRunId?: string;
  skipAutoRebase?: boolean;
  branchRules?: BranchProtectionRules;
  /** Invoked synchronously right after formal merge locks are acquired (e.g. re-check updater/repo) */
  beforeMutateGuard?: () => void;
}

export type MergeExecutionStrategy = 'existing-worktree' | 'temporary-worktree' | 'push-only';
export type MergePushStatus = 'not-requested' | 'succeeded' | 'failed' | 'unknown';
export type MergeWarningCode =
  | 'LOCAL_TARGET_AHEAD'
  | 'REMOTE_BASE_UNVERIFIED'
  | 'RECEIPT_SAVE_FAILED'
  | 'TEMP_CLEANUP_PENDING'
  | 'RECORD_PERSIST_FAILED';

export interface MergeSideEffects {
  sourceBeforeSha?: string;
  sourceAfterSha?: string;
  targetCreated?: boolean;
  targetFastForwarded?: boolean;
  targetAfterSha?: string;
  localMerged?: boolean;
  cleanupPending?: boolean;
}

export interface MergeBranchesLocalResult {
  sourceBranch: string;
  targetBranch: string;
  pushed: boolean;
  strategy: MergeExecutionStrategy;
  localMerged: boolean;
  localResultPresent?: boolean;
  pushPerformed?: boolean;
  alreadyDelivered?: boolean;
  pushStatus: MergePushStatus;
  targetWorktreePath?: string;
  sourceSha?: string;
  targetSha?: string;
  retryablePush?: boolean;
  pushError?: string;
  warnings?: string[];
  warningCodes?: MergeWarningCode[];
  sideEffects?: MergeSideEffects;
  /** @deprecated 主仓库不再临时切换分支 */
  restoredBranch?: string;
  output: string;
}

export interface LocalMergeReceiptV2 {
  version: 2;
  repoCommonDir: string;
  repoIdentityHash: string;
  sourceBranch: string;
  sourceSha: string;
  targetBranch: string;
  targetBeforeSha: string;
  targetHeadSha: string;
  remoteBeforeSha: string;
  remoteUrlHash: string;
  pushUrlHash: string;
  hadPreexistingLocalAhead: boolean;
  eligibleForPushRetry: boolean;
  mergedAt: number;
}

export interface StoredMergeReceiptEntry {
  version?: number;
  repoCommonDir?: string;
  repoIdentityHash?: string;
  sourceBranch?: string;
  sourceSha?: string;
  targetBranch?: string;
  targetBeforeSha?: string;
  targetHeadSha?: string;
  remoteBeforeSha?: string;
  remoteUrlHash?: string;
  pushUrlHash?: string;
  hadPreexistingLocalAhead?: boolean;
  eligibleForPushRetry?: boolean;
  mergedAt?: number;
}

export type TemporaryMergeWorktreePhase =
  | 'planned'
  | 'adding'
  | 'registered'
  | 'merging'
  | 'cleanup-pending'
  | 'manual-review';

export interface TemporaryMergeWorktreeRecord {
  operationId: string;
  repoLocalPath: string;
  repoCommonDir: string;
  repoIdentityHash: string;
  worktreePath: string;
  targetBranch: string;
  ownerToken: string;
  phase?: TemporaryMergeWorktreePhase;
  expectedBaselineSha?: string;
  expectedMergeSourceSha?: string;
  lastCleanupError?: string;
  createdAt: number;
}

export interface OrphanMergeCleanupDetail {
  worktreePath: string;
  targetBranch: string;
  phase: string;
  status: 'removed' | 'remaining';
  reason?: string;
}

export interface OrphanMergeCleanupResult {
  removed: number;
  remaining: number;
  details: OrphanMergeCleanupDetail[];
}

export const MERGE_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MERGE_QUARANTINE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MERGE_RECEIPTS_FILE = path.join(DATA_DIR, 'merge-receipts.json');
export const MERGE_QUARANTINE_FILE = path.join(DATA_DIR, 'merge-quarantine.json');
export const MERGE_WORKTREE_REGISTRY_FILE = path.join(DATA_DIR, 'merge-worktrees-registry.json');
export const activeMergeWorktreePaths = new Set<string>();
const inMemoryQuarantinedShas = new Map<string, QuarantinedRebaseEntry>();
const quarantineWriteFailedRepos = new Map<string, string>();

export interface QuarantinedRebaseEntry {
  repoCommonDir: string;
  sourceBranch: string;
  taintedSha: string;
  origSha: string;
  baselineSha: string;
  reason: string;
  quarantinedAt: number;
}

export function readMergeQuarantineStrict(): {
  ok: boolean;
  entries: Record<string, QuarantinedRebaseEntry>;
  error?: string;
} {
  try {
    const raw = fs.readFileSync(MERGE_QUARANTINE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, entries: {}, error: 'merge-quarantine.json 格式异常（非对象）' };
    }
    const fresh: Record<string, QuarantinedRebaseEntry> = {};
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        return { ok: false, entries: {}, error: `隔离记录条目 "${k}" 格式损坏（非对象）` };
      }
      const rec = v as Partial<QuarantinedRebaseEntry>;
      const hasValidShape =
        typeof rec.repoCommonDir === 'string' &&
        rec.repoCommonDir.trim().length > 0 &&
        typeof rec.sourceBranch === 'string' &&
        rec.sourceBranch.trim().length > 0 &&
        typeof rec.taintedSha === 'string' &&
        rec.taintedSha.trim().length > 0 &&
        typeof rec.origSha === 'string' &&
        rec.origSha.trim().length > 0 &&
        typeof rec.quarantinedAt === 'number' &&
        Number.isFinite(rec.quarantinedAt);
      if (!hasValidShape) {
        return {
          ok: false,
          entries: {},
          error: `隔离记录条目 "${k}" 缺少必要字段或字段类型异常`,
        };
      }
      if (now - rec.quarantinedAt! <= MERGE_QUARANTINE_TTL_MS) {
        fresh[k] = rec as QuarantinedRebaseEntry;
      }
    }
    return { ok: true, entries: fresh };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: true, entries: {} };
    return { ok: false, entries: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

export function recordQuarantinedSourceSha(entry: QuarantinedRebaseEntry): { ok: true } | { ok: false; error: string } {
  const loaded = readMergeQuarantineStrict();
  if (!loaded.ok) {
    return { ok: false, error: loaded.error || '无法读取隔离记录文件' };
  }
  const key = `${entry.repoCommonDir}|${entry.sourceBranch}`;
  loaded.entries[key] = entry;
  try {
    writeJsonFileAtomic(MERGE_QUARANTINE_FILE, loaded.entries);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function clearQuarantinedSourceBranchIfDifferent(
  repoCommonDir: string,
  sourceBranch: string,
  currentSourceSha: string
): void {
  const wildcardMemKey = `${repoCommonDir}|branch:${sourceBranch}`;
  const memWildcard = inMemoryQuarantinedShas.get(wildcardMemKey);
  if (memWildcard && memWildcard.origSha && currentSourceSha === memWildcard.origSha) {
    inMemoryQuarantinedShas.delete(wildcardMemKey);
  }
  const loaded = readMergeQuarantineStrict();
  if (!loaded.ok) return;
  const key = `${repoCommonDir}|${sourceBranch}`;
  const existing = loaded.entries[key];
  if (!existing) return;
  const shouldClear =
    existing.taintedSha === '*'
      ? Boolean(existing.origSha) && currentSourceSha === existing.origSha
      : existing.taintedSha !== currentSourceSha;
  if (shouldClear) {
    delete loaded.entries[key];
    try {
      writeJsonFileAtomic(MERGE_QUARANTINE_FILE, loaded.entries);
    } catch {
      // non-fatal
    }
  }
}

function formatQuarantineBlockedError(
  sourceBranch: string,
  currentSourceSha: string,
  entry: QuarantinedRebaseEntry,
  inMemoryOnly: boolean
): Error & { status: number } {
  const shaLabel = currentSourceSha ? currentSourceSha.slice(0, 7) : '未知提交';
  const origHint = entry.origSha ? entry.origSha.slice(0, 7) : '原提交';
  const scopeLabel = inMemoryOnly ? '内存隔离' : '隔离';
  if (entry.taintedSha === '*') {
    return createHttpError(
      `合并/推送拦截：源分支 "${sourceBranch}" 在前一次自动 rebase 异常后处于待核验${scopeLabel}状态（${entry.reason}），当前提交 ${shaLabel} 尚未确认恢复到原提交 ${origHint}。\n请先在终端核对 git status / git log，确认无误或执行 git reset --hard ${origHint} 恢复后再重新合并/推送。`,
      409
    );
  }
  return createHttpError(
    `合并/推送拦截：源分支 "${sourceBranch}" 当前提交 ${shaLabel} 命中或包含前一次自动 rebase 校验失败后已被${scopeLabel}的异常提交 ${entry.taintedSha.slice(
      0,
      7
    )}（${entry.reason}）。为防止异常提交被推送，已拒绝本次合并/推送。\n请先在终端核对 git log/diff，或执行 git reset --hard ${origHint} 恢复原提交后再重新操作。`,
    409
  );
}

function matchesQuarantineEntry(
  entry: QuarantinedRebaseEntry,
  repoCommonDir: string,
  sourceBranch: string,
  currentSourceSha: string
): boolean {
  if (entry.repoCommonDir !== repoCommonDir) return false;
  if (entry.taintedSha === '*') {
    if (entry.sourceBranch !== sourceBranch) return false;
    return !currentSourceSha || currentSourceSha !== entry.origSha;
  }
  return Boolean(currentSourceSha) && entry.taintedSha === currentSourceSha;
}

export function assertSourceShaNotQuarantined(
  repoCommonDir: string,
  sourceBranch: string,
  currentSourceSha: string
): void {
  const writeFailedReason = quarantineWriteFailedRepos.get(repoCommonDir);
  if (writeFailedReason) {
    throw createHttpError(
      `合并/推送拦截：该仓库前一次自动 rebase 校验失败且未能持久化磁盘隔离记录（${writeFailedReason}）。为防止受污染提交被绕过重试，当前进程已锁定该仓库自动合并与推送，请先在终端核对源分支历史并检查磁盘权限后再重试。`,
      409
    );
  }
  for (const memEntry of inMemoryQuarantinedShas.values()) {
    if (matchesQuarantineEntry(memEntry, repoCommonDir, sourceBranch, currentSourceSha)) {
      throw formatQuarantineBlockedError(sourceBranch, currentSourceSha, memEntry, true);
    }
  }
  const loaded = readMergeQuarantineStrict();
  if (!loaded.ok) {
    throw createHttpError(
      `无法读取自动 rebase 隔离记录文件（${loaded.error || '文件损坏'}），为避免推送异常提交已拦截操作。请检查或清理 ${MERGE_QUARANTINE_FILE} 后重试。`,
      409
    );
  }
  for (const entry of Object.values(loaded.entries)) {
    if (matchesQuarantineEntry(entry, repoCommonDir, sourceBranch, currentSourceSha)) {
      throw formatQuarantineBlockedError(sourceBranch, currentSourceSha, entry, false);
    }
  }
}

/**
 * Shared delivery guard for BOTH `mergeBranchesLocal` and `commitAndPushWorktree`:
 * checks exact SHA match, wildcard unverified-rebase branch quarantine, disk write-failure lock,
 * AND ancestry (blocking new commits stacked on top of an already-quarantined commit).
 */
export async function assertWorktreeNotQuarantinedForDelivery(
  worktreePath: string,
  repoCommonDir: string,
  sourceBranch: string,
  headSha: string,
  opts?: { allowUnborn?: boolean }
): Promise<void> {
  if (!repoCommonDir) {
    throw createHttpError(
      '无法获取当前仓库的 Git common-dir，已拦截本次合并/推送以确保安全隔离校验生效',
      409
    );
  }
  if (!worktreePath) {
    throw createHttpError(
      '无法确定工作区目录，已拦截本次合并/推送以确保安全隔离校验生效',
      409
    );
  }
  assertSourceShaNotQuarantined(repoCommonDir, sourceBranch, headSha);
  if (!headSha) {
    if (opts?.allowUnborn) return;
    throw createHttpError(
      '无法读取当前提交 SHA，已拦截本次合并/推送以确保安全隔离校验生效',
      409
    );
  }

  const concreteEntries: Array<{ entry: QuarantinedRebaseEntry; inMemoryOnly: boolean }> = [];
  const seenShas = new Set<string>();
  for (const memEntry of inMemoryQuarantinedShas.values()) {
    if (memEntry.repoCommonDir !== repoCommonDir || memEntry.taintedSha === '*') continue;
    if (seenShas.has(memEntry.taintedSha)) continue;
    seenShas.add(memEntry.taintedSha);
    concreteEntries.push({ entry: memEntry, inMemoryOnly: true });
  }
  const loaded = readMergeQuarantineStrict();
  if (!loaded.ok) {
    throw createHttpError(
      `无法读取自动 rebase 隔离记录文件（${loaded.error || '文件损坏'}），为避免推送异常提交已拦截操作。请检查或清理 ${MERGE_QUARANTINE_FILE} 后重试。`,
      409
    );
  }
  for (const entry of Object.values(loaded.entries)) {
    if (entry.repoCommonDir !== repoCommonDir || entry.taintedSha === '*') continue;
    if (seenShas.has(entry.taintedSha)) continue;
    seenShas.add(entry.taintedSha);
    concreteEntries.push({ entry, inMemoryOnly: false });
  }

  for (const { entry, inMemoryOnly } of concreteEntries) {
    const ancRes = await runGit(
      worktreePath,
      ['merge-base', '--is-ancestor', entry.taintedSha, headSha],
      8_000
    );
    if (!ancRes.executionError && ancRes.exitCode === 0) {
      throw formatQuarantineBlockedError(sourceBranch, headSha, entry, inMemoryOnly);
    }
    if (!ancRes.executionError && ancRes.exitCode === 1) {
      continue;
    }
    throw createHttpError(
      `无法核验当前提交 ${headSha.slice(0, 7)} 是否包含已隔离提交 ${entry.taintedSha.slice(0, 7)}（Git 退出码 ${ancRes.exitCode}${ancRes.executionError ? ` / ${ancRes.executionError}` : ''}），为安全起见已拦截本次合并/推送。请检查仓库对象完整性或核对 ${MERGE_QUARANTINE_FILE} 后重试。`,
      409
    );
  }
}

/**
 * Fail-closed quarantine when auto-rebase fails with unverified rollback or unreadable post-rebase SHA.
 * Preserves the working tree untouched (no `git reset --hard`) and locks the source branch until
 * restored to `origSha` or manually inspected.
 */
export function quarantineSourceBranchUnverified(opts: {
  repoCommonDir: string;
  sourceBranch: string;
  origSha: string;
  baselineSha: string;
  reason: string;
}): { persisted: boolean; note: string } {
  const entry: QuarantinedRebaseEntry = {
    repoCommonDir: opts.repoCommonDir,
    sourceBranch: opts.sourceBranch,
    taintedSha: '*',
    origSha: opts.origSha,
    baselineSha: opts.baselineSha,
    reason: opts.reason,
    quarantinedAt: Date.now(),
  };
  inMemoryQuarantinedShas.set(`${opts.repoCommonDir}|branch:${opts.sourceBranch}`, entry);

  const diskRes = recordQuarantinedSourceSha(entry);
  if (diskRes.ok) {
    return {
      persisted: true,
      note: `\n已将该源分支 "${opts.sourceBranch}" 置入待核验隔离状态（原提交 ${opts.origSha.slice(
        0,
        7
      )}），未核对或恢复前将自动拦截后续合并与推送。`,
    };
  }

  const safeErr = redactSecretsInGitText(diskRes.error || '磁盘写入失败');
  quarantineWriteFailedRepos.set(opts.repoCommonDir, safeErr);
  console.warn(
    `[codeup-auto] Failed to persist unverified-rebase quarantine for branch=${opts.sourceBranch}: ${safeErr}`
  );
  return {
    persisted: false,
    note: `\n⚠️ 写入磁盘隔离记录失败（${safeErr}），当前进程已内存锁定该仓库自动合并与推送，已保留现场未执行强制回滚；请先在终端检查工作区状态。`,
  };
}

export async function quarantineRebasedSourceOrFailClosed(opts: {
  entry: QuarantinedRebaseEntry;
  sourceWtPath: string;
}): Promise<{ persisted: boolean; resetRestored: boolean; note: string }> {
  const { entry, sourceWtPath } = opts;
  const memKey = `${entry.repoCommonDir}|${entry.taintedSha}`;
  inMemoryQuarantinedShas.set(memKey, entry);

  const diskRes = recordQuarantinedSourceSha(entry);
  if (diskRes.ok) {
    return { persisted: true, resetRestored: false, note: '' };
  }

  const safeErr = redactSecretsInGitText(diskRes.error || '磁盘写入失败');
  quarantineWriteFailedRepos.set(entry.repoCommonDir, safeErr);
  console.warn(
    `[codeup-auto] Failed to persist merge quarantine for branch=${entry.sourceBranch} sha=${entry.taintedSha.slice(0, 7)}: ${safeErr}`
  );

  // Best-effort safe reset back to origSha ONLY when the source worktree is still on
  // the exact tainted branch/HEAD with a clean working tree (never discard user edits).
  let resetRestored = false;
  try {
    const expectedRef = `refs/heads/${entry.sourceBranch}`;
    const [symRes, headRes, st] = await Promise.all([
      runGit(sourceWtPath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
      runGit(sourceWtPath, ['rev-parse', '--verify', 'HEAD'], 8_000),
      inspectGitWorkspaceStatus(sourceWtPath, 1, 8_000),
    ]);
    if (
      !symRes.executionError &&
      symRes.exitCode === 0 &&
      symRes.stdout.trim() === expectedRef &&
      !headRes.executionError &&
      headRes.exitCode === 0 &&
      headRes.stdout.trim() === entry.taintedSha &&
      st.state === 'clean'
    ) {
      const resetRes = await runGit(sourceWtPath, ['reset', '--hard', entry.origSha], 15_000);
      if (!resetRes.executionError && resetRes.exitCode === 0) {
        const verifyHead = await runGit(sourceWtPath, ['rev-parse', '--verify', 'HEAD'], 8_000);
        if (
          !verifyHead.executionError &&
          verifyHead.exitCode === 0 &&
          verifyHead.stdout.trim() === entry.origSha
        ) {
          resetRestored = true;
        }
      }
    }
  } catch {
    resetRestored = false;
  }

  const note = resetRestored
    ? `\n⚠️ 写入磁盘隔离记录失败（${safeErr}），已内存锁定该仓库自动合并并安全回滚源分支回原提交 ${entry.origSha.slice(0, 7)}；请先检查磁盘权限与工作区状态。`
    : `\n⚠️ 写入磁盘隔离记录失败（${safeErr}），当前进程已内存锁定该仓库自动合并以阻止重试绕过；请先在终端核对 git log/diff 或手动执行 git reset --hard ${entry.origSha.slice(0, 7)}。`;
  return { persisted: false, resetRestored, note };
}

export interface MergeArtifactsManualReviewItem {
  worktreePath: string;
  targetBranch: string;
  phase: string;
  reason: string;
  createdAt: number;
}

export interface MergeArtifactsQuarantineItem {
  sourceBranch: string;
  taintedSha: string;
  origSha: string;
  reason: string;
  quarantinedAt: number;
}

export interface MergeArtifactsSummary {
  mergeWorktreesBytes: number;
  mergeWorktreesCount: number;
  cleanableOrphanCount: number;
  manualReviewItems: MergeArtifactsManualReviewItem[];
  receiptCount: number;
  receiptFileBytes: number;
  quarantineItems: MergeArtifactsQuarantineItem[];
  inMemoryQuarantinedCount: number;
  writeFailedRepoCount: number;
  warnings: string[];
}

function measureDirSizeSyncShallowSafe(dirPath: string): number {
  let total = 0;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          total += st.size;
        }
      } catch {
        // ignore unreadable entry
      }
    }
  }
  return total;
}

export function getMergeArtifactsSummary(): MergeArtifactsSummary {
  const warnings: string[] = [];
  let mergeWorktreesBytes = 0;
  let mergeWorktreesCount = 0;

  if (fs.existsSync(MERGE_WORKTREES_DIR)) {
    try {
      const entries = fs.readdirSync(MERGE_WORKTREES_DIR, { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(MERGE_WORKTREES_DIR, ent.name);
        try {
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink()) continue;
          mergeWorktreesCount++;
          mergeWorktreesBytes += st.isDirectory() ? measureDirSizeSyncShallowSafe(full) : st.size;
        } catch {
          // ignore
        }
      }
    } catch (err) {
      warnings.push(
        `读取临时合并工作区目录失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const manualReviewItems: MergeArtifactsManualReviewItem[] = [];
  let cleanableOrphanCount = 0;
  const regLoaded = readMergeWorktreeRegistryStrict();
  if (!regLoaded.ok) {
    warnings.push(`合并工作区登记表异常：${regLoaded.error || '文件损坏'}`);
  } else {
    for (const rec of Object.values(regLoaded.records)) {
      const wtKey = normalizePathForCompare(rec.worktreePath);
      if (activeMergeWorktreePaths.has(wtKey)) continue;
      if (rec.phase === 'manual-review') {
        manualReviewItems.push({
          worktreePath: rec.worktreePath,
          targetBranch: rec.targetBranch,
          phase: rec.phase,
          reason: rec.lastCleanupError || '合并或回滚过程需人工核对确认',
          createdAt: rec.createdAt,
        });
      } else {
        cleanableOrphanCount++;
      }
    }
  }

  let receiptCount = 0;
  let receiptFileBytes = 0;
  try {
    if (fs.existsSync(MERGE_RECEIPTS_FILE)) {
      receiptFileBytes = fs.lstatSync(MERGE_RECEIPTS_FILE).size;
    }
  } catch {
    // ignore
  }
  const receiptsLoaded = readMergeReceiptsStrict();
  if (!receiptsLoaded.ok) {
    warnings.push(`合并凭据文件异常：${receiptsLoaded.error || '文件损坏'}`);
  } else {
    receiptCount = Object.keys(receiptsLoaded.receipts).length;
  }

  const quarantineItems: MergeArtifactsQuarantineItem[] = [];
  const seenQuarantine = new Set<string>();
  const qLoaded = readMergeQuarantineStrict();
  if (!qLoaded.ok) {
    warnings.push(`自动 rebase 隔离记录文件异常：${qLoaded.error || '文件损坏'}`);
  } else {
    for (const item of Object.values(qLoaded.entries)) {
      const dedupeKey = `${item.repoCommonDir}|${item.taintedSha}`;
      seenQuarantine.add(dedupeKey);
      quarantineItems.push({
        sourceBranch: item.sourceBranch,
        taintedSha: item.taintedSha,
        origSha: item.origSha,
        reason: item.reason,
        quarantinedAt: item.quarantinedAt,
      });
    }
  }
  for (const [k, item] of inMemoryQuarantinedShas.entries()) {
    if (seenQuarantine.has(k)) continue;
    quarantineItems.push({
      sourceBranch: item.sourceBranch,
      taintedSha: item.taintedSha,
      origSha: item.origSha,
      reason: `${item.reason}（仅内存隔离）`,
      quarantinedAt: item.quarantinedAt,
    });
  }
  if (quarantineWriteFailedRepos.size > 0) {
    warnings.push(
      `存在 ${quarantineWriteFailedRepos.size} 个仓库因隔离记录写盘失败处于当前进程合并锁定状态，请检查磁盘权限并核对源分支提交。`
    );
  }

  return {
    mergeWorktreesBytes,
    mergeWorktreesCount,
    cleanableOrphanCount,
    manualReviewItems,
    receiptCount,
    receiptFileBytes,
    quarantineItems,
    inMemoryQuarantinedCount: inMemoryQuarantinedShas.size,
    writeFailedRepoCount: quarantineWriteFailedRepos.size,
    warnings,
  };
}

export function isMergeRootSafeDirectory(): { ok: true; rootNorm: string } | { ok: false; reason: string } {
  try {
    const resolvedRoot = path.resolve(MERGE_WORKTREES_DIR);
    const st = fs.lstatSync(resolvedRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: 'merge_root_not_directory_or_symlink' };
    }
    return { ok: true, rootNorm: normalizePathForCompare(resolvedRoot) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { ok: false, reason: code === 'ENOENT' ? 'merge_root_missing' : `merge_root_lstat_error:${code || err}` };
  }
}

export function isManagedMergeWorktreePath(targetPath: string): boolean {
  if (!targetPath) return false;
  const rootNorm = normalizePathForCompare(MERGE_WORKTREES_DIR);
  const targetNorm = normalizePathForCompare(targetPath);
  const rel = path.relative(rootNorm, targetNorm);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  // Must be a strict direct child of MERGE_WORKTREES_DIR (no nested subdirectories).
  // (Symlink protection for the root and target entry itself is enforced via lstatSync
  //  in isMergeRootSafeDirectory() and verifyTempMergeWorktreeOwnership(); using canonical
  //  normalizePathForCompare avoids false negatives on Windows 8.3 short paths like BAOYI~1.ZHA.)
  if (rel.includes(path.sep) || rel.includes('/')) return false;
  return true;
}

export function isStoredReceiptFresh(v: StoredMergeReceiptEntry | undefined): v is StoredMergeReceiptEntry {
  return Boolean(
    v &&
      typeof v.mergedAt === 'number' &&
      Number.isFinite(v.mergedAt) &&
      Date.now() - v.mergedAt <= MERGE_RECEIPT_TTL_MS &&
      typeof v.sourceSha === 'string' &&
      v.sourceSha &&
      typeof v.targetHeadSha === 'string' &&
      v.targetHeadSha
  );
}

export function isStrictV2Receipt(v: StoredMergeReceiptEntry | undefined): v is LocalMergeReceiptV2 {
  return Boolean(
    isStoredReceiptFresh(v) &&
      v.version === 2 &&
      typeof v.repoCommonDir === 'string' &&
      v.repoCommonDir.length > 0 &&
      typeof v.repoIdentityHash === 'string' &&
      v.repoIdentityHash.length > 0 &&
      typeof v.sourceBranch === 'string' &&
      v.sourceBranch.length > 0 &&
      typeof v.targetBranch === 'string' &&
      v.targetBranch.length > 0 &&
      typeof v.targetBeforeSha === 'string' &&
      v.targetBeforeSha.length > 0 &&
      typeof v.remoteBeforeSha === 'string' &&
      typeof v.remoteUrlHash === 'string' &&
      typeof v.pushUrlHash === 'string' &&
      typeof v.hadPreexistingLocalAhead === 'boolean' &&
      typeof v.eligibleForPushRetry === 'boolean'
  );
}

export function readMergeReceiptsStrict(): {
  ok: boolean;
  receipts: Record<string, StoredMergeReceiptEntry>;
  error?: string;
} {
  try {
    const raw = fs.readFileSync(MERGE_RECEIPTS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, receipts: {}, error: 'merge-receipts.json 格式异常（非对象）' };
    }
    const fresh: Record<string, StoredMergeReceiptEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, StoredMergeReceiptEntry>)) {
      if (isStoredReceiptFresh(v)) {
        // Strip legacy unredacted repoIdentity in memory so it is never re-persisted
        const { repoIdentity: _dropped, ...safe } = v as StoredMergeReceiptEntry & { repoIdentity?: unknown };
        void _dropped;
        fresh[k] = safe;
      }
    }
    return { ok: true, receipts: fresh };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: true, receipts: {} };
    return {
      ok: false,
      receipts: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function writeMergeReceipts(
  map: Record<string, StoredMergeReceiptEntry>
): { ok: true } | { ok: false; error: string } {
  try {
    const cleaned: Record<string, StoredMergeReceiptEntry> = {};
    for (const [k, v] of Object.entries(map)) {
      if (isStoredReceiptFresh(v)) {
        const { repoIdentity: _dropped, ...safe } = v as StoredMergeReceiptEntry & { repoIdentity?: unknown };
        void _dropped;
        cleaned[k] = safe;
      }
    }
    writeJsonFileAtomic(MERGE_RECEIPTS_FILE, cleaned);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function readMergeWorktreeRegistryStrict(): {
  ok: boolean;
  records: Record<string, TemporaryMergeWorktreeRecord>;
  malformed: OrphanMergeCleanupDetail[];
  rawMalformed: Record<string, unknown>;
  error?: string;
} {
  try {
    const raw = fs.readFileSync(MERGE_WORKTREE_REGISTRY_FILE, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        records: {},
        malformed: [],
        rawMalformed: {},
        error: 'merge-worktrees-registry.json 格式异常（非对象）',
      };
    }
    const sanitized: Record<string, TemporaryMergeWorktreeRecord> = {};
    const malformed: OrphanMergeCleanupDetail[] = [];
    const rawMalformed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        rawMalformed[k] = v;
        malformed.push({
          worktreePath: k,
          targetBranch: '',
          phase: 'manual-review',
          status: 'remaining',
          reason: 'malformed_registry_entry',
        });
        continue;
      }
      const { repoIdentity: _dropped, ...rest } = v as TemporaryMergeWorktreeRecord & {
        repoIdentity?: unknown;
      };
      void _dropped;
      const valid =
        typeof rest.worktreePath === 'string' &&
        rest.worktreePath.trim().length > 0 &&
        typeof rest.repoLocalPath === 'string' &&
        rest.repoLocalPath.trim().length > 0 &&
        typeof rest.repoCommonDir === 'string' &&
        rest.repoCommonDir.trim().length > 0 &&
        typeof rest.targetBranch === 'string' &&
        rest.targetBranch.trim().length > 0 &&
        typeof rest.ownerToken === 'string' &&
        rest.ownerToken.trim().length > 0;
      if (!valid) {
        rawMalformed[k] = rest;
        malformed.push({
          worktreePath: typeof rest.worktreePath === 'string' && rest.worktreePath ? rest.worktreePath : k,
          targetBranch: typeof rest.targetBranch === 'string' ? rest.targetBranch : '',
          phase: 'manual-review',
          status: 'remaining',
          reason: 'malformed_registry_entry_missing_fields',
        });
        continue;
      }
      sanitized[k] = rest as TemporaryMergeWorktreeRecord;
    }
    return { ok: true, records: sanitized, malformed, rawMalformed };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: true, records: {}, malformed: [], rawMalformed: {} };
    return {
      ok: false,
      records: {},
      malformed: [],
      rawMalformed: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function saveMergeWorktreeRecord(record: TemporaryMergeWorktreeRecord): void {
  const loaded = readMergeWorktreeRegistryStrict();
  if (!loaded.ok) {
    throw new Error(
      `无法读取临时合并工作区注册表（已拒绝覆盖损坏文件）：${loaded.error || '未知错误'}`
    );
  }
  const { repoIdentity: _dropped, ...safe } = record as TemporaryMergeWorktreeRecord & {
    repoIdentity?: unknown;
  };
  void _dropped;
  const next: Record<string, unknown> = { ...loaded.rawMalformed, ...loaded.records };
  next[normalizePathForCompare(record.worktreePath)] = safe;
  writeJsonFileAtomic(MERGE_WORKTREE_REGISTRY_FILE, next);
}

export function updateMergeWorktreeRecordSafe(
  worktreePath: string,
  patch: Partial<TemporaryMergeWorktreeRecord>
): void {
  try {
    const loaded = readMergeWorktreeRegistryStrict();
    if (!loaded.ok) return;
    const key = normalizePathForCompare(worktreePath);
    let targetKey = loaded.records[key] ? key : '';
    if (!targetKey) {
      for (const [k, rec] of Object.entries(loaded.records)) {
        if (rec?.worktreePath && normalizePathForCompare(rec.worktreePath) === key) {
          targetKey = k;
          break;
        }
      }
    }
    if (!targetKey) return;
    const current = loaded.records[targetKey];
    // Never downgrade an already manual-review record back to an automated phase
    const nextPatch =
      current.phase === 'manual-review' && patch.phase && patch.phase !== 'manual-review'
        ? { ...patch, phase: 'manual-review' as const }
        : patch;
    loaded.records[targetKey] = { ...current, ...nextPatch };
    writeJsonFileAtomic(MERGE_WORKTREE_REGISTRY_FILE, { ...loaded.rawMalformed, ...loaded.records });
  } catch {
    // non-fatal
  }
}

export function removeMergeWorktreeRecord(worktreePath: string): void {
  try {
    const loaded = readMergeWorktreeRegistryStrict();
    if (!loaded.ok) return;
    const key = normalizePathForCompare(worktreePath);
    let changed = false;
    if (loaded.records[key]) {
      delete loaded.records[key];
      changed = true;
    } else {
      // Also match by normalized stored worktreePath in case an older entry used non-canonical key
      for (const [k, rec] of Object.entries(loaded.records)) {
        if (rec?.worktreePath && normalizePathForCompare(rec.worktreePath) === key) {
          delete loaded.records[k];
          changed = true;
        }
      }
    }
    if (changed) {
      writeJsonFileAtomic(MERGE_WORKTREE_REGISTRY_FILE, { ...loaded.rawMalformed, ...loaded.records });
    }
  } catch {
    // non-fatal
  }
}

export function listRegisteredRepoPathsStrict(): { ok: true; paths: string[] } | { ok: false; error: string } {
  try {
    return { ok: true, paths: listRepos().map((r) => r.local_path).filter(Boolean) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function findOverlappingRepoPathStrict(
  candidatePath: string,
  repoLocalPath: string
): { ok: true; overlap: string | null } | { ok: false; error: string } {
  const reg = listRegisteredRepoPathsStrict();
  if (!reg.ok) {
    return { ok: false, error: `无法读取已注册仓库列表（${reg.error}）` };
  }
  const all = [repoLocalPath, ...reg.paths];
  for (const rp of all) {
    if (rp && isPathOverlapping(candidatePath, rp)) {
      return { ok: true, overlap: rp };
    }
  }
  return { ok: true, overlap: null };
}
