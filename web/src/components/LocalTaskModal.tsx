import { useEffect, useState } from 'react';
import { X } from 'lucide-react';

interface LocalTaskModalProps {
  open: boolean;
  onClose: () => void;
  onCreate: (subject: string, description: string, category: string) => Promise<void>;
}

export function LocalTaskModal({ open, onClose, onCreate }: LocalTaskModalProps) {
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('Task');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (open) setErr('');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, saving]);

  if (!open) return null;

  const handleCloseSafe = () => {
    if (!saving) onClose();
  };

  const handleSubmit = async () => {
    if (!subject.trim()) return;
    setSaving(true);
    setErr('');
    try {
      await onCreate(subject.trim(), description.trim(), category);
      setSubject('');
      setDescription('');
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-codeup-overlay="true"
      className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4"
      onClick={handleCloseSafe}
    >
      <div
        className="w-full max-w-lg max-h-[92dvh] rounded-xl border border-[#E4E4E7] bg-white shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 sm:px-5 py-3.5 border-b border-[#E4E4E7] bg-white flex items-center justify-between shrink-0">
          <div className="text-[15px] font-semibold tracking-[-0.015em] text-[#111113]">
            新建本地研发任务
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={handleCloseSafe}
            className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer disabled:opacity-40 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-3.5">
          <div>
            <label className="block text-[11.5px] font-medium text-[#52525B] mb-1.5">任务类型</label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="w-full bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-3 py-2 text-xs text-[#111113] focus:outline-none focus:border-[#18181B] focus:bg-white transition cursor-pointer"
            >
              <option value="Task">任务</option>
              <option value="Bug">缺陷</option>
              <option value="Req">需求</option>
            </select>
          </div>

          <div>
            <label className="block text-[11.5px] font-medium text-[#52525B] mb-1.5">标题</label>
            <input
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="例如：排查导出 CSV 中文乱码问题"
              className="w-full bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-3 py-2 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B] focus:bg-white transition"
              autoFocus
            />
          </div>

          <div>
            <label className="block text-[11.5px] font-medium text-[#52525B] mb-1.5">详细描述</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={4}
              placeholder="补充预期行为、涉及页面或复现步骤..."
              className="w-full bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-3 py-2 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B] focus:bg-white transition"
            />
          </div>

          {err && <div className="text-xs text-rose-600">{err}</div>}
        </div>

        <div className="px-4 sm:px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:py-3 border-t border-[#F0F0F2] bg-[#FAFAFA] flex justify-end gap-2 shrink-0">
          <button
            type="button"
            disabled={saving}
            onClick={handleCloseSafe}
            className="px-3 py-1.5 rounded-md text-xs font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#ECECEF] cursor-pointer disabled:opacity-40 transition"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving || !subject.trim()}
            onClick={() => void handleSubmit()}
            className="btn-primary px-3.5 py-1.5 text-xs"
          >
            {saving ? '创建中...' : '创建任务'}
          </button>
        </div>
      </div>
    </div>
  );
}
