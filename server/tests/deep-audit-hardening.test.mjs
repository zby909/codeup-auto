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
const {
  broadcastStreamDelta,
  broadcastToRun,
  closeAllSseStreams,
  sanitizeRunForClient,
  subscribeRunStream,
} = await import('../dist/runners/stream-hub.js');
const { createAgyStreamProcessor } = await import('../dist/runners/agy.js');
const { beginExternalWrite, getActiveWriteOperationCount } = await import(
  '../dist/runners/runtime-state.js'
);
const {
  getWorktreeRegistryEntry,
  hasLocalIgnoredChanges,
  recordWorktreeRegistryEntry,
  unlinkRecordedWorktreeNodeModules,
} = await import('../dist/git/worktree-registry.js');
const { removeFileWithRetry } = await import('../dist/runners/detect.js');
const {
  assertSafeAttachmentTargetUrl,
  clearYunxiaoCache,
  doesOriginMatchCodeupRepoTarget,
  fetchSafeYunxiaoAttachment,
  isPrivateOrReservedIp,
} = await import('../dist/yunxiao/client.js');
const {
  compareSemver,
  computePendingRetryAllowsUpdate,
  createLineBufferedLogSink,
  getUpdateJobState,
  getUpdaterChildEnv,
  httpGetText,
  isStrictPackageSemver,
  isUpdateInProgress,
  isValidSemver,
  finalizePendingUpdateMarker,
  parseStrictGithubRemoteRepo,
  readPendingUpdateMarker,
  reconcilePendingMarkerOnUpdateCheck,
  redactGithubToken,
  resolveCoherentUpdateTarget,
  startApplyUpdate,
  streamResponseToFileWithCap,
  validateUpdateApplyEligibility,
  verifyExtractedPackageVersion,
  verifyGitCommitPackageVersion,
  verifyGitOriginMatchesTargetRepo,
} = await import('../dist/updater/service.js');
const {
  findLinkedNodeModulesInWorktree,
  findReplacedHistoricalLinkedPaths,
  isolateWorktreeNodeModules,
  resolveSafeWorktreeCandidatePath,
} = await import('../dist/git/deps.js');
const { computeShouldAutoCompleteRun } = await import('../dist/runners/workspaces.js');
const { replaceRunWorkspaces } = await import('../dist/db/index.js');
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

    // R4-T04 + v0.6.4 pre-spawn abort improvement:
    // While parked at a slow Yunxiao HTTP barrier, `abortAndWaitRun(..., 200, 'delete')` now breaks out
    // immediately via `raceWithAbort` (`exited === true`) and transitions DB to 'aborted' without stalling!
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
    const stopRes = await abortAndWaitRun(runId2, 200, 'delete');
    assert.equal(stopRes.aborted, true);
    assert.equal(stopRes.exited, true, 'pre-spawn Yunxiao wait must abort promptly without timing out');
    assert.equal(activeHandles.has(runId2), false);
    assert.equal(getRunById(runId2)?.status, 'aborted');
    // Release the orphaned barrier request so server closes cleanly
    barrier.release();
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

test('v0.6.4 hardening: --directory ignored check skips node_modules & catches nested files, external write blocks update, stream_delta coalescing & closeAllSseStreams, agy flushOpenStreams', async () => {
  // 1) hasLocalIgnoredChanges with `--directory` skips node_modules and still detects nested ignored files
  const wtDir = fs.mkdtempSync(path.join(tmpDataDir, 'ign-dir-wt-'));
  git(wtDir, ['init', '-b', 'main']);
  git(wtDir, ['config', 'user.email', 'test@example.com']);
  git(wtDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(wtDir, '.gitignore'), 'node_modules/\nlocal/\n', 'utf8');
  git(wtDir, ['add', '.gitignore']);
  git(wtDir, ['commit', '-m', 'chore: init']);

  fs.mkdirSync(path.join(wtDir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
  fs.mkdirSync(path.join(wtDir, 'local'), { recursive: true });
  const baseLocal = path.join(wtDir, 'local', 'base.json');
  const baseBuf = Buffer.from('{"ok":true}');
  fs.writeFileSync(baseLocal, baseBuf);
  const { createHash } = await import('node:crypto');
  const baseSha = createHash('sha256').update(baseBuf).digest('hex');

  recordWorktreeRegistryEntry(wtDir, {
    runId: 'run-ign-test',
    repoCommonDir: resolveGitCommonDirSync(wtDir) || wtDir,
    linkedNodeModules: [],
    copiedIgnoredBaseline: { 'local/base.json': { size: baseBuf.length, sha256: baseSha } },
    createdAt: Date.now(),
  });
  assert.equal(
    await hasLocalIgnoredChanges(wtDir),
    false,
    'node_modules/ and unchanged baseline local/base.json must NOT trigger dirty ignored changes'
  );
  fs.writeFileSync(path.join(wtDir, 'local', 'only-here.json'), '{"new":1}', 'utf8');
  assert.equal(
    await hasLocalIgnoredChanges(wtDir),
    true,
    'new non-cache file inside collapsed ignored directory local/ MUST be detected'
  );

  // V064-03 + R2-07: Ordinary ignored FILE named `build` MUST NOT be skipped;
  // replaced historical `linkedNodeModules` path and prototype keys (`constructor`) MUST NOT bypass check!
  fs.unlinkSync(path.join(wtDir, 'local', 'only-here.json'));
  fs.writeFileSync(
    path.join(wtDir, '.gitignore'),
    'node_modules/\nlocal/\nbuild\nconstructor\n leading-space.txt\napps/web/node_modules\n',
    'utf8'
  );
  git(wtDir, ['add', '.gitignore']);
  git(wtDir, ['commit', '-m', 'chore: ignore build/constructor/space/linked files']);
  fs.writeFileSync(path.join(wtDir, 'build'), 'my custom local build script\n', 'utf8');
  assert.equal(
    await hasLocalIgnoredChanges(wtDir),
    true,
    'ordinary ignored file named `build` must NOT be mistaken for a skipped cache directory'
  );
  fs.unlinkSync(path.join(wtDir, 'build'));
  assert.equal(await hasLocalIgnoredChanges(wtDir), false);

  // R2-07a: prototype key filename `constructor` must NOT match inherited Object.prototype.constructor!
  fs.writeFileSync(path.join(wtDir, 'constructor'), 'not a baseline entry\n', 'utf8');
  assert.equal(
    await hasLocalIgnoredChanges(wtDir),
    true,
    'ignored file named `constructor` must NOT be bypassed via prototype lookup'
  );
  fs.unlinkSync(path.join(wtDir, 'constructor'));
  assert.equal(await hasLocalIgnoredChanges(wtDir), false);

  // R2-07b: leading space filename preserved without `.trim()` corruption
  fs.writeFileSync(path.join(wtDir, ' leading-space.txt'), 'keep me\n', 'utf8');
  assert.equal(
    await hasLocalIgnoredChanges(wtDir),
    true,
    'ignored file with leading space must NOT be corrupted by .trim()'
  );
  fs.unlinkSync(path.join(wtDir, ' leading-space.txt'));
  assert.equal(await hasLocalIgnoredChanges(wtDir), false);

  // R2-07c + R3-06: historical `linkedNodeModules` entry replaced on disk by an ordinary FILE
  // OR by an ordinary DIRECTORY containing local files MUST BOTH be detected (never skipped by SKIP_IGNORED_DIR_NAMES)!
  recordWorktreeRegistryEntry(wtDir, {
    runId: 'run-ign-test',
    repoCommonDir: resolveGitCommonDirSync(wtDir) || wtDir,
    linkedNodeModules: ['apps/web/node_modules'],
    copiedIgnoredBaseline: { 'local/base.json': { size: baseBuf.length, sha256: baseSha } },
    createdAt: Date.now(),
  });
  fs.mkdirSync(path.join(wtDir, 'apps', 'web'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, 'apps', 'web', 'node_modules'), 'now a real local file\n', 'utf8');
  assert.equal(
    await hasLocalIgnoredChanges(wtDir),
    true,
    'historical linkedNodeModules path replaced by an ordinary file MUST NOT be skipped'
  );
  fs.unlinkSync(path.join(wtDir, 'apps', 'web', 'node_modules'));
  assert.equal(await hasLocalIgnoredChanges(wtDir), false);

  fs.mkdirSync(path.join(wtDir, 'apps', 'web', 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(wtDir, 'apps', 'web', 'node_modules', 'local-secret.txt'),
    'do not lose local dir replacing linkedNodeModules\n',
    'utf8'
  );
  assert.equal(
    await hasLocalIgnoredChanges(wtDir),
    true,
    'R3-06: historical linkedNodeModules replaced by an ordinary directory MUST NOT be skipped by SKIP_IGNORED_DIR_NAMES'
  );
  fs.rmSync(path.join(wtDir, 'apps', 'web', 'node_modules'), { recursive: true, force: true });
  assert.equal(await hasLocalIgnoredChanges(wtDir), false);

  // R4-04 + R5-03 + R5-04:
  // 1) R5-04: Default install path (WITHOUT skipInstall) MUST abort BEFORE unlinking or running npm ci
  //    when any historical `linkedNodeModules` entry has been replaced by an ordinary dir/file!
  // 2) R4-04: `skipInstall: true` unlinks real symlinks while preserving replaced ordinary dir in registry.
  // 3) R5-03: Intermediate directory Junction (`apps/` -> external dir), Git timeout, and mid-await target
  //    swap MUST ALL fail closed without unlinking outside or ordinary files!
  const isoMainRepo = fs.mkdtempSync(path.join(tmpDataDir, 'iso-main-'));
  const isoExternalApps = fs.mkdtempSync(path.join(tmpDataDir, 'iso-ext-apps-'));
  fs.mkdirSync(path.join(isoMainRepo, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(isoMainRepo, 'node_modules', 'dep', 'index.js'), 'module.exports=1;', 'utf8');
  fs.mkdirSync(path.join(isoExternalApps, 'web'), { recursive: true });
  const extTargetSym = path.join(isoExternalApps, 'web', 'node_modules');
  fs.symlinkSync(
    path.join(isoMainRepo, 'node_modules'),
    extTargetSym,
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  const isoWt = path.join(WORKTREES_DIR, `iso-wt-${Date.now()}`);
  fs.mkdirSync(isoWt, { recursive: true });
  git(isoWt, ['init', '-b', 'feat/iso-r4']);
  git(isoWt, ['config', 'user.email', 'test@example.com']);
  git(isoWt, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(isoWt, '.gitignore'), 'node_modules/\napps/\npackages/\n', 'utf8');
  fs.writeFileSync(path.join(isoWt, 'package.json'), JSON.stringify({ name: 'iso-test', version: '1.0.0' }), 'utf8');
  fs.writeFileSync(path.join(isoWt, 'package-lock.json'), JSON.stringify({ name: 'iso-test', lockfileVersion: 3 }), 'utf8');
  git(isoWt, ['add', '.gitignore', 'package.json', 'package-lock.json']);
  git(isoWt, ['commit', '-m', 'chore: init iso']);
  fs.symlinkSync(
    path.join(isoMainRepo, 'node_modules'),
    path.join(isoWt, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  // R5-03a: `apps` is an intermediate Junction pointing outside the worktree!
  fs.symlinkSync(
    isoExternalApps,
    path.join(isoWt, 'apps'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  // Replaced ordinary directory under real `packages/ui/node_modules`
  fs.mkdirSync(path.join(isoWt, 'packages', 'ui', 'node_modules'), { recursive: true });
  const preciousLocalFile = path.join(isoWt, 'packages', 'ui', 'node_modules', 'user-local.txt');
  fs.writeFileSync(preciousLocalFile, 'must remain protected after isolate', 'utf8');
  recordWorktreeRegistryEntry(isoWt, {
    runId: 'run-iso-r4',
    repoCommonDir: resolveGitCommonDirSync(isoWt) || isoWt,
    linkedNodeModules: ['node_modules', 'apps/web/node_modules', 'packages/ui/node_modules'],
    copiedIgnoredBaseline: {},
    createdAt: Date.now(),
  });

  // R5-03a assertion: findLinkedNodeModulesInWorktree MUST ignore candidate behind junctioned `apps/`
  assert.deepEqual(
    findLinkedNodeModulesInWorktree(isoWt),
    ['node_modules'],
    'R5-03: intermediate directory Junction must block candidate collection outside worktree'
  );
  assert.deepEqual(
    findReplacedHistoricalLinkedPaths(isoWt),
    ['packages/ui/node_modules'],
    'R5-04: findReplacedHistoricalLinkedPaths detects replaced ordinary dir'
  );

  // R5-04 assertion: Default install path (WITHOUT skipInstall) MUST abort BEFORE unlinking or running npm ci!
  await assert.rejects(
    isolateWorktreeNodeModules(isoWt, isoMainRepo),
    /安全拦截.*历史挂载目录已被替换为普通本地目录或文件/
  );
  assert.equal(fs.lstatSync(path.join(isoWt, 'node_modules')).isSymbolicLink(), true, 'root symlink untouched on preflight block');
  assert.equal(fs.existsSync(preciousLocalFile), true, 'replaced dir local file untouched on preflight block');

  // R5-03b assertion: Git execution timeout MUST fail closed without unlinking `node_modules`!
  await assert.rejects(
    isolateWorktreeNodeModules(isoWt, isoMainRepo, {
      skipInstall: true,
      runGitFn: async () => ({
        stdout: '',
        stderr: 'timed out',
        exitCode: -1,
        timedOut: true,
        executionError: 'timeout',
      }),
    }),
    /安全拦截.*Git 追踪状态异常/
  );
  assert.equal(fs.lstatSync(path.join(isoWt, 'node_modules')).isSymbolicLink(), true, 'R5-03: git timeout must NOT unlink symlink');

  // R5-03c assertion: Target swapped from symlink to ordinary file DURING `await runGitFn()` MUST NOT be unlinked!
  fs.mkdirSync(path.join(isoWt, 'web'), { recursive: true });
  const swapLinkPath = path.join(isoWt, 'web', 'node_modules');
  fs.symlinkSync(
    path.join(isoMainRepo, 'node_modules'),
    swapLinkPath,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  await isolateWorktreeNodeModules(isoWt, isoMainRepo, {
    skipInstall: true,
    runGitFn: async (_cwd, args) => {
      if (args.some((a) => a.includes('web/node_modules'))) {
        // Simulate target replaced by regular file mid-await
        fs.unlinkSync(swapLinkPath);
        fs.writeFileSync(swapLinkPath, 'swapped regular file', 'utf8');
      }
      return { stdout: '', stderr: 'not tracked', exitCode: 1 };
    },
  });
  assert.equal(
    fs.readFileSync(swapLinkPath, 'utf8'),
    'swapped regular file',
    'R5-03: file swapped in during await runGit MUST NOT be unlinked'
  );
  assert.equal(
    fs.lstatSync(extTargetSym).isSymbolicLink(),
    true,
    'R5-03: symlink behind intermediate junctioned apps/ MUST stay completely untouched'
  );
  assert.equal(
    await hasLocalIgnoredChanges(isoWt),
    true,
    'R4-04: replaced ordinary packages/ui/node_modules dir MUST remain protected after isolateWorktreeNodeModules'
  );
  // P2-23: resolveSafeWorktreeCandidatePath MUST reject raw absolute, UNC, drive-letter, and traversal inputs
  for (const badRel of [
    '/node_modules',
    '\\node_modules',
    '\\\\server\\share\\node_modules',
    'C:\\node_modules',
    'C:node_modules',
    '../node_modules',
    'a/../node_modules',
    '',
  ]) {
    assert.equal(
      resolveSafeWorktreeCandidatePath(isoWt, badRel),
      null,
      `P2-23: raw unsafe path (${JSON.stringify(badRel)}) must be rejected`
    );
  }

  // R6-01 (P1): Default install mode MUST abort with installCalls === 0 if a symlink is swapped to
  // an ordinary dir DURING `await runGitFn()` OR if an already-unlinked path reappears during a
  // second mountpoint's async Git check!
  const r601Wt = path.join(WORKTREES_DIR, `iso-r601-${Date.now()}`);
  fs.mkdirSync(r601Wt, { recursive: true });
  git(r601Wt, ['init', '-b', 'feat/iso-r601']);
  git(r601Wt, ['config', 'user.email', 'test@example.com']);
  git(r601Wt, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(r601Wt, '.gitignore'), 'node_modules/\nweb/node_modules/\n', 'utf8');
  fs.writeFileSync(path.join(r601Wt, 'package.json'), JSON.stringify({ name: 'r601-test', version: '1.0.0' }), 'utf8');
  fs.writeFileSync(path.join(r601Wt, 'package-lock.json'), JSON.stringify({ name: 'r601-test', lockfileVersion: 3 }), 'utf8');
  git(r601Wt, ['add', '.gitignore', 'package.json', 'package-lock.json']);
  git(r601Wt, ['commit', '-m', 'chore: init r601']);
  const r601RootNm = path.join(r601Wt, 'node_modules');
  fs.symlinkSync(
    path.join(isoMainRepo, 'node_modules'),
    r601RootNm,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  recordWorktreeRegistryEntry(r601Wt, {
    runId: 'run-r601',
    repoCommonDir: resolveGitCommonDirSync(r601Wt) || r601Wt,
    linkedNodeModules: ['node_modules'],
    copiedIgnoredBaseline: {},
    createdAt: Date.now(),
  });
  let r601InstallCalls = 0;
  const r601InstallSpy = async () => {
    r601InstallCalls += 1;
    return { packageManager: 'npm', command: 'npm ci', durationMs: 1, output: '' };
  };
  // Case A: root `node_modules` swapped to ordinary dir during `await runGitFn` in default install mode
  await assert.rejects(
    isolateWorktreeNodeModules(r601Wt, isoMainRepo, {
      installFn: r601InstallSpy,
      runGitFn: async () => {
        fs.unlinkSync(r601RootNm);
        fs.mkdirSync(r601RootNm, { recursive: true });
        fs.writeFileSync(path.join(r601RootNm, 'async-precious.txt'), 'KEEP_ASYNC', 'utf8');
        return { stdout: '', stderr: 'not tracked', exitCode: 1 };
      },
    }),
    /安全拦截.*异步检查期间检测到/
  );
  assert.equal(r601InstallCalls, 0, 'R6-01 Case A: installFn MUST NOT be called when async swap occurs');
  assert.equal(fs.readFileSync(path.join(r601RootNm, 'async-precious.txt'), 'utf8'), 'KEEP_ASYNC');
  assert.ok(
    getWorktreeRegistryEntry(r601Wt)?.linkedNodeModules.includes('node_modules'),
    'R6-01 Case A: historical record must remain intact after abort'
  );

  // Case B: Multi-mountpoint — root `node_modules` unlinks first, THEN during `web/node_modules` Git check
  // an external process re-creates `node_modules` as an ordinary dir! Final pre-install check MUST abort!
  fs.rmSync(r601RootNm, { recursive: true, force: true });
  fs.mkdirSync(path.join(r601Wt, 'web'), { recursive: true });
  const r601WebNm = path.join(r601Wt, 'web', 'node_modules');
  fs.symlinkSync(
    path.join(isoMainRepo, 'node_modules'),
    r601RootNm,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  fs.symlinkSync(
    path.join(isoMainRepo, 'node_modules'),
    r601WebNm,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  recordWorktreeRegistryEntry(r601Wt, {
    runId: 'run-r601-b',
    repoCommonDir: resolveGitCommonDirSync(r601Wt) || r601Wt,
    linkedNodeModules: ['node_modules', 'web/node_modules'],
    copiedIgnoredBaseline: {},
    createdAt: Date.now(),
  });
  await assert.rejects(
    isolateWorktreeNodeModules(r601Wt, isoMainRepo, {
      installFn: r601InstallSpy,
      runGitFn: async (_cwd, args) => {
        if (args.some((a) => a.includes('web/node_modules'))) {
          fs.mkdirSync(r601RootNm, { recursive: true });
          fs.writeFileSync(path.join(r601RootNm, 'recreated-precious.txt'), 'KEEP_RECREATED', 'utf8');
        }
        return { stdout: '', stderr: 'not tracked', exitCode: 1 };
      },
    }),
    /安全拦截.*安装前最终复验/
  );
  assert.equal(r601InstallCalls, 0, 'R6-01 Case B: installFn MUST NOT be called when unlinked path reappears');
  assert.equal(fs.readFileSync(path.join(r601RootNm, 'recreated-precious.txt'), 'utf8'), 'KEEP_RECREATED');
  assert.ok(
    getWorktreeRegistryEntry(r601Wt)?.linkedNodeModules.includes('node_modules'),
    'R6-01 Case B: re-created path MUST remain in registry for future protection'
  );
  fs.rmSync(r601Wt, { recursive: true, force: true });

  // R6-02 (P1): Shared cleanup helper `unlinkRecordedWorktreeNodeModules()` MUST reject intermediate
  // directory Junctions AND re-verify symlink type & target ownership AFTER `await runGitFn()`!
  const r602Main = fs.mkdtempSync(path.join(tmpDataDir, 'r602-main-'));
  const r602ExtApps = fs.mkdtempSync(path.join(tmpDataDir, 'r602-ext-apps-'));
  const r602Wt = path.join(WORKTREES_DIR, `r602-wt-${Date.now()}`);
  fs.mkdirSync(path.join(r602Main, 'apps', 'web', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(r602Main, 'web', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(r602ExtApps, 'web'), { recursive: true });
  const r602ExtSym = path.join(r602ExtApps, 'web', 'node_modules');
  fs.symlinkSync(
    path.join(r602Main, 'apps', 'web', 'node_modules'),
    r602ExtSym,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  fs.mkdirSync(path.join(r602Wt, 'web'), { recursive: true });
  // Intermediate Junction `apps/` pointing outside the worktree
  fs.symlinkSync(r602ExtApps, path.join(r602Wt, 'apps'), process.platform === 'win32' ? 'junction' : 'dir');
  // Legit symlink `web/node_modules` that will be swapped to a regular file DURING `await runGitFn`
  const r602WebNm = path.join(r602Wt, 'web', 'node_modules');
  fs.symlinkSync(
    path.join(r602Main, 'web', 'node_modules'),
    r602WebNm,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  await unlinkRecordedWorktreeNodeModules(
    r602Wt,
    ['apps/web/node_modules', 'web/node_modules'],
    r602Main,
    {
      runGitFn: async (_cwd, args) => {
        if (args.some((a) => a.includes('web/node_modules'))) {
          fs.unlinkSync(r602WebNm);
          fs.writeFileSync(r602WebNm, 'SWAPPED_CLEANUP_FILE', 'utf8');
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    }
  );
  assert.equal(
    fs.lstatSync(r602ExtSym).isSymbolicLink(),
    true,
    'R6-02: unlinkRecordedWorktreeNodeModules MUST NOT traverse intermediate Junction to unlink external symlink'
  );
  assert.equal(
    fs.readFileSync(r602WebNm, 'utf8'),
    'SWAPPED_CLEANUP_FILE',
    'R6-02: unlinkRecordedWorktreeNodeModules MUST NOT unlink regular file swapped in during await runGit'
  );
  try {
    fs.unlinkSync(path.join(r602Wt, 'apps'));
  } catch {
    // ignore
  }
  try {
    fs.unlinkSync(r602ExtSym);
  } catch {
    // ignore
  }
  fs.rmSync(r602Wt, { recursive: true, force: true });
  fs.rmSync(r602ExtApps, { recursive: true, force: true });
  fs.rmSync(r602Main, { recursive: true, force: true });

  try {
    fs.unlinkSync(path.join(isoWt, 'apps'));
  } catch {
    // ignore
  }
  try {
    fs.unlinkSync(extTargetSym);
  } catch {
    // ignore
  }
  fs.rmSync(isoWt, { recursive: true, force: true });
  fs.rmSync(isoExternalApps, { recursive: true, force: true });
  fs.rmSync(isoMainRepo, { recursive: true, force: true });

  // 2) beginExternalWrite increments activeWriteOps and blocks startApplyUpdate with 409
  const baseWriteOps = getActiveWriteOperationCount();
  const releaseExt = beginExternalWrite();
  assert.equal(getActiveWriteOperationCount(), baseWriteOps + 1);
  await assert.rejects(startApplyUpdate(), (err) => err?.status === 409);
  releaseExt();
  releaseExt(); // idempotent
  assert.equal(getActiveWriteOperationCount(), baseWriteOps);

  // 3) broadcastStreamDelta coalesces rapid chunks, delivers latest after cooldown, flushes done:true, and closeAllSseStreams ends responses
  class MiniSseRes extends EventEmitter {
    constructor() {
      super();
      this.chunks = [];
      this.writableEnded = false;
      this.destroyed = false;
    }
    write(chunk) {
      this.chunks.push(chunk);
      return true;
    }
    end() {
      this.writableEnded = true;
      this.emit('close');
    }
  }
  const sseRes = new MiniSseRes();
  subscribeRunStream('run-coalesce', sseRes);
  for (let i = 1; i <= 20; i++) {
    broadcastStreamDelta('run-coalesce', { stepKey: 's1', text: `chunk-${i}`, done: false });
  }
  assert.equal(sseRes.chunks.length, 1, 'leading delta sent immediately, subsequent burst coalesced');
  assert.ok(sseRes.chunks[0].includes('chunk-1'));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sseRes.chunks.length, 2, 'coalesced trailing delta delivered after cooldown');
  assert.ok(sseRes.chunks[1].includes('chunk-20'));
  broadcastStreamDelta('run-coalesce', { stepKey: 's1', text: '', done: true });
  assert.equal(sseRes.chunks.length, 3, 'done:true flushes immediately');
  assert.ok(sseRes.chunks[2].includes('"done":true'));
  closeAllSseStreams();
  assert.equal(sseRes.writableEnded, true, 'closeAllSseStreams ends active SSE responses cleanly');

  // 4) createAgyStreamProcessor.flushOpenStreams flushes unfinished streaming steps with done:true
  const agyDeltas = [];
  const proc = createAgyStreamProcessor({
    startedAt: Date.now(),
    concreteModel: 'test',
    effectiveEffort: 'low',
    onSessionId: () => {},
    onEvent: () => {},
    onStreamDelta: (d) => agyDeltas.push(d),
    onSummary: () => {},
  });
  proc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 3, step_type: 'agent_response', state: 'IN_PROGRESS', text_delta: 'partial' },
    })
  );
  proc.flushOpenStreams();
  assert.equal(agyDeltas.length, 2);
  assert.deepEqual(agyDeltas[1], { stepKey: 'agy-3', text: '', done: true });

  // 5) V064-04: Dual-workspace MR unverified (empty delivered_head_oid) blocks auto-complete even when B pushes;
  //    freshly live-verified MR (remoteVerified: true) succeeds even if local tracking ref lags!
  const mrRepoA = fs.mkdtempSync(path.join(tmpDataDir, 'mr-ws-a-'));
  const mrRepoB = fs.mkdtempSync(path.join(tmpDataDir, 'mr-ws-b-'));
  for (const dir of [mrRepoA, mrRepoB]) {
    git(dir, ['init', '-b', 'feat/mr-test']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(dir, 'file.txt'), 'v1\n', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'feat: initial']);
  }
  const headA = git(mrRepoA, ['rev-parse', 'HEAD']);
  const headB = git(mrRepoB, ['rev-parse', 'HEAD']);
  const mrRunId = `run-mr-verify-${Date.now()}`;
  const mrRun = createRunRecord({
    id: mrRunId,
    workitem_id: 'wi-mr-verify',
    workitem_serial: 'MR-1',
    workitem_subject: 'Dual workspace MR verification',
    workitem_type: 'Task',
    repo_id: 'repo-a',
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
    branch_name: 'feat/mr-test',
    base_branch: 'develop',
    worktree_path: mrRepoA,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: Date.now(),
    updated_at: Date.now(),
  });
  replaceRunWorkspaces(mrRunId, [
    {
      id: 'ws-a',
      run_id: mrRunId,
      repo_id: 'repo-a',
      repo_name: 'repo-a',
      source_path: mrRepoA,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: mrRepoA,
      branch_name: 'feat/mr-test',
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: 'https://codeup.example/mr/1',
      delivery_status: 'mr_created',
      delivered_head_oid: '', // unverified MR cleared stale delivered_head_oid!
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: 'ws-b',
      run_id: mrRunId,
      repo_id: 'repo-b',
      repo_name: 'repo-b',
      source_path: mrRepoB,
      is_git: true,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: mrRepoB,
      branch_name: 'feat/mr-test',
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pushed',
      delivered_head_oid: headB,
      sort_order: 1,
      created_at: Date.now(),
    },
  ]);
  assert.equal(
    await computeShouldAutoCompleteRun(mrRun, {
      workspaceId: 'ws-b',
      status: 'pushed',
      deliveredHeadOid: headB,
    }),
    false,
    'unverified MR on workspace A (empty delivered_head_oid) MUST block whole-run auto-complete when B pushes'
  );
  // Create a stale local tracking ref on A pointing to an older commit, then verify remoteVerified: true still completes
  fs.writeFileSync(path.join(mrRepoA, 'file.txt'), 'v2\n', 'utf8');
  git(mrRepoA, ['add', '.']);
  git(mrRepoA, ['commit', '-m', 'feat: second']);
  const headA2 = git(mrRepoA, ['rev-parse', 'HEAD']);
  git(mrRepoA, ['update-ref', 'refs/remotes/origin/feat/mr-test', headA]);
  assert.equal(
    await computeShouldAutoCompleteRun(mrRun, {
      workspaceId: 'ws-a',
      status: 'mr_created',
      deliveredHeadOid: headA2,
      remoteVerified: true,
    }),
    true,
    'freshly live-verified MR SHA matching HEAD must not be falsely blocked by stale local tracking ref'
  );

  // R2-05: Strict Codeup origin identity verification (host + full path; numeric IDs fail closed without URL proof)
  assert.equal(
    doesOriginMatchCodeupRepoTarget({
      originUrl: 'git@codeup.aliyun.com:org/repo-b.git',
      codeupRepoId: '123456',
    }),
    false,
    'numeric Codeup repo ID with NO trusted URL metadata MUST fail closed'
  );
  assert.equal(
    doesOriginMatchCodeupRepoTarget({
      originUrl: 'git@codeup.aliyun.com:org/repo-b.git',
      codeupRepoId: '123456',
      mrWebUrl: 'https://codeup.aliyun.com/org/repo-a/change/42',
    }),
    false,
    'numeric Codeup repo ID whose MR webUrl points to repo-a MUST reject local origin repo-b'
  );
  assert.equal(
    doesOriginMatchCodeupRepoTarget({
      originUrl: 'git@codeup.aliyun.com:org/repo-a.git',
      codeupRepoId: '123456',
      mrWebUrl: 'https://codeup.aliyun.com/org/repo-a/change/42',
    }),
    true,
    'numeric Codeup repo ID matching MR webUrl host + exact repoPath MUST verify cleanly'
  );
  assert.equal(
    doesOriginMatchCodeupRepoTarget({
      originUrl: 'https://github.com/team/project.git',
      codeupRepoId: 'team/project',
    }),
    false,
    'path-based Codeup repo ID MUST reject matching path on non-Codeup host (github.com)'
  );
  assert.equal(
    doesOriginMatchCodeupRepoTarget({
      originUrl: 'https://codeup.aliyun.com/other-org/team/project.git',
      codeupRepoId: 'team/project',
    }),
    false,
    'path-based Codeup repo ID MUST reject suffix-only path match under another org'
  );
  assert.equal(
    doesOriginMatchCodeupRepoTarget({
      originUrl: 'https://codeup.aliyun.com/org/team/project.git',
      codeupRepoId: 'org/team/project',
    }),
    true,
    'exact Codeup host + full path match MUST pass'
  );

  // 6) V064-05 + R2-02 + R2-03: Coherent atomic update target, strict SHA/version pairing & server apply admission
  const sha062 = '2'.repeat(40);
  const sha064 = '4'.repeat(40);
  const sha256Zip = 'a'.repeat(64);
  assert.throws(
    () =>
      resolveCoherentUpdateTarget({
        currentVersion: '0.6.3',
        rawBranchPkgVersion: '0.6.4',
        manifest: {
          version: '0.6.2',
          commitSha: sha062,
          assetName: 'codeup-auto-v0.6.2.zip',
          sha256: sha256Zip,
        },
        commitApiErrorMessage: 'HTTP 403 Forbidden',
      }),
    /为防止版本错配或降级已暂停更新/
  );
  // R2-03a: Even when manifestVer > currentVersion (0.6.1 -> 0.6.2), floating rawBranchPkgVersion (0.6.4) > manifestVer MUST halt
  assert.throws(
    () =>
      resolveCoherentUpdateTarget({
        currentVersion: '0.6.1',
        rawBranchPkgVersion: '0.6.4',
        manifest: {
          version: '0.6.2',
          commitSha: sha062,
          assetName: 'codeup-auto-v0.6.2.zip',
          sha256: sha256Zip,
        },
        commitApiErrorMessage: 'HTTP 403 Forbidden',
      }),
    /为防止版本错配或降级已暂停更新/
  );
  // R2-03b + R3-03: Invalid non-40-char commitApiSha MUST throw immediately EVEN WHEN a valid manifest exists!
  assert.throws(
    () =>
      resolveCoherentUpdateTarget({
        currentVersion: '0.6.3',
        commitApiSha: 'not-a-valid-40-char-sha',
        pinnedPkgVersion: '0.6.4',
        manifest: {
          version: '0.6.4',
          commitSha: sha064,
          assetName: 'codeup-auto-v0.6.4.zip',
          sha256: sha256Zip,
        },
      }),
    /提交 SHA 格式无效/
  );
  // R2-03c: Fixed commitApiSha when pinnedPkgVersion fails MUST NEVER fall back to floating rawBranchPkgVersion
  assert.throws(
    () =>
      resolveCoherentUpdateTarget({
        currentVersion: '0.6.3',
        commitApiSha: sha064,
        pinnedPkgVersion: '',
        rawBranchPkgVersion: '0.6.5',
        manifest: null,
      }),
    /为防止版本与提交错配已暂停更新/
  );
  // Without newer rawBranchPkgVersion, older manifest is flagged as downgrade and keeps its own version
  const olderTarget = resolveCoherentUpdateTarget({
    currentVersion: '0.6.3',
    manifest: {
      version: '0.6.2',
      commitSha: sha062,
      assetName: 'codeup-auto-v0.6.2.zip',
      sha256: sha256Zip,
    },
    commitApiErrorMessage: 'HTTP 403 Forbidden',
  });
  assert.equal(olderTarget.latestVersion, '0.6.2');
  assert.equal(olderTarget.isDowngradeTarget, true);
  // Missing SHA even when rawBranchPkgVersion exists MUST throw (never silently report up-to-date)
  assert.throws(
    () =>
      resolveCoherentUpdateTarget({
        currentVersion: '0.6.3',
        rawBranchPkgVersion: '0.6.4',
        manifest: null,
        commitApiErrorMessage: 'HTTP 403 rate limit exceeded',
      }),
    /匿名限流/
  );
  // Matching SHA + matching version enables prebuiltReady cleanly
  const coherent = resolveCoherentUpdateTarget({
    currentVersion: '0.6.3',
    lsRemoteSha: sha064,
    pinnedPkgVersion: '0.6.4',
    manifest: {
      version: '0.6.4',
      commitSha: sha064,
      assetName: 'codeup-auto-v0.6.4.zip',
      sha256: sha256Zip,
    },
  });
  assert.equal(coherent.latestCommit, sha064);
  assert.equal(coherent.latestVersion, '0.6.4');
  assert.equal(coherent.prebuiltReady, true);
  assert.equal(coherent.isDowngradeTarget, false);

  // R2-02: Server-side apply admission gate rejects downgrade targets, invalid SHAs, and no-op up-to-date targets
  const baseCheckObj = {
    configured: true,
    githubRepo: 'zby909/codeup-auto',
    branch: 'main',
    repoUrl: 'https://github.com/zby909/codeup-auto',
    releasesUrl: 'https://github.com/zby909/codeup-auto/releases',
    installMode: 'archive',
    canAutoRestart: true,
    prebuiltReady: true,
    prebuiltUrl: 'https://example.invalid/a.zip',
    prebuiltSha256: sha256Zip,
    prebuiltSizeBytes: 1024,
    currentVersion: '0.6.3',
    currentCommit: '3'.repeat(40),
    currentCommitShort: '3333333',
    latestVersion: '0.6.4',
    latestCommit: sha064,
    latestCommitShort: '4444444',
    latestCommitDate: '',
    latestCommitMessage: '',
    hasUpdate: true,
    isDowngradeTarget: false,
    aheadCount: 0,
    behindCount: 1,
    commits: [],
    checkedAt: Date.now(),
  };
  assert.doesNotThrow(() => validateUpdateApplyEligibility(baseCheckObj));
  assert.throws(
    () =>
      validateUpdateApplyEligibility({
        ...baseCheckObj,
        latestVersion: '0.6.2',
        latestCommit: sha062,
        isDowngradeTarget: true,
        hasUpdate: true, // even if forced by stale pending flag, MUST reject!
      }),
    (err) => err?.status === 409 && /拒绝执行降级更新/.test(err.message)
  );
  assert.throws(
    () =>
      validateUpdateApplyEligibility({
        ...baseCheckObj,
        hasUpdate: false,
      }),
    (err) => err?.status === 409 && /已是最新版本/.test(err.message)
  );
  assert.throws(
    () =>
      validateUpdateApplyEligibility({
        ...baseCheckObj,
        latestCommit: 'short',
      }),
    (err) => err?.status === 409 && /40 位目标提交 SHA/.test(err.message)
  );

  // R2-02b: verifyExtractedPackageVersion refuses downgrade and version mismatch before overwriting ROOT_DIR
  const fakeExtractDir = fs.mkdtempSync(path.join(tmpDataDir, 'extract-ver-'));
  fs.writeFileSync(path.join(fakeExtractDir, 'package.json'), JSON.stringify({ version: '0.6.2' }), 'utf8');
  assert.throws(
    () => verifyExtractedPackageVersion(fakeExtractDir, '0.6.4', '0.6.3'),
    /低于当前版本/
  );
  fs.writeFileSync(path.join(fakeExtractDir, 'package.json'), JSON.stringify({ version: '0.6.4' }), 'utf8');
  assert.throws(
    () => verifyExtractedPackageVersion(fakeExtractDir, '0.6.5', '0.6.3'),
    /与预期目标版本.*不一致/
  );
  assert.doesNotThrow(() => verifyExtractedPackageVersion(fakeExtractDir, '0.6.4', '0.6.3'));

  // R3-04: Strict pending marker parsing & retry eligibility (corrupted / missing / invalid / mismatched SHA never force same-version updates)
  const badPendingPath = path.join(tmpDataDir, 'corrupt-pending.json');
  fs.writeFileSync(badPendingPath, '{not valid json', 'utf8');
  assert.equal(readPendingUpdateMarker(badPendingPath), null, 'corrupted pending marker MUST return null');
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: {},
      currentVersion: '0.6.3',
      latestVersion: '0.6.3',
      latestCommit: sha064,
      isDowngradeTarget: false,
    }),
    false,
    'empty pending marker must NOT force same-version update'
  );
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: { targetCommit: 'invalid-sha' },
      currentVersion: '0.6.3',
      latestVersion: '0.6.3',
      latestCommit: sha064,
      isDowngradeTarget: false,
    }),
    false,
    'invalid targetCommit must NOT force same-version update'
  );
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: { targetCommit: sha062 },
      currentVersion: '0.6.3',
      latestVersion: '0.6.3',
      latestCommit: sha064,
      isDowngradeTarget: false,
    }),
    false,
    'mismatched targetCommit must NOT force same-version update'
  );
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: { targetCommit: sha064, targetVersion: '0.6.3' },
      currentVersion: '0.6.3',
      latestVersion: '0.6.3',
      latestCommit: sha064,
      isDowngradeTarget: false,
    }),
    true,
    'exact matching same-version pending commit recovery MUST be allowed'
  );
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: { status: 'completed', targetCommit: sha064, targetVersion: '0.6.3' },
      currentVersion: '0.6.3',
      latestVersion: '0.6.3',
      latestCommit: sha064,
      isDowngradeTarget: false,
    }),
    false,
    'completed update marker must NOT re-trigger same-version update'
  );

  // P2-01 & P2-02: finalizePendingUpdateMarker single-file bounded retry, completed fallback, warning logs, and opportunistic cleanup
  const markerRetryPath = path.join(tmpDataDir, 'pending-retry-ok.json');
  fs.writeFileSync(
    markerRetryPath,
    JSON.stringify({ status: 'pending', targetCommit: sha064, targetVersion: '0.6.4' }),
    'utf8'
  );
  let retryUnlinkCalls = 0;
  const retryRes = await finalizePendingUpdateMarker({
    markerPath: markerRetryPath,
    targetCommit: sha064,
    targetVersion: '0.6.4',
    installMode: 'git',
    maxAttempts: 4,
    retryDelayMs: 0,
    fsOps: {
      unlinkSync: (p) => {
        retryUnlinkCalls += 1;
        if (retryUnlinkCalls < 2) {
          const e = Object.assign(new Error('EBUSY locked'), { code: 'EBUSY' });
          throw e;
        }
        fs.unlinkSync(p);
      },
    },
  });
  assert.equal(retryRes.outcome, 'removed', 'transient EBUSY on attempt 1 should succeed on retry attempt 2');
  assert.equal(retryRes.attempts, 2);
  assert.equal(retryUnlinkCalls, 2);
  assert.equal(fs.existsSync(markerRetryPath), false);

  const markerFallbackPath = path.join(tmpDataDir, 'pending-fallback.json');
  fs.writeFileSync(
    markerFallbackPath,
    JSON.stringify({ status: 'pending', targetCommit: sha064, targetVersion: '0.6.4' }),
    'utf8'
  );
  const fallbackWarns = [];
  let fallbackUnlinkCalls = 0;
  const fallbackRes = await finalizePendingUpdateMarker({
    markerPath: markerFallbackPath,
    targetCommit: sha064,
    targetVersion: '0.6.4',
    installMode: 'git',
    maxAttempts: 3,
    retryDelayMs: 0,
    onWarn: (m) => fallbackWarns.push(m),
    fsOps: {
      unlinkSync: () => {
        fallbackUnlinkCalls += 1;
        throw Object.assign(new Error('EPERM persistent lock'), { code: 'EPERM' });
      },
    },
  });
  assert.equal(fallbackRes.outcome, 'marked_completed', 'persistent unlink failure must write completed fallback');
  assert.equal(fallbackRes.attempts, 3);
  assert.equal(fallbackUnlinkCalls, 3);
  assert.ok(fallbackWarns.some((w) => w.includes('清理更新事务标记文件失败')));
  const persistedCompleted = readPendingUpdateMarker(markerFallbackPath);
  assert.equal(persistedCompleted?.status, 'completed');
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: persistedCompleted,
      currentVersion: '0.6.4',
      latestVersion: '0.6.4',
      latestCommit: sha064,
      isDowngradeTarget: false,
    }),
    false,
    'fallback completed marker must block same-version repeat update'
  );
  // Subsequent update check cleans up residual completed marker and logs warnings on failure
  const checkWarnLogs = [];
  const checkFailRes = await reconcilePendingMarkerOnUpdateCheck({
    markerPath: markerFallbackPath,
    onWarn: (m) => checkWarnLogs.push(m),
    fsOps: {
      unlinkSync: () => {
        throw Object.assign(new Error('EPERM check cleanup locked'), { code: 'EPERM' });
      },
    },
  });
  assert.equal(checkFailRes.cleanupOutcome, 'failed');
  assert.ok(checkWarnLogs.some((w) => w.includes('清理已完成更新标记文件失败')));
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: checkFailRes.pendingMarker,
      currentVersion: '0.6.4',
      latestVersion: '0.6.4',
      latestCommit: sha064,
      isDowngradeTarget: false,
    }),
    false
  );
  const checkCleanupRes = await reconcilePendingMarkerOnUpdateCheck({
    markerPath: markerFallbackPath,
  });
  assert.equal(checkCleanupRes.cleanupOutcome, 'removed');
  assert.equal(fs.existsSync(markerFallbackPath), false);

  // Both unlink and fallback write failing must return failed + emit clear warning
  const markerBothFailPath = path.join(tmpDataDir, 'pending-both-fail.json');
  fs.writeFileSync(
    markerBothFailPath,
    JSON.stringify({ status: 'pending', targetCommit: sha064, targetVersion: '0.6.4' }),
    'utf8'
  );
  const bothFailWarns = [];
  const bothFailRes = await finalizePendingUpdateMarker({
    markerPath: markerBothFailPath,
    targetCommit: sha064,
    targetVersion: '0.6.4',
    installMode: 'git',
    maxAttempts: 2,
    retryDelayMs: 0,
    onWarn: (m) => bothFailWarns.push(m),
    fsOps: {
      unlinkSync: () => {
        throw Object.assign(new Error('EPERM unlink denied'), { code: 'EPERM' });
      },
      writeFileSync: () => {
        throw Object.assign(new Error('EACCES write denied'), { code: 'EACCES' });
      },
    },
  });
  assert.equal(bothFailRes.outcome, 'failed');
  assert.equal(bothFailRes.attempts, 2);
  assert.ok(bothFailWarns.some((w) => w.includes('无法清理或更新')));
  fs.rmSync(markerBothFailPath, { force: true });
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: { targetCommit: sha062, targetVersion: '0.6.2' },
      currentVersion: '0.6.3',
      latestVersion: '0.6.2',
      latestCommit: sha062,
      isDowngradeTarget: true,
    }),
    false,
    'downgrade target MUST NEVER be allowed by pending marker'
  );
  // P2-14: present targetVersion with wrong value, empty/blank string, or non-string MUST be rejected
  assert.equal(
    computePendingRetryAllowsUpdate({
      pendingMarker: { targetCommit: sha064, targetVersion: '0.6.9' },
      currentVersion: '0.6.3',
      latestVersion: '0.6.3',
      latestCommit: sha064,
      isDowngradeTarget: false,
    }),
    false,
    'mismatched targetVersion must be rejected'
  );
  for (const badVer of ['', '   ', 123, null]) {
    assert.equal(
      computePendingRetryAllowsUpdate({
        pendingMarker: { targetCommit: sha064, targetVersion: badVer },
        currentVersion: '0.6.3',
        latestVersion: '0.6.3',
        latestCommit: sha064,
        isDowngradeTarget: false,
      }),
      false,
      `present invalid targetVersion (${JSON.stringify(badVer)}) must be rejected`
    );
  }

  // R3-05 + R4-03 + P2-20: Exact raw-syntax GitHub origin parser & pre-merge Git commit verification
  assert.equal(parseStrictGithubRemoteRepo('zby909/codeup-auto'), '', 'bare shorthand rejected for git origin');
  assert.equal(parseStrictGithubRemoteRepo('http://github.com/zby909/codeup-auto.git'), '', 'HTTP rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com:443/zby909/codeup-auto.git'), '', 'explicit :443 port on HTTPS rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com:8443/zby909/codeup-auto.git'), '', 'non-standard HTTPS port rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://user@github.com/zby909/codeup-auto.git'), '', 'HTTPS userinfo rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com/zby909/codeup-auto.git?x=1'), '', 'query string rejected');
  assert.equal(parseStrictGithubRemoteRepo('ssh://other@github.com/zby909/codeup-auto.git'), '', 'non-git SSH user rejected');
  assert.equal(parseStrictGithubRemoteRepo('ssh://GIT@github.com/zby909/codeup-auto.git'), '', 'uppercase GIT SSH user rejected');
  assert.equal(parseStrictGithubRemoteRepo('ssh://git@github.com:2222/zby909/codeup-auto.git'), '', 'non-22 SSH port rejected');
  assert.equal(parseStrictGithubRemoteRepo('other@github.com:zby909/codeup-auto.git'), '', 'non-git SCP user rejected');
  assert.equal(parseStrictGithubRemoteRepo('GIT@github.com:zby909/codeup-auto.git'), '', 'uppercase GIT SCP user rejected');
  assert.equal(parseStrictGithubRemoteRepo('github.com:zby909/codeup-auto.git'), '', 'missing SCP user rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://evil-github.com/zby909/codeup-auto.git'), '', 'spoofed host rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://evil.com/github.com/zby909/codeup-auto.git'), '', 'path-embedded github.com rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com/zby909/codeup-auto/extra'), '', 'extra path segment rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com/./codeup-auto.git'), '', 'dot owner rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com/zby909/..'), '', 'dotdot repo rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com\\zby909\\codeup-auto.git'), '', 'backslash HTTPS rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com/zby909\\codeup-auto.git'), '', 'mixed backslash HTTPS rejected');
  assert.equal(parseStrictGithubRemoteRepo('git@github.com:zby909\\codeup-auto.git'), '', 'backslash SCP rejected');
  assert.equal(parseStrictGithubRemoteRepo('https://github.com/zby909/codeup-auto.git'), 'zby909/codeup-auto');
  assert.equal(parseStrictGithubRemoteRepo('ssh://git@github.com/zby909/codeup-auto.git'), 'zby909/codeup-auto');
  assert.equal(parseStrictGithubRemoteRepo('ssh://git@github.com:22/zby909/codeup-auto.git'), 'zby909/codeup-auto');
  assert.equal(parseStrictGithubRemoteRepo('git@github.com:zby909/codeup-auto.git'), 'zby909/codeup-auto');
  assert.throws(
    () => verifyGitOriginMatchesTargetRepo('https://evil-github.com/zby909/codeup-auto.git', 'zby909/codeup-auto'),
    /安全拦截/
  );
  assert.equal(
    verifyGitOriginMatchesTargetRepo('ssh://git@github.com/zby909/codeup-auto.git', 'zby909/codeup-auto'),
    'zby909/codeup-auto'
  );

  const preMergeRepo = fs.mkdtempSync(path.join(tmpDataDir, 'git-premerge-ver-'));
  git(preMergeRepo, ['init', '-b', 'main']);
  git(preMergeRepo, ['config', 'user.email', 'test@example.com']);
  git(preMergeRepo, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(preMergeRepo, 'package.json'), JSON.stringify({ version: '0.6.3' }), 'utf8');
  git(preMergeRepo, ['add', 'package.json']);
  git(preMergeRepo, ['commit', '-m', 'chore: v0.6.3']);
  const c1 = git(preMergeRepo, ['rev-parse', 'HEAD']);
  git(preMergeRepo, ['checkout', '-b', 'candidate']);
  fs.writeFileSync(path.join(preMergeRepo, 'package.json'), JSON.stringify({ version: '0.6.4' }), 'utf8');
  git(preMergeRepo, ['add', 'package.json']);
  git(preMergeRepo, ['commit', '-m', 'chore: v0.6.4']);
  const c2 = git(preMergeRepo, ['rev-parse', 'HEAD']);
  git(preMergeRepo, ['checkout', 'main']);
  assert.throws(
    () => verifyGitCommitPackageVersion(preMergeRepo, c2, '0.6.5', '0.6.3'),
    /与预期目标版本.*不一致/
  );
  assert.equal(git(preMergeRepo, ['rev-parse', 'HEAD']), c1, 'HEAD must stay completely untouched after pre-merge rejection');
  assert.doesNotThrow(() => verifyGitCommitPackageVersion(preMergeRepo, c2, '0.6.4', '0.6.3'));

  // P2-11 + P2-16 + P2-19: Strict package SemVer vs tag SemVer, +build metadata equality, and BigInt numeric pre-release
  assert.equal(isStrictPackageSemver('0.6.4'), true);
  assert.equal(isStrictPackageSemver('v0.6.4'), false, 'package.json strict SemVer rejects leading v');
  assert.equal(isStrictPackageSemver(' 0.6.4 '), false, 'package.json strict SemVer rejects surrounding whitespace');
  assert.equal(isValidSemver('v0.6.4'), true, 'tag-compatible SemVer accepts leading v');
  assert.equal(isValidSemver('0.6.4-beta.1+exp.sha.5114f85'), true);
  assert.equal(isValidSemver('0.6.4foo'), false, 'trailing garbage must be rejected');
  assert.equal(isValidSemver('0.6.4-01'), false, 'leading zero in numeric prerelease must be rejected');
  assert.ok(compareSemver('0.6.4-beta', '0.6.4') < 0, 'pre-release MUST sort below final release');
  assert.ok(compareSemver('0.6.4-alpha.2', '0.6.4-alpha.10') < 0, 'numeric pre-release identifiers compare numerically');
  assert.equal(compareSemver('0.6.4+build.1', '0.6.4+build.99'), 0, 'SemVer +build metadata MUST NOT affect precedence');
  assert.ok(
    compareSemver('0.6.4-9007199254740993', '0.6.4-9007199254740992') > 0,
    'BigInt prerelease identifiers beyond MAX_SAFE_INTEGER MUST compare accurately'
  );

  // R5-01 + P2-12 + P2-17: Deterministically inject failing checkFn (ZERO network / ZERO real ROOT_DIR side effects!)
  let injectedCheckCalls = 0;
  await assert.rejects(
    startApplyUpdate({
      checkFn: async () => {
        injectedCheckCalls += 1;
        throw new Error('simulated check boom');
      },
    }),
    /simulated check boom/
  );
  assert.equal(injectedCheckCalls, 1);
  const failedJobState = getUpdateJobState();
  assert.equal(
    failedJobState.phase,
    'failed',
    'P2-12: failed check inside startApplyUpdate() must transition phase to failed, never stuck in checking'
  );
  assert.ok(failedJobState.finishedAt !== null, 'finishedAt must be recorded on failed check');
  assert.equal(isUpdateInProgress(), false, 'update must NOT remain in progress after failed check');

  // 7) V064-06 + P2-09 + P2-10 + P2-15 + P2-18 + P2-24: GitHub token stripped case-insensitively from child env,
  //    split-chunk AND single-push >8KB exact cut-boundary redaction, in-process fetch first + injected curl fallback
  //    (ZERO real curl subprocess / ZERO network side effects!)
  const prevGhToken = process.env.GITHUB_TOKEN;
  const prevGhTokenAlt = process.env.GH_TOKEN;
  const prevFetch = globalThis.fetch;
  const fakeToken = ['ghp', 'UnitTestSuperSecretToken987654321'].join('_');
  process.env.GITHUB_TOKEN = fakeToken;
  process.env.GH_TOKEN = fakeToken;
  let seenFetchAuthHeader = '';
  let seenCurlToken = '';
  globalThis.fetch = async (_url, init) => {
    const hdrs = init?.headers;
    seenFetchAuthHeader =
      hdrs && typeof hdrs === 'object' && 'Authorization' in hdrs ? String(hdrs.Authorization) : '';
    throw new Error(`mock fetch boom Authorization: Bearer ${fakeToken}`);
  };
  try {
    // P2-09: updater child process env strips GITHUB_TOKEN & GH_TOKEN case-insensitively
    const childEnv = getUpdaterChildEnv({ ...process.env, Github_Token: fakeToken, Gh_Token: fakeToken });
    assert.equal(childEnv.GITHUB_TOKEN, undefined, 'GITHUB_TOKEN must be stripped from updater child env');
    assert.equal(childEnv.GH_TOKEN, undefined, 'GH_TOKEN must be stripped from updater child env');
    assert.equal(childEnv.Github_Token, undefined, 'mixed-case Github_Token must be stripped');
    assert.equal(childEnv.Gh_Token, undefined, 'mixed-case Gh_Token must be stripped');

    // P2-10 + P2-15 + P2-18: split-chunk token AND single-push >8192 line where actual `length - 512` lands DEAD-CENTER inside fakeToken!
    const mid = Math.floor(fakeToken.length / 2);
    const leftHalf = fakeToken.slice(0, mid);
    const rightHalf = fakeToken.slice(mid);
    const splitLines = [];
    const splitSink = createLineBufferedLogSink((line) => splitLines.push(line), redactGithubToken);
    splitSink.push(`prefix Authorization: Bearer ${leftHalf}`);
    splitSink.push(`${rightHalf} suffix\n`);
    splitSink.flush();
    assert.equal(splitLines.length, 1);
    assert.ok(!splitLines[0].includes(leftHalf) && !splitLines[0].includes(rightHalf));

    const longLead = 'x'.repeat(8192);
    const longTrail = 'y'.repeat(512 - mid);
    const combinedLong = `${longLead}${fakeToken}${longTrail}`;
    assert.ok(
      combinedLong.length > 8192 &&
        combinedLong.length - 512 > longLead.length &&
        combinedLong.length - 512 < longLead.length + fakeToken.length,
      'sanity: actual cut point (combinedLong.length - 512) MUST land strictly inside fakeToken'
    );
    const longLines = [];
    const longSink = createLineBufferedLogSink((line) => longLines.push(line), redactGithubToken);
    // Push full combinedLong in ONE call so the 8192 slice triggers directly with fakeToken straddling `length - 512`!
    longSink.push(combinedLong);
    longSink.flush();
    const joinedLong = longLines.join('');
    assert.ok(longLines.length >= 2, 'single-push >8192 line must trigger forced flush + trailing flush');
    assert.ok(joinedLong.includes('[REDACTED]'), 'redaction marker must appear in output');
    assert.ok(!joinedLong.includes(fakeToken), 'full token must NEVER appear');
    assert.ok(!joinedLong.includes(leftHalf), 'left half of token must NEVER survive >8KB slicing');
    assert.ok(!joinedLong.includes(rightHalf), 'right half of token must NEVER survive >8KB slicing');

    const redacted = redactGithubToken(
      `Command failed: curl -H "Authorization: Bearer ${fakeToken}" https://api.github.com/repos/x/y`
    );
    assert.ok(!redacted.includes(fakeToken), 'redactGithubToken must scrub token');
    // P2-24: inject deterministic curlTextFn so ZERO real curl process or network call occurs
    await assert.rejects(
      httpGetText('https://api.github.com/repos/zby909/codeup-auto/commits/main', 'application/vnd.github+json', {
        curlTextFn: async (_url, _accept, token) => {
          seenCurlToken = token;
          throw new Error(`mock curl boom Authorization: Bearer ${token}`);
        },
      }),
      (err) => {
        const msg = String(err?.message || err);
        return !msg.includes(fakeToken) && !msg.includes('UnitTestSuperSecretToken');
      }
    );
    assert.equal(
      seenFetchAuthHeader,
      `Bearer ${fakeToken}`,
      'isGithubApi must pass Authorization header to in-process fetch first'
    );
    assert.equal(seenCurlToken, fakeToken, 'injected curl fallback receives token when fetch fails');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevGhToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGhToken;
    if (prevGhTokenAlt === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGhTokenAlt;
  }
});
