import type { RepoRecord } from '../db/index.js';
import type { YunxiaoWorkitemDetail } from '../yunxiao/types.js';
import type { RunMode, WorkspaceMode } from './types.js';

export interface PromptAttachment {
  name: string;
  localPath: string;
  extractedText: string;
}

export function buildAttachmentsBlock(
  attachments: PromptAttachment[],
  heading = '开发者上传的需求附件文档（最高优先级）'
): string {
  if (attachments.length === 0) return '';
  const MAX_TOTAL = 24_000;
  let remaining = MAX_TOTAL;
  const parts: string[] = [];

  for (const att of attachments) {
    const clean = att.extractedText.trim();
    if (!clean) {
      parts.push(`### 附件：${att.name}\n（未提取到纯文本内容，原始文件路径：\`${att.localPath}\`）`);
      continue;
    }
    if (clean.length <= remaining) {
      parts.push(`### 附件：${att.name}\n（已自动清洗为结构化文本，完整文件位于 \`${att.localPath}\`）\n\n${clean}`);
      remaining -= clean.length;
    } else if (remaining > 1500) {
      const slice = clean.slice(0, remaining);
      parts.push(
        `### 附件：${att.name}（内容较长，此处展示前 ${remaining} 字；完整文档已保存至 \`${att.localPath}\`，请用文件读取工具按需查阅其余部分）\n\n${slice}\n\n... [其余 ${clean.length - remaining} 字见 ${att.localPath}]`
      );
      remaining = 0;
    } else {
      parts.push(
        `### 附件：${att.name}（共 ${clean.length} 字，完整文档已保存至 \`${att.localPath}\`，请使用文件读取工具查阅）`
      );
    }
  }

  return `\n## ${heading}（共 ${attachments.length} 份）\n${parts.join('\n\n')}\n`;
}

export function buildInitialPrompt(params: {
  workitem: YunxiaoWorkitemDetail;
  repo: RepoRecord;
  mode: RunMode;
  workspaceMode?: WorkspaceMode;
  baseBranch?: string;
  userNotes: string;
  imagePaths: string[];
  userImageCount?: number;
  attachments?: PromptAttachment[];
}): string {
  const {
    workitem,
    repo,
    mode,
    workspaceMode = 'worktree',
    baseBranch,
    userNotes,
    imagePaths,
    userImageCount = 0,
    attachments = [],
  } = params;

  const commentsBlock =
    workitem.comments.length > 0
      ? workitem.comments
          .map(
            (c, i) =>
              `${i + 1}. **${c.authorName}** (${c.createdAt ? new Date(c.createdAt).toLocaleString('zh-CN') : ''}):\n${c.content}`
          )
          .join('\n\n')
      : '（无评论）';

  const modeInstructions =
    mode === 'plan'
      ? `## 当前执行模式：只读规划模式（PLAN ONLY）
- **严禁修改任何代码文件或执行写入类命令**。
- 请阅读代码库相关文件，结合需求描述、评论及附带截图，输出一份清晰简洁的技术方案（中文）：
  1. **问题/需求理解与根因定位**（列明关键文件路径与函数/组件）
  2. **具体修改方案**（按文件列出拟改动点）
  3. **风险点与待确认问题**（如果需求存在歧义、字段名/接口不明确或需要人工拍板的地方，请明确列出）
  4. **建议验证步骤**`
      : `## 当前执行模式：编码执行模式（EXECUTE）
${
  workspaceMode === 'direct'
    ? '- 你当前直接运行在开发者的**本地主代码目录及当前分支**上（完整保留了本地 `.env` 等未入 Git 文件），可以直接修改代码并运行检查命令验证；**严禁执行 `git reset --hard`、`git clean -fd` 或覆盖/删除开发者未提交的本地文件**。'
    : '- 你当前运行在隔离的 Git Worktree 分支上，可以直接修改代码并运行检查命令验证。'
}
- 请先定位相关代码，遵循项目现有代码风格和架构约定完成修改；**不要做与任务无关的大范围重构**。
- **不要执行 git push、不要切换分支、不要合并到 develop 或 release 分支**（这些交付动作由工作台人工审阅后触发）。
${repo.check_command ? `- 修改完成后，请尝试运行项目校验命令确认无报错：\`${repo.check_command}\`` : '- 修改完成后，尽量通过项目已有的 lint / typecheck / build / test 命令验证改动。'}
- 最后用中文总结：**根因/实现思路、改动文件清单、验证结果、以及需要人工重点关注的事项**。`;

  const yunxiaoImageCount = Math.max(0, imagePaths.length - userImageCount);
  const imageNote =
    imagePaths.length > 0
      ? `\n## 附带截图（共 ${imagePaths.length} 张${
          userImageCount > 0
            ? `，其中 ${yunxiaoImageCount} 张来自云效原单，${userImageCount} 张由开发者在人工补充说明中额外粘贴`
            : ''
        }）\n已随本次请求附带截图，请结合图片中的界面、报错或标注信息进行分析（开发者人工补充的截图优先级最高）。\n`
      : '';

  const repoRulesBlock = repo.extra_rules.trim()
    ? `\n## 仓库特定规范与约束\n${repo.extra_rules.trim()}\n`
    : '';

  const userNotesBlock = userNotes.trim()
    ? `\n## 开发者人工补充说明（最高优先级）\n${userNotes.trim()}\n`
    : '';

  const attachmentsBlock = buildAttachmentsBlock(attachments);

  return `# 云效研发任务 [${workitem.serialNumber}]

- **标题**：${workitem.subject}
- **类型**：${workitem.workitemTypeName}（${workitem.category}）
- **当前状态**：${workitem.statusName}
- **优先级**：${workitem.priority}${workitem.seriousLevel ? ` | **严重程度**：${workitem.seriousLevel}` : ''}
- **创建人**：${workitem.creatorName} | **负责人**：${workitem.assignedToName}
- **目标仓库**：${repo.name}（基于分支 \`${baseBranch || repo.base_branch}\`）

## 需求 / 缺陷描述
${workitem.descriptionMarkdown || '（正文为空，请重点关注标题、评论、需求附件与附带截图）'}

## 评论区补充信息
${commentsBlock}
${imageNote}${repoRulesBlock}${userNotesBlock}${attachmentsBlock}
${modeInstructions}
`;
}

export interface FollowupContextExtras {
  workspaceMode?: WorkspaceMode;
  updatedUserNotes?: string | null;
  newUserImagesCount?: number;
  steeredFromAbort?: boolean;
  handoff?: {
    workitemSerial: string;
    workitemSubject: string;
    workitemType: string;
    workitemDescription?: string;
    repoExtraRules?: string;
    latestUserNotes?: string;
    previousRunner: string;
    previousSummary?: string;
    changedFilesSummary?: string;
    imageCount?: number;
  };
}

export function buildFollowupPrompt(
  message: string,
  mode: RunMode,
  attachments: PromptAttachment[] = [],
  extras: FollowupContextExtras = {}
): string {
  const sections: string[] = [];
  const {
    workspaceMode = 'worktree',
    updatedUserNotes,
    newUserImagesCount = 0,
    steeredFromAbort = false,
    handoff,
  } = extras;

  if (steeredFromAbort) {
    sections.push(
      '> **人工立即插队纠偏**：开发者刚刚主动打断了上一轮进行中的操作并发送了下方最新指令。请立即按最新要求调整方向；如需确认当前代码改动现状，请先检查工作区实际文件状态后再继续。'
    );
  }

  if (handoff) {
    const handoffLines: string[] = [
      `# 跨引擎会话交接上下文（原引擎 ${handoff.previousRunner} → 当前接力执行）`,
      `- **任务**：[${handoff.workitemSerial}] (${handoff.workitemType || '任务'}) ${handoff.workitemSubject}`,
    ];
    if (handoff.workitemDescription?.trim()) {
      handoffLines.push(
        `\n## 原始需求 / 缺陷描述\n${handoff.workitemDescription.trim().slice(0, 6000)}`
      );
    }
    if (handoff.repoExtraRules?.trim()) {
      handoffLines.push(`\n## 仓库特定规范与约束\n${handoff.repoExtraRules.trim()}`);
    }
    if (handoff.latestUserNotes?.trim()) {
      handoffLines.push(
        `\n## 开发者最新人工补充要求（最高优先级）\n${handoff.latestUserNotes.trim()}`
      );
    }
    if (handoff.previousSummary?.trim()) {
      handoffLines.push(
        `\n## 上一引擎最新进展总结\n${handoff.previousSummary.trim().slice(0, 4000)}`
      );
    }
    if (handoff.changedFilesSummary?.trim()) {
      handoffLines.push(`\n## 当前工作区已改动文件\n${handoff.changedFilesSummary.trim()}`);
    }
    if (handoff.imageCount && handoff.imageCount > 0) {
      handoffLines.push(`\n（本次交接已一并附带 ${handoff.imageCount} 张相关截图供你查阅。）`);
    }
    sections.push(handoffLines.join('\n'));
  } else {
    if (updatedUserNotes !== undefined && updatedUserNotes !== null) {
      if (updatedUserNotes.trim()) {
        sections.push(
          `## 开发者更新了「人工补充要求 / 额外上下文」（最高优先级，请务必以最新内容为准）\n${updatedUserNotes.trim()}`
        );
      } else {
        sections.push(
          `## 开发者已清空原「人工补充要求」（如之前有旧补充约束且与当前指令冲突，请以本次追问为准）`
        );
      }
    }
    if (newUserImagesCount > 0) {
      sections.push(
        `（开发者在「需求与补充」中新增了 ${newUserImagesCount} 张补充截图，已随本次请求一并附带，请结合查看。）`
      );
    }
  }

  const attBlock = buildAttachmentsBlock(
    attachments,
    handoff ? '开发者上传的需求附件文档（最高优先级）' : '开发者新增上传的需求附件文档（最高优先级）'
  );
  if (attBlock.trim()) {
    sections.push(attBlock.trim());
  }

  sections.push(handoff ? `## 本轮开发者最新指令\n${message.trim()}` : message.trim());

  const modeReminder =
    mode === 'execute'
      ? workspaceMode === 'direct'
        ? '（提醒：当前直接运行在本地主代码目录及当前分支，请直接落实代码修改并做必要校验；严禁执行 `git reset --hard`、`git clean -fd`、git push 或切换/合并主分支，不要删除未入 Git 的 `.env` 等本地文件；完成后简明总结改动与验证结果。）'
        : '（提醒：当前在隔离 Worktree 中，请直接落实代码修改并做必要校验，不要执行 git push 或切换/合并主分支；完成后简明总结改动与验证结果。）'
      : '（提醒：当前仍为只读规划模式，请不要修改代码文件，仅更新分析或方案。）';

  sections.push(modeReminder);
  return sections.join('\n\n');
}
