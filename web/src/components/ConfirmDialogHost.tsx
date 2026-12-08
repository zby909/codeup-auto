import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, HelpCircle, X } from 'lucide-react';

export type ConfirmDialogTone = 'default' | 'warning' | 'danger';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: ConfirmDialogTone;
}

interface PendingConfirmRequest {
  options: ConfirmDialogOptions;
  resolve: (accepted: boolean) => void;
}

type QueueListener = (current: PendingConfirmRequest | null) => void;

const dialogQueue: PendingConfirmRequest[] = [];
const listeners = new Set<QueueListener>();

function notifyListeners() {
  const head = dialogQueue[0] || null;
  for (const fn of listeners) {
    fn(head);
  }
}

/**
 * Promise-based in-app UI confirmation dialog (replaces browser `window.confirm`).
 * Requests are queued cleanly so sequential prompts never clobber one another.
 */
export function confirmDialog(options: ConfirmDialogOptions | string): Promise<boolean> {
  const normalized: ConfirmDialogOptions =
    typeof options === 'string'
      ? { title: '请确认操作', message: options, tone: 'default' }
      : options;

  return new Promise<boolean>((resolve) => {
    dialogQueue.push({ options: normalized, resolve });
    if (dialogQueue.length === 1) {
      notifyListeners();
    }
  });
}

function settleCurrentDialog(accepted: boolean) {
  const current = dialogQueue.shift();
  if (current) {
    current.resolve(accepted);
  }
  notifyListeners();
}

export function ConfirmDialogHost() {
  const [current, setCurrent] = useState<PendingConfirmRequest | null>(() => dialogQueue[0] || null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(dialogQueue[0] || null);
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);

  useEffect(() => {
    if (!current) return;
    // Focus cancel by default on destructive dialogs to avoid accidental Enter deletes
    const timer = window.setTimeout(() => {
      if (current.options.tone === 'danger') {
        cancelBtnRef.current?.focus();
      } else {
        confirmBtnRef.current?.focus();
      }
    }, 10);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        settleCurrentDialog(false);
      }
    };
    // Capture phase so Escape closes ONLY this confirm dialog, not underlying modals
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [current]);

  if (!current || typeof document === 'undefined') return null;

  const {
    title,
    message,
    confirmLabel = '确认',
    cancelLabel = '取消',
    tone = 'default',
  } = current.options;

  const iconWrapCls =
    tone === 'danger'
      ? 'bg-rose-50 border-rose-200 text-rose-600'
      : tone === 'warning'
        ? 'bg-amber-50 border-amber-200 text-amber-600'
        : 'bg-[#F4F4F5] border-[#E4E4E7] text-[#18181B]';

  const confirmBtnCls =
    tone === 'danger'
      ? 'inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-md bg-rose-600 hover:bg-rose-700 active:bg-rose-800 border border-rose-600 text-xs font-medium text-white cursor-pointer transition'
      : tone === 'warning'
        ? 'inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-md bg-amber-600 hover:bg-amber-700 active:bg-amber-800 border border-amber-600 text-xs font-medium text-white cursor-pointer transition'
        : 'btn-primary px-3.5 py-1.5 text-xs';

  return createPortal(
    <div
      data-codeup-overlay="true"
      data-testid="ui-confirm-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ui-confirm-dialog-title"
      className="fixed inset-0 z-[90] bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={() => settleCurrentDialog(false)}
    >
      <div
        className="animate-panel-enter w-full max-w-[440px] rounded-xl border border-[#E4E4E7] bg-white shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 pt-4 pb-3 flex items-start gap-3">
          <div
            className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 mt-0.5 ${iconWrapCls}`}
          >
            {tone === 'default' ? (
              <HelpCircle className="w-4 h-4" />
            ) : (
              <AlertTriangle className="w-4 h-4" />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-start justify-between gap-2">
              <h3
                id="ui-confirm-dialog-title"
                className="text-sm font-semibold text-[#111113] leading-snug"
              >
                {title}
              </h3>
              <button
                type="button"
                onClick={() => settleCurrentDialog(false)}
                className="p-1 -mr-1 -mt-0.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer transition shrink-0"
                aria-label="关闭弹窗"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="text-[12.5px] leading-relaxed text-[#52525B] whitespace-pre-wrap break-words max-h-[52vh] overflow-y-auto pr-1">
              {message}
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-[#E4E4E7] bg-[#FAFAFA] flex items-center justify-end gap-2">
          <button
            ref={cancelBtnRef}
            type="button"
            onClick={() => settleCurrentDialog(false)}
            className="btn-secondary px-3.5 py-1.5 text-xs"
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            onClick={() => settleCurrentDialog(true)}
            className={confirmBtnCls}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
