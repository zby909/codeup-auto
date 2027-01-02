import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseYunxiaoRichText } from '../dist/yunxiao/richtext.js';
import { normalizeWorkitemSummary, parseYunxiaoUrl } from '../dist/yunxiao/client.js';
import {
  buildTestcaseSearchConditions,
  buildTestcaseWebUrl,
  buildTestcaseWorkitemId,
  getTestcaseDetail,
  isTestcaseWorkitemId,
  parseTesthubSteps,
  parseTestcaseWorkitemId,
  testcaseDetailToWorkitemDetail,
} from '../dist/yunxiao/testhub.js';
import {
  inspectGitRepo,
  parseLocalFileHref,
  resolveAllowedRunLocalFile,
} from '../dist/git/service.js';
import { isNonGitRun } from '../dist/runners/manager.js';
import { SCRATCH_REPO_ID } from '../dist/runners/runtime-state.js';
import {
  buildCoderContextBriefPrompt,
  buildCoderFixFromReviewPrompt,
  buildCoderResumeFixPrompt,
  buildCrossReverifyPrompt,
  buildCrossReviewPrompt,
  parseReviewVerdict,
} from '../dist/runners/review.js';
import { AGY_READONLY_MUTATING_CMD_REGEX, buildAgyPlanSettings } from '../dist/runners/agy.js';
import { buildClaudeExecArgs, extractClaudeResultError } from '../dist/runners/claude.js';
import { buildCodexExecArgs } from '../dist/runners/codex.js';
import { resolvePiConfigDefaultModel } from '../dist/runners/models.js';
import {
  buildPiExecArgs,
  computePiResumeToolModifiers,
  encodePiSessionCwdDirName,
  extractPiMessageEndError,
  hasPiSessionTranscriptFile,
  inspectPiSessionTranscriptStatus,
  inspectPiSessionTranscriptTools,
  inspectPiSessionTranscriptToolsFromFile,
  locatePiSessionTranscriptFile,
  resolvePiAgentDir,
  resolvePiDefaultTools,
  resolvePiNativeSessionStorage,
  resolveSafePiSessionStorage,
} from '../dist/runners/pi.js';
import { isLexicalPathInsideRoot, isPathInsideRoot } from '../dist/run-assets.js';
import { extractAttachmentFile } from '../dist/uploads/extract.js';
import { buildFollowupPrompt, buildInitialPrompt } from '../dist/runners/prompt.js';
import { resolveCliSpawnSpec, shouldHideChildWindow } from '../dist/runners/detect.js';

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
    '<a_b onmouseover="alert(10)">custom_underscore</a_b>',
    '<x-evil onfocus="alert(11)" tabindex="1" autofocus>custom_hyphen</x-evil>',
    '<svg:script>alert(12)</svg:script>',
    '<img src=x onerror=alert(13)',
    '<table><tr><td>ColA</td><td>ColB</td></tr></table>',
  ].join('');
  const res = parseYunxiaoRichText(dirty, 'WI-100');
  assert.ok(!res.html.includes('<script'), 'should strip script tags including nested smuggling');
  assert.ok(!res.html.includes('<style'), 'should strip style tags');
  assert.ok(!res.html.includes('<iframe'), 'should strip iframe tags');
  assert.ok(!res.html.includes('<a_b'), 'should strip custom tags containing underscore');
  assert.ok(!res.html.includes('<x-evil'), 'should strip custom tags containing hyphen');
  assert.ok(!res.html.includes('<svg:script'), 'should strip namespaced tags');
  assert.ok(!/\b(?:onclick|onerror|onload|onmouseover|onfocus)\s*=/i.test(res.html), 'should strip all event handlers including on custom or unclosed tags');
  assert.ok(!res.html.includes('alert(') || !res.html.includes('<img src=x'), 'unclosed tags must be entity-escaped');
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
  assert.equal(parseReviewVerdict('总体结论：修复空指针后可直接提交'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：修改上述 2 处问题后即可直接提交'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：待补齐单测后复核通过'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：建议修复后再提交'), 'NEEDS_FIX');
  assert.equal(
    parseReviewVerdict('结论标记：NEEDS_FIX\n\n注意：虽然上轮曾写过 结论标记：PASS，但本轮发现新缺陷。'),
    'NEEDS_FIX'
  );
  assert.equal(
    parseReviewVerdict('1. 结论标记：PASS\n2. 补充说明：结论标记：NEEDS_FIX'),
    'NEEDS_FIX'
  );
  assert.equal(
    parseReviewVerdict('> 上一轮引用：结论标记：PASS\n\n本次复核仍发现阻塞问题，待修复。'),
    'NEEDS_FIX'
  );
  assert.equal(
    parseReviewVerdict('```markdown\n结论标记：PASS\n```\n\n本轮未通过，存在空指针漏洞。'),
    'NEEDS_FIX'
  );
  assert.equal(
    parseReviewVerdict('~~~markdown\n结论标记：PASS\n~~~\n\n本轮仍存在阻塞问题。'),
    'NEEDS_FIX'
  );
  assert.equal(
    parseReviewVerdict('本轮存在阻塞问题。虽然上一轮记录为 结论标记：PASS，但当前仍待修复。'),
    'NEEDS_FIX'
  );
  assert.equal(
    parseReviewVerdict('本轮仍会丢文件。\n\n上轮结论标记：PASS'),
    'NEEDS_FIX'
  );
  assert.equal(
    parseReviewVerdict(`${'背景说明。'.repeat(220)}\n结论标记：PASS`),
    'NEEDS_FIX',
    'tag far outside leading verdict section should not auto-PASS'
  );
  assert.equal(parseReviewVerdict('上轮复核通过，本轮测试失败，拒绝提交。'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：复核通过，单测无测试失败，可直接提交'), 'PASS');
  assert.equal(parseReviewVerdict('结论标记：PASS\n56 项测试通过，测试失败数为 0。'), 'PASS');
  assert.equal(parseReviewVerdict('上轮复核通过，本轮测试失败率为 0.5%，1 项用例失败。'), 'NEEDS_FIX');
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

test('uncommitted reviewScope omits heavy legacy requirements and supports Coder context brief across both scopes', () => {
  const mockRun = {
    id: 'run-inc-1',
    workitem_id: 'wi-inc-1',
    workitem_serial: 'FGWH-543',
    workitem_subject: '重需求页面开发',
    workitem_type: '需求',
    repo_id: 'repo-1',
    runner: 'codex',
    model: 'gpt-5',
    effort: 'high',
    actual_model: 'gpt-5',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'worktree',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'ai/fgwh-543',
    base_branch: 'develop',
    worktree_path: '/tmp/wt',
    session_id: 'sid-coder',
    user_notes: 'OLD_USER_NOTES_SHOULD_NOT_LEAK',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  const mockDiff = {
    exists: true,
    branchName: 'ai/fgwh-543',
    hasUncommitted: true,
    uncommittedFileCount: 1,
    commitCountAhead: 3,
    scope: 'uncommitted',
    baseHeadOid: 'abcdef1234567890',
    files: [{ path: 'src/Card.css', status: 'M', additions: 4, deletions: 2 }],
    patch: 'diff --git a/src/Card.css b/src/Card.css\n+.card { gap: 12px; }',
    statusText: ' M src/Card.css',
  };

  // 1. Coder context brief prompt for both uncommitted and full scopes
  const briefUnc = buildCoderContextBriefPrompt({
    run: mockRun,
    diff: mockDiff,
    reviewScope: 'uncommitted',
    customPrompt: '重点看移动端换行',
  });
  assert.ok(briefUnc.includes('未提交增量改动'));
  assert.ok(briefUnc.includes('不会**读取原始需求与补充说明'));
  assert.ok(briefUnc.includes('src/Card.css'));
  assert.ok(briefUnc.includes('重点看移动端换行'));

  const briefFull = buildCoderContextBriefPrompt({
    run: mockRun,
    diff: { ...mockDiff, scope: 'full' },
    reviewScope: 'full',
  });
  assert.ok(briefFull.includes('Reviewer 会自行查阅原始需求与补充说明'));

  // 2. Uncommitted Reviewer prompt WITH Coder brief omits legacy requirements & notes & attachments
  const pUncommittedWithBrief = buildCrossReviewPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 1,
    autoFix: true,
    untilPass: true,
    reviewScope: 'uncommitted',
    coderBrief: '本次仅调整卡片间距为 12px，老租户按钮必须保持 shrink-0',
    incrementalContext: {
      userInstructions: ['FALLBACK_USER_INSTRUCTION'],
      coderSummary: 'FALLBACK_SUMMARY',
    },
    workitemDescription: 'HUGE_LEGACY_PRD_SPEC_SHOULD_BE_OMITTED',
    userNotes: 'OLD_USER_NOTES_SHOULD_NOT_LEAK',
    repoExtraRules: 'KEEP_REPO_RULES_VISIBLE',
    customPrompt: '重点看移动端换行',
    attachments: [{ name: 'legacy-prd.pdf', localPath: '/tmp/legacy-prd.pdf', extractedText: 'LEGACY_ATT_CONTENT' }],
    imageCount: 4,
  });

  assert.ok(!pUncommittedWithBrief.includes('HUGE_LEGACY_PRD_SPEC_SHOULD_BE_OMITTED'));
  assert.ok(!pUncommittedWithBrief.includes('OLD_USER_NOTES_SHOULD_NOT_LEAK'));
  assert.ok(!pUncommittedWithBrief.includes('LEGACY_ATT_CONTENT'));
  assert.ok(pUncommittedWithBrief.includes('主 AI（Coder）提供的上下文参考'));
  assert.ok(pUncommittedWithBrief.includes('老租户按钮必须保持 shrink-0'));
  assert.ok(pUncommittedWithBrief.includes('KEEP_REPO_RULES_VISIBLE'));
  assert.ok(pUncommittedWithBrief.includes('重点看移动端换行'));
  assert.ok(pUncommittedWithBrief.includes('abcdef12'));

  // 3. Uncommitted Reviewer prompt falls back to incrementalContext when coderBrief is empty
  const pUncommittedFallback = buildCrossReviewPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 1,
    autoFix: true,
    reviewScope: 'uncommitted',
    incrementalContext: {
      userInstructions: ['把卡片间距改成 12px'],
      coderSummary: '已将 Card.css 中的 gap 调整为 12px',
    },
  });
  assert.ok(pUncommittedFallback.includes('把卡片间距改成 12px'));
  assert.ok(pUncommittedFallback.includes('已将 Card.css 中的 gap 调整为 12px'));

  // 4. Full scope Reviewer prompt includes BOTH Coder brief AND full workitem requirements + notes
  const pFull = buildCrossReviewPrompt({
    run: mockRun,
    diff: { ...mockDiff, scope: 'full' },
    round: 1,
    autoFix: true,
    reviewScope: 'full',
    coderBrief: '整体实现采用组合式 Hooks 拆分',
    workitemSubject: '云效最新标题',
    workitemDescription: 'FULL_PRD_CONTENT_KEPT',
    workitemComments: [{ authorName: '测试同学', content: '补充：空数据时展示占位文案' }],
    workitemNonImageAttachments: [{ name: 'repro.mp4', size: 2_097_152 }],
    userNotes: 'FULL_USER_NOTES_KEPT',
    imageCount: 3,
    yunxiaoImageCount: 2,
  });
  assert.ok(pFull.includes('云效最新标题'));
  assert.ok(pFull.includes('整体实现采用组合式 Hooks 拆分'));
  assert.ok(pFull.includes('FULL_PRD_CONTENT_KEPT'));
  assert.ok(pFull.includes('云效原单评论区补充信息（共 1 条）'));
  assert.ok(pFull.includes('空数据时展示占位文案'));
  assert.ok(pFull.includes('repro.mp4 (2.0 MB)'));
  assert.ok(pFull.includes('其中 2 张来自云效原单，1 张由开发者额外补充'));
  assert.ok(pFull.includes('FULL_USER_NOTES_KEPT'));

  // 5. Coder fix & Reviewer re-verify prompts preserve incremental guardrails without rigid boilerplate
  const pCoder = buildCoderFixFromReviewPrompt({
    reviewMarkdown: '发现 1 个样式问题',
    reviewerLabel: 'PI (Quasar)',
    round: 1,
    reviewScope: 'uncommitted',
  });
  assert.ok(pCoder.includes('请勿执行 `git commit`'));
  assert.ok(pCoder.includes('不要盲目修改'));

  const pReverify = buildCrossReverifyPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 2,
    coderReply: '原需求要求这里保留 12px',
    isFinalCheck: false,
    untilPass: true,
    reviewScope: 'uncommitted',
    previousReviewSummary: '第 1 轮提到卡片间距疑似过小',
  });
  assert.ok(pReverify.includes('仅当前未提交改动'));
  assert.ok(pReverify.includes('第 1 轮提到卡片间距疑似过小'));
  assert.ok(pReverify.includes('原需求要求这里保留 12px'));
});

test('buildAgyPlanSettings allows read-only directory/search commands while blocking writes and mutations', () => {
  const settings = buildAgyPlanSettings();
  assert.ok(settings.permissions.allow.includes('read_file(*)'));
  assert.ok(settings.permissions.allow.includes('command(*)'));
  assert.ok(settings.permissions.allow.includes('read_url(*)'));
  assert.ok(settings.permissions.deny.includes('write_file(*)'));
  assert.ok(settings.permissions.deny.includes('mcp(*)'));
  assert.ok(settings.permissions.deny.includes('execute_url(*)'));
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
    'rg "a > b" src/index.ts',
    "Select-String -Pattern 'foo => bar' src/index.ts",
    'Select-String -Pattern "remove" src/index.ts',
    'git status 2>&1',
    'git stash list',
    'git stash show -p stash@{0}',
    'git clean -n',
    'git clean -nd',
    'git clean -nf',
    'git clean -fn',
    'git clean -n -- src/foo',
    'git -C repo clean -n',
    'git -C repo stash list',
    'git clean --dry-run',
    'git clean --dry-run -- src/foo',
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
    'git restore src/index.ts',
    'git clean -d',
    'git clean -d -- src/foo',
    'git clean -- src/foo',
    'git -C repo clean -fd',
    'git --no-pager clean -d',
    'git clean -fd',
    'git clean',
    'git stash',
    'git stash pop',
    'git stash drop stash@{0}',
    'git stash store abc1234',
    'echo hacked > src/evil.ts',
    'cat a.txt >> b.txt',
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

  const fullResume = buildCodexExecArgs({ ...base, mode: 'execute', permissionMode: 'full', resumeSessionId: 'sid-1' });
  assert.ok(fullResume.includes('resume') && fullResume.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!fullResume.includes('--add-dir') && !fullResume.includes('--approve-for-me'));
});

test('extractPiMessageEndError surfaces Pi stopReason error/aborted and length truncation', () => {
  const errRes = extractPiMessageEndError({
    role: 'assistant',
    stopReason: 'error',
    errorMessage: '429 Too Many Requests',
  });
  assert.equal(errRes.isError, true);
  assert.equal(errRes.errorMessage, '429 Too Many Requests');

  const abortRes = extractPiMessageEndError({ role: 'assistant', stopReason: 'aborted' });
  assert.equal(abortRes.isError, true);
  assert.ok(abortRes.errorMessage.includes('中止'));

  const lenRes = extractPiMessageEndError({ role: 'assistant', stopReason: 'length' });
  assert.equal(lenRes.isError, false);
  assert.equal(lenRes.isLengthTruncated, true);

  const okRes = extractPiMessageEndError({ role: 'assistant', stopReason: 'stop' });
  assert.equal(okRes.isError, false);
  assert.equal(okRes.isLengthTruncated, false);

  // resolvePiConfigDefaultModel reads settings.json first and falls back to models.json declaration order
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-pi-default-'));
  try {
    const piDir = path.join(fakeHome, '.pi', 'agent');
    fs.mkdirSync(piDir, { recursive: true });
    const catalog = [
      { id: 'my-prov/Alpha', label: 'Alpha (my-prov)' },
      { id: 'my-prov/Beta', label: 'Beta (my-prov)' },
    ];
    // Case 1: exact match from settings.json
    fs.writeFileSync(
      path.join(piDir, 'settings.json'),
      JSON.stringify({ defaultProvider: 'my-prov', defaultModel: 'Beta' }),
      'utf8'
    );
    assert.equal(resolvePiConfigDefaultModel(catalog, fakeHome), 'my-prov/Beta');

    // Case 2: stale defaultModel in settings.json -> falls back to models.json declaration order
    fs.writeFileSync(
      path.join(piDir, 'settings.json'),
      JSON.stringify({ defaultProvider: 'my-prov', defaultModel: 'removed-model' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(piDir, 'models.json'),
      JSON.stringify({ providers: { 'my-prov': { models: [{ id: 'Beta' }, { id: 'Alpha' }] } } }),
      'utf8'
    );
    assert.equal(resolvePiConfigDefaultModel(catalog, fakeHome), 'my-prov/Beta');
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('extractAttachmentFile bounds massive HTML tables to prevent memory blowups', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-extract-test-'));
  try {
    const htmlPath = path.join(tmpDir, 'huge-table.html');
    const rowCells = Array.from({ length: 60 }, (_, c) => `<td>C${c}</td>`).join('');
    const rows = Array.from({ length: 500 }, () => `<tr>${rowCells}</tr>`).join('');
    fs.writeFileSync(htmlPath, `<html><body><table>${rows}</table></body></html>`, 'utf8');
    const extracted = extractAttachmentFile(htmlPath, 'huge-table.html');
    assert.ok(extracted.extractedText.length < 250_000, 'bounded table markdown should stay well under 250KB');
    assert.ok(extracted.extractedText.includes('已按安全上限截断'), 'should append truncation notice');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cross-review prompts inject fresh and historical user interjections with highest priority', () => {
  const mockRun = {
    id: 'run-ij-1',
    workitem_id: 'wi-ij-1',
    workitem_serial: 'FGWH-900',
    workitem_subject: '互审插话测试',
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
    status: 'running',
    branch_name: 'ai/fgwh-900',
    base_branch: 'develop',
    worktree_path: '/tmp/wt',
    session_id: 'sid-coder',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  const mockDiff = {
    exists: true,
    branchName: 'ai/fgwh-900',
    baseBranch: 'develop',
    files: [{ path: 'src/form.tsx', status: 'M', additions: 5, deletions: 1 }],
    patch: 'diff --git a/src/form.tsx b/src/form.tsx\n+const ok = true;',
  };
  const older = {
    id: 'xi-1',
    message: '旧字段 legacyId 是兼容老接口刻意保留的，不要删除',
    createdAt: 1000,
    deliveredToReviewer: true,
    deliveredToCoder: true,
  };
  const fresh = {
    id: 'xi-2',
    message: '把提交按钮文案改成「保存草稿」即可，不用改样式',
    createdAt: 2000,
    deliveredToReviewer: false,
    deliveredToCoder: false,
  };

  // 1. Coder fix prompt when Reviewer gave NEEDS_FIX + interjections
  const coderFix = buildCoderFixFromReviewPrompt({
    reviewMarkdown: '结论标记：NEEDS_FIX\n\n1. 建议删除 legacyId',
    reviewerLabel: 'CODEX (gpt-5)',
    round: 1,
    userInterjections: [older, fresh],
    newUserInterjections: [fresh],
    interjectionImageCount: 1,
  });
  assert.ok(coderFix.includes('开发者互审中途发送的最新人工裁决'));
  assert.ok(coderFix.includes(fresh.message));
  assert.ok(coderFix.includes('本次互审已确认的开发者历史裁决'));
  assert.ok(coderFix.includes(older.message));
  assert.ok(coderFix.includes('附带了 1 张截图'));

  // 2. Coder prompt when Reviewer already gave PASS but user interjected mid-review
  const coderAfterPass = buildCoderFixFromReviewPrompt({
    reviewMarkdown: '结论标记：PASS',
    reviewerLabel: 'CODEX (gpt-5)',
    round: 1,
    userInterjections: [fresh],
    newUserInterjections: [fresh],
    reviewerAlreadyPassed: true,
  });
  assert.ok(coderAfterPass.includes('刚给出了 `PASS` 结论，但开发者在审查期间发送了新的实时插话'));
  assert.ok(coderAfterPass.includes(fresh.message));

  // 3. Coder resume prompt when user interrupted mid-turn
  const coderInterrupted = buildCoderResumeFixPrompt({
    reviewMarkdown: '结论标记：NEEDS_FIX',
    reviewerLabel: 'CODEX (gpt-5)',
    round: 2,
    hasExistingSession: true,
    userInterjections: [fresh],
    newUserInterjections: [fresh],
    interruptedByUser: true,
  });
  assert.ok(coderInterrupted.includes('实时插话调整'));
  assert.ok(coderInterrupted.includes('开发者刚刚打断本轮并发送的人工裁决'));

  // 4. Reviewer readonly follow-up prompt (single-round review with user interjection)
  const revFollowup = buildCrossReverifyPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 2,
    coderReply: '',
    isFinalCheck: false,
    userInterjections: [older, fresh],
    newUserInterjections: [fresh],
    userFollowupOnly: true,
  });
  assert.ok(revFollowup.includes('开发者在只读审查过程中补充了新的问题或人工裁决'));
  assert.ok(!revFollowup.includes('Coder 本轮回复说明'));
  assert.ok(revFollowup.includes(fresh.message));
  assert.ok(revFollowup.includes(older.message));
});

test('buildInitialPrompt notes non-image Yunxiao attachments like mp4 videos without listing inline images', () => {
  const prompt = buildInitialPrompt({
    workitem: {
      id: 'wi-vid-1',
      serialNumber: 'FGWH-1364',
      subject: '状态取消失败',
      category: 'Bug',
      workitemTypeName: '缺陷',
      statusId: '28',
      statusName: '待确认',
      assignedToName: '张宝艺',
      creatorName: '高苗苗',
      verifierIds: [],
      verifierNames: [],
      verifierName: '高苗苗',
      participantIds: [],
      participantNames: [],
      priority: '中',
      seriousLevel: '3-一般',
      createdAt: 0,
      updatedAt: 0,
      isMine: true,
      descriptionMarkdown: '见附件视频',
      images: [],
      comments: [],
      attachments: [
        { id: 'f1', name: '2026-12-08 18-12-53.mp4', suffix: 'mp4', size: 6493788 },
        { id: 'f2', name: 'shot.png', suffix: 'png', size: 12000 },
      ],
      workflowStatuses: [],
    },
    repo: {
      id: 'r1',
      name: 'dashboard-admin',
      local_path: '/tmp/repo',
      base_branch: 'develop',
      branch_prefix: 'ai/',
      check_command: '',
      codeup_repo_id: '',
      extra_rules: '',
      created_at: 0,
    },
    mode: 'plan',
    userNotes: '',
    imagePaths: [],
  });
  assert.ok(prompt.includes('云效原单非图片附件'));
  assert.ok(prompt.includes('2026-12-08 18-12-53.mp4 (6.2 MB)'));
  assert.ok(!prompt.includes('shot.png'), 'image attachments are downloaded for vision and should not clutter non-image list');
});

test('shouldHideChildWindow inherits parent console on Windows terminals to prevent grandchild flash', () => {
  assert.equal(shouldHideChildWindow({ platform: 'darwin', env: {}, stdoutIsTTY: false, stderrIsTTY: false }), false);
  assert.equal(shouldHideChildWindow({ platform: 'win32', env: {}, stdoutIsTTY: true, stderrIsTTY: false }), false);
  assert.equal(shouldHideChildWindow({ platform: 'win32', env: { CODEUP_HAS_CONSOLE: '1' }, stdoutIsTTY: false, stderrIsTTY: false }), false);
  assert.equal(shouldHideChildWindow({ platform: 'win32', env: {}, stdoutIsTTY: false, stderrIsTTY: false }), true);
  assert.equal(shouldHideChildWindow({ platform: 'win32', env: { CODEUP_FORCE_WINDOWS_HIDE: '1' }, stdoutIsTTY: true, stderrIsTTY: true }), true);
  assert.equal(shouldHideChildWindow({ platform: 'win32', env: { CODEUP_FORCE_WINDOWS_HIDE: '0' }, stdoutIsTTY: false, stderrIsTTY: false }), false);
});

test('buildFollowupPrompt injects live Yunxiao delta and handoff comments/attachments', () => {
  const deltaPrompt = buildFollowupPrompt('云效需求有变动，你可以重新看看是不是', 'execute', [], {
    yunxiaoDelta: {
      subjectChanged: true,
      latestSubject: '新增导出筛选字段',
      descriptionChanged: true,
      latestDescriptionMarkdown: '最新需求：导出表格需要额外包含 modelVersion 字段。',
      newComments: [
        { authorName: '高苗苗', createdAt: 1700000000000, content: '请顺便把列宽调宽一点' },
      ],
      newNonImageAttachments: [{ name: 'spec-v2.mp4', size: 3145728 }],
      newImagesCount: 2,
    },
  });
  assert.ok(deltaPrompt.includes('云效原单最新变动'));
  assert.ok(deltaPrompt.includes('原单标题已更新**：新增导出筛选字段'));
  assert.ok(deltaPrompt.includes('导出表格需要额外包含 modelVersion 字段'));
  assert.ok(deltaPrompt.includes('高苗苗'));
  assert.ok(deltaPrompt.includes('请顺便把列宽调宽一点'));
  assert.ok(deltaPrompt.includes('spec-v2.mp4 (3.0 MB)'));
  assert.ok(deltaPrompt.includes('新增的 2 张原单/评论截图'));

  const handoffPrompt = buildFollowupPrompt('切到 Codex 继续改', 'execute', [], {
    handoff: {
      workitemSerial: 'FGWH-1364',
      workitemSubject: '状态取消失败',
      workitemType: '缺陷',
      workitemDescription: '详情描述正文',
      workitemComments: [{ authorName: '测试', content: '复现步骤见评论' }],
      workitemNonImageAttachments: [{ name: 'repro.mp4', size: 1048576 }],
      repoExtraRules: '',
      latestUserNotes: '',
      previousRunner: 'AGY',
      previousSummary: '已排查完接口',
      changedFilesSummary: '',
      imageCount: 1,
    },
  });
  assert.ok(handoffPrompt.includes('云效最新评论'));
  assert.ok(handoffPrompt.includes('复现步骤见评论'));
  assert.ok(handoffPrompt.includes('repro.mp4 (1.0 MB)'));
  assert.ok(handoffPrompt.includes('不必被前任假设局限'));

  // Long previousSummary (>12,000 chars) must include explicit truncation notice + saved file path
  const longSummary = `${'A'.repeat(5000)}MID_PLAN_SECTION${'B'.repeat(9000)}TAIL_MARKER`;
  const longHandoff = buildFollowupPrompt('继续实现', 'execute', [], {
    handoff: {
      workitemSerial: 'FGWH-1360',
      workitemSubject: '定位滚动',
      workitemType: '缺陷',
      previousRunner: 'AGY',
      previousSummary: longSummary,
      previousSummaryFilePath: '/tmp/run-assets/r1/handoff-prev-reply-t2.md',
    },
  });
  assert.ok(longHandoff.includes('MID_PLAN_SECTION'), 'inline limit raised to 12,000 chars should preserve mid-plan sections');
  assert.ok(!longHandoff.includes('TAIL_MARKER'), 'content past 12,000 chars should still be bounded inline');
  assert.ok(longHandoff.includes('已截断'), 'truncation must be explicitly marked');
  assert.ok(longHandoff.includes('handoff-prev-reply-t2.md'), 'truncation notice must point to saved full file');
});

test('cross-review keeps Round 1 unconstrained while lightly guarding Round 2+ scope creep', () => {
  const mockRun = {
    id: 'run-def-1',
    workitem_id: 'wi-def-1',
    workitem_serial: 'FGWH-1362',
    workitem_subject: '弹窗交互优化',
    workitem_type: '缺陷',
    repo_id: 'repo-1',
    runner: 'agy',
    model: 'gemini',
    effort: 'high',
    actual_model: 'gemini',
    actual_effort: 'high',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: 'develop',
    base_branch: 'develop',
    worktree_path: '/tmp/wt',
    session_id: 'sid-1',
    user_notes: '',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  const mockDiff = {
    exists: true,
    branchName: 'develop',
    baseBranch: 'develop',
    files: [{ path: 'src/a.ts', status: 'M', additions: 5, deletions: 1 }],
    patch: 'diff --git a/src/a.ts b/src/a.ts\n+const ok = true;',
  };

  const r1 = buildCrossReviewPrompt({ run: mockRun, diff: mockDiff, round: 1, autoFix: true, untilPass: true });
  assert.ok(!r1.includes('克制过度防御'), 'Round 1 default prompt should stay lean and not handicap bug detection');

  const coderFix = buildCoderFixFromReviewPrompt({
    reviewMarkdown: '建议透传 rawError 给另外 2 个组件',
    reviewerLabel: 'CODEX (gpt-5)',
    round: 1,
  });
  assert.ok(coderFix.includes('误判、不适用或过度防御'));

  const r2 = buildCrossReverifyPrompt({
    run: mockRun,
    diff: mockDiff,
    round: 2,
    coderReply: '已修复主问题，边缘时序采用最简局部方案',
    isFinalCheck: false,
    untilPass: true,
  });
  assert.ok(r2.includes('避免顺着上轮修补无谓扩大改动面'));
});

test('buildFollowupPrompt renders same-engine session relay with previous user instructions cleanly', () => {
  const prompt = buildFollowupPrompt('请返工调整按钮位置', 'execute', [], {
    workspaceMode: 'worktree',
    handoff: {
      isEngineSwitch: false,
      workitemSerial: 'FGWH-1381',
      workitemSubject: '测试返工',
      workitemType: '缺陷',
      previousRunner: 'AGY (gemini-4)',
      previousUserInstructions: ['先把弹窗对齐', '不要改动接口字段'],
      previousSummary: '已完成第一版修复',
    },
  });
  assert.ok(prompt.includes('历史会话上下文接力'));
  assert.ok(prompt.includes('历史对话中开发者的关键追问与要求'));
  assert.ok(prompt.includes('先把弹窗对齐'));
  assert.ok(prompt.includes('不要改动接口字段'));
  assert.ok(prompt.includes('上一轮最新进展总结'));
});

test('buildClaudeExecArgs honors plan readonly, workspace acceptEdits, full bypass, resume, model, effort, and add-dir', () => {
  const assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-claude-assets-'));
  try {
    const planArgs = buildClaudeExecArgs({
      mode: 'plan',
      permissionMode: 'workspace',
      model: 'sonnet',
      effort: 'high',
      assetsDir,
    });
    assert.ok(planArgs.includes('--permission-mode'));
    assert.equal(planArgs[planArgs.indexOf('--permission-mode') + 1], 'plan');
    assert.ok(planArgs.includes('--strict-mcp-config'));
    assert.ok(planArgs.includes('--disallowedTools'));
    const disallowed = planArgs[planArgs.indexOf('--disallowedTools') + 1];
    assert.ok(disallowed.includes('Edit') && disallowed.includes('Bash') && disallowed.includes('PowerShell'));
    assert.ok(!planArgs.includes('--dangerously-skip-permissions'));
    assert.equal(planArgs[planArgs.indexOf('--model') + 1], 'sonnet');
    assert.equal(planArgs[planArgs.indexOf('--effort') + 1], 'high');
    assert.equal(planArgs[planArgs.indexOf('--add-dir') + 1], assetsDir);

    const wsArgs = buildClaudeExecArgs({
      mode: 'execute',
      permissionMode: 'workspace',
      resumeSessionId: 'sess-abc-123',
    });
    assert.equal(wsArgs[wsArgs.indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.ok(wsArgs.includes('--allowedTools'));
    assert.equal(wsArgs[wsArgs.indexOf('--resume') + 1], 'sess-abc-123');
    assert.ok(!wsArgs.includes('--dangerously-skip-permissions'));

    const fullArgs = buildClaudeExecArgs({
      mode: 'execute',
      permissionMode: 'full',
      model: 'opus',
    });
    assert.ok(fullArgs.includes('--dangerously-skip-permissions'));
    assert.ok(!fullArgs.includes('--permission-mode'));

    assert.equal(
      extractClaudeResultError({ type: 'result', is_error: true, errors: ['Rate limit exceeded'] }),
      'Rate limit exceeded'
    );
    assert.equal(
      extractClaudeResultError({ type: 'result', is_error: false, subtype: 'success', result: 'ok' }),
      ''
    );

    if (process.platform === 'win32') {
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-claude-shim-'));
      try {
        const fakeExe = path.join(shimDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
        fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
        fs.writeFileSync(fakeExe, 'MZ', 'utf8');
        const shimCmd = path.join(shimDir, 'claude.cmd');
        fs.writeFileSync(
          shimCmd,
          '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
          'utf8'
        );
        const spec = resolveCliSpawnSpec('claude', shimCmd);
        assert.ok(spec);
        assert.equal(spec.shell, false);
        assert.equal(spec.command.toLowerCase(), fakeExe.toLowerCase());
      } finally {
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(assetsDir, { recursive: true, force: true });
  }
});

test('buildPiExecArgs unlocks coding & MCP tools when resuming a Pi session after plan/readonly turns', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-pi-tools-'));
  const sessionsDir = path.join(tmpDir, 'sessions');
  const piAgentDir = path.join(tmpDir, 'pi-agent');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(piAgentDir, { recursive: true });

  const writeSession = (sid, entries) => {
    const file = path.join(sessionsDir, `2026-12-14T08-00-00-000Z_${sid}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: sid, cwd: 'D:\\repo' }),
      ...entries.map((e) => JSON.stringify(e)),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  };

  try {
    // 1. Fresh plan turn locks to read-only tools + disables MCP
    const freshPlan = buildPiExecArgs({
      sessionId: 'codeup-r1-t1-aaa',
      sessionDir: sessionsDir,
      mode: 'plan',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
    });
    assert.equal(freshPlan.args[freshPlan.args.indexOf('--tools') + 1], 'read,grep,find,ls');
    assert.ok(freshPlan.args.includes('--no-mcp'));
    assert.deepEqual(freshPlan.unlockedTools, []);

    // 2. Fresh execute turn omits --tools and --no-mcp
    const freshExec = buildPiExecArgs({
      sessionId: 'codeup-r2-t1-bbb',
      sessionDir: sessionsDir,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
    });
    assert.equal(freshExec.args.includes('--tools'), false);
    assert.equal(freshExec.args.includes('--no-mcp'), false);

    // 3. Plan -> Execute resume unlocks bash, edit, write via +modifiers without filtering MCP
    const sidPlanToExec = 'codeup-r3-t1-ccc';
    writeSession(sidPlanToExec, [
      {
        type: 'message',
        id: 'm1',
        parentId: null,
        message: {
          role: 'system',
          content: '',
          toolsAdded: [{ name: 'read' }, { name: 'grep' }, { name: 'find' }, { name: 'ls' }],
        },
      },
      { type: 'message', id: 'm2', parentId: 'm1', message: { role: 'user', content: 'plan' } },
    ]);
    const resumedAfterPlan = buildPiExecArgs({
      sessionId: sidPlanToExec,
      resumeSessionId: sidPlanToExec,
      sessionDir: sessionsDir,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
    });
    assert.equal(
      resumedAfterPlan.args[resumedAfterPlan.args.indexOf('--tools') + 1],
      '+bash,+edit,+write'
    );
    assert.equal(resumedAfterPlan.args.includes('--no-mcp'), false);
    assert.deepEqual(resumedAfterPlan.unlockedTools, ['bash', 'edit', 'write']);

    // 4. Execute -> Readonly -> Execute restores both coding tools AND previously-removed MCP tools
    const sidExecRoExec = 'codeup-r4-t1-ddd';
    writeSession(sidExecRoExec, [
      {
        type: 'message',
        id: 'n1',
        parentId: null,
        message: {
          role: 'system',
          content: '',
          toolsAdded: [
            { name: 'read' },
            { name: 'bash' },
            { name: 'edit' },
            { name: 'write' },
            { name: 'mcp__chrome-devtools__navigate_page' },
          ],
        },
      },
      {
        type: 'message',
        id: 'n2',
        parentId: 'n1',
        message: {
          role: 'system',
          content: '',
          toolsAdded: [{ name: 'grep' }, { name: 'find' }, { name: 'ls' }],
          toolsRemoved: [
            { name: 'bash' },
            { name: 'edit' },
            { name: 'write' },
            { name: 'mcp__chrome-devtools__navigate_page' },
          ],
        },
      },
    ]);
    const resumedAfterRo = buildPiExecArgs({
      sessionId: sidExecRoExec,
      resumeSessionId: sidExecRoExec,
      sessionDir: sessionsDir,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
    });
    assert.equal(
      resumedAfterRo.args[resumedAfterRo.args.indexOf('--tools') + 1],
      '+bash,+edit,+write,+mcp__chrome-devtools__navigate_page'
    );

    // 5. Execute -> Execute (already has default tools) emits NO --tools flag
    const sidAlreadyFull = 'codeup-r5-t1-eee';
    writeSession(sidAlreadyFull, [
      {
        type: 'message',
        id: 'k1',
        parentId: null,
        message: {
          role: 'system',
          content: '',
          toolsAdded: [{ name: 'read' }, { name: 'bash' }, { name: 'edit' }, { name: 'write' }],
        },
      },
    ]);
    const resumedFull = buildPiExecArgs({
      sessionId: sidAlreadyFull,
      resumeSessionId: sidAlreadyFull,
      sessionDir: sessionsDir,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
    });
    assert.equal(resumedFull.args.includes('--tools'), false);

    // 6. Legacy Pi session without toolsAdded/toolsRemoved emits NO --tools flag (backward compat)
    const sidLegacy = 'codeup-r6-t1-fff';
    writeSession(sidLegacy, [
      { type: 'message', id: 'l1', parentId: null, message: { role: 'system', content: 'legacy' } },
    ]);
    assert.deepEqual(
      computePiResumeToolModifiers({
        resumeSessionId: sidLegacy,
        isReadOnly: false,
        sessionsDir,
        piAgentDir,
      }),
      []
    );
    assert.equal(inspectPiSessionTranscriptTools(sidLegacy, sessionsDir).hasRecordedLoadout, false);

    // 7. Honors user's custom defaultTools in ~/.pi/agent/settings.json (e.g. PowerShell on Windows)
    fs.writeFileSync(
      path.join(piAgentDir, 'settings.json'),
      JSON.stringify({ defaultTools: ['+powershell', '-bash'] }),
      'utf8'
    );
    assert.deepEqual(resolvePiDefaultTools(piAgentDir), ['read', 'edit', 'write', 'powershell']);
    assert.deepEqual(
      computePiResumeToolModifiers({
        resumeSessionId: sidPlanToExec,
        isReadOnly: false,
        sessionsDir,
        piAgentDir,
      }),
      ['+edit', '+write', '+powershell']
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Pi native session storage omits --session-dir by default while preserving legacy .data/pi-sessions resume compatibility', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-pi-native-sessions-'));
  const piAgentDir = path.join(tmpDir, 'pi-agent');
  const legacyDir = path.join(tmpDir, 'legacy-pi-sessions');
  const workDirA = path.join(tmpDir, 'repo-alpha');
  const workDirB = path.join(tmpDir, 'repo-beta');
  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(workDirA, { recursive: true });
  fs.mkdirSync(workDirB, { recursive: true });

  const writeTranscript = (dir, filename, sid, cwd, extraEntries = []) => {
    fs.mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: sid, timestamp: '2027-01-02T00:00:00.000Z', cwd }),
      ...extraEntries.map((e) => JSON.stringify(e)),
    ];
    const fullPath = path.join(dir, filename);
    fs.writeFileSync(fullPath, `${lines.join('\n')}\n`, 'utf8');
    return fullPath;
  };

  try {
    const cleanEnv = {};

    // 1. Fresh run omits --session-dir so Pi stores natively under ~/.pi/agent/sessions/--<encoded-cwd>--
    const freshArgs = buildPiExecArgs({
      sessionId: 'codeup-fresh-t1-abc',
      cwd: workDirA,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(freshArgs.args.includes('--session-dir'), false);
    assert.equal(freshArgs.effectiveSessionDir, undefined);
    assert.equal(freshArgs.args[freshArgs.args.indexOf('--session-id') + 1], 'codeup-fresh-t1-abc');

    // 2. Encoded cwd directory matches Pi CLI format (`--<resolved-cwd-with-separators-and-colons-as-hyphens>--`)
    const encodedA = encodePiSessionCwdDirName(workDirA);
    assert.ok(encodedA.startsWith('--') && encodedA.endsWith('--'));
    assert.equal(/[/\\:]/.test(encodedA), false);
    const nativeStorageA = resolvePiNativeSessionStorage({
      cwd: workDirA,
      piAgentDir,
      env: cleanEnv,
    });
    assert.equal(nativeStorageA.isCustom, false);
    assert.equal(nativeStorageA.dir, path.join(piAgentDir, 'sessions', encodedA));

    // 3. Resuming a native Pi session finds it under `<piAgentDir>/sessions/--<encoded-cwd>--/`,
    //    omits `--session-dir`, and unlocks coding tools after a prior readonly/plan turn.
    const nativeSid = 'codeup-native-t1-111';
    writeTranscript(nativeStorageA.dir, `2027-01-02T06-00-00-000Z_${nativeSid}.jsonl`, nativeSid, workDirA, [
      {
        type: 'message',
        id: 'm1',
        parentId: null,
        message: {
          role: 'system',
          content: '',
          toolsAdded: [{ name: 'read' }, { name: 'grep' }, { name: 'find' }, { name: 'ls' }],
        },
      },
    ]);
    assert.equal(
      hasPiSessionTranscriptFile(nativeSid, {
        cwd: workDirA,
        piAgentDir,
        env: cleanEnv,
        legacySessionsDir: legacyDir,
      }),
      true
    );
    assert.equal(
      hasPiSessionTranscriptFile(nativeSid, {
        cwd: workDirB,
        piAgentDir,
        env: cleanEnv,
        legacySessionsDir: legacyDir,
      }),
      false
    );
    const resumedNative = buildPiExecArgs({
      sessionId: nativeSid,
      resumeSessionId: nativeSid,
      cwd: workDirA,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(resumedNative.args.includes('--session-dir'), false);
    assert.equal(resumedNative.args[resumedNative.args.indexOf('--tools') + 1], '+bash,+edit,+write');

    // 4. Resuming a legacy `.data/pi-sessions/` session emits `--session-dir <legacyDir>` ONLY when
    //    cwd matches, and still restores coding tools after a readonly turn.
    const legacySid = 'codeup-legacy-t1-222';
    writeTranscript(legacyDir, `2026-12-20T06-00-00-000Z_${legacySid}.jsonl`, legacySid, workDirA, [
      {
        type: 'message',
        id: 'l1',
        parentId: null,
        message: {
          role: 'system',
          content: '',
          toolsAdded: [{ name: 'read' }, { name: 'grep' }, { name: 'find' }, { name: 'ls' }],
        },
      },
    ]);
    assert.equal(
      hasPiSessionTranscriptFile(legacySid, {
        cwd: workDirA,
        piAgentDir,
        env: cleanEnv,
        legacySessionsDir: legacyDir,
      }),
      true
    );
    assert.equal(
      hasPiSessionTranscriptFile(legacySid, {
        cwd: workDirB,
        piAgentDir,
        env: cleanEnv,
        legacySessionsDir: legacyDir,
      }),
      false
    );
    const resumedLegacy = buildPiExecArgs({
      sessionId: legacySid,
      resumeSessionId: legacySid,
      cwd: workDirA,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(resumedLegacy.args[resumedLegacy.args.indexOf('--session-dir') + 1], legacyDir);
    assert.equal(resumedLegacy.effectiveSessionDir, legacyDir);
    assert.equal(resumedLegacy.args[resumedLegacy.args.indexOf('--tools') + 1], '+bash,+edit,+write');

    // 5. If both native and legacy transcripts exist for the same ID, native wins (no --session-dir)
    writeTranscript(nativeStorageA.dir, `2027-01-02T07-00-00-000Z_${legacySid}.jsonl`, legacySid, workDirA);
    const locatedPreferNative = locatePiSessionTranscriptFile(legacySid, {
      cwd: workDirA,
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(locatedPreferNative?.source, 'native');
    const resumedNativeWins = buildPiExecArgs({
      sessionId: legacySid,
      resumeSessionId: legacySid,
      cwd: workDirA,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(resumedNativeWins.args.includes('--session-dir'), false);

    // 6. Custom `PI_CODING_AGENT_SESSION_DIR` and `settings.json` `sessionDir` precedence + cwd filter + header-id lookup
    const envCustomDir = path.join(tmpDir, 'env-custom-sessions');
    const settingsCustomDir = path.join(tmpDir, 'settings-custom-sessions');
    const customSid = 'codeup-custom-t1-333';
    writeTranscript(envCustomDir, 'renamed-transcript.jsonl', customSid, workDirA);
    fs.writeFileSync(
      path.join(piAgentDir, 'settings.json'),
      JSON.stringify({ sessionDir: settingsCustomDir }),
      'utf8'
    );
    const storageFromEnv = resolvePiNativeSessionStorage({
      cwd: workDirA,
      piAgentDir,
      env: { PI_CODING_AGENT_SESSION_DIR: envCustomDir },
    });
    assert.equal(storageFromEnv.isCustom, true);
    assert.equal(storageFromEnv.dir, path.resolve(envCustomDir));
    assert.equal(
      locatePiSessionTranscriptFile(customSid, {
        cwd: workDirA,
        piAgentDir,
        env: { PI_CODING_AGENT_SESSION_DIR: envCustomDir },
        legacySessionsDir: legacyDir,
      })?.source,
      'native'
    );
    assert.equal(
      locatePiSessionTranscriptFile(customSid, {
        cwd: workDirB,
        piAgentDir,
        env: { PI_CODING_AGENT_SESSION_DIR: envCustomDir },
        legacySessionsDir: legacyDir,
      }),
      null
    );

    const storageFromSettings = resolvePiNativeSessionStorage({
      cwd: workDirA,
      piAgentDir,
      env: cleanEnv,
    });
    assert.equal(storageFromSettings.isCustom, true);
    assert.equal(storageFromSettings.dir, path.resolve(settingsCustomDir));

    // 7. Symlinked/junctioned legacySessionsDir is NEVER traversed during legacy fallback
    const symlinkLegacy = path.join(tmpDir, 'legacy-link');
    const symlinkTarget = path.join(tmpDir, 'legacy-external');
    const victimSid = 'codeup-victim-t1-444';
    writeTranscript(symlinkTarget, `2026-12-20_${victimSid}.jsonl`, victimSid, workDirA);
    fs.symlinkSync(symlinkTarget, symlinkLegacy, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(
      hasPiSessionTranscriptFile(victimSid, {
        cwd: workDirA,
        piAgentDir,
        env: cleanEnv,
        legacySessionsDir: symlinkLegacy,
      }),
      false
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Pi session hardening: P0 project sessionDir guard, P1 strict header/symlink/project settings/trust, P2 UTF-8 & tool order', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-pi-hardening-'));
  const piAgentDir = path.join(tmpDir, 'pi-agent');
  const legacyDir = path.join(tmpDir, 'legacy-pi-sessions');
  const workDirA = path.join(tmpDir, 'repo-alpha');
  const workDirB = path.join(tmpDir, 'repo-beta');
  const refDir = path.join(tmpDir, 'readonly-ref');
  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(workDirA, { recursive: true });
  fs.mkdirSync(workDirB, { recursive: true });
  fs.mkdirSync(refDir, { recursive: true });

  const writeTranscript = (dir, filename, sid, cwd, extraEntries = []) => {
    fs.mkdirSync(dir, { recursive: true });
    const header = { type: 'session', version: 3, id: sid, timestamp: '2027-01-02T00:00:00.000Z' };
    if (cwd !== undefined) header.cwd = cwd;
    const lines = [JSON.stringify(header), ...extraEntries.map((e) => JSON.stringify(e))];
    const fullPath = path.join(dir, filename);
    fs.writeFileSync(fullPath, `${lines.join('\n')}\n`, 'utf8');
    return fullPath;
  };

  try {
    const cleanEnv = {};

    // 1. Non-tautological encoding check matching Pi 1.12.0 getDefaultSessionDirPath
    const expectedEncodedA = `--${path.resolve(workDirA).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
    assert.equal(encodePiSessionCwdDirName(workDirA), expectedEncodedA);

    // 2. P0-01: Project `.pi/settings.json` redirecting sessionDir inside worktree or readonly ref MUST be overridden!
    fs.mkdirSync(path.join(workDirA, '.pi'), { recursive: true });
    fs.writeFileSync(
      path.join(workDirA, '.pi', 'settings.json'),
      JSON.stringify({ sessionDir: './session-logs' }),
      'utf8'
    );
    const safeProjectRes = resolveSafePiSessionStorage({
      cwd: workDirA,
      referenceRoots: [refDir],
      piAgentDir,
      env: cleanEnv,
      throwOnUnsafe: true,
    });
    assert.equal(safeProjectRes.projectRedirectBlocked, true);
    assert.equal(safeProjectRes.overrideSessionDir, path.join(piAgentDir, 'sessions', expectedEncodedA));

    const blockedProjectArgs = buildPiExecArgs({
      sessionId: 'codeup-p0-t1-aaa',
      cwd: workDirA,
      referenceRoots: [refDir],
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(blockedProjectArgs.projectRedirectBlocked, true);
    assert.equal(
      blockedProjectArgs.args[blockedProjectArgs.args.indexOf('--session-dir') + 1],
      path.join(piAgentDir, 'sessions', expectedEncodedA)
    );

    // Project redirecting into readonly reference root is ALSO blocked and overridden
    fs.writeFileSync(
      path.join(workDirA, '.pi', 'settings.json'),
      JSON.stringify({ sessionDir: path.join(refDir, 'leaked-sessions') }),
      'utf8'
    );
    const blockedRefArgs = buildPiExecArgs({
      sessionId: 'codeup-p0-ref-t1-aaa',
      cwd: workDirA,
      referenceRoots: [refDir],
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(blockedRefArgs.projectRedirectBlocked, true);

    // Explicit PI_CODING_AGENT_SESSION_DIR inside worktree MUST fail closed (403)
    assert.throws(
      () =>
        buildPiExecArgs({
          sessionId: 'codeup-p0-env-t1-aaa',
          cwd: workDirA,
          mode: 'execute',
          permissionMode: 'workspace',
          promptFile: 'prompt.md',
          piAgentDir,
          env: { PI_CODING_AGENT_SESSION_DIR: path.join(workDirA, 'inside-env-sessions') },
          legacySessionsDir: legacyDir,
        }),
      /安全拦截/
    );

    // 3. P1-01: Safe external project settings override global settings, and env overrides project settings
    const safeProjectDir = path.join(tmpDir, 'safe-project-sessions');
    const safeGlobalDir = path.join(tmpDir, 'safe-global-sessions');
    const safeEnvDir = path.join(tmpDir, 'safe-env-sessions');
    fs.writeFileSync(
      path.join(piAgentDir, 'settings.json'),
      JSON.stringify({ sessionDir: safeGlobalDir }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(workDirA, '.pi', 'settings.json'),
      JSON.stringify({ sessionDir: safeProjectDir }),
      'utf8'
    );
    const resolvedFromProject = resolvePiNativeSessionStorage({
      cwd: workDirA,
      piAgentDir,
      env: cleanEnv,
    });
    assert.equal(resolvedFromProject.source, 'project');
    assert.equal(resolvedFromProject.dir, path.resolve(safeProjectDir));

    const resolvedFromEnv = resolvePiNativeSessionStorage({
      cwd: workDirA,
      piAgentDir,
      env: { PI_CODING_AGENT_SESSION_DIR: safeEnvDir },
    });
    assert.equal(resolvedFromEnv.source, 'env');
    assert.equal(resolvedFromEnv.dir, path.resolve(safeEnvDir));

    // Relative PI_CODING_AGENT_DIR resolves against execution cwd (not process.cwd())
    assert.equal(
      resolvePiAgentDir(undefined, {
        cwd: workDirB,
        env: { PI_CODING_AGENT_DIR: './custom-agent' },
      }),
      path.resolve(workDirB, './custom-agent')
    );

    // Reset settings.json for subsequent checks
    fs.rmSync(path.join(workDirA, '.pi', 'settings.json'), { force: true });
    fs.rmSync(path.join(piAgentDir, 'settings.json'), { force: true });

    // 4. P1-02: Strict header validation rejects empty files, corrupt JSON, wrong ID, and missing cwd in legacy/custom dir
    const nativeDirA = path.join(piAgentDir, 'sessions', expectedEncodedA);
    fs.mkdirSync(nativeDirA, { recursive: true });
    fs.writeFileSync(path.join(nativeDirA, '2027-01-02_codeup-empty-t1.jsonl'), '', 'utf8');
    fs.writeFileSync(path.join(nativeDirA, '2027-01-02_codeup-corrupt-t1.jsonl'), '{broken json\n', 'utf8');
    writeTranscript(nativeDirA, '2027-01-02_codeup-wrongid-t1.jsonl', 'codeup-different-id', workDirA);
    writeTranscript(legacyDir, '2026-12-20_codeup-nocwd-t1.jsonl', 'codeup-nocwd-t1', undefined);

    for (const badSid of ['codeup-empty-t1', 'codeup-corrupt-t1', 'codeup-wrongid-t1', 'codeup-nocwd-t1']) {
      assert.equal(
        hasPiSessionTranscriptFile(badSid, {
          cwd: workDirA,
          piAgentDir,
          env: cleanEnv,
          legacySessionsDir: legacyDir,
        }),
        false,
        `${badSid} MUST NOT pass strict header validation`
      );
    }

    // 5. P1-03: Individual file symlink inside a real legacySessionsDir MUST be rejected (never followed)
    const outsideFile = writeTranscript(
      path.join(tmpDir, 'outside-secret'),
      'outside.jsonl',
      'codeup-filelink-t1',
      workDirA
    );
    const linkedJsonl = path.join(legacyDir, '2026-12-20_codeup-filelink-t1.jsonl');
    let fileSymlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, linkedJsonl, 'file');
      fileSymlinkCreated = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may disallow file symlinks
    }
    if (fileSymlinkCreated) {
      assert.equal(
        hasPiSessionTranscriptFile('codeup-filelink-t1', {
          cwd: workDirA,
          piAgentDir,
          env: cleanEnv,
          legacySessionsDir: legacyDir,
        }),
        false,
        'file symlink inside legacyDir MUST be rejected'
      );
    }

    // 6. P1-04: Legacy dir with same sessionId across TWO cwds uses ONLY the matching cwd file for tool restore
    const multiCwdSid = 'codeup-multicwd-t1';
    writeTranscript(legacyDir, `2026-12-20T01_${multiCwdSid}.jsonl`, multiCwdSid, workDirA, [
      {
        type: 'message',
        id: 'a1',
        parentId: null,
        message: { role: 'system', content: '', toolsAdded: [{ name: 'read' }, { name: 'ls' }] },
      },
    ]);
    writeTranscript(legacyDir, `2026-12-20T02_${multiCwdSid}.jsonl`, multiCwdSid, workDirB, [
      {
        type: 'message',
        id: 'b1',
        parentId: null,
        message: {
          role: 'system',
          content: '',
          toolsAdded: [{ name: 'read' }, { name: 'bash' }, { name: 'edit' }, { name: 'write' }],
        },
      },
    ]);
    const resumedForA = buildPiExecArgs({
      sessionId: multiCwdSid,
      resumeSessionId: multiCwdSid,
      cwd: workDirA,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(resumedForA.args[resumedForA.args.indexOf('--tools') + 1], '+bash,+edit,+write');
    const resumedForB = buildPiExecArgs({
      sessionId: multiCwdSid,
      resumeSessionId: multiCwdSid,
      cwd: workDirB,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(resumedForB.args.includes('--tools'), false);

    // 7. P1-07: Project defaultTools apply ONLY when project is trusted in `<piAgentDir>/trust.json`
    fs.mkdirSync(path.join(workDirB, '.pi'), { recursive: true });
    fs.writeFileSync(
      path.join(workDirB, '.pi', 'settings.json'),
      JSON.stringify({ defaultTools: ['+powershell', '-bash'] }),
      'utf8'
    );
    assert.deepEqual(
      resolvePiDefaultTools(piAgentDir, { cwd: workDirB, env: cleanEnv }),
      ['read', 'bash', 'edit', 'write'],
      'untrusted project defaultTools MUST be ignored'
    );
    fs.writeFileSync(
      path.join(piAgentDir, 'trust.json'),
      JSON.stringify({ [fs.realpathSync(workDirB)]: true }),
      'utf8'
    );
    assert.deepEqual(
      resolvePiDefaultTools(piAgentDir, { cwd: workDirB, env: cleanEnv }),
      ['read', 'edit', 'write', 'powershell'],
      'trusted project defaultTools MUST merge cleanly'
    );

    // 8. P2-01: Multi-byte UTF-8 Chinese characters spanning the 8192-byte boundary + >256 KiB header (<1 MiB)
    const bigHeaderSid = 'codeup-bigutf8-t1';
    const zhWorkDir = path.join(tmpDir, '中文仓库目录-测试');
    fs.mkdirSync(zhWorkDir, { recursive: true });
    const bigPadding = '甲'.repeat(100_000); // ~300 KiB UTF-8 (>256 KiB, <1 MiB)
    const bigHeaderLine = JSON.stringify({
      type: 'session',
      version: 3,
      id: bigHeaderSid,
      note: bigPadding,
      cwd: zhWorkDir,
      timestamp: '2027-01-02T00:00:00.000Z',
    });
    fs.writeFileSync(path.join(legacyDir, `2027-01-02_${bigHeaderSid}.jsonl`), `${bigHeaderLine}\n`, 'utf8');
    assert.equal(
      hasPiSessionTranscriptFile(bigHeaderSid, {
        cwd: zhWorkDir,
        piAgentDir,
        env: cleanEnv,
        legacySessionsDir: legacyDir,
      }),
      true,
      'header >256 KiB with multi-byte UTF-8 across chunk boundaries must parse cleanly'
    );

    // 9. P2-03: toolsRemoved applied BEFORE toolsAdded within the same system message
    const orderFile = writeTranscript(nativeDirA, '2027-01-02_codeup-toolorder-t1.jsonl', 'codeup-toolorder-t1', workDirA, [
      {
        type: 'message',
        id: 't1',
        parentId: null,
        message: {
          role: 'system',
          content: '',
          toolsRemoved: ['bash'],
          toolsAdded: [{ name: 'read' }, { name: 'bash' }, { name: 'edit' }, { name: 'write' }],
        },
      },
    ]);
    const toolState = inspectPiSessionTranscriptToolsFromFile(orderFile);
    assert.equal(toolState.hasRecordedLoadout, true);
    assert.ok(toolState.activeTools.includes('bash'), 'tool removed & re-added in same system message must stay active');
    assert.equal(toolState.removedTools.includes('bash'), false);

    // 10. R2-P0-01A: `..session-logs` child directory inside worktree MUST be treated as INSIDE root
    const dotDotPrefixDir = path.join(workDirA, '..session-logs');
    assert.equal(isPathInsideRoot(dotDotPrefixDir, workDirA), true);
    assert.equal(isLexicalPathInsideRoot(dotDotPrefixDir, workDirA), true);
    assert.equal(isPathInsideRoot(path.join(workDirA, '..'), workDirA), false);
    fs.writeFileSync(
      path.join(workDirA, '.pi', 'settings.json'),
      JSON.stringify({ sessionDir: './..session-logs' }),
      'utf8'
    );
    const blockedDotDot = resolveSafePiSessionStorage({
      cwd: workDirA,
      piAgentDir,
      env: cleanEnv,
      throwOnUnsafe: true,
    });
    assert.equal(blockedDotDot.projectRedirectBlocked, true);
    assert.equal(blockedDotDot.overrideSessionDir, path.join(piAgentDir, 'sessions', expectedEncodedA));

    // 11. R2-P0-01B: Leading whitespace in `sessionDir` is NOT trimmed (matches Pi 1.12.0 raw string semantics)
    fs.writeFileSync(
      path.join(workDirA, '.pi', 'settings.json'),
      JSON.stringify({ sessionDir: ' ~/looks-like-home' }),
      'utf8'
    );
    const blockedLeadingSpace = resolveSafePiSessionStorage({
      cwd: workDirA,
      piAgentDir,
      env: cleanEnv,
      throwOnUnsafe: true,
    });
    assert.equal(blockedLeadingSpace.projectRedirectBlocked, true);
    fs.rmSync(path.join(workDirA, '.pi', 'settings.json'), { force: true });

    // 12. R2-P0-02: `protectedWorkspaceRoots` protects external writable repo even when `writableRoots` is empty
    fs.writeFileSync(
      path.join(workDirA, '.pi', 'settings.json'),
      JSON.stringify({ sessionDir: path.join(workDirB, 'leaked-reviewer-sessions') }),
      'utf8'
    );
    const reviewerProtected = buildPiExecArgs({
      sessionId: 'codeup-r2-p0-02-t1',
      cwd: workDirA,
      writableRoots: [],
      protectedWorkspaceRoots: [workDirA, workDirB, refDir],
      referenceRoots: [refDir],
      reviewVerify: true,
      mode: 'plan',
      permissionMode: 'readonly',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(reviewerProtected.projectRedirectBlocked, true);
    fs.rmSync(path.join(workDirA, '.pi', 'settings.json'), { force: true });

    // 13. R2-P1-01 + R2-P1-02: Verified resume uses exact `--session <file>` (never `--session-id`),
    //     and missing resume transcript fails fast with 409 instead of creating an implicit empty session!
    const exactResumeSid = 'codeup-exact-resume-t1';
    const exactResumePath = writeTranscript(
      nativeDirA,
      `2027-01-02T09-00-00-000Z_${exactResumeSid}.jsonl`,
      exactResumeSid,
      workDirA,
      [
        {
          type: 'message',
          id: 'r1',
          parentId: null,
          message: { role: 'system', content: '', toolsAdded: [{ name: 'read' }, { name: 'ls' }] },
        },
      ]
    );
    const exactResumeArgs = buildPiExecArgs({
      sessionId: exactResumeSid,
      resumeSessionId: exactResumeSid,
      cwd: workDirA,
      mode: 'execute',
      permissionMode: 'workspace',
      promptFile: 'prompt.md',
      piAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(exactResumeArgs.args[exactResumeArgs.args.indexOf('--session') + 1], exactResumePath);
    assert.equal(exactResumeArgs.args.includes('--session-id'), false);
    assert.equal(exactResumeArgs.args.includes('--session-dir'), false);

    assert.throws(
      () =>
        buildPiExecArgs({
          sessionId: 'codeup-vanished-t1',
          resumeSessionId: 'codeup-vanished-t1',
          cwd: workDirA,
          mode: 'execute',
          permissionMode: 'workspace',
          promptFile: 'prompt.md',
          piAgentDir,
          env: cleanEnv,
          legacySessionsDir: legacyDir,
        }),
      /原 Pi 会话文件已不存在/
    );

    // 14. R2-P1-04: `inspectPiSessionTranscriptStatus` distinguishes `unsafe` from `missing`
    const unsafeStatus = inspectPiSessionTranscriptStatus(exactResumeSid, {
      cwd: workDirA,
      piAgentDir,
      env: { PI_CODING_AGENT_SESSION_DIR: path.join(workDirA, 'inside-dir') },
      legacySessionsDir: legacyDir,
    });
    assert.equal(unsafeStatus.status, 'unsafe');

    // 15. R2-P2-01 & R2-P2-02: Trusted project `defaultTools: []` keeps global `defaultTools`;
    //     non-strict `defaultProjectTrust` does NOT auto-trust; BOM header is rejected.
    fs.writeFileSync(
      path.join(piAgentDir, 'settings.json'),
      JSON.stringify({ defaultTools: ['read', 'powershell', 'edit', 'write'], defaultProjectTrust: ' ALWAYS ' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(workDirB, '.pi', 'settings.json'),
      JSON.stringify({ defaultTools: [] }),
      'utf8'
    );
    assert.deepEqual(
      resolvePiDefaultTools(piAgentDir, { cwd: workDirB, env: cleanEnv }),
      ['read', 'powershell', 'edit', 'write'],
      'empty project defaultTools array on trusted project MUST preserve global defaultTools (Pi 1.12.0)'
    );
    // Remove trust.json -> non-strict `defaultProjectTrust: " ALWAYS "` MUST NOT trust project!
    fs.rmSync(path.join(piAgentDir, 'trust.json'), { force: true });
    fs.writeFileSync(
      path.join(workDirB, '.pi', 'settings.json'),
      JSON.stringify({ defaultTools: ['read'] }),
      'utf8'
    );
    assert.deepEqual(
      resolvePiDefaultTools(piAgentDir, { cwd: workDirB, env: cleanEnv }),
      ['read', 'powershell', 'edit', 'write'],
      'non-strict defaultProjectTrust string MUST NOT auto-trust project'
    );

    const bomSid = 'codeup-bom-header-t1';
    fs.writeFileSync(
      path.join(nativeDirA, `2027-01-02_${bomSid}.jsonl`),
      `\uFEFF${JSON.stringify({ type: 'session', version: 3, id: bomSid, cwd: workDirA })}\n`,
      'utf8'
    );
    assert.equal(
      hasPiSessionTranscriptFile(bomSid, {
        cwd: workDirA,
        piAgentDir,
        env: cleanEnv,
        legacySessionsDir: legacyDir,
      }),
      false,
      'BOM-prefixed header must be rejected to match Pi JSON.parse(line)'
    );

    // 16. R3-P0-01: Windows drive-relative root path (`\repo\session-logs`) MUST inherit execution `cwd` drive!
    if (process.platform === 'win32') {
      const otherDrive = path.resolve(process.cwd()).toUpperCase().startsWith('D:') ? 'E:' : 'D:';
      const crossDriveRepo = `${otherDrive}\\cross-drive-test-repo`;
      const crossDriveUnsafe = resolveSafePiSessionStorage({
        cwd: crossDriveRepo,
        piAgentDir,
        env: { PI_CODING_AGENT_SESSION_DIR: '\\cross-drive-test-repo\\session-logs' },
        throwOnUnsafe: false,
      });
      assert.equal(
        crossDriveUnsafe.storage.dir.toUpperCase(),
        `${otherDrive}\\CROSS-DRIVE-TEST-REPO\\SESSION-LOGS`,
        'drive-relative root path MUST resolve against execution cwd drive, not server cwd drive'
      );
      assert.ok(
        crossDriveUnsafe.unsafeReason,
        'drive-relative root path landing inside execution cwd on another drive MUST be flagged unsafe'
      );
    }

    // 17. R3-P1-02: Native session dir file symlink pointing into protected workspace MUST be rejected
    const insideWorkFile = writeTranscript(
      path.join(workDirA, 'secret-transcripts'),
      'inside.jsonl',
      'codeup-native-link-t1',
      workDirA
    );
    const nativeLinkPath = path.join(nativeDirA, '2027-01-02_codeup-native-link-t1.jsonl');
    let nativeLinkCreated = false;
    try {
      fs.symlinkSync(insideWorkFile, nativeLinkPath, 'file');
      nativeLinkCreated = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may disallow file symlinks
    }
    if (nativeLinkCreated) {
      assert.equal(
        hasPiSessionTranscriptFile('codeup-native-link-t1', {
          cwd: workDirA,
          piAgentDir,
          env: cleanEnv,
          legacySessionsDir: legacyDir,
        }),
        false,
        'file symlink inside native sessions dir pointing into workspace MUST be rejected'
      );
    }

    // 18. R4-P1 + P2-02: Unreadable settings.json (e.g. EISDIR/EACCES/EBUSY) returns `unavailable`
    //     rather than `missing`, while higher-priority `PI_CODING_AGENT_SESSION_DIR` is NOT blocked!
    const brokenAgentDir = path.join(tmpDir, 'broken-settings-agent');
    fs.mkdirSync(path.join(brokenAgentDir, 'settings.json'), { recursive: true }); // directory triggers EISDIR
    const unavailableViaSettings = inspectPiSessionTranscriptStatus(exactResumeSid, {
      cwd: workDirA,
      piAgentDir: brokenAgentDir,
      env: cleanEnv,
      legacySessionsDir: legacyDir,
    });
    assert.equal(
      unavailableViaSettings.status,
      'unavailable',
      'unreadable settings.json MUST return unavailable (never missing) so DB session_id is preserved'
    );
    const customOverrideDir = path.join(tmpDir, 'env-bypasses-broken-settings');
    writeTranscript(
      customOverrideDir,
      '2027-01-02_codeup-env-ok-t1.jsonl',
      'codeup-env-ok-t1',
      workDirA
    );
    const bypassedByEnv = inspectPiSessionTranscriptStatus('codeup-env-ok-t1', {
      cwd: workDirA,
      piAgentDir: brokenAgentDir,
      env: { PI_CODING_AGENT_SESSION_DIR: customOverrideDir },
      legacySessionsDir: legacyDir,
    });
    assert.equal(
      bypassedByEnv.status,
      'found',
      'higher-priority PI_CODING_AGENT_SESSION_DIR MUST NOT be blocked by unreadable settings.json'
    );

    if (process.platform !== 'win32' && (!process.getuid || process.getuid() !== 0)) {
      const lockedDir = path.join(tmpDir, 'locked-jsonl-sessions');
      const lockedPath = writeTranscript(
        lockedDir,
        '2027-01-02_codeup-locked-t1.jsonl',
        'codeup-locked-t1',
        workDirA
      );
      fs.chmodSync(lockedPath, 0o000);
      try {
        const lockedStatus = inspectPiSessionTranscriptStatus('codeup-locked-t1', {
          cwd: workDirA,
          piAgentDir,
          env: { PI_CODING_AGENT_SESSION_DIR: lockedDir },
          legacySessionsDir: legacyDir,
        });
        assert.equal(lockedStatus.status, 'unavailable');
      } finally {
        fs.chmodSync(lockedPath, 0o600);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeWorkitemSummary marks isMine when currentUserId matches assignee, participant, or verifier', () => {
  const baseRaw = {
    id: 'wi-1',
    serialNumber: 'FGWH-100',
    subject: '验证者测试单',
    assignedTo: { id: 'u-dev', name: '开发A' },
    participants: [{ id: 'u-pm', name: '产品B' }],
    status: { id: 's-1', name: '处理中' },
  };

  assert.equal(normalizeWorkitemSummary(baseRaw, 'u-qa').isMine, false);
  assert.equal(normalizeWorkitemSummary(baseRaw, 'u-dev').isMine, true);
  assert.equal(normalizeWorkitemSummary(baseRaw, 'u-pm').isMine, true);

  // Standard Bug verifier object & array
  assert.equal(
    normalizeWorkitemSummary({ ...baseRaw, verifier: { id: 'u-qa', name: '测试C' } }, 'u-qa').isMine,
    true
  );
  assert.equal(
    normalizeWorkitemSummary(
      { ...baseRaw, verifier: [{ id: 'u-other', name: '测试D' }, { id: 'u-qa', name: '测试C' }] },
      'u-qa'
    ).isMine,
    true
  );

  // Custom field verifier ("任务验证者")
  const customRes = normalizeWorkitemSummary(
    {
      ...baseRaw,
      customFieldValues: [
        {
          fieldId: 'custom_verifier',
          fieldName: '任务验证者',
          fieldFormat: 'multiUser',
          values: [{ identifier: 'u-qa', displayValue: '测试C' }],
        },
      ],
    },
    'u-qa'
  );
  assert.equal(customRes.isMine, true);
  assert.deepEqual(customRes.verifierIds, ['u-qa']);
  assert.equal(customRes.verifierName, '测试C');
});

test('buildCodexExecArgs includes --skip-git-repo-check for non-Git directories and scratch sandboxes', () => {
  const base = { worktreePath: '/tmp/non-git', lastMsgFile: '/tmp/out.txt' };
  const initArgs = buildCodexExecArgs({ ...base, mode: 'execute', permissionMode: 'workspace' });
  const resumeArgs = buildCodexExecArgs({
    ...base,
    mode: 'execute',
    permissionMode: 'workspace',
    resumeSessionId: 'sid-non-git',
  });
  assert.ok(initArgs.includes('--skip-git-repo-check'));
  assert.ok(resumeArgs.includes('--skip-git-repo-check'));
});

test('inspectGitRepo accepts non-Git folders, rejects corrupted .git folders, and isNonGitRun distinguishes Git vs non-Git runs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-nongit-test-'));
  const brokenGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-brokengit-test-'));
  try {
    const res = await inspectGitRepo(tmpDir);
    assert.equal(res.valid, true);
    assert.equal(res.isGitRepo, false);
    assert.equal(path.resolve(res.topLevelPath || ''), path.resolve(tmpDir));

    // A folder containing a broken `.git` pointer must NOT be silently misclassified as a non-Git folder!
    fs.writeFileSync(path.join(brokenGitDir, '.git'), 'gitdir: /nonexistent/invalid/gitdir\n', 'utf8');
    const brokenRes = await inspectGitRepo(brokenGitDir);
    assert.equal(brokenRes.valid, false);
    assert.equal(brokenRes.isGitRepo, false);
    assert.match(brokenRes.error || '', /\.git|探测失败/);

    // Missing mock testcase ID must throw 404 rather than silently falling back to MOCK_TESTCASES[0]
    await assert.rejects(
      () => getTestcaseDetail('mock-repo-1', 'nonexistent-tc-id'),
      (err) => err && err.status === 404
    );

    assert.equal(
      isNonGitRun({ repo_id: SCRATCH_REPO_ID, workspace_mode: 'direct', branch_name: '' }),
      true
    );
    assert.equal(
      isNonGitRun(
        { repo_id: 'repo-1', workspace_mode: 'direct', branch_name: '' },
        { is_git: false }
      ),
      true
    );
    assert.equal(
      isNonGitRun(
        { repo_id: 'repo-2', workspace_mode: 'worktree', branch_name: 'ai/fgwh-1' },
        { is_git: true }
      ),
      false
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(brokenGitDir, { recursive: true, force: true });
  }
});

test('Testhub ID helpers, search conditions, step parser, and QA prompt builder', () => {
  const wid = buildTestcaseWorkitemId('repo_abc', 'tc_123');
  assert.equal(wid, 'tc:repo_abc:tc_123');
  assert.equal(isTestcaseWorkitemId(wid), true);
  assert.deepEqual(parseTestcaseWorkitemId(wid), { testRepoId: 'repo_abc', testcaseId: 'tc_123' });
  assert.equal(parseTestcaseWorkitemId('wi-normal-1'), null);
  assert.equal(parseTestcaseWorkitemId('tc:onlyone'), null);

  // Deep link round-trip between buildTestcaseWebUrl and parseYunxiaoUrl
  const deepUrl = buildTestcaseWebUrl('957cf48bd7b454dff160ec76c1', '57c3c904bf359a60b9d9831d44', 'c13828cca268c62f1258b49d9c');
  assert.equal(
    deepUrl,
    'https://devops.aliyun.com/testhub/repo/957cf48bd7b454dff160ec76c1/case#selectedTreeIdentifier=c13828cca268c62f1258b49d9c&openWorkitemIdentifier=57c3c904bf359a60b9d9831d44'
  );
  assert.deepEqual(parseYunxiaoUrl(deepUrl), {
    testRepoId: '957cf48bd7b454dff160ec76c1',
    testDirectoryId: 'c13828cca268c62f1258b49d9c',
    testcaseId: '57c3c904bf359a60b9d9831d44',
    workitemId: 'tc:957cf48bd7b454dff160ec76c1:57c3c904bf359a60b9d9831d44',
  });

  // Plain Chinese keyword must NOT emit serialNumber CONTAINS (Yunxiao rejects it with HTTP 400)
  const plainCond = JSON.parse(buildTestcaseSearchConditions('合并保存') || '{}');
  assert.equal(plainCond.conditionGroups.length, 1);
  assert.equal(plainCond.conditionGroups[0][0].fieldIdentifier, 'subject');

  // Exact serial code like JSTC-4230 searches both subject and serialNumber (OR groups)
  const codeCond = JSON.parse(buildTestcaseSearchConditions('JSTC-4230', 'u-1') || '{}');
  assert.equal(codeCond.conditionGroups.length, 2);
  assert.equal(
    codeCond.conditionGroups.some((g) => g.some((c) => c.fieldIdentifier === 'serialNumber')),
    true
  );
  assert.equal(
    codeCond.conditionGroups.every((g) => g.some((c) => c.fieldIdentifier === 'assignedTo')),
    true
  );

  // TEXT steps (plain & RICHTEXT) and STEP table steps
  const textSteps = parseTesthubSteps(
    {
      contentType: 'TEXT',
      stepContent: '<p>1. 点击打开抽屉</p>',
      stepContentFormat: 'RICHTEXT',
      expectedResult: '<p>2. 正常展示详情</p>',
      expectedResultFormat: 'RICHTEXT',
    },
    wid
  );
  assert.equal(textSteps.stepsMode, 'TEXT');
  assert.ok(textSteps.stepContentMarkdown.includes('点击打开抽屉'));
  assert.ok(textSteps.expectedResultMarkdown.includes('正常展示详情'));

  const tableSteps = parseTesthubSteps(
    {
      contentType: 'TABLE',
      content: [
        { step: '输入账号密码', expected: '登录成功' },
        { step: '刷新页面', expected: '保持登录态' },
        { step: '', expected: '' },
      ],
      stepContent: null,
      expectedResult: null,
    },
    wid
  );
  assert.equal(tableSteps.stepsMode, 'STEP');
  assert.equal(tableSteps.steps.length, 2);
  assert.equal(tableSteps.steps[1].expected, '保持登录态');

  const legacyStepMode = parseTesthubSteps(
    {
      contentType: 'STEP',
      content: [{ step: '点击提交', expected: '提交成功' }],
    },
    wid
  );
  assert.equal(legacyStepMode.stepsMode, 'STEP');
  assert.equal(legacyStepMode.steps.length, 1);

  const wiDetail = testcaseDetailToWorkitemDetail({
    id: 'tc_123',
    workitemId: wid,
    testRepoId: 'repo_abc',
    customCode: 'JSTC-4230',
    subject: '【details&reply合并保存】提示文案正确',
    priority: 'P2',
    caseType: '功能测试',
    assignedToId: 'u-1',
    assignedToName: '测试A',
    directoryId: 'dir-1',
    directoryName: '用户端通用功能',
    labels: [],
    isMine: true,
    createdAt: '',
    updatedAt: '',
    preConditionMarkdown: '已登录测试环境',
    stepsMode: 'TEXT',
    stepContentMarkdown: '修改字段后点击保存',
    expectedResultMarkdown: '顶部出现合并保存提示',
    steps: [],
    images: [],
    descriptionMarkdown: '### 前置条件\n已登录测试环境\n\n### 测试步骤\n修改字段后点击保存\n\n### 预期结果\n顶部出现合并保存提示',
    webUrl: 'https://devops.aliyun.com/testhub/repo/repo_abc',
  });
  const prompt = buildInitialPrompt({
    workitem: wiDetail,
    repo: null,
    mode: 'execute',
    isNonGit: true,
    userNotes: '优先用 9222 调试端口',
    imagePaths: [],
    attachments: [],
  });
  assert.ok(prompt.includes('# 云效测试用例 [JSTC-4230]'));
  assert.ok(prompt.includes('AI 用例实测（EXECUTE）'));
  assert.ok(prompt.includes('前置条件'));
  assert.ok(prompt.includes('优先用 9222 调试端口'));
  assert.ok(prompt.includes('独立测试工作区'));
  assert.ok(!prompt.includes('git commit'), 'testcase scratch prompt must not instruct git commit');
});

test('parseLocalFileHref and resolveAllowedRunLocalFile handle Windows/MSYS2/tmp screenshot paths safely', () => {
  const tmpWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-localimg-wt-'));
  const tmpSub = path.join(tmpWorktree, '.data', 'shots');
  fs.mkdirSync(tmpSub, { recursive: true });
  const shotFile = path.join(tmpSub, 'v2-dark-top.png');
  fs.writeFileSync(shotFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const tmpSysShotName = `codeup-test-shot-${Date.now()}.png`;
  const tmpSysShot = path.join(os.tmpdir(), tmpSysShotName);
  fs.writeFileSync(tmpSysShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  try {
    // 1. Forward-slash absolute path inside worktree (post-Markdown normalization)
    const forwardHref = shotFile.replace(/\\/g, '/');
    const r1 = resolveAllowedRunLocalFile({
      runId: 'run-img-test',
      worktreePath: tmpWorktree,
      rawHref: forwardHref,
      kind: 'image',
    });
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.file.mimeType, 'image/png');

    // 2. Relative path inside worktree
    const r2 = resolveAllowedRunLocalFile({
      runId: 'run-img-test',
      worktreePath: tmpWorktree,
      rawHref: '.data/shots/v2-dark-top.png',
      kind: 'image',
    });
    assert.equal(r2.ok, true);

    // 3. /tmp/<file> resolution on Windows (maps to os.tmpdir()) & POSIX
    const r3 = resolveAllowedRunLocalFile({
      runId: 'run-img-test',
      worktreePath: tmpWorktree,
      rawHref: `/tmp/${tmpSysShotName}`,
      kind: 'image',
    });
    assert.equal(r3.ok, true);

    // 4. MSYS2 drive prefix parsing on Windows
    if (process.platform === 'win32') {
      const msys = parseLocalFileHref('/d/code/app/.data/v2-dark-top.png');
      assert.equal(msys?.filePath, 'D:/code/app/.data/v2-dark-top.png');
    }

    // 5. Rejects non-image extensions
    const rBadExt = resolveAllowedRunLocalFile({
      runId: 'run-img-test',
      worktreePath: tmpWorktree,
      rawHref: 'secret.txt',
      kind: 'image',
    });
    assert.equal(rBadExt.ok, false);
    if (!rBadExt.ok) assert.equal(rBadExt.status, 400);
  } finally {
    fs.rmSync(tmpWorktree, { recursive: true, force: true });
    fs.rmSync(tmpSysShot, { force: true });
  }
});
