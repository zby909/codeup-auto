import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare, UPLOADS_DIR } from '../config.js';
import { getVerifiedManagedDirRoot } from '../run-assets.js';

export const SAFE_IMAGE_UPLOAD_RE = /^[a-zA-Z0-9_-]+\.(png|jpg|jpeg|gif|webp)$/i;
export const SAFE_ATTACHMENT_UPLOAD_RE =
  /^[a-zA-Z0-9_-]+\.(html|htm|mhtml|mht|md|txt|json|yaml|yml|csv|sql|xml|log)$/i;

export interface UploadedImageMeta {
  filename: string;
  name: string;
  size: number;
  url: string;
}

export interface UploadedAttachmentMeta {
  filename: string;
  name: string;
  ext: string;
  size: number;
  charCount: number;
  warning?: string;
}

export interface ResolvedRunSupplements {
  userNotes: string;
  userImages: UploadedImageMeta[];
  userAttachments: UploadedAttachmentMeta[];
  imageFilenames: string[];
  attachmentFilenames: string[];
}

/**
 * Live-verifies (never cached!) that `UPLOADS_DIR` is a real non-symlink directory and that
 * `fullPath` is a regular non-symlink file directly inside that verified root.
 */
export function isManagedRegularUploadFile(fullPath: string): boolean {
  try {
    const verifiedRoot = getVerifiedManagedDirRoot(UPLOADS_DIR, '上传素材目录');
    if (!verifiedRoot) return false;
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const realFile = fs.realpathSync(fullPath);
    return normalizePathForCompare(path.dirname(realFile)) === normalizePathForCompare(verifiedRoot);
  } catch {
    return false;
  }
}

export function resolveSafeImageUploadPath(filename: string): string | null {
  const clean = filename.trim();
  if (!SAFE_IMAGE_UPLOAD_RE.test(clean)) return null;
  const verifiedRoot = getVerifiedManagedDirRoot(UPLOADS_DIR, '上传素材目录');
  if (!verifiedRoot) return null;
  const full = path.join(verifiedRoot, clean);
  if (!isManagedRegularUploadFile(full)) return null;
  return full;
}

export function resolveSafeAttachmentUploadPath(filename: string): string | null {
  const clean = filename.trim();
  if (!SAFE_ATTACHMENT_UPLOAD_RE.test(clean)) return null;
  const verifiedRoot = getVerifiedManagedDirRoot(UPLOADS_DIR, '上传素材目录');
  if (!verifiedRoot) return null;
  const full = path.join(verifiedRoot, clean);
  if (!isManagedRegularUploadFile(full)) return null;
  return full;
}

export function resolveSafeAnyUploadPath(filename: string): string | null {
  return resolveSafeImageUploadPath(filename) || resolveSafeAttachmentUploadPath(filename);
}

/**
 * Extract raw filename strings from a stored JSON array column (supporting both
 * string arrays `["a.png"]` and object arrays `[{ filename: "a.png", ... }]`).
 * Pure JSON parse — zero filesystem I/O.
 */
export function extractFilenamesFromUploadJson(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed === '[]') return [];
  try {
    const arr = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const item of arr) {
      if (typeof item === 'string') {
        const fn = item.trim();
        if (fn) out.push(fn);
      } else if (
        item &&
        typeof item === 'object' &&
        typeof (item as { filename?: unknown }).filename === 'string'
      ) {
        const fn = ((item as { filename: string }).filename || '').trim();
        if (fn) out.push(fn);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function readLightweightAttachmentSidecar(
  rawPath: string
): { name?: string; ext?: string; size?: number; charCount?: number } | null {
  const metaPath = `${rawPath}.meta.json`;
  if (!isManagedRegularUploadFile(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      name?: unknown;
      ext?: unknown;
      size?: unknown;
      charCount?: unknown;
    };
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined,
      ext: typeof parsed.ext === 'string' && parsed.ext.trim() ? parsed.ext.trim() : undefined,
      size: typeof parsed.size === 'number' && Number.isFinite(parsed.size) ? parsed.size : undefined,
      charCount:
        typeof parsed.charCount === 'number' && Number.isFinite(parsed.charCount)
          ? parsed.charCount
          : undefined,
    };
  } catch {
    return null;
  }
}

function badRequest(message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: 400 });
}

function extractRawUploadItem(
  item: unknown,
  label: string
): {
  filename: string;
  name?: string;
  ext?: string;
  size?: number;
  charCount?: number;
  warning?: string;
} | null {
  if (typeof item === 'string') {
    const fn = item.trim();
    if (!fn) return null;
    return { filename: fn };
  }
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const obj = item as Record<string, unknown>;
    if (typeof obj.filename !== 'string' || !obj.filename.trim()) {
      return null;
    }
    return {
      filename: obj.filename.trim(),
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 260) : undefined,
      ext: typeof obj.ext === 'string' && obj.ext.trim() ? obj.ext.trim().slice(0, 32) : undefined,
      size: typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size >= 0 ? obj.size : undefined,
      charCount:
        typeof obj.charCount === 'number' && Number.isFinite(obj.charCount) && obj.charCount >= 0
          ? obj.charCount
          : undefined,
      warning:
        typeof obj.warning === 'string' && obj.warning.trim()
          ? obj.warning.trim().slice(0, 500)
          : undefined,
    };
  }
  throw badRequest(`${label}列表包含无效项`);
}

/**
 * Lightweight display metadata reader for an uploaded image.
 * Strictly validates image extension and regular-file presence inside `UPLOADS_DIR`;
 * always generates canonical `/api/uploads/<basename>` URL server-side.
 */
export function readUploadImageDisplayMeta(
  input: unknown,
  opts?: { preferDiskMeta?: boolean }
): UploadedImageMeta | null {
  let raw: ReturnType<typeof extractRawUploadItem>;
  try {
    raw = extractRawUploadItem(input, '补充图片');
  } catch {
    return null;
  }
  if (!raw) return null;
  const full = resolveSafeImageUploadPath(raw.filename);
  if (!full) return null;
  const base = path.basename(full);
  let size = opts?.preferDiskMeta ? undefined : raw.size;
  if (size === undefined) {
    try {
      size = fs.lstatSync(full).size;
    } catch {
      size = 0;
    }
  }
  return {
    filename: base,
    name: raw.name || base,
    size,
    url: `/api/uploads/${base}`,
  };
}

/**
 * Lightweight display metadata reader for an uploaded document attachment.
 * NEVER reads `.extracted.md` or triggers HTML/MHTML extraction — only verifies
 * regular-file existence and optionally reads the tiny `.meta.json` sidecar.
 */
export function readUploadAttachmentDisplayMeta(
  input: unknown,
  opts?: { preferDiskMeta?: boolean }
): UploadedAttachmentMeta | null {
  let raw: ReturnType<typeof extractRawUploadItem>;
  try {
    raw = extractRawUploadItem(input, '补充附件');
  } catch {
    return null;
  }
  if (!raw) return null;
  const full = resolveSafeAttachmentUploadPath(raw.filename);
  if (!full) return null;
  const base = path.basename(full);
  const preferDisk = Boolean(opts?.preferDiskMeta);
  const needsSidecar =
    preferDisk ||
    raw.name === undefined ||
    raw.charCount === undefined ||
    raw.size === undefined;
  const sidecar = needsSidecar ? readLightweightAttachmentSidecar(full) : null;
  let size = preferDisk ? (sidecar?.size ?? undefined) : (raw.size ?? sidecar?.size);
  if (size === undefined) {
    try {
      size = fs.lstatSync(full).size;
    } catch {
      size = 0;
    }
  }
  const ext =
    (preferDisk ? sidecar?.ext : raw.ext) ||
    sidecar?.ext ||
    raw.ext ||
    path.extname(sidecar?.name || raw.name || base).replace(/^\./, '').toLowerCase();
  const result: UploadedAttachmentMeta = {
    filename: base,
    name: (preferDisk ? sidecar?.name : raw.name) || sidecar?.name || raw.name || base,
    ext,
    size,
    charCount: (preferDisk ? sidecar?.charCount : raw.charCount) ?? sidecar?.charCount ?? raw.charCount ?? 0,
  };
  if (raw.warning) {
    result.warning = raw.warning;
  }
  return result;
}

export interface NormalizeUploadOptions {
  /** Reject non-array payloads, malformed elements, or wrong file categories with 400. */
  strict?: boolean;
  /** Reject filenames whose file no longer exists on disk with 400 (e.g. expired modal upload on POST /runs). */
  rejectMissing?: boolean;
}

export function normalizeUploadImagesInput(
  raw: unknown,
  opts?: NormalizeUploadOptions
): UploadedImageMeta[] {
  const strict = Boolean(opts?.strict);
  const rejectMissing = Boolean(opts?.rejectMissing);
  if (!Array.isArray(raw)) {
    if (strict) throw badRequest('user_images 必须是数组');
    return [];
  }
  const out: UploadedImageMeta[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let extracted: ReturnType<typeof extractRawUploadItem>;
    try {
      extracted = extractRawUploadItem(item, '补充图片');
    } catch (err) {
      if (strict) throw err;
      continue;
    }
    if (!extracted) {
      if (strict) throw badRequest('user_images 包含缺少 filename 的无效项');
      continue;
    }
    if (!SAFE_IMAGE_UPLOAD_RE.test(extracted.filename)) {
      if (strict) {
        throw badRequest(`补充图片文件名无效或格式不受支持：${extracted.filename}`);
      }
      continue;
    }
    const meta = readUploadImageDisplayMeta(extracted, { preferDiskMeta: strict });
    if (!meta) {
      if (rejectMissing) {
        throw badRequest(
          `补充图片「${extracted.name || extracted.filename}」已失效或不存在（可能已被清理），请重新上传后再启动`
        );
      }
      continue;
    }
    const key = process.platform === 'win32' ? meta.filename.toLowerCase() : meta.filename;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(meta);
  }
  return out;
}

export function normalizeUploadAttachmentsInput(
  raw: unknown,
  opts?: NormalizeUploadOptions
): UploadedAttachmentMeta[] {
  const strict = Boolean(opts?.strict);
  const rejectMissing = Boolean(opts?.rejectMissing);
  if (!Array.isArray(raw)) {
    if (strict) throw badRequest('user_attachments 必须是数组');
    return [];
  }
  const out: UploadedAttachmentMeta[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let extracted: ReturnType<typeof extractRawUploadItem>;
    try {
      extracted = extractRawUploadItem(item, '补充附件');
    } catch (err) {
      if (strict) throw err;
      continue;
    }
    if (!extracted) {
      if (strict) throw badRequest('user_attachments 包含缺少 filename 的无效项');
      continue;
    }
    if (!SAFE_ATTACHMENT_UPLOAD_RE.test(extracted.filename)) {
      if (strict) {
        throw badRequest(`补充文档文件名无效或格式不受支持：${extracted.filename}`);
      }
      continue;
    }
    const meta = readUploadAttachmentDisplayMeta(extracted, { preferDiskMeta: strict });
    if (!meta) {
      if (rejectMissing) {
        throw badRequest(
          `补充文档「${extracted.name || extracted.filename}」已失效或不存在（可能已被清理），请重新上传后再启动`
        );
      }
      continue;
    }
    const key = process.platform === 'win32' ? meta.filename.toLowerCase() : meta.filename;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(meta);
  }
  return out;
}

function parseStoredJsonArray(rawJson: string | null | undefined): unknown[] | null {
  if (rawJson === undefined || rawJson === null) return null;
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed === '[]') return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function resolveRunSupplements(run: {
  user_notes?: string | null;
  user_images?: string | null;
  user_attachments?: string | null;
  synced_user_images?: string | null;
  synced_user_attachments?: string | null;
}): ResolvedRunSupplements {
  const userNotes = typeof run.user_notes === 'string' ? run.user_notes : '';
  // Post-migration runs always have non-null `user_images` / `user_attachments`;
  // fallback to `synced_user_*` only for unmigrated in-memory fixtures.
  const rawImages =
    run.user_images !== undefined && run.user_images !== null
      ? parseStoredJsonArray(run.user_images)
      : parseStoredJsonArray(run.synced_user_images);
  const rawAttachments =
    run.user_attachments !== undefined && run.user_attachments !== null
      ? parseStoredJsonArray(run.user_attachments)
      : parseStoredJsonArray(run.synced_user_attachments);

  const userImages =
    rawImages && rawImages.length > 0 ? normalizeUploadImagesInput(rawImages) : [];
  const userAttachments =
    rawAttachments && rawAttachments.length > 0
      ? normalizeUploadAttachmentsInput(rawAttachments)
      : [];

  return {
    userNotes,
    userImages,
    userAttachments,
    imageFilenames: userImages.map((img) => img.filename),
    attachmentFilenames: userAttachments.map((att) => att.filename),
  };
}

export function hasRunSupplements(run: {
  user_notes?: string | null;
  user_images?: string | null;
  user_attachments?: string | null;
  synced_user_images?: string | null;
  synced_user_attachments?: string | null;
}): boolean {
  if (typeof run.user_notes === 'string' && run.user_notes.trim().length > 0) return true;
  const imgSource =
    run.user_images !== undefined && run.user_images !== null
      ? run.user_images
      : run.synced_user_images;
  if (extractFilenamesFromUploadJson(imgSource).some((fn) => Boolean(resolveSafeImageUploadPath(fn)))) {
    return true;
  }
  const attSource =
    run.user_attachments !== undefined && run.user_attachments !== null
      ? run.user_attachments
      : run.synced_user_attachments;
  if (
    extractFilenamesFromUploadJson(attSource).some((fn) => Boolean(resolveSafeAttachmentUploadPath(fn)))
  ) {
    return true;
  }
  return false;
}

export function hasPrefsSupplements(
  prefs?: { user_notes?: string; user_images?: string; user_attachments?: string } | null
): boolean {
  if (!prefs) return false;
  if (typeof prefs.user_notes === 'string' && prefs.user_notes.trim().length > 0) return true;
  if (
    extractFilenamesFromUploadJson(prefs.user_images).some((fn) =>
      Boolean(resolveSafeImageUploadPath(fn))
    )
  ) {
    return true;
  }
  if (
    extractFilenamesFromUploadJson(prefs.user_attachments).some((fn) =>
      Boolean(resolveSafeAttachmentUploadPath(fn))
    )
  ) {
    return true;
  }
  return false;
}
