import fs from 'node:fs';
import path from 'node:path';
import {
  isProtectedBranch,
  normalizeBranchName,
  normalizePathForCompare,
  type BranchProtectionRules,
} from '../config.js';
import { formatGitFailureOutput, runGit } from './exec.js';
import {
  getGitCommonDir,
  getRepoIdentityFingerprint,
  inspectGitRepo,
  matchesRepoIdentityFingerprint,
} from './repo.js';

export interface GitStatusFileEntry {
  status: string;
  path: string;
  oldPath?: string;
}

export interface GitWorkspaceStatus {
  state: 'clean' | 'dirty' | 'error';
  path: string;
  branch?: string;
  files: GitStatusFileEntry[];
  totalFiles: number;
  error?: string;
  timedOut?: boolean;
}

export interface GitWorktreeInfo {
  path: string;
  isMain: boolean;
  headSha?: string;
  branchRef?: string;
  branchName?: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockReason?: string;
  prunable: boolean;
  pruneReason?: string;
}

export async function inspectGitWorkspaceStatus(
  worktreePath: string,
  maxFiles = 10,
  timeoutMs = 15_000
): Promise<GitWorkspaceStatus> {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return {
      state: 'error',
      path: worktreePath || '',
      files: [],
      totalFiles: 0,
      error: '目录不存在',
    };
  }
  // Pass --porcelain=v1 -z with --untracked-files=all and --ignore-submodules=none so local
  // git config can never hide new files and spaces/Unicode/renames parse losslessly.
  const res = await runGit(
    worktreePath,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    timeoutMs
  );
  if (res.exitCode !== 0) {
    let error = formatGitFailureOutput(res) || `git status 退出码 ${res.exitCode}`;
    if (res.executionError === 'timeout' || res.timedOut) {
      error = `git status 执行超时（${Math.round(timeoutMs / 1000)} 秒）`;
    } else if (res.executionError === 'max-buffer' || /maxBuffer/i.test(res.stderr)) {
      error = 'git status 输出超出缓冲区上限（未提交或未忽略文件过多）';
    } else if (res.executionError === 'spawn' || res.executionError === 'signal') {
      error = `git status 进程执行异常（${res.executionError}）：${error}`;
    }
    return {
      state: 'error',
      path: worktreePath,
      files: [],
      totalFiles: 0,
      error,
      timedOut: Boolean(res.timedOut),
    };
  }

  const stdout = res.stdout;
  if (stdout.length === 0) {
    return { state: 'clean', path: worktreePath, files: [], totalFiles: 0 };
  }

  const tokens = stdout.split('\0');
  const end =
    tokens.length > 0 && tokens[tokens.length - 1] === '' ? tokens.length - 1 : tokens.length;
  const files: GitStatusFileEntry[] = [];
  let totalFiles = 0;

  for (let i = 0; i < end; i++) {
    const entry = tokens[i];
    if (!entry) {
      return {
        state: 'error',
        path: worktreePath,
        files: [],
        totalFiles: 0,
        error: '无法解析 git status 输出（遇到异常空记录）',
      };
    }
    if (entry.length < 4 || entry[2] !== ' ') {
      return {
        state: 'error',
        path: worktreePath,
        files: [],
        totalFiles: 0,
        error: '无法解析 git status 输出（异常记录格式）',
      };
    }
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    let oldPath: string | undefined;
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      if (i + 1 >= end) {
        return {
          state: 'error',
          path: worktreePath,
          files: [],
          totalFiles: 0,
          error: '无法解析 git status 重命名/复制记录（缺少原路径）',
        };
      }
      oldPath = tokens[++i];
    }
    totalFiles += 1;
    if (files.length < maxFiles) {
      files.push(oldPath !== undefined ? { status, path: filePath, oldPath } : { status, path: filePath });
    }
  }

  return {
    state: totalFiles > 0 ? 'dirty' : 'clean',
    path: worktreePath,
    files,
    totalFiles,
  };
}

export async function hasDirtyWorktree(worktreePath: string): Promise<boolean> {
  if (!worktreePath || !fs.existsSync(worktreePath)) return false;
  const st = await inspectGitWorkspaceStatus(worktreePath, 1, 10_000);
  // Fail closed for GC / destructive cleanup guards whenever status cannot be verified clean
  return st.state !== 'clean';
}

export function resolveWorktreeGitAdminDir(worktreePath: string): string {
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

export function writeWorktreeOwnerToken(worktreePath: string, token: string): boolean {
  const adminDir = resolveWorktreeGitAdminDir(worktreePath);
  if (!adminDir) return false;
  try {
    fs.writeFileSync(path.join(adminDir, WORKTREE_OWNER_TOKEN_FILENAME), token, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export type OwnerTokenReadResult =
  | { state: 'present'; token: string }
  | { state: 'missing' }
  | { state: 'error'; error: string };

export function readWorktreeOwnerTokenStrict(worktreePath: string): OwnerTokenReadResult {
  const adminDir = resolveWorktreeGitAdminDir(worktreePath);
  if (!adminDir) return { state: 'error', error: '无法解析 worktree admin 目录' };
  const tokenFile = path.join(adminDir, WORKTREE_OWNER_TOKEN_FILENAME);
  try {
    const raw = fs.readFileSync(tokenFile, 'utf8').trim();
    return raw ? { state: 'present', token: raw } : { state: 'error', error: '归属令牌文件为空' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { state: 'missing' };
    return {
      state: 'error',
      error: `读取归属令牌失败（${code || (err instanceof Error ? err.message : String(err))}）`,
    };
  }
}

export function readWorktreeOwnerToken(worktreePath: string): string {
  const res = readWorktreeOwnerTokenStrict(worktreePath);
  return res.state === 'present' ? res.token : '';
}

export function parseWorktreeListPorcelainZ(stdout: string, requireNulTerminator = true): GitWorktreeInfo[] {
  if (!stdout) return [];
  if (requireNulTerminator && !stdout.endsWith('\0')) {
    throw new Error('git worktree list 输出缺少 NUL 终止符（可能被截断）');
  }
  const records: GitWorktreeInfo[] = [];
  let current: GitWorktreeInfo | null = null;
  const flush = () => {
    if (current) {
      if (!current.path) {
        throw new Error('git worktree list 包含空路径记录');
      }
      if (!current.headSha && !current.bare && !current.prunable) {
        throw new Error(`git worktree list 记录不完整（缺少 HEAD/bare/prunable）：${current.path}`);
      }
      records.push(current);
      current = null;
    }
  };
  const tokens = stdout.split('\0');
  const limit = stdout.endsWith('\0') ? tokens.length - 1 : tokens.length;
  for (let i = 0; i < limit; i++) {
    const token = tokens[i];
    if (token === '') {
      flush();
      continue;
    }
    if (token.startsWith('worktree ')) {
      flush();
      const wtPath = token.slice('worktree '.length);
      if (!wtPath) {
        throw new Error('git worktree list 包含空的 worktree 路径字段');
      }
      current = {
        // Keep path verbatim without .trim() so trailing spaces or unusual characters are preserved
        path: wtPath,
        isMain: records.length === 0,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) {
      throw new Error(`git worktree list 输出格式异常（在 worktree 记录前出现字段：${token.slice(0, 40)}）`);
    }
    if (token.startsWith('HEAD ')) {
      current.headSha = token.slice('HEAD '.length).trim();
    } else if (token.startsWith('branch ')) {
      const ref = token.slice('branch '.length);
      current.branchRef = ref;
      if (ref.startsWith('refs/heads/')) {
        current.branchName = ref.slice('refs/heads/'.length);
      }
    } else if (token === 'detached') {
      current.detached = true;
    } else if (token === 'bare') {
      current.bare = true;
    } else if (token === 'locked' || token.startsWith('locked ')) {
      current.locked = true;
      current.lockReason = token.length > 7 ? token.slice(7).trim() : undefined;
    } else if (token === 'prunable' || token.startsWith('prunable ')) {
      current.prunable = true;
      current.pruneReason = token.length > 9 ? token.slice(9).trim() : undefined;
    }
  }
  flush();
  return records;
}

export async function listGitWorktrees(repoLocalPath: string): Promise<GitWorktreeInfo[]> {
  if (!repoLocalPath || !fs.existsSync(repoLocalPath)) {
    throw new Error(`无法列出 Git Worktree：目录不存在（${repoLocalPath || '空路径'}）`);
  }
  const zRes = await runGit(repoLocalPath, ['worktree', 'list', '--porcelain', '-z'], 10_000);
  if (zRes.exitCode === 0 && !zRes.executionError) {
    const parsed = parseWorktreeListPorcelainZ(zRes.stdout, true);
    if (parsed.length === 0 || !parsed[0].isMain || !parsed[0].path || (!parsed[0].headSha && !parsed[0].bare)) {
      throw new Error('无法列出 Git Worktree：输出为空或缺少有效主工作区记录');
    }
    return parsed;
  }
  // Fallback strictly when older Git rejects `-z` (Git < 2.36); fail closed on quoted/escaped paths
  if (!zRes.executionError && (zRes.exitCode === 129 || /unknown option|unknown switch/i.test(zRes.stderr))) {
    const plainRes = await runGit(repoLocalPath, ['worktree', 'list', '--porcelain'], 10_000);
    if (plainRes.exitCode !== 0 || plainRes.executionError) {
      throw new Error(`无法列出 Git Worktree：${formatGitFailureOutput(plainRes) || 'git worktree list 失败'}`);
    }
    const normalizedTokens: string[] = [];
    for (const line of plainRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        const rawPath = line.slice('worktree '.length);
        if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
          throw new Error(
            '当前 Git 版本过旧（不支持 worktree list -z）且存在含特殊字符的 Worktree 路径，请升级 Git 后重试'
          );
        }
      }
      normalizedTokens.push(line);
    }
    const parsed = parseWorktreeListPorcelainZ(normalizedTokens.join('\0'), false);
    if (parsed.length === 0 || !parsed[0].isMain || !parsed[0].path || (!parsed[0].headSha && !parsed[0].bare)) {
      throw new Error('无法列出 Git Worktree：输出为空或缺少有效主工作区记录');
    }
    return parsed;
  }
  throw new Error(`无法列出 Git Worktree：${formatGitFailureOutput(zRes) || 'git worktree list 失败'}`);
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
  try {
    const entries = await listGitWorktrees(repoLocalPath);
    const targetNorm = normalizePathForCompare(worktreePath);
    // Index 0 is always the main working tree — ONLY allow linked worktrees (index >= 1)
    return entries.some((wt) => !wt.isMain && normalizePathForCompare(wt.path) === targetNorm);
  } catch {
    return false;
  }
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
    requireRepoIdentityMatch?: boolean;
    requireExactBranch?: boolean;
  }
): Promise<{ currentBranch: string; branchMismatchWarning?: string }> {
  const insp = await inspectGitRepo(worktreePath);
  if (!insp.valid) {
    throw new Error(`工作目录仓库不可用：${insp.error}`);
  }
  if (!insp.isGitRepo) {
    throw new Error(`硬护栏拦截：工作目录已不是有效的 Git 仓库，禁止${opts.actionLabel}！`);
  }
  if (opts.requireRepoIdentityMatch && !opts.expectedRepoIdentity) {
    throw Object.assign(
      new Error(`硬护栏拦截：缺少任务绑定的 Git 仓库身份指纹，已阻止${opts.actionLabel}！`),
      { status: 409 }
    );
  }
  if ((opts.requireWritable || opts.requireRepoIdentityMatch) && opts.expectedRepoIdentity) {
    const matches = await matchesRepoIdentityFingerprint(opts.expectedRepoIdentity, worktreePath);
    if (!matches) {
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
  } else if (opts.requireExactBranch) {
    if (!currentBranch || currentBranch === 'HEAD') {
      throw Object.assign(
        new Error(`硬护栏拦截：工作目录当前处于游离 HEAD 状态，禁止${opts.actionLabel}！`),
        { status: 409 }
      );
    }
    if (normalizedExpected && currentBranch !== normalizedExpected) {
      throw Object.assign(
        new Error(
          `硬护栏拦截：工作目录当前已切到分支 "${currentBranch}"，与任务绑定分支 "${normalizedExpected}" 不一致，已阻止${opts.actionLabel}！请先切回 "${normalizedExpected}" 后再继续。`
        ),
        { status: 409 }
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
