import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-reviewer-verify-'));
process.env.CODEUP_DATA_DIR = tmpDataDir;
delete process.env.CODEUP_DB_PATH;

const { ensureDataDirs, normalizePathForCompare } = await import('../dist/config.js');
ensureDataDirs();

const {
  createRunRecord,
  getRunById,
  getSettings,
  getWorkitemPrefs,
  listRunEvents,
  listRunWorkspaces,
  recoverStaleRunningRuns,
  replaceRunWorkspaces,
  saveSettings,
  updateRunRecord,
  upsertRepo,
  upsertTestEnvProfile,
  upsertWorkitemPrefs,
  upsertYunxiaoProfile,
} = await import('../dist/db/index.js');
const { areAllSegmentsNonSymlinkDirs } = await import('../dist/run-assets.js');
const { clearYunxiaoCache, postWorkitemComment } = await import('../dist/yunxiao/client.js');
const { getWorktreeDiff } = await import('../dist/git/service.js');
saveSettings({ yunxiao_use_mock: true });
const {
  AGY_READONLY_MUTATING_CMD_REGEX,
  buildAgyExecArgs,
  buildAgyVerifySettings,
} = await import('../dist/runners/agy.js');
const { buildClaudeExecArgs } = await import('../dist/runners/claude.js');
const { buildCodexExecArgs } = await import('../dist/runners/codex.js');
const {
  buildPiExecArgs,
  computePiResumeToolModifiers,
  hasPiSessionTranscriptFile,
  inspectPiSessionTranscriptStatus,
} = await import('../dist/runners/pi.js');
const { buildCrossReverifyPrompt, buildCrossReviewPrompt } = await import(
  '../dist/runners/review.js'
);
const {
  clearCrossSessionSecretPools,
  getResumableCrossCheckpoint,
  interjectCrossReviewSession,
  isCrossReviewActive,
  resumeCrossReviewLoopSession,
  startCrossReviewLoopSession,
} = await import('../dist/runners/cross-review.js');
const {
  deriveCliWritableRootsWithScreenshots,
  ensureRunScreenshotsDir,
  launchRunnerProcess,
} = await import('../dist/runners/context-sync.js');
const { getRepoIdentityFingerprint } = await import('../dist/git/service.js');
const {
  snapshotContainerShell,
  snapshotReferenceRoots,
  verifyContainerShellUnchanged,
  verifyReferenceRootsUnchanged,
} = await import('../dist/runners/workspaces.js');
const { activeHandles, createPendingHandle } = await import('../dist/runners/runtime-state.js');
const { createRunSecretRedactor, collectTestEnvSecrets } = await import(
  '../dist/testing/service.js'
);
const { abortTaskRun, continueTaskRun, enqueueFollowup, recreateRunWorktree, steerTaskRun } =
  await import('../dist/runners/manager.js');
const { recordAndEmit } = await import('../dist/runners/stream-hub.js');
const { hasProtectedCrossCheckpoint } = await import('../dist/storage/service.js');
const { runsRouter } = await import('../dist/routes/runs.js');
const { yunxiaoRouter } = await import('../dist/routes/yunxiao.js');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-reviewer-verify-ws-'));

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

function createTempGitRepo(relOrAbsPath, branch = 'develop') {
  const dir = path.isAbsolute(relOrAbsPath)
    ? relOrAbsPath
    : path.join(scratchRoot, relOrAbsPath);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.vite/\nnode_modules/\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function registerRepo(id, name, localPath, opts = {}) {
  const rec = {
    id,
    name,
    local_path: localPath,
    is_git: opts.isGit !== false,
    base_branch: opts.isGit === false ? '' : opts.baseBranch || 'develop',
    branch_prefix: opts.isGit === false ? '' : 'ai/',
    check_command: '',
    codeup_repo_id: '',
    extra_rules: '',
    worktree_deps_mode: opts.isGit === false ? 'none' : 'auto',
    protected_branches: 'main,master',
    release_branches: '',
    created_at: Date.now(),
  };
  upsertRepo(rec);
  return rec;
}

function makeRun(id, repo, overrides = {}) {
  const now = Date.now();
  return createRunRecord({
    id,
    workitem_id: `wi-${id}`,
    workitem_serial: `FGWH-${id.slice(-3)}`,
    workitem_subject: `Reviewer verify test ${id}`,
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
    branch_name: 'develop',
    base_branch: 'develop',
    worktree_path: repo.local_path,
    workspace_root_path: '',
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

function extractFlagValues(args, flag) {
  const out = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag) out.push(args[i + 1]);
  }
  return out;
}

async function waitForRunIdle(runId, timeoutMs = 25000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (!activeHandles.has(runId) && !isCrossReviewActive(runId)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!activeHandles.has(runId) && !isCrossReviewActive(runId)) return;
  const evs = listRunEvents(runId).map((e) => `${e.kind}:${e.title}:${e.content.slice(0, 80)}`);
  throw new Error(`Timed out waiting for run ${runId} to become idle. Events: ${JSON.stringify(evs)}`);
}

async function startTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  app.use('/api/yunxiao', yunxiaoRouter);
  app.use((err, _req, res, _next) => {
    const status = err?.status && err.status >= 400 ? err.status : 500;
    res.status(status).json({ error: err?.message || String(err) });
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('all 4 runners enforce reviewVerify least-privilege args without parent assetsDir or full bypass (P1-01)', () => {
  const shotsDir = ensureRunScreenshotsDir('run-verify-args');
  const assetsDir = path.dirname(shotsDir);
  const imagesDir = path.join(assetsDir, 'images');
  fs.mkdirSync(imagesDir, { recursive: true });
  const fakeWt = path.join(scratchRoot, 'fake-wt-args');
  fs.mkdirSync(fakeWt, { recursive: true });

  // 1. agy: exact --add-dir set excludes parent assetsDir; allows only screenshotsDir (+ explicit readOnlyDirs)
  const agyVerifySettings = buildAgyVerifySettings();
  assert.ok(agyVerifySettings.permissions.allow.includes('read_file(*)'));
  assert.ok(agyVerifySettings.permissions.allow.includes('command(*)'));
  assert.ok(agyVerifySettings.permissions.allow.includes('mcp(*)'));
  assert.ok(agyVerifySettings.permissions.allow.includes('read_url(*)'));
  assert.ok(agyVerifySettings.permissions.allow.includes('execute_url(*)'));
  assert.ok(agyVerifySettings.permissions.deny.includes('write_file(*)'));
  assert.ok(
    agyVerifySettings.permissions.deny.includes(`command(regex:${AGY_READONLY_MUTATING_CMD_REGEX})`)
  );
  assert.ok(!agyVerifySettings.permissions.deny.includes('mcp(*)'));
  assert.ok(!agyVerifySettings.permissions.deny.includes('execute_url(*)'));

  const agyVerifyArgs = buildAgyExecArgs({
    mode: 'plan',
    permissionMode: 'readonly',
    reviewVerify: true,
    settingsPath: path.join(assetsDir, 'agy-verify-settings.json'),
    worktreePath: fakeWt,
    assetsDir,
    writableRoots: [shotsDir],
    readOnlyDirs: [imagesDir],
  });
  assert.equal(agyVerifyArgs[agyVerifyArgs.indexOf('--mode') + 1], 'plan');
  assert.ok(agyVerifyArgs.includes('--settings'));
  assert.ok(!agyVerifyArgs.includes('--dangerously-skip-permissions'));
  const agyAddDirs = extractFlagValues(agyVerifyArgs, '--add-dir').map(normalizePathForCompare);
  assert.deepEqual(
    agyAddDirs.sort(),
    [normalizePathForCompare(imagesDir), normalizePathForCompare(shotsDir)].sort(),
    'AGY verify --add-dir must NOT include parent assetsDir'
  );

  const agyVerifyNoAttachments = buildAgyExecArgs({
    mode: 'plan',
    permissionMode: 'readonly',
    reviewVerify: true,
    settingsPath: path.join(assetsDir, 'agy-verify-settings.json'),
    worktreePath: fakeWt,
    assetsDir,
    writableRoots: [shotsDir],
  });
  assert.deepEqual(
    extractFlagValues(agyVerifyNoAttachments, '--add-dir').map(normalizePathForCompare),
    [normalizePathForCompare(shotsDir)]
  );

  // 2. claude: exact --add-dir set excludes parent assetsDir
  const claudeVerifyArgs = buildClaudeExecArgs({
    mode: 'plan',
    permissionMode: 'full',
    reviewVerify: true,
    worktreePath: fakeWt,
    assetsDir,
    writableRoots: [shotsDir],
  });
  assert.equal(claudeVerifyArgs[claudeVerifyArgs.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(!claudeVerifyArgs.includes('--strict-mcp-config'));
  assert.ok(!claudeVerifyArgs.includes('--dangerously-skip-permissions'));
  const allowedVal = claudeVerifyArgs[claudeVerifyArgs.indexOf('--allowedTools') + 1] || '';
  const disallowedVal = claudeVerifyArgs[claudeVerifyArgs.indexOf('--disallowedTools') + 1] || '';
  assert.ok(
    allowedVal.includes('mcp__*') && allowedVal.includes('Bash') && allowedVal.includes('PowerShell')
  );
  assert.ok(
    disallowedVal.includes('Edit') &&
      disallowedVal.includes('Write') &&
      disallowedVal.includes('MultiEdit') &&
      disallowedVal.includes('NotebookEdit')
  );
  assert.deepEqual(
    extractFlagValues(claudeVerifyArgs, '--add-dir').map(normalizePathForCompare),
    [normalizePathForCompare(shotsDir)],
    'Claude verify --add-dir must include ONLY screenshotsDir when no attachments'
  );

  // 3. codex fresh & resume: exact external writable roots = [screenshotsDir] ONLY (NO parent assetsDir!)
  const codexVerifyFresh = buildCodexExecArgs({
    mode: 'plan',
    permissionMode: 'full',
    reviewVerify: true,
    worktreePath: fakeWt,
    writableRoots: [shotsDir],
    lastMsgFile: path.join(assetsDir, 'last.txt'),
    assetsDir,
  });
  assert.ok(codexVerifyFresh.includes('--approve-for-me'));
  assert.ok(codexVerifyFresh.includes('sandbox_workspace_write.network_access=true'));
  assert.ok(!codexVerifyFresh.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!codexVerifyFresh.includes('mcp_servers={}'));
  assert.ok(!codexVerifyFresh.includes('-s'));
  assert.deepEqual(
    extractFlagValues(codexVerifyFresh, '--add-dir').map(normalizePathForCompare),
    [normalizePathForCompare(shotsDir)],
    'Codex fresh verify --add-dir must NEVER grant parent assetsDir'
  );

  const codexVerifyResume = buildCodexExecArgs({
    mode: 'plan',
    permissionMode: 'full',
    reviewVerify: true,
    worktreePath: fakeWt,
    writableRoots: [shotsDir],
    lastMsgFile: path.join(assetsDir, 'last.txt'),
    assetsDir,
    resumeSessionId: 'thread-verify-1',
  });
  assert.ok(codexVerifyResume.includes('resume'));
  assert.ok(codexVerifyResume.includes('sandbox_mode="workspace-write"'));
  assert.ok(codexVerifyResume.includes('approval_policy="never"'));
  assert.ok(codexVerifyResume.includes('sandbox_workspace_write.network_access=true'));
  assert.ok(!codexVerifyResume.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!codexVerifyResume.includes('mcp_servers={}'));
  const writableRootsArg = codexVerifyResume.find((a) =>
    a.startsWith('sandbox_workspace_write.writable_roots=')
  );
  assert.ok(writableRootsArg);
  const parsedRoots = JSON.parse(
    writableRootsArg.slice('sandbox_workspace_write.writable_roots='.length)
  );
  assert.deepEqual(
    parsedRoots.map(normalizePathForCompare),
    [normalizePathForCompare(fakeWt), normalizePathForCompare(shotsDir)],
    'Codex resume verify writable_roots must equal exact [cwd, screenshotsDir]'
  );

  // 4. pi: --exclude-tools edit,write & resume restores bash/MCP without edit/write
  const fakeSessionsDir = path.join(scratchRoot, 'pi-sessions-verify');
  const fakePiAgentDir = path.join(scratchRoot, 'pi-agent-verify');
  fs.mkdirSync(fakeSessionsDir, { recursive: true });
  fs.mkdirSync(fakePiAgentDir, { recursive: true });
  fs.writeFileSync(
    path.join(fakePiAgentDir, 'settings.json'),
    JSON.stringify({ defaultTools: ['read', 'bash', 'edit', 'write'] }),
    'utf8'
  );
  const transcriptLines = [
    JSON.stringify({
      type: 'message',
      id: 'm1',
      parentId: null,
      message: {
        role: 'system',
        toolsAdded: ['read', 'bash', 'edit', 'write', 'mcp_chrome_navigate'],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      message: {
        role: 'system',
        toolsRemoved: ['bash', 'edit', 'write', 'mcp_chrome_navigate'],
        toolsAdded: ['grep', 'find', 'ls'],
      },
    }),
  ];
  fs.writeFileSync(
    path.join(fakeSessionsDir, '2026-12-24_codeup-rev-1.jsonl'),
    `${transcriptLines.join('\n')}\n`,
    'utf8'
  );

  const modifiers = computePiResumeToolModifiers({
    resumeSessionId: 'codeup-rev-1',
    isReadOnly: false,
    excludedTools: ['edit', 'write'],
    sessionsDir: fakeSessionsDir,
    piAgentDir: fakePiAgentDir,
  });
  assert.ok(modifiers.includes('+bash'));
  assert.ok(modifiers.includes('+mcp_chrome_navigate'));
  assert.ok(!modifiers.includes('+edit'));
  assert.ok(!modifiers.includes('+write'));

  const piVerifyRes = buildPiExecArgs({
    sessionId: 'codeup-rev-1',
    sessionDir: fakeSessionsDir,
    mode: 'plan',
    permissionMode: 'readonly',
    reviewVerify: true,
    resumeSessionId: 'codeup-rev-1',
    promptFile: path.join(assetsDir, 'p.md'),
    piAgentDir: fakePiAgentDir,
  });
  assert.ok(!piVerifyRes.args.includes('--no-mcp'));
  assert.equal(piVerifyRes.args[piVerifyRes.args.indexOf('--exclude-tools') + 1], 'edit,write');
  const piToolsArg = piVerifyRes.args[piVerifyRes.args.indexOf('--tools') + 1] || '';
  assert.ok(piToolsArg.includes('+bash') && piToolsArg.includes('+mcp_chrome_navigate'));
  assert.ok(!piToolsArg.includes('+edit') && !piToolsArg.includes('+write'));
});

test('review prompts inject testEnv & screenshotsDir only in verify mode and omit duplicates on resumed sessions', () => {
  const mockRun = {
    id: 'run-prompt-1',
    workitem_id: 'wi-prompt-1',
    workitem_serial: 'FGWH-999',
    workitem_subject: '登录页实测',
    workitem_type: '缺陷',
    repo_id: 'repo-1',
    runner: 'codex',
    model: 'gpt-5',
    effort: 'high',
    actual_model: 'gpt-5',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'ai/fgwh-999',
    base_branch: 'develop',
    worktree_path: '/tmp/wt',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  const mockDiff = {
    exists: true,
    branchName: 'ai/fgwh-999',
    hasUncommitted: true,
    commitCountAhead: 1,
    files: [{ path: 'src/login.tsx', status: 'M', additions: 5, deletions: 2 }],
    patch: 'diff --git a/src/login.tsx b/src/login.tsx\n+const ok = true;',
    statusText: ' M src/login.tsx',
  };
  const mockTestEnv = {
    id: 'env-1',
    name: 'UAT Staging',
    base_url: 'https://uat.example.com/app',
    browser_mode: 'cdp_reuse',
    cdp_port: 9222,
    auth_type: 'credentials',
    storage_entries: '[]',
    login_url: 'https://uat.example.com/login',
    username: 'qa-bot',
    password: 'SUPER_SECRET_PASSWORD_123',
    extra_notes: '优先检查弹窗交互',
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  const shotsDir = 'D:\\data\\run-assets\\run-prompt-1\\screenshots';

  const verifyPrompt = buildCrossReviewPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 1,
    autoFix: true,
    reviewExecutionMode: 'verify',
    testEnv: mockTestEnv,
    screenshotsDir: shotsDir,
  });
  assert.ok(verifyPrompt.includes('浏览器 / MCP'));
  assert.ok(verifyPrompt.includes('严禁修改任何业务源码'));
  assert.ok(verifyPrompt.includes('SUPER_SECRET_PASSWORD_123'));
  assert.ok(verifyPrompt.includes('D:/data/run-assets/run-prompt-1/screenshots'));

  const verifyRound1Resumed = buildCrossReviewPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 1,
    autoFix: true,
    reviewExecutionMode: 'verify',
    testEnv: mockTestEnv,
    screenshotsDir: shotsDir,
    hasExistingReviewerSession: true,
  });
  assert.ok(!verifyRound1Resumed.includes('SUPER_SECRET_PASSWORD_123'));

  const staticPrompt = buildCrossReviewPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 1,
    autoFix: true,
    reviewExecutionMode: 'static',
    testEnv: mockTestEnv,
    screenshotsDir: shotsDir,
  });
  assert.ok(staticPrompt.includes('严格只读模式'));
  assert.ok(!staticPrompt.includes('SUPER_SECRET_PASSWORD_123'));
  assert.ok(!staticPrompt.includes('UAT Staging'));
  assert.ok(!staticPrompt.includes('screenshots'));

  const reverifyFresh = buildCrossReverifyPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 2,
    coderReply: '已修复',
    isFinalCheck: false,
    reviewExecutionMode: 'verify',
    testEnv: mockTestEnv,
    screenshotsDir: shotsDir,
    hasExistingReviewerSession: false,
  });
  assert.ok(reverifyFresh.includes('UAT Staging'));
  assert.ok(reverifyFresh.includes('D:/data/run-assets/run-prompt-1/screenshots'));

  const reverifyResumed = buildCrossReverifyPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 2,
    coderReply: '已修复',
    isFinalCheck: false,
    reviewExecutionMode: 'verify',
    testEnv: mockTestEnv,
    screenshotsDir: shotsDir,
    hasExistingReviewerSession: true,
  });
  assert.ok(!reverifyResumed.includes('SUPER_SECRET_PASSWORD_123'));
  assert.ok(reverifyResumed.includes('D:/data/run-assets/run-prompt-1/screenshots'));
});

test('P0-02 & P1-02: legacy brief events NEVER escalate to Coder execute, and server restart during pending verify fails closed', async () => {
  const repoDir = createTempGitRepo('repo-checkpoint');
  const repo = registerRepo('repo-cp-1', 'repo-checkpoint', repoDir);

  // 1. Legacy run_events WITHOUT reviewExecutionMode & autoFix=false interrupted during coderBrief
  const legacyBriefRun = makeRun('run-legacy-brief', repo, {
    workitem_id: 'wi-legacy-brief',
    status: 'aborted',
  });
  recordAndEmit(legacyBriefRun.id, {
    kind: 'system',
    title: 'banner',
    content: 'banner',
    meta: {
      isCrossDialogue: true,
      isCrossBanner: true,
      crossSessionId: 'xr-brief01',
      reviewerRunner: 'pi',
      autoFix: false,
    },
  });
  recordAndEmit(legacyBriefRun.id, {
    kind: 'system',
    title: '[Coder · CODEX] started',
    content: 'started',
    meta: {
      isCrossDialogue: true,
      crossSessionId: 'xr-brief01',
      actor: 'coder',
      round: 1,
      phaseLabel: '整理审查上下文参考',
    },
  });
  const briefCp = getResumableCrossCheckpoint(legacyBriefRun);
  assert.ok(briefCp);
  assert.equal(briefCp.reviewExecutionMode, 'static', 'missing mode must fall back to static');
  assert.notEqual(briefCp.stage, 'coder', 'P0-02: brief interruption must NEVER reconstruct as writable coder stage');

  // 2. Corrupt/non-autoFix cross_state with stage='coder' is downgraded safely to 'reviewer'
  const badStageRun = makeRun('run-bad-stage', repo, {
    workitem_id: 'wi-bad-stage',
    status: 'aborted',
    cross_state: JSON.stringify({
      crossSessionId: 'xr-bad01',
      reviewerRunner: 'pi',
      reviewerModel: '',
      reviewerEffort: '',
      autoFix: false,
      maxFixRounds: 0,
      customPrompt: '',
      reviewerSessionId: '',
      pass: 1,
      stage: 'coder',
      lastReviewSummary: '',
      lastReviewerActualModel: 'PI',
      lastCoderReply: '',
      status: 'interrupted',
      updatedAt: Date.now(),
    }),
  });
  const badStageCp = getResumableCrossCheckpoint(badStageRun);
  assert.equal(badStageCp?.stage, 'reviewer', 'non-autoFix stage=coder must be downgraded');
  assert.equal(badStageCp?.reviewExecutionMode, 'static');

  // 3. P1-02: Server restart while Reviewer verify has `integrityStatus: 'pending'`
  //    -> recoverStaleRunningRuns marks status='failed' + integrityViolation and blocks resume with 409!
  const pendingCrashRun = makeRun('run-pending-crash', repo, {
    workitem_id: 'wi-pending-crash',
    status: 'running',
    cross_state: JSON.stringify({
      crossSessionId: 'xr-crash01',
      reviewerRunner: 'claude',
      reviewerModel: '',
      reviewerEffort: '',
      autoFix: true,
      maxFixRounds: 2,
      customPrompt: '',
      reviewExecutionMode: 'verify',
      integrityStatus: 'pending',
      reviewerSessionId: '',
      pass: 1,
      stage: 'reviewer',
      lastReviewSummary: '',
      lastReviewerActualModel: 'CLAUDE',
      lastCoderReply: '',
      status: 'running',
      updatedAt: Date.now(),
    }),
  });
  const recoveredCount = recoverStaleRunningRuns();
  assert.ok(recoveredCount >= 1);
  const afterCrash = getRunById(pendingCrashRun.id);
  assert.equal(afterCrash?.status, 'failed');
  const crashCp = getResumableCrossCheckpoint(afterCrash);
  assert.ok(crashCp?.integrityViolation, 'restart during pending verify must produce integrityViolation');
  assert.equal(hasProtectedCrossCheckpoint(afterCrash), true);
  await assert.rejects(
    () => resumeCrossReviewLoopSession(pendingCrashRun.id),
    (err) => err?.status === 409 && String(err?.message || '').includes('禁止直接断点续跑')
  );
  // P1-03: Generic steerTaskRun must ALSO reject with 409 and NOT clear cross_state!
  await assert.rejects(
    () =>
      steerTaskRun({
        runId: pendingCrashRun.id,
        message: 'try bypass steer',
        mode: 'execute',
      }),
    (err) => err?.status === 409
  );
  assert.ok(getRunById(pendingCrashRun.id)?.cross_state, 'failed steer must preserve violation cross_state');
});

test('P0-01 & P2-02: multi-worktree container inside outer .data/ repo catches 2nd repo mutation, same-commit branch switch, and stray root file', async () => {
  // Simulate outer project Git repo ignoring `.data/` (like codeup-auto itself!)
  const outerRepo = createTempGitRepo('outer-host-repo');
  fs.appendFileSync(path.join(outerRepo, '.gitignore'), '.data/\n', 'utf8');
  git(outerRepo, ['add', '.gitignore']);
  git(outerRepo, ['commit', '-m', 'ignore .data']);

  const containerDir = path.join(outerRepo, '.data', 'worktrees', 'multi-container-1');
  const childA = createTempGitRepo(path.join(containerDir, 'frontend'));
  const childB = createTempGitRepo(path.join(containerDir, 'backend'));

  // Simulate Coder's dirty work in both child repos BEFORE Reviewer runs
  const coderFileA = path.join(childA, 'index.ts');
  const coderFileB = path.join(childB, 'index.ts');
  fs.writeFileSync(coderFileA, 'export const v = 2; // frontend\n', 'utf8');
  fs.writeFileSync(coderFileB, 'export const v = 2; // backend\n', 'utf8');

  const repoA = registerRepo('repo-multi-a', 'frontend', childA);
  const repoB = registerRepo('repo-multi-b', 'backend', childB);
  const fpA = await getRepoIdentityFingerprint(childA);
  const fpB = await getRepoIdentityFingerprint(childB);
  const run = makeRun('run-multi-viol', repoA, {
    workitem_id: 'wi-multi-viol',
    worktree_path: childA,
    workspace_root_path: containerDir,
    branch_name: 'develop',
    base_branch: 'develop',
    repo_common_dir: fpA,
  });
  replaceRunWorkspaces(run.id, [
    {
      id: 'ws-multi-a',
      run_id: run.id,
      repo_id: repoA.id,
      repo_name: repoA.name,
      source_path: childA,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: childA,
      branch_name: 'develop',
      base_branch: 'develop',
      repo_common_dir: fpA,
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: 'ws-multi-b',
      run_id: run.id,
      repo_id: repoB.id,
      repo_name: repoB.name,
      source_path: childB,
      is_git: true,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: childB,
      branch_name: 'develop',
      base_branch: 'develop',
      repo_common_dir: fpB,
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 1,
      created_at: Date.now(),
    },
  ]);

  // 1. Live cross-review: Reviewer mutates childB and returns NEEDS_FIX -> MUST trigger integrityViolation and NEVER launch Coder!
  const launchedActors = [];
  await startCrossReviewLoopSession(
    {
      runId: run.id,
      reviewerRunner: 'pi',
      autoFix: true,
      maxFixRounds: 2,
      reviewExecutionMode: 'verify',
    },
    undefined,
    (_runner, execParams) => {
      launchedActors.push({ mode: execParams.mode, reviewVerify: execParams.reviewVerify });
      return {
        abort: () => {},
        done: (async () => {
          // Mutate 2nd repo inside container (ignored by outerRepo!)
          fs.writeFileSync(path.join(childB, 'sneaky.ts'), 'export const bad = 1;\n', 'utf8');
          const summary = '结论标记：NEEDS_FIX\n\n发现需要修复的问题';
          execParams.onSummary(summary);
          execParams.onEvent({ kind: 'message', title: 'Review', content: summary });
          return { exitCode: 0, summary };
        })(),
      };
    }
  );
  await waitForRunIdle(run.id);

  assert.equal(launchedActors.length, 1, 'Coder MUST NOT be launched after Reviewer mutated 2nd repo');
  assert.equal(launchedActors[0].reviewVerify, true);
  const runAfterViol = getRunById(run.id);
  assert.equal(runAfterViol?.status, 'failed');
  const cpAfterViol = getResumableCrossCheckpoint(runAfterViol);
  assert.ok(cpAfterViol?.integrityViolation?.includes('sneaky.ts'));
  assert.equal(
    fs.readFileSync(coderFileB, 'utf8'),
    'export const v = 2; // backend\n',
    'Coder uncommitted work MUST be preserved without git reset/clean'
  );
  // Clean up sneaky.ts manually for next sub-check
  fs.rmSync(path.join(childB, 'sneaky.ts'), { force: true });

  // 2. P2-02: Same-commit branch switch (`git checkout -b alt-same-sha`) MUST be detected by snapshot
  const beforeSwitch = await snapshotReferenceRoots([childA]);
  git(childA, ['checkout', '-b', 'alt-same-sha']);
  const afterSwitch = await verifyReferenceRootsUnchanged(beforeSwitch, {
    dirLabel: '受保护工作区/参考目录',
  });
  assert.equal(afterSwitch.length, 1);
  assert.equal(afterSwitch[0].severity, 'violation');
  assert.ok(afterSwitch[0].detail.includes('分支引用发生变更'));
  git(childA, ['checkout', 'develop']);
  git(childA, ['branch', '-D', 'alt-same-sha']);

  // 3. Container shell check catches stray file written directly in container root
  const beforeShell = snapshotContainerShell(containerDir, [childA, childB]);
  const strayFile = path.join(containerDir, 'stray-root.tmp');
  fs.writeFileSync(strayFile, 'stray\n', 'utf8');
  const shellViolation = verifyContainerShellUnchanged(beforeShell, [childA, childB]);
  assert.ok(shellViolation && shellViolation.severity === 'violation');
  assert.ok(shellViolation.detail.includes('stray-root.tmp'));
  fs.rmSync(strayFile, { force: true });
});

test('full cross-review lifecycle: PASS blocked on violation, violation beats abort & interject, steer 409, secret rotation redacted, and readonly direct conflict blocked', async () => {
  const repoDir = createTempGitRepo('repo-lifecycle');
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 10;\n', 'utf8');
  const repo = registerRepo('repo-lc-1', 'repo-lifecycle', repoDir);
  const lcFp = await getRepoIdentityFingerprint(repoDir);

  // Create test env with Token A
  const envNow = Date.now();
  upsertTestEnvProfile({
    id: 'env-rotate-1',
    name: 'Rotate Env',
    base_url: 'https://uat.example.com',
    browser_mode: 'cdp_reuse',
    cdp_port: 9222,
    auth_type: 'credentials',
    storage_entries: '[]',
    login_url: 'https://uat.example.com/login',
    username: 'tester',
    password: 'OLD_TOKEN_ALPHA_999',
    extra_notes: '',
    created_at: envNow,
    updated_at: envNow,
  });

  // Scenario A: REAL launchRunnerProcess redaction wrapper catches mid-turn rotation (OLD -> NEW),
  // redacts raw unredacted output + rejected Promise errors, and blocks PASS on violation!
  const runPassViol = makeRun('run-lc-pass', repo, {
    workitem_id: 'wi-lc-pass',
    test_env_id: 'env-rotate-1',
    repo_common_dir: lcFp,
  });
  await startCrossReviewLoopSession(
    {
      runId: runPassViol.id,
      reviewerRunner: 'pi',
      autoFix: true,
      reviewExecutionMode: 'verify',
    },
    undefined,
    (runner, execParams) =>
      launchRunnerProcess(runner, execParams, (_r, wrappedParams) => ({
        abort: () => {},
        done: (async () => {
          // Rotate DB secret MID-TURN while CLI is running!
          upsertTestEnvProfile({
            id: 'env-rotate-1',
            name: 'Rotate Env',
            base_url: 'https://uat.example.com',
            browser_mode: 'cdp_reuse',
            cdp_port: 9222,
            auth_type: 'credentials',
            storage_entries: '[]',
            login_url: 'https://uat.example.com/login',
            username: 'tester',
            password: 'NEW_TOKEN_BETA_888',
            extra_notes: '',
            created_at: envNow,
            updated_at: envNow + 5000,
          });
          // Emit RAW UNREDACTED text containing BOTH old and newly rotated tokens!
          const rawText = '结论标记：PASS\n\n看到 OLD_TOKEN_ALPHA_999 与 NEW_TOKEN_BETA_888';
          fs.writeFileSync(path.join(repoDir, 'mutated-on-pass.txt'), 'bad\n', 'utf8');
          wrappedParams.onSummary(rawText);
          wrappedParams.onEvent({ kind: 'message', title: 'Review', content: rawText });
          return { exitCode: 0, summary: rawText };
        })(),
      }))
  );
  await waitForRunIdle(runPassViol.id);
  const afterPassViol = getRunById(runPassViol.id);
  assert.equal(afterPassViol?.status, 'failed');
  assert.ok(getResumableCrossCheckpoint(afterPassViol)?.integrityViolation?.includes('mutated-on-pass.txt'));
  const passEvents = listRunEvents(runPassViol.id);
  const allPassText =
    passEvents.map((e) => `${e.title}\n${e.content}\n${e.meta}`).join('\n') +
    `\n${afterPassViol?.cross_state || ''}\n${afterPassViol?.error_message || ''}`;
  assert.ok(!allPassText.includes('OLD_TOKEN_ALPHA_999'), 'P1-04: old secret MUST be scrubbed by real redactor');
  assert.ok(!allPassText.includes('NEW_TOKEN_BETA_888'), 'P1-04: mid-turn rotated secret MUST be scrubbed by real redactor');
  assert.equal(
    passEvents.some((e) => e.kind === 'done' && e.meta.includes('"verdict":"PASS"')),
    false,
    'mutated Reviewer turn must NEVER emit PASS done event'
  );
  fs.rmSync(path.join(repoDir, 'mutated-on-pass.txt'), { force: true });

  // Scenario A2: REAL launchRunnerProcess redacts rejected handle.done Error AND still runs integrity check!
  const runRejectRedact = makeRun('run-lc-reject', repo, {
    workitem_id: 'wi-lc-reject',
    test_env_id: 'env-rotate-1',
    repo_common_dir: lcFp,
  });
  await startCrossReviewLoopSession(
    {
      runId: runRejectRedact.id,
      reviewerRunner: 'pi',
      autoFix: false,
      reviewExecutionMode: 'verify',
    },
    undefined,
    (runner, execParams) =>
      launchRunnerProcess(runner, execParams, () => ({
        abort: () => {},
        done: (async () => {
          fs.writeFileSync(path.join(repoDir, 'mutated-on-reject.txt'), 'oops\n', 'utf8');
          throw new Error('CLI crashed with NEW_TOKEN_BETA_888 exposed');
        })(),
      }))
  );
  await waitForRunIdle(runRejectRedact.id);
  const afterReject = getRunById(runRejectRedact.id);
  assert.equal(afterReject?.status, 'failed');
  assert.ok(
    getResumableCrossCheckpoint(afterReject)?.integrityViolation?.includes('mutated-on-reject.txt'),
    'P1-02: post-turn integrity check MUST still run on handle.done rejection'
  );
  const rejectBlob =
    listRunEvents(runRejectRedact.id)
      .map((e) => `${e.title}\n${e.content}`)
      .join('\n') + `\n${afterReject?.error_message || ''}\n${afterReject?.cross_state || ''}`;
  assert.ok(!rejectBlob.includes('NEW_TOKEN_BETA_888'), 'P1-04: rejected error must be redacted');
  fs.rmSync(path.join(repoDir, 'mutated-on-reject.txt'), { force: true });

  // Scenario A3: Pause/abort -> rotate key -> resume same reviewerSessionId still redacts pre-pause secret!
  const runResumeRotate = makeRun('run-lc-res-rot', repo, {
    workitem_id: 'wi-lc-res-rot',
    test_env_id: 'env-rotate-1',
    repo_common_dir: lcFp,
  });
  let r1StartedResolve;
  const r1Started = new Promise((r) => {
    r1StartedResolve = r;
  });
  let r1Finish;
  const r1Gate = new Promise((r) => {
    r1Finish = r;
  });
  await startCrossReviewLoopSession(
    {
      runId: runResumeRotate.id,
      reviewerRunner: 'pi',
      autoFix: false,
      reviewExecutionMode: 'verify',
    },
    undefined,
    (runner, execParams) =>
      launchRunnerProcess(runner, execParams, (_r, wp) => {
        wp.onSessionId('rev-sess-keep-1');
        r1StartedResolve();
        return {
          abort: () => r1Finish({ exitCode: 130, summary: '' }),
          done: r1Gate,
        };
      })
  );
  await r1Started;
  abortTaskRun(runResumeRotate.id);
  await waitForRunIdle(runResumeRotate.id);
  assert.equal(getRunById(runResumeRotate.id)?.status, 'aborted');

  // Rotate secret from NEW_TOKEN_BETA_888 -> THIRD_TOKEN_GAMMA_777 while paused
  upsertTestEnvProfile({
    id: 'env-rotate-1',
    name: 'Rotate Env',
    base_url: 'https://uat.example.com',
    browser_mode: 'cdp_reuse',
    cdp_port: 9222,
    auth_type: 'credentials',
    storage_entries: '[]',
    login_url: 'https://uat.example.com/login',
    username: 'tester',
    password: 'THIRD_TOKEN_GAMMA_777',
    extra_notes: '',
    created_at: envNow,
    updated_at: envNow + 9000,
  });

  await resumeCrossReviewLoopSession(runResumeRotate.id, undefined, (runner, execParams) =>
    launchRunnerProcess(runner, execParams, (_r, wp) => ({
      abort: () => {},
      done: (async () => {
        const raw = '结论标记：PASS\n\n历史凭据 NEW_TOKEN_BETA_888 与当前凭据 THIRD_TOKEN_GAMMA_777';
        wp.onSummary(raw);
        wp.onEvent({ kind: 'message', title: 'Review', content: raw });
        return { exitCode: 0, summary: raw };
      })(),
    }))
  );
  await waitForRunIdle(runResumeRotate.id);
  const resRotBlob =
    listRunEvents(runResumeRotate.id)
      .map((e) => `${e.title}\n${e.content}`)
      .join('\n') + `\n${getRunById(runResumeRotate.id)?.cross_state || ''}`;
  assert.ok(!resRotBlob.includes('NEW_TOKEN_BETA_888'), 'P1-04: pre-pause secret must stay redacted after resume');
  assert.ok(!resRotBlob.includes('THIRD_TOKEN_GAMMA_777'), 'P1-04: post-pause rotated secret must be redacted');

  // Scenario B: Reviewer mutates file AND gets interrupted by interjection + generic steer is blocked with 409!
  const runInterjectViol = makeRun('run-lc-ij', repo, {
    workitem_id: 'wi-lc-ij',
    repo_common_dir: lcFp,
  });
  let launchCount = 0;
  let releaseReviewer;
  const reviewerStarted = new Promise((resolve) => {
    releaseReviewer = resolve;
  });
  let finishReviewer;
  const reviewerGate = new Promise((resolve) => {
    finishReviewer = resolve;
  });
  await startCrossReviewLoopSession(
    {
      runId: runInterjectViol.id,
      reviewerRunner: 'pi',
      autoFix: true,
      reviewExecutionMode: 'verify',
    },
    undefined,
    () => {
      launchCount += 1;
      releaseReviewer();
      return {
        abort: () => {
          finishReviewer({ exitCode: 130, summary: '' });
        },
        done: reviewerGate,
      };
    }
  );
  await reviewerStarted;
  // P1-03: Generic steerTaskRun during active cross-review MUST be rejected with 409
  await assert.rejects(
    () => steerTaskRun({ runId: runInterjectViol.id, message: 'generic steer', mode: 'execute' }),
    (err) => err?.status === 409
  );
  // Mutate workspace BEFORE interrupt interjection aborts Reviewer
  fs.writeFileSync(path.join(repoDir, 'mutated-before-ij.txt'), 'oops\n', 'utf8');
  interjectCrossReviewSession({
    runId: runInterjectViol.id,
    message: '换个方向查',
    interruptCurrent: true,
  });
  await waitForRunIdle(runInterjectViol.id);
  assert.equal(launchCount, 1, 'violation must block automatic Reviewer relaunch after interrupt interjection');
  assert.equal(getRunById(runInterjectViol.id)?.status, 'failed');
  assert.ok(
    getResumableCrossCheckpoint(getRunById(runInterjectViol.id))?.integrityViolation?.includes(
      'mutated-before-ij.txt'
    )
  );
  fs.rmSync(path.join(repoDir, 'mutated-before-ij.txt'), { force: true });

  // Scenario B2: Manual abortTaskRun after Reviewer mutates file MUST still record violation & status='failed'
  const runManualAbortViol = makeRun('run-lc-man-abort', repo, {
    workitem_id: 'wi-lc-man-abort',
    repo_common_dir: lcFp,
  });
  let maStartedResolve;
  const maStarted = new Promise((r) => {
    maStartedResolve = r;
  });
  let maFinish;
  const maGate = new Promise((r) => {
    maFinish = r;
  });
  await startCrossReviewLoopSession(
    {
      runId: runManualAbortViol.id,
      reviewerRunner: 'pi',
      autoFix: false,
      reviewExecutionMode: 'verify',
    },
    undefined,
    () => {
      maStartedResolve();
      return {
        abort: () => maFinish({ exitCode: 130, summary: '' }),
        done: maGate,
      };
    }
  );
  await maStarted;
  fs.writeFileSync(path.join(repoDir, 'mutated-before-manual-abort.txt'), 'bad\n', 'utf8');
  abortTaskRun(runManualAbortViol.id);
  await waitForRunIdle(runManualAbortViol.id);
  assert.equal(getRunById(runManualAbortViol.id)?.status, 'failed');
  assert.ok(
    getResumableCrossCheckpoint(getRunById(runManualAbortViol.id))?.integrityViolation?.includes(
      'mutated-before-manual-abort.txt'
    )
  );
  fs.rmSync(path.join(repoDir, 'mutated-before-manual-abort.txt'), { force: true });

  // Scenario C: P1-05 readonly direct reference repo conflict blocks Reviewer verify with 409!
  const refRepoDir = createTempGitRepo('repo-ref-direct-busy');
  const refRepo = registerRepo('repo-ref-busy', 'ref-busy', refRepoDir);
  const refRepoFp = await getRepoIdentityFingerprint(refRepoDir);
  const busyOtherRun = makeRun('run-busy-ref-direct', refRepo, {
    workitem_id: 'wi-busy-ref',
    status: 'running',
    workspace_mode: 'direct',
    worktree_path: refRepoDir,
    repo_common_dir: refRepoFp,
  });
  const pendingBusy = createPendingHandle(busyOtherRun.id);
  try {
    const runWithBusyRef = makeRun('run-with-busy-ref', repo, {
      workitem_id: 'wi-with-busy-ref',
      repo_common_dir: lcFp,
    });
    replaceRunWorkspaces(runWithBusyRef.id, [
      {
        id: 'ws-p-main',
        run_id: runWithBusyRef.id,
        repo_id: repo.id,
        repo_name: repo.name,
        source_path: repoDir,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'direct',
        worktree_path: repoDir,
        branch_name: 'develop',
        base_branch: 'develop',
        repo_common_dir: lcFp,
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: Date.now(),
      },
      {
        id: 'ws-p-ref',
        run_id: runWithBusyRef.id,
        repo_id: refRepo.id,
        repo_name: refRepo.name,
        source_path: refRepoDir,
        is_git: true,
        role: 'linked',
        access: 'readonly',
        workspace_mode: 'direct',
        worktree_path: refRepoDir,
        branch_name: 'develop',
        base_branch: '',
        repo_common_dir: refRepoFp,
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 1,
        created_at: Date.now(),
      },
    ]);
    await assert.rejects(
      () =>
        startCrossReviewLoopSession({
          runId: runWithBusyRef.id,
          reviewerRunner: 'pi',
          autoFix: false,
          reviewExecutionMode: 'verify',
        }),
      (err) => err?.status === 409 && String(err?.message || '').includes('直连任务')
    );
  } finally {
    pendingBusy.finish({ exitCode: 0, summary: '' });
  }
});

test('HTTP routes validate reviewExecutionMode, persist prefs, and reject violation resume with 409', async () => {
  const repoDir = createTempGitRepo('repo-http-verify');
  const repo = registerRepo('repo-http-1', 'repo-http-verify', repoDir);
  const run = makeRun('run-http-verify-1', repo, {
    workitem_id: 'wi-http-verify-1',
    status: 'failed',
    cross_state: JSON.stringify({
      crossSessionId: 'xr-http-viol',
      reviewerRunner: 'pi',
      reviewerModel: '',
      reviewerEffort: '',
      autoFix: true,
      maxFixRounds: 2,
      customPrompt: '',
      reviewExecutionMode: 'verify',
      integrityStatus: 'violation',
      integrityViolation: '- /repo: M index.ts',
      reviewerSessionId: '',
      pass: 1,
      stage: 'reviewer',
      lastReviewSummary: '',
      lastReviewerActualModel: 'PI',
      lastCoderReply: '',
      status: 'interrupted',
      updatedAt: Date.now(),
    }),
  });
  replaceRunWorkspaces(run.id, [
    {
      id: 'ws-http-1',
      run_id: run.id,
      repo_id: repo.id,
      repo_name: repo.name,
      source_path: repoDir,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: repoDir,
      branch_name: 'develop',
      base_branch: 'develop',
      repo_common_dir: '',
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);

  const srv = await startTestApp();
  try {
    // 1. POST /review-diff rejects invalid reviewExecutionMode with 400
    const badReviewRes = await fetch(`${srv.baseUrl}/api/runs/${run.id}/review-diff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runner: 'pi', reviewExecutionMode: 'full' }),
    });
    assert.equal(badReviewRes.status, 400);

    // 2. POST /review-diff/resume, /continue, idle /queue, and /review-diff ALL reject integrityViolation with HTTP 409!
    const resumeViolRes = await fetch(`${srv.baseUrl}/api/runs/${run.id}/review-diff/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(resumeViolRes.status, 409);
    const resumeViolBody = await resumeViolRes.json();
    assert.ok(String(resumeViolBody.error || '').includes('禁止直接断点续跑'));

    // P1-03: /continue & idle /queue MUST reject with 409 and preserve cross_state!
    const contRes = await fetch(`${srv.baseUrl}/api/runs/${run.id}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'try bypass continue' }),
    });
    assert.equal(contRes.status, 409);
    const queueRes = await fetch(`${srv.baseUrl}/api/runs/${run.id}/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'try bypass idle queue' }),
    });
    assert.equal(queueRes.status, 409);
    assert.ok(getRunById(run.id)?.cross_state, '409 continue/queue must preserve violation cross_state');

    // Also test restart-pending -> real HTTP POST /review-diff/resume returns 409!
    const pendingHttpRun = makeRun('run-http-pending-restart', repo, {
      workitem_id: 'wi-http-pending-restart',
      status: 'running',
      cross_state: JSON.stringify({
        crossSessionId: 'xr-http-pend',
        reviewerRunner: 'pi',
        reviewerModel: '',
        reviewerEffort: '',
        autoFix: true,
        maxFixRounds: 2,
        customPrompt: '',
        reviewExecutionMode: 'verify',
        integrityStatus: 'pending',
        reviewerSessionId: '',
        pass: 1,
        stage: 'reviewer',
        lastReviewSummary: '',
        lastReviewerActualModel: 'PI',
        lastCoderReply: '',
        status: 'running',
        updatedAt: Date.now(),
      }),
    });
    recoverStaleRunningRuns();
    const pendResumeRes = await fetch(
      `${srv.baseUrl}/api/runs/${pendingHttpRun.id}/review-diff/resume`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    assert.equal(pendResumeRes.status, 409);
    assert.ok(getRunById(pendingHttpRun.id)?.cross_state);

    // Explicit POST /review-diff/acknowledge-integrity clears violation cleanly & transitions to waiting_review
    const ackRes = await fetch(
      `${srv.baseUrl}/api/runs/${run.id}/review-diff/acknowledge-integrity`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    assert.equal(ackRes.status, 200);
    const afterAck = getRunById(run.id);
    assert.equal(afterAck?.status, 'waiting_review');
    assert.equal(afterAck?.cross_state, '');

    // 3. PUT /workitems/:id/prefs rejects invalid review_execution_mode with 400 and persists static/verify
    const badPrefRes = await fetch(`${srv.baseUrl}/api/yunxiao/workitems/${run.workitem_id}/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ review_execution_mode: 'unsafe' }),
    });
    assert.equal(badPrefRes.status, 400);

    const setStaticRes = await fetch(`${srv.baseUrl}/api/yunxiao/workitems/${run.workitem_id}/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ review_execution_mode: 'static' }),
    });
    assert.equal(setStaticRes.status, 200);
    assert.equal(getWorkitemPrefs(run.workitem_id)?.review_execution_mode, 'static');

    const setVerifyRes = await fetch(`${srv.baseUrl}/api/yunxiao/workitems/${run.workitem_id}/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ review_execution_mode: 'verify' }),
    });
    assert.equal(setVerifyRes.status, 200);
    assert.equal(getWorkitemPrefs(run.workitem_id)?.review_execution_mode, 'verify');

    upsertWorkitemPrefs('wi-default-mode', { repo_id: repo.id });
    assert.equal(getWorkitemPrefs('wi-default-mode')?.review_execution_mode, '');
  } finally {
    await srv.close();
  }
});

test('R2 P1 fixes: P1-05 precheck blocks branch/repo mismatch, NEW-P1-01 Coder readonly violation beats resteer, NEW-P1-02 container incomplete blocks PASS fp, and P0-02 legacy brief resume never runs Coder execute', async () => {
  // 1. P1-05: Single-round verify rejects branch deviation AND repo identity mismatch with 0 CLI launches
  const repoDir = createTempGitRepo('repo-p105', 'feat/expected');
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 2;\n', 'utf8');
  const otherRepoDir = createTempGitRepo('repo-p105-other', 'feat/expected');
  const repoP105 = registerRepo('repo-p105-id', 'repo-p105', repoDir, { baseBranch: 'feat/expected' });
  const realFp = await getRepoIdentityFingerprint(repoDir);
  const wrongFp = await getRepoIdentityFingerprint(otherRepoDir);

  // 1a. Branch deviated (switched to feat/wrong)
  git(repoDir, ['checkout', '-b', 'feat/wrong']);
  const runWrongBranch = makeRun('run-p105-branch', repoP105, {
    workitem_id: 'wi-p105-branch',
    branch_name: 'feat/expected',
    base_branch: 'feat/expected',
    repo_common_dir: realFp,
  });
  replaceRunWorkspaces(runWrongBranch.id, [
    {
      id: 'ws-p105-b',
      run_id: runWrongBranch.id,
      repo_id: repoP105.id,
      repo_name: repoP105.name,
      source_path: repoDir,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: repoDir,
      branch_name: 'feat/expected',
      base_branch: 'feat/expected',
      repo_common_dir: realFp,
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);
  let p105Launches = 0;
  await assert.rejects(
    () =>
      startCrossReviewLoopSession(
        {
          runId: runWrongBranch.id,
          reviewerRunner: 'pi',
          autoFix: false,
          reviewExecutionMode: 'verify',
        },
        undefined,
        () => {
          p105Launches += 1;
          return { abort: () => {}, done: Promise.resolve({ exitCode: 0, summary: '结论标记：PASS' }) };
        }
      ),
    (err) => err?.status === 409 && String(err?.message || '').includes('不一致')
  );
  assert.equal(p105Launches, 0, 'P1-05: branch mismatch must reject before launching CLI');

  // 1b. Switch back to feat/expected, bind WRONG repo_common_dir fingerprint -> must reject!
  git(repoDir, ['checkout', 'feat/expected']);
  const runWrongId = makeRun('run-p105-ident', repoP105, {
    workitem_id: 'wi-p105-ident',
    branch_name: 'feat/expected',
    base_branch: 'feat/expected',
    repo_common_dir: wrongFp,
  });
  replaceRunWorkspaces(runWrongId.id, [
    {
      id: 'ws-p105-id',
      run_id: runWrongId.id,
      repo_id: repoP105.id,
      repo_name: repoP105.name,
      source_path: repoDir,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: repoDir,
      branch_name: 'feat/expected',
      base_branch: 'feat/expected',
      repo_common_dir: wrongFp,
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);
  await assert.rejects(
    () =>
      startCrossReviewLoopSession(
        {
          runId: runWrongId.id,
          reviewerRunner: 'pi',
          autoFix: false,
          reviewExecutionMode: 'verify',
        },
        undefined,
        () => {
          p105Launches += 1;
          return { abort: () => {}, done: Promise.resolve({ exitCode: 0, summary: '结论标记：PASS' }) };
        }
      ),
    (err) => err?.status === 409 && String(err?.message || '').includes('身份指纹')
  );
  assert.equal(p105Launches, 0, 'P1-05: repo identity mismatch must reject before launching CLI');

  // 2. NEW-P1-01: Coder modifies readonly ref dir during auto-fix and is IMMEDIATELY interrupted by interjection -> NO Coder relaunch!
  const refRoDir = path.join(scratchRoot, 'ref-ro-newp101');
  fs.mkdirSync(refRoDir, { recursive: true });
  fs.writeFileSync(path.join(refRoDir, 'doc.md'), 'original\n', 'utf8');
  const refRoRepo = registerRepo('repo-ref-ro-newp101', 'ref-ro', refRoDir, { isGit: false });
  const runCoderRo = makeRun('run-newp101', repoP105, {
    workitem_id: 'wi-newp101',
    branch_name: 'feat/expected',
    base_branch: 'feat/expected',
    repo_common_dir: realFp,
  });
  replaceRunWorkspaces(runCoderRo.id, [
    {
      id: 'ws-newp101-main',
      run_id: runCoderRo.id,
      repo_id: repoP105.id,
      repo_name: repoP105.name,
      source_path: repoDir,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: repoDir,
      branch_name: 'feat/expected',
      base_branch: 'feat/expected',
      repo_common_dir: realFp,
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: 'ws-newp101-ref',
      run_id: runCoderRo.id,
      repo_id: refRoRepo.id,
      repo_name: refRoRepo.name,
      source_path: refRoDir,
      is_git: false,
      role: 'linked',
      access: 'readonly',
      workspace_mode: 'direct',
      worktree_path: refRoDir,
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
  let coderLaunches = 0;
  let coderStartedResolve;
  const coderStarted = new Promise((r) => {
    coderStartedResolve = r;
  });
  let coderFinish;
  const coderGate = new Promise((r) => {
    coderFinish = r;
  });
  await startCrossReviewLoopSession(
    {
      runId: runCoderRo.id,
      reviewerRunner: 'pi',
      autoFix: true,
      maxFixRounds: 2,
      reviewExecutionMode: 'static',
    },
    undefined,
    (_runner, execParams) => {
      if (execParams.mode === 'plan') {
        return {
          abort: () => {},
          done: Promise.resolve({ exitCode: 0, summary: '结论标记：NEEDS_FIX\n\n请修复' }),
        };
      }
      coderLaunches += 1;
      coderStartedResolve();
      return {
        abort: () => coderFinish({ exitCode: 130, summary: '' }),
        done: coderGate,
      };
    }
  );
  await coderStarted;
  // Coder mutates readonly ref dir BEFORE interrupt interjection hits!
  fs.writeFileSync(path.join(refRoDir, 'doc.md'), 'mutated by coder!\n', 'utf8');
  interjectCrossReviewSession({
    runId: runCoderRo.id,
    message: '快换方案',
    interruptCurrent: true,
  });
  await waitForRunIdle(runCoderRo.id);
  assert.equal(coderLaunches, 1, 'NEW-P1-01: readonly ref violation must block Coder relaunch on resteer');
  assert.equal(getRunById(runCoderRo.id)?.status, 'failed');
  assert.ok(getResumableCrossCheckpoint(getRunById(runCoderRo.id))?.integrityViolation);

  // 3. NEW-P1-02: Container shell with extra subdir containing skipped `node_modules` yields severity='incomplete'
  //    and blocks verified PASS fingerprint in live verify cross-review!
  const cRoot = path.join(scratchRoot, 'container-incomplete-test');
  const cChildA = createTempGitRepo(path.join(cRoot, 'app-a'));
  const cChildB = createTempGitRepo(path.join(cRoot, 'app-b'));
  fs.writeFileSync(path.join(cChildA, 'index.ts'), 'export const v = 99;\n', 'utf8');
  const extraSub = path.join(cRoot, 'extra-tools', 'node_modules');
  fs.mkdirSync(extraSub, { recursive: true });
  fs.writeFileSync(path.join(extraSub, 'pkg.js'), 'module.exports = 1;\n', 'utf8');
  const snapInc = snapshotContainerShell(cRoot, [cChildA, cChildB]);
  assert.equal(snapInc.complete, false);
  const shellRes = verifyContainerShellUnchanged(snapInc, [cChildA, cChildB]);
  assert.equal(shellRes?.severity, 'incomplete');

  const repoCA = registerRepo('repo-ca-inc', 'app-a', cChildA);
  const repoCB = registerRepo('repo-cb-inc', 'app-b', cChildB);
  const fpCA = await getRepoIdentityFingerprint(cChildA);
  const fpCB = await getRepoIdentityFingerprint(cChildB);
  const runIncPass = makeRun('run-inc-pass', repoCA, {
    workitem_id: 'wi-inc-pass',
    worktree_path: cChildA,
    workspace_root_path: cRoot,
    repo_common_dir: fpCA,
  });
  replaceRunWorkspaces(runIncPass.id, [
    {
      id: 'ws-inc-a',
      run_id: runIncPass.id,
      repo_id: repoCA.id,
      repo_name: repoCA.name,
      source_path: cChildA,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: cChildA,
      branch_name: 'develop',
      base_branch: 'develop',
      repo_common_dir: fpCA,
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 0,
      created_at: Date.now(),
    },
    {
      id: 'ws-inc-b',
      run_id: runIncPass.id,
      repo_id: repoCB.id,
      repo_name: repoCB.name,
      source_path: cChildB,
      is_git: true,
      role: 'linked',
      access: 'write',
      workspace_mode: 'worktree',
      worktree_path: cChildB,
      branch_name: 'develop',
      base_branch: 'develop',
      repo_common_dir: fpCB,
      mr_url: '',
      delivery_status: 'pending',
      delivered_head_oid: '',
      sort_order: 1,
      created_at: Date.now(),
    },
  ]);
  await startCrossReviewLoopSession(
    {
      runId: runIncPass.id,
      reviewerRunner: 'pi',
      autoFix: false,
      reviewExecutionMode: 'verify',
    },
    undefined,
    (_runner, execParams) => ({
      abort: () => {},
      done: (async () => {
        const s = '结论标记：PASS\n\n一切正常';
        execParams.onSummary(s);
        execParams.onEvent({ kind: 'message', title: 'Review', content: s });
        return { exitCode: 0, summary: s };
      })(),
    })
  );
  await waitForRunIdle(runIncPass.id);
  const incDone = listRunEvents(runIncPass.id).find((e) => e.kind === 'done');
  assert.ok(incDone);
  const incMeta = JSON.parse(incDone.meta || '{}');
  assert.equal(incMeta.staleVerdict, true, 'NEW-P1-02: incomplete container shell must mark staleVerdict');
  assert.equal(incMeta.integrityIncomplete, true);
  assert.equal(incMeta.diffFingerprint, undefined, 'NEW-P1-02: must NOT emit verified diffFingerprint');

  // 4. P0-02 E2E: Real resumeCrossReviewLoopSession on legacy non-autoFix brief interruption NEVER runs Coder execute!
  const runLegacyResume = makeRun('run-legacy-brief-resume', repoP105, {
    workitem_id: 'wi-legacy-brief-resume',
    status: 'aborted',
    branch_name: 'feat/expected',
    base_branch: 'feat/expected',
    session_id: 'coder-sess-old',
  });
  recordAndEmit(runLegacyResume.id, {
    kind: 'system',
    title: 'banner',
    content: 'banner',
    meta: {
      isCrossDialogue: true,
      isCrossBanner: true,
      crossSessionId: 'xr-leg-res',
      reviewerRunner: 'pi',
      autoFix: false,
    },
  });
  recordAndEmit(runLegacyResume.id, {
    kind: 'system',
    title: '[Coder · CODEX] started',
    content: 'started',
    meta: {
      isCrossDialogue: true,
      crossSessionId: 'xr-leg-res',
      actor: 'coder',
      round: 1,
      phaseLabel: '整理审查上下文参考',
    },
  });
  const resumedModes = [];
  await resumeCrossReviewLoopSession(runLegacyResume.id, undefined, (_runner, execParams) => {
    resumedModes.push({ mode: execParams.mode, perm: execParams.permissionMode, verify: execParams.reviewVerify });
    return {
      abort: () => {},
      done: (async () => {
        const s = '结论标记：PASS\n\n静态审查完成';
        execParams.onSummary(s);
        execParams.onEvent({ kind: 'message', title: 'Review', content: s });
        return { exitCode: 0, summary: s };
      })(),
    };
  });
  await waitForRunIdle(runLegacyResume.id);
  assert.ok(resumedModes.length >= 1);
  assert.equal(
    resumedModes.some((m) => m.mode === 'execute' || m.verify === true),
    false,
    'P0-02: resuming legacy single static brief interruption must NEVER execute writable Coder or escalate to verify'
  );
});

test('R3 P1 closures: empty repo_common_dir fails 409, cleaned-worktree violation returns 409 + acknowledge clears cross_state, missing testEnvUpdatedAt resets session on restart, and Git ignored file tampering in readonly ref triggers violation', async () => {
  // 1. P1-05: Missing repo_common_dir on a writable Git workspace fails closed with HTTP 409 (0 CLI launches)
  const repoMissingFpDir = createTempGitRepo('repo-r3-missing-fp');
  fs.writeFileSync(path.join(repoMissingFpDir, 'index.ts'), 'export const v = 5;\n', 'utf8');
  const repoMissingFp = registerRepo('repo-r3-mfp', 'repo-r3-missing-fp', repoMissingFpDir);
  const runMissingFp = makeRun('run-r3-missing-fp', repoMissingFp, {
    workitem_id: 'wi-r3-mfp',
    repo_common_dir: '',
  });
  let mfpLaunches = 0;
  await assert.rejects(
    () =>
      startCrossReviewLoopSession(
        {
          runId: runMissingFp.id,
          reviewerRunner: 'pi',
          autoFix: false,
          reviewExecutionMode: 'verify',
        },
        undefined,
        () => {
          mfpLaunches += 1;
          return { abort: () => {}, done: Promise.resolve({ exitCode: 0, summary: '结论标记：PASS' }) };
        }
      ),
    (err) => err?.status === 409 && String(err?.message || '').includes('身份指纹')
  );
  assert.equal(mfpLaunches, 0, 'empty repo_common_dir must fail closed before launching CLI');

  // 2. P1-03: After worktree is deleted/cleaned on an integrity-blocked run, ALL entrypoints return 409
  //    AND POST /review-diff/acknowledge-integrity still clears cross_state cleanly!
  const cleanedWtPath = path.join(scratchRoot, 'nonexistent-cleaned-wt-r3');
  const runCleanedBlock = makeRun('run-r3-cleaned-block', repoMissingFp, {
    workitem_id: 'wi-r3-cleaned-block',
    status: 'failed',
    worktree_path: cleanedWtPath,
    cross_state: JSON.stringify({
      crossSessionId: 'xr-r3-clean',
      reviewerRunner: 'pi',
      reviewerModel: '',
      reviewerEffort: '',
      autoFix: true,
      maxFixRounds: 2,
      customPrompt: '',
      reviewExecutionMode: 'verify',
      integrityStatus: 'violation',
      integrityViolation: '- /deleted-wt: M index.ts',
      reviewerSessionId: '',
      pass: 1,
      stage: 'reviewer',
      lastReviewSummary: '',
      lastReviewerActualModel: 'PI',
      lastCoderReply: '',
      status: 'interrupted',
      updatedAt: Date.now(),
    }),
  });
  await assert.rejects(
    () => continueTaskRun({ runId: runCleanedBlock.id, message: 'hi' }),
    (err) => err?.status === 409
  );
  await assert.rejects(
    () => enqueueFollowup({ runId: runCleanedBlock.id, message: 'hi' }),
    (err) => err?.status === 409
  );
  await assert.rejects(
    () => steerTaskRun({ runId: runCleanedBlock.id, message: 'hi' }),
    (err) => err?.status === 409
  );
  await assert.rejects(
    () => resumeCrossReviewLoopSession(runCleanedBlock.id),
    (err) => err?.status === 409
  );
  const srv = await startTestApp();
  try {
    const resResumeCleaned = await fetch(
      `${srv.baseUrl}/api/runs/${runCleanedBlock.id}/review-diff/resume`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    assert.equal(resResumeCleaned.status, 409);

    const resAckCleaned = await fetch(
      `${srv.baseUrl}/api/runs/${runCleanedBlock.id}/review-diff/acknowledge-integrity`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    assert.equal(resAckCleaned.status, 200);
    const afterCleanAck = getRunById(runCleanedBlock.id);
    assert.equal(afterCleanAck?.cross_state, '', 'acknowledge-integrity must clear cross_state even after cleanup');
    assert.equal(afterCleanAck?.status, 'waiting_review');
  } finally {
    await srv.close();
  }

  // 3. P1-04: Legacy checkpoint MISSING `testEnvUpdatedAt` after simulated restart (fresh crossSessionId
  //    not in in-memory secret pool) MUST clear old `reviewerSessionId` so un-redactable session is NOT resumed!
  const realFpMfp = await getRepoIdentityFingerprint(repoMissingFpDir);
  const envTs = Date.now();
  upsertTestEnvProfile({
    id: 'env-r3-restart',
    name: 'Restart Env',
    base_url: 'https://uat.example.com',
    browser_mode: 'cdp_reuse',
    cdp_port: 9222,
    auth_type: 'credentials',
    storage_entries: '[]',
    login_url: '',
    username: 'u',
    password: 'ROTATED_SECRET_R3_999',
    extra_notes: '',
    created_at: envTs,
    updated_at: envTs,
  });
  const runRestartNoTs = makeRun('run-r3-restart-nots', repoMissingFp, {
    workitem_id: 'wi-r3-restart-nots',
    status: 'aborted',
    repo_common_dir: realFpMfp,
    test_env_id: 'env-r3-restart',
    cross_state: JSON.stringify({
      crossSessionId: 'xr-never-in-mem-pool-r3',
      reviewerRunner: 'pi',
      reviewerModel: '',
      reviewerEffort: '',
      autoFix: false,
      maxFixRounds: 0,
      customPrompt: '',
      reviewExecutionMode: 'verify',
      // testEnvUpdatedAt intentionally omitted (legacy / unknown timestamp after restart)
      reviewerSessionId: 'stale-old-session-with-old-secret',
      pass: 1,
      stage: 'reviewer',
      lastReviewSummary: '',
      lastReviewerActualModel: 'PI',
      lastCoderReply: '',
      status: 'interrupted',
      updatedAt: Date.now(),
    }),
  });
  let seenResumeSessionId = 'UNSET';
  await resumeCrossReviewLoopSession(runRestartNoTs.id, undefined, (_runner, execParams) => {
    seenResumeSessionId = execParams.resumeSessionId;
    return {
      abort: () => {},
      done: (async () => {
        const s = '结论标记：PASS\n\n已重建新会话完成实测';
        execParams.onSummary(s);
        execParams.onEvent({ kind: 'message', title: 'Review', content: s });
        return { exitCode: 0, summary: s };
      })(),
    };
  });
  await waitForRunIdle(runRestartNoTs.id);
  assert.equal(
    seenResumeSessionId,
    undefined,
    'P1-04: missing testEnvUpdatedAt after restart must reset stale reviewerSessionId'
  );

  // 4. NEW-P1-01: Modifying a `.gitignore`d file inside a Git readonly reference repo triggers `severity: 'violation'`!
  const gitRoRefDir = createTempGitRepo('repo-r3-git-ro-ignored');
  fs.appendFileSync(path.join(gitRoRefDir, '.gitignore'), '.env.local\n', 'utf8');
  git(gitRoRefDir, ['add', '.gitignore']);
  git(gitRoRefDir, ['commit', '-m', 'ignore .env.local']);
  const ignoredEnvFile = path.join(gitRoRefDir, '.env.local');
  fs.writeFileSync(ignoredEnvFile, 'API_KEY=original\n', 'utf8');

  const beforeRo = await snapshotReferenceRoots([gitRoRefDir], { includeIgnoredFiles: true });
  assert.equal(beforeRo[0].complete, true);
  // Modify the `.gitignore`d `.env.local` file (git status/diff/untracked stay 100% empty!)
  fs.writeFileSync(ignoredEnvFile, 'API_KEY=tampered\n', 'utf8');
  const afterRo = await verifyReferenceRootsUnchanged(beforeRo);
  assert.equal(afterRo.length, 1);
  assert.equal(afterRo[0].severity, 'violation');
  assert.ok(afterRo[0].detail.includes('.gitignore'));

  // Whereas writable worktree snapshot (`includeIgnoredFiles: false`) still ignores `.vite/` caches without false positive
  const beforeWritable = await snapshotReferenceRoots([gitRoRefDir], { includeIgnoredFiles: false });
  fs.mkdirSync(path.join(gitRoRefDir, '.vite'), { recursive: true });
  fs.writeFileSync(path.join(gitRoRefDir, '.vite', 'cache.json'), '{}', 'utf8');
  const afterWritable = await verifyReferenceRootsUnchanged(beforeWritable);
  assert.equal(afterWritable.length, 0);
});

test('R4 P1 closures: empty worktree_path blocks recreate & complete with 409, multi-resume rotation resets session on restart, and ignored symlink target retargeting triggers violation', async () => {
  // 1. R4-P1-01: Integrity-blocked run with truly empty worktree_path (actual post-cleanup DB state)
  //    -> getResumableCrossCheckpoint preserves block; recreateRunWorktree & POST /complete return 409!
  const repoDir = createTempGitRepo('repo-r4-closures');
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 42;\n', 'utf8');
  const repoR4 = registerRepo('repo-r4-id', 'repo-r4-closures', repoDir);
  const fpR4 = await getRepoIdentityFingerprint(repoDir);

  const runEmptyWtBlock = makeRun('run-r4-empty-wt-block', repoR4, {
    workitem_id: 'wi-r4-empty-wt-block',
    status: 'failed',
    workspace_mode: 'worktree',
    worktree_path: '',
    repo_common_dir: fpR4,
    cross_state: JSON.stringify({
      crossSessionId: 'xr-r4-empty',
      reviewerRunner: 'pi',
      reviewerModel: '',
      reviewerEffort: '',
      autoFix: true,
      maxFixRounds: 2,
      customPrompt: '',
      reviewExecutionMode: 'verify',
      integrityStatus: 'violation',
      integrityViolation: '- /ref-repo: M secret.md',
      reviewerSessionId: '',
      pass: 1,
      stage: 'reviewer',
      lastReviewSummary: '',
      lastReviewerActualModel: 'PI',
      lastCoderReply: '',
      status: 'interrupted',
      updatedAt: Date.now(),
    }),
  });
  const cpEmpty = getResumableCrossCheckpoint(runEmptyWtBlock);
  assert.ok(cpEmpty?.integrityViolation, 'empty worktree_path must still expose integrityViolation checkpoint');

  await assert.rejects(
    () => recreateRunWorktree(runEmptyWtBlock.id),
    (err) => err?.status === 409 && String(err?.message || '').includes('完整性护栏拦截')
  );
  assert.ok(getRunById(runEmptyWtBlock.id)?.cross_state, 'blocked recreate must preserve cross_state');

  const srv = await startTestApp();
  try {
    const completeRes = await fetch(`${srv.baseUrl}/api/runs/${runEmptyWtBlock.id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(completeRes.status, 409);
    assert.ok(getRunById(runEmptyWtBlock.id)?.cross_state, 'blocked /complete must preserve cross_state');

    const ackRes = await fetch(
      `${srv.baseUrl}/api/runs/${runEmptyWtBlock.id}/review-diff/acknowledge-integrity`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    assert.equal(ackRes.status, 200);
    assert.equal(getRunById(runEmptyWtBlock.id)?.cross_state, '');
    assert.equal(getRunById(runEmptyWtBlock.id)?.status, 'waiting_review');

    // After explicit acknowledgement, /complete now succeeds cleanly
    const completeAfterAck = await fetch(`${srv.baseUrl}/api/runs/${runEmptyWtBlock.id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(completeAfterAck.status, 200);
    assert.equal(getRunById(runEmptyWtBlock.id)?.status, 'completed');
  } finally {
    await srv.close();
  }

  // 2. R4-P1-02: Start with Token A (T1) -> pause -> rotate to B (T2) -> same-process resume reuses sid-1
  //    -> pause again -> simulate server restart (clearCrossSessionSecretPools) -> resume MUST reset sid-1!
  const t1 = Date.now();
  upsertTestEnvProfile({
    id: 'env-r4-multi-rot',
    name: 'R4 Multi Rotate',
    base_url: 'https://uat.example.com',
    browser_mode: 'cdp_reuse',
    cdp_port: 9222,
    auth_type: 'credentials',
    storage_entries: '[]',
    login_url: '',
    username: 'u',
    password: 'R4_SECRET_A_111',
    extra_notes: '',
    created_at: t1,
    updated_at: t1,
  });
  const runMultiRot = makeRun('run-r4-multi-rot', repoR4, {
    workitem_id: 'wi-r4-multi-rot',
    repo_common_dir: fpR4,
    test_env_id: 'env-r4-multi-rot',
  });

  // Step 1: start & abort turn 1 (captures sid-r4-1 at T1)
  let s1Ready;
  const p1Ready = new Promise((r) => { s1Ready = r; });
  let s1Done;
  const p1Done = new Promise((r) => { s1Done = r; });
  await startCrossReviewLoopSession(
    { runId: runMultiRot.id, reviewerRunner: 'pi', autoFix: false, reviewExecutionMode: 'verify' },
    undefined,
    (runner, execParams) =>
      launchRunnerProcess(runner, execParams, (_r, wp) => {
        wp.onSessionId('sid-r4-1');
        s1Ready();
        return { abort: () => s1Done({ exitCode: 130, summary: '' }), done: p1Done };
      })
  );
  await p1Ready;
  abortTaskRun(runMultiRot.id);
  await waitForRunIdle(runMultiRot.id);

  // Step 2: rotate secret A -> B (T2) and resume IN SAME PROCESS -> reuses sid-r4-1 and marks rotated
  const t2 = t1 + 10_000;
  upsertTestEnvProfile({
    id: 'env-r4-multi-rot',
    name: 'R4 Multi Rotate',
    base_url: 'https://uat.example.com',
    browser_mode: 'cdp_reuse',
    cdp_port: 9222,
    auth_type: 'credentials',
    storage_entries: '[]',
    login_url: '',
    username: 'u',
    password: 'R4_SECRET_B_222',
    extra_notes: '',
    created_at: t1,
    updated_at: t2,
  });
  let s2Ready;
  const p2Ready = new Promise((r) => { s2Ready = r; });
  let s2Done;
  const p2Done = new Promise((r) => { s2Done = r; });
  let resumeSidSameProc = '';
  let resumePromptSameProc = '';
  await resumeCrossReviewLoopSession(runMultiRot.id, undefined, (runner, execParams) =>
    launchRunnerProcess(runner, execParams, (_r, wp) => {
      resumeSidSameProc = wp.resumeSessionId || '';
      resumePromptSameProc = wp.prompt || '';
      s2Ready();
      return { abort: () => s2Done({ exitCode: 130, summary: '' }), done: p2Done };
    })
  );
  await p2Ready;
  abortTaskRun(runMultiRot.id);
  await waitForRunIdle(runMultiRot.id);
  assert.equal(resumeSidSameProc, 'sid-r4-1', 'same-process resume should reuse session while in-memory pool holds A+B');
  assert.ok(
    resumePromptSameProc.includes('R4_SECRET_B_222'),
    'B5: same-process resumed Reviewer verify turn must inject rotated test-env credentials into prompt'
  );
  const cpBeforeRestart = getResumableCrossCheckpoint(getRunById(runMultiRot.id));
  assert.equal(cpBeforeRestart?.testEnvUpdatedAt, t1, 'testEnvUpdatedAt must stay anchored to session creation T1');
  assert.equal(cpBeforeRestart?.reviewerSessionHasRotatedSecrets, true);

  // Step 3: simulate server restart (lose in-memory secret pool) and resume again -> MUST reset sid-r4-1!
  clearCrossSessionSecretPools();
  let resumeSidAfterRestart = 'UNSET';
  await resumeCrossReviewLoopSession(runMultiRot.id, undefined, (runner, execParams) =>
    launchRunnerProcess(runner, execParams, (_r, wp) => {
      resumeSidAfterRestart = wp.resumeSessionId;
      return {
        abort: () => {},
        done: (async () => {
          const s = '结论标记：PASS\n\n干净新会话，当前密码 R4_SECRET_B_222';
          wp.onSummary(s);
          wp.onEvent({ kind: 'message', title: 'Review', content: s });
          return { exitCode: 0, summary: s };
        })(),
      };
    })
  );
  await waitForRunIdle(runMultiRot.id);
  assert.equal(
    resumeSidAfterRestart,
    undefined,
    'R4-P1-02: restart after in-process rotated resume MUST reset reviewerSessionId'
  );
  const rotEvs = listRunEvents(runMultiRot.id).map((e) => e.content).join('\n');
  assert.ok(!rotEvs.includes('R4_SECRET_B_222'));

  // 3. R4-P1-03: Git ignored symlink in readonly ref repo changing target triggers violation!
  const symRepoDir = createTempGitRepo('repo-r4-ignored-symlink');
  fs.appendFileSync(path.join(symRepoDir, '.gitignore'), '.env.link\n', 'utf8');
  git(symRepoDir, ['add', '.gitignore']);
  git(symRepoDir, ['commit', '-m', 'ignore .env.link']);
  const targetA = path.join(scratchRoot, 'r4-sym-target-a.txt');
  const targetB = path.join(scratchRoot, 'r4-sym-target-b.txt');
  fs.writeFileSync(targetA, 'A=1\n', 'utf8');
  fs.writeFileSync(targetB, 'B=2\n', 'utf8');
  const symPath = path.join(symRepoDir, '.env.link');
  let createdFileSymlink = false;
  try {
    fs.symlinkSync(targetA, symPath, 'file');
    createdFileSymlink = true;
  } catch (err) {
    // Fallback if Windows host lacks symlink privilege
    if (err?.code !== 'EPERM') throw err;
  }
  if (createdFileSymlink) {
    const beforeSym = await snapshotReferenceRoots([symRepoDir], { includeIgnoredFiles: true });
    assert.equal(beforeSym[0].complete, true);
    fs.unlinkSync(symPath);
    fs.symlinkSync(targetB, symPath, 'file');
    const afterSym = await verifyReferenceRootsUnchanged(beforeSym);
    assert.equal(afterSym.length, 1, 'retargeting ignored symlink MUST trigger violation');
    assert.equal(afterSym[0].severity, 'violation');
  }
});

test('v0.6.7 platform audit fixes: delivery 409 guards, noop local commit preservation, --directory ignored snapshot, symlinked outer ancestor, per-file uncommitted diff, and comment fallback 404/405 only', async () => {
  // 1. B1: computeGitContentSnapshot uses --directory so node_modules/ skips O(1) (complete=false) while still catching edits in non-skipped ignored dirs
  const refRepoDir = createTempGitRepo('repo-v067-ignored-dir');
  fs.appendFileSync(path.join(refRepoDir, '.gitignore'), 'node_modules/\n.local-cfg/\n', 'utf8');
  git(refRepoDir, ['add', '.gitignore']);
  git(refRepoDir, ['commit', '-m', 'ignore dirs']);
  fs.mkdirSync(path.join(refRepoDir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(refRepoDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
  fs.mkdirSync(path.join(refRepoDir, '.local-cfg'), { recursive: true });
  fs.writeFileSync(path.join(refRepoDir, '.local-cfg', 'secret.env'), 'K=1\n', 'utf8');

  const beforeRef = await snapshotReferenceRoots([refRepoDir], { includeIgnoredFiles: true });
  assert.equal(beforeRef[0].probeError, undefined, 'node_modules ignored dir must not trigger probeError');
  assert.equal(beforeRef[0].complete, false, 'skipping node_modules must still mark snapshot incomplete');
  fs.writeFileSync(path.join(refRepoDir, '.local-cfg', 'secret.env'), 'K=2\n', 'utf8');
  const afterRef = await verifyReferenceRootsUnchanged(beforeRef);
  assert.ok(
    afterRef.some((x) => x.severity === 'violation'),
    'edits inside non-skipped ignored directory must still be detected as violation'
  );

  // 2. B3: areAllSegmentsNonSymlinkDirs accepts realpath target under symlinked/junctioned outer ancestor while rejecting symlinked root/child
  const outerReal = fs.mkdtempSync(path.join(scratchRoot, 'v067-outer-real-'));
  const outerLink = path.join(scratchRoot, `v067-outer-link-${Date.now()}`);
  const innerManagedRoot = path.join(outerReal, 'managed-root');
  const innerSub = path.join(innerManagedRoot, 'run-a', 'screenshots');
  fs.mkdirSync(innerSub, { recursive: true });
  fs.symlinkSync(outerReal, outerLink, process.platform === 'win32' ? 'junction' : 'dir');
  const logicalRoot = path.join(outerLink, 'managed-root');
  const realTarget = fs.realpathSync(innerSub);
  assert.equal(
    areAllSegmentsNonSymlinkDirs(logicalRoot, realTarget),
    true,
    'realpath target under verified non-symlink root behind symlinked outer ancestor should pass'
  );
  assert.equal(
    areAllSegmentsNonSymlinkDirs(outerLink, realTarget),
    false,
    'symlinked root itself must still be rejected'
  );

  // 3. F5: getWorktreeDiff annotates committed vs uncommitted files accurately
  const diffRepoDir = createTempGitRepo('repo-v067-diff-uncommitted', 'develop');
  git(diffRepoDir, ['checkout', '-b', 'ai/v067-diff']);
  fs.writeFileSync(path.join(diffRepoDir, 'committed.ts'), 'export const c = 1;\n', 'utf8');
  git(diffRepoDir, ['add', 'committed.ts']);
  git(diffRepoDir, ['commit', '-m', 'add committed']);
  fs.writeFileSync(path.join(diffRepoDir, 'uncommitted.ts'), 'export const u = 1;\n', 'utf8');
  const fullDiff = await getWorktreeDiff(diffRepoDir, 'develop', { scope: 'full' });
  const committedItem = fullDiff.files.find((f) => f.path === 'committed.ts');
  const uncommittedItem = fullDiff.files.find((f) => f.path === 'uncommitted.ts');
  assert.equal(committedItem?.uncommitted, false, 'already-committed file must have uncommitted=false');
  assert.equal(uncommittedItem?.uncommitted, true, 'untracked/uncommitted file must have uncommitted=true');

  // 4. B2 & B7: Delivery routes reject integrity-blocked runs with 409; noop local commit preserves pushed delivery_status & delivered_head_oid
  const delivRepoDir = createTempGitRepo('repo-v067-deliv', 'develop');
  git(delivRepoDir, ['checkout', '-b', 'ai/v067-deliv']);
  const delivRepo = registerRepo('repo-v067-deliv-id', 'repo-v067-deliv', delivRepoDir, {
    baseBranch: 'develop',
  });
  const delivFp = await getRepoIdentityFingerprint(delivRepoDir);
  const blockedRun = makeRun('run-v067-deliv-blocked', delivRepo, delivRepoDir, {
    branch_name: 'ai/v067-deliv',
    base_branch: 'develop',
    status: 'failed',
  });
  updateRunRecord(blockedRun.id, {
    cross_state: JSON.stringify({
      crossSessionId: 'cs-v067-block',
      pass: 1,
      stage: 'reviewer',
      status: 'interrupted',
      reviewExecutionMode: 'verify',
      integrityStatus: 'violation',
      integrityViolation: 'Reviewer 实测篡改了受保护目录',
      reviewerRunner: 'codex',
      autoFix: false,
      untilPass: false,
      maxFixRounds: 1,
      updatedAt: Date.now(),
    }),
  });
  replaceRunWorkspaces(blockedRun.id, [
    {
      id: `${blockedRun.id}:primary`,
      run_id: blockedRun.id,
      repo_id: delivRepo.id,
      repo_name: delivRepo.name,
      source_path: delivRepoDir,
      is_git: true,
      role: 'primary',
      access: 'write',
      workspace_mode: 'direct',
      worktree_path: delivRepoDir,
      branch_name: 'ai/v067-deliv',
      base_branch: 'develop',
      repo_common_dir: delivFp,
      mr_url: '',
      delivery_status: 'pushed',
      delivered_head_oid: 'abcdef1234567890abcdef1234567890abcdef12',
      sort_order: 0,
      created_at: Date.now(),
    },
  ]);

  const srv = await startTestApp();
  try {
    const cpBlocked = await fetch(`${srv.baseUrl}/api/runs/${blockedRun.id}/commit-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'test', push: false }),
    });
    assert.equal(cpBlocked.status, 409, 'commit-push must be blocked with 409 under integrity violation');

    const mergeBlocked = await fetch(`${srv.baseUrl}/api/runs/${blockedRun.id}/merge-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetBranch: 'develop' }),
    });
    assert.equal(mergeBlocked.status, 409, 'merge-local must be blocked with 409 under integrity violation');

    const mrBlocked = await fetch(`${srv.baseUrl}/api/runs/${blockedRun.id}/create-mr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'MR', targetBranch: 'develop' }),
    });
    assert.equal(mrBlocked.status, 409, 'create-mr must be blocked with 409 under integrity violation');

    // Acknowledge integrity, then test B7: noop local commit (clean tree, push=false) preserves `pushed` + `delivered_head_oid`
    const ackRes = await fetch(
      `${srv.baseUrl}/api/runs/${blockedRun.id}/review-diff/acknowledge-integrity`,
      { method: 'POST' }
    );
    assert.equal(ackRes.status, 200);
    const noopCommitRes = await fetch(`${srv.baseUrl}/api/runs/${blockedRun.id}/commit-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'noop local commit', push: false }),
    });
    assert.equal(noopCommitRes.status, 200);
    const wsAfterNoop = listRunWorkspaces(blockedRun.id)[0];
    assert.equal(wsAfterNoop.delivery_status, 'pushed', 'B7: noop local commit must preserve pushed status');
    assert.equal(
      wsAfterNoop.delivered_head_oid,
      'abcdef1234567890abcdef1234567890abcdef12',
      'B7: noop local commit must preserve delivered_head_oid'
    );
  } finally {
    await srv.close();
  }

  // 5. Pi-2: postWorkitemComment only falls back on explicit 404/405, NEVER on 500
  let primaryCalls = 0;
  let fallbackCalls = 0;
  let primaryMode = '500';
  const mockYx = http.createServer((req, res) => {
    const url = req.url || '';
    if (url === '/oapi/v1/platform/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'u-v067', name: 'V067' }));
      return;
    }
    if (url === '/oapi/v1/platform/organizations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'org-v067', name: 'Org' }]));
      return;
    }
    if (url.endsWith('/comments')) {
      primaryCalls += 1;
      res.writeHead(primaryMode === '500' ? 500 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: primaryMode === '500' ? 'server error' : 'not found' }));
      return;
    }
    if (url.endsWith('/workitems/comment')) {
      fallbackCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: 'c-fallback' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockYx.listen(0, '127.0.0.1', r));
  const yxPort = mockYx.address().port;
  const prevSettings = getSettings();
  const profId = `prof-v067-comment-${Date.now()}`;
  try {
    upsertYunxiaoProfile({
      id: profId,
      name: 'V067 Comment Mock',
      domain: `http://127.0.0.1:${yxPort}`,
      token: 'v067-token',
      org_id: 'org-v067',
      project_id: '',
      sprint_id: '',
      created_at: Date.now(),
    });
    saveSettings({ active_yunxiao_profile_id: profId, yunxiao_use_mock: false });
    clearYunxiaoCache();

    // Primary 500 -> MUST NOT call fallback!
    primaryMode = '500';
    await assert.rejects(() => postWorkitemComment('wi-v067-1', 'hello'), /500/);
    assert.equal(primaryCalls, 1);
    assert.equal(fallbackCalls, 0, 'Pi-2: 500 error must NOT trigger duplicate fallback POST');

    // Primary 404 -> SHOULD fall back cleanly!
    primaryMode = '404';
    const fbRes = await postWorkitemComment('wi-v067-1', 'hello');
    assert.equal(primaryCalls, 2);
    assert.equal(fallbackCalls, 1, 'Pi-2: explicit 404 should fall back to legacy comment route');
    assert.equal(fbRes?.ok, true);
  } finally {
    saveSettings({
      active_yunxiao_profile_id: prevSettings.active_yunxiao_profile_id || '',
      yunxiao_use_mock: true,
    });
    clearYunxiaoCache();
    await new Promise((r) => mockYx.close(r));
  }
});

test('P1-05 + R2-P1-03 + R2-P1-05: cross-review rebuilds full Round 2 context when Pi Reviewer transcript is missing, and pre-spawn 403 does not leave pending integrity block', async () => {
  const repoDir = createTempGitRepo('pi-missing-rev', 'main');
  const repoId = `repo-pi-missing-${Date.now()}`;
  const runId = `run-pi-missing-${Date.now()}`;
  const envId = `env-pi-missing-${Date.now()}`;
  const now = Date.now();

  const registered = registerRepo(repoId, 'pi-missing-repo', repoDir, { baseBranch: 'main' });
  upsertRepo({
    ...registered,
    extra_rules: '必须严格遵守项目自定义审查规范-RULE-999',
  });
  const repoFp = await getRepoIdentityFingerprint(repoDir);
  upsertTestEnvProfile({
    id: envId,
    name: 'Pi Missing Rev Env',
    base_url: 'https://uat.example.com',
    browser_mode: 'cdp_reuse',
    cdp_port: 9222,
    auth_type: 'credentials',
    storage_entries: '[]',
    login_url: '',
    username: 'qa_user',
    password: 'PI_MISSING_SECRET_777',
    extra_notes: '',
    created_at: now - 5_000,
    updated_at: now - 5_000,
  });
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const changed = 2;\n', 'utf8');

  createRunRecord({
    id: runId,
    workitem_id: 'mock-wi-pi-missing-1',
    workitem_serial: 'FGWH-777',
    workitem_subject: 'Pi Reviewer missing session recovery',
    workitem_type: '需求',
    repo_id: repoId,
    runner: 'codex',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'execute',
    status: 'aborted',
    branch_name: 'main',
    base_branch: 'main',
    worktree_path: repoDir,
    repo_common_dir: repoFp,
    session_id: '',
    test_env_id: envId,
    test_env_name: 'Pi Missing Rev Env',
    test_env_snapshot: '{}',
    test_env_updated_at: now - 5_000,
    cross_state: JSON.stringify({
      crossSessionId: 'xr-pi-missing-1',
      reviewerRunner: 'pi',
      reviewerModel: '',
      reviewerEffort: '',
      autoFix: false,
      untilPass: false,
      maxFixRounds: 1,
      customPrompt: '',
      reviewScope: 'full',
      reviewExecutionMode: 'verify',
      reviewerSessionId: 'codeup-deleted-pi-rev-sid',
      testEnvUpdatedAt: now - 5_000,
      pass: 2,
      stage: 'reviewer',
      lastDiffHash: '',
      lastReviewSummary: '第 1 轮审查摘要',
      lastReviewerActualModel: 'pi',
      lastCoderReply: 'Coder 已修复',
      status: 'interrupted',
      updatedAt: now - 1_000,
    }),
    user_notes: '人工补充高优先级约束-NOTE-888',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now - 5_000,
    updated_at: now - 1_000,
  });

  // Part A: R2-P1-04 & R2-P1-05 — Unsafe Pi env var fails closed BEFORE clearing checkpoint reviewerSessionId
  // and BEFORE leaving behind an erroneous `integrityStatus: 'pending'` lock!
  const prevPiSessionDirEnv = process.env.PI_CODING_AGENT_SESSION_DIR;
  try {
    process.env.PI_CODING_AGENT_SESSION_DIR = path.join(repoDir, 'unsafe-inside-repo');
    await resumeCrossReviewLoopSession(
      runId,
      undefined,
      (runner, execParams) => launchRunnerProcess(runner, execParams),
      { inspectPiSessionTranscriptStatusFn: inspectPiSessionTranscriptStatus }
    );
    await waitForRunIdle(runId);
    const runAfterUnsafe = getRunById(runId);
    const cpAfterUnsafe = getResumableCrossCheckpoint(runAfterUnsafe);
    assert.equal(
      cpAfterUnsafe?.reviewerSessionId,
      'codeup-deleted-pi-rev-sid',
      'unsafe Pi config MUST NOT wipe existing reviewerSessionId'
    );
    assert.notEqual(
      cpAfterUnsafe?.integrityStatus,
      'pending',
      'pre-spawn 403 MUST NOT leave behind a phantom pending integrity lock'
    );
  } finally {
    if (prevPiSessionDirEnv === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = prevPiSessionDirEnv;
  }

  // Part B: With safe Pi config, missing transcript resets reviewerSessionId AND rebuilds full Round 2 context
  let capturedResumeSid = 'UNSET';
  let capturedPrompt = '';
  await resumeCrossReviewLoopSession(
    runId,
    undefined,
    (runner, execParams) =>
      launchRunnerProcess(runner, execParams, (_r, wp) => {
        capturedResumeSid = wp.resumeSessionId || '';
        capturedPrompt = wp.prompt || '';
        const summary = '结论标记：PASS\n\n核验通过';
        wp.onSummary(summary);
        wp.onEvent({ kind: 'message', title: 'Review', content: summary });
        return { abort: () => {}, done: Promise.resolve({ exitCode: 0, summary }) };
      }),
    { inspectPiSessionTranscriptStatusFn: inspectPiSessionTranscriptStatus }
  );
  await waitForRunIdle(runId);

  assert.equal(capturedResumeSid, '', 'missing Pi Reviewer transcript MUST clear stale resumeSessionId');
  assert.ok(
    capturedPrompt.includes('PI_MISSING_SECRET_777'),
    'reset Pi Reviewer session MUST re-inject full testEnv credentials into the fresh prompt'
  );
  assert.ok(
    capturedPrompt.includes('人工补充高优先级约束-NOTE-888') &&
      capturedPrompt.includes('必须严格遵守项目自定义审查规范-RULE-999'),
    'R2-P1-03: reset Round 2 full-scope Reviewer session MUST rebuild user notes and repo rules'
  );
  const events = listRunEvents(runId);
  assert.ok(
    events.some((e) => e.kind === 'system' && e.title.includes('未找到原 Pi Reviewer 会话文件')),
    'system event should inform user that missing Pi Reviewer transcript triggered a fresh session'
  );

  // Part C: R3-P1-04 — Synchronous error WITHOUT `failedBeforeSpawn: true` (e.g. post-spawn event write failure)
  // MUST keep `integrityStatus: 'pending'` fail-closed instead of rolling back!
  const runIdPostSpawnErr = `run-pi-postspawn-${Date.now()}`;
  createRunRecord({
    id: runIdPostSpawnErr,
    workitem_id: 'mock-wi-pi-postspawn',
    workitem_serial: 'FGWH-778',
    workitem_subject: 'Post-spawn throw keeps pending integrity guard',
    workitem_type: '需求',
    repo_id: repoId,
    runner: 'codex',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'main',
    base_branch: 'main',
    worktree_path: repoDir,
    repo_common_dir: repoFp,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now - 5_000,
    updated_at: now - 1_000,
  });
  await startCrossReviewLoopSession(
    {
      runId: runIdPostSpawnErr,
      reviewerRunner: 'pi',
      autoFix: false,
      reviewScope: 'uncommitted',
      reviewExecutionMode: 'verify',
    },
    undefined,
    () => {
      // Throw without `failedBeforeSpawn: true` (simulates post-spawn callback failure)
      throw new Error('simulated post-spawn SQLite write failure');
    }
  );
  await waitForRunIdle(runIdPostSpawnErr);
  const cpAfterPostSpawnErr = getResumableCrossCheckpoint(getRunById(runIdPostSpawnErr));
  assert.equal(
    cpAfterPostSpawnErr?.integrityStatus,
    'pending',
    'R3-P1-04: ambiguous synchronous throw without failedBeforeSpawn MUST stay fail-closed (pending)'
  );
});
