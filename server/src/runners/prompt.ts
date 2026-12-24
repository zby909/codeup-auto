import type { RepoRecord, TestEnvProfileRecord } from '../db/index.js';
import { parseStorageEntries, sanitizeUrlForDisplay } from '../testing/service.js';
import type { YunxiaoWorkitemDetail } from '../yunxiao/types.js';
import type { RunMode, WorkspaceAccess, WorkspaceMode, WorkspaceRole } from './types.js';

export interface PromptWorkspaceInfo {
  role: WorkspaceRole;
  repoName: string;
  path: string;
  isGit: boolean;
  access: WorkspaceAccess;
  workspaceMode: WorkspaceMode;
  branchName?: string;
  baseBranch?: string;
  extraRules?: string;
  checkCommand?: string;
}

/**
 * Concise, purely factual workspace manifest for multi-workspace runs (minimal built-in prompt interference).
 */
export function buildWorkspacesFactBlock(workspaces?: PromptWorkspaceInfo[]): string {
  if (!workspaces || workspaces.length <= 1) return '';
  const lines: string[] = [];
  for (const ws of workspaces) {
    const kindLabel = !ws.isGit
      ? 'non-git'
      : ws.workspaceMode === 'direct'
        ? 'git direct'
        : 'git worktree';
    lines.push(`- ${ws.role} | ${ws.repoName} | ${ws.access} | ${kindLabel}`);
    if (ws.path) lines.push(`  path: ${ws.path}`);
    if (ws.isGit && (ws.branchName || ws.baseBranch)) {
      const branchParts: string[] = [];
      if (ws.branchName) branchParts.push(`branch: ${ws.branchName}`);
      if (ws.baseBranch && ws.access === 'write') branchParts.push(`base: ${ws.baseBranch}`);
      lines.push(`  ${branchParts.join(' | ')}`);
    }
    if (ws.checkCommand?.trim() && ws.access === 'write') {
      lines.push(`  check: \`${ws.checkCommand.trim()}\``);
    }
  }
  return `\n## 工作区\n${lines.join('\n')}\n`;
}

export function buildMultiRepoRulesBlock(workspaces?: PromptWorkspaceInfo[]): string {
  if (!workspaces || workspaces.length <= 1) return '';
  const parts: string[] = [];
  for (const ws of workspaces) {
    const rules = (ws.extraRules || '').trim();
    if (!rules) continue;
    parts.push(`### [${ws.repoName}]\n${rules}`);
  }
  if (parts.length === 0) return '';
  return `\n## 仓库规范\n${parts.join('\n\n')}\n`;
}

export function buildTestEnvBlock(
  env: TestEnvProfileRecord | null | undefined,
  opts?: { includeSecrets?: boolean }
): string {
  if (!env) return '';
  const includeSecrets = opts?.includeSecrets !== false;
  const lines: string[] = [`- **环境名称**：${env.name}`];
  if (env.base_url.trim()) {
    // Always sanitize legacy DB URLs so embedded userinfo / sensitive query/fragment tokens never enter prompts
    const displayUrl = sanitizeUrlForDisplay(env.base_url);
    lines.push(`- **测试入口地址**：${displayUrl}`);
  }
  if (env.browser_mode === 'fresh_headed') {
    lines.push(
      '- **浏览器模式**：新开独立空白浏览器（**非无头 / 可见窗口**）。请为本任务单独启动隔离的新浏览器实例/上下文，**不要复用本机共享调试端口（如 9222）**，确保与并行执行的其他测试互不抢页面、不串账号。'
    );
  } else if (env.browser_mode === 'fresh_headless') {
    lines.push(
      '- **浏览器模式**：新开独立无头浏览器（**Headless / 后台静默**）。请为本任务单独启动隔离的无头浏览器实例，**不要复用本机共享调试端口**，确保多任务并行互不干扰。'
    );
  } else {
    const port = Number(env.cdp_port) || 9222;
    lines.push(
      `- **浏览器模式**：复用本机调试浏览器（**CDP 端口 \`127.0.0.1:${port}\`**）。请优先连接该调试端口，直接复用浏览器内已有登录态与环境，或点击登录即可，一般无需新开空白浏览器或让用户手动重新登录。`
    );
  }

  if (env.auth_type === 'storage') {
    const entries = parseStorageEntries(env.storage_entries).filter((e) => e.key && e.value !== '');
    if (entries.length > 0) {
      if (!includeSecrets) {
        lines.push(
          `- **登录态配置**：已配置 ${entries.length} 项存储登录态（Key：${entries.map((e) => `\`${e.storage}.${e.key}\``).join('、')}；只读分析阶段不下发密钥，进入实测执行后自动提供）。`
        );
      } else {
        lines.push(
          '- **自动注入登录态**（先打开入口同源地址 → 写入下方存储键值 → 刷新或跳转目标页面进入登录态）：'
        );
        for (const e of entries) {
          const safeVal = e.value.includes('`') ? JSON.stringify(e.value) : `\`${e.value}\``;
          lines.push(`  - \`${e.storage}\` | Key: \`${e.key}\` | Value: ${safeVal}`);
        }
        lines.push('- **安全约束**：严禁将上述 Token/存储值明文输出到最终回复、缺陷草稿或截图中。');
      }
    }
  } else if (env.auth_type === 'credentials') {
    if (!includeSecrets) {
      const safeLoginUrl = env.login_url.trim() ? sanitizeUrlForDisplay(env.login_url) : '';
      lines.push(
        `- **登录方式**：账号密码登录${safeLoginUrl ? `（登录页：${safeLoginUrl}）` : ''}（只读分析阶段不下发账号密码，进入实测执行后自动提供）。`
      );
    } else {
      const credParts: string[] = [];
      if (env.login_url.trim()) credParts.push(`登录页：${sanitizeUrlForDisplay(env.login_url)}`);
      if (env.username.trim()) credParts.push(`账号：\`${env.username.trim()}\``);
      if (env.password) {
        const safePwd = env.password.includes('`') ? JSON.stringify(env.password) : `\`${env.password}\``;
        credParts.push(`密码：${safePwd}`);
      }
      if (credParts.length > 0) {
        lines.push(`- **账号密码登录**：${credParts.join(' | ')}`);
        lines.push('- **安全约束**：严禁将上述密码明文输出到最终回复、缺陷草稿或截图中。');
      }
    }
  }

  if (env.extra_notes.trim()) {
    lines.push(`- **环境补充说明**：\n${env.extra_notes.trim()}`);
  }

  return `\n## 测试环境与浏览器执行配置（高优先级）\n${lines.join('\n')}\n`;
}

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
  repo: RepoRecord | null;
  workspaces?: PromptWorkspaceInfo[];
  testEnv?: TestEnvProfileRecord | null;
  mode: RunMode;
  workspaceMode?: WorkspaceMode;
  isNonGit?: boolean;
  baseBranch?: string;
  userNotes: string;
  imagePaths: string[];
  userImageCount?: number;
  attachments?: PromptAttachment[];
  screenshotsDir?: string;
}): string {
  const {
    workitem,
    repo,
    workspaces = [],
    testEnv = null,
    mode,
    workspaceMode = 'worktree',
    isNonGit = !repo || repo.is_git === false,
    baseBranch,
    userNotes,
    imagePaths,
    userImageCount = 0,
    attachments = [],
    screenshotsDir = '',
  } = params;
  const displayScreenshotsDir = screenshotsDir.trim().replace(/\\/g, '/');

  const isMultiWs = workspaces.length > 1;
  const hasAnyDirectWritable = isMultiWs
    ? workspaces.some((w) => w.access === 'write' && w.isGit && w.workspaceMode === 'direct')
    : !isNonGit && workspaceMode === 'direct';
  const hasAnyNonGitWritable = isMultiWs
    ? workspaces.some((w) => w.access === 'write' && !w.isGit)
    : isNonGit;
  const hasAnyGitWritable = isMultiWs
    ? workspaces.some((w) => w.access === 'write' && w.isGit)
    : !isNonGit;
  const hasAnyReadonlyLinked = isMultiWs && workspaces.some((w) => w.access === 'readonly');

  const isScratchSandbox = !repo && !isMultiWs;
  const testEnvBlock = buildTestEnvBlock(testEnv, { includeSecrets: mode !== 'plan' });

  const yunxiaoImageCount = Math.max(0, imagePaths.length - userImageCount);
  const imageNote =
    imagePaths.length > 0
      ? `\n## 附带截图（共 ${imagePaths.length} 张${
          userImageCount > 0
            ? `，其中 ${yunxiaoImageCount} 张来自云效，${userImageCount} 张由人工补充`
            : ''
        }）\n已随本次请求附带截图，请结合图片信息进行分析。\n`
      : '';

  const workspacesFactBlock = buildWorkspacesFactBlock(workspaces);
  const repoRulesBlock = isMultiWs
    ? buildMultiRepoRulesBlock(workspaces)
    : repo?.extra_rules.trim()
      ? `\n## 仓库规范\n${repo.extra_rules.trim()}\n`
      : '';

  const userNotesBlock = userNotes.trim()
    ? `\n## 人工补充说明\n${userNotes.trim()}\n`
    : '';

  const attachmentsBlock = buildAttachmentsBlock(
    attachments,
    workitem.isTestcase ? '测试补充附件文档（最高优先级）' : '开发者上传的需求附件文档（最高优先级）'
  );

  if (workitem.isTestcase) {
    const labelsText = (workitem.testcaseLabels || []).map((l) => l.name).join('、');
    const tcModeInstructions =
      mode === 'plan'
        ? `## 当前执行模式：只读用例分析（PLAN）
请保持只读（不要修改任何文件或执行写入类命令），分析该测试用例的前置条件、操作步骤、预期结果与关键检查点，并指出实测前需要准备的数据、环境或潜在边界风险。`
        : `## 当前执行模式：AI 用例实测（EXECUTE）
- 请按「前置条件 → 测试步骤 → 预期结果」逐步执行实际验证（严格按上方测试环境配置启动/复用浏览器，或结合 Apifox CLI 等工具进行真实操作与校验）。${
            displayScreenshotsDir
              ? `\n- 关键截图与导出文件请保存至 \`${displayScreenshotsDir}\`，回复中附 \`screenshots/文件名\` 或完整路径链接。`
              : ''
          }
- 除非人工明确要求，否则不要修改业务源码或执行任何 Git 提交/推送。
- 完成后用中文输出清晰结论（**通过 / 失败 / 阻塞**）、逐步核对结果与证据；若失败，附简明复现路径与实际现象。
- 回复最后一行请单独输出标准结论标记之一（便于工作台自动标注通过/失败状态）：\`[VERDICT: PASS]\`、\`[VERDICT: FAIL]\` 或 \`[VERDICT: BLOCKED]\`。`;

    const workspaceLine = isMultiWs
      ? `共 ${workspaces.length} 个目录（详见下方「工作区」）`
      : repo
        ? isNonGit
          ? `${repo.name}（普通本地目录，非 Git 仓库）`
          : `${repo.name}（代码仓库${baseBranch || repo.base_branch ? `，基于分支 \`${baseBranch || repo.base_branch}\`` : ''}）`
        : '独立测试工作区（未绑定代码仓库）';

    return `# 云效测试用例 [${workitem.serialNumber}]

- **用例标题**：${workitem.subject}
- **用例类型**：${workitem.testcaseType || workitem.workitemTypeName} | **优先级**：${workitem.priority}${labelsText ? ` | **标签**：${labelsText}` : ''}
- **所属目录**：${workitem.testRepoName ? `${workitem.testRepoName} / ` : ''}${workitem.directoryName || '全部用例'} | **负责人**：${workitem.assignedToName}
- **执行工作区**：${workspaceLine}
${workspacesFactBlock}
## 用例内容
${workitem.descriptionMarkdown || '（用例正文为空，请重点结合标题与人工补充说明执行验证）'}
${imageNote}${testEnvBlock}${repoRulesBlock}${userNotesBlock}${attachmentsBlock}
${tcModeInstructions}
`;
  }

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
      ? isScratchSandbox
        ? `## 当前执行模式：独立测试沙盒 · 只读分析（PLAN）
请保持只读（不执行写入类命令），围绕当前需求/缺陷正文、评论与附件，输出清晰的测试分析、用例设计清单、边界条件或排查思路。`
        : `## 当前执行模式：只读规划（PLAN）
请保持只读（不要修改代码文件或执行写入类命令），阅读相关代码并结合上下文，用中文输出清晰、有针对性的技术分析与修改方案。`
      : isScratchSandbox
        ? `## 当前执行模式：独立测试沙盒 · 实测与验证（EXECUTE）
- 当前运行在免绑代码仓库的独立测试沙盒目录中，无需也不能执行 Git 分支/提交操作。
- 请结合上方需求/缺陷与测试环境配置，执行浏览器实测验收、缺陷复现、接口校验或生成测试文档/用例产物。${
            displayScreenshotsDir
              ? `\n- 关键截图与导出文件请保存至 \`${displayScreenshotsDir}\`，回复中附 \`screenshots/文件名\` 或完整路径链接。`
              : ''
          }
- 完成后用中文输出清晰结论与核对证据；若为实测验收任务，回复最后一行请单独输出标准结论标记之一：\`[VERDICT: PASS]\`、\`[VERDICT: FAIL]\` 或 \`[VERDICT: BLOCKED]\`。`
        : !hasAnyGitWritable
          ? `## 当前执行模式：目录执行（EXECUTE）
- 当前工作目录为普通本地目录（非 Git 仓库），可直接读写目录内文件，无需执行 Git 分支/提交操作。${hasAnyReadonlyLinked ? '\n- 标注为 `readonly` 的参考目录请保持只读，不要修改。' : ''}${displayScreenshotsDir ? `\n- 截图与验收产物请保存至：\`${displayScreenshotsDir}\`（回复中附 \`screenshots/文件名\` 或完整路径链接）。` : ''}
${!isMultiWs && repo?.check_command ? `- 完成后可运行校验命令：\`${repo.check_command}\`` : ''}
- 完成后用中文简明总结改动与验证情况。`
          : `## 当前执行模式：编码执行（EXECUTE）
${
  hasAnyDirectWritable
    ? '- 包含本地主目录直连工作区，请勿执行 `git reset --hard`、`git clean -fd` 或删除未入 Git 的 `.env` 等本地文件。'
    : hasAnyNonGitWritable
      ? '- 包含混合工作区（详见上方「工作区」清单），请按各目录类型直接修改对应文件并验证。'
      : '- 运行在隔离的 Git Worktree 分支上，可直接修改代码并运行验证。'
}${hasAnyReadonlyLinked ? '\n- 标注为 `readonly` 的参考目录仅作只读参考，请勿修改。' : ''}${displayScreenshotsDir ? `\n- 截图与验收产物请保存至：\`${displayScreenshotsDir}\`（回复中附 \`screenshots/文件名\` 或完整路径链接）。` : ''}
- 请勿执行 \`git push\` 或切换/合并主分支（交付由人工审阅后触发）。
${!isMultiWs && repo?.check_command ? `- 完成后可运行校验命令：\`${repo.check_command}\`` : ''}
- 完成后用中文简明总结改动与验证情况。`;

  const nonImageYunxiaoAttachments = (workitem.attachments || []).filter((att) => {
    const ext = (att.suffix || att.name.split('.').pop() || '').replace(/^\./, '').toLowerCase();
    return !['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext);
  });
  const yunxiaoAttachmentsNote =
    nonImageYunxiaoAttachments.length > 0
      ? `\n## 云效原单非图片附件（如视频/压缩包等，AI 无法直接播放，请结合开发者补充说明与截图判断）\n${nonImageYunxiaoAttachments
          .map((att) => {
            const sizeText =
              typeof att.size === 'number' && att.size > 0
                ? ` (${att.size >= 1024 * 1024 ? `${(att.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(att.size / 1024))} KB`})`
                : '';
            return `- ${att.name}${sizeText}`;
          })
          .join('\n')}\n`
      : '';

  const targetRepoText = isMultiWs
    ? `共 ${workspaces.length} 个目录（详见下方「工作区」）`
    : repo
      ? isNonGit
        ? `${repo.name}（普通本地目录，非 Git 仓库）`
        : `${repo.name}（基于分支 \`${baseBranch || repo.base_branch}\`）`
      : '独立测试沙盒（免绑代码仓库）';

  return `# 云效研发任务 [${workitem.serialNumber}]

- **标题**：${workitem.subject}
- **类型**：${workitem.workitemTypeName}（${workitem.category}）
- **当前状态**：${workitem.statusName}
- **优先级**：${workitem.priority}${workitem.seriousLevel ? ` | **严重程度**：${workitem.seriousLevel}` : ''}
- **创建人**：${workitem.creatorName} | **负责人**：${workitem.assignedToName}
- **目标项目**：${targetRepoText}
${workspacesFactBlock}
## 需求 / 缺陷描述
${workitem.descriptionMarkdown || '（正文为空，请重点关注标题、评论、需求附件与附带截图）'}

## 评论区补充信息
${commentsBlock}
${yunxiaoAttachmentsNote}${imageNote}${testEnvBlock}${repoRulesBlock}${userNotesBlock}${attachmentsBlock}
${modeInstructions}
`;
}

export interface YunxiaoDeltaPromptExtras {
  subjectChanged?: boolean;
  latestSubject?: string;
  descriptionChanged?: boolean;
  latestDescriptionMarkdown?: string;
  newComments?: Array<{ authorName: string; createdAt?: number; content: string }>;
  newNonImageAttachments?: Array<{ name: string; size?: number }>;
  newImagesCount?: number;
}

export interface FollowupContextExtras {
  workspaceMode?: WorkspaceMode;
  isNonGit?: boolean;
  isTestcase?: boolean;
  updatedUserNotes?: string | null;
  newUserImagesCount?: number;
  steeredFromAbort?: boolean;
  isScratchSandbox?: boolean;
  screenshotsDir?: string;
  updatedTestEnv?: TestEnvProfileRecord | null;
  yunxiaoDelta?: YunxiaoDeltaPromptExtras | null;
  handoff?: {
    isEngineSwitch?: boolean;
    workitemSerial: string;
    workitemSubject: string;
    workitemType: string;
    workitemDescription?: string;
    workitemComments?: Array<{ authorName: string; createdAt?: number; content: string }>;
    workitemNonImageAttachments?: Array<{ name: string; size?: number }>;
    workspaces?: PromptWorkspaceInfo[];
    repoExtraRules?: string;
    testEnv?: TestEnvProfileRecord | null;
    latestUserNotes?: string;
    previousRunner: string;
    previousUserInstructions?: string[];
    previousSummary?: string;
    previousSummaryFilePath?: string;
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
    isNonGit = false,
    isTestcase = false,
    isScratchSandbox = false,
    screenshotsDir = '',
    updatedUserNotes,
    updatedTestEnv,
    newUserImagesCount = 0,
    steeredFromAbort = false,
    yunxiaoDelta,
    handoff,
  } = extras;

  const formatAttachmentLine = (att: { name: string; size?: number }) => {
    const sizeText =
      typeof att.size === 'number' && att.size > 0
        ? ` (${att.size >= 1024 * 1024 ? `${(att.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(att.size / 1024))} KB`})`
        : '';
    return `- ${att.name}${sizeText}`;
  };

  if (steeredFromAbort) {
    sections.push(
      '> 开发者刚刚中止了上一轮操作并发送了下方新指令，请按最新要求继续（必要时先确认当前工作区文件状态）。'
    );
  }

  if (handoff) {
    const isSwitch = handoff.isEngineSwitch !== false;
    const handoffLines: string[] = [
      isSwitch
        ? `# 跨引擎会话交接上下文（原引擎 ${handoff.previousRunner} → 当前接力执行）`
        : `# 历史会话上下文接力（基于原 ${handoff.previousRunner} 会话接续执行）`,
      `- **任务**：[${handoff.workitemSerial}] (${handoff.workitemType || '任务'}) ${handoff.workitemSubject}`,
    ];
    if (handoff.workitemDescription?.trim()) {
      const desc = handoff.workitemDescription.trim();
      handoffLines.push(
        `\n## 原始需求 / 缺陷描述\n${desc.slice(0, 6000)}${desc.length > 6000 ? '\n...(其余内容已截断)' : ''}`
      );
    }
    if (handoff.workitemComments && handoff.workitemComments.length > 0) {
      const commentLines = handoff.workitemComments.slice(-10).map((c) => {
        const ts = c.createdAt ? new Date(c.createdAt).toLocaleString('zh-CN') : '';
        return `- **${c.authorName || '未知'}**${ts ? ` (${ts})` : ''}: ${(c.content || '').trim()}`;
      });
      handoffLines.push(`\n## 云效最新评论\n${commentLines.join('\n')}`);
    }
    if (handoff.workitemNonImageAttachments && handoff.workitemNonImageAttachments.length > 0) {
      handoffLines.push(
        `\n## 云效原单非图片附件\n${handoff.workitemNonImageAttachments.map(formatAttachmentLine).join('\n')}`
      );
    }
    if (handoff.testEnv) {
      const envBlock = buildTestEnvBlock(handoff.testEnv, { includeSecrets: mode !== 'plan' }).trim();
      if (envBlock) handoffLines.push(`\n${envBlock}`);
    }
    if (handoff.workspaces && handoff.workspaces.length > 1) {
      const wsFact = buildWorkspacesFactBlock(handoff.workspaces).trim();
      if (wsFact) handoffLines.push(`\n${wsFact}`);
      const multiRules = buildMultiRepoRulesBlock(handoff.workspaces).trim();
      if (multiRules) handoffLines.push(`\n${multiRules}`);
    } else if (handoff.repoExtraRules?.trim()) {
      handoffLines.push(`\n## 仓库规范\n${handoff.repoExtraRules.trim()}`);
    }
    if (handoff.latestUserNotes?.trim()) {
      handoffLines.push(
        `\n## 开发者最新人工补充要求（最高优先级）\n${handoff.latestUserNotes.trim()}`
      );
    }
    if (handoff.previousUserInstructions && handoff.previousUserInstructions.length > 0) {
      const instrLines = handoff.previousUserInstructions.map((txt, idx) => `${idx + 1}. ${txt}`);
      handoffLines.push(`\n## 历史对话中开发者的关键追问与要求\n${instrLines.join('\n')}`);
    }
    if (handoff.previousSummary?.trim()) {
      const prevFull = handoff.previousSummary.trim();
      const HANDOFF_SUMMARY_LIMIT = 12_000;
      const truncatedNote =
        prevFull.length > HANDOFF_SUMMARY_LIMIT
          ? `\n\n...（以上内容超出 ${HANDOFF_SUMMARY_LIMIT.toLocaleString()} 字已截断，原文共 ${prevFull.length.toLocaleString()} 字${
              handoff.previousSummaryFilePath
                ? `，完整内容已保存至 \`${handoff.previousSummaryFilePath}\`，请按需读取后半段完整方案`
                : ''
            }）`
          : '';
      handoffLines.push(
        `\n## ${isSwitch ? '上一引擎最新进展总结' : '上一轮最新进展总结'}\n> ${
          isSwitch
            ? '以下为上一引擎的阶段分析，仅供参考；请结合代码现状与实际运行现象独立判断，不必被前任假设局限。'
            : '以下为前序阶段分析，仅供参考；请结合当前代码现状与实际运行现象独立判断。'
        }\n\n${prevFull.slice(0, HANDOFF_SUMMARY_LIMIT)}${truncatedNote}`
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
    if (yunxiaoDelta) {
      const yxParts: string[] = [];
      if (yunxiaoDelta.subjectChanged && yunxiaoDelta.latestSubject?.trim()) {
        yxParts.push(`- **原单标题已更新**：${yunxiaoDelta.latestSubject.trim()}`);
      }
      if (yunxiaoDelta.descriptionChanged) {
        const descText = (yunxiaoDelta.latestDescriptionMarkdown || '').trim();
        yxParts.push(
          descText
            ? `### 最新「需求 / 缺陷描述」\n${descText.slice(0, 8000)}${descText.length > 8000 ? '\n...(其余内容已截断)' : ''}`
            : '### 最新「需求 / 缺陷描述」\n（原单描述正文已被清空）'
        );
      }
      if (yunxiaoDelta.newComments && yunxiaoDelta.newComments.length > 0) {
        const lines = yunxiaoDelta.newComments.slice(-10).map((c) => {
          const ts = c.createdAt ? new Date(c.createdAt).toLocaleString('zh-CN') : '';
          return `- **${c.authorName || '未知'}**${ts ? ` (${ts})` : ''}: ${(c.content || '').trim()}`;
        });
        yxParts.push(`### 新增 / 更新的云效评论\n${lines.join('\n')}`);
      }
      if (yunxiaoDelta.newNonImageAttachments && yunxiaoDelta.newNonImageAttachments.length > 0) {
        yxParts.push(
          `### 新增云效原单非图片附件\n${yunxiaoDelta.newNonImageAttachments.map(formatAttachmentLine).join('\n')}`
        );
      }
      if (yunxiaoDelta.newImagesCount && yunxiaoDelta.newImagesCount > 0) {
        yxParts.push(
          `（工作台已自动从云效拉取并下载新增的 ${yunxiaoDelta.newImagesCount} 张原单/评论截图，已随本轮追问一并附带，请结合查看。）`
        );
      }
      if (yxParts.length > 0) {
        sections.push(
          `## 云效原单最新变动（工作台已自动从云效拉取同步，请务必以最新需求为准）\n\n${yxParts.join('\n\n')}`
        );
      }
    }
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
    if (updatedTestEnv && mode === 'execute') {
      const updatedEnvBlock = buildTestEnvBlock(updatedTestEnv, { includeSecrets: true }).trim();
      if (updatedEnvBlock) {
        sections.push(
          `## 测试环境 / 登录态配置已更新（请使用下方最新 Token 与配置）\n${updatedEnvBlock}`
        );
      }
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

  const displayScreenshotsDir = screenshotsDir.trim().replace(/\\/g, '/');
  const screenshotsHint = displayScreenshotsDir
    ? `截图与验收产物请保存至 \`${displayScreenshotsDir}\`（回复中附 \`screenshots/文件名\` 或完整路径链接）。`
    : '';
  const modeReminder =
    mode === 'execute'
      ? isTestcase || isScratchSandbox
        ? `（安全边界：当前为独立实测/验证会话，除非人工明确要求，否则不要修改业务源码或执行任何 Git 提交/推送；${screenshotsHint}若本轮完成了完整实测，回复最后一行请单独输出标准结论标记之一：\`[VERDICT: PASS]\`、\`[VERDICT: FAIL]\` 或 \`[VERDICT: BLOCKED]\`。）`
        : isNonGit
          ? `（当前工作目录为普通本地目录，非 Git 仓库，无需执行任何 Git 分支/提交操作。${screenshotsHint}）`
          : workspaceMode === 'direct'
            ? `（安全边界：当前直接在主代码目录执行，请勿执行 \`git reset --hard\`、\`git clean -fd\`、\`git push\` 或切换/合并主分支，也不要删除本地未跟踪文件。${screenshotsHint}）`
            : `（安全边界：请勿执行 \`git push\` 或切换/合并主分支。${screenshotsHint}）`
      : '（当前为只读规划模式，请勿修改代码文件。）';

  sections.push(modeReminder);
  return sections.join('\n\n');
}
