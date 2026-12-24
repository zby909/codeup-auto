import type {
  PermissionMode,
  RunEventRecord,
  RunMode,
  RunnerType,
  RunUsageTelemetry,
  UploadedImage,
} from '../../types';
import { parseJsonMeta } from '../../utils/format';
import { getPermissionShortLabel } from '../PermissionSelect';

export interface FollowupPayload {
  message: string;
  mode?: RunMode;
  runner?: RunnerType;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  userImageFiles?: string[];
}

export function formatTok(n?: number): string {
  if (typeof n !== 'number') return '-';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function formatDuration(secs?: number): string {
  if (typeof secs !== 'number' || !Number.isFinite(secs) || secs < 0) return '';
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const totalSec = Math.round(secs);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s}s`;
}

export function parseUsage(raw?: string): RunUsageTelemetry {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as RunUsageTelemetry;
  } catch {
    return {};
  }
}

export function parseMeta(raw?: string): Record<string, unknown> {
  return parseJsonMeta(raw);
}

export function permissionLabel(runner: RunnerType, p?: PermissionMode): string {
  return getPermissionShortLabel(runner, p);
}

const TOOL_ERROR_TITLE_RE =
  /^(?:\[[^\]]+\]\s*)?(?:[a-zA-Z0-9_.-]+\s*失败(?:\s*·.*)?|stderr)$/i;

const HARMLESS_STDERR_CONTENT_RE =
  /http:\s*TLS handshake error from 127\.0\.0\.1|client sent an HTTP request to an HTTPS server|Warning:\s*No project session found with id|creating a new session with that id/i;

export function isToolErrorEvent(ev: RunEventRecord): boolean {
  if (ev.meta && (ev.meta.includes('isToolError') || ev.meta.includes('isStderr'))) {
    const m = parseMeta(ev.meta);
    if (m.isToolError === true || m.isStderr === true) return true;
  }
  if (ev.kind === 'error' && TOOL_ERROR_TITLE_RE.test((ev.title || '').trim())) {
    return true;
  }
  return false;
}

export function isIgnorableNoiseEvent(ev: RunEventRecord): boolean {
  const t = (ev.title || '').trim();
  if (/^(?:\[[^\]]+\]\s*)?stderr$/i.test(t) && HARMLESS_STDERR_CONTENT_RE.test(ev.content || '')) {
    return true;
  }
  return false;
}

export function isProcessActivityEvent(ev: RunEventRecord): boolean {
  return (
    ev.kind === 'tool_call' ||
    ev.kind === 'tool_result' ||
    ev.kind === 'command' ||
    ev.kind === 'thinking' ||
    isToolErrorEvent(ev)
  );
}

export function summarizeActivityGroup(events: RunEventRecord[]): {
  actorPrefix: string;
  toolOps: number;
  cmdOps: number;
  thinkOps: number;
  toolErrOps: number;
  touchedFiles: string[];
  latestTitle: string;
} {
  let toolCalls = 0;
  let toolResults = 0;
  let cmdOps = 0;
  let thinkOps = 0;
  let toolErrOps = 0;
  const actorCounts = new Map<string, number>();
  const fileSet = new Set<string>();

  for (const ev of events) {
    if (isToolErrorEvent(ev)) {
      toolErrOps++;
      toolResults++;
    } else if (ev.kind === 'tool_call') toolCalls++;
    else if (ev.kind === 'tool_result') toolResults++;
    else if (ev.kind === 'command') cmdOps++;
    else if (ev.kind === 'thinking') thinkOps++;

    const t = ev.title || '';
    const actorMatch = t.match(/^\[([^\]]+)\]\s*/);
    if (actorMatch) {
      actorCounts.set(actorMatch[1], (actorCounts.get(actorMatch[1]) || 0) + 1);
    }
    const fileMatches = t.match(
      /[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|vue|css|scss|json|md|html|py|go|java|yml|yaml)\b/g
    );
    if (fileMatches) {
      for (const f of fileMatches) {
        if (fileSet.size < 3) fileSet.add(f);
      }
    }
  }

  let actorPrefix = '';
  let maxCount = 0;
  for (const [label, cnt] of actorCounts.entries()) {
    if (cnt > maxCount) {
      maxCount = cnt;
      actorPrefix = label;
    }
  }

  const latestTitle = (events[events.length - 1]?.title || '').replace(/^\[[^\]]+\]\s*/, '');
  const toolOps = Math.max(toolCalls, toolResults);
  return {
    actorPrefix,
    toolOps,
    cmdOps,
    thinkOps,
    toolErrOps,
    touchedFiles: Array.from(fileSet),
    latestTitle,
  };
}

/**
 * Module-scoped per-run composer draft cache (capped to 50 entries) so switching tabs
 * preserves each run's unsent draft without leaking memory or crossing runs.
 */
export const composerDraftsByRun = new Map<string, { text: string; images: UploadedImage[] }>();
const MAX_COMPOSER_DRAFT_CACHE = 50;

export function saveComposerDraft(
  runId: string,
  draft: { text: string; images: UploadedImage[] }
): void {
  if (!runId) return;
  if (!draft.text && draft.images.length === 0) {
    composerDraftsByRun.delete(runId);
    return;
  }
  composerDraftsByRun.delete(runId);
  composerDraftsByRun.set(runId, draft);
  if (composerDraftsByRun.size > MAX_COMPOSER_DRAFT_CACHE) {
    const oldestKey = composerDraftsByRun.keys().next().value;
    if (oldestKey) composerDraftsByRun.delete(oldestKey);
  }
}

export function clearRunComposerDraft(runId: string): void {
  composerDraftsByRun.delete(runId);
}
