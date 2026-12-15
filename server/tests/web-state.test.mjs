import test from 'node:test';
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';

const { createPrefsWriter, mergePrefs } = await tsImport('../../web/src/utils/workitemPrefs.ts', import.meta.url);

test('reconnect skips folded history, catches real gaps and merges out-of-order SSE events', async () => {
  const { contiguousWindowEnd, mergeEventsBySeq } = await tsImport(
    '../../web/src/utils/runEvents.ts', import.meta.url
  );
  const event = (seq, run_id = 'a') => ({ run_id, seq });
  const snapshot = [event(1), event(19), event(551), event(552)];
  const appended = mergeEventsBySeq('a', snapshot, [event(553), event(555)]);
  assert.equal(snapshot.length, 4);
  assert.equal(contiguousWindowEnd(snapshot, 551), 552);
  assert.equal(contiguousWindowEnd(appended, 551), 553);
  assert.equal(contiguousWindowEnd(appended, 0), 0);
  const merged = mergeEventsBySeq('a', appended, [event(555), event(554), event(556, 'b')]);
  assert.deepEqual(merged.map((ev) => ev.seq), [1, 19, 551, 552, 553, 554, 555]);
  assert.equal(contiguousWindowEnd(merged, 551), 555);
  assert.deepEqual(mergeEventsBySeq('b', merged, [event(1, 'b')]), [event(1, 'b')]);
});

test('follow-ups wait for pending edits in their own task, including edits made during a save', async () => {
  const first = Promise.withResolvers();
  const calls = [];
  const writer = createPrefsWriter(async (id, patch) => {
    calls.push({ id, patch });
    if (calls.length === 1) await first.promise;
  });
  const saving = writer.write('a', { user_notes: '旧内容' });
  await Promise.resolve();
  const updated = writer.write('a', { user_notes: '最新内容' });
  const attached = writer.write('a', { user_images: [{ filename: 'latest.png' }] });
  const waiting = writer.flush('a');
  assert.equal(waiting, saving);
  await writer.write('b', { user_notes: '独立任务' });
  assert.deepEqual(calls.map((call) => call.id), ['a', 'b']);
  const local = mergePrefs(null, writer.unsaved('a'));
  assert.equal(local.user_notes, '最新内容');
  assert.equal(local.user_images[0].filename, 'latest.png');
  first.resolve();
  await Promise.all([saving, updated, attached, waiting]);
  assert.deepEqual(calls[2], { id: 'a', patch: { user_notes: '最新内容', user_images: local.user_images } });
  assert.deepEqual(writer.unsaved('a'), {});
});

test('failed saves keep unsent fields for retry without reverting newer edits', async () => {
  const first = Promise.withResolvers();
  const calls = [];
  const writer = createPrefsWriter(async (_id, patch) => {
    calls.push(patch);
    if (calls.length === 1) await first.promise;
  });
  const saving = writer.write('a', { user_notes: '旧内容', model: 'test' });
  await Promise.resolve();
  const updated = writer.write('a', { user_notes: '新内容' });
  first.reject(new Error('offline'));
  await assert.rejects(Promise.all([saving, updated, writer.flush('a')]), /offline/);
  assert.deepEqual(writer.unsaved('a'), { user_notes: '新内容', model: 'test' });
  await writer.flush('a');
  assert.deepEqual(calls[1], { user_notes: '新内容', model: 'test' });
  assert.deepEqual(writer.unsaved('a'), {});
});

test('observeRunStatusTransition fires once across racing SSE/resync paths and tailors testcase titles', async () => {
  const { observeRunStatusTransition } = await tsImport(
    '../../web/src/utils/runNotification.ts',
    import.meta.url
  );
  const statusMap = {};
  const notified = new Set();

  const makeRun = (overrides = {}) => ({
    id: 'run-1',
    workitem_id: 'wi-1',
    workitem_serial: 'FGWH-101',
    workitem_subject: '修复通知竞态',
    runner: 'codex',
    mode: 'execute',
    status: 'running',
    branch_name: 'ai/fgwh-101',
    error_message: '',
    updated_at: 1000,
    ...overrides,
  });

  // Initial running snapshot seeds map without notifying
  assert.equal(observeRunStatusTransition(statusMap, notified, makeRun()), null);
  assert.equal(statusMap['run-1'], 'running');

  // Whichever source arrives first (resync / per-run SSE / global SSE) triggers notification once
  const first = observeRunStatusTransition(
    statusMap,
    notified,
    makeRun({ status: 'waiting_review', updated_at: 2000 })
  );
  assert.ok(first);
  assert.match(first.title, /AI 编码完成，待验收/);
  assert.equal(first.targetTab, 'diff');

  // Second arrival for the same completion is deduplicated
  assert.equal(
    observeRunStatusTransition(statusMap, notified, makeRun({ status: 'waiting_review', updated_at: 2000 })),
    null
  );

  // Follow-up round transitions back to running, then completes and notifies again
  assert.equal(
    observeRunStatusTransition(statusMap, notified, makeRun({ status: 'running', updated_at: 3000 })),
    null
  );
  const round2 = observeRunStatusTransition(
    statusMap,
    notified,
    makeRun({ status: 'failed', error_message: 'timeout', updated_at: 4000 })
  );
  assert.ok(round2);
  assert.match(round2.title, /AI 执行异常/);
  assert.equal(round2.body, 'timeout');
  assert.equal(round2.targetTab, 'stream');

  // Testcase scratch run tailors title and routes to stream tab
  const tcRun = makeRun({
    id: 'run-tc',
    workitem_id: 'tc:repo1:case1',
    workitem_serial: 'JSTC-3099',
    branch_name: '',
    status: 'running',
    updated_at: 5000,
  });
  assert.equal(observeRunStatusTransition(statusMap, notified, tcRun), null);
  const tcDone = observeRunStatusTransition(
    statusMap,
    notified,
    { ...tcRun, status: 'waiting_review', updated_at: 6000 }
  );
  assert.ok(tcDone);
  assert.match(tcDone.title, /AI 测试已完成/);
  assert.equal(tcDone.targetTab, 'stream');
});

test('delivery state store preserves in-flight commit/merge status and completed results across task switches', async () => {
  const {
    clearRunDeliveryDraft,
    getRunDeliveryState,
    patchRunDeliveryState,
    subscribeRunDeliveryState,
  } = await tsImport('../../web/src/components/diff/deliveryHelpers.ts', import.meta.url);

  const runA = 'run-delivery-a';
  const runB = 'run-delivery-b';
  clearRunDeliveryDraft(runA);
  clearRunDeliveryDraft(runB);

  // Start push on runA, switch away (unsubscribe), complete in background, then return
  patchRunDeliveryState(runA, { submitting: 'push', commitResult: null });
  assert.equal(getRunDeliveryState(runA).submitting, 'push');
  assert.equal(getRunDeliveryState(runB).submitting, null);

  patchRunDeliveryState(runA, {
    submitting: null,
    commitResult: { type: 'ok', title: '提交并推送分支成功 (a1b2c3d)' },
  });
  assert.equal(getRunDeliveryState(runA).submitting, null);
  assert.equal(getRunDeliveryState(runA).commitResult?.title, '提交并推送分支成功 (a1b2c3d)');

  // Re-subscribing to runA receives live merge transition updates
  const updates = [];
  const unsub = subscribeRunDeliveryState(runA, (next, prev) => {
    updates.push({ from: prev.submitting, to: next.submitting, text: next.mergeResult?.text });
  });
  patchRunDeliveryState(runA, { submitting: 'merge', mergeResult: null });
  patchRunDeliveryState(runA, {
    submitting: null,
    mergeResult: { type: 'ok', text: '已将 ai/a 合并到 develop', canPromoteFromBase: true },
  });
  unsub();

  assert.equal(updates.length, 2);
  assert.deepEqual(updates[1], {
    from: 'merge',
    to: null,
    text: '已将 ai/a 合并到 develop',
  });
  assert.equal(getRunDeliveryState(runA).mergeResult?.canPromoteFromBase, true);

  clearRunDeliveryDraft(runA);
  assert.equal(getRunDeliveryState(runA).commitResult, null);
  assert.equal(getRunDeliveryState(runA).mergeResult, null);
});
