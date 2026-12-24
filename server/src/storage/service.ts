import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  isDataDirOwnedByDb,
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
  listUserEventMetaStrings,
  updateRunRecord,
  updateRunWorkspace,
  vacuumDatabase,
  type RunRecord,
  type RunWorkspaceRecord,
} from '../db/index.js';
import {
  cleanupOrphanMergeWorktrees,
  cleanupWorktree,
  deleteWorktreeRegistryEntry,
  getMergeArtifactsSummary,
  getWorktreeRegistryEntry,
  hasDirtyWorktree,
  hasLocalIgnoredChanges,
  hasManagedContainerMarker,
  inspectWorktreeDotGit,
  isLinkedWorktreeDir,
  isManagedContainerPath,
  isManagedWorktreePath,
  isWorktreesRootSafeDirectory,
  isRegisteredWorktreeOfRepo,
  MANAGED_CONTAINER_MARKER_FILE,
  removeEmptyManagedContainerDir,
  runGit,
  unlinkRecordedWorktreeNodeModules,
  type MergeArtifactsSummary,
  type OrphanMergeCleanupResult,
} from '../git/service.js';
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
  getPendingRunStartCount,
  isRepoCommonMergeActive,
  SCRATCH_REPO_ID,
} from '../runners/runtime-state.js';
import { extractPiSessionRunId } from '../runners/context-sync.js';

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
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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

function toWinExtendedPath(p: string): string {
  if (process.platform !== 'win32') return p;
  const resolved = path.resolve(p);
  if (resolved.startsWith('\\\\?\\')) return resolved;
  if (resolved.startsWith('\\\\')) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

/**
 * Safely unlinks all nested symlinks and NTFS directory junctions inside `rootDir`
 * WITHOUT ever recursing into any symlink/junction target. Must run before any manual
 * deletion of a managed worktree directory so linked `node_modules` or external targets
 * can never be traversed or harmed.
 */
async function unlinkNestedSymlinksSafe(rootDir: string, depth = 0): Promise<void> {
  if (depth > 20) return;
  const scanDir = toWinExtendedPath(rootDir);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(scanDir, { withFileTypes: true });
  } catch {
    return;
  }

  const subdirs: string[] = [];
  for (const ent of entries) {
    // Only inspect symlinks and directories (skipping plain regular files keeps huge node_modules fast)
    if (!ent.isSymbolicLink() && !ent.isDirectory()) continue;
    const child = path.join(scanDir, ent.name);
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(child);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      let unlinked = false;
      try {
        await fs.promises.unlink(child);
        unlinked = true;
      } catch {
        try {
          // On some Windows environments NTFS directory junctions unlink via rmdir (never touches target)
          await fs.promises.rmdir(child);
          unlinked = true;
        } catch {
          unlinked = false;
        }
      }
      if (!unlinked) {
        try {
          await fs.promises.lstat(child);
          throw new StorageActionError(
            409,
            `无法安全解除目录内的符号链接/联接（${ent.name}），已中止删除以保护外部文件`
          );
        } catch (err) {
          if (err instanceof StorageActionError) throw err;
          // ENOENT means it was actually removed
        }
      }
      // NEVER recurse into a symlink/junction target
      continue;
    }
    if (st.isDirectory()) {
      subdirs.push(child);
    }
  }

  const DIR_CONCURRENCY = 8;
  for (let i = 0; i < subdirs.length; i += DIR_CONCURRENCY) {
    const slice = subdirs.slice(i, i + DIR_CONCURRENCY);
    await Promise.all(slice.map((d) => unlinkNestedSymlinksSafe(d, depth + 1)));
  }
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

  let releaseRunControl: (() => void) | null = null;
  try {
    const resolvedNorm = normPath(worktreePath);
    let matchedWs: RunWorkspaceRecord | undefined;
    if (runId && workspaceId) {
      const byId = getRunWorkspaceById(runId, workspaceId);
      // P1-08: Verify current DB binding STILL points to `worktreePath` (prevent wiping recreated worktree!)
      if (!byId || !byId.worktree_path || normPath(byId.worktree_path) !== resolvedNorm) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      matchedWs = byId;
    } else {
      matchedWs = listAllRunWorkspaces().find(
        (w) => w.worktree_path && normPath(w.worktree_path) === resolvedNorm
      );
    }
    const effectiveRunId = runId || matchedWs?.run_id;
    if (effectiveRunId) {
      try {
        releaseRunControl = acquireRunControlLock(effectiveRunId, '批量清理 Worktree');
      } catch {
        return { removed: false, reason: 'active' };
      }
    }
    // Re-read after acquiring runControlLock so recreate/delivery cannot race past us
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
    }
    const freshRun = effectiveRunId ? getRunById(effectiveRunId) : undefined;

    if (freshRun) {
      if (
        isRunActive(freshRun.id) ||
        freshRun.status === 'running' ||
        freshRun.status === 'waiting_review'
      ) {
        return { removed: false, reason: 'active' };
      }
      if (hasProtectedCrossCheckpoint(freshRun)) {
        return { removed: false, reason: 'resumable' };
      }
      if (hasStoredRunFollowups(freshRun.id)) {
        return { removed: false, reason: 'queued' };
      }
    }

    // Handle empty managed multi-workspace container (`ws-*`) safely without recursive rm
    if (isVerifiedManagedContainerDir(worktreePath)) {
      const containerOwners = listAllRuns().filter(
        (r) => r.workspace_root_path && normPath(r.workspace_root_path) === resolvedNorm
      );
      const activeSet = new Set(getActiveRunIds());
      for (const owner of containerOwners) {
        if (isRunProtected(owner, activeSet)) {
          return { removed: false, reason: 'active' };
        }
      }
      if (removeEmptyManagedContainerDir(worktreePath)) {
        for (const owner of containerOwners) {
          updateAndBroadcastRun(owner.id, { workspace_root_path: '' }, { preserveUpdatedAt: true });
        }
        return { removed: true };
      }
      return { removed: false, reason: 'protected_path', detail: 'container_not_empty' };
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

    const dirExists = fs.existsSync(worktreePath);
    if (dirExists) {
      if (!isLinkedWorktreeDir(worktreePath)) {
        return { removed: false, reason: 'protected_path' };
      }
      const regEntry = getWorktreeRegistryEntry(worktreePath);
      if (!regEntry) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      if (freshRun && regEntry.runId && regEntry.runId !== freshRun.id) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      if (matchedWs && regEntry.workspaceId && regEntry.workspaceId !== matchedWs.id) {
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

    const res = await cleanupWorktree(
      ownerRepoPath,
      worktreePath,
      matchedWs?.branch_name || freshRun?.branch_name,
      false,
      {
        force: false,
        registeredRepoPaths: registeredRepos.map((r) => r.local_path),
        expectedRunId: freshRun?.id,
        requireRegistry: true,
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
    const removedEmptyContainer =
      isManagedContainerPath(parentDir) && removeEmptyManagedContainerDir(parentDir);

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
    releaseRunControl?.();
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
  const runByContainerPath = new Map<string, RunRecord>();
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
      runByContainerPath.set(normPath(run.workspace_root_path), run);
    }
  }
  for (const ws of listAllRunWorkspaces()) {
    if (ws.worktree_path && ws.workspace_mode !== 'direct' && ws.access === 'write') {
      wsByWorktreePath.set(normPath(ws.worktree_path), ws);
    }
  }

  // 1. Worktrees (never scan/delete through a symlinked or junctioned WORKTREES_DIR root)
  const registeredRepoPaths = collectRegisteredRepoPaths();
  const worktrees: ScannedWorktree[] = [];
  const wtRootCheck = isWorktreesRootSafeDirectory();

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
    // modified copied ignored files, resumable checkpoints, or missing/mismatched creation registry
    if (!isProtected) {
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
          const ownerRepo = getRepoById(ownerRepoId);
          if (ownerRepo?.local_path) {
            verifiedOwner = await isRegisteredWorktreeOfRepo(ownerRepo.local_path, fullPath);
          }
        }
        if (!verifiedOwner) {
          for (const repo of listRepos()) {
            if (repo.local_path && (await isRegisteredWorktreeOfRepo(repo.local_path, fullPath))) {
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
      const containerRun = runByContainerPath.get(normPath(fullPath));
      if (
        !ent.isSymbolicLink() &&
        ent.isDirectory() &&
        !overlapsRegisteredRepo(fullPath, registeredRepoPaths) &&
        isVerifiedManagedContainerDir(fullPath, containerRun)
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
          if (
            (containerRun && (activeSet.has(containerRun.id) || containerRun.status === 'running')) ||
            (!containerRun && matchesActiveSuffix)
          ) {
            isProtected = true;
            protectionCode = 'active';
            protectionReason = '任务正在运行中，禁止清理';
            canManualForceDelete = false;
          } else if (containerRun && containerRun.status === 'waiting_review') {
            isProtected = true;
            protectionCode = 'waiting_review';
            protectionReason = '任务待验收中（如需放弃可手动清理）';
          } else if (containerRun && hasProtectedCrossCheckpoint(containerRun)) {
            isProtected = true;
            protectionCode = 'resumable';
            protectionReason = '含可恢复的交叉审查断点';
          } else if (containerRun && hasStoredRunFollowups(containerRun.id)) {
            isProtected = true;
            protectionCode = 'queued';
            protectionReason = '存在待执行追问队列，请先处理队列';
            canManualForceDelete = false;
          } else if (!containerRun) {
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
      let isProtected = false;
      const rid = extractPiSessionRunId(ent.name);
      if (rid) {
        if (protectedRunIds.has(rid)) {
          isProtected = true;
        }
      } else if (now - entryStat.mtimeMs < PI_UNKNOWN_GRACE_MS) {
        isProtected = true;
      }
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
        if (liveStat.isSymbolicLink() || (!liveStat.isFile() && !liveStat.isDirectory())) {
          warnings.push(`安全拦截：跳过符号链接或非法类型 Pi 会话路径：${item.name}`);
          continue;
        }
        try {
          const realEntry = fs.realpathSync(item.fullPath);
          if (!isPathInsideRoot(realEntry, verifiedPiRootNow) || realEntry === verifiedPiRootNow) {
            warnings.push(`安全拦截：拒绝删除越界 Pi 会话路径：${item.name}`);
            continue;
          }
          fs.rmSync(realEntry, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
          removedPiSessions++;
          if (item.runId) {
            const latest = getRunById(item.runId);
            if (latest && latest.runner === 'pi' && latest.session_id) {
              updateRunRecord(latest.id, { session_id: '' });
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
      for (const item of scanned.uploads) {
        if (item.protected) continue;
        // Synchronously re-check all 4 reference tables right before unlink to close scan-to-delete races
        const baseName = getBaseUploadFilename(item.name);
        if (isUploadFilenameReferenced(baseName)) {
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
export async function removeStorageWorktree(dirName: string): Promise<RemoveStorageWorktreeResult> {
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
  if (isContainerChild) {
    try {
      const parentSt = fs.lstatSync(parentContainerPath);
      if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
        throw new StorageActionError(403, '安全护栏拦截：多工作区容器目录无效或为符号链接，禁止删除');
      }
    } catch (err) {
      if (err instanceof StorageActionError) throw err;
      throw new StorageActionError(404, `容器目录 ${segments[0]} 不存在或已被清理`);
    }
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
    let topStat: fs.Stats;
    try {
      topStat = fs.lstatSync(fullPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        throw new StorageActionError(404, `目录 ${dirName} 不存在或已被清理`);
      }
      throw new StorageActionError(
        500,
        `无法读取目录 ${dirName}：${err instanceof Error ? err.message : String(err)}`
      );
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
      const releaseContainerControls: Array<() => void> = [];
      try {
        for (const ownerId of Array.from(new Set(containerOwners.map((o) => o.id))).sort()) {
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
        for (const owner of containerOwners) {
          const liveOwner = getRunById(owner.id) || owner;
          if (isRunActive(liveOwner.id) || activeSet.has(liveOwner.id) || liveOwner.status === 'running') {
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
        if (
          containerOwners.length === 0 &&
          activeIds.some((aid) => dirName.endsWith(`-${aid}`) || dirName.endsWith(`-${aid.slice(0, 6)}`))
        ) {
          throw new StorageActionError(409, '检测到运行中任务正在使用该目录，禁止清理');
        }
        if (!removeEmptyManagedContainerDir(fullPath)) {
          throw new StorageActionError(409, `无法删除空容器目录 ${dirName}，请检查是否正被占用`);
        }
        for (const owner of containerOwners) {
          updateAndBroadcastRun(owner.id, { workspace_root_path: '' }, { preserveUpdatedAt: true });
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

    const regEntry = getWorktreeRegistryEntry(fullPath);
    if (regEntry?.runId && (isRunActive(regEntry.runId) || activeSet.has(regEntry.runId))) {
      throw new StorageActionError(409, '该目录关联的任务正在运行中，禁止清理');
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

    if (dotGitKind === 'linked') {
      let ownerRepoPath = '';
      let gitProbeFailed = false;
      let isGitLocked = false;
      const targetRealNorm = tryRealNormPath(fullPath);
      const probeCandidateRepo = async (repoPath: string): Promise<boolean> => {
        if (!repoPath || !fs.existsSync(repoPath)) return false;
        const listRes = await runGit(repoPath, ['worktree', 'list', '--porcelain'], 10_000);
        if (listRes.exitCode !== 0) {
          gitProbeFailed = true;
          return false;
        }
        const entries = listRes.stdout.split(/\r?\n\r?\n/);
        for (let idx = 1; idx < entries.length; idx++) {
          const block = entries[idx] || '';
          const wtLine = block.split(/\r?\n/).find((l) => l.startsWith('worktree '));
          const p = wtLine ? wtLine.slice('worktree '.length).trim() : '';
          if (p && (tryRealNormPath(p) === targetRealNorm || normPath(p) === targetNorm)) {
            if (block.split(/\r?\n/).some((l) => l === 'locked' || l.startsWith('locked '))) {
              isGitLocked = true;
            }
            return true;
          }
        }
        return false;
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
          const rmRes = await runGit(ownerRepoPath, ['worktree', 'remove', '--force', fullPath], 60_000);
          await runGit(ownerRepoPath, ['worktree', 'prune'], 15_000);
          if (rmRes.exitCode !== 0 && fs.existsSync(fullPath)) {
            // Only unlink explicitly workbench-recorded node_modules junctions (NEVER arbitrary user/tracked symlinks) and retry once
            if (regEntry && regEntry.linkedNodeModules.length > 0) {
              await unlinkRecordedWorktreeNodeModules(
                fullPath,
                regEntry.linkedNodeModules,
                ownerRepoPath
              );
              const retryRes = await runGit(
                ownerRepoPath,
                ['worktree', 'remove', '--force', fullPath],
                60_000
              );
              await runGit(ownerRepoPath, ['worktree', 'prune'], 15_000);
              if (retryRes.exitCode === 0 && !fs.existsSync(fullPath)) {
                // successfully removed on retry
              } else {
                throw new StorageActionError(
                  409,
                  `Git 拒绝移除 Worktree 目录 ${dirName}（可能已锁定或正被 VS Code/终端占用）：${retryRes.stderr.trim() || retryRes.stdout.trim() || `退出码 ${retryRes.exitCode}`}`
                );
              }
            } else {
              throw new StorageActionError(
                409,
                `Git 拒绝移除 Worktree 目录 ${dirName}（可能已锁定或正被 VS Code/终端占用）：${rmRes.stderr.trim() || rmRes.stdout.trim() || `退出码 ${rmRes.exitCode}`}`
              );
            }
          }
        } finally {
          releaseMetaOp();
        }
      } else if (fs.existsSync(fullPath)) {
        // Only allow orphan recursive cleanup when `.git` gitdir target is EXPLICITLY confirmed ENOENT.
        // Any read, parse, or permission error fails closed with 409.
        let gitdirConfirmedMissing = false;
        try {
          const rawDotGit = fs.readFileSync(path.join(fullPath, '.git'), 'utf8').trim();
          const m = rawDotGit.match(/^gitdir:\s*(.+)$/i);
          const rawTarget = m?.[1]?.trim() || '';
          if (rawTarget) {
            const resolvedGitDir = path.resolve(fullPath, rawTarget);
            try {
              fs.lstatSync(resolvedGitDir);
            } catch (statErr) {
              if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
                gitdirConfirmedMissing = true;
              }
            }
          }
        } catch {
          gitdirConfirmedMissing = false;
        }
        if (!gitdirConfirmedMissing) {
          throw new StorageActionError(
            409,
            `安全护栏拦截：无法确认目录 ${dirName} 的 .git 指向已失效（可能归属仓库暂时不可访问或未注册），已拒绝递归删除`
          );
        }
        // Confirmed orphaned linked worktree: re-verify root, container (if any), target type & `.git` kind (P0-03)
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
          const tSt = fs.lstatSync(fullPath);
          if (tSt.isSymbolicLink() || !tSt.isDirectory()) {
            throw new StorageActionError(403, '安全护栏拦截：目标已变为符号链接或非目录，已中止删除');
          }
          if (inspectWorktreeDotGit(fullPath) !== 'linked') {
            throw new StorageActionError(403, '安全护栏拦截：目标 .git 类型已发生变化，已中止删除');
          }
        };
        assertRmHierarchySafe();
        await unlinkNestedSymlinksSafe(fullPath);
        assertRmHierarchySafe();
        try {
          await fs.promises.rm(toWinExtendedPath(fullPath), {
            recursive: true,
            force: true,
            maxRetries: 4,
            retryDelay: 150,
          });
        } catch (err) {
          throw new StorageActionError(
            409,
            `清理目录 ${dirName} 失败（可能正被 VS Code 或终端占用）：${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    } else {
      // dotGitKind === 'missing' (broken / half-cleaned orphan directory)
      // P0-03: Inside a `ws-*` container, require explicit prior ownership evidence before recursive deletion!
      if (isContainerChild && !regEntry && matchedWorkspaces.length === 0) {
        throw new StorageActionError(
          409,
          `安全护栏拦截：容器子目录 ${dirName} 缺少 .git 指针且无历史受管 Worktree 归属记录，已拒绝自动递归删除`
        );
      }
      const assertOrphanHierarchySafe = () => {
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
        const tSt = fs.lstatSync(fullPath);
        if (tSt.isSymbolicLink() || !tSt.isDirectory()) {
          throw new StorageActionError(403, '安全护栏拦截：目标已变为符号链接或非目录，已中止删除');
        }
        if (inspectWorktreeDotGit(fullPath) !== 'missing') {
          throw new StorageActionError(403, '安全护栏拦截：目标目录 .git 状态已发生变化，已中止删除');
        }
      };
      assertOrphanHierarchySafe();
      await unlinkNestedSymlinksSafe(fullPath);
      assertOrphanHierarchySafe();
      try {
        await fs.promises.rm(toWinExtendedPath(fullPath), {
          recursive: true,
          force: true,
          maxRetries: 4,
          retryDelay: 150,
        });
      } catch (err) {
        throw new StorageActionError(
          409,
          `清理残留目录 ${dirName} 失败（可能正被 VS Code 或终端占用）：${err instanceof Error ? err.message : String(err)}`
        );
      }
      for (const repo of registeredRepos) {
        if (!repo.local_path || !fs.existsSync(repo.local_path)) continue;
        if (isRepoCommonMergeActive(repo.local_path)) continue;
        const releasePruneOp = acquireRepoSharedMetaOp(repo.local_path, '修剪残留 Worktree 元数据');
        try {
          if (!isRepoCommonMergeActive(repo.local_path)) {
            await runGit(repo.local_path, ['worktree', 'prune'], 10_000);
          }
        } finally {
          releasePruneOp();
        }
      }
    }

    if (fs.existsSync(fullPath)) {
      throw new StorageActionError(
        409,
        `目录 ${dirName} 未能完全删除，请检查是否有 VS Code、终端或杀毒软件正在占用该目录`
      );
    }

    deleteWorktreeRegistryEntry(fullPath);
    const removedEmptyContainer =
      isContainerChild && parentContainerPath && removeEmptyManagedContainerDir(parentContainerPath);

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
      const parentNorm = normPath(parentContainerPath);
      for (const r of allRuns) {
        if (
          !matchedRuns.some((m) => m.id === r.id) &&
          r.workspace_root_path &&
          normPath(r.workspace_root_path) === parentNorm
        ) {
          updateAndBroadcastRun(r.id, { workspace_root_path: '' }, { preserveUpdatedAt: true });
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
