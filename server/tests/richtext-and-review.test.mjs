import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYunxiaoRichText } from '../dist/yunxiao/richtext.js';
import {
  buildCrossReverifyPrompt,
  buildCrossReviewPrompt,
  parseReviewVerdict,
} from '../dist/runners/review.js';

test('parseYunxiaoRichText strips XSS vectors while keeping safe markup', () => {
  const dirty =
    '<p onclick="alert(1)">需求说明</p><script>alert(2)</script><iframe src="https://evil.test"></iframe><a href="javascript:alert(3)">bad</a><a href="https://example.com">ok</a>';
  const res = parseYunxiaoRichText(dirty, 'WI-100');
  assert.ok(!res.html.includes('<script'), 'should strip script tags');
  assert.ok(!res.html.includes('<iframe'), 'should strip iframe tags');
  assert.ok(!res.html.includes('onclick'), 'should strip inline event handlers');
  assert.ok(!res.html.includes('javascript:'), 'should neutralize javascript: URLs');
  assert.ok(res.html.includes('https://example.com'), 'should keep safe https links');
  assert.ok(res.html.includes('target="_blank"'), 'should enforce target=_blank');
  assert.ok(res.markdown.includes('需求说明'), 'should preserve text in markdown');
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

test('parseReviewVerdict handles explicit tags, markdown formatting, and Chinese fallbacks', () => {
  assert.equal(parseReviewVerdict('结论标记：PASS\n\n未发现阻塞问题。'), 'PASS');
  assert.equal(parseReviewVerdict('1. **总体结论**：**结论标记**: `PASS` ✅'), 'PASS');
  assert.equal(parseReviewVerdict('结论标记：NEEDS_FIX\n\n存在空指针风险。'), 'NEEDS_FIX');
  assert.equal(parseReviewVerdict('总体结论：✅ 可直接提交，未见回归'), 'PASS');
  assert.equal(parseReviewVerdict('总体结论：❌ 存在阻塞问题，请修复'), 'NEEDS_FIX');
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
