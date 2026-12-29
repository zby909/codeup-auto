import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare } from '../config.js';
import { findLinkedNodeModulesInWorktree } from './deps.js';
import { formatGitFailureOutput, runGit } from './exec.js';
import { isSafeBranchName } from './repo.js';
import { isManagedWorktreePath } from './worktree-registry.js';

export interface DiffFileItem {
  path: string;
  oldPath?: string;
  status: string;
  additions: number;
  deletions: number;
  uncommitted?: boolean;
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

  const EMPTY_GIT_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  const currentHeadOid = !headRes.executionError && headRes.exitCode === 0 ? headRes.stdout.trim() : '';
  // Detect ANY legitimate unborn HEAD (both brand-new 0-commit repos AND orphan branches in repos
  // that already have commits on other branches): symbolic HEAD points to refs/heads/* which does not exist yet.
  let isUnbornHead = false;
  if (!currentHeadOid && !headRes.executionError) {
    const symRes = await runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000);
    const symRef = !symRes.executionError && symRes.exitCode === 0 ? symRes.stdout.trim() : '';
    if (symRef.startsWith('refs/heads/')) {
      const refCheck = await runGit(worktreePath, ['show-ref', '--verify', '--quiet', symRef], 8_000);
      isUnbornHead = !refCheck.executionError && refCheck.exitCode === 1;
    }
  }

  // Parse NUL-delimited `git status --porcelain=v1 -z -uall` losslessly for Chinese/spaces/renames
  const statusLines: string[] = [];
  const untrackedPaths: string[] = [];
  const uncommittedPathSet = new Set<string>();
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
    uncommittedPathSet.add(filePath);
    if (xy === '??') {
      untrackedPaths.push(filePath);
      statusLines.push(`?? ${filePath}`);
    } else if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const origPath = rawStatusTokens[i++] || '';
      if (origPath) uncommittedPathSet.add(origPath);
      statusLines.push(origPath ? `${xy} ${origPath} -> ${filePath}` : `${xy} ${filePath}`);
    } else {
      statusLines.push(`${xy} ${filePath}`);
    }
  }

  const statusText = statusLines.join('\n');
  const hasUncommitted = uncommittedFileCount > 0;

  // Determine comparison ref & commit count ahead of baseBranch
  let compareRef = currentHeadOid || (isUnbornHead ? EMPTY_GIT_TREE_SHA : 'HEAD');
  let commitCountAhead = 0;
  if (currentHeadOid) {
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
  }

  const effectiveBaseHeadOid =
    scope === 'uncommitted' ? (options?.baseHeadOid?.trim() || currentHeadOid) : undefined;
  if (scope === 'uncommitted') {
    compareRef = effectiveBaseHeadOid || (isUnbornHead ? EMPTY_GIT_TREE_SHA : 'HEAD');
  }

  // Tracked diff using NUL-delimited -z output so paths with spaces, Chinese UTF-8 chars,
  // and renames are parsed losslessly. Also supports unborn HEADs (initial repo & orphan branches)
  // via Git's canonical empty tree SHA.
  const canDiffAgainstRef = Boolean(
    currentHeadOid || isUnbornHead || (scope === 'uncommitted' && effectiveBaseHeadOid)
  );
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
  let fingerprintReliable =
    canDiffAgainstRef && !headRes.executionError && diffRes.exitCode === 0 && statusRes.exitCode === 0;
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

  const annotatedFiles = Array.from(filesMap.values()).map((item) => ({
    ...item,
    uncommitted:
      statusRes.exitCode === 0
        ? uncommittedPathSet.has(item.path) || Boolean(item.oldPath && uncommittedPathSet.has(item.oldPath))
        : undefined,
  }));

  return {
    exists: true,
    branchName: branchRes.stdout.trim(),
    hasUncommitted: netUncommittedFileCount > 0,
    uncommittedFileCount: netUncommittedFileCount,
    commitCountAhead,
    scope,
    ...(effectiveBaseHeadOid ? { baseHeadOid: effectiveBaseHeadOid } : {}),
    files: annotatedFiles,
    patch,
    statusText,
    fingerprint,
    truncated,
    hasLinkedNodeModules:
      isManagedWorktreePath(worktreePath) &&
      findLinkedNodeModulesInWorktree(worktreePath).length > 0,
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
