import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  buildTestEnvSnapshot,
  collectTestEnvSecrets,
  createRunSecretRedactor,
  extractTestVerdict,
  inspectJwtToken,
  listRunScreenshots,
  markdownToSimpleYunxiaoHtml,
  normalizeCdpPort,
  normalizeTestEnvUrl,
  parseStrictTestVerdict,
  probeCdpPort,
  readEmbeddableRunScreenshots,
  sanitizeStorageEntriesInput,
  sanitizeUrlForDisplay,
  toSafeTestEnvProfile,
} from '../dist/testing/service.js';
import { DEFAULT_QUICK_PROMPT_PRESETS, maskSecret } from '../dist/config.js';
import {
  buildFollowupPrompt,
  buildInitialPrompt,
  buildTestEnvBlock,
} from '../dist/runners/prompt.js';

function makeJwt(payloadObj) {
  const b64 = (obj) =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payloadObj)}.signature_part`;
}

test('inspectJwtToken detects valid, soon-expiring, expired, quoted, and non-JWT strings', () => {
  const now = 1_750_000_000_000;
  const validJwt = makeJwt({ sub: 'admin', exp: Math.floor((now + 4 * 3_600_000) / 1000) });
  const resValid = inspectJwtToken(`"${validJwt}"`, now);
  assert.equal(resValid.isJwt, true);
  assert.equal(resValid.expired, false);
  assert.equal(resValid.soonExpiring, false);
  assert.match(resValid.label, /剩 4 小时/);

  const soonJwt = makeJwt({ sub: 'admin', exp: Math.floor((now + 15 * 60_000) / 1000) });
  const resSoon = inspectJwtToken(`Bearer ${soonJwt}`, now);
  assert.equal(resSoon.isJwt, true);
  assert.equal(resSoon.expired, false);
  assert.equal(resSoon.soonExpiring, true);
  assert.match(resSoon.label, /剩 15 分钟/);

  const expiredJwt = makeJwt({ sub: 'admin', exp: Math.floor((now - 2 * 3_600_000) / 1000) });
  const resExp = inspectJwtToken(expiredJwt, now);
  assert.equal(resExp.isJwt, true);
  assert.equal(resExp.expired, true);
  assert.match(resExp.label, /已过期 2 小时/);

  const nonJwt = inspectJwtToken('plain-session-cookie-value', now);
  assert.equal(nonJwt.isJwt, false);
  assert.equal(nonJwt.expired, false);
  assert.equal(nonJwt.label, '');

  // exp: 0 must be treated as expired (not ignored as falsy!)
  const zeroExpJwt = makeJwt({ sub: 'admin', exp: 0 });
  const resZero = inspectJwtToken(zeroExpJwt, now);
  assert.equal(resZero.isJwt, true);
  assert.equal(resZero.expired, true);
  assert.equal(resZero.hasExp, true);

  // JWT without exp claim must report unknown rather than falsely claiming valid
  const noExpJwt = makeJwt({ sub: 'admin' });
  const resNoExp = inspectJwtToken(noExpJwt, now);
  assert.equal(resNoExp.isJwt, true);
  assert.equal(resNoExp.expired, false);
  assert.equal(resNoExp.hasExp, false);
  assert.match(resNoExp.label, /无法判断有效期/);
});

test('maskSecret & sanitizeUrlForDisplay protect short secrets, credentials, and query tokens', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('Pass123456!'), '••••••••');
  assert.equal(maskSecret('12345678901234'), '••••••••');
  assert.equal(maskSecret('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload'), 'eyJh••••••load');

  assert.equal(
    sanitizeUrlForDisplay('https://qa:secret@staging.example.com/app?token=abc&env=staging#/user?api_key=xyz&page=1'),
    'https://staging.example.com/app?env=staging#/user?page=1'
  );
  // OAuth fragment without '?' and mixed fragment must be scrubbed while plain anchors & hash routes stay intact
  assert.equal(
    sanitizeUrlForDisplay('https://staging.example.com/#access_token=sec123&token_type=Bearer'),
    'https://staging.example.com/#token_type=Bearer'
  );
  assert.equal(
    sanitizeUrlForDisplay('https://staging.example.com/#access_token=demo&next=/users?tab=active'),
    'https://staging.example.com/#next=%2Fusers%3Ftab%3Dactive'
  );
  assert.equal(
    sanitizeUrlForDisplay('https://staging.example.com/#login?token=demo&tab=1'),
    'https://staging.example.com/#login?tab=1'
  );
  assert.equal(
    sanitizeUrlForDisplay('https://staging.example.com/#section-1'),
    'https://staging.example.com/#section-1'
  );
  assert.equal(
    sanitizeUrlForDisplay('https://staging.example.com/#/users?tab=active'),
    'https://staging.example.com/#/users?tab=active'
  );

  // normalizeTestEnvUrl rejects embedded credentials & sensitive query/fragment parameters (including mixed fragments)
  assert.throws(() => normalizeTestEnvUrl('https://user:pass@staging.example.com/'));
  assert.throws(() => normalizeTestEnvUrl('https://staging.example.com/?token=abc'));
  assert.throws(() => normalizeTestEnvUrl('https://staging.example.com/#access_token=abc&token_type=Bearer'));
  assert.throws(() => normalizeTestEnvUrl('https://staging.example.com/#access_token=demo&next=/users?tab=active'));
  assert.throws(() => normalizeTestEnvUrl('https://staging.example.com/#login?token=demo'));
  assert.equal(
    normalizeTestEnvUrl('https://staging.example.com/#/users?tab=active'),
    'https://staging.example.com/#/users?tab=active'
  );
  assert.equal(
    normalizeTestEnvUrl('https://staging.example.com/#section-1'),
    'https://staging.example.com/#section-1'
  );
});

test('toSafeTestEnvProfile masks raw tokens & passwords while reporting JWT summary', () => {
  const now = 1_750_000_000_000;
  const expiredJwt = makeJwt({ sub: 'u1', exp: Math.floor((now - 3_600_000) / 1000) });
  const safe = toSafeTestEnvProfile(
    {
      id: 'env-1',
      name: 'Staging · Admin',
      base_url: 'https://dashboard-admin.staging.example.com/#/users',
      browser_mode: 'fresh_headed',
      cdp_port: 9222,
      auth_type: 'storage',
      storage_entries: JSON.stringify([
        {
          id: 'se-1',
          storage: 'localStorage',
          key: 'DashboardAdmin_token',
          value: expiredJwt,
        },
      ]),
      login_url: '',
      username: '',
      password: 'SuperSecretPassword123!',
      extra_notes: 'Apifox Vera-Staging',
      created_at: now - 1000,
      updated_at: now,
    },
    now
  );

  assert.equal(safe.jwt_summary.status, 'expired');
  assert.equal(safe.jwt_summary.expiredCount, 1);
  assert.equal(safe.storage_entries.length, 1);
  assert.equal(safe.storage_entries[0].has_value, true);
  assert.ok(!JSON.stringify(safe).includes(expiredJwt), 'must never expose raw JWT');
  assert.ok(!JSON.stringify(safe).includes('SuperSecretPassword123!'), 'must never expose raw password');
  assert.equal(safe.has_password, true);
  assert.equal(safe.password_masked, '••••••••');

  const noExpJwt = makeJwt({ sub: 'u2' });
  const safeUnknown = toSafeTestEnvProfile(
    {
      id: 'env-2',
      name: 'NoExp Env',
      base_url: 'https://staging.example.com',
      browser_mode: 'fresh_headed',
      cdp_port: 9222,
      auth_type: 'storage',
      storage_entries: JSON.stringify([{ id: 's2', storage: 'localStorage', key: 'tk', value: noExpJwt }]),
      login_url: '',
      username: '',
      password: '',
      extra_notes: '',
      created_at: now,
      updated_at: now,
    },
    now
  );
  assert.equal(safeUnknown.jwt_summary.status, 'unknown');
  assert.match(safeUnknown.jwt_summary.label, /无法判断有效期/);
});

test('sanitizeStorageEntriesInput preserves existing secret on keep_existing and validates inputs', () => {
  const existing = [
    { id: 'se-1', storage: 'localStorage', key: 'DashboardAdmin_token', value: 'secret-old-jwt' },
  ];
  const kept = sanitizeStorageEntriesInput(
    [{ id: 'se-1', storage: 'localStorage', key: 'DashboardAdmin_token', value: '', keep_existing: true }],
    existing
  );
  assert.equal(kept[0].value, 'secret-old-jwt');

  const updated = sanitizeStorageEntriesInput(
    [{ id: 'se-1', storage: 'localStorage', key: 'DashboardAdmin_token', value: 'secret-new-jwt', keep_existing: true }],
    existing
  );
  assert.equal(updated[0].value, 'secret-new-jwt');

  assert.throws(() => sanitizeStorageEntriesInput([{ storage: 'invalid', key: 'k', value: 'v' }]));
  assert.throws(() => sanitizeStorageEntriesInput([{ storage: 'localStorage', key: '  ', value: 'v' }]));
  assert.throws(() => normalizeTestEnvUrl('javascript:alert(1)'));
  assert.throws(() => normalizeCdpPort(80));
  assert.equal(normalizeCdpPort('9222'), 9222);
});

test('extractTestVerdict handles explicit tags and real Chinese QA reports accurately', () => {
  assert.equal(extractTestVerdict('核对完成。\n[VERDICT: PASS]'), 'pass');
  assert.equal(extractTestVerdict('前面讨论过 [VERDICT: PASS]，最终核对发现失败。\n[VERDICT: FAIL]'), 'fail');
  assert.equal(extractTestVerdict('登录接口 502\n[VERDICT: BLOCKED]'), 'blocked');
  assert.equal(
    extractTestVerdict('JSTC-3099 实测失败。4 个步骤中，单选和多选通过，关键词筛选的两个步骤失败。'),
    'fail'
  );
  assert.equal(extractTestVerdict('JSTC-100 实测通过，4 个步骤全部符合预期。'), 'pass');
  assert.equal(extractTestVerdict('测试环境不可用，本用例阻塞无法执行。'), 'blocked');
  assert.equal(extractTestVerdict('这是一段普通的需求分析，不包含任何测试结论。'), '');
  // Must ignore code blocks, blockquotes, and format instructions
  assert.equal(
    extractTestVerdict('说明：请在报告末尾输出 `[VERDICT: PASS]`。\n```\n[VERDICT: FAIL]\n```\n> [VERDICT: BLOCKED]'),
    ''
  );
  // Contrast lines, pure historical lines & partial pending lines
  assert.equal(extractTestVerdict('上次测试失败，本次实测通过。'), 'pass');
  assert.equal(extractTestVerdict('此前环境不可用，目前已恢复，测试通过。'), 'pass');
  assert.equal(extractTestVerdict('接口测试通过，但 UI 尚未验证，待确认。'), '');
  assert.equal(extractTestVerdict('上次测试通过。\n本次尚未执行。'), '');
  assert.equal(extractTestVerdict('上次测试，结论为 [VERDICT: PASS]。\n本次尚未执行。'), '');
  assert.equal(extractTestVerdict('上次测试，结论为 [VERDICT: PASS]。本次尚未执行。'), '');
  assert.equal(extractTestVerdict('上次 [VERDICT: PASS]\n本次测试失败。'), 'fail');
  assert.equal(extractTestVerdict('上次 [VERDICT: PASS]，本次测试失败。'), 'fail');
  assert.equal(extractTestVerdict('上次复测通过，本次未执行。'), '');
  assert.equal(extractTestVerdict('上次 [VERDICT: PASS]\n\n[VERDICT: FAIL]'), 'fail');
  assert.equal(parseStrictTestVerdict('PASS'), 'pass');
  assert.equal(parseStrictTestVerdict(''), '');
  assert.throws(() => parseStrictTestVerdict('unknown'));
});

test('buildTestEnvBlock & prompts inject parallel isolated browser, storage token, and scratch workitem guidance', () => {
  const env = {
    id: 'env-staging',
    name: 'Staging · Admin',
    base_url: 'https://dashboard-admin.staging.example.com/#/system-management/user',
    browser_mode: 'fresh_headed',
    cdp_port: 9222,
    auth_type: 'storage',
    storage_entries: JSON.stringify([
      {
        id: 'se-1',
        storage: 'localStorage',
        key: 'DashboardAdmin_token',
        value: 'eyJ.demo.token',
      },
    ]),
    login_url: '',
    username: '',
    password: '',
    extra_notes: '使用 Vera 测试环境',
    created_at: 1,
    updated_at: 1,
  };

  const envBlockExec = buildTestEnvBlock(
    { ...env, base_url: 'https://staging.example.com/#access_token=leaked999&token_type=Bearer' },
    { includeSecrets: true }
  );
  assert.ok(envBlockExec.includes('非无头 / 可见窗口'));
  assert.ok(envBlockExec.includes('不要复用本机共享调试端口'));
  assert.ok(envBlockExec.includes('DashboardAdmin_token'));
  assert.ok(envBlockExec.includes('eyJ.demo.token'));
  assert.ok(!envBlockExec.includes('leaked999'), 'legacy URL tokens must be scrubbed even in execute prompt');
  assert.ok(envBlockExec.includes('使用 Vera 测试环境'));

  // Plan mode must NEVER include raw storage tokens or plaintext passwords
  const envBlockPlan = buildTestEnvBlock(
    { ...env, auth_type: 'credentials', username: 'qa', password: 'PlainPassword999!' },
    { includeSecrets: false }
  );
  assert.ok(!envBlockPlan.includes('PlainPassword999!'));
  assert.ok(!buildTestEnvBlock(env, { includeSecrets: false }).includes('eyJ.demo.token'));

  const snap = JSON.parse(
    buildTestEnvSnapshot({
      ...env,
      base_url: 'https://staging.example.com/?token=leak123&page=1',
    })
  );
  assert.equal(snap.name, 'Staging · Admin');
  assert.equal(snap.base_url, 'https://staging.example.com/?page=1');

  // Non-testcase workitem running in scratch sandbox (repo = null) with testEnv
  const wiPrompt = buildInitialPrompt({
    workitem: {
      id: 'wi-1',
      serialNumber: 'BUG-101',
      subject: '筛选结果包含未匹配角色',
      category: 'Bug',
      workitemTypeName: '缺陷',
      statusId: 'fixed',
      statusName: '已修复',
      assignedToName: 'DevA',
      creatorName: 'QAB',
      participantIds: [],
      participantNames: [],
      priority: 'P1',
      seriousLevel: '一般',
      createdAt: 1,
      updatedAt: 1,
      isMine: true,
      descriptionMarkdown: '复现步骤：打开用户管理筛选角色',
      images: [],
      comments: [],
      attachments: [],
      workflowStatuses: [],
    },
    repo: null,
    testEnv: env,
    mode: 'execute',
    workspaceMode: 'direct',
    isNonGit: true,
    userNotes: '验证开发是否修好',
    imagePaths: [],
  });
  assert.ok(wiPrompt.includes('独立测试沙盒'));
  assert.ok(wiPrompt.includes('测试环境与浏览器执行配置'));
  assert.ok(wiPrompt.includes('[VERDICT: PASS]'));

  const handoffPrompt = buildFollowupPrompt('继续复测第 3 步', 'execute', [], {
    isNonGit: true,
    isTestcase: true,
    handoff: {
      isEngineSwitch: true,
      workitemSerial: 'JSTC-3099',
      workitemSubject: '验证筛选',
      workitemType: '功能测试',
      testEnv: env,
      previousRunner: 'Pi',
    },
  });
  assert.ok(handoffPrompt.includes('DashboardAdmin_token'));
  assert.ok(handoffPrompt.includes('Staging · Admin'));
});

test('SQLite test_env_profiles CRUD & run verdict/test_env columns persist cleanly in isolated DB', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-testenv-db-'));
  const dbPath = path.join(tmpDir, 'workbench.db');
  const script = `
    import assert from 'node:assert/strict';
    import {
      upsertTestEnvProfile,
      listTestEnvProfiles,
      deleteTestEnvProfile,
      createRunRecord,
      updateRunRecord,
      getRunById,
      upsertWorkitemPrefs,
      getWorkitemPrefs,
      saveSettings,
      getSettings,
    } from './dist/db/index.js';

    const now = Date.now();
    const env = upsertTestEnvProfile({
      id: 'env-test-1',
      name: 'Staging Admin',
      base_url: 'https://staging.example.com',
      browser_mode: 'fresh_headed',
      cdp_port: 9222,
      auth_type: 'storage',
      storage_entries: JSON.stringify([{ id: 's1', storage: 'localStorage', key: 'tk', value: 'v1' }]),
      login_url: '',
      username: '',
      password: '',
      extra_notes: '',
      created_at: now,
    });
    assert.equal(listTestEnvProfiles().length, 1);
    saveSettings({ last_used_test_env_id: env.id });
    upsertWorkitemPrefs('tc:r1:c1', { test_env_id: env.id });
    assert.equal(getWorkitemPrefs('tc:r1:c1')?.test_env_id, env.id);

    createRunRecord({
      id: 'run-qa-1',
      workitem_id: 'tc:r1:c1',
      workitem_serial: 'TC-1',
      workitem_subject: '登录验证',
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
      status: 'running',
      branch_name: '',
      base_branch: '',
      worktree_path: '',
      session_id: '',
      user_notes: '',
      test_env_id: env.id,
      test_env_name: env.name,
      test_verdict: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: now,
      updated_at: now,
    });
    updateRunRecord('run-qa-1', { status: 'waiting_review', test_verdict: 'fail', test_verdict_source: 'auto', test_executed_at: now + 100 });
    const loaded = getRunById('run-qa-1');
    assert.equal(loaded?.test_env_id, env.id);
    assert.equal(loaded?.test_env_name, 'Staging Admin');
    assert.equal(loaded?.test_verdict, 'fail');
    assert.equal(loaded?.test_verdict_source, 'auto');

    // Newer retest run + editing older run with preserveUpdatedAt must NOT pollute latestTestRun
    createRunRecord({
      id: 'run-qa-2',
      workitem_id: 'tc:r1:c1',
      workitem_serial: 'TC-1',
      workitem_subject: '登录验证',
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
      status: 'waiting_review',
      branch_name: '',
      base_branch: '',
      worktree_path: '',
      session_id: '',
      user_notes: '',
      test_env_id: env.id,
      test_env_name: env.name,
      test_verdict: 'pass',
      test_verdict_source: 'auto',
      test_executed_at: now + 500,
      retest_of_run_id: 'run-qa-1',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: now + 500,
      updated_at: now + 500,
    });
    updateRunRecord('run-qa-1', { test_verdict: 'blocked', test_verdict_source: 'manual' }, { preserveUpdatedAt: true });
    assert.equal(getRunById('run-qa-1')?.updated_at, loaded?.updated_at);

    const { getLatestTestRunsByWorkitem, recordRunBug, listRunBugsByRunId, listRunBugsByWorkitemId, deleteRunRecord } = await import('./dist/db/index.js');
    const latestMap = getLatestTestRunsByWorkitem(['tc:r1:c1']);
    assert.equal(latestMap.get('tc:r1:c1')?.id, 'run-qa-2');
    assert.equal(latestMap.get('tc:r1:c1')?.test_verdict, 'pass');

    recordRunBug({
      run_id: 'run-qa-1',
      workitem_id: 'tc:r1:c1',
      profile_id: 'prof-1',
      org_id: 'org-1',
      project_id: 'p1',
      bug_id: 'bug-100',
      serial_number: 'BUG-100',
      subject: '登录异常',
      web_url: 'https://devops.aliyun.com/projex/project/p1/workitem/bug-100',
      created_at: now + 600,
    });
    assert.equal(listRunBugsByRunId('run-qa-1').length, 1);
    assert.equal(listRunBugsByWorkitemId('tc:r1:c1').length, 1);
    deleteRunRecord('run-qa-1');
    assert.equal(listRunBugsByRunId('run-qa-1').length, 0);
    assert.equal(listRunBugsByWorkitemId('tc:r1:c1').length, 0);

    deleteTestEnvProfile(env.id);
    assert.equal(listTestEnvProfiles().length, 0);
    assert.equal(getWorkitemPrefs('tc:r1:c1')?.test_env_id, '');
    assert.equal(getSettings().last_used_test_env_id, '');
    console.log('DB_TEST_OK');
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve('server'),
      env: { ...process.env, CODEUP_DATA_DIR: tmpDir, CODEUP_DB_PATH: dbPath },
      encoding: 'utf8',
    });
    assert.ok(out.includes('DB_TEST_OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DEFAULT_QUICK_PROMPT_PRESETS omits removed diff-audit and empty-state presets', () => {
  const joined = DEFAULT_QUICK_PROMPT_PRESETS.map((p) => `${p.label}|${p.text}`).join('\n');
  assert.ok(!joined.includes('先完整盘点当前代码库中已实现的功能'));
  assert.ok(!joined.includes('请重点自查空状态、Loading'));
  assert.ok(joined.includes('浏览器测试复用调试端口'));
});

test('markdownToSimpleYunxiaoHtml safely escapes raw HTML and formats markdown structure', () => {
  const md = [
    '### 复现步骤',
    '1. 打开页面 <script>alert(1)</script>',
    '2. 点击 **Save** 调用 `POST /api/save`',
    '',
    '- 参考链接 [用例](https://devops.aliyun.com/testhub/repo)',
    '- 恶意链接 [xss](javascript:alert(1))',
    '- 本地截图 [失败图](D:/tmp/01-fail.png)',
    '',
    '| 步骤 | 预期 | 实测结果 |',
    '| --- | --- | --- |',
    '| 1. 单选 `wx001` | 仅返回匹配行 | **通过** |',
    '| 2. 关键词 `a\\|b` | 模糊匹配 | 失败 [截图](D:/tmp/02.png) |',
  ].join('\n');
  const html = markdownToSimpleYunxiaoHtml(md);
  assert.ok(html.includes('<h3>复现步骤</h3>'));
  assert.ok(html.includes('<ol>') && html.includes('<li>'));
  assert.ok(html.includes('<strong>Save</strong>'));
  assert.ok(html.includes('<code>POST /api/save</code>'));
  assert.ok(html.includes('href="https://devops.aliyun.com/testhub/repo"'));
  assert.ok(html.includes('<table'));
  assert.ok(html.includes('<thead>') && html.includes('<tbody>'));
  assert.ok(html.includes('a|b'));
  assert.ok(!html.includes('D:/tmp/01-fail.png'), 'local screenshot links should render as clean labels');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('javascript:alert'));
});

test('probeCdpPort requires a real ws:// or wss:// webSocketDebuggerUrl', async () => {
  const fakeServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/version') {
      res.end(JSON.stringify({ Browser: 'FakeProxy/1.0' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => fakeServer.listen(0, '127.0.0.1', resolve));
  const fakePort = fakeServer.address().port;

  const realServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/version') {
      res.end(
        JSON.stringify({
          Browser: 'Chrome/135.0',
          webSocketDebuggerUrl: `ws://127.0.0.1:${realServer.address().port}/devtools/browser/abc`,
        })
      );
      return;
    }
    if (req.url === '/json/list') {
      res.end(JSON.stringify([{ type: 'page', title: 'Admin' }]));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => realServer.listen(0, '127.0.0.1', resolve));
  const realPort = realServer.address().port;

  try {
    const fakeRes = await probeCdpPort(fakePort);
    assert.equal(fakeRes.reachable, false);
    const realRes = await probeCdpPort(realPort);
    assert.equal(realRes.reachable, true);
    assert.equal(realRes.browser, 'Chrome/135.0');
    assert.equal(realRes.tabsCount, 1);
  } finally {
    await new Promise((resolve) => fakeServer.close(resolve));
    await new Promise((resolve) => realServer.close(resolve));
  }
});

test('listRunScreenshots and readEmbeddableRunScreenshots scan safely and enforce size & traversal guards', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-shots-'));
  const outsideFile = path.join(os.tmpdir(), `outside-secret-${Date.now()}.png`);
  try {
    const ws = path.join(tmpDir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    // Tiny valid 1x1 PNG
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const shotA = path.join(ws, 'step-1(fail).png');
    const shotB = path.join(ws, 'step-2-ws.png');
    const shotFakePng = path.join(ws, 'fake-secret.png');
    const shotHuge = path.join(ws, 'huge-shot.png');
    fs.writeFileSync(shotA, pngBytes);
    fs.writeFileSync(shotB, pngBytes);
    fs.writeFileSync(shotFakePng, Buffer.from('not-a-real-png-plaintext-secret', 'utf8'));
    fs.writeFileSync(shotHuge, Buffer.alloc(950 * 1024, 1));
    fs.writeFileSync(outsideFile, pngBytes);

    const run = {
      id: 'run-shot-1',
      workitem_id: 'tc:r1:c1',
      workitem_serial: 'TC-1',
      workitem_subject: '测试',
      workitem_type: '功能测试',
      repo_id: 'repo-bound-1',
      runner: 'pi',
      model: '',
      effort: '',
      actual_model: '',
      actual_effort: '',
      last_usage: '{}',
      permission_mode: 'workspace',
      workspace_mode: 'direct',
      mode: 'execute',
      status: 'waiting_review',
      branch_name: '',
      base_branch: '',
      worktree_path: ws,
      session_id: '',
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: Date.now(),
      updated_at: Date.now(),
    };
    const shots = listRunScreenshots(
      run,
      [
        {
          run_id: run.id,
          seq: 1,
          kind: 'message',
          title: 'AI 回复',
          content: `失败截图见 [截图](${shotA})`,
          meta: '{}',
          created_at: Date.now(),
        },
        {
          run_id: run.id,
          seq: 2,
          kind: 'message',
          title: 'AI 回复',
          content: `第二条回复 [截图](${shotB})`,
          meta: '{}',
          created_at: Date.now() + 10,
        },
      ],
      undefined,
      { reportEventSeq: 1 }
    );
    const small = shots.find((s) => s.name === 'step-1(fail).png');
    const wsShot = shots.find((s) => s.name === 'step-2-ws.png');
    const huge = shots.find((s) => s.name === 'huge-shot.png');
    assert.equal(small?.canEmbedBase64, true);
    assert.equal(small?.source, 'referenced');
    assert.match(small?.previewUrl || '', /[?&]v=\d+-\d+/);
    assert.equal(wsShot?.source, 'workspace', 'non-target report seq should not mark other reply image as referenced');
    assert.equal(huge?.canEmbedBase64, false);

    // Must reject outsideFile (even though it's a valid PNG), fake magic-byte PNG, huge file, and traversal
    const embedRes = readEmbeddableRunScreenshots(run, [
      shotA,
      shotHuge,
      shotFakePng,
      outsideFile,
      '../../../etc/passwd',
    ]);
    assert.equal(embedRes.images.length, 1);
    assert.equal(embedRes.images[0].name, 'step-1(fail).png');
    assert.ok(embedRes.images[0].dataUri.startsWith('data:image/png;base64,'));
    assert.equal(embedRes.skipped.length, 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(outsideFile)) fs.rmSync(outsideFile, { force: true });
  }
});

test('searchProjectWorkitemsBrief and createYunxiaoBugWorkitem handle participants, related workitems, and softer screenshot heading', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-bug-meta-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { saveSettings } from './dist/db/index.js';
    import {
      getProjectBugMeta,
      searchProjectWorkitemsBrief,
      createYunxiaoBugWorkitem,
    } from './dist/yunxiao/client.js';

    saveSettings({ yunxiao_use_mock: 'true' });

    const meta = await getProjectBugMeta('mock-proj-1');
    assert.equal(meta.mode, 'mock');
    assert.ok(meta.fields.some((f) => f.id === 'participants' && f.format === 'multiUser'));

    const onlyBugs = await searchProjectWorkitemsBrief('mock-proj-1', { category: 'Bug' });
    assert.equal(onlyBugs.mode, 'mock');
    assert.ok(onlyBugs.items.length >= 1);
    assert.ok(onlyBugs.items.every((it) => it.category === 'Bug'));

    const allItems = await searchProjectWorkitemsBrief('mock-proj-1', { category: 'Bug,Req,Task' });
    assert.ok(allItems.items.length >= onlyBugs.items.length);

    const created = await createYunxiaoBugWorkitem({
      spaceId: 'mock-proj-1',
      workitemTypeId: 'mock-bug-type-1',
      subject: '测试缺陷带参与者和关联项',
      description: '### 复现步骤\\n1. 点击提交',
      assignedTo: 'mock-dev-1',
      verifier: 'mock-user-1',
      participants: ['mock-dev-1', 'mock-dev-2', 'mock-dev-1'],
      relatedWorkitems: [
        { workitemId: onlyBugs.items[0].id, relationType: 'ASSOCIATED', label: onlyBugs.items[0].serialNumber },
        { workitemId: onlyBugs.items[0].id, relationType: 'ASSOCIATED', label: onlyBugs.items[0].serialNumber },
        { workitemId: 'local-123', relationType: 'ASSOCIATED' },
      ],
    });
    assert.equal(created.mock, true);
    assert.equal(created.linkedCount, 1);

    const clientSrc = fs.readFileSync(path.resolve('dist/yunxiao/client.js'), 'utf8');
    assert.ok(clientSrc.includes('<h3>实测截图</h3>'));
    assert.ok(!clientSrc.includes('实测截图证据'));
    console.log('BUG_CREATE_META_OK');
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve('server'),
      env: { ...process.env, CODEUP_DATA_DIR: tmpDir, CODEUP_DB_PATH: dbPath },
      encoding: 'utf8',
    });
    assert.ok(out.includes('BUG_CREATE_META_OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createYunxiaoBugWorkitem sends real RICHTEXT table + screenshots, handles relation 403 warning, empty id 502, and profile mismatch 409', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-bug-real-http-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const script = `
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import { saveSettings, upsertYunxiaoProfile } from './dist/db/index.js';
    import { createYunxiaoBugWorkitem } from './dist/yunxiao/client.js';

    const requests = [];
    let returnEmptyId = false;

    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : null;
        requests.push({ method: req.method, url: req.url, body });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/oapi/v1/platform/user') {
          res.end(JSON.stringify({ id: 'u-real-1', name: 'QA Real' }));
          return;
        }
        if (req.url === '/oapi/v1/platform/organizations') {
          res.end(JSON.stringify([{ id: 'org-real-1', name: 'Org Real' }]));
          return;
        }
        if (req.method === 'POST' && req.url === '/oapi/v1/projex/organizations/org-real-1/workitems') {
          if (returnEmptyId) {
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.end(JSON.stringify({ id: 'wi-created-1' }));
          return;
        }
        if (req.method === 'GET' && req.url === '/oapi/v1/projex/organizations/org-real-1/workitems/wi-created-1') {
          res.end(JSON.stringify({ id: 'wi-created-1', serialNumber: 'REAL-BUG-88' }));
          return;
        }
        if (req.method === 'POST' && req.url === '/oapi/v1/projex/organizations/org-real-1/workitems/wi-created-1/relationRecords') {
          if (body?.workitemId === 'wi-forbidden') {
            res.statusCode = 403;
            res.end(JSON.stringify({ errorMessage: 'Forbidden: no relation permission' }));
            return;
          }
          res.end(JSON.stringify({ id: 'rel-ok-1' }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ errorMessage: 'Not Found: ' + req.url }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      upsertYunxiaoProfile({
        id: 'prof-real-1',
        name: 'Real HTTP Mock',
        domain: 'http://127.0.0.1:' + port,
        token: 'pt-test-token-1234567890abcdef',
        org_id: 'org-real-1',
        project_id: '',
        sprint_id: '',
        created_at: Date.now(),
      });
      saveSettings({
        yunxiao_use_mock: 'false',
        yunxiao_active_profile_id: 'prof-real-1',
      });

      // 1. Profile mismatch must throw 409 before sending POST
      await assert.rejects(
        () =>
          createYunxiaoBugWorkitem({
            spaceId: 'proj-real-1',
            workitemTypeId: 'bug-type-1',
            subject: 'Should reject mismatch',
            description: 'desc',
            assignedTo: 'dev-1',
            expectedProfileId: 'prof-other',
          }),
        (err) => err?.status === 409
      );

      // 2. Full creation with GFM table, inline screenshot, participants, and mixed relation success/403
      const created = await createYunxiaoBugWorkitem({
        spaceId: 'proj-real-1',
        workitemTypeId: 'bug-type-1',
        subject: '实测缺陷带表格和截图',
        description: '| 步骤 | 结果 |\\n| --- | --- |\\n| 1 | 失败 |',
        assignedTo: 'dev-1',
        verifier: 'u-real-1',
        participants: ['dev-1', 'qa-2'],
        expectedProfileId: 'prof-real-1',
        expectedOrgId: 'org-real-1',
        inlineImages: [{ name: '01-fail.png', dataUri: 'data:image/png;base64,iVBORw0KGgo=' }],
        relatedWorkitems: [
          { workitemId: 'wi-parent-1', relationType: 'ASSOCIATED', label: 'REQ-1' },
          { workitemId: 'wi-forbidden', relationType: 'ASSOCIATED', label: 'BUG-2' },
        ],
      });
      assert.equal(created.id, 'wi-created-1');
      assert.equal(created.serialNumber, 'REAL-BUG-88');
      assert.equal(created.linkedCount, 1);
      assert.equal(created.relationWarnings?.length, 1);
      assert.match(created.relationWarnings[0].error, /工作项相关项/);

      const createReq = requests.find(
        (r) => r.method === 'POST' && r.url.endsWith('/workitems')
      );
      assert.equal(createReq?.body?.formatType, 'RICHTEXT');
      assert.deepEqual(createReq?.body?.participants, ['dev-1', 'qa-2']);
      assert.ok(createReq?.body?.description.includes('<table'));
      assert.ok(createReq?.body?.description.includes('<h3>实测截图</h3>'));
      assert.ok(createReq?.body?.description.includes('data:image/png;base64,iVBORw0KGgo='));

      // 3. Empty createdId must throw 502 instead of returning bogus URL
      returnEmptyId = true;
      await assert.rejects(
        () =>
          createYunxiaoBugWorkitem({
            spaceId: 'proj-real-1',
            workitemTypeId: 'bug-type-1',
            subject: 'Empty id response',
            description: 'desc',
            assignedTo: 'dev-1',
          }),
        (err) => err?.status === 502
      );

      console.log('REAL_HTTP_BUG_OK');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve('server'),
      env: { ...process.env, CODEUP_DATA_DIR: tmpDir, CODEUP_DB_PATH: dbPath },
      encoding: 'utf8',
    });
    assert.ok(out.includes('REAL_HTTP_BUG_OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createRunSecretRedactor scrubs raw/encoded/meta secrets and buffers partial streaming prefixes', () => {
  const secretToken = 'eyJhbGciOiJIUzI1NiJ9.payload123.sig_secret_987';
  const secrets = collectTestEnvSecrets({
    id: 'env-sec',
    name: 'Staging',
    base_url: 'https://staging.example.com',
    browser_mode: 'fresh_headed',
    cdp_port: 9222,
    auth_type: 'storage',
    storage_entries: JSON.stringify([
      { id: 's1', storage: 'localStorage', key: 'tk', value: `Bearer ${secretToken}` },
    ]),
    login_url: '',
    username: 'qa',
    password: 'P@ss/word!99',
    extra_notes: '',
    created_at: 1,
    updated_at: 1,
  });
  const redactor = createRunSecretRedactor(secrets);
  assert.equal(redactor.hasSecrets, true);
  assert.equal(
    redactor.redactText(`curl -H "Authorization: Bearer ${secretToken}" pwd=${encodeURIComponent('P@ss/word!99')}`),
    'curl -H "Authorization: [SECRET_REDACTED]" pwd=[SECRET_REDACTED]'
  );

  // Recursive meta redaction preserves non-string fields while scrubbing nested strings
  const cleanedMeta = redactor.redactMeta({
    toolName: 'bash',
    exitCode: 0,
    ok: true,
    nested: { command: `echo ${secretToken}` },
  });
  assert.equal(cleanedMeta.exitCode, 0);
  assert.equal(cleanedMeta.ok, true);
  assert.equal(cleanedMeta.nested.command, 'echo [SECRET_REDACTED]');

  // Streaming snapshot holds back partial secret prefix until complete, then replaces cleanly
  const partial1 = redactor.redactStreamSnapshot('Writing token: eyJhbGci', false);
  assert.equal(partial1, 'Writing token: ');
  const partial2 = redactor.redactStreamSnapshot(`Writing token: ${secretToken} done!`, false);
  assert.equal(partial2, 'Writing token: [SECRET_REDACTED] done!');
  const normal = redactor.redactStreamSnapshot('Normal text without secrets', false);
  assert.equal(normal, 'Normal text without secrets');

  // Chunked stream filter (used for stderr) scrubs a secret split across chunks
  const emitted = [];
  const sf = redactor.createStreamFilter((c) => emitted.push(c));
  sf.push('stderr: Bearer eyJhbG');
  sf.push(secretToken.slice(6) + ' failed');
  sf.flush();
  assert.equal(emitted.join(''), 'stderr: [SECRET_REDACTED] failed');

  // Short 2-char password is also protected
  const shortRed = createRunSecretRedactor(
    collectTestEnvSecrets({
      id: 'e2',
      name: 'Short',
      base_url: 'https://staging.example.com',
      browser_mode: 'fresh_headed',
      cdp_port: 9222,
      auth_type: 'credentials',
      storage_entries: '[]',
      login_url: '',
      username: 'qa',
      password: 'xy',
      extra_notes: '',
      created_at: 1,
      updated_at: 1,
    })
  );
  assert.equal(shortRed.redactText('pwd=xy'), 'pwd=[SECRET_REDACTED]');
});

test('settingsRouter enforces cross-origin credential guards and strict PATCH token rules', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-settings-sec-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const script = `
    import assert from 'node:assert/strict';
    import express from 'express';
    import http from 'node:http';
    import { settingsRouter } from './dist/routes/settings.js';
    import { createRunRecord, getLatestTestRunsByWorkitem, updateRunRecord } from './dist/db/index.js';

    const app = express();
    app.use(express.json());
    app.use('/api/settings', settingsRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;

    const reqJson = async (method, p, body) => {
      const res = await fetch(base + p, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json() };
    };

    try {
      // 1. Credentials env with empty login_url -> setting login_url to different origin while reusing password => 409
      const c1 = await reqJson('POST', '/api/settings/test-envs', {
        name: 'Site A Creds',
        base_url: 'https://site-a.example.com/#/home',
        browser_mode: 'fresh_headed',
        auth_type: 'credentials',
        username: 'qa',
        password: 'SecretPassword123',
      });
      assert.equal(c1.status, 200);
      const idA = c1.data.profile.id;
      const u1 = await reqJson('PUT', '/api/settings/test-envs/' + idA, {
        name: 'Site A Creds',
        base_url: 'https://site-a.example.com/#/home',
        login_url: 'https://site-b.example.com/login',
        browser_mode: 'fresh_headed',
        auth_type: 'credentials',
        username: 'qa',
        password: '',
      });
      assert.equal(u1.status, 409);

      // 1b. Same-origin login_url added when previously blank must NOT falsely return 409
      const u1Same = await reqJson('PUT', '/api/settings/test-envs/' + idA, {
        name: 'Site A Creds',
        base_url: 'https://site-a.example.com/#/home',
        login_url: 'https://site-a.example.com/login',
        browser_mode: 'fresh_headed',
        auth_type: 'credentials',
        username: 'qa',
        password: '',
      });
      assert.equal(u1Same.status, 200);

      // 2. Storage env PUT omitting storage_entries while changing base_url origin => 409
      const c2 = await reqJson('POST', '/api/settings/test-envs', {
        name: 'Site A Storage',
        base_url: 'https://site-a.example.com/',
        browser_mode: 'fresh_headed',
        auth_type: 'storage',
        storage_entries: [{ storage: 'localStorage', key: 'tk', value: 'secret-token-value' }],
      });
      assert.equal(c2.status, 200);
      const idS = c2.data.profile.id;
      const u2 = await reqJson('PUT', '/api/settings/test-envs/' + idS, {
        name: 'Site A Storage',
        base_url: 'https://site-b.example.com/',
        browser_mode: 'fresh_headed',
        auth_type: 'storage',
      });
      assert.equal(u2.status, 409);

      // 3. PATCH token strictly matches storage + key AND validates entryId key/storage consistency
      const p1 = await reqJson('PATCH', '/api/settings/test-envs/' + idS + '/token', {
        storage: 'sessionStorage',
        key: 'tk',
        value: 'session-only-val',
      });
      assert.equal(p1.status, 200);
      assert.equal(p1.data.profile.storage_entries.length, 2);
      const firstEntryId = p1.data.profile.storage_entries[0].id;
      const pMismatch = await reqJson('PATCH', '/api/settings/test-envs/' + idS + '/token', {
        entryId: firstEntryId,
        storage: 'cookie',
        key: 'tk',
        value: 'should-reject-409',
      });
      assert.equal(pMismatch.status, 409);

      // 4. getLatestTestRunsByWorkitem keeps prior completed run while a new blank retest is running
      const now = Date.now();
      createRunRecord({
        id: 'run-fail-1',
        workitem_id: 'tc:r1:retest',
        workitem_serial: 'TC-99',
        workitem_subject: 'Retest check',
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
        status: 'waiting_review',
        branch_name: '',
        base_branch: '',
        worktree_path: '',
        session_id: '',
        user_notes: '',
        test_verdict: 'fail',
        test_verdict_source: 'auto',
        test_executed_at: now - 5000,
        summary: '',
        error_message: '',
        mr_url: '',
        created_at: now - 5000,
        updated_at: now - 4000,
      });
      createRunRecord({
        id: 'run-retest-2',
        workitem_id: 'tc:r1:retest',
        workitem_serial: 'TC-99',
        workitem_subject: 'Retest check',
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
        status: 'running',
        branch_name: '',
        base_branch: '',
        worktree_path: '',
        session_id: '',
        user_notes: '',
        test_verdict: '',
        test_verdict_source: '',
        test_executed_at: now,
        retest_of_run_id: 'run-fail-1',
        summary: '',
        error_message: '',
        mr_url: '',
        created_at: now,
        updated_at: now,
      });
      assert.equal(getLatestTestRunsByWorkitem().get('tc:r1:retest')?.id, 'run-fail-1');
      updateRunRecord('run-retest-2', { status: 'waiting_review', test_verdict: 'pass' });
      assert.equal(getLatestTestRunsByWorkitem().get('tc:r1:retest')?.id, 'run-retest-2');

      console.log('SETTINGS_AND_RETEST_SQL_OK');
    } finally {
      await new Promise((r) => server.close(r));
    }
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve('server'),
      env: { ...process.env, CODEUP_DATA_DIR: tmpDir, CODEUP_DB_PATH: dbPath },
      encoding: 'utf8',
    });
    assert.ok(out.includes('SETTINGS_AND_RETEST_SQL_OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('listRunScreenshots and readEmbeddableRunScreenshots reject symlinked screenshots root directories', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-shot-sym-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-outside-shots-'));
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { RUN_ASSETS_DIR } from './dist/config.js';
    import { listRunScreenshots, readEmbeddableRunScreenshots } from './dist/testing/service.js';

    const outsideDir = process.env.TEST_OUTSIDE_DIR;
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const outsideShot = path.join(outsideDir, 'stolen.png');
    fs.writeFileSync(outsideShot, pngBytes);

    const runDir = path.join(RUN_ASSETS_DIR, 'run-sym-1');
    fs.mkdirSync(runDir, { recursive: true });
    const symShots = path.join(runDir, 'screenshots');
    fs.symlinkSync(outsideDir, symShots, process.platform === 'win32' ? 'junction' : 'dir');

    const run = {
      id: 'run-sym-1',
      workitem_id: 'tc:r1:c1',
      workitem_serial: 'TC-1',
      workitem_subject: 'Sym test',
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
      status: 'waiting_review',
      branch_name: '',
      base_branch: '',
      worktree_path: '',
      session_id: '',
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: Date.now(),
      updated_at: Date.now(),
    };
    assert.equal(listRunScreenshots(run, []).length, 0);
    const emb = readEmbeddableRunScreenshots(run, [path.join(symShots, 'stolen.png'), outsideShot]);
    assert.equal(emb.images.length, 0);
    assert.equal(emb.skipped.length, 2);

    // Also reject a scratch sandbox whose parent run-assets/<runId> directory is a symlink/junction to outsideDir
    const outsideNestedWs = path.join(outsideDir, 'workspace');
    fs.mkdirSync(outsideNestedWs, { recursive: true });
    const outsideNestedShot = path.join(outsideNestedWs, 'escaped.png');
    fs.writeFileSync(outsideNestedShot, pngBytes);
    const symRunDir = path.join(RUN_ASSETS_DIR, 'run-sym-parent');
    fs.symlinkSync(outsideDir, symRunDir, process.platform === 'win32' ? 'junction' : 'dir');
    const symParentRun = {
      ...run,
      id: 'run-sym-parent',
      worktree_path: path.join(symRunDir, 'workspace'),
    };
    assert.equal(listRunScreenshots(symParentRun, []).length, 0);
    const embParent = readEmbeddableRunScreenshots(symParentRun, [path.join(symRunDir, 'workspace', 'escaped.png')]);
    assert.equal(embParent.images.length, 0);

    // Also reject a scratch run pointing directly to an outside directory not under RUN_ASSETS_DIR/<runId>
    const externalScratchRun = {
      ...run,
      id: 'run-ext-scratch',
      worktree_path: outsideNestedWs,
    };
    assert.equal(listRunScreenshots(externalScratchRun, []).length, 0);
    assert.equal(readEmbeddableRunScreenshots(externalScratchRun, [outsideNestedShot]).images.length, 0);
    console.log('SYMLINK_SHOT_GUARD_OK');
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve('server'),
      env: { ...process.env, CODEUP_DATA_DIR: tmpDir, CODEUP_DB_PATH: dbPath, TEST_OUTSIDE_DIR: outsideDir },
      encoding: 'utf8',
    });
    assert.ok(out.includes('SYMLINK_SHOT_GUARD_OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('symlinked RUN_ASSETS_DIR root and <runId> are rejected consistently across ensure, verify, scan, embed, open-target, and /local-image route', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-root-sym-'));
  const isolatedTmp = path.join(tmpDir, 'isolated-tmp');
  fs.mkdirSync(isolatedTmp, { recursive: true });
  const dbPath = path.join(tmpDir, 'test.db');
  const outsideAssets = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-outside-assets-'));
  const script = `
    import assert from 'node:assert/strict';
    import express from 'express';
    import fs from 'node:fs';
    import http from 'node:http';
    import path from 'node:path';
    import { RUN_ASSETS_DIR } from './dist/config.js';
    import { createRunRecord } from './dist/db/index.js';
    import { resolveOpenScreenshotsRequest, runsRouter } from './dist/routes/runs.js';
    import {
      ensureRunScreenshotsDir,
      getVerifiedRunAssetsDir,
      getVerifiedRunAssetsRoot,
      getVerifiedRunScreenshotsDir,
      listRunScreenshots,
      readEmbeddableRunScreenshots,
      resolveRunScreenshotsOpenTarget,
    } from './dist/testing/service.js';

    const outsideAssets = process.env.TEST_OUTSIDE_ASSETS;
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const outsideShotDir = path.join(outsideAssets, 'runrootsym1', 'screenshots');
    fs.mkdirSync(outsideShotDir, { recursive: true });
    fs.writeFileSync(path.join(outsideShotDir, 'stolen.png'), pngBytes);

    // Replace RUN_ASSETS_DIR itself with a symlink/junction pointing to outsideAssets (outside isolated os.tmpdir())
    if (fs.existsSync(RUN_ASSETS_DIR)) {
      fs.rmSync(RUN_ASSETS_DIR, { recursive: true, force: true });
    }
    fs.symlinkSync(outsideAssets, RUN_ASSETS_DIR, process.platform === 'win32' ? 'junction' : 'dir');

    const run = {
      id: 'runrootsym1',
      workitem_id: 'tc:r1:c1',
      workitem_serial: 'TC-1',
      workitem_subject: 'Root symlink test',
      workitem_type: '功能测试',
      repo_id: '__testcase_scratch__',
      runner: 'pi',
      model: '',
      effort: '',
      actual_model: '',
      actual_effort: '',
      last_usage: '{}',
      permission_mode: 'default',
      workspace_mode: 'direct',
      mode: 'execute',
      status: 'waiting_review',
      branch_name: '',
      base_branch: '',
      worktree_path: path.join(RUN_ASSETS_DIR, 'runrootsym1', 'workspace'),
      session_id: '',
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: Date.now(),
      updated_at: Date.now(),
    };
    createRunRecord(run);

    assert.equal(getVerifiedRunAssetsRoot(), null);
    assert.equal(getVerifiedRunAssetsDir(run.id), null);
    assert.equal(getVerifiedRunScreenshotsDir(run.id), null);
    assert.throws(() => ensureRunScreenshotsDir(run.id), /符号链接|目录联接/);
    assert.equal(listRunScreenshots(run, []).length, 0);
    const stolenViaSym = path.join(RUN_ASSETS_DIR, run.id, 'screenshots', 'stolen.png');
    const emb = readEmbeddableRunScreenshots(run, [stolenViaSym]);
    assert.equal(emb.images.length, 0);
    assert.equal(emb.skipped.length, 1);
    const openRes = resolveRunScreenshotsOpenTarget({ run, screenshots: [] });
    assert.equal(openRes.ok, false);
    assert.equal(openRes.status, 403);

    // Actual HTTP /local-image route must ALSO reject symlinked RUN_ASSETS_DIR root with 403!
    const app = express();
    app.use(express.json());
    app.use('/api/runs', runsRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = 'http://127.0.0.1:' + server.address().port;
    try {
      const rootImgRes = await fetch(
        baseUrl + '/api/runs/' + run.id + '/local-image?path=' + encodeURIComponent(stolenViaSym)
      );
      assert.equal(rootImgRes.status, 403, '/local-image must reject symlinked RUN_ASSETS_DIR root');

      // Priority deny: /open-file must ALSO reject symlinked RUN_ASSETS_DIR root with 403
      const stolenTxt = path.join(outsideShotDir, 'secret.txt');
      fs.writeFileSync(stolenTxt, 'secret', 'utf8');
      const rootOpenFileRes = await fetch(baseUrl + '/api/runs/' + run.id + '/open-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path.join(RUN_ASSETS_DIR, run.id, 'screenshots', 'secret.txt') }),
      });
      assert.equal(rootOpenFileRes.status, 403, '/open-file must reject symlinked RUN_ASSETS_DIR root');

      // Priority deny even when symlink target lives INSIDE os.tmpdir() (cannot be re-authorized by generic tmpdir root!)
      const tmpTarget = path.join(process.env.TEMP, 'overlap-target');
      fs.mkdirSync(path.join(tmpTarget, 'runoverlap1', 'screenshots'), { recursive: true });
      fs.writeFileSync(path.join(tmpTarget, 'runoverlap1', 'screenshots', 'shot.png'), pngBytes);
      fs.writeFileSync(path.join(tmpTarget, 'runoverlap1', 'screenshots', 'note.txt'), 'hi', 'utf8');
      fs.rmSync(RUN_ASSETS_DIR, { recursive: true, force: true });
      fs.symlinkSync(tmpTarget, RUN_ASSETS_DIR, process.platform === 'win32' ? 'junction' : 'dir');
      createRunRecord({
        ...run,
        id: 'runoverlap1',
        worktree_path: path.join(RUN_ASSETS_DIR, 'runoverlap1', 'workspace'),
      });
      const overlapImgRes = await fetch(
        baseUrl +
          '/api/runs/runoverlap1/local-image?path=' +
          encodeURIComponent(path.join(RUN_ASSETS_DIR, 'runoverlap1', 'screenshots', 'shot.png'))
      );
      assert.equal(overlapImgRes.status, 403, 'managed RUN_ASSETS_DIR denial must NOT be overridden by os.tmpdir()');
      const overlapFileRes = await fetch(baseUrl + '/api/runs/runoverlap1/open-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path.join(RUN_ASSETS_DIR, 'runoverlap1', 'screenshots', 'note.txt') }),
      });
      assert.equal(overlapFileRes.status, 403, '/open-file managed denial must NOT be overridden by os.tmpdir()');

      // Now restore RUN_ASSETS_DIR as a real dir, and make <runId> itself a symlink/junction -> still 403 everywhere!
      fs.rmSync(RUN_ASSETS_DIR, { recursive: true, force: true });
      fs.mkdirSync(RUN_ASSETS_DIR, { recursive: true });
      const runDirLink = path.join(RUN_ASSETS_DIR, 'runidlink01');
      fs.symlinkSync(path.join(outsideAssets, 'runrootsym1'), runDirLink, process.platform === 'win32' ? 'junction' : 'dir');
      const runIdLinkRec = {
        ...run,
        id: 'runidlink01',
        worktree_path: path.join(runDirLink, 'workspace'),
      };
      createRunRecord(runIdLinkRec);
      const runLinkOpenTarget = resolveRunScreenshotsOpenTarget({ run: runIdLinkRec, screenshots: [] });
      assert.equal(runLinkOpenTarget.ok, false);
      assert.equal(runLinkOpenTarget.status, 403, 'open-target must reject symlinked <runId> dir');
      const runLinkImgRes = await fetch(
        baseUrl +
          '/api/runs/runidlink01/local-image?path=' +
          encodeURIComponent(path.join(runDirLink, 'screenshots', 'stolen.png'))
      );
      assert.equal(runLinkImgRes.status, 403, '/local-image must reject symlinked <runId> asset dir');
      const runLinkOpenFileRes = await fetch(baseUrl + '/api/runs/runidlink01/open-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path.join(runDirLink, 'screenshots', 'secret.txt') }),
      });
      assert.equal(runLinkOpenFileRes.status, 403, '/open-file must reject symlinked <runId> asset dir');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    console.log('RUN_ASSETS_ROOT_SYMLINK_GUARD_OK');
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve('server'),
      env: {
        ...process.env,
        TEMP: isolatedTmp,
        TMP: isolatedTmp,
        TMPDIR: isolatedTmp,
        CODEUP_DATA_DIR: tmpDir,
        CODEUP_DB_PATH: dbPath,
        TEST_OUTSIDE_ASSETS: outsideAssets,
      },
      encoding: 'utf8',
    });
    assert.ok(out.includes('RUN_ASSETS_ROOT_SYMLINK_GUARD_OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideAssets, { recursive: true, force: true });
  }
});

test('resolveRunScreenshotsOpenTarget & ownership guards: CSV/ZIP-only, reportEventSeq parity, container/worktree ownership isolation, non-file/empty-file & symlink rejection', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-open-target-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-open-outside-'));
  const script = `
    import assert from 'node:assert/strict';
    import express from 'express';
    import fs from 'node:fs';
    import http from 'node:http';
    import path from 'node:path';
    import { WORKTREES_DIR, ensureDataDirs } from './dist/config.js';
    import {
      appendRunEvent,
      createRunRecord,
      replaceRunWorkspaces,
    } from './dist/db/index.js';
    import {
      MANAGED_CONTAINER_MARKER_FILE,
      recordWorktreeRegistryEntry,
      writeManagedContainerMarker,
    } from './dist/git/worktree-registry.js';
    import { resolveOpenScreenshotsRequest, runsRouter } from './dist/routes/runs.js';
    import {
      ensureRunScreenshotsDir,
      listRunScreenshots,
      readEmbeddableRunScreenshots,
      resolveRunScreenshotsOpenTarget,
    } from './dist/testing/service.js';

    ensureDataDirs();
    const outsideDir = process.env.TEST_OUTSIDE_DIR;
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const baseRun = {
      workitem_id: 'wi-open-1',
      workitem_serial: 'FGWH-1',
      workitem_subject: 'Open target test',
      workitem_type: '任务',
      repo_id: 'repo-1',
      runner: 'pi',
      model: '',
      effort: '',
      actual_model: '',
      actual_effort: '',
      last_usage: '{}',
      permission_mode: 'default',
      workspace_mode: 'worktree',
      mode: 'execute',
      status: 'waiting_review',
      branch_name: 'ai/test',
      base_branch: 'develop',
      worktree_path: '',
      session_id: '',
      user_notes: '',
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: Date.now(),
      updated_at: Date.now(),
    };

    // Case 1: Managed screenshotsDir has ONLY CSV/ZIP while actual PNG lives in an owned Worktree -> must choose Worktree
    const wtDir = path.join(WORKTREES_DIR, 'wt-csv-only');
    fs.mkdirSync(wtDir, { recursive: true });
    recordWorktreeRegistryEntry(wtDir, {
      runId: 'openrun01',
      repoCommonDir: '/repo/.git',
      linkedNodeModules: [],
      copiedIgnoredBaseline: {},
      createdAt: Date.now(),
    });
    const wtPng = path.join(wtDir, '01-wt.png');
    fs.writeFileSync(wtPng, pngBytes);
    const shotsDir1 = ensureRunScreenshotsDir('openrun01');
    fs.writeFileSync(path.join(shotsDir1, 'export.csv'), 'a,b\\n1,2\\n', 'utf8');
    fs.writeFileSync(path.join(shotsDir1, 'bundle.zip'), 'PK', 'utf8');

    const run1 = { ...baseRun, id: 'openrun01', worktree_path: wtDir };
    createRunRecord(run1);
    const shots1 = listRunScreenshots(run1, []);
    assert.equal(shots1.length, 1);
    const target1 = resolveRunScreenshotsOpenTarget({ run: run1, screenshots: shots1 });
    assert.equal(target1.ok, true);
    assert.equal(target1.directory, fs.realpathSync(wtDir));

    // Case 2: Both managed screenshotsDir and Worktree have PNGs;
    // - selectedScreenshotPath for Worktree PNG opens Worktree
    // - directory named fake-dir.png, 0-byte empty.png, out-of-scope file -> 403
    // - non-string / blank selectedScreenshotPath -> 400
    const managedPng = path.join(shotsDir1, '02-managed.png');
    fs.writeFileSync(managedPng, pngBytes);
    const fakeDirPng = path.join(shotsDir1, 'fake-dir.png');
    fs.mkdirSync(fakeDirPng, { recursive: true });
    const emptyPng = path.join(shotsDir1, 'empty.png');
    fs.writeFileSync(emptyPng, Buffer.alloc(0));

    const shots2 = listRunScreenshots(run1, [
      {
        id: 99,
        run_id: 'openrun01',
        seq: 99,
        kind: 'message',
        title: 'AI',
        content: '![dir](' + fakeDirPng + ') ![empty](' + emptyPng + ')',
        meta: '{}',
        created_at: Date.now(),
      },
    ]);
    assert.equal(shots2.some((s) => s.name === 'fake-dir.png' || s.name === 'empty.png'), false, 'listRunScreenshots must reject directory-named png and 0-byte png');
    const embedBadFiles = readEmbeddableRunScreenshots(run1, [fakeDirPng, emptyPng]);
    assert.equal(embedBadFiles.images.length, 0);
    assert.equal(embedBadFiles.skipped.length, 2, 'readEmbeddableRunScreenshots must reject directory-named png and 0-byte png');
    const targetSelectedWt = resolveRunScreenshotsOpenTarget({
      run: run1,
      screenshots: shots2,
      selectedScreenshotPath: wtPng,
    });
    assert.equal(targetSelectedWt.ok, true);
    assert.equal(targetSelectedWt.source, 'selected');
    assert.equal(targetSelectedWt.directory, fs.realpathSync(wtDir));

    const fakeDirRes = resolveRunScreenshotsOpenTarget({
      run: run1,
      screenshots: shots2,
      selectedScreenshotPath: fakeDirPng,
    });
    assert.equal(fakeDirRes.ok, false);
    assert.equal(fakeDirRes.status, 403);

    const emptyFileRes = resolveRunScreenshotsOpenTarget({
      run: run1,
      screenshots: shots2,
      selectedScreenshotPath: emptyPng,
    });
    assert.equal(emptyFileRes.ok, false);
    assert.equal(emptyFileRes.status, 403);

    const blankRes = resolveRunScreenshotsOpenTarget({
      run: run1,
      screenshots: shots2,
      selectedScreenshotPath: '   ',
    });
    assert.equal(blankRes.ok, false);
    assert.equal(blankRes.status, 400);

    const nonStrRes = resolveRunScreenshotsOpenTarget({
      run: run1,
      screenshots: shots2,
      selectedScreenshotPath: 12345,
    });
    assert.equal(nonStrRes.ok, false);
    assert.equal(nonStrRes.status, 400);

    const outsidePng = path.join(outsideDir, 'evil.png');
    fs.writeFileSync(outsidePng, pngBytes);
    const targetEvil = resolveRunScreenshotsOpenTarget({
      run: run1,
      screenshots: shots2,
      selectedScreenshotPath: outsidePng,
    });
    assert.equal(targetEvil.ok, false);
    assert.equal(targetEvil.status, 403);

    // Case 3: reportEventSeq parity — Event 1 references wtPng, Event 2 (newer) references managedPng
    // Ensuring timestamps make managedPng newer than wtPng:
    const pastSec = (Date.now() - 10_000) / 1000;
    fs.utimesSync(wtPng, pastSec, pastSec);
    const ev1 = appendRunEvent({
      run_id: 'openrun01',
      kind: 'message',
      title: '历史报告',
      content: '![old](' + wtPng + ')',
      meta: '{}',
      created_at: Date.now() - 10_000,
    });
    const ev2 = appendRunEvent({
      run_id: 'openrun01',
      kind: 'message',
      title: '最新报告',
      content: '![new](' + managedPng + ')',
      meta: '{}',
      created_at: Date.now(),
    });
    const shotsForEv1 = listRunScreenshots(run1, [ev1, ev2], undefined, { reportEventSeq: ev1.seq });
    const targetEv1 = resolveRunScreenshotsOpenTarget({ run: run1, screenshots: shotsForEv1 });
    assert.equal(targetEv1.ok, true);
    assert.equal(targetEv1.directory, fs.realpathSync(wtDir), 'reportEventSeq=ev1 must select Worktree dir');
    const shotsAll = listRunScreenshots(run1, [ev1, ev2]);
    const targetAll = resolveRunScreenshotsOpenTarget({ run: run1, screenshots: shotsAll });
    assert.equal(targetAll.ok, true);
    assert.equal(targetAll.directory, fs.realpathSync(shotsDir1), 'latest report without seq selects managed screenshotsDir');

    // Verify HTTP GET ?reportEventSeq & POST /open-screenshots parameter validation
    const app = express();
    app.use(express.json());
    app.use('/api/runs', runsRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = 'http://127.0.0.1:' + server.address().port;
    try {
      const getEv1 = await fetch(baseUrl + '/api/runs/openrun01/screenshots?reportEventSeq=' + ev1.seq);
      assert.equal(getEv1.status, 200);
      const getEv1Json = await getEv1.json();
      assert.equal(getEv1Json.openDir, fs.realpathSync(wtDir));

      // Exact POST route resolver alignment with GET for valid reportEventSeq (without spawning Explorer)
      const postResolvedEv1 = resolveOpenScreenshotsRequest(run1, { reportEventSeq: ev1.seq });
      assert.equal(postResolvedEv1.ok, true);
      assert.equal(postResolvedEv1.directory, getEv1Json.openDir, 'POST open-screenshots must match GET openDir for valid reportEventSeq');
      const postResolvedAll = resolveOpenScreenshotsRequest(run1, {});
      assert.equal(postResolvedAll.ok, true);

      const getAll = await fetch(baseUrl + '/api/runs/openrun01/screenshots');
      assert.equal(getAll.status, 200);
      const getAllJson = await getAll.json();
      assert.equal(getAllJson.openDir, fs.realpathSync(shotsDir1));
      assert.equal(postResolvedAll.directory, getAllJson.openDir, 'POST default open-screenshots must match GET default openDir');

      // Both GET and POST reject invalid reportEventSeq consistently with 400 (including unsafe integers > MAX_SAFE_INTEGER)
      for (const badQuery of ['0', '-5', 'abc', '', '9007199254740992', '1e100']) {
        const badGet = await fetch(
          baseUrl + '/api/runs/openrun01/screenshots?reportEventSeq=' + encodeURIComponent(badQuery)
        );
        assert.equal(badGet.status, 400, 'GET invalid reportEventSeq must return 400: ' + badQuery);
      }

      for (const badBody of [
        { screenshotPath: '' },
        { screenshotPath: '   ' },
        { screenshotPath: 123 },
        { reportEventSeq: 0 },
        { reportEventSeq: -5 },
        { reportEventSeq: 'abc' },
        { reportEventSeq: '' },
        { reportEventSeq: null },
        { reportEventSeq: 9007199254740992 },
        { reportEventSeq: 1e100 },
      ]) {
        const badRes = await fetch(baseUrl + '/api/runs/openrun01/open-screenshots', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody),
        });
        assert.equal(badRes.status, 400, 'invalid open-screenshots body must return 400: ' + JSON.stringify(badBody));
      }
      for (const forbiddenShot of [fakeDirPng, emptyPng, outsidePng]) {
        const badRes = await fetch(baseUrl + '/api/runs/openrun01/open-screenshots', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ screenshotPath: forbiddenShot }),
        });
        assert.equal(badRes.status, 403, 'invalid screenshot target must return 403: ' + forbiddenShot);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Case 4: Strict ownership fail-closed checks:
    // 4a. Managed worktree missing registry entry -> blocked across scan, embed, open
    const unregWt = path.join(WORKTREES_DIR, 'wt-missing-reg');
    fs.mkdirSync(unregWt, { recursive: true });
    const unregShot = path.join(unregWt, 'leak.png');
    fs.writeFileSync(unregShot, pngBytes);
    const unregRun = { ...baseRun, id: 'openrun_unreg', worktree_path: unregWt };
    assert.equal(listRunScreenshots(unregRun, []).length, 0);
    assert.equal(readEmbeddableRunScreenshots(unregRun, [unregShot]).images.length, 0);
    assert.equal(resolveRunScreenshotsOpenTarget({ run: unregRun, screenshots: [] }).status, 403);

    // 4b. Managed worktree owned by a DIFFERENT runId -> blocked across scan, embed, open
    const foreignWt = path.join(WORKTREES_DIR, 'wt-foreign-owner');
    fs.mkdirSync(foreignWt, { recursive: true });
    recordWorktreeRegistryEntry(foreignWt, {
      runId: 'other-run-owner',
      repoCommonDir: '/repo/.git',
      linkedNodeModules: [],
      copiedIgnoredBaseline: {},
      createdAt: Date.now(),
    });
    const foreignShot = path.join(foreignWt, 'secret.png');
    fs.writeFileSync(foreignShot, pngBytes);
    const foreignRun = { ...baseRun, id: 'openrun_foreign', worktree_path: foreignWt };
    assert.equal(listRunScreenshots(foreignRun, []).length, 0);
    assert.equal(readEmbeddableRunScreenshots(foreignRun, [foreignShot]).images.length, 0);
    assert.equal(resolveRunScreenshotsOpenTarget({ run: foreignRun, screenshots: [] }).status, 403);

    // 4c. Managed ws-* container with missing marker, corrupt JSON marker, wrong runId, OR symlinked marker ->
    //     blocked across scan, embed, AND open-target!
    const assertContainerRejectedAll = (containerDir, runId, label) => {
      const childShot = path.join(containerDir, 'direct.png');
      fs.writeFileSync(childShot, pngBytes);
      const r = { ...baseRun, id: runId, worktree_path: '', workspace_root_path: containerDir };
      assert.equal(listRunScreenshots(r, []).length, 0, label + ': scan must reject');
      assert.equal(readEmbeddableRunScreenshots(r, [childShot]).images.length, 0, label + ': embed must reject');
      assert.equal(resolveRunScreenshotsOpenTarget({ run: r, screenshots: [] }).status, 403, label + ': open must return 403');
    };

    const cNoMarker = path.join(WORKTREES_DIR, 'ws-no-marker');
    fs.mkdirSync(cNoMarker, { recursive: true });
    assertContainerRejectedAll(cNoMarker, 'openrun_c1', 'missing marker');

    const cCorrupt = path.join(WORKTREES_DIR, 'ws-corrupt-marker');
    fs.mkdirSync(cCorrupt, { recursive: true });
    fs.writeFileSync(path.join(cCorrupt, MANAGED_CONTAINER_MARKER_FILE), '{not-valid-json', 'utf8');
    assertContainerRejectedAll(cCorrupt, 'openrun_c2', 'corrupt marker');

    const cWrongOwner = path.join(WORKTREES_DIR, 'ws-wrong-owner');
    fs.mkdirSync(cWrongOwner, { recursive: true });
    writeManagedContainerMarker(cWrongOwner, { runId: 'someone-else' });
    assertContainerRejectedAll(cWrongOwner, 'openrun_c3', 'wrong runId marker');

    const cSymMarker = path.join(WORKTREES_DIR, 'ws-sym-marker');
    fs.mkdirSync(cSymMarker, { recursive: true });
    const extMarkerTarget = path.join(outsideDir, 'forged-marker.json');
    fs.writeFileSync(
      extMarkerTarget,
      JSON.stringify({ version: 1, kind: 'codeup-multi-workspace-container', runId: 'openrun_c4' }),
      'utf8'
    );
    try {
      fs.symlinkSync(extMarkerTarget, path.join(cSymMarker, MANAGED_CONTAINER_MARKER_FILE), 'file');
      assertContainerRejectedAll(cSymMarker, 'openrun_c4', 'symlinked marker');
    } catch (err) {
      // On Windows without Developer Mode / admin privilege, file symlinks may throw EPERM; skip only on EPERM
      if (err?.code !== 'EPERM') throw err;
    }

    // 4d. Reverse isolation: INVALID parent ws-* container (corrupt marker) + VALID-registry child worktree
    //     -> child worktree MUST be excluded from scan, embed, default open-target (403!), AND /local-image + /open-file!
    const badParentContainer = path.join(WORKTREES_DIR, 'ws-bad-parent-iso');
    fs.mkdirSync(badParentContainer, { recursive: true });
    fs.writeFileSync(path.join(badParentContainer, MANAGED_CONTAINER_MARKER_FILE), '{corrupt', 'utf8');
    const childUnderBadParent = path.join(badParentContainer, 'repo-child-valid-reg');
    fs.mkdirSync(childUnderBadParent, { recursive: true });
    recordWorktreeRegistryEntry(childUnderBadParent, {
      runId: 'openrun_rev_iso',
      repoCommonDir: '/repo-child/.git',
      linkedNodeModules: [],
      copiedIgnoredBaseline: {},
      createdAt: Date.now(),
    });
    const revChildShot = path.join(childUnderBadParent, 'child.png');
    const revChildCode = path.join(childUnderBadParent, 'index.ts');
    fs.writeFileSync(revChildShot, pngBytes);
    fs.writeFileSync(revChildCode, 'export const x = 1;\\n', 'utf8');
    const revIsoRun = {
      ...baseRun,
      id: 'openrun_rev_iso',
      worktree_path: childUnderBadParent,
      workspace_root_path: badParentContainer,
    };
    createRunRecord(revIsoRun);
    replaceRunWorkspaces('openrun_rev_iso', [
      {
        id: 'openrun_rev_iso:primary',
        run_id: 'openrun_rev_iso',
        repo_id: 'r-rev',
        repo_name: 'repo-child',
        source_path: '/repo-child',
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: childUnderBadParent,
        branch_name: 'ai/rev',
        base_branch: 'develop',
        repo_common_dir: '/repo-child/.git',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: Date.now(),
      },
    ]);
    assert.equal(listRunScreenshots(revIsoRun, []).length, 0, 'child under blocked parent container must not be scanned');
    assert.equal(readEmbeddableRunScreenshots(revIsoRun, [revChildShot]).images.length, 0, 'child under blocked parent container must not be embedded');
    const revOpen = resolveRunScreenshotsOpenTarget({ run: revIsoRun, screenshots: [] });
    assert.equal(revOpen.ok, false, 'child under blocked parent container must NOT become fallback open target');
    assert.equal(revOpen.status, 403);

    // Also verify HTTP /local-image and /open-file reject child under blocked parent container with 403 (even under os.tmpdir()!)
    const app2 = express();
    app2.use(express.json());
    app2.use('/api/runs', runsRouter);
    const server2 = http.createServer(app2);
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    const baseUrl2 = 'http://127.0.0.1:' + server2.address().port;
    try {
      const revImgRes = await fetch(
        baseUrl2 + '/api/runs/openrun_rev_iso/local-image?path=' + encodeURIComponent(revChildShot)
      );
      assert.equal(revImgRes.status, 403, '/local-image must reject child under blocked parent container');
      const revCodeRes = await fetch(baseUrl2 + '/api/runs/openrun_rev_iso/open-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: revChildCode }),
      });
      assert.equal(revCodeRes.status, 403, '/open-file must reject child under blocked parent container');
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }

    // Case 5: Valid parent ws-* container MUST NEVER re-authorize a conflicting child worktree!
    const validContainer = path.join(WORKTREES_DIR, 'ws-parent-iso');
    fs.mkdirSync(validContainer, { recursive: true });
    writeManagedContainerMarker(validContainer, { runId: 'openrun_iso' });
    const ownedChild = path.join(validContainer, 'repo-good');
    const conflictChild = path.join(validContainer, 'repo-conflict');
    fs.mkdirSync(ownedChild, { recursive: true });
    fs.mkdirSync(conflictChild, { recursive: true });
    recordWorktreeRegistryEntry(ownedChild, {
      runId: 'openrun_iso',
      repoCommonDir: '/repo-good/.git',
      linkedNodeModules: [],
      copiedIgnoredBaseline: {},
      createdAt: Date.now(),
    });
    recordWorktreeRegistryEntry(conflictChild, {
      runId: 'other-run-hijack',
      repoCommonDir: '/repo-conflict/.git',
      linkedNodeModules: [],
      copiedIgnoredBaseline: {},
      createdAt: Date.now(),
    });
    const goodChildShot = path.join(ownedChild, 'ok.png');
    const badChildShot = path.join(conflictChild, 'stolen.png');
    fs.writeFileSync(goodChildShot, pngBytes);
    fs.writeFileSync(badChildShot, pngBytes);
    const isoRun = {
      ...baseRun,
      id: 'openrun_iso',
      worktree_path: ownedChild,
      workspace_root_path: validContainer,
    };
    createRunRecord(isoRun);
    replaceRunWorkspaces('openrun_iso', [
      {
        id: 'openrun_iso:primary',
        run_id: 'openrun_iso',
        repo_id: 'r-good',
        repo_name: 'repo-good',
        source_path: '/repo-good',
        is_git: true,
        role: 'primary',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: ownedChild,
        branch_name: 'ai/iso',
        base_branch: 'develop',
        repo_common_dir: '/repo-good/.git',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 0,
        created_at: Date.now(),
      },
      {
        id: 'openrun_iso:ws1',
        run_id: 'openrun_iso',
        repo_id: 'r-conflict',
        repo_name: 'repo-conflict',
        source_path: '/repo-conflict',
        is_git: true,
        role: 'linked',
        access: 'write',
        workspace_mode: 'worktree',
        worktree_path: conflictChild,
        branch_name: 'ai/iso',
        base_branch: 'develop',
        repo_common_dir: '/repo-conflict/.git',
        mr_url: '',
        delivery_status: 'pending',
        delivered_head_oid: '',
        sort_order: 1,
        created_at: Date.now(),
      },
    ]);
    const isoShots = listRunScreenshots(isoRun, [
      {
        id: 1,
        run_id: 'openrun_iso',
        seq: 1,
        kind: 'message',
        title: 'AI',
        content: '![' + 'good](' + goodChildShot + ') ![bad](' + badChildShot + ')',
        meta_json: '',
        created_at: Date.now(),
      },
    ]);
    assert.deepEqual(isoShots.map((s) => s.name), ['ok.png'], 'conflicting child worktree must NOT be scanned via valid parent container');
    assert.equal(readEmbeddableRunScreenshots(isoRun, [badChildShot]).images.length, 0);
    const badSelected = resolveRunScreenshotsOpenTarget({
      run: isoRun,
      screenshots: isoShots,
      selectedScreenshotPath: badChildShot,
    });
    assert.equal(badSelected.ok, false);
    assert.equal(badSelected.status, 403, 'valid parent container must NOT re-authorize conflicting child worktree');

    // Case 6: Symlinked/junctioned fallbacks (worktree, ws-* container, direct workspace) -> all 403
    const symWt = path.join(WORKTREES_DIR, 'wt-sym-fallback');
    fs.symlinkSync(outsideDir, symWt, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(
      resolveRunScreenshotsOpenTarget({ run: { ...baseRun, id: 'openrun02', worktree_path: symWt }, screenshots: [] }).status,
      403
    );

    const symContainer = path.join(WORKTREES_DIR, 'ws-sym-container');
    fs.symlinkSync(outsideDir, symContainer, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(
      resolveRunScreenshotsOpenTarget({
        run: { ...baseRun, id: 'openrun03', worktree_path: '', workspace_root_path: symContainer },
        screenshots: [],
      }).status,
      403
    );

    const symDirect = path.join(outsideDir, 'direct-link');
    const realSub = path.join(outsideDir, 'real-sub');
    fs.mkdirSync(realSub, { recursive: true });
    fs.symlinkSync(realSub, symDirect, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(
      resolveRunScreenshotsOpenTarget({
        run: { ...baseRun, id: 'openrun04', workspace_mode: 'direct', worktree_path: symDirect },
        screenshots: [],
      }).status,
      403
    );

    console.log('OPEN_TARGET_GUARD_OK');
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve('server'),
      env: {
        ...process.env,
        CODEUP_DATA_DIR: tmpDir,
        CODEUP_DB_PATH: dbPath,
        TEST_OUTSIDE_DIR: outsideDir,
      },
      encoding: 'utf8',
    });
    assert.ok(out.includes('OPEN_TARGET_GUARD_OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});
