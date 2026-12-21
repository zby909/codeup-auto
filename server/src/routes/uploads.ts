import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { normalizePathForCompare, UPLOADS_DIR } from '../config.js';
import { isUploadFilenameReferenced } from '../db/index.js';
import { extractAttachmentFile } from '../uploads/extract.js';

export const uploadsRouter = Router();

const SAFE_IMAGE_RE = /^[a-zA-Z0-9_-]+\.(png|jpg|jpeg|gif|webp)$/i;
const SAFE_ATTACHMENT_RE =
  /^[a-zA-Z0-9_-]+\.(html|htm|mhtml|mht|md|txt|json|yaml|yml|csv|sql|xml|log)$/i;

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const ALLOWED_DOC_EXTS = new Set([
  'html',
  'htm',
  'mhtml',
  'mht',
  'md',
  'txt',
  'json',
  'yaml',
  'yml',
  'csv',
  'sql',
  'xml',
  'log',
]);

function isManagedRegularUploadFile(fullPath: string): boolean {
  try {
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const parentNorm = normalizePathForCompare(path.dirname(fullPath));
    const uploadsNorm = normalizePathForCompare(UPLOADS_DIR);
    return parentNorm === uploadsNorm;
  } catch {
    return false;
  }
}

export function resolveSafeUploadPath(filename: string): string | null {
  const clean = filename.trim();
  if (!SAFE_IMAGE_RE.test(clean) && !SAFE_ATTACHMENT_RE.test(clean)) return null;
  const full = path.join(UPLOADS_DIR, clean);
  if (!isManagedRegularUploadFile(full)) return null;
  return full;
}

export function resolveAttachmentMeta(filename: string): {
  rawPath: string;
  extractedPath: string | null;
  originalName: string;
  extractedText: string;
} | null {
  const clean = filename.trim();
  if (!SAFE_ATTACHMENT_RE.test(clean)) return null;
  const rawPath = path.join(UPLOADS_DIR, clean);
  if (!isManagedRegularUploadFile(rawPath)) return null;

  const metaPath = `${rawPath}.meta.json`;
  const extractedPath = `${rawPath}.extracted.md`;
  let originalName = clean;
  if (isManagedRegularUploadFile(metaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { name?: string };
      if (parsed.name) originalName = parsed.name;
    } catch {
      // ignore
    }
  }

  let extractedText = '';
  let extractedExists = false;
  try {
    fs.lstatSync(extractedPath);
    extractedExists = true;
  } catch {
    extractedExists = false;
  }

  if (extractedExists) {
    if (!isManagedRegularUploadFile(extractedPath)) return null;
    extractedText = fs.readFileSync(extractedPath, 'utf8');
  } else {
    const extRes = extractAttachmentFile(rawPath, originalName);
    extractedText = extRes.extractedText;
    try {
      fs.writeFileSync(extractedPath, extractedText, { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        if (!isManagedRegularUploadFile(extractedPath)) return null;
        extractedText = fs.readFileSync(extractedPath, 'utf8');
      } else {
        throw err;
      }
    }
  }

  return {
    rawPath,
    extractedPath: isManagedRegularUploadFile(extractedPath) ? extractedPath : null,
    originalName,
    extractedText,
  };
}

uploadsRouter.post('/image', (req, res) => {
  const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl.trim() : '';
  const origName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';

  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) {
    res.status(400).json({ error: '仅支持粘贴或上传 PNG / JPG / GIF / WebP 图片' });
    return;
  }

  const mime = match[1].toLowerCase();
  const ext = MIME_TO_EXT[mime] || 'png';
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');

  if (buffer.length === 0) {
    res.status(400).json({ error: '图片内容为空' });
    return;
  }
  if (buffer.length > 15 * 1024 * 1024) {
    res.status(400).json({ error: '单张图片不能超过 15MB' });
    return;
  }

  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const id = `${Date.now().toString(36)}-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const filename = `${id}.${ext}`;
  const filePath = path.join(UPLOADS_DIR, filename);
  fs.writeFileSync(filePath, buffer);

  res.json({
    image: {
      filename,
      name: origName || `screenshot-${id.slice(-4)}.${ext}`,
      size: buffer.length,
      url: `/api/uploads/${filename}`,
    },
  });
});

uploadsRouter.post('/file', (req, res) => {
  const origName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const dataBase64 = typeof req.body?.dataBase64 === 'string' ? req.body.dataBase64.trim() : '';

  if (!origName || !dataBase64) {
    res.status(400).json({ error: '缺少文件名或文件内容' });
    return;
  }

  const ext = path.extname(origName).replace(/^\./, '').toLowerCase();
  if (!ALLOWED_DOC_EXTS.has(ext)) {
    res.status(400).json({
      error: `暂不支持 .${ext || '?'} 格式。支持：html / htm / mhtml / md / txt / json / yaml / csv / sql / xml / log`,
    });
    return;
  }

  const cleanB64 = dataBase64.includes(',') ? dataBase64.slice(dataBase64.indexOf(',') + 1) : dataBase64;
  const buffer = Buffer.from(cleanB64.replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0) {
    res.status(400).json({ error: '文件内容为空' });
    return;
  }
  if (buffer.length > 20 * 1024 * 1024) {
    res.status(400).json({ error: '单个附件不能超过 20MB' });
    return;
  }

  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const id = `${Date.now().toString(36)}-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const filename = `${id}.${ext}`;
  const filePath = path.join(UPLOADS_DIR, filename);
  fs.writeFileSync(filePath, buffer);

  const extracted = extractAttachmentFile(filePath, origName);
  fs.writeFileSync(`${filePath}.extracted.md`, extracted.extractedText, 'utf8');
  fs.writeFileSync(
    `${filePath}.meta.json`,
    JSON.stringify({ name: origName, ext, size: buffer.length, charCount: extracted.charCount }),
    'utf8'
  );

  res.json({
    file: {
      filename,
      name: origName,
      ext,
      size: buffer.length,
      charCount: extracted.charCount,
      preview: extracted.preview,
      warning: extracted.warning,
    },
  });
});

uploadsRouter.get('/file/:filename/preview', (req, res) => {
  const meta = resolveAttachmentMeta(req.params.filename);
  if (!meta) {
    res.status(404).json({ error: '附件不存在' });
    return;
  }
  res.json({
    filename: req.params.filename,
    name: meta.originalName,
    charCount: meta.extractedText.length,
    content: meta.extractedText.slice(0, 80_000),
    truncated: meta.extractedText.length > 80_000,
  });
});

uploadsRouter.get('/:filename', (req, res) => {
  const full = resolveSafeUploadPath(req.params.filename);
  if (!full) {
    res.status(404).json({ error: '文件不存在' });
    return;
  }
  const ext = path.extname(full).slice(1).toLowerCase();
  const mime = EXT_TO_MIME[ext] || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  if (!mime.startsWith('image/')) {
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(full)}"`);
  }
  res.sendFile(path.basename(full), { root: UPLOADS_DIR, dotfiles: 'allow' });
});

uploadsRouter.delete('/:filename', (req, res) => {
  const full = resolveSafeUploadPath(req.params.filename);
  if (!full) {
    res.json({ ok: true, deleted: false });
    return;
  }
  const actualName = path.basename(full);
  if (isUploadFilenameReferenced(actualName) || isUploadFilenameReferenced(req.params.filename)) {
    res.json({ ok: true, deleted: false, referenced: true });
    return;
  }
  // Strictly delete ONLY managed regular files directly inside UPLOADS_DIR (never follow symlinks)
  for (const p of [full, `${full}.extracted.md`, `${full}.meta.json`]) {
    try {
      if (isManagedRegularUploadFile(p)) {
        fs.unlinkSync(p);
      }
    } catch {
      // ignore
    }
  }
  res.json({ ok: true, deleted: true });
});
