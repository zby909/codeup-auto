import type { Response } from 'express';
import {
  appendRunEvent,
  getRunById,
  updateRunRecord,
  type RunEventRecord,
  type RunRecord,
} from '../db/index.js';

const subscribers = new Map<string, Set<Response>>();
const globalSubscribers = new Set<Response>();

export function broadcastToRun(runId: string, eventName: string, payload: unknown): void {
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
  patch: Partial<RunRecord>,
  opts?: { preserveUpdatedAt?: boolean }
): RunRecord | undefined {
  const updated = updateRunRecord(runId, patch, opts);
  if (updated) {
    broadcastToRun(runId, 'run_status', updated);
  }
  return updated;
}
