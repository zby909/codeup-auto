import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MERGE_WORKTREES_DIR, normalizePathForCompare } from '../config.js';
import {
  acquireWorkspaceWriteLock,
  getActiveRepoSharedMetaOpOwner,
  hasActiveRunOnPath,
  isRepoCommonMergeActive,
  sleepMs,
} from '../runners/runtime-state.js';
import { createHttpError, formatGitFailureOutput, isSameOrChildPath, runGit } from './exec.js';
import {
  activeMergeWorktreePaths,
  findOverlappingRepoPathStrict,
  isManagedMergeWorktreePath,
  isMergeRootSafeDirectory,
  listRegisteredRepoPathsStrict,
  MERGE_WORKTREE_REGISTRY_FILE,
  readMergeWorktreeRegistryStrict,
  removeMergeWorktreeRecord,
  saveMergeWorktreeRecord,
  updateMergeWorktreeRecordSafe,
  type OrphanMergeCleanupDetail,
  type OrphanMergeCleanupResult,
  type TemporaryMergeWorktreeRecord,
} from './merge-state.js';
import {
  formatSafeRemoteDisplay,
  getGitCommonDir,
  getSafeRepoIdentityHash,
  hashRemoteUrl,
  isSafeBranchName,
  isSupportedRemoteUrlScheme,
} from './repo.js';
import {
  inspectGitWorkspaceStatus,
  inspectWorktreeDotGit,
  isRegisteredWorktreeOfRepo,
  listGitWorktrees,
  readWorktreeOwnerTokenStrict,
  writeWorktreeOwnerToken,
  type GitWorkspaceStatus,
  type GitWorktreeInfo,
} from './status.js';

export interface OriginRemoteIdentity {
  hasOrigin: boolean;
  supportedScheme: boolean;
  fetchUrlSafeHash?: string;
  pushUrlSafeHashes: string[];
  pushUrlCount: number;
  fetchMatchesPush: boolean;
  fetchDisplay?: string;
  pushDisplays: string[];
}

export async function inspectOriginRemoteIdentity(cwd: string): Promise<OriginRemoteIdentity> {
  const fetchRes = await runGit(cwd, ['remote', 'get-url', 'origin'], 8_000);
  if (fetchRes.executionError) {
    throw new Error(`无法查询 origin 远程仓库配置（${fetchRes.executionError}）：${formatGitFailureOutput(fetchRes)}`);
  }
  if (fetchRes.exitCode !== 0) {
    const errText = formatGitFailureOutput(fetchRes);
    if (fetchRes.exitCode === 2 || /no such remote/i.test(errText)) {
      return {
        hasOrigin: false,
        supportedScheme: true,
        pushUrlSafeHashes: [],
        pushUrlCount: 0,
        fetchMatchesPush: false,
        pushDisplays: [],
      };
    }
    throw new Error(`查询 origin 远程仓库配置失败：${errText || `exit ${fetchRes.exitCode}`}`);
  }
  const fetchRaw = fetchRes.stdout.trim();
  if (!fetchRaw) {
    return {
      hasOrigin: false,
      supportedScheme: true,
      pushUrlSafeHashes: [],
      pushUrlCount: 0,
      fetchMatchesPush: false,
      pushDisplays: [],
    };
  }
  const pushRes = await runGit(cwd, ['remote', 'get-url', '--push', '--all', 'origin'], 8_000);
  if (pushRes.executionError || pushRes.exitCode !== 0) {
    throw new Error(`查询 origin 推送地址失败：${formatGitFailureOutput(pushRes)}`);
  }
  const pushLines = pushRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const fetchUrlSafeHash = hashRemoteUrl(fetchRaw, cwd);
  const pushUrlSafeHashes = pushLines.map((u) => hashRemoteUrl(u, cwd));
  const supportedScheme =
    isSupportedRemoteUrlScheme(fetchRaw) && pushLines.every((u) => isSupportedRemoteUrlScheme(u));
  return {
    hasOrigin: true,
    supportedScheme,
    fetchUrlSafeHash,
    pushUrlSafeHashes,
    pushUrlCount: pushLines.length,
    fetchMatchesPush: pushLines.length === 1 && pushUrlSafeHashes[0] === fetchUrlSafeHash,
    fetchDisplay: formatSafeRemoteDisplay(fetchRaw, cwd),
    pushDisplays: pushLines.map((u) => formatSafeRemoteDisplay(u, cwd)),
  };
}

export type RemoteRefQueryResult =
  | { state: 'exists'; sha: string }
  | { state: 'missing' }
  | { state: 'error'; error: string; timedOut?: boolean };

export async function queryRemoteRefExact(
  cwd: string,
  refName: string,
  timeoutMs = 20_000
): Promise<RemoteRefQueryResult> {
  const res = await runGit(cwd, ['ls-remote', '--exit-code', 'origin', refName], timeoutMs);
  if (res.executionError) {
    return {
      state: 'error',
      error: res.timedOut ? `查询远程超时（${Math.round(timeoutMs / 1000)} 秒）` : formatGitFailureOutput(res),
      timedOut: Boolean(res.timedOut),
    };
  }
  if (res.exitCode === 2) {
    return { state: 'missing' };
  }
  if (res.exitCode !== 0) {
    return { state: 'error', error: formatGitFailureOutput(res) || `git ls-remote 退出码 ${res.exitCode}` };
  }
  for (const line of res.stdout.split(/\r?\n/)) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const sha = line.slice(0, tabIdx).trim();
    const ref = line.slice(tabIdx + 1).trim();
    if (ref === refName && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
      return { state: 'exists', sha };
    }
  }
  // Only exit code 2 certifies absence; exit code 0 without a matching ref line is an unexpected output
  return { state: 'error', error: `无法解析 git ls-remote 输出（退出码 0 但未匹配引用 ${refName}）` };
}

export function readTrimmedGitFile(gitDir: string, ...parts: string[]): string | null {
  try {
    const p = path.join(gitDir, ...parts);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return null;
  }
}

export async function resolveGitDir(worktreePath: string): Promise<string> {
  if (!worktreePath || !fs.existsSync(worktreePath)) return '';
  const res = await runGit(worktreePath, ['rev-parse', '--git-dir'], 8_000);
  if (res.exitCode !== 0 || !res.stdout.trim()) return '';
  const raw = res.stdout.trim();
  return path.isAbsolute(raw) ? raw : path.resolve(worktreePath, raw);
}

export function probePathExistsStrict(p: string): { exists: true } | { exists: false } | { error: string } {
  try {
    fs.lstatSync(p);
    return { exists: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { exists: false };
    return { error: code || (err instanceof Error ? err.message : String(err)) };
  }
}

export async function detectInProgressGitOperation(
  worktreePath: string
): Promise<{ label: string; kind: 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'bisect' | 'error' } | null> {
  const gitDir = await resolveGitDir(worktreePath);
  if (!gitDir) {
    return { label: '无法解析 Git 元数据目录', kind: 'error' };
  }
  const checks: Array<{ marker: string; label: string; kind: 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'bisect' }> = [
    { marker: 'rebase-merge', label: 'rebase（变基）', kind: 'rebase' },
    { marker: 'rebase-apply', label: 'rebase（变基）', kind: 'rebase' },
    { marker: 'MERGE_HEAD', label: 'merge（合并）', kind: 'merge' },
    { marker: 'CHERRY_PICK_HEAD', label: 'cherry-pick', kind: 'cherry-pick' },
    { marker: 'REVERT_HEAD', label: 'revert', kind: 'revert' },
    { marker: 'sequencer', label: 'cherry-pick/revert sequencer', kind: 'cherry-pick' },
    { marker: 'BISECT_LOG', label: 'bisect', kind: 'bisect' },
    { marker: 'BISECT_START', label: 'bisect', kind: 'bisect' },
  ];
  for (const item of checks) {
    const probe = probePathExistsStrict(path.join(gitDir, item.marker));
    if ('error' in probe) {
      return { label: `无法读取 Git 操作标记 ${item.marker}（${probe.error}）`, kind: 'error' };
    }
    if (probe.exists) {
      return { label: item.label, kind: item.kind };
    }
  }
  return null;
}

export async function detectWorktreeRebasingBranch(
  worktrees: GitWorktreeInfo[],
  targetBranchRef: string,
  targetBranchName: string
): Promise<{ holder?: GitWorktreeInfo; opLabel?: string; error?: string }> {
  for (const wt of worktrees) {
    if (!wt.detached || wt.prunable || !wt.path) continue;
    const wtProbe = probePathExistsStrict(wt.path);
    if ('error' in wtProbe) {
      return {
        error: `无法访问游离工作区目录（${wtProbe.error}），为避免干扰进行中的操作已停止合并：\n目录：${wt.path}`,
      };
    }
    if (!wtProbe.exists) {
      return {
        error: `检测到未标记 prunable 的游离工作区目录缺失，为避免状态不一致已停止合并：\n目录：${wt.path}`,
      };
    }
    const gitDir = await resolveGitDir(wt.path);
    if (!gitDir) {
      return {
        error: `无法解析游离工作区的 Git 元数据目录，为避免干扰进行中的 rebase/bisect 已停止合并：\n目录：${wt.path}`,
      };
    }
    for (const sub of ['rebase-merge', 'rebase-apply']) {
      const subDir = path.join(gitDir, sub);
      const subProbe = probePathExistsStrict(subDir);
      if ('error' in subProbe) {
        return {
          error: `无法访问游离工作区的 ${sub} 状态（${subProbe.error}），已停止合并：\n目录：${wt.path}`,
        };
      }
      if (!subProbe.exists) continue;
      const headNameFile = path.join(subDir, 'head-name');
      const headProbe = probePathExistsStrict(headNameFile);
      if ('error' in headProbe) {
        return {
          error: `无法访问游离工作区的 ${sub}/head-name（${headProbe.error}），已停止合并：\n目录：${wt.path}`,
        };
      }
      if (!headProbe.exists) {
        return {
          error: `检测到游离工作区正在执行 rebase 且缺少 head-name 记录，无法确认目标分支是否受影响，已停止合并：\n目录：${wt.path}`,
        };
      }
      try {
        const headName = fs.readFileSync(headNameFile, 'utf8').trim();
        if (headName === targetBranchRef) {
          return { holder: wt, opLabel: 'rebase（变基）' };
        }
      } catch (err) {
        return {
          error: `无法读取游离工作区的 rebase 状态（${err instanceof Error ? err.message : String(err)}），已停止合并：\n目录：${wt.path}`,
        };
      }
    }
    const bisectStartFile = path.join(gitDir, 'BISECT_START');
    const bisectProbe = probePathExistsStrict(bisectStartFile);
    if ('error' in bisectProbe) {
      return {
        error: `无法访问游离工作区的 bisect 状态（${bisectProbe.error}），已停止合并：\n目录：${wt.path}`,
      };
    }
    if (bisectProbe.exists) {
      try {
        const startRef = fs.readFileSync(bisectStartFile, 'utf8').trim();
        if (startRef === targetBranchName || startRef === targetBranchRef) {
          return { holder: wt, opLabel: 'bisect（二分排查）' };
        }
      } catch (err) {
        return {
          error: `无法读取游离工作区的 bisect 状态（${err instanceof Error ? err.message : String(err)}），已停止合并：\n目录：${wt.path}`,
        };
      }
    }
  }
  return {};
}

export async function checkGitAncestor(
  cwd: string,
  ancestorRef: string,
  descendantRef: string
): Promise<'yes' | 'no' | 'error'> {
  const res = await runGit(cwd, ['merge-base', '--is-ancestor', ancestorRef, descendantRef], 8_000);
  if (res.executionError) return 'error';
  if (res.exitCode === 0) return 'yes';
  if (res.exitCode === 1) return 'no';
  return 'error';
}

export type RollbackState = 'not-needed' | 'aborted-and-verified' | 'unverified';

export interface RollbackOutcome {
  state: RollbackState;
  detail?: string;
}

export function formatRollbackSuffix(kind: 'rebase' | 'merge', outcome: RollbackOutcome): string {
  if (outcome.state === 'aborted-and-verified') {
    return kind === 'rebase'
      ? '，已自动回滚 rebase --abort 保留原有提交'
      : '，已自动回滚 merge --abort';
  }
  if (outcome.state === 'not-needed') {
    return '（本次 Git 操作未产生可检测的分支或工作区变更）';
  }
  return `，⚠️ ${outcome.detail || '自动回滚未能完全确认，请手动检查工作区 Git 状态'}`;
}

export async function verifyRebaseMatchesOperation(
  worktreePath: string,
  expectedCommonDir: string,
  expectedBranchRef: string,
  expectedOrigHead: string,
  expectedOnto: string
): Promise<boolean> {
  const actualCommon = await getGitCommonDir(worktreePath);
  if (!actualCommon || actualCommon !== expectedCommonDir) return false;
  const gitDir = await resolveGitDir(worktreePath);
  if (!gitDir) return false;
  for (const sub of ['rebase-merge', 'rebase-apply']) {
    if (!fs.existsSync(path.join(gitDir, sub))) continue;
    const headName = readTrimmedGitFile(gitDir, sub, 'head-name');
    const origHead =
      readTrimmedGitFile(gitDir, sub, 'orig-head') ||
      readTrimmedGitFile(gitDir, sub, 'original-commit');
    const onto = readTrimmedGitFile(gitDir, sub, 'onto');
    if (headName === expectedBranchRef && origHead === expectedOrigHead && onto === expectedOnto) {
      return true;
    }
  }
  return false;
}

export async function verifyMergeMatchesOperation(
  worktreePath: string,
  expectedCommonDir: string,
  expectedBranchRef: string,
  expectedBaselineSha: string,
  expectedSourceSha: string
): Promise<boolean> {
  const actualCommon = await getGitCommonDir(worktreePath);
  if (!actualCommon || actualCommon !== expectedCommonDir) return false;
  const [symRes, headRes, gitDir] = await Promise.all([
    runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
    runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], 8_000),
    resolveGitDir(worktreePath),
  ]);
  if (symRes.exitCode !== 0 || symRes.stdout.trim() !== expectedBranchRef) return false;
  if (headRes.exitCode !== 0 || headRes.stdout.trim() !== expectedBaselineSha) return false;
  if (!gitDir) return false;
  const mergeHead = readTrimmedGitFile(gitDir, 'MERGE_HEAD');
  return mergeHead === expectedSourceSha;
}

export async function verifyWorktreeRestoredTo(
  worktreePath: string,
  expectedBranchRef: string,
  expectedSha: string
): Promise<boolean> {
  const [symRes, headRes, refRes, op, st] = await Promise.all([
    runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
    runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], 8_000),
    runGit(worktreePath, ['rev-parse', '--verify', `${expectedBranchRef}^{commit}`], 8_000),
    detectInProgressGitOperation(worktreePath),
    inspectGitWorkspaceStatus(worktreePath, 1, 10_000),
  ]);
  return (
    !symRes.executionError &&
    symRes.exitCode === 0 &&
    symRes.stdout.trim() === expectedBranchRef &&
    !headRes.executionError &&
    headRes.exitCode === 0 &&
    headRes.stdout.trim() === expectedSha &&
    !refRes.executionError &&
    refRes.exitCode === 0 &&
    refRes.stdout.trim() === expectedSha &&
    op === null &&
    st.state === 'clean'
  );
}

export function formatWorkspaceStatusError(opts: {
  roleLabel: string;
  dirPath: string;
  status: GitWorkspaceStatus;
  footerHint: string;
  titlePrefix?: string;
}): string {
  const { roleLabel, dirPath, status, footerHint, titlePrefix } = opts;
  if (status.state === 'error') {
    const lines = [
      titlePrefix ? `${titlePrefix}：无法确认${roleLabel}是否安全，已停止合并。` : `无法确认${roleLabel}是否安全，已停止合并。`,
      `目录：${dirPath}`,
      `原因：${status.error || 'git status 查询失败'}`,
      '请检查目录访问权限、文件占用及 Git 状态后重试。',
    ];
    return lines.join('\n');
  }
  const fileLines = status.files.map((f) =>
    f.oldPath !== undefined ? `  ${f.status}  ${f.oldPath} -> ${f.path}` : `  ${f.status}  ${f.path}`
  );
  const remaining = status.totalFiles - status.files.length;
  if (remaining > 0) {
    fileLines.push(`  … 其余 ${remaining} 个文件未列出`);
  }
  const lines = [
    `${roleLabel}存在 ${status.totalFiles} 个未提交改动。`,
    `目录：${dirPath}`,
    '未提交文件：',
    ...fileLines,
    footerHint,
  ];
  return lines.join('\n');
}

export function isLikelyTransientWinFsError(text: string): boolean {
  return /EPERM|EBUSY|EACCES|Permission denied|Access is denied|failed to delete|Directory not empty|Device or resource busy/i.test(
    text
  );
}

export async function verifyTempMergeWorktreeOwnership(
  record: TemporaryMergeWorktreeRecord
): Promise<{ ok: true } | { ok: false; reason: string; missing?: boolean; emptyMissingDotGit?: boolean }> {
  const { worktreePath, repoLocalPath, repoCommonDir, ownerToken, targetBranch } = record;
  const rootCheck = isMergeRootSafeDirectory();
  if (!rootCheck.ok) {
    if (rootCheck.reason === 'merge_root_missing') {
      return { ok: false, reason: 'merge_root_missing', missing: true };
    }
    return { ok: false, reason: rootCheck.reason };
  }
  if (!isManagedMergeWorktreePath(worktreePath)) {
    return { ok: false, reason: 'not_managed_merge_path' };
  }
  const overlapRes = findOverlappingRepoPathStrict(worktreePath, repoLocalPath);
  if (!overlapRes.ok) {
    return { ok: false, reason: `overlap_check_failed:${overlapRes.error}` };
  }
  if (overlapRes.overlap) {
    return { ok: false, reason: `overlaps_registered_repo:${overlapRes.overlap}` };
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(worktreePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { ok: false, reason: 'missing', missing: true };
    }
    return { ok: false, reason: `lstat_error:${code || (err instanceof Error ? err.message : String(err))}` };
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    return { ok: false, reason: 'not_directory_or_symlink' };
  }

  const dotGitKind = inspectWorktreeDotGit(worktreePath);
  if (dotGitKind === 'missing') {
    try {
      const entries = fs.readdirSync(worktreePath);
      if (entries.length === 0) {
        return { ok: false, reason: 'empty_missing_dotgit', emptyMissingDotGit: true };
      }
      return { ok: false, reason: 'orphan_non_empty_dir_missing_dotgit' };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
  if (dotGitKind !== 'linked') {
    return { ok: false, reason: `not_linked_worktree:${dotGitKind}` };
  }
  if (!repoLocalPath || !fs.existsSync(repoLocalPath)) {
    return { ok: false, reason: 'repo_missing' };
  }
  const registered = await isRegisteredWorktreeOfRepo(repoLocalPath, worktreePath);
  if (!registered) {
    return { ok: false, reason: 'unverified_worktree_registration' };
  }
  const actualCommon = await getGitCommonDir(worktreePath);
  if (!actualCommon || actualCommon !== repoCommonDir) {
    return { ok: false, reason: 'repo_common_dir_mismatch' };
  }
  const actualTokenRes = readWorktreeOwnerTokenStrict(worktreePath);
  if (actualTokenRes.state === 'error') {
    return { ok: false, reason: `owner_token_read_error:${actualTokenRes.error}` };
  }
  if (!ownerToken || actualTokenRes.state !== 'present' || actualTokenRes.token !== ownerToken) {
    return { ok: false, reason: 'owner_token_mismatch' };
  }
  if (!targetBranch || !targetBranch.trim()) {
    return { ok: false, reason: 'missing_target_branch_in_record' };
  }
  const symRes = await runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000);
  if (symRes.executionError || symRes.exitCode !== 0) {
    return { ok: false, reason: 'head_ref_unreadable_or_detached' };
  }
  if (symRes.stdout.trim() !== `refs/heads/${targetBranch}`) {
    return { ok: false, reason: `target_branch_mismatch:${symRes.stdout.trim()}` };
  }
  return { ok: true };
}

export async function isStillRegisteredInGitWorktrees(
  repoLocalPath: string,
  worktreePath: string
): Promise<'registered' | 'absent' | 'unknown'> {
  if (!repoLocalPath) return 'unknown';
  const repoProbe = probePathExistsStrict(repoLocalPath);
  if ('error' in repoProbe || !repoProbe.exists) return 'unknown';
  try {
    const entries = await listGitWorktrees(repoLocalPath);
    const targetNorm = normalizePathForCompare(worktreePath);
    return entries.some((wt) => !wt.isMain && normalizePathForCompare(wt.path) === targetNorm)
      ? 'registered'
      : 'absent';
  } catch {
    return 'unknown';
  }
}

export async function cleanupFailedTempWorktreeCreation(
  record: TemporaryMergeWorktreeRecord,
  contextReason: string
): Promise<{ removed: boolean; reason?: string }> {
  const { worktreePath, repoLocalPath, repoCommonDir, targetBranch, ownerToken } = record;
  const markManual = (reason: string) => {
    updateMergeWorktreeRecordSafe(worktreePath, {
      phase: 'manual-review',
      lastCleanupError: `${contextReason}:${reason}`.slice(0, 400),
    });
    return { removed: false, reason };
  };
  const pathProbe = probePathExistsStrict(worktreePath);
  if ('error' in pathProbe) {
    return markManual(`lstat_error:${pathProbe.error}`);
  }
  if (!pathProbe.exists) {
    const regState = await isStillRegisteredInGitWorktrees(repoLocalPath, worktreePath);
    if (regState !== 'absent') {
      return markManual('stale_git_registration');
    }
    removeMergeWorktreeRecord(worktreePath);
    return { removed: true };
  }
  const rootCheck = isMergeRootSafeDirectory();
  if (!rootCheck.ok) return markManual(rootCheck.reason);
  if (!isManagedMergeWorktreePath(worktreePath)) return markManual('not_managed_merge_path');
  const overlapRes = findOverlappingRepoPathStrict(worktreePath, repoLocalPath);
  if (!overlapRes.ok) return markManual(`overlap_check_failed:${overlapRes.error}`);
  if (overlapRes.overlap) return markManual(`overlaps_registered_repo:${overlapRes.overlap}`);

  let topStat: fs.Stats;
  try {
    topStat = fs.lstatSync(worktreePath);
  } catch (err) {
    return markManual(`lstat_error:${err instanceof Error ? err.message : String(err)}`);
  }
  if (topStat.isSymbolicLink() || !topStat.isDirectory()) {
    return markManual('not_directory_or_symlink');
  }

  let releaseLock: () => void;
  try {
    releaseLock = acquireWorkspaceWriteLock(worktreePath, '清理失败的临时合并目录');
  } catch {
    return markManual('workspace_locked');
  }
  try {
    const dotGitKind = inspectWorktreeDotGit(worktreePath);
    if (dotGitKind === 'missing') {
      try {
        const entries = fs.readdirSync(worktreePath);
        if (entries.length === 0) {
          fs.rmdirSync(worktreePath);
          const regState = await isStillRegisteredInGitWorktrees(repoLocalPath, worktreePath);
          if (regState !== 'absent') return markManual('stale_git_registration');
          removeMergeWorktreeRecord(worktreePath);
          return { removed: true };
        }
        return markManual('non_empty_dir_missing_dotgit');
      } catch (err) {
        return markManual(err instanceof Error ? err.message : String(err));
      }
    }
    if (dotGitKind !== 'linked') return markManual(`not_linked_worktree:${dotGitKind}`);
    const [registered, actualCommon, symRes, inProg, st] = await Promise.all([
      isRegisteredWorktreeOfRepo(repoLocalPath, worktreePath),
      getGitCommonDir(worktreePath),
      runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
      detectInProgressGitOperation(worktreePath),
      inspectGitWorkspaceStatus(worktreePath, 1, 10_000),
    ]);
    if (!registered) return markManual('unverified_worktree_registration');
    if (!actualCommon || actualCommon !== repoCommonDir) return markManual('repo_common_dir_mismatch');
    const tokRes = readWorktreeOwnerTokenStrict(worktreePath);
    if (tokRes.state === 'error') return markManual(`owner_token_read_error:${tokRes.error}`);
    if (tokRes.state === 'present' && tokRes.token !== ownerToken) return markManual('owner_token_mismatch');
    if (symRes.executionError || symRes.exitCode !== 0 || symRes.stdout.trim() !== `refs/heads/${targetBranch}`) {
      return markManual('target_branch_mismatch');
    }
    if (inProg !== null) return markManual(`in_progress_${inProg.kind}`);
    if (st.state !== 'clean') return markManual(st.state === 'dirty' ? 'temp_worktree_dirty' : 'status_error');
    const rmRes = await runGit(repoLocalPath, ['worktree', 'remove', worktreePath], 30_000);
    if (rmRes.exitCode !== 0 || rmRes.executionError || fs.existsSync(worktreePath)) {
      return markManual(formatGitFailureOutput(rmRes) || 'git_worktree_remove_failed');
    }
    removeMergeWorktreeRecord(worktreePath);
    return { removed: true };
  } finally {
    releaseLock();
  }
}

export async function finalizeMissingTempWorktree(
  repoLocalPath: string,
  worktreePath: string
): Promise<{ removed: boolean; reason?: string; manualReview?: boolean }> {
  const regState = await isStillRegisteredInGitWorktrees(repoLocalPath, worktreePath);
  if (regState !== 'absent') {
    const reason = regState === 'registered' ? 'stale_git_registration' : 'repo_unreachable_verify_registration';
    updateMergeWorktreeRecordSafe(worktreePath, {
      phase: 'manual-review',
      lastCleanupError: reason,
    });
    return { removed: false, reason, manualReview: true };
  }
  removeMergeWorktreeRecord(worktreePath);
  return { removed: true };
}

export async function cleanupTemporaryMergeWorktree(
  record: TemporaryMergeWorktreeRecord,
  opts?: { skipAbort?: boolean }
): Promise<{ removed: boolean; reason?: string; manualReview?: boolean }> {
  const { worktreePath, repoLocalPath, repoCommonDir, targetBranch, expectedBaselineSha, expectedMergeSourceSha } =
    record;
  // `manual-review` is a terminal state for automated cleanup: never touch or downgrade it
  if (record.phase === 'manual-review') {
    return {
      removed: false,
      reason: record.lastCleanupError || 'manual_review_required',
      manualReview: true,
    };
  }
  updateMergeWorktreeRecordSafe(worktreePath, { phase: 'cleanup-pending' });

  const initialCheck = await verifyTempMergeWorktreeOwnership(record);
  if (!initialCheck.ok) {
    if (initialCheck.missing) {
      return await finalizeMissingTempWorktree(repoLocalPath, worktreePath);
    }
    if (initialCheck.emptyMissingDotGit) {
      try {
        fs.rmdirSync(worktreePath);
        return await finalizeMissingTempWorktree(repoLocalPath, worktreePath);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        updateMergeWorktreeRecordSafe(worktreePath, { lastCleanupError: reason });
        return { removed: false, reason };
      }
    }
    const isManual =
      initialCheck.reason === 'owner_token_mismatch' ||
      initialCheck.reason.startsWith('owner_token_read_error');
    updateMergeWorktreeRecordSafe(worktreePath, {
      phase: isManual ? 'manual-review' : 'cleanup-pending',
      lastCleanupError: initialCheck.reason,
    });
    return { removed: false, reason: initialCheck.reason, manualReview: isManual };
  }

  // Only abort a leftover merge when opts.skipAbort is NOT set AND verifyMergeMatchesOperation confirms
  // HEAD === expectedBaselineSha AND MERGE_HEAD === expectedMergeSourceSha AND branch/commonDir match!
  const inProg = await detectInProgressGitOperation(worktreePath);
  if (inProg?.kind === 'error') {
    updateMergeWorktreeRecordSafe(worktreePath, { lastCleanupError: 'in_progress_status_error' });
    return { removed: false, reason: 'in_progress_status_error' };
  }
  if (inProg?.kind === 'merge') {
    const owned =
      !opts?.skipAbort &&
      Boolean(expectedBaselineSha && expectedMergeSourceSha) &&
      (await verifyMergeMatchesOperation(
        worktreePath,
        repoCommonDir,
        `refs/heads/${targetBranch}`,
        expectedBaselineSha!,
        expectedMergeSourceSha!
      ));
    if (!owned) {
      const reason = opts?.skipAbort ? 'abort_skipped_unverified_by_caller' : 'in_progress_merge_unverified';
      updateMergeWorktreeRecordSafe(worktreePath, {
        phase: 'manual-review',
        lastCleanupError: reason,
      });
      return { removed: false, reason, manualReview: true };
    }
    const abortRes = await runGit(worktreePath, ['merge', '--abort'], 20_000);
    if (abortRes.exitCode !== 0 || abortRes.executionError) {
      const reason = `merge_abort_failed:${formatGitFailureOutput(abortRes)}`;
      updateMergeWorktreeRecordSafe(worktreePath, { phase: 'manual-review', lastCleanupError: reason });
      return { removed: false, reason, manualReview: true };
    }
  } else if (inProg) {
    const reason = `in_progress_${inProg.kind}`;
    updateMergeWorktreeRecordSafe(worktreePath, { phase: 'manual-review', lastCleanupError: reason });
    return { removed: false, reason, manualReview: true };
  }

  const backoffs = [250, 600, 1200];
  let lastErr = 'git_worktree_remove_failed';
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    if (attempt > 0) {
      // Re-verify full ownership before EVERY retry so a replaced dir/junction during backoff is never deleted
      const recheck = await verifyTempMergeWorktreeOwnership({
        ...record,
        repoCommonDir,
        targetBranch,
      });
      if (!recheck.ok) {
        if (recheck.missing) {
          return await finalizeMissingTempWorktree(repoLocalPath, worktreePath);
        }
        updateMergeWorktreeRecordSafe(worktreePath, { lastCleanupError: recheck.reason });
        return { removed: false, reason: recheck.reason };
      }
      const reOp = await detectInProgressGitOperation(worktreePath);
      if (reOp) {
        const reason = `in_progress_${reOp.kind}`;
        updateMergeWorktreeRecordSafe(worktreePath, { phase: 'manual-review', lastCleanupError: reason });
        return { removed: false, reason, manualReview: true };
      }
    }
    const st = await inspectGitWorkspaceStatus(worktreePath, 1, 10_000);
    if (st.state !== 'clean') {
      const reason = st.state === 'dirty' ? 'temp_worktree_dirty' : `status_error:${st.error || ''}`;
      updateMergeWorktreeRecordSafe(worktreePath, { lastCleanupError: reason });
      return { removed: false, reason };
    }
    const rmRes = await runGit(repoLocalPath, ['worktree', 'remove', worktreePath], 30_000);
    if (rmRes.exitCode === 0 && !rmRes.executionError && !fs.existsSync(worktreePath)) {
      removeMergeWorktreeRecord(worktreePath);
      // Do NOT run unconditional repo-wide `git worktree prune` after a clean `worktree remove`
      return { removed: true };
    }
    lastErr = formatGitFailureOutput(rmRes) || 'git_worktree_remove_failed';
    if (attempt < backoffs.length && isLikelyTransientWinFsError(lastErr)) {
      await sleepMs(backoffs[attempt]);
      continue;
    }
    break;
  }
  updateMergeWorktreeRecordSafe(worktreePath, { lastCleanupError: lastErr });
  // NEVER delete the target branch and NEVER fall back to destructive recursive fs.rmSync
  return { removed: false, reason: lastErr };
}

export async function cleanupOrphanMergeWorktrees(): Promise<OrphanMergeCleanupResult> {
  const loaded = readMergeWorktreeRegistryStrict();
  if (!loaded.ok) {
    console.warn(`[codeup-auto] Skipping orphan merge worktree cleanup: ${loaded.error}`);
    return {
      removed: 0,
      remaining: 1,
      details: [
        {
          worktreePath: MERGE_WORKTREE_REGISTRY_FILE,
          targetBranch: '',
          phase: 'manual-review',
          status: 'remaining',
          reason: `registry_unreadable:${loaded.error || 'unknown'}`,
        },
      ],
    };
  }
  const records = Object.values(loaded.records);
  let removed = 0;
  let remaining = loaded.malformed.length;
  const details: OrphanMergeCleanupDetail[] = [...loaded.malformed];
  if (records.length === 0) return { removed, remaining, details };
  for (const rec of records) {
    if (rec.phase === 'manual-review') {
      remaining += 1;
      details.push({
        worktreePath: rec.worktreePath,
        targetBranch: rec.targetBranch || '',
        phase: 'manual-review',
        status: 'remaining',
        reason: rec.lastCleanupError ? `manual_review_required:${rec.lastCleanupError}` : 'manual_review_required',
      });
      continue;
    }
    const norm = normalizePathForCompare(rec.worktreePath);
    if (activeMergeWorktreePaths.has(norm)) {
      remaining += 1;
      details.push({
        worktreePath: rec.worktreePath,
        targetBranch: rec.targetBranch || '',
        phase: rec.phase || 'unknown',
        status: 'remaining',
        reason: 'active_in_process',
      });
      continue;
    }
    let releaseLock: (() => void) | null = null;
    try {
      releaseLock = acquireWorkspaceWriteLock(rec.worktreePath, '清理残留临时合并目录');
    } catch {
      remaining += 1;
      details.push({
        worktreePath: rec.worktreePath,
        targetBranch: rec.targetBranch || '',
        phase: rec.phase || 'unknown',
        status: 'remaining',
        reason: 'workspace_locked',
      });
      continue;
    }
    try {
      const res = await cleanupTemporaryMergeWorktree(rec);
      if (res.removed) {
        removed += 1;
        details.push({
          worktreePath: rec.worktreePath,
          targetBranch: rec.targetBranch || '',
          phase: rec.phase || 'unknown',
          status: 'removed',
        });
      } else {
        remaining += 1;
        details.push({
          worktreePath: rec.worktreePath,
          targetBranch: rec.targetBranch || '',
          phase: rec.phase || 'unknown',
          status: 'remaining',
          reason: res.reason,
        });
      }
    } finally {
      releaseLock();
    }
  }
  return { removed, remaining, details };
}

export async function createTemporaryMergeWorktree(opts: {
  repoLocalPath: string;
  repoCommonDir: string;
  repoIdentityHash: string;
  targetBranch: string;
  createFromRemoteRef?: string;
}): Promise<{ record: TemporaryMergeWorktreeRecord; releaseLock: () => void }> {
  const { repoLocalPath, repoCommonDir, repoIdentityHash, targetBranch, createFromRemoteRef } = opts;
  fs.mkdirSync(MERGE_WORKTREES_DIR, { recursive: true });
  const rootCheck = isMergeRootSafeDirectory();
  if (!rootCheck.ok) {
    throw new Error(`临时合并根目录不可用（不能是符号链接）：${MERGE_WORKTREES_DIR}（${rootCheck.reason}）`);
  }

  let worktreePath = '';
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(MERGE_WORKTREES_DIR, `m-${crypto.randomBytes(4).toString('hex')}`);
    if (!fs.existsSync(candidate)) {
      worktreePath = candidate;
      break;
    }
  }
  if (!worktreePath) {
    throw new Error(`无法在 ${MERGE_WORKTREES_DIR} 中分配唯一的临时合并目录`);
  }

  const overlapRes = findOverlappingRepoPathStrict(worktreePath, repoLocalPath);
  if (!overlapRes.ok) {
    throw createHttpError(`无法校验临时合并目录路径安全性：${overlapRes.error}`, 500);
  }
  if (overlapRes.overlap) {
    throw createHttpError(
      `临时合并目录（${MERGE_WORKTREES_DIR}）与已注册仓库目录（${overlapRes.overlap}）重叠。请将 CODEUP_DATA_DIR 配置在代码仓库外部后重试。`,
      409
    );
  }

  const record: TemporaryMergeWorktreeRecord = {
    operationId: crypto.randomUUID(),
    repoLocalPath,
    repoCommonDir,
    repoIdentityHash,
    worktreePath,
    targetBranch,
    ownerToken: crypto.randomUUID(),
    phase: 'planned',
    createdAt: Date.now(),
  };

  // Persist record BEFORE invoking git worktree add so even an abrupt crash mid-checkout is tracked
  saveMergeWorktreeRecord(record);
  const normKey = normalizePathForCompare(worktreePath);
  activeMergeWorktreePaths.add(normKey);

  // Never pass --force or --ignore-other-worktrees so Git's native branch-checkout guard remains intact.
  record.phase = 'adding';
  updateMergeWorktreeRecordSafe(worktreePath, { phase: 'adding' });
  const addArgs = createFromRemoteRef
    ? ['worktree', 'add', '--track', '-b', targetBranch, worktreePath, createFromRemoteRef]
    : ['worktree', 'add', worktreePath, targetBranch];
  const addRes = await runGit(repoLocalPath, addArgs, 120_000);
  if (addRes.exitCode !== 0 || addRes.executionError) {
    const rawErr = formatGitFailureOutput(addRes);
    const cleanRes = await cleanupFailedTempWorktreeCreation(record, 'add_failed').catch((e) => ({
      removed: false,
      reason: e instanceof Error ? e.message : String(e),
    }));
    activeMergeWorktreePaths.delete(normKey);
    const residualHint = !cleanRes.removed
      ? `\n（注意：残留目录未能自动移除，已标记为 manual-review：${worktreePath}（${
          cleanRes.reason || '未知原因'
        }），请检查后手动执行 git worktree remove。）`
      : '';
    if (/already checked out at|already used by worktree at/i.test(rawErr)) {
      throw createHttpError(
        `目标分支 "${targetBranch}" 刚刚被其他工作区检出，已中止合并以避免冲突：\n${rawErr}${residualHint}`,
        409
      );
    }
    throw new Error(`创建临时合并工作区（${targetBranch}）失败：${rawErr || 'git worktree add 失败'}${residualHint}`);
  }

  const tokenWritten = writeWorktreeOwnerToken(worktreePath, record.ownerToken);
  if (!tokenWritten) {
    const cleanRes = await cleanupFailedTempWorktreeCreation(record, 'owner_token_write_failed').catch((e) => ({
      removed: false,
      reason: e instanceof Error ? e.message : String(e),
    }));
    activeMergeWorktreePaths.delete(normKey);
    throw new Error(
      `写入临时合并工作区归属令牌失败，已中止合并（目录：${worktreePath}${
        cleanRes.removed
          ? '，已自动移除空临时目录'
          : `，未能自动移除（${cleanRes.reason || '未知原因'}），请手动检查并移除`
      }）`
    );
  }
  record.phase = 'registered';
  updateMergeWorktreeRecordSafe(worktreePath, { phase: 'registered' });

  let releaseLock: () => void;
  try {
    releaseLock = acquireWorkspaceWriteLock(worktreePath, '临时合并工作区');
  } catch (err) {
    // Do NOT delete a worktree we failed to lock (another operation holds the lock!)
    updateMergeWorktreeRecordSafe(worktreePath, {
      phase: 'manual-review',
      lastCleanupError: 'workspace_locked_after_create',
    });
    activeMergeWorktreePaths.delete(normKey);
    const msg = err instanceof Error ? err.message : String(err);
    throw createHttpError(
      `临时合并工作区创建后加锁失败（已保留并标记为 manual-review：${worktreePath}）：${msg}`,
      409
    );
  }

  const postCheckoutStatus = await inspectGitWorkspaceStatus(worktreePath, 5, 15_000);
  if (postCheckoutStatus.state !== 'clean') {
    let cleanupNote = '';
    try {
      const cleanRes = await cleanupTemporaryMergeWorktree(record);
      if (!cleanRes.removed) {
        cleanupNote = `\n（注意：临时目录未能自动移除，已保留：${worktreePath}（${
          cleanRes.reason || '未知原因'
        }））`;
      }
    } catch (cleanErr) {
      cleanupNote = `\n（注意：临时目录清理异常，已保留：${worktreePath}（${
        cleanErr instanceof Error ? cleanErr.message : String(cleanErr)
      }））`;
    } finally {
      activeMergeWorktreePaths.delete(normKey);
      releaseLock();
    }
    throw new Error(
      `新检出的临时合并工作区状态异常（可能受 core.autocrlf、Git 过滤器或 post-checkout hook 影响）：\n${
        postCheckoutStatus.state === 'error'
          ? postCheckoutStatus.error
          : postCheckoutStatus.files.map((f) => `  ${f.status}  ${f.path}`).join('\n')
      }${cleanupNote}`
    );
  }

  return { record, releaseLock };
}

export function isLikelyGitConflict(output: string): boolean {
  return /\bCONFLICT\b|could not apply|Resolve all conflicts|Automatic merge failed|fix conflicts and then commit/i.test(
    output
  );
}
