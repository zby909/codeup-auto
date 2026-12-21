import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { normalizeBranchName } from '../config.js';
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
} from '../db/index.js';
import {
  assertWorktreeBranchMatch,
  cleanupWorktree,
  commitAndPushWorktree,
  getRepoIdentityFingerprint,
  getWorktreeDiff,
  getWorktreeRegistryEntry,
  isManagedWorktreePath,
  isSafeBranchName,
  isolateWorktreeNodeModules,
  matchesRepoIdentityFingerprint,
  mergeBranchesLocal,
  openFileInEditor,
  openWorktreeExternally,
  resolveAllowedRunLocalFile,
  revertWorktreeFile,
  runCheckCommand,
} from '../git/service.js';
import { generateDeliveryDraft } from '../llm/openai.js';
import { validateOptionalCliArg } from '../runners/context-sync.js';
import { broadcastRunQueue, hasQueuedFollowups } from '../runners/queue-store.js';
import { sanitizeRunForClient } from '../runners/stream-hub.js';
import {
  acquirePendingRepoMerge,
  acquireRepoSharedMetaOp,
  acquireRunControlLock,
  acquireWorkspaceWriteLock,
  isRepoCommonMergeActive,
  isRepoMergeActive,
  isServerShuttingDown,
} from '../runners/runtime-state.js';
import {
  abortAndWaitRun,
  abortTaskRun,
  cleanupRunDiskAssets,
  clearRunQueue,
  continueTaskRun,
  enqueueFollowup,
  getActiveRunIds,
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
import type { PermissionMode, RunMode, RunnerType, WorkspaceMode } from '../runners/types.js';
import { tryBatchCleanupWorktree } from '../storage/service.js';
import { assertUpdateIdle } from '../updater/service.js';
import { createCodeupChangeRequest } from '../yunxiao/client.js';
import { isTestcaseWorkitemId } from '../yunxiao/testhub.js';
import { listRunScreenshots, parseStrictTestVerdict } from '../testing/service.js';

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
    runs: listRuns(workitemId).map(sanitizeRunForClient),
    activeRunIds: getActiveRunIds(),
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
  res.write('retry: 2000\n\n');
  res.write(`event: hello\ndata: ${JSON.stringify({ activeRunIds: getActiveRunIds() })}\n\n`);

  const unsub = subscribeGlobalStream(res);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    unsub();
  };
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      cleanup();
    }
  }, 20_000);

  req.on('close', cleanup);
  res.on('error', cleanup);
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
      mode,
      baseBranch,
      userNotes,
      userImageFiles,
      userAttachmentFiles,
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
  res.json({
    run: sanitizeRunForClient(run),
    events: windowed.events,
    eventsMeta: windowed.meta,
    active: isRunActive(run.id),
    worktreeExists: !run.worktree_path || fs.existsSync(run.worktree_path),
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
  res.write('retry: 2000\n\n');
  res.write(`event: run_status\ndata: ${JSON.stringify(sanitizeRunForClient(run))}\n\n`);
  res.write(
    `event: queue_update\ndata: ${JSON.stringify({ runId: run.id, queue: getRunQueue(run.id) })}\n\n`
  );

  const unsub = subscribeRunStream(run.id, res);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    unsub();
  };
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      cleanup();
    }
  }, 20_000);

  req.on('close', cleanup);
  res.on('error', cleanup);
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

runsRouter.get('/:id/diff', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const rawScope = typeof req.query.scope === 'string' ? req.query.scope.trim() : 'full';
    const scope = rawScope === 'uncommitted' ? 'uncommitted' : 'full';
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
    if (run.workspace_mode === 'direct') {
      res.status(400).json({ error: '主目录直连模式无需执行 Worktree 依赖独立化' });
      return;
    }
    if (!run.worktree_path || !fs.existsSync(run.worktree_path)) {
      res.status(400).json({ error: '该任务的隔离 Worktree 目录不存在或已被清理' });
      return;
    }
    const repo = getRepoById(run.repo_id);
    if (!isManagedWorktreePath(run.worktree_path, repo?.local_path)) {
      res.status(403).json({ error: '硬护栏拦截：仅允许对工作台托管的隔离 Worktree 执行此操作' });
      return;
    }
    const releaseLock = acquireWorkspaceWriteLock(run.worktree_path, 'Worktree 依赖独立化');
    let result;
    try {
      result = await isolateWorktreeNodeModules(run.worktree_path, repo?.local_path);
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
    recordAndEmit(run.id, {
      kind: result.install && !result.install.ok ? 'error' : 'system',
      title: 'Worktree 依赖独立化',
      content: summary,
    });
    if (result.install && !result.install.ok) {
      res.status(500).json({ error: summary, ...result });
      return;
    }
    res.json({ ok: true, message: summary, ...result });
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
      if (run.workspace_mode === 'direct') {
        const busyDirect = hasActiveDirectRunOnRepo(run.repo_id, run.id);
        if (busyDirect) {
          res.status(409).json({
            error: `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，暂不支持执行校验命令`,
          });
          return;
        }
        if (isRepoMergeActive(run.worktree_path)) {
          res.status(409).json({
            error: '主仓库当前正在执行本地分支合并，请等待合并完成后再执行校验命令',
          });
          return;
        }
      }
      const repo = getRepoById(run.repo_id);
      const command =
        (typeof req.body?.command === 'string' && req.body.command.trim()) ||
        repo?.check_command ||
        '';
      if (!command) {
        res.status(400).json({ error: '未指定校验命令，请在仓库设置中配置或临时输入命令' });
        return;
      }
      const releaseCheckLock = acquireWorkspaceWriteLock(run.worktree_path, '验收校验命令');
      let result;
      try {
        result = await runCheckCommand(run.worktree_path, command);
      } finally {
        releaseCheckLock();
      }
      recordAndEmit(run.id, {
        kind: result.exitCode === 0 ? 'command' : 'error',
        title: `手动校验 ${result.exitCode === 0 ? '通过' : '失败'} (${(result.durationMs / 1000).toFixed(1)}s)`,
        content: `$ ${command}\n${result.output.slice(0, 6000)}`,
        meta: { exitCode: result.exitCode, durationMs: result.durationMs },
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
    const repo = run.repo_id ? getRepoById(run.repo_id) : undefined;
    const nonGit = isNonGitRun(run, repo);
    if (nonGit && target !== 'comment') {
      res.status(400).json({ error: '当前会话运行在非 Git 目录，不支持生成 Git Commit 草稿' });
      return;
    }
    const diff = nonGit
      ? { patch: '', files: [] }
      : await getWorktreeDiff(run.worktree_path, run.base_branch);
    const draft = await generateDeliveryDraft({
      workitemSerial: run.workitem_serial,
      workitemSubject: run.workitem_subject,
      workitemType: run.workitem_type,
      summary: run.summary,
      diffPatch: diff.patch,
      files: diff.files,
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
      const repo = run.repo_id ? getRepoById(run.repo_id) : undefined;
      if (isNonGitRun(run, repo)) {
        res.status(400).json({ error: '当前会话运行在非 Git 目录或独立测试工作区，不支持 Git 提交与推送' });
        return;
      }
      if (run.workspace_mode === 'direct') {
        const busyDirect = hasActiveDirectRunOnRepo(run.repo_id, run.id);
        if (busyDirect) {
          res.status(409).json({
            error: `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，禁止在运行期间执行提交/推送`,
          });
          return;
        }
        if (isRepoMergeActive(run.worktree_path)) {
          res.status(409).json({
            error: '主仓库当前正在执行本地分支合并，请等待合并完成后再提交/推送',
          });
          return;
        }
      }

      const releaseCommitLock = acquireWorkspaceWriteLock(run.worktree_path, '提交与推送');
      let result;
      try {
        await assertWorktreeBranchMatch(run.worktree_path, run.branch_name, {
          requireWritable: true,
          actionLabel: push ? '提交与推送' : '本地提交',
          branchRules: repo,
          expectedRepoIdentity: run.repo_common_dir || undefined,
        });
        result = await commitAndPushWorktree(
          run.worktree_path,
          run.branch_name,
          commitMessage,
          push,
          repo
        );
      } finally {
        releaseCommitLock();
      }
      // Persist any legacy event-reconstructed cross-review checkpoint to SQLite BEFORE appending
      // delivery events (both local-only commit and push), so a crash or reverse-scan never drops it.
      if (!run.cross_state) {
        const legacyCp = getResumableCrossCheckpoint(run);
        if (legacyCp) {
          updateAndBroadcastRun(run.id, { cross_state: JSON.stringify(legacyCp) });
        }
      }
      recordAndEmit(run.id, {
        kind: 'system',
        title: push ? `已提交并推送分支 ${run.branch_name}` : `已本地提交 ${result.commitHash}`,
        content: `${commitMessage}\n${result.output}`,
        meta: result as unknown as Record<string, unknown>,
      });
      if (push) {
        const latestAfter = getRunById(run.id);
        if (latestAfter && latestAfter.status !== 'running' && latestAfter.status !== 'queued') {
          updateAndBroadcastRun(run.id, { status: 'completed' });
        }
      }
      res.json(result);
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
      const repo = getRepoById(run.repo_id);
      if (!repo || isNonGitRun(run, repo)) {
        res.status(400).json({
          error: !repo ? '未找到关联本地仓库' : '当前会话运行在非 Git 目录或独立测试工作区，不支持本地分支合并',
        });
        return;
      }
      // Synchronously reserve pending merge BEFORE any async pre-checks so updater / repo-delete / sibling ops cannot slip in
      const initialWorktreeExists = Boolean(run.worktree_path && fs.existsSync(run.worktree_path));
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
        const worktreeExists = Boolean(run.worktree_path && fs.existsSync(run.worktree_path));
        if (run.repo_common_dir) {
          const identityMatches = await matchesRepoIdentityFingerprint(
            run.repo_common_dir,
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
          const wtIdentity = await getRepoIdentityFingerprint(run.worktree_path);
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
            : run.branch_name;
        const sourceBranch = normalizeBranchName(rawSource);
        if (!sourceBranch || normalizeBranchName(sourceBranch) !== sourceBranch) {
          res.status(400).json({ error: `源分支名称无效或包含重复/歧义前缀："${rawSource}"` });
          return;
        }
        const runBranch = normalizeBranchName(run.branch_name || '');
        const rawTarget =
          typeof req.body?.targetBranch === 'string' && req.body.targetBranch.trim()
            ? req.body.targetBranch.trim()
            : run.base_branch;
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
            error: `源任务工作区目录在检查期间消失或无法访问，已中止合并：\n${run.worktree_path}`,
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
          sourceWorktreePath: isRunSourceBranch && worktreeExists ? run.worktree_path : undefined,
          requireSourceWorktree: isRunSourceBranch && worktreeExists,
          expectedRunId: run.id,
          skipAutoRebase: Boolean(run.mr_url),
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
        const eventTitle =
          result.pushStatus === 'unknown'
            ? `${result.localMerged ? '已本地合并' : '本地合并已保留'} ${result.sourceBranch} → ${result.targetBranch}，推送结果待确认`
            : result.pushStatus === 'failed'
              ? `${result.localMerged ? '已本地合并' : '本地合并已保留'} ${result.sourceBranch} → ${result.targetBranch}，但推送失败`
              : result.strategy === 'push-only'
                ? result.alreadyDelivered
                  ? `远程 ${result.targetBranch} 已包含 ${result.sourceBranch}，无需重复推送`
                  : `已补推 ${result.targetBranch}（含 ${result.sourceBranch}）`
                : `已本地合并 ${result.sourceBranch} → ${result.targetBranch}${result.pushed ? ' 并推送' : ''}`;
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
          recordAndEmit(run.id, {
            kind: 'system',
            title: eventTitle,
            content: eventContentParts.filter(Boolean).join('\n'),
            meta: result as unknown as Record<string, unknown>,
          });
          const latestRun = getRunById(run.id);
          const allowedToComplete =
            latestRun &&
            (latestRun.status === 'waiting_review' ||
              latestRun.status === 'failed' ||
              latestRun.status === 'aborted');
          if (allowedToComplete && result.pushStatus !== 'failed' && result.pushStatus !== 'unknown') {
            updateAndBroadcastRun(run.id, { status: 'completed' });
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
        res.json(result);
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
    const initialRun = getRunById(req.params.id);
    if (!initialRun) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const releaseControl = acquireRunControlLock(initialRun.id, '创建合并请求');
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
      const repo = getRepoById(run.repo_id);
      if (isNonGitRun(run, repo)) {
        res.status(400).json({ error: '当前会话运行在非 Git 目录或独立测试工作区，不支持创建 MR' });
        return;
      }
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
      const sourceBranch =
        typeof req.body?.sourceBranch === 'string' && req.body.sourceBranch.trim()
          ? req.body.sourceBranch.trim()
          : run.branch_name;
      const targetBranch =
        typeof req.body?.targetBranch === 'string' && req.body.targetBranch.trim()
          ? req.body.targetBranch.trim()
          : run.base_branch;
      if (!sourceBranch || !isSafeBranchName(sourceBranch) || !targetBranch || !isSafeBranchName(targetBranch)) {
        res.status(400).json({ error: '源分支或目标分支名称无效' });
        return;
      }
      const codeupRepoId =
        (typeof req.body?.codeupRepoId === 'string' && req.body.codeupRepoId.trim()) ||
        repo?.codeup_repo_id ||
        '';

      const mr = await createCodeupChangeRequest({
        codeupRepoId,
        sourceBranch,
        targetBranch,
        title: title || `[${run.workitem_serial}] ${run.workitem_subject}`,
        description: description || run.summary,
        workitemId: run.workitem_id,
      });

      const latestRun = getRunById(run.id) || run;
      const stillIdle = !isRunActive(run.id) && latestRun.status !== 'running' && latestRun.status !== 'queued';
      const legacyCp = !latestRun.cross_state ? getResumableCrossCheckpoint(latestRun) : null;
      updateAndBroadcastRun(run.id, {
        mr_url: mr.webUrl,
        ...(stillIdle ? { status: 'completed' } : {}),
        ...(legacyCp ? { cross_state: JSON.stringify(legacyCp) } : {}),
      });
      recordAndEmit(run.id, {
        kind: 'system',
        title: `已创建 Codeup MR (${sourceBranch} → ${targetBranch})`,
        content: mr.webUrl || JSON.stringify(mr.raw),
        meta: mr as unknown as Record<string, unknown>,
      });
      res.json({ mr });
    } finally {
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
      if (!run.worktree_path) continue;
      if (run.workspace_mode === 'direct') continue;
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'waiting_review') {
        continue;
      }
      assertUpdateIdle();
      const resItem = await tryBatchCleanupWorktree({
        worktreePath: run.worktree_path,
        runId: run.id,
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
    const result = openWorktreeExternally(run.worktree_path, target);
    res.json({ ok: true, target, ...result });
  } catch (err) {
    next(err);
  }
});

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
    const resolved = resolveAllowedRunLocalFile({
      runId: run.id,
      worktreePath: run.worktree_path,
      repoLocalPath: repo?.local_path,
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
    const resolved = resolveAllowedRunLocalFile({
      runId: run.id,
      worktreePath: run.worktree_path,
      repoLocalPath: repo?.local_path,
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
      const revertRepo = run.repo_id ? getRepoById(run.repo_id) : undefined;
      if (isNonGitRun(run, revertRepo)) {
        res.status(400).json({ error: '当前会话运行在非 Git 目录，不支持 Git 单文件撤销' });
        return;
      }
      if (run.workspace_mode === 'direct') {
        const busyDirect = hasActiveDirectRunOnRepo(run.repo_id, run.id);
        if (busyDirect) {
          res.status(409).json({
            error: `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，禁止在运行期间撤销文件`,
          });
          return;
        }
        if (isRepoMergeActive(run.worktree_path)) {
          res.status(409).json({
            error: '主仓库当前正在执行分支合并，请等待合并完成后再撤销文件',
          });
          return;
        }
      }
      const releaseRevertLock = acquireWorkspaceWriteLock(run.worktree_path, '单文件撤销');
      let result;
      try {
        try {
          await assertWorktreeBranchMatch(run.worktree_path, run.branch_name, {
            requireWritable: true,
            actionLabel: '单文件撤销',
            branchRules: getRepoById(run.repo_id),
            expectedRepoIdentity: run.repo_common_dir || undefined,
          });
        } catch (err) {
          const status =
            typeof (err as { status?: unknown })?.status === 'number'
              ? (err as { status: number }).status
              : 400;
          res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
        result = await revertWorktreeFile(run.worktree_path, filePath, oldPath || undefined);
      } finally {
        releaseRevertLock();
      }
      recordAndEmit(run.id, {
        kind: 'system',
        title: result.action === 'deleted' ? `已删除新增文件 ${result.filePath}` : `已撤销文件改动 ${result.filePath}`,
        content: `操作路径：${result.filePath}`,
        meta: result as unknown as Record<string, unknown>,
      });
      res.json({ ok: true, ...result });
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
    const reviewRepo = run.repo_id ? getRepoById(run.repo_id) : undefined;
    if (isNonGitRun(run, reviewRepo)) {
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
    const resumeRepo = run.repo_id ? getRepoById(run.repo_id) : undefined;
    if (isNonGitRun(run, resumeRepo)) {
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

runsRouter.post('/:id/cleanup', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const initialRun = getRunById(req.params.id);
    if (!initialRun) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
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
      const repo = getRepoById(run.repo_id);
      if (run.workspace_mode === 'direct' || !isManagedWorktreePath(run.worktree_path, repo?.local_path)) {
        res.status(400).json({ error: '主目录直连模式或非受管目录禁止清理' });
        return;
      }
      if (repo?.local_path && isRepoCommonMergeActive(repo.local_path)) {
        res.status(409).json({ error: '当前仓库正在执行分支合并，请等待合并完成后再清理 Worktree' });
        return;
      }
      const deleteBranch = req.body?.deleteBranch === true;
      const releaseSharedMeta = repo?.local_path
        ? acquireRepoSharedMetaOp(repo.local_path, '清理 Worktree')
        : () => {};
      let releaseCleanupLock: (() => void) | null = null;
      try {
        releaseCleanupLock = acquireWorkspaceWriteLock(run.worktree_path, '清理 Worktree');
        const existingReg = getWorktreeRegistryEntry(run.worktree_path);
        const wtBaseName = path.basename(run.worktree_path);
        const isLegacyPreRegistryMatch =
          !existingReg &&
          Boolean(run.id) &&
          (wtBaseName.endsWith(`-${run.id}`) || wtBaseName.endsWith(`-${run.id.slice(0, 6)}`));
        const cleanRes = await cleanupWorktree(
          repo?.local_path || '',
          run.worktree_path,
          run.branch_name,
          deleteBranch,
          {
            force: true,
            expectedRunId: run.id,
            requireRegistry: !isLegacyPreRegistryMatch,
            branchRules: repo,
          }
        );
        if (!cleanRes.removed) {
          res.status(409).json({
            error: `清理 Worktree 失败（目录已保留以确保安全）：${cleanRes.reason || '未知原因'}`,
          });
          return;
        }
        updateAndBroadcastRun(run.id, { worktree_path: '' });
      } finally {
        releaseCleanupLock?.();
        releaseSharedMeta();
      }
      res.json({ ok: true });
    } finally {
      releaseControl();
    }
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/recreate-worktree', async (req, res, next) => {
  try {
    const result = await recreateRunWorktree(req.params.id);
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
        const repo = getRepoById(latestRun.repo_id);
        if (
          (repo?.local_path && isRepoCommonMergeActive(repo.local_path)) ||
          (latestRun.worktree_path && isRepoCommonMergeActive(latestRun.worktree_path))
        ) {
          res.status(409).json({
            error: '所属仓库当前正在执行本地分支合并，请等待合并完成后再删除运行记录',
          });
          return;
        }
        let worktreeWarning = '';
        if (
          latestRun.workspace_mode !== 'direct' &&
          latestRun.worktree_path &&
          isManagedWorktreePath(latestRun.worktree_path, repo?.local_path)
        ) {
          // A conflicting write must reject deletion before any queue or run data is discarded.
          const releaseWtLock = acquireWorkspaceWriteLock(latestRun.worktree_path, '删除运行记录清理');
          let cleanRes: Awaited<ReturnType<typeof cleanupWorktree>> | null = null;
          let cleanErrMsg = '';
          try {
            const existingReg = getWorktreeRegistryEntry(latestRun.worktree_path);
            const wtBaseName = path.basename(latestRun.worktree_path);
            const isLegacyPreRegistryMatch =
              !existingReg &&
              Boolean(latestRun.id) &&
              (wtBaseName.endsWith(`-${latestRun.id}`) ||
                wtBaseName.endsWith(`-${latestRun.id.slice(0, 6)}`));
            cleanRes = await cleanupWorktree(
              repo?.local_path || '',
              latestRun.worktree_path,
              latestRun.branch_name,
              false,
              {
                force: forceDelete,
                expectedRunId: latestRun.id,
                requireRegistry: !isLegacyPreRegistryMatch,
              }
            );
          } catch (cleanErr) {
            // Do not block deleting DB record when Windows holds a lock (e.g. VS Code open)
            cleanErrMsg = cleanErr instanceof Error ? cleanErr.message : String(cleanErr);
          } finally {
            releaseWtLock();
          }
          if (cleanRes && !cleanRes.removed && cleanRes.reason === 'repo_merge_active') {
            res.status(409).json({
              error: '所属仓库当前正在执行本地分支合并，请等待合并完成后再删除运行记录',
            });
            return;
          }
          if (!forceDelete && cleanRes && !cleanRes.removed && cleanRes.reason === 'dirty') {
            res.status(409).json({
              error:
                '该隔离 Worktree 内仍有未提交的代码改动，为防止误删代码已暂停删除；请先提交改动，或确认强制删除以放弃未提交改动。',
              code: 'WORKTREE_DIRTY',
            });
            return;
          }
          if (cleanErrMsg || (cleanRes && !cleanRes.removed)) {
            worktreeWarning = `运行记录已删除，但临时目录未能完全清理（${cleanErrMsg || cleanRes?.reason || '可能正被 VS Code 或终端占用'}），稍后可在「设置 → 存储清理」中手动清理。`;
          }
        } else if (latestRun.worktree_path && isRepoMergeActive(latestRun.worktree_path)) {
          res.status(409).json({ error: '工作目录仍在执行写操作，请等待完成后再删除运行记录' });
          return;
        }
        deleteRunRecord(latestRun.id);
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
    { preserveUpdatedAt: true }
  );
  res.json({
    ok: true,
    run: sanitizeRunForClient(
      updated || { ...run, test_verdict: verdict, test_verdict_source: 'manual' }
    ),
  });
});

runsRouter.get('/:id/screenshots', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
    return;
  }
  const repo = run.repo_id ? getRepoById(run.repo_id) : undefined;
  const rawSeq = typeof req.query.reportEventSeq === 'string' ? Number(req.query.reportEventSeq) : NaN;
  const reportEventSeq = Number.isInteger(rawSeq) && rawSeq > 0 ? rawSeq : undefined;
  const events = listRunMessageEvents(run.id);
  const screenshots = listRunScreenshots(run, events, repo?.local_path, { reportEventSeq });
  res.json({
    screenshots,
    worktreePath: run.worktree_path || '',
  });
});
