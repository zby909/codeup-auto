import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import { tsImport } from 'tsx/esm/api';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-v0613-opt-'));
process.env.CODEUP_DATA_DIR = tmpDataDir;
delete process.env.CODEUP_DB_PATH;

const { ensureDataDirs } = await import('../dist/config.js');
ensureDataDirs();

const {
  createLocalTask,
  createRunRecord,
  deleteYunxiaoProfile,
  getLatestRunsByWorkitem,
  getLatestTestRunsByWorkitem,
  getRunById,
  getSettings,
  LOCAL_TASK_STATUSES,
  listLocalTaskSummaries,
  listWorkitemSummaryPrefsForIds,
  listYunxiaoProfiles,
  replaceRunWorkspaces,
  saveSettings,
  updateLocalTask,
  upsertRepo,
  upsertWorkitemPrefs,
  upsertYunxiaoProfile,
} = await import('../dist/db/index.js');
saveSettings({ yunxiao_use_mock: true });

const { ensureRunnerModelsCatalog } = await import('../dist/runners/models.js');
const {
  cleanupWorktree,
  commitAndPushWorktree,
  createTaskWorktree,
  getRepoIdentityFingerprint,
  getWorktreeDiff,
  runCheckCommand,
} = await import('../dist/git/service.js');
const { setBeforeCommitAttemptHookForTests } = await import('../dist/git/delivery.js');
const { isGitIndexLockError } = await import('../dist/git/exec.js');
const { clearYunxiaoCache, getIdentity, listWorkitems } = await import('../dist/yunxiao/client.js');
const { yunxiaoRouter } = await import('../dist/routes/yunxiao.js');
const { runsRouter } = await import('../dist/routes/runs.js');
const { createApp } = await import('../dist/app.js');
const { makeWorkitemScopeKey, preservePartialRefreshWorkitems } = await tsImport(
  '../../web/src/utils/runListSync.ts',
  import.meta.url
);

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-v0613-scratch-'));

test.after(() => {
  for (const dir of [tmpDataDir, scratchRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup race
    }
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

test('ensureRunnerModelsCatalog(codex/claude) avoids spawning slow external CLIs', async () => {
  const t0 = performance.now();
  const codexCatalog = await ensureRunnerModelsCatalog('codex');
  const claudeCatalog = await ensureRunnerModelsCatalog('claude');
  const elapsed = performance.now() - t0;
  assert.ok(Array.isArray(codexCatalog.models.codex));
  assert.ok(claudeCatalog.models.claude.length >= 3);
  assert.ok(elapsed < 1500, `local-only codex/claude catalog should complete rapidly, took ${elapsed.toFixed(1)}ms`);
});

test('getWorktreeDiff accurately reports staged and modified files on an unborn Git repo (0 commits)', async () => {
  const unbornDir = path.join(scratchRoot, 'unborn-repo');
  fs.mkdirSync(unbornDir, { recursive: true });
  git(unbornDir, ['init', '-b', 'develop']);
  git(unbornDir, ['config', 'user.email', 'test@example.com']);
  git(unbornDir, ['config', 'user.name', 'Test User']);

  // Staged file (`A`) + staged-then-modified file (`AM`) + untracked file (`??`)
  fs.writeFileSync(path.join(unbornDir, 'staged.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(unbornDir, 'staged-mod.ts'), 'line1\n', 'utf8');
  git(unbornDir, ['add', 'staged.ts', 'staged-mod.ts']);
  fs.writeFileSync(path.join(unbornDir, 'staged-mod.ts'), 'line1\nline2\n', 'utf8');
  fs.writeFileSync(path.join(unbornDir, 'untracked.ts'), 'export const u = 3;\n', 'utf8');

  const fullDiff = await getWorktreeDiff(unbornDir, 'develop', { scope: 'full' });
  assert.equal(fullDiff.exists, true);
  assert.equal(fullDiff.hasUncommitted, true);
  assert.ok(fullDiff.fingerprint, 'unborn repo diff must produce a valid fingerprint');
  const paths = fullDiff.files.map((f) => f.path).sort();
  assert.deepEqual(paths, ['staged-mod.ts', 'staged.ts', 'untracked.ts']);
  assert.ok(fullDiff.patch.includes('export const a = 1;'));
  assert.ok(fullDiff.patch.includes('line2'));

  const uncomDiff = await getWorktreeDiff(unbornDir, 'develop', { scope: 'uncommitted' });
  assert.deepEqual(
    uncomDiff.files.map((f) => f.path).sort(),
    ['staged-mod.ts', 'staged.ts', 'untracked.ts']
  );
});

test('runCheckCommand enforces exitCode=124 after timeout even if process traps signal and exits 0, and settles when background child inherits pipes', async () => {
  const checkDir = path.join(scratchRoot, 'check-cmd-dir');
  fs.mkdirSync(checkDir, { recursive: true });

  // 1. Timeout must ALWAYS yield exitCode 124 (never 0)
  const trapScript = path.join(checkDir, 'slow-exit0.cjs');
  fs.writeFileSync(
    trapScript,
    `process.on('SIGTERM', () => process.exit(0));
     process.on('SIGINT', () => process.exit(0));
     setTimeout(() => process.exit(0), 10000);`,
    'utf8'
  );
  const timeoutRes = await runCheckCommand(checkDir, `"${process.execPath}" "${trapScript}"`, 400);
  assert.equal(timeoutRes.exitCode, 124, `expected 124 on timeout, got ${timeoutRes.exitCode}`);
  assert.match(timeoutRes.output, /执行超时已中止/);

  // 2. Main command exits 0 while spawning a background sleeper inheriting stdout/stderr:
  // attachProcessExitCloseFallback must settle well before the 20s timeout!
  const orphanScript = path.join(checkDir, 'spawn-bg.cjs');
  fs.writeFileSync(
    orphanScript,
    `const { spawn } = require('node:child_process');
     const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
       stdio: ['ignore', process.stdout, process.stderr],
       detached: true,
       windowsHide: true,
     });
     c.unref();
     console.log('MAIN_DONE');
     process.exit(0);`,
    'utf8'
  );
  const bgT0 = performance.now();
  const bgRes = await runCheckCommand(checkDir, `"${process.execPath}" "${orphanScript}"`, 20_000);
  const bgElapsed = performance.now() - bgT0;
  assert.equal(bgRes.exitCode, 0);
  assert.ok(bgRes.output.includes('MAIN_DONE'));
  assert.ok(bgElapsed < 10_000, `orphaned-pipe check should settle via fallback (<10s), took ${bgElapsed.toFixed(0)}ms`);
});

test('isGitIndexLockError recognizes English & Chinese lock errors, and local task supports expectedUpdatedAt 409 + category run sync + summary projection', async () => {
  assert.equal(
    isGitIndexLockError({
      stdout: '',
      stderr: "fatal: Unable to create 'C:/repo/.git/index.lock': File exists.",
      exitCode: 128,
    }),
    true
  );
  assert.equal(
    isGitIndexLockError({
      stdout: '',
      stderr: "fatal: Unable to create '/repo/.git/index.lock': 文件已存在",
      exitCode: 128,
    }),
    true
  );

  // Local task optimistic concurrency (409) + category -> runs.workitem_type sync + summary projection
  const createdAt = Date.now() - 5000;
  const localTask = createLocalTask({
    id: 'local-v0613a',
    serial_number: 'LOCAL-V0613A',
    subject: '初始本地任务',
    description: '超长正文内容'.repeat(200),
    category: 'Task',
    priority: '中',
    status_name: '待处理',
    created_at: createdAt,
  });

  const summaries = listLocalTaskSummaries();
  const summaryItem = summaries.find((s) => s.id === localTask.id);
  assert.ok(summaryItem);
  assert.equal('description' in summaryItem, false, 'listLocalTaskSummaries must omit description column');

  const run = createRunRecord({
    id: 'run-v0613-local-cat',
    workitem_id: localTask.id,
    workitem_serial: localTask.serial_number,
    workitem_subject: localTask.subject,
    workitem_type: '任务',
    repo_id: '__scratch__',
    runner: 'codex',
    model: '',
    effort: 'medium',
    actual_model: '',
    actual_effort: '',
    last_usage: '',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: '',
    base_branch: '',
    worktree_path: '',
    workspace_root_path: '',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: createdAt,
    updated_at: createdAt,
  });

  // Stale expectedUpdatedAt must throw HTTP 409
  assert.throws(
    () => updateLocalTask(localTask.id, { subject: '冲突修改' }, { expectedUpdatedAt: createdAt - 1 }),
    (err) => err?.status === 409 && err?.code === 'LOCAL_TASK_CONFLICT'
  );

  // Matching expectedUpdatedAt succeeds and propagates category -> runs.workitem_type
  const updated = updateLocalTask(
    localTask.id,
    { subject: '改成缺陷', category: 'Bug' },
    { expectedUpdatedAt: createdAt }
  );
  assert.equal(updated.category, 'Bug');
  const updatedRun = getRunById(run.id);
  assert.equal(updatedRun?.workitem_subject, '改成缺陷');
  assert.equal(updatedRun?.workitem_type, '缺陷');

  // Workitem-scoped DB helpers filter accurately to requested IDs
  upsertWorkitemPrefs(localTask.id, { repo_id: 'repo-x', user_notes: 'note-1' });
  upsertWorkitemPrefs('wi-other-v0613', { repo_id: 'repo-y', user_notes: 'note-2' });
  const scopedRuns = getLatestRunsByWorkitem([localTask.id]);
  assert.equal(scopedRuns.size, 1);
  assert.equal(scopedRuns.get(localTask.id)?.id, run.id);
  const scopedTestRuns = getLatestTestRunsByWorkitem([localTask.id]);
  assert.equal(scopedTestRuns.size, 0);
  const scopedPrefs = listWorkitemSummaryPrefsForIds([localTask.id]);
  assert.equal(scopedPrefs.size, 1);
  assert.equal(scopedPrefs.get(localTask.id)?.repo_id, 'repo-x');
});

test('POST /api/yunxiao/bugs and POST /api/runs/:id/create-mr enforce expectedUserId (409, 0 upstream POSTs) and listWorkitems flags partial pagination', async () => {
  let upstreamPostCalls = 0;
  let searchCallCount = 0;
  const mockYxServer = http.createServer((req, res) => {
    const url = req.url || '';
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (url === '/oapi/v1/platform/user') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'u-actual-99', name: 'Actual User' }));
        return;
      }
      if (url === '/oapi/v1/platform/organizations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ id: 'org-actual-1', name: 'Org 1' }]));
        return;
      }
      if (url.endsWith('/workitems:search')) {
        searchCallCount++;
        const parsed = raw ? JSON.parse(raw) : {};
        if (parsed.page === 1) {
          // Return 200 unique items WITHOUT x-total header to verify full-page continuation
          const rows = Array.from({ length: 200 }, (_, i) => ({
            id: `wi-p1-${i}`,
            serialNumber: `S-${i}`,
            subject: `Task ${i}`,
            categoryId: 'Task',
            status: { id: 's1', name: '处理中' },
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rows));
          return;
        }
        // Fail page 2 -> must surface partial=true + yunxiaoError instead of silent drop
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorMessage: 'Upstream 502 on page 2' }));
        return;
      }
      if (req.method === 'POST') {
        upstreamPostCalls++;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'should-not-happen' }));
    });
  });
  await new Promise((r) => mockYxServer.listen(0, '127.0.0.1', r));
  const yxPort = mockYxServer.address().port;

  // Create a git repo + run for create-mr and /diffs?includeWorkspaceId tests
  const repoDir = path.join(scratchRoot, 'mr-diff-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'develop']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  git(repoDir, ['checkout', '-b', 'ai/mr-test']);
  fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 2;\n', 'utf8');

  const repo = upsertRepo({
    id: 'repo-v0613-mr',
    name: 'mr-diff-repo',
    local_path: repoDir,
    is_git: true,
    base_branch: 'develop',
    branch_prefix: 'ai/',
    check_command: '',
    codeup_repo_id: 'org/mr-diff-repo',
    extra_rules: '',
    worktree_deps_mode: 'auto',
    protected_branches: 'main,master',
    release_branches: '',
    created_at: Date.now(),
  });
  const fp = await getRepoIdentityFingerprint(repoDir);
  const run = createRunRecord({
    id: 'run-v0613-mr-1',
    workitem_id: 'wi-mr-1',
    workitem_serial: 'MR-1',
    workitem_subject: 'MR Identity Check',
    workitem_type: 'Task',
    repo_id: repo.id,
    runner: 'codex',
    model: '',
    effort: 'medium',
    actual_model: '',
    actual_effort: '',
    last_usage: '',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'ai/mr-test',
    base_branch: 'develop',
    worktree_path: repoDir,
    workspace_root_path: '',
    repo_common_dir: fp,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: Date.now(),
    updated_at: Date.now(),
  });
  replaceRunWorkspaces(run.id, [
    {
      id: `${run.id}:primary`,
      run_id: run.id,
      repo_id: repo.id,
      repo_name: repo.name,
      source_path: repoDir,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: repoDir,
      branch_name: 'ai/mr-test',
      base_branch: 'develop',
      repo_common_dir: fp,
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);

  const app = express();
  app.use(express.json());
  app.use('/api/yunxiao', yunxiaoRouter);
  app.use('/api/runs', runsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err?.status || 500).json({ error: err?.message || String(err) });
  });
  const apiServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  try {
    // 1. /diffs?includeWorkspaceId returns both summaries AND activeDiff in one pass
    const diffsRes = await fetch(
      `${apiBase}/api/runs/${encodeURIComponent(run.id)}/diffs?scope=full&includeWorkspaceId=${encodeURIComponent(`${run.id}:primary`)}`
    );
    assert.equal(diffsRes.status, 200);
    const diffsJson = await diffsRes.json();
    assert.equal(diffsJson.workspaces.length, 1);
    assert.equal(diffsJson.activeWorkspaceId, `${run.id}:primary`);
    assert.ok(diffsJson.activeDiff?.patch?.includes('export const a = 2;'));

    saveSettings({
      yunxiao_use_mock: false,
      yunxiao_domain: `http://127.0.0.1:${yxPort}`,
      yunxiao_token: 'pt-test-v0613-token',
      yunxiao_org_id: 'org-actual-1',
    });
    clearYunxiaoCache();

    // 2. listWorkitems without x-total continues to page 2 and flags partial=true + yunxiaoError on page 2 502
    const listRes = await listWorkitems('proj-1');
    assert.equal(searchCallCount, 2, 'must request page 2 when page 1 has 200 items and no x-total');
    assert.equal(listRes.partial, true);
    assert.match(listRes.yunxiaoError || '', /分页拉取未完整/);

    // 3. POST /api/yunxiao/bugs with mismatched expectedUserId -> 409 & 0 upstream POSTs
    const bugRes = await fetch(`${apiBase}/api/yunxiao/bugs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spaceId: 'proj-1',
        workitemTypeId: 'bug-type-1',
        subject: 'Stale user bug',
        description: 'desc',
        assignedTo: 'dev-1',
        expectedOrgId: 'org-actual-1',
        expectedUserId: 'u-old-1',
      }),
    });
    assert.equal(bugRes.status, 409);

    // 4. POST /api/runs/:id/create-mr with mismatched expectedUserId -> 409 & 0 upstream POSTs
    const mrRes = await fetch(`${apiBase}/api/runs/${encodeURIComponent(run.id)}/create-mr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: `${run.id}:primary`,
        title: 'Stale user MR',
        expectedOrgId: 'org-actual-1',
        expectedUserId: 'u-old-1',
      }),
    });
    assert.equal(mrRes.status, 409);

    // 5. POST /api/runs/:id/create-mr missing expectedUserId -> 409 & 0 upstream POSTs
    const mrMissingRes = await fetch(`${apiBase}/api/runs/${encodeURIComponent(run.id)}/create-mr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: `${run.id}:primary`,
        title: 'Missing identity MR',
      }),
    });
    assert.equal(mrMissingRes.status, 409);
    assert.equal(upstreamPostCalls, 0, 'mismatched/missing identity must make 0 upstream POSTs');
  } finally {
    saveSettings({ yunxiao_use_mock: true, yunxiao_token: '', yunxiao_domain: '' });
    clearYunxiaoCache();
    await new Promise((r) => apiServer.close(r));
    await new Promise((r) => mockYxServer.close(r));
  }
});

test('commitAndPushWorktree returns HTTP 409 on persistent git commit index.lock without deleting lock file', async () => {
  const repoDir = path.join(scratchRoot, 'commit-lock-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'develop']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'v1\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: init']);

  git(repoDir, ['checkout', '-b', 'ai/commit-lock']);
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'v2\n', 'utf8');
  // Create a pre-commit hook that simulates an external process creating `.git/index.lock`
  // OR directly verify persistent lock during commit returns 409
  const lockPath = path.join(repoDir, '.git', 'index.lock');
  fs.writeFileSync(lockPath, 'held', 'utf8');
  await assert.rejects(
    () => commitAndPushWorktree(repoDir, 'ai/commit-lock', 'fix: commit lock 409', false),
    (err) => err?.status === 409 && /index\.lock/.test(err?.message || '')
  );
  assert.equal(fs.existsSync(lockPath), true);
  fs.unlinkSync(lockPath);
});

test('createApp compresses built static assets with brotli/gzip and sets immutable Cache-Control on /assets', async () => {
  const webDistDir = path.resolve(process.cwd(), 'web', 'dist');
  const assetsDir = path.join(webDistDir, 'assets');
  if (!fs.existsSync(assetsDir)) return;
  const jsAsset = fs
    .readdirSync(assetsDir)
    .find((f) => f.endsWith('.js') && fs.statSync(path.join(assetsDir, f)).size >= 2048);
  if (!jsAsset) return;

  const server = await new Promise((resolve) => {
    const s = createApp().listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  try {
    const rawRes = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          host: '127.0.0.1',
          port,
          path: `/assets/${jsAsset}`,
          headers: { 'Accept-Encoding': 'gzip' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }
      );
      req.on('error', reject);
    });
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers['content-encoding'], 'gzip');
    assert.match(String(rawRes.headers['cache-control'] || ''), /immutable/);
    assert.match(String(rawRes.headers.vary || ''), /Accept-Encoding/i);
    assert.ok(zlib.gunzipSync(rawRes.body).length > rawRes.body.length);

    // 304 Not Modified on matching ETag
    const res304 = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          host: '127.0.0.1',
          port,
          path: `/assets/${jsAsset}`,
          headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': String(rawRes.headers.etag || '') },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode }));
        }
      );
      req.on('error', reject);
    });
    assert.equal(res304.status, 304);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('P1-01 + R4-P1-01: commit-stage index.lock retry and linked-worktree --no-verify compat commit both enforce staged-tree immutability', async () => {
  // Case A: staged tree mutates during lock retry backoff -> MUST reject with 409 & NOT commit newly staged file
  const repoA = path.join(scratchRoot, 'commit-retry-mutated');
  fs.mkdirSync(repoA, { recursive: true });
  git(repoA, ['init', '-b', 'develop']);
  git(repoA, ['config', 'user.email', 'test@example.com']);
  git(repoA, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoA, 'a.txt'), 'init\n', 'utf8');
  git(repoA, ['add', '.']);
  git(repoA, ['commit', '-m', 'chore: init']);
  git(repoA, ['checkout', '-b', 'ai/p1-01-mutated']);
  const headBeforeA = git(repoA, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repoA, 'a.txt'), 'expected-edit\n', 'utf8');

  const lockA = path.join(repoA, '.git', 'index.lock');
  let attemptCountA = 0;
  let afterLockFailCalledA = false;
  setBeforeCommitAttemptHookForTests((attempt, stage) => {
    if (stage === 'before') {
      attemptCountA = attempt + 1;
      if (attempt === 0) {
        fs.writeFileSync(lockA, 'held-by-other-process', 'utf8');
      }
    } else if (stage === 'after-lock-fail' && attempt === 0) {
      afterLockFailCalledA = true;
      fs.unlinkSync(lockA);
      fs.writeFileSync(path.join(repoA, 'sneaky.txt'), 'should-never-be-committed\n', 'utf8');
      git(repoA, ['add', 'sneaky.txt']);
    }
  });
  try {
    await assert.rejects(
      () => commitAndPushWorktree(repoA, 'ai/p1-01-mutated', 'fix: retry guard', false),
      (err) => err?.status === 409 && /暂存区或工作区快照已变化/.test(err?.message || '')
    );
    assert.equal(afterLockFailCalledA, true, 'attempt 0 must deterministically hit index.lock first');
    assert.equal(attemptCountA, 1, 'retry attempt must be aborted BEFORE spawning second git commit');
    assert.equal(git(repoA, ['rev-parse', 'HEAD']), headBeforeA, 'HEAD must remain unchanged');
  } finally {
    setBeforeCommitAttemptHookForTests(null);
    try {
      if (fs.existsSync(lockA)) fs.unlinkSync(lockA);
    } catch {
      // ignore
    }
  }

  // Case B: transient lock clears during backoff without altering staged tree -> clean recovery
  const repoB = path.join(scratchRoot, 'commit-retry-clean');
  fs.mkdirSync(repoB, { recursive: true });
  git(repoB, ['init', '-b', 'develop']);
  git(repoB, ['config', 'user.email', 'test@example.com']);
  git(repoB, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoB, 'b.txt'), 'init\n', 'utf8');
  git(repoB, ['add', '.']);
  git(repoB, ['commit', '-m', 'chore: init']);
  git(repoB, ['checkout', '-b', 'ai/p1-01-clean']);
  fs.writeFileSync(path.join(repoB, 'b.txt'), 'clean-edit\n', 'utf8');

  const lockB = path.join(repoB, '.git', 'index.lock');
  let attemptCountB = 0;
  setBeforeCommitAttemptHookForTests((attempt, stage) => {
    if (stage === 'before') {
      attemptCountB = attempt + 1;
      if (attempt === 0) {
        fs.writeFileSync(lockB, 'brief-lock', 'utf8');
      }
    } else if (stage === 'after-lock-fail' && attempt === 0) {
      fs.unlinkSync(lockB);
    }
  });
  try {
    const res = await commitAndPushWorktree(repoB, 'ai/p1-01-clean', 'fix: recover transient lock', false);
    assert.equal(res.committed, true);
    assert.equal(attemptCountB, 2, 'must retry once after lock clears');
    assert.equal(git(repoB, ['log', '-1', '--pretty=%s']), 'fix: recover transient lock');
  } finally {
    setBeforeCommitAttemptHookForTests(null);
    try {
      if (fs.existsSync(lockB)) fs.unlinkSync(lockB);
    } catch {
      // ignore
    }
  }

  // Case C (R4-P1-01): linked-worktree commit-msg hook mutates staged index before failing with
  // `.git/COMMIT_EDITMSG` ENOENT -> initial `--no-verify` compat attempt MUST reject with 409
  const repoC = path.join(scratchRoot, 'commit-compat-mutated');
  fs.mkdirSync(repoC, { recursive: true });
  let wtPathC = '';
  try {
    git(repoC, ['init', '-b', 'develop']);
    git(repoC, ['config', 'user.email', 'test@example.com']);
    git(repoC, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repoC, 'index.ts'), 'export const c = 1;\n', 'utf8');
    git(repoC, ['add', '.']);
    git(repoC, ['commit', '-m', 'chore: init']);

    const hooksDir = path.join(repoC, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, 'commit-msg'),
      [
        '#!/bin/sh',
        'echo "unverified-extra" > extra-unverified.txt',
        'git add extra-unverified.txt',
        'echo "Error: ENOENT: no such file or directory, open \'$(pwd)/.git/COMMIT_EDITMSG\'" >&2',
        'exit 1',
      ].join('\n') + '\n',
      { encoding: 'utf8', mode: 0o755 }
    );

    const wtC = await createTaskWorktree(
      {
        id: 'repo-r4-p1-01',
        name: 'commit-compat-mutated',
        local_path: repoC,
        base_branch: 'develop',
        branch_prefix: 'ai/',
        check_command: '',
        codeup_repo_id: '',
        extra_rules: '',
        worktree_deps_mode: 'none',
        created_at: Date.now(),
      },
      'R4-P1-01',
      'run-r4-p1-01'
    );
    wtPathC = wtC.worktreePath;
    const headBeforeC = git(wtPathC, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(wtPathC, 'index.ts'), 'export const c = 2;\n', 'utf8');

    await assert.rejects(
      () => commitAndPushWorktree(wtPathC, wtC.branchName, 'fix(git): block mutated compat commit', false),
      (err) => err?.status === 409 && /暂存区或工作区快照已变化/.test(err?.message || '')
    );
    assert.equal(git(wtPathC, ['rev-parse', 'HEAD']), headBeforeC, 'HEAD must stay unchanged');
    assert.ok(
      git(wtPathC, ['diff', '--cached', '--name-only']).includes('extra-unverified.txt'),
      'staged files must be preserved for manual inspection'
    );
  } finally {
    if (wtPathC) {
      await cleanupWorktree(repoC, wtPathC, undefined, false, { force: true }).catch(() => {});
    }
  }
});

test('P1-02: updateLocalTask strictly increments updated_at within the same ms and status PATCH returns latest description', async () => {
  const now = Date.now();
  const created = createLocalTask({
    id: 'local-v0613-mono',
    serial_number: 'LOCAL-MONO',
    subject: '单调时间戳测试',
    description: '初始描述 v1',
    category: 'Task',
    priority: '中',
    status_name: '待处理',
    created_at: now + 60_000, // deliberately ahead of Date.now() to simulate same-ms / clock skew
  });
  const u1 = updateLocalTask(created.id, { description: '最新描述 v2' });
  const u2 = updateLocalTask(created.id, { status_name: '处理中' });
  assert.ok(u1.updated_at > created.updated_at, `expected u1 (${u1.updated_at}) > created (${created.updated_at})`);
  assert.ok(u2.updated_at > u1.updated_at, `expected u2 (${u2.updated_at}) > u1 (${u1.updated_at})`);

  const app = express();
  app.use(express.json());
  app.use('/api/yunxiao', yunxiaoRouter);
  app.use((err, _req, res, _next) => {
    res.status(err?.status || 500).json({ error: err?.message || String(err) });
  });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const targetStatus = LOCAL_TASK_STATUSES.find((s) => s.name === '已完成') || LOCAL_TASK_STATUSES[LOCAL_TASK_STATUSES.length - 1];
    const patchRes = await fetch(`${base}/api/yunxiao/local-tasks/${encodeURIComponent(created.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statusId: targetStatus.id }),
    });
    assert.equal(patchRes.status, 200);
    const body = await patchRes.json();
    assert.equal(body.task.description, '最新描述 v2');
    assert.equal(body.workitem.statusName, targetStatus.name);
    assert.ok(body.workitem.updatedAt > u2.updated_at);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('P1-03: getWorktreeDiff handles orphan branches in repos that already have commits on other branches', async () => {
  const orphanRepo = path.join(scratchRoot, 'orphan-branch-repo');
  fs.mkdirSync(orphanRepo, { recursive: true });
  git(orphanRepo, ['init', '-b', 'develop']);
  git(orphanRepo, ['config', 'user.email', 'test@example.com']);
  git(orphanRepo, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(orphanRepo, 'base.ts'), 'export const base = 1;\n', 'utf8');
  git(orphanRepo, ['add', '.']);
  git(orphanRepo, ['commit', '-m', 'chore: base commit']);

  // Create an orphan branch (symbolic HEAD -> refs/heads/gh-pages, which has no commit yet,
  // even though refs/heads/develop DOES have commits!)
  git(orphanRepo, ['checkout', '--orphan', 'gh-pages']);
  git(orphanRepo, ['rm', '-rf', '.']);
  fs.writeFileSync(path.join(orphanRepo, 'docs.md'), '# Version 1\n', 'utf8');
  git(orphanRepo, ['add', 'docs.md']);

  const diffFull1 = await getWorktreeDiff(orphanRepo, 'develop', { scope: 'full' });
  const diffUncom1 = await getWorktreeDiff(orphanRepo, 'develop', { scope: 'uncommitted' });
  assert.equal(diffFull1.exists, true);
  assert.equal(diffFull1.hasUncommitted, true);
  assert.ok(diffFull1.fingerprint, 'orphan branch full diff must produce a valid fingerprint');
  assert.ok(diffUncom1.fingerprint, 'orphan branch uncommitted diff must produce a valid fingerprint');
  assert.deepEqual(diffFull1.files.map((f) => f.path), ['docs.md']);
  assert.deepEqual(diffUncom1.files.map((f) => f.path), ['docs.md']);
  assert.ok(diffFull1.patch.includes('# Version 1'));

  // Editing the staged file must invalidate the fingerprint
  fs.writeFileSync(path.join(orphanRepo, 'docs.md'), '# Version 2\n', 'utf8');
  git(orphanRepo, ['add', 'docs.md']);
  const diffFull2 = await getWorktreeDiff(orphanRepo, 'develop', { scope: 'full' });
  assert.ok(diffFull2.fingerprint);
  assert.notEqual(diffFull2.fingerprint, diffFull1.fingerprint);
});

test('F-01 + R4-F-01: preservePartialRefreshWorkitems retains same-scope remote items and never leaks prior scope after failed sprint switch', () => {
  const scopeA = makeWorkitemScopeKey('prof1:org1', 'proj-1', 'sprint-A');
  const scopeB = makeWorkitemScopeKey('prof1:org1', 'proj-1', 'sprint-B');

  const prevSprintA = [
    { id: 'local-1', isLocal: true, subject: 'Local 1' },
    { id: 'local-removed', isLocal: true, subject: 'Removed Local' },
    { id: 'wi-a1', isLocal: false, subject: 'Sprint A #1 old' },
    { id: 'wi-a2', isLocal: false, subject: 'Sprint A #2' },
  ];
  const refreshedSameScope = [
    { id: 'local-1', isLocal: true, subject: 'Local 1 fresh' },
    { id: 'wi-a1', isLocal: false, subject: 'Sprint A #1 fresh' },
  ];

  // Same scope: partial/error retains missing remote items from Sprint A without resurrecting removed local tasks
  const partialSame = preservePartialRefreshWorkitems(prevSprintA, refreshedSameScope, {
    partial: true,
    sameScope: scopeA === scopeA,
  });
  assert.deepEqual(
    partialSame.map((x) => `${x.id}:${x.subject}`),
    ['local-1:Local 1 fresh', 'wi-a1:Sprint A #1 fresh', 'wi-a2:Sprint A #2']
  );

  const errorSame = preservePartialRefreshWorkitems(prevSprintA, refreshedSameScope, {
    yunxiaoError: '502',
    sameScope: true,
  });
  assert.deepEqual(
    errorSame.map((x) => x.id),
    ['local-1', 'wi-a1', 'wi-a2']
  );

  const completeSame = preservePartialRefreshWorkitems(prevSprintA, refreshedSameScope, {
    partial: false,
    sameScope: true,
  });
  assert.deepEqual(
    completeSame.map((x) => x.id),
    ['local-1', 'wi-a1']
  );

  // R4-F-01: Sprint A loaded -> Sprint B switch failed (committedScope still scopeA) ->
  // user manually refreshes Sprint B and gets partial result -> MUST NOT leak Sprint A remote items!
  const sprintBPartial = [
    { id: 'local-1', isLocal: true, subject: 'Local 1 fresh' },
    { id: 'wi-b1', isLocal: false, subject: 'Sprint B #1' },
  ];
  const crossScopePartial = preservePartialRefreshWorkitems(prevSprintA, sprintBPartial, {
    partial: true,
    sameScope: scopeA === scopeB,
  });
  assert.deepEqual(
    crossScopePartial.map((x) => x.id),
    ['local-1', 'wi-b1'],
    'cross-scope partial refresh must never mix previous sprint remote items'
  );
});

test('F-02 + R4-TEST-01: mock mode bug creation succeeds with real Yunxiao profile stored & active in SQLite (meta.profileId === "mock", 0 upstream calls)', async () => {
  let upstreamCalls = 0;
  const guardServer = http.createServer((_req, res) => {
    upstreamCalls++;
    res.writeHead(500);
    res.end('should never be contacted in mock mode');
  });
  await new Promise((r) => guardServer.listen(0, '127.0.0.1', r));
  const guardPort = guardServer.address().port;
  const guardDomain = `http://127.0.0.1:${guardPort}`;

  const app = express();
  app.use(express.json());
  app.use('/api/yunxiao', yunxiaoRouter);
  app.use((err, _req, res, _next) => {
    res.status(err?.status || 500).json({ error: err?.message || String(err) });
  });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const prevActiveProfileId = getSettings().active_yunxiao_profile_id || '';

  try {
    // Persist a real Yunxiao profile into SQLite `yunxiao_profiles` and set it active, then enable mock mode
    upsertYunxiaoProfile({
      id: 'real-prof-99',
      name: 'Real Org',
      domain: guardDomain,
      token: 'test-only-token',
      org_id: 'org-real-99',
      project_id: '',
      sprint_id: '',
      created_at: Date.now(),
    });
    saveSettings({
      active_yunxiao_profile_id: 'real-prof-99',
      yunxiao_use_mock: true,
    });
    clearYunxiaoCache();

    // Verify precondition: real profile genuinely exists in SQLite and is active while mock mode is enabled
    const storedProfile = listYunxiaoProfiles().find((p) => p.id === 'real-prof-99');
    assert.ok(storedProfile, 'real-prof-99 must actually be persisted in yunxiao_profiles table');
    assert.equal(storedProfile.domain, guardDomain);
    assert.equal(getSettings().active_yunxiao_profile_id, 'real-prof-99');
    assert.equal(getSettings().yunxiao_use_mock, 'true');

    const identity = await getIdentity();
    assert.equal(identity.mode, 'mock');
    assert.equal(
      identity.profileId,
      'real-prof-99',
      'getIdentity() keeps the active stored profileId while mode is mock (the exact F-02 trigger)'
    );
    assert.ok(identity.user.id);

    const metaRes = await fetch(`${base}/api/yunxiao/projects/proj-demo/bug-meta`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.mode, 'mock');
    assert.equal(meta.profileId, 'mock');

    const createRes = await fetch(`${base}/api/yunxiao/bugs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spaceId: 'proj-demo',
        workitemTypeId: meta.defaultBugTypeId,
        subject: 'Mock Bug with real profile configured',
        description: 'repro steps',
        assignedTo: meta.members[0]?.id || 'mock-u1',
        expectedProfileId: meta.profileId,
        expectedOrgId: meta.orgId,
        expectedUserId: identity.user.id,
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.ok(created.bug?.id);
    assert.equal(upstreamCalls, 0, 'mock mode must never contact real Yunxiao domain');
  } finally {
    saveSettings({ active_yunxiao_profile_id: prevActiveProfileId, yunxiao_use_mock: true });
    try {
      deleteYunxiaoProfile('real-prof-99');
    } catch {
      // ignore
    }
    clearYunxiaoCache();
    await new Promise((r) => srv.close(r));
    await new Promise((r) => guardServer.close(r));
  }
});
