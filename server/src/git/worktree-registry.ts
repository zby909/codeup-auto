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
  worktreePath?: string;
  dirEntity?: { dev: string; ino: string };
  adminDirEntity?: { dev: string; ino: string };
  branchName?: string;
  worktreeToken?: string;
  adminDir?: string;
  /** Persisted across retries (R11-P1-05): once empty-admin non-recursive recovery is entered, subsequent retries MUST NEVER downgrade back into recursive adminDir deletion if new files appear! */
  emptyAdminRmdirOnly?: boolean;
  workspaceId?: string;
  containerPath?: string;
  linkedNodeModules: string[];
  copiedIgnoredBaseline: Record<string, { size: number; sha256: string }>;
  createdAt: number;
}

const WORKTREE_REGISTRY_FILE = path.join(DATA_DIR, 'worktree-registry.json');

export type WorktreeRegistryReadResult =
  | { status: 'missing'; entries: Record<string, WorktreeRegistryEntry> }
  | { status: 'valid'; entries: Record<string, WorktreeRegistryEntry> }
  | { status: 'corrupt'; error: string };

export type WorktreeRegistryLookupResult =
  | { status: 'missing'; entry: null }
  | { status: 'valid'; entry: WorktreeRegistryEntry | null }
  | { status: 'corrupt'; entry: null; error: string };

function validateEntityRecordField(
  fieldName: string,
  val: unknown
): string | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    return `${fieldName} 必须为对象`;
  }
  const obj = val as Record<string, unknown>;
  if (typeof obj.dev !== 'string' || typeof obj.ino !== 'string') {
    return `${fieldName}.dev/ino 必须为字符串`;
  }
  if (!/^-?\d+$/.test(obj.dev) || !/^\d+$/.test(obj.ino)) {
    return `${fieldName}.dev/ino 格式无效`;
  }
  try {
    BigInt(obj.dev);
    const ino = BigInt(obj.ino);
    if (ino <= 0n) {
      return `${fieldName}.ino 必须大于 0`;
    }
  } catch {
    return `${fieldName}.dev/ino 不是合法整数`;
  }
  return null;
}

function validateRegistryEntryShape(key: string, raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return `登记项（${key}）不是合法对象`;
  }
  const obj = raw as Record<string, unknown>;
  // R7-P0-02: Enforce required fields ALWAYS written by `recordWorktreeRegistryEntry` so empty
  // `{}` or truncated entries NEVER pass as `valid` and downgrade ownership / dirEntity checks!
  if (typeof obj.runId !== 'string' || obj.runId.trim().length === 0) {
    return `登记项（${key}）缺少合法的必填字段 runId`;
  }
  if (typeof obj.repoCommonDir !== 'string') {
    return `登记项（${key}）缺少合法的必填字段 repoCommonDir`;
  }
  if (
    !Array.isArray(obj.linkedNodeModules) ||
    obj.linkedNodeModules.some((item) => typeof item !== 'string')
  ) {
    return `登记项（${key}）缺少合法的必填字段 linkedNodeModules`;
  }
  if (
    !obj.copiedIgnoredBaseline ||
    typeof obj.copiedIgnoredBaseline !== 'object' ||
    Array.isArray(obj.copiedIgnoredBaseline)
  ) {
    return `登记项（${key}）缺少合法的必填字段 copiedIgnoredBaseline`;
  }
  for (const [bKey, bVal] of Object.entries(obj.copiedIgnoredBaseline as Record<string, unknown>)) {
    if (!bVal || typeof bVal !== 'object' || Array.isArray(bVal)) {
      return `登记项（${key}）copiedIgnoredBaseline[${bKey}] 结构无效`;
    }
    const bObj = bVal as Record<string, unknown>;
    if (
      typeof bObj.size !== 'number' ||
      !Number.isFinite(bObj.size) ||
      bObj.size < 0 ||
      typeof bObj.sha256 !== 'string'
    ) {
      return `登记项（${key}）copiedIgnoredBaseline[${bKey}] 的 size/sha256 无效`;
    }
  }
  if (typeof obj.createdAt !== 'number' || !Number.isFinite(obj.createdAt) || obj.createdAt <= 0) {
    return `登记项（${key}）缺少合法的必填字段 createdAt`;
  }
  // Optional string fields (preserved for backward compatibility when omitted)
  for (const strKey of [
    'worktreePath',
    'branchName',
    'worktreeToken',
    'adminDir',
    'workspaceId',
    'containerPath',
  ]) {
    if (Object.prototype.hasOwnProperty.call(obj, strKey) && typeof obj[strKey] !== 'string') {
      return `登记项（${key}）字段 ${strKey} 类型无效`;
    }
  }
  // Optional entity fields: truly legacy entries omitting the key remain compatible, while
  // explicit `null` or malformed values fail closed as `corrupt`!
  if (Object.prototype.hasOwnProperty.call(obj, 'dirEntity')) {
    const err = validateEntityRecordField('dirEntity', obj.dirEntity);
    if (err) return `登记项（${key}）${err}`;
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'adminDirEntity')) {
    const err = validateEntityRecordField('adminDirEntity', obj.adminDirEntity);
    if (err) return `登记项（${key}）${err}`;
  }
  if (
    Object.prototype.hasOwnProperty.call(obj, 'emptyAdminRmdirOnly') &&
    typeof obj.emptyAdminRmdirOnly !== 'boolean'
  ) {
    return `登记项（${key}）字段 emptyAdminRmdirOnly 类型无效`;
  }
  return null;
}

/**
 * Strictly reads `worktree-registry.json`, distinguishing:
 * - `missing`: registry file genuinely does not exist (`ENOENT`).
 * - `valid`: registry file is a regular file containing a valid JSON object whose entries all pass
 *   record-level structural validation (legacy entries omitting optional `dirEntity`/`adminDirEntity`
 *   keys remain valid, while explicit `null` or malformed security fields fail closed as `corrupt`!).
 * - `corrupt`: permission error, I/O error, symlink/non-file, invalid JSON, or invalid entry shape.
 * Callers MUST fail closed on `corrupt` and NEVER degrade to legacy unregistered cleanup or overwrite!
 */
export function readWorktreeRegistryState(): WorktreeRegistryReadResult {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(WORKTREE_REGISTRY_FILE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'missing', entries: {} };
    }
    return {
      status: 'corrupt',
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      status: 'corrupt',
      error: 'worktree-registry.json 不是普通文件（可能为目录或符号链接）',
    };
  }
  try {
    const raw = fs.readFileSync(WORKTREE_REGISTRY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'corrupt', error: 'worktree-registry.json 顶层结构不是 JSON 对象' };
    }
    const entriesObj = parsed as Record<string, unknown>;
    for (const [k, v] of Object.entries(entriesObj)) {
      const entryErr = validateRegistryEntryShape(k, v);
      if (entryErr) {
        return { status: 'corrupt', error: entryErr };
      }
    }
    return { status: 'valid', entries: entriesObj as Record<string, WorktreeRegistryEntry> };
  } catch (err) {
    return {
      status: 'corrupt',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function getWorktreeRegistryEntryStrict(worktreePath: string): WorktreeRegistryLookupResult {
  const state = readWorktreeRegistryState();
  if (state.status === 'corrupt') {
    return { status: 'corrupt', entry: null, error: state.error };
  }
  if (state.status === 'missing') {
    return { status: 'missing', entry: null };
  }
  if (!worktreePath) return { status: 'valid', entry: null };
  return {
    status: 'valid',
    entry: state.entries[normalizePathForCompare(worktreePath)] || null,
  };
}

function readWorktreeRegistry(): Record<string, WorktreeRegistryEntry> {
  const state = readWorktreeRegistryState();
  return state.status === 'corrupt' ? {} : state.entries;
}

function sleepSyncBrief(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // ignore
  }
}

let worktreeRegistryWriteHookForTests: (() => void) | null = null;

/** Test-only hook invoked right before atomic persistence of `worktree-registry.json`. */
export function setWorktreeRegistryWriteHookForTests(hook: (() => void) | null): void {
  worktreeRegistryWriteHookForTests = hook;
}

function writeWorktreeRegistry(reg: Record<string, WorktreeRegistryEntry>): boolean {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (worktreeRegistryWriteHookForTests) {
        worktreeRegistryWriteHookForTests();
      }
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

export function listWorktreeRegistryEntries(): Array<{
  worktreePath: string;
  entry: WorktreeRegistryEntry;
}> {
  const state = readWorktreeRegistryState();
  if (state.status === 'corrupt') return [];
  const out: Array<{ worktreePath: string; entry: WorktreeRegistryEntry }> = [];
  for (const [key, entry] of Object.entries(state.entries)) {
    if (!entry || typeof entry !== 'object') continue;
    out.push({
      worktreePath: entry.worktreePath || key,
      entry,
    });
  }
  return out;
}

export function recordWorktreeRegistryEntry(
  worktreePath: string,
  entry: WorktreeRegistryEntry
): boolean {
  const state = readWorktreeRegistryState();
  if (state.status === 'corrupt') {
    console.warn(
      `[codeup-auto] Refusing to overwrite unreadable/corrupt worktree registry (${WORKTREE_REGISTRY_FILE}): ${state.error}`
    );
    return false;
  }
  const reg = { ...state.entries };
  reg[normalizePathForCompare(worktreePath)] = {
    ...entry,
    worktreePath: entry.worktreePath || path.resolve(worktreePath),
  };
  return writeWorktreeRegistry(reg);
}

export function deleteWorktreeRegistryEntry(worktreePath: string): boolean {
  const state = readWorktreeRegistryState();
  if (state.status === 'corrupt') {
    console.warn(
      `[codeup-auto] Refusing to mutate unreadable/corrupt worktree registry (${WORKTREE_REGISTRY_FILE}): ${state.error}`
    );
    return false;
  }
  const reg = { ...state.entries };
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
    /** Authorized worktree root entity identity (`dev`, `ino`) verified before inspecting and right before unlinking each junction. */
    expectedWorktreeIdentity?: { dev: bigint; ino: bigint };
    /** Optional test-only hook invoked right after `git ls-files` and right before `fs.unlinkSync`. */
    beforeLinkUnlink?: (normRel: string) => void | Promise<void>;
  }
): Promise<{ identityMismatch: boolean }> {
  if (!expectedRepoLocalPath || !worktreePath || !isNonSymlinkDirectory(worktreePath)) {
    return { identityMismatch: false };
  }
  const verifyWorktreeRootIdentity = (): boolean => {
    const exp = options?.expectedWorktreeIdentity;
    if (!exp) return true;
    try {
      const target =
        process.platform === 'win32'
          ? path.toNamespacedPath(path.resolve(worktreePath))
          : path.resolve(worktreePath);
      const st = fs.lstatSync(target, { bigint: true });
      return !st.isSymbolicLink() && st.isDirectory() && st.ino !== 0n && st.dev === exp.dev && st.ino === exp.ino;
    } catch {
      return false;
    }
  };
  if (!verifyWorktreeRootIdentity()) {
    return { identityMismatch: true };
  }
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
    if (!verifyWorktreeRootIdentity()) {
      return { identityMismatch: true };
    }
    const safeBefore = resolveSafeWorktreeCandidatePath(worktreePath, rel);
    if (!safeBefore) continue;
    try {
      if (!verifyLinkOwnedByRepo(safeBefore)) continue; // Preserve link if user replaced target or type
      const tracked = await gitExec(
        worktreePath,
        ['ls-files', '-z', '--', `:(literal)${safeBefore.normRel}`],
        5_000
      );
      if (options?.beforeLinkUnlink) {
        await options.beforeLinkUnlink(safeBefore.normRel);
      }
      if (!verifyWorktreeRootIdentity()) {
        return { identityMismatch: true };
      }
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
  return { identityMismatch: false };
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
 * When `options.expectedRunId` is provided and the container marker records a different `runId`,
 * preserves the container and marker cleanly (returns `false`) so another task's container is never deleted!
 */
export function removeEmptyManagedContainerDir(
  containerPath: string,
  options?: { expectedRunId?: string; allowedRunIds?: string[] }
): boolean {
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
      // Marker exists: fail closed if corrupt/unparseable OR if marker.runId disagrees with caller ownership!
      const marker = readManagedContainerMarker(containerPath);
      if (!marker) {
        return false;
      }
      if (options?.expectedRunId && marker.runId && marker.runId !== options.expectedRunId) {
        return false;
      }
      if (
        options?.allowedRunIds &&
        options.allowedRunIds.length > 0 &&
        marker.runId &&
        !options.allowedRunIds.includes(marker.runId)
      ) {
        return false;
      }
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
