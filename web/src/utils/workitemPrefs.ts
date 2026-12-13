import type { WorkitemPrefs } from '../types';

export type PrefsPatch = Partial<WorkitemPrefs> & { updateLastUsed?: boolean };

interface PrefsWrite {
  active?: PrefsPatch;
  pending?: PrefsPatch;
  saving?: Promise<void>;
}

// Keep writes ordered within each task. A follow-up or review must also wait for
// writes already started by blur, a quick prompt or an attachment change.
export function createPrefsWriter(save: (id: string, patch: PrefsPatch) => Promise<unknown>) {
  const writes = new Map<string, PrefsWrite>();

  function flush(id: string): Promise<void> {
    const entry = writes.get(id);
    if (!entry) return Promise.resolve();
    if (entry.saving) return entry.saving;
    entry.saving = Promise.resolve().then(async () => {
      while (entry.pending) {
        entry.active = entry.pending;
        entry.pending = undefined;
        try {
          await save(id, entry.active);
          entry.active = undefined;
        } catch (error) {
          // Retain failed fields for retry, with newer edits taking precedence.
          entry.pending = Object.assign({}, entry.active, entry.pending);
          entry.active = undefined;
          entry.saving = undefined;
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`任务设置或补充要求保存失败（${id}），请重试。原因：${reason}`);
        }
      }
      writes.delete(id);
    });
    return entry.saving;
  }

  return {
    flush,
    write(id: string, patch: PrefsPatch) {
      const entry = writes.get(id) ?? {};
      entry.pending = { ...entry.pending, ...patch };
      writes.set(id, entry);
      return flush(id);
    },
    unsaved(id: string): PrefsPatch {
      const entry = writes.get(id);
      return { ...entry?.active, ...entry?.pending };
    },
  };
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
