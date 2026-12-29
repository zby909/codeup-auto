import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isProtectedBranch,
  normalizeBranchName,
  normalizePathForCompare,
  WORKTREES_DIR,
  type BranchProtectionRules,
} from '../config.js';
import { listRepos, type RepoRecord } from '../db/index.js';
import { acquireRepoSharedMetaOp, isRepoCommonMergeActive } from '../runners/runtime-state.js';
import {
  detectWorktreeProjectDeps,
  installWorktreeDependencies,
  resolveEffectiveWorktreeDepsMode,
} from './deps.js';
import { redactSecretsInGitText, runGit } from './exec.js';
import {
  getGitCommonDir,
  getRepoIdentityFingerprint,
  inspectGitRepo,
  isSafeBranchName,
  isStrongRepoIdentityFingerprint,
  matchesRepoIdentityFingerprint,
} from './repo.js';
import {
  hasDirtyWorktree,
  inspectWorktreeDotGit,
  isLinkedWorktreeDir,
  listGitWorktrees,
  readWorktreeOwnerToken,
  resolveWorktreeGitAdminDir,
  writeWorktreeOwnerToken,
} from './status.js';
import {
  captureDirEntityIdentity,
  containsNestedGitEntry,
  finalizeRemovedWorktreeMetadata,
  inspectStaleAdminDirsForWorktreePath,
  isPreferredAdminMatchVerifiedForCleanup,
  isVerifiedWorktreeAdminDirStillOwnedAndUnlocked,
  matchesDirEntityIdentity,
  matchesRecordedDirEntity,
  parseRecordedDirEntity,
  precleanUntrackedWorktreeNodeModules,
  probeWorktreePathState,
  removeDirSymlinkSafe,
  removeTargetedStaleAdminDirsForWorktreePath,
  removeVerifiedWorktreeAdminDir,
  resolveVerifiedWorktreeAdminDir,
  verifyLinkedAdminDirAgainstRegistry,
  type DirEntityIdentity,
} from './worktree-fs.js';
import {
  deleteWorktreeRegistryEntry,
  getWorktreeRegistryEntry,
  getWorktreeRegistryEntryStrict,
  hasLocalIgnoredChanges,
  isManagedContainerPath,
  isManagedWorktreePath,
  isSkippedIgnoredFile,
  isWorktreesRootSafeDirectory,
  readManagedContainerMarker,
  readWorktreeRegistryState,
  recordWorktreeRegistryEntry,
  removeEmptyManagedContainerDir,
  SKIP_IGNORED_DIR_NAMES,
  unlinkRecordedWorktreeNodeModules,
  writeManagedContainerMarker,
} from './worktree-registry.js';

function slugifyBranchPart(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  return cleaned || 'task';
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

function filterPathsIgnoredInWorktree(
  worktreePath: string,
  relPosixPaths: string[]
): Promise<Set<string>> {
  if (relPosixPaths.length === 0) return Promise.resolve(new Set());
  return new Promise((resolve) => {
    const args =
      process.platform === 'win32'
        ? ['-c', 'core.longpaths=true', 'check-ignore', '--stdin', '-z']
        : ['check-ignore', '--stdin', '-z'];
    const child = spawn('git', args, {
      cwd: worktreePath,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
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

export async function createTaskWorktree(
  repo: RepoRecord,
  workitemSerial: string,
  runId: string,
  customBaseBranch?: string,
  options?: {
    onStatus?: (msg: string) => void;
    signal?: AbortSignal;
    parentContainerDir?: string;
    childDirName?: string;
    workspaceId?: string;
    /** Optional test-only hooks to simulate owner token or registry persistence failures. */
    writeOwnerTokenFn?: typeof writeWorktreeOwnerToken;
    recordRegistryFn?: typeof recordWorktreeRegistryEntry;
  }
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

  if (isRepoCommonMergeActive(repo.local_path)) {
    throw Object.assign(
      new Error('当前仓库正在执行分支合并，请等待合并完成后再创建隔离 Worktree'),
      { status: 409 }
    );
  }
  const existingWtRoot = isWorktreesRootSafeDirectory();
  if (!existingWtRoot.ok && existingWtRoot.reason !== 'worktrees_root_missing') {
    throw Object.assign(
      new Error(`受管 Worktree 根目录不可用（不能是符号链接）：${WORKTREES_DIR}（${existingWtRoot.reason}）`),
      { status: 403 }
    );
  }
  const regStateBeforeCreate = readWorktreeRegistryState();
  if (regStateBeforeCreate.status === 'corrupt') {
    throw Object.assign(
      new Error(
        `Worktree 登记册（worktree-registry.json）损坏或不可读（${regStateBeforeCreate.error}），为防止覆盖历史登记已拒绝创建新 Worktree`
      ),
      { status: 409 }
    );
  }
  if (options?.parentContainerDir) {
    if (!isManagedContainerPath(options.parentContainerDir)) {
      throw Object.assign(
        new Error(`非法的多工作区容器路径：${options.parentContainerDir}`),
        { status: 403 }
      );
    }
    if (fs.existsSync(options.parentContainerDir)) {
      const containerSt = fs.lstatSync(options.parentContainerDir);
      if (containerSt.isSymbolicLink() || !containerSt.isDirectory()) {
        throw Object.assign(
          new Error(`多工作区容器路径不可用（不能是符号链接）：${options.parentContainerDir}`),
          { status: 403 }
        );
      }
    }
  }

  // Register shared Git metadata op across fetch + prune + worktree add so concurrent merges cannot interleave
  const releaseSharedMeta = acquireRepoSharedMetaOp(repo.local_path, '创建隔离 Worktree');
  let fetchNote = '';
  let baseRef = baseBranch;
  let branchName = '';
  let worktreePath = '';
  let worktreeAdded = false;
  let createdDirEntity: DirEntityIdentity | null = null;
  try {
    // Try fetching latest baseBranch from origin (non-fatal if offline or local-only repo)
    const fetchRes = await runGit(repo.local_path, ['fetch', 'origin', baseBranch], 20_000);
    if (fetchRes.exitCode === 0) {
      fetchNote = `已同步 origin/${baseBranch}`;
    } else {
      fetchNote = `未拉取远程（使用本地分支）：${redactSecretsInGitText(fetchRes.stderr.trim()).slice(0, 120)}`;
    }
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
    branchName = `${prefix}${safeSerial}-${shortId}`;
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
    const targetParent = options?.parentContainerDir || WORKTREES_DIR;
    if (options?.parentContainerDir) {
      fs.mkdirSync(options.parentContainerDir, { recursive: true });
    }
    // Reserve `ws-*` namespace strictly for multi-workspace container directories (P0-03):
    // check FINAL folder name so even `safeSerial === 'ws'` (`ws-<runId>`) NEVER collides!
    let baseFolderName = options?.parentContainerDir
      ? slugifyBranchPart(options.childDirName || repo.name || 'repo').slice(0, 24) || 'repo'
      : `${safeSerial}-${safeFullId}`;
    if (!options?.parentContainerDir && baseFolderName.toLowerCase().startsWith('ws-')) {
      baseFolderName = `t-${baseFolderName}`;
    }
    // R8-P1-01: Conservative candidate-path guard — NEVER delete or overwrite an existing
    // historical registry entry or stale adminDir during `createTaskWorktree()`! Any occupied
    // directory, existing registry entry, or matching stale adminDir simply causes a fresh
    // non-colliding path to be allocated; ONLY dedicated cleanup/recreate flows mutate history.
    const commonDirForCreate = await getGitCommonDir(repo.local_path);
    const isTargetPathOccupiedOrBlocked = async (candidatePath: string): Promise<boolean> => {
      if (fs.existsSync(candidatePath)) return true;
      const regLookup = getWorktreeRegistryEntryStrict(candidatePath);
      if (regLookup.status === 'corrupt') {
        throw new Error(
          `Worktree 登记册（worktree-registry.json）损坏或不可读（${regLookup.error}），已拒绝创建新 Worktree`
        );
      }
      if (regLookup.entry) return true;
      if (commonDirForCreate) {
        const insp = inspectStaleAdminDirsForWorktreePath(candidatePath, commonDirForCreate);
        if (!insp.ok || insp.matches.length > 0) return true;
      }
      return false;
    };

    worktreePath = path.join(targetParent, baseFolderName);
    let collisionAttempt = 0;
    while (await isTargetPathOccupiedOrBlocked(worktreePath)) {
      collisionAttempt++;
      if (collisionAttempt > 8) {
        throw new Error(`创建隔离 Worktree 目录失败：目录 ${worktreePath} 持续冲突`);
      }
      worktreePath = path.join(
        targetParent,
        `${baseFolderName}-${crypto.randomBytes(3).toString('hex')}`
      );
    }

    const addRes = await runGit(
      repo.local_path,
      ['worktree', 'add', '-b', branchName, worktreePath, baseRef],
      30_000
    );
    if (addRes.exitCode !== 0) {
      throw new Error(`创建 git worktree 失败：${redactSecretsInGitText(addRes.stderr || addRes.stdout)}`);
    }
    worktreeAdded = true;
    // Capture the exact filesystem entity identity IMMEDIATELY after `git worktree add` so even if
    // subsequent token/registry steps fail after a same-path swap, rollback NEVER deletes a new dir!
    createdDirEntity = captureDirEntityIdentity(worktreePath);
  } finally {
    releaseSharedMeta();
  }

  try {
    if (options?.signal?.aborted) {
      throw new Error('Worktree 初始化期间已中止');
    }
    if (!createdDirEntity) {
      throw new Error('无法获取新建 Worktree 的可靠目录实体身份（dev/ino），已中止创建并回滚隔离目录');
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
    const writeOwnerTokenExec = options?.writeOwnerTokenFn || writeWorktreeOwnerToken;
    const recordRegistryExec = options?.recordRegistryFn || recordWorktreeRegistryEntry;
    if (!writeOwnerTokenExec(worktreePath, worktreeToken)) {
      throw new Error('写入 Worktree 归属令牌失败，已中止创建并回滚隔离目录');
    }
    const createdAdminDir = resolveWorktreeGitAdminDir(worktreePath);
    if (!matchesDirEntityIdentity(worktreePath, createdDirEntity)) {
      throw new Error('新建 Worktree 目录在初始化期间被替换，已中止创建并保留现场');
    }
    const createdAdminEntity = createdAdminDir ? captureDirEntityIdentity(createdAdminDir) : null;
    const regSaved = recordRegistryExec(worktreePath, {
      runId,
      repoCommonDir: repoFingerprint,
      dirEntity: {
        dev: createdDirEntity.dev.toString(),
        ino: createdDirEntity.ino.toString(),
      },
      ...(createdAdminEntity
        ? {
            adminDirEntity: {
              dev: createdAdminEntity.dev.toString(),
              ino: createdAdminEntity.ino.toString(),
            },
          }
        : {}),
      branchName,
      worktreeToken,
      ...(createdAdminDir ? { adminDir: createdAdminDir } : {}),
      ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options?.parentContainerDir ? { containerPath: options.parentContainerDir } : {}),
      linkedNodeModules: syncRes.linkedNodeModules,
      copiedIgnoredBaseline: syncRes.copiedIgnoredBaseline,
      createdAt: Date.now(),
    });
    if (!regSaved) {
      throw new Error('持久化 Worktree 登记册失败，已中止创建并回滚隔离目录');
    }

    if (depsPlan.effectiveMode === 'install') {
      const pmLabel = depsPlan.detection.packageManager || 'pnpm';
      options?.onStatus?.(
        `${depsPlan.autoReason || '正在独立安装隔离依赖'}，正在 Worktree 中执行 ${pmLabel} 依赖安装（离线缓存优先）...`
      );
      const installRes = await installWorktreeDependencies(worktreePath, { signal: options?.signal });
      if (installRes.aborted || options?.signal?.aborted) {
        throw new Error('依赖安装期间任务已中止，已回滚 Worktree');
      }
      if (installRes.ok && installRes.note) {
        fetchNote += ` · ${installRes.note}`;
      } else if (installRes.warning) {
        fetchNote += ` · ⚠️ ${installRes.warning}`;
      }
    } else if (depsPlan.effectiveMode === 'none' && depsPlan.autoReason) {
      fetchNote += ` · ${depsPlan.autoReason}`;
    }

    return { worktreePath, branchName, baseBranch, baseRef, fetchNote };
  } catch (postAddErr) {
    // Roll back the newly added worktree & branch if ignored sync / token / registry / abort failed.
    // P1-06: Preserve registry & surface warning if rollback cleanup fails so residual dir never loses managed ownership!
    let rollbackWarning = '';
    if (worktreeAdded && worktreePath) {
      try {
        const cleanRes = await cleanupWorktree(repo.local_path, worktreePath, branchName, true, {
          force: true,
          requireRegistry: false,
          ...(createdDirEntity ? { expectedWorktreeIdentity: createdDirEntity } : {}),
          branchRules: repo,
        });
        if (!cleanRes.removed) {
          rollbackWarning = `回滚未完全清理 Worktree (${worktreePath}): ${cleanRes.reason || '目录仍存在'}`;
          console.warn(`[codeup-auto] ${rollbackWarning}`);
        }
      } catch (cleanErr) {
        rollbackWarning = `回滚清理 Worktree (${worktreePath}) 异常: ${
          cleanErr instanceof Error ? cleanErr.message : String(cleanErr)
        }`;
        console.warn(`[codeup-auto] ${rollbackWarning}`);
      }
    }
    if (rollbackWarning) {
      const baseMsg = postAddErr instanceof Error ? postAddErr.message : String(postAddErr);
      const enriched = new Error(`${baseMsg}（${rollbackWarning}）`);
      if (postAddErr && typeof (postAddErr as { status?: unknown }).status === 'number') {
        (enriched as { status?: number }).status = (postAddErr as { status: number }).status;
      }
      throw enriched;
    }
    throw postAddErr;
  }
}

export interface MultiWorktreeCreateTarget {
  workspaceId: string;
  repo: RepoRecord;
  baseBranch?: string;
}

export interface CreatedMultiWorktreeItem {
  workspaceId: string;
  repo: RepoRecord;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  baseRef: string;
  fetchNote: string;
}

/**
 * Transactional multi-worktree coordinator: creates a unified managed container directory
 * `.data/worktrees/ws-<serial>-<runId>/` and mounts each Git worktree as a sibling child directory.
 * If ANY worktree creation fails or is aborted, rolls back all already-created child worktrees in
 * reverse order via `cleanupWorktree` and removes the empty container directory.
 */
export async function createMultiTaskWorktrees(
  targets: MultiWorktreeCreateTarget[],
  workitemSerial: string,
  runId: string,
  options?: {
    onStatus?: (msg: string) => void;
    signal?: AbortSignal;
    existingContainerDir?: string;
  }
): Promise<{
  containerDir: string;
  items: CreatedMultiWorktreeItem[];
}> {
  if (targets.length === 0) {
    return { containerDir: '', items: [] };
  }
  const existingWtRoot = isWorktreesRootSafeDirectory();
  if (!existingWtRoot.ok && existingWtRoot.reason !== 'worktrees_root_missing') {
    throw Object.assign(
      new Error(`受管 Worktree 根目录不可用（不能是符号链接）：${WORKTREES_DIR}（${existingWtRoot.reason}）`),
      { status: 403 }
    );
  }
  const regStateBeforeCreate = readWorktreeRegistryState();
  if (regStateBeforeCreate.status === 'corrupt') {
    throw Object.assign(
      new Error(
        `Worktree 登记册（worktree-registry.json）损坏或不可读（${regStateBeforeCreate.error}），为防止覆盖历史登记已拒绝创建新 Worktree`
      ),
      { status: 409 }
    );
  }
  fs.mkdirSync(WORKTREES_DIR, { recursive: true });
  const safeSerial = slugifyBranchPart(workitemSerial).slice(0, 18) || 'task';
  const safeFullId = slugifyBranchPart(runId) || crypto.randomUUID().replace(/-/g, '').slice(0, 12);

  let containerDir = '';
  let createdFreshContainer = false;
  const reusedRaw = (options?.existingContainerDir || '').trim();
  if (reusedRaw && isManagedContainerPath(reusedRaw) && fs.existsSync(reusedRaw)) {
    const st = fs.lstatSync(reusedRaw);
    // P1-06: Only reuse an existing container if it is a non-symlink directory with NO `.git`,
    // and any existing marker strictly belongs to THIS `runId`!
    if (
      !st.isSymbolicLink() &&
      st.isDirectory() &&
      inspectWorktreeDotGit(reusedRaw) === 'missing'
    ) {
      const existingMarker = readManagedContainerMarker(reusedRaw);
      if (existingMarker && existingMarker.runId !== runId) {
        throw Object.assign(
          new Error(`多工作区容器归属冲突：目录 ${path.basename(reusedRaw)} 属于另一会话`),
          { status: 409 }
        );
      }
      containerDir = reusedRaw;
    }
  }
  if (!containerDir) {
    containerDir = path.join(WORKTREES_DIR, `ws-${safeSerial}-${safeFullId}`);
    let attempt = 0;
    while (fs.existsSync(containerDir)) {
      attempt++;
      if (attempt > 8) {
        throw new Error(`创建多工作区容器目录失败：目录 ${containerDir} 持续冲突`);
      }
      containerDir = path.join(
        WORKTREES_DIR,
        `ws-${safeSerial}-${safeFullId}-${crypto.randomBytes(2).toString('hex')}`
      );
    }
    fs.mkdirSync(containerDir, { recursive: true });
    createdFreshContainer = true;
  }
  const created: CreatedMultiWorktreeItem[] = [];
  const usedChildSlugs = new Set<string>();
  try {
    writeManagedContainerMarker(containerDir, { runId, workitemSerial });
    for (const target of targets) {
      if (options?.signal?.aborted) {
        throw new Error('任务初始化期间已中止');
      }
      const rawSlug =
        slugifyBranchPart(target.repo.name || path.basename(target.repo.local_path) || 'repo').slice(
          0,
          20
        ) || 'repo';
      let childDirName = rawSlug;
      let suffix = 2;
      while (usedChildSlugs.has(childDirName) || fs.existsSync(path.join(containerDir, childDirName))) {
        childDirName = `${rawSlug.slice(0, 17)}-${suffix++}`;
      }
      usedChildSlugs.add(childDirName);

      const wt = await createTaskWorktree(
        target.repo,
        workitemSerial,
        runId,
        target.baseBranch,
        {
          signal: options?.signal,
          onStatus: (msg) => options?.onStatus?.(`[${target.repo.name}] ${msg}`),
          parentContainerDir: containerDir,
          childDirName,
          workspaceId: target.workspaceId,
        }
      );
      created.push({
        workspaceId: target.workspaceId,
        repo: target.repo,
        ...wt,
      });
    }
    return { containerDir, items: created };
  } catch (err) {
    const rollbackFailures: string[] = [];
    for (let i = created.length - 1; i >= 0; i--) {
      const item = created[i];
      try {
        const res = await cleanupWorktree(item.repo.local_path, item.worktreePath, item.branchName, true, {
          force: true,
          requireRegistry: false,
          branchRules: item.repo,
        });
        if (!res.removed) {
          rollbackFailures.push(`${item.repo.name} (${item.worktreePath}): ${res.reason || '未移除'}`);
        }
      } catch (rbErr) {
        rollbackFailures.push(
          `${item.repo.name} (${item.worktreePath}): ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
        );
      }
    }
    if (createdFreshContainer) {
      removeEmptyManagedContainerDir(containerDir);
    }
    if (rollbackFailures.length > 0 && err instanceof Error) {
      console.warn('[codeup-auto] Multi-worktree rollback partial failure:', rollbackFailures.join('; '));
      err.message = `${err.message}（回滚残留目录需人工或存储清理处理：${rollbackFailures.join('；')}）`;
    }
    throw err;
  }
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

let cleanupGitRemoveObserverForTests: ((repoLocalPath: string, worktreePath: string) => void) | null = null;

/** Test-only observer invoked right before `cleanupWorktree()` calls `git worktree remove`. */
export function setCleanupGitRemoveObserverForTests(
  observer: ((repoLocalPath: string, worktreePath: string) => void) | null
): void {
  cleanupGitRemoveObserverForTests = observer;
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
    /** R12-P1-03: Optional workspace ID to verify against `regEntry.workspaceId` in BOTH existing-dir and missing-dir paths. */
    expectedWorkspaceId?: string;
    /** R12-P0-02 + R12-P1-01: Optional DB repository fingerprints enforced EVEN WHEN registry entry is missing or holds a weaker format. */
    expectedRepoFingerprints?: string[];
    requireRegistry?: boolean;
    /** Optional caller-authorized directory entity identity (e.g. createTaskWorktree rollback). */
    expectedWorktreeIdentity?: DirEntityIdentity;
    branchRules?: BranchProtectionRules;
    /** Optional callback invoked right BEFORE deleting the worktree registry entry (e.g. to persist verified repo fingerprint into DB for run-preserving cleanups). Returning `false` or throwing aborts registry deletion and preserves the entry. */
    beforeRegistryDelete?: (ctx: { verifiedRepoCommonDir?: string }) => boolean | void;
    /** Optional test-only hook invoked right before junction unlink & node_modules preclean. */
    beforePreclean?: () => void | Promise<void>;
    /** Optional test-only Git runner injection for `worktree remove` (defaults to `runGit`). */
    runGitRemoveFn?: typeof runGit;
    /** Optional test-only injection for targeted admin metadata removal. */
    removeAdminDirFn?: typeof removeVerifiedWorktreeAdminDir;
  }
): Promise<{ removed: boolean; directoryRemoved?: boolean; reason?: string }> {
  // CRITICAL SAFETY GUARDS: never delete any user repo, standalone repo, symlink, or unverified dir.
  if (!isManagedWorktreePath(worktreePath, repoLocalPath || undefined)) {
    return { removed: false, reason: 'not_managed_path' };
  }

  const hasRepo = Boolean(repoLocalPath && fs.existsSync(repoLocalPath));
  const dirState = probeWorktreePathState(worktreePath);
  if (dirState === 'symlink' || dirState === 'not_dir' || dirState === 'error') {
    return { removed: false, reason: 'not_linked_worktree' };
  }
  const dirExists = dirState === 'exists_dir';

  // Reject worktree removal/prune while a local merge is mutating shared refs/worktrees in the same common-dir.
  if (
    (hasRepo && isRepoCommonMergeActive(repoLocalPath)) ||
    (dirExists && isRepoCommonMergeActive(worktreePath))
  ) {
    return { removed: false, reason: 'repo_merge_active' };
  }

  const releaseMetaOp = hasRepo
    ? acquireRepoSharedMetaOp(repoLocalPath, '清理 Worktree')
    : dirExists
      ? acquireRepoSharedMetaOp(worktreePath, '清理 Worktree')
      : () => {};

  try {
  // Re-check after acquiring shared meta-op marker so a racing merge start is never overlapped.
  if (
    (hasRepo && isRepoCommonMergeActive(repoLocalPath)) ||
    (dirExists && isRepoCommonMergeActive(worktreePath))
  ) {
    return { removed: false, reason: 'repo_merge_active' };
  }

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
    //    AND MUST NOT be locked (`git worktree lock`) before touching any file!
    if (!hasRepo) {
      return { removed: false, reason: 'repo_missing' };
    }
    let matchedWorktree: Awaited<ReturnType<typeof listGitWorktrees>>[number] | undefined;
    try {
      const worktrees = await listGitWorktrees(repoLocalPath);
      matchedWorktree = worktrees.find(
        (wt) => !wt.isMain && normalizePathForCompare(wt.path) === targetNorm
      );
    } catch {
      matchedWorktree = undefined;
    }
    if (!matchedWorktree) {
      return { removed: false, reason: 'unverified_ownership' };
    }
    if (matchedWorktree.locked) {
      return { removed: false, reason: 'worktree_locked' };
    }

    // 4. Verify workbench creation registry + per-worktree random admin token (prevents old run A
    //    from deleting a path reused by external/another worktree B in the exact same repo!)
    //    Fail closed if registry is corrupt/unreadable — NEVER degrade to unregistered deletion!
    const regLookup = getWorktreeRegistryEntryStrict(worktreePath);
    if (regLookup.status === 'corrupt') {
      return { removed: false, reason: 'worktree_registry_unreadable' };
    }
    const regEntry = regLookup.entry;
    const requireRegistry = options?.requireRegistry !== false;
    const repoCommonDir = await getGitCommonDir(repoLocalPath);
    if (requireRegistry && !regEntry) {
      return { removed: false, reason: 'unverified_ownership' };
    }
    // R12-P0-02: Enforce ALL expected DB & registry repo fingerprints EVEN WHEN `regEntry` is missing
    // (legacy suffix fallback only relaxes registry presence, NEVER DB repo identity constraints!).
    const allRequiredLinkedFps = Array.from(
      new Set(
        [regEntry?.repoCommonDir, ...(options?.expectedRepoFingerprints || [])]
          .map((s) => (s || '').trim())
          .filter(Boolean)
      )
    );
    for (const reqFp of allRequiredLinkedFps) {
      const identityMatches = await matchesRepoIdentityFingerprint(reqFp, repoLocalPath);
      if (!identityMatches) {
        return { removed: false, reason: 'unverified_ownership' };
      }
    }
    if (regEntry) {
      if (options?.expectedRunId && regEntry.runId && regEntry.runId !== options.expectedRunId) {
        return { removed: false, reason: 'run_ownership_mismatch' };
      }
      if (
        options?.expectedWorkspaceId &&
        regEntry.workspaceId &&
        regEntry.workspaceId !== options.expectedWorkspaceId
      ) {
        return { removed: false, reason: 'run_ownership_mismatch' };
      }
      if (regEntry.emptyAdminRmdirOnly) {
        return { removed: false, reason: 'unverified_ownership' };
      }
      if (requireRegistry) {
        const actualToken = readWorktreeOwnerToken(worktreePath);
        if (!regEntry.worktreeToken || !actualToken || actualToken !== regEntry.worktreeToken) {
          return { removed: false, reason: 'worktree_token_mismatch' };
        }
      }
      // P0-02: Enforce persisted creation dirEntity (`dev`/`ino`) BEFORE dirty checks, junction
      // unlinking, preclean, or `git worktree remove`!
      if (regEntry.dirEntity && !matchesRecordedDirEntity(worktreePath, regEntry.dirEntity)) {
        return { removed: false, reason: 'worktree_entity_mismatch' };
      }
    }

    // Establish ONE authoritative `authorizedWtIdentity` BEFORE any async dirty/preclean checks
    // and carry it continuously through preclean, `git worktree remove`, and half-deleted recovery!
    // P1-RACE-01: When BOTH `regEntry.dirEntity` AND caller-supplied `options.expectedWorktreeIdentity`
    // (e.g. create rollback) exist, BOTH MUST match the live directory AND each other!
    let authorizedWtIdentity: DirEntityIdentity | null = null;
    if (regEntry?.dirEntity) {
      authorizedWtIdentity = parseRecordedDirEntity(regEntry.dirEntity);
      if (!authorizedWtIdentity || !matchesDirEntityIdentity(worktreePath, authorizedWtIdentity)) {
        return { removed: false, reason: 'worktree_entity_mismatch' };
      }
    }
    if (options?.expectedWorktreeIdentity) {
      if (!matchesDirEntityIdentity(worktreePath, options.expectedWorktreeIdentity)) {
        return { removed: false, reason: 'worktree_entity_mismatch' };
      }
      if (
        authorizedWtIdentity &&
        (authorizedWtIdentity.dev !== options.expectedWorktreeIdentity.dev ||
          authorizedWtIdentity.ino !== options.expectedWorktreeIdentity.ino)
      ) {
        return { removed: false, reason: 'worktree_entity_mismatch' };
      }
      authorizedWtIdentity = options.expectedWorktreeIdentity;
    }
    if (!authorizedWtIdentity) {
      authorizedWtIdentity = captureDirEntityIdentity(worktreePath);
      if (!authorizedWtIdentity) {
        return { removed: false, reason: 'worktree_entity_mismatch' };
      }
    }

    // 5. For automatic/batch cleanup (force !== true), refuse if git-dirty OR locally modified/new ignored files exist
    const force = options?.force === true;
    if (!force && ((await hasDirtyWorktree(worktreePath)) || (await hasLocalIgnoredChanges(worktreePath)))) {
      return { removed: false, reason: 'dirty' };
    }

    // Re-verify the SAME authorized entity identity after async dirty scans (NEVER rebind to a swapped dir!)
    if (!matchesDirEntityIdentity(worktreePath, authorizedWtIdentity)) {
      return { removed: false, reason: 'worktree_entity_mismatch' };
    }

    // Capture verified `.git/worktrees/<entry>` admin dir BEFORE touching files.
    // Bidirectional proof (`worktree/.git -> repoCommonDir/worktrees/<entry>` AND reverse `gitdir -> worktree/.git`)
    // is MANDATORY even for legacy unregistered worktrees so a stale one-way adminDir in Repo A can
    // NEVER hijack and delete a live linked worktree actually owned by foreign Repo B!
    const preVerifiedAdminDir = repoCommonDir
      ? resolveVerifiedWorktreeAdminDir(worktreePath, repoCommonDir)
      : null;
    if (!preVerifiedAdminDir) {
      return { removed: false, reason: 'unverified_ownership' };
    }
    // R8-P0-01 + R11-P0-01 + R12-P1-04: Enforce persisted `adminDirEntity`, `adminDir` path,
    // `emptyAdminRmdirOnly`, and weak/empty-fp preferred proof BEFORE unlinking junctions, precleaning
    // `node_modules`, or `git worktree remove`!
    if (regEntry) {
      const strongFp = allRequiredLinkedFps.find((fp) => isStrongRepoIdentityFingerprint(fp)) || '';
      const adminCheck = verifyLinkedAdminDirAgainstRegistry({
        preVerifiedAdminDir,
        repoCommonDir,
        effectiveRepoFp: strongFp,
        recordedAdminDir: regEntry.adminDir,
        recordedAdminEntity: regEntry.adminDirEntity,
        recordedOwnerToken: regEntry.worktreeToken || undefined,
        emptyAdminRmdirOnly: Boolean(regEntry.emptyAdminRmdirOnly),
      });
      if (!adminCheck.ok) {
        return { removed: false, reason: 'unverified_ownership' };
      }
    }
    const adminIdentity = preVerifiedAdminDir
      ? captureDirEntityIdentity(preVerifiedAdminDir)
      : null;

    // Re-check lock right before destructive pre-cleanup (guards against locking during slow dirty scans)
    if (preVerifiedAdminDir) {
      try {
        fs.lstatSync(path.join(preVerifiedAdminDir, 'locked'));
        return { removed: false, reason: 'worktree_locked' };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          return { removed: false, reason: 'worktree_locked' };
        }
      }
    }

    // 5b. Independent nested `.git` safety pre-check BEFORE unlinking junctions, pre-cleaning
    //     `node_modules`, or invoking `git worktree remove`. Protects embedded Git repositories
    //     even inside tracked/mixed `node_modules`, `dist/`, `.cache/`, or when Git queries fail.
    if (await containsNestedGitEntry(worktreePath, { minDepth: 1 })) {
      return { removed: false, reason: 'nested_git_repo_protected' };
    }

    // R8-P1-02: For empty-fp entries retaining historical `adminDir`, persist the newly verified
    // `repoCommonDir` fingerprint BEFORE destroying the worktree & its last adminDir proof!
    // If registry write fails now, abort cleanly with ZERO damage; if final registry delete fails
    // later after deletion, retries retain the verified `repoCommonDir` and succeed cleanly.
    // R8-P1-02 + R10-P1-03 + R11-P0-01: Always compute a fresh canonical credential-free fingerprint
    // from the verified online repo (NEVER copy legacy path-only or raw-URL strings from `regEntry`!).
    let verifiedRepoFpForCleanup = hasRepo ? (await getRepoIdentityFingerprint(repoLocalPath)) || '' : '';
    if (regEntry && !isStrongRepoIdentityFingerprint(regEntry.repoCommonDir) && regEntry.adminDir && hasRepo) {
      if (
        !verifiedRepoFpForCleanup ||
        !recordWorktreeRegistryEntry(worktreePath, {
          ...regEntry,
          repoCommonDir: verifiedRepoFpForCleanup,
        })
      ) {
        return { removed: false, reason: 'worktree_registry_unreadable' };
      }
    }

    if (options?.beforePreclean) {
      await options.beforePreclean();
    }
    if (!matchesDirEntityIdentity(worktreePath, authorizedWtIdentity)) {
      return { removed: false, reason: 'worktree_entity_mismatch' };
    }

    // 6a. Unlink the exact untracked `node_modules` junctions that Codeup Auto mounted
    if (regEntry && regEntry.linkedNodeModules.length > 0) {
      const unlinkRes = await unlinkRecordedWorktreeNodeModules(
        worktreePath,
        regEntry.linkedNodeModules,
        repoLocalPath,
        { expectedWorktreeIdentity: authorizedWtIdentity }
      );
      if (unlinkRes.identityMismatch) {
        return { removed: false, reason: 'worktree_entity_mismatch' };
      }
    } else if (force && !regEntry) {
      // Legacy pre-registry worktree explicit force cleanup: safely unlink untracked root node_modules junction pointing to main repo
      const unlinkRes = await unlinkRecordedWorktreeNodeModules(
        worktreePath,
        ['node_modules'],
        repoLocalPath,
        { expectedWorktreeIdentity: authorizedWtIdentity }
      );
      if (unlinkRes.identityMismatch) {
        return { removed: false, reason: 'worktree_entity_mismatch' };
      }
    }

    if (!matchesDirEntityIdentity(worktreePath, authorizedWtIdentity)) {
      return { removed: false, reason: 'worktree_entity_mismatch' };
    }

    // 6b. Fast single-pass symlink-safe pre-cleanup of strictly verified Git-ignored isolated `node_modules`
    //     directories (e.g. pnpm monorepo `.pnpm` trees that routinely cause Windows `git worktree remove`
    //     to time out mid-deletion). Security blocks (nested Git repos / path swaps) ALWAYS abort cleanup!
    const precleanRes = await precleanUntrackedWorktreeNodeModules(worktreePath, {
      expectedWorktreeIdentity: authorizedWtIdentity,
    });
    if (precleanRes.blockedDirs.length > 0) {
      const firstBlock = precleanRes.blockedDirs[0];
      return {
        removed: false,
        reason:
          firstBlock.reason === 'nested_git_repo'
            ? 'nested_git_repo_protected'
            : 'unsafe_path_change',
      };
    }

    // Re-verify live directory entity identity right before `git worktree remove`
    // (guards against same-path directory swap during preclean/junction unlinking)
    if (!matchesDirEntityIdentity(worktreePath, authorizedWtIdentity)) {
      return { removed: false, reason: 'worktree_entity_mismatch' };
    }

    const removeAdminExec = options?.removeAdminDirFn || removeVerifiedWorktreeAdminDir;
    const expectedOwnerTokenForAdmin =
      requireRegistry && regEntry?.worktreeToken ? regEntry.worktreeToken : undefined;

    const removeArgs = force
      ? ['worktree', 'remove', '--force', worktreePath]
      : ['worktree', 'remove', worktreePath];
    const gitRemoveExec = options?.runGitRemoveFn || runGit;
    if (cleanupGitRemoveObserverForTests) {
      cleanupGitRemoveObserverForTests(repoLocalPath, worktreePath);
    }
    const rmRes = await gitRemoveExec(repoLocalPath, removeArgs, 120_000);
    if (fs.existsSync(worktreePath)) {
      // Half-deleted recovery: ONLY when `git worktree remove` ALREADY deleted `.git` mid-way
      // (`inspectWorktreeDotGit === 'missing'`) AND entity identities (`dev`/`ino` of both worktree
      // and adminDir), owner token, reverse `gitdir` pointer, and unlocked state ALL still match!
      // When `.git` is STILL `'linked'`, NEVER fall back to destructive recursive fs removal!
      let recoveryErr = '';
      if (
        preVerifiedAdminDir &&
        repoCommonDir &&
        authorizedWtIdentity &&
        adminIdentity &&
        isWorktreesRootSafeDirectory().ok &&
        isManagedWorktreePath(worktreePath, repoLocalPath) &&
        inspectWorktreeDotGit(worktreePath) === 'missing'
      ) {
        const adminStillOwnedAndUnlocked = isVerifiedWorktreeAdminDirStillOwnedAndUnlocked(
          preVerifiedAdminDir,
          worktreePath,
          repoCommonDir,
          {
            expectedWorktreeIdentity: authorizedWtIdentity,
            expectedAdminIdentity: adminIdentity,
            expectedOwnerToken: expectedOwnerTokenForAdmin,
          }
        );

        if (adminStillOwnedAndUnlocked) {
          try {
            await removeDirSymlinkSafe(worktreePath, {
              expectedRootIdentity: authorizedWtIdentity,
              rejectNestedGitRepo: true,
            });
          } catch (err) {
            recoveryErr = err instanceof Error ? err.message : String(err);
          }
        }
      }

      if (fs.existsSync(worktreePath)) {
        return {
          removed: false,
          reason:
            recoveryErr ||
            (rmRes.timedOut
              ? 'git worktree remove 执行超时（120 秒），目录可能包含大量依赖文件或正被占用'
              : rmRes.stderr.trim() || rmRes.stdout.trim() || 'git_worktree_remove_failed'),
        };
      }
    }

    // Worktree directory is confirmed gone from disk: REGARDLESS of git's exit code/timeout,
    // ALWAYS finalize and confirm removal of the owning admin metadata BEFORE clearing registry!
    const metaFinal = await finalizeRemovedWorktreeMetadata({
      worktreePath,
      repoCommonDir,
      preVerifiedAdminDir,
      adminIdentity,
      expectedAdminEntity: regEntry?.adminDirEntity,
      expectedOwnerToken: expectedOwnerTokenForAdmin,
      gitRemoveFailed: rmRes.exitCode !== 0,
      removeAdminDirFn: removeAdminExec,
    });
    if (!metaFinal.ok) {
      return {
        removed: false,
        directoryRemoved: true,
        reason: 'worktree_metadata_cleanup_failed',
      };
    }

    if (options?.beforeRegistryDelete) {
      try {
        const okToDelete = options.beforeRegistryDelete({
          verifiedRepoCommonDir: verifiedRepoFpForCleanup || undefined,
        });
        if (okToDelete === false) {
          return {
            removed: false,
            directoryRemoved: true,
            reason: 'worktree_registry_unreadable',
          };
        }
      } catch {
        return {
          removed: false,
          directoryRemoved: true,
          reason: 'worktree_registry_unreadable',
        };
      }
    }

    if (!deleteWorktreeRegistryEntry(worktreePath)) {
      return {
        removed: false,
        directoryRemoved: true,
        reason: 'worktree_registry_unreadable',
      };
    }
    if (
      hasRepo &&
      deleteBranch &&
      branchName &&
      isSafeBranchName(branchName) &&
      !isProtectedBranch(branchName, options?.branchRules)
    ) {
      await runGit(repoLocalPath, ['branch', '-D', branchName]);
    }
    return { removed: true, directoryRemoved: true };
  }

  // Worktree directory is already gone on disk: enforce registry/ownership checks and perform
  // TARGETED cleanup of ONLY this worktree's stale admin metadata (never repo-wide `git worktree prune`),
  // and NEVER force-delete a local branch by name when the directory is missing.
  // P1-03: Re-confirm strict `ENOENT` right before running missing-dir metadata cleanup!
  if (probeWorktreePathState(worktreePath) !== 'enoent') {
    return { removed: false, reason: 'not_linked_worktree' };
  }
  const staleRegLookup = getWorktreeRegistryEntryStrict(worktreePath);
  if (staleRegLookup.status === 'corrupt') {
    return { removed: false, directoryRemoved: true, reason: 'worktree_registry_unreadable' };
  }
  const staleReg = staleRegLookup.entry;
  const requireRegistryMissing = options?.requireRegistry !== false;
  if (requireRegistryMissing && !staleReg) {
    return { removed: false, directoryRemoved: true, reason: 'unverified_ownership' };
  }
  // R11-P1-01: When directory AND registry are BOTH absent (e.g. `requireRegistry: false` legacy suffix),
  // NEVER scan or delete unowned sibling adminDirs in the repo!
  if (!staleReg) {
    return { removed: true, directoryRemoved: true };
  }
  const allRequiredMissingFps = Array.from(
    new Set(
      [staleReg.repoCommonDir, ...(options?.expectedRepoFingerprints || [])]
        .map((s) => (s || '').trim())
        .filter(Boolean)
    )
  );
  if (staleReg) {
    if (options?.expectedRunId && staleReg.runId && staleReg.runId !== options.expectedRunId) {
      return { removed: false, directoryRemoved: true, reason: 'run_ownership_mismatch' };
    }
    if (
      options?.expectedWorkspaceId &&
      staleReg.workspaceId &&
      staleReg.workspaceId !== options.expectedWorkspaceId
    ) {
      return { removed: false, directoryRemoved: true, reason: 'run_ownership_mismatch' };
    }
    if (hasRepo) {
      for (const reqFp of allRequiredMissingFps) {
        const identityMatches = await matchesRepoIdentityFingerprint(reqFp, repoLocalPath);
        if (!identityMatches) {
          return { removed: false, directoryRemoved: true, reason: 'unverified_ownership' };
        }
      }
    }
  }
  const hasRemainingRecordedAdminDir = (): boolean => {
    if (!staleReg?.adminDir) return false;
    try {
      fs.lstatSync(staleReg.adminDir);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
    }
  };
  const requiresOnlineRepoProof = Boolean(
    staleReg && (allRequiredMissingFps.length > 0 || staleReg.adminDir)
  );
  // R9-P1-01 + R11-P0-01 + R12-P0-01 + R12-P1-01:
  // - Keep `preferredOnly` scoped to `staleReg.adminDir` EVEN AFTER pre-persisting `repoCommonDir`.
  // - Use ALL required fingerprints (registry + DB) so Phase 1 and Phase 2 agree on strong identity.
  // - Without strong root-commit identity, ALWAYS require a verifiable `staleReg.adminDir` (missing
  //   optional `adminDir` itself fails closed!).
  const preferredOnly = Boolean(staleReg.adminDir);
  const hasStrongStaleFp = allRequiredMissingFps.some((fp) => isStrongRepoIdentityFingerprint(fp));
  const requiresPreferredProof = !hasStrongStaleFp;
  if (
    requiresPreferredProof &&
    (!staleReg.adminDir || (!staleReg.worktreeToken && !staleReg.adminDirEntity))
  ) {
    return {
      removed: false,
      directoryRemoved: true,
      reason: 'worktree_metadata_cleanup_failed',
    };
  }
  // R10-P1-03: Always compute fresh canonical credential-free fingerprint from the verified online repo!
  let verifiedRepoFpMissing = '';
  let effectiveEmptyAdminOnly = Boolean(staleReg.emptyAdminRmdirOnly);
  if (hasRepo) {
    const repoCommonDir = await getGitCommonDir(repoLocalPath);
    if (repoCommonDir) {
      verifiedRepoFpMissing = (await getRepoIdentityFingerprint(repoLocalPath)) || '';
      if (staleReg.adminDir) {
        const preInsp = inspectStaleAdminDirsForWorktreePath(worktreePath, repoCommonDir, {
          preferredAdminDir: staleReg.adminDir,
          expectedOwnerToken: staleReg.worktreeToken || undefined,
          expectedAdminEntity: staleReg.adminDirEntity,
          preferredOnly: true,
        });
        const verifiedPreferred = preInsp.ok
          ? preInsp.matches.find((m) =>
              isPreferredAdminMatchVerifiedForCleanup(m, {
                emptyAdminRmdirOnly: effectiveEmptyAdminOnly,
              })
            )
          : undefined;
        if (requiresPreferredProof && !verifiedPreferred) {
          return {
            removed: false,
            directoryRemoved: true,
            reason: 'worktree_metadata_cleanup_failed',
          };
        }
        const enteringEmptyAdminOnly = Boolean(verifiedPreferred?.emptyVerifiedAdmin);
        if (enteringEmptyAdminOnly) {
          effectiveEmptyAdminOnly = true;
        }
        if (requiresPreferredProof || (enteringEmptyAdminOnly && !staleReg.emptyAdminRmdirOnly)) {
          if (
            (requiresPreferredProof && !verifiedRepoFpMissing) ||
            !recordWorktreeRegistryEntry(worktreePath, {
              ...staleReg,
              ...(requiresPreferredProof && verifiedRepoFpMissing
                ? { repoCommonDir: verifiedRepoFpMissing }
                : {}),
              ...(effectiveEmptyAdminOnly ? { emptyAdminRmdirOnly: true } : {}),
            })
          ) {
            return {
              removed: false,
              directoryRemoved: true,
              reason: 'worktree_registry_unreadable',
            };
          }
        }
      }
      const metaRes = await removeTargetedStaleAdminDirsForWorktreePath(
        worktreePath,
        repoCommonDir,
        {
          preferredAdminDir: staleReg?.adminDir,
          expectedOwnerToken: staleReg?.worktreeToken || undefined,
          expectedAdminEntity: staleReg?.adminDirEntity,
          preferredOnly,
          emptyAdminRmdirOnly: effectiveEmptyAdminOnly,
        }
      );
      if (metaRes.failed) {
        return {
          removed: false,
          directoryRemoved: true,
          reason: 'worktree_metadata_cleanup_failed',
        };
      }
      if (requiresPreferredProof && metaRes.preferredRemoved === 0) {
        return {
          removed: false,
          directoryRemoved: true,
          reason: 'worktree_metadata_cleanup_failed',
        };
      }
    } else if (requiresOnlineRepoProof) {
      // Main repo is inaccessible/corrupt so we cannot prove metadata is unlocked/gone: keep registry!
      return {
        removed: false,
        directoryRemoved: true,
        reason: 'worktree_metadata_cleanup_failed',
      };
    }
  } else if (requiresOnlineRepoProof) {
    // Main repo is offline/unavailable (e.g. unmounted disk or temporarily moved): BOTH repo and
    // adminDir may return ENOENT while metadata is still locked on the offline volume -> keep registry!
    return {
      removed: false,
      directoryRemoved: true,
      reason: 'worktree_metadata_cleanup_failed',
    };
  }
  if (hasRemainingRecordedAdminDir()) {
    return {
      removed: false,
      directoryRemoved: true,
      reason: 'worktree_metadata_cleanup_failed',
    };
  }
  // R14-2 P1-02: Re-verify `worktreePath` is STILL strictly `ENOENT` right before clearing registry
  // (aborts cleanly if the directory reappeared mid-recovery!).
  if (probeWorktreePathState(worktreePath) !== 'enoent') {
    return {
      removed: false,
      reason: 'not_linked_worktree',
    };
  }
  if (options?.beforeRegistryDelete) {
    try {
      const okToDelete = options.beforeRegistryDelete({
        verifiedRepoCommonDir: verifiedRepoFpMissing || undefined,
      });
      if (okToDelete === false) {
        return {
          removed: false,
          directoryRemoved: true,
          reason: 'worktree_registry_unreadable',
        };
      }
    } catch {
      return {
        removed: false,
        directoryRemoved: true,
        reason: 'worktree_registry_unreadable',
      };
    }
  }
  if (!deleteWorktreeRegistryEntry(worktreePath)) {
    return {
      removed: false,
      directoryRemoved: true,
      reason: 'worktree_registry_unreadable',
    };
  }
  return { removed: true, directoryRemoved: true };
  } finally {
    releaseMetaOp();
  }
}
