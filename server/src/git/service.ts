import crypto from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isHardProtectedBranch,
  isProtectedBranch,
  isReleaseBranch,
  normalizeBranchName,
  WORKTREES_DIR,
} from '../config.js';
import type { RepoRecord } from '../db/index.js';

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
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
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
  error?: string;
  currentBranch?: string;
  branches?: string[];
  remoteUrl?: string;
  hasDevelop?: boolean;
  isDirty?: boolean;
}

export async function inspectGitRepo(localPath: string): Promise<RepoInspection> {
  if (!localPath || !fs.existsSync(localPath)) {
    return { valid: false, error: '路径不存在' };
  }
  const top = await runGit(localPath, ['rev-parse', '--is-inside-work-tree']);
  if (top.exitCode !== 0 || top.stdout.trim() !== 'true') {
    return { valid: false, error: '该目录不是有效的 Git 仓库' };
  }

  const [branchRes, listRes, remoteRes, statusRes] = await Promise.all([
    runGit(localPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(localPath, ['branch', '-a', '--format=%(refname:short)']),
    runGit(localPath, ['remote', 'get-url', 'origin']),
    runGit(localPath, ['status', '--porcelain']),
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
    currentBranch: branchRes.stdout.trim(),
    branches,
    remoteUrl: remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : '',
    hasDevelop,
    isDirty: statusRes.stdout.trim().length > 0,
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
  options?: { baseBranch?: string; refreshRemote?: boolean }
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
        isHardProtected: isHardProtectedBranch(name),
        isReleaseBranch: isReleaseBranch(name),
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
  const res = await runGit(worktreePath, ['status', '--porcelain'], 10_000);
  if (res.exitCode !== 0) return true;
  return res.stdout.trim().length > 0;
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
  worktreePath: string
): Promise<string> {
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
  for (const cand of candidates) {
    if (!ignoredInTarget.has(cand.relPosix)) {
      skippedUnignoredCount++;
      continue;
    }
    copyIgnoredFileSafe(cand.srcFile, cand.dstFile, cand.displayLabel, budget);
  }

  // 2. Link all **/node_modules via zero-copy NTFS junctions (only where parent dir exists in worktree)
  let linkedNodeModules = 0;
  const sortedNm = Array.from(nodeModulesRelPaths).sort((a, b) => a.length - b.length);
  for (const rel of sortedNm) {
    const src = path.join(repoLocalPath, rel);
    const dst = path.join(worktreePath, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    if (!fs.existsSync(path.dirname(dst))) continue;
    try {
      const stat = fs.lstatSync(src);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
      linkedNodeModules++;
    } catch {
      // non-fatal
    }
  }

  const notes: string[] = [];
  if (linkedNodeModules > 0) {
    notes.push(`已秒级挂载 ${linkedNodeModules} 处 node_modules`);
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
  return notes.join(' · ');
}

function unlinkAllSymlinksInside(dir: string, depth = 0): void {
  if (depth > 12) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.name === '.git') continue;
    const full = path.join(dir, ent.name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        fs.unlinkSync(full);
      } else if (st.isDirectory()) {
        unlinkAllSymlinksInside(full, depth + 1);
      }
    } catch {
      // ignore individual unlink errors
    }
  }
}

export async function createTaskWorktree(
  repo: RepoRecord,
  workitemSerial: string,
  runId: string,
  customBaseBranch?: string
): Promise<{ worktreePath: string; branchName: string; baseBranch: string; baseRef: string; fetchNote: string }> {
  const baseBranch = normalizeBranchName(customBaseBranch || repo.base_branch || 'develop') || 'develop';
  if (!isSafeBranchName(baseBranch)) {
    throw new Error(`基准分支名称无效："${baseBranch}"`);
  }
  if (isProtectedBranch(baseBranch)) {
    throw new Error(`基准分支 "${baseBranch}" 属于受保护发布分支，禁止作为 AI 自动拉取基准。请使用 develop 或开发分支。`);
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
    if (curHead && isProtectedBranch(curHead)) {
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
  if (!isSafeBranchName(branchName) || isProtectedBranch(branchName)) {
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

  const addRes = await runGit(
    repo.local_path,
    ['worktree', 'add', '-b', branchName, worktreePath, baseRef],
    30_000
  );
  if (addRes.exitCode !== 0) {
    throw new Error(`创建 git worktree 失败：${addRes.stderr || addRes.stdout}`);
  }

  const syncNote = await syncGitIgnoredToWorktree(repo.local_path, worktreePath);
  if (syncNote) {
    fetchNote += ` · ${syncNote}`;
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
  customBaseBranch?: string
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
  const currentBranch = (inspection.currentBranch || '').trim() || 'HEAD';
  if (mode === 'execute' && isProtectedBranch(currentBranch)) {
    throw new Error(
      `硬护栏拦截：主目录当前位于受保护分支 "${currentBranch}"，禁止直接编码执行！请先切换到 develop 或你的个人开发分支，或改用「隔离 Worktree」模式。`
    );
  }
  const normalizedCustom = normalizeBranchName(customBaseBranch || repo.base_branch || 'develop');
  const baseBranch = normalizedCustom && isSafeBranchName(normalizedCustom) ? normalizedCustom : 'develop';
  return {
    worktreePath: repo.local_path,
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

export interface WorktreeDiffResult {
  exists: boolean;
  branchName: string;
  hasUncommitted: boolean;
  commitCountAhead: number;
  files: DiffFileItem[];
  patch: string;
  statusText: string;
  truncated?: boolean;
}

export async function getWorktreeDiff(
  worktreePath: string,
  baseBranch: string
): Promise<WorktreeDiffResult> {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return {
      exists: false,
      branchName: '',
      hasUncommitted: false,
      commitCountAhead: 0,
      files: [],
      patch: '',
      statusText: '',
    };
  }

  const [branchRes, statusRes] = await Promise.all([
    runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(worktreePath, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall']),
  ]);

  // Preserve leading status column space on line 1 (e.g. " M src/file.ts")
  const statusText = statusRes.stdout.replace(/[\r\n]+$/, '');
  const hasUncommitted = statusText.trim().length > 0;

  // Determine merge base for full branch diff
  let compareRef = 'HEAD';
  let commitCountAhead = 0;
  for (const candidate of [`origin/${baseBranch}`, baseBranch]) {
    const mb = await runGit(worktreePath, ['merge-base', candidate, 'HEAD']);
    if (mb.exitCode === 0 && mb.stdout.trim()) {
      compareRef = mb.stdout.trim();
      const cnt = await runGit(worktreePath, ['rev-list', '--count', `${compareRef}..HEAD`]);
      if (cnt.exitCode === 0) commitCountAhead = Number(cnt.stdout.trim()) || 0;
      break;
    }
  }

  // Tracked diff (committed + unstaged + staged relative to merge-base) using NUL-delimited -z output
  // so paths with spaces, Chinese UTF-8 chars, and renames are parsed losslessly.
  const [numstatRes, nameStatusRes, diffRes] = await Promise.all([
    runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--numstat', '-z', compareRef]),
    runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', compareRef]),
    runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-color', compareRef]),
  ]);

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

  // Include untracked files in file list & patch preview
  const untrackedLines = statusText
    .split(/\r?\n/)
    .filter((l) => l.startsWith('?? '))
    .map((l) => l.slice(3).trim().replace(/^"|"$/g, ''));

  for (const rel of untrackedLines) {
    const full = path.join(worktreePath, rel);
    let lineCount = 0;
    if (patch.length >= MAX_PATCH) {
      truncated = true;
    } else {
      try {
        const stat = fs.lstatSync(full);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size < 200_000) {
          const buf = fs.readFileSync(full);
          const isBinary = buf.subarray(0, 8192).includes(0);
          if (isBinary) {
            patch += `\ndiff --git a/${rel} b/${rel}\nnew file (binary)\n`;
          } else {
            const content = buf.toString('utf8');
            const lines = content.split(/\r?\n/);
            lineCount = lines.length;
            patch += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lineCount} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
          }
        } else {
          patch += `\ndiff --git a/${rel} b/${rel}\nnew file (binary or >200KB)\n`;
        }
      } catch {
        // ignore unreadable file
      }
    }
    filesMap.set(rel, { path: rel, status: 'A', additions: lineCount, deletions: 0 });
  }

  // Cap huge patches so browser stays snappy
  if (patch.length > MAX_PATCH) {
    truncated = true;
    patch = `${patch.slice(0, MAX_PATCH)}\n\n... [Diff 过长，已截断前 250KB，完整改动请在本地 Git 工具查看]`;
  }

  return {
    exists: true,
    branchName: branchRes.stdout.trim(),
    hasUncommitted,
    commitCountAhead,
    files: Array.from(filesMap.values()),
    patch,
    statusText,
    truncated,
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
      windowsHide: true,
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

export async function commitAndPushWorktree(
  worktreePath: string,
  branchName: string,
  commitMessage: string,
  shouldPush: boolean
): Promise<{ committed: boolean; pushed: boolean; commitHash: string; output: string }> {
  const requestedBranch = normalizeBranchName(branchName);
  if (requestedBranch && isProtectedBranch(requestedBranch)) {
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
  if (isProtectedBranch(actualBranch)) {
    throw new Error(`硬护栏拦截：工作目录当前实际位于受保护分支 "${actualBranch}"，禁止自动提交或推送`);
  }
  if (requestedBranch && actualBranch !== requestedBranch) {
    throw new Error(
      `硬护栏拦截：工作目录当前实际位于分支 "${actualBranch}"，与任务记录分支 "${requestedBranch}" 不一致，已阻止提交/推送以防误推错分支。请先切回 "${requestedBranch}" 或新建任务。`
    );
  }

  const logs: string[] = [];
  let committed = false;

  const statusRes = await runGit(worktreePath, ['status', '--porcelain']);
  if (statusRes.stdout.trim()) {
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
    const commitRes = await runGit(
      worktreePath,
      ['commit', '-m', commitMessage.trim()],
      300_000
    );
    if (commitRes.exitCode !== 0) {
      const detail = formatGitFailureOutput(commitRes);
      let recoveryNote = '';
      try {
        const [afterStatusRes, afterStashRes] = await Promise.all([
          runGit(worktreePath, ['status', '--porcelain']),
          runGit(worktreePath, ['stash', 'list', '-n', '1', '--format=%H %gs']),
        ]);
        const afterStatus = afterStatusRes.stdout.trim();
        const afterStashTop = afterStashRes.exitCode === 0 ? afterStashRes.stdout.trim() : '';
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
    committed = true;
    logs.push(commitRes.stdout.trim());
  } else {
    logs.push('工作区无新未提交改动，跳过 git commit');
  }

  const revRes = await runGit(worktreePath, ['rev-parse', '--short', 'HEAD']);
  const commitHash = revRes.stdout.trim();

  let pushed = false;
  if (shouldPush) {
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
}

export interface MergeBranchesLocalResult {
  sourceBranch: string;
  targetBranch: string;
  pushed: boolean;
  restoredBranch?: string;
  output: string;
}

const activeRepoMerges = new Set<string>();

export async function mergeBranchesLocal(
  options: MergeBranchesLocalOptions
): Promise<MergeBranchesLocalResult> {
  const repoLocalPath = options.repoLocalPath;
  if (!repoLocalPath || !fs.existsSync(repoLocalPath)) {
    throw new Error('本地主仓库路径不存在');
  }
  const repoLockKey =
    process.platform === 'win32'
      ? path.resolve(repoLocalPath).toLowerCase()
      : path.resolve(repoLocalPath);
  if (activeRepoMerges.has(repoLockKey)) {
    throw new Error('当前仓库正在执行另一项分支合并，请等待其完成后重试');
  }
  activeRepoMerges.add(repoLockKey);
  try {
    return await mergeBranchesLocalImpl(options);
  } finally {
    activeRepoMerges.delete(repoLockKey);
  }
}

async function mergeBranchesLocalImpl(
  options: MergeBranchesLocalOptions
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
  if (isHardProtectedBranch(targetBranch)) {
    throw new Error(
      `硬护栏拦截：禁止自动合并到受保护主干/生产分支 "${targetBranch}"（main / master / prod/*）`
    );
  }
  if (isReleaseBranch(targetBranch) && !options.allowReleaseTarget) {
    throw new Error(
      `目标分支 "${targetBranch}" 属于 release/* 发布分支，可能触发自动发版流水线，请在确认弹窗中二次确认后继续`
    );
  }
  if (isHardProtectedBranch(sourceBranch)) {
    throw new Error(`源分支 "${sourceBranch}" 属于受保护主干/生产分支，不支持作为本次合并来源`);
  }

  // Ensure source worktree (if separate from main repo) has no uncommitted changes
  if (
    options.sourceWorktreePath &&
    fs.existsSync(options.sourceWorktreePath) &&
    path.resolve(options.sourceWorktreePath).toLowerCase() !==
      path.resolve(repoLocalPath).toLowerCase()
  ) {
    const wtStatus = await runGit(options.sourceWorktreePath, ['status', '--porcelain']);
    if (wtStatus.stdout.trim()) {
      throw new Error(
        `源分支工作目录（${sourceBranch}）还有未提交改动，请先点击「仅本地 Commit」或「Commit 并推送」后再执行合并`
      );
    }
  }

  // Ensure main repo working tree is clean before switching branches
  const statusRes = await runGit(repoLocalPath, ['status', '--porcelain']);
  if (statusRes.stdout.trim()) {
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
      ? sourceBranch
      : hasRemoteSource && hasRemoteSource.exitCode === 0
        ? `origin/${sourceBranch}`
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
    const backRes = await runGit(repoLocalPath, ['checkout', prevBranch]);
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
    const coRes = await runGit(repoLocalPath, ['checkout', targetBranch]);
    if (coRes.exitCode !== 0) {
      throw new Error(`切换到目标分支 ${targetBranch} 失败：${coRes.stderr || coRes.stdout}`);
    }
    logs.push(`已切换到 ${targetBranch}`);

    // Fast-forward local target with origin/<targetBranch> if available so push won't reject
    if (hasRemoteTarget.exitCode === 0) {
      const ffRes = await runGit(repoLocalPath, ['merge', '--ff-only', `origin/${targetBranch}`]);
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
      '-b',
      targetBranch,
      '--track',
      `origin/${targetBranch}`,
    ]);
    if (coRes.exitCode !== 0) {
      throw new Error(`检出远程分支 origin/${targetBranch} 失败：${coRes.stderr || coRes.stdout}`);
    }
    logs.push(`已基于 origin/${targetBranch} 创建并切换到本地分支 ${targetBranch}`);
  } else {
    throw new Error(`未找到目标分支 "${targetBranch}"（本地与 origin 均不存在，请先点击刷新分支或核对分支名）`);
  }

  const aheadRes = await runGit(repoLocalPath, [
    'rev-list',
    '--count',
    `${targetBranch}..${mergeSourceRef}`,
  ]);
  const commitsToMerge = aheadRes.exitCode === 0 ? Number(aheadRes.stdout.trim()) : -1;
  let skippedMergePushOnly = false;
  if (commitsToMerge === 0) {
    // Allow retrying push ONLY if a previous local merge of THIS source branch already succeeded
    // (both targetBranch and mergeSourceRef are ahead of origin/targetBranch)
    let targetAheadOfOrigin = 0;
    let sourceAheadOfOrigin = 0;
    if (pushTarget && hasRemoteTarget.exitCode === 0) {
      const [unpushedRes, srcAheadOriginRes] = await Promise.all([
        runGit(repoLocalPath, ['rev-list', '--count', `origin/${targetBranch}..${targetBranch}`]),
        runGit(repoLocalPath, ['rev-list', '--count', `origin/${targetBranch}..${mergeSourceRef}`]),
      ]);
      targetAheadOfOrigin = unpushedRes.exitCode === 0 ? Number(unpushedRes.stdout.trim()) || 0 : 0;
      sourceAheadOfOrigin =
        srcAheadOriginRes.exitCode === 0 ? Number(srcAheadOriginRes.stdout.trim()) || 0 : 0;
    }
    if (targetAheadOfOrigin > 0 && sourceAheadOfOrigin > 0) {
      skippedMergePushOnly = true;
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
    const mergeRes = await runGit(
      repoLocalPath,
      [
        'merge',
        '--no-ff',
        mergeSourceRef,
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
  }

  if (pushTarget) {
    const pushRes = await runGit(repoLocalPath, ['push', '-u', 'origin', targetBranch], 120_000);
    if (pushRes.exitCode !== 0) {
      const restored = await restorePrevBranchIfNeeded();
      throw new Error(
        `已本地合并 ${sourceBranch} → ${targetBranch}${restored ? `（主仓库已切回 ${restored}）` : ''}，但推送 origin/${targetBranch} 失败（重试「合并并推送」可直接补推）：\n${formatGitFailureOutput(pushRes)}`
      );
    }
    logs.push(`已推送 origin/${targetBranch}`);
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
  const cleanRel = relFilePath.replace(/\\/g, '/').trim().replace(/^\.\//, '');
  const segments = cleanRel.split('/').filter((s) => s.length > 0);
  if (
    !cleanRel ||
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

  const restoreOldPathIfNeeded = async (): Promise<boolean> => {
    if (!cleanOld || cleanOld === cleanRel) return false;
    const oldInHead = await runGit(worktreePath, ['cat-file', '-e', `HEAD:${cleanOld}`]);
    if (oldInHead.exitCode !== 0) return false;
    await runGit(worktreePath, ['reset', 'HEAD', '--', lit(cleanOld)]);
    const oldCo = await runGit(worktreePath, ['checkout', '--', lit(cleanOld)]);
    if (oldCo.exitCode !== 0) {
      throw new Error(`还原重命名原文件 ${cleanOld} 失败：${oldCo.stderr || oldCo.stdout}`);
    }
    return true;
  };

  // Check HEAD first so staged deletions (`git rm`) are still recognized and restorable from HEAD
  const inHead = await runGit(worktreePath, ['cat-file', '-e', `HEAD:${cleanRel}`]);
  if (inHead.exitCode === 0) {
    const fileStatus = await runGit(worktreePath, ['status', '--porcelain', '--', lit(cleanRel)]);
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

  // Untracked regular file -> delete single file safely (never recursive directory deletion)
  if (fs.existsSync(resolvedTarget)) {
    const st = fs.lstatSync(resolvedTarget);
    if (!st.isFile()) {
      throw new Error('单文件撤销不支持目录或特殊文件');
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
      `当前 4318 服务运行在后台隔离桌面（${desktop}，通常是由 AI 助手终端启动），无法直接向你的 Windows 桌面弹出「${actionLabel}」窗口。请双击项目目录中的「启动工作台.cmd」由你自己桌面接管启动 4318 服务，即可正常弹窗。`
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
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.stderr.on('data', (d: Buffer) => {
        err += d.toString('utf8');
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
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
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
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString('utf8');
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
  deleteBranch = false
): Promise<void> {
  // CRITICAL SAFETY GUARD: never delete the user's real main repository or any path outside .data/worktrees
  if (!isManagedWorktreePath(worktreePath, repoLocalPath || undefined)) {
    return;
  }

  const hasRepo = Boolean(repoLocalPath && fs.existsSync(repoLocalPath));
  if (worktreePath && fs.existsSync(worktreePath)) {
    // Always unlink ALL symlink/junction directories (root + monorepo sub-package node_modules) FIRST
    // so main repo's node_modules are NEVER touched by git worktree remove or fs.rmSync.
    unlinkAllSymlinksInside(worktreePath);

    if (hasRepo) {
      await runGit(repoLocalPath, ['worktree', 'remove', '--force', worktreePath]);
    }
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
  if (hasRepo) {
    await runGit(repoLocalPath, ['worktree', 'prune']);
    if (deleteBranch && branchName && isSafeBranchName(branchName) && !isProtectedBranch(branchName)) {
      await runGit(repoLocalPath, ['branch', '-D', branchName]);
    }
  }
}
