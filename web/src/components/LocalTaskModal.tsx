import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { LocalTaskInput, WorkitemDetail } from '../types';

interface LocalTaskModalProps {
  initialTask?: WorkitemDetail;
  onClose: () => void;
  onSave: (input: LocalTaskInput) => Promise<void>;
}

const categories = { Task: '任务', Bug: '缺陷', Req: '需求' } as const;
const priorities = ['高', '中', '低'] as const;

export function LocalTaskModal({ initialTask, onClose, onSave }: LocalTaskModalProps) {
  const [subject, setSubject] = useState(initialTask?.subject ?? '');
  const [description, setDescription] = useState(initialTask?.descriptionMarkdown ?? '');
  const [category, setCategory] = useState<LocalTaskInput['category']>(
    initialTask?.category === 'Bug' || initialTask?.category === 'Req' ? initialTask.category : 'Task'
  );
  const [priority, setPriority] = useState<LocalTaskInput['priority']>(
    initialTask?.priority === '高' || initialTask?.priority === '低' ? initialTask.priority : '中'
  );
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const descriptionRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !saving) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

  const handleSubmit = async () => {
    if (saving || !subject.trim()) return;
    setSaving(true);
    setErr('');
    try {
      await onSave({ subject: subject.trim(), description, category, priority });
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  return (
    <div
      data-codeup-overlay="true"
      className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4"
      onClick={(e) => { if (!saving && e.target === e.currentTarget) onClose(); }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="local-task-title"
        className="w-full max-w-lg max-h-[92dvh] rounded-xl border border-[var(--line)] bg-[var(--surface-raised)] text-[var(--ink-primary)] shadow-2xl flex flex-col overflow-hidden"
        onSubmit={(e) => { e.preventDefault(); void handleSubmit(); }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            e.currentTarget.requestSubmit();
          } else if (e.target instanceof HTMLInputElement && e.target.type === 'text') {
            e.preventDefault();
            descriptionRef.current?.focus();
          }
        }}
      >
        <div className="px-4 sm:px-5 py-3 border-b border-[var(--line)] flex items-center justify-between shrink-0">
          <h2 id="local-task-title" className="text-[15px] font-semibold tracking-tight">
            {initialTask ? '编辑本地任务' : '新建本地任务'}
          </h2>
          <button type="button" aria-label="关闭" disabled={saving} onClick={onClose}
            className="p-1.5 rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-40">
            <X className="w-4 h-4" />
          </button>
        </div>
        <fieldset disabled={saving} className="min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs text-[var(--ink-secondary)]">
          <div className="grid grid-cols-[1.3fr_1fr] gap-3 sm:gap-5">
            <fieldset>
              <legend className="mb-1.5 font-medium">任务类型</legend>
              <div className="local-task-segments">
                {(Object.keys(categories) as LocalTaskInput['category'][]).map((key) => (
                  <button key={key} type="button" aria-pressed={key === category} onClick={() => setCategory(key)}>
                    {categories[key]}
                  </button>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend className="mb-1.5 font-medium">优先级</legend>
              <div className="local-task-segments">
                {priorities.map((value) => (
                  <button key={value} type="button" aria-pressed={value === priority} onClick={() => setPriority(value)}>
                    {value}
                  </button>
                ))}
              </div>
            </fieldset>
          </div>
          <label className="block font-medium">
            标题
            <input type="text" value={subject} maxLength={200} required autoFocus
              onChange={(e) => setSubject(e.target.value)}
              placeholder="例如：排查导出 CSV 中文乱码问题"
              className="wb-input block mt-1.5 w-full rounded-md px-3 py-2 text-[13px] font-normal" />
          </label>
          <label className="block font-medium">
            详细描述
            <textarea ref={descriptionRef} value={description} rows={6} maxLength={50000}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="补充预期行为、涉及页面或复现步骤，支持 Markdown"
              className="wb-input block mt-1.5 w-full rounded-md px-3 py-2 text-[13px] font-normal leading-relaxed resize-y" />
          </label>
          {err && <div role="alert" className="text-[var(--danger)]">{err}</div>}
        </fieldset>
        <div className="px-4 sm:px-5 py-3 border-t border-[var(--line)] flex flex-wrap items-center gap-2 shrink-0">
          <span className="mr-auto text-[11px] text-[var(--ink-muted)]">Ctrl / ⌘ + Enter 提交</span>
          <button type="button" disabled={saving} onClick={onClose} className="btn-secondary px-3 py-1.5 text-xs">取消</button>
          <button type="submit" disabled={saving || !subject.trim()} className="btn-primary px-3.5 py-1.5 text-xs">
            {saving ? '保存中…' : initialTask ? '保存修改' : '创建任务'}
          </button>
        </div>
      </form>
    </div>
  );
}
