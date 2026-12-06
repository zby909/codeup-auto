import { getRunById, type RunRecord } from '../db/index.js';
import type { RunningHandle } from './types.js';

export const activeHandles = new Map<string, RunningHandle>();
export const pendingDirectRepos = new Map<string, string>();
export const steeringRuns = new Set<string>();
export const steeredAbortHandles = new WeakSet<RunningHandle>();

export interface PendingRunGuard {
  handle: RunningHandle;
  isAborted: () => boolean;
  finish: (result?: { exitCode: number; summary: string; error?: string }) => void;
}

export function createPendingHandle(runId: string): PendingRunGuard {
  let aborted = false;
  let settled = false;
  let resolveDone!: (r: { exitCode: number; summary: string; error?: string }) => void;
  const done = new Promise<{ exitCode: number; summary: string; error?: string }>((r) => {
    resolveDone = r;
  });
  const handle: RunningHandle = {
    abort: () => {
      aborted = true;
      if (!settled) {
        settled = true;
        resolveDone({ exitCode: 130, summary: '', error: '已手动中止执行' });
      }
    },
    done,
  };
  activeHandles.set(runId, handle);
  return {
    handle,
    isAborted: () => aborted,
    finish: (result) => {
      if (!settled) {
        settled = true;
        resolveDone(result || { exitCode: 0, summary: '' });
      }
      if (activeHandles.get(runId) === handle) {
        activeHandles.delete(runId);
      }
    },
  };
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function hasActiveRunForRepo(repoId: string): boolean {
  if (pendingDirectRepos.has(repoId)) return true;
  for (const activeId of activeHandles.keys()) {
    const r = getRunById(activeId);
    if (r && r.repo_id === repoId) {
      return true;
    }
  }
  return false;
}

export function hasActiveDirectRunOnRepo(
  repoId: string,
  excludeRunId?: string
): RunRecord | undefined {
  const pendingSerial = pendingDirectRepos.get(repoId);
  if (pendingSerial) {
    return {
      id: '__pending__',
      repo_id: repoId,
      workspace_mode: 'direct',
      workitem_serial: pendingSerial,
    } as RunRecord;
  }
  for (const activeId of activeHandles.keys()) {
    if (excludeRunId && activeId === excludeRunId) continue;
    const r = getRunById(activeId);
    if (r && r.repo_id === repoId && r.workspace_mode === 'direct') {
      return r;
    }
  }
  return undefined;
}

export function isRunActive(runId: string): boolean {
  return activeHandles.has(runId);
}

export function getActiveRunIds(): string[] {
  return Array.from(activeHandles.keys());
}
