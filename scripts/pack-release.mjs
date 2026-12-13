import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageProjectFiles, zipProject } from './package-files.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const RELEASE_DIR = path.join(ROOT_DIR, 'release');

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
    let copiedCount = stageProjectFiles(stageDir, { includeDist: true });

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

    zipProject(stageDir, zipPath);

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
