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

  // Manually clearing verdict on winning run B MUST take effect immediately
  const runBCleared = { ...runBPass, test_verdict: '', updated_at: 2500 };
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
