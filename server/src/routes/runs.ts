import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import {
  normalizeBranchName,
  normalizePathForCompare,
  RUN_ASSETS_DIR,
  WORKTREES_DIR,
} from '../config.js';
import {
  deleteRunRecord,
  getRepoById,
  getRunById,
  listRunBugsByRunId,
  listRunBugsByWorkitemId,
  listRunEvents,
  listRunEventsAfter,
  listRunEventsWindow,
  listRunMessageEvents,
  listRuns,
  listRunsWithWorktree,
  listRunWorkspaces,
  persistVerifiedRepoCommonDirForWorktree,
  updateRunWorkspace,
} from '../db/index.js';
import {
  assertWorktreeBranchMatch,
  cleanupWorktree,
  commitAndPushWorktree,
  getGitCommonDir,
  getGitHeadOid,
  getRepoIdentityFingerprint,
  getWorktreeDiff,
  getWorktreeRegistryEntry,
  getWorktreeRegistryEntryStrict,
  hasDirtyWorktree,
  hasLocalIgnoredChanges,
  inspectStaleAdminDirsForWorktreePath,
  inspectWorktreeDotGit,
  isCanonicalRepoIdentityFingerprint,
  isManagedContainerPath,
  isManagedWorktreePath,
  isPreferredAdminMatchVerifiedForCleanup,
  isSafeBranchName,
  isStrongRepoIdentityFingerprint,
  isolateWorktreeNodeModules,
  listGitWorktrees,
  matchesRecordedDirEntity,
  matchesRepoIdentityFingerprint,
  mergeBranchesLocal,
  openFileInEditor,
  openWorktreeExternally,
  probeWorktreePathState,
  queryRemoteRefExact,
  readWorktreeOwnerToken,
  readWorktreeRegistryState,
  resolveAllowedRunLocalFile,
  resolveVerifiedWorktreeAdminDir,
  revertWorktreeFile,
  runCheckCommand,
  runGit,
  verifyLinkedAdminDirAgainstRegistry,
} from '../git/service.js';
import { tryRemoveEmptyManagedContainerAuthorized } from '../storage/service.js';
import { generateDeliveryDraft } from '../llm/openai.js';
import { validateOptionalCliArg } from '../runners/context-sync.js';
import { broadcastRunQueue, hasQueuedFollowups } from '../runners/queue-store.js';
import {
  sanitizeRunForClient,
  sanitizeRunsForClient,
  updateAndBroadcastRunContextAtomic,
} from '../runners/stream-hub.js';
import {
  normalizeUploadAttachmentsInput,
  normalizeUploadImagesInput,
  SAFE_ATTACHMENT_UPLOAD_RE,
  SAFE_IMAGE_UPLOAD_RE,
} from '../uploads/supplements.js';
import {
  acquirePendingRepoMerge,
  acquireRepoSharedMetaOp,
  acquireRunControlLock,
  acquireWorkspaceWriteLock,
  acquireWorkspaceWriteLocks,
  beginExternalWrite,
  clearRunSessionSecretPool,
  isRepoCommonMergeActive,
  isRepoMergeActive,
  isServerShuttingDown,
  SERVER_INSTANCE_ID,
} from '../runners/runtime-state.js';
import {
  abortAndWaitRun,
  abortTaskRun,
  cleanupRunDiskAssets,
  clearRunQueue,
  continueTaskRun,
  enqueueFollowup,
  getActiveRunIds,
  getCrossIntegrityBlockState,
  getResumableCrossCheckpoint,
  getRunQueue,
  hasActiveDirectRunOnRepo,
  interjectCrossReviewSession,
  isNonGitRun,
  isRunActive,
  recordAndEmit,
  recreateRunWorktree,
  removeQueuedFollowup,
  resumeCrossReviewSession,
  runQueuedFollowupNow,
  startCrossReviewSession,
  startNewTaskRun,
  steerTaskRun,
  subscribeGlobalStream,
  subscribeRunStream,
  updateAndBroadcastRun,
} from '../runners/manager.js';
import type {
  LinkedWorkspaceInput,
  PermissionMode,
  RunMode,
  RunnerType,
  WorkspaceMode,
} from '../runners/types.js';
import {
  assertWorkspaceWritable,
  computeAggregatedWorkspaceFingerprint,
  computeShouldAutoCompleteRun,
  generateRunVsCodeWorkspaceFile,
  getEffectiveWorkspacePath,
  getWritableGitRunWorkspaces,
  isMultiWorkspaceRun,
  isWorkspaceGit,
  parseOptionalWorkspaceId,
  parseStrictLinkedWorkspacesInput,
  resolveRunExecutionRoots,
  resolveRunTargetWorkspace,
  resolveRunWorkspaces,
} from '../runners/workspaces.js';
import { collectMultiWorkspaceDiff } from '../runners/cross-review.js';
import { tryBatchCleanupWorktree } from '../storage/service.js';
import { assertUpdateIdle } from '../updater/service.js';
import {
  createCodeupChangeRequest,
  doesOriginMatchCodeupRepoTarget,
  getCodeupRepositoryIdentity,
} from '../yunxiao/client.js';
import { isTestcaseWorkitemId } from '../yunxiao/testhub.js';
import {
  getVerifiedRunScreenshotsDir,
  listRunScreenshots,
  parseStrictTestVerdict,
  resolveRunScreenshotsOpenTarget,
  resolveStrictRunScreenshotRoots,
} from '../testing/service.js';
import {
  areAllSegmentsNonSymlinkDirs,
  isLexicalPathInsideRoot,
  isPathInsideRoot,
} from '../run-assets.js';

export const runsRouter = Router();

function parseStrictRunMode(raw: unknown, fallback?: RunMode): RunMode | undefined {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') {
    throw new Error('无效的执行模式类型（仅支持字符串 plan / execute）');
  }
  const trimmed = raw.trim();
  if (trimmed === 'plan' || trimmed === 'execute') return trimmed;
  throw new Error(`无效的执行模式："${trimmed}"（仅支持 plan / execute）`);
}

function parseStrictPermissionMode(raw: unknown): PermissionMode | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new Error('无效的权限模式类型（仅支持字符串 workspace / full / readonly）');
  }
  const trimmed = raw.trim();
  if (trimmed === 'workspace' || trimmed === 'full' || trimmed === 'readonly') {
    return trimmed;
  }
  throw new Error(`无效的权限模式："${trimmed}"（仅支持 workspace / full / readonly）`);
}

runsRouter.get('/', (req, res) => {
  const workitemId = typeof req.query.workitemId === 'string' ? req.query.workitemId : undefined;
  res.json({
    runs: sanitizeRunsForClient(listRuns(workitemId)),
    activeRunIds: getActiveRunIds(),
    serverInstanceId: SERVER_INSTANCE_ID,
  });
});

runsRouter.get('/stream', (req, res) => {
  req.socket.setTimeout(0);
  req.socket.setKeepAlive(true, 15_000);
  res.setTimeout(0);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  // Subscribe BEFORE writing `hello` so no global `run_status` event can be missed between hello and subscription.
  // Heartbeats are centrally managed by `stream-hub.ts` with backpressure protection and `.unref()`.
  const unsub = subscribeGlobalStream(res);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    unsub();
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  try {
    res.write('retry: 2000\n\n');
    res.write(
      `event: hello\ndata: ${JSON.stringify({
        activeRunIds: getActiveRunIds(),
        serverInstanceId: SERVER_INSTANCE_ID,
      })}\n\n`
    );
  } catch {
    cleanup();
  }
});

runsRouter.post('/', async (req, res, next) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const workitemId = String(body.workitemId || '').trim();
    const repoId = String(body.repoId || '').trim();
    const testEnvId = typeof body.testEnvId === 'string' ? body.testEnvId.trim() : '';
    const retestOfRunId =
      typeof body.retestOfRunId === 'string' ? body.retestOfRunId.trim() : '';
    const rawRunner = String(body.runner || 'agy').trim();
    const runner = (['agy', 'codex', 'claude', 'pi'].includes(rawRunner) ? rawRunner : 'agy') as RunnerType;
    let mode: RunMode;
    let model: string | undefined;
    let effort: string | undefined;
    let permissionMode: PermissionMode | undefined;
    try {
      mode = parseStrictRunMode(body.mode, 'plan')!;
      model = validateOptionalCliArg('模型名称', body.model);
      effort = validateOptionalCliArg('思考强度', body.effort);
      permissionMode = parseStrictPermissionMode(body.permissionMode);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const baseBranch = typeof body.baseBranch === 'string' ? body.baseBranch.trim() : undefined;
    const workspaceMode: WorkspaceMode =
      body.workspaceMode === 'direct' ? 'direct' : 'worktree';
    const userNotes = typeof body.userNotes === 'string' ? body.userNotes : '';
    const userImageFiles = Array.isArray(body.userImageFiles)
      ? body.userImageFiles.filter((x): x is string => typeof x === 'string')
      : [];
    const userAttachmentFiles = Array.isArray(body.userAttachmentFiles)
      ? body.userAttachmentFiles.filter((x): x is string => typeof x === 'string')
      : [];
    if (body.userImages !== undefined && !Array.isArray(body.userImages)) {
      res.status(400).json({ error: 'userImages 必须是数组' });
      return;
    }
    if (body.userAttachments !== undefined && !Array.isArray(body.userAttachments)) {
      res.status(400).json({ error: 'userAttachments 必须是数组' });
      return;
    }
    const userImages = Array.isArray(body.userImages) ? body.userImages : undefined;
    const userAttachments = Array.isArray(body.userAttachments) ? body.userAttachments : undefined;
    const linkedWorkspaces: LinkedWorkspaceInput[] | undefined =
      body.linkedWorkspaces !== undefined
        ? parseStrictLinkedWorkspacesInput(body.linkedWorkspaces)
        : undefined;

    if (!workitemId) {
      res.status(400).json({ error: '缺少 workitemId' });
      return;
    }
    if (!repoId && !isTestcaseWorkitemId(workitemId)) {
      res.status(400).json({ error: '请先选择目标本地项目、非 Git 目录或独立测试沙盒' });
      return;
    }

    const run = await startNewTaskRun({
      workitemId,
      repoId,
      testEnvId: testEnvId || undefined,
      retestOfRunId: retestOfRunId || undefined,
      runner,
      model,
      effort,
      permissionMode,
      workspaceMode,
      linkedWorkspaces,
      mode,
      baseBranch,
      userNotes,
      userImageFiles,
      userAttachmentFiles,
      userImages,
      userAttachments,
    });

    res.json({ run: sanitizeRunForClient(run) });
  } catch (err) {
    next(err);
  }
});

runsRouter.get('/:id', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  const all = req.query.all === '1' || req.query.all === 'true';
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 300;
  const windowed = listRunEventsWindow(run.id, { limit, all });
  const crossCheckpoint = getResumableCrossCheckpoint(run, windowed.events);
  const runWorkspaces = resolveRunWorkspaces(run);
  const writableWorkspaces = runWorkspaces.filter((w) => w.access === 'write');
  const missingWorkspaceIds = writableWorkspaces
    .filter((w) => {
      const p = getEffectiveWorkspacePath(w);
      return !p || !fs.existsSync(p);
    })
    .map((w) => w.id);
  const worktreeExists =
    writableWorkspaces.length > 0
      ? missingWorkspaceIds.length === 0
      : run.workspace_mode === 'worktree'
        ? Boolean(run.worktree_path && fs.existsSync(run.worktree_path))
        : !run.worktree_path || fs.existsSync(run.worktree_path);
  res.json({
    run: sanitizeRunForClient(run),
    serverInstanceId: SERVER_INSTANCE_ID,
    events: windowed.events,
    eventsMeta: windowed.meta,
    active: isRunActive(run.id),
    worktreeExists,
    missingWorkspaceIds,
    crossCheckpoint,
    queue: getRunQueue(run.id),
    runBugs: listRunBugsByRunId(run.id),
    workitemBugs: listRunBugsByWorkitemId(run.workitem_id),
  });
});

runsRouter.get('/:id/events', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  const rawAfter = Number(req.query.afterSeq);
  if (Number.isFinite(rawAfter) && rawAfter >= 0 && req.query.afterSeq !== undefined) {
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 500;
    const caughtUp = listRunEventsAfter(run.id, Math.floor(rawAfter), limit);
    res.json({
      events: caughtUp.events,
      hasMoreAfter: caughtUp.hasMore,
      total: caughtUp.total,
    });
    return;
  }
  const all = req.query.all === '1' || req.query.all === 'true';
  const rawBefore = Number(req.query.beforeSeq);
  const beforeSeq = Number.isFinite(rawBefore) && rawBefore > 0 ? Math.floor(rawBefore) : undefined;
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 400;
  const windowed = listRunEventsWindow(run.id, { beforeSeq, limit, all });
  res.json({
    events: windowed.events,
    eventsMeta: windowed.meta,
  });
});

runsRouter.get('/:id/stream', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }

  req.socket.setTimeout(0);
  req.socket.setKeepAlive(true, 15_000);
  res.setTimeout(0);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  // Subscribe BEFORE writing initial run snapshot so no event can drop between snapshot write and subscription.
  // Heartbeats are centrally managed by `stream-hub.ts` with backpressure protection and `.unref()`.
  const unsub = subscribeRunStream(run.id, res);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    unsub();
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  try {
    res.write('retry: 2000\n\n');
    res.write(`event: run_status\ndata: ${JSON.stringify(sanitizeRunForClient(run))}\n\n`);
    res.write(
      `event: queue_update\ndata: ${JSON.stringify({ runId: run.id, queue: getRunQueue(run.id) })}\n\n`
    );
  } catch {
    cleanup();
  }
});

function parseFollowupBody(body: Record<string, unknown> | undefined) {
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  const mode = parseStrictRunMode(body?.mode);
  const rawRunner = typeof body?.runner === 'string' ? body.runner.trim() : '';
  const runner = (['agy', 'codex', 'claude', 'pi'].includes(rawRunner) ? rawRunner : undefined) as
    | RunnerType
    | undefined;
  const model =
    typeof body?.model === 'string' && body.model.trim() === ''
      ? ''
      : validateOptionalCliArg('模型名称', body?.model);
  const effort =
    typeof body?.effort === 'string' && body.effort.trim() === ''
      ? ''
      : validateOptionalCliArg('思考强度', body?.effort);
  const permissionMode = parseStrictPermissionMode(body?.permissionMode);
  const userImageFiles = Array.isArray(body?.userImageFiles)
    ? body.userImageFiles.filter((x: unknown): x is string => typeof x === 'string')
    : [];
  const userAttachmentFiles = Array.isArray(body?.userAttachmentFiles)
    ? body.userAttachmentFiles.filter((x: unknown): x is string => typeof x === 'string')
    : [];
  return {
    message,
    mode,
    runner,
    model,
    effort,
    permissionMode,
    userImageFiles,
    userAttachmentFiles,
  };
}

runsRouter.post('/:id/continue', async (req, res, next) => {
  try {
    let parsed: ReturnType<typeof parseFollowupBody>;
    try {
      parsed = parseFollowupBody(req.body as Record<string, unknown> | undefined);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (
      !parsed.message &&
      parsed.userImageFiles.length === 0 &&
      parsed.userAttachmentFiles.length === 0
    ) {
      res.status(400).json({ error: '请输入补充指令或上传截图/附件' });
      return;
    }

    const run = await continueTaskRun({
      runId: req.params.id,
      ...parsed,
      message: parsed.message || '请查看我附带的文档/截图并按要求处理。',
    });
    res.json({ run: sanitizeRunForClient(run), queue: getRunQueue(req.params.id) });
  } catch (err) {
    next(err);
  }
});

runsRouter.get('/:id/queue', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  res.json({ queue: getRunQueue(run.id) });
});

runsRouter.post('/:id/queue', async (req, res, next) => {
  try {
    let parsed: ReturnType<typeof parseFollowupBody>;
    try {
      parsed = parseFollowupBody(req.body as Record<string, unknown> | undefined);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (
      !parsed.message &&
      parsed.userImageFiles.length === 0 &&
      parsed.userAttachmentFiles.length === 0
    ) {
      res.status(400).json({ error: '请输入补充指令或上传截图/附件' });
      return;
    }

    const result = await enqueueFollowup({
      runId: req.params.id,
      ...parsed,
      message: parsed.message || '请查看我附带的文档/截图并按要求处理。',
    });
    res.json({
      ...result,
      ...(result.run ? { run: sanitizeRunForClient(result.run) } : {}),
    });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/steer', async (req, res, next) => {
  try {
    let parsed: ReturnType<typeof parseFollowupBody>;
    try {
      parsed = parseFollowupBody(req.body as Record<string, unknown> | undefined);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (
      !parsed.message &&
      parsed.userImageFiles.length === 0 &&
      parsed.userAttachmentFiles.length === 0
    ) {
      res.status(400).json({ error: '请输入补充指令或上传截图/附件' });
      return;
    }

    const result = await steerTaskRun({
      runId: req.params.id,
      ...parsed,
      message: parsed.message || '请查看我附带的文档/截图并按要求处理。',
    });
    res.json({ ...result, run: sanitizeRunForClient(result.run) });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/queue/:itemId/run-now', async (req, res, next) => {
  try {
    const result = await runQueuedFollowupNow(req.params.id, req.params.itemId);
    res.json({ ...result, run: sanitizeRunForClient(result.run) });
  } catch (err) {
    next(err);
  }
});

runsRouter.delete('/:id/queue/:itemId', (req, res) => {
  const result = removeQueuedFollowup(req.params.id, req.params.itemId);
  res.json({ ok: true, ...result });
});

runsRouter.delete('/:id/queue', (req, res) => {
  const queue = clearRunQueue(req.params.id);
  res.json({ ok: true, queue });
});

runsRouter.post('/:id/abort', (req, res) => {
  const aborted = abortTaskRun(req.params.id);
  res.json({ ok: true, aborted });
});

runsRouter.post('/:id/complete', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  if (isRunActive(run.id) || run.status === 'running' || run.status === 'queued') {
    res.status(409).json({ error: '任务仍在运行中，请等待本轮结束或先中止后再标记完成' });
    return;
  }
  // R4-P1-01: Block manual complete from silently clearing an unacknowledged integrity block
  if (getCrossIntegrityBlockState(run)) {
    res.status(409).json({
      error:
        '上次双 AI 互审触发了工作区完整性护栏拦截，请先人工核查工作区与参考目录并在页面解除拦截后再标记完成',
    });
    return;
  }
  if (hasQueuedFollowups(run.id)) {
    res.status(409).json({ error: '该会话仍有待执行的排队追问，请先清空或执行队列后再标记完成' });
    return;
  }
  if (run.status === 'completed') {
    res.json({ ok: true, run: sanitizeRunForClient(run) });
    return;
  }
  recordAndEmit(run.id, {
    kind: 'system',
    title: '已手动标记完成',
    content: '已由人工确认本轮任务完成。',
  });
  const updated =
    updateAndBroadcastRun(run.id, {
      status: 'completed',
      error_message: '',
      cross_state: '',
    }) || run;
  res.json({ ok: true, run: sanitizeRunForClient(updated) });
});

runsRouter.get('/:id/diffs', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawScope = typeof req.query.scope === 'string' ? req.query.scope.trim() : 'full';
    const scope = rawScope === 'uncommitted' ? 'uncommitted' : 'full';
    const includeWorkspaceId = parseOptionalWorkspaceId(req.query.includeWorkspaceId) || '';
    const workspaces = resolveRunWorkspaces(run);
    let activeDiff: Awaited<ReturnType<typeof getWorktreeDiff>> | undefined;
    let activeWorkspaceId: string | undefined;
    let activeRepoName: string | undefined;
    const summaries = await Promise.all(
      workspaces.map(async (ws) => {
        const wsPath = getEffectiveWorkspacePath(ws);
        const exists = Boolean(wsPath && fs.existsSync(wsPath));
        const git = isWorkspaceGit(ws);
        const isIncludedTarget = Boolean(includeWorkspaceId && ws.id === includeWorkspaceId && ws.access !== 'readonly');
        if (!git || ws.access === 'readonly' || !exists) {
          if (isIncludedTarget && !git) {
            activeWorkspaceId = ws.id;
            activeRepoName = ws.repo_name;
            activeDiff = {
              exists,
              isNonGit: true,
              branchName: '',
              hasUncommitted: false,
              commitCountAhead: 0,
              scope,
              files: [],
              patch: '',
              statusText: '',
            };
          } else if (isIncludedTarget && !exists) {
            activeWorkspaceId = ws.id;
            activeRepoName = ws.repo_name;
            activeDiff = {
              exists: false,
              branchName: ws.branch_name,
              hasUncommitted: false,
              uncommittedFileCount: 0,
              commitCountAhead: 0,
              scope,
              files: [],
              patch: '',
              statusText: '',
            };
          }
          return {
            workspaceId: ws.id,
            repoId: ws.repo_id,
            repoName: ws.repo_name,
            role: ws.role,
            access: ws.access,
            workspaceMode: ws.workspace_mode,
            isGit: git,
            branchName: ws.branch_name,
            baseBranch: ws.base_branch,
            exists,
            hasUncommitted: false,
            commitCountAhead: 0,
            fileCount: 0,
            uncommittedFileCount: 0,
            additions: 0,
            deletions: 0,
            deliveryStatus: ws.delivery_status,
            mrUrl: ws.mr_url,
          };
        }
        const diff = await getWorktreeDiff(wsPath, ws.base_branch || 'develop', { scope });
        if (isIncludedTarget) {
          activeDiff = diff;
          activeWorkspaceId = ws.id;
          activeRepoName = ws.repo_name;
        }
        const uncommittedFileCount =
          typeof diff.uncommittedFileCount === 'number'
            ? diff.uncommittedFileCount
            : scope === 'uncommitted'
              ? diff.files.length
              : diff.hasUncommitted
                ? diff.files.length
                : 0;
        const additions = diff.files.reduce((sum, f) => sum + (f.additions || 0), 0);
        const deletions = diff.files.reduce((sum, f) => sum + (f.deletions || 0), 0);
        return {
          workspaceId: ws.id,
          repoId: ws.repo_id,
          repoName: ws.repo_name,
          role: ws.role,
          access: ws.access,
          workspaceMode: ws.workspace_mode,
          isGit: true,
          branchName: diff.branchName || ws.branch_name,
          baseBranch: ws.base_branch,
          exists: diff.exists,
          hasUncommitted: diff.hasUncommitted,
          commitCountAhead: diff.commitCountAhead,
          fileCount: diff.files.length,
          uncommittedFileCount,
          additions,
          deletions,
          deliveryStatus: ws.delivery_status,
          mrUrl: ws.mr_url,
          fingerprint: diff.fingerprint || '',
        };
      })
    );
    const orderedWritable = workspaces
      .filter((w) => w.access === 'write' && isWorkspaceGit(w))
      .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
    const fpById = new Map(
      summaries
        .filter((s) => s.access === 'write' && s.isGit && s.fingerprint)
        .map((s) => [s.workspaceId, s.fingerprint || ''])
    );
    const aggregatedFingerprint = computeAggregatedWorkspaceFingerprint(
      orderedWritable.map((w) => w.id),
      fpById
    );
    res.json({
      scope,
      workspaces: summaries,
      aggregatedFingerprint,
      ...(activeDiff !== undefined
        ? {
            activeDiff,
            activeWorkspaceId,
            activeRepoName,
          }
        : {}),
    });
  } catch (err) {
    next(err);
  }
});

runsRouter.get('/:id/diff', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawScope = typeof req.query.scope === 'string' ? req.query.scope.trim() : 'full';
    const scope = rawScope === 'uncommitted' ? 'uncommitted' : 'full';
    const rawWsId = parseOptionalWorkspaceId(req.query.workspaceId) || '';
    const allWorkspaces = resolveRunWorkspaces(run);

    if (!rawWsId && allWorkspaces.length === 0) {
      const repo = run.repo_id ? getRepoById(run.repo_id) : undefined;
      if (isNonGitRun(run, repo)) {
        res.json({
          diff: {
            exists: Boolean(run.worktree_path && fs.existsSync(run.worktree_path)),
            isNonGit: true,
            branchName: '',
            hasUncommitted: false,
            commitCountAhead: 0,
            scope,
            files: [],
            patch: '',
            statusText: '',
          },
        });
        return;
      }
      const diff = await getWorktreeDiff(run.worktree_path, run.base_branch, { scope });
      res.json({ diff });
      return;
    }

    const ws = resolveRunTargetWorkspace(run, rawWsId);
    assertWorkspaceWritable(ws, '查看代码 Diff 交付');
    const wsPath = getEffectiveWorkspacePath(ws);
    if (!isWorkspaceGit(ws)) {
      res.json({
        workspaceId: ws.id,
        repoName: ws.repo_name,
        diff: {
          exists: Boolean(wsPath && fs.existsSync(wsPath)),
          isNonGit: true,
          branchName: '',
          hasUncommitted: false,
          commitCountAhead: 0,
          scope,
          files: [],
          patch: '',
          statusText: '',
        },
      });
      return;
    }
    const diff = await getWorktreeDiff(wsPath, ws.base_branch || run.base_branch, { scope });
    res.json({ diff, workspaceId: ws.id, repoName: ws.repo_name });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/isolate-deps', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    if (isRunActive(run.id) || run.status === 'running' || run.status === 'queued') {
      res.status(409).json({ error: '任务仍在运行中，请先等待本轮结束或中止后再独立安装依赖' });
      return;
    }
    const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
    const ws = resolveRunTargetWorkspace(run, rawWsId);
    assertWorkspaceWritable(ws, 'Worktree 依赖独立化');
    if (ws.workspace_mode === 'direct') {
      res.status(400).json({ error: '主目录直连模式无需执行 Worktree 依赖独立化' });
      return;
    }
    const wsPath = getEffectiveWorkspacePath(ws);
    if (!wsPath || !fs.existsSync(wsPath)) {
      res.status(400).json({ error: '该任务的隔离 Worktree 目录不存在或已被清理' });
      return;
    }
    const repo = getRepoById(ws.repo_id);
    if (!isManagedWorktreePath(wsPath, repo?.local_path)) {
      res.status(403).json({ error: '硬护栏拦截：仅允许对工作台托管的隔离 Worktree 执行此操作' });
      return;
    }
    const releaseLock = acquireWorkspaceWriteLock(wsPath, 'Worktree 依赖独立化');
    let result;
    try {
      result = await isolateWorktreeNodeModules(wsPath, repo?.local_path);
    } finally {
      releaseLock();
    }
    const unlinkedNote =
      result.unlinkedPaths.length > 0
        ? `已安全解除 ${result.unlinkedPaths.length} 处目录联接（${result.unlinkedPaths.join('、')}，未触碰主仓库）`
        : '未发现残留的目录联接';
    const installNote = result.install?.ok
      ? result.install.note
      : result.install?.warning || '未执行依赖安装';
    const summary = `${unlinkedNote}；${installNote}`;
    const wsPrefix = isMultiWorkspaceRun(run) && ws.repo_name ? `[${ws.repo_name}] ` : '';
    recordAndEmit(run.id, {
      kind: result.install && !result.install.ok ? 'error' : 'system',
      title: `${wsPrefix}Worktree 依赖独立化`,
      content: summary,
    });
    if (result.install && !result.install.ok) {
      res.status(500).json({ error: summary, ...result });
      return;
    }
    res.json({ ok: true, message: summary, workspaceId: ws.id, ...result });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/check', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const initialRun = getRunById(req.params.id);
    if (!initialRun) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const releaseControl = acquireRunControlLock(initialRun.id, '手动验收校验');
    try {
      const run = getRunById(initialRun.id);
      if (!run) {
        res.status(404).json({ error: '未找到执行记录' });
        return;
      }
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'queued') {
        res.status(409).json({ error: 'AI 正在运行或排队启动中，请等待本轮完成后再执行手动校验' });
        return;
      }
      const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
      const hasBoundWorkspaces = resolveRunWorkspaces(run).length > 0;
      const ws = hasBoundWorkspaces || rawWsId ? resolveRunTargetWorkspace(run, rawWsId) : undefined;
      if (ws) {
        assertWorkspaceWritable(ws, '手动验收校验');
      }
      const targetRepoId = ws?.repo_id || run.repo_id;
      const targetMode = ws?.workspace_mode || run.workspace_mode;
      const targetPath = ws ? getEffectiveWorkspacePath(ws) : run.worktree_path;
      const repo = getRepoById(targetRepoId);
      // P0-02: Never run check commands if the worktree was cleaned/missing or resolves outside managed worktrees!
      if (!targetPath || !fs.existsSync(targetPath)) {
        res.status(400).json({ error: '目标工作目录不存在或已被清理，无法执行校验命令' });
        return;
      }
      if (targetMode === 'worktree' && !isManagedWorktreePath(targetPath, repo?.local_path)) {
        res.status(403).json({ error: '硬护栏拦截：隔离 Worktree 路径异常，禁止在主仓库执行校验命令' });
        return;
      }
      if (targetMode === 'direct') {
        const busyDirect = hasActiveDirectRunOnRepo(targetRepoId, run.id);
        if (busyDirect) {
          res.status(409).json({
            error: `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，暂不支持执行校验命令`,
          });
          return;
        }
        if (isRepoMergeActive(targetPath)) {
          res.status(409).json({
            error: '主仓库当前正在执行本地分支合并，请等待合并完成后再执行校验命令',
          });
          return;
        }
      }
      const command =
        (typeof req.body?.command === 'string' && req.body.command.trim()) ||
        repo?.check_command ||
        '';
      if (!command) {
        res.status(400).json({ error: '未指定校验命令，请在仓库设置中配置或临时输入命令' });
        return;
      }
      const releaseCheckLock = acquireWorkspaceWriteLock(targetPath, '验收校验命令');
      let result;
      try {
        result = await runCheckCommand(targetPath, command);
      } finally {
        releaseCheckLock();
      }
      const wsPrefix = ws && isMultiWorkspaceRun(run) && ws.repo_name ? `[${ws.repo_name}] ` : '';
      recordAndEmit(run.id, {
        kind: result.exitCode === 0 ? 'command' : 'error',
        title: `${wsPrefix}手动校验 ${result.exitCode === 0 ? '通过' : '失败'} (${(result.durationMs / 1000).toFixed(1)}s)`,
        content: `$ ${command}\n${result.output.slice(0, 6000)}`,
        meta: { exitCode: result.exitCode, durationMs: result.durationMs, ...(ws ? { workspaceId: ws.id } : {}) },
      });
      res.json(result);
    } finally {
      releaseControl();
    }
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/draft-delivery', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawTarget = typeof req.body?.target === 'string' ? req.body.target.trim() : 'all';
    const target =
      rawTarget === 'commit' || rawTarget === 'comment' ? rawTarget : 'all';
    const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
    const writableGit = getWritableGitRunWorkspaces(run);

    let diffPatch = '';
    let diffFiles: Array<{ path: string; status: string; additions: number; deletions: number }> = [];

    // P2-03: Use all writable Git workspaces when drafting a run-level Yunxiao comment (covers non-Git primary + 1 Git linked too!)
    if (target === 'comment' && !rawWsId && writableGit.length >= 1) {
      const aggregated = await collectMultiWorkspaceDiff(writableGit, 'full');
      diffPatch = aggregated.diff.patch;
      diffFiles = aggregated.diff.files;
    } else if (rawWsId || resolveRunWorkspaces(run).length > 0) {
      const ws = resolveRunTargetWorkspace(run, rawWsId);
      if (target !== 'comment') {
        assertWorkspaceWritable(ws, '生成 Git Commit 草稿');
      }
      const wsGit = isWorkspaceGit(ws) && ws.access === 'write';
      if (!wsGit && target !== 'comment') {
        res.status(400).json({ error: '当前工作区运行在非 Git 目录，不支持生成 Git Commit 草稿' });
        return;
      }
      if (wsGit) {
        const diff = await getWorktreeDiff(getEffectiveWorkspacePath(ws), ws.base_branch || 'develop');
        diffPatch = diff.patch;
        diffFiles = diff.files;
      }
    } else {
      const repo = run.repo_id ? getRepoById(run.repo_id) : undefined;
      const nonGit = isNonGitRun(run, repo);
      if (nonGit && target !== 'comment') {
        res.status(400).json({ error: '当前会话运行在非 Git 目录，不支持生成 Git Commit 草稿' });
        return;
      }
      if (!nonGit) {
        const diff = await getWorktreeDiff(run.worktree_path, run.base_branch);
        diffPatch = diff.patch;
        diffFiles = diff.files;
      }
    }

    const draft = await generateDeliveryDraft({
      workitemSerial: run.workitem_serial,
      workitemSubject: run.workitem_subject,
      workitemType: run.workitem_type,
      summary: run.summary,
      diffPatch,
      files: diffFiles,
      target,
    });
    res.json({ draft });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/commit-push', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const initialRun = getRunById(req.params.id);
    if (!initialRun) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const commitMessage =
      typeof req.body?.commitMessage === 'string' ? req.body.commitMessage.trim() : '';
    const push = req.body?.push !== false;
    const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
    if (!commitMessage) {
      res.status(400).json({ error: 'Commit Message 不能为空' });
      return;
    }

    const releaseControl = acquireRunControlLock(initialRun.id, push ? '提交与推送' : '本地提交');
    try {
      const run = getRunById(initialRun.id);
      if (!run) {
        res.status(404).json({ error: '未找到执行记录' });
        return;
      }
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'queued') {
        res.status(409).json({ error: 'AI 正在运行或排队启动中，请等待本轮完成或先中止后再提交/推送' });
        return;
      }
      const integrityBlock = getCrossIntegrityBlockState(run);
      if (integrityBlock) {
        res.status(409).json({
          error: `${integrityBlock.integrityViolation}（提交/推送前请先人工核查工作区改动并点击「已核查，解除拦截」）`,
        });
        return;
      }
      const allWorkspaces = resolveRunWorkspaces(run);
      if (!rawWsId && allWorkspaces.length === 0) {
        const fallbackRepo = run.repo_id ? getRepoById(run.repo_id) : undefined;
        if (isNonGitRun(run, fallbackRepo)) {
          res.status(400).json({ error: '当前会话运行在非 Git 目录或独立测试工作区，不支持 Git 提交与推送' });
          return;
        }
      }
      const ws = resolveRunTargetWorkspace(run, rawWsId);
      assertWorkspaceWritable(ws, push ? '提交与推送' : '本地提交');
      const repo = ws.repo_id ? getRepoById(ws.repo_id) : undefined;
      if (!isWorkspaceGit(ws)) {
        res.status(400).json({ error: '当前工作区运行在非 Git 目录或独立测试工作区，不支持 Git 提交与推送' });
        return;
      }
      const wsPath = getEffectiveWorkspacePath(ws);
      // Guard ALL Git workspaces (both worktree and direct) against concurrent common-dir merges
      if (
        isRepoCommonMergeActive(wsPath) ||
        (repo?.local_path && isRepoCommonMergeActive(repo.local_path)) ||
        (ws.workspace_mode === 'direct' && isRepoMergeActive(wsPath))
      ) {
        res.status(409).json({
          error: '主仓库当前正在执行本地分支合并，请等待合并完成后再提交/推送',
        });
        return;
      }
      if (ws.workspace_mode === 'direct') {
        const busyDirect = hasActiveDirectRunOnRepo(ws.repo_id, run.id);
        if (busyDirect) {
          res.status(409).json({
            error: `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，禁止在运行期间执行提交/推送`,
          });
          return;
        }
      }

      const releaseSharedMeta = acquireRepoSharedMetaOp(
        wsPath,
        push ? '提交与推送' : '本地提交'
      );
      let releaseCommitLock: (() => void) | null = null;
      let result;
      try {
        releaseCommitLock = acquireWorkspaceWriteLock(wsPath, '提交与推送');
        await assertWorktreeBranchMatch(wsPath, ws.branch_name, {
          requireWritable: true,
          actionLabel: push ? '提交与推送' : '本地提交',
          branchRules: repo,
          expectedRepoIdentity: ws.repo_common_dir || undefined,
        });
        result = await commitAndPushWorktree(
          wsPath,
          ws.branch_name,
          commitMessage,
          push,
          repo
        );
      } finally {
        releaseCommitLock?.();
        releaseSharedMeta();
      }
      // Persist any legacy event-reconstructed cross-review checkpoint to SQLite BEFORE appending
      // delivery events (both local-only commit and push), so a crash or reverse-scan never drops it.
      if (!run.cross_state) {
        const legacyCp = getResumableCrossCheckpoint(run);
        if (legacyCp) {
          updateAndBroadcastRun(run.id, { cross_state: JSON.stringify(legacyCp) });
        }
      }
      const deliveredHeadOid = push
        ? result.pushedHeadSha || (await getGitHeadOid(wsPath).catch(() => ''))
        : '';
      if (push) {
        updateRunWorkspace(run.id, ws.id, {
          delivery_status: 'pushed',
          delivered_head_oid: deliveredHeadOid,
        });
      } else if (result.committed) {
        updateRunWorkspace(run.id, ws.id, {
          delivery_status: 'local_committed',
          delivered_head_oid: '',
        });
      }
      const wsPrefix = isMultiWorkspaceRun(run) && ws.repo_name ? `[${ws.repo_name}] ` : '';
      const commitEventTitle = push
        ? result.committed
          ? `${wsPrefix}已提交并推送分支 ${ws.branch_name}`
          : `${wsPrefix}已推送分支 ${ws.branch_name}（无新增本地提交）`
        : result.committed
          ? `${wsPrefix}已本地提交 ${result.commitHash}`
          : `${wsPrefix}本地工作区无新增改动（保持提交 ${result.commitHash}）`;
      recordAndEmit(run.id, {
        kind: 'system',
        title: commitEventTitle,
        content: `${commitMessage}\n${result.output}`,
        meta: { ...(result as unknown as Record<string, unknown>), workspaceId: ws.id, repoName: ws.repo_name },
      });
      const latestAfter = getRunById(run.id);
      if (latestAfter) {
        if (
          push &&
          latestAfter.status !== 'running' &&
          latestAfter.status !== 'queued' &&
          (await computeShouldAutoCompleteRun(latestAfter, {
            workspaceId: ws.id,
            status: 'pushed',
            deliveredHeadOid,
          }))
        ) {
          updateAndBroadcastRun(run.id, { status: 'completed' });
        } else {
          updateAndBroadcastRun(run.id, {}, { preserveUpdatedAt: true });
        }
      }
      res.json({ ...result, workspaceId: ws.id, repoName: ws.repo_name });
    } finally {
      releaseControl();
    }
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/merge-local', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const initialRun = getRunById(req.params.id);
    if (!initialRun) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
    const releaseControl = acquireRunControlLock(initialRun.id, '本地分支合并');
    try {
      if (isServerShuttingDown()) {
        res.status(503).json({ error: '服务正在关闭或重启，请稍后再执行分支合并' });
        return;
      }
      assertUpdateIdle();
      const run = getRunById(initialRun.id);
      if (!run) {
        res.status(404).json({ error: '未找到执行记录' });
        return;
      }
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'queued') {
        res.status(400).json({ error: 'AI 正在运行或排队中，请等待本轮完成或先中止后再执行分支合并' });
        return;
      }
      const integrityBlock = getCrossIntegrityBlockState(run);
      if (integrityBlock) {
        res.status(409).json({
          error: `${integrityBlock.integrityViolation}（合并分支前请先人工核查工作区改动并点击「已核查，解除拦截」）`,
        });
        return;
      }
      const allWorkspaces = resolveRunWorkspaces(run);
      if (!rawWsId && allWorkspaces.length === 0) {
        const fallbackRepo = getRepoById(run.repo_id);
        res.status(400).json({
          error: !fallbackRepo
            ? '未找到关联本地仓库'
            : '当前会话运行在非 Git 目录或独立测试工作区，不支持本地分支合并',
        });
        return;
      }
      const ws = resolveRunTargetWorkspace(run, rawWsId);
      assertWorkspaceWritable(ws, '本地分支合并');
      const repo = getRepoById(ws.repo_id);
      if (!repo || !isWorkspaceGit(ws)) {
        res.status(400).json({
          error: !repo ? '未找到关联本地仓库' : '当前工作区运行在非 Git 目录或独立测试工作区，不支持本地分支合并',
        });
        return;
      }
      const wsPath = getEffectiveWorkspacePath(ws);
      // Synchronously reserve pending merge BEFORE any async pre-checks so updater / repo-delete / sibling ops cannot slip in
      const initialWorktreeExists = Boolean(wsPath && fs.existsSync(wsPath));
      const releasePendingMerge = acquirePendingRepoMerge(repo.id, repo.local_path);
      try {
        const busyDirect = hasActiveDirectRunOnRepo(repo.id);
        if (busyDirect) {
          res.status(409).json({
            error: `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，禁止在运行期间切换/合并分支`,
          });
          return;
        }
        // Verify stable repository identity fingerprint (commonDir + root commit SHA).
        // Fail closed if identity mismatches OR if a legacy run has neither persisted fingerprint nor live worktree!
        const repoIdentity = await getRepoIdentityFingerprint(repo.local_path);
        if (!repoIdentity) {
          res.status(409).json({ error: '无法核验目标本地仓库的 Git 身份指纹，已拒绝执行本地合并' });
          return;
        }
        const worktreeExists = Boolean(wsPath && fs.existsSync(wsPath));
        if (ws.repo_common_dir) {
          const identityMatches = await matchesRepoIdentityFingerprint(
            ws.repo_common_dir,
            repo.local_path
          );
          if (!identityMatches) {
            res.status(409).json({
              error: '历史运行记录绑定的 Git 仓库身份指纹与当前仓库不一致，已拒绝合并以防污染其他仓库',
            });
            return;
          }
        } else if (!worktreeExists) {
          res.status(409).json({
            error: '该历史运行记录缺少仓库身份指纹且工作目录已清理，无法核验目标仓库归属，已拒绝自动合并与推送',
          });
          return;
        }
        if (worktreeExists) {
          const wtIdentity = await getRepoIdentityFingerprint(wsPath);
          if (!wtIdentity || wtIdentity !== repoIdentity) {
            res.status(409).json({
              error: '历史运行目录与当前仓库配置指向不同的 Git 仓库，已拒绝合并以防污染目标仓库',
            });
            return;
          }
        }
        const rawSource =
          typeof req.body?.sourceBranch === 'string' && req.body.sourceBranch.trim()
            ? req.body.sourceBranch.trim()
            : ws.branch_name;
        const sourceBranch = normalizeBranchName(rawSource);
        if (!sourceBranch || normalizeBranchName(sourceBranch) !== sourceBranch) {
          res.status(400).json({ error: `源分支名称无效或包含重复/歧义前缀："${rawSource}"` });
          return;
        }
        const runBranch = normalizeBranchName(ws.branch_name || '');
        const rawTarget =
          typeof req.body?.targetBranch === 'string' && req.body.targetBranch.trim()
            ? req.body.targetBranch.trim()
            : ws.base_branch;
        const targetBranch = normalizeBranchName(rawTarget);
        if (!targetBranch || normalizeBranchName(targetBranch) !== targetBranch) {
          res.status(400).json({ error: `目标分支名称无效或包含重复/歧义前缀："${rawTarget}"` });
          return;
        }
        const pushTarget = req.body?.pushTarget === true || req.body?.pushBase === true;
        const allowReleaseTarget = req.body?.allowReleaseTarget === true;
        const isRunSourceBranch = Boolean(runBranch && sourceBranch === runBranch);
        if (isRunSourceBranch && initialWorktreeExists && !worktreeExists) {
          res.status(409).json({
            error: `源任务工作区目录在检查期间消失或无法访问，已中止合并：\n${wsPath}`,
          });
          return;
        }

        assertUpdateIdle();

        const result = await mergeBranchesLocal({
          repoLocalPath: repo.local_path,
          sourceBranch,
          targetBranch,
          pushTarget,
          allowReleaseTarget,
          sourceWorktreePath: isRunSourceBranch && worktreeExists ? wsPath : undefined,
          requireSourceWorktree: isRunSourceBranch && worktreeExists,
          expectedRunId: run.id,
          skipAutoRebase: Boolean(ws.mr_url),
          branchRules: repo,
          beforeMutateGuard: () => {
            if (isServerShuttingDown()) {
              throw Object.assign(new Error('服务正在关闭或重启，已取消本次分支合并'), { status: 503 });
            }
            assertUpdateIdle();
            if (!getRepoById(repo.id)) {
              throw Object.assign(new Error('关联本地仓库配置已被删除，已取消本次分支合并'), { status: 409 });
            }
          },
        });
        const wsPrefix = isMultiWorkspaceRun(run) && ws.repo_name ? `[${ws.repo_name}] ` : '';
        const eventTitle =
          result.pushStatus === 'unknown'
            ? `${wsPrefix}${result.localMerged ? '已本地合并' : '本地合并已保留'} ${result.sourceBranch} → ${result.targetBranch}，推送结果待确认`
            : result.pushStatus === 'failed'
              ? `${wsPrefix}${result.localMerged ? '已本地合并' : '本地合并已保留'} ${result.sourceBranch} → ${result.targetBranch}，但推送失败`
              : result.strategy === 'push-only'
                ? result.alreadyDelivered
                  ? `${wsPrefix}远程 ${result.targetBranch} 已包含 ${result.sourceBranch}，无需重复推送`
                  : `${wsPrefix}已补推 ${result.targetBranch}（含 ${result.sourceBranch}）`
                : `${wsPrefix}已本地合并 ${result.sourceBranch} → ${result.targetBranch}${result.pushed ? ' 并推送' : ''}`;
        const eventContentParts = [result.output];
        if (result.warnings && result.warnings.length > 0) {
          eventContentParts.push(result.warnings.map((w) => `⚠️ ${w}`).join('\n'));
        }
        try {
          if (!run.cross_state) {
            const legacyCp = getResumableCrossCheckpoint(run);
            if (legacyCp) {
              updateAndBroadcastRun(run.id, { cross_state: JSON.stringify(legacyCp) });
            }
          }
          const mergedTaskBranch = Boolean(ws.branch_name) && result.sourceBranch === ws.branch_name;
          let mergedDeliveredHeadOid = '';
          let liveSourceHeadOid = '';
          if (mergedTaskBranch && result.pushStatus !== 'failed' && result.pushStatus !== 'unknown') {
            if (worktreeExists && wsPath) {
              liveSourceHeadOid = await getGitHeadOid(wsPath).catch(() => '');
            } else if (repo?.local_path && fs.existsSync(repo.local_path)) {
              const branchRefRes = await runGit(
                repo.local_path,
                ['rev-parse', '--verify', '--quiet', `refs/heads/${result.sourceBranch}`],
                6_000
              ).catch(() => null);
              if (branchRefRes && branchRefRes.exitCode === 0 && branchRefRes.stdout.trim()) {
                liveSourceHeadOid = branchRefRes.stdout.trim();
              }
            }
            // Pi P1-02: Always record the EXACT merged commit SHA (`result.sourceSha`) rather than
            // blindly trusting live HEAD, so a concurrent external commit pushed to the source branch
            // during merge is never falsely marked as delivered or auto-completed.
            const exactMergedSha = typeof result.sourceSha === 'string' ? result.sourceSha.trim() : '';
            mergedDeliveredHeadOid = exactMergedSha || liveSourceHeadOid || ws.delivered_head_oid || '';
            const driftedDuringMerge = Boolean(
              exactMergedSha && liveSourceHeadOid && liveSourceHeadOid !== exactMergedSha
            );
            if (driftedDuringMerge) {
              const driftWarning = `源分支 ${result.sourceBranch} 在合并期间新增了提交（本次已合并 ${exactMergedSha.slice(0, 7)}，当前 HEAD ${liveSourceHeadOid.slice(0, 7)}），会话已保留未完成状态，请核对新提交后再决定是否继续交付。`;
              result.warnings = [...(result.warnings || []), driftWarning];
              eventContentParts.push(`⚠️ ${driftWarning}`);
            }
            // Pi P1-06: When the source branch advanced past `exactMergedSha`, do NOT persist
            // `delivery_status: 'merged'` — otherwise a cleaned-up worktree would be treated as
            // settled when another workspace in a multi-repo run is delivered later!
            updateRunWorkspace(run.id, ws.id, {
              delivery_status: driftedDuringMerge ? 'pending' : 'merged',
              delivered_head_oid: mergedDeliveredHeadOid,
            });
          }
          const sourceHeadDrifted = Boolean(
            typeof result.sourceSha === 'string' &&
              result.sourceSha.trim() &&
              liveSourceHeadOid &&
              liveSourceHeadOid !== result.sourceSha.trim()
          );
          recordAndEmit(run.id, {
            kind: 'system',
            title: eventTitle,
            content: eventContentParts.filter(Boolean).join('\n'),
            meta: { ...(result as unknown as Record<string, unknown>), workspaceId: ws.id, repoName: ws.repo_name },
          });
          const latestRun = getRunById(run.id);
          const allowedToComplete =
            latestRun &&
            (latestRun.status === 'waiting_review' ||
              latestRun.status === 'failed' ||
              latestRun.status === 'aborted');
          if (
            mergedTaskBranch &&
            !sourceHeadDrifted &&
            allowedToComplete &&
            result.pushStatus !== 'failed' &&
            result.pushStatus !== 'unknown' &&
            (await computeShouldAutoCompleteRun(latestRun, {
              workspaceId: ws.id,
              status: 'merged',
              deliveredHeadOid: mergedDeliveredHeadOid,
            }))
          ) {
            updateAndBroadcastRun(run.id, { status: 'completed' });
          } else {
            updateAndBroadcastRun(run.id, {}, { preserveUpdatedAt: true });
          }
        } catch (persistErr) {
          // Never mask an already-completed Git merge/push behind a post-merge DB write error
          const msg = persistErr instanceof Error ? persistErr.message : String(persistErr);
          console.warn('[codeup-auto] Failed to record merge event or update run status:', msg);
          result.warnings = [
            ...(result.warnings || []),
            `Git 操作已完成，但写入本地运行记录/状态失败（${msg}），请刷新页面核对。`,
          ];
          result.warningCodes = [...(result.warningCodes || []), 'RECORD_PERSIST_FAILED'];
        }
        res.json({ ...result, workspaceId: ws.id, repoName: ws.repo_name });
      } finally {
        releasePendingMerge();
      }
    } finally {
      releaseControl();
    }
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/create-mr', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const initialRun = getRunById(req.params.id);
    if (!initialRun) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
    const releaseControl = acquireRunControlLock(initialRun.id, '创建合并请求');
    const releaseExternalWrite = beginExternalWrite();
    try {
      const run = getRunById(initialRun.id);
      if (!run) {
        res.status(404).json({ error: '未找到执行记录' });
        return;
      }
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'queued') {
        res.status(400).json({ error: 'AI 正在运行中，请等待本轮完成或先中止后再创建 MR' });
        return;
      }
      const integrityBlock = getCrossIntegrityBlockState(run);
      if (integrityBlock) {
        res.status(409).json({
          error: `${integrityBlock.integrityViolation}（创建 MR 前请先人工核查工作区改动并点击「已核查，解除拦截」）`,
        });
        return;
      }
      const allWorkspaces = resolveRunWorkspaces(run);
      if (!rawWsId && allWorkspaces.length === 0) {
        res.status(400).json({ error: '当前会话运行在非 Git 目录或独立测试工作区，不支持创建 MR' });
        return;
      }
      const ws = resolveRunTargetWorkspace(run, rawWsId);
      assertWorkspaceWritable(ws, '创建合并请求');
      const repo = getRepoById(ws.repo_id);
      if (!isWorkspaceGit(ws)) {
        res.status(400).json({ error: '当前工作区运行在非 Git 目录或独立测试工作区，不支持创建 MR' });
        return;
      }
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
      const sourceBranch =
        typeof req.body?.sourceBranch === 'string' && req.body.sourceBranch.trim()
          ? req.body.sourceBranch.trim()
          : ws.branch_name;
      const targetBranch =
        typeof req.body?.targetBranch === 'string' && req.body.targetBranch.trim()
          ? req.body.targetBranch.trim()
          : ws.base_branch;
      if (!sourceBranch || !isSafeBranchName(sourceBranch) || !targetBranch || !isSafeBranchName(targetBranch)) {
        res.status(400).json({ error: '源分支或目标分支名称无效' });
        return;
      }
      const reqCodeupRepoId =
        typeof req.body?.codeupRepoId === 'string' ? req.body.codeupRepoId.trim() : '';
      const boundCodeupRepoId = (repo?.codeup_repo_id || '').trim();
      // P1-03: Prevent cross-repo MR creation mismatching the selected workspace's bound remote repository!
      if (boundCodeupRepoId && reqCodeupRepoId && reqCodeupRepoId !== boundCodeupRepoId) {
        res.status(400).json({
          error: `安全拦截：所选工作区「${ws.repo_name}」已绑定 Codeup 仓库 ${boundCodeupRepoId}，禁止向其他仓库（${reqCodeupRepoId}）创建 MR`,
        });
        return;
      }
      const codeupRepoId = boundCodeupRepoId || reqCodeupRepoId;
      if (codeupRepoId) {
        const conflictingWs = allWorkspaces.find((other) => {
          if (other.id === ws.id) return false;
          const otherRepo = getRepoById(other.repo_id);
          return Boolean(otherRepo?.codeup_repo_id && otherRepo.codeup_repo_id.trim() === codeupRepoId);
        });
        if (conflictingWs) {
          res.status(400).json({
            error: `安全拦截：目标 Codeup 仓库 ${codeupRepoId} 属于另一工作区「${conflictingWs.repo_name}」，请切换到对应可写工作区后再创建 MR`,
          });
          return;
        }
      }

      const expectedProfileId =
        typeof req.body?.expectedProfileId === 'string' ? req.body.expectedProfileId.trim() : undefined;
      const expectedOrgId =
        typeof req.body?.expectedOrgId === 'string' ? req.body.expectedOrgId.trim() : undefined;
      const expectedUserId =
        typeof req.body?.expectedUserId === 'string' ? req.body.expectedUserId.trim() : undefined;

      const mr = await createCodeupChangeRequest(
        {
          codeupRepoId,
          sourceBranch,
          targetBranch,
          title: title || `[${run.workitem_serial}] ${run.workitem_subject}`,
          description: description || run.summary,
          workitemId: run.workitem_id,
        },
        {
          ...(expectedProfileId ? { expectedProfileId } : {}),
          ...(expectedOrgId ? { expectedOrgId } : {}),
          ...(expectedUserId ? { expectedUserId } : {}),
          requireExpectedIdentity: true,
        }
      );

      const latestRun = getRunById(run.id) || run;
      const stillIdle = !isRunActive(run.id) && latestRun.status !== 'running' && latestRun.status !== 'queued';
      const legacyCp = !latestRun.cross_state ? getResumableCrossCheckpoint(latestRun) : null;
      const isTaskBranchMr = Boolean(ws.branch_name) && sourceBranch === ws.branch_name;
      let verifiedMrRemoteSha = '';
      if (isTaskBranchMr) {
        const wsPathForHead = getEffectiveWorkspacePath(ws);
        const gitProbeDir =
          wsPathForHead && fs.existsSync(wsPathForHead)
            ? wsPathForHead
            : repo?.local_path && fs.existsSync(repo.local_path)
              ? repo.local_path
              : '';
        // Prefer the real commit SHA returned by Codeup MR API; otherwise query LIVE `origin` via
        // `git ls-remote` ONLY when the effective `origin` URL (after Git insteadOf expansion) is
        // structurally matched to the exact Codeup repository (host + full path).
        if (mr.sourceCommitSha) {
          verifiedMrRemoteSha = mr.sourceCommitSha;
        } else if (gitProbeDir) {
          // Use `git remote get-url origin` so Git `url.<base>.insteadOf` rewrites are resolved faithfully
          const originUrlRes = await runGit(
            gitProbeDir,
            ['remote', 'get-url', 'origin'],
            4_000
          ).catch(() => null);
          const rawOrigin = originUrlRes?.exitCode === 0 ? originUrlRes.stdout.trim() : '';
          if (rawOrigin) {
            const rawMrObj =
              mr.raw && typeof mr.raw === 'object' ? (mr.raw as Record<string, unknown>) : null;
            const rawRepoObj =
              rawMrObj?.repository && typeof rawMrObj.repository === 'object'
                ? (rawMrObj.repository as Record<string, unknown>)
                : null;
            const trustedRepoUrls: string[] = [];
            for (const candidate of [
              rawMrObj?.httpUrlToRepo,
              rawMrObj?.sshUrlToRepo,
              rawRepoObj?.httpUrlToRepo,
              rawRepoObj?.sshUrlToRepo,
              rawRepoObj?.webUrl,
            ]) {
              if (typeof candidate === 'string' && candidate.trim()) {
                trustedRepoUrls.push(candidate.trim());
              }
            }
            const trustedPathWithNamespace = String(
              rawMrObj?.pathWithNamespace || rawRepoObj?.pathWithNamespace || ''
            ).trim();

            let originMatchesTargetRepo = doesOriginMatchCodeupRepoTarget({
              originUrl: rawOrigin,
              codeupRepoId,
              mrWebUrl: mr.webUrl,
              trustedRepoUrls,
              trustedPathWithNamespace,
            });
            // For numeric Codeup repo IDs where `mr.webUrl` didn't already confirm the match,
            // fetch authoritative repository metadata from Codeup API; if unavailable, fail closed.
            if (!originMatchesTargetRepo && !codeupRepoId.includes('/')) {
              const repoMeta = await getCodeupRepositoryIdentity(codeupRepoId).catch(() => null);
              if (repoMeta) {
                originMatchesTargetRepo = doesOriginMatchCodeupRepoTarget({
                  originUrl: rawOrigin,
                  codeupRepoId,
                  mrWebUrl: mr.webUrl,
                  trustedRepoUrls: [...trustedRepoUrls, ...repoMeta.urls],
                  trustedPathWithNamespace: trustedPathWithNamespace || repoMeta.pathWithNamespace,
                });
              }
            }
            if (originMatchesTargetRepo) {
              const remoteProbe = await queryRemoteRefExact(
                gitProbeDir,
                `refs/heads/${sourceBranch}`,
                12_000
              ).catch(() => null);
              if (remoteProbe?.state === 'exists' && remoteProbe.sha) {
                verifiedMrRemoteSha = remoteProbe.sha;
              }
            }
          }
        }
        // Fail closed persistently: NEVER inherit a stale pre-existing `ws.delivered_head_oid` when
        // the live MR source commit SHA could not be verified, so subsequent deliveries in other
        // workspaces cannot falsely auto-complete the whole run.
        updateRunWorkspace(run.id, ws.id, {
          mr_url: mr.webUrl,
          delivery_status: 'mr_created',
          delivered_head_oid: verifiedMrRemoteSha || '',
        });
      }
      const refreshedRun = getRunById(run.id) || latestRun;
      // Only allow auto-completing the run when the live remote SHA of the MR source branch was actually verified.
      const shouldComplete =
        isTaskBranchMr &&
        Boolean(verifiedMrRemoteSha) &&
        stillIdle &&
        (await computeShouldAutoCompleteRun(refreshedRun, {
          workspaceId: ws.id,
          status: 'mr_created',
          deliveredHeadOid: verifiedMrRemoteSha,
          remoteVerified: true,
        }));
      updateAndBroadcastRun(run.id, {
        ...(isTaskBranchMr && ws.role === 'primary' ? { mr_url: mr.webUrl } : {}),
        ...(shouldComplete ? { status: 'completed' } : {}),
        ...(legacyCp ? { cross_state: JSON.stringify(legacyCp) } : {}),
      });
      const wsPrefix = isMultiWorkspaceRun(run) && ws.repo_name ? `[${ws.repo_name}] ` : '';
      recordAndEmit(run.id, {
        kind: 'system',
        title: `${wsPrefix}已创建 Codeup MR (${sourceBranch} → ${targetBranch})`,
        content: mr.webUrl || JSON.stringify(mr.raw),
        meta: { ...(mr as unknown as Record<string, unknown>), workspaceId: ws.id, repoName: ws.repo_name },
      });
      res.json({ mr, workspaceId: ws.id, repoName: ws.repo_name });
    } finally {
      releaseExternalWrite();
      releaseControl();
    }
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/cleanup-completed', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const requestedIds = Array.isArray(req.body?.runIds)
      ? new Set(
          (req.body.runIds as unknown[]).filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0
          )
        )
      : null;

    const runs = listRunsWithWorktree();
    let cleaned = 0;
    let skippedProtected = 0;
    const skippedReasons = { dirty: 0, resumable: 0, queued: 0 };
    for (const run of runs) {
      if (requestedIds && !requestedIds.has(run.id)) continue;
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'waiting_review') {
        continue;
      }
      const workspaces = listRunWorkspaces(run.id);
      const targets: Array<{ worktreePath: string; workspaceId?: string }> =
        workspaces.length > 0
          ? workspaces
              .filter((w) => w.access === 'write' && w.workspace_mode !== 'direct' && w.worktree_path)
              .map((w) => ({ worktreePath: w.worktree_path, workspaceId: w.id }))
          : run.workspace_mode !== 'direct' && run.worktree_path
            ? [{ worktreePath: run.worktree_path }]
            : [];
      for (const target of targets) {
        assertUpdateIdle();
        const resItem = await tryBatchCleanupWorktree({
          worktreePath: target.worktreePath,
          runId: run.id,
          workspaceId: target.workspaceId,
        });
        if (resItem.removed) {
          cleaned++;
        } else if (resItem.reason && resItem.reason !== 'active') {
          skippedProtected++;
          if (resItem.reason === 'dirty' || resItem.reason === 'git_error') skippedReasons.dirty++;
          else if (resItem.reason === 'resumable') skippedReasons.resumable++;
          else if (resItem.reason === 'queued') skippedReasons.queued++;
        }
      }
    }
    res.json({ ok: true, cleaned, skippedProtected, skippedReasons });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/open', (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const target = req.body?.target;
    if (target !== 'vscode' && target !== 'explorer' && target !== 'terminal') {
      res.status(400).json({ error: '无效的打开目标，支持 vscode / explorer / terminal' });
      return;
    }
    const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
    if (target === 'vscode' && !rawWsId && isMultiWorkspaceRun(run)) {
      const wsFile = generateRunVsCodeWorkspaceFile(run);
      const result = openWorktreeExternally(wsFile, 'vscode');
      res.json({ ok: true, target, multiRoot: true, ...result });
      return;
    }
    if (rawWsId) {
      const ws = resolveRunTargetWorkspace(run, rawWsId);
      const result = openWorktreeExternally(getEffectiveWorkspacePath(ws), target);
      res.json({ ok: true, target, workspaceId: ws.id, ...result });
      return;
    }
    const fallbackPath =
      isMultiWorkspaceRun(run) && run.workspace_root_path && fs.existsSync(run.workspace_root_path)
        ? run.workspace_root_path
        : run.worktree_path;
    const result = openWorktreeExternally(fallbackPath, target);
    res.json({ ok: true, target, ...result });
  } catch (err) {
    next(err);
  }
});

function buildRunLocalFileGuardParams(
  run: ReturnType<typeof getRunById> & object,
  repoLocalPath?: string
): {
  worktreePath: string;
  repoLocalPath?: string;
  extraWorkspaceRoots: string[];
  blockedRoots: string[];
} {
  const strictRoots = resolveStrictRunScreenshotRoots(run, repoLocalPath);
  const blockedRoots = strictRoots.blockedWorkspaceDirs.filter((b) => {
    if (
      isLexicalPathInsideRoot(b, WORKTREES_DIR) ||
      isPathInsideRoot(b, WORKTREES_DIR) ||
      isLexicalPathInsideRoot(b, RUN_ASSETS_DIR) ||
      isPathInsideRoot(b, RUN_ASSETS_DIR)
    ) {
      return true;
    }
    try {
      return fs.lstatSync(b).isSymbolicLink();
    } catch {
      return false;
    }
  });
  return {
    worktreePath: strictRoots.worktreeRoot || '',
    // P0-02: Never fall back to main repo when a worktree run was cleaned!
    repoLocalPath: run.workspace_mode === 'direct' ? repoLocalPath : undefined,
    extraWorkspaceRoots: strictRoots.workspaceRoots,
    blockedRoots,
  };
}

runsRouter.get('/:id/local-image', (req, res, next) => {
  try {
    const fetchSite =
      typeof req.headers['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].trim().toLowerCase()
        : '';
    if (fetchSite === 'cross-site') {
      res.status(403).json({ error: '禁止跨站读取本机截图资源' });
      return;
    }
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawHref = typeof req.query.path === 'string' ? req.query.path : '';
    const repo = getRepoById(run.repo_id);
    const guardParams = buildRunLocalFileGuardParams(run, repo?.local_path);
    const resolved = resolveAllowedRunLocalFile({
      runId: run.id,
      ...guardParams,
      rawHref,
      kind: 'image',
    });
    if (!resolved.ok) {
      res.status(resolved.status).json({ error: resolved.error });
      return;
    }
    res.setHeader('Content-Type', resolved.file.mimeType || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'private, max-age=60');
    // Paths under `.data/worktrees`, `.data/run-assets`, `.gemini`, etc. contain dot-prefixed segments;
    // security checks were already enforced by `resolveAllowedRunLocalFile`, so allow dotfiles here.
    res.sendFile(resolved.file.filePath, { dotfiles: 'allow' });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/open-file', (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawHref = typeof req.body?.path === 'string' ? req.body.path : '';
    const repo = getRepoById(run.repo_id);
    const guardParams = buildRunLocalFileGuardParams(run, repo?.local_path);
    const resolved = resolveAllowedRunLocalFile({
      runId: run.id,
      ...guardParams,
      rawHref,
      kind: 'code',
    });
    if (!resolved.ok) {
      res.status(resolved.status).json({ error: resolved.error });
      return;
    }
    const result = openFileInEditor(resolved.file.filePath, resolved.file.line, resolved.file.col);
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/revert-file', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const initialRun = getRunById(req.params.id);
    if (!initialRun) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const filePath = typeof req.body?.filePath === 'string' ? req.body.filePath : '';
    const oldPath = typeof req.body?.oldPath === 'string' ? req.body.oldPath : '';
    const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
    if (!filePath.trim()) {
      res.status(400).json({ error: '缺少 filePath' });
      return;
    }
    const releaseControl = acquireRunControlLock(initialRun.id, '单文件撤销');
    try {
      const run = getRunById(initialRun.id);
      if (!run) {
        res.status(404).json({ error: '未找到执行记录' });
        return;
      }
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'queued') {
        res.status(409).json({ error: 'AI 正在运行或排队启动中，请等待完成或中止后再撤销文件' });
        return;
      }
      const allWorkspaces = resolveRunWorkspaces(run);
      if (!rawWsId && allWorkspaces.length === 0) {
        res.status(400).json({ error: '当前会话运行在非 Git 目录，不支持 Git 单文件撤销' });
        return;
      }
      const ws = resolveRunTargetWorkspace(run, rawWsId);
      assertWorkspaceWritable(ws, '单文件撤销');
      const revertRepo = ws.repo_id ? getRepoById(ws.repo_id) : undefined;
      if (!isWorkspaceGit(ws)) {
        res.status(400).json({ error: '当前工作区运行在非 Git 目录，不支持 Git 单文件撤销' });
        return;
      }
      const wsPath = getEffectiveWorkspacePath(ws);
      if (ws.workspace_mode === 'direct') {
        const busyDirect = hasActiveDirectRunOnRepo(ws.repo_id, run.id);
        if (busyDirect) {
          res.status(409).json({
            error: `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，禁止在运行期间撤销文件`,
          });
          return;
        }
        if (isRepoMergeActive(wsPath)) {
          res.status(409).json({
            error: '主仓库当前正在执行分支合并，请等待合并完成后再撤销文件',
          });
          return;
        }
      }
      const releaseRevertLock = acquireWorkspaceWriteLock(wsPath, '单文件撤销');
      let result;
      try {
        try {
          await assertWorktreeBranchMatch(wsPath, ws.branch_name, {
            requireWritable: true,
            actionLabel: '单文件撤销',
            branchRules: revertRepo,
            expectedRepoIdentity: ws.repo_common_dir || undefined,
          });
        } catch (err) {
          const status =
            typeof (err as { status?: unknown })?.status === 'number'
              ? (err as { status: number }).status
              : 400;
          res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
        result = await revertWorktreeFile(wsPath, filePath, oldPath || undefined);
      } finally {
        releaseRevertLock();
      }
      const wsPrefix = isMultiWorkspaceRun(run) && ws.repo_name ? `[${ws.repo_name}] ` : '';
      recordAndEmit(run.id, {
        kind: 'system',
        title:
          result.action === 'deleted'
            ? `${wsPrefix}已删除新增文件 ${result.filePath}`
            : `${wsPrefix}已撤销文件改动 ${result.filePath}`,
        content: `操作路径：${result.filePath}`,
        meta: { ...(result as unknown as Record<string, unknown>), workspaceId: ws.id, repoName: ws.repo_name },
      });
      res.json({ ok: true, ...result, workspaceId: ws.id });
    } finally {
      releaseControl();
    }
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/review-diff', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    if (getWritableGitRunWorkspaces(run).length === 0) {
      res.status(400).json({ error: '当前会话运行在非 Git 目录或独立测试工作区，无 Git Diff 可供双 AI 互审' });
      return;
    }
    const rawReviewRunner = typeof req.body?.runner === 'string' ? req.body.runner.trim() : '';
    const reviewerRunner = (
      ['agy', 'codex', 'claude', 'pi'].includes(rawReviewRunner)
        ? rawReviewRunner
        : run.runner === 'agy'
          ? 'codex'
          : 'agy'
    ) as RunnerType;
    let reviewerModel: string | undefined;
    let reviewerEffort: string | undefined;
    try {
      reviewerModel = validateOptionalCliArg('审查模型名称', req.body?.model);
      reviewerEffort = validateOptionalCliArg('审查思考强度', req.body?.effort);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const autoFix = req.body?.autoFix === true;
    const untilPass = autoFix && req.body?.untilPass === true;
    const maxFixRounds =
      typeof req.body?.maxFixRounds === 'number' ? req.body.maxFixRounds : undefined;
    const customPrompt =
      typeof req.body?.customPrompt === 'string' ? req.body.customPrompt.trim() : undefined;
    const reviewScope =
      req.body?.reviewScope === 'uncommitted' ? 'uncommitted' : 'full';
    let reviewExecutionMode: 'verify' | 'static' = 'verify';
    if (req.body?.reviewExecutionMode !== undefined) {
      if (req.body.reviewExecutionMode !== 'verify' && req.body.reviewExecutionMode !== 'static') {
        res.status(400).json({ error: 'reviewExecutionMode 参数无效（仅允许 verify 或 static）' });
        return;
      }
      reviewExecutionMode = req.body.reviewExecutionMode;
    }

    const result = await startCrossReviewSession({
      runId: run.id,
      reviewerRunner,
      reviewerModel,
      reviewerEffort,
      autoFix,
      untilPass,
      maxFixRounds,
      customPrompt,
      reviewScope,
      reviewExecutionMode,
    });

    res.json({
      ok: true,
      run: sanitizeRunForClient(result.run),
      crossSessionId: result.crossSessionId,
    });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/review-diff/resume', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const integrityBlock = getCrossIntegrityBlockState(run);
    if (integrityBlock) {
      res.status(409).json({
        error: `上次实测审查触发了工作区只读护栏拦截，禁止直接断点续跑。请先人工核查工作区改动后再解除拦截。\n${integrityBlock.integrityViolation}`,
      });
      return;
    }
    if (getWritableGitRunWorkspaces(run).length === 0) {
      res.status(400).json({ error: '当前会话运行在非 Git 目录或独立测试工作区，无 Git Diff 可供双 AI 互审' });
      return;
    }
    const result = await resumeCrossReviewSession(run.id);
    res.json({
      ok: true,
      run: sanitizeRunForClient(result.run),
      crossSessionId: result.crossSessionId,
    });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/review-diff/interject', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const userImageFiles = Array.isArray(req.body?.userImageFiles)
      ? req.body.userImageFiles.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    const interruptCurrent = req.body?.interruptCurrent === true;
    const result = interjectCrossReviewSession({
      runId: run.id,
      message,
      userImageFiles,
      interruptCurrent,
    });
    res.json({ ok: true, ...result, run: sanitizeRunForClient(result.run) });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/review-diff/acknowledge-integrity', (req, res, next) => {
  try {
    assertUpdateIdle();
    const releaseControl = acquireRunControlLock(req.params.id, '解除完整性护栏拦截');
    try {
      const run = getRunById(req.params.id);
      if (!run) {
        res.status(404).json({ error: '未找到执行记录' });
        return;
      }
      if (isRunActive(run.id) || run.status === 'running') {
        res.status(409).json({ error: '任务当前正在运行中，请等待结束后再操作' });
        return;
      }
      // P1-03: Inspect persisted integrity block directly (works even after worktree cleanup!)
      const block = getCrossIntegrityBlockState(run);
      if (!block) {
        res.json({ ok: true, run: sanitizeRunForClient(run) });
        return;
      }
      const nextStatus = run.status === 'failed' ? 'waiting_review' : run.status;
      const updated = updateAndBroadcastRun(run.id, {
        cross_state: '',
        status: nextStatus,
        error_message: '',
      });
      recordAndEmit(run.id, {
        kind: 'system',
        title: '人工已核查工作区并解除完整性护栏拦截',
        content: '开发者已确认人工核查现场（未自动还原文件），现可继续普通追问或重新发起双 AI 互审。',
        meta: {
          isCrossDialogue: true,
          ...(block.crossSessionId ? { crossSessionId: block.crossSessionId } : {}),
          integrityAcknowledged: true,
        },
      });
      res.json({ ok: true, run: sanitizeRunForClient(updated || run) });
    } finally {
      releaseControl();
    }
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/cleanup', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const initialRun = getRunById(req.params.id);
    if (!initialRun) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawWsId = parseOptionalWorkspaceId(req.body?.workspaceId) || '';
    const releaseControl = acquireRunControlLock(initialRun.id, '清理 Worktree');
    try {
      assertUpdateIdle();
      const run = getRunById(initialRun.id);
      if (!run) {
        res.status(404).json({ error: '未找到执行记录' });
        return;
      }
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'queued') {
        res.status(400).json({ error: '任务仍在运行或排队中，请先中止后再清理 worktree' });
        return;
      }
      const ws = resolveRunTargetWorkspace(run, rawWsId);
      assertWorkspaceWritable(ws, '清理 Worktree');
      const repo = getRepoById(ws.repo_id);
      const wsPath = ws.worktree_path;
      if (ws.workspace_mode === 'direct' || !isManagedWorktreePath(wsPath, repo?.local_path)) {
        res.status(400).json({ error: '主目录直连模式或非受管目录禁止清理' });
        return;
      }
      if (
        (repo?.local_path && isRepoCommonMergeActive(repo.local_path)) ||
        isRepoCommonMergeActive(wsPath)
      ) {
        res.status(409).json({ error: '当前仓库正在执行分支合并，请等待合并完成后再清理 Worktree' });
        return;
      }
      const deleteBranch = req.body?.deleteBranch === true;
      const releaseSharedMeta = repo?.local_path
        ? acquireRepoSharedMetaOp(repo.local_path, '清理 Worktree')
        : () => {};
      let releaseCleanupLock: (() => void) | null = null;
      try {
        releaseCleanupLock = acquireWorkspaceWriteLock(wsPath, '清理 Worktree');
        const regLookup = getWorktreeRegistryEntryStrict(wsPath);
        if (regLookup.status === 'corrupt') {
          res.status(409).json({
            error: `清理 Worktree 失败（Worktree 登记册损坏或不可读，已保留目录以确保安全）：${regLookup.error}`,
          });
          return;
        }
        const existingReg = regLookup.entry;
        const wtBaseName = path.basename(wsPath);
        const isLegacyPreRegistryMatch =
          !existingReg &&
          Boolean(run.id) &&
          (wtBaseName.endsWith(`-${run.id}`) || wtBaseName.endsWith(`-${run.id.slice(0, 6)}`));
        const expectedDbFps = Array.from(
          new Set(
            [ws.repo_common_dir, ws.role === 'primary' ? run.repo_common_dir : '']
              .map((s) => (s || '').trim())
              .filter(Boolean)
          )
        );
        const cleanRes = await cleanupWorktree(
          repo?.local_path || '',
          wsPath,
          ws.branch_name,
          deleteBranch,
          {
            force: true,
            expectedRunId: run.id,
            expectedWorkspaceId: ws.id,
            expectedRepoFingerprints: expectedDbFps,
            requireRegistry: !isLegacyPreRegistryMatch,
            branchRules: repo,
            beforeRegistryDelete: ({ verifiedRepoCommonDir }) => {
              const needsPersist =
                !isCanonicalRepoIdentityFingerprint(ws.repo_common_dir) ||
                (ws.role === 'primary' && !isCanonicalRepoIdentityFingerprint(run.repo_common_dir));
              if (!needsPersist) return true;
              if (!isCanonicalRepoIdentityFingerprint(verifiedRepoCommonDir)) return false;
              return persistVerifiedRepoCommonDirForWorktree(
                run.id,
                wsPath,
                verifiedRepoCommonDir!,
                { workspaceId: ws.id }
              );
            },
          }
        );
        if (!cleanRes.removed) {
          const errorMsg = cleanRes.directoryRemoved
            ? `Worktree 目录已移除，但主仓库 Git 元数据清理失败（请前往「设置 → 存储清理」重试）：${cleanRes.reason || '未知原因'}`
            : `清理 Worktree 失败（目录已保留以确保安全）：${cleanRes.reason || '未知原因'}`;
          res.status(409).json({
            error: errorMsg,
            ...(cleanRes.directoryRemoved ? { directoryRemoved: true } : {}),
          });
          return;
        }
        updateRunWorkspace(run.id, ws.id, { worktree_path: '' });
        let clearRootContainer = false;
        if (run.workspace_root_path && isManagedContainerPath(run.workspace_root_path)) {
          if (
            tryRemoveEmptyManagedContainerAuthorized(run.workspace_root_path, {
              expectedRunId: run.id,
            }).removed ||
            !fs.existsSync(run.workspace_root_path)
          ) {
            clearRootContainer = true;
          }
        }
        updateAndBroadcastRun(
          run.id,
          {
            ...(ws.role === 'primary' ? { worktree_path: '' } : {}),
            ...(clearRootContainer ? { workspace_root_path: '' } : {}),
          },
          { preserveUpdatedAt: true }
        );
      } finally {
        releaseCleanupLock?.();
        releaseSharedMeta();
      }
      res.json({ ok: true, workspaceId: ws.id });
    } finally {
      releaseControl();
    }
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/recreate-worktree', async (req, res, next) => {
  try {
    const workspaceId = parseOptionalWorkspaceId(req.body?.workspaceId);
    const result = await recreateRunWorktree(req.params.id, workspaceId);
    res.json({ ...result, run: sanitizeRunForClient(result.run) });
  } catch (err) {
    next(err);
  }
});

runsRouter.delete('/:id', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const run = getRunById(req.params.id);
    if (run) {
      const forceDelete = req.query.force === '1';
      const releaseControl = acquireRunControlLock(run.id, '删除运行记录');
      try {
        const stopRes = await abortAndWaitRun(run.id, 6_000, 'delete');
        if (!stopRes.exited || isRunActive(run.id)) {
          res.status(409).json({
            error: '该任务的 CLI 进程仍在退出或交接中，请稍候几秒后再删除运行记录',
          });
          return;
        }
        assertUpdateIdle();
        const latestRun = getRunById(run.id) || run;
        const workspaces = resolveRunWorkspaces(latestRun);

        interface ManagedCleanupTarget {
          workspaceId?: string;
          repoName: string;
          repoLocalPath: string;
          worktreePath: string;
          branchName: string;
          /** R13-P0-01: ALL applicable DB repo fingerprints (primary collects BOTH workspace & run fp; linked collects workspace fp ONLY). */
          dbRepoCommonDirs: string[];
        }
        const collectTargetDbFps = (fps: Array<string | undefined | null>): string[] =>
          Array.from(new Set(fps.map((s) => (s || '').trim()).filter(Boolean)));
        const statTargetPathStrict = (targetPath: string): 'exists' | 'enoent' | 'error' => {
          try {
            const st = fs.lstatSync(targetPath);
            if (st.isSymbolicLink() || !st.isDirectory()) return 'error';
            return 'exists';
          } catch (err) {
            return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'enoent' : 'error';
          }
        };
        let realWorktreesDirForDelete = '';
        try {
          realWorktreesDirForDelete = fs.realpathSync(WORKTREES_DIR);
        } catch {
          realWorktreesDirForDelete = '';
        }
        const isLexicallyUnderWorktreesRoot = (p: string): boolean => {
          if (!p) return false;
          const underRaw =
            isLexicalPathInsideRoot(p, WORKTREES_DIR) &&
            path.resolve(p).toLowerCase() !== path.resolve(WORKTREES_DIR).toLowerCase();
          if (underRaw) return true;
          if (realWorktreesDirForDelete) {
            return (
              isLexicalPathInsideRoot(p, realWorktreesDirForDelete) &&
              path.resolve(p).toLowerCase() !== path.resolve(realWorktreesDirForDelete).toLowerCase()
            );
          }
          return false;
        };
        const isManagedTargetPathCorruptedOrEscaped = (
          wtPath: string,
          repoLocalPath?: string
        ): boolean => {
          if (!wtPath || !isLexicallyUnderWorktreesRoot(wtPath)) return false;
          // 1. Walk EVERY lexical ancestor between WORKTREES_DIR and `wtPath` using non-following
          //    `lstatSync` (`probeWorktreePathState`) so BOTH live AND dangling parent `ws-*`
          //    junctions/symlinks are caught even when `fs.existsSync(parentDir)` is false!
          let cursor = path.resolve(wtPath);
          while (isLexicallyUnderWorktreesRoot(cursor)) {
            const st = probeWorktreePathState(cursor);
            if (st === 'symlink' || st === 'not_dir' || st === 'error') {
              return true;
            }
            const nextParent = path.dirname(cursor);
            if (nextParent === cursor) break;
            cursor = nextParent;
          }
          // 2. Lexically inside WORKTREES_DIR, yet realpath resolves OUTSIDE managed root!
          if (!isManagedWorktreePath(wtPath, repoLocalPath)) return true;
          // 3. Any existing parent segment under WORKTREES_DIR must be a real non-symlink chain
          const parentDir = path.dirname(path.resolve(wtPath));
          if (
            isLexicallyUnderWorktreesRoot(parentDir) &&
            probeWorktreePathState(parentDir) === 'exists_dir' &&
            !areAllSegmentsNonSymlinkDirs(WORKTREES_DIR, parentDir)
          ) {
            return true;
          }
          return false;
        };
        const managedTargets: ManagedCleanupTarget[] = [];
        const directPaths: string[] = [];
        const allRepoPaths = new Set<string>();

        if (workspaces.length > 0) {
          for (const ws of workspaces) {
            const repo = ws.repo_id ? getRepoById(ws.repo_id) : undefined;
            if (repo?.local_path) allRepoPaths.add(repo.local_path);
            if (ws.access === 'readonly') continue;
            // P1-02: Reject BEFORE path classification if a managed worktree path OR its parent
            // `ws-*` container was replaced by a symlink/junction (pointing outside OR inside root)
            // or non-directory/inaccessible path!
            if (
              ws.workspace_mode !== 'direct' &&
              ws.worktree_path &&
              isManagedTargetPathCorruptedOrEscaped(ws.worktree_path, repo?.local_path)
            ) {
              res.status(409).json({
                error: `Worktree 目录或父容器状态异常、变为符号链接或越界（not_linked_worktree），为防止误删目录或丢失归属记录，已暂停删除会话`,
              });
              return;
            }
            if (
              ws.workspace_mode !== 'direct' &&
              ws.worktree_path &&
              isManagedWorktreePath(ws.worktree_path, repo?.local_path)
            ) {
              managedTargets.push({
                workspaceId: ws.id,
                repoName: ws.repo_name || repo?.name || ws.repo_id,
                repoLocalPath: repo?.local_path || '',
                worktreePath: ws.worktree_path,
                branchName: ws.branch_name,
                dbRepoCommonDirs: collectTargetDbFps([
                  ws.repo_common_dir,
                  ws.role === 'primary' ? latestRun.repo_common_dir : '',
                ]),
              });
            } else {
              const p = getEffectiveWorkspacePath(ws);
              if (p) directPaths.push(p);
            }
          }
        } else {
          const repo = latestRun.repo_id ? getRepoById(latestRun.repo_id) : undefined;
          if (repo?.local_path) allRepoPaths.add(repo.local_path);
          if (
            latestRun.workspace_mode !== 'direct' &&
            latestRun.worktree_path &&
            isManagedTargetPathCorruptedOrEscaped(latestRun.worktree_path, repo?.local_path)
          ) {
            res.status(409).json({
              error: `Worktree 目录或父容器状态异常、变为符号链接或越界（not_linked_worktree），为防止误删目录或丢失归属记录，已暂停删除会话`,
            });
            return;
          }
          if (
            latestRun.workspace_mode !== 'direct' &&
            latestRun.worktree_path &&
            isManagedWorktreePath(latestRun.worktree_path, repo?.local_path)
          ) {
            managedTargets.push({
              repoName: repo?.name || latestRun.repo_id,
              repoLocalPath: repo?.local_path || '',
              worktreePath: latestRun.worktree_path,
              branchName: latestRun.branch_name,
              dbRepoCommonDirs: collectTargetDbFps([latestRun.repo_common_dir]),
            });
          } else if (latestRun.worktree_path) {
            directPaths.push(latestRun.worktree_path);
          }
        }

        // Reject if ANY bound repository or workspace currently has an active merge
        for (const rp of allRepoPaths) {
          if (isRepoCommonMergeActive(rp)) {
            res.status(409).json({
              error: '所属仓库当前正在执行本地分支合并，请等待合并完成后再删除运行记录',
            });
            return;
          }
        }
        for (const t of managedTargets) {
          if (isRepoCommonMergeActive(t.worktreePath)) {
            res.status(409).json({
              error: '所属仓库当前正在执行本地分支合并，请等待合并完成后再删除运行记录',
            });
            return;
          }
        }
        for (const dp of directPaths) {
          if (isRepoMergeActive(dp)) {
            res.status(409).json({ error: '工作目录仍在执行写操作，请等待完成后再删除运行记录' });
            return;
          }
        }

        const worktreeWarnings: string[] = [];
        const hasManagedContainer = Boolean(
          latestRun.workspace_root_path &&
            isManagedContainerPath(latestRun.workspace_root_path)
        );
        if (managedTargets.length > 0 || hasManagedContainer) {
          // P1-01: Fail closed with 409 BEFORE deleting any worktree, container, DB run record,
          // or disk assets if `worktree-registry.json` is corrupt/unreadable.
          const preRegState = readWorktreeRegistryState();
          if (preRegState.status === 'corrupt') {
            res.status(409).json({
              error: `Worktree 登记册（worktree-registry.json）损坏或不可读（${preRegState.error}），为防止误删目录或丢失归属记录，已暂停删除会话`,
            });
            return;
          }
        }
        if (managedTargets.length > 0) {
          // Two-phase deletion: acquire ALL locks + preflight check ALL managed worktrees BEFORE deleting ANY!
          const releaseWtLocks = acquireWorkspaceWriteLocks(
            managedTargets.map((t) => t.worktreePath),
            '删除运行记录清理'
          );
          try {
            // Phase 1: read-only preflight across ALL managed worktrees before deleting ANY
            // P1-01: Fail closed with 409 BEFORE deleting any worktree, DB run record, or disk
            // assets if `worktree-registry.json` is corrupt/unreadable (preserves recovery metadata!).
            const regStateCheck = readWorktreeRegistryState();
            if (regStateCheck.status === 'corrupt') {
              res.status(409).json({
                error: `Worktree 登记册（worktree-registry.json）损坏或不可读（${regStateCheck.error}），为防止误删目录或丢失归属记录，已暂停删除会话`,
              });
              return;
            }
            const dirtyTargets: typeof managedTargets = [];
            for (const target of managedTargets) {
              if (
                (target.repoLocalPath && isRepoCommonMergeActive(target.repoLocalPath)) ||
                isRepoCommonMergeActive(target.worktreePath)
              ) {
                res.status(409).json({
                  error: '所属仓库当前正在执行本地分支合并，请等待合并完成后再删除运行记录',
                });
                return;
              }
              // R10-P1-02 + R10-P1-05: Preflight repo availability & registry/token/entity/dotGit
              // ownership across ALL targets BEFORE deleting ANY worktree in a multi-workspace run!
              const preLookup = getWorktreeRegistryEntryStrict(target.worktreePath);
              if (preLookup.status === 'corrupt') {
                res.status(409).json({
                  error: `Worktree 登记册（worktree-registry.json）损坏或不可读（${preLookup.error}），为防止误删目录或丢失归属记录，已暂停删除会话`,
                });
                return;
              }
              const preReg = preLookup.entry;
              const targetPathState = statTargetPathStrict(target.worktreePath);
              if (targetPathState === 'error') {
                res.status(409).json({
                  error: `Worktree 目录状态异常或无法安全访问（not_linked_worktree），为防止误删目录或丢失归属记录，已暂停删除会话`,
                });
                return;
              }
              const targetExists = targetPathState === 'exists';
              const repoAvailable = Boolean(target.repoLocalPath && fs.existsSync(target.repoLocalPath));
              const preWtBaseName = path.basename(target.worktreePath);
              const preLegacySuffixMatch =
                !preReg &&
                Boolean(latestRun.id) &&
                (preWtBaseName.endsWith(`-${latestRun.id}`) ||
                  preWtBaseName.endsWith(`-${latestRun.id.slice(0, 6)}`));
              // R11-P1-02: Enforce the EXACT same requireRegistry/legacy rule in Phase 1 as Phase 2
              // BEFORE deleting even the 1st workspace in a multi-workspace run!
              // Note: when BOTH directory (strict ENOENT) AND registry are already gone,
              // Phase 2 performs zero filesystem/metadata deletions (safe DB-only cleanup).
              if (targetExists && !preReg && !preLegacySuffixMatch) {
                res.status(409).json({
                  error: `Worktree 身份或归属核验失败（unverified_ownership），为防止误删目录或丢失归属记录，已暂停删除会话`,
                });
                return;
              }
              const allTargetRequiredFps = collectTargetDbFps([
                preReg?.repoCommonDir,
                ...target.dbRepoCommonDirs,
              ]);
              const preStrongFp =
                allTargetRequiredFps.find((fp) => isStrongRepoIdentityFingerprint(fp)) || '';
              // R13-P1-01: Match Phase 2 `requiresOnlineRepoProof` across ALL merged fingerprints
              // (registry + DB) so offline repo with DB-only strong fp blocks in Phase 1 before deleting sibling!
              if (
                !repoAvailable &&
                (targetExists ||
                  Boolean(preReg && (allTargetRequiredFps.length > 0 || preReg.adminDir)))
              ) {
                res.status(409).json({
                  error: `所属主代码仓库「${target.repoName || path.basename(target.worktreePath)}」当前不可访问或已离线，无法核验 Worktree 归属与锁定状态，已暂停删除会话`,
                });
                return;
              }
              // R13-P0-01 + R13-P1-01: Enforce ALL merged DB & registry repo fingerprints whenever
              // repo is needed (both with AND without `preReg`!).
              if (repoAvailable && (targetExists || preReg)) {
                for (const reqFp of allTargetRequiredFps) {
                  const fpMatch = await matchesRepoIdentityFingerprint(reqFp, target.repoLocalPath);
                  if (!fpMatch) {
                    res.status(409).json({
                      error: `Worktree 身份或归属核验失败（unverified_ownership），为防止误删目录或丢失归属记录，已暂停删除会话`,
                    });
                    return;
                  }
                }
              }
              if (preReg) {
                if (preReg.runId && preReg.runId !== latestRun.id) {
                  res.status(409).json({
                    error: `Worktree 身份或归属核验失败（run_ownership_mismatch），为防止误删目录或丢失归属记录，已暂停删除会话`,
                  });
                  return;
                }
                if (target.workspaceId && preReg.workspaceId && preReg.workspaceId !== target.workspaceId) {
                  res.status(409).json({
                    error: `Worktree 身份或归属核验失败（run_ownership_mismatch），为防止误删目录或丢失归属记录，已暂停删除会话`,
                  });
                  return;
                }
              }
              // R13-P1-01: Enforce `.git` linked kind, main-repo `listGitWorktrees()` membership,
              // and lock status for ALL existing targets (INCLUDING legacy unregistered targets!)
              // BEFORE deleting even the 1st sibling workspace!
              if (targetExists) {
                if (inspectWorktreeDotGit(target.worktreePath) !== 'linked') {
                  res.status(409).json({
                    error: `Worktree 目录结构异常或缺少 .git 指针（not_linked_worktree），为防止误删目录或丢失归属记录，已暂停删除会话`,
                  });
                  return;
                }
                const targetNormPre = normalizePathForCompare(target.worktreePath);
                let preMatchedWt: Awaited<ReturnType<typeof listGitWorktrees>>[number] | undefined;
                try {
                  const listedPre = await listGitWorktrees(target.repoLocalPath);
                  preMatchedWt = listedPre.find(
                    (wt) => !wt.isMain && normalizePathForCompare(wt.path) === targetNormPre
                  );
                } catch {
                  preMatchedWt = undefined;
                }
                if (!preMatchedWt) {
                  res.status(409).json({
                    error: `Worktree 身份或归属核验失败（unverified_ownership），为防止误删目录或丢失归属记录，已暂停删除会话`,
                  });
                  return;
                }
                if (preMatchedWt.locked) {
                  res.status(409).json({
                    error: `Worktree 已被 Git 锁定（locked），为防止破坏其他工作区已暂停删除会话`,
                  });
                  return;
                }
                // Bidirectional `.git <-> adminDir` ownership check for ALL existing targets (including
                // legacy unregistered ones!) so a stale one-way adminDir in expected repo can NEVER
                // pass Phase 1 when the directory is actually a live worktree of a foreign repo!
                const preCommonDir = await getGitCommonDir(target.repoLocalPath);
                const preAdminDir = preCommonDir
                  ? resolveVerifiedWorktreeAdminDir(target.worktreePath, preCommonDir)
                  : null;
                if (!preAdminDir) {
                  res.status(409).json({
                    error: `Worktree 身份或归属核验失败（unverified_ownership），为防止误删目录或丢失归属记录，已暂停删除会话`,
                  });
                  return;
                }
                if (fs.existsSync(path.join(preAdminDir, 'locked'))) {
                  res.status(409).json({
                    error: `Worktree 已被 Git 锁定（locked），为防止破坏其他工作区已暂停删除会话`,
                  });
                  return;
                }
                if (preReg) {
                  const liveToken = readWorktreeOwnerToken(target.worktreePath);
                  if (!preReg.worktreeToken || !liveToken || liveToken !== preReg.worktreeToken) {
                    res.status(409).json({
                      error: `Worktree 身份或归属核验失败（worktree_token_mismatch），为防止误删目录或丢失归属记录，已暂停删除会话`,
                    });
                    return;
                  }
                  if (preReg.dirEntity && !matchesRecordedDirEntity(target.worktreePath, preReg.dirEntity)) {
                    res.status(409).json({
                      error: `Worktree 身份或归属核验失败（worktree_entity_mismatch），为防止误删目录或丢失归属记录，已暂停删除会话`,
                    });
                    return;
                  }
                  // R11-P1-02 + R12-P1-04 + R13-P0-02: Preflight linked adminDir path, `adminDirEntity`,
                  // `emptyAdminRmdirOnly`, and weak-fp proof BEFORE deleting any sibling!
                  const preAdminCheck = verifyLinkedAdminDirAgainstRegistry({
                    preVerifiedAdminDir: preAdminDir,
                    repoCommonDir: preCommonDir,
                    effectiveRepoFp: preStrongFp,
                    recordedAdminDir: preReg.adminDir,
                    recordedAdminEntity: preReg.adminDirEntity,
                    recordedOwnerToken: preReg.worktreeToken || undefined,
                    emptyAdminRmdirOnly: Boolean(preReg.emptyAdminRmdirOnly),
                  });
                  if (!preAdminCheck.ok) {
                    res.status(409).json({
                      error: `Worktree 身份或归属核验失败（unverified_ownership:${preAdminCheck.reason}），为防止误删目录或丢失归属记录，已暂停删除会话`,
                    });
                    return;
                  }
                }
              } else if (preReg) {
                // R11-P1-02 + R12-P0-01 + R12-P1-01: Preflight missing-dir metadata recovery
                // constraints identically to `cleanupWorktree()` before deleting any sibling!
                const requiresPref = !preStrongFp;
                if (
                  requiresPref &&
                  (!preReg.adminDir || (!preReg.worktreeToken && !preReg.adminDirEntity))
                ) {
                  res.status(409).json({
                    error: `Worktree 身份或归属核验失败（unverified_ownership），为防止误删目录或丢失归属记录，已暂停删除会话`,
                  });
                  return;
                }
                if (repoAvailable) {
                  const preCommonDir = await getGitCommonDir(target.repoLocalPath);
                  const preInsp = preCommonDir
                    ? inspectStaleAdminDirsForWorktreePath(target.worktreePath, preCommonDir, {
                        preferredAdminDir: preReg.adminDir,
                        expectedOwnerToken: preReg.worktreeToken || undefined,
                        expectedAdminEntity: preReg.adminDirEntity,
                        preferredOnly: Boolean(preReg.adminDir),
                      })
                    : { ok: false, matches: [] };
                  if (!preInsp.ok || preInsp.matches.some((m) => m.locked)) {
                    res.status(409).json({
                      error: `Worktree 残留元数据归属或锁定状态核验失败（stale_metadata_cleanup_failed），已暂停删除会话`,
                    });
                    return;
                  }
                  if (preReg.adminDir) {
                    const preVerifiedPref = preInsp.matches.find((m) =>
                      isPreferredAdminMatchVerifiedForCleanup(m, {
                        emptyAdminRmdirOnly: Boolean(preReg.emptyAdminRmdirOnly),
                      })
                    );
                    let preAdminExistsOnDisk = false;
                    try {
                      fs.lstatSync(preReg.adminDir);
                      preAdminExistsOnDisk = true;
                    } catch (statErr) {
                      if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                        preAdminExistsOnDisk = true;
                      }
                    }
                    if (
                      (requiresPref && !preVerifiedPref) ||
                      (preAdminExistsOnDisk && !preVerifiedPref)
                    ) {
                      res.status(409).json({
                        error: `Worktree 残留元数据归属或锁定状态核验失败（stale_metadata_cleanup_failed），已暂停删除会话`,
                      });
                      return;
                    }
                  } else {
                    const hasUnverifiableMatch = preInsp.matches.some(
                      (m) =>
                        Boolean(preReg.emptyAdminRmdirOnly) ||
                        Boolean(preReg.worktreeToken && !m.tokenMatches) ||
                        Boolean(m.gitdirMissing && !m.hasVerifiedOwnerToken)
                    );
                    if (hasUnverifiableMatch) {
                      res.status(409).json({
                        error: `Worktree 残留元数据归属或锁定状态核验失败（stale_metadata_cleanup_failed），已暂停删除会话`,
                      });
                      return;
                    }
                  }
                }
              }
              if (!forceDelete && targetExists) {
                const isDirty =
                  (await hasDirtyWorktree(target.worktreePath)) ||
                  (await hasLocalIgnoredChanges(target.worktreePath));
                if (isDirty) {
                  dirtyTargets.push(target);
                }
              }
            }
            if (dirtyTargets.length > 0) {
              const dirtyRepoNames = dirtyTargets.map((t) => t.repoName || path.basename(t.worktreePath));
              const firstDirty = dirtyTargets[0];
              const multiRepoLabel =
                dirtyTargets.length > 1
                  ? `（共 ${dirtyTargets.length} 个工作区：${dirtyRepoNames.map((n) => `「${n}」`).join('、')}）`
                  : managedTargets.length > 1
                    ? `（工作区「${dirtyRepoNames[0]}」）`
                    : '';
              const scopeWarning =
                managedTargets.length > 1
                  ? `强制删除将同时永久清理本次会话的全部 ${managedTargets.length} 个隔离 Worktree 目录并丢弃上述未提交改动`
                  : '强制删除将永久丢弃这些未提交改动';
              res.status(409).json({
                error: `该隔离 Worktree${multiRepoLabel} 内仍有未提交的代码改动，为防止误删代码已暂停删除；请先提交改动，或确认强制删除（${scopeWarning}）。`,
                code: 'WORKTREE_DIRTY',
                ...(firstDirty.workspaceId ? { workspaceId: firstDirty.workspaceId } : {}),
                repoName: firstDirty.repoName,
                dirtyRepoNames,
                dirtyWorkspaceIds: dirtyTargets.map((t) => t.workspaceId).filter(Boolean),
                totalManagedWorktrees: managedTargets.length,
                path: firstDirty.worktreePath,
              });
              return;
            }

            // Phase 2: remove each managed worktree and immediately clear its DB worktree_path
            for (const target of managedTargets) {
              let cleanRes: Awaited<ReturnType<typeof cleanupWorktree>> | null = null;
              let cleanErrMsg = '';
              const regLookup = getWorktreeRegistryEntryStrict(target.worktreePath);
              if (regLookup.status === 'corrupt') {
                res.status(409).json({
                  error: `Worktree 登记册（worktree-registry.json）损坏或不可读（${regLookup.error}），为防止误删目录或丢失归属记录，已暂停删除会话`,
                });
                return;
              }
              try {
                const existingReg = regLookup.entry;
                // Strictly confirm ENOENT via lstatSync (never confuse EACCES/offline mount/broken symlink with ENOENT!)
                const phase2PathState = statTargetPathStrict(target.worktreePath);
                if (phase2PathState === 'error') {
                  res.status(409).json({
                    error: `Worktree 目录状态异常或无法安全访问（not_linked_worktree），为防止误删目录或丢失归属记录，已暂停删除会话`,
                  });
                  return;
                }
                // When BOTH directory (strict ENOENT) AND registry entry are already absent (and registry is healthy),
                // there is nothing on disk or in `.git/worktrees/` to delete — skip cleanly!
                if (!existingReg && phase2PathState === 'enoent') {
                  if (target.workspaceId) {
                    updateRunWorkspace(latestRun.id, target.workspaceId, { worktree_path: '' });
                  }
                  continue;
                }
                const wtBaseName = path.basename(target.worktreePath);
                const isLegacyPreRegistryMatch =
                  !existingReg &&
                  Boolean(latestRun.id) &&
                  (wtBaseName.endsWith(`-${latestRun.id}`) ||
                    wtBaseName.endsWith(`-${latestRun.id.slice(0, 6)}`));
                cleanRes = await cleanupWorktree(
                  target.repoLocalPath,
                  target.worktreePath,
                  target.branchName,
                  false,
                  {
                    force: forceDelete,
                    expectedRunId: latestRun.id,
                    expectedWorkspaceId: target.workspaceId || undefined,
                    expectedRepoFingerprints:
                      target.dbRepoCommonDirs.length > 0 ? target.dbRepoCommonDirs : undefined,
                    requireRegistry: !isLegacyPreRegistryMatch,
                    // R10-P1-02: Persist verified canonical repo fingerprint to DB BEFORE deleting
                    // each workspace's registry so a partial failure on a later workspace still
                    // preserves verified repo identity for already-cleaned workspaces!
                    beforeRegistryDelete: ({ verifiedRepoCommonDir }) => {
                      if (!verifiedRepoCommonDir) return !existingReg;
                      return persistVerifiedRepoCommonDirForWorktree(
                        latestRun.id,
                        target.worktreePath,
                        verifiedRepoCommonDir,
                        { workspaceId: target.workspaceId || undefined }
                      );
                    },
                  }
                );
              } catch (cleanErr) {
                // Do not block deleting DB record when Windows holds a lock (e.g. VS Code open)
                cleanErrMsg = cleanErr instanceof Error ? cleanErr.message : String(cleanErr);
              }
              if (cleanRes?.removed) {
                if (target.workspaceId) {
                  updateRunWorkspace(latestRun.id, target.workspaceId, { worktree_path: '' });
                }
                continue;
              }
              if (cleanRes && !cleanRes.removed && cleanRes.reason === 'repo_merge_active') {
                res.status(409).json({
                  error: '所属仓库当前正在执行本地分支合并，请等待合并完成后再删除运行记录',
                });
                return;
              }
              const DELETE_FAIL_CLOSED_REASONS = new Set([
                'worktree_registry_unreadable',
                'worktree_metadata_cleanup_failed',
                'unverified_ownership',
                'worktree_token_mismatch',
                'run_ownership_mismatch',
                'worktree_entity_mismatch',
                'repo_missing',
                'not_linked_worktree',
                'unsafe_path_change',
              ]);
              if (
                cleanRes &&
                !cleanRes.removed &&
                cleanRes.reason &&
                DELETE_FAIL_CLOSED_REASONS.has(cleanRes.reason)
              ) {
                res.status(409).json({
                  error:
                    cleanRes.reason === 'worktree_registry_unreadable'
                      ? 'Worktree 登记册（worktree-registry.json）损坏、不可读或写回失败，为防止误删目录或丢失归属记录，已暂停删除会话'
                      : cleanRes.reason === 'repo_missing'
                        ? '所属主代码仓库当前不可访问或已离线，无法核验 Worktree 归属与锁定状态，已暂停删除会话'
                        : `Worktree 身份或归属核验失败（${cleanRes.reason}），为防止误删目录或丢失归属记录，已暂停删除会话`,
                });
                return;
              }
              if (!forceDelete && cleanRes && !cleanRes.removed && cleanRes.reason === 'dirty') {
                const multiHint =
                  managedTargets.length > 1 ? `（工作区「${target.repoName}」）` : '';
                res.status(409).json({
                  error: `该隔离 Worktree${multiHint} 内仍有未提交的代码改动，为防止误删代码已暂停删除；请先提交改动，或确认强制删除以放弃未提交改动。`,
                  code: 'WORKTREE_DIRTY',
                  ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
                  repoName: target.repoName,
                  path: target.worktreePath,
                });
                return;
              }
              if (cleanErrMsg || (cleanRes && !cleanRes.removed)) {
                const label = managedTargets.length > 1 ? `[${target.repoName}] ` : '';
                const mappedReason =
                  cleanRes?.reason === 'worktree_locked'
                    ? 'Worktree 已被 Git 锁定（git worktree lock），已跳过自动删除'
                    : cleanRes?.reason === 'nested_git_repo_protected'
                      ? '目录内检测到嵌套独立 Git 仓库，为保护数据已中止删除'
                      : cleanRes?.reason === 'worktree_metadata_cleanup_failed'
                        ? '临时目录已移除，但主仓库 Git Worktree 元数据清理失败（可能被占用或锁定）'
                        : cleanRes?.reason === 'unsafe_path_change'
                          ? '清理期间检测到目录或符号链接变化，为保护数据已中止删除'
                          : cleanRes?.reason === 'worktree_entity_mismatch'
                            ? '目录实体身份与登记记录不一致（原路径可能已被新目录替换），为保护数据已拒绝删除'
                            : cleanRes?.reason === 'worktree_registry_unreadable'
                              ? 'Worktree 登记册损坏或不可读，为保护数据已跳过自动删除'
                              : cleanRes?.reason;
                const reasonText = cleanErrMsg || mappedReason || '可能正被 VS Code 或终端占用';
                worktreeWarnings.push(`${label}${reasonText}`);
              }
            }
          } finally {
            releaseWtLocks();
          }
        }

        // Remove empty managed container even when `managedTargets.length === 0` (Pi R8 observation),
        // strictly guarded by `tryRemoveEmptyManagedContainerAuthorized` (corrupt check already passed above).
        if (hasManagedContainer && latestRun.workspace_root_path) {
          tryRemoveEmptyManagedContainerAuthorized(latestRun.workspace_root_path, {
            expectedRunId: latestRun.id,
            ignoreProtectionForRunId: latestRun.id,
          });
        }

        const worktreeWarning =
          worktreeWarnings.length > 0
            ? `运行记录已删除，但临时目录未能完全清理（${worktreeWarnings.join('；')}），稍后可在「设置 → 存储清理」中手动清理。`
            : '';

        deleteRunRecord(latestRun.id);
        clearRunSessionSecretPool(latestRun.id);
        broadcastRunQueue(latestRun.id, []);
        cleanupRunDiskAssets(latestRun.id);
        res.json({ ok: true, ...(worktreeWarning ? { worktreeWarning } : {}) });
        return;
      } finally {
        releaseControl();
      }
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

runsRouter.patch('/:id/context', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const patch: Parameters<typeof updateAndBroadcastRunContextAtomic>[1] = {};

  if (Object.prototype.hasOwnProperty.call(body, 'user_notes')) {
    if (typeof body.user_notes !== 'string') {
      res.status(400).json({ error: 'user_notes 必须是字符串' });
      return;
    }
    patch.user_notes = body.user_notes;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'base_user_notes')) {
    if (typeof body.base_user_notes !== 'string') {
      res.status(400).json({ error: 'base_user_notes 必须是字符串' });
      return;
    }
    patch.base_user_notes = body.base_user_notes;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'expected_context_revision')) {
    const rev = Number(body.expected_context_revision);
    if (!Number.isInteger(rev) || rev < 0) {
      res.status(400).json({ error: 'expected_context_revision 必须是非负整数' });
      return;
    }
    patch.expected_context_revision = rev;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'user_images')) {
    try {
      const normalized = normalizeUploadImagesInput(body.user_images, { strict: true });
      patch.user_images = JSON.stringify(normalized);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'add_images')) {
    try {
      patch.add_images = normalizeUploadImagesInput(body.add_images, { strict: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'remove_image_filenames')) {
    if (!Array.isArray(body.remove_image_filenames)) {
      res.status(400).json({ error: 'remove_image_filenames 必须是字符串数组' });
      return;
    }
    const clean: string[] = [];
    for (const item of body.remove_image_filenames) {
      if (typeof item !== 'string' || !SAFE_IMAGE_UPLOAD_RE.test(item.trim())) {
        res.status(400).json({ error: 'remove_image_filenames 包含非法图片文件名' });
        return;
      }
      clean.push(item.trim());
    }
    patch.remove_image_filenames = clean;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'user_attachments')) {
    try {
      const normalized = normalizeUploadAttachmentsInput(body.user_attachments, { strict: true });
      patch.user_attachments = JSON.stringify(normalized);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'add_attachments')) {
    try {
      patch.add_attachments = normalizeUploadAttachmentsInput(body.add_attachments, { strict: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'remove_attachment_filenames')) {
    if (!Array.isArray(body.remove_attachment_filenames)) {
      res.status(400).json({ error: 'remove_attachment_filenames 必须是字符串数组' });
      return;
    }
    const clean: string[] = [];
    for (const item of body.remove_attachment_filenames) {
      if (typeof item !== 'string' || !SAFE_ATTACHMENT_UPLOAD_RE.test(item.trim())) {
        res.status(400).json({ error: 'remove_attachment_filenames 包含非法附件文件名' });
        return;
      }
      clean.push(item.trim());
    }
    patch.remove_attachment_filenames = clean;
  }

  const hasMutation =
    patch.user_notes !== undefined ||
    patch.user_images !== undefined ||
    (patch.add_images && patch.add_images.length > 0) ||
    (patch.remove_image_filenames && patch.remove_image_filenames.length > 0) ||
    patch.user_attachments !== undefined ||
    (patch.add_attachments && patch.add_attachments.length > 0) ||
    (patch.remove_attachment_filenames && patch.remove_attachment_filenames.length > 0);
  if (!hasMutation) {
    res.status(400).json({ error: '请至少提供一项有效的会话补充变更' });
    return;
  }

  const result = updateAndBroadcastRunContextAtomic(run.id, patch);
  if (result.status === 'not_found') {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  if (result.status === 'conflict') {
    res.status(409).json({
      error: '该会话补充已被其他窗口修改，已保留你当前的本地编辑内容，请核对后再保存',
      conflict: true,
      run: sanitizeRunForClient(result.run),
    });
    return;
  }
  res.json({
    ok: true,
    run: sanitizeRunForClient(result.run),
  });
});

runsRouter.patch('/:id/verdict', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(body, 'verdict') || typeof body.verdict !== 'string') {
    res.status(400).json({ error: '缺少 verdict 字段（仅支持 pass / fail / blocked 或空字符串）' });
    return;
  }
  let verdict: '' | 'pass' | 'fail' | 'blocked';
  try {
    verdict = parseStrictTestVerdict(body.verdict);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    return;
  }
  const updated = updateAndBroadcastRun(
    run.id,
    { test_verdict: verdict, test_verdict_source: 'manual' },
    { preserveUpdatedAt: true, bumpVerdictRevision: true }
  );
  res.json({
    ok: true,
    run: sanitizeRunForClient(
      updated || { ...run, test_verdict: verdict, test_verdict_source: 'manual' }
    ),
  });
});

function parseOptionalReportEventSeq(
  raw: unknown,
  isPresent: boolean
): { ok: true; value?: number } | { ok: false; error: string } {
  if (!isPresent || raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw > 0) return { ok: true, value: raw };
    return { ok: false, error: '无效的 reportEventSeq 参数（须为正整数）' };
  }
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) return { ok: true, value: parsed };
  }
  return { ok: false, error: '无效的 reportEventSeq 参数（须为正整数）' };
}

export function resolveOpenScreenshotsRequest(
  run: NonNullable<ReturnType<typeof getRunById>>,
  rawBody: unknown
):
  | { ok: true; directory: string; source: 'selected' | 'screenshots' | 'managed_dir' | 'workspace' }
  | { ok: false; status: 400 | 403 | 404; error: string } {
  const body =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
  const hasScreenshotPath =
    Object.prototype.hasOwnProperty.call(body, 'screenshotPath') &&
    body.screenshotPath !== undefined;
  if (hasScreenshotPath) {
    if (typeof body.screenshotPath !== 'string' || !body.screenshotPath.trim()) {
      return { ok: false, status: 400, error: '无效的 screenshotPath 参数' };
    }
  }
  const hasReportEventSeq =
    Object.prototype.hasOwnProperty.call(body, 'reportEventSeq') &&
    body.reportEventSeq !== undefined;
  const parsedSeq = parseOptionalReportEventSeq(body.reportEventSeq, hasReportEventSeq);
  if (!parsedSeq.ok) {
    return { ok: false, status: 400, error: parsedSeq.error };
  }
  const repo = run.repo_id ? getRepoById(run.repo_id) : undefined;
  const events = listRunMessageEvents(run.id);
  const screenshots = listRunScreenshots(run, events, repo?.local_path, {
    reportEventSeq: parsedSeq.value,
  });
  return resolveRunScreenshotsOpenTarget({
    run,
    screenshots,
    repoLocalPath: repo?.local_path,
    ...(hasScreenshotPath ? { selectedScreenshotPath: body.screenshotPath } : {}),
  });
}

runsRouter.get('/:id/screenshots', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  const hasReportEventSeq =
    Object.prototype.hasOwnProperty.call(req.query, 'reportEventSeq') &&
    req.query.reportEventSeq !== undefined;
  const parsedSeq = parseOptionalReportEventSeq(req.query.reportEventSeq, hasReportEventSeq);
  if (!parsedSeq.ok) {
    res.status(400).json({ error: parsedSeq.error });
    return;
  }
  const repo = run.repo_id ? getRepoById(run.repo_id) : undefined;
  const events = listRunMessageEvents(run.id);
  const screenshots = listRunScreenshots(run, events, repo?.local_path, {
    reportEventSeq: parsedSeq.value,
  });
  const verifiedShotsDir = getVerifiedRunScreenshotsDir(run.id);
  const openTarget = resolveRunScreenshotsOpenTarget({
    run,
    screenshots,
    repoLocalPath: repo?.local_path,
  });
  res.json({
    screenshots,
    worktreePath: run.worktree_path || '',
    screenshotsDir: verifiedShotsDir || '',
    openDir: openTarget.ok ? openTarget.directory : '',
  });
});

runsRouter.post('/:id/open-screenshots', (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const resolved = resolveOpenScreenshotsRequest(run, req.body);
    if (!resolved.ok) {
      res.status(resolved.status).json({ error: resolved.error });
      return;
    }
    const result = openWorktreeExternally(resolved.directory, 'explorer');
    res.json({
      ok: true,
      target: 'explorer',
      directory: resolved.directory,
      source: resolved.source,
      ...result,
    });
  } catch (err) {
    next(err);
  }
});
