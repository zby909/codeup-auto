import type { Response } from 'express';
import {
  appendRunEvent,
  getRunById,
  listRunWorkspaces,
  updateRunContextRecord,
  updateRunRecord,
  type ClientRunWorkspace,
  type RunEventRecord,
  type RunRecord,
  type RunWorkspaceRecord,
} from '../db/index.js';
import {
  resolveRunSupplements,
  type UploadedAttachmentMeta,
  type UploadedImageMeta,
} from '../uploads/supplements.js';

export const DEFAULT_MAX_SSE_QUEUE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_SSE_STALL_MS = 15_000;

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

export function broadcastToRun(runId: string, eventName: string, payload: unknown): void {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  const bytes = Buffer.byteLength(data, 'utf8');
  const set = subscribers.get(runId);
  if (set) {
    for (const entry of Array.from(set)) {
      entry.send(eventName, data, bytes);
    }
    if (set.size === 0) {
      subscribers.delete(runId);
    }
  }
  if (eventName === 'run_status') {
    for (const entry of Array.from(globalSubscribers)) {
      entry.send(eventName, data, bytes);
    }
  }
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
      }
    },
    opts
  );
  set.add(entry);
  return () => {
    entry.cleanup();
  };
}

export function subscribeGlobalStream(res: Response, opts?: SseClientOptions): () => void {
  const entry = createSseClientEntry(
    res,
    (target) => {
      globalSubscribers.delete(target);
    },
    opts
  );
  globalSubscribers.add(entry);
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
};

/**
 * Strip internal repository fingerprint metadata (`repo_common_dir`) before exposing RunRecord
 * over HTTP REST or SSE so legacy pre-upgrade rows containing raw remote URLs can never leak.
 * Hydrates normalized per-run supplements (`user_images`, `user_attachments`) and sanitized `workspaces`.
 */
export function sanitizeRunForClient(run: RunRecord): ClientRunRecord {
  const {
    repo_common_dir: _omit,
    user_images: _rawImgs,
    user_attachments: _rawAtts,
    ...safe
  } = run;
  const supplements = resolveRunSupplements(run);
  const rows = listRunWorkspaces(run.id);
  const clientRun: ClientRunRecord = {
    ...safe,
    user_images: supplements.userImages,
    user_attachments: supplements.userAttachments,
    runtime_revision: Number(run.runtime_revision) || 0,
    context_revision: Number(run.context_revision) || 0,
    verdict_revision: Number(run.verdict_revision) || 0,
  };
  if (rows.length > 0) {
    clientRun.workspaces = rows.map(sanitizeRunWorkspaceForClient);
  }
  return clientRun;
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
