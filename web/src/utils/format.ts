export const DOC_ACCEPT =
  '.html,.htm,.mhtml,.mht,.md,.txt,.json,.yaml,.yml,.csv,.sql,.xml,.log';

export function formatBytes(
  bytes?: number,
  opts?: { emptyWhenZero?: boolean; kbDecimals?: number; mbDecimals?: number }
): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return opts?.emptyWhenZero ? '' : '0 B';
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const d = opts?.kbDecimals ?? 1;
    return d === 0
      ? `${Math.max(1, Math.round(bytes / 1024))} KB`
      : `${(bytes / 1024).toFixed(d)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    const d = opts?.mbDecimals ?? 1;
    return `${(bytes / (1024 * 1024)).toFixed(d)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function parseJsonMeta(raw?: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Extract a single crisp avatar character that never wraps or overflows a compact circular badge.
 * - Strips trailing parenthetical labels like "Alex (演示模式)" -> "A"
 * - Keeps idiomatic single CJK character ("张宝艺" -> "艺", "系统" -> "系", "我" -> "我")
 * - Uses uppercased first letter/digit for Latin names
 */
export function formatAvatarInitial(name?: string | null, fallback = '?'): string {
  const cleaned = String(name || '')
    .replace(/\s*[（(][^）)]*[）)]\s*$/g, '')
    .trim();
  if (!cleaned) return fallback;
  if (cleaned === '系统') return '系';
  const cjkMatches = cleaned.match(/[\u3400-\u9fff]/g);
  if (cjkMatches && cjkMatches.length > 0) {
    return cjkMatches[cjkMatches.length - 1];
  }
  const latin = cleaned.match(/[A-Za-z0-9]/);
  if (latin) return latin[0].toUpperCase();
  return Array.from(cleaned)[0] || fallback;
}
