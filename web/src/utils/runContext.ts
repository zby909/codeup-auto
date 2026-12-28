import type {
  QueuedFollowupItem,
  RunRecord,
  UploadedAttachment,
  UploadedImage,
  WorkitemDetail,
} from '../types';
import { pickFresherLiveRuntime } from './runStall';

export interface RunContextPatch {
  user_notes?: string;
  base_user_notes?: string;
  user_images?: UploadedImage[];
  add_images?: UploadedImage[];
  remove_image_filenames?: string[];
  user_attachments?: UploadedAttachment[];
  add_attachments?: UploadedAttachment[];
  remove_attachment_filenames?: string[];
}

export interface RunSupplementsDraft {
  userNotes: string;
  userImages: UploadedImage[];
  userAttachments: UploadedAttachment[];
}

export interface RunContextSnapshot {
  user_notes: string;
  user_images: UploadedImage[];
  user_attachments: UploadedAttachment[];
  context_revision: number;
}

export type DetailContextScope =
  | { kind: 'run'; key: string; runId: string; run: RunRecord }
  | { kind: 'workitem'; key: string; workitemId: string }
  | { kind: 'loading'; key: string };

/**
 * Strictly resolve which context scope Tab 01 ("给 AI 的补充") owns:
 * - `'run'`: activeRunId matches a loaded run belonging to `detail.id` (double-identity verified).
 * - `'workitem'`: confirmed zero runs exist for `detail.id` (uses shared pre-first-run task draft).
 * - `'loading'`: runs exist or an `activeRunId` is selected but its record hasn't arrived yet;
 *   NEVER falls back to `'workitem'` during transient loading gaps.
 */
export function resolveDetailContextScope(
  detail: Pick<WorkitemDetail, 'id'> | null,
  activeRunId: string | null,
  activeRun: RunRecord | null,
  taskRuns: RunRecord[]
): DetailContextScope {
  if (!detail) {
    return { kind: 'loading', key: 'loading:none' };
  }
  if (activeRunId) {
    if (activeRun && activeRun.id === activeRunId && activeRun.workitem_id === detail.id) {
      return {
        kind: 'run',
        key: `run:${activeRun.id}`,
        runId: activeRun.id,
        run: activeRun,
      };
    }
    const fromList = taskRuns.find(
      (r) => r.id === activeRunId && r.workitem_id === detail.id
    );
    if (fromList) {
      return {
        kind: 'run',
        key: `run:${fromList.id}`,
        runId: fromList.id,
        run: fromList,
      };
    }
    return { kind: 'loading', key: `loading:${activeRunId}` };
  }

  if (taskRuns.some((r) => r.workitem_id === detail.id)) {
    return { kind: 'loading', key: `loading:${detail.id}` };
  }

  return {
    kind: 'workitem',
    key: `wi:${detail.id}`,
    workitemId: detail.id,
  };
}

function normalizeRunDto(run: RunRecord): RunRecord {
  const userImages = Array.isArray(run.user_images) ? run.user_images : [];
  const userAttachments = Array.isArray(run.user_attachments) ? run.user_attachments : [];
  const runtimeRevision = Number(run.runtime_revision) || 0;
  const contextRevision = Number(run.context_revision) || 0;
  const verdictRevision = Number(run.verdict_revision) || 0;
  if (
    run.user_images === userImages &&
    run.user_attachments === userAttachments &&
    run.runtime_revision === runtimeRevision &&
    run.context_revision === contextRevision &&
    run.verdict_revision === verdictRevision
  ) {
    return run;
  }
  return {
    ...run,
    user_images: userImages,
    user_attachments: userAttachments,
    runtime_revision: runtimeRevision,
    context_revision: contextRevision,
    verdict_revision: verdictRevision,
  };
}

function mergeUploadDeltaLists<T extends { filename: string }>(
  prevAdds: T[] | undefined,
  prevRemoves: string[] | undefined,
  nextAdds: T[] | undefined,
  nextRemoves: string[] | undefined
): { adds?: T[]; removes?: string[] } {
  const removeSet = new Set<string>(prevRemoves || []);
  const addMap = new Map<string, T>();
  for (const item of prevAdds || []) {
    addMap.set(item.filename, item);
  }
  for (const fn of nextRemoves || []) {
    addMap.delete(fn);
    removeSet.add(fn);
  }
  for (const item of nextAdds || []) {
    removeSet.delete(item.filename);
    addMap.set(item.filename, item);
  }
  const adds = Array.from(addMap.values());
  const removes = Array.from(removeSet);
  return {
    ...(adds.length > 0 ? { adds } : {}),
    ...(removes.length > 0 ? { removes } : {}),
  };
}

function applyUploadDeltaToList<T extends { filename: string }>(
  base: T[],
  adds?: T[],
  removes?: string[]
): T[] {
  const removeSet = new Set(removes || []);
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of base) {
    if (removeSet.has(item.filename) || seen.has(item.filename)) continue;
    seen.add(item.filename);
    out.push(item);
  }
  for (const item of adds || []) {
    if (removeSet.has(item.filename) || seen.has(item.filename)) continue;
    seen.add(item.filename);
    out.push(item);
  }
  return out;
}

/**
 * Algebraic merger for queued `RunContextPatch` mutations on the same run:
 * - Preserves the original `base_user_notes` across sequential keystrokes before server confirmation.
 * - Composes `add_images`/`remove_image_filenames` and `add_attachments`/`remove_attachment_filenames`
 *   losslessly so concurrent tabs never overwrite each other's uploads or removals.
 */
export function mergeRunContextPatches(
  prev: RunContextPatch | undefined,
  next: RunContextPatch
): RunContextPatch {
  if (!prev) return { ...next };
  const merged: RunContextPatch = {};

  if (next.user_notes !== undefined) {
    merged.user_notes = next.user_notes;
    if (prev.base_user_notes !== undefined) {
      merged.base_user_notes = prev.base_user_notes;
    } else if (next.base_user_notes !== undefined) {
      merged.base_user_notes = next.base_user_notes;
    }
  } else if (prev.user_notes !== undefined) {
    merged.user_notes = prev.user_notes;
    if (prev.base_user_notes !== undefined) {
      merged.base_user_notes = prev.base_user_notes;
    }
  }

  if (next.user_images !== undefined) {
    merged.user_images = next.user_images;
  } else if (prev.user_images !== undefined) {
    merged.user_images = applyUploadDeltaToList(
      prev.user_images,
      next.add_images,
      next.remove_image_filenames
    );
  } else {
    const imgDelta = mergeUploadDeltaLists(
      prev.add_images,
      prev.remove_image_filenames,
      next.add_images,
      next.remove_image_filenames
    );
    if (imgDelta.adds) merged.add_images = imgDelta.adds;
    if (imgDelta.removes) merged.remove_image_filenames = imgDelta.removes;
  }

  if (next.user_attachments !== undefined) {
    merged.user_attachments = next.user_attachments;
  } else if (prev.user_attachments !== undefined) {
    merged.user_attachments = applyUploadDeltaToList(
      prev.user_attachments,
      next.add_attachments,
      next.remove_attachment_filenames
    );
  } else {
    const attDelta = mergeUploadDeltaLists(
      prev.add_attachments,
      prev.remove_attachment_filenames,
      next.add_attachments,
      next.remove_attachment_filenames
    );
    if (attDelta.adds) merged.add_attachments = attDelta.adds;
    if (attDelta.removes) merged.remove_attachment_filenames = attDelta.removes;
  }

  return merged;
}

export function stripNotesFromRunContextPatch(
  patch: RunContextPatch | undefined
): RunContextPatch | undefined {
  if (!patch) return undefined;
  const { user_notes: _n, base_user_notes: _b, ...rest } = patch;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * Pure display overlay: applies unconfirmed local optimistic edits (`writer.unsaved(id)`)
 * onto a confirmed server `RunRecord` WITHOUT altering `context_revision` or polluting the
 * confirmed server snapshot cache.
 */
export function applyUnsavedRunContext(
  confirmedRun: RunRecord,
  unsavedPatch?: RunContextPatch
): RunRecord {
  if (!unsavedPatch) return confirmedRun;
  const hasNotes = unsavedPatch.user_notes !== undefined;
  const hasImagesReplace = unsavedPatch.user_images !== undefined;
  const hasImagesDelta = Boolean(
    (unsavedPatch.add_images && unsavedPatch.add_images.length > 0) ||
      (unsavedPatch.remove_image_filenames && unsavedPatch.remove_image_filenames.length > 0)
  );
  const hasAttachmentsReplace = unsavedPatch.user_attachments !== undefined;
  const hasAttachmentsDelta = Boolean(
    (unsavedPatch.add_attachments && unsavedPatch.add_attachments.length > 0) ||
      (unsavedPatch.remove_attachment_filenames &&
        unsavedPatch.remove_attachment_filenames.length > 0)
  );
  if (
    !hasNotes &&
    !hasImagesReplace &&
    !hasImagesDelta &&
    !hasAttachmentsReplace &&
    !hasAttachmentsDelta
  ) {
    return confirmedRun;
  }
  const baseImgs = Array.isArray(confirmedRun.user_images) ? confirmedRun.user_images : [];
  const baseAtts = Array.isArray(confirmedRun.user_attachments)
    ? confirmedRun.user_attachments
    : [];
  return {
    ...confirmedRun,
    ...(hasNotes ? { user_notes: unsavedPatch.user_notes! } : {}),
    ...(hasImagesReplace
      ? { user_images: unsavedPatch.user_images! }
      : hasImagesDelta
        ? {
            user_images: applyUploadDeltaToList(
              baseImgs,
              unsavedPatch.add_images,
              unsavedPatch.remove_image_filenames
            ),
          }
        : {}),
    ...(hasAttachmentsReplace
      ? { user_attachments: unsavedPatch.user_attachments! }
      : hasAttachmentsDelta
        ? {
            user_attachments: applyUploadDeltaToList(
              baseAtts,
              unsavedPatch.add_attachments,
              unsavedPatch.remove_attachment_filenames
            ),
          }
        : {}),
  };
}

/**
 * 3-axis monotonic join over pure server-confirmed `RunRecord` snapshots for the SAME `run.id`.
 * NEVER receives or caches unconfirmed optimistic edits!
 *
 * - Runtime axis (`status`, `summary`, `synced_user_*`, `workspaces`, `worktree_path`, `updated_at`, `runtime_revision`):
 *   advances strictly by `(runtime_revision, updated_at)` — equal `(runtime_revision, updated_at)` NEVER regresses `prev`.
 * - Supplement draft axis (`user_notes`, `user_images`, `user_attachments`, `context_revision`):
 *   advances strictly by server-side `context_revision`.
 * - Verdict axis (`test_verdict`, `test_verdict_source`, `verdict_revision`):
 *   advances strictly by server-side `verdict_revision`.
 */
export function mergeConfirmedRunSnapshot(
  prevConfirmed: RunRecord | null | undefined,
  rawIncoming: RunRecord,
  opts?: { authoritativeSnapshot?: boolean }
): RunRecord {
  const incoming = normalizeRunDto(rawIncoming);
  if (!prevConfirmed) return incoming;
  const prev = normalizeRunDto(prevConfirmed);
  if (prev === incoming) return prev;

  const incomingRuntimeRev = Number(incoming.runtime_revision) || 0;
  const prevRuntimeRev = Number(prev.runtime_revision) || 0;
  const incomingCtxRev = Number(incoming.context_revision) || 0;
  const prevCtxRev = Number(prev.context_revision) || 0;
  const incomingVerdictRev = Number(incoming.verdict_revision) || 0;
  const prevVerdictRev = Number(prev.verdict_revision) || 0;

  const incomingRuntimeAhead =
    incomingRuntimeRev > prevRuntimeRev ||
    (incomingRuntimeRev === prevRuntimeRev && incoming.updated_at > prev.updated_at);
  const incomingRuntimeOlder =
    incomingRuntimeRev < prevRuntimeRev ||
    (incomingRuntimeRev === prevRuntimeRev && incoming.updated_at < prev.updated_at);
  const runtimeBase: RunRecord = incomingRuntimeAhead ? incoming : prev;

  const contextSource: RunRecord =
    incomingCtxRev > prevCtxRev
      ? incoming
      : incomingCtxRev < prevCtxRev
        ? prev
        : runtimeBase;
  const verdictSource: RunRecord =
    incomingVerdictRev > prevVerdictRev
      ? incoming
      : incomingVerdictRev < prevVerdictRev
        ? prev
        : runtimeBase;

  const isActiveRuntimeBase =
    runtimeBase.status === 'running' || runtimeBase.status === 'queued';
  const mergedRuntime = isActiveRuntimeBase
    ? pickFresherLiveRuntime(prev.runtime, incoming.runtime, {
        incomingRuntimeAhead,
        incomingRuntimeOlder,
        authoritativeSnapshot: opts?.authoritativeSnapshot,
      })
    : undefined;

  if (
    runtimeBase === prev &&
    contextSource === prev &&
    verdictSource === prev &&
    mergedRuntime === prev.runtime
  ) {
    return prev;
  }
  if (
    runtimeBase === incoming &&
    contextSource === incoming &&
    verdictSource === incoming &&
    mergedRuntime === incoming.runtime
  ) {
    return incoming;
  }

  const next: RunRecord = {
    ...runtimeBase,
    runtime_revision: Number(runtimeBase.runtime_revision) || 0,
    user_notes: contextSource.user_notes,
    user_images: contextSource.user_images,
    user_attachments: contextSource.user_attachments,
    context_revision: Number(contextSource.context_revision) || 0,
    test_verdict: verdictSource.test_verdict,
    test_verdict_source: verdictSource.test_verdict_source,
    verdict_revision: Number(verdictSource.verdict_revision) || 0,
  };
  if (mergedRuntime) {
    next.runtime = mergedRuntime;
  } else {
    delete next.runtime;
  }
  return next;
}

/**
 * Convenience wrapper for combining a previously confirmed snapshot (or partial context snapshot)
 * with an incoming server `RunRecord` and optional in-flight `unsavedPatch`.
 */
export function mergeIncomingRunWithLocalContext(
  prevContext:
    | RunRecord
    | RunContextSnapshot
    | Pick<RunRecord, 'user_notes' | 'user_images' | 'user_attachments' | 'context_revision'>
    | null
    | undefined,
  incomingRun: RunRecord,
  unsavedPatch?: RunContextPatch
): RunRecord {
  const normalizedIncoming = normalizeRunDto(incomingRun);
  let confirmed: RunRecord;
  if (prevContext && 'updated_at' in prevContext && typeof prevContext.updated_at === 'number') {
    confirmed = mergeConfirmedRunSnapshot(prevContext as RunRecord, normalizedIncoming);
  } else if (prevContext) {
    const incomingRev = Number(normalizedIncoming.context_revision) || 0;
    const prevRev = Number(prevContext.context_revision) || 0;
    confirmed =
      incomingRev < prevRev
        ? {
            ...normalizedIncoming,
            user_notes: prevContext.user_notes ?? '',
            user_images: Array.isArray(prevContext.user_images) ? prevContext.user_images : [],
            user_attachments: Array.isArray(prevContext.user_attachments)
              ? prevContext.user_attachments
              : [],
            context_revision: prevRev,
          }
        : normalizedIncoming;
  } else {
    confirmed = normalizedIncoming;
  }
  return applyUnsavedRunContext(confirmed, unsavedPatch);
}

function sortRunsNewestFirst(runs: RunRecord[]): RunRecord[] {
  return [...runs].sort((a, b) => {
    if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
    if (b.created_at !== a.created_at) return b.created_at - a.created_at;
    return b.id.localeCompare(a.id);
  });
}

/**
 * Upsert an incoming run into the currently open task's `taskRuns` list so sessions created in
 * another tab/window immediately transition a 0-run task into run-scoped mode.
 */
export function upsertTaskRunList(
  prev: RunRecord[],
  incoming: RunRecord,
  selectedWorkitemId: string | null
): RunRecord[] {
  if (!selectedWorkitemId || incoming.workitem_id !== selectedWorkitemId) {
    return prev;
  }
  if (prev.some((r) => r.id === incoming.id)) {
    return prev.map((r) => (r.id === incoming.id ? incoming : r));
  }
  return sortRunsNewestFirst([incoming, ...prev]);
}

/**
 * Reconcile the bounded global `allRuns` list from a `listRuns()` response without dropping runs
 * created or updated via SSE/mutations while the request was in flight.
 */
export function reconcileAllRunsSnapshot(params: {
  prevAllRuns: RunRecord[];
  mergedIncomingRuns: RunRecord[];
  rawIncomingIds: Set<string>;
  confirmedCache: Map<string, RunRecord>;
  deletedIds: Set<string>;
  observedAfterStartIds: Set<string>;
  overlayUnsaved?: (confirmed: RunRecord) => RunRecord;
}): RunRecord[] {
  const {
    prevAllRuns,
    mergedIncomingRuns,
    rawIncomingIds,
    confirmedCache,
    deletedIds,
    observedAfterStartIds,
    overlayUnsaved,
  } = params;
  const byId = new Map<string, RunRecord>();
  for (const r of mergedIncomingRuns) {
    if (!deletedIds.has(r.id)) {
      byId.set(r.id, r);
    }
  }
  for (const r of prevAllRuns) {
    if (deletedIds.has(r.id) || rawIncomingIds.has(r.id) || byId.has(r.id)) continue;
    if (!observedAfterStartIds.has(r.id)) continue;
    const confirmed = confirmedCache.get(r.id);
    const latest = confirmed ? (overlayUnsaved ? overlayUnsaved(confirmed) : confirmed) : r;
    byId.set(r.id, latest);
  }
  // Also preserve brand-new runs present in confirmedCache observed after fetch start even if not in prevAllRuns yet
  for (const id of observedAfterStartIds) {
    if (deletedIds.has(id) || rawIncomingIds.has(id) || byId.has(id)) continue;
    const confirmed = confirmedCache.get(id);
    if (confirmed) {
      byId.set(id, overlayUnsaved ? overlayUnsaved(confirmed) : confirmed);
    }
  }
  return sortRunsNewestFirst(Array.from(byId.values()));
}

/**
 * Reconcile the selected task's `taskRuns` from a refreshed `allRuns` snapshot:
 * updates existing entries and upserts any newly created runs for `selectedWorkitemId`,
 * while preserving older historical runs of that task outside the bounded global list.
 */
export function reconcileTaskRunsFromList(
  prevTaskRuns: RunRecord[],
  reconciledAllRuns: RunRecord[],
  selectedWorkitemId: string | null,
  deletedIds: Set<string>
): RunRecord[] {
  if (!selectedWorkitemId) return prevTaskRuns;
  const byId = new Map<string, RunRecord>();
  for (const r of prevTaskRuns) {
    if (!deletedIds.has(r.id) && r.workitem_id === selectedWorkitemId) {
      byId.set(r.id, r);
    }
  }
  let changed = byId.size !== prevTaskRuns.length;
  for (const r of reconciledAllRuns) {
    if (deletedIds.has(r.id) || r.workitem_id !== selectedWorkitemId) continue;
    if (byId.get(r.id) !== r) {
      byId.set(r.id, r);
      changed = true;
    }
  }
  if (!changed) return prevTaskRuns;
  return sortRunsNewestFirst(Array.from(byId.values()));
}

/**
 * Reconcile a task's `taskRuns` list from a `getWorkitemDetail(workitemId)` response without
 * dropping runs observed via SSE or mutations after the detail request started (e.g., a cross-tab
 * first session arriving before a stale 0-run detail response finishes).
 */
export function reconcileTaskDetailRuns(params: {
  workitemId: string;
  prevTaskRuns: RunRecord[];
  mergedIncomingRuns: RunRecord[];
  rawIncomingIds: Set<string>;
  confirmedCache: Map<string, RunRecord>;
  deletedIds: Set<string>;
  observedAfterStartIds: Set<string>;
  overlayUnsaved?: (confirmed: RunRecord) => RunRecord;
}): RunRecord[] {
  const {
    workitemId,
    prevTaskRuns,
    mergedIncomingRuns,
    rawIncomingIds,
    confirmedCache,
    deletedIds,
    observedAfterStartIds,
    overlayUnsaved,
  } = params;
  const byId = new Map<string, RunRecord>();
  for (const r of mergedIncomingRuns) {
    if (!deletedIds.has(r.id) && r.workitem_id === workitemId) {
      byId.set(r.id, r);
    }
  }
  for (const r of prevTaskRuns) {
    if (
      r.workitem_id !== workitemId ||
      deletedIds.has(r.id) ||
      rawIncomingIds.has(r.id) ||
      byId.has(r.id) ||
      !observedAfterStartIds.has(r.id)
    ) {
      continue;
    }
    const confirmed = confirmedCache.get(r.id);
    byId.set(r.id, confirmed ? (overlayUnsaved ? overlayUnsaved(confirmed) : confirmed) : r);
  }
  for (const id of observedAfterStartIds) {
    if (deletedIds.has(id) || rawIncomingIds.has(id) || byId.has(id)) continue;
    const confirmed = confirmedCache.get(id);
    if (confirmed && confirmed.workitem_id === workitemId) {
      byId.set(id, overlayUnsaved ? overlayUnsaved(confirmed) : confirmed);
    }
  }
  return sortRunsNewestFirst(Array.from(byId.values()));
}

/**
 * Reconcile `globalRunningIds` from a `listRuns()` response without resurrecting runs
 * that SSE already finished or dropping newly started runs not yet present in the stale list.
 */
export function reconcileActiveRunIds(params: {
  incomingActiveIds: string[];
  mergedRuns: RunRecord[];
  rawRunIds: Set<string>;
  prevActiveIds: string[];
  confirmedCache: Map<string, RunRecord>;
  deletedIds: Set<string>;
}): string[] {
  const { incomingActiveIds, mergedRuns, rawRunIds, prevActiveIds, confirmedCache, deletedIds } =
    params;
  const activeSet = new Set<string>();
  for (const id of incomingActiveIds) {
    if (deletedIds.has(id)) continue;
    const confirmed = confirmedCache.get(id);
    if (confirmed && confirmed.status !== 'running' && confirmed.status !== 'queued') continue;
    activeSet.add(id);
  }
  for (const r of mergedRuns) {
    if (deletedIds.has(r.id)) continue;
    if (r.status === 'running' || r.status === 'queued') {
      activeSet.add(r.id);
    } else {
      activeSet.delete(r.id);
    }
  }
  for (const id of prevActiveIds) {
    if (deletedIds.has(id) || rawRunIds.has(id)) continue;
    const confirmed = confirmedCache.get(id);
    if (confirmed && (confirmed.status === 'running' || confirmed.status === 'queued')) {
      activeSet.add(id);
    }
  }
  return Array.from(activeSet);
}

function parseSyncedFilenameSet(rawJson: string | null | undefined): Set<string> {
  if (!rawJson) return new Set();
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    const set = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim()) {
        set.add(item.trim());
      } else if (
        item &&
        typeof item === 'object' &&
        typeof (item as { filename?: unknown }).filename === 'string'
      ) {
        const fn = (item as { filename: string }).filename.trim();
        if (fn) set.add(fn);
      }
    }
    return set;
  } catch {
    return new Set();
  }
}

/**
 * Parity mirror of backend `computeWorkitemContextDelta(run)`.
 * Returns true whenever this specific run has unsynced notes, images, or attachments.
 */
export function hasPendingRunContextSync(run: RunRecord | null | undefined): boolean {
  if (!run) return false;
  const latestNotes = (run.user_notes || '').trim();
  const syncedNotes = (run.synced_user_notes ?? '').trim();
  if (latestNotes !== syncedNotes) return true;

  const images = Array.isArray(run.user_images) ? run.user_images : [];
  if (images.length > 0) {
    const syncedImgs = parseSyncedFilenameSet(run.synced_user_images);
    if (images.some((img) => !syncedImgs.has(img.filename))) return true;
  }

  const attachments = Array.isArray(run.user_attachments) ? run.user_attachments : [];
  if (attachments.length > 0) {
    const syncedAtts = parseSyncedFilenameSet(run.synced_user_attachments);
    if (attachments.some((att) => !syncedAtts.has(att.filename))) return true;
  }

  return false;
}

export function hasRunSupplementsClient(run: RunRecord | null | undefined): boolean {
  if (!run) return false;
  return Boolean(
    (run.user_notes || '').trim() ||
      (run.user_images?.length || 0) > 0 ||
      (run.user_attachments?.length || 0) > 0
  );
}

export function countSupplementsDraft(draft: RunSupplementsDraft): number {
  return (
    (draft.userNotes.trim() ? 1 : 0) +
    draft.userImages.length +
    draft.userAttachments.length
  );
}

export function extractRunSupplementsDraft(run: RunRecord | null | undefined): RunSupplementsDraft {
  if (!run) {
    return { userNotes: '', userImages: [], userAttachments: [] };
  }
  return {
    userNotes: run.user_notes || '',
    userImages: Array.isArray(run.user_images) ? run.user_images : [],
    userAttachments: Array.isArray(run.user_attachments) ? run.user_attachments : [],
  };
}

export interface QueueSnapshotRef {
  runId: string;
  queue: QueuedFollowupItem[];
}

function sameQueueOrder(a: QueuedFollowupItem[], b: QueuedFollowupItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id) return false;
  }
  return true;
}

/**
 * Reconcile a queue mutation's HTTP response against any newer SSE `queue_update` snapshot that
 * arrived while the HTTP request was in flight (e.g., an auto-dispatched follow-up already consumed
 * via SSE before the enqueue HTTP response returned).
 */
export function reconcileQueueMutationResponse(params: {
  runId: string;
  responseQueue: QueuedFollowupItem[];
  snapshotBeforeRequest: QueueSnapshotRef | null;
  latestSnapshot: QueueSnapshotRef | null;
}): { queue: QueuedFollowupItem[]; shouldResync: boolean } {
  const { runId, responseQueue, snapshotBeforeRequest, latestSnapshot } = params;
  if (
    latestSnapshot &&
    latestSnapshot.runId === runId &&
    latestSnapshot !== snapshotBeforeRequest &&
    !sameQueueOrder(latestSnapshot.queue, responseQueue)
  ) {
    return { queue: latestSnapshot.queue, shouldResync: true };
  }
  return { queue: responseQueue, shouldResync: false };
}
