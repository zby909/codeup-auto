import { spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  isHardProtectedBranch,
  isProtectedBranch,
  normalizeBranchName,
  type BranchProtectionRules,
} from '../config.js';
import { killChildProcessTree, shouldHideChildWindow } from '../runners/detect.js';
import {
  createHttpError,
  formatGitFailureOutput,
  redactSecretsInGitText,
  runGit,
} from './exec.js';
import { assertWorktreeNotQuarantinedForDelivery } from './merge-state.js';
import { checkGitAncestor, queryRemoteRefExact, verifyWorktreeRestoredTo } from './merge-worktree.js';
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
      killChildProcessTree(child);
      forceCloseTimer = setTimeout(() => {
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
          logs.push(redactSecretsInGitText(retryRes.stdout.trim()));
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
      logs.push(redactSecretsInGitText(commitRes.stdout.trim()));
    }
  } else {
    logs.push('工作区无新未提交改动，跳过 git commit');
  }

  let revRes = await runGit(worktreePath, ['rev-parse', '--short', 'HEAD']);
  let commitHash = revRes.stdout.trim();

  let pushed = false;
  let pushedHeadSha: string | undefined;
  if (shouldPush) {
    const branchRef = `refs/heads/${actualBranch}`;
    // Sync remote branch before pushing so direct-mode shared branches (e.g. develop behind origin/develop)
    // automatically rebase cleanly onto latest remote commits without creating noisy merge commits.
    const remoteRef = `refs/remotes/origin/${actualBranch}`;
    const fetchBeforePush = await runGit(worktreePath, ['fetch', 'origin', actualBranch], 60_000);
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
              const ffRes = await runGit(
                worktreePath,
                ['merge', '--ff-only', '--no-overwrite-ignore', remoteRef],
                60_000
              );
              if (ffRes.executionError || ffRes.exitCode !== 0) {
                throw new Error(
                  `推送前快进同步远程 origin/${actualBranch} 失败：${formatGitFailureOutput(ffRes) || redactSecretsInGitText(ffRes.stderr)}`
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
                const rebaseRes = await runGit(worktreePath, ['rebase', remoteRef], 60_000);
                if (rebaseRes.executionError || rebaseRes.exitCode !== 0) {
                  await runGit(worktreePath, ['rebase', '--abort'], 30_000);
                  const restored = await verifyWorktreeRestoredTo(
                    worktreePath,
                    branchRef,
                    preSyncHeadSha
                  );
                  const rollbackNote = restored
                    ? '已自动取消 rebase 并核验工作区恢复至原有提交，你的本地提交未丢失'
                    : '⚠️ 已尝试取消 rebase 但未能完全核验工作区已恢复原状，请先在终端执行 git status 检查现场';
                  throw new Error(
                    `推送前同步远程 origin/${actualBranch} 时发生代码冲突（${rollbackNote}）。请先在 VS Code 或终端手动执行 git pull --rebase origin ${actualBranch} 解决冲突后再推送。\n${formatGitFailureOutput(rebaseRes)}`
                  );
                }
                logs.push(`已自动同步远程 origin/${actualBranch} 最新提交（rebase，无多余 merge commit）`);
              } else {
                const mergeRes = await runGit(
                  worktreePath,
                  ['merge', '--no-edit', '--no-overwrite-ignore', remoteRef],
                  60_000
                );
                if (mergeRes.executionError || mergeRes.exitCode !== 0) {
                  await runGit(worktreePath, ['merge', '--abort'], 30_000);
                  const restored = await verifyWorktreeRestoredTo(
                    worktreePath,
                    branchRef,
                    preSyncHeadSha
                  );
                  const rollbackNote = restored
                    ? '已自动取消 merge 并核验工作区恢复至原有提交，你的本地提交未丢失'
                    : '⚠️ 已尝试取消 merge 但未能完全核验工作区已恢复原状，请先在终端执行 git status 检查现场';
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
