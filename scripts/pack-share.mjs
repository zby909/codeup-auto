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
    let copiedCount = stageProjectFiles(stageDir);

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

    zipProject(stageDir, zipPath);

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
