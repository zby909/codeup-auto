import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare, RUN_ASSETS_DIR } from './config.js';

export const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]+$/;

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const c = normalizePathForCompare(candidatePath);
  const r = normalizePathForCompare(rootPath);
  if (!c || !r) return false;
  const rel = path.relative(r, c);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isLexicalPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  if (!candidatePath || !rootPath) return false;
  const c = path.resolve(candidatePath);
  const r = path.resolve(rootPath);
  const rel = path.relative(
    process.platform === 'win32' ? r.toLowerCase() : r,
    process.platform === 'win32' ? c.toLowerCase() : c
  );
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isNonSymlinkDirectory(dirPath: string): boolean {
  if (!dirPath) return false;
  try {
    const lst = fs.lstatSync(dirPath);
    return !lst.isSymbolicLink() && lst.isDirectory();
  } catch {
    return false;
  }
}

export function assertNonSymlinkDirectoryIfExists(dirPath: string, label: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink()) {
    throw Object.assign(new Error(`安全拦截：${label}不能是符号链接或目录联接（${dirPath}）`), {
      status: 403,
    });
  }
  if (!st.isDirectory()) {
    throw Object.assign(new Error(`安全拦截：${label}路径不是有效目录（${dirPath}）`), {
      status: 409,
    });
  }
  return true;
}

export function areAllSegmentsNonSymlinkDirs(rootDir: string, targetDir: string): boolean {
  if (!rootDir || !targetDir) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetDir);
  if (!isNonSymlinkDirectory(resolvedRoot)) return false;
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (!rel || rel === '.') return true;
  let cur = resolvedRoot;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    if (!isNonSymlinkDirectory(cur)) return false;
  }
  return true;
}

/**
 * Verifies `RUN_ASSETS_DIR` exists as a real non-symlink directory and returns its realpath.
 */
export function getVerifiedRunAssetsRoot(): string | null {
  try {
    if (!assertNonSymlinkDirectoryIfExists(RUN_ASSETS_DIR, '受管资产根目录')) return null;
    return fs.realpathSync(RUN_ASSETS_DIR);
  } catch {
    return null;
  }
}

/**
 * Verifies an existing managed `RUN_ASSETS_DIR/<runId>` directory without creating it.
 * Rejects invalid runId, symlinked `RUN_ASSETS_DIR`, symlinked `<runId>`, or path escape.
 */
export function getVerifiedRunAssetsDir(runId: string): string | null {
  if (!runId || !SAFE_RUN_ID_RE.test(runId)) return null;
  const runDir = path.join(RUN_ASSETS_DIR, runId);
  try {
    const realRoot = getVerifiedRunAssetsRoot();
    if (!realRoot) return null;
    if (!assertNonSymlinkDirectoryIfExists(runDir, '会话资产目录')) return null;
    const realRunDir = fs.realpathSync(runDir);
    if (!isPathInsideRoot(realRunDir, realRoot)) return null;
    return realRunDir;
  } catch {
    return null;
  }
}

/**
 * Verifies an existing managed `RUN_ASSETS_DIR/<runId>/screenshots` directory without creating it.
 * Single source of truth shared across creation, preview, screenshot scanning, bug embedding, and open-dir.
 */
export function getVerifiedRunScreenshotsDir(runId: string): string | null {
  const realRunDir = getVerifiedRunAssetsDir(runId);
  if (!realRunDir) return null;
  const shotsDir = path.join(RUN_ASSETS_DIR, runId, 'screenshots');
  try {
    if (!assertNonSymlinkDirectoryIfExists(shotsDir, '会话截图目录')) return null;
    const realShotsDir = fs.realpathSync(shotsDir);
    if (!isPathInsideRoot(realShotsDir, realRunDir)) return null;
    return realShotsDir;
  } catch {
    return null;
  }
}

/**
 * Layer-by-layer symlink-safe creation and verification of `RUN_ASSETS_DIR/<runId>/screenshots`.
 * Rejects invalid runId, symlinks/junctions, non-directory collisions, or path escape.
 */
export function ensureRunScreenshotsDir(runId: string): string {
  if (!runId || !SAFE_RUN_ID_RE.test(runId)) {
    throw Object.assign(new Error(`无效的会话 ID，拒绝创建截图产物目录：${runId || '(空)'}`), {
      status: 400,
    });
  }
  if (!assertNonSymlinkDirectoryIfExists(RUN_ASSETS_DIR, '受管资产根目录')) {
    fs.mkdirSync(RUN_ASSETS_DIR, { recursive: true });
    assertNonSymlinkDirectoryIfExists(RUN_ASSETS_DIR, '受管资产根目录');
  }
  const runDir = path.join(RUN_ASSETS_DIR, runId);
  if (!assertNonSymlinkDirectoryIfExists(runDir, '会话资产目录')) {
    fs.mkdirSync(runDir);
    assertNonSymlinkDirectoryIfExists(runDir, '会话资产目录');
  }
  const shotsDir = path.join(runDir, 'screenshots');
  if (!assertNonSymlinkDirectoryIfExists(shotsDir, '会话截图目录')) {
    fs.mkdirSync(shotsDir);
    assertNonSymlinkDirectoryIfExists(shotsDir, '会话截图目录');
  }
  const realRoot = fs.realpathSync(RUN_ASSETS_DIR);
  const realRunDir = fs.realpathSync(runDir);
  const realShotsDir = fs.realpathSync(shotsDir);
  if (!isPathInsideRoot(realRunDir, realRoot) || !isPathInsideRoot(realShotsDir, realRunDir)) {
    throw Object.assign(new Error(`安全拦截：会话截图目录真实路径越界（${shotsDir}）`), {
      status: 403,
    });
  }
  return realShotsDir;
}

export function hasUnsafeRunScreenshotsDir(runId: string): boolean {
  if (!runId || !SAFE_RUN_ID_RE.test(runId)) return false;
  const runDir = path.join(RUN_ASSETS_DIR, runId);
  const shotsDir = path.join(runDir, 'screenshots');
  for (const p of [RUN_ASSETS_DIR, runDir, shotsDir]) {
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch {
      // ENOENT -> not unsafe
    }
  }
  return false;
}
