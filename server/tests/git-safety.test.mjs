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
  DEFAULT_QUICK_PROMPT_PRESETS,
  DEFAULT_REVIEW_PROMPT_PRESETS,
  isHardProtectedBranch,
  isProtectedBranch,
  isReleaseBranch,
  parseQuickPromptPresets,
  sanitizeQuickPromptPresets,
  WORKTREES_DIR,
} = await import('../dist/config.js');
const {
  assertWorktreeBranchMatch,
  cleanupWorktree,
  commitAndPushWorktree,
  createTaskWorktree,
  detectWorktreeProjectDeps,
  findLinkedNodeModulesInWorktree,
  getGitHeadOid,
  getWorktreeDiff,
  hasDirtyWorktree,
  isGitAncestor,
  isLinkedWorktreeDir,
  isSafeBranchName,
  isValidConventionalCommitMessage,
  isWorktreeCommitEditMsgHookError,
  isolateWorktreeNodeModules,
  mergeBranchesLocal,
  parseLocalFileHref,
  prepareDirectWorkspace,
  resolveAllowedRunLocalFile,
  resolveEffectiveWorktreeDepsMode,
  revertWorktreeFile,
  runGit,
} = await import('../dist/git/service.js');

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
