import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare, RUN_ASSETS_DIR } from '../config.js';
import { getRepoById, getRunById, listRunWorkspaces, type RunRecord } from '../db/index.js';
import type { LiveRunRuntimeSnapshot, RunAbortReason, RunningHandle } from './types.js';

export const SERVER_INSTANCE_ID = crypto.randomUUID();

export const SCRATCH_REPO_ID = '__testcase_scratch__';

export interface WorkspaceWriteLockEntry {
  ownerLabel: string;
  runId?: string;
}

export interface PendingRepoMergeEntry {
  repoId: string;
  physKey: string;
  commonKey: string;
}

export interface RepoSharedMetaOpEntry {
  label: string;
  physKey: string;
  commonKey: string;
}

export const activeHandles = new Map<string, RunningHandle>();
export const pendingDirectRepos = new Map<string, string>();
export const pendingRunStarts = new Set<string>();
export const activeRepoMerges = new Set<string>();
export const activeRepoCommonMerges = new Set<string>();
export const pendingRepoMergeStarts = new Map<string, PendingRepoMergeEntry>();
export const activeRepoSharedMetaOps = new Map<string, RepoSharedMetaOpEntry>();
export const activeWorkspaceWriteLocks = new Map<string, WorkspaceWriteLockEntry>();
export const runControlLocks = new Set<string>();
export const steeringRuns = new Set<string>();
export const steeredAbortHandles = new WeakSet<RunningHandle>();

interface RunSessionSecretPoolEntry {
  runner: string;
  sessionId?: string;
  secrets: Set<string>;
}

const MAX_RUN_SESSION_SECRET_POOLS = 200;
const runSessionSecretPools = new Map<string, RunSessionSecretPoolEntry>();

export function getRunSessionSecretPool(
  runId: string,
  runner: string,
  sessionId?: string
): Set<string> | null {
  const entry = runSessionSecretPools.get(runId);
  if (!entry || entry.runner !== runner) return null;
  if (sessionId && entry.sessionId && entry.sessionId !== sessionId) return null;
  // Refresh LRU recency
  runSessionSecretPools.delete(runId);
  runSessionSecretPools.set(runId, entry);
  return entry.secrets;
}

export function recordRunSessionSecrets(
  runId: string,
  runner: string,
  secrets: string[],
  opts?: { sessionId?: string; reset?: boolean }
): Set<string> {
  const clean = secrets.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  let entry = runSessionSecretPools.get(runId);
  if (
    opts?.reset ||
    !entry ||
    entry.runner !== runner ||
    (opts?.sessionId && entry.sessionId && entry.sessionId !== opts.sessionId)
  ) {
    entry = {
      runner,
      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      secrets: new Set<string>(),
    };
  }
  if (opts?.sessionId) {
    entry.sessionId = opts.sessionId;
  }
  for (const s of clean) {
    entry.secrets.add(s);
  }
  // Re-insert for LRU order and evict ONLY oldest INACTIVE pools beyond cap (R2-P1-03: never evict
  // an active/steering/locked run such as a Coder session mid cross-review!).
  runSessionSecretPools.delete(runId);
  runSessionSecretPools.set(runId, entry);
  if (runSessionSecretPools.size > MAX_RUN_SESSION_SECRET_POOLS) {
    for (const candidateKey of Array.from(runSessionSecretPools.keys())) {
      if (runSessionSecretPools.size <= MAX_RUN_SESSION_SECRET_POOLS) break;
      if (
        candidateKey === runId ||
        activeHandles.has(candidateKey) ||
        steeringRuns.has(candidateKey) ||
        runControlLocks.has(candidateKey)
      ) {
        continue;
      }
      runSessionSecretPools.delete(candidateKey);
    }
  }
  return entry.secrets;
}

export function bindRunSessionSecretPoolSessionId(
  runId: string,
  runner: string,
  sessionId: string
): void {
  const sid = sessionId.trim();
  if (!sid) return;
  const entry = runSessionSecretPools.get(runId);
  if (entry && entry.runner === runner && !entry.sessionId) {
    entry.sessionId = sid;
  }
}

export function clearRunSessionSecretPool(runId: string): void {
  runSessionSecretPools.delete(runId);
}

let serverShuttingDown = false;
let pendingMergeSeq = 0;
let sharedMetaOpSeq = 0;

export function markServerShuttingDown(): void {
  serverShuttingDown = true;
}

export function isServerShuttingDown(): boolean {
  return serverShuttingDown;
}

export function acquirePendingRepoMerge(repoId: string, localPath: string): () => void {
  const token = `pm-${++pendingMergeSeq}`;
  const physKey = localPath ? normalizePhysicalRepoKey(localPath) : '';
  const commonKey = localPath ? resolveGitCommonDirSync(localPath) : '';
  pendingRepoMergeStarts.set(token, { repoId, physKey, commonKey });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pendingRepoMergeStarts.delete(token);
  };
}

/**
 * Resolves a local path to its canonical physical Git repository / worktree root so
 * aliases, symlinks, casing differences, and subdirectories of the same repo all map
 * to the exact same physical lock key.
 */
export function normalizePhysicalRepoKey(localPath: string): string {
  if (!localPath) return '';
  let resolved = normalizePathForCompare(localPath);
  const assetsCmp = normalizePathForCompare(RUN_ASSETS_DIR);
  const relToAssets = path.relative(assetsCmp, resolved);
  const insideRunAssets =
    relToAssets === '' || (!relToAssets.startsWith('..') && !path.isAbsolute(relToAssets));
  if (!insideRunAssets) {
    let cur = resolved;
    for (let i = 0; i < 64; i++) {
      try {
        if (fs.existsSync(path.join(cur, '.git'))) {
          resolved = cur;
          break;
        }
      } catch {
        break;
      }
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function acquireRepoSharedMetaOp(localPath: string, label: string): () => void {
  const token = `smo-${++sharedMetaOpSeq}`;
  const physKey = localPath ? normalizePhysicalRepoKey(localPath) : '';
  const commonKey = localPath ? resolveGitCommonDirSync(localPath) : '';
  activeRepoSharedMetaOps.set(token, { label, physKey, commonKey });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeRepoSharedMetaOps.delete(token);
  };
}

export function getActiveRepoSharedMetaOpOwner(
  localPath: string,
  knownCommonDir?: string
): string | null {
  const physKey = localPath ? normalizePhysicalRepoKey(localPath) : '';
  const commonKey = knownCommonDir || (localPath ? resolveGitCommonDirSync(localPath) : '');
  for (const entry of activeRepoSharedMetaOps.values()) {
    if (physKey && entry.physKey && entry.physKey === physKey) return entry.label;
    if (commonKey && entry.commonKey && entry.commonKey === commonKey) return entry.label;
  }
  return null;
}

export function isRepoCommonMergeActive(localPath: string, knownCommonDir?: string): boolean {
  const key = localPath ? normalizePhysicalRepoKey(localPath) : '';
  const commonKey = knownCommonDir || (localPath ? resolveGitCommonDirSync(localPath) : '');
  if (key && activeRepoMerges.has(key)) return true;
  if (commonKey && activeRepoCommonMerges.has(commonKey)) return true;
  for (const entry of pendingRepoMergeStarts.values()) {
    if (key && entry.physKey && entry.physKey === key) return true;
    if (commonKey && entry.commonKey && entry.commonKey === commonKey) return true;
  }
  return false;
}

export function isRepoMergeActive(localPath: string, excludeRunId?: string): boolean {
  const key = normalizePhysicalRepoKey(localPath);
  if (!key) return false;
  if (isRepoCommonMergeActive(localPath)) return true;
  const entry = activeWorkspaceWriteLocks.get(key);
  if (!entry) return false;
  if (excludeRunId && entry.runId === excludeRunId) return false;
  return true;
}

export function getWorkspaceWriteLockOwner(localPath: string, excludeRunId?: string): string | null {
  const key = normalizePhysicalRepoKey(localPath);
  if (!key) return null;
  if (isRepoCommonMergeActive(localPath)) return '本地分支合并';
  const entry = activeWorkspaceWriteLocks.get(key);
  if (!entry) return null;
  if (excludeRunId && entry.runId === excludeRunId) return null;
  return entry.ownerLabel;
}

export function acquireWorkspaceWriteLock(
  localPath: string,
  ownerLabel: string,
  runId?: string
): () => void {
  const key = normalizePhysicalRepoKey(localPath);
  if (!key) return () => {};
  const existing = activeWorkspaceWriteLocks.get(key);
  if (existing) {
    const err = new Error(
      `该工作目录当前正在执行「${existing.ownerLabel}」，请等待完成后再执行「${ownerLabel}」`
    ) as Error & {
      status?: number;
    };
    err.status = 409;
    throw err;
  }
  const entry: WorkspaceWriteLockEntry = { ownerLabel, runId };
  activeWorkspaceWriteLocks.set(key, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeWorkspaceWriteLocks.get(key) === entry) {
      activeWorkspaceWriteLocks.delete(key);
    }
  };
}

export function acquireWorkspaceWriteLocks(
  localPaths: string[],
  ownerLabel: string,
  runId?: string
): () => void {
  const normalizedPairs = new Map<string, string>();
  for (const p of localPaths) {
    if (!p) continue;
    const key = normalizePhysicalRepoKey(p);
    if (key && !normalizedPairs.has(key)) {
      normalizedPairs.set(key, p);
    }
  }
  const sortedKeys = Array.from(normalizedPairs.keys()).sort();
  const releasers: Array<() => void> = [];
  try {
    for (const key of sortedKeys) {
      const p = normalizedPairs.get(key)!;
      releasers.push(acquireWorkspaceWriteLock(p, ownerLabel, runId));
    }
  } catch (err) {
    for (let i = releasers.length - 1; i >= 0; i--) {
      releasers[i]();
    }
    throw err;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (let i = releasers.length - 1; i >= 0; i--) {
      releasers[i]();
    }
  };
}

export function acquireRunControlLock(runId: string, actionLabel: string): () => void {
  if (runControlLocks.has(runId)) {
    const err = new Error(`该运行任务正在执行另一项控制操作，请稍后再试（${actionLabel}）`) as Error & {
      status?: number;
    };
    err.status = 409;
    throw err;
  }
  runControlLocks.add(runId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    runControlLocks.delete(runId);
  };
}

export interface PendingRunGuard {
  handle: RunningHandle;
  signal: AbortSignal;
  isAborted: () => boolean;
  getAbortReason: () => RunAbortReason | null;
  finish: (result?: { exitCode: number; summary: string; error?: string }) => void;
}

export function createPendingHandle(runId: string): PendingRunGuard {
  let aborted = false;
  let abortReason: RunAbortReason | null = null;
  let settled = false;
  const controller = new AbortController();
  let resolveDone!: (r: { exitCode: number; summary: string; error?: string }) => void;
  const done = new Promise<{ exitCode: number; summary: string; error?: string }>((r) => {
    resolveDone = r;
  });
  const handle: RunningHandle = {
    abort: (reason: RunAbortReason = 'manual') => {
      aborted = true;
      // Preserve the first explicit abort reason monotonically so steer timeouts / shutdowns
      // can NEVER later be misclassified as a manual user cancellation.
      if (abortReason === null) {
        abortReason = reason;
      }
      if (!controller.signal.aborted) {
        controller.abort();
      }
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
    signal: controller.signal,
    isAborted: () => aborted,
    getAbortReason: () => abortReason,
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

export function resolveGitCommonDirSync(localPath: string): string {
  const root = normalizePhysicalRepoKey(localPath);
  if (!root) return '';
  try {
    const dotGit = path.join(root, '.git');
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return normalizePathForCompare(dotGit);
    if (st.isFile()) {
      const line = fs.readFileSync(dotGit, 'utf8').trim();
      const m = line.match(/^gitdir:\s*(.+)$/i);
      if (!m || !m[1]) return '';
      const gitDir = path.isAbsolute(m[1].trim())
        ? m[1].trim()
        : path.resolve(root, m[1].trim());
      const commonFile = path.join(gitDir, 'commondir');
      if (fs.existsSync(commonFile)) {
        const rel = fs.readFileSync(commonFile, 'utf8').trim();
        if (rel) {
          return normalizePathForCompare(path.isAbsolute(rel) ? rel : path.resolve(gitDir, rel));
        }
      }
      return normalizePathForCompare(gitDir);
    }
  } catch {
    // ignore
  }
  return '';
}

function getActiveRunWorkspaceCandidates(r: RunRecord): Array<{
  repoId: string;
  workspaceMode: 'worktree' | 'direct';
  access: 'write' | 'readonly';
  effectivePath: string;
}> {
  const rows = listRunWorkspaces(r.id);
  if (rows.length > 0) {
    return rows.map((w) => ({
      repoId: w.repo_id,
      workspaceMode: w.workspace_mode,
      access: w.access,
      // P0-02: NEVER fall back to source_path/main repo when workspace_mode is 'worktree'
      effectivePath:
        w.workspace_mode === 'worktree'
          ? (w.worktree_path || '').trim()
          : (w.worktree_path || w.source_path || getRepoById(w.repo_id)?.local_path || '').trim(),
    }));
  }
  const fallbackPath =
    r.worktree_path || (r.workspace_mode === 'direct' ? getRepoById(r.repo_id)?.local_path || '' : '');
  return [
    {
      repoId: r.repo_id,
      workspaceMode: r.workspace_mode === 'direct' ? 'direct' : 'worktree',
      access: 'write',
      effectivePath: fallbackPath,
    },
  ];
}

export function hasActiveRunForRepo(repoId: string): boolean {
  const repo = getRepoById(repoId);
  const physKey = repo?.local_path ? normalizePhysicalRepoKey(repo.local_path) : '';
  const commonKey = repo?.local_path ? resolveGitCommonDirSync(repo.local_path) : '';
  if (pendingDirectRepos.has(repoId) || (physKey && pendingDirectRepos.has(physKey))) {
    return true;
  }
  if (physKey && activeRepoMerges.has(physKey)) return true;
  if (commonKey && activeRepoCommonMerges.has(commonKey)) return true;
  for (const entry of pendingRepoMergeStarts.values()) {
    if (entry.repoId === repoId) return true;
    if (physKey && entry.physKey && entry.physKey === physKey) return true;
    if (commonKey && entry.commonKey && entry.commonKey === commonKey) return true;
  }
  for (const activeId of activeHandles.keys()) {
    const r = getRunById(activeId);
    if (!r) continue;
    for (const ws of getActiveRunWorkspaceCandidates(r)) {
      if (ws.repoId === repoId) return true;
      if (physKey) {
        const otherRepo = ws.repoId ? getRepoById(ws.repoId) : undefined;
        const otherPath = otherRepo?.local_path || ws.effectivePath;
        const otherKey = otherPath ? normalizePhysicalRepoKey(otherPath) : '';
        if (otherKey && otherKey === physKey) return true;
      }
    }
  }
  return false;
}

export function hasActiveDirectRunOnPath(
  localPath: string,
  excludeRunId?: string
): RunRecord | undefined {
  const physKey = normalizePhysicalRepoKey(localPath);
  if (!physKey) return undefined;
  const pendingSerial = pendingDirectRepos.get(physKey);
  if (pendingSerial) {
    return {
      id: '__pending__',
      repo_id: '',
      workspace_mode: 'direct',
      workitem_serial: pendingSerial,
    } as RunRecord;
  }
  for (const activeId of activeHandles.keys()) {
    if (excludeRunId && activeId === excludeRunId) continue;
    const r = getRunById(activeId);
    if (!r) continue;
    for (const ws of getActiveRunWorkspaceCandidates(r)) {
      if (ws.workspaceMode !== 'direct' || ws.access === 'readonly') continue;
      if (ws.effectivePath && normalizePhysicalRepoKey(ws.effectivePath) === physKey) {
        return r;
      }
    }
  }
  return undefined;
}

export function hasActiveDirectRunOnRepo(
  repoId: string,
  excludeRunId?: string
): RunRecord | undefined {
  if (!repoId || repoId === SCRATCH_REPO_ID) return undefined;
  const repo = getRepoById(repoId);
  const physKey = repo?.local_path ? normalizePhysicalRepoKey(repo.local_path) : '';
  const pendingSerial = pendingDirectRepos.get(repoId) || (physKey ? pendingDirectRepos.get(physKey) : undefined);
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
    if (!r) continue;
    for (const ws of getActiveRunWorkspaceCandidates(r)) {
      if (ws.workspaceMode !== 'direct' || ws.access === 'readonly') continue;
      if (ws.repoId === repoId) return r;
      if (physKey && ws.effectivePath && normalizePhysicalRepoKey(ws.effectivePath) === physKey) {
        return r;
      }
    }
  }
  return undefined;
}

export function hasActiveDirectRunInCommonRepo(
  localPath: string,
  knownCommonDir?: string,
  excludeRunId?: string
): RunRecord | undefined {
  const directOnPath = hasActiveDirectRunOnPath(localPath, excludeRunId);
  if (directOnPath) return directOnPath;
  const commonKey = knownCommonDir || (localPath ? resolveGitCommonDirSync(localPath) : '');
  if (!commonKey) return undefined;
  for (const [k, serial] of pendingDirectRepos.entries()) {
    const repo = getRepoById(k);
    const candidatePath = repo?.local_path || k;
    if (candidatePath && resolveGitCommonDirSync(candidatePath) === commonKey) {
      return {
        id: '__pending__',
        repo_id: repo?.id || '',
        workspace_mode: 'direct',
        workitem_serial: serial,
      } as RunRecord;
    }
  }
  for (const activeId of activeHandles.keys()) {
    if (excludeRunId && activeId === excludeRunId) continue;
    const r = getRunById(activeId);
    if (!r) continue;
    for (const ws of getActiveRunWorkspaceCandidates(r)) {
      if (ws.workspaceMode !== 'direct' || ws.access === 'readonly') continue;
      if (ws.effectivePath && resolveGitCommonDirSync(ws.effectivePath) === commonKey) {
        return r;
      }
    }
  }
  return undefined;
}

export function hasActiveRunOnPath(
  localPath: string,
  excludeRunId?: string
): RunRecord | undefined {
  const physKey = normalizePhysicalRepoKey(localPath);
  if (!physKey) return undefined;
  const pendingSerial = pendingDirectRepos.get(physKey);
  if (pendingSerial) {
    return {
      id: '__pending__',
      repo_id: '',
      workspace_mode: 'direct',
      workitem_serial: pendingSerial,
    } as RunRecord;
  }
  for (const activeId of activeHandles.keys()) {
    if (excludeRunId && activeId === excludeRunId) continue;
    const r = getRunById(activeId);
    if (!r) continue;
    for (const ws of getActiveRunWorkspaceCandidates(r)) {
      if (ws.access === 'readonly') continue;
      if (ws.effectivePath && normalizePhysicalRepoKey(ws.effectivePath) === physKey) {
        return r;
      }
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

export function getPendingRunStartCount(): number {
  return pendingRunStarts.size;
}

const activeExternalWrites = new Set<symbol>();

export function beginExternalWrite(): () => void {
  const token = Symbol('external-write');
  activeExternalWrites.add(token);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeExternalWrites.delete(token);
  };
}

export function getActiveExternalWriteCount(): number {
  return activeExternalWrites.size;
}

export function getActiveWriteOperationCount(): number {
  const keys = new Set<string>(activeWorkspaceWriteLocks.keys());
  for (const k of activeRepoMerges) keys.add(k);
  for (const entry of pendingRepoMergeStarts.values()) {
    keys.add(entry.physKey || `repo:${entry.repoId}`);
  }
  return keys.size + activeExternalWrites.size;
}

interface ActiveRunProgressState {
  attemptId: string;
  attemptSeq: number;
  sessionToken: string;
  activeChildToken: string | null;
  startedMonoMs: number;
  lastProgressMonoMs: number;
  lastIoMonoMs: number;
  progressSeq: number;
  lastEventTitle: string;
}

const activeRunProgress = new Map<string, ActiveRunProgressState>();
let runProgressAttemptSeq = 0;
let runChildTokenSeq = 0;

function makeAttemptIdentity(): { attemptId: string; attemptSeq: number } {
  const attemptSeq = ++runProgressAttemptSeq;
  return {
    attemptId: `${SERVER_INSTANCE_ID.slice(0, 8)}-${attemptSeq}`,
    attemptSeq,
  };
}

/**
 * Registers a fresh outer runtime-progress session for `runId` (covering prep, worktree setup,
 * CLI execution, and cross-review stage handoffs continuously until the outer lifecycle ends).
 */
export function beginRunRuntimeSession(
  runId: string,
  initialTitle = ''
): { sessionToken: string; attemptId: string; attemptSeq: number } {
  const { attemptId, attemptSeq } = makeAttemptIdentity();
  const sessionToken = `sess-${attemptSeq}-${crypto.randomBytes(4).toString('hex')}`;
  const now = performance.now();
  activeRunProgress.set(runId, {
    attemptId,
    attemptSeq,
    sessionToken,
    activeChildToken: null,
    startedMonoMs: now,
    lastProgressMonoMs: now,
    lastIoMonoMs: now,
    progressSeq: 1,
    lastEventTitle: initialTitle.trim().slice(0, 140),
  });
  return { sessionToken, attemptId, attemptSeq };
}

export function markRunSessionProgress(
  runId: string,
  sessionToken: string,
  opts?: { title?: string }
): void {
  const cur = activeRunProgress.get(runId);
  if (!cur || cur.sessionToken !== sessionToken) return;
  const now = performance.now();
  cur.lastProgressMonoMs = now;
  cur.lastIoMonoMs = now;
  cur.progressSeq += 1;
  if (typeof opts?.title === 'string' && opts.title.trim()) {
    cur.lastEventTitle = opts.title.trim().slice(0, 140);
  }
}

export function endRunRuntimeSession(runId: string, sessionToken: string): void {
  const cur = activeRunProgress.get(runId);
  if (cur && cur.sessionToken === sessionToken) {
    activeRunProgress.delete(runId);
  }
}

/**
 * Attaches a spawned CLI child process to the run's active runtime session (or creates a
 * standalone session if invoked directly outside manager/cross-review).
 * Each child receives a unique `childToken` so late callbacks from a prior/aborted child can
 * NEVER mutate business state or reset a newer child's progress!
 */
export function attachRunChildAttempt(
  runId: string,
  initialTitle = ''
): {
  childToken: string;
  standaloneSessionToken: string | null;
  attemptId: string;
  attemptSeq: number;
} {
  const childToken = `child-${++runChildTokenSeq}-${crypto.randomBytes(4).toString('hex')}`;
  const existing = activeRunProgress.get(runId);
  const now = performance.now();
  if (existing) {
    existing.activeChildToken = childToken;
    existing.lastProgressMonoMs = now;
    existing.lastIoMonoMs = now;
    existing.progressSeq += 1;
    if (initialTitle.trim()) {
      existing.lastEventTitle = initialTitle.trim().slice(0, 140);
    }
    return {
      childToken,
      standaloneSessionToken: null,
      attemptId: existing.attemptId,
      attemptSeq: existing.attemptSeq,
    };
  }
  const { sessionToken, attemptId, attemptSeq } = beginRunRuntimeSession(runId, initialTitle);
  const created = activeRunProgress.get(runId);
  if (created) {
    created.activeChildToken = childToken;
  }
  return {
    childToken,
    standaloneSessionToken: sessionToken,
    attemptId,
    attemptSeq,
  };
}

export function isCurrentRunChildAttempt(runId: string, childToken: string): boolean {
  const cur = activeRunProgress.get(runId);
  return Boolean(cur && cur.activeChildToken === childToken);
}

export function markRunChildProgress(
  runId: string,
  childToken: string,
  opts?: { title?: string }
): void {
  const cur = activeRunProgress.get(runId);
  if (!cur || cur.activeChildToken !== childToken) return;
  const now = performance.now();
  cur.lastProgressMonoMs = now;
  cur.lastIoMonoMs = now;
  cur.progressSeq += 1;
  if (typeof opts?.title === 'string' && opts.title.trim()) {
    cur.lastEventTitle = opts.title.trim().slice(0, 140);
  }
}

export function markRunChildIo(runId: string, childToken: string): void {
  const cur = activeRunProgress.get(runId);
  if (!cur || cur.activeChildToken !== childToken) return;
  cur.lastIoMonoMs = performance.now();
}

export function detachRunChildAttempt(
  runId: string,
  childToken: string,
  standaloneSessionToken: string | null
): void {
  const cur = activeRunProgress.get(runId);
  if (!cur) return;
  if (cur.activeChildToken === childToken) {
    cur.activeChildToken = null;
  }
  if (standaloneSessionToken && cur.sessionToken === standaloneSessionToken) {
    activeRunProgress.delete(runId);
  }
}

export function getRunLiveRuntimeSnapshot(
  runId: string,
  nowMonoMs: number = performance.now()
): LiveRunRuntimeSnapshot | undefined {
  const cur = activeRunProgress.get(runId);
  if (!cur) return undefined;
  return {
    serverInstanceId: SERVER_INSTANCE_ID,
    attemptId: cur.attemptId,
    attemptSeq: cur.attemptSeq,
    progressSeq: cur.progressSeq,
    silentForMs: Math.max(0, Math.round(nowMonoMs - cur.lastProgressMonoMs)),
    ...(cur.lastEventTitle ? { lastEventTitle: cur.lastEventTitle } : {}),
  };
}

/** Test-only helper to backdate an active run's monotonic progress timestamp deterministically. */
export function shiftRunProgressClockForTest(runId: string, deltaMs: number): void {
  const cur = activeRunProgress.get(runId);
  if (!cur) return;
  cur.lastProgressMonoMs -= deltaMs;
}

/** Test-only helper to inspect last raw I/O monotonic timestamp. */
export function getRunProgressDebugStateForTest(
  runId: string
): { lastProgressMonoMs: number; lastIoMonoMs: number; progressSeq: number; activeChildToken: string | null } | undefined {
  const cur = activeRunProgress.get(runId);
  if (!cur) return undefined;
  return {
    lastProgressMonoMs: cur.lastProgressMonoMs,
    lastIoMonoMs: cur.lastIoMonoMs,
    progressSeq: cur.progressSeq,
    activeChildToken: cur.activeChildToken,
  };
}
