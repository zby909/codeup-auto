import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  PI_SESSIONS_DIR,
  RUN_ASSETS_DIR,
  UPLOADS_DIR,
  WORKTREES_DIR,
} from '../config.js';
import {
  getDbStats,
  getRepoById,
  getRunById,
  listAllRunFollowupQueueItems,
  listAllRuns,
  listAllWorkitemPrefs,
  listUserEventMetaStrings,
  vacuumDatabase,
  type RunRecord,
} from '../db/index.js';
import { cleanupWorktree, hasDirtyWorktree, isManagedWorktreePath } from '../git/service.js';
import {
  getActiveRunIds,
  getResumableCrossCheckpoint,
  getRunQueue,
  isRunActive,
  updateAndBroadcastRun,
} from '../runners/manager.js';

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

function extractFilenamesFromJson(raw: string | null | undefined, out: Set<string>): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim()) {
        out.add(path.basename(item.trim()));
      } else if (
        item &&
        typeof item === 'object' &&
        typeof (item as { filename?: unknown }).filename === 'string'
      ) {
        const fn = ((item as { filename: string }).filename || '').trim();
        if (fn) out.add(path.basename(fn));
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
      if (fn) referenced.add(path.basename(fn));
    }
    for (const fn of q.userAttachmentFiles || []) {
      if (fn) referenced.add(path.basename(fn));
    }
  }
  for (const rawMeta of listUserEventMetaStrings()) {
    try {
      const parsed = JSON.parse(rawMeta) as { userImageFiles?: unknown };
      if (Array.isArray(parsed?.userImageFiles)) {
        for (const fn of parsed.userImageFiles) {
          if (typeof fn === 'string' && fn.trim()) {
            referenced.add(path.basename(fn.trim()));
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

function isRunProtected(run: RunRecord, activeSet: Set<string>): boolean {
  if (activeSet.has(run.id) || run.status === 'running' || run.status === 'waiting_review') {
    return true;
  }
  if (run.status !== 'completed') {
    if (run.cross_state && run.cross_state.trim()) return true;
    if (getRunQueue(run.id).length > 0) return true;
  }
  return false;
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
      // Never auto-delete a non-completed (failed/aborted/untracked) worktree that still has uncommitted changes
      if (!isProtected && matchedRun?.status !== 'completed') {
        if (matchedRun && getResumableCrossCheckpoint(matchedRun)) {
          isProtected = true;
        } else if (await hasDirtyWorktree(fullPath)) {
          isProtected = true;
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
      const isProtected = referencedUploads.has(baseName) || now - mtimeMs < UPLOAD_GRACE_MS;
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
      if (item.run) {
        const latestRun = getRunById(item.run.id);
        if (
          isRunActive(item.run.id) ||
          latestRun?.status === 'running' ||
          latestRun?.status === 'waiting_review'
        ) {
          continue;
        }
        if (
          latestRun &&
          latestRun.status !== 'completed' &&
          (Boolean(getResumableCrossCheckpoint(latestRun)) ||
            getRunQueue(latestRun.id).length > 0 ||
            (await hasDirtyWorktree(item.fullPath)))
        ) {
          continue;
        }
      } else if (await hasDirtyWorktree(item.fullPath)) {
        continue;
      }
      const repo = item.run ? getRepoById(item.run.repo_id) : undefined;
      if (!isManagedWorktreePath(item.fullPath, repo?.local_path)) {
        continue;
      }
      try {
        await cleanupWorktree(repo?.local_path || '', item.fullPath, item.run?.branch_name, false);
        if (item.run) {
          updateAndBroadcastRun(item.run.id, { worktree_path: '' });
        }
        removedWorktrees++;
      } catch (err) {
        warnings.push(
          `清理 Worktree ${path.basename(item.fullPath)} 失败：${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }

  if (options.piSessions) {
    for (const item of scanned.piSessions) {
      if (item.protected) continue;
      if (item.runId && isRunActive(item.runId)) continue;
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
      if (item.runId && isRunActive(item.runId)) continue;
      try {
        fs.rmSync(item.fullPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
        removedRunAssets++;
      } catch {
        warnings.push(`跳过占用中的临时素材目录：${item.name}`);
      }
    }
  }

  if (options.vacuumDb) {
    if (getActiveRunIds().length > 0) {
      warnings.push('当前有任务正在运行，已自动跳过 SQLite 压缩整理（VACUUM）以避免锁冲突');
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
