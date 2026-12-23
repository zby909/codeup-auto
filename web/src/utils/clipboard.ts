/**
 * Copy text to clipboard safely across both HTTPS / localhost (Clipboard API)
 * and non-HTTPS LAN / FRP HTTP contexts (execCommand fallback).
 */
export async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/**
 * Convert a raw Markdown/file URL path (e.g. `file:///C:/Users/a/My%20Shot.png?v=1#L42`)
 * into a clean OS-friendly local path for display & clipboard copy without guessing relative roots.
 * Aligned with backend `parseLocalFileHref()`: strips raw `#hash` and `?query` BEFORE
 * single percent-decoding (preserving `%23` -> `#` in real filenames), then strips `:line[:col]`.
 */
export function formatLocalPathForCopy(rawPath: string): string {
  let s = (rawPath || '').trim();
  if (!s) return '';

  // Strip raw URL hash & query BEFORE percent-decoding so `%23` in filenames survives as `#`
  const hashIdx = s.indexOf('#');
  if (hashIdx >= 0) {
    s = s.slice(0, hashIdx);
  }
  const qIdx = s.indexOf('?');
  if (qIdx >= 0) {
    s = s.slice(0, qIdx);
  }

  const isFileUrl = /^file:\/\//i.test(s);
  if (isFileUrl) {
    s = s.replace(/^file:\/\/(?:localhost)?/i, '');
  }

  // Decode percent-encoding once for file:// URLs or encoded local paths (ignoring malformed % sequences)
  if (isFileUrl || /%[0-9a-fA-F]{2}/.test(s)) {
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw string
    }
  }

  // Strip leading slash before Windows drive letter (`/C:/...` -> `C:/...`)
  if (/^\/+[A-Za-z]:[\\/]/.test(s)) {
    s = s.replace(/^\/+/, '');
  }

  // Strip trailing :line or :line:col while preserving Windows drive letter (e.g. `D:`)
  const lineColMatch = s.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (lineColMatch && lineColMatch[1] && !/^[A-Za-z]$/.test(lineColMatch[1])) {
    s = lineColMatch[1];
  }

  s = s.trim();
  // Format Windows drive paths with backslashes for Explorer / Run dialog convenience
  if (/^[A-Za-z]:[\\/]/.test(s)) {
    return s.replace(/\//g, '\\');
  }
  return s;
}
