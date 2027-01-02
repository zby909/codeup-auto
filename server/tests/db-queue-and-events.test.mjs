import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-db-test-'));
delete process.env.CODEUP_DATA_DIR;
process.env.CODEUP_DB_PATH = path.join(tmpDir, 'test-workbench.db');

const config = await import('../dist/config.js');
const db = await import('../dist/db/index.js');
const contextSync = await import('../dist/runners/context-sync.js');
const queueStore = await import('../dist/runners/queue-store.js');
const { abortAndWaitRun, recreateRunWorktree, runQueuedFollowupNow, subscribeRunStream } = await import('../dist/runners/manager.js');
const gitService = await import('../dist/git/service.js');
const uploads = await import('../dist/routes/uploads.js');
const crossReview = await import('../dist/runners/cross-review.js');
const runtimeState = await import('../dist/runners/runtime-state.js');

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Windows SQLite file handle may linger until process exit; ignore
  }
});

function makeRun(id) {
  const now = Date.now();
  return db.createRunRecord({
    id,
    workitem_id: `wi-${id}`,
    workitem_serial: `TEST-${id}`,
    workitem_subject: `Subject ${id}`,
    workitem_type: '需求',
    repo_id: 'repo-1',
    runner: 'agy',
    model: 'gpt-5',
    effort: 'high',
    actual_model: 'gpt-5',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: `ai/${id}`,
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
}

test('SQLite followup queue supports enqueue, prepend, pop, remove, clear, and deleteRun cascade', () => {
  makeRun('qrun1');

  db.enqueueRunFollowupItem('qrun1', {
    id: 'q-1',
    message: 'first',
    mode: 'execute',
    createdAt: 1000,
  });
  db.enqueueRunFollowupItem('qrun1', {
    id: 'q-2',
    message: 'second',
    mode: 'plan',
    userImageFiles: ['a.png'],
    createdAt: 2000,
  });
  db.prependRunFollowupItem('qrun1', {
    id: 'q-0',
    message: 'urgent-front',
    mode: 'execute',
    createdAt: 3000,
  });

  const ordered = db.listRunFollowupQueue('qrun1');
  assert.deepEqual(
    ordered.map((x) => x.id),
    ['q-0', 'q-1', 'q-2']
  );

  const popped = db.popNextRunFollowupItem('qrun1');
  assert.equal(popped?.id, 'q-0');
  assert.equal(popped?.message, 'urgent-front');

  const removed = db.removeRunFollowupItem('qrun1', 'q-2');
  assert.equal(removed.removed?.id, 'q-2');
  assert.deepEqual(removed.removed?.userImageFiles, ['a.png']);
  assert.deepEqual(
    removed.queue.map((x) => x.id),
    ['q-1']
  );

  // Cascade delete when run is deleted
  db.deleteRunRecord('qrun1');
  assert.equal(db.listRunFollowupQueue('qrun1').length, 0);
});

test('a dispatch hides only the selected ID from snapshots and updates until delivery is confirmed', async (t) => {
  const runId = 'queue-delivery';
  makeRun(runId);
  const first = { id: 'delivery-1', message: 'same text', createdAt: 1 };
  const next = { id: 'delivery-2', message: 'same text', createdAt: 2 };
  queueStore.enqueueQueuedFollowup(runId, first);
  const updates = [];
  t.after(subscribeRunStream(runId, {
    write(data) {
      updates.push(JSON.parse(data.split('data: ')[1]).queue);
    },
  }));

  const finish = queueStore.reserveQueuedFollowup(runId, first.id);
  assert.deepEqual(updates.at(-1), []);
  assert.deepEqual(queueStore.getRunQueue(runId), []);
  assert.equal(db.hasStoredRunFollowups(runId), true);
  await assert.rejects(runQueuedFollowupNow(runId, first.id), { status: 409 });
  assert.deepEqual(queueStore.enqueueQueuedFollowup(runId, next), [next]);
  assert.deepEqual(updates.at(-1), [next]);
  assert.equal(queueStore.removeQueuedFollowup(runId, first.id).removed, null);
  queueStore.clearRunQueue(runId);
  assert.equal(db.hasStoredRunFollowups(runId), true);

  finish('delivered');
  finish('retry'); // the background turn finishes after the launch callback
  assert.equal(db.hasStoredRunFollowups(runId), false);
  assert.deepEqual(updates.at(-1), []);
});

test('an unsuccessful queued launch restores its original position and attachments for retry', async () => {
  const runId = 'queue-retry';
  makeRun(runId);
  const first = { id: 'retry-1', message: 'first', createdAt: 1 };
  const selected = { id: 'retry-2', message: 'second', createdAt: 2, userAttachmentFiles: ['notes.md'] };
  const last = { id: 'retry-3', message: 'third', createdAt: 3 };
  for (const item of [first, selected, last]) queueStore.enqueueQueuedFollowup(runId, item);

  // This run has no worktree, so the real run-now path fails before launching a CLI.
  await assert.rejects(runQueuedFollowupNow(runId, selected.id), /没有可用的工作目录/);
  assert.deepEqual(queueStore.getRunQueue(runId), [first, selected, last]);

  const failedLaunch = queueStore.reserveQueuedFollowup(runId, selected.id);
  assert.deepEqual(queueStore.getRunQueue(runId), [first, last]);
  failedLaunch('retry');
  assert.deepEqual(queueStore.getRunQueue(runId), [first, selected, last]);
  const retry = queueStore.reserveQueuedFollowup(runId, selected.id);
  failedLaunch('retry');
  assert.deepEqual(queueStore.getRunQueue(runId), [first, last]);
  retry('delivered');
  assert.deepEqual(queueStore.getRunQueue(runId), [first, last]);
});

test('manual pre-spawn abort discards queued follow-up and deleteRunRecord clears dispatching temp rows', async () => {
  const workDir = fs.mkdtempSync(path.join(tmpDir, 'abort-wt-'));
  execFileSync('git', ['init'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['checkout', '-B', 'ai/test-abort'], { cwd: workDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(workDir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workDir, stdio: 'ignore' });

  const runId = 'queue-manual-abort';
  makeRun(runId);
  db.updateRunRecord(runId, {
    worktree_path: workDir,
    branch_name: 'ai/test-abort',
    base_branch: 'ai/test-abort',
    mode: 'plan',
    session_id: '',
  });

  const item = { id: 'abort-item-1', message: 'cancel me before spawn', mode: 'plan', createdAt: 1 };
  queueStore.enqueueQueuedFollowup(runId, item);

  // Start immediate dispatch (needsHandoff async worktree diff runs before CLI spawn), then abort immediately.
  const started = await runQueuedFollowupNow(runId, item.id);
  assert.equal(started.run.status, 'running');
  const abortRes = await abortAndWaitRun(runId, 5_000);
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.exited, true);

  // Give turn.finally microtask a tick to settle queue dispatch.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(db.getRunById(runId)?.status, 'aborted');
  assert.deepEqual(queueStore.getRunQueue(runId), []);
  assert.equal(db.hasStoredRunFollowups(runId), false);

  // deleteRunRecord must also clear any reserved IDs from dispatching_followups temp table
  const delRunId = 'queue-delete-cleanup';
  makeRun(delRunId);
  const sharedId = 'reusable-dispatch-id';
  queueStore.enqueueQueuedFollowup(delRunId, { id: sharedId, message: 'temp', createdAt: 1 });
  queueStore.reserveQueuedFollowup(delRunId, sharedId);
  db.deleteRunRecord(delRunId);

  const nextRunId = 'queue-after-delete';
  makeRun(nextRunId);
  queueStore.enqueueQueuedFollowup(nextRunId, { id: sharedId, message: 'reused', createdAt: 2 });
  assert.equal(queueStore.getRunQueue(nextRunId).length, 1);
  const finish = queueStore.reserveQueuedFollowup(nextRunId, sharedId);
  finish('delivered');
  assert.equal(db.hasStoredRunFollowups(nextRunId), false);
});

test('listRunEventsWindow keeps all key conversation/cross-review events and paginates older chunks losslessly', () => {
  makeRun('evrun1');

  const totalToCreate = 650;
  for (let i = 1; i <= totalToCreate; i++) {
    let kind = 'tool_call';
    let meta = '{}';
    if (i === 1 || i === 200 || i === 450) {
      kind = 'user';
    } else if (i === 10 || i === 220 || i === 480) {
      kind = 'message';
    } else if (i === 150) {
      kind = 'system';
      meta = JSON.stringify({ isCrossDialogue: true, isCrossBanner: true });
    } else if (i === totalToCreate) {
      kind = 'done';
    }
    db.appendRunEvent({
      run_id: 'evrun1',
      kind,
      title: `ev-${i}`,
      content: `content-${i}`,
      meta,
      created_at: 1000 + i,
    });
  }

  // Initial window (limit 100): must contain tail 551..650 PLUS earlier key events (1, 10, 150, 200, 220, 450, 480)
  const initial = db.listRunEventsWindow('evrun1', { limit: 100 });
  assert.equal(db.countRunUserEvents('evrun1'), 3);
  assert.deepEqual(Array.from(db.recentRunMessages('evrun1', true), (ev) => ev.content),
    ['content-450', 'content-200', 'content-1']);
  assert.deepEqual(Array.from(db.recentRunMessages('evrun1'), (ev) => ev.content),
    ['content-480', 'content-450', 'content-220', 'content-200', 'content-10', 'content-1']);
  assert.equal(initial.meta.total, totalToCreate);
  assert.equal(initial.meta.hasMore, true);
  assert.equal(initial.meta.windowStartSeq, 551);
  assert.equal(initial.meta.omittedCount, totalToCreate - initial.events.length);

  const initialSeqs = new Set(initial.events.map((e) => e.seq));
  for (const keySeq of [1, 10, 150, 200, 220, 450, 480, 551, 650]) {
    assert.ok(initialSeqs.has(keySeq), `initial window must retain key seq ${keySeq}`);
  }

  // Paginate backwards until exhausted
  const collected = new Map(initial.events.map((e) => [e.seq, e]));
  let cursor = initial.meta.windowStartSeq;
  let guard = 0;
  let hasMore = initial.meta.hasMore;
  while (hasMore && guard < 20) {
    guard++;
    const page = db.listRunEventsWindow('evrun1', { beforeSeq: cursor, limit: 150 });
    assert.ok(page.meta.windowStartSeq < cursor, 'cursor must strictly decrease');
    for (const ev of page.events) collected.set(ev.seq, ev);
    cursor = page.meta.windowStartSeq;
    hasMore = page.meta.hasMore;
  }

  assert.equal(hasMore, false);
  assert.equal(collected.size, totalToCreate, 'merging all pages must recover 100% of events');

  // Verify `all: true` shortcut from initial cursor
  const expandedAll = db.listRunEventsWindow('evrun1', {
    beforeSeq: initial.meta.windowStartSeq,
    all: true,
  });
  assert.equal(expandedAll.meta.hasMore, false);
  assert.equal(expandedAll.meta.omittedCount, 0);
  assert.equal(expandedAll.events.length, 550);
  assert.equal(expandedAll.meta.loaded, expandedAll.events.length);

  // Edge case: beforeSeq === 1 should return empty list with hasMore=false
  const atBeginning = db.listRunEventsWindow('evrun1', { beforeSeq: 1, limit: 100 });
  assert.equal(atBeginning.events.length, 0);
  assert.equal(atBeginning.meta.hasMore, false);
  assert.equal(atBeginning.meta.omittedCount, 0);

  // DB stats + VACUUM smoke test
  const stats = db.getDbStats();
  assert.ok(stats.runCount >= 1);
  assert.ok(stats.eventCount >= totalToCreate);
  db.vacuumDatabase();
});

test('extractPiSessionRunId accurately extracts runId from multi-hyphen Pi session filenames', () => {
  assert.equal(
    contextSync.extractPiSessionRunId('codeup-2972a7c1c50549f4-t3-1730000000.jsonl'),
    '2972a7c1c50549f4'
  );
  assert.equal(
    contextSync.extractPiSessionRunId('codeup-run_abc-123-t12-deadbeef.jsonl'),
    'run_abc-123'
  );
  assert.equal(contextSync.extractPiSessionRunId('codeup-simpleid.jsonl'), 'simpleid');
  assert.equal(contextSync.extractPiSessionRunId('unrelated-session.jsonl'), null);
});

test('deleting Pi sessions preserves another run sharing the same ID prefix and non-jsonl/dir entries', (t) => {
  const current = path.join(config.PI_SESSIONS_DIR, '2026_codeup-run-t1-abc.jsonl');
  const other = path.join(config.PI_SESSIONS_DIR, 'codeup-run-other-t1-abc.jsonl');
  const backupFile = path.join(config.PI_SESSIONS_DIR, 'backup-codeup-run-t1.jsonl.bak');
  const prefixNotes = path.join(config.PI_SESSIONS_DIR, 'notes-codeup-run-t1.jsonl');
  const fakeDir = path.join(config.PI_SESSIONS_DIR, 'codeup-run-t1-dir.jsonl');
  t.after(() => {
    for (const p of [current, other, backupFile, prefixNotes, fakeDir]) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  });
  fs.writeFileSync(current, '');
  fs.writeFileSync(other, '');
  fs.writeFileSync(backupFile, '');
  fs.writeFileSync(prefixNotes, '');
  fs.mkdirSync(fakeDir, { recursive: true });
  contextSync.cleanupRunDiskAssets('run');
  assert.equal(fs.existsSync(current), false);
  assert.equal(fs.existsSync(other), true);
  assert.equal(fs.existsSync(backupFile), true, 'non-.jsonl backup file MUST be preserved');
  assert.equal(fs.existsSync(prefixNotes), true, 'unanchored filename MUST be preserved');
  assert.equal(fs.existsSync(fakeDir), true, 'directory matching runId MUST NEVER be recursively deleted');
});

test('listUserEventMetaStrings returns only user event metas containing userImageFiles', () => {
  makeRun('imgrun1');
  db.appendRunEvent({
    run_id: 'imgrun1',
    kind: 'user',
    title: '追问带图',
    content: '看截图',
    meta: JSON.stringify({ userImageFiles: ['abc123.png', 'def456.jpg'] }),
    created_at: Date.now(),
  });
  db.appendRunEvent({
    run_id: 'imgrun1',
    kind: 'user',
    title: '纯文本追问',
    content: '无图',
    meta: '{}',
    created_at: Date.now() + 1,
  });
  db.appendRunEvent({
    run_id: 'imgrun1',
    kind: 'system',
    title: '系统事件',
    content: 'ignored',
    meta: JSON.stringify({ userImageFiles: ['should-ignore.png'] }),
    created_at: Date.now() + 2,
  });

  const metas = db.listUserEventMetaStrings();
  assert.equal(metas.length, 1);
  assert.deepEqual(JSON.parse(metas[0]).userImageFiles, ['abc123.png', 'def456.jpg']);

  db.deleteRunRecord('imgrun1');
  assert.equal(db.listUserEventMetaStrings().length, 0);
});

test('listRunEventsAfter paginates delta events strictly after cursor seq', () => {
  makeRun('deltarun1');
  for (let i = 1; i <= 12; i++) {
    db.appendRunEvent({
      run_id: 'deltarun1',
      kind: 'tool_call',
      title: `step-${i}`,
      content: `body-${i}`,
      meta: '{}',
      created_at: 2000 + i,
    });
  }

  const page1 = db.listRunEventsAfter('deltarun1', 3, 4);
  assert.equal(page1.total, 12);
  assert.equal(page1.hasMore, true);
  assert.deepEqual(
    page1.events.map((e) => e.seq),
    [4, 5, 6, 7]
  );

  const page2 = db.listRunEventsAfter('deltarun1', 7, 10);
  assert.equal(page2.total, 12);
  assert.equal(page2.hasMore, false);
  assert.deepEqual(
    page2.events.map((e) => e.seq),
    [8, 9, 10, 11, 12]
  );

  const empty = db.listRunEventsAfter('deltarun1', 12, 10);
  assert.equal(empty.events.length, 0);
  assert.equal(empty.hasMore, false);

  db.deleteRunRecord('deltarun1');
});

test('isUploadFilenameReferenced tracks references across prefs, runs, followup queue, and events', () => {
  assert.equal(db.isUploadFilenameReferenced('orphan-file.png'), false);

  // 1. Referenced via workitem_prefs (user_images / user_attachments)
  db.upsertWorkitemPrefs('local-ref-1', {
    user_images: JSON.stringify(['pref-img.png']),
    user_attachments: JSON.stringify([{ filename: 'pref-doc.pdf', originalName: 'spec.pdf' }]),
  });
  assert.equal(db.isUploadFilenameReferenced('pref-img.png'), true);
  assert.equal(db.isUploadFilenameReferenced('pref-doc.pdf'), true);
  assert.equal(db.isUploadFilenameReferenced('pref-img.png.extra'), false);

  // 2. Referenced via runs.user_images / user_attachments (unsynced draft) AND synced_user_*
  makeRun('refrun1');
  db.updateRunRecord('refrun1', {
    user_images: JSON.stringify([{ filename: 'run-draft.png', name: 'draft.png', size: 10, url: '/api/uploads/run-draft.png' }]),
    user_attachments: JSON.stringify([{ filename: 'run-draft.md', name: 'draft.md', ext: 'md', size: 10, charCount: 5 }]),
    synced_user_images: JSON.stringify(['run-synced.png']),
    synced_user_attachments: JSON.stringify(['run-synced.md']),
  });
  assert.equal(db.isUploadFilenameReferenced('run-draft.png'), true);
  assert.equal(db.isUploadFilenameReferenced('run-draft.md'), true);
  assert.equal(db.isUploadFilenameReferenced('run-synced.png'), true);
  assert.equal(db.isUploadFilenameReferenced('run-synced.md'), true);

  // 3. Referenced via run_followup_queue payload
  db.enqueueRunFollowupItem('refrun1', {
    id: 'ref-q-1',
    message: 'see attached',
    userImageFiles: ['queued-img.jpg'],
    userAttachmentFiles: ['queued-doc.txt'],
    createdAt: Date.now(),
  });
  assert.equal(db.isUploadFilenameReferenced('queued-img.jpg'), true);
  assert.equal(db.isUploadFilenameReferenced('queued-doc.txt'), true);

  // 4. Referenced via user run_events meta
  db.appendRunEvent({
    run_id: 'refrun1',
    kind: 'user',
    title: '追问',
    content: '看图',
    meta: JSON.stringify({ userImageFiles: ['event-img.webp'] }),
    created_at: Date.now(),
  });
  assert.equal(db.isUploadFilenameReferenced('event-img.webp'), true);

  // Cleanup run releases run/queue/event refs while pref refs stay until task deleted
  db.deleteRunRecord('refrun1');
  assert.equal(db.isUploadFilenameReferenced('run-draft.png'), false);
  assert.equal(db.isUploadFilenameReferenced('run-draft.md'), false);
  assert.equal(db.isUploadFilenameReferenced('run-synced.png'), false);
  assert.equal(db.isUploadFilenameReferenced('queued-img.jpg'), false);
  assert.equal(db.isUploadFilenameReferenced('event-img.webp'), false);
  assert.equal(db.isUploadFilenameReferenced('pref-img.png'), true);

  // 5. Transactional deleteLocalTask refuses non-local IDs (preserving their prefs), blocks when runs exist, and cleans up when empty
  db.upsertWorkitemPrefs('yx-remote-99', { user_notes: 'keep remote prefs' });
  assert.equal(db.deleteLocalTask('yx-remote-99'), 'not_found');
  assert.equal(db.getWorkitemPrefs('yx-remote-99')?.user_notes, 'keep remote prefs');

  db.createLocalTask({
    id: 'local-ref-1',
    serial_number: 'LOCAL-REF-1',
    subject: 'Local Ref Task',
    description: 'desc',
    category: 'Req',
    status_name: '待处理',
    created_at: Date.now(),
  });
  assert.ok(db.getWorkitemPrefs('local-ref-1'));
  if (process.platform === 'win32') {
    assert.equal(db.isUploadFilenameReferenced('PREF-IMG.PNG'), true, 'Windows filename ref check must be case-insensitive');
  }
  assert.equal(db.deleteLocalTask('local-ref-1'), 'deleted');
  assert.equal(db.getWorkitemPrefs('local-ref-1'), undefined);
  assert.equal(db.isUploadFilenameReferenced('pref-img.png'), false);
  assert.equal(db.isUploadFilenameReferenced('pref-doc.pdf'), false);
});

test('CODEUP_DB_PATH isolates DATA_DIR, refuses auto-claim on GC, and enforces .data-owner.json DB ownership', () => {
  assert.equal(
    config.normalizePathForCompare(config.DATA_DIR),
    config.normalizePathForCompare(tmpDir)
  );
  // Before ensureDataDirOwner runs, isDataDirOwnedByDb MUST return false (never auto-claim during GC!)
  try {
    fs.rmSync(config.DATA_OWNER_FILE, { force: true });
  } catch {
    // ignore
  }
  assert.equal(config.isDataDirOwnedByDb(db.getDbPath()), false, 'GC must never auto-claim missing .data-owner.json');
  assert.equal(config.ensureDataDirOwner(db.getDbPath()).ok, true);
  assert.equal(config.isDataDirOwnedByDb(db.getDbPath()), true);
  assert.equal(
    config.isDataDirOwnedByDb(path.join(tmpDir, 'other-instance.db')),
    false,
    'mismatched DB must NOT be allowed to GC another DB data root'
  );

  // Regular file inside UPLOADS_DIR resolves safely; outside symlink inside UPLOADS_DIR must be rejected
  fs.mkdirSync(config.UPLOADS_DIR, { recursive: true });
  const regularUpload = path.join(config.UPLOADS_DIR, 'safe-img.png');
  fs.writeFileSync(regularUpload, Buffer.from('png'));
  assert.ok(uploads.resolveSafeUploadPath('safe-img.png'));

  // Brand-new empty DB (dbExistedBeforeOpen=false) must NOT hijack a non-empty legacy data dir missing .data-owner.json
  try {
    fs.rmSync(config.DATA_OWNER_FILE, { force: true });
  } catch {
    // ignore
  }
  const hijackAttempt = config.ensureDataDirOwner(path.join(tmpDir, 'workbench.db'), {
    dbExistedBeforeOpen: false,
  });
  assert.equal(hijackAttempt.ok, false, 'brand-new empty DB must not claim non-empty data dir');

  // Re-establish valid ownership for this test DB
  assert.equal(config.ensureDataDirOwner(db.getDbPath(), { dbExistedBeforeOpen: true }).ok, false);
  // Empty uploads dir allows clean claim
  fs.rmSync(regularUpload, { force: true });
  assert.equal(config.ensureDataDirOwner(db.getDbPath()).ok, true);

  const outsideSecret = path.join(tmpDir, 'outside-secret.png');
  fs.writeFileSync(outsideSecret, Buffer.from('secret'));
  const symlinkPath = path.join(config.UPLOADS_DIR, 'linked-out.png');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideSecret, symlinkPath, 'file');
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may forbid file symlink creation (EPERM) — skip only creation
  }
  if (symlinkCreated) {
    assert.equal(
      uploads.resolveSafeUploadPath('linked-out.png'),
      null,
      'symlink inside uploads/ pointing outside must be rejected'
    );
  }
});

test('validateOptionalCliArg blocks leading dashes, non-strings, whitespace, and shell chars while allowing model IDs', () => {
  for (const okVal of ['gpt-5.3', 'q2-gpt/Quasar', 'claude-sonnet-4-6', '@cf/meta/llama-3:latest', 'high']) {
    assert.equal(contextSync.validateOptionalCliArg('模型', okVal), okVal);
  }
  assert.equal(contextSync.validateOptionalCliArg('模型', '   '), undefined);
  for (const badVal of ['--inject-flag', '-m', '.hidden', '/etc/passwd', 'bad model', 'a;rm -rf /', 'a`id`']) {
    assert.throws(() => contextSync.validateOptionalCliArg('模型', badVal), /非法字符|不能以 - 开头/);
  }
  for (const badType of [123, { model: 'x' }, ['x'], true]) {
    assert.throws(() => contextSync.validateOptionalCliArg('模型', badType), /参数类型无效/);
  }
});

test('extractIncrementalContext skips trivial filler prompts and cross-dialogue events', () => {
  makeRun('incctx1');
  db.appendRunEvent({
    run_id: 'incctx1',
    kind: 'user',
    title: '追问',
    content: '调整卡片间距为 12px 并对齐标题',
    meta: '{}',
    created_at: 3001,
  });
  db.appendRunEvent({
    run_id: 'incctx1',
    kind: 'message',
    title: 'Coder 回复',
    content: '已修改 Card.css 的 gap 为 12px 并对齐标题基线。',
    meta: '{}',
    created_at: 3002,
  });
  db.appendRunEvent({
    run_id: 'incctx1',
    kind: 'user',
    title: '追问',
    content: '继续',
    meta: '{}',
    created_at: 3003,
  });
  db.appendRunEvent({
    run_id: 'incctx1',
    kind: 'message',
    title: 'Reviewer',
    content: 'CROSS_REVIEW_NOISE_SHOULD_BE_SKIPPED',
    meta: JSON.stringify({ isCrossDialogue: true, actor: 'reviewer' }),
    created_at: 3004,
  });

  const ctx = crossReview.extractIncrementalContext('incctx1');
  assert.deepEqual(ctx.userInstructions, ['调整卡片间距为 12px 并对齐标题']);
  assert.equal(ctx.coderSummary, '已修改 Card.css 的 gap 为 12px 并对齐标题基线。');
  db.deleteRunRecord('incctx1');
});

test('interjectCrossReviewSession rejects idle runs with 409 and checkpoint preserves userInterjections', () => {
  makeRun('crossij1');
  assert.equal(crossReview.isCrossReviewActive('crossij1'), false);
  assert.throws(
    () =>
      crossReview.interjectCrossReviewSession({
        runId: 'crossij1',
        message: '第 2 条不用改',
      }),
    (err) => err && err.status === 409 && /没有正在进行的双 AI 互审/.test(err.message)
  );

  const savedCp = {
    crossSessionId: 'xr-test123',
    reviewerRunner: 'codex',
    reviewerModel: 'gpt-5',
    reviewerEffort: 'high',
    autoFix: true,
    untilPass: true,
    maxFixRounds: 8,
    customPrompt: '',
    reviewerSessionId: 'rev-sid-1',
    pass: 2,
    stage: 'coder',
    lastReviewSummary: '结论标记：NEEDS_FIX',
    lastReviewerActualModel: 'gpt-5',
    lastCoderReply: '',
    userInterjections: [
      {
        id: 'xi-saved1',
        message: '保留兼容逻辑，只修空指针',
        createdAt: 4000,
        deliveredToReviewer: true,
        deliveredToCoder: false,
      },
    ],
    status: 'interrupted',
    updatedAt: 4001,
  };
  db.updateRunRecord('crossij1', {
    status: 'aborted',
    worktree_path: '/tmp/mock-wt',
    cross_state: JSON.stringify(savedCp),
  });
  const run = db.getRunById('crossij1');
  const resumed = crossReview.getResumableCrossCheckpoint(run);
  assert.ok(resumed);
  assert.equal(resumed.userInterjections?.length, 1);
  assert.equal(resumed.userInterjections[0].message, '保留兼容逻辑，只修空指针');
  assert.equal(resumed.userInterjections[0].deliveredToCoder, false);
  db.deleteRunRecord('crossij1');
});

test('computeYunxiaoWorkitemDelta accurately diffs snapshots and supports legacy runs without false positives', () => {
  const baseDetail = {
    id: 'wi-yxsync-1',
    serialNumber: 'FGWH-2001',
    subject: '初始标题 2026',
    category: 'Req',
    workitemTypeName: '需求',
    statusId: '1',
    statusName: '待处理',
    assignedToName: '张宝艺',
    creatorName: '产品',
    verifierIds: [],
    verifierNames: [],
    participantIds: [],
    participantNames: [],
    priority: '中',
    seriousLevel: '',
    createdAt: 10000,
    updatedAt: 10000,
    isMine: true,
    descriptionMarkdown: '需求正文版本 v1（2026）',
    images: [{ fileId: 'img-1', name: 'a.png', proxyUrl: '/img-1' }],
    comments: [
      {
        id: 'c-1',
        content: '第一条评论',
        authorName: '测试',
        createdAt: 10000,
        images: [],
      },
    ],
    attachments: [
      { id: 'att-img-1', name: 'ui.png', suffix: 'png', size: 1024, createdAt: 10000 },
      { id: 'att-vid-1', name: 'demo.mp4', suffix: 'mp4', size: 2048, createdAt: 10000 },
    ],
    workflowStatuses: [],
  };

  makeRun('yxsync1');
  const snap = contextSync.buildYunxiaoStateSnapshot(baseDetail, ['img-1', 'att-img-1']);
  db.updateRunRecord('yxsync1', {
    workitem_id: baseDetail.id,
    workitem_subject: baseDetail.subject,
    synced_yunxiao_state: JSON.stringify(snap),
  });
  const savedRun = db.getRunById('yxsync1');
  assert.ok(savedRun.synced_yunxiao_state);

  // 1. Status-only / updatedAt-only bump must NOT trigger false-positive delta
  const statusOnly = { ...baseDetail, statusName: '待确认', updatedAt: 999999 };
  const d0 = contextSync.computeYunxiaoWorkitemDelta(savedRun, statusOnly);
  assert.equal(d0.hasChanges, false);

  // 2. Same-length 1-char description edit + title edit + new/edited comment + new image + new non-image attachment
  const editedDetail = {
    ...baseDetail,
    subject: '更新后标题 2027',
    descriptionMarkdown: '需求正文版本 v2（2027）',
    updatedAt: 50000,
    images: [
      ...baseDetail.images,
      { fileId: 'img-2', name: 'b.png', proxyUrl: '/img-2' },
    ],
    comments: [
      { ...baseDetail.comments[0], content: '第一条评论（已补充）' },
      {
        id: 'c-2',
        content: '新增一条产品补充说明',
        authorName: '产品',
        createdAt: 49000,
        images: [{ fileId: 'img-3', name: 'c.png', proxyUrl: '/img-3' }],
      },
    ],
    attachments: [
      ...baseDetail.attachments,
      { id: 'att-vid-2', name: 'repro-2.mp4', suffix: 'mp4', size: 4096, createdAt: 50000 },
    ],
  };
  const d1 = contextSync.computeYunxiaoWorkitemDelta(savedRun, editedDetail);
  assert.equal(d1.hasChanges, true);
  assert.equal(d1.subjectChanged, true);
  assert.equal(d1.descriptionChanged, true);
  assert.equal(d1.newOrUpdatedComments.length, 2);
  assert.deepEqual(
    d1.newImageRefs.map((r) => r.fileId),
    ['img-2', 'img-3']
  );
  assert.deepEqual(
    d1.newNonImageAttachments.map((a) => a.id),
    ['att-vid-2']
  );

  // 3. Legacy run (synced_yunxiao_state === null)
  makeRun('yxlegacy1');
  const legacyRun = {
    ...db.getRunById('yxlegacy1'),
    workitem_id: baseDetail.id,
    workitem_subject: baseDetail.subject,
    created_at: 20000,
    synced_yunxiao_state: null,
  };
  const dLegacyUnchanged = contextSync.computeYunxiaoWorkitemDelta(legacyRun, baseDetail);
  assert.equal(dLegacyUnchanged.hasChanges, false);
  assert.deepEqual(dLegacyUnchanged.syncedImageFileIdsBefore, ['img-1', 'att-img-1']);

  const dLegacyChanged = contextSync.computeYunxiaoWorkitemDelta(legacyRun, editedDetail);
  assert.equal(dLegacyChanged.hasChanges, true);
  assert.equal(dLegacyChanged.isLegacyBaseline, true);
  assert.equal(dLegacyChanged.subjectChanged, true);
  assert.equal(dLegacyChanged.descriptionChanged, true);
  assert.equal(dLegacyChanged.newOrUpdatedComments.length, 1);
  assert.equal(dLegacyChanged.newOrUpdatedComments[0].id, 'c-2');
  assert.equal(dLegacyChanged.newImageRefs.length, 4);
  assert.deepEqual(
    dLegacyChanged.newNonImageAttachments.map((a) => a.id),
    ['att-vid-2']
  );

  db.deleteRunRecord('yxsync1');
  db.deleteRunRecord('yxlegacy1');
});

test('deleting a busy worktree preserves the run, queue and events even with force', async () => {
  const { runsRouter } = await import('../dist/routes/runs.js');
  const app = express();
  app.use('/runs', runsRouter);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  const runId = 'delete-busy';
  const worktree = path.join(config.WORKTREES_DIR, runId);
  makeRun(runId);
  db.updateRunRecord(runId, { worktree_path: worktree });
  queueStore.enqueueQueuedFollowup(runId, { id: 'keep-me', message: '继续', createdAt: 1 });
  db.appendRunEvent({ run_id: runId, kind: 'user', title: '', content: '保留', meta: '{}', created_at: 1 });
  const release = runtimeState.acquireWorkspaceWriteLock(worktree, '验收校验命令');
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const url = `http://127.0.0.1:${server.address().port}/runs/${runId}`;
    for (const suffix of ['', '?force=1']) {
      const response = await fetch(url + suffix, { method: 'DELETE' });
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /验收校验命令/);
      assert.ok(db.getRunById(runId));
      assert.equal(queueStore.getRunQueue(runId)[0].id, 'keep-me');
      assert.equal(db.countRunUserEvents(runId), 1);
    }
    release();
    const response = await fetch(url, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.equal(db.getRunById(runId), undefined);
    assert.deepEqual(queueStore.getRunQueue(runId), []);
    assert.equal(db.countRunUserEvents(runId), 0);
  } finally {
    release();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('getActiveWriteOperationCount tracks workspace write locks and repo merges accurately', () => {
  const before = runtimeState.getActiveWriteOperationCount();
  const repoPath = path.join(tmpDir, 'write-lock-repo');
  fs.mkdirSync(repoPath, { recursive: true });
  const key = runtimeState.normalizePhysicalRepoKey(repoPath);
  const release = runtimeState.acquireWorkspaceWriteLock(repoPath, '测试提交推送', 'run-lock-1');
  try {
    assert.equal(runtimeState.getActiveWriteOperationCount(), before + 1);
    runtimeState.activeRepoMerges.add(key);
    assert.equal(runtimeState.getActiveWriteOperationCount(), before + 1);
  } finally {
    runtimeState.activeRepoMerges.delete(key);
    release();
    release(); // idempotent release
  }
  assert.equal(runtimeState.getActiveWriteOperationCount(), before);
});

test('recreateRunWorktree rebuilds a clean worktree on latest base branch while preserving run history and resetting session_id', async () => {
  const repoDir = fs.mkdtempSync(path.join(tmpDir, 'recreate-wt-repo-'));
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['checkout', '-B', 'develop'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'v1\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repoDir, stdio: 'ignore' });

  db.upsertRepo({
    id: 'repo-1',
    name: 'recreate-demo',
    local_path: repoDir,
    base_branch: 'develop',
    branch_prefix: 'ai/',
    check_command: '',
    codeup_repo_id: '',
    extra_rules: '',
    worktree_deps_mode: 'none',
    created_at: Date.now(),
  });

  const runId = 'recreate-run-1';
  makeRun(runId);
  db.updateRunRecord(runId, {
    workspace_mode: 'worktree',
    status: 'completed',
    branch_name: 'ai/test-recreate-old',
    base_branch: 'develop',
    worktree_path: '',
    session_id: 'old-session-123',
    mr_url: 'https://codeup.example/mr/1',
    summary: '上一轮已完成核心修复',
  });

  let createdWtPath = '';
  try {
    const res = await recreateRunWorktree(runId);
    createdWtPath = res.worktree.worktreePath;
    assert.ok(fs.existsSync(createdWtPath));
    assert.equal(res.run.worktree_path, createdWtPath);
    assert.equal(res.run.session_id, '');
    assert.equal(res.run.mr_url, '');
    assert.equal(res.run.status, 'waiting_review');
    assert.match(res.run.branch_name, /^ai\//);
    const events = db.listRunEvents(runId);
    assert.ok(events.some((e) => e.title.includes('已重建隔离 Worktree')));

    // Calling recreate again while worktree exists must reject with 409
    await assert.rejects(() => recreateRunWorktree(runId), /仍然存在/);

    // External manual deletion of worktree folder (without `git worktree prune`) must still recreate cleanly
    fs.rmSync(createdWtPath, { recursive: true, force: true });
    const res2 = await recreateRunWorktree(runId);
    createdWtPath = res2.worktree.worktreePath;
    assert.ok(fs.existsSync(createdWtPath));
    assert.equal(res2.run.worktree_path, createdWtPath);

    // Claude Code cross-review checkpoint must be recognized as resumable
    const cpRun = db.updateRunRecord(runId, {
      cross_state: JSON.stringify({
        crossSessionId: 'cross-claude-1',
        reviewerRunner: 'claude',
        reviewerModel: 'sonnet',
        reviewerEffort: 'high',
        reviewScope: 'full',
        baseHeadOid: '',
        autoFix: true,
        untilPass: true,
        maxRounds: 4,
        customPrompt: '',
        stage: 'reviewer',
        round: 1,
        reviewerSessionId: 'rev-sid-1',
        lastReviewSummary: '',
        lastCoderSummary: '',
        lastDiffHash: '',
        status: 'running',
        startedAt: Date.now(),
        updatedAt: Date.now(),
      }),
    });
    const parsedCp = crossReview.getResumableCrossCheckpoint(cpRun, []);
    assert.ok(parsedCp);
    assert.equal(parsedCp.reviewerRunner, 'claude');
  } finally {
    if (createdWtPath) {
      await gitService.cleanupWorktree(repoDir, createdWtPath, undefined, false, { force: true }).catch(() => {});
    }
    db.deleteRunRecord(runId);
    db.deleteRepo('repo-1');
  }
});

test('GET /api/runs/:id/local-image serves PNG screenshots under dotfile directories like .data/run-assets', async () => {
  const { runsRouter } = await import('../dist/routes/runs.js');
  const runId = 'dotimg1';
  const dotWorkspace = path.join(tmpDir, '.data', 'run-assets', runId, 'workspace');
  fs.mkdirSync(dotWorkspace, { recursive: true });
  const shotPath = path.join(dotWorkspace, 'JSTC-3099-03a-keyword-entered.png');
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(shotPath, pngHeader);

  makeRun(runId);
  db.updateRunRecord(runId, {
    repo_id: runtimeState.SCRATCH_REPO_ID,
    workspace_mode: 'direct',
    branch_name: '',
    worktree_path: dotWorkspace,
  });

  const app = express();
  app.use('/api/runs', runsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/api/runs/${runId}/local-image?path=${encodeURIComponent(
      shotPath.replace(/\\/g, '/')
    )}`;
    const res = await fetch(url);
    assert.equal(res.status, 200, 'Express sendFile must allow dot-prefixed segments like .data');
    assert.equal(res.headers.get('content-type'), 'image/png');
    const body = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(body, pngHeader);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.deleteRunRecord(runId);
  }
});
