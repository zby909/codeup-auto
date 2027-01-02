import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureVerifiedRunAssetsSubdir, writeVerifiedRunAssetFile } from '../run-assets.js';
import {
  commitRecreatedWorkspaces,
  countRunUserEvents,
  createRunRecord,
  createRunWithWorkspaces,
  getRepoById,
  getRunById,
  getSettings,
  getTestEnvProfileById,
  getWorkitemPrefs,
  listRunWorkspaces,
  persistVerifiedRepoCommonDirForWorktree,
  recentRunMessages,
  replaceRunWorkspaces,
  saveSettings,
  updateRunRecord,
  updateRunWorkspace,
  upsertWorkitemPrefs,
  type RepoRecord,
  type RunRecord,
  type RunWorkspaceRecord,
  type TestEnvProfileRecord,
} from '../db/index.js';
import {
  buildTestEnvSnapshot,
  collectTestEnvSecrets,
  extractTestVerdict,
  parseStorageEntries,
  sanitizeUrlForDisplay,
} from '../testing/service.js';
import {
  assertWorktreeBranchMatch,
  cleanupWorktree,
  createMultiTaskWorktrees,
  createTaskWorktree,
  deleteWorktreeRegistryEntry,
  getGitCommonDir,
  getRepoIdentityFingerprint,
  getWorktreeDiff,
  getWorktreeRegistryEntry,
  getWorktreeRegistryEntryStrict,
  hasDirtyWorktree,
  inspectGitRepo,
  inspectStaleAdminDirsForWorktreePath,
  isManagedContainerPath,
  isManagedWorktreePath,
  isPreferredAdminMatchVerifiedForCleanup,
  isStrongRepoIdentityFingerprint,
  matchesRepoIdentityFingerprint,
  prepareDirectWorkspace,
  probeWorktreePathState,
  recordWorktreeRegistryEntry,
  removeEmptyManagedContainerDir,
  removeTargetedStaleAdminDirsForWorktreePath,
} from '../git/service.js';
import {
  inspectPiSessionTranscriptStatus,
  resolveSafePiSessionStorage,
} from './pi.js';
import { isUpdateInProgress } from '../updater/service.js';
import {
  getWorkitemDetail,
  saveWorkitemImageRefsForRun,
  saveWorkitemImagesWithTracking,
} from '../yunxiao/client.js';
import {
  isTestcaseWorkitemId,
} from '../yunxiao/testhub.js';
import {
  normalizeUploadAttachmentsInput,
  normalizeUploadImagesInput,
} from '../uploads/supplements.js';
import type { YunxiaoWorkitemDetail } from '../yunxiao/types.js';
import {
  buildExtraEnv,
  buildYunxiaoStateSnapshot,
  cleanupRunDiskAssets,
  computeWorkitemContextDelta,
  computeYunxiaoWorkitemDelta,
  copyUserAttachmentsForRun,
  copyUserAttachmentsWithTracking,
  copyUserImagesForRun,
  copyUserImagesWithTracking,
  deriveCliWritableRootsWithScreenshots,
  ensureRunScreenshotsDir,
  launchRunnerProcess,
  parseSyncedYunxiaoState,
  parseUploadFilenames,
  resolveModelAndProvider,
  resolveTaskWorkitemDetail,
  resolveValidUploadImageFilenames,
} from './context-sync.js';
import {
  getCrossIntegrityBlockState,
  getResumableCrossCheckpoint,
  interjectCrossReviewSession,
  isCrossReviewActive,
  resumeCrossReviewLoopSession,
  startCrossReviewLoopSession,
} from './cross-review.js';
import {
  ensureRunnerModelsCatalog,
  getPreferredPiDefaultModel,
  resolveEffectiveEffort,
} from './models.js';
import { buildFollowupPrompt, buildInitialPrompt, type PromptWorkspaceInfo } from './prompt.js';
import {
  clearRunQueue,
  enqueueQueuedFollowup,
  getQueuedFollowupById,
  getRunQueue,
  hasQueuedFollowups,
  peekQueuedFollowup,
  removeQueuedFollowup,
  reserveQueuedFollowup,
  type QueuedFollowupItem,
} from './queue-store.js';
import {
  acquireRepoSharedMetaOp,
  acquireRunControlLock,
  acquireWorkspaceWriteLocks,
  activeHandles,
  beginRunRuntimeSession,
  bindRunSessionSecretPoolSessionId,
  clearRunSessionSecretPool,
  createPendingHandle,
  endRunRuntimeSession,
  getActiveRunIds,
  getRunSessionSecretPool,
  getWorkspaceWriteLockOwner,
  hasActiveDirectRunOnRepo,
  hasActiveRunForRepo,
  isRepoCommonMergeActive,
  isRepoMergeActive,
  isRunActive,
  markRunSessionProgress,
  normalizePhysicalRepoKey,
  pendingDirectRepos,
  pendingRunStarts,
  recordRunSessionSecrets,
  SCRATCH_REPO_ID,
  sleepMs,
  steeredAbortHandles,
  steeringRuns,
  type PendingRunGuard,
} from './runtime-state.js';
import {
  broadcastStreamDelta,
  broadcastToRun,
  recordAndEmit,
  sanitizeRunForClient,
  subscribeGlobalStream,
  subscribeRunStream,
  updateAndBroadcastRun,
} from './stream-hub.js';
import type {
  LinkedWorkspaceInput,
  PermissionMode,
  RunAbortReason,
  RunMode,
  RunnerType,
  RunningHandle,
  WorkspaceMode,
} from './types.js';
import {
  getEffectiveWorkspacePath,
  getWritableGitRunWorkspaces,
  getWritableRunWorkspaces,
  invalidateModifiedWorkspaceDeliveries,
  isWorkspaceGit,
  precheckWritableRunWorkspaces,
  resolveRunExecutionRoots,
  resolveRunTargetWorkspace,
  resolveRunWorkspaces,
  sanitizeLinkedWorkspacePrefs,
  snapshotReferenceRoots,
  validateAndPlanRunWorkspaces,
  validateExecutionRootIsolation,
  verifyReferenceRootsUnchanged,
  type PlannedWorkspaceSpec,
  type ReferenceRootSnapshot,
} from './workspaces.js';

export type { QueuedFollowupItem };
export {
  cleanupRunDiskAssets,
  clearRunQueue,
  getActiveRunIds,
  getCrossIntegrityBlockState,
  getResumableCrossCheckpoint,
  getRunQueue,
  hasActiveDirectRunOnRepo,
  hasActiveRunForRepo,
  interjectCrossReviewSession,
  isCrossReviewActive,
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
  finishQueueDispatch?: ReturnType<typeof reserveQueuedFollowup>;
  holdsControlLock?: boolean;
}

const drainingQueueRuns = new Set<string>();
const steeredReadonlyViolations = new WeakMap<RunningHandle, string>();

/**
 * Unified pre-spawn abort finalizer for `PendingRunGuard`.
 * Separates queue retention semantics (handled by monotonic `abortReason` in `continueTaskRun`)
 * from DB status finalization:
 * - `shutdown`: server startup recovery owns interrupted runs, do not write `aborted`.
 * - `steer` while `steeredAbortHandles.has(handle)`: active steer handoff will start replacement turn
 *   (and `steerTaskRun` timeout/failure paths call `recoverAbortedRunStateIfIdle` if handoff fails).
 * - `steer` after wait timeout (`steeredAbortHandles` marker cleared): transition DB to `aborted`.
 * - `delete`: transition DB to `aborted` if the record still exists, so a 409 delete failure
 *   (e.g. WORKTREE_DIRTY or merge active) or wait timeout never leaves a surviving row stuck in `running`.
 * - `manual`: transition DB to `aborted`.
 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve(fallback);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      resolve(fallback);
    };
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        cleanup();
        resolve(val);
      },
      (err) => {
        cleanup();
        if (signal.aborted) resolve(fallback);
        else reject(err);
      }
    );
  });
}

function finalizePendingAbort(
  runId: string,
  pending: PendingRunGuard,
  manualContent = '用户中止'
): void {
  const abortReason = pending.getAbortReason();
  const steerHandoverActive = steeredAbortHandles.has(pending.handle);
  pending.finish({ exitCode: 130, summary: '', error: '已手动中止执行' });
  if (abortReason === 'shutdown') {
    return;
  }
  if (abortReason === 'steer' && steerHandoverActive) {
    return;
  }
  if (activeHandles.has(runId)) {
    return;
  }
  const curr = getRunById(runId);
  if (!curr || curr.status !== 'running') {
    return;
  }
  const isSteerTimeout = abortReason === 'steer';
  const isDeleteAbort = abortReason === 'delete';
  const errMsg = isSteerTimeout
    ? '插队切换等待超时，上一轮已中止'
    : isDeleteAbort
      ? '删除操作已中止当前轮执行'
      : '已手动中止执行';
  recordAndEmit(runId, {
    kind: 'done',
    title: '已中止',
    content: isSteerTimeout || isDeleteAbort ? errMsg : manualContent,
  });
  updateAndBroadcastRun(runId, {
    status: 'aborted',
    error_message: errMsg,
  });
}

function recoverAbortedRunStateIfIdle(runId: string, errMsg: string): void {
  if (activeHandles.has(runId)) return;
  const curr = getRunById(runId);
  if (!curr || curr.status !== 'running') return;
  recordAndEmit(runId, { kind: 'done', title: '已中止', content: errMsg });
  updateAndBroadcastRun(runId, { status: 'aborted', error_message: errMsg });
}

async function raceWithAbortSignal(promise: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  // Always attach rejection handler upfront so even an already-aborted signal cannot trigger unhandledRejection
  const safePromise = promise.catch(() => {});
  if (!signal) {
    await safePromise;
    return;
  }
  if (signal.aborted) return;
  let onAbort: (() => void) | null = null;
  try {
    await Promise.race([
      safePromise,
      new Promise<void>((resolve) => {
        onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function startQueuedFollowup(
  runId: string,
  item: QueuedFollowupItem,
  action: 'automatic' | 'immediate'
): Promise<RunRecord> {
  const finishQueueDispatch = reserveQueuedFollowup(runId, item.id);
  const input: ContinueTaskInput = {
    runId,
    message: item.message,
    mode: item.mode,
    runner: item.runner,
    model: item.model,
    effort: item.effort,
    permissionMode: item.permissionMode,
    userImageFiles: item.userImageFiles,
    userAttachmentFiles: item.userAttachmentFiles,
    fromQueue: action === 'automatic',
    finishQueueDispatch,
  };
  try {
    if (action === 'immediate') return (await steerTaskRun(input)).run;
    return await continueTaskRun(input);
  } catch (err) {
    finishQueueDispatch('retry');
    throw err;
  }
}

async function drainNextQueuedFollowup(runId: string): Promise<void> {
  if (activeHandles.has(runId) || steeringRuns.has(runId) || drainingQueueRuns.has(runId)) return;
  const curRun = getRunById(runId);
  if (!curRun || curRun.status === 'completed') return;
  // Pi P1-04: Never auto-drain normal follow-up queue while a resumable cross-review checkpoint is
  // preserved on the run (e.g. after Reviewer output truncation or hard-limit undelivered interjection).
  if (getResumableCrossCheckpoint(curRun)) return;
  const next = peekQueuedFollowup(runId);
  if (!next) return;

  drainingQueueRuns.add(runId);
  try {
    await startQueuedFollowup(runId, next, 'automatic');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    recordAndEmit(runId, {
      kind: 'error',
      title: '排队追问自动执行失败（已保留在队列）',
      content: msg,
    });
  } finally {
    drainingQueueRuns.delete(runId);
  }
}

async function waitForExit(done: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      done.catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function isNonGitRun(
  run: Pick<RunRecord, 'repo_id' | 'workspace_mode' | 'branch_name'>,
  repo?: Pick<ReturnType<typeof getRepoById> & object, 'is_git'> | null
): boolean {
  if (!run.repo_id || run.repo_id === SCRATCH_REPO_ID) return true;
  if (repo && repo.is_git === false) return true;
  if (run.workspace_mode === 'direct' && !run.branch_name) return true;
  return false;
}

function buildPromptWorkspacesForRun(run: RunRecord): PromptWorkspaceInfo[] {
  const workspaces = resolveRunWorkspaces(run);
  return workspaces.map((ws) => {
    const repoRec = ws.repo_id ? getRepoById(ws.repo_id) : undefined;
    return {
      role: ws.role,
      repoName: ws.repo_name || repoRec?.name || ws.repo_id,
      path: getEffectiveWorkspacePath(ws),
      isGit: ws.is_git,
      access: ws.access,
      workspaceMode: ws.workspace_mode,
      branchName: ws.branch_name || undefined,
      baseBranch: ws.base_branch || undefined,
      extraRules: repoRec?.extra_rules || undefined,
      checkCommand: repoRec?.check_command || undefined,
    };
  });
}

function getRunWritableLockPaths(run: RunRecord, fallbackPath?: string): string[] {
  const writable = getWritableRunWorkspaces(run);
  if (writable.length === 0) {
    return fallbackPath ? [fallbackPath] : run.worktree_path ? [run.worktree_path] : [];
  }
  return writable.map((w) => getEffectiveWorkspacePath(w)).filter(Boolean);
}

async function fetchLatestYunxiaoWorkitemQuiet(
  workitemId: string,
  timeoutMs = 6_000
): Promise<YunxiaoWorkitemDetail | null> {
  if (!workitemId || workitemId.startsWith('mock-')) {
    return null;
  }
  if (workitemId.startsWith('local-')) {
    return getWorkitemDetail(workitemId, { includeActivities: false }).catch(() => null);
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resolveTaskWorkitemDetail(workitemId, { includeActivities: false }).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function startNewTaskRun(input: {
  workitemId: string;
  repoId?: string;
  linkedWorkspaces?: LinkedWorkspaceInput[];
  testEnvId?: string;
  retestOfRunId?: string;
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
  userImages?: unknown[];
  userAttachments?: unknown[];
}): Promise<RunRecord> {
  if (isUpdateInProgress()) {
    throw Object.assign(
      new Error('工作台正在执行自动更新，请等待更新完成后再启动新任务'),
      { status: 409 }
    );
  }
  // Synchronously register pending start BEFORE the very first await so updater cannot race in.
  // Any subsequent DB read stays inside `try { ... } finally { pendingRunStarts.delete(startToken); }`.
  const startToken = crypto.randomUUID();
  pendingRunStarts.add(startToken);

  const isTestcase = isTestcaseWorkitemId(input.workitemId);
  const rawRepoId = (input.repoId || '').trim();
  const isScratchRun = rawRepoId === SCRATCH_REPO_ID || (isTestcase && !rawRepoId);
  const rawTestEnvId = (input.testEnvId || '').trim();
  const sanitizedLinkedInputs = isScratchRun
    ? []
    : sanitizeLinkedWorkspacePrefs(input.linkedWorkspaces);
  let testEnv: TestEnvProfileRecord | null = null;
  let workspaceMode: WorkspaceMode = input.workspaceMode === 'direct' ? 'direct' : 'worktree';
  let repo: NonNullable<ReturnType<typeof getRepoById>> | null = null;
  let isNonGit = isScratchRun;
  let plannedWorkspaces: PlannedWorkspaceSpec[] = [];
  const acquiredDirectLockKeys: string[] = [];
  const initialDirectBranches = new Map<string, string>();
  const initialFingerprints = new Map<string, string>();
  let initialRun!: RunRecord;
  let workitem!: YunxiaoWorkitemDetail;
  const runId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  let model = '';
  let provider: string | undefined;
  let effort = '';
  let permissionMode: PermissionMode = 'workspace';
  let repoCommonDir = '';
  let pending!: PendingRunGuard;
  let runSession: { sessionToken: string; attemptId: string; attemptSeq: number } | null = null;
  let prevPrefsUpdatedAt = 0;
  let isInitialTestExec = false;

  const initialUserNotes = typeof input.userNotes === 'string' ? input.userNotes : '';
  const rawImagesInput =
    input.userImages !== undefined ? input.userImages : (input.userImageFiles ?? []);
  const rawAttachmentsInput =
    input.userAttachments !== undefined
      ? input.userAttachments
      : (input.userAttachmentFiles ?? []);
  let initialUserImages = [] as ReturnType<typeof normalizeUploadImagesInput>;
  let initialUserAttachments = [] as ReturnType<typeof normalizeUploadAttachmentsInput>;
  let initialImageFilenames: string[] = [];
  let initialAttachmentFilenames: string[] = [];

  try {
    initialUserImages = normalizeUploadImagesInput(rawImagesInput, {
      strict: true,
      rejectMissing: true,
    });
    initialUserAttachments = normalizeUploadAttachmentsInput(rawAttachmentsInput, {
      strict: true,
      rejectMissing: true,
    });
    initialImageFilenames = initialUserImages.map((img) => img.filename);
    initialAttachmentFilenames = initialUserAttachments.map((att) => att.filename);
    prevPrefsUpdatedAt = getWorkitemPrefs(input.workitemId)?.updated_at || 0;
    if (rawTestEnvId) {
      const foundEnv = getTestEnvProfileById(rawTestEnvId);
      if (!foundEnv) {
        throw Object.assign(new Error('所选测试环境预设不存在，请刷新或重新选择'), { status: 400 });
      }
      testEnv = foundEnv;
    }
    if (!isScratchRun) {
      const foundRepo = rawRepoId ? getRepoById(rawRepoId) : undefined;
      if (!foundRepo) {
        throw new Error('所选本地项目/代码仓库不存在，请先在设置中添加目录');
      }
      repo = foundRepo;
      isNonGit = repo.is_git === false;
      if (isNonGit) {
        workspaceMode = 'direct';
      }
      plannedWorkspaces = await validateAndPlanRunWorkspaces({
        runId,
        primaryRepo: repo,
        primaryWorkspaceMode: workspaceMode,
        primaryBaseBranch: input.baseBranch,
        linkedWorkspaces: input.linkedWorkspaces,
      });
      for (const spec of plannedWorkspaces) {
        if (spec.isGit) {
          const fp = await getRepoIdentityFingerprint(spec.repo.local_path);
          initialFingerprints.set(spec.id, fp);
        }
      }
      repoCommonDir = initialFingerprints.get(plannedWorkspaces[0].id) || '';
    } else {
      workspaceMode = 'direct';
    }

    const settings = getSettings();
    permissionMode = input.permissionMode || settings.default_permission_mode || 'workspace';
    const requireWritable = input.mode === 'execute' && permissionMode !== 'readonly';

    // P0-01: Block 'full' sandbox-bypass permission mode whenever readonly reference directories are attached!
    if (
      input.mode === 'execute' &&
      permissionMode === 'full' &&
      plannedWorkspaces.some((s) => s.access === 'readonly')
    ) {
      throw Object.assign(
        new Error(
          '当前会话包含只读参考目录，为避免破坏只读隔离，禁止使用「完全放开 (Full)」权限模式；请改用「默认读写 (Workspace)」或移除只读参考目录'
        ),
        { status: 400 }
      );
    }

    // Pre-check & reserve all direct writable workspaces upfront (sorted canonically)
    const directWritableSpecs = plannedWorkspaces
      .filter((s) => s.access === 'write' && s.workspaceMode === 'direct')
      .sort((a, b) =>
        normalizePhysicalRepoKey(a.repo.local_path).localeCompare(
          normalizePhysicalRepoKey(b.repo.local_path)
        )
      );
    for (const spec of directWritableSpecs) {
      const specNonGit = !spec.isGit;
      if (specNonGit) {
        if (!fs.existsSync(spec.repo.local_path) || !fs.statSync(spec.repo.local_path).isDirectory()) {
          throw new Error(`本地目录不存在或无法访问：${spec.repo.local_path}`);
        }
        if (requireWritable) {
          const liveInsp = await inspectGitRepo(spec.repo.local_path);
          if (!liveInsp.valid || liveInsp.isGitRepo) {
            throw new Error(
              liveInsp.isGitRepo
                ? `检测到目录 "${spec.repo.name}" 已初始化为 Git 仓库，为确保分支保护与 Worktree 隔离生效，请先在「设置 → 本地项目」中重新检测并保存该目录。`
                : `目录 "${spec.repo.name}" Git 状态异常（${liveInsp.error || '无法探测'}），已阻止可写执行，请先在「设置 → 本地项目」中重新检测。`
            );
          }
        }
      }
      const busyDirect = hasActiveDirectRunOnRepo(spec.repo.id);
      if (busyDirect) {
        throw new Error(
          `项目 "${spec.repo.name}" 当前已有直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其完成/中止${specNonGit ? '' : '，或切换为「隔离 Worktree」并行执行'}。`
        );
      }
      const writeLockOwner = getWorkspaceWriteLockOwner(spec.repo.local_path);
      if (writeLockOwner) {
        throw Object.assign(
          new Error(
            `项目 "${spec.repo.name}" 当前正在执行「${writeLockOwner}」，请等待完成后再启动直连任务。`
          ),
          { status: 409 }
        );
      }
      const physKey = normalizePhysicalRepoKey(spec.repo.local_path) || spec.repo.id;
      pendingDirectRepos.set(physKey, input.workitemId || '初始化中');
      acquiredDirectLockKeys.push(physKey);
      if (!specNonGit) {
        const precheck = await prepareDirectWorkspace(
          spec.repo,
          input.mode,
          spec.baseBranch,
          requireWritable
        );
        initialDirectBranches.set(spec.id, precheck.branchName);
      }
    }

    workitem = await resolveTaskWorkitemDetail(input.workitemId, { includeActivities: false });
    for (const key of acquiredDirectLockKeys) {
      pendingDirectRepos.set(key, workitem.serialNumber || workitem.id);
    }
    const resolvedModel = resolveModelAndProvider(input.runner, input.model);
    model = resolvedModel.model;
    provider = resolvedModel.provider;
    effort = (input.effort || '').trim();
    const effectiveRepoId = repo ? repo.id : SCRATCH_REPO_ID;
    const baseBranch = isNonGit ? '' : (input.baseBranch || repo?.base_branch || 'develop').trim();
    const now = Date.now();

    const latestPrefsBeforeWrite = getWorkitemPrefs(workitem.id);
    const prefsEditedDuringStart = Boolean(
      latestPrefsBeforeWrite && latestPrefsBeforeWrite.updated_at > prevPrefsUpdatedAt
    );
    const rawRetestOfRunId = (input.retestOfRunId || '').trim();
    const isRetestLaunch = Boolean(
      rawRetestOfRunId && getRunById(rawRetestOfRunId)?.workitem_id === workitem.id
    );
    // Retesting a historical run must NOT overwrite the task's current normal launch preferences
    // or global last-used settings (e.g. newer repo/model/permission choices).
    if (!prefsEditedDuringStart && !isRetestLaunch) {
      upsertWorkitemPrefs(workitem.id, {
        repo_id: effectiveRepoId,
        base_branch: baseBranch,
        workspace_mode: workspaceMode,
        linked_workspaces_json: JSON.stringify(sanitizedLinkedInputs),
        test_env_id: testEnv?.id || '',
        runner: input.runner,
        model,
        effort,
        permission_mode: permissionMode,
      });
      saveSettings({
        ...(repo ? { last_used_repo_id: repo.id } : {}),
        ...(testEnv ? { last_used_test_env_id: testEnv.id } : {}),
        last_used_runner: input.runner,
        last_used_model: model,
        last_used_effort: effort,
        last_used_permission_mode: permissionMode,
      });
    }

    const primaryInitialBranch = plannedWorkspaces[0]
      ? initialDirectBranches.get(plannedWorkspaces[0].id) || ''
      : '';
    isInitialTestExec =
      input.mode === 'execute' && (isTestcase || isScratchRun || Boolean(testEnv));
    const initialRunData: RunRecord = {
      id: runId,
      workitem_id: workitem.id,
      workitem_serial: workitem.serialNumber,
      workitem_subject: workitem.subject,
      workitem_type: workitem.workitemTypeName,
      repo_id: effectiveRepoId,
      runner: input.runner,
      model,
      effort,
      actual_model: model,
      actual_effort: effort,
      last_usage: '{}',
      permission_mode: permissionMode,
      workspace_mode: workspaceMode,
      workspace_root_path: '',
      mode: input.mode,
      status: 'running',
      branch_name: primaryInitialBranch,
      base_branch: baseBranch,
      worktree_path:
        plannedWorkspaces[0]?.workspaceMode === 'direct'
          ? plannedWorkspaces[0].repo.local_path
          : '',
      session_id: '',
      user_notes: initialUserNotes,
      user_images: JSON.stringify(initialUserImages),
      user_attachments: JSON.stringify(initialUserAttachments),
      context_revision: 0,
      synced_user_notes: null,
      // Populated strictly after OS CLI process spawns (so spawn failures or >8 overflow stay unsynced)
      synced_user_images: '[]',
      synced_user_attachments: '[]',
      repo_common_dir: repoCommonDir,
      test_env_id: testEnv?.id || '',
      test_env_name: testEnv?.name || '',
      test_verdict: '',
      test_verdict_source: '',
      test_executed_at: isInitialTestExec ? now : 0,
      test_env_snapshot: testEnv ? buildTestEnvSnapshot(testEnv) : '',
      // Strictly tracks the env version whose execute credentials were delivered (confirmed in onLaunched)
      test_env_updated_at: 0,
      retest_of_run_id: (input.retestOfRunId || '').trim(),
      summary: '',
      error_message: '',
      mr_url: '',
      created_at: now,
      updated_at: now,
    };

    if (plannedWorkspaces.length > 0) {
      const initialWsRows: RunWorkspaceRecord[] = plannedWorkspaces.map((spec) => ({
        id: spec.id,
        run_id: runId,
        repo_id: spec.repo.id,
        repo_name: spec.repo.name,
        source_path: spec.repo.local_path,
        is_git: spec.isGit,
        role: spec.role,
        access: spec.access,
        workspace_mode: spec.workspaceMode,
        worktree_path:
          spec.workspaceMode === 'direct' ? spec.repo.local_path : '',
        branch_name: initialDirectBranches.get(spec.id) || '',
        base_branch: spec.baseBranch,
        repo_common_dir: initialFingerprints.get(spec.id) || '',
        mr_url: '',
        delivery_status: 'pending',
        sort_order: spec.sortOrder,
        created_at: now,
      }));
      // P1-05: Atomically insert `runs` and `run_workspaces` in one SQLite transaction
      initialRun = createRunWithWorkspaces(initialRunData, initialWsRows);
    } else {
      initialRun = createRunRecord(initialRunData);
    }

    pending = createPendingHandle(runId);
    runSession = beginRunRuntimeSession(runId, '正在准备执行环境');
    broadcastToRun(runId, 'run_status', sanitizeRunForClient(initialRun));
  } catch (initErr) {
    if (runSession) {
      endRunRuntimeSession(runId, runSession.sessionToken);
    }
    throw initErr;
  } finally {
    pendingRunStarts.delete(startToken);
    for (const key of acquiredDirectLockKeys) {
      pendingDirectRepos.delete(key);
    }
  }

  const activeRunSession = runSession!;
  void (async () => {
    try {
      let targetDir = '';
      let boundBranch = '';
      const requireWritable = input.mode === 'execute' && permissionMode !== 'readonly';
      if (isScratchRun) {
        const scratchDir = ensureVerifiedRunAssetsSubdir(runId, 'workspace');
        targetDir = scratchDir;
        boundBranch = '';
        updateAndBroadcastRun(runId, {
          branch_name: '',
          base_branch: '',
          worktree_path: scratchDir,
        });
        recordAndEmit(runId, {
          kind: 'system',
          title: '独立测试沙盒已就绪',
          content: `工作目录: ${scratchDir}\n模式: 免绑代码仓库的独立测试沙盒，AI 可执行浏览器实测 / 接口校验 / 生成用例文档，截图与验收产物将统一保存至本次会话受管目录。`,
        });
      } else if (plannedWorkspaces.length > 1) {
        const worktreeSpecs = plannedWorkspaces.filter(
          (s) => s.access === 'write' && s.isGit && s.workspaceMode === 'worktree'
        );
        if (worktreeSpecs.length > 0) {
          recordAndEmit(runId, {
            kind: 'system',
            title: '准备多工作区开发环境',
            content: `共绑定 ${plannedWorkspaces.length} 个目录（${worktreeSpecs.length} 个隔离 Worktree）：${plannedWorkspaces
              .map((s) => `${s.repo.name}${s.access === 'readonly' ? '(只读)' : ''}`)
              .join(' + ')}`,
          });
        }

        let containerDir = '';
        const createdWorktreesForRollback: Array<{
          repo: RepoRecord;
          worktreePath: string;
          branchName: string;
        }> = [];
        const rollbackCreatedMultiWorktrees = async (): Promise<string[]> => {
          const rollbackFailures: string[] = [];
          for (let i = createdWorktreesForRollback.length - 1; i >= 0; i--) {
            const item = createdWorktreesForRollback[i];
            try {
              const res = await cleanupWorktree(
                item.repo.local_path,
                item.worktreePath,
                item.branchName,
                true,
                {
                  force: true,
                  requireRegistry: false,
                  branchRules: item.repo,
                }
              );
              if (!res.removed) {
                rollbackFailures.push(
                  `${item.repo.name} (${item.worktreePath}): ${res.reason || '未能清理目录'}`
                );
              }
            } catch (cleanErr) {
              rollbackFailures.push(
                `${item.repo.name} (${item.worktreePath}): ${
                  cleanErr instanceof Error ? cleanErr.message : String(cleanErr)
                }`
              );
            }
          }
          createdWorktreesForRollback.length = 0;
          if (containerDir) {
            removeEmptyManagedContainerDir(containerDir);
            containerDir = '';
          }
          if (rollbackFailures.length > 0) {
            console.warn(
              `[codeup-auto] Multi-worktree rollback left residual directories: ${rollbackFailures.join('; ')}`
            );
            try {
              recordAndEmit(runId, {
                kind: 'error',
                title: '多工作区初始化回滚残留提醒',
                content: `部分临时 Worktree 未能自动清理，可在「设置 → 存储清理」中手动清理：\n${rollbackFailures.map((f) => `- ${f}`).join('\n')}`,
              });
            } catch {
              // avoid masking primary error
            }
          }
          return rollbackFailures;
        };

        const wtResultByWsId = new Map<
          string,
          { worktreePath: string; branchName: string; baseBranch: string; baseRef: string; fetchNote: string }
        >();

        let dbCommitted = false;
        let committedRunAfterPrep: RunRecord = initialRun;
        let committedExecRoots: ReturnType<typeof resolveRunExecutionRoots> | null = null;
        let committedSummaryLines: string[] = [];

        try {
          if (worktreeSpecs.length >= 2) {
            const multiRes = await createMultiTaskWorktrees(
              worktreeSpecs.map((s) => ({
                workspaceId: s.id,
                repo: s.repo,
                baseBranch: s.baseBranch,
              })),
              workitem.serialNumber,
              runId,
              {
                signal: pending.signal,
                onStatus: (msg) => {
                  markRunSessionProgress(runId, activeRunSession.sessionToken, { title: '安装隔离 Worktree 依赖' });
                  recordAndEmit(runId, {
                    kind: 'system',
                    title: '安装隔离 Worktree 依赖',
                    content: msg,
                  });
                },
              }
            );
            containerDir = multiRes.containerDir;
            for (const item of multiRes.items) {
              wtResultByWsId.set(item.workspaceId, item);
              createdWorktreesForRollback.push({
                repo: item.repo,
                worktreePath: item.worktreePath,
                branchName: item.branchName,
              });
            }
          } else if (worktreeSpecs.length === 1) {
            const singleWtSpec = worktreeSpecs[0];
            const wt = await createTaskWorktree(
              singleWtSpec.repo,
              workitem.serialNumber,
              runId,
              singleWtSpec.baseBranch,
              {
                signal: pending.signal,
                workspaceId: singleWtSpec.id,
                onStatus: (msg) => {
                  markRunSessionProgress(runId, activeRunSession.sessionToken, { title: '安装隔离 Worktree 依赖' });
                  recordAndEmit(runId, {
                    kind: 'system',
                    title: '安装隔离 Worktree 依赖',
                    content: `[${singleWtSpec.repo.name}] ${msg}`,
                  });
                },
              }
            );
            wtResultByWsId.set(singleWtSpec.id, wt);
            createdWorktreesForRollback.push({
              repo: singleWtSpec.repo,
              worktreePath: wt.worktreePath,
              branchName: wt.branchName,
            });
          }

          if (pending.isAborted()) {
            await rollbackCreatedMultiWorktrees();
            finalizePendingAbort(runId, pending, '任务初始化期间已中止');
            return;
          }

          // P1-05: Prepare all workspace bindings in memory FIRST, validate root isolation BEFORE DB commit,
          // and commit atomically so pre-commit failures roll back newly created worktrees while post-commit
          // notifications NEVER desynchronize DB from disk!
          const pendingWsCommits: Array<{
            id: string;
            worktree_path: string;
            branch_name: string;
            base_branch: string;
            repo_common_dir: string;
          }> = [];
          const summaryLines: string[] = [];
          for (const spec of plannedWorkspaces) {
            const wtRes = wtResultByWsId.get(spec.id);
            const initFp = initialFingerprints.get(spec.id) || '';
            if (wtRes) {
              pendingWsCommits.push({
                id: spec.id,
                worktree_path: wtRes.worktreePath,
                branch_name: wtRes.branchName,
                base_branch: wtRes.baseBranch,
                repo_common_dir: initFp,
              });
              summaryLines.push(
                `- [${spec.role === 'primary' ? '主' : '联动'}] ${spec.repo.name} (worktree): ${wtRes.branchName} ← ${wtRes.baseRef}`
              );
            } else if (spec.access === 'readonly') {
              let roBranch = '';
              if (spec.isGit) {
                const insp = await inspectGitRepo(spec.repo.local_path);
                roBranch = insp.valid ? insp.currentBranch || '' : '';
              }
              pendingWsCommits.push({
                id: spec.id,
                worktree_path: spec.repo.local_path,
                branch_name: roBranch,
                base_branch: '',
                repo_common_dir: initFp,
              });
              summaryLines.push(
                `- [只读参考] ${spec.repo.name}: ${spec.repo.local_path}${roBranch ? ` (${roBranch})` : ''}`
              );
            } else if (!spec.isGit) {
              pendingWsCommits.push({
                id: spec.id,
                worktree_path: spec.repo.local_path,
                branch_name: '',
                base_branch: '',
                repo_common_dir: '',
              });
              summaryLines.push(
                `- [${spec.role === 'primary' ? '主' : '联动'}] ${spec.repo.name} (非 Git 目录): ${spec.repo.local_path}`
              );
            } else {
              const direct = await prepareDirectWorkspace(
                spec.repo,
                input.mode,
                spec.baseBranch,
                requireWritable
              );
              const expectedInitBranch = initialDirectBranches.get(spec.id);
              if (
                requireWritable &&
                expectedInitBranch &&
                direct.branchName !== expectedInitBranch
              ) {
                throw new Error(
                  `硬护栏拦截：初始化期间目录 "${spec.repo.name}" 已从 "${expectedInitBranch}" 切换到 "${direct.branchName}"，已中止直连启动，请切回原分支后重试。`
                );
              }
              pendingWsCommits.push({
                id: spec.id,
                worktree_path: direct.worktreePath,
                branch_name: direct.branchName,
                base_branch: direct.baseBranch,
                repo_common_dir: initFp,
              });
              summaryLines.push(
                `- [${spec.role === 'primary' ? '主' : '联动'}] ${spec.repo.name} (直连): ${direct.branchName}${direct.isDirty ? ' (有未提交改动)' : ''}`
              );
            }
          }

          if (pending.isAborted()) {
            await rollbackCreatedMultiWorktrees();
            finalizePendingAbort(runId, pending, '任务初始化期间已中止');
            return;
          }

          // Validate execution root isolation in memory BEFORE committing DB bindings (P1-05 A)
          const previewWorkspaces: RunWorkspaceRecord[] = plannedWorkspaces.map((spec) => {
            const commitRow = pendingWsCommits.find((c) => c.id === spec.id);
            return {
              id: spec.id,
              run_id: runId,
              repo_id: spec.repo.id,
              repo_name: spec.repo.name,
              source_path: spec.repo.local_path,
              is_git: spec.isGit,
              role: spec.role,
              access: spec.access,
              workspace_mode: spec.workspaceMode,
              worktree_path: commitRow?.worktree_path || '',
              branch_name: commitRow?.branch_name || '',
              base_branch: commitRow?.base_branch || spec.baseBranch,
              repo_common_dir: commitRow?.repo_common_dir || '',
              mr_url: '',
              delivery_status: 'pending',
              delivered_head_oid: '',
              sort_order: spec.sortOrder,
              created_at: initialRun.created_at,
            };
          });
          const previewPrimary = previewWorkspaces[0];
          const previewRun: RunRecord = {
            ...initialRun,
            workspace_root_path: containerDir,
            worktree_path: previewPrimary?.worktree_path || initialRun.worktree_path,
            branch_name: previewPrimary?.branch_name || initialRun.branch_name,
            base_branch: previewPrimary?.base_branch || initialRun.base_branch,
          };
          committedExecRoots = validateExecutionRootIsolation(previewRun, {
            mode: input.mode,
            permissionMode,
            overrideWorkspaces: previewWorkspaces,
          });

          const committed = commitRecreatedWorkspaces(runId, pendingWsCommits, {
            workspace_root_path: containerDir,
          });
          if (!committed) {
            throw new Error(`提交工作区绑定失败：会话 ${runId} 不存在`);
          }
          dbCommitted = true;
          committedRunAfterPrep = committed;
          committedSummaryLines = summaryLines;
        } catch (prepErr) {
          if (!dbCommitted) {
            await rollbackCreatedMultiWorktrees();
          }
          throw prepErr;
        }

        const refreshedPrimary = resolveRunWorkspaces(committedRunAfterPrep)[0];
        targetDir = committedExecRoots?.cwd || refreshedPrimary?.worktree_path || '';
        boundBranch = refreshedPrimary?.branch_name || '';
        try {
          broadcastToRun(runId, 'run_status', sanitizeRunForClient(committedRunAfterPrep));
          recordAndEmit(runId, {
            kind: 'system',
            title: `多工作区已就绪（共 ${plannedWorkspaces.length} 个目录）`,
            content: [
              ...(containerDir ? [`统一工作区容器: ${containerDir}`] : []),
              ...committedSummaryLines,
            ].join('\n'),
          });
        } catch (notifyErr) {
          console.warn(
            '[codeup-auto] Post-commit multi-workspace notification failed (bindings preserved):',
            notifyErr instanceof Error ? notifyErr.message : String(notifyErr)
          );
        }
      } else if (repo && isNonGit) {
        targetDir = repo.local_path;
        boundBranch = '';
        updateAndBroadcastRun(runId, {
          branch_name: '',
          base_branch: '',
          worktree_path: repo.local_path,
        });
        recordAndEmit(runId, {
          kind: 'system',
          title: '普通本地目录已就绪',
          content: `目录: ${repo.name} (${repo.local_path})\n模式: 非 Git 普通目录直连运行，跳过所有 Git 分支/Worktree 操作（删除/清理记录绝不会删除此目录）。`,
        });
      } else if (repo && workspaceMode === 'direct') {
        const direct = await prepareDirectWorkspace(
          repo,
          input.mode,
          initialRun.base_branch,
          requireWritable
        );
        const primaryInitialBranchVal = plannedWorkspaces[0]
          ? initialDirectBranches.get(plannedWorkspaces[0].id) || ''
          : '';
        if (
          requireWritable &&
          primaryInitialBranchVal &&
          direct.branchName !== primaryInitialBranchVal
        ) {
          throw new Error(
            `硬护栏拦截：初始化期间主目录已从 "${primaryInitialBranchVal}" 切换到 "${direct.branchName}"，已中止直连启动，请切回原分支后重试。`
          );
        }
        if (pending.isAborted()) {
          finalizePendingAbort(runId, pending, '任务初始化期间已中止');
          return;
        }
        targetDir = direct.worktreePath;
        boundBranch = direct.branchName;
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
      } else if (repo) {
        recordAndEmit(runId, {
          kind: 'system',
          title: '准备隔离开发环境',
          content: `仓库: ${repo.name} (${repo.local_path})\n基准分支: ${initialRun.base_branch}\n正在创建 git worktree...`,
        });

        const wt = await createTaskWorktree(
          repo,
          workitem.serialNumber,
          runId,
          initialRun.base_branch,
          {
            signal: pending.signal,
            workspaceId: plannedWorkspaces[0]?.id,
            onStatus: (msg) => {
              markRunSessionProgress(runId, activeRunSession.sessionToken, { title: '安装隔离 Worktree 依赖' });
              recordAndEmit(runId, {
                kind: 'system',
                title: '安装隔离 Worktree 依赖',
                content: msg,
              });
            },
          }
        );
        targetDir = wt.worktreePath;
        boundBranch = wt.branchName;

        if (pending.isAborted()) {
          // Roll back newly created single worktree if aborted right as createTaskWorktree returned
          try {
            await cleanupWorktree(repo.local_path, wt.worktreePath, wt.branchName, true, {
              force: true,
              requireRegistry: false,
              branchRules: repo,
            });
          } catch {
            // ignore rollback error during abort
          }
          finalizePendingAbort(runId, pending, '任务初始化期间已中止');
          return;
        }

        updateAndBroadcastRun(runId, {
          branch_name: wt.branchName,
          base_branch: wt.baseBranch,
          worktree_path: wt.worktreePath,
        });

        recordAndEmit(runId, {
          kind: 'system',
          title: 'Worktree 已就绪',
          content: `分支: ${wt.branchName} (起点 ${wt.baseRef})\n目录: ${wt.worktreePath}\n${wt.fetchNote}`,
        });
      }

      const yunxiaoImgRes = await raceWithAbort(
        saveWorkitemImagesWithTracking(workitem, runId),
        pending.signal,
        { paths: [], downloadedFileIds: [], skippedOverflowIds: [] }
      );
      const yunxiaoImagePaths = yunxiaoImgRes.paths;
      if (pending.isAborted()) {
        finalizePendingAbort(runId, pending, '任务初始化期间已中止');
        return;
      }
      const validUserImageFiles = resolveValidUploadImageFilenames(initialImageFilenames);
      const userImgCopy = copyUserImagesWithTracking(initialImageFilenames, runId, 'user-t1');
      const userImagePaths = userImgCopy.paths;
      const imagePaths = [...yunxiaoImagePaths, ...userImagePaths];
      const userAttCopy = copyUserAttachmentsWithTracking(
        initialAttachmentFilenames,
        runId,
        'doc-t1'
      );
      const attachments = userAttCopy.attachments;

      if (imagePaths.length > 0) {
        const overflowImgNote =
          userImgCopy.skippedOverflow > 0
            ? `（另有 ${userImgCopy.skippedOverflow} 张超出单轮 8 张上限，将留待下一轮同步）`
            : '';
        recordAndEmit(runId, {
          kind: 'system',
          title: '已同步任务截图',
          content: `共附带 ${imagePaths.length} 张图片（云效原单 ${yunxiaoImagePaths.length} 张 + 人工补充 ${userImagePaths.length} 张），将一并传给多模态引擎。${overflowImgNote}`,
        });
      }

      if (attachments.length > 0) {
        const overflowAttNote =
          userAttCopy.skippedOverflow > 0
            ? `\n（另有 ${userAttCopy.skippedOverflow} 份附件超出单轮 8 份上限，将留待下一轮同步）`
            : '';
        recordAndEmit(runId, {
          kind: 'system',
          title: '已挂载需求附件文档',
          content:
            attachments
              .map((a) => `${a.name} (${a.extractedText.length} 字已清洗注入)`)
              .join('\n') + overflowAttNote,
        });
      }

      if (testEnv) {
        const modeLabel =
          testEnv.browser_mode === 'fresh_headed'
            ? '新开独立浏览器（非无头可见）'
            : testEnv.browser_mode === 'fresh_headless'
              ? '新开独立浏览器（无头静默）'
              : `复用调试端口 (127.0.0.1:${Number(testEnv.cdp_port) || 9222})`;
        const authSummary =
          testEnv.auth_type === 'storage'
            ? (() => {
                const count = parseStorageEntries(testEnv.storage_entries).filter(
                  (e) => e.key && e.value !== ''
                ).length;
                return count > 0
                  ? input.mode === 'plan'
                    ? `已配置 ${count} 项存储登录态（只读分析不下发密钥）`
                    : `已下发 ${count} 项存储登录态配置（待浏览器执行登录）`
                  : '未配置存储键值';
              })()
            : testEnv.auth_type === 'credentials'
              ? input.mode === 'plan'
                ? '已配置账号密码登录（只读分析不下发凭据）'
                : testEnv.username
                  ? `账号密码登录配置（${testEnv.username}）`
                  : '账号密码登录配置'
              : '无额外登录态注入';
        const safeBaseUrl = sanitizeUrlForDisplay(testEnv.base_url);
        const envDetails = [
          safeBaseUrl ? `入口: ${safeBaseUrl}` : '',
          `浏览器: ${modeLabel}`,
          `认证: ${authSummary}`,
        ]
          .filter(Boolean)
          .join('\n');
        recordAndEmit(runId, {
          kind: 'system',
          title: `已应用测试环境：${testEnv.name}`,
          content: envDetails,
        });
      }

      const liveRunForPrompt = getRunById(runId) || initialRun;
      const promptWorkspaces = buildPromptWorkspacesForRun(liveRunForPrompt);
      const execRoots = resolveRunExecutionRoots(liveRunForPrompt);
      const initialScreenshotsDir = requireWritable ? ensureRunScreenshotsDir(runId) : undefined;
      const prompt = buildInitialPrompt({
        workitem,
        repo,
        workspaces: promptWorkspaces,
        testEnv,
        mode: input.mode,
        workspaceMode,
        isNonGit,
        baseBranch: initialRun.base_branch,
        userNotes: initialUserNotes,
        imagePaths,
        userImageCount: userImagePaths.length,
        attachments,
        screenshotsDir: initialScreenshotsDir,
      });

      const userSummaryLines = [`[${workitem.serialNumber}] ${workitem.subject}`];
      if (testEnv) {
        const safeUrl = sanitizeUrlForDisplay(testEnv.base_url);
        userSummaryLines.push(`\n测试环境：${testEnv.name}${safeUrl ? ` (${safeUrl})` : ''}`);
      }
      if (initialUserNotes.trim()) {
        userSummaryLines.push(`\n人工补充说明：${initialUserNotes.trim()}`);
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
        title: workitem.isTestcase
          ? input.mode === 'plan'
            ? '下发用例只读分析'
            : '下发 AI 用例实测任务'
          : isScratchRun
            ? input.mode === 'plan'
              ? '下发独立沙盒分析任务'
              : '下发独立沙盒实测任务'
            : input.mode === 'plan'
              ? '下发只读规划任务'
              : '下发编码执行任务',
        content: userSummaryLines.join(''),
        meta: validUserImageFiles.length > 0 ? { userImageFiles: validUserImageFiles } : undefined,
      });

      const initialTurnSecrets =
        input.mode === 'execute' && testEnv ? collectTestEnvSecrets(testEnv) : [];
      if (initialTurnSecrets.length > 0) {
        recordRunSessionSecrets(runId, input.runner, initialTurnSecrets, { reset: true });
      } else {
        clearRunSessionSecretPool(runId);
      }

      await executeTurn({
        runId,
        turnIndex: 1,
        runner: input.runner,
        model,
        effort,
        permissionMode,
        provider,
        mode: input.mode,
        allowAutoVerdict: isInitialTestExec,
        worktreePath: execRoots.cwd || targetDir,
        writableRoots: execRoots.writableRoots,
        referenceRoots: execRoots.referenceRoots,
        protectedWorkspaceRoots: execRoots.allWorkspacePaths,
        expectedBranch: boundBranch,
        prompt,
        imagePaths,
        attachmentPaths: attachments.map((a) => a.localPath),
        redactSecrets: initialTurnSecrets,
        expectedPending: pending,
        onLaunched: () => {
          const yunxiaoStateJson = !workitem.id.startsWith('mock-')
            ? JSON.stringify(
                buildYunxiaoStateSnapshot(workitem, [
                  ...yunxiaoImgRes.downloadedFileIds,
                  ...yunxiaoImgRes.skippedOverflowIds,
                ])
              )
            : null;
          updateAndBroadcastRun(runId, {
            synced_user_notes: initialUserNotes,
            synced_user_images: JSON.stringify(userImgCopy.copiedFilenames),
            synced_user_attachments: JSON.stringify(userAttCopy.copiedFilenames),
            session_has_rotated_secrets: 0,
            ...(input.mode === 'execute' && testEnv
              ? { test_env_updated_at: testEnv.updated_at }
              : {}),
            ...(yunxiaoStateJson ? { synced_yunxiao_state: yunxiaoStateJson } : {}),
          });
        },
      });
    } catch (err: unknown) {
      if (pending.isAborted()) {
        finalizePendingAbort(runId, pending, '用户中止');
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      pending.finish({ exitCode: 1, summary: '', error: message });
      recordAndEmit(runId, { kind: 'error', title: '任务初始化失败', content: message });
      updateAndBroadcastRun(runId, { status: 'failed', error_message: message });
    } finally {
      endRunRuntimeSession(runId, activeRunSession.sessionToken);
    }
  })();

  return initialRun;
}

async function validateContinuePreconditions(
  existing: RunRecord,
  input: ContinueTaskInput,
  opts?: { allowOwnWriteLock?: boolean }
): Promise<{ branchMismatchWarning?: string }> {
  if (isUpdateInProgress()) {
    throw Object.assign(
      new Error('工作台正在执行自动更新，请等待更新完成后再续跑任务'),
      { status: 409 }
    );
  }
  const workspaces = resolveRunWorkspaces(existing);
  const nextMode = input.mode || existing.mode;
  const nextRunner = input.runner || existing.runner;
  const nextPerm: PermissionMode = input.permissionMode || existing.permission_mode || 'workspace';
  const requireWritable = nextMode === 'execute' && nextPerm !== 'readonly';

  // Validate model/provider resolution upfront before touching running processes
  const switchingRunner = nextRunner !== existing.runner;
  const requestedModel =
    input.model !== undefined ? input.model.trim() : switchingRunner ? '' : existing.model;
  resolveModelAndProvider(nextRunner, requestedModel);

  const excludeRunForLock = opts?.allowOwnWriteLock ? existing.id : undefined;

  if (workspaces.length === 0) {
    if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
      throw new Error('该任务没有可用的工作目录（可能已被清理），请重新启动新任务');
    }
    const writeLockOwner = getWorkspaceWriteLockOwner(existing.worktree_path, excludeRunForLock);
    if (writeLockOwner) {
      throw Object.assign(
        new Error(`工作目录当前正在执行「${writeLockOwner}」，请等待完成后再继续任务。`),
        { status: 409 }
      );
    }
    return {};
  }

  if (existing.workspace_root_path && !fs.existsSync(existing.workspace_root_path)) {
    throw new Error('该任务的多工作区容器目录已被清理，请重建 Worktree 或开启新会话');
  }

  // P0-01: Re-verify readonly/writable root non-overlap and disallow 'full' with readonly reference dirs
  validateExecutionRootIsolation(existing, { mode: nextMode, permissionMode: nextPerm });

  const branchWarnings: string[] = [];
  for (const ws of workspaces) {
    const wsPath = getEffectiveWorkspacePath(ws);
    const label = ws.repo_name || ws.repo_id || ws.id;
    if (ws.access === 'readonly') {
      continue;
    }
    if (!wsPath || !fs.existsSync(wsPath)) {
      throw new Error(`工作区「${label}」的目录不存在或已被清理，请重建 Worktree 或开启新会话`);
    }
    const writeLockOwner = getWorkspaceWriteLockOwner(wsPath, excludeRunForLock);
    if (writeLockOwner) {
      throw Object.assign(
        new Error(`工作区「${label}」当前正在执行「${writeLockOwner}」，请等待完成后再继续任务。`),
        { status: 409 }
      );
    }
    const wsRepo = ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID ? getRepoById(ws.repo_id) : undefined;
    const wsIsGit = isWorkspaceGit(ws);
    if (ws.workspace_mode === 'direct' && ws.repo_id !== SCRATCH_REPO_ID) {
      const busyDirect = hasActiveDirectRunOnRepo(ws.repo_id, existing.id);
      if (busyDirect) {
        throw new Error(
          `项目「${label}」已有另一个直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其结束后再继续。`
        );
      }
      if (wsIsGit && isRepoMergeActive(wsPath, excludeRunForLock)) {
        throw new Error(`主仓库「${label}」当前正在执行本地分支合并，请等待合并完成后再继续任务。`);
      }
    }

    if (!wsIsGit) {
      if (requireWritable && ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID && wsPath) {
        const liveInsp = await inspectGitRepo(wsPath);
        if (!liveInsp.valid || liveInsp.isGitRepo) {
          throw new Error(
            liveInsp.isGitRepo
              ? `安全护栏拦截：检测到目录 "${label}" 已变为 Git 仓库，为避免绕过分支保护与 Worktree 隔离，请先在「设置 → 本地项目」中重新检测该目录并开启新会话。`
              : `安全护栏拦截：目录 "${label}" Git 状态异常（${liveInsp.error || '无法探测'}），已阻止可写续跑，请先在「设置 → 本地项目」中重新检测。`
          );
        }
      }
      continue;
    }

    const branchCheck = await assertWorktreeBranchMatch(wsPath, ws.branch_name, {
      requireWritable,
      actionLabel: nextMode === 'execute' ? '编码执行' : '写入操作',
      branchRules: wsRepo,
      expectedRepoIdentity: ws.repo_common_dir || undefined,
    });
    if (branchCheck.branchMismatchWarning) {
      branchWarnings.push(
        workspaces.length > 1
          ? `[${label}] ${branchCheck.branchMismatchWarning}`
          : branchCheck.branchMismatchWarning
      );
    }
  }

  return {
    branchMismatchWarning: branchWarnings.length > 0 ? branchWarnings.join('\n') : undefined,
  };
}

function getHandoffInstructions(runId: string): string[] {
  const instructions: string[] = [];
  for (const ev of recentRunMessages(runId, true)) {
    const text = ev.content.trim();
    if (!text) continue;
    // Exclude turn-1 initial dispatch summary (its supplements are injected fresh via latestUserNotes)
    if (ev.title.startsWith('下发')) continue;
    try {
      if (ev.meta && JSON.parse(ev.meta)?.isCrossDialogue === true) continue;
    } catch {
      // Legacy events with malformed metadata still contain usable instructions.
    }
    instructions.push(text.length > 800 ? `${text.slice(0, 800)}...(已截断)` : text);
    if (instructions.length === 5) break;
  }
  return instructions.reverse();
}

export async function continueTaskRun(input: ContinueTaskInput): Promise<RunRecord> {
  if (isUpdateInProgress()) {
    throw Object.assign(
      new Error('工作台正在执行自动更新，请等待更新完成后再续跑任务'),
      { status: 409 }
    );
  }
  const releaseControl = input.holdsControlLock
    ? () => {}
    : acquireRunControlLock(input.runId, '续跑任务');

  let existing: RunRecord | undefined;
  let pending: PendingRunGuard | null = null;
  let markedRunning = false;
  let continueSession: { sessionToken: string; attemptId: string; attemptSeq: number } | null = null;
  let continueSessionTransferred = false;

  try {
    existing = getRunById(input.runId);
    if (!existing) throw new Error('执行记录不存在');
    if (activeHandles.has(input.runId) || (!input.steeredFromAbort && steeringRuns.has(input.runId))) {
      throw new Error('该任务当前正在运行中，请等待本轮结束或先中止');
    }
    // P1-03: Check integrity block FIRST (before worktree existence) so cleaned-worktree runs still return HTTP 409
    if (getCrossIntegrityBlockState(existing)) {
      throw Object.assign(
        new Error(
          '上次双 AI 互审触发了工作区完整性护栏拦截，已暂停普通追问与自动续跑；请先人工核查工作区改动并在页面确认解除拦截后再继续'
        ),
        { status: 409 }
      );
    }
    if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
      throw new Error('该任务没有可用的工作目录（可能已被清理），请重新启动新任务');
    }

    const nextMode = input.mode || existing.mode;
    pending = createPendingHandle(existing.id);

    const { branchMismatchWarning } = await validateContinuePreconditions(existing, input);
    if (pending.isAborted()) {
      const manuallyAborted = pending.getAbortReason() === 'manual';
      finalizePendingAbort(existing.id, pending, '启动前检查期间已中止');
      input.finishQueueDispatch?.(manuallyAborted ? 'delivered' : 'retry');
      return getRunById(existing.id) || existing;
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
      r === 'codex' || r === 'claude' ? p || 'workspace' : p === 'readonly' ? 'readonly' : 'workspace';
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

    // Re-read the latest run row right before computing supplement delta so edits saved during precheck are captured.
    const contextRun = getRunById(existing.id) || existing;
    const delta = computeWorkitemContextDelta(contextRun);
    // R2-P1-04: Validate Pi session storage & transcript status BEFORE mutating DB `session_id`
    // so an unsafe config or temporary directory I/O error fails closed without wiping valid bindings!
    let piSessionMissing = false;
    if (nextRunner === 'pi') {
      const piExecRoots = resolveRunExecutionRoots(contextRun);
      const piCwd = piExecRoots.cwd || existing.worktree_path;
      const piCheckOpts = {
        cwd: piCwd,
        protectedWorkspaceRoots: piExecRoots.allWorkspacePaths,
        writableRoots: piExecRoots.writableRoots,
        referenceRoots: piExecRoots.referenceRoots,
      };
      if (!switchingRunner && existing.session_id) {
        const piStatus = inspectPiSessionTranscriptStatus(existing.session_id, piCheckOpts);
        if (piStatus.status === 'unsafe') {
          throw Object.assign(new Error(piStatus.reason), { status: 403 });
        }
        if (piStatus.status === 'unavailable') {
          throw Object.assign(new Error(piStatus.reason), { status: 409 });
        }
        piSessionMissing = piStatus.status === 'missing';
      } else {
        resolveSafePiSessionStorage({ ...piCheckOpts, throwOnUnsafe: true });
      }
    }
    const prevSyncedImages = parseUploadFilenames(contextRun.synced_user_images);
    const prevSyncedAttachments = parseUploadFilenames(contextRun.synced_user_attachments);

    const isScratchContinue = existing.repo_id === SCRATCH_REPO_ID;
    const isTestRunContinue =
      isTestcaseWorkitemId(existing.workitem_id) ||
      isScratchContinue ||
      Boolean(existing.test_env_id);
    const isPlanToExecuteTest =
      existing.mode === 'plan' && nextMode === 'execute' && isTestRunContinue;
    const latestTestEnvForContinue = existing.test_env_id
      ? getTestEnvProfileById(existing.test_env_id) || null
      : null;
    const testEnvUpdatedForContinue =
      nextMode === 'execute' &&
      Boolean(latestTestEnvForContinue) &&
      (isPlanToExecuteTest ||
        (latestTestEnvForContinue!.updated_at || 0) > (existing.test_env_updated_at || 0));
    const hadDispatchedTestSecrets = Boolean(
      existing.test_env_id &&
        ((existing.test_env_updated_at || 0) > 0 || (existing.test_executed_at || 0) > 0)
    );
    const existingInMemorySecretPool =
      !switchingRunner && existing.session_id
        ? getRunSessionSecretPool(existing.id, nextRunner, existing.session_id)
        : null;
    // Pi P1-01: After server restart (in-memory historical secret pool lost), fail closed and force
    // a clean handoff session if we cannot positively prove the resumed CLI session holds ONLY the
    // current DB test-env credentials (prevents echoing rotated historical secrets unredacted!).
    const sessionSecretResetNeeded = Boolean(
      !switchingRunner &&
        !piSessionMissing &&
        existing.session_id &&
        hadDispatchedTestSecrets &&
        !existingInMemorySecretPool &&
        (Boolean(existing.session_has_rotated_secrets) ||
          !latestTestEnvForContinue ||
          (existing.test_env_updated_at || 0) === 0 ||
          (latestTestEnvForContinue.updated_at || 0) !== (existing.test_env_updated_at || 0))
    );
    const needsHandoff =
      switchingRunner || !existing.session_id || piSessionMissing || sessionSecretResetNeeded;
    const allowAutoVerdictContinue =
      nextMode === 'execute' &&
      isTestRunContinue &&
      (isPlanToExecuteTest || !existing.test_verdict);

    // Start a continuous runtime session across continue prep (remote handoff fetch / diff) + CLI turn
    continueSession = beginRunRuntimeSession(existing.id, '正在准备续跑上下文');

    // NEVER overwrite `branch_name` or the run's live `user_notes` draft on continue;
    // defer `synced_user_*` until CLI actually spawns!
    const updated = updateAndBroadcastRun(existing.id, {
      mode: nextMode,
      runner: nextRunner,
      model,
      effort: nextEffort,
      permission_mode: nextPerm,
      actual_model: model || (switchingRunner ? '' : existing.actual_model),
      actual_effort: nextEffort || (switchingRunner ? '' : existing.actual_effort),
      ...(switchingRunner || piSessionMissing || sessionSecretResetNeeded
        ? { session_id: '', session_has_rotated_secrets: 0 }
        : {}),
      ...(isPlanToExecuteTest
        ? {
            test_executed_at: Date.now(),
            // R2-P1-04: Preserve the last confirmed `test_env_updated_at` while staying in the same
            // CLI session (only reset to 0 when starting fresh / never dispatched secrets before) so an
            // aborted Plan->Execute launch never erases rotation provenance for the next retry!
            ...(!hadDispatchedTestSecrets || switchingRunner || piSessionMissing || sessionSecretResetNeeded
              ? { test_env_updated_at: 0 }
              : {}),
            ...(latestTestEnvForContinue
              ? {
                  test_env_name: latestTestEnvForContinue.name,
                  test_env_snapshot: buildTestEnvSnapshot(latestTestEnvForContinue),
                }
              : {}),
          }
        : {}),
      cross_state: '',
      status: 'running',
      error_message: '',
    })!;
    markedRunning = true;

    if (sessionSecretResetNeeded) {
      clearRunSessionSecretPool(existing.id);
      recordAndEmit(existing.id, {
        kind: 'system',
        title: '检测到重启后测试环境凭据状态可能变更，已开启新会话交接以防历史凭据回显',
        content: '工作台将以最新测试环境配置开启新的 CLI 会话并自动继承历史任务上下文。',
      });
    }

    if (branchMismatchWarning) {
      recordAndEmit(existing.id, {
        kind: 'system',
        title: '分支偏差提醒（只读模式）',
        content: branchMismatchWarning,
      });
    }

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

    // Snapshot the history before appending the current follow-up.
    const previousUserInstructions = needsHandoff ? getHandoffInstructions(existing.id) : [];
    const turnIndex = countRunUserEvents(existing.id) + 1;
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

    const bubbleRunId = existing.id;
    const bubblePrevMode = existing.mode;
    let userBubbleEmitted = false;
    const emitUserBubbleOnce = () => {
      if (userBubbleEmitted) return;
      userBubbleEmitted = true;
      recordAndEmit(bubbleRunId, {
        kind: 'user',
        title: input.steeredFromAbort
          ? '立即插队追问（已中止上一轮）'
          : input.fromQueue
            ? '排队追问（自动出队执行）'
            : nextMode === 'execute' && bubblePrevMode === 'plan'
              ? '确认方案 → 开始编码执行'
              : '人工追问 / 补充指令',
        content:
          badges.length > 0
            ? `${input.message.trim()}\n\n[${badges.join(' · ')}]`
            : input.message.trim(),
        meta: validComposerImages.length > 0 ? { userImageFiles: validComposerImages } : undefined,
      });
    };
    // Direct (non-queued) followups show the user bubble immediately; queued dispatches
    // defer it until spawn confirmation (or manual abort) so pre-spawn retries never duplicate bubbles.
    if (!input.finishQueueDispatch) {
      emitUserBubbleOnce();
    }

    let turn: Promise<void>;
    const existingRepoForContinue =
      existing.repo_id && existing.repo_id !== SCRATCH_REPO_ID
        ? getRepoById(existing.repo_id)
        : undefined;
    const writableGitForContinue = getWritableGitRunWorkspaces(existing);
    const isNonGitContinue =
      isNonGitRun(existing, existingRepoForContinue) && writableGitForContinue.length === 0;
    const effectiveFollowupWorkspaceMode: WorkspaceMode = writableGitForContinue.some(
      (w) => w.workspace_mode === 'direct'
    )
      ? 'direct'
      : existing.workspace_mode;
    const isTestcaseContinue = isTestcaseWorkitemId(existing.workitem_id);
    if (needsHandoff) {
      const capturedExisting = existing;
      const capturedPending = pending;
      turn = (async () => {
        try {
          const writableGitWorkspaces = getWritableGitRunWorkspaces(capturedExisting);
          const [workitem, diffsByWs] = await raceWithAbort(
            Promise.all([
              capturedExisting.workitem_id.startsWith('local-') ||
              capturedExisting.workitem_id.startsWith('mock-')
                ? getWorkitemDetail(capturedExisting.workitem_id).catch(() => null)
                : fetchLatestYunxiaoWorkitemQuiet(capturedExisting.workitem_id),
              writableGitWorkspaces.length > 0
                ? Promise.all(
                    writableGitWorkspaces.map(async (ws) => {
                      const wtPath = getEffectiveWorkspacePath(ws);
                      const d = wtPath
                        ? await getWorktreeDiff(wtPath, ws.base_branch || 'develop').catch(() => null)
                        : null;
                      return { ws, diff: d };
                    })
                  )
                : isNonGitContinue
                  ? Promise.resolve([])
                  : getWorktreeDiff(capturedExisting.worktree_path, capturedExisting.base_branch)
                      .then((d) => [{ ws: null as RunWorkspaceRecord | null, diff: d }])
                      .catch(() => []),
            ]),
            capturedPending.signal,
            [null, []] as [YunxiaoWorkitemDetail | null, Array<{ ws: RunWorkspaceRecord | null; diff: Awaited<ReturnType<typeof getWorktreeDiff>> | null }>]
          );
          if (capturedPending.isAborted()) {
            finalizePendingAbort(capturedExisting.id, capturedPending, '跨引擎交接期间已中止');
            return;
          }
          const repo = getRepoById(capturedExisting.repo_id) || null;
          const handoffTestEnv = capturedExisting.test_env_id
            ? getTestEnvProfileById(capturedExisting.test_env_id) || null
            : null;
          const handoffYunxiaoImgRes = workitem
            ? await raceWithAbort(
                saveWorkitemImagesWithTracking(workitem, capturedExisting.id, {
                  prefix: `yx-handoff-t${turnIndex}`,
                  maxCount: 8,
                }),
                capturedPending.signal,
                { paths: [], downloadedFileIds: [], skippedOverflowIds: [] }
              )
            : { paths: [], downloadedFileIds: [], skippedOverflowIds: [] };
          if (capturedPending.isAborted()) {
            finalizePendingAbort(capturedExisting.id, capturedPending, '跨引擎交接期间已中止');
            return;
          }
          const ctxImgCopy = copyUserImagesWithTracking(
            delta.allImageFilenames,
            capturedExisting.id,
            `handoff-img-t${turnIndex}`
          );
          const ctxAttCopy = copyUserAttachmentsWithTracking(
            delta.allAttachmentFilenames,
            capturedExisting.id,
            `handoff-doc-t${turnIndex}`
          );
          const ctxImagePaths = ctxImgCopy.paths;
          const ctxAttachments = ctxAttCopy.attachments;
          const allImagePaths = [
            ...handoffYunxiaoImgRes.paths,
            ...ctxImagePaths,
            ...composerImagePaths,
          ];
          const allAttachments = [...ctxAttachments, ...composerAttachments];
          // Any fresh session (`needsHandoff`: engine switch OR retry with no existing session_id)
          // only records files actually delivered to THIS new session (never merging stale sets).
          const nextSyncedImages = [...ctxImgCopy.copiedFilenames];
          const nextSyncedAttachments = [...ctxAttCopy.copiedFilenames];
          const multiDiffMode = diffsByWs.length > 1;
          const changedLines: string[] = [];
          let totalChangedFiles = 0;
          for (const item of diffsByWs) {
            if (!item.diff || item.diff.files.length === 0) continue;
            totalChangedFiles += item.diff.files.length;
            const prefix = multiDiffMode && item.ws ? `[${item.ws.repo_name}] ` : '';
            for (const f of item.diff.files) {
              if (changedLines.length >= 60) break;
              changedLines.push(
                `- ${prefix}[${f.status}] \`${f.path}\` (+${f.additions}/-${f.deletions})`
              );
            }
          }
          const changedFilesSummary = changedLines.join('\n');
          const handoffNonImageAtts = (workitem?.attachments || []).filter((att) => {
            const ext = (att.suffix || att.name.split('.').pop() || '').replace(/^\./, '').toLowerCase();
            return !['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext);
          });

          const handoffParts = [
            workitem?.descriptionMarkdown ? '最新原单需求描述' : '',
            workitem && workitem.comments.length > 0 ? `${workitem.comments.length} 条云效评论` : '',
            handoffYunxiaoImgRes.paths.length > 0 ? `${handoffYunxiaoImgRes.paths.length} 张原单截图` : '',
            delta.latestNotes.trim() ? `最新人工补充要求 (${delta.latestNotes.trim().length} 字)` : '',
            ctxAttachments.length > 0 ? `${ctxAttachments.length} 份需求附件` : '',
            ctxImagePaths.length > 0 ? `${ctxImagePaths.length} 张补充截图` : '',
            previousUserInstructions.length > 0 ? `${previousUserInstructions.length} 条历史追问` : '',
            capturedExisting.summary.trim() ? '上一轮进展摘要' : '',
            totalChangedFiles > 0 ? `${totalChangedFiles} 个已改动文件清单` : '',
          ].filter(Boolean);

          recordAndEmit(capturedExisting.id, {
            kind: 'system',
            title: switchingRunner
              ? `跨引擎上下文自动交接（${prevRunnerLabel} → ${nextRunnerLabel}）`
              : '已自动补全任务上下文（新会话接力）',
            content:
              handoffParts.length > 0
                ? `已向新会话注入：${handoffParts.join(' · ')}`
                : '已注入任务标题与当前分支状态。',
          });

          const fullPrevSummary = (capturedExisting.summary || '').trim();
          let previousSummaryFilePath: string | undefined;
          if (fullPrevSummary.length > 12_000) {
            try {
              const handoffDir = ensureVerifiedRunAssetsSubdir(capturedExisting.id);
              previousSummaryFilePath = writeVerifiedRunAssetFile(
                handoffDir,
                `handoff-prev-reply-t${turnIndex}.md`,
                fullPrevSummary,
                { mode: 'replace' }
              );
            } catch (err) {
              const status = (err as { status?: number })?.status;
              if (status === 403 || status === 409) throw err;
              // non-fatal: inline truncation notice still applies
            }
          }

          const handoffWorkspaces = buildPromptWorkspacesForRun(capturedExisting);
          const handoffExecRoots = resolveRunExecutionRoots(capturedExisting);
          const handoffScreenshotsDir =
            nextMode === 'execute' && nextPerm !== 'readonly'
              ? ensureRunScreenshotsDir(capturedExisting.id)
              : undefined;
          const prompt = buildFollowupPrompt(input.message, nextMode, allAttachments, {
            workspaceMode: effectiveFollowupWorkspaceMode,
            isNonGit: isNonGitContinue,
            isTestcase: isTestcaseContinue,
            isScratchSandbox: isScratchContinue,
            screenshotsDir: handoffScreenshotsDir,
            steeredFromAbort: input.steeredFromAbort,
            handoff: {
              isEngineSwitch: switchingRunner,
              workitemSerial: capturedExisting.workitem_serial,
              workitemSubject: workitem?.subject?.trim() || capturedExisting.workitem_subject,
              workitemType: capturedExisting.workitem_type,
              workitemDescription: workitem?.descriptionMarkdown || '',
              workitemComments: workitem?.comments?.map((c) => ({
                authorName: c.authorName,
                createdAt: c.createdAt,
                content: c.content,
              })),
              workitemNonImageAttachments: handoffNonImageAtts.map((a) => ({
                name: a.name,
                size: a.size,
              })),
              workspaces: handoffWorkspaces,
              repoExtraRules: repo?.extra_rules || '',
              testEnv: handoffTestEnv,
              latestUserNotes: delta.latestNotes,
              previousRunner: prevRunnerLabel,
              previousUserInstructions,
              previousSummary: fullPrevSummary,
              previousSummaryFilePath,
              changedFilesSummary,
              imageCount: allImagePaths.length,
            },
          });

          const handoffTurnSecrets =
            nextMode === 'execute' && handoffTestEnv ? collectTestEnvSecrets(handoffTestEnv) : [];
          if (handoffTurnSecrets.length > 0) {
            recordRunSessionSecrets(capturedExisting.id, nextRunner, handoffTurnSecrets, {
              reset: true,
            });
          } else {
            clearRunSessionSecretPool(capturedExisting.id);
          }

          await executeTurn({
            runId: capturedExisting.id,
            turnIndex,
            runner: nextRunner,
            model,
            effort: nextEffort,
            permissionMode: nextPerm,
            provider,
            mode: nextMode,
            allowAutoVerdict: allowAutoVerdictContinue,
            worktreePath: handoffExecRoots.cwd || capturedExisting.worktree_path,
            writableRoots: handoffExecRoots.writableRoots,
            referenceRoots: handoffExecRoots.referenceRoots,
            protectedWorkspaceRoots: handoffExecRoots.allWorkspacePaths,
            expectedBranch: capturedExisting.branch_name,
            prompt,
            imagePaths: allImagePaths,
            attachmentPaths: allAttachments.map((a) => a.localPath),
            redactSecrets: handoffTurnSecrets,
            resumeSessionId: undefined,
            expectedPending: capturedPending,
            onLaunched: () => {
              emitUserBubbleOnce();
              input.finishQueueDispatch?.('delivered');
              const yunxiaoPatch: Partial<RunRecord> = {};
              if (workitem && !workitem.id.startsWith('mock-')) {
                const prevYunxiaoState = parseSyncedYunxiaoState(capturedExisting.synced_yunxiao_state);
                // R2-P2-01: `prompt.ts` handoff injects `workitemComments.slice(-10)`. When >10 comments
                // exist, only stamp the actually injected comments so omitted comments remain eligible
                // for delta sync on the next follow-up turn!
                const allHandoffComments = workitem.comments || [];
                const injectedHandoffComments = allHandoffComments.slice(-10);
                const handoffOnlySyncIds =
                  allHandoffComments.length > injectedHandoffComments.length
                    ? new Set(injectedHandoffComments.map((c) => c.id).filter(Boolean))
                    : undefined;
                yunxiaoPatch.synced_yunxiao_state = JSON.stringify(
                  buildYunxiaoStateSnapshot(
                    workitem,
                    [
                      ...handoffYunxiaoImgRes.downloadedFileIds,
                      ...handoffYunxiaoImgRes.skippedOverflowIds,
                    ],
                    prevYunxiaoState,
                    { ...(handoffOnlySyncIds ? { onlySyncCommentIds: handoffOnlySyncIds } : {}) }
                  )
                );
                if (workitem.subject?.trim() && workitem.subject.trim() !== capturedExisting.workitem_subject) {
                  yunxiaoPatch.workitem_subject = workitem.subject.trim();
                }
              }
              updateAndBroadcastRun(capturedExisting.id, {
                ...yunxiaoPatch,
                session_has_rotated_secrets: 0,
                ...(nextMode === 'execute' && handoffTestEnv
                  ? {
                      test_env_name: handoffTestEnv.name,
                      test_env_snapshot: buildTestEnvSnapshot(handoffTestEnv),
                      test_env_updated_at: handoffTestEnv.updated_at,
                    }
                  : {}),
                synced_user_notes: delta.latestNotes,
                synced_user_images: JSON.stringify(nextSyncedImages),
                synced_user_attachments: JSON.stringify(nextSyncedAttachments),
              });
            },
          });
        } catch (err: unknown) {
          if (capturedPending.isAborted()) {
            finalizePendingAbort(capturedExisting.id, capturedPending, '用户中止');
            return;
          }
          capturedPending.finish({ exitCode: 1, summary: '' });
          const msg = err instanceof Error ? err.message : String(err);
          recordAndEmit(capturedExisting.id, { kind: 'error', title: '跨引擎交接启动失败', content: msg });
          updateAndBroadcastRun(capturedExisting.id, { status: 'failed', error_message: msg });
        }
      })();
    } else {
      const capturedExisting = existing;
      const capturedPending = pending;
      turn = (async () => {
        try {
          const latestWorkitem = await raceWithAbort(
            fetchLatestYunxiaoWorkitemQuiet(capturedExisting.workitem_id),
            capturedPending.signal,
            null
          );
          if (capturedPending.isAborted()) {
            finalizePendingAbort(capturedExisting.id, capturedPending, '用户中止');
            return;
          }

          const yxDelta = latestWorkitem
            ? computeYunxiaoWorkitemDelta(capturedExisting, latestWorkitem)
            : null;
          let yxDownloadedImgPaths: string[] = [];
          let yxHandledFileIds: string[] = [];
          if (latestWorkitem && yxDelta && yxDelta.newImageRefs.length > 0) {
            const dlRes = await raceWithAbort(
              saveWorkitemImageRefsForRun(
                latestWorkitem.id,
                yxDelta.newImageRefs,
                capturedExisting.id,
                { prefix: `yx-t${turnIndex}`, maxCount: 8 }
              ),
              capturedPending.signal,
              { paths: [], downloadedFileIds: [], skippedOverflowIds: [] }
            );
            yxDownloadedImgPaths = dlRes.paths;
            yxHandledFileIds = [...dlRes.downloadedFileIds, ...dlRes.skippedOverflowIds];
            if (capturedPending.isAborted()) {
              finalizePendingAbort(capturedExisting.id, capturedPending, '用户中止');
              return;
            }
          }

          const hasYunxiaoPromptDelta = Boolean(
            yxDelta &&
              (yxDelta.subjectChanged ||
                yxDelta.descriptionChanged ||
                yxDelta.newOrUpdatedComments.length > 0 ||
                yxDelta.newNonImageAttachments.length > 0 ||
                yxDownloadedImgPaths.length > 0)
          );
          const injectedYunxiaoComments =
            yxDelta && yxDelta.newOrUpdatedComments.length > 0
              ? yxDelta.newOrUpdatedComments.slice(-10)
              : [];
          const omittedYunxiaoCommentsCount =
            yxDelta && yxDelta.newOrUpdatedComments.length > injectedYunxiaoComments.length
              ? yxDelta.newOrUpdatedComments.length - injectedYunxiaoComments.length
              : 0;
          if (hasYunxiaoPromptDelta && yxDelta) {
            const yxParts: string[] = [];
            if (yxDelta.subjectChanged) yxParts.push('原单标题已更新');
            if (yxDelta.descriptionChanged) {
              yxParts.push(
                yxDelta.latestDescriptionMarkdown
                  ? `原单描述已更新（${yxDelta.latestDescriptionMarkdown.length} 字）`
                  : '原单描述已清空'
              );
            }
            if (yxDelta.newOrUpdatedComments.length > 0) {
              yxParts.push(
                omittedYunxiaoCommentsCount > 0
                  ? `新增/更新 ${yxDelta.newOrUpdatedComments.length} 条云效评论（本轮先同步最新 ${injectedYunxiaoComments.length} 条，其余 ${omittedYunxiaoCommentsCount} 条留待下轮补齐）`
                  : `新增/更新 ${yxDelta.newOrUpdatedComments.length} 条云效评论`
              );
            }
            if (yxDownloadedImgPaths.length > 0) {
              yxParts.push(`新增 ${yxDownloadedImgPaths.length} 张原单截图`);
            }
            if (yxDelta.newNonImageAttachments.length > 0) {
              yxParts.push(
                `新增 ${yxDelta.newNonImageAttachments.length} 个原单附件（${yxDelta.newNonImageAttachments.map((a) => a.name).join('、')}）`
              );
            }
            recordAndEmit(capturedExisting.id, {
              kind: 'system',
              title: '已自动同步云效原单最新变更给 AI',
              content: yxParts.join(' · '),
            });
          }

          const deltaImgCopy = copyUserImagesWithTracking(
            delta.newImageFilenames,
            capturedExisting.id,
            `ctx-img-t${turnIndex}`
          );
          const deltaAttCopy = copyUserAttachmentsWithTracking(
            delta.newAttachmentFilenames,
            capturedExisting.id,
            `ctx-doc-t${turnIndex}`
          );
          const deltaImagePaths = deltaImgCopy.paths;
          const deltaAttachments = deltaAttCopy.attachments;
          const nextSyncedImages = Array.from(
            new Set([...prevSyncedImages, ...deltaImgCopy.copiedFilenames])
          );
          const nextSyncedAttachments = Array.from(
            new Set([...prevSyncedAttachments, ...deltaAttCopy.copiedFilenames])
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
            recordAndEmit(capturedExisting.id, {
              kind: 'system',
              title: '已自动同步「需求与补充」最新变更给 AI',
              content: syncParts.join(' · '),
            });
          }

          const allImagePaths = [...yxDownloadedImgPaths, ...deltaImagePaths, ...composerImagePaths];
          const allAttachments = [...deltaAttachments, ...composerAttachments];
          const resumeScreenshotsDir =
            nextMode === 'execute' && nextPerm !== 'readonly'
              ? ensureRunScreenshotsDir(capturedExisting.id)
              : undefined;
          const prompt = buildFollowupPrompt(input.message, nextMode, allAttachments, {
            workspaceMode: effectiveFollowupWorkspaceMode,
            isNonGit: isNonGitContinue,
            isTestcase: isTestcaseContinue,
            isScratchSandbox: isScratchContinue,
            screenshotsDir: resumeScreenshotsDir,
            updatedUserNotes: delta.notesChanged ? delta.latestNotes : undefined,
            updatedTestEnv: testEnvUpdatedForContinue ? latestTestEnvForContinue : null,
            newUserImagesCount: deltaImagePaths.length,
            steeredFromAbort: input.steeredFromAbort,
            yunxiaoDelta:
              hasYunxiaoPromptDelta && yxDelta
                ? {
                    subjectChanged: yxDelta.subjectChanged,
                    latestSubject: yxDelta.latestSubject,
                    descriptionChanged: yxDelta.descriptionChanged,
                    latestDescriptionMarkdown: yxDelta.latestDescriptionMarkdown,
                    newComments: yxDelta.newOrUpdatedComments.map((c) => ({
                      authorName: c.authorName,
                      createdAt: c.createdAt,
                      content: c.content,
                    })),
                    newNonImageAttachments: yxDelta.newNonImageAttachments.map((a) => ({
                      name: a.name,
                      size: a.size,
                    })),
                    newImagesCount: yxDownloadedImgPaths.length,
                  }
                : null,
          });

          const resumeExecRoots = resolveRunExecutionRoots(capturedExisting);
          // Pi P1-01: Merge historical session-dispatched secrets + current testEnv secrets so
          // rotated credentials remain redacted across resumed turns (even if switching to plan mode!).
          const currentResumeSecrets =
            latestTestEnvForContinue && (nextMode === 'execute' || hadDispatchedTestSecrets)
              ? collectTestEnvSecrets(latestTestEnvForContinue)
              : [];
          const priorPoolSecrets = existingInMemorySecretPool
            ? Array.from(existingInMemorySecretPool)
            : [];
          const mergedResumeSecrets = Array.from(
            new Set([...priorPoolSecrets, ...currentResumeSecrets])
          );
          const rotatedInThisSession = Boolean(
            hadDispatchedTestSecrets &&
              testEnvUpdatedForContinue &&
              ((capturedExisting.test_env_updated_at || 0) === 0 ||
                (latestTestEnvForContinue?.updated_at || 0) !==
                  (capturedExisting.test_env_updated_at || 0))
          );
          if (mergedResumeSecrets.length > 0) {
            recordRunSessionSecrets(capturedExisting.id, nextRunner, mergedResumeSecrets, {
              sessionId: capturedExisting.session_id || undefined,
            });
          }

          await executeTurn({
            runId: capturedExisting.id,
            turnIndex,
            runner: nextRunner,
            model,
            effort: nextEffort,
            permissionMode: nextPerm,
            provider,
            mode: nextMode,
            allowAutoVerdict: allowAutoVerdictContinue,
            worktreePath: resumeExecRoots.cwd || capturedExisting.worktree_path,
            writableRoots: resumeExecRoots.writableRoots,
            referenceRoots: resumeExecRoots.referenceRoots,
            protectedWorkspaceRoots: resumeExecRoots.allWorkspacePaths,
            expectedBranch: capturedExisting.branch_name,
            prompt,
            imagePaths: allImagePaths,
            attachmentPaths: allAttachments.map((a) => a.localPath),
            redactSecrets: mergedResumeSecrets,
            resumeSessionId: capturedExisting.session_id || undefined,
            expectedPending: capturedPending,
            onLaunched: () => {
              emitUserBubbleOnce();
              input.finishQueueDispatch?.('delivered');
              const yunxiaoPatch: Partial<RunRecord> = {};
              if (latestWorkitem && yxDelta && !latestWorkitem.id.startsWith('mock-')) {
                const prevYunxiaoState = parseSyncedYunxiaoState(capturedExisting.synced_yunxiao_state);
                const mergedSyncedImgIds = Array.from(
                  new Set([...yxDelta.syncedImageFileIdsBefore, ...yxHandledFileIds])
                );
                // Pi P2-02: When >10 new comments exist (`prompt.ts` injects `.slice(-10)`),
                // ONLY mark the actually injected comment IDs as synced so older omitted comments
                // remain eligible for sync on the next follow-up turn instead of being dropped forever.
                const onlySyncCommentIds =
                  omittedYunxiaoCommentsCount > 0
                    ? new Set(injectedYunxiaoComments.map((c) => c.id).filter(Boolean))
                    : undefined;
                yunxiaoPatch.synced_yunxiao_state = JSON.stringify(
                  buildYunxiaoStateSnapshot(latestWorkitem, mergedSyncedImgIds, prevYunxiaoState, {
                    ...(onlySyncCommentIds ? { onlySyncCommentIds } : {}),
                  })
                );
                if (yxDelta.subjectChanged && yxDelta.latestSubject) {
                  yunxiaoPatch.workitem_subject = yxDelta.latestSubject;
                }
              }
              updateAndBroadcastRun(capturedExisting.id, {
                ...yunxiaoPatch,
                ...(rotatedInThisSession ? { session_has_rotated_secrets: 1 } : {}),
                ...(testEnvUpdatedForContinue && latestTestEnvForContinue
                  ? {
                      test_env_name: latestTestEnvForContinue.name,
                      test_env_snapshot: buildTestEnvSnapshot(latestTestEnvForContinue),
                      test_env_updated_at: latestTestEnvForContinue.updated_at,
                    }
                  : {}),
                synced_user_notes: delta.latestNotes,
                synced_user_images: JSON.stringify(nextSyncedImages),
                synced_user_attachments: JSON.stringify(nextSyncedAttachments),
              });
            },
          });
        } catch (err: unknown) {
          if (capturedPending.isAborted()) {
            finalizePendingAbort(capturedExisting.id, capturedPending, '用户中止');
            return;
          }
          capturedPending.finish({ exitCode: 1, summary: '' });
          const msg = err instanceof Error ? err.message : String(err);
          recordAndEmit(capturedExisting.id, { kind: 'error', title: '续跑启动失败', content: msg });
          updateAndBroadcastRun(capturedExisting.id, { status: 'failed', error_message: msg });
        }
      })();
    }

    const capturedContinueSessionToken = continueSession.sessionToken;
    const capturedContinueRunId = existing.id;
    continueSessionTransferred = true;
    const trackedTurn = turn.finally(() => {
      endRunRuntimeSession(capturedContinueRunId, capturedContinueSessionToken);
    });

    // A turn can abort or fail asynchronously before its launch callback runs.
    // ONLY an explicit manual cancellation (`abortReason === 'manual'`) discards the queued item
    // (emitting its user bubble once). Steer preemptions (including wait timeouts), graceful
    // shutdowns, and pre-spawn launch failures MUST return `'retry'` so queued work is never lost.
    if (input.finishQueueDispatch) {
      const capturedPending = pending;
      void trackedTurn.finally(() => {
        const manuallyAborted =
          capturedPending.isAborted() && capturedPending.getAbortReason() === 'manual';
        if (manuallyAborted) {
          emitUserBubbleOnce();
        }
        input.finishQueueDispatch?.(manuallyAborted ? 'delivered' : 'retry');
      });
    } else {
      void trackedTurn;
    }
    return updated;
  } catch (err) {
    if (continueSession && !continueSessionTransferred && existing) {
      endRunRuntimeSession(existing.id, continueSession.sessionToken);
    }
    pending?.finish({ exitCode: 1, summary: '' });
    if (markedRunning && existing) {
      const msg = err instanceof Error ? err.message : String(err);
      recordAndEmit(existing.id, { kind: 'error', title: '续跑准备失败', content: msg });
      updateAndBroadcastRun(existing.id, { status: 'failed', error_message: msg });
    }
    throw err;
  } finally {
    releaseControl();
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
  allowAutoVerdict?: boolean;
  worktreePath: string;
  writableRoots?: string[];
  referenceRoots?: string[];
  protectedWorkspaceRoots?: string[];
  expectedBranch?: string;
  prompt: string;
  imagePaths: string[];
  attachmentPaths?: string[];
  redactSecrets?: string[];
  resumeSessionId?: string;
  expectedPending?: PendingRunGuard;
  onLaunched?: () => void;
}): Promise<void> {
  if (opts.expectedPending?.isAborted()) {
    finalizePendingAbort(opts.runId, opts.expectedPending, '用户中止');
    return;
  }
  await raceWithAbortSignal(
    ensureRunnerModelsCatalog(opts.runner).catch(() => undefined),
    opts.expectedPending?.signal
  );
  if (opts.expectedPending?.isAborted()) {
    finalizePendingAbort(opts.runId, opts.expectedPending, '用户中止');
    return;
  }
  const requireWritable = opts.mode === 'execute' && opts.permissionMode !== 'readonly';
  let releaseWriteLock: (() => void) | null = null;
  const finishEarlyFailure = (err: unknown, errorTitle: string) => {
    releaseWriteLock?.();
    releaseWriteLock = null;
    if (opts.expectedPending?.isAborted()) {
      finalizePendingAbort(opts.runId, opts.expectedPending, '用户中止');
      return;
    }
    opts.expectedPending?.finish({ exitCode: 1, summary: '' });
    const msg = err instanceof Error ? err.message : String(err);
    recordAndEmit(opts.runId, { kind: 'error', title: errorTitle, content: msg });
    updateAndBroadcastRun(opts.runId, { status: 'failed', error_message: msg });
  };
  const runRecForGuard = getRunById(opts.runId);
  const writableWorkspaces = runRecForGuard ? getWritableRunWorkspaces(runRecForGuard) : [];
  if (runRecForGuard) {
    try {
      validateExecutionRootIsolation(runRecForGuard, {
        mode: opts.mode,
        permissionMode: opts.permissionMode,
      });
    } catch (err: unknown) {
      finishEarlyFailure(err, '工作区只读隔离校验未通过');
      return;
    }
  }
  if (requireWritable) {
    try {
      const lockPaths =
        writableWorkspaces.length > 0
          ? writableWorkspaces.map((w) => getEffectiveWorkspacePath(w)).filter(Boolean)
          : [opts.worktreePath].filter(Boolean);
      releaseWriteLock = acquireWorkspaceWriteLocks(lockPaths, 'AI 编码执行', opts.runId);
    } catch (err: unknown) {
      finishEarlyFailure(err, '工作区写锁冲突');
      return;
    }
  }
  // Section 5.4: Wrap ALL post-lock preparation AND runner execution in a single outer try/finally
  // so no unexpected error between lock acquisition and CLI exit can EVER leak a workspace write lock!
  let activeHandle: ReturnType<typeof launchRunnerProcess> | null = null;
  try {
    if (requireWritable && writableWorkspaces.length > 0) {
      for (const ws of writableWorkspaces) {
        const wsPath = getEffectiveWorkspacePath(ws);
        if (!wsPath || !fs.existsSync(wsPath)) {
          finishEarlyFailure(
            new Error(`工作区「${ws.repo_name || ws.id}」目录不存在或已被清理，请重建 Worktree`),
            '工作目录不可用'
          );
          return;
        }
        const wsRepo = ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID ? getRepoById(ws.repo_id) : undefined;
        if (isWorkspaceGit(ws)) {
          if (
            isRepoCommonMergeActive(wsPath) ||
            (wsRepo?.local_path && isRepoCommonMergeActive(wsRepo.local_path)) ||
            isRepoMergeActive(wsPath, opts.runId)
          ) {
            finishEarlyFailure(
              new Error(
                `仓库「${ws.repo_name || ws.id}」当前正在执行本地分支合并，请等待合并完成后再启动编码 CLI`
              ),
              '仓库合并中'
            );
            return;
          }
          try {
            await assertWorktreeBranchMatch(wsPath, ws.branch_name || '', {
              requireWritable: true,
              actionLabel: '启动编码 CLI',
              branchRules: wsRepo,
              expectedRepoIdentity: ws.repo_common_dir || undefined,
            });
          } catch (err: unknown) {
            finishEarlyFailure(err, `分支一致性校验未通过（${ws.repo_name || ws.id}）`);
            return;
          }
        } else if (!isWorkspaceGit(ws) && ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID) {
          try {
            const liveInsp = await inspectGitRepo(wsPath);
            if (!liveInsp.valid || liveInsp.isGitRepo) {
              throw new Error(
                liveInsp.isGitRepo
                  ? `安全护栏拦截：目录 "${ws.repo_name || wsPath}" 已变为 Git 仓库，已阻止可写 CLI 启动，请先在「设置 → 本地项目」重新检测。`
                  : `安全护栏拦截：工作目录 "${ws.repo_name || wsPath}" Git 状态异常（${liveInsp.error || '无法探测'}），已阻止可写 CLI 启动。`
              );
            }
          } catch (err: unknown) {
            finishEarlyFailure(err, '目录安全校验未通过');
            return;
          }
        }
      }
    } else if (requireWritable && opts.expectedBranch) {
      try {
        await assertWorktreeBranchMatch(opts.worktreePath, opts.expectedBranch, {
          requireWritable: true,
          actionLabel: '启动编码 CLI',
          branchRules: runRecForGuard ? getRepoById(runRecForGuard.repo_id) : undefined,
          expectedRepoIdentity: runRecForGuard?.repo_common_dir || undefined,
        });
      } catch (err: unknown) {
        finishEarlyFailure(err, '分支一致性校验未通过');
        return;
      }
    } else if (requireWritable) {
      try {
        if (runRecForGuard && runRecForGuard.repo_id && runRecForGuard.repo_id !== SCRATCH_REPO_ID) {
          const liveInsp = await inspectGitRepo(opts.worktreePath);
          if (!liveInsp.valid || liveInsp.isGitRepo) {
            throw new Error(
              liveInsp.isGitRepo
                ? '安全护栏拦截：目录已变为 Git 仓库，已阻止可写 CLI 启动，请先在「设置 → 本地项目」重新检测。'
                : `安全护栏拦截：工作目录 Git 状态异常（${liveInsp.error || '无法探测'}），已阻止可写 CLI 启动。`
            );
          }
        }
      } catch (err: unknown) {
        finishEarlyFailure(err, '目录安全校验未通过');
        return;
      }
    }
    // Re-check abort flag right AFTER final async precheck so mid-check abort never spawns CLI
    if (opts.expectedPending?.isAborted()) {
      finalizePendingAbort(opts.runId, opts.expectedPending, '用户中止');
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

    const refSnapshots: ReferenceRootSnapshot[] =
      requireWritable && opts.referenceRoots && opts.referenceRoots.length > 0
        ? await snapshotReferenceRoots(opts.referenceRoots)
        : [];
    let cliWritableRoots = opts.writableRoots;
    if (requireWritable) {
      let screenshotsDir = '';
      try {
        screenshotsDir = ensureRunScreenshotsDir(opts.runId);
        cliWritableRoots = deriveCliWritableRootsWithScreenshots({
          cwd: opts.worktreePath,
          writableRoots: opts.writableRoots,
          referenceRoots: opts.referenceRoots,
          screenshotsDir,
        });
      } catch (err: unknown) {
        finishEarlyFailure(err, '准备会话截图目录失败');
        return;
      }
    }
    // NEW-P1-01: Final zero-await abort check IMMEDIATELY before spawning OS CLI process
    if (opts.expectedPending?.isAborted()) {
      finalizePendingAbort(opts.runId, opts.expectedPending, '用户中止');
      return;
    }

    let handle: ReturnType<typeof launchRunnerProcess>;
    try {
      handle = launchRunnerProcess(opts.runner, {
        runId: opts.runId,
        turnIndex: opts.turnIndex,
        worktreePath: opts.worktreePath,
        writableRoots: cliWritableRoots,
        referenceRoots: opts.referenceRoots,
        protectedWorkspaceRoots: opts.protectedWorkspaceRoots,
        mode: opts.mode,
        prompt: opts.prompt,
        imagePaths: opts.imagePaths,
        attachmentPaths: opts.attachmentPaths,
        model: effectiveTurnModel || undefined,
        effort: resolvedEffort || undefined,
        permissionMode: opts.permissionMode,
        provider: opts.provider || undefined,
        resumeSessionId: opts.resumeSessionId,
        redactSecrets: opts.redactSecrets,
        extraEnv: buildExtraEnv(opts.runner),
        onSpawned: () => {
          // Fires ONLY AFTER OS child process actually spawns without ENOENT/EACCES
          try {
            opts.onLaunched?.();
          } catch {
            // non-fatal
          }
        },
        onSessionId: (sid) => {
          bindRunSessionSecretPoolSessionId(opts.runId, opts.runner, sid);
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
          broadcastStreamDelta(opts.runId, chunk);
        },
      });
    } catch (err: unknown) {
      finishEarlyFailure(err, '启动 CLI 失败');
      return;
    }

    activeHandle = handle;
    activeHandles.set(opts.runId, handle);
    opts.expectedPending?.finish();

    const result = await handle.done;
    const wasSteeredAbort = steeredAbortHandles.has(handle);
    if (activeHandles.get(opts.runId) === handle) {
      activeHandles.delete(opts.runId);
    }
    // P0-01 C & P1-07: Always run post-write readonly verification AND delivery invalidation
    // BEFORE `if (wasSteeredAbort) return;` so steered turns can never hide readonly mutations or new commits!
    let readonlyViolationMsg = '';
    if (refSnapshots.length > 0) {
      try {
        const refItems = await verifyReferenceRootsUnchanged(refSnapshots);
        const violations = refItems.filter((x) => x.severity === 'violation');
        const incomplete = refItems.filter((x) => x.severity === 'incomplete');
        if (violations.length > 0) {
          const detailText = violations.map((v) => `- ${v.dirPath}: ${v.detail}`).join('\n');
          readonlyViolationMsg = `检测到只读参考目录在执行期间发生变更，已暂停自动续跑，请先核查受影响的参考目录后再决定是否继续：\n${detailText}`;
          recordAndEmit(opts.runId, {
            kind: 'error',
            title: '安全拦截：检测到只读参考目录在执行期间发生变更',
            content: detailText,
            meta: { readonlyViolation: true },
          });
        }
        if (incomplete.length > 0) {
          recordAndEmit(opts.runId, {
            kind: 'system',
            title: '只读参考目录核验范围说明',
            content: incomplete.map((v) => `- ${v.dirPath}: ${v.detail}`).join('\n'),
            meta: { readonlyIncomplete: true },
          });
        }
      } catch (verifyErr) {
        console.warn(
          '[codeup-auto] Readonly reference verification failed:',
          verifyErr instanceof Error ? verifyErr.message : String(verifyErr)
        );
      }
    }
    if (requireWritable) {
      const latestRunForDelivery = getRunById(opts.runId);
      if (latestRunForDelivery) {
        await invalidateModifiedWorkspaceDeliveries(latestRunForDelivery).catch(() => {});
      }
    }
    if (wasSteeredAbort) {
      if (readonlyViolationMsg) {
        steeredReadonlyViolations.set(handle, readonlyViolationMsg);
        updateAndBroadcastRun(opts.runId, {
          status: 'failed',
          error_message: readonlyViolationMsg,
        });
      }
      return;
    }
    if (result.exitCode === 130) {
      recordAndEmit(opts.runId, { kind: 'done', title: '已中止', content: result.error || '用户中止' });
      updateAndBroadcastRun(opts.runId, { status: 'aborted', error_message: result.error || '' });
    } else if (readonlyViolationMsg) {
      // P1-03: Halt automatic continuation (do NOT transition to waiting_review or drain queued follow-ups) on confirmed readonly violation
      const turnSummary = (result.summary || '').trim();
      const doneRun = getRunById(opts.runId);
      updateAndBroadcastRun(opts.runId, {
        status: 'failed',
        ...(turnSummary ? { summary: turnSummary } : doneRun?.summary ? { summary: doneRun.summary } : {}),
        error_message: readonlyViolationMsg,
      });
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
      const doneRun = getRunById(opts.runId);
      const doneRepo = doneRun?.repo_id ? getRepoById(doneRun.repo_id) : undefined;
      const isDoneTestcase = Boolean(doneRun && isTestcaseWorkitemId(doneRun.workitem_id));
      const isDoneScratch = Boolean(doneRun && doneRun.repo_id === SCRATCH_REPO_ID);
      const isDoneNonGit = Boolean(
        doneRun &&
          isNonGitRun(doneRun, doneRepo) &&
          getWritableGitRunWorkspaces(doneRun).length === 0
      );
      const turnSummary = (result.summary || '').trim();
      const finalSummary = turnSummary || doneRun?.summary || '';
      const canAutoVerdict =
        Boolean(opts.allowAutoVerdict) &&
        opts.mode === 'execute' &&
        !result.outputTruncated &&
        doneRun?.test_verdict_source !== 'manual' &&
        (isDoneTestcase || isDoneScratch || Boolean(doneRun?.test_env_id));
      const extractedVerdict = canAutoVerdict && turnSummary ? extractTestVerdict(turnSummary) : '';
      recordAndEmit(opts.runId, {
        kind: 'done',
        title: opts.mode === 'plan' ? '本轮分析已结束' : '本轮执行已结束',
        content:
          opts.mode === 'plan'
            ? isDoneTestcase
              ? '可继续追问细化测试思路，或确认后切换为「开始 AI 测试」。'
              : isDoneScratch
                ? '可继续追问细化测试方案，或确认后切换为实测执行。'
                : '可继续追问细化方案，或确认后切换为「编码执行」。'
            : isDoneTestcase
              ? '可继续追问补充测试场景，或点击上方截图链接查看实测现场。'
              : isDoneScratch
                ? '可继续追问或查看实测截图，发现问题可直接点击「提云效缺陷」。'
                : isDoneNonGit
                  ? '可继续追问调整，或打开工作目录查看最新产物。'
                  : '可继续追问调整，或前往「审阅与交付」查看代码改动与验证。',
      });
      updateAndBroadcastRun(opts.runId, {
        status: 'waiting_review',
        summary: finalSummary,
        ...(extractedVerdict
          ? { test_verdict: extractedVerdict, test_verdict_source: 'auto' as const }
          : {}),
        error_message: '',
      });
      if (hasQueuedFollowups(opts.runId)) {
        setTimeout(() => void drainNextQueuedFollowup(opts.runId), 80);
      }
    }
  } catch (err: unknown) {
    if (activeHandle) {
      const wasSteeredAbort = steeredAbortHandles.has(activeHandle);
      if (activeHandles.get(opts.runId) === activeHandle) {
        activeHandles.delete(opts.runId);
      }
      if (wasSteeredAbort) return;
    }
    finishEarlyFailure(err, '执行异常');
  } finally {
    releaseWriteLock?.();
    releaseWriteLock = null;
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
  reviewScope?: 'full' | 'uncommitted';
  reviewExecutionMode?: 'verify' | 'static';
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
  // P1-03: Check integrity block BEFORE worktree existence so cleaned-worktree runs still return HTTP 409
  if (getCrossIntegrityBlockState(existing)) {
    throw Object.assign(
      new Error(
        '上次双 AI 互审触发了工作区完整性护栏拦截，已暂停排队与续跑；请先人工核查工作区改动并在页面确认解除拦截后再继续'
      ),
      { status: 409 }
    );
  }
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
  // Synchronously acquire per-run control lock BEFORE any await so concurrent Steer / DELETE
  // calls can never pass entry checks simultaneously or abort a newly handed-off turn.
  const releaseControl = acquireRunControlLock(input.runId, '立即插队执行');
  try {
    const existing = getRunById(input.runId);
    if (!existing) throw new Error('执行记录不存在');
    // P1-03: Check active cross-review & integrity block BEFORE worktree existence!
    if (steeringRuns.has(input.runId)) {
      throw Object.assign(new Error('正在切换执行上一条插队指令，请稍候片刻'), { status: 409 });
    }
    if (isCrossReviewActive(input.runId)) {
      throw Object.assign(
        new Error('当前正在进行双 AI 实时交叉验证，请使用互审实时插话框发送指示，暂不支持通用插队接管'),
        { status: 409 }
      );
    }
    if (getCrossIntegrityBlockState(existing)) {
      throw Object.assign(
        new Error(
          '上次双 AI 互审触发了工作区完整性护栏拦截，已禁止通过插队继续写入；请先人工核查工作区改动并在页面确认解除拦截后再继续'
        ),
        { status: 409 }
      );
    }
    if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
      throw new Error('该任务没有可用的工作目录（可能已被清理），请重新启动新任务');
    }

    if (!activeHandles.has(input.runId)) {
      const run = await continueTaskRun({ ...input, holdsControlLock: true });
      return { run, queue: getRunQueue(input.runId) };
    }

    // Validate next-turn preconditions BEFORE aborting current turn!
    // Pass `allowOwnWriteLock: true` so a running writable turn does not reject its own Steer!
    await validateContinuePreconditions(existing, input, { allowOwnWriteLock: true });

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
        handle.abort('steer');
        const steerDeadline = Date.now() + 8_000;
        await waitForExit(handle.done, 8_000);
        const steerLockPaths = getRunWritableLockPaths(existing);
        const hasAnySteerLock = () =>
          steerLockPaths.some((p) => Boolean(getWorkspaceWriteLockOwner(p)));
        while (
          Date.now() < steerDeadline &&
          (activeHandles.has(input.runId) || hasAnySteerLock())
        ) {
          await sleepMs(50);
        }
        // NEVER forcibly drop a still-running CLI handle or launch a second writer into the same worktree
        if (activeHandles.has(input.runId) || hasAnySteerLock()) {
          steeredAbortHandles.delete(handle);
          // Reverse-race closure: if the old handle already exited while `steeredAbortHandles`
          // suppressed its terminal DB update (e.g. a concurrent common-repo merge held the workspace
          // lock until timeout), transition DB out of `running` now.
          recoverAbortedRunStateIfIdle(input.runId, '插队切换等待超时，上一轮已中止');
          throw Object.assign(
            new Error('上一轮 CLI 进程仍在退出中，为避免并发修改同一工作区，请稍候几秒后重试'),
            { status: 409 }
          );
        }
      }

      // P1-03: Re-check latest checkpoint AND normal-turn readonly violation after abort exit
      const steeredViolation = handle ? steeredReadonlyViolations.get(handle) : undefined;
      if (handle && steeredViolation) {
        steeredReadonlyViolations.delete(handle);
        throw Object.assign(new Error(steeredViolation), { status: 409 });
      }
      const postAbortRun = getRunById(input.runId);
      if (postAbortRun && getCrossIntegrityBlockState(postAbortRun)) {
        throw Object.assign(
          new Error(
            '上一轮 Reviewer 实测触发了工作区只读护栏拦截，已阻止自动插队接管；请先人工核查工作区改动'
          ),
          { status: 409 }
        );
      }

      try {
        const run = await continueTaskRun({
          ...input,
          steeredFromAbort: true,
          holdsControlLock: true,
        });
        return { run, queue: getRunQueue(input.runId) };
      } catch (err) {
        // Old handle already exited with steeredAbortHandles suppressing its terminal state;
        // ensure DB never stays stuck in 'running' with no active handle.
        const msg = err instanceof Error ? err.message : String(err);
        if (!activeHandles.has(input.runId)) {
          recordAndEmit(input.runId, { kind: 'error', title: '插队续跑失败', content: msg });
          updateAndBroadcastRun(input.runId, { status: 'failed', error_message: msg });
        }
        throw err;
      }
    } finally {
      steeringRuns.delete(input.runId);
    }
  } finally {
    releaseControl();
  }
}

export async function runQueuedFollowupNow(
  runId: string,
  itemId: string
): Promise<{ run: RunRecord; queue: QueuedFollowupItem[] }> {
  const item = getQueuedFollowupById(runId, itemId);
  if (!item) {
    throw Object.assign(new Error('该排队追问已执行或不存在'), { status: 409 });
  }
  const run = await startQueuedFollowup(runId, item, 'immediate');
  return { run, queue: getRunQueue(runId) };
}

export function abortTaskRun(runId: string, reason: RunAbortReason = 'manual'): boolean {
  const handle = activeHandles.get(runId);
  if (!handle) return false;
  handle.abort(reason);
  return true;
}

export async function abortAndWaitRun(
  runId: string,
  timeoutMs = 6_000,
  reason: RunAbortReason = 'manual'
): Promise<{ aborted: boolean; exited: boolean }> {
  const handle = activeHandles.get(runId);
  if (!handle) return { aborted: false, exited: !activeHandles.has(runId) };
  const deadline = Date.now() + Math.max(0, timeoutMs);
  handle.abort(reason);
  await waitForExit(handle.done, timeoutMs);
  while (activeHandles.has(runId) && Date.now() < deadline) {
    await sleepMs(50);
  }
  // Strictly require no active handle remains (never treat replacement by a newer handle as exited)
  const exited = !activeHandles.has(runId);
  return { aborted: true, exited };
}

export function abortAllActiveRuns(reason: RunAbortReason = 'shutdown'): void {
  for (const handle of activeHandles.values()) {
    try {
      handle.abort(reason);
    } catch {
      // ignore
    }
  }
}

function collectUniqueFingerprints(fps: Array<string | undefined | null>): string[] {
  return Array.from(new Set(fps.map((s) => (s || '').trim()).filter(Boolean)));
}

async function assertExpectedRepoIdentityForRecreate(
  expectedFingerprints: string[],
  repoLocalPath: string,
  repoLabel: string
): Promise<void> {
  for (const cleanFp of collectUniqueFingerprints(expectedFingerprints)) {
    const repoMatches = await matchesRepoIdentityFingerprint(cleanFp, repoLocalPath);
    if (!repoMatches) {
      throw Object.assign(
        new Error(
          `仓库「${repoLabel}」当前主仓库的 Git 身份指纹与原会话记录不一致（原主仓库可能已离线或被替换为其他仓库），为防止错误绑定仓库已拒绝重建`
        ),
        { status: 409 }
      );
    }
  }
}

async function ensureStaleWorktreeMetadataCleanedBeforeRecreate(opts: {
  oldWorktreePath: string;
  repoLocalPath: string;
  repoLabel: string;
  expectedRunId: string;
  expectedWorkspaceId?: string;
  dbRepoCommonDirs?: string[];
  getGitCommonDirFn?: typeof getGitCommonDir;
}): Promise<void> {
  const {
    oldWorktreePath,
    repoLocalPath,
    repoLabel,
    expectedRunId,
    expectedWorkspaceId,
    dbRepoCommonDirs,
    getGitCommonDirFn,
  } = opts;
  if (!oldWorktreePath) return;
  // P1-03 + R14-2 P1-02: Callers invoke stale-metadata cleanup ONLY after verifying the old worktree
  // is missing. If it reappeared (`exists_dir`) or failed `lstatSync`, abort with 409 so caller NEVER
  // silently continues to `createTaskWorktree()`!
  const oldPathState = probeWorktreePathState(oldWorktreePath);
  if (oldPathState === 'exists_dir') {
    throw Object.assign(
      new Error(`仓库「${repoLabel}」原 Worktree 目录已重新出现，已中止重建并保留原登记记录`),
      { status: 409 }
    );
  }
  if (oldPathState !== 'enoent') {
    throw Object.assign(
      new Error(`仓库「${repoLabel}」原 Worktree 目录状态异常或暂时不可访问，已保留登记记录并拒绝重建`),
      { status: 409 }
    );
  }
  if (!isManagedWorktreePath(oldWorktreePath, repoLocalPath)) {
    throw Object.assign(
      new Error(`仓库「${repoLabel}」原 Worktree 路径不在受管目录范围内，已保留登记记录并拒绝重建`),
      { status: 409 }
    );
  }
  const oldRegLookup = getWorktreeRegistryEntryStrict(oldWorktreePath);
  if (oldRegLookup.status === 'corrupt') {
    throw Object.assign(
      new Error(
        `Worktree 登记册（worktree-registry.json）损坏或不可读（${oldRegLookup.error}），已暂停重建以保护原有登记记录`
      ),
      { status: 409 }
    );
  }
  const oldReg = oldRegLookup.entry;
  // R11-P1-01: When BOTH old directory AND historical registry are already gone (e.g. retrying
  // recreate after a prior partial creation failure), NEVER scan/delete unowned sibling adminDirs!
  // `createTaskWorktree()` will safely avoid any occupied/stale-adminDir candidate path.
  if (!oldReg) {
    return;
  }
  if (oldReg.runId && oldReg.runId !== expectedRunId) {
    throw Object.assign(
      new Error(
        `仓库「${repoLabel}」原 Worktree 登记归属与其他会话不一致，已保留登记记录并拒绝重建`
      ),
      { status: 409 }
    );
  }
  if (expectedWorkspaceId && oldReg.workspaceId && oldReg.workspaceId !== expectedWorkspaceId) {
    throw Object.assign(
      new Error(
        `仓库「${repoLabel}」原 Worktree 登记工作区归属不一致，已保留登记记录并拒绝重建`
      ),
      { status: 409 }
    );
  }
  // R13-P0-01 + R13-P1-03: Check ALL required fingerprints (registry + ALL DB fingerprints) AND
  // enforce structural proof requirements BEFORE `getGitCommonDir()` so a transient common-dir
  // failure NEVER bypasses weak/empty-fp + missing-adminDir rejection!
  const allRequiredFps = collectUniqueFingerprints([
    oldReg.repoCommonDir,
    ...(dbRepoCommonDirs || []),
  ]);
  const hasStrongFp = allRequiredFps.some((fp) => isStrongRepoIdentityFingerprint(fp));
  const requiresPreferredProof = !hasStrongFp;
  if (
    requiresPreferredProof &&
    (!oldReg.adminDir || (!oldReg.worktreeToken && !oldReg.adminDirEntity))
  ) {
    throw Object.assign(
      new Error(
        `仓库「${repoLabel}」缺少强仓库身份指纹以及可验证的历史元数据目录（adminDir）/实体/令牌凭证，已保留原登记记录并拒绝重建`
      ),
      { status: 409 }
    );
  }
  for (const reqFp of allRequiredFps) {
    const repoMatches = await matchesRepoIdentityFingerprint(reqFp, repoLocalPath);
    if (!repoMatches) {
      throw Object.assign(
        new Error(
          `仓库「${repoLabel}」当前主仓库的 Git 身份指纹与原 Worktree 登记或数据库记录不一致（原主仓库可能已变更或离线），已保留原登记记录，暂不能重建`
        ),
        { status: 409 }
      );
    }
  }
  const commonDir = await (getGitCommonDirFn || getGitCommonDir)(repoLocalPath);
  // R13-P1-03: Whenever an active historical registry entry exists (`oldReg`), failing to read
  // `commonDir` MUST ALWAYS fail closed with 409 (NEVER silently return and proceed to create!).
  if (!commonDir) {
    throw Object.assign(
      new Error(
        `仓库「${repoLabel}」无法读取 Git 元数据目录，已保留原 Worktree 登记记录，暂不能重建`
      ),
      { status: 409 }
    );
  }
  const releaseMeta = acquireRepoSharedMetaOp(
    repoLocalPath,
    '重建前核验并清理残留 Worktree 元数据'
  );
  try {
    if (isRepoCommonMergeActive(repoLocalPath)) {
      throw Object.assign(
        new Error(`仓库「${repoLabel}」正在执行本地分支合并，请等待完成后再重建 Worktree`),
        { status: 409 }
      );
    }
    const preferredOnly = Boolean(oldReg.adminDir);
    let effectiveEmptyAdminOnly = Boolean(oldReg.emptyAdminRmdirOnly);
    if (oldReg.adminDir) {
      const preInsp = inspectStaleAdminDirsForWorktreePath(oldWorktreePath, commonDir, {
        preferredAdminDir: oldReg.adminDir,
        expectedOwnerToken: oldReg.worktreeToken || undefined,
        expectedAdminEntity: oldReg.adminDirEntity,
        preferredOnly: true,
      });
      const verifiedPreferred = preInsp.ok
        ? preInsp.matches.find((m) =>
            isPreferredAdminMatchVerifiedForCleanup(m, {
              emptyAdminRmdirOnly: effectiveEmptyAdminOnly,
            })
          )
        : undefined;
      if (requiresPreferredProof && !verifiedPreferred) {
        throw Object.assign(
          new Error(
            `仓库「${repoLabel}」缺少强仓库身份指纹且未能在当前仓库中验证原登记的 Worktree 元数据目录（原主仓库可能已离线、锁定或被替换为其他仓库），已保留原登记记录并拒绝重建`
          ),
          { status: 409 }
        );
      }
      const enteringEmptyAdminOnly = Boolean(verifiedPreferred?.emptyVerifiedAdmin);
      if (enteringEmptyAdminOnly) {
        effectiveEmptyAdminOnly = true;
      }
      if (requiresPreferredProof || (enteringEmptyAdminOnly && !oldReg.emptyAdminRmdirOnly)) {
        const verifiedFp = requiresPreferredProof
          ? await getRepoIdentityFingerprint(repoLocalPath)
          : '';
        if (
          (requiresPreferredProof && !verifiedFp) ||
          !recordWorktreeRegistryEntry(oldWorktreePath, {
            ...oldReg,
            ...(verifiedFp ? { repoCommonDir: verifiedFp } : {}),
            ...(effectiveEmptyAdminOnly ? { emptyAdminRmdirOnly: true } : {}),
          })
        ) {
          throw Object.assign(
            new Error(
              `仓库「${repoLabel}」Worktree 登记册写入失败（worktree-registry.json 可能已损坏或被占用），为保留归属证明已拒绝重建`
            ),
            { status: 409 }
          );
        }
      }
    }
    const metaRes = await removeTargetedStaleAdminDirsForWorktreePath(
      oldWorktreePath,
      commonDir,
      {
        preferredAdminDir: oldReg.adminDir,
        expectedOwnerToken: oldReg.worktreeToken || undefined,
        expectedAdminEntity: oldReg.adminDirEntity,
        preferredOnly,
        emptyAdminRmdirOnly: effectiveEmptyAdminOnly,
      }
    );
    if (metaRes.failed) {
      throw Object.assign(
        new Error(
          `仓库「${repoLabel}」原 Worktree 存在残留或被锁定的 Git 元数据未能清理；已保留登记记录，请先在「设置 → 存储清理」排查后再重建`
        ),
        { status: 409 }
      );
    }
    // P1-02 + R7-P1-02: When BOTH DB and registry repo fingerprints are empty yet registry recorded
    // an `adminDir`, require POSITIVE proof that `repoLocalPath` owned and removed THAT SPECIFIC
    // preferred `adminDir` (never an unrelated stale adminDir in Repo B with a matching back-pointer!).
    if (requiresPreferredProof && metaRes.preferredRemoved === 0) {
      throw Object.assign(
        new Error(
          `仓库「${repoLabel}」缺少仓库身份指纹且未能在当前仓库中验证并清理原登记的 Worktree 元数据目录（原主仓库可能已离线或被替换为其他仓库），已保留原登记记录并拒绝重建`
        ),
        { status: 409 }
      );
    }
    if (oldReg?.adminDir) {
      let adminStillExists = false;
      try {
        fs.lstatSync(oldReg.adminDir);
        adminStillExists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          adminStillExists = true;
        }
      }
      if (adminStillExists) {
        throw Object.assign(
          new Error(
            `仓库「${repoLabel}」原 Worktree 元数据目录仍存在且无法确认清理，已保留登记记录，暂不能重建`
          ),
          { status: 409 }
        );
      }
    }
    // R10-P1-02 + R10-P1-03 + R14-2 P1-02: Compute the async canonical fingerprint FIRST, then
    // re-verify `oldWorktreePath` is STILL strictly `ENOENT` with ZERO `await` between final probe
    // and synchronous DB persistence + registry deletion!
    const liveCanonicalFp = oldReg ? await getRepoIdentityFingerprint(repoLocalPath) : '';
    if (probeWorktreePathState(oldWorktreePath) !== 'enoent') {
      throw Object.assign(
        new Error(
          `仓库「${repoLabel}」原 Worktree 目录在重建前复验中重新出现或状态异常，已中止重建并保留原登记记录`
        ),
        { status: 409 }
      );
    }
    if (oldReg) {
      if (
        !liveCanonicalFp ||
        !persistVerifiedRepoCommonDirForWorktree(expectedRunId, oldWorktreePath, liveCanonicalFp, {
          workspaceId: expectedWorkspaceId,
        })
      ) {
        throw Object.assign(
          new Error(
            `仓库「${repoLabel}」无法将已核验仓库身份指纹持久化到数据库，已保留原登记记录并拒绝重建`
          ),
          { status: 409 }
        );
      }
    }
    if (oldReg && !deleteWorktreeRegistryEntry(oldWorktreePath)) {
      throw Object.assign(
        new Error(
          `仓库「${repoLabel}」Worktree 登记册写入或删除失败（worktree-registry.json 可能已损坏或被占用），暂不能重建`
        ),
        { status: 409 }
      );
    }
  } finally {
    releaseMeta();
  }
}

export async function recreateRunWorktree(
  runId: string,
  workspaceId?: string,
  options?: { getGitCommonDirFn?: typeof getGitCommonDir }
): Promise<{
  run: RunRecord;
  worktree: {
    worktreePath: string;
    branchName: string;
    baseBranch: string;
    baseRef: string;
    fetchNote: string;
  };
}> {
  if (isUpdateInProgress()) {
    throw Object.assign(new Error('平台正在执行在线更新，请等待更新完成后再重建 Worktree'), {
      status: 409,
    });
  }
  const releaseControl = acquireRunControlLock(runId, '重建 Worktree');
  pendingRunStarts.add(runId);
  try {
    const existing = getRunById(runId);
    if (!existing) {
      throw Object.assign(new Error('未找到执行记录'), { status: 404 });
    }
    if (
      activeHandles.has(runId) ||
      steeringRuns.has(runId) ||
      existing.status === 'running' ||
      existing.status === 'queued'
    ) {
      throw Object.assign(new Error('任务仍在运行中，无法重建 Worktree'), { status: 409 });
    }
    // R4-P1-01: Block recreateRunWorktree from silently wiping an unacknowledged integrity block
    if (getCrossIntegrityBlockState(existing)) {
      throw Object.assign(
        new Error(
          '上次双 AI 互审触发了工作区完整性护栏拦截，请先人工核查工作区与参考目录并在页面解除拦截后再重建 Worktree'
        ),
        { status: 409 }
      );
    }

    const allWorkspaces = resolveRunWorkspaces(existing);
    const managedWorktreeWs = allWorkspaces.filter(
      (w) => w.access === 'write' && isWorkspaceGit(w) && w.workspace_mode === 'worktree'
    );

    // P1-01: Validate explicit `workspaceId` strictly even for single-workspace runs!
    if (workspaceId) {
      const explicitTarget = resolveRunTargetWorkspace(existing, workspaceId);
      if (explicitTarget.access === 'readonly') {
        throw Object.assign(
          new Error(`工作区「${explicitTarget.repo_name || explicitTarget.id}」为只读参考目录，不支持重建隔离 Worktree`),
          { status: 400 }
        );
      }
      if (!isWorkspaceGit(explicitTarget) || explicitTarget.workspace_mode !== 'worktree') {
        throw Object.assign(
          new Error(`工作区「${explicitTarget.repo_name || explicitTarget.id}」为直连或非 Git 模式，无需重建隔离 Worktree`),
          { status: 400 }
        );
      }
    }

    if (allWorkspaces.length > 1) {
      const targetList = workspaceId
        ? managedWorktreeWs.filter((w) => w.id === workspaceId)
        : managedWorktreeWs.filter(
            (w) => !w.worktree_path || probeWorktreePathState(w.worktree_path) !== 'exists_dir'
          );

      if (workspaceId && targetList.length === 0) {
        throw Object.assign(new Error('指定工作区不支持重建隔离 Worktree 或不存在'), { status: 400 });
      }
      if (targetList.length === 0) {
        throw Object.assign(new Error('该多工作区会话的所有隔离 Worktree 仍然存在，可直接继续追问'), {
          status: 409,
        });
      }

      // P1-06 + P1-03: Pre-validate ALL target repos & strict ENOENT path states upfront before creating ANY worktree!
      const validatedTargets: Array<{ ws: RunWorkspaceRecord; repo: RepoRecord }> = [];
      for (const ws of targetList) {
        if (ws.worktree_path) {
          const wsState = probeWorktreePathState(ws.worktree_path);
          if (wsState === 'exists_dir') {
            throw Object.assign(new Error(`工作区「${ws.repo_name}」的隔离 Worktree 仍然存在`), { status: 409 });
          }
          if (wsState !== 'enoent') {
            throw Object.assign(
              new Error(`工作区「${ws.repo_name}」原 Worktree 目录状态异常或暂时不可访问，已拒绝重建`),
              { status: 409 }
            );
          }
        }
        const repoRec = getRepoById(ws.repo_id);
        if (!repoRec || !repoRec.is_git || !fs.existsSync(repoRec.local_path)) {
          throw Object.assign(new Error(`关联本地仓库「${ws.repo_name}」不存在或已移除`), { status: 400 });
        }
        const insp = await inspectGitRepo(repoRec.local_path);
        if (!insp.valid || !insp.isGitRepo) {
          throw Object.assign(
            new Error(
              `关联本地仓库「${ws.repo_name}」不可用：${insp.error || (insp.isGitRepo === false ? '目录已不再是 Git 仓库' : 'Git 检测失败')}`
            ),
            { status: 400 }
          );
        }
        validatedTargets.push({ ws, repo: repoRec });
      }

      // P1-02 + R13-P0-01: Verify ALL DB repo_common_dir fingerprints (primary checks BOTH workspace
      // & run fp so weak primary fp NEVER shadows strong run fp; linked checks workspace fp ONLY!)
      for (const { ws, repo: repoRec } of validatedTargets) {
        const expectedDbFps = collectUniqueFingerprints([
          ws.repo_common_dir,
          ws.role === 'primary' ? existing.repo_common_dir : '',
        ]);
        await assertExpectedRepoIdentityForRecreate(
          expectedDbFps,
          repoRec.local_path,
          ws.repo_name || repoRec.name
        );
      }

      const useContainer = managedWorktreeWs.length >= 2;
      const existingContainerDir =
        existing.workspace_root_path &&
        isManagedContainerPath(existing.workspace_root_path) &&
        fs.existsSync(existing.workspace_root_path)
          ? existing.workspace_root_path
          : '';

      // Verify ownership & clean stale metadata FIRST; ONLY delete old registry AFTER metadata is confirmed gone!
      for (const { ws, repo: repoRec } of validatedTargets) {
        if (ws.worktree_path) {
          const expectedDbFps = collectUniqueFingerprints([
            ws.repo_common_dir,
            ws.role === 'primary' ? existing.repo_common_dir : '',
          ]);
          await ensureStaleWorktreeMetadataCleanedBeforeRecreate({
            oldWorktreePath: ws.worktree_path,
            repoLocalPath: repoRec.local_path,
            repoLabel: ws.repo_name || repoRec.name,
            expectedRunId: existing.id,
            expectedWorkspaceId: ws.id,
            dbRepoCommonDirs: expectedDbFps,
            getGitCommonDirFn: options?.getGitCommonDirFn,
          });
        }
      }

      // P1-06: Use atomic `createMultiTaskWorktrees` (supporting existing containerDir!) so any partial failure
      // rolls back ALL newly created worktrees cleanly AND commits all DB updates + session/cross reset atomically!
      if (useContainer) {
        const multiRes = await createMultiTaskWorktrees(
          validatedTargets.map(({ ws, repo: repoRec }) => ({
            workspaceId: ws.id,
            repo: repoRec,
            baseBranch: ws.base_branch,
          })),
          existing.workitem_serial,
          existing.id,
          { existingContainerDir: existingContainerDir || undefined }
        );
        let dbCommitted = false;
        let committed: RunRecord = existing;
        try {
          const patches = await Promise.all(
            multiRes.items.map(async (item) => ({
              id: item.workspaceId,
              worktree_path: item.worktreePath,
              branch_name: item.branchName,
              base_branch: item.baseBranch,
              repo_common_dir: await getRepoIdentityFingerprint(item.repo.local_path),
              mr_url: '',
              delivery_status: 'pending' as const,
            }))
          );
          const nextCommitted = commitRecreatedWorkspaces(existing.id, patches, {
            workspace_root_path: multiRes.containerDir,
            session_id: '',
            session_has_rotated_secrets: 0,
            cross_state: '',
            status: 'waiting_review',
            error_message: '',
          });
          if (!nextCommitted) {
            throw Object.assign(new Error('重建提交失败：执行记录已不存在'), { status: 404 });
          }
          clearRunSessionSecretPool(existing.id);
          committed = nextCommitted;
          dbCommitted = true;
        } catch (dbErr) {
          if (!dbCommitted) {
            const rollbackFailures: string[] = [];
            for (let i = multiRes.items.length - 1; i >= 0; i--) {
              const it = multiRes.items[i];
              try {
                const res = await cleanupWorktree(
                  it.repo.local_path,
                  it.worktreePath,
                  it.branchName,
                  true,
                  {
                    force: true,
                    requireRegistry: false,
                    branchRules: it.repo,
                  }
                );
                if (!res.removed) {
                  rollbackFailures.push(`${it.repo.name}: ${res.reason || '未能清理'}`);
                }
              } catch (cleanErr) {
                rollbackFailures.push(
                  `${it.repo.name}: ${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}`
                );
              }
            }
            if (!existingContainerDir) {
              removeEmptyManagedContainerDir(multiRes.containerDir);
            }
            if (rollbackFailures.length > 0) {
              console.warn(
                `[codeup-auto] Recreate container rollback left residuals: ${rollbackFailures.join('; ')}`
              );
            }
          }
          throw dbErr;
        }

        try {
          broadcastToRun(existing.id, 'run_status', sanitizeRunForClient(committed));
          recordAndEmit(existing.id, {
            kind: 'system',
            title: `已重建 ${multiRes.items.length} 个隔离 Worktree`,
            content: multiRes.items
              .map((it) => `- ${it.repo.name}: ${it.branchName} (${it.worktreePath})`)
              .join('\n'),
          });
        } catch (notifyErr) {
          console.warn(
            '[codeup-auto] Post-recreate notification failed (DB bindings preserved):',
            notifyErr instanceof Error ? notifyErr.message : String(notifyErr)
          );
        }
        const first = multiRes.items[0];
        return {
          run: committed,
          worktree: {
            worktreePath: first.worktreePath,
            branchName: first.branchName,
            baseBranch: first.baseBranch,
            baseRef: first.baseRef,
            fetchNote: first.fetchNote,
          },
        };
      }

      // Single worktree inside a mixed multi-workspace run (e.g. primary direct + 1 linked worktree)
      const { ws: singleWs, repo: singleRepo } = validatedTargets[0];
      const wt = await createTaskWorktree(
        singleRepo,
        existing.workitem_serial,
        existing.id,
        singleWs.base_branch,
        { workspaceId: singleWs.id }
      );
      let dbCommittedSingle = false;
      let committedSingle: RunRecord = existing;
      try {
        const fp = await getRepoIdentityFingerprint(singleRepo.local_path);
        const nextCommitted = commitRecreatedWorkspaces(
          existing.id,
          [
            {
              id: singleWs.id,
              worktree_path: wt.worktreePath,
              branch_name: wt.branchName,
              base_branch: wt.baseBranch,
              repo_common_dir: fp || singleWs.repo_common_dir,
              mr_url: '',
              delivery_status: 'pending',
            },
          ],
          {
            session_id: '',
            session_has_rotated_secrets: 0,
            cross_state: '',
            status: 'waiting_review',
            error_message: '',
          }
        );
        if (!nextCommitted) {
          throw Object.assign(new Error('重建提交失败：执行记录已不存在'), { status: 404 });
        }
        clearRunSessionSecretPool(existing.id);
        committedSingle = nextCommitted;
        dbCommittedSingle = true;
      } catch (dbErr) {
        if (!dbCommittedSingle) {
          try {
            const res = await cleanupWorktree(
              singleRepo.local_path,
              wt.worktreePath,
              wt.branchName,
              true,
              {
                force: true,
                requireRegistry: false,
                branchRules: singleRepo,
              }
            );
            if (!res.removed) {
              console.warn(
                `[codeup-auto] Recreate single-linked rollback residual (${singleRepo.name}): ${res.reason || '未能清理'}`
              );
            }
          } catch (cleanErr) {
            console.warn(
              `[codeup-auto] Recreate single-linked rollback failed (${singleRepo.name}):`,
              cleanErr instanceof Error ? cleanErr.message : String(cleanErr)
            );
          }
        }
        throw dbErr;
      }
      try {
        broadcastToRun(existing.id, 'run_status', sanitizeRunForClient(committedSingle));
        recordAndEmit(existing.id, {
          kind: 'system',
          title: `已重建隔离 Worktree（${singleRepo.name}）`,
          content: `- ${singleRepo.name}: ${wt.branchName}（${wt.worktreePath}）`,
        });
      } catch (notifyErr) {
        console.warn(
          '[codeup-auto] Post-recreate single-linked notification failed:',
          notifyErr instanceof Error ? notifyErr.message : String(notifyErr)
        );
      }
      return { run: committedSingle, worktree: wt };
    }

    if (existing.workspace_mode === 'direct') {
      throw Object.assign(new Error('主目录直连模式无需重建隔离 Worktree'), { status: 400 });
    }
    if (existing.worktree_path) {
      const soloPathState = probeWorktreePathState(existing.worktree_path);
      if (soloPathState === 'exists_dir') {
        throw Object.assign(new Error('该任务的隔离 Worktree 目录仍然存在，可直接继续追问'), {
          status: 409,
        });
      }
      if (soloPathState !== 'enoent') {
        throw Object.assign(
          new Error('该任务原 Worktree 目录状态异常或暂时不可访问，已拒绝重建'),
          { status: 409 }
        );
      }
    }
    const repo = getRepoById(existing.repo_id);
    if (!repo || !repo.is_git || !fs.existsSync(repo.local_path)) {
      throw Object.assign(
        new Error(
          repo && !repo.is_git
            ? '非 Git 普通目录不支持创建隔离 Worktree'
            : '关联本地仓库不存在或目录已移除，请先检查仓库配置'
        ),
        { status: 400 }
      );
    }

    // P1-02 + R13-P0-01: Verify ALL persisted DB repo_common_dir fingerprints (BOTH primary workspace
    // AND runs mirror so weak primary fp NEVER shadows strong run fp!) BEFORE cleaning metadata or
    // creating a new branch on `repo.local_path`.
    const soloExpectedDbFps = collectUniqueFingerprints([
      allWorkspaces[0]?.repo_common_dir,
      existing.repo_common_dir,
    ]);
    await assertExpectedRepoIdentityForRecreate(soloExpectedDbFps, repo.local_path, repo.name);

    if (existing.worktree_path) {
      await ensureStaleWorktreeMetadataCleanedBeforeRecreate({
        oldWorktreePath: existing.worktree_path,
        repoLocalPath: repo.local_path,
        repoLabel: repo.name,
        expectedRunId: existing.id,
        expectedWorkspaceId: allWorkspaces[0]?.id,
        dbRepoCommonDirs: soloExpectedDbFps,
        getGitCommonDirFn: options?.getGitCommonDirFn,
      });
    }
    const wt = await createTaskWorktree(
      repo,
      existing.workitem_serial,
      existing.id,
      existing.base_branch,
      { workspaceId: allWorkspaces[0]?.id }
    );
    let dbCommittedSolo = false;
    let updated: RunRecord = existing;
    try {
      const repoFingerprint = await getRepoIdentityFingerprint(repo.local_path);
      const persistedWsRows = listRunWorkspaces(existing.id);
      const nextUpdated =
        persistedWsRows[0] &&
        commitRecreatedWorkspaces(
          existing.id,
          [
            {
              id: persistedWsRows[0].id,
              worktree_path: wt.worktreePath,
              branch_name: wt.branchName,
              base_branch: wt.baseBranch,
              repo_common_dir: repoFingerprint || existing.repo_common_dir || '',
              mr_url: '',
              delivery_status: 'pending',
            },
          ],
          {
            session_id: '',
            session_has_rotated_secrets: 0,
            cross_state: '',
            status: 'waiting_review',
            error_message: '',
          }
        );
      const finalUpdated =
        nextUpdated ||
        updateRunRecord(existing.id, {
          worktree_path: wt.worktreePath,
          branch_name: wt.branchName,
          base_branch: wt.baseBranch,
          repo_common_dir: repoFingerprint || existing.repo_common_dir,
          session_id: '',
          session_has_rotated_secrets: 0,
          cross_state: '',
          mr_url: '',
          status: 'waiting_review',
          error_message: '',
        });
      if (!finalUpdated) {
        throw Object.assign(new Error('重建提交失败：执行记录已不存在'), { status: 404 });
      }
      clearRunSessionSecretPool(existing.id);
      updated = finalUpdated;
      dbCommittedSolo = true;
    } catch (dbErr) {
      if (!dbCommittedSolo) {
        try {
          const res = await cleanupWorktree(repo.local_path, wt.worktreePath, wt.branchName, true, {
            force: true,
            requireRegistry: false,
            branchRules: repo,
          });
          if (!res.removed) {
            console.warn(
              `[codeup-auto] Recreate single-repo rollback residual: ${res.reason || '未能清理'}`
            );
          }
        } catch (cleanErr) {
          console.warn(
            '[codeup-auto] Recreate single-repo rollback failed:',
            cleanErr instanceof Error ? cleanErr.message : String(cleanErr)
          );
        }
      }
      throw dbErr;
    }

    try {
      broadcastToRun(existing.id, 'run_status', sanitizeRunForClient(updated));
      recordAndEmit(existing.id, {
        kind: 'system',
        title: '已重建隔离 Worktree，可继续此会话',
        content: [
          `新分支：${wt.branchName}（基于 ${wt.baseRef}）`,
          `新目录：${wt.worktreePath}`,
          wt.fetchNote,
          '下一条追问将自动携带本会话历史追问、上轮进展总结与最新需求接力执行。',
        ]
          .filter(Boolean)
          .join('\n'),
      });
    } catch (notifyErr) {
      console.warn(
        '[codeup-auto] Post-recreate single-repo notification failed:',
        notifyErr instanceof Error ? notifyErr.message : String(notifyErr)
      );
    }

    return { run: updated, worktree: wt };
  } finally {
    pendingRunStarts.delete(runId);
    releaseControl();
  }
}
