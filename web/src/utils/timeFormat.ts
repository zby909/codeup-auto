function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toValidDate(ts?: number): Date | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Format timestamp as `YYYY-MM-DD HH:mm` (e.g. `2026-12-15 14:32`). */
export function formatDateTime(ts?: number): string {
  const d = toValidDate(ts);
  if (!d) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Format timestamp as `YYYY-MM-DD HH:mm:ss` for tooltips. */
export function formatDateTimeFull(ts?: number): string {
  const d = toValidDate(ts);
  if (!d) return '';
  return `${formatDateTime(ts)}:${pad2(d.getSeconds())}`;
}

/** Compact date for sidebar cards: `今天 HH:mm`, `MM-DD` (same year), or `YYYY-MM-DD`. */
export function formatCompactDate(ts?: number): string {
  const d = toValidDate(ts);
  if (!d) return '';
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `今天 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Tooltip text combining creation and last-update timestamps when available. */
export function formatItemTimestampsTooltip(createdAt?: number, updatedAt?: number): string {
  const parts: string[] = [];
  const createdStr = formatDateTimeFull(createdAt);
  const updatedStr = formatDateTimeFull(updatedAt);
  if (createdStr) parts.push(`创建：${createdStr}`);
  if (updatedStr && (!createdAt || !updatedAt || Math.abs(updatedAt - createdAt) >= 60_000)) {
    parts.push(`更新：${updatedStr}`);
  }
  return parts.join('\n');
}
