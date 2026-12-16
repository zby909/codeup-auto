import crypto from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DATA_DIR,
  PORT,
  RUN_ASSETS_DIR,
  UPLOADS_DIR,
  isHardProtectedBranch,
  isProtectedBranch,
  isReleaseBranch,
  normalizeBranchName,
  normalizePathForCompare,
  WORKTREES_DIR,
  type BranchProtectionRules,
} from '../config.js';
import { listRepos, type RepoRecord, type WorktreeDepsMode } from '../db/index.js';
import { resolveCliSpawnSpec, shouldHideChildWindow } from '../runners/detect.js';
import {
  acquireWorkspaceWriteLock,
  activeRepoMerges,
  hasActiveDirectRunOnPath,
  normalizePhysicalRepoKey,
} from '../runners/runtime-state.js';

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
}

export async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 30_000
): Promise<GitCommandResult> {
  // On Windows, enable core.longpaths=true for all git subcommands so deeply nested
  // paths (e.g. monorepo node_modules/.pnpm/... > 260 chars) never fail with "Filename too long"
  // during `worktree remove`, `worktree add`, `checkout`, `status`, or `clean`.
  const finalArgs =
    process.platform === 'win32' && args.length > 0 && !args[0].startsWith('-')
      ? ['-c', 'core.longpaths=true', ...args]
      : args;
  try {
    const { stdout, stderr } = await execFileAsync('git', finalArgs, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: shouldHideChildWindow(),
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode: 0, timedOut: false };
  } catch (err: unknown) {
    const e = err as {
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      code?: number;
      killed?: boolean;
      message?: string;
    };
    return {
      stdout: e.stdout ? e.stdout.toString() : '',
      stderr: e.stderr ? e.stderr.toString() : e.message || 'git failed',
      exitCode: typeof e.code === 'number' ? e.code : 1,
      timedOut: Boolean(e.killed),
    };
  }
}

function formatGitFailureOutput(res: GitCommandResult, maxChars = 1800): string {
  const parts = [res.stderr.trim(), res.stdout.trim()].filter(Boolean);
  const combined = parts.join('\n').trim();
  if (!combined) return '';
  if (combined.length <= maxChars) return combined;
  return `…（前文已省略）\n${combined.slice(-maxChars)}`;
}

export interface RepoInspection {
  valid: boolean;
  isGitRepo?: boolean;
  error?: string;
  topLevelPath?: string;
  currentBranch?: string;
  branches?: string[];
  remoteUrl?: string;
  hasDevelop?: boolean;
  isDirty?: boolean;
}

function hasAncestorDotGit(dirPath: string): boolean {
  let curr = path.resolve(dirPath);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(curr, '.git'))) return true;
    const parent = path.dirname(curr);
    if (!parent || parent === curr) break;
    curr = parent;
  }
  return false;
}

export async function inspectGitRepo(localPath: string): Promise<RepoInspection> {
  if (!localPath || !fs.existsSync(localPath)) {
    return { valid: false, isGitRepo: false, error: '路径不存在' };
  }
  try {
    if (!fs.statSync(localPath).isDirectory()) {
      return { valid: false, isGitRepo: false, error: '所选路径不是文件夹目录' };
    }
  } catch {
    return { valid: false, isGitRepo: false, error: '无法访问该本地目录' };
  }
  const top = await runGit(localPath, ['rev-parse', '--is-inside-work-tree']);
  if (top.exitCode !== 0 || top.stdout.trim() !== 'true') {
    const errText = `${top.stderr}\n${top.stdout}`.trim();
    const isGenuineNonGit =
      /not a git repository/i.test(errText) && !hasAncestorDotGit(localPath);
    if (isGenuineNonGit) {
      return {
        valid: true,
        isGitRepo: false,
        topLevelPath: path.resolve(localPath),
      };
    }
    if (/dubious ownership/i.test(errText)) {
      return {
        valid: false,
        isGitRepo: false,
        error: `Git 拒绝访问该仓库（safe.directory 所有权校验未通过），请先执行 git config --global --add safe.directory "${path.resolve(localPath)}"`,
      };
    }
    if (/ENOENT|not recognized|command not found/i.test(errText)) {
      return {
        valid: false,
        isGitRepo: false,
        error: '无法调用本机 git 命令，请确认已安装 Git 并加入系统 PATH',
      };
    }
    if (hasAncestorDotGit(localPath)) {
      return {
        valid: false,
        isGitRepo: false,
        error: `检测到 .git 目录，但 Git 仓库探测失败：${errText.slice(0, 200) || '请检查仓库状态'}`,
      };
    }
    return {
      valid: false,
      isGitRepo: false,
      error: `目录 Git 状态探测异常：${errText.slice(0, 200) || `exitCode=${top.exitCode}`}`,
    };
  }

  const [topDirRes, branchRes, listRes, remoteRes, statusRes] = await Promise.all([
    runGit(localPath, ['rev-parse', '--show-toplevel']),
    runGit(localPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(localPath, ['branch', '-a', '--format=%(refname:short)']),
    runGit(localPath, ['remote', 'get-url', 'origin']),
    runGit(localPath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']),
  ]);

  const branches = Array.from(
    new Set(
      listRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.includes('HEAD'))
    )
  );
  const hasDevelop = branches.some((b) => b === 'develop' || b === 'origin/develop');

  return {
    valid: true,
    isGitRepo: true,
    topLevelPath: topDirRes.exitCode === 0 ? path.resolve(topDirRes.stdout.trim()) : path.resolve(localPath),
    currentBranch: branchRes.stdout.trim(),
    branches,
    remoteUrl: remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : '',
    hasDevelop,
    isDirty: statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0,
  };
}

export interface RepoBranchItem {
  name: string;
  hasLocal: boolean;
  hasRemote: boolean;
  isCurrent: boolean;
  isBase: boolean;
  isHardProtected: boolean;
  isReleaseBranch: boolean;
  committerDate: number;
}

export interface RepoBranchListResult {
  isGitRepo?: boolean;
  currentBranch: string;
  baseBranch: string;
  branches: RepoBranchItem[];
  fetchWarning?: string;
}

export function isSafeBranchName(branch: string): boolean {
  if (
    !branch ||
    branch === 'HEAD' ||
    branch === '@' ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.includes('@{')
  ) {
    return false;
  }
  if (/[\s~^:?*[\]\\]/.test(branch)) return false;
  return true;
}

export async function listRepoBranches(
  localPath: string,
  options?: { baseBranch?: string; refreshRemote?: boolean; branchRules?: BranchProtectionRules }
): Promise<RepoBranchListResult> {
  if (!localPath || !fs.existsSync(localPath)) {
    throw new Error('本地仓库路径不存在');
  }
  const baseBranch = normalizeBranchName(options?.baseBranch || 'develop') || 'develop';
  let fetchWarning: string | undefined;

  if (options?.refreshRemote) {
    const fetchRes = await runGit(localPath, ['fetch', '--prune', 'origin'], 20_000);
    if (fetchRes.exitCode !== 0) {
      fetchWarning = `同步远程分支失败（已展示本地缓存分支）：${(fetchRes.stderr || fetchRes.stdout).trim().slice(0, 140)}`;
    }
  }

  const [headRes, localRes, remoteRes] = await Promise.all([
    runGit(localPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(localPath, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)\t%(committerdate:unix)',
      'refs/heads',
    ]),
    runGit(localPath, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)\t%(committerdate:unix)',
      'refs/remotes/origin',
    ]),
  ]);

  const currentBranch = headRes.stdout.trim();
  const map = new Map<string, RepoBranchItem>();

  const upsert = (rawName: string, unixStr: string, source: 'local' | 'remote') => {
    const trimmed = rawName.trim();
    if (!trimmed || trimmed === 'origin' || trimmed === 'origin/HEAD' || trimmed.endsWith('/HEAD')) {
      return;
    }
    const name = source === 'remote' ? trimmed.replace(/^origin\//, '') : trimmed;
    if (!name || name === 'HEAD') return;
    const ts = Number(unixStr) || 0;
    const existing = map.get(name);
    if (existing) {
      if (source === 'local') existing.hasLocal = true;
      else existing.hasRemote = true;
      if (ts > existing.committerDate) existing.committerDate = ts;
    } else {
      map.set(name, {
        name,
        hasLocal: source === 'local',
        hasRemote: source === 'remote',
        isCurrent: name === currentBranch,
        isBase: name === baseBranch,
        isHardProtected: isHardProtectedBranch(name, options?.branchRules),
        isReleaseBranch: isReleaseBranch(name, options?.branchRules),
        committerDate: ts,
      });
    }
  };

  for (const line of localRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ref, ts] = line.split('\t');
    upsert(ref || '', ts || '0', 'local');
  }
  for (const line of remoteRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ref, ts] = line.split('\t');
    upsert(ref || '', ts || '0', 'remote');
  }

  const getRank = (item: RepoBranchItem): number => {
    if (item.isBase) return 0;
    if (item.isHardProtected) return 3;
    if (/^(ai|agents)\//i.test(item.name)) return 2;
    return 1;
  };

  const branches = Array.from(map.values()).sort((a, b) => {
    const ra = getRank(a);
    const rb = getRank(b);
    if (ra !== rb) return ra - rb;
    return b.committerDate - a.committerDate || a.name.localeCompare(b.name);
  });

  return {
    currentBranch,
    baseBranch,
    branches,
    fetchWarning,
  };
}

function slugifyBranchPart(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  return cleaned || 'task';
}

const SKIP_IGNORED_DIR_NAMES = new Set([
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

function isSkippedIgnoredFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.log') ||
    lower.endsWith('.tsbuildinfo') ||
    /\.timestamp-\d+\.(m|c)?js$/i.test(lower) ||
    lower === '.ds_store' ||
    lower === 'thumbs.db'
  );
}

interface CopyBudget {
  filesCopied: number;
  bytesCopied: number;
  skippedCount: number;
  maxFiles: number;
  maxTotalBytes: number;
  maxSingleFileBytes: number;
  topCopiedNames: Set<string>;
}

function copyIgnoredFileSafe(
  srcFile: string,
  dstFile: string,
  displayLabel: string,
  budget: CopyBudget
): boolean {
  if (fs.existsSync(dstFile)) return false;
  if (budget.filesCopied >= budget.maxFiles || budget.bytesCopied >= budget.maxTotalBytes) {
    budget.skippedCount++;
    return false;
  }
  try {
    const stat = fs.lstatSync(srcFile);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (stat.size > budget.maxSingleFileBytes || budget.bytesCopied + stat.size > budget.maxTotalBytes) {
      budget.skippedCount++;
      return false;
    }
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
    budget.filesCopied++;
    budget.bytesCopied += stat.size;
    budget.topCopiedNames.add(displayLabel);
    return true;
  } catch {
    return false;
  }
}

export async function hasDirtyWorktree(worktreePath: string): Promise<boolean> {
  if (!worktreePath || !fs.existsSync(worktreePath)) return false;
  // Pass --untracked-files=all and --ignore-submodules=none so local git config
  // (e.g. status.showUntrackedFiles=no) can never hide uncommitted new files.
  const res = await runGit(
    worktreePath,
    ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'],
    10_000
  );
  if (res.exitCode !== 0) return true;
  return res.stdout.trim().length > 0;
}

export async function getGitCommonDir(dirPath: string): Promise<string> {
  if (!dirPath || !fs.existsSync(dirPath)) return '';
  const res = await runGit(dirPath, ['rev-parse', '--git-common-dir'], 8_000);
  if (res.exitCode !== 0 || !res.stdout.trim()) return '';
  const raw = res.stdout.trim();
  const abs = path.isAbsolute(raw) ? raw : path.resolve(dirPath, raw);
  return normalizePathForCompare(abs);
}

/**
 * Returns a stable repository identity fingerprint combining canonical git-common-dir
 * with the repository's root commit SHA(s), so replacing a directory with an unrelated
 * clone at the exact same path is still detected as a different repository.
 */
export async function getRepoIdentityFingerprint(dirPath: string): Promise<string> {
  const commonDir = await getGitCommonDir(dirPath);
  if (!commonDir) return '';
  const [rootsRes, originRes] = await Promise.all([
    runGit(dirPath, ['rev-list', '--max-parents=0', 'HEAD'], 8_000),
    runGit(dirPath, ['remote', 'get-url', 'origin'], 8_000),
  ]);
  const roots =
    rootsRes.exitCode === 0
      ? rootsRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .sort()
          .join(',')
      : '';
  const originUrl = originRes.exitCode === 0 ? originRes.stdout.trim().toLowerCase() : 'local';
  return `${commonDir}|${roots || 'unborn'}|${originUrl || 'local'}`;
}

function resolveWorktreeGitAdminDir(worktreePath: string): string {
  try {
    const dotGit = path.join(worktreePath, '.git');
    const st = fs.lstatSync(dotGit);
    if (!st.isFile() || st.isSymbolicLink()) return '';
    const line = fs.readFileSync(dotGit, 'utf8').trim();
    const m = line.match(/^gitdir:\s*(.+)$/i);
    if (!m || !m[1]) return '';
    const raw = m[1].trim();
    const abs = path.isAbsolute(raw) ? raw : path.resolve(worktreePath, raw);
    return fs.existsSync(abs) ? abs : '';
  } catch {
    return '';
  }
}

const WORKTREE_OWNER_TOKEN_FILENAME = 'codeup-auto-owner';

function writeWorktreeOwnerToken(worktreePath: string, token: string): boolean {
  const adminDir = resolveWorktreeGitAdminDir(worktreePath);
  if (!adminDir) return false;
  try {
    fs.writeFileSync(path.join(adminDir, WORKTREE_OWNER_TOKEN_FILENAME), token, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function readWorktreeOwnerToken(worktreePath: string): string {
  const adminDir = resolveWorktreeGitAdminDir(worktreePath);
  if (!adminDir) return '';
  try {
    const tokenFile = path.join(adminDir, WORKTREE_OWNER_TOKEN_FILENAME);
    if (!fs.existsSync(tokenFile)) return '';
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Verifies via `git worktree list --porcelain` that `worktreePath` is strictly registered
 * as a LINKED worktree (never the main working tree at entry 0) of `repoLocalPath`.
 */
export async function isRegisteredWorktreeOfRepo(
  repoLocalPath: string,
  worktreePath: string
): Promise<boolean> {
  if (!repoLocalPath || !worktreePath) return false;
  if (!fs.existsSync(repoLocalPath) || !fs.existsSync(worktreePath)) return false;
  const listRes = await runGit(repoLocalPath, ['worktree', 'list', '--porcelain'], 10_000);
  if (listRes.exitCode !== 0) return false;
  const targetNorm = normalizePathForCompare(worktreePath);
  const worktreeEntries: string[] = [];
  for (const line of listRes.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      const p = line.slice('worktree '.length).trim();
      if (p) worktreeEntries.push(normalizePathForCompare(p));
    }
  }
  // Index 0 is always the main working tree — ONLY allow linked worktrees (index >= 1)
  return worktreeEntries.slice(1).includes(targetNorm);
}

/**
 * Classifies the `.git` entry of a candidate managed worktree directory.
 * - `linked`: regular `.git` file starting with `gitdir:` (normal git worktree)
 * - `standalone_dir`: `.git` is a directory (independent git repository — NEVER delete!)
 * - `missing`: no `.git` entry exists (e.g. broken/half-cleaned orphan directory)
 * - `invalid`: top-level symlink, non-directory, symlinked `.git`, or malformed `.git`
 */
export function inspectWorktreeDotGit(
  dirPath: string
): 'linked' | 'standalone_dir' | 'missing' | 'invalid' {
  if (!dirPath) return 'invalid';
  try {
    const dirStat = fs.lstatSync(dirPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 'invalid';
  } catch {
    return 'invalid';
  }
  const dotGit = path.join(dirPath, '.git');
  let gitStat: fs.Stats;
  try {
    gitStat = fs.lstatSync(dotGit);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' ? 'missing' : 'invalid';
  }
  if (gitStat.isDirectory()) return 'standalone_dir';
  if (gitStat.isSymbolicLink() || !gitStat.isFile()) return 'invalid';
  try {
    const header = fs.readFileSync(dotGit, 'utf8').trim();
    return header.toLowerCase().startsWith('gitdir:') ? 'linked' : 'invalid';
  } catch {
    return 'invalid';
  }
}

/**
 * Strictly verifies that a directory is a git linked worktree (its `.git` entry is a
 * regular file containing `gitdir: ...`, never a standalone repository `.git/` directory
 * or a top-level symlink).
 */
export function isLinkedWorktreeDir(dirPath: string): boolean {
  return inspectWorktreeDotGit(dirPath) === 'linked';
}

export async function assertWorktreeBranchMatch(
  worktreePath: string,
  expectedBranch: string,
  opts: {
    requireWritable: boolean;
    actionLabel: string;
    branchRules?: BranchProtectionRules;
    expectedRepoIdentity?: string;
  }
): Promise<{ currentBranch: string; branchMismatchWarning?: string }> {
  const insp = await inspectGitRepo(worktreePath);
  if (!insp.valid) {
    throw new Error(`工作目录仓库不可用：${insp.error}`);
  }
  if (!insp.isGitRepo) {
    throw new Error(`硬护栏拦截：工作目录已不是有效的 Git 仓库，禁止${opts.actionLabel}！`);
  }
  if (opts.requireWritable && opts.expectedRepoIdentity) {
    const [actualIdentity, actualCommonDir] = await Promise.all([
      getRepoIdentityFingerprint(worktreePath),
      getGitCommonDir(worktreePath),
    ]);
    const matches =
      actualIdentity === opts.expectedRepoIdentity ||
      (actualCommonDir !== '' && actualCommonDir === opts.expectedRepoIdentity);
    if (!actualIdentity || !matches) {
      throw Object.assign(
        new Error(
          `硬护栏拦截：当前工作目录对应的 Git 仓库身份指纹与任务记录不一致（可能原目录已被替换为其他仓库），已阻止${opts.actionLabel}！`
        ),
        { status: 409 }
      );
    }
  }
  const currentBranch = (insp.currentBranch || '').trim();
  const normalizedExpected = normalizeBranchName(expectedBranch);

  if (opts.requireWritable) {
    if (!currentBranch || currentBranch === 'HEAD') {
      throw new Error(`硬护栏拦截：工作目录当前处于游离 HEAD 状态，禁止${opts.actionLabel}！`);
    }
    if (isProtectedBranch(currentBranch, opts.branchRules)) {
      throw new Error(
        `硬护栏拦截：工作目录当前位于受保护分支 "${currentBranch}"，禁止${opts.actionLabel}！请先切回开发分支。`
      );
    }
    if (normalizedExpected && currentBranch !== normalizedExpected) {
      throw new Error(
        `硬护栏拦截：工作目录当前已切到分支 "${currentBranch}"，与任务绑定分支 "${normalizedExpected}" 不一致，已阻止${opts.actionLabel}！请先切回 "${normalizedExpected}" 后再继续。`
      );
    }
  } else if (normalizedExpected && currentBranch && currentBranch !== normalizedExpected) {
    return {
      currentBranch,
      branchMismatchWarning: `注意：工作目录当前检出分支为 "${currentBranch}"（与任务绑定分支 "${normalizedExpected}" 不一致）；本次为只读操作，任务绑定分支仍保持为 "${normalizedExpected}"。`,
    };
  }
  return { currentBranch };
}

function filterPathsIgnoredInWorktree(
  worktreePath: string,
  relPosixPaths: string[]
): Promise<Set<string>> {
  if (relPosixPaths.length === 0) return Promise.resolve(new Set());
  return new Promise((resolve) => {
    const child = spawn('git', ['check-ignore', '--stdin', '-z'], {
      cwd: worktreePath,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (set: Set<string>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(set);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(new Set());
    }, 15_000);

    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.on('error', () => finish(new Set()));
    child.on('close', (code) => {
      // git check-ignore exits 0 when >=1 path is ignored, 1 when none are ignored, 128 on error
      if (code !== 0 && code !== 1) {
        finish(new Set());
        return;
      }
      const out = Buffer.concat(chunks).toString('utf8');
      const ignored = new Set<string>();
      for (const raw of out.split('\0')) {
        const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
        if (norm) ignored.add(norm);
      }
      finish(ignored);
    });
    child.stdin.on('error', () => {
      // ignore EPIPE
    });
    child.stdin.write(`${relPosixPaths.join('\0')}\0`, 'utf8');
    child.stdin.end();
  });
}

interface CopyCandidate {
  srcFile: string;
  dstFile: string;
  relPosix: string;
  displayLabel: string;
}

function collectIgnoredDirCandidates(
  srcDir: string,
  dstDir: string,
  relDirPosix: string,
  displayLabel: string,
  out: CopyCandidate[],
  maxCandidates: number,
  depth = 0
): void {
  if (depth > 8 || out.length >= maxCandidates) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= maxCandidates) break;
    if (ent.isSymbolicLink()) continue;
    const srcChild = path.join(srcDir, ent.name);
    const dstChild = path.join(dstDir, ent.name);
    const childRelPosix = relDirPosix ? `${relDirPosix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (SKIP_IGNORED_DIR_NAMES.has(ent.name)) continue;
      collectIgnoredDirCandidates(
        srcChild,
        dstChild,
        childRelPosix,
        displayLabel,
        out,
        maxCandidates,
        depth + 1
      );
    } else if (ent.isFile()) {
      if (isSkippedIgnoredFile(ent.name)) continue;
      out.push({ srcFile: srcChild, dstFile: dstChild, relPosix: childRelPosix, displayLabel });
    }
  }
}

async function syncGitIgnoredToWorktree(
  repoLocalPath: string,
  worktreePath: string,
  options?: { linkNodeModules?: boolean }
): Promise<{
  note: string;
  linkedNodeModules: string[];
  copiedIgnoredBaseline: Record<string, { size: number; sha256: string }>;
}> {
  const linkNodeModules = options?.linkNodeModules !== false;
  const res = await runGit(
    repoLocalPath,
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    15_000
  );
  const rawEntries =
    res.exitCode === 0
      ? res.stdout
          .split('\0')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  const nodeModulesRelPaths = new Set<string>();
  const nonNmEntries: string[] = [];

  for (const rel of rawEntries) {
    const clean = rel.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) continue;
    const base = path.posix.basename(clean);
    if (base === 'node_modules') {
      nodeModulesRelPaths.add(clean);
    } else {
      nonNmEntries.push(rel);
    }
  }
  // Always ensure root node_modules is considered even if git ls-files missed it
  if (fs.existsSync(path.join(repoLocalPath, 'node_modules'))) {
    nodeModulesRelPaths.add('node_modules');
  }

  // 1. Collect non-cache git-ignored candidates and verify each is ALSO ignored on the target branch
  //    (prevents copying .env/local secrets into a worktree whose .gitignore does not ignore them!)
  const candidates: CopyCandidate[] = [];
  const MAX_CANDIDATES = 1200;

  for (const rel of nonNmEntries) {
    if (candidates.length >= MAX_CANDIDATES) break;
    const isDirHint = rel.endsWith('/');
    const clean = rel.replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = clean.split('/');
    if (parts.some((p) => SKIP_IGNORED_DIR_NAMES.has(p))) continue;

    const src = path.join(repoLocalPath, clean);
    const dst = path.join(worktreePath, clean);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(src);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;

    if (stat.isDirectory() || isDirHint) {
      collectIgnoredDirCandidates(src, dst, clean, `${clean}/`, candidates, MAX_CANDIDATES);
    } else if (stat.isFile()) {
      if (isSkippedIgnoredFile(path.posix.basename(clean))) continue;
      // Only copy nested ignored files if their parent directory exists in the worktree (or is root)
      const parentDir = path.dirname(dst);
      if (fs.existsSync(parentDir)) {
        candidates.push({ srcFile: src, dstFile: dst, relPosix: clean, displayLabel: clean });
      }
    }
  }

  const ignoredInTarget = await filterPathsIgnoredInWorktree(
    worktreePath,
    candidates.map((c) => c.relPosix)
  );

  const budget: CopyBudget = {
    filesCopied: 0,
    bytesCopied: 0,
    skippedCount: 0,
    maxFiles: 600,
    maxTotalBytes: 80 * 1024 * 1024,
    maxSingleFileBytes: 20 * 1024 * 1024,
    topCopiedNames: new Set<string>(),
  };

  let skippedUnignoredCount = 0;
  const copiedIgnoredBaseline: Record<string, { size: number; sha256: string }> = {};
  for (const cand of candidates) {
    if (!ignoredInTarget.has(cand.relPosix)) {
      skippedUnignoredCount++;
      continue;
    }
    if (copyIgnoredFileSafe(cand.srcFile, cand.dstFile, cand.displayLabel, budget)) {
      try {
        const st = fs.statSync(cand.dstFile);
        // Hash ALL copied ignored files (maxSingleFileBytes is already capped at 20 MiB)
        // so equal-length local edits are always detected by batch cleanup.
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(cand.dstFile)).digest('hex');
        copiedIgnoredBaseline[cand.relPosix] = { size: st.size, sha256 };
      } catch {
        // ignore baseline read failure
      }
    }
  }

  // 2. Link all **/node_modules via zero-copy NTFS junctions ONLY when enabled AND target branch ignores them
  const linkedNodeModulesPaths: string[] = [];
  let skippedUnignoredNm = 0;
  if (linkNodeModules) {
    const sortedNm = Array.from(nodeModulesRelPaths).sort((a, b) => a.length - b.length);
    const nmProbePaths = sortedNm.map((rel) => `${rel}/__codeup_ignore_probe__`);
    const ignoredNmProbes = await filterPathsIgnoredInWorktree(worktreePath, nmProbePaths);

    for (let i = 0; i < sortedNm.length; i++) {
      const rel = sortedNm[i];
      if (!ignoredNmProbes.has(nmProbePaths[i])) {
        skippedUnignoredNm++;
        continue;
      }
      const src = path.join(repoLocalPath, rel);
      const dst = path.join(worktreePath, rel);
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      if (!fs.existsSync(path.dirname(dst))) continue;
      let createdLink = false;
      try {
        const stat = fs.lstatSync(src);
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
        createdLink = true;
      } catch {
        continue;
      }
      if (createdLink) {
        // Verify the actual created symlink/junction path itself is ignored by target branch;
        // if Git reports it as untracked, unlink it immediately and fail closed if unlink fails.
        const linkStatus = await runGit(
          worktreePath,
          ['status', '--porcelain', '--untracked-files=all', '--', `:(literal)${rel}`],
          6_000
        );
        if (linkStatus.exitCode !== 0 || linkStatus.stdout.trim().length > 0) {
          try {
            fs.unlinkSync(dst);
          } catch (unlinkErr) {
            throw new Error(
              `目标分支未忽略 ${rel} 符号链接且撤下失败，已中止 Worktree 创建以防后续误提交：${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`
            );
          }
          skippedUnignoredNm++;
          continue;
        }
        linkedNodeModulesPaths.push(rel);
      }
    }
  }

  const notes: string[] = [];
  if (linkedNodeModulesPaths.length > 0) {
    notes.push(`已秒级挂载 ${linkedNodeModulesPaths.length} 处 node_modules`);
  }
  if (skippedUnignoredNm > 0) {
    notes.push(`跳过 ${skippedUnignoredNm} 处目标分支未忽略的 node_modules`);
  }
  if (budget.filesCopied > 0) {
    const sample = Array.from(budget.topCopiedNames).slice(0, 6);
    const more = budget.topCopiedNames.size > sample.length ? ` 等 ${budget.filesCopied} 个忽略文件` : `（共 ${budget.filesCopied} 个文件）`;
    notes.push(`已同步 Git 忽略项: ${sample.join(', ')}${more}`);
  }
  if (budget.skippedCount > 0) {
    notes.push(`跳过 ${budget.skippedCount} 个超大忽略文件`);
  }
  if (skippedUnignoredCount > 0) {
    notes.push(`跳过 ${skippedUnignoredCount} 个目标分支未忽略的本地文件`);
  }
  return {
    note: notes.join(' · '),
    linkedNodeModules: linkedNodeModulesPaths,
    copiedIgnoredBaseline,
  };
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

function recordWorktreeRegistryEntry(worktreePath: string, entry: WorktreeRegistryEntry): void {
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

export type NodePackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

export interface WorktreeDepsDetection {
  hasPackageJson: boolean;
  packageManager: NodePackageManager | null;
  hasLockfile: boolean;
  hasModuleFederation: boolean;
  hasViteOrBundler: boolean;
  isWorkspace: boolean;
  reason: string;
}

const MF_PKG_RE = /^@module-federation\/|vite-plugin-federation|@originjs\/vite-plugin-federation/i;
const VITE_BUNDLER_PKGS = new Set([
  'vite',
  'vitest',
  'nuxt',
  'next',
  '@vitejs/plugin-vue',
  '@vitejs/plugin-react',
  '@vitejs/plugin-react-swc',
]);
const VITE_CONFIG_FILES = [
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mts',
  'vite.config.mjs',
  'vite.config.cts',
  'vite.config.cjs',
];

function readPkgJsonSafe(pkgPath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(pkgPath)) return null;
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function hasViteConfigInDir(dirPath: string): boolean {
  return VITE_CONFIG_FILES.some((name) => fs.existsSync(path.join(dirPath, name)));
}

export function detectWorktreeProjectDeps(dirPath: string): WorktreeDepsDetection {
  const rootPkgPath = path.join(dirPath, 'package.json');
  const rootPkg = readPkgJsonSafe(rootPkgPath);
  if (!rootPkg) {
    return {
      hasPackageJson: false,
      packageManager: null,
      hasLockfile: false,
      hasModuleFederation: false,
      hasViteOrBundler: false,
      isWorkspace: false,
      reason: '',
    };
  }

  let packageManager: NodePackageManager | null = null;
  let hasLockfile = false;
  if (fs.existsSync(path.join(dirPath, 'pnpm-lock.yaml'))) {
    packageManager = 'pnpm';
    hasLockfile = true;
  } else if (fs.existsSync(path.join(dirPath, 'yarn.lock'))) {
    packageManager = 'yarn';
    hasLockfile = true;
  } else if (
    fs.existsSync(path.join(dirPath, 'bun.lock')) ||
    fs.existsSync(path.join(dirPath, 'bun.lockb'))
  ) {
    packageManager = 'bun';
    hasLockfile = true;
  } else if (
    fs.existsSync(path.join(dirPath, 'package-lock.json')) ||
    fs.existsSync(path.join(dirPath, 'npm-shrinkwrap.json'))
  ) {
    packageManager = 'npm';
    hasLockfile = true;
  } else {
    const pmField = typeof rootPkg.packageManager === 'string' ? rootPkg.packageManager.toLowerCase() : '';
    if (pmField.startsWith('pnpm')) packageManager = 'pnpm';
    else if (pmField.startsWith('yarn')) packageManager = 'yarn';
    else if (pmField.startsWith('bun')) packageManager = 'bun';
    else if (fs.existsSync(path.join(dirPath, 'pnpm-workspace.yaml'))) packageManager = 'pnpm';
    else packageManager = 'npm';
  }

  const isWorkspace = Boolean(
    fs.existsSync(path.join(dirPath, 'pnpm-workspace.yaml')) ||
      Array.isArray(rootPkg.workspaces) ||
      (rootPkg.workspaces && typeof rootPkg.workspaces === 'object')
  );

  let hasModuleFederation = false;
  let hasViteOrBundler = hasViteConfigInDir(dirPath);

  const inspectPkg = (pkg: Record<string, unknown> | null) => {
    if (!pkg) return;
    for (const sec of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
      const bag = pkg[sec];
      if (!bag || typeof bag !== 'object') continue;
      for (const depName of Object.keys(bag as Record<string, unknown>)) {
        if (MF_PKG_RE.test(depName)) hasModuleFederation = true;
        if (VITE_BUNDLER_PKGS.has(depName.toLowerCase())) hasViteOrBundler = true;
      }
    }
  };

  inspectPkg(rootPkg);

  // Inspect common workspace / monorepo child folders (bounded, shallow, <2ms)
  const candidateDirs: string[] = [];
  for (const single of ['web', 'client', 'frontend', 'app']) {
    const sub = path.join(dirPath, single);
    if (fs.existsSync(sub)) candidateDirs.push(sub);
  }
  for (const container of ['apps', 'packages']) {
    const base = path.join(dirPath, container);
    if (!fs.existsSync(base)) continue;
    try {
      const entries = fs.readdirSync(base, { withFileTypes: true });
      for (const ent of entries) {
        if (candidateDirs.length >= 24) break;
        if (ent.isDirectory() && !ent.isSymbolicLink() && !ent.name.startsWith('.')) {
          candidateDirs.push(path.join(base, ent.name));
        }
      }
    } catch {
      // ignore unreadable workspace dir
    }
  }
  for (const subDir of candidateDirs) {
    if (hasModuleFederation && hasViteOrBundler) break;
    if (!hasViteOrBundler && hasViteConfigInDir(subDir)) hasViteOrBundler = true;
    inspectPkg(readPkgJsonSafe(path.join(subDir, 'package.json')));
  }

  const reasons: string[] = [];
  if (hasModuleFederation) reasons.push('Module Federation');
  if (hasViteOrBundler) reasons.push('Vite / 前端构建');
  if (isWorkspace && reasons.length === 0) reasons.push('Monorepo Workspace');

  return {
    hasPackageJson: true,
    packageManager,
    hasLockfile,
    hasModuleFederation,
    hasViteOrBundler,
    isWorkspace,
    reason: reasons.join(' + '),
  };
}

export function resolveEffectiveWorktreeDepsMode(
  repoMode: WorktreeDepsMode | undefined,
  dirPath: string,
  opts?: { hasBinary?: (pm: NodePackageManager) => boolean }
): {
  effectiveMode: 'install' | 'link' | 'none';
  detection: WorktreeDepsDetection;
  autoReason?: string;
} {
  const mode: WorktreeDepsMode =
    repoMode === 'install' || repoMode === 'link' || repoMode === 'none' ? repoMode : 'auto';
  const detection = detectWorktreeProjectDeps(dirPath);
  const hasBinary = opts?.hasBinary ?? ((pm: NodePackageManager) => Boolean(resolveCliSpawnSpec(pm)));

  if (mode === 'none') {
    return { effectiveMode: 'none', detection, autoReason: '仓库配置为不自动挂载或安装依赖' };
  }
  if (mode === 'link') {
    return { effectiveMode: 'link', detection };
  }
  if (mode === 'install') {
    if (!detection.hasPackageJson) {
      return {
        effectiveMode: 'none',
        detection,
        autoReason: '未检测到 package.json，跳过依赖安装',
      };
    }
    return { effectiveMode: 'install', detection, autoReason: '仓库已配置为独立安装依赖' };
  }

  // mode === 'auto'
  if (!detection.hasPackageJson || !detection.packageManager) {
    return { effectiveMode: 'link', detection };
  }
  if (detection.hasModuleFederation && hasBinary(detection.packageManager)) {
    return {
      effectiveMode: 'install',
      detection,
      autoReason: `检测到 Module Federation (${detection.packageManager})，自动独立安装依赖以避免目录联接路径拦截`,
    };
  }
  if (
    (detection.packageManager === 'pnpm' || detection.packageManager === 'bun') &&
    (detection.hasViteOrBundler || detection.isWorkspace) &&
    hasBinary(detection.packageManager)
  ) {
    return {
      effectiveMode: 'install',
      detection,
      autoReason: `检测到 ${detection.reason || '前端工程'} (${detection.packageManager})，自动独立安装隔离依赖（硬链接缓存）`,
    };
  }
  return { effectiveMode: 'link', detection };
}

export interface InstallWorktreeDepsResult {
  ok: boolean;
  skipped?: boolean;
  aborted?: boolean;
  commandLabel: string;
  durationMs: number;
  note: string;
  warning?: string;
}

export async function installWorktreeDependencies(
  worktreePath: string,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<InstallWorktreeDepsResult> {
  const detection = detectWorktreeProjectDeps(worktreePath);
  if (!detection.hasPackageJson || !detection.packageManager) {
    return {
      ok: true,
      skipped: true,
      commandLabel: '',
      durationMs: 0,
      note: '未检测到 package.json，跳过依赖安装',
    };
  }
  const pm = detection.packageManager;
  const spec = resolveCliSpawnSpec(pm);
  if (!spec) {
    return {
      ok: false,
      commandLabel: pm,
      durationMs: 0,
      note: '',
      warning: `本机未找到 ${pm} 命令，已跳过独立依赖安装（可在工作目录手动安装）`,
    };
  }

  const args =
    pm === 'pnpm'
      ? detection.hasLockfile
        ? ['install', '--frozen-lockfile', '--prefer-offline']
        : ['install', '--prefer-offline']
      : pm === 'yarn'
        ? detection.hasLockfile
          ? ['install', '--frozen-lockfile', '--prefer-offline']
          : ['install', '--prefer-offline']
        : pm === 'bun'
          ? detection.hasLockfile
            ? ['install', '--frozen-lockfile']
            : ['install']
          : detection.hasLockfile
            ? ['ci', '--prefer-offline']
            : ['install', '--prefer-offline'];
  const commandLabel = `${pm} ${args.join(' ')}`;

  if (options?.signal?.aborted) {
    return {
      ok: false,
      aborted: true,
      commandLabel,
      durationMs: 0,
      note: '',
      warning: '依赖安装已中止',
    };
  }

  const started = Date.now();
  const timeoutMs = options?.timeoutMs ?? 180_000;
  return new Promise<InstallWorktreeDepsResult>((resolve) => {
    const isPosix = process.platform !== 'win32';
    const child = spawn(spec.command, [...spec.prefixArgs, ...args], {
      cwd: worktreePath,
      shell: spec.shell,
      detached: isPosix,
      windowsHide: shouldHideChildWindow(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: 'true' },
    });

    let output = '';
    const cap = 40_000;
    const append = (chunk: string) => {
      if (output.length < cap) output += chunk.slice(0, cap - output.length);
    };
    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', append);

    let settled = false;
    let aborted = false;
    let timedOut = false;

    const killTree = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.on('error', () => {});
        } else if (isPosix && child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // ignore kill error
      }
    };

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
      const durationMs = Date.now() - started;
      if (aborted) {
        resolve({
          ok: false,
          aborted: true,
          commandLabel,
          durationMs,
          note: '',
          warning: '依赖安装已中止',
        });
        return;
      }
      if (code === 0) {
        resolve({
          ok: true,
          commandLabel,
          durationMs,
          note: `已独立安装隔离依赖（${pm}，${(durationMs / 1000).toFixed(1)}s）`,
        });
        return;
      }
      const tail = output
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-4)
        .join(' | ')
        .slice(0, 260);
      resolve({
        ok: false,
        commandLabel,
        durationMs,
        note: '',
        warning: timedOut
          ? `独立依赖安装超时（>${Math.round(timeoutMs / 1000)}s）：${commandLabel}`
          : `独立依赖安装失败（${commandLabel}，退出码 ${code}）${tail ? `：${tail}` : ''}`,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      setTimeout(() => finish(124), 2_000);
    }, timeoutMs);

    child.on('error', (err) => {
      output += err.message;
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });
  });
}

export function findLinkedNodeModulesInWorktree(worktreePath: string): string[] {
  if (!worktreePath || !fs.existsSync(worktreePath)) return [];
  const candidates = new Set<string>();
  const entry = getWorktreeRegistryEntry(worktreePath);
  for (const rel of entry?.linkedNodeModules || []) {
    if (rel) candidates.add(rel.replace(/\\/g, '/'));
  }
  candidates.add('node_modules');
  for (const single of ['web', 'server', 'client', 'frontend', 'app']) {
    candidates.add(`${single}/node_modules`);
  }
  for (const container of ['apps', 'packages']) {
    const base = path.join(worktreePath, container);
    if (!fs.existsSync(base)) continue;
    try {
      for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.isSymbolicLink() && !ent.name.startsWith('.')) {
          candidates.add(`${container}/${ent.name}/node_modules`);
        }
      }
    } catch {
      // ignore
    }
  }

  const found: string[] = [];
  for (const rel of candidates) {
    const full = path.join(worktreePath, rel);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        found.push(rel);
      }
    } catch {
      // path doesn't exist
    }
  }
  return found.sort((a, b) => a.length - b.length);
}

export async function isolateWorktreeNodeModules(
  worktreePath: string,
  repoLocalPath?: string,
  options?: { skipInstall?: boolean; signal?: AbortSignal }
): Promise<{ unlinkedPaths: string[]; install: InstallWorktreeDepsResult | null }> {
  if (!isManagedWorktreePath(worktreePath, repoLocalPath)) {
    throw new Error('硬护栏拦截：仅允许对工作台托管的隔离 Worktree 执行依赖独立化操作，绝不触碰主仓库目录');
  }
  if (!fs.existsSync(worktreePath)) {
    throw new Error('Worktree 目录不存在，可能已被清理');
  }

  const linked = findLinkedNodeModulesInWorktree(worktreePath);
  if (!options?.skipInstall) {
    const det = detectWorktreeProjectDeps(worktreePath);
    if (!det.hasPackageJson || !det.packageManager) {
      const hint = linked.length > 0 ? `（检测到子目录联接：${linked.join('、')}）` : '';
      throw new Error(
        `根目录未检测到 package.json${hint}，为避免拆掉现有可用依赖已中止操作，请在对应前端子目录手动解除联接并安装依赖。`
      );
    }
    if (!resolveCliSpawnSpec(det.packageManager)) {
      throw new Error(
        `本机未检测到 ${det.packageManager} 命令，为避免拆掉现有可用依赖已中止操作，请先确认 ${det.packageManager} 可用后再试。`
      );
    }
  }

  const unlinkedPaths: string[] = [];
  for (const rel of linked) {
    const full = path.join(worktreePath, rel);
    try {
      const st = fs.lstatSync(full);
      if (!st.isSymbolicLink()) continue;
      const tracked = await runGit(
        worktreePath,
        ['ls-files', '--error-unmatch', '--', `:(literal)${rel}`],
        5_000
      );
      if (tracked.exitCode === 0) continue;
      fs.unlinkSync(full);
      unlinkedPaths.push(rel);
    } catch (err) {
      throw new Error(
        `解除 ${rel} 目录联接失败（若该 Worktree 正运行 Vite / dev server，请先停止后再试）：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const regEntry = getWorktreeRegistryEntry(worktreePath);
  if (regEntry) {
    recordWorktreeRegistryEntry(worktreePath, {
      ...regEntry,
      linkedNodeModules: [],
    });
  }

  const install = options?.skipInstall
    ? null
    : await installWorktreeDependencies(worktreePath, { signal: options?.signal });
  return { unlinkedPaths, install };
}

export async function createTaskWorktree(
  repo: RepoRecord,
  workitemSerial: string,
  runId: string,
  customBaseBranch?: string,
  options?: { onStatus?: (msg: string) => void; signal?: AbortSignal }
): Promise<{ worktreePath: string; branchName: string; baseBranch: string; baseRef: string; fetchNote: string }> {
  const baseBranch = normalizeBranchName(customBaseBranch || repo.base_branch || 'develop') || 'develop';
  if (!isSafeBranchName(baseBranch)) {
    throw new Error(`基准分支名称无效："${baseBranch}"`);
  }
  if (isProtectedBranch(baseBranch, repo)) {
    throw new Error(`基准分支 "${baseBranch}" 命中当前仓库受保护/发布分支规则，禁止作为 AI 自动拉取基准。请在仓库设置调整分支规则或更换基准分支。`);
  }

  const inspection = await inspectGitRepo(repo.local_path);
  if (!inspection.valid) {
    throw new Error(`本地仓库不可用：${inspection.error}`);
  }

  // Try fetching latest baseBranch from origin (non-fatal if offline or local-only repo)
  let fetchNote = '';
  const fetchRes = await runGit(repo.local_path, ['fetch', 'origin', baseBranch], 20_000);
  if (fetchRes.exitCode === 0) {
    fetchNote = `已同步 origin/${baseBranch}`;
  } else {
    fetchNote = `未拉取远程（使用本地分支）：${fetchRes.stderr.trim().slice(0, 120)}`;
  }

  // Pick best start point: origin/<baseBranch> if it exists, else local <baseBranch>, else HEAD
  let baseRef = baseBranch;
  const hasOriginBase = await runGit(repo.local_path, ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`]);
  const hasLocalBase = await runGit(repo.local_path, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]);
  if (hasOriginBase.exitCode === 0) {
    baseRef = `origin/${baseBranch}`;
  } else if (hasLocalBase.exitCode === 0) {
    baseRef = baseBranch;
  } else {
    const curHead = normalizeBranchName(inspection.currentBranch || '');
    if (curHead && isProtectedBranch(curHead, repo)) {
      throw new Error(
        `未找到基准分支 "${baseBranch}"（本地与 origin 均不存在），且当前主仓库位于受保护分支 "${curHead}"，已拦截回退至 HEAD。请先在仓库中检出或指定有效的开发基准分支。`
      );
    }
    baseRef = 'HEAD';
    fetchNote += `（未找到 ${baseBranch}，已回退到当前 HEAD）`;
  }

  const rawPrefix = (repo.branch_prefix || 'ai/').trim();
  const cleanPrefixBase = rawPrefix.replace(/\/+$/, '');
  const prefix =
    cleanPrefixBase && isSafeBranchName(cleanPrefixBase)
      ? rawPrefix.endsWith('/')
        ? `${cleanPrefixBase}/`
        : cleanPrefixBase
      : 'ai/';
  const safeSerial = slugifyBranchPart(workitemSerial);
  const safeFullId = slugifyBranchPart(runId) || crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const shortId = safeFullId.slice(0, 6);
  let branchName = `${prefix}${safeSerial}-${shortId}`;
  const branchExists = await runGit(repo.local_path, ['rev-parse', '--verify', `refs/heads/${branchName}`]);
  if (branchExists.exitCode === 0) {
    branchName = `${prefix}${safeSerial}-${safeFullId}`;
    const fullExists = await runGit(repo.local_path, ['rev-parse', '--verify', `refs/heads/${branchName}`]);
    if (fullExists.exitCode === 0) {
      branchName = `${prefix}${safeSerial}-${safeFullId}-${crypto.randomBytes(3).toString('hex')}`;
    }
  }
  if (!isSafeBranchName(branchName) || isProtectedBranch(branchName, repo)) {
    throw new Error(`生成的目标分支 "${branchName}" 无效或命中保护规则`);
  }

  fs.mkdirSync(WORKTREES_DIR, { recursive: true });
  // Use full runId and NEVER destructively pre-delete an existing worktree directory
  let worktreePath = path.join(WORKTREES_DIR, `${safeSerial}-${safeFullId}`);
  let collisionAttempt = 0;
  while (fs.existsSync(worktreePath)) {
    collisionAttempt++;
    if (collisionAttempt > 8) {
      throw new Error(`创建隔离 Worktree 目录失败：目录 ${worktreePath} 持续冲突`);
    }
    worktreePath = path.join(
      WORKTREES_DIR,
      `${safeSerial}-${safeFullId}-${crypto.randomBytes(3).toString('hex')}`
    );
  }

  // Prune any stale missing worktree entries (e.g. if user deleted folder manually) before adding
  await runGit(repo.local_path, ['worktree', 'prune'], 10_000).catch(() => {});

  const addRes = await runGit(
    repo.local_path,
    ['worktree', 'add', '-b', branchName, worktreePath, baseRef],
    30_000
  );
  if (addRes.exitCode !== 0) {
    throw new Error(`创建 git worktree 失败：${addRes.stderr || addRes.stdout}`);
  }

  const depsPlan = resolveEffectiveWorktreeDepsMode(repo.worktree_deps_mode, worktreePath);
  const syncRes = await syncGitIgnoredToWorktree(repo.local_path, worktreePath, {
    linkNodeModules: depsPlan.effectiveMode === 'link',
  });
  if (syncRes.note) {
    fetchNote += ` · ${syncRes.note}`;
  }
  const repoFingerprint = await getRepoIdentityFingerprint(repo.local_path);
  const worktreeToken = crypto.randomUUID();
  writeWorktreeOwnerToken(worktreePath, worktreeToken);
  recordWorktreeRegistryEntry(worktreePath, {
    runId,
    repoCommonDir: repoFingerprint,
    branchName,
    worktreeToken,
    linkedNodeModules: syncRes.linkedNodeModules,
    copiedIgnoredBaseline: syncRes.copiedIgnoredBaseline,
    createdAt: Date.now(),
  });

  if (depsPlan.effectiveMode === 'install') {
    const pmLabel = depsPlan.detection.packageManager || 'pnpm';
    options?.onStatus?.(
      `${depsPlan.autoReason || '正在独立安装隔离依赖'}，正在 Worktree 中执行 ${pmLabel} 依赖安装（离线缓存优先）...`
    );
    const installRes = await installWorktreeDependencies(worktreePath, { signal: options?.signal });
    if (installRes.ok && installRes.note) {
      fetchNote += ` · ${installRes.note}`;
    } else if (installRes.warning) {
      fetchNote += ` · ⚠️ ${installRes.warning}`;
    }
  } else if (depsPlan.effectiveMode === 'none' && depsPlan.autoReason) {
    fetchNote += ` · ${depsPlan.autoReason}`;
  }

  return { worktreePath, branchName, baseBranch, baseRef, fetchNote };
}

/**
 * Strictly checks whether a path is a workbench-managed worktree under `.data/worktrees/`.
 * Prevents any cleanup/delete operation from EVER touching the user's real main repository.
 */
export function isManagedWorktreePath(targetPath: string, repoLocalPath?: string): boolean {
  if (!targetPath) return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRoot = path.resolve(WORKTREES_DIR);
  if (repoLocalPath) {
    const resolvedRepo = path.resolve(repoLocalPath);
    if (
      process.platform === 'win32'
        ? resolvedTarget.toLowerCase() === resolvedRepo.toLowerCase()
        : resolvedTarget === resolvedRepo
    ) {
      return false;
    }
  }
  const prefix = resolvedRoot + path.sep;
  return process.platform === 'win32'
    ? resolvedTarget.toLowerCase().startsWith(prefix.toLowerCase())
    : resolvedTarget.startsWith(prefix);
}

export async function prepareDirectWorkspace(
  repo: RepoRecord,
  mode: 'plan' | 'execute',
  customBaseBranch?: string,
  requireWritable = mode === 'execute'
): Promise<{
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  isDirty: boolean;
}> {
  const inspection = await inspectGitRepo(repo.local_path);
  if (!inspection.valid) {
    throw new Error(`本地仓库不可用：${inspection.error}`);
  }
  const rawBranch = (inspection.currentBranch || '').trim();
  if (requireWritable) {
    if (!rawBranch || rawBranch === 'HEAD') {
      throw new Error(
        '硬护栏拦截：主目录当前处于游离 HEAD 状态，禁止直接编码执行！请先切换到具体开发分支，或改用「隔离 Worktree」模式。'
      );
    }
    if (isProtectedBranch(rawBranch, repo)) {
      throw new Error(
        `硬护栏拦截：主目录当前位于受保护分支 "${rawBranch}"，禁止直接编码执行！请先切换到开发分支，或改用「隔离 Worktree」模式。`
      );
    }
  }
  const currentBranch = rawBranch || 'HEAD';
  const normalizedCustom = normalizeBranchName(customBaseBranch || repo.base_branch || 'develop');
  const baseBranch = normalizedCustom && isSafeBranchName(normalizedCustom) ? normalizedCustom : 'develop';
  return {
    worktreePath: inspection.topLevelPath || repo.local_path,
    branchName: currentBranch,
    baseBranch,
    isDirty: Boolean(inspection.isDirty),
  };
}

export interface DiffFileItem {
  path: string;
  oldPath?: string;
  status: string;
  additions: number;
  deletions: number;
}

export type WorktreeDiffScope = 'full' | 'uncommitted';

export interface WorktreeDiffResult {
  exists: boolean;
  isNonGit?: boolean;
  branchName: string;
  hasUncommitted: boolean;
  uncommittedFileCount?: number;
  commitCountAhead: number;
  scope?: WorktreeDiffScope;
  baseHeadOid?: string;
  files: DiffFileItem[];
  patch: string;
  statusText: string;
  fingerprint?: string;
  truncated?: boolean;
  hasLinkedNodeModules?: boolean;
}

export async function getGitHeadOid(worktreePath: string): Promise<string> {
  if (!worktreePath || !fs.existsSync(worktreePath)) return '';
  const res = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], 8_000);
  return res.exitCode === 0 ? res.stdout.trim() : '';
}

export async function isGitAncestor(
  worktreePath: string,
  ancestorOid: string,
  targetRef = 'HEAD'
): Promise<boolean> {
  if (!worktreePath || !ancestorOid || !fs.existsSync(worktreePath)) return false;
  const res = await runGit(worktreePath, ['merge-base', '--is-ancestor', ancestorOid, targetRef], 8_000);
  return res.exitCode === 0;
}

export async function getWorktreeDiff(
  worktreePath: string,
  baseBranch: string,
  options?: {
    scope?: WorktreeDiffScope;
    baseHeadOid?: string;
  }
): Promise<WorktreeDiffResult> {
  const scope: WorktreeDiffScope = options?.scope === 'uncommitted' ? 'uncommitted' : 'full';
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return {
      exists: false,
      branchName: '',
      hasUncommitted: false,
      uncommittedFileCount: 0,
      commitCountAhead: 0,
      scope,
      files: [],
      patch: '',
      statusText: '',
    };
  }

  const [branchRes, headRes, statusRes] = await Promise.all([
    runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(worktreePath, ['rev-parse', '--verify', 'HEAD']),
    runGit(worktreePath, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall']),
  ]);

  const currentHeadOid = headRes.exitCode === 0 ? headRes.stdout.trim() : '';

  // Parse NUL-delimited `git status --porcelain=v1 -z -uall` losslessly for Chinese/spaces/renames
  const statusLines: string[] = [];
  const untrackedPaths: string[] = [];
  let uncommittedFileCount = 0;
  const rawStatusTokens = statusRes.stdout.split('\0');
  for (let i = 0; i < rawStatusTokens.length; ) {
    const entry = rawStatusTokens[i++];
    if (!entry) continue;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (!filePath) continue;
    uncommittedFileCount++;
    if (xy === '??') {
      untrackedPaths.push(filePath);
      statusLines.push(`?? ${filePath}`);
    } else if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const origPath = rawStatusTokens[i++] || '';
      statusLines.push(origPath ? `${xy} ${origPath} -> ${filePath}` : `${xy} ${filePath}`);
    } else {
      statusLines.push(`${xy} ${filePath}`);
    }
  }

  const statusText = statusLines.join('\n');
  const hasUncommitted = uncommittedFileCount > 0;

  // Determine comparison ref & commit count ahead of baseBranch
  let compareRef = currentHeadOid || 'HEAD';
  let commitCountAhead = 0;
  for (const candidate of [`origin/${baseBranch}`, baseBranch]) {
    const mb = await runGit(worktreePath, ['merge-base', candidate, 'HEAD']);
    if (mb.exitCode === 0 && mb.stdout.trim()) {
      const mergeBase = mb.stdout.trim();
      const cnt = await runGit(worktreePath, ['rev-list', '--count', `${mergeBase}..HEAD`]);
      if (cnt.exitCode === 0) commitCountAhead = Number(cnt.stdout.trim()) || 0;
      if (scope === 'full') {
        compareRef = mergeBase;
      }
      break;
    }
  }

  const effectiveBaseHeadOid =
    scope === 'uncommitted' ? (options?.baseHeadOid?.trim() || currentHeadOid) : undefined;
  if (scope === 'uncommitted') {
    compareRef = effectiveBaseHeadOid || 'HEAD';
  }

  // Tracked diff using NUL-delimited -z output so paths with spaces, Chinese UTF-8 chars,
  // and renames are parsed losslessly.
  const canDiffAgainstRef = Boolean(currentHeadOid || (scope === 'uncommitted' && effectiveBaseHeadOid));
  const [numstatRes, nameStatusRes, diffRes] = canDiffAgainstRef
    ? await Promise.all([
        runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--numstat', '-z', compareRef, '--']),
        runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', compareRef, '--']),
        runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-color', compareRef, '--']),
      ])
    : [
        { stdout: '', stderr: '', exitCode: 0 },
        { stdout: '', stderr: '', exitCode: 0 },
        { stdout: '', stderr: '', exitCode: 0 },
      ];

  const filesMap = new Map<string, DiffFileItem>();
  const numTokens = numstatRes.stdout.split('\0');
  for (let i = 0; i < numTokens.length; ) {
    const tok = numTokens[i++];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const adds = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const dels = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    const third = parts.slice(2).join('\t');
    if (third === '') {
      const oldPath = numTokens[i++] || '';
      const newPath = numTokens[i++] || '';
      if (newPath) {
        filesMap.set(newPath, {
          path: newPath,
          oldPath: oldPath || undefined,
          status: 'R',
          additions: adds,
          deletions: dels,
        });
      }
    } else {
      filesMap.set(third, { path: third, status: 'M', additions: adds, deletions: dels });
    }
  }

  const nsTokens = nameStatusRes.stdout.split('\0');
  for (let i = 0; i < nsTokens.length; ) {
    const rawCode = nsTokens[i++];
    if (!rawCode) continue;
    const codeChar = rawCode[0];
    if (codeChar === 'R' || codeChar === 'C') {
      const oldPath = nsTokens[i++] || '';
      const newPath = nsTokens[i++] || '';
      if (!newPath) continue;
      const existing = filesMap.get(newPath);
      if (existing) {
        existing.status = codeChar;
        if (oldPath) existing.oldPath = oldPath;
      } else {
        filesMap.set(newPath, {
          path: newPath,
          oldPath: oldPath || undefined,
          status: codeChar,
          additions: 0,
          deletions: 0,
        });
      }
    } else {
      const filePath = nsTokens[i++] || '';
      if (!filePath) continue;
      const existing = filesMap.get(filePath);
      if (existing) {
        existing.status = codeChar;
      } else {
        filesMap.set(filePath, { path: filePath, status: codeChar, additions: 0, deletions: 0 });
      }
    }
  }

  const MAX_PATCH = 250_000;
  let truncated = false;
  let patch = diffRes.stdout;
  if (diffRes.exitCode !== 0 && filesMap.size > 0 && !patch.trim()) {
    truncated = true;
    patch = `... [Diff 过大或计算超时（${formatGitFailureOutput(diffRes, 300) || '超出 10MB 缓冲上限'}），完整改动请在 VS Code 或本地 Git 工具查看]`;
  }

  // Content-accurate SHA-256 fingerprint computed BEFORE 250KB display truncation so even 1-line
  // same-size replacements or edits beyond 250KB reliably invalidate prior review verdicts.
  // When `git diff` or `git status` failed/exceeded buffer, leave fingerprint undefined so
  // callers never falsely treat an unverified diff as unchanged.
  let fingerprintReliable = diffRes.exitCode === 0 && statusRes.exitCode === 0;
  const fpHash = crypto.createHash('sha256');
  fpHash.update(`${scope}|${commitCountAhead}|${currentHeadOid}|${effectiveBaseHeadOid}\0`);
  fpHash.update(statusText.trim());
  fpHash.update('\0');
  if (fingerprintReliable) {
    fpHash.update(diffRes.stdout);
  }

  // Include untracked files in file list & patch preview (losslessly from NUL-delimited status -z)
  for (const rel of untrackedPaths) {
    const full = path.join(worktreePath, rel);
    let lineCount = 0;
    try {
      const stat = fs.lstatSync(full);
      fpHash.update(`\0U:${rel}:${stat.size}:${Math.floor(stat.mtimeMs)}:`);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 5_000_000) {
        const rawBuf = fs.readFileSync(full);
        fpHash.update(rawBuf);
        if (patch.length >= MAX_PATCH) {
          truncated = true;
        } else if (stat.size < 200_000) {
          const isBinary = rawBuf.subarray(0, 8192).includes(0);
          if (isBinary) {
            patch += `\ndiff --git a/${rel} b/${rel}\nnew file (binary)\n`;
          } else {
            const content = rawBuf.toString('utf8');
            const lines = content.split(/\r?\n/);
            // A trailing newline terminates the last line. It does not add another one.
            if (lines.at(-1) === '') lines.pop();
            lineCount = lines.length;
            patch += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\n`;
            if (lineCount > 0) {
              patch += `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lineCount} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
              if (!content.endsWith('\n')) patch += '\\ No newline at end of file\n';
            }
          }
        } else {
          patch += `\ndiff --git a/${rel} b/${rel}\nnew file (binary or >200KB)\n`;
        }
      } else {
        if (stat.isFile() && stat.size > 5_000_000) {
          fingerprintReliable = false;
        }
        if (patch.length >= MAX_PATCH) {
          truncated = true;
        } else {
          patch += `\ndiff --git a/${rel} b/${rel}\nnew file (binary or >200KB)\n`;
        }
      }
    } catch {
      fingerprintReliable = false;
      fpHash.update(`\0U:${rel}:unreadable`);
    }
    filesMap.set(rel, { path: rel, status: 'A', additions: lineCount, deletions: 0 });
  }
  const fingerprint = fingerprintReliable ? fpHash.digest('hex') : undefined;

  // Cap huge patches so browser stays snappy
  if (patch.length > MAX_PATCH) {
    truncated = true;
    patch = `${patch.slice(0, MAX_PATCH)}\n\n... [Diff 过长，已截断前 250KB，完整改动请在本地 Git 工具查看]`;
  }

  // Compute exact net uncommitted file count (matching `git diff HEAD --` + untracked files)
  // so staged+unstaged edits that cancel back to HEAD never show a misleading count in UI.
  let netUncommittedFileCount = untrackedPaths.length;
  if (scope === 'uncommitted') {
    netUncommittedFileCount = filesMap.size;
  } else if (hasUncommitted && currentHeadOid) {
    const netHeadRes = await runGit(worktreePath, [
      '-c',
      'core.quotepath=false',
      'diff',
      '--name-only',
      '-z',
      'HEAD',
      '--',
    ]);
    if (netHeadRes.exitCode === 0) {
      const netTracked = new Set(netHeadRes.stdout.split('\0').filter(Boolean));
      for (const u of untrackedPaths) netTracked.add(u);
      netUncommittedFileCount = netTracked.size;
    } else {
      netUncommittedFileCount = uncommittedFileCount;
    }
  } else if (hasUncommitted) {
    netUncommittedFileCount = uncommittedFileCount;
  }

  return {
    exists: true,
    branchName: branchRes.stdout.trim(),
    hasUncommitted: netUncommittedFileCount > 0,
    uncommittedFileCount: netUncommittedFileCount,
    commitCountAhead,
    scope,
    ...(effectiveBaseHeadOid ? { baseHeadOid: effectiveBaseHeadOid } : {}),
    files: Array.from(filesMap.values()),
    patch,
    statusText,
    fingerprint,
    truncated,
    hasLinkedNodeModules:
      isManagedWorktreePath(worktreePath) &&
      findLinkedNodeModulesInWorktree(worktreePath).length > 0,
  };
}

export async function runCheckCommand(
  worktreePath: string,
  command: string,
  timeoutMs = 180_000
): Promise<{ exitCode: number; output: string; durationMs: number }> {
  if (!command.trim()) {
    throw new Error('未配置校验命令');
  }
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error('工作目录不存在或已被清理，无法执行校验命令');
  }
  const started = Date.now();
  return new Promise((resolve) => {
    const isPosix = process.platform !== 'win32';
    const child = spawn(command, {
      cwd: worktreePath,
      shell: true,
      detached: isPosix,
      windowsHide: shouldHideChildWindow(),
      env: process.env,
    });
    let output = '';
    let settled = false;
    let forceCloseTimer: NodeJS.Timeout | undefined;
    const cap = 120_000;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const append = (chunk: string) => {
      if (output.length < cap) {
        output += chunk;
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      resolve({
        exitCode,
        output,
        durationMs: Date.now() - started,
      });
    };

    const timer = setTimeout(() => {
      output += '\n[执行超时已中止]';
      try {
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.on('error', () => {
            // ignore taskkill spawn error
          });
        } else if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // ignore kill error
      }
      forceCloseTimer = setTimeout(() => {
        try {
          if (isPosix && child.pid) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          // ignore
        }
        finish(124);
      }, 3_000);
    }, timeoutMs);

    child.on('close', (code) => {
      finish(code ?? 1);
    });
    child.on('error', (err) => {
      output += `\n${err.message}`;
      finish(1);
    });
  });
}

const CONVENTIONAL_COMMIT_RE =
  /^(?<type>[a-z]+)(?:\((?<scope>[^)\r\n]+)\))?(?<breaking>!)?: (?<description>.+)/i;

export function isWorktreeCommitEditMsgHookError(output: string): boolean {
  if (!output) return false;
  return output
    .split(/\r?\n/)
    .some(
      (line) =>
        /\.git[\\/]COMMIT_EDITMSG\b/i.test(line) &&
        /(?:ENOENT|ENOTDIR|not a directory|no such file or directory)/i.test(line)
    );
}

export function isValidConventionalCommitMessage(message: string): boolean {
  const firstLine = (message || '').trim().split(/\r?\n/, 1)[0]?.trim() || '';
  return CONVENTIONAL_COMMIT_RE.test(firstLine);
}

export async function commitAndPushWorktree(
  worktreePath: string,
  branchName: string,
  commitMessage: string,
  shouldPush: boolean,
  branchRules?: BranchProtectionRules
): Promise<{ committed: boolean; pushed: boolean; commitHash: string; output: string }> {
  const requestedBranch = normalizeBranchName(branchName);
  if (requestedBranch && isProtectedBranch(requestedBranch, branchRules)) {
    throw new Error(`禁止向受保护分支 "${requestedBranch}" 提交或推送`);
  }
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error('Worktree 目录不存在或已被清理');
  }

  // Verify ACTUAL checked-out HEAD branch on disk (prevents trusting stale DB branch_name)
  const headRes = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const actualBranch = headRes.stdout.trim();
  if (!actualBranch || actualBranch === 'HEAD') {
    throw new Error('工作目录当前处于游离 HEAD 状态，禁止自动提交或推送');
  }
  if (!isSafeBranchName(actualBranch)) {
    throw new Error(`当前检出分支名称无效："${actualBranch}"`);
  }
  if (isProtectedBranch(actualBranch, branchRules)) {
    throw new Error(`硬护栏拦截：工作目录当前实际位于受保护分支 "${actualBranch}"，禁止自动提交或推送`);
  }
  if (requestedBranch && actualBranch !== requestedBranch) {
    throw new Error(
      `硬护栏拦截：工作目录当前实际位于分支 "${actualBranch}"，与任务记录分支 "${requestedBranch}" 不一致，已阻止提交/推送以防误推错分支。请先切回 "${requestedBranch}" 或新建任务。`
    );
  }

  const logs: string[] = [];
  let committed = false;

  const statusRes = await runGit(worktreePath, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  if (statusRes.exitCode !== 0) {
    throw new Error(
      `查询工作区 Git 状态失败，已中止提交/推送：${formatGitFailureOutput(statusRes) || statusRes.stderr}`
    );
  }
  if (statusRes.stdout.trim()) {
    const unmergedRes = await runGit(worktreePath, ['ls-files', '-u', '-z'], 10_000);
    if (unmergedRes.exitCode !== 0) {
      throw new Error(
        `核验工作区未解决冲突状态失败，已中止自动暂存与提交：${formatGitFailureOutput(unmergedRes) || unmergedRes.stderr}`
      );
    }
    if (unmergedRes.stdout) {
      const conflictFiles = Array.from(
        new Set(
          unmergedRes.stdout
            .split('\0')
            .map((entry) => entry.split('\t')[1]?.trim() || '')
            .filter(Boolean)
        )
      );
      if (conflictFiles.length > 0) {
        const preview = conflictFiles.slice(0, 6).join('、');
        const suffix = conflictFiles.length > 6 ? ` 等共 ${conflictFiles.length} 个文件` : '';
        throw new Error(
          `硬护栏拦截：检测到存在尚未解决的 Git 合并冲突（${preview}${suffix}），已中止自动暂存与提交。请先手动解决冲突后再提交。`
        );
      }
    }

    const beforeStashRes = await runGit(worktreePath, [
      'stash',
      'list',
      '-n',
      '1',
      '--format=%H %gs',
    ]);
    const beforeStashTop = beforeStashRes.exitCode === 0 ? beforeStashRes.stdout.trim() : '';

    const addRes = await runGit(worktreePath, ['add', '-A'], 60_000);
    if (addRes.exitCode !== 0) {
      throw new Error(`git add 失败：${formatGitFailureOutput(addRes) || addRes.stderr}`);
    }

    // Allow up to 5 minutes for repos with heavy husky pre-commit hooks (typecheck + lint-staged)
    const cleanMessage = commitMessage.trim();
    const commitRes = await runGit(
      worktreePath,
      ['commit', '-m', cleanMessage],
      300_000
    );
    if (commitRes.exitCode !== 0) {
      const rawCommitOutput = `${commitRes.stdout}\n${commitRes.stderr}`;
      const isLinkedWt = inspectWorktreeDotGit(worktreePath) === 'linked';
      if (isLinkedWt && isWorktreeCommitEditMsgHookError(rawCommitOutput)) {
        // Git only invokes commit-msg AFTER pre-commit (typecheck / lint-staged) already succeeded.
        // Some templates (e.g. Soybean/Vben @sa/scripts) hardcode `<toplevel>/.git/COMMIT_EDITMSG`,
        // which always throws ENOENT/ENOTDIR in linked worktrees where `.git` is a pointer file.
        if (!isValidConventionalCommitMessage(cleanMessage)) {
          throw new Error(
            'git commit 失败：该仓库 commit-msg 钩子因硬编码 .git/COMMIT_EDITMSG 不兼容 Git Worktree，且当前 Commit Message 不符合 Conventional Commits 格式（如 fix(模块): 说明），请调整提交信息后重试。'
          );
        }
        const retryRes = await runGit(
          worktreePath,
          ['commit', '--no-verify', '-m', cleanMessage],
          60_000
        );
        if (retryRes.exitCode === 0) {
          committed = true;
          logs.push(retryRes.stdout.trim());
          logs.push(
            '[Worktree 兼容] pre-commit 校验已通过；检测到仓库 commit-msg 钩子硬编码 .git/COMMIT_EDITMSG（不兼容 Worktree），已在校验提交信息格式后自动完成提交。'
          );
        } else {
          throw new Error(
            `git commit Worktree 兼容重试失败：${formatGitFailureOutput(retryRes) || '未知错误'}`
          );
        }
      } else {
        const detail = formatGitFailureOutput(commitRes);
        let recoveryNote = '';
        try {
          const [afterStatusRes, afterStashRes] = await Promise.all([
            runGit(worktreePath, ['status', '--porcelain']),
            runGit(worktreePath, ['stash', 'list', '-n', '1', '--format=%H %gs']),
          ]);
          const afterStatus = afterStatusRes.stdout.trim();
          const afterStashTop =
            afterStashRes.exitCode === 0 ? afterStashRes.stdout.trim() : '';
          if (
            !afterStatus &&
            afterStashTop &&
            afterStashTop !== beforeStashTop &&
            /lint-staged/i.test(afterStashTop)
          ) {
            const popRes = await runGit(worktreePath, ['stash', 'pop'], 60_000);
            if (popRes.exitCode === 0) {
              recoveryNote =
                '\n\n[工作台安全保护] 检测到 pre-commit (lint-staged) 失败/中断后将改动留在了 git stash，已自动无损还原回工作区，代码未丢失。';
            } else {
              recoveryNote =
                `\n\n[工作台安全保护] 检测到改动被 lint-staged 备份在 git stash（${afterStashTop}），自动 pop 未成功，请勿删除 stash，可在终端手动执行 git stash pop 恢复。`;
            }
          }
        } catch {
          // ignore recovery probe failures
        }
        const prefix = commitRes.timedOut
          ? 'git commit 超时（超过 5 分钟，可能被 pre-commit 钩子阻塞）'
          : 'git commit 失败';
        throw new Error(`${prefix}：${detail || '未知错误'}${recoveryNote}`);
      }
    } else {
      committed = true;
      logs.push(commitRes.stdout.trim());
    }
  } else {
    logs.push('工作区无新未提交改动，跳过 git commit');
  }

  let revRes = await runGit(worktreePath, ['rev-parse', '--short', 'HEAD']);
  let commitHash = revRes.stdout.trim();

  let pushed = false;
  if (shouldPush) {
    // Sync remote branch before pushing so direct-mode shared branches (e.g. develop behind origin/develop)
    // automatically rebase cleanly onto latest remote commits without creating noisy merge commits.
    const remoteRef = `refs/remotes/origin/${actualBranch}`;
    const fetchBeforePush = await runGit(worktreePath, ['fetch', 'origin', actualBranch], 60_000);
    if (fetchBeforePush.exitCode === 0) {
      const hasRemoteRef = await runGit(worktreePath, ['rev-parse', '--verify', remoteRef], 8_000);
      if (hasRemoteRef.exitCode === 0) {
        const remoteAlreadyInHead = await runGit(
          worktreePath,
          ['merge-base', '--is-ancestor', remoteRef, 'HEAD'],
          8_000
        );
        if (remoteAlreadyInHead.exitCode !== 0) {
          const cleanCheck = await runGit(
            worktreePath,
            ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'],
            10_000
          );
          if (cleanCheck.exitCode === 0 && !cleanCheck.stdout.trim()) {
            const headBehindOnly = await runGit(
              worktreePath,
              ['merge-base', '--is-ancestor', 'HEAD', remoteRef],
              8_000
            );
            if (headBehindOnly.exitCode === 0) {
              const ffRes = await runGit(
                worktreePath,
                ['merge', '--ff-only', '--no-overwrite-ignore', remoteRef],
                60_000
              );
              if (ffRes.exitCode === 0) {
                logs.push(`已快进同步远程 origin/${actualBranch} 最新提交`);
              }
            } else {
              const mergeCountRes = await runGit(
                worktreePath,
                ['rev-list', '--merges', '--count', `${remoteRef}..HEAD`],
                8_000
              );
              const localMergeCount =
                mergeCountRes.exitCode === 0 ? Number(mergeCountRes.stdout.trim()) || 0 : 0;

              if (localMergeCount === 0) {
                const rebaseRes = await runGit(worktreePath, ['rebase', remoteRef], 60_000);
                if (rebaseRes.exitCode !== 0) {
                  await runGit(worktreePath, ['rebase', '--abort'], 30_000);
                  throw new Error(
                    `推送前同步远程 origin/${actualBranch} 时发生代码冲突（已自动取消 rebase 保护现场，你的本地提交已保留且未丢失）。请先在 VS Code 或终端手动执行 git pull --rebase origin ${actualBranch} 解决冲突后再推送。\n${formatGitFailureOutput(rebaseRes)}`
                  );
                }
                logs.push(`已自动同步远程 origin/${actualBranch} 最新提交（rebase，无多余 merge commit）`);
              } else {
                const mergeRes = await runGit(
                  worktreePath,
                  ['merge', '--no-edit', '--no-overwrite-ignore', remoteRef],
                  60_000
                );
                if (mergeRes.exitCode !== 0) {
                  await runGit(worktreePath, ['merge', '--abort'], 30_000);
                  throw new Error(
                    `推送前合并远程 origin/${actualBranch} 时发生代码冲突（已自动取消 merge 保护现场，你的本地提交已保留且未丢失）。请先手动解决冲突后再推送。\n${formatGitFailureOutput(mergeRes)}`
                  );
                }
                logs.push(`已自动合并同步远程 origin/${actualBranch} 最新提交`);
              }
            }
            revRes = await runGit(worktreePath, ['rev-parse', '--short', 'HEAD']);
            commitHash = revRes.stdout.trim();
          }
        }
      }
    }

    const pushRes = await runGit(worktreePath, ['push', '-u', 'origin', actualBranch], 120_000);
    if (pushRes.exitCode !== 0) {
      throw new Error(`git push 失败：${formatGitFailureOutput(pushRes) || pushRes.stderr}`);
    }
    pushed = true;
    logs.push((pushRes.stdout + '\n' + pushRes.stderr).trim());
  }

  return {
    committed,
    pushed,
    commitHash,
    output: logs.filter(Boolean).join('\n'),
  };
}

export interface MergeBranchesLocalOptions {
  repoLocalPath: string;
  sourceBranch: string;
  targetBranch: string;
  pushTarget: boolean;
  allowReleaseTarget?: boolean;
  sourceWorktreePath?: string;
  skipAutoRebase?: boolean;
  branchRules?: BranchProtectionRules;
}

export interface MergeBranchesLocalResult {
  sourceBranch: string;
  targetBranch: string;
  pushed: boolean;
  restoredBranch?: string;
  output: string;
}

interface LocalMergeReceipt {
  sourceSha: string;
  targetHeadSha: string;
  mergedAt: number;
}

const MERGE_RECEIPTS_FILE = path.join(DATA_DIR, 'merge-receipts.json');

function readMergeReceipts(): Record<string, LocalMergeReceipt> {
  try {
    if (!fs.existsSync(MERGE_RECEIPTS_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(MERGE_RECEIPTS_FILE, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, LocalMergeReceipt>)
      : {};
  } catch {
    return {};
  }
}

function writeMergeReceipts(map: Record<string, LocalMergeReceipt>): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // Prune stale receipts older than 7 days to keep file tiny
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const cleaned: Record<string, LocalMergeReceipt> = {};
    for (const [k, v] of Object.entries(map)) {
      if (v && typeof v.mergedAt === 'number' && v.mergedAt >= cutoff) {
        cleaned[k] = v;
      }
    }
    fs.writeFileSync(MERGE_RECEIPTS_FILE, JSON.stringify(cleaned, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

export async function mergeBranchesLocal(
  options: MergeBranchesLocalOptions
): Promise<MergeBranchesLocalResult> {
  const repoLocalPath = options.repoLocalPath;
  if (!repoLocalPath || !fs.existsSync(repoLocalPath)) {
    throw new Error('本地主仓库路径不存在');
  }
  const repoLockKey = normalizePhysicalRepoKey(repoLocalPath);
  if (activeRepoMerges.has(repoLockKey)) {
    throw new Error('当前仓库正在执行另一项分支合并，请等待其完成后重试');
  }
  const busyDirect = hasActiveDirectRunOnPath(repoLocalPath);
  if (busyDirect) {
    throw new Error(
      `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，禁止在运行期间切换/合并分支`
    );
  }
  const releaseWriteLock = acquireWorkspaceWriteLock(repoLocalPath, '本地分支合并');
  let releaseSourceWtLock: (() => void) | null = null;
  if (
    options.sourceWorktreePath &&
    fs.existsSync(options.sourceWorktreePath) &&
    normalizePhysicalRepoKey(options.sourceWorktreePath) !== repoLockKey
  ) {
    try {
      releaseSourceWtLock = acquireWorkspaceWriteLock(options.sourceWorktreePath, '本地分支合并');
    } catch (err) {
      releaseWriteLock();
      throw err;
    }
  }
  activeRepoMerges.add(repoLockKey);
  try {
    return await mergeBranchesLocalImpl(options, repoLockKey);
  } finally {
    activeRepoMerges.delete(repoLockKey);
    releaseSourceWtLock?.();
    releaseWriteLock();
  }
}

async function mergeBranchesLocalImpl(
  options: MergeBranchesLocalOptions,
  repoLockKey: string
): Promise<MergeBranchesLocalResult> {
  const repoLocalPath = options.repoLocalPath;
  const sourceBranch = normalizeBranchName(options.sourceBranch);
  const targetBranch = normalizeBranchName(options.targetBranch);
  const pushTarget = Boolean(options.pushTarget);

  if (!sourceBranch || !isSafeBranchName(sourceBranch)) {
    throw new Error(`源分支名称无效："${options.sourceBranch}"`);
  }
  if (!targetBranch || !isSafeBranchName(targetBranch)) {
    throw new Error(`目标分支名称无效："${options.targetBranch}"`);
  }
  if (sourceBranch === targetBranch) {
    throw new Error(`源分支与目标分支相同（均为 ${sourceBranch}），请选择其他目标分支`);
  }
  if (isHardProtectedBranch(targetBranch, options.branchRules)) {
    throw new Error(
      `硬护栏拦截：禁止自动合并到受保护主干/生产分支 "${targetBranch}"（可在仓库设置调整分支保护规则）`
    );
  }
  if (isReleaseBranch(targetBranch, options.branchRules) && !options.allowReleaseTarget) {
    throw new Error(
      `目标分支 "${targetBranch}" 属于发布分支，可能触发自动发版流水线，请在确认弹窗中二次确认后继续`
    );
  }
  if (isHardProtectedBranch(sourceBranch, options.branchRules)) {
    throw new Error(`源分支 "${sourceBranch}" 属于受保护主干/生产分支，不支持作为本次合并来源`);
  }

  // Ensure source worktree (if separate from main repo) has no uncommitted changes
  if (
    options.sourceWorktreePath &&
    fs.existsSync(options.sourceWorktreePath) &&
    normalizePathForCompare(options.sourceWorktreePath) !== normalizePathForCompare(repoLocalPath)
  ) {
    const wtStatus = await runGit(options.sourceWorktreePath, [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ]);
    if (wtStatus.exitCode !== 0 || wtStatus.stdout.trim()) {
      throw new Error(
        `源分支工作目录（${sourceBranch}）还有未提交改动，请先点击「仅本地 Commit」或「Commit 并推送」后再执行合并`
      );
    }
  }

  // Ensure main repo working tree is clean before switching branches
  const statusRes = await runGit(repoLocalPath, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  if (statusRes.exitCode !== 0 || statusRes.stdout.trim()) {
    throw new Error('主仓库工作区有未提交改动，请先 Commit 或 stash 后再执行本地合并，以免冲突丢失');
  }

  // Resolve source ref (prefer local branch, fallback to origin/<sourceBranch>)
  const hasLocalSource = await runGit(repoLocalPath, [
    'rev-parse',
    '--verify',
    `refs/heads/${sourceBranch}`,
  ]);
  const hasRemoteSource =
    hasLocalSource.exitCode === 0
      ? null
      : await runGit(repoLocalPath, ['rev-parse', '--verify', `refs/remotes/origin/${sourceBranch}`]);
  const mergeSourceRef =
    hasLocalSource.exitCode === 0
      ? `refs/heads/${sourceBranch}`
      : hasRemoteSource && hasRemoteSource.exitCode === 0
        ? `refs/remotes/origin/${sourceBranch}`
        : '';
  if (!mergeSourceRef) {
    throw new Error(`未找到源分支 "${sourceBranch}"（本地与 origin 均不存在）`);
  }

  const prevBranchRes = await runGit(repoLocalPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const prevBranch = prevBranchRes.stdout.trim();
  const logs: string[] = [];

  const restorePrevBranchIfNeeded = async (): Promise<string | undefined> => {
    if (!prevBranch || prevBranch === 'HEAD' || prevBranch === targetBranch) {
      return undefined;
    }
    const backRes = await runGit(repoLocalPath, ['checkout', '--no-overwrite-ignore', prevBranch]);
    if (backRes.exitCode === 0) {
      return prevBranch;
    }
    return undefined;
  };

  // Fetch latest remote target branch (non-fatal if local-only or offline)
  const fetchRes = await runGit(repoLocalPath, ['fetch', 'origin', targetBranch], 20_000);
  if (fetchRes.exitCode === 0) {
    logs.push(`已同步 origin/${targetBranch}`);
  }

  const hasLocalTarget = await runGit(repoLocalPath, [
    'rev-parse',
    '--verify',
    `refs/heads/${targetBranch}`,
  ]);
  const hasRemoteTarget = await runGit(repoLocalPath, [
    'rev-parse',
    '--verify',
    `refs/remotes/origin/${targetBranch}`,
  ]);

  if (hasLocalTarget.exitCode === 0) {
    const coRes = await runGit(repoLocalPath, ['checkout', '--no-overwrite-ignore', targetBranch]);
    if (coRes.exitCode !== 0) {
      throw new Error(`切换到目标分支 ${targetBranch} 失败：${coRes.stderr || coRes.stdout}`);
    }
    logs.push(`已切换到 ${targetBranch}`);

    // Fast-forward local target with origin/<targetBranch> if available so push won't reject
    if (hasRemoteTarget.exitCode === 0) {
      const ffRes = await runGit(repoLocalPath, [
        'merge',
        '--ff-only',
        '--no-overwrite-ignore',
        `refs/remotes/origin/${targetBranch}`,
      ]);
      if (ffRes.exitCode !== 0) {
        await restorePrevBranchIfNeeded();
        throw new Error(
          `本地分支 ${targetBranch} 与远程 origin/${targetBranch} 存在分叉，无法安全快进同步。请先在本地手动 pull/rebase ${targetBranch} 后重试：\n${ffRes.stderr || ffRes.stdout}`
        );
      }
      const ffText = ffRes.stdout.trim();
      if (ffText && !/Already up to date/i.test(ffText)) {
        logs.push(`已快进同步 origin/${targetBranch}`);
      }
    }
  } else if (hasRemoteTarget.exitCode === 0) {
    const coRes = await runGit(repoLocalPath, [
      'checkout',
      '--no-overwrite-ignore',
      '-b',
      targetBranch,
      '--track',
      `refs/remotes/origin/${targetBranch}`,
    ]);
    if (coRes.exitCode !== 0) {
      throw new Error(`检出远程分支 origin/${targetBranch} 失败：${coRes.stderr || coRes.stdout}`);
    }
    logs.push(`已基于 origin/${targetBranch} 创建并切换到本地分支 ${targetBranch}`);
  } else {
    throw new Error(`未找到目标分支 "${targetBranch}"（本地与 origin 均不存在，请先点击刷新分支或核对分支名）`);
  }

  const receiptKey = `${repoLockKey}|${sourceBranch}|${targetBranch}`;
  const [sourceShaRes, targetShaBeforeRes] = await Promise.all([
    runGit(repoLocalPath, ['rev-parse', '--verify', `${mergeSourceRef}^{commit}`]),
    runGit(repoLocalPath, ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`]),
  ]);
  const currentSourceSha = sourceShaRes.exitCode === 0 ? sourceShaRes.stdout.trim() : '';
  const currentTargetSha = targetShaBeforeRes.exitCode === 0 ? targetShaBeforeRes.stdout.trim() : '';
  if (!currentSourceSha || !currentTargetSha) {
    await restorePrevBranchIfNeeded();
    throw new Error(`无法解析源分支 "${sourceBranch}" 或目标分支 "${targetBranch}" 的提交 SHA，已中止合并`);
  }

  // Use the exact resolved `currentSourceSha` across count, merge, and receipt so a concurrent commit
  // on the source branch can never make the merged commit diverge from the receipt's sourceSha.
  const aheadRes = await runGit(repoLocalPath, [
    'rev-list',
    '--count',
    `${currentTargetSha}..${currentSourceSha}`,
  ]);
  const commitsToMerge =
    aheadRes.exitCode === 0 && /^\d+$/.test(aheadRes.stdout.trim())
      ? Number(aheadRes.stdout.trim())
      : -1;
  if (commitsToMerge < 0) {
    await restorePrevBranchIfNeeded();
    throw new Error(
      `无法计算源分支 "${sourceBranch}" 相对目标分支 "${targetBranch}" 的提交差（git rev-list 失败），已中止合并：${formatGitFailureOutput(aheadRes)}`
    );
  }
  let skippedMergePushOnly = false;
  let verifiedPushSha = '';
  if (commitsToMerge === 0) {
    // Allow retrying push ONLY if we hold a verified merge receipt matching THIS exact
    // (sourceSha, targetHeadSha) from a previous local merge of this branch, AND target is ahead of origin.
    const receipts = readMergeReceipts();
    const receipt = receipts[receiptKey];
    let targetAheadOfOrigin = 0;
    if (
      pushTarget &&
      hasRemoteTarget.exitCode === 0 &&
      receipt &&
      currentSourceSha &&
      currentTargetSha &&
      receipt.sourceSha === currentSourceSha &&
      receipt.targetHeadSha === currentTargetSha
    ) {
      const unpushedRes = await runGit(repoLocalPath, [
        'rev-list',
        '--count',
        `origin/${targetBranch}..${targetBranch}`,
      ]);
      targetAheadOfOrigin = unpushedRes.exitCode === 0 ? Number(unpushedRes.stdout.trim()) || 0 : 0;
    }
    if (targetAheadOfOrigin > 0) {
      skippedMergePushOnly = true;
      verifiedPushSha = currentTargetSha;
      logs.push(
        `源分支已合并在本地 ${targetBranch}（领先 origin/${targetBranch} 共 ${targetAheadOfOrigin} 个提交），直接补推远程...`
      );
    } else {
      await restorePrevBranchIfNeeded();
      let stashHint = '';
      try {
        const stashRes = await runGit(repoLocalPath, ['stash', 'list', '-n', '3', '--format=%gs']);
        if (stashRes.exitCode === 0 && /lint-staged/i.test(stashRes.stdout)) {
          stashHint = '（检测到仓库存在 lint-staged 备份 stash，请检查未提交改动是否被暂存在 git stash 中）';
        }
      } catch {
        // ignore
      }
      throw new Error(
        `合并拦截：源分支 "${sourceBranch}" 相对目标分支 "${targetBranch}" 没有任何新提交（0 commits ahead），已取消空合并。请确认改动是否已成功 Commit${stashHint}。`
      );
    }
  }

  if (!skippedMergePushOnly) {
    let effectiveSourceSha = currentSourceSha;
    const isSharedBranchName = /^(?:develop|dev|test|uat|staging)$/i.test(sourceBranch);
    const canAutoRebase =
      !options.skipAutoRebase &&
      hasLocalSource.exitCode === 0 &&
      !isSharedBranchName &&
      !isProtectedBranch(sourceBranch, options.branchRules) &&
      !isReleaseBranch(sourceBranch, options.branchRules) &&
      Boolean(
        options.sourceWorktreePath &&
          fs.existsSync(options.sourceWorktreePath) &&
          normalizePathForCompare(options.sourceWorktreePath) !== normalizePathForCompare(repoLocalPath) &&
          inspectWorktreeDotGit(options.sourceWorktreePath) === 'linked'
      );

    if (canAutoRebase && options.sourceWorktreePath) {
      const targetAlreadyInSource = await runGit(
        repoLocalPath,
        ['merge-base', '--is-ancestor', currentTargetSha, effectiveSourceSha],
        8_000
      );
      if (targetAlreadyInSource.exitCode !== 0) {
        // Target branch has new commits since the worktree forked: rebase the exclusive worktree branch
        // onto the latest target commit so the subsequent merge stays cleanly Fast-Forward.
        const [mergeCountRes, wtBranchRes, wtShaRes] = await Promise.all([
          runGit(
            repoLocalPath,
            ['rev-list', '--merges', '--count', `${currentTargetSha}..${effectiveSourceSha}`],
            8_000
          ),
          runGit(options.sourceWorktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'], 8_000),
          runGit(options.sourceWorktreePath, ['rev-parse', 'HEAD'], 8_000),
        ]);
        const sourceMergeCount =
          mergeCountRes.exitCode === 0 ? Number(mergeCountRes.stdout.trim()) || 0 : -1;
        if (
          sourceMergeCount === 0 &&
          wtBranchRes.exitCode === 0 &&
          wtBranchRes.stdout.trim() === sourceBranch &&
          wtShaRes.exitCode === 0 &&
          wtShaRes.stdout.trim() === effectiveSourceSha
        ) {
          const rebaseRes = await runGit(
            options.sourceWorktreePath,
            ['rebase', currentTargetSha],
            120_000
          );
          if (rebaseRes.exitCode !== 0) {
            await runGit(options.sourceWorktreePath, ['rebase', '--abort'], 30_000);
            const restored = await restorePrevBranchIfNeeded();
            throw new Error(
              `合并前自动将隔离分支 ${sourceBranch} 变基（rebase）到最新 ${targetBranch} 时存在代码冲突，已自动回滚 rebase --abort 保留原有提交${restored ? `（主仓库已切回 ${restored}）` : ''}。请先在 VS Code 或终端解决冲突后再合并：\n${formatGitFailureOutput(rebaseRes)}`
            );
          }
          const rebasedShaRes = await runGit(
            repoLocalPath,
            ['rev-parse', '--verify', `refs/heads/${sourceBranch}^{commit}`],
            8_000
          );
          const rebasedSha = rebasedShaRes.exitCode === 0 ? rebasedShaRes.stdout.trim() : '';
          if (!rebasedSha || rebasedSha === currentTargetSha) {
            const restored = await restorePrevBranchIfNeeded();
            throw new Error(
              `自动 rebase 到最新 ${targetBranch} 后，源分支 "${sourceBranch}" 的改动已全部包含在目标分支中（0 个差异提交），无需重复合并${restored ? `（主仓库已切回 ${restored}）` : ''}。`
            );
          }
          effectiveSourceSha = rebasedSha;
          logs.push(
            `已自动将隔离分支 ${sourceBranch} rebase 到最新 ${targetBranch}（线性 Fast-Forward，无多余 merge commit）`
          );
        }
      }
    }

    // Use standard Git default `--ff`: fast-forward cleanly when target has not diverged (or after rebase),
    // and only create a 3-way merge commit (with `-m`) when branches cannot fast-forward.
    const mergeRes = await runGit(
      repoLocalPath,
      [
        'merge',
        '--ff',
        '--no-overwrite-ignore',
        effectiveSourceSha,
        '-m',
        `Merge branch '${sourceBranch}' into ${targetBranch}`,
      ],
      120_000
    );
    if (mergeRes.exitCode !== 0) {
      await runGit(repoLocalPath, ['merge', '--abort']);
      const restored = await restorePrevBranchIfNeeded();
      throw new Error(
        `合并 ${sourceBranch} → ${targetBranch} 存在冲突，已自动回滚 merge --abort${restored ? ` 并切回 ${restored}` : ''}：\n${formatGitFailureOutput(mergeRes)}`
      );
    }
    logs.push(mergeRes.stdout.trim() || `已将 ${sourceBranch} 合并到 ${targetBranch}`);

    // Verify merge actually advanced target HEAD before issuing a receipt or pushing
    const postMergeTargetRes = await runGit(repoLocalPath, ['rev-parse', 'HEAD']);
    const postMergeTargetSha = postMergeTargetRes.exitCode === 0 ? postMergeTargetRes.stdout.trim() : '';
    if (!postMergeTargetSha || !currentTargetSha || postMergeTargetSha === currentTargetSha) {
      await restorePrevBranchIfNeeded();
      throw new Error(
        `合并校验失败：目标分支 "${targetBranch}" 的提交 HEAD 未推进（仍为 ${currentTargetSha.slice(0, 7) || '未知'}），已取消推送。`
      );
    }
    verifiedPushSha = postMergeTargetSha;
    if (effectiveSourceSha) {
      const receipts = readMergeReceipts();
      receipts[receiptKey] = {
        sourceSha: effectiveSourceSha,
        targetHeadSha: postMergeTargetSha,
        mergedAt: Date.now(),
      };
      writeMergeReceipts(receipts);
    }
  }

  if (pushTarget) {
    const pushRefspec = verifiedPushSha
      ? `${verifiedPushSha}:refs/heads/${targetBranch}`
      : targetBranch;
    const pushRes = await runGit(repoLocalPath, ['push', '-u', 'origin', pushRefspec], 120_000);
    if (pushRes.exitCode !== 0) {
      const restored = await restorePrevBranchIfNeeded();
      throw new Error(
        `已本地合并 ${sourceBranch} → ${targetBranch}${restored ? `（主仓库已切回 ${restored}）` : ''}，但推送 origin/${targetBranch} 失败（重试「合并并推送」可直接补推）：\n${formatGitFailureOutput(pushRes)}`
      );
    }
    logs.push(`已推送 origin/${targetBranch}`);
    const receipts = readMergeReceipts();
    if (receipts[receiptKey]) {
      delete receipts[receiptKey];
      writeMergeReceipts(receipts);
    }
  }

  const restoredBranch = await restorePrevBranchIfNeeded();
  if (restoredBranch) {
    logs.push(`主仓库已自动切回原分支 ${restoredBranch}`);
  }

  return {
    sourceBranch,
    targetBranch,
    pushed: pushTarget,
    restoredBranch,
    output: logs.filter(Boolean).join('\n'),
  };
}

function normalizeSafeWorktreeRelPath(
  worktreePath: string,
  relFilePath: string
): { cleanRel: string; resolvedTarget: string } {
  const cleanRel = (
    process.platform === 'win32' ? relFilePath.replace(/\\/g, '/') : relFilePath
  ).replace(/^\.\//, '');
  const segments = cleanRel.split('/').filter((s) => s.length > 0);
  if (
    !cleanRel.trim() ||
    cleanRel.startsWith('/') ||
    /^[a-zA-Z]:/.test(cleanRel) ||
    segments.length === 0 ||
    segments.some((s) => s === '..' || s.toLowerCase() === '.git')
  ) {
    throw new Error('无效的文件路径');
  }

  const resolvedRoot = path.resolve(worktreePath);
  const resolvedTarget = path.resolve(worktreePath, cleanRel);
  const rootPrefix = resolvedRoot + path.sep;
  const insideRoot =
    process.platform === 'win32'
      ? resolvedTarget.toLowerCase().startsWith(rootPrefix.toLowerCase())
      : resolvedTarget.startsWith(rootPrefix);
  if (!insideRoot) {
    throw new Error('路径越界拦截');
  }

  // Guard against symlinks/junctions (e.g., mounted node_modules) escaping worktree and reject directories
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    const parentDir = path.dirname(resolvedTarget);
    if (fs.existsSync(parentDir)) {
      const realParent = fs.realpathSync(parentDir);
      const realPrefix = realRoot + path.sep;
      const parentSafe =
        process.platform === 'win32'
          ? realParent.toLowerCase() === realRoot.toLowerCase() ||
            realParent.toLowerCase().startsWith(realPrefix.toLowerCase())
          : realParent === realRoot || realParent.startsWith(realPrefix);
      if (!parentSafe) {
        throw new Error('路径越界拦截（目标位于符号链接目录外）');
      }
    }
    if (fs.existsSync(resolvedTarget)) {
      const st = fs.lstatSync(resolvedTarget);
      if (st.isSymbolicLink()) {
        throw new Error('禁止通过单文件撤销操作符号链接或挂载目录');
      }
      if (st.isDirectory()) {
        throw new Error('单文件撤销不支持目录路径');
      }
    }
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('越界') || err.message.includes('禁止') || err.message.includes('不支持目录'))
    ) {
      throw err;
    }
  }

  return { cleanRel, resolvedTarget };
}

export async function revertWorktreeFile(
  worktreePath: string,
  relFilePath: string,
  oldRelFilePath?: string
): Promise<{ action: 'reverted' | 'deleted'; filePath: string }> {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error('Worktree 目录不存在');
  }

  const { cleanRel, resolvedTarget } = normalizeSafeWorktreeRelPath(worktreePath, relFilePath);
  const cleanOld =
    oldRelFilePath && oldRelFilePath.trim()
      ? normalizeSafeWorktreeRelPath(worktreePath, oldRelFilePath).cleanRel
      : '';

  // Always use Git literal pathspec so paths containing glob chars like `[id].tsx` never match other files
  const lit = (p: string) => `:(literal)${p}`;

  // Inspect staged rename records BEFORE mutating the index so `oldPath` is only restored
  // when Git actually proves it belongs to the same staged rename pair (`R  old -> new`).
  let verifiedRenameOldPath = '';
  if (cleanOld && cleanOld !== cleanRel) {
    const renameCheck = await runGit(worktreePath, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ]);
    if (renameCheck.exitCode === 0 && renameCheck.stdout) {
      const tokens = renameCheck.stdout.split('\0');
      for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) continue;
        const xy = entry.slice(0, 2);
        const destPath = entry.slice(3);
        if (xy[0] === 'R' || xy[0] === 'C') {
          const srcPath = tokens[i + 1] || '';
          i++;
          if (xy[0] === 'R' && destPath === cleanRel && srcPath === cleanOld) {
            verifiedRenameOldPath = cleanOld;
            break;
          }
        }
      }
    }
  }

  if (verifiedRenameOldPath) {
    // Check BEFORE mutating index or removing destination whether an independent file now occupies oldPath
    const oldResolved = normalizeSafeWorktreeRelPath(worktreePath, verifiedRenameOldPath).resolvedTarget;
    if (fs.existsSync(oldResolved)) {
      throw new Error(
        `原重命名路径 "${verifiedRenameOldPath}" 已被新的本地文件占用，为避免覆盖该文件已取消单文件撤销并保留两端内容`
      );
    }
  }

  const restoreOldPathIfNeeded = async (): Promise<boolean> => {
    if (!verifiedRenameOldPath) return false;
    const oldInHead = await runGit(worktreePath, ['cat-file', '-e', `HEAD:${verifiedRenameOldPath}`]);
    if (oldInHead.exitCode !== 0) return false;
    await runGit(worktreePath, ['reset', 'HEAD', '--', lit(verifiedRenameOldPath)]);
    const oldCo = await runGit(worktreePath, ['checkout', '--', lit(verifiedRenameOldPath)]);
    if (oldCo.exitCode !== 0) {
      throw new Error(
        `还原重命名原文件 ${verifiedRenameOldPath} 失败：${oldCo.stderr || oldCo.stdout}`
      );
    }
    return true;
  };

  // Check HEAD first so staged deletions (`git rm`) are still recognized and restorable from HEAD
  const inHead = await runGit(worktreePath, ['cat-file', '-e', `HEAD:${cleanRel}`]);
  if (inHead.exitCode === 0) {
    const fileStatus = await runGit(worktreePath, [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      lit(cleanRel),
    ]);
    if (fileStatus.exitCode !== 0) {
      throw new Error(`查询文件 Git 状态失败，已取消撤销：${fileStatus.stderr || fileStatus.stdout}`);
    }
    if (!fileStatus.stdout.trim()) {
      throw new Error('该文件改动已 Commit 到当前分支，单文件撤销仅支持未提交的工作区/暂存区改动');
    }
    await runGit(worktreePath, ['reset', 'HEAD', '--', lit(cleanRel)]);
    const coRes = await runGit(worktreePath, ['checkout', '--', lit(cleanRel)]);
    if (coRes.exitCode !== 0) {
      throw new Error(`撤销文件改动失败：${coRes.stderr || coRes.stdout}`);
    }
    await restoreOldPathIfNeeded();
    return { action: 'reverted', filePath: cleanRel };
  }

  // Newly added & staged file (or rename destination not present in HEAD) -> remove from index & working tree
  const lsRes = await runGit(worktreePath, ['ls-files', '--error-unmatch', '--', lit(cleanRel)]);
  if (lsRes.exitCode === 0) {
    const rmRes = await runGit(worktreePath, ['rm', '-f', '--', lit(cleanRel)]);
    if (rmRes.exitCode !== 0) {
      throw new Error(`移除新增暂存文件失败：${rmRes.stderr || rmRes.stdout}`);
    }
    const restoredOld = await restoreOldPathIfNeeded();
    return { action: restoredOld ? 'reverted' : 'deleted', filePath: cleanRel };
  }

  // Untracked regular file -> ONLY delete if Git explicitly reports this exact path as `??`
  // (protects gitignored local files like .env.local or non-diff files from accidental deletion)
  if (fs.existsSync(resolvedTarget)) {
    const st = fs.lstatSync(resolvedTarget);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error('单文件撤销不支持目录或符号链接');
    }
    const untrackedCheck = await runGit(worktreePath, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--',
      lit(cleanRel),
    ]);
    if (untrackedCheck.exitCode !== 0) {
      throw new Error(
        `核验未跟踪文件状态失败，为防误删已保留文件：${untrackedCheck.stderr || untrackedCheck.stdout}`
      );
    }
    const entries = untrackedCheck.stdout.split('\0').filter(Boolean);
    const isExactUntracked = entries.some((e) => e === `?? ${cleanRel}`);
    if (!isExactUntracked) {
      throw new Error(
        '该文件不在 Git 未跟踪变更列表中（可能已被 .gitignore 忽略或未发生改动），为防误删已拒绝单文件撤销'
      );
    }
    fs.unlinkSync(resolvedTarget);
    const restoredOld = await restoreOldPathIfNeeded();
    return { action: restoredOld ? 'reverted' : 'deleted', filePath: cleanRel };
  }
  throw new Error('文件不存在或已还原');
}

let cachedWindowsDesktopName: string | null | undefined;

function getWindowsDesktopName(): string | null {
  if (process.platform !== 'win32') return null;
  if (cachedWindowsDesktopName !== undefined) return cachedWindowsDesktopName;
  const script = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class CodeupDeskProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint threadId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  public static string Name() {
    uint need = 0;
    var sb = new StringBuilder(256);
    if (GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, sb, 256, out need)) {
      return sb.ToString();
    }
    return "";
  }
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Write-Output ([CodeupDeskProbe]::Name())
`.trim();
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { timeout: 6_000, windowsHide: true, encoding: 'utf8' }
    );
    const name = (res.stdout || '').trim();
    cachedWindowsDesktopName = name || null;
  } catch {
    cachedWindowsDesktopName = null;
  }
  return cachedWindowsDesktopName;
}

function assertInteractiveWindowsDesktop(actionLabel: string): void {
  if (process.platform !== 'win32') return;
  const desktop = getWindowsDesktopName();
  if (desktop && desktop.toLowerCase() !== 'default') {
    throw new Error(
      `当前 ${PORT} 服务运行在后台隔离桌面（${desktop}，通常是由 AI 助手终端启动），无法直接向你的 Windows 桌面弹出「${actionLabel}」窗口。请在自己的桌面使用相同端口和数据目录运行「启动工作台.cmd」接管服务。`
    );
  }
}

function runHiddenPowerShellScript(script: string): void {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      timeout: 8_000,
      windowsHide: true,
      encoding: 'utf8',
    }
  );
  if (res.error) {
    throw new Error(`启动系统程序失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(detail || `启动系统程序失败 (exit ${res.status})`);
  }
}

export function openWorktreeExternally(
  worktreePath: string,
  target: 'vscode' | 'explorer' | 'terminal'
): { launched: string; path: string } {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error('目标工作目录不存在或已被清理');
  }

  if (process.platform === 'win32') {
    const winPath = path.win32.resolve(worktreePath);
    const psPath = `'${winPath.replace(/'/g, "''")}'`;

    if (target === 'explorer') {
      assertInteractiveWindowsDesktop('资源管理器目录');
      const windirExplorer = path.join(process.env.WINDIR || 'C:\\Windows', 'explorer.exe');
      const explorerExe = fs.existsSync(windirExplorer) ? windirExplorer : 'explorer.exe';
      const child = spawn(explorerExe, [winPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => {
        // ignore async spawn errors after unref
      });
      child.unref();
      return { launched: 'explorer', path: winPath };
    }

    if (target === 'terminal') {
      assertInteractiveWindowsDesktop('终端');
      // Probe wt.exe via where.exe (hidden, zero PowerShell flash) and spawn directly when present.
      let wtExe = '';
      try {
        const probe = spawnSync('where.exe', ['wt.exe'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3_000,
        });
        if (probe.status === 0 && probe.stdout) {
          wtExe =
            probe.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .find(Boolean) || '';
        }
      } catch {
        // ignore probe error
      }
      if (wtExe) {
        const child = spawn(wtExe, ['-w', 'new', '-d', winPath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.on('error', () => {
          // ignore async spawn errors after unref
        });
        child.unref();
        return { launched: 'terminal', path: winPath };
      }
      runHiddenPowerShellScript(
        `Start-Process -FilePath 'powershell.exe' -WorkingDirectory ${psPath} -ArgumentList '-NoExit' -WindowStyle Normal`
      );
      return { launched: 'terminal', path: winPath };
    }

    // VS Code: spawn Code.exe directly without intermediate cmd/PowerShell wrapper
    const vscodeCandidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
      'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      'C:\\Program Files (x86)\\Microsoft VS Code\\Code.exe',
    ];
    const codeExe = vscodeCandidates.find((p) => fs.existsSync(p));
    if (codeExe) {
      const child = spawn(codeExe, [winPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => {
        // ignore async spawn errors after unref
      });
      child.unref();
    } else {
      runHiddenPowerShellScript(`
$p = ${psPath}
$code = Get-Command code.cmd, code.exe, code -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $code) { throw '未在本机 PATH 中找到 VS Code (code)' }
Start-Process -FilePath $code.Source -ArgumentList ('"' + $p + '"') -WindowStyle Hidden
`.trim());
    }
    return { launched: 'vscode', path: winPath };
  }

  if (process.platform === 'darwin') {
    const spawnDetached = (cmd: string, args: string[]) => {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => {
        // ignore async spawn errors after unref
      });
      child.unref();
    };
    if (target === 'vscode') {
      const codeRes = spawnSync('which', ['code'], { encoding: 'utf8' });
      const cmd = codeRes.status === 0 ? 'code' : 'open';
      const args = codeRes.status === 0 ? [worktreePath] : ['-a', 'Visual Studio Code', worktreePath];
      spawnDetached(cmd, args);
      return { launched: 'vscode', path: worktreePath };
    }
    if (target === 'terminal') {
      spawnDetached('open', ['-a', 'Terminal', worktreePath]);
      return { launched: 'terminal', path: worktreePath };
    }
    spawnDetached('open', [worktreePath]);
    return { launched: 'finder', path: worktreePath };
  }

  // Linux fallback
  const spawnDetachedLinux = (cmd: string, args: string[]) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // ignore async spawn errors after unref
    });
    child.unref();
  };
  if (target === 'vscode') {
    spawnDetachedLinux('code', [worktreePath]);
    return { launched: 'vscode', path: worktreePath };
  }
  if (target === 'terminal') {
    const candidates: Array<[string, string[]]> = [
      ['x-terminal-emulator', ['--working-directory', worktreePath]],
      ['gnome-terminal', ['--working-directory', worktreePath]],
      ['konsole', ['--workdir', worktreePath]],
      ['xfce4-terminal', ['--working-directory', worktreePath]],
    ];
    for (const [bin, args] of candidates) {
      if (spawnSync('which', [bin], { encoding: 'utf8' }).status === 0) {
        spawnDetachedLinux(bin, args);
        return { launched: bin, path: worktreePath };
      }
    }
    throw new Error('未检测到可用终端程序（x-terminal-emulator / gnome-terminal / konsole）');
  }
  spawnDetachedLinux('xdg-open', [worktreePath]);
  return { launched: 'xdg-open', path: worktreePath };
}

const SAFE_LOCAL_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

const MAX_LOCAL_IMAGE_BYTES = 25 * 1024 * 1024;

export interface ParsedLocalFileHref {
  filePath: string;
  line?: number;
  col?: number;
}

export function parseLocalFileHref(raw: string): ParsedLocalFileHref | null {
  let s = String(raw || '').trim();
  if (!s || s.includes('\0')) return null;
  if (/^(?:https?|mailto|javascript|vbscript|data):/i.test(s)) return null;
  if (s.startsWith('#')) return null;

  let line: number | undefined;
  let col: number | undefined;

  const hashIdx = s.indexOf('#');
  if (hashIdx >= 0) {
    const hash = s.slice(hashIdx + 1);
    s = s.slice(0, hashIdx);
    const m = hash.match(/^L?(\d+)(?:C(\d+))?/i);
    if (m) {
      line = Number(m[1]);
      if (m[2]) col = Number(m[2]);
    }
  }

  const qIdx = s.indexOf('?');
  if (qIdx >= 0) {
    s = s.slice(0, qIdx);
  }

  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/(?:localhost)?/i, '');
  }

  try {
    s = decodeURIComponent(s);
  } catch {
    // keep raw string if percent-encoding is malformed
  }

  if (/^\/+[A-Za-z]:[\\/]/.test(s)) {
    s = s.replace(/^\/+/, '');
  }
  // Git Bash / MSYS2 drive prefix on Windows: `/d/code/foo.png` -> `D:\code\foo.png`
  if (process.platform === 'win32') {
    const msysDrive = s.match(/^\/([A-Za-z])\/(.+)$/);
    if (msysDrive) {
      s = `${msysDrive[1].toUpperCase()}:/${msysDrive[2]}`;
    }
  }

  // Strip trailing :line or :line:col while preserving Windows drive letter (e.g. D:)
  const lineColMatch = s.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (lineColMatch && lineColMatch[1] && !/^[A-Za-z]$/.test(lineColMatch[1])) {
    s = lineColMatch[1];
    if (line === undefined) {
      line = Number(lineColMatch[2]);
      if (lineColMatch[3]) col = Number(lineColMatch[3]);
    }
  }

  s = s.trim();
  if (!s) return null;
  return { filePath: s, line, col };
}

function isRealPathInsideRoot(realFilePath: string, rootDir: string): boolean {
  if (!rootDir || !fs.existsSync(rootDir)) return false;
  const normFile = normalizePathForCompare(realFilePath);
  const normRoot = normalizePathForCompare(rootDir);
  if (!normFile || !normRoot) return false;
  const rel = path.relative(normRoot, normFile);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface ResolvedRunLocalFile {
  filePath: string;
  mimeType?: string;
  size?: number;
  line?: number;
  col?: number;
}

export function resolveAllowedRunLocalFile(opts: {
  runId: string;
  worktreePath?: string;
  repoLocalPath?: string;
  rawHref: string;
  kind: 'image' | 'code';
}): { ok: true; file: ResolvedRunLocalFile } | { ok: false; status: number; error: string } {
  const parsed = parseLocalFileHref(opts.rawHref);
  if (!parsed) {
    return { ok: false, status: 400, error: '无效的本地文件路径' };
  }

  const ext = path.extname(parsed.filePath).toLowerCase();
  if (opts.kind === 'image' && !SAFE_LOCAL_IMAGE_MIME[ext]) {
    return { ok: false, status: 400, error: '仅允许预览常见位图格式（png / jpg / webp / gif / bmp）' };
  }

  const runAssetsDir = path.join(RUN_ASSETS_DIR, opts.runId);
  const homeDir = os.homedir();
  const baseRoots = Array.from(
    new Set(
      [
        opts.worktreePath || '',
        opts.repoLocalPath || '',
        runAssetsDir,
        UPLOADS_DIR,
        os.tmpdir(),
        process.env.TEMP || '',
        process.env.TMP || '',
      ].filter((p) => Boolean(p && fs.existsSync(p)))
    )
  );

  const winTmpImageRoots: string[] = [];
  if (opts.kind === 'image' && process.platform === 'win32') {
    const driveRoots = new Set<string>(['C:\\']);
    for (const r of baseRoots) {
      const m = r.match(/^([A-Za-z]:)[\\/]/);
      if (m) driveRoots.add(`${m[1].toUpperCase()}\\`);
    }
    for (const drv of driveRoots) {
      const tmpDir = path.join(drv, 'tmp');
      if (fs.existsSync(tmpDir)) winTmpImageRoots.push(tmpDir);
    }
  }

  const allowedRoots =
    opts.kind === 'image'
      ? [
          ...baseRoots,
          ...winTmpImageRoots,
          path.join(homeDir, '.gemini'),
          path.join(homeDir, '.codex'),
          path.join(homeDir, '.claude'),
          path.join(homeDir, '.pi'),
        ].filter((p) => Boolean(p && fs.existsSync(p)))
      : baseRoots;

  const isWinAbs = /^[A-Za-z]:[\\/]/.test(parsed.filePath);
  const isAbs = isWinAbs || path.isAbsolute(parsed.filePath);

  const candidates: string[] = [];
  if (process.platform === 'win32' && /^\/tmp\/(.+)$/i.test(parsed.filePath)) {
    const relTmp = parsed.filePath.replace(/^\/tmp\//i, '');
    candidates.push(path.resolve(os.tmpdir(), relTmp));
    for (const tmpRoot of winTmpImageRoots) {
      candidates.push(path.resolve(tmpRoot, relTmp));
    }
  }
  if (isAbs) {
    candidates.push(path.resolve(parsed.filePath));
    // On Windows, a leading `/` like `/v2-dark-top.png` may actually be relative to worktree/repo root
    if (process.platform === 'win32' && !isWinAbs && /^\/[^/]/.test(parsed.filePath)) {
      const stripped = parsed.filePath.replace(/^\/+/, '');
      for (const root of baseRoots) {
        candidates.push(path.resolve(root, stripped));
      }
    }
  } else {
    for (const root of baseRoots) {
      candidates.push(path.resolve(root, parsed.filePath));
    }
  }

  let matchedRealPath = '';
  let sawExistingOutsideRoot = false;

  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    let realPath = '';
    try {
      realPath = fs.realpathSync(cand);
    } catch {
      continue;
    }
    const insideAllowed = allowedRoots.some((root) => isRealPathInsideRoot(realPath, root));
    if (!insideAllowed) {
      sawExistingOutsideRoot = true;
      continue;
    }
    matchedRealPath = realPath;
    break;
  }

  if (!matchedRealPath) {
    if (sawExistingOutsideRoot) {
      return { ok: false, status: 403, error: '安全限制：拒绝访问当前工作区与受信任目录之外的文件' };
    }
    return {
      ok: false,
      status: 404,
      error: opts.kind === 'image' ? '本地截图文件不存在或已被清理' : '本地文件不存在或已被清理',
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(matchedRealPath);
  } catch {
    return { ok: false, status: 404, error: '无法读取目标文件信息' };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 400, error: '目标路径不是常规文件' };
  }
  if (opts.kind === 'image') {
    const realExt = path.extname(matchedRealPath).toLowerCase();
    const mimeType = SAFE_LOCAL_IMAGE_MIME[realExt];
    if (!mimeType) {
      return { ok: false, status: 400, error: '目标文件不是受支持的图片格式' };
    }
    if (stat.size > MAX_LOCAL_IMAGE_BYTES) {
      return { ok: false, status: 413, error: '图片文件过大（上限 25 MB）' };
    }
    return {
      ok: true,
      file: {
        filePath: matchedRealPath,
        mimeType,
        size: stat.size,
      },
    };
  }

  return {
    ok: true,
    file: {
      filePath: matchedRealPath,
      line: parsed.line,
      col: parsed.col,
    },
  };
}

export function openFileInEditor(
  filePath: string,
  line?: number,
  col?: number
): { launched: string; path: string } {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('目标文件不存在或已被清理');
  }
  const hasLine = typeof line === 'number' && Number.isFinite(line) && line > 0;
  const hasCol = hasLine && typeof col === 'number' && Number.isFinite(col) && col > 0;

  if (process.platform === 'win32') {
    assertInteractiveWindowsDesktop('VS Code 文件定位');
    const winPath = path.win32.resolve(filePath);
    const gotoTarget = hasLine ? `${winPath}:${line}${hasCol ? `:${col}` : ''}` : winPath;
    const args = hasLine ? ['--goto', gotoTarget] : [winPath];
    const vscodeCandidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
      'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      'C:\\Program Files (x86)\\Microsoft VS Code\\Code.exe',
    ];
    const codeExe = vscodeCandidates.find((p) => fs.existsSync(p));
    if (codeExe) {
      const child = spawn(codeExe, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => {
        // ignore async spawn errors after unref
      });
      child.unref();
    } else {
      const psGoto = `'${gotoTarget.replace(/'/g, "''")}'`;
      const psArgList = hasLine ? `'--goto', ('"' + $p + '"')` : `('"' + $p + '"')`;
      runHiddenPowerShellScript(`
$p = ${psGoto}
$code = Get-Command code.cmd, code.exe, code -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $code) { throw '未在本机 PATH 中找到 VS Code (code)' }
Start-Process -FilePath $code.Source -ArgumentList @(${psArgList}) -WindowStyle Hidden
`.trim());
    }
    return { launched: 'vscode', path: gotoTarget };
  }

  const gotoTarget = hasLine ? `${filePath}:${line}${hasCol ? `:${col}` : ''}` : filePath;
  const args = hasLine ? ['--goto', gotoTarget] : [filePath];
  const spawnDetached = (cmd: string, cmdArgs: string[]) => {
    const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // ignore async spawn errors after unref
    });
    child.unref();
  };

  if (process.platform === 'darwin') {
    const codeRes = spawnSync('which', ['code'], { encoding: 'utf8' });
    if (codeRes.status === 0) {
      spawnDetached('code', args);
    } else {
      spawnDetached('open', ['-a', 'Visual Studio Code', filePath]);
    }
    return { launched: 'vscode', path: gotoTarget };
  }

  spawnDetached('code', args);
  return { launched: 'vscode', path: gotoTarget };
}

export async function pickLocalFolderDialog(): Promise<string | null> {
  if (process.platform === 'win32') {
    assertInteractiveWindowsDesktop('系统目录选择器');
    const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$owner.WindowState = 'Minimized'
$owner.ShowInTaskbar = $false
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择本地 Git 代码仓库目录（含 .git 文件夹）'
$dlg.ShowNewFolderButton = $false
$result = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
`.trim();
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return new Promise((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        err += chunk;
      });
      child.on('error', (e) => reject(new Error(`无法打开系统目录选择器：${e.message}`)));
      child.on('close', (code) => {
        const picked = out.trim();
        if (picked) {
          resolve(picked);
        } else if (code && code !== 0 && err.trim()) {
          reject(new Error(`打开目录选择器失败：${err.trim().slice(0, 200)}`));
        } else {
          resolve(null);
        }
      });
    });
  }

  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      const child = spawn(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "选择本地 Git 代码仓库目录")'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
      });
      child.on('close', (code) => {
        const picked = out.trim().replace(/\/+$/, '');
        resolve(code === 0 && picked ? picked : null);
      });
      child.on('error', () => resolve(null));
    });
  }

  // Linux: zenity or kdialog
  for (const [bin, args] of [
    ['zenity', ['--file-selection', '--directory', '--title=选择本地 Git 代码仓库目录']],
    ['kdialog', ['--getexistingdirectory', '.']],
  ] as const) {
    if (spawnSync('which', [bin], { encoding: 'utf8' }).status === 0) {
      return new Promise((resolve) => {
        const child = spawn(bin, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          out += chunk;
        });
        child.on('close', (code) => {
          const picked = out.trim();
          resolve(code === 0 && picked ? picked : null);
        });
        child.on('error', () => resolve(null));
      });
    }
  }
  throw new Error('当前系统不支持图形目录选择器，请直接粘贴本地仓库绝对路径');
}

export async function cleanupWorktree(
  repoLocalPath: string,
  worktreePath: string,
  branchName?: string,
  deleteBranch = false,
  options?: {
    force?: boolean;
    registeredRepoPaths?: string[];
    expectedRunId?: string;
    requireRegistry?: boolean;
    branchRules?: BranchProtectionRules;
  }
): Promise<{ removed: boolean; reason?: string }> {
  // CRITICAL SAFETY GUARDS: never delete any user repo, standalone repo, symlink, or unverified dir.
  if (!isManagedWorktreePath(worktreePath, repoLocalPath || undefined)) {
    return { removed: false, reason: 'not_managed_path' };
  }

  const hasRepo = Boolean(repoLocalPath && fs.existsSync(repoLocalPath));
  const dirExists = Boolean(worktreePath && fs.existsSync(worktreePath));

  if (dirExists) {
    // 1. Refuse if target overlaps ANY registered repository (resolved + realpath)
    const registeredPaths = options?.registeredRepoPaths ?? listRepos().map((r) => r.local_path);
    const targetNorm = normalizePathForCompare(worktreePath);
    for (const rp of registeredPaths) {
      if (!rp) continue;
      const repoNorm = normalizePathForCompare(rp);
      if (
        targetNorm === repoNorm ||
        targetNorm.startsWith(`${repoNorm}${path.sep}`) ||
        repoNorm.startsWith(`${targetNorm}${path.sep}`)
      ) {
        return { removed: false, reason: 'registered_repo_protected' };
      }
    }

    // 2. Must be a non-symlink directory with a regular `.git` file starting with `gitdir:`
    if (!isLinkedWorktreeDir(worktreePath)) {
      return { removed: false, reason: 'not_linked_worktree' };
    }

    // 3. Must be explicitly registered as a linked worktree (index >= 1) of the expected main repo
    if (!hasRepo) {
      return { removed: false, reason: 'repo_missing' };
    }
    const registeredInRepo = await isRegisteredWorktreeOfRepo(repoLocalPath, worktreePath);
    if (!registeredInRepo) {
      return { removed: false, reason: 'unverified_ownership' };
    }

    // 4. Verify workbench creation registry + per-worktree random admin token (prevents old run A
    //    from deleting a path reused by external/another worktree B in the exact same repo!)
    const regEntry = getWorktreeRegistryEntry(worktreePath);
    const requireRegistry = options?.requireRegistry !== false;
    const repoIdentity = await getRepoIdentityFingerprint(repoLocalPath);
    const repoCommonOnly = await getGitCommonDir(repoLocalPath);
    if (requireRegistry && !regEntry) {
      return { removed: false, reason: 'unverified_ownership' };
    }
    if (regEntry) {
      if (options?.expectedRunId && regEntry.runId && regEntry.runId !== options.expectedRunId) {
        return { removed: false, reason: 'run_ownership_mismatch' };
      }
      if (regEntry.repoCommonDir) {
        const identityMatches =
          regEntry.repoCommonDir === repoIdentity || regEntry.repoCommonDir === repoCommonOnly;
        if (!identityMatches) {
          return { removed: false, reason: 'unverified_ownership' };
        }
      }
      if (requireRegistry) {
        const actualToken = readWorktreeOwnerToken(worktreePath);
        if (!regEntry.worktreeToken || !actualToken || actualToken !== regEntry.worktreeToken) {
          return { removed: false, reason: 'worktree_token_mismatch' };
        }
      }
    }

    // 5. For automatic/batch cleanup (force !== true), refuse if git-dirty OR locally modified/new ignored files exist
    const force = options?.force === true;
    if (!force && ((await hasDirtyWorktree(worktreePath)) || (await hasLocalIgnoredChanges(worktreePath)))) {
      return { removed: false, reason: 'dirty' };
    }

    // Only unlink the exact untracked `node_modules` junctions that Codeup Auto mounted (NEVER tracked or user-replaced symlinks!)
    if (regEntry && regEntry.linkedNodeModules.length > 0) {
      await unlinkRecordedWorktreeNodeModules(worktreePath, regEntry.linkedNodeModules, repoLocalPath);
    } else if (force && !regEntry) {
      // Legacy pre-registry worktree explicit force cleanup: safely unlink untracked root node_modules junction pointing to main repo
      await unlinkRecordedWorktreeNodeModules(worktreePath, ['node_modules'], repoLocalPath);
    }

    const removeArgs = force
      ? ['worktree', 'remove', '--force', worktreePath]
      : ['worktree', 'remove', worktreePath];
    const rmRes = await runGit(repoLocalPath, removeArgs, 30_000);
    if (rmRes.exitCode !== 0 || fs.existsSync(worktreePath)) {
      // NEVER fall back to destructive recursive fs.rmSync when git worktree remove rejects
      return {
        removed: false,
        reason: rmRes.stderr.trim() || rmRes.stdout.trim() || 'git_worktree_remove_failed',
      };
    }
    deleteWorktreeRegistryEntry(worktreePath);
    if (hasRepo) {
      await runGit(repoLocalPath, ['worktree', 'prune']);
      if (
        deleteBranch &&
        branchName &&
        isSafeBranchName(branchName) &&
        !isProtectedBranch(branchName, options?.branchRules)
      ) {
        await runGit(repoLocalPath, ['branch', '-D', branchName]);
      }
    }
    return { removed: true };
  }

  // Worktree directory is already gone on disk: only prune stale worktree metadata and NEVER
  // force-delete a local branch by name when the directory is missing (a newer branch with the
  // same name could hold unrelated unpushed commits).
  deleteWorktreeRegistryEntry(worktreePath);
  if (hasRepo) {
    await runGit(repoLocalPath, ['worktree', 'prune']);
  }
  return { removed: true };
}
