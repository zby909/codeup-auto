import { spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  isHardProtectedBranch,
  isProtectedBranch,
  normalizeBranchName,
  type BranchProtectionRules,
} from '../config.js';
import {
  attachProcessExitCloseFallback,
  killChildProcessTree,
  shouldHideChildWindow,
} from '../runners/detect.js';
import {
  createHttpError,
  formatGitFailureOutput,
  isGitIndexLockError,
  redactSecretsInGitText,
  runGit,
} from './exec.js';
import { assertWorktreeNotQuarantinedForDelivery } from './merge-state.js';
import {
  checkGitAncestor,
  detectInProgressGitOperation,
  queryRemoteRefExact,
  verifyWorktreeRestoredTo,
} from './merge-worktree.js';
import { getGitCommonDir, isSafeBranchName } from './repo.js';
import { inspectWorktreeDotGit } from './status.js';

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
    let timedOut = false;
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
      exitFallback.cancel();
      resolve({
        exitCode: timedOut ? 124 : exitCode,
        output,
        durationMs: Date.now() - started,
      });
    };

    const exitFallback = attachProcessExitCloseFallback(
      child,
      (code, info) => {
        if (info.orphanedPipeAfterExit && !timedOut) {
          output += '\n[检测到后台子进程占用输出通道，校验主命令已退出并自动收尾]';
        }
        finish(code ?? 1);
      },
      {
        graceMs: 2_500,
        maxWaitMs: 6_000,
      }
    );

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      output += '\n[执行超时已中止]';
      killChildProcessTree(child);
      forceCloseTimer = setTimeout(() => {
        finish(124);
      }, 3_000);
      forceCloseTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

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

let beforeCommitAttemptHookForTests:
  | ((attempt: number, stage: 'before' | 'after-lock-fail') => Promise<void> | void)
  | null = null;

export function setBeforeCommitAttemptHookForTests(
  hook:
    | ((attempt: number, stage: 'before' | 'after-lock-fail') => Promise<void> | void)
    | null
): void {
  beforeCommitAttemptHookForTests = hook;
}

export async function commitAndPushWorktree(
  worktreePath: string,
  branchName: string,
  commitMessage: string,
  shouldPush: boolean,
  branchRules?: BranchProtectionRules
): Promise<{
  committed: boolean;
  pushed: boolean;
  commitHash: string;
  pushedHeadSha?: string;
  output: string;
}> {
  const requestedBranch = normalizeBranchName(branchName);
  if (requestedBranch && isProtectedBranch(requestedBranch, branchRules)) {
    throw new Error(`禁止向受保护分支 "${requestedBranch}" 提交或推送`);
  }
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error('Worktree 目录不存在或已被清理');
  }

  // Verify ACTUAL checked-out symbolic HEAD branch on disk (prevents trusting stale DB branch_name
  // while supporting unborn repositories before their initial commit)
  const headRes = await runGit(worktreePath, ['symbolic-ref', '-q', '--short', 'HEAD']);
  const actualBranch = !headRes.executionError && headRes.exitCode === 0 ? headRes.stdout.trim() : '';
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

  const repoCommonDir = await getGitCommonDir(worktreePath);
  if (!repoCommonDir) {
    throw createHttpError(
      '无法获取当前仓库的 Git common-dir，已拒绝自动提交/推送以防跳过安全隔离校验',
      409
    );
  }
  const headBeforeRes = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], 8_000);
  if (headBeforeRes.executionError) {
    throw createHttpError(
      `提交/推送前读取 HEAD 提交 SHA 失败（${headBeforeRes.executionError}），已中止以防跳过安全隔离校验`,
      409
    );
  }
  const headBeforeSha = headBeforeRes.exitCode === 0 ? headBeforeRes.stdout.trim() : '';
  if (headBeforeSha) {
    await assertWorktreeNotQuarantinedForDelivery(
      worktreePath,
      repoCommonDir,
      actualBranch,
      headBeforeSha
    );
  } else {
    // Only allow empty HEAD on a strictly verified unborn repository (zero commits anywhere);
    // still run repo/branch quarantine checks so write-failure or wildcard branch locks apply.
    const anyCommitRes = await runGit(worktreePath, ['rev-list', '--all', '--max-count=1'], 8_000);
    const isConfirmedUnborn =
      !anyCommitRes.executionError && anyCommitRes.exitCode === 0 && !anyCommitRes.stdout.trim();
    if (!isConfirmedUnborn) {
      throw createHttpError(
        `提交/推送前无法读取当前分支 HEAD 提交 SHA（${formatGitFailureOutput(headBeforeRes) || `exit=${headBeforeRes.exitCode}`}），已中止以防跳过安全隔离校验`,
        409
      );
    }
    await assertWorktreeNotQuarantinedForDelivery(
      worktreePath,
      repoCommonDir,
      actualBranch,
      '',
      { allowUnborn: true }
    );
  }

  // Check unmerged conflict entries first so users see exact conflicted filenames,
  // then check in-progress Git operations (MERGE_HEAD / rebase / cherry-pick / revert / bisect)
  // before any staging, commit, or pre-push rebase runs.
  const unmergedRes = await runGit(worktreePath, ['ls-files', '-u', '-z'], 10_000);
  if (unmergedRes.exitCode !== 0) {
    throw createHttpError(
      `核验工作区未解决冲突状态失败，已中止自动暂存与提交：${formatGitFailureOutput(unmergedRes) || unmergedRes.stderr}`,
      409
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
      throw createHttpError(
        `硬护栏拦截：检测到存在尚未解决的 Git 合并冲突（${preview}${suffix}），已中止自动暂存与提交。请先手动解决冲突后再提交。`,
        409
      );
    }
  }

  const inProgressOp = await detectInProgressGitOperation(worktreePath);
  if (inProgressOp) {
    if (inProgressOp.kind === 'error') {
      throw createHttpError(
        `提交/推送前无法核验仓库进行中的 Git 操作状态（${inProgressOp.label}），为避免破坏当前工作区现场已中止操作。`,
        409
      );
    }
    throw createHttpError(
      `硬护栏拦截：检测到工作目录存在尚未完成的 Git 操作（${inProgressOp.label}），已中止自动暂存与提交。请先在终端或 VS Code 完成或中止该操作后再重试。`,
      409
    );
  }

  const logs: string[] = [];
  let committed = false;
  const branchRef = `refs/heads/${actualBranch}`;

  // Pi P1-05 + R2-P1-06: Run common-dir, in-progress op, and HEAD SHA checks FIRST, then verify
  // `symbolic-ref -q HEAD` as the VERY LAST check immediately prior to the mutating Git command
  // so there is no trailing async probe window after verifying the checked-out branch.
  const assertDeliveryWorktreeStable = async (
    expectedBranchRef: string,
    expectedHeadSha: string,
    phaseLabel: string,
    allowUnbornHead = false
  ): Promise<void> => {
    const curCommon = await getGitCommonDir(worktreePath);
    if (!curCommon || curCommon !== repoCommonDir) {
      throw createHttpError(
        `${phaseLabel}检测到工作目录 Git 仓库上下文已变化，为避免误操作其他仓库已中止操作`,
        409
      );
    }
    const curInProg = await detectInProgressGitOperation(worktreePath);
    if (curInProg) {
      throw createHttpError(
        `${phaseLabel}检测到未完成的 Git 操作（${curInProg.label}），已中止操作`,
        409
      );
    }
    const curHead = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], 8_000);
    const curHeadSha = !curHead.executionError && curHead.exitCode === 0 ? curHead.stdout.trim() : '';
    if (expectedHeadSha) {
      if (!curHeadSha || curHeadSha !== expectedHeadSha) {
        throw createHttpError(
          `${phaseLabel}检测到当前分支 HEAD 已发生变化（期望 ${expectedHeadSha.slice(0, 7)}，实际 ${curHeadSha.slice(0, 7) || '未知'}），已中止操作`,
          409
        );
      }
    } else if (!allowUnbornHead) {
      throw createHttpError(
        `${phaseLabel}缺少预期 HEAD 提交 SHA，已中止操作以防误写其他提交`,
        409
      );
    }
    const curSym = await runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000);
    const curSymRef = !curSym.executionError && curSym.exitCode === 0 ? curSym.stdout.trim() : '';
    if (!curSymRef || curSymRef !== expectedBranchRef) {
      throw createHttpError(
        `${phaseLabel}检测到当前分支已变化（期望 ${actualBranch}，实际 ${curSymRef || '游离 HEAD'}），为避免改写其他本地分支已中止操作`,
        409
      );
    }
  };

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
    const beforeStashRes = await runGit(worktreePath, [
      'stash',
      'list',
      '-n',
      '1',
      '--format=%H %gs',
    ]);
    const beforeStashTop = beforeStashRes.exitCode === 0 ? beforeStashRes.stdout.trim() : '';

    // Idempotent `git add -A` may briefly collide with external tools (e.g. VS Code Git refresh)
    // holding `index.lock`; retry briefly with worktree-stability re-verification before failing.
    const indexLockRetryDelays = [250, 500, 1000];
    let addRes: Awaited<ReturnType<typeof runGit>> = { stdout: '', stderr: '', exitCode: 1 };
    for (let attempt = 0; attempt <= indexLockRetryDelays.length; attempt++) {
      await assertDeliveryWorktreeStable(branchRef, headBeforeSha, '暂存改动前', !headBeforeSha);
      addRes = await runGit(worktreePath, ['add', '-A'], 60_000);
      if (addRes.exitCode === 0) break;
      if (!isGitIndexLockError(addRes) || attempt === indexLockRetryDelays.length) break;
      await new Promise((resolve) => setTimeout(resolve, indexLockRetryDelays[attempt]));
    }
    if (addRes.exitCode !== 0) {
      const addDetail = formatGitFailureOutput(addRes) || addRes.stderr;
      if (isGitIndexLockError(addRes)) {
        throw createHttpError(
          `git add 失败（工作区索引被 index.lock 占用，已自动重试仍未释放；可能是 VS Code / 其他 Git 进程正在操作，或此前中断残留了锁文件；确认无 Git 进程运行后可删除提示中的 index.lock 再试）：${addDetail}`,
          409
        );
      }
      throw new Error(`git add 失败：${addDetail}`);
    }
    const writeTreeRes = await runGit(worktreePath, ['write-tree'], 10_000);
    const preCommitTreeSha =
      !writeTreeRes.executionError && writeTreeRes.exitCode === 0
        ? writeTreeRes.stdout.trim()
        : '';

    // Allow up to 5 minutes for repos with heavy husky pre-commit hooks (typecheck + lint-staged).
    // If `git commit` immediately fails with transient `index.lock` (e.g. VS Code refreshing right
    // after `git add -A`), wait FIRST and then re-verify staged tree + stash + worktree stability
    // right before the retry attempt so external staging edits during backoff can NEVER be committed.
    const cleanMessage = commitMessage.trim();
    const canSafelyRetryCommitAfterLock = async (): Promise<boolean> => {
      if (!preCommitTreeSha) return false;
      const [curTreeRes, curStashRes, curInProg] = await Promise.all([
        runGit(worktreePath, ['write-tree'], 10_000),
        runGit(worktreePath, ['stash', 'list', '-n', '1', '--format=%H %gs'], 8_000),
        detectInProgressGitOperation(worktreePath),
      ]);
      if (curInProg) return false;
      const curTree = !curTreeRes.executionError && curTreeRes.exitCode === 0 ? curTreeRes.stdout.trim() : '';
      const curStash = !curStashRes.executionError && curStashRes.exitCode === 0 ? curStashRes.stdout.trim() : '';
      return curTree === preCommitTreeSha && curStash === beforeStashTop;
    };

    const runCommitWithLockRetry = async (
      commitArgs: string[],
      timeoutMs: number,
      phaseLabel: string,
      verifyInitialSnapshot = false
    ): Promise<Awaited<ReturnType<typeof runGit>>> => {
      let res: Awaited<ReturnType<typeof runGit>> = { stdout: '', stderr: '', exitCode: 1 };
      for (let attempt = 0; attempt <= indexLockRetryDelays.length; attempt++) {
        if (attempt > 0) {
          await new Promise((resolve) => setTimeout(resolve, indexLockRetryDelays[attempt - 1]));
        }
        if (attempt > 0 || verifyInitialSnapshot) {
          if (!(await canSafelyRetryCommitAfterLock())) {
            throw createHttpError(
              `${phaseLabel}检测到暂存区或工作区快照已变化，为避免误提交非预期改动已中止提交，请核对暂存区后手动重试`,
              409
            );
          }
        }
        await assertDeliveryWorktreeStable(branchRef, headBeforeSha, phaseLabel, !headBeforeSha);
        if (beforeCommitAttemptHookForTests) {
          await beforeCommitAttemptHookForTests(attempt, 'before');
        }
        res = await runGit(worktreePath, commitArgs, timeoutMs);
        if (res.exitCode === 0) break;
        if (!isGitIndexLockError(res) || attempt === indexLockRetryDelays.length) break;
        if (beforeCommitAttemptHookForTests) {
          await beforeCommitAttemptHookForTests(attempt, 'after-lock-fail');
        }
      }
      return res;
    };

    const commitRes = await runCommitWithLockRetry(['commit', '-m', cleanMessage], 300_000, '执行提交前');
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
        const retryRes = await runCommitWithLockRetry(
          ['commit', '--no-verify', '-m', cleanMessage],
          60_000,
          '兼容重试提交前',
          true
        );
        if (retryRes.exitCode === 0) {
          committed = true;
          logs.push(redactSecretsInGitText(retryRes.stdout.trim()));
          logs.push(
            '[Worktree 兼容] pre-commit 校验已通过；检测到仓库 commit-msg 钩子硬编码 .git/COMMIT_EDITMSG（不兼容 Worktree），已在校验提交信息格式后自动完成提交。'
          );
        } else if (isGitIndexLockError(retryRes)) {
          throw createHttpError(
            `git commit Worktree 兼容重试失败（工作区索引被 index.lock 占用，已自动重试仍未释放；确认无 Git 进程运行后可删除提示中的 index.lock 再试）：${formatGitFailureOutput(retryRes) || '未知错误'}`,
            409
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
          const afterStatusOk = !afterStatusRes.executionError && afterStatusRes.exitCode === 0;
          const afterStatus = afterStatusOk ? afterStatusRes.stdout.trim() : '';
          const afterStashTop =
            !afterStashRes.executionError && afterStashRes.exitCode === 0
              ? afterStashRes.stdout.trim()
              : '';
          if (
            afterStatusOk &&
            !afterStatus &&
            afterStashTop &&
            afterStashTop !== beforeStashTop &&
            /lint-staged/i.test(afterStashTop)
          ) {
            // R2-P1-06: Cryptographically verify stash ownership BEFORE applying:
            // 1. Stash first parent (`^1`) MUST match `headBeforeSha`, AND stash index/worktree
            //    tree (`^2^{tree}` or `^{tree}`) MUST match our exact `preCommitTreeSha` (prevents
            //    picking up a sibling worktree's stash created on the same base commit!).
            // 2. Run `assertDeliveryWorktreeStable` AFTER all probe queries, immediately prior to `apply`.
            // 3. Use exact-OID `git stash apply <oid>` and NEVER call racy `git stash drop stash@{0}`.
            const newStashSha = afterStashTop.split(/\s+/)[0] || '';
            let stashProvenOwned = false;
            if (/^[0-9a-f]{40}$/i.test(newStashSha) && headBeforeSha && preCommitTreeSha) {
              try {
                const EMPTY_GIT_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
                const [stashParentRes, stashIdxTreeRes, stashWtTreeRes, stashUntrackedTreeRes] =
                  await Promise.all([
                    runGit(worktreePath, ['rev-parse', '--verify', `${newStashSha}^1`], 8_000),
                    runGit(worktreePath, ['rev-parse', '--verify', `${newStashSha}^2^{tree}`], 8_000),
                    runGit(worktreePath, ['rev-parse', '--verify', `${newStashSha}^{tree}`], 8_000),
                    runGit(
                      worktreePath,
                      ['rev-parse', '--verify', '--quiet', `${newStashSha}^3^{tree}`],
                      8_000
                    ),
                  ]);
                const parentMatches =
                  !stashParentRes.executionError &&
                  stashParentRes.exitCode === 0 &&
                  stashParentRes.stdout.trim() === headBeforeSha;
                const bothTreesMatch =
                  !stashIdxTreeRes.executionError &&
                  stashIdxTreeRes.exitCode === 0 &&
                  stashIdxTreeRes.stdout.trim() === preCommitTreeSha &&
                  !stashWtTreeRes.executionError &&
                  stashWtTreeRes.exitCode === 0 &&
                  stashWtTreeRes.stdout.trim() === preCommitTreeSha;
                const noExtraUntrackedFiles =
                  !stashUntrackedTreeRes.executionError &&
                  !stashUntrackedTreeRes.timedOut &&
                  (stashUntrackedTreeRes.exitCode === 1 ||
                    (stashUntrackedTreeRes.exitCode === 0 &&
                      stashUntrackedTreeRes.stdout.trim() === EMPTY_GIT_TREE_SHA));
                if (parentMatches && bothTreesMatch && noExtraUntrackedFiles) {
                  await assertDeliveryWorktreeStable(
                    branchRef,
                    headBeforeSha,
                    '自动还原 lint-staged stash 前',
                    false
                  );
                  stashProvenOwned = true;
                }
              } catch {
                stashProvenOwned = false;
              }
            }
            if (!stashProvenOwned) {
              recoveryNote =
                `\n\n[工作台安全保护] 检测到 lint-staged 生成了新的 git stash（${afterStashTop}），因无法完全确认与当前工作区快照归属一致未自动恢复，stash 已安全保留，请核对分支后手动恢复。`;
            } else {
              const applyRes = await runGit(worktreePath, ['stash', 'apply', newStashSha], 60_000);
              if (applyRes.exitCode === 0) {
                recoveryNote =
                  '\n\n[工作台安全保护] 检测到 pre-commit (lint-staged) 失败/中断后将改动留在了 git stash，已自动无损还原回工作区，代码未丢失（原 stash 副本亦保留备查）。';
              } else {
                recoveryNote =
                  `\n\n[工作台安全保护] 检测到改动被 lint-staged 备份在 git stash（${afterStashTop}），自动 apply 未成功，stash 已完整保留，请在终端手动执行 git stash apply ${newStashSha.slice(0, 10)} 恢复。`;
              }
            }
          }
        } catch {
          // ignore recovery probe failures
        }
        if (isGitIndexLockError(commitRes)) {
          throw createHttpError(
            `git commit 失败（工作区索引被 index.lock 占用，已自动重试仍未释放；确认无 Git 进程运行后可删除提示中的 index.lock 再试）：${detail || '未知错误'}${recoveryNote}`,
            409
          );
        }
        const prefix = commitRes.timedOut
          ? 'git commit 超时（超过 5 分钟，可能被 pre-commit 钩子阻塞）'
          : 'git commit 失败';
        throw new Error(`${prefix}：${detail || '未知错误'}${recoveryNote}`);
      }
    } else {
      committed = true;
      logs.push(redactSecretsInGitText(commitRes.stdout.trim()));
    }
    // R2-P1-06: Catch post-commit hooks that switch branches even for local-only commits (and early for push)
    if (committed) {
      const postCommitSym = await runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000);
      const postCommitRef =
        !postCommitSym.executionError && postCommitSym.exitCode === 0
          ? postCommitSym.stdout.trim()
          : '';
      if (!postCommitRef || postCommitRef !== branchRef) {
        throw createHttpError(
          `提交完成后检测到当前分支已变化（期望 ${actualBranch}，实际 ${postCommitRef || '游离 HEAD'}），为避免继续向错误分支推送已中止操作`,
          409
        );
      }
    }
  } else {
    logs.push('工作区无新未提交改动，跳过 git commit');
  }

  let revRes = await runGit(worktreePath, ['rev-parse', '--short', 'HEAD']);
  let commitHash = revRes.stdout.trim();

  let pushed = false;
  let pushedHeadSha: string | undefined;
  if (shouldPush) {
    const preFetchHeadRes = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], 8_000);
    const expectedPreFetchHeadSha =
      !preFetchHeadRes.executionError && preFetchHeadRes.exitCode === 0
        ? preFetchHeadRes.stdout.trim()
        : '';
    if (!expectedPreFetchHeadSha) {
      throw createHttpError(
        `推送前无法读取当前分支 HEAD 提交 SHA（${preFetchHeadRes.executionError || formatGitFailureOutput(preFetchHeadRes) || `exit=${preFetchHeadRes.exitCode}`}），已中止推送以防跳过分支稳定性校验`,
        409
      );
    }
    // Sync remote branch before pushing so direct-mode shared branches (e.g. develop behind origin/develop)
    // automatically rebase cleanly onto latest remote commits without creating noisy merge commits.
    const remoteRef = `refs/remotes/origin/${actualBranch}`;
    const fetchBeforePush = await runGit(
      worktreePath,
      ['fetch', 'origin', `+${branchRef}:${remoteRef}`],
      60_000
    );
    await assertDeliveryWorktreeStable(branchRef, expectedPreFetchHeadSha, '拉取远端后');
    if (fetchBeforePush.executionError || fetchBeforePush.exitCode !== 0) {
      // Only allow skipping pre-push sync when ls-remote strictly certifies the remote branch does not exist yet
      const remoteProbe = await queryRemoteRefExact(worktreePath, branchRef, 12_000);
      if (remoteProbe.state !== 'missing') {
        const detail =
          fetchBeforePush.executionError ||
          formatGitFailureOutput(fetchBeforePush) ||
          (remoteProbe.state === 'error' ? remoteProbe.error : '') ||
          `exit=${fetchBeforePush.exitCode}`;
        throw createHttpError(
          `推送前拉取远程 origin/${actualBranch} 失败（${detail}），为避免跳过远程同步状态校验已中止推送，请检查网络、凭据或远程状态后重试。`,
          409
        );
      }
    } else {
      const hasRemoteRef = await runGit(worktreePath, ['rev-parse', '--verify', remoteRef], 8_000);
      if (!hasRemoteRef.executionError && hasRemoteRef.exitCode === 0 && hasRemoteRef.stdout.trim()) {
        const preSyncHeadRes = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], 8_000);
        const preSyncHeadSha =
          !preSyncHeadRes.executionError && preSyncHeadRes.exitCode === 0
            ? preSyncHeadRes.stdout.trim()
            : '';
        if (!preSyncHeadSha) {
          throw createHttpError(
            `推送前同步远程分支时无法读取当前 HEAD 提交 SHA（${preSyncHeadRes.executionError || formatGitFailureOutput(preSyncHeadRes) || `exit=${preSyncHeadRes.exitCode}`}），已中止自动同步与推送。`,
            409
          );
        }
        const remoteInHead = await checkGitAncestor(worktreePath, remoteRef, 'HEAD');
        if (remoteInHead === 'error') {
          throw createHttpError(
            `推送前校验远程 origin/${actualBranch} 与本地分支祖先关系失败，为避免误操作提交历史已中止自动同步与推送。`,
            409
          );
        }
        if (remoteInHead === 'no') {
          const cleanCheck = await runGit(
            worktreePath,
            ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'],
            10_000
          );
          if (cleanCheck.executionError || cleanCheck.exitCode !== 0) {
            throw createHttpError(
              `推送前同步阶段查询工作区状态失败（${cleanCheck.executionError || formatGitFailureOutput(cleanCheck) || `exit=${cleanCheck.exitCode}`}），已中止自动同步与推送。`,
              409
            );
          }
          if (!cleanCheck.stdout.trim()) {
            const headInRemote = await checkGitAncestor(worktreePath, 'HEAD', remoteRef);
            if (headInRemote === 'error') {
              throw createHttpError(
                `推送前校验本地分支相对 origin/${actualBranch} 的落后关系失败，已中止自动同步与推送。`,
                409
              );
            }
            if (headInRemote === 'yes') {
              await assertDeliveryWorktreeStable(branchRef, preSyncHeadSha, '快进同步');
              const ffRes = await runGit(
                worktreePath,
                ['merge', '--ff-only', '--no-overwrite-ignore', remoteRef],
                60_000
              );
              if (ffRes.executionError || ffRes.exitCode !== 0) {
                const ffDetail = formatGitFailureOutput(ffRes) || redactSecretsInGitText(ffRes.stderr);
                if (isGitIndexLockError(ffRes)) {
                  throw createHttpError(
                    `推送前快进同步远程 origin/${actualBranch} 失败（工作区索引被 index.lock 占用，请稍后重试或确认无 Git 进程后清理锁文件）：${ffDetail}`,
                    409
                  );
                }
                throw new Error(
                  `推送前快进同步远程 origin/${actualBranch} 失败：${ffDetail}`
                );
              }
              logs.push(`已快进同步远程 origin/${actualBranch} 最新提交`);
            } else {
              const mergeCountRes = await runGit(
                worktreePath,
                ['rev-list', '--merges', '--count', `${remoteRef}..HEAD`],
                8_000
              );
              const mergeCountRaw = mergeCountRes.stdout.trim();
              if (
                mergeCountRes.executionError ||
                mergeCountRes.exitCode !== 0 ||
                !/^\d+$/.test(mergeCountRaw)
              ) {
                throw createHttpError(
                  `推送前查询本地合并提交数量失败（${mergeCountRes.executionError || formatGitFailureOutput(mergeCountRes) || `exit=${mergeCountRes.exitCode}`}），为避免错误改写本地合并历史已中止自动同步与推送。`,
                  409
                );
              }
              const localMergeCount = Number.parseInt(mergeCountRaw, 10);

              if (localMergeCount === 0) {
                await assertDeliveryWorktreeStable(branchRef, preSyncHeadSha, '自动 rebase');
                const rebaseRes = await runGit(
                  worktreePath,
                  ['-c', 'rebase.updateRefs=false', '-c', 'rebase.autoStash=false', 'rebase', remoteRef],
                  60_000
                );
                if (rebaseRes.executionError || rebaseRes.exitCode !== 0) {
                  const activeOp = await detectInProgressGitOperation(worktreePath);
                  if (activeOp && activeOp.kind !== 'error') {
                    await runGit(worktreePath, ['rebase', '--abort'], 30_000);
                  }
                  const restored = await verifyWorktreeRestoredTo(
                    worktreePath,
                    branchRef,
                    preSyncHeadSha
                  );
                  const rollbackNote = restored
                    ? '已自动取消 rebase 并核验工作区恢复至原有提交，你的本地提交未丢失'
                    : '⚠️ 已尝试恢复现场但未能完全核验工作区状态，请先在终端执行 git status 检查现场';
                  if (isGitIndexLockError(rebaseRes)) {
                    throw createHttpError(
                      `推送前同步远程 origin/${actualBranch} 失败（工作区索引被 index.lock 占用，${rollbackNote}；请稍后重试或确认无 Git 进程后清理锁文件）：\n${formatGitFailureOutput(rebaseRes)}`,
                      409
                    );
                  }
                  if (rebaseRes.executionError) {
                    throw new Error(
                      `推送前自动 rebase 远程 origin/${actualBranch} 执行异常（${rebaseRes.executionError}；${rollbackNote}）：\n${formatGitFailureOutput(rebaseRes)}`
                    );
                  }
                  throw new Error(
                    `推送前同步远程 origin/${actualBranch} 时发生代码冲突（${rollbackNote}）。请先在 VS Code 或终端手动执行 git pull --rebase origin ${actualBranch} 解决冲突后再推送。\n${formatGitFailureOutput(rebaseRes)}`
                  );
                }
                logs.push(`已自动同步远程 origin/${actualBranch} 最新提交（rebase，无多余 merge commit）`);
              } else {
                await assertDeliveryWorktreeStable(branchRef, preSyncHeadSha, '自动合并远端');
                const mergeRes = await runGit(
                  worktreePath,
                  ['merge', '--no-edit', '--no-overwrite-ignore', remoteRef],
                  60_000
                );
                if (mergeRes.executionError || mergeRes.exitCode !== 0) {
                  const activeOp = await detectInProgressGitOperation(worktreePath);
                  if (activeOp && activeOp.kind !== 'error') {
                    await runGit(worktreePath, ['merge', '--abort'], 30_000);
                  }
                  const restored = await verifyWorktreeRestoredTo(
                    worktreePath,
                    branchRef,
                    preSyncHeadSha
                  );
                  const rollbackNote = restored
                    ? '已自动取消 merge 并核验工作区恢复至原有提交，你的本地提交未丢失'
                    : '⚠️ 已尝试恢复现场但未能完全核验工作区状态，请先在终端执行 git status 检查现场';
                  if (isGitIndexLockError(mergeRes)) {
                    throw createHttpError(
                      `推送前合并远程 origin/${actualBranch} 失败（工作区索引被 index.lock 占用，${rollbackNote}；请稍后重试或确认无 Git 进程后清理锁文件）：\n${formatGitFailureOutput(mergeRes)}`,
                      409
                    );
                  }
                  if (mergeRes.executionError) {
                    throw new Error(
                      `推送前自动合并远程 origin/${actualBranch} 执行异常（${mergeRes.executionError}；${rollbackNote}）：\n${formatGitFailureOutput(mergeRes)}`
                    );
                  }
                  throw new Error(
                    `推送前合并远程 origin/${actualBranch} 时发生代码冲突（${rollbackNote}）。请先手动解决冲突后再推送。\n${formatGitFailureOutput(mergeRes)}`
                  );
                }
                logs.push(`已自动合并同步远程 origin/${actualBranch} 最新提交`);
              }
            }
          }
        }
      }
    }

    // Re-verify common-dir, symbolic HEAD branch, and exact branch ref right before push
    const finalCommonDir = await getGitCommonDir(worktreePath);
    if (!finalCommonDir || finalCommonDir !== repoCommonDir) {
      throw createHttpError(
        '推送前仓库 Git common-dir 发生变化或无法读取，已中止推送以防跳过安全隔离校验',
        409
      );
    }
    const [finalSymRes, finalHeadRes, finalBranchRefRes] = await Promise.all([
      runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
      runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], 8_000),
      runGit(worktreePath, ['rev-parse', '--verify', `${branchRef}^{commit}`], 8_000),
    ]);
    if (
      finalSymRes.executionError ||
      finalSymRes.exitCode !== 0 ||
      finalSymRes.stdout.trim() !== branchRef
    ) {
      throw createHttpError(
        `推送前工作区当前分支已变化（预期 "${actualBranch}"），已中止推送以防误推错分支`,
        409
      );
    }
    const headForPushSha =
      !finalHeadRes.executionError && finalHeadRes.exitCode === 0
        ? finalHeadRes.stdout.trim()
        : '';
    const branchRefSha =
      !finalBranchRefRes.executionError && finalBranchRefRes.exitCode === 0
        ? finalBranchRefRes.stdout.trim()
        : '';
    if (!headForPushSha || !branchRefSha || headForPushSha !== branchRefSha) {
      throw createHttpError(
        `推送前无法确认当前分支 HEAD 与 ${branchRef} 指向一致（${finalHeadRes.executionError || formatGitFailureOutput(finalHeadRes) || 'ref mismatch'}），已中止推送以防跳过安全隔离校验`,
        409
      );
    }
    await assertWorktreeNotQuarantinedForDelivery(
      worktreePath,
      finalCommonDir,
      actualBranch,
      headForPushSha
    );

    // Pin push strictly to the verified commit SHA (non-force) so external branch mutations between
    // quarantine check and `git push` can NEVER push an unverified commit object.
    const pushRes = await runGit(
      worktreePath,
      ['push', 'origin', `${headForPushSha}:${branchRef}`],
      120_000
    );
    if (pushRes.executionError || pushRes.exitCode !== 0) {
      throw new Error(
        `git push 失败：${formatGitFailureOutput(pushRes) || redactSecretsInGitText(pushRes.stderr)}`
      );
    }
    // Preserve `-u` upstream tracking semantics after pushing an explicit SHA refspec
    const upstreamCheck = await runGit(
      worktreePath,
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${actualBranch}@{upstream}`],
      5_000
    );
    if (upstreamCheck.exitCode !== 0) {
      await runGit(
        worktreePath,
        ['branch', `--set-upstream-to=origin/${actualBranch}`, actualBranch],
        8_000
      );
    }
    pushed = true;
    pushedHeadSha = headForPushSha;
    const shortPushRes = await runGit(worktreePath, ['rev-parse', '--short', headForPushSha], 5_000);
    commitHash =
      (!shortPushRes.executionError && shortPushRes.exitCode === 0 && shortPushRes.stdout.trim()) ||
      headForPushSha.slice(0, 7);
    const safePushOutput = redactSecretsInGitText(`${pushRes.stdout}\n${pushRes.stderr}`.trim());
    if (safePushOutput) {
      logs.push(safePushOutput);
    }
  }

  return {
    committed,
    pushed,
    commitHash,
    ...(pushedHeadSha ? { pushedHeadSha } : {}),
    output: redactSecretsInGitText(logs.filter(Boolean).join('\n')),
  };
}
