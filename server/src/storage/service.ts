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
  isUploadFilenameReferenced,
  listAllRunFollowupQueueItems,
  listAllRuns,
  listAllWorkitemPrefs,
  listRepos,
  listUserEventMetaStrings,
  vacuumDatabase,
  type RunRecord,
} from '../db/index.js';
import {
  cleanupWorktree,
  getWorktreeRegistryEntry,
  hasDirtyWorktree,
  hasLocalIgnoredChanges,
  isLinkedWorktreeDir,
  isManagedWorktreePath,
  isRegisteredWorktreeOfRepo,
} from '../git/service.js';
import {
  getActiveRunIds,
  getResumableCrossCheckpoint,
  getRunQueue,
  isRunActive,
  updateAndBroadcastRun,
} from '../runners/manager.js';
import { acquireWorkspaceWriteLock, getPendingRunStartCount } from '../runners/runtime-state.js';

export interface StorageCategoryStats {
  bytes: number;
  count: number;
  cleanableBytes: number;
  cleanableCount: number;
  protectedCount: number;
}

export interface StorageOverview {
  dataDir: string;
  totalBytes: number;
  cleanableBytes: number;
  activeRunCount: number;
  worktrees: StorageCategoryStats;
  piSessions: StorageCategoryStats;
  uploads: StorageCategoryStats;
  runAssets: StorageCategoryStats;
  database: {
    bytes: number;
    dbBytes: number;
    walBytes: number;
    runCount: number;
    eventCount: number;
    queueCount: number;
  };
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
  if (getRunQueue(run.id).length > 0) return true;
  return false;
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
      if (getRunQueue(freshRun.id).length > 0) {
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

    const res = await cleanupWorktree(ownerRepoPath, worktreePath, freshRun?.branch_name, false, {
      force: false,
      registeredRepoPaths: registeredRepos.map((r) => r.local_path),
      expectedRunId: freshRun?.id,
      requireRegistry: true,
    });
    if (!res.removed) {
      const mappedReason: BatchCleanupWorktreeReason =
        res.reason === 'dirty'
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
  fullPath: string;
  bytes: number;
  protected: boolean;
  run?: RunRecord;
}

interface ScannedEntry {
  fullPath: string;
  name: string;
  bytes: number;
  protected: boolean;
  runId?: string;
}

/**
 * Extracts the runId from a Pi session entry name such as
 * `codeup-<runId>-t1-<ts>.jsonl` or `codeup-<runId>` without greedily swallowing `-t1-...`.
 */
export function extractPiSessionRunId(entryName: string): string | null {
  const turnScoped = entryName.match(/codeup-([a-zA-Z0-9_-]+?)-t\d+(?:[-_.]|$)/);
  if (turnScoped) return turnScoped[1];
  const legacy = entryName.match(/codeup-([a-zA-Z0-9_-]+?)(?:\.[^.]+|$)/);
  return legacy ? legacy[1] : null;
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

  // 1. Worktrees
  const registeredRepoPaths = collectRegisteredRepoPaths();
  const worktrees: ScannedWorktree[] = [];
  if (fs.existsSync(WORKTREES_DIR)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(WORKTREES_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      const fullPath = path.join(WORKTREES_DIR, ent.name);
      const matchedRun = runByWorktreePath.get(normPath(fullPath));
      let isProtected = matchedRun ? isRunProtected(matchedRun, activeSet) : false;

      // Never touch top-level symlinks, registered repos, or non-linked-worktree directories (e.g. standalone `.git/` repos)
      if (!isProtected) {
        const resolvedNorm = normPath(fullPath);
        const realNorm = tryRealNormPath(fullPath);
        if (
          ent.isSymbolicLink() ||
          registeredRepoPaths.has(resolvedNorm) ||
          (realNorm && registeredRepoPaths.has(realNorm)) ||
          !isLinkedWorktreeDir(fullPath)
        ) {
          isProtected = true;
        }
      }

      if (!isProtected && !matchedRun) {
        // Protect freshly created or in-flight worktrees whose worktree_path has not yet been written to SQLite
        const matchesActiveSuffix = activeIds.some(
          (aid) => ent.name.endsWith(`-${aid}`) || ent.name.endsWith(`-${aid.slice(0, 6)}`)
        );
        if (matchesActiveSuffix) {
          isProtected = true;
        } else {
          try {
            const st = fs.statSync(fullPath);
            if (now - st.mtimeMs < UPLOAD_GRACE_MS) {
              isProtected = true;
            }
          } catch {
            // ignore
          }
        }
      }
      // Protect ALL worktrees (including completed ones!) that have uncommitted changes,
      // modified copied ignored files, resumable checkpoints, or missing/mismatched creation registry
      if (!isProtected) {
        const regEntry = getWorktreeRegistryEntry(fullPath);
        if (!regEntry || (matchedRun && regEntry.runId && regEntry.runId !== matchedRun.id)) {
          isProtected = true;
        } else if (matchedRun && hasProtectedCrossCheckpoint(matchedRun)) {
          isProtected = true;
        } else if ((await hasDirtyWorktree(fullPath)) || (await hasLocalIgnoredChanges(fullPath))) {
          isProtected = true;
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
          }
        }
      }
      const bytes = await calcEntryBytesSafe(fullPath);
      worktrees.push({ fullPath, bytes, protected: isProtected, run: matchedRun });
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
        isProtected = isRunProtected(run, activeSet);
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

  const totalBytes =
    worktrees.bytes +
    piSessions.bytes +
    uploads.bytes +
    runAssets.bytes +
    scanned.database.bytes;
  const cleanableBytes =
    worktrees.cleanableBytes +
    piSessions.cleanableBytes +
    uploads.cleanableBytes +
    runAssets.cleanableBytes;

  return {
    dataDir: DATA_DIR,
    totalBytes,
    cleanableBytes,
    activeRunCount: scanned.activeRunCount,
    worktrees,
    piSessions,
    uploads,
    runAssets,
    database: scanned.database,
  };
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

  const isRunStillProtectedNow = (rid?: string): boolean => {
    if (!rid) return false;
    if (isRunActive(rid)) return true;
    const latest = getRunById(rid);
    if (!latest) return false;
    return isRunProtected(latest, new Set(getActiveRunIds()));
  };

  if (options.piSessions) {
    for (const item of scanned.piSessions) {
      if (item.protected) continue;
      if (isRunStillProtectedNow(item.runId)) continue;
      try {
        fs.rmSync(item.fullPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
        removedPiSessions++;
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
      if (isRunStillProtectedNow(item.runId)) continue;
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
