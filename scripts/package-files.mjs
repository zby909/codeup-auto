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
  'README.md',
  'docs/assets/hero-banner.jpg',
  'docs/assets/preview-01-context.png',
  'docs/assets/preview-02-coding.png',
  'docs/assets/preview-03-delivery.png',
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

export function zipProject(stageDir, zipPath) {
  // Security self-check before zipping
  const stagedFiles = listAllFiles(stageDir);
  const leaked = stagedFiles.filter((f) => FORBIDDEN_PATTERNS.some((re) => re.test(f)));
  if (leaked.length > 0) {
    throw new Error(`隐私检查拦截：发现敏感文件 ${leaked.join(', ')}`);
  }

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
