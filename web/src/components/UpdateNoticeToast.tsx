import { memo } from 'react';
import { ArrowUpCircle, Package, Sparkles, X } from 'lucide-react';
import type { UpdateCheckResult } from '../types';
import { getFirstLineSummary } from '../utils/updateNotification';

interface UpdateNoticeToastProps {
  updateInfo: UpdateCheckResult;
  onOpenUpdateModal: () => void;
  onSnooze: () => void;
  onDismissVersion: () => void;
}

export const UpdateNoticeToast = memo(function UpdateNoticeToast({
  updateInfo,
  onOpenUpdateModal,
  onSnooze,
  onDismissVersion,
}: UpdateNoticeToastProps) {
  const curVer = (updateInfo.currentVersion || '').trim().replace(/^v/i, '');
  const latestVer = (updateInfo.latestVersion || '').trim().replace(/^v/i, '');
  const hasNewerSemver = Boolean(latestVer && latestVer !== curVer);
  const commitSummary = getFirstLineSummary(
    updateInfo.latestCommitMessage || updateInfo.commits?.[0]?.message,
    110
  );

  return (
    <div
      data-testid="update-notice-toast"
      role="status"
      aria-live="polite"
      className="pointer-events-auto rounded-xl shadow-xl p-3.5 animate-panel-enter space-y-2.5"
      style={{
        backgroundColor: 'var(--surface-raised)',
        border: '1px solid var(--accent-border)',
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2.5 min-w-0">
          <span
            className="w-7 h-7 rounded-lg inline-flex items-center justify-center shrink-0 mt-0.5"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
              border: '1px solid var(--accent-border)',
            }}
          >
            <ArrowUpCircle className="w-4 h-4" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span
                className="text-[12.5px] font-semibold leading-snug"
                style={{ color: 'var(--ink-primary)' }}
              >
                {hasNewerSemver
                  ? `发现新版本 v${latestVer}`
                  : `发现新更新${updateInfo.latestCommitShort ? ` (${updateInfo.latestCommitShort})` : ''}`}
              </span>
              {updateInfo.prebuiltReady && (
                <span
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.25 rounded text-[10px] font-medium shrink-0"
                  style={{
                    backgroundColor: 'var(--success-soft)',
                    color: 'var(--success)',
                    border: '1px solid var(--success-border)',
                  }}
                >
                  <Package className="w-2.5 h-2.5" />
                  <span>秒更</span>
                </span>
              )}
            </div>
            <div
              className="text-[11px] font-mono tabular-nums flex items-center gap-1.5 flex-wrap"
              style={{ color: 'var(--ink-muted)' }}
            >
              {hasNewerSemver && curVer ? (
                <span>
                  v{curVer} → v{latestVer}
                </span>
              ) : curVer ? (
                <span>当前 v{curVer}</span>
              ) : null}
              {updateInfo.behindCount > 0 && (
                <>
                  <span>·</span>
                  <span>领先 {updateInfo.behindCount} 个提交</span>
                </>
              )}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={onSnooze}
          className="p-1 -mr-1 -mt-1 rounded-md transition cursor-pointer hover:bg-[var(--surface-hover)] shrink-0"
          style={{ color: 'var(--ink-muted)' }}
          aria-label="本次稍后提醒"
          title="本次稍后提醒"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {commitSummary && (
        <div
          className="text-[11.5px] leading-relaxed line-clamp-2 rounded-lg px-2.5 py-1.5 break-words"
          style={{
            backgroundColor: 'var(--surface-subtle)',
            color: 'var(--ink-secondary)',
          }}
          title={commitSummary}
        >
          {commitSummary}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <button
          type="button"
          data-testid="update-notice-dismiss-btn"
          onClick={onDismissVersion}
          className="text-[11.5px] font-medium px-2 py-1 rounded-md transition cursor-pointer hover:bg-[var(--surface-hover)]"
          style={{ color: 'var(--ink-muted)' }}
        >
          忽略此版本
        </button>
        <button
          type="button"
          data-testid="update-notice-open-btn"
          onClick={onOpenUpdateModal}
          className="btn-primary h-7 px-3 text-[11.5px] shrink-0"
        >
          <Sparkles className="w-3 h-3" />
          <span>查看并更新</span>
        </button>
      </div>
    </div>
  );
});
