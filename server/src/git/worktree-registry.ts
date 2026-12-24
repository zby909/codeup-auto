import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, normalizePathForCompare, WORKTREES_DIR } from '../config.js';
import { isNonSymlinkDirectory } from '../run-assets.js';
import { runGit, writeJsonFileAtomic, type GitCommandResult } from './exec.js';
import { resolveSafeWorktreeCandidatePath } from './worktree-path-guard.js';

export const SKIP_IGNORED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.turbo',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  '.cache',
  '.vite',
  '.vitepress',
  '.__mf__temp',
  'coverage',
  '.history',
  'worktrees',
  '.worktrees',
  'tmp',
  '.tmp',
  '.parcel-cache',
  '.eslintcache',
  '__pycache__',
]);

export function isSkippedIgnoredFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.log') ||
    lower.endsWith('.tsbuildinfo') ||
    /\.timestamp-\d+\.(m|c)?js$/i.test(lower) ||
    lower === '.ds_store' ||
    lower === 'thumbs.db'
  );
}

export interface WorktreeRegistryEntry {
  runId: string;
  repoCommonDir: string;
  branchName?: string;
  worktreeToken?: string;
  workspaceId?: string;
  containerPath?: string;
  linkedNodeModules: string[];
  copiedIgnoredBaseline: Record<string, { size: number; sha256: string }>;
  createdAt: number;
}

const WORKTREE_REGISTRY_FILE = path.join(DATA_DIR, 'worktree-registry.json');

function readWorktreeRegistry(): Record<string, WorktreeRegistryEntry> {
  try {
    if (!fs.existsSync(WORKTREE_REGISTRY_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(WORKTREE_REGISTRY_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, WorktreeRegistryEntry>;
    }
  } catch {
    // ignore corrupt registry
  }
  return {};
}

function sleepSyncBrief(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // ignore
  }
}

function writeWorktreeRegistry(reg: Record<string, WorktreeRegistryEntry>): boolean {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      writeJsonFileAtomic(WORKTREE_REGISTRY_FILE, reg);
      return true;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < 3 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        sleepSyncBrief(30 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  console.warn(
    `[codeup-auto] Failed to persist worktree registry (${WORKTREE_REGISTRY_FILE}):`,
    lastErr instanceof Error ? lastErr.message : String(lastErr)
  );
  return false;
}

export function getWorktreeRegistryEntry(worktreePath: string): WorktreeRegistryEntry | null {
  if (!worktreePath) return null;
  const reg = readWorktreeRegistry();
  return reg[normalizePathForCompare(worktreePath)] || null;
}

export function recordWorktreeRegistryEntry(
  worktreePath: string,
  entry: WorktreeRegistryEntry
): boolean {
  const reg = readWorktreeRegistry();
  reg[normalizePathForCompare(worktreePath)] = entry;
  return writeWorktreeRegistry(reg);
}

export function deleteWorktreeRegistryEntry(worktreePath: string): boolean {
  const reg = readWorktreeRegistry();
  const key = normalizePathForCompare(worktreePath);
  if (reg[key]) {
    delete reg[key];
    return writeWorktreeRegistry(reg);
  }
  return true;
}

export async function hasLocalIgnoredChanges(worktreePath: string): Promise<boolean> {
  const entry = getWorktreeRegistryEntry(worktreePath);
  if (!entry) return false;
  const baselineMap = entry.copiedIgnoredBaseline || {};
  const hasBaseline = (relKey: string): boolean =>
    Object.prototype.hasOwnProperty.call(baselineMap, relKey);
  for (const [relPosix, baseline] of Object.entries(baselineMap)) {
    const full = path.join(worktreePath, relPosix);
    try {
      if (!fs.existsSync(full)) continue;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) return true;
      if (st.size !== baseline.size) return true;
      const curHash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      if (curHash !== baseline.sha256) return true;
    } catch {
      return true;
    }
  }
  // Query ignored entries with `--directory` so giant cache/dependency directories like `node_modules/`
  // are skipped in O(1) instead of walking tens of thousands of files and timing out (>10s).
  // Then inspect any remaining non-cache ignored directories in Node with strict depth/entry bounds.
  const ignoredRes = await runGit(
    worktreePath,
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    10_000
  );
  if (ignoredRes.executionError || ignoredRes.exitCode !== 0) return true;
  const linkedRoots = (entry.linkedNodeModules || [])
    .map((r) => r.replace(/\\/g, '/').replace(/\/+$/, ''))
    .filter(Boolean);
  // Classify recorded `linkedNodeModules` entries strictly by live disk state:
  // - `'active_link'`: path is STILL a real symlink/junction -> safe to skip
  // - `'replaced_non_link'`: path was replaced by an ordinary file OR ordinary directory -> MUST protect
  //   conservatively BEFORE `SKIP_IGNORED_DIR_NAMES` can ignore it!
  // - `'none'`: not a recorded linkedNodeModules path
  const linkedRootStateCache = new Map<string, 'active_link' | 'replaced_non_link'>();
  const getLinkedRootState = (rootRel: string): 'active_link' | 'replaced_non_link' => {
    const cached = linkedRootStateCache.get(rootRel);
    if (cached !== undefined) return cached;
    let state: 'active_link' | 'replaced_non_link' = 'replaced_non_link';
    try {
      state = fs.lstatSync(path.join(worktreePath, rootRel)).isSymbolicLink()
        ? 'active_link'
        : 'replaced_non_link';
    } catch {
      state = 'replaced_non_link';
    }
    linkedRootStateCache.set(rootRel, state);
    return state;
  };
  const classifyLinkedPath = (rel: string): 'none' | 'active_link' | 'replaced_non_link' => {
    for (const rootRel of linkedRoots) {
      if (rel === rootRel || rel.startsWith(`${rootRel}/`)) {
        return getLinkedRootState(rootRel);
      }
    }
    return 'none';
  };
  const hasSkippedDirSegment = (rel: string, isDir: boolean) => {
    const parts = rel.split('/');
    // Only directory segments participate in SKIP_IGNORED_DIR_NAMES; an ordinary file named e.g. `build` or `tmp` MUST NOT be skipped!
    const dirParts = isDir ? parts : parts.slice(0, -1);
    return dirParts.some((p) => SKIP_IGNORED_DIR_NAMES.has(p.toLowerCase()));
  };

  const MAX_IGNORED_WALK_DEPTH = 16;
  const MAX_IGNORED_WALK_ENTRIES = 5_000;
  let walkedEntries = 0;

  const inspectIgnoredDir = (relDir: string, depth: number): boolean => {
    if (depth > MAX_IGNORED_WALK_DEPTH) return true; // fail closed
    const fullDir = path.join(worktreePath, relDir);
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(fullDir, { withFileTypes: true });
    } catch {
      return true; // fail closed
    }
    for (const child of children) {
      walkedEntries += 1;
      if (walkedEntries > MAX_IGNORED_WALK_ENTRIES) return true; // fail closed
      const childRel = `${relDir}/${child.name}`;
      const linkedState = classifyLinkedPath(childRel);
      if (linkedState === 'active_link') continue;
      if (linkedState === 'replaced_non_link') return true;
      if (child.isSymbolicLink()) {
        if (!hasBaseline(childRel)) return true;
        continue;
      }
      if (child.isDirectory()) {
        if (SKIP_IGNORED_DIR_NAMES.has(child.name.toLowerCase())) continue;
        if (inspectIgnoredDir(childRel, depth + 1)) return true;
        continue;
      }
      if (isSkippedIgnoredFile(child.name)) continue;
      if (!hasBaseline(childRel)) return true;
    }
    return false;
  };

  const rawEntries = ignoredRes.stdout.split('\0').filter(Boolean);
  for (const raw of rawEntries) {
    const isDirHint = raw.endsWith('/') || raw.endsWith('\\');
    // Preserve exact Git `-z` filename (do NOT call `.trim()`, which could drop significant leading/trailing spaces)
    const rel = raw.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!rel) continue;
    const linkedState = classifyLinkedPath(rel);
    if (linkedState === 'active_link') continue;
    if (linkedState === 'replaced_non_link') return true;

    let isDir = isDirHint;
    if (!isDir) {
      try {
        const st = fs.lstatSync(path.join(worktreePath, rel));
        isDir = st.isDirectory() && !st.isSymbolicLink();
      } catch {
        return true;
      }
    }

    if (hasSkippedDirSegment(rel, isDir)) continue;

    if (isDir) {
      if (inspectIgnoredDir(rel, 1)) return true;
      continue;
    }
    if (isSkippedIgnoredFile(path.posix.basename(rel))) continue;
    if (hasBaseline(rel)) continue;
    return true;
  }
  return false;
}

/**
 * Unlinks ONLY the exact untracked `node_modules` symlinks/junctions that Codeup Auto itself
 * mounted when creating this worktree — NEVER touches git-tracked symlinks, user symlinks,
 * paths behind intermediate directory junctions, or targets swapped during async Git checks.
 */
export async function unlinkRecordedWorktreeNodeModules(
  worktreePath: string,
  recordedRelPaths: string[],
  expectedRepoLocalPath?: string,
  options?: {
    /** Optional test-only Git runner injection (defaults to `runGit`). */
    runGitFn?: (cwd: string, args: string[], timeoutMs?: number) => Promise<GitCommandResult>;
  }
): Promise<void> {
  if (!expectedRepoLocalPath || !worktreePath || !isNonSymlinkDirectory(worktreePath)) return;
  const gitExec = options?.runGitFn || runGit;
  const verifyLinkOwnedByRepo = (safe: { normRel: string; fullPath: string }): boolean => {
    const st = fs.lstatSync(safe.fullPath);
    if (!st.isSymbolicLink()) return false;
    const expectedTarget = normalizePathForCompare(path.join(expectedRepoLocalPath, safe.normRel));
    let actualTarget = '';
    try {
      actualTarget = normalizePathForCompare(fs.realpathSync(safe.fullPath));
    } catch {
      const rawLink = fs.readlinkSync(safe.fullPath).replace(/^\\\\\?\\/, '');
      actualTarget = normalizePathForCompare(path.resolve(path.dirname(safe.fullPath), rawLink));
    }
    return Boolean(actualTarget && actualTarget === expectedTarget);
  };

  for (const rel of recordedRelPaths) {
    if (!rel) continue;
    const safeBefore = resolveSafeWorktreeCandidatePath(worktreePath, rel);
    if (!safeBefore) continue;
    try {
      if (!verifyLinkOwnedByRepo(safeBefore)) continue; // Preserve link if user replaced target or type
      const tracked = await gitExec(
        worktreePath,
        ['ls-files', '-z', '--', `:(literal)${safeBefore.normRel}`],
        5_000
      );
      // Fail-closed: only unlink when Git succeeds without executionError AND explicitly reports untracked
      if (tracked.executionError || tracked.exitCode !== 0 || tracked.stdout.length > 0) continue;
      // Re-verify ALL intermediate parent dirs, symlink type, and target ownership AFTER awaiting Git
      const safeAfter = resolveSafeWorktreeCandidatePath(worktreePath, safeBefore.normRel);
      if (!safeAfter || !verifyLinkOwnedByRepo(safeAfter)) continue;
      fs.unlinkSync(safeAfter.fullPath);
    } catch {
      // ignore individual unlink errors
    }
  }
}

/**
 * Strictly checks whether a path is a workbench-managed worktree under `.data/worktrees/`.
 * Prevents any cleanup/delete operation from EVER touching the user's real main repository.
 */
export function isWorktreesRootSafeDirectory():
  | { ok: true; rootNorm: string }
  | { ok: false; reason: string } {
  try {
    const resolvedRoot = path.resolve(WORKTREES_DIR);
    const st = fs.lstatSync(resolvedRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: 'worktrees_root_not_directory_or_symlink' };
    }
    return { ok: true, rootNorm: normalizePathForCompare(resolvedRoot) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      reason: code === 'ENOENT' ? 'worktrees_root_missing' : `worktrees_root_lstat_error:${code || err}`,
    };
  }
}

export function isManagedWorktreePath(targetPath: string, repoLocalPath?: string): boolean {
  if (!targetPath) return false;
  const rootCheck = isWorktreesRootSafeDirectory();
  if (!rootCheck.ok) {
    if (rootCheck.reason !== 'worktrees_root_missing') {
      return false;
    }
  }
  const targetNorm = normalizePathForCompare(targetPath);
  const rootNorm = rootCheck.ok ? rootCheck.rootNorm : normalizePathForCompare(WORKTREES_DIR);
  if (repoLocalPath && normalizePathForCompare(repoLocalPath) === targetNorm) {
    return false;
  }
  const rel = path.relative(rootNorm, targetNorm);
  return Boolean(rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel));
}

export const MANAGED_CONTAINER_MARKER_FILE = '.codeup-multi-ws.json';

/**
 * Checks whether `dirPath` is a direct managed multi-workspace container (`ws-*`) under `WORKTREES_DIR`.
 */
export function isManagedContainerPath(dirPath: string): boolean {
  if (!dirPath) return false;
  const rootCheck = isWorktreesRootSafeDirectory();
  if (!rootCheck.ok && rootCheck.reason !== 'worktrees_root_missing') return false;
  const rootNorm = rootCheck.ok ? rootCheck.rootNorm : normalizePathForCompare(WORKTREES_DIR);
  const targetNorm = normalizePathForCompare(dirPath);
  const rel = path.relative(rootNorm, targetNorm);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  // Must be a direct top-level directory named `ws-*`
  if (rel.includes(path.sep) || rel.includes('/')) return false;
  return rel.toLowerCase().startsWith('ws-');
}

export function writeManagedContainerMarker(
  containerPath: string,
  meta: { runId: string; workitemSerial?: string }
): void {
  if (!isManagedContainerPath(containerPath)) return;
  const rootCheck = isWorktreesRootSafeDirectory();
  if (!rootCheck.ok) return;
  const st = fs.lstatSync(containerPath);
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  const markerPath = path.join(containerPath, MANAGED_CONTAINER_MARKER_FILE);
  try {
    const markerSt = fs.lstatSync(markerPath);
    if (markerSt.isSymbolicLink()) return;
  } catch {
    // marker does not exist yet
  }
  const payload = {
    version: 1,
    kind: 'codeup-multi-workspace-container',
    runId: meta.runId,
    workitemSerial: meta.workitemSerial || '',
    createdAt: Date.now(),
  };
  fs.writeFileSync(markerPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export function readManagedContainerMarker(
  containerPath: string
): { runId: string; workitemSerial?: string } | null {
  if (!isManagedContainerPath(containerPath)) return null;
  const rootCheck = isWorktreesRootSafeDirectory();
  if (!rootCheck.ok) return null;
  try {
    const st = fs.lstatSync(containerPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const markerPath = path.join(containerPath, MANAGED_CONTAINER_MARKER_FILE);
    const mst = fs.lstatSync(markerPath);
    if (mst.isSymbolicLink() || !mst.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
    if (
      raw?.version === 1 &&
      raw?.kind === 'codeup-multi-workspace-container' &&
      typeof raw?.runId === 'string' &&
      raw.runId.length > 0
    ) {
      return {
        runId: raw.runId,
        workitemSerial: typeof raw.workitemSerial === 'string' ? raw.workitemSerial : '',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function hasManagedContainerMarker(containerPath: string): boolean {
  return readManagedContainerMarker(containerPath) !== null;
}

/**
 * Safely deletes an EMPTY managed multi-workspace container directory (`ws-*`).
 * NEVER recursively deletes children and NEVER deletes symlinks.
 * Tolerates only our own non-symlink `.codeup-multi-ws.json` marker file when removing an empty container.
 */
export function removeEmptyManagedContainerDir(containerPath: string): boolean {
  if (!isManagedContainerPath(containerPath)) return false;
  const rootCheck = isWorktreesRootSafeDirectory();
  if (!rootCheck.ok) return false;
  try {
    const st = fs.lstatSync(containerPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const entries = fs.readdirSync(containerPath);
    if (entries.length === 1 && entries[0] === MANAGED_CONTAINER_MARKER_FILE) {
      const markerPath = path.join(containerPath, MANAGED_CONTAINER_MARKER_FILE);
      const mst = fs.lstatSync(markerPath);
      if (mst.isSymbolicLink() || !mst.isFile()) return false;
      fs.unlinkSync(markerPath);
    } else if (entries.length > 0) {
      return false;
    }
    fs.rmdirSync(containerPath);
    return true;
  } catch {
    return false;
  }
}
