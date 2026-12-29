import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const testDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-git-data-'));
delete process.env.CODEUP_DATA_DIR;
process.env.CODEUP_DB_PATH = path.join(testDataRoot, 'git-test.db');

const {
  DATA_DIR,
  DEFAULT_QUICK_PROMPT_PRESETS,
  DEFAULT_REVIEW_PROMPT_PRESETS,
  isHardProtectedBranch,
  isProtectedBranch,
  isReleaseBranch,
  MERGE_WORKTREES_DIR,
  normalizePathForCompare,
  parseQuickPromptPresets,
  sanitizeQuickPromptPresets,
  WORKTREES_DIR,
} = await import('../dist/config.js');
const {
  assertWorktreeBranchMatch,
  cleanupOrphanMergeWorktrees,
  cleanupWorktree,
  commitAndPushWorktree,
  createTaskWorktree,
  detectWorktreeProjectDeps,
  findLinkedNodeModulesInWorktree,
  getGitCommonDir,
  getGitHeadOid,
  getSafeRepoIdentityHash,
  getWorktreeDiff,
  hasDirtyWorktree,
  hasLocalIgnoredChanges,
  inspectGitWorkspaceStatus,
  isGitAncestor,
  isLinkedWorktreeDir,
  isSafeBranchName,
  isValidConventionalCommitMessage,
  isWorktreeCommitEditMsgHookError,
  isolateWorktreeNodeModules,
  listGitWorktrees,
  mergeBranchesLocal,
  normalizeGitRemoteUrlForIdentity,
  parseLocalFileHref,
  parseWorktreeListPorcelainZ,
  prepareDirectWorkspace,
  redactSecretsInGitText,
  resolveAllowedRunLocalFile,
  resolveEffectiveWorktreeDepsMode,
  revertWorktreeFile,
  runGit,
} = await import('../dist/git/service.js');
const {
  acquireWorkspaceWriteLock,
  activeRepoCommonMerges,
  activeRepoMerges,
  activeWorkspaceWriteLocks,
  pendingRepoMergeStarts,
} = await import('../dist/runners/runtime-state.js');

let tmpRepo = '';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

before(() => {
  tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-git-test-'));
  git(tmpRepo, ['init', '-b', 'main']);
  git(tmpRepo, ['config', 'user.name', 'Test Bot']);
  git(tmpRepo, ['config', 'user.email', 'test@example.com']);
  git(tmpRepo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'hello\n', 'utf8');
  fs.writeFileSync(path.join(tmpRepo, 'alpha.ts'), 'export const a = 1;\n', 'utf8');
  git(tmpRepo, ['add', '.']);
  git(tmpRepo, ['commit', '-m', 'init']);
});

after(() => {
  if (tmpRepo && fs.existsSync(tmpRepo)) {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('branch protection and branch name validation rules', () => {
  assert.equal(isHardProtectedBranch('main'), true);
  assert.equal(isHardProtectedBranch('origin/master'), true);
  assert.equal(isHardProtectedBranch('prod/2026'), true);
  assert.equal(isHardProtectedBranch('release/1.0'), false);
  assert.equal(isReleaseBranch('release/1.0'), true);
  assert.equal(isProtectedBranch('release/1.0'), true);
  assert.equal(isProtectedBranch('develop'), false);
  assert.equal(isProtectedBranch('ai/FGWH-123'), false);

  // Per-repo customizable branch protection rules
  const trunkRules = { protected_branches: 'prod/*, trunk', release_branches: 'pre/*, rel/*' };
  assert.equal(isHardProtectedBranch('main', trunkRules), false);
  assert.equal(isHardProtectedBranch('trunk', trunkRules), true);
  assert.equal(isHardProtectedBranch('prod/v2', trunkRules), true);
  assert.equal(isReleaseBranch('release/1.0', trunkRules), false);
  assert.equal(isReleaseBranch('pre/2026', trunkRules), true);
  assert.equal(isProtectedBranch('rel/1.2', trunkRules), true);

  // Explicit opt-out via "none"
  const disabledRules = { protected_branches: 'none', release_branches: 'off' };
  assert.equal(isHardProtectedBranch('main', disabledRules), false);
  assert.equal(isReleaseBranch('release/1.0', disabledRules), false);
  assert.equal(isProtectedBranch('main', disabledRules), false);

  // Quick prompt presets parsing & validation (task & review groups)
  const defaults = parseQuickPromptPresets('');
  assert.equal(defaults.length, DEFAULT_QUICK_PROMPT_PRESETS.length);
  const reviewDefaults = parseQuickPromptPresets('', DEFAULT_REVIEW_PROMPT_PRESETS);
  assert.equal(reviewDefaults.length, DEFAULT_REVIEW_PROMPT_PRESETS.length);
  assert.equal(reviewDefaults[0].label, '禁止过度防御');
  const custom = sanitizeQuickPromptPresets([
    { label: ' 核对单测 ', text: ' 改动接口后补齐对应单测 ' },
    { label: '仅后端', text: '仅修改服务端逻辑' },
  ]);
  assert.deepEqual(custom, [
    { label: '核对单测', text: '改动接口后补齐对应单测' },
    { label: '仅后端', text: '仅修改服务端逻辑' },
  ]);
  assert.deepEqual(parseQuickPromptPresets(JSON.stringify(custom)), custom);
  assert.deepEqual(parseQuickPromptPresets('[]'), []);
  assert.throws(() => sanitizeQuickPromptPresets([{ label: '', text: 'abc' }]));

  assert.equal(isSafeBranchName('ai/FGWH-123-abc'), true);
  assert.equal(isSafeBranchName('release/2.1.0'), true);
  assert.equal(isSafeBranchName('--evil-flag'), false);
  assert.equal(isSafeBranchName('foo..bar'), false);
  assert.equal(isSafeBranchName('foo bar'), false);
  assert.equal(isSafeBranchName('foo@{1}'), false);
});

test('getWorktreeDiff preserves first file path, handles Chinese UTF-8 paths and untracked files', async () => {
  git(tmpRepo, ['checkout', '-b', 'ai/test-diff']);
  fs.writeFileSync(path.join(tmpRepo, 'alpha.ts'), 'export const a = 2;\n', 'utf8');
  fs.writeFileSync(path.join(tmpRepo, '中文文件.ts'), 'export const zh = "你好";\n', 'utf8');

  const diff = await getWorktreeDiff(tmpRepo, 'main');
  assert.equal(diff.exists, true);
  const paths = diff.files.map((f) => f.path).sort();
  assert.deepEqual(paths, ['alpha.ts', '中文文件.ts']);
  assert.ok(diff.patch.includes('export const a = 2;'));
  assert.ok(diff.patch.includes('你好'));
  assert.equal(diff.files.find((f) => f.path === '中文文件.ts').additions, 1);
});

test('untracked diff matches Git line counts for empty files, CRLF and missing final newlines', async () => {
  const cases = [['empty.txt', '', 0], ['blank.txt', '\r\n', 1], ['two.txt', 'a\r\nb', 2]];
  try {
    for (const [name, content] of cases) fs.writeFileSync(path.join(tmpRepo, name), content);
    const diff = await getWorktreeDiff(tmpRepo, 'main');
    for (const [name, , count] of cases) {
      assert.equal(diff.files.find((f) => f.path === name).additions, count);
    }
    assert.ok(!diff.patch.includes('+++ b/empty.txt'));
    assert.ok(diff.patch.includes('+b\n\\ No newline at end of file'));
  } finally {
    for (const [name] of cases) fs.rmSync(path.join(tmpRepo, name), { force: true });
  }
});

test('revertWorktreeFile blocks traversal/.git and reverts tracked + newly staged files', async () => {
  await assert.rejects(
    () => revertWorktreeFile(tmpRepo, '.git/HEAD'),
    /非法|受保护|不允许|无效/
  );
  await assert.rejects(
    () => revertWorktreeFile(tmpRepo, '../outside.txt'),
    /非法|越界|不允许|无效/
  );

  // Tracked modified file -> reverted
  const res1 = await revertWorktreeFile(tmpRepo, 'alpha.ts');
  assert.equal(res1.action, 'reverted');
  assert.equal(fs.readFileSync(path.join(tmpRepo, 'alpha.ts'), 'utf8'), 'export const a = 1;\n');

  // Newly created AND staged file -> deleted cleanly from index & disk
  git(tmpRepo, ['add', '中文文件.ts']);
  const res2 = await revertWorktreeFile(tmpRepo, '中文文件.ts');
  assert.equal(res2.action, 'deleted');
  assert.equal(fs.existsSync(path.join(tmpRepo, '中文文件.ts')), false);
});

test('commitAndPushWorktree refuses committing on protected HEAD branch', async () => {
  git(tmpRepo, ['checkout', 'main']);
  fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'changed on main\n', 'utf8');

  await assert.rejects(
    () => commitAndPushWorktree(tmpRepo, 'ai/fake', 'test commit', false),
    /受保护分支/
  );

  git(tmpRepo, ['checkout', '--', 'README.md']);
});

test('commitAndPushWorktree auto-adds untracked & modified files and commits cleanly', async () => {
  git(tmpRepo, ['checkout', '-B', 'ai/test-commit']);
  fs.writeFileSync(path.join(tmpRepo, 'alpha.ts'), 'export const a = 42;\n', 'utf8');
  fs.writeFileSync(path.join(tmpRepo, 'new-file.ts'), 'export const n = 1;\n', 'utf8');

  const res = await commitAndPushWorktree(tmpRepo, 'ai/test-commit', 'feat: auto add test', false);
  assert.equal(res.committed, true);
  assert.ok(res.commitHash.length >= 6);
  assert.equal(git(tmpRepo, ['status', '--porcelain']), '');
  assert.equal(git(tmpRepo, ['show', '--name-only', '--pretty=format:', 'HEAD']).includes('new-file.ts'), true);
});

test('commitAndPushWorktree auto-recovers changes stranded in a lint-staged stash on pre-commit failure', async () => {
  git(tmpRepo, ['checkout', '-B', 'ai/test-stash-recover']);
  fs.writeFileSync(path.join(tmpRepo, 'alpha.ts'), 'export const a = 99;\n', 'utf8');

  const hookPath = path.join(tmpRepo, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(
    hookPath,
    '#!/bin/sh\ngit stash push -m "lint-staged automatic backup" --include-untracked >/dev/null 2>&1\necho "Simulated lint-staged failure" >&2\nexit 1\n',
    { encoding: 'utf8', mode: 0o755 }
  );

  try {
    await assert.rejects(
      () => commitAndPushWorktree(tmpRepo, 'ai/test-stash-recover', 'feat: hook fail', false),
      /已自动无损还原回工作区/
    );
    assert.equal(
      fs.readFileSync(path.join(tmpRepo, 'alpha.ts'), 'utf8'),
      'export const a = 99;\n',
      'alpha.ts changes must be restored automatically after lint-staged failure'
    );
  } finally {
    fs.rmSync(hookPath, { force: true });
    git(tmpRepo, ['checkout', '--', 'alpha.ts']);
  }
});

test('mergeBranchesLocal blocks 0-commit empty merges and restores previous branch', async () => {
  git(tmpRepo, ['checkout', 'main']);
  git(tmpRepo, ['checkout', '-B', 'develop']);
  git(tmpRepo, ['checkout', '-B', 'ai/empty-branch']);

  await assert.rejects(
    () =>
      mergeBranchesLocal({
        repoLocalPath: tmpRepo,
        sourceBranch: 'ai/empty-branch',
        targetBranch: 'develop',
        pushTarget: false,
      }),
    /没有任何新提交|0 commits ahead/
  );
  assert.equal(git(tmpRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'ai/empty-branch');
});

test('getWorktreeDiff accurately reports committed renames, deletions, and filenames with spaces', async () => {
  git(tmpRepo, ['checkout', 'main']);
  git(tmpRepo, ['checkout', '-B', 'ai/test-rename-space']);

  // Add a file with spaces, rename alpha.ts -> beta renamed.ts, delete README.md
  fs.writeFileSync(path.join(tmpRepo, 'space file.ts'), 'export const s = "space";\n', 'utf8');
  git(tmpRepo, ['mv', 'alpha.ts', 'beta renamed.ts']);
  git(tmpRepo, ['rm', 'README.md']);
  git(tmpRepo, ['add', 'space file.ts']);
  git(tmpRepo, ['commit', '-m', 'feat: rename, delete, and space path']);

  const diff = await getWorktreeDiff(tmpRepo, 'main');
  assert.equal(diff.exists, true);
  const byPath = new Map(diff.files.map((f) => [f.path, f]));

  const renamed = byPath.get('beta renamed.ts');
  assert.ok(renamed, 'renamed file must appear under new path');
  assert.equal(renamed.status, 'R');
  assert.equal(renamed.oldPath, 'alpha.ts');

  const added = byPath.get('space file.ts');
  assert.ok(added, 'added file with space must appear');
  assert.equal(added.status, 'A');

  const deleted = byPath.get('README.md');
  assert.ok(deleted, 'deleted file must appear');
  assert.equal(deleted.status, 'D');

  // Re-trying revertWorktreeFile on an already-committed file should throw a helpful error
  await assert.rejects(
    () => revertWorktreeFile(tmpRepo, 'space file.ts'),
    /已提交|Commit|没有未提交/
  );

  // Staged `git rm` must be cleanly restored by revertWorktreeFile
  git(tmpRepo, ['rm', 'space file.ts']);
  assert.equal(fs.existsSync(path.join(tmpRepo, 'space file.ts')), false);
  const rev = await revertWorktreeFile(tmpRepo, 'space file.ts');
  assert.equal(rev.action, 'reverted');
  assert.equal(fs.existsSync(path.join(tmpRepo, 'space file.ts')), true);
});

test('mergeBranchesLocal allows push-only retry when local target is already merged and ahead of origin', async () => {
  const bareOrigin = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-bare-origin-'));
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-clone-'));
  try {
    git(bareOrigin, ['init', '--bare', '-b', 'develop']);
    git(cloneDir, ['init', '-b', 'develop']);
    git(cloneDir, ['config', 'user.name', 'Test Bot']);
    git(cloneDir, ['config', 'user.email', 'test@example.com']);
    git(cloneDir, ['remote', 'add', 'origin', bareOrigin]);
    fs.writeFileSync(path.join(cloneDir, 'base.txt'), 'v1\n', 'utf8');
    git(cloneDir, ['add', '.']);
    git(cloneDir, ['commit', '-m', 'init develop']);
    git(cloneDir, ['push', '-u', 'origin', 'develop']);

    // Create feature branch with 1 commit and push it
    git(cloneDir, ['checkout', '-b', 'ai/feat-retry']);
    fs.writeFileSync(path.join(cloneDir, 'feat.txt'), 'hello\n', 'utf8');
    git(cloneDir, ['add', '.']);
    git(cloneDir, ['commit', '-m', 'feat: retry push']);
    git(cloneDir, ['push', '-u', 'origin', 'ai/feat-retry']);

    // Step 1: Merge locally WITHOUT pushing (simulates prior merge succeeded locally, push failed)
    const featSha = git(cloneDir, ['rev-parse', 'ai/feat-retry']);
    const localOnly = await mergeBranchesLocal({
      repoLocalPath: cloneDir,
      sourceBranch: 'ai/feat-retry',
      targetBranch: 'develop',
      pushTarget: false,
    });
    assert.equal(localOnly.pushed, false);
    assert.equal(
      git(cloneDir, ['rev-parse', 'develop']),
      featSha,
      'linear merge should fast-forward develop directly to source SHA without creating a redundant merge commit'
    );

    // Step 2: Retry with pushTarget: true -> must push local develop instead of failing with 0 commits ahead
    const retried = await mergeBranchesLocal({
      repoLocalPath: cloneDir,
      sourceBranch: 'ai/feat-retry',
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(retried.pushed, true);
    const localHead = git(cloneDir, ['rev-parse', 'develop']);
    const remoteHead = git(bareOrigin, ['rev-parse', 'develop']);
    assert.equal(localHead, remoteHead, 'origin/develop must be updated by push-only retry');

    // Step 3: Verify unrelated unpushed commit on local develop does NOT let an empty 0-commit AI branch slip through!
    git(cloneDir, ['checkout', 'develop']);
    git(cloneDir, ['checkout', '-b', 'ai/empty-while-dev-ahead']);
    git(cloneDir, ['checkout', 'develop']);
    fs.writeFileSync(path.join(cloneDir, 'unrelated.txt'), 'local dev only\n', 'utf8');
    git(cloneDir, ['add', '.']);
    git(cloneDir, ['commit', '-m', 'chore: unrelated local develop commit']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: cloneDir,
          sourceBranch: 'ai/empty-while-dev-ahead',
          targetBranch: 'develop',
          pushTarget: true,
        }),
      /没有任何新提交|0 commits ahead/
    );
    assert.equal(
      git(bareOrigin, ['rev-parse', 'develop']),
      remoteHead,
      'origin/develop must NOT be pushed when AI branch has 0 commits'
    );

    // Step 4 (P1-2): Branch created AFTER local develop already has an unpushed commit (0 commits ahead of develop,
    // both ahead of origin/develop, NO prior merge receipt) must ALSO be blocked from pushing origin/develop!
    git(cloneDir, ['checkout', 'develop']);
    git(cloneDir, ['checkout', '-b', 'ai/empty-from-ahead-dev']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: cloneDir,
          sourceBranch: 'ai/empty-from-ahead-dev',
          targetBranch: 'develop',
          pushTarget: true,
        }),
      /没有任何新提交|0 commits ahead/
    );
    assert.equal(
      git(bareOrigin, ['rev-parse', 'develop']),
      remoteHead,
      'origin/develop must NOT be pushed when empty branch was branched from an already-ahead develop'
    );
  } finally {
    fs.rmSync(cloneDir, { recursive: true, force: true });
    fs.rmSync(bareOrigin, { recursive: true, force: true });
  }
});

test('commitAndPushWorktree blocks branch mismatch when HEAD was switched to a different branch', async () => {
  git(tmpRepo, ['checkout', 'main']);
  git(tmpRepo, ['checkout', '-B', 'ai/branch-actual']);
  fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'wrong branch edit\n', 'utf8');
  try {
    await assert.rejects(
      () => commitAndPushWorktree(tmpRepo, 'ai/branch-expected', 'feat: mismatch', false),
      /不一致|已阻止提交/
    );
    assert.ok(await hasDirtyWorktree(tmpRepo), 'changes must remain uncommitted when blocked');
  } finally {
    git(tmpRepo, ['checkout', '--', 'README.md']);
  }
});

test('revertWorktreeFile rejects directories, uses literal pathspecs for [id].tsx, and restores staged renames', async () => {
  git(tmpRepo, ['checkout', 'main']);
  git(tmpRepo, ['checkout', '-B', 'ai/test-revert-hardening']);

  // Create untracked directory -> must be rejected (never recursively deleted!)
  const dirPath = path.join(tmpRepo, 'untracked-dir');
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, 'keep.txt'), 'do not delete\n', 'utf8');
  await assert.rejects(
    () => revertWorktreeFile(tmpRepo, 'untracked-dir'),
    /不支持目录/
  );
  assert.equal(fs.existsSync(path.join(dirPath, 'keep.txt')), true);
  fs.rmSync(dirPath, { recursive: true, force: true });

  // Literal pathspec test: [id].tsx must NOT glob-match i.tsx
  fs.mkdirSync(path.join(tmpRepo, 'pages'), { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'pages', '[id].tsx'), 'v1\n', 'utf8');
  fs.writeFileSync(path.join(tmpRepo, 'pages', 'i.tsx'), 'i-v1\n', 'utf8');
  git(tmpRepo, ['add', 'pages']);
  git(tmpRepo, ['commit', '-m', 'add bracketed route']);

  fs.writeFileSync(path.join(tmpRepo, 'pages', '[id].tsx'), 'v2\n', 'utf8');
  fs.writeFileSync(path.join(tmpRepo, 'pages', 'i.tsx'), 'i-v2\n', 'utf8');
  const litRes = await revertWorktreeFile(tmpRepo, 'pages/[id].tsx');
  assert.equal(litRes.action, 'reverted');
  assert.equal(fs.readFileSync(path.join(tmpRepo, 'pages', '[id].tsx'), 'utf8'), 'v1\n');
  assert.equal(
    fs.readFileSync(path.join(tmpRepo, 'pages', 'i.tsx'), 'utf8'),
    'i-v2\n',
    'reverting pages/[id].tsx must NOT touch pages/i.tsx'
  );
  await revertWorktreeFile(tmpRepo, 'pages/i.tsx');

  // Staged rename (`git mv`) -> reverting with oldPath must restore original file AND remove new path
  git(tmpRepo, ['mv', 'alpha.ts', 'alpha-renamed.ts']);
  assert.equal(fs.existsSync(path.join(tmpRepo, 'alpha.ts')), false);
  const renRes = await revertWorktreeFile(tmpRepo, 'alpha-renamed.ts', 'alpha.ts');
  assert.equal(renRes.action, 'reverted');
  assert.equal(fs.existsSync(path.join(tmpRepo, 'alpha-renamed.ts')), false);
  assert.equal(fs.existsSync(path.join(tmpRepo, 'alpha.ts')), true);
  assert.equal(git(tmpRepo, ['status', '--porcelain']), '');
});

test('createTaskWorktree skips copying ignored files not ignored on target branch and avoids 6-char collisions', async () => {
  const isoRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-wt-ignore-'));
  let wt1Path = '';
  let wt2Path = '';
  try {
    git(isoRepo, ['init', '-b', 'develop']);
    git(isoRepo, ['config', 'user.name', 'Test Bot']);
    git(isoRepo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(isoRepo, '.gitignore'), '.env.shared\n', 'utf8');
    fs.writeFileSync(path.join(isoRepo, 'index.ts'), 'export const ok = true;\n', 'utf8');
    git(isoRepo, ['add', '.']);
    git(isoRepo, ['commit', '-m', 'init develop']);

    // Main repo switches to a local branch that ALSO ignores .env.secret (unlike develop!)
    git(isoRepo, ['checkout', '-b', 'local-dev']);
    fs.writeFileSync(path.join(isoRepo, '.gitignore'), '.env.shared\n.env.secret\n', 'utf8');
    git(isoRepo, ['add', '.gitignore']);
    git(isoRepo, ['commit', '-m', 'ignore secret on local-dev only']);
    fs.writeFileSync(path.join(isoRepo, '.env.shared'), 'SHARED=1\n', 'utf8');
    fs.writeFileSync(path.join(isoRepo, '.env.secret'), 'SECRET=TOPSECRET\n', 'utf8');

    const fakeRepo = {
      id: 'repo-test',
      name: 'iso',
      local_path: isoRepo,
      codeup_repo_id: '',
      base_branch: 'develop',
      branch_prefix: 'ai/',
      check_command: '',
      extra_rules: '',
      created_at: Date.now(),
    };

    const wt1 = await createTaskWorktree(fakeRepo, 'TEST-1', 'abcdef1111111111', 'develop');
    wt1Path = wt1.worktreePath;
    assert.equal(fs.existsSync(path.join(wt1Path, '.env.shared')), true, '.env.shared is ignored on develop and should be copied');
    assert.equal(fs.existsSync(path.join(wt1Path, '.env.secret')), false, '.env.secret is NOT ignored on develop and must NOT be copied');
    assert.equal(git(wt1Path, ['status', '--porcelain']), '', 'new worktree must stay completely clean (no leaked untracked secrets)');

    // Second run sharing the same 6-char prefix must NOT collide with or delete wt1
    const wt2 = await createTaskWorktree(fakeRepo, 'TEST-1', 'abcdef2222222222', 'develop');
    wt2Path = wt2.worktreePath;
    assert.notEqual(wt1Path, wt2Path);
    assert.notEqual(wt1.branchName, wt2.branchName);
    assert.equal(fs.existsSync(wt1Path), true, 'wt1 must remain intact when wt2 shares 6-char prefix');

    // P0-2: isLinkedWorktreeDir distinguishes linked worktrees from standalone .git/ repositories
    assert.equal(isLinkedWorktreeDir(wt1Path), true, 'created worktree must be recognized as linked worktree');
    assert.equal(isLinkedWorktreeDir(isoRepo), false, 'standalone repo with .git/ directory must NOT be treated as linked worktree');

    // P1-1: assertWorktreeBranchMatch blocks writable mismatch while allowing read-only with warning
    const roWarn = await assertWorktreeBranchMatch(wt1Path, 'ai/other-branch', {
      requireWritable: false,
      actionLabel: '只读追问',
    });
    assert.ok(roWarn.branchMismatchWarning, 'read-only check should report branch mismatch warning');
    await assert.rejects(
      () =>
        assertWorktreeBranchMatch(wt1Path, 'ai/other-branch', {
          requireWritable: true,
          actionLabel: '编码执行',
        }),
      /不一致|已阻止/
    );
  } finally {
    if (wt1Path) await cleanupWorktree(isoRepo, wt1Path, undefined, false).catch(() => {});
    if (wt2Path) await cleanupWorktree(isoRepo, wt2Path, undefined, false).catch(() => {});
    fs.rmSync(isoRepo, { recursive: true, force: true });
  }
});

test('createTaskWorktree skips symlinking node_modules when target branch does not ignore it', async () => {
  const isoRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-wt-nm-'));
  let wtPath = '';
  try {
    git(isoRepo, ['init', '-b', 'develop']);
    git(isoRepo, ['config', 'user.name', 'Test Bot']);
    git(isoRepo, ['config', 'user.email', 'test@example.com']);
    // Note: develop has NO .gitignore entry for node_modules!
    fs.writeFileSync(path.join(isoRepo, 'index.ts'), 'export const x = 1;\n', 'utf8');
    git(isoRepo, ['add', '.']);
    git(isoRepo, ['commit', '-m', 'init without gitignore']);

    // Main repo happens to have a local node_modules folder
    fs.mkdirSync(path.join(isoRepo, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(isoRepo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');

    const fakeRepo = {
      id: 'repo-nm-test',
      name: 'iso-nm',
      local_path: isoRepo,
      codeup_repo_id: '',
      base_branch: 'develop',
      branch_prefix: 'ai/',
      check_command: '',
      extra_rules: '',
      created_at: Date.now(),
    };

    const wt = await createTaskWorktree(fakeRepo, 'NM-1', '1234567890abcdef', 'develop');
    wtPath = wt.worktreePath;
    assert.equal(
      fs.existsSync(path.join(wtPath, 'node_modules')),
      false,
      'unignored node_modules must NOT be linked into worktree'
    );
    assert.equal(git(wtPath, ['status', '--porcelain']), '', 'worktree must stay clean');
  } finally {
    if (wtPath) await cleanupWorktree(isoRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(isoRepo, { recursive: true, force: true });
  }
});

test('hasDirtyWorktree detects untracked files even when status.showUntrackedFiles=no and cleanupWorktree refuses unowned/dirty/standalone repos', async () => {
  const isoRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-clean-guard-'));
  let wtPath = '';
  let standaloneInsideWt = '';
  try {
    git(isoRepo, ['init', '-b', 'develop']);
    git(isoRepo, ['config', 'user.name', 'Test Bot']);
    git(isoRepo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(isoRepo, '.gitignore'), '.env.shared\n', 'utf8');
    fs.writeFileSync(path.join(isoRepo, 'a.ts'), 'export const a = 1;\n', 'utf8');
    git(isoRepo, ['add', '.']);
    git(isoRepo, ['commit', '-m', 'init']);
    fs.writeFileSync(path.join(isoRepo, '.env.shared'), 'PORT=3000\n', 'utf8');

    const fakeRepo = {
      id: 'repo-clean-guard',
      name: 'iso-clean',
      local_path: isoRepo,
      codeup_repo_id: '',
      base_branch: 'develop',
      branch_prefix: 'ai/',
      check_command: '',
      extra_rules: '',
      created_at: Date.now(),
    };

    const wt = await createTaskWorktree(fakeRepo, 'CG-1', 'abcdef1234567890', 'develop');
    wtPath = wt.worktreePath;

    // Disable untracked files in git config — hasDirtyWorktree & commitAndPushWorktree MUST STILL see new files
    git(wtPath, ['config', 'status.showUntrackedFiles', 'no']);
    fs.writeFileSync(path.join(wtPath, 'brand-new.txt'), 'unsaved work\n', 'utf8');
    assert.equal(await hasDirtyWorktree(wtPath), true, 'must detect untracked files even when showUntrackedFiles=no');

    // Mismatched expectedRunId must NEVER delete a worktree belonging to another run
    const wrongOwner = await cleanupWorktree(isoRepo, wtPath, wt.branchName, false, {
      force: true,
      expectedRunId: 'other-run-id-9999',
    });
    assert.equal(wrongOwner.removed, false);
    assert.equal(wrongOwner.reason, 'run_ownership_mismatch');
    assert.equal(fs.existsSync(path.join(wtPath, 'brand-new.txt')), true);

    // Non-force cleanup must refuse dirty worktree and preserve file on disk
    const dirtyClean = await cleanupWorktree(isoRepo, wtPath, wt.branchName, false, {
      force: false,
      expectedRunId: 'abcdef1234567890',
    });
    assert.equal(dirtyClean.removed, false);
    assert.equal(dirtyClean.reason, 'dirty');
    assert.equal(fs.existsSync(path.join(wtPath, 'brand-new.txt')), true);

    // commitAndPushWorktree must commit the untracked file even when showUntrackedFiles=no!
    const commitHidden = await commitAndPushWorktree(wtPath, wt.branchName, 'feat: commit hidden untracked', false);
    assert.equal(commitHidden.committed, true, 'must commit brand-new untracked file even with showUntrackedFiles=no');

    // Equal-length edit to a copied ignored file (.env.shared) must ALSO protect the worktree from non-force cleanup
    fs.writeFileSync(path.join(wtPath, '.env.shared'), 'PORT=9999\n', 'utf8');
    const editedIgnoredClean = await cleanupWorktree(isoRepo, wtPath, wt.branchName, false, {
      force: false,
      expectedRunId: 'abcdef1234567890',
    });
    assert.equal(editedIgnoredClean.removed, false);
    assert.equal(editedIgnoredClean.reason, 'dirty');
    assert.equal(fs.readFileSync(path.join(wtPath, '.env.shared'), 'utf8'), 'PORT=9999\n');

    // Creating a brand-new local ignored file INSIDE an already-ignored directory (`local/only-here.json`)
    // must ALSO protect from batch cleanup even when `local/base.json` was baselined!
    fs.writeFileSync(path.join(wtPath, '.env.shared'), 'PORT=3000\n', 'utf8');
    fs.writeFileSync(path.join(wtPath, '.gitignore'), '.env.shared\n.env.new\nlocal/\n', 'utf8');
    git(wtPath, ['add', '.gitignore']);
    git(wtPath, ['commit', '-m', 'chore: ignore .env.new and local/']);
    fs.mkdirSync(path.join(wtPath, 'local'), { recursive: true });
    fs.writeFileSync(path.join(wtPath, 'local', 'only-here.json'), '{"new":true}\n', 'utf8');
    const newIgnoredClean = await cleanupWorktree(isoRepo, wtPath, wt.branchName, false, {
      force: false,
      expectedRunId: 'abcdef1234567890',
    });
    assert.equal(newIgnoredClean.removed, false);
    assert.equal(newIgnoredClean.reason, 'dirty');
    fs.rmSync(path.join(wtPath, 'local'), { recursive: true, force: true });

    // If an external tool removes run A's worktree and creates worktree B at the EXACT same path in the same repo,
    // run A's force cleanup must be blocked by worktree_token_mismatch and preserve B's uncommitted file!
    git(isoRepo, ['worktree', 'remove', '--force', wtPath]);
    git(isoRepo, ['worktree', 'add', '-b', 'external/reused-b', wtPath, 'develop']);
    fs.writeFileSync(path.join(wtPath, 'external-work.ts'), 'export const b = 1;\n', 'utf8');
    const reusedClean = await cleanupWorktree(isoRepo, wtPath, wt.branchName, false, {
      force: true,
      expectedRunId: 'abcdef1234567890',
    });
    assert.equal(reusedClean.removed, false);
    assert.equal(reusedClean.reason, 'worktree_token_mismatch');
    assert.equal(fs.existsSync(path.join(wtPath, 'external-work.ts')), true);
    git(isoRepo, ['worktree', 'remove', '--force', wtPath]);
    wtPath = '';

    // Standalone independent git repo placed inside WORKTREES_DIR must NEVER be removed even with force=true
    standaloneInsideWt = path.join(WORKTREES_DIR, 'standalone-user-repo-guard');
    fs.mkdirSync(standaloneInsideWt, { recursive: true });
    git(standaloneInsideWt, ['init', '-b', 'develop']);
    git(standaloneInsideWt, ['config', 'user.name', 'Test Bot']);
    git(standaloneInsideWt, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(standaloneInsideWt, 'precious.ts'), 'export const precious = true;\n', 'utf8');
    git(standaloneInsideWt, ['add', '.']);
    git(standaloneInsideWt, ['commit', '-m', 'unpushed precious commit']);

    const standaloneClean = await cleanupWorktree(isoRepo, standaloneInsideWt, undefined, false, {
      force: true,
    });
    assert.equal(standaloneClean.removed, false);
    assert.equal(standaloneClean.reason, 'not_linked_worktree');
    assert.equal(fs.existsSync(path.join(standaloneInsideWt, 'precious.ts')), true);

    // prepareDirectWorkspace must reject detached HEAD in writable execute mode
    const headSha = git(isoRepo, ['rev-parse', 'HEAD']);
    git(isoRepo, ['checkout', '--detach', headSha]);
    await assert.rejects(
      () => prepareDirectWorkspace(fakeRepo, 'execute', 'develop', true),
      /游离 HEAD/
    );
    git(isoRepo, ['checkout', 'develop']);
  } finally {
    if (wtPath) await cleanupWorktree(isoRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    if (standaloneInsideWt) fs.rmSync(standaloneInsideWt, { recursive: true, force: true });
    fs.rmSync(isoRepo, { recursive: true, force: true });
  }
});

test('revertWorktreeFile refuses to delete gitignored files and ignores unrelated oldPath', async () => {
  const isoRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-revert-guard-'));
  try {
    git(isoRepo, ['init', '-b', 'develop']);
    git(isoRepo, ['config', 'user.name', 'Test Bot']);
    git(isoRepo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(isoRepo, '.gitignore'), '.env.local\n', 'utf8');
    fs.writeFileSync(path.join(isoRepo, 'keep.ts'), 'export const keep = 1;\n', 'utf8');
    git(isoRepo, ['add', '.']);
    git(isoRepo, ['commit', '-m', 'init']);

    // Gitignored local secret file MUST NOT be deleted by revertWorktreeFile
    fs.writeFileSync(path.join(isoRepo, '.env.local'), 'SECRET=123\n', 'utf8');
    await assert.rejects(
      () => revertWorktreeFile(isoRepo, '.env.local'),
      /未跟踪变更列表|\.gitignore|拒绝/
    );
    assert.equal(fs.existsSync(path.join(isoRepo, '.env.local')), true, '.env.local must remain intact');

    // Unrelated oldPath passed while reverting an untracked file must NOT clobber edits in keep.ts
    fs.writeFileSync(path.join(isoRepo, 'keep.ts'), 'export const keep = 2;\n', 'utf8');
    fs.writeFileSync(path.join(isoRepo, 'temp-untracked.ts'), 'export const tmp = 1;\n', 'utf8');
    await revertWorktreeFile(isoRepo, 'temp-untracked.ts', 'keep.ts');
    assert.equal(fs.existsSync(path.join(isoRepo, 'temp-untracked.ts')), false);
    assert.equal(
      fs.readFileSync(path.join(isoRepo, 'keep.ts'), 'utf8'),
      'export const keep = 2;\n',
      'unrelated oldPath must NOT be reverted'
    );

    // Staged rename `keep.ts -> renamed.ts` followed by creating a brand-new `keep.ts` on disk:
    // reverting `renamed.ts` must REFUSE so neither the new `keep.ts` nor `renamed.ts` is lost!
    git(isoRepo, ['checkout', '--', 'keep.ts']);
    git(isoRepo, ['mv', 'keep.ts', 'renamed.ts']);
    fs.writeFileSync(path.join(isoRepo, 'keep.ts'), 'export const brandNewFile = true;\n', 'utf8');
    await assert.rejects(
      () => revertWorktreeFile(isoRepo, 'renamed.ts', 'keep.ts'),
      /已被新的本地文件占用|取消单文件撤销/
    );
    assert.equal(fs.existsSync(path.join(isoRepo, 'renamed.ts')), true);
    assert.equal(
      fs.readFileSync(path.join(isoRepo, 'keep.ts'), 'utf8'),
      'export const brandNewFile = true;\n'
    );
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    try {
      fs.rmSync(testDataRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows SQLite handle
    }
  }
});

test('getWorktreeDiff uncommitted scope isolates net working-tree changes and survives accidental commits via baseHeadOid', async () => {
  const isoRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-uncommitted-diff-'));
  try {
    git(isoRepo, ['init', '-b', 'develop']);
    git(isoRepo, ['config', 'user.name', 'Test Bot']);
    git(isoRepo, ['config', 'user.email', 'test@example.com']);
    git(isoRepo, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(isoRepo, 'base.ts'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(isoRepo, 'style.css'), '.box { gap: 4px; }\n', 'utf8');
    git(isoRepo, ['add', '.']);
    git(isoRepo, ['commit', '-m', 'init']);

    // Create feature branch and commit a big shipped feature
    git(isoRepo, ['checkout', '-b', 'ai/heavy-task']);
    fs.writeFileSync(path.join(isoRepo, 'heavy-feature.ts'), 'export const heavy = true;\n', 'utf8');
    git(isoRepo, ['add', '.']);
    git(isoRepo, ['commit', '-m', 'feat: heavy shipped work']);

    // 1. No uncommitted edits yet: full scope sees heavy-feature.ts, uncommitted scope sees 0 files!
    const fullClean = await getWorktreeDiff(isoRepo, 'develop', { scope: 'full' });
    assert.equal(fullClean.files.some((f) => f.path === 'heavy-feature.ts'), true);
    assert.equal(fullClean.uncommittedFileCount, 0);
    assert.equal(fullClean.hasUncommitted, false);

    const uncClean = await getWorktreeDiff(isoRepo, 'develop', { scope: 'uncommitted' });
    assert.equal(uncClean.files.length, 0);
    assert.equal(uncClean.uncommittedFileCount, 0);

    // 2. Staged edit reverted back to HEAD in working tree: net uncommitted change MUST be 0!
    fs.writeFileSync(path.join(isoRepo, 'style.css'), '.box { gap: 8px; }\n', 'utf8');
    git(isoRepo, ['add', 'style.css']);
    fs.writeFileSync(path.join(isoRepo, 'style.css'), '.box { gap: 4px; }\n', 'utf8');
    const netZeroFull = await getWorktreeDiff(isoRepo, 'develop', { scope: 'full' });
    assert.equal(netZeroFull.uncommittedFileCount, 0, 'net-zero staged+unstaged cancel must report 0');
    const netZeroUnc = await getWorktreeDiff(isoRepo, 'develop', { scope: 'uncommitted' });
    assert.equal(netZeroUnc.files.length, 0);
    git(isoRepo, ['reset', 'HEAD', '--', 'style.css']);

    // 3. Make a small style tweak + Chinese untracked file, freeze baseHeadOid
    const baseHeadOid = await getGitHeadOid(isoRepo);
    assert.ok(baseHeadOid.length >= 7);
    fs.writeFileSync(path.join(isoRepo, 'style.css'), '.box { gap: 12px; }\n', 'utf8');
    fs.writeFileSync(path.join(isoRepo, '样式 补充.css'), '.extra { padding: 4px; }\n', 'utf8');

    const fullWithEdit = await getWorktreeDiff(isoRepo, 'develop', { scope: 'full' });
    assert.equal(fullWithEdit.files.length, 3);
    assert.equal(fullWithEdit.uncommittedFileCount, 2);

    const uncWithEdit = await getWorktreeDiff(isoRepo, 'develop', {
      scope: 'uncommitted',
      baseHeadOid,
    });
    assert.equal(uncWithEdit.files.length, 2);
    assert.equal(uncWithEdit.files.some((f) => f.path === 'heavy-feature.ts'), false);
    assert.equal(uncWithEdit.files.some((f) => f.path === 'style.css'), true);
    assert.equal(uncWithEdit.files.some((f) => f.path === '样式 补充.css'), true);
    assert.equal(uncWithEdit.baseHeadOid, baseHeadOid);

    // 4. Even if Coder accidentally commits during round 1 fix, frozen baseHeadOid STILL tracks the changes!
    git(isoRepo, ['add', 'style.css']);
    git(isoRepo, ['commit', '-m', 'accidental coder commit']);
    assert.equal(await isGitAncestor(isoRepo, baseHeadOid, 'HEAD'), true);

    const uncAfterCommit = await getWorktreeDiff(isoRepo, 'develop', {
      scope: 'uncommitted',
      baseHeadOid,
    });
    assert.equal(uncAfterCommit.files.some((f) => f.path === 'style.css'), true, 'baseHeadOid must keep changes visible after commit');
    assert.equal(uncAfterCommit.files.some((f) => f.path === 'heavy-feature.ts'), false);

    // 5. Resetting behind baseHeadOid invalidates ancestry check
    git(isoRepo, ['reset', '--hard', 'develop']);
    assert.equal(await isGitAncestor(isoRepo, baseHeadOid, 'HEAD'), false);
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
  }
});

test('detectWorktreeProjectDeps & resolveEffectiveWorktreeDepsMode auto-isolates Vite/MF monorepos while honoring explicit modes', () => {
  const mfMonorepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-mf-detect-'));
  const plainNpmRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-npm-detect-'));
  const nonNodeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-nonnode-detect-'));
  try {
    // 1. pnpm + monorepo + Module Federation + Vite (like dashboard-client)
    fs.writeFileSync(path.join(mfMonorepo, 'package.json'), JSON.stringify({ name: 'root', private: true }), 'utf8');
    fs.writeFileSync(path.join(mfMonorepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    fs.writeFileSync(path.join(mfMonorepo, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n', 'utf8');
    fs.mkdirSync(path.join(mfMonorepo, 'apps', 'vera'), { recursive: true });
    fs.writeFileSync(
      path.join(mfMonorepo, 'apps', 'vera', 'package.json'),
      JSON.stringify({ devDependencies: { vite: '^6.0.0', '@module-federation/vite': '^1.11.0' } }),
      'utf8'
    );

    const detMf = detectWorktreeProjectDeps(mfMonorepo);
    assert.equal(detMf.hasPackageJson, true);
    assert.equal(detMf.packageManager, 'pnpm');
    assert.equal(detMf.hasLockfile, true);
    assert.equal(detMf.hasModuleFederation, true);
    assert.equal(detMf.hasViteOrBundler, true);
    assert.equal(detMf.isWorkspace, true);

    assert.equal(
      resolveEffectiveWorktreeDepsMode('auto', mfMonorepo, { hasBinary: () => true }).effectiveMode,
      'install'
    );
    assert.equal(
      resolveEffectiveWorktreeDepsMode('link', mfMonorepo, { hasBinary: () => true }).effectiveMode,
      'link'
    );
    assert.equal(
      resolveEffectiveWorktreeDepsMode('none', mfMonorepo, { hasBinary: () => true }).effectiveMode,
      'none'
    );

    // 2. Plain npm backend repo (no Vite / MF) stays fast 'link' under 'auto'
    fs.writeFileSync(
      path.join(plainNpmRepo, 'package.json'),
      JSON.stringify({ name: 'api', dependencies: { express: '^5.0.0' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(plainNpmRepo, 'package-lock.json'), '{}', 'utf8');
    assert.equal(
      resolveEffectiveWorktreeDepsMode('auto', plainNpmRepo, { hasBinary: () => true }).effectiveMode,
      'link'
    );
    assert.equal(
      resolveEffectiveWorktreeDepsMode('install', plainNpmRepo, { hasBinary: () => true }).effectiveMode,
      'install'
    );

    // 3. Non-Node repo skips install cleanly
    assert.equal(
      resolveEffectiveWorktreeDepsMode('install', nonNodeRepo, { hasBinary: () => true }).effectiveMode,
      'none'
    );
  } finally {
    fs.rmSync(mfMonorepo, { recursive: true, force: true });
    fs.rmSync(plainNpmRepo, { recursive: true, force: true });
    fs.rmSync(nonNodeRepo, { recursive: true, force: true });
  }
});

test('createTaskWorktree respects worktree_deps_mode and isolateWorktreeNodeModules safely unlinks junctions only', async () => {
  const isoRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-depsmode-'));
  const createdWorktrees = [];
  try {
    git(isoRepo, ['init', '-b', 'develop']);
    git(isoRepo, ['config', 'user.email', 'test@example.com']);
    git(isoRepo, ['config', 'user.name', 'Test User']);
    // Omit trailing slash so Git ignores both Windows NTFS junctions AND POSIX symlinks
    fs.writeFileSync(path.join(isoRepo, '.gitignore'), 'node_modules\n', 'utf8');
    fs.mkdirSync(path.join(isoRepo, 'apps', 'vera'), { recursive: true });
    fs.writeFileSync(path.join(isoRepo, 'apps', 'vera', 'index.ts'), 'export const a = 1;\n', 'utf8');
    git(isoRepo, ['add', '.']);
    git(isoRepo, ['commit', '-m', 'init']);

    // Populate main repo ignored node_modules (root + nested workspace app)
    const rootMarker = path.join(isoRepo, 'node_modules', 'pkg', 'index.js');
    const appMarker = path.join(isoRepo, 'apps', 'vera', 'node_modules', 'mf', 'index.js');
    fs.mkdirSync(path.dirname(rootMarker), { recursive: true });
    fs.mkdirSync(path.dirname(appMarker), { recursive: true });
    fs.writeFileSync(rootMarker, 'module.exports = "root";\n', 'utf8');
    fs.writeFileSync(appMarker, 'module.exports = "vera";\n', 'utf8');

    const baseRepo = {
      id: 'repo-deps-test',
      name: 'deps-test',
      local_path: isoRepo,
      base_branch: 'develop',
      branch_prefix: 'ai/',
      check_command: '',
      codeup_repo_id: '',
      extra_rules: '',
      created_at: Date.now(),
    };

    // 1. mode='none' must NOT create node_modules junctions
    const wtNone = await createTaskWorktree(
      { ...baseRepo, worktree_deps_mode: 'none' },
      'DEPS-1',
      'run-deps-none-1'
    );
    createdWorktrees.push(wtNone.worktreePath);
    assert.equal(fs.existsSync(path.join(wtNone.worktreePath, 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(wtNone.worktreePath, 'apps', 'vera', 'node_modules')), false);

    // 2. mode='link' creates junctions, detected by getWorktreeDiff.hasLinkedNodeModules,
    //    and isolateWorktreeNodeModules safely unlinks ONLY junctions without touching main repo!
    const wtLink = await createTaskWorktree(
      { ...baseRepo, worktree_deps_mode: 'link' },
      'DEPS-2',
      'run-deps-link-2'
    );
    createdWorktrees.push(wtLink.worktreePath);
    const linkedBefore = findLinkedNodeModulesInWorktree(wtLink.worktreePath);
    assert.deepEqual(linkedBefore, ['node_modules', 'apps/vera/node_modules']);
    const diffBefore = await getWorktreeDiff(wtLink.worktreePath, 'develop');
    assert.equal(diffBefore.hasLinkedNodeModules, true);

    const isoRes = await isolateWorktreeNodeModules(wtLink.worktreePath, isoRepo, { skipInstall: true });
    assert.deepEqual(isoRes.unlinkedPaths, ['node_modules', 'apps/vera/node_modules']);
    assert.deepEqual(findLinkedNodeModulesInWorktree(wtLink.worktreePath), []);
    const diffAfter = await getWorktreeDiff(wtLink.worktreePath, 'develop');
    assert.equal(diffAfter.hasLinkedNodeModules, false);

    // Main repo node_modules MUST remain completely untouched!
    assert.equal(fs.readFileSync(rootMarker, 'utf8'), 'module.exports = "root";\n');
    assert.equal(fs.readFileSync(appMarker, 'utf8'), 'module.exports = "vera";\n');

    // 3. Hard guardrail: isolateWorktreeNodeModules must refuse main repo path
    await assert.rejects(
      () => isolateWorktreeNodeModules(isoRepo, isoRepo, { skipInstall: true }),
      /硬护栏拦截/
    );
  } finally {
    for (const wtPath of createdWorktrees) {
      await cleanupWorktree(isoRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    }
    fs.rmSync(isoRepo, { recursive: true, force: true });
  }
});

test('commitAndPushWorktree gracefully handles linked-worktree .git/COMMIT_EDITMSG hook bug without bypassing pre-commit', async () => {
  assert.equal(
    isWorktreeCommitEditMsgHookError(
      "Error: ENOENT: no such file or directory, open 'D:\\wt\\.git\\COMMIT_EDITMSG'"
    ),
    true
  );
  assert.equal(
    isWorktreeCommitEditMsgHookError('cat: .git/COMMIT_EDITMSG: Not a directory'),
    true
  );
  assert.equal(isWorktreeCommitEditMsgHookError('eslint error in src/a.ts'), false);
  assert.equal(isValidConventionalCommitMessage('fix(FGWH-1360): jump to field'), true);
  assert.equal(isValidConventionalCommitMessage('bad commit message'), false);

  const isoRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-hook-wt-'));
  let wtPath = '';
  try {
    git(isoRepo, ['init', '-b', 'develop']);
    git(isoRepo, ['config', 'user.email', 'test@example.com']);
    git(isoRepo, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(isoRepo, 'index.ts'), 'export const v = 1;\n', 'utf8');
    git(isoRepo, ['add', '.']);
    git(isoRepo, ['commit', '-m', 'chore: init']);

    // Install a Soybean-style broken commit-msg hook that reads `<toplevel>/.git/COMMIT_EDITMSG`
    const hooksDir = path.join(isoRepo, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const commitMsgHook = path.join(hooksDir, 'commit-msg');
    fs.writeFileSync(
      commitMsgHook,
      `#!/bin/sh\necho "Error: ENOENT: no such file or directory, open '$(pwd)/.git/COMMIT_EDITMSG'" >&2\nexit 1\n`,
      { encoding: 'utf8', mode: 0o755 }
    );

    const wt = await createTaskWorktree(
      {
        id: 'repo-hook-wt',
        name: 'hook-wt',
        local_path: isoRepo,
        base_branch: 'develop',
        branch_prefix: 'ai/',
        check_command: '',
        codeup_repo_id: '',
        extra_rules: '',
        worktree_deps_mode: 'none',
        created_at: Date.now(),
      },
      'HOOK-1',
      'run-hook-wt-1'
    );
    wtPath = wt.worktreePath;

    fs.writeFileSync(path.join(wtPath, 'index.ts'), 'export const v = 2;\n', 'utf8');

    // 1. Invalid commit message must STILL be rejected
    await assert.rejects(
      () => commitAndPushWorktree(wtPath, wt.branchName, 'invalid message without prefix', false),
      /Conventional Commits/
    );

    // 2. Valid Conventional Commit message succeeds cleanly with compatibility note
    const okRes = await commitAndPushWorktree(
      wtPath,
      wt.branchName,
      'fix(FGWH-1360): auto jump to query field',
      false
    );
    assert.equal(okRes.committed, true);
    assert.ok(okRes.output.includes('[Worktree 兼容]'));
    assert.equal(git(wtPath, ['log', '-1', '--pretty=%s']), 'fix(FGWH-1360): auto jump to query field');

    // 3. If pre-commit itself fails, it must NEVER bypass hooks
    const preCommitHook = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(
      preCommitHook,
      '#!/bin/sh\necho "eslint failed: unused var" >&2\nexit 1\n',
      { encoding: 'utf8', mode: 0o755 }
    );
    fs.writeFileSync(path.join(wtPath, 'index.ts'), 'export const v = 3;\n', 'utf8');
    await assert.rejects(
      () => commitAndPushWorktree(wtPath, wt.branchName, 'fix(FGWH-1360): should fail pre-commit', false),
      /eslint failed/
    );
  } finally {
    if (wtPath) {
      await cleanupWorktree(isoRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    }
    fs.rmSync(isoRepo, { recursive: true, force: true });
  }
});

test('commitAndPushWorktree auto-rebases behind remote branch without merge commit and aborts cleanly on conflict', async () => {
  const bareOrigin = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-push-origin-'));
  const devA = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-push-deva-'));
  const devB = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-push-devb-'));
  try {
    git(bareOrigin, ['init', '--bare', '-b', 'develop']);

    // Initial seed on develop
    git(devA, ['init', '-b', 'develop']);
    git(devA, ['config', 'user.email', 'a@example.com']);
    git(devA, ['config', 'user.name', 'Dev A']);
    git(devA, ['remote', 'add', 'origin', bareOrigin]);
    fs.writeFileSync(path.join(devA, 'shared.txt'), 'line1\n', 'utf8');
    fs.writeFileSync(path.join(devA, 'mine.txt'), 'mine-v1\n', 'utf8');
    git(devA, ['add', '.']);
    git(devA, ['commit', '-m', 'chore: initial']);
    git(devA, ['push', '-u', 'origin', 'develop']);

    // Colleague (devB) clones develop and pushes a non-conflicting commit
    git(devB, ['clone', '-b', 'develop', bareOrigin, '.']);
    git(devB, ['config', 'user.email', 'b@example.com']);
    git(devB, ['config', 'user.name', 'Dev B']);
    fs.writeFileSync(path.join(devB, 'colleague.txt'), 'from colleague\n', 'utf8');
    git(devB, ['add', '.']);
    git(devB, ['commit', '-m', 'feat: colleague work']);
    git(devB, ['push', 'origin', 'develop']);

    // 1. Dev A edits mine.txt while behind origin/develop -> commitAndPushWorktree auto-rebases & pushes linearly
    fs.writeFileSync(path.join(devA, 'mine.txt'), 'mine-v2\n', 'utf8');
    const pushRes = await commitAndPushWorktree(devA, 'develop', 'fix: my local change', true);
    assert.equal(pushRes.committed, true);
    assert.equal(pushRes.pushed, true);
    assert.ok(pushRes.output.includes('rebase'));
    assert.equal(git(devA, ['rev-list', '--merges', '--count', 'HEAD']), '0', 'must stay linear with zero merge commits');
    assert.equal(fs.readFileSync(path.join(devA, 'colleague.txt'), 'utf8'), 'from colleague\n');
    assert.equal(git(devA, ['rev-parse', 'HEAD']), git(bareOrigin, ['rev-parse', 'refs/heads/develop']));

    // 2. Now colleague edits shared.txt and pushes; Dev A edits the same line -> must abort rebase cleanly and keep local commit!
    git(devB, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(devB, 'shared.txt'), 'colleague-conflict-line\n', 'utf8');
    git(devB, ['add', '.']);
    git(devB, ['commit', '-m', 'fix: colleague shared']);
    git(devB, ['push', 'origin', 'develop']);

    fs.writeFileSync(path.join(devA, 'shared.txt'), 'my-conflict-line\n', 'utf8');
    await assert.rejects(
      () => commitAndPushWorktree(devA, 'develop', 'fix: my conflicting change', true),
      /代码冲突.*已自动取消 rebase/
    );
    // Working tree must NOT be left in mid-rebase state and local commit must still exist intact!
    assert.equal(git(devA, ['status', '--porcelain']), '');
    assert.equal(git(devA, ['rev-parse', '--abbrev-ref', 'HEAD']), 'develop');
    assert.equal(git(devA, ['log', '-1', '--pretty=%s']), 'fix: my conflicting change');
    assert.equal(fs.readFileSync(path.join(devA, 'shared.txt'), 'utf8'), 'my-conflict-line\n');
  } finally {
    fs.rmSync(bareOrigin, { recursive: true, force: true });
    fs.rmSync(devA, { recursive: true, force: true });
    fs.rmSync(devB, { recursive: true, force: true });
  }
});

test('commitAndPushWorktree blocks unresolved merge conflicts and isolateWorktreeNodeModules preserves links when root package.json is absent', async () => {
  // 1. Unresolved merge conflict must be rejected BEFORE `git add -A` can mark it resolved
  const confRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-unmerged-'));
  try {
    git(confRepo, ['init', '-b', 'develop']);
    git(confRepo, ['config', 'user.email', 'test@example.com']);
    git(confRepo, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(confRepo, 'app.ts'), 'export const x = 1;\n', 'utf8');
    git(confRepo, ['add', '.']);
    git(confRepo, ['commit', '-m', 'chore: base']);

    git(confRepo, ['checkout', '-b', 'feat-other']);
    fs.writeFileSync(path.join(confRepo, 'app.ts'), 'export const x = 2;\n', 'utf8');
    git(confRepo, ['add', '.']);
    git(confRepo, ['commit', '-m', 'feat: other']);

    git(confRepo, ['checkout', 'develop']);
    fs.writeFileSync(path.join(confRepo, 'app.ts'), 'export const x = 3;\n', 'utf8');
    git(confRepo, ['add', '.']);
    git(confRepo, ['commit', '-m', 'feat: develop']);

    // Create a genuine unmerged conflict in develop
    assert.throws(() => git(confRepo, ['merge', 'feat-other']));
    assert.ok(git(confRepo, ['ls-files', '-u']).includes('app.ts'));

    await assert.rejects(
      () => commitAndPushWorktree(confRepo, 'develop', 'fix: try committing conflict', false),
      /尚未解决的 Git 合并冲突.*app\.ts/
    );
    // Index MUST still show app.ts as unmerged (never auto-staged by `git add -A`)
    assert.ok(git(confRepo, ['ls-files', '-u']).includes('app.ts'));
  } finally {
    fs.rmSync(confRepo, { recursive: true, force: true });
  }

  // 2. isolateWorktreeNodeModules (skipInstall=false) must NOT unlink web/node_modules when root has no package.json
  const subRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-subweb-'));
  let wtPath = '';
  try {
    git(subRepo, ['init', '-b', 'develop']);
    git(subRepo, ['config', 'user.email', 'test@example.com']);
    git(subRepo, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(subRepo, '.gitignore'), 'node_modules\n', 'utf8');
    fs.mkdirSync(path.join(subRepo, 'web'), { recursive: true });
    fs.writeFileSync(path.join(subRepo, 'web', 'package.json'), '{"name":"subweb"}\n', 'utf8');
    git(subRepo, ['add', '.']);
    git(subRepo, ['commit', '-m', 'chore: init subweb']);

    fs.mkdirSync(path.join(subRepo, 'web', 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(subRepo, 'web', 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n', 'utf8');

    const wt = await createTaskWorktree(
      {
        id: 'repo-subweb',
        name: 'subweb',
        local_path: subRepo,
        base_branch: 'develop',
        branch_prefix: 'ai/',
        check_command: '',
        codeup_repo_id: '',
        extra_rules: '',
        worktree_deps_mode: 'link',
        created_at: Date.now(),
      },
      'SUB-1',
      'run-subweb-1'
    );
    wtPath = wt.worktreePath;
    assert.deepEqual(findLinkedNodeModulesInWorktree(wtPath), ['web/node_modules']);

    await assert.rejects(
      () => isolateWorktreeNodeModules(wtPath, subRepo),
      /根目录未检测到 package\.json.*web\/node_modules/
    );
    // Existing working web/node_modules junction must still be preserved!
    assert.deepEqual(findLinkedNodeModulesInWorktree(wtPath), ['web/node_modules']);
  } finally {
    if (wtPath) {
      await cleanupWorktree(subRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    }
    fs.rmSync(subRepo, { recursive: true, force: true });
  }
});

test('mergeBranchesLocal auto-rebases exclusive worktree branches for FF merge and aborts cleanly on conflict', async () => {
  const bareOrigin = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-ff-origin-'));
  const mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-ff-main-'));
  const peerRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-ff-peer-'));
  let wtPath1 = '';
  let wtPath2 = '';
  try {
    git(bareOrigin, ['init', '--bare']);
    git(mainRepo, ['init']);
    git(mainRepo, ['config', 'user.email', 'dev@example.com']);
    git(mainRepo, ['config', 'user.name', 'Dev']);
    git(mainRepo, ['checkout', '-b', 'develop']);
    fs.writeFileSync(path.join(mainRepo, 'shared.txt'), 'line1\n', 'utf8');
    git(mainRepo, ['add', '.']);
    git(mainRepo, ['commit', '-m', 'chore: init']);
    git(mainRepo, ['remote', 'add', 'origin', bareOrigin]);
    git(mainRepo, ['push', '-u', 'origin', 'develop']);

    git(peerRepo, ['clone', bareOrigin, '.']);
    git(peerRepo, ['config', 'user.email', 'peer@example.com']);
    git(peerRepo, ['config', 'user.name', 'Peer']);
    git(peerRepo, ['checkout', 'develop']);

    const repoConfig = {
      id: 'repo-ff-test',
      name: 'ff-test',
      local_path: mainRepo,
      base_branch: 'develop',
      branch_prefix: 'ai/',
      check_command: '',
      codeup_repo_id: '',
      extra_rules: '',
      worktree_deps_mode: 'none',
      created_at: Date.now(),
    };

    // 1. Clean divergence: teammate pushes teammate.txt to origin/develop while worktree commits feature.txt
    const wt1 = await createTaskWorktree(repoConfig, 'FF-1', 'run-ff-1');
    wtPath1 = wt1.worktreePath;
    fs.writeFileSync(path.join(wtPath1, 'feature.txt'), 'my feature\n', 'utf8');
    await commitAndPushWorktree(wtPath1, wt1.branchName, 'feat(ff): add feature', false);

    fs.writeFileSync(path.join(peerRepo, 'teammate.txt'), 'from peer\n', 'utf8');
    git(peerRepo, ['add', '.']);
    git(peerRepo, ['commit', '-m', 'feat(peer): add teammate file']);
    git(peerRepo, ['push', 'origin', 'develop']);

    const mergeRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt1.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath1,
    });
    assert.equal(mergeRes.pushed, true);
    assert.match(mergeRes.output, /rebase 到最新 develop/);
    // Zero merge commits on develop — pure linear Fast-Forward history!
    const mergeCommits = Number(git(mainRepo, ['rev-list', '--merges', '--count', 'develop']));
    assert.equal(mergeCommits, 0);
    assert.equal(git(mainRepo, ['rev-parse', 'develop']), git(mainRepo, ['rev-parse', 'origin/develop']));
    assert.equal(git(mainRepo, ['rev-parse', wt1.branchName]), git(mainRepo, ['rev-parse', 'develop']));

    // 2. Conflicting divergence: both modify shared.txt -> rebase --abort preserves worktree commit cleanly
    const wt2 = await createTaskWorktree(repoConfig, 'FF-2', 'run-ff-2');
    wtPath2 = wt2.worktreePath;
    fs.writeFileSync(path.join(wtPath2, 'shared.txt'), 'mine\n', 'utf8');
    await commitAndPushWorktree(wtPath2, wt2.branchName, 'fix(ff): edit shared locally', false);
    const origWt2Sha = git(wtPath2, ['rev-parse', 'HEAD']);

    git(peerRepo, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'shared.txt'), 'theirs\n', 'utf8');
    git(peerRepo, ['add', '.']);
    git(peerRepo, ['commit', '-m', 'fix(peer): edit shared remotely']);
    git(peerRepo, ['push', 'origin', 'develop']);

    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt2.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtPath2,
        }),
      /变基（rebase）到最新 develop 时存在代码冲突.*已自动回滚 rebase --abort/
    );
    // Worktree HEAD & working tree must be cleanly restored to original commit
    assert.equal(git(wtPath2, ['rev-parse', 'HEAD']), origWt2Sha);
    assert.equal(git(wtPath2, ['status', '--porcelain']), '');
    assert.equal(git(mainRepo, ['status', '--porcelain']), '');
  } finally {
    if (wtPath1) {
      await cleanupWorktree(mainRepo, wtPath1, undefined, false, { force: true }).catch(() => {});
    }
    if (wtPath2) {
      await cleanupWorktree(mainRepo, wtPath2, undefined, false, { force: true }).catch(() => {});
    }
    fs.rmSync(bareOrigin, { recursive: true, force: true });
    fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(peerRepo, { recursive: true, force: true });
  }
});

test('parseLocalFileHref and resolveAllowedRunLocalFile safely resolve run images & code files while blocking traversal and unsafe formats', () => {
  assert.deepEqual(parseLocalFileHref('file:///D:/code/app/a.vue#L12-L34'), {
    filePath: 'D:/code/app/a.vue',
    line: 12,
    col: undefined,
  });
  assert.deepEqual(parseLocalFileHref('file:///d%3A/code/v2-dark-top.png'), {
    filePath: 'd:/code/v2-dark-top.png',
    line: undefined,
    col: undefined,
  });
  assert.deepEqual(parseLocalFileHref('src/demo.ts:42:7'), {
    filePath: 'src/demo.ts',
    line: 42,
    col: 7,
  });
  assert.equal(parseLocalFileHref('https://example.com/a.png'), null);
  assert.equal(parseLocalFileHref('javascript:alert(1)'), null);

  const fakeWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-local-img-wt-'));
  const outsideDir = fs.mkdtempSync(path.join(testDataRoot, 'outside-dir-'));
  try {
    const wtImg = path.join(fakeWorktree, 'v2-dark-top.png');
    const wtSvg = path.join(fakeWorktree, 'evil.svg');
    const wtCode = path.join(fakeWorktree, 'src', 'panel.vue');
    const outsideImg = path.join(outsideDir, 'secret.png');
    fs.mkdirSync(path.dirname(wtCode), { recursive: true });
    fs.writeFileSync(wtImg, Buffer.from('fake-png'));
    fs.writeFileSync(wtSvg, '<svg onload="alert(1)"/>', 'utf8');
    fs.writeFileSync(wtCode, '<template/>', 'utf8');
    fs.writeFileSync(outsideImg, Buffer.from('outside'));

    // Relative & file:/// image inside worktree resolves cleanly
    const resRelImg = resolveAllowedRunLocalFile({
      runId: 'run-local-1',
      worktreePath: fakeWorktree,
      rawHref: 'v2-dark-top.png',
      kind: 'image',
    });
    assert.equal(resRelImg.ok, true);
    if (resRelImg.ok) {
      assert.equal(resRelImg.file.mimeType, 'image/png');
      assert.equal(resRelImg.file.filePath, fs.realpathSync(wtImg));
    }

    const fileUrl = `file:///${wtImg.replace(/\\/g, '/').replace(/^\/+/, '')}`;
    const resUrlImg = resolveAllowedRunLocalFile({
      runId: 'run-local-1',
      worktreePath: fakeWorktree,
      rawHref: fileUrl,
      kind: 'image',
    });
    assert.equal(resUrlImg.ok, true);

    // SVG must be rejected by raster image whitelist
    const resSvg = resolveAllowedRunLocalFile({
      runId: 'run-local-1',
      worktreePath: fakeWorktree,
      rawHref: wtSvg,
      kind: 'image',
    });
    assert.equal(resSvg.ok, false);
    if (!resSvg.ok) assert.equal(resSvg.status, 400);

    // Code file with #L12 resolves with line number
    const resCode = resolveAllowedRunLocalFile({
      runId: 'run-local-1',
      worktreePath: fakeWorktree,
      rawHref: 'src/panel.vue#L12',
      kind: 'code',
    });
    assert.equal(resCode.ok, true);
    if (resCode.ok) {
      assert.equal(resCode.file.line, 12);
      assert.equal(resCode.file.filePath, fs.realpathSync(wtCode));
    }

    // Outside directory (note: testDataRoot is inside os.tmpdir() in test setup, so test home-unrelated root check via non-existent or non-temp path)
    const winSysFile = process.platform === 'win32'
      ? path.join(process.env.WINDIR || 'C:\\Windows', 'win.ini')
      : '/etc/hosts';
    if (fs.existsSync(winSysFile)) {
      const resOutsideCode = resolveAllowedRunLocalFile({
        runId: 'run-local-1',
        worktreePath: fakeWorktree,
        rawHref: winSysFile,
        kind: 'code',
      });
      assert.equal(resOutsideCode.ok, false);
      if (!resOutsideCode.ok) assert.equal(resOutsideCode.status, 403);
    }
  } finally {
    fs.rmSync(fakeWorktree, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('runGit enables core.longpaths=true on Windows so worktree remove cleans >260-char pnpm paths', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-longpath-wt-'));
  const repo = path.join(base, 'repo');
  const wt = path.join(base, 'wt-fgwh-longpath-test');
  const toFsPath = (p) => (process.platform === 'win32' ? `\\\\?\\${path.resolve(p)}` : p);
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Test Bot']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'index.ts'), 'export const ok = true;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    const addRes = await runGit(repo, ['worktree', 'add', '-b', 'ai/longpath-check', wt]);
    assert.equal(addRes.exitCode, 0, addRes.stderr);

    const deepDir = path.join(
      wt,
      'node_modules',
      '.pnpm',
      '@typescript-eslint+eslint-plugin@8.12.0_typescript@5.8.0_222cc530b9588dcd96b43d6f19f04d08',
      'node_modules',
      '@typescript-eslint',
      'eslint-plugin',
      'dist',
      'rules',
      'prefer-optional-chain-utils',
      'nested-long-segment-verification'
    );
    fs.mkdirSync(toFsPath(deepDir), { recursive: true });
    const deepFile = path.join(deepDir, 'PreferOptionalChainOptions.d.ts.map');
    fs.writeFileSync(toFsPath(deepFile), '{}', 'utf8');
    assert.ok(deepFile.length > 260, `expected >260 char path, got ${deepFile.length}`);

    const rmRes = await runGit(repo, ['worktree', 'remove', '--force', wt], 30_000);
    assert.equal(rmRes.exitCode, 0, rmRes.stderr);
    assert.equal(fs.existsSync(wt), false, 'worktree with >260-char nested files must be fully removed');
  } finally {
    fs.rmSync(toFsPath(base), { recursive: true, force: true });
  }
});

function gitRaw(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initOriginAndMain(prefix = 'codeup-merge-wt-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const bareOrigin = path.join(base, 'origin.git');
  const mainRepo = path.join(base, 'main');
  fs.mkdirSync(bareOrigin, { recursive: true });
  fs.mkdirSync(mainRepo, { recursive: true });
  git(bareOrigin, ['init', '--bare', '-b', 'develop']);
  git(mainRepo, ['init', '-b', 'develop']);
  git(mainRepo, ['config', 'user.name', 'Test Bot']);
  git(mainRepo, ['config', 'user.email', 'test@example.com']);
  git(mainRepo, ['config', 'core.autocrlf', 'false']);
  git(mainRepo, ['remote', 'add', 'origin', bareOrigin]);
  fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'v1\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'shared.txt'), 'line1\nline2\n', 'utf8');
  git(mainRepo, ['add', '.']);
  git(mainRepo, ['commit', '-m', 'chore: init develop']);
  git(mainRepo, ['push', '-u', 'origin', 'develop']);
  return { base, bareOrigin, mainRepo };
}

function makeRepoConfig(id, localPath) {
  return {
    id,
    name: id,
    local_path: localPath,
    base_branch: 'develop',
    branch_prefix: 'ai/',
    check_command: '',
    codeup_repo_id: '',
    extra_rules: '',
    worktree_deps_mode: 'none',
    created_at: Date.now(),
  };
}

function snapshotMergeWorktreeEntries() {
  if (!fs.existsSync(MERGE_WORKTREES_DIR)) return [];
  return fs.readdirSync(MERGE_WORKTREES_DIR).sort();
}

test('inspectGitWorkspaceStatus distinguishes error vs dirty, preserves XY/renames/spaces/Unicode, and truncates', async () => {
  const missing = await inspectGitWorkspaceStatus(path.join(os.tmpdir(), 'definitely-missing-dir-99999'));
  assert.equal(missing.state, 'error');

  const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-nongit-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-status-repo-'));
  try {
    const ngRes = await inspectGitWorkspaceStatus(nonGit);
    assert.equal(ngRes.state, 'error');

    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Test Bot']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repo, 'old name.txt'), 'hello\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 't1\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    const clean = await inspectGitWorkspaceStatus(repo, 10);
    assert.equal(clean.state, 'clean');
    assert.equal(clean.totalFiles, 0);

    git(repo, ['mv', 'old name.txt', 'new 名字.txt']);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 't2\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'untracked with space.txt'), 'u\n', 'utf8');
    fs.writeFileSync(path.join(repo, '中文未跟踪.md'), 'cn\n', 'utf8');

    const full = await inspectGitWorkspaceStatus(repo, 10);
    assert.equal(full.state, 'dirty');
    assert.equal(full.totalFiles, 4);
    const byPath = new Map(full.files.map((f) => [f.path, f]));
    assert.deepEqual(byPath.get('new 名字.txt'), {
      status: 'R ',
      path: 'new 名字.txt',
      oldPath: 'old name.txt',
    });
    assert.equal(byPath.get('tracked.txt')?.status, ' M');
    assert.equal(byPath.get('untracked with space.txt')?.status, '??');
    assert.equal(byPath.get('中文未跟踪.md')?.status, '??');

    const truncated = await inspectGitWorkspaceStatus(repo, 2);
    assert.equal(truncated.state, 'dirty');
    assert.equal(truncated.totalFiles, 4);
    assert.equal(truncated.files.length, 2);
  } finally {
    fs.rmSync(nonGit, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('parseWorktreeListPorcelainZ parses main, linked, detached, locked, prunable, and spaces verbatim', () => {
  const sample = [
    'worktree D:/repo/main with space',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/develop',
    '',
    'worktree D:/repo/wt-detached',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    'locked reason with space',
    '',
    'worktree D:/repo/wt-gone',
    'HEAD 3333333333333333333333333333333333333333',
    'branch refs/heads/ai/gone',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\0') + '\0';
  const list = parseWorktreeListPorcelainZ(sample);
  assert.equal(list.length, 3);
  assert.equal(list[0].isMain, true);
  assert.equal(list[0].path, 'D:/repo/main with space');
  assert.equal(list[0].branchName, 'develop');
  assert.equal(list[1].isMain, false);
  assert.equal(list[1].detached, true);
  assert.equal(list[1].locked, true);
  assert.equal(list[1].lockReason, 'reason with space');
  assert.equal(list[2].prunable, true);
});

test('mergeBranchesLocal merges via temporary-worktree when main repo is dirty on an unrelated branch (byte-identical preservation)', async () => {
  const { base, bareOrigin, mainRepo } = initOriginAndMain();
  let wtPath = '';
  const beforeEntries = snapshotMergeWorktreeEntries();
  try {
    const wt = await createTaskWorktree(makeRepoConfig('repo-dirty-main', mainRepo), 'DM-1', 'run-dm-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'feat.ts'), 'export const ok = 1;\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: isolated task commit', false);
    const expectedSha = git(wtPath, ['rev-parse', 'HEAD']);

    // Switch main repo to an unrelated branch with staged, unstaged, and untracked files (spaces + Unicode)
    git(mainRepo, ['checkout', '-b', 'feat/other-wip']);
    fs.writeFileSync(path.join(mainRepo, 'staged.txt'), 'staged content\n', 'utf8');
    git(mainRepo, ['add', 'staged.txt']);
    fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'v1-dirty-wip\r\n', 'utf8');
    const untrackedFile = path.join(mainRepo, '草稿 notes.txt');
    fs.writeFileSync(untrackedFile, 'keep me intact\0bin', 'binary');

    const headBefore = git(mainRepo, ['rev-parse', 'HEAD']);
    const symBefore = git(mainRepo, ['symbolic-ref', 'HEAD']);
    const diffBefore = gitRaw(mainRepo, ['diff', '--binary']);
    const cachedBefore = gitRaw(mainRepo, ['diff', '--cached', '--binary']);
    const statusBefore = gitRaw(mainRepo, ['status', '--porcelain=v1', '-z']);
    const untrackedBefore = fs.readFileSync(untrackedFile);

    const res = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
      expectedRunId: 'run-dm-1',
    });

    assert.equal(res.strategy, 'temporary-worktree');
    assert.equal(res.localMerged, true);
    assert.equal(res.pushed, true);
    assert.equal(res.pushStatus, 'succeeded');
    assert.equal(git(mainRepo, ['rev-parse', 'refs/heads/develop']), expectedSha);
    assert.equal(git(bareOrigin, ['rev-parse', 'refs/heads/develop']), expectedSha);

    // Main repo must remain 100% untouched byte-for-byte
    assert.equal(git(mainRepo, ['rev-parse', 'HEAD']), headBefore);
    assert.equal(git(mainRepo, ['symbolic-ref', 'HEAD']), symBefore);
    assert.deepEqual(gitRaw(mainRepo, ['diff', '--binary']), diffBefore);
    assert.deepEqual(gitRaw(mainRepo, ['diff', '--cached', '--binary']), cachedBefore);
    assert.deepEqual(gitRaw(mainRepo, ['status', '--porcelain=v1', '-z']), statusBefore);
    assert.deepEqual(fs.readFileSync(untrackedFile), untrackedBefore);

    // Temporary merge worktree must be fully cleaned up
    assert.deepEqual(snapshotMergeWorktreeEntries(), beforeEntries);
  } finally {
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});
test('mergeBranchesLocal merges via temporary-worktree when main repo is in detached HEAD', async () => {
  const { base, mainRepo } = initOriginAndMain();
  let wtPath = '';
  try {
    const wt = await createTaskWorktree(makeRepoConfig('repo-detached', mainRepo), 'DT-1', 'run-dt-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'd.txt'), 'detached ok\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: detached test', false);
    const featSha = git(wtPath, ['rev-parse', 'HEAD']);

    const initSha = git(mainRepo, ['rev-parse', 'HEAD']);
    git(mainRepo, ['checkout', '--detach', initSha]);

    const res = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
    });
    assert.equal(res.strategy, 'temporary-worktree');
    assert.equal(git(mainRepo, ['rev-parse', 'HEAD']), initSha);
    assert.throws(() => git(mainRepo, ['symbolic-ref', '-q', 'HEAD']), 'main repo must remain detached');
    assert.equal(git(mainRepo, ['rev-parse', 'develop']), featSha);
  } finally {
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});
test('mergeBranchesLocal handles target held by dirty main repo, clean main repo, external worktree, and rebasing detached worktree', async () => {
  const { base, bareOrigin, mainRepo } = initOriginAndMain();
  const extWt = path.join(base, 'external-wt');
  let wtPath = '';
  try {
    const wt = await createTaskWorktree(makeRepoConfig('repo-holders', mainRepo), 'HL-1', 'run-hl-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'h1.txt'), 'one\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: h1', false);

    // 1. Main repo holding dirty develop -> rejected with exact path, dirty file, and no-recommit hint
    const dirtyName = 'uncommitted-local.txt';
    fs.writeFileSync(path.join(mainRepo, dirtyName), 'wip\n', 'utf8');
    const devBefore = git(mainRepo, ['rev-parse', 'develop']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtPath,
        }),
      (err) => {
        assert.equal(err.status, 409);
        assert.match(err.message, /uncommitted-local\.txt/);
        assert.match(err.message, /无需重复 Commit/);
        assert.ok(err.message.toLowerCase().includes(path.basename(mainRepo).toLowerCase()));
        return true;
      }
    );
    assert.equal(git(mainRepo, ['rev-parse', 'develop']), devBefore);
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), devBefore);

    // 2. Clean main repo holding develop -> merges in place (existing-worktree)
    fs.unlinkSync(path.join(mainRepo, dirtyName));
    const inPlace = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
    });
    assert.equal(inPlace.strategy, 'existing-worktree');
    assert.equal(inPlace.pushed, true);
    assert.equal(fs.readFileSync(path.join(mainRepo, 'h1.txt'), 'utf8'), 'one\n');
    assert.equal(git(mainRepo, ['status', '--porcelain']), '');

    // 3. External manually-created worktree holding develop (even clean) -> rejected
    fs.writeFileSync(path.join(wtPath, 'h2.txt'), 'two\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: h2', false);
    git(mainRepo, ['checkout', '-b', 'feat/temp-move']);
    git(mainRepo, ['worktree', 'add', extWt, 'develop']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: false,
          sourceWorktreePath: wtPath,
        }),
      (err) => {
        assert.equal(err.status, 409);
        assert.match(err.message, /外部 Worktree/);
        assert.ok(err.message.toLowerCase().includes('external-wt'));
        return true;
      }
    );

    // 4. Detached external worktree mid-rebase of develop -> rejected
    git(extWt, ['checkout', '--detach']);
    const extGitDir = git(extWt, ['rev-parse', '--git-dir']);
    const rebaseMergeDir = path.join(extGitDir, 'rebase-merge');
    fs.mkdirSync(rebaseMergeDir, { recursive: true });
    fs.writeFileSync(path.join(rebaseMergeDir, 'head-name'), 'refs/heads/develop\n', 'utf8');
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: false,
          sourceWorktreePath: wtPath,
        }),
      /正在以下目录执行 rebase/
    );
    fs.rmSync(rebaseMergeDir, { recursive: true, force: true });
  } finally {
    if (fs.existsSync(extWt)) {
      try { git(mainRepo, ['worktree', 'remove', '--force', extWt]); } catch {}
    }
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});
test('mergeBranchesLocal handles remote-only target, ahead local target (blocks push & receipt bypass), diverged, fetch failure, and missing remote branch', async () => {
  const { base, bareOrigin, mainRepo } = initOriginAndMain();
  const peerRepo = path.join(base, 'peer');
  let wtPath = '';
  try {
    // 1. Remote-only target branch (release/remote-only)
    git(base, ['clone', bareOrigin, peerRepo]);
    git(peerRepo, ['config', 'user.name', 'Peer']);
    git(peerRepo, ['config', 'user.email', 'peer@example.com']);
    git(peerRepo, ['checkout', '-b', 'qa/remote-only', 'develop']);
    git(peerRepo, ['push', '-u', 'origin', 'qa/remote-only']);

    const wt = await createTaskWorktree(makeRepoConfig('repo-remote', mainRepo), 'RM-1', 'run-rm-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'r1.txt'), 'remote only\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: r1', false);

    const remoteOnlyRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'qa/remote-only',
      pushTarget: true,
      sourceWorktreePath: wtPath,
    });
    assert.equal(remoteOnlyRes.strategy, 'temporary-worktree');
    assert.equal(remoteOnlyRes.pushed, true);
    assert.equal(
      git(bareOrigin, ['rev-parse', 'refs/heads/qa/remote-only']),
      git(wtPath, ['rev-parse', 'HEAD'])
    );

    // 2. Local target exists, origin lacks target -> pushTarget: true rejected (no silent remote branch creation)
    git(mainRepo, ['branch', 'local-only-target', 'develop']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'local-only-target',
          pushTarget: true,
          sourceWorktreePath: wtPath,
        }),
      /远程 origin 不存在分支/
    );
    assert.throws(() => git(bareOrigin, ['rev-parse', '--verify', 'refs/heads/local-only-target']));

    // 3. Local develop ahead of origin/develop with unrelated commit -> pushTarget: true rejected;
    //    pushTarget: false succeeds with warning; subsequent pushTarget: true must NOT bypass via receipt!
    const originDevBefore = git(bareOrigin, ['rev-parse', 'develop']);
    fs.writeFileSync(path.join(mainRepo, 'local-unpushed.txt'), 'secret local\n', 'utf8');
    git(mainRepo, ['add', 'local-unpushed.txt']);
    git(mainRepo, ['commit', '-m', 'chore: unrelated local commit']);

    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtPath,
        }),
      /领先 origin\/develop 共 1 个未推送提交/
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originDevBefore);

    const localMerge = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: false,
      sourceWorktreePath: wtPath,
      skipAutoRebase: true,
    });
    assert.equal(localMerge.localMerged, true);
    assert.equal(localMerge.pushed, false);
    assert.ok(localMerge.warnings?.some((w) => /领先 origin\/develop 共 1 个未推送提交/.test(w)));

    // Retrying with pushTarget: true must still NOT smuggle the unrelated local commit!
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtPath,
        }),
      /没有任何新提交|0 commits ahead|领先/
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originDevBefore);

    // 4. Local develop diverged from origin/develop -> rejected
    git(peerRepo, ['checkout', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'peer-diverge.txt'), 'peer\n', 'utf8');
    git(peerRepo, ['add', 'peer-diverge.txt']);
    git(peerRepo, ['commit', '-m', 'feat: peer diverge']);
    git(peerRepo, ['push', 'origin', 'develop']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: false,
        }),
      /存在分叉/
    );

    // 5. Broken origin URL with pushTarget: true -> rejected before any local mutation
    git(mainRepo, ['remote', 'set-url', 'origin', path.join(base, 'no-such-remote.git')]);
    const localBeforeBroken = git(mainRepo, ['rev-parse', 'local-only-target']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'local-only-target',
          pushTarget: true,
        }),
      /拉取远程 origin\/local-only-target 失败/
    );
    assert.equal(git(mainRepo, ['rev-parse', 'local-only-target']), localBeforeBroken);
  } finally {
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});
test('mergeBranchesLocal returns partial success on push failure, preserves local commit, retries cleanly, and rejects non-FF retry / already-pushed source rebase', async () => {
  const { base, bareOrigin, mainRepo } = initOriginAndMain();
  const peerRepo = path.join(base, 'peer');
  let wtPath = '';
  let wt2Path = '';
  try {
    const hookPath = path.join(bareOrigin, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\nif [ -f "$GIT_DIR/block-nonff" ]; then echo "rejected (non-fast-forward)" >&2; exit 1; fi\nif [ -f "$GIT_DIR/block-push" ]; then echo "temporary hook failure" >&2; exit 1; fi\nexit 0\n',
      'utf8'
    );
    try { fs.chmodSync(hookPath, 0o755); } catch {}

    // Move main repo off develop so merge runs in temporary-worktree
    git(mainRepo, ['checkout', '-b', 'feat/other']);

    const wt = await createTaskWorktree(makeRepoConfig('repo-pushfail', mainRepo), 'PF-1', 'run-pf-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'pf1.txt'), 'pf1\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: pf1', false);
    const pf1Sha = git(wtPath, ['rev-parse', 'HEAD']);

    // 1. Transient push failure -> partial success (localMerged: true, pushStatus: 'failed', retryablePush: true)
    const blockFile = path.join(bareOrigin, 'block-push');
    fs.writeFileSync(blockFile, '1', 'utf8');
    const partial = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
    });
    assert.equal(partial.strategy, 'temporary-worktree');
    assert.equal(partial.localMerged, true);
    assert.equal(partial.pushed, false);
    assert.equal(partial.pushStatus, 'failed');
    assert.equal(partial.retryablePush, true);
    assert.ok(partial.pushError);
    assert.equal(git(mainRepo, ['rev-parse', 'develop']), pf1Sha, 'local merge must NOT be reset on push failure');

    // Remove block -> retry succeeds via push-only
    fs.unlinkSync(blockFile);
    const retryRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
    });
    assert.equal(retryRes.strategy, 'push-only');
    assert.equal(retryRes.pushed, true);
    assert.equal(retryRes.localMerged, false);
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), pf1Sha);

    // 2. Misleading hook text ("non-fast-forward") while remote did NOT move -> probe proves retryablePush is true!
    fs.writeFileSync(path.join(wtPath, 'pf2.txt'), 'pf2\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: pf2', false);
    const blockNonFf = path.join(bareOrigin, 'block-nonff');
    fs.writeFileSync(blockNonFf, '1', 'utf8');
    const misleadingHook = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
    });
    assert.equal(misleadingHook.localMerged, true);
    assert.equal(misleadingHook.pushStatus, 'failed');
    assert.equal(misleadingHook.retryablePush, true, 'must probe remote instead of trusting hook text');

    // Retrying while hook still blocks must return structured partial-success (NOT throw!)
    const retryStillBlocked = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
    });
    assert.equal(retryStillBlocked.strategy, 'push-only');
    assert.equal(retryStillBlocked.localMerged, false);
    assert.equal(retryStillBlocked.localResultPresent, true);
    assert.equal(retryStillBlocked.pushStatus, 'failed');
    assert.equal(retryStillBlocked.retryablePush, true);
    fs.unlinkSync(blockNonFf);

    // If remote already receives that commit, subsequent push-only retry reports alreadyDelivered without pushing again
    git(mainRepo, ['push', 'origin', 'develop']);
    const alreadyThere = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
    });
    assert.equal(alreadyThere.strategy, 'push-only');
    assert.equal(alreadyThere.pushed, true);
    assert.equal(alreadyThere.localMerged, false);
    assert.equal(alreadyThere.alreadyDelivered, true);
    assert.equal(alreadyThere.pushPerformed, false);

    // 3. Source branch already pushed to origin/<source> -> skips auto-rebase when develop diverges, does 3-way merge
    const wt2 = await createTaskWorktree(makeRepoConfig('repo-pushfail', mainRepo), 'PF-2', 'run-pf-2');
    wt2Path = wt2.worktreePath;
    fs.writeFileSync(path.join(wt2Path, 'pushed-src.txt'), 'from src\n', 'utf8');
    await commitAndPushWorktree(wt2Path, wt2.branchName, 'feat: pushed source', true);
    const origSrcSha = git(wt2Path, ['rev-parse', 'HEAD']);

    git(base, ['clone', bareOrigin, peerRepo]);
    git(peerRepo, ['config', 'user.name', 'Peer']);
    git(peerRepo, ['config', 'user.email', 'peer@example.com']);
    git(peerRepo, ['checkout', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'peer-other.txt'), 'from peer\n', 'utf8');
    git(peerRepo, ['add', '.']);
    git(peerRepo, ['commit', '-m', 'feat: peer advance']);
    git(peerRepo, ['push', 'origin', 'develop']);

    const threeWay = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt2.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wt2Path,
      expectedRunId: 'run-pf-2',
    });
    assert.equal(threeWay.pushed, true);
    assert.equal(git(wt2Path, ['rev-parse', 'HEAD']), origSrcSha, 'already-pushed source branch must NOT be rebased');
    assert.equal(await isGitAncestor(mainRepo, origSrcSha, 'develop'), true);
    const parents = git(mainRepo, ['rev-list', '--parents', '-n', '1', 'develop']).split(' ');
    assert.equal(parents.length, 3, 'must create a 3-way merge commit when auto-rebase is skipped');
  } finally {
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    if (wt2Path) await cleanupWorktree(mainRepo, wt2Path, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('mergeBranchesLocal validates source worktree, rolls back temp merge conflicts, guards concurrent common-dir merges, and cleans orphan merge worktrees safely', async () => {
  const { base, mainRepo } = initOriginAndMain();
  const siblingWt = path.join(base, 'sibling-wt');
  const beforeEntries = snapshotMergeWorktreeEntries();
  let wtPath = '';
  try {
    git(mainRepo, ['checkout', '-b', 'feat/other']);
    const wt = await createTaskWorktree(makeRepoConfig('repo-guard', mainRepo), 'GD-1', 'run-gd-1');
    wtPath = wt.worktreePath;

    // 1. Dirty source worktree -> rejected
    fs.writeFileSync(path.join(wtPath, 'shared.txt'), 'conflict-mine\nline2\n', 'utf8');
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: false,
          sourceWorktreePath: wtPath,
        }),
      /shared\.txt/
    );
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: conflict mine', false);

    // 2. Wrong branch in source worktree -> rejected
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'feat/other',
          targetBranch: 'develop',
          pushTarget: false,
          sourceWorktreePath: wtPath,
        }),
      /并非预期的源分支/
    );

    // 3. Temp merge worktree conflict -> rejected, temp dir cleanly removed, develop untouched
    const conflictWt = path.join(base, 'advance-dev');
    git(mainRepo, ['worktree', 'add', conflictWt, 'develop']);
    fs.writeFileSync(path.join(conflictWt, 'shared.txt'), 'conflict-theirs\nline2\n', 'utf8');
    git(conflictWt, ['add', 'shared.txt']);
    git(conflictWt, ['commit', '-m', 'feat: conflict theirs']);
    git(conflictWt, ['push', 'origin', 'develop']);
    git(mainRepo, ['worktree', 'remove', conflictWt]);
    const devBeforeConflict = git(mainRepo, ['rev-parse', 'develop']);

    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: false,
          sourceWorktreePath: wtPath,
          skipAutoRebase: true,
        }),
      /存在冲突/
    );
    assert.equal(git(mainRepo, ['rev-parse', 'develop']), devBeforeConflict);
    assert.deepEqual(snapshotMergeWorktreeEntries(), beforeEntries);

    // 4. Concurrent merge guard via shared git-common-dir on a sibling worktree
    git(mainRepo, ['worktree', 'add', '-b', 'feat/sibling', siblingWt, 'develop']);
    const commonDir = await getGitCommonDir(mainRepo);
    activeRepoCommonMerges.add(commonDir);
    try {
      await assert.rejects(
        () =>
          mergeBranchesLocal({
            repoLocalPath: siblingWt,
            sourceBranch: wt.branchName,
            targetBranch: 'develop',
            pushTarget: false,
          }),
        (err) => {
          assert.equal(err.status, 409);
          assert.match(err.message, /正在执行另一项分支合并/);
          return true;
        }
      );
    } finally {
      activeRepoCommonMerges.delete(commonDir);
    }

    // 5. cleanupOrphanMergeWorktrees cleans verified orphan & refuses wrong-token / non-linked dirs
    fs.mkdirSync(MERGE_WORKTREES_DIR, { recursive: true });
    const regFile = path.join(DATA_DIR, 'merge-worktrees-registry.json');
    const orphanGood = path.join(MERGE_WORKTREES_DIR, 'm-deadbeef');
    const orphanBadToken = path.join(MERGE_WORKTREES_DIR, 'm-bad00001');
    const orphanPlainDir = path.join(MERGE_WORKTREES_DIR, 'm-plain001');
    git(mainRepo, ['worktree', 'add', '-b', 'tmp/orphan-good', orphanGood, 'develop']);
    git(mainRepo, ['worktree', 'add', '-b', 'tmp/orphan-bad', orphanBadToken, 'develop']);
    fs.mkdirSync(orphanPlainDir, { recursive: true });
    fs.writeFileSync(path.join(orphanPlainDir, 'keep.txt'), 'do not delete\n', 'utf8');

    // Write owner token only to orphanGood (matching registry) and wrong token to orphanBadToken
    const goodGitDir = git(orphanGood, ['rev-parse', '--git-dir']);
    const badGitDir = git(orphanBadToken, ['rev-parse', '--git-dir']);
    fs.writeFileSync(path.join(goodGitDir, 'codeup-auto-owner'), 'tok-good-123', 'utf8');
    fs.writeFileSync(path.join(badGitDir, 'codeup-auto-owner'), 'tok-wrong-999', 'utf8');

    const reg = fs.existsSync(regFile) ? JSON.parse(fs.readFileSync(regFile, 'utf8')) : {};
    const norm = (p) => {
      let resolved = path.resolve(p);
      try { resolved = fs.realpathSync(resolved); } catch {}
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    reg[norm(orphanGood)] = {
      operationId: 'op-good',
      repoLocalPath: mainRepo,
      repoCommonDir: commonDir,
      repoIdentity: commonDir,
      worktreePath: orphanGood,
      targetBranch: 'tmp/orphan-good',
      ownerToken: 'tok-good-123',
      createdAt: Date.now() - 60_000,
    };
    reg[norm(orphanBadToken)] = {
      operationId: 'op-bad',
      repoLocalPath: mainRepo,
      repoCommonDir: commonDir,
      repoIdentity: commonDir,
      worktreePath: orphanBadToken,
      targetBranch: 'tmp/orphan-bad',
      ownerToken: 'tok-expected-123',
      createdAt: Date.now() - 60_000,
    };
    reg[norm(orphanPlainDir)] = {
      operationId: 'op-plain',
      repoLocalPath: mainRepo,
      repoCommonDir: commonDir,
      repoIdentity: commonDir,
      worktreePath: orphanPlainDir,
      targetBranch: 'tmp/orphan-plain',
      ownerToken: 'tok-plain',
      createdAt: Date.now() - 60_000,
    };
    fs.writeFileSync(regFile, JSON.stringify(reg, null, 2), 'utf8');

    const orphanRes = await cleanupOrphanMergeWorktrees();
    assert.equal(orphanRes.removed, 1);
    assert.equal(orphanRes.remaining, 2);
    assert.equal(fs.existsSync(orphanGood), false, 'verified orphan must be removed');
    assert.equal(fs.existsSync(orphanBadToken), true, 'wrong-token orphan must be preserved');
    assert.equal(fs.existsSync(path.join(orphanPlainDir, 'keep.txt')), true, 'non-linked plain dir must be preserved');
    // Verified orphan's branch must NOT be deleted!
    assert.ok(git(mainRepo, ['rev-parse', '--verify', 'refs/heads/tmp/orphan-good']));

    // Clean up our synthetic test fixtures
    try { git(mainRepo, ['worktree', 'remove', '--force', orphanBadToken]); } catch {}
    fs.rmSync(orphanPlainDir, { recursive: true, force: true });
    fs.writeFileSync(regFile, '{}', 'utf8');
  } finally {
    if (fs.existsSync(siblingWt)) {
      try { git(mainRepo, ['worktree', 'remove', '--force', siblingWt]); } catch {}
    }
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function writeGitHook(hooksDir, name, scriptBody) {
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, name);
  fs.writeFileSync(hookPath, `#!/bin/sh\n${scriptBody}\n`, 'utf8');
  try { fs.chmodSync(hookPath, 0o755); } catch {}
  return hookPath;
}

const toPosix = (p) => p.replace(/\\/g, '/');

test('P0-1: blocks auto push-retry after offline merge while ahead, legacy V1 receipt, or no-origin merge', async () => {
  const { base, bareOrigin, mainRepo } = initOriginAndMain('codeup-p01-');
  let wtPath = '';
  try {
    const originBefore = git(bareOrigin, ['rev-parse', 'develop']);
    const wt = await createTaskWorktree(makeRepoConfig('repo-p01', mainRepo), 'P01-1', 'run-p01-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 's.txt'), 'task commit\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: task', false);

    // Create unrelated unpushed commit C on local develop
    fs.writeFileSync(path.join(mainRepo, 'local-c.txt'), 'unrelated local\n', 'utf8');
    git(mainRepo, ['add', 'local-c.txt']);
    git(mainRepo, ['commit', '-m', 'chore: local C']);

    // Simulate network outage during pushTarget: false -> fetch fails, local merge succeeds with REMOTE_BASE_UNVERIFIED
    git(mainRepo, ['remote', 'set-url', 'origin', path.join(base, 'offline-missing.git')]);
    const offlineMerge = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: false,
      sourceWorktreePath: wtPath,
      skipAutoRebase: true,
    });
    assert.equal(offlineMerge.localMerged, true);
    assert.equal(offlineMerge.pushed, false);
    assert.ok(offlineMerge.warningCodes?.includes('REMOTE_BASE_UNVERIFIED'));

    // Restore origin -> retry pushTarget: true MUST NOT push unrelated local commit C!
    git(mainRepo, ['remote', 'set-url', 'origin', bareOrigin]);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtPath,
        }),
      /没有任何新提交|0 commits ahead|禁止自动补推/
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBefore, 'offline merge must not leak local commit C');

    // Legacy V1 receipt (missing version: 2 / remoteBeforeSha / eligibleForPushRetry) -> must NOT authorize push!
    const receiptsFile = path.join(DATA_DIR, 'merge-receipts.json');
    const commonDir = await getGitCommonDir(mainRepo);
    const key = `${commonDir}|${wt.branchName}|develop`;
    const cur = fs.existsSync(receiptsFile) ? JSON.parse(fs.readFileSync(receiptsFile, 'utf8')) : {};
    cur[key] = {
      sourceSha: git(wtPath, ['rev-parse', 'HEAD']),
      targetHeadSha: git(mainRepo, ['rev-parse', 'develop']),
      mergedAt: Date.now(),
    };
    fs.writeFileSync(receiptsFile, JSON.stringify(cur, null, 2), 'utf8');
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: true,
        }),
      (err) => err.status === 409 && /旧版凭证|禁止自动补推/.test(err.message)
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBefore);
    delete cur[key];
    fs.writeFileSync(receiptsFile, JSON.stringify(cur, null, 2), 'utf8');

    // No-origin merge, then add origin -> must NOT authorize push!
    const noOriginRepo = path.join(base, 'no-origin');
    const lateOrigin = path.join(base, 'late-origin.git');
    fs.mkdirSync(noOriginRepo, { recursive: true });
    fs.mkdirSync(lateOrigin, { recursive: true });
    git(lateOrigin, ['init', '--bare', '-b', 'develop']);
    git(noOriginRepo, ['init', '-b', 'develop']);
    git(noOriginRepo, ['config', 'user.name', 'Bot']);
    git(noOriginRepo, ['config', 'user.email', 'bot@example.com']);
    fs.writeFileSync(path.join(noOriginRepo, 'a.txt'), 'a\n', 'utf8');
    git(noOriginRepo, ['add', '.']);
    git(noOriginRepo, ['commit', '-m', 'init']);
    git(noOriginRepo, ['branch', 'ai/local-feat']);
    git(noOriginRepo, ['checkout', 'ai/local-feat']);
    fs.writeFileSync(path.join(noOriginRepo, 'b.txt'), 'b\n', 'utf8');
    git(noOriginRepo, ['add', '.']);
    git(noOriginRepo, ['commit', '-m', 'feat: b']);
    git(noOriginRepo, ['checkout', 'develop']);
    await mergeBranchesLocal({
      repoLocalPath: noOriginRepo,
      sourceBranch: 'ai/local-feat',
      targetBranch: 'develop',
      pushTarget: false,
    });
    git(noOriginRepo, ['remote', 'add', 'origin', lateOrigin]);
    git(noOriginRepo, ['push', 'origin', 'HEAD~1:refs/heads/develop']);
    const lateBefore = git(lateOrigin, ['rev-parse', 'develop']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: noOriginRepo,
          sourceBranch: 'ai/local-feat',
          targetBranch: 'develop',
          pushTarget: true,
        }),
      /没有任何新提交|0 commits ahead|禁止自动补推/
    );
    assert.equal(git(lateOrigin, ['rev-parse', 'develop']), lateBefore);
  } finally {
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P0-2: catches concurrent target SHA change before merge and extra commit created by post-merge hook', async () => {
  const { base, bareOrigin, mainRepo } = initOriginAndMain('codeup-p02-');
  const hooksDir = path.join(base, 'hooks');
  let wtPath = '';
  try {
    git(mainRepo, ['checkout', '-b', 'feat/unrelated']);
    git(mainRepo, ['config', 'core.hooksPath', hooksDir]);

    const wt = await createTaskWorktree(makeRepoConfig('repo-p02', mainRepo), 'P02-1', 'run-p02-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 's1.txt'), 's1\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: s1', false);

    // 1. post-checkout hook sneaks an extra commit onto develop inside the freshly created temp merge worktree
    const sneakFlag = path.join(base, 'sneak-checkout');
    fs.writeFileSync(sneakFlag, '1', 'utf8');
    writeGitHook(
      hooksDir,
      'post-checkout',
      `if [ -f "${toPosix(sneakFlag)}" ] && [ "$(git symbolic-ref -q HEAD)" = "refs/heads/develop" ]; then
        rm -f "${toPosix(sneakFlag)}"
        echo "sneaky" > sneaky-pre.txt
        git add sneaky-pre.txt
        git commit -q -m "chore: sneaky pre-merge commit"
      fi`
    );
    const originBefore = git(bareOrigin, ['rev-parse', 'develop']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtPath,
        }),
      (err) => err.status === 409 && /发生了外部变化/.test(err.message)
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBefore, 'sneaky pre-merge commit must NOT be pushed');

    // Reset local develop back to origin
    git(mainRepo, ['branch', '-f', 'develop', originBefore]);

    // 2. post-merge hook adds an extra commit C after FF merge -> must be rejected and NOT pushed
    const pmFlag = path.join(base, 'sneak-post-merge');
    fs.writeFileSync(pmFlag, '1', 'utf8');
    writeGitHook(
      hooksDir,
      'post-merge',
      `if [ -f "${toPosix(pmFlag)}" ]; then
        rm -f "${toPosix(pmFlag)}"
        echo "extra" > extra-post.txt
        git add extra-post.txt
        git commit -q -m "chore: extra post-merge commit"
      fi`
    );
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtPath,
        }),
      (err) => err.status === 409 && /post-merge hook|额外提交/.test(err.message)
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBefore, 'extra post-merge commit must NOT be pushed');
  } finally {
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P0-3 & P0-5: blocks mismatched pushurl, never runs push-only in external worktree, preserves URL case, and redacts credentials', async () => {
  // Case-sensitive path & credential stripping in normalizeGitRemoteUrlForIdentity + redactSecretsInGitText
  const u1 = normalizeGitRemoteUrlForIdentity('HTTPS://alice:s3cr3tPass!@Example.COM/TeamA/Repo.git?token=xyz');
  const u2 = normalizeGitRemoteUrlForIdentity('https://bob:otherPass@example.com/TeamA/Repo.git');
  const u3 = normalizeGitRemoteUrlForIdentity('https://example.com/teama/repo.git');
  assert.equal(u1, u2, 'credentials & host casing must normalize identically');
  assert.notEqual(u1, u3, 'case-sensitive URL path must remain distinct');
  assert.ok(!u1.includes('s3cr3tPass!') && !u1.includes('xyz'));
  const redacted = redactSecretsInGitText(
    'fatal: failed https://alice:s3cr3tPass!@example.com/r.git?private_token=tok123 Authorization: Bearer abcdef'
  );
  assert.ok(!redacted.includes('s3cr3tPass!') && !redacted.includes('tok123') && !redacted.includes('abcdef'));

  const { base, bareOrigin, mainRepo } = initOriginAndMain('codeup-p03-');
  const wrongOrigin = path.join(base, 'wrong.git');
  const extWt = path.join(base, 'ext-push-check');
  const hooksDir = path.join(base, 'hooks');
  let wtPath = '';
  try {
    fs.mkdirSync(wrongOrigin, { recursive: true });
    git(wrongOrigin, ['init', '--bare', '-b', 'develop']);
    git(mainRepo, ['push', wrongOrigin, 'develop']);
    const wrongBefore = git(wrongOrigin, ['rev-parse', 'develop']);

    const wt = await createTaskWorktree(makeRepoConfig('repo-p03', mainRepo), 'P03-1', 'run-p03-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'x.txt'), 'x\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: x', false);

    // 1. Mismatched pushurl -> rejected 409, wrong remote untouched
    git(mainRepo, ['remote', 'set-url', '--push', 'origin', wrongOrigin]);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wt.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtPath,
        }),
      (err) => err.status === 409 && /fetch 地址与 push 地址不一致/.test(err.message)
    );
    assert.equal(git(wrongOrigin, ['rev-parse', 'develop']), wrongBefore);

    // Restore matching pushurl; merge locally first to get a valid V2 receipt
    git(mainRepo, ['config', '--unset-all', 'remote.origin.pushurl']);
    const localV2Res = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: false,
      sourceWorktreePath: wtPath,
    });
    assert.equal(localV2Res.localMerged, true);
    const receiptsFile = path.join(DATA_DIR, 'merge-receipts.json');
    const commonDirP03 = await getGitCommonDir(mainRepo);
    const v2Key = `${commonDirP03}|${wt.branchName}|develop`;
    assert.equal(fs.existsSync(receiptsFile), true, 'eligible local merge must persist merge-receipts.json');
    const v2Raw = fs.readFileSync(receiptsFile, 'utf8');
    assert.ok(!v2Raw.includes('"repoIdentity"'), 'must store repoIdentityHash, never raw repoIdentity');
    const v2Map = JSON.parse(v2Raw);
    assert.equal(v2Map[v2Key]?.version, 2);
    assert.equal(v2Map[v2Key]?.eligibleForPushRetry, true);
    assert.equal(v2Map[v2Key]?.hadPreexistingLocalAhead, false);
    assert.ok(typeof v2Map[v2Key]?.repoIdentityHash === 'string' && v2Map[v2Key].repoIdentityHash.length > 0);

    // 2. Check out develop in a CLEAN external worktree; verify push-only does NOT execute inside extWt
    git(mainRepo, ['checkout', '-b', 'feat/other']);
    git(mainRepo, ['worktree', 'add', extWt, 'develop']);
    const pwdLog = path.join(base, 'pre-push-pwd.txt');
    git(mainRepo, ['config', 'core.hooksPath', hooksDir]);
    writeGitHook(hooksDir, 'pre-push', `(pwd -W 2>/dev/null || pwd) > "${toPosix(pwdLog)}"`);
    const retryRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(retryRes.strategy, 'push-only');
    assert.equal(retryRes.pushed, true);
    assert.equal(fs.existsSync(pwdLog), true, 'pre-push hook MUST have executed');
    const recordedPwd = fs.readFileSync(pwdLog, 'utf8').trim().toLowerCase().replace(/\\/g, '/');
    assert.ok(recordedPwd.length > 0, 'pre-push hook must record non-empty cwd');
    assert.ok(!recordedPwd.includes('ext-push-check'), `push-only must NOT run in external worktree, ran in: ${recordedPwd}`);
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), git(wtPath, ['rev-parse', 'HEAD']));

    // 3. P0-5: verify persisted merge-receipts.json never contains raw repoIdentity or credentials
    const credRepo = path.join(base, 'cred-repo');
    fs.mkdirSync(credRepo, { recursive: true });
    git(credRepo, ['init', '-b', 'develop']);
    git(credRepo, ['config', 'user.name', 'Bot']);
    git(credRepo, ['config', 'user.email', 'bot@example.com']);
    git(credRepo, ['remote', 'add', 'origin', 'https://alice:TopSecret999@127.0.0.1:1/org/repo.git']);
    fs.writeFileSync(path.join(credRepo, 'a.txt'), 'a\n', 'utf8');
    git(credRepo, ['add', '.']);
    git(credRepo, ['commit', '-m', 'init']);
    git(credRepo, ['checkout', '-b', 'ai/cred']);
    fs.writeFileSync(path.join(credRepo, 'b.txt'), 'b\n', 'utf8');
    git(credRepo, ['add', '.']);
    git(credRepo, ['commit', '-m', 'feat: b']);
    const regSnapshot = path.join(base, 'reg-snapshot.json');
    const credHooks = path.join(base, 'cred-hooks');
    const regFile = path.join(DATA_DIR, 'merge-worktrees-registry.json');
    git(credRepo, ['config', 'core.hooksPath', credHooks]);
    writeGitHook(credHooks, 'post-checkout', `cp "${toPosix(regFile)}" "${toPosix(regSnapshot)}" 2>/dev/null || true`);
    const credRes = await mergeBranchesLocal({
      repoLocalPath: credRepo,
      sourceBranch: 'ai/cred',
      targetBranch: 'develop',
      pushTarget: false,
    });
    const combinedText = [credRes.output, ...(credRes.warnings || []), credRes.pushError || ''].join('\n');
    assert.ok(!combinedText.includes('TopSecret999'), 'output/warnings must not leak remote password');
    assert.equal(fs.existsSync(regSnapshot), true, 'post-checkout hook must have captured merge-worktrees-registry.json snapshot');
    const snap = fs.readFileSync(regSnapshot, 'utf8');
    assert.ok(!snap.includes('TopSecret999'), 'merge-worktrees-registry.json must not leak remote password');
    assert.ok(!snap.includes('"repoIdentity"'), 'must store repoIdentityHash, never raw repoIdentity');
    assert.ok(snap.includes('"repoIdentityHash"'), 'must persist repoIdentityHash');
    const rRaw = fs.readFileSync(receiptsFile, 'utf8');
    assert.ok(!rRaw.includes('TopSecret999'), 'merge-receipts.json must not leak remote password');
    assert.ok(!rRaw.includes('"repoIdentity"'), 'must store repoIdentityHash, never raw repoIdentity');
  } finally {
    if (fs.existsSync(extWt)) {
      try { git(mainRepo, ['worktree', 'remove', '--force', extWt]); } catch {}
    }
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P0-4, P1-1, P1-2, P1-9, P1-10: never aborts foreign merge, truthful rollback, live ls-remote rebase guard, real peer non-FF, and real concurrent common-dir lock', async () => {
  const { base, bareOrigin, mainRepo } = initOriginAndMain('codeup-p1x-');
  const peerRepo = path.join(base, 'peer');
  const hooksDir = path.join(base, 'hooks');
  const siblingWt = path.join(base, 'sibling');
  let wtPath = '';
  let wt2Path = '';
  try {
    git(base, ['clone', bareOrigin, peerRepo]);
    git(peerRepo, ['config', 'user.name', 'Peer']);
    git(peerRepo, ['config', 'user.email', 'peer@example.com']);
    git(peerRepo, ['checkout', 'develop']);

    // 1. P1-1: Source branch exists on origin (pushed via peer/direct), local refs/remotes/origin/<source> deleted -> MUST skip auto-rebase!
    const wt = await createTaskWorktree(makeRepoConfig('repo-p1x', mainRepo), 'P1X-1', 'run-p1x-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'f1.txt'), 'f1\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: f1', false);
    const origSha = git(wtPath, ['rev-parse', 'HEAD']);
    // Push source ref straight to bareOrigin without keeping local refs/remotes/origin/<source>
    // (Git 2.45+ on Linux may auto-update tracking refs when push URL matches remote.origin.url,
    // so explicitly remove any local remote-tracking ref to strictly test the live ls-remote guard.)
    git(wtPath, ['push', bareOrigin, `${origSha}:refs/heads/${wt.branchName}`]);
    git(mainRepo, ['update-ref', '-d', `refs/remotes/origin/${wt.branchName}`]);
    assert.throws(() => git(mainRepo, ['rev-parse', '--verify', `refs/remotes/origin/${wt.branchName}`]));
    // Advance develop on peer so merge diverges
    fs.writeFileSync(path.join(peerRepo, 'peer1.txt'), 'p1\n', 'utf8');
    git(peerRepo, ['add', 'peer1.txt']);
    git(peerRepo, ['commit', '-m', 'feat: peer1']);
    git(peerRepo, ['push', 'origin', 'develop']);
    // Also set rebase.updateRefs=true & rebase.autoStash=true globally for repo to confirm they don't break anything
    git(mainRepo, ['config', 'rebase.updateRefs', 'true']);
    git(mainRepo, ['config', 'rebase.autoStash', 'true']);

    const noRebaseRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtPath,
      expectedRunId: 'run-p1x-1',
    });
    assert.equal(noRebaseRes.pushed, true);
    assert.equal(git(wtPath, ['rev-parse', 'HEAD']), origSha, 'must NOT rebase when live ls-remote finds source branch on origin');

    // 2. P1-2: Local ignored file collision with newly tracked file in target -> skips auto-rebase & preserves ignored file
    const wt2 = await createTaskWorktree(makeRepoConfig('repo-p1x', mainRepo), 'P1X-2', 'run-p1x-2');
    wt2Path = wt2.worktreePath;
    fs.writeFileSync(path.join(wt2Path, '.gitignore'), 'local-secret.env\n', 'utf8');
    fs.writeFileSync(path.join(wt2Path, 'local-secret.env'), 'MY_KEY=keep\n', 'utf8');
    fs.writeFileSync(path.join(wt2Path, 'f2.txt'), 'f2\n', 'utf8');
    git(wt2Path, ['add', '.gitignore', 'f2.txt']);
    git(wt2Path, ['commit', '-m', 'feat: f2 with gitignore']);
    const wt2OrigSha = git(wt2Path, ['rev-parse', 'HEAD']);

    git(peerRepo, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'local-secret.env'), 'FROM_TARGET=1\n', 'utf8');
    git(peerRepo, ['add', '-f', 'local-secret.env']);
    git(peerRepo, ['commit', '-m', 'chore: track local-secret.env']);
    git(peerRepo, ['push', 'origin', 'develop']);

    const ignRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt2.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wt2Path,
      expectedRunId: 'run-p1x-2',
    });
    assert.equal(ignRes.pushed, true);
    assert.equal(git(wt2Path, ['rev-parse', 'HEAD']), wt2OrigSha, 'must skip auto-rebase when ignored file exists/collides');
    assert.equal(fs.readFileSync(path.join(wt2Path, 'local-secret.env'), 'utf8'), 'MY_KEY=keep\n');

    // 3. P0-4 truthful rollback: merge rejected by --no-overwrite-ignore leaves NO MERGE_HEAD -> must NOT say "已自动回滚 merge --abort"!
    fs.writeFileSync(path.join(mainRepo, 'other-ign.env'), 'keep-main-ign\n', 'utf8');
    fs.writeFileSync(path.join(mainRepo, '.gitignore'), 'other-ign.env\n', 'utf8');
    git(mainRepo, ['add', '.gitignore']);
    git(mainRepo, ['commit', '-m', 'chore: ignore other-ign']);
    git(mainRepo, ['push', 'origin', 'develop']);
    git(wt2Path, ['checkout', '-b', 'ai/ign-collide', 'develop']);
    fs.writeFileSync(path.join(wt2Path, 'other-ign.env'), 'tracked-version\n', 'utf8');
    git(wt2Path, ['add', '-f', 'other-ign.env']);
    git(wt2Path, ['commit', '-m', 'feat: track other-ign']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'ai/ign-collide',
          targetBranch: 'develop',
          pushTarget: false,
        }),
      (err) => {
        assert.ok(!/已自动回滚 merge --abort/.test(err.message), `must not falsely claim abort: ${err.message}`);
        assert.match(err.message, /未产生可检测的分支或工作区变更/);
        return true;
      }
    );
    assert.equal(fs.readFileSync(path.join(mainRepo, 'other-ign.env'), 'utf8'), 'keep-main-ign\n');

    // 4. R13: Real peer advance right after merge (via post-merge hook) -> native non-FF rejection, retryablePush: false!
    git(mainRepo, ['checkout', '-b', 'feat/move-off']);
    git(mainRepo, ['config', 'core.hooksPath', hooksDir]);
    git(peerRepo, ['pull', '--ff-only', 'origin', 'develop']);
    const peerAdvanceFlag = path.join(base, 'peer-advance-flag');
    fs.writeFileSync(peerAdvanceFlag, '1', 'utf8');
    writeGitHook(
      hooksDir,
      'post-merge',
      `if [ -f "${toPosix(peerAdvanceFlag)}" ]; then
        rm -f "${toPosix(peerAdvanceFlag)}"
        env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C "${toPosix(peerRepo)}" checkout -q develop
        echo "peer-race" > "${toPosix(peerRepo)}/peer-race.txt"
        env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C "${toPosix(peerRepo)}" add peer-race.txt
        env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C "${toPosix(peerRepo)}" commit -q -m "feat: peer race"
        env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C "${toPosix(peerRepo)}" push -q origin develop
      fi`
    );
    git(wtPath, ['checkout', '-b', 'ai/race-push', 'develop']);
    fs.writeFileSync(path.join(wtPath, 'mine-race.txt'), 'mine\n', 'utf8');
    git(wtPath, ['add', 'mine-race.txt']);
    git(wtPath, ['commit', '-m', 'feat: mine race']);
    const realNonFf = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: 'ai/race-push',
      targetBranch: 'develop',
      pushTarget: true,
    });
    const peerHead = git(peerRepo, ['rev-parse', 'HEAD']);
    assert.equal(realNonFf.localMerged, true);
    assert.equal(realNonFf.pushed, false);
    assert.equal(realNonFf.pushStatus, 'failed');
    assert.equal(realNonFf.retryablePush, false, 'real remote divergence must disable retryablePush');
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), peerHead, 'remote must keep peer commit');
    assert.equal(git(mainRepo, ['rev-parse', 'develop']), git(wtPath, ['rev-parse', 'HEAD']), 'local must keep merged commit');
    // Subsequent retry must be rejected 409 because remote moved from remoteBeforeSha
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'ai/race-push',
          targetBranch: 'develop',
          pushTarget: true,
        }),
      (err) => err.status === 409 && /原基准|不一致|分叉/.test(err.message)
    );

    // 5. R19: Real concurrent merge from sibling worktree gated by post-checkout hook -> 2nd rejected 409 & all locks drained!
    git(mainRepo, ['branch', '-f', 'develop', peerHead]);
    git(mainRepo, ['worktree', 'add', '-b', 'feat/sib', siblingWt, 'develop']);
    git(wtPath, ['checkout', '-b', 'ai/conc-1', 'develop']);
    fs.writeFileSync(path.join(wtPath, 'c1.txt'), 'c1\n', 'utf8');
    git(wtPath, ['add', 'c1.txt']);
    git(wtPath, ['commit', '-m', 'feat: c1']);
    const enteredFile = path.join(base, 'hook-entered');
    const releaseFile = path.join(base, 'hook-release');
    writeGitHook(
      hooksDir,
      'post-checkout',
      `if [ "$(git symbolic-ref -q HEAD)" = "refs/heads/develop" ] && [ ! -f "${toPosix(enteredFile)}" ]; then
        echo "1" > "${toPosix(enteredFile)}"
        i=0
        while [ ! -f "${toPosix(releaseFile)}" ] && [ $i -lt 100 ]; do
          sleep 0.05
          i=$((i+1))
        done
      fi`
    );
    const p1 = mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: 'ai/conc-1',
      targetBranch: 'develop',
      pushTarget: false,
    });
    const waitStart = Date.now();
    while (!fs.existsSync(enteredFile) && Date.now() - waitStart < 10_000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(fs.existsSync(enteredFile), true, 'first merge must enter post-checkout hook');
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: siblingWt,
          sourceBranch: 'ai/conc-1',
          targetBranch: 'develop',
          pushTarget: false,
        }),
      (err) => err.status === 409 && /正在执行另一项分支合并/.test(err.message)
    );
    fs.writeFileSync(releaseFile, '1', 'utf8');
    const p1Res = await p1;
    assert.equal(p1Res.localMerged, true);
    assert.equal(activeRepoCommonMerges.size, 0);
    assert.equal(activeRepoMerges.size, 0);
    assert.equal(activeWorkspaceWriteLocks.size, 0);
    assert.equal(pendingRepoMergeStarts.size, 0);

    // 6. R12: Malformed parseWorktreeListPorcelainZ, bare repo, locked worktree, and prunable worktree
    assert.throws(() => parseWorktreeListPorcelainZ('worktree /a\0HEAD 123', true), /NUL/);
    assert.throws(() => parseWorktreeListPorcelainZ('HEAD 123\0worktree /a\0', true), /格式异常/);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: bareOrigin,
          sourceBranch: 'ai/conc-1',
          targetBranch: 'develop',
          pushTarget: false,
        }),
      (err) => err.status === 400 && /裸仓库/.test(err.message)
    );

    // Locked worktree holding develop -> 409
    git(mainRepo, ['config', '--unset', 'core.hooksPath']);
    git(wtPath, ['checkout', '-b', 'ai/lock-test', 'develop']);
    fs.writeFileSync(path.join(wtPath, 'lt.txt'), 'lt\n', 'utf8');
    git(wtPath, ['add', 'lt.txt']);
    git(wtPath, ['commit', '-m', 'feat: lock test']);
    const lockedWt = path.join(base, 'locked-wt');
    git(mainRepo, ['worktree', 'add', '--lock', lockedWt, 'develop']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'ai/lock-test',
          targetBranch: 'develop',
          pushTarget: false,
        }),
      (err) => err.status === 409 && /锁定|locked/.test(err.message)
    );
    // Unlock & delete directory without pruning -> prunable -> 409
    git(mainRepo, ['worktree', 'unlock', lockedWt]);
    fs.rmSync(lockedWt, { recursive: true, force: true });
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'ai/lock-test',
          targetBranch: 'develop',
          pushTarget: false,
        }),
      (err) => err.status === 409 && /失效|不存在|prune/.test(err.message)
    );
    git(mainRepo, ['worktree', 'prune']);

    // 7. R10: Idle clean managed task worktree holding develop -> merges in place (existing-worktree)
    const managedTargetWt = await createTaskWorktree(makeRepoConfig('repo-p1x', mainRepo), 'MT-1', 'run-mt-1');
    try {
      git(managedTargetWt.worktreePath, ['checkout', 'develop']);
      const mtRes = await mergeBranchesLocal({
        repoLocalPath: mainRepo,
        sourceBranch: 'ai/lock-test',
        targetBranch: 'develop',
        pushTarget: false,
      });
      assert.equal(mtRes.strategy, 'existing-worktree');
      assert.equal(mtRes.localMerged, true);
      assert.equal(fs.readFileSync(path.join(managedTargetWt.worktreePath, 'lt.txt'), 'utf8'), 'lt\n');
    } finally {
      await cleanupWorktree(mainRepo, managedTargetWt.worktreePath, undefined, false, { force: true }).catch(() => {});
    }

    // 8. R22: Push-only retry rejected when remote is rewound backwards or deleted
    git(mainRepo, ['push', 'origin', 'develop']);
    git(wtPath, ['checkout', '-b', 'ai/rewind-test', 'develop']);
    fs.writeFileSync(path.join(wtPath, 'rw.txt'), 'rw\n', 'utf8');
    git(wtPath, ['add', 'rw.txt']);
    git(wtPath, ['commit', '-m', 'feat: rewind test']);
    await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: 'ai/rewind-test',
      targetBranch: 'develop',
      pushTarget: false,
    });
    // Force-rewind bareOrigin develop back by 1 commit
    const olderSha = git(bareOrigin, ['rev-parse', 'develop~1']);
    git(bareOrigin, ['update-ref', 'refs/heads/develop', olderSha]);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'ai/rewind-test',
          targetBranch: 'develop',
          pushTarget: true,
        }),
      (err) => err.status === 409 && /已回退/.test(err.message)
    );
    // Delete remote branch -> rejected 409
    git(bareOrigin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(bareOrigin, ['update-ref', '-d', 'refs/heads/develop']);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'ai/rewind-test',
          targetBranch: 'develop',
          pushTarget: true,
        }),
      (err) => err.status === 409 && /远程 origin 不存在分支/.test(err.message)
    );

    // 9. R08 & R17: foreign MERGE_HEAD during auto-rebase is NOT aborted; post-checkout failure cleans up partial worktree & keeps target branch
    git(mainRepo, ['push', 'origin', 'develop']);
    git(mainRepo, ['checkout', 'develop']);
    git(mainRepo, ['branch', 'feat/foreign-conflict']);
    git(mainRepo, ['checkout', 'feat/foreign-conflict']);
    fs.writeFileSync(path.join(mainRepo, 'shared.txt'), 'foreign-val\nline2\n', 'utf8');
    git(mainRepo, ['add', 'shared.txt']);
    git(mainRepo, ['commit', '-m', 'feat: foreign']);
    git(mainRepo, ['checkout', 'develop']);
    fs.writeFileSync(path.join(mainRepo, 'shared.txt'), 'dev-val\nline2\n', 'utf8');
    git(mainRepo, ['add', 'shared.txt']);
    git(mainRepo, ['commit', '-m', 'feat: dev shared']);
    git(mainRepo, ['push', 'origin', 'develop']);

    const wt3 = await createTaskWorktree(makeRepoConfig('repo-p1x', mainRepo), 'R08-1', 'run-r08-1');
    try {
      fs.writeFileSync(path.join(wt3.worktreePath, 'r08.txt'), 'r08\n', 'utf8');
      git(wt3.worktreePath, ['add', 'r08.txt']);
      git(wt3.worktreePath, ['commit', '-m', 'feat: r08']);
      // Advance origin/develop so auto-rebase triggers
      git(peerRepo, ['fetch', 'origin', 'develop']);
      git(peerRepo, ['checkout', '-B', 'develop', 'origin/develop']);
      fs.writeFileSync(path.join(peerRepo, 'peer-r08.txt'), 'p\n', 'utf8');
      git(peerRepo, ['add', 'peer-r08.txt']);
      git(peerRepo, ['commit', '-m', 'feat: peer r08']);
      git(peerRepo, ['push', 'origin', 'develop']);
      // During pre-rebase on wt3, start a conflicting merge in mainRepo (user's own merge!)
      const foreignFlag = path.join(base, 'foreign-flag');
      fs.writeFileSync(foreignFlag, '1', 'utf8');
      const r08Hooks = path.join(base, 'r08-hooks');
      git(mainRepo, ['config', 'core.hooksPath', r08Hooks]);
      writeGitHook(
        r08Hooks,
        'pre-rebase',
        `if [ -f "${toPosix(foreignFlag)}" ]; then
          rm -f "${toPosix(foreignFlag)}"
          env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C "${toPosix(mainRepo)}" merge --no-edit feat/foreign-conflict || true
        fi
        exit 0`
      );
      await assert.rejects(
        () =>
          mergeBranchesLocal({
            repoLocalPath: mainRepo,
            sourceBranch: wt3.branchName,
            targetBranch: 'develop',
            pushTarget: false,
            sourceWorktreePath: wt3.worktreePath,
            expectedRunId: 'run-r08-1',
          }),
        (err) => err.status === 409 && /未完成的 merge/.test(err.message)
      );
      // User's MERGE_HEAD in mainRepo MUST still be intact!
      assert.equal(fs.existsSync(path.join(mainRepo, '.git', 'MERGE_HEAD')), true, 'foreign MERGE_HEAD must NOT be aborted');
      git(mainRepo, ['merge', '--abort']);

      // R17: post-checkout hook failing with exit 1 during temp worktree creation -> clean partial worktree removed, develop preserved
      git(mainRepo, ['checkout', '-b', 'feat/off-dev-r17']);
      const failPcFlag = path.join(base, 'fail-pc-flag');
      fs.writeFileSync(failPcFlag, '1', 'utf8');
      writeGitHook(
        r08Hooks,
        'post-checkout',
        `if [ -f "${toPosix(failPcFlag)}" ] && [ "$(git symbolic-ref -q HEAD)" = "refs/heads/develop" ]; then
          rm -f "${toPosix(failPcFlag)}"
          echo "post-checkout boom" >&2
          exit 1
        fi`
      );
      const beforeR17Entries = snapshotMergeWorktreeEntries();
      const devShaBeforeR17 = git(mainRepo, ['rev-parse', 'develop']);
      await assert.rejects(
        () =>
          mergeBranchesLocal({
            repoLocalPath: mainRepo,
            sourceBranch: wt3.branchName,
            targetBranch: 'develop',
            pushTarget: false,
          }),
        /创建临时合并工作区（develop）失败/
      );
      assert.equal(git(mainRepo, ['rev-parse', 'develop']), devShaBeforeR17);
      assert.deepEqual(snapshotMergeWorktreeEntries(), beforeR17Entries, 'clean partial temp worktree must be removed');
    } finally {
      try { git(mainRepo, ['config', '--unset', 'core.hooksPath']); } catch {}
      await cleanupWorktree(mainRepo, wt3.worktreePath, undefined, false, { force: true }).catch(() => {});
    }
  } finally {
    if (fs.existsSync(siblingWt)) {
      try { git(mainRepo, ['worktree', 'remove', '--force', siblingWt]); } catch {}
    }
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    if (wt2Path) await cleanupWorktree(mainRepo, wt2Path, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Round 2 fixes: relative remote URL, SCP SSH, post-rewrite rebase guard, non-idempotent branch, ahead-no-rebase, R11/R15/R16/R21/R22, stale reg & manual-review', async () => {
  // P0-2: SCP SSH leading slash & username distinction, plus relative path cwd sensitivity
  assert.notEqual(
    normalizeGitRemoteUrlForIdentity('git@host.com:team/repo.git'),
    normalizeGitRemoteUrlForIdentity('git@host.com:/team/repo.git'),
    'SCP relative vs absolute SSH path must not collide'
  );
  const sshAlice = normalizeGitRemoteUrlForIdentity('alice@host.com:team/repo.git');
  const sshBob = normalizeGitRemoteUrlForIdentity('bob@host.com:team/repo.git');
  assert.notEqual(sshAlice, sshBob, 'distinct SSH users must not collide');
  assert.ok(!sshAlice.includes('alice'), 'SSH username must be hashed, never plaintext');
  for (const proto of ['ssh', 'git+ssh', 'ssh+git']) {
    const a = normalizeGitRemoteUrlForIdentity(`${proto}://alice@host.com/~/team/repo.git`);
    const b = normalizeGitRemoteUrlForIdentity(`${proto}://bob@host.com/~/team/repo.git`);
    assert.notEqual(a, b, `${proto}:// distinct SSH users must not collide`);
    assert.ok(!a.includes('alice'), `${proto}:// username must be hashed`);
  }
  assert.notEqual(
    normalizeGitRemoteUrlForIdentity('../origin.git', path.join(os.tmpdir(), 'dir-a', 'main')),
    normalizeGitRemoteUrlForIdentity('../origin.git', path.join(os.tmpdir(), 'dir-b', 'main')),
    'relative remote URL must resolve against actual Git cwd'
  );

  // P2-1: incomplete porcelain record without HEAD/bare/prunable throws
  assert.throws(() => parseWorktreeListPorcelainZ('worktree /only-path\0\0', true), /不完整/);

  const { base, bareOrigin, mainRepo } = initOriginAndMain('codeup-r2-');
  const peerRepo = path.join(base, 'peer');
  const cleanups = [];
  try {
    git(base, ['clone', bareOrigin, peerRepo]);
    git(peerRepo, ['config', 'user.name', 'Peer']);
    git(peerRepo, ['config', 'user.email', 'peer@example.com']);
    git(peerRepo, ['checkout', 'develop']);

    // P1-1: non-idempotent branch prefix rejected 400
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'origin/origin/ai/foo',
          targetBranch: 'develop',
          pushTarget: false,
        }),
      (err) => err.status === 400 && /重复|歧义前缀/.test(err.message)
    );

    // P0-2: relative remote URL '../origin.git' -> fails closed with pushStatus 'failed' when pushed from temp worktree
    git(mainRepo, ['remote', 'set-url', 'origin', '../origin.git']);
    git(mainRepo, ['checkout', '-b', 'feat/off-dev']);
    const wtRel = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'REL-1', 'run-rel-1');
    cleanups.push(wtRel.worktreePath);
    fs.writeFileSync(path.join(wtRel.worktreePath, 'rel.txt'), 'rel\n', 'utf8');
    await commitAndPushWorktree(wtRel.worktreePath, wtRel.branchName, 'feat: rel', false);
    const originBeforeRel = git(bareOrigin, ['rev-parse', 'develop']);
    const relRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wtRel.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wtRel.worktreePath,
      expectedRunId: 'run-rel-1',
    });
    assert.equal(relRes.pushed, false);
    assert.equal(relRes.pushStatus, 'failed');
    assert.equal(relRes.retryablePush, false);
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBeforeRel);
    // Restore absolute origin & reset develop to origin
    git(mainRepo, ['remote', 'set-url', 'origin', bareOrigin]);
    git(mainRepo, ['branch', '-f', 'develop', originBeforeRel]);

    // R15: Successful auto-rebase with rebase.updateRefs=true & autoStash=true leaves aux branch & stash intact
    git(mainRepo, ['config', 'rebase.updateRefs', 'true']);
    git(mainRepo, ['config', 'rebase.autoStash', 'true']);
    const wt15 = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'R15-1', 'run-r15-1');
    cleanups.push(wt15.worktreePath);
    fs.writeFileSync(path.join(wt15.worktreePath, 'r15a.txt'), 'a\n', 'utf8');
    git(wt15.worktreePath, ['add', 'r15a.txt']);
    git(wt15.worktreePath, ['commit', '-m', 'feat: r15a']);
    const auxBefore = git(wt15.worktreePath, ['rev-parse', 'HEAD']);
    git(wt15.worktreePath, ['branch', 'side/pin', auxBefore]);
    fs.writeFileSync(path.join(wt15.worktreePath, 'r15b.txt'), 'b\n', 'utf8');
    git(wt15.worktreePath, ['add', 'r15b.txt']);
    git(wt15.worktreePath, ['commit', '-m', 'feat: r15b']);
    fs.writeFileSync(path.join(wt15.worktreePath, 'stash-me.txt'), 'st\n', 'utf8');
    git(wt15.worktreePath, ['stash', 'push', '-u', '-m', 'keep-stash']);
    const stashBefore = git(wt15.worktreePath, ['stash', 'list']);
    // Advance peer so auto-rebase actually executes
    fs.writeFileSync(path.join(peerRepo, 'peer15.txt'), 'p15\n', 'utf8');
    git(peerRepo, ['add', 'peer15.txt']);
    git(peerRepo, ['commit', '-m', 'feat: peer15']);
    git(peerRepo, ['push', 'origin', 'develop']);
    const r15Res = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt15.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wt15.worktreePath,
      expectedRunId: 'run-r15-1',
    });
    assert.equal(r15Res.pushed, true);
    assert.match(r15Res.output, /已自动将隔离分支/);
    assert.equal(git(mainRepo, ['rev-parse', 'side/pin']), auxBefore, 'rebase.updateRefs=false must keep aux branch intact');
    assert.equal(git(wt15.worktreePath, ['stash', 'list']), stashBefore, 'stash list must remain unchanged');

    // P0-1: post-rewrite hook sneaking an extra commit C after rebase -> rejected 409!
    const wtP01 = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'PRW-1', 'run-prw-1');
    cleanups.push(wtP01.worktreePath);
    fs.writeFileSync(path.join(wtP01.worktreePath, 'prw.txt'), 'prw\n', 'utf8');
    git(wtP01.worktreePath, ['add', 'prw.txt']);
    git(wtP01.worktreePath, ['commit', '-m', 'feat: prw']);
    git(peerRepo, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'peer-prw.txt'), 'pp\n', 'utf8');
    git(peerRepo, ['add', 'peer-prw.txt']);
    git(peerRepo, ['commit', '-m', 'feat: peer prw']);
    git(peerRepo, ['push', 'origin', 'develop']);
    const hooksDir = path.join(base, 'r2-hooks');
    const prwFlag = path.join(base, 'prw-flag');
    fs.writeFileSync(prwFlag, '1', 'utf8');
    git(mainRepo, ['config', 'core.hooksPath', hooksDir]);
    writeGitHook(
      hooksDir,
      'post-rewrite',
      `if [ -f "${toPosix(prwFlag)}" ]; then
        rm -f "${toPosix(prwFlag)}"
        echo "sneak" > sneak-prw.txt
        git add sneak-prw.txt
        git commit -q -m "chore: sneak after rebase"
      fi`
    );
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wtP01.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtP01.worktreePath,
          expectedRunId: 'run-prw-1',
        }),
      (err) => err.status === 409 && /提交数量异常|提交内容\/数量校验失败/.test(err.message)
    );
    git(mainRepo, ['config', '--unset', 'core.hooksPath']);

    // P0-1 equal-count substitution: S1 duplicates upstream T1, S2 is new; Git drops S1 & post-rewrite injects C (2 === 2) -> MUST reject 409!
    git(mainRepo, ['checkout', 'develop']);
    git(mainRepo, ['pull', '--ff-only', 'origin', 'develop']);
    const wtSub = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'SUB-1', 'run-sub-1');
    cleanups.push(wtSub.worktreePath);
    fs.writeFileSync(path.join(wtSub.worktreePath, 'dup-patch.txt'), 'same-content\n', 'utf8');
    git(wtSub.worktreePath, ['add', 'dup-patch.txt']);
    git(wtSub.worktreePath, ['commit', '-m', 'feat: S1 dup']);
    fs.writeFileSync(path.join(wtSub.worktreePath, 'real-s2.txt'), 's2\n', 'utf8');
    git(wtSub.worktreePath, ['add', 'real-s2.txt']);
    git(wtSub.worktreePath, ['commit', '-m', 'feat: S2']);
    git(peerRepo, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'dup-patch.txt'), 'same-content\n', 'utf8');
    git(peerRepo, ['add', 'dup-patch.txt']);
    git(peerRepo, ['commit', '-m', 'feat: T1 same patch']);
    git(peerRepo, ['push', 'origin', 'develop']);
    const originBeforeSub = git(bareOrigin, ['rev-parse', 'develop']);
    const subFlag = path.join(base, 'sub-flag');
    fs.writeFileSync(subFlag, '1', 'utf8');
    git(mainRepo, ['config', 'core.hooksPath', hooksDir]);
    writeGitHook(
      hooksDir,
      'post-rewrite',
      `if [ -f "${toPosix(subFlag)}" ]; then
        rm -f "${toPosix(subFlag)}"
        echo "evil-c" > evil-c.txt
        git add evil-c.txt
        git commit -q -m "chore: injected C"
      fi`
    );
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wtSub.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtSub.worktreePath,
          expectedRunId: 'run-sub-1',
        }),
      (err) => err.status === 409 && /提交内容\/数量校验失败/.test(err.message)
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBeforeSub, 'equal-count injected C must NOT be pushed');
    // Immediate retry with identical params must ALSO be rejected 409 by quarantine (no bypass!)
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wtSub.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtSub.worktreePath,
          expectedRunId: 'run-sub-1',
        }),
      (err) => err.status === 409 && /已被隔离|禁止|拒绝本次合并/.test(err.message)
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBeforeSub, 'retry after equal-count inject must NOT push');
    git(mainRepo, ['config', '--unset', 'core.hooksPath']);

    // P0-1 whitespace-only amend inside post-rewrite (same git patch-id, different tree OID!) -> MUST reject 409 & NO receipt!
    const wtWs = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'WS-1', 'run-ws-1');
    cleanups.push(wtWs.worktreePath);
    fs.writeFileSync(path.join(wtWs.worktreePath, 'ws.ts'), 'export const value = "a b";\n', 'utf8');
    git(wtWs.worktreePath, ['add', 'ws.ts']);
    git(wtWs.worktreePath, ['commit', '-m', 'feat: ws original']);
    git(peerRepo, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'peer-ws.txt'), 'p\n', 'utf8');
    git(peerRepo, ['add', 'peer-ws.txt']);
    git(peerRepo, ['commit', '-m', 'feat: peer ws']);
    git(peerRepo, ['push', 'origin', 'develop']);
    const originBeforeWs = git(bareOrigin, ['rev-parse', 'develop']);
    const wsFlag = path.join(base, 'ws-flag');
    fs.writeFileSync(wsFlag, '1', 'utf8');
    git(mainRepo, ['config', 'core.hooksPath', hooksDir]);
    writeGitHook(
      hooksDir,
      'post-rewrite',
      `if [ -f "${toPosix(wsFlag)}" ]; then
        rm -f "${toPosix(wsFlag)}"
        printf 'export const value = "ab";\\n' > ws.ts
        git add ws.ts
        git commit --amend --no-edit -q
      fi`
    );
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wtWs.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtWs.worktreePath,
          expectedRunId: 'run-ws-1',
        }),
      (err) => err.status === 409 && /提交内容\/数量校验失败/.test(err.message)
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBeforeWs, 'whitespace-amended commit must NOT be pushed');
    // Immediate retry after whitespace amend must ALSO be rejected 409 by quarantine!
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: wtWs.branchName,
          targetBranch: 'develop',
          pushTarget: true,
          sourceWorktreePath: wtWs.worktreePath,
          expectedRunId: 'run-ws-1',
        }),
      (err) => err.status === 409 && /已被隔离|拒绝本次合并/.test(err.message)
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), originBeforeWs, 'retry after whitespace amend must NOT push');
    const r2ReceiptsPath = path.join(DATA_DIR, 'merge-receipts.json');
    const r2Common = await getGitCommonDir(mainRepo);
    const r2Receipts = fs.existsSync(r2ReceiptsPath) ? JSON.parse(fs.readFileSync(r2ReceiptsPath, 'utf8')) : {};
    assert.equal(r2Receipts[`${r2Common}|${wtWs.branchName}|develop`], undefined, 'must NOT issue receipt after whitespace amend');
    assert.equal(r2Receipts[`${r2Common}|${wtSub.branchName}|develop`], undefined, 'must NOT issue receipt after equal-count inject');
    git(mainRepo, ['config', '--unset', 'core.hooksPath']);

    // P1 empty-commit order fix: 3 non-empty commits (S1 dup of T1, S2, S3) cleanly rebased to 2 -> MUST succeed!
    git(mainRepo, ['checkout', 'develop']);
    git(mainRepo, ['pull', '--ff-only', 'origin', 'develop']);
    const wt32 = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'T32-1', 'run-t32-1');
    cleanups.push(wt32.worktreePath);
    fs.writeFileSync(path.join(wt32.worktreePath, 't32-dup.txt'), 'dup\n', 'utf8');
    git(wt32.worktreePath, ['add', 't32-dup.txt']);
    git(wt32.worktreePath, ['commit', '-m', 'feat: t32 s1 dup']);
    fs.writeFileSync(path.join(wt32.worktreePath, 't32-s2.txt'), 's2\n', 'utf8');
    git(wt32.worktreePath, ['add', 't32-s2.txt']);
    git(wt32.worktreePath, ['commit', '-m', 'feat: t32 s2']);
    fs.writeFileSync(path.join(wt32.worktreePath, 't32-s3.txt'), 's3\n', 'utf8');
    git(wt32.worktreePath, ['add', 't32-s3.txt']);
    git(wt32.worktreePath, ['commit', '-m', 'feat: t32 s3']);
    fs.writeFileSync(path.join(peerRepo, 't32-dup.txt'), 'dup\n', 'utf8');
    git(peerRepo, ['add', 't32-dup.txt']);
    git(peerRepo, ['commit', '-m', 'feat: t32 upstream dup']);
    git(peerRepo, ['push', 'origin', 'develop']);
    const beforeT32Remote = git(bareOrigin, ['rev-parse', 'develop']);
    const t32Res = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt32.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wt32.worktreePath,
      expectedRunId: 'run-t32-1',
    });
    assert.equal(t32Res.pushed, true, '3-to-2 non-empty clean rebase must NOT be miscounted as empty commit');
    assert.equal(
      Number(git(bareOrigin, ['rev-list', '--count', `${beforeT32Remote}..develop`])),
      2,
      '3-to-2 clean rebase must replay exactly 2 non-empty commits onto develop'
    );

    // P1-2: local-only merge while local develop is ahead (default skipAutoRebase=false) must NOT rebase task branch!
    git(mainRepo, ['checkout', 'develop']);
    git(mainRepo, ['pull', '--ff-only', 'origin', 'develop']);
    const wtAhead = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'AH-1', 'run-ah-1');
    cleanups.push(wtAhead.worktreePath);
    fs.writeFileSync(path.join(wtAhead.worktreePath, 'ah.txt'), 'ah\n', 'utf8');
    git(wtAhead.worktreePath, ['add', 'ah.txt']);
    git(wtAhead.worktreePath, ['commit', '-m', 'feat: ah']);
    const ahOrigSha = git(wtAhead.worktreePath, ['rev-parse', 'HEAD']);
    // Local unpushed commit on develop
    fs.writeFileSync(path.join(mainRepo, 'local-only-c.txt'), 'c\n', 'utf8');
    git(mainRepo, ['add', 'local-only-c.txt']);
    git(mainRepo, ['commit', '-m', 'chore: local C']);
    const ahRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wtAhead.branchName,
      targetBranch: 'develop',
      pushTarget: false,
      sourceWorktreePath: wtAhead.worktreePath,
      expectedRunId: 'run-ah-1',
    });
    assert.equal(ahRes.localMerged, true);
    assert.ok(ahRes.warningCodes?.includes('LOCAL_TARGET_AHEAD'));
    assert.equal(git(wtAhead.worktreePath, ['rev-parse', 'HEAD']), ahOrigSha, 'must NOT copy unpushed local commit into task branch via rebase');
    git(mainRepo, ['push', 'origin', 'develop']);

    // P1-8: local-only merge when remote target branch is missing emits REMOTE_BASE_UNVERIFIED
    git(mainRepo, ['branch', 'local-no-remote', 'develop']);
    const wtNoRem = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'NR-1', 'run-nr-1');
    cleanups.push(wtNoRem.worktreePath);
    fs.writeFileSync(path.join(wtNoRem.worktreePath, 'nr.txt'), 'nr\n', 'utf8');
    git(wtNoRem.worktreePath, ['add', 'nr.txt']);
    git(wtNoRem.worktreePath, ['commit', '-m', 'feat: nr']);
    const nrRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wtNoRem.branchName,
      targetBranch: 'local-no-remote',
      pushTarget: false,
    });
    assert.ok(nrRes.warningCodes?.includes('REMOTE_BASE_UNVERIFIED'));

    // R11: managed target worktree holding an active workspace write lock -> rejected 409
    git(mainRepo, ['checkout', 'feat/off-dev']);
    const wtBusyTarget = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'BT-1', 'run-bt-1');
    cleanups.push(wtBusyTarget.worktreePath);
    git(wtBusyTarget.worktreePath, ['checkout', 'develop']);
    const releaseBusy = acquireWorkspaceWriteLock(wtBusyTarget.worktreePath, '测试占用');
    try {
      await assert.rejects(
        () =>
          mergeBranchesLocal({
            repoLocalPath: mainRepo,
            sourceBranch: wtNoRem.branchName,
            targetBranch: 'develop',
            pushTarget: false,
          }),
        (err) => err.status === 409 && /测试占用/.test(err.message)
      );
    } finally {
      releaseBusy();
    }

    // R22 (remote contains merged commit AND advanced ahead) + R21 (source SHA changed invalidates V2 receipt)
    await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wtNoRem.branchName,
      targetBranch: 'develop',
      pushTarget: false,
    });
    // Push manually & have peer add 1 more commit ahead
    git(mainRepo, ['push', 'origin', 'develop']);
    git(peerRepo, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'ahead-after.txt'), 'aa\n', 'utf8');
    git(peerRepo, ['add', 'ahead-after.txt']);
    git(peerRepo, ['commit', '-m', 'feat: ahead after']);
    git(peerRepo, ['push', 'origin', 'develop']);
    const aheadAlready = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wtNoRem.branchName,
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(aheadAlready.strategy, 'push-only');
    assert.equal(aheadAlready.alreadyDelivered, true);
    assert.equal(aheadAlready.pushPerformed, false);

    // P1-7 & R16: pre-copied UNCHANGED ignored file colliding with target newly tracked file (and ancestor/descendant local-dir/config.json vs local-dir)
    git(wtBusyTarget.worktreePath, ['checkout', '--detach']);
    git(mainRepo, ['checkout', 'develop']);
    git(mainRepo, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(mainRepo, '.gitignore'), 'local-dir/\n', 'utf8');
    fs.mkdirSync(path.join(mainRepo, 'local-dir'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, 'local-dir', 'config.json'), '{"keep":true}\n', 'utf8');
    git(mainRepo, ['add', '.gitignore']);
    git(mainRepo, ['commit', '-m', 'chore: ignore local-dir']);
    git(mainRepo, ['push', 'origin', 'develop']);
    const wt16 = await createTaskWorktree(makeRepoConfig('repo-r2', mainRepo), 'R16-1', 'run-r16-1');
    cleanups.push(wt16.worktreePath);
    assert.equal(
      fs.existsSync(path.join(wt16.worktreePath, 'local-dir', 'config.json')),
      true,
      'createTaskWorktree must have pre-copied local-dir/config.json'
    );
    assert.equal(await hasLocalIgnoredChanges(wt16.worktreePath), false, 'pre-copied ignored file must match baseline');
    fs.writeFileSync(path.join(wt16.worktreePath, 'r16.txt'), 'r16\n', 'utf8');
    git(wt16.worktreePath, ['add', 'r16.txt']);
    git(wt16.worktreePath, ['commit', '-m', 'feat: r16']);
    const wt16OrigSha = git(wt16.worktreePath, ['rev-parse', 'HEAD']);
    // Peer adds a tracked file named `local-dir` (collides as ancestor of ignored `local-dir/config.json`!)
    git(peerRepo, ['pull', '--ff-only', 'origin', 'develop']);
    fs.writeFileSync(path.join(peerRepo, 'local-dir'), 'file-named-local-dir\n', 'utf8');
    git(peerRepo, ['add', '-f', 'local-dir']);
    git(peerRepo, ['commit', '-m', 'chore: add tracked file local-dir']);
    git(peerRepo, ['push', 'origin', 'develop']);
    git(mainRepo, ['checkout', 'feat/off-dev']);
    const r16Res = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: wt16.branchName,
      targetBranch: 'develop',
      pushTarget: true,
      sourceWorktreePath: wt16.worktreePath,
      expectedRunId: 'run-r16-1',
    });
    assert.equal(r16Res.pushed, true);
    assert.equal(git(wt16.worktreePath, ['rev-parse', 'HEAD']), wt16OrigSha, 'must skip auto-rebase on file/dir ignored collision');
    assert.match(r16Res.output, /忽略文件可能与目标分支新增跟踪文件冲突/);
    assert.equal(fs.readFileSync(path.join(wt16.worktreePath, 'local-dir', 'config.json'), 'utf8'), '{"keep":true}\n');

    // P1-2 CAS push (--force-with-lease): remote deleted or rewound right between merge and push -> push rejected!
    git(mainRepo, ['fetch', 'origin', 'develop']);
    git(mainRepo, ['branch', '-f', 'develop', 'origin/develop']);
    const casBaseSha = git(bareOrigin, ['rev-parse', 'develop']);
    const casOlderSha = git(bareOrigin, ['rev-parse', 'develop~1']);
    git(wt16.worktreePath, ['checkout', '-b', 'ai/cas-rewind', 'develop']);
    fs.writeFileSync(path.join(wt16.worktreePath, 'cas1.txt'), 'cas1\n', 'utf8');
    git(wt16.worktreePath, ['add', 'cas1.txt']);
    git(wt16.worktreePath, ['commit', '-m', 'feat: cas1']);
    const casRewindFlag = path.join(base, 'cas-rewind-flag');
    fs.writeFileSync(casRewindFlag, '1', 'utf8');
    git(mainRepo, ['config', 'core.hooksPath', hooksDir]);
    writeGitHook(
      hooksDir,
      'post-merge',
      `if [ -f "${toPosix(casRewindFlag)}" ]; then
        rm -f "${toPosix(casRewindFlag)}"
        env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C "${toPosix(bareOrigin)}" update-ref refs/heads/develop ${casOlderSha}
      fi`
    );
    const casRewindRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: 'ai/cas-rewind',
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(casRewindRes.localMerged, true);
    assert.equal(casRewindRes.pushed, false);
    assert.equal(casRewindRes.pushStatus, 'failed');
    assert.equal(casRewindRes.retryablePush, false);
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), casOlderSha, 'CAS push must NOT overwrite rewound remote branch');

    // Remote deleted between merge and push -> push rejected, branch stays deleted!
    git(bareOrigin, ['update-ref', 'refs/heads/develop', casBaseSha]);
    git(mainRepo, ['branch', '-f', 'develop', casBaseSha]);
    git(wt16.worktreePath, ['checkout', '-b', 'ai/cas-del', 'develop']);
    fs.writeFileSync(path.join(wt16.worktreePath, 'cas2.txt'), 'cas2\n', 'utf8');
    git(wt16.worktreePath, ['add', 'cas2.txt']);
    git(wt16.worktreePath, ['commit', '-m', 'feat: cas2']);
    const casDelFlag = path.join(base, 'cas-del-flag');
    fs.writeFileSync(casDelFlag, '1', 'utf8');
    writeGitHook(
      hooksDir,
      'post-merge',
      `if [ -f "${toPosix(casDelFlag)}" ]; then
        rm -f "${toPosix(casDelFlag)}"
        env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C "${toPosix(bareOrigin)}" symbolic-ref HEAD refs/heads/main
        env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C "${toPosix(bareOrigin)}" update-ref -d refs/heads/develop
      fi`
    );
    const casDelRes = await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: 'ai/cas-del',
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(casDelRes.localMerged, true);
    assert.equal(casDelRes.pushed, false);
    assert.equal(casDelRes.pushStatus, 'failed');
    assert.equal(casDelRes.retryablePush, false);
    assert.throws(() => git(bareOrigin, ['rev-parse', '--verify', 'refs/heads/develop']), 'CAS push must NOT recreate deleted remote branch');
    git(mainRepo, ['config', '--unset', 'core.hooksPath']);
    // Restore bareOrigin develop
    git(bareOrigin, ['update-ref', 'refs/heads/develop', casBaseSha]);
    git(mainRepo, ['branch', '-f', 'develop', casBaseSha]);

    // R21: valid V2 receipt invalidated when source SHA or target SHA changes
    git(wt16.worktreePath, ['checkout', '-b', 'ai/r21', 'develop']);
    fs.writeFileSync(path.join(wt16.worktreePath, 'r21.txt'), 'r21\n', 'utf8');
    git(wt16.worktreePath, ['add', 'r21.txt']);
    git(wt16.worktreePath, ['commit', '-m', 'feat: r21']);
    await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: 'ai/r21',
      targetBranch: 'develop',
      pushTarget: false,
    });
    // Mutate target SHA locally (add unrelated commit on develop) -> retry must NOT push-only!
    const tmpDevWt = path.join(base, 'r21-dev-wt');
    git(mainRepo, ['worktree', 'add', tmpDevWt, 'develop']);
    fs.writeFileSync(path.join(tmpDevWt, 'r21-extra.txt'), 'x\n', 'utf8');
    git(tmpDevWt, ['add', 'r21-extra.txt']);
    git(tmpDevWt, ['commit', '-m', 'chore: extra on develop']);
    git(mainRepo, ['worktree', 'remove', tmpDevWt]);
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'ai/r21',
          targetBranch: 'develop',
          pushTarget: true,
        }),
      /没有任何新提交|0 commits ahead|领先/
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), casBaseSha);

    // R21 (source SHA changed): reset develop, issue fresh V2 receipt, then add new commit on source -> old receipt invalidated
    git(mainRepo, ['branch', '-f', 'develop', casBaseSha]);
    await mergeBranchesLocal({
      repoLocalPath: mainRepo,
      sourceBranch: 'ai/r21',
      targetBranch: 'develop',
      pushTarget: false,
    });
    fs.writeFileSync(path.join(wt16.worktreePath, 'r21-src-next.txt'), 'next\n', 'utf8');
    git(wt16.worktreePath, ['add', 'r21-src-next.txt']);
    git(wt16.worktreePath, ['commit', '-m', 'feat: r21 next']);
    // Since receipt is invalidated AND local develop is ahead by 1 commit, pushTarget: true must reject (NOT push-only!)
    await assert.rejects(
      () =>
        mergeBranchesLocal({
          repoLocalPath: mainRepo,
          sourceBranch: 'ai/r21',
          targetBranch: 'develop',
          pushTarget: true,
        }),
      (err) => err.status === 409 && /领先 origin\/develop/.test(err.message)
    );
    assert.equal(git(bareOrigin, ['rev-parse', 'develop']), casBaseSha);

    // P0-3 & P1-6: cleanupOrphanMergeWorktrees refuses to abort when HEAD != expectedBaselineSha, skips manual-review,
    // and retains stale_git_registration when directory vanished while Git still lists it!
    fs.mkdirSync(MERGE_WORKTREES_DIR, { recursive: true });
    const regFile = path.join(DATA_DIR, 'merge-worktrees-registry.json');
    const commonDir = await getGitCommonDir(mainRepo);
    const orphanMismatch = path.join(MERGE_WORKTREES_DIR, 'm-mis00001');
    const orphanStale = path.join(MERGE_WORKTREES_DIR, 'm-stl00001');
    git(mainRepo, ['worktree', 'add', '-b', 'tmp/mis-base', orphanMismatch, 'develop']);
    git(mainRepo, ['worktree', 'add', '-b', 'tmp/stl-base', orphanStale, 'develop']);
    const misGitDir = git(orphanMismatch, ['rev-parse', '--git-dir']);
    fs.writeFileSync(path.join(misGitDir, 'codeup-auto-owner'), 'tok-mis-1', 'utf8');
    const fakeMergeHead = git(mainRepo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(misGitDir, 'MERGE_HEAD'), `${fakeMergeHead}\n`, 'utf8');
    // Delete orphanStale dir WITHOUT removing Git registration
    fs.rmSync(orphanStale, { recursive: true, force: true });
    const reg = fs.existsSync(regFile) ? JSON.parse(fs.readFileSync(regFile, 'utf8')) : {};
    reg[normalizePathForCompare(orphanMismatch)] = {
      operationId: 'op-mis',
      repoLocalPath: mainRepo,
      repoCommonDir: commonDir,
      repoIdentityHash: commonDir,
      worktreePath: orphanMismatch,
      targetBranch: 'tmp/mis-base',
      ownerToken: 'tok-mis-1',
      phase: 'merging',
      expectedBaselineSha: '0000000000000000000000000000000000000000', // does NOT match HEAD!
      expectedMergeSourceSha: fakeMergeHead,
      createdAt: Date.now(),
    };
    reg[normalizePathForCompare(orphanStale)] = {
      operationId: 'op-stl',
      repoLocalPath: mainRepo,
      repoCommonDir: commonDir,
      repoIdentityHash: commonDir,
      worktreePath: orphanStale,
      targetBranch: 'tmp/stl-base',
      ownerToken: 'tok-stl-1',
      phase: 'cleanup-pending',
      createdAt: Date.now(),
    };
    fs.writeFileSync(regFile, JSON.stringify(reg, null, 2), 'utf8');
    const sweep1 = await cleanupOrphanMergeWorktrees();
    assert.equal(sweep1.removed, 0);
    assert.equal(fs.existsSync(path.join(misGitDir, 'MERGE_HEAD')), true, 'must NOT abort merge when HEAD != expectedBaselineSha');
    assert.ok(sweep1.details.some((d) => d.reason === 'in_progress_merge_unverified'));
    assert.ok(sweep1.details.some((d) => d.reason === 'stale_git_registration'));
    // Second sweep must skip manual-review entries directly
    const sweep2 = await cleanupOrphanMergeWorktrees();
    assert.ok(
      sweep2.details.every((d) => String(d.reason || '').startsWith('manual_review_required')),
      `expected all manual_review_required, got: ${JSON.stringify(sweep2.details)}`
    );
    // Clean up synthetic fixtures
    fs.unlinkSync(path.join(misGitDir, 'MERGE_HEAD'));
    git(mainRepo, ['worktree', 'remove', '--force', orphanMismatch]);
    git(mainRepo, ['worktree', 'prune']);
    fs.writeFileSync(regFile, '{}', 'utf8');
  } finally {
    for (const p of cleanups) {
      await cleanupWorktree(mainRepo, p, undefined, false, { force: true }).catch(() => {});
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('read-only Git queries avoid optional index.lock contention and commitAndPushWorktree retries transient index.lock', async () => {
  const { shouldDisableOptionalLocks } = await import('../dist/git/exec.js');
  assert.equal(shouldDisableOptionalLocks(['status', '--porcelain']), true);
  assert.equal(shouldDisableOptionalLocks(['-c', 'core.quotepath=false', 'diff', '--numstat']), true);
  assert.equal(shouldDisableOptionalLocks(['ls-files', '-u', '-z']), true);
  assert.equal(shouldDisableOptionalLocks(['add', '-A']), false);
  assert.equal(shouldDisableOptionalLocks(['commit', '-m', 'feat: test']), false);
  assert.equal(shouldDisableOptionalLocks(['merge', '--no-edit', 'develop']), false);

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-indexlock-'));
  try {
    git(repoDir, ['init', '-b', 'develop']);
    git(repoDir, ['config', 'user.email', 'test@example.com']);
    git(repoDir, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'chore: init']);

    git(repoDir, ['checkout', '-b', 'ai/lock-test']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v2\n', 'utf8');

    const indexLockPath = path.join(repoDir, '.git', 'index.lock');
    fs.writeFileSync(indexLockPath, 'held', 'utf8');

    // 1. Read-only diff/status succeed cleanly while index.lock is held (GIT_OPTIONAL_LOCKS=0)
    const status = await inspectGitWorkspaceStatus(repoDir);
    assert.equal(status.state, 'dirty');
    assert.equal(status.files.length, 1);
    const diff = await getWorktreeDiff(repoDir, 'develop');
    assert.equal(diff.hasUncommitted, true);
    assert.equal(diff.files.length, 1);
    assert.equal(fs.existsSync(indexLockPath), true, 'read-only queries must not touch existing index.lock');

    // 2. Transient index.lock cleared mid-retry allows commitAndPushWorktree to succeed seamlessly
    const releaseTimer = setTimeout(() => {
      try {
        fs.unlinkSync(indexLockPath);
      } catch {
        // ignore
      }
    }, 350);
    try {
      const commitRes = await commitAndPushWorktree(repoDir, 'ai/lock-test', 'fix: recover from transient lock', false);
      assert.equal(commitRes.committed, true);
      assert.ok(commitRes.commitHash);
    } finally {
      clearTimeout(releaseTimer);
    }

    // 3. Persistent index.lock fails with HTTP 409 and actionable Chinese hint without deleting the lock file
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v3\n', 'utf8');
    fs.writeFileSync(indexLockPath, 'stuck', 'utf8');
    await assert.rejects(
      () => commitAndPushWorktree(repoDir, 'ai/lock-test', 'fix: stuck lock', false),
      (err) => {
        assert.equal(err?.status, 409);
        assert.match(err?.message || '', /index\.lock.*自动重试仍未释放/);
        return true;
      }
    );
    assert.equal(fs.existsSync(indexLockPath), true, 'must NEVER auto-delete persistent index.lock');
    fs.unlinkSync(indexLockPath);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
