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

test('togglePresetInText safely appends and removes only standalone lines/blocks without corrupting prose or code fences', async () => {
  const { hasPresetInText, togglePresetInText } = await tsImport(
    '../../web/src/utils/quickPrompts.ts',
    import.meta.url
  );
  const p1 = '请严格控制修改范围，不做无关文件格式化或重构。';
  const p2 = '优先复用本机调试浏览器端口。';

  // Add first preset
  const r1 = togglePresetInText('', p1);
  assert.equal(r1.removed, false);
  assert.equal(r1.next, `- ${p1}`);
  assert.equal(hasPresetInText(r1.next, p1), true);

  // Add second preset
  const r2 = togglePresetInText(r1.next, p2);
  assert.equal(r2.next, `- ${p1}\n- ${p2}`);

  // Clicking first preset again removes only first preset cleanly
  const r3 = togglePresetInText(r2.next, p1);
  assert.equal(r3.removed, true);
  assert.equal(r3.next, `- ${p2}`);
  assert.equal(hasPresetInText(r3.next, p1), false);
  assert.equal(hasPresetInText(r3.next, p2), true);

  // Handwritten prose containing preset text inline must NOT be matched or corrupted
  const prose = `注意：${p2} 谢谢`;
  assert.equal(hasPresetInText(prose, p2), false);
  const r4 = togglePresetInText(prose, p2);
  assert.equal(r4.removed, false);
  assert.equal(r4.next, `${prose}\n- ${p2}`);
  const r4Undo = togglePresetInText(r4.next, p2);
  assert.equal(r4Undo.removed, true);
  assert.equal(r4Undo.next, prose);

  // Fenced code blocks containing preset text must be ignored
  const withCode = `  缩进说明\n\n\`\`\`md\n- ${p2}\n\`\`\``;
  assert.equal(hasPresetInText(withCode, p2), false);
  const r5 = togglePresetInText(withCode, p2);
  assert.equal(r5.removed, false);
  assert.ok(r5.next.startsWith('  缩进说明\n\n```md'));
  const r5Undo = togglePresetInText(r5.next, p2);
  assert.equal(r5Undo.removed, true);
  assert.equal(r5Undo.next, withCode);
});

test('matchPriorityOptionRegex maps Chinese & English priorities accurately without falling through to low', async () => {
  const { matchPriorityOptionRegex } = await tsImport(
    '../../web/src/utils/bugDraft.ts',
    import.meta.url
  );
  const opts = [
    { id: 'p0', displayValue: '紧急' },
    { id: 'p1', displayValue: '高' },
    { id: 'p2', displayValue: '中' },
    { id: 'p3', displayValue: '低' },
  ];
  const pick = (src) => {
    const re = matchPriorityOptionRegex(src);
    if (!re) return null;
    return opts.find((o) => re.test(o.displayValue))?.id || null;
  };
  assert.equal(pick('紧急'), 'p0');
  assert.equal(pick('P0'), 'p0');
  assert.equal(pick('高'), 'p1');
  assert.equal(pick('P1'), 'p1');
  assert.equal(pick('中'), 'p2');
  assert.equal(pick('P2'), 'p2');
  assert.equal(pick('低'), 'p3');
  assert.equal(pick('P3'), 'p3');
  assert.equal(pick('未知自定义等级'), null);
  assert.equal(pick('-'), null);
});

test('buildBugDraft strips VERDICT, redacts JWTs, prefers immutable test_env_snapshot, and generates testcase template when empty', async () => {
  const { buildBugDraft, sanitizeUrlForBugDraft, stripVerdictTag } = await tsImport(
    '../../web/src/utils/bugDraft.ts',
    import.meta.url
  );
  assert.equal(stripVerdictTag('步骤 3 失败\n\n[VERDICT: FAIL]'), '步骤 3 失败');
  assert.equal(
    sanitizeUrlForBugDraft('https://user:pass@staging.example.com/#/users?token=secret123&page=2'),
    'https://staging.example.com/#/users?page=2'
  );

  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.signature_secret_part';
  const draft = buildBugDraft({
    workitem: {
      id: 'tc:r1:c1',
      serialNumber: 'JSTC-3099',
      subject: '验证user Roles筛选结果的准确性',
      isTestcase: true,
      webUrl: 'https://devops.aliyun.com/testhub/repo/r1/case#openWorkitemIdentifier=c1',
      testRepoName: 'Janus TestCases',
      directoryName: 'UserManagement',
      preConditionMarkdown: '使用 Admin 登录',
    },
    run: {
      id: 'run-1',
      workitem_serial: 'JSTC-3099',
      workitem_subject: '验证user Roles筛选结果的准确性',
      test_env_name: 'Old Name',
      test_env_snapshot: JSON.stringify({
        name: 'Snapshot Staging',
        base_url: 'https://staging.example.com/?access_token=abc&tab=1',
      }),
      summary: `步骤 3 关键词筛选返回全量 77 条。携带 Bearer ${fakeJwt}\n[VERDICT: FAIL]`,
    },
    testEnv: {
      id: 'env-other',
      name: 'Unrelated Prod Env',
      base_url: 'https://prod.example.com/',
    },
  });

  assert.equal(draft.subject, '【缺陷】验证user Roles筛选结果的准确性（JSTC-3099）');
  assert.ok(draft.description.includes('JSTC-3099'));
  assert.ok(draft.description.includes('Snapshot Staging'));
  assert.ok(!draft.description.includes('Unrelated Prod Env'));
  assert.ok(!draft.description.includes('access_token=abc'));
  assert.ok(draft.description.includes('tab=1'));
  assert.ok(!draft.description.includes(fakeJwt));
  assert.ok(draft.description.includes('[TOKEN_REDACTED]'));
  assert.ok(!draft.description.includes('VERDICT'));

  // Empty report falls back to structured testcase steps instead of blank bullets
  const emptyReportDraft = buildBugDraft({
    workitem: {
      id: 'tc:r1:c2',
      serialNumber: 'JSTC-4000',
      subject: '测试空报告模板',
      isTestcase: true,
      testcaseSteps: [{ step: '打开用户页', expected: '显示列表' }],
    },
    run: {
      id: 'run-2',
      workitem_serial: 'JSTC-4000',
      workitem_subject: '测试空报告模板',
      summary: '',
    },
    testEnv: {
      id: 'env-other',
      name: 'Should Not Leak Into Historical Run Without Env',
      base_url: 'https://staging.example.com/',
    },
  });
  assert.ok(emptyReportDraft.description.includes('1. 打开用户页'));
  assert.ok(emptyReportDraft.description.includes('1. 显示列表'));
  assert.ok(!emptyReportDraft.description.includes('Should Not Leak'));
});
