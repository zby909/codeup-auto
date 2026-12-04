import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { isProtectedBranch, PI_SESSIONS_DIR, RUN_ASSETS_DIR } from '../config.js';
import {
  appendRunEvent,
  createRunRecord,
  getRepoById,
  getRunById,
  getSettings,
  getWorkitemPrefs,
  listRunEvents,
  saveSettings,
  updateRunRecord,
  upsertWorkitemPrefs,
  type CrossReviewCheckpoint,
  type RunEventRecord,
  type RunRecord,
  type WorkitemPrefsRecord,
} from '../db/index.js';
import {
  createTaskWorktree,
  getWorktreeDiff,
  inspectGitRepo,
  prepareDirectWorkspace,
} from '../git/service.js';
import { resolveAttachmentMeta, resolveSafeUploadPath } from '../routes/uploads.js';
import { getWorkitemDetail, saveWorkitemImagesForRun } from '../yunxiao/client.js';
import { startAgyRun } from './agy.js';
import { startCodexRun } from './codex.js';
import {
  getPreferredPiDefaultModel,
  getRunnerModelsCatalog,
  resolveEffectiveEffort,
} from './models.js';
import { startPiRun } from './pi.js';
import { buildFollowupPrompt, buildInitialPrompt, type PromptAttachment } from './prompt.js';
import { resolveSystemProxyEnv } from './proxy.js';
import {
  buildCoderFixFromReviewPrompt,
  buildCoderResumeFixPrompt,
  buildCrossReverifyPrompt,
  buildCrossReviewPrompt,
  parseReviewVerdict,
} from './review.js';
import type {
  PermissionMode,
  RunMode,
  RunnerExecutionParams,
  RunnerType,
  RunningHandle,
  WorkspaceMode,
} from './types.js';

export interface QueuedFollowupItem {
  id: string;
  message: string;
  mode?: RunMode;
  runner?: RunnerType;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  userImageFiles?: string[];
  userAttachmentFiles?: string[];
  createdAt: number;
}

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

const activeHandles = new Map<string, RunningHandle>();
const subscribers = new Map<string, Set<Response>>();
const globalSubscribers = new Set<Response>();
const runQueues = new Map<string, QueuedFollowupItem[]>();
const steeringRuns = new Set<string>();
const steeredAbortHandles = new WeakSet<RunningHandle>();

interface PendingRunGuard {
  handle: RunningHandle;
  isAborted: () => boolean;
  finish: (result?: { exitCode: number; summary: string; error?: string }) => void;
}

function createPendingHandle(runId: string): PendingRunGuard {
  let aborted = false;
  let settled = false;
  let resolveDone!: (r: { exitCode: number; summary: string; error?: string }) => void;
  const done = new Promise<{ exitCode: number; summary: string; error?: string }>((r) => {
    resolveDone = r;
  });
  const handle: RunningHandle = {
    abort: () => {
      aborted = true;
      if (!settled) {
        settled = true;
        resolveDone({ exitCode: 130, summary: '', error: '已手动中止执行' });
      }
    },
    done,
  };
  activeHandles.set(runId, handle);
  return {
    handle,
    isAborted: () => aborted,
    finish: (result) => {
      if (!settled) {
        settled = true;
        resolveDone(result || { exitCode: 0, summary: '' });
      }
      if (activeHandles.get(runId) === handle) {
        activeHandles.delete(runId);
      }
    },
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getRunQueue(runId: string): QueuedFollowupItem[] {
  const list = runQueues.get(runId);
  return list ? list.map((item) => ({ ...item })) : [];
}

function broadcastRunQueue(runId: string): void {
  const queue = getRunQueue(runId);
  broadcastToRun(runId, 'queue_update', { runId, queue });
}

export function clearRunQueue(runId: string): QueuedFollowupItem[] {
  if (runQueues.has(runId)) {
    runQueues.delete(runId);
  }
  broadcastRunQueue(runId);
  return [];
}

export function removeQueuedFollowup(
  runId: string,
  itemId: string
): { removed: QueuedFollowupItem | null; queue: QueuedFollowupItem[] } {
  const list = runQueues.get(runId);
  if (!list || list.length === 0) {
    return { removed: null, queue: [] };
  }
  const idx = list.findIndex((x) => x.id === itemId);
  if (idx < 0) {
    return { removed: null, queue: getRunQueue(runId) };
  }
  const [removed] = list.splice(idx, 1);
  if (list.length === 0) {
    runQueues.delete(runId);
  }
  broadcastRunQueue(runId);
  return { removed, queue: getRunQueue(runId) };
}

async function drainNextQueuedFollowup(runId: string): Promise<void> {
  if (activeHandles.has(runId) || steeringRuns.has(runId)) return;
  const list = runQueues.get(runId);
  if (!list || list.length === 0) return;

  const next = list.shift()!;
  if (list.length === 0) {
    runQueues.delete(runId);
  }
  broadcastRunQueue(runId);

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
    // Re-insert at front so user never loses their queued prompt
    const current = runQueues.get(runId) || [];
    current.unshift(next);
    runQueues.set(runId, current);
    broadcastRunQueue(runId);
    const msg = err instanceof Error ? err.message : String(err);
    recordAndEmit(runId, {
      kind: 'error',
      title: '排队追问自动执行失败（已放回队列）',
      content: msg,
    });
  }
}

function broadcastToRun(runId: string, eventName: string, payload: unknown): void {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  const set = subscribers.get(runId);
  if (set) {
    for (const res of set) {
      try {
        res.write(data);
      } catch {
        set.delete(res);
      }
    }
    if (set.size === 0) {
      subscribers.delete(runId);
    }
  }
  if (eventName === 'run_status') {
    for (const res of globalSubscribers) {
      try {
        res.write(data);
      } catch {
        globalSubscribers.delete(res);
      }
    }
  }
}

export function subscribeRunStream(runId: string, res: Response): () => void {
  let set = subscribers.get(runId);
  if (!set) {
    set = new Set();
    subscribers.set(runId, set);
  }
  set.add(res);
  return () => {
    set?.delete(res);
    if (set && set.size === 0) subscribers.delete(runId);
  };
}

export function subscribeGlobalStream(res: Response): () => void {
  globalSubscribers.add(res);
  return () => {
    globalSubscribers.delete(res);
  };
}

export function recordAndEmit(
  runId: string,
  ev: Omit<RunEventRecord, 'id' | 'seq' | 'run_id' | 'created_at' | 'meta'> & {
    meta?: Record<string, unknown>;
  }
): RunEventRecord | undefined {
  if (!getRunById(runId)) return undefined;
  const saved = appendRunEvent({
    run_id: runId,
    kind: ev.kind,
    title: ev.title,
    content: ev.content,
    meta: JSON.stringify(ev.meta || {}),
    created_at: Date.now(),
  });
  broadcastToRun(runId, 'event', saved);
  return saved;
}

export function updateAndBroadcastRun(
  runId: string,
  patch: Partial<RunRecord>
): RunRecord | undefined {
  const updated = updateRunRecord(runId, patch);
  if (updated) {
    broadcastToRun(runId, 'run_status', updated);
  }
  return updated;
}

function buildExtraEnv(runner: RunnerType): Record<string, string> {
  const settings = getSettings();
  const env: Record<string, string> = {
    ...resolveSystemProxyEnv(),
  };
  if (runner === 'pi' && settings.openai_api_key.trim()) {
    env.OPENAI_API_KEY = settings.openai_api_key.trim();
    if (settings.openai_base_url.trim()) {
      env.OPENAI_BASE_URL = settings.openai_base_url.trim();
    }
  }
  return env;
}

function resolveModelAndProvider(
  runner: RunnerType,
  requestedModel?: string
): { model: string; provider: string } {
  const settings = getSettings();
  if (runner === 'codex') {
    return { model: requestedModel?.trim() || settings.codex_model.trim(), provider: '' };
  }
  if (runner === 'pi') {
    return {
      model: requestedModel?.trim() || settings.pi_model.trim() || getPreferredPiDefaultModel(),
      provider: settings.pi_provider.trim(),
    };
  }
  return { model: requestedModel?.trim() || settings.agy_model.trim(), provider: '' };
}

function launchRunnerProcess(
  runner: RunnerType,
  execParams: RunnerExecutionParams
): RunningHandle {
  if (runner === 'codex') return startCodexRun(execParams);
  if (runner === 'pi') return startPiRun(execParams);
  return startAgyRun(execParams);
}

function copyUserImagesForRun(
  userImageFiles: string[] | undefined,
  runId: string,
  turnPrefix: string
): string[] {
  if (!Array.isArray(userImageFiles) || userImageFiles.length === 0) return [];
  const dir = path.join(RUN_ASSETS_DIR, runId, 'images');
  fs.mkdirSync(dir, { recursive: true });
  const copied: string[] = [];
  let idx = 0;
  for (const filename of userImageFiles) {
    if (idx >= 8) break;
    const src = resolveSafeUploadPath(String(filename || ''));
    if (!src) continue;
    idx++;
    const dest = path.join(dir, `${turnPrefix}-${idx}-${path.basename(src)}`);
    try {
      fs.copyFileSync(src, dest);
      copied.push(dest);
    } catch {
      // ignore unreadable file
    }
  }
  return copied;
}

function copyUserAttachmentsForRun(
  userAttachmentFiles: string[] | undefined,
  runId: string,
  turnPrefix: string
): PromptAttachment[] {
  if (!Array.isArray(userAttachmentFiles) || userAttachmentFiles.length === 0) return [];
  const dir = path.join(RUN_ASSETS_DIR, runId, 'attachments');
  fs.mkdirSync(dir, { recursive: true });
  const results: PromptAttachment[] = [];
  let idx = 0;
  for (const filename of userAttachmentFiles) {
    if (idx >= 8) break;
    const meta = resolveAttachmentMeta(String(filename || ''));
    if (!meta) continue;
    idx++;
    const safeBase = meta.originalName.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const outPath = path.join(dir, `${turnPrefix}-${idx}-${safeBase}.md`);
    try {
      fs.writeFileSync(outPath, meta.extractedText, 'utf8');
      results.push({
        name: meta.originalName,
        localPath: outPath,
        extractedText: meta.extractedText,
      });
    } catch {
      // ignore write failure
    }
  }
  return results;
}

function parseUploadFilenames(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const arr = JSON.parse(rawJson) as unknown[];
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        if (resolveSafeUploadPath(item.trim())) out.push(item.trim());
      } else if (item && typeof item === 'object' && typeof (item as { filename?: unknown }).filename === 'string') {
        const fn = ((item as { filename: string }).filename || '').trim();
        if (fn && resolveSafeUploadPath(fn)) out.push(fn);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function listLegacyCopiedBasenames(runId: string, subdir: 'images' | 'attachments'): string[] {
  try {
    const dir = path.join(RUN_ASSETS_DIR, runId, subdir);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

interface WorkitemContextDelta {
  latestNotes: string;
  notesChanged: boolean;
  allImageFilenames: string[];
  newImageFilenames: string[];
  allAttachmentFilenames: string[];
  newAttachmentFilenames: string[];
}

function computeWorkitemContextDelta(
  run: RunRecord,
  prefs?: WorkitemPrefsRecord
): WorkitemContextDelta {
  const latestNotes = prefs ? prefs.user_notes || '' : run.user_notes || '';
  const allImageFilenames = parseUploadFilenames(prefs?.user_images);
  const allAttachmentFilenames = parseUploadFilenames(prefs?.user_attachments);

  const prevNotes =
    run.synced_user_notes !== undefined && run.synced_user_notes !== null
      ? run.synced_user_notes
      : run.user_notes || '';
  const notesChanged = latestNotes.trim() !== prevNotes.trim();

  let newImageFilenames: string[];
  if (run.synced_user_images !== undefined && run.synced_user_images !== null) {
    const prevSet = new Set(parseUploadFilenames(run.synced_user_images));
    newImageFilenames = allImageFilenames.filter((fn) => !prevSet.has(fn));
  } else {
    const legacyFiles = listLegacyCopiedBasenames(run.id, 'images');
    newImageFilenames = allImageFilenames.filter(
      (fn) => !legacyFiles.some((copied) => copied.endsWith(`-${path.basename(fn)}`))
    );
  }

  let newAttachmentFilenames: string[];
  if (run.synced_user_attachments !== undefined && run.synced_user_attachments !== null) {
    const prevSet = new Set(parseUploadFilenames(run.synced_user_attachments));
    newAttachmentFilenames = allAttachmentFilenames.filter((fn) => !prevSet.has(fn));
  } else {
    const legacyFiles = listLegacyCopiedBasenames(run.id, 'attachments');
    newAttachmentFilenames = allAttachmentFilenames.filter((fn) => {
      const meta = resolveAttachmentMeta(fn);
      if (!meta) return false;
      const safeBase = meta.originalName.replace(/[^a-zA-Z0-9._-]+/g, '_');
      return !legacyFiles.some((copied) => copied.endsWith(`-${safeBase}.md`));
    });
  }

  return {
    latestNotes,
    notesChanged,
    allImageFilenames,
    newImageFilenames,
    allAttachmentFilenames,
    newAttachmentFilenames,
  };
}

export function hasActiveRunForRepo(repoId: string): boolean {
  for (const activeId of activeHandles.keys()) {
    const r = getRunById(activeId);
    if (r && r.repo_id === repoId) {
      return true;
    }
  }
  return false;
}

export function hasActiveDirectRunOnRepo(repoId: string, excludeRunId?: string): RunRecord | undefined {
  for (const activeId of activeHandles.keys()) {
    if (excludeRunId && activeId === excludeRunId) continue;
    const r = getRunById(activeId);
    if (r && r.repo_id === repoId && r.workspace_mode === 'direct') {
      return r;
    }
  }
  return undefined;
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
  const repo = getRepoById(input.repoId);
  if (!repo) {
    throw new Error('所选本地代码仓库不存在，请先在设置中配置仓库');
  }

  const workspaceMode: WorkspaceMode = input.workspaceMode === 'direct' ? 'direct' : 'worktree';

  if (workspaceMode === 'direct') {
    const busyDirect = hasActiveDirectRunOnRepo(repo.id);
    if (busyDirect) {
      throw new Error(
        `仓库 "${repo.name}" 当前已有主目录直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其完成/中止，或切换为「隔离 Worktree」并行执行。`
      );
    }
    // Fail fast synchronously if user is on a protected branch and requested execute mode
    await prepareDirectWorkspace(repo, input.mode, input.baseBranch);
  }

  const workitem = await getWorkitemDetail(input.workitemId);
  const runId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const { model, provider } = resolveModelAndProvider(input.runner, input.model);
  const effort = (input.effort || '').trim();
  const settings = getSettings();
  const permissionMode: PermissionMode =
    input.permissionMode || settings.default_permission_mode || 'workspace';
  const baseBranch = (input.baseBranch || repo.base_branch || 'develop').trim();
  const now = Date.now();

  // Persist user's per-workitem & last-used selections automatically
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

  const initialRun = createRunRecord({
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

  // Register a cancellable placeholder handle immediately so abort/delete/direct-lock work during async init
  const pending = createPendingHandle(runId);

  // Launch asynchronously so HTTP POST returns immediately with runId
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
      const userImagePaths = copyUserImagesForRun(input.userImageFiles, runId, 'user-t1');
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
      pending.finish({ exitCode: 1, summary: '', error: err instanceof Error ? err.message : String(err) });
      const message = err instanceof Error ? err.message : String(err);
      recordAndEmit(runId, { kind: 'error', title: '任务初始化失败', content: message });
      updateAndBroadcastRun(runId, { status: 'failed', error_message: message });
    }
  })();

  return initialRun;
}

export async function continueTaskRun(input: ContinueTaskInput): Promise<RunRecord> {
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

  // Reserve slot immediately before any async check so double-clicks cannot start concurrent turns
  const pending = createPendingHandle(existing.id);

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
  } catch (err) {
    pending.finish({ exitCode: 1, summary: '' });
    throw err;
  }

  const nextRunner = input.runner || existing.runner;
  const switchingRunner = nextRunner !== existing.runner;
  const requestedModel =
    input.model !== undefined ? input.model.trim() : switchingRunner ? '' : existing.model;
  const { model, provider } = resolveModelAndProvider(nextRunner, requestedModel);
  const nextEffort =
    input.effort !== undefined ? input.effort.trim() : existing.effort || '';
  const nextPerm: PermissionMode =
    input.permissionMode || existing.permission_mode || 'workspace';

  const prevRunnerLabel = existing.runner.toUpperCase();
  const prevModelLabel = existing.actual_model || existing.model || '默认';
  const prevEffortLabel = existing.actual_effort || existing.effort || '默认';
  const prevPermLabel = existing.permission_mode || 'workspace';
  const nextRunnerLabel = nextRunner.toUpperCase();
  const nextModelLabel = model || '默认';
  const nextEffortLabel = nextEffort || '默认';

  const configChanged =
    nextRunner !== existing.runner ||
    model !== existing.model ||
    nextEffort !== (existing.effort || '') ||
    nextPerm !== prevPermLabel;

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
    user_notes: delta.latestNotes,
    synced_user_notes: delta.latestNotes,
    synced_user_images: JSON.stringify(delta.allImageFilenames),
    synced_user_attachments: JSON.stringify(delta.allAttachmentFilenames),
    cross_state: '',
    status: 'running',
    error_message: '',
  })!;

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
    if (nextPerm !== prevPermLabel) {
      diffs.push(`权限：${prevPermLabel} → ${nextPerm}`);
    }
    recordAndEmit(existing.id, {
      kind: 'system',
      title: '模型 / 思考强度 / 权限已切换（等待 CLI 运行时回传确认）',
      content: diffs.join('  |  '),
      meta: {
        isConfigSwitch: true,
        from: { runner: existing.runner, model: prevModelLabel, effort: prevEffortLabel, permissionMode: prevPermLabel },
        to: { runner: nextRunner, model: nextModelLabel, effort: nextEffortLabel, permissionMode: nextPerm },
      },
    });
  }

  const prevEvents = listRunEvents(existing.id);
  const turnIndex = prevEvents.filter((e) => e.kind === 'user').length + 1;
  const composerImagePaths = copyUserImagesForRun(
    input.userImageFiles,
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
  });

  if (needsHandoff) {
    void (async () => {
      try {
        const [workitem, diff] = await Promise.all([
          getWorkitemDetail(existing.workitem_id).catch(() => null),
          getWorktreeDiff(existing.worktree_path, existing.base_branch).catch(() => null),
        ]);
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
    });
  }

  return updated;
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
  if (resolvedEffort) {
    updateAndBroadcastRun(opts.runId, { actual_effort: resolvedEffort });
  }
  const handle = launchRunnerProcess(opts.runner, {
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

  activeHandles.set(opts.runId, handle);
  try {
    const result = await handle.done;
    const wasSteeredAbort = steeredAbortHandles.has(handle);
    if (activeHandles.get(opts.runId) === handle) {
      activeHandles.delete(opts.runId);
    }
    if (wasSteeredAbort) {
      // Aborted intentionally by steerTaskRun; replacement turn has taken over.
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
        content: opts.mode === 'plan' ? '请审阅方案，确认后可一键切换为「编码执行」。' : '请切换到「Diff 与交付」审阅改动并运行校验。',
      });
      updateAndBroadcastRun(opts.runId, {
        status: 'waiting_review',
        summary: result.summary || getRunById(opts.runId)?.summary || '',
        error_message: '',
      });
      if ((runQueues.get(opts.runId)?.length || 0) > 0) {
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

function parseSafeEventMeta(metaStr?: string): Record<string, unknown> {
  if (!metaStr) return {};
  try {
    const parsed = JSON.parse(metaStr);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractSessionIdFromSystemEvent(ev: RunEventRecord): string {
  const text = ev.content || '';
  const m =
    text.match(/Session:\s*([^\s|]+)/) ||
    text.match(/Conversation:\s*([^\s|]+)/) ||
    text.match(/Thread:\s*([^\s|]+)/);
  return m && m[1] && m[1] !== '-' ? m[1].trim() : '';
}

export function getResumableCrossCheckpoint(
  run: RunRecord,
  events?: RunEventRecord[]
): CrossReviewCheckpoint | null {
  if ((run.status !== 'aborted' && run.status !== 'failed') || !run.worktree_path) {
    return null;
  }

  // 1. Prefer explicitly persisted cross_state checkpoint
  if (run.cross_state && run.cross_state.trim()) {
    try {
      const parsed = JSON.parse(run.cross_state) as CrossReviewCheckpoint;
      if (
        parsed &&
        parsed.crossSessionId &&
        ['agy', 'codex', 'pi'].includes(parsed.reviewerRunner) &&
        (parsed.stage === 'reviewer' || parsed.stage === 'coder')
      ) {
        return { ...parsed, status: 'interrupted' };
      }
    } catch {
      // fall through to event reconstruction
    }
  }

  // 2. Fallback reconstruction from run_events for historical runs interrupted before cross_state existed
  const evList = events ?? listRunEvents(run.id);
  if (evList.length === 0) return null;

  let targetSessionId = '';
  let interruptedReason = run.error_message || '';
  for (let i = evList.length - 1; i >= 0; i--) {
    const ev = evList[i];
    const m = parseSafeEventMeta(ev.meta);
    if (ev.kind === 'error' && m.isCrossDialogue !== true && ev.title.startsWith('进程中断')) {
      interruptedReason = ev.title;
      continue;
    }
    if (m.isCrossDialogue !== true) {
      return null;
    }
    // Completed cross-review normally -> not resumable
    if (ev.kind === 'done' && (m.verdict === 'PASS' || m.verdict === 'NEEDS_FIX')) {
      return null;
    }
    if (typeof m.crossSessionId === 'string' && m.crossSessionId) {
      targetSessionId = m.crossSessionId;
      if (ev.kind === 'done' && ev.content) interruptedReason = ev.content;
      break;
    }
    if (m.isInterruptedCross === true) {
      continue;
    }
    return null;
  }

  if (!targetSessionId) return null;

  let bannerIdx = -1;
  let bannerMeta: Record<string, unknown> = {};
  for (let i = evList.length - 1; i >= 0; i--) {
    const m = parseSafeEventMeta(evList[i].meta);
    if (m.isCrossBanner === true && m.crossSessionId === targetSessionId) {
      bannerIdx = i;
      bannerMeta = m;
      break;
    }
  }
  if (bannerIdx < 0) return null;

  const rawRevRunner = String(bannerMeta.reviewerRunner || '');
  if (rawRevRunner !== 'agy' && rawRevRunner !== 'codex' && rawRevRunner !== 'pi') return null;

  const prefs = getWorkitemPrefs(run.workitem_id);
  const autoFix = bannerMeta.autoFix === true;
  const maxFixRounds = autoFix
    ? Math.min(3, Math.max(1, Number(bannerMeta.maxFixRounds) || 1))
    : 0;
  const reviewerModel = typeof bannerMeta.reviewerModel === 'string' ? bannerMeta.reviewerModel : '';
  const reviewerEffort =
    prefs?.review_runner === rawRevRunner ? prefs.review_effort || '' : '';
  const customPrompt =
    typeof bannerMeta.customPrompt === 'string'
      ? bannerMeta.customPrompt
      : prefs?.review_custom_prompt || '';

  let reviewerSessionId = '';
  let pass = 1;
  let stage: 'reviewer' | 'coder' = 'reviewer';
  let lastReviewSummary = '';
  let lastReviewerActualModel = reviewerModel || rawRevRunner.toUpperCase();
  let lastCoderReply = '';

  for (let i = bannerIdx + 1; i < evList.length; i++) {
    const ev = evList[i];
    const m = parseSafeEventMeta(ev.meta);
    if (m.crossSessionId !== targetSessionId) continue;

    if (m.isCrossHandoff === true) {
      const r = typeof m.round === 'number' && m.round >= 1 ? m.round : pass;
      if (m.to === 'coder') {
        pass = r;
        stage = 'coder';
      } else if (m.to === 'reviewer') {
        pass = r + 1;
        stage = 'reviewer';
      }
      continue;
    }

    if (m.actor === 'reviewer') {
      if (typeof m.round === 'number' && m.round >= 1) pass = m.round;
      stage = 'reviewer';
      if (ev.kind === 'system') {
        const sid = extractSessionIdFromSystemEvent(ev);
        if (sid) reviewerSessionId = sid;
      }
      if (ev.kind === 'message' && ev.content.trim()) {
        lastReviewSummary = ev.content.trim();
        if (typeof m.model === 'string' && m.model) lastReviewerActualModel = m.model;
      }
    } else if (m.actor === 'coder') {
      if (typeof m.round === 'number' && m.round >= 1) pass = m.round;
      stage = 'coder';
      if (ev.kind === 'message' && ev.content.trim()) {
        lastCoderReply = ev.content.trim();
      }
    }
  }

  return {
    crossSessionId: targetSessionId,
    reviewerRunner: rawRevRunner,
    reviewerModel,
    reviewerEffort,
    autoFix,
    maxFixRounds,
    customPrompt,
    reviewerSessionId,
    pass,
    stage,
    lastReviewSummary,
    lastReviewerActualModel,
    lastCoderReply,
    status: 'interrupted',
    interruptedReason: interruptedReason || '双 AI 互审被中断',
    updatedAt: run.updated_at,
  };
}

async function launchCrossReviewLoop(
  existing: RunRecord,
  initialCheckpoint: CrossReviewCheckpoint,
  isResume: boolean
): Promise<{ run: RunRecord; crossSessionId: string }> {
  const autoFix = initialCheckpoint.autoFix;
  const maxFixRounds = autoFix
    ? Math.min(3, Math.max(1, Number(initialCheckpoint.maxFixRounds) || 1))
    : 0;

  // Reserve slot before async diff/inspect checks so concurrent clicks cannot launch two cross-reviews
  const pending = createPendingHandle(existing.id);

  let initialDiff: Awaited<ReturnType<typeof getWorktreeDiff>>;
  try {
    if (autoFix && existing.workspace_mode === 'direct') {
      const busyDirect = hasActiveDirectRunOnRepo(existing.repo_id, existing.id);
      if (busyDirect) {
        throw new Error(
          `同一仓库已有主目录直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其结束后再开启自动互审修复。`
        );
      }
      const insp = await inspectGitRepo(existing.worktree_path);
      if (!insp.valid) {
        throw new Error(`主目录仓库不可用：${insp.error}`);
      }
      const curBranch = (insp.currentBranch || '').trim() || existing.branch_name;
      if (isProtectedBranch(curBranch)) {
        throw new Error(
          `硬护栏拦截：主目录当前位于受保护分支 "${curBranch}"，禁止自动修复写入！请先切回开发分支或关闭自动修复仅做只读 Review。`
        );
      }
    }

    initialDiff = await getWorktreeDiff(existing.worktree_path, existing.base_branch);
    if (!isResume && initialDiff.files.length === 0 && !initialDiff.patch.trim()) {
      throw new Error('当前工作目录尚无代码变更，无需交叉验证');
    }
  } catch (err) {
    pending.finish({ exitCode: 1, summary: '' });
    throw err;
  }

  const { model: revModel, provider: revProvider } = resolveModelAndProvider(
    initialCheckpoint.reviewerRunner,
    initialCheckpoint.reviewerModel
  );
  const revEffort = (initialCheckpoint.reviewerEffort || '').trim();
  const { model: coderModel, provider: coderProvider } = resolveModelAndProvider(
    existing.runner,
    existing.model
  );
  const coderEffort = (existing.effort || '').trim();
  const coderPerm: PermissionMode = existing.permission_mode || 'workspace';

  const crossSessionId = initialCheckpoint.crossSessionId;
  const reviewerTag = `${initialCheckpoint.reviewerRunner.toUpperCase()}${revModel ? `/${revModel}` : ''}`;
  const coderTag = `${existing.runner.toUpperCase()}${existing.actual_model || coderModel ? `/${existing.actual_model || coderModel}` : ''}`;
  const customPrompt = (initialCheckpoint.customPrompt || '').trim();

  let checkpoint: CrossReviewCheckpoint = {
    ...initialCheckpoint,
    reviewerModel: revModel || initialCheckpoint.reviewerModel,
    reviewerEffort: revEffort,
    autoFix,
    maxFixRounds,
    customPrompt,
    status: 'running',
    interruptedReason: '',
    updatedAt: Date.now(),
  };

  const persistCheckpoint = (
    patch: Partial<CrossReviewCheckpoint>,
    runPatch?: Partial<RunRecord>
  ) => {
    checkpoint = { ...checkpoint, ...patch, updatedAt: Date.now() };
    return updateAndBroadcastRun(existing.id, {
      ...(runPatch || {}),
      cross_state: JSON.stringify(checkpoint),
    });
  };

  if (pending.isAborted()) {
    pending.finish({ exitCode: 130, summary: '', error: '已手动中止执行' });
    throw new Error('交叉验证在启动前已被中止');
  }

  const updated = updateAndBroadcastRun(existing.id, {
    status: 'running',
    error_message: '',
    cross_state: JSON.stringify(checkpoint),
  })!;

  let aborted = false;
  let currentChild: RunningHandle | null = null;
  let resolveLoopDone!: (r: { exitCode: number; summary: string; error?: string }) => void;
  const loopDone = new Promise<{ exitCode: number; summary: string; error?: string }>((r) => {
    resolveLoopDone = r;
  });

  const compositeHandle: RunningHandle = {
    abort: () => {
      aborted = true;
      currentChild?.abort();
    },
    done: loopDone,
  };
  activeHandles.set(existing.id, compositeHandle);
  pending.finish();

  if (!isResume) {
    const dialogueModeStr = !autoFix ? 'single' : maxFixRounds >= 2 ? 'loop-2' : 'loop-1';
    upsertWorkitemPrefs(existing.workitem_id, {
      review_runner: initialCheckpoint.reviewerRunner,
      review_model: (initialCheckpoint.reviewerModel || '').trim(),
      review_effort: revEffort,
      review_dialogue_mode: dialogueModeStr,
      review_custom_prompt: customPrompt,
    });
  }

  const bannerMetaParts = [
    `当前变更文件：${initialDiff.files.length} 个`,
    `分支：${existing.branch_name || '-'} → ${existing.base_branch}`,
  ];
  if (customPrompt) {
    bannerMetaParts.push(
      `补充审查重点：${customPrompt.replace(/\s+/g, ' ').slice(0, 120)}${customPrompt.length > 120 ? '…' : ''}`
    );
  }

  if (isResume) {
    const resumeStageLabel =
      checkpoint.stage === 'coder'
        ? `第 ${checkpoint.pass} 轮 Coder 自动修复 → 自动衔接第 ${checkpoint.pass + 1} 轮 Reviewer 复核`
        : `第 ${checkpoint.pass} 轮 Reviewer 审查`;
    recordAndEmit(existing.id, {
      kind: 'system',
      title: `断点续跑双 AI 实时交叉验证（${resumeStageLabel}）`,
      content: `${reviewerTag} ⇄ ${coderTag} | ${bannerMetaParts.join(' | ')}`,
      meta: {
        isCrossDialogue: true,
        isCrossBanner: true,
        isCrossResume: true,
        crossSessionId,
        autoFix,
        maxFixRounds,
        customPrompt,
        reviewerRunner: initialCheckpoint.reviewerRunner,
        reviewerModel: revModel,
        coderRunner: existing.runner,
        coderModel: existing.actual_model || coderModel,
      },
    });
  } else {
    recordAndEmit(existing.id, {
      kind: 'system',
      title: autoFix
        ? `启动双 AI 实时交叉验证（${reviewerTag} ⇄ ${coderTag} · 最多 ${maxFixRounds} 轮自动修复）`
        : `启动交叉 AI Code Review（Reviewer: ${reviewerTag}）`,
      content: bannerMetaParts.join(' | '),
      meta: {
        isCrossDialogue: true,
        isCrossBanner: true,
        crossSessionId,
        autoFix,
        maxFixRounds,
        customPrompt,
        reviewerRunner: initialCheckpoint.reviewerRunner,
        reviewerModel: revModel,
        coderRunner: existing.runner,
        coderModel: existing.actual_model || coderModel,
      },
    });
  }

  void (async () => {
    let completedNormally = false;
    let reviewerSessionId = checkpoint.reviewerSessionId || '';
    let coderSessionId = existing.session_id || '';
    let lastCoderReply = checkpoint.lastCoderReply || '';
    let lastSummary = checkpoint.lastReviewSummary || '';
    let lastReviewerActualModel =
      checkpoint.lastReviewerActualModel || revModel || initialCheckpoint.reviewerRunner.toUpperCase();
    let stepTurn = listRunEvents(existing.id).filter((e) => e.kind === 'user').length + 1;

    const runActorTurn = async (cfg: {
      actor: 'reviewer' | 'coder';
      round: number;
      phaseLabel: string;
      runner: RunnerType;
      model: string;
      effort: string;
      provider: string;
      permissionMode: PermissionMode;
      mode: RunMode;
      prompt: string;
      imagePaths?: string[];
      attachmentPaths?: string[];
      resumeSessionId?: string;
      persistCoderSession: boolean;
    }): Promise<{
      exitCode: number;
      summary: string;
      error?: string;
      actualModel: string;
      durationMs: number;
    }> => {
      await getRunnerModelsCatalog().catch(() => {});
      const effectiveTurnModel =
        cfg.model || (cfg.runner === 'pi' ? getPreferredPiDefaultModel() : '');
      const resolvedTurnEffort = resolveEffectiveEffort(cfg.runner, effectiveTurnModel, cfg.effort);
      const t0 = Date.now();
      let actualModel = effectiveTurnModel || cfg.runner.toUpperCase();
      let capturedSummary = '';
      stepTurn++;

      const handle = launchRunnerProcess(cfg.runner, {
        runId: existing.id,
        turnIndex: stepTurn,
        worktreePath: existing.worktree_path,
        mode: cfg.mode,
        permissionMode: cfg.permissionMode,
        prompt: cfg.prompt,
        imagePaths: cfg.imagePaths || [],
        attachmentPaths: cfg.attachmentPaths,
        model: effectiveTurnModel || undefined,
        effort: resolvedTurnEffort || undefined,
        provider: cfg.provider || undefined,
        resumeSessionId: cfg.resumeSessionId,
        extraEnv: buildExtraEnv(cfg.runner),
        onSessionId: (sid) => {
          if (cfg.persistCoderSession) {
            coderSessionId = sid;
            updateAndBroadcastRun(existing.id, { session_id: sid });
          } else {
            reviewerSessionId = sid;
            persistCheckpoint({ reviewerSessionId: sid });
          }
        },
        onEvent: (ev) => {
          const prefix =
            cfg.actor === 'reviewer'
              ? `Reviewer · ${cfg.runner.toUpperCase()}`
              : `Coder · ${cfg.runner.toUpperCase()}`;
          recordAndEmit(existing.id, {
            ...ev,
            title:
              ev.kind === 'message'
                ? `${prefix}（${cfg.phaseLabel}）`
                : `[${prefix}] ${ev.title}`,
            meta: {
              ...(ev.meta || {}),
              isCrossDialogue: true,
              isReview: cfg.actor === 'reviewer' && ev.kind === 'message',
              crossSessionId,
              actor: cfg.actor,
              runner: cfg.runner,
              model: actualModel,
              round: cfg.round,
              phaseLabel: cfg.phaseLabel,
            },
          });
        },
        onSummary: (s) => {
          if (s.trim()) capturedSummary = s.trim();
        },
        onTelemetry: (t) => {
          if (t.actualModel) actualModel = t.actualModel;
        },
        onStreamDelta: (chunk) => {
          broadcastToRun(existing.id, 'stream_delta', {
            ...chunk,
            actor: cfg.actor,
            runner: cfg.runner,
            model: actualModel,
            label: `${cfg.actor === 'reviewer' ? 'Reviewer' : 'Coder'} · ${cfg.runner.toUpperCase()} · ${cfg.phaseLabel}`,
            round: cfg.round,
            crossSessionId,
          });
        },
      });

      currentChild = handle;
      const res = await handle.done;
      currentChild = null;
      broadcastToRun(existing.id, 'stream_delta', { done: true, crossSessionId });

      return {
        exitCode: res.exitCode,
        summary: (res.summary || capturedSummary).trim(),
        error: res.error,
        actualModel,
        durationMs: Date.now() - t0,
      };
    };

    try {
      const [workitem, repo] = await Promise.all([
        getWorkitemDetail(existing.workitem_id).catch(() => null),
        Promise.resolve(getRepoById(existing.repo_id) || null),
      ]);
      if (aborted) {
        if (!steeredAbortHandles.has(compositeHandle)) {
          recordAndEmit(existing.id, {
            kind: 'done',
            title: '双 AI 交叉验证已中止',
            content: '用户手动中止了双 AI 交叉验证（已保存断点，可一键续跑）',
            meta: { isCrossDialogue: true, crossSessionId },
          });
          persistCheckpoint(
            { status: 'interrupted', interruptedReason: '用户手动中止了双 AI 交叉验证' },
            { status: 'aborted', error_message: '' }
          );
        }
        resolveLoopDone({ exitCode: 130, summary: lastSummary });
        return;
      }
      const reviewPrefs = getWorkitemPrefs(existing.workitem_id);
      const reviewUserNotes = (reviewPrefs?.user_notes ?? existing.user_notes ?? '').trim();
      const reviewImageFilenames = parseUploadFilenames(reviewPrefs?.user_images);
      const reviewAttachmentFilenames = parseUploadFilenames(reviewPrefs?.user_attachments);
      const reviewImagePaths = copyUserImagesForRun(
        reviewImageFilenames,
        existing.id,
        `xr-img-${crossSessionId.slice(-4)}`
      );
      const reviewAttachments = copyUserAttachmentsForRun(
        reviewAttachmentFilenames,
        existing.id,
        `xr-doc-${crossSessionId.slice(-4)}`
      );

      if (!isResume || checkpoint.pass === 1 && checkpoint.stage === 'reviewer') {
        const syncedContextParts = [
          workitem?.descriptionMarkdown?.trim() ? '原单需求描述' : '',
          repo?.extra_rules?.trim() ? '仓库规范' : '',
          reviewUserNotes ? `人工补充要求 (${reviewUserNotes.length} 字)` : '',
          reviewAttachments.length > 0 ? `${reviewAttachments.length} 份需求附件` : '',
          reviewImagePaths.length > 0 ? `${reviewImagePaths.length} 张补充截图` : '',
        ].filter(Boolean);

        if (syncedContextParts.length > 0) {
          recordAndEmit(existing.id, {
            kind: 'system',
            title: '已同步最新任务上下文给 Reviewer',
            content: syncedContextParts.join(' · '),
            meta: { isCrossDialogue: true, crossSessionId },
          });
        }
      }

      const maxReviewPasses = autoFix ? maxFixRounds + 1 : 1;
      const startPass = Math.min(maxReviewPasses, Math.max(1, checkpoint.pass || 1));
      let resumeDirectlyIntoCoder = isResume && checkpoint.stage === 'coder';

      for (let pass = startPass; pass <= maxReviewPasses; pass++) {
        if (aborted) break;

        if (!resumeDirectlyIntoCoder) {
          persistCheckpoint({ pass, stage: 'reviewer', status: 'running' });

          const curDiff =
            pass === 1 && !isResume
              ? initialDiff
              : await getWorktreeDiff(existing.worktree_path, existing.base_branch);
          if (aborted) break;
          const isFinalCheck = autoFix && pass === maxReviewPasses;
          const reviewPhaseLabel =
            pass === 1
              ? '第 1 轮只读审查'
              : isFinalCheck
                ? `第 ${pass} 轮最终复核`
                : `第 ${pass} 轮复核审查`;

          const reviewPrompt =
            pass === 1
              ? buildCrossReviewPrompt({
                  run: existing,
                  diff: curDiff,
                  round: pass,
                  autoFix,
                  customPrompt,
                  workitemDescription: workitem?.descriptionMarkdown || '',
                  repoExtraRules: repo?.extra_rules || '',
                  userNotes: reviewUserNotes,
                  attachments: reviewAttachments,
                  imageCount: reviewImagePaths.length,
                })
              : buildCrossReverifyPrompt({
                  run: existing,
                  diff: curDiff,
                  round: pass,
                  coderReply: lastCoderReply,
                  isFinalCheck,
                  customPrompt,
                });

          const revRes = await runActorTurn({
            actor: 'reviewer',
            round: pass,
            phaseLabel: reviewPhaseLabel,
            runner: initialCheckpoint.reviewerRunner,
            model: revModel,
            effort: revEffort,
            provider: revProvider,
            permissionMode: 'readonly',
            mode: 'plan',
            prompt: reviewPrompt,
            imagePaths: pass === 1 ? reviewImagePaths : [],
            attachmentPaths: pass === 1 ? reviewAttachments.map((a) => a.localPath) : [],
            resumeSessionId: pass > 1 ? reviewerSessionId || undefined : undefined,
            persistCoderSession: false,
          });

          if (aborted || revRes.exitCode === 130) {
            if (!steeredAbortHandles.has(compositeHandle)) {
              recordAndEmit(existing.id, {
                kind: 'done',
                title: '双 AI 交叉验证已中止',
                content: `用户手动中止了第 ${pass} 轮 Reviewer 审查（已保存断点，可一键续跑）`,
                meta: { isCrossDialogue: true, crossSessionId },
              });
              persistCheckpoint(
                { pass, stage: 'reviewer', status: 'interrupted', interruptedReason: '用户手动中止了 Reviewer 审查' },
                { status: 'aborted', error_message: '' }
              );
            }
            resolveLoopDone({ exitCode: 130, summary: lastSummary });
            return;
          }

          if (revRes.exitCode !== 0 || !revRes.summary) {
            const errMsg =
              revRes.error ||
              `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 审查失败 (exit ${revRes.exitCode})`;
            recordAndEmit(existing.id, {
              kind: 'error',
              title: '交叉 Review 执行失败',
              content: errMsg,
              meta: { isCrossDialogue: true, crossSessionId, actor: 'reviewer' },
            });
            persistCheckpoint(
              { pass, stage: 'reviewer', status: 'interrupted', interruptedReason: errMsg },
              { status: 'failed', error_message: errMsg }
            );
            resolveLoopDone({ exitCode: revRes.exitCode || 1, summary: lastSummary, error: errMsg });
            return;
          }

          lastSummary = revRes.summary;
          lastReviewerActualModel = revRes.actualModel;
          const verdict = parseReviewVerdict(revRes.summary);

          if (!autoFix) {
            recordAndEmit(existing.id, {
              kind: 'done',
              title: `交叉 Code Review 完成（${initialCheckpoint.reviewerRunner.toUpperCase()} / ${revRes.actualModel} · ${(revRes.durationMs / 1000).toFixed(1)}s）`,
              content:
                verdict === 'PASS'
                  ? '结论：PASS（未发现阻塞问题，可直接验收提交）'
                  : '结论：NEEDS_FIX（发现待修复项，可一键交由 Coder 自动修复）',
              meta: { isCrossDialogue: true, crossSessionId, verdict },
            });
            updateAndBroadcastRun(existing.id, {
              status: 'waiting_review',
              error_message: '',
              cross_state: '',
            });
            completedNormally = true;
            resolveLoopDone({ exitCode: 0, summary: lastSummary });
            return;
          }

          if (verdict === 'PASS') {
            recordAndEmit(existing.id, {
              kind: 'done',
              title: `双 AI 交叉验证通过（第 ${pass} 轮 Reviewer 复核 PASS）`,
              content: `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 确认无阻塞问题，代码已可验收提交。`,
              meta: { isCrossDialogue: true, crossSessionId, verdict: 'PASS' },
            });
            updateAndBroadcastRun(existing.id, {
              status: 'waiting_review',
              error_message: '',
              cross_state: '',
            });
            completedNormally = true;
            resolveLoopDone({ exitCode: 0, summary: lastSummary });
            return;
          }

          if (pass >= maxReviewPasses) {
            recordAndEmit(existing.id, {
              kind: 'done',
              title: `双 AI 互审已达上限（已完成 ${maxFixRounds} 轮自动修复 + 最终复核）`,
              content: 'Reviewer 仍提示有剩余建议，请审阅上方完整双 AI 对话后决定是否继续修复或直接提交。',
              meta: { isCrossDialogue: true, crossSessionId, verdict: 'NEEDS_FIX' },
            });
            updateAndBroadcastRun(existing.id, {
              status: 'waiting_review',
              error_message: '',
              cross_state: '',
            });
            completedNormally = true;
            resolveLoopDone({ exitCode: 0, summary: lastSummary });
            return;
          }

          // Handoff to Coder for automated fix round
          recordAndEmit(existing.id, {
            kind: 'system',
            title: `第 ${pass}/${maxFixRounds} 轮交接：Reviewer 发现待修项 → 交由 Coder (${existing.runner.toUpperCase()}) 自动修复`,
            content: `Reviewer 耗时 ${(revRes.durationMs / 1000).toFixed(1)}s，正在将审查清单发给 Coder 直接改码并自检...`,
            meta: {
              isCrossDialogue: true,
              isCrossHandoff: true,
              crossSessionId,
              from: 'reviewer',
              to: 'coder',
              round: pass,
            },
          });
        }

        const isResumingCoderThisPass = resumeDirectlyIntoCoder;
        resumeDirectlyIntoCoder = false;

        persistCheckpoint({
          pass,
          stage: 'coder',
          lastReviewSummary: lastSummary,
          lastReviewerActualModel,
          status: 'running',
        });

        const latestRunForCoder = getRunById(existing.id) || existing;
        const latestPrefsForCoder = getWorkitemPrefs(existing.workitem_id);
        const coderDelta = computeWorkitemContextDelta(latestRunForCoder, latestPrefsForCoder);
        const coderDeltaImages = copyUserImagesForRun(
          coderDelta.newImageFilenames,
          existing.id,
          `xr-coder-img-${crossSessionId.slice(-4)}-r${pass}`
        );
        const coderDeltaAttachments = copyUserAttachmentsForRun(
          coderDelta.newAttachmentFilenames,
          existing.id,
          `xr-coder-doc-${crossSessionId.slice(-4)}-r${pass}`
        );
        const coderHasDelta =
          coderDelta.notesChanged || coderDeltaImages.length > 0 || coderDeltaAttachments.length > 0;
        if (coderHasDelta) {
          updateAndBroadcastRun(existing.id, {
            user_notes: coderDelta.latestNotes,
            synced_user_notes: coderDelta.latestNotes,
            synced_user_images: JSON.stringify(coderDelta.allImageFilenames),
            synced_user_attachments: JSON.stringify(coderDelta.allAttachmentFilenames),
          });
          recordAndEmit(existing.id, {
            kind: 'system',
            title: '已同步最新「需求与补充」变更给 Coder',
            content: [
              coderDelta.notesChanged ? '人工补充要求已更新' : '',
              coderDeltaImages.length > 0 ? `新增 ${coderDeltaImages.length} 张截图` : '',
              coderDeltaAttachments.length > 0 ? `新增 ${coderDeltaAttachments.length} 份附件` : '',
            ]
              .filter(Boolean)
              .join(' · '),
            meta: { isCrossDialogue: true, crossSessionId },
          });
        }

        const reviewerLabel = `${initialCheckpoint.reviewerRunner.toUpperCase()} (${lastReviewerActualModel})`;
        const coderPrompt = isResumingCoderThisPass
          ? buildCoderResumeFixPrompt({
              reviewMarkdown: lastSummary,
              reviewerLabel,
              round: pass,
              hasExistingSession: Boolean(coderSessionId),
              customPrompt,
              updatedUserNotes: coderDelta.notesChanged ? coderDelta.latestNotes : undefined,
              newAttachments: coderDeltaAttachments,
              newImagesCount: coderDeltaImages.length,
            })
          : buildCoderFixFromReviewPrompt({
              reviewMarkdown: lastSummary,
              reviewerLabel,
              round: pass,
              customPrompt,
              updatedUserNotes: coderDelta.notesChanged ? coderDelta.latestNotes : undefined,
              newAttachments: coderDeltaAttachments,
              newImagesCount: coderDeltaImages.length,
            });

        const coderRes = await runActorTurn({
          actor: 'coder',
          round: pass,
          phaseLabel: isResumingCoderThisPass ? `第 ${pass} 轮断点续修` : `第 ${pass} 轮自动修复`,
          runner: existing.runner,
          model: coderModel,
          effort: coderEffort,
          provider: coderProvider,
          permissionMode: coderPerm,
          mode: 'execute',
          prompt: coderPrompt,
          imagePaths: coderDeltaImages,
          attachmentPaths: coderDeltaAttachments.map((a) => a.localPath),
          resumeSessionId: coderSessionId || undefined,
          persistCoderSession: true,
        });

        broadcastToRun(existing.id, 'diff_updated', { crossSessionId, round: pass });

        if (aborted || coderRes.exitCode === 130) {
          if (!steeredAbortHandles.has(compositeHandle)) {
            recordAndEmit(existing.id, {
              kind: 'done',
              title: '双 AI 交叉验证已中止',
              content: `用户手动中止了第 ${pass} 轮 Coder 自动修复（已保存断点，可一键续跑）`,
              meta: { isCrossDialogue: true, crossSessionId },
            });
            persistCheckpoint(
              { pass, stage: 'coder', status: 'interrupted', interruptedReason: '用户手动中止了 Coder 自动修复' },
              { status: 'aborted', error_message: '' }
            );
          }
          resolveLoopDone({ exitCode: 130, summary: lastSummary });
          return;
        }

        if (coderRes.exitCode !== 0) {
          const errMsg =
            coderRes.error ||
            `Coder (${existing.runner.toUpperCase()}) 自动修复失败 (exit ${coderRes.exitCode})`;
          recordAndEmit(existing.id, {
            kind: 'error',
            title: 'Coder 自动修复失败',
            content: errMsg,
            meta: { isCrossDialogue: true, crossSessionId, actor: 'coder' },
          });
          persistCheckpoint(
            { pass, stage: 'coder', status: 'interrupted', interruptedReason: errMsg },
            { status: 'failed', error_message: errMsg }
          );
          resolveLoopDone({ exitCode: coderRes.exitCode || 1, summary: lastSummary, error: errMsg });
          return;
        }

        lastCoderReply = coderRes.summary;
        persistCheckpoint({
          pass: pass + 1,
          stage: 'reviewer',
          lastCoderReply,
          status: 'running',
        });
        recordAndEmit(existing.id, {
          kind: 'system',
          title: `第 ${pass} 轮修复完成（${(coderRes.durationMs / 1000).toFixed(1)}s）→ 交回 Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 复核新 Diff`,
          content: '已重新计算最新代码变更并附带 Coder 回复说明，进入下一轮只读复核...',
          meta: {
            isCrossDialogue: true,
            isCrossHandoff: true,
            crossSessionId,
            from: 'coder',
            to: 'reviewer',
            round: pass,
          },
        });
      }

      if (aborted) {
        if (!steeredAbortHandles.has(compositeHandle)) {
          recordAndEmit(existing.id, {
            kind: 'done',
            title: '双 AI 交叉验证已中止',
            content: '用户手动中止了双 AI 交叉验证（已保存断点，可一键续跑）',
            meta: { isCrossDialogue: true, crossSessionId },
          });
          persistCheckpoint(
            { status: 'interrupted', interruptedReason: '用户手动中止了双 AI 交叉验证' },
            { status: 'aborted', error_message: '' }
          );
        }
        resolveLoopDone({ exitCode: 130, summary: lastSummary });
        return;
      }

      updateAndBroadcastRun(existing.id, {
        status: 'waiting_review',
        error_message: '',
        cross_state: '',
      });
      completedNormally = true;
      resolveLoopDone({ exitCode: 0, summary: lastSummary });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      recordAndEmit(existing.id, {
        kind: 'error',
        title: '双 AI 交叉验证异常',
        content: msg,
        meta: { isCrossDialogue: true, crossSessionId },
      });
      persistCheckpoint(
        { status: 'interrupted', interruptedReason: msg },
        { status: 'failed', error_message: msg }
      );
      resolveLoopDone({ exitCode: 1, summary: lastSummary, error: msg });
    } finally {
      if (activeHandles.get(existing.id) === compositeHandle) {
        activeHandles.delete(existing.id);
      }
      if (completedNormally && !aborted && (runQueues.get(existing.id)?.length || 0) > 0) {
        setTimeout(() => void drainNextQueuedFollowup(existing.id), 80);
      }
    }
  })();

  return { run: updated, crossSessionId };
}

export async function startCrossReviewSession(input: {
  runId: string;
  reviewerRunner: RunnerType;
  reviewerModel?: string;
  reviewerEffort?: string;
  autoFix?: boolean;
  maxFixRounds?: number;
  customPrompt?: string;
}): Promise<{ run: RunRecord; crossSessionId: string }> {
  const existing = getRunById(input.runId);
  if (!existing) throw new Error('执行记录不存在');
  if (activeHandles.has(input.runId) || steeringRuns.has(input.runId)) {
    throw new Error('该任务当前正在运行中，请等待本轮结束或先中止后再启动交叉验证');
  }
  if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
    throw new Error('当前任务没有可用的工作目录（可能已被清理）');
  }

  const autoFix = input.autoFix === true;
  const maxFixRounds = autoFix
    ? Math.min(3, Math.max(1, Number(input.maxFixRounds) || 1))
    : 0;
  const crossSessionId = `xr-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;

  return launchCrossReviewLoop(
    existing,
    {
      crossSessionId,
      reviewerRunner: input.reviewerRunner,
      reviewerModel: (input.reviewerModel || '').trim(),
      reviewerEffort: (input.reviewerEffort || '').trim(),
      autoFix,
      maxFixRounds,
      customPrompt: (input.customPrompt || '').trim(),
      reviewerSessionId: '',
      pass: 1,
      stage: 'reviewer',
      lastReviewSummary: '',
      lastReviewerActualModel: '',
      lastCoderReply: '',
      status: 'running',
      updatedAt: Date.now(),
    },
    false
  );
}

export async function resumeCrossReviewSession(
  runId: string
): Promise<{ run: RunRecord; crossSessionId: string }> {
  const existing = getRunById(runId);
  if (!existing) throw new Error('执行记录不存在');
  if (activeHandles.has(runId) || steeringRuns.has(runId)) {
    throw new Error('该任务当前正在运行中，请等待本轮结束或先中止');
  }
  if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
    throw new Error('当前任务没有可用的工作目录（可能已被清理）');
  }

  const checkpoint = getResumableCrossCheckpoint(existing);
  if (!checkpoint) {
    throw new Error('当前任务没有可续跑的双 AI 互审断点，请前往审阅页重新发起互审');
  }

  return launchCrossReviewLoop(existing, checkpoint, true);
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
  const list = runQueues.get(input.runId) || [];
  list.push(item);
  runQueues.set(input.runId, list);
  broadcastRunQueue(input.runId);
  return { mode: 'queued', item, queue: getRunQueue(input.runId) };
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
      // Wait briefly for activeHandles cleanup; identity-check before removing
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
    // Re-insert at front so user never loses their queued prompt if steer fails
    const current = runQueues.get(runId) || [];
    current.unshift(removed);
    runQueues.set(runId, current);
    broadcastRunQueue(runId);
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

export function cleanupRunDiskAssets(runId: string): void {
  if (!runId || !/^[a-zA-Z0-9_-]+$/.test(runId)) return;
  const assetsDir = path.join(RUN_ASSETS_DIR, runId);
  if (fs.existsSync(assetsDir)) {
    try {
      fs.rmSync(assetsDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // ignore EBUSY
    }
  }
  if (fs.existsSync(PI_SESSIONS_DIR)) {
    try {
      const marker = `codeup-${runId}`;
      for (const name of fs.readdirSync(PI_SESSIONS_DIR)) {
        if (name.includes(marker)) {
          try {
            fs.rmSync(path.join(PI_SESSIONS_DIR, name), {
              recursive: true,
              force: true,
              maxRetries: 2,
              retryDelay: 50,
            });
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }
}

export function isRunActive(runId: string): boolean {
  return activeHandles.has(runId);
}

export function getActiveRunIds(): string[] {
  return Array.from(activeHandles.keys());
}
