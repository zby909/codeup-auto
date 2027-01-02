import type {
  CrossReviewExecutionMode,
  CrossReviewIncrementalContext,
  CrossReviewScope,
  CrossUserInterjection,
  RunRecord,
  TestEnvProfileRecord,
} from '../db/index.js';
import type { WorktreeDiffResult } from '../git/service.js';
import { buildAttachmentsBlock, buildTestEnvBlock, type PromptAttachment } from './prompt.js';

export type ReviewVerdict = 'PASS' | 'NEEDS_FIX';
export type ReviewScope = CrossReviewScope;
export type IncrementalReviewContext = CrossReviewIncrementalContext;

export function parseReviewVerdict(markdown: string): ReviewVerdict {
  const raw = (markdown || '').trim();
  if (!raw) return 'NEEDS_FIX';

  // Strip fenced code blocks (both ``` and ~~~) and blockquote lines so quoted prior verdicts
  // or examples are never mistaken for this round's verdict.
  const sanitized = raw
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/~~~[\s\S]*?~~~/g, '\n')
    .replace(/^\s*>.*$/gm, '')
    .trim();
  if (!sanitized) return 'NEEDS_FIX';

  // Inspect ONLY the opening verdict lines (before the first secondary heading `##` or section `2.`,
  // bounded to first 8 non-empty lines / 360 chars) so later body prose referencing an older PASS
  // can never override a missing or negative opening verdict.
  const lines = sanitized
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const openingLines: string[] = [];
  let sawContentLine = false;
  let totalChars = 0;
  for (let i = 0; i < lines.length && openingLines.length < 8; i++) {
    const line = lines[i];
    const isHeading = /^#{2,6}\s/.test(line);
    if (sawContentLine && (isHeading || /^(?:2|3|4)[.、]\s/.test(line))) {
      break;
    }
    if (totalChars >= 360) break;
    openingLines.push(line);
    totalChars += line.length + 1;
    if (!/^#{1,6}\s/.test(line)) sawContentLine = true;
  }
  const head = openingLines.join('\n').slice(0, 360);

  // Explicit machine-readable tag anchored at the start of an opening verdict line (optional list/heading/
  // "总体结论："/"复核结论：" prefix), so mid-sentence references like "上轮结论标记：PASS" can NEVER auto-PASS.
  const anchoredTagRe =
    /^(?:(?:[-*•]\s*|\d+[.、]\s*|#{1,6}\s*)?(?:\*{0,2}(?:总体结论|复核结论|审查结论)\*{0,2}\s*[:：]\s*)?)?(?:[*`]*\s*)?结论标记\*{0,2}\s*[:：]\s*[`*\s]*(PASS|NEEDS_FIX)(?![A-Z0-9_])/i;
  const hasNegativeMarker =
    /(?:不可直接提交|不能直接提交|不建议直接提交|暂不可提交|拒绝提交|未复核通过|未能复核通过|(?<![不未无否没])(?:存在阻塞问题|发现阻塞问题)|(?<![不未无否没零0])(?:测试失败|单测失败|校验失败|构建失败|未通过)(?!(?:数|率|项|个|条|次)?\s*(?:为|[:：=]|是)?\s*0(?![0-9.]))|仍发现阻塞|待修复|需先修复|需要先修复|需修复后再|建议修复后再|修改后再提交|修复后再提交|(?:修复|修改|处理|解决|调整|完善|补齐)[^\n。；，,]{0,24}后(?:即可|就可|才可|方可|可以|可|再)?(?:直接)?(?:提交|复核通过))/.test(
      head
    ) || head.includes('❌');

  const wideNeedsFix = /结论标记\*{0,2}\s*[:：]\s*[`*\s]*NEEDS_FIX(?![A-Z0-9_])/i.test(
    sanitized.slice(0, 1000)
  );
  if (wideNeedsFix) return 'NEEDS_FIX';

  const anchoredMatches: string[] = [];
  for (const line of openingLines) {
    const m = line.match(anchoredTagRe);
    if (m) anchoredMatches.push(m[1].toUpperCase());
  }
  if (anchoredMatches.length > 0) {
    const unique = new Set(anchoredMatches);
    if (unique.size > 1 || unique.has('NEEDS_FIX')) return 'NEEDS_FIX';
    return hasNegativeMarker ? 'NEEDS_FIX' : 'PASS';
  }

  // Fallback heuristics strictly within the opening verdict lines
  const hasPositiveSummary = /(?<![不未非无否])(?:可直接提交|复核通过)/.test(head);
  if (hasPositiveSummary && !hasNegativeMarker) {
    return 'PASS';
  }
  return 'NEEDS_FIX';
}

function formatFilesSummary(diff: WorktreeDiffResult): string {
  if (diff.files.length === 0) return '（无文件改动）';
  return diff.files
    .map((f) => `- [${f.status}] \`${f.path}\` (+${f.additions}/-${f.deletions})`)
    .join('\n');
}

function formatPatchForPrompt(diff: WorktreeDiffResult, maxChars = 45_000): string {
  if (diff.patch.length <= maxChars && !diff.truncated) {
    return diff.patch;
  }
  const shown = diff.patch.slice(0, maxChars);
  const omittedFiles = diff.files
    .map((f) => f.path)
    .filter((p) => {
      const bare = p.replace(/^\[[^\]]+\]\s+/, '');
      return !shown.includes(`b/${bare}`) && !shown.includes(`a/${bare}`);
    });
  const omittedHint =
    omittedFiles.length > 0
      ? `\n未在上方截断补丁中完整展示的文件（给出 PASS 前请按需只读查看源码核实）：${omittedFiles.slice(0, 20).map((p) => `\`${p}\``).join('、')}${omittedFiles.length > 20 ? ` 等共 ${omittedFiles.length} 个` : ''}`
      : '';
  return `${shown}\n... [Diff 超出 ${maxChars.toLocaleString()} 字符已截断，其余改动请只读查看工作区源码]${omittedHint}`;
}

function buildIncrementalContextSection(ctx?: IncrementalReviewContext): string {
  if (!ctx) return '';
  const parts: string[] = [];
  if (ctx.userInstructions.length > 0) {
    parts.push(
      `### 最近修改指令\n${ctx.userInstructions
        .map((ins, i) => (ctx.userInstructions.length > 1 ? `${i + 1}. ${ins}` : ins))
        .join('\n')}`
    );
  }
  if (ctx.coderSummary.trim()) {
    parts.push(`### Coder 最近回复摘要\n${ctx.coderSummary.trim()}`);
  }
  if (parts.length === 0) return '';
  return `\n## 本次改动参考上下文\n${parts.join('\n\n')}\n`;
}

function buildUserInterjectionsSection(input: {
  all?: CrossUserInterjection[];
  fresh?: CrossUserInterjection[];
  actor: 'reviewer' | 'coder';
  interruptedByUser?: boolean;
  newImagesCount?: number;
}): string {
  const all = (input.all || []).filter((item) => item.message.trim());
  const freshIds = new Set((input.fresh || []).map((item) => item.id));
  const fresh = all.filter((item) => freshIds.has(item.id));
  const earlier = all.filter((item) => !freshIds.has(item.id));
  if (all.length === 0) return '';

  const parts: string[] = [];
  if (fresh.length > 0) {
    const header = input.interruptedByUser
      ? '## 开发者刚刚打断本轮并发送的人工裁决 / 实时插话（最高优先级，必须优先遵循）'
      : '## 开发者互审中途发送的最新人工裁决 / 插话（最高优先级，必须优先遵循）';
    const roleHint =
      input.actor === 'reviewer'
        ? '> 请严格以开发者的人工裁决为准：开发者明确表示无需修改、刻意设计或放行的项不要再判为 NEEDS_FIX；开发者新提出的检查点请重点核查。'
        : '> 请严格以开发者的人工裁决为准：若开发者意见与 Reviewer 建议冲突，以开发者裁决为最高优先级；完成后用中文简明说明处理结果。';
    const lines = fresh.map((item, idx) =>
      fresh.length > 1 ? `${idx + 1}. ${item.message.trim()}` : item.message.trim()
    );
    const imgLine =
      input.newImagesCount && input.newImagesCount > 0
        ? `\n（开发者在插话中附带了 ${input.newImagesCount} 张截图，请一并结合截图内容判断。）`
        : '';
    parts.push(`${header}\n${roleHint}\n\n${lines.join('\n')}${imgLine}`);
  }
  if (earlier.length > 0) {
    const lines = earlier.map((item, idx) => `${idx + 1}. ${item.message.trim()}`);
    parts.push(`## 本次互审已确认的开发者历史裁决（请持续遵守）\n${lines.join('\n')}`);
  }
  return `\n${parts.join('\n\n')}\n`;
}

export function buildCoderContextBriefPrompt(input: {
  run: RunRecord;
  diff: WorktreeDiffResult;
  reviewScope?: ReviewScope;
  customPrompt?: string;
}): string {
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const userFocus = (input.customPrompt || '').trim();
  const focusLine = userFocus ? `\n- 用户本次特别关注的审查重点：${userFocus}\n` : '';
  return `# 为 Reviewer 整理上下文参考（只读）

另一款 AI 引擎即将独立审查你当前的${isUncommittedScope ? '未提交增量改动' : '分支代码改动'}。请保持**只读（不要修改文件，也无需重跑耗时构建）**，基于你对本任务的完整记忆，用中文写一份简明、客观的上下文参考供 Reviewer 了解背景：

${
  isUncommittedScope
    ? '- 本次审查范围为**仅当前未提交改动**，Reviewer **不会**读取原始需求与补充说明。请简要交代本次未提交改动的意图、关键修改点，以及如有涉及的历史业务约束或易被误解的上下文。'
    : '- Reviewer 会自行查阅原始需求与补充说明。请简要交代你的实现脉络、关键设计取舍、验证情况，以及你认为值得 Reviewer 重点关注或存在不确定性的地方。'
}
- 请客观陈述事实与潜在薄弱点，把最终判断留给 Reviewer。${focusLine}
## 本次待审文件清单（共 ${input.diff.files.length} 个）
${formatFilesSummary(input.diff)}
`;
}

export function buildCrossReviewPrompt(input: {
  run: RunRecord;
  diff: WorktreeDiffResult;
  round: number;
  autoFix: boolean;
  untilPass?: boolean;
  customPrompt?: string;
  reviewScope?: ReviewScope;
  reviewExecutionMode?: CrossReviewExecutionMode;
  testEnv?: TestEnvProfileRecord | null;
  testEnvUpdated?: boolean;
  screenshotsDir?: string;
  hasExistingReviewerSession?: boolean;
  coderBrief?: string;
  incrementalContext?: IncrementalReviewContext;
  workitemSubject?: string;
  workitemDescription?: string;
  workitemComments?: Array<{ authorName: string; createdAt?: number; content: string }>;
  workitemNonImageAttachments?: Array<{ name: string; size?: number }>;
  repoExtraRules?: string;
  workspacesBlock?: string;
  userNotes?: string;
  attachments?: PromptAttachment[];
  imageCount?: number;
  yunxiaoImageCount?: number;
  userInterjections?: CrossUserInterjection[];
  newUserInterjections?: CrossUserInterjection[];
  interruptedByUser?: boolean;
  interjectionImageCount?: number;
}): string {
  const { run, diff, round, autoFix, untilPass } = input;
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const isVerifyMode = input.reviewExecutionMode === 'verify';
  const displayScreenshotsDir = isVerifyMode
    ? (input.screenshotsDir || '').trim().replace(/\\/g, '/')
    : '';
  const testEnvSection =
    isVerifyMode && (!input.hasExistingReviewerSession || input.testEnvUpdated)
      ? buildTestEnvBlock(input.testEnv, { includeSecrets: true })
      : '';
  const userFocus = (input.customPrompt || '').trim();
  const focusSection = userFocus
    ? `\n## 用户本次指定的互审重点（最高优先级）\n${userFocus}\n`
    : '';
  const interjectionSection = buildUserInterjectionsSection({
    all: input.userInterjections,
    fresh: input.newUserInterjections,
    actor: 'reviewer',
    interruptedByUser: input.interruptedByUser,
    newImagesCount: input.interjectionImageCount,
  });
  const scopeSection = isUncommittedScope
    ? `\n## 审查范围：仅当前未提交改动（增量微调）
- 本次未注入历史完整需求与补充文档，请聚焦**当前未提交净改动**及其直接影响（包括可能波及的调用方、共享样式或组件回归）。
- 不必翻查无关历史需求；若遇到缺少业务上下文而无法确认之处，可提出待确认项交由熟悉完整背景的 Coder 说明。
`
    : '';
  const briefText = (input.coderBrief || '').trim();
  const coderContextSection = briefText
    ? `\n## 主 AI（Coder）提供的上下文参考\n> 以下为编码主 AI 的自述背景，仅供参考，请以实际代码独立核实判断。\n\n${briefText.slice(0, 6000)}${briefText.length > 6000 ? '\n...(已截断)' : ''}\n`
    : isUncommittedScope
      ? buildIncrementalContextSection(input.incrementalContext)
      : '';
  const notesText = isUncommittedScope ? '' : (input.userNotes || '').trim();
  const userNotesSection = notesText
    ? `\n## 开发者人工补充要求 / 业务约束（高优先级）\n${notesText}\n`
    : '';
  const descText = isUncommittedScope ? '' : (input.workitemDescription || '').trim();
  const descSection = descText
    ? `\n## 原始需求 / 缺陷描述\n${descText.slice(0, 6000)}${descText.length > 6000 ? '\n...(其余内容已截断)' : ''}\n`
    : '';
  const commentsList = isUncommittedScope
    ? []
    : (input.workitemComments || []).filter((c) => c.content.trim());
  const commentsSection =
    commentsList.length > 0
      ? `\n## 云效原单评论区补充信息（共 ${commentsList.length} 条）\n${commentsList
          .slice(-20)
          .map((c, idx) => {
            const dt = c.createdAt ? new Date(c.createdAt).toLocaleString('zh-CN') : '';
            return `${idx + 1}. **${c.authorName || '成员'}**${dt ? ` (${dt})` : ''}：\n${c.content.trim().slice(0, 1200)}`;
          })
          .join('\n\n')}\n`
      : '';
  const nonImgAtts = isUncommittedScope ? [] : input.workitemNonImageAttachments || [];
  const yunxiaoAttSection =
    nonImgAtts.length > 0
      ? `\n## 云效原单非图片附件（如视频/压缩包等，AI 无法直接播放，请结合开发者补充说明与截图判断）\n${nonImgAtts
          .map((att) => {
            const sizeText =
              typeof att.size === 'number' && att.size > 0
                ? ` (${att.size >= 1024 * 1024 ? `${(att.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(att.size / 1024))} KB`})`
                : '';
            return `- ${att.name}${sizeText}`;
          })
          .join('\n')}\n`
      : '';
  const rulesText = (input.repoExtraRules || '').trim();
  const rulesSection = rulesText
    ? rulesText.startsWith('## ')
      ? `\n${rulesText}\n`
      : `\n## 仓库特定规范与约束\n${rulesText}\n`
    : '';
  const workspacesSection = (input.workspacesBlock || '').trim()
    ? `\n${(input.workspacesBlock || '').trim()}\n`
    : '';
  const attSection = isUncommittedScope
    ? ''
    : buildAttachmentsBlock(
        input.attachments || [],
        '任务关联的需求附件文档（只读参考）'
      );
  const totalImgCount = !isUncommittedScope && input.imageCount ? input.imageCount : 0;
  const yxImgCount = Math.min(totalImgCount, Math.max(0, input.yunxiaoImageCount || 0));
  const userImgCount = Math.max(0, totalImgCount - yxImgCount);
  const imageSection =
    totalImgCount > 0
      ? `\n（本次审查已附带 ${totalImgCount} 张截图${
          yxImgCount > 0 && userImgCount > 0
            ? `，其中 ${yxImgCount} 张来自云效原单，${userImgCount} 张由开发者额外补充`
            : yxImgCount > 0
              ? '（来自云效原单）'
              : '（由开发者额外补充）'
        }，请结合界面、报错或标注信息核查。）\n`
      : '';
  const effectiveSubject = (input.workitemSubject || run.workitem_subject || '').trim();
  const scopeMetaLine = isUncommittedScope
    ? `- **审查范围**：仅当前未提交改动（基线 \`${diff.baseHeadOid ? diff.baseHeadOid.slice(0, 8) : 'HEAD'}\`）`
    : workspacesSection
      ? `- **审查范围**：全量需求审查（多仓库聚合 Diff）`
      : `- **审查范围**：全量需求审查（分支 \`${run.branch_name}\` 相对 \`${run.base_branch}\`）`;
  const branchMetaLine = workspacesSection
    ? ''
    : `- **开发分支**：\`${run.branch_name}\` → \`${run.base_branch}\`\n`;
  const loopNote = untilPass
    ? '本轮已开启「直至可提交」互审循环：请区分真正影响正确性/回归的阻塞问题与纯风格偏好，确认无阻塞问题后直接给 PASS。'
    : autoFix
      ? '如存在需要修复的阻塞问题，本轮结束后将自动交由 Coder 处理并由你复核。'
      : isVerifyMode
        ? '本轮为单轮审查（支持实测验证），如有需改动项请给出清晰可执行的建议。'
        : '本轮为单轮只读审查，如有需改动项请给出清晰可执行的建议。';
  const reviewModeIntro = isVerifyMode
    ? '请你作为资深研发 Reviewer 独立审查以下任务的代码改动（**严禁修改任何业务源码、参考目录或执行 Git 写操作**；可按需运行只读检查、测试命令或通过浏览器 / MCP 实测验证）：'
    : '请你作为资深研发 Reviewer，以**严格只读模式**审阅以下任务的代码改动（**严禁修改任何文件**）：';
  const screenshotsOutputRule = displayScreenshotsDir
    ? `\n- 如执行浏览器实测截图，请将截图保存至 \`${displayScreenshotsDir}\`，严禁在业务仓库目录写入临时文件。`
    : '';

  return `# 交叉代码审查（Cross-Engine Code Review · ${isUncommittedScope ? '仅未提交改动 · ' : ''}第 ${round} 轮）

${reviewModeIntro}

- **关联任务**：[${run.workitem_serial}] (${run.workitem_type}) ${effectiveSubject}
${branchMetaLine}${scopeMetaLine}
- **编码引擎 (Coder)**：${run.runner.toUpperCase()} (${run.actual_model || run.model || '默认'})
${workspacesSection}${testEnvSection}${interjectionSection}${focusSection}${scopeSection}${coderContextSection}${userNotesSection}${descSection}${commentsSection}${yunxiaoAttSection}${rulesSection}${attSection}${imageSection}
## 变更文件清单（共 ${diff.files.length} 个）
${formatFilesSummary(diff)}

## Git Diff 详情
\`\`\`diff
${formatPatchForPrompt(diff, 45_000)}
\`\`\`

## 审查输出协议
- 请在**第一行**给出机器可读结论标记：\`结论标记：PASS\`（可提交）或 \`结论标记：NEEDS_FIX\`（存在阻塞问题需先处理）。
- ${
    isVerifyMode
      ? '正文请用中文 Markdown 自由组织你的独立审查结论（带具体文件、位置与必要的实测证据；无需读取 `.data/run-assets` 下的临时日志）。'
      : '正文请用中文 Markdown 自由组织你的独立审查结论（带具体文件与位置；可按需只读查看工作区源码核实上下文，无需读取 `.data/run-assets` 下的临时日志）。'
  }${screenshotsOutputRule}
- ${loopNote}
`;
}

export function buildCoderFixFromReviewPrompt(input: {
  reviewMarkdown: string;
  reviewerLabel: string;
  round: number;
  customPrompt?: string;
  reviewScope?: ReviewScope;
  workspacesBlock?: string;
  repoExtraRules?: string;
  updatedUserNotes?: string | null;
  newAttachments?: PromptAttachment[];
  newImagesCount?: number;
  userInterjections?: CrossUserInterjection[];
  newUserInterjections?: CrossUserInterjection[];
  interjectionImageCount?: number;
  reviewerAlreadyPassed?: boolean;
}): string {
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 本次互审的用户补充要求（最高优先级）\n${userFocus}\n`
    : '';
  const workspacesSection = input.workspacesBlock?.trim()
    ? `\n${input.workspacesBlock.trim()}\n`
    : '';
  const repoRulesSection = input.repoExtraRules?.trim()
    ? input.repoExtraRules.trim().startsWith('## ')
      ? `\n${input.repoExtraRules.trim()}\n`
      : `\n## 仓库开发规范\n${input.repoExtraRules.trim()}\n`
    : '';
  const interjectionSection = buildUserInterjectionsSection({
    all: input.userInterjections,
    fresh: input.newUserInterjections,
    actor: 'coder',
    newImagesCount: input.interjectionImageCount,
  });
  const scopeGuardNote = isUncommittedScope
    ? `\n（本次为「仅未提交改动」增量互审：修复期间请勿执行 \`git commit\`；若 Reviewer 因未看历史需求出现误判，请凭完整上下文说明依据，无需盲目修改。）\n`
    : '';
  const updatedNotesSection =
    input.updatedUserNotes !== undefined && input.updatedUserNotes !== null
      ? input.updatedUserNotes.trim()
        ? `\n## 开发者最新更新的「人工补充要求 / 额外上下文」（高优先级，请同步遵循）\n${input.updatedUserNotes.trim()}\n`
        : `\n## 开发者已清空原「人工补充要求」（如旧约束与当前要求冲突，以本次要求为准）\n`
      : '';
  const attSection = buildAttachmentsBlock(
    input.newAttachments || [],
    '开发者新增上传的需求附件文档'
  );
  const imgNote =
    input.newImagesCount && input.newImagesCount > 0
      ? `\n（开发者在「需求与补充」中新增了 ${input.newImagesCount} 张补充截图，已随本轮修复一并附带。）\n`
      : '';
  if (input.reviewerAlreadyPassed) {
    return `# 交叉验证人工插话处理（第 ${input.round} 轮）

**${input.reviewerLabel}** 刚给出了 \`PASS\` 结论，但开发者在审查期间发送了新的实时插话 / 补充要求，请你优先按开发者指示核实并处理：
${workspacesSection}${repoRulesSection}${interjectionSection}${focusNote}${scopeGuardNote}${updatedNotesSection}${attSection}${imgNote}
---
### Reviewer 本轮结论参考
${input.reviewMarkdown}
---

请按开发者插话指示处理：
- 若开发者提出了新的修改要求，请直接在当前工作区完成修改并做必要验证，接下来将交回 Reviewer 复核最新改动；
- 若开发者仅是拍板确认无需改动，请直接简明确认即可，无需无故改码。
`;
  }
  return `# 交叉验证协作修复（第 ${input.round} 轮）

另一款引擎 **${input.reviewerLabel}** 刚完成了交叉 Code Review，意见如下：
${workspacesSection}${repoRulesSection}${interjectionSection}${focusNote}${scopeGuardNote}${updatedNotesSection}${attSection}${imgNote}
---
${input.reviewMarkdown}
---

请结合你掌握的完整代码与业务上下文独立核实：
- 确认成立的问题请直接在当前工作区修复并按需验证；
- 若某条意见经核实属于误判、不适用或过度防御，**不要盲目修改**，给出具体代码、业务或成本收益依据向 Reviewer 说明即可；
- 完成后用中文简明回复你的处理结果与说明，接下来将交回 Reviewer 复核。
`;
}

export function buildCoderResumeFixPrompt(input: {
  reviewMarkdown: string;
  reviewerLabel: string;
  round: number;
  hasExistingSession: boolean;
  customPrompt?: string;
  reviewScope?: ReviewScope;
  workspacesBlock?: string;
  repoExtraRules?: string;
  updatedUserNotes?: string | null;
  newAttachments?: PromptAttachment[];
  newImagesCount?: number;
  userInterjections?: CrossUserInterjection[];
  newUserInterjections?: CrossUserInterjection[];
  interruptedByUser?: boolean;
  interjectionImageCount?: number;
  reviewerAlreadyPassed?: boolean;
}): string {
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 本次互审的用户补充要求（最高优先级）\n${userFocus}\n`
    : '';
  const workspacesSection = input.workspacesBlock?.trim()
    ? `\n${input.workspacesBlock.trim()}\n`
    : '';
  const repoRulesSection = input.repoExtraRules?.trim()
    ? input.repoExtraRules.trim().startsWith('## ')
      ? `\n${input.repoExtraRules.trim()}\n`
      : `\n## 仓库开发规范\n${input.repoExtraRules.trim()}\n`
    : '';
  const interjectionSection = buildUserInterjectionsSection({
    all: input.userInterjections,
    fresh: input.newUserInterjections,
    actor: 'coder',
    interruptedByUser: input.interruptedByUser,
    newImagesCount: input.interjectionImageCount,
  });
  const scopeGuardNote = isUncommittedScope
    ? `\n（本次为「仅未提交改动」增量互审：修复期间请勿执行 \`git commit\`；若 Reviewer 存在误判，请直接给出依据说明，勿盲目改码。）\n`
    : '';
  const updatedNotesSection =
    input.updatedUserNotes !== undefined && input.updatedUserNotes !== null
      ? input.updatedUserNotes.trim()
        ? `\n## 开发者最新更新的「人工补充要求 / 额外上下文」（高优先级，请同步遵循）\n${input.updatedUserNotes.trim()}\n`
        : `\n## 开发者已清空原「人工补充要求」（如旧约束与当前要求冲突，以本次要求为准）\n`
      : '';
  const attSection = buildAttachmentsBlock(
    input.newAttachments || [],
    '开发者新增上传的需求附件文档'
  );
  const imgNote =
    input.newImagesCount && input.newImagesCount > 0
      ? `\n（开发者在「需求与补充」中新增了 ${input.newImagesCount} 张补充截图，已随本轮续跑一并附带。）\n`
      : '';

  const reviewExcerpt = input.reviewMarkdown
    ? `\n### 本轮 Reviewer (${input.reviewerLabel}) 意见摘要\n---\n${input.reviewMarkdown.slice(0, 14_000)}\n---\n`
    : '';

  const leadLine = input.interruptedByUser
    ? `开发者刚刚主动打断了你正在进行的第 ${input.round} 轮修复，并给出了新的实时指导。${
        input.hasExistingSession
          ? '当前已复用原会话与工作区，请先核对已落盘改动并严格按开发者最新指示调整。'
          : '请结合当前工作区最新改动严格按开发者最新指示调整。'
      }`
    : `你上一轮处理 **${input.reviewerLabel}** 的审查意见时被中途中断。${
        input.hasExistingSession
          ? '当前已复用中断前的会话与工作区，请先确认已落盘的改动，避免重复返工。'
          : '请结合当前工作区最新改动继续收尾。'
      }`;

  return `# ${input.interruptedByUser ? '实时插话调整' : '断点续跑'}：交叉验证协作修复（第 ${input.round} 轮）

${leadLine}
${workspacesSection}${repoRulesSection}${interjectionSection}${focusNote}${scopeGuardNote}${updatedNotesSection}${attSection}${imgNote}${reviewExcerpt}
请核对剩余待处理项并完成收尾与必要验证（如有误判项直接给出依据说明），完成后用中文简明回复，接下来将交回 Reviewer 复核。
`;
}

export function buildCrossReverifyPrompt(input: {
  run: RunRecord;
  diff: WorktreeDiffResult;
  round: number;
  coderReply: string;
  isFinalCheck: boolean;
  untilPass?: boolean;
  customPrompt?: string;
  reviewScope?: ReviewScope;
  reviewExecutionMode?: CrossReviewExecutionMode;
  testEnv?: TestEnvProfileRecord | null;
  testEnvUpdated?: boolean;
  screenshotsDir?: string;
  hasExistingReviewerSession?: boolean;
  previousReviewSummary?: string;
  userInterjections?: CrossUserInterjection[];
  newUserInterjections?: CrossUserInterjection[];
  interruptedByUser?: boolean;
  interjectionImageCount?: number;
  userFollowupOnly?: boolean;
  // R2-P1-03: Full base context injected ONLY when Reviewer starts a fresh session on Round 2+
  coderBrief?: string;
  incrementalContext?: IncrementalReviewContext;
  workitemSubject?: string;
  workitemDescription?: string;
  workitemComments?: Array<{ authorName: string; createdAt?: number; content: string }>;
  workitemNonImageAttachments?: Array<{ name: string; size?: number }>;
  repoExtraRules?: string;
  workspacesBlock?: string;
  userNotes?: string;
  attachments?: PromptAttachment[];
  imageCount?: number;
  yunxiaoImageCount?: number;
}): string {
  const { run, diff, round, coderReply, isFinalCheck, untilPass } = input;
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const isVerifyMode = input.reviewExecutionMode === 'verify';
  const displayScreenshotsDir = isVerifyMode
    ? (input.screenshotsDir || '').trim().replace(/\\/g, '/')
    : '';
  const testEnvSection =
    isVerifyMode && (!input.hasExistingReviewerSession || input.testEnvUpdated)
      ? buildTestEnvBlock(input.testEnv, { includeSecrets: true })
      : '';
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 用户最初指定的审查重点\n${userFocus}\n`
    : '';
  const interjectionSection = buildUserInterjectionsSection({
    all: input.userInterjections,
    fresh: input.newUserInterjections,
    actor: 'reviewer',
    interruptedByUser: input.interruptedByUser,
    newImagesCount: input.interjectionImageCount,
  });
  const scopeNote = isUncommittedScope
    ? `\n（审查范围：仅当前未提交改动 · 基线 \`${diff.baseHeadOid ? diff.baseHeadOid.slice(0, 8) : 'HEAD'}\`，请聚焦本次改动与 Coder 回应，若 Coder 举证充分且无真实回归请直接给 PASS。）\n`
    : '';
  // R2-P1-03: When Reviewer starts a fresh session on Round 2+ (e.g. deleted native Pi transcript
  // or credential rotation reset), rebuild the full base context matching `reviewScope`.
  let freshBaseContextSection = '';
  if (!input.hasExistingReviewerSession) {
    const parts: string[] = [];
    const effectiveSubject = (input.workitemSubject || run.workitem_subject || '').trim();
    if (effectiveSubject) {
      parts.push(
        `\n- **关联任务**：[${run.workitem_serial}] (${run.workitem_type}) ${effectiveSubject}\n`
      );
    }
    const workspacesText = (input.workspacesBlock || '').trim();
    if (workspacesText) parts.push(`\n${workspacesText}\n`);
    const briefText = (input.coderBrief || '').trim();
    if (briefText) {
      parts.push(
        `\n## 主 AI（Coder）提供的上下文参考\n> 以下为编码主 AI 的自述背景，仅供参考，请以实际代码独立核实判断。\n\n${briefText.slice(0, 6000)}${briefText.length > 6000 ? '\n...(已截断)' : ''}\n`
      );
    } else if (isUncommittedScope) {
      const incSec = buildIncrementalContextSection(input.incrementalContext);
      if (incSec) parts.push(incSec);
    }
    if (!isUncommittedScope) {
      const notesText = (input.userNotes || '').trim();
      if (notesText) {
        parts.push(`\n## 开发者人工补充要求 / 业务约束（高优先级）\n${notesText}\n`);
      }
      const descText = (input.workitemDescription || '').trim();
      if (descText) {
        parts.push(
          `\n## 原始需求 / 缺陷描述\n${descText.slice(0, 6000)}${descText.length > 6000 ? '\n...(其余内容已截断)' : ''}\n`
        );
      }
      const commentsList = (input.workitemComments || []).filter((c) => c.content.trim());
      if (commentsList.length > 0) {
        parts.push(
          `\n## 云效原单评论区补充信息（共 ${commentsList.length} 条）\n${commentsList
            .slice(-20)
            .map((c, idx) => {
              const dt = c.createdAt ? new Date(c.createdAt).toLocaleString('zh-CN') : '';
              return `${idx + 1}. **${c.authorName || '成员'}**${dt ? ` (${dt})` : ''}：\n${c.content.trim().slice(0, 1200)}`;
            })
            .join('\n\n')}\n`
        );
      }
      const nonImgAtts = input.workitemNonImageAttachments || [];
      if (nonImgAtts.length > 0) {
        parts.push(
          `\n## 云效原单非图片附件（如视频/压缩包等，AI 无法直接播放，请结合开发者补充说明与截图判断）\n${nonImgAtts
            .map((att) => {
              const sizeText =
                typeof att.size === 'number' && att.size > 0
                  ? ` (${att.size >= 1024 * 1024 ? `${(att.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(att.size / 1024))} KB`})`
                  : '';
              return `- ${att.name}${sizeText}`;
            })
            .join('\n')}\n`
        );
      }
    }
    const rulesText = (input.repoExtraRules || '').trim();
    if (rulesText) {
      parts.push(
        rulesText.startsWith('## ') ? `\n${rulesText}\n` : `\n## 仓库特定规范与约束\n${rulesText}\n`
      );
    }
    if (!isUncommittedScope) {
      const attSection = buildAttachmentsBlock(
        input.attachments || [],
        '任务关联的需求附件文档（只读参考）'
      );
      if (attSection) parts.push(attSection);
      const totalImgCount = input.imageCount || 0;
      if (totalImgCount > 0) {
        const yxImgCount = Math.min(totalImgCount, Math.max(0, input.yunxiaoImageCount || 0));
        const userImgCount = Math.max(0, totalImgCount - yxImgCount);
        parts.push(
          `\n（本次复核因新建 Reviewer 会话已重新附带 ${totalImgCount} 张原始截图${
            yxImgCount > 0 && userImgCount > 0
              ? `，其中 ${yxImgCount} 张来自云效原单，${userImgCount} 张由开发者额外补充`
              : yxImgCount > 0
                ? '（来自云效原单）'
                : '（由开发者额外补充）'
          }，请结合界面、报错或标注信息核查。）\n`
        );
      }
    }
    freshBaseContextSection = parts.join('');
  }
  const prevSummarySection = input.previousReviewSummary?.trim()
    ? `\n## 上一轮你的审查意见摘要\n${input.previousReviewSummary.trim().slice(0, 4000)}${input.previousReviewSummary.trim().length > 4000 ? '\n...(已截断)' : ''}\n`
    : '';
  const convergenceNote =
    untilPass && round >= 3
      ? `\n> **收敛提示（第 ${round} 轮 · 直至可提交模式）**：请聚焦真正影响正确性或回归的阻塞问题；若风格偏好或 Coder 的权衡依据充分成立，请勿反复打回，确认无阻塞即标记 \`结论标记：PASS\`。\n`
      : '';
  const introLine = isVerifyMode
    ? input.userFollowupOnly
      ? '开发者在审查过程中补充了新的问题或人工裁决，请你结合最新 Diff 独立核实并更新审查结论（**严禁修改任何业务源码、参考目录或执行 Git 写操作**；可按需浏览器 / MCP 实测）：'
      : `Coder (${run.runner.toUpperCase()}) 已根据上一轮审查意见完成了处理与回复，请你独立复核最新 Diff（**严禁修改任何业务源码、参考目录或执行 Git 写操作**；可按需复测验证）：`
    : input.userFollowupOnly
      ? '开发者在只读审查过程中补充了新的问题或人工裁决，请你继续以**严格只读模式**结合当前 Diff 回应并更新审查结论（**严禁修改任何文件**）：'
      : `Coder (${run.runner.toUpperCase()}) 已根据上一轮审查意见完成了处理与回复，请你以**严格只读模式**复核最新 Diff（**严禁修改任何文件**）：`;
  const screenshotsRule = displayScreenshotsDir
    ? `\n- 如需保存实测截图，请写至 \`${displayScreenshotsDir}\`，严禁在业务仓库目录写入临时文件。`
    : '';
  const coderSection = input.userFollowupOnly
    ? ''
    : `\n## Coder 本轮回复说明\n${coderReply ? coderReply.slice(0, 12_000) : '（Coder 已完成修改，无额外文本说明）'}\n`;
  return `# 交叉代码复核（Cross-Engine Re-Verify · ${isUncommittedScope ? '仅未提交改动 · ' : ''}第 ${round} 轮${isFinalCheck ? ' · 最终复核' : ''}）

${introLine}
${freshBaseContextSection}${testEnvSection}${interjectionSection}${focusNote}${scopeNote}${convergenceNote}${prevSummarySection}${coderSection}
## 最新变更文件清单（共 ${diff.files.length} 个）
${formatFilesSummary(diff)}

## 最新 Git Diff
\`\`\`diff
${formatPatchForPrompt(diff, 45_000)}
\`\`\`

## 复核输出协议
- 请在**第一行**给出结论标记：\`结论标记：PASS\`（上一轮阻塞问题已解决或 Coder 理由成立且无新回归）或 \`结论标记：NEEDS_FIX\`（仍有未解决阻塞问题）。
- 复核聚焦验证上轮问题闭环与真实新回归，避免顺着上轮修补无谓扩大改动面。${screenshotsRule}
- 正文请用中文 Markdown 简明说明逐项核对结果与剩余问题（如通过可直接说明可提交）。
`;
}
