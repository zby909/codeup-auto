import fs from 'node:fs';
import path from 'node:path';
import {
  isHardProtectedBranch,
  isProtectedBranch,
  isReleaseBranch,
  MERGE_WORKTREES_DIR,
  normalizeBranchName,
  normalizePathForCompare,
} from '../config.js';
import {
  acquireWorkspaceWriteLock,
  activeRepoCommonMerges,
  activeRepoMerges,
  getActiveRepoSharedMetaOpOwner,
  hasActiveDirectRunInCommonRepo,
  hasActiveRunOnPath,
  isServerShuttingDown,
  normalizePhysicalRepoKey,
} from '../runners/runtime-state.js';
import {
  createHttpError,
  formatGitFailureOutput,
  redactSecretsInGitText,
  runGit,
  type GitCommandResult,
} from './exec.js';
import {
  activeMergeWorktreePaths,
  assertWorktreeNotQuarantinedForDelivery,
  clearQuarantinedSourceBranchIfDifferent,
  findOverlappingRepoPathStrict,
  isStrictV2Receipt,
  quarantineRebasedSourceOrFailClosed,
  quarantineSourceBranchUnverified,
  readMergeReceiptsStrict,
  updateMergeWorktreeRecordSafe,
  writeMergeReceipts,
  type LocalMergeReceiptV2,
  type MergeBranchesLocalOptions,
  type MergeBranchesLocalResult,
  type MergeExecutionStrategy,
  type MergePushStatus,
  type MergeSideEffects,
  type MergeWarningCode,
  type StoredMergeReceiptEntry,
  type TemporaryMergeWorktreeRecord,
} from './merge-state.js';
import {
  checkGitAncestor,
  cleanupTemporaryMergeWorktree,
  createTemporaryMergeWorktree,
  detectInProgressGitOperation,
  detectWorktreeRebasingBranch,
  formatRollbackSuffix,
  formatWorkspaceStatusError,
  inspectOriginRemoteIdentity,
  isLikelyGitConflict,
  queryRemoteRefExact,
  verifyMergeMatchesOperation,
  verifyRebaseMatchesOperation,
  verifyWorktreeRestoredTo,
  type OriginRemoteIdentity,
  type RollbackOutcome,
} from './merge-worktree.js';
import {
  formatSafeRemoteDisplay,
  getGitCommonDir,
  getRepoIdentityFingerprint,
  getSafeRepoIdentityHash,
  isSafeBranchName,
} from './repo.js';
import {
  inspectGitWorkspaceStatus,
  inspectWorktreeDotGit,
  listGitWorktrees,
  readWorktreeOwnerToken,
  readWorktreeOwnerTokenStrict,
  type GitWorktreeInfo,
} from './status.js';
import {
  getWorktreeRegistryEntry,
  hasLocalIgnoredChanges,
  isManagedWorktreePath,
} from './worktree-registry.js';

export async function mergeBranchesLocal(
  options: MergeBranchesLocalOptions
): Promise<MergeBranchesLocalResult> {
  if (isServerShuttingDown()) {
    throw createHttpError('服务正在关闭或重启，暂不接受新的分支合并请求', 503);
  }
  const repoLocalPath = options.repoLocalPath;
  if (!repoLocalPath || !fs.existsSync(repoLocalPath)) {
    throw createHttpError('本地主仓库路径不存在', 400);
  }
  const repoCommonDir = await getGitCommonDir(repoLocalPath);
  if (!repoCommonDir) {
    throw createHttpError('本地主仓库不是有效的 Git 仓库', 400);
  }
  if (isServerShuttingDown()) {
    throw createHttpError('服务正在关闭或重启，暂不接受新的分支合并请求', 503);
  }
  if (options.requireSourceWorktree && (!options.sourceWorktreePath || !fs.existsSync(options.sourceWorktreePath))) {
    throw createHttpError(
      `源任务工作区目录已不存在或无法访问，为避免跳过未提交改动检查已中止合并：\n${options.sourceWorktreePath || '未知路径'}`,
      409
    );
  }
  const repoLockKey = normalizePhysicalRepoKey(repoLocalPath);
  if (activeRepoCommonMerges.has(repoCommonDir) || activeRepoMerges.has(repoLockKey)) {
    throw createHttpError('当前仓库正在执行另一项分支合并，请等待其完成后重试', 409);
  }
  const busySharedMeta = getActiveRepoSharedMetaOpOwner(repoLocalPath, repoCommonDir);
  if (busySharedMeta) {
    throw createHttpError(`当前仓库正在执行「${busySharedMeta}」，请等待完成后再执行分支合并`, 409);
  }
  const busyDirect = hasActiveDirectRunInCommonRepo(repoLocalPath, repoCommonDir);
  if (busyDirect) {
    throw createHttpError(
      `当前仓库存在直连任务 [${busyDirect.workitem_serial}] 正在运行，禁止在运行期间执行分支合并`,
      409
    );
  }

  // Acquire workspace write locks in deterministic canonical order (main repo + source worktree)
  const lockTargets = new Map<string, string>();
  lockTargets.set(repoLockKey, repoLocalPath);
  if (options.sourceWorktreePath && fs.existsSync(options.sourceWorktreePath)) {
    const srcKey = normalizePhysicalRepoKey(options.sourceWorktreePath);
    if (srcKey && !lockTargets.has(srcKey)) {
      lockTargets.set(srcKey, options.sourceWorktreePath);
    }
  }
  const sortedLockKeys = Array.from(lockTargets.keys()).sort();
  const acquiredReleases: Array<{ key: string; release: () => void }> = [];
  const heldLockKeys = new Set<string>();
  try {
    for (const k of sortedLockKeys) {
      const p = lockTargets.get(k)!;
      const release = acquireWorkspaceWriteLock(p, '本地分支合并');
      acquiredReleases.push({ key: k, release });
      heldLockKeys.add(k);
    }
  } catch (err) {
    for (let i = acquiredReleases.length - 1; i >= 0; i--) {
      acquiredReleases[i].release();
    }
    throw err;
  }

  activeRepoCommonMerges.add(repoCommonDir);
  activeRepoMerges.add(repoLockKey);
  try {
    options.beforeMutateGuard?.();
    return await mergeBranchesLocalImpl(options, {
      repoCommonDir,
      repoLockKey,
      heldLockKeys,
      acquireExtraLock: (dirPath: string) => {
        const k = normalizePhysicalRepoKey(dirPath);
        if (!k || heldLockKeys.has(k)) return;
        const release = acquireWorkspaceWriteLock(dirPath, '本地分支合并');
        acquiredReleases.push({ key: k, release });
        heldLockKeys.add(k);
      },
    });
  } finally {
    activeRepoMerges.delete(repoLockKey);
    activeRepoCommonMerges.delete(repoCommonDir);
    for (let i = acquiredReleases.length - 1; i >= 0; i--) {
      acquiredReleases[i].release();
    }
  }
}

interface MergeLockContext {
  repoCommonDir: string;
  repoLockKey: string;
  heldLockKeys: Set<string>;
  acquireExtraLock: (dirPath: string) => void;
}

interface PushVerificationOutcome {
  pushed: boolean;
  pushPerformed: boolean;
  pushStatus: 'succeeded' | 'failed' | 'unknown';
  retryablePush: boolean;
  pushError?: string;
  warning?: string;
  logLine: string;
}

async function assertPushCwdAndRemoteIdentity(
  pushCwd: string,
  expectedCommonDir: string,
  expectedOrigin: OriginRemoteIdentity
): Promise<void> {
  const actualCommon = await getGitCommonDir(pushCwd);
  if (!actualCommon || actualCommon !== expectedCommonDir) {
    throw createHttpError(
      `推送前工作区身份核验失败（与目标主仓库不属于同一 Git 仓库），已中止推送：\n${pushCwd}`,
      409
    );
  }
  const liveOrigin = await inspectOriginRemoteIdentity(pushCwd);
  if (
    !liveOrigin.hasOrigin ||
    !liveOrigin.supportedScheme ||
    liveOrigin.pushUrlCount !== 1 ||
    !liveOrigin.fetchMatchesPush ||
    liveOrigin.fetchUrlSafeHash !== expectedOrigin.fetchUrlSafeHash ||
    liveOrigin.pushUrlSafeHashes[0] !== expectedOrigin.pushUrlSafeHashes[0]
  ) {
    throw createHttpError(
      '推送前检测到 origin 远程仓库地址或 pushurl 发生变化/不一致，为避免推送到错误仓库已中止推送。',
      409
    );
  }
}

async function executeVerifiedPush(opts: {
  repoLocalPath: string;
  repoCommonDir: string;
  expectedOrigin: OriginRemoteIdentity;
  pushCwd: string;
  shaToPush: string;
  targetBranch: string;
  targetBranchRef: string;
  expectedRemoteBeforeSha: string;
  receiptSaved: boolean;
  isRetry: boolean;
}): Promise<PushVerificationOutcome> {
  const {
    repoLocalPath,
    repoCommonDir,
    expectedOrigin,
    pushCwd,
    shaToPush,
    targetBranch,
    targetBranchRef,
    expectedRemoteBeforeSha,
    receiptSaved,
    isRetry,
  } = opts;
  const shortSha = shaToPush.slice(0, 7);
  // Strict FF + CAS invariant: verify expectedRemoteBeforeSha is an exact 40/64-hex commit SHA AND an ancestor of shaToPush
  // BEFORE passing --force-with-lease=<ref>:<expect>, so --force-with-lease can NEVER overwrite non-ancestors,
  // yet still blocks silently recreating a deleted branch or resurrecting a rewound branch between fetch and push!
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(expectedRemoteBeforeSha)) {
    return {
      pushed: false,
      pushPerformed: false,
      pushStatus: 'failed',
      retryablePush: false,
      pushError: '缺少有效的远程基准 SHA，已拒绝推送。',
      warning: `缺少有效的远程基准 SHA，本地提交（${shortSha}）已保留，禁止自动推送。`,
      logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 被拦截（缺少远程基准 SHA）`,
    };
  }
  const ffGuard = await checkGitAncestor(repoLocalPath, expectedRemoteBeforeSha, shaToPush);
  if (ffGuard !== 'yes') {
    return {
      pushed: false,
      pushPerformed: false,
      pushStatus: 'failed',
      retryablePush: false,
      pushError: `本地提交 ${shortSha} 不包含远程基准 ${expectedRemoteBeforeSha.slice(0, 7)}，已拒绝非快进推送。`,
      warning: `本地提交 ${shortSha} 未包含远程基准 ${expectedRemoteBeforeSha.slice(0, 7)}，已拒绝推送。`,
      logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 被拦截（非快进祖先关系）`,
    };
  }
  // Explicit --no-follow-tags, --recurse-submodules=no, and exact-SHA --force-with-lease CAS guard
  const pushRes = await runGit(
    pushCwd,
    [
      'push',
      '--no-follow-tags',
      '--recurse-submodules=no',
      `--force-with-lease=${targetBranchRef}:${expectedRemoteBeforeSha}`,
      'origin',
      `${shaToPush}:${targetBranchRef}`,
    ],
    120_000
  );
  if (pushRes.exitCode === 0 && !pushRes.executionError) {
    return {
      pushed: true,
      pushPerformed: true,
      pushStatus: 'succeeded',
      retryablePush: false,
      logLine: isRetry ? `已补推 origin/${targetBranch}（${shortSha}）` : `已推送 origin/${targetBranch}（${shortSha}）`,
    };
  }
  const rawPushErr =
    pushRes.executionError === 'timeout'
      ? `推送超时（120 秒）：${formatGitFailureOutput(pushRes) || '等待远程响应超时'}`
      : formatGitFailureOutput(pushRes) || `git push 失败（退出码 ${pushRes.exitCode}）`;

  // Re-verify the exact same pushCwd & remote identity before probing so we never query a different remote
  try {
    await assertPushCwdAndRemoteIdentity(pushCwd, repoCommonDir, expectedOrigin);
  } catch (idErr) {
    const idMsg = redactSecretsInGitText(idErr instanceof Error ? idErr.message : String(idErr));
    return {
      pushed: false,
      pushPerformed: true,
      pushStatus: 'unknown',
      retryablePush: false,
      pushError: rawPushErr,
      warning: `推送异常且无法在同一远程仓库上下文复核（${idMsg}），请手动核对远程状态。`,
      logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 结果未知：${rawPushErr}`,
    };
  }

  // Re-probe origin using structured ls-remote from the same verified pushCwd
  const probe = await queryRemoteRefExact(pushCwd, targetBranchRef, 12_000);
  if (probe.state === 'exists') {
    if (probe.sha === shaToPush) {
      return {
        pushed: true,
        pushPerformed: true,
        pushStatus: 'succeeded',
        retryablePush: false,
        logLine: `推送命令返回异常，但核验远程 origin/${targetBranch} 已更新为 ${shortSha}`,
      };
    }
    if (probe.sha === expectedRemoteBeforeSha) {
      return {
        pushed: false,
        pushPerformed: true,
        pushStatus: 'failed',
        retryablePush: receiptSaved,
        pushError: rawPushErr,
        warning: receiptSaved
          ? `远程 origin/${targetBranch} 未发生变化（仍为 ${expectedRemoteBeforeSha.slice(
              0,
              7
            )}），本地提交（${shortSha}）已保留，可稍后重试「合并并推送」补推。`
          : `远程 origin/${targetBranch} 未发生变化，本地提交（${shortSha}）已保留，请手动推送。`,
        logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 失败：${rawPushErr}`,
      };
    }
    // Remote moved to a different SHA; fetch once and verify the fetched SHA actually matches probe.sha
    const fetchRes = await runGit(
      pushCwd,
      ['fetch', 'origin', `+${targetBranchRef}:refs/remotes/origin/${targetBranch}`],
      20_000
    );
    if (fetchRes.exitCode !== 0 || fetchRes.executionError) {
      return {
        pushed: false,
        pushPerformed: true,
        pushStatus: 'unknown',
        retryablePush: false,
        pushError: rawPushErr,
        warning: `远程 origin/${targetBranch} 已变更为 ${probe.sha.slice(
          0,
          7
        )}，但拉取核验失败，无法确认其是否包含 ${shortSha}，请先手动核对远程。`,
        logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 状态未知：${rawPushErr}`,
      };
    }
    const fetchedShaRes = await runGit(
      repoLocalPath,
      ['rev-parse', '--verify', `refs/remotes/origin/${targetBranch}^{commit}`],
      8_000
    );
    const liveRemoteSha =
      fetchedShaRes.exitCode === 0 && !fetchedShaRes.executionError ? fetchedShaRes.stdout.trim() : '';
    if (!liveRemoteSha || liveRemoteSha !== probe.sha) {
      return {
        pushed: false,
        pushPerformed: true,
        pushStatus: 'unknown',
        retryablePush: false,
        pushError: rawPushErr,
        warning: `远程 origin/${targetBranch} 在复核期间持续变化，无法确认是否包含 ${shortSha}，请先核对远程状态。`,
        logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 状态未知：${rawPushErr}`,
      };
    }
    const [delivered, rewound] = await Promise.all([
      checkGitAncestor(repoLocalPath, shaToPush, liveRemoteSha),
      checkGitAncestor(repoLocalPath, liveRemoteSha, expectedRemoteBeforeSha),
    ]);
    if (delivered === 'yes') {
      return {
        pushed: true,
        pushPerformed: true,
        pushStatus: 'succeeded',
        retryablePush: false,
        logLine: `推送命令返回异常，但核验远程 origin/${targetBranch}（${liveRemoteSha.slice(
          0,
          7
        )}）已包含本次提交 ${shortSha}`,
      };
    }
    if (delivered === 'no') {
      const relationText =
        rewound === 'yes'
          ? `远程 origin/${targetBranch} 已回退至 ${liveRemoteSha.slice(0, 7)}`
          : `远程 origin/${targetBranch} 已变更为 ${liveRemoteSha.slice(0, 7)}（未包含本次提交 ${shortSha}）`;
      return {
        pushed: false,
        pushPerformed: true,
        pushStatus: 'failed',
        retryablePush: false,
        pushError: rawPushErr,
        warning: `${relationText}，本地合并已保留且禁止直接补推，请先同步远程后重新处理。`,
        logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 被拒绝（远程已变化）：${rawPushErr}`,
      };
    }
    return {
      pushed: false,
      pushPerformed: true,
      pushStatus: 'unknown',
      retryablePush: false,
      pushError: rawPushErr,
      warning: `远程 origin/${targetBranch} 已变更为 ${liveRemoteSha.slice(
        0,
        7
      )}，但无法核验其是否包含 ${shortSha}，请先检查远程后再决定是否处理。`,
      logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 状态未知：${rawPushErr}`,
    };
  }
  if (probe.state === 'missing') {
    return {
      pushed: false,
      pushPerformed: true,
      pushStatus: 'failed',
      retryablePush: false,
      pushError: rawPushErr,
      warning: `核验发现远程 origin/${targetBranch} 已不存在，本地合并（${shortSha}）已保留，禁止自动补推。`,
      logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 失败（远程分支已不存在）：${rawPushErr}`,
    };
  }
  return {
    pushed: false,
    pushPerformed: true,
    pushStatus: 'unknown',
    retryablePush: receiptSaved,
    pushError: rawPushErr,
    warning: `推送异常且无法重新查询远程 origin/${targetBranch}（${probe.error}），远程可能已接收提交 ${shortSha}，请先核对远程状态再决定是否重试。`,
    logLine: `${isRetry ? '补推' : '推送'} origin/${targetBranch} 结果未知：${rawPushErr}`,
  };
}

function formatSideEffectsNote(se: MergeSideEffects, sourceBranch: string, targetBranch: string): string {
  const parts: string[] = [];
  if (se.sourceBeforeSha && se.sourceAfterSha && se.sourceBeforeSha !== se.sourceAfterSha) {
    parts.push(
      `源分支 ${sourceBranch} 已在合并前 rebase 至 ${se.sourceAfterSha.slice(
        0,
        7
      )}（原提交 ${se.sourceBeforeSha.slice(0, 7)}，未强制重置）`
    );
  }
  if (se.targetCreated) {
    parts.push(`已基于 origin/${targetBranch} 创建本地跟踪分支 ${targetBranch}（未自动删除）`);
  }
  if (se.targetFastForwarded) {
    parts.push(`本地 ${targetBranch} 已先快进同步至 origin/${targetBranch}`);
  }
  if (se.localMerged && se.targetAfterSha) {
    parts.push(`本地 ${targetBranch} 已更新为 ${se.targetAfterSha.slice(0, 7)}`);
  } else if (se.targetAfterSha) {
    parts.push(`当前观测到本地 ${targetBranch} 位于 ${se.targetAfterSha.slice(0, 7)}`);
  }
  if (se.cleanupPending) {
    parts.push('临时合并目录清理失败，将在下次启动时重试');
  }
  return parts.length > 0 ? `\n（注意：${parts.join('；')}。）` : '';
}

async function hasIgnoredCollisionWithTarget(
  sourceWtPath: string,
  sourceSha: string,
  baselineSha: string
): Promise<boolean> {
  const [addedRes, icRes] = await Promise.all([
    runGit(sourceWtPath, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', sourceSha, baselineSha], 10_000),
    runGit(sourceWtPath, ['config', '--get', '--bool', 'core.ignorecase'], 5_000),
  ]);
  if (addedRes.executionError || addedRes.exitCode !== 0) {
    // Fail safe: skip auto-rebase if collision check cannot be completed
    return true;
  }
  const addedRaw = addedRes.stdout
    .split('\0')
    .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(Boolean);
  if (addedRaw.length === 0) return false;

  // Use `--directory` so giant ignored dirs like `node_modules/` never stall or time out `git ls-files`.
  const ignoredRes = await runGit(
    sourceWtPath,
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    10_000
  );
  if (ignoredRes.executionError || ignoredRes.exitCode !== 0) {
    return true;
  }

  const ignoreCase =
    process.platform === 'win32' ||
    (icRes.exitCode === 0 && icRes.stdout.trim().toLowerCase() === 'true');
  const norm = (p: string) => {
    const posix = p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return ignoreCase ? posix.toLowerCase() : posix;
  };

  // Direct targeted filesystem check for each file added on target: catches collisions inside any
  // collapsed ignored directory (e.g. `local/config.json` or `dist/foo.js`) and file-vs-dir ancestors in O(|added|).
  for (const relAdded of addedRaw) {
    const parts = relAdded.split('/').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const subPath = path.join(sourceWtPath, ...parts.slice(0, i + 1));
      try {
        const st = fs.lstatSync(subPath);
        if (i === parts.length - 1) {
          // Exact target file (or symlink/dir at that path) already exists untracked/ignored in worktree
          return true;
        }
        if (!st.isDirectory() || st.isSymbolicLink()) {
          // Ancestor path is a file or symlink where target needs a directory
          return true;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') break;
        if (code === 'ENOTDIR') return true;
        return true; // fail closed on unexpected fs error
      }
    }
  }

  const addedSet = new Set<string>();
  const addedStrictAncestors = new Set<string>();
  for (const rawAdded of addedRaw) {
    const a = norm(rawAdded);
    if (!a) continue;
    addedSet.add(a);
    let slashIdx = a.indexOf('/');
    while (slashIdx > 0) {
      addedStrictAncestors.add(a.slice(0, slashIdx));
      slashIdx = a.indexOf('/', slashIdx + 1);
    }
  }
  for (const rawIgn of ignoredRes.stdout.split('\0').filter(Boolean)) {
    const isDirHint = rawIgn.endsWith('/') || rawIgn.endsWith('\\');
    const ign = norm(rawIgn);
    if (!ign) continue;
    if (addedSet.has(ign)) return true;
    // Check in O(depth) whether `ign` sits underneath any newly added file path (`local/a` vs added `local`)
    let slashIdx = ign.indexOf('/');
    while (slashIdx > 0) {
      if (addedSet.has(ign.slice(0, slashIdx))) return true;
      slashIdx = ign.indexOf('/', slashIdx + 1);
    }
    // Check in O(1) whether any newly added file sits underneath this ignored non-dir entry
    // (or case-insensitive dir on non-Windows)
    if (
      (!isDirHint || (ignoreCase && process.platform !== 'win32')) &&
      addedStrictAncestors.has(ign)
    ) {
      return true;
    }
  }
  return false;
}

async function mergeBranchesLocalImpl(
  options: MergeBranchesLocalOptions,
  lockCtx: MergeLockContext
): Promise<MergeBranchesLocalResult> {
  const { repoCommonDir } = lockCtx;
  const repoLocalPath = options.repoLocalPath;
  const sourceBranch = normalizeBranchName(options.sourceBranch);
  const targetBranch = normalizeBranchName(options.targetBranch);
  const pushTarget = Boolean(options.pushTarget);
  const sourceBranchRef = `refs/heads/${sourceBranch}`;
  const targetBranchRef = `refs/heads/${targetBranch}`;
  const logs: string[] = [];
  const warnings: string[] = [];
  const warningCodes: MergeWarningCode[] = [];
  const sideEffects: MergeSideEffects = {};
  const addWarning = (msg: string, code?: MergeWarningCode) => {
    const safeMsg = redactSecretsInGitText(msg);
    if (safeMsg && !warnings.includes(safeMsg)) warnings.push(safeMsg);
    if (code && !warningCodes.includes(code)) warningCodes.push(code);
  };

  if (!sourceBranch || normalizeBranchName(sourceBranch) !== sourceBranch || !isSafeBranchName(sourceBranch)) {
    throw createHttpError(`源分支名称无效或包含重复/歧义前缀："${options.sourceBranch}"`, 400);
  }
  if (!targetBranch || normalizeBranchName(targetBranch) !== targetBranch || !isSafeBranchName(targetBranch)) {
    throw createHttpError(`目标分支名称无效或包含重复/歧义前缀："${options.targetBranch}"`, 400);
  }
  if (sourceBranch === targetBranch) {
    throw createHttpError(`源分支与目标分支相同（均为 ${sourceBranch}），请选择其他目标分支`, 400);
  }
  if (isHardProtectedBranch(targetBranch, options.branchRules)) {
    throw createHttpError(
      `硬护栏拦截：禁止自动合并到受保护主干/生产分支 "${targetBranch}"（可在仓库设置调整分支保护规则）`,
      403
    );
  }
  if (isReleaseBranch(targetBranch, options.branchRules) && !options.allowReleaseTarget) {
    throw createHttpError(
      `目标分支 "${targetBranch}" 属于发布分支，可能触发自动发版流水线，请在确认弹窗中二次确认后继续`,
      400
    );
  }
  if (isHardProtectedBranch(sourceBranch, options.branchRules)) {
    throw createHttpError(`源分支 "${sourceBranch}" 属于受保护主干/生产分支，不支持作为本次合并来源`, 403);
  }

  const bareRes = await runGit(repoLocalPath, ['rev-parse', '--is-bare-repository'], 8_000);
  if (bareRes.executionError) {
    throw new Error(`无法检查目标仓库是否为裸仓库（${bareRes.executionError}）：${formatGitFailureOutput(bareRes)}`);
  }
  if (bareRes.exitCode === 0 && bareRes.stdout.trim() === 'true') {
    throw createHttpError('目标仓库为裸仓库（bare），不支持本地工作区合并。', 400);
  }

  // Keep legacy repoIdentity strictly in memory for existing task-worktree registry verification;
  // NEVER persist it into new merge receipts or temporary merge worktree registries!
  const [repoIdentity, safeRepoIdentityHash] = await Promise.all([
    getRepoIdentityFingerprint(repoLocalPath),
    getSafeRepoIdentityHash(repoLocalPath),
  ]);
  if (!safeRepoIdentityHash) {
    throw createHttpError('无法计算目标本地仓库的安全身份摘要，已中止合并。', 409);
  }
  const mainNorm = normalizePathForCompare(repoLocalPath);
  const hasSeparateSourceWt = Boolean(
    options.sourceWorktreePath &&
      fs.existsSync(options.sourceWorktreePath) &&
      normalizePathForCompare(options.sourceWorktreePath) !== mainNorm
  );
  const sourceWtPath =
    options.sourceWorktreePath && fs.existsSync(options.sourceWorktreePath)
      ? options.sourceWorktreePath
      : undefined;
  if (options.requireSourceWorktree && !sourceWtPath) {
    throw createHttpError(
      `源任务工作区目录在检查期间消失或无法访问，已中止合并：\n${options.sourceWorktreePath || '未知路径'}`,
      409
    );
  }

  // 1. Validate source worktree (when provided & present). Never checks unrelated main repo cleanliness!
  if (sourceWtPath) {
    const srcCommon = await getGitCommonDir(sourceWtPath);
    if (!srcCommon || srcCommon !== repoCommonDir) {
      throw createHttpError(
        `源工作区与目标主仓库不属于同一个 Git 仓库，已拒绝合并：\n${sourceWtPath}`,
        409
      );
    }
    const srcHeadRefRes = await runGit(sourceWtPath, ['symbolic-ref', '-q', 'HEAD'], 8_000);
    const srcHeadRef = srcHeadRefRes.exitCode === 0 ? srcHeadRefRes.stdout.trim() : '';
    if (srcHeadRef !== `refs/heads/${sourceBranch}`) {
      const actualLabel = srcHeadRef
        ? srcHeadRef.replace(/^refs\/heads\//, '')
        : 'detached HEAD（游离状态）';
      throw createHttpError(
        `源工作区当前位于 ${actualLabel}，并非预期的源分支 ${sourceBranch}，已中止合并。\n目录：${sourceWtPath}`,
        409
      );
    }
    const srcOp = await detectInProgressGitOperation(sourceWtPath);
    if (srcOp) {
      throw createHttpError(
        `源工作区当前存在未完成的 ${srcOp.label} 操作，请先在终端处理完成后重试。\n目录：${sourceWtPath}`,
        409
      );
    }
    const srcStatus = await inspectGitWorkspaceStatus(sourceWtPath, 10);
    if (srcStatus.state !== 'clean') {
      throw createHttpError(
        formatWorkspaceStatusError({
          roleLabel: `源分支 ${sourceBranch} 的工作目录`,
          dirPath: sourceWtPath,
          status: srcStatus,
          footerHint: '请先在当前任务中点击「仅本地 Commit」或「Commit 并推送」后再执行合并。',
        }),
        409
      );
    }
  }

  // 2. Check origin remote identity (fetch + push URLs) & fetch latest targetBranch (strict when pushTarget=true)
  const originInfo = await inspectOriginRemoteIdentity(repoLocalPath);
  const hasOrigin = originInfo.hasOrigin;
  if (pushTarget && !hasOrigin) {
    throw createHttpError(
      '当前仓库未配置 origin 远程仓库，无法执行推送。请取消勾选「合并后同步 push」仅执行本地合并，或先配置 origin 远程地址。',
      400
    );
  }
  if (pushTarget && hasOrigin) {
    if (!originInfo.supportedScheme) {
      throw createHttpError(
        `推送拦截：origin 使用了不受支持的远程协议（${originInfo.fetchDisplay || '未知'}），为安全起见已中止自动推送。`,
        409
      );
    }
    if (originInfo.pushUrlCount !== 1) {
      throw createHttpError(
        `推送拦截：origin 配置了 ${originInfo.pushUrlCount} 个 push URL，为避免误推到多个或非预期远程仓库，已中止自动推送。`,
        409
      );
    }
    if (!originInfo.fetchMatchesPush) {
      throw createHttpError(
        `推送拦截：origin 的 fetch 地址与 push 地址不一致（fetch: ${originInfo.fetchDisplay || '未知'}；push: ${
          originInfo.pushDisplays[0] || '未知'
        }），为避免基于仓库 A 校验却推送到仓库 B，已中止自动推送。`,
        409
      );
    }
  }

  const localTargetRes = await runGit(repoLocalPath, ['rev-parse', '--verify', `${targetBranchRef}^{commit}`], 8_000);
  if (localTargetRes.executionError) {
    throw new Error(`无法查询本地目标分支 "${targetBranch}"（${localTargetRes.executionError}）：${formatGitFailureOutput(localTargetRes)}`);
  }
  const localTargetSha = localTargetRes.exitCode === 0 ? localTargetRes.stdout.trim() : '';

  let fetchSucceeded = false;
  let remoteTargetExists = false;
  let remoteTargetSha = '';
  let fetchFailureMsg = '';
  if (hasOrigin) {
    const fetchRes = await runGit(
      repoLocalPath,
      ['fetch', 'origin', `+${targetBranchRef}:refs/remotes/origin/${targetBranch}`],
      30_000
    );
    if (fetchRes.exitCode === 0 && !fetchRes.executionError) {
      fetchSucceeded = true;
      remoteTargetExists = true;
      const rShaRes = await runGit(
        repoLocalPath,
        ['rev-parse', '--verify', `refs/remotes/origin/${targetBranch}^{commit}`],
        8_000
      );
      if (rShaRes.executionError || rShaRes.exitCode !== 0 || !rShaRes.stdout.trim()) {
        throw new Error(`已拉取 origin/${targetBranch}，但无法解析其提交 SHA，已中止合并。`);
      }
      remoteTargetSha = rShaRes.stdout.trim();
      logs.push(`已同步 origin/${targetBranch}`);
    } else {
      const errText = formatGitFailureOutput(fetchRes);
      let confirmedMissing = false;
      if (!fetchRes.executionError) {
        const probeTarget = await queryRemoteRefExact(repoLocalPath, targetBranchRef, 15_000);
        if (probeTarget.state === 'missing') {
          confirmedMissing = true;
        }
      }
      if (confirmedMissing) {
        fetchSucceeded = true;
        remoteTargetExists = false;
      } else {
        fetchSucceeded = false;
        fetchFailureMsg =
          fetchRes.executionError === 'timeout' || fetchRes.timedOut
            ? '拉取远程超时（30 秒）'
            : errText || 'git fetch 失败';
        if (pushTarget) {
          throw new Error(
            `拉取远程 origin/${targetBranch} 失败，为避免基于过期缓存合并或推送，已中止操作：\n${fetchFailureMsg}`
          );
        }
        if (!localTargetSha) {
          throw new Error(
            `本地不存在分支 "${targetBranch}"，且拉取远程 origin/${targetBranch} 失败，无法创建本地分支：\n${fetchFailureMsg}`
          );
        }
        addWarning(
          `拉取 origin/${targetBranch} 失败（${fetchFailureMsg}），本次仅基于本地 ${targetBranch} 合并（无法核验远程基准，不签发自动补推凭证）。`,
          'REMOTE_BASE_UNVERIFIED'
        );
      }
    }
  }

  // 3. Resolve source branch commit SHA (prefer local branch; fetch origin/<source> only when local is confirmed absent)
  const localSourceRes = await runGit(
    repoLocalPath,
    ['rev-parse', '--verify', `${sourceBranchRef}^{commit}`],
    8_000
  );
  if (localSourceRes.executionError) {
    throw new Error(`无法查询本地源分支 "${sourceBranch}"（${localSourceRes.executionError}）：${formatGitFailureOutput(localSourceRes)}`);
  }
  const hasLocalSource = localSourceRes.exitCode === 0 && Boolean(localSourceRes.stdout.trim());
  let currentSourceSha = hasLocalSource ? localSourceRes.stdout.trim() : '';
  if (!hasLocalSource && hasOrigin) {
    const srcFetch = await runGit(
      repoLocalPath,
      ['fetch', 'origin', `+${sourceBranchRef}:refs/remotes/origin/${sourceBranch}`],
      30_000
    );
    if (srcFetch.exitCode === 0 && !srcFetch.executionError) {
      const rSrcRes = await runGit(
        repoLocalPath,
        ['rev-parse', '--verify', `refs/remotes/origin/${sourceBranch}^{commit}`],
        8_000
      );
      if (rSrcRes.executionError) {
        throw new Error(`已拉取 origin/${sourceBranch}，但无法解析其提交 SHA。`);
      }
      if (rSrcRes.exitCode === 0 && rSrcRes.stdout.trim()) {
        currentSourceSha = rSrcRes.stdout.trim();
        logs.push(`源分支 ${sourceBranch} 仅存在于远程，已使用最新 origin/${sourceBranch}`);
      }
    } else {
      let srcMissing = false;
      if (!srcFetch.executionError) {
        const probeSrc = await queryRemoteRefExact(repoLocalPath, sourceBranchRef, 15_000);
        if (probeSrc.state === 'missing') srcMissing = true;
      }
      if (!srcMissing) {
        throw new Error(
          `本地不存在源分支 "${sourceBranch}"，且拉取远程 origin/${sourceBranch} 失败：\n${formatGitFailureOutput(srcFetch)}`
        );
      }
    }
  }
  if (!currentSourceSha) {
    throw createHttpError(`未找到源分支 "${sourceBranch}"（本地与 origin 均不存在）`, 404);
  }
  // Block retrying a commit SHA (or descendant / unverified branch) quarantined after a failed auto-rebase
  await assertWorktreeNotQuarantinedForDelivery(
    repoLocalPath,
    repoCommonDir,
    sourceBranch,
    currentSourceSha
  );
  clearQuarantinedSourceBranchIfDifferent(repoCommonDir, sourceBranch, currentSourceSha);

  // Helper to verify whether a managed task worktree is strictly owned by this repo & idle
  const verifyManagedTargetWorktree = (wtPath: string): { ok: true } | { ok: false; reason: string } => {
    const regEntry = getWorktreeRegistryEntry(wtPath);
    const actualToken = readWorktreeOwnerToken(wtPath);
    const identityOk = Boolean(
      regEntry &&
        regEntry.worktreeToken &&
        actualToken === regEntry.worktreeToken &&
        (regEntry.repoCommonDir === repoIdentity ||
          regEntry.repoCommonDir === safeRepoIdentityHash ||
          regEntry.repoCommonDir === repoCommonDir)
    );
    if (!identityOk) {
      return { ok: false, reason: '未通过归属校验的工作区目录' };
    }
    const busyRun = hasActiveRunOnPath(wtPath);
    if (busyRun) {
      return { ok: false, reason: `正在执行任务 [${busyRun.workitem_serial}]` };
    }
    return { ok: true };
  };

  // 4. Verified push-only retry path (strict V2 receipt ONLY — never trusts legacy or unverified offline receipts)
  const receiptKey = `${repoCommonDir}|${sourceBranch}|${targetBranch}`;
  const loadedReceipts = readMergeReceiptsStrict();
  const rawReceiptEntry = loadedReceipts.ok ? loadedReceipts.receipts[receiptKey] : undefined;
  const strictReceipt = isStrictV2Receipt(rawReceiptEntry) ? rawReceiptEntry : undefined;
  const hasIneligibleReceipt = Boolean(
    rawReceiptEntry &&
      rawReceiptEntry.sourceSha === currentSourceSha &&
      localTargetSha &&
      rawReceiptEntry.targetHeadSha === localTargetSha &&
      (!strictReceipt || !strictReceipt.eligibleForPushRetry)
  );
  const deleteMatchedReceipt = () => {
    const cur = readMergeReceiptsStrict();
    if (!cur.ok) return;
    if (cur.receipts[receiptKey]) {
      delete cur.receipts[receiptKey];
      writeMergeReceipts(cur.receipts);
    }
  };

  if (
    pushTarget &&
    hasOrigin &&
    fetchSucceeded &&
    localTargetSha &&
    strictReceipt &&
    strictReceipt.eligibleForPushRetry === true &&
    strictReceipt.hadPreexistingLocalAhead === false &&
    strictReceipt.remoteBeforeSha.length > 0 &&
    strictReceipt.remoteUrlHash.length > 0 &&
    strictReceipt.pushUrlHash.length > 0 &&
    strictReceipt.repoCommonDir === repoCommonDir &&
    strictReceipt.repoIdentityHash === safeRepoIdentityHash &&
    strictReceipt.sourceBranch === sourceBranch &&
    strictReceipt.targetBranch === targetBranch &&
    strictReceipt.sourceSha === currentSourceSha &&
    strictReceipt.targetHeadSha === localTargetSha &&
    strictReceipt.remoteUrlHash === originInfo.fetchUrlSafeHash &&
    strictReceipt.pushUrlHash === originInfo.pushUrlSafeHashes[0]
  ) {
    const sourceInTarget = await checkGitAncestor(repoLocalPath, currentSourceSha, localTargetSha);
    if (sourceInTarget !== 'yes') {
      throw createHttpError(
        `本地 ${targetBranch}（${localTargetSha.slice(0, 7)}）不再包含源提交 ${currentSourceSha.slice(
          0,
          7
        )}，旧补推凭证已失效，请核对后重试。`,
        409
      );
    }
    if (!remoteTargetExists || !remoteTargetSha) {
      throw createHttpError(
        `远程 origin 不存在分支 "${targetBranch}"，无法按旧合并凭证补推，请核对远程分支状态。`,
        409
      );
    }
    if (remoteTargetSha === localTargetSha) {
      deleteMatchedReceipt();
      logs.push(`远程 origin/${targetBranch} 已包含本次合并提交（${localTargetSha.slice(0, 7)}），无需重复推送`);
      return {
        sourceBranch,
        targetBranch,
        pushed: true,
        strategy: 'push-only',
        localMerged: false,
        localResultPresent: true,
        pushPerformed: false,
        alreadyDelivered: true,
        pushStatus: 'succeeded',
        sourceSha: currentSourceSha,
        targetSha: localTargetSha,
        output: logs.join('\n'),
      };
    }
    const localInRemote = await checkGitAncestor(repoLocalPath, localTargetSha, remoteTargetSha);
    if (localInRemote === 'error') {
      throw new Error(`无法校验远程 origin/${targetBranch} 与本地合并提交的关系，已中止补推。`);
    }
    if (localInRemote === 'yes') {
      deleteMatchedReceipt();
      logs.push(
        `远程 origin/${targetBranch}（${remoteTargetSha.slice(0, 7)}）已包含本次合并提交（${localTargetSha.slice(0, 7)}），无需重复推送`
      );
      return {
        sourceBranch,
        targetBranch,
        pushed: true,
        strategy: 'push-only',
        localMerged: false,
        localResultPresent: true,
        pushPerformed: false,
        alreadyDelivered: true,
        pushStatus: 'succeeded',
        sourceSha: currentSourceSha,
        targetSha: localTargetSha,
        output: logs.join('\n'),
      };
    }
    // Strict invariant: if remote neither contains localTargetSha nor equals remoteBeforeSha, refuse auto push-retry
    if (remoteTargetSha !== strictReceipt.remoteBeforeSha) {
      const remoteInBefore = await checkGitAncestor(
        repoLocalPath,
        remoteTargetSha,
        strictReceipt.remoteBeforeSha
      );
      const reasonDesc =
        remoteInBefore === 'yes'
          ? `远程 origin/${targetBranch} 已回退到合并前的旧提交（${remoteTargetSha.slice(0, 7)}）`
          : `远程 origin/${targetBranch} 已变更为 ${remoteTargetSha.slice(0, 7)}（原基准 ${strictReceipt.remoteBeforeSha.slice(0, 7)}）`;
      throw createHttpError(
        `${reasonDesc}，与合并时核验的远程基准不一致，无法直接补推。请先同步远程后重试。`,
        409
      );
    }

    const unpushedRes = await runGit(
      repoLocalPath,
      ['rev-list', '--count', `${remoteTargetSha}..${localTargetSha}`],
      8_000
    );
    const aheadText =
      unpushedRes.exitCode === 0 && !unpushedRes.executionError && /^\d+$/.test(unpushedRes.stdout.trim())
        ? `（领先 origin/${targetBranch} 共 ${unpushedRes.stdout.trim()} 个提交）`
        : '';
    logs.push(
      `源分支已合并在本地 ${targetBranch}${aheadText}，直接补推已验证提交 ${localTargetSha.slice(0, 7)}...`
    );

    // Choose pushCwd: NEVER pick an unverified or external worktree! Default to already-locked repoLocalPath.
    let pushCwd = repoLocalPath;
    try {
      const wts = await listGitWorktrees(repoLocalPath);
      const holders = wts.filter((w) => w.branchRef === targetBranchRef && !w.locked && !w.prunable && !w.bare);
      if (holders.length === 1) {
        const h = holders[0];
        const hNorm = normalizePathForCompare(h.path);
        const isMainHolder = h.isMain || hNorm === mainNorm;
        const canUseManaged =
          !isMainHolder &&
          isManagedWorktreePath(h.path, repoLocalPath) &&
          verifyManagedTargetWorktree(h.path).ok;
        if (isMainHolder || canUseManaged) {
          lockCtx.acquireExtraLock(h.path);
          const [hCommon, hSym, hHead, hSt] = await Promise.all([
            getGitCommonDir(h.path),
            runGit(h.path, ['symbolic-ref', '-q', 'HEAD'], 8_000),
            runGit(h.path, ['rev-parse', '--verify', 'HEAD'], 8_000),
            inspectGitWorkspaceStatus(h.path, 1, 8_000),
          ]);
          if (
            hCommon === repoCommonDir &&
            hSym.exitCode === 0 &&
            hSym.stdout.trim() === targetBranchRef &&
            hHead.exitCode === 0 &&
            hHead.stdout.trim() === localTargetSha &&
            hSt.state === 'clean'
          ) {
            pushCwd = h.path;
          }
        }
      }
    } catch {
      pushCwd = repoLocalPath;
    }

    let pushOutcome: PushVerificationOutcome;
    try {
      await assertPushCwdAndRemoteIdentity(pushCwd, repoCommonDir, originInfo);
      pushOutcome = await executeVerifiedPush({
        repoLocalPath,
        repoCommonDir,
        expectedOrigin: originInfo,
        pushCwd,
        shaToPush: localTargetSha,
        targetBranch,
        targetBranchRef,
        expectedRemoteBeforeSha: remoteTargetSha,
        receiptSaved: true,
        isRetry: true,
      });
    } catch (guardErr) {
      const msg = redactSecretsInGitText(guardErr instanceof Error ? guardErr.message : String(guardErr));
      pushOutcome = {
        pushed: false,
        pushPerformed: false,
        pushStatus: 'failed',
        retryablePush: false,
        pushError: msg,
        warning: msg,
        logLine: `补推前核验失败：${msg}`,
      };
    }
    logs.push(pushOutcome.logLine);
    if (pushOutcome.pushed) {
      deleteMatchedReceipt();
    } else if (pushOutcome.warning) {
      addWarning(pushOutcome.warning);
    }
    return {
      sourceBranch,
      targetBranch,
      pushed: pushOutcome.pushed,
      strategy: 'push-only',
      localMerged: false,
      localResultPresent: true,
      pushPerformed: pushOutcome.pushPerformed,
      alreadyDelivered: false,
      pushStatus: pushOutcome.pushStatus,
      sourceSha: currentSourceSha,
      targetSha: localTargetSha,
      retryablePush: pushOutcome.pushStatus !== 'succeeded' ? pushOutcome.retryablePush : undefined,
      pushError: pushOutcome.pushError,
      warnings: warnings.length > 0 ? warnings : undefined,
      warningCodes: warningCodes.length > 0 ? warningCodes : undefined,
      output: redactSecretsInGitText(logs.filter(Boolean).join('\n')),
    };
  }

  // 5. Resolve target baseline SHA (local vs remote) BEFORE touching any target worktree
  let baselineSha = '';
  let needsFastForwardToRemote = false;
  let needsCreateLocalFromRemote = false;
  let localAheadCount = 0;

  if (localTargetSha && remoteTargetExists && remoteTargetSha) {
    if (localTargetSha === remoteTargetSha) {
      baselineSha = localTargetSha;
    } else {
      const [localInRemote, remoteInLocal] = await Promise.all([
        checkGitAncestor(repoLocalPath, localTargetSha, remoteTargetSha),
        checkGitAncestor(repoLocalPath, remoteTargetSha, localTargetSha),
      ]);
      if (localInRemote === 'error' || remoteInLocal === 'error') {
        throw new Error(`无法比对本地 ${targetBranch} 与远程 origin/${targetBranch} 的提交关系，已中止合并。`);
      }
      if (localInRemote === 'yes') {
        baselineSha = remoteTargetSha;
        needsFastForwardToRemote = true;
      } else if (remoteInLocal === 'yes') {
        baselineSha = localTargetSha;
        const aheadLocalRes = await runGit(
          repoLocalPath,
          ['rev-list', '--count', `${remoteTargetSha}..${localTargetSha}`],
          8_000
        );
        if (aheadLocalRes.exitCode !== 0 || !/^\d+$/.test(aheadLocalRes.stdout.trim())) {
          throw new Error(`无法计算本地 ${targetBranch} 领先 origin/${targetBranch} 的提交数，已中止合并。`);
        }
        localAheadCount = Number(aheadLocalRes.stdout.trim());
      } else {
        throw createHttpError(
          `本地分支 ${targetBranch} 与远程 origin/${targetBranch} 存在分叉，无法安全快进同步。请先在本地手动 pull/rebase ${targetBranch} 后重试。`,
          409
        );
      }
    }
  } else if (localTargetSha) {
    baselineSha = localTargetSha;
  } else if (remoteTargetExists && remoteTargetSha) {
    baselineSha = remoteTargetSha;
    needsCreateLocalFromRemote = true;
  } else {
    throw createHttpError(
      `未找到目标分支 "${targetBranch}"（本地与 origin 均不存在，请先点击刷新分支或核对分支名）`,
      404
    );
  }

  // 6. Check source commits ahead of baseline BEFORE any rebase or target worktree creation
  const aheadRes = await runGit(
    repoLocalPath,
    ['rev-list', '--count', `${baselineSha}..${currentSourceSha}`],
    8_000
  );
  const commitsToMerge =
    aheadRes.exitCode === 0 && /^\d+$/.test(aheadRes.stdout.trim())
      ? Number(aheadRes.stdout.trim())
      : -1;
  if (commitsToMerge < 0) {
    throw new Error(
      `无法计算源分支 "${sourceBranch}" 相对目标分支 "${targetBranch}" 的提交差（git rev-list 失败），已中止合并：${formatGitFailureOutput(aheadRes)}`
    );
  }
  if (commitsToMerge === 0) {
    if (pushTarget && hasIneligibleReceipt) {
      throw createHttpError(
        `合并拦截：源分支 "${sourceBranch}" 相对目标分支 "${targetBranch}" 没有任何新提交（0 commits ahead），且上次本地合并缺少已核验的远程基准（例如离线合并、无 origin 合并、本地原有未推送提交或旧版凭证），已禁止自动补推以防夹带未推送提交。请手动核对 git log 后执行 git push。`,
        409
      );
    }
    let stashHint = '';
    try {
      const stashRes = await runGit(repoLocalPath, ['stash', 'list', '-n', '3', '--format=%gs'], 8_000);
      if (stashRes.exitCode === 0 && /lint-staged/i.test(stashRes.stdout)) {
        stashHint = '（检测到仓库存在 lint-staged 备份 stash，请检查未提交改动是否被暂存在 git stash 中）';
      }
    } catch {
      // ignore
    }
    throw createHttpError(
      `合并拦截：源分支 "${sourceBranch}" 相对目标分支 "${targetBranch}" 没有任何新提交（0 commits ahead），已取消空合并。请确认改动是否已成功 Commit${stashHint}。`,
      400
    );
  }

  // Guard against accidentally publishing unrelated unpushed commits sitting on local target branch
  if (localAheadCount > 0) {
    if (pushTarget) {
      throw createHttpError(
        `推送拦截：本地分支 "${targetBranch}" 当前领先 origin/${targetBranch} 共 ${localAheadCount} 个未推送提交。为避免在推送本次任务时顺带发布这些本地提交，已中止合并。\n请先手动推送/清理本地 ${targetBranch}，或取消勾选「合并后同步 push」仅执行本地合并。`,
        409
      );
    }
    addWarning(
      `提示：本地 ${targetBranch} 本身已领先 origin/${targetBranch} 共 ${localAheadCount} 个未推送提交（本次仅本地合并，未推送远程）。`,
      'LOCAL_TARGET_AHEAD'
    );
  }

  // Guard against silently creating a brand-new remote target branch when origin does not have it yet
  if (pushTarget && hasOrigin && fetchSucceeded && !remoteTargetExists) {
    throw createHttpError(
      `推送拦截：远程 origin 不存在分支 "${targetBranch}"。为避免误创建远程分支，已中止合并。\n请先在远程创建该分支，或取消勾选「合并后同步 push」仅执行本地合并。`,
      409
    );
  }

  // Unified remote base verification: when unverified (no origin, missing remote target, fetch failed, or
  // mismatched fetch/push URL), mark REMOTE_BASE_UNVERIFIED so UI blocks default-push promotion to release.
  const remoteBaseVerified = Boolean(
    hasOrigin &&
      originInfo.supportedScheme &&
      fetchSucceeded &&
      remoteTargetExists &&
      remoteTargetSha &&
      originInfo.fetchUrlSafeHash &&
      originInfo.pushUrlCount === 1 &&
      originInfo.fetchMatchesPush
  );
  if (!remoteBaseVerified && !warningCodes.includes('REMOTE_BASE_UNVERIFIED')) {
    if (!hasOrigin) {
      addWarning('提示：当前仓库未配置 origin 远程，本次仅基于本地分支合并。', 'REMOTE_BASE_UNVERIFIED');
    } else if (!remoteTargetExists) {
      addWarning(`提示：远程 origin 不存在分支 "${targetBranch}"，本次仅本地合并，未核验远程基准。`, 'REMOTE_BASE_UNVERIFIED');
    } else if (originInfo.pushUrlCount !== 1 || !originInfo.fetchMatchesPush) {
      addWarning('提示：origin 的 fetch 与 push 地址不一致或配置了多个 pushurl，本次仅本地合并，不签发自动补推凭证。', 'REMOTE_BASE_UNVERIFIED');
    }
  }

  // 7. Locate target branch worktree holder (strict fail-closed before any mutation!)
  const worktrees = await listGitWorktrees(repoLocalPath);
  if (worktrees.some((wt) => wt.isMain && wt.bare)) {
    throw createHttpError(`目标仓库为裸仓库（bare），不支持本地工作区合并。`, 400);
  }
  const rebasingCheck = await detectWorktreeRebasingBranch(worktrees, targetBranchRef, targetBranch);
  if (rebasingCheck.error) {
    throw createHttpError(rebasingCheck.error, 409);
  }
  if (rebasingCheck.holder) {
    throw createHttpError(
      `暂时无法合并到 ${targetBranch}：该分支正在以下目录执行 ${rebasingCheck.opLabel || 'rebase（变基）'}，请等待完成或中止后再重试。\n目录：${rebasingCheck.holder.path}`,
      409
    );
  }

  const targetHolders = worktrees.filter((wt) => wt.branchRef === targetBranchRef);
  if (targetHolders.length > 1) {
    throw createHttpError(
      `检测到目标分支 "${targetBranch}" 同时被多个工作区检出，已停止合并以确保安全：\n${targetHolders
        .map((w) => `  - ${w.path}`)
        .join('\n')}`,
      409
    );
  }

  let existingTargetPath = '';
  let existingTargetKind: 'main' | 'managed' | null = null;
  if (targetHolders.length === 1) {
    const holder = targetHolders[0];
    if (holder.bare) {
      throw createHttpError(`目标分支 "${targetBranch}" 指向裸仓库（bare），无法执行合并。`, 400);
    }
    if (holder.locked) {
      throw createHttpError(
        `暂时无法合并到 ${targetBranch}：所在工作区已被 Git 锁定（locked${
          holder.lockReason ? `: ${holder.lockReason}` : ''
        }）。\n目录：${holder.path}`,
        409
      );
    }
    if (holder.prunable || !holder.path || !fs.existsSync(holder.path)) {
      throw createHttpError(
        `暂时无法合并到 ${targetBranch}：登记的工作区目录已失效或不存在。\n目录：${
          holder.path || '未知'
        }\n请先在仓库执行 git worktree prune 清理后再重试。`,
        409
      );
    }
    const holderNorm = normalizePathForCompare(holder.path);
    if (holder.isMain || holderNorm === mainNorm) {
      existingTargetKind = 'main';
    } else if (isManagedWorktreePath(holder.path, repoLocalPath)) {
      const verified = verifyManagedTargetWorktree(holder.path);
      if (!verified.ok) {
        throw createHttpError(
          `暂时无法合并到 ${targetBranch}：目标分支所在的工作区${verified.reason}，已停止修改。\n目录：${holder.path}`,
          409
        );
      }
      existingTargetKind = 'managed';
    } else {
      throw createHttpError(
        `暂时无法合并到 ${targetBranch}\n\n目标分支当前检出在外部 Worktree 目录，为避免影响你正在使用或运行中的环境，工作台默认不会直接修改外部工作区。\n目录：${holder.path}\n请先在该目录切换分支、手动合并，或改用 Codeup MR。`,
        409
      );
    }

    // Lock holder workspace (no-op if already locked as main repo) and re-verify inside the lock
    lockCtx.acquireExtraLock(holder.path);
    const holderCommon = await getGitCommonDir(holder.path);
    if (!holderCommon || holderCommon !== repoCommonDir) {
      throw createHttpError(
        `目标工作区身份核验失败（与主仓库不属于同一 Git 仓库）：\n${holder.path}`,
        409
      );
    }
    const [holderRefRes, holderShaRes] = await Promise.all([
      runGit(holder.path, ['symbolic-ref', '-q', 'HEAD'], 8_000),
      runGit(holder.path, ['rev-parse', '--verify', 'HEAD'], 8_000),
    ]);
    if (holderRefRes.exitCode !== 0 || holderRefRes.stdout.trim() !== targetBranchRef) {
      throw createHttpError(
        `目标工作区分支在检查期间已发生变化，请重试合并。\n目录：${holder.path}`,
        409
      );
    }
    if (!localTargetSha || holderShaRes.exitCode !== 0 || holderShaRes.stdout.trim() !== localTargetSha) {
      throw createHttpError(
        `目标分支 ${targetBranch} 在检查期间发生了新提交，请刷新后重试合并。\n目录：${holder.path}`,
        409
      );
    }
    const holderOp = await detectInProgressGitOperation(holder.path);
    if (holderOp) {
      throw createHttpError(
        `暂时无法合并到 ${targetBranch}：目标工作区存在未完成的 ${holderOp.label} 操作，请先处理完成后重试。\n目录：${holder.path}`,
        409
      );
    }
    const holderStatus = await inspectGitWorkspaceStatus(holder.path, 10);
    if (holderStatus.state !== 'clean') {
      const roleLabel =
        holderStatus.state === 'error'
          ? existingTargetKind === 'main'
            ? `目标分支 ${targetBranch} 所在的主仓库目录`
            : `目标分支 ${targetBranch} 所在的受管 Worktree`
          : existingTargetKind === 'main'
            ? `目标分支 ${targetBranch} 当前检出在主仓库，且`
            : `目标分支 ${targetBranch} 所在的受管 Worktree `;
      throw createHttpError(
        formatWorkspaceStatusError({
          titlePrefix: `暂时无法合并到 ${targetBranch}`,
          roleLabel,
          dirPath: holder.path,
          status: holderStatus,
          footerHint: hasSeparateSourceWt
            ? '你的 AI 隔离工作区已经提交成功，无需重复 Commit。\n请先在上述目录中提交或暂存（git stash -u）这些修改，再重新合并。'
            : '请先在上述目录中提交或暂存（git stash -u）这些修改，再重新合并。',
        }),
        409
      );
    }
    existingTargetPath = holder.path;
  } else {
    // Target is not checked out anywhere — fail fast if MERGE_WORKTREES_DIR overlaps a registered repo
    const overlapRes = findOverlappingRepoPathStrict(path.join(MERGE_WORKTREES_DIR, 'probe'), repoLocalPath);
    if (!overlapRes.ok) {
      throw createHttpError(`无法校验临时合并目录路径安全性：${overlapRes.error}`, 500);
    }
    if (overlapRes.overlap) {
      throw createHttpError(
        `临时合并目录（${MERGE_WORKTREES_DIR}）与已注册仓库目录（${overlapRes.overlap}）重叠。请将 CODEUP_DATA_DIR 配置在代码仓库外部后重试。`,
        409
      );
    }
  }

  // 8. Auto-rebase exclusive unshared worktree source branch onto baselineSha for linear FF merge
  let effectiveSourceSha = currentSourceSha;
  const isSharedBranchName = /^(?:develop|dev|test|uat|staging)$/i.test(sourceBranch);
  let sourceOwnedForRebase = false;
  if (hasSeparateSourceWt && sourceWtPath && inspectWorktreeDotGit(sourceWtPath) === 'linked') {
    if (isManagedWorktreePath(sourceWtPath, repoLocalPath)) {
      const reg = getWorktreeRegistryEntry(sourceWtPath);
      const tok = readWorktreeOwnerToken(sourceWtPath);
      sourceOwnedForRebase = Boolean(
        reg &&
          reg.worktreeToken &&
          tok === reg.worktreeToken &&
          reg.branchName === sourceBranch &&
          (reg.repoCommonDir === repoIdentity ||
            reg.repoCommonDir === safeRepoIdentityHash ||
            reg.repoCommonDir === repoCommonDir) &&
          (!options.expectedRunId || reg.runId === options.expectedRunId)
      );
    }
  }

  // Unified safety gate: only auto-rebase when remote base is verified AND local target has zero unpushed commits
  // (avoids copying unpushed local commits into the task branch or missing branches pushed to a mismatched pushurl).
  const targetSafeForSourceRebase = localAheadCount === 0 && remoteBaseVerified;

  const canAutoRebase =
    !options.skipAutoRebase &&
    hasLocalSource &&
    !isSharedBranchName &&
    !isProtectedBranch(sourceBranch, options.branchRules) &&
    !isReleaseBranch(sourceBranch, options.branchRules) &&
    sourceOwnedForRebase &&
    targetSafeForSourceRebase;

  if (canAutoRebase && sourceWtPath) {
    const baselineInSource = await checkGitAncestor(repoLocalPath, baselineSha, effectiveSourceSha);
    if (baselineInSource === 'error') {
      throw new Error(`无法检查源分支 "${sourceBranch}" 与目标基准提交的祖先关系，已中止合并。`);
    }
    if (baselineInSource === 'no') {
      const [mergeCountRes, origCountRes, origCherryRes] = await Promise.all([
        runGit(
          repoLocalPath,
          ['rev-list', '--merges', '--count', `${baselineSha}..${effectiveSourceSha}`],
          8_000
        ),
        runGit(
          repoLocalPath,
          ['rev-list', '--count', `${baselineSha}..${effectiveSourceSha}`],
          8_000
        ),
        runGit(repoLocalPath, ['cherry', baselineSha, effectiveSourceSha], 10_000),
      ]);
      const parseCherry = (res: GitCommandResult): { plus: number; minus: number; total: number } | null => {
        if (res.executionError || res.exitCode !== 0) return null;
        const lines = res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        let plus = 0;
        let minus = 0;
        for (const l of lines) {
          if (/^\+\s+(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(l)) plus += 1;
          else if (/^-\s+(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(l)) minus += 1;
          else return null;
        }
        return { plus, minus, total: plus + minus };
      };
      // Walk strictly in chronological order (--reverse) and start from the OLDEST commit's own parent tree
      // so every commit's tree is compared against its true parent (never against a newer commit's tree!).
      const countEmptyCommits = async (cwd: string, range: string): Promise<number> => {
        const logRes = await runGit(cwd, ['log', '--reverse', '--no-merges', '--format=%H %T', range], 10_000);
        if (logRes.executionError || logRes.exitCode !== 0) return -1;
        const rows = logRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((line) => line.split(/\s+/));
        if (rows.length === 0) return 0;
        const oldestSha = rows[0][0];
        if (!oldestSha) return -1;
        const parentTreeRes = await runGit(cwd, ['rev-parse', '--verify', `${oldestSha}^^{tree}`], 8_000);
        let prevTree =
          parentTreeRes.exitCode === 0 && !parentTreeRes.executionError
            ? parentTreeRes.stdout.trim()
            : '';
        let empty = 0;
        for (const [, tree] of rows) {
          if (!tree) return -1;
          if (prevTree && tree === prevTree) empty += 1;
          prevTree = tree;
        }
        return empty;
      };
      const sourceMergeCount =
        mergeCountRes.exitCode === 0 && !mergeCountRes.executionError
          ? Number(mergeCountRes.stdout.trim()) || 0
          : -1;
      const origRebaseCount =
        origCountRes.exitCode === 0 && !origCountRes.executionError && /^\d+$/.test(origCountRes.stdout.trim())
          ? Number(origCountRes.stdout.trim())
          : -1;
      const origCherry = parseCherry(origCherryRes);
      const origEmptyCount = await countEmptyCommits(repoLocalPath, `${baselineSha}..${effectiveSourceSha}`);
      let allowRebaseNow =
        sourceMergeCount === 0 &&
        origRebaseCount > 0 &&
        origCherry !== null &&
        origCherry.total === origRebaseCount &&
        origEmptyCount >= 0;

      // Verify source branch is NOT published on origin (check both local cache AND live ls-remote)
      if (allowRebaseNow && hasOrigin) {
        const localRemoteSrc = await runGit(
          repoLocalPath,
          ['rev-parse', '--verify', `refs/remotes/origin/${sourceBranch}^{commit}`],
          8_000
        );
        if (localRemoteSrc.executionError || localRemoteSrc.exitCode === 0) {
          allowRebaseNow = false;
        } else {
          const liveRemoteSrc = await queryRemoteRefExact(repoLocalPath, sourceBranchRef, 15_000);
          if (liveRemoteSrc.state !== 'missing') {
            allowRebaseNow = false;
            if (liveRemoteSrc.state === 'exists') {
              logs.push(`检测到远程 origin 已存在源分支 ${sourceBranch}，跳过自动 rebase，改用 3-way 合并`);
            } else {
              logs.push(`无法确认远程是否存在源分支 ${sourceBranch}，为避免改写共享历史已跳过自动 rebase`);
            }
          }
        }
      }

      // Protect local ignored files (.env etc.) inside source worktree before rewriting/re-checking-out
      if (allowRebaseNow) {
        const ignoredChanged = await hasLocalIgnoredChanges(sourceWtPath).catch(() => true);
        if (ignoredChanged) {
          allowRebaseNow = false;
          logs.push(`源工作区存在已修改/新增的本地忽略文件，为避免 rebase 影响已跳过自动 rebase，改用 3-way 合并`);
        }
      }
      if (allowRebaseNow) {
        const ignoredCollision = await hasIgnoredCollisionWithTarget(
          sourceWtPath,
          effectiveSourceSha,
          baselineSha
        );
        if (ignoredCollision) {
          allowRebaseNow = false;
          logs.push(`源工作区忽略文件可能与目标分支新增跟踪文件冲突，已跳过自动 rebase，改用 3-way 合并`);
        }
      }

      // Re-verify FULL source worktree identity, HEAD, ref, op, and clean status IMMEDIATELY before `git rebase`
      // (closes the 15s ls-remote + ignored-check window so a branch switch cannot cause rebasing another branch!)
      if (allowRebaseNow) {
        const regNow = getWorktreeRegistryEntry(sourceWtPath);
        const tokNow = readWorktreeOwnerTokenStrict(sourceWtPath);
        const [srcCommonNow, wtBranchRes, wtHeadRes, wtRefRes, wtOpBefore, wtStNow] = await Promise.all([
          getGitCommonDir(sourceWtPath),
          runGit(sourceWtPath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
          runGit(sourceWtPath, ['rev-parse', '--verify', 'HEAD'], 8_000),
          runGit(sourceWtPath, ['rev-parse', '--verify', `${sourceBranchRef}^{commit}`], 8_000),
          detectInProgressGitOperation(sourceWtPath),
          inspectGitWorkspaceStatus(sourceWtPath, 1, 10_000),
        ]);
        const stillOwned = Boolean(
          regNow &&
            regNow.worktreeToken &&
            tokNow.state === 'present' &&
            tokNow.token === regNow.worktreeToken &&
            regNow.branchName === sourceBranch &&
            srcCommonNow === repoCommonDir
        );
        const stillExact =
          stillOwned &&
          wtOpBefore === null &&
          wtStNow.state === 'clean' &&
          !wtBranchRes.executionError &&
          wtBranchRes.exitCode === 0 &&
          wtBranchRes.stdout.trim() === sourceBranchRef &&
          !wtHeadRes.executionError &&
          wtHeadRes.exitCode === 0 &&
          wtHeadRes.stdout.trim() === effectiveSourceSha &&
          !wtRefRes.executionError &&
          wtRefRes.exitCode === 0 &&
          wtRefRes.stdout.trim() === effectiveSourceSha;
        if (!stillExact) {
          allowRebaseNow = false;
          logs.push(`源工作区在自动 rebase 前发生变化或状态异常，已跳过自动 rebase，改用 3-way 合并`);
        }
      }

      if (allowRebaseNow) {
        const rebaseRes = await runGit(
          sourceWtPath,
          ['-c', 'rebase.updateRefs=false', '-c', 'rebase.autoStash=false', 'rebase', baselineSha],
          120_000
        );
        if (rebaseRes.exitCode !== 0 || rebaseRes.executionError) {
          const rebaseOut = formatGitFailureOutput(rebaseRes);
          const inProg = await detectInProgressGitOperation(sourceWtPath);
          let rollback: RollbackOutcome;
          if (inProg?.kind === 'rebase') {
            const owned = await verifyRebaseMatchesOperation(
              sourceWtPath,
              repoCommonDir,
              sourceBranchRef,
              effectiveSourceSha,
              baselineSha
            );
            if (!owned) {
              rollback = {
                state: 'unverified',
                detail: `检测到源工作区 ${sourceWtPath} 存在非本次发起的 rebase 操作，已保留现场未执行 abort`,
              };
            } else {
              const abortRes = await runGit(sourceWtPath, ['rebase', '--abort'], 30_000);
              const restored =
                abortRes.exitCode === 0 &&
                !abortRes.executionError &&
                (await verifyWorktreeRestoredTo(sourceWtPath, sourceBranchRef, effectiveSourceSha));
              rollback = restored
                ? { state: 'aborted-and-verified' }
                : {
                    state: 'unverified',
                    detail: `自动回滚 rebase --abort 未能完全确认，请手动检查源工作区 ${sourceWtPath}`,
                  };
            }
          } else if (inProg === null) {
            const unchanged = await verifyWorktreeRestoredTo(sourceWtPath, sourceBranchRef, effectiveSourceSha);
            rollback = unchanged
              ? { state: 'not-needed' }
              : {
                  state: 'unverified',
                  detail: `源工作区状态与操作前不一致，请手动检查 ${sourceWtPath}`,
                };
          } else {
            rollback = {
              state: 'unverified',
              detail: `检测到源工作区存在 ${inProg.label}，已保留现场未执行 abort，请手动检查 ${sourceWtPath}`,
            };
          }
          const isConflict = isLikelyGitConflict(rebaseOut);
          const rollbackNote = formatRollbackSuffix('rebase', rollback);
          let unverifiedNote = '';
          if (rollback.state === 'unverified') {
            const qRes = quarantineSourceBranchUnverified({
              repoCommonDir,
              sourceBranch,
              origSha: effectiveSourceSha,
              baselineSha,
              reason: rollback.detail || '自动 rebase 失败后回滚状态无法确认',
            });
            unverifiedNote = qRes.note;
          }
          if (isConflict) {
            throw createHttpError(
              `合并前自动将隔离分支 ${sourceBranch} 变基（rebase）到最新 ${targetBranch} 时存在代码冲突${rollbackNote}${unverifiedNote}。请先在 VS Code 或终端解决冲突后再合并：\n${rebaseOut}`,
              409
            );
          }
          throw createHttpError(
            `合并前自动将隔离分支 ${sourceBranch} 变基（rebase）到最新 ${targetBranch} 失败${rollbackNote}${unverifiedNote}（可能是 hook 拒绝、文件占用、LFS 或超时）：\n${rebaseOut}`,
            rollback.state === 'unverified' ? 409 : 500
          );
        }
        // Strictly verify post-rebase worktree identity, HEAD, ref, clean state, and ancestry
        const [rebasedRefRes, postRebaseSym, postRebaseHead, postRebaseOp, postRebaseSt] = await Promise.all([
          runGit(sourceWtPath, ['rev-parse', '--verify', `${sourceBranchRef}^{commit}`], 8_000),
          runGit(sourceWtPath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
          runGit(sourceWtPath, ['rev-parse', '--verify', 'HEAD'], 8_000),
          detectInProgressGitOperation(sourceWtPath),
          inspectGitWorkspaceStatus(sourceWtPath, 1, 10_000),
        ]);
        if (rebasedRefRes.executionError || rebasedRefRes.exitCode !== 0 || !rebasedRefRes.stdout.trim()) {
          const qRes = quarantineSourceBranchUnverified({
            repoCommonDir,
            sourceBranch,
            origSha: effectiveSourceSha,
            baselineSha,
            reason: '自动 rebase 已退出但无法读取源分支新提交 SHA',
          });
          throw createHttpError(
            `自动 rebase 已退出，但无法读取源分支 "${sourceBranch}" 的新提交 SHA，已中止合并（请手动检查 ${sourceWtPath}）。${qRes.note}`,
            409
          );
        }
        const rebasedSha = rebasedRefRes.stdout.trim();
        sideEffects.sourceBeforeSha = effectiveSourceSha;
        sideEffects.sourceAfterSha = rebasedSha;
        if (
          postRebaseSym.executionError ||
          postRebaseSym.exitCode !== 0 ||
          postRebaseSym.stdout.trim() !== sourceBranchRef ||
          postRebaseHead.executionError ||
          postRebaseHead.exitCode !== 0 ||
          postRebaseHead.stdout.trim() !== rebasedSha ||
          postRebaseOp !== null ||
          postRebaseSt.state !== 'clean'
        ) {
          let qNote = '';
          if (rebasedSha !== effectiveSourceSha) {
            const qRes = await quarantineRebasedSourceOrFailClosed({
              sourceWtPath,
              entry: {
                repoCommonDir,
                sourceBranch,
                taintedSha: rebasedSha,
                origSha: effectiveSourceSha,
                baselineSha,
                reason: '自动 rebase 完成后源工作区状态异常',
                quarantinedAt: Date.now(),
              },
            });
            qNote = qRes.note;
          }
          throw createHttpError(
            `自动 rebase 完成后源工作区状态校验失败（HEAD/分支/状态异常），已中止合并。${formatSideEffectsNote(
              sideEffects,
              sourceBranch,
              targetBranch
            )}${qNote}`,
            409
          );
        }
        const includesBaseline = await checkGitAncestor(sourceWtPath, baselineSha, rebasedSha);
        if (includesBaseline !== 'yes') {
          let qNote = '';
          if (rebasedSha !== effectiveSourceSha) {
            const qRes = await quarantineRebasedSourceOrFailClosed({
              sourceWtPath,
              entry: {
                repoCommonDir,
                sourceBranch,
                taintedSha: rebasedSha,
                origSha: effectiveSourceSha,
                baselineSha,
                reason: '自动 rebase 完成后未包含目标基准提交',
                quarantinedAt: Date.now(),
              },
            });
            qNote = qRes.note;
          }
          throw createHttpError(
            `自动 rebase 完成后源分支 ${rebasedSha.slice(0, 7)} 未包含目标基准 ${baselineSha.slice(
              0,
              7
            )}，已中止合并。${formatSideEffectsNote(sideEffects, sourceBranch, targetBranch)}${qNote}`,
            409
          );
        }
        // Cryptographically verify the rebased tree equals Git's read-only `merge-tree --write-tree`
        // of (baselineSha, effectiveSourceSha) — unlike `git cherry` patch-id, tree OID equality catches
        // even whitespace-only amendments (e.g. `"a b"` -> `"ab"`), dropped commits, or injected files —
        // alongside exact commit count, zero merge commits, empty commit count, and bidirectional `git cherry`.
        const [
          newCountRes,
          newMergeRes,
          newCherryVsOrigRes,
          newCherryVsBaseRes,
          rebasedTreeRes,
          expectedTreeRes,
          newEmptyCount,
        ] = await Promise.all([
          runGit(sourceWtPath, ['rev-list', '--count', `${baselineSha}..${rebasedSha}`], 8_000),
          runGit(sourceWtPath, ['rev-list', '--merges', '--count', `${baselineSha}..${rebasedSha}`], 8_000),
          runGit(sourceWtPath, ['cherry', effectiveSourceSha, rebasedSha, baselineSha], 10_000),
          runGit(sourceWtPath, ['cherry', baselineSha, rebasedSha], 10_000),
          runGit(sourceWtPath, ['rev-parse', '--verify', `${rebasedSha}^{tree}`], 8_000),
          runGit(
            sourceWtPath,
            ['merge-tree', '--write-tree', '--no-messages', baselineSha, effectiveSourceSha],
            15_000
          ),
          countEmptyCommits(sourceWtPath, `${baselineSha}..${rebasedSha}`),
        ]);
        const newCount =
          newCountRes.exitCode === 0 && !newCountRes.executionError && /^\d+$/.test(newCountRes.stdout.trim())
            ? Number(newCountRes.stdout.trim())
            : -1;
        const newMergeCount =
          newMergeRes.exitCode === 0 && !newMergeRes.executionError && /^\d+$/.test(newMergeRes.stdout.trim())
            ? Number(newMergeRes.stdout.trim())
            : -1;
        const expectedReplayed = origCherry ? origCherry.plus : origRebaseCount;
        const newCherryVsOrig = parseCherry(newCherryVsOrigRes);
        const newCherryVsBase = parseCherry(newCherryVsBaseRes);
        const rebasedTree =
          rebasedTreeRes.exitCode === 0 && !rebasedTreeRes.executionError ? rebasedTreeRes.stdout.trim() : '';
        const expectedTree =
          expectedTreeRes.exitCode === 0 && !expectedTreeRes.executionError
            ? expectedTreeRes.stdout.trim().split(/\r?\n/)[0]?.trim() || ''
            : '';
        const treeMatches =
          /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rebasedTree) &&
          rebasedTree === expectedTree;
        const replayVerified =
          treeMatches &&
          newCount === expectedReplayed &&
          newMergeCount === 0 &&
          newEmptyCount >= 0 &&
          newEmptyCount <= origEmptyCount &&
          newCherryVsOrig !== null &&
          newCherryVsOrig.total === newCount &&
          newCherryVsOrig.plus === 0 &&
          newCherryVsBase !== null &&
          newCherryVsBase.total === newCount &&
          newCherryVsBase.minus === 0;
        if (!replayVerified) {
          const qRes = await quarantineRebasedSourceOrFailClosed({
            sourceWtPath,
            entry: {
              repoCommonDir,
              sourceBranch,
              taintedSha: rebasedSha,
              origSha: effectiveSourceSha,
              baselineSha,
              reason: `tree=${rebasedTree.slice(0, 7) || '未知'} vs 预期 ${expectedTree.slice(0, 7) || '未知'}，提交数=${
                newCount >= 0 ? newCount : '未知'
              }/${expectedReplayed}`,
              quarantinedAt: Date.now(),
            },
          });
          throw createHttpError(
            `自动 rebase 后提交内容/数量校验失败（预期 ${expectedReplayed} 个来自原任务的提交且最终树哈希与 merge-tree 一致，实际 ${
              newCount >= 0 ? newCount : '未知'
            } 个；tree=${rebasedTree.slice(0, 7) || '未知'} vs 预期 ${
              expectedTree.slice(0, 7) || '未知'
            }；可能由 hook 或外部进程修改/新增/丢弃了提交），已隔离提交 ${rebasedSha.slice(
              0,
              7
            )} 并中止合并与推送。${formatSideEffectsNote(sideEffects, sourceBranch, targetBranch)}${qRes.note}`,
            409
          );
        }
        if (rebasedSha === baselineSha) {
          throw createHttpError(
            `自动 rebase 到最新 ${targetBranch} 后，源分支 "${sourceBranch}" 的改动已全部包含在目标分支中（0 个差异提交），无需重复合并。${formatSideEffectsNote(
              sideEffects,
              sourceBranch,
              targetBranch
            )}`,
            400
          );
        }
        const prevSha = effectiveSourceSha;
        effectiveSourceSha = rebasedSha;
        logs.push(
          `已自动将隔离分支 ${sourceBranch} rebase 到最新 ${targetBranch}（${prevSha.slice(
            0,
            7
          )} → ${effectiveSourceSha.slice(0, 7)}，线性 Fast-Forward）`
        );
      }
    }
  }

  // 9. Acquire or create the target branch's dedicated worktree
  let tempRecord: TemporaryMergeWorktreeRecord | null = null;
  let releaseTempLock: (() => void) | null = null;
  let targetWorktreePath = existingTargetPath;
  const strategy: MergeExecutionStrategy = existingTargetPath
    ? 'existing-worktree'
    : 'temporary-worktree';
  const expectedInitialTargetSha = needsCreateLocalFromRemote ? remoteTargetSha : localTargetSha;

  if (!targetWorktreePath) {
    try {
      const created = await createTemporaryMergeWorktree({
        repoLocalPath,
        repoCommonDir,
        repoIdentityHash: safeRepoIdentityHash,
        targetBranch,
        createFromRemoteRef: needsCreateLocalFromRemote
          ? `refs/remotes/origin/${targetBranch}`
          : undefined,
      });
      tempRecord = created.record;
      releaseTempLock = created.releaseLock;
      targetWorktreePath = tempRecord.worktreePath;
      if (needsCreateLocalFromRemote) {
        sideEffects.targetCreated = true;
        sideEffects.targetAfterSha = remoteTargetSha;
      }
      logs.push(
        needsCreateLocalFromRemote
          ? `已在独立临时工作区基于 origin/${targetBranch} 创建本地跟踪分支 ${targetBranch}（未切换主仓库分支）`
          : `已在独立临时工作区检出 ${targetBranch}（未切换主仓库分支）`
      );
    } catch (err) {
      if (needsCreateLocalFromRemote) {
        const createdRef = await runGit(
          repoLocalPath,
          ['rev-parse', '--verify', `${targetBranchRef}^{commit}`],
          5_000
        ).catch(() => null);
        if (createdRef && createdRef.exitCode === 0 && createdRef.stdout.trim()) {
          sideEffects.targetCreated = true;
          sideEffects.targetAfterSha = createdRef.stdout.trim();
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      const status =
        typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : 500;
      throw createHttpError(`${msg}${formatSideEffectsNote(sideEffects, sourceBranch, targetBranch)}`, status);
    }
  } else {
    logs.push(
      existingTargetKind === 'main'
        ? `目标分支 ${targetBranch} 已检出在主仓库，将在主仓库原地合并`
        : `目标分支 ${targetBranch} 已检出在空闲受管工作区，将在该目录原地合并`
    );
  }

  let localMerged = false;
  let pushed = false;
  let pushPerformed = false;
  let pushStatus: MergePushStatus = pushTarget ? 'failed' : 'not-requested';
  let retryablePush = false;
  let pushError: string | undefined;
  let postMergeTargetSha = '';
  let skipTempCleanupAbort = false;
  let caughtErr: unknown = null;

  try {
    // Unified pre-write re-verification (covers both temporary worktrees AND existing worktrees after long auto-rebase!)
    const [preCommon, preRefRes, preHeadRes, preTargetRefRes, preOp, preSt] = await Promise.all([
      getGitCommonDir(targetWorktreePath),
      runGit(targetWorktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
      runGit(targetWorktreePath, ['rev-parse', '--verify', 'HEAD'], 8_000),
      runGit(targetWorktreePath, ['rev-parse', '--verify', `${targetBranchRef}^{commit}`], 8_000),
      detectInProgressGitOperation(targetWorktreePath),
      inspectGitWorkspaceStatus(targetWorktreePath, 5, 10_000),
    ]);
    if (!preCommon || preCommon !== repoCommonDir) {
      throw createHttpError(
        `写入前目标工作区身份核验失败（与主仓库不属于同一 Git 仓库），已中止合并。${formatSideEffectsNote(
          sideEffects,
          sourceBranch,
          targetBranch
        )}`,
        409
      );
    }
    if (preRefRes.executionError || preRefRes.exitCode !== 0 || preRefRes.stdout.trim() !== targetBranchRef) {
      throw createHttpError(
        `目标工作区 HEAD 已不再指向 ${targetBranch}，已中止合并。${formatSideEffectsNote(
          sideEffects,
          sourceBranch,
          targetBranch
        )}`,
        409
      );
    }
    if (
      !expectedInitialTargetSha ||
      preHeadRes.executionError ||
      preHeadRes.exitCode !== 0 ||
      preHeadRes.stdout.trim() !== expectedInitialTargetSha ||
      preTargetRefRes.executionError ||
      preTargetRefRes.exitCode !== 0 ||
      preTargetRefRes.stdout.trim() !== expectedInitialTargetSha
    ) {
      throw createHttpError(
        `目标分支 ${targetBranch} 在合并前发生了外部变化（预期 ${expectedInitialTargetSha.slice(
          0,
          7
        )}，当前 ${preHeadRes.stdout.trim().slice(0, 7) || '未知'}），已中止合并以避免夹带额外提交。${formatSideEffectsNote(
          sideEffects,
          sourceBranch,
          targetBranch
        )}`,
        409
      );
    }
    if (preOp !== null) {
      throw createHttpError(
        `写入前检测到目标工作区存在未完成的 ${preOp.label} 操作，已中止合并。${formatSideEffectsNote(
          sideEffects,
          sourceBranch,
          targetBranch
        )}`,
        409
      );
    }
    if (preSt.state !== 'clean') {
      throw createHttpError(
        `${formatWorkspaceStatusError({
          titlePrefix: `写入前检测到目标分支 ${targetBranch} 状态变化`,
          roleLabel: `目标分支 ${targetBranch} 的工作目录`,
          dirPath: targetWorktreePath,
          status: preSt,
          footerHint: '请先处理上述修改后再重试合并。',
        })}${formatSideEffectsNote(sideEffects, sourceBranch, targetBranch)}`,
        409
      );
    }

    // Fast-forward local target to latest origin/<targetBranch> when behind
    if (needsFastForwardToRemote && remoteTargetSha) {
      const ffRes = await runGit(
        targetWorktreePath,
        ['-c', 'merge.autoStash=false', 'merge', '--ff-only', '--no-overwrite-ignore', remoteTargetSha],
        60_000
      );
      if (ffRes.exitCode !== 0 || ffRes.executionError) {
        throw createHttpError(
          `快进同步本地 ${targetBranch} 至 origin/${targetBranch} 失败：${formatGitFailureOutput(
            ffRes
          )}${formatSideEffectsNote(sideEffects, sourceBranch, targetBranch)}`,
          409
        );
      }
      const [ffHeadRes, ffRefRes, ffSymRes] = await Promise.all([
        runGit(targetWorktreePath, ['rev-parse', '--verify', 'HEAD'], 8_000),
        runGit(targetWorktreePath, ['rev-parse', '--verify', `${targetBranchRef}^{commit}`], 8_000),
        runGit(targetWorktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
      ]);
      const observedFfHead = ffHeadRes.exitCode === 0 ? ffHeadRes.stdout.trim() : '';
      if (
        observedFfHead !== baselineSha ||
        ffRefRes.stdout.trim() !== baselineSha ||
        ffSymRes.stdout.trim() !== targetBranchRef
      ) {
        if (observedFfHead && observedFfHead !== expectedInitialTargetSha) {
          sideEffects.targetFastForwarded = true;
          sideEffects.targetAfterSha = observedFfHead;
        }
        throw createHttpError(
          `快进同步后目标分支 ${targetBranch} 发生意外变化（预期 ${baselineSha.slice(
            0,
            7
          )}，实际 ${observedFfHead.slice(0, 7) || '未知'}），已中止合并。${formatSideEffectsNote(
            sideEffects,
            sourceBranch,
            targetBranch
          )}`,
          409
        );
      }
      sideEffects.targetFastForwarded = true;
      sideEffects.targetAfterSha = baselineSha;
      logs.push(`已快进同步 origin/${targetBranch}`);
    }

    // Determine exact expected merge shape (FF vs 3-way) BEFORE invoking merge
    const baselineAncestorOfSource = await checkGitAncestor(
      targetWorktreePath,
      baselineSha,
      effectiveSourceSha
    );
    if (baselineAncestorOfSource === 'error') {
      throw new Error(
        `无法确认目标基准与源提交的祖先关系，已中止合并。${formatSideEffectsNote(
          sideEffects,
          sourceBranch,
          targetBranch
        )}`
      );
    }
    const expectFastForward = baselineAncestorOfSource === 'yes';

    if (tempRecord) {
      tempRecord.phase = 'merging';
      tempRecord.expectedBaselineSha = baselineSha;
      tempRecord.expectedMergeSourceSha = effectiveSourceSha;
      updateMergeWorktreeRecordSafe(tempRecord.worktreePath, {
        phase: 'merging',
        expectedBaselineSha: baselineSha,
        expectedMergeSourceSha: effectiveSourceSha,
      });
    }

    // Execute native Git merge (`-c merge.ff=true --ff` guarantees FF when linear, 3-way commit otherwise)
    const mergeRes = await runGit(
      targetWorktreePath,
      [
        '-c',
        'merge.autoStash=false',
        '-c',
        'merge.ff=true',
        'merge',
        '--ff',
        '--no-overwrite-ignore',
        effectiveSourceSha,
        '-m',
        `Merge branch '${sourceBranch}' into ${targetBranch}`,
      ],
      120_000
    );
    if (mergeRes.exitCode !== 0 || mergeRes.executionError) {
      const mergeOut = formatGitFailureOutput(mergeRes);
      const inProg = await detectInProgressGitOperation(targetWorktreePath);
      let rollback: RollbackOutcome;
      if (inProg?.kind === 'merge') {
        const owned = await verifyMergeMatchesOperation(
          targetWorktreePath,
          repoCommonDir,
          targetBranchRef,
          baselineSha,
          effectiveSourceSha
        );
        if (!owned) {
          rollback = {
            state: 'unverified',
            detail: `检测到目标工作区 ${targetWorktreePath} 存在非本次发起的 merge 操作，已保留现场未执行 abort`,
          };
        } else {
          const abortRes = await runGit(targetWorktreePath, ['merge', '--abort'], 30_000);
          const restored =
            abortRes.exitCode === 0 &&
            !abortRes.executionError &&
            (await verifyWorktreeRestoredTo(targetWorktreePath, targetBranchRef, baselineSha));
          rollback = restored
            ? { state: 'aborted-and-verified' }
            : {
                state: 'unverified',
                detail: `自动回滚 merge --abort 未能完全确认，请检查目标工作区 ${targetWorktreePath}`,
              };
        }
      } else if (inProg === null) {
        const unchanged = await verifyWorktreeRestoredTo(targetWorktreePath, targetBranchRef, baselineSha);
        rollback = unchanged
          ? { state: 'not-needed' }
          : {
              state: 'unverified',
              detail: `目标工作区状态与操作前不一致，请检查 ${targetWorktreePath}`,
            };
      } else {
        rollback = {
          state: 'unverified',
          detail: `检测到目标工作区存在 ${inProg.label}，已保留现场未执行 abort，请检查 ${targetWorktreePath}`,
        };
      }
      if (rollback.state === 'unverified') {
        // Prevent `finally` or startup recovery from ever aborting an operation the main path left intact
        skipTempCleanupAbort = true;
        if (tempRecord) {
          tempRecord.phase = 'manual-review';
          updateMergeWorktreeRecordSafe(tempRecord.worktreePath, {
            phase: 'manual-review',
            lastCleanupError: 'main_merge_rollback_unverified',
          });
        }
      }
      const isConflict = isLikelyGitConflict(mergeOut);
      const rollbackNote = formatRollbackSuffix('merge', rollback);
      const seNote = formatSideEffectsNote(sideEffects, sourceBranch, targetBranch);
      if (isConflict) {
        throw createHttpError(
          `合并 ${sourceBranch} → ${targetBranch} 存在冲突${rollbackNote}：\n${mergeOut}${seNote}`,
          409
        );
      }
      throw new Error(
        `合并 ${sourceBranch} → ${targetBranch} 失败${rollbackNote}（可能是 hook 拒绝、ignored 文件冲突、签名/身份配置、文件占用或超时）：\n${mergeOut}${seNote}`
      );
    }
    logs.push(redactSecretsInGitText(mergeRes.stdout.trim()) || `已将 ${sourceBranch} 合并到 ${targetBranch}`);

    // 10. Strictly verify post-merge target ref, exact FF / 3-way commit shape, and clean Git operation state
    const [postRefRes, postHeadRes, postTargetRefRes, postOp] = await Promise.all([
      runGit(targetWorktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
      runGit(targetWorktreePath, ['rev-parse', '--verify', 'HEAD'], 8_000),
      runGit(targetWorktreePath, ['rev-parse', '--verify', `${targetBranchRef}^{commit}`], 8_000),
      detectInProgressGitOperation(targetWorktreePath),
    ]);
    postMergeTargetSha = postHeadRes.exitCode === 0 ? postHeadRes.stdout.trim() : '';
    const refSha = postTargetRefRes.exitCode === 0 ? postTargetRefRes.stdout.trim() : '';
    if (
      postRefRes.executionError ||
      postRefRes.exitCode !== 0 ||
      postRefRes.stdout.trim() !== targetBranchRef ||
      postHeadRes.executionError ||
      !postMergeTargetSha ||
      postMergeTargetSha !== refSha ||
      postMergeTargetSha === baselineSha ||
      postOp !== null
    ) {
      if (postMergeTargetSha && postMergeTargetSha !== baselineSha) {
        sideEffects.targetAfterSha = postMergeTargetSha;
      }
      throw new Error(
        `合并校验失败：目标分支 "${targetBranch}" 状态异常（预期推进自 ${
          baselineSha.slice(0, 7) || '未知'
        }，当前观测 HEAD=${postMergeTargetSha.slice(0, 7) || '未知'}，ref=${
          refSha.slice(0, 7) || '未知'
        }），已取消推送与凭证签发。${formatSideEffectsNote(sideEffects, sourceBranch, targetBranch)}`
      );
    }
    if (expectFastForward) {
      if (postMergeTargetSha !== effectiveSourceSha) {
        sideEffects.targetAfterSha = postMergeTargetSha;
        throw createHttpError(
          `合并校验失败：预期 Fast-Forward 至 ${effectiveSourceSha.slice(
            0,
            7
          )}，但实际 HEAD 为 ${postMergeTargetSha.slice(
            0,
            7
          )}（可能由 post-merge hook 或外部进程产生了额外提交），已取消推送与凭证签发。${formatSideEffectsNote(
            sideEffects,
            sourceBranch,
            targetBranch
          )}`,
          409
        );
      }
    } else {
      const parentsRes = await runGit(
        targetWorktreePath,
        ['rev-list', '--parents', '-n', '1', postMergeTargetSha],
        8_000
      );
      const parents =
        parentsRes.exitCode === 0 && !parentsRes.executionError
          ? parentsRes.stdout.trim().split(/\s+/).filter(Boolean)
          : [];
      if (
        parents.length !== 3 ||
        parents[0] !== postMergeTargetSha ||
        parents[1] !== baselineSha ||
        parents[2] !== effectiveSourceSha
      ) {
        sideEffects.targetAfterSha = postMergeTargetSha;
        throw createHttpError(
          `合并校验失败：新提交 ${postMergeTargetSha.slice(
            0,
            7
          )} 不是预期的双亲 3-way 合并提交（预期父提交 ${baselineSha.slice(
            0,
            7
          )} 与 ${effectiveSourceSha.slice(
            0,
            7
          )}），已取消推送与凭证签发。${formatSideEffectsNote(sideEffects, sourceBranch, targetBranch)}`,
          409
        );
      }
    }

    localMerged = true;
    sideEffects.localMerged = true;
    sideEffects.targetAfterSha = postMergeTargetSha;
    clearQuarantinedSourceBranchIfDifferent(repoCommonDir, sourceBranch, effectiveSourceSha);

    // Persist strict V2 merge receipt atomically (NO raw repoIdentity or credentials!)
    const eligibleForPushRetry = Boolean(remoteBaseVerified && localAheadCount === 0);
    let receiptSaved = false;
    if (eligibleForPushRetry) {
      const curReceipts = readMergeReceiptsStrict();
      if (!curReceipts.ok) {
        addWarning(
          `无法读取本地合并凭证文件（已拒绝覆盖损坏文件：${curReceipts.error}），如推送失败需手动确认后补推。`,
          'RECEIPT_SAVE_FAILED'
        );
      } else {
        const nextReceipt: LocalMergeReceiptV2 = {
          version: 2,
          repoCommonDir,
          repoIdentityHash: safeRepoIdentityHash,
          sourceBranch,
          sourceSha: effectiveSourceSha,
          targetBranch,
          targetBeforeSha: localTargetSha || baselineSha,
          targetHeadSha: postMergeTargetSha,
          remoteBeforeSha: remoteTargetSha,
          remoteUrlHash: originInfo.fetchUrlSafeHash!,
          pushUrlHash: originInfo.pushUrlSafeHashes[0],
          hadPreexistingLocalAhead: false,
          eligibleForPushRetry: true,
          mergedAt: Date.now(),
        };
        curReceipts.receipts[receiptKey] = nextReceipt;
        const saveReceiptRes = writeMergeReceipts(curReceipts.receipts);
        if (saveReceiptRes.ok) {
          receiptSaved = true;
        } else {
          addWarning(
            `保存本地合并凭证失败（${saveReceiptRes.error}），如推送失败需手动确认后补推。`,
            'RECEIPT_SAVE_FAILED'
          );
        }
      }
    } else {
      // Remove any stale receipt for this key so an older eligible receipt can never authorize pushing this merge
      deleteMatchedReceipt();
    }

    // 11. Push exact verified SHA from inside the target worktree (re-verifying cwd & remote identity first)
    if (pushTarget) {
      try {
        await assertPushCwdAndRemoteIdentity(targetWorktreePath, repoCommonDir, originInfo);
        const pushOutcome = await executeVerifiedPush({
          repoLocalPath,
          repoCommonDir,
          expectedOrigin: originInfo,
          pushCwd: targetWorktreePath,
          shaToPush: postMergeTargetSha,
          targetBranch,
          targetBranchRef,
          expectedRemoteBeforeSha: remoteTargetSha,
          receiptSaved,
          isRetry: false,
        });
        logs.push(pushOutcome.logLine);
        pushPerformed = pushOutcome.pushPerformed;
        pushed = pushOutcome.pushed;
        pushStatus = pushOutcome.pushStatus;
        retryablePush = pushOutcome.retryablePush;
        pushError = pushOutcome.pushError;
        if (pushed) {
          deleteMatchedReceipt();
        } else if (pushOutcome.warning) {
          addWarning(pushOutcome.warning);
        }
      } catch (pushGuardErr) {
        const msg = redactSecretsInGitText(
          pushGuardErr instanceof Error ? pushGuardErr.message : String(pushGuardErr)
        );
        pushed = false;
        pushStatus = 'failed';
        retryablePush = false;
        pushError = msg;
        addWarning(msg);
        logs.push(`推送前核验失败：${msg}`);
      }
    }
  } catch (err) {
    caughtErr = err;
  } finally {
    const cleanupWarnings: string[] = [];
    try {
      if (tempRecord) {
        const normKey = normalizePathForCompare(tempRecord.worktreePath);
        try {
          const cleanRes = await cleanupTemporaryMergeWorktree(tempRecord, {
            skipAbort: skipTempCleanupAbort,
          });
          if (!cleanRes.removed) {
            sideEffects.cleanupPending = true;
            const cw =
              cleanRes.manualReview || tempRecord.phase === 'manual-review'
                ? `临时合并目录已保留并标记为 manual-review（不会自动重试清理）：${tempRecord.worktreePath}（${
                    cleanRes.reason || '未知原因'
                  }），请手动检查。`
                : `临时合并目录清理失败：${tempRecord.worktreePath}（${
                    cleanRes.reason || '未知原因'
                  }），下次启动将自动重试清理。`;
            cleanupWarnings.push(cw);
            addWarning(cw, 'TEMP_CLEANUP_PENDING');
          }
        } catch (cleanErr) {
          sideEffects.cleanupPending = true;
          const cw = `临时合并目录清理异常：${tempRecord.worktreePath}（${
            cleanErr instanceof Error ? cleanErr.message : String(cleanErr)
          }），下次启动将自动重试清理。`;
          cleanupWarnings.push(cw);
          addWarning(cw, 'TEMP_CLEANUP_PENDING');
        } finally {
          activeMergeWorktreePaths.delete(normKey);
        }
      }
    } finally {
      if (releaseTempLock) {
        releaseTempLock();
        releaseTempLock = null;
      }
    }
    if (caughtErr && cleanupWarnings.length > 0 && caughtErr instanceof Error) {
      caughtErr.message = `${caughtErr.message}\n⚠️ ${cleanupWarnings.join('\n⚠️ ')}`;
    }
  }

  if (caughtErr) {
    throw caughtErr;
  }

  return {
    sourceBranch,
    targetBranch,
    pushed,
    strategy,
    localMerged,
    localResultPresent: localMerged,
    pushPerformed,
    alreadyDelivered: false,
    pushStatus,
    targetWorktreePath: strategy === 'existing-worktree' ? existingTargetPath : undefined,
    sourceSha: effectiveSourceSha,
    targetSha: postMergeTargetSha,
    retryablePush: pushStatus === 'failed' || pushStatus === 'unknown' ? retryablePush : undefined,
    pushError,
    warnings: warnings.length > 0 ? warnings : undefined,
    warningCodes: warningCodes.length > 0 ? warningCodes : undefined,
    sideEffects: Object.keys(sideEffects).length > 0 ? sideEffects : undefined,
    output: redactSecretsInGitText(logs.filter(Boolean).join('\n')),
  };
}
