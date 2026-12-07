import type { RunRecord } from '../db/index.js';
import type { WorktreeDiffResult } from '../git/service.js';
import { buildAttachmentsBlock, type PromptAttachment } from './prompt.js';

export type ReviewVerdict = 'PASS' | 'NEEDS_FIX';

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
    /(?:不可直接提交|不能直接提交|不建议直接提交|暂不可提交|未复核通过|未能复核通过|(?<![不未无否没])(?:存在阻塞问题|发现阻塞问题)|仍发现阻塞|待修复|需先修复|需要先修复|需修复后再|建议修复后再|修改后再提交|修复后再提交|(?:修复|修改|处理|解决|调整|完善|补齐)[^\n。；，,]{0,24}后(?:即可|就可|才可|方可|可以|可|再)?(?:直接)?(?:提交|复核通过))/.test(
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

export function buildCrossReviewPrompt(input: {
  run: RunRecord;
  diff: WorktreeDiffResult;
  round: number;
  autoFix: boolean;
  untilPass?: boolean;
  customPrompt?: string;
  workitemDescription?: string;
  repoExtraRules?: string;
  userNotes?: string;
  attachments?: PromptAttachment[];
  imageCount?: number;
}): string {
  const { run, diff, round, autoFix, untilPass } = input;
  const userFocus = (input.customPrompt || '').trim();
  const focusSection = userFocus
    ? `\n## 用户本次指定的互审重点（最高优先级）\n${userFocus}\n\n请务必优先围绕上述用户要求重点核查并明确给出检查结论。\n`
    : '';
  const notesText = (input.userNotes || '').trim();
  const userNotesSection = notesText
    ? `\n## 开发者人工补充要求 / 业务约束（高优先级）\n${notesText}\n`
    : '';
  const descText = (input.workitemDescription || '').trim();
  const descSection = descText
    ? `\n## 原始需求 / 缺陷描述\n${descText.slice(0, 6000)}${descText.length > 6000 ? '\n...(其余内容已截断)' : ''}\n`
    : '';
  const rulesText = (input.repoExtraRules || '').trim();
  const rulesSection = rulesText
    ? `\n## 仓库特定规范与约束\n${rulesText}\n`
    : '';
  const attSection = buildAttachmentsBlock(
    input.attachments || [],
    '任务关联的需求附件文档（只读参考）'
  );
  const imageSection =
    input.imageCount && input.imageCount > 0
      ? `\n（本次审查已附带 ${input.imageCount} 张任务/补充截图，请结合界面或标注信息核查。）\n`
      : '';
  return `# 交叉代码审查（Cross-Engine Code Review · 第 ${round} 轮）

请你作为资深研发 Reviewer，以**严格只读模式**审阅以下云效任务的代码改动（**严禁修改任何文件**）：

- **云效任务**：[${run.workitem_serial}] (${run.workitem_type}) ${run.workitem_subject}
- **开发分支**：\`${run.branch_name}\` → \`${run.base_branch}\`
- **编码引擎 (Coder)**：${run.runner.toUpperCase()} (${run.actual_model || run.model || '默认'})
${focusSection}${userNotesSection}${descSection}${rulesSection}${attSection}${imageSection}
## 变更文件清单（共 ${diff.files.length} 个）
${formatFilesSummary(diff)}

## Git Diff 详情
\`\`\`diff
${diff.patch.slice(0, 45_000)}${diff.patch.length > 45_000 ? '\n... [Diff 超出 45,000 字符已截断，其余文件请只读查看工作区源码]' : ''}
\`\`\`

## 审查要求（请用中文 Markdown 输出）
如有需要可只读查看当前工作区源码上下文核实类型、边界条件与调用方（无需读取 \`.data/run-assets\` 下的临时日志文件如 \`codex-last-*.txt\`），然后按以下结构给出简明、具体、可执行的审查报告（带精确文件路径与行/函数名）：
1. **总体结论**：第一行必须明确写出结论标记：
   - 若无阻塞问题、可安全提交，写：\`结论标记：PASS\`（✅ 可直接提交）
   - 若存在必须修复的问题或高风险隐患，写：\`结论标记：NEEDS_FIX\`（⚠️ 建议修复后再提交 / ❌ 存在阻塞问题）
   并附一句话理由。
2. **阻塞问题（Must Fix）**：逻辑错误、类型漏洞、空指针/边界崩溃、遗漏需求点、破坏既有行为（若无则写「无」）。
3. **风险与优化建议（Should Check）**：Loading/错误态、权限控制、可维护性或性能隐患（注意：纯代码风格小偏好不要标成阻塞问题）。
4. **修复清单**：${
    untilPass
      ? '本轮已开启「直至可提交」自动互审循环：请严格区分真正的阻塞问题（Must Fix）与非阻塞风格建议，只把必须修复的问题列入修复清单交由 Coder 自动修复，确认无阻塞问题后请直接给 PASS。'
      : autoFix
        ? '如果有需要修复的问题，请整理为清晰的编号清单，本轮结束后将直接交由 Coder 自动修复并由你再次复核。'
        : '若有需要改动的项，整理为简洁的编号清单，方便一键发回编码引擎直接修复。'
  }
`;
}

export function buildCoderFixFromReviewPrompt(input: {
  reviewMarkdown: string;
  reviewerLabel: string;
  round: number;
  customPrompt?: string;
  updatedUserNotes?: string | null;
  newAttachments?: PromptAttachment[];
  newImagesCount?: number;
}): string {
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 本次互审的用户补充要求（最高优先级）\n${userFocus}\n`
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
  return `# 交叉验证自动修复（第 ${input.round} 轮）

另一款引擎 **${input.reviewerLabel}** 刚对你当前分支的改动完成了只读 Code Review，反馈如下：
${focusNote}${updatedNotesSection}${attSection}${imgNote}
---
${input.reviewMarkdown}
---

## 请你作为 Coder 立即处理
1. 逐项核实上述「阻塞问题（Must Fix）」与「修复清单」，在当前代码目录直接完成修复；
2. 若 Reviewer 提出的某条意见经查代码上下文后属于误判或不适用，**不要盲目修改**，请在回复中给出具体代码依据向 Reviewer 说明原因；
3. 修复完成后尽量运行类型检查/单测/构建确认无回归；
4. 用简洁的中文 Markdown 回复给 Reviewer：**逐条列出已修复项（附文件路径与改动摘要）、校验结果、以及如有不同意见时的依据**，接下来 Reviewer 会对你的新 Diff 进行复核。
`;
}

export function buildCoderResumeFixPrompt(input: {
  reviewMarkdown: string;
  reviewerLabel: string;
  round: number;
  hasExistingSession: boolean;
  customPrompt?: string;
  updatedUserNotes?: string | null;
  newAttachments?: PromptAttachment[];
  newImagesCount?: number;
}): string {
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 本次互审的用户补充要求（最高优先级）\n${userFocus}\n`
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
    ? `\n### 本轮待核查的 Reviewer (${input.reviewerLabel}) 意见摘要\n---\n${input.reviewMarkdown.slice(0, 14_000)}\n---\n`
    : '';

  return `# 断点续跑：交叉验证自动修复（第 ${input.round} 轮）

你上一轮（第 ${input.round} 轮）正在根据 **${input.reviewerLabel}** 的审查意见进行代码修复与校验时被中途中断。${
    input.hasExistingSession
      ? '当前已复用你中断前的会话与工作区，**请先检查工作区已经落盘的改动，不要重复返工已完成的部分**。'
      : '请结合当前工作区最新改动，核对以下审查清单并继续收尾。'
  }
${focusNote}${updatedNotesSection}${attSection}${imgNote}${reviewExcerpt}
## 请你作为 Coder 立即收尾并回复
1. 核对工作区已有修改，补全本轮尚未完成的「阻塞问题（Must Fix）」与「修复清单」；
2. 若某条意见经核查源码后属于误判或不适用，**不要盲目修改**，在回复中给出具体代码依据向 Reviewer 说明原因；
3. 运行必要的类型检查/单测/构建确认无回归；
4. 用简洁的中文 Markdown 回复给 Reviewer：**逐条列出本轮已修复项（含中断前已修好的部分）、校验结果、以及如有不同意见时的依据**，完成后将自动交回 Reviewer 进入下一轮复核。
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
}): string {
  const { run, diff, round, coderReply, isFinalCheck, untilPass } = input;
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 用户最初指定的审查重点（请一并确认是否满足）\n${userFocus}\n`
    : '';
  const convergenceNote =
    untilPass && round >= 3
      ? `\n> **收敛提示（第 ${round} 轮 · 直至可提交模式）**：请聚焦真正会引发功能错误、回归、空指针、类型漏洞或需求遗漏的阻塞问题；对于纯代码风格偏好、可选重构或 Coder 已给出充分代码依据的合理权衡，请勿反复打回，确认无阻塞问题即标记 \`结论标记：PASS\`。\n`
      : '';
  return `# 交叉代码复核（Cross-Engine Re-Verify · 第 ${round} 轮${isFinalCheck ? ' · 最终复核' : ''}）

Coder (${run.runner.toUpperCase()}) 已根据你上一轮的审查意见完成了回复与修复。请你以**严格只读模式**复核最新的 Git Diff（**严禁修改任何文件**）：
${focusNote}${convergenceNote}
## Coder 本轮回复说明
${coderReply ? coderReply.slice(0, 12_000) : '（Coder 已完成修改，无额外文本说明）'}

## 最新变更文件清单（共 ${diff.files.length} 个）
${formatFilesSummary(diff)}

## 最新 Git Diff
\`\`\`diff
${diff.patch.slice(0, 45_000)}${diff.patch.length > 45_000 ? '\n... [Diff 超出 45,000 字符已截断，其余文件请只读查看工作区源码]' : ''}
\`\`\`

## 复核要求（中文 Markdown）
1. **复核结论**：第一行必须明确写出结论标记：
   - 若上一轮阻塞问题均已妥善解决（或 Coder 的不修改理由充分成立）且未引入新 Bug，写：\`结论标记：PASS\`（✅ 复核通过，可提交）
   - 若仍有未解决的阻塞问题或引入了新漏洞，写：\`结论标记：NEEDS_FIX\`（❌ 仍需继续修复）
2. **逐项核对结果**：简要确认上一轮每条问题是否已解决（✅ / ❌）。
3. **剩余阻塞问题与修复清单**：如仍需修改，只列出真正必须修复的点；若已通过则写「无，可以提交」。
`;
}
