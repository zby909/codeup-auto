import {
  clearRunFollowupQueue,
  enqueueRunFollowupItem,
  finishRunFollowupDispatch,
  listRunFollowupQueue,
  popNextRunFollowupItem,
  prependRunFollowupItem,
  removeRunFollowupItem,
  reserveRunFollowupItem,
  type PersistedQueuedFollowupItem,
} from '../db/index.js';
import { broadcastToRun } from './stream-hub.js';
import type { PermissionMode, RunMode, RunnerType } from './types.js';

export interface QueuedFollowupItem {
  id: string;
  message: string;
  mode?: RunMode;
  runner?: RunnerType;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  userImageFiles?: string[];
  userAttachmentFiles?: string[];
  createdAt: number;
}

function toQueuedItem(item: PersistedQueuedFollowupItem): QueuedFollowupItem {
  return { ...item };
}

export function getRunQueue(runId: string): QueuedFollowupItem[] {
  return listRunFollowupQueue(runId).map(toQueuedItem);
}

export function hasQueuedFollowups(runId: string): boolean {
  return listRunFollowupQueue(runId).length > 0;
}

export function peekQueuedFollowup(runId: string): QueuedFollowupItem | null {
  const list = listRunFollowupQueue(runId);
  return list.length > 0 ? toQueuedItem(list[0]) : null;
}

export function getQueuedFollowupById(runId: string, itemId: string): QueuedFollowupItem | null {
  const list = listRunFollowupQueue(runId);
  const found = list.find((item) => item.id === itemId);
  return found ? toQueuedItem(found) : null;
}

export function broadcastRunQueue(runId: string, precomputed?: QueuedFollowupItem[]): void {
  const queue = precomputed ?? getRunQueue(runId);
  broadcastToRun(runId, 'queue_update', { runId, queue });
}

export function reserveQueuedFollowup(runId: string, itemId: string) {
  if (!reserveRunFollowupItem(runId, itemId)) {
    throw Object.assign(new Error('该排队追问已开始执行或已移出队列'), { status: 409 });
  }
  broadcastRunQueue(runId);

  let settled = false;
  return (outcome: 'delivered' | 'retry') => {
    if (settled) return;
    finishRunFollowupDispatch(runId, itemId, outcome);
    settled = true;
    broadcastRunQueue(runId);
  };
}

export function enqueueQueuedFollowup(
  runId: string,
  item: QueuedFollowupItem
): QueuedFollowupItem[] {
  const queue = enqueueRunFollowupItem(runId, item).map(toQueuedItem);
  broadcastRunQueue(runId, queue);
  return queue;
}

export function prependQueuedFollowup(
  runId: string,
  item: QueuedFollowupItem
): QueuedFollowupItem[] {
  const queue = prependRunFollowupItem(runId, item).map(toQueuedItem);
  broadcastRunQueue(runId, queue);
  return queue;
}

export function popQueuedFollowup(runId: string): QueuedFollowupItem | null {
  const next = popNextRunFollowupItem(runId);
  if (!next) return null;
  broadcastRunQueue(runId);
  return toQueuedItem(next);
}

export function clearRunQueue(runId: string): QueuedFollowupItem[] {
  clearRunFollowupQueue(runId);
  broadcastRunQueue(runId, []);
  return [];
}

export function removeQueuedFollowup(
  runId: string,
  itemId: string
): { removed: QueuedFollowupItem | null; queue: QueuedFollowupItem[] } {
  const res = removeRunFollowupItem(runId, itemId);
  const queue = res.queue.map(toQueuedItem);
  if (res.removed) {
    broadcastRunQueue(runId, queue);
  }
  return {
    removed: res.removed ? toQueuedItem(res.removed) : null,
    queue,
  };
}
