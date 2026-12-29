import type { Response } from 'express';
import {
  appendRunEvent,
  getRunById,
  listRunWorkspaces,
  listRunWorkspacesForRunIds,
  updateRunContextRecord,
  updateRunContextRecordAtomic,
  updateRunRecord,
  type ClientRunWorkspace,
  type RunContextAtomicPatch,
  type RunEventRecord,
  type RunRecord,
  type RunWorkspaceRecord,
} from '../db/index.js';
import {
  resolveRunSupplements,
  type UploadedAttachmentMeta,
  type UploadedImageMeta,
} from '../uploads/supplements.js';
import { getRunLiveRuntimeSnapshot } from './runtime-state.js';
import type { LiveRunRuntimeSnapshot } from './types.js';

export const DEFAULT_MAX_SSE_QUEUE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_SSE_STALL_MS = 15_000;
const SSE_HEARTBEAT_INTERVAL_MS = 20_000;
const SSE_PING_FRAME = 'event: ping\ndata: {}\n\n';
const SSE_PING_BYTES = Buffer.byteLength(SSE_PING_FRAME, 'utf8');

interface QueuedSseFrame {
  eventName: string;
  data: string;
  bytes: number;
}

export interface SseClientOptions {
  maxQueueBytes?: number;
  maxStallMs?: number;
}

interface SseClientEntry {
  res: Response;
  queue: QueuedSseFrame[];
  queuedBytes: number;
  draining: boolean;
  stallTimer: NodeJS.Timeout | null;
  closed: boolean;
  maxQueueBytes: number;
  maxStallMs: number;
  cleanup: () => void;
  send: (eventName: string, data: string, bytes: number) => void;
}

const subscribers = new Map<string, Set<SseClientEntry>>();
const globalSubscribers = new Set<SseClientEntry>();
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

function hasAnySseSubscriber(): boolean {
  if (globalSubscribers.size > 0) return true;
  for (const set of subscribers.values()) {
    if (set.size > 0) return true;
  }
  return false;
}

function sendHeartbeatToEntry(entry: SseClientEntry): void {
  // Respect backpressure: never pile keep-alive frames onto a draining or queued socket
  if (entry.closed || entry.draining || entry.queue.length > 0) return;
  entry.send('ping', SSE_PING_FRAME, SSE_PING_BYTES);
}

function ensureHeartbeatTimer(): void {
  if (heartbeatTimer || !hasAnySseSubscriber()) return;
  heartbeatTimer = setInterval(() => {
    if (!hasAnySseSubscriber()) {
      stopHeartbeatTimer();
      return;
    }
    for (const set of Array.from(subscribers.values())) {
      for (const entry of Array.from(set)) {
        sendHeartbeatToEntry(entry);
      }
    }
    for (const entry of Array.from(globalSubscribers)) {
      sendHeartbeatToEntry(entry);
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
}

function stopHeartbeatTimer(): void {
  if (!heartbeatTimer) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function stopHeartbeatTimerIfEmpty(): void {
  if (!hasAnySseSubscriber()) {
    stopHeartbeatTimer();
  }
}

function createSseClientEntry(
  res: Response,
  removeFromRegistry: (entry: SseClientEntry) => void,
  opts?: SseClientOptions
): SseClientEntry {
  const maxQueueBytes = Math.max(4096, opts?.maxQueueBytes ?? DEFAULT_MAX_SSE_QUEUE_BYTES);
  const maxStallMs = Math.max(50, opts?.maxStallMs ?? DEFAULT_MAX_SSE_STALL_MS);

  const entry: SseClientEntry = {
    res,
    queue: [],
    queuedBytes: 0,
    draining: false,
    stallTimer: null,
    closed: false,
    maxQueueBytes,
    maxStallMs,
    cleanup: () => {},
    send: () => {},
  };

  const clearStallTimer = () => {
    if (entry.stallTimer) {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = null;
    }
  };

  const evictSlowClient = () => {
    if (entry.closed) return;
    entry.cleanup();
    try {
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch {
      // ignore end error on broken socket
    }
  };

  const armStallTimer = () => {
    clearStallTimer();
    entry.stallTimer = setTimeout(() => {
      evictSlowClient();
    }, entry.maxStallMs);
    entry.stallTimer.unref?.();
  };

  const flushQueue = () => {
    if (entry.closed) return;
    clearStallTimer();
    while (entry.queue.length > 0) {
      if (res.writableEnded || res.destroyed) {
        entry.cleanup();
        return;
      }
      const next = entry.queue.shift()!;
      entry.queuedBytes = Math.max(0, entry.queuedBytes - next.bytes);
      try {
        const ok = res.write(next.data);
        if (ok === false) {
          entry.draining = true;
          armStallTimer();
          return;
        }
      } catch {
        entry.cleanup();
        return;
      }
    }
    entry.draining = false;
  };

  const onDrain = () => {
    flushQueue();
  };
  const onClose = () => {
    entry.cleanup();
  };
  const onError = () => {
    entry.cleanup();
  };

  entry.cleanup = () => {
    if (entry.closed) return;
    entry.closed = true;
    clearStallTimer();
    entry.queue.length = 0;
    entry.queuedBytes = 0;
    entry.draining = false;
    res.off?.('drain', onDrain);
    res.off?.('close', onClose);
    res.off?.('error', onError);
    removeFromRegistry(entry);
  };

  entry.send = (eventName: string, data: string, bytes: number) => {
    if (entry.closed || res.writableEnded || res.destroyed) {
      entry.cleanup();
      return;
    }

    if (!entry.draining && entry.queue.length === 0) {
      try {
        const ok = res.write(data);
        if (ok === false) {
          entry.draining = true;
          armStallTimer();
        }
      } catch {
        entry.cleanup();
      }
      return;
    }

    // While draining, shed oldest non-authoritative stream_delta frames first if nearing buffer cap.
    if (entry.queuedBytes + bytes > entry.maxQueueBytes) {
      for (let i = 0; i < entry.queue.length && entry.queuedBytes + bytes > entry.maxQueueBytes; ) {
        if (entry.queue[i].eventName === 'stream_delta') {
          const dropped = entry.queue.splice(i, 1)[0];
          entry.queuedBytes = Math.max(0, entry.queuedBytes - dropped.bytes);
        } else {
          i++;
        }
      }
      // If the incoming frame itself is a stream_delta and queue is still full, drop it before evicting.
      if (eventName === 'stream_delta' && entry.queuedBytes + bytes > entry.maxQueueBytes) {
        return;
      }
      if (entry.queuedBytes + bytes > entry.maxQueueBytes) {
        evictSlowClient();
        return;
      }
    }

    entry.queue.push({ eventName, data, bytes });
    entry.queuedBytes += bytes;
    if (!entry.stallTimer) {
      armStallTimer();
    }
  };

  res.on?.('drain', onDrain);
  res.on?.('close', onClose);
  res.on?.('error', onError);

  return entry;
}

interface CoalescedStreamDeltaEntry {
  timer: ReturnType<typeof setTimeout> | null;
  pendingPayload: unknown;
  hasPending: boolean;
}

const STREAM_DELTA_COALESCE_MS = 80;
const coalescedDeltas = new Map<string, CoalescedStreamDeltaEntry>();

function cancelCoalescedDeltasForRun(runId: string): void {
  const prefix = `${runId}\0`;
  for (const [key, state] of coalescedDeltas) {
    if (!key.startsWith(prefix)) continue;
    if (state.timer) clearTimeout(state.timer);
    coalescedDeltas.delete(key);
  }
}

function cancelAllCoalescedDeltas(): void {
  for (const state of coalescedDeltas.values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  coalescedDeltas.clear();
}

export function broadcastToRun(runId: string, eventName: string, payload: unknown): void {
  if (eventName === 'event' || eventName === 'run_status') {
    cancelCoalescedDeltasForRun(runId);
  }
  const set = subscribers.get(runId);
  const hasRunSubs = Boolean(set && set.size > 0);
  const hasGlobalStatusSubs = eventName === 'run_status' && globalSubscribers.size > 0;
  const hasGlobalQueueSubs = eventName === 'queue_update' && globalSubscribers.size > 0;
  // Skip JSON serialization entirely when nobody is subscribed to this frame
  if (!hasRunSubs && !hasGlobalStatusSubs && !hasGlobalQueueSubs) {
    return;
  }
  if (hasRunSubs || hasGlobalStatusSubs) {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    const bytes = Buffer.byteLength(data, 'utf8');
    if (set && hasRunSubs) {
      for (const entry of Array.from(set)) {
        entry.send(eventName, data, bytes);
      }
      if (set.size === 0) {
        subscribers.delete(runId);
      }
    }
    if (hasGlobalStatusSubs) {
      for (const entry of Array.from(globalSubscribers)) {
        entry.send(eventName, data, bytes);
      }
    }
  }
  if (hasGlobalQueueSubs) {
    const queueArr =
      payload && typeof payload === 'object' && Array.isArray((payload as { queue?: unknown }).queue)
        ? (payload as { queue: unknown[] }).queue
        : [];
    const lightData = `event: queue_changed\ndata: ${JSON.stringify({
      runId,
      count: queueArr.length,
      updatedAt: Date.now(),
    })}\n\n`;
    const lightBytes = Buffer.byteLength(lightData, 'utf8');
    for (const entry of Array.from(globalSubscribers)) {
      entry.send('queue_changed', lightData, lightBytes);
    }
  }
}

/**
 * Coalesced stream_delta emitter for live runner output:
 * - Skips all work when 0 subscribers are connected to `runId`.
 * - Sends the leading chunk immediately for 0ms TTFT, then coalesces intermediate cumulative
 *   snapshots within ~80ms to avoid O(N²) JSON serialization & SSE bandwidth on long reports.
 * - Immediately cancels timers and flushes `done: true` frames.
 */
export function broadcastStreamDelta(
  runId: string,
  payload: { stepKey?: string; text?: string; done?: boolean; [k: string]: unknown }
): void {
  const set = subscribers.get(runId);
  if (!set || set.size === 0) {
    cancelCoalescedDeltasForRun(runId);
    return;
  }
  const stepKey = typeof payload.stepKey === 'string' ? payload.stepKey : '__default__';
  const mapKey = `${runId}\0${stepKey}`;
  if (payload.done) {
    const existing = coalescedDeltas.get(mapKey);
    if (existing?.timer) clearTimeout(existing.timer);
    coalescedDeltas.delete(mapKey);
    broadcastToRun(runId, 'stream_delta', payload);
    return;
  }
  const existing = coalescedDeltas.get(mapKey);
  if (existing && existing.timer) {
    existing.pendingPayload = payload;
    existing.hasPending = true;
    return;
  }
  // Leading edge: emit immediately, then arm cooldown window
  broadcastToRun(runId, 'stream_delta', payload);
  const entry: CoalescedStreamDeltaEntry = {
    timer: null,
    pendingPayload: null,
    hasPending: false,
  };
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (entry.hasPending) {
      const nextPayload = entry.pendingPayload;
      entry.pendingPayload = null;
      entry.hasPending = false;
      coalescedDeltas.delete(mapKey);
      if ((subscribers.get(runId)?.size || 0) > 0) {
        broadcastToRun(runId, 'stream_delta', nextPayload);
      }
    } else {
      coalescedDeltas.delete(mapKey);
    }
  }, STREAM_DELTA_COALESCE_MS);
  entry.timer.unref?.();
  coalescedDeltas.set(mapKey, entry);
}

/**
 * Immediately close every active per-run and global SSE stream so graceful server shutdown /
 * restart never waits on open browser EventSource connections (avoiding EADDRINUSE races).
 */
export function closeAllSseStreams(): void {
  stopHeartbeatTimer();
  cancelAllCoalescedDeltas();
  const closeEntry = (entry: SseClientEntry) => {
    entry.cleanup();
    try {
      if (!entry.res.writableEnded && !entry.res.destroyed) {
        entry.res.end();
      }
    } catch {
      // ignore end error on broken socket
    }
  };
  for (const set of Array.from(subscribers.values())) {
    for (const entry of Array.from(set)) {
      closeEntry(entry);
    }
  }
  subscribers.clear();
  for (const entry of Array.from(globalSubscribers)) {
    closeEntry(entry);
  }
  globalSubscribers.clear();
}

export function subscribeRunStream(
  runId: string,
  res: Response,
  opts?: SseClientOptions
): () => void {
  let set = subscribers.get(runId);
  if (!set) {
    set = new Set();
    subscribers.set(runId, set);
  }
  const entry = createSseClientEntry(
    res,
    (target) => {
      const current = subscribers.get(runId);
      current?.delete(target);
      if (current && current.size === 0) {
        subscribers.delete(runId);
        cancelCoalescedDeltasForRun(runId);
      }
      stopHeartbeatTimerIfEmpty();
    },
    opts
  );
  set.add(entry);
  ensureHeartbeatTimer();
  return () => {
    entry.cleanup();
  };
}

export function subscribeGlobalStream(res: Response, opts?: SseClientOptions): () => void {
  const entry = createSseClientEntry(
    res,
    (target) => {
      globalSubscribers.delete(target);
      stopHeartbeatTimerIfEmpty();
    },
    opts
  );
  globalSubscribers.add(entry);
  ensureHeartbeatTimer();
  return () => {
    entry.cleanup();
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

export function sanitizeRunWorkspaceForClient(ws: RunWorkspaceRecord): ClientRunWorkspace {
  const { repo_common_dir: _omit, ...safe } = ws;
  return safe;
}

export type ClientRunRecord = Omit<
  RunRecord,
  'repo_common_dir' | 'user_images' | 'user_attachments'
> & {
  user_images: UploadedImageMeta[];
  user_attachments: UploadedAttachmentMeta[];
  runtime_revision: number;
  context_revision: number;
  verdict_revision: number;
  workspaces?: ClientRunWorkspace[];
  runtime?: Readonly<LiveRunRuntimeSnapshot>;
};

function sanitizeRunForClientWithWorkspaces(
  run: RunRecord,
  rows: RunWorkspaceRecord[]
): ClientRunRecord {
  const {
    repo_common_dir: _omit,
    user_images: _rawImgs,
    user_attachments: _rawAtts,
    ...safe
  } = run;
  const supplements = resolveRunSupplements(run);
  const liveRuntime =
    run.status === 'running' || run.status === 'queued'
      ? getRunLiveRuntimeSnapshot(run.id)
      : undefined;
  const clientRun: ClientRunRecord = {
    ...safe,
    user_images: supplements.userImages,
    user_attachments: supplements.userAttachments,
    runtime_revision: Number(run.runtime_revision) || 0,
    context_revision: Number(run.context_revision) || 0,
    verdict_revision: Number(run.verdict_revision) || 0,
    ...(liveRuntime ? { runtime: liveRuntime } : {}),
  };
  if (rows.length > 0) {
    clientRun.workspaces = rows.map(sanitizeRunWorkspaceForClient);
  }
  return clientRun;
}

/**
 * Strip internal repository fingerprint metadata (`repo_common_dir`) before exposing RunRecord
 * over HTTP REST or SSE so legacy pre-upgrade rows containing raw remote URLs can never leak.
 * Hydrates normalized per-run supplements (`user_images`, `user_attachments`) and sanitized `workspaces`.
 */
export function sanitizeRunForClient(run: RunRecord): ClientRunRecord {
  return sanitizeRunForClientWithWorkspaces(run, listRunWorkspaces(run.id));
}

/**
 * Batch version of `sanitizeRunForClient` that loads `run_workspaces` in one SQLite query
 * instead of N+1 per-run queries on list endpoints.
 */
export function sanitizeRunsForClient(runs: RunRecord[]): ClientRunRecord[] {
  if (runs.length === 0) return [];
  const wsMap = listRunWorkspacesForRunIds(runs.map((r) => r.id));
  return runs.map((run) => sanitizeRunForClientWithWorkspaces(run, wsMap.get(run.id) || []));
}

export function updateAndBroadcastRun(
  runId: string,
  patch: Partial<RunRecord>,
  opts?: { preserveUpdatedAt?: boolean; bumpVerdictRevision?: boolean }
): RunRecord | undefined {
  const updated = updateRunRecord(runId, patch, opts);
  if (updated) {
    broadcastToRun(runId, 'run_status', sanitizeRunForClient(updated));
  }
  return updated;
}

export function updateAndBroadcastRunContext(
  runId: string,
  patch: {
    user_notes?: string;
    user_images?: string;
    user_attachments?: string;
  }
): RunRecord | undefined {
  const updated = updateRunContextRecord(runId, patch);
  if (updated) {
    broadcastToRun(runId, 'run_status', sanitizeRunForClient(updated));
  }
  return updated;
}

export function updateAndBroadcastRunContextAtomic(
  runId: string,
  patch: RunContextAtomicPatch
):
  | { status: 'ok'; run: RunRecord }
  | { status: 'not_found' }
  | { status: 'conflict'; run: RunRecord } {
  const res = updateRunContextRecordAtomic(runId, patch);
  if (res.status === 'ok') {
    broadcastToRun(runId, 'run_status', sanitizeRunForClient(res.run));
  }
  return res;
}
