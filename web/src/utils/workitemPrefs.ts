import type { WorkitemPrefs } from '../types';

export type PrefsPatch = Partial<WorkitemPrefs> & { updateLastUsed?: boolean };

interface PatchWriteEntry<TPatch extends object> {
  generation: number;
  active?: TPatch;
  pending?: TPatch;
  saving?: Promise<void>;
}

export interface SerializedPatchWriter<TPatch extends object> {
  flush: (id: string) => Promise<void>;
  write: (id: string, patch: TPatch) => Promise<void>;
  unsaved: (id: string) => TPatch;
  discard: (id: string) => void;
}

export interface PatchWriterOptions<TResult = unknown> {
  errorLabel?: string;
  /**
   * Runs strictly AFTER `entry.active` is cleared for the completed save (and ONLY if
   * the entity was not discarded mid-flight), so `writer.unsaved(id)` only contains
   * newer edits queued while the save was in flight.
   */
  onSaved?: (id: string, result: TResult) => void;
}

// Keep writes ordered within each entity (workitem or run). A follow-up, review, or retest
// can wait for writes already started by blur, a quick prompt, or an attachment change.
// Calling `discard(id)` cancels queued retries and ignores late results after entity deletion.
export function createPatchWriter<TPatch extends object, TResult = unknown>(
  save: (id: string, patch: TPatch) => Promise<TResult>,
  errorLabelOrOpts: string | PatchWriterOptions<TResult> = '保存失败'
): SerializedPatchWriter<TPatch> {
  const opts: PatchWriterOptions<TResult> =
    typeof errorLabelOrOpts === 'string'
      ? { errorLabel: errorLabelOrOpts }
      : errorLabelOrOpts;
  const errorLabel = opts.errorLabel || '保存失败';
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
          opts.onSaved?.(id, result);
        } catch (error) {
          if (writes.get(id) !== entry || entry.generation !== gen) return;
          // Retain failed fields for retry, with newer edits taking precedence.
          entry.pending = Object.assign({}, entry.active, entry.pending);
          entry.active = undefined;
          entry.saving = undefined;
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
      const entry = writes.get(id) ?? { generation: 0 };
      entry.pending = Object.assign({}, entry.pending, patch);
      writes.set(id, entry);
      return flush(id);
    },
    unsaved(id: string): TPatch {
      const entry = writes.get(id);
      return Object.assign({}, entry?.active, entry?.pending) as TPatch;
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
