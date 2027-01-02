import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare, RUN_ASSETS_DIR } from './config.js';

export const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]+$/;

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const c = normalizePathForCompare(candidatePath);
  const r = normalizePathForCompare(rootPath);
  if (!c || !r) return false;
  const rel = path.relative(r, c);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function isLexicalPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  if (!candidatePath || !rootPath) return false;
  const c = path.resolve(candidatePath);
  const r = path.resolve(rootPath);
  const rel = path.relative(
    process.platform === 'win32' ? r.toLowerCase() : r,
    process.platform === 'win32' ? c.toLowerCase() : c
  );
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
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
  let baseRoot = resolvedRoot;
  let rel = path.relative(baseRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    // Allow comparing against `realpathSync(resolvedRoot)` ONLY AFTER verifying `resolvedRoot`
    // itself is a real non-symlink directory (handles symlinked outer ancestors like macOS `/tmp -> /private/tmp`
    // or a Windows parent directory junction above `ROOT_DIR`/`DATA_DIR`).
    try {
      const realRoot = fs.realpathSync(resolvedRoot);
      if (realRoot !== resolvedRoot) {
        baseRoot = realRoot;
        rel = path.relative(baseRoot, resolvedTarget);
      }
    } catch {
      return false;
    }
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (!rel || rel === '.') return true;
  let cur = baseRoot;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    if (!isNonSymlinkDirectory(cur)) return false;
  }
  return true;
}

/**
 * Verifies an existing managed root directory is a real non-symlink directory and returns its realpath.
 */
export function getVerifiedManagedDirRoot(dirPath: string, label = '受管目录'): string | null {
  if (!dirPath) return null;
  try {
    if (!assertNonSymlinkDirectoryIfExists(dirPath, label)) return null;
    return fs.realpathSync(dirPath);
  } catch {
    return null;
  }
}

/**
 * Ensures a managed directory exists as a real non-symlink directory and returns its realpath.
 */
export function ensureVerifiedManagedDir(dirPath: string, label = '受管目录'): string {
  if (!dirPath) {
    throw Object.assign(new Error(`无效的${label}路径`), { status: 400 });
  }
  if (!assertNonSymlinkDirectoryIfExists(dirPath, label)) {
    fs.mkdirSync(dirPath, { recursive: true });
    assertNonSymlinkDirectoryIfExists(dirPath, label);
  }
  return fs.realpathSync(dirPath);
}

/**
 * Verifies `RUN_ASSETS_DIR` exists as a real non-symlink directory and returns its realpath.
 */
export function getVerifiedRunAssetsRoot(): string | null {
  return getVerifiedManagedDirRoot(RUN_ASSETS_DIR, '受管资产根目录');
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

const SAFE_ASSET_SUBDIR_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Layer-by-layer symlink-safe creation and verification of `RUN_ASSETS_DIR/<runId>[/<subSegments...>]`.
 * Rejects invalid runId, unsafe subdir names, symlinks/junctions at any layer, non-directory collisions,
 * or path escape. Single source of truth for ALL runtime writes into `RUN_ASSETS_DIR`.
 */
export function ensureVerifiedRunAssetsSubdir(runId: string, ...subSegments: string[]): string {
  if (!runId || !SAFE_RUN_ID_RE.test(runId)) {
    throw Object.assign(new Error(`无效的会话 ID，拒绝创建受管资产目录：${runId || '(空)'}`), {
      status: 400,
    });
  }
  const realRoot = ensureVerifiedManagedDir(RUN_ASSETS_DIR, '受管资产根目录');
  const runDir = path.join(RUN_ASSETS_DIR, runId);
  if (!assertNonSymlinkDirectoryIfExists(runDir, '会话资产目录')) {
    fs.mkdirSync(runDir);
    assertNonSymlinkDirectoryIfExists(runDir, '会话资产目录');
  }
  const realRunDir = fs.realpathSync(runDir);
  if (!isPathInsideRoot(realRunDir, realRoot) || realRunDir === realRoot) {
    throw Object.assign(new Error(`安全拦截：会话资产目录真实路径越界（${runDir}）`), {
      status: 403,
    });
  }
  let curPath = runDir;
  let realParent = realRunDir;
  for (const seg of subSegments) {
    if (!seg || seg === '.' || seg === '..' || !SAFE_ASSET_SUBDIR_RE.test(seg)) {
      throw Object.assign(new Error(`无效的会话资产子目录名：${seg || '(空)'}`), { status: 400 });
    }
    curPath = path.join(curPath, seg);
    const label = `会话资产子目录(${seg})`;
    if (!assertNonSymlinkDirectoryIfExists(curPath, label)) {
      fs.mkdirSync(curPath);
      assertNonSymlinkDirectoryIfExists(curPath, label);
    }
    const realCur = fs.realpathSync(curPath);
    if (!isPathInsideRoot(realCur, realParent) || realCur === realParent) {
      throw Object.assign(new Error(`安全拦截：${label}真实路径越界（${curPath}）`), {
        status: 403,
      });
    }
    realParent = realCur;
  }
  return realParent;
}

/**
 * Layer-by-layer symlink-safe creation and verification of `RUN_ASSETS_DIR/<runId>/screenshots`.
 * Rejects invalid runId, symlinks/junctions, non-directory collisions, or path escape.
 */
export function ensureRunScreenshotsDir(runId: string): string {
  return ensureVerifiedRunAssetsSubdir(runId, 'screenshots');
}

/**
 * Safely writes a file inside an ALREADY-verified real non-symlink directory:
 * - Validates `filename` is a single basename (no separators or traversal).
 * - Rejects symlinked parent directory or any existing symlink / non-regular target file.
 * - `'exclusive'` mode writes with `flag: 'wx'`.
 * - `'replace'` mode writes to a sibling `wx` temp file and atomically renames after re-verifying
 *   the target is not a symlink, so existing symlinks can NEVER be followed on write.
 */
export function writeVerifiedRunAssetFile(
  dirPath: string,
  filename: string,
  content: string | Buffer,
  opts?: { mode?: 'exclusive' | 'replace' }
): string {
  if (!filename || filename === '.' || filename === '..' || /[\\/]/.test(filename)) {
    throw Object.assign(new Error(`非法资产文件名：${filename || '(空)'}`), { status: 400 });
  }
  const realDir = getVerifiedManagedDirRoot(dirPath, '受管资产目录');
  if (!realDir) {
    throw Object.assign(new Error(`安全拦截：目标资产目录校验失败（${dirPath}）`), { status: 403 });
  }
  const targetPath = path.join(realDir, filename);
  const assertTargetSafeIfExists = () => {
    try {
      const st = fs.lstatSync(targetPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw Object.assign(
          new Error(`安全拦截：目标资产文件不能是符号链接或非普通文件（${filename}）`),
          { status: 403 }
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
  };

  assertTargetSafeIfExists();

  if (opts?.mode === 'exclusive') {
    if (typeof content === 'string') {
      fs.writeFileSync(targetPath, content, { encoding: 'utf8', flag: 'wx' });
    } else {
      fs.writeFileSync(targetPath, content, { flag: 'wx' });
    }
    return targetPath;
  }

  const tmpName = `.codeup-tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = path.join(realDir, tmpName);
  try {
    if (typeof content === 'string') {
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    } else {
      fs.writeFileSync(tmpPath, content, { flag: 'wx' });
    }
    assertTargetSafeIfExists();
    fs.renameSync(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Safely copies a verified regular source file into an already-verified run-asset directory
 * via atomic sibling temp write + rename (never follows an existing symlink at the destination).
 */
export function copyFileToVerifiedRunAsset(
  srcPath: string,
  dirPath: string,
  filename: string
): string {
  const srcStat = fs.lstatSync(srcPath);
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw Object.assign(new Error(`安全拦截：拒绝复制符号链接或非普通文件（${path.basename(srcPath)}）`), {
      status: 403,
    });
  }
  const buf = fs.readFileSync(srcPath);
  return writeVerifiedRunAssetFile(dirPath, filename, buf, { mode: 'replace' });
}

/**
 * Live-verifies `RUN_ASSETS_DIR/<runId>[/<subSegments...>]/<filename>` is a regular non-symlink
 * file strictly contained under real non-symlink managed directories. Returns realpath or `null`.
 */
export function resolveVerifiedRunAssetFilePath(
  runId: string,
  filename: string,
  ...subSegments: string[]
): string | null {
  if (!runId || !SAFE_RUN_ID_RE.test(runId)) return null;
  if (!filename || filename === '.' || filename === '..' || /[\\/]/.test(filename)) return null;
  const realRunDir = getVerifiedRunAssetsDir(runId);
  if (!realRunDir) return null;
  let curDir = realRunDir;
  for (const seg of subSegments) {
    if (!seg || seg === '.' || seg === '..' || !SAFE_ASSET_SUBDIR_RE.test(seg)) return null;
    const nextDir = path.join(curDir, seg);
    if (!isNonSymlinkDirectory(nextDir)) return null;
    let realNext = '';
    try {
      realNext = fs.realpathSync(nextDir);
    } catch {
      return null;
    }
    if (!isPathInsideRoot(realNext, curDir) || realNext === curDir) return null;
    curDir = realNext;
  }
  const target = path.join(curDir, filename);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realFile = fs.realpathSync(target);
    if (!isPathInsideRoot(realFile, curDir) || realFile === curDir) return null;
    if (normalizePathForCompare(path.dirname(realFile)) !== normalizePathForCompare(curDir)) {
      return null;
    }
    return realFile;
  } catch {
    return null;
  }
}

/**
 * Live-verifies and reads a UTF-8 text file inside `RUN_ASSETS_DIR/<runId>[/<subSegments...>]`.
 * Returns `null` if the file does not exist or fails symlink/containment verification.
 */
export function readVerifiedRunAssetText(
  runId: string,
  filename: string,
  ...subSegments: string[]
): string | null {
  const safePath = resolveVerifiedRunAssetFilePath(runId, filename, ...subSegments);
  if (!safePath) return null;
  try {
    return fs.readFileSync(safePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Ensures `RUN_ASSETS_DIR/<runId>` is a verified real directory and asserts `<filename>` does
 * NOT already exist as a symlink or non-regular file (safe pre-check before passing an output
 * path to an external CLI such as Codex `-o`).
 */
export function prepareVerifiedRunAssetFilePath(runId: string, filename: string): string {
  if (!filename || filename === '.' || filename === '..' || /[\\/]/.test(filename)) {
    throw Object.assign(new Error(`非法资产文件名：${filename || '(空)'}`), { status: 400 });
  }
  const realDir = ensureVerifiedRunAssetsSubdir(runId);
  const target = path.join(realDir, filename);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw Object.assign(
        new Error(`安全拦截：目标资产文件不能是符号链接或非普通文件（${filename}）`),
        { status: 403 }
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  return target;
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

/**
 * Extracts a safe relative subpath inside THIS run's managed `run-assets/<runId>/` directory
 * when a Markdown link or historical record references a path containing `run-assets/<runId>/...`
 * (or `.data/<runId>/screenshots/...`) whose outer directory prefix was truncated/typo'd by an LLM
 * or invalidated after moving/renaming the portable install directory.
 *
 * Security invariants:
 * - Strictly requires `runId` to match `SAFE_RUN_ID_RE` and match THIS exact runId segment.
 * - Never matches another run's ID or `private/` subtree.
 * - Rejects empty tail, `..` traversal, Windows drive/ADS (`:`), or NUL bytes.
 */
export function extractSameRunAssetsRelativeSubpath(rawFilePath: string, runId: string): string | null {
  if (!rawFilePath || !runId || !SAFE_RUN_ID_RE.test(runId)) return null;
  if (rawFilePath.includes('\0')) return null;

  const segments = rawFilePath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length < 3) return null;
  // Reject parent traversal anywhere in the raw path (both before and after the run-assets marker)
  if (segments.some((seg) => seg === '..')) return null;

  const isWin = process.platform === 'win32';
  const expectedRunId = isWin ? runId.toLowerCase() : runId;

  let tailStartIdx = -1;
  for (let i = 0; i <= segments.length - 3; i += 1) {
    const segParent = isWin ? segments[i].toLowerCase() : segments[i];
    const segRun = isWin ? segments[i + 1].toLowerCase() : segments[i + 1];
    if (segParent === 'run-assets' && segRun === expectedRunId) {
      tailStartIdx = i + 2;
    }
  }

  // Fallback for truncated `.data/<runId>/screenshots/...` (strictly scoped to `screenshots/`)
  if (tailStartIdx < 0 && segments.length >= 4) {
    for (let i = 0; i <= segments.length - 4; i += 1) {
      const segParent = isWin ? segments[i].toLowerCase() : segments[i];
      const segRun = isWin ? segments[i + 1].toLowerCase() : segments[i + 1];
      const segSub = isWin ? segments[i + 2].toLowerCase() : segments[i + 2];
      if (segParent === '.data' && segRun === expectedRunId && segSub === 'screenshots') {
        tailStartIdx = i + 2;
      }
    }
  }

  if (tailStartIdx < 0) return null;

  const tail = segments.slice(tailStartIdx);
  const cleanTail: string[] = [];
  for (const seg of tail) {
    if (!seg || seg === '.') continue;
    if (seg === '..' || seg.includes(':') || seg.includes('\0')) return null;
    cleanTail.push(seg);
  }
  if (cleanTail.length === 0) return null;
  if (cleanTail[0].toLowerCase() === 'private') return null;
  return cleanTail.join('/');
}
