import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  countRunUserEvents,
  getRepoById,
  getRunById,
  getWorkitemPrefs,
  listRunEvents,
  recentRunMessages,
  upsertWorkitemPrefs,
  type CrossReviewCheckpoint,
  type CrossReviewIncrementalContext,
  type CrossReviewScope,
  type CrossUserInterjection,
  type RunEventRecord,
  type RunRecord,
  type RunWorkspaceRecord,
} from '../db/index.js';
import {
  getGitHeadOid,
  getWorktreeDiff,
  isGitAncestor,
  type WorktreeDiffResult,
} from '../git/service.js';
import { isUpdateInProgress } from '../updater/service.js';
import { saveWorkitemImagesWithTracking } from '../yunxiao/client.js';
import { resolveRunSupplements } from '../uploads/supplements.js';
import {
  buildExtraEnv,
  computeWorkitemContextDelta,
  copyUserAttachmentsForRun,
  copyUserAttachmentsWithTracking,
  copyUserImagesForRun,
  copyUserImagesWithTracking,
  deriveCliWritableRootsWithScreenshots,
  ensureRunScreenshotsDir,
  launchRunnerProcess,
  parseUploadFilenames,
  resolveModelAndProvider,
  resolveTaskWorkitemDetail,
  resolveValidUploadImageFilenames,
} from './context-sync.js';
import {
  getPreferredPiDefaultModel,
  getRunnerModelsCatalog,
  resolveEffectiveEffort,
} from './models.js';
import {
  buildMultiRepoRulesBlock,
  buildWorkspacesFactBlock,
  type PromptWorkspaceInfo,
} from './prompt.js';
import { hasQueuedFollowups } from './queue-store.js';
import {
  buildCoderContextBriefPrompt,
  buildCoderFixFromReviewPrompt,
  buildCoderResumeFixPrompt,
  buildCrossReverifyPrompt,
  buildCrossReviewPrompt,
  parseReviewVerdict,
} from './review.js';
import {
  acquireRunControlLock,
  acquireWorkspaceWriteLocks,
  activeHandles,
  createPendingHandle,
  isRepoMergeActive,
  steeredAbortHandles,
  steeringRuns,
} from './runtime-state.js';
import {
  broadcastStreamDelta,
  broadcastToRun,
  recordAndEmit,
  updateAndBroadcastRun,
} from './stream-hub.js';
import type { PermissionMode, RunMode, RunnerType, RunningHandle } from './types.js';
import {
  getEffectiveWorkspacePath,
  getWritableGitRunWorkspaces,
  getWritableRunWorkspaces,
  computeAggregatedWorkspaceFingerprint,
  invalidateModifiedWorkspaceDeliveries,
  isWorkspaceGit,
  precheckWritableRunWorkspaces,
  resolveRunExecutionRoots,
  resolveRunWorkspaces,
  snapshotReferenceRoots,
  validateExecutionRootIsolation,
  verifyReferenceRootsUnchanged,
} from './workspaces.js';

const UNTIL_PASS_MAX_FIX_ROUNDS = 8;

const TRIVIAL_USER_INSTRUCTION_RE =
  /^(?:继续|ok|okay|好的|好|嗯|行|确认|开始|开始互审|开始审查|go|continue|yes|确认继续)[!！。.\s]*$/i;

interface ActiveCrossSessionController {
  crossSessionId: string;
  interject: (input: {
    message: string;
    userImageFiles?: string[];
    interruptCurrent?: boolean;
  }) => {
    mode: 'interrupted' | 'next_handoff';
    interjection: CrossUserInterjection;
    run: RunRecord;
  };
}

const activeCrossSessions = new Map<string, ActiveCrossSessionController>();

export function isCrossReviewActive(runId: string): boolean {
  return activeCrossSessions.has(runId);
}

export function interjectCrossReviewSession(input: {
  runId: string;
  message: string;
  userImageFiles?: string[];
  interruptCurrent?: boolean;
}): {
  mode: 'interrupted' | 'next_handoff';
  interjection: CrossUserInterjection;
  run: RunRecord;
} {
  const controller = activeCrossSessions.get(input.runId);
  if (!controller) {
    throw Object.assign(
      new Error('当前没有正在进行的双 AI 互审，可直接作为普通追问发送'),
      { status: 409 }
    );
  }
  const trimmed = (input.message || '').trim();
  const validImages = resolveValidUploadImageFilenames(input.userImageFiles);
  if (!trimmed && validImages.length === 0) {
    throw Object.assign(new Error('请输入插话内容或附带截图'), { status: 400 });
  }
  return controller.interject({
    message: trimmed,
    userImageFiles: validImages,
    interruptCurrent: input.interruptCurrent === true,
  });
}

function hashDiffState(diff: WorktreeDiffResult): string {
  return diff.fingerprint || '';
}

export async function collectMultiWorkspaceDiff(
  workspaces: RunWorkspaceRecord[],
  scope: CrossReviewScope,
  baseHeadOids?: Record<string, string>
): Promise<{
  diff: WorktreeDiffResult;
  perWorkspaceHashes: Record<string, string>;
}> {
  const ordered = [...workspaces].sort(
    (a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id)
  );
  if (ordered.length === 0) {
    return {
      diff: {
        exists: false,
        branchName: '',
        hasUncommitted: false,
        commitCountAhead: 0,
        scope,
        files: [],
        patch: '',
        statusText: '',
        fingerprint: '',
      },
      perWorkspaceHashes: {},
    };
  }
  if (ordered.length === 1) {
    const ws = ordered[0];
    const wsPath = getEffectiveWorkspacePath(ws);
    const diff = await getWorktreeDiff(wsPath, ws.base_branch || 'develop', {
      scope,
      baseHeadOid: baseHeadOids?.[ws.id],
    });
    return {
      diff,
      perWorkspaceHashes: diff.fingerprint ? { [ws.id]: diff.fingerprint } : {},
    };
  }

  const results = await Promise.all(
    ordered.map(async (ws) => {
      const wsPath = getEffectiveWorkspacePath(ws);
      const diff = await getWorktreeDiff(wsPath, ws.base_branch || 'develop', {
        scope,
        baseHeadOid: baseHeadOids?.[ws.id],
      });
      return {
        ws,
        label: ws.repo_name || ws.id,
        diff,
      };
    })
  );

  const files: WorktreeDiffResult['files'] = [];
  const patchSections: string[] = [];
  const statusSections: string[] = [];
  const perWorkspaceHashes: Record<string, string> = {};

  for (const r of results) {
    if (r.diff.fingerprint) {
      perWorkspaceHashes[r.ws.id] = r.diff.fingerprint;
    }
    for (const f of r.diff.files) {
      files.push({
        ...f,
        path: `[${r.label}] ${f.path}`,
        ...(f.oldPath ? { oldPath: `[${r.label}] ${f.oldPath}` } : {}),
      });
    }
    if (r.diff.patch.trim()) {
      const branchLabel = r.diff.branchName || r.ws.branch_name || '-';
      patchSections.push(
        `### [${r.label}] (${branchLabel} → ${r.ws.base_branch || 'develop'})\n${r.diff.patch}`
      );
    }
    if (r.diff.statusText.trim()) {
      statusSections.push(`[${r.label}]\n${r.diff.statusText.trim()}`);
    }
  }

  const fingerprint = computeAggregatedWorkspaceFingerprint(
    ordered.map((w) => w.id),
    perWorkspaceHashes
  );
  const primaryDiff = results[0].diff;

  return {
    diff: {
      exists: results.every((r) => r.diff.exists),
      branchName: results
        .map((r) => `${r.label}:${r.diff.branchName || r.ws.branch_name || '-'}`)
        .join(', '),
      hasUncommitted: results.some((r) => r.diff.hasUncommitted),
      commitCountAhead: results.reduce((sum, r) => sum + (r.diff.commitCountAhead || 0), 0),
      scope,
      baseHeadOid: primaryDiff.baseHeadOid,
      files,
      patch: patchSections.join('\n\n'),
      statusText: statusSections.join('\n\n'),
      truncated: results.some((r) => r.diff.truncated),
      fingerprint,
    },
    perWorkspaceHashes,
  };
}

function buildCrossPromptWorkspaceInfos(run: RunRecord): PromptWorkspaceInfo[] {
  return resolveRunWorkspaces(run).map((ws) => {
    const repo = getRepoById(ws.repo_id);
    return {
      role: ws.role,
      repoName: ws.repo_name || repo?.name || ws.repo_id,
      path: getEffectiveWorkspacePath(ws),
      isGit: isWorkspaceGit(ws),
      access: ws.access,
      workspaceMode: ws.workspace_mode,
      branchName: ws.branch_name || undefined,
      baseBranch: ws.base_branch || undefined,
      extraRules: repo?.extra_rules || undefined,
      checkCommand: repo?.check_command || undefined,
    };
  });
}

export function extractIncrementalContext(runId: string): CrossReviewIncrementalContext {
  let coderSummary = '';
  const substantiveUsers: string[] = [];
  const fallbackUsers: string[] = [];

  for (const ev of recentRunMessages(runId)) {
    const meta = parseSafeEventMeta(ev.meta);
    if (meta.isCrossDialogue === true) continue;

    if (!coderSummary && ev.kind === 'message' && ev.content.trim()) {
      const text = ev.content.trim();
      coderSummary = text.length > 2000 ? `${text.slice(0, 2000)}\n...(已截断)` : text;
    }

    if (ev.kind === 'user' && ev.content.trim()) {
      const text = ev.content.trim();
      const bounded = text.length > 1500 ? `${text.slice(0, 1500)}...(已截断)` : text;
      if (!TRIVIAL_USER_INSTRUCTION_RE.test(text)) {
        if (substantiveUsers.length < 2) {
          substantiveUsers.push(bounded);
        }
      } else if (fallbackUsers.length < 1) {
        fallbackUsers.push(bounded);
      }
    }

    if (coderSummary && substantiveUsers.length >= 2) break;
  }

  const pickedUsers =
    substantiveUsers.length > 0 ? substantiveUsers.reverse() : fallbackUsers;

  return {
    userInstructions: pickedUsers,
    coderSummary,
  };
}

function clampFixRounds(autoFix: boolean, untilPass: boolean, raw?: unknown): number {
  if (!autoFix) return 0;
  if (untilPass) {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 1
      ? Math.min(UNTIL_PASS_MAX_FIX_ROUNDS, Math.max(1, Math.floor(n)))
      : UNTIL_PASS_MAX_FIX_ROUNDS;
  }
  return Math.min(3, Math.max(1, Number(raw) || 1));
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
  const writableGit = getWritableGitRunWorkspaces(run);
  const hasAnyWorkspace =
    Boolean(run.worktree_path) || writableGit.some((w) => Boolean(getEffectiveWorkspacePath(w)));
  if (!hasAnyWorkspace) {
    return null;
  }

  // 1. Prefer explicitly persisted cross_state checkpoint (valid even if status later became
  //    'completed' via MR/commit delivery so cleanup & resume always agree on breakpoint state!)
  if (run.cross_state && run.cross_state.trim()) {
    try {
      const parsed = JSON.parse(run.cross_state) as CrossReviewCheckpoint;
      if (
        parsed &&
        parsed.crossSessionId &&
        ['agy', 'codex', 'claude', 'pi'].includes(parsed.reviewerRunner) &&
        (parsed.stage === 'brief' || parsed.stage === 'reviewer' || parsed.stage === 'coder')
      ) {
        return { ...parsed, status: 'interrupted' };
      }
    } catch {
      // fall through to event reconstruction
    }
  }

  if (run.status !== 'aborted' && run.status !== 'failed') {
    return null;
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
  if (
    rawRevRunner !== 'agy' &&
    rawRevRunner !== 'codex' &&
    rawRevRunner !== 'claude' &&
    rawRevRunner !== 'pi'
  ) {
    return null;
  }

  const prefs = getWorkitemPrefs(run.workitem_id);
  const autoFix = bannerMeta.autoFix === true;
  const untilPass = autoFix && bannerMeta.untilPass === true;
  const maxFixRounds = clampFixRounds(autoFix, untilPass, bannerMeta.maxFixRounds);
  const reviewerModel = typeof bannerMeta.reviewerModel === 'string' ? bannerMeta.reviewerModel : '';
  const reviewerEffort = prefs?.review_runner === rawRevRunner ? prefs.review_effort || '' : '';
  const customPrompt =
    typeof bannerMeta.customPrompt === 'string'
      ? bannerMeta.customPrompt
      : prefs?.review_custom_prompt || '';
  const reviewScope: CrossReviewScope =
    bannerMeta.reviewScope === 'uncommitted' ? 'uncommitted' : 'full';
  const baseHeadOid =
    typeof bannerMeta.baseHeadOid === 'string' ? bannerMeta.baseHeadOid : undefined;
  let baseHeadOids: Record<string, string> | undefined;
  if (
    bannerMeta.baseHeadOids &&
    typeof bannerMeta.baseHeadOids === 'object' &&
    !Array.isArray(bannerMeta.baseHeadOids)
  ) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(bannerMeta.baseHeadOids as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) clean[k] = v.trim();
    }
    if (Object.keys(clean).length > 0) baseHeadOids = clean;
  }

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

    if (m.isBriefHandoff === true) {
      pass = 1;
      stage = 'reviewer';
      continue;
    }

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
    untilPass,
    maxFixRounds,
    customPrompt,
    reviewScope,
    ...(baseHeadOid ? { baseHeadOid } : {}),
    ...(baseHeadOids ? { baseHeadOids } : {}),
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
  isResume: boolean,
  onDrainQueue?: (runId: string) => void
): Promise<{ run: RunRecord; crossSessionId: string }> {
  const autoFix = initialCheckpoint.autoFix;
  const untilPass = autoFix && initialCheckpoint.untilPass === true;
  const maxFixRounds = clampFixRounds(autoFix, untilPass, initialCheckpoint.maxFixRounds);
  const reviewScope: CrossReviewScope =
    initialCheckpoint.reviewScope === 'uncommitted' ? 'uncommitted' : 'full';

  // Reserve slot before async diff/inspect checks so concurrent clicks cannot launch two cross-reviews
  const pending = createPendingHandle(existing.id);

  const writableGitWorkspaces = getWritableGitRunWorkspaces(existing);
  const writableAllWorkspaces = getWritableRunWorkspaces(existing);
  const isMultiGit = writableGitWorkspaces.length > 1;
  const primaryGitWs = writableGitWorkspaces[0];

  let execRoots = resolveRunExecutionRoots(existing);
  let initialDiff!: Awaited<ReturnType<typeof getWorktreeDiff>>;
  let revModel = '';
  let revProvider = '';
  let revEffort = '';
  let coderModel = '';
  let coderProvider = '';
  let coderEffort = '';
  let coderPerm: PermissionMode = 'workspace';
  let crossSessionId = initialCheckpoint.crossSessionId;
  let reviewerTag = '';
  let coderTag = '';
  let customPrompt = '';
  let checkpoint!: CrossReviewCheckpoint;
  let updated!: RunRecord;
  let aborted = false;
  let resteerRequested = false;
  const crossAbortController = new AbortController();
  const raceCrossAbort = <T,>(promise: Promise<T>, fallback: T): Promise<T> => {
    if (aborted || crossAbortController.signal.aborted) {
      promise.catch(() => {});
      return Promise.resolve(fallback);
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        resolve(fallback);
      };
      const cleanup = () => {
        crossAbortController.signal.removeEventListener('abort', onAbort);
      };
      crossAbortController.signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          cleanup();
          resolve(val);
        },
        (err) => {
          cleanup();
          if (aborted || crossAbortController.signal.aborted) resolve(fallback);
          else reject(err);
        }
      );
    });
  };
  let currentChild: RunningHandle | null = null;
  let resolveLoopDone!: (r: { exitCode: number; summary: string; error?: string }) => void;
  let compositeHandle!: RunningHandle;
  let crossController!: ActiveCrossSessionController;
  let markedRunning = false;
  let currentStage: 'brief' | 'reviewer' | 'coder' = initialCheckpoint.stage || 'reviewer';
  let currentPass = initialCheckpoint.pass || 1;
  const userInterjections: CrossUserInterjection[] = Array.isArray(
    initialCheckpoint.userInterjections
  )
    ? initialCheckpoint.userInterjections.map((item) => ({ ...item }))
    : [];

  const getUndeliveredInterjections = (actor: 'reviewer' | 'coder'): CrossUserInterjection[] =>
    userInterjections.filter((item) =>
      actor === 'reviewer' ? !item.deliveredToReviewer : !item.deliveredToCoder
    );

  const getBrandNewInterjections = (): CrossUserInterjection[] =>
    userInterjections.filter((item) => !item.deliveredToReviewer && !item.deliveredToCoder);

  const persistCheckpoint = (
    patch: Partial<CrossReviewCheckpoint>,
    runPatch?: Partial<RunRecord>
  ) => {
    if (patch.stage) currentStage = patch.stage;
    if (typeof patch.pass === 'number' && patch.pass >= 1) currentPass = patch.pass;
    checkpoint = {
      ...checkpoint,
      ...patch,
      userInterjections: userInterjections.map((item) => ({ ...item })),
      updatedAt: Date.now(),
    };
    return updateAndBroadcastRun(existing.id, {
      ...(runPatch || {}),
      cross_state: JSON.stringify(checkpoint),
    });
  };

  const markInterjectionsDelivered = (
    delivered: CrossUserInterjection[],
    actor: 'reviewer' | 'coder'
  ) => {
    if (delivered.length === 0) return;
    const ids = new Set(delivered.map((x) => x.id));
    let changed = false;
    for (const item of userInterjections) {
      if (!ids.has(item.id)) continue;
      if (actor === 'reviewer' && !item.deliveredToReviewer) {
        item.deliveredToReviewer = true;
        changed = true;
      } else if (actor === 'coder' && !item.deliveredToCoder) {
        item.deliveredToCoder = true;
        changed = true;
      }
    }
    if (changed) {
      persistCheckpoint({});
    }
  };

  const copyInterjectionImages = (items: CrossUserInterjection[], prefix: string): string[] => {
    const filenames = Array.from(
      new Set(items.flatMap((item) => item.userImageFiles || []).filter(Boolean))
    );
    return filenames.length > 0 ? copyUserImagesForRun(filenames, existing.id, prefix) : [];
  };

  try {
    if (writableGitWorkspaces.length === 0) {
      throw new Error('当前会话没有可写 Git 工作区，无法进行双 AI 互审');
    }
    // P0-01: Never elevate Coder to 'full' when readonly reference directories are bound!
    const effectiveCoderPerm: PermissionMode =
      existing.permission_mode === 'full' && execRoots.referenceRoots.length === 0
        ? 'full'
        : 'workspace';
    execRoots = validateExecutionRootIsolation(existing, {
      mode: autoFix ? 'execute' : 'plan',
      permissionMode: autoFix ? effectiveCoderPerm : 'readonly',
    });

    if (autoFix) {
      // P1-04: Use shared live precheck covering ALL writable workspaces (Git + non-Git + direct + isolation)
      execRoots = await precheckWritableRunWorkspaces(existing, {
        mode: 'execute',
        permissionMode: effectiveCoderPerm,
        actionLabel: '双 AI 自动修复写入',
        checkDirectConflicts: true,
        excludeRunId: existing.id,
      });
    }

    let baseHeadOid = (initialCheckpoint.baseHeadOid || '').trim();
    const baseHeadOids: Record<string, string> = { ...(initialCheckpoint.baseHeadOids || {}) };
    if (primaryGitWs && baseHeadOid && !baseHeadOids[primaryGitWs.id]) {
      baseHeadOids[primaryGitWs.id] = baseHeadOid;
    }

    if (reviewScope === 'uncommitted') {
      for (const ws of writableGitWorkspaces) {
        const wsPath = getEffectiveWorkspacePath(ws);
        const existingOid = (baseHeadOids[ws.id] || '').trim();
        if (!isResume || !existingOid) {
          baseHeadOids[ws.id] = await getGitHeadOid(wsPath);
        } else if (!(await isGitAncestor(wsPath, existingOid, 'HEAD'))) {
          throw new Error(
            isMultiGit
              ? `仓库「${ws.repo_name || ws.id}」的增量互审基线提交已失效（分支可能被 rebase 或重置），请核对工作区后重新发起互审`
              : '增量互审基线提交已失效（分支可能被 rebase 或重置），请核对当前工作区后重新发起互审'
          );
        }
      }
      if (primaryGitWs && baseHeadOids[primaryGitWs.id]) {
        baseHeadOid = baseHeadOids[primaryGitWs.id];
      }
      const collected = await collectMultiWorkspaceDiff(
        writableGitWorkspaces,
        'uncommitted',
        baseHeadOids
      );
      initialDiff = collected.diff;
      if (!isResume && initialDiff.files.length === 0 && !initialDiff.patch.trim()) {
        throw new Error(
          '当前工作区没有未提交的代码改动，无法以「仅未提交改动」模式启动互审（可切换到「全量需求」模式审查已提交的分支改动）'
        );
      }
    } else {
      const collected = await collectMultiWorkspaceDiff(writableGitWorkspaces, 'full');
      initialDiff = collected.diff;
      if (!isResume && initialDiff.files.length === 0 && !initialDiff.patch.trim()) {
        throw new Error('当前工作目录尚无代码变更，无需交叉验证');
      }
    }

    const incrementalContext =
      reviewScope === 'uncommitted'
        ? initialCheckpoint.incrementalContext || extractIncrementalContext(existing.id)
        : undefined;

    const resolvedRev = resolveModelAndProvider(
      initialCheckpoint.reviewerRunner,
      initialCheckpoint.reviewerModel
    );
    revModel = resolvedRev.model;
    revProvider = resolvedRev.provider;
    revEffort = (initialCheckpoint.reviewerEffort || '').trim();
    const resolvedCoder = resolveModelAndProvider(existing.runner, existing.model);
    coderModel = resolvedCoder.model;
    coderProvider = resolvedCoder.provider;
    coderEffort = (existing.effort || '').trim();
    // Auto-fix mode requires write access even if the run's last manual turn used readonly permission,
    // but NEVER elevates to 'full' bypass when readonly reference directories are bound (P0-01).
    coderPerm =
      existing.permission_mode === 'full' && execRoots.referenceRoots.length === 0
        ? 'full'
        : 'workspace';

    crossSessionId = initialCheckpoint.crossSessionId;
    reviewerTag = `${initialCheckpoint.reviewerRunner.toUpperCase()}${revModel ? `/${revModel}` : ''}`;
    coderTag = `${existing.runner.toUpperCase()}${existing.actual_model || coderModel ? `/${existing.actual_model || coderModel}` : ''}`;
    customPrompt = (initialCheckpoint.customPrompt || '').trim();

    checkpoint = {
      ...initialCheckpoint,
      reviewerModel: revModel || initialCheckpoint.reviewerModel,
      reviewerEffort: revEffort,
      autoFix,
      untilPass,
      maxFixRounds,
      customPrompt,
      reviewScope,
      ...(baseHeadOid ? { baseHeadOid } : {}),
      ...(Object.keys(baseHeadOids).length > 0 ? { baseHeadOids } : {}),
      ...(incrementalContext ? { incrementalContext } : {}),
      userInterjections: userInterjections.map((item) => ({ ...item })),
      status: 'running',
      interruptedReason: '',
      updatedAt: Date.now(),
    };

    if (pending.isAborted()) {
      throw new Error('交叉验证在启动前已被中止');
    }

    updated = updateAndBroadcastRun(existing.id, {
      status: 'running',
      error_message: '',
      cross_state: JSON.stringify(checkpoint),
    })!;
    markedRunning = true;

    const loopDone = new Promise<{ exitCode: number; summary: string; error?: string }>((r) => {
      resolveLoopDone = r;
    });

    compositeHandle = {
      abort: () => {
        aborted = true;
        resteerRequested = false;
        crossAbortController.abort();
        currentChild?.abort();
      },
      done: loopDone,
    };

    crossController = {
      crossSessionId,
      interject: ({ message, userImageFiles = [], interruptCurrent = false }) => {
        if (aborted) {
          throw Object.assign(new Error('双 AI 互审正在中止或已结束'), { status: 409 });
        }
        if (interruptCurrent && resteerRequested) {
          throw Object.assign(new Error('正在打断当前棒并重新交接，请稍候片刻'), { status: 409 });
        }
        const item: CrossUserInterjection = {
          id: `xi-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
          message: message || '请查看我附带的截图并按图调整。',
          ...(userImageFiles.length > 0 ? { userImageFiles } : {}),
          createdAt: Date.now(),
          deliveredToReviewer: false,
          deliveredToCoder: false,
        };
        userInterjections.push(item);

        const shouldInterruptNow = Boolean(interruptCurrent && currentChild);
        const stageLabel =
          currentStage === 'brief'
            ? '上下文交底'
            : currentStage === 'reviewer'
              ? `第 ${currentPass} 轮 Reviewer`
              : `第 ${currentPass} 轮 Coder`;
        recordAndEmit(existing.id, {
          kind: 'user',
          title: shouldInterruptNow
            ? `互审插话 · 立即打断${stageLabel}`
            : '互审插话 · 下一棒生效',
          content: item.message,
          meta: {
            isCrossDialogue: true,
            isCrossInterjection: true,
            crossSessionId,
            interjectionId: item.id,
            interruptCurrent: shouldInterruptNow,
            round: currentPass,
            stage: currentStage,
            ...(userImageFiles.length > 0 ? { userImageFiles } : {}),
          },
        });

        const latestRun = persistCheckpoint({}) || getRunById(existing.id) || updated;
        if (shouldInterruptNow) {
          resteerRequested = true;
          currentChild?.abort();
        }
        return {
          mode: shouldInterruptNow ? 'interrupted' : 'next_handoff',
          interjection: item,
          run: latestRun,
        };
      },
    };

    activeHandles.set(existing.id, compositeHandle);
    activeCrossSessions.set(existing.id, crossController);
    pending.finish();
  } catch (err) {
    pending.finish({ exitCode: 1, summary: '' });
    if (markedRunning) {
      const msg = err instanceof Error ? err.message : String(err);
      updateAndBroadcastRun(existing.id, { status: 'failed', error_message: msg });
    }
    throw err;
  }

  if (!isResume) {
    const dialogueModeStr = !autoFix ? 'single' : untilPass ? 'until-pass' : 'loop-2';
    upsertWorkitemPrefs(existing.workitem_id, {
      review_runner: initialCheckpoint.reviewerRunner,
      review_model: (initialCheckpoint.reviewerModel || '').trim(),
      review_effort: revEffort,
      review_dialogue_mode: dialogueModeStr,
      review_custom_prompt: customPrompt,
    });
  }

  const scopeLabel =
    reviewScope === 'uncommitted'
      ? `范围：仅未提交改动（基线 ${checkpoint.baseHeadOid ? checkpoint.baseHeadOid.slice(0, 8) : 'HEAD'}）`
      : '范围：全量需求审查';
  const bannerMetaParts = [
    scopeLabel,
    `当前变更文件：${initialDiff.files.length} 个`,
    isMultiGit
      ? `多仓库：${writableGitWorkspaces.map((w) => w.repo_name || w.id).join(' + ')}`
      : `分支：${existing.branch_name || '-'} → ${existing.base_branch}`,
  ];
  if (customPrompt) {
    bannerMetaParts.push(
      `补充审查重点：${customPrompt.replace(/\s+/g, ' ').slice(0, 120)}${customPrompt.length > 120 ? '…' : ''}`
    );
  }

  if (isResume) {
    const resumeStageLabel =
      checkpoint.stage === 'brief'
        ? '主 AI 上下文交底 → 第 1 轮 Reviewer 审查'
        : checkpoint.stage === 'coder'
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
        untilPass,
        maxFixRounds,
        customPrompt,
        reviewScope,
        ...(checkpoint.baseHeadOid ? { baseHeadOid: checkpoint.baseHeadOid } : {}),
        ...(checkpoint.baseHeadOids ? { baseHeadOids: checkpoint.baseHeadOids } : {}),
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
        ? untilPass
          ? `启动双 AI 实时交叉验证（${reviewerTag} ⇄ ${coderTag} · ${reviewScope === 'uncommitted' ? '仅未提交改动 · ' : ''}直至可提交 · 安全上限 ${maxFixRounds} 轮）`
          : `启动双 AI 实时交叉验证（${reviewerTag} ⇄ ${coderTag} · ${reviewScope === 'uncommitted' ? '仅未提交改动 · ' : ''}最多 ${maxFixRounds} 轮自动修复）`
        : `启动交叉 AI Code Review（Reviewer: ${reviewerTag}${reviewScope === 'uncommitted' ? ' · 仅未提交改动' : ''}）`,
      content: bannerMetaParts.join(' | '),
      meta: {
        isCrossDialogue: true,
        isCrossBanner: true,
        crossSessionId,
        autoFix,
        untilPass,
        maxFixRounds,
        customPrompt,
        reviewScope,
        ...(checkpoint.baseHeadOid ? { baseHeadOid: checkpoint.baseHeadOid } : {}),
        ...(checkpoint.baseHeadOids ? { baseHeadOids: checkpoint.baseHeadOids } : {}),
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
    let stepTurn = countRunUserEvents(existing.id) + 1;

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
      onLaunched?: () => void;
    }): Promise<{
      exitCode: number;
      summary: string;
      error?: string;
      actualModel: string;
      durationMs: number;
    }> => {
      await getRunnerModelsCatalog().catch(() => {});
      if (aborted) {
        return {
          exitCode: 130,
          summary: '',
          error: '已手动中止执行',
          actualModel: cfg.model || cfg.runner.toUpperCase(),
          durationMs: 0,
        };
      }
      const effectiveTurnModel =
        cfg.model || (cfg.runner === 'pi' ? getPreferredPiDefaultModel() : '');
      const resolvedTurnEffort = resolveEffectiveEffort(cfg.runner, effectiveTurnModel, cfg.effort);
      const t0 = Date.now();
      let actualModel = effectiveTurnModel || cfg.runner.toUpperCase();
      let capturedSummary = '';
      stepTurn++;

      const latestRunForActor = getRunById(existing.id) || existing;
      const latestWritableForActor = getWritableRunWorkspaces(latestRunForActor);
      const writableLockPaths = (
        latestWritableForActor.length > 0 ? latestWritableForActor : writableAllWorkspaces
      )
        .map((w) => getEffectiveWorkspacePath(w))
        .filter(Boolean);
      const isCoderWriteStep = cfg.actor === 'coder' && cfg.mode === 'execute';
      const releaseActorWriteLock = isCoderWriteStep
        ? acquireWorkspaceWriteLocks(
            writableLockPaths.length > 0 ? writableLockPaths : [existing.worktree_path],
            '双 AI 互审自动修复',
            existing.id
          )
        : null;
      // NEW-P1-02 & P1-04 & NEW-P1-01: Put ALL post-lock live prechecks, reference snapshots,
      // final abort check, CLI launch, and post-turn verification inside ONE outer try/finally!
      try {
        let turnExecRoots = execRoots;
        if (isCoderWriteStep) {
          turnExecRoots = await precheckWritableRunWorkspaces(latestRunForActor, {
            mode: 'execute',
            permissionMode: cfg.permissionMode,
            actionLabel: `第 ${cfg.round} 轮 Coder 自动修复写入`,
            checkDirectConflicts: true,
            excludeRunId: existing.id,
          });
          execRoots = turnExecRoots;
        }
        const refSnapshots =
          isCoderWriteStep && turnExecRoots.referenceRoots.length > 0
            ? await snapshotReferenceRoots(turnExecRoots.referenceRoots)
            : [];
        const stepWritableRoots = isCoderWriteStep
          ? deriveCliWritableRootsWithScreenshots({
              cwd: turnExecRoots.cwd || existing.worktree_path,
              writableRoots: turnExecRoots.writableRoots,
              referenceRoots: turnExecRoots.referenceRoots,
              screenshotsDir: ensureRunScreenshotsDir(existing.id),
            })
          : undefined;
        // Zero-await final abort guard right before spawning child process
        if (aborted) {
          return {
            exitCode: 130,
            summary: '',
            error: '已手动中止执行',
            actualModel,
            durationMs: Date.now() - t0,
          };
        }

        const handle = launchRunnerProcess(cfg.runner, {
          runId: existing.id,
          turnIndex: stepTurn,
          worktreePath: turnExecRoots.cwd || existing.worktree_path,
          writableRoots: stepWritableRoots,
          referenceRoots: turnExecRoots.referenceRoots,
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
          onSpawned: () => {
            try {
              cfg.onLaunched?.();
            } catch {
              // non-fatal
            }
          },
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
            broadcastStreamDelta(existing.id, {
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
        broadcastStreamDelta(existing.id, { done: true, crossSessionId });

        let readonlyViolationMsg = '';
        if (isCoderWriteStep) {
          if (refSnapshots.length > 0) {
            try {
              const refItems = await verifyReferenceRootsUnchanged(refSnapshots);
              const violations = refItems.filter((x) => x.severity === 'violation');
              const incomplete = refItems.filter((x) => x.severity === 'incomplete');
              if (violations.length > 0) {
                const detailText = violations.map((v) => `- ${v.dirPath}: ${v.detail}`).join('\n');
                readonlyViolationMsg = `检测到只读参考目录在自动修复期间发生变更，已中止后续互审循环，请人工核查：\n${detailText}`;
                recordAndEmit(existing.id, {
                  kind: 'error',
                  title: '安全拦截：检测到只读参考目录在自动修复期间发生变更',
                  content: detailText,
                  meta: { isCrossDialogue: true, crossSessionId, readonlyViolation: true },
                });
              }
              if (incomplete.length > 0) {
                recordAndEmit(existing.id, {
                  kind: 'system',
                  title: '只读参考目录核验范围说明',
                  content: incomplete.map((v) => `- ${v.dirPath}: ${v.detail}`).join('\n'),
                  meta: { isCrossDialogue: true, crossSessionId, readonlyIncomplete: true },
                });
              }
            } catch {
              // non-fatal
            }
          }
          const latestRunNow = getRunById(existing.id);
          if (latestRunNow) {
            await invalidateModifiedWorkspaceDeliveries(latestRunNow).catch(() => {});
          }
        }

        // P1-03: On confirmed readonly violation during Coder AutoFix, fail the turn so the loop stops with checkpoint intact
        if (readonlyViolationMsg && res.exitCode !== 130) {
          return {
            exitCode: res.exitCode || 1,
            summary: (res.summary || capturedSummary).trim(),
            error: readonlyViolationMsg,
            actualModel,
            durationMs: Date.now() - t0,
          };
        }

        return {
          exitCode: res.exitCode,
          summary: (res.summary || capturedSummary).trim(),
          error: res.error,
          actualModel,
          durationMs: Date.now() - t0,
        };
      } finally {
        releaseActorWriteLock?.();
      }
    };

    try {
      const isUncommittedScope = reviewScope === 'uncommitted';
      const [workitem, repo] = await Promise.all([
        isUncommittedScope
          ? Promise.resolve(null)
          : raceCrossAbort(
              resolveTaskWorkitemDetail(existing.workitem_id, { includeActivities: false }).catch(
                () => null
              ),
              null
            ),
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
      const latestRunForReview = isUncommittedScope
        ? null
        : getRunById(existing.id) || existing;
      const reviewSupplements = latestRunForReview
        ? resolveRunSupplements(latestRunForReview)
        : null;
      const reviewUserNotes = reviewSupplements ? reviewSupplements.userNotes.trim() : '';
      const reviewImageFilenames = reviewSupplements ? reviewSupplements.imageFilenames : [];
      const reviewAttachmentFilenames = reviewSupplements
        ? reviewSupplements.attachmentFilenames
        : [];
      const yunxiaoReviewImagePaths =
        !isUncommittedScope && workitem
          ? (
              await raceCrossAbort(
                saveWorkitemImagesWithTracking(workitem, existing.id, {
                  prefix: `xr-yx-${crossSessionId.slice(-4)}`,
                }).catch((err) => {
                  const status = (err as { status?: number })?.status;
                  if (status === 403 || status === 409) throw err;
                  return { paths: [] as string[] };
                }),
                { paths: [] as string[] }
              )
            ).paths
          : [];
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
      const userReviewImagePaths =
        reviewImageFilenames.length > 0
          ? copyUserImagesForRun(
              reviewImageFilenames,
              existing.id,
              `xr-img-${crossSessionId.slice(-4)}`
            )
          : [];
      const reviewImagePaths = [...yunxiaoReviewImagePaths, ...userReviewImagePaths];
      const reviewNonImageYunxiaoAttachments = isUncommittedScope
        ? []
        : (workitem?.attachments || []).filter((att) => {
            const ext = (att.suffix || att.name.split('.').pop() || '')
              .replace(/^\./, '')
              .toLowerCase();
            return !['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext);
          });
      const reviewComments = isUncommittedScope
        ? []
        : (workitem?.comments || []).filter((c) => c.content.trim());
      const reviewAttachments =
        reviewAttachmentFilenames.length > 0
          ? copyUserAttachmentsForRun(
              reviewAttachmentFilenames,
              existing.id,
              `xr-doc-${crossSessionId.slice(-4)}`
            )
          : [];

      const promptWorkspaces = buildCrossPromptWorkspaceInfos(existing);
      const workspacesFactBlock = buildWorkspacesFactBlock(promptWorkspaces);
      const effectiveRepoExtraRules =
        promptWorkspaces.length > 1
          ? buildMultiRepoRulesBlock(promptWorkspaces)
          : repo?.extra_rules || '';

      let coderBrief = (checkpoint.coderBrief || '').trim();
      const shouldRunCoderBrief =
        Boolean(coderSessionId) &&
        !coderBrief &&
        (!isResume || checkpoint.stage === 'brief');

      if (shouldRunCoderBrief) {
        persistCheckpoint({ pass: 1, stage: 'brief', status: 'running' });
        const briefPhaseLabel = isUncommittedScope
          ? '整理本次未提交改动上下文参考'
          : '整理审查上下文参考';
        const briefRes = await runActorTurn({
          actor: 'coder',
          round: 1,
          phaseLabel: briefPhaseLabel,
          runner: existing.runner,
          model: coderModel,
          effort: coderEffort,
          provider: coderProvider,
          permissionMode: 'readonly',
          mode: 'plan',
          prompt: buildCoderContextBriefPrompt({
            run: existing,
            diff: initialDiff,
            reviewScope,
            customPrompt,
          }),
          resumeSessionId: coderSessionId,
          persistCoderSession: true,
        });

        if (aborted) {
          if (!steeredAbortHandles.has(compositeHandle)) {
            recordAndEmit(existing.id, {
              kind: 'done',
              title: '双 AI 交叉验证已中止',
              content: '用户手动中止了主 AI 上下文交底（已保存断点，可一键续跑）',
              meta: { isCrossDialogue: true, crossSessionId },
            });
            persistCheckpoint(
              { pass: 1, stage: 'brief', status: 'interrupted', interruptedReason: '用户手动中止了主 AI 上下文交底' },
              { status: 'aborted', error_message: '' }
            );
          }
          resolveLoopDone({ exitCode: 130, summary: lastSummary });
          return;
        }

        if (resteerRequested) {
          resteerRequested = false;
          persistCheckpoint({ pass: 1, stage: 'reviewer', status: 'running' });
          recordAndEmit(existing.id, {
            kind: 'system',
            title: `已收到开发者打断插话 → 跳过交底，直接进入 Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 第 1 轮审查`,
            content: '已携带开发者最新指示进入只读审查...',
            meta: {
              isCrossDialogue: true,
              isCrossHandoff: true,
              crossSessionId,
              from: 'user',
              to: 'reviewer',
              round: 1,
            },
          });
        } else if (briefRes.exitCode === 130) {
          if (!steeredAbortHandles.has(compositeHandle)) {
            recordAndEmit(existing.id, {
              kind: 'done',
              title: '双 AI 交叉验证已中止',
              content: '用户手动中止了主 AI 上下文交底（已保存断点，可一键续跑）',
              meta: { isCrossDialogue: true, crossSessionId },
            });
            persistCheckpoint(
              { pass: 1, stage: 'brief', status: 'interrupted', interruptedReason: '用户手动中止了主 AI 上下文交底' },
              { status: 'aborted', error_message: '' }
            );
          }
          resolveLoopDone({ exitCode: 130, summary: lastSummary });
          return;
        } else if (briefRes.exitCode === 0 && briefRes.summary.trim()) {
          coderBrief = briefRes.summary.trim();
          persistCheckpoint({ pass: 1, stage: 'reviewer', coderBrief, status: 'running' });
          recordAndEmit(existing.id, {
            kind: 'system',
            title: `主 AI (${existing.runner.toUpperCase()}) 已提供上下文参考（${(briefRes.durationMs / 1000).toFixed(1)}s）→ 交由 Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 审查`,
            content: isUncommittedScope
              ? 'Reviewer 将结合主 AI 上下文参考与本次未提交净改动进行独立审查（不拉取历史需求与补充）'
              : 'Reviewer 将结合主 AI 上下文参考、任务需求与补充及完整分支改动进行独立审查',
            meta: {
              isCrossDialogue: true,
              isCrossHandoff: true,
              isBriefHandoff: true,
              crossSessionId,
              from: 'coder',
              to: 'reviewer',
              round: 1,
              reviewScope,
            },
          });
        } else {
          persistCheckpoint({ pass: 1, stage: 'reviewer', status: 'running' });
          recordAndEmit(existing.id, {
            kind: 'system',
            title: '主 AI 上下文交底跳过，已自动降级直接进入 Reviewer 审查',
            content: briefRes.error || '主 AI 未返回交底内容，将使用现有任务上下文继续审查',
            meta: { isCrossDialogue: true, crossSessionId, reviewScope },
          });
        }
      }

      if (
        !isResume ||
        (checkpoint.pass === 1 && (checkpoint.stage === 'brief' || checkpoint.stage === 'reviewer'))
      ) {
        if (isUncommittedScope) {
          const incParts = [
            checkpoint.baseHeadOid ? `基线 ${checkpoint.baseHeadOid.slice(0, 8)}` : '基线 HEAD',
            coderBrief
              ? '主 AI 本次改动上下文参考'
              : checkpoint.incrementalContext?.userInstructions.length
                ? `最近 ${checkpoint.incrementalContext.userInstructions.length} 条修改指令`
                : '',
            !coderBrief && checkpoint.incrementalContext?.coderSummary ? 'Coder 最近回复摘要' : '',
            repo?.extra_rules?.trim() ? '仓库规范' : '',
            '不获取需求与补充',
          ].filter(Boolean);
          recordAndEmit(existing.id, {
            kind: 'system',
            title: '已同步「仅未提交改动」上下文给 Reviewer',
            content: incParts.join(' · '),
            meta: { isCrossDialogue: true, crossSessionId, reviewScope },
          });
        } else {
          const syncedContextParts = [
            coderBrief ? '主 AI 上下文参考' : '',
            workitem?.descriptionMarkdown?.trim() ? '原单需求描述' : '',
            reviewComments.length > 0 ? `云效评论 (${reviewComments.length} 条)` : '',
            yunxiaoReviewImagePaths.length > 0
              ? `原单截图 (${yunxiaoReviewImagePaths.length} 张)`
              : '',
            reviewNonImageYunxiaoAttachments.length > 0
              ? `原单附件 (${reviewNonImageYunxiaoAttachments.length} 份)`
              : '',
            repo?.extra_rules?.trim() ? '仓库规范' : '',
            reviewUserNotes ? `人工补充要求 (${reviewUserNotes.length} 字)` : '',
            reviewAttachments.length > 0 ? `${reviewAttachments.length} 份需求附件` : '',
            userReviewImagePaths.length > 0 ? `${userReviewImagePaths.length} 张补充截图` : '',
          ].filter(Boolean);

          if (syncedContextParts.length > 0) {
            recordAndEmit(existing.id, {
              kind: 'system',
              title: '已同步最新任务上下文给 Reviewer',
              content: syncedContextParts.join(' · '),
              meta: { isCrossDialogue: true, crossSessionId, reviewScope },
            });
          }
        }
      }

      const baseMaxReviewPasses = autoFix ? maxFixRounds + 1 : 1;
      const hardMaxPasses = baseMaxReviewPasses + 3;
      let effectiveMaxPasses = Math.min(
        hardMaxPasses,
        Math.max(baseMaxReviewPasses, checkpoint.effectiveMaxPasses || 0, checkpoint.pass || 1)
      );
      const startPass = Math.min(effectiveMaxPasses, Math.max(1, checkpoint.pass || 1));
      let resumeDirectlyIntoCoder = isResume && checkpoint.stage === 'coder';
      if (resumeDirectlyIntoCoder && autoFix) {
        effectiveMaxPasses = Math.min(hardMaxPasses, Math.max(effectiveMaxPasses, startPass + 1));
      }
      let lastReviewDiffHash = checkpoint.lastDiffHash || '';
      let userFollowupReadonlyPass = !autoFix && startPass > 1;

      for (let pass = startPass; pass <= effectiveMaxPasses; pass++) {
        if (aborted) break;
        let passedDiffHashBeforeInterjection = '';

        if (!resumeDirectlyIntoCoder) {
          persistCheckpoint({ pass, stage: 'reviewer', status: 'running' });

          if (isUncommittedScope) {
            const baseOidsMap = checkpoint.baseHeadOids || (primaryGitWs && checkpoint.baseHeadOid ? { [primaryGitWs.id]: checkpoint.baseHeadOid } : {});
            let invalidatedLabel = '';
            for (const ws of writableGitWorkspaces) {
              const oid = baseOidsMap[ws.id];
              if (!oid) continue;
              const validBase = await isGitAncestor(getEffectiveWorkspacePath(ws), oid, 'HEAD');
              if (!validBase) {
                invalidatedLabel = ws.repo_name || ws.id;
                break;
              }
            }
            if (invalidatedLabel) {
              recordAndEmit(existing.id, {
                kind: 'done',
                title: '双 AI 增量互审已停止：基准提交已失效',
                content: isMultiGit
                  ? `检测到仓库「${invalidatedLabel}」在互审期间发生了 rebase 或 reset，已脱离启动时的基线提交。为避免混入无关改动，已安全停止互审，请核对工作区后重新发起。`
                  : '检测到当前分支在互审期间发生了 rebase 或 reset，已脱离启动时的基线提交。为避免混入无关改动，已安全停止互审，请核对工作区后重新发起。',
                meta: { isCrossDialogue: true, crossSessionId, reviewScope, baseInvalidated: true },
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
          }

          let curDiff!: Awaited<ReturnType<typeof getWorktreeDiff>>;
          let curDiffHash = '';
          let curPerWorkspaceHashes: Record<string, string> = {};
          let unchangedSinceLastReview = false;
          let revRes!: Awaited<ReturnType<typeof runActorTurn>>;
          let reviewerReinterjected = false;
          let reviewerAttempt = 0;

          while (!aborted) {
            reviewerAttempt++;
            if (pass === 1 && !isResume && !reviewerReinterjected && !userFollowupReadonlyPass) {
              curDiff = initialDiff;
            } else {
              const collected = await collectMultiWorkspaceDiff(
                writableGitWorkspaces,
                reviewScope,
                checkpoint.baseHeadOids ||
                  (primaryGitWs && checkpoint.baseHeadOid
                    ? { [primaryGitWs.id]: checkpoint.baseHeadOid }
                    : undefined)
              );
              curDiff = collected.diff;
              curPerWorkspaceHashes = collected.perWorkspaceHashes;
            }
            if (aborted) break;

            // If Coder reverted all changes so diff against baseline became empty on pass >= 2,
            // stop explicitly instead of asking Reviewer to PASS an empty diff!
            if (
              pass >= 2 &&
              !userFollowupReadonlyPass &&
              curDiff.files.length === 0 &&
              !curDiff.patch.trim()
            ) {
              recordAndEmit(existing.id, {
                kind: 'done',
                title: '双 AI 互审已停止：本轮改动已全部撤回（Diff 归零）',
                content:
                  '修复后相对本轮互审基线的代码变更已全部消失。为避免误判为 PASS，已自动停止互审循环，请核对工作区是否符合预期。',
                meta: { isCrossDialogue: true, crossSessionId, reviewScope, revertedToEmpty: true },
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

            curDiffHash = hashDiffState(curDiff);
            unchangedSinceLastReview =
              pass >= 2 &&
              !userFollowupReadonlyPass &&
              Boolean(lastReviewDiffHash) &&
              curDiffHash === lastReviewDiffHash;

            const isFinalCheck = autoFix && pass === effectiveMaxPasses;
            const reviewPhaseLabel = userFollowupReadonlyPass
              ? `第 ${pass} 轮只读复核（响应人工插话）`
              : pass === 1
                ? untilPass
                  ? '第 1 轮只读审查（直至可提交）'
                  : '第 1 轮只读审查'
                : isFinalCheck
                  ? `第 ${pass} 轮最终复核`
                  : untilPass
                    ? `第 ${pass} 轮复核（直至可提交）`
                    : `第 ${pass} 轮复核审查`;

            const freshForReviewer = getUndeliveredInterjections('reviewer');
            const revInterjectionImages = copyInterjectionImages(
              freshForReviewer,
              `xr-rev-uimg-${crossSessionId.slice(-4)}-r${pass}a${reviewerAttempt}`
            );

            const reviewPrompt =
              pass === 1 && !userFollowupReadonlyPass
                ? buildCrossReviewPrompt({
                    run: existing,
                    diff: curDiff,
                    round: pass,
                    autoFix,
                    untilPass,
                    customPrompt,
                    reviewScope,
                    coderBrief,
                    incrementalContext: checkpoint.incrementalContext,
                    workitemSubject: workitem?.subject || existing.workitem_subject,
                    workitemDescription: workitem?.descriptionMarkdown || '',
                    workitemComments: reviewComments,
                    workitemNonImageAttachments: reviewNonImageYunxiaoAttachments,
                    repoExtraRules: effectiveRepoExtraRules,
                    workspacesBlock: workspacesFactBlock,
                    userNotes: reviewUserNotes,
                    attachments: reviewAttachments,
                    imageCount: reviewImagePaths.length,
                    yunxiaoImageCount: yunxiaoReviewImagePaths.length,
                    userInterjections,
                    newUserInterjections: freshForReviewer,
                    interruptedByUser: reviewerReinterjected,
                    interjectionImageCount: revInterjectionImages.length,
                  })
                : buildCrossReverifyPrompt({
                    run: existing,
                    diff: curDiff,
                    round: pass,
                    coderReply: lastCoderReply,
                    isFinalCheck,
                    untilPass,
                    customPrompt,
                    reviewScope,
                    previousReviewSummary: lastSummary,
                    userInterjections,
                    newUserInterjections: freshForReviewer,
                    interruptedByUser: reviewerReinterjected,
                    interjectionImageCount: revInterjectionImages.length,
                    userFollowupOnly: userFollowupReadonlyPass,
                  });

            revRes = await runActorTurn({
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
              imagePaths:
                pass === 1 && !userFollowupReadonlyPass
                  ? [...reviewImagePaths, ...revInterjectionImages]
                  : revInterjectionImages,
              attachmentPaths:
                pass === 1 && !userFollowupReadonlyPass
                  ? reviewAttachments.map((a) => a.localPath)
                  : [],
              resumeSessionId:
                (pass > 1 || isResume || reviewerReinterjected || userFollowupReadonlyPass) &&
                reviewerSessionId
                  ? reviewerSessionId
                  : undefined,
              persistCoderSession: false,
              onLaunched: () => {
                markInterjectionsDelivered(freshForReviewer, 'reviewer');
              },
            });

            if (aborted) {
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

            if (resteerRequested) {
              resteerRequested = false;
              reviewerReinterjected = true;
              recordAndEmit(existing.id, {
                kind: 'system',
                title: `已打断第 ${pass} 轮 Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) → 携带开发者最新插话重新审查`,
                content: '正在将你刚才的人工指示注入 Reviewer 继续本轮只读审查...',
                meta: {
                  isCrossDialogue: true,
                  isCrossHandoff: true,
                  crossSessionId,
                  from: 'user',
                  to: 'reviewer',
                  round: pass,
                },
              });
              continue;
            }

            if (revRes.exitCode === 130) {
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
            break;
          }

          if (aborted) break;
          userFollowupReadonlyPass = false;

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
          lastReviewDiffHash = curDiffHash;
          persistCheckpoint({
            lastDiffHash: curDiffHash,
            ...(Object.keys(curPerWorkspaceHashes).length > 0
              ? { lastDiffHashes: curPerWorkspaceHashes }
              : {}),
          });
          const verdict = parseReviewVerdict(revRes.summary);
          const brandNewInterjections = getBrandNewInterjections();

          let staleVerdict = false;
          let passDiffFingerprint = '';
          let passFullDiffFingerprint = '';
          if (verdict === 'PASS') {
            if (!curDiffHash) {
              // Content could not be reliably hashed (e.g. git diff exceeded 10MB buffer)
              staleVerdict = true;
            } else {
              const postCollected = await collectMultiWorkspaceDiff(
                writableGitWorkspaces,
                reviewScope,
                checkpoint.baseHeadOids ||
                  (primaryGitWs && checkpoint.baseHeadOid
                    ? { [primaryGitWs.id]: checkpoint.baseHeadOid }
                    : undefined)
              );
              if (aborted) break;
              const postHash = hashDiffState(postCollected.diff);
              if (!postHash || postHash !== curDiffHash) {
                staleVerdict = true;
              } else {
                passDiffFingerprint = postHash;
                if (reviewScope === 'full') {
                  passFullDiffFingerprint = postHash;
                } else {
                  const fullCollected = await collectMultiWorkspaceDiff(
                    writableGitWorkspaces,
                    'full'
                  );
                  if (aborted) break;
                  passFullDiffFingerprint = hashDiffState(fullCollected.diff);
                  if (!passFullDiffFingerprint) {
                    staleVerdict = true;
                  }
                }
              }
            }
          }
          // Re-read interjections AFTER async postDiff check so instructions sent during verification are never swallowed
          const latestBrandNewInterjections = getBrandNewInterjections();
          const effectiveNewInterjections =
            latestBrandNewInterjections.length > 0
              ? latestBrandNewInterjections
              : brandNewInterjections;

          if (!autoFix) {
            if (effectiveNewInterjections.length > 0 && pass < hardMaxPasses) {
              effectiveMaxPasses = Math.min(hardMaxPasses, Math.max(effectiveMaxPasses, pass + 1));
              persistCheckpoint({ effectiveMaxPasses });
              userFollowupReadonlyPass = true;
              recordAndEmit(existing.id, {
                kind: 'system',
                title: `Reviewer 本轮审查完成，检测到开发者中途插话 → 继续由 Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 响应`,
                content: '正在携带你刚才的补充问题 / 裁决继续只读复核...',
                meta: {
                  isCrossDialogue: true,
                  isCrossHandoff: true,
                  crossSessionId,
                  from: 'user',
                  to: 'reviewer',
                  round: pass,
                },
              });
              continue;
            }

            recordAndEmit(existing.id, {
              kind: 'done',
              title: `交叉 Code Review 完成（${initialCheckpoint.reviewerRunner.toUpperCase()} / ${revRes.actualModel} · ${(revRes.durationMs / 1000).toFixed(1)}s）`,
              content:
                verdict === 'PASS'
                  ? staleVerdict
                    ? '结论：PASS（⚠️ 注意：审查期间工作区发生了新改动，该结论仅针对送审前快照，建议核对或重新审查）'
                    : '结论：PASS（未发现阻塞问题，可直接验收提交）'
                  : '结论：NEEDS_FIX（发现待修复项，可一键交由 Coder 自动修复）',
              meta: {
                isCrossDialogue: true,
                crossSessionId,
                verdict,
                reviewScope,
                ...(verdict === 'PASS' && passDiffFingerprint
                  ? {
                      diffFingerprint: passDiffFingerprint,
                      ...(passFullDiffFingerprint ? { fullDiffFingerprint: passFullDiffFingerprint } : {}),
                    }
                  : {}),
                ...(staleVerdict ? { staleVerdict: true } : {}),
              },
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
            if (effectiveNewInterjections.length > 0 && pass < hardMaxPasses) {
              passedDiffHashBeforeInterjection = curDiffHash;
              effectiveMaxPasses = Math.min(hardMaxPasses, Math.max(effectiveMaxPasses, pass + 1));
              persistCheckpoint({ effectiveMaxPasses });
              recordAndEmit(existing.id, {
                kind: 'system',
                title: `Reviewer 本轮给出 PASS，检测到开发者中途插话 → 交由 Coder (${existing.runner.toUpperCase()}) 按人工指令处理`,
                content: '若人工插话需要改码，Coder 处理后将再次交回 Reviewer 复核；若无需改码将直接通过。',
                meta: {
                  isCrossDialogue: true,
                  isCrossHandoff: true,
                  crossSessionId,
                  from: 'reviewer',
                  to: 'coder',
                  round: pass,
                },
              });
            } else {
              recordAndEmit(existing.id, {
                kind: 'done',
                title: staleVerdict
                  ? `双 AI 交叉验证通过（第 ${pass} 轮 PASS · 审查期间工作区有新改动）`
                  : `双 AI 交叉验证通过（第 ${pass} 轮 Reviewer 复核 PASS）`,
                content: staleVerdict
                  ? `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 对送审快照给出了 PASS，但审查期间工作区产生了新修改，建议核对后再提交。`
                  : `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 确认无阻塞问题，代码已可验收提交。`,
                meta: {
                  isCrossDialogue: true,
                  crossSessionId,
                  verdict: 'PASS',
                  reviewScope,
                  ...(passDiffFingerprint ? { diffFingerprint: passDiffFingerprint } : {}),
                  ...(passFullDiffFingerprint ? { fullDiffFingerprint: passFullDiffFingerprint } : {}),
                  ...(staleVerdict ? { staleVerdict: true } : {}),
                },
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
          } else {
            const hasPendingGuidanceForCoder = getUndeliveredInterjections('coder').length > 0;
            if (unchangedSinceLastReview && pass < effectiveMaxPasses && !hasPendingGuidanceForCoder) {
              recordAndEmit(existing.id, {
                kind: 'done',
                title: `双 AI 互审触发防死循环熔断（第 ${pass} 轮 · 代码未产生新改动）`,
                content:
                  'Coder 上一轮未修改代码且 Reviewer 复核仍标记 NEEDS_FIX，说明双方在争议项上存在分歧。已自动停止继续循环，请审阅上方双 AI 对话后由人工拍板。',
                meta: { isCrossDialogue: true, crossSessionId, verdict: 'NEEDS_FIX', stagnated: true },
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

            if (pass >= effectiveMaxPasses) {
              if (effectiveNewInterjections.length > 0 && pass < hardMaxPasses) {
                effectiveMaxPasses = Math.min(hardMaxPasses, pass + 1);
                persistCheckpoint({ effectiveMaxPasses });
              } else {
                recordAndEmit(existing.id, {
                  kind: 'done',
                  title: untilPass
                    ? `双 AI「直至可提交」已触发安全上限（已完成 ${maxFixRounds} 轮自动修复 + 最终复核）`
                    : `双 AI 互审已达上限（已完成 ${maxFixRounds} 轮自动修复 + 最终复核）`,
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
            }

            const hasCoderInterjection = getUndeliveredInterjections('coder').length > 0;
            recordAndEmit(existing.id, {
              kind: 'system',
              title: untilPass
                ? `第 ${pass} 轮交接（直至可提交 · 上限 ${maxFixRounds} 轮）：Reviewer 发现待修项 → 交由 Coder (${existing.runner.toUpperCase()}) 自动修复`
                : `第 ${pass}/${maxFixRounds} 轮交接：Reviewer 发现待修项 → 交由 Coder (${existing.runner.toUpperCase()}) 自动修复`,
              content: hasCoderInterjection
                ? `Reviewer 耗时 ${(revRes.durationMs / 1000).toFixed(1)}s，已附带开发者中途插话（最高优先级）发给 Coder 处理...`
                : `Reviewer 耗时 ${(revRes.durationMs / 1000).toFixed(1)}s，正在将审查清单发给 Coder 直接改码并自检...`,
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

        let coderRes!: Awaited<ReturnType<typeof runActorTurn>>;
        let coderReinterjected = false;
        let coderAttempt = 0;

        while (!aborted) {
          coderAttempt++;
          // P1-04: Precheck ALL writable workspaces (Git + non-Git + direct + isolation) BEFORE advancing synced_* or invoking Coder
          const latestRunPreCoder = getRunById(existing.id) || existing;
          execRoots = await precheckWritableRunWorkspaces(latestRunPreCoder, {
            mode: 'execute',
            permissionMode: coderPerm,
            actionLabel: `第 ${pass} 轮 Coder 自动修复写入`,
            checkDirectConflicts: true,
            excludeRunId: existing.id,
          });

          const latestRunForCoder = getRunById(existing.id) || existing;
          const coderDelta = computeWorkitemContextDelta(latestRunForCoder);
          const coderIsFreshSession = !coderSessionId;
          const coderPrevImages = parseUploadFilenames(latestRunForCoder.synced_user_images);
          const coderPrevAttachments = parseUploadFilenames(latestRunForCoder.synced_user_attachments);
          const coderImgCopy = copyUserImagesWithTracking(
            coderIsFreshSession ? coderDelta.allImageFilenames : coderDelta.newImageFilenames,
            existing.id,
            `xr-coder-img-${crossSessionId.slice(-4)}-r${pass}a${coderAttempt}`
          );
          const coderAttCopy = copyUserAttachmentsWithTracking(
            coderIsFreshSession
              ? coderDelta.allAttachmentFilenames
              : coderDelta.newAttachmentFilenames,
            existing.id,
            `xr-coder-doc-${crossSessionId.slice(-4)}-r${pass}a${coderAttempt}`
          );
          const coderDeltaImages = coderImgCopy.paths;
          const coderDeltaAttachments = coderAttCopy.attachments;
          const coderNotesForPrompt = coderIsFreshSession
            ? coderDelta.latestNotes.trim()
              ? coderDelta.latestNotes
              : undefined
            : coderDelta.notesChanged
              ? coderDelta.latestNotes
              : undefined;
          const coderHasDelta =
            coderNotesForPrompt !== undefined ||
            coderDeltaImages.length > 0 ||
            coderDeltaAttachments.length > 0;
          if (coderHasDelta) {
            recordAndEmit(existing.id, {
              kind: 'system',
              title: coderIsFreshSession
                ? '已同步当前会话「给 AI 的补充」给 Coder'
                : '已同步最新「需求与补充」变更给 Coder',
              content: [
                coderNotesForPrompt !== undefined ? '人工补充要求已同步' : '',
                coderDeltaImages.length > 0 ? `附带 ${coderDeltaImages.length} 张截图` : '',
                coderDeltaAttachments.length > 0 ? `附带 ${coderDeltaAttachments.length} 份附件` : '',
              ]
                .filter(Boolean)
                .join(' · '),
              meta: { isCrossDialogue: true, crossSessionId },
            });
          }

          const freshForCoder = getUndeliveredInterjections('coder');
          const coderInterjectionImages = copyInterjectionImages(
            freshForCoder,
            `xr-coder-uimg-${crossSessionId.slice(-4)}-r${pass}a${coderAttempt}`
          );

          const reviewerLabel = `${initialCheckpoint.reviewerRunner.toUpperCase()} (${lastReviewerActualModel})`;
          const freshCoderWorkspacesBlock = !coderSessionId ? workspacesFactBlock : undefined;
          const freshCoderRepoRules = !coderSessionId ? effectiveRepoExtraRules : undefined;
          const coderPrompt =
            isResumingCoderThisPass || coderReinterjected
              ? buildCoderResumeFixPrompt({
                  reviewMarkdown: lastSummary,
                  reviewerLabel,
                  round: pass,
                  hasExistingSession: Boolean(coderSessionId),
                  customPrompt,
                  reviewScope,
                  workspacesBlock: freshCoderWorkspacesBlock,
                  repoExtraRules: freshCoderRepoRules,
                  updatedUserNotes: coderNotesForPrompt,
                  newAttachments: coderDeltaAttachments,
                  newImagesCount: coderDeltaImages.length,
                  userInterjections,
                  newUserInterjections: freshForCoder,
                  interruptedByUser: coderReinterjected,
                  interjectionImageCount: coderInterjectionImages.length,
                  reviewerAlreadyPassed: Boolean(passedDiffHashBeforeInterjection),
                })
              : buildCoderFixFromReviewPrompt({
                  reviewMarkdown: lastSummary,
                  reviewerLabel,
                  round: pass,
                  customPrompt,
                  reviewScope,
                  workspacesBlock: freshCoderWorkspacesBlock,
                  repoExtraRules: freshCoderRepoRules,
                  updatedUserNotes: coderNotesForPrompt,
                  newAttachments: coderDeltaAttachments,
                  newImagesCount: coderDeltaImages.length,
                  userInterjections,
                  newUserInterjections: freshForCoder,
                  interjectionImageCount: coderInterjectionImages.length,
                  reviewerAlreadyPassed: Boolean(passedDiffHashBeforeInterjection),
                });

          // Commit synced_* strictly inside onLaunched right AFTER Coder CLI actually spawns
          // (never overwrite `user_notes` so concurrent user draft edits are preserved).
          coderRes = await runActorTurn({
            actor: 'coder',
            round: pass,
            phaseLabel: coderReinterjected
              ? `第 ${pass} 轮实时调整修复`
              : isResumingCoderThisPass
                ? `第 ${pass} 轮断点续修`
                : passedDiffHashBeforeInterjection
                  ? `第 ${pass} 轮处理人工插话`
                  : `第 ${pass} 轮自动修复`,
            runner: existing.runner,
            model: coderModel,
            effort: coderEffort,
            provider: coderProvider,
            permissionMode: coderPerm,
            mode: 'execute',
            prompt: coderPrompt,
            imagePaths: [...coderDeltaImages, ...coderInterjectionImages],
            attachmentPaths: coderDeltaAttachments.map((a) => a.localPath),
            resumeSessionId: coderSessionId || undefined,
            persistCoderSession: true,
            onLaunched: () => {
              markInterjectionsDelivered(freshForCoder, 'coder');
              if (coderIsFreshSession) {
                updateAndBroadcastRun(existing.id, {
                  synced_user_notes: coderDelta.latestNotes,
                  synced_user_images: JSON.stringify(coderImgCopy.copiedFilenames),
                  synced_user_attachments: JSON.stringify(coderAttCopy.copiedFilenames),
                });
              } else if (coderHasDelta) {
                updateAndBroadcastRun(existing.id, {
                  synced_user_notes: coderDelta.latestNotes,
                  synced_user_images: JSON.stringify(
                    Array.from(new Set([...coderPrevImages, ...coderImgCopy.copiedFilenames]))
                  ),
                  synced_user_attachments: JSON.stringify(
                    Array.from(new Set([...coderPrevAttachments, ...coderAttCopy.copiedFilenames]))
                  ),
                });
              }
            },
          });

          broadcastToRun(existing.id, 'diff_updated', { crossSessionId, round: pass });

          if (aborted) {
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

          if (resteerRequested) {
            resteerRequested = false;
            coderReinterjected = true;
            recordAndEmit(existing.id, {
              kind: 'system',
              title: `已打断第 ${pass} 轮 Coder (${existing.runner.toUpperCase()}) → 携带开发者最新插话重新修复`,
              content: '正在复用当前会话与工作区，按你的最新指示继续修复...',
              meta: {
                isCrossDialogue: true,
                isCrossHandoff: true,
                crossSessionId,
                from: 'user',
                to: 'coder',
                round: pass,
              },
            });
            continue;
          }

          if (coderRes.exitCode === 130) {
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
          break;
        }

        if (aborted) break;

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

        // If Reviewer had already returned PASS on `passedDiffHashBeforeInterjection` and Coder
        // confirmed the user's interjection required no code edits (diff hash unchanged & no newer interjection),
        // finish immediately with PASS without wasting an extra Reviewer round!
        if (passedDiffHashBeforeInterjection && getBrandNewInterjections().length === 0) {
          const postCoderCollected = await collectMultiWorkspaceDiff(
            writableGitWorkspaces,
            reviewScope,
            checkpoint.baseHeadOids ||
              (primaryGitWs && checkpoint.baseHeadOid
                ? { [primaryGitWs.id]: checkpoint.baseHeadOid }
                : undefined)
          );
          if (aborted) break;
          const postCoderHash = hashDiffState(postCoderCollected.diff);
          if (
            getBrandNewInterjections().length === 0 &&
            Boolean(postCoderHash) &&
            postCoderHash === passedDiffHashBeforeInterjection
          ) {
            let fullPassFp = reviewScope === 'full' ? postCoderHash : '';
            if (!fullPassFp) {
              const fullPostCollected = await collectMultiWorkspaceDiff(
                writableGitWorkspaces,
                'full'
              );
              if (aborted) break;
              fullPassFp = hashDiffState(fullPostCollected.diff);
            }
            // Re-check interjections AFTER the final async full-diff fetch so instructions accepted mid-await are never swallowed
            if (getBrandNewInterjections().length === 0) {
              const fastPassStale = !fullPassFp;
              recordAndEmit(existing.id, {
                kind: 'done',
                title: fastPassStale
                  ? `双 AI 交叉验证通过（第 ${pass} 轮 PASS · 无法生成完整全量指纹，建议人工复核）`
                  : `双 AI 交叉验证通过（第 ${pass} 轮 PASS · Coder 已确认人工插话无需改码）`,
                content: fastPassStale
                  ? `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 已确认通过且 Coder 核实无需改码，但全量 Diff 指纹不可用，建议人工核对后再提交。`
                  : `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 已确认通过，且 Coder 核实开发者中途插话无需修改代码，当前改动可直接验收提交。`,
                meta: {
                  isCrossDialogue: true,
                  crossSessionId,
                  verdict: 'PASS',
                  reviewScope,
                  diffFingerprint: postCoderHash,
                  ...(fullPassFp ? { fullDiffFingerprint: fullPassFp } : {}),
                  ...(fastPassStale ? { staleVerdict: true } : {}),
                },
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
          }
        }

        const hasReviewerInterjection = getUndeliveredInterjections('reviewer').length > 0;
        persistCheckpoint({
          pass: pass + 1,
          stage: 'reviewer',
          lastCoderReply,
          status: 'running',
        });
        recordAndEmit(existing.id, {
          kind: 'system',
          title: `第 ${pass} 轮修复完成（${(coderRes.durationMs / 1000).toFixed(1)}s）→ 交回 Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 复核新 Diff`,
          content: hasReviewerInterjection
            ? '已重新计算最新代码变更并附带 Coder 回复说明与开发者中途插话，进入下一轮只读复核...'
            : '已重新计算最新代码变更并附带 Coder 回复说明，进入下一轮只读复核...',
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
      if (activeCrossSessions.get(existing.id) === crossController) {
        activeCrossSessions.delete(existing.id);
      }
      if (completedNormally && !aborted && onDrainQueue && hasQueuedFollowups(existing.id)) {
        setTimeout(() => onDrainQueue(existing.id), 80);
      }
    }
  })();

  return { run: updated, crossSessionId };
}

export async function startCrossReviewLoopSession(
  input: {
    runId: string;
    reviewerRunner: RunnerType;
    reviewerModel?: string;
    reviewerEffort?: string;
    autoFix?: boolean;
    untilPass?: boolean;
    maxFixRounds?: number;
    customPrompt?: string;
    reviewScope?: CrossReviewScope;
  },
  onDrainQueue?: (runId: string) => void
): Promise<{ run: RunRecord; crossSessionId: string }> {
  if (isUpdateInProgress()) {
    throw Object.assign(
      new Error('工作台正在执行自动更新，请等待更新完成后再启动交叉验证'),
      { status: 409 }
    );
  }
  const releaseControl = acquireRunControlLock(input.runId, '启动双 AI 交叉验证');
  try {
    const existing = getRunById(input.runId);
    if (!existing) throw new Error('执行记录不存在');
    if (activeHandles.has(input.runId) || steeringRuns.has(input.runId)) {
      throw new Error('该任务当前正在运行中，请等待本轮结束或先中止后再启动交叉验证');
    }
    const writableGit = getWritableGitRunWorkspaces(existing);
    if (writableGit.length === 0) {
      throw new Error('当前会话没有可写 Git 工作区，无法启动交叉验证');
    }
    for (const ws of writableGit) {
      const wsPath = getEffectiveWorkspacePath(ws);
      if (!wsPath || !fs.existsSync(wsPath)) {
        throw new Error(
          `工作区「${ws.repo_name || ws.id}」的目录不存在或已被清理，请先恢复工作区后再启动交叉验证`
        );
      }
      if (isRepoMergeActive(wsPath)) {
        throw Object.assign(
          new Error(`工作区「${ws.repo_name || ws.id}」正在执行写入或目录清理，请稍候完成后再启动交叉验证`),
          { status: 409 }
        );
      }
    }

    const autoFix = input.autoFix === true;
    const untilPass = autoFix && input.untilPass === true;
    const maxFixRounds = clampFixRounds(autoFix, untilPass, input.maxFixRounds);
    const crossSessionId = `xr-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;

    return await launchCrossReviewLoop(
      existing,
      {
        crossSessionId,
        reviewerRunner: input.reviewerRunner,
        reviewerModel: (input.reviewerModel || '').trim(),
        reviewerEffort: (input.reviewerEffort || '').trim(),
        autoFix,
        untilPass,
        maxFixRounds,
        customPrompt: (input.customPrompt || '').trim(),
        reviewScope: input.reviewScope === 'uncommitted' ? 'uncommitted' : 'full',
        reviewerSessionId: '',
        pass: 1,
        stage: existing.session_id ? 'brief' : 'reviewer',
        lastDiffHash: '',
        lastReviewSummary: '',
        lastReviewerActualModel: '',
        lastCoderReply: '',
        status: 'running',
        updatedAt: Date.now(),
      },
      false,
      onDrainQueue
    );
  } finally {
    releaseControl();
  }
}

export async function resumeCrossReviewLoopSession(
  runId: string,
  onDrainQueue?: (runId: string) => void
): Promise<{ run: RunRecord; crossSessionId: string }> {
  if (isUpdateInProgress()) {
    throw Object.assign(
      new Error('工作台正在执行自动更新，请等待更新完成后再续跑交叉验证'),
      { status: 409 }
    );
  }
  const releaseControl = acquireRunControlLock(runId, '续跑双 AI 交叉验证');
  try {
    const existing = getRunById(runId);
    if (!existing) throw new Error('执行记录不存在');
    if (activeHandles.has(runId) || steeringRuns.has(runId)) {
      throw new Error('该任务当前正在运行中，请等待本轮结束或先中止');
    }
    const writableGit = getWritableGitRunWorkspaces(existing);
    if (writableGit.length === 0) {
      throw new Error('当前会话没有可写 Git 工作区，无法续跑交叉验证');
    }
    for (const ws of writableGit) {
      const wsPath = getEffectiveWorkspacePath(ws);
      if (!wsPath || !fs.existsSync(wsPath)) {
        throw new Error(
          `工作区「${ws.repo_name || ws.id}」的目录不存在或已被清理，无法续跑交叉验证`
        );
      }
      if (isRepoMergeActive(wsPath)) {
        throw Object.assign(
          new Error(`工作区「${ws.repo_name || ws.id}」正在执行写入或目录清理，请稍候完成后再续跑交叉验证`),
          { status: 409 }
        );
      }
    }

    const checkpoint = getResumableCrossCheckpoint(existing);
    if (!checkpoint) {
      throw new Error('当前任务没有可续跑的双 AI 互审断点，请前往审阅页重新发起互审');
    }

    return await launchCrossReviewLoop(existing, checkpoint, true, onDrainQueue);
  } finally {
    releaseControl();
  }
}
