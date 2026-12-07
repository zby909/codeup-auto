import fs from 'node:fs';
import path from 'node:path';
import { PI_SESSIONS_DIR, RUN_ASSETS_DIR } from '../config.js';
import { getSettings, type RunRecord, type WorkitemPrefsRecord } from '../db/index.js';
import { resolveAttachmentMeta, resolveSafeUploadPath } from '../routes/uploads.js';
import { startAgyRun } from './agy.js';
import { startCodexRun } from './codex.js';
import { getPreferredPiDefaultModel } from './models.js';
import { startPiRun } from './pi.js';
import type { PromptAttachment } from './prompt.js';
import { resolveSystemProxyEnv } from './proxy.js';
import type { RunnerExecutionParams, RunnerType, RunningHandle } from './types.js';

export function buildExtraEnv(runner: RunnerType): Record<string, string> {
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

export const SAFE_CLI_OPTION_RE = /^[a-zA-Z0-9@][a-zA-Z0-9._/:@+-]{0,119}$/;

export function validateOptionalCliArg(label: string, raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${label} 参数类型无效，必须为字符串`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!SAFE_CLI_OPTION_RE.test(trimmed)) {
    throw new Error(`${label} 包含非法字符或不能以 - 开头：${trimmed.slice(0, 40)}`);
  }
  return trimmed;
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
  if (runner === 'pi') {
    const model =
      validateOptionalCliArg(
        'Pi 模型',
        requestedModel?.trim() || settings.pi_model.trim() || getPreferredPiDefaultModel()
      ) || '';
    const provider = validateOptionalCliArg('Pi Provider', settings.pi_provider.trim()) || '';
    return { model, provider };
  }
  const model =
    validateOptionalCliArg('AGY 模型', requestedModel?.trim() || settings.agy_model.trim()) || '';
  return { model, provider: '' };
}

export function launchRunnerProcess(
  runner: RunnerType,
  execParams: RunnerExecutionParams
): RunningHandle {
  if (runner === 'codex') return startCodexRun(execParams);
  if (runner === 'pi') return startPiRun(execParams);
  return startAgyRun(execParams);
}

export function resolveValidUploadImageFilenames(
  userImageFiles: string[] | undefined
): string[] {
  if (!Array.isArray(userImageFiles) || userImageFiles.length === 0) return [];
  const valid: string[] = [];
  for (const filename of userImageFiles) {
    if (valid.length >= 8) break;
    const src = resolveSafeUploadPath(String(filename || ''));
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
  const dir = path.join(RUN_ASSETS_DIR, runId, 'images');
  fs.mkdirSync(dir, { recursive: true });
  const copied: string[] = [];
  const copiedFilenames: string[] = [];
  let idx = 0;
  let skippedOverflow = 0;
  for (const filename of userImageFiles) {
    const src = resolveSafeUploadPath(String(filename || ''));
    if (!src) continue;
    if (idx >= 8) {
      skippedOverflow++;
      continue;
    }
    idx++;
    const base = path.basename(src);
    const dest = path.join(dir, `${turnPrefix}-${idx}-${base}`);
    try {
      fs.copyFileSync(src, dest);
      copied.push(dest);
      copiedFilenames.push(base);
    } catch {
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
  const dir = path.join(RUN_ASSETS_DIR, runId, 'attachments');
  fs.mkdirSync(dir, { recursive: true });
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
    const outPath = path.join(dir, `${turnPrefix}-${idx}-${safeBase}.md`);
    try {
      fs.writeFileSync(outPath, meta.extractedText, 'utf8');
      results.push({
        name: meta.originalName,
        localPath: outPath,
        extractedText: meta.extractedText,
      });
      copiedFilenames.push(path.basename(cleanName));
    } catch {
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

function listLegacyCopiedBasenames(runId: string, subdir: 'images' | 'attachments'): string[] {
  try {
    const dir = path.join(RUN_ASSETS_DIR, runId, subdir);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir);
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

export function computeWorkitemContextDelta(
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
