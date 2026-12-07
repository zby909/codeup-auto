import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYunxiaoRichText } from '../dist/yunxiao/richtext.js';
import {
  buildCrossReverifyPrompt,
  buildCrossReviewPrompt,
  parseReviewVerdict,
} from '../dist/runners/review.js';
import { AGY_READONLY_MUTATING_CMD_REGEX, buildAgyPlanSettings } from '../dist/runners/agy.js';
import { buildCodexExecArgs } from '../dist/runners/codex.js';

test('parseYunxiaoRichText strips XSS bypass variants without corrupting safe URLs', () => {
  const dirty = [
    '<p onclick="alert(1)">需求说明</p>',
    '<img/onerror=alert(2) src=x />',
    '<img src="https://example.com/a.png"onerror=alert(8) />',
    '<img src="data:image/svg+xml,<svg onload=alert(9)>" />',
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="safe" />',
    '<scr<script></script>ipt>window.nested = 1;</script>',
    '<script>window.pwned = 1;</script>',
    '<style>body { display: none; }</style>',
    '<iframe src="https://evil.test"></iframe>',
    '<a href="javascript:alert(3)">q</a>',
    '<a href=javascript:alert(4)>unquoted</a>',
    '<a href="&#106;avascript:alert(5)">entity</a>',
    '<a href="vbscript:msgbox(6)">vbs</a>',
    '<a href="data:text/html,<script>alert(7)</script>">datahtml</a>',
    '<a href="https://example.com/online=1">ok</a>',
    '<table><tr><td>ColA</td><td>ColB</td></tr></table>',
  ].join('');
  const res = parseYunxiaoRichText(dirty, 'WI-100');
  assert.ok(!res.html.includes('<script'), 'should strip script tags including nested smuggling');
  assert.ok(!res.html.includes('<style'), 'should strip style tags');
  assert.ok(!res.html.includes('<iframe'), 'should strip iframe tags');
  assert.ok(!res.html.includes('alert('), 'should strip all inline event handlers and JS payloads');
  assert.ok(!/\b(?:onclick|onerror|onload)\s*=/i.test(res.html), 'should strip quote-adjacent and slash-separated event handlers');
  assert.ok(!/javascript:|vbscript:|data:text\/html|data:image\/svg/i.test(res.html), 'should neutralize dangerous URL schemes and SVG data URLs');
  assert.ok(!res.html.includes('&#106;avascript'), 'should neutralize entity-obfuscated javascript: URLs');
  assert.ok(res.html.includes('https://example.com/online=1'), 'should preserve legitimate URLs containing /online=');
  assert.ok(res.html.includes('data:image/png;base64,iVBORw0KGgo='), 'should allow safe raster data:image/png');
  assert.ok(res.html.includes('target="_blank"'), 'should enforce target=_blank');
  assert.ok(res.markdown.includes('需求说明'), 'should preserve text in markdown');
  assert.ok(!res.markdown.includes('window.pwned'), 'markdown should drop script body');
  assert.ok(res.markdown.includes('ColA') && res.markdown.includes(' | ') && res.markdown.includes('ColB'), 'markdown should separate table cells');
});

test('parseYunxiaoRichText extracts &amp;-encoded Yunxiao image fileIdentifier and rewrites proxyUrl', () => {
  const raw = JSON.stringify({
    htmlValue:
      '<p>截图如下：<img src="https://devops.aliyun.com/file?org=1&amp;fileIdentifier=img_abc_123" alt="报错图" /></p>',
  });
  const res = parseYunxiaoRichText(raw, 'WI-200');
  assert.equal(res.images.length, 1);
  assert.equal(res.images[0].fileId, 'img_abc_123');
  assert.equal(res.images[0].proxyUrl, '/api/yunxiao/workitems/WI-200/files/img_abc_123');
  assert.ok(
    res.html.includes('/api/yunxiao/workitems/WI-200/files/img_abc_123'),
    'HTML img src should be rewritten to local proxy endpoint'
  );
});

test('parseReviewVerdict handles explicit tags, markdown formatting, and Chinese negations safely', () => {
  assert.equal(parseReviewVerdict('结论标记：PASS\n\n未发现阻塞问题。'), 'PASS');
  assert.equal(parseReviewVerdict('1. **总体结论**：**结论标记**: `PASS` ✅'), 'PASS');
  assert.equal(parseReviewVerdict('结论标记：NEEDS_FIX\n\n存在空指针风险。'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：✅ 可直接提交，未见回归'), 'PASS');
  assert.equal(parseReviewVerdict('总体结论：❌ 存在阻塞问题，请修复'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：当前不可直接提交，请先修复边界问题'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：尚未复核通过，存在回归风险'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：不能直接提交，缺少单测'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict(''), 'NEEDS_FIX');
});

test('until-pass cross-review prompts inject convergence guidance on round >= 3', () => {
  const mockRun = {
    id: 'run-1',
    workitem_id: 'wi-1',
    workitem_serial: 'FGWH-1',
    workitem_subject: '测试任务',
    workitem_type: '缺陷',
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
    status: 'running',
    branch_name: 'ai/fgwh-1',
    base_branch: 'develop',
    worktree_path: '/tmp/wt',
    session_id: '',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  const mockDiff = {
    exists: true,
    branchName: 'ai/fgwh-1',
    baseBranch: 'develop',
    files: [{ path: 'src/a.ts', status: 'M', additions: 3, deletions: 1 }],
    patch: 'diff --git a/src/a.ts b/src/a.ts\n+const x = 1;',
  };

  const p1 = buildCrossReviewPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 1,
    autoFix: true,
    untilPass: true,
  });
  assert.ok(p1.includes('直至可提交'), 'round 1 prompt should mention until-pass discipline');

  const p2 = buildCrossReverifyPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 2,
    coderReply: '已修复',
    isFinalCheck: false,
    untilPass: true,
  });
  assert.ok(!p2.includes('收敛提示'), 'round 2 should not inject convergence note yet');

  const p3 = buildCrossReverifyPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 3,
    coderReply: '已修复空值问题',
    isFinalCheck: false,
    untilPass: true,
  });
  assert.ok(p3.includes('收敛提示（第 3 轮'), 'round >= 3 prompt should inject convergence rule');
});

test('buildAgyPlanSettings allows read-only directory/search commands while blocking writes and mutations', () => {
  const settings = buildAgyPlanSettings();
  assert.ok(settings.permissions.allow.includes('read_file(*)'));
  assert.ok(settings.permissions.allow.includes('command(*)'));
  assert.ok(settings.permissions.deny.includes('write_file(*)'));
  assert.ok(
    settings.permissions.deny.includes(`command(regex:${AGY_READONLY_MUTATING_CMD_REGEX})`)
  );

  // Convert Go RE2 inline (?i) prefix to JS RegExp anchored across full line
  const jsPattern = AGY_READONLY_MUTATING_CMD_REGEX.replace(/^\(\?i\)/, '');
  const denyRe = new RegExp(`^(?:${jsPattern})$`, 'i');

  const safeReadCommands = [
    'Get-ChildItem "D:\\code\\copy-feature"',
    'dir /b /s "D:\\code\\ai补充信息临时存放目录\\admin-dashboard\\admin dataset runs pic doc"',
    'rg "del" src/move-copy.ts',
    'Select-String -Pattern "remove" src/index.ts',
    'git status',
    'git diff develop...HEAD',
    'git log -n 10 --oneline',
  ];
  for (const cmd of safeReadCommands) {
    assert.equal(denyRe.test(cmd), false, `read-only command must NOT be blocked: ${cmd}`);
  }

  const mutatingCommands = [
    'Remove-Item "D:\\tmp\\file.txt"',
    'rm -rf dist',
    'cd foo; del bar.txt',
    'git add . && git commit -m "bad"',
    'git push origin main',
    'git reset --hard HEAD~1',
    'Set-Content -Path a.ts -Value "x"',
    'pnpm install lodash',
  ];
  for (const cmd of mutatingCommands) {
    assert.equal(denyRe.test(cmd), true, `mutating command MUST be blocked: ${cmd}`);
  }
});

test('buildCodexExecArgs never combines --sandbox with --approve-for-me and honors all 6 modes', () => {
  const base = { worktreePath: '/tmp/wt', lastMsgFile: '/tmp/out.txt' };

  const wsInit = buildCodexExecArgs({ ...base, mode: 'execute', permissionMode: 'workspace' });
  assert.ok(wsInit.includes('--approve-for-me'));
  assert.ok(!wsInit.includes('-s') && !wsInit.includes('--sandbox'), 'must not combine -s with --approve-for-me');

  const roInit = buildCodexExecArgs({ ...base, mode: 'plan', permissionMode: 'workspace' });
  assert.ok(roInit.includes('-s') && roInit.includes('read-only'));
  assert.ok(roInit.includes('mcp_servers={}'));
  assert.ok(!roInit.includes('--approve-for-me'));

  const fullInit = buildCodexExecArgs({ ...base, mode: 'execute', permissionMode: 'full' });
  assert.ok(fullInit.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!fullInit.includes('-s') && !fullInit.includes('--approve-for-me'));

  const wsResume = buildCodexExecArgs({ ...base, mode: 'execute', permissionMode: 'workspace', resumeSessionId: 'sid-1' });
  assert.ok(wsResume.includes('resume'));
  assert.ok(wsResume.includes('sandbox_mode="workspace-write"'));
  assert.ok(wsResume.includes('approval_policy="never"'));
  assert.ok(!wsResume.includes('--add-dir') && !wsResume.includes('--approve-for-me'));

  const roResume = buildCodexExecArgs({ ...base, mode: 'plan', permissionMode: 'full', resumeSessionId: 'sid-1' });
  assert.ok(roResume.includes('sandbox_mode="read-only"') && roResume.includes('mcp_servers={}'));
  assert.ok(!roResume.includes('--dangerously-bypass-approvals-and-sandbox'));
});
