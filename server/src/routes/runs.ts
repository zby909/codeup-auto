import { Router } from 'express';
import { isProtectedBranch } from '../config.js';
import {
  deleteRunRecord,
  getRepoById,
  getRunById,
  listRunEventsWindow,
  listRuns,
  listRunsWithWorktree,
} from '../db/index.js';
import {
  cleanupWorktree,
  commitAndPushWorktree,
  getWorktreeDiff,
  hasDirtyWorktree,
  inspectGitRepo,
  isManagedWorktreePath,
  isSafeBranchName,
  mergeBranchesLocal,
  openWorktreeExternally,
  revertWorktreeFile,
  runCheckCommand,
} from '../git/service.js';
import { generateDeliveryDraft } from '../llm/openai.js';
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
  isRunActive,
  recordAndEmit,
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
import { createCodeupChangeRequest } from '../yunxiao/client.js';

export const runsRouter = Router();

const SAFE_CLI_OPTION_RE = /^[a-zA-Z0-9._/:@+-]{1,120}$/;

function validateOptionalCliArg(label: string, raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!SAFE_CLI_OPTION_RE.test(trimmed)) {
    throw new Error(`${label} 包含非法字符：${trimmed.slice(0, 40)}`);
  }
  return trimmed;
}

function parseStrictRunMode(raw: unknown, fallback?: RunMode): RunMode | undefined {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const trimmed = String(raw).trim();
  if (trimmed === 'plan' || trimmed === 'execute') return trimmed;
  throw new Error(`无效的执行模式："${trimmed}"（仅支持 plan / execute）`);
}

runsRouter.get('/', (req, res) => {
  const workitemId = typeof req.query.workitemId === 'string' ? req.query.workitemId : undefined;
  res.json({
    runs: listRuns(workitemId),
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
    const rawRunner = String(body.runner || 'agy').trim();
    const runner = (['agy', 'codex', 'pi'].includes(rawRunner) ? rawRunner : 'agy') as RunnerType;
    let mode: RunMode;
    let model: string | undefined;
    let effort: string | undefined;
    try {
      mode = parseStrictRunMode(body.mode, 'plan')!;
      model = validateOptionalCliArg('模型名称', body.model);
      effort = validateOptionalCliArg('思考强度', body.effort);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const permissionMode =
      typeof body.permissionMode === 'string' &&
      ['workspace', 'full', 'readonly'].includes(body.permissionMode)
        ? (body.permissionMode as PermissionMode)
        : undefined;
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
    if (!repoId) {
      res.status(400).json({ error: '请先选择目标本地代码仓库' });
      return;
    }

    const run = await startNewTaskRun({
      workitemId,
      repoId,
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

    res.json({ run });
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
    run,
    events: windowed.events,
    eventsMeta: windowed.meta,
    active: isRunActive(run.id),
    crossCheckpoint,
    queue: getRunQueue(run.id),
  });
});

runsRouter.get('/:id/events', (req, res) => {
  const run = getRunById(req.params.id);
  if (!run) {
    res.status(404).json({ error: '未找到执行记录' });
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
  res.write(`event: run_status\ndata: ${JSON.stringify(run)}\n\n`);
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
  const runner = (['agy', 'codex', 'pi'].includes(rawRunner) ? rawRunner : undefined) as
    | RunnerType
    | undefined;
  const model = validateOptionalCliArg('模型名称', body?.model);
  const effort = validateOptionalCliArg('思考强度', body?.effort);
  const permissionMode =
    typeof body?.permissionMode === 'string' &&
    ['workspace', 'full', 'readonly'].includes(body.permissionMode)
      ? (body.permissionMode as PermissionMode)
      : undefined;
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
    res.json({ run, queue: getRunQueue(req.params.id) });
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
    res.json(result);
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
    res.json(result);
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/queue/:itemId/run-now', async (req, res, next) => {
  try {
    const result = await runQueuedFollowupNow(req.params.id, req.params.itemId);
    res.json(result);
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

runsRouter.get('/:id/diff', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    const diff = await getWorktreeDiff(run.worktree_path, run.base_branch);
    res.json({ diff });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/check', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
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
    const result = await runCheckCommand(run.worktree_path, command);
    recordAndEmit(run.id, {
      kind: result.exitCode === 0 ? 'command' : 'error',
      title: `手动校验 ${result.exitCode === 0 ? '通过' : '失败'} (${(result.durationMs / 1000).toFixed(1)}s)`,
      content: `$ ${command}\n${result.output.slice(0, 6000)}`,
      meta: { exitCode: result.exitCode, durationMs: result.durationMs },
    });
    res.json(result);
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
    const diff = await getWorktreeDiff(run.worktree_path, run.base_branch);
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
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    if (isRunActive(run.id)) {
      res.status(400).json({ error: 'AI 正在运行中，请等待本轮完成或先中止后再提交/推送' });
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
    }
    const commitMessage =
      typeof req.body?.commitMessage === 'string' ? req.body.commitMessage.trim() : '';
    const push = req.body?.push !== false;
    if (!commitMessage) {
      res.status(400).json({ error: 'Commit Message 不能为空' });
      return;
    }

    const result = await commitAndPushWorktree(
      run.worktree_path,
      run.branch_name,
      commitMessage,
      push
    );
    recordAndEmit(run.id, {
      kind: 'system',
      title: push ? `已提交并推送分支 ${run.branch_name}` : `已本地提交 ${result.commitHash}`,
      content: `${commitMessage}\n${result.output}`,
      meta: result as unknown as Record<string, unknown>,
    });
    if (push) {
      updateAndBroadcastRun(run.id, { status: 'completed' });
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/merge-local', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    if (isRunActive(run.id)) {
      res.status(400).json({ error: 'AI 正在运行中，请等待本轮完成或先中止后再执行分支合并' });
      return;
    }
    const repo = getRepoById(run.repo_id);
    if (!repo) {
      res.status(404).json({ error: '未找到关联本地仓库' });
      return;
    }
    const busyDirect = hasActiveDirectRunOnRepo(repo.id);
    if (busyDirect) {
      res.status(409).json({
        error: `主仓库当前有直连任务 [${busyDirect.workitem_serial}] 正在运行，禁止在运行期间切换/合并分支`,
      });
      return;
    }
    const sourceBranch =
      typeof req.body?.sourceBranch === 'string' && req.body.sourceBranch.trim()
        ? req.body.sourceBranch.trim()
        : run.branch_name;
    const targetBranch =
      typeof req.body?.targetBranch === 'string' && req.body.targetBranch.trim()
        ? req.body.targetBranch.trim()
        : run.base_branch;
    const pushTarget = req.body?.pushTarget === true || req.body?.pushBase === true;
    const allowReleaseTarget = req.body?.allowReleaseTarget === true;

    const result = await mergeBranchesLocal({
      repoLocalPath: repo.local_path,
      sourceBranch,
      targetBranch,
      pushTarget,
      allowReleaseTarget,
      sourceWorktreePath: sourceBranch === run.branch_name ? run.worktree_path : undefined,
    });
    recordAndEmit(run.id, {
      kind: 'system',
      title: `已本地合并 ${result.sourceBranch} → ${result.targetBranch}${pushTarget ? ' 并推送' : ''}`,
      content: result.output,
      meta: result as unknown as Record<string, unknown>,
    });
    if (run.status !== 'running') {
      updateAndBroadcastRun(run.id, { status: 'completed' });
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/create-mr', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    if (isRunActive(run.id)) {
      res.status(400).json({ error: 'AI 正在运行中，请等待本轮完成或先中止后再创建 MR' });
      return;
    }
    const repo = getRepoById(run.repo_id);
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

    updateAndBroadcastRun(run.id, { mr_url: mr.webUrl, status: 'completed' });
    recordAndEmit(run.id, {
      kind: 'system',
      title: `已创建 Codeup MR (${sourceBranch} → ${targetBranch})`,
      content: mr.webUrl || JSON.stringify(mr.raw),
      meta: mr as unknown as Record<string, unknown>,
    });
    res.json({ mr });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/cleanup-completed', async (req, res, next) => {
  try {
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
    for (const run of runs) {
      if (requestedIds && !requestedIds.has(run.id)) continue;
      if (!run.worktree_path) continue;
      if (run.workspace_mode === 'direct') continue;
      if (isRunActive(run.id) || run.status === 'running' || run.status === 'waiting_review') {
        continue;
      }
      // Protect non-completed runs (failed/aborted) that still hold uncommitted changes,
      // resumable cross-review checkpoints, or queued followups from silent batch deletion.
      if (run.status !== 'completed') {
        const hasResumableState =
          Boolean(getResumableCrossCheckpoint(run)) || getRunQueue(run.id).length > 0;
        if (hasResumableState || (await hasDirtyWorktree(run.worktree_path))) {
          skippedProtected++;
          continue;
        }
      }
      const repo = getRepoById(run.repo_id);
      if (isManagedWorktreePath(run.worktree_path, repo?.local_path)) {
        try {
          await cleanupWorktree(repo?.local_path || '', run.worktree_path, run.branch_name, false);
          updateAndBroadcastRun(run.id, { worktree_path: '' });
          cleaned++;
        } catch {
          // continue cleaning remaining worktrees
        }
      }
    }
    res.json({ ok: true, cleaned, skippedProtected });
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

runsRouter.post('/:id/revert-file', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    if (isRunActive(run.id)) {
      res.status(400).json({ error: 'AI 正在运行中，请等待完成或中止后再撤销文件' });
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
      const insp = await inspectGitRepo(run.worktree_path);
      if (!insp.valid) {
        res.status(400).json({ error: `主目录仓库不可用：${insp.error}` });
        return;
      }
      const curBranch = (insp.currentBranch || '').trim();
      if (isProtectedBranch(curBranch)) {
        res.status(400).json({
          error: `硬护栏拦截：主目录当前位于受保护分支 "${curBranch}"，禁止执行单文件撤销`,
        });
        return;
      }
      if (run.branch_name && curBranch && curBranch !== run.branch_name) {
        res.status(400).json({
          error: `硬护栏拦截：主目录当前已切到分支 "${curBranch}"，与任务记录分支 "${run.branch_name}" 不一致，已阻止单文件撤销`,
        });
        return;
      }
    }
    const filePath = typeof req.body?.filePath === 'string' ? req.body.filePath.trim() : '';
    const oldPath = typeof req.body?.oldPath === 'string' ? req.body.oldPath.trim() : '';
    if (!filePath) {
      res.status(400).json({ error: '缺少 filePath' });
      return;
    }
    const result = await revertWorktreeFile(run.worktree_path, filePath, oldPath || undefined);
    recordAndEmit(run.id, {
      kind: 'system',
      title: result.action === 'deleted' ? `已删除新增文件 ${result.filePath}` : `已撤销文件改动 ${result.filePath}`,
      content: `操作路径：${result.filePath}`,
      meta: result as unknown as Record<string, unknown>,
    });
    res.json({ ok: true, ...result });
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
    const rawReviewRunner = typeof req.body?.runner === 'string' ? req.body.runner.trim() : '';
    const reviewerRunner = (
      ['agy', 'codex', 'pi'].includes(rawReviewRunner)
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

    const result = await startCrossReviewSession({
      runId: run.id,
      reviewerRunner,
      reviewerModel,
      reviewerEffort,
      autoFix,
      untilPass,
      maxFixRounds,
      customPrompt,
    });

    res.json({ ok: true, run: result.run, crossSessionId: result.crossSessionId });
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
    const result = await resumeCrossReviewSession(run.id);
    res.json({ ok: true, run: result.run, crossSessionId: result.crossSessionId });
  } catch (err) {
    next(err);
  }
});

runsRouter.post('/:id/cleanup', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (!run) {
      res.status(404).json({ error: '未找到执行记录' });
      return;
    }
    if (isRunActive(run.id)) {
      res.status(400).json({ error: '任务仍在运行中，请先中止后再清理 worktree' });
      return;
    }
    const repo = getRepoById(run.repo_id);
    if (run.workspace_mode === 'direct' || !isManagedWorktreePath(run.worktree_path, repo?.local_path)) {
      res.status(400).json({ error: '主目录直连模式或非受管目录禁止清理' });
      return;
    }
    const deleteBranch = req.body?.deleteBranch === true;
    if (run.worktree_path && isManagedWorktreePath(run.worktree_path, repo?.local_path)) {
      await cleanupWorktree(repo?.local_path || '', run.worktree_path, run.branch_name, deleteBranch);
    }
    updateAndBroadcastRun(run.id, { worktree_path: '' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

runsRouter.delete('/:id', async (req, res, next) => {
  try {
    const run = getRunById(req.params.id);
    if (run) {
      clearRunQueue(run.id);
      await abortAndWaitRun(run.id, 4_000);
      const repo = getRepoById(run.repo_id);
      if (
        run.workspace_mode !== 'direct' &&
        run.worktree_path &&
        isManagedWorktreePath(run.worktree_path, repo?.local_path)
      ) {
        try {
          await cleanupWorktree(repo?.local_path || '', run.worktree_path, run.branch_name, false);
        } catch {
          // Do not block deleting DB record when Windows holds a lock (e.g. VS Code open); storage cleanup will reclaim it later
        }
      }
      cleanupRunDiskAssets(run.id);
      deleteRunRecord(run.id);
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
