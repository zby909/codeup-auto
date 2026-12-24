import type { WorkitemPrefs } from '../types';

export type PrefsPatch = Partial<WorkitemPrefs> & { updateLastUsed?: boolean };

interface PatchWriteEntry<TPatch extends object> {
  generation: number;
  active?: TPatch;
  pending?: TPatch;
  saving?: Promise<void>;
  backgroundRetryCount: number;
}

export interface SerializedPatchWriter<TPatch extends object> {
  flush: (id: string) => Promise<void>;
  write: (id: string, patch: TPatch) => Promise<void>;
  unsaved: (id: string) => TPatch;
  discard: (id: string) => void;
}

export interface PatchWriterOptions<TPatch extends object = Record<string, unknown>, TResult = unknown> {
  errorLabel?: string;
  /**
   * Custom algebraic patch merger (e.g. for additive/removal deltas and preserving baseline fields).
   * Defaults to shallow `Object.assign({}, prev, next)`.
   */
  mergePatches?: (prev: TPatch | undefined, next: TPatch) => TPatch;
  /**
   * Runs strictly AFTER `entry.active` is cleared for the completed save (and ONLY if
   * the entity was not discarded mid-flight), so `writer.unsaved(id)` only contains
   * newer edits queued while the save was in flight.
   */
  onSaved?: (id: string, result: TResult) => void;
  /**
   * Optional error hook (e.g. HTTP 409 optimistic conflict handler).
   * - Return `undefined` to use the default retry-retain behavior (`merge(failed, pending)`).
   * - Return `{ replacePending, afterReplace, retryReplacedPending }` to atomically replace
   *   `entry.pending` BEFORE running `afterReplace`. When `retryReplacedPending` is true and
   *   `replacePending` is defined, a single serialized follow-up flush is scheduled asynchronously
   *   so non-conflicting deltas (e.g., images/attachments queued before 409) persist immediately.
   */
  onError?: (
    id: string,
    error: unknown,
    failedPatch: TPatch,
    newerPending: TPatch | undefined
  ) =>
    | {
        replacePending: TPatch | undefined;
        afterReplace?: () => void;
        retryReplacedPending?: boolean;
      }
    | undefined;
  /**
   * Maximum automatic follow-up flushes allowed via `retryReplacedPending` per continuous
   * error chain before requiring explicit user/caller retry (default `1`).
   */
  maxBackgroundRetries?: number;
  /**
   * Called if a follow-up flush scheduled via `retryReplacedPending` fails.
   */
  onBackgroundError?: (id: string, error: unknown) => void;
}

// Keep writes ordered within each entity (workitem or run). A follow-up, review, or retest
// can wait for writes already started by blur, a quick prompt, or an attachment change.
// Calling `discard(id)` cancels queued retries and ignores late results after entity deletion.
export function createPatchWriter<TPatch extends object, TResult = unknown>(
  save: (id: string, patch: TPatch) => Promise<TResult>,
  errorLabelOrOpts: string | PatchWriterOptions<TPatch, TResult> = '保存失败'
): SerializedPatchWriter<TPatch> {
  const opts: PatchWriterOptions<TPatch, TResult> =
    typeof errorLabelOrOpts === 'string'
      ? { errorLabel: errorLabelOrOpts }
      : errorLabelOrOpts;
  const errorLabel = opts.errorLabel || '保存失败';
  const maxBackgroundRetries = Math.max(0, opts.maxBackgroundRetries ?? 1);
  const merge =
    opts.mergePatches ||
    ((prev: TPatch | undefined, next: TPatch) => Object.assign({}, prev, next) as TPatch);
  const writes = new Map<string, PatchWriteEntry<TPatch>>();

  function flush(id: string): Promise<void> {
    const entry = writes.get(id);
    if (!entry) return Promise.resolve();
    if (entry.saving) return entry.saving;
    const gen = entry.generation;
    entry.saving = Promise.resolve().then(async () => {
      while (entry.pending && writes.get(id) === entry && entry.generation === gen) {
        entry.active = entry.pending;
        entry.pending = undefined;
        try {
          const result = await save(id, entry.active);
          if (writes.get(id) !== entry || entry.generation !== gen) return;
          entry.active = undefined;
          entry.backgroundRetryCount = 0;
          opts.onSaved?.(id, result);
        } catch (error) {
          if (writes.get(id) !== entry || entry.generation !== gen) return;
          const failedPatch = entry.active!;
          const newerPending = entry.pending;
          entry.active = undefined;
          entry.saving = undefined;
          const handled = opts.onError
            ? opts.onError(id, error, failedPatch, newerPending)
            : undefined;
          if (handled) {
            entry.pending = handled.replacePending;
            if (!entry.pending && writes.get(id) === entry && entry.generation === gen) {
              writes.delete(id);
            }
            handled.afterReplace?.();
            if (
              handled.retryReplacedPending &&
              entry.pending &&
              entry.backgroundRetryCount < maxBackgroundRetries &&
              writes.get(id) === entry &&
              entry.generation === gen
            ) {
              entry.backgroundRetryCount += 1;
              queueMicrotask(() => {
                if (
                  writes.get(id) === entry &&
                  entry.generation === gen &&
                  entry.pending &&
                  !entry.saving
                ) {
                  void flush(id).catch((followErr) => {
                    opts.onBackgroundError?.(id, followErr);
                  });
                }
              });
            }
          } else {
            // Retain failed fields for retry, with newer edits taking precedence.
            entry.pending = newerPending ? merge(failedPatch, newerPending) : failedPatch;
          }
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`${errorLabel}（${id}），请重试。原因：${reason}`);
        }
      }
      if (writes.get(id) === entry && entry.generation === gen) {
        writes.delete(id);
      }
    });
    return entry.saving;
  }

  return {
    flush,
    write(id: string, patch: TPatch) {
      const entry = writes.get(id) ?? { generation: 0, backgroundRetryCount: 0 };
      entry.backgroundRetryCount = 0;
      entry.pending = entry.pending ? merge(entry.pending, patch) : patch;
      writes.set(id, entry);
      return flush(id);
    },
    unsaved(id: string): TPatch {
      const entry = writes.get(id);
      if (entry?.active && entry?.pending) return merge(entry.active, entry.pending);
      if (entry?.active) return merge(undefined, entry.active);
      if (entry?.pending) return merge(undefined, entry.pending);
      return {} as TPatch;
    },
    discard(id: string) {
      const entry = writes.get(id);
      if (entry) {
        entry.generation += 1;
        entry.active = undefined;
        entry.pending = undefined;
        entry.saving = undefined;
      }
      writes.delete(id);
    },
  };
}

export function createPrefsWriter(save: (id: string, patch: PrefsPatch) => Promise<unknown>) {
  return createPatchWriter<PrefsPatch>(save, '任务设置或补充要求保存失败');
}

export function mergePrefs(prev: WorkitemPrefs | null, patch: PrefsPatch): WorkitemPrefs {
  return {
    repo_id: '',
    base_branch: '',
    workspace_mode: 'worktree',
    runner: '',
    model: '',
    effort: '',
    permission_mode: '',
    user_notes: '',
    user_images: [],
    user_attachments: [],
    ...prev,
    ...patch,
  };
}
