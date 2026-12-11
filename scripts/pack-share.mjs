import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const RELEASE_DIR = path.join(ROOT_DIR, 'release');

const INCLUDE_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'tsconfig.base.json',
  '.gitignore',
  '.gitattributes',
  'README.md',
  '启动工作台.cmd',
  'start.command',
  'scripts/start.mjs',
  'scripts/pack-share.mjs',
  'scripts/pack-release.mjs',
  'scripts/pack-portable.mjs',
  'server/package.json',
  'server/tsconfig.json',
  'web/package.json',
  'web/tsconfig.json',
  'web/vite.config.ts',
  'web/index.html',
];

const INCLUDE_DIRS = ['server/src', 'server/tests', 'web/src', 'web/public'];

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

function main() {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate()
  ).padStart(2, '0')}`;
  const zipName = `codeup-auto-share-${ymd}.zip`;
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const zipPath = path.join(RELEASE_DIR, zipName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-share-'));
  const stageDir = path.join(tmpBase, 'codeup-auto');
  fs.mkdirSync(stageDir, { recursive: true });

  try {
    let copiedCount = 0;
    for (const rel of INCLUDE_FILES) {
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

    for (const relDir of INCLUDE_DIRS) {
      copiedCount += copyDirFiltered(path.join(ROOT_DIR, relDir), path.join(stageDir, relDir));
    }

    // Write .codeup-release.json so zip-extracted installs also know their exact installed commit for auto-updates
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
      const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        windowsHide: true,
      });
      const commitSha = gitHead.status === 0 ? (gitHead.stdout || '').trim() : '';
      const releaseMeta = {
        version: pkg.version || '0.2.0',
        commitSha,
        commitShort: commitSha ? commitSha.slice(0, 7) : '',
        githubRepo: pkg.update?.githubRepo || '',
        branch: pkg.update?.branch || 'main',
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(
        path.join(stageDir, '.codeup-release.json'),
        JSON.stringify(releaseMeta, null, 2),
        'utf8'
      );
      copiedCount++;
    } catch {
      // ignore release metadata generation error
    }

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
      const res = spawnSync('zip', ['-rq', zipPath, 'codeup-auto'], {
        cwd: tmpBase,
        encoding: 'utf8',
      });
      if (res.status !== 0) {
        throw new Error(`打包失败：${res.stderr || res.stdout}`);
      }
    }

    const sizeKb = (fs.statSync(zipPath).size / 1024).toFixed(1);
    console.log('');
    console.log('[pack:share] 团队分享包已生成（已自动剔除 .data / .local / node_modules / 个人配置）：');
    console.log(`  文件路径 : ${zipPath}`);
    console.log(`  压缩大小 : ${sizeKb} KB（共 ${copiedCount} 个干净源码文件）`);
    console.log('  隐私核验 : 通过（0 Token / 0 个人数据库 / 0 本地 Worktree）');
    console.log('');
    console.log('同事拿到压缩包后：解压 → Windows 双击「启动工作台.cmd」或 macOS 双击「start.command」即可自动安装并启动。');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main();
