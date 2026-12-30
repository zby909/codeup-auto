import test from 'node:test';
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';

const { createPatchWriter, createPrefsWriter, mergePrefs } = await tsImport('../../web/src/utils/workitemPrefs.ts', import.meta.url);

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

test('buildMergeResultState accurately maps warn/unknown/push-only/alreadyDelivered and canPromoteFromBase eligibility', async () => {
  const {
    buildMergeResultState,
    clearRunDeliveryDraft,
    getRunDeliveryState,
    patchRunDeliveryState,
  } = await tsImport('../../web/src/components/diff/deliveryHelpers.ts', import.meta.url);

  const ctx = { requestBranchName: 'ai/feat-1', requestBaseBranch: 'develop' };

  // 1. Push failed after local merge -> warn, chip "已合并 · 待推送", promote blocked, deduplicates pushError
  const pushFailed = buildMergeResultState(
    {
      sourceBranch: 'ai/feat-1',
      targetBranch: 'develop',
      pushed: false,
      strategy: 'temporary-worktree',
      localMerged: true,
      pushStatus: 'failed',
      retryablePush: true,
      targetSha: 'abcdef1234567890',
      pushError: 'hook declined',
      warnings: ['远程未变化，可重试'],
      output: '已自动将隔离分支 ai/feat-1 rebase 到最新 develop（1111111 → abcdef1，线性 Fast-Forward）',
    },
    ctx
  );
  assert.equal(pushFailed.type, 'warn');
  assert.equal(pushFailed.chipLabel, '已合并 · 待推送');
  assert.equal(pushFailed.localMerged, true);
  assert.equal(pushFailed.canPromoteFromBase, false);
  assert.match(pushFailed.text, /abcdef1/);
  assert.match(pushFailed.text, /rebase 到最新 develop/);
  assert.match(pushFailed.text, /推送详情：hook declined/);

  // 2. Push unknown -> warn, chip "已合并 · 推送待确认", promote blocked
  const pushUnknown = buildMergeResultState(
    {
      sourceBranch: 'ai/feat-1',
      targetBranch: 'develop',
      pushed: false,
      strategy: 'temporary-worktree',
      localMerged: true,
      pushStatus: 'unknown',
      targetSha: 'abcdef1234567890',
      output: '',
    },
    ctx
  );
  assert.equal(pushUnknown.type, 'warn');
  assert.equal(pushUnknown.chipLabel, '已合并 · 推送待确认');
  assert.equal(pushUnknown.canPromoteFromBase, false);

  // 3. Push-only retry failed again -> preserves localMerged & warn state
  const retryFailed = buildMergeResultState(
    {
      sourceBranch: 'ai/feat-1',
      targetBranch: 'develop',
      pushed: false,
      strategy: 'push-only',
      localMerged: false,
      localResultPresent: true,
      pushStatus: 'failed',
      retryablePush: true,
      output: '',
    },
    ctx
  );
  assert.equal(retryFailed.type, 'warn');
  assert.equal(retryFailed.localMerged, true);
  assert.equal(retryFailed.chipLabel, '已合并 · 待推送');

  // 4. Push-only alreadyDelivered -> says 无需重复推送, NOT 已补推
  const already = buildMergeResultState(
    {
      sourceBranch: 'ai/feat-1',
      targetBranch: 'develop',
      pushed: true,
      strategy: 'push-only',
      localMerged: false,
      localResultPresent: true,
      pushPerformed: false,
      alreadyDelivered: true,
      pushStatus: 'succeeded',
      output: '',
    },
    ctx
  );
  assert.equal(already.type, 'ok');
  assert.match(already.text, /无需重复推送/);
  assert.ok(!/已补推/.test(already.text));

  // 5. Blocking warning codes disable promote; TEMP_CLEANUP_PENDING alone keeps promote enabled
  const localAhead = buildMergeResultState(
    {
      sourceBranch: 'ai/feat-1',
      targetBranch: 'develop',
      pushed: false,
      strategy: 'existing-worktree',
      targetWorktreePath: 'D:/repo/main',
      localMerged: true,
      pushStatus: 'not-requested',
      warnings: ['本地领先'],
      warningCodes: ['LOCAL_TARGET_AHEAD'],
      output: '',
    },
    ctx
  );
  assert.equal(localAhead.type, 'warn');
  assert.equal(localAhead.canPromoteFromBase, false);
  assert.match(localAhead.text, /D:\/repo\/main/);

  const unverified = buildMergeResultState(
    {
      sourceBranch: 'ai/feat-1',
      targetBranch: 'develop',
      pushed: false,
      localMerged: true,
      pushStatus: 'not-requested',
      warnings: ['fetch failed'],
      warningCodes: ['REMOTE_BASE_UNVERIFIED'],
      output: '',
    },
    ctx
  );
  assert.equal(unverified.canPromoteFromBase, false);

  const cleanupOnly = buildMergeResultState(
    {
      sourceBranch: 'ai/feat-1',
      targetBranch: 'develop',
      pushed: true,
      localMerged: true,
      pushStatus: 'succeeded',
      warnings: ['临时目录清理失败'],
      warningCodes: ['TEMP_CLEANUP_PENDING'],
      output: '',
    },
    ctx
  );
  assert.equal(cleanupOnly.type, 'warn');
  assert.equal(cleanupOnly.canPromoteFromBase, true);

  // 6. Cross-task switch preserves warn state on runA without polluting runB
  clearRunDeliveryDraft('run-m-a');
  clearRunDeliveryDraft('run-m-b');
  patchRunDeliveryState('run-m-a', { submitting: null, mergeResult: pushFailed });
  assert.equal(getRunDeliveryState('run-m-a').mergeResult?.chipLabel, '已合并 · 待推送');
  assert.equal(getRunDeliveryState('run-m-b').mergeResult, null);
  clearRunDeliveryDraft('run-m-a');
  clearRunDeliveryDraft('run-m-b');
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
  assert.equal(
    sanitizeUrlForBugDraft('https://staging.example.com/#access_token=oauth123&token_type=Bearer'),
    'https://staging.example.com/#token_type=Bearer'
  );
  assert.equal(
    sanitizeUrlForBugDraft('https://staging.example.com/#access_token=demo&next=/users?tab=active'),
    'https://staging.example.com/#next=%2Fusers%3Ftab%3Dactive'
  );
  assert.equal(
    sanitizeUrlForBugDraft('https://staging.example.com/#login?token=demo&tab=1'),
    'https://staging.example.com/#login?tab=1'
  );
  assert.equal(
    sanitizeUrlForBugDraft('https://staging.example.com/#section-1'),
    'https://staging.example.com/#section-1'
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

test('applyRunUpdateToListItem preserves previous latestTestRun during running retest and blocks stale manual edits', async () => {
  const { applyRunUpdateToListItem } = await tsImport(
    '../../web/src/utils/runListSync.ts',
    import.meta.url
  );
  const runA = {
    id: 'run-a',
    workitem_id: 'tc:r1:c1',
    status: 'waiting_review',
    test_verdict: 'fail',
    test_executed_at: 1000,
    created_at: 1000,
    updated_at: 1100,
  };
  let item = applyRunUpdateToListItem({ workitemId: 'tc:r1:c1' }, runA);
  assert.equal(item.latestRun?.id, 'run-a');
  assert.equal(item.latestTestRun?.id, 'run-a');

  // Retest B starts running with blank verdict -> latestRun switches to B, latestTestRun STAYS A
  const runBRunning = {
    id: 'run-b',
    workitem_id: 'tc:r1:c1',
    status: 'running',
    test_verdict: '',
    test_executed_at: 2000,
    created_at: 2000,
    updated_at: 2000,
  };
  item = applyRunUpdateToListItem(item, runBRunning);
  assert.equal(item.latestRun?.id, 'run-b');
  assert.equal(item.latestTestRun?.id, 'run-a');

  // Retest B finishes with pass -> BOTH latestRun and latestTestRun update to B
  const runBPass = {
    ...runBRunning,
    status: 'waiting_review',
    test_verdict: 'pass',
    updated_at: 2500,
  };
  item = applyRunUpdateToListItem(item, runBPass);
  assert.equal(item.latestRun?.id, 'run-b');
  assert.equal(item.latestTestRun?.id, 'run-b');
  assert.equal(item.latestTestRun?.test_verdict, 'pass');

  // Editing older run A with preserved updated_at (1100) must NOT hijack latestRun or latestTestRun
  const runAManual = { ...runA, test_verdict: 'blocked', updated_at: 1100 };
  item = applyRunUpdateToListItem(item, runAManual);
  assert.equal(item.latestRun?.id, 'run-b');
  assert.equal(item.latestTestRun?.id, 'run-b');

  // Manually clearing verdict on winning run B (server bumps verdict_revision) MUST take effect immediately
  const runBCleared = { ...runBPass, test_verdict: '', verdict_revision: 1, updated_at: 2500 };
  item = applyRunUpdateToListItem(item, runBCleared, [runA, runBCleared]);
  assert.equal(item.latestTestRun?.id, 'run-b');
  assert.equal(item.latestTestRun?.test_verdict, '');

  // If winning run B (with blank verdict) is continued back into `running`, latestTestRun falls back to eligible run A
  const runBResumed = { ...runBCleared, status: 'running', updated_at: 2600 };
  item = applyRunUpdateToListItem(item, runBResumed, [runA, runBResumed]);
  assert.equal(item.latestRun?.id, 'run-b');
  assert.equal(item.latestTestRun?.id, 'run-a');
});

test('resolveRetestTestEnvChoice honors explicit none preference, task override, source fallback, and deleted env hints', async () => {
  const { resolveRetestTestEnvChoice } = await tsImport(
    '../../web/src/utils/runListSync.ts',
    import.meta.url
  );
  const envs = [
    { id: 'env-1', name: 'Staging A' },
    { id: 'env-2', name: 'Staging B' },
  ];

  // Explicit "不使用" ('') must NOT fall back to sourceRun.test_env_id
  const explicitNone = resolveRetestTestEnvChoice({
    workitemPrefs: { test_env_id: '' },
    sourceRun: { test_env_id: 'env-1', test_env_name: 'Staging A' },
    testEnvProfiles: envs,
  });
  assert.equal(explicitNone.envId, '');
  assert.equal(explicitNone.missingHint, '');

  // Explicit override env-2 wins over sourceRun env-1
  const override = resolveRetestTestEnvChoice({
    workitemPrefs: { test_env_id: 'env-2' },
    sourceRun: { test_env_id: 'env-1', test_env_name: 'Staging A' },
    testEnvProfiles: envs,
  });
  assert.equal(override.envId, 'env-2');
  assert.equal(override.envName, 'Staging B');

  // No saved task preference -> inherits sourceRun env
  const inherited = resolveRetestTestEnvChoice({
    workitemPrefs: null,
    sourceRun: { test_env_id: 'env-1', test_env_name: 'Staging A' },
    testEnvProfiles: envs,
  });
  assert.equal(inherited.envId, 'env-1');

  // Deleted source env -> returns empty + friendly hint
  const deleted = resolveRetestTestEnvChoice({
    workitemPrefs: null,
    sourceRun: { test_env_id: 'env-gone', test_env_name: 'Old Staging' },
    testEnvProfiles: envs,
  });
  assert.equal(deleted.envId, '');
  assert.match(deleted.missingHint, /Old Staging/);
});

test('pickInitialBugScreenshots restricts specific-report sandbox picks strictly to referenced screenshots', async () => {
  const { pickInitialBugScreenshots } = await tsImport(
    '../../web/src/utils/runListSync.ts',
    import.meta.url
  );
  const shots = [
    { name: 'r1.png', path: '/ws/r1.png', size: 1024, mtime: 10, previewUrl: '/1', canEmbedBase64: true, source: 'referenced' },
    { name: 'r2-other.png', path: '/ws/r2-other.png', size: 1024, mtime: 20, previewUrl: '/2', canEmbedBase64: true, source: 'workspace' },
  ];

  // Specific reply card (hasReportEventSeq=true) on scratch run MUST select ONLY referenced shots
  assert.deepEqual(
    pickInitialBugScreenshots(shots, { isScratchRun: true, hasReportEventSeq: true }),
    ['/ws/r1.png']
  );

  // Specific reply card with 0 referenced shots defaults to 0 selected (never leaks other-round shots)
  assert.deepEqual(
    pickInitialBugScreenshots([shots[1]], { isScratchRun: true, hasReportEventSeq: true }),
    []
  );

  // Top-bar entry (hasReportEventSeq=false) on scratch run auto-selects referenced + workspace
  assert.deepEqual(
    pickInitialBugScreenshots(shots, { isScratchRun: true, hasReportEventSeq: false }),
    ['/ws/r1.png', '/ws/r2-other.png']
  );

  // Bound code repo ALWAYS auto-selects referenced only
  assert.deepEqual(
    pickInitialBugScreenshots(shots, { isScratchRun: false, hasReportEventSeq: false }),
    ['/ws/r1.png']
  );
});

test('evictDeletedRunFromListItem and mergeWorkitemRefreshItem prevent phantom deleted runs on sidebar', async () => {
  const { evictDeletedRunFromListItem, mergeWorkitemRefreshItem } = await tsImport(
    '../../web/src/utils/runListSync.ts',
    import.meta.url
  );
  const oldRun = {
    id: 'run-old',
    workitem_id: 'wi-1',
    status: 'completed',
    updated_at: 100,
    created_at: 90,
    test_executed_at: 95,
    test_verdict: 'pass',
  };
  const deletedRun = {
    id: 'run-del',
    workitem_id: 'wi-1',
    status: 'failed',
    updated_at: 200,
    created_at: 190,
    test_executed_at: 195,
    test_verdict: 'fail',
  };
  const card = { id: 'wi-1', latestRun: deletedRun, latestTestRun: deletedRun };
  const evicted = evictDeletedRunFromListItem(card, 'wi-1', 'run-del', [oldRun]);
  assert.equal(evicted.latestRun?.id, 'run-old');
  assert.equal(evicted.latestTestRun?.id, 'run-old');

  const evictedEmpty = evictDeletedRunFromListItem(card, 'wi-1', 'run-del', []);
  assert.equal(evictedEmpty.latestRun, null);
  assert.equal(evictedEmpty.latestTestRun, null);

  // Background refresh returning no runs MUST NOT resurrect a deleted run
  const refreshedNoRuns = mergeWorkitemRefreshItem(
    { id: 'wi-1', latestRun: null, latestTestRun: null },
    card,
    new Set(['run-del'])
  );
  assert.equal(refreshedNoRuns.latestRun, null);
  assert.equal(refreshedNoRuns.latestTestRun, null);

  // Background refresh with stale older snapshot preserves newer SSE latestRun & latestTestRun
  const freshStale = {
    id: 'wi-1',
    latestRun: oldRun,
    latestTestRun: oldRun,
  };
  const newerSse = {
    id: 'wi-1',
    latestRun: { ...deletedRun, id: 'run-new' },
    latestTestRun: { ...deletedRun, id: 'run-new' },
  };
  const merged = mergeWorkitemRefreshItem(freshStale, newerSse, new Set());
  assert.equal(merged.latestRun?.id, 'run-new');
  assert.equal(merged.latestTestRun?.id, 'run-new');
});

test('shared formatBytes and parseJsonMeta handle edge inputs safely', async () => {
  const { formatBytes, parseJsonMeta } = await tsImport(
    '../../web/src/utils/format.ts',
    import.meta.url
  );
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(0, { emptyWhenZero: true }), '');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048, { kbDecimals: 0 }), '2 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(2 * 1024 * 1024, { mbDecimals: 2 }), '2.00 MB');
  assert.deepEqual(parseJsonMeta('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonMeta('[1,2]'), {});
  assert.deepEqual(parseJsonMeta('{bad'), {});
});

test('formatLocalPathForCopy strips query/hash/line suffixes while preserving encoded # and Chinese filenames', async () => {
  const { formatLocalPathForCopy } = await tsImport(
    '../../web/src/utils/clipboard.ts',
    import.meta.url
  );
  assert.equal(formatLocalPathForCopy('D:/shots/a.png?v=123'), 'D:\\shots\\a.png');
  assert.equal(formatLocalPathForCopy('file:///D:/src/app.ts#L42'), 'D:\\src\\app.ts');
  assert.equal(formatLocalPathForCopy('D:/src/app.ts:42:8'), 'D:\\src\\app.ts');
  assert.equal(
    formatLocalPathForCopy('file:///D:/shots/bug%231%20%E6%88%AA%E5%9B%BE.png?v=9#top'),
    'D:\\shots\\bug#1 截图.png'
  );
  assert.equal(
    formatLocalPathForCopy('file:///C:/Users/demo/Downloads/FGWH-1341/04-detail-run.png'),
    'C:\\Users\\demo\\Downloads\\FGWH-1341\\04-detail-run.png'
  );
  assert.equal(formatLocalPathForCopy('./shots/01.png?t=1#L10'), './shots/01.png');
  assert.equal(formatLocalPathForCopy('/tmp/my%20shot%232.png:12'), '/tmp/my shot#2.png');
  assert.equal(formatLocalPathForCopy('   '), '');
});

test('buildCopyableBugMarkdown groups mixed-directory screenshots cleanly and preserves single-dir format', async () => {
  const { buildCopyableBugMarkdown } = await tsImport(
    '../../web/src/utils/bugDraft.ts',
    import.meta.url
  );
  // Single directory -> concise inline header
  const single = buildCopyableBugMarkdown({
    subject: '单目录缺陷',
    description: '复现步骤',
    screenshots: [
      { name: '01.png', path: 'D:\\data\\run-assets\\r1\\screenshots\\01.png' },
      { name: '02.png', path: 'D:\\data\\run-assets\\r1\\screenshots\\02.png' },
    ],
  });
  assert.ok(single.includes('### 本地截图清单（目录：`D:\\data\\run-assets\\r1\\screenshots`）'));
  assert.ok(single.includes('- 01.png'));
  assert.ok(single.includes('- 02.png'));

  // Mixed directories (managed screenshotsDir + Worktree) -> grouped per directory without mislabeling
  const mixed = buildCopyableBugMarkdown({
    subject: '混合目录缺陷',
    description: '复现步骤',
    screenshots: [
      { name: '01-managed.png', path: 'D:\\data\\run-assets\\r1\\screenshots\\01-managed.png' },
      { name: '02-wt.png', path: 'D:\\data\\worktrees\\wt1\\02-wt.png' },
    ],
  });
  assert.ok(mixed.includes('**目录：`D:\\data\\run-assets\\r1\\screenshots`**\n- 01-managed.png'));
  assert.ok(mixed.includes('**目录：`D:\\data\\worktrees\\wt1`**\n- 02-wt.png'));
  assert.equal(mixed.includes('### 本地截图清单（目录：'), false);

  // Legacy screenshotNames + worktreePath signature still supported
  const legacy = buildCopyableBugMarkdown({
    subject: '兼容旧入参',
    description: '正文',
    screenshotNames: ['legacy.png'],
    worktreePath: '/tmp/wt',
  });
  assert.ok(legacy.includes('### 本地截图清单（目录：`/tmp/wt`）\n- legacy.png'));
});

test('createPatchWriter.discard drops pending retries and ignores late 404s after run deletion', async () => {
  const first = Promise.withResolvers();
  const calls = [];
  const writer = createPatchWriter(async (id, patch) => {
    calls.push({ id, patch });
    if (calls.length === 1) await first.promise;
  }, '会话补充保存失败');

  const p1 = writer.write('run-del', { user_notes: 'will be deleted' });
  await Promise.resolve();
  const p2 = writer.write('run-del', { user_notes: 'queued second edit' });
  writer.discard('run-del');
  assert.deepEqual(writer.unsaved('run-del'), {});

  // Late 404 from in-flight PATCH must NOT re-queue pending fields or trigger a second request
  first.reject(new Error('404 Not Found'));
  await Promise.all([p1, p2]);
  assert.equal(calls.length, 1);
  assert.deepEqual(writer.unsaved('run-del'), {});
  await writer.flush('run-del');
  assert.equal(calls.length, 1);
});

test('resolveDetailContextScope enforces double-identity and never falls back to shared workitem draft during loading gaps', async () => {
  const { resolveDetailContextScope } = await tsImport(
    '../../web/src/utils/runContext.ts',
    import.meta.url
  );
  const detail = { id: 'wi-1' };
  const runA = { id: 'run-a', workitem_id: 'wi-1', user_notes: 'A' };
  const runB = { id: 'run-b', workitem_id: 'wi-1', user_notes: 'B' };
  const runOtherWi = { id: 'run-x', workitem_id: 'wi-other', user_notes: 'X' };

  // 1. Switching activeRunId from A to B while activeRun still transiently holds A resolves B from taskRuns
  const switched = resolveDetailContextScope(detail, 'run-b', runA, [runB, runA]);
  assert.equal(switched.kind, 'run');
  assert.equal(switched.runId, 'run-b');
  assert.equal(switched.key, 'run:run-b');

  // 2. activeRun belongs to another workitem -> must NOT match even if ID somehow collided
  const mismatchedWi = resolveDetailContextScope(detail, 'run-x', runOtherWi, []);
  assert.equal(mismatchedWi.kind, 'loading');

  // 3. activeRunId set but record not loaded yet -> loading (NEVER falls back to shared workitem)
  const loadingMissing = resolveDetailContextScope(detail, 'run-c', null, [runA]);
  assert.equal(loadingMissing.kind, 'loading');

  // 4. activeRunId momentarily null while taskRuns already contains runs for this workitem -> loading
  const loadingHasRuns = resolveDetailContextScope(detail, null, null, [runA]);
  assert.equal(loadingHasRuns.kind, 'loading');

  // 5. Confirmed 0 runs for detail -> workitem draft scope
  const zeroRuns = resolveDetailContextScope(detail, null, null, []);
  assert.equal(zeroRuns.kind, 'workitem');
  assert.equal(zeroRuns.key, 'wi:wi-1');
});

test('mergeIncomingRunWithLocalContext blocks out-of-order GET/SSE rollback via context_revision and overlays unsaved edits', async () => {
  const { mergeIncomingRunWithLocalContext, hasPendingRunContextSync } = await tsImport(
    '../../web/src/utils/runContext.ts',
    import.meta.url
  );
  const { applyRunUpdateToListItem } = await tsImport(
    '../../web/src/utils/runListSync.ts',
    import.meta.url
  );

  // PATCH succeeded -> local cache is at context_revision 2, writer.unsaved() is now empty
  const prevCache = {
    user_notes: 'new notes v2',
    user_images: [{ filename: 'new.png', name: 'new.png', size: 10, url: '/api/uploads/new.png' }],
    user_attachments: [],
    context_revision: 2,
  };
  // Stale GET/SSE from earlier arrives with context_revision 1 and old notes, but newer status='waiting_review'
  const staleIncoming = {
    id: 'run-1',
    workitem_id: 'wi-1',
    status: 'waiting_review',
    user_notes: 'old notes v1',
    user_images: [],
    user_attachments: [],
    context_revision: 1,
    synced_user_notes: 'old notes v1',
    synced_user_images: '[]',
    synced_user_attachments: '[]',
    updated_at: 2000,
    created_at: 1000,
  };

  const mergedStale = mergeIncomingRunWithLocalContext(prevCache, staleIncoming, {});
  assert.equal(mergedStale.status, 'waiting_review', 'runtime status still updates from incoming snapshot');
  assert.equal(mergedStale.user_notes, 'new notes v2', 'stale revision must NOT revert saved notes');
  assert.equal(mergedStale.user_images.length, 1, 'stale revision must NOT revert saved images');
  assert.equal(mergedStale.context_revision, 2);
  assert.equal(hasPendingRunContextSync(mergedStale), true);

  // Newer revision 3 arrives while user is still typing unsaved v4 -> adopts rev 3 images + overlays unsaved v4 notes
  const newerIncoming = {
    ...staleIncoming,
    user_notes: 'v3',
    user_images: [{ filename: 'img3.png', name: 'img3.png', size: 5, url: '/api/uploads/img3.png' }],
    context_revision: 3,
    synced_user_notes: 'v3',
    synced_user_images: '["img3.png"]',
  };
  const mergedWithUnsaved = mergeIncomingRunWithLocalContext(prevCache, newerIncoming, {
    user_notes: 'v4 typing',
  });
  assert.equal(mergedWithUnsaved.user_notes, 'v4 typing');
  assert.equal(mergedWithUnsaved.user_images[0].filename, 'img3.png');
  assert.equal(mergedWithUnsaved.context_revision, 3);
  assert.equal(hasPendingRunContextSync(mergedWithUnsaved), true);

  // Synced run with matching notes/images/attachments has NO pending sync
  assert.equal(hasPendingRunContextSync(newerIncoming), false);

  // Sidebar list item dynamically reflects latestRun's hasCachedContext over SSE
  const item = { id: 'wi-1', latestRun: null, latestTestRun: null, hasCachedContext: false };
  const updatedItem = applyRunUpdateToListItem(item, newerIncoming);
  assert.equal(updatedItem.hasCachedContext, true);
  const clearedRun = {
    ...newerIncoming,
    user_notes: '',
    user_images: [],
    user_attachments: [],
    context_revision: 4,
  };
  const clearedItem = applyRunUpdateToListItem(updatedItem, clearedRun);
  assert.equal(clearedItem.hasCachedContext, false);
});

test('mergeSameIdRunSnapshots, mergeWorkitemRefreshItem, and evictDeletedRunFromListItem enforce context_revision monotonicity and accurate hasCachedContext', async () => {
  const {
    mergeSameIdRunSnapshots,
    mergeWorkitemRefreshItem,
    evictDeletedRunFromListItem,
  } = await tsImport('../../web/src/utils/runListSync.ts', import.meta.url);

  // 1. Equal updated_at (PATCH /context preserves updated_at): stale rev 1 MUST NOT overwrite saved rev 2
  const runRev2 = {
    id: 'run-ctx',
    workitem_id: 'wi-1',
    status: 'waiting_review',
    user_notes: 'rev 2 notes',
    user_images: [{ filename: 'a.png', name: 'a.png', size: 10, url: '/api/uploads/a.png' }],
    user_attachments: [],
    runtime_revision: 0,
    context_revision: 2,
    verdict_revision: 0,
    test_verdict: '',
    updated_at: 5000,
    created_at: 1000,
  };
  const staleRev1 = {
    ...runRev2,
    user_notes: 'rev 1 old notes',
    user_images: [],
    context_revision: 1,
    updated_at: 5000,
  };
  const kept = mergeSameIdRunSnapshots(runRev2, staleRev1);
  assert.equal(kept, runRev2);
  assert.equal(kept.user_notes, 'rev 2 notes');
  assert.equal(kept.context_revision, 2);

  // 2. Higher updated_at + lower context_revision: adopts newer runtime status while keeping rev 2 context
  const newerStatusOlderCtx = {
    ...staleRev1,
    status: 'completed',
    updated_at: 6000,
  };
  const combined = mergeSameIdRunSnapshots(runRev2, newerStatusOlderCtx);
  assert.equal(combined.status, 'completed');
  assert.equal(combined.updated_at, 6000);
  assert.equal(combined.user_notes, 'rev 2 notes');
  assert.equal(combined.context_revision, 2);

  // 3. Equal updated_at + equal context_revision + higher verdict_revision (PATCH /verdict): adopts newer verdict
  const verdictUpdated = { ...runRev2, test_verdict: 'pass', verdict_revision: 1 };
  const mergedVerdict = mergeSameIdRunSnapshots(runRev2, verdictUpdated);
  assert.equal(mergedVerdict.test_verdict, 'pass');
  assert.equal(mergedVerdict.user_notes, 'rev 2 notes');

  // 4. mergeWorkitemRefreshItem with equal updated_at stale refresh preserves rev 2 and recalculates hasCachedContext
  const oldCard = {
    id: 'wi-1',
    latestRun: runRev2,
    latestTestRun: null,
    hasCachedContext: true,
  };
  const staleFreshCard = {
    id: 'wi-1',
    latestRun: { ...staleRev1, user_notes: '', user_images: [] },
    latestTestRun: null,
    hasCachedContext: false,
  };
  const refreshedCard = mergeWorkitemRefreshItem(staleFreshCard, oldCard, new Set(), false);
  assert.equal(refreshedCard.latestRun?.context_revision, 2);
  assert.equal(refreshedCard.latestRun?.user_notes, 'rev 2 notes');
  assert.equal(refreshedCard.hasCachedContext, true);

  // 5. evictDeletedRunFromListItem clears hasCachedContext when deleting the last run with empty prefs,
  //    and retains true only when workitem_prefs actually has supplements
  const evictedNoPrefs = evictDeletedRunFromListItem(oldCard, 'wi-1', 'run-ctx', [], false);
  assert.equal(evictedNoPrefs.latestRun, null);
  assert.equal(evictedNoPrefs.hasCachedContext, false);

  const evictedWithPrefs = evictDeletedRunFromListItem(oldCard, 'wi-1', 'run-ctx', [], true);
  assert.equal(evictedWithPrefs.latestRun, null);
  assert.equal(evictedWithPrefs.hasCachedContext, true);

  // 6. mergeWorkitemRefreshItem when fresh.latestRun hits recentlyDeletedRunIds honors fallbackHasPrefsSupplements
  const deletedFreshCard = {
    id: 'wi-1',
    latestRun: runRev2,
    latestTestRun: null,
    hasCachedContext: true,
  };
  const delNoPrefs = mergeWorkitemRefreshItem(
    deletedFreshCard,
    oldCard,
    new Set(['run-ctx']),
    false
  );
  assert.equal(delNoPrefs.latestRun, null);
  assert.equal(delNoPrefs.hasCachedContext, false);

  const delWithPrefs = mergeWorkitemRefreshItem(
    deletedFreshCard,
    oldCard,
    new Set(['run-ctx']),
    true
  );
  assert.equal(delWithPrefs.latestRun, null);
  assert.equal(delWithPrefs.hasCachedContext, true);

  // 7. Older updated_at + higher context_revision preserves newer runtime status while adopting newer draft
  const newerRuntimeOlderCtx = {
    ...runRev2,
    status: 'completed',
    updated_at: 8000,
    user_notes: 'rev 1 notes',
    context_revision: 1,
  };
  const olderRuntimeNewerCtx = {
    ...runRev2,
    status: 'running',
    updated_at: 5000,
    user_notes: 'rev 3 notes',
    context_revision: 3,
  };
  const mergedCrossOrder = mergeSameIdRunSnapshots(newerRuntimeOlderCtx, olderRuntimeNewerCtx);
  assert.equal(mergedCrossOrder.status, 'completed');
  assert.equal(mergedCrossOrder.updated_at, 8000);
  assert.equal(mergedCrossOrder.user_notes, 'rev 3 notes');
  assert.equal(mergedCrossOrder.context_revision, 3);

  // 8. Deleting latest run when older run A is outside bounded global allRuns but inside taskRuns restores A + hasCachedContext
  const olderRunOutsideTop100 = {
    ...runRev2,
    id: 'run-old-a',
    updated_at: 1000,
    created_at: 500,
    user_notes: 'historical note on A',
  };
  const remainingAllRuns = []; // A fell outside global top-100
  const remainingTaskRuns = [olderRunOutsideTop100];
  const remainingKnownRuns = [...remainingAllRuns, ...remainingTaskRuns];
  const restoredOlder = evictDeletedRunFromListItem(
    oldCard,
    'wi-1',
    'run-ctx',
    remainingKnownRuns,
    false
  );
  assert.equal(restoredOlder.latestRun?.id, 'run-old-a');
  assert.equal(restoredOlder.hasCachedContext, true);

  // 9. P2-03: After deleting B and restoring A, a stale listWorkitems() refresh still carrying deleted B MUST keep restored A
  const staleRefreshCarryingDeletedB = {
    id: 'wi-1',
    latestRun: runRev2, // run-ctx (deleted B)
    latestTestRun: null,
    hasCachedContext: true,
  };
  const keptRestoredA = mergeWorkitemRefreshItem(
    staleRefreshCarryingDeletedB,
    restoredOlder,
    new Set(['run-ctx']),
    false
  );
  assert.equal(keptRestoredA.latestRun?.id, 'run-old-a');
  assert.equal(keptRestoredA.hasCachedContext, true);
});

test('multi-tab PATCH/SSE race, server verdict_revision 3-axis join, cross-tab first run upsert, and stale listRuns notification safety', async () => {
  const {
    applyUnsavedRunContext,
    extractRunSupplementsDraft,
    mergeConfirmedRunSnapshot,
    reconcileActiveRunIds,
    reconcileAllRunsSnapshot,
    reconcileTaskDetailRuns,
    reconcileTaskRunsFromList,
    resolveDetailContextScope,
    upsertTaskRunList,
  } = await tsImport('../../web/src/utils/runContext.ts', import.meta.url);
  const { observeRunStatusTransition } = await tsImport(
    '../../web/src/utils/runNotification.ts',
    import.meta.url
  );

  const confirmedCache = new Map();
  let displayedRun = null;

  const baseRun = {
    id: 'run-mt',
    workitem_id: 'wi-1',
    workitem_serial: 'MT-1',
    workitem_subject: 'Multi-tab sync',
    runner: 'codex',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'ai/mt-1',
    error_message: '',
    user_notes: 'initial',
    user_images: [],
    user_attachments: [],
    context_revision: 1,
    verdict_revision: 1,
    test_verdict: 'fail',
    test_verdict_source: 'auto',
    updated_at: 5000,
    created_at: 1000,
  };
  confirmedCache.set('run-mt', baseRun);

  // 1. P1-01 multi-tab race: Tab A PATCH rev2 ('A') in flight -> Tab B SSE rev3 ('B') arrives -> Tab A rev2 ACK arrives
  const patchDeferred = Promise.withResolvers();
  const writer = createPatchWriter(
    async (_id, _patch) => patchDeferred.promise,
    {
      errorLabel: '会话补充保存失败',
      onSaved: (id, res) => {
        const nextConfirmed = mergeConfirmedRunSnapshot(confirmedCache.get(id), res.run);
        confirmedCache.set(id, nextConfirmed);
        displayedRun = applyUnsavedRunContext(nextConfirmed, writer.unsaved(id));
      },
    }
  );

  const savePromise = writer.write('run-mt', { user_notes: 'A' });
  await Promise.resolve(); // PATCH rev2 now active

  // T3: Tab B's rev3/'B' arrives over SSE while Tab A's PATCH is still active
  const sseRev3 = { ...baseRun, user_notes: 'B', context_revision: 3 };
  const confirmedAfterSse = mergeConfirmedRunSnapshot(confirmedCache.get('run-mt'), sseRev3);
  confirmedCache.set('run-mt', confirmedAfterSse);
  displayedRun = applyUnsavedRunContext(confirmedAfterSse, writer.unsaved('run-mt'));
  // Confirmed cache MUST stay pure 'B'/rev3 (NOT poisoned with 'A'), while display still shows in-flight 'A'
  assert.equal(confirmedCache.get('run-mt').user_notes, 'B');
  assert.equal(confirmedCache.get('run-mt').context_revision, 3);
  assert.equal(displayedRun.user_notes, 'A');

  // T4: Tab A's rev2/'A' ACK returns -> onSaved fires AFTER entry.active is cleared -> converges cleanly to 'B'/rev3
  patchDeferred.resolve({ run: { ...baseRun, user_notes: 'A', context_revision: 2 } });
  await savePromise;
  assert.deepEqual(writer.unsaved('run-mt'), {});
  assert.equal(confirmedCache.get('run-mt').user_notes, 'B');
  assert.equal(confirmedCache.get('run-mt').context_revision, 3);
  assert.equal(displayedRun.user_notes, 'B');
  assert.equal(displayedRun.context_revision, 3);

  // 2. P2-02 (true positive with EQUAL context_revision=3 & EQUAL updated_at=5000):
  //    Manual PATCH /verdict bumps verdict_revision 1 -> 2 ('pass').
  //    Delayed context PATCH ACK and stale pre-verdict GET BOTH have ctxRev=3, verdictRev=1, updated_at=5000!
  const manualVerdictAck = {
    ...confirmedCache.get('run-mt'),
    test_verdict: 'pass',
    test_verdict_source: 'manual',
    verdict_revision: 2,
  };
  confirmedCache.set(
    'run-mt',
    mergeConfirmedRunSnapshot(confirmedCache.get('run-mt'), manualVerdictAck)
  );
  const delayedContextAck = {
    ...confirmedCache.get('run-mt'),
    test_verdict: 'fail',
    test_verdict_source: 'auto',
    verdict_revision: 1, // older verdict_revision, EQUAL context_revision=3, EQUAL updated_at=5000
  };
  const afterDelayedCtxAck = mergeConfirmedRunSnapshot(
    confirmedCache.get('run-mt'),
    delayedContextAck
  );
  assert.equal(afterDelayedCtxAck, confirmedCache.get('run-mt'));
  assert.equal(afterDelayedCtxAck.test_verdict, 'pass');
  assert.equal(afterDelayedCtxAck.verdict_revision, 2);

  // Concurrent context PATCH (ctxRev=4, verdictRev=1, OLDER runtime status='running' at SAME updated_at=5000!)
  // + confirmed completed run (runtimeRev=5, ctxRev=3, verdictRev=2, updated_at=5000) merges ALL 3 AXES without runtime rollback!
  const completedBase = {
    ...afterDelayedCtxAck,
    status: 'completed',
    summary: 'done summary',
    runtime_revision: 5,
    updated_at: 5000,
    context_revision: 3,
    verdict_revision: 2,
  };
  const concurrentCtxWithStaleRuntime = {
    ...delayedContextAck,
    status: 'running',
    summary: 'stale running summary',
    runtime_revision: 4,
    updated_at: 5000,
    user_notes: 'C from ctx4',
    context_revision: 4,
    verdict_revision: 1,
  };
  const joinedAll3 = mergeConfirmedRunSnapshot(completedBase, concurrentCtxWithStaleRuntime);
  assert.equal(joinedAll3.status, 'completed', 'older runtime_revision at same updated_at must NOT roll back status');
  assert.equal(joinedAll3.summary, 'done summary');
  assert.equal(joinedAll3.runtime_revision, 5);
  assert.equal(joinedAll3.user_notes, 'C from ctx4');
  assert.equal(joinedAll3.context_revision, 4);
  assert.equal(joinedAll3.test_verdict, 'pass');
  assert.equal(joinedAll3.verdict_revision, 2);

  // Even when both snapshots lack runtime_revision (0 vs 0) at EQUAL updated_at=5000, a context-leading snapshot
  // with conflicting runtime status MUST NOT roll back prev's runtime fields!
  const sameTsZeroRevPrev = {
    ...completedBase,
    runtime_revision: 0,
    status: 'completed',
    updated_at: 5000,
    context_revision: 3,
    verdict_revision: 2,
  };
  const sameTsZeroRevIncoming = {
    ...concurrentCtxWithStaleRuntime,
    runtime_revision: 0,
    status: 'running',
    updated_at: 5000,
    context_revision: 4,
    verdict_revision: 1,
  };
  const joinedZeroRev = mergeConfirmedRunSnapshot(sameTsZeroRevPrev, sameTsZeroRevIncoming);
  assert.equal(joinedZeroRev.status, 'completed', 'equal updated_at & equal runtime_revision must preserve prev runtime');
  assert.equal(joinedZeroRev.context_revision, 4);
  assert.equal(joinedZeroRev.verdict_revision, 2);

  // Genuine same-updated_at runtime advance (e.g. preserveUpdatedAt: true worktree cleanup / delivery status)
  // advances runtime_revision 5 -> 6 while preserving higher context_revision & verdict_revision!
  const preserveTsRuntimeAdvance = {
    ...completedBase,
    worktree_path: '',
    runtime_revision: 6,
    updated_at: 5000,
    context_revision: 3,
    verdict_revision: 1,
  };
  const afterRuntimeAdvance = mergeConfirmedRunSnapshot(joinedAll3, preserveTsRuntimeAdvance);
  assert.equal(afterRuntimeAdvance.worktree_path, '');
  assert.equal(afterRuntimeAdvance.runtime_revision, 6);
  assert.equal(afterRuntimeAdvance.user_notes, 'C from ctx4');
  assert.equal(afterRuntimeAdvance.context_revision, 4);
  assert.equal(afterRuntimeAdvance.test_verdict, 'pass');
  assert.equal(afterRuntimeAdvance.verdict_revision, 2);

  // Subsequent manual verdict clear (verdict_revision=3) and update (verdict_revision=4) advance cleanly
  const clearedVerdict = { ...afterRuntimeAdvance, test_verdict: '', verdict_revision: 3 };
  const afterClear = mergeConfirmedRunSnapshot(afterRuntimeAdvance, clearedVerdict);
  assert.equal(afterClear.test_verdict, '');
  assert.equal(afterClear.verdict_revision, 3);
  const nextVerdict = { ...afterClear, test_verdict: 'blocked', verdict_revision: 4 };
  assert.equal(mergeConfirmedRunSnapshot(afterClear, nextVerdict).test_verdict, 'blocked');

  // 3. P2-01: Stale listRuns missing newly started run preserves allRuns, globalRunningIds, AND completion notification
  const sseDone = { ...baseRun, id: 'run-fin', status: 'waiting_review', updated_at: 200 };
  const newlyStarted = { ...baseRun, id: 'run-brand-new', status: 'running', updated_at: 300 };
  confirmedCache.set('run-fin', sseDone);
  confirmedCache.set('run-brand-new', newlyStarted);

  const statusMap = {};
  const notified = new Set();
  observeRunStatusTransition(statusMap, notified, newlyStarted);
  assert.equal(statusMap['run-brand-new'], 'running');

  const staleRunningFromList = { ...baseRun, id: 'run-fin', status: 'running', updated_at: 100 };
  const mergedStaleRun = mergeConfirmedRunSnapshot(
    confirmedCache.get('run-fin'),
    staleRunningFromList
  );
  assert.equal(mergedStaleRun.status, 'waiting_review');

  const reconciledAll = reconcileAllRunsSnapshot({
    prevAllRuns: [newlyStarted, sseDone],
    mergedIncomingRuns: [mergedStaleRun],
    rawIncomingIds: new Set(['run-fin']),
    confirmedCache,
    deletedIds: new Set(['run-deleted']),
    observedAfterStartIds: new Set(['run-brand-new']),
  });
  assert.deepEqual(
    reconciledAll.map((r) => r.id),
    ['run-brand-new', 'run-fin'],
    'stale listRuns must NOT drop newly observed run from allRuns'
  );
  const activeIds = reconcileActiveRunIds({
    incomingActiveIds: ['run-fin', 'run-deleted'],
    mergedRuns: reconciledAll,
    rawRunIds: new Set(['run-fin']),
    prevActiveIds: ['run-fin', 'run-brand-new'],
    confirmedCache,
    deletedIds: new Set(['run-deleted']),
  });
  assert.deepEqual(activeIds, ['run-brand-new']);
  // Pruning statusMap against reconciledAll + activeIds keeps run-brand-new so completion notification fires!
  const seenIds = new Set([...activeIds, ...reconciledAll.map((r) => r.id)]);
  for (const id of Object.keys(statusMap)) {
    if (!seenIds.has(id)) delete statusMap[id];
  }
  const notif = observeRunStatusTransition(statusMap, notified, {
    ...newlyStarted,
    status: 'waiting_review',
    updated_at: 400,
  });
  assert.ok(notif, 'completion notification must still fire after stale listRuns');

  // 4. P1-01: Cross-tab first session created on 0-run task upserts taskRuns, survives stale getWorkitemDetail([]),
  //    and keeps Tab 01 bound to run scope instead of dropping back to shared workitem draft!
  const detail = { id: 'wi-zero' };
  assert.equal(resolveDetailContextScope(detail, null, null, []).kind, 'workitem');
  const crossTabFirstRun = { ...baseRun, id: 'run-first', workitem_id: 'wi-zero', user_notes: 'from tab B' };
  confirmedCache.set(crossTabFirstRun.id, crossTabFirstRun);
  const nextTaskRuns = upsertTaskRunList([], crossTabFirstRun, 'wi-zero');
  assert.equal(nextTaskRuns.length, 1);
  const scopeAfterFirst = resolveDetailContextScope(detail, crossTabFirstRun.id, crossTabFirstRun, nextTaskRuns);
  assert.equal(scopeAfterFirst.kind, 'run');
  assert.equal(scopeAfterFirst.runId, 'run-first');

  // Stale getWorkitemDetail('wi-zero') started BEFORE SSE delivered run-first returns runs: []!
  // Also include an externally deleted old run (observed BEFORE detailStartSeq) that MUST be dropped.
  const externallyDeletedOldRun = { ...baseRun, id: 'run-old-ext-deleted', workitem_id: 'wi-zero', updated_at: 10 };
  const afterStaleDetail = reconcileTaskDetailRuns({
    workitemId: 'wi-zero',
    prevTaskRuns: [crossTabFirstRun, externallyDeletedOldRun],
    mergedIncomingRuns: [],
    rawIncomingIds: new Set(),
    confirmedCache,
    deletedIds: new Set(),
    observedAfterStartIds: new Set(['run-first']),
    overlayUnsaved: (confirmed) => applyUnsavedRunContext(confirmed, { user_notes: 'unsaved local edit' }),
  });
  assert.deepEqual(
    afterStaleDetail.map((r) => r.id),
    ['run-first'],
    'stale getWorkitemDetail([]) must preserve SSE-observed first session and drop externally deleted pre-start runs'
  );
  assert.equal(afterStaleDetail[0].user_notes, 'unsaved local edit');
  const scopeAfterStaleDetail = resolveDetailContextScope(
    detail,
    afterStaleDetail[0].id,
    afterStaleDetail[0],
    afterStaleDetail
  );
  assert.equal(scopeAfterStaleDetail.kind, 'run');
  assert.equal(scopeAfterStaleDetail.runId, 'run-first');

  // reconcileTaskRunsFromList also upserts new runs while preserving older history outside global top-100
  const oldHistRun = { ...baseRun, id: 'run-hist-0', workitem_id: 'wi-zero', updated_at: 50, created_at: 10 };
  const mergedTaskHistory = reconcileTaskRunsFromList(
    [oldHistRun],
    [crossTabFirstRun],
    'wi-zero',
    new Set()
  );
  assert.deepEqual(mergedTaskHistory.map((r) => r.id), ['run-first', 'run-hist-0']);

  // 5. P2-04: Reloading detail on same activeRunId refreshes activeRun to rev2 for both display and modal import
  const rev1Active = { ...crossTabFirstRun, user_notes: 'v1', context_revision: 1 };
  const rev2Reloaded = { ...crossTabFirstRun, user_notes: 'v2 reloaded', context_revision: 2 };
  const scopeReloaded = resolveDetailContextScope(detail, rev2Reloaded.id, rev2Reloaded, [rev2Reloaded]);
  assert.equal(scopeReloaded.kind, 'run');
  assert.equal(extractRunSupplementsDraft(scopeReloaded.run).userNotes, 'v2 reloaded');
  assert.notEqual(rev1Active.user_notes, extractRunSupplementsDraft(scopeReloaded.run).userNotes);
});

test('v0.6.4 frontend state: lossless delta patch merge, V064-02 explicit non-overwriting 409 conflict flow, queue SSE-vs-HTTP reconciliation, and manual screenshot rescan', async () => {
  const {
    applyUnsavedRunContext,
    mergeRunContextPatches,
    reconcileQueueMutationResponse,
    stripNotesFromRunContextPatch,
  } = await tsImport('../../web/src/utils/runContext.ts', import.meta.url);
  const { reconcileRescannedBugScreenshots } = await tsImport(
    '../../web/src/utils/runListSync.ts',
    import.meta.url
  );

  // 1. mergeRunContextPatches preserves original base_user_notes & composes add/remove image deltas cleanly
  const imgX = { filename: 'x.png', name: 'x.png', size: 10, url: '/api/uploads/x.png' };
  const imgY = { filename: 'y.png', name: 'y.png', size: 10, url: '/api/uploads/y.png' };
  const imgZ = { filename: 'z.png', name: 'z.png', size: 10, url: '/api/uploads/z.png' };
  let merged = mergeRunContextPatches(undefined, { user_notes: 'draft 1', base_user_notes: 'orig' });
  merged = mergeRunContextPatches(merged, { user_notes: 'draft 2', base_user_notes: 'draft 1' });
  assert.equal(merged.base_user_notes, 'orig', 'original server baseline must survive sequential edits');
  merged = mergeRunContextPatches(merged, { add_images: [imgY] });
  merged = mergeRunContextPatches(merged, { remove_image_filenames: ['x.png'], add_images: [imgZ] });
  merged = mergeRunContextPatches(merged, { remove_image_filenames: ['y.png'] });
  assert.deepEqual(merged.add_images?.map((i) => i.filename), ['z.png']);
  assert.deepEqual(merged.remove_image_filenames?.sort(), ['x.png', 'y.png']);

  const overlaid = applyUnsavedRunContext(
    { id: 'r1', user_notes: 'orig', user_images: [imgX], user_attachments: [], updated_at: 1, created_at: 1 },
    merged
  );
  assert.equal(overlaid.user_notes, 'draft 2');
  assert.deepEqual(overlaid.user_images.map((i) => i.filename), ['z.png']);

  // 2. V064-02 (Path A & Path B):
  //    - During debounce, SSE updates server cache to 'server B', yet original pre-edit baseline ('orig')
  //      is preserved and sent -> server rejects with HTTP 409!
  //    - On 409 conflict, conflicting `user_notes` is stripped into explicit conflict state BEFORE applying
  //      server latest; subsequent unrelated image upload (`add_images`) + `flush()` succeeds WITHOUT
  //      auto-overwriting 'server B'! Only explicit user 'keep_local' resolution overwrites.
  let serverNotes = 'server B';
  const sentPatches = [];
  const conflicts = {};
  let appliedServerRun = null;

  const conflictWriter = createPatchWriter(
    async (_id, patch) => {
      sentPatches.push({ ...patch });
      if (
        patch.user_notes !== undefined &&
        patch.base_user_notes !== undefined &&
        patch.base_user_notes !== serverNotes
      ) {
        const err = new Error('conflict');
        err.status = 409;
        err.data = { conflict: true, run: { id: 'r1', user_notes: serverNotes } };
        throw err;
      }
      if (patch.user_notes !== undefined) {
        serverNotes = patch.user_notes;
      }
      return { ok: true, run: { id: 'r1', user_notes: serverNotes } };
    },
    {
      mergePatches: mergeRunContextPatches,
      onError: (id, error, failedPatch, newerPending) => {
        if (error?.status === 409 && error?.data?.conflict && error?.data?.run) {
          const latestRun = error.data.run;
          conflicts[id] = {
            localNotes: newerPending?.user_notes ?? failedPatch.user_notes ?? '',
            serverNotes: latestRun.user_notes || '',
          };
          const failedNonText = stripNotesFromRunContextPatch(failedPatch);
          const newerNonText = stripNotesFromRunContextPatch(newerPending);
          const replacePending =
            failedNonText && newerNonText
              ? mergeRunContextPatches(failedNonText, newerNonText)
              : newerNonText || failedNonText;
          return {
            replacePending,
            afterReplace: () => {
              // At this moment, unsaved(id) MUST already be stripped of conflicting text
              assert.equal(conflictWriter.unsaved(id).user_notes, undefined);
              appliedServerRun = latestRun;
            },
          };
        }
        return undefined;
      },
    }
  );

  // Debounce captured base='orig' BEFORE SSE arrived with 'server B' -> triggers 409!
  await assert.rejects(
    conflictWriter.write('r1', { user_notes: 'local A', base_user_notes: 'orig' }),
    /conflict/
  );
  assert.equal(serverNotes, 'server B', '409 conflict must NEVER overwrite server text');
  assert.deepEqual(conflicts.r1, { localNotes: 'local A', serverNotes: 'server B' });
  assert.equal(appliedServerRun?.user_notes, 'server B');
  assert.deepEqual(conflictWriter.unsaved('r1'), {}, 'conflicting notes must NOT linger in auto-retry queue');

  // Unrelated image upload + flush AFTER 409 MUST save image cleanly WITHOUT rewriting conflicting text!
  await conflictWriter.write('r1', { add_images: [imgY] });
  await conflictWriter.flush('r1');
  assert.equal(serverNotes, 'server B', 'unrelated image upload/flush after 409 must NOT overwrite server text');
  assert.equal(sentPatches.length, 2);
  assert.equal(sentPatches[1].user_notes, undefined);
  assert.deepEqual(sentPatches[1].add_images?.map((i) => i.filename), ['y.png']);

  // Explicit user confirmation ("保留我的草稿并保存") clears conflict and writes with latest server baseline
  const chosenLocal = conflicts.r1.localNotes;
  const latestBase = conflicts.r1.serverNotes;
  delete conflicts.r1;
  await conflictWriter.write('r1', { user_notes: chosenLocal, base_user_notes: latestBase });
  assert.equal(serverNotes, 'local A');

  // 2b. R2-06: Image delta queued BEFORE an in-flight text PATCH returns 409 MUST persist independently
  //     (even if user later chooses "采用云端最新内容" and refreshes without further edits!)
  let serverNotes2 = 'server B2';
  const serverImages2 = [];
  let releaseFirstTextPatch;
  const firstTextStarted = new Promise((resolve) => {
    releaseFirstTextPatch = resolve;
  });
  let unblockFirstText;
  const firstTextGate = new Promise((resolve) => {
    unblockFirstText = resolve;
  });
  let callIdx = 0;
  const bgErrors = [];
  const sentPatches2 = [];

  const pre409Writer = createPatchWriter(
    async (_id, patch) => {
      callIdx += 1;
      sentPatches2.push({ ...patch });
      if (callIdx === 1) {
        releaseFirstTextPatch();
        await firstTextGate;
        const err = new Error('conflict');
        err.status = 409;
        err.data = { conflict: true, run: { id: 'r2', user_notes: serverNotes2 } };
        throw err;
      }
      if (patch.user_notes !== undefined) {
        serverNotes2 = patch.user_notes;
      }
      for (const img of patch.add_images || []) {
        serverImages2.push(img.filename);
      }
      return { ok: true, run: { id: 'r2', user_notes: serverNotes2 } };
    },
    {
      mergePatches: mergeRunContextPatches,
      onError: (_id, error, failedPatch, newerPending) => {
        if (error?.status === 409 && error?.data?.conflict && error?.data?.run) {
          const failedNonText = stripNotesFromRunContextPatch(failedPatch);
          const newerNonText = stripNotesFromRunContextPatch(newerPending);
          const replacePending =
            failedNonText && newerNonText
              ? mergeRunContextPatches(failedNonText, newerNonText)
              : newerNonText || failedNonText;
          return {
            replacePending,
            retryReplacedPending: Boolean(replacePending),
          };
        }
        return undefined;
      },
      onBackgroundError: (_id, err) => {
        bgErrors.push(err);
      },
    }
  );

  // T1: start text PATCH
  const pText = pre409Writer.write('r2', { user_notes: 'local A2', base_user_notes: 'orig2' });
  await firstTextStarted;
  // T2: before text PATCH settles, image upload completes and enqueues into writer
  const pImg = pre409Writer.write('r2', { add_images: [imgZ] });
  // T3: text PATCH resolves with 409
  unblockFirstText();
  await assert.rejects(pText, /conflict/);
  await assert.rejects(pImg, /conflict/);
  // T4: wait a tick for microtask background flush of non-text delta
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bgErrors.length, 0);
  assert.equal(serverNotes2, 'server B2', 'server text must NOT be overwritten');
  assert.deepEqual(
    serverImages2,
    ['z.png'],
    'R2-06: image queued BEFORE 409 MUST persist independently without waiting for user to keep local text'
  );
  assert.equal(sentPatches2.length, 2);
  assert.equal(sentPatches2[1].user_notes, undefined);
  assert.deepEqual(pre409Writer.unsaved('r2'), {});

  // 2c. P2-13: Generic writer caps automatic background retries (default 1) so repeated onError
  //     returning `retryReplacedPending: true` NEVER causes an infinite loop and invokes onBackgroundError once.
  let cappedCalls = 0;
  const cappedBgErrors = [];
  const cappedWriter = createPatchWriter(
    async () => {
      cappedCalls += 1;
      throw new Error(`always-fail-${cappedCalls}`);
    },
    {
      mergePatches: mergeRunContextPatches,
      onError: (_id, _err, failed) => ({
        replacePending: failed,
        retryReplacedPending: true,
      }),
      onBackgroundError: (_id, err) => {
        cappedBgErrors.push(err);
      },
    }
  );
  await assert.rejects(cappedWriter.write('r-cap', { add_images: [imgX] }), /always-fail-1/);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(cappedCalls, 2, 'must perform 1 initial attempt + at most 1 automatic background retry');
  assert.equal(cappedBgErrors.length, 1, 'onBackgroundError fires once on background retry failure');

  // 3. Queue HTTP vs SSE race: stale HTTP response [A] arriving after SSE drained to [] keeps [] and requests resync
  const snapBefore = { runId: 'r1', queue: [] };
  const snapLatest = { runId: 'r1', queue: [] }; // distinct object ref from newer SSE queue_update
  const rec = reconcileQueueMutationResponse({
    runId: 'r1',
    responseQueue: [{ id: 'q-A', message: 'already consumed', createdAt: 1 }],
    snapshotBeforeRequest: snapBefore,
    latestSnapshot: snapLatest,
  });
  assert.deepEqual(rec.queue, []);
  assert.equal(rec.shouldResync, true);

  // 4. Manual screenshot rescan preserves user exclusion, leaves new shots unchecked, and flags modified files
  const prevShots = [
    { name: 'a.png', path: '/s/a.png', size: 100, mtime: 1000, previewUrl: '/1', canEmbedBase64: true },
    { name: 'b.png', path: '/s/b.png', size: 100, mtime: 1000, previewUrl: '/2', canEmbedBase64: true },
    { name: 'gone.png', path: '/s/gone.png', size: 100, mtime: 1000, previewUrl: '/3', canEmbedBase64: true },
  ];
  // User manually unchecked b.png, kept a.png and gone.png
  const nextShots = [
    { name: 'a.png', path: '/s/a.png', size: 220, mtime: 2000, previewUrl: '/1', canEmbedBase64: true },
    { name: 'b.png', path: '/s/b.png', size: 100, mtime: 1000, previewUrl: '/2', canEmbedBase64: true },
    { name: 'new.png', path: '/s/new.png', size: 150, mtime: 3000, previewUrl: '/4', canEmbedBase64: true },
  ];
  const rescan = reconcileRescannedBugScreenshots({
    prevScreenshots: prevShots,
    prevSelectedPaths: ['/s/a.png', '/s/gone.png'],
    nextScreenshots: nextShots,
  });
  assert.deepEqual(rescan.nextSelectedPaths, ['/s/a.png'], 'excluded b.png & new.png must NOT be auto-checked');
  assert.equal(rescan.newShotsCount, 1);
  assert.equal(rescan.removedSelectedCount, 1);
  assert.deepEqual(rescan.changedSelectedNames, ['a.png']);
});

test('P1-06: resolveEffectiveReviewExecutionMode honors user click > async saved prefs > same-run banner > verify default', async () => {
  const { resolveEffectiveReviewExecutionMode } = await tsImport(
    '../../web/src/components/diff/deliveryHelpers.ts',
    import.meta.url
  );
  const bannerStaticOtherRun = {
    run_id: 'run-old',
    meta: JSON.stringify({ isCrossBanner: true, reviewExecutionMode: 'static' }),
  };
  const bannerStaticSameRun = {
    run_id: 'run-1',
    meta: JSON.stringify({ isCrossBanner: true, reviewExecutionMode: 'static' }),
  };
  const bannerVerifySameRun = {
    run_id: 'run-1',
    meta: JSON.stringify({ isCrossBanner: true, reviewExecutionMode: 'verify' }),
  };

  // 1. Default without prefs or same-run banner is 'verify' (ignores other run's banner!)
  assert.equal(
    resolveEffectiveReviewExecutionMode({
      runId: 'run-1',
      userOverride: null,
      savedPrefMode: undefined,
      events: [bannerStaticOtherRun],
    }),
    'verify'
  );

  // 2. Async workitemPrefs arriving with 'static' overrides default AND overrides same-run verify banner
  assert.equal(
    resolveEffectiveReviewExecutionMode({
      runId: 'run-1',
      userOverride: null,
      savedPrefMode: 'static',
      events: [bannerVerifySameRun],
    }),
    'static'
  );

  // 3. Saved 'verify' preference MUST NOT be overwritten by an older 'static' banner
  assert.equal(
    resolveEffectiveReviewExecutionMode({
      runId: 'run-1',
      userOverride: null,
      savedPrefMode: 'verify',
      events: [bannerStaticSameRun],
    }),
    'verify'
  );

  // 4. Without savedPrefMode, same-run historical banner is honored
  assert.equal(
    resolveEffectiveReviewExecutionMode({
      runId: 'run-1',
      userOverride: null,
      savedPrefMode: undefined,
      events: [bannerStaticSameRun],
    }),
    'static'
  );

  // 5. Explicit in-session user click takes highest priority over saved prefs and banners
  assert.equal(
    resolveEffectiveReviewExecutionMode({
      runId: 'run-1',
      userOverride: 'verify',
      savedPrefMode: 'static',
      events: [bannerStaticSameRun],
    }),
    'verify'
  );
});

test('normalizeWindowsMarkdownLinkPaths normalizes drive, relative, UNC, parenthesized, and titled paths while preserving URLs and code', async () => {
  const { normalizeWindowsMarkdownLinkPaths } = await tsImport(
    '../../web/src/utils/markdownLinks.ts',
    import.meta.url
  );

  // 1. Windows drive path with dot-prefixed segments
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[查看截图](D:\\app\\.data\\run-assets\\r1\\screenshots\\a_b.png)'),
    '[查看截图](D:/app/.data/run-assets/r1/screenshots/a_b.png)'
  );

  // 2. Relative `.data\...` and `screenshots\...` paths
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[查看](.data\\run-assets\\r1\\screenshots\\a.png) 和 ![图](screenshots\\shot_1.png)'),
    '[查看](.data/run-assets/r1/screenshots/a.png) 和 ![图](screenshots/shot_1.png)'
  );

  // 3. Relative `.\` and `..\` paths
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[a](.\\screenshots\\foo.png) [b](..\\shots\\bar.png)'),
    '[a](./screenshots/foo.png) [b](../shots/bar.png)'
  );

  // 4. UNC path
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[共享截图](\\\\server\\share\\screenshots\\a.png)'),
    '[共享截图](//server/share/screenshots/a.png)'
  );

  // 5. Path containing balanced parentheses
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[查看截图](D:\\old\\.data\\run-assets\\r1\\screenshots\\shot(1).png)'),
    '[查看截图](D:/old/.data/run-assets/r1/screenshots/shot(1).png)'
  );

  // 6. Standard quoted & parenthesized titles preserved verbatim (including backslashes inside titles)
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[查看截图](screenshots\\foo.png "截图 \\"标题\\"")'),
    '[查看截图](screenshots/foo.png "截图 \\"标题\\"")'
  );
  assert.equal(
    normalizeWindowsMarkdownLinkPaths("[查看](screenshots\\foo.png '截图\\说明')"),
    "[查看](screenshots/foo.png '截图\\说明')"
  );
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[查看](screenshots\\foo.png (截图\\说明))'),
    '[查看](screenshots/foo.png (截图\\说明))'
  );

  // 7. Angle-bracket destination with quoted and parenthesized titles
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[查看](<D:\\old\\.data\\run-assets\\r1\\my shot.png> "标题")'),
    '[查看](<D:/old/.data/run-assets/r1/my shot.png> "标题")'
  );
  assert.equal(
    normalizeWindowsMarkdownLinkPaths('[查看](<D:\\old\\.data\\run-assets\\r1\\my shot.png> (标题))'),
    '[查看](<D:/old/.data/run-assets/r1/my shot.png> (标题))'
  );

  // 8. https:// URLs, inline code spans, and fenced code blocks stay untouched
  const preserved = [
    '[官网](https://example.com/a\\b)',
    '行内代码 `[查看](D:\\app\\.data\\a.png)` 不变',
    '```md',
    '[代码块](D:\\app\\.data\\a.png)',
    '```',
  ].join('\n');
  assert.equal(normalizeWindowsMarkdownLinkPaths(preserved), preserved);
});

test('formatAvatarInitial produces a single non-wrapping avatar character for Chinese, Latin, and annotated display names', async () => {
  const { formatAvatarInitial } = await tsImport('../../web/src/utils/format.ts', import.meta.url);
  assert.equal(formatAvatarInitial('张宝艺'), '艺');
  assert.equal(formatAvatarInitial('李四'), '四');
  assert.equal(formatAvatarInitial('我'), '我');
  assert.equal(formatAvatarInitial('系统'), '系');
  assert.equal(formatAvatarInitial('Alex (演示模式)'), 'A');
  assert.equal(formatAvatarInitial('john.doe（外部）'), 'J');
  assert.equal(formatAvatarInitial('   ', 'U'), 'U');
  assert.equal(formatAvatarInitial(undefined), '?');
});

test('stepMobileScrollHide auto-hides on mobile downward scroll, resists layout-resize & iOS overscroll bounce, and respects focus', async () => {
  const { createMobileScrollHideState, stepMobileScrollHide } = await tsImport(
    '../../web/src/utils/mobileScrollHide.ts',
    import.meta.url
  );
  let state = createMobileScrollHideState(false);

  // First sample initializes scrollTop without changing state
  let r = stepMobileScrollHide(state, {
    scrollTop: 0,
    scrollHeight: 1600,
    clientHeight: 500,
    now: 1000,
    isMobile: true,
  });
  state = r.next;
  assert.equal(r.changed, false);
  assert.equal(state.collapsed, false);

  // Downward scroll past threshold (> 28px & scrollTop > 24) collapses composer
  r = stepMobileScrollHide(state, {
    scrollTop: 80,
    scrollHeight: 1600,
    clientHeight: 500,
    now: 1100,
    isMobile: true,
  });
  state = r.next;
  assert.equal(r.changed, true);
  assert.equal(state.collapsed, true);

  // Immediate resize-induced scroll delta during 320ms cooldown MUST NOT flicker back open
  r = stepMobileScrollHide(state, {
    scrollTop: 20,
    scrollHeight: 1600,
    clientHeight: 680,
    now: 1200,
    isMobile: true,
  });
  state = r.next;
  assert.equal(r.changed, false);
  assert.equal(state.collapsed, true);

  // iOS rubber-band overscroll past bottom (scrollTop > maxScrollTop) then bouncing back to maxScrollTop MUST NOT reopen
  r = stepMobileScrollHide(state, {
    scrollTop: 1000, // maxScrollTop = 920
    scrollHeight: 1600,
    clientHeight: 680,
    now: 1600,
    isMobile: true,
  });
  state = r.next;
  r = stepMobileScrollHide(state, {
    scrollTop: 920,
    scrollHeight: 1600,
    clientHeight: 680,
    now: 1660,
    isMobile: true,
  });
  state = r.next;
  assert.equal(state.collapsed, true);

  // Genuine upward scroll >= 36px after cooldown reveals composer
  r = stepMobileScrollHide(state, {
    scrollTop: 870,
    scrollHeight: 1600,
    clientHeight: 680,
    now: 1700,
    isMobile: true,
  });
  state = r.next;
  assert.equal(r.changed, true);
  assert.equal(state.collapsed, false);

  // Focused input never collapses on scroll down
  r = stepMobileScrollHide(state, {
    scrollTop: 960,
    scrollHeight: 1600,
    clientHeight: 680,
    now: 2200,
    isMobile: true,
    isFocused: true,
  });
  state = r.next;
  assert.equal(state.collapsed, false);

  // Programmatic scroll jump (e.g. tab restore / anchor scrollIntoView / older events load) never auto-hides
  r = stepMobileScrollHide(state, {
    scrollTop: 1200,
    scrollHeight: 2000,
    clientHeight: 680,
    now: 2400,
    isMobile: true,
    programmatic: true,
  });
  state = r.next;
  assert.equal(r.changed, false);
  assert.equal(state.collapsed, false);

  // Desktop viewport always forces collapsed = false
  r = stepMobileScrollHide({ ...state, collapsed: true }, {
    scrollTop: 400,
    scrollHeight: 1600,
    clientHeight: 680,
    now: 2500,
    isMobile: false,
  });
  assert.equal(r.changed, true);
  assert.equal(r.next.collapsed, false);
});

test('updateNotification helpers handle strict SemVer, release dedupe keys, snooze/dismiss gating, cross-tab desktop locks, storage sync, safe post-upgrade detection, and coordinator sequencing', async () => {
  const {
    buildUpdateDesktopNotification,
    compareSemverStrict,
    createUpdateCheckCoordinator,
    DESKTOP_NOTIFICATIONS_STORAGE,
    detectUpgradedVersion,
    DISMISSED_UPDATE_KEY_STORAGE,
    getUpdateNotificationKey,
    hasNotifiedUpdateKey,
    isUpdateJobBusy,
    MAX_NOTIFIED_UPDATE_KEYS,
    readNotifiedUpdateKeys,
    recordNotifiedUpdateKey,
    resolveNotificationStorageSync,
    shouldShowUpdateBanner,
    startBusyUpdateRecoveryPolling,
    tryDispatchUpdateDesktopNotification,
    UPDATE_ERROR_COOLDOWN_MS,
  } = await tsImport('../../web/src/utils/updateNotification.ts', import.meta.url);

  // P2-02: Strict SemVer 2.0.0 alignment (numeric prerelease idents & malformed rejection, single v prefix only)
  assert.equal(compareSemverStrict('0.6.16', '0.6.15'), 1);
  assert.equal(compareSemverStrict('v0.6.15', '0.6.15'), 0);
  assert.equal(compareSemverStrict('vv0.6.16', '0.6.15'), null);
  assert.equal(compareSemverStrict('0.6.15', '0.6.15-beta.1'), 1);
  assert.equal(compareSemverStrict('0.6.16-beta.10', '0.6.16-beta.2'), 1);
  assert.equal(compareSemverStrict('0.6.16-beta.2', '0.6.16-beta.10'), -1);
  assert.equal(compareSemverStrict('0.6.16invalid', '0.6.15'), null);
  assert.equal(compareSemverStrict('0.6.14', '0.6.15'), -1);

  const baseInfo = {
    configured: true,
    githubRepo: 'zby909/codeup-auto',
    branch: 'main',
    repoUrl: 'https://github.com/zby909/codeup-auto',
    releasesUrl: 'https://github.com/zby909/codeup-auto/releases',
    installMode: 'archive',
    canAutoRestart: true,
    prebuiltReady: true,
    prebuiltUrl: '',
    prebuiltSha256: '',
    prebuiltSizeBytes: 0,
    currentVersion: '0.6.15',
    currentCommit: 'aaaaaaa',
    currentCommitShort: 'aaaaaaa',
    latestVersion: '0.6.16',
    latestCommit: 'bbbbbbb1234',
    latestCommitShort: 'bbbbbbb',
    latestCommitDate: '2026-12-30T02:00:00Z',
    latestCommitMessage: 'feat(web): add update notification banner\n\ndetails here',
    hasUpdate: true,
    isDowngradeTarget: false,
    aheadCount: 0,
    behindCount: 2,
    commits: [],
    checkedAt: Date.now(),
  };

  const key = getUpdateNotificationKey(baseInfo);
  assert.equal(key, '0.6.16|bbbbbbb');
  assert.equal(getUpdateNotificationKey({ ...baseInfo, hasUpdate: false }), '');
  assert.equal(getUpdateNotificationKey({ ...baseInfo, isDowngradeTarget: true }), '');
  assert.equal(getUpdateNotificationKey({ ...baseInfo, error: 'network fail' }), '');
  assert.equal(isUpdateJobBusy({ phase: 'downloading' }), true);
  assert.equal(isUpdateJobBusy({ phase: 'idle' }), false);

  assert.equal(
    shouldShowUpdateBanner({
      info: baseInfo,
      dismissedKey: '',
      sessionDismissedKey: '',
      modalOpen: false,
      isUpdateBusy: false,
    }),
    true
  );
  // Session snooze hides for current session
  assert.equal(
    shouldShowUpdateBanner({
      info: baseInfo,
      dismissedKey: '',
      sessionDismissedKey: key,
      modalOpen: false,
      isUpdateBusy: false,
    }),
    false
  );
  // Dismissing v0.6.16 suppresses v0.6.16, but a newer v0.6.17 automatically shows again
  assert.equal(
    shouldShowUpdateBanner({
      info: baseInfo,
      dismissedKey: key,
      sessionDismissedKey: '',
      modalOpen: false,
      isUpdateBusy: false,
    }),
    false
  );
  assert.equal(
    shouldShowUpdateBanner({
      info: { ...baseInfo, latestVersion: '0.6.17', latestCommitShort: 'ccccccc' },
      dismissedKey: key,
      sessionDismissedKey: '',
      modalOpen: false,
      isUpdateBusy: false,
    }),
    true
  );
  // Hidden while overlay is open or update job is busy
  assert.equal(
    shouldShowUpdateBanner({
      info: baseInfo,
      dismissedKey: '',
      sessionDismissedKey: '',
      modalOpen: true,
      isUpdateBusy: false,
    }),
    false
  );
  assert.equal(
    shouldShowUpdateBanner({
      info: baseInfo,
      dismissedKey: '',
      sessionDismissedKey: '',
      modalOpen: false,
      isUpdateBusy: true,
    }),
    false
  );

  // Desktop notification payload
  const payload = buildUpdateDesktopNotification(baseInfo);
  assert.ok(payload);
  assert.equal(payload.title, 'Codeup Auto 发现新版本 v0.6.16');
  assert.match(payload.body, /v0\.6\.15 → v0\.6\.16/);
  assert.match(payload.body, /支持预编译秒更/);
  assert.match(payload.body, /feat\(web\): add update notification banner/);
  assert.equal(payload.tag, 'codeup-update-0.6.16|bbbbbbb');

  // Same-version rolling commit notification
  const rollingPayload = buildUpdateDesktopNotification({
    ...baseInfo,
    latestVersion: '0.6.15',
    latestCommitShort: 'ddddddd',
    behindCount: 1,
  });
  assert.ok(rollingPayload);
  assert.equal(rollingPayload.title, 'Codeup Auto 有新更新 (ddddddd)');

  // P2-01: Post-upgrade detection blocks busy, needsManualRestart, failed, vv-prefixed, and malformed versions
  // and only sets `completedCheck: true` on valid settled responses
  assert.deepEqual(detectUpgradedVersion({ currentVersion: '0.6.15' }, { phase: 'idle' }, ''), {
    upgraded: false,
    shouldPersist: true,
    completedCheck: true,
    nextStoredVersion: '0.6.15',
  });
  assert.deepEqual(
    detectUpgradedVersion({ currentVersion: '0.6.16' }, { phase: 'completed', needsManualRestart: true }, '0.6.15'),
    { upgraded: false, shouldPersist: false, completedCheck: false, nextStoredVersion: '0.6.15' }
  );
  assert.deepEqual(
    detectUpgradedVersion({ currentVersion: '0.6.16' }, { phase: 'downloading' }, '0.6.15'),
    { upgraded: false, shouldPersist: false, completedCheck: false, nextStoredVersion: '0.6.15' }
  );
  assert.deepEqual(
    detectUpgradedVersion({ currentVersion: '0.6.16' }, { phase: 'failed' }, '0.6.15'),
    { upgraded: false, shouldPersist: false, completedCheck: false, nextStoredVersion: '0.6.15' }
  );
  assert.deepEqual(
    detectUpgradedVersion({ currentVersion: '0.6.16invalid' }, { phase: 'idle' }, '0.6.15'),
    { upgraded: false, shouldPersist: false, completedCheck: false, nextStoredVersion: '0.6.15' }
  );
  assert.deepEqual(
    detectUpgradedVersion({ currentVersion: 'vv0.6.16' }, { phase: 'idle' }, '0.6.15'),
    { upgraded: false, shouldPersist: false, completedCheck: false, nextStoredVersion: '0.6.15' }
  );
  assert.deepEqual(
    detectUpgradedVersion({ currentVersion: '0.6.16-beta.10' }, { phase: 'idle' }, '0.6.16-beta.2'),
    { upgraded: true, shouldPersist: true, completedCheck: true, nextStoredVersion: '0.6.16-beta.10' }
  );
  assert.deepEqual(
    detectUpgradedVersion({ currentVersion: '0.6.16' }, { phase: 'idle' }, '0.6.15'),
    { upgraded: true, shouldPersist: true, completedCheck: true, nextStoredVersion: '0.6.16' }
  );

  // P1-02: Bounded notified history (31st entry evicts 1st) + failure rollback + lock parameter/null-lock verification
  const mem = new Map([[DESKTOP_NOTIFICATIONS_STORAGE, 'true']]);
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
  };
  for (let i = 1; i <= MAX_NOTIFIED_UPDATE_KEYS + 1; i++) {
    recordNotifiedUpdateKey(storage, `H-${i}`);
  }
  const hist = readNotifiedUpdateKeys(storage);
  assert.equal(hist.length, MAX_NOTIFIED_UPDATE_KEYS);
  assert.equal(hist.includes('H-1'), false, '31st entry must evict oldest H-1');
  assert.equal(hist.includes(`H-${MAX_NOTIFIED_UPDATE_KEYS + 1}`), true);
  assert.equal(hasNotifiedUpdateKey(storage, 'H-2'), true);

  // P2-04: Async Web Lock race with concurrent localStorage.clear():
  // Opt-in starts as 'true', lock callback suspends, another tab runs clear(), then lock resumes -> MUST NOT fire
  const raceClearMem = new Map([[DESKTOP_NOTIFICATIONS_STORAGE, 'true']]);
  const raceClearStorage = {
    getItem: (k) => (raceClearMem.has(k) ? raceClearMem.get(k) : null),
    setItem: (k, v) => { raceClearMem.set(k, String(v)); },
  };
  let releaseClearLock;
  const suspendedLockReady = new Promise((resolve) => {
    releaseClearLock = resolve;
  });
  let lockEntered;
  const enteredPromise = new Promise((resolve) => {
    lockEntered = resolve;
  });
  const suspendingLocks = {
    request: async (_name, _opts, cb) => {
      lockEntered();
      await suspendedLockReady;
      return cb({ name: _name });
    },
  };
  let clearedCount = 0;
  const clearedPromise = tryDispatchUpdateDesktopNotification({
    info: baseInfo,
    job: { phase: 'idle' },
    allowDesktopNotify: true,
    isModalOpen: false,
    notificationsEnabled: true,
    permission: 'granted',
    storage: raceClearStorage,
    locks: suspendingLocks,
    createNotification: () => { clearedCount++; },
  });
  await enteredPromise;
  // Simulate another tab calling localStorage.clear() while lock callback is suspended
  raceClearMem.clear();
  releaseClearLock();
  const clearedRes = await clearedPromise;
  assert.equal(clearedRes, false);
  assert.equal(clearedCount, 0);
  assert.equal(hasNotifiedUpdateKey(raceClearStorage, key), false);

  // Construction throw must NOT mark key as notified, allowing subsequent retry to succeed
  let createdCount = 0;
  const failedAttempt = await tryDispatchUpdateDesktopNotification({
    info: baseInfo,
    job: { phase: 'idle' },
    allowDesktopNotify: true,
    isModalOpen: false,
    notificationsEnabled: true,
    permission: 'granted',
    storage,
    createNotification: () => {
      throw new Error('notification blocked');
    },
  });
  assert.equal(failedAttempt, false);
  assert.equal(hasNotifiedUpdateKey(storage, key), false);

  // Busy job blocks desktop notification
  const busyAttempt = await tryDispatchUpdateDesktopNotification({
    info: baseInfo,
    job: { phase: 'building' },
    allowDesktopNotify: true,
    isModalOpen: false,
    notificationsEnabled: true,
    permission: 'granted',
    storage,
    createNotification: () => { createdCount++; },
  });
  assert.equal(busyAttempt, false);
  assert.equal(createdCount, 0);

  // Null Web Lock (`ifAvailable: true` when held by another tab) rejects dispatch cleanly
  const lockCalls = [];
  const heldLocks = {
    request: async (name, opts, cb) => {
      lockCalls.push({ name, opts });
      return cb(null);
    },
  };
  const nullLockRes = await tryDispatchUpdateDesktopNotification({
    info: baseInfo,
    job: { phase: 'idle' },
    allowDesktopNotify: true,
    isModalOpen: false,
    notificationsEnabled: true,
    permission: 'granted',
    storage,
    locks: heldLocks,
    createNotification: () => { createdCount++; },
  });
  assert.equal(nullLockRes, false);
  assert.equal(createdCount, 0);
  assert.equal(lockCalls.length, 1);
  assert.equal(lockCalls[0].name, 'codeup-update-desktop-notify');
  assert.deepEqual(lockCalls[0].opts, { ifAvailable: true });

  // Async Web Lock serialization: two concurrent tabs enter lock request asynchronously -> strictly 1 fires
  let asyncLockHeld = false;
  let asyncLockCalls = 0;
  const asyncLocks = {
    request: async (_name, _opts, cb) => {
      asyncLockCalls++;
      if (asyncLockHeld) return cb(null);
      asyncLockHeld = true;
      await Promise.resolve();
      try {
        return await cb({ name: _name });
      } finally {
        asyncLockHeld = false;
      }
    },
  };
  const [tabA, tabB] = await Promise.all([
    tryDispatchUpdateDesktopNotification({
      info: baseInfo,
      job: { phase: 'idle' },
      allowDesktopNotify: true,
      isModalOpen: false,
      notificationsEnabled: true,
      permission: 'granted',
      storage,
      locks: asyncLocks,
      createNotification: () => { createdCount++; },
    }),
    tryDispatchUpdateDesktopNotification({
      info: baseInfo,
      job: { phase: 'idle' },
      allowDesktopNotify: true,
      isModalOpen: false,
      notificationsEnabled: true,
      permission: 'granted',
      storage,
      locks: asyncLocks,
      createNotification: () => { createdCount++; },
    }),
  ]);
  assert.equal(asyncLockCalls, 2);
  assert.equal(createdCount, 1);
  assert.equal(Number(tabA) + Number(tabB), 1);
  assert.equal(hasNotifiedUpdateKey(storage, key), true);

  // P2-04: Cross-tab storage sync handles dismiss, notification toggle, and localStorage.clear()
  assert.deepEqual(resolveNotificationStorageSync(DISMISSED_UPDATE_KEY_STORAGE, key, 'granted'), {
    dismissedUpdateKey: key,
  });
  assert.deepEqual(resolveNotificationStorageSync(DESKTOP_NOTIFICATIONS_STORAGE, 'false', 'granted'), {
    notificationsEnabled: false,
  });
  assert.deepEqual(resolveNotificationStorageSync(DESKTOP_NOTIFICATIONS_STORAGE, 'true', 'granted'), {
    notificationsEnabled: true,
  });
  assert.deepEqual(resolveNotificationStorageSync(DESKTOP_NOTIFICATIONS_STORAGE, 'true', 'denied'), {
    notificationsEnabled: false,
  });
  assert.deepEqual(resolveNotificationStorageSync(null, null, 'granted'), {
    dismissedUpdateKey: '',
    notificationsEnabled: false,
  });

  // Coordinator + startBusyUpdateRecoveryPolling end-to-end concurrency tests (r3 P1-01, P2-01, P2-02, P2-03)
  let clock = 10_000;
  const committedHistory = [];
  const jobHistory = [];
  const pendingResolvers = [];
  const idleJob = { phase: 'idle', message: '', logs: [], startedAt: null, finishedAt: null };
  const downloadingJob = { phase: 'downloading', message: '拉取中', logs: [], startedAt: 10_000, finishedAt: null };
  const infoA = { ...baseInfo, latestVersion: '0.6.16', latestCommitShort: 'old1600' };
  const infoB = { ...baseInfo, latestVersion: '0.6.17', latestCommitShort: 'new1700' };
  const upToDateInfo = { ...baseInfo, currentVersion: '0.6.16', latestVersion: '0.6.16', hasUpdate: false };

  const coord = createUpdateCheckCoordinator({
    now: () => clock,
    cooldownMs: 15 * 60_000,
    errorCooldownMs: UPDATE_ERROR_COOLDOWN_MS,
    fetchCheck: (force) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ force, resolve, reject });
      }),
    onCommit: (payload) => committedHistory.push(payload),
    onJobState: (job) => jobHistory.push(job),
  });

  // 1. Slow manual force-check A starts first (seq=1), then fast force-check B starts (seq=2) and resolves first
  const reqA = coord.runCheck({ force: true, bypassCooldown: true, allowDesktopNotify: false });
  const reqB = coord.runCheck({ force: true, bypassCooldown: true, allowDesktopNotify: false });
  assert.equal(pendingResolvers.length, 2);

  pendingResolvers[1].resolve({ update: infoB, job: idleJob });
  const resB = await reqB;
  assert.equal(resB?.committed, true);
  assert.equal(committedHistory.length, 1);
  assert.equal(committedHistory[0].update.latestVersion, '0.6.17');

  // Slow A resolves AFTER B -> MUST be discarded so stale A never overwrites newer B
  pendingResolvers[0].resolve({ update: infoA, job: idleJob });
  const resA = await reqA;
  assert.equal(resA?.committed, false);
  assert.equal(committedHistory.length, 1);

  // 2. r3 P2-01: Normal check arriving while force-check is in flight MUST join force-check instead of
  // issuing a cached `fetchCheck(false)` or invalidating the force-check's sequence!
  const forceC = coord.runCheck({ force: true, bypassCooldown: true, allowDesktopNotify: false });
  assert.equal(pendingResolvers.length, 3);
  assert.equal(pendingResolvers[2].force, true);
  const normalDuringForce = coord.runCheck({ force: false, bypassCooldown: true, allowDesktopNotify: false });
  assert.equal(pendingResolvers.length, 3, 'normal check must join in-flight force check without calling fetchCheck(false)');
  pendingResolvers[2].resolve({ update: infoB, job: idleJob });
  const [resForceC, resJoinedNormal] = await Promise.all([forceC, normalDuringForce]);
  assert.equal(resForceC?.committed, true);
  assert.equal(resJoinedNormal?.committed, true);
  assert.equal(committedHistory.length, 2);
  assert.equal(committedHistory[1].update.latestVersion, '0.6.17');

  // 3. r3 P1-01: In-flight `/check` returning stale `idle` MUST be discarded after `/apply` commits `downloading`
  const preApplyCheck = coord.runCheck({ force: false, bypassCooldown: true, allowDesktopNotify: false });
  assert.equal(pendingResolvers.length, 4);
  coord.noteExternalJobState(downloadingJob);
  assert.equal(jobHistory.at(-1)?.phase, 'downloading');
  // Background check while busy (even before React re-renders) must skip via coordinator `knownBusy`
  assert.equal(await coord.runCheck({ force: false, bypassCooldown: true, skipIfBusy: true, isBusy: false }), null);
  // Stale pre-apply `/check` finally returns `idle` -> MUST NOT overwrite `downloading`!
  pendingResolvers[3].resolve({ update: infoA, job: idleJob });
  const stalePreApplyRes = await preApplyCheck;
  assert.equal(stalePreApplyRes?.committed, false);
  assert.equal(committedHistory.length, 2);
  assert.equal(jobHistory.at(-1)?.phase, 'downloading');

  // 4. r3 P2-02A: Quick modal close & reopen while normal check is in flight shares promise and propagates rejection
  coord.noteExternalJobState(idleJob);
  const modalOpen1 = coord.runCheck({ force: false, bypassCooldown: true, allowDesktopNotify: false, skipIfBusy: false });
  const modalOpen2 = coord.runCheck({ force: false, bypassCooldown: true, allowDesktopNotify: false, skipIfBusy: false });
  assert.equal(pendingResolvers.length, 5, 'reopened modal joins active normal check');
  pendingResolvers[4].reject(new Error('network blip'));
  await assert.rejects(() => modalOpen1, /network blip/);
  await assert.rejects(() => modalOpen2, /network blip/);

  // 5. r3 P1-01 + P2-02B: Real `startBusyUpdateRecoveryPolling` cleanup triggered synchronously when
  // `/status` transitions `building -> idle` (even while an older superseded normal check is STILL pending!)
  // MUST still fire and commit the post-busy recovery `/check`!
  const oldSupersededNormal = coord.runCheck({ force: false, bypassCooldown: true, allowDesktopNotify: false, skipIfBusy: false });
  assert.equal(pendingResolvers.length, 6);
  // Supersede that old normal check with a busy job state while it is STILL pending
  coord.noteExternalJobState(downloadingJob);

  let clearedIntervalHandle = null;
  let pollerCleanedUp = false;
  let pollerRef = null;
  const recoveryCoord = createUpdateCheckCoordinator({
    now: () => clock,
    cooldownMs: 15 * 60_000,
    fetchCheck: (force) =>
      new Promise((resolve) => {
        pendingResolvers.push({ force, resolve });
      }),
    onCommit: (payload) => committedHistory.push(payload),
    onJobState: (job) => {
      jobHistory.push(job);
      // Mirror React tearing down the `[isUpdateBusy, updateModalOpen]` effect as soon as job exits busy!
      if (!isUpdateJobBusy(job) && pollerRef && !pollerCleanedUp) {
        pollerCleanedUp = true;
        pollerRef.cleanup();
      }
    },
  });
  // Put an older superseded normal request in-flight on recoveryCoord too (P2-02B)
  const stuckPreBusyCheck = recoveryCoord.runCheck({ force: false, bypassCooldown: true, skipIfBusy: false });
  assert.equal(pendingResolvers.length, 7);
  recoveryCoord.noteExternalJobState(downloadingJob);

  let statusCallCount = 0;
  pollerRef = startBusyUpdateRecoveryPolling({
    coordinator: recoveryCoord,
    fetchStatus: async () => {
      statusCallCount++;
      return { job: idleJob };
    },
    isVisible: () => true,
    setIntervalFn: () => 999,
    clearIntervalFn: (h) => { clearedIntervalHandle = h; },
  });
  await pollerRef.pollOnce();
  assert.equal(pollerCleanedUp, true, 'real poller.cleanup() ran synchronously on busy exit');
  assert.equal(clearedIntervalHandle, 999);
  assert.equal(pendingResolvers.length, 8, 'recovery check launched despite stuck superseded normal check');
  // Subsequent pollOnce after cleanup must be ignored
  await pollerRef.pollOnce();
  assert.equal(statusCallCount, 1);

  // Resolve the stuck old check first (must be discarded), then resolve the recovery check (must commit!)
  pendingResolvers[6].resolve({ update: infoA, job: downloadingJob });
  assert.equal((await stuckPreBusyCheck)?.committed, false);
  pendingResolvers[7].resolve({ update: upToDateInfo, job: idleJob });
  // Flush microtasks for fire-and-forget recovery promise
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(committedHistory.length, 3);
  assert.equal(committedHistory[2].update.hasUpdate, false);
  assert.equal(committedHistory[2].update.currentVersion, '0.6.16');

  // Resolve oldSupersededNormal on `coord` too so no dangling promise remains
  pendingResolvers[5].resolve({ update: infoA, job: idleJob });
  assert.equal((await oldSupersededNormal)?.committed, false);
  recoveryCoord.dispose();

  // 5b. r4 P2-02: Real `startBusyUpdateRecoveryPolling` while a valid force-check IS already in flight:
  // - Case A: in-flight force-check is NOT invalidated and NOT preempted by cached `fetchCheck(false)`;
  //   when it commits fresh settled data, zero redundant `/check` is fired!
  const forceRecoveryCommits = [];
  const forceRecoveryCalls = [];
  const forceRecoveryCoord = createUpdateCheckCoordinator({
    now: () => clock,
    cooldownMs: 15 * 60_000,
    fetchCheck: (force) =>
      new Promise((resolve, reject) => {
        forceRecoveryCalls.push({ force, resolve, reject });
      }),
    onCommit: (payload) => forceRecoveryCommits.push(payload),
    onJobState: () => {},
  });
  const inFlightForceA = forceRecoveryCoord.runCheck({ force: true, bypassCooldown: true, allowDesktopNotify: false });
  assert.equal(forceRecoveryCalls.length, 1);
  assert.equal(forceRecoveryCalls[0].force, true);
  const forcePollerA = startBusyUpdateRecoveryPolling({
    coordinator: forceRecoveryCoord,
    fetchStatus: async () => ({ job: idleJob }),
    isVisible: () => true,
    setIntervalFn: () => 1001,
    clearIntervalFn: () => {},
  });
  await forcePollerA.pollOnce();
  forcePollerA.cleanup();
  // Must NOT launch a cached `fetchCheck(false)` while force-check is still in flight
  assert.equal(forceRecoveryCalls.length, 1);
  forceRecoveryCalls[0].resolve({ update: upToDateInfo, job: idleJob });
  const forceResA = await inFlightForceA;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(forceResA?.committed, true);
  assert.equal(forceRecoveryCalls.length, 1, 'fresh settled force-check reused without redundant fetch');
  assert.equal(forceRecoveryCommits.length, 1);
  assert.equal(forceRecoveryCommits[0].allowDesktopNotify, true, 'recovery upgraded allowDesktopNotify');

  // - Case B: in-flight force-check returns stale pre-idle busy state (or fails) -> recovery automatically
  //   follows up with a fresh `force: true` check bypassing backend 5m cache!
  const inFlightForceB = forceRecoveryCoord.runCheck({ force: true, bypassCooldown: true, allowDesktopNotify: false });
  assert.equal(forceRecoveryCalls.length, 2);
  const forcePollerB = startBusyUpdateRecoveryPolling({
    coordinator: forceRecoveryCoord,
    fetchStatus: async () => ({ job: idleJob }),
    isVisible: () => true,
    setIntervalFn: () => 1002,
    clearIntervalFn: () => {},
  });
  await forcePollerB.pollOnce();
  forcePollerB.cleanup();
  assert.equal(forceRecoveryCalls.length, 2, 'still waiting for in-flight force check first');
  forceRecoveryCalls[1].reject(new Error('restarting'));
  await assert.rejects(() => inFlightForceB, /restarting/);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(forceRecoveryCalls.length, 3, 'failed force check triggers fresh follow-up recovery check');
  assert.equal(forceRecoveryCalls[2].force, true, 'recovery follow-up bypasses 5m cache with force=true');
  forceRecoveryCalls[2].resolve({ update: upToDateInfo, job: idleJob });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(forceRecoveryCommits.length, 2);

  // - Case C (r5 P2-01): in-flight force-check resolves cleanly with STALE pre-idle busy snapshot (`downloading`):
  //   MUST NOT commit stale busy to UI and MUST NOT advance cooldown; MUST follow up with exactly 1 `force: true` check!
  const staleBusyCommits = [];
  const staleBusyCalls = [];
  const staleBusyCoord = createUpdateCheckCoordinator({
    now: () => clock,
    cooldownMs: 15 * 60_000,
    fetchCheck: (force) =>
      new Promise((resolve) => {
        staleBusyCalls.push({ force, resolve });
      }),
    onCommit: (payload) => staleBusyCommits.push(payload),
    onJobState: () => {},
  });
  const staleBusyForce = staleBusyCoord.runCheck({ force: true, bypassCooldown: true, allowDesktopNotify: false });
  const staleBusyPoller = startBusyUpdateRecoveryPolling({
    coordinator: staleBusyCoord,
    fetchStatus: async () => ({ job: idleJob }),
    isVisible: () => true,
    setIntervalFn: () => 1003,
    clearIntervalFn: () => {},
  });
  await staleBusyPoller.pollOnce();
  staleBusyPoller.cleanup();
  assert.equal(staleBusyCalls.length, 1);
  // Old force check resolves with stale pre-idle `downloading` snapshot
  staleBusyCalls[0].resolve({ update: infoA, job: downloadingJob });
  const staleBusyRes = await staleBusyForce;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(staleBusyRes?.committed, false, 'stale busy force snapshot must NOT commit');
  assert.equal(staleBusyCommits.length, 0, 'UI must not regress to stale busy state');
  assert.equal(staleBusyCoord.getLastCheckAt(), 0, 'stale busy snapshot must not advance cooldown');
  assert.equal(staleBusyCalls.length, 2, 'must follow up with exactly one fresh recovery check');
  assert.equal(staleBusyCalls[1].force, true);
  staleBusyCalls[1].resolve({ update: upToDateInfo, job: idleJob });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(staleBusyCommits.length, 1);
  assert.equal(staleBusyCommits[0].job.phase, 'idle');
  assert.equal(staleBusyCommits[0].update.hasUpdate, false);

  // - Case D: in-flight force-check resolves with HTTP 200 `{ update: { error } }` during busy-exit recovery:
  //   suppresses stale error commit and follows up with a fresh `force: true` recovery check!
  const beforeErrCommits = staleBusyCommits.length;
  const errDuringRecovery = staleBusyCoord.runCheck({ force: true, bypassCooldown: true, allowDesktopNotify: false });
  const errRecoveryPoller = startBusyUpdateRecoveryPolling({
    coordinator: staleBusyCoord,
    fetchStatus: async () => ({ job: idleJob }),
    isVisible: () => true,
    setIntervalFn: () => 1004,
    clearIntervalFn: () => {},
  });
  await errRecoveryPoller.pollOnce();
  errRecoveryPoller.cleanup();
  assert.equal(staleBusyCalls.length, 3);
  staleBusyCalls[2].resolve({
    update: { ...baseInfo, hasUpdate: false, error: '检查 GitHub 更新失败：ECONNRESET' },
    job: idleJob,
  });
  assert.equal((await errDuringRecovery)?.committed, false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(staleBusyCommits.length, beforeErrCommits, 'stale pre-idle error suppressed before follow-up');
  assert.equal(staleBusyCalls.length, 4);
  assert.equal(staleBusyCalls[3].force, true);
  staleBusyCalls[3].resolve({ update: upToDateInfo, job: idleJob });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(staleBusyCommits.length, beforeErrCommits + 1);

  // - Case E: new `/apply` (`noteExternalJobState(downloadingJob)`) arrives while recovery awaits in-flight force check:
  //   MUST abort recovery without firing a follow-up check or overwriting the new upgrade!
  const preemptedForce = staleBusyCoord.runCheck({ force: true, bypassCooldown: true, allowDesktopNotify: false });
  const preemptPoller = startBusyUpdateRecoveryPolling({
    coordinator: staleBusyCoord,
    fetchStatus: async () => ({ job: idleJob }),
    isVisible: () => true,
    setIntervalFn: () => 1005,
    clearIntervalFn: () => {},
  });
  await preemptPoller.pollOnce();
  preemptPoller.cleanup();
  assert.equal(staleBusyCalls.length, 5);
  staleBusyCoord.noteExternalJobState(downloadingJob);
  staleBusyCalls[4].resolve({ update: infoA, job: downloadingJob });
  assert.equal((await preemptedForce)?.committed, false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(staleBusyCalls.length, 5, 'preempted recovery must NOT fire follow-up check');
  assert.equal(staleBusyCommits.length, beforeErrCommits + 1);

  staleBusyCoord.dispose();
  forceRecoveryCoord.dispose();

  // 6. r3 P2-03: HTTP 200 `{ update: { error } }` uses short errorCooldownMs (60s) instead of full 15m cooldown,
  // and transient network rejection leaves cooldown untouched!
  let mode = 'reject';
  const errorCommits = [];
  const retryCoord = createUpdateCheckCoordinator({
    now: () => clock,
    cooldownMs: 15 * 60_000,
    errorCooldownMs: UPDATE_ERROR_COOLDOWN_MS,
    fetchCheck: async () => {
      if (mode === 'reject') {
        throw new Error('server restarting');
      }
      if (mode === 'http200-error') {
        return {
          update: { ...baseInfo, hasUpdate: false, error: '检查 GitHub 更新失败：ETIMEDOUT' },
          job: idleJob,
        };
      }
      return { update: upToDateInfo, job: idleJob };
    },
    onCommit: (payload) => errorCommits.push(payload),
  });
  await assert.rejects(() => retryCoord.runCheck({ force: false, bypassCooldown: true }));
  assert.equal(retryCoord.getLastCheckAt(), 0, 'network throw must not advance lastCheckAt');

  mode = 'http200-error';
  const errRes = await retryCoord.runCheck({ force: false, bypassCooldown: false });
  assert.equal(errRes?.committed, true);
  assert.equal(errorCommits.length, 1);
  assert.match(errorCommits[0].update.error, /ETIMEDOUT/);

  // Within 60s error cooldown -> throttled; after 60s (still well under 15m) -> retries and succeeds!
  clock += 30_000;
  assert.equal(await retryCoord.runCheck({ force: false, bypassCooldown: false }), null);
  clock += 31_000;
  mode = 'ok';
  const okAfterError = await retryCoord.runCheck({ force: false, bypassCooldown: false });
  assert.equal(okAfterError?.committed, true);
  assert.equal(errorCommits.length, 2);
  // Once succeeded, normal 15-minute cooldown applies again (90s later still throttled)
  clock += 90_000;
  assert.equal(await retryCoord.runCheck({ force: false, bypassCooldown: false }), null);
  retryCoord.dispose();

  coord.dispose();
});
