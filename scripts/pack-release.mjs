import crypto from 'node:crypto';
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

const INCLUDE_DIRS = [
  'server/src',
  'server/dist',
  'server/tests',
  'web/src',
  'web/dist',
  'web/public',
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

function gitQuiet(args) {
  const res = spawnSync('git', args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    windowsHide: true,
  });
  return res.status === 0 ? (res.stdout || '').trim() : '';
}

function main() {
  const serverEntry = path.join(ROOT_DIR, 'server', 'dist', 'index.js');
  const webEntry = path.join(ROOT_DIR, 'web', 'dist', 'index.html');
  if (!fs.existsSync(serverEntry) || !fs.existsSync(webEntry)) {
    throw new Error('缺少构建产物（server/dist 或 web/dist），请先执行 pnpm build 再打包 Release！');
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const version = (pkg.version || '0.2.0').trim();
  const githubRepo = (process.env.GITHUB_REPOSITORY || pkg.update?.githubRepo || '').trim();
  const branch = (pkg.update?.branch || 'main').trim();
  const commitSha = (process.env.GITHUB_SHA || gitQuiet(['rev-parse', 'HEAD'])).trim();
  const commitShort = commitSha ? commitSha.slice(0, 7) : '';
  const commitMessage = gitQuiet(['log', '-1', '--pretty=%s']);
  const commitDate = gitQuiet(['log', '-1', '--pretty=%cI']) || new Date().toISOString();
  const builtAt = new Date().toISOString();

  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const assetName = 'codeup-auto-prebuilt.zip';
  const zipPath = path.join(RELEASE_DIR, assetName);
  const manifestPath = path.join(RELEASE_DIR, 'release-manifest.json');
  const shaPath = path.join(RELEASE_DIR, `${assetName}.sha256`);

  for (const old of [zipPath, manifestPath, shaPath]) {
    if (fs.existsSync(old)) fs.unlinkSync(old);
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-release-'));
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

    const releaseMeta = {
      version,
      commitSha,
      commitShort,
      commitMessage,
      commitDate,
      githubRepo,
      branch,
      prebuilt: true,
      updatedAt: builtAt,
    };
    fs.writeFileSync(
      path.join(stageDir, '.codeup-release.json'),
      JSON.stringify(releaseMeta, null, 2),
      'utf8'
    );
    copiedCount++;

    // Strict privacy check before zipping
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

    const zipBuf = fs.readFileSync(zipPath);
    const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
    const sizeBytes = zipBuf.length;

    const manifest = {
      version,
      commitSha,
      commitShort,
      commitMessage,
      commitDate,
      githubRepo,
      branch,
      prebuilt: true,
      assetName,
      sha256,
      sizeBytes,
      builtAt,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    fs.writeFileSync(shaPath, `${sha256}  ${assetName}\n`, 'utf8');

    console.log('');
    console.log('[pack:release] 预编译 Release 包已生成（含 server/dist + web/dist）：');
    console.log(`  压缩包   : ${zipPath} (${(sizeBytes / 1024).toFixed(1)} KB, ${copiedCount} files)`);
    console.log(`  清单文件 : ${manifestPath}`);
    console.log(`  SHA-256  : ${sha256}`);
    console.log(`  Commit   : ${commitShort || '(none)'} (${version})`);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main();
