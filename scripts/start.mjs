import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';

function printHeader() {
  console.log('============================================================');
  console.log('  Codeup Auto - AI 研发工作台 (一键启动)');
  console.log('============================================================');
}

function checkNodeVersion() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) {
    console.error(
      `[错误] 当前 Node.js 版本为 v${process.versions.node}，本工作台需要 Node.js >= 22.13.0（推荐 22 LTS 或 24 LTS）。`
    );
    console.error('       下载地址：https://nodejs.org/');
    process.exit(1);
  }
}

function needsExperimentalSqliteFlag() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  return (maj === 22 && min >= 5 && min < 13) || (maj === 23 && min < 4);
}

function findCommandPath(cmd) {
  const probe = spawnSync(isWin ? 'where.exe' : 'which', [cmd], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (probe.status !== 0) return '';
  const lines = (probe.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  if (isWin) {
    return lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) || lines[0];
  }
  return lines[0];
}

function resolvePnpmCommand() {
  const pnpmPath = findCommandPath('pnpm');
  if (pnpmPath) return { bin: pnpmPath, prefixArgs: [] };
  const corepackPath = findCommandPath('corepack');
  if (corepackPath) return { bin: corepackPath, prefixArgs: ['pnpm'] };
  const npxPath = findCommandPath('npx');
  return { bin: npxPath || (isWin ? 'npx.cmd' : 'npx'), prefixArgs: ['--yes', 'pnpm'] };
}

function runPnpm(args, stepLabel) {
  const { bin, prefixArgs } = resolvePnpmCommand();
  const fullArgs = [...prefixArgs, ...args];
  const needsShell = isWin && /\.(cmd|bat)$/i.test(bin);
  const spawnBin = needsShell && bin.includes(' ') ? `"${bin}"` : bin;
  console.log(`${stepLabel}（执行: ${bin} ${fullArgs.join(' ')}）...`);
  const res = spawnSync(spawnBin, fullArgs, {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    shell: needsShell,
  });
  if (res.error) {
    console.error(`[错误] 执行 ${bin} 失败：${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[错误] 命令退出码 ${res.status}，请检查上方日志。`);
    process.exit(res.status || 1);
  }
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function markStarterHandoff(marker) {
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, String(Date.now()), 'utf8');
  } catch {
    // ignore
  }
}

function wasRecentlyReplacedByStarter(marker) {
  try {
    if (!fs.existsSync(marker)) return false;
    const ts = Number(fs.readFileSync(marker, 'utf8').trim());
    return Number.isFinite(ts) && Date.now() - ts >= 0 && Date.now() - ts < 5_000;
  } catch {
    return false;
  }
}

async function probeWorkbenchHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.ok === true && data.app === 'codeup-auto') {
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

async function freeListeningPort({ PORT: port, DATA_DIR, DB_PATH, normalizePathForCompare }, marker) {
  console.log(`[3/3] 检查端口 ${port} 占用状态...`);
  const pids = new Set();

  if (isWin) {
    const res = spawnSync('netstat.exe', ['-ano'], { encoding: 'utf8', windowsHide: true });
    const lines = (res.stdout || '').split(/\r?\n/);
    for (const line of lines) {
      if (!line.includes(`:${port} `) && !line.includes(`:${port}\t`)) continue;
      if (!/LISTENING/i.test(line)) continue;
      const parts = line.trim().split(/\s+/);
      const pid = Number(parts[parts.length - 1]);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        pids.add(pid);
      }
    }
  } else {
    const res = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    for (const raw of (res.stdout || '').split(/\r?\n/)) {
      const pid = Number(raw.trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        pids.add(pid);
      }
    }
  }

  if (pids.size === 0) return;

  // Verify the listening service is actually THIS Codeup Auto install & idle before terminating
  const health = await probeWorkbenchHealth(port);
  if (!health) {
    console.error(
      `[错误] 端口 ${port} 已被非 Codeup Auto 服务占用（PID=${Array.from(pids).join(', ')}），为避免误杀其他程序已中止启动。`
    );
    console.error(`       请先关闭占用程序，或设置环境变量 PORT=${port + 1} 后重新启动。`);
    process.exit(1);
  }
  if (!health.rootDir || normalizePathForCompare(health.rootDir) !== normalizePathForCompare(ROOT_DIR)) {
    console.error(
      `[错误] 端口 ${port} 正被另一安装目录的工作台实例占用（${health.rootDir || '未知目录'}），已取消覆盖重启。`
    );
    console.error(`       请设置独立端口 PORT=${port + 1} 与独立数据目录后启动。`);
    process.exit(1);
  }
  if (
    !health.dbPath ||
    normalizePathForCompare(health.dbPath) !== normalizePathForCompare(DB_PATH) ||
    (health.dataDir && normalizePathForCompare(health.dataDir) !== normalizePathForCompare(DATA_DIR))
  ) {
    console.error(`[错误] 端口 ${port} 上的工作台使用不同的数据库或数据目录，已取消覆盖重启。请设置独立端口 PORT=${port + 1}。`);
    process.exit(1);
  }
  if (Number(health.activeRunCount || 0) > 0 || health.updating === true) {
    const writeOpsNote =
      Number(health.activeWriteOps || 0) > 0 ? `，含 ${health.activeWriteOps} 项 Git/依赖写操作` : '';
    console.error(
      `[提示] 端口 ${port} 上的工作台实例当前正忙（活动任务=${health.activeRunCount || 0}${writeOpsNote}${health.updating ? '，正在执行自更新' : ''}），为防中断已取消覆盖重启。`
    );
    console.error(`       请直接访问 http://127.0.0.1:${port} 或待任务结束后再重启。`);
    process.exit(1);
  }
  if (!Number.isInteger(health.pid) || !pids.has(health.pid)) {
    console.error(
      `[错误] 端口 ${port} 的健康响应 PID（${health.pid ?? '未知'}）与系统监听进程（${Array.from(pids).join(', ')}）不一致，为避免误杀进程已中止启动。`
    );
    process.exit(1);
  }

  markStarterHandoff(marker);
  const targetPids = [health.pid];
  for (const pid of targetPids) {
    console.log(`      发现空闲的旧工作台进程 PID=${pid}，正在停止...`);
    if (isWin) {
      spawnSync('taskkill.exe', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  // Wait for the previous workbench process to finish releasing the port and SQLite DB lock
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err && err.code === 'EPERM';
    }
  };
  const stopDeadline = Date.now() + 5_000;
  const killEscalateAt = Date.now() + 3_000;
  let escalatedKill = false;
  while (Date.now() < stopDeadline) {
    const stillAlive = targetPids.filter(isPidAlive);
    if (stillAlive.length === 0) break;
    if (!isWin && !escalatedKill && Date.now() >= killEscalateAt) {
      escalatedKill = true;
      for (const pid of stillAlive) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    sleepSync(100);
  }
}

async function main() {
  printHeader();
  checkNodeVersion();

  if (!findCommandPath('git')) {
    console.error('[错误] 未检测到 Git！请先安装 Git 并确保 git 命令在 PATH 中。');
    process.exit(1);
  }

  const serverEntry = path.join(ROOT_DIR, 'server', 'dist', 'index.js');
  const webEntry = path.join(ROOT_DIR, 'web', 'dist', 'index.html');
  const needsBuild = !fs.existsSync(serverEntry) || !fs.existsSync(webEntry) ||
    !fs.existsSync(path.join(ROOT_DIR, 'server', 'dist', 'config.js'));
  const hasDependencies = (project, includeDev) => {
    const dir = path.join(ROOT_DIR, project);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const deps = includeDev ? { ...pkg.dependencies, ...pkg.devDependencies } : pkg.dependencies;
    return Object.keys(deps).every((name) =>
      fs.existsSync(path.join(dir, 'node_modules', name, 'package.json'))
    );
  };
  if (!hasDependencies('server', needsBuild) || (needsBuild && !hasDependencies('web', true))) {
    runPnpm(['install'], '[1/3] 正在补齐所需依赖');
  }
  if (needsBuild) {
    runPnpm(['build'], '[2/3] 未找到构建产物，正在构建前后端');
  }

  // Resolve relative data paths against the same cwd as the server child.
  process.chdir(ROOT_DIR);
  const config = await import('../server/dist/config.js');
  const { PORT, DATA_DIR } = config;
  const marker = path.join(DATA_DIR, `.starter-handoff-${PORT}`);
  await freeListeningPort(config, marker);
  const noOpenFlag = process.argv.includes('--no-open');

  console.log('');
  console.log(`[Codeup Auto] 正在启动本地服务${noOpenFlag || process.env.OPEN_BROWSER === '0' ? '' : '，就绪后自动打开'} http://127.0.0.1:${PORT}`);
  console.log('[提示] 运行期间请勿关闭此窗口；按 Ctrl+C 可安全停止服务。');
  console.log('');

  const RESTART_EXIT_CODE = 75;
  let activeChild = null;
  let userSignaled = false;

  const forwardSignal = (sig) => {
    userSignaled = true;
    try {
      activeChild?.kill(sig);
    } catch {
      // ignore
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  const launchServer = (openBrowser) => {
    const serverArgs = [];
    if (needsExperimentalSqliteFlag()) {
      serverArgs.push('--experimental-sqlite');
    }
    serverArgs.push(serverEntry);
    if (openBrowser && process.env.OPEN_BROWSER !== '0') {
      serverArgs.push('--open');
    }
    const hasConsole = Boolean(process.stdout.isTTY || process.stderr.isTTY);
    const child = spawn(process.execPath, serverArgs, {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: {
        ...process.env,
        PORT: String(PORT),
        CODEUP_MANAGED_BY_STARTER: '1',
        CODEUP_HAS_CONSOLE: hasConsole ? '1' : '0',
      },
    });
    activeChild = child;

    child.on('exit', (code) => {
      if (code === RESTART_EXIT_CODE && !userSignaled) {
        console.log('');
        console.log('[Codeup Auto] 检测到更新完成，正在原窗口平滑重启服务...');
        console.log('');
        setTimeout(() => launchServer(false), 350);
        return;
      }

      if (userSignaled || (isWin && code === 1 && wasRecentlyReplacedByStarter(marker))) {
        // Terminated intentionally (Ctrl+C or explicitly replaced by a newer 启动工作台.cmd):
        // exit 0 so old cmd windows close cleanly instead of lingering on `pause`.
        process.exit(0);
      }
      if (code && code !== 0) {
        console.error(`\n[Codeup Auto] 服务异常退出（code=${code}），请查看上方日志。`);
      }
      process.exit(code ?? 0);
    });
  };

  launchServer(!noOpenFlag);
}

void main();
