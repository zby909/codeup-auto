import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-db-test-'));
process.env.CODEUP_DB_PATH = path.join(tmpDir, 'test-workbench.db');

const db = await import('../dist/db/index.js');
const storage = await import('../dist/storage/service.js');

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
    storage.extractPiSessionRunId('codeup-2972a7c1c50549f4-t3-1730000000.jsonl'),
    '2972a7c1c50549f4'
  );
  assert.equal(
    storage.extractPiSessionRunId('codeup-run_abc-123-t12-deadbeef.jsonl'),
    'run_abc-123'
  );
  assert.equal(storage.extractPiSessionRunId('codeup-simpleid.jsonl'), 'simpleid');
  assert.equal(storage.extractPiSessionRunId('unrelated-session.jsonl'), null);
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
