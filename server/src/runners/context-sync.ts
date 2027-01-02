import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare, PI_SESSIONS_DIR, RUN_ASSETS_DIR } from '../config.js';
import {
  getRunById,
  getSettings,
  getTestEnvProfileById,
  type RunRecord,
} from '../db/index.js';
import { resolveAttachmentMeta, resolveSafeUploadPath } from '../routes/uploads.js';
import {
  resolveRunSupplements,
  resolveSafeImageUploadPath,
} from '../uploads/supplements.js';
import {
  copyFileToVerifiedRunAsset,
  ensureVerifiedRunAssetsSubdir,
  getVerifiedRunAssetsDir,
  isNonSymlinkDirectory,
  isPathInsideRoot,
  writeVerifiedRunAssetFile,
} from '../run-assets.js';
import {
  collectTestEnvSecrets,
  createRunSecretRedactor,
  ensureRunScreenshotsDir,
  getVerifiedRunScreenshotsDir,
} from '../testing/service.js';
import { collectWorkitemImageRefs, getWorkitemDetail } from '../yunxiao/client.js';
import {
  getTestcaseDetail,
  parseTestcaseWorkitemId,
  testcaseDetailToWorkitemDetail,
} from '../yunxiao/testhub.js';
import {
  attachRunChildAttempt,
  detachRunChildAttempt,
  isCurrentRunChildAttempt,
  markRunChildIo,
  markRunChildProgress,
} from './runtime-state.js';
import type {
  YunxiaoAttachment,
  YunxiaoComment,
  YunxiaoWorkitemDetail,
} from '../yunxiao/types.js';
import { startAgyRun } from './agy.js';
import { startClaudeRun } from './claude.js';
import { startCodexRun } from './codex.js';
import { startPiRun } from './pi.js';
import type { PromptAttachment } from './prompt.js';
import { resolveSystemProxyEnv } from './proxy.js';
import {
  SAFE_CLI_OPTION_RE,
  validateOptionalCliArg,
  type RunnerExecutionParams,
  type RunnerType,
  type RunningHandle,
} from './types.js';

export { SAFE_CLI_OPTION_RE, validateOptionalCliArg };

export async function resolveTaskWorkitemDetail(
  workitemId: string,
  opts?: { includeActivities?: boolean }
): Promise<YunxiaoWorkitemDetail> {
  const tcRef = parseTestcaseWorkitemId(workitemId);
  if (tcRef) {
    const tc = await getTestcaseDetail(tcRef.testRepoId, tcRef.testcaseId);
    return testcaseDetailToWorkitemDetail(tc);
  }
  return getWorkitemDetail(workitemId, opts);
}

export function buildExtraEnv(_runner: RunnerType): Record<string, string> {
  return {
    ...resolveSystemProxyEnv(),
  };
}

export function resolveModelAndProvider(
  runner: RunnerType,
  requestedModel?: string
): { model: string; provider: string } {
  const settings = getSettings();
  if (runner === 'codex') {
    const model =
      validateOptionalCliArg('Codex 模型', requestedModel?.trim() || settings.codex_model.trim()) ||
      '';
    return { model, provider: '' };
  }
  if (runner === 'claude') {
    const model =
      validateOptionalCliArg(
        'Claude Code 模型',
        requestedModel?.trim() || settings.claude_model.trim()
      ) || '';
    return { model, provider: '' };
  }
  if (runner === 'pi') {
    const model =
      validateOptionalCliArg('Pi 模型', requestedModel?.trim() || settings.pi_model.trim()) || '';
    const provider = validateOptionalCliArg('Pi Provider', settings.pi_provider.trim()) || '';
    return { model, provider };
  }
  const model =
    validateOptionalCliArg('AGY 模型', requestedModel?.trim() || settings.agy_model.trim()) || '';
  return { model, provider: '' };
}

function createDynamicRunSecretRedactor(runId: string | undefined, baseSecrets: string[]) {
  const secretSet = new Set<string>();
  for (const s of baseSecrets) {
    if (s && s.trim()) secretSet.add(s);
  }
  let trackedEnvId = '';
  if (runId) {
    try {
      trackedEnvId = getRunById(runId)?.test_env_id || '';
    } catch {
      trackedEnvId = '';
    }
  }
  let lastEnvUpdatedAt = -1;

  const loadDbSecrets = (): boolean => {
    if (!trackedEnvId) return false;
    try {
      const envRec = getTestEnvProfileById(trackedEnvId);
      if (!envRec) return false;
      const updatedAt = envRec.updated_at || 0;
      if (updatedAt === lastEnvUpdatedAt) return false;
      lastEnvUpdatedAt = updatedAt;
      let added = false;
      for (const sec of collectTestEnvSecrets(envRec)) {
        if (sec && !secretSet.has(sec)) {
          secretSet.add(sec);
          added = true;
        }
      }
      return added;
    } catch {
      return false;
    }
  };

  loadDbSecrets();
  let active = createRunSecretRedactor(Array.from(secretSet));
  const getCurrent = () => {
    if (loadDbSecrets()) {
      active = createRunSecretRedactor(Array.from(secretSet));
    }
    return active;
  };

  return {
    get shouldWrap() {
      return active.hasSecrets || Boolean(trackedEnvId);
    },
    getCurrent,
    redactText: (text: string) => {
      const r = getCurrent();
      return r.hasSecrets ? r.redactText(text) : text;
    },
    redactMeta: (meta: Record<string, unknown>) => {
      const r = getCurrent();
      return r.hasSecrets ? r.redactMeta(meta) : meta;
    },
    redactStreamSnapshot: (text: string, done: boolean) => {
      const r = getCurrent();
      return r.hasSecrets ? r.redactStreamSnapshot(text, done) : text;
    },
    createStreamFilter: (onEmit: (chunk: string) => void) => {
      let cachedRedactor = getCurrent();
      const emitRedacted = (emitted: string) => {
        if (!emitted) return;
        const latest = getCurrent();
        onEmit(latest.hasSecrets ? latest.redactText(emitted) : emitted);
      };
      let inner = cachedRedactor.createStreamFilter(emitRedacted);
      return {
        push: (chunk: string) => {
          const latest = getCurrent();
          if (latest !== cachedRedactor) {
            inner.flush();
            cachedRedactor = latest;
            inner = cachedRedactor.createStreamFilter(emitRedacted);
          }
          inner.push(chunk);
        },
        flush: () => {
          getCurrent();
          inner.flush();
        },
      };
    },
  };
}

export function launchRunnerProcess(
  runner: RunnerType,
  execParams: RunnerExecutionParams,
  spawnRunnerFn?: (r: RunnerType, params: RunnerExecutionParams) => RunningHandle
): RunningHandle {
  // P1-04: Dynamic live secret redactor unions explicitly delivered historical secrets WITH live DB
  // test-env secrets (1 PK lookup per event, 0ms rotation lag), redacting BOTH resolved outputs AND rejections!
  const dynRedactor = createDynamicRunSecretRedactor(
    execParams.runId,
    execParams.redactSecrets || []
  );

  const { childToken, standaloneSessionToken } = attachRunChildAttempt(
    execParams.runId,
    '启动 AI 引擎'
  );
  let lastSessionId = '';
  let lastTelemetryFullSig = '';
  let lastMeaningfulTelemetrySig = '';
  let lastNoiseEventSig = '';
  const lastStreamTextByStep = new Map<string, string>();

  const safeRedact = (t: string): string => (dynRedactor.shouldWrap ? dynRedactor.redactText(t) : t);
  const isActiveChild = () => isCurrentRunChildAttempt(execParams.runId, childToken);

  const buildMeaningfulTelemetrySig = (telemetry: Parameters<NonNullable<RunnerExecutionParams['onTelemetry']>>[0]): string => {
    const u = telemetry.usage;
    return JSON.stringify({
      m: telemetry.actualModel || '',
      e: telemetry.actualEffort || '',
      u: u
        ? {
            in: u.input_tokens ?? null,
            out: u.output_tokens ?? null,
            th: u.thinking_tokens ?? null,
            cr: u.cache_read_tokens ?? null,
            tot: u.total_tokens ?? null,
            v: u.verified ?? null,
          }
        : null,
    });
  };

  const wrappedParams: RunnerExecutionParams = {
    ...execParams,
    ...(dynRedactor.shouldWrap
      ? {
          redactText: (t) => dynRedactor.redactText(t),
          createStreamFilter: dynRedactor.createStreamFilter,
        }
      : {}),
    onSpawned: () => {
      if (!isActiveChild()) return;
      markRunChildProgress(execParams.runId, childToken);
      execParams.onSpawned?.();
    },
    onIo: () => {
      if (!isActiveChild()) return;
      markRunChildIo(execParams.runId, childToken);
      execParams.onIo?.();
    },
    onSessionId: (sid) => {
      if (!isActiveChild()) return;
      if (!sid || sid === lastSessionId) return;
      lastSessionId = sid;
      markRunChildProgress(execParams.runId, childToken);
      execParams.onSessionId(sid);
    },
    onTelemetry: execParams.onTelemetry
      ? (telemetry) => {
          if (!isActiveChild()) return;
          let fullSig = '';
          try {
            fullSig = JSON.stringify(telemetry);
          } catch {
            fullSig = '';
          }
          if (!fullSig || fullSig === '{}' || fullSig === lastTelemetryFullSig) {
            return;
          }
          lastTelemetryFullSig = fullSig;
          // Exclude duration_seconds when deciding if real forward progress happened
          const meaningfulSig = buildMeaningfulTelemetrySig(telemetry);
          if (meaningfulSig !== lastMeaningfulTelemetrySig) {
            lastMeaningfulTelemetrySig = meaningfulSig;
            markRunChildProgress(execParams.runId, childToken);
          }
          execParams.onTelemetry?.(telemetry);
        }
      : undefined,
    onProgress: (title?: string) => {
      if (!isActiveChild()) return;
      const safeTitle = title ? safeRedact(title) : undefined;
      markRunChildProgress(
        execParams.runId,
        childToken,
        safeTitle ? { title: safeTitle } : undefined
      );
      execParams.onProgress?.(safeTitle);
    },
    onEvent: (ev) => {
      if (!isActiveChild()) return;
      const r = dynRedactor.shouldWrap ? dynRedactor.getCurrent() : null;
      const safeEv =
        r && r.hasSecrets
          ? {
              ...ev,
              title: r.redactText(ev.title),
              content: r.redactText(ev.content),
              ...(ev.meta !== undefined ? { meta: r.redactMeta(ev.meta) } : {}),
            }
          : ev;
      // Avoid letting repeated identical stderr/system diagnostic spam mask a truly stalled CLI
      const isDiagnosticNoise =
        safeEv.kind === 'system' ||
        safeEv.title === 'stderr' ||
        Boolean(safeEv.meta && safeEv.meta.isStderr === true);
      let emitEv = safeEv;
      if (isDiagnosticNoise) {
        const sig = `${safeEv.kind}\0${safeEv.title}\0${safeEv.content}`;
        if (sig !== lastNoiseEventSig) {
          lastNoiseEventSig = sig;
          markRunChildProgress(execParams.runId, childToken, { title: safeEv.title });
        } else {
          markRunChildIo(execParams.runId, childToken);
          emitEv = {
            ...safeEv,
            meta: {
              ...(safeEv.meta && typeof safeEv.meta === 'object' ? safeEv.meta : {}),
              progressSuppressed: true,
            },
          };
        }
      } else {
        lastNoiseEventSig = '';
        markRunChildProgress(execParams.runId, childToken, { title: safeEv.title });
      }
      execParams.onEvent(emitEv);
    },
    onSummary: (summary) => {
      if (!isActiveChild()) return;
      const safeSummary = safeRedact(summary);
      if (safeSummary.trim()) {
        markRunChildProgress(execParams.runId, childToken);
      }
      execParams.onSummary(safeSummary);
    },
    onStreamDelta: execParams.onStreamDelta
      ? (chunk) => {
          if (!isActiveChild()) return;
          const safeText = dynRedactor.shouldWrap
            ? dynRedactor.redactStreamSnapshot(chunk.text, Boolean(chunk.done))
            : chunk.text;
          const prevText = lastStreamTextByStep.get(chunk.stepKey);
          if (chunk.done) {
            lastStreamTextByStep.delete(chunk.stepKey);
            if (prevText !== undefined || safeText.length > 0) {
              markRunChildProgress(execParams.runId, childToken);
            }
          } else if (safeText.length > 0 && safeText !== prevText) {
            lastStreamTextByStep.set(chunk.stepKey, safeText);
            markRunChildProgress(execParams.runId, childToken);
          } else {
            // Empty or duplicate unchanged stream snapshot: record raw I/O only and do NOT broadcast redundant SSE delta
            markRunChildIo(execParams.runId, childToken);
            return;
          }
          execParams.onStreamDelta?.({
            ...chunk,
            text: safeText,
          });
        }
      : undefined,
  };

  let rawHandle: RunningHandle;
  try {
    rawHandle = spawnRunnerFn
      ? spawnRunnerFn(runner, wrappedParams)
      : runner === 'codex'
        ? startCodexRun(wrappedParams)
        : runner === 'claude'
          ? startClaudeRun(wrappedParams)
          : runner === 'pi'
            ? startPiRun(wrappedParams)
            : startAgyRun(wrappedParams);
  } catch (err) {
    detachRunChildAttempt(execParams.runId, childToken, standaloneSessionToken);
    throw err;
  }

  const wrappedDone = rawHandle.done.then(
    (res) => {
      detachRunChildAttempt(execParams.runId, childToken, standaloneSessionToken);
      if (!dynRedactor.shouldWrap) return res;
      return {
        ...res,
        summary: dynRedactor.redactText(res.summary || ''),
        ...(res.error ? { error: dynRedactor.redactText(res.error) } : {}),
      };
    },
    (err) => {
      detachRunChildAttempt(execParams.runId, childToken, standaloneSessionToken);
      if (!dynRedactor.shouldWrap) throw err;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeErr = new Error(dynRedactor.redactText(rawMsg)) as Error & {
        status?: number;
      };
      if (
        err &&
        typeof err === 'object' &&
        typeof (err as { status?: unknown }).status === 'number'
      ) {
        safeErr.status = (err as { status: number }).status;
      }
      throw safeErr;
    }
  );

  return {
    ...rawHandle,
    done: wrappedDone,
  };
}

export function resolveValidUploadImageFilenames(
  userImageFiles: string[] | undefined
): string[] {
  if (!Array.isArray(userImageFiles) || userImageFiles.length === 0) return [];
  const valid: string[] = [];
  for (const filename of userImageFiles) {
    if (valid.length >= 8) break;
    const src = resolveSafeImageUploadPath(String(filename || ''));
    if (!src) continue;
    valid.push(path.basename(src));
  }
  return valid;
}

export function copyUserImagesWithTracking(
  userImageFiles: string[] | undefined,
  runId: string,
  turnPrefix: string
): { paths: string[]; copiedFilenames: string[]; skippedOverflow: number } {
  if (!Array.isArray(userImageFiles) || userImageFiles.length === 0) {
    return { paths: [], copiedFilenames: [], skippedOverflow: 0 };
  }
  const dir = ensureVerifiedRunAssetsSubdir(runId, 'images');
  const copied: string[] = [];
  const copiedFilenames: string[] = [];
  let idx = 0;
  let skippedOverflow = 0;
  for (const filename of userImageFiles) {
    const src = resolveSafeImageUploadPath(String(filename || ''));
    if (!src) continue;
    if (idx >= 8) {
      skippedOverflow++;
      continue;
    }
    idx++;
    const base = path.basename(src);
    try {
      const dest = copyFileToVerifiedRunAsset(src, dir, `${turnPrefix}-${idx}-${base}`);
      copied.push(dest);
      copiedFilenames.push(base);
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 403 || status === 409) throw err;
      // ignore unreadable file
    }
  }
  return { paths: copied, copiedFilenames, skippedOverflow };
}

export function copyUserImagesForRun(
  userImageFiles: string[] | undefined,
  runId: string,
  turnPrefix: string
): string[] {
  return copyUserImagesWithTracking(userImageFiles, runId, turnPrefix).paths;
}

export function copyUserAttachmentsWithTracking(
  userAttachmentFiles: string[] | undefined,
  runId: string,
  turnPrefix: string
): { attachments: PromptAttachment[]; copiedFilenames: string[]; skippedOverflow: number } {
  if (!Array.isArray(userAttachmentFiles) || userAttachmentFiles.length === 0) {
    return { attachments: [], copiedFilenames: [], skippedOverflow: 0 };
  }
  const dir = ensureVerifiedRunAssetsSubdir(runId, 'attachments');
  const results: PromptAttachment[] = [];
  const copiedFilenames: string[] = [];
  let idx = 0;
  let skippedOverflow = 0;
  for (const filename of userAttachmentFiles) {
    const cleanName = String(filename || '').trim();
    const meta = resolveAttachmentMeta(cleanName);
    if (!meta) continue;
    if (idx >= 8) {
      skippedOverflow++;
      continue;
    }
    idx++;
    const safeBase = meta.originalName.replace(/[^a-zA-Z0-9._-]+/g, '_');
    try {
      const outPath = writeVerifiedRunAssetFile(
        dir,
        `${turnPrefix}-${idx}-${safeBase}.md`,
        meta.extractedText,
        { mode: 'replace' }
      );
      results.push({
        name: meta.originalName,
        localPath: outPath,
        extractedText: meta.extractedText,
      });
      copiedFilenames.push(path.basename(cleanName));
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 403 || status === 409) throw err;
      // ignore write failure
    }
  }
  return { attachments: results, copiedFilenames, skippedOverflow };
}

export function copyUserAttachmentsForRun(
  userAttachmentFiles: string[] | undefined,
  runId: string,
  turnPrefix: string
): PromptAttachment[] {
  return copyUserAttachmentsWithTracking(userAttachmentFiles, runId, turnPrefix).attachments;
}

export function parseUploadFilenames(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const arr = JSON.parse(rawJson) as unknown[];
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        if (resolveSafeUploadPath(item.trim())) out.push(item.trim());
      } else if (
        item &&
        typeof item === 'object' &&
        typeof (item as { filename?: unknown }).filename === 'string'
      ) {
        const fn = ((item as { filename: string }).filename || '').trim();
        if (fn && resolveSafeUploadPath(fn)) out.push(fn);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface WorkitemContextDelta {
  latestNotes: string;
  notesChanged: boolean;
  allImageFilenames: string[];
  newImageFilenames: string[];
  allAttachmentFilenames: string[];
  newAttachmentFilenames: string[];
}

export function computeWorkitemContextDelta(run: RunRecord): WorkitemContextDelta {
  const supplements = resolveRunSupplements(run);
  const latestNotes = supplements.userNotes;
  const allImageFilenames = supplements.imageFilenames;
  const allAttachmentFilenames = supplements.attachmentFilenames;

  const prevNotes = run.synced_user_notes ?? '';
  const notesChanged = latestNotes.trim() !== prevNotes.trim();

  const prevImgSet = new Set(parseUploadFilenames(run.synced_user_images));
  const newImageFilenames = allImageFilenames.filter((fn) => !prevImgSet.has(fn));

  const prevAttSet = new Set(parseUploadFilenames(run.synced_user_attachments));
  const newAttachmentFilenames = allAttachmentFilenames.filter((fn) => !prevAttSet.has(fn));

  return {
    latestNotes,
    notesChanged,
    allImageFilenames,
    newImageFilenames,
    allAttachmentFilenames,
    newAttachmentFilenames,
  };
}

const IMAGE_EXTS_SET = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

/**
 * Deterministic 64-bit content fingerprint shared bit-for-bit with the frontend
 * (works identically in Node and non-HTTPS browsers with zero external deps).
 */
export function contentFingerprint(text: string): string {
  const input = text || '';
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((i & 0xff) << 16);
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  h1 ^= input.length;
  h1 = Math.imul(h1, 0x01000193);
  h2 ^= input.length;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 16;
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function hashYunxiaoComment(c: YunxiaoComment): string {
  const imgs = (c.images || []).map((i) => i.fileId).sort().join(',');
  return contentFingerprint(`${(c.content || '').trim()}\0${imgs}`);
}

function listNonImageYunxiaoAttachments(detail: YunxiaoWorkitemDetail): YunxiaoAttachment[] {
  return (detail.attachments || []).filter((att) => {
    const ext = (att.suffix || path.extname(att.name || '')).replace(/^\./, '').toLowerCase();
    return Boolean(att.id) && !IMAGE_EXTS_SET.has(ext);
  });
}

export interface SyncedYunxiaoState {
  subject: string;
  descriptionHash: string;
  descriptionLen: number;
  commentHashes: Record<string, string>;
  imageFileIds: string[];
  attachmentIds: string[];
  updatedAt?: number;
}

export function buildYunxiaoStateSnapshot(
  detail: YunxiaoWorkitemDetail,
  syncedImageFileIds: string[],
  prevState?: SyncedYunxiaoState | null,
  opts?: { onlySyncCommentIds?: Set<string> }
): SyncedYunxiaoState {
  // Backend P1-4 / Pi P2-02 / Pi P2-03:
  // - When `/comments` failed OR pagination was partial (duplicate page echo / maxPages cap),
  //   preserve previously synced hashes from `prevState` instead of wiping the baseline.
  // - When `onlySyncCommentIds` is provided (because >10 new comments exceeded the per-turn prompt
  //   budget), preserve `prevState.commentHashes` and ONLY record hashes for actually injected IDs.
  const preservePrevComments = Boolean(
    prevState &&
      (detail.commentsLoadFailed || detail.commentsPartial || opts?.onlySyncCommentIds)
  );
  const commentHashes: Record<string, string> = preservePrevComments
    ? { ...prevState!.commentHashes }
    : {};
  for (const c of detail.comments || []) {
    if (!c.id) continue;
    if (opts?.onlySyncCommentIds && !opts.onlySyncCommentIds.has(c.id)) {
      continue;
    }
    commentHashes[c.id] = hashYunxiaoComment(c);
  }
  const nonImageAttIds = listNonImageYunxiaoAttachments(detail).map((a) => a.id);
  const mergedAttIds =
    detail.attachmentsLoadFailed && prevState
      ? [...prevState.attachmentIds, ...nonImageAttIds]
      : nonImageAttIds;
  const mergedImageIds =
    detail.attachmentsLoadFailed && prevState
      ? [...prevState.imageFileIds, ...syncedImageFileIds]
      : syncedImageFileIds;
  return {
    subject: (detail.subject || '').trim(),
    descriptionHash: contentFingerprint((detail.descriptionMarkdown || '').trim()),
    descriptionLen: (detail.descriptionMarkdown || '').trim().length,
    commentHashes,
    imageFileIds: Array.from(new Set(mergedImageIds.filter(Boolean))),
    attachmentIds: Array.from(new Set(mergedAttIds.filter(Boolean))),
    updatedAt: detail.updatedAt || undefined,
  };
}

export function parseSyncedYunxiaoState(
  raw: string | null | undefined
): SyncedYunxiaoState | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SyncedYunxiaoState>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.descriptionHash !== 'string') {
      return null;
    }
    return {
      subject: typeof parsed.subject === 'string' ? parsed.subject : '',
      descriptionHash: parsed.descriptionHash,
      descriptionLen: typeof parsed.descriptionLen === 'number' ? parsed.descriptionLen : 0,
      commentHashes:
        parsed.commentHashes && typeof parsed.commentHashes === 'object'
          ? (parsed.commentHashes as Record<string, string>)
          : {},
      imageFileIds: Array.isArray(parsed.imageFileIds)
        ? parsed.imageFileIds.filter((x): x is string => typeof x === 'string')
        : [],
      attachmentIds: Array.isArray(parsed.attachmentIds)
        ? parsed.attachmentIds.filter((x): x is string => typeof x === 'string')
        : [],
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
    };
  } catch {
    return null;
  }
}

export interface YunxiaoWorkitemDelta {
  hasChanges: boolean;
  isLegacyBaseline: boolean;
  subjectChanged: boolean;
  latestSubject: string;
  descriptionChanged: boolean;
  latestDescriptionMarkdown: string;
  newOrUpdatedComments: YunxiaoComment[];
  newImageRefs: Array<{ fileId: string; name: string }>;
  newNonImageAttachments: YunxiaoAttachment[];
  syncedImageFileIdsBefore: string[];
}

export function computeYunxiaoWorkitemDelta(
  run: RunRecord,
  latestDetail: YunxiaoWorkitemDetail
): YunxiaoWorkitemDelta {
  const latestSubject = (latestDetail.subject || '').trim();
  const latestDesc = (latestDetail.descriptionMarkdown || '').trim();
  const allImageRefs = collectWorkitemImageRefs(latestDetail);
  const allNonImageAtts = listNonImageYunxiaoAttachments(latestDetail);
  const prev = parseSyncedYunxiaoState(run.synced_yunxiao_state);

  if (prev) {
    const subjectChanged = Boolean(latestSubject && latestSubject !== prev.subject.trim());
    const descriptionChanged = contentFingerprint(latestDesc) !== prev.descriptionHash;
    const newOrUpdatedComments = (latestDetail.comments || []).filter((c) => {
      if (!c.id) return false;
      const prevHash = prev.commentHashes[c.id];
      return !prevHash || prevHash !== hashYunxiaoComment(c);
    });
    const prevImgSet = new Set(prev.imageFileIds);
    const newImageRefs = allImageRefs.filter((r) => !prevImgSet.has(r.fileId));
    const prevAttSet = new Set(prev.attachmentIds);
    const newNonImageAttachments = allNonImageAtts.filter((a) => !prevAttSet.has(a.id));
    const hasChanges =
      subjectChanged ||
      descriptionChanged ||
      newOrUpdatedComments.length > 0 ||
      newImageRefs.length > 0 ||
      newNonImageAttachments.length > 0;
    return {
      hasChanges,
      isLegacyBaseline: false,
      subjectChanged,
      latestSubject,
      descriptionChanged,
      latestDescriptionMarkdown: latestDesc,
      newOrUpdatedComments,
      newImageRefs,
      newNonImageAttachments,
      syncedImageFileIdsBefore: prev.imageFileIds,
    };
  }

  // Legacy run created before synced_yunxiao_state existed:
  // Detect edits made AFTER run.created_at via gmtModified / comment.createdAt / attachment.createdAt.
  const baselineTs = run.created_at || 0;
  const subjectChanged = Boolean(
    latestSubject && run.workitem_subject?.trim() && latestSubject !== run.workitem_subject.trim()
  );
  const modifiedAfterStart = Boolean(
    baselineTs > 0 && latestDetail.updatedAt && latestDetail.updatedAt > baselineTs + 1000
  );
  const newOrUpdatedComments = (latestDetail.comments || []).filter(
    (c) => Boolean(c.createdAt && baselineTs > 0 && c.createdAt > baselineTs + 1000)
  );
  const newNonImageAttachments = allNonImageAtts.filter(
    (a) => Boolean(a.createdAt && baselineTs > 0 && a.createdAt > baselineTs + 1000)
  );
  const descriptionChanged = modifiedAfterStart && Boolean(latestDesc);

  let newImageRefs: Array<{ fileId: string; name: string }> = [];
  if (modifiedAfterStart) {
    // Re-sync latest images (capped at 6 by downloader) so replaced or added screenshots are guaranteed visible
    newImageRefs = allImageRefs;
  } else if (newOrUpdatedComments.length > 0) {
    const commentImgIds = new Set(
      newOrUpdatedComments.flatMap((c) => (c.images || []).map((i) => i.fileId))
    );
    newImageRefs = allImageRefs.filter((r) => commentImgIds.has(r.fileId));
  }

  const hasChanges =
    subjectChanged ||
    descriptionChanged ||
    newOrUpdatedComments.length > 0 ||
    newImageRefs.length > 0 ||
    newNonImageAttachments.length > 0;

  return {
    hasChanges,
    isLegacyBaseline: true,
    subjectChanged,
    latestSubject,
    descriptionChanged,
    latestDescriptionMarkdown: latestDesc,
    newOrUpdatedComments,
    newImageRefs,
    newNonImageAttachments,
    // For legacy runs without detected changes, mark current images as already synced in baseline
    syncedImageFileIdsBefore: hasChanges ? [] : allImageRefs.map((r) => r.fileId),
  };
}

// Pi may prefix a session name with a timestamp. Both legacy and per-turn
// names must resolve to one exact run ID before cleanup.
export function extractPiSessionRunId(entryName: string): string | null {
  const turnScoped = entryName.match(/codeup-([a-zA-Z0-9_-]+?)-t\d+(?:[-_.]|$)/);
  if (turnScoped) return turnScoped[1];
  const legacy = entryName.match(/codeup-([a-zA-Z0-9_-]+?)(?:\.[^.]+|$)/);
  return legacy ? legacy[1] : null;
}

/**
 * R3-P1-03: Anchored workbench legacy Pi `.jsonl` filename matcher shared across both
 * batch storage GC and single-run deletion (`cleanupRunDiskAssets`) so non-`.jsonl` files,
 * backup archives, directories, or unrelated personal sessions inside `.data/pi-sessions/`
 * are NEVER deleted.
 */
export function extractManagedPiSessionJsonlRunId(entryName: string): string | null {
  if (!entryName || !entryName.endsWith('.jsonl')) return null;
  const m = entryName.match(
    /^(?:[0-9TZ._-]+_)?codeup-([a-zA-Z0-9_-]+?)(?:-t\d+(?:-[a-zA-Z0-9]+)?)?\.jsonl$/
  );
  return m ? m[1] : null;
}

export { ensureRunScreenshotsDir, getVerifiedRunScreenshotsDir };

function isPathInsideDir(childPath: string, parentDir: string): boolean {
  const rel = path.relative(normalizePathForCompare(parentDir), normalizePathForCompare(childPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Derives CLI-facing writable roots by appending an optional managed screenshots dir
 * without mutating the workspace model (`resolveRunExecutionRoots`), and verifies no
 * overlap with readonly reference roots.
 */
export function deriveCliWritableRootsWithScreenshots(opts: {
  cwd?: string;
  writableRoots?: string[];
  referenceRoots?: string[];
  screenshotsDir?: string;
}): string[] {
  const base = Array.isArray(opts.writableRoots) ? [...opts.writableRoots] : [];
  const shots = (opts.screenshotsDir || '').trim();
  if (!shots) return base;
  const realShots = (() => {
    try {
      return fs.realpathSync(shots);
    } catch {
      return path.resolve(shots);
    }
  })();
  for (const refDir of opts.referenceRoots || []) {
    if (!refDir) continue;
    const realRef = (() => {
      try {
        return fs.realpathSync(refDir);
      } catch {
        return path.resolve(refDir);
      }
    })();
    if (isPathInsideDir(realShots, realRef) || isPathInsideDir(realRef, realShots)) {
      throw Object.assign(
        new Error(`安全拦截：会话截图目录「${shots}」与只读参考目录「${refDir}」存在路径重叠，已中止启动`),
        { status: 400 }
      );
    }
  }
  const cwdNorm = opts.cwd ? normalizePathForCompare(opts.cwd) : '';
  const shotsNorm = normalizePathForCompare(realShots);
  if (cwdNorm && isPathInsideDir(realShots, opts.cwd!)) {
    return base;
  }
  const seen = new Set(base.filter(Boolean).map((p) => normalizePathForCompare(p)));
  if (!seen.has(shotsNorm)) {
    base.push(realShots);
  }
  return base;
}

export function cleanupRunDiskAssets(runId: string): void {
  if (!runId || !/^[a-zA-Z0-9_-]+$/.test(runId)) return;
  // Strictly verify BOTH RUN_ASSETS_DIR root and RUN_ASSETS_DIR/<runId> are real non-symlink
  // directories strictly contained under RUN_ASSETS_DIR before deleting anything.
  const verifiedRunDir = getVerifiedRunAssetsDir(runId);
  if (verifiedRunDir) {
    try {
      fs.rmSync(verifiedRunDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // ignore EBUSY
    }
  }
  if (isNonSymlinkDirectory(PI_SESSIONS_DIR)) {
    try {
      const realPiRoot = fs.realpathSync(PI_SESSIONS_DIR);
      for (const ent of fs.readdirSync(realPiRoot, { withFileTypes: true })) {
        // R3-P1-03: Delete ONLY verified regular `.jsonl` files matching workbench naming for this exact runId
        if (extractManagedPiSessionJsonlRunId(ent.name) !== runId) continue;
        if (ent.isSymbolicLink() || !ent.isFile()) continue;
        const full = path.join(realPiRoot, ent.name);
        try {
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          const realEntry = fs.realpathSync(full);
          if (!isPathInsideRoot(realEntry, realPiRoot) || realEntry === realPiRoot) continue;
          fs.unlinkSync(realEntry);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
}

const STALE_RUNNER_TEMP_FILE_RE = /^(?:pi-prompt-\d+\.md|codex-last-\d+-\d+\.txt)$/;

/**
 * Sweep leftover plaintext runner temp files (`pi-prompt-*.md`, `codex-last-*.txt`)
 * under RUN_ASSETS_DIR/<runId>/ on startup (e.g. after crash or Windows EBUSY).
 * Strictly validates that `assetsRoot` itself AND every `<runId>` subdir are real non-symlink
 * directories strictly inside `assetsRoot`, ignoring symlinks, subdirectories, screenshots,
 * and user/Yunxiao attachments.
 */
export function sweepStaleRunnerTempFiles(assetsRoot = RUN_ASSETS_DIR): {
  removed: number;
  failed: number;
} {
  let removed = 0;
  let failed = 0;
  if (!assetsRoot || !isNonSymlinkDirectory(assetsRoot)) return { removed, failed };
  let realAssetsRoot = '';
  try {
    realAssetsRoot = fs.realpathSync(assetsRoot);
  } catch {
    return { removed, failed };
  }
  let runDirs: fs.Dirent[] = [];
  try {
    runDirs = fs.readdirSync(realAssetsRoot, { withFileTypes: true });
  } catch {
    return { removed, failed };
  }
  for (const dirEnt of runDirs) {
    if (!dirEnt.isDirectory() || dirEnt.isSymbolicLink()) continue;
    const runDirPath = path.join(realAssetsRoot, dirEnt.name);
    let realRunDir = '';
    try {
      const dirStat = fs.lstatSync(runDirPath);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      realRunDir = fs.realpathSync(runDirPath);
      if (!isPathInsideRoot(realRunDir, realAssetsRoot) || realRunDir === realAssetsRoot) continue;
    } catch {
      continue;
    }
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(realRunDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!STALE_RUNNER_TEMP_FILE_RE.test(ent.name)) continue;
      const fullPath = path.join(realRunDir, ent.name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const realFile = fs.realpathSync(fullPath);
        if (!isPathInsideRoot(realFile, realRunDir) || realFile === realRunDir) continue;
        fs.rmSync(realFile, { force: true, maxRetries: 2, retryDelay: 50 });
        removed++;
      } catch {
        failed++;
      }
    }
  }
  return { removed, failed };
}
