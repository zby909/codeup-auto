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
  matchesRepoIdentityFingerprint,
} from './repo.js';
import {
  hasDirtyWorktree,
  inspectWorktreeDotGit,
  isLinkedWorktreeDir,
  isRegisteredWorktreeOfRepo,
  readWorktreeOwnerToken,
  writeWorktreeOwnerToken,
} from './status.js';
import {
  deleteWorktreeRegistryEntry,
  getWorktreeRegistryEntry,
  hasLocalIgnoredChanges,
  isManagedContainerPath,
  isManagedWorktreePath,
  isSkippedIgnoredFile,
  isWorktreesRootSafeDirectory,
  readManagedContainerMarker,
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
    // NEVER destructively pre-delete an existing worktree directory
    worktreePath = path.join(targetParent, baseFolderName);
    let collisionAttempt = 0;
    while (fs.existsSync(worktreePath)) {
      collisionAttempt++;
      if (collisionAttempt > 8) {
        throw new Error(`创建隔离 Worktree 目录失败：目录 ${worktreePath} 持续冲突`);
      }
      worktreePath = path.join(
        targetParent,
        `${baseFolderName}-${crypto.randomBytes(3).toString('hex')}`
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
      throw new Error(`创建 git worktree 失败：${redactSecretsInGitText(addRes.stderr || addRes.stdout)}`);
    }
    worktreeAdded = true;
  } finally {
    releaseSharedMeta();
  }

  try {
    if (options?.signal?.aborted) {
      throw new Error('Worktree 初始化期间已中止');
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
      ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options?.parentContainerDir ? { containerPath: options.parentContainerDir } : {}),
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
          branchRules: repo,
        });
        if (cleanRes.removed) {
          deleteWorktreeRegistryEntry(worktreePath);
        } else {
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
        const identityMatches = await matchesRepoIdentityFingerprint(
          regEntry.repoCommonDir,
          repoLocalPath
        );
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
  } finally {
    releaseMetaOp();
  }
}
