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
