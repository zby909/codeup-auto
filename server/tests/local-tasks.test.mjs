import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { tsImport } from 'tsx/esm/api';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-local-tasks-'));
process.env.CODEUP_DATA_DIR = dir;
delete process.env.CODEUP_DB_PATH;
process.env.PORT = '0';
process.env.YUNXIAO_TOKEN = 'test-only';
const file = path.join(dir, 'workbench.db');
const sql = new DatabaseSync(file);
sql.exec(`CREATE TABLE local_tasks (
  id TEXT PRIMARY KEY, serial_number TEXT NOT NULL, subject TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'Task',
  status_name TEXT NOT NULL DEFAULT '待处理', created_at INTEGER NOT NULL
);
INSERT INTO local_tasks(id, serial_number, subject, created_at)
VALUES ('local-old', 'LOCAL-OLD', '历史任务', 100);`);

const db = await import('../dist/db/index.js');
const client = await import('../dist/yunxiao/client.js');
const { createApp } = await import('../dist/app.js');
assert.equal(db.getDbPath(), file);
db.saveSettings({ yunxiao_use_mock: 'true' });
const server = createApp().listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/yunxiao`;
const httpFetch = globalThis.fetch;
let remoteCalls = 0;
globalThis.fetch = async () => {
  remoteCalls++;
  throw new Error('Unexpected remote request');
};

after(async () => {
  globalThis.fetch = httpFetch;
  await new Promise((resolve) => server.close(resolve));
  sql.close();
  // The application SQLite connection stays open until process exit on Windows.
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) {
    if (err.code !== 'EBUSY' && err.code !== 'EPERM') throw err;
  }
  assert.equal(remoteCalls, 0);
});

async function request(method, url, body, expected = 200) {
  const response = await httpFetch(base + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, expected, `${method} ${url}: ${data.error || response.status}`);
  return data;
}

const statuses = [
  ['local:todo', '待处理'], ['local:in_progress', '处理中'], ['local:waiting_review', '待验收'],
  ['local:done', '已完成'], ['local:closed', '已关闭'],
];

const { groupSidebarTasks, createLocalTaskListSync } = await tsImport(
  '../../web/src/utils/localTasks.ts', import.meta.url
);

test('sidebar sorts only local matches and counts active runs even when filtered out', () => {
  const cloud = { id: 'cloud' };
  const pinned = { id: 'local-pin', isLocal: true, isPinned: true, updatedAt: 1 };
  const running = { id: 'local-running', isLocal: true, updatedAt: 5, latestRun: { status: 'running' } };
  const review = { id: 'local-review', isLocal: true, updatedAt: 6, latestRun: { status: 'waiting_review' } };
  const recent = { id: 'local-recent', isLocal: true, updatedAt: 10 };
  const filtered = [running, cloud, recent, pinned];
  const groups = groupSidebarTasks([...filtered, review], filtered);
  assert.deepEqual(groups.visibleLocal, [pinned, recent, running]);
  assert.deepEqual(groups.visibleCloud, [cloud]);
  assert.deepEqual([groups.localItems.length, groups.running, groups.reviewing], [4, 1, 1]);
  assert.equal(groupSidebarTasks([cloud], [cloud]).localItems.length, 0);
});

test('late list responses preserve writes, linked run titles and deletions until the next refresh', async () => {
  const run = { workitem_id: 'local-A', workitem_subject: '旧标题', status: 'running' };
  const old = { id: 'local-A', subject: '旧标题', latestRun: run, cachedRepoId: 'repo' };
  const sync = createLocalTaskListSync(async () => ({ items: [old, { id: 'local-B' }] }));
  const pending = sync.load('project');
  sync.record('local-A', { id: 'local-A', subject: '已编辑', isPinned: true });
  sync.record('local-B', null);
  sync.record('local-C', { id: 'local-C', subject: '新建' });
  const { items } = await pending;
  assert.deepEqual(items.map((item) => item.id), ['local-C', 'local-A']);
  assert.equal(items[1].isPinned, true);
  assert.equal(items[1].cachedRepoId, 'repo');
  assert.deepEqual(items[1].latestRun, { ...run, workitem_subject: '已编辑' });
  assert.equal((await sync.load('project')).items[0].subject, '旧标题');
});

test('startup migrates the legacy table and preserves creation time', async () => {
  const old = db.getLocalTaskById('local-old');
  assert.equal(old.subject, '历史任务');
  assert.deepEqual([old.priority, old.pinned, old.updated_at], ['中', 0, 0]);
  const detail = await client.getWorkitemDetail(old.id);
  assert.equal(detail.updatedAt, old.created_at);
  assert.equal(detail.statusId, 'local:todo');
  assert.equal(detail.isPinned, false);
});

test('POST validates input and initializes all fields', async () => {
  const { task } = await request('POST', '/local-tasks', { subject: '  创建任务  ' });
  assert.equal(task.subject, '创建任务');
  assert.deepEqual([task.category, task.priority, task.status_name, task.pinned], ['Task', '中', '待处理', 0]);
  assert.equal(task.created_at, task.updated_at);
  assert.deepEqual({ ...db.getLocalTaskById(task.id) }, task);
  const custom = await request('POST', '/local-tasks', {
    subject: '字'.repeat(200), description: '文'.repeat(50000), priority: '低', category: 'Req',
  });
  assert.equal(custom.task.priority, '低');
  for (const invalid of [
    { subject: ' ' }, { subject: 42 }, { subject: 'x'.repeat(201) }, { description: null },
    { description: 'x'.repeat(50001) }, { category: 'Other' }, { priority: 'P0' },
  ]) await request('POST', '/local-tasks', { subject: '任务', ...invalid }, 400);
});

test('PATCH updates all fields and synchronizes only linked runs in one transaction', async () => {
  const { task } = await request('POST', '/local-tasks', { subject: '旧标题' });
  const insert = sql.prepare(`INSERT INTO runs
    (id, workitem_id, workitem_serial, workitem_subject, repo_id, runner, mode, status, created_at, updated_at)
    VALUES (?, ?, 'S', '旧标题', 'repo', 'pi', 'execute', 'completed', 1, 1)`);
  insert.run('r1', task.id);
  insert.run('r2', task.id);
  insert.run('other', 'remote');
  sql.prepare('UPDATE local_tasks SET updated_at = 1 WHERE id = ?').run(task.id);
  const url = `/local-tasks/${task.id}`;
  const result = await request('PATCH', url, {
    subject: '新标题', description: '新描述', category: 'Bug', priority: '高', statusName: '处理中', pinned: true,
  });
  assert.ok(result.task.updated_at > 1);
  assert.deepEqual(result.task, {
    ...task, subject: '新标题', description: '新描述', category: 'Bug', priority: '高',
    status_name: '处理中', pinned: 1, updated_at: result.task.updated_at,
  });
  assert.equal(db.getRunById('r1').workitem_subject, '新标题');
  assert.equal(db.getRunById('r2').workitem_subject, '新标题');
  assert.equal(db.getRunById('other').workitem_subject, '旧标题');
  const partial = await request('PATCH', url, { statusId: 'local:done', pinned: 0 });
  assert.equal(partial.task.status_name, '已完成');
  assert.equal(partial.task.description, '新描述');
  assert.equal(partial.task.pinned, 0);
  sql.exec(`CREATE TRIGGER reject_rename BEFORE UPDATE OF workitem_subject ON runs
    BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
  try {
    assert.throws(() => db.updateLocalTask(task.id, { subject: '回滚' }), /blocked/);
    assert.equal(db.getLocalTaskById(task.id).subject, '新标题');
  } finally {
    sql.exec('DROP TRIGGER reject_rename');
  }
  assert.equal(db.deleteLocalTask(task.id), 'has_runs');
  const conflict = await request('DELETE', url, undefined, 409);
  assert.match(conflict.error, /隐藏已关闭/);
  assert.ok(db.getLocalTaskById(task.id));
  assert.equal(db.listRuns(task.id).length, 2);
});

test('PATCH rejects invalid, empty and conflicting fields without changing the row', async () => {
  const before = db.getLocalTaskById('local-old');
  for (const patch of [
    {}, { unknown: true }, { subject: '' }, { subject: 'x'.repeat(201) }, { description: 3 },
    { description: 'x'.repeat(50001) }, { category: 'Story' }, { priority: null },
    { pinned: 2 }, { pinned: 'false' }, { statusId: 'done' }, { statusName: '开发中' },
    { statusName: '待处理', statusId: 'local:closed' },
  ]) await request('PATCH', '/local-tasks/local-old', patch, 400);
  assert.deepEqual(db.getLocalTaskById('local-old'), before);
  await request('PATCH', '/local-tasks/local-missing', { pinned: true }, 404);
});

test('PUT persists the five local workflow states without consulting a live account', async () => {
  const { task } = await request('POST', '/local-tasks', { subject: '状态' });
  const url = `/workitems/${task.id}/status`;
  db.saveSettings({ yunxiao_use_mock: 'false' });
  try {
    for (const [statusId, name] of statuses) {
      sql.prepare('UPDATE local_tasks SET updated_at = 1 WHERE id = ?').run(task.id);
      const { workitem } = await request('PUT', url, { statusId });
      assert.equal(workitem.statusId, statusId);
      const stored = db.getLocalTaskById(task.id);
      assert.equal(stored.status_name, name);
      assert.ok(stored.updated_at > 1);
    }
    await request('PUT', url, { statusId: 'local:unknown' }, 400);
    await request('PUT', '/workitems/local-missing/status', { statusId: 'local:todo' }, 404);
    assert.equal(db.getLocalTaskById(task.id).status_name, '已关闭');
    assert.equal(remoteCalls, 0);
  } finally {
    db.saveSettings({ yunxiao_use_mock: 'true' });
  }
});

test('list and detail share local fields, workflow and pinned/updated/created ordering', async () => {
  const ids = ['local-a', 'local-b', 'local-c', 'local-d'];
  for (const [index, id] of ids.entries()) {
    db.createLocalTask({ id, serial_number: id, subject: id, description: '正文', category: 'Bug',
      priority: '高', status_name: '待验收', created_at: 10 + index });
    sql.prepare('UPDATE local_tasks SET pinned = ?, updated_at = ? WHERE id = ?')
      .run(Number(index === 0), [10, 90, 50, 50][index], id);
  }
  const { items } = await client.listWorkitems('');
  assert.deepEqual(items.filter((item) => ids.includes(item.id)).map((item) => item.id),
    ['local-a', 'local-b', 'local-d', 'local-c']);
  assert.equal(items[0].id, 'local-a');
  const detail = await client.getWorkitemDetail('local-a');
  assert.equal(detail.descriptionMarkdown, '正文');
  for (const item of [items[0], detail]) {
    assert.equal(item.isLocal, true);
    assert.equal(item.isPinned, true);
    assert.equal(item.priority, '高');
    assert.equal(item.statusId, 'local:waiting_review');
    assert.equal(item.statusName, '待验收');
    assert.equal(item.updatedAt, 10);
    assert.deepEqual(item.workflowStatuses.map((s) => [s.id, s.displayName]), statuses);
  }
});
