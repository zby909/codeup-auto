import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-v0611-fixes-'));
process.env.CODEUP_DATA_DIR = tmpDataDir;
delete process.env.CODEUP_DB_PATH;

const { ensureDataDirs } = await import('../dist/config.js');
ensureDataDirs();

const {
  createRunRecord,
  getRunById,
  listRunEvents,
  saveSettings,
  upsertRepo,
} = await import('../dist/db/index.js');
saveSettings({ yunxiao_use_mock: true });

const { acquireDbInstanceLock, releaseDbInstanceLock, resolveCanonicalLockPath } = await import(
  '../dist/db-lock.js'
);
const { buildClaudeExecArgs } = await import('../dist/runners/claude.js');
const {
  activeHandles,
  bindRunSessionSecretPoolSessionId,
  clearRunSessionSecretPool,
  getRunSessionSecretPool,
  recordRunSessionSecrets,
} = await import('../dist/runners/runtime-state.js');
const {
  broadcastToRun,
  subscribeGlobalStream,
  subscribeRunStream,
} = await import('../dist/runners/stream-hub.js');
const { buildYunxiaoStateSnapshot } = await import('../dist/runners/context-sync.js');
const {
  getResumableCrossCheckpoint,
  startCrossReviewLoopSession,
} = await import('../dist/runners/cross-review.js');
const { parseReviewVerdict } = await import('../dist/runners/review.js');
const { enqueueQueuedFollowup, getRunQueue } = await import('../dist/runners/queue-store.js');
const {
  computeShouldAutoCompleteRun,
  getEffectiveWorkspacePath,
  resolveRunWorkspaces,
} = await import('../dist/runners/workspaces.js');
const { commitAndPushWorktree, getRepoIdentityFingerprint } = await import('../dist/git/service.js');
const {
  assertYunxiaoIdentityMatch,
  clearYunxiaoCache,
  fetchSafeYunxiaoAttachment,
  fetchWorkitemCommentsAll,
} = await import('../dist/yunxiao/client.js');
const { yunxiaoRouter } = await import('../dist/routes/yunxiao.js');
const {
  applyArchiveDirectory,
  assertUpdaterProtectedPathsSafe,
  isPortableRuntimeInstall,
  replaceDistDirectoriesWithRollback,
  runGitSyncChecked,
} = await import('../dist/updater/service.js');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-v0611-scratch-'));

test.after(() => {
  for (const dir of [tmpDataDir, scratchRoot]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle cleanup race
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

function createTempGitRepo(name, branch = 'develop') {
  const dir = path.join(scratchRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

test('Claude workspace mode allows PowerShell & mcp__* while plan/readonly remain strictly locked', () => {
  const wsArgs = buildClaudeExecArgs({
    mode: 'execute',
    permissionMode: 'workspace',
    worktreePath: scratchRoot,
  });
  assert.equal(wsArgs[wsArgs.indexOf('--permission-mode') + 1], 'acceptEdits');
  const allowedTools = wsArgs[wsArgs.indexOf('--allowedTools') + 1] || '';
  assert.ok(allowedTools.includes('PowerShell'), 'workspace mode must allow PowerShell');
  assert.ok(allowedTools.includes('mcp__*'), 'workspace mode must allow mcp__*');
  assert.ok(!wsArgs.includes('--strict-mcp-config'));

  for (const opts of [
    { mode: 'plan', permissionMode: 'workspace', worktreePath: scratchRoot },
    { mode: 'execute', permissionMode: 'readonly', worktreePath: scratchRoot },
  ]) {
    const roArgs = buildClaudeExecArgs(opts);
    assert.equal(roArgs[roArgs.indexOf('--permission-mode') + 1], 'plan');
    assert.ok(roArgs.includes('--strict-mcp-config'));
    const disallowed = roArgs[roArgs.indexOf('--disallowedTools') + 1] || '';
    assert.ok(disallowed.includes('PowerShell'));
    assert.ok(disallowed.includes('Bash'));
  }
});

test('Server bootstrap acquires DB instance lock BEFORE opening or creating SQLite database', async () => {
  const lockTestDir = path.join(scratchRoot, 'db-lock-before-open');
  fs.mkdirSync(lockTestDir, { recursive: true });
  const targetDbPath = path.join(lockTestDir, 'isolated.db');
  const lockPath = resolveCanonicalLockPath(targetDbPath);

  // Spawn an alive dummy holder process so isPidAlive(holder.pid) is true across OSes
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  assert.ok(holder.pid && holder.pid > 0);

  try {
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: holder.pid, port: 59123, startedAt: Date.now() }),
      'utf8'
    );

    // Direct unit check on acquireDbInstanceLock
    const directLock = acquireDbInstanceLock(targetDbPath);
    assert.equal(directLock.ok, false);
    assert.equal(directLock.ownerPid, holder.pid);

    // End-to-end bootstrap check: launching server/dist/index.js against locked DB must exit 1
    // WITHOUT ever creating `isolated.db`!
    const indexJs = path.resolve(process.cwd(), 'server', 'dist', 'index.js');
    const child = spawn(process.execPath, [indexJs], {
      env: {
        ...process.env,
        PORT: '59124',
        CODEUP_DATA_DIR: lockTestDir,
        CODEUP_DB_PATH: targetDbPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (d) => {
      stderr += d;
    });
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('index.js did not exit promptly on locked DB'));
      }, 10_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(exitCode, 1, `expected exit 1 on occupied DB lock, got ${exitCode} (${stderr})`);
    assert.ok(stderr.includes(String(holder.pid)), `stderr should mention owner PID: ${stderr}`);
    assert.equal(
      fs.existsSync(targetDbPath),
      false,
      'SQLite database file must NOT be created or opened when DB instance lock is already held'
    );
  } finally {
    try {
      holder.kill();
    } catch {
      // ignore
    }
    releaseDbInstanceLock(lockPath);
  }

  // Pi P1-08: Fresh corrupt lock (<10s) and non-file lock directory must NOT be unlinked!
  const corruptDbPath = path.join(lockTestDir, 'corrupt-fresh.db');
  const corruptLockPath = resolveCanonicalLockPath(corruptDbPath);
  fs.writeFileSync(corruptLockPath, '{incomplete-json', 'utf8');
  const corruptRes = acquireDbInstanceLock(corruptDbPath);
  assert.equal(corruptRes.ok, false);
  assert.equal(fs.existsSync(corruptLockPath), true, 'fresh corrupt lock must NOT be unlinked');
  fs.unlinkSync(corruptLockPath);

  const dirLockDbPath = path.join(lockTestDir, 'dir-lock.db');
  const dirLockPath = resolveCanonicalLockPath(dirLockDbPath);
  fs.mkdirSync(dirLockPath, { recursive: true });
  const dirLockRes = acquireDbInstanceLock(dirLockDbPath);
  assert.equal(dirLockRes.ok, false);
  assert.equal(fs.existsSync(dirLockPath), true, 'non-file unreadable lock path must NOT be removed');

  // R2-P2-06: Stale `.reclaim` coordinator lock fails closed without path-based unlink race
  const staleReclaimDbPath = path.join(lockTestDir, 'stale-reclaim.db');
  const staleMainLockPath = resolveCanonicalLockPath(staleReclaimDbPath);
  const staleReclaimPath = `${staleMainLockPath}.reclaim`;
  fs.writeFileSync(staleMainLockPath, JSON.stringify({ pid: 99999999, port: 59991 }), 'utf8');
  fs.writeFileSync(staleReclaimPath, JSON.stringify({ pid: 99999998, token: 'dead', at: 1 }), 'utf8');
  const staleReclaimRes = acquireDbInstanceLock(staleReclaimDbPath);
  assert.equal(staleReclaimRes.ok, false);
  assert.equal(fs.existsSync(staleReclaimPath), true, 'stale .reclaim file must NOT be blindly unlinked');
});

test('Global SSE stream broadcasts queue_changed frames when a run queue updates', () => {
  const globalFrames = [];
  const runFrames = [];
  const fakeGlobalRes = {
    write(chunk) {
      globalFrames.push(String(chunk));
      return true;
    },
  };
  const fakeRunRes = {
    write(chunk) {
      runFrames.push(String(chunk));
      return true;
    },
  };
  const unsubGlobal = subscribeGlobalStream(fakeGlobalRes);
  const unsubRun = subscribeRunStream('run-queue-sse-1', fakeRunRes);
  try {
    broadcastToRun('run-queue-sse-1', 'queue_update', {
      runId: 'run-queue-sse-1',
      queue: [{ id: 'q1', message: 'hello' }, { id: 'q2', message: 'world' }],
    });
    assert.ok(
      runFrames.some((f) => f.includes('event: queue_update')),
      'per-run stream must receive full queue_update'
    );
    const globalQueueFrame = globalFrames.find((f) => f.includes('event: queue_changed'));
    assert.ok(globalQueueFrame, 'global stream must receive lightweight queue_changed frame');
    const dataLine = globalQueueFrame.split('\n').find((l) => l.startsWith('data: '));
    const payload = JSON.parse(dataLine.slice('data: '.length));
    assert.equal(payload.runId, 'run-queue-sse-1');
    assert.equal(payload.count, 2);
  } finally {
    unsubGlobal();
    unsubRun();
  }
});

test('commitAndPushWorktree blocks in-progress MERGE_HEAD (409) and handles single-branch explicit fetch refspec', async () => {
  // Part A: manual `git merge --no-commit` (MERGE_HEAD present with clean index, no unmerged paths)
  const mergeRepo = createTempGitRepo('delivery-merge-head', 'develop');
  git(mergeRepo, ['checkout', '-b', 'ai/feature-a']);
  fs.writeFileSync(path.join(mergeRepo, 'a.txt'), 'from feature a\n', 'utf8');
  git(mergeRepo, ['add', 'a.txt']);
  git(mergeRepo, ['commit', '-m', 'feat: add a']);

  git(mergeRepo, ['checkout', 'develop']);
  fs.writeFileSync(path.join(mergeRepo, 'b.txt'), 'from develop\n', 'utf8');
  git(mergeRepo, ['add', 'b.txt']);
  git(mergeRepo, ['commit', '-m', 'feat: add b']);

  git(mergeRepo, ['checkout', 'ai/feature-a']);
  git(mergeRepo, ['merge', '--no-commit', '--no-ff', 'develop']);
  assert.ok(fs.existsSync(path.join(mergeRepo, '.git', 'MERGE_HEAD')));

  await assert.rejects(
    () => commitAndPushWorktree(mergeRepo, 'ai/feature-a', 'feat: should block', false),
    (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /尚未完成的 Git 操作.*merge/);
      return true;
    }
  );
  // MERGE_HEAD must remain intact (not committed or wiped)
  assert.ok(fs.existsSync(path.join(mergeRepo, '.git', 'MERGE_HEAD')));

  // Part B: --single-branch clone pushing a non-default feature branch with remote divergence
  const bareOrigin = path.join(scratchRoot, 'single-branch-origin.git');
  fs.mkdirSync(bareOrigin, { recursive: true });
  git(bareOrigin, ['init', '--bare', '-b', 'develop']);

  const seed = createTempGitRepo('single-branch-seed', 'develop');
  git(seed, ['remote', 'add', 'origin', bareOrigin]);
  git(seed, ['push', '-u', 'origin', 'develop']);

  const singleClone = path.join(scratchRoot, 'single-branch-clone');
  git(scratchRoot, ['clone', '--single-branch', '-b', 'develop', bareOrigin, singleClone]);
  git(singleClone, ['config', 'user.email', 'test@example.com']);
  git(singleClone, ['config', 'user.name', 'Test User']);

  // Create and push ai/sb-1 from seed, then advance it on seed so singleClone diverges
  git(seed, ['checkout', '-b', 'ai/sb-1']);
  fs.writeFileSync(path.join(seed, 'remote.txt'), 'remote commit\n', 'utf8');
  git(seed, ['add', 'remote.txt']);
  git(seed, ['commit', '-m', 'feat: remote change']);
  git(seed, ['push', '-u', 'origin', 'ai/sb-1']);

  // On single-branch clone, create local branch ai/sb-1 from develop (diverged from origin/ai/sb-1)
  git(singleClone, ['checkout', '-b', 'ai/sb-1']);
  fs.writeFileSync(path.join(singleClone, 'local.txt'), 'local change\n', 'utf8');

  const pushRes = await commitAndPushWorktree(singleClone, 'ai/sb-1', 'feat: local change', true);
  assert.equal(pushRes.committed, true);
  assert.equal(pushRes.pushed, true);
  assert.ok(fs.existsSync(path.join(singleClone, 'remote.txt')), 'explicit refspec fetch + rebase must pull remote.txt');
  assert.ok(fs.existsSync(path.join(singleClone, 'local.txt')));
});

test('computeShouldAutoCompleteRun refuses auto-complete when source HEAD advances past merged sourceSha', async () => {
  const repoDir = createTempGitRepo('merge-drift-repo', 'develop');
  git(repoDir, ['checkout', '-b', 'ai/drift-1']);
  fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
  git(repoDir, ['add', 'a.ts']);
  git(repoDir, ['commit', '-m', 'feat: commit A']);
  const commitA = git(repoDir, ['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(repoDir, 'b.ts'), 'export const b = 2;\n', 'utf8');
  git(repoDir, ['add', 'b.ts']);
  git(repoDir, ['commit', '-m', 'feat: commit B']);
  const commitB = git(repoDir, ['rev-parse', 'HEAD']);
  assert.notEqual(commitA, commitB);

  const repo = upsertRepo({
    id: 'repo-merge-drift',
    name: 'merge-drift-repo',
    local_path: repoDir,
    is_git: true,
    base_branch: 'develop',
    branch_prefix: 'ai/',
    check_command: '',
    codeup_repo_id: '',
    extra_rules: '',
    worktree_deps_mode: 'auto',
    protected_branches: 'main,master',
    release_branches: '',
    created_at: Date.now(),
  });
  const now = Date.now();
  const run = createRunRecord({
    id: 'run-merge-drift-1',
    workitem_id: 'wi-drift-1',
    workitem_serial: 'DRIFT-1',
    workitem_subject: 'Merge drift check',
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
    branch_name: 'ai/drift-1',
    base_branch: 'develop',
    worktree_path: repoDir,
    workspace_root_path: '',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  const primaryWsId = resolveRunWorkspaces(run)[0].id;
  // When exact merged SHA is commitA but live HEAD moved to commitB, must NOT auto-complete
  const shouldCompleteStale = await computeShouldAutoCompleteRun(run, {
    workspaceId: primaryWsId,
    status: 'merged',
    deliveredHeadOid: commitA,
  });
  assert.equal(shouldCompleteStale, false);

  // When deliveredHeadOid matches live HEAD (commitB), auto-complete succeeds
  const shouldCompleteExact = await computeShouldAutoCompleteRun(run, {
    workspaceId: primaryWsId,
    status: 'merged',
    deliveredHeadOid: commitB,
  });
  assert.equal(shouldCompleteExact, true);

  // Pi P1-06 + R2-P1-01: Genuine cleaned-up `workspace_mode: 'worktree'` (effective path is '')
  // must fail closed when branch drifted, repo fingerprint mismatches, or repo is offline!
  const repoCommonDir = await getRepoIdentityFingerprint(repoDir);
  const cleanedRun = createRunRecord({
    ...run,
    id: 'run-merge-drift-cleaned',
    workspace_mode: 'worktree',
    worktree_path: '',
    repo_common_dir: repoCommonDir,
  });
  const cleanedWs = resolveRunWorkspaces(cleanedRun)[0];
  assert.equal(getEffectiveWorkspacePath(cleanedWs), '', 'worktree cleaned run must have empty effective path');
  assert.equal(
    await computeShouldAutoCompleteRun(cleanedRun, {
      workspaceId: cleanedWs.id,
      status: 'merged',
      deliveredHeadOid: commitA,
    }),
    false
  );
  assert.equal(
    await computeShouldAutoCompleteRun(cleanedRun, {
      workspaceId: cleanedWs.id,
      status: 'merged',
      deliveredHeadOid: commitB,
    }),
    true
  );
  // Missing AND non-empty mismatched repo identity fingerprint -> both fail closed (false)
  const badFpRun = createRunRecord({
    ...cleanedRun,
    id: 'run-merge-drift-badfp',
    repo_common_dir: '',
  });
  assert.equal(
    await computeShouldAutoCompleteRun(badFpRun, {
      workspaceId: resolveRunWorkspaces(badFpRun)[0].id,
      status: 'merged',
      deliveredHeadOid: commitB,
    }),
    false
  );
  const mismatchFpRun = createRunRecord({
    ...cleanedRun,
    id: 'run-merge-drift-mismatchfp',
    repo_common_dir: 'v2:0000000000000000000000000000000000000000000000000000000000000000',
  });
  assert.equal(
    await computeShouldAutoCompleteRun(mismatchFpRun, {
      workspaceId: resolveRunWorkspaces(mismatchFpRun)[0].id,
      status: 'merged',
      deliveredHeadOid: commitB,
    }),
    false
  );
  // Offline/deleted main repo -> fail closed (false)
  const offlineRepo = upsertRepo({
    ...repo,
    id: 'repo-merge-drift-offline',
    local_path: path.join(scratchRoot, 'nonexistent-offline-repo'),
  });
  const offlineRun = createRunRecord({
    ...cleanedRun,
    id: 'run-merge-drift-offline',
    repo_id: offlineRepo.id,
  });
  assert.equal(
    await computeShouldAutoCompleteRun(offlineRun, {
      workspaceId: resolveRunWorkspaces(offlineRun)[0].id,
      status: 'merged',
      deliveredHeadOid: commitB,
    }),
    false
  );
});

test('Yunxiao comments pagination deduplicates, stops on ignored page param, and preserves baseline on transient errors', async () => {
  // 1. Multi-page pagination
  const pages = {
    1: [{ id: 'c1', content: 'p1-1' }, { id: 'c2', content: 'p1-2' }],
    2: [{ id: 'c3', content: 'p2-1' }, { id: 'c4', content: 'p2-2' }],
    3: [{ id: 'c5', content: 'p3-1' }],
  };
  let calls = 0;
  const multiRes = await fetchWorkitemCommentsAll('org1', 'wi1', undefined, {
    perPage: 2,
    maxPages: 10,
    fetchPage: async (page) => {
      calls++;
      return pages[page] || [];
    },
  });
  assert.equal(multiRes.failed, false);
  assert.equal(calls, 3);
  assert.deepEqual(
    multiRes.data.map((c) => c.id),
    ['c1', 'c2', 'c3', 'c4', 'c5']
  );

  // 2. Server ignores ?page=2 and repeats page 1 -> stops at page 2 without duplicating AND marks partial=true (Pi P2-03)
  let repeatCalls = 0;
  const repeatRes = await fetchWorkitemCommentsAll('org1', 'wi1', undefined, {
    perPage: 2,
    maxPages: 10,
    fetchPage: async () => {
      repeatCalls++;
      return [{ id: 'c1' }, { id: 'c2' }];
    },
  });
  assert.equal(repeatRes.failed, false);
  assert.equal(repeatRes.partial, true);
  assert.equal(repeatCalls, 2);
  assert.deepEqual(
    repeatRes.data.map((c) => c.id),
    ['c1', 'c2']
  );

  // 2b. Hitting maxPages while still getting full pages also marks partial=true
  const capRes = await fetchWorkitemCommentsAll('org1', 'wi1', undefined, {
    perPage: 2,
    maxPages: 2,
    fetchPage: async (page) => [{ id: `p${page}-a` }, { id: `p${page}-b` }],
  });
  assert.equal(capRes.failed, false);
  assert.equal(capRes.partial, true);

  // 3. Transient failure on page 2 sets failed=true, partial=true and preserves page 1 data
  const errRes = await fetchWorkitemCommentsAll('org1', 'wi1', undefined, {
    perPage: 2,
    maxPages: 10,
    fetchPage: async (page) => {
      if (page === 1) return [{ id: 'c1' }, { id: 'c2' }];
      throw new Error('502 Bad Gateway');
    },
  });
  assert.equal(errRes.failed, true);
  assert.equal(errRes.partial, true);
  assert.equal(errRes.data.length, 2);

  // 4. buildYunxiaoStateSnapshot preserves previous hashes/IDs on commentsLoadFailed / commentsPartial / onlySyncCommentIds (Pi P2-02 & P2-03)
  const prevSnapshot = {
    subject: 'Old',
    descriptionHash: 'abcd',
    descriptionLen: 4,
    commentHashes: { c1: 'hash-c1', c2: 'hash-c2' },
    imageFileIds: ['img-1'],
    attachmentIds: ['att-1'],
  };
  const baseDetail = {
    id: 'wi-1',
    serialNumber: 'WI-1',
    subject: 'New',
    category: 'Req',
    workitemTypeName: '需求',
    statusId: 's1',
    statusName: '处理中',
    assignedToName: 'A',
    creatorName: 'B',
    verifierIds: [],
    verifierNames: [],
    verifierName: '',
    participantIds: [],
    participantNames: [],
    priority: '中',
    seriousLevel: '',
    createdAt: 1,
    updatedAt: 2,
    isMine: true,
    descriptionMarkdown: 'Updated',
    images: [],
    comments: [],
    attachments: [],
    workflowStatuses: [],
  };
  const nextSnapshot = buildYunxiaoStateSnapshot(
    { ...baseDetail, commentsLoadFailed: true, attachmentsLoadFailed: true },
    [],
    prevSnapshot
  );
  assert.deepEqual(nextSnapshot.commentHashes, { c1: 'hash-c1', c2: 'hash-c2' });
  assert.deepEqual(nextSnapshot.attachmentIds, ['att-1']);
  assert.deepEqual(nextSnapshot.imageFileIds, ['img-1']);

  const partialPageSnap = buildYunxiaoStateSnapshot(
    {
      ...baseDetail,
      commentsPartial: true,
      comments: [{ id: 'c3', content: 'new', authorName: 'A', createdAt: 3, images: [] }],
    },
    [],
    prevSnapshot
  );
  assert.ok(partialPageSnap.commentHashes.c1 === 'hash-c1' && partialPageSnap.commentHashes.c2 === 'hash-c2');
  assert.ok(partialPageSnap.commentHashes.c3);

  // Pi P2-02: onlySyncCommentIds records ONLY injected comments, leaving overflow comment c11 unsynced for next turn
  const overflowSnap = buildYunxiaoStateSnapshot(
    {
      ...baseDetail,
      comments: [
        { id: 'c10', content: 'injected', authorName: 'A', createdAt: 10, images: [] },
        { id: 'c11', content: 'overflow', authorName: 'A', createdAt: 11, images: [] },
      ],
    },
    [],
    prevSnapshot,
    { onlySyncCommentIds: new Set(['c10']) }
  );
  assert.ok(overflowSnap.commentHashes.c1 === 'hash-c1');
  assert.ok(overflowSnap.commentHashes.c10);
  assert.equal(overflowSnap.commentHashes.c11, undefined);
});

test('fetchSafeYunxiaoAttachment headersOnlyTimeout allows long body streaming while still timing out stalled headers', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34' }];

  // Case A: headersOnlyTimeout=true, headers resolve immediately, body finishes AFTER timeoutMs (1000ms)
  let capturedStreamSignal;
  const streamRes = await fetchSafeYunxiaoAttachment('https://devops.aliyun.com/file/video.mp4', {
    configuredDomain: 'https://devops.aliyun.com',
    timeoutMs: 1000,
    headersOnlyTimeout: true,
    lookupImpl: publicLookup,
    fetchImpl: async (_url, init) => {
      capturedStreamSignal = init?.signal;
      return new Response('ok-body', { status: 200 });
    },
  });
  await new Promise((r) => setTimeout(r, 1150));
  assert.equal(capturedStreamSignal?.aborted, false, 'headersOnlyTimeout must NOT abort body after headers resolve');
  assert.equal(await streamRes.text(), 'ok-body');

  // Case B: headersOnlyTimeout=true MUST still abort if headers themselves stall beyond timeoutMs
  await assert.rejects(
    () =>
      fetchSafeYunxiaoAttachment('https://devops.aliyun.com/file/stalled.mp4', {
        configuredDomain: 'https://devops.aliyun.com',
        timeoutMs: 1000,
        headersOnlyTimeout: true,
        lookupImpl: publicLookup,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')));
          }),
      }),
    /超时|abort/i
  );

  // Case C (Pi P2-05): headersOnlyTimeout=true MUST also abort if DNS lookup itself hangs!
  // Use an allowed external OSS attachment host (non-configuredOrigin) so DNS lookup executes.
  await assert.rejects(
    () =>
      fetchSafeYunxiaoAttachment('https://oss-cn-hangzhou.aliyuncs.com/bucket/dns-hung.mp4', {
        configuredDomain: 'https://devops.aliyun.com',
        timeoutMs: 1000,
        headersOnlyTimeout: true,
        lookupImpl: () => new Promise(() => {}),
        fetchImpl: async () => new Response('unreachable', { status: 200 }),
      }),
    /超时|abort/i
  );
  // Case D (R2-P1-09): Pre-aborted signal rejects immediately without spawning unhandled lookup rejection
  let lookupCalledAfterAbort = false;
  const preAborted = new AbortController();
  preAborted.abort(new Error('client disconnected early'));
  await assert.rejects(
    () =>
      fetchSafeYunxiaoAttachment('https://oss-cn-hangzhou.aliyuncs.com/bucket/aborted.mp4', {
        configuredDomain: 'https://devops.aliyun.com',
        signal: preAborted.signal,
        timeoutMs: 1000,
        headersOnlyTimeout: true,
        lookupImpl: async () => {
          lookupCalledAfterAbort = true;
          throw new Error('should never run');
        },
        fetchImpl: async () => new Response('unreachable', { status: 200 }),
      }),
    /disconnected|abort/i
  );
  assert.equal(lookupCalledAfterAbort, false);
});

test('assertYunxiaoIdentityMatch blocks profile, mock/live, org, missing userId, and same-profile userId mismatches with HTTP 409', () => {
  // Exact match passes
  assert.doesNotThrow(() =>
    assertYunxiaoIdentityMatch(
      { mode: 'live', profileId: 'prof-a', orgId: 'org-a', userId: 'u-1' },
      { expectedProfileId: 'prof-a', expectedOrgId: 'org-a', expectedUserId: 'u-1' }
    )
  );
  // Pi P1-07: Same profileId & orgId, but token rotated to different user -> 409!
  assert.throws(
    () =>
      assertYunxiaoIdentityMatch(
        { mode: 'live', profileId: 'prof-a', orgId: 'org-a', userId: 'u-2' },
        { expectedProfileId: 'prof-a', expectedOrgId: 'org-a', expectedUserId: 'u-1' }
      ),
    (err) => err.status === 409
  );
  // R2-P1-07: Live userId missing when expectedUserId was supplied -> 409!
  assert.throws(
    () =>
      assertYunxiaoIdentityMatch(
        { mode: 'live', profileId: 'prof-a', orgId: 'org-a', userId: '' },
        { expectedProfileId: 'prof-a', expectedOrgId: 'org-a', expectedUserId: 'u-1' }
      ),
    (err) => err.status === 409
  );
  // Profile mismatch -> 409
  assert.throws(
    () =>
      assertYunxiaoIdentityMatch(
        { mode: 'live', profileId: 'prof-b', orgId: 'org-a' },
        { expectedProfileId: 'prof-a', expectedOrgId: 'org-a' }
      ),
    (err) => err.status === 409
  );
  // Switched to mock -> 409
  assert.throws(
    () =>
      assertYunxiaoIdentityMatch(
        { mode: 'mock', profileId: '', orgId: 'mock-org-1' },
        { expectedProfileId: 'prof-a', expectedOrgId: 'org-a' }
      ),
    (err) => err.status === 409
  );
  // Org mismatch -> 409
  assert.throws(
    () =>
      assertYunxiaoIdentityMatch(
        { mode: 'live', profileId: 'prof-a', orgId: 'org-b' },
        { expectedProfileId: 'prof-a', expectedOrgId: 'org-a' }
      ),
    (err) => err.status === 409
  );
});

test('Live Yunxiao HTTP write routes reject stale requests missing expectedUserId/expectedOrgId with 409 and 0 upstream calls', async () => {
  let upstreamWriteCalls = 0;
  const mockYxServer = http.createServer((req, res) => {
    const url = req.url || '';
    if (url === '/oapi/v1/platform/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'u-live-2', name: 'Live User 2' }));
      return;
    }
    if (url === '/oapi/v1/platform/organizations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'org-live-1', name: 'Org 1' }]));
      return;
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      upstreamWriteCalls++;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => mockYxServer.listen(0, '127.0.0.1', r));
  const yxPort = mockYxServer.address().port;

  const app = express();
  app.use(express.json());
  app.use('/api/yunxiao', yunxiaoRouter);
  app.use((err, _req, res, _next) => {
    res.status(err?.status || 500).json({ error: err?.message || String(err) });
  });
  const apiServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  try {
    saveSettings({
      yunxiao_use_mock: false,
      yunxiao_domain: `http://127.0.0.1:${yxPort}`,
      yunxiao_token: 'pt-test-live-token-v0611',
      yunxiao_org_id: 'org-live-1',
    });
    clearYunxiaoCache();

    // Missing expectedUserId on POST /comments -> 409 & 0 upstream writes!
    const commentRes = await fetch(`${apiBase}/api/yunxiao/workitems/wi-live-1/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'stale tab comment', expectedOrgId: 'org-live-1' }),
    });
    assert.equal(commentRes.status, 409);

    // Missing expectedUserId on PUT /status -> 409 & 0 upstream writes!
    const statusRes = await fetch(`${apiBase}/api/yunxiao/workitems/wi-live-1/status`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statusId: 'st-2', expectedOrgId: 'org-live-1' }),
    });
    assert.equal(statusRes.status, 409);
    assert.equal(upstreamWriteCalls, 0, 'stale requests missing expectedUserId must make 0 upstream PUT/POST calls');

    // R2-P1-07: Live mode with `mock-` workitemId must NEVER fire remote PUT/POST calls!
    const mockCommentInLive = await fetch(`${apiBase}/api/yunxiao/workitems/mock-wi-1/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'mock comment while live' }),
    });
    assert.equal(mockCommentInLive.status, 200);
    const mockStatusInLive = await fetch(`${apiBase}/api/yunxiao/workitems/mock-wi-1/status`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statusId: 'st-2' }),
    });
    assert.equal(mockStatusInLive.status, 200);
    assert.equal(upstreamWriteCalls, 0, 'mock- workitems in live mode must make 0 upstream PUT/POST calls');

    // Matching expectedUserId + expectedOrgId succeeds!
    const okCommentRes = await fetch(`${apiBase}/api/yunxiao/workitems/wi-live-1/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'verified comment',
        expectedOrgId: 'org-live-1',
        expectedUserId: 'u-live-2',
      }),
    });
    assert.equal(okCommentRes.status, 200);
    assert.equal(upstreamWriteCalls, 1);
  } finally {
    saveSettings({ yunxiao_use_mock: true, yunxiao_token: '', yunxiao_domain: '' });
    clearYunxiaoCache();
    await new Promise((r) => apiServer.close(r));
    await new Promise((r) => mockYxServer.close(r));
  }
});

test('Cross-review stops cleanly and preserves resumable checkpoint when Reviewer output is truncated', async () => {
  const repoDir = createTempGitRepo('cross-trunc-repo', 'develop');
  git(repoDir, ['checkout', '-b', 'ai/trunc-1']);
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 2;\n', 'utf8');

  const repo = upsertRepo({
    id: 'repo-cross-trunc',
    name: 'cross-trunc-repo',
    local_path: repoDir,
    is_git: true,
    base_branch: 'develop',
    branch_prefix: 'ai/',
    check_command: '',
    codeup_repo_id: '',
    extra_rules: '',
    worktree_deps_mode: 'auto',
    protected_branches: 'main,master',
    release_branches: '',
    created_at: Date.now(),
  });
  const now = Date.now();
  const repoCommonDir = await getRepoIdentityFingerprint(repoDir);
  const run = createRunRecord({
    id: 'run-cross-trunc-1',
    workitem_id: 'local-trunc-1',
    workitem_serial: 'LOCAL-TR1',
    workitem_subject: 'Truncated reviewer verdict test',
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
    branch_name: 'ai/trunc-1',
    base_branch: 'develop',
    worktree_path: repoDir,
    workspace_root_path: '',
    repo_common_dir: repoCommonDir,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  // Pre-queue a normal follow-up to prove Pi P1-04: truncated checkpoint pause MUST NOT auto-drain queue!
  enqueueQueuedFollowup(run.id, {
    id: 'q-trunc-1',
    message: 'queued followup should stay queued on truncated checkpoint',
    mode: 'execute',
    createdAt: Date.now(),
  });
  let drained = false;

  // Use a reply that genuinely parses as PASS (`结论标记：PASS`) so we prove `outputTruncated: true` overrides PASS!
  const truncatedPassReply = '结论标记：PASS\n审查过程中发现以下';
  assert.equal(parseReviewVerdict(truncatedPassReply), 'PASS');

  await startCrossReviewLoopSession(
    {
      runId: run.id,
      reviewerRunner: 'pi',
      autoFix: true,
      maxFixRounds: 2,
      reviewScope: 'uncommitted',
      reviewExecutionMode: 'static',
    },
    () => {
      drained = true;
    },
    (_runner, params) => ({
      done: Promise.resolve().then(() => {
        params.onSummary(truncatedPassReply);
        return { exitCode: 0, summary: truncatedPassReply, outputTruncated: true };
      }),
      abort: () => {},
    })
  );
  await activeHandles.get(run.id)?.done;
  // Wait beyond the 80ms post-loop drain timer to prove `onDrainQueue` was NEVER called
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(drained, false, 'truncated cross-review pause must NOT auto-drain normal queue');
  assert.equal(getRunQueue(run.id).length, 1, 'queued followup must remain intact');

  const updated = getRunById(run.id);
  assert.equal(updated.status, 'waiting_review');
  const cp = getResumableCrossCheckpoint(updated);
  assert.ok(cp, 'truncated Reviewer output must preserve a resumable checkpoint instead of marking PASS');
  const events = listRunEvents(run.id);
  assert.ok(
    events.some((e) => e.kind === 'done' && e.title.includes('输出被截断')),
    'must emit an explicit truncation done event'
  );
  assert.ok(
    !events.some((e) => e.kind === 'done' && e.meta && JSON.parse(e.meta).verdict === 'PASS'),
    'must NEVER emit PASS verdict on truncated Reviewer output'
  );
});

test('Ordinary run session secret pool retains rotated secrets, enforces LRU cap, and legacy DB migration backfills conservatively', async () => {
  const runId = 'run-secret-pool-1';
  clearRunSessionSecretPool(runId);
  recordRunSessionSecrets(runId, 'codex', ['OLD_PASS_123456']);
  bindRunSessionSecretPoolSessionId(runId, 'codex', 'sess-1');
  recordRunSessionSecrets(runId, 'codex', ['NEW_PASS_789012'], { sessionId: 'sess-1' });
  const pool = getRunSessionSecretPool(runId, 'codex', 'sess-1');
  assert.ok(pool);
  assert.ok(pool.has('OLD_PASS_123456'));
  assert.ok(pool.has('NEW_PASS_789012'));
  assert.equal(getRunSessionSecretPool(runId, 'codex', 'other-sess'), null);
  assert.equal(getRunSessionSecretPool(runId, 'pi', 'sess-1'), null);

  clearRunSessionSecretPool(runId);
  assert.equal(getRunSessionSecretPool(runId, 'codex', 'sess-1'), null);

  // Pi P2-09 + R2-P1-03: Bounded LRU eviction keeps inactive pools capped at 200 while NEVER evicting active runs!
  const protectedActiveId = 'lru-active-protected';
  activeHandles.set(protectedActiveId, { done: Promise.resolve({ exitCode: 0, summary: '' }), abort: () => {} });
  try {
    recordRunSessionSecrets(protectedActiveId, 'codex', ['ACTIVE_CODER_SECRET_XYZ']);
    for (let i = 0; i < 205; i++) {
      recordRunSessionSecrets(`lru-run-${i}`, 'codex', [`secret-${i}`]);
    }
    assert.ok(
      getRunSessionSecretPool(protectedActiveId, 'codex')?.has('ACTIVE_CODER_SECRET_XYZ'),
      'active run secret pool must NEVER be evicted by LRU cap'
    );
    assert.equal(getRunSessionSecretPool('lru-run-0', 'codex'), null);
    assert.ok(getRunSessionSecretPool('lru-run-204', 'codex')?.has('secret-204'));
  } finally {
    activeHandles.delete(protectedActiveId);
    clearRunSessionSecretPool(protectedActiveId);
    for (let i = 0; i < 205; i++) {
      clearRunSessionSecretPool(`lru-run-${i}`);
    }
  }

  // Pi P1-02: Legacy DB upgrade without `session_has_rotated_secrets` conservatively backfills 1
  // for existing runs with both `session_id` and dispatched `test_env_updated_at > 0`
  const legacyDir = path.join(scratchRoot, 'legacy-migration-db');
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyDbPath = path.join(legacyDir, 'workbench.db');
  const legacyDb = new DatabaseSync(legacyDbPath);
  legacyDb.exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      workitem_id TEXT NOT NULL,
      workitem_serial TEXT NOT NULL,
      workitem_subject TEXT NOT NULL,
      workitem_type TEXT NOT NULL DEFAULT '',
      repo_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      branch_name TEXT NOT NULL DEFAULT '',
      base_branch TEXT NOT NULL DEFAULT 'develop',
      worktree_path TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      user_notes TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      mr_url TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      test_env_id TEXT NOT NULL DEFAULT '',
      test_env_updated_at INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO runs (id, workitem_id, workitem_serial, workitem_subject, repo_id, runner, mode, status, session_id, created_at, updated_at, test_env_id, test_env_updated_at)
    VALUES
      ('legacy-with-secret', 'wi-1', 'S-1', 'Has secret', 'r1', 'codex', 'execute', 'waiting_review', 'old-sid-1', 1, 2, 'env-1', 1000),
      ('legacy-no-secret', 'wi-2', 'S-2', 'No secret', 'r1', 'codex', 'execute', 'waiting_review', 'old-sid-2', 1, 2, '', 0);
  `);
  legacyDb.close();

  const dbIndexUrl = new URL('../dist/db/index.js', import.meta.url).href;
  const migScript = `
    const mod = await import(${JSON.stringify(dbIndexUrl)});
    const r1 = mod.getRunById('legacy-with-secret');
    const r2 = mod.getRunById('legacy-no-secret');
    console.log(JSON.stringify({ r1: r1.session_has_rotated_secrets, r2: r2.session_has_rotated_secrets }));
  `;
  const migOut = execFileSync(process.execPath, ['--input-type=module', '-e', migScript], {
    env: { ...process.env, CODEUP_DATA_DIR: legacyDir, CODEUP_DB_PATH: legacyDbPath },
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  const parsedMig = JSON.parse(migOut.split(/\r?\n/).pop());
  assert.equal(parsedMig.r1, 1, 'legacy run with session + test_env_updated_at must backfill to 1');
  assert.equal(parsedMig.r2, 0, 'legacy run without test_env_id stays 0');
});

test('Updater protects custom DATA_DIR/DB_PATH, detects portable installs, rolls back failed dist swaps, and fails closed on git status error', () => {
  const fakeRoot = path.join(scratchRoot, 'fake-updater-root');
  fs.mkdirSync(path.join(fakeRoot, 'server', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(fakeRoot, 'web', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(fakeRoot, 'scripts'), { recursive: true });

  // 1. Protected DATA_DIR / DB_PATH overlap detection
  assert.throws(
    () =>
      assertUpdaterProtectedPathsSafe({
        targetPaths: [path.join(fakeRoot, 'scripts')],
        dataDir: path.join(fakeRoot, 'scripts', 'my-data'),
        dbPath: path.join(fakeRoot, 'scripts', 'my-data', 'workbench.db'),
      }),
    /安全护栏拦截/
  );
  assert.throws(
    () =>
      assertUpdaterProtectedPathsSafe({
        targetPaths: [path.join(fakeRoot, 'server', 'dist')],
        dataDir: path.join(fakeRoot, '.data'),
        dbPath: path.join(fakeRoot, 'server', 'dist', 'custom.db'),
      }),
    /安全护栏拦截/
  );
  // Pi P1-01 + R2-P1-05: Custom DATA_DIR inside web/dist (including legal `..runtime-data` dot-dot prefix!) is blocked
  assert.throws(
    () =>
      assertUpdaterProtectedPathsSafe({
        targetPaths: [path.join(fakeRoot, 'server', 'dist'), path.join(fakeRoot, 'web', 'dist')],
        dataDir: path.join(fakeRoot, 'web', 'dist', '..runtime-data'),
        dbPath: path.join(fakeRoot, 'web', 'dist', '..runtime-data', 'workbench.db'),
      }),
    /安全护栏拦截/
  );
  assert.doesNotThrow(() =>
    assertUpdaterProtectedPathsSafe({
      targetPaths: [path.join(fakeRoot, 'server', 'dist'), path.join(fakeRoot, 'web', 'dist')],
      dataDir: path.join(fakeRoot, '.data'),
      dbPath: path.join(fakeRoot, '.data', 'workbench.db'),
    })
  );

  // 2. Portable install detection
  assert.equal(isPortableRuntimeInstall(fakeRoot), false);
  fs.mkdirSync(path.join(fakeRoot, '.runtime', 'node'), { recursive: true });
  assert.equal(isPortableRuntimeInstall(fakeRoot), true);

  // 3. Staging + atomic swap + automatic rollback on mid-swap failure
  const liveServerDist = path.join(fakeRoot, 'server', 'dist');
  const liveWebDist = path.join(fakeRoot, 'web', 'dist');
  fs.writeFileSync(path.join(liveServerDist, 'index.js'), 'OLD_SERVER', 'utf8');
  fs.writeFileSync(path.join(liveWebDist, 'index.html'), 'OLD_WEB', 'utf8');

  const srcBundle = path.join(scratchRoot, 'fake-updater-src');
  const srcServerDist = path.join(srcBundle, 'server', 'dist');
  const srcWebDist = path.join(srcBundle, 'web', 'dist');
  fs.mkdirSync(srcServerDist, { recursive: true });
  fs.mkdirSync(srcWebDist, { recursive: true });
  fs.writeFileSync(path.join(srcServerDist, 'index.js'), 'NEW_SERVER', 'utf8');
  fs.writeFileSync(path.join(srcWebDist, 'index.html'), 'NEW_WEB', 'utf8');

  // Inject failure on 3rd rename (moving web/dist -> backup) AFTER server/dist was already swapped
  let renameCount = 0;
  assert.throws(
    () =>
      replaceDistDirectoriesWithRollback(
        [
          { srcDir: srcServerDist, dstDir: liveServerDist, label: 'server/dist' },
          { srcDir: srcWebDist, dstDir: liveWebDist, label: 'web/dist' },
        ],
        {
          rootDir: fakeRoot,
          dataDir: path.join(fakeRoot, '.data'),
          dbPath: path.join(fakeRoot, '.data', 'workbench.db'),
          renameSyncImpl: (from, to) => {
            renameCount++;
            if (renameCount === 3) {
              const e = new Error('simulated EBUSY on web/dist');
              e.code = 'EIO';
              throw e;
            }
            fs.renameSync(from, to);
          },
        }
      ),
    /已自动回滚/
  );
  // Both live dist dirs MUST still contain original files, and no `.next-*`/`.bak-*` leftovers remain
  assert.equal(fs.readFileSync(path.join(liveServerDist, 'index.js'), 'utf8'), 'OLD_SERVER');
  assert.equal(fs.readFileSync(path.join(liveWebDist, 'index.html'), 'utf8'), 'OLD_WEB');
  assert.equal(
    fs.readdirSync(path.join(fakeRoot, 'server')).some((n) => n.startsWith('.dist.')),
    false
  );
  assert.equal(
    fs.readdirSync(path.join(fakeRoot, 'web')).some((n) => n.startsWith('.dist.')),
    false
  );

  // Pi P1-09 + R2-P1-08: If transactional `applyArchiveDirectory` fails AFTER overwriting `package.json`
  // inside `afterSwapBeforeCleanup`, BOTH `package.json` AND `server/dist` + `web/dist` roll back atomically!
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), '{"version":"0.6.10"}', 'utf8');
  fs.writeFileSync(path.join(fakeRoot, 'scripts', 'start.mjs'), 'OLD_START', 'utf8');
  fs.mkdirSync(path.join(srcBundle, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(srcBundle, 'package.json'), '{"version":"0.6.11"}', 'utf8');
  fs.writeFileSync(path.join(srcBundle, 'scripts', 'start.mjs'), 'NEW_START', 'utf8');
  let copyHits = 0;
  assert.throws(
    () =>
      replaceDistDirectoriesWithRollback(
        [
          { srcDir: srcServerDist, dstDir: liveServerDist, label: 'server/dist' },
          { srcDir: srcWebDist, dstDir: liveWebDist, label: 'web/dist' },
        ],
        {
          rootDir: fakeRoot,
          dataDir: path.join(fakeRoot, '.data'),
          dbPath: path.join(fakeRoot, '.data', 'workbench.db'),
          afterSwapBeforeCleanup: () => {
            applyArchiveDirectory(srcBundle, false, {
              rootDir: fakeRoot,
              dataDir: path.join(fakeRoot, '.data'),
              dbPath: path.join(fakeRoot, '.data', 'workbench.db'),
              copyFileSyncImpl: (src, dst) => {
                copyHits++;
                if (copyHits === 2) {
                  throw new Error('simulated mid-source-sync disk full');
                }
                fs.copyFileSync(src, dst);
              },
            });
          },
        }
      ),
    /已自动回滚/
  );
  assert.equal(fs.readFileSync(path.join(fakeRoot, 'package.json'), 'utf8'), '{"version":"0.6.10"}');
  assert.equal(fs.readFileSync(path.join(fakeRoot, 'scripts', 'start.mjs'), 'utf8'), 'OLD_START');
  assert.equal(fs.readFileSync(path.join(liveServerDist, 'index.js'), 'utf8'), 'OLD_SERVER');
  assert.equal(fs.readFileSync(path.join(liveWebDist, 'index.html'), 'utf8'), 'OLD_WEB');

  // R2-P1-08: Obsolete symlink `scripts/old-start.mjs -> start.mjs` must NOT collide with `scripts/start.mjs`
  // in the rollback journal when pruned before overwriting `start.mjs`!
  const obsoleteLinkPath = path.join(fakeRoot, 'scripts', 'old-start.mjs');
  let createdSymlink = false;
  try {
    fs.symlinkSync(path.join(fakeRoot, 'scripts', 'start.mjs'), obsoleteLinkPath);
    createdSymlink = true;
  } catch {
    // Windows without Developer Mode may forbid file symlinks; skip symlink sub-check gracefully
  }
  if (createdSymlink) {
    let overwroteRealStart = false;
    assert.throws(
      () =>
        applyArchiveDirectory(srcBundle, false, {
          rootDir: fakeRoot,
          dataDir: path.join(fakeRoot, '.data'),
          dbPath: path.join(fakeRoot, '.data', 'workbench.db'),
          copyFileSyncImpl: (src, dst) => {
            fs.copyFileSync(src, dst);
            if (path.basename(dst) === 'start.mjs') {
              overwroteRealStart = true;
              throw new Error('simulated failure right after overwriting start.mjs');
            }
          },
        }),
      /simulated failure/
    );
    assert.equal(overwroteRealStart, true, 'test must genuinely overwrite start.mjs before throwing');
    assert.equal(
      fs.readFileSync(path.join(fakeRoot, 'scripts', 'start.mjs'), 'utf8'),
      'OLD_START',
      'real target file start.mjs must be restored even when obsolete symlink pointing to it was pruned first'
    );
    assert.equal(fs.lstatSync(obsoleteLinkPath).isSymbolicLink(), true);
    fs.unlinkSync(obsoleteLinkPath);
  }

  // Happy path swap succeeds and cleans backups
  replaceDistDirectoriesWithRollback(
    [
      { srcDir: srcServerDist, dstDir: liveServerDist, label: 'server/dist' },
      { srcDir: srcWebDist, dstDir: liveWebDist, label: 'web/dist' },
    ],
    {
      rootDir: fakeRoot,
      dataDir: path.join(fakeRoot, '.data'),
      dbPath: path.join(fakeRoot, '.data', 'workbench.db'),
    }
  );
  assert.equal(fs.readFileSync(path.join(liveServerDist, 'index.js'), 'utf8'), 'NEW_SERVER');
  assert.equal(fs.readFileSync(path.join(liveWebDist, 'index.html'), 'utf8'), 'NEW_WEB');

  // 4. runGitSyncChecked fails closed (ok=false) in a non-git directory instead of returning ''
  const nonGitDir = path.join(scratchRoot, 'non-git-check');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const statusCheck = runGitSyncChecked(['status', '--porcelain', '--untracked-files=no'], nonGitDir);
  assert.equal(statusCheck.ok, false);
  assert.ok(statusCheck.error || statusCheck.exitCode !== 0);
});
