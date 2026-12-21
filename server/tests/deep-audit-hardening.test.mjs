import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-deep-audit-'));
process.env.CODEUP_DATA_DIR = tmpDataDir;
delete process.env.CODEUP_DB_PATH;

const { UPLOADS_DIR, WORKTREES_DIR, ensureDataDirs } = await import('../dist/config.js');
ensureDataDirs();

const { buildCodexExecArgs } = await import('../dist/runners/codex.js');
const { sweepStaleRunnerTempFiles } = await import('../dist/runners/context-sync.js');
const { broadcastToRun, sanitizeRunForClient, subscribeRunStream } = await import(
  '../dist/runners/stream-hub.js'
);
const { removeFileWithRetry } = await import('../dist/runners/detect.js');
const {
  assertSafeAttachmentTargetUrl,
  clearYunxiaoCache,
  fetchSafeYunxiaoAttachment,
  isPrivateOrReservedIp,
} = await import('../dist/yunxiao/client.js');
const { streamResponseToFileWithCap } = await import('../dist/updater/service.js');
const { resolveAttachmentMeta } = await import('../dist/routes/uploads.js');
const { runsRouter } = await import('../dist/routes/runs.js');
const { settingsRouter } = await import('../dist/routes/settings.js');
const { yunxiaoRouter } = await import('../dist/routes/yunxiao.js');
const {
  countRunUserEvents,
  createRunRecord,
  getRunById,
  getSettings,
  saveSettings,
  upsertRepo,
  upsertTestEnvProfile,
  upsertYunxiaoProfile,
} = await import('../dist/db/index.js');
const {
  activeHandles,
  activeRepoCommonMerges,
  createPendingHandle,
  resolveGitCommonDirSync,
  SCRATCH_REPO_ID,
  steeredAbortHandles,
} = await import('../dist/runners/runtime-state.js');
const { enqueueQueuedFollowup, getRunQueue, reserveQueuedFollowup } = await import(
  '../dist/runners/queue-store.js'
);
const { abortAllActiveRuns, abortAndWaitRun, abortTaskRun, continueTaskRun, steerTaskRun } =
  await import('../dist/runners/manager.js');
const {
  cleanupWorktree,
  commitAndPushWorktree,
  getMergeArtifactsSummary,
  getRepoIdentityFingerprint,
  inspectGitRepo,
  matchesRepoIdentityFingerprint,
} = await import('../dist/git/service.js');
const {
  assertSourceShaNotQuarantined,
  assertWorktreeNotQuarantinedForDelivery,
  clearQuarantinedSourceBranchIfDifferent,
  MERGE_QUARANTINE_FILE,
  quarantineRebasedSourceOrFailClosed,
  quarantineSourceBranchUnverified,
  readMergeQuarantineStrict,
  recordQuarantinedSourceSha,
} = await import('../dist/git/merge-state.js');
const { assertNoPrivateArtifacts, stageProjectFiles } = await import(
  '../../scripts/package-files.mjs'
);

test.after(() => {
  try {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  } catch {
    // ignore Windows handle cleanup race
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

/**
 * Deterministic pre-spawn barrier for pending-handle tests:
 * starts a local mock Yunxiao server that holds `/workitems/:id` responses open until `release()`,
 * keeping `continueTaskRun` parked cleanly inside `fetchLatestYunxiaoWorkitemQuiet` (PendingRunGuard)
 * so tests never race with `launchRunnerProcess` / `ENOENT` on CI machines without AI CLIs installed.
 */
async function createPendingTurnBarrier() {
  const heldResponses = [];
  let onWorkitemReq = null;
  let reqCount = 0;

  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (url === '/oapi/v1/platform/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'u-barrier', name: 'Barrier Test' }));
      return;
    }
    if (url === '/oapi/v1/platform/organizations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'org-barrier', name: 'Barrier Org' }]));
      return;
    }
    if (url.includes('/workitems/') && !url.endsWith('/comments') && !url.endsWith('/attachments')) {
      reqCount++;
      heldResponses.push(res);
      if (onWorkitemReq) {
        const resolve = onWorkitemReq;
        onWorkitemReq = null;
        resolve();
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const prevSettings = getSettings();
  const profileId = `prof-barrier-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  upsertYunxiaoProfile({
    id: profileId,
    name: 'Barrier Test Profile',
    domain: `http://127.0.0.1:${port}`,
    token: 'barrier-test-token-value',
    org_id: 'org-barrier',
    project_id: '',
    sprint_id: '',
    created_at: Date.now(),
  });
  saveSettings({
    active_yunxiao_profile_id: profileId,
    yunxiao_use_mock: 'false',
  });
  clearYunxiaoCache();

  const releaseAll = () => {
    while (heldResponses.length > 0) {
      const res = heldResponses.shift();
      if (res && !res.writableEnded) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'released-by-barrier' }));
      }
    }
  };

  return {
    waitForParked: (expectedCount = 1) => {
      if (reqCount >= expectedCount) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`barrier timed out waiting for parked turn #${expectedCount}`)),
          3_000
        );
        const check = () => {
          if (reqCount >= expectedCount) {
            clearTimeout(timer);
            resolve();
          } else {
            onWorkitemReq = check;
          }
        };
        onWorkitemReq = check;
      });
    },
    release: releaseAll,
    close: async () => {
      releaseAll();
      saveSettings({
        active_yunxiao_profile_id: prevSettings.active_yunxiao_profile_id || '',
        yunxiao_use_mock: prevSettings.yunxiao_use_mock || '',
      });
      clearYunxiaoCache();
      await new Promise((r) => server.close(r));
    },
  };
}

test('sweepStaleRunnerTempFiles removes pi-prompt and codex-last temp files while preserving attachments and symlinks', () => {
  const assetsRoot = fs.mkdtempSync(path.join(tmpDataDir, 'assets-sweep-'));
  const runDir = path.join(assetsRoot, 'run-123');
  fs.mkdirSync(runDir, { recursive: true });

  const piPrompt = path.join(runDir, 'pi-prompt-1.md');
  const codexLast = path.join(runDir, 'codex-last-2-1700000000000.txt');
  const shot = path.join(runDir, 'shot.png');
  const doc = path.join(runDir, 'spec.md');
  const externalSecret = path.join(assetsRoot, 'outside.md');
  fs.writeFileSync(piPrompt, 'secret-prompt-body', 'utf8');
  fs.writeFileSync(codexLast, 'last-msg', 'utf8');
  fs.writeFileSync(shot, 'png-bytes', 'utf8');
  fs.writeFileSync(doc, 'keep-doc', 'utf8');
  fs.writeFileSync(externalSecret, 'outside-do-not-delete', 'utf8');

  const symlinkPrompt = path.join(runDir, 'pi-prompt-99.md');
  let createdSymlink = false;
  try {
    fs.symlinkSync(externalSecret, symlinkPrompt, 'file');
    createdSymlink = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks
  }

  const res = sweepStaleRunnerTempFiles(assetsRoot);
  assert.equal(res.removed, 2);
  assert.equal(fs.existsSync(piPrompt), false);
  assert.equal(fs.existsSync(codexLast), false);
  assert.equal(fs.existsSync(shot), true);
  assert.equal(fs.existsSync(doc), true);
  assert.equal(fs.existsSync(externalSecret), true);
  if (createdSymlink) {
    assert.equal(fs.lstatSync(symlinkPrompt).isSymbolicLink(), true);
  }
});

test('buildCodexExecArgs rejects TOML and CLI flag injection in model and effort', () => {
  const safeArgs = buildCodexExecArgs({
    mode: 'execute',
    permissionMode: 'workspace',
    worktreePath: tmpDataDir,
    lastMsgFile: path.join(tmpDataDir, 'out.txt'),
    model: 'gpt-5.4',
    effort: 'high',
  });
  assert.ok(safeArgs.includes('-m'));
  assert.ok(safeArgs.includes('model_reasoning_effort="high"'));

  assert.throws(
    () =>
      buildCodexExecArgs({
        mode: 'execute',
        permissionMode: 'workspace',
        worktreePath: tmpDataDir,
        lastMsgFile: path.join(tmpDataDir, 'out.txt'),
        effort: 'high"\napproval_policy="never',
      }),
    /非法字符/
  );
  assert.throws(
    () =>
      buildCodexExecArgs({
        mode: 'execute',
        permissionMode: 'workspace',
        worktreePath: tmpDataDir,
        lastMsgFile: path.join(tmpDataDir, 'out.txt'),
        model: '--dangerously-bypass-approvals-and-sandbox',
      }),
    /不能以 - 开头/
  );
});

test('Yunxiao attachment SSRF guard blocks private IPs, untrusted domains, and unsafe redirects', async () => {
  // Private / reserved IP classification
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.5',
    '192.168.1.9',
    '169.254.169.254',
    '0.0.0.0',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
  ]) {
    assert.equal(isPrivateOrReservedIp(ip), true, `expected private/reserved: ${ip}`);
  }
  assert.equal(isPrivateOrReservedIp('47.96.1.2'), false);
  assert.equal(isPrivateOrReservedIp('2400:3200::1'), false);

  const publicLookup = async () => [{ address: '47.96.1.2' }];
  const privateLookup = async () => [{ address: '169.254.169.254' }];

  // Allowed HTTPS Alibaba OSS URL with public IP
  const okUrl = await assertSafeAttachmentTargetUrl(
    'https://bucket.oss-cn-hangzhou.aliyuncs.com/file.png',
    'https://openapi-rdc.aliyuncs.com',
    publicLookup
  );
  assert.equal(okUrl.hostname, 'bucket.oss-cn-hangzhou.aliyuncs.com');

  // Allowed exact configured local mock origin (http://127.0.0.1:49999)
  const localOk = await assertSafeAttachmentTargetUrl(
    'http://127.0.0.1:49999/mock/file.png',
    'http://127.0.0.1:49999'
  );
  assert.equal(localOk.origin, 'http://127.0.0.1:49999');

  // Blocked external HTTP, non-allowlisted host, and DNS rebinding to metadata IP
  await assert.rejects(
    assertSafeAttachmentTargetUrl(
      'http://bucket.oss-cn-hangzhou.aliyuncs.com/file.png',
      'https://openapi-rdc.aliyuncs.com',
      publicLookup
    ),
    /仅允许 HTTPS/
  );
  await assert.rejects(
    assertSafeAttachmentTargetUrl(
      'https://evil.example.com/file.png',
      'https://openapi-rdc.aliyuncs.com',
      publicLookup
    ),
    /不在受信任白名单/
  );
  await assert.rejects(
    assertSafeAttachmentTargetUrl(
      'https://rebinding.aliyuncs.com/file.png',
      'https://openapi-rdc.aliyuncs.com',
      privateLookup
    ),
    /内网或保留地址/
  );

  // Manual redirect validation blocks hopping from allowed host to metadata IP
  const mockFetchRedirectToMetadata = async () =>
    new Response(null, {
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/' },
    });
  await assert.rejects(
    fetchSafeYunxiaoAttachment('https://oss.aliyuncs.com/start.png', {
      configuredDomain: 'https://openapi-rdc.aliyuncs.com',
      fetchImpl: mockFetchRedirectToMetadata,
      lookupImpl: publicLookup,
    }),
    /仅允许 HTTPS/
  );

  // Redirect loop exceeds maxRedirects
  const mockFetchLoop = async () =>
    new Response(null, {
      status: 302,
      headers: { location: 'https://oss.aliyuncs.com/loop.png' },
    });
  await assert.rejects(
    fetchSafeYunxiaoAttachment('https://oss.aliyuncs.com/start.png', {
      configuredDomain: 'https://openapi-rdc.aliyuncs.com',
      maxRedirects: 2,
      fetchImpl: mockFetchLoop,
      lookupImpl: publicLookup,
    }),
    /重定向次数过多/
  );
});

test('stream-hub handles SSE backpressure, sheds stream_delta under pressure, and evicts stalled clients', () => {
  class FakeSseRes extends EventEmitter {
    constructor(backpressured = false) {
      super();
      this.backpressured = backpressured;
      this.chunks = [];
      this.writableEnded = false;
      this.destroyed = false;
    }
    write(chunk) {
      this.chunks.push(chunk);
      return !this.backpressured;
    }
    end() {
      this.writableEnded = true;
      this.emit('close');
    }
  }

  // 1. Backpressured client buffers and flushes in order on drain; sheds stream_delta first
  const slowRes = new FakeSseRes(true);
  const unsub1 = subscribeRunStream('run-bp-1', slowRes, { maxQueueBytes: 4096, maxStallMs: 5000 });
  broadcastToRun('run-bp-1', 'event', { seq: 1 }); // written directly, returns false -> draining
  assert.equal(slowRes.chunks.length, 1);

  for (let i = 0; i < 10; i++) {
    broadcastToRun('run-bp-1', 'stream_delta', { text: 'x'.repeat(800), i });
  }
  broadcastToRun('run-bp-1', 'run_status', { status: 'waiting_review' });
  assert.equal(slowRes.writableEnded, false); // stream_delta shed, client not evicted!

  slowRes.backpressured = false;
  slowRes.emit('drain');
  assert.ok(slowRes.chunks.some((c) => c.includes('event: run_status')));
  unsub1();

  // 2. Client overflowing with non-sheddable authoritative events gets evicted cleanly
  const deadRes = new FakeSseRes(true);
  subscribeRunStream('run-bp-2', deadRes, { maxQueueBytes: 4096, maxStallMs: 5000 });
  broadcastToRun('run-bp-2', 'event', { seq: 1, pad: 'a'.repeat(100) });
  for (let i = 0; i < 10; i++) {
    broadcastToRun('run-bp-2', 'event', { seq: i + 2, pad: 'b'.repeat(1000) });
  }
  assert.equal(deadRes.writableEnded, true);
});

test('streamResponseToFileWithCap enforces streaming byte cap and expected size without buffering all in memory', async () => {
  const destOk = path.join(tmpDataDir, 'update-ok.zip');
  const streamOk = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new Uint8Array([1, 2, 3, 4]));
      ctrl.enqueue(new Uint8Array([5, 6, 7, 8]));
      ctrl.close();
    },
  });
  const written = await streamResponseToFileWithCap(new Response(streamOk), destOk, {
    maxBytes: 1024,
    expectedSizeBytes: 8,
  });
  assert.equal(written, 8);
  assert.equal(fs.statSync(destOk).size, 8);

  // Overflow without Content-Length must abort and remove partial file
  const destOver = path.join(tmpDataDir, 'update-over.zip');
  const streamOver = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new Uint8Array(60));
      ctrl.enqueue(new Uint8Array(60));
      ctrl.close();
    },
  });
  await assert.rejects(
    streamResponseToFileWithCap(new Response(streamOver), destOver, { maxBytes: 100 }),
    /超过上限/
  );
  assert.equal(fs.existsSync(destOver), false);

  // Expected size mismatch must fail and delete file
  const destMismatch = path.join(tmpDataDir, 'update-mismatch.zip');
  await assert.rejects(
    streamResponseToFileWithCap(new Response(new Uint8Array([1, 2, 3])), destMismatch, {
      maxBytes: 1024,
      expectedSizeBytes: 10,
    }),
    /大小与清单不一致/
  );
  assert.equal(fs.existsSync(destMismatch), false);
});

test('resolveAttachmentMeta rejects symlink raw or extracted files and allows regular uploads', () => {
  const okName = 'safe-doc-1.md';
  const okPath = path.join(UPLOADS_DIR, okName);
  fs.writeFileSync(okPath, '# Hello Attachment', 'utf8');
  const meta = resolveAttachmentMeta(okName);
  assert.ok(meta);
  assert.match(meta.extractedText, /Hello Attachment/);

  // Plant a symlink for raw attachment and verify rejection (when OS allows symlinks)
  const outsideFile = path.join(tmpDataDir, 'outside-secret.md');
  fs.writeFileSync(outsideFile, 'SECRET_OUTSIDE', 'utf8');
  const symName = 'symlink-doc-1.md';
  const symPath = path.join(UPLOADS_DIR, symName);
  try {
    fs.symlinkSync(outsideFile, symPath, 'file');
  } catch {
    return; // skip symlink sub-assertion on restricted Windows accounts
  }
  assert.equal(resolveAttachmentMeta(symName), null);

  // Regular raw file with symlinked .extracted.md must also be rejected
  const okName2 = 'safe-doc-2.md';
  const okPath2 = path.join(UPLOADS_DIR, okName2);
  fs.writeFileSync(okPath2, '# Doc 2', 'utf8');
  fs.symlinkSync(outsideFile, `${okPath2}.extracted.md`, 'file');
  assert.equal(resolveAttachmentMeta(okName2), null);
});

test('cleanupWorktree fails closed with repo_merge_active while common-dir merge lock is held', async () => {
  const repoDir = fs.mkdtempSync(path.join(tmpDataDir, 'cleanup-lock-repo-'));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'init\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);

  const wtPath = path.join(WORKTREES_DIR, `lock-wt-${Date.now()}`);
  git(repoDir, ['worktree', 'add', '-b', 'feat/lock-test', wtPath, 'main']);

  const commonKey = resolveGitCommonDirSync(repoDir);
  assert.ok(commonKey);
  activeRepoCommonMerges.add(commonKey);
  try {
    const res = await cleanupWorktree(repoDir, wtPath, 'feat/lock-test', false, {
      force: true,
      requireRegistry: false,
    });
    assert.equal(res.removed, false);
    assert.equal(res.reason, 'repo_merge_active');
    assert.equal(fs.existsSync(wtPath), true);
  } finally {
    activeRepoCommonMerges.delete(commonKey);
    git(repoDir, ['worktree', 'remove', '--force', wtPath]);
  }
});

test('quarantineRebasedSourceOrFailClosed locks repo in-memory and resets clean source worktree when disk write fails', async () => {
  const repoDir = fs.mkdtempSync(path.join(tmpDataDir, 'quarantine-fail-repo-'));
  git(repoDir, ['init', '-b', 'feat/q-test']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'v1\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'orig']);
  const origSha = git(repoDir, ['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'v2-tainted\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'tainted']);
  const taintedSha = git(repoDir, ['rev-parse', 'HEAD']);

  // Block disk writes to MERGE_QUARANTINE_FILE by creating a directory at that exact path
  fs.rmSync(MERGE_QUARANTINE_FILE, { recursive: true, force: true });
  fs.mkdirSync(MERGE_QUARANTINE_FILE, { recursive: true });

  const commonDir = resolveGitCommonDirSync(repoDir);
  try {
    const qRes = await quarantineRebasedSourceOrFailClosed({
      sourceWtPath: repoDir,
      entry: {
        repoCommonDir: commonDir,
        sourceBranch: 'feat/q-test',
        taintedSha,
        origSha,
        baselineSha: origSha,
        reason: 'unit-test forced write failure',
        quarantinedAt: Date.now(),
      },
    });
    assert.equal(qRes.persisted, false);
    assert.equal(qRes.resetRestored, true);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), origSha);

    // Subsequent merge check MUST fail-closed with 409 even though disk persistence failed
    assert.throws(
      () => assertSourceShaNotQuarantined(commonDir, 'feat/q-test', origSha),
      (err) => err?.status === 409 && /当前进程已锁定/.test(err.message)
    );

    const summary = getMergeArtifactsSummary();
    assert.ok(summary.inMemoryQuarantinedCount >= 1);
    assert.ok(summary.writeFailedRepoCount >= 1);
    assert.ok(summary.warnings.length >= 1);
  } finally {
    fs.rmSync(MERGE_QUARANTINE_FILE, { recursive: true, force: true });
  }
});

test('package-files stages LICENSE and preview-04 and blocks leaked secrets or SQLite magic bytes', () => {
  const stageDir = fs.mkdtempSync(path.join(tmpDataDir, 'pkg-stage-'));
  stageProjectFiles(stageDir);
  assert.equal(fs.existsSync(path.join(stageDir, 'LICENSE')), true);
  assert.equal(
    fs.existsSync(path.join(stageDir, 'docs', 'assets', 'preview-04-settings-dark.png')),
    true
  );
  assert.doesNotThrow(() => assertNoPrivateArtifacts(stageDir));

  // Inject GitHub PAT
  const secretFile = path.join(stageDir, 'leaked.txt');
  fs.writeFileSync(secretFile, `token=ghp_${'A1b2C3d4E5'.repeat(4)}\n`, 'utf8');
  assert.throws(() => assertNoPrivateArtifacts(stageDir), /GitHub Token/);
  fs.unlinkSync(secretFile);

  // Inject Yunxiao token
  fs.writeFileSync(secretFile, `pt-${'x9Y8z7W6'.repeat(4)}\n`, 'utf8');
  assert.throws(() => assertNoPrivateArtifacts(stageDir), /云效个人 Token/);
  fs.unlinkSync(secretFile);

  // Inject SQLite magic header disguised as .dat
  const dbFake = path.join(stageDir, 'sneaky.dat');
  fs.writeFileSync(dbFake, Buffer.from('SQLite format 3\0extra', 'ascii'));
  assert.throws(() => assertNoPrivateArtifacts(stageDir), /SQLite/);
  fs.unlinkSync(dbFake);
});

test('HTTP guards reject token patch on credentials test env and CLI-arg injection in workitem prefs', async () => {
  const envId = `env-cred-${Date.now()}`;
  upsertTestEnvProfile({
    id: envId,
    name: 'Cred Env',
    base_url: 'https://staging.example.com',
    browser_mode: 'fresh_headed',
    cdp_port: 9222,
    auth_type: 'credentials',
    storage_entries: '[]',
    login_url: 'https://staging.example.com/login',
    username: 'qa',
    password: 'secret',
    extra_notes: '',
    created_at: Date.now(),
    updated_at: Date.now(),
  });

  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRouter);
  app.use('/api/yunxiao', yunxiaoRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const tokenRes = await fetch(`${baseUrl}/api/settings/test-envs/${envId}/token`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'new-token' }),
    });
    assert.equal(tokenRes.status, 400);
    const tokenJson = await tokenRes.json();
    assert.match(tokenJson.error, /账号密码/);

    const prefBadRes = await fetch(`${baseUrl}/api/yunxiao/workitems/wi-test-1/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ effort: 'high"\napproval_policy="never' }),
    });
    assert.equal(prefBadRes.status, 400);

    const prefOkRes = await fetch(`${baseUrl}/api/yunxiao/workitems/wi-test-1/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4', effort: 'high', review_model: '', review_effort: '' }),
    });
    assert.equal(prefOkRes.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('R2 P1-01/02: unverified rebase quarantine blocks retries until restored to origSha, and commitAndPushWorktree blocks quarantined commits and descendants', async () => {
  const base = fs.mkdtempSync(path.join(tmpDataDir, 'r2-quarantine-delivery-'));
  const bareOrigin = path.join(base, 'origin.git');
  const repoDir = path.join(base, 'main');
  fs.mkdirSync(bareOrigin, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  git(bareOrigin, ['init', '--bare', '-b', 'main']);
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  git(repoDir, ['remote', 'add', 'origin', bareOrigin]);
  fs.writeFileSync(path.join(repoDir, 'base.txt'), 'init\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: init']);
  git(repoDir, ['push', '-u', 'origin', 'main']);

  git(repoDir, ['checkout', '-b', 'feat/r2-q']);
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'v1\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'feat: orig']);
  const origSha = git(repoDir, ['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'v2-tainted\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'feat: tainted']);
  const taintedSha = git(repoDir, ['rev-parse', 'HEAD']);

  const commonDir = resolveGitCommonDirSync(repoDir);

  // T01/T02: Wildcard unverified rebase quarantine blocks any non-origSha commit with 409,
  // preserves working tree untouched, and clears only once restored to origSha.
  const uRes = quarantineSourceBranchUnverified({
    repoCommonDir: commonDir,
    sourceBranch: 'feat/r2-q',
    origSha,
    baselineSha: origSha,
    reason: 'post-rebase rev-parse failed',
  });
  assert.equal(uRes.persisted, true);
  await assert.rejects(
    assertWorktreeNotQuarantinedForDelivery(repoDir, commonDir, 'feat/r2-q', taintedSha),
    (err) => err?.status === 409
  );
  // Restored back to origSha -> allowed and cleared
  await assert.doesNotReject(
    assertWorktreeNotQuarantinedForDelivery(repoDir, commonDir, 'feat/r2-q', origSha)
  );
  clearQuarantinedSourceBranchIfDifferent(commonDir, 'feat/r2-q', origSha);

  // T03: Concrete quarantined commit blocks BOTH direct push AND a new commit stacked on top of it
  const recRes = recordQuarantinedSourceSha({
    repoCommonDir: commonDir,
    sourceBranch: 'feat/r2-q',
    taintedSha,
    origSha,
    baselineSha: origSha,
    reason: 'tree mismatch',
    quarantinedAt: Date.now(),
  });
  assert.equal(recRes.ok, true);

  // Direct commitAndPushWorktree on clean tainted HEAD must reject 409 and NOT push remote branch
  await assert.rejects(
    commitAndPushWorktree(repoDir, 'feat/r2-q', 'feat: try push', true),
    (err) => err?.status === 409
  );
  const remoteBranchesAfter1 = git(bareOrigin, ['branch']);
  assert.equal(remoteBranchesAfter1.includes('feat/r2-q'), false);

  // Stacking an extra commit on top of taintedSha must STILL be blocked by ancestry check!
  fs.writeFileSync(path.join(repoDir, 'extra.txt'), 'bypass-attempt\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'feat: stacked on tainted']);
  await assert.rejects(
    commitAndPushWorktree(repoDir, 'feat/r2-q', 'feat: try bypass push', true),
    (err) => err?.status === 409
  );
  const remoteBranchesAfter2 = git(bareOrigin, ['branch']);
  assert.equal(remoteBranchesAfter2.includes('feat/r2-q'), false);
});

test('R2 P1-03: credentialed remote URL never leaks into inspectGitRepo, fingerprint, or REST/SSE run payloads while preserving legacy matching', async () => {
  const repoDir = fs.mkdtempSync(path.join(tmpDataDir, 'r2-cred-repo-'));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  git(repoDir, ['remote', 'add', 'origin', 'https://alice:SuperSecretPass123@example.com/TeamA/Repo.git']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hi\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);

  const insp = await inspectGitRepo(repoDir);
  assert.equal(insp.valid, true);
  assert.equal(insp.isGitRepo, true);
  assert.ok(!insp.remoteUrl.includes('SuperSecretPass123'));
  assert.ok(!insp.remoteUrl.includes('alice:'));

  const fp = await getRepoIdentityFingerprint(repoDir);
  assert.ok(fp.includes('|remote:'));
  assert.ok(!fp.includes('SuperSecretPass123'));
  assert.ok(!fp.includes('alice'));

  // Backwards compatibility: legacy pre-v0.5.3 fingerprint with raw lowercase origin URL still matches
  const commonDir = resolveGitCommonDirSync(repoDir);
  const rootSha = git(repoDir, ['rev-list', '--max-parents=0', 'HEAD']);
  const legacyFp = `${commonDir}|${rootSha}|https://alice:supersecretpass123@example.com/teama/repo.git`;
  assert.equal(await matchesRepoIdentityFingerprint(fp, repoDir), true);
  assert.equal(await matchesRepoIdentityFingerprint(legacyFp, repoDir), true);
  assert.equal(await matchesRepoIdentityFingerprint('bogus|fp', repoDir), false);

  // Even if a legacy DB row has raw credentials in repo_common_dir, REST & sanitizeRunForClient omit it
  const now = Date.now();
  const legacyRunId = `run-cred-${now}`;
  createRunRecord({
    id: legacyRunId,
    workitem_id: 'wi-cred-1',
    workitem_serial: 'CR-1',
    workitem_subject: 'Cred test',
    workitem_type: 'task',
    repo_id: 'repo-cred-1',
    runner: 'codex',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'feat/cr-1',
    base_branch: 'main',
    worktree_path: '',
    session_id: '',
    user_notes: '',
    synced_user_notes: '',
    synced_user_images: '[]',
    synced_user_attachments: '[]',
    synced_yunxiao_state: '',
    cross_state: '',
    repo_common_dir: legacyFp,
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
  });

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/runs/${legacyRunId}`);
    assert.equal(res.status, 200);
    const rawBody = await res.text();
    assert.ok(!rawBody.includes('supersecretpass123'));
    assert.ok(!rawBody.includes('repo_common_dir'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('R2 P1-04/05: monotonic abort reasons preserve steer/shutdown queue retry semantics and removeFileWithRetry handles late flush', async () => {
  // T05: steer abort keeps abortReason === 'steer' even if steeredAbortHandles entry is removed after wait timeout
  const pSteer = createPendingHandle('run-abort-steer');
  steeredAbortHandles.add(pSteer.handle);
  pSteer.handle.abort('steer');
  steeredAbortHandles.delete(pSteer.handle); // simulate steer timeout removing WeakSet marker
  assert.equal(pSteer.isAborted(), true);
  assert.equal(pSteer.getAbortReason(), 'steer');
  assert.equal(pSteer.getAbortReason() === 'manual', false);
  pSteer.finish();

  // T06: shutdown abort sets abortReason === 'shutdown' (not manual)
  const pShutdown = createPendingHandle('run-abort-shutdown');
  abortAllActiveRuns('shutdown');
  assert.equal(pShutdown.isAborted(), true);
  assert.equal(pShutdown.getAbortReason(), 'shutdown');
  assert.equal(pShutdown.getAbortReason() === 'manual', false);
  pShutdown.finish();

  // T07: manual abort sets abortReason === 'manual'
  const pManual = createPendingHandle('run-abort-manual');
  assert.equal(abortTaskRun('run-abort-manual'), true);
  assert.equal(pManual.isAborted(), true);
  assert.equal(pManual.getAbortReason(), 'manual');
  pManual.finish();

  // T08: Codex late-flush race: early abort cleanup before file exists must not prevent post-exit unlink
  const lateFile = path.join(tmpDataDir, `codex-last-1-${Date.now()}.txt`);
  assert.equal(removeFileWithRetry(lateFile, { scheduleRetries: false }), true); // ENOENT on early abort
  fs.writeFileSync(lateFile, 'late-flushed-codex-output', 'utf8'); // CLI writes during shutdown
  assert.equal(fs.existsSync(lateFile), true);
  assert.equal(removeFileWithRetry(lateFile, { scheduleRetries: true }), true); // unconditional close cleanup
  assert.equal(fs.existsSync(lateFile), false);
});

test('R3 P1-02: delivery quarantine guard fails closed on missing commonDir/HEAD and git merge-base errors (exit 128)', async () => {
  const base = fs.mkdtempSync(path.join(tmpDataDir, 'r3-failclosed-'));
  const bareOrigin = path.join(base, 'origin.git');
  const repoDir = path.join(base, 'main');
  fs.mkdirSync(bareOrigin, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  git(bareOrigin, ['init', '--bare', '-b', 'main']);
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  git(repoDir, ['remote', 'add', 'origin', bareOrigin]);
  fs.writeFileSync(path.join(repoDir, 'base.txt'), 'init\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: init']);
  git(repoDir, ['push', '-u', 'origin', 'main']);

  git(repoDir, ['checkout', '-b', 'feat/r3-fc']);
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'v1\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'feat: work']);
  const headSha = git(repoDir, ['rev-parse', 'HEAD']);
  const commonDir = resolveGitCommonDirSync(repoDir);

  // 1. Missing repoCommonDir or missing headSha (without allowUnborn) MUST fail closed with 409
  await assert.rejects(
    assertWorktreeNotQuarantinedForDelivery(repoDir, '', 'feat/r3-fc', headSha),
    (err) => err?.status === 409 && /common-dir/.test(err.message)
  );
  await assert.rejects(
    assertWorktreeNotQuarantinedForDelivery(repoDir, commonDir, 'feat/r3-fc', ''),
    (err) => err?.status === 409 && /SHA/.test(err.message)
  );
  await assert.doesNotReject(
    assertWorktreeNotQuarantinedForDelivery(repoDir, commonDir, 'feat/r3-fc', '', {
      allowUnborn: true,
    })
  );

  // 2. Unresolvable quarantined commit OID causes `git merge-base --is-ancestor` to exit 128:
  //    must fail closed with 409 and MUST NOT push to origin!
  const missingOid = 'deadbeef'.repeat(5);
  const rec = recordQuarantinedSourceSha({
    repoCommonDir: commonDir,
    sourceBranch: 'feat/r3-other',
    taintedSha: missingOid,
    origSha: headSha,
    baselineSha: headSha,
    reason: 'synthetic missing object to force exit 128',
    quarantinedAt: Date.now(),
  });
  assert.equal(rec.ok, true);

  await assert.rejects(
    assertWorktreeNotQuarantinedForDelivery(repoDir, commonDir, 'feat/r3-fc', headSha),
    (err) => err?.status === 409 && /无法核验当前提交/.test(err.message)
  );
  await assert.rejects(
    commitAndPushWorktree(repoDir, 'feat/r3-fc', 'feat: must be blocked on exit 128', true),
    (err) => err?.status === 409 && /无法核验当前提交/.test(err.message)
  );
  assert.equal(git(bareOrigin, ['branch']).includes('feat/r3-fc'), false);
});

test('R3 P1-04: pre-spawn steer timeout transitions DB out of running while preserving queued followup without duplicate user bubbles', async () => {
  const now = Date.now();
  const runId = `run-r3-steer-timeout-${now}`;
  const scratchDir = fs.mkdtempSync(path.join(tmpDataDir, 'r3-steer-scratch-'));
  const barrier = await createPendingTurnBarrier();

  createRunRecord({
    id: runId,
    workitem_id: `wi-r3-steer-${now}`,
    workitem_serial: 'LOCAL-R3',
    workitem_subject: 'Steer timeout recovery test',
    workitem_type: 'task',
    repo_id: SCRATCH_REPO_ID,
    runner: 'codex',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: '',
    base_branch: '',
    worktree_path: scratchDir,
    session_id: 'existing-session-id',
    user_notes: '',
    synced_user_notes: '',
    synced_user_images: '[]',
    synced_user_attachments: '[]',
    synced_yunxiao_state: '',
    cross_state: '',
    repo_common_dir: 'secret|https://user:secretpass@example.com/repo.git',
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
  });

  // Subscribe SSE client to verify run_status payload never leaks repo_common_dir
  const sseChunks = [];
  const fakeRes = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    write(chunk) {
      sseChunks.push(chunk);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
  });
  const unsub = subscribeRunStream(runId, fakeRes);

  try {
    const queuedItem = {
      id: `q-r3-${now}`,
      message: 'queued followup preserved after steer timeout',
      mode: 'execute',
      runner: 'codex',
      createdAt: now,
    };
    enqueueQueuedFollowup(runId, queuedItem);
    const finishQueueDispatch = reserveQueuedFollowup(runId, queuedItem.id);
    assert.ok(finishQueueDispatch);

    const started = await continueTaskRun({
      runId,
      message: queuedItem.message,
      mode: 'execute',
      runner: 'codex',
      fromQueue: true,
      finishQueueDispatch,
    });
    assert.equal(started.status, 'running');
    await barrier.waitForParked(1);

    // Simulate steerTaskRun aborting the parked pre-spawn pending handle and timing out
    const handle = activeHandles.get(runId);
    assert.ok(handle, 'expected pending handle to be active while parked at barrier');
    steeredAbortHandles.add(handle);
    handle.abort('steer');
    steeredAbortHandles.delete(handle); // simulates steerTaskRun 409 timeout cleanup
    barrier.release();

    const res = await handle.done;
    assert.equal(res.exitCode, 130);
    // Wait for async turn cleanup & turn.finally queue settlement to finish
    const deadline = Date.now() + 2_000;
    while ((activeHandles.has(runId) || getRunById(runId)?.status === 'running') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 20));

    // 1. No dangling active handle
    assert.equal(activeHandles.has(runId), false);
    // 2. DB MUST transition to 'aborted' (never stuck in 'running')
    const after = getRunById(runId);
    assert.equal(after?.status, 'aborted');
    assert.match(after?.error_message || '', /插队切换等待超时/);
    // 3. Queued item MUST remain in queue for retry (not discarded)
    const remainingQueue = getRunQueue(runId);
    assert.equal(remainingQueue.length, 1);
    assert.equal(remainingQueue[0]?.id, queuedItem.id);
    // 4. Zero duplicate user bubbles emitted since CLI never spawned
    assert.equal(countRunUserEvents(runId), 0);
    // 5. SSE run_status payloads never leak repo_common_dir
    const allSse = sseChunks.join('');
    assert.ok(allSse.includes('event: run_status'));
    assert.ok(!allSse.includes('repo_common_dir'));
    assert.ok(!allSse.includes('secretpass'));
  } finally {
    unsub();
    await barrier.close();
  }
});

test('R4-T01: real steerTaskRun reverse race (old pending exits first, common-repo merge lock holds until 409 timeout) recovers DB to aborted and preserves queue', async () => {
  const repoDir = fs.mkdtempSync(path.join(tmpDataDir, 'r4-steer-repo-'));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'init\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: init']);
  const commonKey = resolveGitCommonDirSync(repoDir);
  assert.ok(commonKey);

  const barrier = await createPendingTurnBarrier();
  const now = Date.now();
  const runId = `run-r4-steer-reverse-${now}`;
  createRunRecord({
    id: runId,
    workitem_id: `wi-r4-steer-${now}`,
    workitem_serial: 'LOCAL-R4-1',
    workitem_subject: 'Reverse steer timeout test',
    workitem_type: 'task',
    repo_id: '',
    runner: 'codex',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'plan',
    status: 'waiting_review',
    branch_name: 'main',
    base_branch: 'main',
    worktree_path: repoDir,
    session_id: 'existing-session-r4',
    user_notes: '',
    synced_user_notes: '',
    synced_user_images: '[]',
    synced_user_attachments: '[]',
    synced_yunxiao_state: '',
    cross_state: '',
    repo_common_dir: '',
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
  });

  try {
    const queuedItem = {
      id: `q-r4-rev-${now}`,
      message: 'queued followup must survive reverse steer timeout',
      mode: 'plan',
      runner: 'codex',
      createdAt: now,
    };
    enqueueQueuedFollowup(runId, queuedItem);
    const finishQueueDispatch = reserveQueuedFollowup(runId, queuedItem.id);

    const started = await continueTaskRun({
      runId,
      message: queuedItem.message,
      mode: 'plan',
      runner: 'codex',
      fromQueue: true,
      finishQueueDispatch,
    });
    assert.equal(started.status, 'running');
    await barrier.waitForParked(1);
    assert.equal(activeHandles.has(runId), true);

    // Simulate exact T2 -> T3 -> T7 reverse race:
    // steerTaskRun passes precheck, marks steeredAbortHandles & aborts the old pending handle,
    // and another worktree in the same common repo acquires the merge lock right as abort fires.
    // Releasing the barrier lets old pending exit FIRST (suppressed by steeredAbortHandles),
    // while activeRepoCommonMerges holds the lock until steerTaskRun times out!
    const origHandle = activeHandles.get(runId);
    assert.ok(origHandle);
    const origAbort = origHandle.abort;
    origHandle.abort = (reason) => {
      activeRepoCommonMerges.add(commonKey);
      barrier.release();
      return origAbort(reason);
    };
    try {
      await assert.rejects(
        steerTaskRun({
          runId,
          message: 'immediate steer during repo merge',
          mode: 'plan',
          runner: 'codex',
        }),
        (err) => err?.status === 409 && /仍在退出中/.test(err.message)
      );
    } finally {
      activeRepoCommonMerges.delete(commonKey);
    }

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activeHandles.has(runId), false);
    const after = getRunById(runId);
    assert.equal(after?.status, 'aborted');
    assert.match(after?.error_message || '', /插队切换等待超时/);
    const remainingQueue = getRunQueue(runId);
    assert.equal(remainingQueue.length, 1);
    assert.equal(remainingQueue[0]?.id, queuedItem.id);
    assert.equal(countRunUserEvents(runId), 0);
  } finally {
    await barrier.close();
  }
});

test('R4-T03 & R4-T04: DELETE /api/runs/:id dirty 409 and delayed delete-abort recovery never leave DB stuck in running', async () => {
  const repoDir = fs.mkdtempSync(path.join(tmpDataDir, 'r4-del-repo-'));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'init\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: init']);

  const barrier = await createPendingTurnBarrier();
  const now = Date.now();
  const repoId = `repo-r4-del-${now}`;
  upsertRepo({
    id: repoId,
    name: 'r4-del-repo',
    local_path: repoDir,
    is_git: true,
    base_branch: 'main',
    branch_prefix: 'feat/',
    check_command: '',
    codeup_repo_id: '',
    extra_rules: '',
    worktree_deps_mode: 'none',
    protected_branches: '',
    release_branches: '',
    created_at: now,
  });

  const runId = `r4del${now}`;
  const wtPath = path.join(WORKTREES_DIR, `dirty-${runId}`);
  git(repoDir, ['worktree', 'add', '-b', `feat/${runId}`, wtPath, 'main']);
  // Plant an uncommitted modification so non-force DELETE rejects with 409 WORKTREE_DIRTY
  fs.writeFileSync(path.join(wtPath, 'dirty-uncommitted.txt'), 'keep me\n', 'utf8');

  createRunRecord({
    id: runId,
    workitem_id: `wi-r4-del-${now}`,
    workitem_serial: 'LOCAL-R4-DEL',
    workitem_subject: 'Delete dirty pending test',
    workitem_type: 'task',
    repo_id: repoId,
    runner: 'codex',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'plan',
    status: 'waiting_review',
    branch_name: `feat/${runId}`,
    base_branch: 'main',
    worktree_path: wtPath,
    session_id: 'existing-session-del',
    user_notes: '',
    synced_user_notes: '',
    synced_user_images: '[]',
    synced_user_attachments: '[]',
    synced_yunxiao_state: '',
    cross_state: '',
    repo_common_dir: '',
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
  });

  // Start Express server BEFORE continueTaskRun so no setup latency occurs while pending is active
  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();

  try {
    const queuedItem = {
      id: `q-r4-del-${now}`,
      message: 'queued followup survives 409 dirty delete',
      mode: 'plan',
      runner: 'codex',
      createdAt: now,
    };
    enqueueQueuedFollowup(runId, queuedItem);
    const finishQueueDispatch = reserveQueuedFollowup(runId, queuedItem.id);

    await continueTaskRun({
      runId,
      message: queuedItem.message,
      mode: 'plan',
      runner: 'codex',
      fromQueue: true,
      finishQueueDispatch,
    });
    assert.equal(getRunById(runId)?.status, 'running');
    await barrier.waitForParked(1);

    // Release the parked Yunxiao request right when DELETE calls abort('delete')
    const delHandle = activeHandles.get(runId);
    assert.ok(delHandle);
    const origDelAbort = delHandle.abort;
    delHandle.abort = (reason) => {
      barrier.release();
      return origDelAbort(reason);
    };

    const delRes = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 409);
    const delJson = await delRes.json();
    assert.equal(delJson.code, 'WORKTREE_DIRTY');

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activeHandles.has(runId), false);
    const surviving = getRunById(runId);
    assert.ok(surviving, 'run record must be preserved on 409 WORKTREE_DIRTY');
    assert.equal(surviving.status, 'aborted');
    assert.match(surviving.error_message || '', /删除操作已中止/);
    assert.equal(getRunQueue(runId).length, 1);
    assert.equal(countRunUserEvents(runId), 0);

    // R4-T04: While parked at the barrier, abortAndWaitRun(..., 0, 'delete') deterministically times out
    // with exited === false; releasing the barrier afterwards MUST still clear activeHandles and set DB to 'aborted'.
    const runId2 = `r4deltimeout${now}`;
    createRunRecord({
      ...surviving,
      id: runId2,
      workitem_id: `wi-r4-del-timeout-${now}`,
      status: 'waiting_review',
      error_message: '',
    });
    await continueTaskRun({
      runId: runId2,
      message: 'delete timeout test',
      mode: 'plan',
      runner: 'codex',
    });
    await barrier.waitForParked(2);
    const stopRes = await abortAndWaitRun(runId2, 0, 'delete');
    assert.equal(stopRes.aborted, true);
    assert.equal(stopRes.exited, false);
    // Now allow the delayed pending turn to finish its async pre-spawn step
    barrier.release();
    const deadline = Date.now() + 2_000;
    while ((activeHandles.has(runId2) || getRunById(runId2)?.status === 'running') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(activeHandles.has(runId2), false);
    assert.equal(getRunById(runId2)?.status, 'aborted');
  } finally {
    await new Promise((r) => server.close(r));
    await barrier.close();
    git(repoDir, ['worktree', 'remove', '--force', wtPath]);
  }
});

test('R4-T05/T07/T08/T09: SHA-pinned push sets upstream, preserves diverged local merges, catches post-commit branch switch, supports real unborn repo, and rejects malformed quarantine JSON', async () => {
  const base = fs.mkdtempSync(path.join(tmpDataDir, 'r4-delivery-suite-'));
  const bareOrigin = path.join(base, 'origin.git');
  const repoA = path.join(base, 'repoA');
  const repoB = path.join(base, 'repoB');
  fs.mkdirSync(bareOrigin, { recursive: true });
  fs.mkdirSync(repoA, { recursive: true });

  git(bareOrigin, ['init', '--bare', '-b', 'main']);
  git(repoA, ['init', '-b', 'main']);
  git(repoA, ['config', 'user.email', 'test@example.com']);
  git(repoA, ['config', 'user.name', 'Test']);
  git(repoA, ['remote', 'add', 'origin', bareOrigin]);
  fs.writeFileSync(path.join(repoA, 'base.txt'), 'v1\n', 'utf8');
  git(repoA, ['add', '.']);
  git(repoA, ['commit', '-m', 'chore: init']);
  git(repoA, ['push', '-u', 'origin', 'main']);

  // R4-T05: Fresh branch push pins SHA refspec, preserves upstream tracking, and returns matching short hash
  git(repoA, ['checkout', '-b', 'feat/r4-pin']);
  fs.writeFileSync(path.join(repoA, 'pin.txt'), 'hello\n', 'utf8');
  const push1 = await commitAndPushWorktree(repoA, 'feat/r4-pin', 'feat: initial pin push', true);
  assert.equal(push1.committed, true);
  assert.equal(push1.pushed, true);
  assert.equal(push1.commitHash, git(repoA, ['rev-parse', '--short', 'HEAD']));
  assert.equal(
    git(repoA, ['rev-parse', '--abbrev-ref', 'feat/r4-pin@{upstream}']),
    'origin/feat/r4-pin'
  );
  assert.equal(
    git(bareOrigin, ['rev-parse', 'refs/heads/feat/r4-pin']),
    git(repoA, ['rev-parse', 'HEAD'])
  );

  // R4-T07: Diverged remote + local merge commit -> preserves local merge commit (uses merge, NOT rebase)
  git(base, ['clone', '-b', 'feat/r4-pin', bareOrigin, repoB]);
  git(repoB, ['config', 'user.email', 'test@example.com']);
  git(repoB, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoB, 'remote-only.txt'), 'from B\n', 'utf8');
  git(repoB, ['add', '.']);
  git(repoB, ['commit', '-m', 'feat: remote change from B']);
  git(repoB, ['push', 'origin', 'feat/r4-pin']);

  // In repoA, create a side branch + explicit --no-ff merge commit so localMergeCount > 0
  git(repoA, ['checkout', '-b', 'feat/r4-side']);
  fs.writeFileSync(path.join(repoA, 'side.txt'), 'side\n', 'utf8');
  git(repoA, ['add', '.']);
  git(repoA, ['commit', '-m', 'feat: side commit']);
  git(repoA, ['checkout', 'feat/r4-pin']);
  git(repoA, ['merge', '--no-ff', '-m', 'merge: side into pin', 'feat/r4-side']);
  const localMergeSha = git(repoA, ['rev-parse', 'HEAD']);

  const push2 = await commitAndPushWorktree(repoA, 'feat/r4-pin', 'feat: noop', true);
  assert.equal(push2.pushed, true);
  assert.match(push2.output, /已自动合并同步远程/);
  // Verify original local merge commit is still an ancestor (was NOT rewritten away by rebase!)
  git(repoA, ['merge-base', '--is-ancestor', localMergeSha, 'HEAD']);
  assert.equal(
    git(bareOrigin, ['rev-parse', 'refs/heads/feat/r4-pin']),
    git(repoA, ['rev-parse', 'HEAD'])
  );

  // R4-T05 (mutation catch): If a post-commit hook switches branches before push, pre-push guard rejects 409
  const hookPath = path.join(repoA, '.git', 'hooks', 'post-commit');
  fs.writeFileSync(hookPath, '#!/bin/sh\ngit checkout -q -b feat/r4-hijacked\n', {
    encoding: 'utf8',
    mode: 0o755,
  });
  fs.writeFileSync(path.join(repoA, 'hook-trigger.txt'), 'trigger\n', 'utf8');
  await assert.rejects(
    commitAndPushWorktree(repoA, 'feat/r4-pin', 'feat: commit with branch hijack hook', true),
    (err) => err?.status === 409 && /当前分支已变化/.test(err.message)
  );
  fs.unlinkSync(hookPath);
  assert.equal(git(bareOrigin, ['branch']).includes('feat/r4-hijacked'), false);

  // R4-T08: Real unborn zero-commit repo first commit works cleanly AND respects wildcard quarantine
  const unbornDir = path.join(base, 'unborn');
  fs.mkdirSync(unbornDir, { recursive: true });
  git(unbornDir, ['init', '-b', 'feat/unborn-init']);
  git(unbornDir, ['config', 'user.email', 'test@example.com']);
  git(unbornDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(unbornDir, 'first.txt'), 'first commit\n', 'utf8');
  const unbornRes = await commitAndPushWorktree(
    unbornDir,
    'feat/unborn-init',
    'feat: first commit on unborn repo',
    false
  );
  assert.equal(unbornRes.committed, true);
  assert.equal(unbornRes.pushed, false);
  assert.ok(unbornRes.commitHash.length >= 7);
  assert.equal(git(unbornDir, ['rev-list', '--count', 'HEAD']), '1');

  // R4-T09 + R5 P2-02/P2-03/P2-04:
  // 1) Malformed entry (missing fields OR empty origSha) in merge-quarantine.json fails closed
  const backupQuarantine = fs.existsSync(MERGE_QUARANTINE_FILE)
    ? fs.readFileSync(MERGE_QUARANTINE_FILE, 'utf8')
    : null;
  try {
    fs.writeFileSync(
      MERGE_QUARANTINE_FILE,
      JSON.stringify({ corruptKey: { repoCommonDir: '/tmp/fake-repo' } }),
      'utf8'
    );
    const strictRead = readMergeQuarantineStrict();
    assert.equal(strictRead.ok, false);
    assert.match(strictRead.error || '', /缺少必要字段/);
    const unbornCommon = resolveGitCommonDirSync(unbornDir);
    const unbornHead = git(unbornDir, ['rev-parse', 'HEAD']);
    await assert.rejects(
      assertWorktreeNotQuarantinedForDelivery(unbornDir, unbornCommon, 'feat/unborn-init', unbornHead),
      (err) => err?.status === 409 && /无法读取自动 rebase 隔离记录文件/.test(err.message)
    );

    // Empty origSha on wildcard entry must also fail closed
    fs.writeFileSync(
      MERGE_QUARANTINE_FILE,
      JSON.stringify({
        emptyOrigKey: {
          repoCommonDir: unbornCommon,
          sourceBranch: 'feat/unborn-init',
          taintedSha: '*',
          origSha: '   ',
          baselineSha: unbornHead,
          reason: 'corrupt empty origSha',
          quarantinedAt: Date.now(),
        },
      }),
      'utf8'
    );
    assert.equal(readMergeQuarantineStrict().ok, false);
  } finally {
    if (backupQuarantine !== null) {
      fs.writeFileSync(MERGE_QUARANTINE_FILE, backupQuarantine, 'utf8');
    } else {
      fs.rmSync(MERGE_QUARANTINE_FILE, { force: true });
    }
  }

  // 2) R5 P2-03: Commit hook stdout containing credentialed URL is redacted from delivery output
  const redactHookPath = path.join(unbornDir, '.git', 'hooks', 'post-commit');
  fs.writeFileSync(
    redactHookPath,
    '#!/bin/sh\necho "hook-log https://alice:HookSecret999@example.com/team/repo.git"\n',
    { encoding: 'utf8', mode: 0o755 }
  );
  fs.writeFileSync(path.join(unbornDir, 'second.txt'), 'second commit\n', 'utf8');
  const redactCommitRes = await commitAndPushWorktree(
    unbornDir,
    'feat/unborn-init',
    'feat: commit with secret hook stdout',
    false
  );
  fs.unlinkSync(redactHookPath);
  assert.equal(redactCommitRes.committed, true);
  assert.ok(!redactCommitRes.output.includes('HookSecret999'));

  // 3) R5 P2-04: Pre-push fetch failure against unreachable origin rejects 409 instead of blindly pushing
  git(unbornDir, ['remote', 'add', 'origin', path.join(base, 'nonexistent-remote.git')]);
  await assert.rejects(
    commitAndPushWorktree(unbornDir, 'feat/unborn-init', 'feat: noop', true),
    (err) => err?.status === 409 && /推送前拉取远程/.test(err.message)
  );
});
