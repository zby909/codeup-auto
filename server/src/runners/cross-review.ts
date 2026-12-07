import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  getRepoById,
  getRunById,
  getWorkitemPrefs,
  listRunEvents,
  upsertWorkitemPrefs,
  type CrossReviewCheckpoint,
  type RunEventRecord,
  type RunRecord,
} from '../db/index.js';
import { assertWorktreeBranchMatch, getWorktreeDiff } from '../git/service.js';
import { isUpdateInProgress } from '../updater/service.js';
import { getWorkitemDetail } from '../yunxiao/client.js';
import {
  buildExtraEnv,
  computeWorkitemContextDelta,
  copyUserAttachmentsForRun,
  copyUserAttachmentsWithTracking,
  copyUserImagesForRun,
  copyUserImagesWithTracking,
  launchRunnerProcess,
  parseUploadFilenames,
  resolveModelAndProvider,
} from './context-sync.js';
import {
  getPreferredPiDefaultModel,
  getRunnerModelsCatalog,
  resolveEffectiveEffort,
} from './models.js';
import { hasQueuedFollowups } from './queue-store.js';
import {
  buildCoderFixFromReviewPrompt,
  buildCoderResumeFixPrompt,
  buildCrossReverifyPrompt,
  buildCrossReviewPrompt,
  parseReviewVerdict,
} from './review.js';
import {
  acquireRunControlLock,
  acquireWorkspaceWriteLock,
  activeHandles,
  createPendingHandle,
  hasActiveDirectRunOnRepo,
  isRepoMergeActive,
  steeredAbortHandles,
  steeringRuns,
} from './runtime-state.js';
import { broadcastToRun, recordAndEmit, updateAndBroadcastRun } from './stream-hub.js';
import type { PermissionMode, RunMode, RunnerType, RunningHandle } from './types.js';

const UNTIL_PASS_MAX_FIX_ROUNDS = 8;

function hashDiffPatch(patch: string): string {
  return crypto.createHash('sha256').update((patch || '').trim()).digest('hex');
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
  if (!run.worktree_path) {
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
        ['agy', 'codex', 'pi'].includes(parsed.reviewerRunner) &&
        (parsed.stage === 'reviewer' || parsed.stage === 'coder')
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
  if (rawRevRunner !== 'agy' && rawRevRunner !== 'codex' && rawRevRunner !== 'pi') return null;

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
    untilPass,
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
  isResume: boolean,
  onDrainQueue?: (runId: string) => void
): Promise<{ run: RunRecord; crossSessionId: string }> {
  const autoFix = initialCheckpoint.autoFix;
  const untilPass = autoFix && initialCheckpoint.untilPass === true;
  const maxFixRounds = clampFixRounds(autoFix, untilPass, initialCheckpoint.maxFixRounds);

  // Reserve slot before async diff/inspect checks so concurrent clicks cannot launch two cross-reviews
  const pending = createPendingHandle(existing.id);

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
  let currentChild: RunningHandle | null = null;
  let resolveLoopDone!: (r: { exitCode: number; summary: string; error?: string }) => void;
  let compositeHandle!: RunningHandle;
  let markedRunning = false;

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

  try {
    if (autoFix) {
      if (existing.workspace_mode === 'direct') {
        const busyDirect = hasActiveDirectRunOnRepo(existing.repo_id, existing.id);
        if (busyDirect) {
          throw new Error(
            `同一仓库已有主目录直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其结束后再开启自动互审修复。`
          );
        }
        if (isRepoMergeActive(existing.worktree_path)) {
          throw new Error('主仓库当前正在执行本地分支合并，请等待合并完成后再开启自动互审修复。');
        }
      }
      await assertWorktreeBranchMatch(existing.worktree_path, existing.branch_name, {
        requireWritable: true,
        actionLabel: '双 AI 自动修复写入',
      });
    }

    initialDiff = await getWorktreeDiff(existing.worktree_path, existing.base_branch);
    if (!isResume && initialDiff.files.length === 0 && !initialDiff.patch.trim()) {
      throw new Error('当前工作目录尚无代码变更，无需交叉验证');
    }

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
    // Auto-fix mode requires write access even if the run's last manual turn used readonly permission
    coderPerm = existing.permission_mode === 'full' ? 'full' : 'workspace';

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
        currentChild?.abort();
      },
      done: loopDone,
    };
    activeHandles.set(existing.id, compositeHandle);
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
        untilPass,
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
        ? untilPass
          ? `启动双 AI 实时交叉验证（${reviewerTag} ⇄ ${coderTag} · 直至可提交 · 安全上限 ${maxFixRounds} 轮）`
          : `启动双 AI 实时交叉验证（${reviewerTag} ⇄ ${coderTag} · 最多 ${maxFixRounds} 轮自动修复）`
        : `启动交叉 AI Code Review（Reviewer: ${reviewerTag}）`,
      content: bannerMetaParts.join(' | '),
      meta: {
        isCrossDialogue: true,
        isCrossBanner: true,
        crossSessionId,
        autoFix,
        untilPass,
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

      const releaseActorWriteLock =
        cfg.actor === 'coder'
          ? acquireWorkspaceWriteLock(existing.worktree_path, '双 AI 互审自动修复', existing.id)
          : null;
      try {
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
      } finally {
        releaseActorWriteLock?.();
      }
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

      if (!isResume || (checkpoint.pass === 1 && checkpoint.stage === 'reviewer')) {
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
      let lastReviewDiffHash = checkpoint.lastDiffHash || '';

      for (let pass = startPass; pass <= maxReviewPasses; pass++) {
        if (aborted) break;

        if (!resumeDirectlyIntoCoder) {
          persistCheckpoint({ pass, stage: 'reviewer', status: 'running' });

          const curDiff =
            pass === 1 && !isResume
              ? initialDiff
              : await getWorktreeDiff(existing.worktree_path, existing.base_branch);
          if (aborted) break;
          const curDiffHash = curDiff.truncated ? '' : hashDiffPatch(curDiff.patch);
          const unchangedSinceLastReview =
            !curDiff.truncated &&
            pass >= 2 &&
            Boolean(lastReviewDiffHash) &&
            curDiffHash === lastReviewDiffHash;

          const isFinalCheck = autoFix && pass === maxReviewPasses;
          const reviewPhaseLabel =
            pass === 1
              ? untilPass
                ? '第 1 轮只读审查（直至可提交）'
                : '第 1 轮只读审查'
              : isFinalCheck
                ? `第 ${pass} 轮最终复核`
                : untilPass
                  ? `第 ${pass} 轮复核（直至可提交）`
                  : `第 ${pass} 轮复核审查`;

          const reviewPrompt =
            pass === 1
              ? buildCrossReviewPrompt({
                  run: existing,
                  diff: curDiff,
                  round: pass,
                  autoFix,
                  untilPass,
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
                  untilPass,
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
            resumeSessionId: (pass > 1 || isResume) && reviewerSessionId ? reviewerSessionId : undefined,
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
          lastReviewDiffHash = curDiffHash;
          persistCheckpoint({ lastDiffHash: curDiffHash });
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

          if (unchangedSinceLastReview && pass < maxReviewPasses) {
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

          if (pass >= maxReviewPasses) {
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

          recordAndEmit(existing.id, {
            kind: 'system',
            title: untilPass
              ? `第 ${pass} 轮交接（直至可提交 · 上限 ${maxFixRounds} 轮）：Reviewer 发现待修项 → 交由 Coder (${existing.runner.toUpperCase()}) 自动修复`
              : `第 ${pass}/${maxFixRounds} 轮交接：Reviewer 发现待修项 → 交由 Coder (${existing.runner.toUpperCase()}) 自动修复`,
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

        // Verify writable branch match BEFORE advancing synced_* markers or invoking Coder
        if (existing.workspace_mode === 'direct' && isRepoMergeActive(existing.worktree_path)) {
          throw new Error(`主仓库正在执行本地分支合并，已中止第 ${pass} 轮 Coder 自动修复写入。`);
        }
        await assertWorktreeBranchMatch(existing.worktree_path, existing.branch_name, {
          requireWritable: true,
          actionLabel: `第 ${pass} 轮 Coder 自动修复写入`,
        });

        const latestRunForCoder = getRunById(existing.id) || existing;
        const latestPrefsForCoder = getWorkitemPrefs(existing.workitem_id);
        const coderDelta = computeWorkitemContextDelta(latestRunForCoder, latestPrefsForCoder);
        const coderPrevImages = parseUploadFilenames(latestRunForCoder.synced_user_images);
        const coderPrevAttachments = parseUploadFilenames(latestRunForCoder.synced_user_attachments);
        const coderImgCopy = copyUserImagesWithTracking(
          coderDelta.newImageFilenames,
          existing.id,
          `xr-coder-img-${crossSessionId.slice(-4)}-r${pass}`
        );
        const coderAttCopy = copyUserAttachmentsWithTracking(
          coderDelta.newAttachmentFilenames,
          existing.id,
          `xr-coder-doc-${crossSessionId.slice(-4)}-r${pass}`
        );
        const coderDeltaImages = coderImgCopy.paths;
        const coderDeltaAttachments = coderAttCopy.attachments;
        const coderHasDelta =
          coderDelta.notesChanged || coderDeltaImages.length > 0 || coderDeltaAttachments.length > 0;
        if (coderHasDelta) {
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

        // Commit synced_* strictly inside onLaunched right AFTER Coder CLI actually spawns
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
          onLaunched: () => {
            if (coderHasDelta) {
              updateAndBroadcastRun(existing.id, {
                user_notes: coderDelta.latestNotes,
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
    if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
      throw new Error('当前任务没有可用的工作目录（可能已被清理）');
    }
    if (isRepoMergeActive(existing.worktree_path)) {
      throw Object.assign(
        new Error('当前工作目录正在执行写入或目录清理，请稍候完成后再启动交叉验证'),
        { status: 409 }
      );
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
        reviewerSessionId: '',
        pass: 1,
        stage: 'reviewer',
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
    if (!existing.worktree_path || !fs.existsSync(existing.worktree_path)) {
      throw new Error('当前任务没有可用的工作目录（可能已被清理）');
    }
    if (isRepoMergeActive(existing.worktree_path)) {
      throw Object.assign(
        new Error('当前工作目录正在执行写入或目录清理，请稍候完成后再续跑交叉验证'),
        { status: 409 }
      );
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
