import type {
  CrossReviewIncrementalContext,
  CrossReviewScope,
  RunRecord,
} from '../db/index.js';
import type { WorktreeDiffResult } from '../git/service.js';
import { buildAttachmentsBlock, type PromptAttachment } from './prompt.js';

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

function formatPatchForPrompt(diff: WorktreeDiffResult, maxChars = 45_000): string {
  if (diff.patch.length <= maxChars && !diff.truncated) {
    return diff.patch;
  }
  const shown = diff.patch.slice(0, maxChars);
  const omittedFiles = diff.files
    .map((f) => f.path)
    .filter((p) => !shown.includes(`b/${p}`) && !shown.includes(`a/${p}`));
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
    parts.push(
      `### Coder 最近实现说明（供核查，不作为免审依据）\n${ctx.coderSummary.trim()}`
    );
  }
  if (parts.length === 0) return '';
  return `\n## 本次增量微调上下文\n${parts.join('\n\n')}\n`;
}

export function buildCrossReviewPrompt(input: {
  run: RunRecord;
  diff: WorktreeDiffResult;
  round: number;
  autoFix: boolean;
  untilPass?: boolean;
  customPrompt?: string;
  reviewScope?: ReviewScope;
  incrementalContext?: IncrementalReviewContext;
  workitemDescription?: string;
  repoExtraRules?: string;
  userNotes?: string;
  attachments?: PromptAttachment[];
  imageCount?: number;
}): string {
  const { run, diff, round, autoFix, untilPass } = input;
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const userFocus = (input.customPrompt || '').trim();
  const focusSection = userFocus
    ? `\n## 用户本次指定的互审重点（最高优先级）\n${userFocus}\n\n请务必优先围绕上述用户要求重点核查并明确给出检查结论。\n`
    : '';
  const scopeConstraintSection = isUncommittedScope
    ? `\n## 审查范围约束（仅当前未提交改动 · 增量微调模式）
- 本次审查范围严格限定为**当前工作区未提交的增量净改动**（已排除历史已提交代码与全量原始需求文档）。
- **用因果关系界定阻塞项**：针对每个阻塞项，必须指出**本轮改动位置、触发条件和可观察后果**。可只读追踪受影响的直接调用方、共享样式（CSS/Tailwind）和关联组件，以捕获真实回归（例如一行共享样式影响其他页面布局）。
- **严禁翻旧账**：不要对照历史完整需求泛化挑刺，不要把本次未修改的既有代码问题标为阻塞项。
- **缺少业务上下文时勿武断误判**：若某处改动涉及你无法仅凭当前上下文确认的业务约定，请将其列为「待确认项」而非阻塞 Bug，交由掌握完整上下文的 Coder 在回复中给出依据核实。
`
    : '';
  const incrementalSection = isUncommittedScope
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
  const rulesText = (input.repoExtraRules || '').trim();
  const rulesSection = rulesText
    ? `\n## 仓库特定规范与约束\n${rulesText}\n`
    : '';
  const attSection = isUncommittedScope
    ? ''
    : buildAttachmentsBlock(
        input.attachments || [],
        '任务关联的需求附件文档（只读参考）'
      );
  const imageSection =
    !isUncommittedScope && input.imageCount && input.imageCount > 0
      ? `\n（本次审查已附带 ${input.imageCount} 张任务/补充截图，请结合界面或标注信息核查。）\n`
      : '';
  const scopeMetaLine = isUncommittedScope
    ? `- **审查范围**：仅当前未提交改动（增量微调模式，基线 \`${diff.baseHeadOid ? diff.baseHeadOid.slice(0, 8) : 'HEAD'}\`）`
    : `- **审查范围**：全量需求审查（分支 \`${run.branch_name}\` 相对 \`${run.base_branch}\`）`;

  return `# 交叉代码审查（Cross-Engine Code Review · ${isUncommittedScope ? '仅未提交改动 · ' : ''}第 ${round} 轮）

请你作为资深研发 Reviewer，以**严格只读模式**审阅以下任务的代码改动（**严禁修改任何文件**）：

- **关联任务**：[${run.workitem_serial}] (${run.workitem_type}) ${run.workitem_subject}
- **开发分支**：\`${run.branch_name}\` → \`${run.base_branch}\`
${scopeMetaLine}
- **编码引擎 (Coder)**：${run.runner.toUpperCase()} (${run.actual_model || run.model || '默认'})
${focusSection}${scopeConstraintSection}${incrementalSection}${userNotesSection}${descSection}${rulesSection}${attSection}${imageSection}
## 变更文件清单（共 ${diff.files.length} 个）
${formatFilesSummary(diff)}

## Git Diff 详情
\`\`\`diff
${formatPatchForPrompt(diff, 45_000)}
\`\`\`

## 审查要求（请用中文 Markdown 输出）
如有需要可只读查看当前工作区源码上下文核实类型、边界条件、共享样式与调用方（无需读取 \`.data/run-assets\` 下的临时日志文件如 \`codex-last-*.txt\`），然后按以下结构给出简明、具体、可执行的审查报告（带精确文件路径与行/函数名）：
1. **总体结论**：第一行必须明确写出结论标记：
   - 若无阻塞问题、可安全提交，写：\`结论标记：PASS\`（✅ 可直接提交）
   - 若存在必须修复的问题或高风险隐患，写：\`结论标记：NEEDS_FIX\`（⚠️ 建议修复后再提交 / ❌ 存在阻塞问题）
   并附一句话理由。
2. **阻塞问题（Must Fix）**：${
    isUncommittedScope
      ? '由本次改动直接引发的逻辑错误、样式/布局回归、类型漏洞、空指针/边界崩溃、违背本次修改指令或破坏直接关联的既有行为（每条须说明改动位置、触发条件与可观察后果；若无则写「无」）。'
      : '逻辑错误、类型漏洞、空指针/边界崩溃、遗漏需求点、破坏既有行为（若无则写「无」）。'
  }
3. **风险与优化建议（Should Check）**：${
    isUncommittedScope
      ? '本次改动周边需留意的兼容/交互细节，以及缺少业务上下文的「待确认项」（纯风格小偏好与未改动历史代码不要标成阻塞问题）。'
      : 'Loading/错误态、权限控制、可维护性或性能隐患（注意：纯代码风格小偏好不要标成阻塞问题）。'
  }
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
  reviewScope?: ReviewScope;
  updatedUserNotes?: string | null;
  newAttachments?: PromptAttachment[];
  newImagesCount?: number;
}): string {
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 本次互审的用户补充要求（最高优先级）\n${userFocus}\n`
    : '';
  const scopeGuardNote = isUncommittedScope
    ? `\n## 增量微调模式约束\n- 本次互审范围限定为**当前工作区未提交改动**。请保持修复聚焦，若确需修改额外文件或新增测试，请在回复中说明对应哪条阻塞意见。\n- **修复期间严禁执行 \`git commit\`**，确保所有修改保留在工作区供 Reviewer 按基线复核。\n- Reviewer 本轮未注入历史完整需求文档；若某条意见系因缺少历史业务上下文导致的误判，**不要盲目修改代码**，请凭你掌握的完整会话上下文给出清晰的代码与业务依据进行澄清。\n`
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
${focusNote}${scopeGuardNote}${updatedNotesSection}${attSection}${imgNote}
---
${input.reviewMarkdown}
---

## 请你作为 Coder 立即处理
1. 逐项核实上述「阻塞问题（Must Fix）」与「修复清单」，在当前代码目录直接完成修复；
2. 若 Reviewer 提出的某条意见经查代码上下文或历史业务约束后属于误判或不适用，**不要盲目修改**，请在回复中给出具体代码/业务依据向 Reviewer 说明原因；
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
  reviewScope?: ReviewScope;
  updatedUserNotes?: string | null;
  newAttachments?: PromptAttachment[];
  newImagesCount?: number;
}): string {
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 本次互审的用户补充要求（最高优先级）\n${userFocus}\n`
    : '';
  const scopeGuardNote = isUncommittedScope
    ? `\n## 增量微调模式约束\n- 本次互审范围限定为**当前工作区未提交改动**，修复期间请勿执行 \`git commit\`；若 Reviewer 意见属于因未看全历史需求导致的误判，请不要盲目改码，直接给出代码与业务依据澄清。\n`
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
${focusNote}${scopeGuardNote}${updatedNotesSection}${attSection}${imgNote}${reviewExcerpt}
## 请你作为 Coder 立即收尾并回复
1. 核对工作区已有修改，补全本轮尚未完成的「阻塞问题（Must Fix）」与「修复清单」；
2. 若某条意见经核查源码或历史业务约束后属于误判或不适用，**不要盲目修改**，在回复中给出具体代码/业务依据向 Reviewer 说明原因；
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
  reviewScope?: ReviewScope;
  previousReviewSummary?: string;
}): string {
  const { run, diff, round, coderReply, isFinalCheck, untilPass } = input;
  const isUncommittedScope = input.reviewScope === 'uncommitted';
  const userFocus = (input.customPrompt || '').trim();
  const focusNote = userFocus
    ? `\n## 用户最初指定的审查重点（请一并确认是否满足）\n${userFocus}\n`
    : '';
  const scopeNote = isUncommittedScope
    ? `\n## 审查范围约束（仅当前未提交改动 · 基线 \`${diff.baseHeadOid ? diff.baseHeadOid.slice(0, 8) : 'HEAD'}\`）\n- 请继续严格围绕本次增量改动及其直接修复进行复核；不要对无关历史代码泛化挑刺。\n- 若 Coder 在回复中给出了充分的代码/业务依据说明上一轮某条意见为误判，且无真实回归风险，请认可其说明并直接标记 \`结论标记：PASS\`。\n`
    : '';
  const prevSummarySection = input.previousReviewSummary?.trim()
    ? `\n## 上一轮你的审查意见摘要（供逐项对照）\n${input.previousReviewSummary.trim().slice(0, 4000)}${input.previousReviewSummary.trim().length > 4000 ? '\n...(已截断)' : ''}\n`
    : '';
  const convergenceNote =
    untilPass && round >= 3
      ? `\n> **收敛提示（第 ${round} 轮 · 直至可提交模式）**：请聚焦真正会引发功能错误、回归、空指针、类型漏洞或需求遗漏的阻塞问题；对于纯代码风格偏好、可选重构或 Coder 已给出充分代码依据的合理权衡，请勿反复打回，确认无阻塞问题即标记 \`结论标记：PASS\`。\n`
      : '';
  return `# 交叉代码复核（Cross-Engine Re-Verify · ${isUncommittedScope ? '仅未提交改动 · ' : ''}第 ${round} 轮${isFinalCheck ? ' · 最终复核' : ''}）

Coder (${run.runner.toUpperCase()}) 已根据你上一轮的审查意见完成了回复与修复。请你以**严格只读模式**复核最新的 Git Diff（**严禁修改任何文件**）：
${focusNote}${scopeNote}${convergenceNote}${prevSummarySection}
## Coder 本轮回复说明
${coderReply ? coderReply.slice(0, 12_000) : '（Coder 已完成修改，无额外文本说明）'}

## 最新变更文件清单（共 ${diff.files.length} 个）
${formatFilesSummary(diff)}

## 最新 Git Diff
\`\`\`diff
${formatPatchForPrompt(diff, 45_000)}
\`\`\`

## 复核要求（中文 Markdown）
1. **复核结论**：第一行必须明确写出结论标记：
   - 若上一轮阻塞问题均已妥善解决（或 Coder 的不修改理由充分成立）且未引入新 Bug，写：\`结论标记：PASS\`（✅ 复核通过，可提交）
   - 若仍有未解决的阻塞问题或引入了新漏洞，写：\`结论标记：NEEDS_FIX\`（❌ 仍需继续修复）
2. **逐项核对结果**：简要确认上一轮每条问题是否已解决（✅ / ❌）。
3. **剩余阻塞问题与修复清单**：如仍需修改，只列出真正必须修复的点；若已通过则写「无，可以提交」。
`;
}
