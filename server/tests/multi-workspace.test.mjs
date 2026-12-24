import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-multi-ws-'));
process.env.CODEUP_DATA_DIR = tmpDataDir;
delete process.env.CODEUP_DB_PATH;

const {
  RUN_ASSETS_DIR,
  WORKTREES_DIR,
  ensureDataDirs,
  normalizePathForCompare,
  parseQuickPromptPresets,
  sanitizeQuickPromptPresets,
} = await import('../dist/config.js');
ensureDataDirs();

const {
  commitRecreatedWorkspaces,
  countRunsByRepoId,
  createRunRecord,
  deleteRepo,
  deleteYunxiaoProfile,
  getRunById,
  listRunsWithWorktree,
  listRunWorkspaces,
  replaceRunWorkspaces,
  saveSettings,
  updateRunRecord,
  updateRunWorkspace,
  upsertRepo,
  upsertYunxiaoProfile,
} = await import('../dist/db/index.js');
const { sanitizeRunForClient } = await import('../dist/runners/stream-hub.js');
const {
  computeShouldAutoCompleteRun,
  generateRunVsCodeWorkspaceFile,
  getEffectiveWorkspacePath,
  invalidateModifiedWorkspaceDeliveries,
  parseOptionalWorkspaceId,
  parseStrictLinkedWorkspacesInput,
  precheckWritableRunWorkspaces,
  resolveRunExecutionRoots,
  resolveRunWorkspaces,
  sanitizeLinkedWorkspacePrefs,
  snapshotReferenceRoots,
  validateAndPlanRunWorkspaces,
  validateExecutionRootIsolation,
  verifyReferenceRootsUnchanged,
} = await import('../dist/runners/workspaces.js');
const {
  activeHandles,
  acquireRunControlLock,
  acquireWorkspaceWriteLock,
  acquireWorkspaceWriteLocks,
  createPendingHandle,
  hasActiveDirectRunOnRepo,
  hasActiveRunForRepo,
  isRepoMergeActive,
} = await import('../dist/runners/runtime-state.js');
const { clearYunxiaoCache, getWorkitemDetail, normalizeWorkitemActivities } = await import('../dist/yunxiao/client.js');
const { parseYunxiaoRichText } = await import('../dist/yunxiao/richtext.js');
const {
  deriveCliWritableRootsWithScreenshots,
  ensureRunScreenshotsDir,
  getVerifiedRunScreenshotsDir,
} = await import('../dist/runners/context-sync.js');
const { extractSameRunAssetsRelativeSubpath } = await import('../dist/run-assets.js');
const { buildCodexExecArgs } = await import('../dist/runners/codex.js');
const { buildClaudeExecArgs } = await import('../dist/runners/claude.js');
const { serializeTomlStringArray } = await import('../dist/runners/types.js');
const { buildFollowupPrompt, buildInitialPrompt } = await import('../dist/runners/prompt.js');
const { collectMultiWorkspaceDiff } = await import('../dist/runners/cross-review.js');
const {
  cleanupWorktree,
  createMultiTaskWorktrees,
  createTaskWorktree,
  getRepoIdentityFingerprint,
  getWorktreeRegistryEntry,
  resolveAllowedRunLocalFile,
} = await import('../dist/git/service.js');
const {
  getStorageOverview,
  removeStorageWorktree,
  StorageActionError,
  tryBatchCleanupWorktree,
} = await import('../dist/storage/service.js');
const {
  listRunScreenshots,
  readEmbeddableRunScreenshots,
  resolveRunScreenshotsOpenTarget,
} = await import('../dist/testing/service.js');
const { runsRouter } = await import('../dist/routes/runs.js');
const { yunxiaoRouter } = await import('../dist/routes/yunxiao.js');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-multi-ws-repos-'));

test.after(() => {
  try {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  } catch {
    // ignore Windows cleanup race
  }
  try {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  } catch {
    // ignore Windows cleanup race
  }
});

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createGitRepoWithOrigin(name, baseBranch = 'develop') {
  const bareDir = path.join(scratchRoot, `${name}-origin.git`);
  const repoDir = path.join(scratchRoot, name);
  fs.mkdirSync(bareDir, { recursive: true });
  git(bareDir, ['init', '--bare']);

  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', baseBranch]);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test Bot']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'init']);
  git(repoDir, ['remote', 'add', 'origin', bareDir]);
  git(repoDir, ['push', '-u', 'origin', baseBranch]);
  return { bareDir, repoDir };
}

function registerRepo(id, name, localPath, opts = {}) {
  const rec = {
    id,
    name,
    local_path: localPath,
    is_git: opts.isGit !== false,
    base_branch: opts.isGit === false ? '' : opts.baseBranch || 'develop',
    branch_prefix: opts.isGit === false ? '' : 'ai/',
    codeup_repo_id: '',
    extra_rules: opts.extraRules || '',
    check_command: opts.checkCommand || '',
    worktree_deps_mode: opts.isGit === false ? 'none' : 'auto',
    protected_branches: opts.protectedBranches || 'main,master',
    release_branches: '',
    created_at: Date.now(),
  };
  upsertRepo(rec);
  return rec;
}

function makeBaseRun(id, primaryRepo, overrides = {}) {
  const now = Date.now();
  return createRunRecord({
    id,
    workitem_id: `wi-${id}`,
    workitem_serial: `TASK-${id.slice(-4)}`,
    workitem_subject: `Multi-workspace test ${id}`,
    workitem_type: '需求',
    repo_id: primaryRepo.id,
    runner: 'codex',
    model: '',
    effort: 'medium',
    actual_model: '',
    actual_effort: '',
    last_usage: '',
    permission_mode: 'default',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: '',
    base_branch: primaryRepo.base_branch || 'develop',
    repo_common_dir: '',
    session_id: '',
    user_notes: '',
    summary: '',
    mr_url: '',
    test_env_id: '',
    test_env_snapshot: '',
    test_verdict: '',
    error_message: '',
    created_at: now,
    updated_at: now,
    ...overrides,
  });
}

async function startTestAppServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  app.use('/api/yunxiao', yunxiaoRouter);
  app.use((err, _req, res, _next) => {
    const status = typeof err?.status === 'number' ? err.status : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('DB run_workspaces mirroring, repo reference counting, listRunsWithWorktree, and sanitizeRunForClient redaction', () => {
  const { repoDir: dirA } = createGitRepoWithOrigin('db-repo-a');
  const { repoDir: dirB } = createGitRepoWithOrigin('db-repo-b');
  const docDir = path.join(scratchRoot, 'db-docs-ref');
  fs.mkdirSync(docDir, { recursive: true });

  const repoA = registerRepo('repo-db-a', 'user-web', dirA);
  const repoB = registerRepo('repo-db-b', 'admin-web', dirB);
  const repoRef = registerRepo('repo-db-ref', 'api-docs', docDir, { isGit: false });

  const run = makeBaseRun('run-db-1', repoA, {
    workspace_mode: 'direct',
    worktree_path: '',
    repo_common_dir: '/secret/internal/.git',
  });

  replaceRunWorkspaces(run.id, [
    {
      id: `${run.id}:primary`,
      run_id: run.id,
      repo_id: repoA.id,
      repo_name: repoA.name,
      source_path: repoA.local_path,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: 'develop',
      base_branch: 'develop',
      repo_common_dir: '/secret/a/.git',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${run.id}:ws1`,
      run_id: run.id,
      repo_id: repoB.id,
      repo_name: repoB.name,
      source_path: repoB.local_path,
      is_git: true,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: path.join(WORKTREES_DIR, 'fake-linked-wt'),
      branch_name: 'ai/task-1',
      base_branch: 'develop',
      repo_common_dir: '/secret/b/.git',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 1,
      created_at: Date.now(),
    },
    {
      id: `${run.id}:ws2`,
      run_id: run.id,
      repo_id: repoRef.id,
      repo_name: repoRef.name,
      source_path: repoRef.local_path,
      is_git: false,
      role: 'linked',
      access: 'readonly',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 2,
      created_at: Date.now(),
    },
  ]);

  // Primary update mirrors to runs table
  updateRunWorkspace(run.id, `${run.id}:primary`, {
    mr_url: 'https://codeup.example/mr/1',
    branch_name: 'feat/primary',
  });
  const afterWsUpdate = getRunById(run.id);
  assert.equal(afterWsUpdate?.mr_url, 'https://codeup.example/mr/1');
  assert.equal(afterWsUpdate?.branch_name, 'feat/primary');

  // runs update mirrors back to primary workspace row
  updateRunRecord(run.id, { mr_url: 'https://codeup.example/mr/2' });
  const primaryAfter = listRunWorkspaces(run.id).find((w) => w.role === 'primary');
  assert.equal(primaryAfter?.mr_url, 'https://codeup.example/mr/2');

  // countRunsByRepoId counts linked & readonly bound repos too
  assert.equal(countRunsByRepoId(repoA.id), 1);
  assert.equal(countRunsByRepoId(repoB.id), 1);
  assert.equal(countRunsByRepoId(repoRef.id), 1);

  // listRunsWithWorktree includes run whose primary is direct but linked has a worktree_path
  const wtRuns = listRunsWithWorktree();
  assert.ok(wtRuns.some((r) => r.id === run.id));

  // sanitizeRunForClient attaches workspaces and NEVER leaks repo_common_dir anywhere
  const clientRun = sanitizeRunForClient(getRunById(run.id));
  assert.equal('repo_common_dir' in clientRun, false);
  assert.equal(clientRun.workspaces?.length, 3);
  for (const ws of clientRun.workspaces || []) {
    assert.equal('repo_common_dir' in ws, false);
  }
});

test('validateAndPlanRunWorkspaces rejects >4 linked, duplicate IDs, nested paths, shared Git common-dir, and enforces readonly/non-git direct mode', async () => {
  const { repoDir: dirPrimary } = createGitRepoWithOrigin('val-primary');
  const { repoDir: dirLinked1 } = createGitRepoWithOrigin('val-linked-1');
  const { repoDir: dirLinked2 } = createGitRepoWithOrigin('val-linked-2');
  const { repoDir: dirLinked3 } = createGitRepoWithOrigin('val-linked-3');
  const { repoDir: dirLinked4 } = createGitRepoWithOrigin('val-linked-4');
  const { repoDir: dirLinked5 } = createGitRepoWithOrigin('val-linked-5');

  const nestedSubDir = path.join(dirPrimary, 'packages', 'sub');
  fs.mkdirSync(nestedSubDir, { recursive: true });

  // External linked worktree sharing the exact same Git common-dir as dirPrimary
  const externalSameCommon = path.join(scratchRoot, 'val-primary-ext-wt');
  git(dirPrimary, ['worktree', 'add', '-b', 'ext-wt-branch', externalSameCommon, 'develop']);

  const nonGitDir = path.join(scratchRoot, 'val-nongit');
  fs.mkdirSync(nonGitDir, { recursive: true });

  const rPrimary = registerRepo('val-r0', 'primary', dirPrimary);
  const r1 = registerRepo('val-r1', 'linked1', dirLinked1);
  const r2 = registerRepo('val-r2', 'linked2', dirLinked2);
  const r3 = registerRepo('val-r3', 'linked3', dirLinked3);
  const r4 = registerRepo('val-r4', 'linked4', dirLinked4);
  const r5 = registerRepo('val-r5', 'linked5', dirLinked5);
  const rDupPhys = registerRepo('val-rdup', 'dup-phys', dirPrimary);
  const rNested = registerRepo('val-rnested', 'nested-sub', nestedSubDir, { isGit: false });
  const rSameCommon = registerRepo('val-rcommon', 'same-common', externalSameCommon);
  const rNonGit = registerRepo('val-rnongit', 'docs', nonGitDir, { isGit: false });

  // > 4 linked rejected
  await assert.rejects(
    validateAndPlanRunWorkspaces({
      runId: 'run-val-max',
      primaryRepo: rPrimary,
      primaryWorkspaceMode: 'worktree',
      linkedWorkspaces: [r1, r2, r3, r4, r5].map((r) => ({
        repoId: r.id,
        access: 'write',
        workspaceMode: 'worktree',
      })),
    }),
    (err) => err.status === 400
  );

  // Duplicate repoId rejected
  await assert.rejects(
    validateAndPlanRunWorkspaces({
      runId: 'run-val-dupid',
      primaryRepo: rPrimary,
      primaryWorkspaceMode: 'worktree',
      linkedWorkspaces: [{ repoId: rPrimary.id, access: 'write', workspaceMode: 'worktree' }],
    }),
    (err) => err.status === 400
  );

  // Duplicate physical directory rejected
  await assert.rejects(
    validateAndPlanRunWorkspaces({
      runId: 'run-val-dupphys',
      primaryRepo: rPrimary,
      primaryWorkspaceMode: 'worktree',
      linkedWorkspaces: [{ repoId: rDupPhys.id, access: 'write', workspaceMode: 'direct' }],
    }),
    (err) => err.status === 400
  );

  // Parent/child nested directory rejected
  await assert.rejects(
    validateAndPlanRunWorkspaces({
      runId: 'run-val-nested',
      primaryRepo: rPrimary,
      primaryWorkspaceMode: 'worktree',
      linkedWorkspaces: [{ repoId: rNested.id, access: 'readonly', workspaceMode: 'direct' }],
    }),
    (err) => err.status === 400
  );

  // Shared Git common-dir rejected
  await assert.rejects(
    validateAndPlanRunWorkspaces({
      runId: 'run-val-common',
      primaryRepo: rPrimary,
      primaryWorkspaceMode: 'worktree',
      linkedWorkspaces: [{ repoId: rSameCommon.id, access: 'write', workspaceMode: 'worktree' }],
    }),
    (err) => err.status === 400
  );

  // Valid mix: readonly Git repo forced to direct + empty baseBranch, non-Git forced to direct
  const planned = await validateAndPlanRunWorkspaces({
    runId: 'run-val-ok',
    primaryRepo: rPrimary,
    primaryWorkspaceMode: 'worktree',
    linkedWorkspaces: [
      { repoId: r1.id, access: 'readonly', workspaceMode: 'worktree', baseBranch: 'develop' },
      { repoId: rNonGit.id, access: 'write', workspaceMode: 'worktree' },
    ],
  });
  assert.equal(planned.length, 3);
  assert.equal(planned[1].access, 'readonly');
  assert.equal(planned[1].workspaceMode, 'direct');
  assert.equal(planned[1].baseBranch, '');
  assert.equal(planned[2].isGit, false);
  assert.equal(planned[2].workspaceMode, 'direct');

  // sanitizeLinkedWorkspacePrefs caps at 4, deduplicates, strips scratch, strips baseBranch on readonly/direct
  const sanitized = sanitizeLinkedWorkspacePrefs([
    { repoId: '__testcase_scratch__', access: 'write', workspaceMode: 'direct' },
    { repoId: 'a', access: 'readonly', workspaceMode: 'worktree', baseBranch: 'develop' },
    { repoId: 'a', access: 'write', workspaceMode: 'worktree' },
    { repoId: 'b', access: 'write', workspaceMode: 'worktree', baseBranch: 'release/1.0' },
    { repoId: 'c', access: 'write', workspaceMode: 'direct', baseBranch: 'develop' },
    { repoId: 'd', access: 'write', workspaceMode: 'worktree' },
    { repoId: 'e', access: 'write', workspaceMode: 'worktree' },
  ]);
  assert.equal(sanitized.length, 4);
  assert.deepEqual(sanitized[0], { repoId: 'a', access: 'readonly', workspaceMode: 'direct' });
  assert.deepEqual(sanitized[1], {
    repoId: 'b',
    access: 'write',
    workspaceMode: 'worktree',
    baseBranch: 'release/1.0',
  });
  assert.deepEqual(sanitized[2], { repoId: 'c', access: 'write', workspaceMode: 'direct' });
});

test('createMultiTaskWorktrees mounts siblings in ws-* container and rolls back cleanly on partial failure', async () => {
  const { repoDir: dirA } = createGitRepoWithOrigin('mwt-repo-a');
  const { repoDir: dirB } = createGitRepoWithOrigin('mwt-repo-b');
  const repoA = registerRepo('mwt-a', 'frontend-user', dirA);
  const repoB = registerRepo('mwt-b', 'frontend-admin', dirB);

  // 1. Success path
  const okRes = await createMultiTaskWorktrees(
    [
      { workspaceId: 'run-mwt-ok:primary', repo: repoA, baseBranch: 'develop' },
      { workspaceId: 'run-mwt-ok:ws1', repo: repoB, baseBranch: 'develop' },
    ],
    'FGWH-900',
    'run-mwt-ok'
  );
  assert.ok(path.basename(okRes.containerDir).startsWith('ws-'));
  assert.equal(okRes.items.length, 2);
  for (const item of okRes.items) {
    assert.ok(fs.existsSync(item.worktreePath));
    assert.equal(
      normalizePathForCompare(path.dirname(item.worktreePath)),
      normalizePathForCompare(okRes.containerDir)
    );
    const reg = getWorktreeRegistryEntry(item.worktreePath);
    assert.ok(reg);
    assert.equal(reg.workspaceId, item.workspaceId);
    assert.equal(normalizePathForCompare(reg.containerPath || ''), normalizePathForCompare(okRes.containerDir));
  }

  // Cleanup success worktrees
  for (const item of okRes.items) {
    await cleanupWorktree(item.repo.local_path, item.worktreePath, item.branchName, true, {
      force: true,
      requireRegistry: false,
    });
  }
  fs.rmSync(okRes.containerDir, { recursive: true, force: true });

  // 2. Partial failure rollback: repoA succeeds, repoB fails on protected branch 'main'
  const beforeEntries = new Set(fs.readdirSync(WORKTREES_DIR));
  await assert.rejects(
    createMultiTaskWorktrees(
      [
        { workspaceId: 'run-mwt-fail:primary', repo: repoA, baseBranch: 'develop' },
        { workspaceId: 'run-mwt-fail:ws1', repo: repoB, baseBranch: 'main' },
      ],
      'FGWH-901',
      'run-mwt-fail'
    ),
    /受保护/
  );
  const afterEntries = fs.readdirSync(WORKTREES_DIR).filter((n) => !beforeEntries.has(n));
  assert.deepEqual(afterEntries, [], 'container dir must be removed on partial rollback');
  const wtListA = git(dirA, ['worktree', 'list', '--porcelain']);
  assert.equal(wtListA.includes('run-mwt-fail'), false, 'first worktree must be unregistered on rollback');
});

test('Readonly security invariant: resolveRunExecutionRoots & CLI arg builders never grant write access to readonly dirs or in plan/readonly modes', () => {
  const containerDir = path.join(scratchRoot, 'exec-container');
  const wtInContainer1 = path.join(containerDir, 'repo-user');
  const wtInContainer2 = path.join(containerDir, 'repo-admin');
  const externalDirectDir = path.join(scratchRoot, 'dir with spaces', 'shared-lib');
  const readonlyRefDir = path.join(scratchRoot, 'readonly-spec-ref');
  const assetsDir = path.join(scratchRoot, 'assets-dir');

  for (const d of [wtInContainer1, wtInContainer2, externalDirectDir, readonlyRefDir, assetsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const r1 = registerRepo('exec-r1', 'repo-user', wtInContainer1, { isGit: false });
  const r2 = registerRepo('exec-r2', 'repo-admin', wtInContainer2, { isGit: false });
  const r3 = registerRepo('exec-r3', 'shared-lib', externalDirectDir, { isGit: false });
  const r4 = registerRepo('exec-r4', 'spec-ref', readonlyRefDir, { isGit: false });

  const run = makeBaseRun('run-exec-roots', r1, {
    workspace_root_path: containerDir,
    worktree_path: wtInContainer1,
  });
  replaceRunWorkspaces(run.id, [
    {
      id: `${run.id}:primary`,
      run_id: run.id,
      repo_id: r1.id,
      repo_name: r1.name,
      source_path: r1.local_path,
      is_git: false,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtInContainer1,
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${run.id}:ws1`,
      run_id: run.id,
      repo_id: r2.id,
      repo_name: r2.name,
      source_path: r2.local_path,
      is_git: false,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtInContainer2,
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 1,
      created_at: Date.now(),
    },
    {
      id: `${run.id}:ws2`,
      run_id: run.id,
      repo_id: r3.id,
      repo_name: r3.name,
      source_path: r3.local_path,
      is_git: false,
      role: 'linked',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 2,
      created_at: Date.now(),
    },
    {
      id: `${run.id}:ws3`,
      run_id: run.id,
      repo_id: r4.id,
      repo_name: r4.name,
      source_path: r4.local_path,
      is_git: false,
      role: 'linked',
      access: 'readonly',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 3,
      created_at: Date.now(),
    },
  ]);

  const roots = resolveRunExecutionRoots(run);
  assert.equal(normalizePathForCompare(roots.cwd), normalizePathForCompare(containerDir));
  assert.equal(roots.writableRoots.length, 1);
  assert.equal(
    normalizePathForCompare(roots.writableRoots[0]),
    normalizePathForCompare(externalDirectDir)
  );
  assert.equal(roots.referenceRoots.length, 1);
  assert.equal(
    normalizePathForCompare(roots.referenceRoots[0]),
    normalizePathForCompare(readonlyRefDir)
  );
  assert.equal(roots.allWorkspacePaths.length, 4);

  // Codex fresh execute: passes --add-dir for externalDirectDir, NOT readonlyRefDir
  const codexFresh = buildCodexExecArgs({
    mode: 'execute',
    permissionMode: 'default',
    worktreePath: roots.cwd,
    writableRoots: roots.writableRoots,
    lastMsgFile: path.join(assetsDir, 'last.txt'),
    assetsDir,
  });
  assert.ok(codexFresh.includes(externalDirectDir));
  assert.equal(codexFresh.includes(readonlyRefDir), false);

  // Codex resume execute: passes valid TOML sandbox_workspace_write.writable_roots
  const codexResume = buildCodexExecArgs({
    mode: 'execute',
    permissionMode: 'default',
    worktreePath: roots.cwd,
    writableRoots: roots.writableRoots,
    lastMsgFile: path.join(assetsDir, 'last.txt'),
    assetsDir,
    resumeSessionId: 'sess-123',
  });
  const wrArg = codexResume.find((a) => a.startsWith('sandbox_workspace_write.writable_roots='));
  assert.ok(wrArg, 'resume should include sandbox_workspace_write.writable_roots');
  const parsedRoots = JSON.parse(wrArg.slice('sandbox_workspace_write.writable_roots='.length));
  assert.ok(parsedRoots.includes(externalDirectDir));
  assert.ok(parsedRoots.includes(roots.cwd));
  assert.equal(parsedRoots.includes(readonlyRefDir), false);

  // Codex plan & readonly modes NEVER pass external writable roots
  for (const [mode, perm] of [
    ['plan', 'default'],
    ['execute', 'readonly'],
  ]) {
    const roFresh = buildCodexExecArgs({
      mode,
      permissionMode: perm,
      worktreePath: roots.cwd,
      writableRoots: roots.writableRoots,
      lastMsgFile: path.join(assetsDir, 'last.txt'),
    });
    assert.equal(roFresh.includes(externalDirectDir), false);
    const roResume = buildCodexExecArgs({
      mode,
      permissionMode: perm,
      worktreePath: roots.cwd,
      writableRoots: roots.writableRoots,
      lastMsgFile: path.join(assetsDir, 'last.txt'),
      resumeSessionId: 'sess-ro',
    });
    assert.equal(
      roResume.some((a) => a.startsWith('sandbox_workspace_write.writable_roots=')),
      false
    );
  }

  // Claude execute vs plan/readonly
  const claudeExec = buildClaudeExecArgs({
    mode: 'execute',
    permissionMode: 'default',
    worktreePath: roots.cwd,
    writableRoots: roots.writableRoots,
  });
  assert.ok(claudeExec.includes(externalDirectDir));
  const claudePlan = buildClaudeExecArgs({
    mode: 'plan',
    permissionMode: 'default',
    worktreePath: roots.cwd,
    writableRoots: roots.writableRoots,
  });
  assert.equal(claudePlan.includes(externalDirectDir), false);

  // serializeTomlStringArray escapes quotes and backslashes cleanly
  const toml = serializeTomlStringArray(['C:\\foo "bar"\\baz']);
  assert.equal(toml, '["C:\\\\foo \\"bar\\"\\\\baz"]');
});

test('acquireWorkspaceWriteLocks rolls back on conflict and active conflict checks inspect linked workspaces', () => {
  const dirA = path.join(scratchRoot, 'lock-a');
  const dirB = path.join(scratchRoot, 'lock-b');
  const dirC = path.join(scratchRoot, 'lock-c');
  for (const d of [dirA, dirB, dirC]) fs.mkdirSync(d, { recursive: true });

  // Hold dirB first
  const releaseB = acquireWorkspaceWriteLock(dirB, '已有操作', 'other-run');
  try {
    assert.throws(
      () => acquireWorkspaceWriteLocks([dirA, dirB], '批量操作', 'new-run'),
      (err) => err.status === 409
    );
    // dirA MUST NOT be left locked after rollback!
    assert.equal(isRepoMergeActive(dirA), false);
  } finally {
    releaseB();
  }

  // Multi-lock acquire & release happy path
  const releaseBoth = acquireWorkspaceWriteLocks([dirB, dirA], '批量操作', 'run-lock-ok');
  assert.equal(isRepoMergeActive(dirA), true);
  assert.equal(isRepoMergeActive(dirB), true);
  releaseBoth();
  assert.equal(isRepoMergeActive(dirA), false);
  assert.equal(isRepoMergeActive(dirB), false);

  // Conflict checks detect linked write repo and ignore readonly repo
  const rA = registerRepo('act-a', 'act-a', dirA, { isGit: false });
  const rB = registerRepo('act-b', 'act-b', dirB, { isGit: false });
  const rC = registerRepo('act-c', 'act-c', dirC, { isGit: false });
  const run = makeBaseRun('run-act-1', rA, { status: 'running', workspace_mode: 'direct' });
  replaceRunWorkspaces(run.id, [
    {
      id: `${run.id}:primary`,
      run_id: run.id,
      repo_id: rA.id,
      repo_name: rA.name,
      source_path: rA.local_path,
      is_git: false,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${run.id}:ws1`,
      run_id: run.id,
      repo_id: rB.id,
      repo_name: rB.name,
      source_path: rB.local_path,
      is_git: false,
      role: 'linked',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 1,
      created_at: Date.now(),
    },
    {
      id: `${run.id}:ws2`,
      run_id: run.id,
      repo_id: rC.id,
      repo_name: rC.name,
      source_path: rC.local_path,
      is_git: false,
      role: 'linked',
      access: 'readonly',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 2,
      created_at: Date.now(),
    },
  ]);

  const pending = createPendingHandle(run.id);
  try {
    assert.equal(Boolean(hasActiveRunForRepo(rB.id)), true);
    assert.equal(Boolean(hasActiveDirectRunOnRepo(rB.id)), true);
    assert.equal(Boolean(hasActiveRunForRepo(rC.id)), true);
    // Readonly linked dir does NOT hold a direct write conflict!
    assert.equal(Boolean(hasActiveDirectRunOnRepo(rC.id)), false);
  } finally {
    pending.finish({ exitCode: 0, summary: '' });
  }
});

test('Multi-repo HTTP delivery routes, fingerprint parity, readonly/foreign workspaceId guards, and auto-complete', async () => {
  saveSettings({ yunxiao_use_mock: 'true' });
  const { repoDir: dirA } = createGitRepoWithOrigin('http-repo-a');
  const { repoDir: dirB } = createGitRepoWithOrigin('http-repo-b');
  const { repoDir: dirRef } = createGitRepoWithOrigin('http-repo-ref');

  const repoA = registerRepo('http-a', 'client-app', dirA);
  const repoB = registerRepo('http-b', 'admin-app', dirB);
  const repoRef = registerRepo('http-ref', 'legacy-ref', dirRef);

  const runId = 'run-http-multi';
  const created = await createMultiTaskWorktrees(
    [
      { workspaceId: `${runId}:primary`, repo: repoA, baseBranch: 'develop' },
      { workspaceId: `${runId}:ws1`, repo: repoB, baseBranch: 'develop' },
    ],
    'FGWH-800',
    runId
  );

  const wtA = created.items[0];
  const wtB = created.items[1];
  fs.writeFileSync(path.join(wtA.worktreePath, 'client.txt'), 'client change\n', 'utf8');
  fs.writeFileSync(path.join(wtB.worktreePath, 'admin.txt'), 'admin change\n', 'utf8');

  const run = makeBaseRun(runId, repoA, {
    worktree_path: wtA.worktreePath,
    workspace_root_path: created.containerDir,
    branch_name: wtA.branchName,
    base_branch: 'develop',
  });
  replaceRunWorkspaces(runId, [
    {
      id: `${runId}:primary`,
      run_id: runId,
      repo_id: repoA.id,
      repo_name: repoA.name,
      source_path: repoA.local_path,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtA.worktreePath,
      branch_name: wtA.branchName,
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${runId}:ws1`,
      run_id: runId,
      repo_id: repoB.id,
      repo_name: repoB.name,
      source_path: repoB.local_path,
      is_git: true,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtB.worktreePath,
      branch_name: wtB.branchName,
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 1,
      created_at: Date.now(),
    },
    {
      id: `${runId}:ws2`,
      run_id: runId,
      repo_id: repoRef.id,
      repo_name: repoRef.name,
      source_path: repoRef.local_path,
      is_git: true,
      role: 'linked',
      access: 'readonly',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: 'develop',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 2,
      created_at: Date.now(),
    },
  ]);

  const srv = await startTestAppServer();
  try {
    // 1. GET /diffs matches collectMultiWorkspaceDiff aggregated fingerprint exactly
    const diffsRes = await fetch(`${srv.baseUrl}/api/runs/${runId}/diffs`);
    assert.equal(diffsRes.status, 200);
    const diffsBody = await diffsRes.json();
    assert.equal(diffsBody.workspaces.length, 3);
    assert.equal(diffsBody.workspaces[2].access, 'readonly');

    const writableWs = resolveRunWorkspaces(getRunById(runId)).filter(
      (w) => w.access === 'write' && w.is_git
    );
    const crossAgg = await collectMultiWorkspaceDiff(writableWs, 'full');
    assert.ok(diffsBody.aggregatedFingerprint);
    assert.equal(diffsBody.aggregatedFingerprint, crossAgg.diff.fingerprint);

    // 2. Readonly & foreign workspaceId rejected across delivery endpoints
    const roDiffRes = await fetch(
      `${srv.baseUrl}/api/runs/${runId}/diff?workspaceId=${encodeURIComponent(`${runId}:ws2`)}`
    );
    assert.equal(roDiffRes.status, 400);

    const unknownDiffRes = await fetch(
      `${srv.baseUrl}/api/runs/${runId}/diff?workspaceId=foreign-id`
    );
    assert.equal(unknownDiffRes.status, 404);

    for (const [ep, payload] of [
      ['commit-push', { workspaceId: `${runId}:ws2`, commitMessage: 'nope', push: false }],
      ['merge-local', { workspaceId: `${runId}:ws2`, targetBranch: 'develop' }],
      ['revert-file', { workspaceId: `${runId}:ws2`, filePath: 'README.md' }],
      ['create-mr', { workspaceId: `${runId}:ws2`, title: 'nope' }],
    ]) {
      const r = await fetch(`${srv.baseUrl}/api/runs/${runId}/${ep}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 400, `${ep} must reject readonly workspaceId with 400`);
    }

    const foreignCommitRes = await fetch(`${srv.baseUrl}/api/runs/${runId}/commit-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'does-not-exist', commitMessage: 'nope', push: false }),
    });
    assert.equal(foreignCommitRes.status, 404);

    // 3. Push Repo A -> stays waiting_review because Repo B still has changes
    const pushARes = await fetch(`${srv.baseUrl}/api/runs/${runId}/commit-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: `${runId}:primary`,
        commitMessage: 'feat: client change',
        push: true,
      }),
    });
    assert.equal(pushARes.status, 200);
    const pushABody = await pushARes.json();
    assert.equal(pushABody.workspaceId, `${runId}:primary`);
    assert.equal(getRunById(runId)?.status, 'waiting_review');
    const wsAAfter = listRunWorkspaces(runId).find((w) => w.id === `${runId}:primary`);
    assert.equal(wsAAfter?.delivery_status, 'pushed');
    assert.equal(await computeShouldAutoCompleteRun(getRunById(runId)), false);

    // 4. Push Repo B -> auto-completes entire run!
    const pushBRes = await fetch(`${srv.baseUrl}/api/runs/${runId}/commit-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: `${runId}:ws1`,
        commitMessage: 'feat: admin change',
        push: true,
      }),
    });
    assert.equal(pushBRes.status, 200);
    const pushBBody = await pushBRes.json();
    assert.equal(pushBBody.workspaceId, `${runId}:ws1`);
    assert.equal(getRunById(runId)?.status, 'completed');
    const wsBAfter = listRunWorkspaces(runId).find((w) => w.id === `${runId}:ws1`);
    assert.equal(wsBAfter?.delivery_status, 'pushed');

    // 5. Workitem prefs linked_workspaces round-trip (PUT -> GET)
    const prefsPut = await fetch(`${srv.baseUrl}/api/yunxiao/workitems/mock-wi-1/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo_id: repoA.id,
        linked_workspaces: [
          { repoId: repoB.id, access: 'write', workspaceMode: 'worktree', baseBranch: 'develop' },
          { repoId: repoRef.id, access: 'readonly', workspaceMode: 'worktree', baseBranch: 'main' },
        ],
      }),
    });
    assert.equal(prefsPut.status, 200);
    const wiGet = await fetch(`${srv.baseUrl}/api/yunxiao/workitems/mock-wi-1`);
    assert.equal(wiGet.status, 200);
    const wiBody = await wiGet.json();
    assert.equal(wiBody.prefs.linked_workspaces.length, 2);
    assert.equal(wiBody.prefs.linked_workspaces[1].workspaceMode, 'direct');
    assert.equal(wiBody.prefs.linked_workspaces[1].baseBranch, undefined);
  } finally {
    await srv.close();
    // Clean up worktrees for next test
    await cleanupWorktree(repoA.local_path, wtA.worktreePath, wtA.branchName, true, {
      force: true,
      requireRegistry: false,
    }).catch(() => {});
    await cleanupWorktree(repoB.local_path, wtB.worktreePath, wtB.branchName, true, {
      force: true,
      requireRegistry: false,
    }).catch(() => {});
    fs.rmSync(created.containerDir, { recursive: true, force: true });
  }
});

test('Two-phase DELETE /api/runs/:id preserves ALL worktrees and DB row when any child is dirty, and cleans container on force=1', async () => {
  const { repoDir: dirA } = createGitRepoWithOrigin('del-repo-a');
  const { repoDir: dirB } = createGitRepoWithOrigin('del-repo-b');
  const repoA = registerRepo('del-a', 'del-user', dirA);
  const repoB = registerRepo('del-b', 'del-admin', dirB);

  const runId = 'run-del-2phase';
  const created = await createMultiTaskWorktrees(
    [
      { workspaceId: `${runId}:primary`, repo: repoA, baseBranch: 'develop' },
      { workspaceId: `${runId}:ws1`, repo: repoB, baseBranch: 'develop' },
    ],
    'FGWH-700',
    runId
  );
  const [wtA, wtB] = created.items;
  // Leave wtA clean, make wtB dirty!
  fs.writeFileSync(path.join(wtB.worktreePath, 'uncommitted.txt'), 'dirty!\n', 'utf8');

  makeBaseRun(runId, repoA, {
    worktree_path: wtA.worktreePath,
    workspace_root_path: created.containerDir,
    branch_name: wtA.branchName,
    base_branch: 'develop',
  });
  replaceRunWorkspaces(runId, [
    {
      id: `${runId}:primary`,
      run_id: runId,
      repo_id: repoA.id,
      repo_name: repoA.name,
      source_path: repoA.local_path,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtA.worktreePath,
      branch_name: wtA.branchName,
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${runId}:ws1`,
      run_id: runId,
      repo_id: repoB.id,
      repo_name: repoB.name,
      source_path: repoB.local_path,
      is_git: true,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtB.worktreePath,
      branch_name: wtB.branchName,
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 1,
      created_at: Date.now(),
    },
  ]);

  const srv = await startTestAppServer();
  try {
    // Phase 1: without force=1 -> MUST return 409 naming dirty repoB AND NOT touch clean wtA or DB!
    const res1 = await fetch(`${srv.baseUrl}/api/runs/${runId}`, { method: 'DELETE' });
    assert.equal(res1.status, 409);
    const body1 = await res1.json();
    assert.equal(body1.code, 'WORKTREE_DIRTY');
    assert.equal(body1.workspaceId, `${runId}:ws1`);
    assert.equal(body1.repoName, repoB.name);
    assert.ok(fs.existsSync(wtA.worktreePath), 'clean sibling worktree must remain untouched');
    assert.ok(fs.existsSync(wtB.worktreePath), 'dirty sibling worktree must remain untouched');
    assert.ok(getRunById(runId), 'run DB row must remain untouched');

    // Phase 2: force=1 -> deletes BOTH worktrees, removes empty ws-* container, deletes DB + cascaded workspaces
    const res2 = await fetch(`${srv.baseUrl}/api/runs/${runId}?force=1`, { method: 'DELETE' });
    assert.equal(res2.status, 200);
    assert.equal(fs.existsSync(wtA.worktreePath), false);
    assert.equal(fs.existsSync(wtB.worktreePath), false);
    assert.equal(fs.existsSync(created.containerDir), false, 'empty ws-* container must be deleted');
    assert.equal(getRunById(runId), undefined);
    assert.equal(listRunWorkspaces(runId).length, 0);
  } finally {
    await srv.close();
  }
});

test('Storage scanner lists ws-*/child worktrees cleanly, rejects deleting non-empty container, and removes container when last child is deleted', async () => {
  const { repoDir: dirA } = createGitRepoWithOrigin('stor-repo-a');
  const { repoDir: dirB } = createGitRepoWithOrigin('stor-repo-b');
  const repoA = registerRepo('stor-a', 'store-front', dirA);
  const repoB = registerRepo('stor-b', 'store-admin', dirB);

  const runId = 'run-stor-1';
  const created = await createMultiTaskWorktrees(
    [
      { workspaceId: `${runId}:primary`, repo: repoA, baseBranch: 'develop' },
      { workspaceId: `${runId}:ws1`, repo: repoB, baseBranch: 'develop' },
    ],
    'FGWH-600',
    runId
  );
  const [wtA, wtB] = created.items;
  const containerName = path.basename(created.containerDir);
  const childNameA = `${containerName}/${path.basename(wtA.worktreePath)}`;
  const childNameB = `${containerName}/${path.basename(wtB.worktreePath)}`;

  const oldTs = Date.now() - 48 * 60 * 60 * 1000;
  makeBaseRun(runId, repoA, {
    status: 'completed',
    worktree_path: wtA.worktreePath,
    workspace_root_path: created.containerDir,
    branch_name: wtA.branchName,
    base_branch: 'develop',
    created_at: oldTs,
    updated_at: oldTs,
  });
  replaceRunWorkspaces(runId, [
    {
      id: `${runId}:primary`,
      run_id: runId,
      repo_id: repoA.id,
      repo_name: repoA.name,
      source_path: repoA.local_path,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtA.worktreePath,
      branch_name: wtA.branchName,
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pushed',
      sort_order: 0,
      created_at: oldTs,
    },
    {
      id: `${runId}:ws1`,
      run_id: runId,
      repo_id: repoB.id,
      repo_name: repoB.name,
      source_path: repoB.local_path,
      is_git: true,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtB.worktreePath,
      branch_name: wtB.branchName,
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pushed',
      sort_order: 1,
      created_at: oldTs,
    },
  ]);

  const overview = await getStorageOverview();
  const itemA = overview.worktreeItems.find((i) => i.name === childNameA);
  const itemB = overview.worktreeItems.find((i) => i.name === childNameB);
  const containerAsBroken = overview.worktreeItems.find((i) => i.name === containerName);

  assert.ok(itemA, `expected ${childNameA} in worktreeItems`);
  assert.ok(itemB, `expected ${childNameB} in worktreeItems`);
  assert.equal(itemA.repoName, repoA.name);
  assert.equal(itemA.workspaceId, `${runId}:primary`);
  assert.equal(itemA.containerName, containerName);
  assert.equal(itemB.repoName, repoB.name);
  assert.equal(containerAsBroken, undefined, 'non-empty ws-* container must NOT be listed as broken_orphan');

  // Direct removal of non-empty container rejected with 400
  await assert.rejects(
    removeStorageWorktree(containerName),
    (err) => err instanceof StorageActionError && err.statusCode === 400
  );

  // Remove first child -> container stays, only wsA.worktree_path cleared
  const rmA = await removeStorageWorktree(childNameA);
  assert.equal(rmA.removed, true);
  assert.equal(fs.existsSync(wtA.worktreePath), false);
  assert.equal(fs.existsSync(wtB.worktreePath), true);
  assert.equal(fs.existsSync(created.containerDir), true);
  const wsAfterA = listRunWorkspaces(runId);
  assert.equal(wsAfterA.find((w) => w.id === `${runId}:primary`)?.worktree_path, '');
  assert.equal(wsAfterA.find((w) => w.id === `${runId}:ws1`)?.worktree_path, wtB.worktreePath);

  // Remove second child -> empty container deleted and run.workspace_root_path cleared
  const rmB = await removeStorageWorktree(childNameB);
  assert.equal(rmB.removed, true);
  assert.equal(fs.existsSync(wtB.worktreePath), false);
  assert.equal(fs.existsSync(created.containerDir), false);
  assert.equal(getRunById(runId)?.workspace_root_path, '');
});

test('Minimalist prompt blocks, .code-workspace generation, and multi-workspace local-file & screenshot roots', () => {
  const dirA = path.join(scratchRoot, 'misc-a');
  const dirB = path.join(scratchRoot, 'misc-b');
  const dirOutside = path.join(scratchRoot, 'misc-outside');
  for (const d of [dirA, dirB, dirOutside]) fs.mkdirSync(d, { recursive: true });

  const rA = registerRepo('misc-a', 'portal-user', dirA, {
    isGit: false,
    extraRules: 'Use Vue 3 composition API.',
  });
  const rB = registerRepo('misc-b', 'portal-admin', dirB, {
    isGit: false,
    extraRules: 'Keep Ant Design tokens intact.',
  });

  const workitem = {
    id: 'wi-prompt',
    serialNumber: 'FGWH-555',
    subject: '同步用户端与管理端状态',
    category: 'Req',
    workitemTypeName: '需求',
    statusName: '开发中',
    descriptionMarkdown: '两端需要同步状态字段。',
    comments: [],
    attachments: [],
    images: [],
  };

  // Single-workspace prompt omits `## 工作区`
  const singlePrompt = buildInitialPrompt({
    workitem,
    repo: rA,
    mode: 'execute',
    userNotes: '',
    imagePaths: [],
  });
  assert.equal(singlePrompt.includes('## 工作区'), false);

  // Multi-workspace prompt emits concise factual `## 工作区` and per-repo `## 仓库规范`
  const wsInfos = [
    {
      role: 'primary',
      repoName: rA.name,
      path: dirA,
      isGit: true,
      access: 'write',
      workspaceMode: 'worktree',
      branchName: 'ai/fgwh-555',
      baseBranch: 'develop',
      extraRules: rA.extra_rules,
    },
    {
      role: 'linked',
      repoName: rB.name,
      path: dirB,
      isGit: true,
      access: 'readonly',
      workspaceMode: 'direct',
      extraRules: rB.extra_rules,
    },
  ];
  const multiPrompt = buildInitialPrompt({
    workitem,
    repo: rA,
    workspaces: wsInfos,
    mode: 'execute',
    userNotes: '',
    imagePaths: [],
  });
  assert.ok(multiPrompt.includes('## 工作区'));
  assert.ok(multiPrompt.includes('- primary | portal-user | write | git worktree'));
  assert.ok(multiPrompt.includes('- linked | portal-admin | readonly | git direct'));
  assert.ok(multiPrompt.includes('### [portal-user]'));
  assert.ok(multiPrompt.includes('### [portal-admin]'));

  const handoffPrompt = buildFollowupPrompt('继续完成', 'execute', [], {
    handoff: {
      previousRunner: 'codex',
      workitemSerial: 'FGWH-555',
      workitemSubject: workitem.subject,
      workspaces: wsInfos,
    },
  });
  assert.ok(handoffPrompt.includes('## 工作区'));
  assert.ok(handoffPrompt.includes('### [portal-admin]'));

  // .code-workspace generation
  const run = makeBaseRun('run-misc-1', rA, { worktree_path: dirA });
  replaceRunWorkspaces(run.id, [
    {
      id: `${run.id}:primary`,
      run_id: run.id,
      repo_id: rA.id,
      repo_name: rA.name,
      source_path: dirA,
      is_git: false,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${run.id}:ws1`,
      run_id: run.id,
      repo_id: rB.id,
      repo_name: rB.name,
      source_path: dirB,
      is_git: false,
      role: 'linked',
      access: 'readonly',
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 1,
      created_at: Date.now(),
    },
  ]);

  const wsFile = generateRunVsCodeWorkspaceFile(run);
  assert.equal(
    normalizePathForCompare(wsFile),
    normalizePathForCompare(path.join(RUN_ASSETS_DIR, run.id, 'workspace.code-workspace'))
  );
  const parsedWs = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
  assert.equal(parsedWs.folders.length, 2);
  assert.equal(parsedWs.folders[0].name, 'portal-user');
  assert.equal(parsedWs.folders[1].name, 'portal-admin (只读参考)');

  // resolveAllowedRunLocalFile across linked workspace vs outside-root block
  const linkedCodeFile = path.join(dirB, 'index.ts');
  const outsideCodeFile = path.resolve(process.cwd(), 'package.json');
  fs.writeFileSync(linkedCodeFile, 'export const ok = 1;\n', 'utf8');

  const allowLinked = resolveAllowedRunLocalFile({
    runId: run.id,
    worktreePath: dirA,
    extraWorkspaceRoots: [dirB],
    rawHref: linkedCodeFile,
    kind: 'code',
  });
  assert.equal(allowLinked.ok, true);

  const blockOutside = resolveAllowedRunLocalFile({
    runId: run.id,
    worktreePath: dirA,
    extraWorkspaceRoots: [dirB],
    rawHref: outsideCodeFile,
    kind: 'code',
  });
  assert.equal(blockOutside.ok, false);
  assert.equal(blockOutside.status, 403);

  // listRunScreenshots discovers PNG inside linked workspace, blocks outside PNG
  const pngMagic = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  const linkedShot = path.join(dirB, 'linked-proof.png');
  const outsideShot = path.join(dirOutside, 'outside-proof.png');
  fs.writeFileSync(linkedShot, pngMagic);
  fs.writeFileSync(outsideShot, pngMagic);

  const shots = listRunScreenshots(run, [
    {
      id: 1,
      run_id: run.id,
      seq: 1,
      kind: 'message',
      content: `![linked](${linkedShot}) ![outside](${outsideShot})`,
      meta_json: '',
      created_at: Date.now(),
    },
  ]);
  assert.equal(shots.length, 1);
  assert.equal(shots[0].name, 'linked-proof.png');
  assert.equal(shots[0].source, 'referenced');
});

test('Audit P0-01/02/03: cleaned worktree never falls back to source_path, readonly isolation & tamper detection, and ws-* container guards', async () => {
  const { repoDir: dirMain } = createGitRepoWithOrigin('p0-main');
  const { repoDir: dirLinked } = createGitRepoWithOrigin('p0-linked');
  const roDir = path.join(scratchRoot, 'p0-readonly-docs');
  fs.mkdirSync(roDir, { recursive: true });
  fs.writeFileSync(path.join(roDir, 'spec.md'), 'original spec\n', 'utf8');

  const repoMain = registerRepo('p0-r-main', 'p0-main', dirMain, { checkCommand: 'echo SHOULD_NOT_RUN' });
  const repoLinked = registerRepo('p0-r-linked', 'p0-linked', dirLinked);
  const repoRo = registerRepo('p0-r-ro', 'p0-ro', roDir, { isGit: false });

  // Dirty main repo so any accidental fallback to source_path would immediately show up in diff!
  fs.writeFileSync(path.join(dirMain, 'MAIN_REPO_SECRET.txt'), 'do not expose\n', 'utf8');

  const runId = 'run-p0-audit';
  const run = makeBaseRun(runId, repoMain, {
    workspace_mode: 'worktree',
    worktree_path: '',
    branch_name: 'ai/p0-cleaned',
    base_branch: 'develop',
  });
  replaceRunWorkspaces(runId, [
    {
      id: `${runId}:primary`,
      run_id: runId,
      repo_id: repoMain.id,
      repo_name: repoMain.name,
      source_path: repoMain.local_path,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: '', // cleaned!
      branch_name: 'ai/p0-cleaned',
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${runId}:ws1`,
      run_id: runId,
      repo_id: repoRo.id,
      repo_name: repoRo.name,
      source_path: repoRo.local_path,
      is_git: false,
      role: 'linked',
      access: 'readonly',
      workspace_mode: 'direct',
      worktree_path: repoRo.local_path,
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 1,
      created_at: Date.now(),
    },
  ]);

  // P0-02: Cleaned worktree effective path MUST be '' (never source_path!)
  const primaryWs = listRunWorkspaces(runId)[0];
  assert.equal(getEffectiveWorkspacePath(primaryWs), '');

  const srv = await startTestAppServer();
  try {
    // GET /:id reports worktreeExists=false and missingWorkspaceIds
    const detailRes = await fetch(`${srv.baseUrl}/api/runs/${runId}`);
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.equal(detailBody.worktreeExists, false);
    assert.deepEqual(detailBody.missingWorkspaceIds, [`${runId}:primary`]);

    // GET /:id/diff MUST return exists=false (never leak main repo MAIN_REPO_SECRET.txt!)
    const diffRes = await fetch(`${srv.baseUrl}/api/runs/${runId}/diff`);
    assert.equal(diffRes.status, 200);
    const diffBody = await diffRes.json();
    assert.equal(diffBody.diff.exists, false);
    assert.equal(diffBody.diff.files.length, 0);

    // POST /:id/check MUST reject with 400 instead of executing in main repo!
    const checkRes = await fetch(`${srv.baseUrl}/api/runs/${runId}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'echo oops' }),
    });
    assert.equal(checkRes.status, 400);
  } finally {
    await srv.close();
  }

  // P0-01: 'full' permission rejected when readonly reference dir exists; VS Code workspace adds files.readonlyInclude; tamper detection catches writes
  assert.throws(
    () => validateExecutionRootIsolation(getRunById(runId), { mode: 'execute', permissionMode: 'full' }),
    (err) => err.status === 400
  );
  const wsFile = generateRunVsCodeWorkspaceFile(getRunById(runId));
  const parsedWs = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
  assert.ok(parsedWs.settings?.['files.readonlyInclude'], 'readonly folders must set files.readonlyInclude');

  const snaps = await snapshotReferenceRoots([roDir]);
  assert.equal((await verifyReferenceRootsUnchanged(snaps)).length, 0);
  fs.writeFileSync(path.join(roDir, 'spec.md'), 'tampered!\n', 'utf8');
  const violations = await verifyReferenceRootsUnchanged(snaps);
  assert.equal(violations.length, 1);

  // P0-03: Single-repo worktree with serial 'WS-999' must NOT start with 'ws-', and ws-* Git worktree subdirs CANNOT be removed via ws-*/child
  const singleWsWt = await createTaskWorktree(repoLinked, 'WS-999', 'run-p0-ws-serial', 'develop');
  try {
    assert.equal(
      path.basename(singleWsWt.worktreePath).toLowerCase().startsWith('ws-'),
      false,
      'single-repo worktree must never collide with ws-* container namespace'
    );
  } finally {
    await cleanupWorktree(repoLinked.local_path, singleWsWt.worktreePath, singleWsWt.branchName, true, {
      force: true,
      requireRegistry: false,
    }).catch(() => {});
  }

  // Fake ws-* single-repo worktree containing a `.git` file and a normal business dir `src/`
  const fakeWsSingle = path.join(WORKTREES_DIR, 'ws-999-fake-single');
  const fakeSubSrc = path.join(fakeWsSingle, 'src');
  fs.mkdirSync(fakeSubSrc, { recursive: true });
  fs.writeFileSync(path.join(fakeWsSingle, '.git'), 'gitdir: /nonexistent/.git/worktrees/x\n', 'utf8');
  fs.writeFileSync(path.join(fakeSubSrc, 'keep.ts'), 'export const precious = true;\n', 'utf8');
  try {
    await assert.rejects(
      removeStorageWorktree('ws-999-fake-single/src'),
      (err) => err instanceof StorageActionError && err.statusCode === 403
    );
    assert.ok(fs.existsSync(path.join(fakeSubSrc, 'keep.ts')), 'business subdir inside ws-* worktree must remain untouched');
  } finally {
    fs.rmSync(fakeWsSingle, { recursive: true, force: true });
  }
});

test('Audit P1-01/02/03/07/08: strict workspaceId & access validation, MR repo binding, re-dirty auto-complete guard, and stale batch cleanup guard', async () => {
  // P1-01 strict parseOptionalWorkspaceId
  assert.equal(parseOptionalWorkspaceId(undefined), undefined);
  for (const bad of [null, 123, true, {}, [], '', '   ']) {
    assert.throws(() => parseOptionalWorkspaceId(bad), (err) => err.status === 400);
  }

  // P1-02 strict access/workspaceMode never promotes invalid access to write
  assert.throws(
    () => parseStrictLinkedWorkspacesInput([{ repoId: 'r1', access: 'read-only' }]),
    (err) => err.status === 400
  );
  assert.throws(
    () => parseStrictLinkedWorkspacesInput([{ repoId: 'r1', access: 'write', workspaceMode: 'bad' }]),
    (err) => err.status === 400
  );
  assert.deepEqual(sanitizeLinkedWorkspacePrefs([{ repoId: 'r1', access: 'READONLY' }]), []);

  // P1-03 + P1-07 + P1-08
  const { repoDir: dirA } = createGitRepoWithOrigin('p1-repo-a');
  const { repoDir: dirB } = createGitRepoWithOrigin('p1-repo-b');
  const repoA = registerRepo('p1-a', 'p1-a', dirA);
  const repoB = registerRepo('p1-b', 'p1-b', dirB);
  upsertRepo({ ...repoA, codeup_repo_id: 'codeup-id-A' });
  upsertRepo({ ...repoB, codeup_repo_id: 'codeup-id-B' });

  const runId = 'run-p1-audit';
  const created = await createMultiTaskWorktrees(
    [
      { workspaceId: `${runId}:primary`, repo: repoA, baseBranch: 'develop' },
      { workspaceId: `${runId}:ws1`, repo: repoB, baseBranch: 'develop' },
    ],
    'FGWH-111',
    runId
  );
  const [wtA, wtB] = created.items;
  fs.writeFileSync(path.join(wtA.worktreePath, 'a.txt'), 'v1\n', 'utf8');
  fs.writeFileSync(path.join(wtB.worktreePath, 'b.txt'), 'v1\n', 'utf8');

  makeBaseRun(runId, repoA, {
    worktree_path: wtA.worktreePath,
    workspace_root_path: created.containerDir,
    branch_name: wtA.branchName,
    base_branch: 'develop',
  });
  replaceRunWorkspaces(runId, [
    {
      id: `${runId}:primary`,
      run_id: runId,
      repo_id: repoA.id,
      repo_name: repoA.name,
      source_path: repoA.local_path,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtA.worktreePath,
      branch_name: wtA.branchName,
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${runId}:ws1`,
      run_id: runId,
      repo_id: repoB.id,
      repo_name: repoB.name,
      source_path: repoB.local_path,
      is_git: true,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: wtB.worktreePath,
      branch_name: wtB.branchName,
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      sort_order: 1,
      created_at: Date.now(),
    },
  ]);

  const srv = await startTestAppServer();
  try {
    // P1-01 HTTP check: numeric workspaceId rejected with 400 (never silently hits primary)
    const badWsType = await fetch(`${srv.baseUrl}/api/runs/${runId}/commit-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 12345, commitMessage: 'bad', push: false }),
    });
    assert.equal(badWsType.status, 400);

    // P1-03 HTTP check: create-mr with mismatched codeupRepoId targeting repoB while ws=repoA rejected with 400!
    const badMrRes = await fetch(`${srv.baseUrl}/api/runs/${runId}/create-mr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: `${runId}:primary`, codeupRepoId: 'codeup-id-B', title: 'cross' }),
    });
    assert.equal(badMrRes.status, 400);

    // P1-07: Push A, then modify A again, then push B -> run MUST stay 'waiting_review' (NOT 'completed')!
    const pushA = await fetch(`${srv.baseUrl}/api/runs/${runId}/commit-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: `${runId}:primary`, commitMessage: 'feat: a v1', push: true }),
    });
    assert.equal(pushA.status, 200);
    // Re-dirty A after push!
    fs.writeFileSync(path.join(wtA.worktreePath, 'a.txt'), 'v2 uncommitted edit!\n', 'utf8');
    const pushB = await fetch(`${srv.baseUrl}/api/runs/${runId}/commit-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: `${runId}:ws1`, commitMessage: 'feat: b v1', push: true }),
    });
    assert.equal(pushB.status, 200);
    assert.equal(getRunById(runId)?.status, 'waiting_review', 're-dirtied Repo A must block auto-complete');

    // P1-08: Stale tryBatchCleanupWorktree referencing an old path that no longer matches DB worktree_path MUST abort without wiping DB!
    const staleCleanup = await tryBatchCleanupWorktree({
      worktreePath: path.join(WORKTREES_DIR, 'stale-old-path-never-matches'),
      runId,
      workspaceId: `${runId}:primary`,
    });
    assert.equal(staleCleanup.removed, false);
    assert.equal(staleCleanup.reason, 'unverified_ownership');
    assert.equal(
      listRunWorkspaces(runId).find((w) => w.id === `${runId}:primary`)?.worktree_path,
      wtA.worktreePath
    );
  } finally {
    await srv.close();
    await cleanupWorktree(repoA.local_path, wtA.worktreePath, wtA.branchName, true, {
      force: true,
      requireRegistry: false,
    }).catch(() => {});
    await cleanupWorktree(repoB.local_path, wtB.worktreePath, wtB.branchName, true, {
      force: true,
      requireRegistry: false,
    }).catch(() => {});
    fs.rmSync(created.containerDir, { recursive: true, force: true });
  }
});

test('Round-3 Audit Hardening: Git dirty readonly re-edit, P0-02 local-image/open-file isolation, P0-03 unverified ws-* protection, P1-04/06/07/08', async () => {
  const { repoDir: dirA } = createGitRepoWithOrigin('r3-repo-a');
  const { repoDir: dirB } = createGitRepoWithOrigin('r3-repo-b');
  const { repoDir: dirRef } = createGitRepoWithOrigin('r3-git-ref');
  const repoA = registerRepo('r3-repo-a', 'r3-repo-a', dirA);
  const repoB = registerRepo('r3-repo-b', 'r3-repo-b', dirB);
  const gitRef = registerRepo('r3-git-ref', 'r3-git-ref', dirRef);
  const nonGitDir = path.join(scratchRoot, 'r3-nongit-mid');
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.writeFileSync(path.join(nonGitDir, 'notes.txt'), 'hello\n', 'utf8');
  const nonGitRec = registerRepo('r3-nongit-mid', 'r3-nongit-mid', nonGitDir, { isGit: false });

  // 0. P0-01 D: Readonly reference root overlapping RUN_ASSETS_DIR/<runId> MUST be rejected by validateExecutionRootIsolation!
  const overlapRunId = 'r3assetoverlap01';
  const overlapRun = makeBaseRun(overlapRunId, repoA, { worktree_path: dirA, workspace_mode: 'direct' });
  const runAssetsDirForOverlap = path.join(RUN_ASSETS_DIR, overlapRunId);
  fs.mkdirSync(runAssetsDirForOverlap, { recursive: true });
  replaceRunWorkspaces(overlapRunId, [
    {
      id: `${overlapRunId}:primary`,
      run_id: overlapRunId,
      repo_id: repoA.id,
      repo_name: repoA.name,
      source_path: dirA,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: dirA,
      branch_name: 'develop',
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: `${overlapRunId}:ws1`,
      run_id: overlapRunId,
      repo_id: 'fake-ref-assets',
      repo_name: 'assets-parent',
      source_path: RUN_ASSETS_DIR,
      is_git: false,
      role: 'linked',
      access: 'readonly',
      workspace_mode: 'direct',
      worktree_path: RUN_ASSETS_DIR,
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 1,
      created_at: Date.now(),
    },
  ]);
  assert.throws(
    () =>
      validateExecutionRootIsolation(getRunById(overlapRunId) || overlapRun, {
        mode: 'execute',
        permissionMode: 'workspace',
      }),
    /路径重叠/
  );

  // 1. P0-01 A: Git readonly reference repo already has dirty spec.md -> re-editing spec.md (identical porcelain!) MUST be detected!
  const specFile = path.join(gitRef.local_path, 'README.md');
  fs.writeFileSync(specFile, 'user pre-existing dirty edit v1\n', 'utf8');
  const refSnaps = await snapshotReferenceRoots([gitRef.local_path]);
  assert.equal(refSnaps.length, 1);
  assert.equal(refSnaps[0].isGit, true);
  assert.equal(refSnaps[0].complete, true);
  // Modify the ALREADY-dirty file again (HEAD & `git status --porcelain` stay identical: ` M README.md`!)
  fs.writeFileSync(specFile, 'ai mutated dirty edit v2!\n', 'utf8');
  const refViolations = await verifyReferenceRootsUnchanged(refSnaps);
  assert.equal(refViolations.length, 1);
  assert.equal(refViolations[0].severity, 'violation');

  // 2. P0-03 B: Single-repo worktree with serial === 'WS' MUST NOT collide with `ws-*` container namespace
  const wsSerialWt = await createTaskWorktree(repoA, 'WS', 'r3wsserial000001', 'develop');
  try {
    assert.equal(
      path.basename(wsSerialWt.worktreePath).toLowerCase().startsWith('ws-'),
      false,
      `serial 'WS' must not start with ws-: ${wsSerialWt.worktreePath}`
    );
  } finally {
    await cleanupWorktree(repoA.local_path, wsSerialWt.worktreePath, wsSerialWt.branchName, true, {
      force: true,
      requireRegistry: false,
    }).catch(() => {});
  }

  // 3. P0-03 A: Non-empty unverified top-level `ws-*` dir (no marker, no DB, no .git) MUST be rejected and NEVER deleted!
  const unverifiedWsDir = path.join(WORKTREES_DIR, 'ws-unverified-legacy-9999');
  const preciousFile = path.join(unverifiedWsDir, 'precious-code.ts');
  fs.mkdirSync(unverifiedWsDir, { recursive: true });
  fs.writeFileSync(preciousFile, 'export const important = 42;\n', 'utf8');
  try {
    await assert.rejects(
      () => removeStorageWorktree('ws-unverified-legacy-9999', { force: true }),
      (err) => err instanceof StorageActionError && err.statusCode === 400
    );
    assert.equal(fs.existsSync(preciousFile), true, 'precious file inside unverified ws-* dir must survive');
  } finally {
    fs.rmSync(unverifiedWsDir, { recursive: true, force: true });
  }

  // 4. P1-06: commitRecreatedWorkspaces with a missing workspace ID MUST rollback the whole SQLite transaction!
  const runTxId = 'r3txroll00000001';
  makeBaseRun(runTxId, repoA, {
    branch_name: 'ai/old-a',
    worktree_path: '',
    session_id: 'old-session',
  });
  replaceRunWorkspaces(runTxId, [
    {
      id: `${runTxId}:primary`,
      run_id: runTxId,
      repo_id: repoA.id,
      repo_name: repoA.name,
      source_path: repoA.local_path,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: '',
      branch_name: 'ai/old-a',
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);
  assert.throws(
    () =>
      commitRecreatedWorkspaces(
        runTxId,
        [
          {
            id: `${runTxId}:primary`,
            worktree_path: '/should/be/rolled/back',
            branch_name: 'ai/new-a',
            base_branch: 'develop',
            repo_common_dir: '',
          },
          {
            id: `${runTxId}:nonexistent`,
            worktree_path: '/missing',
            branch_name: 'ai/missing',
            base_branch: 'develop',
            repo_common_dir: '',
          },
        ],
        { session_id: '' }
      ),
    (err) => err && err.status === 404
  );
  // Primary workspace AND run session_id must remain untouched (transaction rolled back!)
  assert.equal(listRunWorkspaces(runTxId)[0].worktree_path, '');
  assert.equal(getRunById(runTxId)?.session_id, 'old-session');

  // 5. P0-02: Cleaned worktree run -> GET /local-image MUST NOT fall back to reading main repo file!
  const mainRepoImg = path.join(repoA.local_path, 'secret-main.png');
  // Minimal 1x1 PNG header bytes
  fs.writeFileSync(
    mainRepoImg,
    Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex')
  );
  const srv = await startTestAppServer();
  try {
    const imgRes = await fetch(
      `${srv.baseUrl}/api/runs/${runTxId}/local-image?path=${encodeURIComponent('secret-main.png')}`
    );
    assert.notEqual(imgRes.status, 200, 'cleaned worktree run must NEVER serve image from main repo');
  } finally {
    await srv.close();
  }

  // 6. P1-07: Merged Repo A receives a new clean local commit -> computeShouldAutoCompleteRun returns false & invalidate resets to pending!
  const runDelivId = 'r3deliv000000001';
  const created = await createMultiTaskWorktrees(
    [
      { workspaceId: `${runDelivId}:primary`, repo: repoA, baseBranch: 'develop' },
      { workspaceId: `${runDelivId}:ws1`, repo: repoB, baseBranch: 'develop' },
    ],
    'R3-DELIV',
    runDelivId
  );
  const wtA = created.items[0];
  const wtB = created.items[1];
  try {
    const headA1 = git(wtA.worktreePath, ['rev-parse', 'HEAD']).trim();
    const headB1 = git(wtB.worktreePath, ['rev-parse', 'HEAD']).trim();
    makeBaseRun(runDelivId, repoA, {
      workspace_root_path: created.containerDir,
      branch_name: wtA.branchName,
      worktree_path: wtA.worktreePath,
    });
    replaceRunWorkspaces(runDelivId, [
      {
        id: `${runDelivId}:primary`,
        run_id: runDelivId,
        repo_id: repoA.id,
        repo_name: repoA.name,
        source_path: repoA.local_path,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: wtA.worktreePath,
        branch_name: wtA.branchName,
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'merged',
        delivered_head_oid: headA1,
        sort_order: 0,
        created_at: Date.now(),
      },
      {
        id: `${runDelivId}:ws1`,
        run_id: runDelivId,
        repo_id: repoB.id,
        repo_name: repoB.name,
        source_path: repoB.local_path,
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: wtB.worktreePath,
        branch_name: wtB.branchName,
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pushed',
        delivered_head_oid: headB1,
        sort_order: 1,
        created_at: Date.now(),
      },
    ]);

    // Both clean at delivered HEAD -> can auto-complete
    assert.equal(await computeShouldAutoCompleteRun(getRunById(runDelivId)), true);

    // Now make a brand-new CLEAN local commit in already-merged Repo A!
    fs.writeFileSync(path.join(wtA.worktreePath, 'post-merge.txt'), 'new commit after merge\n', 'utf8');
    git(wtA.worktreePath, ['add', 'post-merge.txt']);
    git(wtA.worktreePath, ['commit', '-m', 'feat: post-merge change']);
    assert.equal(
      await computeShouldAutoCompleteRun(getRunById(runDelivId)),
      false,
      'merged workspace with new clean local commit MUST block auto-complete'
    );
    await invalidateModifiedWorkspaceDeliveries(getRunById(runDelivId));
    assert.equal(
      listRunWorkspaces(runDelivId).find((w) => w.id === `${runDelivId}:primary`)?.delivery_status,
      'pending',
      'invalidateModifiedWorkspaceDeliveries must reset merged workspace with advanced HEAD to pending'
    );

    // 7. P1-08: Empty verified container cleanup blocked with 409 while owner holds runControlLock
    await cleanupWorktree(repoA.local_path, wtA.worktreePath, wtA.branchName, true, {
      force: true,
      requireRegistry: false,
    });
    await cleanupWorktree(repoB.local_path, wtB.worktreePath, wtB.branchName, true, {
      force: true,
      requireRegistry: false,
    });
    // Container still exists and is empty (only marker)
    assert.equal(fs.existsSync(created.containerDir), true);
    const releaseCtrl = acquireRunControlLock(runDelivId, '模拟重建');
    try {
      await assert.rejects(
        () => removeStorageWorktree(path.basename(created.containerDir), { force: true }),
        (err) => err instanceof StorageActionError && err.statusCode === 409
      );
    } finally {
      releaseCtrl();
    }
  } finally {
    await cleanupWorktree(repoA.local_path, wtA.worktreePath, wtA.branchName, true, {
      force: true,
      requireRegistry: false,
    }).catch(() => {});
    await cleanupWorktree(repoB.local_path, wtB.worktreePath, wtB.branchName, true, {
      force: true,
      requireRegistry: false,
    }).catch(() => {});
    fs.rmSync(created.containerDir, { recursive: true, force: true });
  }

  // 8. P1-04: Non-Git writable workspace turned into Git repo mid-session -> precheckWritableRunWorkspaces rejects!
  const runNgId = 'r3ngmid000000001';
  makeBaseRun(runNgId, nonGitRec, {
    workspace_mode: 'direct',
    branch_name: '',
    base_branch: '',
    worktree_path: nonGitDir,
  });
  replaceRunWorkspaces(runNgId, [
    {
      id: `${runNgId}:primary`,
      run_id: runNgId,
      repo_id: nonGitRec.id,
      repo_name: nonGitRec.name,
      source_path: nonGitDir,
      is_git: false,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: nonGitDir,
      branch_name: '',
      base_branch: '',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);
  await precheckWritableRunWorkspaces(getRunById(runNgId), {
    mode: 'execute',
    permissionMode: 'workspace',
    actionLabel: 'Coder 自动修复',
    excludeRunId: runNgId,
  });
  // Mid-session `git init` inside the non-Git workspace!
  git(nonGitDir, ['init', '-b', 'main']);
  await assert.rejects(
    () =>
      precheckWritableRunWorkspaces(getRunById(runNgId), {
        mode: 'execute',
        permissionMode: 'workspace',
        actionLabel: 'Coder 自动修复',
        excludeRunId: runNgId,
      }),
    /已变为 Git 仓库/
  );
});

test('Yunxiao Activities normalization & Quick Prompt Preset source preservation', () => {
  const activities = normalizeWorkitemActivities([
    {
      eventId: 'act-1',
      eventType: 'WORKITEM_CREATE',
      actionType: 'ADD',
      eventTime: 1797839064000,
      operator: { id: 'u1', name: '巫玲玲' },
      property: { propertyName: '任务' },
    },
    {
      eventId: 'act-2',
      eventType: 'WORKITEM_COMMENT',
      actionType: 'ADD',
      eventTime: 1797843594000,
      operator: { id: 'u2', name: '张宝艺' },
    },
    {
      eventId: 'act-3',
      eventType: 'WORKITEM_UPDATE_STATUS',
      actionType: 'UPDATE',
      eventTime: 1797843598000,
      operator: { id: 'u2', name: '张宝艺' },
      property: { propertyId: 'status', propertyName: 'status' },
      oldValue: [{ displayValue: '待处理' }],
      newValue: [{ displayValue: '测试中' }],
    },
  ]);
  // Comment event filtered out, sorted newest-first
  assert.equal(activities.length, 2);
  assert.equal(activities[0].id, 'act-3');
  assert.equal(activities[0].operatorName, '张宝艺');
  assert.equal(activities[0].summary, '将 状态 从 待处理 置为 测试中');
  assert.equal(activities[1].id, 'act-1');
  assert.equal(activities[1].operatorName, '巫玲玲');
  assert.equal(activities[1].summary, '创建了 任务');

  // Quick prompt preset source tagging
  const cleaned = sanitizeQuickPromptPresets([
    { label: '内置项', text: '内容 A', source: 'system' },
    { label: '自建项', text: '内容 B', source: 'custom' },
    { label: '旧数据项', text: '内容 C', source: 'bogus' },
  ]);
  assert.equal(cleaned.length, 3);
  assert.equal(cleaned[0].source, 'system');
  assert.equal(cleaned[1].source, 'custom');
  assert.equal(cleaned[2].source, undefined);
  const roundTripped = parseQuickPromptPresets(JSON.stringify(cleaned), []);
  assert.equal(roundTripped[0].source, 'system');
  assert.equal(roundTripped[1].source, 'custom');
});

test('Round-4 Audit Hardening: P1-05 pre-creation WORKTREES_DIR overlap, P1-04 empty branch protection, P1-07 legacy empty-OID merged fail-closed, P0-01 large untracked & invalid git probe', async () => {
  const { repoDir: dirPrimary } = createGitRepoWithOrigin('r4-primary');
  const { repoDir: dirSecond } = createGitRepoWithOrigin('r4-second');
  const repoPrimary = registerRepo('r4-primary', 'r4-primary', dirPrimary);
  const repoSecond = registerRepo('r4-second', 'r4-second', dirSecond);

  // 1. P1-05: Readonly reference dir pointing to WORKTREES_DIR MUST be rejected in validateAndPlanRunWorkspaces BEFORE any worktree/container is created!
  const wtRootAsRef = registerRepo('r4-wt-root-ref', 'r4-wt-root-ref', WORKTREES_DIR, {
    isGit: false,
  });
  try {
    await assert.rejects(
      () =>
        validateAndPlanRunWorkspaces({
          runId: 'r4preoverlap0001',
          primaryRepo: repoPrimary,
          primaryWorkspaceMode: 'worktree',
          linkedWorkspaces: [{ repoId: wtRootAsRef.id, access: 'readonly', workspaceMode: 'direct' }],
        }),
      /路径重叠/
    );
  } finally {
    deleteRepo(wtRootAsRef.id);
  }

  // 2. P0-01 A/B: Git untracked > 4MB file marks `complete: false` & reports `incomplete` honestly; missing ref dir reports `violation`!
  const { repoDir: dirLargeRef } = createGitRepoWithOrigin('r4-large-ref');
  fs.writeFileSync(path.join(dirLargeRef, 'huge-untracked.bin'), Buffer.alloc(4 * 1024 * 1024 + 64, 0x41));
  const largeSnaps = await snapshotReferenceRoots([
    dirLargeRef,
    path.join(scratchRoot, 'nonexistent-ref-dir-r4'),
  ]);
  assert.equal(largeSnaps.length, 2);
  assert.equal(largeSnaps[0].complete, false);
  assert.equal(largeSnaps[1].missingBefore, true);
  const largeVer = await verifyReferenceRootsUnchanged(largeSnaps);
  assert.equal(largeVer.some((v) => v.dirPath === dirLargeRef && v.severity === 'incomplete'), true);
  assert.equal(
    largeVer.some((v) => v.dirPath.endsWith('nonexistent-ref-dir-r4') && v.severity === 'violation'),
    true
  );

  // 3. P1-04: Git workspace with empty `branch_name` on protected branch `main` MUST still be blocked by precheckWritableRunWorkspaces!
  const { repoDir: dirMain } = createGitRepoWithOrigin('r4-main-empty-br', 'main');
  const repoMain = registerRepo('r4-main-empty-br', 'r4-main-empty-br', dirMain, {
    baseBranch: 'main',
    protectedBranches: 'main,master',
  });
  const emptyBrRunId = 'r4emptybr0000001';
  makeBaseRun(emptyBrRunId, repoMain, {
    workspace_mode: 'direct',
    worktree_path: dirMain,
    branch_name: '',
    base_branch: 'main',
  });
  replaceRunWorkspaces(emptyBrRunId, [
    {
      id: `${emptyBrRunId}:primary`,
      run_id: emptyBrRunId,
      repo_id: repoMain.id,
      repo_name: repoMain.name,
      source_path: dirMain,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: dirMain,
      branch_name: '',
      base_branch: 'main',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);
  await assert.rejects(
    () =>
      precheckWritableRunWorkspaces(getRunById(emptyBrRunId), {
        mode: 'execute',
        permissionMode: 'workspace',
        actionLabel: '双 AI 自动修复写入',
        excludeRunId: emptyBrRunId,
      }),
    /保护分支|受保护/
  );

  // 4. P1-07: Legacy migrated `merged` workspace with empty `delivered_head_oid` MUST NOT auto-complete while worktree still exists!
  const legacyMergeRunId = 'r4legacymerge001';
  const created = await createMultiTaskWorktrees(
    [
      { workspaceId: `${legacyMergeRunId}:primary`, repo: repoPrimary, baseBranch: 'develop' },
      { workspaceId: `${legacyMergeRunId}:ws1`, repo: repoSecond, baseBranch: 'develop' },
    ],
    'R4-LEG',
    legacyMergeRunId
  );
  try {
    const headSecond = git(created.items[1].worktreePath, ['rev-parse', 'HEAD']).trim();
    makeBaseRun(legacyMergeRunId, repoPrimary, {
      workspace_root_path: created.containerDir,
      worktree_path: created.items[0].worktreePath,
      branch_name: created.items[0].branchName,
    });
    replaceRunWorkspaces(legacyMergeRunId, [
      {
        id: `${legacyMergeRunId}:primary`,
        run_id: legacyMergeRunId,
        repo_id: repoPrimary.id,
        repo_name: repoPrimary.name,
        source_path: dirPrimary,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: created.items[0].worktreePath,
        branch_name: created.items[0].branchName,
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'merged',
        delivered_head_oid: '', // empty legacy OID!
        sort_order: 0,
        created_at: Date.now(),
      },
      {
        id: `${legacyMergeRunId}:ws1`,
        run_id: legacyMergeRunId,
        repo_id: repoSecond.id,
        repo_name: repoSecond.name,
        source_path: dirSecond,
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: created.items[1].worktreePath,
        branch_name: created.items[1].branchName,
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pushed',
        delivered_head_oid: headSecond,
        sort_order: 1,
        created_at: Date.now(),
      },
    ]);
    assert.equal(
      await computeShouldAutoCompleteRun(getRunById(legacyMergeRunId)),
      false,
      'legacy merged workspace with empty delivered_head_oid must fail closed'
    );

    // Also verify single writable-Git workspace with empty delivered_head_oid fails closed (P1-07 uniform rule)
    const singleEmptyOidRunId = 'r4singleoid00001';
    makeBaseRun(singleEmptyOidRunId, repoPrimary, {
      worktree_path: created.items[0].worktreePath,
      branch_name: created.items[0].branchName,
    });
    replaceRunWorkspaces(singleEmptyOidRunId, [
      {
        id: `${singleEmptyOidRunId}:primary`,
        run_id: singleEmptyOidRunId,
        repo_id: repoPrimary.id,
        repo_name: repoPrimary.name,
        source_path: dirPrimary,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: created.items[0].worktreePath,
        branch_name: created.items[0].branchName,
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'merged',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: Date.now(),
      },
    ]);
    assert.equal(
      await computeShouldAutoCompleteRun(getRunById(singleEmptyOidRunId)),
      false,
      'single-workspace merged run with empty delivered_head_oid must also fail closed'
    );
  } finally {
    await cleanupWorktree(
      dirPrimary,
      created.items[0].worktreePath,
      created.items[0].branchName,
      true,
      { force: true, requireRegistry: false }
    ).catch(() => {});
    await cleanupWorktree(
      dirSecond,
      created.items[1].worktreePath,
      created.items[1].branchName,
      true,
      { force: true, requireRegistry: false }
    ).catch(() => {});
    fs.rmSync(created.containerDir, { recursive: true, force: true });
  }
});

test('Pre-Release Deep Audit Regressions: multi-dirty DELETE, direct+linked recreate mirror, local_committed/merge-local OID, cleanup-completed legacy run, richtext proxy rewrite, activities budget & rich-text sanitization, v0.5.3 DB migration', async () => {
  const { repoDir: dirA } = createGitRepoWithOrigin('pr-repo-a');
  const { repoDir: dirB } = createGitRepoWithOrigin('pr-repo-b');
  const repoA = registerRepo('pr-repo-a', 'pr-repo-a', dirA);
  const repoB = registerRepo('pr-repo-b', 'pr-repo-b', dirB);

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    // 1. P0-01: Multi-dirty DELETE lists ALL dirty repos and deletes NOTHING on disk
    const multiDirtyRunId = 'prmultidirty0001';
    const createdDirty = await createMultiTaskWorktrees(
      [
        { workspaceId: `${multiDirtyRunId}:primary`, repo: repoA, baseBranch: 'develop' },
        { workspaceId: `${multiDirtyRunId}:ws1`, repo: repoB, baseBranch: 'develop' },
      ],
      'PR-DIRTY',
      multiDirtyRunId
    );
    try {
      const wtA = createdDirty.items[0];
      const wtB = createdDirty.items[1];
      fs.writeFileSync(path.join(wtA.worktreePath, 'dirty-a.txt'), 'uncommitted A\n', 'utf8');
      fs.writeFileSync(path.join(wtB.worktreePath, 'dirty-b.txt'), 'uncommitted B\n', 'utf8');
      makeBaseRun(multiDirtyRunId, repoA, {
        workspace_root_path: createdDirty.containerDir,
        worktree_path: wtA.worktreePath,
        branch_name: wtA.branchName,
        status: 'waiting_review',
      });
      replaceRunWorkspaces(multiDirtyRunId, [
        {
          id: `${multiDirtyRunId}:primary`,
          run_id: multiDirtyRunId,
          repo_id: repoA.id,
          repo_name: repoA.name,
          source_path: dirA,
          is_git: true,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          worktree_path: wtA.worktreePath,
          branch_name: wtA.branchName,
          base_branch: 'develop',
          repo_common_dir: '',
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: Date.now(),
        },
        {
          id: `${multiDirtyRunId}:ws1`,
          run_id: multiDirtyRunId,
          repo_id: repoB.id,
          repo_name: repoB.name,
          source_path: dirB,
          is_git: true,
          role: 'linked',
          access: 'write',
          workspace_mode: 'worktree',
          worktree_path: wtB.worktreePath,
          branch_name: wtB.branchName,
          base_branch: 'develop',
          repo_common_dir: '',
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 1,
          created_at: Date.now(),
        },
      ]);

      const delRes = await fetch(`${baseUrl}/api/runs/${multiDirtyRunId}`, { method: 'DELETE' });
      assert.equal(delRes.status, 409);
      const delJson = await delRes.json();
      assert.equal(delJson.code, 'WORKTREE_DIRTY');
      assert.deepEqual(delJson.dirtyRepoNames, ['pr-repo-a', 'pr-repo-b']);
      assert.match(delJson.error, /pr-repo-a/);
      assert.match(delJson.error, /pr-repo-b/);
      assert.equal(fs.existsSync(wtA.worktreePath), true, 'wtA must stay intact on 409');
      assert.equal(fs.existsSync(wtB.worktreePath), true, 'wtB must stay intact on 409');
    } finally {
      for (const it of createdDirty.items) {
        await cleanupWorktree(it.repo.local_path, it.worktreePath, it.branchName, true, {
          force: true,
          requireRegistry: false,
        }).catch(() => {});
      }
      fs.rmSync(createdDirty.containerDir, { recursive: true, force: true });
    }

    // 2. P1-01: Primary direct + linked worktree where runs.worktree_path was empty -> commitRecreatedWorkspaces restores primary mirror
    const mirrorRunId = 'prdirectmirror01';
    makeBaseRun(mirrorRunId, repoA, {
      workspace_mode: 'direct',
      worktree_path: '',
      branch_name: '',
      status: 'failed',
    });
    replaceRunWorkspaces(mirrorRunId, [
      {
        id: `${mirrorRunId}:primary`,
        run_id: mirrorRunId,
        repo_id: repoA.id,
        repo_name: repoA.name,
        source_path: dirA,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'direct',
        worktree_path: dirA,
        branch_name: 'develop',
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: Date.now(),
      },
      {
        id: `${mirrorRunId}:ws1`,
        run_id: mirrorRunId,
        repo_id: repoB.id,
        repo_name: repoB.name,
        source_path: dirB,
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: '',
        branch_name: '',
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 1,
        created_at: Date.now(),
      },
    ]);
    const recreatedRun = commitRecreatedWorkspaces(
      mirrorRunId,
      [
        {
          id: `${mirrorRunId}:ws1`,
          worktree_path: path.join(WORKTREES_DIR, 'fake-recreated-b'),
          branch_name: 'ai/pr-mirror-b',
          base_branch: 'develop',
          repo_common_dir: '',
        },
      ],
      { status: 'waiting_review', error_message: '' }
    );
    assert.equal(recreatedRun?.worktree_path, dirA, 'runs.worktree_path must sync from primary direct workspace');
    assert.equal(recreatedRun?.branch_name, 'develop');

    // 3. P1-02: local_committed (even with missing base branch) & pending with drifted branch/missing base MUST NOT auto-complete
    const { repoDir: dirNoBase } = createGitRepoWithOrigin('pr-no-base', 'feature-only');
    const repoNoBase = registerRepo('pr-no-base', 'pr-no-base', dirNoBase, { baseBranch: 'develop' });
    const localCommitRunId = 'prlocalcommit001';
    const headNoBase = git(dirNoBase, ['rev-parse', 'HEAD']).trim();
    makeBaseRun(localCommitRunId, repoNoBase, {
      workspace_mode: 'direct',
      worktree_path: dirNoBase,
      branch_name: 'feature-only',
      base_branch: 'develop',
    });
    replaceRunWorkspaces(localCommitRunId, [
      {
        id: `${localCommitRunId}:primary`,
        run_id: localCommitRunId,
        repo_id: repoNoBase.id,
        repo_name: repoNoBase.name,
        source_path: dirNoBase,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'direct',
        worktree_path: dirNoBase,
        branch_name: 'feature-only',
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'local_committed',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: Date.now(),
      },
      {
        id: `${localCommitRunId}:ws1`,
        run_id: localCommitRunId,
        repo_id: repoB.id,
        repo_name: repoB.name,
        source_path: dirB,
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'direct',
        worktree_path: dirB,
        branch_name: 'develop',
        base_branch: 'develop',
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pushed',
        delivered_head_oid: git(dirB, ['rev-parse', 'HEAD']).trim(),
        sort_order: 1,
        created_at: Date.now(),
      },
    ]);
    assert.equal(
      await computeShouldAutoCompleteRun(getRunById(localCommitRunId)),
      false,
      'local_committed workspace with missing base branch must never auto-complete'
    );
    // Also verify `pending` with missing base branch fails closed
    updateRunWorkspace(localCommitRunId, `${localCommitRunId}:primary`, { delivery_status: 'pending' });
    assert.equal(
      await computeShouldAutoCompleteRun(getRunById(localCommitRunId)),
      false,
      'pending workspace with unresolvable base branch must fail closed'
    );
    // Also verify `pending` writable Git workspace with empty branch_name fails closed (even when base branch resolves)
    updateRunWorkspace(localCommitRunId, `${localCommitRunId}:primary`, {
      delivery_status: 'pending',
      branch_name: '',
      base_branch: 'feature-only',
    });
    assert.equal(
      await computeShouldAutoCompleteRun(getRunById(localCommitRunId)),
      false,
      'pending writable Git workspace with empty branch_name must fail closed'
    );
    assert.ok(headNoBase.length >= 40);

    // 4. BE-P1-1: merge-local after worktree cleanup resolves branch OID in main repo & auto-completes run
    const cleanedMergeRunId = 'prcleanmerge0001';
    const wtCleanMerge = await createTaskWorktree(repoA, 'PR-M1', cleanedMergeRunId, 'develop');
    fs.writeFileSync(path.join(wtCleanMerge.worktreePath, 'merged-feature.txt'), 'hello merge\n', 'utf8');
    git(wtCleanMerge.worktreePath, ['add', 'merged-feature.txt']);
    git(wtCleanMerge.worktreePath, ['commit', '-m', 'feat: after cleanup merge']);
    const expectedMergedOid = git(wtCleanMerge.worktreePath, ['rev-parse', 'HEAD']).trim();
    // Clean worktree while keeping local task branch intact
    await cleanupWorktree(dirA, wtCleanMerge.worktreePath, wtCleanMerge.branchName, false, {
      force: true,
      expectedRunId: cleanedMergeRunId,
      requireRegistry: false,
    });
    const repoAIdentity = await getRepoIdentityFingerprint(dirA);
    makeBaseRun(cleanedMergeRunId, repoA, {
      worktree_path: '',
      branch_name: wtCleanMerge.branchName,
      base_branch: 'develop',
      repo_common_dir: repoAIdentity,
      status: 'waiting_review',
    });
    replaceRunWorkspaces(cleanedMergeRunId, [
      {
        id: `${cleanedMergeRunId}:primary`,
        run_id: cleanedMergeRunId,
        repo_id: repoA.id,
        repo_name: repoA.name,
        source_path: dirA,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: '',
        branch_name: wtCleanMerge.branchName,
        base_branch: 'develop',
        repo_common_dir: repoAIdentity,
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: Date.now(),
      },
    ]);
    const mergeRes = await fetch(`${baseUrl}/api/runs/${cleanedMergeRunId}/merge-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetBranch: 'develop', push: false }),
    });
    assert.equal(mergeRes.status, 200);
    const updatedMergedWs = listRunWorkspaces(cleanedMergeRunId)[0];
    assert.equal(updatedMergedWs.delivery_status, 'merged');
    assert.equal(updatedMergedWs.delivered_head_oid, expectedMergedOid);
    assert.equal(getRunById(cleanedMergeRunId)?.status, 'completed');

    // 5. BE-P1-2: POST /api/runs/cleanup-completed cleans legacy 0-row run (no run_workspaces rows)
    const legacyCleanupRunId = 'prlegacyclean001';
    const wtLegacy = await createTaskWorktree(repoB, 'PR-LEG', legacyCleanupRunId, 'develop');
    makeBaseRun(legacyCleanupRunId, repoB, {
      worktree_path: wtLegacy.worktreePath,
      branch_name: wtLegacy.branchName,
      base_branch: 'develop',
      status: 'completed',
    });
    assert.equal(listRunWorkspaces(legacyCleanupRunId).length, 0);
    const batchRes = await fetch(`${baseUrl}/api/runs/cleanup-completed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runIds: [legacyCleanupRunId] }),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.cleaned, 1);
    assert.equal(batchJson.skippedProtected, 0);
    assert.equal(fs.existsSync(wtLegacy.worktreePath), false);

    // 6. P1-04 / FE-P1-1: Plain-Markdown Yunxiao richtext rewrites `fileIdentifier` to proxy URL outside code fences, ignores fenced/inline code
    const rawMd = [
      '真实截图：![[测试]报错.png](https://devops.aliyun.com/download?fileIdentifier=realFile99)',
      '行内示例：`![示例](https://devops.aliyun.com/download?fileIdentifier=inlineCode1)`',
      '```markdown',
      '![代码块图](https://devops.aliyun.com/download?fileIdentifier=fencedCode2)',
      '```',
    ].join('\n');
    const parsedMd = parseYunxiaoRichText(rawMd, 'wi-md-1');
    assert.equal(parsedMd.images.length, 1);
    assert.equal(parsedMd.images[0].fileId, 'realFile99');
    assert.match(parsedMd.markdown, /!\[(?:\[测试\]报错\.png)\]\(\/api\/yunxiao\/workitems\/wi-md-1\/files\/realFile99\)/);
    assert.match(parsedMd.markdown, /fileIdentifier=inlineCode1/);
    assert.match(parsedMd.markdown, /fileIdentifier=fencedCode2/);

    // 7. BE-P1-4: normalizeWorkitemActivities handles property.displayName, RICHTEXT JSON suppression, and ADD_COMMENT filter
    const normActs = normalizeWorkitemActivities([
      {
        eventId: 'a-comment',
        eventType: 'WORKITEM_UPDATED',
        actionType: 'ADD_COMMENT',
        eventTime: 1797843600000,
        operator: { name: '测试同学' },
      },
      {
        eventId: 'a-richtext',
        eventType: 'workitem.updated',
        actionType: 'updated',
        eventTime: 1797843601000,
        operator: { name: '产品同学' },
        property: {
          propertyIdentifier: 'cf_repro_001',
          displayName: '复现步骤',
          propertyType: 'RICHTEXT',
        },
        oldValue: [{ plainValue: '{"htmlValue":"<p>旧步骤</p>","jsonMLValue":[]}' }],
        newValue: [{ plainValue: '{"htmlValue":"<p>新步骤</p>","jsonMLValue":[]}' }],
      },
      {
        eventId: 'a-custom',
        eventType: 'workitem.updated',
        actionType: 'updated',
        eventTime: 1797843602000,
        operator: { name: '研发同学' },
        property: {
          propertyIdentifier: 'cf_score_999',
          displayName: '故事点',
        },
        oldValue: [{ value: 2 }],
        newValue: [{ value: 5 }],
      },
    ]);
    assert.equal(normActs.length, 2);
    assert.equal(normActs[0].summary, '将 故事点 从 2 置为 5');
    assert.equal(normActs[1].summary, '更新了 复现步骤');
    assert.equal(normActs[1].newValue, undefined);

    // 8. P1-05: Hanging /activities endpoint is bounded by short budget & 2xx unrecognized payload never calls /getActivity
    let getActivityFallbackHits = 0;
    const mockYxServer = http.createServer((req, res) => {
      const url = req.url || '';
      if (url.endsWith('/user')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'u-self', name: '我' }));
        return;
      }
      if (url.endsWith('/organizations')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ id: 'org-1', name: '测试组织' }]));
        return;
      }
      if (url.endsWith('/workitems/wi-slow-act') || url.endsWith('/workitems/wi-weird-act')) {
        const wid = url.endsWith('wi-weird-act') ? 'wi-weird-act' : 'wi-slow-act';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: wid,
            serialNumber: 'PR-SLOW',
            subject: '测试动态超时不阻塞详情',
            description: '正文正常返回',
            status: { id: 's1', name: '处理中' },
          })
        );
        return;
      }
      if (url.endsWith('/comments') || url.endsWith('/attachments')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      if (url.endsWith('/workitems/wi-slow-act/activities')) {
        // Intentionally never respond within budget (test server closes on finish)
        return;
      }
      if (url.endsWith('/workitems/wi-weird-act/activities')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ unexpectedShape: true }));
        return;
      }
      if (url.endsWith('/getActivity')) {
        getActivityFallbackHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => mockYxServer.listen(0, '127.0.0.1', resolve));
    const yxAddr = mockYxServer.address();
    const yxPort = typeof yxAddr === 'object' && yxAddr ? yxAddr.port : 0;
    const testProfileId = 'pr-test-local-yx-profile';
    try {
      upsertYunxiaoProfile({
        id: testProfileId,
        name: 'Local Test Yunxiao',
        domain: `http://127.0.0.1:${yxPort}`,
        token: 'pt-test-slow-activities',
        org_id: 'org-1',
        project_id: '',
        sprint_id: '',
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      saveSettings({
        yunxiao_use_mock: 'false',
        active_yunxiao_profile_id: testProfileId,
      });
      clearYunxiaoCache();

      const t0 = Date.now();
      const detail = await getWorkitemDetail('wi-slow-act');
      const elapsed = Date.now() - t0;
      assert.equal(detail.subject, '测试动态超时不阻塞详情');
      assert.deepEqual(detail.activities, []);
      assert.ok(elapsed < 8_000, `activities timeout must stay bounded (took ${elapsed}ms)`);

      const weirdDetail = await getWorkitemDetail('wi-weird-act');
      assert.deepEqual(weirdDetail.activities, []);
      assert.equal(getActivityFallbackHits, 0, '2xx unrecognized payload must NOT call /getActivity fallback');
    } finally {
      deleteYunxiaoProfile(testProfileId);
      saveSettings({ yunxiao_use_mock: 'true', active_yunxiao_profile_id: '' });
      clearYunxiaoCache();
      mockYxServer.closeAllConnections?.();
      await new Promise((resolve) => mockYxServer.close(resolve));
    }

    // 9. P2-01 & Real v0.5.3 Legacy SQLite Schema Migration (isolated child process, double-init idempotency)
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-legacy-v053-'));
    try {
      const legacyDbPath = path.join(legacyDir, 'workbench.db');
      const distDbUrl = new URL('../dist/db/index.js', import.meta.url).href;
      const script = `
        import assert from 'node:assert/strict';
        import { DatabaseSync } from 'node:sqlite';
        const raw = new DatabaseSync(${JSON.stringify(legacyDbPath)});
        raw.exec(\`
          CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE repos (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, local_path TEXT NOT NULL,
            codeup_repo_id TEXT NOT NULL DEFAULT '', base_branch TEXT NOT NULL DEFAULT 'develop',
            protected_branches TEXT NOT NULL DEFAULT '', release_branches TEXT NOT NULL DEFAULT '',
            extra_rules TEXT NOT NULL DEFAULT '', check_command TEXT NOT NULL DEFAULT '',
            is_git INTEGER NOT NULL DEFAULT 1, dep_mode TEXT NOT NULL DEFAULT 'auto',
            created_at INTEGER NOT NULL
          );
          CREATE TABLE runs (
            id TEXT PRIMARY KEY, workitem_id TEXT NOT NULL, workitem_serial TEXT NOT NULL,
            workitem_subject TEXT NOT NULL, workitem_type TEXT NOT NULL DEFAULT 'Task',
            repo_id TEXT NOT NULL, runner TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
            effort TEXT NOT NULL DEFAULT '', actual_model TEXT NOT NULL DEFAULT '',
            actual_effort TEXT NOT NULL DEFAULT '', last_usage TEXT NOT NULL DEFAULT '{}',
            permission_mode TEXT NOT NULL DEFAULT 'workspace', workspace_mode TEXT NOT NULL DEFAULT 'worktree',
            mode TEXT NOT NULL, status TEXT NOT NULL, branch_name TEXT NOT NULL,
            base_branch TEXT NOT NULL, worktree_path TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
            user_notes TEXT NOT NULL DEFAULT '', synced_user_notes TEXT,
            synced_user_images TEXT NOT NULL DEFAULT '[]', synced_user_attachments TEXT NOT NULL DEFAULT '[]',
            repo_common_dir TEXT NOT NULL DEFAULT '', test_env_id TEXT NOT NULL DEFAULT '',
            test_env_name TEXT NOT NULL DEFAULT '', test_verdict TEXT NOT NULL DEFAULT '',
            test_verdict_source TEXT NOT NULL DEFAULT '', test_executed_at INTEGER NOT NULL DEFAULT 0,
            test_env_snapshot TEXT NOT NULL DEFAULT '', test_env_updated_at INTEGER NOT NULL DEFAULT 0,
            retest_of_run_id TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
            error_message TEXT NOT NULL DEFAULT '', mr_url TEXT NOT NULL DEFAULT '',
            cross_state TEXT NOT NULL DEFAULT '', yunxiao_state_json TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          );
          CREATE TABLE workitem_prefs (
            workitem_id TEXT PRIMARY KEY, repo_id TEXT NOT NULL DEFAULT '',
            base_branch TEXT NOT NULL DEFAULT '', runner TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT '',
            permission_mode TEXT NOT NULL DEFAULT '', workspace_mode TEXT NOT NULL DEFAULT '',
            test_env_id TEXT NOT NULL DEFAULT '', user_notes TEXT NOT NULL DEFAULT '',
            user_images TEXT NOT NULL DEFAULT '[]', user_attachments TEXT NOT NULL DEFAULT '[]',
            updated_at INTEGER NOT NULL
          );
        \`);
        raw.prepare("INSERT INTO repos (id, name, local_path, is_git, created_at) VALUES ('r-git', 'GitRepo', '/tmp/git-repo', 1, 1000)").run();
        raw.prepare("INSERT INTO repos (id, name, local_path, is_git, created_at) VALUES ('r-ng', 'DocsDir', '/tmp/docs-dir', 0, 1000)").run();
        raw.prepare("INSERT INTO runs (id, workitem_id, workitem_serial, workitem_subject, repo_id, runner, mode, status, branch_name, base_branch, worktree_path, mr_url, created_at, updated_at) VALUES ('run-manual-done', 'wi-1', 'T-1', 'Manual done', 'r-git', 'codex', 'execute', 'completed', 'ai/t-1', 'develop', '/tmp/wt-1', '', 1000, 1000)").run();
        raw.prepare("INSERT INTO runs (id, workitem_id, workitem_serial, workitem_subject, repo_id, runner, mode, status, branch_name, base_branch, worktree_path, mr_url, created_at, updated_at) VALUES ('run-with-mr', 'wi-2', 'T-2', 'With MR', 'r-git', 'codex', 'execute', 'completed', 'ai/t-2', 'develop', '', 'https://example/mr/1', 1000, 1000)").run();
        raw.prepare("INSERT INTO runs (id, workitem_id, workitem_serial, workitem_subject, repo_id, runner, mode, status, branch_name, base_branch, worktree_path, mr_url, created_at, updated_at) VALUES ('run-nongit', 'wi-3', 'T-3', 'Non git', 'r-ng', 'codex', 'execute', 'waiting_review', '', '', '/tmp/docs-dir', '', 1000, 1000)").run();
        raw.prepare("INSERT INTO runs (id, workitem_id, workitem_serial, workitem_subject, repo_id, runner, mode, status, branch_name, base_branch, worktree_path, mr_url, created_at, updated_at) VALUES ('run-scratch', 'wi-4', 'T-4', 'Scratch', '__testcase_scratch__', 'codex', 'execute', 'waiting_review', '', '', '/tmp/scratch', '', 1000, 1000)").run();
        raw.prepare("INSERT INTO workitem_prefs (workitem_id, repo_id, user_notes, updated_at) VALUES ('wi-1', 'r-git', 'legacy note', 1000)").run();
        raw.close();

        const dbMod = await import(${JSON.stringify(distDbUrl)});
        const ws1 = dbMod.listRunWorkspaces('run-manual-done');
        assert.equal(ws1.length, 1);
        assert.equal(ws1[0].delivery_status, 'pending', 'manual completed without MR must stay pending');
        const ws2 = dbMod.listRunWorkspaces('run-with-mr');
        assert.equal(ws2.length, 1);
        assert.equal(ws2[0].delivery_status, 'mr_created');
        const ws3 = dbMod.listRunWorkspaces('run-nongit');
        assert.equal(ws3.length, 1);
        assert.equal(ws3[0].is_git, false);
        assert.equal(dbMod.listRunWorkspaces('run-scratch').length, 0, 'scratch runs excluded from backfill');
        const pref = dbMod.getWorkitemPrefs('wi-1');
        assert.equal(pref?.user_notes, 'legacy note');
        assert.equal(pref?.linked_workspaces_json, '[]');
        dbMod.upsertWorkitemPrefs('wi-1', { linked_workspaces_json: '[{"repoId":"r-ng","access":"readonly","workspaceMode":"direct"}]' });
        assert.match(dbMod.getWorkitemPrefs('wi-1')?.linked_workspaces_json || '', /r-ng/);
      `;
      const env = { ...process.env, CODEUP_DATA_DIR: legacyDir };
      delete env.CODEUP_DB_PATH;
      // First initialization (performs full v0.5.3 -> v0.6.0 migration & backfill)
      execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, stdio: 'pipe' });
      // Second initialization on already-migrated DB (asserts idempotency)
      const secondCheck = `
        import assert from 'node:assert/strict';
        const dbMod = await import(${JSON.stringify(distDbUrl)});
        assert.equal(dbMod.listRunWorkspaces('run-manual-done').length, 1);
        assert.equal(dbMod.listRunWorkspaces('run-with-mr').length, 1);
        assert.equal(dbMod.listRunWorkspaces('run-nongit').length, 1);
        assert.equal(dbMod.listRunWorkspaces('run-scratch').length, 0);
        assert.match(dbMod.getWorkitemPrefs('wi-1')?.linked_workspaces_json || '', /r-ng/);
      `;
      execFileSync(process.execPath, ['--input-type=module', '-e', secondCheck], { env, stdio: 'pipe' });
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Managed Run Screenshots Dir: symlink/file/overlap rejection, Codex resume no parent assetsDir expansion, prompt injection, CSV/ZIP filtering, screenshotsDir API, and external 403 boundary', async () => {
  const { repoDir: dirPrimary } = createGitRepoWithOrigin('shot-primary');
  const repoPrimary = registerRepo('shot-primary', 'shot-primary', dirPrimary);

  // 1. ensureRunScreenshotsDir creates verified dir under RUN_ASSETS_DIR/<runId>/screenshots
  const safeRunId = 'shotrun000000001';
  const shotsDir = ensureRunScreenshotsDir(safeRunId);
  assert.equal(fs.existsSync(shotsDir), true);
  assert.equal(getVerifiedRunScreenshotsDir(safeRunId), shotsDir);

  // Reject invalid runId
  assert.throws(() => ensureRunScreenshotsDir('../escape'), /无效的会话 ID/);

  // Reject regular file colliding at `screenshots`
  const fileCollideRunId = 'shotfilecollide1';
  const fileCollideRunDir = path.join(RUN_ASSETS_DIR, fileCollideRunId);
  fs.mkdirSync(fileCollideRunDir, { recursive: true });
  fs.writeFileSync(path.join(fileCollideRunDir, 'screenshots'), 'not a dir', 'utf8');
  assert.throws(() => ensureRunScreenshotsDir(fileCollideRunId), /不是有效目录/);
  assert.equal(getVerifiedRunScreenshotsDir(fileCollideRunId), null);

  // Reject symlink/junction at `screenshots` and at `<runId>`
  const symlinkTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-shot-sym-target-'));
  try {
    const symShotRunId = 'shotsymchild0001';
    const symShotRunDir = path.join(RUN_ASSETS_DIR, symShotRunId);
    fs.mkdirSync(symShotRunDir, { recursive: true });
    fs.symlinkSync(symlinkTarget, path.join(symShotRunDir, 'screenshots'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => ensureRunScreenshotsDir(symShotRunId), /符号链接|目录联接/);
    assert.equal(getVerifiedRunScreenshotsDir(symShotRunId), null);

    const symParentRunId = 'shotsymparent001';
    fs.symlinkSync(symlinkTarget, path.join(RUN_ASSETS_DIR, symParentRunId), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => ensureRunScreenshotsDir(symParentRunId), /符号链接|目录联接/);
    assert.equal(getVerifiedRunScreenshotsDir(symParentRunId), null);
  } finally {
    fs.rmSync(symlinkTarget, { recursive: true, force: true });
  }

  // 2. deriveCliWritableRootsWithScreenshots appends shotsDir, skips actual duplicates, rejects readonly overlap
  const derived = deriveCliWritableRootsWithScreenshots({
    cwd: dirPrimary,
    writableRoots: [],
    referenceRoots: [],
    screenshotsDir: shotsDir,
  });
  assert.deepEqual(derived, [shotsDir]);
  const deduped = deriveCliWritableRootsWithScreenshots({
    cwd: dirPrimary,
    writableRoots: [shotsDir],
    referenceRoots: [],
    screenshotsDir: shotsDir,
  });
  assert.deepEqual(deduped, [shotsDir], 'duplicate shotsDir must be deduplicated');
  assert.throws(
    () =>
      deriveCliWritableRootsWithScreenshots({
        cwd: dirPrimary,
        writableRoots: [],
        referenceRoots: [path.dirname(shotsDir)],
        screenshotsDir: shotsDir,
      }),
    /路径重叠/
  );

  // 3. Codex resume with shotsDir in writableRoots MUST NOT implicitly add parent `assetsDir` to writable_roots!
  const parentAssetsDir = path.join(RUN_ASSETS_DIR, safeRunId);
  const codexResumeArgs = buildCodexExecArgs({
    mode: 'execute',
    permissionMode: 'default',
    worktreePath: dirPrimary,
    writableRoots: derived,
    lastMsgFile: path.join(parentAssetsDir, 'last.txt'),
    assetsDir: parentAssetsDir,
    resumeSessionId: 'sess-shot-1',
  });
  const wrArg = codexResumeArgs.find((a) => a.startsWith('sandbox_workspace_write.writable_roots='));
  assert.ok(wrArg, 'Codex resume must pass writable_roots');
  const parsedWr = JSON.parse(wrArg.slice('sandbox_workspace_write.writable_roots='.length));
  assert.ok(parsedWr.includes(shotsDir), 'screenshotsDir must be writable on Codex resume');
  assert.equal(
    parsedWr.some((p) => normalizePathForCompare(p) === normalizePathForCompare(parentAssetsDir)),
    false,
    'parent assetsDir must NOT be implicitly promoted to writable_roots on Codex resume'
  );
  // Plan / readonly modes never emit writable_roots even if screenshotsDir is passed
  const codexPlanResume = buildCodexExecArgs({
    mode: 'plan',
    permissionMode: 'default',
    worktreePath: dirPrimary,
    writableRoots: derived,
    lastMsgFile: path.join(parentAssetsDir, 'last.txt'),
    assetsDir: parentAssetsDir,
    resumeSessionId: 'sess-shot-2',
  });
  assert.equal(
    codexPlanResume.some((a) => a.startsWith('sandbox_workspace_write.writable_roots=')),
    false
  );

  // 4. Prompt builder includes concise managed screenshots dir on execute (initial & followup), omits on plan
  const mockWorkitem = {
    id: 'wi-shot-1',
    serialNumber: 'FGWH-1341',
    subject: 'System Log 验收',
    category: 'Task',
    workitemTypeName: '任务',
    statusId: 's1',
    statusName: '处理中',
    assignedToName: '我',
    creatorName: '我',
    priority: '中',
    seriousLevel: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    isMine: true,
    descriptionMarkdown: '验证页面',
    images: [],
    comments: [],
    attachments: [],
    workflowStatuses: [],
  };
  const expectedDisplayDir = shotsDir.replace(/\\/g, '/');
  const execInitPrompt = buildInitialPrompt({
    workitem: mockWorkitem,
    repo: repoPrimary,
    mode: 'execute',
    userNotes: '',
    imagePaths: [],
    screenshotsDir: shotsDir,
  });
  assert.ok(execInitPrompt.includes(expectedDisplayDir), 'execute initial prompt should include screenshotsDir');
  const planInitPrompt = buildInitialPrompt({
    workitem: mockWorkitem,
    repo: repoPrimary,
    mode: 'plan',
    userNotes: '',
    imagePaths: [],
  });
  assert.equal(planInitPrompt.includes(expectedDisplayDir), false, 'plan prompt must omit screenshotsDir');
  const execFollowup = buildFollowupPrompt('请验证页面', 'execute', [], {
    screenshotsDir: shotsDir,
  });
  assert.ok(execFollowup.includes(expectedDisplayDir), 'execute followup (incl. plan->execute) should include screenshotsDir');

  // Execute + readonly (omitting screenshotsDir) must NOT instruct AI to save screenshots to disk
  const readonlyTestcaseInit = buildInitialPrompt({
    workitem: { ...mockWorkitem, isTestcase: true },
    repo: null,
    mode: 'execute',
    userNotes: '',
    imagePaths: [],
  });
  assert.equal(readonlyTestcaseInit.includes('请保存'), false, 'readonly testcase initial prompt must omit save-screenshot directive');
  assert.equal(readonlyTestcaseInit.includes('可直接存放'), false, 'scratch workspace label should remain neutral');
  const readonlyScratchInit = buildInitialPrompt({
    workitem: mockWorkitem,
    repo: null,
    mode: 'execute',
    userNotes: '',
    imagePaths: [],
  });
  assert.equal(readonlyScratchInit.includes('请保存'), false, 'readonly scratch initial prompt must omit save-screenshot directive');
  assert.equal(readonlyScratchInit.includes('可直接存放'), false, 'scratch target repo label should remain neutral');
  const readonlyTcFollowup = buildFollowupPrompt('继续检查', 'execute', [], {
    isTestcase: true,
    isScratchSandbox: true,
  });
  assert.equal(readonlyTcFollowup.includes('请保存'), false, 'readonly testcase followup must omit save-screenshot directive');

  // Legacy persisted built-in testcase screenshot preset migrates seamlessly while custom & user-edited system presets stay intact
  const editedSystemText =
    '严格按用例的前置条件、操作步骤与预期结果逐条实测，关键页面状态和失败现场必须截图保存到当前工作目录（我的自定义补充）。';
  const migratedPresets = parseQuickPromptPresets(
    JSON.stringify([
      {
        label: '按步骤实测并留关键截图',
        text: '严格按用例的前置条件、操作步骤与预期结果逐条实测，关键页面状态和失败现场必须截图保存到当前工作目录，并在结果表格中逐条附截图链接。',
        source: 'system',
      },
      {
        label: '按步骤实测并留关键截图',
        text: editedSystemText,
        source: 'system',
      },
      {
        label: '按步骤实测并留关键截图',
        text: '严格按用例的前置条件、操作步骤与预期结果逐条实测，关键页面状态和失败现场必须截图保存到当前工作目录，并在结果表格中逐条附截图链接。',
        source: 'custom',
      },
      {
        label: '浏览器测试复用调试端口',
        text: '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（DevTools / CDP debugger 端口）；该浏览器一般已有登录态，直接复用即可，无需新开空白浏览器或重新登录。',
        source: 'system',
      },
      {
        label: '浏览器测试复用调试端口',
        text: '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（DevTools / CDP debugger 端口）；该浏览器一般已有登录态，直接复用即可，无需新开空白浏览器或重新登录。',
      },
      {
        label: '浏览器测试复用调试端口',
        text: '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（9224 专属配置）。',
        source: 'system',
      },
      {
        label: '浏览器测试复用调试端口',
        text: '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（DevTools / CDP debugger 端口）；该浏览器一般已有登录态，直接复用即可，无需新开空白浏览器或重新登录。',
        source: 'custom',
      },
    ])
  );
  assert.equal(migratedPresets[0].text.includes('当前工作目录'), false);
  assert.equal(
    migratedPresets[1].text,
    editedSystemText,
    'user-edited system preset must remain verbatim untouched'
  );
  assert.equal(migratedPresets[2].text.includes('当前工作目录'), true, 'custom presets must never be overwritten');
  const expectedBrowserPresetText =
    '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（DevTools / CDP debugger 端口）；该浏览器一般已有登录态，直接复用或点击登录即可，一般无需新开空白浏览器或让用户手动重新登录。';
  assert.equal(migratedPresets[3].text, expectedBrowserPresetText);
  assert.equal(
    migratedPresets[4].text,
    expectedBrowserPresetText,
    'legacy system preset without explicit source should also migrate seamlessly'
  );
  assert.equal(
    migratedPresets[5].text,
    '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（9224 专属配置）。',
    'user-edited browser system preset must remain untouched'
  );
  assert.equal(
    migratedPresets[6].text.includes('直接复用即可，无需新开空白浏览器或重新登录。'),
    true,
    'custom browser reuse preset must never be overwritten'
  );

  // 5. Managed screenshotsDir: PNG appears in screenshots API (CSV/ZIP excluded), previewable even after worktree cleaned, external file stays 403!
  const pngMagic = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
    0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
    0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
  ]);
  const managedPng = path.join(shotsDir, '01-system-log.png');
  const managedCsv = path.join(shotsDir, 'actual-export.csv');
  const managedZip = path.join(shotsDir, 'all-shots.zip');
  fs.writeFileSync(managedPng, pngMagic);
  fs.writeFileSync(managedCsv, 'col1,col2\n1,2\n', 'utf8');
  fs.writeFileSync(managedZip, Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));

  makeBaseRun(safeRunId, repoPrimary, {
    worktree_path: '', // simulate cleaned worktree!
    status: 'completed',
  });
  replaceRunWorkspaces(safeRunId, [
    {
      id: `${safeRunId}:primary`,
      run_id: safeRunId,
      repo_id: repoPrimary.id,
      repo_name: repoPrimary.name,
      source_path: dirPrimary,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: '',
      branch_name: 'ai/fgwh-1341-shot',
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'merged',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  try {
    const shotsRes = await fetch(`${baseUrl}/api/runs/${safeRunId}/screenshots`);
    assert.equal(shotsRes.status, 200);
    const shotsJson = await shotsRes.json();
    assert.equal(shotsJson.screenshotsDir, shotsDir);
    assert.equal(shotsJson.openDir, shotsDir, 'GET /screenshots openDir should match resolved open target');
    assert.equal(shotsJson.screenshots.length, 1, 'CSV and ZIP must NOT appear in screenshots list');
    assert.equal(shotsJson.screenshots[0].name, '01-system-log.png');

    // Verify pure resolver agrees with GET openDir
    const pureResolved = resolveRunScreenshotsOpenTarget({
      run: getRunById(safeRunId),
      screenshots: shotsJson.screenshots,
      repoLocalPath: dirPrimary,
    });
    assert.equal(pureResolved.ok, true);
    assert.equal(pureResolved.directory, shotsJson.openDir);

    // POST /open-screenshots rejects out-of-scope selected screenshotPath with 403 (without launching explorer)
    const badOpenRes = await fetch(`${baseUrl}/api/runs/${safeRunId}/open-screenshots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ screenshotPath: path.resolve(process.cwd(), 'docs/assets/hero-banner.jpg') }),
    });
    assert.equal(badOpenRes.status, 403);

    // POST /open-screenshots rejects a run whose fallback worktree is a symlink/junction with 403
    const symOpenRunId = 'symopenrun000001';
    const symFallbackLink = path.join(WORKTREES_DIR, 'wt-sym-open-route');
    const symFallbackTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-sym-open-tgt-'));
    try {
      fs.symlinkSync(symFallbackTarget, symFallbackLink, process.platform === 'win32' ? 'junction' : 'dir');
      makeBaseRun(symOpenRunId, repoPrimary, {
        worktree_path: symFallbackLink,
        workspace_mode: 'worktree',
        status: 'completed',
      });
      const symOpenRes = await fetch(`${baseUrl}/api/runs/${symOpenRunId}/open-screenshots`, {
        method: 'POST',
      });
      assert.equal(symOpenRes.status, 403);
    } finally {
      try {
        fs.rmSync(symFallbackLink, { recursive: true, force: true });
      } catch {
        // ignore
      }
      fs.rmSync(symFallbackTarget, { recursive: true, force: true });
    }

    // Managed screenshot remains previewable even after worktree is cleaned
    const imgRes = await fetch(
      `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(managedPng)}`
    );
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');

    // CSV inside managed screenshots dir passes resolveAllowedRunLocalFile(kind: 'code')
    const csvCheck = resolveAllowedRunLocalFile({
      runId: safeRunId,
      worktreePath: '',
      rawHref: managedCsv,
      kind: 'code',
    });
    assert.equal(csvCheck.ok, true);

    // Untrusted external image outside allowed roots & os.tmpdir() stays strictly 403
    const outsideJpg = path.resolve(process.cwd(), 'docs/assets/hero-banner.jpg');
    const relToTmp = path.relative(normalizePathForCompare(os.tmpdir()), normalizePathForCompare(outsideJpg));
    const isOutsideTmp = relToTmp.startsWith('..') || path.isAbsolute(relToTmp);
    if (fs.existsSync(outsideJpg) && isOutsideTmp) {
      const outsideRes = await fetch(
        `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(outsideJpg)}`
      );
      assert.equal(outsideRes.status, 403, 'files outside workspace and trusted roots must stay 403');
    }

    // 6. Same-run re-anchoring & relative screenshot resolution (recovers LLM-truncated install prefixes & portable folder moves)
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        'D:\\software\\codeup-auto-prebuilt\\codeup-auto-win-x64\\.data\\run-assets\\ce8b2400dab942d1\\screenshots\\source-path-edit-empty.png',
        'ce8b2400dab942d1'
      ),
      'screenshots/source-path-edit-empty.png'
    );
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        '/old/portable/.data/run-assets/ce8b2400dab942d1/screenshots/nested/shot.png',
        'ce8b2400dab942d1'
      ),
      'screenshots/nested/shot.png'
    );
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        'D:\\old\\.data\\ce8b2400dab942d1\\screenshots\\shot.png',
        'ce8b2400dab942d1'
      ),
      'screenshots/shot.png'
    );
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        'D:\\old\\.data\\run-assets\\otherRunId000001\\screenshots\\shot.png',
        'ce8b2400dab942d1'
      ),
      null,
      'must never match a foreign runId'
    );
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        'D:\\old\\.data\\run-assets\\ce8b2400dab942d1\\screenshots\\..\\..\\other\\shot.png',
        'ce8b2400dab942d1'
      ),
      null,
      'must reject parent traversal in extracted tail'
    );
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        'D:\\old\\run-assets\\ce8b2400dab942d1\\..\\run-assets\\ce8b2400dab942d1\\screenshots\\shot.png',
        'ce8b2400dab942d1'
      ),
      null,
      'must reject parent traversal anywhere before run-assets marker too'
    );
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        '..\\blocked\\old\\run-assets\\ce8b2400dab942d1\\screenshots\\shot.png',
        'ce8b2400dab942d1'
      ),
      null,
      'must reject relative traversal prefix before run-assets marker'
    );
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        'D:\\old\\.data\\run-assets\\ce8b2400dab942d1\\private\\secret.png',
        'ce8b2400dab942d1'
      ),
      null,
      'must reject private/ subtree'
    );
    assert.equal(
      extractSameRunAssetsRelativeSubpath(
        'D:\\old\\.data\\run-assets\\ce8b2400dab942d1\\screenshots\\shot.png:ads',
        'ce8b2400dab942d1'
      ),
      null,
      'must reject Windows ADS / colon in tail'
    );

    const truncatedPrefixHref = `D:\\software\\codeup-auto-prebuilt\\codeup-auto-win-x64\\.data\\run-assets\\${safeRunId}\\screenshots\\01-system-log.png`;
    const truncatedRes = await fetch(
      `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(truncatedPrefixHref)}`
    );
    assert.equal(truncatedRes.status, 200, 'truncated install prefix for same run must re-anchor and serve 200');
    assert.equal(truncatedRes.headers.get('content-type'), 'image/png');

    const droppedRunAssetsSegHref = `D:\\old-portable\\.data\\${safeRunId}\\screenshots\\01-system-log.png`;
    assert.equal(
      (
        await fetch(
          `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(droppedRunAssetsSegHref)}`
        )
      ).status,
      200
    );

    const droppedScreenshotsSegHref = `D:\\old-portable\\.data\\run-assets\\${safeRunId}\\01-system-log.png`;
    assert.equal(
      (
        await fetch(
          `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(droppedScreenshotsSegHref)}`
        )
      ).status,
      200
    );

    // Relative `screenshots/<file>` and bare `<file>` both resolve for local-image
    for (const relHref of ['screenshots/01-system-log.png', '01-system-log.png', `.data/run-assets/${safeRunId}/screenshots/01-system-log.png`]) {
      const relRes = await fetch(
        `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(relHref)}`
      );
      assert.equal(relRes.status, 200, `relative screenshot link "${relHref}" should serve 200`);
    }

    // Foreign runId with truncated prefix MUST NOT resolve to current run
    const foreignRunId = 'shotrunforeign02';
    const foreignShotsDir = ensureRunScreenshotsDir(foreignRunId);
    fs.writeFileSync(path.join(foreignShotsDir, '01-system-log.png'), pngMagic);
    const foreignTruncatedRes = await fetch(
      `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(
        `D:\\old-portable\\.data\\run-assets\\${foreignRunId}\\screenshots\\01-system-log.png`
      )}`
    );
    assert.equal(foreignTruncatedRes.status, 404, 'foreign runId truncated prefix must never resolve');

    // Nonexistent path lexically inside RUN_ASSETS_DIR/<foreignRunId>/run-assets/<safeRunId>/... must NOT re-anchor
    const insideForeignAssetsRes = await fetch(
      `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(
        path.join(RUN_ASSETS_DIR, foreignRunId, 'run-assets', safeRunId, 'screenshots', '01-system-log.png')
      )}`
    );
    assert.equal(insideForeignAssetsRes.status, 404, 'path lexically inside RUN_ASSETS_DIR must not re-anchor');

    // Symlink inside managed screenshots dir stays strictly 403 even when accessed via truncated prefix
    const symEscapeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-reanchor-sym-'));
    try {
      const symTargetPng = path.join(symEscapeDir, 'escape.png');
      fs.writeFileSync(symTargetPng, pngMagic);
      const symSubDir = path.join(shotsDir, 'linked-sub');
      fs.symlinkSync(symEscapeDir, symSubDir, process.platform === 'win32' ? 'junction' : 'dir');
      const symTruncatedRes = await fetch(
        `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(
          `D:\\old-portable\\.data\\run-assets\\${safeRunId}\\screenshots\\linked-sub\\escape.png`
        )}`
      );
      assert.equal(symTruncatedRes.status, 403, 'symlink inside screenshots dir must stay 403 after re-anchoring');
    } finally {
      try {
        fs.rmSync(path.join(shotsDir, 'linked-sub'), { recursive: true, force: true });
      } catch {
        // ignore
      }
      fs.rmSync(symEscapeDir, { recursive: true, force: true });
    }

    // private/ subtree must NOT re-anchor AND must be strictly rejected (403) even via direct relative/absolute paths (image & code)
    const privateDir = path.join(RUN_ASSETS_DIR, safeRunId, 'private');
    fs.mkdirSync(privateDir, { recursive: true });
    const privatePng = path.join(privateDir, 'auth.png');
    const privateTxt = path.join(privateDir, 'secret.txt');
    fs.writeFileSync(privatePng, pngMagic);
    fs.writeFileSync(privateTxt, 'top-secret-token', 'utf8');
    const privateTruncatedRes = await fetch(
      `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(
        `D:\\old-portable\\.data\\run-assets\\${safeRunId}\\private\\auth.png`
      )}`
    );
    assert.equal(privateTruncatedRes.status, 404, 'private/ subtree must not re-anchor');

    for (const directPrivateHref of ['private/auth.png', privatePng]) {
      const directRes = await fetch(
        `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(directPrivateHref)}`
      );
      assert.equal(directRes.status, 403, `direct private image "${directPrivateHref}" must return 403`);
    }
    for (const directPrivateCode of ['private/secret.txt', privateTxt]) {
      const codeCheck = resolveAllowedRunLocalFile({
        runId: safeRunId,
        worktreePath: dirPrimary,
        rawHref: directPrivateCode,
        kind: 'code',
      });
      assert.equal(codeCheck.ok, false, `direct private code "${directPrivateCode}" must be denied`);
      if (!codeCheck.ok) {
        assert.equal(codeCheck.status, 403);
      }
    }

    // Windows NTFS Alternate Data Stream (ADS) colon suffix must be rejected in code mode
    if (process.platform === 'win32') {
      const adsCheck = resolveAllowedRunLocalFile({
        runId: safeRunId,
        worktreePath: dirPrimary,
        rawHref: `${path.join(dirPrimary, 'README.md')}:secret`,
        kind: 'code',
      });
      assert.equal(adsCheck.ok, false, 'Windows ADS colon syntax must be rejected');
      if (!adsCheck.ok) {
        assert.equal(adsCheck.status, 400);
      }
    }

    // Relative paths landing inside blockedRoots (both with `..` and nested blocked subdir) must NEVER re-anchor
    const blockedParent = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-blocked-reanchor-'));
    try {
      const goodWs = path.join(blockedParent, 'good');
      const blockedSibling = path.join(blockedParent, 'blocked');
      const blockedNested = path.join(goodWs, 'blocked-child');
      fs.mkdirSync(goodWs, { recursive: true });
      fs.mkdirSync(blockedSibling, { recursive: true });
      fs.mkdirSync(blockedNested, { recursive: true });

      const relTraverseBlocked = resolveAllowedRunLocalFile({
        runId: safeRunId,
        worktreePath: goodWs,
        blockedRoots: [blockedSibling],
        rawHref: `..\\blocked\\old\\run-assets\\${safeRunId}\\screenshots\\01-system-log.png`,
        kind: 'image',
      });
      assert.equal(relTraverseBlocked.ok, false, 'relative traversal into blocked root must not re-anchor');

      const relNestedBlocked = resolveAllowedRunLocalFile({
        runId: safeRunId,
        worktreePath: goodWs,
        blockedRoots: [blockedNested],
        rawHref: `blocked-child\\old\\run-assets\\${safeRunId}\\screenshots\\01-system-log.png`,
        kind: 'image',
      });
      assert.equal(relNestedBlocked.ok, false, 'relative path under nested blocked subdir must not re-anchor');

      const relNestedBlockedPosix = resolveAllowedRunLocalFile({
        runId: safeRunId,
        worktreePath: goodWs,
        blockedRoots: [blockedNested],
        rawHref: `blocked-child/old/run-assets/${safeRunId}/screenshots/01-system-log.png`,
        kind: 'image',
      });
      assert.equal(relNestedBlockedPosix.ok, false, 'POSIX relative path under nested blocked subdir must not re-anchor');
    } finally {
      fs.rmSync(blockedParent, { recursive: true, force: true });
    }

    // Existing outside-root file whose path literally contains `run-assets/<safeRunId>/screenshots/...` MUST return 403 (never re-anchor!)
    const outsideShadowBase = path.resolve(process.cwd(), 'server', 'dist', `.tmp-outside-reanchor-${process.pid}`);
    const relShadowToTmp = path.relative(
      normalizePathForCompare(os.tmpdir()),
      normalizePathForCompare(outsideShadowBase)
    );
    const isShadowOutsideTmp = relShadowToTmp.startsWith('..') || path.isAbsolute(relShadowToTmp);
    if (isShadowOutsideTmp) {
      try {
        const outsideShadowPng = path.join(
          outsideShadowBase,
          'run-assets',
          safeRunId,
          'screenshots',
          '01-system-log.png'
        );
        fs.mkdirSync(path.dirname(outsideShadowPng), { recursive: true });
        fs.writeFileSync(outsideShadowPng, pngMagic);

        const outsideShadowRes = await fetch(
          `${baseUrl}/api/runs/${safeRunId}/local-image?path=${encodeURIComponent(outsideShadowPng)}`
        );
        assert.equal(
          outsideShadowRes.status,
          403,
          'existing outside-root file matching run-assets/<runId>/screenshots/... must stay 403 without re-anchoring'
        );

        const shadowRunRecord = getRunById(safeRunId);
        const shadowListed = listRunScreenshots(
          shadowRunRecord,
          [
            {
              id: 99,
              run_id: safeRunId,
              seq: 99,
              kind: 'message',
              title: 'reply',
              content: `[outside](${outsideShadowPng})`,
              meta: '',
              created_at: Date.now(),
            },
          ],
          dirPrimary,
          { reportEventSeq: 99 }
        );
        assert.equal(
          shadowListed.some((s) => s.source === 'referenced'),
          false,
          'existing outside-root file must not be marked referenced via re-anchoring'
        );
        const shadowEmbed = readEmbeddableRunScreenshots(shadowRunRecord, [outsideShadowPng], dirPrimary);
        assert.equal(shadowEmbed.images.length, 0, 'existing outside-root file must be rejected from embedding');
      } finally {
        fs.rmSync(outsideShadowBase, { recursive: true, force: true });
      }
    }

    // listRunScreenshots & readEmbeddableRunScreenshots recognize truncated prefix, screenshots/<file>, and bare <file>,
    // while still blocking re-anchored images/ & private/ and foreign runIds!
    const safeRunRecord = getRunById(safeRunId);
    const inputImagesDir = path.join(RUN_ASSETS_DIR, safeRunId, 'images');
    fs.mkdirSync(inputImagesDir, { recursive: true });
    fs.writeFileSync(path.join(inputImagesDir, 'input-ref.png'), pngMagic);

    const listedFromTruncated = listRunScreenshots(
      safeRunRecord,
      [
        {
          id: 1,
          run_id: safeRunId,
          seq: 10,
          kind: 'message',
          title: 'reply',
          content: `| 场景 | 截图 |\n|---|---|\n| 1 | [查看截图](${truncatedPrefixHref}) |`,
          meta: '',
          created_at: Date.now(),
        },
      ],
      dirPrimary,
      { reportEventSeq: 10 }
    );
    assert.equal(listedFromTruncated.length, 1);
    assert.equal(listedFromTruncated[0].source, 'referenced');
    assert.equal(listedFromTruncated[0].name, '01-system-log.png');

    const listedFromRelative = listRunScreenshots(
      safeRunRecord,
      [
        {
          id: 2,
          run_id: safeRunId,
          seq: 11,
          kind: 'message',
          title: 'reply',
          content:
            "[查看截图](screenshots/01-system-log.png '截图\\说明') [括号标题](screenshots/01-system-log.png (截图\\说明))",
          meta: '',
          created_at: Date.now(),
        },
      ],
      dirPrimary,
      { reportEventSeq: 11 }
    );
    assert.equal(listedFromRelative.length, 1);
    assert.equal(listedFromRelative[0].source, 'referenced');

    const listedFromParenTitleOnly = listRunScreenshots(
      safeRunRecord,
      [
        {
          id: 3,
          run_id: safeRunId,
          seq: 12,
          kind: 'message',
          title: 'reply',
          content: '[括号标题](screenshots/01-system-log.png (截图\\说明))',
          meta: '',
          created_at: Date.now(),
        },
      ],
      dirPrimary,
      { reportEventSeq: 12 }
    );
    assert.equal(listedFromParenTitleOnly.length, 1);
    assert.equal(listedFromParenTitleOnly[0].source, 'referenced');
    assert.equal(listedFromParenTitleOnly[0].name, '01-system-log.png');
    const embedFromParenTitle = readEmbeddableRunScreenshots(
      safeRunRecord,
      [listedFromParenTitleOnly[0].path],
      dirPrimary
    );
    assert.equal(embedFromParenTitle.images.length, 1);

    const listedFromSingleQuoteTitleOnly = listRunScreenshots(
      safeRunRecord,
      [
        {
          id: 4,
          run_id: safeRunId,
          seq: 13,
          kind: 'message',
          title: 'reply',
          content: "[单引号标题](screenshots/01-system-log.png '截图\\说明')",
          meta: '',
          created_at: Date.now(),
        },
      ],
      dirPrimary,
      { reportEventSeq: 13 }
    );
    assert.equal(listedFromSingleQuoteTitleOnly.length, 1);
    assert.equal(listedFromSingleQuoteTitleOnly[0].source, 'referenced');
    const embedFromSingleQuote = readEmbeddableRunScreenshots(
      safeRunRecord,
      [listedFromSingleQuoteTitleOnly[0].path],
      dirPrimary
    );
    assert.equal(embedFromSingleQuote.images.length, 1);

    const embedOk = readEmbeddableRunScreenshots(
      safeRunRecord,
      [truncatedPrefixHref, 'screenshots/01-system-log.png', '01-system-log.png'],
      dirPrimary
    );
    assert.equal(embedOk.images.length, 1, 'deduplicated across truncated, screenshots/rel, and bare filename');
    assert.equal(embedOk.skipped.length, 0);

    const embedBlocked = readEmbeddableRunScreenshots(
      safeRunRecord,
      [
        `D:\\old-portable\\.data\\run-assets\\${safeRunId}\\images\\input-ref.png`,
        `D:\\old-portable\\.data\\run-assets\\${safeRunId}\\private\\auth.png`,
        `D:\\old-portable\\.data\\run-assets\\${foreignRunId}\\screenshots\\01-system-log.png`,
        `..\\blocked\\old\\run-assets\\${safeRunId}\\screenshots\\01-system-log.png`,
      ],
      dirPrimary
    );
    assert.equal(embedBlocked.images.length, 0, 're-anchored images/, private/, foreign runId, and relative traversal must be blocked from bug embedding');
    assert.equal(embedBlocked.skipped.length, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
