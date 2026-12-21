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
  getDbPath,
  getDbStats,
  getRepoById,
  getRunById,
  hasStoredRunFollowups,
  isUploadFilenameReferenced,
  listAllRunFollowupQueueItems,
  listAllRuns,
  listAllWorkitemPrefs,
  listRepos,
  listUserEventMetaStrings,
  updateRunRecord,
  vacuumDatabase,
  type RunRecord,
} from '../db/index.js';
import {
  cleanupOrphanMergeWorktrees,
  cleanupWorktree,
  deleteWorktreeRegistryEntry,
  getMergeArtifactsSummary,
  getWorktreeRegistryEntry,
  hasDirtyWorktree,
  hasLocalIgnoredChanges,
  inspectWorktreeDotGit,
  isLinkedWorktreeDir,
  isManagedWorktreePath,
  isWorktreesRootSafeDirectory,
  isRegisteredWorktreeOfRepo,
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
export async function tryBatchCleanupWorktree(opts: {
  worktreePath: string;
  runId?: string;
}): Promise<{ removed: boolean; reason?: BatchCleanupWorktreeReason; detail?: string }> {
  const { worktreePath, runId } = opts;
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

  try {
    const freshRun = runId ? getRunById(runId) : undefined;
    if (freshRun) {
      if (freshRun.workspace_mode === 'direct') {
        return { removed: false, reason: 'protected_path' };
      }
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

    const registeredRepos = listRepos();
    const liveRegisteredSet = collectRegisteredRepoPaths();
    const resolvedNorm = normPath(worktreePath);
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
      if ((await hasDirtyWorktree(worktreePath)) || (await hasLocalIgnoredChanges(worktreePath))) {
        return { removed: false, reason: 'dirty' };
      }
    }

    // Resolve owning main repo strictly via `git worktree list --porcelain`
    let ownerRepoPath = '';
    if (freshRun) {
      const repo = getRepoById(freshRun.repo_id);
      if (repo?.local_path && fs.existsSync(repo.local_path)) {
        if (!dirExists || (await isRegisteredWorktreeOfRepo(repo.local_path, worktreePath))) {
          ownerRepoPath = repo.local_path;
        }
      }
    } else if (dirExists) {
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

    const res = await cleanupWorktree(ownerRepoPath, worktreePath, freshRun?.branch_name, false, {
      force: false,
      registeredRepoPaths: registeredRepos.map((r) => r.local_path),
      expectedRunId: freshRun?.id,
      requireRegistry: true,
    });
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

    if (freshRun) {
      updateAndBroadcastRun(freshRun.id, { worktree_path: '' });
    }
    return { removed: true };
  } finally {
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
}

interface ScannedEntry {
  fullPath: string;
  name: string;
  bytes: number;
  protected: boolean;
  runId?: string;
}

async function scanStorageInternals() {
  const now = Date.now();
  const runs = listAllRuns();
  const activeIds = getActiveRunIds();
  const activeSet = new Set(activeIds);

  const runById = new Map<string, RunRecord>();
  const protectedRunIds = new Set<string>();
  const runByWorktreePath = new Map<string, RunRecord>();

  for (const run of runs) {
    runById.set(run.id, run);
    if (isRunProtected(run, activeSet)) {
      protectedRunIds.add(run.id);
    }
    if (run.worktree_path && run.workspace_mode !== 'direct') {
      runByWorktreePath.set(normPath(run.worktree_path), run);
    }
  }

  // 1. Worktrees (never scan/delete through a symlinked or junctioned WORKTREES_DIR root)
  const registeredRepoPaths = collectRegisteredRepoPaths();
  const worktrees: ScannedWorktree[] = [];
  const wtRootCheck = isWorktreesRootSafeDirectory();
  if (wtRootCheck.ok) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(WORKTREES_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      const fullPath = path.join(WORKTREES_DIR, ent.name);
      const matchedRun = runByWorktreePath.get(normPath(fullPath));
      let isProtected = false;
      let protectionCode: StorageWorktreeProtectionCode = 'cleanable';
      let protectionReason = '可安全自动清理';
      let canManualForceDelete = true;

      const matchesActiveSuffix = activeIds.some(
        (aid) => ent.name.endsWith(`-${aid}`) || ent.name.endsWith(`-${aid.slice(0, 6)}`)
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
          if (matchedRun) {
            const ownerRepo = getRepoById(matchedRun.repo_id);
            if (ownerRepo?.local_path) {
              verifiedOwner = await isRegisteredWorktreeOfRepo(ownerRepo.local_path, fullPath);
            }
          } else {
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
        name: ent.name,
        fullPath,
        bytes,
        protected: isProtected,
        protectionCode,
        protectionReason,
        canManualForceDelete,
        run: matchedRun,
      });
    }
  }

  // 2. Pi sessions
  const piSessions: ScannedEntry[] = [];
  if (fs.existsSync(PI_SESSIONS_DIR)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(PI_SESSIONS_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      const fullPath = path.join(PI_SESSIONS_DIR, ent.name);
      const bytes = await calcEntryBytesSafe(fullPath);
      let isProtected = false;
      const rid = extractPiSessionRunId(ent.name);
      if (rid) {
        if (protectedRunIds.has(rid)) {
          isProtected = true;
        }
      } else {
        try {
          const st = await fs.promises.lstat(fullPath);
          if (now - st.mtimeMs < PI_UNKNOWN_GRACE_MS) {
            isProtected = true;
          }
        } catch {
          isProtected = true;
        }
      }
      piSessions.push({ fullPath, name: ent.name, bytes, protected: isProtected, runId: rid || undefined });
    }
  }

  // 3. Uploads
  const referencedUploads = collectReferencedUploadFilenames(runs);
  const uploads: ScannedEntry[] = [];
  if (fs.existsSync(UPLOADS_DIR)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(UPLOADS_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const fullPath = path.join(UPLOADS_DIR, ent.name);
      const baseName = getBaseUploadFilename(ent.name);
      let mtimeMs = now;
      let bytes = 0;
      try {
        const st = await fs.promises.lstat(fullPath);
        mtimeMs = st.mtimeMs;
        bytes = st.size;
      } catch {
        continue;
      }
      const isProtected =
        referencedUploads.has(normUploadKey(baseName)) || now - mtimeMs < UPLOAD_GRACE_MS;
      uploads.push({ fullPath, name: ent.name, bytes, protected: isProtected });
    }
  }

  // 4. Run assets
  const runAssets: ScannedEntry[] = [];
  if (fs.existsSync(RUN_ASSETS_DIR)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(RUN_ASSETS_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      const fullPath = path.join(RUN_ASSETS_DIR, ent.name);
      const bytes = await calcEntryBytesSafe(fullPath);
      const run = runById.get(ent.name);
      let isProtected = false;
      if (run) {
        isProtected = isRunAssetProtected(run, activeSet);
      } else {
        try {
          const st = await fs.promises.lstat(fullPath);
          if (now - st.mtimeMs < UPLOAD_GRACE_MS) isProtected = true;
        } catch {
          isProtected = false;
        }
      }
      runAssets.push({ fullPath, name: ent.name, bytes, protected: isProtected, runId: ent.name });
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

function summarizeCategory(items: Array<{ bytes: number; protected: boolean }>): StorageCategoryStats {
  let bytes = 0;
  let cleanableBytes = 0;
  let cleanableCount = 0;
  let protectedCount = 0;
  for (const item of items) {
    bytes += item.bytes;
    if (item.protected) {
      protectedCount++;
    } else {
      cleanableBytes += item.bytes;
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
      ...(item.run
        ? {
            runId: item.run.id,
            workitemSerial: item.run.workitem_serial,
            runStatus: item.run.status,
            branchName: item.run.branch_name,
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

  if (options.piSessions) {
    for (const item of scanned.piSessions) {
      if (item.protected) continue;
      if (isRunStillProtectedNow(item.runId)) continue;
      try {
        fs.rmSync(item.fullPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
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

  if (options.uploads) {
    for (const item of scanned.uploads) {
      if (item.protected) continue;
      // Synchronously re-check all 4 reference tables right before unlink to close scan-to-delete races
      const baseName = getBaseUploadFilename(item.name);
      if (isUploadFilenameReferenced(baseName)) {
        continue;
      }
      try {
        fs.unlinkSync(item.fullPath);
        removedUploads++;
      } catch {
        warnings.push(`跳过无法删除的上传文件：${item.name}`);
      }
    }
  }

  if (options.runAssets) {
    for (const item of scanned.runAssets) {
      if (item.protected) continue;
      if (isRunStillProtectedNow(item.runId, true)) continue;
      try {
        fs.rmSync(item.fullPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
        removedRunAssets++;
      } catch {
        warnings.push(`跳过占用中的临时素材目录：${item.name}`);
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
  if (
    typeof dirName !== 'string' ||
    !dirName ||
    dirName.trim() !== dirName ||
    dirName === '.' ||
    dirName === '..' ||
    /[\\/\0:]/.test(dirName) ||
    path.basename(dirName) !== dirName
  ) {
    throw new StorageActionError(400, 'Worktree 目录名称无效');
  }

  const wtRootSafe = isWorktreesRootSafeDirectory();
  if (!wtRootSafe.ok) {
    throw new StorageActionError(
      403,
      `安全护栏拦截：受管 Worktree 根目录不可用或为符号链接/联接点（${wtRootSafe.reason}），已拒绝删除操作`
    );
  }
  const fullPath = path.join(WORKTREES_DIR, dirName);
  try {
    if (fs.lstatSync(fullPath).isSymbolicLink()) {
      throw new StorageActionError(403, '安全护栏拦截：顶层符号链接禁止删除');
    }
  } catch (err) {
    if (err instanceof StorageActionError) throw err;
  }
  if (
    !isManagedWorktreePath(fullPath) ||
    normPath(path.dirname(path.resolve(fullPath))) !== normPath(WORKTREES_DIR)
  ) {
    throw new StorageActionError(400, '仅允许清理工作台受管 .data/worktrees/ 下的直接子目录');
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
    const matchedRuns = listAllRuns().filter(
      (r) => r.workspace_mode !== 'direct' && r.worktree_path && normPath(r.worktree_path) === targetNorm
    );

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

    if (
      matchedRuns.length === 0 &&
      activeIds.some((aid) => dirName.endsWith(`-${aid}`) || dirName.endsWith(`-${aid.slice(0, 6)}`))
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

      for (const run of matchedRuns) {
        const repo = getRepoById(run.repo_id);
        if (repo?.local_path && (await probeCandidateRepo(repo.local_path))) {
          ownerRepoPath = repo.local_path;
          break;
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
        // Confirmed orphaned linked worktree: re-verify root safety, unlink nested junctions, then remove
        if (!isWorktreesRootSafeDirectory().ok) {
          throw new StorageActionError(403, '安全护栏拦截：Worktree 根目录已变为符号链接或不可用，已中止删除');
        }
        await unlinkNestedSymlinksSafe(fullPath);
        if (!isWorktreesRootSafeDirectory().ok || fs.lstatSync(fullPath).isSymbolicLink()) {
          throw new StorageActionError(403, '安全护栏拦截：Worktree 根目录或目标已变为符号链接，已中止删除');
        }
        if (inspectWorktreeDotGit(fullPath) === 'standalone_dir') {
          throw new StorageActionError(403, '安全护栏拦截：检测到独立 Git 仓库，已中止删除');
        }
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
      if (!isWorktreesRootSafeDirectory().ok) {
        throw new StorageActionError(403, '安全护栏拦截：Worktree 根目录已变为符号链接或不可用，已中止删除');
      }
      await unlinkNestedSymlinksSafe(fullPath);
      if (!isWorktreesRootSafeDirectory().ok || fs.lstatSync(fullPath).isSymbolicLink()) {
        throw new StorageActionError(403, '安全护栏拦截：Worktree 根目录或目标已变为符号链接，已中止删除');
      }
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
    for (const run of matchedRuns) {
      updateAndBroadcastRun(run.id, { worktree_path: '' });
    }

    const overview = await getStorageOverview();
    return {
      removed: true,
      name: dirName,
      freedBytes: beforeBytes,
      overview,
    };
  } finally {
    releaseLock();
  }
}
