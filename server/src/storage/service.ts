import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  isDataDirOwnedByDb,
  normalizePathForCompare,
  PI_SESSIONS_DIR,
  RUN_ASSETS_DIR,
  UPLOADS_DIR,
  WORKTREES_DIR,
} from '../config.js';
import {
  getVerifiedManagedDirRoot,
  getVerifiedRunAssetsDir,
  getVerifiedRunAssetsRoot,
  isPathInsideRoot,
} from '../run-assets.js';
import {
  clearRunWorkspaceWorktreePathIfMatches,
  getDbPath,
  getDbStats,
  getRepoById,
  getRunById,
  getRunWorkspaceById,
  hasStoredRunFollowups,
  isUploadFilenameReferenced,
  listAllRunFollowupQueueItems,
  listAllRuns,
  listAllRunWorkspaces,
  listAllWorkitemPrefs,
  listRepos,
  listRunWorkspaces,
  listUserEventMetaStrings,
  persistVerifiedRepoCommonDirForWorktree,
  updateRunRecord,
  updateRunWorkspace,
  vacuumDatabase,
  type RunRecord,
  type RunWorkspaceRecord,
} from '../db/index.js';
import {
  captureDirEntityIdentity,
  cleanupOrphanMergeWorktrees,
  cleanupWorktree,
  containsNestedGitEntry,
  deleteWorktreeRegistryEntry,
  finalizeRemovedWorktreeMetadata,
  getGitCommonDir,
  getMergeArtifactsSummary,
  getRepoIdentityFingerprint,
  getWorktreeRegistryEntry,
  getWorktreeRegistryEntryStrict,
  hasDirtyWorktree,
  hasLocalIgnoredChanges,
  hasManagedContainerMarker,
  inspectStaleAdminDirsForWorktreePath,
  inspectWorktreeDotGit,
  isCanonicalRepoIdentityFingerprint,
  isLinkedWorktreeDir,
  isManagedContainerPath,
  isManagedWorktreePath,
  isPreferredAdminMatchVerifiedForCleanup,
  isSameOrChildPath,
  isStrongRepoIdentityFingerprint,
  isWorktreesRootSafeDirectory,
  isRegisteredWorktreeOfRepo,
  isVerifiedWorktreeAdminDirStillOwnedAndUnlocked,
  listGitWorktrees,
  listWorktreeRegistryEntries,
  MANAGED_CONTAINER_MARKER_FILE,
  matchesDirEntityIdentity,
  matchesRecordedDirEntity,
  matchesRepoIdentityFingerprint,
  parseRecordedDirEntity,
  precleanUntrackedWorktreeNodeModules,
  probeWorktreePathState,
  readManagedContainerMarker,
  readWorktreeRegistryState,
  recordWorktreeRegistryEntry,
  removeDirSymlinkSafe,
  removeEmptyManagedContainerDir,
  removeTargetedStaleAdminDirsForWorktreePath,
  removeVerifiedWorktreeAdminDir,
  resolveVerifiedWorktreeAdminDir,
  runGit,
  unlinkRecordedWorktreeNodeModules,
  verifyLinkedAdminDirAgainstRegistry,
  type DirEntityIdentity,
  type MergeArtifactsSummary,
  type OrphanMergeCleanupResult,
  type StaleAdminDirMatch,
  type WorktreeRegistryEntry,
} from '../git/service.js';
import { readWorktreeOwnerToken } from '../git/status.js';
import {
  getActiveRunIds,
  getResumableCrossCheckpoint,
  isRunActive,
  updateAndBroadcastRun,
} from '../runners/manager.js';
import {
  acquireRepoSharedMetaOp,
  acquireRunControlLock,
  acquireWorkspaceWriteLock,
  clearRunSessionSecretPool,
  getPendingRunStartCount,
  isRepoCommonMergeActive,
  SCRATCH_REPO_ID,
} from '../runners/runtime-state.js';
import { extractManagedPiSessionJsonlRunId } from '../runners/context-sync.js';
import { inspectPiSessionTranscriptStatus } from '../runners/pi.js';
import { resolveRunExecutionRoots } from '../runners/workspaces.js';

export interface StorageCategoryStats {
  bytes: number;
  count: number;
  cleanableBytes: number;
  cleanableCount: number;
  protectedCount: number;
}

export type StorageWorktreeProtectionCode =
  | 'cleanable'
  | 'active'
  | 'waiting_review'
  | 'resumable'
  | 'queued'
  | 'protected_repo'
  | 'grace_period'
  | 'broken_orphan'
  | 'legacy_unregistered'
  | 'ownership_mismatch'
  | 'dirty'
  | 'unverified_owner';

export interface StorageWorktreeItem {
  name: string;
  fullPath: string;
  bytes: number;
  protected: boolean;
  protectionCode: StorageWorktreeProtectionCode;
  protectionReason: string;
  canManualForceDelete: boolean;
  /** True when the directory already vanished from disk and only main-repo Git metadata remains. */
  metadataOnly?: boolean;
  runId?: string;
  workspaceId?: string;
  repoName?: string;
  containerName?: string;
  workitemSerial?: string;
  runStatus?: string;
  branchName?: string;
}

export interface StorageOverview {
  dataDir: string;
  totalBytes: number;
  cleanableBytes: number;
  activeRunCount: number;
  worktrees: StorageCategoryStats;
  worktreeItems: StorageWorktreeItem[];
  piSessions: StorageCategoryStats;
  uploads: StorageCategoryStats;
  runAssets: StorageCategoryStats;
  mergeArtifacts: MergeArtifactsSummary;
  database: {
    bytes: number;
    dbBytes: number;
    walBytes: number;
    runCount: number;
    eventCount: number;
    queueCount: number;
  };
}

export interface RemoveStorageWorktreeResult {
  removed: boolean;
  name: string;
  freedBytes: number;
  overview: StorageOverview;
}

export class StorageActionError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'StorageActionError';
    this.statusCode = statusCode;
  }
}

export interface StorageCleanupOptions {
  worktrees?: boolean;
  piSessions?: boolean;
  uploads?: boolean;
  runAssets?: boolean;
  vacuumDb?: boolean;
}

export interface StorageCleanupResult {
  freedBytes: number;
  removedWorktrees: number;
  removedPiSessions: number;
  removedUploads: number;
  removedRunAssets: number;
  vacuumed: boolean;
  warnings: string[];
  overview: StorageOverview;
}

const UPLOAD_GRACE_MS = 30 * 60 * 1000; // Protect recently pasted/uploaded draft files (30 min)
const PI_UNKNOWN_GRACE_MS = 24 * 60 * 60 * 1000; // Protect unmatched pi-session entries newer than 24h

function normPath(p: string): string {
  // P0-01: Use physical-path-aware canonicalization (walking up to the deepest existing ancestor
  // when trailing segments are missing) so DB paths saved via junctions, symlink ancestors, or
  // Windows 8.3 short paths ALWAYS match live storage targets!
  return normalizePathForCompare(p);
}

function tryRealNormPath(p: string): string {
  try {
    const realpathFn = fs.realpathSync.native ?? fs.realpathSync;
    const real = realpathFn(p);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    return '';
  }
}

function collectRegisteredRepoPaths(): Set<string> {
  const set = new Set<string>();
  for (const r of listRepos()) {
    if (!r.local_path) continue;
    set.add(normPath(r.local_path));
    const real = tryRealNormPath(r.local_path);
    if (real) set.add(real);
  }
  return set;
}

function overlapsRegisteredRepo(targetPath: string, registeredRepoPaths: Set<string>): boolean {
  const resolvedNorm = normPath(targetPath);
  const realNorm = tryRealNormPath(targetPath);
  for (const repoNorm of registeredRepoPaths) {
    if (
      resolvedNorm === repoNorm ||
      resolvedNorm.startsWith(`${repoNorm}${path.sep}`) ||
      repoNorm.startsWith(`${resolvedNorm}${path.sep}`)
    ) {
      return true;
    }
    if (
      realNorm &&
      (realNorm === repoNorm ||
        realNorm.startsWith(`${repoNorm}${path.sep}`) ||
        repoNorm.startsWith(`${realNorm}${path.sep}`))
    ) {
      return true;
    }
  }
  return false;
}

function makeSymlinkUnlinkStorageError(entryName: string): StorageActionError {
  return new StorageActionError(
    409,
    `无法安全解除目录内的符号链接/联接（${entryName}），已中止删除以保护外部文件`
  );
}

/**
 * Checks whether `targetPath` (e.g. a `.git` `gitdir:` target or recorded `adminDir`) lies inside
 * a registered main repository whose `local_path` is currently missing/offline on disk OR is no
 * longer a valid Git repository (e.g. an empty placeholder directory created at the offline path).
 * NOTE: `isSameOrChildPath(parentPath, childPath)` takes `(parent, child)`!
 */
async function isPathInsideUnavailableRegisteredRepo(
  targetPath: string | undefined,
  repos: Array<{ local_path: string }>
): Promise<boolean> {
  if (!targetPath) return false;
  for (const r of repos) {
    if (!r.local_path || !isSameOrChildPath(r.local_path, targetPath)) continue;
    if (!fs.existsSync(r.local_path)) return true;
    const commonDir = await getGitCommonDir(r.local_path);
    if (!commonDir) return true;
  }
  return false;
}

/**
 * Resolves the authoritative expected repository identity fingerprint for ONE specific worktree:
 * 1. `regEntry.repoCommonDir` (highest priority)
 * 2. Matching `run_workspaces.repo_common_dir`
 * 3. `runs.repo_common_dir` ONLY when the target is confirmed to be the `primary` workspace
 *    (or a legacy single-repo run with no `run_workspaces` row whose `run.worktree_path` matches
 *    `targetPath` and is NOT a multi-workspace container child).
 * NEVER borrows primary's `runs.repo_common_dir` for a linked workspace!
 */
function resolveComparablePathPreservingMissingLeaf(p: string): string {
  const abs = path.resolve(p);
  try {
    return normPath(fs.realpathSync(abs));
  } catch {
    try {
      const parentReal = fs.realpathSync(path.dirname(abs));
      return normPath(path.join(parentReal, path.basename(abs)));
    } catch {
      return normPath(abs);
    }
  }
}

/**
 * R10-P1-04: Enforces unique, consistent DB workspace/run ownership BEFORE destructive storage
 * cleanup or DB fingerprint persistence so multiple tasks pointing to the same `worktree_path`
 * (or a DB row disagreeing with `regEntry.runId`/`workspaceId`) fail closed with 409!
 */
function assertUniqueDbOwnershipForWorktree(
  dirName: string,
  matchedWorkspaces: RunWorkspaceRecord[],
  matchedRuns: RunRecord[],
  regEntry: WorktreeRegistryEntry | null
): void {
  const distinctRunIds = new Set<string>([
    ...matchedWorkspaces.map((w) => w.run_id),
    ...matchedRuns.map((r) => r.id),
  ]);
  if (distinctRunIds.size > 1 || matchedWorkspaces.length > 1) {
    throw new StorageActionError(
      409,
      `安全护栏拦截：目录 ${dirName} 在数据库中同时被多个任务或工作区引用，存在归属冲突，已拒绝清理`
    );
  }
  if (regEntry) {
    if (regEntry.runId) {
      if (
        matchedWorkspaces.some((w) => w.run_id !== regEntry.runId) ||
        matchedRuns.some((r) => r.id !== regEntry.runId)
      ) {
        throw new StorageActionError(
          409,
          `安全护栏拦截：目录 ${dirName} 的历史登记归属任务与数据库任务记录不一致，已拒绝清理`
        );
      }
    }
    if (regEntry.workspaceId && matchedWorkspaces.some((w) => w.id !== regEntry.workspaceId)) {
      throw new StorageActionError(
        409,
        `安全护栏拦截：目录 ${dirName} 的历史登记工作区与数据库工作区记录不一致，已拒绝清理`
      );
    }
  }
}

function persistCanonicalRepoFpForMatchedDbOwners(
  dirName: string,
  fullPath: string,
  verifiedCanonicalFp: string,
  matchedWorkspaces: RunWorkspaceRecord[],
  matchedRuns: RunRecord[]
): void {
  const needsPersist =
    matchedWorkspaces.some((ws) => {
      const ownerRun = matchedRuns.find((r) => r.id === ws.run_id);
      return (
        !isCanonicalRepoIdentityFingerprint(ws.repo_common_dir) ||
        (ws.role === 'primary' &&
          ownerRun &&
          !isCanonicalRepoIdentityFingerprint(ownerRun.repo_common_dir))
      );
    }) ||
    (matchedWorkspaces.length === 0 &&
      matchedRuns.some((r) => !isCanonicalRepoIdentityFingerprint(r.repo_common_dir)));

  if (!needsPersist) return;
  if (!isCanonicalRepoIdentityFingerprint(verifiedCanonicalFp)) {
    throw new StorageActionError(
      409,
      `目录 ${dirName} 无法获取有效的最新仓库身份指纹以保存到数据库，已保留登记记录`
    );
  }
  for (const ws of matchedWorkspaces) {
    const ok = persistVerifiedRepoCommonDirForWorktree(ws.run_id, fullPath, verifiedCanonicalFp, {
      workspaceId: ws.id,
    });
    if (!ok) {
      throw new StorageActionError(
        409,
        `目录 ${dirName} 的数据库工作区归属核验失败，无法持久化仓库指纹，已保留登记记录`
      );
    }
  }
  if (matchedWorkspaces.length === 0) {
    for (const run of matchedRuns) {
      const ok = persistVerifiedRepoCommonDirForWorktree(run.id, fullPath, verifiedCanonicalFp);
      if (!ok) {
        throw new StorageActionError(
          409,
          `目录 ${dirName} 的数据库任务归属核验失败，无法持久化仓库指纹，已保留登记记录`
        );
      }
    }
  }
}

/**
 * R11-P0-01: Resolves ALL applicable repository fingerprint constraints for a target worktree,
 * distinguishing strong root-commit-bearing fingerprints from weak legacy path-only strings.
 * - NEVER lets a weak legacy path-only registry string shadow a strong canonical DB fingerprint!
 * - Returns `allRequiredFps` so every present constraint (registry + authorized DB) is checked.
 */
function resolveRepoIdentityConstraints(
  regEntry: WorktreeRegistryEntry | null | undefined,
  matchedWorkspaces: Array<{ role?: string; repo_common_dir?: string }>,
  matchedRuns: Array<{ id?: string; worktree_path?: string; repo_common_dir?: string }>,
  opts?: { isContainerChild?: boolean; targetNorm?: string }
): { effectiveFp: string; allRequiredFps: string[]; hasStrongIdentity: boolean } {
  const candidates: string[] = [];
  const addFp = (raw: string | undefined) => {
    const s = (raw || '').trim();
    if (s && !candidates.includes(s)) candidates.push(s);
  };
  addFp(regEntry?.repoCommonDir);
  for (const ws of matchedWorkspaces) {
    addFp(ws.repo_common_dir);
  }
  const hasNonPrimaryWorkspace = matchedWorkspaces.some((ws) => ws.role !== 'primary');
  const hasPrimaryWorkspace = matchedWorkspaces.some((ws) => ws.role === 'primary');
  const canFallbackToRunPrimaryFp =
    (hasPrimaryWorkspace && !hasNonPrimaryWorkspace) ||
    (matchedWorkspaces.length === 0 && !opts?.isContainerChild);
  if (canFallbackToRunPrimaryFp) {
    for (const r of matchedRuns) {
      if (matchedWorkspaces.length === 0) {
        if (opts?.targetNorm && (!r.worktree_path || normPath(r.worktree_path) !== opts.targetNorm)) {
          continue;
        }
        // Strictly confirm `r` is a legacy single-repo run with zero `run_workspaces` rows
        if (r.id && listRunWorkspaces(r.id).length > 0) {
          continue;
        }
      }
      addFp(r.repo_common_dir);
    }
  }
  const strongFp = candidates.find((fp) => isStrongRepoIdentityFingerprint(fp)) || '';
  const effectiveFp = strongFp || candidates[0] || '';
  return {
    effectiveFp,
    allRequiredFps: candidates,
    hasStrongIdentity: Boolean(strongFp),
  };
}

async function matchesAllRepoIdentityConstraints(
  fps: string[],
  repoLocalPath: string
): Promise<boolean> {
  for (const fp of fps) {
    if (!(await matchesRepoIdentityFingerprint(fp, repoLocalPath))) {
      return false;
    }
  }
  return true;
}

function resolveEffectiveRepoFingerprint(
  regEntry: WorktreeRegistryEntry | null | undefined,
  matchedWorkspaces: Array<{ role?: string; repo_common_dir?: string }>,
  matchedRuns: Array<{ id?: string; worktree_path?: string; repo_common_dir?: string }>,
  opts?: { isContainerChild?: boolean; targetNorm?: string }
): string {
  return resolveRepoIdentityConstraints(regEntry, matchedWorkspaces, matchedRuns, opts).effectiveFp;
}

/**
 * Unified fail-closed empty managed container (`ws-*`) remover used by ALL container cleanup
 * entry points (direct manual/batch delete, trailing parent cleanup after child delete, and
 * `DELETE /api/runs/:id`).
 * Enforces cross-consistency across:
 * 1. `worktree-registry.json` health (fails closed on `corrupt`),
 * 2. `.codeup-multi-ws.json` marker validity & `marker.runId`,
 * 3. ALL DB runs pointing `workspace_root_path` to `containerPath`,
 * 4. caller `expectedRunId` (if any other DB owner holds `containerPath`, refuses to delete!),
 * 5. active / queued / protected status of EVERY involved run (except `ignoreProtectionForRunId`
 *    when the caller is actively deleting that exact run record).
 */
export function tryRemoveEmptyManagedContainerAuthorized(
  containerPath: string,
  opts?: {
    expectedRunId?: string;
    activeSet?: Set<string>;
    checkProtected?: boolean;
    ignoreProtectionForRunId?: string;
  }
): { removed: boolean; clearedOwnerIds: string[]; conflictReason?: string } {
  if (!containerPath || !isManagedContainerPath(containerPath)) {
    return { removed: false, clearedOwnerIds: [], conflictReason: 'not_managed_container' };
  }
  if (readWorktreeRegistryState().status === 'corrupt') {
    return { removed: false, clearedOwnerIds: [], conflictReason: 'worktree_registry_unreadable' };
  }
  const containerNorm = normPath(containerPath);
  const activeSet = opts?.activeSet || new Set(getActiveRunIds());

  // Inspect marker file on disk (fail closed if marker exists but cannot be parsed / is symlink)
  let markerExists = false;
  try {
    fs.lstatSync(path.join(containerPath, MANAGED_CONTAINER_MARKER_FILE));
    markerExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { removed: false, clearedOwnerIds: [], conflictReason: 'marker_unreadable' };
    }
  }
  const marker = markerExists ? readManagedContainerMarker(containerPath) : null;
  if (markerExists && !marker) {
    return { removed: false, clearedOwnerIds: [], conflictReason: 'marker_invalid' };
  }

  const dbOwners = listAllRuns().filter(
    (r) => r.workspace_root_path && normPath(r.workspace_root_path) === containerNorm
  );
  const dbOwnerIds = Array.from(new Set(dbOwners.map((o) => o.id)));

  // R8-P1-03: Refuse whenever MULTIPLE distinct DB runs claim the same empty container!
  if (dbOwnerIds.length > 1) {
    return { removed: false, clearedOwnerIds: [], conflictReason: 'db_owner_mismatch' };
  }

  // Cross-check caller expectedRunId against BOTH marker.runId AND all DB container owners
  if (opts?.expectedRunId) {
    if (marker?.runId && marker.runId !== opts.expectedRunId) {
      return { removed: false, clearedOwnerIds: [], conflictReason: 'marker_owner_mismatch' };
    }
    if (dbOwners.some((o) => o.id !== opts.expectedRunId)) {
      return { removed: false, clearedOwnerIds: [], conflictReason: 'db_owner_mismatch' };
    }
  }
  // Cross-check DB owners against marker.runId (reject direct cleanup when DB says A and marker says B)
  if (dbOwnerIds.length > 0 && marker?.runId && !dbOwnerIds.includes(marker.runId)) {
    return { removed: false, clearedOwnerIds: [], conflictReason: 'marker_db_mismatch' };
  }

  // Verify active / queued / protected status across EVERY involved run
  const involvedRunIds = Array.from(
    new Set([
      ...dbOwnerIds,
      ...(marker?.runId ? [marker.runId] : []),
      ...(opts?.expectedRunId ? [opts.expectedRunId] : []),
    ])
  );
  for (const rid of involvedRunIds) {
    if (opts?.ignoreProtectionForRunId && rid === opts.ignoreProtectionForRunId) continue;
    if (isRunActive(rid) || activeSet.has(rid)) {
      return { removed: false, clearedOwnerIds: [], conflictReason: 'active' };
    }
    const run = getRunById(rid);
    if (run) {
      if (run.status === 'running' || run.status === 'queued') {
        return { removed: false, clearedOwnerIds: [], conflictReason: 'active' };
      }
      if (hasStoredRunFollowups(run.id)) {
        return { removed: false, clearedOwnerIds: [], conflictReason: 'queued' };
      }
      if (opts?.checkProtected && isRunProtected(run, activeSet)) {
        return { removed: false, clearedOwnerIds: [], conflictReason: 'protected' };
      }
    }
  }

  const removed = removeEmptyManagedContainerDir(containerPath, {
    ...(opts?.expectedRunId ? { expectedRunId: opts.expectedRunId } : {}),
    ...(dbOwnerIds.length > 0 ? { allowedRunIds: dbOwnerIds } : {}),
  });
  if (!removed) {
    return { removed: false, clearedOwnerIds: [], conflictReason: 'container_not_empty' };
  }
  return { removed: true, clearedOwnerIds: dbOwnerIds };
}

async function safeFileSizeAsync(p: string): Promise<number> {
  try {
    const st = await fs.promises.lstat(p);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

/**
 * Non-blocking, symlink/junction-safe recursive directory byte calculator.
 * NEVER traverses into NTFS junctions (e.g. linked node_modules inside worktrees)
 * and uses async fs.promises so SSE streams never stall during disk scans.
 */
async function calcEntryBytesSafe(targetPath: string, depth = 0): Promise<number> {
  if (depth > 24) return 0;
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(targetPath);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(targetPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  let total = 0;
  const subdirs: string[] = [];
  const files: string[] = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const child = path.join(targetPath, ent.name);
    if (ent.isFile()) {
      files.push(child);
    } else if (ent.isDirectory()) {
      subdirs.push(child);
    }
  }

  // Batch file lstats in small chunks to stay fast without exhausting libuv threadpool
  const CHUNK = 32;
  for (let i = 0; i < files.length; i += CHUNK) {
    const slice = files.slice(i, i + CHUNK);
    const sizes = await Promise.all(slice.map((f) => safeFileSizeAsync(f)));
    for (const s of sizes) total += s;
  }

  const DIR_CONCURRENCY = 8;
  for (let i = 0; i < subdirs.length; i += DIR_CONCURRENCY) {
    const slice = subdirs.slice(i, i + DIR_CONCURRENCY);
    const sizes = await Promise.all(slice.map((d) => calcEntryBytesSafe(d, depth + 1)));
    for (const s of sizes) total += s;
  }
  return total;
}

function normUploadKey(name: string): string {
  const base = path.basename(name.trim());
  return process.platform === 'win32' ? base.toLowerCase() : base;
}

function extractFilenamesFromJson(raw: string | null | undefined, out: Set<string>): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim()) {
        out.add(normUploadKey(item));
      } else if (
        item &&
        typeof item === 'object' &&
        typeof (item as { filename?: unknown }).filename === 'string'
      ) {
        const fn = ((item as { filename: string }).filename || '').trim();
        if (fn) out.add(normUploadKey(fn));
      }
    }
  } catch {
    // ignore malformed json
  }
}

function collectReferencedUploadFilenames(runs: RunRecord[]): Set<string> {
  const referenced = new Set<string>();
  for (const pref of listAllWorkitemPrefs()) {
    extractFilenamesFromJson(pref.user_images, referenced);
    extractFilenamesFromJson(pref.user_attachments, referenced);
  }
  for (const run of runs) {
    extractFilenamesFromJson(run.user_images, referenced);
    extractFilenamesFromJson(run.user_attachments, referenced);
    extractFilenamesFromJson(run.synced_user_images, referenced);
    extractFilenamesFromJson(run.synced_user_attachments, referenced);
  }
  for (const q of listAllRunFollowupQueueItems()) {
    for (const fn of q.userImageFiles || []) {
      if (fn) referenced.add(normUploadKey(fn));
    }
    for (const fn of q.userAttachmentFiles || []) {
      if (fn) referenced.add(normUploadKey(fn));
    }
  }
  for (const rawMeta of listUserEventMetaStrings()) {
    try {
      const parsed = JSON.parse(rawMeta) as { userImageFiles?: unknown };
      if (Array.isArray(parsed?.userImageFiles)) {
        for (const fn of parsed.userImageFiles) {
          if (typeof fn === 'string' && fn.trim()) {
            referenced.add(normUploadKey(fn));
          }
        }
      }
    } catch {
      // ignore malformed meta
    }
  }
  return referenced;
}

function getBaseUploadFilename(name: string): string {
  if (name.endsWith('.meta.json')) return name.slice(0, -'.meta.json'.length);
  if (name.endsWith('.extracted.md')) return name.slice(0, -'.extracted.md'.length);
  return name;
}

export function hasProtectedCrossCheckpoint(run: RunRecord): boolean {
  if (Boolean(getResumableCrossCheckpoint(run))) return true;
  if (run.cross_state && run.cross_state.trim()) return true;
  return false;
}

function isRunProtected(run: RunRecord, activeSet: Set<string>): boolean {
  if (activeSet.has(run.id) || run.status === 'running' || run.status === 'waiting_review') {
    return true;
  }
  if (hasProtectedCrossCheckpoint(run)) return true;
  if (hasStoredRunFollowups(run.id)) return true;
  return false;
}

function isEphemeralRunAssetChildName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === 'images' ||
    lower === 'attachments' ||
    lower === 'private' ||
    lower === 'workspace.code-workspace' ||
    /^pi-prompt-.*\.md$/i.test(name) ||
    /^codex-last-.*\.txt$/i.test(name)
  );
}

function isRunAssetProtected(run: RunRecord, activeSet: Set<string>): boolean {
  // Independent testcase scratch workspaces live inside `run-assets/<runId>/workspace`;
  // protect them (and their screenshots) until the user explicitly deletes the run record.
  if (run.repo_id === SCRATCH_REPO_ID) return true;
  return isRunProtected(run, activeSet);
}

export type BatchCleanupWorktreeReason =
  | 'active'
  | 'dirty'
  | 'resumable'
  | 'queued'
  | 'protected_path'
  | 'unverified_ownership'
  | 'data_dir_mismatch'
  | 'git_error';

/**
 * Shared TOCTOU-safe batch worktree deletion guard used by BOTH RunsDrawer batch cleanup
 * and Settings Storage GC. Acquires the workspace write lock BEFORE re-reading DB/queue/git
 * state, verifies strict ownership via `git worktree list --porcelain`, and performs a
 * non-force `git worktree remove` (never falling back to recursive `rmSync`).
 */
/**
 * Strictly verifies that `dirPath` is an authentic workbench-created multi-workspace container
 * (NOT a regular single-repo worktree whose serial happens to start with `ws-`, and NOT a random directory).
 */
function isVerifiedManagedContainerDir(dirPath: string, knownContainerRun?: RunRecord): boolean {
  if (!isManagedContainerPath(dirPath)) return false;
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch {
    return false;
  }
  // A real Git worktree or repo has a `.git` file/dir — NEVER treat it as a multi-workspace container (P0-03)
  if (inspectWorktreeDotGit(dirPath) !== 'missing') return false;
  if (hasManagedContainerMarker(dirPath)) return true;
  if (knownContainerRun) return true;
  const dirNorm = normPath(dirPath);
  if (
    listAllRuns().some(
      (r) => r.workspace_root_path && normPath(r.workspace_root_path) === dirNorm
    )
  ) {
    return true;
  }
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name === MANAGED_CONTAINER_MARKER_FILE || ent.isSymbolicLink() || !ent.isDirectory()) {
        continue;
      }
      const reg = getWorktreeRegistryEntry(path.join(dirPath, ent.name));
      if (reg?.containerPath && normPath(reg.containerPath) === dirNorm) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

export async function tryBatchCleanupWorktree(opts: {
  worktreePath: string;
  runId?: string;
  workspaceId?: string;
}): Promise<{ removed: boolean; reason?: BatchCleanupWorktreeReason; detail?: string }> {
  const { worktreePath, runId, workspaceId } = opts;
  if (!isDataDirOwnedByDb(getDbPath())) {
    return { removed: false, reason: 'data_dir_mismatch' };
  }
  if (!worktreePath) {
    return { removed: false, reason: 'protected_path' };
  }

  let releaseLock: (() => void) | null = null;
  try {
    releaseLock = acquireWorkspaceWriteLock(worktreePath, '批量清理 Worktree');
  } catch {
    return { removed: false, reason: 'active' };
  }

  const releaseRunControls: Array<() => void> = [];
  try {
    const resolvedNorm = normPath(worktreePath);
    // R11-P1-04: Collect ALL DB workspaces and runs referencing `worktreePath` BEFORE locking or
    // mutating anything so cross-run path conflicts (e.g. legacy single-repo A + workspace-row B)
    // fail closed just like manual storage cleanup!
    const allMatchedWorkspaces = listAllRunWorkspaces().filter(
      (w) => w.worktree_path && normPath(w.worktree_path) === resolvedNorm
    );
    const allMatchedRunsByPath = listAllRuns().filter(
      (r) => r.workspace_mode !== 'direct' && r.worktree_path && normPath(r.worktree_path) === resolvedNorm
    );
    const distinctDbRunIds = new Set<string>([
      ...allMatchedWorkspaces.map((w) => w.run_id),
      ...allMatchedRunsByPath.map((r) => r.id),
    ]);
    if (allMatchedWorkspaces.length > 1 || distinctDbRunIds.size > 1) {
      return { removed: false, reason: 'unverified_ownership', detail: 'db_owner_mismatch' };
    }
    if (runId && distinctDbRunIds.size === 1 && !distinctDbRunIds.has(runId)) {
      return { removed: false, reason: 'unverified_ownership', detail: 'db_owner_mismatch' };
    }

    let matchedWs: RunWorkspaceRecord | undefined;
    if (runId && workspaceId) {
      const byId = getRunWorkspaceById(runId, workspaceId);
      // P1-08: Verify current DB binding STILL points to `worktreePath` (prevent wiping recreated worktree!)
      if (!byId || !byId.worktree_path || normPath(byId.worktree_path) !== resolvedNorm) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      matchedWs = byId;
    } else if (allMatchedWorkspaces.length === 1) {
      matchedWs = allMatchedWorkspaces[0];
    }
    if (runId && matchedWs && matchedWs.run_id !== runId) {
      return { removed: false, reason: 'unverified_ownership', detail: 'db_owner_mismatch' };
    }
    const effectiveRunId = runId || matchedWs?.run_id || allMatchedRunsByPath[0]?.id;
    const controlRunIds = Array.from(
      new Set([...(effectiveRunId ? [effectiveRunId] : []), ...Array.from(distinctDbRunIds)])
    ).sort();
    for (const rid of controlRunIds) {
      try {
        releaseRunControls.push(acquireRunControlLock(rid, '批量清理 Worktree'));
      } catch {
        return { removed: false, reason: 'active' };
      }
    }
    // Re-read after acquiring runControlLock so recreate/delivery cannot race past us
    const recheckedWorkspaces = listAllRunWorkspaces().filter(
      (w) => w.worktree_path && normPath(w.worktree_path) === resolvedNorm
    );
    const recheckedRunsByPath = listAllRuns().filter(
      (r) => r.workspace_mode !== 'direct' && r.worktree_path && normPath(r.worktree_path) === resolvedNorm
    );
    const recheckedDistinctRunIds = new Set<string>([
      ...recheckedWorkspaces.map((w) => w.run_id),
      ...recheckedRunsByPath.map((r) => r.id),
    ]);
    if (recheckedWorkspaces.length > 1 || recheckedDistinctRunIds.size > 1) {
      return { removed: false, reason: 'unverified_ownership', detail: 'db_owner_mismatch' };
    }
    if (runId && recheckedDistinctRunIds.size === 1 && !recheckedDistinctRunIds.has(runId)) {
      return { removed: false, reason: 'unverified_ownership', detail: 'db_owner_mismatch' };
    }
    if (matchedWs) {
      const recheckedWs = getRunWorkspaceById(matchedWs.run_id, matchedWs.id);
      if (
        !recheckedWs ||
        !recheckedWs.worktree_path ||
        normPath(recheckedWs.worktree_path) !== resolvedNorm
      ) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      matchedWs = recheckedWs;
    } else if (recheckedWorkspaces.length === 1) {
      matchedWs = recheckedWorkspaces[0];
    }
    if (runId && matchedWs && matchedWs.run_id !== runId) {
      return { removed: false, reason: 'unverified_ownership', detail: 'db_owner_mismatch' };
    }
    const freshRun = effectiveRunId ? getRunById(effectiveRunId) : undefined;
    const runsToCheck = Array.from(
      new Map(
        [...(freshRun ? [freshRun] : []), ...recheckedRunsByPath].map((r) => [r.id, r])
      ).values()
    );

    for (const r of runsToCheck) {
      if (
        isRunActive(r.id) ||
        r.status === 'running' ||
        r.status === 'queued' ||
        r.status === 'waiting_review'
      ) {
        return { removed: false, reason: 'active' };
      }
      if (hasProtectedCrossCheckpoint(r)) {
        return { removed: false, reason: 'resumable' };
      }
      if (hasStoredRunFollowups(r.id)) {
        return { removed: false, reason: 'queued' };
      }
    }

    // P0-02 + P1-03: Fail closed before touching empty containers or worktrees when registry is corrupt
    const batchRegistryState = readWorktreeRegistryState();
    if (batchRegistryState.status === 'corrupt') {
      return {
        removed: false,
        reason: 'unverified_ownership',
        detail: 'worktree_registry_unreadable',
      };
    }

    // Handle empty managed multi-workspace container (`ws-*`) safely without recursive rm
    if (isVerifiedManagedContainerDir(worktreePath)) {
      const containerRes = tryRemoveEmptyManagedContainerAuthorized(worktreePath, {
        expectedRunId: effectiveRunId || undefined,
        checkProtected: true,
      });
      if (containerRes.removed) {
        for (const ownerId of containerRes.clearedOwnerIds) {
          updateAndBroadcastRun(ownerId, { workspace_root_path: '' }, { preserveUpdatedAt: true });
        }
        return { removed: true };
      }
      if (
        containerRes.conflictReason === 'active' ||
        containerRes.conflictReason === 'queued' ||
        containerRes.conflictReason === 'protected'
      ) {
        return { removed: false, reason: 'active' };
      }
      return {
        removed: false,
        reason: 'protected_path',
        detail: containerRes.conflictReason || 'container_not_empty',
      };
    }

    if (matchedWs) {
      if (matchedWs.workspace_mode === 'direct' || matchedWs.access === 'readonly') {
        return { removed: false, reason: 'protected_path' };
      }
    } else if (freshRun && freshRun.workspace_mode === 'direct') {
      return { removed: false, reason: 'protected_path' };
    }

    const registeredRepos = listRepos();
    const liveRegisteredSet = collectRegisteredRepoPaths();
    const realNorm = tryRealNormPath(worktreePath);
    if (
      liveRegisteredSet.has(resolvedNorm) ||
      (realNorm && liveRegisteredSet.has(realNorm))
    ) {
      return { removed: false, reason: 'protected_path' };
    }

    const preBatchRegLookup = getWorktreeRegistryEntryStrict(worktreePath);
    if (preBatchRegLookup.status === 'corrupt') {
      return {
        removed: false,
        reason: 'unverified_ownership',
        detail: 'worktree_registry_unreadable',
      };
    }
    const regEntry = preBatchRegLookup.entry;
    // R12-P1-03: Enforce registry `runId` AND `workspaceId` ownership BEFORE `if (dirExists)` so
    // missing-directory batch cleanup CANNOT remove workspace A's adminDir on behalf of workspace B!
    if (regEntry) {
      if (freshRun && regEntry.runId && regEntry.runId !== freshRun.id) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      if (matchedWs && regEntry.workspaceId && regEntry.workspaceId !== matchedWs.id) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      if (
        !matchedWs &&
        regEntry.workspaceId &&
        freshRun &&
        listRunWorkspaces(freshRun.id).length > 0
      ) {
        return { removed: false, reason: 'unverified_ownership' };
      }
    }
    const dirProbeState = probeWorktreePathState(worktreePath);
    if (dirProbeState === 'symlink' || dirProbeState === 'not_dir' || dirProbeState === 'error') {
      return { removed: false, reason: 'protected_path' };
    }
    const dirExists = dirProbeState === 'exists_dir';
    if (dirExists) {
      if (!isLinkedWorktreeDir(worktreePath)) {
        return { removed: false, reason: 'protected_path' };
      }
      if (!regEntry) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      if ((await hasDirtyWorktree(worktreePath)) || (await hasLocalIgnoredChanges(worktreePath))) {
        return { removed: false, reason: 'dirty' };
      }
    }

    // Resolve owning main repo strictly via `git worktree list --porcelain`
    let ownerRepoPath = '';
    const candidateRepoId = matchedWs?.repo_id || freshRun?.repo_id || '';
    if (candidateRepoId) {
      const repo = getRepoById(candidateRepoId);
      if (repo?.local_path && fs.existsSync(repo.local_path)) {
        if (!dirExists || (await isRegisteredWorktreeOfRepo(repo.local_path, worktreePath))) {
          ownerRepoPath = repo.local_path;
        }
      }
    }
    if (!ownerRepoPath && dirExists) {
      for (const repo of registeredRepos) {
        if (repo.local_path && (await isRegisteredWorktreeOfRepo(repo.local_path, worktreePath))) {
          ownerRepoPath = repo.local_path;
          break;
        }
      }
    }

    if (dirExists && !ownerRepoPath) {
      return { removed: false, reason: 'unverified_ownership' };
    }
    if (!isManagedWorktreePath(worktreePath, ownerRepoPath || undefined)) {
      return { removed: false, reason: 'protected_path' };
    }
    if (
      isRepoCommonMergeActive(worktreePath) ||
      (ownerRepoPath && isRepoCommonMergeActive(ownerRepoPath))
    ) {
      return { removed: false, reason: 'active' };
    }

    const batchExpectedDbFps = Array.from(
      new Set(
        [
          matchedWs?.repo_common_dir,
          matchedWs?.role === 'primary' ||
          (!matchedWs && freshRun && listRunWorkspaces(freshRun.id).length === 0)
            ? freshRun?.repo_common_dir
            : '',
        ]
          .map((s) => (s || '').trim())
          .filter(Boolean)
      )
    );

    const res = await cleanupWorktree(
      ownerRepoPath,
      worktreePath,
      matchedWs?.branch_name || freshRun?.branch_name,
      false,
      {
        force: false,
        registeredRepoPaths: registeredRepos.map((r) => r.local_path),
        expectedRunId: freshRun?.id,
        expectedWorkspaceId: matchedWs?.id,
        expectedRepoFingerprints: batchExpectedDbFps,
        requireRegistry: true,
        beforeRegistryDelete: ({ verifiedRepoCommonDir }) => {
          const needsWsPersist = Boolean(
            matchedWs &&
              (!isCanonicalRepoIdentityFingerprint(matchedWs.repo_common_dir) ||
                (matchedWs.role === 'primary' &&
                  freshRun &&
                  !isCanonicalRepoIdentityFingerprint(freshRun.repo_common_dir)))
          );
          const needsRunPersist = Boolean(
            !matchedWs &&
              freshRun &&
              !isCanonicalRepoIdentityFingerprint(freshRun.repo_common_dir)
          );
          if (!needsWsPersist && !needsRunPersist) return true;
          if (!isCanonicalRepoIdentityFingerprint(verifiedRepoCommonDir)) return false;
          if (matchedWs) {
            return persistVerifiedRepoCommonDirForWorktree(
              matchedWs.run_id,
              worktreePath,
              verifiedRepoCommonDir,
              { workspaceId: matchedWs.id }
            );
          }
          if (freshRun) {
            return persistVerifiedRepoCommonDirForWorktree(
              freshRun.id,
              worktreePath,
              verifiedRepoCommonDir
            );
          }
          return true;
        },
      }
    );
    if (!res.removed) {
      const mappedReason: BatchCleanupWorktreeReason =
        res.reason === 'repo_merge_active'
          ? 'active'
          : res.reason === 'dirty'
            ? 'dirty'
            : res.reason === 'registered_repo_protected' ||
                res.reason === 'not_linked_worktree' ||
                res.reason === 'not_managed_path'
              ? 'protected_path'
              : res.reason === 'unverified_ownership' || res.reason === 'repo_missing'
                ? 'unverified_ownership'
                : 'git_error';
      return { removed: false, reason: mappedReason, detail: res.reason };
    }

    const parentDir = path.dirname(path.resolve(worktreePath));
    // P1-03 + R7-P1-03: Prefer registry `runId` captured BEFORE `cleanupWorktree()` deleted the
    // registry entry AND verify DB container owners + marker consistency via unified guard!
    const expectedContainerRunId =
      preBatchRegLookup.entry?.runId || matchedWs?.run_id || freshRun?.id;
    const parentRemoval = isManagedContainerPath(parentDir)
      ? tryRemoveEmptyManagedContainerAuthorized(parentDir, {
          expectedRunId: expectedContainerRunId,
          checkProtected: true,
        })
      : { removed: false, clearedOwnerIds: [] };
    const removedEmptyContainer = parentRemoval.removed;

    if (matchedWs) {
      // P1-08: Conditional DB clear — only clears if current DB worktree_path still equals `worktreePath`
      clearRunWorkspaceWorktreePathIfMatches(matchedWs.run_id, matchedWs.id, worktreePath, {
        clearContainerPath: removedEmptyContainer ? parentDir : undefined,
      });
      if (freshRun) {
        updateAndBroadcastRun(freshRun.id, {}, { preserveUpdatedAt: true });
      }
    } else if (freshRun && freshRun.worktree_path && normPath(freshRun.worktree_path) === resolvedNorm) {
      updateAndBroadcastRun(freshRun.id, {
        worktree_path: '',
        ...(removedEmptyContainer &&
        freshRun.workspace_root_path &&
        normPath(freshRun.workspace_root_path) === normPath(parentDir)
          ? { workspace_root_path: '' }
          : {}),
      });
    }
    return { removed: true };
  } finally {
    for (let i = releaseRunControls.length - 1; i >= 0; i--) {
      releaseRunControls[i]();
    }
    releaseLock();
  }
}

interface ScannedWorktree {
  name: string;
  fullPath: string;
  bytes: number;
  protected: boolean;
  protectionCode: StorageWorktreeProtectionCode;
  protectionReason: string;
  canManualForceDelete: boolean;
  metadataOnly?: boolean;
  run?: RunRecord;
  workspace?: RunWorkspaceRecord;
  containerName?: string;
}

interface ScannedEntry {
  fullPath: string;
  name: string;
  bytes: number;
  protected: boolean;
  runId?: string;
  cleanableBytes?: number;
  preserveScreenshotsOnly?: boolean;
}

async function scanStorageInternals() {
  const now = Date.now();
  const runs = listAllRuns();
  const activeIds = getActiveRunIds();
  const activeSet = new Set(activeIds);

  const runById = new Map<string, RunRecord>();
  const protectedRunIds = new Set<string>();
  const runByWorktreePath = new Map<string, RunRecord>();
  const runsByContainerPath = new Map<string, RunRecord[]>();
  const wsByWorktreePath = new Map<string, RunWorkspaceRecord>();

  for (const run of runs) {
    runById.set(run.id, run);
    if (isRunProtected(run, activeSet)) {
      protectedRunIds.add(run.id);
    }
    if (run.worktree_path && run.workspace_mode !== 'direct') {
      runByWorktreePath.set(normPath(run.worktree_path), run);
    }
    if (run.workspace_root_path) {
      const cKey = normPath(run.workspace_root_path);
      const list = runsByContainerPath.get(cKey) || [];
      list.push(run);
      runsByContainerPath.set(cKey, list);
    }
  }
  for (const ws of listAllRunWorkspaces()) {
    if (ws.worktree_path && ws.workspace_mode !== 'direct' && ws.access === 'write') {
      wsByWorktreePath.set(normPath(ws.worktree_path), ws);
    }
  }

  // 1. Worktrees (never scan/delete through a symlinked or junctioned WORKTREES_DIR root)
  const allRegisteredRepos = listRepos();
  const repoByIdMap = new Map(allRegisteredRepos.map((r) => [r.id, r]));
  const linkedWorktreesByRepoCache = new Map<string, Set<string>>();
  const isRegisteredWorktreeCached = async (
    repoLocalPath: string,
    worktreePath: string
  ): Promise<boolean> => {
    if (!repoLocalPath || !worktreePath) return false;
    const repoKey = normPath(repoLocalPath);
    let linkedSet = linkedWorktreesByRepoCache.get(repoKey);
    if (!linkedSet) {
      linkedSet = new Set<string>();
      if (fs.existsSync(repoLocalPath)) {
        try {
          const entries = await listGitWorktrees(repoLocalPath);
          for (const wt of entries) {
            if (!wt.isMain && wt.path) {
              linkedSet.add(normPath(wt.path));
            }
          }
        } catch {
          // leave empty on error (fail closed)
        }
      }
      linkedWorktreesByRepoCache.set(repoKey, linkedSet);
    }
    return linkedSet.has(normPath(worktreePath));
  };
  const registeredRepoPaths = collectRegisteredRepoPaths();
  const worktrees: ScannedWorktree[] = [];
  const wtRootCheck = isWorktreesRootSafeDirectory();
  const registryState = readWorktreeRegistryState();
  const isRegistryCorrupt = registryState.status === 'corrupt';

  const inspectWorktreeEntry = async (
    ent: fs.Dirent,
    fullPath: string,
    displayName: string,
    containerName?: string,
    containerRun?: RunRecord
  ): Promise<void> => {
    const matchedWs = wsByWorktreePath.get(normPath(fullPath));
    const matchedRun =
      (matchedWs ? runById.get(matchedWs.run_id) : undefined) ||
      runByWorktreePath.get(normPath(fullPath)) ||
      containerRun;
    let isProtected = false;
    let protectionCode: StorageWorktreeProtectionCode = 'cleanable';
    let protectionReason = '可安全自动清理';
    let canManualForceDelete = true;

    const suffixCheckName = containerName || ent.name;
    const matchesActiveSuffix = activeIds.some(
      (aid) =>
        ent.name.endsWith(`-${aid}`) ||
        ent.name.endsWith(`-${aid.slice(0, 6)}`) ||
        suffixCheckName.endsWith(`-${aid}`) ||
        suffixCheckName.endsWith(`-${aid.slice(0, 6)}`)
    );
    const dotGitKind = ent.isSymbolicLink() ? 'invalid' : inspectWorktreeDotGit(fullPath);

    // Hard safety rails first: NEVER touch symlinks, non-dirs, registered repos, or standalone `.git/` repos
    if (ent.isSymbolicLink()) {
      isProtected = true;
      protectionCode = 'protected_repo';
      protectionReason = '顶层符号链接，禁止删除';
      canManualForceDelete = false;
    } else if (!ent.isDirectory()) {
      isProtected = true;
      protectionCode = 'protected_repo';
      protectionReason = '非目录条目，受保护跳过';
      canManualForceDelete = false;
    } else if (overlapsRegisteredRepo(fullPath, registeredRepoPaths)) {
      isProtected = true;
      protectionCode = 'protected_repo';
      protectionReason = '与已注册主仓库路径重叠，禁止删除';
      canManualForceDelete = false;
    } else if (dotGitKind === 'standalone_dir') {
      isProtected = true;
      protectionCode = 'protected_repo';
      protectionReason = '独立 Git 仓库（含 .git 目录），禁止删除';
      canManualForceDelete = false;
    } else if (dotGitKind === 'invalid') {
      isProtected = true;
      protectionCode = 'protected_repo';
      protectionReason = '目录结构异常（非受管 Worktree），受保护跳过';
      canManualForceDelete = false;
    } else if (
      (matchedRun && (activeSet.has(matchedRun.id) || matchedRun.status === 'running')) ||
      (!matchedRun && matchesActiveSuffix)
    ) {
      isProtected = true;
      protectionCode = 'active';
      protectionReason = '任务正在运行中，禁止清理';
      canManualForceDelete = false;
    } else if (dotGitKind === 'missing') {
      // Broken/half-cleaned orphan directory with NO `.git` entry at all (e.g. interrupted cleanup)
      isProtected = true;
      protectionCode = 'broken_orphan';
      protectionReason = '残留孤儿目录（缺少 .git 指针，自动瘦身跳过）';
      canManualForceDelete = true;
    } else if (matchedRun && matchedRun.status === 'waiting_review') {
      isProtected = true;
      protectionCode = 'waiting_review';
      protectionReason = '任务待验收中（如需放弃可手动清理）';
      canManualForceDelete = true;
    } else if (matchedRun && hasProtectedCrossCheckpoint(matchedRun)) {
      isProtected = true;
      protectionCode = 'resumable';
      protectionReason = '含可恢复的交叉审查断点';
      canManualForceDelete = true;
    } else if (matchedRun && hasStoredRunFollowups(matchedRun.id)) {
      isProtected = true;
      protectionCode = 'queued';
      protectionReason = '存在待执行追问队列，请先处理队列';
      canManualForceDelete = false;
    }

    if (!isProtected && !matchedRun) {
      // Protect freshly created or in-flight worktrees whose worktree_path has not yet been written to SQLite
      try {
        const st = fs.statSync(fullPath);
        if (now - st.mtimeMs < UPLOAD_GRACE_MS) {
          isProtected = true;
          protectionCode = 'grace_period';
          protectionReason = '创建未满 30 分钟，自动瘦身暂保护';
          canManualForceDelete = true;
        }
      } catch {
        // ignore
      }
    }

    // Protect ALL worktrees (including completed ones!) that have uncommitted changes,
    // modified copied ignored files, resumable checkpoints, or missing/mismatched/corrupt creation registry
    if (isRegistryCorrupt) {
      isProtected = true;
      protectionCode = 'ownership_mismatch';
      protectionReason = 'Worktree 登记册（worktree-registry.json）损坏或不可读，为保护数据已暂停清理';
      canManualForceDelete = false;
    } else if (!isProtected) {
      const regEntry = getWorktreeRegistryEntry(fullPath);
      if (!regEntry) {
        isProtected = true;
        protectionCode = 'legacy_unregistered';
        const legacyDirty = await hasDirtyWorktree(fullPath);
        protectionReason = legacyDirty
          ? '旧版本创建（无登记册）且含未提交改动'
          : '旧版本创建（无登记册记录，工作区干净）';
        canManualForceDelete = true;
      } else if (regEntry.runId && activeSet.has(regEntry.runId)) {
        isProtected = true;
        protectionCode = 'active';
        protectionReason = '登记册关联的任务正在运行中，禁止清理';
        canManualForceDelete = false;
      } else if (matchedRun && regEntry.runId && regEntry.runId !== matchedRun.id) {
        isProtected = true;
        protectionCode = 'ownership_mismatch';
        protectionReason = '目录归属与任务记录不一致，自动瘦身跳过';
        canManualForceDelete = true;
      } else if ((await hasDirtyWorktree(fullPath)) || (await hasLocalIgnoredChanges(fullPath))) {
        isProtected = true;
        protectionCode = 'dirty';
        protectionReason = '含未提交改动或新增本地文件';
        canManualForceDelete = true;
      } else {
        // Verify actual ownership by a registered main repo before marking cleanable
        let verifiedOwner = false;
        const ownerRepoId = matchedWs?.repo_id || matchedRun?.repo_id || '';
        if (ownerRepoId) {
          const ownerRepo = repoByIdMap.get(ownerRepoId) || getRepoById(ownerRepoId);
          if (ownerRepo?.local_path) {
            verifiedOwner = await isRegisteredWorktreeCached(ownerRepo.local_path, fullPath);
          }
        }
        if (!verifiedOwner) {
          for (const repo of allRegisteredRepos) {
            if (repo.local_path && (await isRegisteredWorktreeCached(repo.local_path, fullPath))) {
              verifiedOwner = true;
              break;
            }
          }
        }
        if (!verifiedOwner) {
          isProtected = true;
          protectionCode = 'unverified_owner';
          protectionReason = '未在已注册主仓库的 worktree 列表中找到归属';
          canManualForceDelete = true;
        }
      }
    }

    const bytes = await calcEntryBytesSafe(fullPath);
    worktrees.push({
      name: displayName,
      fullPath,
      bytes,
      protected: isProtected,
      protectionCode,
      protectionReason,
      canManualForceDelete,
      run: matchedRun,
      workspace: matchedWs,
      containerName,
    });
  };

  if (wtRootCheck.ok) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(WORKTREES_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      const fullPath = path.join(WORKTREES_DIR, ent.name);
      // Inspect verified managed multi-workspace container (`ws-*`) children instead of misclassifying the container as `broken_orphan`
      const containerOwners = runsByContainerPath.get(normPath(fullPath)) || [];
      const containerRun = containerOwners.length === 1 ? containerOwners[0] : undefined;
      if (
        !ent.isSymbolicLink() &&
        ent.isDirectory() &&
        !overlapsRegisteredRepo(fullPath, registeredRepoPaths) &&
        isVerifiedManagedContainerDir(fullPath, containerOwners[0])
      ) {
        let childEntries: fs.Dirent[] = [];
        try {
          childEntries = (await fs.promises.readdir(fullPath, { withFileTypes: true })).filter(
            (c) => c.name !== MANAGED_CONTAINER_MARKER_FILE
          );
        } catch {
          childEntries = [];
        }
        if (childEntries.length === 0) {
          let isProtected = false;
          let protectionCode: StorageWorktreeProtectionCode = 'cleanable';
          let protectionReason = '空多工作区容器，可安全自动清理';
          let canManualForceDelete = true;
          const matchesActiveSuffix = activeIds.some(
            (aid) => ent.name.endsWith(`-${aid}`) || ent.name.endsWith(`-${aid.slice(0, 6)}`)
          );
          let containerMarkerExists = false;
          try {
            fs.lstatSync(path.join(fullPath, MANAGED_CONTAINER_MARKER_FILE));
            containerMarkerExists = true;
          } catch {
            containerMarkerExists = false;
          }
          const containerMarker = containerMarkerExists ? readManagedContainerMarker(fullPath) : null;
          const markerOwnerRun = containerMarker?.runId
            ? runById.get(containerMarker.runId)
            : undefined;
          const effectiveContainerRun = containerRun || markerOwnerRun;
          if (isRegistryCorrupt) {
            isProtected = true;
            protectionCode = 'ownership_mismatch';
            protectionReason = 'Worktree 登记册（worktree-registry.json）损坏或不可读，为保护数据已暂停清理';
            canManualForceDelete = false;
          } else if (containerOwners.length > 1) {
            isProtected = true;
            protectionCode = 'ownership_mismatch';
            protectionReason = '检测到多个任务同时指向该空多工作区容器，存在归属冲突，已暂停清理';
            canManualForceDelete = false;
          } else if (containerMarkerExists && !containerMarker) {
            isProtected = true;
            protectionCode = 'ownership_mismatch';
            protectionReason = '多工作区容器归属标记文件损坏或无效，为保护数据已暂停清理';
            canManualForceDelete = false;
          } else if (
            containerRun &&
            containerMarker?.runId &&
            containerMarker.runId !== containerRun.id
          ) {
            isProtected = true;
            protectionCode = 'ownership_mismatch';
            protectionReason = '多工作区容器归属标记与数据库任务不一致，为保护数据已暂停清理';
            canManualForceDelete = false;
          } else if (
            (effectiveContainerRun &&
              (activeSet.has(effectiveContainerRun.id) ||
                effectiveContainerRun.status === 'running' ||
                effectiveContainerRun.status === 'queued')) ||
            (containerMarker?.runId && activeSet.has(containerMarker.runId)) ||
            (!effectiveContainerRun && matchesActiveSuffix)
          ) {
            isProtected = true;
            protectionCode = 'active';
            protectionReason = '任务正在运行中，禁止清理';
            canManualForceDelete = false;
          } else if (effectiveContainerRun && effectiveContainerRun.status === 'waiting_review') {
            isProtected = true;
            protectionCode = 'waiting_review';
            protectionReason = '任务待验收中（如需放弃可手动清理）';
          } else if (effectiveContainerRun && hasProtectedCrossCheckpoint(effectiveContainerRun)) {
            isProtected = true;
            protectionCode = 'resumable';
            protectionReason = '含可恢复的交叉审查断点';
          } else if (effectiveContainerRun && hasStoredRunFollowups(effectiveContainerRun.id)) {
            isProtected = true;
            protectionCode = 'queued';
            protectionReason = '存在待执行追问队列，请先处理队列';
            canManualForceDelete = false;
          } else if (!effectiveContainerRun) {
            try {
              const st = fs.statSync(fullPath);
              if (now - st.mtimeMs < UPLOAD_GRACE_MS) {
                isProtected = true;
                protectionCode = 'grace_period';
                protectionReason = '创建未满 30 分钟，自动瘦身暂保护';
              }
            } catch {
              // ignore
            }
          }
          worktrees.push({
            name: ent.name,
            fullPath,
            bytes: 0,
            protected: isProtected,
            protectionCode,
            protectionReason,
            canManualForceDelete,
            run: containerRun,
            containerName: ent.name,
          });
          continue;
        }
        for (const childEnt of childEntries) {
          const childFullPath = path.join(fullPath, childEnt.name);
          await inspectWorktreeEntry(
            childEnt,
            childFullPath,
            `${ent.name}/${childEnt.name}`,
            ent.name,
            containerRun
          );
        }
        continue;
      }

      await inspectWorktreeEntry(ent, fullPath, ent.name);
    }

    // Also surface registry entries whose worktree directory already vanished from disk
    // while stale Git worktree metadata (`adminDir`) still remains in a main repository,
    // so users can see and retry cleanup directly from「设置 → 存储清理」.
    const seenWorktreeNorms = new Set(worktrees.map((w) => normPath(w.fullPath)));
    const registryEntries = listWorktreeRegistryEntries();
    let cachedRepoCommonDirs: Array<{ repoPath: string; commonDir: string }> | null = null;
    const getRepoCommonDirs = async () => {
      if (cachedRepoCommonDirs) return cachedRepoCommonDirs;
      const resolved: Array<{ repoPath: string; commonDir: string }> = [];
      for (const repo of listRepos()) {
        if (!repo.local_path || !fs.existsSync(repo.local_path)) continue;
        const commonDir = await getGitCommonDir(repo.local_path);
        if (commonDir) {
          resolved.push({ repoPath: repo.local_path, commonDir });
        }
      }
      cachedRepoCommonDirs = resolved;
      return resolved;
    };

    for (const { worktreePath: regPath, entry: regEntry } of registryEntries) {
      if (!regPath) continue;
      const regNorm = normPath(regPath);
      if (seenWorktreeNorms.has(regNorm)) continue;
      if (fs.existsSync(regPath)) continue;
      if (!isManagedWorktreePath(regPath)) continue;
      const relPosix = path.relative(WORKTREES_DIR, regPath).replace(/\\/g, '/');
      if (!relPosix || relPosix.startsWith('..') || path.isAbsolute(relPosix)) continue;
      const segs = relPosix.split('/');
      if (segs.length < 1 || segs.length > 2) continue;
      if (segs.some((s) => !s || s === '.' || s === '..')) continue;
      if (segs.length === 2 && !segs[0].toLowerCase().startsWith('ws-')) continue;

      let hasResidualAdmin = false;
      let ownerRepoOffline = false;
      if (regEntry.adminDir) {
        try {
          fs.lstatSync(regEntry.adminDir);
          hasResidualAdmin = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            hasResidualAdmin = true;
          }
        }
      }
      const matchedWs = wsByWorktreePath.get(regNorm);
      const matchedRun =
        (matchedWs ? runById.get(matchedWs.run_id) : undefined) ||
        runByWorktreePath.get(regNorm) ||
        (regEntry.runId ? runById.get(regEntry.runId) : undefined);
      const effectiveRepoFp = resolveEffectiveRepoFingerprint(
        regEntry,
        matchedWs ? [matchedWs] : [],
        matchedRun ? [matchedRun] : [],
        { isContainerChild: segs.length === 2, targetNorm: regNorm }
      );
      const repoCommons = await getRepoCommonDirs();
      let matchedOnlineRepo = false;
      for (const rc of repoCommons) {
        if (
          effectiveRepoFp &&
          (await matchesRepoIdentityFingerprint(effectiveRepoFp, rc.repoPath))
        ) {
          matchedOnlineRepo = true;
        }
        if (!hasResidualAdmin) {
          const insp = inspectStaleAdminDirsForWorktreePath(regPath, rc.commonDir, {
            preferredAdminDir: regEntry.adminDir,
            expectedOwnerToken: regEntry.worktreeToken || undefined,
            expectedAdminEntity: regEntry.adminDirEntity,
          });
          if (!insp.ok || insp.matches.length > 0) {
            hasResidualAdmin = true;
          }
        }
      }
      if (
        !hasResidualAdmin &&
        ((effectiveRepoFp && !matchedOnlineRepo) ||
          (!effectiveRepoFp && Boolean(regEntry.adminDir)) ||
          (await isPathInsideUnavailableRegisteredRepo(
            regEntry.adminDir,
            allRegisteredRepos
          )))
      ) {
        // Owning main repo is currently offline/unverified: keep visible so user knows metadata is unverified!
        ownerRepoOffline = true;
        hasResidualAdmin = true;
      }
      if (!hasResidualAdmin) continue;
      const isRunRunning = Boolean(
        (matchedRun && (activeSet.has(matchedRun.id) || matchedRun.status === 'running')) ||
          (regEntry.runId && activeSet.has(regEntry.runId))
      );
      seenWorktreeNorms.add(regNorm);
      worktrees.push({
        name: relPosix,
        fullPath: regPath,
        bytes: 0,
        protected: true,
        protectionCode: isRunRunning ? 'active' : 'broken_orphan',
        protectionReason: isRunRunning
          ? '登记册关联的任务正在运行中，禁止清理'
          : ownerRepoOffline
            ? '目录已移除，但所属主仓库当前离线，待仓库恢复后可重试清理残留 Git 元数据'
            : '目录已移除，但主仓库存在残留 Git Worktree 元数据（可手动重试清理）',
        canManualForceDelete: !isRunRunning,
        metadataOnly: true,
        run: matchedRun,
        workspace: matchedWs,
        ...(segs.length === 2 ? { containerName: segs[0] } : {}),
      });
    }
  }

  // 2. Pi sessions (never traverse symlinked/junctioned PI_SESSIONS_DIR root or symlinked entries)
  const piSessions: ScannedEntry[] = [];
  const verifiedPiRoot = getVerifiedManagedDirRoot(PI_SESSIONS_DIR, 'Pi 会话目录');
  if (verifiedPiRoot) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(verifiedPiRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      const fullPath = path.join(verifiedPiRoot, ent.name);
      let entryStat: fs.Stats | null = null;
      try {
        entryStat = await fs.promises.lstat(fullPath);
      } catch {
        continue;
      }
      if (ent.isSymbolicLink() || entryStat.isSymbolicLink()) {
        piSessions.push({ fullPath, name: ent.name, bytes: 0, protected: true });
        continue;
      }
      const bytes = await calcEntryBytesSafe(fullPath);
      // R2-P1-06 + R3-P1-03: Only regular `.jsonl` files strictly matching workbench legacy naming
      // (`codeup-<runId>`) are eligible for GC; unknown files, backups, and dirs stay protected!
      const rid = entryStat.isFile() ? extractManagedPiSessionJsonlRunId(ent.name) : null;
      const isProtected = !rid || protectedRunIds.has(rid);
      piSessions.push({ fullPath, name: ent.name, bytes, protected: isProtected, runId: rid || undefined });
    }
  }

  // 3. Uploads (never traverse symlinked/junctioned UPLOADS_DIR root or symlinked/non-file entries)
  const referencedUploads = collectReferencedUploadFilenames(runs);
  const uploads: ScannedEntry[] = [];
  const verifiedUploadsRoot = getVerifiedManagedDirRoot(UPLOADS_DIR, '上传素材目录');
  if (verifiedUploadsRoot) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(verifiedUploadsRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      const fullPath = path.join(verifiedUploadsRoot, ent.name);
      let st: fs.Stats | null = null;
      try {
        st = await fs.promises.lstat(fullPath);
      } catch {
        continue;
      }
      if (ent.isSymbolicLink() || st.isSymbolicLink() || !st.isFile()) {
        continue;
      }
      const baseName = getBaseUploadFilename(ent.name);
      const isProtected =
        referencedUploads.has(normUploadKey(baseName)) || now - st.mtimeMs < UPLOAD_GRACE_MS;
      uploads.push({ fullPath, name: ent.name, bytes: st.size, protected: isProtected });
    }
  }

  // 4. Run assets (never traverse symlinked/junctioned RUN_ASSETS_DIR root or `<runId>` entries)
  const runAssets: ScannedEntry[] = [];
  const verifiedRunAssetsRoot = getVerifiedRunAssetsRoot();
  if (verifiedRunAssetsRoot) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(verifiedRunAssetsRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      const fullPath = path.join(verifiedRunAssetsRoot, ent.name);
      let entryStat: fs.Stats | null = null;
      try {
        entryStat = await fs.promises.lstat(fullPath);
      } catch {
        continue;
      }
      // Strictly protect symlinks / Windows Junctions AND any non-directory top-level files so cleanup
      // ONLY ever touches real `<runId>` asset directories strictly contained inside RUN_ASSETS_DIR.
      if (ent.isSymbolicLink() || entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        runAssets.push({
          fullPath,
          name: ent.name,
          bytes: ent.isSymbolicLink() || entryStat.isSymbolicLink() ? 0 : entryStat.size,
          protected: true,
          runId: ent.name,
        });
        continue;
      }
      const bytes = await calcEntryBytesSafe(fullPath);
      const run = runById.get(ent.name);
      let isProtected = false;
      let cleanableBytesOverride: number | undefined;
      let preserveScreenshotsOnly = false;
      if (run) {
        isProtected = isRunAssetProtected(run, activeSet);
        if (!isProtected) {
          const verifiedRunDir = entryStat.isDirectory() ? getVerifiedRunAssetsDir(ent.name) : null;
          if (!verifiedRunDir) {
            isProtected = true;
          } else {
            // While the RunRecord still exists in SQLite, ONLY prune explicit ephemeral temp children
            // (preserving `screenshots/`, `workspace/`, and any future persistent asset dirs).
            let children: fs.Dirent[] = [];
            try {
              children = await fs.promises.readdir(verifiedRunDir, { withFileTypes: true });
            } catch {
              children = [];
            }
            preserveScreenshotsOnly = true;
            let ephemeralBytes = 0;
            let ephemeralCount = 0;
            for (const c of children) {
              if (c.isSymbolicLink() || !isEphemeralRunAssetChildName(c.name)) continue;
              ephemeralCount += 1;
              ephemeralBytes += await calcEntryBytesSafe(path.join(verifiedRunDir, c.name));
            }
            if (ephemeralCount === 0) {
              isProtected = true;
            } else {
              cleanableBytesOverride = ephemeralBytes;
            }
          }
        }
      } else {
        if (now - entryStat.mtimeMs < UPLOAD_GRACE_MS) {
          isProtected = true;
        }
      }
      runAssets.push({
        fullPath,
        name: ent.name,
        bytes,
        protected: isProtected,
        runId: ent.name,
        ...(cleanableBytesOverride !== undefined ? { cleanableBytes: cleanableBytesOverride } : {}),
        ...(preserveScreenshotsOnly ? { preserveScreenshotsOnly: true } : {}),
      });
    }
  }

  // 5. SQLite database
  const dbStats = getDbStats();
  const [dbBytes, walSize, shmSize] = await Promise.all([
    safeFileSizeAsync(dbStats.dbPath),
    safeFileSizeAsync(`${dbStats.dbPath}-wal`),
    safeFileSizeAsync(`${dbStats.dbPath}-shm`),
  ]);
  const walBytes = walSize + shmSize;

  return {
    activeRunCount: activeIds.length,
    worktrees,
    piSessions,
    uploads,
    runAssets,
    database: {
      bytes: dbBytes + walBytes,
      dbBytes,
      walBytes,
      runCount: dbStats.runCount,
      eventCount: dbStats.eventCount,
      queueCount: dbStats.queueCount,
    },
  };
}

function summarizeCategory(
  items: Array<{ bytes: number; protected: boolean; cleanableBytes?: number }>
): StorageCategoryStats {
  let bytes = 0;
  let cleanableBytes = 0;
  let cleanableCount = 0;
  let protectedCount = 0;
  for (const item of items) {
    bytes += item.bytes;
    if (item.protected) {
      protectedCount++;
    } else {
      cleanableBytes += item.cleanableBytes ?? item.bytes;
      cleanableCount++;
    }
  }
  return {
    bytes,
    count: items.length,
    cleanableBytes,
    cleanableCount,
    protectedCount,
  };
}

function buildOverviewFromScanned(
  scanned: Awaited<ReturnType<typeof scanStorageInternals>>
): StorageOverview {
  const worktrees = summarizeCategory(scanned.worktrees);
  const piSessions = summarizeCategory(scanned.piSessions);
  const uploads = summarizeCategory(scanned.uploads);
  const runAssets = summarizeCategory(scanned.runAssets);
  const mergeArtifacts = getMergeArtifactsSummary();

  const totalBytes =
    worktrees.bytes +
    piSessions.bytes +
    uploads.bytes +
    runAssets.bytes +
    mergeArtifacts.mergeWorktreesBytes +
    scanned.database.bytes;
  const cleanableBytes =
    worktrees.cleanableBytes +
    piSessions.cleanableBytes +
    uploads.cleanableBytes +
    runAssets.cleanableBytes;

  const worktreeItems: StorageWorktreeItem[] = scanned.worktrees
    .map((item) => ({
      name: item.name,
      fullPath: item.fullPath,
      bytes: item.bytes,
      protected: item.protected,
      protectionCode: item.protectionCode,
      protectionReason: item.protectionReason,
      canManualForceDelete: item.canManualForceDelete,
      ...(item.metadataOnly ? { metadataOnly: true } : {}),
      ...(item.containerName ? { containerName: item.containerName } : {}),
      ...(item.workspace
        ? {
            workspaceId: item.workspace.id,
            repoName: item.workspace.repo_name || undefined,
            branchName: item.workspace.branch_name || item.run?.branch_name,
          }
        : {}),
      ...(item.run
        ? {
            runId: item.run.id,
            workitemSerial: item.run.workitem_serial,
            runStatus: item.run.status,
            ...(!item.workspace ? { branchName: item.run.branch_name } : {}),
          }
        : {}),
    }))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));

  return {
    dataDir: DATA_DIR,
    totalBytes,
    cleanableBytes,
    activeRunCount: scanned.activeRunCount,
    worktrees,
    worktreeItems,
    piSessions,
    uploads,
    runAssets,
    mergeArtifacts,
    database: scanned.database,
  };
}

export async function cleanupOrphanMergeWorktreesForStorage(): Promise<
  OrphanMergeCleanupResult & { overview: StorageOverview }
> {
  if (!isDataDirOwnedByDb(getDbPath())) {
    throw new StorageActionError(
      403,
      `当前数据目录（${DATA_DIR}）的归属与数据库（${getDbPath()}）不一致，已拒绝清理临时合并工作区`
    );
  }
  const result = await cleanupOrphanMergeWorktrees();
  const overview = await getStorageOverview();
  return { ...result, overview };
}

export async function getStorageOverview(): Promise<StorageOverview> {
  const scanned = await scanStorageInternals();
  return buildOverviewFromScanned(scanned);
}

export async function cleanupStorage(
  options: StorageCleanupOptions
): Promise<StorageCleanupResult> {
  if (!isDataDirOwnedByDb(getDbPath())) {
    throw new Error(
      `当前数据目录（${DATA_DIR}）的归属与数据库（${getDbPath()}）不一致，已拒绝磁盘清理以防误删其他工作台实例的文件`
    );
  }
  const scanned = await scanStorageInternals();
  const before = buildOverviewFromScanned(scanned);
  const warnings: string[] = [];

  let removedWorktrees = 0;
  let removedPiSessions = 0;
  let removedUploads = 0;
  let removedRunAssets = 0;
  let vacuumed = false;

  if (options.worktrees) {
    for (const item of scanned.worktrees) {
      if (item.protected) continue;
      const res = await tryBatchCleanupWorktree({
        worktreePath: item.fullPath,
        runId: item.run?.id,
        workspaceId: item.workspace?.id,
      });
      if (res.removed) {
        removedWorktrees++;
      } else if (res.reason === 'dirty') {
        warnings.push(`已保护含未提交改动的 Worktree：${path.basename(item.fullPath)}`);
      } else if (res.reason === 'resumable' || res.reason === 'queued') {
        warnings.push(`已保护含断点或待执行队列的 Worktree：${path.basename(item.fullPath)}`);
      } else if (res.reason === 'protected_path' || res.reason === 'unverified_ownership') {
        warnings.push(`跳过归属未确认或受保护目录：${path.basename(item.fullPath)}`);
      } else if (res.reason === 'git_error') {
        warnings.push(`清理 Worktree ${path.basename(item.fullPath)} 失败：${res.detail || 'git 拒绝移除'}`);
      }
    }
  }

  const isRunStillProtectedNow = (rid?: string, forRunAssets = false): boolean => {
    if (!rid) return false;
    if (isRunActive(rid)) return true;
    const latest = getRunById(rid);
    if (!latest) return false;
    const activeSet = new Set(getActiveRunIds());
    return forRunAssets ? isRunAssetProtected(latest, activeSet) : isRunProtected(latest, activeSet);
  };

  const pathExistsOrIsSymlink = (p: string): boolean => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };

  if (options.piSessions) {
    const verifiedPiRootNow = getVerifiedManagedDirRoot(PI_SESSIONS_DIR, 'Pi 会话目录');
    if (!verifiedPiRootNow) {
      if (pathExistsOrIsSymlink(PI_SESSIONS_DIR)) {
        warnings.push('安全拦截：Pi 会话根目录校验失败（可能为符号链接或目录联接），已跳过 Pi 会话清理');
      }
    } else {
      for (const item of scanned.piSessions) {
        if (item.protected) continue;
        if (isRunStillProtectedNow(item.runId)) continue;
        let liveStat: fs.Stats;
        try {
          liveStat = fs.lstatSync(item.fullPath);
        } catch {
          continue;
        }
        if (
          liveStat.isSymbolicLink() ||
          !liveStat.isFile() ||
          !extractManagedPiSessionJsonlRunId(item.name)
        ) {
          warnings.push(`安全拦截：跳过符号链接或非遗留 Pi 会话文件：${item.name}`);
          continue;
        }
        try {
          const realEntry = fs.realpathSync(item.fullPath);
          if (!isPathInsideRoot(realEntry, verifiedPiRootNow) || realEntry === verifiedPiRootNow) {
            warnings.push(`安全拦截：拒绝删除越界 Pi 会话路径：${item.name}`);
            continue;
          }
          fs.unlinkSync(realEntry);
          removedPiSessions++;
          if (item.runId) {
            const latest = getRunById(item.runId);
            if (latest && latest.runner === 'pi' && latest.session_id) {
              // P1-06 + R2-P1-04: Clear DB session binding ONLY when the run's CURRENT Pi session
              // is confirmed `missing` (never wipe when `found`, `unsafe`, or `unavailable`!).
              const execRoots = resolveRunExecutionRoots(latest);
              const activeStatus = inspectPiSessionTranscriptStatus(latest.session_id, {
                cwd: execRoots.cwd || latest.worktree_path,
                protectedWorkspaceRoots: execRoots.allWorkspacePaths,
                writableRoots: execRoots.writableRoots,
                referenceRoots: execRoots.referenceRoots,
              });
              if (activeStatus.status === 'missing') {
                updateRunRecord(latest.id, { session_id: '', session_has_rotated_secrets: 0 });
                clearRunSessionSecretPool(latest.id);
              }
            }
          }
        } catch {
          warnings.push(`跳过占用中的 Pi 会话文件：${item.name}`);
        }
      }
    }
  }

  if (options.uploads) {
    const verifiedUploadsRootNow = getVerifiedManagedDirRoot(UPLOADS_DIR, '上传素材目录');
    if (!verifiedUploadsRootNow) {
      if (pathExistsOrIsSymlink(UPLOADS_DIR)) {
        warnings.push('安全拦截：上传素材根目录校验失败（可能为符号链接或目录联接），已跳过上传素材清理');
      }
    } else {
      // Rebuild one fresh reference snapshot synchronously right before the synchronous unlink loop,
      // closing scan-to-delete races without 4×N per-file SQLite LIKE scans.
      const referencedUploadsNow = collectReferencedUploadFilenames(listAllRuns());
      for (const item of scanned.uploads) {
        if (item.protected) continue;
        const baseName = getBaseUploadFilename(item.name);
        if (referencedUploadsNow.has(normUploadKey(baseName))) {
          continue;
        }
        let liveStat: fs.Stats;
        try {
          liveStat = fs.lstatSync(item.fullPath);
        } catch {
          continue;
        }
        if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
          warnings.push(`安全拦截：跳过符号链接或非文件上传路径：${item.name}`);
          continue;
        }
        try {
          const realFile = fs.realpathSync(item.fullPath);
          if (!isPathInsideRoot(realFile, verifiedUploadsRootNow) || realFile === verifiedUploadsRootNow) {
            warnings.push(`安全拦截：拒绝删除越界上传文件：${item.name}`);
            continue;
          }
          fs.unlinkSync(realFile);
          removedUploads++;
        } catch {
          warnings.push(`跳过无法删除的上传文件：${item.name}`);
        }
      }
    }
  }

  if (options.runAssets) {
    const verifiedRootNow = getVerifiedRunAssetsRoot();
    if (!verifiedRootNow) {
      if (pathExistsOrIsSymlink(RUN_ASSETS_DIR)) {
        warnings.push('安全拦截：受管任务素材根目录校验失败（可能为符号链接），已跳过临时素材清理');
      }
    } else {
      for (const item of scanned.runAssets) {
        if (item.protected) continue;
        if (isRunStillProtectedNow(item.runId, true)) continue;
        // Re-verify target right before deletion so a symlink/junction swapped in after scan can NEVER be traversed
        let liveStat: fs.Stats;
        try {
          liveStat = fs.lstatSync(item.fullPath);
        } catch {
          continue;
        }
        if (liveStat.isSymbolicLink() || !liveStat.isDirectory()) {
          warnings.push(`安全拦截：跳过符号链接或非目录资产路径：${item.name}`);
          continue;
        }
        const runStillExists = Boolean(item.runId && getRunById(item.runId));
        try {
          if (runStillExists) {
            const verifiedRunDir = getVerifiedRunAssetsDir(item.runId!);
            if (!verifiedRunDir) {
              warnings.push(`安全拦截：会话资产目录校验失败，已跳过：${item.name}`);
              continue;
            }
            // Preserve `screenshots/`, `workspace/`, and any non-ephemeral entries while the RunRecord exists;
            // ONLY prune verified, non-symlink entries in the explicit ephemeral temp allowlist.
            let children: fs.Dirent[] = [];
            try {
              children = fs.readdirSync(verifiedRunDir, { withFileTypes: true });
            } catch {
              children = [];
            }
            let removedAnyChild = false;
            for (const child of children) {
              if (!isEphemeralRunAssetChildName(child.name)) continue;
              const childFull = path.join(verifiedRunDir, child.name);
              let childStat: fs.Stats;
              try {
                childStat = fs.lstatSync(childFull);
              } catch {
                continue;
              }
              if (child.isSymbolicLink() || childStat.isSymbolicLink()) {
                warnings.push(`安全拦截：跳过符号链接临时子项：${item.name}/${child.name}`);
                continue;
              }
              const realChild = fs.realpathSync(childFull);
              if (!isPathInsideRoot(realChild, verifiedRunDir) || realChild === verifiedRunDir) {
                warnings.push(`安全拦截：拒绝删除越界资产子项：${item.name}/${child.name}`);
                continue;
              }
              fs.rmSync(realChild, {
                recursive: true,
                force: true,
                maxRetries: 3,
                retryDelay: 80,
              });
              removedAnyChild = true;
            }
            let remainingChildren = 0;
            try {
              remainingChildren = fs.readdirSync(verifiedRunDir).length;
            } catch {
              remainingChildren = 1;
            }
            if (remainingChildren === 0) {
              try {
                fs.rmdirSync(verifiedRunDir);
              } catch {
                // non-empty or already gone
              }
            }
            if (removedAnyChild || remainingChildren === 0) {
              removedRunAssets++;
            }
          } else {
            const realEntry = fs.realpathSync(item.fullPath);
            if (!isPathInsideRoot(realEntry, verifiedRootNow) || realEntry === verifiedRootNow) {
              warnings.push(`安全拦截：拒绝删除越界孤儿资产目录：${item.name}`);
              continue;
            }
            fs.rmSync(realEntry, {
              recursive: true,
              force: true,
              maxRetries: 3,
              retryDelay: 80,
            });
            removedRunAssets++;
          }
        } catch {
          warnings.push(`跳过占用中的临时素材目录：${item.name}`);
        }
      }
    }
  }

  if (options.vacuumDb) {
    if (getActiveRunIds().length > 0 || getPendingRunStartCount() > 0) {
      warnings.push('当前有任务正在运行或启动中，已自动跳过 SQLite 压缩整理（VACUUM）以避免锁冲突');
    } else {
      try {
        vacuumDatabase();
        vacuumed = true;
      } catch (err) {
        warnings.push(
          `SQLite 压缩整理失败：${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  const after = await getStorageOverview();
  const freedBytes = Math.max(0, before.totalBytes - after.totalBytes);

  return {
    freedBytes,
    removedWorktrees,
    removedPiSessions,
    removedUploads,
    removedRunAssets,
    vacuumed,
    warnings,
    overview: after,
  };
}

/**
 * User-confirmed manual cleanup for a single managed directory under `.data/worktrees/`.
 * Handles legacy pre-registry worktrees, dirty/waiting_review worktrees, and broken half-cleaned
 * orphan directories while strictly preserving all core safety invariants:
 * - refuses path traversal or non-direct children of `WORKTREES_DIR`
 * - refuses top-level symlinks, registered repos (at any depth), and standalone `.git/` repos
 * - refuses active/running tasks and tasks with queued followups
 * - unlinks ALL nested symlinks/junctions safely WITHOUT recursing into targets before removal
 */
export async function removeStorageWorktree(
  dirName: string,
  options?: {
    /** When true, caller explicitly requested metadata-only retry for an already-vanished directory; server refuses with 409 if any file/directory now exists at that path! */
    metadataOnly?: boolean;
    /** Optional test-only hook invoked after initial entity check and right before destructive preclean/delete. */
    beforeDestructiveAction?: () => void | Promise<void>;
    runGitRemoveFn?: typeof runGit;
    removeAdminDirFn?: typeof removeVerifiedWorktreeAdminDir;
  }
): Promise<RemoveStorageWorktreeResult> {
  if (!isDataDirOwnedByDb(getDbPath())) {
    throw new StorageActionError(
      403,
      `当前数据目录（${DATA_DIR}）的归属与数据库（${getDbPath()}）不一致，已拒绝磁盘清理以防误删其他工作台实例的文件`
    );
  }
  if (typeof dirName !== 'string' || !dirName || dirName.trim() !== dirName || /[\\\0:]/.test(dirName)) {
    throw new StorageActionError(400, 'Worktree 目录名称无效');
  }
  const segments = dirName.split('/');
  if (segments.length < 1 || segments.length > 2) {
    throw new StorageActionError(400, 'Worktree 目录名称无效');
  }
  for (const seg of segments) {
    if (!seg || seg.trim() !== seg || seg === '.' || seg === '..' || path.basename(seg) !== seg) {
      throw new StorageActionError(400, 'Worktree 目录名称无效');
    }
  }
  const isContainerChild = segments.length === 2;
  if (isContainerChild && !segments[0].toLowerCase().startsWith('ws-')) {
    throw new StorageActionError(
      400,
      'Worktree 目录名称无效：仅允许清理受管 .data/worktrees/ 直接子目录或 ws-* 容器内的子工作区'
    );
  }

  const wtRootSafe = isWorktreesRootSafeDirectory();
  if (!wtRootSafe.ok) {
    throw new StorageActionError(
      403,
      `安全护栏拦截：受管 Worktree 根目录不可用或为符号链接/联接点（${wtRootSafe.reason}），已拒绝删除操作`
    );
  }
  const parentContainerPath = isContainerChild ? path.join(WORKTREES_DIR, segments[0]) : '';
  let parentContainerMissing = false;
  if (isContainerChild) {
    try {
      const parentSt = fs.lstatSync(parentContainerPath);
      if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
        throw new StorageActionError(403, '安全护栏拦截：多工作区容器目录无效或为符号链接，禁止删除');
      }
    } catch (err) {
      if (err instanceof StorageActionError) throw err;
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        parentContainerMissing = true;
      } else {
        throw new StorageActionError(404, `容器目录 ${segments[0]} 不存在或已被清理`);
      }
    }
    if (!parentContainerMissing) {
      // P0-03: Parent MUST NOT be a Git worktree/repo itself, and MUST have verified container ownership!
      if (inspectWorktreeDotGit(parentContainerPath) !== 'missing') {
        throw new StorageActionError(
          403,
          `安全护栏拦截：父目录 ${segments[0]} 本身是 Git 仓库或单仓 Worktree，禁止按多工作区容器路径删除其子目录`
        );
      }
      if (!isVerifiedManagedContainerDir(parentContainerPath)) {
        throw new StorageActionError(
          403,
          `安全护栏拦截：父目录 ${segments[0]} 未通过受管多工作区容器归属校验，禁止删除其子目录`
        );
      }
    }
  }

  const fullPath = isContainerChild
    ? path.join(parentContainerPath, segments[1])
    : path.join(WORKTREES_DIR, segments[0]);
  try {
    if (fs.lstatSync(fullPath).isSymbolicLink()) {
      throw new StorageActionError(403, '安全护栏拦截：顶层符号链接禁止删除');
    }
  } catch (err) {
    if (err instanceof StorageActionError) throw err;
  }
  const expectedParentNorm = isContainerChild ? normPath(parentContainerPath) : normPath(WORKTREES_DIR);
  if (
    !isManagedWorktreePath(fullPath) ||
    normPath(path.dirname(path.resolve(fullPath))) !== expectedParentNorm
  ) {
    throw new StorageActionError(400, '仅允许清理工作台受管 .data/worktrees/ 下的受管子目录');
  }

  let releaseLock: (() => void) | null = null;
  try {
    releaseLock = acquireWorkspaceWriteLock(fullPath, '手动清理 Worktree 目录');
  } catch (err) {
    throw new StorageActionError(
      409,
      err instanceof Error ? err.message : '该 Worktree 目录正在被其他操作占用，请稍后再试'
    );
  }

  try {
    let topStat: fs.Stats | null = null;
    try {
      topStat = fs.lstatSync(fullPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        topStat = null;
      } else {
        throw new StorageActionError(
          500,
          `无法读取目录 ${dirName}：${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // P0-02: Fail closed immediately if worktree-registry.json is corrupt or unreadable —
    // NEVER degrade to legacy unregistered deletion or drop registry entries!
    const regLookup = getWorktreeRegistryEntryStrict(fullPath);
    if (regLookup.status === 'corrupt') {
      throw new StorageActionError(
        409,
        `安全护栏拦截：Worktree 登记册（worktree-registry.json）读取或解析失败（${regLookup.error}），为防止跳过实体与归属校验导致误删，已暂停清理`
      );
    }

    // P0-01: When caller requested metadata-only retry (for a vanished directory surfaced in overview),
    // strictly require target path to STILL be ENOENT so a newly created directory at the same path
    // can NEVER be recursively deleted by a stale retry click!
    if (options?.metadataOnly && topStat !== null) {
      throw new StorageActionError(
        409,
        `安全护栏拦截：原路径 ${dirName} 下已出现新的目录或文件，已拒绝仅元数据重试清理以防误删新建内容；请刷新存储列表后重新确认`
      );
    }

    // Missing-directory metadata-residual retry path: when the worktree folder already vanished
    // from disk (e.g. previous deletion failed on adminDir lock/EBUSY), allow targeted metadata
    // cleanup ONLY when a historical registry entry still authorizes it!
    // R10-P1-01: Once the registry entry is already gone, NEVER fall back to repo-wide enumeration
    // (a duplicate `metadataOnly` retry MUST return 404 instead of touching unrelated sibling adminDirs!).
    if (!topStat) {
      const regEntry = regLookup.entry;
      if (!regEntry) {
        throw new StorageActionError(404, `目录 ${dirName} 不存在或已完成清理`);
      }
      const allRegisteredRepos = listRepos();
      const registeredRepos = allRegisteredRepos
        .filter((r) => r.local_path && fs.existsSync(r.local_path))
        .sort((a, b) => normPath(a.local_path).localeCompare(normPath(b.local_path)));
      const targetNorm = normPath(fullPath);
      const allRunWorkspaces = listAllRunWorkspaces();
      const matchedWorkspaces = allRunWorkspaces.filter(
        (w) =>
          w.workspace_mode !== 'direct' &&
          w.access === 'write' &&
          w.worktree_path &&
          normPath(w.worktree_path) === targetNorm
      );
      const matchedRunIds = new Set<string>(matchedWorkspaces.map((w) => w.run_id));
      const allRuns = listAllRuns();
      const matchedRuns = allRuns.filter(
        (r) =>
          matchedRunIds.has(r.id) ||
          (r.workspace_mode !== 'direct' && r.worktree_path && normPath(r.worktree_path) === targetNorm)
      );
      // R10-P1-04: Reject conflicting DB workspace/run bindings BEFORE touching any metadata!
      assertUniqueDbOwnershipForWorktree(dirName, matchedWorkspaces, matchedRuns, regEntry);
      const repoConstraints = resolveRepoIdentityConstraints(
        regEntry,
        matchedWorkspaces,
        matchedRuns,
        { isContainerChild, targetNorm }
      );
      const effectiveRepoFp = repoConstraints.effectiveFp;
      const preferredOnly = Boolean(regEntry?.adminDir);
      // R11-P0-01 + R12-P0-01: Treat weak path-only, unborn, and empty fingerprints identically —
      // whenever no strong root-commit identity exists, ALWAYS require a verifiable `regEntry.adminDir`!
      const requiresPreferredProof = !repoConstraints.hasStrongIdentity;
      const repoProbeList: Array<{
        repoLocalPath: string;
        commonDir: string;
        matches: StaleAdminDirMatch[];
        inspectionOk: boolean;
        repoMatchesRegistry: boolean;
      }> = [];
      let foundAnyMetadata = false;
      let matchedOnlineRegistryRepo = false;
      for (const repo of registeredRepos) {
        const commonDir = await getGitCommonDir(repo.local_path);
        const repoMatchesRegistry = Boolean(
          repoConstraints.allRequiredFps.length > 0 &&
            (await matchesAllRepoIdentityConstraints(
              repoConstraints.allRequiredFps,
              repo.local_path
            ))
        );
        if (repoMatchesRegistry) {
          matchedOnlineRegistryRepo = true;
        }
        const insp = commonDir
          ? inspectStaleAdminDirsForWorktreePath(fullPath, commonDir, {
              preferredAdminDir: regEntry?.adminDir,
              expectedOwnerToken: regEntry?.worktreeToken || undefined,
              expectedAdminEntity: regEntry?.adminDirEntity,
              preferredOnly,
            })
          : { ok: true, matches: [] };
        if (insp.matches.length > 0 || !insp.ok) {
          foundAnyMetadata = true;
        }
        if (repoMatchesRegistry || insp.matches.length > 0 || !insp.ok) {
          repoProbeList.push({
            repoLocalPath: repo.local_path,
            commonDir,
            matches: insp.matches,
            inspectionOk: insp.ok,
            repoMatchesRegistry,
          });
        }
      }
      if (!regEntry && !foundAnyMetadata) {
        throw new StorageActionError(404, `目录 ${dirName} 不存在或已被清理`);
      }

      const activeIds = getActiveRunIds();
      const activeSet = new Set(activeIds);

      const releaseRunControls: Array<() => void> = [];
      const sortedControlRunIds = Array.from(new Set(matchedRuns.map((r) => r.id))).sort();
      try {
        for (const rid of sortedControlRunIds) {
          try {
            releaseRunControls.push(acquireRunControlLock(rid, '重试清理 Worktree 元数据'));
          } catch (err) {
            throw new StorageActionError(
              409,
              err instanceof Error ? err.message : `任务 ${rid} 正在执行其他控制操作，请稍后再清理`
            );
          }
        }
        for (const run of matchedRuns) {
          if (isRunActive(run.id) || activeSet.has(run.id) || run.status === 'running') {
            throw new StorageActionError(
              409,
              `任务 ${run.workitem_serial || run.id} 正在运行中，禁止清理该 Worktree 元数据`
            );
          }
          if (hasStoredRunFollowups(run.id)) {
            throw new StorageActionError(
              409,
              `任务 ${run.workitem_serial || run.id} 存在待执行追问队列，请先清空队列后再清理`
            );
          }
        }
        if (regEntry?.runId && (isRunActive(regEntry.runId) || activeSet.has(regEntry.runId))) {
          throw new StorageActionError(409, '该目录关联的任务正在运行中，禁止清理');
        }

        // P0-01: Require POSITIVE online proof of the owning repo whenever a registry entry
        // references a repo fingerprint OR a historical `adminDir`:
        // - If `effectiveRepoFp` is known, an online registered repo MUST match it.
        // - If `effectiveRepoFp` is empty yet `regEntry.adminDir` was recorded, we MUST positively
        //   locate & remove that adminDir in an online registered repo (if adminDir is ENOENT
        //   without any repo fingerprint proof, the original repo may be offline or replaced by an
        //   empty dir / unrelated Repo B -> fail closed 409!).
        let metadataCleanupIncomplete = Boolean(
          (effectiveRepoFp && !matchedOnlineRegistryRepo) ||
            (requiresPreferredProof &&
              (!regEntry?.adminDir || (!regEntry.worktreeToken && !regEntry.adminDirEntity))) ||
            (await isPathInsideUnavailableRegisteredRepo(regEntry?.adminDir, allRegisteredRepos))
        );
        let removedPreferredAdmin = false;
        let effectiveEmptyAdminOnlyMeta = Boolean(regEntry?.emptyAdminRmdirOnly);
        // R10-P1-03: Never copy legacy path-only or raw-URL strings from `effectiveRepoFp` into DB;
        // always derive a fresh canonical credential-free fingerprint from the verified online repo!
        let verifiedRepoFpForDbMeta = '';
        if (!metadataCleanupIncomplete) {
          for (const probe of repoProbeList) {
            if (isRepoCommonMergeActive(probe.repoLocalPath)) {
              metadataCleanupIncomplete = true;
              continue;
            }
            const releaseMetaOp = acquireRepoSharedMetaOp(
              probe.repoLocalPath,
              '定向重试清理残留 Worktree 元数据'
            );
            try {
              if (isRepoCommonMergeActive(probe.repoLocalPath)) {
                metadataCleanupIncomplete = true;
                continue;
              }
              if (!probe.commonDir || !probe.inspectionOk) {
                metadataCleanupIncomplete = true;
                continue;
              }
              if (effectiveRepoFp && probe.matches.length > 0 && !probe.repoMatchesRegistry) {
                metadataCleanupIncomplete = true;
                continue;
              }
              if (regEntry?.adminDir) {
                // R8-P1-02 + R9-P1-03 + R11-P1-05: Re-verify preferred adminDir under repo lock,
                // enforcing `emptyAdminRmdirOnly` across retries and persisting verified fingerprint
                // + `emptyAdminRmdirOnly` BEFORE touching the directory!
                const liveInsp = inspectStaleAdminDirsForWorktreePath(fullPath, probe.commonDir, {
                  preferredAdminDir: regEntry.adminDir,
                  expectedOwnerToken: regEntry.worktreeToken || undefined,
                  expectedAdminEntity: regEntry.adminDirEntity,
                  preferredOnly: true,
                });
                const verifiedPreferred = liveInsp.ok
                  ? liveInsp.matches.find((m) =>
                      isPreferredAdminMatchVerifiedForCleanup(m, {
                        emptyAdminRmdirOnly: effectiveEmptyAdminOnlyMeta,
                      })
                    )
                  : undefined;
                if (requiresPreferredProof && !verifiedPreferred) {
                  metadataCleanupIncomplete = true;
                  continue;
                }
                const enteringEmptyAdminOnly = Boolean(verifiedPreferred?.emptyVerifiedAdmin);
                if (enteringEmptyAdminOnly) {
                  effectiveEmptyAdminOnlyMeta = true;
                }
                // R12-P2-01: Compute live canonical fingerprint ONCE whenever `requiresPreferredProof`
                // OR `probe.repoMatchesRegistry` so first-time `emptyAdminRmdirOnly` upgrade with empty DB
                // fingerprint ALSO populates `verifiedRepoFpForDbMeta` without a spurious 409!
                const liveRepoFpMeta =
                  requiresPreferredProof || probe.repoMatchesRegistry
                    ? (await getRepoIdentityFingerprint(probe.repoLocalPath)) || ''
                    : '';
                if (
                  requiresPreferredProof ||
                  (enteringEmptyAdminOnly && !regEntry.emptyAdminRmdirOnly)
                ) {
                  if (
                    (requiresPreferredProof && !liveRepoFpMeta) ||
                    !recordWorktreeRegistryEntry(fullPath, {
                      ...regEntry,
                      ...(requiresPreferredProof && liveRepoFpMeta
                        ? { repoCommonDir: liveRepoFpMeta }
                        : {}),
                      ...(effectiveEmptyAdminOnlyMeta ? { emptyAdminRmdirOnly: true } : {}),
                    })
                  ) {
                    throw new StorageActionError(
                      409,
                      `目录 ${dirName} 的 Worktree 登记册写入失败（worktree-registry.json 可能已损坏或被占用），为保留归属证明已中止清理`
                    );
                  }
                }
                if (liveRepoFpMeta) {
                  verifiedRepoFpForDbMeta = liveRepoFpMeta;
                }
              } else if (probe.repoMatchesRegistry) {
                verifiedRepoFpForDbMeta = (await getRepoIdentityFingerprint(probe.repoLocalPath)) || '';
              }
              const metaRes = await removeTargetedStaleAdminDirsForWorktreePath(
                fullPath,
                probe.commonDir,
                {
                  preferredAdminDir: regEntry?.adminDir,
                  expectedOwnerToken: regEntry?.worktreeToken || undefined,
                  expectedAdminEntity: regEntry?.adminDirEntity,
                  preferredOnly,
                  emptyAdminRmdirOnly: effectiveEmptyAdminOnlyMeta,
                }
              );
              if (metaRes.failed) {
                metadataCleanupIncomplete = true;
              } else if (metaRes.preferredRemoved > 0) {
                removedPreferredAdmin = true;
              }
            } finally {
              releaseMetaOp();
            }
          }
        }
        if (requiresPreferredProof && !removedPreferredAdmin) {
          metadataCleanupIncomplete = true;
        }

        // Verify any recorded adminDir is actually gone on disk before clearing registry
        if (regEntry?.adminDir) {
          try {
            fs.lstatSync(regEntry.adminDir);
            metadataCleanupIncomplete = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              metadataCleanupIncomplete = true;
            }
          }
        }

        if (metadataCleanupIncomplete) {
          throw new StorageActionError(
            409,
            `目录 ${dirName} 的主仓库 Git Worktree 元数据仍未能清理（可能被锁定、正在合并、归属无法复验或所属仓库当前离线/已变更），已保留登记记录以便稍后排查`
          );
        }

        // R14-2 P1-02: Re-verify `fullPath` is STILL strictly `ENOENT` right before persisting DB /
        // clearing registry (aborts cleanly if a directory reappeared mid-recovery!).
        if (probeWorktreePathState(fullPath) !== 'enoent') {
          throw new StorageActionError(
            409,
            `安全护栏拦截：目录 ${dirName} 在残留元数据恢复期间重新出现或状态异常，已中止本次恢复并保留登记与任务记录`
          );
        }

        // R9-P1-02 + R10-P1-03 + R10-P1-04: Persist fresh canonical repo fingerprint into DB
        // BEFORE deleting the last registry proof (fail closed if DB target verification fails!).
        persistCanonicalRepoFpForMatchedDbOwners(
          dirName,
          fullPath,
          verifiedRepoFpForDbMeta,
          matchedWorkspaces,
          matchedRuns
        );

        if (!deleteWorktreeRegistryEntry(fullPath)) {
          throw new StorageActionError(
            409,
            `目录 ${dirName} 的 Worktree 登记册删除失败（worktree-registry.json 可能已损坏或被占用），已保留任务记录以便稍后重试`
          );
        }
        // P1-01 + R7-P1-03: When `metadataOnly === true`, NEVER delete any existing parent container
        // directory or its `.codeup-multi-ws.json` marker on disk! Otherwise verify DB owners +
        // marker consistency via unified guard before removing an empty parent container.
        const expectedContainerRunId =
          regEntry?.runId || matchedWorkspaces[0]?.run_id || matchedRuns[0]?.id;
        const parentRemoval =
          !options?.metadataOnly &&
          isContainerChild &&
          !parentContainerMissing &&
          Boolean(parentContainerPath)
            ? tryRemoveEmptyManagedContainerAuthorized(parentContainerPath, {
                expectedRunId: expectedContainerRunId,
                activeSet,
              })
            : { removed: false, clearedOwnerIds: [] };
        const removedEmptyContainer = parentRemoval.removed;

        const clearedWsIds = new Set(matchedWorkspaces.map((w) => w.id));
        const shouldClearMissingParentForRun = (runId: string): boolean => {
          if (removedEmptyContainer) return true;
          if (!isContainerChild || !parentContainerMissing || !parentContainerPath) return false;
          if (fs.existsSync(parentContainerPath)) return false;
          // P2-01: Clear stale workspace_root_path when the container directory is confirmed absent
          // AND no other write workspace of this run still lives inside `parentContainerPath`.
          const hasOtherWorkspaceInContainer = allRunWorkspaces.some(
            (w) =>
              w.run_id === runId &&
              !clearedWsIds.has(w.id) &&
              w.access === 'write' &&
              w.workspace_mode !== 'direct' &&
              Boolean(w.worktree_path) &&
              isSameOrChildPath(parentContainerPath, w.worktree_path)
          );
          return !hasOtherWorkspaceInContainer;
        };

        const updatedRunIds = new Set<string>();
        for (const ws of matchedWorkspaces) {
          const canClearContainer = shouldClearMissingParentForRun(ws.run_id);
          clearRunWorkspaceWorktreePathIfMatches(ws.run_id, ws.id, fullPath, {
            clearContainerPath: canClearContainer ? parentContainerPath : undefined,
          });
          updatedRunIds.add(ws.run_id);
        }
        for (const run of matchedRuns) {
          const clearRoot =
            shouldClearMissingParentForRun(run.id) &&
            run.workspace_root_path &&
            normPath(run.workspace_root_path) === normPath(parentContainerPath);
          if (updatedRunIds.has(run.id)) {
            updateAndBroadcastRun(
              run.id,
              clearRoot ? { workspace_root_path: '' } : {},
              { preserveUpdatedAt: true }
            );
          } else if (run.worktree_path && normPath(run.worktree_path) === targetNorm) {
            updateAndBroadcastRun(run.id, {
              worktree_path: '',
              ...(clearRoot ? { workspace_root_path: '' } : {}),
            });
          }
        }

        const overview = await getStorageOverview();
        return {
          removed: true,
          name: dirName,
          freedBytes: 0,
          overview,
        };
      } finally {
        for (let i = releaseRunControls.length - 1; i >= 0; i--) {
          releaseRunControls[i]();
        }
      }
    }

    if (topStat.isSymbolicLink()) {
      throw new StorageActionError(403, '安全护栏拦截：顶层符号链接禁止删除');
    }
    if (!topStat.isDirectory()) {
      throw new StorageActionError(403, '安全护栏拦截：仅允许删除受管 Worktree 目录');
    }

    const registeredRepoPaths = collectRegisteredRepoPaths();
    if (overlapsRegisteredRepo(fullPath, registeredRepoPaths)) {
      throw new StorageActionError(403, '安全护栏拦截：该目录与已注册主代码仓库重叠，禁止删除');
    }

    const dotGitKind = inspectWorktreeDotGit(fullPath);
    if (dotGitKind === 'standalone_dir') {
      throw new StorageActionError(
        403,
        '安全护栏拦截：检测到独立 Git 仓库（含 .git 目录），禁止通过工作台删除'
      );
    }
    if (dotGitKind === 'invalid') {
      throw new StorageActionError(
        403,
        '安全护栏拦截：目录结构异常（非受管 Worktree 且非普通残留目录），禁止删除'
      );
    }

    // Check active runs, queued followups, and registry run ownership under lock
    const activeIds = getActiveRunIds();
    const activeSet = new Set(activeIds);
    const targetNorm = normPath(fullPath);

    // Handle 1-segment managed multi-workspace container (`ws-*`) safely:
    // NEVER recursively delete ANY non-empty `ws-*` directory lacking `.git` (even if marker/DB ownership was lost, P0-03)!
    // Also acquire `runControlLock` on container owners BEFORE checking/removing (P1-08).
    if (!isContainerChild && isManagedContainerPath(fullPath) && dotGitKind === 'missing') {
      const containerRegState = readWorktreeRegistryState();
      if (containerRegState.status === 'corrupt') {
        throw new StorageActionError(
          409,
          `Worktree 登记册（worktree-registry.json）损坏或不可读（${containerRegState.error}），为保护数据已暂停清理空容器`
        );
      }
      const children = fs
        .readdirSync(fullPath)
        .filter((name) => name !== MANAGED_CONTAINER_MARKER_FILE);
      if (children.length > 0) {
        throw new StorageActionError(
          400,
          `请分别清理多工作区容器 ${dirName} 内的各个子目录，不支持直接整包删除非空容器`
        );
      }
      if (!isVerifiedManagedContainerDir(fullPath)) {
        throw new StorageActionError(
          409,
          `安全护栏拦截：目录 ${dirName} 命中多工作区容器命名空间但缺少归属凭证，已拒绝自动删除`
        );
      }
      const containerOwners = listAllRuns().filter(
        (r) => r.workspace_root_path && normPath(r.workspace_root_path) === targetNorm
      );
      const marker = readManagedContainerMarker(fullPath);
      const markerRun = marker?.runId ? getRunById(marker.runId) : undefined;
      const controlIds = Array.from(
        new Set([
          ...containerOwners.map((o) => o.id),
          ...(marker?.runId ? [marker.runId] : []),
        ])
      ).sort();
      const releaseContainerControls: Array<() => void> = [];
      try {
        for (const ownerId of controlIds) {
          try {
            releaseContainerControls.push(acquireRunControlLock(ownerId, '手动清理空容器目录'));
          } catch (err) {
            throw new StorageActionError(
              409,
              err instanceof Error ? err.message : `任务 ${ownerId} 正在执行控制操作，请稍后再清理容器`
            );
          }
        }
        // Re-check emptiness and owner active status AFTER acquiring runControlLock (P1-08)
        const recheckedChildren = fs
          .readdirSync(fullPath)
          .filter((name) => name !== MANAGED_CONTAINER_MARKER_FILE);
        if (recheckedChildren.length > 0) {
          throw new StorageActionError(
            400,
            `多工作区容器 ${dirName} 内已有新的子目录，不支持直接删除非空容器`
          );
        }
        const ownersToCheck = [
          ...containerOwners,
          ...(markerRun && !containerOwners.some((o) => o.id === markerRun.id) ? [markerRun] : []),
        ];
        for (const owner of ownersToCheck) {
          const liveOwner = getRunById(owner.id) || owner;
          if (
            isRunActive(liveOwner.id) ||
            activeSet.has(liveOwner.id) ||
            liveOwner.status === 'running' ||
            liveOwner.status === 'queued'
          ) {
            throw new StorageActionError(
              409,
              `任务 ${liveOwner.workitem_serial || liveOwner.id} 正在运行中，禁止清理该容器目录`
            );
          }
          if (hasStoredRunFollowups(liveOwner.id)) {
            throw new StorageActionError(
              409,
              `任务 ${liveOwner.workitem_serial || liveOwner.id} 存在待执行追问队列，请先清空队列后再清理`
            );
          }
        }
        if (marker?.runId && (isRunActive(marker.runId) || activeSet.has(marker.runId))) {
          throw new StorageActionError(409, '检测到运行中任务正在使用该容器目录，禁止清理');
        }
        if (
          containerOwners.length === 0 &&
          activeIds.some((aid) => dirName.endsWith(`-${aid}`) || dirName.endsWith(`-${aid.slice(0, 6)}`))
        ) {
          throw new StorageActionError(409, '检测到运行中任务正在使用该目录，禁止清理');
        }
        const containerRemoval = tryRemoveEmptyManagedContainerAuthorized(fullPath, {
          activeSet,
        });
        if (!containerRemoval.removed) {
          throw new StorageActionError(
            409,
            `无法删除空容器目录 ${dirName}（容器标记归属与数据库任务不一致、标记损坏或目录正被占用）`
          );
        }
        for (const ownerId of containerRemoval.clearedOwnerIds) {
          updateAndBroadcastRun(ownerId, { workspace_root_path: '' }, { preserveUpdatedAt: true });
        }
      } finally {
        for (let i = releaseContainerControls.length - 1; i >= 0; i--) {
          releaseContainerControls[i]();
        }
      }
      const overview = await getStorageOverview();
      return {
        removed: true,
        name: dirName,
        freedBytes: 0,
        overview,
      };
    }

    const matchedWorkspaces = listAllRunWorkspaces().filter(
      (w) =>
        w.workspace_mode !== 'direct' &&
        w.access === 'write' &&
        w.worktree_path &&
        normPath(w.worktree_path) === targetNorm
    );
    const matchedRunIds = new Set<string>(matchedWorkspaces.map((w) => w.run_id));
    const allRuns = listAllRuns();
    const matchedRuns = allRuns.filter(
      (r) =>
        matchedRunIds.has(r.id) ||
        (r.workspace_mode !== 'direct' && r.worktree_path && normPath(r.worktree_path) === targetNorm)
    );

    const releaseRunControls: Array<() => void> = [];
    const sortedControlRunIds = Array.from(new Set(matchedRuns.map((r) => r.id))).sort();
    try {
      for (const rid of sortedControlRunIds) {
        try {
          releaseRunControls.push(acquireRunControlLock(rid, '手动清理 Worktree 目录'));
        } catch (err) {
          throw new StorageActionError(
            409,
            err instanceof Error ? err.message : `任务 ${rid} 正在执行其他控制操作，请稍后再清理`
          );
        }
      }

      for (const run of matchedRuns) {
        if (isRunActive(run.id) || activeSet.has(run.id) || run.status === 'running') {
          throw new StorageActionError(
            409,
            `任务 ${run.workitem_serial || run.id} 正在运行中，请先中止任务后再清理该目录`
          );
        }
        if (hasStoredRunFollowups(run.id)) {
          throw new StorageActionError(
            409,
            `任务 ${run.workitem_serial || run.id} 存在待执行追问队列，请先清空队列后再清理`
          );
        }
      }

    const regEntry = regLookup.entry;
    if (regEntry?.runId && (isRunActive(regEntry.runId) || activeSet.has(regEntry.runId))) {
      throw new StorageActionError(409, '该目录关联的任务正在运行中，禁止清理');
    }
    // R10-P1-04: Reject conflicting DB workspace/run bindings BEFORE any destructive action!
    assertUniqueDbOwnershipForWorktree(dirName, matchedWorkspaces, matchedRuns, regEntry);
    const repoConstraints = resolveRepoIdentityConstraints(
      regEntry,
      matchedWorkspaces,
      matchedRuns,
      { isContainerChild, targetNorm }
    );
    const effectiveRepoFp = repoConstraints.effectiveFp;
    // Establish ONE authoritative directory entity identity BEFORE any async repo/git checks
    // and enforce it consistently through preclean, `git worktree remove`, and recursive removal!
    let authorizedWtIdentity: DirEntityIdentity | null = null;
    if (regEntry?.dirEntity) {
      authorizedWtIdentity = parseRecordedDirEntity(regEntry.dirEntity);
      if (!authorizedWtIdentity || !matchesDirEntityIdentity(fullPath, authorizedWtIdentity)) {
        throw new StorageActionError(
          409,
          `安全护栏拦截：目录 ${dirName} 的实体身份与历史登记的 Worktree 不一致（原路径可能已被新建目录替换），已保留现场并拒绝删除`
        );
      }
    } else {
      authorizedWtIdentity = captureDirEntityIdentity(fullPath);
      if (!authorizedWtIdentity) {
        throw new StorageActionError(
          409,
          `安全护栏拦截：无法获取目录 ${dirName} 的可靠实体身份，已拒绝清理`
        );
      }
    }

    const suffixTargetName = isContainerChild ? segments[0] : segments[0];
    if (
      matchedRuns.length === 0 &&
      activeIds.some(
        (aid) =>
          suffixTargetName.endsWith(`-${aid}`) || suffixTargetName.endsWith(`-${aid.slice(0, 6)}`)
      )
    ) {
      throw new StorageActionError(409, '检测到运行中任务正在使用该目录，禁止清理');
    }

    const beforeBytes = await calcEntryBytesSafe(fullPath);

    const registeredRepos = listRepos();

    // R10-P1-03: Always derive a fresh canonical credential-free fingerprint from the verified
    // online repo (NEVER copy legacy path-only or raw-URL strings from `effectiveRepoFp` into DB!).
    let verifiedRepoFpForDb = '';

    if (dotGitKind === 'linked') {
      let ownerRepoPath = '';
      let gitProbeFailed = false;
      let isGitLocked = false;
      const targetRealNorm = tryRealNormPath(fullPath);
      const probeCandidateRepo = async (repoPath: string): Promise<boolean> => {
        if (!repoPath || !fs.existsSync(repoPath)) return false;
        try {
          const entries = await listGitWorktrees(repoPath);
          for (const wt of entries) {
            if (wt.isMain) continue;
            if (tryRealNormPath(wt.path) === targetRealNorm || normPath(wt.path) === targetNorm) {
              // Require bidirectional `.git <-> adminDir` proof so a stale one-way adminDir in
              // Repo A never hijacks a live linked worktree owned by Repo B!
              const candCommonDir = await getGitCommonDir(repoPath);
              if (!candCommonDir || !resolveVerifiedWorktreeAdminDir(fullPath, candCommonDir)) {
                return false;
              }
              if (wt.locked) {
                isGitLocked = true;
              }
              return true;
            }
          }
          return false;
        } catch {
          gitProbeFailed = true;
          return false;
        }
      };

      for (const ws of matchedWorkspaces) {
        const repo = getRepoById(ws.repo_id);
        if (repo?.local_path && (await probeCandidateRepo(repo.local_path))) {
          ownerRepoPath = repo.local_path;
          break;
        }
      }
      if (!ownerRepoPath) {
        for (const run of matchedRuns) {
          const repo = getRepoById(run.repo_id);
          if (repo?.local_path && (await probeCandidateRepo(repo.local_path))) {
            ownerRepoPath = repo.local_path;
            break;
          }
        }
      }
      if (!ownerRepoPath) {
        for (const repo of registeredRepos) {
          if (repo.local_path && (await probeCandidateRepo(repo.local_path))) {
            ownerRepoPath = repo.local_path;
            break;
          }
        }
      }

      if (isGitLocked) {
        throw new StorageActionError(
          409,
          `Worktree 目录 ${dirName} 已被 Git 锁定（git worktree lock），为保护数据安全已拒绝清理`
        );
      }

      if (!ownerRepoPath && gitProbeFailed) {
        throw new StorageActionError(
          409,
          `无法可靠核验 Worktree 目录 ${dirName} 的仓库归属（git worktree list 执行失败），为保护数据安全已暂停清理`
        );
      }

      if (ownerRepoPath) {
        if (isRepoCommonMergeActive(ownerRepoPath) || isRepoCommonMergeActive(fullPath)) {
          throw new StorageActionError(
            409,
            `所属仓库当前正在执行本地分支合并，请等待合并完成后再清理 Worktree 目录 ${dirName}`
          );
        }
        const releaseMetaOp = acquireRepoSharedMetaOp(ownerRepoPath, '手动清理 Worktree');
        try {
          if (isRepoCommonMergeActive(ownerRepoPath) || isRepoCommonMergeActive(fullPath)) {
            throw new StorageActionError(
              409,
              `所属仓库当前正在执行本地分支合并，请等待合并完成后再清理 Worktree 目录 ${dirName}`
            );
          }
          // R12-P0-02: Enforce ALL DB & registry repo fingerprint constraints EVEN WHEN `regEntry` is missing!
          if (repoConstraints.allRequiredFps.length > 0) {
            const idMatch = await matchesAllRepoIdentityConstraints(
              repoConstraints.allRequiredFps,
              ownerRepoPath
            );
            if (!idMatch) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：Worktree 目录 ${dirName} 的仓库身份指纹与登记记录或数据库记录不一致，已拒绝清理`
              );
            }
          }
          if (regEntry) {
            if (regEntry.emptyAdminRmdirOnly) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：目录 ${dirName} 已进入仅非递归空元数据目录恢复模式（emptyAdminRmdirOnly），拒绝普通 linked 清理以防误删新恢复内容`
              );
            }
            if (regEntry.worktreeToken) {
              const actualToken = readWorktreeOwnerToken(fullPath);
              if (!actualToken || actualToken !== regEntry.worktreeToken) {
                throw new StorageActionError(
                  409,
                  `安全护栏拦截：Worktree 目录 ${dirName} 的归属令牌与登记记录不一致（目录可能已被外部替换），已拒绝清理`
                );
              }
            }
          }
          if (!matchesDirEntityIdentity(fullPath, authorizedWtIdentity)) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：Worktree 目录 ${dirName} 的实体身份已发生变化，已保留现场并拒绝清理`
            );
          }
          const ownerCommonDir = await getGitCommonDir(ownerRepoPath);
          const preVerifiedAdminDir = ownerCommonDir
            ? resolveVerifiedWorktreeAdminDir(fullPath, ownerCommonDir)
            : null;
          if (!preVerifiedAdminDir) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：Worktree 目录 ${dirName} 的 .git 双向指针未指向该主仓库元数据目录，已保留现场并拒绝清理`
            );
          }
          // R8-P0-01 + R11-P0-01 + R12-P1-04: Enforce persisted `adminDirEntity`, `adminDir` path,
          // `emptyAdminRmdirOnly`, and weak/empty-fp preferred proof BEFORE any destructive unlink, preclean, or `git worktree remove`!
          if (regEntry) {
            const adminCheck = verifyLinkedAdminDirAgainstRegistry({
              preVerifiedAdminDir,
              repoCommonDir: ownerCommonDir,
              effectiveRepoFp: repoConstraints.hasStrongIdentity ? effectiveRepoFp : '',
              recordedAdminDir: regEntry.adminDir,
              recordedAdminEntity: regEntry.adminDirEntity,
              recordedOwnerToken: regEntry.worktreeToken || undefined,
              emptyAdminRmdirOnly: Boolean(regEntry.emptyAdminRmdirOnly),
            });
            if (!adminCheck.ok) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：Worktree 目录 ${dirName} 的主仓库元数据归属或实体身份与历史登记不一致（${adminCheck.reason}），已保留现场并拒绝清理`
              );
            }
          }
          const adminIdentity = preVerifiedAdminDir
            ? captureDirEntityIdentity(preVerifiedAdminDir)
            : null;
          if (preVerifiedAdminDir) {
            try {
              fs.lstatSync(path.join(preVerifiedAdminDir, 'locked'));
              throw new StorageActionError(
                409,
                `Worktree 目录 ${dirName} 已被 Git 锁定（git worktree lock），为保护数据安全已拒绝清理`
              );
            } catch (err) {
              if (err instanceof StorageActionError) throw err;
              if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                throw new StorageActionError(
                  409,
                  `无法确认 Worktree 目录 ${dirName} 的锁定状态，为保护数据安全已暂停清理`
                );
              }
            }
          }
          // Independent nested `.git` safety pre-check BEFORE unlinking junctions, precleaning
          // `node_modules`, or invoking `git worktree remove --force`.
          if (await containsNestedGitEntry(fullPath, { minDepth: 1 })) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：目录 ${dirName} 内检测到嵌套独立 Git 仓库（.git 条目）或目录过深无法安全核验，已拒绝清理`
            );
          }

          // R8-P1-02 + R10-P1-03 + R11-P0-01: Always compute fresh canonical credential-free
          // fingerprint from the verified online `ownerRepoPath` BEFORE destroying worktree & adminDir!
          verifiedRepoFpForDb = (await getRepoIdentityFingerprint(ownerRepoPath)) || '';
          if (regEntry && !isStrongRepoIdentityFingerprint(regEntry.repoCommonDir) && regEntry.adminDir) {
            if (
              !verifiedRepoFpForDb ||
              !recordWorktreeRegistryEntry(fullPath, {
                ...regEntry,
                repoCommonDir: verifiedRepoFpForDb,
              })
            ) {
              throw new StorageActionError(
                409,
                `目录 ${dirName} 的 Worktree 登记册写入失败（worktree-registry.json 可能已损坏或被占用），为保留归属证明已中止清理`
              );
            }
          }

          if (options?.beforeDestructiveAction) {
            await options.beforeDestructiveAction();
          }
          if (!matchesDirEntityIdentity(fullPath, authorizedWtIdentity)) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：Worktree 目录 ${dirName} 在清理前检测到实体身份变化，已中止删除`
            );
          }

          // Unlink workbench-recorded junctions AND fast pre-clean verified Git-ignored isolated node_modules
          // BEFORE `git worktree remove --force` so Windows pnpm trees do not time out mid-removal.
          if (regEntry && regEntry.linkedNodeModules.length > 0) {
            const unlinkRes = await unlinkRecordedWorktreeNodeModules(
              fullPath,
              regEntry.linkedNodeModules,
              ownerRepoPath,
              { expectedWorktreeIdentity: authorizedWtIdentity }
            );
            if (unlinkRes.identityMismatch) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：Worktree 目录 ${dirName} 在解除依赖联接期间检测到实体身份变化，已中止删除`
              );
            }
          } else if (!regEntry) {
            const unlinkRes = await unlinkRecordedWorktreeNodeModules(
              fullPath,
              ['node_modules'],
              ownerRepoPath,
              { expectedWorktreeIdentity: authorizedWtIdentity }
            );
            if (unlinkRes.identityMismatch) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：Worktree 目录 ${dirName} 在解除依赖联接期间检测到实体身份变化，已中止删除`
              );
            }
          }
          if (!matchesDirEntityIdentity(fullPath, authorizedWtIdentity)) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：Worktree 目录 ${dirName} 在清理前检测到实体身份变化，已中止删除`
            );
          }
          const precleanRes = await precleanUntrackedWorktreeNodeModules(fullPath, {
            expectedWorktreeIdentity: authorizedWtIdentity,
          });
          if (precleanRes.blockedDirs.length > 0) {
            const firstBlock = precleanRes.blockedDirs[0];
            throw new StorageActionError(
              409,
              firstBlock.reason === 'nested_git_repo'
                ? `安全护栏拦截：目录 ${dirName} 内检测到嵌套独立 Git 仓库（${firstBlock.path}），已拒绝清理`
                : `安全护栏拦截：目录 ${dirName} 在清理前检测到路径或符号链接变化（${firstBlock.path}），已中止清理`
            );
          }

          // Re-verify live directory entity identity right before `git worktree remove --force`
          if (!matchesDirEntityIdentity(fullPath, authorizedWtIdentity)) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：Worktree 目录 ${dirName} 在清理前检测到实体身份变化，已中止删除`
            );
          }

          const gitRemoveExec = options?.runGitRemoveFn || runGit;
          const rmRes = await gitRemoveExec(
            ownerRepoPath,
            ['worktree', 'remove', '--force', fullPath],
            120_000
          );
          if (fs.existsSync(fullPath)) {
            // Targeted half-deleted recovery ONLY when `.git` was already removed mid-way
            // AND directory/admin entity identities + owner token + unlocked state still match.
            if (
              preVerifiedAdminDir &&
              ownerCommonDir &&
              authorizedWtIdentity &&
              adminIdentity &&
              isWorktreesRootSafeDirectory().ok &&
              isManagedWorktreePath(fullPath, ownerRepoPath) &&
              inspectWorktreeDotGit(fullPath) === 'missing'
            ) {
              const adminStillOwnedAndUnlocked = isVerifiedWorktreeAdminDirStillOwnedAndUnlocked(
                preVerifiedAdminDir,
                fullPath,
                ownerCommonDir,
                {
                  expectedWorktreeIdentity: authorizedWtIdentity,
                  expectedAdminIdentity: adminIdentity,
                  expectedOwnerToken: regEntry?.worktreeToken || undefined,
                }
              );
              if (adminStillOwnedAndUnlocked) {
                try {
                  await removeDirSymlinkSafe(fullPath, {
                    expectedRootIdentity: authorizedWtIdentity,
                    rejectNestedGitRepo: true,
                    onSymlinkUnlinkError: (name) => makeSymlinkUnlinkStorageError(name),
                  });
                } catch (err) {
                  if (err instanceof StorageActionError) throw err;
                  throw new StorageActionError(
                    409,
                    `清理半删残留目录 ${dirName} 失败（可能正被 VS Code 或终端占用）：${err instanceof Error ? err.message : String(err)}`
                  );
                }
              }
            }
            if (fs.existsSync(fullPath)) {
              const reasonText = rmRes.timedOut
                ? 'git worktree remove 执行超时（120 秒）'
                : rmRes.stderr.trim() || rmRes.stdout.trim() || `退出码 ${rmRes.exitCode}`;
              throw new StorageActionError(
                409,
                `Git 拒绝移除 Worktree 目录 ${dirName}（可能已锁定或正被 VS Code/终端占用）：${reasonText}`
              );
            }
          }

          // Directory is confirmed gone from disk: REGARDLESS of git's exit code/timeout, ALWAYS
          // verify and finalize removal of owning admin metadata BEFORE clearing registry!
          const metaFinal = await finalizeRemovedWorktreeMetadata({
            worktreePath: fullPath,
            repoCommonDir: ownerCommonDir,
            preVerifiedAdminDir,
            adminIdentity,
            expectedAdminEntity: regEntry?.adminDirEntity,
            expectedOwnerToken: regEntry?.worktreeToken || undefined,
            gitRemoveFailed: rmRes.exitCode !== 0,
            removeAdminDirFn: options?.removeAdminDirFn,
          });
          if (!metaFinal.ok) {
            throw new StorageActionError(
              409,
              `目录 ${dirName} 已移除，但主仓库 Git Worktree 元数据未能清理（可能被锁定或占用），已保留登记记录以便稍后重试`
            );
          }
        } finally {
          releaseMetaOp();
        }
      } else if (fs.existsSync(fullPath)) {
        // R10-P0-01 + R13-P0-03: ANY registered OR DB-bound orphan directory lacking persisted
        // `regEntry.dirEntity` cannot prove it wasn't replaced at the same path -> NEVER authorize
        // recursive deletion! (Truly independent unowned dirs without DB or registry stay allowed.)
        if ((regEntry || matchedWorkspaces.length > 0 || matchedRuns.length > 0) && !regEntry?.dirEntity) {
          throw new StorageActionError(
            409,
            `安全护栏拦截：目录 ${dirName} 缺少历史登记的目录实体凭证（dirEntity），无法确认关联孤儿目录未被外部替换，已拒绝递归删除`
          );
        }
        // R11-P0-01: Require STRONG online repo identity (never weak path-only string!) before
        // treating a linked worktree as orphaned (gitdir ENOENT), preventing deletion when original
        // Repo A went offline and unrelated Repo B was placed at the exact same directory path!
        let matchedOnlineOwnerRepoPath = '';
        if (repoConstraints.hasStrongIdentity) {
          for (const repo of registeredRepos) {
            if (!repo.local_path || !fs.existsSync(repo.local_path)) continue;
            if (await matchesAllRepoIdentityConstraints(repoConstraints.allRequiredFps, repo.local_path)) {
              matchedOnlineOwnerRepoPath = repo.local_path;
              break;
            }
          }
          if (!matchedOnlineOwnerRepoPath) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：无法访问目录 ${dirName} 所属的主代码仓库（可能已离线、移位或已替换为其他仓库），无法核验其 Git 锁定状态，已保留目录与登记记录`
            );
          }
          verifiedRepoFpForDb = (await getRepoIdentityFingerprint(matchedOnlineOwnerRepoPath)) || '';
        } else if (regEntry || matchedWorkspaces.length > 0 || matchedRuns.length > 0) {
          throw new StorageActionError(
            409,
            `安全护栏拦截：目录 ${dirName} 缺少强主仓库身份指纹（仅为空值、unborn 或旧版纯路径格式）且未能定位原 Git 元数据目录（原主仓库可能已离线或被替换），无法核验锁定状态，已保留目录与登记记录`
          );
        }

        // Only allow orphan recursive cleanup when `.git` gitdir target is EXPLICITLY confirmed ENOENT,
        // matches historical `regEntry.adminDir` (if recorded), AND does NOT point inside an offline
        // registered main repository!
        let gitdirConfirmedMissing = false;
        let pointsInsideUnavailableRegisteredRepo = false;
        let gitdirAdminPathMismatch = false;
        try {
          const rawDotGit = fs.readFileSync(path.join(fullPath, '.git'), 'utf8').trim();
          const m = rawDotGit.match(/^gitdir:\s*(.+)$/i);
          const rawTarget = m?.[1]?.trim() || '';
          if (rawTarget) {
            const resolvedGitDir = path.resolve(fullPath, rawTarget);
            if (regEntry?.adminDir) {
              const liveTargetNorm = resolveComparablePathPreservingMissingLeaf(resolvedGitDir);
              const recAdminNorm = resolveComparablePathPreservingMissingLeaf(regEntry.adminDir);
              if (liveTargetNorm !== recAdminNorm) {
                gitdirAdminPathMismatch = true;
              }
            }
            if (!gitdirAdminPathMismatch) {
              if (await isPathInsideUnavailableRegisteredRepo(resolvedGitDir, registeredRepos)) {
                pointsInsideUnavailableRegisteredRepo = true;
              } else {
                try {
                  fs.lstatSync(resolvedGitDir);
                } catch (statErr) {
                  if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
                    gitdirConfirmedMissing = true;
                  }
                }
              }
            }
          }
        } catch {
          gitdirConfirmedMissing = false;
        }
        if (gitdirAdminPathMismatch) {
          throw new StorageActionError(
            409,
            `安全护栏拦截：目录 ${dirName} 的 .git 指向路径与历史登记的元数据目录不一致，已拒绝递归删除`
          );
        }
        if (pointsInsideUnavailableRegisteredRepo) {
          throw new StorageActionError(
            409,
            `安全护栏拦截：目录 ${dirName} 的 .git 指向的已注册主代码仓库当前离线或不可访问，无法核验锁定状态，已拒绝递归删除`
          );
        }
        if (!gitdirConfirmedMissing) {
          throw new StorageActionError(
            409,
            `安全护栏拦截：无法确认目录 ${dirName} 的 .git 指向已失效（可能归属仓库暂时不可访问或未注册），已拒绝递归删除`
          );
        }
        if (options?.beforeDestructiveAction) {
          await options.beforeDestructiveAction();
        }
        // Confirmed orphaned linked worktree: re-verify root, container, authorized entity identity & `.git` kind!
        const assertRmHierarchySafe = () => {
          if (!isWorktreesRootSafeDirectory().ok) {
            throw new StorageActionError(403, '安全护栏拦截：Worktree 根目录已变为符号链接或不可用，已中止删除');
          }
          if (isContainerChild) {
            const pSt = fs.lstatSync(parentContainerPath);
            if (
              pSt.isSymbolicLink() ||
              !pSt.isDirectory() ||
              inspectWorktreeDotGit(parentContainerPath) !== 'missing' ||
              !isManagedContainerPath(parentContainerPath)
            ) {
              throw new StorageActionError(403, '安全护栏拦截：多工作区容器目录已发生变更或为符号链接，已中止删除');
            }
          }
          if (!matchesDirEntityIdentity(fullPath, authorizedWtIdentity)) {
            throw new StorageActionError(
              409,
              '安全护栏拦截：目标目录实体身份与授权记录不一致（目录可能已被替换），已中止删除'
            );
          }
          if (inspectWorktreeDotGit(fullPath) !== 'linked') {
            throw new StorageActionError(403, '安全护栏拦截：目标 .git 类型已发生变化，已中止删除');
          }
        };
        assertRmHierarchySafe();
        try {
          await removeDirSymlinkSafe(fullPath, {
            expectedRootIdentity: authorizedWtIdentity,
            rejectNestedGitRepo: true,
            nestedGitMinDepth: 1,
            onSymlinkUnlinkError: (name) => makeSymlinkUnlinkStorageError(name),
          });
        } catch (err) {
          if (err instanceof StorageActionError) throw err;
          throw new StorageActionError(
            409,
            `清理目录 ${dirName} 失败（可能正被 VS Code 或终端占用）：${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    } else {
      // dotGitKind === 'missing' (broken / half-cleaned orphan directory)
      // R10-P0-01 + R13-P0-03: ANY registered OR DB-bound `.git missing` orphan lacking persisted
      // `regEntry.dirEntity` cannot prove the directory wasn't replaced by a brand-new plain user
      // directory at the exact same path -> NEVER authorize recursive deletion!
      if ((regEntry || matchedWorkspaces.length > 0 || matchedRuns.length > 0) && !regEntry?.dirEntity) {
        throw new StorageActionError(
          409,
          `安全护栏拦截：目录 ${dirName} 缺少历史登记的目录实体凭证（dirEntity）且当前缺少 .git 指针，无法确认关联目录未被外部替换，已拒绝递归删除`
        );
      }
      // P0-03: Verify repo ownership, Git lock status, owner token, merge status, entity identity,
      // and nested `.git` safety BEFORE performing ANY recursive directory deletion!
      if (isContainerChild && !regEntry && matchedWorkspaces.length === 0) {
        throw new StorageActionError(
          409,
          `安全护栏拦截：容器子目录 ${dirName} 缺少 .git 指针且无历史受管 Worktree 归属记录，已拒绝自动递归删除`
        );
      }

      const sortedRepos = registeredRepos
        .filter((r) => r.local_path && fs.existsSync(r.local_path))
        .sort((a, b) => normPath(a.local_path).localeCompare(normPath(b.local_path)));

      const releaseOrphanRepoOps: Array<() => void> = [];
      const verifiedRepoMetas: Array<{
        repoLocalPath: string;
        commonDir: string;
        matches: StaleAdminDirMatch[];
      }> = [];
      let matchedOnlineRegistryRepoPath = '';

      const preferredOnly = Boolean(regEntry?.adminDir);
      // R11-P0-01 + R12-P0-01: Treat weak path-only, unborn, and empty fingerprints identically —
      // ANY registered or DB-owned orphan directory lacking strong root-commit identity MUST provide
      // a verifiable `regEntry.adminDir` plus token/adminDirEntity proof (missing optional `adminDir`
      // itself MUST fail closed with 409!).
      const requiresPreferredProof = Boolean(
        !repoConstraints.hasStrongIdentity &&
          (regEntry || matchedWorkspaces.length > 0 || matchedRuns.length > 0)
      );
      let effectiveEmptyAdminOnlyOrphan = Boolean(regEntry?.emptyAdminRmdirOnly);
      if (
        requiresPreferredProof &&
        (!regEntry?.adminDir || (!regEntry.worktreeToken && !regEntry.adminDirEntity))
      ) {
        throw new StorageActionError(
          409,
          `安全护栏拦截：目录 ${dirName} 缺少强主仓库身份指纹以及可验证的历史元数据目录（adminDir）/实体/令牌凭证，已保留目录与登记记录`
        );
      }

      try {
        // 1. Inspect ALL registered repos and acquire meta-op locks BEFORE touching any files!
        for (const repo of sortedRepos) {
          const commonDir = await getGitCommonDir(repo.local_path);
          const repoMatchesRegistry = Boolean(
            repoConstraints.allRequiredFps.length > 0 &&
              (await matchesAllRepoIdentityConstraints(
                repoConstraints.allRequiredFps,
                repo.local_path
              ))
          );
          if (repoMatchesRegistry) {
            matchedOnlineRegistryRepoPath = repo.local_path;
          }
          const preInsp = commonDir
            ? inspectStaleAdminDirsForWorktreePath(fullPath, commonDir, {
                preferredAdminDir: regEntry?.adminDir,
                expectedOwnerToken: regEntry?.worktreeToken || undefined,
                expectedAdminEntity: regEntry?.adminDirEntity,
                preferredOnly,
              })
            : { ok: true, matches: [] };
          if (!repoMatchesRegistry && preInsp.matches.length === 0 && preInsp.ok) {
            continue;
          }

          if (isRepoCommonMergeActive(repo.local_path)) {
            throw new StorageActionError(
              409,
              `关联主仓库当前正在执行本地分支合并，已保留残留目录 ${dirName} 现场，请等待合并完成后再清理`
            );
          }
          const releaseOp = acquireRepoSharedMetaOp(
            repo.local_path,
            '核验并清理残留 Worktree 元数据'
          );
          releaseOrphanRepoOps.push(releaseOp);

          if (isRepoCommonMergeActive(repo.local_path)) {
            throw new StorageActionError(
              409,
              `关联主仓库当前正在执行本地分支合并，已保留残留目录 ${dirName} 现场，请等待合并完成后再清理`
            );
          }
          const liveCommonDir = await getGitCommonDir(repo.local_path);
          if (!liveCommonDir) {
            throw new StorageActionError(
              409,
              `无法读取关联主仓库的 Git 元数据目录，已保留残留目录 ${dirName} 现场`
            );
          }
          const insp = inspectStaleAdminDirsForWorktreePath(fullPath, liveCommonDir, {
            preferredAdminDir: regEntry?.adminDir,
            expectedOwnerToken: regEntry?.worktreeToken || undefined,
            expectedAdminEntity: regEntry?.adminDirEntity,
            preferredOnly,
          });
          if (!insp.ok) {
            throw new StorageActionError(
              409,
              `无法可靠核验关联主仓库的 Worktree 元数据，已保留残留目录 ${dirName} 现场`
            );
          }
          if (effectiveRepoFp && insp.matches.length > 0 && !repoMatchesRegistry) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：目录 ${dirName} 的历史登记仓库与主仓库元数据归属不一致，已保留现场`
            );
          }
          for (const match of insp.matches) {
            if (match.locked) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：关联主仓库的 Worktree 元数据已被 Git 锁定（git worktree lock），已保留目录 ${dirName} 现场并拒绝清理`
              );
            }
            if (match.isPreferred && regEntry?.adminDirEntity && !match.adminEntityMatches) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：目录 ${dirName} 的历史登记元数据实体身份与主仓库元数据不一致，已保留现场`
              );
            }
            if (match.gitdirMissing && match.emptyVerifiedAdmin) {
              continue;
            }
            if (regEntry?.worktreeToken && !match.tokenMatches) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：目录 ${dirName} 的历史登记归属令牌与主仓库 Worktree 元数据不一致，已保留现场`
              );
            }
            if (match.gitdirMissing && !match.hasVerifiedOwnerToken) {
              throw new StorageActionError(
                409,
                `安全护栏拦截：关联主仓库存在部分残留的 Worktree 元数据且无法复验归属，已保留目录 ${dirName} 现场`
              );
            }
          }
          if (insp.matches.length > 0) {
            verifiedRepoMetas.push({
              repoLocalPath: repo.local_path,
              commonDir: liveCommonDir,
              matches: insp.matches,
            });
          }
        }

        // P0-01 + P0-02 + R7-P1-02: Require positive online repo verification whenever
        // `effectiveRepoFp` OR `regEntry.adminDir` was recorded (covers offline disk, empty
        // placeholder dir, and unrelated Repo B placed at original repo's path!).
        if (effectiveRepoFp && !matchedOnlineRegistryRepoPath) {
          throw new StorageActionError(
            409,
            `安全护栏拦截：无法访问目录 ${dirName} 所属的主代码仓库（可能已离线、移位或已被替换为其他仓库），无法核验其 Git 锁定状态，已保留目录与登记记录`
          );
        }
        if (matchedOnlineRegistryRepoPath) {
          verifiedRepoFpForDb = (await getRepoIdentityFingerprint(matchedOnlineRegistryRepoPath)) || '';
        }

        if (regEntry?.adminDir) {
          let recordedAdminExists = false;
          try {
            fs.lstatSync(regEntry.adminDir);
            recordedAdminExists = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              recordedAdminExists = true;
            }
          }
          const recordedAdminId = recordedAdminExists
            ? captureDirEntityIdentity(regEntry.adminDir)
            : null;
          const verifiedAdminMatched = verifiedRepoMetas.some((rm) =>
            rm.matches.some((m) => {
              if (
                !isPreferredAdminMatchVerifiedForCleanup(m, {
                  emptyAdminRmdirOnly: effectiveEmptyAdminOnlyOrphan,
                })
              ) {
                return false;
              }
              if (recordedAdminId && m.identity) {
                return (
                  recordedAdminId.dev === m.identity.dev &&
                  recordedAdminId.ino === m.identity.ino
                );
              }
              return normPath(m.adminDir) === normPath(regEntry.adminDir!);
            })
          );
          if (recordedAdminExists && !verifiedAdminMatched) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：目录 ${dirName} 存在历史登记的 Git 元数据目录，但无法在已注册主仓库中验证其归属与锁定状态，已保留现场`
            );
          }
          if (!repoConstraints.hasStrongIdentity && !verifiedAdminMatched) {
            throw new StorageActionError(
              409,
              `安全护栏拦截：目录 ${dirName} 缺少强主仓库身份指纹且无法定位原登记的 Git 元数据目录（所属主仓库可能离线、为空目录或已替换为其他仓库），已保留目录与登记记录`
            );
          }
          const matchedPreferredMatch = verifiedRepoMetas
            .flatMap((rm) => rm.matches)
            .find((m) =>
              isPreferredAdminMatchVerifiedForCleanup(m, {
                emptyAdminRmdirOnly: effectiveEmptyAdminOnlyOrphan,
              })
            );
          const enteringEmptyAdminOnly = Boolean(matchedPreferredMatch?.emptyVerifiedAdmin);
          if (enteringEmptyAdminOnly) {
            effectiveEmptyAdminOnlyOrphan = true;
          }
          // R8-P1-02 + R9-P1-03 + R11-P0-01 + R11-P1-05: Persist verified canonical `repoCommonDir`
          // AND `emptyAdminRmdirOnly: true` (when entering empty-admin recovery) BEFORE destroying
          // the orphan dir & adminDir so subsequent retries NEVER downgrade back into recursive deletion!
          const needsRegUpgrade =
            (!isStrongRepoIdentityFingerprint(regEntry.repoCommonDir) && verifiedAdminMatched) ||
            (enteringEmptyAdminOnly && !regEntry.emptyAdminRmdirOnly);
          if (needsRegUpgrade) {
            const matchedOwnerRepo = verifiedRepoMetas.find((rm) =>
              rm.matches.some((m) =>
                isPreferredAdminMatchVerifiedForCleanup(m, {
                  emptyAdminRmdirOnly: effectiveEmptyAdminOnlyOrphan,
                })
              )
            );
            const verifiedFp = matchedOwnerRepo
              ? await getRepoIdentityFingerprint(matchedOwnerRepo.repoLocalPath)
              : '';
            if (
              (!isStrongRepoIdentityFingerprint(regEntry.repoCommonDir) && !verifiedFp) ||
              !recordWorktreeRegistryEntry(fullPath, {
                ...regEntry,
                ...(verifiedFp ? { repoCommonDir: verifiedFp } : {}),
                ...(effectiveEmptyAdminOnlyOrphan ? { emptyAdminRmdirOnly: true } : {}),
              })
            ) {
              throw new StorageActionError(
                409,
                `目录 ${dirName} 的 Worktree 登记册写入失败（worktree-registry.json 可能已损坏或被占用），为保留归属证明已中止清理`
              );
            }
            if (verifiedFp) verifiedRepoFpForDb = verifiedFp;
          }
        }

        if (options?.beforeDestructiveAction) {
          await options.beforeDestructiveAction();
        }

        // 2. Verify hierarchy, authorized entity identity, and nested `.git` safety right before deleting
        const assertOrphanHierarchySafe = () => {
          if (!isWorktreesRootSafeDirectory().ok) {
            throw new StorageActionError(
              403,
              '安全护栏拦截：Worktree 根目录已变为符号链接或不可用，已中止删除'
            );
          }
          if (isContainerChild) {
            const pSt = fs.lstatSync(parentContainerPath);
            if (
              pSt.isSymbolicLink() ||
              !pSt.isDirectory() ||
              inspectWorktreeDotGit(parentContainerPath) !== 'missing' ||
              !isManagedContainerPath(parentContainerPath)
            ) {
              throw new StorageActionError(
                403,
                '安全护栏拦截：多工作区容器目录已发生变更或为符号链接，已中止删除'
              );
            }
          }
          if (!matchesDirEntityIdentity(fullPath, authorizedWtIdentity)) {
            throw new StorageActionError(
              409,
              '安全护栏拦截：目标目录实体身份已发生变化，已中止删除'
            );
          }
          if (inspectWorktreeDotGit(fullPath) !== 'missing') {
            throw new StorageActionError(
              403,
              '安全护栏拦截：目标目录 .git 状态已发生变化，已中止删除'
            );
          }
        };
        assertOrphanHierarchySafe();

        // 3. Safe symlink/junction-aware recursive removal bound to `authorizedWtIdentity`
        try {
          await removeDirSymlinkSafe(fullPath, {
            expectedRootIdentity: authorizedWtIdentity,
            rejectNestedGitRepo: true,
            onSymlinkUnlinkError: (name) => makeSymlinkUnlinkStorageError(name),
          });
        } catch (err) {
          if (err instanceof StorageActionError) throw err;
          throw new StorageActionError(
            409,
            `清理残留目录 ${dirName} 失败（可能正被 VS Code 或终端占用）：${err instanceof Error ? err.message : String(err)}`
          );
        }

        // 4. Clean up ONLY the pre-verified adminDirs under the still-held repo meta-op locks
        let metadataCleanupIncomplete = false;
        const removeAdminExec = options?.removeAdminDirFn || removeVerifiedWorktreeAdminDir;
        for (const repoMeta of verifiedRepoMetas) {
          for (const match of repoMeta.matches) {
            if (effectiveEmptyAdminOnlyOrphan && (!match.isPreferred || !match.emptyVerifiedAdmin)) {
              metadataCleanupIncomplete = true;
              continue;
            }
            const ok = await removeAdminExec(match.adminDir, fullPath, repoMeta.commonDir, {
              expectedAdminIdentity: match.identity,
              expectedAdminEntity: regEntry?.adminDirEntity,
              expectedOwnerToken: regEntry?.worktreeToken || undefined,
              ...(effectiveEmptyAdminOnlyOrphan || (match.gitdirMissing && match.emptyVerifiedAdmin)
                ? { allowEmptyAdminWithMatchingEntity: true }
                : match.gitdirMissing && match.hasVerifiedOwnerToken
                  ? { allowMissingGitdirWithMatchingToken: true }
                  : {}),
            });
            if (!ok) {
              metadataCleanupIncomplete = true;
            }
          }
        }
        if (metadataCleanupIncomplete) {
          throw new StorageActionError(
            409,
            `残留目录 ${dirName} 已移除，但部分主仓库 Git Worktree 元数据未能清理，已保留登记记录以便稍后重试`
          );
        }
      } finally {
        for (let i = releaseOrphanRepoOps.length - 1; i >= 0; i--) {
          releaseOrphanRepoOps[i]();
        }
      }
    }

    if (fs.existsSync(fullPath)) {
      throw new StorageActionError(
        409,
        `目录 ${dirName} 未能完全删除，请检查是否有 VS Code、终端或杀毒软件正在占用该目录`
      );
    }

    // R9-P1-02 + R10-P1-03 + R10-P1-04: Persist fresh canonical repo fingerprint into DB
    // BEFORE deleting the last registry proof (fail closed if DB target verification fails!).
    persistCanonicalRepoFpForMatchedDbOwners(
      dirName,
      fullPath,
      verifiedRepoFpForDb,
      matchedWorkspaces,
      matchedRuns
    );

    if (!deleteWorktreeRegistryEntry(fullPath)) {
      throw new StorageActionError(
        409,
        `目录 ${dirName} 的 Worktree 登记册删除失败（worktree-registry.json 可能已损坏或被占用），已保留任务记录以便稍后重试`
      );
    }
    const expectedContainerRunId =
      regEntry?.runId || matchedWorkspaces[0]?.run_id || matchedRuns[0]?.id;
    const parentRemoval =
      isContainerChild && Boolean(parentContainerPath)
        ? tryRemoveEmptyManagedContainerAuthorized(parentContainerPath, {
            expectedRunId: expectedContainerRunId,
            activeSet,
          })
        : { removed: false, clearedOwnerIds: [] };
    const removedEmptyContainer = parentRemoval.removed;

    const updatedRunIds = new Set<string>();
    for (const ws of matchedWorkspaces) {
      clearRunWorkspaceWorktreePathIfMatches(ws.run_id, ws.id, fullPath, {
        clearContainerPath: removedEmptyContainer ? parentContainerPath : undefined,
      });
      updatedRunIds.add(ws.run_id);
    }
    for (const run of matchedRuns) {
      const clearRoot =
        removedEmptyContainer &&
        run.workspace_root_path &&
        normPath(run.workspace_root_path) === normPath(parentContainerPath);
      if (updatedRunIds.has(run.id)) {
        updateAndBroadcastRun(
          run.id,
          clearRoot ? { workspace_root_path: '' } : {},
          { preserveUpdatedAt: true }
        );
      } else if (run.worktree_path && normPath(run.worktree_path) === targetNorm) {
        updateAndBroadcastRun(run.id, {
          worktree_path: '',
          ...(clearRoot ? { workspace_root_path: '' } : {}),
        });
      }
    }
    if (removedEmptyContainer) {
      for (const ownerId of parentRemoval.clearedOwnerIds) {
        if (!matchedRuns.some((m) => m.id === ownerId)) {
          updateAndBroadcastRun(ownerId, { workspace_root_path: '' }, { preserveUpdatedAt: true });
        }
      }
    }

    const overview = await getStorageOverview();
    return {
      removed: true,
      name: dirName,
      freedBytes: beforeBytes,
      overview,
    };
    } finally {
      for (let i = releaseRunControls.length - 1; i >= 0; i--) {
        releaseRunControls[i]();
      }
    }
  } finally {
    releaseLock();
  }
}
