import type { LiveRunRuntimeSnapshot, RunEventRecord, RunRecord } from '../types';
import type { RunNotificationPayload } from './runNotification';

/** Default silence threshold (10 minutes) before showing a non-destructive stall warning. */
export const RUN_STALL_WARN_MS = 10 * 60 * 1000;
/** Max age of the last successful server sync in foreground tabs before assuming local server connectivity is degraded. */
export const RUN_SYNC_STALE_MS = 50_000;
/** Max age of the last successful server sync in hidden background tabs (must exceed 60s poll + timeout + timer throttling). */
export const RUN_SYNC_STALE_BACKGROUND_MS = 140_000;
/** Before alerting for a newly crossed stall threshold, re-confirm with server if anchor is older than this. */
export const RUN_STALL_CONFIRM_MAX_ANCHOR_AGE_MS = 6_000;

export interface RunRuntimeClockAnchor {
  serverInstanceId: string;
  attemptId: string;
  attemptSeq: number;
  progressSeq: number;
  baseSilentForMs: number;
  observedPerfMs: number;
  lastEventTitle?: string;
}

export interface StalledRunInfo {
  silentMs: number;
  attemptId: string;
  progressSeq: number;
  lastEventTitle?: string;
}

export interface ServerInstanceTracker {
  currentInstanceId: string;
  epoch: number;
  retiredInstanceIds: Set<string>;
}

export function createServerInstanceTracker(): ServerInstanceTracker {
  return {
    currentInstanceId: '',
    epoch: 0,
    retiredInstanceIds: new Set<string>(),
  };
}

/**
 * Evaluates an incoming `serverInstanceId` from SSE (`hello`) or HTTP (`listRuns` / `getRun`).
 * - `requestEpoch`: capture `tracker.epoch` BEFORE dispatching an HTTP request and pass it here
 *   when the response returns. If the server restarted to a newer instance while the request was
 *   in flight (or the response comes from a retired instance), returns `'stale'` so the caller
 *   drops the obsolete snapshot without rolling back `currentInstanceId`, anchors, or sync clocks!
 * - `isLiveStreamHello`: true for global SSE `hello` frames from the live connection.
 */
export function evaluateIncomingServerInstance(
  tracker: ServerInstanceTracker,
  incomingId: string | undefined,
  opts?: { requestEpoch?: number; isLiveStreamHello?: boolean }
): 'stale' | 'unchanged' | 'switched' {
  const clean = (incomingId || '').trim();
  if (
    opts?.requestEpoch !== undefined &&
    opts.requestEpoch !== tracker.epoch &&
    (!clean || clean !== tracker.currentInstanceId)
  ) {
    return 'stale';
  }
  if (!clean) return 'unchanged';
  if (clean === tracker.currentInstanceId) {
    return 'unchanged';
  }
  if (!opts?.isLiveStreamHello && tracker.retiredInstanceIds.has(clean)) {
    return 'stale';
  }
  if (tracker.currentInstanceId) {
    tracker.retiredInstanceIds.add(tracker.currentInstanceId);
  }
  tracker.retiredInstanceIds.delete(clean);
  tracker.currentInstanceId = clean;
  tracker.epoch += 1;
  return 'switched';
}

/**
 * Decides whether a deduplicated per-run SSE event represents real forward progress that should
 * clear local silence duration. Duplicate stderr/system diagnostic spam tagged with
 * `progressSuppressed: true` by the backend proves liveness of the pipe/SSE without dismissing
 * an active silence warning.
 *
 * NOTE: On `RunEventRecord`, serialized metadata lives in `ev.meta` (JSON string).
 */
export function shouldEventResetLocalSilence(
  ev: Pick<RunEventRecord, 'kind' | 'meta'>
): boolean {
  if (ev.kind === 'done') return false;
  if (ev.meta) {
    try {
      const parsed =
        typeof ev.meta === 'string'
          ? (JSON.parse(ev.meta) as Record<string, unknown>)
          : (ev.meta as Record<string, unknown>);
      if (parsed && parsed.progressSuppressed === true) {
        return false;
      }
    } catch {
      // ignore malformed meta JSON
    }
  }
  return true;
}

/** Default finite timeout for `refreshAllRuns` single-flight requests so an un-timed UI fetch can never starve watchdog calibration. */
export const DEFAULT_RUN_REFRESH_TIMEOUT_MS = 12_000;

export interface EpochSingleFlightEntry<T> {
  epoch: number;
  promise: Promise<T>;
  abort: () => void;
  deadlineMs: number;
}

export interface EpochSingleFlightCoordinator<T> {
  /**
   * Returns existing in-flight promise ONLY if it belongs to `epoch`; if a tighter `timeoutMs`
   * is requested while an existing same-epoch request is still running, tightens the existing
   * deadline so watchdog calibration is NEVER starved by a slower UI refresh.
   * Always enforces a finite deadline (defaults to `DEFAULT_RUN_REFRESH_TIMEOUT_MS`).
   */
  run: (
    epoch: number,
    start: (signal: AbortSignal) => Promise<T>,
    opts?: { timeoutMs?: number }
  ) => Promise<T>;
  /** Aborts any in-flight request belonging to an epoch strictly older than `nextEpoch`. */
  invalidateBefore: (nextEpoch: number) => void;
  /** Returns current in-flight entry (for diagnostics/tests). */
  getCurrent: () => EpochSingleFlightEntry<T> | null;
}

/**
 * Epoch-isolated, deadline-enforced single-flight coordinator:
 * - Prevents a post-restart refresh for instance B from piggybacking on an in-flight pre-restart request to instance A.
 * - Guarantees every in-flight request has a finite deadline and lets tighter callers (e.g. watchdog 8s calibration)
 *   clamp an older slower request's deadline instead of waiting indefinitely.
 */
export function createEpochSingleFlight<T>(
  defaultTimeoutMs = DEFAULT_RUN_REFRESH_TIMEOUT_MS
): EpochSingleFlightCoordinator<T> {
  let current:
    | (EpochSingleFlightEntry<T> & {
        timer: ReturnType<typeof setTimeout> | null;
        armDeadline: (nextDeadlineMs: number) => void;
        clearTimer: () => void;
      })
    | null = null;

  const invalidateBefore = (nextEpoch: number) => {
    if (current && current.epoch < nextEpoch) {
      const stale = current;
      current = null;
      stale.clearTimer();
      try {
        stale.abort();
      } catch {
        // ignore abort error
      }
    }
  };

  const run = (
    epoch: number,
    start: (signal: AbortSignal) => Promise<T>,
    opts?: { timeoutMs?: number }
  ): Promise<T> => {
    const requestedTimeoutMs =
      opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : defaultTimeoutMs;
    const desiredDeadlineMs = Date.now() + requestedTimeoutMs;

    if (current) {
      if (current.epoch === epoch) {
        if (desiredDeadlineMs < current.deadlineMs) {
          current.armDeadline(desiredDeadlineMs);
        }
        return current.promise;
      }
      if (current.epoch < epoch) {
        invalidateBefore(epoch);
      }
    }
    const controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    const dummySignal = {
      aborted: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as AbortSignal;

    let entry!: NonNullable<typeof current>;
    const clearTimer = () => {
      if (entry?.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    };
    const abortFn = () => {
      clearTimer();
      try {
        controller?.abort();
      } catch {
        // ignore
      }
    };
    const armDeadline = (nextDeadlineMs: number) => {
      clearTimer();
      entry.deadlineMs = nextDeadlineMs;
      const delayMs = Math.max(1, nextDeadlineMs - Date.now());
      entry.timer = setTimeout(() => {
        abortFn();
      }, delayMs);
    };

    const promise = (async () => {
      try {
        return await start(controller ? controller.signal : dummySignal);
      } finally {
        clearTimer();
        if (current === entry) {
          current = null;
        }
      }
    })();

    entry = {
      epoch,
      promise,
      abort: abortFn,
      deadlineMs: desiredDeadlineMs,
      timer: null,
      armDeadline,
      clearTimer,
    };
    armDeadline(desiredDeadlineMs);
    current = entry;
    return promise;
  };

  return {
    run,
    invalidateBefore,
    getCurrent: () =>
      current
        ? {
            epoch: current.epoch,
            promise: current.promise,
            abort: current.abort,
            deadlineMs: current.deadlineMs,
          }
        : null,
  };
}

/**
 * Pure check for whether a `getWorkitemDetail` HTTP response is still from the current server
 * instance epoch. When `false`, callers MUST skip merging stale runs/selection (preventing
 * already-recovered post-restart runs from being wiped) and trigger a fresh detail reload.
 */
export function shouldApplyWorkitemDetailRuns(
  requestEpoch: number,
  currentEpoch: number
): boolean {
  return requestEpoch === currentEpoch;
}

/**
 * Pure monotonic comparison between two live runtime snapshots of the SAME run.
 * - Handles server restarts safely via `serverInstanceId`: if the server restarted and reset
 *   `attemptSeq` back to 1, `incoming` wins whenever `incomingRuntimeAhead` is true or runtime
 *   revision is tied; an older pre-restart snapshot (`incomingRuntimeOlder`) never wins.
 * - If `incoming` omits `runtime` AND `incomingRuntimeAhead` is true, returns `undefined` so
 *   explicitly cleared runtime state is never stuck on the client.
 * - Within the same `serverInstanceId`: compares `(attemptSeq, attemptId, progressSeq, silentForMs)`.
 */
export function pickFresherLiveRuntime(
  prev: LiveRunRuntimeSnapshot | undefined,
  incoming: LiveRunRuntimeSnapshot | undefined,
  opts?: {
    incomingRuntimeAhead?: boolean;
    incomingRuntimeOlder?: boolean;
    authoritativeSnapshot?: boolean;
  }
): LiveRunRuntimeSnapshot | undefined {
  if (!incoming) {
    if (opts?.incomingRuntimeAhead) return undefined;
    if (opts?.authoritativeSnapshot && !opts?.incomingRuntimeOlder) return undefined;
    return prev;
  }
  if (!prev) return incoming;

  const prevInst = prev.serverInstanceId || '';
  const incInst = incoming.serverInstanceId || '';
  if (prevInst && incInst && prevInst !== incInst) {
    if (opts?.incomingRuntimeOlder) return prev;
    return incoming;
  }

  if (incoming.attemptSeq !== prev.attemptSeq) {
    return incoming.attemptSeq > prev.attemptSeq ? incoming : prev;
  }
  if (incoming.attemptId !== prev.attemptId) {
    return opts?.incomingRuntimeOlder ? prev : incoming;
  }
  if (incoming.progressSeq !== prev.progressSeq) {
    return incoming.progressSeq > prev.progressSeq ? incoming : prev;
  }
  return incoming.silentForMs >= prev.silentForMs ? incoming : prev;
}

/**
 * Reconciles client-side monotonic clock anchors (`performance.now()`) from server `RunRecord`
 * snapshots.
 * Returns `{ cleared, progressed }` so callers can immediately dismiss any stale stall banner
 * when a run finishes, switches attempt, advances `progressSeq`, or recovers after restart.
 */
export function syncRuntimeAnchorFromRun(
  anchors: Map<string, RunRuntimeClockAnchor>,
  run: RunRecord,
  nowPerfMs: number,
  opts?: {
    currentServerInstanceId?: string;
    authoritativeSnapshot?: boolean;
    /** When false, `run.runtime` was merely retained from an older cache (incoming lost); NEVER rewind `observedPerfMs`! */
    incomingRuntimeWon?: boolean;
  }
): { cleared: boolean; progressed: boolean } {
  if (run.status !== 'running' && run.status !== 'queued') {
    const existed = anchors.delete(run.id);
    return { cleared: existed, progressed: existed };
  }
  const rt = run.runtime;
  if (!rt) {
    // On an authoritative server snapshot (e.g. listRuns / GET /api/runs/:id), missing runtime
    // means the server no longer has an active progress tracker for this run; clear stale anchor.
    if (opts?.authoritativeSnapshot) {
      const existed = anchors.delete(run.id);
      return { cleared: existed, progressed: false };
    }
    return { cleared: false, progressed: false };
  }

  // If an incoming stale HTTP response lost to cached `prev.runtime`, do NOT re-stamp `observedPerfMs`
  // with `nowPerfMs` (otherwise silence duration rewinds and fakes a fresh server confirmation).
  if (opts?.incomingRuntimeWon === false && anchors.has(run.id)) {
    return { cleared: false, progressed: false };
  }

  const incomingInst = rt.serverInstanceId || opts?.currentServerInstanceId || '';
  const existing = anchors.get(run.id);
  if (!existing) {
    anchors.set(run.id, {
      serverInstanceId: incomingInst,
      attemptId: rt.attemptId,
      attemptSeq: rt.attemptSeq,
      progressSeq: rt.progressSeq,
      baseSilentForMs: Math.max(0, rt.silentForMs),
      observedPerfMs: nowPerfMs,
      ...(rt.lastEventTitle ? { lastEventTitle: rt.lastEventTitle } : {}),
    });
    return { cleared: false, progressed: true };
  }

  // Server restart detected on this anchor -> replace cleanly regardless of attemptSeq reset
  if (existing.serverInstanceId && incomingInst && existing.serverInstanceId !== incomingInst) {
    anchors.set(run.id, {
      serverInstanceId: incomingInst,
      attemptId: rt.attemptId,
      attemptSeq: rt.attemptSeq,
      progressSeq: rt.progressSeq,
      baseSilentForMs: Math.max(0, rt.silentForMs),
      observedPerfMs: nowPerfMs,
      ...(rt.lastEventTitle ? { lastEventTitle: rt.lastEventTitle } : {}),
    });
    return { cleared: false, progressed: true };
  }

  if (rt.attemptSeq < existing.attemptSeq) {
    return { cleared: false, progressed: false };
  }
  if (rt.attemptSeq > existing.attemptSeq || rt.attemptId !== existing.attemptId) {
    anchors.set(run.id, {
      serverInstanceId: incomingInst || existing.serverInstanceId,
      attemptId: rt.attemptId,
      attemptSeq: rt.attemptSeq,
      progressSeq: rt.progressSeq,
      baseSilentForMs: Math.max(0, rt.silentForMs),
      observedPerfMs: nowPerfMs,
      ...(rt.lastEventTitle ? { lastEventTitle: rt.lastEventTitle } : {}),
    });
    return { cleared: false, progressed: true };
  }
  if (rt.progressSeq < existing.progressSeq) {
    return { cleared: false, progressed: false };
  }
  if (rt.progressSeq > existing.progressSeq) {
    anchors.set(run.id, {
      serverInstanceId: incomingInst || existing.serverInstanceId,
      attemptId: rt.attemptId,
      attemptSeq: rt.attemptSeq,
      progressSeq: rt.progressSeq,
      baseSilentForMs: Math.max(0, rt.silentForMs),
      observedPerfMs: nowPerfMs,
      ...(rt.lastEventTitle ? { lastEventTitle: rt.lastEventTitle } : {}),
    });
    return { cleared: false, progressed: true };
  }
  // Same attempt + same progressSeq: recalibrate anchor against server-measured monotonic silence
  anchors.set(run.id, {
    ...existing,
    baseSilentForMs: Math.max(0, rt.silentForMs),
    observedPerfMs: nowPerfMs,
    ...(rt.lastEventTitle ? { lastEventTitle: rt.lastEventTitle } : {}),
  });
  return { cleared: false, progressed: false };
}

/**
 * Immediately clears local silence duration when per-run SSE delivers a new (deduplicated) event
 * or non-empty streaming text delta so stall banners dismiss without waiting for the next poll.
 */
export function markLocalRunAnchorActivity(
  anchors: Map<string, RunRuntimeClockAnchor>,
  runId: string,
  nowPerfMs: number,
  lastEventTitle?: string
): void {
  const existing = anchors.get(runId);
  if (!existing) return;
  anchors.set(runId, {
    ...existing,
    baseSilentForMs: 0,
    observedPerfMs: nowPerfMs,
    ...(lastEventTitle && lastEventTitle.trim()
      ? { lastEventTitle: lastEventTitle.trim().slice(0, 140) }
      : {}),
  });
}

export function getEffectiveRunSilentMs(
  anchor: RunRuntimeClockAnchor | undefined,
  nowPerfMs: number
): number {
  if (!anchor) return 0;
  return Math.max(0, anchor.baseSilentForMs + Math.max(0, Math.round(nowPerfMs - anchor.observedPerfMs)));
}

export function formatSilentDurationZh(ms: number): string {
  const totalMinutes = Math.max(1, Math.floor(ms / 60_000));
  if (totalMinutes < 60) {
    return `${totalMinutes} 分钟`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours} 小时 ${remMinutes} 分钟` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

export function formatSilentBadgeShort(ms: number): string {
  const totalMinutes = Math.max(1, Math.floor(ms / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h${remMinutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

/**
 * Evaluates all running runs against `thresholdMs` and returns:
 * - `stalledByRunId`: map of currently stalled runs for UI badges & banners.
 * - `newNotifications`: newly crossed runs deduplicated strictly by `(runId, attemptId, progressSeq)`
 *   so each silent stretch alerts at most once, while automatically re-arming after real progress.
 * - `needsConfirmationRunIds`: runs that appear to have newly crossed `thresholdMs` on a stale
 *   anchor (> `confirmMaxAnchorAgeMs` old) — caller should fetch a fresh server snapshot BEFORE
 *   emitting any toast/desktop notification so background tasks progressing at 599s never false-alert.
 * - `syncStale`: true when `lastSuccessfulSyncPerfMs` exceeded `syncStaleLimitMs` (server hung/disconnected).
 */
export function evaluateStalledRuns(opts: {
  runs: RunRecord[];
  anchors: Map<string, RunRuntimeClockAnchor>;
  notifiedKeys: Set<string>;
  nowPerfMs: number;
  thresholdMs?: number;
  serverSyncDegraded?: boolean;
  lastSuccessfulSyncPerfMs?: number;
  syncStaleLimitMs?: number;
  confirmMaxAnchorAgeMs?: number;
}): {
  stalledByRunId: Record<string, StalledRunInfo>;
  newNotifications: Array<{ run: RunRecord; info: StalledRunInfo; payload: RunNotificationPayload }>;
  needsConfirmationRunIds: string[];
  syncStale: boolean;
} {
  const thresholdMs = opts.thresholdMs ?? RUN_STALL_WARN_MS;
  const syncStaleLimitMs = opts.syncStaleLimitMs ?? RUN_SYNC_STALE_MS;
  const confirmMaxAnchorAgeMs =
    opts.confirmMaxAnchorAgeMs ?? RUN_STALL_CONFIRM_MAX_ANCHOR_AGE_MS;
  const stalledByRunId: Record<string, StalledRunInfo> = {};
  const newNotifications: Array<{
    run: RunRecord;
    info: StalledRunInfo;
    payload: RunNotificationPayload;
  }> = [];
  const needsConfirmationRunIds: string[] = [];

  const syncStale = Boolean(
    opts.lastSuccessfulSyncPerfMs &&
      opts.lastSuccessfulSyncPerfMs > 0 &&
      opts.nowPerfMs - opts.lastSuccessfulSyncPerfMs > syncStaleLimitMs
  );

  if (opts.serverSyncDegraded || syncStale) {
    return { stalledByRunId, newNotifications, needsConfirmationRunIds, syncStale };
  }

  for (const run of opts.runs) {
    if (run.status !== 'running') continue;
    const anchor = opts.anchors.get(run.id);
    if (!anchor) continue;
    const silentMs = getEffectiveRunSilentMs(anchor, opts.nowPerfMs);
    if (silentMs < thresholdMs) continue;

    const dedupKey = `stall:${run.id}:${anchor.attemptId}:${anchor.progressSeq}`;
    const alreadyNotified = opts.notifiedKeys.has(dedupKey);
    const anchorAgeMs = Math.max(0, opts.nowPerfMs - anchor.observedPerfMs);

    // Before emitting a brand-new stall alert or showing a newly crossed banner on an unconfirmed
    // local clock tick, ask the caller to refresh from the server first!
    if (!alreadyNotified && anchorAgeMs > confirmMaxAnchorAgeMs) {
      needsConfirmationRunIds.push(run.id);
      continue;
    }

    const info: StalledRunInfo = {
      silentMs,
      attemptId: anchor.attemptId,
      progressSeq: anchor.progressSeq,
      ...(anchor.lastEventTitle ? { lastEventTitle: anchor.lastEventTitle } : {}),
    };
    stalledByRunId[run.id] = info;

    if (!alreadyNotified) {
      opts.notifiedKeys.add(dedupKey);
      if (opts.notifiedKeys.size > 300) {
        const oldest = opts.notifiedKeys.values().next().value;
        if (oldest !== undefined) opts.notifiedKeys.delete(oldest);
      }
      const durationLabel = formatSilentDurationZh(silentMs);
      const payload: RunNotificationPayload = {
        title: `[${run.workitem_serial}] AI 已连续 ${durationLabel} 无新输出`,
        body: `${run.runner.toUpperCase()} · ${run.workitem_subject}（可能卡在耗时命令、后台脚本或浏览器调试连接，建议检查或中止）`,
        tag: dedupKey,
        targetTab: 'stream',
      };
      newNotifications.push({ run, info, payload });
    }
  }

  return { stalledByRunId, newNotifications, needsConfirmationRunIds, syncStale: false };
}
