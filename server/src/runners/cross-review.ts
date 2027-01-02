import crypto from 'node:crypto';
import fs from 'node:fs';
import { normalizePathForCompare } from '../config.js';
import {
  countRunUserEvents,
  getRepoById,
  getRunById,
  getTestEnvProfileById,
  getWorkitemPrefs,
  listRunEvents,
  recentRunMessages,
  upsertWorkitemPrefs,
  type CrossReviewCheckpoint,
  type CrossReviewExecutionMode,
  type CrossReviewIncrementalContext,
  type CrossReviewScope,
  type CrossUserInterjection,
  type RunEventRecord,
  type RunRecord,
  type RunWorkspaceRecord,
} from '../db/index.js';
import {
  assertWorktreeBranchMatch,
  getGitHeadOid,
  getWorktreeDiff,
  isGitAncestor,
  type WorktreeDiffResult,
} from '../git/service.js';
import { collectTestEnvSecrets, createRunSecretRedactor } from '../testing/service.js';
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
  ensureRunnerModelsCatalog,
  getPreferredPiDefaultModel,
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
  inspectPiSessionTranscriptStatus,
  resolveSafePiSessionStorage,
  type PiSessionLookupOptions,
  type PiSessionLookupStatus,
} from './pi.js';
import {
  acquireRunControlLock,
  acquireWorkspaceWriteLocks,
  activeHandles,
  beginRunRuntimeSession,
  bindRunSessionSecretPoolSessionId,
  clearRunSessionSecretPool,
  createPendingHandle,
  endRunRuntimeSession,
  getRunSessionSecretPool,
  hasActiveDirectRunOnPath,
  hasActiveDirectRunOnRepo,
  isRepoCommonMergeActive,
  isRepoMergeActive,
  markRunSessionProgress,
  recordRunSessionSecrets,
  SCRATCH_REPO_ID,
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
  snapshotContainerShell,
  snapshotReferenceRoots,
  validateExecutionRootIsolation,
  verifyContainerShellUnchanged,
  verifyReferenceRootsUnchanged,
  type ContainerShellSnapshot,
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
// P1-04: Process-local in-memory secret pools keyed by crossSessionId (NEVER persisted to DB)
// so pausing & resuming a verify cross-review still redacts historical credentials even after key rotation!
const MAX_TRACKED_SECRET_SESSIONS = 64;
const crossSessionSecretPools = new Map<string, Set<string>>();

function getOrCreateSessionSecretPool(crossSessionId: string): Set<string> {
  let pool = crossSessionSecretPools.get(crossSessionId);
  if (!pool) {
    if (crossSessionSecretPools.size >= MAX_TRACKED_SECRET_SESSIONS) {
      const oldestKey = crossSessionSecretPools.keys().next().value;
      if (oldestKey) crossSessionSecretPools.delete(oldestKey);
    }
    pool = new Set<string>();
    crossSessionSecretPools.set(crossSessionId, pool);
  }
  return pool;
}

export function clearCrossSessionSecretPools(): void {
  crossSessionSecretPools.clear();
}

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

/**
 * Inspects a run's persisted cross-review integrity block state WITHOUT requiring the
 * worktree directory to still exist on disk (P1-03). Used to enforce uniform HTTP 409
 * interception across /continue, /queue, /steer, /review-diff, /review-diff/resume,
 * and to ensure /review-diff/acknowledge-integrity can always clear cross_state even
 * after a worktree has been cleaned up.
 */
export function getCrossIntegrityBlockState(
  run: RunRecord,
  events?: RunEventRecord[]
): {
  crossSessionId: string;
  integrityStatus?: CrossReviewCheckpoint['integrityStatus'];
  integrityViolation: string;
} | null {
  if (run.cross_state && run.cross_state.trim()) {
    try {
      const parsed = JSON.parse(run.cross_state) as CrossReviewCheckpoint;
      if (parsed && parsed.crossSessionId) {
        const explicitViolation =
          typeof parsed.integrityViolation === 'string' ? parsed.integrityViolation.trim() : '';
        const isPendingVerify =
          parsed.reviewExecutionMode === 'verify' && parsed.integrityStatus === 'pending';
        if (explicitViolation || isPendingVerify) {
          return {
            crossSessionId: parsed.crossSessionId,
            integrityStatus: parsed.integrityStatus,
            integrityViolation:
              explicitViolation ||
              '上次 Reviewer 实测验证尚未完成工作区完整性核验（进程可能异常中断），禁止直接续跑，请人工核查工作区改动后再解除拦截。',
          };
        }
        return null;
      }
    } catch {
      // fall through
    }
  }
  if (run.status === 'failed' || run.status === 'aborted') {
    const evList = events ?? listRunEvents(run.id);
    for (let i = evList.length - 1; i >= 0; i--) {
      const ev = evList[i];
      const m = parseSafeEventMeta(ev.meta);
      if (m.integrityAcknowledged === true) return null;
      if (m.isCrossDialogue !== true) return null;
      if (m.reviewerIntegrityViolation === true && ev.content.trim()) {
        return {
          crossSessionId: typeof m.crossSessionId === 'string' ? m.crossSessionId : '',
          integrityStatus: 'violation',
          integrityViolation: ev.content.trim(),
        };
      }
      if (ev.kind === 'done' && (m.verdict === 'PASS' || m.verdict === 'NEEDS_FIX')) {
        return null;
      }
    }
  }
  return null;
}

export function getResumableCrossCheckpoint(
  run: RunRecord,
  events?: RunEventRecord[]
): CrossReviewCheckpoint | null {
  const writableGit = getWritableGitRunWorkspaces(run);
  const hasAnyWorkspace =
    Boolean(run.worktree_path) || writableGit.some((w) => Boolean(getEffectiveWorkspacePath(w)));
  if (!hasAnyWorkspace && !getCrossIntegrityBlockState(run, events)) {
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
        const reviewExecutionMode: CrossReviewExecutionMode =
          parsed.reviewExecutionMode === 'verify' ? 'verify' : 'static';
        // P0-02: Never allow a non-autoFix checkpoint to resume into writable Coder execute
        const safeStage = parsed.stage === 'coder' && !parsed.autoFix ? 'reviewer' : parsed.stage;
        const explicitViolation =
          typeof parsed.integrityViolation === 'string' && parsed.integrityViolation.trim()
            ? parsed.integrityViolation.trim()
            : '';
        // P1-02: An interrupted verify turn still in 'pending' integrity state must fail closed
        const pendingViolation =
          !explicitViolation &&
          reviewExecutionMode === 'verify' &&
          parsed.integrityStatus === 'pending'
            ? '上次 Reviewer 实测验证尚未完成工作区完整性核验（进程可能异常中断），禁止直接断点续跑，请人工核查工作区改动后再重新发起互审。'
            : '';
        const finalViolation = explicitViolation || pendingViolation;
        return {
          ...parsed,
          stage: safeStage,
          reviewExecutionMode,
          ...(parsed.integrityStatus ? { integrityStatus: parsed.integrityStatus } : {}),
          ...(finalViolation ? { integrityViolation: finalViolation } : {}),
          status: 'interrupted',
        };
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
  const reviewExecutionMode: CrossReviewExecutionMode =
    bannerMeta.reviewExecutionMode === 'verify' ? 'verify' : 'static';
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
  let stage: 'brief' | 'reviewer' | 'coder' = 'reviewer';
  let sawCoderFixHandoff = false;
  let lastReviewSummary = '';
  let lastReviewerActualModel = reviewerModel || rawRevRunner.toUpperCase();
  let lastCoderReply = '';
  let integrityViolation = '';

  for (let i = bannerIdx + 1; i < evList.length; i++) {
    const ev = evList[i];
    const m = parseSafeEventMeta(ev.meta);
    if (m.crossSessionId !== targetSessionId) continue;

    if (m.reviewerIntegrityViolation === true && ev.content.trim()) {
      integrityViolation = ev.content.trim();
    }

    if (m.isBriefHandoff === true) {
      pass = 1;
      stage = 'reviewer';
      continue;
    }

    if (m.isCrossHandoff === true) {
      const r = typeof m.round === 'number' && m.round >= 1 ? m.round : pass;
      if (m.to === 'coder' && autoFix) {
        pass = r;
        stage = 'coder';
        sawCoderFixHandoff = true;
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
      // P0-02: Coder context brief (`stage: 'brief'` or before any Reviewer->Coder fix handoff)
      // MUST NEVER be reconstructed as writable `stage: 'coder'`, especially when `autoFix === false`!
      const isBriefEvent =
        m.isBriefTurn === true ||
        m.stage === 'brief' ||
        (typeof m.phaseLabel === 'string' && m.phaseLabel.includes('上下文参考'));
      if (isBriefEvent || !autoFix || (!sawCoderFixHandoff && m.stage !== 'coder')) {
        stage = isBriefEvent ? 'brief' : 'reviewer';
      } else {
        stage = 'coder';
        if (ev.kind === 'message' && ev.content.trim()) {
          lastCoderReply = ev.content.trim();
        }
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
    reviewExecutionMode,
    ...(baseHeadOid ? { baseHeadOid } : {}),
    ...(baseHeadOids ? { baseHeadOids } : {}),
    ...(integrityViolation ? { integrityViolation } : {}),
    reviewerSessionId,
    pass,
    stage: stage === 'coder' && !autoFix ? 'reviewer' : stage,
    lastReviewSummary,
    lastReviewerActualModel,
    lastCoderReply,
    status: 'interrupted',
    interruptedReason: interruptedReason || '双 AI 互审被中断',
    updatedAt: run.updated_at,
  };
}

async function assertReviewerVerifyWorkspaceReady(run: RunRecord, actionLabel: string) {
  const execRoots = validateExecutionRootIsolation(run, {
    mode: 'execute',
    permissionMode: 'workspace',
  });
  const allWorkspaces = resolveRunWorkspaces(run);
  const multi = allWorkspaces.length > 1;
  for (const ws of allWorkspaces) {
    const wsPath = getEffectiveWorkspacePath(ws);
    const label = ws.repo_name || ws.repo_id || ws.id;
    if (!wsPath || !fs.existsSync(wsPath)) {
      throw Object.assign(
        new Error(`工作区「${label}」目录不存在或已被清理，无法执行「${actionLabel}」`),
        { status: 400 }
      );
    }
    const wsRepo =
      ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID ? getRepoById(ws.repo_id) : undefined;
    // P1-05: Enforce direct-mode conflict checks on ALL direct workspaces (writable AND readonly refs)
    if (ws.workspace_mode === 'direct') {
      const busyByPath = hasActiveDirectRunOnPath(wsPath, run.id);
      const busyByRepo =
        !busyByPath && ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID
          ? hasActiveDirectRunOnRepo(ws.repo_id, run.id)
          : undefined;
      const busyDirect = busyByPath || busyByRepo;
      if (busyDirect) {
        throw Object.assign(
          new Error(
            `工作区「${label}」已有主目录直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其结束后再执行「${actionLabel}」。`
          ),
          { status: 409 }
        );
      }
    }
    if (isWorkspaceGit(ws)) {
      if (
        isRepoCommonMergeActive(wsPath) ||
        (wsRepo?.local_path && isRepoCommonMergeActive(wsRepo.local_path)) ||
        isRepoMergeActive(wsPath, run.id)
      ) {
        throw Object.assign(
          new Error(
            `仓库「${label}」当前正在执行本地分支合并，请等待合并完成后再执行「${actionLabel}」。`
          ),
          { status: 409 }
        );
      }
      // P1-05: Validate Git repo identity AND exact expected branch on ALL Git workspaces
      // (`requireRepoIdentityMatch: true` fails closed with HTTP 409 if repo_common_dir is missing or mismatched;
      // `requireWritable: false` preserves single-round review on protected branches like `develop` while blocking wrong branches/detached HEAD!)
      const effectiveRepoIdentity = (
        ws.repo_common_dir ||
        (ws.role === 'primary' ? run.repo_common_dir : '') ||
        ''
      ).trim();
      if (ws.access === 'write') {
        await assertWorktreeBranchMatch(wsPath, ws.branch_name || '', {
          requireWritable: false,
          requireRepoIdentityMatch: true,
          requireExactBranch: true,
          actionLabel: multi ? `${actionLabel}（${label}）` : actionLabel,
          branchRules: wsRepo,
          expectedRepoIdentity: effectiveRepoIdentity || undefined,
        });
      } else {
        await assertWorktreeBranchMatch(wsPath, '', {
          requireWritable: false,
          requireRepoIdentityMatch: true,
          requireExactBranch: false,
          actionLabel: multi ? `${actionLabel}（只读参考 ${label}）` : `${actionLabel}（只读参考）`,
          expectedRepoIdentity: effectiveRepoIdentity || undefined,
        });
      }
    }
  }
  return execRoots;
}

function dedupeNormalizedPaths(paths: string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of paths) {
    const clean = (raw || '').trim();
    if (!clean) continue;
    const norm = normalizePathForCompare(clean);
    if (!norm || seen.has(norm)) continue;
    seen.set(norm, clean);
  }
  return Array.from(seen.values());
}

async function launchCrossReviewLoop(
  existing: RunRecord,
  initialCheckpoint: CrossReviewCheckpoint,
  isResume: boolean,
  onDrainQueue?: (runId: string) => void,
  launchRunnerFn: typeof launchRunnerProcess = launchRunnerProcess,
  testHooks?: {
    countUserEventsFn?: typeof countRunUserEvents;
    getWritableGitWorkspacesFn?: typeof getWritableGitRunWorkspaces;
    ensureModelsCatalogFn?: (runner: RunnerType) => Promise<unknown>;
    hasPiSessionTranscriptFn?: (sessionId: string, opts?: PiSessionLookupOptions) => boolean;
    inspectPiSessionTranscriptStatusFn?: (
      sessionId: string,
      opts?: PiSessionLookupOptions
    ) => PiSessionLookupStatus;
  }
): Promise<{ run: RunRecord; crossSessionId: string }> {
  const autoFix = initialCheckpoint.autoFix === true;
  const untilPass = autoFix && initialCheckpoint.untilPass === true;
  const maxFixRounds = clampFixRounds(autoFix, untilPass, initialCheckpoint.maxFixRounds);
  const baseMaxReviewPasses = autoFix ? maxFixRounds + 1 : 1;
  const hardMaxPasses = baseMaxReviewPasses + 3;
  const reviewScope: CrossReviewScope =
    initialCheckpoint.reviewScope === 'uncommitted' ? 'uncommitted' : 'full';
  const reviewExecutionMode: CrossReviewExecutionMode =
    initialCheckpoint.reviewExecutionMode === 'verify' ? 'verify' : 'static';
  const isVerifyReview = reviewExecutionMode === 'verify';

  // Reserve slot before async diff/inspect checks so concurrent clicks cannot launch two cross-reviews
  const pending = createPendingHandle(existing.id);

  let writableGitWorkspaces: ReturnType<typeof getWritableGitRunWorkspaces> = [];
  let writableAllWorkspaces: ReturnType<typeof getWritableRunWorkspaces> = [];
  let isMultiGit = false;
  let primaryGitWs: ReturnType<typeof getWritableGitRunWorkspaces>[number] | undefined;
  let execRoots!: ReturnType<typeof resolveRunExecutionRoots>;
  const getWritableGitWorkspacesExec =
    testHooks?.getWritableGitWorkspacesFn || getWritableGitRunWorkspaces;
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
  let crossRuntimeSession: { sessionToken: string; attemptId: string; attemptSeq: number } | null = null;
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
    writableGitWorkspaces = getWritableGitWorkspacesExec(existing);
    writableAllWorkspaces = getWritableRunWorkspaces(existing);
    isMultiGit = writableGitWorkspaces.length > 1;
    primaryGitWs = writableGitWorkspaces[0];
    execRoots = resolveRunExecutionRoots(existing);

    if (writableGitWorkspaces.length === 0) {
      throw new Error('当前会话没有可写 Git 工作区，无法进行双 AI 互审');
    }
    // P0-01: Never elevate Coder to 'full' when readonly reference directories are bound!
    const effectiveCoderPerm: PermissionMode =
      existing.permission_mode === 'full' && execRoots.referenceRoots.length === 0
        ? 'full'
        : 'workspace';
    const needsActiveExecution = autoFix || isVerifyReview;
    execRoots = validateExecutionRootIsolation(existing, {
      mode: needsActiveExecution ? 'execute' : 'plan',
      permissionMode: autoFix
        ? effectiveCoderPerm
        : isVerifyReview
          ? 'workspace'
          : 'readonly',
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
    if (isVerifyReview) {
      execRoots = await assertReviewerVerifyWorkspaceReady(existing, '双 AI Reviewer 实测验证');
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
      reviewExecutionMode,
      integrityStatus: undefined,
      integrityViolation: undefined,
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

    crossRuntimeSession = beginRunRuntimeSession(existing.id, '正在准备双 AI 交叉验证');
    updated = updateAndBroadcastRun(existing.id, {
      status: 'running',
      error_message: '',
      cross_state: JSON.stringify(checkpoint),
    })!;
    markedRunning = true;

    let loopSettled = false;
    const loopDone = new Promise<{ exitCode: number; summary: string; error?: string }>((r) => {
      resolveLoopDone = (res) => {
        if (loopSettled) return;
        loopSettled = true;
        r(res);
      };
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
        // Pi P2-01 / P2-02: Compute actual interrupt capability (`currentChild` present) BEFORE
        // checking the hard pass ceiling so an interrupt request during post-turn verification
        // (`currentChild === null`) cannot bypass the ceiling and degrade into an undeliverable `next_handoff`.
        const shouldInterruptNow = Boolean(interruptCurrent && currentChild);
        if (!shouldInterruptNow && currentStage !== 'brief' && currentPass >= hardMaxPasses) {
          throw Object.assign(
            new Error(
              `本轮双 AI 互审已达安全轮次上限（第 ${hardMaxPasses} 轮），无法追加下一棒插话；请等待本轮结束后重新发起互审`
            ),
            { status: 409 }
          );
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

    if (!isResume) {
      const dialogueModeStr = !autoFix ? 'single' : untilPass ? 'until-pass' : 'loop-2';
      upsertWorkitemPrefs(existing.workitem_id, {
        review_runner: initialCheckpoint.reviewerRunner,
        review_model: (initialCheckpoint.reviewerModel || '').trim(),
        review_effort: revEffort,
        review_dialogue_mode: dialogueModeStr,
        review_execution_mode: reviewExecutionMode,
        review_custom_prompt: customPrompt,
      });
    }

    const scopeLabel =
      reviewScope === 'uncommitted'
        ? `范围：仅未提交改动（基线 ${checkpoint.baseHeadOid ? checkpoint.baseHeadOid.slice(0, 8) : 'HEAD'}）`
        : '范围：全量需求审查';
    const execModeLabel = isVerifyReview
      ? '方式：实测验证（可浏览器/MCP/命令，禁写源码）'
      : '方式：纯静态只读';
    const bannerMetaParts = [
      scopeLabel,
      execModeLabel,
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
          ? `主 AI 上下文交底 → 第 1 轮 Reviewer ${isVerifyReview ? '实测审查' : '只读审查'}`
          : checkpoint.stage === 'coder'
            ? `第 ${checkpoint.pass} 轮 Coder 自动修复 → 自动衔接第 ${checkpoint.pass + 1} 轮 Reviewer 复核`
            : `第 ${checkpoint.pass} 轮 Reviewer ${isVerifyReview ? '实测审查' : '只读审查'}`;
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
          reviewExecutionMode,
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
          : `启动交叉 AI Code Review（Reviewer: ${reviewerTag}${reviewScope === 'uncommitted' ? ' · 仅未提交改动' : ''}${isVerifyReview ? ' · 实测验证' : ' · 纯静态'}）`,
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
          reviewExecutionMode,
          ...(checkpoint.baseHeadOid ? { baseHeadOid: checkpoint.baseHeadOid } : {}),
          ...(checkpoint.baseHeadOids ? { baseHeadOids: checkpoint.baseHeadOids } : {}),
          reviewerRunner: initialCheckpoint.reviewerRunner,
          reviewerModel: revModel,
          coderRunner: existing.runner,
          coderModel: existing.actual_model || coderModel,
        },
      });
    }

    activeHandles.set(existing.id, compositeHandle);
    activeCrossSessions.set(existing.id, crossController);
    pending.finish();
  } catch (err) {
    if (crossRuntimeSession) {
      endRunRuntimeSession(existing.id, crossRuntimeSession.sessionToken);
    }
    pending.finish({ exitCode: 1, summary: '' });
    if (markedRunning) {
      const msg = err instanceof Error ? err.message : String(err);
      updateAndBroadcastRun(existing.id, { status: 'failed', error_message: msg });
    }
    throw err;
  }

  void (async () => {
    let completedNormally = false;
    let reviewerSessionId = checkpoint.reviewerSessionId || '';
    let coderSessionId = existing.session_id || '';
    let lastCoderReply = checkpoint.lastCoderReply || '';
    let lastSummary = checkpoint.lastReviewSummary || '';
    let lastReviewerActualModel =
      checkpoint.lastReviewerActualModel || revModel || initialCheckpoint.reviewerRunner.toUpperCase();
    let stepTurn = 1;
    let dispatchedSecretPool = new Set<string>();
    const countUserEventsExec = testHooks?.countUserEventsFn || countRunUserEvents;

    try {
      stepTurn = countUserEventsExec(existing.id) + 1;
      // R2-P1-03: Keep a loop-scoped Coder secret snapshot independent of global Map LRU eviction
      // so historical Coder credentials stay redacted for the entire lifetime of this cross-review.
      const coderCrossSecretSnapshot = new Set<string>();
      const initialCoderPool = getRunSessionSecretPool(
        existing.id,
        existing.runner,
        coderSessionId || undefined
      );
      if (initialCoderPool) {
        for (const s of initialCoderPool) coderCrossSecretSnapshot.add(s);
      }
      // Pi P1-01: Also protect resumed Coder sessions inside cross-review against unredacted
      // historical test-env secrets after server restart!
      if (coderSessionId && existing.test_env_id) {
        const hadCoderSecrets =
          (existing.test_env_updated_at || 0) > 0 || (existing.test_executed_at || 0) > 0;
        const coderMemPool = getRunSessionSecretPool(existing.id, existing.runner, coderSessionId);
        if (hadCoderSecrets && !coderMemPool) {
          const curCoderEnv = getTestEnvProfileById(existing.test_env_id) || null;
          const curTs = curCoderEnv?.updated_at || 0;
          const prevTs = existing.test_env_updated_at || 0;
          if (
            Boolean(existing.session_has_rotated_secrets) ||
            !curCoderEnv ||
            prevTs === 0 ||
            curTs !== prevTs
          ) {
            coderSessionId = '';
            coderCrossSecretSnapshot.clear();
            clearRunSessionSecretPool(existing.id);
            updateAndBroadcastRun(existing.id, {
              session_id: '',
              session_has_rotated_secrets: 0,
            });
            recordAndEmit(existing.id, {
              kind: 'system',
              title: '检测到重启后测试环境凭据状态可能变更，已重置 Coder 会话以防旧凭据回显',
              content: '互审期间 Coder 将开启新会话并继承完整任务与审查上下文。',
              meta: { isCrossDialogue: true, crossSessionId },
            });
          } else {
            // Pi P1-03: Immediately anchor the verified pre-async credentials into BOTH the global
            // session pool and our loop-local snapshot so concurrent rotation or eviction cannot
            // drop redaction for credentials already present in the resumed Coder session.
            const anchoredSecrets = collectTestEnvSecrets(curCoderEnv);
            for (const s of anchoredSecrets) coderCrossSecretSnapshot.add(s);
            recordRunSessionSecrets(
              existing.id,
              existing.runner,
              anchoredSecrets,
              { sessionId: coderSessionId }
            );
          }
        }
      }
      const collectCoderRedactSecrets = (): string[] => {
        const set = new Set<string>(dispatchedSecretPool);
        for (const s of coderCrossSecretSnapshot) set.add(s);
        const coderMemPool = getRunSessionSecretPool(
          existing.id,
          existing.runner,
          coderSessionId || undefined
        );
        if (coderMemPool) {
          for (const s of coderMemPool) {
            set.add(s);
            coderCrossSecretSnapshot.add(s);
          }
        }
        if (existing.test_env_id) {
          const curEnv = getTestEnvProfileById(existing.test_env_id) || null;
          if (curEnv) {
            for (const s of collectTestEnvSecrets(curEnv)) {
              set.add(s);
              coderCrossSecretSnapshot.add(s);
            }
          }
        }
        return Array.from(set);
      };
      // P1-04: Session-scoped in-memory secret pool survives pause/resume in the same server process;
      // if the server restarted (pool absent) and testEnv rotated since last turn, drop old reviewerSessionId
      // so an un-redactable historical session is never resumed!
      const hadInMemoryPool = crossSessionSecretPools.has(crossSessionId);
      dispatchedSecretPool = getOrCreateSessionSecretPool(crossSessionId);
      if (isResume && isVerifyReview && reviewerSessionId && existing.test_env_id) {
        const currentEnvOnResume = getTestEnvProfileById(existing.test_env_id) || null;
        const prevEnvTs = checkpoint.testEnvUpdatedAt;
        const curEnvTs = currentEnvOnResume?.updated_at || 0;
        // P1-04 + R4-P1-02: Fail closed after server restart whenever the in-memory secret pool is absent
        // AND we cannot positively prove the resumed session holds ONLY current DB secrets
        // (either it previously absorbed rotated secrets, lacks testEnvUpdatedAt, or timestamp differs).
        if (
          !hadInMemoryPool &&
          (checkpoint.reviewerSessionHasRotatedSecrets === true ||
            prevEnvTs === undefined ||
            curEnvTs !== prevEnvTs)
        ) {
          reviewerSessionId = '';
          persistCheckpoint({
            reviewerSessionId: '',
            reviewerSessionHasRotatedSecrets: false,
            testEnvUpdatedAt: curEnvTs,
          });
          recordAndEmit(existing.id, {
            kind: 'system',
            title: '检测到重启后测试环境凭据状态可能变更，已重置 Reviewer 会话以防旧凭据回显',
            content: '本轮续跑将使用最新测试环境配置重新建立 Reviewer 实测会话。',
            meta: { isCrossDialogue: true, crossSessionId },
          });
        } else if (!hadInMemoryPool && currentEnvOnResume) {
          // Pi P1-03: Anchor verified pre-async credentials into the Reviewer session pool immediately
          // so concurrent credential rotation during async diff/Yunxiao setup stays redacted.
          for (const s of collectTestEnvSecrets(currentEnvOnResume)) {
            dispatchedSecretPool.add(s);
          }
        }
      }

      // P1-05 + R2-P1-02 + R2-P1-04: Verify Pi CLI transcript files before resuming Coder/Reviewer
      // (both at loop start AND before each subsequent round in case deleted mid-loop).
      // Distinguishes `unsafe` / `unavailable` (fail closed WITHOUT clearing DB bindings) from `missing`
      // (cleanly reset session ID and rebuild full prompt context).
      const shouldVerifyPiTranscript =
        launchRunnerFn === launchRunnerProcess ||
        Boolean(testHooks?.inspectPiSessionTranscriptStatusFn) ||
        Boolean(testHooks?.hasPiSessionTranscriptFn);
      const inspectPiStatusForCross = (
        sessionId: string,
        opts: PiSessionLookupOptions
      ): PiSessionLookupStatus => {
        if (testHooks?.inspectPiSessionTranscriptStatusFn) {
          return testHooks.inspectPiSessionTranscriptStatusFn(sessionId, opts);
        }
        if (testHooks?.hasPiSessionTranscriptFn) {
          return testHooks.hasPiSessionTranscriptFn(sessionId, opts)
            ? {
                status: 'found',
                transcript: { filePath: '', dir: '', source: 'native' },
              }
            : { status: 'missing' };
        }
        return inspectPiSessionTranscriptStatus(sessionId, opts);
      };
      const buildPiProtectedOptsForRoots = (
        roots: ReturnType<typeof resolveRunExecutionRoots>
      ): PiSessionLookupOptions => ({
        cwd: roots.cwd || existing.worktree_path,
        protectedWorkspaceRoots: dedupeNormalizedPaths([
          roots.cwd,
          existing.worktree_path,
          ...roots.allWorkspacePaths,
          ...roots.writableRoots,
          ...roots.referenceRoots,
        ]),
        writableRoots: roots.writableRoots,
        referenceRoots: roots.referenceRoots,
      });
      const verifyPiCoderSessionLive = (
        roots: ReturnType<typeof resolveRunExecutionRoots>
      ): void => {
        if (!shouldVerifyPiTranscript || existing.runner !== 'pi' || !coderSessionId) return;
        const status = inspectPiStatusForCross(coderSessionId, buildPiProtectedOptsForRoots(roots));
        if (status.status === 'unsafe') {
          throw Object.assign(new Error(status.reason), { status: 403 });
        }
        if (status.status === 'unavailable') {
          throw Object.assign(new Error(status.reason), { status: 409 });
        }
        if (status.status === 'missing') {
          coderSessionId = '';
          coderCrossSecretSnapshot.clear();
          clearRunSessionSecretPool(existing.id);
          updateAndBroadcastRun(existing.id, {
            session_id: '',
            session_has_rotated_secrets: 0,
          });
          recordAndEmit(existing.id, {
            kind: 'system',
            title: '未找到原 Pi Coder 会话文件，互审期间将开启新会话',
            content: '原 Pi 会话文件可能已被清理或目录变更，后续修复将自动注入完整任务、工作区与审查上下文。',
            meta: { isCrossDialogue: true, crossSessionId },
          });
        }
      };
      const verifyPiReviewerSessionLive = (
        roots: ReturnType<typeof resolveRunExecutionRoots>
      ): void => {
        if (
          !shouldVerifyPiTranscript ||
          initialCheckpoint.reviewerRunner !== 'pi' ||
          !reviewerSessionId
        ) {
          return;
        }
        const status = inspectPiStatusForCross(
          reviewerSessionId,
          buildPiProtectedOptsForRoots(roots)
        );
        if (status.status === 'unsafe') {
          throw Object.assign(new Error(status.reason), { status: 403 });
        }
        if (status.status === 'unavailable') {
          throw Object.assign(new Error(status.reason), { status: 409 });
        }
        if (status.status === 'missing') {
          reviewerSessionId = '';
          persistCheckpoint({
            reviewerSessionId: '',
            reviewerSessionHasRotatedSecrets: false,
          });
          recordAndEmit(existing.id, {
            kind: 'system',
            title: '未找到原 Pi Reviewer 会话文件，本轮审查将开启新会话',
            content: '原 Pi Reviewer 会话文件已不存在，已重置断点会话 ID 并重新注入完整审查与测试环境上下文。',
            meta: { isCrossDialogue: true, crossSessionId },
          });
        }
      };
      verifyPiCoderSessionLive(execRoots);
      verifyPiReviewerSessionLive(execRoots);

      const runActorTurn = async (cfg: {
      actor: 'reviewer' | 'coder';
      stage: 'brief' | 'reviewer' | 'coder';
      round: number;
      phaseLabel: string;
      runner: RunnerType;
      model: string;
      effort: string;
      provider: string;
      permissionMode: PermissionMode;
      mode: RunMode;
      reviewVerify?: boolean;
      redactSecrets?: string[];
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
      integrityViolation?: string;
      integrityIncomplete?: string;
      outputTruncated?: boolean;
    }> => {
      // Warm only the active actor's runner catalog (never block Codex/Claude/Pi on `agy models`),
      // race with crossAbortController so abort is instant, and skip real CLI probing in mock-runner tests.
      if (testHooks?.ensureModelsCatalogFn) {
        await raceCrossAbort(
          testHooks.ensureModelsCatalogFn(cfg.runner).catch(() => undefined),
          undefined
        );
      } else if (launchRunnerFn === launchRunnerProcess) {
        await raceCrossAbort(
          ensureRunnerModelsCatalog(cfg.runner).catch(() => undefined),
          undefined
        );
      }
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
      const isReviewerVerifyStep = cfg.actor === 'reviewer' && Boolean(cfg.reviewVerify);
      const releaseActorWriteLock = isCoderWriteStep
        ? acquireWorkspaceWriteLocks(
            writableLockPaths.length > 0 ? writableLockPaths : [existing.worktree_path],
            '双 AI 互审自动修复',
            existing.id
          )
        : isReviewerVerifyStep
          ? acquireWorkspaceWriteLocks(
              dedupeNormalizedPaths([
                ...(writableLockPaths.length > 0 ? writableLockPaths : [existing.worktree_path]),
                ...execRoots.allWorkspacePaths,
                ...execRoots.referenceRoots,
              ]),
              '双 AI Reviewer 实测',
              existing.id
            )
          : null;
      // NEW-P1-02 & P1-04 & NEW-P1-01: Put ALL post-lock live prechecks, integrity snapshots,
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
        } else if (isReviewerVerifyStep) {
          turnExecRoots = await assertReviewerVerifyWorkspaceReady(
            latestRunForActor,
            `第 ${cfg.round} 轮 Reviewer 实测验证`
          );
          execRoots = turnExecRoots;
        }
        const refSnapshots =
          isCoderWriteStep && turnExecRoots.referenceRoots.length > 0
            ? await snapshotReferenceRoots(turnExecRoots.referenceRoots, {
                includeIgnoredFiles: true,
              })
            : [];
        // P0-01 + NEW-P1-01: Snapshot EVERY concrete workspace individually (`allWorkspacePaths` + any external
        // writable/reference roots). Writable workspaces skip `.gitignore` caches (so running tests/Vite doesn't
        // false-positive), while readonly reference directories include `.gitignore`d files (catching `.env` tampering!).
        const reviewerReadonlyProtectedPaths = isReviewerVerifyStep
          ? dedupeNormalizedPaths(turnExecRoots.referenceRoots)
          : [];
        const reviewerReadonlyNormSet = new Set(
          reviewerReadonlyProtectedPaths.map(normalizePathForCompare)
        );
        const reviewerWritableProtectedPaths = isReviewerVerifyStep
          ? dedupeNormalizedPaths([
              ...turnExecRoots.allWorkspacePaths,
              ...turnExecRoots.writableRoots,
              ...(turnExecRoots.allWorkspacePaths.length === 0 &&
              (turnExecRoots.cwd || existing.worktree_path)
                ? [turnExecRoots.cwd || existing.worktree_path]
                : []),
            ]).filter((p) => !reviewerReadonlyNormSet.has(normalizePathForCompare(p)))
          : [];
        const reviewerProtectedPaths = isReviewerVerifyStep
          ? dedupeNormalizedPaths([
              ...reviewerWritableProtectedPaths,
              ...reviewerReadonlyProtectedPaths,
            ])
          : [];
        // If multi-workspace uses a container root distinct from concrete workspaces, also snapshot
        // its shallow top-level shell (immune to outer `.git`/`.gitignore`) to catch stray root files.
        const containerRoot = (latestRunForActor.workspace_root_path || '').trim();
        const isDistinctContainerCwd =
          isReviewerVerifyStep &&
          Boolean(containerRoot) &&
          !reviewerProtectedPaths.some(
            (p) => normalizePathForCompare(p) === normalizePathForCompare(containerRoot)
          );
        const reviewerProtectedSnapshots = isReviewerVerifyStep
          ? [
              ...(await snapshotReferenceRoots(reviewerWritableProtectedPaths, {
                includeIgnoredFiles: false,
              })),
              ...(await snapshotReferenceRoots(reviewerReadonlyProtectedPaths, {
                includeIgnoredFiles: true,
              })),
            ]
          : [];
        const containerShellSnapshot: ContainerShellSnapshot | null = isDistinctContainerCwd
          ? snapshotContainerShell(containerRoot, reviewerProtectedPaths)
          : null;
        const stepWritableRoots = isCoderWriteStep
          ? deriveCliWritableRootsWithScreenshots({
              cwd: turnExecRoots.cwd || existing.worktree_path,
              writableRoots: turnExecRoots.writableRoots,
              referenceRoots: turnExecRoots.referenceRoots,
              screenshotsDir: ensureRunScreenshotsDir(existing.id),
            })
          : isReviewerVerifyStep
            ? deriveCliWritableRootsWithScreenshots({
                cwd: '',
                writableRoots: [],
                referenceRoots: dedupeNormalizedPaths([
                  ...reviewerProtectedPaths,
                  ...(turnExecRoots.cwd ? [turnExecRoots.cwd] : []),
                ]),
                screenshotsDir: ensureRunScreenshotsDir(existing.id),
              })
            : undefined;
        // R2-P0-02: Separate Pi forbidden-storage roots from CLI write permissions so read-only /
        // Reviewer turns still protect external writable repos without granting write flags!
        const stepProtectedWorkspaceRoots = dedupeNormalizedPaths([
          turnExecRoots.cwd,
          existing.worktree_path,
          ...turnExecRoots.allWorkspacePaths,
          ...turnExecRoots.writableRoots,
          ...turnExecRoots.referenceRoots,
        ]);
        const stepExtraEnv = buildExtraEnv(cfg.runner);

        // R2-P1-05: Pre-check Pi session storage safety BEFORE persisting `integrityStatus: 'pending'`
        // so an unsafe Pi config never leaves behind a phantom integrity lock when no process spawned!
        if (cfg.runner === 'pi' && shouldVerifyPiTranscript) {
          resolveSafePiSessionStorage({
            cwd: turnExecRoots.cwd || existing.worktree_path,
            protectedWorkspaceRoots: stepProtectedWorkspaceRoots,
            writableRoots: stepWritableRoots,
            referenceRoots: turnExecRoots.referenceRoots,
            env: { ...process.env, ...stepExtraEnv },
            throwOnUnsafe: true,
          });
        }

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

        // P1-02: Synchronously persist `integrityStatus: 'pending'` BEFORE spawning Reviewer verify CLI
        // so any crash/restart prior to post-turn verification fails closed and blocks auto-resume!
        const prevIntegrityStatus = checkpoint.integrityStatus;
        if (isReviewerVerifyStep) {
          persistCheckpoint({
            pass: cfg.round,
            stage: 'reviewer',
            integrityStatus: 'pending',
            integrityViolation: undefined,
          });
        }

        let handle: RunningHandle;
        try {
          handle = launchRunnerFn(cfg.runner, {
            runId: existing.id,
            turnIndex: stepTurn,
            worktreePath: turnExecRoots.cwd || existing.worktree_path,
            writableRoots: stepWritableRoots,
            referenceRoots: turnExecRoots.referenceRoots,
            protectedWorkspaceRoots: stepProtectedWorkspaceRoots,
            mode: cfg.mode,
            permissionMode: cfg.permissionMode,
            reviewVerify: isReviewerVerifyStep,
            redactSecrets: cfg.redactSecrets,
            prompt: cfg.prompt,
            imagePaths: cfg.imagePaths || [],
            attachmentPaths: cfg.attachmentPaths,
            model: effectiveTurnModel || undefined,
            effort: resolvedTurnEffort || undefined,
            provider: cfg.provider || undefined,
            resumeSessionId: cfg.resumeSessionId,
            extraEnv: stepExtraEnv,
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
                bindRunSessionSecretPoolSessionId(existing.id, cfg.runner, sid);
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
                  ...(cfg.stage === 'brief' ? { isBriefTurn: true } : {}),
                  crossSessionId,
                  actor: cfg.actor,
                  stage: cfg.stage,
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
        } catch (preSpawnErr) {
          // R2-P1-05 + R3-P1-04: Roll back `integrityStatus` ONLY when the error carries explicit
          // `failedBeforeSpawn === true` proof that no OS child process was ever spawned;
          // otherwise stay fail-closed (`pending`)!
          if (
            isReviewerVerifyStep &&
            (preSpawnErr as { failedBeforeSpawn?: unknown })?.failedBeforeSpawn === true
          ) {
            persistCheckpoint({
              pass: cfg.round,
              stage: 'reviewer',
              integrityStatus: prevIntegrityStatus,
              integrityViolation: undefined,
            });
          }
          throw preSpawnErr;
        }
        if (isReviewerVerifyStep && handle.failedBeforeSpawn) {
          persistCheckpoint({
            pass: cfg.round,
            stage: 'reviewer',
            integrityStatus: prevIntegrityStatus,
            integrityViolation: undefined,
          });
        }

        currentChild = handle;
        let res: {
          exitCode: number;
          summary: string;
          error?: string;
          orphanedPipeAfterExit?: boolean;
          outputTruncated?: boolean;
        };
        try {
          res = await handle.done;
        } catch (doneErr) {
          // P1-02: Even if handle.done rejects unexpectedly, catch and STILL run post-turn integrity verification!
          res = {
            exitCode: 1,
            summary: capturedSummary,
            error: doneErr instanceof Error ? doneErr.message : String(doneErr),
          };
        } finally {
          currentChild = null;
          broadcastStreamDelta(existing.id, { done: true, crossSessionId });
          if (crossRuntimeSession) {
            markRunSessionProgress(existing.id, crossRuntimeSession.sessionToken, {
              title: isReviewerVerifyStep ? '核验 Reviewer 工作区完整性' : `衔接下一阶段（${cfg.phaseLabel}）`,
            });
          }
        }

        let reviewerIntegrityViolation = '';
        let reviewerIntegrityIncomplete = '';
        if (isReviewerVerifyStep) {
          // Fail-closed post-turn integrity verification: runs EVEN on non-zero exit, rejection, or abort,
          // never swallows verification exceptions, and NEVER resets/cleans the working tree.
          try {
            if (reviewerProtectedSnapshots.length === 0) {
              reviewerIntegrityViolation = '缺少受保护目录执行前快照，无法确认 Reviewer 实测未修改源码';
            } else {
              const verifiedItems = await verifyReferenceRootsUnchanged(
                reviewerProtectedSnapshots,
                { dirLabel: '受保护工作区/参考目录' }
              );
              if (containerShellSnapshot) {
                const shellIssue = verifyContainerShellUnchanged(
                  containerShellSnapshot,
                  reviewerProtectedPaths
                );
                if (shellIssue) verifiedItems.push(shellIssue);
              }
              const violations = verifiedItems.filter((x) => x.severity === 'violation');
              const incomplete = verifiedItems.filter((x) => x.severity === 'incomplete');
              if (violations.length > 0) {
                reviewerIntegrityViolation = violations
                  .map((v) => `- ${v.dirPath}: ${v.detail}`)
                  .join('\n');
              } else if (incomplete.length > 0) {
                reviewerIntegrityIncomplete = incomplete
                  .map((v) => `- ${v.dirPath}: ${v.detail}`)
                  .join('\n');
              }
            }
          } catch (verifyErr) {
            const msg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
            reviewerIntegrityViolation = `工作区完整性核验执行失败（按安全护栏阻断）：${msg}`;
          }

          if (!reviewerIntegrityViolation && res.orphanedPipeAfterExit) {
            const orphanNote =
              '- 检测到 Reviewer 主进程退出后仍有后台衍生进程持有输出管道，无法确认后台写入已完全静止（已阻断自动 PASS，请人工确认工作区状态）';
            reviewerIntegrityIncomplete = reviewerIntegrityIncomplete
              ? `${reviewerIntegrityIncomplete}\n${orphanNote}`
              : orphanNote;
          }

          if (reviewerIntegrityViolation) {
            const violationErr = `安全拦截：Reviewer 实测期间修改了受保护目录，已中止互审并禁止自动续跑，请人工核查工作区改动。\n${reviewerIntegrityViolation}`;
            // P1-02: Persist blocking checkpoint SYNCHRONOUSLY BEFORE emitting events or awaiting async delivery cleanup!
            persistCheckpoint(
              {
                pass: cfg.round,
                stage: 'reviewer',
                status: 'interrupted',
                integrityStatus: 'violation',
                integrityViolation: reviewerIntegrityViolation,
                interruptedReason: violationErr,
              },
              { status: 'failed', error_message: violationErr }
            );
            recordAndEmit(existing.id, {
              kind: 'error',
              title: '安全拦截：Reviewer 实测期间修改了受保护目录',
              content: `${reviewerIntegrityViolation}\n\n已保留当前工作区现场（未执行 reset/clean），已阻断自动 PASS 与断点续跑；请人工核查改动后再重新发起互审。`,
              meta: {
                isCrossDialogue: true,
                crossSessionId,
                actor: 'reviewer',
                stage: 'reviewer',
                round: cfg.round,
                reviewerIntegrityViolation: true,
              },
            });
            const latestRunNow = getRunById(existing.id);
            if (latestRunNow) {
              await invalidateModifiedWorkspaceDeliveries(latestRunNow).catch(() => {});
            }
            return {
              exitCode: res.exitCode || 1,
              summary: (res.summary || capturedSummary).trim(),
              error: violationErr,
              actualModel,
              durationMs: Date.now() - t0,
              integrityViolation: reviewerIntegrityViolation,
            };
          }
          if (reviewerIntegrityIncomplete) {
            persistCheckpoint({ integrityStatus: 'incomplete' });
            recordAndEmit(existing.id, {
              kind: 'system',
              title: 'Reviewer 实测工作区核验范围说明（需人工确认）',
              content: reviewerIntegrityIncomplete,
              meta: {
                isCrossDialogue: true,
                crossSessionId,
                actor: 'reviewer',
                stage: 'reviewer',
                round: cfg.round,
                reviewerIntegrityIncomplete: true,
              },
            });
          } else {
            persistCheckpoint({ integrityStatus: 'verified' });
          }
        }

        let readonlyViolationMsg = '';
        if (isCoderWriteStep) {
          if (refSnapshots.length > 0) {
            try {
              const refItems = await verifyReferenceRootsUnchanged(refSnapshots);
              const violations = refItems.filter((x) => x.severity === 'violation');
              const incomplete = refItems.filter((x) => x.severity === 'incomplete');
              if (violations.length > 0) {
                const detailText = violations.map((v) => `- ${v.dirPath}: ${v.detail}`).join('\n');
                readonlyViolationMsg = `检测到只读参考目录在自动修复期间发生变更，已中止后续互审循环并禁止自动续跑，请人工核查：\n${detailText}`;
              } else if (incomplete.length > 0) {
                recordAndEmit(existing.id, {
                  kind: 'system',
                  title: '只读参考目录核验范围说明',
                  content: incomplete.map((v) => `- ${v.dirPath}: ${v.detail}`).join('\n'),
                  meta: { isCrossDialogue: true, crossSessionId, readonlyIncomplete: true },
                });
              }
            } catch (refVerifyErr) {
              const msg = refVerifyErr instanceof Error ? refVerifyErr.message : String(refVerifyErr);
              readonlyViolationMsg = `只读参考目录完整性核验执行失败（按安全护栏阻断）：${msg}`;
            }
          }
          if (readonlyViolationMsg) {
            // NEW-P1-01: Persist blocking integrityViolation SYNCHRONOUSLY and fail closed EVEN on exitCode 130 / resteer!
            persistCheckpoint(
              {
                pass: cfg.round,
                stage: 'coder',
                status: 'interrupted',
                integrityStatus: 'violation',
                integrityViolation: readonlyViolationMsg,
                interruptedReason: readonlyViolationMsg,
              },
              { status: 'failed', error_message: readonlyViolationMsg }
            );
            recordAndEmit(existing.id, {
              kind: 'error',
              title: '安全拦截：检测到只读参考目录在自动修复期间发生变更',
              content: `${readonlyViolationMsg}\n\n已保留当前工作区现场并禁止自动续跑/重启，请先人工核查参考目录改动。`,
              meta: {
                isCrossDialogue: true,
                crossSessionId,
                actor: 'coder',
                stage: 'coder',
                round: cfg.round,
                readonlyViolation: true,
                reviewerIntegrityViolation: true,
              },
            });
          }
          const latestRunNow = getRunById(existing.id);
          if (latestRunNow) {
            await invalidateModifiedWorkspaceDeliveries(latestRunNow).catch(() => {});
          }
          if (readonlyViolationMsg) {
            return {
              exitCode: res.exitCode || 1,
              summary: (res.summary || capturedSummary).trim(),
              error: readonlyViolationMsg,
              actualModel,
              durationMs: Date.now() - t0,
              integrityViolation: readonlyViolationMsg,
            };
          }
        }

        return {
          exitCode: res.exitCode,
          summary: (res.summary || capturedSummary).trim(),
          error: res.error,
          actualModel,
          durationMs: Date.now() - t0,
          ...(reviewerIntegrityIncomplete ? { integrityIncomplete: reviewerIntegrityIncomplete } : {}),
          ...(res.outputTruncated ? { outputTruncated: true } : {}),
        };
      } finally {
        releaseActorWriteLock?.();
      }
    };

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
      const reviewTestEnv =
        isVerifyReview && existing.test_env_id
          ? getTestEnvProfileById(existing.test_env_id) || null
          : null;
      const reviewScreenshotsDir = isVerifyReview ? ensureRunScreenshotsDir(existing.id) : '';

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
          stage: 'brief',
          round: 1,
          phaseLabel: briefPhaseLabel,
          runner: existing.runner,
          model: coderModel,
          effort: coderEffort,
          provider: coderProvider,
          permissionMode: 'readonly',
          mode: 'plan',
          redactSecrets: collectCoderRedactSecrets(),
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
            content: isVerifyReview
              ? '已携带开发者最新指示进入 Reviewer 实测审查...'
              : '已携带开发者最新指示进入只读审查...',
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
            reviewTestEnv ? `测试环境 (${reviewTestEnv.name})` : '',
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
            reviewTestEnv ? `测试环境 (${reviewTestEnv.name})` : '',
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

      let effectiveMaxPasses = Math.min(
        hardMaxPasses,
        Math.max(baseMaxReviewPasses, checkpoint.effectiveMaxPasses || 0, checkpoint.pass || 1)
      );
      const startPass = Math.min(effectiveMaxPasses, Math.max(1, checkpoint.pass || 1));
      // P0-02: Only allow direct Coder resume when autoFix === true
      let resumeDirectlyIntoCoder = isResume && autoFix && checkpoint.stage === 'coder';
      if (resumeDirectlyIntoCoder && autoFix) {
        effectiveMaxPasses = Math.min(hardMaxPasses, Math.max(effectiveMaxPasses, startPass + 1));
      }
      let lastReviewDiffHash = checkpoint.lastDiffHash || '';
      let userFollowupReadonlyPass = !autoFix && startPass > 1;
      let lastInjectedTestEnvUpdatedAt: number | undefined =
        isResume && reviewerSessionId ? checkpoint.testEnvUpdatedAt : undefined;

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
            const reviewModeTag = isVerifyReview ? '实测' : '只读';
            const reviewPhaseLabel = userFollowupReadonlyPass
              ? `第 ${pass} 轮${reviewModeTag}复核（响应人工插话）`
              : pass === 1
                ? untilPass
                  ? `第 1 轮${reviewModeTag}审查（直至可提交）`
                  : `第 1 轮${reviewModeTag}审查`
                : isFinalCheck
                  ? `第 ${pass} 轮最终${isVerifyReview ? '实测' : ''}复核`
                  : untilPass
                    ? `第 ${pass} 轮${isVerifyReview ? '实测' : ''}复核（直至可提交）`
                    : `第 ${pass} 轮${reviewModeTag}复核`;

            const freshForReviewer = getUndeliveredInterjections('reviewer');
            const revInterjectionImages = copyInterjectionImages(
              freshForReviewer,
              `xr-rev-uimg-${crossSessionId.slice(-4)}-r${pass}a${reviewerAttempt}`
            );

            // R2-P1-02: Re-check Pi Reviewer transcript right before each pass in case deleted mid-loop
            verifyPiReviewerSessionLive(resolveRunExecutionRoots(getRunById(existing.id) || existing));

            const hasExistingRevSession = Boolean(
              (pass > 1 || isResume || reviewerReinterjected || userFollowupReadonlyPass) &&
                reviewerSessionId
            );

            // P1-04: Refresh testEnv at turn time AND accumulate every dispatched secret in memory
            // so mid-review token rotations still redact both historical and current credentials.
            const latestRunForEnv = getRunById(existing.id) || existing;
            const turnTestEnv =
              isVerifyReview && latestRunForEnv.test_env_id
                ? getTestEnvProfileById(latestRunForEnv.test_env_id) || reviewTestEnv
                : null;
            const curEnvTs = turnTestEnv?.updated_at || 0;
            const testEnvUpdatedForReviewer = Boolean(
              isVerifyReview &&
                turnTestEnv &&
                hasExistingRevSession &&
                lastInjectedTestEnvUpdatedAt !== curEnvTs
            );
            if (turnTestEnv) {
              for (const sec of collectTestEnvSecrets(turnTestEnv)) {
                dispatchedSecretPool.add(sec);
              }
              if (!hasExistingRevSession) {
                // Brand-new Reviewer session: bind checkpoint timestamp strictly to this session's initial credentials
                if (
                  checkpoint.testEnvUpdatedAt !== curEnvTs ||
                  checkpoint.reviewerSessionHasRotatedSecrets
                ) {
                  persistCheckpoint({
                    testEnvUpdatedAt: curEnvTs,
                    reviewerSessionHasRotatedSecrets: false,
                  });
                }
              } else if (
                checkpoint.testEnvUpdatedAt === undefined ||
                checkpoint.testEnvUpdatedAt !== curEnvTs
              ) {
                // R4-P1-02: Existing Reviewer session reused after credential rotation: NEVER overwrite its
                // original `testEnvUpdatedAt`, and explicitly mark `reviewerSessionHasRotatedSecrets: true`
                // so any future restart (empty in-memory pool) forces a clean fresh session!
                if (!checkpoint.reviewerSessionHasRotatedSecrets) {
                  persistCheckpoint({ reviewerSessionHasRotatedSecrets: true });
                }
              }
            }
            const turnRedactSecrets = Array.from(dispatchedSecretPool);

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
                    reviewExecutionMode,
                    testEnv: turnTestEnv,
                    testEnvUpdated: testEnvUpdatedForReviewer,
                    screenshotsDir: reviewScreenshotsDir,
                    hasExistingReviewerSession: hasExistingRevSession,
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
                    reviewExecutionMode,
                    testEnv: turnTestEnv,
                    testEnvUpdated: testEnvUpdatedForReviewer,
                    screenshotsDir: reviewScreenshotsDir,
                    hasExistingReviewerSession: hasExistingRevSession,
                    previousReviewSummary: lastSummary,
                    userInterjections,
                    newUserInterjections: freshForReviewer,
                    interruptedByUser: reviewerReinterjected,
                    interjectionImageCount: revInterjectionImages.length,
                    userFollowupOnly: userFollowupReadonlyPass,
                    ...(!hasExistingRevSession
                      ? {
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
                        }
                      : {}),
                  });

            const needsFullReviewerAssets =
              (pass === 1 && !userFollowupReadonlyPass) || !hasExistingRevSession;

            revRes = await runActorTurn({
              actor: 'reviewer',
              stage: 'reviewer',
              round: pass,
              phaseLabel: reviewPhaseLabel,
              runner: initialCheckpoint.reviewerRunner,
              model: revModel,
              effort: revEffort,
              provider: revProvider,
              permissionMode: 'readonly',
              mode: 'plan',
              reviewVerify: isVerifyReview,
              redactSecrets: turnRedactSecrets,
              prompt: reviewPrompt,
              imagePaths: needsFullReviewerAssets
                ? [...reviewImagePaths, ...revInterjectionImages]
                : revInterjectionImages,
              attachmentPaths: needsFullReviewerAssets
                ? reviewAttachments.map((a) => a.localPath)
                : [],
              resumeSessionId: hasExistingRevSession ? reviewerSessionId : undefined,
              persistCoderSession: false,
              onLaunched: () => {
                markInterjectionsDelivered(freshForReviewer, 'reviewer');
                if (isVerifyReview && turnTestEnv) {
                  lastInjectedTestEnvUpdatedAt = curEnvTs;
                }
              },
            });

            // Check workspace integrity violation FIRST — even before abort/resteer — so mutations
            // made prior to crash/abort/interrupt are NEVER hidden, auto-passed, or auto-resumed!
            if (revRes.integrityViolation) {
              resteerRequested = false;
              const violationErr =
                revRes.error ||
                `安全拦截：Reviewer 实测期间修改了受保护目录，已中止互审并禁止自动续跑，请人工核查工作区改动。\n${revRes.integrityViolation}`;
              resolveLoopDone({
                exitCode: revRes.exitCode || 1,
                summary: lastSummary,
                error: violationErr,
              });
              return;
            }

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
                content: isVerifyReview
                  ? '正在将你刚才的人工指示注入 Reviewer 继续本轮实测审查...'
                  : '正在将你刚才的人工指示注入 Reviewer 继续本轮只读审查...',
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
          // Pi P2-01: Never auto-declare PASS (or auto-advance with partial checklist) when Reviewer
          // output was truncated by max output tokens (`stopReason === 'length'`). Preserve checkpoint
          // and output so the user can inspect and resume cleanly!
          if (revRes.outputTruncated) {
            const truncMsg =
              'Reviewer 本轮输出因达到模型最大长度上限而被截断，已停止自动判定 PASS/自动修复；请查看上方已输出内容，点击「一键断点续跑」或重新发起审查。';
            recordAndEmit(existing.id, {
              kind: 'done',
              title: `双 AI 互审已暂停（第 ${pass} 轮 Reviewer 输出被截断）`,
              content: truncMsg,
              meta: {
                isCrossDialogue: true,
                crossSessionId,
                verdict: 'NEEDS_FIX',
                reviewScope,
                reviewExecutionMode,
                outputTruncated: true,
              },
            });
            persistCheckpoint(
              { pass, stage: 'reviewer', status: 'interrupted', interruptedReason: truncMsg },
              { status: 'waiting_review', error_message: '' }
            );
            // Pi P1-04: Do NOT set `completedNormally = true` when pausing with a resumable checkpoint,
            // so `finally` keeps the Reviewer secret pool intact and NEVER auto-drains the normal queue
            // (which would wipe `cross_state` and lose the checkpoint!).
            resolveLoopDone({ exitCode: 0, summary: lastSummary });
            return;
          }
          const verdict = parseReviewVerdict(revRes.summary);
          const brandNewInterjections = getBrandNewInterjections();

          let staleVerdict = false;
          let passDiffFingerprint = '';
          let passFullDiffFingerprint = '';
          const reviewerIntegrityIncomplete = Boolean(revRes.integrityIncomplete);
          if (verdict === 'PASS') {
            if (reviewerIntegrityIncomplete || !curDiffHash) {
              // Incomplete integrity check or unhashable diff MUST NOT produce a verified auto-PASS fingerprint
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
                content: isVerifyReview
                  ? '正在携带你刚才的补充问题 / 裁决继续实测复核...'
                  : '正在携带你刚才的补充问题 / 裁决继续只读复核...',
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

            const hasUnconsumedHardLimitInterjections = effectiveNewInterjections.length > 0;
            recordAndEmit(existing.id, {
              kind: 'done',
              title: `交叉 Code Review 完成（${initialCheckpoint.reviewerRunner.toUpperCase()} / ${revRes.actualModel} · ${(revRes.durationMs / 1000).toFixed(1)}s）`,
              content:
                (verdict === 'PASS'
                  ? reviewerIntegrityIncomplete
                    ? '结论：PASS（⚠️ 注意：实测期间部分受保护目录未能完整核验，请人工确认工作区后再提交）'
                    : staleVerdict
                      ? '结论：PASS（⚠️ 注意：审查期间工作区发生了新改动，该结论仅针对送审前快照，建议核对或重新审查）'
                      : '结论：PASS（未发现阻塞问题，可直接验收提交）'
                  : '结论：NEEDS_FIX（发现待修复项，可一键交由 Coder 自动修复）') +
                (hasUnconsumedHardLimitInterjections
                  ? '\n\n⚠️ 注意：本轮已达到安全轮次上限，你刚发送的插话未能继续投递，已保留断点以便后续核对或重新发起互审。'
                  : ''),
              meta: {
                isCrossDialogue: true,
                crossSessionId,
                ...(hasUnconsumedHardLimitInterjections ? {} : { verdict }),
                reviewScope,
                reviewExecutionMode,
                ...(verdict === 'PASS' && !hasUnconsumedHardLimitInterjections && passDiffFingerprint
                  ? {
                      diffFingerprint: passDiffFingerprint,
                      ...(passFullDiffFingerprint ? { fullDiffFingerprint: passFullDiffFingerprint } : {}),
                    }
                  : {}),
                ...(staleVerdict ? { staleVerdict: true } : {}),
                ...(reviewerIntegrityIncomplete ? { integrityIncomplete: true } : {}),
                ...(hasUnconsumedHardLimitInterjections ? { hasUndeliveredInterjections: true } : {}),
              },
            });
            if (hasUnconsumedHardLimitInterjections) {
              persistCheckpoint(
                {
                  pass,
                  stage: 'reviewer',
                  status: 'interrupted',
                  interruptedReason: '已达互审轮次上限，仍有未投递的开发者插话',
                },
                { status: 'waiting_review', error_message: '' }
              );
            } else {
              updateAndBroadcastRun(existing.id, {
                status: 'waiting_review',
                error_message: '',
                cross_state: '',
              });
              completedNormally = true;
            }
            resolveLoopDone({ exitCode: 0, summary: lastSummary });
            return;
          }

          if (verdict === 'PASS') {
            if (effectiveNewInterjections.length > 0 && pass < hardMaxPasses) {
              passedDiffHashBeforeInterjection = reviewerIntegrityIncomplete ? '' : curDiffHash;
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
              const hasUnconsumedHardLimitInterjections = effectiveNewInterjections.length > 0;
              recordAndEmit(existing.id, {
                kind: 'done',
                title: reviewerIntegrityIncomplete
                  ? `双 AI 交叉验证通过（第 ${pass} 轮 PASS · 部分目录未完整核验，请人工确认）`
                  : staleVerdict
                    ? `双 AI 交叉验证通过（第 ${pass} 轮 PASS · 审查期间工作区有新改动）`
                    : `双 AI 交叉验证通过（第 ${pass} 轮 Reviewer 复核 PASS）`,
                content:
                  (reviewerIntegrityIncomplete
                    ? `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 给出了 PASS，但实测期间部分受保护目录未能完整核验，请人工确认工作区无意外改动后再提交。`
                    : staleVerdict
                      ? `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 对送审快照给出了 PASS，但审查期间工作区产生了新修改，建议核对后再提交。`
                      : `Reviewer (${initialCheckpoint.reviewerRunner.toUpperCase()}) 确认无阻塞问题，代码已可验收提交。`) +
                  (hasUnconsumedHardLimitInterjections
                    ? '\n\n⚠️ 注意：本轮已达到安全轮次上限，你刚发送的插话未能继续投递，已保留断点以便后续核对或重新发起互审。'
                    : ''),
                meta: {
                  isCrossDialogue: true,
                  crossSessionId,
                  ...(hasUnconsumedHardLimitInterjections ? {} : { verdict: 'PASS' }),
                  reviewScope,
                  reviewExecutionMode,
                  ...(!hasUnconsumedHardLimitInterjections && passDiffFingerprint
                    ? { diffFingerprint: passDiffFingerprint }
                    : {}),
                  ...(!hasUnconsumedHardLimitInterjections && passFullDiffFingerprint
                    ? { fullDiffFingerprint: passFullDiffFingerprint }
                    : {}),
                  ...(staleVerdict ? { staleVerdict: true } : {}),
                  ...(reviewerIntegrityIncomplete ? { integrityIncomplete: true } : {}),
                  ...(hasUnconsumedHardLimitInterjections ? { hasUndeliveredInterjections: true } : {}),
                },
              });
              if (hasUnconsumedHardLimitInterjections) {
                persistCheckpoint(
                  {
                    pass,
                    stage: 'reviewer',
                    status: 'interrupted',
                    interruptedReason: '已达互审轮次上限，仍有未投递的开发者插话',
                  },
                  { status: 'waiting_review', error_message: '' }
                );
              } else {
                updateAndBroadcastRun(existing.id, {
                  status: 'waiting_review',
                  error_message: '',
                  cross_state: '',
                });
                completedNormally = true;
              }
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
                const hasUnconsumedHardLimitInterjections = effectiveNewInterjections.length > 0;
                recordAndEmit(existing.id, {
                  kind: 'done',
                  title: untilPass
                    ? `双 AI「直至可提交」已触发安全上限（已完成 ${maxFixRounds} 轮自动修复 + 最终复核）`
                    : `双 AI 互审已达上限（已完成 ${maxFixRounds} 轮自动修复 + 最终复核）`,
                  content:
                    'Reviewer 仍提示有剩余建议，请审阅上方完整双 AI 对话后决定是否继续修复或直接提交。' +
                    (hasUnconsumedHardLimitInterjections
                      ? '\n\n⚠️ 注意：本轮已达到安全轮次上限，你刚发送的插话未能继续投递，已保留断点以便后续核对或重新发起互审。'
                      : ''),
                  meta: {
                    isCrossDialogue: true,
                    crossSessionId,
                    verdict: 'NEEDS_FIX',
                    ...(hasUnconsumedHardLimitInterjections ? { hasUndeliveredInterjections: true } : {}),
                  },
                });
                if (hasUnconsumedHardLimitInterjections) {
                  persistCheckpoint(
                    {
                      pass,
                      stage: 'reviewer',
                      status: 'interrupted',
                      interruptedReason: '已达互审轮次上限，仍有未投递的开发者插话',
                    },
                    { status: 'waiting_review', error_message: '' }
                  );
                } else {
                  updateAndBroadcastRun(existing.id, {
                    status: 'waiting_review',
                    error_message: '',
                    cross_state: '',
                  });
                  completedNormally = true;
                }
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

        // P0-02: Hard second guard — NEVER enter writable Coder execute when autoFix is false!
        if (!autoFix) {
          break;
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
          // R2-P1-02: Re-check Pi Coder transcript right before each fix turn in case deleted mid-loop
          verifyPiCoderSessionLive(resolveRunExecutionRoots(latestRunForCoder));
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
            stage: 'coder',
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
            redactSecrets: collectCoderRedactSecrets(),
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

          // NEW-P1-01: Readonly reference dir violation MUST take precedence over abort and resteer!
          if (coderRes.integrityViolation) {
            resteerRequested = false;
            const errMsg = coderRes.error || coderRes.integrityViolation;
            resolveLoopDone({
              exitCode: coderRes.exitCode || 1,
              summary: lastSummary,
              error: errMsg,
            });
            return;
          }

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
            ? `已重新计算最新代码变更并附带 Coder 回复说明与开发者中途插话，进入下一轮${isVerifyReview ? '实测复核' : '只读复核'}...`
            : `已重新计算最新代码变更并附带 Coder 回复说明，进入下一轮${isVerifyReview ? '实测复核' : '只读复核'}...`,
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
      const rawMsg = err instanceof Error ? err.message : String(err);
      let latestEnvForCatch: ReturnType<typeof getTestEnvProfileById> | null = null;
      try {
        latestEnvForCatch = existing.test_env_id
          ? getTestEnvProfileById(existing.test_env_id)
          : null;
      } catch {
        latestEnvForCatch = null;
      }
      const catchSecrets = [
        ...Array.from(dispatchedSecretPool),
        ...(latestEnvForCatch ? collectTestEnvSecrets(latestEnvForCatch) : []),
      ];
      const msg =
        catchSecrets.length > 0
          ? createRunSecretRedactor(catchSecrets).redactText(rawMsg)
          : rawMsg;
      try {
        recordAndEmit(existing.id, {
          kind: 'error',
          title: '双 AI 交叉验证异常',
          content: msg,
          meta: { isCrossDialogue: true, crossSessionId },
        });
      } catch {
        // DB write failed during error handling; still settle handle and clean up runtime state
      }
      try {
        persistCheckpoint(
          { status: 'interrupted', interruptedReason: msg },
          { status: 'failed', error_message: msg }
        );
      } catch {
        // ignore DB error in catch fallback
      }
      resolveLoopDone({ exitCode: 1, summary: lastSummary, error: msg });
    } finally {
      if (crossRuntimeSession) {
        endRunRuntimeSession(existing.id, crossRuntimeSession.sessionToken);
      }
      if (activeHandles.get(existing.id) === compositeHandle) {
        activeHandles.delete(existing.id);
      }
      if (activeCrossSessions.get(existing.id) === crossController) {
        activeCrossSessions.delete(existing.id);
      }
      if (completedNormally) {
        crossSessionSecretPools.delete(crossSessionId);
      }
      resolveLoopDone({ exitCode: 1, summary: lastSummary, error: '双 AI 交叉验证异常终止' });
      if (completedNormally && !aborted && onDrainQueue) {
        let hasQueued = false;
        try {
          hasQueued = hasQueuedFollowups(existing.id);
        } catch {
          hasQueued = false;
        }
        if (hasQueued) {
          setTimeout(() => onDrainQueue(existing.id), 80);
        }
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
    reviewExecutionMode?: CrossReviewExecutionMode;
  },
  onDrainQueue?: (runId: string) => void,
  launchRunnerFn?: typeof launchRunnerProcess,
  testHooks?: {
    countUserEventsFn?: typeof countRunUserEvents;
    getWritableGitWorkspacesFn?: typeof getWritableGitRunWorkspaces;
    ensureModelsCatalogFn?: (runner: RunnerType) => Promise<unknown>;
    hasPiSessionTranscriptFn?: (sessionId: string, opts?: PiSessionLookupOptions) => boolean;
    inspectPiSessionTranscriptStatusFn?: (
      sessionId: string,
      opts?: PiSessionLookupOptions
    ) => PiSessionLookupStatus;
  }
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
    const integrityBlock = getCrossIntegrityBlockState(existing);
    if (integrityBlock) {
      throw Object.assign(
        new Error(
          '上次双 AI 互审触发了工作区完整性护栏拦截，请先人工核查工作区改动并点击「解除拦截」后再重新发起互审'
        ),
        { status: 409 }
      );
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
      if (isRepoMergeActive(wsPath) || isRepoCommonMergeActive(wsPath)) {
        throw Object.assign(
          new Error(`工作区「${ws.repo_name || ws.id}」正在执行写入或目录清理，请稍候完成后再启动交叉验证`),
          { status: 409 }
        );
      }
    }

    const autoFix = input.autoFix === true;
    const untilPass = autoFix && input.untilPass === true;
    const maxFixRounds = clampFixRounds(autoFix, untilPass, input.maxFixRounds);
    const reviewExecutionMode: CrossReviewExecutionMode =
      input.reviewExecutionMode === 'static' ? 'static' : 'verify';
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
        reviewExecutionMode,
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
      onDrainQueue,
      launchRunnerFn,
      testHooks
    );
  } finally {
    releaseControl();
  }
}

export async function resumeCrossReviewLoopSession(
  runId: string,
  onDrainQueue?: (runId: string) => void,
  launchRunnerFn?: typeof launchRunnerProcess,
  testHooks?: {
    countUserEventsFn?: typeof countRunUserEvents;
    getWritableGitWorkspacesFn?: typeof getWritableGitRunWorkspaces;
    ensureModelsCatalogFn?: (runner: RunnerType) => Promise<unknown>;
    hasPiSessionTranscriptFn?: (sessionId: string, opts?: PiSessionLookupOptions) => boolean;
    inspectPiSessionTranscriptStatusFn?: (
      sessionId: string,
      opts?: PiSessionLookupOptions
    ) => PiSessionLookupStatus;
  }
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
    // P1-03: Check integrity block BEFORE workspace existence so cleaned-worktree runs still return HTTP 409!
    const integrityBlock = getCrossIntegrityBlockState(existing);
    if (integrityBlock) {
      throw Object.assign(
        new Error(
          `上次实测审查触发了工作区只读护栏拦截，禁止直接断点续跑。请先人工核查工作区改动后再解除拦截。\n${integrityBlock.integrityViolation}`
        ),
        { status: 409 }
      );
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
      if (isRepoMergeActive(wsPath) || isRepoCommonMergeActive(wsPath)) {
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
    if (checkpoint.integrityViolation || checkpoint.integrityStatus === 'pending') {
      throw Object.assign(
        new Error(
          `上次实测审查触发了工作区只读护栏拦截，禁止直接断点续跑。请先人工核查工作区改动后再重新发起互审。\n${
            checkpoint.integrityViolation || '上次 Reviewer 实测验证未完成工作区完整性核验'
          }`
        ),
        { status: 409 }
      );
    }

    return await launchCrossReviewLoop(
      existing,
      checkpoint,
      true,
      onDrainQueue,
      launchRunnerFn,
      testHooks
    );
  } finally {
    releaseControl();
  }
}
