import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const BASE_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'tsconfig.base.json',
  '.gitignore',
  '.gitattributes',
  'LICENSE',
  'README.md',
  'docs/assets/hero-banner.jpg',
  'docs/assets/preview-01-context.png',
  'docs/assets/preview-02-coding.png',
  'docs/assets/preview-03-delivery.png',
  'docs/assets/preview-04-settings-dark.png',
  'scripts/start.mjs',
  'server/package.json',
  'server/tsconfig.json',
  'web/package.json',
  'web/tsconfig.json',
  'web/vite.config.ts',
  'web/index.html',
];

const SOURCE_FILES = [
  '启动工作台.cmd',
  'start.command',
  'scripts/package-files.mjs',
  'scripts/pack-share.mjs',
  'scripts/pack-release.mjs',
  'scripts/pack-portable.mjs',
];

const FORBIDDEN_PATTERNS = [
  /(^|[\\/])\.data([\\/]|$)/i,
  /(^|[\\/])\.local([\\/]|$)/i,
  /(^|[\\/])\.runtime([\\/]|$)/i,
  /(^|[\\/])node_modules([\\/]|$)/i,
  /(^|[\\/])\.env(\..+)?$/i,
  /workbench\.db/i,
  /云效token/i,
];

function copyDirFiltered(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(destDir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const relPath = path.relative(ROOT_DIR, srcPath);
    if (FORBIDDEN_PATTERNS.some((re) => re.test(relPath))) continue;
    if (entry.isDirectory()) {
      count += copyDirFiltered(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      count++;
    }
  }
  return count;
}

function listAllFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listAllFiles(full, base));
    } else {
      out.push(path.relative(base, full));
    }
  }
  return out;
}

// The portable archive only needs the selected platform's launcher and built files.
export function stageProjectFiles(stageDir, { includeDist = false, launcher } = {}) {
  const files = launcher ? [...BASE_FILES, launcher] : [...BASE_FILES, ...SOURCE_FILES];
  const dirs = ['web/public'];
  if (!launcher) dirs.push('server/src', 'server/tests', 'web/src');
  if (includeDist) dirs.push('server/dist', 'web/dist');

  let copiedCount = 0;
  for (const rel of files) {
    const src = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(stageDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (rel.endsWith('.cmd') || rel.endsWith('.bat')) {
      const raw = fs.readFileSync(src, 'utf8').replace(/\r?\n/g, '\r\n');
      fs.writeFileSync(dest, raw, 'utf8');
    } else if (rel.endsWith('.command') || rel.endsWith('.sh')) {
      const raw = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n');
      fs.writeFileSync(dest, raw, 'utf8');
      if (process.platform !== 'win32') {
        fs.chmodSync(dest, 0o755);
      }
    } else {
      fs.copyFileSync(src, dest);
    }
    copiedCount++;
  }

  for (const rel of dirs) {
    copiedCount += copyDirFiltered(path.join(ROOT_DIR, rel), path.join(stageDir, rel));
  }
  return copiedCount;
}

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.zip',
  '.gz',
  '.tgz',
  '.exe',
  '.dll',
  '.node',
  '.pdf',
  '.mp4',
  '.webm',
]);

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_SCAN_FILE_BYTES = 5 * 1024 * 1024;

const PRIVATE_KEY_RE = new RegExp(
  `${'-'.repeat(5)}BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY${'-'.repeat(5)}`
);
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/;
const YUNXIAO_TOKEN_RE = /\bpt-[A-Za-z0-9_-]{24,}\b/g;
const SYNTHETIC_TEST_TOKEN_RE = /^pt-(?:test|fake|mock|dummy|demo|example|sample)-/i;

function scanFileForSensitiveContent(fullPath, relPath) {
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;

  // Always check SQLite database header regardless of extension
  let fd;
  try {
    fd = fs.openSync(fullPath, 'r');
    const head = Buffer.allocUnsafe(Math.min(16, stat.size));
    const readLen = fs.readSync(fd, head, 0, head.length, 0);
    if (readLen === 16 && head.subarray(0, 16).equals(SQLITE_MAGIC)) {
      return `${relPath} (SQLite 数据库文件)`;
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }

  const ext = path.extname(relPath).toLowerCase();
  if (BINARY_EXTS.has(ext) || stat.size > MAX_SCAN_FILE_BYTES) return null;

  const text = fs.readFileSync(fullPath, 'utf8');
  if (text.includes('\0')) return null;
  if (PRIVATE_KEY_RE.test(text)) return `${relPath} (私钥片段)`;
  if (GITHUB_TOKEN_RE.test(text)) return `${relPath} (GitHub Token)`;

  const normRel = relPath.replace(/\\/g, '/');
  const isTestFixture = normRel.startsWith('server/tests/');
  YUNXIAO_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = YUNXIAO_TOKEN_RE.exec(text)) !== null) {
    if (isTestFixture && SYNTHETIC_TEST_TOKEN_RE.test(match[0])) {
      continue;
    }
    return `${relPath} (疑似云效个人 Token)`;
  }
  return null;
}

export function assertNoPrivateArtifacts(stageDir) {
  const stagedFiles = listAllFiles(stageDir);
  const leakedPaths = stagedFiles.filter((f) => FORBIDDEN_PATTERNS.some((re) => re.test(f)));
  if (leakedPaths.length > 0) {
    throw new Error(`隐私检查拦截：发现敏感路径 ${leakedPaths.join(', ')}`);
  }
  const leakedContents = [];
  for (const rel of stagedFiles) {
    const hit = scanFileForSensitiveContent(path.join(stageDir, rel), rel);
    if (hit) leakedContents.push(hit);
  }
  if (leakedContents.length > 0) {
    throw new Error(`隐私检查拦截：发现敏感内容 ${leakedContents.join(', ')}`);
  }
}

export function zipProject(stageDir, zipPath) {
  // Security self-check before zipping
  assertNoPrivateArtifacts(stageDir);

  if (process.platform === 'win32') {
    const psCmd = `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`;
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { encoding: 'utf8', windowsHide: true }
    );
    if (res.status !== 0) {
      throw new Error(`打包失败：${res.stderr || res.stdout}`);
    }
  } else {
    const res = spawnSync('zip', ['-rq', zipPath, path.basename(stageDir)], {
      cwd: path.dirname(stageDir),
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`打包失败：${res.stderr || res.stdout}`);
    }
  }
}
