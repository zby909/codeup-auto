import crypto from 'node:crypto';
import fs from 'node:fs';
import { isProtectedBranch } from '../config.js';
import {
  createRunRecord,
  getRepoById,
  getRunById,
  getSettings,
  getWorkitemPrefs,
  listRunEvents,
  saveSettings,
  upsertWorkitemPrefs,
  type RunRecord,
} from '../db/index.js';
import {
  createTaskWorktree,
  getWorktreeDiff,
  inspectGitRepo,
  prepareDirectWorkspace,
} from '../git/service.js';
import { isUpdateInProgress } from '../updater/service.js';
import { getWorkitemDetail, saveWorkitemImagesForRun } from '../yunxiao/client.js';
import {
  buildExtraEnv,
  cleanupRunDiskAssets,
  computeWorkitemContextDelta,
  copyUserAttachmentsForRun,
  copyUserImagesForRun,
  launchRunnerProcess,
  resolveModelAndProvider,
  resolveValidUploadImageFilenames,
} from './context-sync.js';
import {
  getResumableCrossCheckpoint,
  resumeCrossReviewLoopSession,
  startCrossReviewLoopSession,
} from './cross-review.js';
import {
  getPreferredPiDefaultModel,
  getRunnerModelsCatalog,
  resolveEffectiveEffort,
} from './models.js';
import { buildFollowupPrompt, buildInitialPrompt } from './prompt.js';
import {
  clearRunQueue,
  enqueueQueuedFollowup,
  getRunQueue,
  hasQueuedFollowups,
  popQueuedFollowup,
  prependQueuedFollowup,
  removeQueuedFollowup,
  type QueuedFollowupItem,
} from './queue-store.js';
import {
  activeHandles,
  createPendingHandle,
  getActiveRunIds,
  hasActiveDirectRunOnRepo,
  hasActiveRunForRepo,
  isRunActive,
  pendingDirectRepos,
  sleepMs,
  steeredAbortHandles,
  steeringRuns,
  type PendingRunGuard,
} from './runtime-state.js';
import {
  broadcastToRun,
  recordAndEmit,
  subscribeGlobalStream,
  subscribeRunStream,
  updateAndBroadcastRun,
} from './stream-hub.js';
import type { PermissionMode, RunMode, RunnerType, WorkspaceMode } from './types.js';

export type { QueuedFollowupItem };
export {
  cleanupRunDiskAssets,
  clearRunQueue,
  getActiveRunIds,
  getResumableCrossCheckpoint,
  getRunQueue,
  hasActiveDirectRunOnRepo,
  hasActiveRunForRepo,
  isRunActive,
  recordAndEmit,
  removeQueuedFollowup,
  subscribeGlobalStream,
  subscribeRunStream,
  updateAndBroadcastRun,
};

export interface ContinueTaskInput {
  runId: string;
  message: string;
  mode?: RunMode;
  runner?: RunnerType;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  userImageFiles?: string[];
  userAttachmentFiles?: string[];
  steeredFromAbort?: boolean;
  fromQueue?: boolean;
}

async function drainNextQueuedFollowup(runId: string): Promise<void> {
  if (activeHandles.has(runId) || steeringRuns.has(runId)) return;
  const next = popQueuedFollowup(runId);
  if (!next) return;

  try {
    await continueTaskRun({
      runId,
      message: next.message,
      mode: next.mode,
      runner: next.runner,
      model: next.model,
      effort: next.effort,
      permissionMode: next.permissionMode,
      userImageFiles: next.userImageFiles,
      userAttachmentFiles: next.userAttachmentFiles,
      fromQueue: true,
    });
  } catch (err: unknown) {
    // Re-insert at front in SQLite so user never loses their queued prompt
    prependQueuedFollowup(runId, next);
    const msg = err instanceof Error ? err.message : String(err);
    recordAndEmit(runId, {
      kind: 'error',
      title: '排队追问自动执行失败（已放回队列）',
      content: msg,
    });
  }
}

export async function startNewTaskRun(input: {
  workitemId: string;
  repoId: string;
  runner: RunnerType;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  workspaceMode?: WorkspaceMode;
  mode: RunMode;
  baseBranch?: string;
  userNotes?: string;
  userImageFiles?: string[];
  userAttachmentFiles?: string[];
}): Promise<RunRecord> {
  if (isUpdateInProgress()) {
    throw Object.assign(
      new Error('工作台正在执行自动更新，请等待更新完成后再启动新任务'),
      { status: 409 }
    );
  }
  const repo = getRepoById(input.repoId);
  if (!repo) {
    throw new Error('所选本地代码仓库不存在，请先在设置中配置仓库');
  }

  const workspaceMode: WorkspaceMode = input.workspaceMode === 'direct' ? 'direct' : 'worktree';

  let acquiredDirectLock = false;
  let initialRun!: RunRecord;
  let workitem!: Awaited<ReturnType<typeof getWorkitemDetail>>;
  let runId = '';
  let model = '';
  let provider: string | undefined;
  let effort = '';
  let permissionMode: PermissionMode = 'workspace';
  let pending!: PendingRunGuard;

  try {
    if (workspaceMode === 'direct') {
      const busyDirect = hasActiveDirectRunOnRepo(repo.id);
      if (busyDirect) {
        throw new Error(
          `仓库 "${repo.name}" 当前已有主目录直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其完成/中止，或切换为「隔离 Worktree」并行执行。`
        );
      }
      // Synchronously reserve direct-repo lock before async workspace/HTTP awaits to prevent TOCTOU concurrency
      pendingDirectRepos.set(repo.id, input.workitemId || '初始化中');
      acquiredDirectLock = true;
      // Fail fast if user is on a protected branch and requested execute mode
      await prepareDirectWorkspace(repo, input.mode, input.baseBranch);
    }

    workitem = await getWorkitemDetail(input.workitemId);
    if (acquiredDirectLock) {
      pendingDirectRepos.set(repo.id, workitem.serialNumber || workitem.id);
    }
    runId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const resolvedModel = resolveModelAndProvider(input.runner, input.model);
    model = resolvedModel.model;
    provider = resolvedModel.provider;
    effort = (input.effort || '').trim();
    const settings = getSettings();
    permissionMode = input.permissionMode || settings.default_permission_mode || 'workspace';
    const baseBranch = (input.baseBranch || repo.base_branch || 'develop').trim();
    const now = Date.now();

    upsertWorkitemPrefs(workitem.id, {
      repo_id: repo.id,
      base_branch: baseBranch,
      workspace_mode: workspaceMode,
      runner: input.runner,
      model,
      effort,
      permission_mode: permissionMode,
      user_notes: input.userNotes ?? '',
    });
    saveSettings({
      last_used_repo_id: repo.id,
      last_used_runner: input.runner,
      last_used_model: model,
      last_used_effort: effort,
      last_used_permission_mode: permissionMode,
    });

    initialRun = createRunRecord({
      id: runId,
      workitem_id: workitem.id,
      workitem_serial: workitem.serialNumber,
      workitem_subject: workitem.subject,
      workitem_type: workitem.workitemTypeName,
      repo_id: repo.id,
      runner: input.runner,
      model,
      effort,
      actual_model: model,
      actual_effort: effort,
      last_usage: '{}',
      permission_mode: permissionMode,
      workspace_mode: workspaceMode,
      mode: input.mode,
      status: 'running',
      branch_name: '',
      base_branch: baseBranch,
      worktree_path: '',
      session_id: '',
      user_notes: input.userNotes || '',
      synced_user_notes: input.userNotes || '',
      synced_user_images: JSON.stringify(input.userImageFiles || []),
      synced_user_attachments: JSON.stringify(input.userAttachmentFiles || []),
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: now,
      updated_at: now,
    });

    pending = createPendingHandle(runId);
  } finally {
    if (acquiredDirectLock) {
      pendingDirectRepos.delete(repo.id);
    }
  }

  void (async () => {
    try {
      let targetDir = '';
      if (workspaceMode === 'direct') {
        const direct = await prepareDirectWorkspace(repo, input.mode, initialRun.base_branch);
        if (pending.isAborted()) {
          pending.finish({ exitCode: 130, summary: '', error: '已手动中止执行' });
          if (!steeredAbortHandles.has(pending.handle)) {
            recordAndEmit(runId, { kind: 'done', title: '已中止', content: '任务初始化期间已中止' });
            updateAndBroadcastRun(runId, { status: 'aborted', error_message: '已手动中止执行' });
          }
          return;
        }
        targetDir = direct.worktreePath;
        updateAndBroadcastRun(runId, {
          branch_name: direct.branchName,
          base_branch: direct.baseBranch,
          worktree_path: direct.worktreePath,
        });
        recordAndEmit(runId, {
          kind: 'system',
          title: '主目录当前分支直连已就绪',
          content: `仓库: ${repo.name} (${direct.worktreePath})\n当前分支: ${direct.branchName}${direct.isDirty ? '（注意：工作区已有未提交改动）' : ''}\n模式: 直接在本地主目录运行，保留所有未入 Git 的 .env 与本地忽略文件（删除/清理记录绝不会删除此目录）。`,
        });
      } else {
        recordAndEmit(runId, {
          kind: 'system',
          title: '准备隔离开发环境',
          content: `仓库: ${repo.name} (${repo.local_path})\n基准分支: ${initialRun.base_branch}\n正在创建 git worktree...`,
        });

        const wt = await createTaskWorktree(
          repo,
          workitem.serialNumber,
          runId,
          initialRun.base_branch
        );
        targetDir = wt.worktreePath;

        updateAndBroadcastRun(runId, {
          branch_name: wt.branchName,
          base_branch: wt.baseBranch,
          worktree_path: wt.worktreePath,
        });

        if (pending.isAborted()) {
          pending.finish({ exitCode: 130, summary: '', error: '已手动中止执行' });
          if (!steeredAbortHandles.has(pending.handle)) {
            recordAndEmit(runId, { kind: 'done', title: '已中止', content: '任务初始化期间已中止' });
            updateAndBroadcastRun(runId, { status: 'aborted', error_message: '已手动中止执行' });
          }
          return;
        }

        recordAndEmit(runId, {
          kind: 'system',
          title: 'Worktree 已就绪',
          content: `分支: ${wt.branchName} (起点 ${wt.baseRef})\n目录: ${wt.worktreePath}\n${wt.fetchNote}`,
        });
      }

      const yunxiaoImagePaths = await saveWorkitemImagesForRun(workitem, runId);
      if (pending.isAborted()) {
        pending.finish({ exitCode: 130, summary: '', error: '已手动中止执行' });
        if (!steeredAbortHandles.has(pending.handle)) {
          recordAndEmit(runId, { kind: 'done', title: '已中止', content: '任务初始化期间已中止' });
          updateAndBroadcastRun(runId, { status: 'aborted', error_message: '已手动中止执行' });
        }
        return;
      }
      const validUserImageFiles = resolveValidUploadImageFilenames(input.userImageFiles);
      const userImagePaths = copyUserImagesForRun(validUserImageFiles, runId, 'user-t1');
      const imagePaths = [...yunxiaoImagePaths, ...userImagePaths];
      const attachments = copyUserAttachmentsForRun(input.userAttachmentFiles, runId, 'doc-t1');

      if (imagePaths.length > 0) {
        recordAndEmit(runId, {
          kind: 'system',
          title: '已同步任务截图',
          content: `共附带 ${imagePaths.length} 张图片（云效原单 ${yunxiaoImagePaths.length} 张 + 人工补充 ${userImagePaths.length} 张），将一并传给多模态引擎。`,
        });
      }

      if (attachments.length > 0) {
        recordAndEmit(runId, {
          kind: 'system',
          title: '已挂载需求附件文档',
          content: attachments
            .map((a) => `${a.name} (${a.extractedText.length} 字已清洗注入)`)
            .join('\n'),
        });
      }

      const prompt = buildInitialPrompt({
        workitem,
        repo,
        mode: input.mode,
        workspaceMode,
        baseBranch: initialRun.base_branch,
        userNotes: input.userNotes || '',
        imagePaths,
        userImageCount: userImagePaths.length,
        attachments,
      });

      const userSummaryLines = [`[${workitem.serialNumber}] ${workitem.subject}`];
      if (input.userNotes?.trim()) {
        userSummaryLines.push(`\n人工补充说明：${input.userNotes.trim()}`);
      }
      if (userImagePaths.length > 0) {
        userSummaryLines.push(`\n[附带 ${userImagePaths.length} 张人工粘贴截图]`);
      }
      if (attachments.length > 0) {
        userSummaryLines.push(
          `\n[附带 ${attachments.length} 份需求附件：${attachments.map((a) => a.name).join('、')}]`
        );
      }

      recordAndEmit(runId, {
        kind: 'user',
        title: input.mode === 'plan' ? '下发只读规划任务' : '下发编码执行任务',
        content: userSummaryLines.join(''),
        meta: validUserImageFiles.length > 0 ? { userImageFiles: validUserImageFiles } : undefined,
      });

      await executeTurn({
        runId,
        turnIndex: 1,
        runner: input.runner,
        model,
        effort,
        permissionMode,
        provider,
        mode: input.mode,
        worktreePath: targetDir,
        prompt,
        imagePaths,
        attachmentPaths: attachments.map((a) => a.localPath),
        expectedPending: pending,
      });
    } catch (err: unknown) {
      pending.finish({
        exitCode: 1,
        summary: '',
        error: err instanceof Error ? err.message : String(err),
      });
      const message = err instanceof Error ? err.message : String(err);
      recordAndEmit(runId, { kind: 'error', title: '任务初始化失败', content: message });
      updateAndBroadcastRun(runId, { status: 'failed', error_message: message });
    }
  })();

  return initialRun;
}

export async function continueTaskRun(input: ContinueTaskInput): Promise<RunRecord> {
  if (isUpdateInProgress()) {
    throw Object.assign(
      new Error('工作台正在执行自动更新，请等待更新完成后再续跑任务'),
      { status: 409 }
    );
  }
  const existing = getRunById(input.runId);
  if (!existing) throw new Error('执行记录不存在');
  if (activeHandles.has(input.runId) || (!input.steeredFromAbort && steeringRuns.has(input.runId))) {
    throw new Error('该任务当前正在运行中，请等待本轮结束或先中止');
  }
  if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
    throw new Error('该任务没有可用的工作目录（可能已被清理），请重新启动新任务');
  }

  const nextMode = input.mode || existing.mode;
  let refreshedBranchName = existing.branch_name;

  const pending = createPendingHandle(existing.id);
  let markedRunning = false;

  try {
    if (existing.workspace_mode === 'direct') {
      const busyDirect = hasActiveDirectRunOnRepo(existing.repo_id, existing.id);
      if (busyDirect) {
        throw new Error(
          `同一仓库已有另一个主目录直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其结束后再继续。`
        );
      }
      const insp = await inspectGitRepo(existing.worktree_path);
      if (!insp.valid) {
        throw new Error(`主目录仓库不可用：${insp.error}`);
      }
      const curBranch = (insp.currentBranch || '').trim() || existing.branch_name;
      if (nextMode === 'execute' && isProtectedBranch(curBranch)) {
        throw new Error(
          `硬护栏拦截：主目录当前已切到受保护分支 "${curBranch}"，禁止直接编码执行！请先切回开发分支后再继续。`
        );
      }
      refreshedBranchName = curBranch;
    }

    const nextRunner = input.runner || existing.runner;
    const switchingRunner = nextRunner !== existing.runner;
    const requestedModel =
      input.model !== undefined ? input.model.trim() : switchingRunner ? '' : existing.model;
    const { model, provider } = resolveModelAndProvider(nextRunner, requestedModel);
    const nextEffort = input.effort !== undefined ? input.effort.trim() : existing.effort || '';
    const nextPerm: PermissionMode =
      input.permissionMode || existing.permission_mode || 'workspace';

    const prevRunnerLabel = existing.runner.toUpperCase();
    const prevModelLabel = existing.actual_model || existing.model || '默认';
    const prevEffortLabel = existing.actual_effort || existing.effort || '默认';
    const normalizePerm = (r: RunnerType, p?: PermissionMode): PermissionMode =>
      r === 'codex' ? p || 'workspace' : p === 'readonly' ? 'readonly' : 'workspace';
    const prevPermLabel = normalizePerm(existing.runner, existing.permission_mode);
    const effectiveNextPerm = normalizePerm(nextRunner, nextPerm);
    const nextRunnerLabel = nextRunner.toUpperCase();
    const nextModelLabel = model || '默认';
    const nextEffortLabel = nextEffort || '默认';

    const configChanged =
      nextRunner !== existing.runner ||
      model !== existing.model ||
      nextEffort !== (existing.effort || '') ||
      effectiveNextPerm !== prevPermLabel;

    const latestPrefs = getWorkitemPrefs(existing.workitem_id);
    const delta = computeWorkitemContextDelta(existing, latestPrefs);
    const needsHandoff = switchingRunner || !existing.session_id;

    const updated = updateAndBroadcastRun(existing.id, {
      mode: nextMode,
      branch_name: refreshedBranchName,
      runner: nextRunner,
      model,
      effort: nextEffort,
      permission_mode: nextPerm,
      actual_model: model || (switchingRunner ? '' : existing.actual_model),
      actual_effort: nextEffort || (switchingRunner ? '' : existing.actual_effort),
      ...(switchingRunner ? { session_id: '' } : {}),
      user_notes: delta.latestNotes,
      synced_user_notes: delta.latestNotes,
      synced_user_images: JSON.stringify(delta.allImageFilenames),
      synced_user_attachments: JSON.stringify(delta.allAttachmentFilenames),
      cross_state: '',
      status: 'running',
      error_message: '',
    })!;
    markedRunning = true;

    if (configChanged) {
      const diffs: string[] = [];
      if (nextRunner !== existing.runner) {
        diffs.push(`引擎：${prevRunnerLabel} → ${nextRunnerLabel}`);
      }
      if (model !== existing.model) {
        diffs.push(`模型：${prevModelLabel} → ${nextModelLabel}`);
      }
      if (nextEffort !== (existing.effort || '')) {
        diffs.push(`思考强度：${prevEffortLabel} → ${nextEffortLabel}`);
      }
      if (effectiveNextPerm !== prevPermLabel) {
        diffs.push(`权限：${prevPermLabel} → ${effectiveNextPerm}`);
      }
      recordAndEmit(existing.id, {
        kind: 'system',
        title: '模型 / 思考强度 / 权限已切换（等待 CLI 运行时回传确认）',
        content: diffs.join('  |  '),
        meta: {
          isConfigSwitch: true,
          from: {
            runner: existing.runner,
            model: prevModelLabel,
            effort: prevEffortLabel,
            permissionMode: prevPermLabel,
          },
          to: {
            runner: nextRunner,
            model: nextModelLabel,
            effort: nextEffortLabel,
            permissionMode: effectiveNextPerm,
          },
        },
      });
    }

    const prevEvents = listRunEvents(existing.id);
    const turnIndex = prevEvents.filter((e) => e.kind === 'user').length + 1;
    const validComposerImages = resolveValidUploadImageFilenames(input.userImageFiles);
    const composerImagePaths = copyUserImagesForRun(
      validComposerImages,
      existing.id,
      `user-t${turnIndex}`
    );
    const composerAttachments = copyUserAttachmentsForRun(
      input.userAttachmentFiles,
      existing.id,
      `doc-t${turnIndex}`
    );

    const badges: string[] = [];
    if (composerImagePaths.length > 0) badges.push(`附带 ${composerImagePaths.length} 张截图`);
    if (composerAttachments.length > 0) badges.push(`附带 ${composerAttachments.length} 份文档`);

    recordAndEmit(existing.id, {
      kind: 'user',
      title: input.steeredFromAbort
        ? '立即插队追问（已中止上一轮）'
        : input.fromQueue
          ? '排队追问（自动出队执行）'
          : nextMode === 'execute' && existing.mode === 'plan'
            ? '确认方案 → 开始编码执行'
            : '人工追问 / 补充指令',
      content:
        badges.length > 0
          ? `${input.message.trim()}\n\n[${badges.join(' · ')}]`
          : input.message.trim(),
      meta: validComposerImages.length > 0 ? { userImageFiles: validComposerImages } : undefined,
    });

    if (needsHandoff) {
      void (async () => {
        try {
          const [workitem, diff] = await Promise.all([
            getWorkitemDetail(existing.workitem_id).catch(() => null),
            getWorktreeDiff(existing.worktree_path, existing.base_branch).catch(() => null),
          ]);
          if (pending.isAborted()) {
            pending.finish({ exitCode: 130, summary: '', error: '已手动中止执行' });
            if (!steeredAbortHandles.has(pending.handle)) {
              recordAndEmit(existing.id, { kind: 'done', title: '已中止', content: '跨引擎交接期间已中止' });
              updateAndBroadcastRun(existing.id, { status: 'aborted', error_message: '已手动中止执行' });
            }
            return;
          }
          const repo = getRepoById(existing.repo_id) || null;
          const ctxImagePaths = copyUserImagesForRun(
            delta.allImageFilenames,
            existing.id,
            `handoff-img-t${turnIndex}`
          );
          const ctxAttachments = copyUserAttachmentsForRun(
            delta.allAttachmentFilenames,
            existing.id,
            `handoff-doc-t${turnIndex}`
          );
          const allImagePaths = [...ctxImagePaths, ...composerImagePaths];
          const allAttachments = [...ctxAttachments, ...composerAttachments];
          const changedFilesSummary =
            diff && diff.files.length > 0
              ? diff.files
                  .slice(0, 40)
                  .map((f) => `- [${f.status}] \`${f.path}\` (+${f.additions}/-${f.deletions})`)
                  .join('\n')
              : '';

          const handoffParts = [
            workitem?.descriptionMarkdown ? '原单需求描述' : '',
            delta.latestNotes.trim() ? `最新人工补充要求 (${delta.latestNotes.trim().length} 字)` : '',
            ctxAttachments.length > 0 ? `${ctxAttachments.length} 份需求附件` : '',
            ctxImagePaths.length > 0 ? `${ctxImagePaths.length} 张补充截图` : '',
            existing.summary.trim() ? '上一轮进展摘要' : '',
            diff && diff.files.length > 0 ? `${diff.files.length} 个已改动文件清单` : '',
          ].filter(Boolean);

          recordAndEmit(existing.id, {
            kind: 'system',
            title: switchingRunner
              ? `跨引擎上下文自动交接（${prevRunnerLabel} → ${nextRunnerLabel}）`
              : '已自动补全任务上下文（新会话接力）',
            content:
              handoffParts.length > 0
                ? `已向新会话注入：${handoffParts.join(' · ')}`
                : '已注入任务标题与当前分支状态。',
          });

          const prompt = buildFollowupPrompt(input.message, nextMode, allAttachments, {
            workspaceMode: existing.workspace_mode,
            steeredFromAbort: input.steeredFromAbort,
            handoff: {
              workitemSerial: existing.workitem_serial,
              workitemSubject: existing.workitem_subject,
              workitemType: existing.workitem_type,
              workitemDescription: workitem?.descriptionMarkdown || '',
              repoExtraRules: repo?.extra_rules || '',
              latestUserNotes: delta.latestNotes,
              previousRunner: prevRunnerLabel,
              previousSummary: existing.summary || '',
              changedFilesSummary,
              imageCount: allImagePaths.length,
            },
          });

          await executeTurn({
            runId: existing.id,
            turnIndex,
            runner: nextRunner,
            model,
            effort: nextEffort,
            permissionMode: nextPerm,
            provider,
            mode: nextMode,
            worktreePath: existing.worktree_path,
            prompt,
            imagePaths: allImagePaths,
            attachmentPaths: allAttachments.map((a) => a.localPath),
            resumeSessionId: undefined,
            expectedPending: pending,
          });
        } catch (err: unknown) {
          pending.finish({ exitCode: 1, summary: '' });
          if (pending.isAborted() && steeredAbortHandles.has(pending.handle)) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          recordAndEmit(existing.id, { kind: 'error', title: '跨引擎交接启动失败', content: msg });
          updateAndBroadcastRun(existing.id, { status: 'failed', error_message: msg });
        }
      })();
    } else {
      const deltaImagePaths = copyUserImagesForRun(
        delta.newImageFilenames,
        existing.id,
        `ctx-img-t${turnIndex}`
      );
      const deltaAttachments = copyUserAttachmentsForRun(
        delta.newAttachmentFilenames,
        existing.id,
        `ctx-doc-t${turnIndex}`
      );

      const hasContextDelta =
        delta.notesChanged || deltaImagePaths.length > 0 || deltaAttachments.length > 0;
      if (hasContextDelta) {
        const syncParts: string[] = [];
        if (delta.notesChanged) {
          syncParts.push(
            delta.latestNotes.trim()
              ? `人工补充要求已更新（${delta.latestNotes.trim().length} 字）`
              : '人工补充要求已清空'
          );
        }
        if (deltaImagePaths.length > 0) syncParts.push(`新增 ${deltaImagePaths.length} 张补充截图`);
        if (deltaAttachments.length > 0) {
          syncParts.push(
            `新增 ${deltaAttachments.length} 份附件（${deltaAttachments.map((a) => a.name).join('、')}）`
          );
        }
        recordAndEmit(existing.id, {
          kind: 'system',
          title: '已自动同步「需求与补充」最新变更给 AI',
          content: syncParts.join(' · '),
        });
      }

      const allImagePaths = [...deltaImagePaths, ...composerImagePaths];
      const allAttachments = [...deltaAttachments, ...composerAttachments];
      const prompt = buildFollowupPrompt(input.message, nextMode, allAttachments, {
        workspaceMode: existing.workspace_mode,
        updatedUserNotes: delta.notesChanged ? delta.latestNotes : undefined,
        newUserImagesCount: deltaImagePaths.length,
        steeredFromAbort: input.steeredFromAbort,
      });

      void executeTurn({
        runId: existing.id,
        turnIndex,
        runner: nextRunner,
        model,
        effort: nextEffort,
        permissionMode: nextPerm,
        provider,
        mode: nextMode,
        worktreePath: existing.worktree_path,
        prompt,
        imagePaths: allImagePaths,
        attachmentPaths: allAttachments.map((a) => a.localPath),
        resumeSessionId: existing.session_id || undefined,
        expectedPending: pending,
      }).catch((err: unknown) => {
        pending.finish({ exitCode: 1, summary: '' });
        const msg = err instanceof Error ? err.message : String(err);
        recordAndEmit(existing.id, { kind: 'error', title: '续跑启动失败', content: msg });
        updateAndBroadcastRun(existing.id, { status: 'failed', error_message: msg });
      });
    }

    return updated;
  } catch (err) {
    pending.finish({ exitCode: 1, summary: '' });
    if (markedRunning) {
      const msg = err instanceof Error ? err.message : String(err);
      recordAndEmit(existing.id, { kind: 'error', title: '续跑准备失败', content: msg });
      updateAndBroadcastRun(existing.id, { status: 'failed', error_message: msg });
    }
    throw err;
  }
}

async function executeTurn(opts: {
  runId: string;
  turnIndex: number;
  runner: RunnerType;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  provider: string;
  mode: RunMode;
  worktreePath: string;
  prompt: string;
  imagePaths: string[];
  attachmentPaths?: string[];
  resumeSessionId?: string;
  expectedPending?: PendingRunGuard;
}): Promise<void> {
  await getRunnerModelsCatalog().catch(() => {});
  if (opts.expectedPending?.isAborted()) {
    const wasSteered = steeredAbortHandles.has(opts.expectedPending.handle);
    opts.expectedPending.finish({ exitCode: 130, summary: '', error: '已手动中止执行' });
    if (!wasSteered) {
      recordAndEmit(opts.runId, { kind: 'done', title: '已中止', content: '用户中止' });
      updateAndBroadcastRun(opts.runId, { status: 'aborted', error_message: '已手动中止执行' });
    }
    return;
  }
  const effectiveTurnModel =
    opts.model || (opts.runner === 'pi' ? getPreferredPiDefaultModel() : '');
  const resolvedEffort = resolveEffectiveEffort(opts.runner, effectiveTurnModel, opts.effort);
  // Reset previous turn's usage snapshot so switching runners never leaks stale metrics
  updateAndBroadcastRun(opts.runId, {
    last_usage: '{}',
    ...(resolvedEffort ? { actual_effort: resolvedEffort } : {}),
  });

  let handle: ReturnType<typeof launchRunnerProcess>;
  try {
    handle = launchRunnerProcess(opts.runner, {
      runId: opts.runId,
      turnIndex: opts.turnIndex,
      worktreePath: opts.worktreePath,
      mode: opts.mode,
      prompt: opts.prompt,
      imagePaths: opts.imagePaths,
      attachmentPaths: opts.attachmentPaths,
      model: effectiveTurnModel || undefined,
      effort: resolvedEffort || undefined,
      permissionMode: opts.permissionMode,
      provider: opts.provider || undefined,
      resumeSessionId: opts.resumeSessionId,
      extraEnv: buildExtraEnv(opts.runner),
      onSessionId: (sid) => {
        updateAndBroadcastRun(opts.runId, { session_id: sid });
      },
      onEvent: (ev) => {
        recordAndEmit(opts.runId, ev);
      },
      onSummary: (summary) => {
        updateAndBroadcastRun(opts.runId, { summary });
      },
      onTelemetry: (telemetry) => {
        const curr = getRunById(opts.runId);
        if (!curr) return;
        const patch: Partial<RunRecord> = {};
        if (telemetry.actualModel) patch.actual_model = telemetry.actualModel;
        if (telemetry.actualEffort) patch.actual_effort = telemetry.actualEffort;
        if (telemetry.usage) {
          let prevUsage: Record<string, unknown> = {};
          try {
            prevUsage = JSON.parse(curr.last_usage || '{}') as Record<string, unknown>;
          } catch {
            prevUsage = {};
          }
          patch.last_usage = JSON.stringify({ ...prevUsage, ...telemetry.usage });
        }
        if (Object.keys(patch).length > 0) {
          updateAndBroadcastRun(opts.runId, patch);
        }
      },
      onStreamDelta: (chunk) => {
        broadcastToRun(opts.runId, 'stream_delta', chunk);
      },
    });
  } catch (err: unknown) {
    opts.expectedPending?.finish({ exitCode: 1, summary: '' });
    const msg = err instanceof Error ? err.message : String(err);
    recordAndEmit(opts.runId, { kind: 'error', title: '启动 CLI 失败', content: msg });
    updateAndBroadcastRun(opts.runId, { status: 'failed', error_message: msg });
    return;
  }

  activeHandles.set(opts.runId, handle);
  opts.expectedPending?.finish();
  try {
    const result = await handle.done;
    const wasSteeredAbort = steeredAbortHandles.has(handle);
    if (activeHandles.get(opts.runId) === handle) {
      activeHandles.delete(opts.runId);
    }
    if (wasSteeredAbort) {
      return;
    }
    if (result.exitCode === 130) {
      recordAndEmit(opts.runId, { kind: 'done', title: '已中止', content: result.error || '用户中止' });
      updateAndBroadcastRun(opts.runId, { status: 'aborted', error_message: result.error || '' });
    } else if (result.exitCode !== 0) {
      recordAndEmit(opts.runId, {
        kind: 'error',
        title: '执行失败',
        content: result.error || `退出码 ${result.exitCode}`,
      });
      updateAndBroadcastRun(opts.runId, {
        status: 'failed',
        error_message: result.error || `退出码 ${result.exitCode}`,
      });
    } else {
      recordAndEmit(opts.runId, {
        kind: 'done',
        title: opts.mode === 'plan' ? '方案规划完成，待确认' : '编码执行完成，待验收 Diff',
        content:
          opts.mode === 'plan'
            ? '请审阅方案，确认后可一键切换为「编码执行」。'
            : '请切换到「Diff 与交付」审阅改动并运行校验。',
      });
      updateAndBroadcastRun(opts.runId, {
        status: 'waiting_review',
        summary: result.summary || getRunById(opts.runId)?.summary || '',
        error_message: '',
      });
      if (hasQueuedFollowups(opts.runId)) {
        setTimeout(() => void drainNextQueuedFollowup(opts.runId), 80);
      }
    }
  } catch (err: unknown) {
    const wasSteeredAbort = steeredAbortHandles.has(handle);
    if (activeHandles.get(opts.runId) === handle) {
      activeHandles.delete(opts.runId);
    }
    if (wasSteeredAbort) return;
    const msg = err instanceof Error ? err.message : String(err);
    recordAndEmit(opts.runId, { kind: 'error', title: '执行异常', content: msg });
    updateAndBroadcastRun(opts.runId, { status: 'failed', error_message: msg });
  }
}

export async function startCrossReviewSession(input: {
  runId: string;
  reviewerRunner: RunnerType;
  reviewerModel?: string;
  reviewerEffort?: string;
  autoFix?: boolean;
  untilPass?: boolean;
  maxFixRounds?: number;
  customPrompt?: string;
}): Promise<{ run: RunRecord; crossSessionId: string }> {
  return startCrossReviewLoopSession(input, (id) => {
    void drainNextQueuedFollowup(id);
  });
}

export async function resumeCrossReviewSession(
  runId: string
): Promise<{ run: RunRecord; crossSessionId: string }> {
  return resumeCrossReviewLoopSession(runId, (id) => {
    void drainNextQueuedFollowup(id);
  });
}

export async function enqueueFollowup(input: ContinueTaskInput): Promise<{
  mode: 'queued' | 'started';
  item?: QueuedFollowupItem;
  run?: RunRecord;
  queue: QueuedFollowupItem[];
}> {
  const existing = getRunById(input.runId);
  if (!existing) throw new Error('执行记录不存在');
  if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
    throw new Error('该任务没有可用的工作目录（可能已被清理），请重新启动新任务');
  }

  // If idle right now, start immediately instead of sitting in queue
  if (!activeHandles.has(input.runId) && !steeringRuns.has(input.runId)) {
    const run = await continueTaskRun(input);
    return { mode: 'started', run, queue: getRunQueue(input.runId) };
  }

  const item: QueuedFollowupItem = {
    id: `q-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
    message: input.message,
    mode: input.mode,
    runner: input.runner,
    model: input.model,
    effort: input.effort,
    permissionMode: input.permissionMode,
    userImageFiles: input.userImageFiles?.length ? [...input.userImageFiles] : undefined,
    userAttachmentFiles: input.userAttachmentFiles?.length ? [...input.userAttachmentFiles] : undefined,
    createdAt: Date.now(),
  };
  const queue = enqueueQueuedFollowup(input.runId, item);
  return { mode: 'queued', item, queue };
}

export async function steerTaskRun(input: ContinueTaskInput): Promise<{
  run: RunRecord;
  queue: QueuedFollowupItem[];
}> {
  const existing = getRunById(input.runId);
  if (!existing) throw new Error('执行记录不存在');
  if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
    throw new Error('该任务没有可用的工作目录（可能已被清理），请重新启动新任务');
  }
  if (steeringRuns.has(input.runId)) {
    throw new Error('正在切换执行上一条插队指令，请稍候片刻');
  }

  if (!activeHandles.has(input.runId)) {
    const run = await continueTaskRun(input);
    return { run, queue: getRunQueue(input.runId) };
  }

  steeringRuns.add(input.runId);
  try {
    const handle = activeHandles.get(input.runId);
    recordAndEmit(input.runId, {
      kind: 'system',
      title: '收到立即执行指令：正在安全中止当前轮并切换续跑...',
      content: input.message.slice(0, 200),
    });
    if (handle) {
      steeredAbortHandles.add(handle);
      handle.abort();
      await Promise.race([handle.done.catch(() => {}), sleepMs(5000)]);
      for (let i = 0; i < 20 && activeHandles.get(input.runId) === handle; i++) {
        await sleepMs(50);
      }
      if (activeHandles.get(input.runId) === handle) {
        activeHandles.delete(input.runId);
      }
    }

    const run = await continueTaskRun({
      ...input,
      steeredFromAbort: true,
    });
    return { run, queue: getRunQueue(input.runId) };
  } finally {
    steeringRuns.delete(input.runId);
  }
}

export async function runQueuedFollowupNow(
  runId: string,
  itemId: string
): Promise<{ run: RunRecord; queue: QueuedFollowupItem[] }> {
  const { removed } = removeQueuedFollowup(runId, itemId);
  if (!removed) {
    throw new Error('该排队追问已执行或不存在');
  }
  try {
    return await steerTaskRun({
      runId,
      message: removed.message,
      mode: removed.mode,
      runner: removed.runner,
      model: removed.model,
      effort: removed.effort,
      permissionMode: removed.permissionMode,
      userImageFiles: removed.userImageFiles,
      userAttachmentFiles: removed.userAttachmentFiles,
    });
  } catch (err) {
    prependQueuedFollowup(runId, removed);
    throw err;
  }
}

export function abortTaskRun(runId: string): boolean {
  const handle = activeHandles.get(runId);
  if (!handle) return false;
  handle.abort();
  return true;
}

export async function abortAndWaitRun(runId: string, timeoutMs = 4_000): Promise<boolean> {
  const handle = activeHandles.get(runId);
  if (!handle) return false;
  handle.abort();
  await Promise.race([handle.done.catch(() => {}), sleepMs(timeoutMs)]);
  if (activeHandles.get(runId) === handle) {
    activeHandles.delete(runId);
  }
  return true;
}

export function abortAllActiveRuns(): void {
  for (const handle of activeHandles.values()) {
    try {
      handle.abort();
    } catch {
      // ignore
    }
  }
}
