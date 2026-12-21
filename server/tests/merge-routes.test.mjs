import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const testDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-merge-route-data-'));
delete process.env.CODEUP_DATA_DIR;
process.env.CODEUP_DB_PATH = path.join(testDataRoot, 'merge-route.db');

const express = (await import('express')).default;
const {
  createRunRecord,
  getRunById,
  listRunEvents,
  updateRunRecord,
  upsertRepo,
} = await import('../dist/db/index.js');
const {
  cleanupWorktree,
  commitAndPushWorktree,
  createTaskWorktree,
  getRepoIdentityFingerprint,
} = await import('../dist/git/service.js');
const { reposRouter } = await import('../dist/routes/repos.js');
const { runsRouter } = await import('../dist/routes/runs.js');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRunRow(overrides) {
  const now = Date.now();
  return {
    id: overrides.id,
    workitem_id: 'wi-1',
    workitem_serial: 'MR-1',
    workitem_subject: 'Merge route test',
    workitem_type: 'task',
    repo_id: overrides.repo_id,
    runner: 'codex',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '',
    permission_mode: 'default',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: overrides.status || 'waiting_review',
    branch_name: overrides.branch_name,
    base_branch: 'develop',
    worktree_path: overrides.worktree_path,
    session_id: '',
    user_notes: '',
    synced_user_notes: '',
    synced_user_images: '[]',
    synced_user_attachments: '[]',
    synced_yunxiao_state: '',
    cross_state: '',
    repo_common_dir: overrides.repo_common_dir,
    test_env_id: '',
    test_env_name: '',
    test_verdict: '',
    test_verdict_source: '',
    test_executed_at: null,
    test_env_snapshot: '',
    test_env_updated_at: null,
    retest_of_run_id: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  };
}

test('runsRouter merge-local enforces refs/heads normalization, queued guard, branch protection, identity mismatch, push-fail partial status, and accurate events', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-merge-route-repo-'));
  const bareOrigin = path.join(base, 'origin.git');
  const mainRepo = path.join(base, 'main');
  let wtPath = '';
  const app = express();
  app.use(express.json());
  app.use('/api/repos', reposRouter);
  app.use('/api/runs', runsRouter);
  app.use((err, _req, res, _next) => {
    const status = typeof err?.status === 'number' ? err.status : 500;
    res.status(status).json({ error: err?.message || String(err) });
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const reqJson = async (method, p, body) => {
    const res = await fetch(baseUrl + p, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    fs.mkdirSync(bareOrigin, { recursive: true });
    fs.mkdirSync(mainRepo, { recursive: true });
    git(bareOrigin, ['init', '--bare', '-b', 'develop']);
    git(mainRepo, ['init', '-b', 'develop']);
    git(mainRepo, ['config', 'user.name', 'Bot']);
    git(mainRepo, ['config', 'user.email', 'bot@example.com']);
    git(mainRepo, ['remote', 'add', 'origin', bareOrigin]);
    fs.writeFileSync(path.join(mainRepo, 'a.txt'), 'a\n', 'utf8');
    git(mainRepo, ['add', '.']);
    git(mainRepo, ['commit', '-m', 'init']);
    git(mainRepo, ['push', '-u', 'origin', 'develop']);
    git(mainRepo, ['checkout', '-b', 'feat/unrelated']);

    const hookPath = path.join(bareOrigin, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\nif [ -f "$GIT_DIR/block-push" ]; then echo "blocked" >&2; exit 1; fi\nexit 0\n',
      'utf8'
    );
    try { fs.chmodSync(hookPath, 0o755); } catch {}

    const repo = upsertRepo({
      id: 'repo-rt-1',
      name: 'rt-1',
      local_path: mainRepo,
      base_branch: 'develop',
      branch_prefix: 'ai/',
      check_command: '',
      codeup_repo_id: '',
      extra_rules: '',
      worktree_deps_mode: 'none',
      created_at: Date.now(),
    });
    const repoFp = await getRepoIdentityFingerprint(mainRepo);
    const wt = await createTaskWorktree(repo, 'MR-1', 'run-rt-1');
    wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'b.txt'), 'b\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: b', false);

    createRunRecord(
      makeRunRow({
        id: 'run-rt-1',
        repo_id: repo.id,
        branch_name: wt.branchName,
        worktree_path: wtPath,
        repo_common_dir: repoFp,
        status: 'waiting_review',
      })
    );

    // 1. Queued run -> merge-local & cleanup rejected 400
    updateRunRecord('run-rt-1', { status: 'queued' });
    const qMerge = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'develop',
      pushTarget: false,
    });
    assert.equal(qMerge.status, 400);
    const qClean = await reqJson('POST', '/api/runs/run-rt-1/cleanup', {});
    assert.equal(qClean.status, 400);
    updateRunRecord('run-rt-1', { status: 'waiting_review' });

    // 2. Hard protected target -> 403; release without confirm -> 400
    const prot = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'main',
      pushTarget: false,
    });
    assert.equal(prot.status, 403);
    const rel = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'release/1.0',
      pushTarget: false,
    });
    assert.equal(rel.status, 400);

    // 3. R24: Passing refs/heads/<branch> must NOT skip dirty source worktree check!
    fs.writeFileSync(path.join(wtPath, 'dirty-alias.txt'), 'wip\n', 'utf8');
    const aliasRes = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      sourceBranch: `refs/heads/${wt.branchName}`,
      targetBranch: 'develop',
      pushTarget: false,
    });
    assert.equal(aliasRes.status, 409);
    assert.match(aliasRes.data.error, /dirty-alias\.txt/);
    fs.unlinkSync(path.join(wtPath, 'dirty-alias.txt'));

    // 3b. P1-1: non-idempotent repeated branch prefix -> 400
    const badPrefix = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      sourceBranch: `origin/origin/${wt.branchName}`,
      targetBranch: 'develop',
      pushTarget: false,
    });
    assert.equal(badPrefix.status, 400);

    // 3c. P0-4: mismatched fetch/push URL with private_token & refresh_token must NOT leak secrets in 409 error!
    git(mainRepo, ['remote', 'set-url', 'origin', 'https://example.com/org/A.git?private_token=TopSecret999']);
    git(mainRepo, ['remote', 'set-url', '--push', 'origin', 'https://example.com/org/B.git?refresh_token=RefreshSecret888']);
    const mismatchFp = await getRepoIdentityFingerprint(mainRepo);
    updateRunRecord('run-rt-1', { repo_common_dir: mismatchFp });
    const urlMismatch = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(urlMismatch.status, 409);
    const mismatchBody = JSON.stringify(urlMismatch.data);
    assert.match(mismatchBody, /fetch 地址与 push 地址不一致/);
    assert.ok(!mismatchBody.includes('TopSecret999'), `must not leak private_token: ${mismatchBody}`);
    assert.ok(!mismatchBody.includes('RefreshSecret888'), `must not leak refresh_token: ${mismatchBody}`);
    git(mainRepo, ['config', '--unset-all', 'remote.origin.pushurl']);
    git(mainRepo, ['remote', 'set-url', 'origin', bareOrigin]);
    updateRunRecord('run-rt-1', { repo_common_dir: repoFp });

    // 4. Repo identity mismatch -> 409
    updateRunRecord('run-rt-1', { repo_common_dir: 'bogus-fingerprint' });
    const mismatch = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'develop',
      pushTarget: false,
    });
    assert.equal(mismatch.status, 409);
    updateRunRecord('run-rt-1', { repo_common_dir: repoFp });

    // 5. Push failure -> HTTP 200 structured partial success, run stays waiting_review (NOT completed!)
    const blockFile = path.join(bareOrigin, 'block-push');
    fs.writeFileSync(blockFile, '1', 'utf8');
    const partial = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.data.localMerged, true);
    assert.equal(partial.data.pushStatus, 'failed');
    assert.equal(partial.data.retryablePush, true);
    assert.equal(getRunById('run-rt-1')?.status, 'waiting_review');

    // Retry while still blocked -> HTTP 200 structured warn, still waiting_review
    const retryFail = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(retryFail.status, 200);
    assert.equal(retryFail.data.strategy, 'push-only');
    assert.equal(retryFail.data.localResultPresent, true);
    assert.equal(retryFail.data.pushStatus, 'failed');
    assert.equal(getRunById('run-rt-1')?.status, 'waiting_review');

    // 6. Push manually to origin, then retry -> alreadyDelivered event says 无需重复推送 and transitions to completed
    fs.unlinkSync(blockFile);
    git(mainRepo, ['push', 'origin', 'develop']);
    const already = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'develop',
      pushTarget: true,
    });
    assert.equal(already.status, 200);
    assert.equal(already.data.alreadyDelivered, true);
    assert.equal(already.data.pushPerformed, false);
    assert.equal(getRunById('run-rt-1')?.status, 'completed');
    const events = listRunEvents('run-rt-1');
    const lastSys = events.filter((e) => e.kind === 'system').pop();
    assert.match(lastSys?.title || '', /无需重复推送/);

    // 7. Concurrent duplicate merge-local & cleanup/delete on same run -> 409
    fs.writeFileSync(path.join(wtPath, 'c.txt'), 'c\n', 'utf8');
    await commitAndPushWorktree(wtPath, wt.branchName, 'feat: c', false);
    const hooksDir = path.join(base, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const entered = path.join(base, 'rt-entered');
    const release = path.join(base, 'rt-release');
    const pcHook = path.join(hooksDir, 'post-checkout');
    const toPosix = (p) => p.replace(/\\/g, '/');
    fs.writeFileSync(
      pcHook,
      `#!/bin/sh\nif [ "$(git symbolic-ref -q HEAD)" = "refs/heads/develop" ] && [ ! -f "${toPosix(entered)}" ]; then\n  echo 1 > "${toPosix(entered)}"\n  i=0\n  while [ ! -f "${toPosix(release)}" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done\nfi\n`,
      'utf8'
    );
    try { fs.chmodSync(pcHook, 0o755); } catch {}
    git(mainRepo, ['config', 'core.hooksPath', hooksDir]);

    const m1 = reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'develop',
      pushTarget: false,
    });
    const t0 = Date.now();
    while (!fs.existsSync(entered) && Date.now() - t0 < 10_000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(fs.existsSync(entered), true, 'first merge must hold runControlLock');
    const dupMerge = await reqJson('POST', '/api/runs/run-rt-1/merge-local', {
      targetBranch: 'develop',
      pushTarget: false,
    });
    assert.equal(dupMerge.status, 409);
    const dupClean = await reqJson('POST', '/api/runs/run-rt-1/cleanup', {});
    assert.equal(dupClean.status, 409);
    const dupDel = await reqJson('DELETE', '/api/runs/run-rt-1');
    assert.equal(dupDel.status, 409);
    const dupRepoDel = await reqJson('DELETE', `/api/repos/${repo.id}`);
    assert.equal(dupRepoDel.status, 409);
    assert.ok(getRunById('run-rt-1'), 'run record must remain intact when delete blocked');
    fs.writeFileSync(release, '1', 'utf8');
    const m1Res = await m1;
    assert.equal(m1Res.status, 200);
    git(mainRepo, ['config', '--unset', 'core.hooksPath']);
  } finally {
    await new Promise((r) => server.close(r));
    if (wtPath) await cleanupWorktree(mainRepo, wtPath, undefined, false, { force: true }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});
