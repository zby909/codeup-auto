import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  isHardProtectedBranch,
  isProtectedBranch,
  isReleaseBranch,
} from '../dist/config.js';
import {
  commitAndPushWorktree,
  getWorktreeDiff,
  isSafeBranchName,
  mergeBranchesLocal,
  revertWorktreeFile,
} from '../dist/git/service.js';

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
