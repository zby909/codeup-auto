import type { UpdateCheckResult, UpdateJobState, UpdatePhase } from '../types';

export const DISMISSED_UPDATE_KEY_STORAGE = 'codeup_dismissedUpdateKey';
export const DESKTOP_NOTIFIED_UPDATE_KEY_STORAGE = 'codeup_desktopNotifiedUpdateKey';
export const DESKTOP_NOTIFIED_UPDATE_KEYS_STORAGE = 'codeup_desktopNotifiedUpdateKeys';
export const DESKTOP_NOTIFICATIONS_STORAGE = 'codeup_desktopNotifications';
export const LAST_SEEN_VERSION_STORAGE = 'codeup_lastSeenVersion';

export const UPDATE_POLL_INTERVAL_MS = 30 * 60_000;
export const UPDATE_WAKE_COOLDOWN_MS = 15 * 60_000;
export const UPDATE_ERROR_COOLDOWN_MS = 60_000;
export const UPDATE_BUSY_POLL_INTERVAL_MS = 5_000;

export const MAX_NOTIFIED_UPDATE_KEYS = 30;
const BUSY_UPDATE_PHASES: ReadonlySet<UpdatePhase> = new Set([
  'checking',
  'downloading',
  'applying',
  'installing',
  'building',
  'restarting',
]);

export interface UpdateDesktopNotificationPayload {
  title: string;
  body: string;
  tag: string;
}

export interface SimpleStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface WebLocksLike {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown | null) => Promise<T> | T
  ): Promise<T>;
}

export function isUpdateJobBusy(job?: Pick<UpdateJobState, 'phase'> | null): boolean {
  return Boolean(job && BUSY_UPDATE_PHASES.has(job.phase));
}

const STRICT_RAW_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function hasValidPrereleaseIdents(preStr: string | undefined): boolean {
  if (!preStr) return true;
  for (const ident of preStr.split('.')) {
    if (/^\d+$/.test(ident) && ident.length > 1 && ident.startsWith('0')) {
      return false;
    }
  }
  return true;
}

function parseSemverStrict(
  raw?: string | null
): { canonical: string; core: [bigint, bigint, bigint]; prerelease: string[] } | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/^v/i, '');
  const m = normalized.match(STRICT_RAW_SEMVER_RE);
  if (!m || !hasValidPrereleaseIdents(m[4])) return null;
  return {
    canonical: normalized,
    core: [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])],
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

/**
 * Strict SemVer 2.0.0 comparator aligned with backend `server/src/updater/service.ts`.
 * Strips at most ONE leading `v` prefix; returns `null` when either input is invalid.
 */
export function compareSemverStrict(a?: string | null, b?: string | null): number | null {
  const pa = parseSemverStrict(a);
  const pb = parseSemverStrict(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] > pb.core[i] ? 1 : -1;
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const maxPre = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxPre; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const numA = /^\d+$/.test(ia);
    const numB = /^\d+$/.test(ib);
    if (numA && numB) {
      const ba = BigInt(ia);
      const bb = BigInt(ib);
      if (ba !== bb) return ba > bb ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Canonical deduplication key for a genuinely available upgrade.
 * Returns empty string when there is no actionable upgrade (error, up-to-date, or downgrade target).
 */
export function getUpdateNotificationKey(info?: UpdateCheckResult | null): string {
  if (!info || !info.hasUpdate || info.isDowngradeTarget || info.error) return '';
  const ver = (info.latestVersion || '').trim().replace(/^v/i, '');
  const sha = (info.latestCommitShort || (info.latestCommit || '').slice(0, 7)).trim();
  if (!ver && !sha) return '';
  return `${ver}|${sha}`;
}

export function shouldShowUpdateBanner(params: {
  info?: UpdateCheckResult | null;
  dismissedKey: string;
  sessionDismissedKey: string;
  modalOpen: boolean;
  isUpdateBusy: boolean;
}): boolean {
  if (params.modalOpen || params.isUpdateBusy) return false;
  const key = getUpdateNotificationKey(params.info);
  if (!key) return false;
  return key !== params.dismissedKey && key !== params.sessionDismissedKey;
}

export function getFirstLineSummary(raw?: string | null, maxLen = 120): string {
  const line = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return '';
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

export function buildUpdateDesktopNotification(
  info?: UpdateCheckResult | null
): UpdateDesktopNotificationPayload | null {
  const key = getUpdateNotificationKey(info);
  if (!key || !info) return null;
  const curVer = (info.currentVersion || '').trim().replace(/^v/i, '');
  const latestVer = (info.latestVersion || '').trim().replace(/^v/i, '');
  const hasNewerSemver = Boolean(latestVer && latestVer !== curVer);
  const title = hasNewerSemver
    ? `Codeup Auto 发现新版本 v${latestVer}`
    : `Codeup Auto 有新更新${info.latestCommitShort ? ` (${info.latestCommitShort})` : ''}`;

  const parts: string[] = [];
  if (hasNewerSemver && curVer) {
    parts.push(`v${curVer} → v${latestVer}`);
  } else if (curVer) {
    parts.push(`当前 v${curVer}`);
  }
  if (info.behindCount > 0) {
    parts.push(`领先 ${info.behindCount} 个提交`);
  }
  if (info.prebuiltReady) {
    parts.push('支持预编译秒更');
  }
  const summary = getFirstLineSummary(info.latestCommitMessage, 90);
  const metaLine = parts.join(' · ');
  const body = summary
    ? `${metaLine}${metaLine ? '\n' : ''}${summary}`
    : metaLine || '点击查看更新内容并一键升级';

  return {
    title,
    body,
    tag: `codeup-update-${key}`,
  };
}

/**
 * Detect whether the app has genuinely reloaded onto a strictly newer SemVer version.
 * - Normalizes at most ONE leading `v` (rejects `vv0.6.16` and malformed suffixes).
 * - Never reports an upgrade or advances storage while an update job is busy, awaiting manual
 *   restart, or failed.
 * - Returns `completedCheck: true` strictly when a valid settled check completed so callers
 *   never prematurely consume their one-shot check flag on malformed/busy/failed responses.
 */
export function detectUpgradedVersion(
  info?: Pick<UpdateCheckResult, 'currentVersion' | 'error'> | null,
  job?: Pick<UpdateJobState, 'phase' | 'needsManualRestart'> | null,
  lastSeenVersion?: string | null
): {
  upgraded: boolean;
  shouldPersist: boolean;
  completedCheck: boolean;
  nextStoredVersion: string;
} {
  const prevParsed = parseSemverStrict(lastSeenVersion);
  const prevRaw = String(lastSeenVersion || '').trim();
  const prevCanonical = prevParsed ? prevParsed.canonical : prevRaw;

  if (!info || info.error) {
    return {
      upgraded: false,
      shouldPersist: false,
      completedCheck: false,
      nextStoredVersion: prevCanonical,
    };
  }
  if (isUpdateJobBusy(job) || job?.needsManualRestart || job?.phase === 'failed') {
    return {
      upgraded: false,
      shouldPersist: false,
      completedCheck: false,
      nextStoredVersion: prevCanonical,
    };
  }
  const curParsed = parseSemverStrict(info.currentVersion);
  if (!curParsed) {
    return {
      upgraded: false,
      shouldPersist: false,
      completedCheck: false,
      nextStoredVersion: prevCanonical,
    };
  }
  if (!prevParsed) {
    return {
      upgraded: false,
      shouldPersist: curParsed.canonical !== prevRaw,
      completedCheck: true,
      nextStoredVersion: curParsed.canonical,
    };
  }
  const cmp = compareSemverStrict(curParsed.canonical, prevParsed.canonical);
  if (cmp === null) {
    return {
      upgraded: false,
      shouldPersist: false,
      completedCheck: false,
      nextStoredVersion: prevCanonical,
    };
  }
  return {
    upgraded: cmp > 0,
    shouldPersist: curParsed.canonical !== prevCanonical,
    completedCheck: true,
    nextStoredVersion: curParsed.canonical,
  };
}

export function readNotifiedUpdateKeys(
  storage: SimpleStorageLike,
  maxEntries = MAX_NOTIFIED_UPDATE_KEYS
): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const push = (val: unknown) => {
    if (typeof val === 'string' && val.trim() && !seen.has(val.trim())) {
      seen.add(val.trim());
      keys.push(val.trim());
    }
  };
  try {
    const raw = storage.getItem(DESKTOP_NOTIFIED_UPDATE_KEYS_STORAGE);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) push(item);
      }
    }
    // Back-compat with legacy single-key storage
    push(storage.getItem(DESKTOP_NOTIFIED_UPDATE_KEY_STORAGE));
  } catch {
    // ignore corrupted storage
  }
  return keys.slice(-Math.max(1, maxEntries));
}

export function hasNotifiedUpdateKey(storage: SimpleStorageLike, key: string): boolean {
  if (!key) return false;
  return readNotifiedUpdateKeys(storage).includes(key);
}

export function recordNotifiedUpdateKey(
  storage: SimpleStorageLike,
  key: string,
  maxEntries = MAX_NOTIFIED_UPDATE_KEYS
): string[] {
  const cap = Math.max(1, maxEntries);
  const list = readNotifiedUpdateKeys(storage, cap).filter((k) => k !== key);
  list.push(key);
  const bounded = list.slice(-cap);
  storage.setItem(DESKTOP_NOTIFIED_UPDATE_KEYS_STORAGE, JSON.stringify(bounded));
  storage.setItem(DESKTOP_NOTIFIED_UPDATE_KEY_STORAGE, key);
  return bounded;
}

/**
 * Cross-tab serialized desktop notification dispatcher:
 * - Uses Web Locks (`ifAvailable: true`) when present so concurrent tabs cannot race to double-notify.
 * - Inside the critical section, requires persisted `codeup_desktopNotifications === 'true'` (so
 *   concurrent `localStorage.clear()` or cross-tab disable never leaks a stale notification),
 *   and re-checks dismissed key & bounded notified history.
 * - Persists the notified key ONLY after `createNotification` succeeds without throwing.
 */
export async function tryDispatchUpdateDesktopNotification(params: {
  info?: UpdateCheckResult | null;
  job?: Pick<UpdateJobState, 'phase'> | null;
  allowDesktopNotify: boolean;
  isModalOpen: boolean;
  notificationsEnabled: boolean;
  permission: NotificationPermission | 'unsupported';
  storage: SimpleStorageLike | null;
  locks?: WebLocksLike | null;
  createNotification: (payload: UpdateDesktopNotificationPayload) => void;
}): Promise<boolean> {
  if (
    !params.allowDesktopNotify ||
    params.isModalOpen ||
    !params.notificationsEnabled ||
    params.permission !== 'granted' ||
    !params.storage ||
    isUpdateJobBusy(params.job)
  ) {
    return false;
  }
  const key = getUpdateNotificationKey(params.info);
  if (!key) return false;
  const payload = buildUpdateDesktopNotification(params.info);
  if (!payload) return false;
  const storage = params.storage;

  const runCriticalSection = (): boolean => {
    try {
      // Strictly require persisted opt-in === 'true' so concurrent localStorage.clear() or disable blocks dispatch
      if (storage.getItem(DESKTOP_NOTIFICATIONS_STORAGE) !== 'true') {
        return false;
      }
      if (storage.getItem(DISMISSED_UPDATE_KEY_STORAGE) === key) {
        return false;
      }
      if (hasNotifiedUpdateKey(storage, key)) {
        return false;
      }
      params.createNotification(payload);
      recordNotifiedUpdateKey(storage, key);
      return true;
    } catch {
      // Do NOT record notified key when constructing/showing the Notification fails
      return false;
    }
  };

  if (params.locks && typeof params.locks.request === 'function') {
    try {
      return await params.locks.request(
        'codeup-update-desktop-notify',
        { ifAvailable: true },
        (lock) => {
          if (!lock) return false;
          return runCriticalSection();
        }
      );
    } catch {
      return runCriticalSection();
    }
  }
  return runCriticalSection();
}

/**
 * Resolve cross-tab `StorageEvent` updates for update dismissal and desktop notification toggle
 * (including `localStorage.clear()` where `key === null`).
 */
export function resolveNotificationStorageSync(
  eventKey: string | null,
  newValue: string | null,
  notificationPermission: NotificationPermission | 'unsupported'
): {
  dismissedUpdateKey?: string;
  notificationsEnabled?: boolean;
} {
  if (eventKey === null) {
    return {
      dismissedUpdateKey: '',
      notificationsEnabled: false,
    };
  }
  if (eventKey === DISMISSED_UPDATE_KEY_STORAGE) {
    return { dismissedUpdateKey: newValue || '' };
  }
  if (eventKey === DESKTOP_NOTIFICATIONS_STORAGE) {
    return {
      notificationsEnabled: newValue === 'true' && notificationPermission === 'granted',
    };
  }
  return {};
}

export interface UpdateCheckOutcome {
  update: UpdateCheckResult;
  job: UpdateJobState;
  committed: boolean;
}

export interface UpdateCheckCoordinatorOptions {
  fetchCheck: (force: boolean) => Promise<{ update: UpdateCheckResult; job: UpdateJobState }>;
  onCommit: (res: {
    update: UpdateCheckResult;
    job: UpdateJobState;
    allowDesktopNotify: boolean;
  }) => void;
  onJobState?: (job: UpdateJobState) => void;
  now?: () => number;
  cooldownMs?: number;
  errorCooldownMs?: number;
}

export interface UpdateCheckRunOptions {
  force?: boolean;
  recovery?: boolean;
  bypassCooldown?: boolean;
  allowDesktopNotify?: boolean;
  skipIfBusy?: boolean;
  isBusy?: boolean;
}

export interface UpdateCheckCoordinator {
  runCheck: (opts?: UpdateCheckRunOptions) => Promise<UpdateCheckOutcome | null>;
  noteExternalJobState: (job: UpdateJobState) => void;
  recoverAfterBusy: (
    job: UpdateJobState,
    opts?: { allowDesktopNotify?: boolean }
  ) => Promise<UpdateCheckOutcome | null>;
  isBackgroundInFlight: () => boolean;
  getLastCheckAt: () => number;
  dispose: () => void;
}

/**
 * Unified request coordinator shared by background polling, busy-exit recovery, manual
 * `UpdateModal` checks, and external upgrade job transitions (`/apply` & `/status`):
 * - Allocates monotonic `seq` AT REQUEST START and advances `seq` on `noteExternalJobState`
 *   so stale `/check` responses can NEVER overwrite an active upgrade job or a newer check.
 * - Prevents normal (`force: false`) cached checks from preempting an in-flight force check;
 *   callers join the valid in-flight promise instead of returning `null` prematurely.
 * - Guarantees busy-exit `recovery: true` checks are never dropped by an older/superseded
 *   non-force check (chaining after an active force check if one is running).
 * - Uses a shorter error retry cooldown (`errorCooldownMs`) when backend returns HTTP 200
 *   with `update.error`, while network rejections leave cooldown untouched.
 */
export function createUpdateCheckCoordinator(
  options: UpdateCheckCoordinatorOptions
): UpdateCheckCoordinator {
  const nowFn = options.now ?? (() => Date.now());
  const cooldownMs = options.cooldownMs ?? UPDATE_WAKE_COOLDOWN_MS;
  const errorCooldownMs = options.errorCooldownMs ?? UPDATE_ERROR_COOLDOWN_MS;
  let disposed = false;
  let seqCounter = 0;
  let lastCheckAt = 0;
  let lastCheckFailed = false;
  let knownBusy = false;
  let activeForce: {
    seq: number;
    isRecovery: boolean;
    allowDesktopNotify: boolean;
    rejectStaleOnRecovery: boolean;
    promise: Promise<UpdateCheckOutcome | null>;
  } | null = null;
  let activeNormal: {
    seq: number;
    isRecovery: boolean;
    allowDesktopNotify: boolean;
    rejectStaleOnRecovery: boolean;
    promise: Promise<UpdateCheckOutcome | null>;
  } | null = null;

  const launchRequest = (
    force: boolean,
    allowDesktopNotify: boolean,
    trackAs: 'force' | 'normal',
    isRecovery: boolean
  ): Promise<UpdateCheckOutcome | null> => {
    const reqSeq = ++seqCounter;
    const entry = {
      seq: reqSeq,
      isRecovery,
      allowDesktopNotify,
      rejectStaleOnRecovery: false,
      promise: null as unknown as Promise<UpdateCheckOutcome | null>,
    };
    const runPromise = (async (): Promise<UpdateCheckOutcome | null> => {
      try {
        const res = await options.fetchCheck(force);
        if (disposed || reqSeq !== seqCounter) {
          return { update: res.update, job: res.job, committed: false };
        }
        // When busy-exit recovery is awaiting this in-flight force check, never let a stale
        // pre-idle busy snapshot or transient check error commit to UI / advance cooldown;
        // return `committed: false` so `runRecoveryCheck` follows up with a fresh post-idle check.
        if (
          entry.rejectStaleOnRecovery &&
          (isUpdateJobBusy(res.job) || Boolean(res.update.error))
        ) {
          return { update: res.update, job: res.job, committed: false };
        }
        lastCheckAt = Math.max(lastCheckAt, nowFn());
        lastCheckFailed = Boolean(res.update.error);
        knownBusy = isUpdateJobBusy(res.job);
        options.onCommit({
          update: res.update,
          job: res.job,
          allowDesktopNotify: entry.allowDesktopNotify,
        });
        return { update: res.update, job: res.job, committed: true };
      } finally {
        if (trackAs === 'force' && activeForce?.seq === reqSeq) {
          activeForce = null;
        }
        if (trackAs === 'normal' && activeNormal?.seq === reqSeq) {
          activeNormal = null;
        }
      }
    })();

    entry.promise = runPromise;
    if (trackAs === 'force') {
      activeForce = entry;
    } else {
      activeNormal = entry;
    }
    return runPromise;
  };

  const runRecoveryCheck = async (
    allowDesktopNotify: boolean,
    waitedForce: {
      seq: number;
      isRecovery: boolean;
      allowDesktopNotify: boolean;
      rejectStaleOnRecovery: boolean;
      promise: Promise<UpdateCheckOutcome | null>;
    } | null
  ): Promise<UpdateCheckOutcome | null> => {
    // Deduplicate concurrent recovery requests that are still valid
    if (activeForce && activeForce.isRecovery && activeForce.seq === seqCounter) {
      if (allowDesktopNotify) activeForce.allowDesktopNotify = true;
      return activeForce.promise;
    }
    if (waitedForce) {
      if (allowDesktopNotify) waitedForce.allowDesktopNotify = true;
      waitedForce.rejectStaleOnRecovery = true;
      const forceRes = await waitedForce.promise.catch(() => null);
      if (disposed) return null;
      if (seqCounter !== waitedForce.seq) {
        if (activeForce && activeForce.isRecovery && activeForce.seq === seqCounter) {
          if (allowDesktopNotify) activeForce.allowDesktopNotify = true;
          return activeForce.promise;
        }
        return null;
      }
      // If the in-flight force check already committed a fresh settled non-error result, reuse it cleanly
      if (forceRes?.committed && !isUpdateJobBusy(forceRes.job) && !forceRes.update.error) {
        return forceRes;
      }
      // Otherwise (rejected, or suppressed stale busy/error snapshot), follow up with a fresh force check
      knownBusy = false;
      return launchRequest(true, allowDesktopNotify, 'force', true);
    }
    return launchRequest(true, allowDesktopNotify, 'force', true);
  };

  return {
    async runCheck(opts: UpdateCheckRunOptions = {}) {
      const force = Boolean(opts.force);
      const recovery = Boolean(opts.recovery);
      const bypassCooldown = Boolean(opts.bypassCooldown || force || recovery);
      const allowDesktopNotify = Boolean(opts.allowDesktopNotify);
      const skipIfBusy = opts.skipIfBusy ?? (!force && !recovery);

      if (disposed) return null;
      if (skipIfBusy && (opts.isBusy || knownBusy)) return null;

      if (force) {
        return launchRequest(true, allowDesktopNotify, 'force', false);
      }

      if (recovery) {
        const currentForce =
          activeForce && !activeForce.isRecovery && activeForce.seq === seqCounter
            ? activeForce
            : null;
        return runRecoveryCheck(allowDesktopNotify, currentForce);
      }

      // Normal check (`force: false`, `recovery: false`):
      // 1. Never preempt a valid in-flight force check with a cached normal check — join it instead
      if (activeForce && activeForce.seq === seqCounter) {
        if (allowDesktopNotify) activeForce.allowDesktopNotify = true;
        return activeForce.promise;
      }
      // 2. Join an already-valid in-flight normal check (keeps modal `checking` & error propagation intact)
      if (activeNormal && activeNormal.seq === seqCounter) {
        if (allowDesktopNotify) activeNormal.allowDesktopNotify = true;
        return activeNormal.promise;
      }

      const startedAt = nowFn();
      const effectiveCooldown = lastCheckFailed ? errorCooldownMs : cooldownMs;
      if (!bypassCooldown && lastCheckAt > 0 && startedAt - lastCheckAt < effectiveCooldown) {
        return null;
      }

      return launchRequest(false, allowDesktopNotify, 'normal', false);
    },
    noteExternalJobState(job: UpdateJobState) {
      if (disposed) return;
      seqCounter += 1;
      knownBusy = isUpdateJobBusy(job);
      options.onJobState?.(job);
    },
    async recoverAfterBusy(job: UpdateJobState, opts: { allowDesktopNotify?: boolean } = {}) {
      if (disposed) return null;
      const allowDesktopNotify = Boolean(opts.allowDesktopNotify);
      const nextBusy = isUpdateJobBusy(job);
      if (nextBusy) {
        seqCounter += 1;
        knownBusy = true;
        options.onJobState?.(job);
        return null;
      }
      // Preserve a valid in-flight force check so busy-exit polling waits for it instead of invalidating it
      const waitedForce = activeForce && activeForce.seq === seqCounter ? activeForce : null;
      if (!waitedForce) {
        seqCounter += 1;
      }
      knownBusy = false;
      options.onJobState?.(job);
      return runRecoveryCheck(allowDesktopNotify, waitedForce);
    },
    isBackgroundInFlight() {
      return Boolean(activeNormal || activeForce);
    },
    getLastCheckAt() {
      return lastCheckAt;
    },
    dispose() {
      disposed = true;
    },
  };
}

/**
 * Lightweight busy-state poller for tabs that observe an in-progress update without `UpdateModal` open.
 * When `/api/updater/status` reports a non-busy job, it hands off atomically to `coordinator.recoverAfterBusy`
 * so tearing down this poller's effect (`cleanup()`) NEVER cancels recovery and any valid in-flight force
 * check is awaited cleanly instead of being invalidated or downgraded to a cached check.
 */
export function startBusyUpdateRecoveryPolling(options: {
  coordinator: UpdateCheckCoordinator;
  fetchStatus: () => Promise<{ job: UpdateJobState }>;
  isVisible: () => boolean;
  setIntervalFn?: (cb: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  pollIntervalMs?: number;
}): {
  pollOnce: () => Promise<void>;
  cleanup: () => void;
} {
  let cancelled = false;
  let inFlight = false;
  const intervalMs = options.pollIntervalMs ?? UPDATE_BUSY_POLL_INTERVAL_MS;

  const pollOnce = async () => {
    if (cancelled || inFlight || !options.isVisible()) return;
    inFlight = true;
    try {
      const res = await options.fetchStatus();
      if (cancelled) return;
      if (!isUpdateJobBusy(res.job)) {
        void options.coordinator
          .recoverAfterBusy(res.job, { allowDesktopNotify: true })
          .catch(() => {});
      } else {
        options.coordinator.noteExternalJobState(res.job);
      }
    } catch {
      // Server may be restarting mid-update; keep polling until it comes back
    } finally {
      inFlight = false;
    }
  };

  const setTimer =
    options.setIntervalFn ?? ((cb: () => void, ms: number) => window.setInterval(cb, ms));
  const clearTimer =
    options.clearIntervalFn ?? ((handle: unknown) => window.clearInterval(handle as number));
  const timerHandle = setTimer(() => {
    void pollOnce();
  }, intervalMs);

  return {
    pollOnce,
    cleanup() {
      cancelled = true;
      clearTimer(timerHandle);
    },
  };
}
