import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, normalizePathForCompare, WORKTREES_DIR } from '../config.js';
import { runGit, writeJsonFileAtomic } from './exec.js';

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

function writeWorktreeRegistry(reg: Record<string, WorktreeRegistryEntry>): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(WORKTREE_REGISTRY_FILE, JSON.stringify(reg, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

export function getWorktreeRegistryEntry(worktreePath: string): WorktreeRegistryEntry | null {
  if (!worktreePath) return null;
  const reg = readWorktreeRegistry();
  return reg[normalizePathForCompare(worktreePath)] || null;
}

export function recordWorktreeRegistryEntry(worktreePath: string, entry: WorktreeRegistryEntry): void {
  const reg = readWorktreeRegistry();
  reg[normalizePathForCompare(worktreePath)] = entry;
  writeWorktreeRegistry(reg);
}

export function deleteWorktreeRegistryEntry(worktreePath: string): void {
  const reg = readWorktreeRegistry();
  const key = normalizePathForCompare(worktreePath);
  if (reg[key]) {
    delete reg[key];
    writeWorktreeRegistry(reg);
  }
}

export async function hasLocalIgnoredChanges(worktreePath: string): Promise<boolean> {
  const entry = getWorktreeRegistryEntry(worktreePath);
  if (!entry) return false;
  const baselineMap = entry.copiedIgnoredBaseline || {};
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
  // Also detect newly created non-cache local ignored files (including new files placed inside an
  // already-ignored directory like `local/only-here.json`) by omitting `--directory`.
  const ignoredRes = await runGit(
    worktreePath,
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
    10_000
  );
  if (ignoredRes.exitCode !== 0) return true;
  const linkedPrefixes = (entry.linkedNodeModules || []).map((r) => `${r.replace(/\/+$/, '')}/`);
  const linkedSet = new Set(entry.linkedNodeModules || []);
  const entries = ignoredRes.stdout
    .split('\0')
    .map((s) => s.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
    .filter(Boolean);
  for (const rel of entries) {
    if (linkedSet.has(rel) || linkedPrefixes.some((p) => rel.startsWith(p))) continue;
    const parts = rel.split('/');
    if (parts.some((p) => SKIP_IGNORED_DIR_NAMES.has(p.toLowerCase()))) continue;
    if (isSkippedIgnoredFile(path.posix.basename(rel))) continue;
    if (baselineMap[rel]) continue;
    return true;
  }
  return false;
}

/**
 * Unlinks ONLY the exact untracked `node_modules` symlinks/junctions that Codeup Auto itself
 * mounted when creating this worktree — NEVER touches git-tracked symlinks or user symlinks.
 */
export async function unlinkRecordedWorktreeNodeModules(
  worktreePath: string,
  recordedRelPaths: string[],
  expectedRepoLocalPath?: string
): Promise<void> {
  if (!expectedRepoLocalPath) return;
  for (const rel of recordedRelPaths) {
    if (!rel) continue;
    const full = path.join(worktreePath, rel);
    try {
      const st = fs.lstatSync(full);
      if (!st.isSymbolicLink()) continue;
      const expectedTarget = normalizePathForCompare(path.join(expectedRepoLocalPath, rel));
      let actualTarget = '';
      try {
        actualTarget = normalizePathForCompare(fs.realpathSync(full));
      } catch {
        const rawLink = fs.readlinkSync(full).replace(/^\\\\\?\\/, '');
        actualTarget = normalizePathForCompare(path.resolve(path.dirname(full), rawLink));
      }
      if (!actualTarget || actualTarget !== expectedTarget) continue; // Preserve link if user replaced target
      const tracked = await runGit(worktreePath, ['ls-files', '-z', '--', `:(literal)${rel}`], 5_000);
      if (tracked.exitCode !== 0 || tracked.stdout.length > 0) continue; // Fail-closed: only unlink when Git succeeds AND explicitly reports untracked
      fs.unlinkSync(full);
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
