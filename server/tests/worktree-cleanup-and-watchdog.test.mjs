import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import express from 'express';
import { tsImport } from 'tsx/esm/api';

const testDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-wt-watchdog-test-'));
delete process.env.CODEUP_DATA_DIR;
const dbFile = path.join(testDataRoot, 'wt-watchdog.db');
process.env.CODEUP_DB_PATH = dbFile;

const config = await import('../dist/config.js');
const db = await import('../dist/db/index.js');
const gitSvc = await import('../dist/git/service.js');
const gitRegistry = await import('../dist/git/worktree-registry.js');
const storage = await import('../dist/storage/service.js');
const { settingsRouter } = await import('../dist/routes/settings.js');
const { runsRouter } = await import('../dist/routes/runs.js');
const detect = await import('../dist/runners/detect.js');
const agy = await import('../dist/runners/agy.js');
const contextSync = await import('../dist/runners/context-sync.js');
const crossReview = await import('../dist/runners/cross-review.js');
const manager = await import('../dist/runners/manager.js');
const runtimeState = await import('../dist/runners/runtime-state.js');
const streamHub = await import('../dist/runners/stream-hub.js');

const runStall = await tsImport('../../web/src/utils/runStall.ts', import.meta.url);
const runContext = await tsImport('../../web/src/utils/runContext.ts', import.meta.url);

const cleanupDirs = [testDataRoot];
const spawnedPids = [];

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function renameSyncRetry(src, dst) {
  const delays = [25, 60, 120, 250, 500];
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      if ((err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') && i < delays.length) {
        const until = Date.now() + delays[i];
        while (Date.now() < until) {
          // brief sync backoff for Windows file handle release after git subprocess exit
        }
        continue;
      }
      throw err;
    }
  }
}

function makeTempRepo(prefix, withGitignore = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  git(dir, ['init', '-b', 'develop']);
  git(dir, ['config', 'user.name', 'Test Bot']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  if (withGitignore) {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n**/node_modules/\n', 'utf8');
  }
  fs.mkdirSync(path.join(dir, 'packages', 'shared'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'packages', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'packages', 'shared', 'keep.ts'), 'export const shared = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'packages', 'ui', 'index.ts'), 'export const ui = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true;\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', `init ${path.basename(dir)}`]);
  return dir;
}

function registerRepo(id, name, localPath) {
  return db.upsertRepo({
    id,
    name,
    local_path: localPath,
    base_branch: 'develop',
    branch_prefix: 'ai/',
    check_command: '',
    codeup_repo_id: '',
    extra_rules: '',
    worktree_deps_mode: 'none',
    created_at: Date.now(),
  });
}

before(() => {
  const owner = config.ensureDataDirOwner(db.getDbPath());
  assert.equal(owner.ok, true);
});

after(() => {
  for (const pid of spawnedPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
  for (const dir of cleanupDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle timing
    }
  }
});

test('cleanupWorktree rejects Git-locked worktrees BEFORE touching junctions or node_modules', async () => {
  const mainRepo = makeTempRepo('codeup-auto-wt-lock-');
  const repo = registerRepo('repo-lock-1', 'lock-repo', mainRepo);
  const wt = await gitSvc.createTaskWorktree(repo, 'LOCK-1', 'runlock123456', 'develop');

  const nmFile = path.join(wt.worktreePath, 'node_modules', '.pnpm', 'pkg', 'index.js');
  fs.mkdirSync(path.dirname(nmFile), { recursive: true });
  fs.writeFileSync(nmFile, 'module.exports = 1;\n', 'utf8');

  git(mainRepo, ['worktree', 'lock', '--reason', 'manual-hold', wt.worktreePath]);

  const resForce = await gitSvc.cleanupWorktree(repo.local_path, wt.worktreePath, wt.branchName, false, {
    force: true,
    expectedRunId: 'runlock123456',
  });
  assert.equal(resForce.removed, false);
  assert.equal(resForce.reason, 'worktree_locked');
  assert.equal(fs.existsSync(nmFile), true, 'locked worktree node_modules MUST NOT be touched');

  git(mainRepo, ['worktree', 'unlock', wt.worktreePath]);
  const resAfterUnlock = await gitSvc.cleanupWorktree(
    repo.local_path,
    wt.worktreePath,
    wt.branchName,
    false,
    { force: true, expectedRunId: 'runlock123456' }
  );
  assert.equal(resAfterUnlock.removed, true);
  assert.equal(fs.existsSync(wt.worktreePath), false);
});

test('P0-03: nested Git repo inside ignored node_modules blocks BOTH preclean AND full cleanupWorktree / removeStorageWorktree', async () => {
  const mainRepo = makeTempRepo('codeup-auto-wt-nested-', true);
  const repo = registerRepo('repo-nested-1', 'nested-repo', mainRepo);
  const wt = await gitSvc.createTaskWorktree(repo, 'NEST-1', 'runnest123456', 'develop');

  const embedded = path.join(wt.worktreePath, 'node_modules', 'embedded-repo');
  fs.mkdirSync(embedded, { recursive: true });
  git(embedded, ['init', '-b', 'main']);
  const preciousFile = path.join(embedded, 'uncommitted.ts');
  fs.writeFileSync(preciousFile, 'export const priceless = true;\n', 'utf8');

  // Full non-force cleanupWorktree MUST block and preserve the embedded Git repo
  const nonForceRes = await gitSvc.cleanupWorktree(
    repo.local_path,
    wt.worktreePath,
    wt.branchName,
    false,
    { force: false, expectedRunId: 'runnest123456' }
  );
  assert.equal(nonForceRes.removed, false);
  assert.equal(nonForceRes.reason, 'nested_git_repo_protected');
  assert.equal(fs.existsSync(preciousFile), true);

  // Manual removeStorageWorktree MUST also refuse with 409
  await assert.rejects(
    () => storage.removeStorageWorktree(path.basename(wt.worktreePath)),
    /嵌套独立 Git 仓库/
  );
  assert.equal(fs.existsSync(preciousFile), true);

  // Remove the embedded repo explicitly, then verify normal cleanup succeeds
  fs.rmSync(embedded, { recursive: true, force: true });
  const afterClean = await gitSvc.cleanupWorktree(
    repo.local_path,
    wt.worktreePath,
    wt.branchName,
    false,
    { force: true, expectedRunId: 'runnest123456' }
  );
  assert.equal(afterClean.removed, true);
});

test('P0-01 + P1-03 + P1-04: half-deleted recovery blocks same-path replacement entity, surfaces adminDir cleanup failure without losing registry, and never prunes unrelated offline worktrees', async () => {
  const mainRepo = makeTempRepo('codeup-auto-wt-recover-', true);
  const repo = registerRepo('repo-recover-1', 'recover-repo', mainRepo);

  // Create an unrelated worktree and take it offline BEFORE creating any new worktrees
  // (verifies createTaskWorktree, cleanupWorktree, and missing-dir retry NEVER run global prune!)
  const offlineWtPath = path.join(os.tmpdir(), `codeup-auto-offline-wt-${Date.now()}`);
  cleanupDirs.push(offlineWtPath);
  git(mainRepo, ['worktree', 'add', '-b', 'ai/offline-keep', offlineWtPath, 'develop']);
  fs.rmSync(offlineWtPath, { recursive: true, force: true });

  const commonDir = await gitSvc.getGitCommonDir(mainRepo);
  const worktreesMetaDir = path.join(commonDir, 'worktrees');
  const offlineAdminEntriesBefore = fs.readdirSync(worktreesMetaDir);
  assert.equal(offlineAdminEntriesBefore.length, 1);

  // 1. P0-01: Original worktree moved aside and replaced with a brand-new dir at the SAME path
  //    during git worktree remove -> entity identity (dev/ino) differs -> MUST NOT delete new dir!
  const wtReplaced = await gitSvc.createTaskWorktree(repo, 'SWAP-1', 'runswap123456', 'develop');
  const movedAsidePath = `${wtReplaced.worktreePath}-moved-aside`;
  cleanupDirs.push(movedAsidePath);
  const newEntityMarker = path.join(wtReplaced.worktreePath, 'new-user-file.txt');

  const swapRes = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtReplaced.worktreePath,
    wtReplaced.branchName,
    false,
    {
      force: true,
      expectedRunId: 'runswap123456',
      runGitRemoveFn: async () => {
        fs.renameSync(wtReplaced.worktreePath, movedAsidePath);
        fs.mkdirSync(wtReplaced.worktreePath, { recursive: true });
        fs.writeFileSync(newEntityMarker, 'BRAND_NEW_ENTITY_KEEP\n', 'utf8');
        return { stdout: '', stderr: 'timed out', exitCode: -1, timedOut: true, executionError: 'timeout' };
      },
    }
  );
  assert.equal(swapRes.removed, false, 'same-path replacement directory MUST NOT be deleted');
  assert.equal(fs.readFileSync(newEntityMarker, 'utf8'), 'BRAND_NEW_ENTITY_KEEP\n');
  assert.ok(gitSvc.getWorktreeRegistryEntry(wtReplaced.worktreePath), 'registry must stay preserved');
  // Restore original for clean teardown
  fs.rmSync(wtReplaced.worktreePath, { recursive: true, force: true });
  fs.renameSync(movedAsidePath, wtReplaced.worktreePath);
  const swapTeardown = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtReplaced.worktreePath,
    wtReplaced.branchName,
    false,
    { force: true, expectedRunId: 'runswap123456' }
  );
  assert.equal(swapTeardown.removed, true);

  // 2. P1-03 + P1-04: Half-deleted timeout where directory removes cleanly, but adminDir removal
  //    fails -> MUST return removed:false, directoryRemoved:true, preserve registry, then succeed on
  //    subsequent missing-dir retry WITHOUT pruning unrelated offline worktree!
  const wtHalf = await gitSvc.createTaskWorktree(repo, 'HALF-1', 'runhalf123456', 'develop');
  const leftoverFile = path.join(wtHalf.worktreePath, 'packages', 'ui', 'leftover.ts');
  fs.writeFileSync(leftoverFile, 'leftover\n', 'utf8');

  const metaFailRes = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtHalf.worktreePath,
    wtHalf.branchName,
    false,
    {
      force: true,
      expectedRunId: 'runhalf123456',
      runGitRemoveFn: async () => {
        fs.unlinkSync(path.join(wtHalf.worktreePath, '.git'));
        return { stdout: '', stderr: 'timed out', exitCode: -1, timedOut: true, executionError: 'timeout' };
      },
      removeAdminDirFn: async () => false,
    }
  );
  assert.equal(metaFailRes.removed, false);
  assert.equal(metaFailRes.directoryRemoved, true);
  assert.equal(metaFailRes.reason, 'worktree_metadata_cleanup_failed');
  assert.equal(fs.existsSync(wtHalf.worktreePath), false);
  assert.ok(
    gitSvc.getWorktreeRegistryEntry(wtHalf.worktreePath),
    'registry MUST NOT be deleted while adminDir still exists'
  );

  // Retry cleanup when directory is already gone: targeted metadata cleanup removes ONLY wtHalf's
  // adminDir and leaves unrelated offline worktree metadata untouched!
  const retryMissingRes = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtHalf.worktreePath,
    wtHalf.branchName,
    false,
    { force: true, expectedRunId: 'runhalf123456' }
  );
  assert.equal(retryMissingRes.removed, true);
  assert.equal(gitSvc.getWorktreeRegistryEntry(wtHalf.worktreePath), null);
  assert.deepEqual(
    fs.readdirSync(worktreesMetaDir),
    offlineAdminEntriesBefore,
    'unrelated offline worktree metadata MUST stay untouched across create/half-delete/missing-dir retry'
  );

  // 3. Timeout while `.git` is STILL linked: MUST NOT fall back to recursive fs.rm!
  const wtLinked = await gitSvc.createTaskWorktree(repo, 'LINKED-1', 'runlink123456', 'develop');
  const linkedRes = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtLinked.worktreePath,
    wtLinked.branchName,
    false,
    {
      force: true,
      expectedRunId: 'runlink123456',
      runGitRemoveFn: async () => ({
        stdout: '',
        stderr: '',
        exitCode: -1,
        timedOut: true,
        executionError: 'timeout',
      }),
    }
  );
  assert.equal(linkedRes.removed, false);
  assert.match(linkedRes.reason || '', /120 秒/);
  assert.equal(fs.existsSync(wtLinked.worktreePath), true);
  assert.equal(gitSvc.inspectWorktreeDotGit(wtLinked.worktreePath), 'linked');
  assert.ok(gitSvc.getWorktreeRegistryEntry(wtLinked.worktreePath));

  const cleanFinally = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtLinked.worktreePath,
    wtLinked.branchName,
    false,
    { force: true, expectedRunId: 'runlink123456' }
  );
  assert.equal(cleanFinally.removed, true);
});

test('P0-02 + P1-01 + P1-02: removeDirSymlinkSafe blocks mid-flight subdir-to-junction swap, never chmods hardlinks, and drains all in-flight workers before rejecting', async () => {
  // P0-02: subdir swapped into junction between parent lstat and entering subdir
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-toctou-target-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-toctou-root-'));
  cleanupDirs.push(targetDir, workDir);
  fs.writeFileSync(path.join(targetDir, 'secret.txt'), 'KEEP_EXTERNAL_TARGET\n', 'utf8');
  const victimSub = path.join(workDir, 'sub-a');
  fs.mkdirSync(victimSub, { recursive: true });
  fs.writeFileSync(path.join(victimSub, 'temp.txt'), 'temp\n', 'utf8');

  await assert.rejects(
    () =>
      gitSvc.removeDirSymlinkSafe(workDir, {
        beforeSubdirEnter: async (subdir) => {
          if (path.basename(subdir) === 'sub-a') {
            fs.rmSync(subdir, { recursive: true, force: true });
            fs.symlinkSync(targetDir, subdir, process.platform === 'win32' ? 'junction' : 'dir');
          }
        },
      }),
    /安全护栏拦截/
  );
  assert.equal(
    fs.readFileSync(path.join(targetDir, 'secret.txt'), 'utf8'),
    'KEEP_EXTERNAL_TARGET\n',
    'external junction target MUST remain completely untouched after mid-flight swap'
  );
  try {
    fs.unlinkSync(victimSub);
  } catch {
    try {
      fs.rmdirSync(victimSub);
    } catch {
      // ignore
    }
  }

  // P1-01: Hardlink unlink EACCES MUST NOT call chmod on shared hardlinks (nlink > 1)
  const hardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-hardlink-'));
  cleanupDirs.push(hardDir);
  const f1 = path.join(hardDir, 'a.txt');
  const f2 = path.join(hardDir, 'b.txt');
  fs.writeFileSync(f1, 'shared\n', 'utf8');
  fs.linkSync(f1, f2);
  let chmodCalledOnHardlink = false;
  await assert.rejects(
    () =>
      gitSvc.removeDirSymlinkSafe(hardDir, {
        retryDelaysMs: [],
        unlinkFileOps: {
          platform: 'win32',
          unlinkFn: async () => {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          },
          chmodFn: async () => {
            chmodCalledOnHardlink = true;
          },
        },
      }),
    /EACCES/
  );
  assert.equal(chmodCalledOnHardlink, false, 'MUST NEVER chmod shared hardlinks (nlink > 1)');

  // P1-02: Concurrent worker failure MUST wait for all in-flight ops to finish BEFORE rejecting
  const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-worker-drain-'));
  cleanupDirs.push(raceDir);
  fs.writeFileSync(path.join(raceDir, '1-fail.txt'), 'x', 'utf8');
  fs.writeFileSync(path.join(raceDir, '2-slow.txt'), 'y', 'utf8');
  let slowFinished = false;
  let settledBeforeSlowDone = false;
  try {
    await gitSvc.removeDirSymlinkSafe(raceDir, {
      concurrency: 2,
      retryDelaysMs: [],
      unlinkFileOps: {
        unlinkFn: async (p) => {
          if (p.endsWith('1-fail.txt')) {
            const err = new Error('FATAL_IO');
            err.code = 'EIO';
            throw err;
          }
          await new Promise((r) => setTimeout(r, 80));
          slowFinished = true;
        },
      },
    });
    assert.fail('expected rejection');
  } catch (err) {
    assert.match(err.message, /FATAL_IO/);
    if (!slowFinished) settledBeforeSlowDone = true;
  }
  assert.equal(
    settledBeforeSlowDone,
    false,
    'removeDirSymlinkSafe MUST wait for all in-flight workers to finish before rejecting'
  );
});

test('precleanUntrackedWorktreeNodeModules cleans pnpm/long-path/symlinks safely while blocking unignored, tracked, and staged-delete dirs', async () => {
  const preciousTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-nm-precious-'));
  cleanupDirs.push(preciousTarget);
  fs.writeFileSync(path.join(preciousTarget, 'precious.txt'), 'DO_NOT_DELETE\n', 'utf8');

  const repoDir = makeTempRepo('codeup-auto-nm-clean-', true);
  const deepDir = path.join(
    repoDir,
    'node_modules',
    '.pnpm',
    '@scope+very-long-package-name-for-windows-path-check@1.2.3_peer+another-long-segment@4.5.6',
    'node_modules',
    '@scope',
    'very-long-package-name-for-windows-path-check',
    'dist',
    'nested-sub-folder-alpha-beta-gamma-delta-epsilon-zeta'
  );
  fs.mkdirSync(gitSvc.toWinExtendedPath(deepDir), { recursive: true });
  fs.writeFileSync(gitSvc.toWinExtendedPath(path.join(deepDir, 'entry.mjs')), 'export default 1;\n', 'utf8');

  const wsNmDir = path.join(repoDir, 'packages', 'ui', 'node_modules', '@ws');
  fs.mkdirSync(wsNmDir, { recursive: true });
  fs.symlinkSync(
    path.join(repoDir, 'packages', 'shared'),
    path.join(wsNmDir, 'shared'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  fs.symlinkSync(
    preciousTarget,
    path.join(repoDir, 'node_modules', 'ext-link'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  const cleanRes = await gitSvc.precleanUntrackedWorktreeNodeModules(repoDir);
  assert.deepEqual(cleanRes.blockedDirs, []);
  assert.ok(cleanRes.removedDirs.includes('packages/ui/node_modules'));
  assert.ok(cleanRes.removedDirs.includes('node_modules'));
  assert.equal(fs.existsSync(path.join(repoDir, 'node_modules')), false);
  assert.equal(fs.readFileSync(path.join(repoDir, 'packages', 'shared', 'keep.ts'), 'utf8'), 'export const shared = 1;\n');
  assert.equal(fs.readFileSync(path.join(preciousTarget, 'precious.txt'), 'utf8'), 'DO_NOT_DELETE\n');

  // Unignored root node_modules MUST be skipped
  const unignoredRepo = makeTempRepo('codeup-auto-nm-unignored-', false);
  const unignoredFile = path.join(unignoredRepo, 'node_modules', 'user-file.js');
  fs.mkdirSync(path.dirname(unignoredFile), { recursive: true });
  fs.writeFileSync(unignoredFile, 'keep me\n', 'utf8');
  const unignoredRes = await gitSvc.precleanUntrackedWorktreeNodeModules(unignoredRepo);
  assert.deepEqual(unignoredRes.removedDirs, []);
  assert.equal(fs.existsSync(unignoredFile), true);

  // Tracked + staged-delete inside ignored node_modules MUST be skipped
  const trackedRepo = makeTempRepo('codeup-auto-nm-tracked-', true);
  const trackedFile = path.join(trackedRepo, 'node_modules', 'tracked.js');
  fs.mkdirSync(path.dirname(trackedFile), { recursive: true });
  fs.writeFileSync(trackedFile, 'tracked\n', 'utf8');
  git(trackedRepo, ['add', '-f', 'node_modules/tracked.js']);
  git(trackedRepo, ['commit', '-m', 'track inside node_modules']);
  assert.deepEqual((await gitSvc.precleanUntrackedWorktreeNodeModules(trackedRepo)).removedDirs, []);
  git(trackedRepo, ['rm', '--cached', 'node_modules/tracked.js']);
  assert.deepEqual((await gitSvc.precleanUntrackedWorktreeNodeModules(trackedRepo)).removedDirs, []);
  assert.equal(fs.existsSync(trackedFile), true);
});

test('P1-06 + P1-07: attachProcessExitCloseFallback preserves full grace period on early post-exit data, handles sync close during destroy, and reports orphanedPipeAfterExit=true for leaked grandchild pipe', async () => {
  // 1. Fake child emitter: graceMs=700, postDataExtendMs=500 -> data at t=20ms yields 520 < 700,
  //    MUST NOT shrink deadline below 700ms; close at t=580ms MUST settle with orphanedPipeAfterExit=false!
  const fakeChild = new EventEmitter();
  fakeChild.stdout = new EventEmitter();
  fakeChild.stderr = new EventEmitter();
  let destroyed = false;
  fakeChild.stdout.destroy = () => {
    destroyed = true;
  };
  fakeChild.stderr.destroy = () => {};

  const fakeOutcome = await new Promise((resolve) => {
    detect.attachProcessExitCloseFallback(
      fakeChild,
      (code, info) => resolve({ code, ...info }),
      { graceMs: 700, maxWaitMs: 1200 }
    );
    fakeChild.emit('exit', 0);
    setTimeout(() => fakeChild.stdout.emit('data', 'chunk-1'), 20);
    setTimeout(() => fakeChild.emit('close', 0), 580);
  });
  assert.equal(fakeOutcome.code, 0);
  assert.equal(fakeOutcome.orphanedPipeAfterExit, false, 'grace period MUST NOT shrink below 700ms on early data');
  assert.equal(destroyed, false);

  // 2. Synchronous `close` emitted inside `stdout.destroy()` during drain timeout MUST STILL report orphanedPipeAfterExit=true
  //    Keep a ref'd guard timer while awaiting the unref'd drainTimer on a pure fake EventEmitter so Node 22 does not exit the event loop early!
  const syncCloseChild = new EventEmitter();
  syncCloseChild.stdout = new EventEmitter();
  syncCloseChild.stderr = new EventEmitter();
  syncCloseChild.stdout.destroy = () => {
    syncCloseChild.emit('close', 0);
  };
  syncCloseChild.stderr.destroy = () => {};
  const syncCloseOutcome = await new Promise((resolve, reject) => {
    const keepAlive = setTimeout(() => reject(new Error('syncCloseChild drain timeout')), 5_000);
    detect.attachProcessExitCloseFallback(
      syncCloseChild,
      (code, info) => {
        clearTimeout(keepAlive);
        resolve({ code, ...info });
      },
      { graceMs: 60, maxWaitMs: 200 }
    );
    syncCloseChild.emit('exit', 0);
  });
  assert.equal(syncCloseOutcome.code, 0);
  assert.equal(syncCloseOutcome.orphanedPipeAfterExit, true, 'sync close during destroy MUST NOT override orphanedPipeAfterExit');

  // 3. Real OS grandchild process inheriting stdout/stderr after parent exits -> must settle quickly with orphanedPipeAfterExit=true
  //    Use synchronous fd=1 write before process.exit(0) so Linux async pipe buffers never drop PID!
  const childScript = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 25000)'], {
      stdio: ['ignore', process.stdout, process.stderr],
      detached: true,
      windowsHide: true,
    });
    fs.writeSync(1, 'GRANDCHILD_PID=' + gc.pid + '\\n');
    gc.unref();
    process.exit(0);
  `;
  const startedAt = Date.now();
  const child = spawn(process.execPath, ['-e', childScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });

  const outcome = await new Promise((resolve, reject) => {
    const keepAlive = setTimeout(() => reject(new Error('grandchild exit-close drain timeout')), 10_000);
    detect.attachProcessExitCloseFallback(
      child,
      (code, info) => {
        clearTimeout(keepAlive);
        resolve({ code, ...info });
      },
      { graceMs: 120, maxWaitMs: 350 }
    );
  });
  const elapsedMs = Date.now() - startedAt;

  const pidMatch = stdout.match(/GRANDCHILD_PID=(\d+)/);
  assert.ok(pidMatch, 'must confirm grandchild process actually spawned');
  spawnedPids.push(Number(pidMatch[1]));

  assert.equal(outcome.code, 0);
  assert.equal(outcome.orphanedPipeAfterExit, true, 'must explicitly report orphanedPipeAfterExit=true');
  assert.ok(elapsedMs < 3_000, `Expected fast settle after child exit, took ${elapsedMs}ms`);
});

test('P1-08 + P1-09 + P1-10 + P1-11: continuous runtime session across stages, old attempt callback isolation, sessionId dedup, duration-only telemetry filter, and AGY thinking redaction + missing step_index', async () => {
  const runId = `run-live-${Date.now()}`;
  const now = Date.now();
  db.createRunRecord({
    id: runId,
    workitem_id: 'wi-live-1',
    workitem_serial: 'LIVE-1',
    workitem_subject: 'Watchdog test',
    workitem_type: 'Task',
    repo_id: 'repo-1',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'running',
    branch_name: 'ai/live-1',
    base_branch: 'develop',
    worktree_path: '',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  // P1-09: Outer runtime session stays continuously alive across multiple child launches (e.g. cross-review stages)
  const outer = runtimeState.beginRunRuntimeSession(runId, '准备双 AI 交叉验证');
  assert.ok(runtimeState.getRunLiveRuntimeSnapshot(runId));

  let resolveA;
  let paramsA;
  let sidCallsA = 0;
  let summaryCallsA = 0;
  let eventCallsA = 0;
  const handleA = contextSync.launchRunnerProcess(
    'agy',
    {
      runId,
      turnIndex: 1,
      worktreePath: testDataRoot,
      mode: 'execute',
      prompt: 'hi',
      imagePaths: [],
      onSessionId: () => {
        sidCallsA += 1;
      },
      onEvent: () => {
        eventCallsA += 1;
      },
      onSummary: () => {
        summaryCallsA += 1;
      },
      onTelemetry: () => {},
      onStreamDelta: () => {},
    },
    (_r, p) => {
      paramsA = p;
      return {
        abort: () => {},
        done: new Promise((res) => {
          resolveA = res;
        }),
      };
    }
  );

  // P1-10: Repeated identical sessionId MUST NOT invoke underlying onSessionId repeatedly
  paramsA.onSessionId('conv-1');
  paramsA.onSessionId('conv-1');
  paramsA.onSessionId('conv-1');
  assert.equal(sidCallsA, 1, 'duplicate sessionId must be deduplicated BEFORE business callback');

  // P1-11: Duration-only telemetry update MUST NOT advance progressSeq
  paramsA.onTelemetry({ actualModel: 'gemini-4-carbon-high', usage: { input_tokens: 100, duration_seconds: 1 } });
  const seqAfterMeaningfulTel = runtimeState.getRunLiveRuntimeSnapshot(runId).progressSeq;
  paramsA.onTelemetry({ actualModel: 'gemini-4-carbon-high', usage: { input_tokens: 100, duration_seconds: 99 } });
  assert.equal(
    runtimeState.getRunLiveRuntimeSnapshot(runId).progressSeq,
    seqAfterMeaningfulTel,
    'duration-only telemetry update must not falsely reset silence timer'
  );

  // P1-11: Same-length different-content stream delta MUST advance progressSeq
  paramsA.onStreamDelta({ stepKey: 's1', text: 'aaaa', done: false });
  const seqAfterFirstStream = runtimeState.getRunLiveRuntimeSnapshot(runId).progressSeq;
  paramsA.onStreamDelta({ stepKey: 's1', text: 'bbbb', done: false });
  assert.ok(runtimeState.getRunLiveRuntimeSnapshot(runId).progressSeq > seqAfterFirstStream);

  // P1-11: Repeated identical stderr event MUST NOT reset silence, while raw onIo updates lastIoMonoMs only
  paramsA.onEvent({ kind: 'tool_result', title: 'stderr', content: 'retrying...', meta: { isStderr: true } });
  const seqAfterFirstStderr = runtimeState.getRunLiveRuntimeSnapshot(runId).progressSeq;
  paramsA.onEvent({ kind: 'tool_result', title: 'stderr', content: 'retrying...', meta: { isStderr: true } });
  assert.equal(runtimeState.getRunLiveRuntimeSnapshot(runId).progressSeq, seqAfterFirstStderr);

  // Finish child A -> outer session MUST remain continuously alive between stages!
  resolveA({ exitCode: 0, summary: 'stage 1 done' });
  await handleA.done;
  assert.ok(
    runtimeState.getRunLiveRuntimeSnapshot(runId),
    'outer runtime session MUST remain alive between child stages'
  );

  // Launch child B
  let resolveB;
  let sidCallsB = 0;
  const handleB = contextSync.launchRunnerProcess(
    'agy',
    {
      runId,
      turnIndex: 2,
      worktreePath: testDataRoot,
      mode: 'execute',
      prompt: 'stage 2',
      imagePaths: [],
      onSessionId: () => {
        sidCallsB += 1;
      },
      onEvent: () => {},
      onSummary: () => {},
    },
    () => ({
      abort: () => {},
      done: new Promise((res) => {
        resolveB = res;
      }),
    })
  );

  // P1-08: Late callbacks from finished child A MUST be completely ignored (zero business side effects!)
  const sidBeforeLate = sidCallsA;
  const sumBeforeLate = summaryCallsA;
  const evBeforeLate = eventCallsA;
  const seqBeforeLate = runtimeState.getRunLiveRuntimeSnapshot(runId).progressSeq;
  paramsA.onSessionId('conv-stale-999');
  paramsA.onSummary('stale summary');
  paramsA.onEvent({ kind: 'message', title: 'stale', content: 'stale' });
  assert.equal(sidCallsA, sidBeforeLate);
  assert.equal(summaryCallsA, sumBeforeLate);
  assert.equal(eventCallsA, evBeforeLate);
  assert.equal(sidCallsB, 0);
  assert.equal(runtimeState.getRunLiveRuntimeSnapshot(runId).progressSeq, seqBeforeLate);

  resolveB({ exitCode: 0, summary: 'stage 2 done' });
  await handleB.done;
  runtimeState.endRunRuntimeSession(runId, outer.sessionToken);
  assert.equal(runtimeState.getRunLiveRuntimeSnapshot(runId), undefined);
  assert.equal(streamHub.sanitizeRunForClient(db.getRunById(runId)).runtime, undefined);
  db.deleteRunRecord(runId);

  // P1-11: AGY thinking redaction BEFORE slicing + missing step_index does not collide across tools
  const secretToken = 'SUPER_SECRET_TOKEN_XYZ_987654321';
  const agyEvents = [];
  const agyProgress = [];
  const proc = agy.createAgyStreamProcessor({
    startedAt: Date.now(),
    concreteModel: 'gemini-4-carbon-high',
    effectiveEffort: 'high',
    redactText: (s) => s.replaceAll(secretToken, '[REDACTED]'),
    onSessionId: () => {},
    onEvent: (ev) => agyEvents.push(ev),
    onProgress: (title) => agyProgress.push(title || ''),
    onSummary: () => {},
  });
  // Place secret right across the 6000-char slice boundary!
  const boundaryThinking = `${'a'.repeat(5990)}${secretToken}tail`;
  proc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, step_type: 'thinking', state: 'DONE', thinking: boundaryThinking },
    })
  );
  const thinkingEv = agyEvents.find((e) => e.kind === 'thinking');
  assert.ok(thinkingEv);
  assert.equal(thinkingEv.content.includes('SUPER_SECRET'), false, 'secret crossing 6000-char boundary must be redacted BEFORE slicing');
  assert.ok(thinkingEv.content.includes('[REDACTED]'));

  // Two distinct tools with missing step_index MUST BOTH emit tool_call and tool_result without colliding on -1
  proc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'RUNNING', tool_name: 'read_file', tool_info: { parameters: { Path: 'a.ts' } } },
    })
  );
  proc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'RUNNING', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'pnpm test' } } },
    })
  );
  assert.equal(agyEvents.filter((e) => e.kind === 'tool_call').length, 2);

  // Ongoing RUNNING tool with >2048-char output: repeated identical output MUST NOT reset silence,
  // while genuinely growing output MUST advance progress!
  proc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 9, step_type: 'tool', state: 'RUNNING', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'pnpm test' } } },
    })
  );
  const progressBeforeOut = agyProgress.length;
  const bigOut = 'x'.repeat(2500);
  proc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 9, step_type: 'tool', state: 'RUNNING', tool_name: 'run_command', tool_info: { output: bigOut } },
    })
  );
  assert.equal(agyProgress.length, progressBeforeOut + 1);
  // Repeating identical >2048-char output MUST NOT advance progress again
  proc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 9, step_type: 'tool', state: 'RUNNING', tool_name: 'run_command', tool_info: { output: bigOut } },
    })
  );
  assert.equal(agyProgress.length, progressBeforeOut + 1, 'identical >2048-char tool output MUST NOT reset stall timer');
  // Appending new output advances progress once
  proc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 9, step_type: 'tool', state: 'RUNNING', tool_name: 'run_command', tool_info: { output: `${bigOut}\nmore` } },
    })
  );
  assert.equal(agyProgress.length, progressBeforeOut + 2);

  // Streamed anonymous thinking & agent_response (missing step_index) MUST accumulate cleanly without fragmenting
  const anonEvents = [];
  const anonProc = agy.createAgyStreamProcessor({
    startedAt: Date.now(),
    concreteModel: 'gemini-4-carbon-high',
    effectiveEffort: 'high',
    onSessionId: () => {},
    onEvent: (ev) => anonEvents.push(ev),
    onSummary: () => {},
  });
  anonProc.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', state: 'ACTIVE', thinking_delta: 'Part1 ' } }));
  anonProc.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', state: 'ACTIVE', thinking_delta: 'Part2' } }));
  anonProc.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', state: 'DONE' } }));
  anonProc.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello ' } }));
  anonProc.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'World' } }));
  anonProc.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE' } }));
  assert.deepEqual(
    anonEvents.filter((e) => e.kind === 'thinking').map((e) => e.content),
    ['Part1 Part2']
  );
  assert.deepEqual(
    anonEvents.filter((e) => e.kind === 'message').map((e) => e.content),
    ['Hello World']
  );
});

test('P1-12 + P1-13: frontend stall watchdog handles server restart (attemptSeq reset), sync staleness suppression, and pre-alert confirmation before notifying', () => {
  const preRestartRun = {
    id: 'r-stall-1',
    workitem_id: 'wi-1',
    workitem_serial: 'FGWH-1471',
    workitem_subject: 'Test stall',
    workitem_type: '缺陷',
    repo_id: 'repo-1',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    mode: 'execute',
    status: 'running',
    branch_name: 'ai/fgwh-1471',
    base_branch: 'develop',
    worktree_path: '/tmp/wt',
    session_id: 's1',
    user_notes: '',
    user_images: [],
    user_attachments: [],
    runtime_revision: 10,
    context_revision: 1,
    verdict_revision: 0,
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: 1000,
    updated_at: 2000,
    runtime: {
      serverInstanceId: 'srv-old',
      attemptId: 'srv-old-35',
      attemptSeq: 35,
      progressSeq: 4,
      silentForMs: 15 * 60 * 1000,
      lastEventTitle: '调用工具: run_command',
    },
  };

  // P1-13: Server restarted -> new serverInstanceId, attemptSeq reset to 1, higher runtime_revision
  // MUST adopt the new post-restart runtime cleanly!
  const postRestartRun = {
    ...preRestartRun,
    runtime_revision: 15,
    updated_at: 5000,
    runtime: {
      serverInstanceId: 'srv-new',
      attemptId: 'srv-new-1',
      attemptSeq: 1,
      progressSeq: 1,
      silentForMs: 500,
      lastEventTitle: '启动 AI 引擎',
    },
  };
  const mergedRestart = runContext.mergeConfirmedRunSnapshot(preRestartRun, postRestartRun);
  assert.equal(mergedRestart.runtime?.serverInstanceId, 'srv-new');
  assert.equal(mergedRestart.runtime?.attemptSeq, 1);
  assert.equal(mergedRestart.runtime?.silentForMs, 500);

  // Authoritative snapshot omitting runtime with higher runtime_revision clears stale runtime
  const clearedRuntimeRun = runContext.mergeConfirmedRunSnapshot(mergedRestart, {
    ...mergedRestart,
    runtime_revision: 16,
    updated_at: 6000,
    runtime: undefined,
  });
  assert.equal(clearedRuntimeRun.runtime, undefined);

  // P1-12: Stale anchor (>6s old) crossing 10min threshold MUST request server confirmation first
  // instead of immediately false-alerting!
  const anchors = new Map();
  const notified = new Set();
  const nineMinFiftyFive = {
    ...postRestartRun,
    runtime: {
      ...postRestartRun.runtime,
      silentForMs: 9 * 60 * 1000 + 55_000,
    },
  };
  runStall.syncRuntimeAnchorFromRun(anchors, nineMinFiftyFive, 10_000);
  const unconfirmedEval = runStall.evaluateStalledRuns({
    runs: [nineMinFiftyFive],
    anchors,
    notifiedKeys: notified,
    nowPerfMs: 20_000, // anchor is 10s old (>6s confirm window), effective silence 10m05s
    lastSuccessfulSyncPerfMs: 10_000,
    serverSyncDegraded: false,
  });
  assert.deepEqual(unconfirmedEval.needsConfirmationRunIds, ['r-stall-1']);
  assert.equal(unconfirmedEval.newNotifications.length, 0);

  // Once server confirms fresh snapshot (anchor age 0ms), notification fires ONCE!
  const confirmedStalled = {
    ...nineMinFiftyFive,
    runtime: {
      ...nineMinFiftyFive.runtime,
      silentForMs: 10 * 60 * 1000 + 5_000,
    },
  };
  runStall.syncRuntimeAnchorFromRun(anchors, confirmedStalled, 20_000);
  const confirmedEval = runStall.evaluateStalledRuns({
    runs: [confirmedStalled],
    anchors,
    notifiedKeys: notified,
    nowPerfMs: 20_000,
    lastSuccessfulSyncPerfMs: 20_000,
    serverSyncDegraded: false,
  });
  assert.equal(confirmedEval.newNotifications.length, 1);
  assert.ok(confirmedEval.stalledByRunId['r-stall-1']);

  // P1-12: If local server sync goes stale (>50s in foreground), suppress stall alerts;
  // while in background tabs (`RUN_SYNC_STALE_BACKGROUND_MS` = 140s), 70s stays healthy so background
  // desktop notifications do NOT flap degraded every minute!
  const staleServerEval = runStall.evaluateStalledRuns({
    runs: [confirmedStalled],
    anchors,
    notifiedKeys: notified,
    nowPerfMs: 90_000, // 70s since lastSuccessfulSyncPerfMs=20_000
    lastSuccessfulSyncPerfMs: 20_000,
    serverSyncDegraded: false,
  });
  assert.equal(staleServerEval.syncStale, true);
  assert.deepEqual(staleServerEval.stalledByRunId, {});

  const bgHealthyEval = runStall.evaluateStalledRuns({
    runs: [confirmedStalled],
    anchors,
    notifiedKeys: notified,
    nowPerfMs: 90_000, // 70s since last sync (< 140s background limit)
    lastSuccessfulSyncPerfMs: 20_000,
    syncStaleLimitMs: runStall.RUN_SYNC_STALE_BACKGROUND_MS,
    serverSyncDegraded: false,
  });
  assert.equal(bgHealthyEval.syncStale, false);
  assert.ok(bgHealthyEval.stalledByRunId['r-stall-1']);

  // Authoritative snapshot omitting runtime at SAME (runtime_revision, updated_at) MUST clear stale runtime & anchor!
  const sameRevCleared = runContext.mergeConfirmedRunSnapshot(
    confirmedStalled,
    { ...confirmedStalled, runtime: undefined },
    { authoritativeSnapshot: true }
  );
  assert.equal(sameRevCleared.runtime, undefined);
  runStall.syncRuntimeAnchorFromRun(anchors, sameRevCleared, 95_000, { authoritativeSnapshot: true });
  assert.equal(anchors.has('r-stall-1'), false);

  // Older stale HTTP snapshot whose incoming.runtime lost to prev.runtime MUST NOT rewind observedPerfMs!
  runStall.syncRuntimeAnchorFromRun(anchors, confirmedStalled, 100_000, { incomingRuntimeWon: true });
  const prevObserved = anchors.get('r-stall-1').observedPerfMs;
  runStall.syncRuntimeAnchorFromRun(anchors, confirmedStalled, 125_000, { incomingRuntimeWon: false });
  assert.equal(anchors.get('r-stall-1').observedPerfMs, prevObserved, 'stale losing snapshot must never rewind observedPerfMs');
});

test('Audit-P0: containsNestedGitEntry completes cleanly on deep (>12) & wide (>16) trees without deadlocking, and canonical adminDir verification succeeds through symlinked repo ancestors', async () => {
  // 1. Deep (12 levels) + wide (16 sibling dirs each with 2 nested child dirs) -> zero deadlock!
  const treeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-deep-wide-'));
  cleanupDirs.push(treeRoot);
  let deepCursor = treeRoot;
  for (let d = 0; d < 12; d++) {
    deepCursor = path.join(deepCursor, `lvl-${d}`);
  }
  fs.mkdirSync(deepCursor, { recursive: true });
  fs.writeFileSync(path.join(deepCursor, 'leaf.txt'), 'ok\n', 'utf8');
  for (let i = 0; i < 16; i++) {
    const branch = path.join(treeRoot, `pkg-${i}`, 'sub-a', 'sub-b');
    fs.mkdirSync(branch, { recursive: true });
    fs.writeFileSync(path.join(branch, 'index.js'), '1\n', 'utf8');
  }

  assert.equal(await gitSvc.containsNestedGitEntry(treeRoot), false);
  fs.mkdirSync(path.join(deepCursor, '.git'), { recursive: true });
  assert.equal(await gitSvc.containsNestedGitEntry(treeRoot), true);
  await gitSvc.removeDirSymlinkSafe(treeRoot);
  assert.equal(fs.existsSync(treeRoot), false);

  // 2. Symlinked ancestor path to repo (mirrors macOS /var -> /private/var or Linux symlinked mount)
  const realBase = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-real-base-'));
  const aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-alias-base-'));
  cleanupDirs.push(realBase, aliasParent);
  const aliasLink = path.join(aliasParent, 'linked-root');
  fs.symlinkSync(realBase, aliasLink, process.platform === 'win32' ? 'junction' : 'dir');

  const realRepo = path.join(realBase, 'repo-main');
  fs.mkdirSync(realRepo, { recursive: true });
  git(realRepo, ['init', '-b', 'develop']);
  git(realRepo, ['config', 'user.name', 'Test Bot']);
  git(realRepo, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(realRepo, 'a.txt'), 'hi\n', 'utf8');
  git(realRepo, ['add', '.']);
  git(realRepo, ['commit', '-m', 'init']);

  const wtDir = path.join(realBase, 'wt-alias-test');
  git(path.join(aliasLink, 'repo-main'), ['worktree', 'add', '-b', 'ai/alias-1', wtDir, 'develop']);
  const canonicalCommonDir = await gitSvc.getGitCommonDir(realRepo);
  const verifiedAdmin = gitSvc.resolveVerifiedWorktreeAdminDir(wtDir, canonicalCommonDir);
  assert.ok(verifiedAdmin, 'resolveVerifiedWorktreeAdminDir MUST succeed even when .git pointer uses symlinked ancestor');

  // Targeted stale cleanup with a non-canonical preferredAdminDir pointing through aliasLink MUST deduplicate & succeed!
  const uncanonicalPreferred = path.join(aliasLink, 'repo-main', '.git', 'worktrees', path.basename(verifiedAdmin));
  fs.rmSync(wtDir, { recursive: true, force: true });
  const staleRes = await gitSvc.removeTargetedStaleAdminDirsForWorktreePath(wtDir, canonicalCommonDir, {
    preferredAdminDir: uncanonicalPreferred,
  });
  assert.equal(staleRes.failed, false);
  assert.equal(staleRes.found, 1);
  assert.equal(staleRes.removed, 1);
  assert.equal(fs.existsSync(verifiedAdmin), false);

  try {
    fs.unlinkSync(aliasLink);
  } catch {
    try {
      fs.rmdirSync(aliasLink);
    } catch {
      // ignore
    }
  }
});

test('R2-P0-01: removeDirSymlinkSafe blocks parent-dir swap AFTER enumeration AND during file unlink retry without touching external target files or modes', async () => {
  // 1. Post-enumeration parent swap right before attempt 0 unlink
  const extDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-postenum-ext1-'));
  const workDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-postenum-root1-'));
  cleanupDirs.push(extDir1, workDir1);
  const extFile1 = path.join(extDir1, 'victim.txt');
  fs.writeFileSync(extFile1, 'EXTERNAL_MUST_SURVIVE_1\n', 'utf8');
  fs.chmodSync(extFile1, 0o444);
  const modeBefore1 = fs.statSync(extFile1).mode;

  const sub1 = path.join(workDir1, 'sub-a');
  fs.mkdirSync(sub1, { recursive: true });
  fs.writeFileSync(path.join(sub1, 'victim.txt'), 'local\n', 'utf8');

  await assert.rejects(
    () =>
      gitSvc.removeDirSymlinkSafe(workDir1, {
        beforeFileUnlink: async (filePath, attempt) => {
          if (attempt === 0 && filePath.endsWith('victim.txt')) {
            fs.rmSync(sub1, { recursive: true, force: true });
            fs.symlinkSync(extDir1, sub1, process.platform === 'win32' ? 'junction' : 'dir');
          }
        },
      }),
    /安全护栏拦截/
  );
  assert.equal(fs.readFileSync(extFile1, 'utf8'), 'EXTERNAL_MUST_SURVIVE_1\n');
  assert.equal(fs.statSync(extFile1).mode, modeBefore1);
  try {
    fs.chmodSync(extFile1, 0o666);
    fs.unlinkSync(sub1);
  } catch {
    try {
      fs.rmdirSync(sub1);
    } catch {
      // ignore
    }
  }

  // 2. Mid-retry parent swap after attempt 0 EACCES (before attempt 1 retry & chmod)
  const extDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-postenum-ext2-'));
  const workDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-postenum-root2-'));
  cleanupDirs.push(extDir2, workDir2);
  const extFile2 = path.join(extDir2, 'retry.txt');
  fs.writeFileSync(extFile2, 'EXTERNAL_MUST_SURVIVE_2\n', 'utf8');
  fs.chmodSync(extFile2, 0o444);
  const modeBefore2 = fs.statSync(extFile2).mode;

  const sub2 = path.join(workDir2, 'sub-b');
  fs.mkdirSync(sub2, { recursive: true });
  fs.writeFileSync(path.join(sub2, 'retry.txt'), 'local-retry\n', 'utf8');

  let chmodCalled = false;
  let unlinkAttempts = 0;
  await assert.rejects(
    () =>
      gitSvc.removeDirSymlinkSafe(workDir2, {
        retryDelaysMs: [10],
        beforeFileChmod: async () => {
          fs.rmSync(sub2, { recursive: true, force: true });
          fs.symlinkSync(extDir2, sub2, process.platform === 'win32' ? 'junction' : 'dir');
        },
        unlinkFileOps: {
          platform: 'win32',
          unlinkFn: async (p) => {
            unlinkAttempts += 1;
            if (unlinkAttempts === 1) {
              const err = new Error('EACCES');
              err.code = 'EACCES';
              throw err;
            }
            return fs.promises.unlink(p);
          },
          chmodFn: async (p, m) => {
            chmodCalled = true;
            return fs.promises.chmod(p, m);
          },
        },
      }),
    /安全护栏拦截/
  );
  assert.equal(chmodCalled, false, 'chmod MUST NOT execute after parent dir was swapped before retry');
  assert.equal(unlinkAttempts, 1, 'second unlink attempt MUST NOT run after parent dir swap');
  assert.equal(fs.readFileSync(extFile2, 'utf8'), 'EXTERNAL_MUST_SURVIVE_2\n');
  assert.equal(fs.statSync(extFile2).mode, modeBefore2);
  try {
    fs.chmodSync(extFile2, 0o666);
    fs.unlinkSync(sub2);
  } catch {
    try {
      fs.rmdirSync(sub2);
    } catch {
      // ignore
    }
  }

  // 3. Swap during retry sleep delay right before attempt 1 unlink after EBUSY on attempt 0
  const extDir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-postenum-ext3-'));
  const workDir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-postenum-root3-'));
  cleanupDirs.push(extDir3, workDir3);
  const extFile3 = path.join(extDir3, 'busy.txt');
  fs.writeFileSync(extFile3, 'EXTERNAL_MUST_SURVIVE_3\n', 'utf8');
  const sub3 = path.join(workDir3, 'sub-c');
  fs.mkdirSync(sub3, { recursive: true });
  fs.writeFileSync(path.join(sub3, 'busy.txt'), 'local-busy\n', 'utf8');

  let busyAttempts = 0;
  await assert.rejects(
    () =>
      gitSvc.removeDirSymlinkSafe(workDir3, {
        retryDelaysMs: [15],
        beforeFileUnlink: async (filePath, attempt) => {
          if (attempt === 1 && filePath.endsWith('busy.txt')) {
            fs.rmSync(sub3, { recursive: true, force: true });
            fs.symlinkSync(extDir3, sub3, process.platform === 'win32' ? 'junction' : 'dir');
          }
        },
        unlinkFileOps: {
          unlinkFn: async (p) => {
            busyAttempts += 1;
            if (busyAttempts === 1) {
              const err = new Error('EBUSY');
              err.code = 'EBUSY';
              throw err;
            }
            return fs.promises.unlink(p);
          },
        },
      }),
    /安全护栏拦截/
  );
  assert.equal(busyAttempts, 1, 'attempt 1 unlink MUST NOT execute after retry-delay parent swap');
  assert.equal(fs.readFileSync(extFile3, 'utf8'), 'EXTERNAL_MUST_SURVIVE_3\n');
  try {
    fs.unlinkSync(sub3);
  } catch {
    try {
      fs.rmdirSync(sub3);
    } catch {
      // ignore
    }
  }
});

test('R2-P0-02: independent nested Git check blocks BOTH cleanupWorktree and removeStorageWorktree even when node_modules has tracked files OR nested repo sits under dist/', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r2-p002-', true);
  fs.appendFileSync(path.join(mainRepo, '.gitignore'), 'dist/\n', 'utf8');
  git(mainRepo, ['add', '.gitignore']);
  git(mainRepo, ['commit', '-m', 'ignore dist']);
  const repo = registerRepo('repo-r2-p002', 'r2-p002-repo', mainRepo);

  // Case A: ignored node_modules contains BOTH a git-tracked file AND a nested Git repo
  const wtMixed = await gitSvc.createTaskWorktree(repo, 'MIX-1', 'runmix123456', 'develop');
  const trackedInNm = path.join(wtMixed.worktreePath, 'node_modules', 'tracked.js');
  fs.mkdirSync(path.dirname(trackedInNm), { recursive: true });
  fs.writeFileSync(trackedInNm, 'export const t = 1;\n', 'utf8');
  git(wtMixed.worktreePath, ['add', '-f', 'node_modules/tracked.js']);
  git(wtMixed.worktreePath, ['commit', '-m', 'track inside node_modules']);

  const nestedInMixedNm = path.join(wtMixed.worktreePath, 'node_modules', 'embedded-sub');
  fs.mkdirSync(nestedInMixedNm, { recursive: true });
  git(nestedInMixedNm, ['init', '-b', 'main']);
  const preciousMixed = path.join(nestedInMixedNm, 'precious.ts');
  fs.writeFileSync(preciousMixed, 'KEEP_MIXED\n', 'utf8');

  const resMixed = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtMixed.worktreePath,
    wtMixed.branchName,
    false,
    { force: true, expectedRunId: 'runmix123456' }
  );
  assert.equal(resMixed.removed, false);
  assert.equal(resMixed.reason, 'nested_git_repo_protected');
  assert.equal(fs.readFileSync(preciousMixed, 'utf8'), 'KEEP_MIXED\n');

  await assert.rejects(
    () => storage.removeStorageWorktree(path.basename(wtMixed.worktreePath)),
    /嵌套独立 Git 仓库/
  );
  assert.equal(fs.readFileSync(preciousMixed, 'utf8'), 'KEEP_MIXED\n');

  // Case B: nested Git repo under ignored `dist/`
  const wtDist = await gitSvc.createTaskWorktree(repo, 'DIST-1', 'rundist123456', 'develop');
  const nestedInDist = path.join(wtDist.worktreePath, 'dist', 'embedded-dist');
  fs.mkdirSync(nestedInDist, { recursive: true });
  git(nestedInDist, ['init', '-b', 'main']);
  const preciousDist = path.join(nestedInDist, 'precious.ts');
  fs.writeFileSync(preciousDist, 'KEEP_DIST\n', 'utf8');

  const resDist = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtDist.worktreePath,
    wtDist.branchName,
    false,
    { force: true, expectedRunId: 'rundist123456' }
  );
  assert.equal(resDist.removed, false);
  assert.equal(resDist.reason, 'nested_git_repo_protected');
  assert.equal(fs.readFileSync(preciousDist, 'utf8'), 'KEEP_DIST\n');

  await assert.rejects(
    () => storage.removeStorageWorktree(path.basename(wtDist.worktreePath)),
    /嵌套独立 Git 仓库/
  );
  assert.equal(fs.readFileSync(preciousDist, 'utf8'), 'KEEP_DIST\n');

  // Clean up test worktrees after removing embedded repos
  fs.rmSync(nestedInMixedNm, { recursive: true, force: true });
  fs.rmSync(nestedInDist, { recursive: true, force: true });
  assert.equal(
    (await gitSvc.cleanupWorktree(repo.local_path, wtMixed.worktreePath, wtMixed.branchName, false, {
      force: true,
      expectedRunId: 'runmix123456',
    })).removed,
    true
  );
  assert.equal(
    (await gitSvc.cleanupWorktree(repo.local_path, wtDist.worktreePath, wtDist.branchName, false, {
      force: true,
      expectedRunId: 'rundist123456',
    })).removed,
    true
  );
});

test('R2-P0-03: removeStorageWorktree `.git missing` branch checks locked adminDir BEFORE deleting any leftover files', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r2-p003-', true);
  const repo = registerRepo('repo-r2-p003', 'r2-p003-repo', mainRepo);
  const wt = await gitSvc.createTaskWorktree(repo, 'ORPH-LOCK-1', 'runorphlock123', 'develop');

  const keepFile = path.join(wt.worktreePath, 'must-remain-intact.ts');
  fs.writeFileSync(keepFile, 'DO_NOT_DELETE_WHEN_LOCKED\n', 'utf8');

  // Lock adminDir in main repo, then simulate half-deleted worktree whose `.git` file already vanished
  git(mainRepo, ['worktree', 'lock', '--reason', 'hold-orphan', wt.worktreePath]);
  fs.unlinkSync(path.join(wt.worktreePath, '.git'));
  assert.equal(gitSvc.inspectWorktreeDotGit(wt.worktreePath), 'missing');

  let caughtErr = null;
  try {
    await storage.removeStorageWorktree(path.basename(wt.worktreePath));
    assert.fail('expected 409 StorageActionError');
  } catch (err) {
    caughtErr = err;
  }
  assert.equal(caughtErr.statusCode, 409);
  assert.match(caughtErr.message, /Git 锁定/);
  assert.equal(
    fs.readFileSync(keepFile, 'utf8'),
    'DO_NOT_DELETE_WHEN_LOCKED\n',
    'leftover files MUST stay completely intact when adminDir is locked'
  );
  assert.ok(gitSvc.getWorktreeRegistryEntry(wt.worktreePath), 'registry MUST remain preserved');

  // Unlock adminDir directly (since `.git` is gone, remove the lock file in adminDir) -> retry succeeds cleanly!
  const regEntry = gitSvc.getWorktreeRegistryEntry(wt.worktreePath);
  fs.unlinkSync(path.join(regEntry.adminDir, 'locked'));
  const retryRes = await storage.removeStorageWorktree(path.basename(wt.worktreePath));
  assert.equal(retryRes.removed, true);
  assert.equal(fs.existsSync(wt.worktreePath), false);
  assert.equal(fs.existsSync(regEntry.adminDir), false);
  assert.equal(gitSvc.getWorktreeRegistryEntry(wt.worktreePath), null);
});

test('R2-P1-01 + R2-P1-02: non-zero git exit with vanished dir preserves registry when adminDir fails, surfaces in getStorageOverview, retries via removeStorageWorktree, and handles partial adminDir missing gitdir', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r2-p101-', true);
  const repo = registerRepo('repo-r2-p101', 'r2-p101-repo', mainRepo);
  const commonDir = await gitSvc.getGitCommonDir(mainRepo);

  // 1. P1-01 on storage.removeStorageWorktree: git exits non-zero AFTER directory already vanished,
  //    while adminDir removal fails -> MUST reject 409 and preserve registry!
  const wt1 = await gitSvc.createTaskWorktree(repo, 'GONE-ERR-1', 'rungoneerr123', 'develop');
  const dirName1 = path.basename(wt1.worktreePath);
  const reg1 = gitSvc.getWorktreeRegistryEntry(wt1.worktreePath);
  assert.ok(reg1?.adminDir && fs.existsSync(reg1.adminDir));

  let err1 = null;
  try {
    await storage.removeStorageWorktree(dirName1, {
      runGitRemoveFn: async () => {
        fs.rmSync(wt1.worktreePath, { recursive: true, force: true });
        return { stdout: '', stderr: 'git failed after rm', exitCode: 1, timedOut: false };
      },
      removeAdminDirFn: async () => false,
    });
    assert.fail('expected 409');
  } catch (err) {
    err1 = err;
  }
  assert.equal(err1.statusCode, 409);
  assert.equal(fs.existsSync(wt1.worktreePath), false);
  assert.equal(fs.existsSync(reg1.adminDir), true, 'adminDir still remains');
  assert.ok(gitSvc.getWorktreeRegistryEntry(wt1.worktreePath), 'registry MUST be kept on metadata cleanup failure');

  // 2. P1-02a: getStorageOverview() surfaces vanished-dir metadata residual, and real removeStorageWorktree() retries it!
  const overviewBefore = await storage.getStorageOverview();
  const residualItem = overviewBefore.worktreeItems.find((w) => w.name === dirName1);
  assert.ok(residualItem, 'getStorageOverview MUST surface vanished worktree with residual adminDir');
  assert.equal(residualItem.canManualForceDelete, true);
  assert.match(residualItem.protectionReason, /残留 Git Worktree 元数据/);

  // While adminDir is locked, real storage retry MUST return 409 and preserve registry
  fs.writeFileSync(path.join(reg1.adminDir, 'locked'), 'locked-for-test\n', 'utf8');
  let lockedRetryErr = null;
  try {
    await storage.removeStorageWorktree(dirName1);
    assert.fail('expected 409 while locked');
  } catch (err) {
    lockedRetryErr = err;
  }
  assert.equal(lockedRetryErr.statusCode, 409);
  assert.ok(gitSvc.getWorktreeRegistryEntry(wt1.worktreePath));

  // Unlock adminDir -> real storage retry cleans adminDir + registry + disappears from overview!
  fs.unlinkSync(path.join(reg1.adminDir, 'locked'));
  const retryOk = await storage.removeStorageWorktree(dirName1);
  assert.equal(retryOk.removed, true);
  assert.equal(fs.existsSync(reg1.adminDir), false);
  assert.equal(gitSvc.getWorktreeRegistryEntry(wt1.worktreePath), null);
  assert.equal(
    retryOk.overview.worktreeItems.some((w) => w.name === dirName1),
    false
  );

  // 3. P1-02b: Partially deleted adminDir missing its `gitdir` file
  //    (a) When owner token is ALSO missing/unverifiable -> MUST fail closed (`failed: true`), NEVER silently succeed!
  const wtPartialBad = await gitSvc.createTaskWorktree(repo, 'PART-BAD-1', 'runpartbad123', 'develop');
  const regPartialBad = gitSvc.getWorktreeRegistryEntry(wtPartialBad.worktreePath);
  fs.rmSync(wtPartialBad.worktreePath, { recursive: true, force: true });
  fs.unlinkSync(path.join(regPartialBad.adminDir, 'gitdir'));
  fs.unlinkSync(path.join(regPartialBad.adminDir, 'codeup-auto-owner'));
  const badPartialRes = await gitSvc.removeTargetedStaleAdminDirsForWorktreePath(
    wtPartialBad.worktreePath,
    commonDir,
    {
      preferredAdminDir: regPartialBad.adminDir,
      expectedOwnerToken: regPartialBad.worktreeToken,
    }
  );
  assert.equal(badPartialRes.failed, true, 'partial adminDir with missing gitdir & no owner token MUST fail closed');
  assert.equal(fs.existsSync(regPartialBad.adminDir), true);
  fs.rmSync(regPartialBad.adminDir, { recursive: true, force: true });
  gitSvc.deleteWorktreeRegistryEntry(wtPartialBad.worktreePath);

  //    (b) When `gitdir` vanished yet `codeup-auto-owner` token matches -> retry finishes removing adminDir!
  const wtPartialGood = await gitSvc.createTaskWorktree(repo, 'PART-OK-1', 'runpartok123', 'develop');
  const regPartialGood = gitSvc.getWorktreeRegistryEntry(wtPartialGood.worktreePath);
  fs.rmSync(wtPartialGood.worktreePath, { recursive: true, force: true });
  fs.unlinkSync(path.join(regPartialGood.adminDir, 'gitdir'));
  const goodPartialRes = await gitSvc.removeTargetedStaleAdminDirsForWorktreePath(
    wtPartialGood.worktreePath,
    commonDir,
    {
      preferredAdminDir: regPartialGood.adminDir,
      expectedOwnerToken: regPartialGood.worktreeToken,
    }
  );
  assert.equal(goodPartialRes.failed, false);
  assert.equal(goodPartialRes.removed, 1);
  assert.equal(fs.existsSync(regPartialGood.adminDir), false);
  gitSvc.deleteWorktreeRegistryEntry(wtPartialGood.worktreePath);

  // 4. P1-01 + P1-02 on cleanupWorktree: non-zero git exit after dir vanished + adminDir cleanup failure
  //    AND missing main repo with remaining recorded adminDir BOTH keep registry intact!
  const wt2 = await gitSvc.createTaskWorktree(repo, 'GONE-CW-2', 'rungonecw123', 'develop');
  const reg2 = gitSvc.getWorktreeRegistryEntry(wt2.worktreePath);
  const cwFailRes = await gitSvc.cleanupWorktree(
    repo.local_path,
    wt2.worktreePath,
    wt2.branchName,
    false,
    {
      force: true,
      expectedRunId: 'rungonecw123',
      runGitRemoveFn: async () => {
        fs.rmSync(wt2.worktreePath, { recursive: true, force: true });
        return { stdout: '', stderr: 'git failed post-rm', exitCode: 1, timedOut: false };
      },
      removeAdminDirFn: async () => false,
    }
  );
  assert.equal(cwFailRes.removed, false);
  assert.equal(cwFailRes.directoryRemoved, true);
  assert.equal(cwFailRes.reason, 'worktree_metadata_cleanup_failed');
  assert.ok(gitSvc.getWorktreeRegistryEntry(wt2.worktreePath));

  // Missing main repo path while recorded adminDir still exists MUST NOT silently drop registry!
  const missingRepoRes = await gitSvc.cleanupWorktree(
    path.join(os.tmpdir(), 'non-existent-repo-path-xyz'),
    wt2.worktreePath,
    wt2.branchName,
    false,
    { force: true, expectedRunId: 'rungonecw123' }
  );
  assert.equal(missingRepoRes.removed, false);
  assert.equal(missingRepoRes.reason, 'worktree_metadata_cleanup_failed');
  assert.ok(gitSvc.getWorktreeRegistryEntry(wt2.worktreePath));

  // Real cleanup with valid repo succeeds cleanly
  const cwFinalOk = await gitSvc.cleanupWorktree(
    repo.local_path,
    wt2.worktreePath,
    wt2.branchName,
    false,
    { force: true, expectedRunId: 'rungonecw123' }
  );
  assert.equal(cwFinalOk.removed, true);
  assert.equal(fs.existsSync(reg2.adminDir), false);
  assert.equal(gitSvc.getWorktreeRegistryEntry(wt2.worktreePath), null);
});

test('R2-P1-03 + R2-P1-04: stale pre-restart HTTP response never rolls back serverInstanceId; AGY anonymous tool RUNNING repeats & stderr/stream_delta noise do not reset silence', async () => {
  // 1. P1-03: New instance SSE `hello` arrives while pre-restart HTTP `listRuns` is in flight
  const tracker = runStall.createServerInstanceTracker();
  assert.equal(runStall.evaluateIncomingServerInstance(tracker, 'srv-A'), 'switched');
  assert.equal(tracker.currentInstanceId, 'srv-A');
  assert.equal(tracker.epoch, 1);

  const inFlightReqEpoch = tracker.epoch; // captured before dispatching HTTP request to srv-A
  // Server restarts -> SSE hello switches live tracker to srv-B
  assert.equal(
    runStall.evaluateIncomingServerInstance(tracker, 'srv-B', { isLiveStreamHello: true }),
    'switched'
  );
  assert.equal(tracker.currentInstanceId, 'srv-B');
  assert.equal(tracker.epoch, 2);

  // Delayed pre-restart HTTP response from srv-A arrives -> MUST be rejected as 'stale'!
  assert.equal(
    runStall.evaluateIncomingServerInstance(tracker, 'srv-A', { requestEpoch: inFlightReqEpoch }),
    'stale'
  );
  assert.equal(tracker.currentInstanceId, 'srv-B', 'stale HTTP response MUST NOT roll back currentInstanceId');
  assert.equal(tracker.epoch, 2);
  // Even a delayed response omitting requestEpoch that carries retired srv-A is rejected as 'stale'
  assert.equal(runStall.evaluateIncomingServerInstance(tracker, 'srv-A'), 'stale');
  // Fresh HTTP response dispatched at epoch 2 with srv-B succeeds
  assert.equal(
    runStall.evaluateIncomingServerInstance(tracker, 'srv-B', { requestEpoch: 2 }),
    'unchanged'
  );

  // 2. P1-04a: AGY anonymous tool (no step_index / step_id) repeated RUNNING frames emit tool_call ONCE
  //    and do NOT call onProgress until output actually changes!
  const anonToolEvents = [];
  const anonToolProgress = [];
  const anonToolProc = agy.createAgyStreamProcessor({
    startedAt: Date.now(),
    concreteModel: 'gemini-4-carbon-high',
    effectiveEffort: 'high',
    onSessionId: () => {},
    onEvent: (ev) => anonToolEvents.push(ev),
    onProgress: (title) => anonToolProgress.push(title || ''),
    onSummary: () => {},
  });
  for (let i = 0; i < 5; i++) {
    anonToolProc.handleLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'RUNNING',
          tool_name: 'run_command',
          tool_info: { parameters: { CommandLine: 'node hung-cdp.js' } },
        },
      })
    );
  }
  assert.equal(
    anonToolEvents.filter((e) => e.kind === 'tool_call').length,
    1,
    'repeated identical anonymous RUNNING tool frames MUST emit only 1 tool_call'
  );
  assert.equal(
    anonToolProgress.length,
    0,
    'repeated identical anonymous RUNNING tool frames MUST NOT trigger onProgress'
  );
  // Growing output DOES trigger real progress once, then DONE closes the step cleanly
  anonToolProc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        state: 'RUNNING',
        tool_name: 'run_command',
        tool_info: { parameters: { CommandLine: 'node hung-cdp.js' }, output: 'line 1\n' },
      },
    })
  );
  assert.equal(anonToolProgress.length, 1);
  anonToolProc.handleLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        state: 'DONE',
        tool_name: 'run_command',
        tool_info: { parameters: { CommandLine: 'node hung-cdp.js' }, output: 'line 1\ndone\n' },
      },
    })
  );
  assert.equal(anonToolEvents.filter((e) => e.kind === 'command').length, 1);

  // 3. P1-04b: Repeated stderr (even without meta) tags progressSuppressed=true, frontend ignores it,
  //    and duplicate unchanged stream_delta snapshots are suppressed!
  const noiseRunId = `run-noise-${Date.now()}`;
  const session = runtimeState.beginRunRuntimeSession(noiseRunId, 'noise test');
  let paramsNoise;
  let resolveNoise;
  const emittedEvents = [];
  const emittedDeltas = [];
  const handleNoise = contextSync.launchRunnerProcess(
    'agy',
    {
      runId: noiseRunId,
      turnIndex: 1,
      worktreePath: testDataRoot,
      mode: 'execute',
      prompt: 'test',
      imagePaths: [],
      onSessionId: () => {},
      onEvent: (ev) => emittedEvents.push(ev),
      onStreamDelta: (chunk) => emittedDeltas.push(chunk),
      onSummary: () => {},
    },
    (_r, p) => {
      paramsNoise = p;
      return {
        abort: () => {},
        done: new Promise((res) => {
          resolveNoise = res;
        }),
      };
    }
  );

  // Repeated stderr WITHOUT meta
  paramsNoise.onEvent({ kind: 'error', title: 'stderr', content: 'retrying socket...' });
  const seqAfter1 = runtimeState.getRunLiveRuntimeSnapshot(noiseRunId).progressSeq;
  paramsNoise.onEvent({ kind: 'error', title: 'stderr', content: 'retrying socket...' });
  assert.equal(runtimeState.getRunLiveRuntimeSnapshot(noiseRunId).progressSeq, seqAfter1);
  assert.equal(emittedEvents.length, 2);
  assert.equal(emittedEvents[0].meta?.progressSuppressed, undefined);
  assert.equal(emittedEvents[1].meta?.progressSuppressed, true);
  assert.equal(
    runStall.shouldEventResetLocalSilence({
      kind: emittedEvents[1].kind,
      meta: JSON.stringify(emittedEvents[1].meta),
    }),
    false,
    'frontend MUST NOT reset silence on progressSuppressed diagnostic event'
  );
  assert.equal(
    runStall.shouldEventResetLocalSilence({
      kind: emittedEvents[0].kind,
      meta: JSON.stringify(emittedEvents[0].meta || {}),
    }),
    true
  );

  // Duplicate unchanged stream_delta suppressed
  paramsNoise.onStreamDelta({ stepKey: 's-1', text: 'same text', done: false });
  const seqAfterDelta1 = runtimeState.getRunLiveRuntimeSnapshot(noiseRunId).progressSeq;
  paramsNoise.onStreamDelta({ stepKey: 's-1', text: 'same text', done: false });
  assert.equal(runtimeState.getRunLiveRuntimeSnapshot(noiseRunId).progressSeq, seqAfterDelta1);
  assert.equal(emittedDeltas.length, 1, 'duplicate unchanged stream_delta MUST NOT be re-emitted');

  resolveNoise({ exitCode: 0, summary: 'ok' });
  await handleNoise.done;
  runtimeState.endRunRuntimeSession(noiseRunId, session.sessionToken);
});

test('R2-P1-05: cross-review async loop initialization throw cleans up activeHandles, activeCrossSessions, runtime session, and settles loopDone', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r2-p105-', true);
  const repo = registerRepo('repo-r2-p105', 'r2-p105-repo', mainRepo);
  const runId = `run-xr-init-err-${Date.now()}`;
  const wt = await gitSvc.createTaskWorktree(repo, 'XR-ERR-1', runId, 'develop');
  // Create a local change so initialDiff is non-empty
  fs.writeFileSync(path.join(wt.worktreePath, 'index.ts'), 'export const ok = "changed";\n', 'utf8');

  const now = Date.now();
  db.createRunRecord({
    id: runId,
    workitem_id: 'wi-xr-err-1',
    workitem_serial: 'XR-ERR-1',
    workitem_subject: 'Cross review init throw test',
    workitem_type: 'Task',
    repo_id: repo.id,
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: wt.branchName,
    base_branch: 'develop',
    worktree_path: wt.worktreePath,
    session_id: '',
    user_notes: '',
    summary: 'done',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  let capturedHandle = null;
  await crossReview.startCrossReviewLoopSession(
    {
      runId,
      reviewerRunner: 'pi',
      reviewExecutionMode: 'static',
      autoFix: false,
    },
    undefined,
    undefined,
    {
      countUserEventsFn: () => {
        capturedHandle = runtimeState.activeHandles.get(runId);
        throw new Error('SYNTHETIC_DB_INIT_BOOM');
      },
    }
  );

  assert.ok(capturedHandle, 'compositeHandle must be registered when init throws');
  const doneOutcome = await Promise.race([
    capturedHandle.done,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('loopDone hung after init throw')), 3000)
    ),
  ]);
  assert.equal(doneOutcome.exitCode, 1);
  assert.match(doneOutcome.error || '', /SYNTHETIC_DB_INIT_BOOM/);
  // Allow finally microtasks to flush
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(runtimeState.activeHandles.has(runId), false, 'activeHandles MUST be cleaned up');
  assert.equal(crossReview.isCrossReviewActive(runId), false, 'activeCrossSessions MUST be cleaned up');
  assert.equal(runtimeState.getRunLiveRuntimeSnapshot(runId), undefined, 'runtime session MUST be ended');
  const finalRun = db.getRunById(runId);
  assert.equal(finalRun.status, 'failed');
  assert.match(finalRun.error_message, /SYNTHETIC_DB_INIT_BOOM/);

  db.deleteRunRecord(runId);
  await gitSvc.cleanupWorktree(repo.local_path, wt.worktreePath, wt.branchName, false, {
    force: true,
    expectedRunId: runId,
  });
});

test('R3-P0-01: real HTTP metadataOnly retry AND regular manual cleanup BOTH refuse to delete a brand-new directory created at the same path', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r3-p001-', true);
  const repo = registerRepo('repo-r3-p001', 'r3-p001-repo', mainRepo);
  const wt = await gitSvc.createTaskWorktree(repo, 'META-HTTP-1', 'runmetahttp123', 'develop');
  const dirName = path.basename(wt.worktreePath);
  const regEntry = gitSvc.getWorktreeRegistryEntry(wt.worktreePath);
  assert.ok(regEntry?.dirEntity?.ino, 'createTaskWorktree MUST persist dirEntity (dev/ino)');
  assert.ok(regEntry?.adminDir && fs.existsSync(regEntry.adminDir));

  // Simulate directory removed while adminDir still remains (move aside instead of deleting so
  // the filesystem can NEVER reuse the original inode when creating brand-new directory B!)
  const movedAsideA = `${wt.worktreePath}-r3-aside`;
  cleanupDirs.push(movedAsideA);
  fs.renameSync(wt.worktreePath, movedAsideA);
  const overviewVanished = await storage.getStorageOverview();
  const vanishedItem = overviewVanished.worktreeItems.find((w) => w.name === dirName);
  assert.ok(vanishedItem, 'vanished worktree with residual adminDir must appear in overview');
  assert.equal(vanishedItem.metadataOnly, true);

  // User creates a brand-new directory B at the exact same path with precious read-only file
  fs.mkdirSync(wt.worktreePath, { recursive: true });
  const newFile = path.join(wt.worktreePath, 'brand-new-dir-b.txt');
  fs.writeFileSync(newFile, 'BRAND_NEW_USER_DIR_B\n', 'utf8');
  fs.chmodSync(newFile, 0o444);
  const modeBefore = fs.statSync(newFile).mode;

  // Mount real settingsRouter on an ephemeral localhost port (never touches 4318)
  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    // 1. Stale HTTP metadataOnly retry click MUST return 409 and keep new directory B completely intact
    const respMetaOnly = await fetch(`http://127.0.0.1:${port}/api/settings/storage/worktree/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: dirName, metadataOnly: true }),
    });
    assert.equal(respMetaOnly.status, 409);
    const bodyMetaOnly = await respMetaOnly.json();
    assert.match(bodyMetaOnly.error, /已出现新的目录或文件/);
    assert.equal(fs.readFileSync(newFile, 'utf8'), 'BRAND_NEW_USER_DIR_B\n');
    assert.equal(fs.statSync(newFile).mode, modeBefore);

    // 2. Even regular manual storage cleanup (`metadataOnly: false`) MUST detect persisted `dirEntity`
    //    mismatch and return 409 WITHOUT deleting new directory B!
    const respRegular = await fetch(`http://127.0.0.1:${port}/api/settings/storage/worktree/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: dirName }),
    });
    assert.equal(respRegular.status, 409);
    const bodyRegular = await respRegular.json();
    assert.match(bodyRegular.error, /实体身份与历史登记的 Worktree 不一致/);
    assert.equal(fs.readFileSync(newFile, 'utf8'), 'BRAND_NEW_USER_DIR_B\n');
    assert.equal(fs.statSync(newFile).mode, modeBefore);

    // Once user moves directory B out of the way, metadataOnly HTTP retry succeeds cleanly!
    fs.chmodSync(newFile, 0o666);
    fs.rmSync(wt.worktreePath, { recursive: true, force: true });
    const respRetryOk = await fetch(`http://127.0.0.1:${port}/api/settings/storage/worktree/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: dirName, metadataOnly: true }),
    });
    assert.equal(respRetryOk.status, 200);
    assert.equal(fs.existsSync(regEntry.adminDir), false);
    assert.equal(gitSvc.getWorktreeRegistryEntry(wt.worktreePath), null);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('R3-P0-02: completely offline main repo (both repo and adminDir ENOENT) protects locked orphan files AND registry across removeStorageWorktree and cleanupWorktree', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r3-offline-', true);
  const offlineBackupPath = `${mainRepo}-offline-moved`;
  cleanupDirs.push(offlineBackupPath);
  const repo = registerRepo('repo-r3-offline', 'r3-offline-repo', mainRepo);

  // Case A: `.git missing` orphan + locked adminDir + main repo completely offline
  const wtMissing = await gitSvc.createTaskWorktree(repo, 'OFF-MISS-1', 'runoffmiss123', 'develop');
  const keepMissing = path.join(wtMissing.worktreePath, 'offline-keep-1.ts');
  fs.writeFileSync(keepMissing, 'KEEP_WHEN_REPO_OFFLINE_1\n', 'utf8');
  git(mainRepo, ['worktree', 'lock', '--reason', 'locked-before-offline', wtMissing.worktreePath]);
  fs.unlinkSync(path.join(wtMissing.worktreePath, '.git'));

  // Case B: `.git linked` worktree + locked adminDir + main repo completely offline
  const wtLinked = await gitSvc.createTaskWorktree(repo, 'OFF-LINK-1', 'runofflink123', 'develop');
  const keepLinked = path.join(wtLinked.worktreePath, 'offline-keep-2.ts');
  fs.writeFileSync(keepLinked, 'KEEP_WHEN_REPO_OFFLINE_2\n', 'utf8');
  git(mainRepo, ['worktree', 'lock', '--reason', 'locked-linked-offline', wtLinked.worktreePath]);

  // Case C: Directory already vanished while main repo is offline -> cleanupWorktree MUST keep registry!
  const wtGone = await gitSvc.createTaskWorktree(repo, 'OFF-GONE-1', 'runoffgone123', 'develop');
  fs.rmSync(wtGone.worktreePath, { recursive: true, force: true });

  // Take entire main repo offline (now BOTH repo.local_path AND all adminDirs return ENOENT!)
  fs.renameSync(mainRepo, offlineBackupPath);
  try {
    let errA = null;
    try {
      await storage.removeStorageWorktree(path.basename(wtMissing.worktreePath));
    } catch (e) {
      errA = e;
    }
    assert.equal(errA?.statusCode, 409, '`.git missing` orphan with offline repo MUST return 409');
    assert.equal(fs.readFileSync(keepMissing, 'utf8'), 'KEEP_WHEN_REPO_OFFLINE_1\n');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtMissing.worktreePath));

    let errB = null;
    try {
      await storage.removeStorageWorktree(path.basename(wtLinked.worktreePath));
    } catch (e) {
      errB = e;
    }
    assert.equal(errB?.statusCode, 409, '`.git linked` orphan with offline repo MUST return 409');
    assert.equal(fs.readFileSync(keepLinked, 'utf8'), 'KEEP_WHEN_REPO_OFFLINE_2\n');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtLinked.worktreePath));

    const cwGoneOffline = await gitSvc.cleanupWorktree(
      repo.local_path,
      wtGone.worktreePath,
      wtGone.branchName,
      false,
      { force: true, expectedRunId: 'runoffgone123' }
    );
    assert.equal(cwGoneOffline.removed, false);
    assert.equal(cwGoneOffline.reason, 'worktree_metadata_cleanup_failed');
    assert.ok(
      gitSvc.getWorktreeRegistryEntry(wtGone.worktreePath),
      'cleanupWorktree MUST NOT delete registry when main repo is offline'
    );

    let errGoneStorage = null;
    try {
      await storage.removeStorageWorktree(path.basename(wtGone.worktreePath), { metadataOnly: true });
    } catch (e) {
      errGoneStorage = e;
    }
    assert.equal(errGoneStorage?.statusCode, 409);
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtGone.worktreePath));
  } finally {
    // Bring main repo back online for clean teardown
    fs.renameSync(offlineBackupPath, mainRepo);
  }

  // Unlock & clean up cleanly now that repo is online
  const regA = gitSvc.getWorktreeRegistryEntry(wtMissing.worktreePath);
  fs.unlinkSync(path.join(regA.adminDir, 'locked'));
  assert.equal((await storage.removeStorageWorktree(path.basename(wtMissing.worktreePath))).removed, true);

  git(mainRepo, ['worktree', 'unlock', wtLinked.worktreePath]);
  assert.equal((await storage.removeStorageWorktree(path.basename(wtLinked.worktreePath))).removed, true);

  assert.equal(
    (await storage.removeStorageWorktree(path.basename(wtGone.worktreePath), { metadataOnly: true }))
      .removed,
    true
  );
});

test('R3-P1-01: real recordAndEmit SSE event (`ev.meta`) keeps silence timer climbing on repeated stderr', async () => {
  const runId = `run-real-sse-${Date.now()}`;
  const now = Date.now();
  db.createRunRecord({
    id: runId,
    workitem_id: 'wi-real-sse',
    workitem_serial: 'SSE-META-1',
    workitem_subject: 'Real SSE meta field test',
    workitem_type: '缺陷',
    repo_id: 'repo-1',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'running',
    branch_name: 'ai/sse-meta-1',
    base_branch: 'develop',
    worktree_path: '',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  const session = runtimeState.beginRunRuntimeSession(runId, 'real sse test');
  const realPersistedEvents = [];
  let params;
  let resolveRun;
  const handle = contextSync.launchRunnerProcess(
    'agy',
    {
      runId,
      turnIndex: 1,
      worktreePath: testDataRoot,
      mode: 'execute',
      prompt: 'test',
      imagePaths: [],
      onSessionId: () => {},
      onEvent: (ev) => {
        // Use the REAL backend recordAndEmit -> SQLite -> SSE RunEventRecord serializer!
        const persisted = streamHub.recordAndEmit(runId, ev);
        realPersistedEvents.push(persisted);
      },
      onSummary: () => {},
    },
    (_r, p) => {
      params = p;
      return {
        abort: () => {},
        done: new Promise((res) => {
          resolveRun = res;
        }),
      };
    }
  );

  // Emit repeated identical stderr through real runner -> context-sync -> recordAndEmit
  params.onEvent({ kind: 'tool_result', title: 'stderr', content: 'waiting for debugger...', meta: { isStderr: true } });
  params.onEvent({ kind: 'tool_result', title: 'stderr', content: 'waiting for debugger...', meta: { isStderr: true } });
  assert.equal(realPersistedEvents.length, 2);

  // Verify the ACTUAL RunEventRecord shape (`ev.meta` JSON string, NOT `meta_json`)
  const [realEv1, realEv2] = realPersistedEvents;
  assert.equal(typeof realEv2.meta, 'string');
  assert.equal(runStall.shouldEventResetLocalSilence(realEv1), true);
  assert.equal(
    runStall.shouldEventResetLocalSilence(realEv2),
    false,
    'real SSE RunEventRecord with progressSuppressed in `ev.meta` MUST NOT reset local silence'
  );

  // Simulate frontend anchor at 10m05s silence receiving `realEv2` over SSE: silence MUST stay >10m!
  const anchors = new Map();
  const notified = new Set();
  const runSnap = {
    ...streamHub.sanitizeRunForClient(db.getRunById(runId)),
    runtime: {
      serverInstanceId: runtimeState.SERVER_INSTANCE_ID,
      attemptId: session.attemptId,
      attemptSeq: session.attemptSeq,
      progressSeq: 2,
      silentForMs: 10 * 60 * 1000 + 5_000,
      lastEventTitle: 'stderr',
    },
  };
  runStall.syncRuntimeAnchorFromRun(anchors, runSnap, 50_000);
  if (runStall.shouldEventResetLocalSilence(realEv2)) {
    runStall.markLocalRunAnchorActivity(anchors, runId, 51_000, realEv2.title);
  }
  const evalAfterNoise = runStall.evaluateStalledRuns({
    runs: [runSnap],
    anchors,
    notifiedKeys: notified,
    nowPerfMs: 51_000,
    lastSuccessfulSyncPerfMs: 51_000,
    serverSyncDegraded: false,
  });
  assert.ok(
    evalAfterNoise.stalledByRunId[runId],
    'repeated stderr MUST NOT clear active stall alert on frontend'
  );

  resolveRun({ exitCode: 0, summary: 'done' });
  await handle.done;
  runtimeState.endRunRuntimeSession(runId, session.sessionToken);
  db.deleteRunRecord(runId);
});

test('R3-P1-02 + R3-P1-03: partial adminDir deletion preserves gitdir+owner token for clean retry; recreateRunWorktree preserves registry when residual metadata is locked', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r3-p102-', true);
  const repo = registerRepo('repo-r3-p102', 'r3-p102-repo', mainRepo);
  const commonDir = await gitSvc.getGitCommonDir(mainRepo);

  // 1. P1-03: Partial adminDir deletion failure on `logs/HEAD` MUST preserve `gitdir` & `codeup-auto-owner`,
  //    then succeed cleanly once the lock is released!
  const wtPartial = await gitSvc.createTaskWorktree(repo, 'ADMIN-PART-1', 'runadminpart123', 'develop');
  // Create a commit inside the worktree so `<adminDir>/logs/HEAD` definitely exists
  fs.writeFileSync(path.join(wtPartial.worktreePath, 'commit-me.txt'), 'hi\n', 'utf8');
  git(wtPartial.worktreePath, ['add', 'commit-me.txt']);
  git(wtPartial.worktreePath, ['commit', '-m', 'add log entry']);
  const regPartial = gitSvc.getWorktreeRegistryEntry(wtPartial.worktreePath);
  const adminLogsHead = path.join(regPartial.adminDir, 'logs', 'HEAD');
  assert.equal(fs.existsSync(adminLogsHead), true, 'adminDir/logs/HEAD must exist');

  fs.rmSync(wtPartial.worktreePath, { recursive: true, force: true });
  const firstFail = await gitSvc.removeVerifiedWorktreeAdminDir(
    regPartial.adminDir,
    wtPartial.worktreePath,
    commonDir,
    {
      expectedOwnerToken: regPartial.worktreeToken,
      retryDelaysMs: [],
      unlinkFileOps: {
        unlinkFn: async (p) => {
          if (p.toLowerCase().endsWith(`${path.sep}logs${path.sep}head`)) {
            const err = new Error('EBUSY_LOGS_HEAD');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.promises.unlink(p);
        },
      },
    }
  );
  assert.equal(firstFail, false);
  assert.equal(
    fs.existsSync(path.join(regPartial.adminDir, 'gitdir')),
    true,
    'gitdir MUST remain intact after partial subdir failure so retry can verify ownership'
  );
  assert.equal(
    fs.existsSync(path.join(regPartial.adminDir, 'codeup-auto-owner')),
    true,
    'codeup-auto-owner MUST remain intact after partial subdir failure'
  );

  // Release busy error -> normal retry succeeds and completely removes adminDir!
  const retryOk = await gitSvc.removeVerifiedWorktreeAdminDir(
    regPartial.adminDir,
    wtPartial.worktreePath,
    commonDir,
    { expectedOwnerToken: regPartial.worktreeToken }
  );
  assert.equal(retryOk, true);
  assert.equal(fs.existsSync(regPartial.adminDir), false);
  gitSvc.deleteWorktreeRegistryEntry(wtPartial.worktreePath);

  // 2. P1-02: Recreate Worktree when residual metadata is locked MUST fail 409 and preserve old registry!
  const runId = `run-recreate-lock-${Date.now()}`;
  const wtRec = await gitSvc.createTaskWorktree(repo, 'REC-LOCK-1', runId, 'develop');
  const regRec = gitSvc.getWorktreeRegistryEntry(wtRec.worktreePath);
  const now = Date.now();
  db.createRunRecord({
    id: runId,
    workitem_id: 'wi-rec-lock',
    workitem_serial: 'REC-LOCK-1',
    workitem_subject: 'Recreate locked metadata test',
    workitem_type: 'Task',
    repo_id: repo.id,
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: wtRec.branchName,
    base_branch: 'develop',
    worktree_path: wtRec.worktreePath,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  // Lock adminDir and remove worktree directory on disk
  git(mainRepo, ['worktree', 'lock', '--reason', 'hold-before-recreate', wtRec.worktreePath]);
  fs.rmSync(wtRec.worktreePath, { recursive: true, force: true });

  let recreateErr = null;
  try {
    await manager.recreateRunWorktree(runId);
    assert.fail('expected 409 when residual metadata is locked');
  } catch (err) {
    recreateErr = err;
  }
  assert.equal(recreateErr.status, 409);
  assert.ok(
    gitSvc.getWorktreeRegistryEntry(wtRec.worktreePath),
    'recreateRunWorktree MUST NOT delete original registry when stale metadata cannot be cleaned'
  );
  assert.equal(fs.existsSync(regRec.adminDir), true);

  // Unlock adminDir -> recreate succeeds cleanly and cleans old metadata (leaving only the single new adminDir)!
  fs.unlinkSync(path.join(regRec.adminDir, 'locked'));
  const recreated = await manager.recreateRunWorktree(runId);
  assert.ok(recreated.worktree.worktreePath && fs.existsSync(recreated.worktree.worktreePath));
  const regRecAfter = gitSvc.getWorktreeRegistryEntry(recreated.worktree.worktreePath);
  assert.ok(regRecAfter && regRecAfter.worktreeToken !== regRec.worktreeToken);
  assert.equal(
    fs.readdirSync(path.join(commonDir, 'worktrees')).length,
    1,
    'old stale adminDir must be removed cleanly before creating the new worktree adminDir'
  );
  assert.equal(
    fs.readFileSync(path.join(regRecAfter.adminDir, 'codeup-auto-owner'), 'utf8').trim(),
    regRecAfter.worktreeToken
  );

  db.deleteRunRecord(runId);
  await gitSvc.cleanupWorktree(repo.local_path, recreated.worktree.worktreePath, recreated.worktree.branchName, false, {
    force: true,
    expectedRunId: runId,
  });
});

test('R3-P1-04 + R3-P1-05 + R3-P1-06: epoch single-flight runs B refresh even with 0 active runs; cross-review pending throw cleans activeHandles; zero-inode rejects deletion', async () => {
  // 1. P1-04: A request in flight -> B SSE hello (0 active runs) -> B actually dispatches & completes refresh!
  const tracker = runStall.createServerInstanceTracker();
  const coordinator = runStall.createEpochSingleFlight();
  assert.equal(runStall.evaluateIncomingServerInstance(tracker, 'srv-A'), 'switched'); // epoch 1

  let resolveFetchA;
  let signalA = null;
  let fetchADispatched = 0;
  let fetchBDispatched = 0;
  let appliedSnapshot = null;

  const dispatchRefresh = (instanceForMock, payload) => {
    const reqEpoch = tracker.epoch;
    return coordinator.run(reqEpoch, async (signal) => {
      if (instanceForMock === 'srv-A') {
        fetchADispatched += 1;
        signalA = signal;
        await new Promise((r) => {
          resolveFetchA = r;
        });
      } else {
        fetchBDispatched += 1;
      }
      if (
        runStall.evaluateIncomingServerInstance(tracker, instanceForMock, {
          requestEpoch: reqEpoch,
        }) === 'stale'
      ) {
        return;
      }
      appliedSnapshot = payload;
    });
  };

  // Start slow refresh for srv-A (epoch 1)
  const promiseA = dispatchRefresh('srv-A', { instance: 'srv-A', runs: [{ id: 'r1', status: 'running' }] });
  assert.equal(fetchADispatched, 1);

  // Server restarts -> SSE hello arrives for srv-B with activeRunIds = []
  const helloOutcome = runStall.evaluateIncomingServerInstance(tracker, 'srv-B', {
    isLiveStreamHello: true,
  });
  assert.equal(helloOutcome, 'switched');
  assert.equal(tracker.epoch, 2);
  coordinator.invalidateBefore(tracker.epoch);
  assert.equal(signalA?.aborted, true, 'old epoch in-flight fetch MUST be aborted on instance switch');

  // Instance B triggers authoritative refresh (even with 0 active runs) -> MUST dispatch a NEW fetch!
  const promiseB = dispatchRefresh('srv-B', { instance: 'srv-B', runs: [{ id: 'r1', status: 'failed' }] });
  assert.notEqual(promiseB, promiseA, 'B refresh MUST NOT piggyback on stale A single-flight Promise');
  await promiseB;
  assert.equal(fetchBDispatched, 1);
  assert.deepEqual(appliedSnapshot, { instance: 'srv-B', runs: [{ id: 'r1', status: 'failed' }] });

  // Delayed A response finally resolves -> ignored as stale; B authoritative snapshot stays intact!
  resolveFetchA();
  await promiseA;
  assert.deepEqual(appliedSnapshot, { instance: 'srv-B', runs: [{ id: 'r1', status: 'failed' }] });

  // 2. P1-05: Throw immediately after `createPendingHandle` (on `getWritableGitRunWorkspaces`) MUST NOT leak activeHandles!
  const mainRepo = makeTempRepo('codeup-auto-r3-p105-', true);
  const repo = registerRepo('repo-r3-p105', 'r3-p105-repo', mainRepo);
  const pendingRunId = `run-xr-pending-err-${Date.now()}`;
  const wtPending = await gitSvc.createTaskWorktree(repo, 'XR-PEND-1', pendingRunId, 'develop');
  fs.writeFileSync(path.join(wtPending.worktreePath, 'index.ts'), 'export const ok = "p105";\n', 'utf8');
  const now = Date.now();
  db.createRunRecord({
    id: pendingRunId,
    workitem_id: 'wi-xr-pend-1',
    workitem_serial: 'XR-PEND-1',
    workitem_subject: 'Pending handle cleanup test',
    workitem_type: 'Task',
    repo_id: repo.id,
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: wtPending.branchName,
    base_branch: 'develop',
    worktree_path: wtPending.worktreePath,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  await assert.rejects(
    () =>
      crossReview.startCrossReviewLoopSession(
        {
          runId: pendingRunId,
          reviewerRunner: 'pi',
          reviewExecutionMode: 'static',
          autoFix: false,
        },
        undefined,
        undefined,
        {
          getWritableGitWorkspacesFn: () => {
            assert.equal(
              runtimeState.activeHandles.has(pendingRunId),
              true,
              'pending handle must already be registered before throw'
            );
            throw new Error('SYNTHETIC_WS_DB_BOOM');
          },
        }
      ),
    /SYNTHETIC_WS_DB_BOOM/
  );
  assert.equal(runtimeState.activeHandles.has(pendingRunId), false, 'pending handle MUST NOT leak on early throw');
  assert.equal(runtimeState.isRunActive(pendingRunId), false);
  db.deleteRunRecord(pendingRunId);
  await gitSvc.cleanupWorktree(repo.local_path, wtPending.worktreePath, wtPending.branchName, false, {
    force: true,
    expectedRunId: pendingRunId,
  });

  // 3. P1-06: Zero-inode (`ino === 0n`) on root OR subdirectory MUST fail closed without deleting files!
  const zeroRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-zero-ino-root-'));
  cleanupDirs.push(zeroRoot);
  const zeroFile1 = path.join(zeroRoot, 'root-keep.txt');
  const zeroSub = path.join(zeroRoot, 'sub-zero');
  const zeroSubFile = path.join(zeroSub, 'sub-keep.txt');
  fs.mkdirSync(zeroSub, { recursive: true });
  fs.writeFileSync(zeroFile1, 'KEEP_ZERO_ROOT\n', 'utf8');
  fs.writeFileSync(zeroSubFile, 'KEEP_ZERO_SUB\n', 'utf8');

  // 3a. Root returns ino === 0n
  await assert.rejects(
    () =>
      gitSvc.removeDirSymlinkSafe(zeroRoot, {
        lstatBigIntFn: async (p) => {
          const st = await fs.promises.lstat(p, { bigint: true });
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
        },
      }),
    /inode 为 0/
  );
  assert.equal(fs.readFileSync(zeroFile1, 'utf8'), 'KEEP_ZERO_ROOT\n');
  assert.equal(fs.readFileSync(zeroSubFile, 'utf8'), 'KEEP_ZERO_SUB\n');

  // 3b. Subdir returns ino === 0n (root has valid ino)
  const zeroRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-zero-ino-sub-'));
  cleanupDirs.push(zeroRoot2);
  const zeroSub2 = path.join(zeroRoot2, 'sub-zero');
  const zeroSubFile2 = path.join(zeroSub2, 'sub-keep-2.txt');
  fs.mkdirSync(zeroSub2, { recursive: true });
  fs.writeFileSync(zeroSubFile2, 'KEEP_ZERO_SUB_2\n', 'utf8');
  await assert.rejects(
    () =>
      gitSvc.removeDirSymlinkSafe(zeroRoot2, {
        lstatBigIntFn: async (p) => {
          const st = await fs.promises.lstat(p, { bigint: true });
          if (p.toLowerCase().endsWith('sub-zero')) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
          }
          return st;
        },
      }),
    /inode 为 0/
  );
  assert.equal(fs.readFileSync(zeroSubFile2, 'utf8'), 'KEEP_ZERO_SUB_2\n');
});

test('R4-P0-01: empty repoCommonDir fallback with adminDir preserved protects missing, linked, and metadataOnly retry when main repo is offline', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r4-p001-', true);
  const offlineBackup = `${mainRepo}-offline-r4`;
  cleanupDirs.push(offlineBackup);
  const repo = registerRepo('repo-r4-p001', 'r4-p001-repo', mainRepo);

  const stripRepoFingerprint = (wtPath) => {
    const reg = gitSvc.getWorktreeRegistryEntry(wtPath);
    assert.ok(reg?.adminDir);
    gitRegistry.recordWorktreeRegistryEntry(wtPath, { ...reg, repoCommonDir: '' });
    return reg;
  };

  // Case A: `.git missing` orphan + empty repoCommonDir + locked adminDir + offline repo
  const wtA = await gitSvc.createTaskWorktree(repo, 'R4-OFF-A', 'runr4offa123', 'develop');
  const keepA = path.join(wtA.worktreePath, 'keep-a.ts');
  fs.writeFileSync(keepA, 'KEEP_R4_OFFLINE_A\n', 'utf8');
  git(mainRepo, ['worktree', 'lock', '--reason', 'hold-a', wtA.worktreePath]);
  const regA = stripRepoFingerprint(wtA.worktreePath);
  fs.unlinkSync(path.join(wtA.worktreePath, '.git'));

  // Case B: `.git linked` worktree + empty repoCommonDir + locked adminDir + offline repo
  const wtB = await gitSvc.createTaskWorktree(repo, 'R4-OFF-B', 'runr4offb123', 'develop');
  const keepB = path.join(wtB.worktreePath, 'keep-b.ts');
  fs.writeFileSync(keepB, 'KEEP_R4_OFFLINE_B\n', 'utf8');
  git(mainRepo, ['worktree', 'lock', '--reason', 'hold-b', wtB.worktreePath]);
  stripRepoFingerprint(wtB.worktreePath);

  // Case C: vanished directory + empty repoCommonDir + adminDir inside offline repo
  const wtC = await gitSvc.createTaskWorktree(repo, 'R4-OFF-C', 'runr4offc123', 'develop');
  stripRepoFingerprint(wtC.worktreePath);
  fs.rmSync(wtC.worktreePath, { recursive: true, force: true });

  // Move entire main repo offline
  fs.renameSync(mainRepo, offlineBackup);
  try {
    let errA = null;
    try {
      await storage.removeStorageWorktree(path.basename(wtA.worktreePath));
    } catch (e) {
      errA = e;
    }
    assert.equal(errA?.statusCode, 409, 'empty-fingerprint missing orphan with offline repo MUST return 409');
    assert.equal(fs.readFileSync(keepA, 'utf8'), 'KEEP_R4_OFFLINE_A\n');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtA.worktreePath));

    let errB = null;
    try {
      await storage.removeStorageWorktree(path.basename(wtB.worktreePath));
    } catch (e) {
      errB = e;
    }
    assert.equal(errB?.statusCode, 409, 'empty-fingerprint linked orphan with offline repo MUST return 409');
    assert.equal(fs.readFileSync(keepB, 'utf8'), 'KEEP_R4_OFFLINE_B\n');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtB.worktreePath));

    // Overview MUST still surface Case C as metadataOnly while repo is offline
    const ovOffline = await storage.getStorageOverview();
    const itemC = ovOffline.worktreeItems.find((w) => w.name === path.basename(wtC.worktreePath));
    assert.ok(itemC && itemC.metadataOnly === true);

    let errC = null;
    try {
      await storage.removeStorageWorktree(path.basename(wtC.worktreePath), { metadataOnly: true });
    } catch (e) {
      errC = e;
    }
    assert.equal(errC?.statusCode, 409, 'empty-fingerprint metadataOnly retry with offline repo MUST return 409');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtC.worktreePath));
  } finally {
    fs.renameSync(offlineBackup, mainRepo);
  }

  // Clean teardown after repo comes back online
  fs.unlinkSync(path.join(regA.adminDir, 'locked'));
  assert.equal((await storage.removeStorageWorktree(path.basename(wtA.worktreePath))).removed, true);
  git(mainRepo, ['worktree', 'unlock', wtB.worktreePath]);
  assert.equal((await storage.removeStorageWorktree(path.basename(wtB.worktreePath))).removed, true);
  assert.equal(
    (await storage.removeStorageWorktree(path.basename(wtC.worktreePath), { metadataOnly: true })).removed,
    true
  );
});

test('R4-P0-02: same-path replacement directory retaining original `.git` pointer file is blocked by BOTH cleanupWorktree and removeStorageWorktree', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r4-p002-', true);
  const repo = registerRepo('repo-r4-p002', 'r4-p002-repo', mainRepo);
  const wt = await gitSvc.createTaskWorktree(repo, 'R4-SWAP-LINK', 'runr4swaplink1', 'develop');
  const originalDotGitContent = fs.readFileSync(path.join(wt.worktreePath, '.git'), 'utf8');

  // Move original worktree A aside (preserving its inode) and place brand-new directory B at same path WITH `.git` pointer!
  const movedAside = `${wt.worktreePath}-moved-aside-r4`;
  cleanupDirs.push(movedAside);
  fs.renameSync(wt.worktreePath, movedAside);
  fs.mkdirSync(wt.worktreePath, { recursive: true });
  fs.writeFileSync(path.join(wt.worktreePath, '.git'), originalDotGitContent, 'utf8');
  const preciousB = path.join(wt.worktreePath, 'new-entity-user-file.ts');
  fs.writeFileSync(preciousB, 'KEEP_NEW_ENTITY_WITH_DOTGIT\n', 'utf8');

  // 1. cleanupWorktree (even with force: true) MUST reject with worktree_entity_mismatch
  const cwRes = await gitSvc.cleanupWorktree(
    repo.local_path,
    wt.worktreePath,
    wt.branchName,
    false,
    { force: true, expectedRunId: 'runr4swaplink1' }
  );
  assert.equal(cwRes.removed, false);
  assert.equal(cwRes.reason, 'worktree_entity_mismatch');
  assert.equal(fs.readFileSync(preciousB, 'utf8'), 'KEEP_NEW_ENTITY_WITH_DOTGIT\n');

  // 2. removeStorageWorktree MUST reject with 409 and preserve new directory B
  let storageErr = null;
  try {
    await storage.removeStorageWorktree(path.basename(wt.worktreePath));
  } catch (e) {
    storageErr = e;
  }
  assert.equal(storageErr?.statusCode, 409);
  assert.match(storageErr?.message || '', /实体身份与历史登记/);
  assert.equal(fs.readFileSync(preciousB, 'utf8'), 'KEEP_NEW_ENTITY_WITH_DOTGIT\n');

  // Restore original worktree A and clean up properly
  fs.rmSync(wt.worktreePath, { recursive: true, force: true });
  fs.renameSync(movedAside, wt.worktreePath);
  const cwOk = await gitSvc.cleanupWorktree(
    repo.local_path,
    wt.worktreePath,
    wt.branchName,
    false,
    { force: true, expectedRunId: 'runr4swaplink1' }
  );
  assert.equal(cwOk.removed, true);
});

test('R4-P1-01 + R4-P1-02 + R4-P1-03 + R4-P1-04: metadataOnly keeps existing ws-* container; recreate blocks repo swap; serial proof & empty-admin rmdir retry; create rolls back on token/registry failure', async () => {
  // 1. P1-01: Multi-workspace metadataOnly retry when parent ws-* container still exists MUST NOT delete container or marker!
  const repoMulti = makeTempRepo('codeup-auto-r4-multi-', true);
  const repoM = registerRepo('repo-r4-multi', 'r4-multi-repo', repoMulti);
  const containerName = `ws-r4-meta-${Date.now()}`;
  const containerDir = path.join(config.WORKTREES_DIR, containerName);
  fs.mkdirSync(containerDir, { recursive: true });
  gitSvc.writeManagedContainerMarker(containerDir, {
    runId: 'run-r4-multi-1',
    workitemSerial: 'R4-MULTI',
  });
  const childWt = await gitSvc.createTaskWorktree(repoM, 'R4-MULTI', 'run-r4-multi-1', 'develop', {
    parentContainerDir: containerDir,
    childDirName: 'repo-a',
    workspaceId: 'ws-child-1',
  });
  const childReg = gitSvc.getWorktreeRegistryEntry(childWt.worktreePath);
  fs.rmSync(childWt.worktreePath, { recursive: true, force: true });

  const metaOnlyContainerRes = await storage.removeStorageWorktree(`${containerName}/repo-a`, {
    metadataOnly: true,
  });
  assert.equal(metaOnlyContainerRes.removed, true);
  assert.equal(fs.existsSync(childReg.adminDir), false);
  assert.equal(
    fs.existsSync(containerDir),
    true,
    'metadataOnly retry MUST NOT delete existing parent ws-* container directory'
  );
  assert.equal(
    fs.existsSync(path.join(containerDir, gitSvc.MANAGED_CONTAINER_MARKER_FILE)),
    true,
    'metadataOnly retry MUST NOT delete container marker file'
  );
  gitSvc.removeEmptyManagedContainerDir(containerDir);

  // 2. P1-02: Original repo A goes offline & a DIFFERENT Git repo B sits at same local_path -> recreateRunWorktree MUST return 409 & preserve old registry!
  const repoOrigA = makeTempRepo('codeup-auto-r4-reca-', true);
  const repoOrigABackup = `${repoOrigA}-aside`;
  cleanupDirs.push(repoOrigABackup);
  const repoA = registerRepo('repo-r4-reca', 'r4-reca-repo', repoOrigA);
  const recRunId = `run-r4-swaprepo-${Date.now()}`;
  const wtRecA = await gitSvc.createTaskWorktree(repoA, 'R4-SWAP-REPO', recRunId, 'develop');
  const now = Date.now();
  db.createRunRecord({
    id: recRunId,
    workitem_id: 'wi-r4-swaprepo',
    workitem_serial: 'R4-SWAP-REPO',
    workitem_subject: 'Repo swap recreate guard',
    workitem_type: 'Task',
    repo_id: repoA.id,
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: wtRecA.branchName,
    base_branch: 'develop',
    worktree_path: wtRecA.worktreePath,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });
  fs.rmSync(wtRecA.worktreePath, { recursive: true, force: true });
  // Move Repo A offline and create an unrelated brand-new Git Repo B at Repo A's exact path!
  fs.renameSync(repoOrigA, repoOrigABackup);
  fs.mkdirSync(repoOrigA, { recursive: true });
  git(repoOrigA, ['init', '-b', 'develop']);
  git(repoOrigA, ['config', 'user.name', 'Other Bot']);
  git(repoOrigA, ['config', 'user.email', 'other@example.com']);
  fs.writeFileSync(path.join(repoOrigA, 'different.txt'), 'different repo\n', 'utf8');
  git(repoOrigA, ['add', '.']);
  git(repoOrigA, ['commit', '-m', 'different root commit']);

  try {
    let swapRecErr = null;
    try {
      await manager.recreateRunWorktree(recRunId);
      assert.fail('expected 409 on repo identity mismatch');
    } catch (e) {
      swapRecErr = e;
    }
    assert.equal(swapRecErr.status, 409);
    assert.match(swapRecErr.message, /身份指纹与原 Worktree 登记(?:或数据库)?记录不一致/);
    assert.ok(
      gitSvc.getWorktreeRegistryEntry(wtRecA.worktreePath),
      'original registry MUST be preserved when a different repo occupies repo.local_path'
    );
  } finally {
    fs.rmSync(repoOrigA, { recursive: true, force: true });
    fs.renameSync(repoOrigABackup, repoOrigA);
  }
  const recAfterRestore = await manager.recreateRunWorktree(recRunId);
  assert.ok(fs.existsSync(recAfterRestore.worktree.worktreePath));
  db.deleteRunRecord(recRunId);
  await gitSvc.cleanupWorktree(
    repoA.local_path,
    recAfterRestore.worktree.worktreePath,
    recAfterRestore.worktree.branchName,
    false,
    { force: true, expectedRunId: recRunId }
  );

  // 3. P1-03: Serial proof deletion (`gitdir` EBUSY keeps BOTH `gitdir` & `codeup-auto-owner`) AND
  //    final `rmdir` EBUSY (empty adminDir with matching persisted `adminDirEntity`) BOTH recover cleanly!
  const repoProof = makeTempRepo('codeup-auto-r4-proof-', true);
  const repoP = registerRepo('repo-r4-proof', 'r4-proof-repo', repoProof);
  const commonProof = await gitSvc.getGitCommonDir(repoProof);

  // 3a. `gitdir` EBUSY -> `codeup-auto-owner` MUST NOT be unlinked before `gitdir` succeeds!
  const wtGitdirBusy = await gitSvc.createTaskWorktree(repoP, 'R4-GD-BUSY', 'runr4gdbusy1', 'develop');
  const regGdBusy = gitSvc.getWorktreeRegistryEntry(wtGitdirBusy.worktreePath);
  assert.ok(regGdBusy?.adminDirEntity?.ino, 'createTaskWorktree MUST persist adminDirEntity');
  fs.rmSync(wtGitdirBusy.worktreePath, { recursive: true, force: true });
  const gdBusyFail = await gitSvc.removeVerifiedWorktreeAdminDir(
    regGdBusy.adminDir,
    wtGitdirBusy.worktreePath,
    commonProof,
    {
      expectedOwnerToken: regGdBusy.worktreeToken,
      retryDelaysMs: [],
      unlinkFileOps: {
        unlinkFn: async (p) => {
          if (path.basename(p).toLowerCase() === 'gitdir') {
            const err = new Error('EBUSY_GITDIR');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.promises.unlink(p);
        },
      },
    }
  );
  assert.equal(gdBusyFail, false);
  assert.equal(fs.existsSync(path.join(regGdBusy.adminDir, 'gitdir')), true);
  assert.equal(
    fs.existsSync(path.join(regGdBusy.adminDir, 'codeup-auto-owner')),
    true,
    'serial deferred deletion MUST NOT unlink codeup-auto-owner while gitdir unlink failed'
  );
  const gdRetryOk = await gitSvc.removeTargetedStaleAdminDirsForWorktreePath(
    wtGitdirBusy.worktreePath,
    commonProof,
    {
      preferredAdminDir: regGdBusy.adminDir,
      expectedOwnerToken: regGdBusy.worktreeToken,
      expectedAdminEntity: regGdBusy.adminDirEntity,
    }
  );
  assert.equal(gdRetryOk.failed, false);
  assert.equal(gdRetryOk.removed, 1);
  assert.equal(fs.existsSync(regGdBusy.adminDir), false);
  gitSvc.deleteWorktreeRegistryEntry(wtGitdirBusy.worktreePath);

  // 3b. Final `rmdir` EBUSY leaves empty adminDir (no gitdir, no token) -> retry with `expectedAdminEntity` succeeds!
  const wtRmdirBusy = await gitSvc.createTaskWorktree(repoP, 'R4-RM-BUSY', 'runr4rmbusy1', 'develop');
  const regRmBusy = gitSvc.getWorktreeRegistryEntry(wtRmdirBusy.worktreePath);
  fs.rmSync(wtRmdirBusy.worktreePath, { recursive: true, force: true });
  const rmBusyFail = await gitSvc.removeVerifiedWorktreeAdminDir(
    regRmBusy.adminDir,
    wtRmdirBusy.worktreePath,
    commonProof,
    {
      expectedOwnerToken: regRmBusy.worktreeToken,
      retryDelaysMs: [],
      unlinkFileOps: {
        rmdirFn: async (p) => {
          if (path.basename(p).toLowerCase() === path.basename(regRmBusy.adminDir).toLowerCase()) {
            const err = new Error('EBUSY_RMDIR_ADMIN');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.promises.rmdir(p);
        },
      },
    }
  );
  assert.equal(rmBusyFail, false);
  assert.equal(fs.existsSync(regRmBusy.adminDir), true);
  assert.equal(fs.readdirSync(regRmBusy.adminDir).length, 0, 'adminDir is now empty after final rmdir EBUSY');
  const emptyRetryOk = await gitSvc.removeTargetedStaleAdminDirsForWorktreePath(
    wtRmdirBusy.worktreePath,
    commonProof,
    {
      preferredAdminDir: regRmBusy.adminDir,
      expectedOwnerToken: regRmBusy.worktreeToken,
      expectedAdminEntity: regRmBusy.adminDirEntity,
    }
  );
  assert.equal(emptyRetryOk.failed, false);
  assert.equal(emptyRetryOk.removed, 1);
  assert.equal(fs.existsSync(regRmBusy.adminDir), false);
  gitSvc.deleteWorktreeRegistryEntry(wtRmdirBusy.worktreePath);

  // 4. P1-04: Owner token OR registry write failure during createTaskWorktree MUST throw and roll back!
  const branchesBeforeFail = git(repoProof, ['branch', '--list']).split('\n').filter(Boolean).length;
  await assert.rejects(
    () =>
      gitSvc.createTaskWorktree(repoP, 'R4-TOK-FAIL', 'runr4tokfail1', 'develop', {
        writeOwnerTokenFn: () => false,
      }),
    /归属令牌失败/
  );
  await assert.rejects(
    () =>
      gitSvc.createTaskWorktree(repoP, 'R4-REG-FAIL', 'runr4regfail1', 'develop', {
        recordRegistryFn: () => false,
      }),
    /登记册失败/
  );
  const branchesAfterFail = git(repoProof, ['branch', '--list']).split('\n').filter(Boolean).length;
  assert.equal(branchesAfterFail, branchesBeforeFail, 'rolled-back createTaskWorktree must not leak branches');
});

test('R4-P1-05 + R4-P1-06: same-epoch hanging untimed refresh is bounded & tightened by watchdog timeout; stale detail epoch skips run merge', async () => {
  // 1. P1-05: Hanging untimed refresh in epoch 1 gets clamped when watchdog requests a tighter 60ms timeout
  const coordinator = runStall.createEpochSingleFlight(10_000);
  let abortedCount = 0;
  const hangPromise = coordinator.run(1, (signal) => {
    return new Promise((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          abortedCount += 1;
          reject(new Error('ABORTED_BY_DEADLINE'));
        },
        { once: true }
      );
    });
  });
  const t0 = Date.now();
  // Watchdog calls same-epoch single-flight with a tighter 60ms deadline -> tightens the hanging request!
  const watchdogReusePromise = coordinator.run(1, async () => 'should-not-run-yet', { timeoutMs: 60 });
  assert.equal(watchdogReusePromise, hangPromise);
  await assert.rejects(() => watchdogReusePromise, /ABORTED_BY_DEADLINE/);
  const elapsed = Date.now() - t0;
  assert.equal(abortedCount, 1);
  assert.ok(elapsed < 1500, `Expected tightened deadline abort promptly, took ${elapsed}ms`);

  // Next watchdog calibration in epoch 1 dispatches fresh request and succeeds!
  const recovered = await coordinator.run(1, async () => 'CALIBRATED_OK', { timeoutMs: 500 });
  assert.equal(recovered, 'CALIBRATED_OK');

  // 2. P1-06: Stale getWorkitemDetail from epoch 1 arriving after epoch 2 restart MUST NOT apply runs
  assert.equal(runStall.shouldApplyWorkitemDetailRuns(1, 2), false);
  assert.equal(runStall.shouldApplyWorkitemDetailRuns(2, 2), true);

  // Also test default finite timeout (NO second tighter call) bounds a hanging refresh!
  const defaultBoundCoord = runStall.createEpochSingleFlight(50);
  let defaultAborted = false;
  const tDef = Date.now();
  await assert.rejects(
    () =>
      defaultBoundCoord.run(1, (signal) => {
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              defaultAborted = true;
              reject(new Error('DEFAULT_TIMEOUT_ABORT'));
            },
            { once: true }
          );
        });
      }),
    /DEFAULT_TIMEOUT_ABORT/
  );
  assert.equal(defaultAborted, true);
  assert.ok(Date.now() - tDef < 1500, 'default finite timeout MUST bound untimed refresh');
});

test('R5-P0-01: empty repoCommonDir + historical adminDir rejects missing, linked, and metadataOnly when original repo path becomes empty dir OR unrelated Git repo B', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r5-p001-', true);
  const offlineBackup = `${mainRepo}-orig-backup`;
  cleanupDirs.push(offlineBackup);
  const repo = registerRepo('repo-r5-p001', 'r5-p001-repo', mainRepo);

  const stripFp = (wtPath) => {
    const reg = gitSvc.getWorktreeRegistryEntry(wtPath);
    assert.ok(reg?.adminDir);
    gitRegistry.recordWorktreeRegistryEntry(wtPath, { ...reg, repoCommonDir: '' });
    return reg;
  };

  const wtMiss = await gitSvc.createTaskWorktree(repo, 'R5-EMP-MISS', 'runr5empmiss1', 'develop');
  const keepMiss = path.join(wtMiss.worktreePath, 'keep-miss.ts');
  fs.writeFileSync(keepMiss, 'KEEP_R5_MISS\n', 'utf8');
  git(mainRepo, ['worktree', 'lock', '--reason', 'locked-miss', wtMiss.worktreePath]);
  const regMiss = stripFp(wtMiss.worktreePath);
  fs.unlinkSync(path.join(wtMiss.worktreePath, '.git'));

  const wtLink = await gitSvc.createTaskWorktree(repo, 'R5-EMP-LINK', 'runr5emplink1', 'develop');
  const keepLink = path.join(wtLink.worktreePath, 'keep-link.ts');
  fs.writeFileSync(keepLink, 'KEEP_R5_LINK\n', 'utf8');
  git(mainRepo, ['worktree', 'lock', '--reason', 'locked-link', wtLink.worktreePath]);
  stripFp(wtLink.worktreePath);

  const wtMeta = await gitSvc.createTaskWorktree(repo, 'R5-EMP-META', 'runr5empmeta1', 'develop');
  stripFp(wtMeta.worktreePath);
  fs.rmSync(wtMeta.worktreePath, { recursive: true, force: true });

  // Move original Repo A aside
  fs.renameSync(mainRepo, offlineBackup);
  try {
    const assertAllThreeBlocked = async (label) => {
      let e1 = null;
      try {
        await storage.removeStorageWorktree(path.basename(wtMiss.worktreePath));
      } catch (e) {
        e1 = e;
      }
      assert.equal(e1?.statusCode, 409, `${label}: missing orphan MUST return 409`);
      assert.equal(fs.readFileSync(keepMiss, 'utf8'), 'KEEP_R5_MISS\n');
      assert.ok(gitSvc.getWorktreeRegistryEntry(wtMiss.worktreePath));

      let e2 = null;
      try {
        await storage.removeStorageWorktree(path.basename(wtLink.worktreePath));
      } catch (e) {
        e2 = e;
      }
      assert.equal(e2?.statusCode, 409, `${label}: linked orphan MUST return 409`);
      assert.equal(fs.readFileSync(keepLink, 'utf8'), 'KEEP_R5_LINK\n');
      assert.ok(gitSvc.getWorktreeRegistryEntry(wtLink.worktreePath));

      const ov = await storage.getStorageOverview();
      const metaItem = ov.worktreeItems.find((w) => w.name === path.basename(wtMeta.worktreePath));
      assert.ok(metaItem && metaItem.metadataOnly === true, `${label}: overview must surface unverified metadata`);

      let e3 = null;
      try {
        await storage.removeStorageWorktree(path.basename(wtMeta.worktreePath), { metadataOnly: true });
      } catch (e) {
        e3 = e;
      }
      assert.equal(e3?.statusCode, 409, `${label}: metadataOnly retry MUST return 409`);
      assert.ok(gitSvc.getWorktreeRegistryEntry(wtMeta.worktreePath));
    };

    // Scenario 1: Empty placeholder directory exists at Repo A's original path
    fs.mkdirSync(mainRepo, { recursive: true });
    await assertAllThreeBlocked('empty-placeholder-dir');

    // Scenario 2: Unrelated brand-new Git Repo B exists at Repo A's original path
    git(mainRepo, ['init', '-b', 'develop']);
    git(mainRepo, ['config', 'user.name', 'Repo B']);
    git(mainRepo, ['config', 'user.email', 'b@example.com']);
    fs.writeFileSync(path.join(mainRepo, 'b.txt'), 'repo-b\n', 'utf8');
    git(mainRepo, ['add', '.']);
    git(mainRepo, ['commit', '-m', 'init repo B']);
    await assertAllThreeBlocked('unrelated-repo-b');
  } finally {
    fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.renameSync(offlineBackup, mainRepo);
  }

  // Restore original Repo A & clean up cleanly
  fs.unlinkSync(path.join(regMiss.adminDir, 'locked'));
  assert.equal((await storage.removeStorageWorktree(path.basename(wtMiss.worktreePath))).removed, true);
  git(mainRepo, ['worktree', 'unlock', wtLink.worktreePath]);
  assert.equal((await storage.removeStorageWorktree(path.basename(wtLink.worktreePath))).removed, true);
  assert.equal(
    (await storage.removeStorageWorktree(path.basename(wtMeta.worktreePath), { metadataOnly: true })).removed,
    true
  );
});

test('R5-P0-02: corrupt or unreadable worktree-registry.json NEVER degrades to legacy cleanup or overwrites registry', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r5-corrupt-', true);
  const repo = registerRepo('repo-r5-corrupt', 'r5-corrupt-repo', mainRepo);
  const runId = `runr5corrupt1`;
  const wt = await gitSvc.createTaskWorktree(repo, 'R5-CORR', runId, 'develop');
  const origDotGit = fs.readFileSync(path.join(wt.worktreePath, '.git'), 'utf8');

  const now = Date.now();
  db.createRunRecord({
    id: runId,
    workitem_id: 'wi-r5-corr',
    workitem_serial: 'R5-CORR',
    workitem_subject: 'Corrupt registry guard',
    workitem_type: 'Task',
    repo_id: repo.id,
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: wt.branchName,
    base_branch: 'develop',
    worktree_path: wt.worktreePath,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  // Move original Worktree A aside and create replacement directory B at the same path WITH `.git` pointer
  const movedAsideA = `${wt.worktreePath}-r5-aside`;
  cleanupDirs.push(movedAsideA);
  fs.renameSync(wt.worktreePath, movedAsideA);
  fs.mkdirSync(wt.worktreePath, { recursive: true });
  fs.writeFileSync(path.join(wt.worktreePath, '.git'), origDotGit, 'utf8');
  const userFileB = path.join(wt.worktreePath, 'must-keep-corrupt.ts');
  fs.writeFileSync(userFileB, 'KEEP_WHEN_REGISTRY_CORRUPT\n', 'utf8');

  const regFilePath = path.join(config.DATA_DIR, 'worktree-registry.json');
  const validRegistryBackup = fs.readFileSync(regFilePath, 'utf8');

  // Mount real runsRouter on ephemeral port to verify HTTP `/api/runs/:id/cleanup-worktree` cannot fall back to legacy!
  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    for (const mode of ['corrupt-json', 'read-error-dir']) {
      if (mode === 'corrupt-json') {
        fs.writeFileSync(regFilePath, '{ broken-json !!!', 'utf8');
      } else {
        fs.rmSync(regFilePath, { recursive: true, force: true });
        fs.mkdirSync(regFilePath, { recursive: true }); // triggers EISDIR read error cross-platform
      }

      // 1. Manual storage cleanup MUST reject with 409 and keep directory B intact
      let storageErr = null;
      try {
        await storage.removeStorageWorktree(path.basename(wt.worktreePath));
      } catch (e) {
        storageErr = e;
      }
      assert.equal(storageErr?.statusCode, 409, `${mode}: removeStorageWorktree MUST fail closed`);
      assert.equal(fs.readFileSync(userFileB, 'utf8'), 'KEEP_WHEN_REGISTRY_CORRUPT\n');

      // 2. Run HTTP cleanup endpoint (`POST /api/runs/:id/cleanup`) MUST reject 409 and NOT bypass via legacy filename suffix
      const httpResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deleteBranch: false }),
      });
      assert.equal(httpResp.status, 409, `${mode}: runsRouter cleanup MUST reject 409`);
      assert.equal(fs.readFileSync(userFileB, 'utf8'), 'KEEP_WHEN_REGISTRY_CORRUPT\n');

      // 3. Creating a new worktree MUST fail closed WITHOUT overwriting the corrupt registry file!
      await assert.rejects(
        () => gitSvc.createTaskWorktree(repo, 'R5-NEW-FAIL', 'runr5newfail1', 'develop'),
        /登记册.*损坏或不可读/
      );
      if (mode === 'corrupt-json') {
        assert.equal(fs.readFileSync(regFilePath, 'utf8'), '{ broken-json !!!');
      } else {
        assert.equal(fs.lstatSync(regFilePath).isDirectory(), true);
      }
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(regFilePath, { recursive: true, force: true });
    fs.writeFileSync(regFilePath, validRegistryBackup, 'utf8');
  }

  // After restoring valid registry, entity mismatch still blocks deleting B!
  let afterRestoreErr = null;
  try {
    await storage.removeStorageWorktree(path.basename(wt.worktreePath));
  } catch (e) {
    afterRestoreErr = e;
  }
  assert.equal(afterRestoreErr?.statusCode, 409);
  assert.equal(fs.readFileSync(userFileB, 'utf8'), 'KEEP_WHEN_REGISTRY_CORRUPT\n');

  // Restore original Worktree A and tear down cleanly
  fs.rmSync(wt.worktreePath, { recursive: true, force: true });
  fs.renameSync(movedAsideA, wt.worktreePath);
  db.deleteRunRecord(runId);
  assert.equal(
    (await gitSvc.cleanupWorktree(repo.local_path, wt.worktreePath, wt.branchName, false, {
      force: true,
      expectedRunId: runId,
    })).removed,
    true
  );
});

test('R5-P1-01 + R5-P1-02: non-metadataOnly child delete preserves another run container marker; DB repo_common_dir blocks single & multi recreate after normal cleanup when repo swapped', async () => {
  // 1. P1-01: Non-metadataOnly delete of child registered to run A inside container marked for run B
  //    MUST preserve the container directory, run B marker, and run B workspace_root_path!
  const repoC = makeTempRepo('codeup-auto-r5-cont-', true);
  const repoRecC = registerRepo('repo-r5-cont', 'r5-cont-repo', repoC);
  const containerName = `ws-r5-owner-${Date.now()}`;
  const containerDir = path.join(config.WORKTREES_DIR, containerName);
  fs.mkdirSync(containerDir, { recursive: true });
  const runIdB = `run-r5-owner-b-${Date.now()}`;
  const now = Date.now();
  db.createRunRecord({
    id: runIdB,
    workitem_id: 'wi-r5-owner-b',
    workitem_serial: 'R5-OWN-B',
    workitem_subject: 'Container owner B',
    workitem_type: 'Task',
    repo_id: repoRecC.id,
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    workspace_root_path: containerDir,
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'ai/owner-b',
    base_branch: 'develop',
    worktree_path: '',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });
  gitSvc.writeManagedContainerMarker(containerDir, {
    runId: runIdB,
    workitemSerial: 'R5-OWN-B',
  });
  // Child worktree registered to DIFFERENT run A
  const childA = await gitSvc.createTaskWorktree(repoRecC, 'R5-OWN-A', 'run-r5-owner-a', 'develop', {
    parentContainerDir: containerDir,
    childDirName: 'child-a',
    workspaceId: 'ws-a',
  });
  const rmChildA = await storage.removeStorageWorktree(`${containerName}/child-a`);
  assert.equal(rmChildA.removed, true);
  assert.equal(fs.existsSync(childA.worktreePath), false);
  assert.equal(
    fs.existsSync(containerDir),
    true,
    'container owned by run B MUST NOT be deleted when removing run A child'
  );
  assert.equal(
    fs.existsSync(path.join(containerDir, gitSvc.MANAGED_CONTAINER_MARKER_FILE)),
    true
  );
  assert.equal(
    db.getRunById(runIdB).workspace_root_path,
    containerDir,
    'run B DB workspace_root_path MUST remain intact'
  );
  db.deleteRunRecord(runIdB);
  gitSvc.removeEmptyManagedContainerDir(containerDir, { expectedRunId: runIdB });

  // 2. P1-02: Single-repo AND multi-repo recreate AFTER normal cleanup (worktree_path === '' and
  //    registry already deleted!) when original Repo A is replaced by unrelated Repo B -> MUST return 409
  //    AND create ZERO branches in Repo B!
  const repoA1Path = makeTempRepo('codeup-auto-r5-reca1-', true);
  const repoA2Path = makeTempRepo('codeup-auto-r5-reca2-', true);
  const repoA1Backup = `${repoA1Path}-bak`;
  cleanupDirs.push(repoA1Backup);
  const repoA1 = registerRepo('repo-r5-reca1', 'r5-reca1', repoA1Path);
  const repoA2 = registerRepo('repo-r5-reca2', 'r5-reca2', repoA2Path);
  const fpA1 = await gitSvc.getRepoIdentityFingerprint(repoA1Path);
  const fpA2 = await gitSvc.getRepoIdentityFingerprint(repoA2Path);

  const soloRunId = `run-r5-rec-solo-${Date.now()}`;
  db.createRunRecord({
    id: soloRunId,
    workitem_id: 'wi-r5-rec-solo',
    workitem_serial: 'R5-REC-SOLO',
    workitem_subject: 'Solo recreate repo swap',
    workitem_type: 'Task',
    repo_id: repoA1.id,
    repo_common_dir: fpA1,
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'ai/old-solo',
    base_branch: 'develop',
    worktree_path: '', // already cleaned normally!
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });

  const multiRunId = `run-r5-rec-multi-${Date.now()}`;
  db.createRunWithWorkspaces(
    {
      id: multiRunId,
      workitem_id: 'wi-r5-rec-multi',
      workitem_serial: 'R5-REC-MULTI',
      workitem_subject: 'Multi recreate repo swap',
      workitem_type: 'Task',
      repo_id: repoA1.id,
      repo_common_dir: fpA1,
      runner: 'agy',
      model: 'gemini-4-carbon-high',
      effort: 'high',
      actual_model: 'gemini-4-carbon-high',
      actual_effort: 'high',
      last_usage: '{}',
      permission_mode: 'workspace',
      workspace_mode: 'worktree',
      mode: 'execute',
      status: 'waiting_review',
      branch_name: 'ai/old-multi-1',
      base_branch: 'develop',
      worktree_path: '',
      session_id: '',
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: now,
      updated_at: now,
    },
    [
      {
        id: `ws-m1-${Date.now()}`,
        run_id: multiRunId,
        repo_id: repoA1.id,
        repo_name: repoA1.name,
        source_path: repoA1.local_path,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        base_branch: 'develop',
        branch_name: 'ai/old-multi-1',
        worktree_path: '',
        repo_common_dir: fpA1,
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: now,
      },
      {
        id: `ws-m2-${Date.now()}`,
        run_id: multiRunId,
        repo_id: repoA2.id,
        repo_name: repoA2.name,
        source_path: repoA2.local_path,
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'worktree',
        base_branch: 'develop',
        branch_name: 'ai/old-multi-2',
        worktree_path: '',
        repo_common_dir: fpA2,
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 1,
        created_at: now,
      },
    ]
  );

  // Swap Repo A1 with unrelated Repo B1 at same path
  fs.renameSync(repoA1Path, repoA1Backup);
  fs.mkdirSync(repoA1Path, { recursive: true });
  git(repoA1Path, ['init', '-b', 'develop']);
  git(repoA1Path, ['config', 'user.name', 'Foreign B']);
  git(repoA1Path, ['config', 'user.email', 'b@example.com']);
  fs.writeFileSync(path.join(repoA1Path, 'foreign.txt'), 'foreign\n', 'utf8');
  git(repoA1Path, ['add', '.']);
  git(repoA1Path, ['commit', '-m', 'foreign init']);
  const branchesB1Before = git(repoA1Path, ['branch', '--list']).split('\n').filter(Boolean);
  const branchesA2Before = git(repoA2Path, ['branch', '--list']).split('\n').filter(Boolean);

  try {
    let errSolo = null;
    try {
      await manager.recreateRunWorktree(soloRunId);
    } catch (e) {
      errSolo = e;
    }
    assert.equal(errSolo?.status, 409);
    assert.match(errSolo?.message || '', /身份指纹与原会话记录不一致/);
    assert.deepEqual(git(repoA1Path, ['branch', '--list']).split('\n').filter(Boolean), branchesB1Before);

    let errMulti = null;
    try {
      await manager.recreateRunWorktree(multiRunId);
    } catch (e) {
      errMulti = e;
    }
    assert.equal(errMulti?.status, 409);
    assert.match(errMulti?.message || '', /身份指纹与原会话记录不一致/);
    assert.deepEqual(git(repoA1Path, ['branch', '--list']).split('\n').filter(Boolean), branchesB1Before);
    assert.deepEqual(git(repoA2Path, ['branch', '--list']).split('\n').filter(Boolean), branchesA2Before);
  } finally {
    fs.rmSync(repoA1Path, { recursive: true, force: true });
    fs.renameSync(repoA1Backup, repoA1Path);
    db.deleteRunRecord(soloRunId);
    db.deleteRunRecord(multiRunId);
  }
});

test('R5-RACE: entity identity carries across preclean, orphan delete, create rollback; empty-admin rmdir fails closed if new file/locked appears; owner-token EBUSY retry succeeds', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r5-race-', true);
  const repo = registerRepo('repo-r5-race', 'r5-race-repo', mainRepo);
  const commonDir = await gitSvc.getGitCommonDir(mainRepo);

  // 1. P0-RACE-01a: Same-path swap injected right BEFORE preclean inside cleanupWorktree MUST preserve new dir!
  const wtPre = await gitSvc.createTaskWorktree(repo, 'R5-PRE-SWAP', 'runr5preswap1', 'develop');
  const wtPreAside = `${wtPre.worktreePath}-aside`;
  cleanupDirs.push(wtPreAside);
  const newPreFile = path.join(wtPre.worktreePath, 'node_modules', 'precious-new.js');
  const preSwapRes = await gitSvc.cleanupWorktree(
    repo.local_path,
    wtPre.worktreePath,
    wtPre.branchName,
    false,
    {
      force: true,
      expectedRunId: 'runr5preswap1',
      beforePreclean: async () => {
        fs.renameSync(wtPre.worktreePath, wtPreAside);
        fs.mkdirSync(path.dirname(newPreFile), { recursive: true });
        fs.writeFileSync(newPreFile, 'KEEP_NEW_PRECLEAN_DIR\n', 'utf8');
        fs.chmodSync(newPreFile, 0o444);
      },
    }
  );
  assert.equal(preSwapRes.removed, false);
  assert.equal(preSwapRes.reason, 'worktree_entity_mismatch');
  assert.equal(fs.readFileSync(newPreFile, 'utf8'), 'KEEP_NEW_PRECLEAN_DIR\n');
  fs.chmodSync(newPreFile, 0o666);
  fs.rmSync(wtPre.worktreePath, { recursive: true, force: true });
  fs.renameSync(wtPreAside, wtPre.worktreePath);
  assert.equal(
    (await gitSvc.cleanupWorktree(repo.local_path, wtPre.worktreePath, wtPre.branchName, false, {
      force: true,
      expectedRunId: 'runr5preswap1',
    })).removed,
    true
  );

  // 2. P0-RACE-01b: Same-path swap injected right BEFORE `removeDirSymlinkSafe` in removeStorageWorktree orphan delete MUST preserve new dir!
  const wtOrph = await gitSvc.createTaskWorktree(repo, 'R5-ORPH-SWAP', 'runr5orphswap1', 'develop');
  const wtOrphAside = `${wtOrph.worktreePath}-aside`;
  cleanupDirs.push(wtOrphAside);
  fs.unlinkSync(path.join(wtOrph.worktreePath, '.git'));
  const newOrphFile = path.join(wtOrph.worktreePath, 'precious-orph.ts');
  let orphErr = null;
  try {
    await storage.removeStorageWorktree(path.basename(wtOrph.worktreePath), {
      beforeDestructiveAction: async () => {
        fs.renameSync(wtOrph.worktreePath, wtOrphAside);
        fs.mkdirSync(wtOrph.worktreePath, { recursive: true });
        fs.writeFileSync(newOrphFile, 'KEEP_NEW_ORPHAN_DIR\n', 'utf8');
      },
    });
  } catch (e) {
    orphErr = e;
  }
  assert.equal(orphErr?.statusCode, 409);
  assert.equal(fs.readFileSync(newOrphFile, 'utf8'), 'KEEP_NEW_ORPHAN_DIR\n');
  fs.rmSync(wtOrph.worktreePath, { recursive: true, force: true });
  fs.renameSync(wtOrphAside, wtOrph.worktreePath);
  assert.equal((await storage.removeStorageWorktree(path.basename(wtOrph.worktreePath))).removed, true);

  // 3. P0-RACE-01c: Same-path swap injected inside `recordRegistryFn` before create rollback MUST NOT delete new dir!
  let swappedCreatePath = '';
  let swappedCreateAside = '';
  let newCreateFile = '';
  await assert.rejects(
    () =>
      gitSvc.createTaskWorktree(repo, 'R5-CRT-SWAP', 'runr5crtswap1', 'develop', {
        recordRegistryFn: (wtPath) => {
          swappedCreatePath = wtPath;
          swappedCreateAside = `${wtPath}-crt-aside`;
          cleanupDirs.push(swappedCreateAside);
          const origDotGit = fs.readFileSync(path.join(wtPath, '.git'), 'utf8');
          fs.renameSync(wtPath, swappedCreateAside);
          fs.mkdirSync(wtPath, { recursive: true });
          fs.writeFileSync(path.join(wtPath, '.git'), origDotGit, 'utf8');
          newCreateFile = path.join(wtPath, 'keep-create-swap.txt');
          fs.writeFileSync(newCreateFile, 'KEEP_ON_CREATE_ROLLBACK\n', 'utf8');
          return false;
        },
      }),
    /登记册失败/
  );
  assert.equal(fs.readFileSync(newCreateFile, 'utf8'), 'KEEP_ON_CREATE_ROLLBACK\n');
  // Clean up original moved-aside worktree
  fs.rmSync(swappedCreatePath, { recursive: true, force: true });
  fs.renameSync(swappedCreateAside, swappedCreatePath);
  assert.equal(
    (await gitSvc.cleanupWorktree(repo.local_path, swappedCreatePath, undefined, false, {
      force: true,
      requireRegistry: false,
    })).removed,
    true
  );

  // 4. P1-RACE-02: Empty adminDir retry MUST use non-recursive rmdir and preserve newly appeared `locked`/file!
  const wtEmptyRace = await gitSvc.createTaskWorktree(repo, 'R5-EMPTY-RACE', 'runr5emptyrace1', 'develop');
  const regEmptyRace = gitSvc.getWorktreeRegistryEntry(wtEmptyRace.worktreePath);
  fs.rmSync(wtEmptyRace.worktreePath, { recursive: true, force: true });
  // Empty out adminDir cleanly to simulate post-file-unlink, pre-rmdir state
  for (const ent of fs.readdirSync(regEmptyRace.adminDir)) {
    fs.rmSync(path.join(regEmptyRace.adminDir, ent), { recursive: true, force: true });
  }
  const racedLockedFile = path.join(regEmptyRace.adminDir, 'locked');
  const emptyRaceRes = await gitSvc.removeVerifiedWorktreeAdminDir(
    regEmptyRace.adminDir,
    wtEmptyRace.worktreePath,
    commonDir,
    {
      expectedAdminEntity: regEmptyRace.adminDirEntity,
      allowEmptyAdminWithMatchingEntity: true,
      retryDelaysMs: [],
      beforeEmptyAdminRmdir: async () => {
        fs.writeFileSync(racedLockedFile, 'NEWLY_APPEARED_LOCK\n', 'utf8');
      },
    }
  );
  assert.equal(emptyRaceRes, false, 'empty adminDir non-recursive rmdir MUST fail when new file appears');
  assert.equal(fs.readFileSync(racedLockedFile, 'utf8'), 'NEWLY_APPEARED_LOCK\n');
  // Also test non-locked ordinary file appearing -> ENOTEMPTY fails fast and preserves file
  fs.unlinkSync(racedLockedFile);
  const racedNewFile = path.join(regEmptyRace.adminDir, 'new-meta.txt');
  const emptyFileRaceRes = await gitSvc.removeVerifiedWorktreeAdminDir(
    regEmptyRace.adminDir,
    wtEmptyRace.worktreePath,
    commonDir,
    {
      expectedAdminEntity: regEmptyRace.adminDirEntity,
      allowEmptyAdminWithMatchingEntity: true,
      retryDelaysMs: [],
      beforeEmptyAdminRmdir: async () => {
        fs.writeFileSync(racedNewFile, 'KEEP_NEW_META_FILE\n', 'utf8');
      },
    }
  );
  assert.equal(emptyFileRaceRes, false);
  assert.equal(fs.readFileSync(racedNewFile, 'utf8'), 'KEEP_NEW_META_FILE\n');
  fs.unlinkSync(racedNewFile);
  assert.equal(
    await gitSvc.removeVerifiedWorktreeAdminDir(
      regEmptyRace.adminDir,
      wtEmptyRace.worktreePath,
      commonDir,
      { expectedAdminEntity: regEmptyRace.adminDirEntity, allowEmptyAdminWithMatchingEntity: true }
    ),
    true
  );
  gitSvc.deleteWorktreeRegistryEntry(wtEmptyRace.worktreePath);

  // 5. Strengthened P1-03: `codeup-auto-owner` unlink EBUSY after `gitdir` deleted -> token stays -> retry succeeds!
  const wtTokBusy = await gitSvc.createTaskWorktree(repo, 'R5-TOK-BUSY', 'runr5tokbusy1', 'develop');
  const regTokBusy = gitSvc.getWorktreeRegistryEntry(wtTokBusy.worktreePath);
  fs.rmSync(wtTokBusy.worktreePath, { recursive: true, force: true });
  const tokFail = await gitSvc.removeVerifiedWorktreeAdminDir(
    regTokBusy.adminDir,
    wtTokBusy.worktreePath,
    commonDir,
    {
      expectedOwnerToken: regTokBusy.worktreeToken,
      retryDelaysMs: [],
      unlinkFileOps: {
        unlinkFn: async (p) => {
          if (path.basename(p).toLowerCase() === 'codeup-auto-owner') {
            const err = new Error('EBUSY_OWNER_TOKEN');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.promises.unlink(p);
        },
      },
    }
  );
  assert.equal(tokFail, false);
  assert.equal(fs.existsSync(path.join(regTokBusy.adminDir, 'gitdir')), false);
  assert.equal(fs.existsSync(path.join(regTokBusy.adminDir, 'codeup-auto-owner')), true);
  const tokRetry = await gitSvc.removeTargetedStaleAdminDirsForWorktreePath(
    wtTokBusy.worktreePath,
    commonDir,
    {
      preferredAdminDir: regTokBusy.adminDir,
      expectedOwnerToken: regTokBusy.worktreeToken,
      expectedAdminEntity: regTokBusy.adminDirEntity,
    }
  );
  assert.equal(tokRetry.failed, false);
  assert.equal(tokRetry.removed, 1);
  assert.equal(fs.existsSync(regTokBusy.adminDir), false);
  gitSvc.deleteWorktreeRegistryEntry(wtTokBusy.worktreePath);
});

test('R6-P0-01: multi-workspace linked worktree NEVER borrows primary repo fingerprint when linked repo is offline', async () => {
  const repoAPath = makeTempRepo('codeup-auto-r6-mwa-', true);
  const repoBPath = makeTempRepo('codeup-auto-r6-mwb-', true);
  const repoBOffline = `${repoBPath}-offline`;
  cleanupDirs.push(repoBOffline);
  const repoA = registerRepo('repo-r6-mwa', 'r6-mwa', repoAPath);
  const repoB = registerRepo('repo-r6-mwb', 'r6-mwb', repoBPath);
  const fpA = await gitSvc.getRepoIdentityFingerprint(repoAPath);

  const containerName = `ws-r6-multi-${Date.now()}`;
  const containerDir = path.join(config.WORKTREES_DIR, containerName);
  fs.mkdirSync(containerDir, { recursive: true });
  const runId = `run-r6-multi-${Date.now()}`;
  gitSvc.writeManagedContainerMarker(containerDir, { runId, workitemSerial: 'R6-MULTI' });

  const wtPrimary = await gitSvc.createTaskWorktree(repoA, 'R6-MULTI', runId, 'develop', {
    parentContainerDir: containerDir,
    childDirName: 'primary-a',
    workspaceId: 'ws-r6-primary',
  });
  const wtLinkedMiss = await gitSvc.createTaskWorktree(repoB, 'R6-MULTI', runId, 'develop', {
    parentContainerDir: containerDir,
    childDirName: 'linked-b-miss',
    workspaceId: 'ws-r6-linked-miss',
  });
  const wtLinkedLink = await gitSvc.createTaskWorktree(repoB, 'R6-MULTI', runId, 'develop', {
    parentContainerDir: containerDir,
    childDirName: 'linked-b-link',
    workspaceId: 'ws-r6-linked-link',
  });
  const wtLinkedMeta = await gitSvc.createTaskWorktree(repoB, 'R6-MULTI', runId, 'develop', {
    parentContainerDir: containerDir,
    childDirName: 'linked-b-meta',
    workspaceId: 'ws-r6-linked-meta',
  });

  const now = Date.now();
  db.createRunWithWorkspaces(
    {
      id: runId,
      workitem_id: 'wi-r6-multi',
      workitem_serial: 'R6-MULTI',
      workitem_subject: 'Multi workspace primary online / linked offline',
      workitem_type: 'Task',
      repo_id: repoA.id,
      repo_common_dir: fpA, // primary A fingerprint on runs table!
      runner: 'agy',
      model: 'gemini-4-carbon-high',
      effort: 'high',
      actual_model: 'gemini-4-carbon-high',
      actual_effort: 'high',
      last_usage: '{}',
      permission_mode: 'workspace',
      workspace_mode: 'worktree',
      workspace_root_path: containerDir,
      mode: 'execute',
      status: 'waiting_review',
      branch_name: wtPrimary.branchName,
      base_branch: 'develop',
      worktree_path: wtPrimary.worktreePath,
      session_id: '',
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: now,
      updated_at: now,
    },
    [
      {
        id: 'ws-r6-primary',
        run_id: runId,
        repo_id: repoA.id,
        repo_name: repoA.name,
        source_path: repoA.local_path,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        base_branch: 'develop',
        branch_name: wtPrimary.branchName,
        worktree_path: wtPrimary.worktreePath,
        repo_common_dir: fpA,
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: now,
      },
      {
        id: 'ws-r6-linked-miss',
        run_id: runId,
        repo_id: repoB.id,
        repo_name: repoB.name,
        source_path: repoB.local_path,
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'worktree',
        base_branch: 'develop',
        branch_name: wtLinkedMiss.branchName,
        worktree_path: wtLinkedMiss.worktreePath,
        repo_common_dir: '', // empty DB fp for linked B!
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 1,
        created_at: now,
      },
      {
        id: 'ws-r6-linked-link',
        run_id: runId,
        repo_id: repoB.id,
        repo_name: repoB.name,
        source_path: repoB.local_path,
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'worktree',
        base_branch: 'develop',
        branch_name: wtLinkedLink.branchName,
        worktree_path: wtLinkedLink.worktreePath,
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 2,
        created_at: now,
      },
      {
        id: 'ws-r6-linked-meta',
        run_id: runId,
        repo_id: repoB.id,
        repo_name: repoB.name,
        source_path: repoB.local_path,
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'worktree',
        base_branch: 'develop',
        branch_name: wtLinkedMeta.branchName,
        worktree_path: wtLinkedMeta.worktreePath,
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 3,
        created_at: now,
      },
    ]
  );

  // Strip registry repoCommonDir on all three linked B worktrees, lock them, prepare missing/linked/meta states
  const keepMiss = path.join(wtLinkedMiss.worktreePath, 'linked-b-miss.ts');
  const keepLink = path.join(wtLinkedLink.worktreePath, 'linked-b-link.ts');
  fs.writeFileSync(keepMiss, 'KEEP_LINKED_B_MISS\n', 'utf8');
  fs.writeFileSync(keepLink, 'KEEP_LINKED_B_LINK\n', 'utf8');
  git(repoBPath, ['worktree', 'lock', '--reason', 'lock-b-miss', wtLinkedMiss.worktreePath]);
  git(repoBPath, ['worktree', 'lock', '--reason', 'lock-b-link', wtLinkedLink.worktreePath]);
  const regBMiss = gitSvc.getWorktreeRegistryEntry(wtLinkedMiss.worktreePath);
  const regBLink = gitSvc.getWorktreeRegistryEntry(wtLinkedLink.worktreePath);
  const regBMeta = gitSvc.getWorktreeRegistryEntry(wtLinkedMeta.worktreePath);
  gitRegistry.recordWorktreeRegistryEntry(wtLinkedMiss.worktreePath, { ...regBMiss, repoCommonDir: '' });
  gitRegistry.recordWorktreeRegistryEntry(wtLinkedLink.worktreePath, { ...regBLink, repoCommonDir: '' });
  gitRegistry.recordWorktreeRegistryEntry(wtLinkedMeta.worktreePath, { ...regBMeta, repoCommonDir: '' });
  fs.unlinkSync(path.join(wtLinkedMiss.worktreePath, '.git'));
  fs.rmSync(wtLinkedMeta.worktreePath, { recursive: true, force: true });

  // Keep primary Repo A ONLINE while taking linked Repo B completely OFFLINE!
  fs.renameSync(repoBPath, repoBOffline);
  try {
    let errMiss = null;
    try {
      await storage.removeStorageWorktree(`${containerName}/linked-b-miss`);
    } catch (e) {
      errMiss = e;
    }
    assert.equal(errMiss?.statusCode, 409, 'linked missing orphan MUST NOT borrow online primary A fp');
    assert.equal(fs.readFileSync(keepMiss, 'utf8'), 'KEEP_LINKED_B_MISS\n');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtLinkedMiss.worktreePath));

    let errLink = null;
    try {
      await storage.removeStorageWorktree(`${containerName}/linked-b-link`);
    } catch (e) {
      errLink = e;
    }
    assert.equal(errLink?.statusCode, 409, 'linked `.git` orphan MUST NOT borrow online primary A fp');
    assert.equal(fs.readFileSync(keepLink, 'utf8'), 'KEEP_LINKED_B_LINK\n');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtLinkedLink.worktreePath));

    const ov = await storage.getStorageOverview();
    const metaItem = ov.worktreeItems.find((w) => w.name === `${containerName}/linked-b-meta`);
    assert.ok(metaItem && metaItem.metadataOnly === true, 'overview MUST surface offline linked B metadata');

    let errMeta = null;
    try {
      await storage.removeStorageWorktree(`${containerName}/linked-b-meta`, { metadataOnly: true });
    } catch (e) {
      errMeta = e;
    }
    assert.equal(errMeta?.statusCode, 409, 'linked metadataOnly MUST NOT borrow online primary A fp');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtLinkedMeta.worktreePath));
  } finally {
    fs.renameSync(repoBOffline, repoBPath);
  }

  // Clean teardown after Repo B is back online
  fs.unlinkSync(path.join(regBMiss.adminDir, 'locked'));
  assert.equal((await storage.removeStorageWorktree(`${containerName}/linked-b-miss`)).removed, true);
  git(repoBPath, ['worktree', 'unlock', wtLinkedLink.worktreePath]);
  assert.equal((await storage.removeStorageWorktree(`${containerName}/linked-b-link`)).removed, true);
  assert.equal(
    (await storage.removeStorageWorktree(`${containerName}/linked-b-meta`, { metadataOnly: true })).removed,
    true
  );
  assert.equal((await storage.removeStorageWorktree(`${containerName}/primary-a`)).removed, true);
  db.deleteRunRecord(runId);
});

test('R6-P0-02 + R6-P1-01: valid-JSON record-level corruption (`null`, `dirEntity: null`, invalid entity) fails closed; DELETE /api/runs/:id returns 409 on corrupt registry without deleting DB run or disk assets', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r6-corrupt-', true);
  const repo = registerRepo('repo-r6-corrupt', 'r6-corrupt-repo', mainRepo);
  const runId = `run-r6-corr-${Date.now()}`;
  const wt = await gitSvc.createTaskWorktree(repo, 'R6-CORR', runId, 'develop');
  const origDotGit = fs.readFileSync(path.join(wt.worktreePath, '.git'), 'utf8');
  const now = Date.now();
  db.createRunWithWorkspaces(
    {
      id: runId,
      workitem_id: 'wi-r6-corr',
      workitem_serial: 'R6-CORR',
      workitem_subject: 'Record-level corrupt registry & DELETE fail-closed',
      workitem_type: 'Task',
      repo_id: repo.id,
      runner: 'agy',
      model: 'gemini-4-carbon-high',
      effort: 'high',
      actual_model: 'gemini-4-carbon-high',
      actual_effort: 'high',
      last_usage: '{}',
      permission_mode: 'workspace',
      workspace_mode: 'worktree',
      mode: 'execute',
      status: 'waiting_review',
      branch_name: wt.branchName,
      base_branch: 'develop',
      worktree_path: wt.worktreePath,
      session_id: '',
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: now,
      updated_at: now,
    },
    [
      {
        id: `ws-r6-corr-${Date.now()}`,
        run_id: runId,
        repo_id: repo.id,
        repo_name: repo.name,
        source_path: repo.local_path,
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        base_branch: 'develop',
        branch_name: wt.branchName,
        worktree_path: wt.worktreePath,
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: now,
      },
    ]
  );

  // Create run disk asset so we prove DELETE /api/runs/:id does NOT wipe assets on corrupt registry!
  const assetDir = path.join(config.RUN_ASSETS_DIR, runId, 'screenshots');
  fs.mkdirSync(assetDir, { recursive: true });
  const assetFile = path.join(assetDir, 'keep.png');
  fs.writeFileSync(assetFile, 'PNG_DATA', 'utf8');

  // Move original A aside and place replacement B with copied `.git` at same path
  const asideA = `${wt.worktreePath}-r6-aside`;
  cleanupDirs.push(asideA);
  fs.renameSync(wt.worktreePath, asideA);
  fs.mkdirSync(wt.worktreePath, { recursive: true });
  fs.writeFileSync(path.join(wt.worktreePath, '.git'), origDotGit, 'utf8');
  const keepB = path.join(wt.worktreePath, 'keep-b.ts');
  fs.writeFileSync(keepB, 'KEEP_R6_B\n', 'utf8');

  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const backupRaw = fs.readFileSync(regFile, 'utf8');
  const parsedOrig = JSON.parse(backupRaw);
  const targetKey = Object.keys(parsedOrig).find((k) =>
    k.toLowerCase().endsWith(path.basename(wt.worktreePath).toLowerCase())
  );
  assert.ok(targetKey);

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const corruptCases = [
      { label: 'entry-null', content: JSON.stringify({ ...parsedOrig, [targetKey]: null }) },
      {
        label: 'dirEntity-null',
        content: JSON.stringify({
          ...parsedOrig,
          [targetKey]: { ...parsedOrig[targetKey], dirEntity: null },
        }),
      },
      {
        label: 'dirEntity-bad-ino',
        content: JSON.stringify({
          ...parsedOrig,
          [targetKey]: { ...parsedOrig[targetKey], dirEntity: { dev: '1', ino: '0' } },
        }),
      },
      { label: 'broken-json', content: '{not-valid-json' },
    ];

    for (const c of corruptCases) {
      fs.writeFileSync(regFile, c.content, 'utf8');

      // 1. Storage cleanup MUST reject 409 & keep replacement dir B + corrupt registry untouched
      let sErr = null;
      try {
        await storage.removeStorageWorktree(path.basename(wt.worktreePath));
      } catch (e) {
        sErr = e;
      }
      assert.equal(sErr?.statusCode, 409, `${c.label}: removeStorageWorktree must reject 409`);
      assert.equal(fs.readFileSync(keepB, 'utf8'), 'KEEP_R6_B\n');
      assert.equal(fs.readFileSync(regFile, 'utf8'), c.content);

      // 2. Real Express DELETE /api/runs/:id?force=1 MUST return 409 AND preserve DB run, workspaces, assets, and files!
      const delResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(delResp.status, 409, `${c.label}: DELETE /api/runs/:id?force=1 MUST return 409`);
      assert.ok(db.getRunById(runId), `${c.label}: DB run MUST remain intact`);
      assert.equal(db.listRunWorkspaces(runId).length, 1, `${c.label}: run_workspaces MUST remain intact`);
      assert.equal(fs.existsSync(assetFile), true, `${c.label}: run disk assets MUST remain intact`);
      assert.equal(fs.readFileSync(keepB, 'utf8'), 'KEEP_R6_B\n');
    }

    // Also test non-file (directory) registry on DELETE /api/runs/:id?force=1
    fs.rmSync(regFile, { recursive: true, force: true });
    fs.mkdirSync(regFile, { recursive: true });
    const delDirResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}?force=1`, {
      method: 'DELETE',
    });
    assert.equal(delDirResp.status, 409);
    assert.ok(db.getRunById(runId));
    assert.equal(fs.existsSync(assetFile), true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(regFile, { recursive: true, force: true });
    fs.writeFileSync(regFile, backupRaw, 'utf8');
  }

  // Restore original Worktree A & clean up
  fs.rmSync(wt.worktreePath, { recursive: true, force: true });
  fs.renameSync(asideA, wt.worktreePath);
  fs.rmSync(path.join(config.RUN_ASSETS_DIR, runId), { recursive: true, force: true });
  db.deleteRunRecord(runId);
  assert.equal(
    (await gitSvc.cleanupWorktree(repo.local_path, wt.worktreePath, wt.branchName, false, {
      force: true,
      expectedRunId: runId,
    })).removed,
    true
  );
});

test('R6-P1-02 + R6-P1-03 + R6-RACE: empty-fp recreate blocks repo swap; batch & direct empty container preserve foreign marker; candidate node_modules & junction swaps & rollback dual-entity check blocked', async () => {
  const now = Date.now();

  // 1. P1-02: Both DB repo_common_dir AND registry repoCommonDir empty, historical adminDir present,
  //    original Repo A swapped with unrelated Repo B -> recreateRunWorktree MUST return 409, keep registry, zero branches in B!
  const repoA = makeTempRepo('codeup-auto-r6-reca-', true);
  const repoABak = `${repoA}-bak`;
  cleanupDirs.push(repoABak);
  const repoRecA = registerRepo('repo-r6-reca', 'r6-reca', repoA);
  const recRunId = `run-r6-emptyfp-rec-${now}`;
  const wtRec = await gitSvc.createTaskWorktree(repoRecA, 'R6-EFP', recRunId, 'develop');
  const regRec = gitSvc.getWorktreeRegistryEntry(wtRec.worktreePath);
  gitRegistry.recordWorktreeRegistryEntry(wtRec.worktreePath, { ...regRec, repoCommonDir: '' });
  db.createRunRecord({
    id: recRunId,
    workitem_id: 'wi-r6-efp',
    workitem_serial: 'R6-EFP',
    workitem_subject: 'Empty fp recreate swap',
    workitem_type: 'Task',
    repo_id: repoRecA.id,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: wtRec.branchName,
    base_branch: 'develop',
    worktree_path: wtRec.worktreePath,
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });
  fs.rmSync(wtRec.worktreePath, { recursive: true, force: true });
  fs.renameSync(repoA, repoABak);
  fs.mkdirSync(repoA, { recursive: true });
  git(repoA, ['init', '-b', 'develop']);
  git(repoA, ['config', 'user.name', 'Foreign B']);
  git(repoA, ['config', 'user.email', 'b@example.com']);
  fs.writeFileSync(path.join(repoA, 'b.txt'), 'b\n', 'utf8');
  git(repoA, ['add', '.']);
  git(repoA, ['commit', '-m', 'init B']);
  const branchesBBefore = git(repoA, ['branch', '--list']).split('\n').filter(Boolean);
  try {
    let recErr = null;
    try {
      await manager.recreateRunWorktree(recRunId);
    } catch (e) {
      recErr = e;
    }
    assert.equal(recErr?.status, 409, 'empty-fp recreate MUST reject 409 when swapped to unrelated Repo B');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtRec.worktreePath), 'registry MUST stay preserved');
    assert.deepEqual(git(repoA, ['branch', '--list']).split('\n').filter(Boolean), branchesBBefore);
  } finally {
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.renameSync(repoABak, repoA);
  }
  const recAfter = await manager.recreateRunWorktree(recRunId);
  assert.ok(fs.existsSync(recAfter.worktree.worktreePath));
  db.deleteRunRecord(recRunId);
  await gitSvc.cleanupWorktree(repoRecA.local_path, recAfter.worktree.worktreePath, recAfter.worktree.branchName, false, {
    force: true,
    expectedRunId: recRunId,
  });

  // 2. P1-03a: Batch child cleanup when DB run is deleted (only registry exists with runId A)
  //    inside container marked for run B -> MUST preserve container & marker B!
  const contBatchName = `ws-r6-batch-${now}`;
  const contBatchDir = path.join(config.WORKTREES_DIR, contBatchName);
  fs.mkdirSync(contBatchDir, { recursive: true });
  gitSvc.writeManagedContainerMarker(contBatchDir, { runId: 'run-r6-cont-owner-B', workitemSerial: 'R6-B' });
  const childBatch = await gitSvc.createTaskWorktree(repoRecA, 'R6-BA', 'run-r6-child-A', 'develop', {
    parentContainerDir: contBatchDir,
    childDirName: 'child-a',
  });
  const batchChildRes = await storage.tryBatchCleanupWorktree({ worktreePath: childBatch.worktreePath });
  assert.equal(batchChildRes.removed, true);
  assert.equal(fs.existsSync(childBatch.worktreePath), false);
  assert.equal(
    fs.existsSync(contBatchDir),
    true,
    'batch child cleanup with deleted DB run MUST use registry runId and preserve run B container'
  );
  assert.equal(fs.existsSync(path.join(contBatchDir, gitSvc.MANAGED_CONTAINER_MARKER_FILE)), true);

  // 2b. P1-03b: Direct empty container cleanup when DB run owner is A yet marker says B -> MUST reject 409 & preserve container!
  const dbOwnerAId = `run-r6-db-owner-A-${now}`;
  db.createRunRecord({
    id: dbOwnerAId,
    workitem_id: 'wi-r6-dba',
    workitem_serial: 'R6-DBA',
    workitem_subject: 'DB owner A vs marker B',
    workitem_type: 'Task',
    repo_id: repoRecA.id,
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    workspace_root_path: contBatchDir,
    mode: 'execute',
    status: 'completed',
    branch_name: 'ai/dba',
    base_branch: 'develop',
    worktree_path: '',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
  });
  let directContErr = null;
  try {
    await storage.removeStorageWorktree(contBatchName);
  } catch (e) {
    directContErr = e;
  }
  assert.equal(directContErr?.statusCode, 409, 'direct empty container cleanup MUST reject mismatched marker runId');
  assert.equal(fs.existsSync(contBatchDir), true);
  const batchEmptyRes = await storage.tryBatchCleanupWorktree({ worktreePath: contBatchDir });
  assert.equal(batchEmptyRes.removed, false);
  assert.equal(fs.existsSync(contBatchDir), true);
  db.deleteRunRecord(dbOwnerAId);
  assert.equal(
    gitSvc.removeEmptyManagedContainerDir(contBatchDir, { expectedRunId: 'run-r6-cont-owner-B' }),
    true
  );

  // 3. P1-RACE-01a: Candidate `node_modules` swapped with a NEW real directory during preclean Git checks MUST block!
  const wtCand = await gitSvc.createTaskWorktree(repoRecA, 'R6-CAND', 'runr6cand1', 'develop');
  const nmPath = path.join(wtCand.worktreePath, 'node_modules');
  const nmAside = `${wtCand.worktreePath}-nm-aside`;
  cleanupDirs.push(nmAside);
  fs.mkdirSync(nmPath, { recursive: true });
  fs.writeFileSync(path.join(nmPath, 'old.js'), 'old\n', 'utf8');
  const newNmFile = path.join(nmPath, 'precious-new.js');
  const candPreclean = await gitSvc.precleanUntrackedWorktreeNodeModules(wtCand.worktreePath, {
    expectedWorktreeIdentity: gitSvc.captureDirEntityIdentity(wtCand.worktreePath),
    beforeCandidateRemove: async () => {
      fs.renameSync(nmPath, nmAside);
      fs.mkdirSync(nmPath, { recursive: true });
      fs.writeFileSync(newNmFile, 'KEEP_SWAPPED_NM_DIR\n', 'utf8');
    },
  });
  assert.equal(candPreclean.removedDirs.length, 0);
  assert.equal(candPreclean.blockedDirs.length, 1);
  assert.equal(candPreclean.blockedDirs[0].reason, 'unsafe_path_change');
  assert.equal(fs.readFileSync(newNmFile, 'utf8'), 'KEEP_SWAPPED_NM_DIR\n');
  fs.rmSync(nmPath, { recursive: true, force: true });
  await gitSvc.cleanupWorktree(repoRecA.local_path, wtCand.worktreePath, wtCand.branchName, false, {
    force: true,
    expectedRunId: 'runr6cand1',
  });

  // 4. P1-RACE-01b: Worktree root swapped during `unlinkRecordedWorktreeNodeModules` Git check MUST preserve new dir's junction!
  const mainNm = path.join(repoA, 'node_modules');
  fs.mkdirSync(mainNm, { recursive: true });
  fs.writeFileSync(path.join(mainNm, 'pkg.js'), 'ok\n', 'utf8');
  const wtJunc = await gitSvc.createTaskWorktree(repoRecA, 'R6-JUNC', 'runr6junc1', 'develop');
  const wtJuncAside = `${wtJunc.worktreePath}-junc-aside`;
  cleanupDirs.push(wtJuncAside);
  const wtJuncNm = path.join(wtJunc.worktreePath, 'node_modules');
  fs.symlinkSync(mainNm, wtJuncNm, process.platform === 'win32' ? 'junction' : 'dir');
  const origJuncId = gitSvc.captureDirEntityIdentity(wtJunc.worktreePath);
  const unlinkRes = await gitSvc.unlinkRecordedWorktreeNodeModules(
    wtJunc.worktreePath,
    ['node_modules'],
    repoA,
    {
      expectedWorktreeIdentity: origJuncId,
      beforeLinkUnlink: async () => {
        fs.renameSync(wtJunc.worktreePath, wtJuncAside);
        fs.mkdirSync(wtJunc.worktreePath, { recursive: true });
        fs.symlinkSync(mainNm, wtJuncNm, process.platform === 'win32' ? 'junction' : 'dir');
      },
    }
  );
  assert.equal(unlinkRes.identityMismatch, true, 'root swap during junction check MUST report identityMismatch');
  assert.equal(
    fs.lstatSync(wtJuncNm).isSymbolicLink(),
    true,
    'new replacement directory junction MUST NOT be unlinked'
  );
  // Restore & tear down
  try {
    fs.unlinkSync(wtJuncNm);
  } catch {
    fs.rmdirSync(wtJuncNm);
  }
  fs.rmSync(wtJunc.worktreePath, { recursive: true, force: true });
  fs.renameSync(wtJuncAside, wtJunc.worktreePath);
  await gitSvc.cleanupWorktree(repoRecA.local_path, wtJunc.worktreePath, wtJunc.branchName, false, {
    force: true,
    expectedRunId: 'runr6junc1',
  });

  // 5. P1-RACE-01c: Rollback with explicit `expectedWorktreeIdentity` (A) MUST STILL reject even when registry was rewritten to new entity B!
  const wtDual = await gitSvc.createTaskWorktree(repoRecA, 'R6-DUAL', 'runr6dual1', 'develop');
  const origDualId = gitSvc.captureDirEntityIdentity(wtDual.worktreePath);
  const origDualDotGit = fs.readFileSync(path.join(wtDual.worktreePath, '.git'), 'utf8');
  const dualAside = `${wtDual.worktreePath}-dual-aside`;
  cleanupDirs.push(dualAside);
  fs.renameSync(wtDual.worktreePath, dualAside);
  fs.mkdirSync(wtDual.worktreePath, { recursive: true });
  fs.writeFileSync(path.join(wtDual.worktreePath, '.git'), origDualDotGit, 'utf8');
  const newDualFile = path.join(wtDual.worktreePath, 'dual-keep.ts');
  fs.writeFileSync(newDualFile, 'KEEP_DUAL_B\n', 'utf8');
  const newDualId = gitSvc.captureDirEntityIdentity(wtDual.worktreePath);
  const prevReg = gitSvc.getWorktreeRegistryEntry(wtDual.worktreePath);
  // Rewrite registry to match new entity B (simulating concurrent re-registration at same path!)
  gitRegistry.recordWorktreeRegistryEntry(wtDual.worktreePath, {
    ...prevReg,
    dirEntity: { dev: newDualId.dev.toString(), ino: newDualId.ino.toString() },
  });
  const dualRes = await gitSvc.cleanupWorktree(
    repoRecA.local_path,
    wtDual.worktreePath,
    wtDual.branchName,
    true,
    { force: true, requireRegistry: false, expectedWorktreeIdentity: origDualId }
  );
  assert.equal(dualRes.removed, false);
  assert.equal(dualRes.reason, 'worktree_entity_mismatch');
  assert.equal(fs.readFileSync(newDualFile, 'utf8'), 'KEEP_DUAL_B\n');
  // Restore & clean up
  fs.rmSync(wtDual.worktreePath, { recursive: true, force: true });
  fs.renameSync(dualAside, wtDual.worktreePath);
  gitRegistry.recordWorktreeRegistryEntry(wtDual.worktreePath, prevReg);
  await gitSvc.cleanupWorktree(repoRecA.local_path, wtDual.worktreePath, wtDual.branchName, false, {
    force: true,
    expectedRunId: 'runr6dual1',
  });
});

test('R7-P0-02 + R7-P1-01: empty/partial registry entries fail closed while legacy entries remain valid; late registry write failure on cleanup/DELETE preserves DB and assets; empty-container-only DELETE fails closed on corrupt registry', async () => {
  const mainRepo = makeTempRepo('codeup-auto-r7-reg-', true);
  const repo = registerRepo('repo-r7-reg', 'r7-reg-repo', mainRepo);
  const runId = 'runr7reg1';
  const wt = await gitSvc.createTaskWorktree(repo, 'R7-REG', runId, 'develop');
  const wtName = path.basename(wt.worktreePath);

  // Move original Worktree A aside and create replacement directory B WITHOUT `.git` (`.git missing`!)
  const asideA = `${wt.worktreePath}-aside`;
  cleanupDirs.push(asideA);
  fs.renameSync(wt.worktreePath, asideA);
  fs.mkdirSync(wt.worktreePath, { recursive: true });
  const keepB = path.join(wt.worktreePath, 'keep-r7-missing.ts');
  fs.writeFileSync(keepB, 'KEEP_R7_MISSING_B\n', 'utf8');

  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const backupRaw = fs.readFileSync(regFile, 'utf8');
  const parsedOrig = JSON.parse(backupRaw);
  const targetKey = Object.keys(parsedOrig).find((k) =>
    k.toLowerCase().endsWith(wtName.toLowerCase())
  );
  assert.ok(targetKey);

  try {
    // 1. R7-P0-02: empty `{}`, partial `{ linkedNodeModules: [] }`, missing `runId`, and malformed `copiedIgnoredBaseline`
    const invalidRecordCases = [
      { label: 'empty-object', value: {} },
      { label: 'partial-only-linkedNodeModules', value: { linkedNodeModules: [] } },
      {
        label: 'missing-runId',
        value: (() => {
          const { runId: _drop, ...rest } = parsedOrig[targetKey];
          return rest;
        })(),
      },
      {
        label: 'bad-copiedIgnoredBaseline-entry',
        value: {
          ...parsedOrig[targetKey],
          copiedIgnoredBaseline: { '.env.local': { size: 'not-a-number', sha256: 123 } },
        },
      },
    ];
    for (const c of invalidRecordCases) {
      const content = JSON.stringify({ ...parsedOrig, [targetKey]: c.value });
      fs.writeFileSync(regFile, content, 'utf8');
      assert.equal(
        gitRegistry.readWorktreeRegistryState().status,
        'corrupt',
        `${c.label}: readWorktreeRegistryState MUST return corrupt`
      );
      let sErr = null;
      try {
        await storage.removeStorageWorktree(wtName);
      } catch (e) {
        sErr = e;
      }
      assert.equal(sErr?.statusCode, 409, `${c.label}: removeStorageWorktree MUST reject 409`);
      assert.equal(fs.readFileSync(keepB, 'utf8'), 'KEEP_R7_MISSING_B\n');
      assert.equal(fs.readFileSync(regFile, 'utf8'), content, `${c.label}: registry MUST NOT be overwritten`);
    }

    // Positive compatibility case: complete legacy entry omitting optional `dirEntity` & `adminDirEntity` stays `valid`,
    // YET R10-P0-01 MUST reject recursive orphan deletion against replacement dir B (`.git missing`) with 409!
    const {
      dirEntity: _dropDir,
      adminDirEntity: _dropAdmin,
      ...legacyCompleteEntry
    } = parsedOrig[targetKey];
    const legacyJson = JSON.stringify({ ...parsedOrig, [targetKey]: legacyCompleteEntry });
    fs.writeFileSync(regFile, legacyJson, 'utf8');
    const legacyState = gitRegistry.readWorktreeRegistryState();
    assert.equal(legacyState.status, 'valid', 'complete legacy entry without dirEntity/adminDirEntity MUST remain valid');
    assert.equal(legacyState.entries[targetKey]?.runId, runId);
    let legacyOrphanErr = null;
    try {
      await storage.removeStorageWorktree(wtName);
    } catch (e) {
      legacyOrphanErr = e;
    }
    assert.equal(
      legacyOrphanErr?.statusCode,
      409,
      'R10-P0-01: legacy entry without dirEntity MUST NOT authorize recursive orphan deletion of replacement dir B!'
    );
    assert.equal(fs.readFileSync(keepB, 'utf8'), 'KEEP_R7_MISSING_B\n', 'replacement dir B user file MUST remain intact');
    assert.equal(fs.readFileSync(regFile, 'utf8'), legacyJson, 'legacy registry MUST remain untouched');
  } finally {
    fs.writeFileSync(regFile, backupRaw, 'utf8');
  }

  // Restore original Worktree A & remove it cleanly
  fs.rmSync(wt.worktreePath, { recursive: true, force: true });
  fs.renameSync(asideA, wt.worktreePath);
  assert.equal(
    (await gitSvc.cleanupWorktree(repo.local_path, wt.worktreePath, wt.branchName, false, {
      force: true,
      expectedRunId: runId,
    })).removed,
    true
  );

  // 2a. R7-P1-01: cleanupWorktree corrupts registry right after git worktree remove deletes directory
  const runIdMid = 'runr7mid1';
  const wtMid = await gitSvc.createTaskWorktree(repo, 'R7-MID', runIdMid, 'develop');
  const regBackupMid = fs.readFileSync(regFile, 'utf8');
  try {
    const midRes = await gitSvc.cleanupWorktree(
      repo.local_path,
      wtMid.worktreePath,
      wtMid.branchName,
      false,
      {
        force: true,
        expectedRunId: runIdMid,
        runGitRemoveFn: async (cwd, args, timeoutMs) => {
          const out = await gitSvc.runGit(cwd, args, timeoutMs);
          if (args[0] === 'worktree' && args[1] === 'remove') {
            // Corrupt registry right after worktree directory has been removed, before registry delete!
            fs.writeFileSync(regFile, '{BROKEN_MID_CLEANUP', 'utf8');
          }
          return out;
        },
      }
    );
    assert.equal(midRes.removed, false, 'cleanupWorktree MUST NOT report removed=true when deleteWorktreeRegistryEntry fails');
    assert.equal(midRes.directoryRemoved, true);
    assert.equal(midRes.reason, 'worktree_registry_unreadable');
    assert.equal(fs.readFileSync(regFile, 'utf8'), '{BROKEN_MID_CLEANUP');
  } finally {
    fs.writeFileSync(regFile, regBackupMid, 'utf8');
    gitRegistry.deleteWorktreeRegistryEntry(wtMid.worktreePath);
  }

  // 2b. R7-P1-01: Real Express DELETE /api/runs/:id?force=1 where deleteWorktreeRegistryEntry fails with EPERM after directory removal
  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const nowDel = Date.now();
  const runIdDel = 'runr7del1';
  const runIdEmptyCont = 'runr7emptycont1';
  const emptyContPath = path.join(config.WORKTREES_DIR, 'ws-r7-only-empty-cont');
  try {
    const wtDel = await gitSvc.createTaskWorktree(repo, 'R7-DEL', runIdDel, 'develop');
    const delFp = await gitSvc.getRepoIdentityFingerprint(repo.local_path);
    db.createRunWithWorkspaces(
      {
        id: runIdDel,
        workitem_id: 'wi-r7-del',
        workitem_serial: 'R7-DEL',
        workitem_subject: 'Late registry write failure on DELETE',
        workitem_type: 'Task',
        repo_id: repo.id,
        repo_common_dir: delFp,
        runner: 'agy',
        model: 'gemini-4-carbon-high',
        effort: 'high',
        actual_model: 'gemini-4-carbon-high',
        actual_effort: 'high',
        last_usage: '{}',
        permission_mode: 'workspace',
        workspace_mode: 'worktree',
        mode: 'execute',
        status: 'completed',
        branch_name: wtDel.branchName,
        base_branch: 'develop',
        worktree_path: wtDel.worktreePath,
        session_id: '',
        user_notes: '',
        summary: '',
        error_message: '',
        mr_url: '',
        created_at: nowDel,
        updated_at: nowDel,
      },
      [
        {
          id: 'ws-r7-del-1',
          run_id: runIdDel,
          repo_id: repo.id,
          repo_name: repo.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repo.local_path,
          worktree_path: wtDel.worktreePath,
          branch_name: wtDel.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: delFp,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowDel,
        },
      ]
    );
    const assetDirDel = path.join(config.RUN_ASSETS_DIR, runIdDel, 'screenshots');
    fs.mkdirSync(assetDirDel, { recursive: true });
    const assetFileDel = path.join(assetDirDel, 'keep.png');
    fs.writeFileSync(assetFileDel, 'PNG_DATA');

    // 2c. Also create an empty-container-only run (0 managedTargets, only workspace_root_path)
    fs.mkdirSync(emptyContPath, { recursive: true });
    gitRegistry.writeManagedContainerMarker(emptyContPath, { runId: runIdEmptyCont, workitemSerial: 'R7-EC' });
    db.createRunRecord({
      id: runIdEmptyCont,
      workitem_id: 'wi-r7-ec',
      workitem_serial: 'R7-EC',
      workitem_subject: 'Empty container only DELETE',
      workitem_type: 'Task',
      repo_id: repo.id,
      repo_common_dir: delFp,
      runner: 'agy',
      model: 'gemini-4-carbon-high',
      effort: 'high',
      actual_model: 'gemini-4-carbon-high',
      actual_effort: 'high',
      last_usage: '{}',
      permission_mode: 'workspace',
      workspace_mode: 'worktree',
      mode: 'execute',
      status: 'completed',
      worktree_path: '',
      workspace_root_path: emptyContPath,
      branch_name: 'ai/r7-ec',
      base_branch: 'develop',
      session_id: '',
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: nowDel,
      updated_at: nowDel,
    });
    const assetDirEc = path.join(config.RUN_ASSETS_DIR, runIdEmptyCont, 'screenshots');
    fs.mkdirSync(assetDirEc, { recursive: true });
    const assetFileEc = path.join(assetDirEc, 'keep-ec.png');
    fs.writeFileSync(assetFileEc, 'PNG_EC');

    // Inject deterministic EPERM on registry atomic write during DELETE /api/runs/:id?force=1
    gitRegistry.setWorktreeRegistryWriteHookForTests(() => {
      const e = new Error('EPERM: simulated registry write failure');
      e.code = 'EPERM';
      throw e;
    });
    const delFailResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdDel}?force=1`, {
      method: 'DELETE',
    });
    assert.equal(delFailResp.status, 409, 'DELETE MUST return 409 when deleteWorktreeRegistryEntry fails');
    assert.ok(db.getRunById(runIdDel), 'DB run record MUST remain intact on late registry delete failure');
    assert.equal(db.listRunWorkspaces(runIdDel).length, 1, 'run_workspaces MUST remain intact');
    assert.equal(fs.existsSync(assetFileDel), true, 'disk assets MUST remain intact');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtDel.worktreePath), 'registry entry MUST still exist for retry');

    // Clear write hook -> retry DELETE /api/runs/:id?force=1 succeeds cleanly!
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    const delRetryResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdDel}?force=1`, {
      method: 'DELETE',
    });
    assert.equal(delRetryResp.status, 200);
    assert.equal(db.getRunById(runIdDel), undefined);
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtDel.worktreePath), null);

    // 2c: Empty-container-only DELETE (0 managedTargets) MUST ALSO fail closed 409 on corrupt registry,
    // and cleanly delete the empty container once registry is healthy!
    const regBeforeEc = fs.readFileSync(regFile, 'utf8');
    try {
      fs.writeFileSync(regFile, '{CORRUPT_EC', 'utf8');
      const ecDelResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdEmptyCont}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(ecDelResp.status, 409, 'empty-container-only DELETE MUST return 409 on corrupt registry');
      assert.ok(db.getRunById(runIdEmptyCont), 'DB run MUST remain intact');
      assert.equal(fs.existsSync(emptyContPath), true, 'empty container MUST remain intact');
      assert.equal(fs.existsSync(assetFileEc), true, 'disk assets MUST remain intact');
    } finally {
      fs.writeFileSync(regFile, regBeforeEc, 'utf8');
    }
    const ecDelOkResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdEmptyCont}?force=1`, {
      method: 'DELETE',
    });
    assert.equal(ecDelOkResp.status, 200, 'healthy empty-container-only DELETE MUST succeed');
    assert.equal(db.getRunById(runIdEmptyCont), undefined);
    assert.equal(fs.existsSync(emptyContPath), false, 'healthy empty-container-only DELETE MUST remove empty container');
  } finally {
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(emptyContPath, { recursive: true, force: true });
    fs.rmSync(path.join(config.RUN_ASSETS_DIR, runIdEmptyCont), { recursive: true, force: true });
    if (db.getRunById(runIdEmptyCont)) db.deleteRunRecord(runIdEmptyCont);
    if (db.getRunById(runIdDel)) db.deleteRunRecord(runIdDel);
  }
});

test('R7-P1-02 + R7-P1-03: tokenless empty-fp rejects Repo B foreign stale adminDir (different name OR same name with different inode); trailing parent container enforces DB owner conflict (A/A/B); corrupt/symlink container markers & corrupt registry protect empty containers', async () => {
  // 1. R7-P1-02: Tokenless empty-fp entry with Repo B containing BOTH a differently-named AND same-named stale adminDir pointing to `wt.worktreePath`
  const repoAPath = makeTempRepo('codeup-auto-r7-p102-a-', true);
  const repoBPath = makeTempRepo('codeup-auto-r7-p102-b-', true);
  const repoAOffline = `${repoAPath}-offline`;
  cleanupDirs.push(repoAOffline);
  const repoA = registerRepo('repo-r7-p102', 'r7-p102-repo', repoAPath);

  const runId = 'runr7p102a';
  const wt = await gitSvc.createTaskWorktree(repoA, 'R7-P102', runId, 'develop');
  const wtName = path.basename(wt.worktreePath);
  const origReg = gitSvc.getWorktreeRegistryEntry(wt.worktreePath);
  assert.ok(origReg?.adminDir && origReg?.adminDirEntity);
  // Strip repoCommonDir AND worktreeToken (legacy tokenless entry retaining adminDir + adminDirEntity)
  gitRegistry.recordWorktreeRegistryEntry(wt.worktreePath, {
    ...origReg,
    repoCommonDir: '',
    worktreeToken: '',
  });
  const nowR7 = Date.now();
  const makeRunRow = (overrides) => ({
    workitem_id: 'wi-r7',
    workitem_serial: 'R7',
    workitem_subject: 'R7 test',
    workitem_type: 'Task',
    repo_id: repoA.id,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'completed',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: 'ai/r7',
    base_branch: 'develop',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: nowR7,
    updated_at: nowR7,
    ...overrides,
  });

  db.createRunRecord(
    makeRunRow({
      id: runId,
      workitem_id: 'wi-r7-p102',
      workitem_serial: 'R7-P102',
      workitem_subject: 'Tokenless empty fp Repo B bogus adminDir',
      repo_common_dir: '',
      worktree_path: wt.worktreePath,
      branch_name: wt.branchName,
    })
  );
  // Remove worktree directory from disk (leaving stale metadata on Repo A)
  fs.rmSync(wt.worktreePath, { recursive: true, force: true });

  // Swap Repo A -> unrelated Repo B at the EXACT same path, and plant a foreign stale adminDir in Repo B
  // pointing its `gitdir` back to `wt.worktreePath/.git`!
  fs.renameSync(repoAPath, repoAOffline);
  fs.renameSync(repoBPath, repoAPath);
  const bogusOtherAdmin = path.join(repoAPath, '.git', 'worktrees', 'bogus-other-entry');
  const bogusSameNameAdmin = path.join(repoAPath, '.git', 'worktrees', path.basename(origReg.adminDir));
  fs.mkdirSync(bogusOtherAdmin, { recursive: true });
  fs.writeFileSync(path.join(bogusOtherAdmin, 'gitdir'), `${path.join(wt.worktreePath, '.git')}\n`, 'utf8');
  fs.writeFileSync(path.join(bogusOtherAdmin, 'HEAD'), 'ref: refs/heads/develop\n', 'utf8');
  fs.mkdirSync(bogusSameNameAdmin, { recursive: true });
  fs.writeFileSync(path.join(bogusSameNameAdmin, 'gitdir'), `${path.join(wt.worktreePath, '.git')}\n`, 'utf8');
  fs.writeFileSync(path.join(bogusSameNameAdmin, 'HEAD'), 'ref: refs/heads/develop\n', 'utf8');

  const branchesBBefore = git(repoAPath, ['branch', '--list']);
  try {
    // a. recreateRunWorktree MUST reject 409 and preserve BOTH Repo B's adminDirs, branches, and Repo A's registry!
    let recErr = null;
    try {
      await manager.recreateRunWorktree(runId);
    } catch (e) {
      recErr = e;
    }
    assert.equal(recErr?.status, 409, 'recreateRunWorktree MUST reject 409 when Repo B has foreign/mismatched-entity adminDirs');
    assert.equal(fs.existsSync(bogusOtherAdmin), true, 'Repo B differently-named adminDir MUST NOT be deleted');
    assert.equal(fs.existsSync(bogusSameNameAdmin), true, 'Repo B same-named (different inode) adminDir MUST NOT be deleted');
    assert.equal(git(repoAPath, ['branch', '--list']), branchesBBefore);
    assert.ok(gitSvc.getWorktreeRegistryEntry(wt.worktreePath), 'Repo A registry MUST be preserved');

    // b. removeStorageWorktree(metadataOnly) MUST reject 409 and preserve BOTH Repo B's adminDirs & Repo A's registry!
    let metaErr = null;
    try {
      await storage.removeStorageWorktree(wtName, { metadataOnly: true });
    } catch (e) {
      metaErr = e;
    }
    assert.equal(metaErr?.statusCode, 409, 'metadataOnly retry MUST reject 409 on Repo B bogus adminDirs');
    assert.equal(fs.existsSync(bogusOtherAdmin), true);
    assert.equal(fs.existsSync(bogusSameNameAdmin), true);
    assert.ok(gitSvc.getWorktreeRegistryEntry(wt.worktreePath));

    // c. cleanupWorktree MUST fail closed and preserve BOTH Repo B's adminDirs & Repo A's registry!
    const cleanB = await gitSvc.cleanupWorktree(repoA.local_path, wt.worktreePath, wt.branchName, false, {
      force: true,
      expectedRunId: runId,
    });
    assert.equal(cleanB.removed, false);
    assert.equal(cleanB.reason, 'worktree_metadata_cleanup_failed');
    assert.equal(fs.existsSync(bogusOtherAdmin), true);
    assert.equal(fs.existsSync(bogusSameNameAdmin), true);
    assert.ok(gitSvc.getWorktreeRegistryEntry(wt.worktreePath));
  } finally {
    fs.renameSync(repoAPath, repoBPath);
    fs.renameSync(repoAOffline, repoAPath);
  }
  // Restore Repo A -> metadataOnly cleanup now positively proves preferredAdminDir via `adminDirEntity` and succeeds!
  const cleanedA = await storage.removeStorageWorktree(wtName, { metadataOnly: true });
  assert.equal(cleanedA.removed, true);
  assert.equal(gitSvc.getWorktreeRegistryEntry(wt.worktreePath), null);
  db.deleteRunRecord(runId);

  // 2. R7-P1-03a: Reverse A / A / B conflict — child registered to Run A, container marker = Run A, DB workspace_root_path = Run B!
  const contAAB = path.join(config.WORKTREES_DIR, 'ws-r7-aab-conflict');
  fs.mkdirSync(contAAB, { recursive: true });
  gitRegistry.writeManagedContainerMarker(contAAB, { runId: 'run-r7-aab-A', workitemSerial: 'R7-AAB-A' });
  const wtAAB = await gitSvc.createTaskWorktree(repoA, 'R7-AAB', 'run-r7-aab-A', 'develop', {
    parentContainerDir: contAAB,
    childDirName: 'child-a',
  });
  const repoAFp = await gitSvc.getRepoIdentityFingerprint(repoA.local_path);
  db.createRunRecord(
    makeRunRow({
      id: 'run-r7-aab-B',
      workitem_id: 'wi-r7-aab-B',
      workitem_serial: 'R7-AAB-B',
      workitem_subject: 'DB owner B holding container',
      repo_common_dir: repoAFp,
      workspace_root_path: contAAB,
      branch_name: 'ai/r7-aab-b',
    })
  );
  const delChildAAB = await storage.removeStorageWorktree('ws-r7-aab-conflict/child-a');
  assert.equal(delChildAAB.removed, true, 'child worktree A itself SHOULD be cleanly removed');
  assert.equal(fs.existsSync(wtAAB.worktreePath), false);
  assert.equal(
    fs.existsSync(contAAB),
    true,
    'parent container MUST be preserved when DB container owner (Run B) disagrees with child/marker (Run A)!'
  );
  assert.equal(
    gitRegistry.readManagedContainerMarker(contAAB)?.runId,
    'run-r7-aab-A',
    'marker inside preserved container MUST remain intact'
  );
  assert.equal(
    db.getRunById('run-r7-aab-B')?.workspace_root_path,
    contAAB,
    'Run B workspace_root_path MUST NOT be cleared when container was preserved'
  );
  fs.rmSync(contAAB, { recursive: true, force: true });
  db.deleteRunRecord('run-r7-aab-B');

  // 3. R7-P1-03b: Corrupt JSON marker & symlink marker in empty container + corrupt registry empty-container overview
  const contCorruptMarker = path.join(config.WORKTREES_DIR, 'ws-r7-corrupt-marker');
  fs.mkdirSync(contCorruptMarker, { recursive: true });
  fs.writeFileSync(path.join(contCorruptMarker, '.codeup-multi-ws.json'), '{BAD_JSON', 'utf8');
  db.createRunRecord(
    makeRunRow({
      id: 'run-r7-cm',
      workitem_id: 'wi-r7-cm',
      workitem_serial: 'R7-CM',
      workitem_subject: 'Corrupt marker container',
      repo_common_dir: repoAFp,
      workspace_root_path: contCorruptMarker,
      branch_name: 'ai/r7-cm',
    })
  );

  const contSymMarker = path.join(config.WORKTREES_DIR, 'ws-r7-sym-marker');
  fs.mkdirSync(contSymMarker, { recursive: true });
  const externalMarkerTarget = path.join(os.tmpdir(), `codeup-r7-ext-marker-${Date.now()}.json`);
  cleanupDirs.push(externalMarkerTarget);
  fs.writeFileSync(
    externalMarkerTarget,
    JSON.stringify({ version: 1, kind: 'codeup-multi-workspace-container', runId: 'run-r7-sym' }),
    'utf8'
  );
  let symMarkerCreated = false;
  try {
    fs.symlinkSync(externalMarkerTarget, path.join(contSymMarker, '.codeup-multi-ws.json'), 'file');
    symMarkerCreated = true;
  } catch (err) {
    // Only skip symlink assertion on explicit OS permission limits (e.g. Windows without Developer Mode)
    const code = err?.code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP') {
      throw err;
    }
  }
  db.createRunRecord(
    makeRunRow({
      id: 'run-r7-sym',
      workitem_id: 'wi-r7-sym',
      workitem_serial: 'R7-SYM',
      workitem_subject: 'Symlink marker container',
      repo_common_dir: repoAFp,
      workspace_root_path: contSymMarker,
      branch_name: 'ai/r7-sym',
    })
  );

  const contValidForCorruptReg = path.join(config.WORKTREES_DIR, 'ws-r7-valid-empty-corrupt-reg');
  fs.mkdirSync(contValidForCorruptReg, { recursive: true });
  gitRegistry.writeManagedContainerMarker(contValidForCorruptReg, { runId: 'run-r7-ve', workitemSerial: 'R7-VE' });

  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const regBackup = fs.existsSync(regFile) ? fs.readFileSync(regFile, 'utf8') : null;
  try {
    const ov1 = await storage.getStorageOverview();
    const cmItem = ov1.worktreeItems.find((w) => w.name === 'ws-r7-corrupt-marker');
    assert.ok(cmItem, 'corrupt-marker empty container should appear in overview');
    assert.equal(cmItem.protected, true);
    assert.equal(cmItem.protectionCode, 'ownership_mismatch');
    assert.equal(cmItem.canManualForceDelete, false);
    let cmErr = null;
    try {
      await storage.removeStorageWorktree('ws-r7-corrupt-marker');
    } catch (e) {
      cmErr = e;
    }
    assert.equal(cmErr?.statusCode, 409, 'corrupt marker container MUST reject manual delete 409');
    const cmBatchRes = await storage.tryBatchCleanupWorktree({
      worktreePath: contCorruptMarker,
      runId: 'run-r7-cm',
    });
    assert.equal(cmBatchRes.removed, false);
    assert.equal(cmBatchRes.reason, 'protected_path');
    assert.equal(cmBatchRes.detail, 'marker_invalid');
    assert.equal(fs.existsSync(contCorruptMarker), true);

    if (symMarkerCreated) {
      const symItem = ov1.worktreeItems.find((w) => w.name === 'ws-r7-sym-marker');
      assert.ok(symItem);
      assert.equal(symItem.protected, true);
      assert.equal(symItem.protectionCode, 'ownership_mismatch');
      assert.equal(symItem.canManualForceDelete, false);
      let symErr = null;
      try {
        await storage.removeStorageWorktree('ws-r7-sym-marker');
      } catch (e) {
        symErr = e;
      }
      assert.equal(symErr?.statusCode, 409, 'symlink marker container MUST reject manual delete 409');
      const symBatchRes = await storage.tryBatchCleanupWorktree({
        worktreePath: contSymMarker,
        runId: 'run-r7-sym',
      });
      assert.equal(symBatchRes.removed, false);
      assert.equal(symBatchRes.reason, 'protected_path');
      assert.equal(symBatchRes.detail, 'marker_invalid');
      assert.equal(fs.existsSync(externalMarkerTarget), true, 'external symlink target MUST remain untouched');
    }

    // Corrupt worktree-registry.json -> valid empty container MUST NOT be cleanable and MUST reject 409 + batch!
    fs.writeFileSync(regFile, '{CORRUPT_EMPTY_CONT_OV', 'utf8');
    const ovCorrupt = await storage.getStorageOverview();
    const veItem = ovCorrupt.worktreeItems.find((w) => w.name === 'ws-r7-valid-empty-corrupt-reg');
    assert.ok(veItem, 'valid empty container should appear in overview under corrupt registry');
    assert.equal(veItem.protected, true);
    assert.equal(veItem.protectionCode, 'ownership_mismatch');
    assert.equal(veItem.canManualForceDelete, false);
    let veErr = null;
    try {
      await storage.removeStorageWorktree('ws-r7-valid-empty-corrupt-reg');
    } catch (e) {
      veErr = e;
    }
    assert.equal(veErr?.statusCode, 409);
    const veBatchRes = await storage.tryBatchCleanupWorktree({
      worktreePath: contValidForCorruptReg,
    });
    assert.equal(veBatchRes.removed, false);
    assert.equal(veBatchRes.reason, 'unverified_ownership');
    assert.equal(veBatchRes.detail, 'worktree_registry_unreadable');
    assert.equal(fs.existsSync(contValidForCorruptReg), true);
  } finally {
    if (regBackup === null) {
      fs.rmSync(regFile, { force: true });
    } else {
      fs.writeFileSync(regFile, regBackup, 'utf8');
    }
    fs.rmSync(contCorruptMarker, { recursive: true, force: true });
    fs.rmSync(contSymMarker, { recursive: true, force: true });
    fs.rmSync(contValidForCorruptReg, { recursive: true, force: true });
    db.deleteRunRecord('run-r7-cm');
    db.deleteRunRecord('run-r7-sym');
  }
});

test('R8-ALL: linked cleanup enforces adminDirEntity & empty-fp proof; createTaskWorktree never deletes colliding registry/metadata; double-empty-fp EPERM stays retryable; multi-owner & queued empty containers rejected', async () => {
  const nowR8 = Date.now();
  const makeRunRow = (repoId, overrides) => ({
    workitem_id: 'wi-r8',
    workitem_serial: 'R8',
    workitem_subject: 'R8 test',
    workitem_type: 'Task',
    repo_id: repoId,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'completed',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: 'ai/r8',
    base_branch: 'develop',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: nowR8,
    updated_at: nowR8,
    ...overrides,
  });

  // 1. R8-P0-01: Normal linked worktree (recognized by `git worktree list` in Repo B) with tokenless
  //    double-empty-fp + valid `adminDirEntity` MUST reject BOTH removeStorageWorktree AND cleanupWorktree!
  const repoAPath = makeTempRepo('codeup-auto-r8-p001-a-', true);
  const repoBPath = makeTempRepo('codeup-auto-r8-p001-b-', true);
  const repoAOffline = `${repoAPath}-offline`;
  cleanupDirs.push(repoAOffline);
  const repoA = registerRepo('repo-r8-p001', 'r8-p001-repo', repoAPath);

  const runIdLinked = 'runr8linked1';
  const wtLinked = await gitSvc.createTaskWorktree(repoA, 'R8-LINK', runIdLinked, 'develop');
  const wtLinkedName = path.basename(wtLinked.worktreePath);
  const keepLinkedFile = path.join(wtLinked.worktreePath, 'keep-r8-linked.ts');
  fs.writeFileSync(keepLinkedFile, 'KEEP_R8_LINKED_USER_CODE\n', 'utf8');
  const origLinkedReg = gitSvc.getWorktreeRegistryEntry(wtLinked.worktreePath);
  assert.ok(origLinkedReg?.adminDir && origLinkedReg?.adminDirEntity);
  const adminBaseName = path.basename(origLinkedReg.adminDir);

  // Strip repoCommonDir & worktreeToken, retaining adminDir + adminDirEntity
  gitRegistry.recordWorktreeRegistryEntry(wtLinked.worktreePath, {
    ...origLinkedReg,
    repoCommonDir: '',
    worktreeToken: '',
  });
  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');

  // Swap Repo A -> Repo B at exact same path, and create a real Git-recognized worktree entry in Repo B
  // with the SAME adminDir name (different inode!) whose gitdir points to `wtLinked.worktreePath/.git`!
  fs.renameSync(repoAPath, repoAOffline);
  fs.renameSync(repoBPath, repoAPath);
  const repoBHeadSha = git(repoAPath, ['rev-parse', 'HEAD']).trim();
  const repoBAdminDir = path.join(repoAPath, '.git', 'worktrees', adminBaseName);
  const realWtLinked = fs.realpathSync(wtLinked.worktreePath);
  fs.mkdirSync(repoBAdminDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoBAdminDir, 'gitdir'),
    `${path.join(realWtLinked, '.git').replace(/\\/g, '/')}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(repoBAdminDir, 'HEAD'), `${repoBHeadSha}\n`, 'utf8');
  fs.writeFileSync(path.join(repoBAdminDir, 'commondir'), '../..\n', 'utf8');
  // Confirm `git worktree list` in Repo B ACTUALLY recognizes `wtLinked.worktreePath`!
  const listedInB = await gitSvc.listGitWorktrees(repoAPath);
  assert.ok(
    listedInB.some(
      (w) =>
        fs.realpathSync(w.path).toLowerCase() === realWtLinked.toLowerCase()
    ),
    'test fixture precondition: Repo B git worktree list must recognize wtLinked'
  );

  const regRawBeforeLinked = fs.readFileSync(regFile, 'utf8');
  let gitRemoveCalls = 0;
  const spyGitRemove = async () => {
    gitRemoveCalls += 1;
    throw new Error('runGitRemoveFn MUST NEVER be invoked when adminDirEntity mismatches');
  };
  try {
    let storageErr = null;
    try {
      await storage.removeStorageWorktree(wtLinkedName, { runGitRemoveFn: spyGitRemove });
    } catch (e) {
      storageErr = e;
    }
    assert.equal(storageErr?.statusCode, 409, 'removeStorageWorktree linked branch MUST reject 409 on adminDirEntity mismatch');
    assert.equal(gitRemoveCalls, 0, 'removeStorageWorktree MUST NOT invoke git worktree remove');
    assert.equal(fs.readFileSync(keepLinkedFile, 'utf8'), 'KEEP_R8_LINKED_USER_CODE\n');
    assert.equal(fs.existsSync(repoBAdminDir), true, 'Repo B adminDir MUST remain intact');
    assert.equal(fs.readFileSync(regFile, 'utf8'), regRawBeforeLinked, 'registry MUST remain untouched');

    const cwStrictRes = await gitSvc.cleanupWorktree(repoAPath, wtLinked.worktreePath, wtLinked.branchName, false, {
      force: true,
      expectedRunId: runIdLinked,
      runGitRemoveFn: spyGitRemove,
    });
    assert.equal(cwStrictRes.removed, false);
    assert.equal(cwStrictRes.reason, 'worktree_token_mismatch');

    const cwRes = await gitSvc.cleanupWorktree(repoAPath, wtLinked.worktreePath, wtLinked.branchName, false, {
      force: true,
      requireRegistry: false,
      expectedRunId: runIdLinked,
      runGitRemoveFn: spyGitRemove,
    });
    assert.equal(cwRes.removed, false);
    assert.equal(cwRes.reason, 'unverified_ownership');
    assert.equal(gitRemoveCalls, 0, 'cleanupWorktree MUST NOT invoke git worktree remove');
    assert.equal(fs.readFileSync(keepLinkedFile, 'utf8'), 'KEEP_R8_LINKED_USER_CODE\n');
    assert.equal(fs.existsSync(repoBAdminDir), true);
    assert.equal(fs.readFileSync(regFile, 'utf8'), regRawBeforeLinked);
  } finally {
    fs.renameSync(repoAPath, repoBPath);
    fs.renameSync(repoAOffline, repoAPath);
  }
  // Restore Repo A -> cleanup now verifies preferred adminDirEntity, persists verified fp, and removes cleanly!
  assert.equal((await storage.removeStorageWorktree(wtLinkedName)).removed, true);
  assert.equal(gitSvc.getWorktreeRegistryEntry(wtLinked.worktreePath), null);

  // 2. R8-P1-01: createTaskWorktree with colliding candidate path + historical registry NEVER deletes
  //    Repo B's foreign adminDirs (neither differently-named nor same-named) and NEVER deletes/overwrites old registry!
  const runIdCol = 'runr8col1';
  const wtColOrig = await gitSvc.createTaskWorktree(repoA, 'R8-COL', runIdCol, 'develop');
  const colRegOrig = gitSvc.getWorktreeRegistryEntry(wtColOrig.worktreePath);
  gitRegistry.recordWorktreeRegistryEntry(wtColOrig.worktreePath, {
    ...colRegOrig,
    repoCommonDir: '',
    worktreeToken: '',
  });
  fs.rmSync(wtColOrig.worktreePath, { recursive: true, force: true });

  fs.renameSync(repoAPath, repoAOffline);
  fs.renameSync(repoBPath, repoAPath);
  const colBogusOther = path.join(repoAPath, '.git', 'worktrees', 'r8-col-bogus-other');
  const colBogusSame = path.join(repoAPath, '.git', 'worktrees', path.basename(colRegOrig.adminDir));
  fs.mkdirSync(colBogusOther, { recursive: true });
  fs.writeFileSync(path.join(colBogusOther, 'gitdir'), `${path.join(wtColOrig.worktreePath, '.git')}\n`, 'utf8');
  fs.mkdirSync(colBogusSame, { recursive: true });
  fs.writeFileSync(path.join(colBogusSame, 'gitdir'), `${path.join(wtColOrig.worktreePath, '.git')}\n`, 'utf8');
  const colRegSnapshot = gitSvc.getWorktreeRegistryEntry(wtColOrig.worktreePath);
  let wtColNew = null;
  try {
    wtColNew = await gitSvc.createTaskWorktree(repoA, 'R8-COL', runIdCol, 'develop');
    assert.notEqual(
      path.resolve(wtColNew.worktreePath).toLowerCase(),
      path.resolve(wtColOrig.worktreePath).toLowerCase(),
      'createTaskWorktree MUST allocate a distinct path when candidate path has historical registry'
    );
    assert.equal(fs.existsSync(colBogusOther), true, 'Repo B differently-named stale adminDir MUST NOT be deleted');
    assert.equal(fs.existsSync(colBogusSame), true, 'Repo B same-named stale adminDir MUST NOT be deleted');
    assert.deepEqual(
      gitSvc.getWorktreeRegistryEntry(wtColOrig.worktreePath),
      colRegSnapshot,
      'historical registry entry MUST NOT be deleted or overwritten'
    );
    // Also verify createTaskWorktree fails cleanly when registry write hook throws EPERM without touching old registry
    gitRegistry.setWorktreeRegistryWriteHookForTests(() => {
      const e = new Error('EPERM: simulated create write failure');
      e.code = 'EPERM';
      throw e;
    });
    let createEpermErr = null;
    try {
      await gitSvc.createTaskWorktree(repoA, 'R8-COL', runIdCol, 'develop');
    } catch (e) {
      createEpermErr = e;
    }
    assert.ok(createEpermErr, 'createTaskWorktree MUST fail when registry cannot be written');
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    assert.deepEqual(
      gitSvc.getWorktreeRegistryEntry(wtColOrig.worktreePath),
      colRegSnapshot,
      'historical registry entry MUST remain untouched even after EPERM rollback'
    );
    assert.equal(fs.existsSync(colBogusOther), true);
    assert.equal(fs.existsSync(colBogusSame), true);
  } finally {
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    if (wtColNew) {
      await gitSvc.cleanupWorktree(repoAPath, wtColNew.worktreePath, wtColNew.branchName, true, {
        force: true,
        expectedRunId: runIdCol,
      });
    }
    fs.renameSync(repoAPath, repoBPath);
    fs.renameSync(repoAOffline, repoAPath);
  }
  assert.equal((await storage.removeStorageWorktree(path.basename(wtColOrig.worktreePath), { metadataOnly: true })).removed, true);

  // 3. R8-P1-02: Double-empty-fp + late registry delete EPERM on real Express DELETE /api/runs/:id?force=1
  //    MUST persist verified `repoCommonDir` before destroying adminDir so retry succeeds cleanly!
  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const runIdRetry = 'runr8efpretry1';
  const wtRetry = await gitSvc.createTaskWorktree(repoA, 'R8-RETRY', runIdRetry, 'develop');
  const origRetryReg = gitSvc.getWorktreeRegistryEntry(wtRetry.worktreePath);
  gitRegistry.recordWorktreeRegistryEntry(wtRetry.worktreePath, {
    ...origRetryReg,
    repoCommonDir: '', // double-empty-fp: BOTH registry and DB empty!
  });
  try {
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdRetry,
        workitem_id: 'wi-r8-retry',
        workitem_serial: 'R8-RETRY',
        workitem_subject: 'Double-empty-fp late EPERM retry',
        repo_common_dir: '',
        worktree_path: wtRetry.worktreePath,
        branch_name: wtRetry.branchName,
      }),
      [
        {
          id: 'ws-r8-retry-1',
          run_id: runIdRetry,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: wtRetry.worktreePath,
          branch_name: wtRetry.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: '',
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR8,
        },
      ]
    );
    const assetDirR8 = path.join(config.RUN_ASSETS_DIR, runIdRetry, 'screenshots');
    fs.mkdirSync(assetDirR8, { recursive: true });
    const assetFileR8 = path.join(assetDirR8, 'r8.png');
    fs.writeFileSync(assetFileR8, 'PNG_R8');

    // Case 3a: Fail 1st write (pre-destruction verified fp persist) -> 409, worktree & adminDir STILL intact!
    gitRegistry.setWorktreeRegistryWriteHookForTests(() => {
      const e = new Error('EPERM: 1st write fail');
      e.code = 'EPERM';
      throw e;
    });
    const preFailResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdRetry}?force=1`, {
      method: 'DELETE',
    });
    assert.equal(preFailResp.status, 409);
    assert.equal(fs.existsSync(wtRetry.worktreePath), true, 'worktree MUST NOT be deleted when pre-persist fails');
    assert.equal(fs.existsSync(origRetryReg.adminDir), true, 'adminDir MUST NOT be deleted when pre-persist fails');
    assert.ok(db.getRunById(runIdRetry));
    assert.equal(fs.existsSync(assetFileR8), true);

    // Case 3b: Allow 1st write (pre-destruction verified fp persist), fail 2nd write (`deleteWorktreeRegistryEntry` EPERM!)
    let writeCount = 0;
    gitRegistry.setWorktreeRegistryWriteHookForTests(() => {
      writeCount += 1;
      if (writeCount >= 2) {
        const e = new Error('EPERM: post-delete registry fail');
        e.code = 'EPERM';
        throw e;
      }
    });
    const postFailResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdRetry}?force=1`, {
      method: 'DELETE',
    });
    assert.equal(postFailResp.status, 409, 'late registry delete EPERM MUST return 409');
    assert.equal(fs.existsSync(wtRetry.worktreePath), false, 'worktree dir was removed');
    assert.equal(fs.existsSync(origRetryReg.adminDir), false, 'adminDir was removed');
    assert.ok(db.getRunById(runIdRetry), 'DB run MUST remain intact');
    assert.equal(fs.existsSync(assetFileR8), true, 'disk assets MUST remain intact');
    const persistedReg = gitSvc.getWorktreeRegistryEntry(wtRetry.worktreePath);
    assert.ok(persistedReg && persistedReg.repoCommonDir.length > 0, 'verified repoCommonDir MUST be persisted before adminDir destruction');

    // Clear write hook -> retry DELETE /api/runs/:id?force=1 succeeds cleanly with ZERO leftover registry!
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    const retryOkResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdRetry}?force=1`, {
      method: 'DELETE',
    });
    assert.equal(retryOkResp.status, 200, 'retry DELETE after EPERM cleared MUST succeed cleanly');
    assert.equal(db.getRunById(runIdRetry), undefined);
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtRetry.worktreePath), null, 'registry MUST be completely cleaned after retry');
  } finally {
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(path.join(config.RUN_ASSETS_DIR, runIdRetry), { recursive: true, force: true });
    if (db.getRunById(runIdRetry)) db.deleteRunRecord(runIdRetry);
  }

  // 4. R8-P1-03: Multi-DB-owner empty containers (marker=A, marker=B, no marker), queued owner, and batch caller runId mismatch
  const repoAFp = await gitSvc.getRepoIdentityFingerprint(repoA.local_path);
  const contMulti = path.join(config.WORKTREES_DIR, 'ws-r8-multi-db-owners');
  const contQueued = path.join(config.WORKTREES_DIR, 'ws-r8-queued-owner');
  const contBatchCaller = path.join(config.WORKTREES_DIR, 'ws-r8-batch-caller');
  fs.mkdirSync(contMulti, { recursive: true });
  fs.mkdirSync(contQueued, { recursive: true });
  fs.mkdirSync(contBatchCaller, { recursive: true });

  const multiRunIds = ['run-r8-mo-A', 'run-r8-mo-B', 'run-r8-queued', 'run-r8-bc-B'];
  try {
    db.createRunRecord(makeRunRow(repoA.id, { id: 'run-r8-mo-A', repo_common_dir: repoAFp, workspace_root_path: contMulti }));
    db.createRunRecord(makeRunRow(repoA.id, { id: 'run-r8-mo-B', repo_common_dir: repoAFp, workspace_root_path: contMulti }));
    db.createRunRecord(makeRunRow(repoA.id, { id: 'run-r8-queued', repo_common_dir: repoAFp, workspace_root_path: contQueued, status: 'queued' }));
    db.createRunRecord(makeRunRow(repoA.id, { id: 'run-r8-bc-B', repo_common_dir: repoAFp, workspace_root_path: contBatchCaller }));
    gitRegistry.writeManagedContainerMarker(contQueued, { runId: 'run-r8-queued', workitemSerial: 'R8-Q' });
    gitRegistry.writeManagedContainerMarker(contBatchCaller, { runId: 'run-r8-bc-B', workitemSerial: 'R8-BC' });

    // Multi-owner cases: marker=A, marker=B, and no marker
    for (const markerMode of ['run-r8-mo-A', 'run-r8-mo-B', null]) {
      const markerPath = path.join(contMulti, '.codeup-multi-ws.json');
      if (markerMode) {
        gitRegistry.writeManagedContainerMarker(contMulti, { runId: markerMode, workitemSerial: 'R8-MO' });
      } else {
        fs.rmSync(markerPath, { force: true });
      }
      const ovMulti = await storage.getStorageOverview();
      const moItem = ovMulti.worktreeItems.find((w) => w.name === 'ws-r8-multi-db-owners');
      assert.ok(moItem, `multi-owner (${markerMode}) should appear in overview`);
      assert.equal(moItem.protected, true);
      assert.equal(moItem.protectionCode, 'ownership_mismatch');
      assert.equal(moItem.canManualForceDelete, false);

      let mErr = null;
      try {
        await storage.removeStorageWorktree('ws-r8-multi-db-owners');
      } catch (e) {
        mErr = e;
      }
      assert.equal(mErr?.statusCode, 409, `multi-owner (${markerMode}): manual delete MUST reject 409`);
      const bRes = await storage.tryBatchCleanupWorktree({ worktreePath: contMulti });
      assert.equal(bRes.removed, false);
      assert.equal(bRes.reason, 'protected_path');
      assert.equal(bRes.detail, 'db_owner_mismatch');
      assert.equal(fs.existsSync(contMulti), true);
      assert.equal(db.getRunById('run-r8-mo-A')?.workspace_root_path, contMulti);
      assert.equal(db.getRunById('run-r8-mo-B')?.workspace_root_path, contMulti);
    }

    // Queued owner: overview protected, manual 409, batch active
    const ovQ = await storage.getStorageOverview();
    const qItem = ovQ.worktreeItems.find((w) => w.name === 'ws-r8-queued-owner');
    assert.ok(qItem);
    assert.equal(qItem.protected, true);
    assert.equal(qItem.protectionCode, 'active');
    assert.equal(qItem.canManualForceDelete, false);
    let qErr = null;
    try {
      await storage.removeStorageWorktree('ws-r8-queued-owner');
    } catch (e) {
      qErr = e;
    }
    assert.equal(qErr?.statusCode, 409, 'queued owner empty container MUST reject manual delete 409');
    const qBatch = await storage.tryBatchCleanupWorktree({ worktreePath: contQueued });
    assert.equal(qBatch.removed, false);
    assert.equal(qBatch.reason, 'active');
    assert.equal(fs.existsSync(contQueued), true);

    // Batch caller specifies runId=A while container marker=B and DB owner=B -> MUST reject!
    const bcBatch = await storage.tryBatchCleanupWorktree({
      worktreePath: contBatchCaller,
      runId: 'run-r8-caller-A',
    });
    assert.equal(bcBatch.removed, false);
    assert.equal(bcBatch.reason, 'protected_path');
    assert.equal(bcBatch.detail, 'marker_owner_mismatch');
    assert.equal(fs.existsSync(contBatchCaller), true);
    assert.equal(db.getRunById('run-r8-bc-B')?.workspace_root_path, contBatchCaller);
  } finally {
    fs.rmSync(contMulti, { recursive: true, force: true });
    fs.rmSync(contQueued, { recursive: true, force: true });
    fs.rmSync(contBatchCaller, { recursive: true, force: true });
    for (const rid of multiRunIds) {
      if (db.getRunById(rid)) db.deleteRunRecord(rid);
    }
  }
});

test('R9-ALL: legacy adminDir path check under non-empty fp; retry keeps preferredOnly scope; run-preserving cleanup persists verified fp to DB; empty adminDir recovery under empty fp; DELETE fails closed 409 on all ownership/identity/offline-repo mismatches', async () => {
  const nowR9 = Date.now();
  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const makeRunRow = (repoId, overrides) => ({
    workitem_id: 'wi-r9',
    workitem_serial: 'R9',
    workitem_subject: 'R9 test',
    workitem_type: 'Task',
    repo_id: repoId,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'completed',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: 'ai/r9',
    base_branch: 'develop',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: nowR9,
    updated_at: nowR9,
    ...overrides,
  });

  // 1. R9-P0-01: Same main repo with TWO real linked worktrees A & B; legacy registry for A has
  //    NON-EMPTY `repoCommonDir` + `adminDir` (A) and omits `dirEntity`, `adminDirEntity`, `worktreeToken`.
  //    Worktree B occupies A's path with its own distinct adminDir -> MUST reject 409 with 0 git calls!
  const repoSamePath = makeTempRepo('codeup-auto-r9-p001-', true);
  const repoSame = registerRepo('repo-r9-p001', 'r9-p001-repo', repoSamePath);
  const wtA = await gitSvc.createTaskWorktree(repoSame, 'R9-A', 'runr9a1', 'develop');
  const wtB = await gitSvc.createTaskWorktree(repoSame, 'R9-B', 'runr9b1', 'develop');
  const wtAName = path.basename(wtA.worktreePath);
  const regAOrig = gitSvc.getWorktreeRegistryEntry(wtA.worktreePath);
  const regBOrig = gitSvc.getWorktreeRegistryEntry(wtB.worktreePath);
  assert.ok(regAOrig?.repoCommonDir && regAOrig?.adminDir && regBOrig?.adminDir);
  assert.notEqual(
    path.resolve(regAOrig.adminDir).toLowerCase(),
    path.resolve(regBOrig.adminDir).toLowerCase()
  );

  // Move A aside, move B to A's path (updating B's adminDir/gitdir so `git worktree list` sees B at A's path!)
  const asideWtA = `${wtA.worktreePath}-aside`;
  const origWtBPath = wtB.worktreePath;
  cleanupDirs.push(asideWtA);
  const keepBFile = path.join(wtB.worktreePath, 'uncommitted-b.ts');
  fs.writeFileSync(keepBFile, 'KEEP_WORKTREE_B_IN_SAME_REPO\n', 'utf8');
  fs.renameSync(wtA.worktreePath, asideWtA);
  fs.renameSync(origWtBPath, wtA.worktreePath);
  const realAPath = fs.realpathSync(wtA.worktreePath);
  fs.writeFileSync(
    path.join(regBOrig.adminDir, 'gitdir'),
    `${path.join(realAPath, '.git').replace(/\\/g, '/')}\n`,
    'utf8'
  );
  // Write legacy-compatible registry entry for A's path: non-empty repoCommonDir + adminDir, NO dirEntity/adminDirEntity/worktreeToken!
  const {
    dirEntity: _d1,
    adminDirEntity: _d2,
    worktreeToken: _d3,
    ...legacyAEntry
  } = regAOrig;
  gitRegistry.recordWorktreeRegistryEntry(wtA.worktreePath, legacyAEntry);
  const regRawBeforeR9P0 = fs.readFileSync(regFile, 'utf8');

  let r9P0GitCalls = 0;
  const spyNoGitRemove = async () => {
    r9P0GitCalls += 1;
    throw new Error('git worktree remove MUST NOT be invoked when recordedAdminDir mismatches');
  };
  try {
    let errP0 = null;
    try {
      await storage.removeStorageWorktree(wtAName, { runGitRemoveFn: spyNoGitRemove });
    } catch (e) {
      errP0 = e;
    }
    assert.equal(errP0?.statusCode, 409, 'legacy non-empty fp entry MUST reject 409 when live adminDir != recordedAdminDir');
    assert.equal(r9P0GitCalls, 0);
    assert.equal(fs.readFileSync(path.join(wtA.worktreePath, 'uncommitted-b.ts'), 'utf8'), 'KEEP_WORKTREE_B_IN_SAME_REPO\n');
    assert.equal(fs.existsSync(regAOrig.adminDir), true, 'adminDir A MUST remain intact');
    assert.equal(fs.existsSync(regBOrig.adminDir), true, 'adminDir B MUST remain intact');
    assert.equal(fs.readFileSync(regFile, 'utf8'), regRawBeforeR9P0);

    const cwP0 = await gitSvc.cleanupWorktree(repoSamePath, wtA.worktreePath, wtA.branchName, false, {
      force: true,
      requireRegistry: false,
      runGitRemoveFn: spyNoGitRemove,
    });
    assert.equal(cwP0.removed, false);
    assert.equal(cwP0.reason, 'unverified_ownership');
    assert.equal(r9P0GitCalls, 0);
  } finally {
    // Restore A & B to their original paths and clean up cleanly
    fs.renameSync(wtA.worktreePath, origWtBPath);
    const realBPath = fs.realpathSync(origWtBPath);
    fs.writeFileSync(
      path.join(regBOrig.adminDir, 'gitdir'),
      `${path.join(realBPath, '.git').replace(/\\/g, '/')}\n`,
      'utf8'
    );
    fs.renameSync(asideWtA, wtA.worktreePath);
    gitRegistry.recordWorktreeRegistryEntry(wtA.worktreePath, regAOrig);
    await gitSvc.cleanupWorktree(repoSamePath, wtA.worktreePath, wtA.branchName, false, {
      force: true,
      expectedRunId: 'runr9a1',
    });
    await gitSvc.cleanupWorktree(repoSamePath, origWtBPath, wtB.branchName, false, {
      force: true,
      expectedRunId: 'runr9b1',
    });
  }

  // 2. R9-P1-01: Pre-persisting verified repoCommonDir on 1st attempt + EPERM on registry delete MUST NOT
  //    expand retry cleanup to a sibling stale adminDir in the same repo!
  const wtSib = await gitSvc.createTaskWorktree(repoSame, 'R9-SIB', 'runr9sib1', 'develop');
  const wtSibName = path.basename(wtSib.worktreePath);
  const regSibOrig = gitSvc.getWorktreeRegistryEntry(wtSib.worktreePath);
  gitRegistry.recordWorktreeRegistryEntry(wtSib.worktreePath, {
    ...regSibOrig,
    repoCommonDir: '',
    worktreeToken: '', // tokenless entry retaining adminDir + adminDirEntity
  });
  const realSibWtPath = fs.realpathSync(wtSib.worktreePath);
  fs.rmSync(wtSib.worktreePath, { recursive: true, force: true });
  const siblingAdminDir = path.join(repoSamePath, '.git', 'worktrees', 'r9-unrelated-sibling-admin');
  const siblingNoteFile = path.join(siblingAdminDir, 'keep-sibling.txt');
  fs.mkdirSync(siblingAdminDir, { recursive: true });
  fs.writeFileSync(
    path.join(siblingAdminDir, 'gitdir'),
    `${path.join(realSibWtPath, '.git').replace(/\\/g, '/')}\n`,
    'utf8'
  );
  fs.writeFileSync(siblingNoteFile, 'KEEP_SIBLING_ADMIN\n', 'utf8');

  try {
    let sibWriteCount = 0;
    gitRegistry.setWorktreeRegistryWriteHookForTests(() => {
      sibWriteCount += 1;
      if (sibWriteCount >= 2) {
        const e = new Error('EPERM: simulated 2nd write fail on sibling test');
        e.code = 'EPERM';
        throw e;
      }
    });
    let sibErr1 = null;
    try {
      await storage.removeStorageWorktree(wtSibName, { metadataOnly: true });
    } catch (e) {
      sibErr1 = e;
    }
    assert.equal(sibErr1?.statusCode, 409, '1st attempt fails on final registry delete EPERM');
    assert.equal(fs.existsSync(regSibOrig.adminDir), false, 'preferred adminDir A was cleaned');
    assert.equal(fs.existsSync(siblingNoteFile), true, 'sibling adminDir B preserved on 1st attempt');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtSib.worktreePath)?.repoCommonDir, 'verified fp persisted');

    // Clear EPERM and retry -> MUST succeed cleanly AND preserve sibling adminDir B!
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    const sibRetry = await storage.removeStorageWorktree(wtSibName, { metadataOnly: true });
    assert.equal(sibRetry.removed, true, 'retry MUST succeed cleanly');
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtSib.worktreePath), null);
    assert.equal(fs.readFileSync(siblingNoteFile, 'utf8'), 'KEEP_SIBLING_ADMIN\n', 'retry MUST NOT touch unrelated sibling adminDir!');

    // R10-P1-01: A 3rd duplicate metadataOnly call AFTER registry was deleted MUST return 404
    // and NEVER expand to repo-wide enumeration that would delete sibling adminDir B!
    let sibDupErr = null;
    try {
      await storage.removeStorageWorktree(wtSibName, { metadataOnly: true });
    } catch (e) {
      sibDupErr = e;
    }
    assert.equal(sibDupErr?.statusCode, 404, 'R10-P1-01: duplicate metadataOnly after registry deletion MUST return 404');
    assert.equal(fs.existsSync(path.join(siblingAdminDir, 'gitdir')), true, 'sibling gitdir MUST remain untouched');
    assert.equal(fs.readFileSync(siblingNoteFile, 'utf8'), 'KEEP_SIBLING_ADMIN\n', 'sibling files MUST remain untouched');
  } finally {
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    fs.rmSync(siblingAdminDir, { recursive: true, force: true });
  }

  // 3. R9-P1-02: Run-preserving cleanup on double-empty-fp (both single-repo via POST /cleanup AND
  //    multi-workspace linked/primary via removeStorageWorktree) MUST persist verified repo_common_dir
  //    into DB so subsequent recreateRunWorktree() rejects swapped Repo B with 409!
  const repoP102APath = makeTempRepo('codeup-auto-r9-p102-a-', true);
  const repoP102BPath = makeTempRepo('codeup-auto-r9-p102-b-', true);
  fs.writeFileSync(path.join(repoP102BPath, 'foreign-b.txt'), 'FOREIGN_B_IDENTITY\n', 'utf8');
  git(repoP102BPath, ['add', '.']);
  git(repoP102BPath, ['commit', '--amend', '-m', 'init foreign repo B']);
  const repoP102LinkPath = makeTempRepo('codeup-auto-r9-p102-l-', true);
  const repoP102LinkBPath = makeTempRepo('codeup-auto-r9-p102-lb-', true);
  fs.writeFileSync(path.join(repoP102LinkBPath, 'foreign-lb.txt'), 'FOREIGN_LINK_B_IDENTITY\n', 'utf8');
  git(repoP102LinkBPath, ['add', '.']);
  git(repoP102LinkBPath, ['commit', '--amend', '-m', 'init foreign linked repo B']);
  const repoP102A = registerRepo('repo-r9-p102-a', 'r9-p102-a', repoP102APath);
  const repoP102Link = registerRepo('repo-r9-p102-l', 'r9-p102-l', repoP102LinkPath);
  const repoP102ABak = `${repoP102APath}-bak`;
  const repoP102LinkBak = `${repoP102LinkPath}-bak`;
  cleanupDirs.push(repoP102ABak, repoP102LinkBak);

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const singleRunId = 'runr9p102single1';
  const multiRunId = 'runr9p102multi1';
  const multiContDir = path.join(config.WORKTREES_DIR, 'ws-r9-p102-multi');
  try {
    // 3a. Single legacy run (zero run_workspaces rows, empty DB & registry fp) cleaned via POST /api/runs/:id/cleanup
    const wtSingle = await gitSvc.createTaskWorktree(repoP102A, 'R9-S102', singleRunId, 'develop');
    const regSingle = gitSvc.getWorktreeRegistryEntry(wtSingle.worktreePath);
    gitRegistry.recordWorktreeRegistryEntry(wtSingle.worktreePath, { ...regSingle, repoCommonDir: '' });
    db.createRunRecord(
      makeRunRow(repoP102A.id, {
        id: singleRunId,
        workitem_serial: 'R9-S102',
        repo_common_dir: '',
        worktree_path: wtSingle.worktreePath,
        branch_name: wtSingle.branchName,
      })
    );
    const postCleanResp = await fetch(`http://127.0.0.1:${port}/api/runs/${singleRunId}/cleanup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(postCleanResp.status, 200, 'POST /cleanup on double-empty-fp legacy single run MUST succeed');
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtSingle.worktreePath), null);
    assert.ok(
      db.getRunById(singleRunId)?.repo_common_dir,
      'POST /cleanup MUST persist verified repo_common_dir into runs table before deleting registry!'
    );

    // 3b. Multi-workspace run (primary + linked, BOTH double-empty-fp) cleaned via removeStorageWorktree
    fs.mkdirSync(multiContDir, { recursive: true });
    gitRegistry.writeManagedContainerMarker(multiContDir, { runId: multiRunId, workitemSerial: 'R9-M102' });
    const wtMPrimary = await gitSvc.createTaskWorktree(repoP102A, 'R9-M102', multiRunId, 'develop', {
      parentContainerDir: multiContDir,
      childDirName: 'primary-a',
      workspaceId: 'ws-r9-m-prim',
    });
    const wtMLinked = await gitSvc.createTaskWorktree(repoP102Link, 'R9-M102', multiRunId, 'develop', {
      parentContainerDir: multiContDir,
      childDirName: 'linked-l',
      workspaceId: 'ws-r9-m-link',
    });
    const regMP = gitSvc.getWorktreeRegistryEntry(wtMPrimary.worktreePath);
    const regML = gitSvc.getWorktreeRegistryEntry(wtMLinked.worktreePath);
    gitRegistry.recordWorktreeRegistryEntry(wtMPrimary.worktreePath, { ...regMP, repoCommonDir: '' });
    gitRegistry.recordWorktreeRegistryEntry(wtMLinked.worktreePath, { ...regML, repoCommonDir: '' });
    db.createRunWithWorkspaces(
      makeRunRow(repoP102A.id, {
        id: multiRunId,
        workitem_serial: 'R9-M102',
        repo_common_dir: '',
        worktree_path: wtMPrimary.worktreePath,
        workspace_root_path: multiContDir,
        branch_name: wtMPrimary.branchName,
      }),
      [
        {
          id: 'ws-r9-m-prim',
          run_id: multiRunId,
          repo_id: repoP102A.id,
          repo_name: repoP102A.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoP102A.local_path,
          worktree_path: wtMPrimary.worktreePath,
          branch_name: wtMPrimary.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: '',
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR9,
        },
        {
          id: 'ws-r9-m-link',
          run_id: multiRunId,
          repo_id: repoP102Link.id,
          repo_name: repoP102Link.name,
          role: 'linked',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoP102Link.local_path,
          worktree_path: wtMLinked.worktreePath,
          branch_name: wtMLinked.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: '',
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 1,
          created_at: nowR9,
        },
      ]
    );
    // Clean linked first -> verify runs.repo_common_dir stays '' (linked NEVER overwrites primary mirror!)
    // while linked ws.repo_common_dir IS persisted!
    assert.equal((await storage.removeStorageWorktree('ws-r9-p102-multi/linked-l')).removed, true);
    assert.equal(db.getRunById(multiRunId)?.repo_common_dir, '', 'cleaning linked ws MUST NOT overwrite runs.repo_common_dir');
    assert.ok(db.getRunWorkspaceById(multiRunId, 'ws-r9-m-link')?.repo_common_dir, 'linked ws repo_common_dir MUST be persisted');
    // Clean primary next -> verify BOTH primary ws AND runs.repo_common_dir are persisted!
    assert.equal((await storage.removeStorageWorktree('ws-r9-p102-multi/primary-a')).removed, true);
    assert.ok(db.getRunById(multiRunId)?.repo_common_dir, 'primary cleanup MUST persist runs.repo_common_dir');
    assert.ok(db.getRunWorkspaceById(multiRunId, 'ws-r9-m-prim')?.repo_common_dir, 'primary ws repo_common_dir MUST be persisted');

    // Swap BOTH repos to unrelated Repo B -> BOTH single AND multi recreateRunWorktree MUST reject 409!
    fs.renameSync(repoP102APath, repoP102ABak);
    fs.renameSync(repoP102BPath, repoP102APath);
    fs.renameSync(repoP102LinkPath, repoP102LinkBak);
    fs.renameSync(repoP102LinkBPath, repoP102LinkPath);
    const branchesP102B = git(repoP102APath, ['branch', '--list']);
    const branchesLinkB = git(repoP102LinkPath, ['branch', '--list']);
    try {
      let errSingleRec = null;
      try {
        await manager.recreateRunWorktree(singleRunId);
      } catch (e) {
        errSingleRec = e;
      }
      assert.equal(errSingleRec?.status, 409, 'single recreate MUST reject 409 on swapped Repo B after normal cleanup');

      let errMultiLinkRec = null;
      try {
        await manager.recreateRunWorktree(multiRunId, 'ws-r9-m-link');
      } catch (e) {
        errMultiLinkRec = e;
      }
      assert.equal(errMultiLinkRec?.status, 409, 'multi linked recreate MUST reject 409 on swapped Repo B');

      let errMultiPrimRec = null;
      try {
        await manager.recreateRunWorktree(multiRunId, 'ws-r9-m-prim');
      } catch (e) {
        errMultiPrimRec = e;
      }
      assert.equal(errMultiPrimRec?.status, 409, 'multi primary recreate MUST reject 409 on swapped Repo B');
      assert.equal(git(repoP102APath, ['branch', '--list']), branchesP102B);
      assert.equal(git(repoP102LinkPath, ['branch', '--list']), branchesLinkB);
    } finally {
      fs.renameSync(repoP102APath, repoP102BPath);
      fs.renameSync(repoP102ABak, repoP102APath);
      fs.renameSync(repoP102LinkPath, repoP102LinkBPath);
      fs.renameSync(repoP102LinkBak, repoP102LinkPath);
    }

    // 4. R9-P1-03: Empty-adminDir recovery (all files including owner token already unlinked on prior
    //    EBUSY, leaving empty adminDir matching `adminDirEntity` while `worktreeToken` is still non-empty
    //    in registry AND `repoCommonDir` is empty `""`) MUST work across cleanupWorktree, metadataOnly, AND recreate!
    const makeEmptyAdminCase = async (tag, runIdCase) => {
      const wtE = await gitSvc.createTaskWorktree(repoP102A, tag, runIdCase, 'develop');
      const regE = gitSvc.getWorktreeRegistryEntry(wtE.worktreePath);
      assert.ok(regE?.adminDir && regE?.adminDirEntity && regE?.worktreeToken);
      gitRegistry.recordWorktreeRegistryEntry(wtE.worktreePath, {
        ...regE,
        repoCommonDir: '',
      });
      fs.rmSync(wtE.worktreePath, { recursive: true, force: true });
      // Empty out ALL files inside adminDir WITHOUT deleting adminDir itself (preserves inode!)
      for (const child of fs.readdirSync(regE.adminDir)) {
        fs.rmSync(path.join(regE.adminDir, child), { recursive: true, force: true });
      }
      assert.equal(fs.readdirSync(regE.adminDir).length, 0);
      return { wtE, regE };
    };

    // 4a. Negative guards on empty adminDir (stray file, locked file, swapped inode) + positive cleanupWorktree recovery
    const { wtE: wtECw, regE: regECw } = await makeEmptyAdminCase('R9-ECW', 'runr9ecw1');
    const strayF = path.join(regECw.adminDir, 'unexpected.txt');
    fs.writeFileSync(strayF, 'KEEP\n', 'utf8');
    assert.equal(
      (await gitSvc.cleanupWorktree(repoP102APath, wtECw.worktreePath, wtECw.branchName, false, { force: true })).removed,
      false,
      'non-empty adminDir missing gitdir+token MUST be rejected'
    );
    assert.equal(fs.existsSync(strayF), true);
    fs.unlinkSync(strayF);

    const lockF = path.join(regECw.adminDir, 'locked');
    fs.writeFileSync(lockF, 'locked\n', 'utf8');
    assert.equal(
      (await gitSvc.cleanupWorktree(repoP102APath, wtECw.worktreePath, wtECw.branchName, false, { force: true })).removed,
      false,
      'locked empty adminDir MUST be rejected'
    );
    fs.unlinkSync(lockF);

    // Swapped inode on empty adminDir MUST be rejected!
    const adminAside = `${regECw.adminDir}-aside`;
    fs.renameSync(regECw.adminDir, adminAside);
    fs.mkdirSync(regECw.adminDir, { recursive: true });
    assert.equal(
      (await gitSvc.cleanupWorktree(repoP102APath, wtECw.worktreePath, wtECw.branchName, false, { force: true })).removed,
      false,
      'swapped-inode empty adminDir MUST be rejected'
    );
    fs.rmdirSync(regECw.adminDir);
    fs.renameSync(adminAside, regECw.adminDir);

    // Genuine empty adminDir recovers cleanly via cleanupWorktree!
    const cwEmptyOk = await gitSvc.cleanupWorktree(repoP102APath, wtECw.worktreePath, wtECw.branchName, false, {
      force: true,
      expectedRunId: 'runr9ecw1',
    });
    assert.equal(cwEmptyOk.removed, true, 'empty-fp empty adminDir MUST recover via cleanupWorktree');
    assert.equal(fs.existsSync(regECw.adminDir), false);
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtECw.worktreePath), null);

    // 4b. Recover via storage.removeStorageWorktree(metadataOnly)
    const { wtE: wtEMeta, regE: regEMeta } = await makeEmptyAdminCase('R9-EMETA', 'runr9emeta1');
    const metaEmptyOk = await storage.removeStorageWorktree(path.basename(wtEMeta.worktreePath), {
      metadataOnly: true,
    });
    assert.equal(metaEmptyOk.removed, true, 'empty-fp empty adminDir MUST recover via metadataOnly');
    assert.equal(fs.existsSync(regEMeta.adminDir), false);
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtEMeta.worktreePath), null);

    // 4c. Recover via manager.recreateRunWorktree
    const recEmptyRunId = 'runr9erec1';
    const { wtE: wtERec, regE: regERec } = await makeEmptyAdminCase('R9-EREC', recEmptyRunId);
    db.createRunRecord(
      makeRunRow(repoP102A.id, {
        id: recEmptyRunId,
        workitem_serial: 'R9-EREC',
        repo_common_dir: '',
        worktree_path: wtERec.worktreePath,
        branch_name: wtERec.branchName,
      })
    );
    const recEmptyOk = await manager.recreateRunWorktree(recEmptyRunId);
    assert.ok(fs.existsSync(recEmptyOk.worktree.worktreePath), 'empty-fp empty adminDir MUST recover via recreateRunWorktree');
    assert.ok(fs.existsSync(regERec.adminDir) || gitSvc.getWorktreeRegistryEntry(recEmptyOk.worktree.worktreePath));
    db.deleteRunRecord(recEmptyRunId);
    await gitSvc.cleanupWorktree(repoP102APath, recEmptyOk.worktree.worktreePath, recEmptyOk.worktree.branchName, false, {
      force: true,
      expectedRunId: recEmptyRunId,
    });

    // 5. R9-P1-04: Real Express DELETE /api/runs/:id?force=1 MUST return 409 (and preserve DB, workspaces,
    //    disk assets, registry, user files) on ALL ownership/identity/offline-repo mismatches!
    const runIdDelGuard = 'runr9delguard1';
    const wtDelG = await gitSvc.createTaskWorktree(repoP102A, 'R9-DG', runIdDelGuard, 'develop');
    const keepDG = path.join(wtDelG.worktreePath, 'keep-dg.ts');
    fs.writeFileSync(keepDG, 'KEEP_DG_FILE\n', 'utf8');
    const regDGOrig = gitSvc.getWorktreeRegistryEntry(wtDelG.worktreePath);
    const fpDG = await gitSvc.getRepoIdentityFingerprint(repoP102APath);
    db.createRunWithWorkspaces(
      makeRunRow(repoP102A.id, {
        id: runIdDelGuard,
        workitem_serial: 'R9-DG',
        repo_common_dir: fpDG,
        worktree_path: wtDelG.worktreePath,
        branch_name: wtDelG.branchName,
      }),
      [
        {
          id: 'ws-r9-dg-1',
          run_id: runIdDelGuard,
          repo_id: repoP102A.id,
          repo_name: repoP102A.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoP102A.local_path,
          worktree_path: wtDelG.worktreePath,
          branch_name: wtDelG.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: fpDG,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR9,
        },
      ]
    );
    const assetDirDG = path.join(config.RUN_ASSETS_DIR, runIdDelGuard, 'screenshots');
    fs.mkdirSync(assetDirDG, { recursive: true });
    const assetFileDG = path.join(assetDirDG, 'dg.png');
    fs.writeFileSync(assetFileDG, 'PNG_DG');

    const assertDeleteBlocked409 = async (label) => {
      const regSnap = fs.readFileSync(regFile, 'utf8');
      const resp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdDelGuard}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(resp.status, 409, `${label}: DELETE MUST return 409`);
      assert.ok(db.getRunById(runIdDelGuard), `${label}: DB run MUST remain intact`);
      assert.equal(db.listRunWorkspaces(runIdDelGuard).length, 1, `${label}: run_workspaces MUST remain intact`);
      assert.equal(fs.existsSync(assetFileDG), true, `${label}: disk assets MUST remain intact`);
      assert.equal(fs.readFileSync(keepDG, 'utf8'), 'KEEP_DG_FILE\n', `${label}: user file MUST remain intact`);
      assert.equal(fs.readFileSync(regFile, 'utf8'), regSnap, `${label}: registry MUST remain unchanged`);
    };

    try {
      // 5a. Missing token in registry
      gitRegistry.recordWorktreeRegistryEntry(wtDelG.worktreePath, { ...regDGOrig, worktreeToken: '' });
      await assertDeleteBlocked409('missing-token');

      // 5b. Mismatched token in registry
      gitRegistry.recordWorktreeRegistryEntry(wtDelG.worktreePath, {
        ...regDGOrig,
        worktreeToken: 'wrong-token-value',
      });
      await assertDeleteBlocked409('token-mismatch');

      // 5c. Mismatched runId in registry
      gitRegistry.recordWorktreeRegistryEntry(wtDelG.worktreePath, {
        ...regDGOrig,
        runId: 'other-run-owner',
      });
      await assertDeleteBlocked409('runId-mismatch');

      // 5d. Mismatched dirEntity in registry
      gitRegistry.recordWorktreeRegistryEntry(wtDelG.worktreePath, {
        ...regDGOrig,
        dirEntity: { dev: regDGOrig.dirEntity.dev, ino: (BigInt(regDGOrig.dirEntity.ino) + 99999n).toString() },
      });
      await assertDeleteBlocked409('dirEntity-mismatch');

      // 5e. Offline main repo (`repo_missing`)
      gitRegistry.recordWorktreeRegistryEntry(wtDelG.worktreePath, regDGOrig);
      fs.renameSync(repoP102APath, repoP102ABak);
      try {
        await assertDeleteBlocked409('repo-offline');
      } finally {
        fs.renameSync(repoP102ABak, repoP102APath);
      }

      // Restore healthy state -> DELETE now succeeds 200 cleanly!
      const dgOk = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdDelGuard}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(dgOk.status, 200);
      assert.equal(db.getRunById(runIdDelGuard), undefined);
      assert.equal(gitSvc.getWorktreeRegistryEntry(wtDelG.worktreePath), null);
    } finally {
      if (fs.existsSync(repoP102ABak) && !fs.existsSync(repoP102APath)) {
        fs.renameSync(repoP102ABak, repoP102APath);
      }
      fs.rmSync(path.join(config.RUN_ASSETS_DIR, runIdDelGuard), { recursive: true, force: true });
      if (db.getRunById(runIdDelGuard)) db.deleteRunRecord(runIdDelGuard);
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(multiContDir, { recursive: true, force: true });
    if (db.getRunById(singleRunId)) db.deleteRunRecord(singleRunId);
    if (db.getRunById(multiRunId)) db.deleteRunRecord(multiRunId);
  }
});

test('R10-ALL: broken linked gitdir admin path check; multi-workspace DELETE & recreate partial failure preserve verified fp; legacy path/URL fp upgraded to v2 without creds; multi-run worktree_path DB conflict rejected; DELETE blocks not_linked_worktree & unsafe_path_change; empty-admin recovery never falls through to recursive delete', async () => {
  const nowR10 = Date.now();
  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const makeRunRow = (repoId, overrides) => ({
    workitem_id: 'wi-r10',
    workitem_serial: 'R10',
    workitem_subject: 'R10 test',
    workitem_type: 'Task',
    repo_id: repoId,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'completed',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: 'ai/r10',
    base_branch: 'develop',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: nowR10,
    updated_at: nowR10,
    ...overrides,
  });

  const repoAPath = makeTempRepo('codeup-auto-r10-a-', true);
  const repoBPath = makeTempRepo('codeup-auto-r10-b-', true);
  const repoLinkPath = makeTempRepo('codeup-auto-r10-l-', true);
  const repoABak = `${repoAPath}-bak`;
  cleanupDirs.push(repoABak);
  const repoA = registerRepo('repo-r10-a', 'r10-a', repoAPath);
  const repoLink = registerRepo('repo-r10-l', 'r10-l', repoLinkPath);

  // 1. R10-P0-01b: `.git linked` orphan pointing to a DIFFERENT, already-missing adminDir while
  //    main repo is online and `repoCommonDir` is non-empty -> MUST reject 409!
  const wtDeadPtr = await gitSvc.createTaskWorktree(repoA, 'R10-DP', 'runr10dp1', 'develop');
  const wtDeadPtrName = path.basename(wtDeadPtr.worktreePath);
  const keepDeadPtrFile = path.join(wtDeadPtr.worktreePath, 'keep-dead-ptr.ts');
  fs.writeFileSync(keepDeadPtrFile, 'KEEP_DEAD_PTR\n', 'utf8');
  const regDPOrig = gitSvc.getWorktreeRegistryEntry(wtDeadPtr.worktreePath);
  const origDotGitDP = fs.readFileSync(path.join(wtDeadPtr.worktreePath, '.git'), 'utf8');
  // Point `.git` to a DIFFERENT, non-existent adminDir path inside repoA
  const bogusMissingAdmin = path.join(repoAPath, '.git', 'worktrees', 'different-missing-admin-r10');
  fs.unlinkSync(path.join(wtDeadPtr.worktreePath, '.git'));
  fs.writeFileSync(
    path.join(wtDeadPtr.worktreePath, '.git'),
    `gitdir: ${bogusMissingAdmin.replace(/\\/g, '/')}\n`,
    'utf8'
  );
  // Move real adminDir OUTSIDE `.git/worktrees/` so `listGitWorktrees()` truly stops enumerating it
  // (TEST-01: guarantees we actually exercise the orphan `gitdirAdminPathMismatch` branch!)
  const dpAdminAside = path.join(os.tmpdir(), `codeup-auto-r10-dp-aside-${Date.now()}`);
  cleanupDirs.push(dpAdminAside);
  fs.renameSync(regDPOrig.adminDir, dpAdminAside);
  try {
    const listedBeforeDP = await gitSvc.listGitWorktrees(repoAPath);
    assert.equal(
      listedBeforeDP.some(
        (w) =>
          config.normalizePathForCompare(w.path) ===
          config.normalizePathForCompare(wtDeadPtr.worktreePath)
      ),
      false,
      'TEST-01: listGitWorktrees MUST no longer enumerate wtDeadPtr after moving adminDir outside .git/worktrees/'
    );
    const regSnapDP = fs.readFileSync(regFile, 'utf8');
    let dpErr = null;
    try {
      await storage.removeStorageWorktree(wtDeadPtrName);
    } catch (e) {
      dpErr = e;
    }
    assert.equal(dpErr?.statusCode, 409, 'R10-P0-01b: `.git linked` orphan pointing to different missing adminDir MUST reject 409');
    assert.match(
      dpErr?.message || '',
      /指向路径与历史登记的元数据目录不一致/,
      'TEST-01: MUST hit the exact gitdirAdminPathMismatch guard'
    );
    assert.equal(fs.readFileSync(keepDeadPtrFile, 'utf8'), 'KEEP_DEAD_PTR\n');
    assert.equal(fs.readFileSync(regFile, 'utf8'), regSnapDP);
  } finally {
    fs.renameSync(dpAdminAside, regDPOrig.adminDir);
    try { fs.unlinkSync(path.join(wtDeadPtr.worktreePath, '.git')); } catch {}
    fs.writeFileSync(path.join(wtDeadPtr.worktreePath, '.git'), origDotGitDP, 'utf8');
    await gitSvc.cleanupWorktree(repoAPath, wtDeadPtr.worktreePath, wtDeadPtr.branchName, false, {
      force: true,
      expectedRunId: 'runr10dp1',
    });
  }

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 2a. R10-P1-02 (Path A): Multi-workspace DELETE where ws A is healthy (empty DB fp) & ws B has
    //     mismatched token -> Phase 1 rejects 409 BEFORE deleting even ws A!
    const runIdMultiDel = 'runr10mdel1';
    const contMDel = path.join(config.WORKTREES_DIR, 'ws-r10-mdel');
    fs.mkdirSync(contMDel, { recursive: true });
    gitRegistry.writeManagedContainerMarker(contMDel, { runId: runIdMultiDel, workitemSerial: 'R10-MD' });
    const wtMDA = await gitSvc.createTaskWorktree(repoA, 'R10-MD', runIdMultiDel, 'develop', {
      parentContainerDir: contMDel,
      childDirName: 'ws-a',
      workspaceId: 'ws-r10-md-a',
    });
    const wtMDB = await gitSvc.createTaskWorktree(repoLink, 'R10-MD', runIdMultiDel, 'develop', {
      parentContainerDir: contMDel,
      childDirName: 'ws-b',
      workspaceId: 'ws-r10-md-b',
    });
    const regMDBOrig = gitSvc.getWorktreeRegistryEntry(wtMDB.worktreePath);
    gitRegistry.recordWorktreeRegistryEntry(wtMDB.worktreePath, {
      ...regMDBOrig,
      worktreeToken: 'tampered-token-b',
    });
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdMultiDel,
        repo_common_dir: '',
        worktree_path: wtMDA.worktreePath,
        workspace_root_path: contMDel,
        branch_name: wtMDA.branchName,
      }),
      [
        {
          id: 'ws-r10-md-a',
          run_id: runIdMultiDel,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: wtMDA.worktreePath,
          branch_name: wtMDA.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: '',
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR10,
        },
        {
          id: 'ws-r10-md-b',
          run_id: runIdMultiDel,
          repo_id: repoLink.id,
          repo_name: repoLink.name,
          role: 'linked',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoLink.local_path,
          worktree_path: wtMDB.worktreePath,
          branch_name: wtMDB.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: '',
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 1,
          created_at: nowR10,
        },
      ]
    );
    try {
      const mdelResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdMultiDel}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(mdelResp.status, 409, 'multi-workspace DELETE MUST reject 409 when ws B has bad token');
      assert.equal(fs.existsSync(wtMDA.worktreePath), true, 'Phase 1 preflight MUST keep ws A intact too');
      assert.ok(gitSvc.getWorktreeRegistryEntry(wtMDA.worktreePath), 'ws A registry MUST remain verifiable');
      assert.ok(db.getRunById(runIdMultiDel));
    } finally {
      gitRegistry.recordWorktreeRegistryEntry(wtMDB.worktreePath, regMDBOrig);
      const mdelClean = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdMultiDel}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(mdelClean.status, 200);
      fs.rmSync(contMDel, { recursive: true, force: true });
    }

    // 2b. R10-P1-02 (Path B): Recreate cleans old metadata & deletes old registry, then subsequent
    //     `createTaskWorktree` fails (3rd registry write hits EPERM!) -> DB MUST ALREADY retain canonical
    //     `v2:` fp so swapping Repo A -> Repo B blocks retry recreate with 409!
    const runIdRecFail = 'runr10recfail1';
    const wtRF = await gitSvc.createTaskWorktree(repoA, 'R10-RF', runIdRecFail, 'develop');
    const regRF = gitSvc.getWorktreeRegistryEntry(wtRF.worktreePath);
    gitRegistry.recordWorktreeRegistryEntry(wtRF.worktreePath, { ...regRF, repoCommonDir: '' });
    db.createRunRecord(
      makeRunRow(repoA.id, {
        id: runIdRecFail,
        repo_common_dir: '',
        worktree_path: wtRF.worktreePath,
        branch_name: wtRF.branchName,
        base_branch: 'develop',
      })
    );
    fs.rmSync(wtRF.worktreePath, { recursive: true, force: true });
    try {
      // Allow Write 1 (pre-persist fp) & Write 2 (delete old registry), fail Write 3 (new worktree record)!
      let rfWrites = 0;
      gitRegistry.setWorktreeRegistryWriteHookForTests(() => {
        rfWrites += 1;
        if (rfWrites >= 3) {
          const e = new Error('EPERM: simulated createTaskWorktree registry failure');
          e.code = 'EPERM';
          throw e;
        }
      });
      let createFailErr = null;
      try {
        await manager.recreateRunWorktree(runIdRecFail);
      } catch (e) {
        createFailErr = e;
      } finally {
        gitRegistry.setWorktreeRegistryWriteHookForTests(null);
      }
      assert.ok(createFailErr, 'recreate MUST fail when createTaskWorktree fails on 3rd registry write');
      assert.equal(gitSvc.getWorktreeRegistryEntry(wtRF.worktreePath), null, 'old registry was already deleted before create failure');
      const savedRunRF = db.getRunById(runIdRecFail);
      assert.ok(
        gitSvc.isCanonicalRepoIdentityFingerprint(savedRunRF?.repo_common_dir),
        `R10-P1-02 Path B: DB MUST persist canonical repo_common_dir BEFORE old registry is deleted, got: ${savedRunRF?.repo_common_dir}`
      );
      // Swap Repo A -> Repo B, retry recreate -> MUST reject 409!
      fs.renameSync(repoAPath, repoABak);
      fs.renameSync(repoBPath, repoAPath);
      const branchesB = git(repoAPath, ['branch', '--list']);
      try {
        let swapErr = null;
        try {
          await manager.recreateRunWorktree(runIdRecFail);
        } catch (e) {
          swapErr = e;
        }
        assert.equal(swapErr?.status, 409, 'recreate after partial failure MUST reject 409 on swapped Repo B');
        assert.equal(git(repoAPath, ['branch', '--list']), branchesB);
      } finally {
        fs.renameSync(repoAPath, repoBPath);
        fs.renameSync(repoABak, repoAPath);
      }
    } finally {
      gitRegistry.setWorktreeRegistryWriteHookForTests(null);
      if (db.getRunById(runIdRecFail)) db.deleteRunRecord(runIdRecFail);
    }

    // 3. R10-P1-03: Legacy path-only AND raw-URL-with-credentials registry fingerprints MUST be upgraded
    //    to fresh canonical credential-free `v2:` fingerprints in DB on cleanup, blocking Repo B swap!
    const runIdLegPath = 'runr10legpath1';
    const runIdLegUrl = 'runr10legurl1';
    try {
      // 3a. Path-only legacy `repoCommonDir`
      const wtLP = await gitSvc.createTaskWorktree(repoA, 'R10-LP', runIdLegPath, 'develop');
      const regLP = gitSvc.getWorktreeRegistryEntry(wtLP.worktreePath);
      const rawCommonDirA = await gitSvc.getGitCommonDir(repoAPath);
      gitRegistry.recordWorktreeRegistryEntry(wtLP.worktreePath, {
        ...regLP,
        repoCommonDir: rawCommonDirA, // legacy path-only format!
      });
      db.createRunRecord(
        makeRunRow(repoA.id, {
          id: runIdLegPath,
          repo_common_dir: '',
          worktree_path: wtLP.worktreePath,
          branch_name: wtLP.branchName,
        })
      );
      const lpCleanResp = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdLegPath}/cleanup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(lpCleanResp.status, 200);
      const lpDbFp = db.getRunById(runIdLegPath)?.repo_common_dir || '';
      assert.ok(
        gitSvc.isCanonicalRepoIdentityFingerprint(lpDbFp),
        `legacy path-only fp MUST be upgraded to canonical fp in DB, got: ${lpDbFp}`
      );
      assert.notEqual(lpDbFp, rawCommonDirA, 'DB must NOT retain bare common-dir path');

      // 3b. Legacy pre-v0.5.3 raw remote URL WITH embedded plaintext credentials (`commonDir|roots|<rawLowerOriginUrl>`)
      const credRemoteUrl = 'https://alice:super_secret_pw_r10@example.com/team/project.git';
      git(repoAPath, ['remote', 'add', 'origin', credRemoteUrl]);
      const rootShaA = git(repoAPath, ['rev-list', '--max-parents=0', 'HEAD']).trim();
      const legacyRawUrlFp = `${rawCommonDirA}|${rootShaA}|${credRemoteUrl.toLowerCase()}`;
      const wtLU = await gitSvc.createTaskWorktree(repoA, 'R10-LU', runIdLegUrl, 'develop');
      const regLU = gitSvc.getWorktreeRegistryEntry(wtLU.worktreePath);
      gitRegistry.recordWorktreeRegistryEntry(wtLU.worktreePath, {
        ...regLU,
        repoCommonDir: legacyRawUrlFp, // pre-v0.5.3 legacy raw credential URL format!
      });
      db.createRunRecord(
        makeRunRow(repoA.id, {
          id: runIdLegUrl,
          repo_common_dir: '',
          worktree_path: wtLU.worktreePath,
          branch_name: wtLU.branchName,
        })
      );
      assert.equal((await storage.removeStorageWorktree(path.basename(wtLU.worktreePath))).removed, true);
      const luDbFp = db.getRunById(runIdLegUrl)?.repo_common_dir || '';
      assert.ok(
        gitSvc.isCanonicalRepoIdentityFingerprint(luDbFp),
        `legacy raw URL fp MUST be upgraded to canonical credential-free fp in DB, got: ${luDbFp}`
      );
      assert.equal(luDbFp.includes('super_secret_pw_r10'), false, 'DB fingerprint MUST NOT contain plaintext credentials!');
      assert.equal(luDbFp.includes('alice'), false, 'DB fingerprint MUST NOT contain raw username!');

      // Swap Repo A -> Repo B at exact same path -> BOTH legacy runs MUST reject recreate with 409!
      renameSyncRetry(repoAPath, repoABak);
      renameSyncRetry(repoBPath, repoAPath);
      try {
        for (const rid of [runIdLegPath, runIdLegUrl]) {
          let errSw = null;
          try {
            await manager.recreateRunWorktree(rid);
          } catch (e) {
            errSw = e;
          }
          assert.equal(errSw?.status, 409, `${rid}: upgraded v2 DB fp MUST reject swapped Repo B with 409`);
        }
      } finally {
        renameSyncRetry(repoAPath, repoBPath);
        renameSyncRetry(repoABak, repoAPath);
        git(repoAPath, ['remote', 'remove', 'origin']);
      }
    } finally {
      if (db.getRunById(runIdLegPath)) db.deleteRunRecord(runIdLegPath);
      if (db.getRunById(runIdLegUrl)) db.deleteRunRecord(runIdLegUrl);
    }

    // 4. R10-P1-04: Two completed runs (A & B) pointing to the SAME worktree_path while registry
    //    belongs to A and B has empty DB fp -> BOTH normal storage delete AND metadataOnly reject 409!
    const runConflictA = 'runr10confa';
    const runConflictB = 'runr10confb';
    const wtConf = await gitSvc.createTaskWorktree(repoA, 'R10-CF', runConflictA, 'develop');
    const wtConfName = path.basename(wtConf.worktreePath);
    db.createRunRecord(
      makeRunRow(repoA.id, {
        id: runConflictA,
        repo_common_dir: '',
        worktree_path: wtConf.worktreePath,
        branch_name: wtConf.branchName,
      })
    );
    db.createRunRecord(
      makeRunRow(repoA.id, {
        id: runConflictB,
        repo_common_dir: '',
        worktree_path: wtConf.worktreePath,
        branch_name: wtConf.branchName,
      })
    );
    try {
      const regSnapConf = fs.readFileSync(regFile, 'utf8');
      let confErr1 = null;
      try {
        await storage.removeStorageWorktree(wtConfName);
      } catch (e) {
        confErr1 = e;
      }
      assert.equal(confErr1?.statusCode, 409, 'R10-P1-04: normal storage cleanup MUST reject multi-run worktree_path conflict');
      assert.equal(db.getRunById(runConflictB)?.repo_common_dir, '');
      assert.equal(db.getRunById(runConflictB)?.worktree_path, wtConf.worktreePath);
      assert.equal(fs.readFileSync(regFile, 'utf8'), regSnapConf);

      // Remove directory to test metadataOnly path as well
      fs.rmSync(wtConf.worktreePath, { recursive: true, force: true });
      let confErr2 = null;
      try {
        await storage.removeStorageWorktree(wtConfName, { metadataOnly: true });
      } catch (e) {
        confErr2 = e;
      }
      assert.equal(confErr2?.statusCode, 409, 'R10-P1-04: metadataOnly MUST reject multi-run worktree_path conflict');
      assert.equal(db.getRunById(runConflictB)?.repo_common_dir, '');
      assert.equal(db.getRunById(runConflictB)?.worktree_path, wtConf.worktreePath);
      assert.equal(fs.readFileSync(regFile, 'utf8'), regSnapConf);

      // Also verify persistVerifiedRepoCommonDirForWorktree returns `false` on mismatched path / missing run / non-canonical fp
      const sampleCanonFp = await gitSvc.getRepoIdentityFingerprint(repoAPath);
      assert.equal(
        db.persistVerifiedRepoCommonDirForWorktree('non-existent-run-r10', wtConf.worktreePath, sampleCanonFp),
        false
      );
      assert.equal(
        db.persistVerifiedRepoCommonDirForWorktree(runConflictA, path.join(config.WORKTREES_DIR, 'wrong-path'), sampleCanonFp),
        false
      );
      assert.equal(
        db.persistVerifiedRepoCommonDirForWorktree(runConflictA, wtConf.worktreePath, 'bare-non-canonical-path'),
        false
      );
    } finally {
      db.deleteRunRecord(runConflictB);
      assert.equal((await storage.removeStorageWorktree(wtConfName, { metadataOnly: true })).removed, true);
      db.deleteRunRecord(runConflictA);
    }

    // 5. R10-P1-05: Real Express DELETE /api/runs/:id?force=1 covering `.git missing` + repo offline,
    //    replaced plain non-git dir, AND preclean mid-flight swap (`unsafe_path_change`)!
    const runIdEarly = 'runr10early1';
    const wtEarly = await gitSvc.createTaskWorktree(repoA, 'R10-ER', runIdEarly, 'develop');
    const keepEarly = path.join(wtEarly.worktreePath, 'keep-early.ts');
    fs.writeFileSync(keepEarly, 'KEEP_EARLY_R10\n', 'utf8');
    const origEarlyDotGit = fs.readFileSync(path.join(wtEarly.worktreePath, '.git'), 'utf8');
    const fpEarly = await gitSvc.getRepoIdentityFingerprint(repoAPath);
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdEarly,
        repo_common_dir: fpEarly,
        worktree_path: wtEarly.worktreePath,
        branch_name: wtEarly.branchName,
      }),
      [
        {
          id: 'ws-r10-er-1',
          run_id: runIdEarly,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: wtEarly.worktreePath,
          branch_name: wtEarly.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: fpEarly,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR10,
        },
      ]
    );
    const assetDirEarly = path.join(config.RUN_ASSETS_DIR, runIdEarly, 'screenshots');
    fs.mkdirSync(assetDirEarly, { recursive: true });
    const assetFileEarly = path.join(assetDirEarly, 'er.png');
    fs.writeFileSync(assetFileEarly, 'PNG_ER');
    const earlyAside = `${wtEarly.worktreePath}-aside`;
    cleanupDirs.push(earlyAside);
    try {
      // 5a. `.git missing` + main repo offline simultaneously
      fs.unlinkSync(path.join(wtEarly.worktreePath, '.git'));
      fs.renameSync(repoAPath, repoABak);
      try {
        const regSnap5a = fs.readFileSync(regFile, 'utf8');
        const resp5a = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdEarly}?force=1`, {
          method: 'DELETE',
        });
        assert.equal(resp5a.status, 409, 'R10-P1-05a: .git missing + offline repo DELETE MUST return 409');
        assert.ok(db.getRunById(runIdEarly));
        assert.equal(db.listRunWorkspaces(runIdEarly)[0]?.worktree_path, wtEarly.worktreePath);
        assert.equal(fs.existsSync(assetFileEarly), true);
        assert.equal(fs.readFileSync(keepEarly, 'utf8'), 'KEEP_EARLY_R10\n');
        assert.equal(fs.readFileSync(regFile, 'utf8'), regSnap5a);
      } finally {
        fs.renameSync(repoABak, repoAPath);
      }

      // 5b. Original dir replaced with plain new directory lacking `.git` (main repo online!)
      fs.writeFileSync(path.join(wtEarly.worktreePath, '.git'), origEarlyDotGit, 'utf8');
      fs.renameSync(wtEarly.worktreePath, earlyAside);
      fs.mkdirSync(wtEarly.worktreePath, { recursive: true });
      const newPlainFile = path.join(wtEarly.worktreePath, 'brand-new-user-dir.txt');
      fs.writeFileSync(newPlainFile, 'USER_NEW_PLAIN_DIR\n', 'utf8');
      try {
        const regSnap5b = fs.readFileSync(regFile, 'utf8');
        const resp5b = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdEarly}?force=1`, {
          method: 'DELETE',
        });
        assert.equal(resp5b.status, 409, 'R10-P1-05b: replaced non-git dir DELETE MUST return 409');
        assert.ok(db.getRunById(runIdEarly));
        assert.equal(db.listRunWorkspaces(runIdEarly)[0]?.worktree_path, wtEarly.worktreePath);
        assert.equal(fs.existsSync(assetFileEarly), true);
        assert.equal(fs.readFileSync(newPlainFile, 'utf8'), 'USER_NEW_PLAIN_DIR\n');
        assert.equal(fs.readFileSync(regFile, 'utf8'), regSnap5b);
      } finally {
        fs.rmSync(wtEarly.worktreePath, { recursive: true, force: true });
        fs.renameSync(earlyAside, wtEarly.worktreePath);
      }

      // 5c. TEST-02: Real Express DELETE /api/runs/:id?force=1 where an ignored `node_modules`
      //     candidate is swapped mid-preclean -> MUST trigger `unsafe_path_change`, return HTTP 409,
      //     and preserve DB row, workspace path, assets, registry, AND the newly swapped `node_modules`!
      const excludeFileA = path.join(repoAPath, '.git', 'info', 'exclude');
      const origExcludeA = fs.existsSync(excludeFileA) ? fs.readFileSync(excludeFileA, 'utf8') : '';
      fs.writeFileSync(excludeFileA, `${origExcludeA}\nnode_modules/\n`, 'utf8');
      const nmDir5c = path.join(wtEarly.worktreePath, 'node_modules');
      const nmAside5c = `${wtEarly.worktreePath}-nm-aside`;
      cleanupDirs.push(nmAside5c);
      fs.mkdirSync(path.join(nmDir5c, 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(nmDir5c, 'pkg', 'index.js'), 'export const v = 1;\n', 'utf8');
      const regSnap5c = fs.readFileSync(regFile, 'utf8');
      let hooked5c = false;
      gitSvc.setPrecleanCandidateHookForTests((normRel, wtP) => {
        if (
          !hooked5c &&
          normRel === 'node_modules' &&
          config.normalizePathForCompare(wtP) === config.normalizePathForCompare(wtEarly.worktreePath)
        ) {
          hooked5c = true;
          fs.renameSync(nmDir5c, nmAside5c);
          fs.mkdirSync(nmDir5c, { recursive: true });
          fs.writeFileSync(path.join(nmDir5c, 'swapped-file.txt'), 'NEW_NM_SWAPPED\n', 'utf8');
        }
      });
      try {
        const resp5c = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdEarly}?force=1`, {
          method: 'DELETE',
        });
        assert.equal(hooked5c, true, 'TEST-02: preclean candidate hook MUST have fired during real HTTP DELETE');
        assert.equal(resp5c.status, 409, 'TEST-02: mid-preclean swap during real HTTP DELETE MUST return 409');
        const body5c = await resp5c.json();
        assert.match(body5c?.error || '', /unsafe_path_change/, 'TEST-02: HTTP 409 error MUST report unsafe_path_change');
        assert.ok(db.getRunById(runIdEarly), 'TEST-02: DB run record MUST be preserved');
        assert.equal(db.listRunWorkspaces(runIdEarly)[0]?.worktree_path, wtEarly.worktreePath);
        assert.equal(fs.existsSync(assetFileEarly), true, 'TEST-02: run assets MUST be preserved');
        assert.equal(
          fs.readFileSync(path.join(nmDir5c, 'swapped-file.txt'), 'utf8'),
          'NEW_NM_SWAPPED\n',
          'TEST-02: newly swapped node_modules content MUST be preserved'
        );
        assert.equal(fs.readFileSync(regFile, 'utf8'), regSnap5c, 'TEST-02: registry MUST be preserved');
      } finally {
        gitSvc.setPrecleanCandidateHookForTests(null);
        fs.writeFileSync(excludeFileA, origExcludeA, 'utf8');
        fs.rmSync(nmDir5c, { recursive: true, force: true });
        fs.rmSync(nmAside5c, { recursive: true, force: true });
      }

      // Healthy DELETE cleans up completely!
      const resp5Ok = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdEarly}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(resp5Ok.status, 200);
    } finally {
      if (fs.existsSync(repoABak) && !fs.existsSync(repoAPath)) {
        fs.renameSync(repoABak, repoAPath);
      }
      fs.rmSync(path.join(config.RUN_ASSETS_DIR, runIdEarly), { recursive: true, force: true });
      if (db.getRunById(runIdEarly)) db.deleteRunRecord(runIdEarly);
    }

    // 6. R10 Section IV Concurrency Guard: If empty `adminDir` gains new content (including a valid
    //    reverse `gitdir` pointer!) AFTER upper-layer `emptyVerifiedAdmin` check and BEFORE
    //    `removeVerifiedWorktreeAdminDir` runs, non-recursive recovery MUST refuse (NEVER fall through
    //    to recursive deletion!) and preserve the newly appeared file & registry!
    const wtEmptyRace = await gitSvc.createTaskWorktree(repoA, 'R10-ERACE', 'runr10erace1', 'develop');
    const wtEmptyRaceName = path.basename(wtEmptyRace.worktreePath);
    const regERace = gitSvc.getWorktreeRegistryEntry(wtEmptyRace.worktreePath);
    // Tokenless entry with adminDirEntity + empty adminDir on disk + `.git missing` orphan dir
    gitRegistry.recordWorktreeRegistryEntry(wtEmptyRace.worktreePath, {
      ...regERace,
      repoCommonDir: '',
      worktreeToken: '',
    });
    const realERaceWt = fs.realpathSync(wtEmptyRace.worktreePath);
    fs.unlinkSync(path.join(wtEmptyRace.worktreePath, '.git'));
    for (const child of fs.readdirSync(regERace.adminDir)) {
      fs.rmSync(path.join(regERace.adminDir, child), { recursive: true, force: true });
    }
    const injectedAdminFile = path.join(regERace.adminDir, 'do-not-delete.txt');
    try {
      let raceErr = null;
      try {
        await storage.removeStorageWorktree(wtEmptyRaceName, {
          beforeDestructiveAction: () => {
            // Re-populate empty adminDir with valid reverse `gitdir` + content right after upper pre-check!
            fs.writeFileSync(
              path.join(regERace.adminDir, 'gitdir'),
              `${path.join(realERaceWt, '.git').replace(/\\/g, '/')}\n`,
              'utf8'
            );
            fs.writeFileSync(injectedAdminFile, 'DO_NOT_RECURSIVELY_DELETE\n', 'utf8');
          },
        });
      } catch (e) {
        raceErr = e;
      }
      assert.equal(raceErr?.statusCode, 409, 'R10 Section IV: allowEmptyAdminWithMatchingEntity MUST NOT fall through to recursive deletion');
      assert.equal(
        fs.readFileSync(injectedAdminFile, 'utf8'),
        'DO_NOT_RECURSIVELY_DELETE\n',
        'newly appeared file inside previously-empty adminDir MUST remain intact!'
      );
      const regAfterRace1 = gitSvc.getWorktreeRegistryEntry(wtEmptyRace.worktreePath);
      assert.ok(regAfterRace1, 'registry MUST be preserved');
      assert.equal(
        regAfterRace1.emptyAdminRmdirOnly,
        true,
        'R11-P1-05: registry MUST persist emptyAdminRmdirOnly=true after entering empty-admin recovery'
      );

      // R11-P1-05: Second retry via metadataOnly MUST STILL refuse 409 and preserve `gitdir`,
      // `do-not-delete.txt`, and registry (NEVER downgrade back into recursive deletion!)
      let raceErr2 = null;
      try {
        await storage.removeStorageWorktree(wtEmptyRaceName, { metadataOnly: true });
      } catch (e) {
        raceErr2 = e;
      }
      assert.equal(
        raceErr2?.statusCode,
        409,
        'R11-P1-05: 2nd metadataOnly retry MUST STILL reject 409 when emptyAdminRmdirOnly adminDir is non-empty'
      );
      assert.equal(
        fs.existsSync(path.join(regERace.adminDir, 'gitdir')),
        true,
        'R11-P1-05: gitdir MUST remain intact after 2nd retry'
      );
      assert.equal(
        fs.readFileSync(injectedAdminFile, 'utf8'),
        'DO_NOT_RECURSIVELY_DELETE\n',
        'R11-P1-05: newly appeared file MUST remain intact after 2nd retry'
      );
      assert.equal(
        gitSvc.getWorktreeRegistryEntry(wtEmptyRace.worktreePath)?.emptyAdminRmdirOnly,
        true,
        'R11-P1-05: registry with emptyAdminRmdirOnly=true MUST remain preserved after 2nd retry'
      );
    } finally {
      fs.rmSync(regERace.adminDir, { recursive: true, force: true });
      fs.rmSync(wtEmptyRace.worktreePath, { recursive: true, force: true });
      gitRegistry.deleteWorktreeRegistryEntry(wtEmptyRace.worktreePath);
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('R11-ALL: weak path-only fp swap protection, recreate/legacy missing-dir sibling safety, DELETE Phase 1 preflight, fail-closed git fp, and batch/empty-path DB ownership', async () => {
  const nowR11 = Date.now();
  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const makeRunRow = (repoId, overrides = {}) => ({
    id: `run-r11-${Math.random().toString(36).slice(2, 8)}`,
    workitem_id: 'wi-r11',
    workitem_serial: 'R11-1',
    workitem_subject: 'Round 11 hardening test',
    workitem_type: 'Task',
    repo_id: repoId,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'completed',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: 'ai/r11',
    base_branch: 'develop',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: nowR11,
    updated_at: nowR11,
    ...overrides,
  });

  const repoAPath = makeTempRepo('codeup-auto-r11-a-', true);
  const repoBPath = makeTempRepo('codeup-auto-r11-b-', true);
  const repoLinkPath = makeTempRepo('codeup-auto-r11-l-', true);
  const repoABak = `${repoAPath}-bak`;
  cleanupDirs.push(repoABak);
  const repoA = registerRepo('repo-r11-a', 'r11-a', repoAPath);
  const repoLink = registerRepo('repo-r11-l', 'r11-l', repoLinkPath);

  const rawCommonDirA = await gitSvc.getGitCommonDir(repoAPath);
  const canonicalFpA = await gitSvc.getRepoIdentityFingerprint(repoAPath);
  assert.ok(gitSvc.isStrongRepoIdentityFingerprint(canonicalFpA));
  assert.equal(gitSvc.isStrongRepoIdentityFingerprint(rawCommonDirA), false);

  // 1. R11-P0-01: Weak legacy path-only `reg.repoCommonDir` swapped from Repo A -> Repo B MUST reject
  //    `.git missing`, `.git linked` (missing adminDir in B), AND `metadataOnly` with 409 — BOTH when
  //    DB fingerprint is empty AND when DB holds Repo A's strong canonical fingerprint!
  for (const variant of ['empty-db', 'canonical-db']) {
    const runIdWeak = `runr11weak-${variant}`;
    const wtWeak = await gitSvc.createTaskWorktree(repoA, `R11-W-${variant}`, runIdWeak, 'develop');
    const wtWeakName = path.basename(wtWeak.worktreePath);
    const keepWeakFile = path.join(wtWeak.worktreePath, 'keep-weak-fp.ts');
    fs.writeFileSync(keepWeakFile, `KEEP_${variant}\n`, 'utf8');
    const origDotGitWeak = fs.readFileSync(path.join(wtWeak.worktreePath, '.git'), 'utf8');
    // Lock worktree in Repo A
    git(repoAPath, ['worktree', 'lock', '--reason', 'r11-hold', wtWeak.worktreePath]);
    const regWeakOrig = gitSvc.getWorktreeRegistryEntry(wtWeak.worktreePath);
    // Downgrade registry fingerprint to legacy weak path-only commonDir (keeping dirEntity/adminDirEntity/token)
    gitRegistry.recordWorktreeRegistryEntry(wtWeak.worktreePath, {
      ...regWeakOrig,
      repoCommonDir: rawCommonDirA,
    });
    db.createRunRecord(
      makeRunRow(repoA.id, {
        id: runIdWeak,
        repo_common_dir: variant === 'canonical-db' ? canonicalFpA : '',
        worktree_path: wtWeak.worktreePath,
        branch_name: wtWeak.branchName,
      })
    );
    const wtWeakAside = `${wtWeak.worktreePath}-aside`;
    cleanupDirs.push(wtWeakAside);

    // Swap Repo A -> unrelated Repo B at the EXACT same path!
    fs.renameSync(repoAPath, repoABak);
    fs.renameSync(repoBPath, repoAPath);
    try {
      const regSnapW = fs.readFileSync(regFile, 'utf8');

      // 1a. `.git linked` (live pointer matches historical adminDir path, which is ENOENT in Repo B)
      let errLinked = null;
      try {
        await storage.removeStorageWorktree(wtWeakName);
      } catch (e) {
        errLinked = e;
      }
      assert.equal(errLinked?.statusCode, 409, `R11-P0-01 (${variant}): .git linked on swapped Repo B MUST reject 409`);
      assert.equal(fs.readFileSync(keepWeakFile, 'utf8'), `KEEP_${variant}\n`);
      assert.equal(fs.readFileSync(regFile, 'utf8'), regSnapW);

      // 1b. `.git missing`
      fs.unlinkSync(path.join(wtWeak.worktreePath, '.git'));
      let errMissing = null;
      try {
        await storage.removeStorageWorktree(wtWeakName);
      } catch (e) {
        errMissing = e;
      }
      assert.equal(errMissing?.statusCode, 409, `R11-P0-01 (${variant}): .git missing on swapped Repo B MUST reject 409`);
      assert.equal(fs.readFileSync(keepWeakFile, 'utf8'), `KEEP_${variant}\n`);
      assert.equal(fs.readFileSync(regFile, 'utf8'), regSnapW);

      // 1c. `metadataOnly` (when dir is gone)
      fs.renameSync(wtWeak.worktreePath, wtWeakAside);
      let errMeta = null;
      try {
        await storage.removeStorageWorktree(wtWeakName, { metadataOnly: true });
      } catch (e) {
        errMeta = e;
      }
      assert.equal(errMeta?.statusCode, 409, `R11-P0-01 (${variant}): metadataOnly on swapped Repo B MUST reject 409`);
      assert.equal(fs.readFileSync(regFile, 'utf8'), regSnapW);
    } finally {
      if (fs.existsSync(wtWeakAside) && !fs.existsSync(wtWeak.worktreePath)) {
        fs.renameSync(wtWeakAside, wtWeak.worktreePath);
      }
      if (!fs.existsSync(path.join(wtWeak.worktreePath, '.git'))) {
        fs.writeFileSync(path.join(wtWeak.worktreePath, '.git'), origDotGitWeak, 'utf8');
      }
      fs.renameSync(repoAPath, repoBPath);
      fs.renameSync(repoABak, repoAPath);
      // Confirm Repo A's lock file is STILL intact!
      assert.equal(
        fs.existsSync(path.join(regWeakOrig.adminDir, 'locked')),
        true,
        `R11-P0-01 (${variant}): original Repo A worktree lock MUST remain intact`
      );
      git(repoAPath, ['worktree', 'unlock', wtWeak.worktreePath]);
      await gitSvc.cleanupWorktree(repoAPath, wtWeak.worktreePath, wtWeak.branchName, false, {
        force: true,
        expectedRunId: runIdWeak,
      });
      db.deleteRunRecord(runIdWeak);
    }
  }

  // 2. R11-P1-01: After recreate removes preferred adminDir & deletes old registry (then fails
  //    during create), a 2nd recreate on the SAME Repo A MUST NOT touch an unowned sibling adminDir;
  //    AND legacy `cleanupWorktree(..., { requireRegistry: false })` on missing dir without registry
  //    MUST NOT delete a sibling adminDir either!
  const runIdRecSib = 'runr11recsib1';
  const wtRecSib = await gitSvc.createTaskWorktree(repoA, 'R11-SIB', runIdRecSib, 'develop');
  const realRecSibWt = fs.realpathSync(wtRecSib.worktreePath);
  const siblingAdminDir = path.join(repoAPath, '.git', 'worktrees', 'sibling-unowned-r11');
  fs.mkdirSync(siblingAdminDir, { recursive: true });
  fs.writeFileSync(
    path.join(siblingAdminDir, 'gitdir'),
    `${path.join(realRecSibWt, '.git').replace(/\\/g, '/')}\n`,
    'utf8'
  );
  const siblingKeepFile = path.join(siblingAdminDir, 'keep-sibling.txt');
  fs.writeFileSync(siblingKeepFile, 'KEEP_SIBLING_R11\n', 'utf8');
  db.createRunRecord(
    makeRunRow(repoA.id, {
      id: runIdRecSib,
      repo_common_dir: '',
      worktree_path: wtRecSib.worktreePath,
      branch_name: wtRecSib.branchName,
      base_branch: 'develop',
    })
  );
  fs.rmSync(wtRecSib.worktreePath, { recursive: true, force: true });
  let recreatedWt2Path = '';
  try {
    // 1st recreate: Write 1 = delete old registry (since repoCommonDir is already strong, only delete runs!),
    // fail Write 2 (new worktree registry write) -> old preferred adminDir & old registry are gone, DB has canonical fp!
    let sibWrites = 0;
    gitRegistry.setWorktreeRegistryWriteHookForTests(() => {
      sibWrites += 1;
      if (sibWrites >= 2) {
        const e = new Error('EPERM: simulated 2nd write failure on recreate');
        e.code = 'EPERM';
        throw e;
      }
    });
    let firstRecErr = null;
    try {
      await manager.recreateRunWorktree(runIdRecSib);
    } catch (e) {
      firstRecErr = e;
    } finally {
      gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    }
    assert.ok(firstRecErr, 'R11-P1-01: 1st recreate MUST fail on simulated createTaskWorktree registry error');
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtRecSib.worktreePath), null, 'old registry already removed');
    assert.equal(fs.readFileSync(siblingKeepFile, 'utf8'), 'KEEP_SIBLING_R11\n', '1st recreate MUST preserve sibling adminDir');

    // 2nd recreate on SAME Repo A -> succeeds on a fresh path while sibling adminDir stays 100% intact!
    const rec2 = await manager.recreateRunWorktree(runIdRecSib);
    recreatedWt2Path = rec2.worktree.worktreePath;
    assert.ok(fs.existsSync(recreatedWt2Path), '2nd recreate MUST succeed on a fresh worktree path');
    assert.equal(fs.existsSync(path.join(siblingAdminDir, 'gitdir')), true, 'R11-P1-01: sibling gitdir MUST stay intact after 2nd recreate');
    assert.equal(fs.readFileSync(siblingKeepFile, 'utf8'), 'KEEP_SIBLING_R11\n', 'R11-P1-01: sibling file MUST stay intact after 2nd recreate');

    // 2b. Legacy `cleanupWorktree(..., { requireRegistry: false })` on missing dir without registry
    //     MUST NOT enumerate or delete sibling adminDir!
    const legCleanRes = await gitSvc.cleanupWorktree(
      repoAPath,
      wtRecSib.worktreePath,
      wtRecSib.branchName,
      false,
      {
        force: true,
        requireRegistry: false,
        expectedRunId: runIdRecSib,
      }
    );
    assert.equal(legCleanRes.removed, true);
    assert.equal(fs.existsSync(path.join(siblingAdminDir, 'gitdir')), true, 'R11-P1-01: legacy missing-dir cleanup MUST NOT delete sibling gitdir');
    assert.equal(fs.readFileSync(siblingKeepFile, 'utf8'), 'KEEP_SIBLING_R11\n', 'R11-P1-01: legacy missing-dir cleanup MUST NOT delete sibling file');
  } finally {
    gitRegistry.setWorktreeRegistryWriteHookForTests(null);
    if (recreatedWt2Path) {
      await gitSvc.cleanupWorktree(repoAPath, recreatedWt2Path, wtRecSib.branchName, false, {
        force: true,
        expectedRunId: runIdRecSib,
      });
    }
    fs.rmSync(siblingAdminDir, { recursive: true, force: true });
    if (db.getRunById(runIdRecSib)) db.deleteRunRecord(runIdRecSib);
  }

  // 3. R11-P1-02: Multi-workspace DELETE Phase 1 MUST reject BEFORE deleting ws A (with uncommitted file!)
  //    for ALL 3 cases on ws B: (a) missing registry on non-legacy child name, (b) mismatched adminDirEntity,
  //    (c) mismatched adminDir path!
  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const runIdP102 = 'runr11p102';
    const contP102 = path.join(config.WORKTREES_DIR, 'ws-r11-p102');
    fs.mkdirSync(contP102, { recursive: true });
    gitRegistry.writeManagedContainerMarker(contP102, { runId: runIdP102, workitemSerial: 'R11-P102' });
    const wtA102 = await gitSvc.createTaskWorktree(repoA, 'R11-P102', runIdP102, 'develop', {
      parentContainerDir: contP102,
      childDirName: 'ws-a',
      workspaceId: 'ws-r11-a',
    });
    const wtB102 = await gitSvc.createTaskWorktree(repoLink, 'R11-P102', runIdP102, 'develop', {
      parentContainerDir: contP102,
      childDirName: 'ws-b',
      workspaceId: 'ws-r11-b',
    });
    const keepWsAFile = path.join(wtA102.worktreePath, 'uncommitted-ws-a.ts');
    fs.writeFileSync(keepWsAFile, 'KEEP_WS_A_UNCOMMITTED\n', 'utf8');
    const regB102Orig = gitSvc.getWorktreeRegistryEntry(wtB102.worktreePath);
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdP102,
        repo_common_dir: canonicalFpA,
        worktree_path: wtA102.worktreePath,
        workspace_root_path: contP102,
        branch_name: wtA102.branchName,
      }),
      [
        {
          id: 'ws-r11-a',
          run_id: runIdP102,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: wtA102.worktreePath,
          branch_name: wtA102.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: canonicalFpA,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR11,
        },
        {
          id: 'ws-r11-b',
          run_id: runIdP102,
          repo_id: repoLink.id,
          repo_name: repoLink.name,
          role: 'linked',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoLink.local_path,
          worktree_path: wtB102.worktreePath,
          branch_name: wtB102.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: await gitSvc.getRepoIdentityFingerprint(repoLinkPath),
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 1,
          created_at: nowR11,
        },
      ]
    );
    try {
      const assertWsAIntact = (label, regSnapBefore) => {
        assert.equal(fs.existsSync(wtA102.worktreePath), true, `${label}: ws A dir MUST remain intact`);
        assert.equal(fs.readFileSync(keepWsAFile, 'utf8'), 'KEEP_WS_A_UNCOMMITTED\n', `${label}: ws A uncommitted file MUST remain intact`);
        const wsARow = db.listRunWorkspaces(runIdP102).find((w) => w.id === 'ws-r11-a');
        assert.equal(wsARow?.worktree_path, wtA102.worktreePath, `${label}: ws A DB worktree_path MUST remain intact`);
        assert.equal(fs.readFileSync(regFile, 'utf8'), regSnapBefore, `${label}: registry MUST remain byte-identical`);
      };

      // 3a. Missing registry key for ws B (non-legacy child name `ws-b`)
      gitRegistry.deleteWorktreeRegistryEntry(wtB102.worktreePath);
      const snap3a = fs.readFileSync(regFile, 'utf8');
      const r3a = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP102}?force=1`, { method: 'DELETE' });
      assert.equal(r3a.status, 409, 'R11-P1-02 (3a): missing registry on ws B MUST reject 409 in Phase 1');
      assertWsAIntact('3a', snap3a);

      // 3b. Mismatched `adminDirEntity` on ws B
      gitRegistry.recordWorktreeRegistryEntry(wtB102.worktreePath, {
        ...regB102Orig,
        adminDirEntity: { dev: '999999', ino: '999999999999' },
      });
      const snap3b = fs.readFileSync(regFile, 'utf8');
      const r3b = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP102}?force=1`, { method: 'DELETE' });
      assert.equal(r3b.status, 409, 'R11-P1-02 (3b): mismatched adminDirEntity on ws B MUST reject 409 in Phase 1');
      assertWsAIntact('3b', snap3b);

      // 3c. Mismatched `adminDir` path on ws B
      gitRegistry.recordWorktreeRegistryEntry(wtB102.worktreePath, {
        ...regB102Orig,
        adminDir: path.join(repoLinkPath, '.git', 'worktrees', 'different-admin-r11'),
      });
      const snap3c = fs.readFileSync(regFile, 'utf8');
      const r3c = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP102}?force=1`, { method: 'DELETE' });
      assert.equal(r3c.status, 409, 'R11-P1-02 (3c): mismatched adminDir path on ws B MUST reject 409 in Phase 1');
      assertWsAIntact('3c', snap3c);
    } finally {
      gitRegistry.recordWorktreeRegistryEntry(wtB102.worktreePath, regB102Orig);
      const rClean102 = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP102}?force=1`, { method: 'DELETE' });
      assert.equal(rClean102.status, 200);
      fs.rmSync(contP102, { recursive: true, force: true });
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  // 4. R11-P1-03: Git fingerprint query failures MUST fail closed (`''`), never fabricate `<commonDir>|unborn|local`!
  const fpTimeout = await gitSvc.getRepoIdentityFingerprint(repoAPath, {
    runGitFn: async (cwd, args, timeoutMs) => {
      if (args[0] === 'rev-list') {
        return { exitCode: 1, stdout: '', stderr: 'timed out', timedOut: true, executionError: true };
      }
      return gitSvc.runGit(cwd, args, timeoutMs);
    },
  });
  assert.equal(fpTimeout, '', 'R11-P1-03: rev-list timeout MUST return empty string, NEVER unborn');

  const fpRemoteErr = await gitSvc.getRepoIdentityFingerprint(repoAPath, {
    runGitFn: async (cwd, args, timeoutMs) => {
      if (args[0] === 'remote') {
        return { exitCode: 128, stdout: '', stderr: 'fatal: dubious ownership', executionError: false, timedOut: false };
      }
      return gitSvc.runGit(cwd, args, timeoutMs);
    },
  });
  assert.equal(fpRemoteErr, '', 'R11-P1-03: unexpected remote get-url fatal exit 128 MUST return empty string, NEVER local');

  const fpHeadFatal = await gitSvc.getRepoIdentityFingerprint(repoAPath, {
    runGitFn: async (cwd, args, timeoutMs) => {
      if (args[0] === 'rev-list') {
        return { exitCode: 128, stdout: '', stderr: "fatal: ambiguous argument 'HEAD'", executionError: false, timedOut: false };
      }
      if (args[0] === 'rev-parse' && args.includes('HEAD')) {
        return { exitCode: 128, stdout: '', stderr: 'fatal: corrupt repository', executionError: false, timedOut: false };
      }
      return gitSvc.runGit(cwd, args, timeoutMs);
    },
  });
  assert.equal(fpHeadFatal, '', 'R11-P1-03: fatal rev-parse HEAD exit 128 MUST return empty string, NEVER unborn');

  assert.equal(gitSvc.isCanonicalRepoIdentityFingerprint(`${rawCommonDirA}|not-a-valid-sha|local`), false);
  const fpRealNoOrigin = await gitSvc.getRepoIdentityFingerprint(repoAPath);
  assert.ok(gitSvc.isCanonicalRepoIdentityFingerprint(fpRealNoOrigin));
  assert.ok(fpRealNoOrigin.endsWith('|local'));

  // 5. R11-P1-04: Batch cleanup MUST reject cross-run DB ownership conflicts (legacy single-repo A +
  //    real workspace-row B sharing the same worktreePath, across completed / waiting_review / running),
  //    AND `persistVerifiedRepoCommonDirForWorktree` MUST reject empty DB `worktree_path`!
  const runBatchA = 'runr11batcha';
  const runBatchB = 'runr11batchb';
  const wtBatch = await gitSvc.createTaskWorktree(repoA, 'R11-B', runBatchA, 'develop');
  db.createRunRecord(
    makeRunRow(repoA.id, {
      id: runBatchA,
      status: 'completed',
      repo_common_dir: '',
      worktree_path: wtBatch.worktreePath,
      branch_name: wtBatch.branchName,
    })
  );
  db.createRunWithWorkspaces(
    makeRunRow(repoA.id, {
      id: runBatchB,
      status: 'completed',
      repo_common_dir: '',
      worktree_path: wtBatch.worktreePath,
      branch_name: wtBatch.branchName,
    }),
    [
      {
        id: 'ws-r11-batch-b',
        run_id: runBatchB,
        repo_id: repoA.id,
        repo_name: repoA.name,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        source_path: repoA.local_path,
        worktree_path: wtBatch.worktreePath,
        branch_name: wtBatch.branchName,
        base_branch: 'develop',
        is_git: true,
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: nowR11,
      },
    ]
  );
  try {
    for (const statusB of ['completed', 'waiting_review', 'running']) {
      db.updateRunRecord(runBatchB, { status: statusB });
      const bRes = await storage.tryBatchCleanupWorktree({
        worktreePath: wtBatch.worktreePath,
        runId: runBatchA,
      });
      assert.equal(bRes.removed, false, `R11-P1-04 (B=${statusB}): batch cleanup MUST reject cross-run conflict`);
      assert.equal(bRes.reason, 'unverified_ownership');
      assert.equal(bRes.detail, 'db_owner_mismatch');
      assert.equal(fs.existsSync(wtBatch.worktreePath), true);
      assert.equal(db.listRunWorkspaces(runBatchB)[0]?.worktree_path, wtBatch.worktreePath);
      assert.equal(db.listRunWorkspaces(runBatchB)[0]?.repo_common_dir, '');
    }

    // Also test persistVerifiedRepoCommonDirForWorktree rejects empty DB worktree_path!
    const runEmptyPathLegacy = 'runr11emptyleg';
    const runEmptyPathWs = 'runr11emptyws';
    db.createRunRecord(
      makeRunRow(repoA.id, {
        id: runEmptyPathLegacy,
        repo_common_dir: '',
        worktree_path: '',
      })
    );
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runEmptyPathWs,
        repo_common_dir: '',
        worktree_path: '',
      }),
      [
        {
          id: 'ws-r11-empty',
          run_id: runEmptyPathWs,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: '',
          branch_name: 'ai/empty',
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: '',
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR11,
        },
      ]
    );
    try {
      assert.equal(
        db.persistVerifiedRepoCommonDirForWorktree(runEmptyPathLegacy, wtBatch.worktreePath, canonicalFpA),
        false,
        'R11-P1-04: empty legacy run.worktree_path MUST NOT match non-empty expected path'
      );
      assert.equal(db.getRunById(runEmptyPathLegacy)?.repo_common_dir, '');
      assert.equal(
        db.persistVerifiedRepoCommonDirForWorktree(runEmptyPathWs, wtBatch.worktreePath, canonicalFpA, {
          workspaceId: 'ws-r11-empty',
        }),
        false,
        'R11-P1-04: empty workspace.worktree_path MUST NOT match non-empty expected path'
      );
      assert.equal(db.listRunWorkspaces(runEmptyPathWs)[0]?.repo_common_dir, '');
      assert.equal(db.getRunById(runEmptyPathWs)?.repo_common_dir, '');
      // Also malformed roots SHA rejected by DB layer
      assert.equal(
        db.persistVerifiedRepoCommonDirForWorktree(runBatchA, wtBatch.worktreePath, `${rawCommonDirA}|bad-root|local`),
        false
      );
    } finally {
      db.deleteRunRecord(runEmptyPathLegacy);
      db.deleteRunRecord(runEmptyPathWs);
    }
  } finally {
    db.deleteRunRecord(runBatchB);
    await gitSvc.cleanupWorktree(repoAPath, wtBatch.worktreePath, wtBatch.branchName, false, {
      force: true,
      expectedRunId: runBatchA,
    });
    db.deleteRunRecord(runBatchA);
  }
});

test('R12-ALL: weak fp without adminDir blocked; DB strong fp enforced without registry; DELETE Phase 1/2 parity; unborn non-strong & strict matchesRepoIdentityFingerprint; missing-dir workspaceId check; emptyAdminRmdirOnly blocks linked downgrade; P2-01 first-try empty-admin DB persist', async () => {
  const nowR12 = Date.now();
  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const makeRunRow = (repoId, overrides = {}) => ({
    id: `run-r12-${Math.random().toString(36).slice(2, 8)}`,
    workitem_id: 'wi-r12',
    workitem_serial: 'R12-1',
    workitem_subject: 'Round 12 hardening test',
    workitem_type: 'Task',
    repo_id: repoId,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'completed',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: 'ai/r12',
    base_branch: 'develop',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: nowR12,
    updated_at: nowR12,
    ...overrides,
  });

  const repoAPath = makeTempRepo('codeup-auto-r12-a-', true);
  const repoBPath = makeTempRepo('codeup-auto-r12-b-', true);
  const repoLinkPath = makeTempRepo('codeup-auto-r12-l-', true);
  const repoABak = `${repoAPath}-bak`;
  cleanupDirs.push(repoABak);
  const repoA = registerRepo('repo-r12-a', 'r12-a', repoAPath);
  const repoLink = registerRepo('repo-r12-l', 'r12-l', repoLinkPath);
  const rawCommonDirA = await gitSvc.getGitCommonDir(repoAPath);
  const canonicalFpA = await gitSvc.getRepoIdentityFingerprint(repoAPath);
  const canonicalFpLink = await gitSvc.getRepoIdentityFingerprint(repoLinkPath);

  // 1. R12-P0-01: Weak path-only `reg.repoCommonDir` + empty DB + valid `dirEntity` + OMITTED `adminDir`
  //    MUST reject 409 across `.git missing`, `metadataOnly`, `recreateRunWorktree`, and `cleanupWorktree`!
  const runIdNoAdm = 'runr12noadm1';
  const wtNoAdm = await gitSvc.createTaskWorktree(repoA, 'R12-NA', runIdNoAdm, 'develop');
  const wtNoAdmName = path.basename(wtNoAdm.worktreePath);
  const keepNoAdm = path.join(wtNoAdm.worktreePath, 'keep-no-admin.ts');
  fs.writeFileSync(keepNoAdm, 'KEEP_NO_ADMIN_R12\n', 'utf8');
  const origDotGitNoAdm = fs.readFileSync(path.join(wtNoAdm.worktreePath, '.git'), 'utf8');
  git(repoAPath, ['worktree', 'lock', '--reason', 'r12-noadm-lock', wtNoAdm.worktreePath]);
  const regNoAdmOrig = gitSvc.getWorktreeRegistryEntry(wtNoAdm.worktreePath);
  // Omit `adminDir` & `adminDirEntity` and downgrade `repoCommonDir` to weak path-only string while keeping `dirEntity`
  gitRegistry.recordWorktreeRegistryEntry(wtNoAdm.worktreePath, {
    ...regNoAdmOrig,
    repoCommonDir: rawCommonDirA,
    adminDir: undefined,
    adminDirEntity: undefined,
  });
  db.createRunRecord(
    makeRunRow(repoA.id, {
      id: runIdNoAdm,
      repo_common_dir: '',
      worktree_path: wtNoAdm.worktreePath,
      branch_name: wtNoAdm.branchName,
    })
  );
  const wtNoAdmAside = `${wtNoAdm.worktreePath}-aside`;
  cleanupDirs.push(wtNoAdmAside);
  fs.unlinkSync(path.join(wtNoAdm.worktreePath, '.git'));
  fs.renameSync(repoAPath, repoABak);
  fs.renameSync(repoBPath, repoAPath);
  try {
    const snapNA = fs.readFileSync(regFile, 'utf8');
    let errNA1 = null;
    try {
      await storage.removeStorageWorktree(wtNoAdmName);
    } catch (e) {
      errNA1 = e;
    }
    assert.equal(errNA1?.statusCode, 409, 'R12-P0-01: weak fp without adminDir on .git missing MUST reject 409');
    assert.equal(fs.readFileSync(keepNoAdm, 'utf8'), 'KEEP_NO_ADMIN_R12\n');
    assert.equal(fs.readFileSync(regFile, 'utf8'), snapNA);

    // Move dir aside -> test metadataOnly, recreateRunWorktree, and cleanupWorktree
    fs.renameSync(wtNoAdm.worktreePath, wtNoAdmAside);
    let errNA2 = null;
    try {
      await storage.removeStorageWorktree(wtNoAdmName, { metadataOnly: true });
    } catch (e) {
      errNA2 = e;
    }
    assert.equal(errNA2?.statusCode, 409, 'R12-P0-01: weak fp without adminDir on metadataOnly MUST reject 409');
    assert.equal(fs.readFileSync(regFile, 'utf8'), snapNA);

    let errNA3 = null;
    try {
      await manager.recreateRunWorktree(runIdNoAdm);
    } catch (e) {
      errNA3 = e;
    }
    assert.equal(errNA3?.status, 409, 'R12-P0-01: weak fp without adminDir on recreate MUST reject 409');
    assert.equal(fs.readFileSync(regFile, 'utf8'), snapNA);

    const cwNA = await gitSvc.cleanupWorktree(repoAPath, wtNoAdm.worktreePath, wtNoAdm.branchName, false, {
      force: true,
      expectedRunId: runIdNoAdm,
    });
    assert.equal(cwNA.removed, false, 'R12-P0-01: weak fp without adminDir on cleanupWorktree MUST fail closed');
    assert.equal(cwNA.reason, 'worktree_metadata_cleanup_failed');
    assert.equal(fs.readFileSync(regFile, 'utf8'), snapNA);
  } finally {
    if (fs.existsSync(wtNoAdmAside) && !fs.existsSync(wtNoAdm.worktreePath)) {
      fs.renameSync(wtNoAdmAside, wtNoAdm.worktreePath);
    }
    if (!fs.existsSync(path.join(wtNoAdm.worktreePath, '.git'))) {
      fs.writeFileSync(path.join(wtNoAdm.worktreePath, '.git'), origDotGitNoAdm, 'utf8');
    }
    fs.renameSync(repoAPath, repoBPath);
    fs.renameSync(repoABak, repoAPath);
    assert.equal(fs.existsSync(path.join(regNoAdmOrig.adminDir, 'locked')), true, 'R12-P0-01: Repo A lock MUST remain intact');
    git(repoAPath, ['worktree', 'unlock', wtNoAdm.worktreePath]);
    gitRegistry.recordWorktreeRegistryEntry(wtNoAdm.worktreePath, regNoAdmOrig);
    await gitSvc.cleanupWorktree(repoAPath, wtNoAdm.worktreePath, wtNoAdm.branchName, false, {
      force: true,
      expectedRunId: runIdNoAdm,
    });
    db.deleteRunRecord(runIdNoAdm);
  }

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 2. R12-P0-02: Registry missing (`regEntry === null`), DB holds Repo A's canonical fp, and a
    //    real linked worktree of Repo B occupies Run A's legacy-suffixed path -> manual storage,
    //    POST /cleanup, AND DELETE MUST ALL reject 409 with ZERO git remove calls!
    const runIdP002 = 'runr12p002';
    const legacyOccupiedPath = path.join(config.WORKTREES_DIR, `r12-occ-${runIdP002}`);
    const legacyOccupiedName = path.basename(legacyOccupiedPath);
    const repoBRegistered = registerRepo('repo-r12-b-occ', 'r12-b-occ', repoBPath);
    git(repoBPath, ['worktree', 'add', '-b', 'ai/r12-b-occ', legacyOccupiedPath, 'develop']);
    const keepRepoBFile = path.join(legacyOccupiedPath, 'keep-repo-b.ts');
    fs.writeFileSync(keepRepoBFile, 'KEEP_REPO_B_USER_CODE\n', 'utf8');
    const repoBAdminDir = gitSvc.resolveVerifiedWorktreeAdminDir(
      legacyOccupiedPath,
      await gitSvc.getGitCommonDir(repoBPath)
    );
    assert.ok(repoBAdminDir && fs.existsSync(repoBAdminDir));
    db.createRunRecord(
      makeRunRow(repoA.id, {
        id: runIdP002,
        repo_common_dir: canonicalFpA,
        worktree_path: legacyOccupiedPath,
        branch_name: 'ai/r12-p002',
      })
    );
    try {
      let gitRemoveCallsP002 = 0;
      const spyRemoveP002 = async () => {
        gitRemoveCallsP002 += 1;
        throw new Error('git worktree remove MUST NOT be called when DB strong fp mismatches');
      };
      // 2a. Manual storage cleanup (repoBRegistered is registered -> listGitWorktrees finds Repo B)
      let stErrP002 = null;
      try {
        await storage.removeStorageWorktree(legacyOccupiedName, { runGitRemoveFn: spyRemoveP002 });
      } catch (e) {
        stErrP002 = e;
      }
      assert.equal(stErrP002?.statusCode, 409, 'R12-P0-02: manual storage cleanup MUST enforce DB fp even without registry');
      assert.equal(gitRemoveCallsP002, 0);
      assert.equal(fs.readFileSync(keepRepoBFile, 'utf8'), 'KEEP_REPO_B_USER_CODE\n');
      assert.equal(fs.existsSync(repoBAdminDir), true);

      // 2b. TEST-01 fix: Recreate DB run ACTUALLY bound to Repo B (`repo_id = repoBRegistered.id`)
      //     while retaining Repo A's `repo_common_dir` (`canonicalFpA`)! Because `updateRunRecord()`
      //     SQL does NOT update `repo_id`, recreating the record guarantees HTTP routes truly load
      //     Repo B (which DOES list `legacyOccupiedPath` in `listGitWorktrees`!) and are blocked
      //     ONLY by the DB strong fingerprint check, with ZERO `git worktree remove` calls!
      db.deleteRunRecord(runIdP002);
      db.createRunRecord(
        makeRunRow(repoBRegistered.id, {
          id: runIdP002,
          repo_common_dir: canonicalFpA,
          worktree_path: legacyOccupiedPath,
          branch_name: 'ai/r12-b-occ',
        })
      );
      const actualRunP002 = db.getRunById(runIdP002);
      assert.equal(actualRunP002?.repo_id, repoBRegistered.id, 'TEST-01: DB run MUST truly be bound to Repo B');
      assert.equal(actualRunP002?.repo_common_dir, canonicalFpA);
      assert.equal(await gitSvc.matchesRepoIdentityFingerprint(canonicalFpA, repoBPath), false);
      assert.equal(await gitSvc.isRegisteredWorktreeOfRepo(repoBPath, legacyOccupiedPath), true);

      let httpGitRemoveCallsP002 = 0;
      gitSvc.setCleanupGitRemoveObserverForTests(() => {
        httpGitRemoveCallsP002 += 1;
      });
      try {
        const postCleanP002 = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP002}/cleanup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(postCleanP002.status, 409, 'R12-P0-02: POST /cleanup MUST enforce DB fp even on legacy suffix without registry');
        const postBodyP002 = await postCleanP002.json();
        assert.match(postBodyP002?.error || '', /unverified_ownership/);
        assert.equal(httpGitRemoveCallsP002, 0, 'TEST-01: POST /cleanup MUST invoke ZERO git worktree remove calls');
        assert.equal(fs.readFileSync(keepRepoBFile, 'utf8'), 'KEEP_REPO_B_USER_CODE\n');
        assert.equal(fs.existsSync(repoBAdminDir), true);
        assert.equal(db.getRunById(runIdP002)?.worktree_path, legacyOccupiedPath);

        const delP002 = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP002}?force=1`, {
          method: 'DELETE',
        });
        assert.equal(delP002.status, 409, 'R12-P0-02: DELETE MUST enforce DB fp in Phase 1 even on legacy suffix without registry');
        const delBodyP002 = await delP002.json();
        assert.match(delBodyP002?.error || '', /unverified_ownership/);
        assert.equal(httpGitRemoveCallsP002, 0, 'TEST-01: DELETE MUST invoke ZERO git worktree remove calls');
        assert.equal(fs.readFileSync(keepRepoBFile, 'utf8'), 'KEEP_REPO_B_USER_CODE\n');
        assert.equal(fs.existsSync(repoBAdminDir), true);
        assert.equal(db.getRunById(runIdP002)?.worktree_path, legacyOccupiedPath);
      } finally {
        gitSvc.setCleanupGitRemoveObserverForTests(null);
      }
    } finally {
      git(repoBPath, ['worktree', 'remove', '--force', legacyOccupiedPath]);
      db.deleteRunRecord(runIdP002);
      db.deleteRepo(repoBRegistered.id);
    }

    // 3. R12-P1-01: Multi-workspace DELETE Phase 1 & Phase 2 parity when ws B dir & adminDir are BOTH gone,
    //    ws B registry has weak path-only fp:
    //    - 3a: ws B DB fp empty -> Phase 1 rejects 409 BEFORE deleting ws A (preserving ws A's uncommitted file!)
    //    - 3b: ws B DB fp has strong canonicalFpLink -> Phase 1 & Phase 2 AGREE and DELETE succeeds 200!
    const runIdP101 = 'runr12p101';
    const contP101 = path.join(config.WORKTREES_DIR, 'ws-r12-p101');
    fs.mkdirSync(contP101, { recursive: true });
    gitRegistry.writeManagedContainerMarker(contP101, { runId: runIdP101, workitemSerial: 'R12-P101' });
    const wtAP101 = await gitSvc.createTaskWorktree(repoA, 'R12-P101', runIdP101, 'develop', {
      parentContainerDir: contP101,
      childDirName: 'ws-a',
      workspaceId: 'ws-r12-p101-a',
    });
    const wtBP101 = await gitSvc.createTaskWorktree(repoLink, 'R12-P101', runIdP101, 'develop', {
      parentContainerDir: contP101,
      childDirName: 'ws-b',
      workspaceId: 'ws-r12-p101-b',
    });
    const keepAP101 = path.join(wtAP101.worktreePath, 'keep-a-p101.ts');
    fs.writeFileSync(keepAP101, 'KEEP_A_P101\n', 'utf8');
    const regBP101Orig = gitSvc.getWorktreeRegistryEntry(wtBP101.worktreePath);
    const rawCommonLink = await gitSvc.getGitCommonDir(repoLinkPath);
    // Remove ws B directory AND its preferred adminDir on disk; downgrade ws B registry fp to weak path-only
    fs.rmSync(wtBP101.worktreePath, { recursive: true, force: true });
    fs.rmSync(regBP101Orig.adminDir, { recursive: true, force: true });
    gitRegistry.recordWorktreeRegistryEntry(wtBP101.worktreePath, {
      ...regBP101Orig,
      repoCommonDir: rawCommonLink,
    });
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdP101,
        repo_common_dir: canonicalFpA,
        worktree_path: wtAP101.worktreePath,
        workspace_root_path: contP101,
        branch_name: wtAP101.branchName,
      }),
      [
        {
          id: 'ws-r12-p101-a',
          run_id: runIdP101,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: wtAP101.worktreePath,
          branch_name: wtAP101.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: canonicalFpA,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR12,
        },
        {
          id: 'ws-r12-p101-b',
          run_id: runIdP101,
          repo_id: repoLink.id,
          repo_name: repoLink.name,
          role: 'linked',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoLink.local_path,
          worktree_path: wtBP101.worktreePath,
          branch_name: wtBP101.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: '', // 3a: empty DB fp
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 1,
          created_at: nowR12,
        },
      ]
    );
    try {
      const snapP101 = fs.readFileSync(regFile, 'utf8');
      const rP101a = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP101}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(rP101a.status, 409, 'R12-P1-01 (3a): empty DB fp + weak reg fp + missing adminDir MUST reject 409 in Phase 1');
      assert.equal(fs.readFileSync(keepAP101, 'utf8'), 'KEEP_A_P101\n', 'ws A uncommitted file MUST remain intact');
      assert.equal(fs.readFileSync(regFile, 'utf8'), snapP101);

      // 3b: Give ws B strong DB canonicalFpLink -> Phase 1 & Phase 2 AGREE and DELETE succeeds 200!
      db.updateRunWorkspace(runIdP101, 'ws-r12-p101-b', { repo_common_dir: canonicalFpLink });
      const rP101b = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP101}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(rP101b.status, 200, 'R12-P1-01 (3b): strong DB fp MUST make Phase 1 & Phase 2 agree and succeed 200');
      assert.equal(db.getRunById(runIdP101), undefined);
      assert.equal(gitSvc.getWorktreeRegistryEntry(wtBP101.worktreePath), null);
    } finally {
      if (db.getRunById(runIdP101)) db.deleteRunRecord(runIdP101);
      fs.rmSync(contP101, { recursive: true, force: true });
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  // 4. R12-P1-02: `unborn` is canonical-storable but NOT strong identity; orphan-HEAD repo with other
  //    refs fails closed; empty remote stdout fails closed; canonical fp never falls through to legacy!
  const unbornRepoA = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-r12-unb-a-'));
  const unbornRepoB = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-r12-unb-b-'));
  const unbornRepoABak = `${unbornRepoA}-bak`;
  cleanupDirs.push(unbornRepoA, unbornRepoB, unbornRepoABak);
  git(unbornRepoA, ['init', '-b', 'develop']);
  git(unbornRepoB, ['init', '-b', 'develop']);
  const unbornFpA = await gitSvc.getRepoIdentityFingerprint(unbornRepoA);
  assert.ok(gitSvc.isCanonicalRepoIdentityFingerprint(unbornFpA), 'unborn fp is valid canonical format');
  assert.equal(gitSvc.isStrongRepoIdentityFingerprint(unbornFpA), false, 'R12-P1-02: unborn MUST NOT be treated as strong root-commit identity');

  // Swapping two different unborn repos at same path -> `.git missing` orphan MUST reject 409!
  const unbornRegRepo = registerRepo('repo-r12-unb', 'r12-unb', unbornRepoA);
  const wtUnbDir = path.join(config.WORKTREES_DIR, 'r12-unborn-orphan');
  fs.mkdirSync(wtUnbDir, { recursive: true });
  const keepUnbFile = path.join(wtUnbDir, 'keep-unborn.ts');
  fs.writeFileSync(keepUnbFile, 'KEEP_UNBORN_R12\n', 'utf8');
  const unbDirEntity = gitSvc.captureDirEntityIdentity(wtUnbDir);
  gitRegistry.recordWorktreeRegistryEntry(wtUnbDir, {
    runId: 'run-r12-unb',
    repoCommonDir: unbornFpA,
    linkedNodeModules: [],
    copiedIgnoredBaseline: {},
    createdAt: nowR12,
    dirEntity: { dev: unbDirEntity.dev.toString(), ino: unbDirEntity.ino.toString() },
    adminDir: path.join(unbornRepoA, '.git', 'worktrees', 'unb-admin'),
    worktreeToken: 'tok-unb',
  });
  fs.renameSync(unbornRepoA, unbornRepoABak);
  fs.renameSync(unbornRepoB, unbornRepoA);
  try {
    let unbErr = null;
    try {
      await storage.removeStorageWorktree('r12-unborn-orphan');
    } catch (e) {
      unbErr = e;
    }
    assert.equal(unbErr?.statusCode, 409, 'R12-P1-02: swapped unborn repos MUST NOT authorize orphan delete');
    assert.match(unbErr?.message || '', /缺少强主仓库身份指纹/, 'R12-P1-02: MUST hit non-strong unborn guard (not corrupt registry)');
    assert.equal(fs.readFileSync(keepUnbFile, 'utf8'), 'KEEP_UNBORN_R12\n');
  } finally {
    fs.renameSync(unbornRepoA, unbornRepoB);
    fs.renameSync(unbornRepoABak, unbornRepoA);
    gitRegistry.deleteWorktreeRegistryEntry(wtUnbDir);
    fs.rmSync(wtUnbDir, { recursive: true, force: true });
    db.deleteRepo(unbornRegRepo.id);
  }

  // Repo with unborn current HEAD (`checkout --orphan`) while `develop` branch has commits -> fails closed (`''`)
  const orphanHeadRepo = makeTempRepo('codeup-auto-r12-orphhead-', true);
  git(orphanHeadRepo, ['checkout', '--orphan', 'empty-branch']);
  git(orphanHeadRepo, ['rm', '-rf', '.']);
  assert.equal(
    await gitSvc.getRepoIdentityFingerprint(orphanHeadRepo),
    '',
    'R12-P1-02: repo with unborn HEAD yet existing branch refs MUST fail closed'
  );

  // Empty stdout on exitCode 0 `remote get-url origin` -> fails closed (`''`)
  const fpEmptyOriginStdout = await gitSvc.getRepoIdentityFingerprint(repoAPath, {
    runGitFn: async (cwd, args, timeoutMs) => {
      if (args[0] === 'remote') {
        return { exitCode: 0, stdout: '   \n', stderr: '', executionError: false, timedOut: false };
      }
      return gitSvc.runGit(cwd, args, timeoutMs);
    },
  });
  assert.equal(fpEmptyOriginStdout, '', 'R12-P1-02: exitCode 0 with empty remote stdout MUST fail closed');

  // Legacy fallback remote query timeout -> returns `false`; canonical mismatch NEVER triggers 2nd remote query
  const rootShaA = git(repoAPath, ['rev-list', '--max-parents=0', 'HEAD']).trim();
  const fakeLegacyUrlFp = `${rawCommonDirA}|${rootShaA}|https://example.com/r12.git`;
  git(repoAPath, ['remote', 'add', 'origin', 'https://example.com/r12.git']);
  try {
    let remoteCalls = 0;
    const matchLegacyTimeout = await gitSvc.matchesRepoIdentityFingerprint(fakeLegacyUrlFp, repoAPath, {
      runGitFn: async (cwd, args, timeoutMs) => {
        if (args[0] === 'remote') {
          remoteCalls += 1;
          if (remoteCalls >= 2) {
            return { exitCode: 1, stdout: '', stderr: 'timed out', executionError: true, timedOut: true };
          }
        }
        return gitSvc.runGit(cwd, args, timeoutMs);
      },
    });
    assert.equal(matchLegacyTimeout, false, 'R12-P1-02: legacy fallback remote timeout MUST return false');
    assert.equal(remoteCalls, 2, 'R12-P1-02: legacy fallback timeout injection MUST have actually executed');

    let canonicalExtraRemoteCalls = 0;
    const mismatchedCanonicalFp = `${rawCommonDirA}|${rootShaA}|remote:${'0'.repeat(32)}`;
    const matchCanonMismatch = await gitSvc.matchesRepoIdentityFingerprint(mismatchedCanonicalFp, repoAPath, {
      runGitFn: async (cwd, args, timeoutMs) => {
        if (args[0] === 'remote') canonicalExtraRemoteCalls += 1;
        return gitSvc.runGit(cwd, args, timeoutMs);
      },
    });
    assert.equal(matchCanonMismatch, false);
    assert.equal(canonicalExtraRemoteCalls, 1, 'R12-P1-02: canonical fp mismatch MUST return immediately without legacy fallback');
  } finally {
    git(repoAPath, ['remote', 'remove', 'origin']);
  }

  // 5. R12-P1-03: Same run, different workspaceId (`ws-a` in registry, `ws-b` in DB), directory MISSING
  //    on disk, `ws-a`'s adminDir still present -> BOTH batch cleanup AND cleanupWorktree MUST reject!
  const runIdP103 = 'runr12p103';
  const wtP103 = await gitSvc.createTaskWorktree(repoA, 'R12-P103', runIdP103, 'develop', {
    workspaceId: 'ws-r12-103-a',
  });
  const regP103 = gitSvc.getWorktreeRegistryEntry(wtP103.worktreePath);
  fs.rmSync(wtP103.worktreePath, { recursive: true, force: true });
  db.createRunWithWorkspaces(
    makeRunRow(repoA.id, {
      id: runIdP103,
      repo_common_dir: '',
      worktree_path: wtP103.worktreePath,
      branch_name: wtP103.branchName,
    }),
    [
      {
        id: 'ws-r12-103-b', // DB workspace is B, whereas registry belongs to A!
        run_id: runIdP103,
        repo_id: repoA.id,
        repo_name: repoA.name,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        source_path: repoA.local_path,
        worktree_path: wtP103.worktreePath,
        branch_name: wtP103.branchName,
        base_branch: 'develop',
        is_git: true,
        repo_common_dir: '',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: nowR12,
      },
    ]
  );
  try {
    const b103 = await storage.tryBatchCleanupWorktree({
      worktreePath: wtP103.worktreePath,
      runId: runIdP103,
      workspaceId: 'ws-r12-103-b',
    });
    assert.equal(b103.removed, false, 'R12-P1-03: missing-dir batch cleanup MUST reject mismatched workspaceId');
    assert.equal(b103.reason, 'unverified_ownership');
    assert.equal(fs.existsSync(regP103.adminDir), true, 'ws-a adminDir MUST remain intact');
    assert.ok(gitSvc.getWorktreeRegistryEntry(wtP103.worktreePath));
    assert.equal(db.listRunWorkspaces(runIdP103)[0]?.worktree_path, wtP103.worktreePath);
    assert.equal(db.listRunWorkspaces(runIdP103)[0]?.repo_common_dir, '');

    const cw103 = await gitSvc.cleanupWorktree(repoAPath, wtP103.worktreePath, wtP103.branchName, false, {
      force: true,
      expectedRunId: runIdP103,
      expectedWorkspaceId: 'ws-r12-103-b',
    });
    assert.equal(cw103.removed, false);
    assert.equal(cw103.reason, 'run_ownership_mismatch');
    assert.equal(fs.existsSync(regP103.adminDir), true);
  } finally {
    await gitSvc.cleanupWorktree(repoAPath, wtP103.worktreePath, wtP103.branchName, false, {
      force: true,
      expectedRunId: runIdP103,
      expectedWorkspaceId: 'ws-r12-103-a',
    });
    db.deleteRunRecord(runIdP103);
  }

  // 6. R12-P1-04: Once `.git missing` orphan persists `emptyAdminRmdirOnly: true`, restoring `.git`
  //    and valid Git metadata in-place (preserving entities!) MUST STILL block BOTH manual storage
  //    linked cleanup AND `cleanupWorktree()` with ZERO git worktree remove calls!
  const runIdP104 = 'runr12p104';
  const wtP104 = await gitSvc.createTaskWorktree(repoA, 'R12-P104', runIdP104, 'develop');
  const wtP104Name = path.basename(wtP104.worktreePath);
  const regP104 = gitSvc.getWorktreeRegistryEntry(wtP104.worktreePath);
  const origDotGit104 = fs.readFileSync(path.join(wtP104.worktreePath, '.git'), 'utf8');
  const realWt104 = fs.realpathSync(wtP104.worktreePath);
  const headSha104 = git(repoAPath, ['rev-parse', 'HEAD']).trim();
  const token104 = regP104.worktreeToken;
  fs.unlinkSync(path.join(wtP104.worktreePath, '.git'));
  for (const child of fs.readdirSync(regP104.adminDir)) {
    fs.rmSync(path.join(regP104.adminDir, child), { recursive: true, force: true });
  }
  const restoredSecretFile = path.join(regP104.adminDir, 'restored-secret.txt');
  try {
    let err104First = null;
    try {
      await storage.removeStorageWorktree(wtP104Name, {
        beforeDestructiveAction: () => {
          // Restore valid `.git` file + valid Git admin metadata in-place (same root & adminDir entities!)
          fs.writeFileSync(path.join(wtP104.worktreePath, '.git'), origDotGit104, 'utf8');
          fs.writeFileSync(
            path.join(regP104.adminDir, 'gitdir'),
            `${path.join(realWt104, '.git').replace(/\\/g, '/')}\n`,
            'utf8'
          );
          fs.writeFileSync(path.join(regP104.adminDir, 'HEAD'), `${headSha104}\n`, 'utf8');
          fs.writeFileSync(path.join(regP104.adminDir, 'commondir'), '../..\n', 'utf8');
          fs.writeFileSync(path.join(regP104.adminDir, 'codeup-auto-owner'), `${token104}\n`, 'utf8');
          fs.writeFileSync(restoredSecretFile, 'KEEP_RESTORED_SECRET_R12\n', 'utf8');
        },
      });
    } catch (e) {
      err104First = e;
    }
    assert.equal(err104First?.statusCode, 403, 'R12-P1-04: 1st attempt aborts with 403 when .git is restored mid-flight');
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtP104.worktreePath)?.emptyAdminRmdirOnly, true);
    // Confirm `git worktree list` truly recognizes the restored linked worktree before testing 2nd calls!
    const listed104 = await gitSvc.listGitWorktrees(repoAPath);
    assert.ok(
      listed104.some(
        (w) => config.normalizePathForCompare(w.path) === config.normalizePathForCompare(wtP104.worktreePath)
      ),
      'R12-P1-04: precondition - restored linked worktree MUST be recognized by listGitWorktrees'
    );

    let gitRemoveCalls104 = 0;
    const spyRemove104 = async () => {
      gitRemoveCalls104 += 1;
      throw new Error('git worktree remove MUST NOT be called when emptyAdminRmdirOnly is locked');
    };
    let err104Second = null;
    try {
      await storage.removeStorageWorktree(wtP104Name, { runGitRemoveFn: spyRemove104 });
    } catch (e) {
      err104Second = e;
    }
    assert.equal(err104Second?.statusCode, 409, 'R12-P1-04: 2nd storage linked cleanup MUST reject 409 under emptyAdminRmdirOnly');
    assert.match(err104Second?.message || '', /emptyAdminRmdirOnly/, 'R12-P1-04: MUST hit exact emptyAdminRmdirOnly guard');
    assert.equal(gitRemoveCalls104, 0);
    assert.equal(fs.readFileSync(restoredSecretFile, 'utf8'), 'KEEP_RESTORED_SECRET_R12\n');

    const cw104 = await gitSvc.cleanupWorktree(repoAPath, wtP104.worktreePath, wtP104.branchName, false, {
      force: true,
      expectedRunId: runIdP104,
      runGitRemoveFn: spyRemove104,
    });
    assert.equal(cw104.removed, false, 'R12-P1-04: cleanupWorktree linked path MUST reject under emptyAdminRmdirOnly');
    assert.equal(cw104.reason, 'unverified_ownership');
    assert.equal(gitRemoveCalls104, 0);
    assert.equal(fs.readFileSync(restoredSecretFile, 'utf8'), 'KEEP_RESTORED_SECRET_R12\n');
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtP104.worktreePath)?.emptyAdminRmdirOnly, true);
  } finally {
    fs.rmSync(regP104.adminDir, { recursive: true, force: true });
    fs.rmSync(wtP104.worktreePath, { recursive: true, force: true });
    gitRegistry.deleteWorktreeRegistryEntry(wtP104.worktreePath);
  }

  // 7. R12-P2-01: Strong canonical `reg.repoCommonDir`, EMPTY DB `run.repo_common_dir`, missing dir,
  //    empty `adminDir` with matching `adminDirEntity` -> 1st `metadataOnly` call succeeds cleanly!
  const runIdP201 = 'runr12p201';
  const wtP201 = await gitSvc.createTaskWorktree(repoA, 'R12-P201', runIdP201, 'develop');
  const wtP201Name = path.basename(wtP201.worktreePath);
  const regP201 = gitSvc.getWorktreeRegistryEntry(wtP201.worktreePath);
  db.createRunRecord(
    makeRunRow(repoA.id, {
      id: runIdP201,
      repo_common_dir: '',
      worktree_path: wtP201.worktreePath,
      branch_name: wtP201.branchName,
    })
  );
  fs.rmSync(wtP201.worktreePath, { recursive: true, force: true });
  for (const child of fs.readdirSync(regP201.adminDir)) {
    fs.rmSync(path.join(regP201.adminDir, child), { recursive: true, force: true });
  }
  try {
    const resP201 = await storage.removeStorageWorktree(wtP201Name, { metadataOnly: true });
    assert.equal(resP201.removed, true, 'R12-P2-01: first-time empty-admin metadataOnly with strong reg fp & empty DB fp MUST succeed on 1st try');
    assert.equal(fs.existsSync(regP201.adminDir), false);
    assert.equal(gitSvc.getWorktreeRegistryEntry(wtP201.worktreePath), null);
    assert.equal(
      gitSvc.isCanonicalRepoIdentityFingerprint(db.getRunById(runIdP201)?.repo_common_dir),
      true,
      'R12-P2-01: DB MUST persist canonical repo_common_dir on 1st try'
    );
  } finally {
    db.deleteRunRecord(runIdP201);
  }
});

test('R13-ALL: primary weak fp cannot shadow run strong fp; normal linked weak registry missing proofs blocked; DB-bound orphan without dirEntity blocked; DELETE Phase 1 legacy/offline parity; expectedAdminEntity enforced without adminDir; recreate common-dir failure fails closed', async () => {
  const nowR13 = Date.now();
  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const makeRunRow = (repoId, overrides = {}) => ({
    id: `run-r13-${Math.random().toString(36).slice(2, 8)}`,
    workitem_id: 'wi-r13',
    workitem_serial: 'R13-1',
    workitem_subject: 'Round 13 hardening test',
    workitem_type: 'Task',
    repo_id: repoId,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'completed',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: 'ai/r13',
    base_branch: 'develop',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: nowR13,
    updated_at: nowR13,
    ...overrides,
  });

  const repoAPath = makeTempRepo('codeup-auto-r13-a-', true);
  const repoBPath = makeTempRepo('codeup-auto-r13-b-', true);
  const repoLinkPath = makeTempRepo('codeup-auto-r13-l-', true);
  const repoABak = `${repoAPath}-bak`;
  cleanupDirs.push(repoABak);
  const repoA = registerRepo('repo-r13-a', 'r13-a', repoAPath);
  const repoLink = registerRepo('repo-r13-l', 'r13-l', repoLinkPath);
  const rawCommonDirA = await gitSvc.getGitCommonDir(repoAPath);
  const canonicalFpA = await gitSvc.getRepoIdentityFingerprint(repoAPath);
  const canonicalFpLink = await gitSvc.getRepoIdentityFingerprint(repoLinkPath);

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. R13-P0-01: Primary workspace holds weak path-only `rawCommonDirA`, while `runs.repo_common_dir`
    //    holds Repo A's strong `canonicalFpA`, registry missing, legacy-suffixed path occupied by
    //    swapped Repo B's real linked worktree -> storage, POST /cleanup, DELETE, AND recreate MUST ALL reject 409!
    const runIdP001 = 'runr13p001';
    const occPathP001 = path.join(config.WORKTREES_DIR, `r13-p001-${runIdP001}`);
    const occNameP001 = path.basename(occPathP001);
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdP001,
        repo_common_dir: canonicalFpA, // STRONG fp on runs mirror!
        worktree_path: occPathP001,
        branch_name: 'ai/r13-p001',
      }),
      [
        {
          id: 'ws-r13-p001',
          run_id: runIdP001,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: occPathP001,
          branch_name: 'ai/r13-p001',
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: rawCommonDirA, // WEAK path-only fp on primary workspace!
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR13,
        },
      ]
    );
    // Swap Repo A -> Repo B at the exact same path, and create a real linked worktree of Repo B at `occPathP001`!
    fs.renameSync(repoAPath, repoABak);
    fs.renameSync(repoBPath, repoAPath);
    git(repoAPath, ['worktree', 'add', '-b', 'ai/r13-b-occ', occPathP001, 'develop']);
    const keepP001 = path.join(occPathP001, 'keep-r13-p001.ts');
    fs.writeFileSync(keepP001, 'KEEP_R13_P001\n', 'utf8');
    const bAdminP001 = gitSvc.resolveVerifiedWorktreeAdminDir(
      occPathP001,
      await gitSvc.getGitCommonDir(repoAPath)
    );
    const branchesBeforeP001 = git(repoAPath, ['branch', '--list']);
    let gitRemoveCallsP001 = 0;
    gitSvc.setCleanupGitRemoveObserverForTests(() => {
      gitRemoveCallsP001 += 1;
    });
    try {
      // 1a. Manual storage cleanup
      let stErr1 = null;
      try {
        await storage.removeStorageWorktree(occNameP001);
      } catch (e) {
        stErr1 = e;
      }
      assert.equal(stErr1?.statusCode, 409, 'R13-P0-01: storage cleanup MUST enforce runs strong fp despite primary weak fp');
      assert.equal(fs.readFileSync(keepP001, 'utf8'), 'KEEP_R13_P001\n');

      // 1b. POST /api/runs/:id/cleanup
      const postR1 = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP001}/cleanup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(postR1.status, 409, 'R13-P0-01: POST /cleanup MUST reject 409');
      assert.equal(fs.readFileSync(keepP001, 'utf8'), 'KEEP_R13_P001\n');

      // 1c. DELETE /api/runs/:id?force=1
      const delR1 = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP001}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(delR1.status, 409, 'R13-P0-01: DELETE MUST reject 409');
      assert.equal(gitRemoveCallsP001, 0, 'R13-P0-01: ZERO git worktree remove calls allowed');
      assert.equal(fs.readFileSync(keepP001, 'utf8'), 'KEEP_R13_P001\n');
      assert.equal(fs.existsSync(bAdminP001), true);
      assert.equal(db.listRunWorkspaces(runIdP001)[0]?.worktree_path, occPathP001);

      // 1d. Recreate (move occPathP001 aside so recreate runs its repo identity check!)
      const occAsideP001 = `${occPathP001}-aside`;
      cleanupDirs.push(occAsideP001);
      fs.renameSync(occPathP001, occAsideP001);
      try {
        let recErr1 = null;
        try {
          await manager.recreateRunWorktree(runIdP001);
        } catch (e) {
          recErr1 = e;
        }
        assert.equal(recErr1?.status, 409, 'R13-P0-01: recreateRunWorktree MUST enforce runs strong fp despite primary weak fp');
        assert.equal(git(repoAPath, ['branch', '--list']), branchesBeforeP001);
      } finally {
        fs.renameSync(occAsideP001, occPathP001);
      }
    } finally {
      gitSvc.setCleanupGitRemoveObserverForTests(null);
      git(repoAPath, ['worktree', 'remove', '--force', occPathP001]);
      git(repoAPath, ['branch', '-D', 'ai/r13-b-occ']);
      fs.renameSync(repoAPath, repoBPath);
      fs.renameSync(repoABak, repoAPath);
      db.deleteRunRecord(runIdP001);
    }

    // 2. R13-P0-02: Normal linked cleanup with weak path-only registry entry OMITTING all 4 optional
    //    fields (`dirEntity`, `adminDir`, `adminDirEntity`, `worktreeToken`) & empty DB fp ->
    //    swapped Repo B real linked worktree MUST reject 409 with ZERO git remove calls!
    const wtWeakMinPath = path.join(config.WORKTREES_DIR, 'r13-weak-min-linked');
    const wtWeakMinName = path.basename(wtWeakMinPath);
    gitRegistry.recordWorktreeRegistryEntry(wtWeakMinPath, {
      runId: 'run-r13-weakmin',
      repoCommonDir: rawCommonDirA, // weak path-only fp, ALL optional proof fields omitted!
      linkedNodeModules: [],
      copiedIgnoredBaseline: {},
      createdAt: nowR13,
    });
    fs.renameSync(repoAPath, repoABak);
    fs.renameSync(repoBPath, repoAPath);
    git(repoAPath, ['worktree', 'add', '-b', 'ai/r13-weak-b', wtWeakMinPath, 'develop']);
    const keepWeakMin = path.join(wtWeakMinPath, 'keep-weak-min.ts');
    fs.writeFileSync(keepWeakMin, 'KEEP_WEAK_MIN_R13\n', 'utf8');
    let spyRemoveCallsP002 = 0;
    const spyRemoveP002 = async () => {
      spyRemoveCallsP002 += 1;
      throw new Error('MUST NOT call git worktree remove on proofless weak-fp linked registry');
    };
    try {
      const regSnapMin = fs.readFileSync(regFile, 'utf8');
      let errMin = null;
      try {
        await storage.removeStorageWorktree(wtWeakMinName, { runGitRemoveFn: spyRemoveP002 });
      } catch (e) {
        errMin = e;
      }
      assert.equal(errMin?.statusCode, 409, 'R13-P0-02: weak-fp registry omitting all optional proofs MUST reject 409');
      assert.equal(spyRemoveCallsP002, 0);
      assert.equal(fs.readFileSync(keepWeakMin, 'utf8'), 'KEEP_WEAK_MIN_R13\n');
      assert.equal(fs.readFileSync(regFile, 'utf8'), regSnapMin);
    } finally {
      git(repoAPath, ['worktree', 'remove', '--force', wtWeakMinPath]);
      git(repoAPath, ['branch', '-D', 'ai/r13-weak-b']);
      fs.renameSync(repoAPath, repoBPath);
      fs.renameSync(repoABak, repoAPath);
      gitRegistry.deleteWorktreeRegistryEntry(wtWeakMinPath);
    }

    // 3. R13-P0-03: No registry entry (`regEntry === null`), DB holds Repo A strong fp & worktree_path,
    //    Repo A is ONLINE, and a brand-new plain user directory (AND broken `.git linked` variant!)
    //    now occupies that path -> manual storage cleanup MUST reject 409 and preserve files & DB!
    const runIdP003 = 'runr13p003';
    const newUserDirP003 = path.join(config.WORKTREES_DIR, 'r13-db-orphan-userdir');
    const newUserDirName = path.basename(newUserDirP003);
    fs.mkdirSync(newUserDirP003, { recursive: true });
    const keepUserFileP003 = path.join(newUserDirP003, 'precious-user-file.txt');
    fs.writeFileSync(keepUserFileP003, 'DO_NOT_DELETE_DB_ORPHAN\n', 'utf8');
    db.createRunRecord(
      makeRunRow(repoA.id, {
        id: runIdP003,
        repo_common_dir: canonicalFpA,
        worktree_path: newUserDirP003,
        branch_name: 'ai/r13-p003',
      })
    );
    try {
      // 3a. Plain directory (`.git missing`)
      let err3a = null;
      try {
        await storage.removeStorageWorktree(newUserDirName);
      } catch (e) {
        err3a = e;
      }
      assert.equal(err3a?.statusCode, 409, 'R13-P0-03 (3a): DB-bound .git missing dir without regEntry.dirEntity MUST reject 409');
      assert.equal(fs.readFileSync(keepUserFileP003, 'utf8'), 'DO_NOT_DELETE_DB_ORPHAN\n');
      assert.equal(db.getRunById(runIdP003)?.worktree_path, newUserDirP003);

      // 3b. Broken `.git linked` pointer targeting non-existent adminDir inside online Repo A
      const bogusMissingAdm = path.join(repoAPath, '.git', 'worktrees', 'gone-r13-p003');
      fs.writeFileSync(
        path.join(newUserDirP003, '.git'),
        `gitdir: ${bogusMissingAdm.replace(/\\/g, '/')}\n`,
        'utf8'
      );
      let err3b = null;
      try {
        await storage.removeStorageWorktree(newUserDirName);
      } catch (e) {
        err3b = e;
      }
      assert.equal(err3b?.statusCode, 409, 'R13-P0-03 (3b): DB-bound broken .git linked dir without regEntry.dirEntity MUST reject 409');
      assert.equal(fs.readFileSync(keepUserFileP003, 'utf8'), 'DO_NOT_DELETE_DB_ORPHAN\n');
      assert.equal(db.getRunById(runIdP003)?.worktree_path, newUserDirP003);
    } finally {
      fs.rmSync(newUserDirP003, { recursive: true, force: true });
      db.deleteRunRecord(runIdP003);
    }

    // 4. R13-P1-01: Multi-workspace DELETE Phase 1 parity for legacy unregistered ws B AND offline
    //    missing-dir DB-strong-fp ws B (with ws A containing an uncommitted file!).
    //    ALL 3 cases MUST reject 409 BEFORE deleting ws A!
    const runIdP101 = 'runr13p101';
    const contP101 = path.join(config.WORKTREES_DIR, 'ws-r13-p101');
    fs.mkdirSync(contP101, { recursive: true });
    gitRegistry.writeManagedContainerMarker(contP101, { runId: runIdP101, workitemSerial: 'R13-P101' });
    const wtA13 = await gitSvc.createTaskWorktree(repoA, 'R13-P101', runIdP101, 'develop', {
      parentContainerDir: contP101,
      childDirName: 'ws-a',
      workspaceId: 'ws-r13-101-a',
    });
    // Legacy-suffixed child dir name so ws B passes legacy suffix check when registry is absent!
    const wtB13 = await gitSvc.createTaskWorktree(repoLink, 'R13-P101', runIdP101, 'develop', {
      parentContainerDir: contP101,
      childDirName: `ws-b-${runIdP101}`,
      workspaceId: 'ws-r13-101-b',
    });
    const keepA13 = path.join(wtA13.worktreePath, 'uncommitted-a-r13.ts');
    fs.writeFileSync(keepA13, 'KEEP_WS_A_R13_P101\n', 'utf8');
    const regB13Orig = gitSvc.getWorktreeRegistryEntry(wtB13.worktreePath);
    const dotGitB13Orig = fs.readFileSync(path.join(wtB13.worktreePath, '.git'), 'utf8');
    const repoLinkBak = `${repoLinkPath}-bak`;
    cleanupDirs.push(repoLinkBak);
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdP101,
        repo_common_dir: canonicalFpA,
        worktree_path: wtA13.worktreePath,
        workspace_root_path: contP101,
        branch_name: wtA13.branchName,
      }),
      [
        {
          id: 'ws-r13-101-a',
          run_id: runIdP101,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: wtA13.worktreePath,
          branch_name: wtA13.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: canonicalFpA,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR13,
        },
        {
          id: 'ws-r13-101-b',
          run_id: runIdP101,
          repo_id: repoLink.id,
          repo_name: repoLink.name,
          role: 'linked',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoLink.local_path,
          worktree_path: wtB13.worktreePath,
          branch_name: wtB13.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: canonicalFpLink,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 1,
          created_at: nowR13,
        },
      ]
    );
    const assertWsA13Intact = (label) => {
      assert.equal(fs.existsSync(wtA13.worktreePath), true, `${label}: ws A dir MUST remain intact`);
      assert.equal(fs.readFileSync(keepA13, 'utf8'), 'KEEP_WS_A_R13_P101\n', `${label}: ws A uncommitted file MUST remain intact`);
      assert.equal(
        db.listRunWorkspaces(runIdP101).find((w) => w.id === 'ws-r13-101-a')?.worktree_path,
        wtA13.worktreePath
      );
    };
    const wtB13Aside = `${wtB13.worktreePath}-aside`;
    cleanupDirs.push(wtB13Aside);
    try {
      // 4a. Legacy unregistered ws B missing `.git`
      gitRegistry.deleteWorktreeRegistryEntry(wtB13.worktreePath);
      fs.unlinkSync(path.join(wtB13.worktreePath, '.git'));
      const r4a = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP101}?force=1`, { method: 'DELETE' });
      assert.equal(r4a.status, 409, 'R13-P1-01 (4a): legacy unregistered ws B without .git MUST reject 409 in Phase 1');
      assertWsA13Intact('4a');

      // 4b. Legacy unregistered ws B is a REAL linked worktree of Repo B (NOT expected `repoLink`!)
      fs.rmSync(wtB13.worktreePath, { recursive: true, force: true });
      git(repoBPath, ['worktree', 'add', '-b', 'ai/r13-foreign-b', wtB13.worktreePath, 'develop']);
      try {
        const r4b = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP101}?force=1`, { method: 'DELETE' });
        assert.equal(r4b.status, 409, 'R13-P1-01 (4b): legacy unregistered ws B belonging to foreign Repo B MUST reject 409 in Phase 1');
        assertWsA13Intact('4b');
      } finally {
        git(repoBPath, ['worktree', 'remove', '--force', wtB13.worktreePath]);
        git(repoBPath, ['branch', '-D', 'ai/r13-foreign-b']);
      }

      // 4c. ws B dir missing, registry has empty `repoCommonDir` & omitted `adminDir`, ONLY DB has
      //     `canonicalFpLink`, and `repoLink` is OFFLINE -> Phase 1 MUST reject 409 BEFORE deleting ws A!
      gitRegistry.recordWorktreeRegistryEntry(wtB13.worktreePath, {
        runId: runIdP101,
        workspaceId: 'ws-r13-101-b',
        repoCommonDir: '',
        linkedNodeModules: [],
        copiedIgnoredBaseline: {},
        createdAt: nowR13,
      });
      fs.renameSync(repoLinkPath, repoLinkBak);
      try {
        const r4c = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP101}?force=1`, { method: 'DELETE' });
        assert.equal(r4c.status, 409, 'R13-P1-01 (4c): offline repo with DB-only strong fp MUST reject 409 in Phase 1');
        assertWsA13Intact('4c');
      } finally {
        fs.renameSync(repoLinkBak, repoLinkPath);
      }

      // 4d. ws B replaced by symlink/junction pointing OUTSIDE WORKTREES_DIR -> MUST reject 409 BEFORE
      //     path classification drops it into directPaths (preserving ws A uncommitted file & external target!)
      const extTarget4d = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-r13-extlink-'));
      cleanupDirs.push(extTarget4d);
      fs.writeFileSync(path.join(extTarget4d, 'ext-keep.txt'), 'KEEP_EXT_TARGET\n', 'utf8');
      fs.symlinkSync(extTarget4d, wtB13.worktreePath, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        const r4d = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP101}?force=1`, { method: 'DELETE' });
        assert.equal(r4d.status, 409, 'R13-P1-01 (4d): external symlink at managed worktree path MUST reject 409 before deleting ws A');
        assertWsA13Intact('4d');
        assert.equal(fs.readFileSync(path.join(extTarget4d, 'ext-keep.txt'), 'utf8'), 'KEEP_EXT_TARGET\n');
      } finally {
        fs.unlinkSync(wtB13.worktreePath);
      }

      // 4e. ws B dir missing, registry has strong fp & OMITTED `adminDir`, and matching adminDir in
      //     `repoLink/.git/worktrees/` is LOCKED -> Phase 1 MUST reject 409 BEFORE deleting ws A!
      gitRegistry.recordWorktreeRegistryEntry(wtB13.worktreePath, {
        ...regB13Orig,
        adminDir: undefined,
      });
      fs.writeFileSync(path.join(regB13Orig.adminDir, 'locked'), 'r13-phase1-lock\n', 'utf8');
      try {
        const r4e = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP101}?force=1`, { method: 'DELETE' });
        assert.equal(r4e.status, 409, 'R13-P1-01 (4e): locked stale adminDir with omitted reg.adminDir MUST reject 409 in Phase 1');
        assertWsA13Intact('4e');
      } finally {
        fs.rmSync(path.join(regB13Orig.adminDir, 'locked'), { force: true });
      }
    } finally {
      if (fs.existsSync(repoLinkBak) && !fs.existsSync(repoLinkPath)) {
        fs.renameSync(repoLinkBak, repoLinkPath);
      }
      gitRegistry.recordWorktreeRegistryEntry(wtB13.worktreePath, regB13Orig);
      fs.rmSync(regB13Orig.adminDir, { recursive: true, force: true });
      const clean101 = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdP101}?force=1`, { method: 'DELETE' });
      assert.equal(clean101.status, 200);
      fs.rmSync(contP101, { recursive: true, force: true });
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  // 5. R13-P1-02: Registry keeps strong `canonicalFpA` + original `adminDirEntity`, OMITS `adminDir`
  //    and clears `worktreeToken`, while an unowned sibling adminDir in Repo A has the same reverse
  //    `gitdir` pointer -> MUST NOT delete sibling in BOTH cases (original adminDir present AND gone)!
  for (const mode of ['orig-present', 'orig-gone']) {
    const runIdP102 = `runr13p102-${mode}`;
    const wt102 = await gitSvc.createTaskWorktree(repoA, `R13-E-${mode}`, runIdP102, 'develop');
    const wt102Name = path.basename(wt102.worktreePath);
    const realWt102 = fs.realpathSync(wt102.worktreePath);
    const reg102 = gitSvc.getWorktreeRegistryEntry(wt102.worktreePath);
    const sibAdmin102 = path.join(repoAPath, '.git', 'worktrees', `sibling-r13-${mode}`);
    fs.mkdirSync(sibAdmin102, { recursive: true });
    fs.writeFileSync(
      path.join(sibAdmin102, 'gitdir'),
      `${path.join(realWt102, '.git').replace(/\\/g, '/')}\n`,
      'utf8'
    );
    const sibKeep102 = path.join(sibAdmin102, 'keep-sibling.txt');
    fs.writeFileSync(sibKeep102, `KEEP_SIBLING_${mode}\n`, 'utf8');

    // Omit `adminDir` & clear `worktreeToken`, keeping strong `repoCommonDir` + `adminDirEntity`!
    gitRegistry.recordWorktreeRegistryEntry(wt102.worktreePath, {
      ...reg102,
      adminDir: undefined,
      worktreeToken: '',
    });
    fs.rmSync(wt102.worktreePath, { recursive: true, force: true });
    if (mode === 'orig-gone') {
      fs.rmSync(reg102.adminDir, { recursive: true, force: true });
    }
    try {
      const res102 = await storage.removeStorageWorktree(wt102Name, { metadataOnly: true });
      assert.equal(res102.removed, true, `R13-P1-02 (${mode}): cleanup should succeed safely`);
      assert.equal(fs.existsSync(reg102.adminDir), false, `R13-P1-02 (${mode}): original adminDir should be gone`);
      assert.equal(fs.existsSync(path.join(sibAdmin102, 'gitdir')), true, `R13-P1-02 (${mode}): sibling gitdir MUST stay intact`);
      assert.equal(fs.readFileSync(sibKeep102, 'utf8'), `KEEP_SIBLING_${mode}\n`, `R13-P1-02 (${mode}): sibling file MUST stay intact`);
    } finally {
      fs.rmSync(sibAdmin102, { recursive: true, force: true });
      fs.rmSync(reg102.adminDir, { recursive: true, force: true });
      gitRegistry.deleteWorktreeRegistryEntry(wt102.worktreePath);
    }
  }

  // 6. R13-P1-03: Double-empty-fp registry omitting `adminDir` + transient `getGitCommonDir()` failure
  //    on recreate MUST reject 409 (NEVER silently return and create a new worktree/branch!).
  const runIdP103 = 'runr13p103';
  const wt103 = await gitSvc.createTaskWorktree(repoA, 'R13-CD', runIdP103, 'develop');
  const reg103Orig = gitSvc.getWorktreeRegistryEntry(wt103.worktreePath);
  gitRegistry.recordWorktreeRegistryEntry(wt103.worktreePath, {
    runId: runIdP103,
    repoCommonDir: '',
    linkedNodeModules: [],
    copiedIgnoredBaseline: {},
    createdAt: nowR13,
  });
  db.createRunRecord(
    makeRunRow(repoA.id, {
      id: runIdP103,
      repo_common_dir: '',
      worktree_path: wt103.worktreePath,
      branch_name: wt103.branchName,
      status: 'waiting_review',
    })
  );
  fs.rmSync(wt103.worktreePath, { recursive: true, force: true });
  try {
    const snap103 = fs.readFileSync(regFile, 'utf8');
    const branches103Before = git(repoAPath, ['branch', '--list']);
    // 6a. Even when `getGitCommonDir` returns empty string, structural guard runs first -> 409!
    let err103a = null;
    try {
      await manager.recreateRunWorktree(runIdP103, undefined, {
        getGitCommonDirFn: async () => '',
      });
    } catch (e) {
      err103a = e;
    }
    assert.equal(err103a?.status, 409, 'R13-P1-03 (6a): empty-fp + omitted adminDir MUST reject 409 even on common-dir failure');
    assert.equal(fs.readFileSync(regFile, 'utf8'), snap103);
    assert.equal(db.getRunById(runIdP103)?.worktree_path, wt103.worktreePath);
    assert.equal(db.getRunById(runIdP103)?.status, 'waiting_review');
    assert.equal(git(repoAPath, ['branch', '--list']), branches103Before);

    // 6b. Even WITH strong fp (omitted adminDir), transient common-dir failure on active `oldReg` MUST reject 409!
    gitRegistry.recordWorktreeRegistryEntry(wt103.worktreePath, {
      ...reg103Orig,
      adminDir: undefined,
    });
    const snap103b = fs.readFileSync(regFile, 'utf8');
    let err103b = null;
    try {
      await manager.recreateRunWorktree(runIdP103, undefined, {
        getGitCommonDirFn: async () => '',
      });
    } catch (e) {
      err103b = e;
    }
    assert.equal(err103b?.status, 409, 'R13-P1-03 (6b): transient common-dir failure with active oldReg MUST reject 409');
    assert.equal(fs.readFileSync(regFile, 'utf8'), snap103b);
    assert.equal(git(repoAPath, ['branch', '--list']), branches103Before);
  } finally {
    fs.rmSync(reg103Orig.adminDir, { recursive: true, force: true });
    gitRegistry.deleteWorktreeRegistryEntry(wt103.worktreePath);
    db.deleteRunRecord(runIdP103);
  }
});

test('R14-ALL: physical DB path alias matching; omitted adminDir with missing gitdir & locked; linked-only recreate preserves runs strong fp; parent container junction blocked on DELETE; strict ENOENT blocks cleanup/recreate on I/O errors', async () => {
  const nowR14 = Date.now();
  const regFile = path.join(config.DATA_DIR, 'worktree-registry.json');
  const makeRunRow = (repoId, overrides = {}) => ({
    id: `run-r14-${Math.random().toString(36).slice(2, 8)}`,
    workitem_id: 'wi-r14',
    workitem_serial: 'R14-1',
    workitem_subject: 'Round 14 final sign-off test',
    workitem_type: 'Task',
    repo_id: repoId,
    repo_common_dir: '',
    runner: 'agy',
    model: 'gemini-4-carbon-high',
    effort: 'high',
    actual_model: 'gemini-4-carbon-high',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'completed',
    worktree_path: '',
    workspace_root_path: '',
    branch_name: 'ai/r14',
    base_branch: 'develop',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: nowR14,
    updated_at: nowR14,
    ...overrides,
  });

  const repoAPath = makeTempRepo('codeup-auto-r14-a-', true);
  const repoBPath = makeTempRepo('codeup-auto-r14-b-', true);
  const repoLinkPath = makeTempRepo('codeup-auto-r14-l-', true);
  const repoABak = `${repoAPath}-bak`;
  cleanupDirs.push(repoABak);
  const repoA = registerRepo('repo-r14-a', 'r14-a', repoAPath);
  const repoLink = registerRepo('repo-r14-l', 'r14-l', repoLinkPath);
  const rawCommonDirA = await gitSvc.getGitCommonDir(repoAPath);
  const canonicalFpA = await gitSvc.getRepoIdentityFingerprint(repoAPath);
  const canonicalFpLink = await gitSvc.getRepoIdentityFingerprint(repoLinkPath);

  // 1. P0-01: DB stores worktree_path through a junction/symlink alias pointing to WORKTREES_DIR
  //    (same physical entity, different lexical path string!), registry missing, plain user dir ->
  //    storage cleanup MUST match DB ownership via physical canonicalization and reject 409!
  const runIdAlias = 'runr14alias1';
  const aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-r14-alias-'));
  cleanupDirs.push(aliasParent);
  const worktreesJunctionAlias = path.join(aliasParent, 'wt-alias');
  fs.mkdirSync(config.WORKTREES_DIR, { recursive: true });
  fs.symlinkSync(
    config.WORKTREES_DIR,
    worktreesJunctionAlias,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  const realOrphanPath = path.join(config.WORKTREES_DIR, 'r14-alias-orphan');
  const aliasDbPath = path.join(worktreesJunctionAlias, 'r14-alias-orphan');
  fs.mkdirSync(realOrphanPath, { recursive: true });
  const keepAliasFile = path.join(realOrphanPath, 'keep-alias.txt');
  fs.writeFileSync(keepAliasFile, 'KEEP_ALIAS_PROTECTED\n', 'utf8');
  db.createRunRecord(
    makeRunRow(repoA.id, {
      id: runIdAlias,
      repo_common_dir: canonicalFpA,
      worktree_path: aliasDbPath,
      branch_name: 'ai/r14-alias',
    })
  );
  try {
    let aliasErr = null;
    try {
      await storage.removeStorageWorktree('r14-alias-orphan');
    } catch (e) {
      aliasErr = e;
    }
    assert.equal(aliasErr?.statusCode, 409, 'R14 P0-01: DB path alias MUST match physical dir and block orphan deletion with 409');
    assert.equal(fs.readFileSync(keepAliasFile, 'utf8'), 'KEEP_ALIAS_PROTECTED\n');
    assert.equal(db.getRunById(runIdAlias)?.worktree_path, aliasDbPath);
    // Multi-segment missing suffix canonicalization through junction alias
    assert.equal(
      config.normalizePathForCompare(path.join(worktreesJunctionAlias, 'missing-cont', 'missing-child')),
      config.normalizePathForCompare(path.join(config.WORKTREES_DIR, 'missing-cont', 'missing-child')),
      'R14 P0-01: multi-segment missing suffix MUST canonicalize identically across junction alias'
    );
  } finally {
    try { fs.unlinkSync(worktreesJunctionAlias); } catch {}
    fs.rmSync(realOrphanPath, { recursive: true, force: true });
    db.deleteRunRecord(runIdAlias);
  }

  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 2. P0-02: Registry keeps strong fp + `dirEntity` + `adminDirEntity`, OMITS `adminDir`;
    //    on disk the original adminDir LOST its `gitdir` file AND has `locked` ->
    //    `.git missing` orphan, `metadataOnly`, AND multi-workspace DELETE MUST ALL reject 409!
    const runIdLockNoGitdir = 'runr14lng1';
    const contLng = path.join(config.WORKTREES_DIR, 'ws-r14-lng');
    fs.mkdirSync(contLng, { recursive: true });
    gitRegistry.writeManagedContainerMarker(contLng, { runId: runIdLockNoGitdir, workitemSerial: 'R14-LNG' });
    const wtLngA = await gitSvc.createTaskWorktree(repoA, 'R14-LNG', runIdLockNoGitdir, 'develop', {
      parentContainerDir: contLng,
      childDirName: 'ws-a',
      workspaceId: 'ws-r14-lng-a',
    });
    const wtLngB = await gitSvc.createTaskWorktree(repoLink, 'R14-LNG', runIdLockNoGitdir, 'develop', {
      parentContainerDir: contLng,
      childDirName: 'ws-b',
      workspaceId: 'ws-r14-lng-b',
    });
    const keepLngA = path.join(wtLngA.worktreePath, 'keep-lng-a.ts');
    const keepLngB = path.join(wtLngB.worktreePath, 'keep-lng-b.ts');
    fs.writeFileSync(keepLngA, 'KEEP_LNG_A\n', 'utf8');
    fs.writeFileSync(keepLngB, 'KEEP_LNG_B\n', 'utf8');
    const regLngBOrig = gitSvc.getWorktreeRegistryEntry(wtLngB.worktreePath);
    // Omit `adminDir` while keeping strong fp + dirEntity + adminDirEntity!
    gitRegistry.recordWorktreeRegistryEntry(wtLngB.worktreePath, {
      ...regLngBOrig,
      adminDir: undefined,
    });
    // Simulate prior half-delete: remove `wtLngB/.git` AND `adminDir/gitdir`, while `adminDir/locked` exists!
    fs.unlinkSync(path.join(wtLngB.worktreePath, '.git'));
    fs.unlinkSync(path.join(regLngBOrig.adminDir, 'gitdir'));
    fs.writeFileSync(path.join(regLngBOrig.adminDir, 'locked'), 'r14-p002-lock\n', 'utf8');
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdLockNoGitdir,
        repo_common_dir: canonicalFpA,
        worktree_path: wtLngA.worktreePath,
        workspace_root_path: contLng,
        branch_name: wtLngA.branchName,
      }),
      [
        {
          id: 'ws-r14-lng-a',
          run_id: runIdLockNoGitdir,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: wtLngA.worktreePath,
          branch_name: wtLngA.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: canonicalFpA,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR14,
        },
        {
          id: 'ws-r14-lng-b',
          run_id: runIdLockNoGitdir,
          repo_id: repoLink.id,
          repo_name: repoLink.name,
          role: 'linked',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoLink.local_path,
          worktree_path: wtLngB.worktreePath,
          branch_name: wtLngB.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: canonicalFpLink,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 1,
          created_at: nowR14,
        },
      ]
    );
    const wtLngBAside = `${wtLngB.worktreePath}-aside`;
    cleanupDirs.push(wtLngBAside);
    try {
      const snapLng = fs.readFileSync(regFile, 'utf8');
      // 2a. `.git missing` orphan cleanup on ws-b MUST see locked adminDir via `adminDirEntity` and reject 409!
      let errLngOrph = null;
      try {
        await storage.removeStorageWorktree('ws-r14-lng/ws-b');
      } catch (e) {
        errLngOrph = e;
      }
      assert.equal(errLngOrph?.statusCode, 409, 'R14 P0-02 (2a): .git missing orphan MUST catch locked entity-matched adminDir lacking gitdir');
      assert.equal(fs.readFileSync(keepLngB, 'utf8'), 'KEEP_LNG_B\n');
      assert.equal(fs.readFileSync(regFile, 'utf8'), snapLng);

      // 2b. Move ws-b aside -> BOTH metadataOnly AND multi-workspace DELETE MUST reject 409 (keeping ws-a intact!)
      fs.renameSync(wtLngB.worktreePath, wtLngBAside);
      let errLngMeta = null;
      try {
        await storage.removeStorageWorktree('ws-r14-lng/ws-b', { metadataOnly: true });
      } catch (e) {
        errLngMeta = e;
      }
      assert.equal(errLngMeta?.statusCode, 409, 'R14 P0-02 (2b): metadataOnly MUST catch locked entity-matched adminDir lacking gitdir');
      assert.equal(fs.readFileSync(regFile, 'utf8'), snapLng);

      const delLng = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdLockNoGitdir}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(delLng.status, 409, 'R14 P0-02 (2c): DELETE Phase 1 MUST catch locked entity-matched adminDir lacking gitdir BEFORE deleting ws A');
      assert.equal(fs.readFileSync(keepLngA, 'utf8'), 'KEEP_LNG_A\n');
      assert.equal(fs.readFileSync(regFile, 'utf8'), snapLng);

      // 2d. R14-2 P0-01: Truncated EMPTY `gitdir` file AND directory (non-file/unreadable) `gitdir`
      //     inside the entity-matched locked adminDir MUST ALSO fail closed across orphan, metadataOnly, and DELETE!
      fs.renameSync(wtLngBAside, wtLngB.worktreePath);
      for (const corruptKind of ['empty-file', 'dir-entry']) {
        const gitdirPath = path.join(regLngBOrig.adminDir, 'gitdir');
        fs.rmSync(gitdirPath, { recursive: true, force: true });
        if (corruptKind === 'empty-file') {
          fs.writeFileSync(gitdirPath, '', 'utf8');
        } else {
          fs.mkdirSync(gitdirPath, { recursive: true });
        }
        let errCorruptOrph = null;
        try {
          await storage.removeStorageWorktree('ws-r14-lng/ws-b');
        } catch (e) {
          errCorruptOrph = e;
        }
        assert.equal(errCorruptOrph?.statusCode, 409, `R14-2 P0-01 (${corruptKind}): orphan MUST reject 409 when entity-matched adminDir has corrupt gitdir`);
        assert.equal(fs.readFileSync(keepLngB, 'utf8'), 'KEEP_LNG_B\n');
        assert.equal(fs.readFileSync(regFile, 'utf8'), snapLng);

        fs.renameSync(wtLngB.worktreePath, wtLngBAside);
        let errCorruptMeta = null;
        try {
          await storage.removeStorageWorktree('ws-r14-lng/ws-b', { metadataOnly: true });
        } catch (e) {
          errCorruptMeta = e;
        }
        assert.equal(errCorruptMeta?.statusCode, 409, `R14-2 P0-01 (${corruptKind}): metadataOnly MUST reject 409`);
        const delCorrupt = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdLockNoGitdir}?force=1`, {
          method: 'DELETE',
        });
        assert.equal(delCorrupt.status, 409, `R14-2 P0-01 (${corruptKind}): DELETE Phase 1 MUST reject 409 BEFORE deleting ws A`);
        assert.equal(fs.readFileSync(keepLngA, 'utf8'), 'KEEP_LNG_A\n');
        assert.equal(fs.readFileSync(regFile, 'utf8'), snapLng);
        fs.renameSync(wtLngBAside, wtLngB.worktreePath);
      }
    } finally {
      if (fs.existsSync(wtLngBAside)) fs.rmSync(wtLngBAside, { recursive: true, force: true });
      if (fs.existsSync(wtLngB.worktreePath)) fs.rmSync(wtLngB.worktreePath, { recursive: true, force: true });
      fs.rmSync(regLngBOrig.adminDir, { recursive: true, force: true });
      gitRegistry.recordWorktreeRegistryEntry(wtLngB.worktreePath, regLngBOrig);
      const cleanLng = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdLockNoGitdir}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(cleanLng.status, 200);
      fs.rmSync(contLng, { recursive: true, force: true });
    }

    // 3. P1-01: Primary workspace holds weak path-only `rawCommonDirA`, `runs.repo_common_dir` holds
    //    strong `canonicalFpA`; recreating ONLY the linked workspace MUST NOT downgrade `runs.repo_common_dir`!
    //    Swapping Repo A -> Repo B afterwards MUST STILL block primary recreate with 409!
    const runIdLinkRec = 'runr14linkrec1';
    const contLR = path.join(config.WORKTREES_DIR, 'ws-r14-lr');
    fs.mkdirSync(contLR, { recursive: true });
    gitRegistry.writeManagedContainerMarker(contLR, { runId: runIdLinkRec, workitemSerial: 'R14-LR' });
    const wtLRA = await gitSvc.createTaskWorktree(repoA, 'R14-LR', runIdLinkRec, 'develop', {
      parentContainerDir: contLR,
      childDirName: 'ws-a',
      workspaceId: 'ws-r14-lr-a',
    });
    const wtLRB = await gitSvc.createTaskWorktree(repoLink, 'R14-LR', runIdLinkRec, 'develop', {
      parentContainerDir: contLR,
      childDirName: 'ws-b',
      workspaceId: 'ws-r14-lr-b',
    });
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdLinkRec,
        repo_common_dir: canonicalFpA, // STRONG fp on runs mirror!
        worktree_path: wtLRA.worktreePath,
        workspace_root_path: contLR,
        branch_name: wtLRA.branchName,
      }),
      [
        {
          id: 'ws-r14-lr-a',
          run_id: runIdLinkRec,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: wtLRA.worktreePath,
          branch_name: wtLRA.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: rawCommonDirA, // WEAK path-only fp on primary ws!
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR14,
        },
        {
          id: 'ws-r14-lr-b',
          run_id: runIdLinkRec,
          repo_id: repoLink.id,
          repo_name: repoLink.name,
          role: 'linked',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoLink.local_path,
          worktree_path: wtLRB.worktreePath,
          branch_name: wtLRB.branchName,
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: canonicalFpLink,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 1,
          created_at: nowR14,
        },
      ]
    );
    try {
      // Remove linked ws-b & recreate ONLY linked ws-b!
      await gitSvc.cleanupWorktree(repoLinkPath, wtLRB.worktreePath, wtLRB.branchName, false, {
        force: true,
        expectedRunId: runIdLinkRec,
      });
      await manager.recreateRunWorktree(runIdLinkRec, 'ws-r14-lr-b');
      assert.equal(
        db.getRunById(runIdLinkRec)?.repo_common_dir,
        canonicalFpA,
        'R14 P1-01: linked-only recreate MUST NOT downgrade runs.repo_common_dir to weak primary fp!'
      );
      // Now remove primary ws-a, swap Repo A -> Repo B, and verify recreating primary STILL rejects 409!
      await gitSvc.cleanupWorktree(repoAPath, wtLRA.worktreePath, wtLRA.branchName, false, {
        force: true,
        expectedRunId: runIdLinkRec,
      });
      renameSyncRetry(repoAPath, repoABak);
      renameSyncRetry(repoBPath, repoAPath);
      try {
        let errRecA = null;
        try {
          await manager.recreateRunWorktree(runIdLinkRec, 'ws-r14-lr-a');
        } catch (e) {
          errRecA = e;
        }
        assert.equal(errRecA?.status, 409, 'R14 P1-01: primary recreate after linked-only recreate MUST STILL reject swapped Repo B');
      } finally {
        renameSyncRetry(repoAPath, repoBPath);
        renameSyncRetry(repoABak, repoAPath);
      }
    } finally {
      const delLR = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdLinkRec}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(delLR.status, 200);
      fs.rmSync(contLR, { recursive: true, force: true });
    }

    // 4. P1-02: Parent `ws-*` container replaced by an external junction containing an ordinary
    //    child directory `ws-b` -> DELETE MUST reject 409 BEFORE dropping ws-b into directPaths
    //    and preserve DB run record + external target!
    const runIdParJunc = 'runr14pjunc1';
    const contPJ = path.join(config.WORKTREES_DIR, 'ws-r14-pj');
    const extPJTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-r14-pj-ext-'));
    cleanupDirs.push(extPJTarget);
    const extChildDir = path.join(extPJTarget, 'ws-b');
    fs.mkdirSync(extChildDir, { recursive: true });
    fs.writeFileSync(path.join(extChildDir, 'keep-ext-child.txt'), 'KEEP_EXT_CHILD_R14\n', 'utf8');
    fs.symlinkSync(extPJTarget, contPJ, process.platform === 'win32' ? 'junction' : 'dir');
    const escapedChildPath = path.join(contPJ, 'ws-b');
    db.createRunWithWorkspaces(
      makeRunRow(repoA.id, {
        id: runIdParJunc,
        repo_common_dir: canonicalFpA,
        worktree_path: escapedChildPath,
        workspace_root_path: contPJ,
        branch_name: 'ai/r14-pj',
      }),
      [
        {
          id: 'ws-r14-pj-b',
          run_id: runIdParJunc,
          repo_id: repoA.id,
          repo_name: repoA.name,
          role: 'primary',
          access: 'write',
          workspace_mode: 'worktree',
          source_path: repoA.local_path,
          worktree_path: escapedChildPath,
          branch_name: 'ai/r14-pj',
          base_branch: 'develop',
          is_git: true,
          repo_common_dir: canonicalFpA,
          mr_url: '',
          delivery_status: 'pending',
          delivered_head_oid: '',
          sort_order: 0,
          created_at: nowR14,
        },
      ]
    );
    try {
      const delPJ = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdParJunc}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(delPJ.status, 409, 'R14 P1-02: parent ws-* junction escaping WORKTREES_DIR MUST reject DELETE with 409');
      assert.ok(db.getRunById(runIdParJunc), 'DB run record MUST be preserved');
      assert.equal(fs.readFileSync(path.join(extChildDir, 'keep-ext-child.txt'), 'utf8'), 'KEEP_EXT_CHILD_R14\n');

      // 4b. R14-2 P1-01: Dangling parent `ws-*` junction (target removed so `fs.existsSync(contPJ) === false`!)
      //     MUST STILL be detected via non-following `lstatSync` and reject DELETE with 409!
      fs.rmSync(extPJTarget, { recursive: true, force: true });
      assert.equal(fs.existsSync(contPJ), false, 'precondition: dangling parent junction has existsSync === false');
      const delDanglingPJ = await fetch(`http://127.0.0.1:${port}/api/runs/${runIdParJunc}?force=1`, {
        method: 'DELETE',
      });
      assert.equal(delDanglingPJ.status, 409, 'R14-2 P1-01: dangling parent ws-* junction MUST reject DELETE with 409');
      assert.ok(db.getRunById(runIdParJunc), 'DB run record MUST be preserved on dangling parent junction');
    } finally {
      try { fs.unlinkSync(contPJ); } catch {}
      db.deleteRunRecord(runIdParJunc);
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  // 5. P1-03: Non-ENOENT probe error (`'error'` simulating EACCES/EIO) on a live worktree path MUST
  //    NEVER enter missing-dir metadata cleanup across cleanupWorktree, tryBatchCleanupWorktree,
  //    recreateRunWorktree, and removeTargetedStaleAdminDirsForWorktreePath!
  const runIdIoErr = 'runr14ioerr1';
  const wtIo = await gitSvc.createTaskWorktree(repoA, 'R14-IO', runIdIoErr, 'develop');
  const regIo = gitSvc.getWorktreeRegistryEntry(wtIo.worktreePath);
  db.createRunRecord(
    makeRunRow(repoA.id, {
      id: runIdIoErr,
      repo_common_dir: canonicalFpA,
      worktree_path: wtIo.worktreePath,
      branch_name: wtIo.branchName,
    })
  );
  let ioProbeCalls = 0;
  gitSvc.setWorktreePathProbeHookForTests((p) => {
    if (config.normalizePathForCompare(p) === config.normalizePathForCompare(wtIo.worktreePath)) {
      ioProbeCalls += 1;
      return 'error';
    }
    return null;
  });
  try {
    const snapIo = fs.readFileSync(regFile, 'utf8');
    const cwIo = await gitSvc.cleanupWorktree(repoAPath, wtIo.worktreePath, wtIo.branchName, false, {
      force: true,
      expectedRunId: runIdIoErr,
    });
    assert.equal(cwIo.removed, false, 'R14 P1-03: cleanupWorktree MUST fail closed on non-ENOENT probe error');
    assert.equal(cwIo.reason, 'not_linked_worktree');
    assert.equal(fs.existsSync(regIo.adminDir), true, 'adminDir MUST remain intact');

    const batchIo = await storage.tryBatchCleanupWorktree({
      worktreePath: wtIo.worktreePath,
      runId: runIdIoErr,
    });
    assert.equal(batchIo.removed, false, 'R14 P1-03: tryBatchCleanupWorktree MUST fail closed on non-ENOENT probe error');
    assert.equal(batchIo.reason, 'protected_path');
    assert.equal(fs.existsSync(regIo.adminDir), true);

    const probeBeforeRec = ioProbeCalls;
    let recIoErr = null;
    try {
      await manager.recreateRunWorktree(runIdIoErr);
    } catch (e) {
      recIoErr = e;
    }
    assert.equal(recIoErr?.status, 409, 'R14 P1-03: recreateRunWorktree MUST reject 409 on non-ENOENT probe error');
    assert.ok(ioProbeCalls > probeBeforeRec, 'R14 P1-03: recreateRunWorktree MUST invoke probeWorktreePathState');
    assert.match(recIoErr?.message || '', /状态异常或暂时不可访问/, 'R14 P1-03: MUST hit exact probe error guard (not existsSync)');
    assert.equal(fs.existsSync(regIo.adminDir), true);

    const metaIo = await gitSvc.removeTargetedStaleAdminDirsForWorktreePath(
      wtIo.worktreePath,
      rawCommonDirA,
      { preferredAdminDir: regIo.adminDir, expectedOwnerToken: regIo.worktreeToken }
    );
    assert.equal(metaIo.failed, true, 'R14 P1-03: removeTargetedStaleAdminDirsForWorktreePath MUST fail closed on non-ENOENT probe error');
    assert.equal(metaIo.removed, 0);
    assert.equal(fs.existsSync(regIo.adminDir), true);
    assert.equal(fs.readFileSync(regFile, 'utf8'), snapIo);

    // 5b. R14-2 P1-02: Mid-recovery `enoent -> exists_dir` transition (omitted adminDir + strong fp)
    //     MUST abort recovery and preserve registry & DB binding across cleanupWorktree, metadataOnly, and recreate!
    gitRegistry.recordWorktreeRegistryEntry(wtIo.worktreePath, {
      ...regIo,
      adminDir: undefined,
    });
    const snapReappear = fs.readFileSync(regFile, 'utf8');
    // Test 1: cleanupWorktree sees enoent on 1st & 2nd probe, then exists_dir during stale removal / pre-delete recheck
    let reappearSeq = 0;
    gitSvc.setWorktreePathProbeHookForTests((p) => {
      if (config.normalizePathForCompare(p) === config.normalizePathForCompare(wtIo.worktreePath)) {
        reappearSeq += 1;
        return reappearSeq <= 2 ? 'enoent' : 'exists_dir';
      }
      return null;
    });
    const cwReappear = await gitSvc.cleanupWorktree(repoAPath, wtIo.worktreePath, wtIo.branchName, false, {
      force: true,
      expectedRunId: runIdIoErr,
    });
    assert.equal(cwReappear.removed, false, 'R14-2 P1-02: cleanupWorktree MUST abort when dir reappears mid-recovery');
    assert.equal(fs.readFileSync(regFile, 'utf8'), snapReappear);

    // Test 2: recreateRunWorktree sees enoent at outer check, then exists_dir inside ensureStaleWorktreeMetadataCleanedBeforeRecreate!
    let recReappearSeq = 0;
    gitSvc.setWorktreePathProbeHookForTests((p) => {
      if (config.normalizePathForCompare(p) === config.normalizePathForCompare(wtIo.worktreePath)) {
        recReappearSeq += 1;
        return recReappearSeq === 1 ? 'enoent' : 'exists_dir';
      }
      return null;
    });
    let recReappearErr = null;
    try {
      await manager.recreateRunWorktree(runIdIoErr);
    } catch (e) {
      recReappearErr = e;
    }
    assert.equal(recReappearErr?.status, 409, 'R14-2 P1-02: recreateRunWorktree MUST reject 409 when dir reappears mid-recovery');
    assert.match(recReappearErr?.message || '', /重新出现/);
    assert.equal(fs.readFileSync(regFile, 'utf8'), snapReappear);
    assert.equal(db.getRunById(runIdIoErr)?.worktree_path, wtIo.worktreePath);

    // Test 2b: recreateRunWorktree sees enoent at outer check (1), helper entry (2), AND
    // removeTargetedStaleAdminDirsForWorktreePath (3), then exists_dir ONLY AFTER final async
    // `getRepoIdentityFingerprint()` completes (probe 4) -> MUST STILL abort 409 before DB/registry mutation!
    const branchesBeforeRecLate = git(repoAPath, [
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads',
    ]);
    let recLateSeq = 0;
    gitSvc.setWorktreePathProbeHookForTests((p) => {
      if (config.normalizePathForCompare(p) === config.normalizePathForCompare(wtIo.worktreePath)) {
        recLateSeq += 1;
        return recLateSeq <= 3 ? 'enoent' : 'exists_dir';
      }
      return null;
    });
    // Temporarily move original adminDir OUTSIDE `.git/worktrees/` so probe #3 finds 0 matches &
    // reaches final async `getRepoIdentityFingerprint()` + probe #4 right before DB/registry mutation!
    const ioAdminAside = path.join(os.tmpdir(), `codeup-auto-r14-ioadm-aside-${Date.now()}`);
    cleanupDirs.push(ioAdminAside);
    fs.renameSync(regIo.adminDir, ioAdminAside);
    try {
      let recLateErr = null;
      try {
        await manager.recreateRunWorktree(runIdIoErr);
      } catch (e) {
        recLateErr = e;
      }
      assert.equal(recLateSeq, 4, 'R14-2 P1-02 (2b): MUST reach 4th probe right after final async getRepoIdentityFingerprint');
      assert.equal(recLateErr?.status, 409, 'R14-2 P1-02 (2b): late post-fingerprint reappearance MUST reject 409');
      assert.match(recLateErr?.message || '', /重建前复验中重新出现/);
      assert.equal(fs.readFileSync(regFile, 'utf8'), snapReappear);
      assert.equal(db.getRunById(runIdIoErr)?.worktree_path, wtIo.worktreePath);
      assert.equal(
        git(repoAPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
        branchesBeforeRecLate
      );
    } finally {
      fs.renameSync(ioAdminAside, regIo.adminDir);
    }

    // Test 3: metadataOnly when directory vanishes initially (`fs.renameSync`) then reappears (`exists_dir` via probe hook!)
    const wtIoAside = `${wtIo.worktreePath}-aside`;
    cleanupDirs.push(wtIoAside);
    fs.renameSync(wtIo.worktreePath, wtIoAside);
    try {
      gitSvc.setWorktreePathProbeHookForTests((p) =>
        config.normalizePathForCompare(p) === config.normalizePathForCompare(wtIo.worktreePath)
          ? 'exists_dir'
          : null
      );
      let metaReappearErr = null;
      try {
        await storage.removeStorageWorktree(path.basename(wtIo.worktreePath), { metadataOnly: true });
      } catch (e) {
        metaReappearErr = e;
      }
      assert.equal(metaReappearErr?.statusCode, 409, 'R14-2 P1-02: metadataOnly MUST reject 409 when dir reappears mid-recovery');
      assert.equal(fs.readFileSync(regFile, 'utf8'), snapReappear);
    } finally {
      gitSvc.setWorktreePathProbeHookForTests(null);
      fs.renameSync(wtIoAside, wtIo.worktreePath);
    }
    gitRegistry.recordWorktreeRegistryEntry(wtIo.worktreePath, regIo);
  } finally {
    gitSvc.setWorktreePathProbeHookForTests(null);
    await gitSvc.cleanupWorktree(repoAPath, wtIo.worktreePath, wtIo.branchName, false, {
      force: true,
      expectedRunId: runIdIoErr,
    });
    db.deleteRunRecord(runIdIoErr);
  }
});
