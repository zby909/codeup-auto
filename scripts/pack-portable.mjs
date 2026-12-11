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
const NODE_CACHE_DIR = path.join(os.tmpdir(), 'codeup-auto-node-cache');

const DEFAULT_NODE_VERSION = (process.env.PORTABLE_NODE_VERSION || 'v22.23.5').trim();
const NODE_BASE_URLS = [
  process.env.PORTABLE_NODE_MIRROR?.trim().replace(/\/+$/, ''),
  'https://nodejs.org/dist',
  'https://npmmirror.com/mirrors/node',
].filter(Boolean);

const TARGETS = {
  'win-x64': {
    id: 'win-x64',
    label: 'Windows (x64)',
    nodePlatform: 'win',
    nodeArch: 'x64',
    nodeExt: 'zip',
    archiveExt: 'zip',
    launcher: '启动工作台.cmd',
    assetName: 'codeup-auto-portable-win-x64.zip',
  },
  'mac-arm64': {
    id: 'mac-arm64',
    label: 'macOS Apple Silicon (M1~M4 / arm64)',
    nodePlatform: 'darwin',
    nodeArch: 'arm64',
    nodeExt: 'tar.gz',
    archiveExt: 'tar.gz',
    launcher: 'start.command',
    assetName: 'codeup-auto-portable-mac-arm64.tar.gz',
  },
  'mac-x64': {
    id: 'mac-x64',
    label: 'macOS Intel (x64)',
    nodePlatform: 'darwin',
    nodeArch: 'x64',
    nodeExt: 'tar.gz',
    archiveExt: 'tar.gz',
    launcher: 'start.command',
    assetName: 'codeup-auto-portable-mac-x64.tar.gz',
  },
};

const INCLUDE_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'tsconfig.base.json',
  '.gitignore',
  '.gitattributes',
  'README.md',
  'scripts/start.mjs',
  'server/package.json',
  'server/tsconfig.json',
  'web/package.json',
  'web/tsconfig.json',
  'web/vite.config.ts',
  'web/index.html',
];

const INCLUDE_DIRS = ['server/dist', 'web/dist', 'web/public'];

const FORBIDDEN_PATTERNS = [
  /(^|[\\/])\.data([\\/]|$)/i,
  /(^|[\\/])\.local([\\/]|$)/i,
  /(^|[\\/])\.env(\..+)?$/i,
  /workbench\.db/i,
  /云效token/i,
];

function parseCliArgs() {
  const args = process.argv.slice(2);
  let nodeVersion = DEFAULT_NODE_VERSION;
  const selectedTargets = [];
  for (const arg of args) {
    if (arg === '--all') {
      selectedTargets.push(...Object.keys(TARGETS));
    } else if (arg.startsWith('--target=')) {
      const vals = arg
        .slice('--target='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      selectedTargets.push(...vals);
    } else if (arg.startsWith('--node-version=')) {
      nodeVersion = arg.slice('--node-version='.length).trim();
    }
  }
  if (!nodeVersion.startsWith('v')) nodeVersion = `v${nodeVersion}`;
  const uniqueTargets = Array.from(
    new Set(
      selectedTargets.length > 0
        ? selectedTargets
        : [process.platform === 'darwin' ? (process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64') : 'win-x64']
    )
  );
  for (const t of uniqueTargets) {
    if (!TARGETS[t]) {
      throw new Error(`未知目标平台 "${t}"，支持：${Object.keys(TARGETS).join(', ')}`);
    }
  }
  return { nodeVersion, targets: uniqueTargets.map((t) => TARGETS[t]) };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function gitQuiet(args) {
  const res = spawnSync('git', args, { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true });
  return res.status === 0 ? (res.stdout || '').trim() : '';
}

function runChecked(command, args, opts = {}) {
  const res = spawnSync(command, args, {
    stdio: 'inherit',
    windowsHide: true,
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`命令执行失败 (exit=${res.status}): ${command} ${args.join(' ')}`);
  }
}

async function fetchTextWithFallback(relPath) {
  let lastErr = null;
  for (const base of NODE_BASE_URLS) {
    const url = `${base}/${relPath}`;
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
      return await res.text();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`无法下载 ${relPath}`);
}

async function downloadFileWithFallback(relPath, destPath) {
  let lastErr = null;
  for (const base of NODE_BASE_URLS) {
    const url = `${base}/${relPath}`;
    try {
      console.log(`[pack:portable] 下载 ${url} ...`);
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, buf);
      return;
    } catch (err) {
      lastErr = err;
      console.warn(`[pack:portable] 镜像失败，尝试下一源: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw lastErr || new Error(`无法下载 ${relPath}`);
}

async function ensureNodeArchive(nodeVersion, target, shasumsMap) {
  const filename = `node-${nodeVersion}-${target.nodePlatform}-${target.nodeArch}.${target.nodeExt}`;
  const expectedSha = shasumsMap.get(filename);
  if (!expectedSha) {
    throw new Error(`SHASUMS256.txt 中未找到 ${filename}，请检查 Node 版本 ${nodeVersion}`);
  }
  fs.mkdirSync(NODE_CACHE_DIR, { recursive: true });
  const cachedPath = path.join(NODE_CACHE_DIR, filename);
  if (fs.existsSync(cachedPath)) {
    const actual = sha256File(cachedPath);
    if (actual === expectedSha) {
      console.log(`[pack:portable] 复用缓存 ${filename} (SHA-256 校验通过)`);
      return cachedPath;
    }
    fs.unlinkSync(cachedPath);
  }
  await downloadFileWithFallback(`${nodeVersion}/${filename}`, cachedPath);
  const actual = sha256File(cachedPath);
  if (actual !== expectedSha) {
    fs.unlinkSync(cachedPath);
    throw new Error(`${filename} SHA-256 校验失败：期望 ${expectedSha}，实际 ${actual}`);
  }
  console.log(`[pack:portable] ${filename} SHA-256 校验通过`);
  return cachedPath;
}

function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (archivePath.endsWith('.zip')) {
    if (process.platform === 'win32') {
      const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
      runChecked('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd]);
    } else {
      runChecked('unzip', ['-q', '-o', archivePath, '-d', destDir]);
    }
  } else {
    runChecked('tar', ['-xzf', archivePath, '-C', destDir]);
  }
}

function copyDirFiltered(srcDir, destDir, skipForbidden = true) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const relPath = path.relative(ROOT_DIR, srcPath);
    if (skipForbidden && FORBIDDEN_PATTERNS.some((re) => re.test(relPath))) continue;
    if (entry.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(srcPath);
      fs.symlinkSync(linkTarget, destPath);
    } else if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, skipForbidden);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      if (process.platform !== 'win32') {
        const mode = fs.statSync(srcPath).mode;
        fs.chmodSync(destPath, mode);
      }
    }
  }
}

function prepareServerProdNodeModules(tmpRoot) {
  const serverPkg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'server', 'package.json'), 'utf8')
  );
  const prodDir = path.join(tmpRoot, 'server-prod-deps');
  fs.mkdirSync(prodDir, { recursive: true });
  fs.writeFileSync(
    path.join(prodDir, 'package.json'),
    JSON.stringify(
      {
        name: 'codeup-auto-server-runtime',
        private: true,
        type: 'module',
        dependencies: serverPkg.dependencies || {},
      },
      null,
      2
    ),
    'utf8'
  );

  const nodeDir = path.dirname(process.execPath);
  const npmCliCandidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const npmCli = npmCliCandidates.find((p) => fs.existsSync(p));
  console.log('[pack:portable] 安装服务端纯生产依赖 (express / cors)...');
  if (npmCli) {
    runChecked(
      process.execPath,
      [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--no-package-lock'],
      { cwd: prodDir }
    );
  } else {
    runChecked(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--no-package-lock'],
      { cwd: prodDir, shell: process.platform === 'win32' }
    );
  }
  const nmDir = path.join(prodDir, 'node_modules');
  if (!fs.existsSync(path.join(nmDir, 'express', 'package.json'))) {
    throw new Error('生产依赖安装异常：未找到 server/node_modules/express');
  }
  return nmDir;
}

function trimNodeRuntimeDir(nodeDir) {
  for (const rel of ['include', path.join('share', 'man'), path.join('share', 'doc'), 'CHANGELOG.md']) {
    const p = path.join(nodeDir, rel);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }
}

function listProjectFilesForAudit(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.runtime' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listProjectFilesForAudit(full, base));
    } else {
      out.push(path.relative(base, full));
    }
  }
  return out;
}

function createOutputArchive(tmpParent, folderName, outputPath, archiveExt) {
  if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
  if (archiveExt === 'zip') {
    if (process.platform === 'win32') {
      const stageFolder = path.join(tmpParent, folderName);
      const psCmd = `Compress-Archive -Path '${stageFolder.replace(/'/g, "''")}' -DestinationPath '${outputPath.replace(/'/g, "''")}' -Force`;
      runChecked('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd]);
    } else {
      runChecked('zip', ['-r', '-q', outputPath, folderName], { cwd: tmpParent });
    }
  } else {
    runChecked('tar', ['-czf', outputPath, folderName], { cwd: tmpParent });
  }
}

async function main() {
  const { nodeVersion, targets } = parseCliArgs();
  const serverEntry = path.join(ROOT_DIR, 'server', 'dist', 'index.js');
  const webEntry = path.join(ROOT_DIR, 'web', 'dist', 'index.html');
  if (!fs.existsSync(serverEntry) || !fs.existsSync(webEntry)) {
    throw new Error('缺少构建产物（server/dist 或 web/dist），请先执行 pnpm build！');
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

  const shasumsText = await fetchTextWithFallback(`${nodeVersion}/SHASUMS256.txt`);
  const shasumsMap = new Map();
  for (const line of shasumsText.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m) shasumsMap.set(m[2].trim(), m[1].toLowerCase());
  }

  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-portable-'));
  const manifestItems = [];

  try {
    const prodNodeModulesDir = prepareServerProdNodeModules(tmpWork);

    for (const target of targets) {
      console.log(`\n[pack:portable] ===== 构建 ${target.label} (Node ${nodeVersion}) =====`);
      const nodeArchive = await ensureNodeArchive(nodeVersion, target, shasumsMap);

      const targetWork = path.join(tmpWork, target.id);
      const bundleFolderName = `codeup-auto-${target.id}`;
      const stageDir = path.join(targetWork, bundleFolderName);
      fs.mkdirSync(stageDir, { recursive: true });

      // 1. Copy base project files + target launcher
      const filesToCopy = [...INCLUDE_FILES, target.launcher];
      for (const rel of filesToCopy) {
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
          if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
        } else {
          fs.copyFileSync(src, dest);
        }
      }

      // 2. Copy prebuilt server/dist, web/dist, web/public
      for (const relDir of INCLUDE_DIRS) {
        copyDirFiltered(path.join(ROOT_DIR, relDir), path.join(stageDir, relDir), true);
      }

      // 3. Copy clean flat production server/node_modules (express + cors only)
      copyDirFiltered(prodNodeModulesDir, path.join(stageDir, 'server', 'node_modules'), false);

      // 4. Write release metadata so in-app "Check Update" knows the exact commit & version
      fs.writeFileSync(
        path.join(stageDir, '.codeup-release.json'),
        JSON.stringify(
          {
            version,
            commitSha,
            commitShort,
            commitMessage,
            commitDate,
            githubRepo,
            branch,
            prebuilt: true,
            portable: true,
            portableTarget: target.id,
            nodeVersion,
            updatedAt: builtAt,
          },
          null,
          2
        ),
        'utf8'
      );

      // 5. Extract and bundle portable Node runtime into .runtime/node/
      const nodeExtractTmp = path.join(targetWork, 'node-extract');
      extractArchive(nodeArchive, nodeExtractTmp);
      const topNodeDir = fs
        .readdirSync(nodeExtractTmp, { withFileTypes: true })
        .find((e) => e.isDirectory());
      if (!topNodeDir) {
        throw new Error(`解压 Node 压缩包失败：未找到顶层目录 (${nodeArchive})`);
      }
      const runtimeNodeDest = path.join(stageDir, '.runtime', 'node');
      fs.mkdirSync(path.dirname(runtimeNodeDest), { recursive: true });
      fs.renameSync(path.join(nodeExtractTmp, topNodeDir.name), runtimeNodeDest);
      trimNodeRuntimeDir(runtimeNodeDest);

      if (target.nodePlatform === 'win') {
        if (!fs.existsSync(path.join(runtimeNodeDest, 'node.exe'))) {
          throw new Error('Windows 便携 Node 校验失败：缺少 .runtime/node/node.exe');
        }
      } else {
        const posixNode = path.join(runtimeNodeDest, 'bin', 'node');
        if (!fs.existsSync(posixNode)) {
          throw new Error(`macOS 便携 Node 校验失败：缺少 ${posixNode}`);
        }
        if (process.platform !== 'win32') {
          fs.chmodSync(posixNode, 0o755);
          const binDir = path.join(runtimeNodeDest, 'bin');
          for (const b of fs.readdirSync(binDir)) {
            try {
              fs.chmodSync(path.join(binDir, b), 0o755);
            } catch {
              // ignore symlinks whose targets are already executable
            }
          }
        }
      }

      // 6. Privacy self-check
      const stagedFiles = listProjectFilesForAudit(stageDir);
      const bad = stagedFiles.filter((rel) => FORBIDDEN_PATTERNS.some((re) => re.test(rel)));
      if (bad.length > 0) {
        throw new Error(`隐私核验失败，发现禁止打包的文件：${bad.join(', ')}`);
      }

      // 7. Create final output archive & SHA-256
      const outPath = path.join(RELEASE_DIR, target.assetName);
      const shaPath = path.join(RELEASE_DIR, `${target.assetName}.sha256`);
      createOutputArchive(targetWork, bundleFolderName, outPath, target.archiveExt);
      const sha256 = sha256File(outPath);
      const sizeBytes = fs.statSync(outPath).size;
      fs.writeFileSync(shaPath, `${sha256}  ${target.assetName}\n`, 'utf8');

      const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
      console.log(
        `[pack:portable] 已生成 ${target.assetName} (${sizeMb} MB, SHA-256: ${sha256.slice(0, 16)}...)`
      );
      manifestItems.push({
        target: target.id,
        label: target.label,
        assetName: target.assetName,
        launcher: target.launcher,
        nodeVersion,
        sizeBytes,
        sha256,
      });
    }

    const manifestPath = path.join(RELEASE_DIR, 'portable-manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          version,
          commitSha,
          commitShort,
          nodeVersion,
          builtAt,
          items: manifestItems,
        },
        null,
        2
      ),
      'utf8'
    );
    console.log(`\n[pack:portable] 全部完成，清单已写入 ${manifestPath}`);
  } finally {
    try {
      fs.rmSync(tmpWork, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

main().catch((err) => {
  console.error('[pack:portable] 失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
