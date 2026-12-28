import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare } from '../config.js';
import {
  areAllSegmentsNonSymlinkDirs,
  isLexicalPathInsideRoot,
  isNonSymlinkDirectory,
} from '../run-assets.js';
import { runGit, type GitCommandResult } from './exec.js';
import { resolveSafeWorktreeCandidatePath } from './worktree-path-guard.js';

const DEFAULT_RETRY_DELAYS_MS = [40, 100, 220, 400];
const DEFAULT_DIR_CONCURRENCY = 8;
const DEFAULT_MAX_DEPTH = 48;
const WORKTREE_OWNER_TOKEN_FILENAME = 'codeup-auto-owner';

export interface DirEntityIdentity {
  dev: bigint;
  ino: bigint;
}

export type WorktreePathProbeState = 'exists_dir' | 'enoent' | 'symlink' | 'not_dir' | 'error';

let worktreePathProbeHookForTests:
  | ((targetPath: string) => WorktreePathProbeState | null | undefined)
  | null = null;

/** Test-only hook to deterministically simulate `EACCES`/`EIO` (`'error'`) on `probeWorktreePathState`. */
export function setWorktreePathProbeHookForTests(
  hook: ((targetPath: string) => WorktreePathProbeState | null | undefined) | null
): void {
  worktreePathProbeHookForTests = hook;
}

/**
 * Strictly probes a worktree path via `lstatSync` so callers NEVER conflate permission errors,
 * I/O failures, non-directory files, or broken/live symlinks with genuine `ENOENT` disappearance!
 */
export function probeWorktreePathState(targetPath: string): WorktreePathProbeState {
  if (!targetPath) return 'enoent';
  if (worktreePathProbeHookForTests) {
    const overridden = worktreePathProbeHookForTests(targetPath);
    if (overridden) return overridden;
  }
  try {
    const st = fs.lstatSync(toWinExtendedPath(targetPath));
    if (st.isSymbolicLink()) return 'symlink';
    if (!st.isDirectory()) return 'not_dir';
    return 'exists_dir';
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'enoent' : 'error';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableFsCode(code: string | undefined): boolean {
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
}

function realpathSafe(p: string): string {
  const fn = fs.realpathSync.native ?? fs.realpathSync;
  return fn(p);
}

/**
 * Converts a local path to a Windows extended-length path (`\\?\...` / `\\?\UNC\...`)
 * so deeply nested pnpm/monorepo `node_modules/.pnpm/...` paths (>260 chars) can be
 * traversed, unlinked, and removed reliably on Windows.
 */
export function toWinExtendedPath(p: string): string {
  const resolved = path.resolve(p);
  if (process.platform !== 'win32') return resolved;
  return path.toNamespacedPath(resolved);
}

/**
 * Captures a platform-native entity identity (`dev`, `ino` via `bigint` lstat) for a verified
 * real non-symlink directory. Returns `null` if the path is missing, a symlink, not a directory,
 * or on a filesystem that cannot provide a non-zero inode/file-index (fail closed).
 */
export function captureDirEntityIdentity(dirPath: string): DirEntityIdentity | null {
  if (!dirPath) return null;
  try {
    const st = fs.lstatSync(toWinExtendedPath(dirPath), { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (st.ino === 0n) return null;
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

export function matchesDirEntityIdentity(
  dirPath: string,
  expected: DirEntityIdentity
): boolean {
  const current = captureDirEntityIdentity(dirPath);
  if (!current) return false;
  return current.dev === expected.dev && current.ino === expected.ino;
}

export function parseRecordedDirEntity(
  recorded: { dev: string; ino: string } | undefined
): DirEntityIdentity | null {
  if (!recorded || typeof recorded.dev !== 'string' || typeof recorded.ino !== 'string') {
    return null;
  }
  try {
    const dev = BigInt(recorded.dev);
    const ino = BigInt(recorded.ino);
    if (ino === 0n) return null;
    return { dev, ino };
  } catch {
    return null;
  }
}

/**
 * Verifies that `dirPath` matches a persisted `WorktreeRegistryEntry.dirEntity` (`dev`/`ino`).
 * - Returns `true` when no `recorded` identity exists (backwards compatible with legacy entries).
 * - Fails closed (`false`) if `recorded` is malformed, has `ino === 0n`, or disagrees with disk.
 */
export function matchesRecordedDirEntity(
  dirPath: string,
  recorded: { dev: string; ino: string } | undefined
): boolean {
  if (!recorded) return true;
  const parsed = parseRecordedDirEntity(recorded);
  if (!parsed) return false;
  return matchesDirEntityIdentity(dirPath, parsed);
}

async function captureDirEntityIdentityAsync(extDirPath: string): Promise<DirEntityIdentity | null> {
  try {
    const st = await fs.promises.lstat(extDirPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (st.ino === 0n) return null;
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

async function unlinkSymlinkOrJunction(
  targetExtPath: string,
  entryName: string,
  retryDelaysMs: number[],
  onSymlinkUnlinkError?: (name: string, err: unknown) => Error,
  verifyParent?: () => Promise<'ok' | 'missing'>
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (verifyParent && (await verifyParent()) === 'missing') {
      return;
    }
    try {
      await fs.promises.unlink(targetExtPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return;
      lastErr = err;
      if (process.platform === 'win32') {
        if (verifyParent && (await verifyParent()) === 'missing') {
          return;
        }
        // Confirm target is still a symlink/junction before attempting rmdir fallback
        let isStillLink = false;
        try {
          const linkSt = await fs.promises.lstat(targetExtPath);
          isStillLink = linkSt.isSymbolicLink();
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') return;
          isStillLink = false;
        }
        if (isStillLink) {
          try {
            // On some Windows setups, NTFS directory junctions unlink via rmdir (never touches target contents)
            await fs.promises.rmdir(targetExtPath);
            return;
          } catch (rmdirErr) {
            const rCode = (rmdirErr as NodeJS.ErrnoException)?.code;
            if (rCode === 'ENOENT') return;
            lastErr = rmdirErr;
            if (
              attempt < retryDelaysMs.length &&
              (isRetryableFsCode(code) || isRetryableFsCode(rCode))
            ) {
              await sleep(retryDelaysMs[attempt]);
              continue;
            }
            break;
          }
        }
      }
      if (attempt < retryDelaysMs.length && isRetryableFsCode(code)) {
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
      break;
    }
  }
  if (verifyParent && (await verifyParent()) === 'missing') {
    return;
  }
  try {
    await fs.promises.lstat(targetExtPath);
  } catch (statErr) {
    if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') return;
  }
  if (onSymlinkUnlinkError) {
    throw onSymlinkUnlinkError(entryName, lastErr);
  }
  throw new Error(
    `无法安全解除目录内的符号链接/联接（${entryName}），已中止删除以保护外部文件：${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`
  );
}

/**
 * Unlinks a regular file with bounded retry, re-verifying the containing directory identity and
 * non-symlink ancestor chain before EVERY unlink, chmod, and retry attempt.
 * - On POSIX, NEVER calls `chmod` (unlink depends on parent dir permissions, and chmod would mutate
 *   shared pnpm store hardlink modes).
 * - On Windows, ONLY relaxes the read-only attribute after confirming via `lstat` that the target
 *   is a regular non-symlink file with `nlink === 1` (never touches shared hardlinks).
 */
async function unlinkFileWithRetry(
  fileLogicalPath: string,
  fileExtPath: string,
  retryDelaysMs: number[],
  ops?: {
    unlinkFn?: (p: string) => Promise<void>;
    lstatFn?: (p: string) => Promise<fs.Stats>;
    chmodFn?: (p: string, mode: number) => Promise<void>;
    platform?: NodeJS.Platform;
  },
  verifyParent?: () => Promise<'ok' | 'missing'>,
  hooks?: {
    beforeFileUnlink?: (filePath: string, attempt: number) => void | Promise<void>;
    beforeFileChmod?: (filePath: string) => void | Promise<void>;
  }
): Promise<void> {
  const unlinkFn = ops?.unlinkFn ?? ((p: string) => fs.promises.unlink(p));
  const lstatFn = ops?.lstatFn ?? ((p: string) => fs.promises.lstat(p));
  const chmodFn = ops?.chmodFn ?? ((p: string, m: number) => fs.promises.chmod(p, m));
  const platform = ops?.platform ?? process.platform;
  let chmodTried = false;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (hooks?.beforeFileUnlink) {
      await hooks.beforeFileUnlink(fileLogicalPath, attempt);
    }
    if (verifyParent && (await verifyParent()) === 'missing') {
      return;
    }
    try {
      await unlinkFn(fileExtPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return;
      lastErr = err;
      if (platform === 'win32' && !chmodTried && (code === 'EPERM' || code === 'EACCES')) {
        chmodTried = true;
        if (hooks?.beforeFileChmod) {
          await hooks.beforeFileChmod(fileLogicalPath);
        }
        if (verifyParent && (await verifyParent()) === 'missing') {
          return;
        }
        let st: fs.Stats | null = null;
        try {
          st = await lstatFn(fileExtPath);
        } catch {
          st = null;
        }
        if (st && !st.isSymbolicLink() && st.isFile() && st.nlink === 1) {
          if (verifyParent && (await verifyParent()) === 'missing') {
            return;
          }
          try {
            await chmodFn(fileExtPath, 0o666);
          } catch {
            // ignore benign chmod error
          }
        }
      }
      if (attempt < retryDelaysMs.length && isRetryableFsCode(code)) {
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
      throw lastErr;
    }
  }
}

async function rmdirWithRetry(
  dirExtPath: string,
  retryDelaysMs: number[],
  verifySelf?: () => Promise<'ok' | 'missing'>,
  rmdirFn?: (p: string) => Promise<void>,
  opts?: { failFastOnNotEmpty?: boolean }
): Promise<void> {
  const execRmdir = rmdirFn ?? ((p: string) => fs.promises.rmdir(p));
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (verifySelf && (await verifySelf()) === 'missing') {
      return;
    }
    try {
      await execRmdir(dirExtPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return;
      lastErr = err;
      if (opts?.failFastOnNotEmpty && code === 'ENOTEMPTY') {
        throw lastErr;
      }
      if (attempt < retryDelaysMs.length && isRetryableFsCode(code)) {
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
      throw lastErr;
    }
  }
}

interface SharedConcurrencyLimiter {
  run: <T>(fn: () => Promise<T>) => Promise<T>;
  abort: (err: unknown) => void;
  isAborted: () => boolean;
  getFirstError: () => unknown;
}

/**
 * Shared bounded-concurrency scheduler with fail-fast abort and strict slot transfer:
 * - Total active LEAF filesystem syscalls across ALL recursion depths never exceed `maxConcurrency`.
 * - Slot handoff transfers directly to the next queued waiter without decrementing `active`,
 *   preventing queue-jumping overshoot.
 * - NEVER wrap a recursive traversal function inside `limiter.run()`; wrap only leaf syscalls!
 */
function createSharedConcurrencyLimiter(maxConcurrency: number): SharedConcurrencyLimiter {
  const limit = Math.max(1, maxConcurrency);
  let active = 0;
  let aborted = false;
  let hasFirstError = false;
  let firstError: unknown;
  const waiters: Array<() => void> = [];

  const acquire = async (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
    // Slot was transferred directly by release(); do NOT increment `active` again.
  };

  const release = () => {
    const next = waiters.shift();
    if (next) {
      next();
    } else {
      active -= 1;
    }
  };

  const abort = (err: unknown) => {
    if (!hasFirstError) {
      hasFirstError = true;
      firstError = err;
    }
    aborted = true;
  };

  return {
    run: async <T>(fn: () => Promise<T>): Promise<T> => {
      await acquire();
      try {
        if (aborted) {
          throw firstError ?? new Error('清理任务已中止');
        }
        return await fn();
      } catch (err) {
        abort(err);
        throw err;
      } finally {
        release();
      }
    },
    abort,
    isAborted: () => aborted,
    getFirstError: () => firstError,
  };
}

/**
 * Runs `fn` over `items` bounded by a shared `limiter`, stopping new items on first error and
 * ALWAYS waiting for every already-started task to settle before propagating the first error.
 */
async function runSettledBatch<T>(
  items: T[],
  limiter: SharedConcurrencyLimiter,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const tasks = items.map((item) =>
    limiter.run(async () => {
      if (limiter.isAborted()) return;
      await fn(item);
    })
  );
  const results = await Promise.allSettled(tasks);
  if (limiter.isAborted()) {
    throw limiter.getFirstError() ?? new Error('清理任务已中止');
  }
  for (const res of results) {
    if (res.status === 'rejected') {
      limiter.abort(res.reason);
      throw res.reason;
    }
  }
}

/**
 * Checks whether a directory tree contains any nested standalone `.git` directory or `.git` file
 * at `depth >= minDepth` (iterative bounded worker pool — ZERO re-entrant semaphore deadlock on
 * arbitrarily deep or wide `node_modules` trees, NEVER follows symlinks/junctions).
 *
 * Fail-closed: returns `true` on depth overflow or unreadable directory error.
 */
export async function containsNestedGitEntry(
  rootDir: string,
  options?: { maxDepth?: number; minDepth?: number; concurrency?: number }
): Promise<boolean> {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const minDepth = options?.minDepth ?? 0;
  const maxWorkers = Math.max(1, options?.concurrency ?? DEFAULT_DIR_CONCURRENCY);
  const extRoot = toWinExtendedPath(rootDir);

  const queue: Array<{ extDir: string; depth: number }> = [{ extDir: extRoot, depth: 0 }];
  let queueHead = 0;
  let activeWorkers = 0;
  let detected = false;
  let finished = false;

  return new Promise<boolean>((resolve) => {
    const tryFinish = () => {
      // Always wait for all already-started workers to exit before resolving so no orphan
      // filesystem reads continue running after `containsNestedGitEntry()` returns.
      if (!finished && activeWorkers === 0 && (detected || queueHead >= queue.length)) {
        finished = true;
        resolve(detected);
      }
    };

    const pump = () => {
      while (!detected && activeWorkers < maxWorkers && queueHead < queue.length) {
        const item = queue[queueHead++];
        activeWorkers += 1;
        void (async () => {
          try {
            if (detected) return;
            if (item.depth > maxDepth) {
              detected = true;
              return;
            }
            let entries: fs.Dirent[];
            try {
              entries = await fs.promises.readdir(item.extDir, { withFileTypes: true });
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
              detected = true;
              return;
            }
            for (const ent of entries) {
              if (detected) return;
              if (ent.name.toLowerCase() === '.git' && item.depth >= minDepth) {
                detected = true;
                return;
              }
              if (ent.isSymbolicLink() || ent.isFile()) continue;
              const child = path.join(item.extDir, ent.name);
              try {
                const st = await fs.promises.lstat(child);
                if (st.isSymbolicLink()) continue;
                if (st.isDirectory()) {
                  queue.push({ extDir: child, depth: item.depth + 1 });
                }
              } catch (err) {
                if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
                detected = true;
                return;
              }
            }
          } finally {
            activeWorkers -= 1;
            if (detected) {
              tryFinish();
            } else {
              pump();
              tryFinish();
            }
          }
        })();
      }
      tryFinish();
    };

    pump();
  });
}

export interface RemoveDirSymlinkSafeOptions {
  maxDepth?: number;
  concurrency?: number;
  retryDelaysMs?: number[];
  /** Authorized directory entity identity (`dev`, `ino`) required on `rootDir` before ANY scanning or deletion occurs. */
  expectedRootIdentity?: DirEntityIdentity;
  rejectNestedGitRepo?: boolean;
  /** Minimum depth at which a `.git` entry triggers `rejectNestedGitRepo` (default 0; set 1 for orphaned linked worktrees whose own root `.git` file sits at depth 0). */
  nestedGitMinDepth?: number;
  /** Internal optimization when caller already ran `containsNestedGitEntry` immediately beforehand. */
  skipPreScanNestedGit?: boolean;
  /** Root-level filenames (case-insensitive) to unlink ONLY AFTER all other files and subdirectories have been removed (preserves ownership proof files like `gitdir`/`codeup-auto-owner` across partial EBUSY failures). */
  deferRootFileNames?: string[];
  onSymlinkUnlinkError?: (name: string, err: unknown) => Error;
  /** Optional test-only hook invoked right after `lstat` queued a subdir and right before entering it. */
  beforeSubdirEnter?: (subdirPath: string) => void | Promise<void>;
  /** Optional test-only hook invoked right before each file unlink / retry attempt (after enumeration). */
  beforeFileUnlink?: (filePath: string, attempt: number) => void | Promise<void>;
  /** Optional test-only hook invoked right before Windows read-only attribute chmod check. */
  beforeFileChmod?: (filePath: string) => void | Promise<void>;
  /** Optional test-only override for BigInt `lstat` (e.g. simulating zero-inode filesystems). */
  lstatBigIntFn?: (p: string) => Promise<fs.BigIntStats>;
  /** Optional test-only hook wrapping individual file unlinks / rmdir. */
  unlinkFileOps?: {
    unlinkFn?: (p: string) => Promise<void>;
    lstatFn?: (p: string) => Promise<fs.Stats>;
    chmodFn?: (p: string, mode: number) => Promise<void>;
    rmdirFn?: (p: string) => Promise<void>;
    platform?: NodeJS.Platform;
  };
}

/**
 * Single-pass, bottom-up, symlink/junction-safe recursive directory remover.
 * - Uses Windows extended-length paths (`\\?\...`) so deep pnpm `.pnpm` trees never hit MAX_PATH.
 * - Unlinks every symlink and NTFS directory junction directly WITHOUT ever traversing its target.
 * - Captures `bigint` `dev`/`ino` entity identities on root AND every queued subdirectory and
 *   re-verifies entity identity + non-symlink parent chain right before entering each directory.
 * - Enforces ONE shared bounded concurrency limit across all leaf syscalls (`readdir`/`lstat`/
 *   `unlink`/`rmdir`), bounds per-level subdirectory fan-out to prevent `EMFILE`, and immediately
 *   aborts sibling branches + drains all in-flight operations via `Promise.allSettled` on error.
 */
export async function removeDirSymlinkSafe(
  rootDir: string,
  options?: RemoveDirSymlinkSafeOptions
): Promise<void> {
  if (!rootDir) return;
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const concurrency = options?.concurrency ?? DEFAULT_DIR_CONCURRENCY;
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const nestedGitMinDepth = options?.nestedGitMinDepth ?? 0;
  const resolvedRoot = path.resolve(rootDir);
  const extRoot = toWinExtendedPath(resolvedRoot);
  const lstatBigInt =
    options?.lstatBigIntFn ?? ((p: string) => fs.promises.lstat(p, { bigint: true }));
  const deferredRootOrder = (options?.deferRootFileNames || []).map((n) => n.toLowerCase());
  const deferredRootNames = new Set(deferredRootOrder);

  let rootStat: fs.BigIntStats;
  try {
    rootStat = await lstatBigInt(extRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`安全护栏拦截：目标路径不是实体目录（可能为符号链接），已中止删除：${rootDir}`);
  }
  if (rootStat.ino === 0n) {
    throw new Error(
      `安全护栏拦截：无法获取清理根目录的可靠实体标识（inode 为 0），已拒绝递归删除：${rootDir}`
    );
  }
  if (
    options?.expectedRootIdentity &&
    (rootStat.dev !== options.expectedRootIdentity.dev ||
      rootStat.ino !== options.expectedRootIdentity.ino)
  ) {
    throw new Error(
      `安全护栏拦截：清理根目录实体身份与授权记录不一致（目录可能已被替换），已拒绝递归删除：${rootDir}`
    );
  }
  const rootIdentity: DirEntityIdentity = { dev: rootStat.dev, ino: rootStat.ino };

  if (options?.rejectNestedGitRepo && !options?.skipPreScanNestedGit) {
    if (await containsNestedGitEntry(resolvedRoot, { maxDepth, minDepth: nestedGitMinDepth })) {
      throw new Error(`安全护栏拦截：目标目录内检测到嵌套 .git 条目，已跳过自动清理：${rootDir}`);
    }
  }

  const limiter = createSharedConcurrencyLimiter(concurrency);

  const verifyDirEntityRaw = async (
    logicalDir: string,
    extDir: string,
    expectedId: DirEntityIdentity,
    isRoot: boolean
  ): Promise<{ state: 'ok'; id: DirEntityIdentity } | { state: 'missing' }> => {
    if (!isLexicalPathInsideRoot(logicalDir, resolvedRoot)) {
      throw new Error(`安全护栏拦截：目录路径超出清理根目录范围，已中止删除：${logicalDir}`);
    }
    let liveRootSt: fs.BigIntStats;
    try {
      liveRootSt = await lstatBigInt(extRoot);
    } catch {
      throw new Error(`安全护栏拦截：清理根目录实体身份发生变化，已中止删除：${rootDir}`);
    }
    if (
      liveRootSt.isSymbolicLink() ||
      !liveRootSt.isDirectory() ||
      liveRootSt.ino === 0n ||
      liveRootSt.dev !== rootIdentity.dev ||
      liveRootSt.ino !== rootIdentity.ino
    ) {
      throw new Error(`安全护栏拦截：清理根目录实体身份发生变化，已中止删除：${rootDir}`);
    }
    // Check target existence & identity BEFORE checking parent chain so a benign concurrent ENOENT
    // is never misclassified as a symlink swap.
    let st: fs.BigIntStats;
    try {
      st = await lstatBigInt(extDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: 'missing' };
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`安全护栏拦截：目录已变为符号链接或非目录，已中止删除：${logicalDir}`);
    }
    if (st.ino === 0n) {
      throw new Error(
        `安全护栏拦截：无法获取目录的可靠实体标识（inode 为 0），已中止删除：${logicalDir}`
      );
    }
    if (st.dev !== expectedId.dev || st.ino !== expectedId.ino) {
      throw new Error(`安全护栏拦截：目录已被同路径新实体替换，已中止删除：${logicalDir}`);
    }
    if (!isRoot && !areAllSegmentsNonSymlinkDirs(resolvedRoot, logicalDir)) {
      // Distinguish benign concurrent disappearance from an actual symlink/junction replacement
      try {
        await lstatBigInt(extDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: 'missing' };
      }
      throw new Error(`安全护栏拦截：目录链路中检测到符号链接/联接替换，已中止删除：${logicalDir}`);
    }
    return { state: 'ok', id: { dev: st.dev, ino: st.ino } };
  };

  const removeRecursive = async (
    logicalDir: string,
    extDir: string,
    depth: number,
    expectedId: DirEntityIdentity
  ): Promise<void> => {
    try {
      if (limiter.isAborted()) return;
      if (depth > maxDepth) {
        throw new Error(`目录层级超过安全清理深度上限（${maxDepth}），已中止删除`);
      }
      if (depth > 0 && options?.beforeSubdirEnter) {
        await options.beforeSubdirEnter(logicalDir);
      }
      const enterCheck = await limiter.run(() =>
        verifyDirEntityRaw(logicalDir, extDir, expectedId, depth === 0)
      );
      if (enterCheck.state === 'missing' || limiter.isAborted()) return;
      const verifiedDirId = enterCheck.id;
      const verifyContainingDir = async (): Promise<'ok' | 'missing'> => {
        if (limiter.isAborted()) {
          throw limiter.getFirstError() ?? new Error('清理任务已中止');
        }
        const res = await verifyDirEntityRaw(logicalDir, extDir, verifiedDirId, depth === 0);
        return res.state;
      };

      let entries: fs.Dirent[];
      try {
        entries = await limiter.run(() => fs.promises.readdir(extDir, { withFileTypes: true }));
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
        throw err;
      }

      const symlinks: Array<{ child: string; name: string }> = [];
      const files: Array<{ logical: string; ext: string }> = [];
      const deferredRootFiles: Array<{ logical: string; ext: string }> = [];
      const subdirs: Array<{ logical: string; ext: string; id: DirEntityIdentity }> = [];

      const pushRegularFile = (name: string, logical: string, ext: string) => {
        if (depth === 0 && deferredRootNames.has(name.toLowerCase())) {
          deferredRootFiles.push({ logical, ext });
        } else {
          files.push({ logical, ext });
        }
      };

      for (const ent of entries) {
        if (limiter.isAborted()) return;
        if (
          options?.rejectNestedGitRepo &&
          depth >= nestedGitMinDepth &&
          ent.name.toLowerCase() === '.git'
        ) {
          throw new Error(`安全护栏拦截：目标目录内检测到嵌套 .git 条目，已中止清理：${logicalDir}`);
        }
        const childLogical = path.join(logicalDir, ent.name);
        const childExt = path.join(extDir, ent.name);
        if (ent.isSymbolicLink()) {
          symlinks.push({ child: childExt, name: ent.name });
          continue;
        }
        if (ent.isFile()) {
          pushRegularFile(ent.name, childLogical, childExt);
          continue;
        }
        // Always lstat directories and unknown/reparse entry types (bounded by limiter) before recursing
        let st: fs.BigIntStats;
        try {
          st = await limiter.run(async () => {
            if ((await verifyContainingDir()) === 'missing') {
              const e = new Error('ENOENT') as NodeJS.ErrnoException;
              e.code = 'ENOENT';
              throw e;
            }
            return lstatBigInt(childExt);
          });
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
          throw err;
        }
        if (st.isSymbolicLink()) {
          symlinks.push({ child: childExt, name: ent.name });
        } else if (st.isDirectory()) {
          if (st.ino === 0n) {
            throw new Error(
              `安全护栏拦截：无法获取子目录的可靠实体标识（inode 为 0），已拒绝递归删除：${childLogical}`
            );
          }
          subdirs.push({
            logical: childLogical,
            ext: childExt,
            id: { dev: st.dev, ino: st.ino },
          });
        } else if (st.isFile()) {
          pushRegularFile(ent.name, childLogical, childExt);
        } else {
          // Unexpected special entry / unrecognized reparse point: fail closed rather than recursing
          throw new Error(`安全护栏拦截：遇到未识别的目录条目类型（${ent.name}），已中止清理`);
        }
      }

      // 1. Unlink all symlinks/junctions first (never traverses targets; re-verifies parent every attempt)
      await runSettledBatch(symlinks, limiter, (item) =>
        unlinkSymlinkOrJunction(
          item.child,
          item.name,
          retryDelaysMs,
          options?.onSymlinkUnlinkError,
          verifyContainingDir
        )
      );
      // 2. Unlink regular files (re-verifies parent dir identity & chain before every unlink, chmod, and retry)
      await runSettledBatch(files, limiter, (f) =>
        unlinkFileWithRetry(
          f.logical,
          f.ext,
          retryDelaysMs,
          options?.unlinkFileOps,
          verifyContainingDir,
          {
            beforeFileUnlink: options?.beforeFileUnlink,
            beforeFileChmod: options?.beforeFileChmod,
          }
        )
      );
      // 3. Recurse into verified real non-symlink subdirectories with bounded per-level fan-out
      //    (never holds limiter slots across recursive awaits -> prevents both EMFILE and deadlocks!)
      if (subdirs.length > 0 && !limiter.isAborted()) {
        const subWorkersCount = Math.min(concurrency, subdirs.length);
        let subIdx = 0;
        const subWorkers = Array.from({ length: subWorkersCount }, async () => {
          while (!limiter.isAborted() && subIdx < subdirs.length) {
            const nextSub = subdirs[subIdx++];
            await removeRecursive(nextSub.logical, nextSub.ext, depth + 1, nextSub.id);
          }
        });
        const subResults = await Promise.allSettled(subWorkers);
        for (const r of subResults) {
          if (r.status === 'rejected') {
            limiter.abort(r.reason);
          }
        }
        if (limiter.isAborted()) {
          throw limiter.getFirstError() ?? new Error('清理任务已中止');
        }
      }
      if (limiter.isAborted()) {
        throw limiter.getFirstError() ?? new Error('清理任务已中止');
      }
      // 3b. Unlink deferred root identity/ownership proof files SERIALLY in exact declared order
      //     (e.g. `gitdir` FIRST, `codeup-auto-owner` SECOND) ONLY AFTER all other files and
      //     subdirectories have succeeded:
      //     - if `gitdir` fails -> BOTH `gitdir` and `codeup-auto-owner` remain for normal retry!
      //     - if `codeup-auto-owner` fails -> `codeup-auto-owner` remains for token-verified retry!
      if (deferredRootFiles.length > 0) {
        deferredRootFiles.sort((a, b) => {
          const ia = deferredRootOrder.indexOf(path.basename(a.logical).toLowerCase());
          const ib = deferredRootOrder.indexOf(path.basename(b.logical).toLowerCase());
          return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
        });
        for (const f of deferredRootFiles) {
          if (limiter.isAborted()) {
            throw limiter.getFirstError() ?? new Error('清理任务已中止');
          }
          await limiter.run(() =>
            unlinkFileWithRetry(
              f.logical,
              f.ext,
              retryDelaysMs,
              options?.unlinkFileOps,
              verifyContainingDir,
              {
                beforeFileUnlink: options?.beforeFileUnlink,
                beforeFileChmod: options?.beforeFileChmod,
              }
            )
          );
        }
      }
      if (limiter.isAborted()) {
        throw limiter.getFirstError() ?? new Error('清理任务已中止');
      }
      // 4. Remove now-empty directory (re-verifying directory entity identity right before rmdir)
      await limiter.run(() =>
        rmdirWithRetry(extDir, retryDelaysMs, verifyContainingDir, options?.unlinkFileOps?.rmdirFn)
      );
    } catch (err) {
      limiter.abort(err);
      throw err;
    }
  };

  await removeRecursive(resolvedRoot, extRoot, 0, rootIdentity);
}

export interface PrecleanNodeModulesResult {
  removedDirs: string[];
  skippedDirs: string[];
  blockedDirs: Array<{
    path: string;
    reason: 'nested_git_repo' | 'unsafe_path_change' | 'inspection_failed';
  }>;
}

let precleanCandidateHookForTests: ((normRel: string, worktreePath: string) => void | Promise<void>) | null = null;

/** Test-only hook invoked inside `precleanUntrackedWorktreeNodeModules` right after async Git checks and before candidate identity re-verification. */
export function setPrecleanCandidateHookForTests(
  hook: ((normRel: string, worktreePath: string) => void | Promise<void>) | null
): void {
  precleanCandidateHookForTests = hook;
}

/**
 * Pre-cleans strictly verified, Git-ignored, untracked `node_modules` real directories inside a
 * managed worktree BEFORE `git worktree remove` runs.
 *
 * Distinguishes:
 * - `removedDirs`: successfully pre-cleaned ignored `node_modules` directories.
 * - `skippedDirs`: non-fatal skips (e.g. unignored/tracked/busy files — safe to fall back or inspect).
 * - `blockedDirs`: security blocks (nested `.git` repository, path swapped into symlink/outside root)
 *   that callers MUST honor by aborting destructive cleanup!
 */
export async function precleanUntrackedWorktreeNodeModules(
  worktreePath: string,
  options?: {
    runGitFn?: (cwd: string, args: string[], timeoutMs?: number) => Promise<GitCommandResult>;
    /** Authorized worktree root entity identity (`dev`, `ino`) verified before inspecting and before removing each candidate. */
    expectedWorktreeIdentity?: DirEntityIdentity;
    /** Optional test-only hook invoked right after candidate checks and right before deleting a candidate `node_modules`. */
    beforeCandidateRemove?: (normRel: string) => void | Promise<void>;
  }
): Promise<PrecleanNodeModulesResult> {
  const removedDirs: string[] = [];
  const skippedDirs: string[] = [];
  const blockedDirs: PrecleanNodeModulesResult['blockedDirs'] = [];
  if (!worktreePath || !isNonSymlinkDirectory(worktreePath)) {
    return { removedDirs, skippedDirs, blockedDirs };
  }
  if (
    options?.expectedWorktreeIdentity &&
    !matchesDirEntityIdentity(worktreePath, options.expectedWorktreeIdentity)
  ) {
    blockedDirs.push({ path: '.', reason: 'unsafe_path_change' });
    return { removedDirs, skippedDirs, blockedDirs };
  }
  const gitExec = options?.runGitFn || runGit;

  const listRes = await gitExec(
    worktreePath,
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    15_000
  );
  if (
    options?.expectedWorktreeIdentity &&
    !matchesDirEntityIdentity(worktreePath, options.expectedWorktreeIdentity)
  ) {
    blockedDirs.push({ path: '.', reason: 'unsafe_path_change' });
    return { removedDirs, skippedDirs, blockedDirs };
  }
  if (listRes.executionError || listRes.exitCode !== 0) {
    return { removedDirs, skippedDirs, blockedDirs };
  }

  const candidateSet = new Set<string>();
  for (const raw of listRes.stdout.split('\0')) {
    if (!raw) continue;
    const clean = raw.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) continue;
    if (path.posix.basename(clean).toLowerCase() === 'node_modules') {
      candidateSet.add(clean);
    }
  }
  // Also consider root `node_modules` if it exists on disk; it STILL undergoes strict
  // `git check-ignore`, `git ls-files`, `git status`, and nested-`.git` verification below.
  try {
    const rootNmSt = fs.lstatSync(path.join(worktreePath, 'node_modules'));
    if (!rootNmSt.isSymbolicLink() && rootNmSt.isDirectory()) {
      candidateSet.add('node_modules');
    }
  } catch {
    // not present
  }

  // Sort deepest-first so workspace package node_modules clean before any ancestor
  const candidates = Array.from(candidateSet).sort((a, b) => {
    const depthDiff = b.split('/').length - a.split('/').length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });

  for (const rel of candidates) {
    const safeBefore = resolveSafeWorktreeCandidatePath(worktreePath, rel);
    if (!safeBefore) {
      skippedDirs.push(rel);
      continue;
    }
    let candidateIdentityBefore: DirEntityIdentity | null = null;
    try {
      const stBefore = fs.lstatSync(toWinExtendedPath(safeBefore.fullPath), { bigint: true });
      if (stBefore.isSymbolicLink() || !stBefore.isDirectory()) {
        continue;
      }
      if (stBefore.ino === 0n) {
        blockedDirs.push({ path: safeBefore.normRel, reason: 'unsafe_path_change' });
        continue;
      }
      candidateIdentityBefore = { dev: stBefore.dev, ino: stBefore.ino };
    } catch {
      continue;
    }

    const literalSpec = `:(literal)${safeBefore.normRel}`;

    // 1. Explicitly confirm Git ignores this directory on this worktree
    const ignoreRes = await gitExec(
      worktreePath,
      ['check-ignore', '-q', '--', safeBefore.normRel],
      5_000
    );
    if (ignoreRes.executionError || ignoreRes.exitCode !== 0) {
      skippedDirs.push(safeBefore.normRel);
      continue;
    }

    // 2. Fail-closed check: 0 tracked index entries AND 0 unignored untracked files under this path
    const trackedOrUnignored = await gitExec(
      worktreePath,
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', literalSpec],
      8_000
    );
    if (
      trackedOrUnignored.executionError ||
      trackedOrUnignored.exitCode !== 0 ||
      trackedOrUnignored.stdout.length > 0
    ) {
      skippedDirs.push(safeBefore.normRel);
      continue;
    }

    // 3. Fail-closed status check: 0 staged deletions, modifications, or submodules
    const statusRes = await gitExec(
      worktreePath,
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=none',
        '--',
        literalSpec,
      ],
      8_000
    );
    if (statusRes.executionError || statusRes.exitCode !== 0 || statusRes.stdout.length > 0) {
      skippedDirs.push(safeBefore.normRel);
      continue;
    }

    // 4. TOCTOU re-verification AFTER all awaited Git checks (including authorized worktree root identity!)
    if (options?.beforeCandidateRemove) {
      await options.beforeCandidateRemove(safeBefore.normRel);
    }
    if (precleanCandidateHookForTests) {
      await precleanCandidateHookForTests(safeBefore.normRel, worktreePath);
    }
    if (
      options?.expectedWorktreeIdentity &&
      !matchesDirEntityIdentity(worktreePath, options.expectedWorktreeIdentity)
    ) {
      blockedDirs.push({ path: safeBefore.normRel, reason: 'unsafe_path_change' });
      return { removedDirs, skippedDirs, blockedDirs };
    }
    const safeAfter = resolveSafeWorktreeCandidatePath(worktreePath, safeBefore.normRel);
    if (!safeAfter) {
      blockedDirs.push({ path: safeBefore.normRel, reason: 'unsafe_path_change' });
      continue;
    }
    let candidateIdentity: DirEntityIdentity | null = null;
    try {
      const stAfter = fs.lstatSync(toWinExtendedPath(safeAfter.fullPath), { bigint: true });
      if (stAfter.isSymbolicLink() || !stAfter.isDirectory() || stAfter.ino === 0n) {
        blockedDirs.push({ path: safeBefore.normRel, reason: 'unsafe_path_change' });
        continue;
      }
      // P1-RACE-01: Verify candidate `node_modules` directory entity did NOT swap during awaited Git checks!
      if (
        candidateIdentityBefore &&
        (stAfter.dev !== candidateIdentityBefore.dev || stAfter.ino !== candidateIdentityBefore.ino)
      ) {
        blockedDirs.push({ path: safeBefore.normRel, reason: 'unsafe_path_change' });
        return { removedDirs, skippedDirs, blockedDirs };
      }
      candidateIdentity = { dev: stAfter.dev, ino: stAfter.ino };
    } catch {
      continue;
    }

    // 5. Explicit nested `.git` repository check BEFORE deleting: if present, BLOCK cleanup!
    if (await containsNestedGitEntry(safeAfter.fullPath)) {
      blockedDirs.push({ path: safeBefore.normRel, reason: 'nested_git_repo' });
      continue;
    }
    if (
      options?.expectedWorktreeIdentity &&
      !matchesDirEntityIdentity(worktreePath, options.expectedWorktreeIdentity)
    ) {
      blockedDirs.push({ path: safeBefore.normRel, reason: 'unsafe_path_change' });
      return { removedDirs, skippedDirs, blockedDirs };
    }

    // 6. Single-pass symlink-safe recursive removal (skip redundant pre-scan; traversal still guards mid-flight `.git`)
    try {
      await removeDirSymlinkSafe(safeAfter.fullPath, {
        expectedRootIdentity: candidateIdentity,
        rejectNestedGitRepo: true,
        skipPreScanNestedGit: true,
      });
      removedDirs.push(safeAfter.normRel);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('嵌套 .git')) {
        blockedDirs.push({ path: safeBefore.normRel, reason: 'nested_git_repo' });
      } else if (msg.includes('安全护栏拦截')) {
        blockedDirs.push({ path: safeBefore.normRel, reason: 'unsafe_path_change' });
      } else {
        skippedDirs.push(safeAfter.normRel);
      }
    }
  }

  return { removedDirs, skippedDirs, blockedDirs };
}

function readAdminDirOwnerToken(adminDir: string): string {
  try {
    const tokenPath = path.join(adminDir, WORKTREE_OWNER_TOKEN_FILENAME);
    const st = fs.lstatSync(tokenPath);
    if (st.isSymbolicLink() || !st.isFile()) return '';
    return fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    return '';
  }
}

function doesAdminBackPointerMatchWorktree(
  adminDir: string,
  expectedWorktreePath: string
): boolean {
  try {
    const backPointerFile = path.join(adminDir, 'gitdir');
    const backSt = fs.lstatSync(backPointerFile);
    if (backSt.isSymbolicLink() || !backSt.isFile()) return false;
    const rawBack = fs.readFileSync(backPointerFile, 'utf8').trim();
    if (!rawBack) return false;
    const resolvedBack = path.resolve(adminDir, rawBack);
    return (
      path.basename(resolvedBack) === '.git' &&
      normalizePathForCompare(path.dirname(resolvedBack)) ===
        normalizePathForCompare(expectedWorktreePath)
    );
  } catch {
    return false;
  }
}

/**
 * Resolves and verifies that `rawAdminDir` is strictly a direct non-symlink child directory
 * inside `<repoCommonDir>/worktrees/` even when outer ancestor paths differ via macOS `/var` ->
 * `/private/var`, Linux symlinked mounts, or Windows 8.3 short paths (`RUNNER~1` / `BAOYI~1.ZHA`).
 * Returns the canonicalized adminDir path + its `BigIntStats` (or `null` on any violation).
 */
function resolveCanonicalWorktreeAdminDir(
  rawAdminDir: string,
  repoCommonDir: string
): { canonicalAdminDir: string; stat: fs.BigIntStats } | null {
  if (!rawAdminDir || !repoCommonDir) return null;
  try {
    const worktreesMetaRoot = path.join(path.resolve(repoCommonDir), 'worktrees');
    if (!isNonSymlinkDirectory(worktreesMetaRoot)) return null;
    const realMetaRoot = realpathSafe(worktreesMetaRoot);

    const rawSt = fs.lstatSync(toWinExtendedPath(rawAdminDir), { bigint: true });
    if (rawSt.isSymbolicLink() || !rawSt.isDirectory()) return null;

    const entryName = path.basename(rawAdminDir);
    if (!entryName || entryName === '.' || entryName === '..') return null;

    // Parent directory of rawAdminDir MUST resolve to realMetaRoot (guarantees direct child!)
    if (
      normalizePathForCompare(path.dirname(rawAdminDir)) !==
      normalizePathForCompare(realMetaRoot)
    ) {
      return null;
    }

    const canonicalAdminDir = path.join(realMetaRoot, entryName);
    if (!isLexicalPathInsideRoot(canonicalAdminDir, realMetaRoot)) return null;

    const canonicalSt = fs.lstatSync(toWinExtendedPath(canonicalAdminDir), { bigint: true });
    if (canonicalSt.isSymbolicLink() || !canonicalSt.isDirectory()) return null;
    if (rawSt.ino !== 0n && canonicalSt.ino !== 0n) {
      if (rawSt.dev !== canonicalSt.dev || rawSt.ino !== canonicalSt.ino) {
        return null;
      }
    }
    return { canonicalAdminDir, stat: canonicalSt };
  } catch {
    return null;
  }
}

/**
 * Resolves and strictly verifies the Git admin metadata directory (`.git/worktrees/<entry>`)
 * belonging to a linked worktree BEFORE `git worktree remove` runs.
 * Returns the canonical adminDir path, or `null` if ANY structural or reverse-pointer invariant fails.
 */
export function resolveVerifiedWorktreeAdminDir(
  worktreePath: string,
  repoCommonDir: string
): string | null {
  if (!worktreePath || !repoCommonDir) return null;
  try {
    const wtSt = fs.lstatSync(worktreePath);
    if (wtSt.isSymbolicLink() || !wtSt.isDirectory()) return null;

    const dotGitPath = path.join(worktreePath, '.git');
    const dotGitSt = fs.lstatSync(dotGitPath);
    if (dotGitSt.isSymbolicLink() || !dotGitSt.isFile()) return null;

    const rawHeader = fs.readFileSync(dotGitPath, 'utf8').trim();
    const match = rawHeader.match(/^gitdir:\s*(.+)$/i);
    const rawTarget = match?.[1]?.trim() || '';
    if (!rawTarget) return null;

    const rawAdminDir = path.resolve(worktreePath, rawTarget);
    const resolved = resolveCanonicalWorktreeAdminDir(rawAdminDir, repoCommonDir);
    if (!resolved) return null;

    if (!doesAdminBackPointerMatchWorktree(resolved.canonicalAdminDir, worktreePath)) {
      return null;
    }
    return resolved.canonicalAdminDir;
  } catch {
    return null;
  }
}

/**
 * Re-verifies that a pre-verified admin metadata directory still belongs to the EXACT SAME
 * `expectedWorktreePath` entity (`dev`/`ino`), has the exact same admin entity identity, is
 * unlocked, matches `expectedOwnerToken` (when provided), and is a non-symlink directory inside
 * `<repoCommonDir>/worktrees/`.
 */
export function isVerifiedWorktreeAdminDirStillOwnedAndUnlocked(
  adminDir: string,
  expectedWorktreePath: string,
  repoCommonDir: string,
  opts?: {
    expectedWorktreeIdentity?: DirEntityIdentity | null;
    expectedAdminIdentity?: DirEntityIdentity | null;
    expectedOwnerToken?: string;
  }
): boolean {
  if (!adminDir || !expectedWorktreePath || !repoCommonDir) return false;
  try {
    // Fail closed if entity identity was requested/expected and does not match the live directory!
    if (opts?.expectedWorktreeIdentity !== undefined) {
      if (
        !opts.expectedWorktreeIdentity ||
        !matchesDirEntityIdentity(expectedWorktreePath, opts.expectedWorktreeIdentity)
      ) {
        return false;
      }
    } else {
      const wtSt = fs.lstatSync(expectedWorktreePath);
      if (wtSt.isSymbolicLink() || !wtSt.isDirectory()) return false;
    }

    const resolved = resolveCanonicalWorktreeAdminDir(adminDir, repoCommonDir);
    if (!resolved) return false;

    if (opts?.expectedAdminIdentity !== undefined) {
      if (
        !opts.expectedAdminIdentity ||
        resolved.stat.ino === 0n ||
        resolved.stat.dev !== opts.expectedAdminIdentity.dev ||
        resolved.stat.ino !== opts.expectedAdminIdentity.ino
      ) {
        return false;
      }
    }

    try {
      fs.lstatSync(path.join(resolved.canonicalAdminDir, 'locked'));
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    }

    if (opts?.expectedOwnerToken) {
      const liveToken = readAdminDirOwnerToken(resolved.canonicalAdminDir);
      if (!liveToken || liveToken !== opts.expectedOwnerToken) {
        return false;
      }
    }

    return doesAdminBackPointerMatchWorktree(resolved.canonicalAdminDir, expectedWorktreePath);
  } catch {
    return false;
  }
}

export interface StaleAdminDirMatch {
  adminDir: string;
  identity: DirEntityIdentity | null;
  locked: boolean;
  gitdirMissing: boolean;
  isPreferred: boolean;
  liveOwnerToken: string;
  /** True when expectedOwnerToken is absent OR matches liveOwnerToken. */
  tokenMatches: boolean;
  /** True ONLY when an explicit non-empty expectedOwnerToken positively matched liveOwnerToken. */
  hasVerifiedOwnerToken: boolean;
  /** True ONLY when `preferredAdminDir` is completely empty AND its `(dev, ino)` matches persisted `expectedAdminEntity` (recovers cleanly after a previous final `rmdir` EBUSY!). */
  emptyVerifiedAdmin: boolean;
  /** True when `expectedAdminEntity` was NOT provided OR `identity` matches parsed `expectedAdminEntity`. */
  adminEntityMatches: boolean;
}

export interface StaleAdminDirInspectionResult {
  ok: boolean;
  matches: StaleAdminDirMatch[];
}

/**
 * Pure read-only inspection of `<repoCommonDir>/worktrees/` entries belonging to `worktreePath`
 * (including any partially deleted `preferredAdminDir` whose `gitdir` file is already missing).
 * Used BEFORE any destructive removal in `.git === 'missing'` recovery AND for missing-dir retry.
 */
export function inspectStaleAdminDirsForWorktreePath(
  worktreePath: string,
  repoCommonDir: string,
  opts?: {
    preferredAdminDir?: string;
    expectedOwnerToken?: string;
    expectedAdminEntity?: { dev: string; ino: string };
    /** When true, inspect ONLY `preferredAdminDir` (never touch unrelated sibling admin dirs in repoCommonDir). */
    preferredOnly?: boolean;
  }
): StaleAdminDirInspectionResult {
  if (!worktreePath || !repoCommonDir) return { ok: true, matches: [] };
  if (opts?.preferredOnly && !opts?.preferredAdminDir) return { ok: true, matches: [] };
  const worktreesMetaRoot = path.join(path.resolve(repoCommonDir), 'worktrees');
  try {
    const rootSt = fs.lstatSync(worktreesMetaRoot);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      return { ok: false, matches: [] };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, matches: [] };
    }
    return { ok: false, matches: [] };
  }

  let realMetaRoot: string;
  try {
    realMetaRoot = realpathSafe(worktreesMetaRoot);
  } catch {
    return { ok: false, matches: [] };
  }

  const parsedExpectedAdminEntity = parseRecordedDirEntity(opts?.expectedAdminEntity);
  // R13-P1-02: Fail closed if caller supplied a malformed/unparseable `expectedAdminEntity`!
  if (opts?.expectedAdminEntity && !parsedExpectedAdminEntity) {
    return { ok: false, matches: [] };
  }
  const seenKeys = new Set<string>();
  const candidateDirs: Array<{ adminDir: string; isPreferred: boolean }> = [];
  const addCandidate = (rawDir: string, isPreferred: boolean) => {
    const resolved = resolveCanonicalWorktreeAdminDir(rawDir, repoCommonDir);
    if (!resolved) return;
    const dedupKey =
      resolved.stat.ino !== 0n
        ? `${resolved.stat.dev}:${resolved.stat.ino}`
        : normalizePathForCompare(resolved.canonicalAdminDir);
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    candidateDirs.push({ adminDir: resolved.canonicalAdminDir, isPreferred });
  };

  if (opts?.preferredAdminDir) {
    addCandidate(opts.preferredAdminDir, true);
  }
  if (!opts?.preferredOnly) {
    try {
      const entries = fs.readdirSync(realMetaRoot, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
        addCandidate(path.join(realMetaRoot, ent.name), false);
      }
    } catch {
      return { ok: false, matches: [] };
    }
  }

  const matches: StaleAdminDirMatch[] = [];
  for (const { adminDir, isPreferred } of candidateDirs) {
    if (!fs.existsSync(adminDir)) continue;
    let gitdirMissing = false;
    let backPointerMatches = false;
    const backPointerFile = path.join(adminDir, 'gitdir');
    try {
      const backSt = fs.lstatSync(backPointerFile);
      if (!backSt.isSymbolicLink() && backSt.isFile()) {
        const rawBack = fs.readFileSync(backPointerFile, 'utf8').trim();
        if (rawBack) {
          const resolvedBack = path.resolve(adminDir, rawBack);
          backPointerMatches =
            path.basename(resolvedBack) === '.git' &&
            normalizePathForCompare(path.dirname(resolvedBack)) ===
              normalizePathForCompare(worktreePath);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        gitdirMissing = true;
      }
    }

    const identity = captureDirEntityIdentity(adminDir);
    const adminEntityMatches = opts?.expectedAdminEntity
      ? Boolean(
          parsedExpectedAdminEntity &&
            identity &&
            identity.dev === parsedExpectedAdminEntity.dev &&
            identity.ino === parsedExpectedAdminEntity.ino
        )
      : true;

    // P0-02 + R14-2 P0-01: For our OWN recorded `isPreferred` OR persisted `expectedAdminEntity`-matched
    // adminDir, if `gitdir` is NOT missing yet fails back-pointer verification (e.g. truncated empty
    // file, symlink, unreadable, or conflicting path), FAIL CLOSED (`{ ok: false }`) immediately so
    // callers NEVER silently skip its `locked` status or treat metadata as absent!
    const isEntityMatched = Boolean(parsedExpectedAdminEntity && adminEntityMatches);
    if ((isPreferred || isEntityMatched) && !backPointerMatches && !gitdirMissing) {
      return { ok: false, matches: [] };
    }
    const entityMatchedMissingGitdir = Boolean(gitdirMissing && isEntityMatched);
    if (!backPointerMatches && !((isPreferred || entityMatchedMissingGitdir) && gitdirMissing)) {
      continue;
    }

    // R13-P1-02: When `expectedAdminEntity` is recorded yet `preferredAdminDir` path was omitted,
    // NEVER include non-matching foreign sibling adminDirs as cleanup targets!
    if (!isPreferred && opts?.expectedAdminEntity && !adminEntityMatches) {
      continue;
    }

    let locked = false;
    try {
      fs.lstatSync(path.join(adminDir, 'locked'));
      locked = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        locked = true;
      }
    }

    const liveOwnerToken = readAdminDirOwnerToken(adminDir);
    const hasVerifiedOwnerToken = Boolean(
      opts?.expectedOwnerToken && liveOwnerToken && liveOwnerToken === opts.expectedOwnerToken
    );
    const tokenMatches = opts?.expectedOwnerToken ? hasVerifiedOwnerToken : true;

    let emptyVerifiedAdmin = false;
    if (
      isPreferred &&
      gitdirMissing &&
      !locked &&
      parsedExpectedAdminEntity &&
      identity &&
      identity.dev === parsedExpectedAdminEntity.dev &&
      identity.ino === parsedExpectedAdminEntity.ino
    ) {
      try {
        emptyVerifiedAdmin = fs.readdirSync(adminDir).length === 0;
      } catch {
        emptyVerifiedAdmin = false;
      }
    }

    matches.push({
      adminDir,
      identity,
      locked,
      gitdirMissing,
      isPreferred,
      liveOwnerToken,
      tokenMatches,
      hasVerifiedOwnerToken,
      emptyVerifiedAdmin,
      adminEntityMatches,
    });
  }

  return { ok: true, matches };
}

/**
 * Targeted cleanup of ONE specific pre-verified `.git/worktrees/<entry>` metadata directory
 * after its worktree directory has been completely removed from disk.
 * Never touches unrelated/offline worktrees (unlike repo-wide `git worktree prune`).
 */
export async function removeVerifiedWorktreeAdminDir(
  adminDir: string,
  expectedWorktreePath: string,
  repoCommonDir: string,
  opts?: {
    expectedAdminIdentity?: DirEntityIdentity | null;
    expectedOwnerToken?: string;
    expectedAdminEntity?: { dev: string; ino: string };
    /** Only used when finishing a previously partially-deleted preferredAdminDir whose `gitdir` vanished while `codeup-auto-owner` token still matches. */
    allowMissingGitdirWithMatchingToken?: boolean;
    /** Only used when retrying final `rmdir` on a completely empty `preferredAdminDir` whose `(dev, ino)` matches persisted `expectedAdminEntity`. */
    allowEmptyAdminWithMatchingEntity?: boolean;
    /** Optional test-only hook invoked right after confirming empty adminDir and right before non-recursive `rmdir`. */
    beforeEmptyAdminRmdir?: (adminDir: string) => void | Promise<void>;
    /** Optional test-only file unlink/rmdir overrides passed to `removeDirSymlinkSafe`. */
    unlinkFileOps?: RemoveDirSymlinkSafeOptions['unlinkFileOps'];
    retryDelaysMs?: number[];
  }
): Promise<boolean> {
  if (!adminDir || !expectedWorktreePath || !repoCommonDir) return false;
  // P1-03: Require strict `ENOENT` on worktreePath (never delete adminDir on EACCES/I/O error or symlink!)
  if (probeWorktreePathState(expectedWorktreePath) !== 'enoent') return false;

  try {
    // Fast-path: already removed
    try {
      fs.lstatSync(toWinExtendedPath(adminDir));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
      return false;
    }

    const resolved = resolveCanonicalWorktreeAdminDir(adminDir, repoCommonDir);
    if (!resolved) return false;

    // R7-P1-02: Enforce persisted `expectedAdminEntity` AND transient `expectedAdminIdentity`
    // INDEPENDENTLY whenever provided — NEVER let freshly-captured `expectedAdminIdentity`
    // shadow or bypass a persisted `expectedAdminEntity` check!
    const parsedRecordedEntity = opts?.expectedAdminEntity
      ? parseRecordedDirEntity(opts.expectedAdminEntity)
      : null;
    if (opts?.expectedAdminEntity) {
      if (
        !parsedRecordedEntity ||
        resolved.stat.ino === 0n ||
        resolved.stat.dev !== parsedRecordedEntity.dev ||
        resolved.stat.ino !== parsedRecordedEntity.ino
      ) {
        return false;
      }
    }
    if (opts?.expectedAdminIdentity) {
      if (
        resolved.stat.ino === 0n ||
        resolved.stat.dev !== opts.expectedAdminIdentity.dev ||
        resolved.stat.ino !== opts.expectedAdminIdentity.ino
      ) {
        return false;
      }
    }
    const requiredEntity = parsedRecordedEntity ?? opts?.expectedAdminIdentity ?? null;

    // Never remove a locked worktree's admin metadata
    try {
      fs.lstatSync(path.join(resolved.canonicalAdminDir, 'locked'));
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    }

    // Special safe recovery (P1-RACE-02 + R10 Section IV): when `allowEmptyAdminWithMatchingEntity`
    // is set, this call is STRICTLY restricted to non-recursive `rmdirWithRetry` on a verified
    // empty directory — NEVER falls through to recursive `removeDirSymlinkSafe` if entries appear
    // or `requiredEntity` is missing!
    if (opts?.allowEmptyAdminWithMatchingEntity) {
      if (!requiredEntity) return false;
      try {
        const entries = fs.readdirSync(resolved.canonicalAdminDir);
        if (entries.length !== 0) {
          return false;
        }
        if (opts.beforeEmptyAdminRmdir) {
          await opts.beforeEmptyAdminRmdir(resolved.canonicalAdminDir);
        }
        const verifyEmptyAdminSelf = async (): Promise<'ok' | 'missing'> => {
          try {
            fs.lstatSync(toWinExtendedPath(resolved.canonicalAdminDir));
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
            throw err;
          }
          const liveResolved = resolveCanonicalWorktreeAdminDir(
            resolved.canonicalAdminDir,
            repoCommonDir
          );
          if (
            !liveResolved ||
            liveResolved.stat.ino === 0n ||
            liveResolved.stat.dev !== requiredEntity.dev ||
            liveResolved.stat.ino !== requiredEntity.ino
          ) {
            throw new Error('adminDir entity identity mismatch');
          }
          try {
            fs.lstatSync(path.join(liveResolved.canonicalAdminDir, 'locked'));
            throw new Error('adminDir became locked');
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              throw err;
            }
          }
          return 'ok';
        };
        await rmdirWithRetry(
          toWinExtendedPath(resolved.canonicalAdminDir),
          opts?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
          verifyEmptyAdminSelf,
          opts?.unlinkFileOps?.rmdirFn,
          { failFastOnNotEmpty: true }
        );
        return !fs.existsSync(resolved.canonicalAdminDir);
      } catch {
        return false;
      }
    }

    const liveToken = opts?.expectedOwnerToken
      ? readAdminDirOwnerToken(resolved.canonicalAdminDir)
      : '';
    if (opts?.expectedOwnerToken) {
      if (!liveToken || liveToken !== opts.expectedOwnerToken) {
        return false;
      }
    }

    if (!doesAdminBackPointerMatchWorktree(resolved.canonicalAdminDir, expectedWorktreePath)) {
      let allowPartialRetry = false;
      if (opts?.allowMissingGitdirWithMatchingToken && opts?.expectedOwnerToken) {
        try {
          fs.lstatSync(path.join(resolved.canonicalAdminDir, 'gitdir'));
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            allowPartialRetry = Boolean(liveToken && liveToken === opts.expectedOwnerToken);
          }
        }
      }
      if (!allowPartialRetry) {
        return false;
      }
    }

    // Keep `gitdir` and `codeup-auto-owner` until AFTER all other files & subdirs (e.g. `logs/HEAD`)
    // succeed, and unlink them SERIALLY (`gitdir` first, `codeup-auto-owner` second) so a transient
    // EBUSY at ANY point NEVER leaves an unrecoverable state!
    if (resolved.stat.ino === 0n) {
      return false;
    }
    const verifiedAdminRootId: DirEntityIdentity = {
      dev: resolved.stat.dev,
      ino: resolved.stat.ino,
    };
    await removeDirSymlinkSafe(resolved.canonicalAdminDir, {
      expectedRootIdentity: verifiedAdminRootId,
      deferRootFileNames: ['gitdir', WORKTREE_OWNER_TOKEN_FILENAME],
      ...(opts?.unlinkFileOps ? { unlinkFileOps: opts.unlinkFileOps } : {}),
      ...(opts?.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
    });
    return !fs.existsSync(resolved.canonicalAdminDir);
  } catch {
    return false;
  }
}

/**
 * Targeted metadata cleanup when `worktreePath` no longer exists on disk:
 * inspects ONLY direct children of `<repoCommonDir>/worktrees/` whose reverse `gitdir` pointer
 * strictly matches `<worktreePath>/.git` (or a partially deleted `preferredAdminDir` whose `gitdir`
 * file vanished while its `codeup-auto-owner` token still matches, or an empty `preferredAdminDir`
 * whose `(dev, ino)` matches persisted `expectedAdminEntity`), removing ONLY verified entries.
 * Never silently skips a partially deleted `preferredAdminDir` whose ownership cannot be proven!
 */
export async function removeTargetedStaleAdminDirsForWorktreePath(
  worktreePath: string,
  repoCommonDir: string,
  opts?: {
    preferredAdminDir?: string;
    expectedOwnerToken?: string;
    expectedAdminEntity?: { dev: string; ino: string };
    preferredOnly?: boolean;
    /** R11-P1-05: Restrict cleanup STRICTLY to non-recursive `rmdirWithRetry` on a verified empty preferred adminDir (NEVER recursively delete if new files/gitdir appeared!). */
    emptyAdminRmdirOnly?: boolean;
  }
): Promise<{
  found: number;
  removed: number;
  failed: boolean;
  preferredFound: number;
  preferredRemoved: number;
}> {
  if (!worktreePath || !repoCommonDir) {
    return { found: 0, removed: 0, failed: false, preferredFound: 0, preferredRemoved: 0 };
  }
  const wtProbeState = probeWorktreePathState(worktreePath);
  if (wtProbeState !== 'enoent') {
    // P1-03 + R14-2 P1-02: Callers invoke stale-metadata cleanup ONLY after entering missing-dir
    // recovery. If the directory reappeared (`exists_dir`) or failed `lstatSync` (`error`/`symlink`/
    // `not_dir`), fail closed so callers NEVER clear registry or DB bindings!
    return { found: 0, removed: 0, failed: true, preferredFound: 0, preferredRemoved: 0 };
  }

  const inspection = inspectStaleAdminDirsForWorktreePath(worktreePath, repoCommonDir, {
    ...opts,
    preferredOnly: opts?.preferredOnly || opts?.emptyAdminRmdirOnly,
  });
  if (!inspection.ok) {
    return { found: 0, removed: 0, failed: true, preferredFound: 0, preferredRemoved: 0 };
  }

  let found = 0;
  let removed = 0;
  let failed = false;
  let preferredFound = 0;
  let preferredRemoved = 0;

  for (const match of inspection.matches) {
    found += 1;
    if (match.isPreferred) preferredFound += 1;
    if (match.locked) {
      failed = true;
      continue;
    }
    // R13-P1-02: Always enforce persisted `expectedAdminEntity` across ALL candidates (never omit
    // for non-preferred matches when `adminDir` path was omitted from the registry entry!).
    if (opts?.expectedAdminEntity && !match.adminEntityMatches) {
      if (match.isPreferred) {
        failed = true;
      }
      continue;
    }
    if (opts?.emptyAdminRmdirOnly) {
      // Strictly non-recursive empty-directory recovery ONLY — if new files or a forged `gitdir`
      // appeared since the previous attempt, refuse to fall back into recursive deletion!
      if (!match.isPreferred || !match.emptyVerifiedAdmin) {
        failed = true;
        continue;
      }
      const ok = await removeVerifiedWorktreeAdminDir(
        match.adminDir,
        worktreePath,
        repoCommonDir,
        {
          expectedAdminIdentity: match.identity,
          expectedAdminEntity: opts.expectedAdminEntity,
          allowEmptyAdminWithMatchingEntity: true,
        }
      );
      if (ok) {
        removed += 1;
        preferredRemoved += 1;
      } else {
        failed = true;
      }
      continue;
    }
    if (match.gitdirMissing) {
      if (match.emptyVerifiedAdmin) {
        const ok = await removeVerifiedWorktreeAdminDir(
          match.adminDir,
          worktreePath,
          repoCommonDir,
          {
            expectedAdminIdentity: match.identity,
            expectedAdminEntity: opts?.expectedAdminEntity,
            allowEmptyAdminWithMatchingEntity: true,
          }
        );
        if (ok) {
          removed += 1;
          if (match.isPreferred) preferredRemoved += 1;
        } else {
          failed = true;
        }
        continue;
      }
      if (!match.hasVerifiedOwnerToken) {
        // Partially deleted adminDir without verifiable ownership: fail closed so registry is kept
        failed = true;
        continue;
      }
      const ok = await removeVerifiedWorktreeAdminDir(match.adminDir, worktreePath, repoCommonDir, {
        expectedAdminIdentity: match.identity,
        expectedAdminEntity: opts?.expectedAdminEntity,
        expectedOwnerToken: opts?.expectedOwnerToken,
        allowMissingGitdirWithMatchingToken: true,
      });
      if (ok) {
        removed += 1;
        if (match.isPreferred) preferredRemoved += 1;
      } else {
        failed = true;
      }
      continue;
    }

    const ok = await removeVerifiedWorktreeAdminDir(match.adminDir, worktreePath, repoCommonDir, {
      expectedAdminIdentity: match.identity,
      expectedAdminEntity: opts?.expectedAdminEntity,
      expectedOwnerToken: opts?.expectedOwnerToken,
    });
    if (ok) {
      removed += 1;
      if (match.isPreferred) preferredRemoved += 1;
    } else {
      failed = true;
    }
  }

  return { found, removed, failed, preferredFound, preferredRemoved };
}

/**
 * Shared positive-verification check for a `preferred` stale adminDir match.
 * Explicitly allows the strict non-recursive `emptyVerifiedAdmin` recovery exception
 * (where all files including `codeup-auto-owner` were already unlinked before a final `rmdir`
 * EBUSY, so `tokenMatches` is false while `(dev, ino)` entity, emptiness, and unlocked state
 * all strictly match!).
 */
export function isPreferredAdminMatchVerifiedForCleanup(
  match: StaleAdminDirMatch,
  opts?: { emptyAdminRmdirOnly?: boolean }
): boolean {
  if (!match.isPreferred || match.locked || !match.adminEntityMatches) {
    return false;
  }
  if (opts?.emptyAdminRmdirOnly) {
    return Boolean(match.emptyVerifiedAdmin);
  }
  return Boolean(
    match.emptyVerifiedAdmin ||
      (match.tokenMatches && (!match.gitdirMissing || match.hasVerifiedOwnerToken))
  );
}

/**
 * Verifies a live linked worktree's resolved `preVerifiedAdminDir` against persisted registry
 * proofs (`adminDir`, `adminDirEntity`, `worktreeToken`, and double-empty-fp preferred proof)
 * BEFORE any destructive junction unlink, `node_modules` preclean, or `git worktree remove`.
 */
export function verifyLinkedAdminDirAgainstRegistry(opts: {
  preVerifiedAdminDir: string | null;
  repoCommonDir: string | null | undefined;
  effectiveRepoFp: string;
  recordedAdminDir?: string;
  recordedAdminEntity?: { dev: string; ino: string };
  recordedOwnerToken?: string;
  /** R12-P1-04: Once a registry entry has entered empty-admin non-recursive recovery, NEVER allow normal linked cleanup to bypass it! */
  emptyAdminRmdirOnly?: boolean;
}): { ok: boolean; reason?: string } {
  if (opts.emptyAdminRmdirOnly) {
    return { ok: false, reason: 'empty_admin_rmdir_only_locked' };
  }
  // R13-P0-02: Whenever a registry entry exists without a strong root-commit fingerprint
  // (`!opts.effectiveRepoFp`), ALWAYS require a verifiable `recordedAdminDir` PLUS at least
  // one of `recordedOwnerToken` or `recordedAdminEntity` — omitting all optional fields MUST
  // NEVER bypass proof and authorize deleting a swapped repo's worktree!
  const requiresPreferredProof = !opts.effectiveRepoFp;
  if (
    requiresPreferredProof &&
    (!opts.recordedAdminDir || (!opts.recordedOwnerToken && !opts.recordedAdminEntity))
  ) {
    return { ok: false, reason: 'missing_preferred_proof' };
  }
  // R9-P0-01: `recordedAdminDir` MUST independently trigger path verification even when
  // `effectiveRepoFp` is non-empty and optional `adminDirEntity`/`worktreeToken` were omitted!
  const needsAdminVerification = Boolean(
    requiresPreferredProof ||
      opts.recordedAdminDir ||
      opts.recordedAdminEntity ||
      opts.recordedOwnerToken
  );
  if (!needsAdminVerification) {
    return { ok: true };
  }
  if (!opts.preVerifiedAdminDir || !opts.repoCommonDir) {
    return { ok: false, reason: 'admin_dir_missing' };
  }
  const liveResolved = resolveCanonicalWorktreeAdminDir(
    opts.preVerifiedAdminDir,
    opts.repoCommonDir
  );
  if (!liveResolved || liveResolved.stat.ino === 0n) {
    return { ok: false, reason: 'admin_dir_unverified' };
  }
  if (opts.recordedAdminDir) {
    const recResolved = resolveCanonicalWorktreeAdminDir(
      opts.recordedAdminDir,
      opts.repoCommonDir
    );
    if (
      !recResolved ||
      normalizePathForCompare(recResolved.canonicalAdminDir) !==
        normalizePathForCompare(liveResolved.canonicalAdminDir)
    ) {
      return { ok: false, reason: 'admin_dir_path_mismatch' };
    }
  }
  if (opts.recordedAdminEntity) {
    const parsedRec = parseRecordedDirEntity(opts.recordedAdminEntity);
    if (
      !parsedRec ||
      liveResolved.stat.dev !== parsedRec.dev ||
      liveResolved.stat.ino !== parsedRec.ino
    ) {
      return { ok: false, reason: 'admin_dir_entity_mismatch' };
    }
  }
  if (opts.recordedOwnerToken) {
    const liveToken = readAdminDirOwnerToken(liveResolved.canonicalAdminDir);
    if (!liveToken || liveToken !== opts.recordedOwnerToken) {
      return { ok: false, reason: 'admin_dir_token_mismatch' };
    }
  }
  return { ok: true };
}

/**
 * Shared post-remove metadata finalizer used by BOTH `cleanupWorktree()` and
 * `removeStorageWorktree()` whenever the worktree directory is gone from disk after
 * `git worktree remove` (REGARDLESS of git's exit code or timeout).
 * Guarantees that registry cleanup NEVER proceeds while `adminDir` still remains on disk.
 */
export async function finalizeRemovedWorktreeMetadata(opts: {
  worktreePath: string;
  repoCommonDir: string | null | undefined;
  preVerifiedAdminDir: string | null | undefined;
  adminIdentity?: DirEntityIdentity | null;
  expectedAdminEntity?: { dev: string; ino: string };
  expectedOwnerToken?: string;
  gitRemoveFailed?: boolean;
  removeAdminDirFn?: typeof removeVerifiedWorktreeAdminDir;
}): Promise<{ ok: boolean }> {
  if (probeWorktreePathState(opts.worktreePath) !== 'enoent') {
    return { ok: false };
  }
  const removeAdminExec = opts.removeAdminDirFn || removeVerifiedWorktreeAdminDir;
  if (opts.preVerifiedAdminDir && opts.repoCommonDir) {
    const metaRemoved = await removeAdminExec(
      opts.preVerifiedAdminDir,
      opts.worktreePath,
      opts.repoCommonDir,
      {
        expectedAdminIdentity: opts.adminIdentity,
        expectedAdminEntity: opts.expectedAdminEntity,
        expectedOwnerToken: opts.expectedOwnerToken,
      }
    );
    return { ok: metaRemoved };
  }
  if (opts.repoCommonDir) {
    const res = await removeTargetedStaleAdminDirsForWorktreePath(
      opts.worktreePath,
      opts.repoCommonDir,
      {
        preferredAdminDir: opts.preVerifiedAdminDir || undefined,
        expectedAdminEntity: opts.expectedAdminEntity,
        expectedOwnerToken: opts.expectedOwnerToken,
      }
    );
    return { ok: !res.failed };
  }
  if (opts.gitRemoveFailed) {
    return { ok: false };
  }
  return { ok: true };
}
