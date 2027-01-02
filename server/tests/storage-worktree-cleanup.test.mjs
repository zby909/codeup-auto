import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const testDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-storage-test-'));
delete process.env.CODEUP_DATA_DIR;
const dbFile = path.join(testDataRoot, 'storage-test.db');
process.env.CODEUP_DB_PATH = dbFile;

const config = await import('../dist/config.js');
const db = await import('../dist/db/index.js');
const gitSvc = await import('../dist/git/service.js');
const storage = await import('../dist/storage/service.js');

let mainRepo = '';
let preciousTarget = '';
let topSymlinkTarget = '';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRunRow(id, repoId, overrides = {}) {
  const now = Date.now();
  return db.createRunRecord({
    id,
    workitem_id: `wi-${id}`,
    workitem_serial: overrides.workitem_serial || `TEST-${id.slice(0, 6).toUpperCase()}`,
    workitem_subject: `Test run ${id}`,
    workitem_type: 'Task',
    repo_id: repoId,
    runner: 'codex',
    model: 'gpt-5',
    effort: 'medium',
    actual_model: 'gpt-5',
    actual_effort: 'medium',
    last_usage: '{}',
    permission_mode: 'balanced',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: overrides.status || 'completed',
    branch_name: overrides.branch_name || '',
    base_branch: 'develop',
    worktree_path: overrides.worktree_path || '',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });
}

before(() => {
  const owner = config.ensureDataDirOwner(db.getDbPath());
  assert.equal(owner.ok, true);

  mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-storage-repo-'));
  git(mainRepo, ['init', '-b', 'develop']);
  git(mainRepo, ['config', 'user.name', 'Test Bot']);
  git(mainRepo, ['config', 'user.email', 'test@example.com']);
  git(mainRepo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(mainRepo, 'index.ts'), 'export const ok = true;\n', 'utf8');
  git(mainRepo, ['add', '.']);
  git(mainRepo, ['commit', '-m', 'init']);

  preciousTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-precious-target-'));
  fs.writeFileSync(path.join(preciousTarget, 'keep-me.txt'), 'NEVER_DELETE_THROUGH_JUNCTION\n', 'utf8');

  topSymlinkTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-top-symlink-target-'));
  fs.writeFileSync(path.join(topSymlinkTarget, 'safe.txt'), 'NEVER_DELETE_TOP_SYMLINK\n', 'utf8');
});

after(() => {
  for (const dir of [mainRepo, preciousTarget, topSymlinkTarget, testDataRoot]) {
    if (!dir) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows SQLite handle cleanup timing
    }
  }
});

test('getStorageOverview classifies worktreeItems and removeStorageWorktree enforces safety rails', async () => {
  const repo = db.upsertRepo({
    id: 'repo-storage-1',
    name: 'storage-test-repo',
    local_path: mainRepo,
    base_branch: 'develop',
    branch_prefix: 'ai/',
    check_command: '',
    codeup_repo_id: '',
    extra_rules: '',
    created_at: Date.now(),
  });

  fs.mkdirSync(config.WORKTREES_DIR, { recursive: true });

  // 1. Broken half-cleaned orphan (NO `.git` at all) + nested junction to preciousTarget
  const brokenName = 'fgwh-543-broken99';
  const brokenPath = path.join(config.WORKTREES_DIR, brokenName);
  fs.mkdirSync(path.join(brokenPath, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(brokenPath, 'big-leftover.bin'), Buffer.alloc(64 * 1024, 0x61));
  const nestedJunction = path.join(brokenPath, 'node_modules');
  fs.symlinkSync(preciousTarget, nestedJunction, process.platform === 'win32' ? 'junction' : 'dir');

  // 2. Legacy pre-registry linked worktree (NOT in worktree-registry.json)
  const legacyRunId = 'ce8b2400dab942d1';
  const legacyName = 'fgwh-543-ce8b24';
  const legacyPath = path.join(config.WORKTREES_DIR, legacyName);
  const legacyBranch = 'ai/fgwh-543-ce8b24';
  git(mainRepo, ['worktree', 'add', '-b', legacyBranch, legacyPath, 'develop']);
  makeRunRow(legacyRunId, repo.id, {
    workitem_serial: 'FGWH-543',
    status: 'completed',
    branch_name: legacyBranch,
    worktree_path: legacyPath,
  });

  // 3. Standalone independent `.git/` repo placed under WORKTREES_DIR — MUST NEVER be deletable
  const standaloneName = 'standalone-precious-repo';
  const standalonePath = path.join(config.WORKTREES_DIR, standaloneName);
  fs.mkdirSync(standalonePath, { recursive: true });
  git(standalonePath, ['init', '-b', 'develop']);
  git(standalonePath, ['config', 'user.name', 'Test Bot']);
  git(standalonePath, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(standalonePath, 'precious.ts'), 'export const precious = 42;\n', 'utf8');
  git(standalonePath, ['add', '.']);
  git(standalonePath, ['commit', '-m', 'keep']);

  // 4. Top-level junction/symlink inside WORKTREES_DIR — MUST NEVER be deletable
  const topLinkName = 'top-level-link-guard';
  const topLinkPath = path.join(config.WORKTREES_DIR, topLinkName);
  fs.symlinkSync(topSymlinkTarget, topLinkPath, process.platform === 'win32' ? 'junction' : 'dir');

  // 5. Properly registered clean completed worktree — MUST be auto-cleanable
  const cleanRunId = 'cleanrun12345678';
  const cleanWt = await gitSvc.createTaskWorktree(repo, 'CLEAN-1', cleanRunId, 'develop');
  const cleanName = path.basename(cleanWt.worktreePath);
  makeRunRow(cleanRunId, repo.id, {
    workitem_serial: 'CLEAN-1',
    status: 'completed',
    branch_name: cleanWt.branchName,
    worktree_path: cleanWt.worktreePath,
  });

  // 6. Active running worktree — MUST NEVER be deletable
  const activeRunId = 'activerun9876543';
  const activeWt = await gitSvc.createTaskWorktree(repo, 'ACT-1', activeRunId, 'develop');
  const activeName = path.basename(activeWt.worktreePath);
  makeRunRow(activeRunId, repo.id, {
    workitem_serial: 'ACT-1',
    status: 'running',
    branch_name: activeWt.branchName,
    worktree_path: activeWt.worktreePath,
  });

  // Inspect storage overview
  const overview = await storage.getStorageOverview();
  const byName = new Map(overview.worktreeItems.map((it) => [it.name, it]));

  assert.equal(overview.worktreeItems.length, 6);
  // Broken orphan is largest (64KB payload) so should be first
  assert.equal(overview.worktreeItems[0].name, brokenName);

  assert.equal(byName.get(brokenName)?.protected, true);
  assert.equal(byName.get(brokenName)?.protectionCode, 'broken_orphan');
  assert.equal(byName.get(brokenName)?.canManualForceDelete, true);

  assert.equal(byName.get(legacyName)?.protected, true);
  assert.equal(byName.get(legacyName)?.protectionCode, 'legacy_unregistered');
  assert.equal(byName.get(legacyName)?.canManualForceDelete, true);
  assert.equal(byName.get(legacyName)?.runId, legacyRunId);
  assert.equal(byName.get(legacyName)?.workitemSerial, 'FGWH-543');
  assert.equal(byName.get(legacyName)?.branchName, legacyBranch);

  assert.equal(byName.get(standaloneName)?.protected, true);
  assert.equal(byName.get(standaloneName)?.protectionCode, 'protected_repo');
  assert.equal(byName.get(standaloneName)?.canManualForceDelete, false);

  assert.equal(byName.get(topLinkName)?.protected, true);
  assert.equal(byName.get(topLinkName)?.protectionCode, 'protected_repo');
  assert.equal(byName.get(topLinkName)?.canManualForceDelete, false);

  assert.equal(byName.get(cleanName)?.protected, false);
  assert.equal(byName.get(cleanName)?.protectionCode, 'cleanable');
  assert.equal(byName.get(cleanName)?.canManualForceDelete, true);

  assert.equal(byName.get(activeName)?.protected, true);
  assert.equal(byName.get(activeName)?.protectionCode, 'active');
  assert.equal(byName.get(activeName)?.canManualForceDelete, false);

  // Automatic GC must ONLY delete the clean registered worktree — NEVER the protected ones!
  const gcRes = await storage.cleanupStorage({ worktrees: true });
  assert.equal(gcRes.removedWorktrees, 1);
  assert.equal(fs.existsSync(cleanWt.worktreePath), false);
  assert.equal(fs.existsSync(brokenPath), true);
  assert.equal(fs.existsSync(legacyPath), true);
  assert.equal(fs.existsSync(standalonePath), true);
  assert.equal(fs.existsSync(activeWt.worktreePath), true);

  // Security rejections for removeStorageWorktree
  for (const badName of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'C:evil']) {
    await assert.rejects(() => storage.removeStorageWorktree(badName), /目录名称无效/);
  }
  await assert.rejects(
    () => storage.removeStorageWorktree(standaloneName),
    /独立 Git 仓库/
  );
  assert.equal(fs.existsSync(path.join(standalonePath, 'precious.ts')), true);

  await assert.rejects(
    () => storage.removeStorageWorktree(topLinkName),
    /顶层符号链接/
  );
  assert.equal(fs.existsSync(path.join(topSymlinkTarget, 'safe.txt')), true);

  await assert.rejects(
    () => storage.removeStorageWorktree(activeName),
    /正在运行中/
  );
  assert.equal(fs.existsSync(activeWt.worktreePath), true);

  // Manual delete of broken_orphan MUST unlink nested junction WITHOUT harming preciousTarget!
  const rmBroken = await storage.removeStorageWorktree(brokenName);
  assert.equal(rmBroken.removed, true);
  assert.equal(rmBroken.name, brokenName);
  assert.ok(rmBroken.freedBytes >= 64 * 1024);
  assert.equal(fs.existsSync(brokenPath), false);
  assert.equal(
    fs.readFileSync(path.join(preciousTarget, 'keep-me.txt'), 'utf8'),
    'NEVER_DELETE_THROUGH_JUNCTION\n',
    'nested junction target MUST remain completely untouched'
  );

  // Manual delete of legacy_unregistered MUST remove worktree, clear DB run worktree_path, and preserve git branch!
  const rmLegacy = await storage.removeStorageWorktree(legacyName);
  assert.equal(rmLegacy.removed, true);
  assert.equal(rmLegacy.name, legacyName);
  assert.equal(fs.existsSync(legacyPath), false);
  assert.equal(db.getRunById(legacyRunId)?.worktree_path, '');

  // Completed scratch testcase run assets must remain protected during cleanupStorage({ runAssets: true }),
  // and deleting a Pi session file must clear the DB run's stale session_id.
  const scratchRunId = 'scratch-keep-1';
  const scratchAssetsDir = path.join(config.RUN_ASSETS_DIR, scratchRunId, 'workspace');
  fs.mkdirSync(scratchAssetsDir, { recursive: true });
  const shotFile = path.join(scratchAssetsDir, 'evidence.png');
  fs.writeFileSync(shotFile, Buffer.alloc(1024, 1));

  const piRunId = 'piclean1';
  fs.mkdirSync(config.PI_SESSIONS_DIR, { recursive: true });
  const piSessionFile = path.join(config.PI_SESSIONS_DIR, `2026-12-14_codeup-${piRunId}-t1.jsonl`);
  fs.writeFileSync(piSessionFile, '{"type":"session"}\n', 'utf8');

  const now = Date.now();
  db.createRunRecord({
    id: scratchRunId,
    workitem_id: 'tc:repo1:tc1',
    workitem_serial: 'JSTC-999',
    workitem_subject: 'Scratch testcase',
    workitem_type: '功能测试',
    repo_id: '__testcase_scratch__',
    runner: 'pi',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'execute',
    status: 'completed',
    branch_name: '',
    base_branch: '',
    worktree_path: scratchAssetsDir,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now - 10_000,
    updated_at: now - 5_000,
  });
  db.createRunRecord({
    id: piRunId,
    workitem_id: 'wi-pi-1',
    workitem_serial: 'FGWH-999',
    workitem_subject: 'Pi completed task',
    workitem_type: '需求',
    repo_id: 'repo-1',
    runner: 'pi',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'execute',
    status: 'completed',
    branch_name: 'feat/x',
    base_branch: 'develop',
    worktree_path: '',
    session_id: `${piRunId}-1`,
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now - 10_000,
    updated_at: now - 5_000,
  });

  const cleanOther = await storage.cleanupStorage({ runAssets: true, piSessions: true });
  assert.equal(fs.existsSync(shotFile), true, 'completed scratch testcase workspace MUST NOT be deleted by runAssets GC');
  assert.equal(cleanOther.removedPiSessions, 1);
  assert.equal(fs.existsSync(piSessionFile), false);
  assert.equal(db.getRunById(piRunId)?.session_id, '', 'deleting Pi session file must clear stale session_id in DB');
  db.deleteRunRecord(scratchRunId);
  db.deleteRunRecord(piRunId);

  // P1-06 + R2-P1-06 + R2-P2-03:
  // 1) Deleting an OLD legacy `.data/pi-sessions/` file MUST NOT wipe a run's live native Pi session_id!
  // 2) Unknown non-workbench `.jsonl` files inside `.data/pi-sessions/` MUST stay protected (never deleted by GC)!
  const piKeepRunId = 'picleankeep1';
  const piKeepNativeSid = `codeup-${piKeepRunId}-t5-native`;
  const piKeepAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-pi-keep-agent-'));
  const prevPiAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  const prevPiSessionDirEnv = process.env.PI_CODING_AGENT_SESSION_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = piKeepAgentDir;
    delete process.env.PI_CODING_AGENT_SESSION_DIR;
    const { encodePiSessionCwdDirName } = await import('../dist/runners/pi.js');
    const nativeDir = path.join(piKeepAgentDir, 'sessions', encodePiSessionCwdDirName(mainRepo));
    fs.mkdirSync(nativeDir, { recursive: true });
    fs.writeFileSync(
      path.join(nativeDir, `2027-01-02T08-00-00-000Z_${piKeepNativeSid}.jsonl`),
      `${JSON.stringify({ type: 'session', version: 3, id: piKeepNativeSid, cwd: mainRepo })}\n`,
      'utf8'
    );
    const oldLegacyFile = path.join(config.PI_SESSIONS_DIR, `2026-12-14_codeup-${piKeepRunId}-t1-old.jsonl`);
    fs.writeFileSync(
      oldLegacyFile,
      `${JSON.stringify({ type: 'session', version: 3, id: `codeup-${piKeepRunId}-t1-old`, cwd: mainRepo })}\n`,
      'utf8'
    );
    const userPersonalFile = path.join(config.PI_SESSIONS_DIR, '2026-01-01_personal-session.jsonl');
    fs.writeFileSync(
      userPersonalFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'personal-session', cwd: mainRepo })}\n`,
      'utf8'
    );
    const old30h = new Date(Date.now() - 30 * 60 * 60 * 1000);
    fs.utimesSync(userPersonalFile, old30h, old30h);
    db.createRunRecord({
      id: piKeepRunId,
      workitem_id: 'wi-pi-keep-1',
      workitem_serial: 'FGWH-998',
      workitem_subject: 'Pi run migrated to native session',
      workitem_type: '需求',
      repo_id: 'repo-1',
      runner: 'pi',
      model: '',
      effort: '',
      actual_model: '',
      actual_effort: '',
      last_usage: '{}',
      permission_mode: 'workspace',
      workspace_mode: 'direct',
      mode: 'execute',
      status: 'completed',
      branch_name: 'feat/keep',
      base_branch: 'develop',
      worktree_path: mainRepo,
      session_id: piKeepNativeSid,
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: now - 10_000,
      updated_at: now - 5_000,
    });
    const cleanKeepRes = await storage.cleanupStorage({ piSessions: true });
    assert.equal(cleanKeepRes.removedPiSessions, 1);
    assert.equal(fs.existsSync(oldLegacyFile), false);
    assert.equal(
      fs.existsSync(userPersonalFile),
      true,
      'non-workbench personal session file inside legacy dir MUST stay protected from GC'
    );
    assert.equal(
      db.getRunById(piKeepRunId)?.session_id,
      piKeepNativeSid,
      'cleaning legacy .data/pi-sessions file MUST preserve live native session_id in DB'
    );
    fs.rmSync(userPersonalFile, { force: true });
    db.deleteRunRecord(piKeepRunId);
  } finally {
    if (prevPiAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiAgentDirEnv;
    if (prevPiSessionDirEnv === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = prevPiSessionDirEnv;
    fs.rmSync(piKeepAgentDir, { recursive: true, force: true });
  }

  const branchVerify = git(mainRepo, ['rev-parse', '--verify', `refs/heads/${legacyBranch}`]);
  assert.ok(branchVerify.length >= 7, 'git branch must be preserved after manual worktree deletion');

  // Clean up test top-level junction safely before after()
  try {
    fs.unlinkSync(topLinkPath);
  } catch {
    fs.rmdirSync(topLinkPath);
  }
});
