import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 4318);
const isWin = process.platform === 'win32';

function printHeader() {
  console.log('============================================================');
  console.log('  Codeup Auto - AI 研发工作台 (一键启动)');
  console.log('============================================================');
}

function checkNodeVersion() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 5)) {
    console.error(
      `[错误] 当前 Node.js 版本为 v${process.versions.node}，内置 SQLite 需要 Node.js >= 22.5.0（推荐 22.13+ 或 24 LTS）。`
    );
    console.error('       下载地址：https://nodejs.org/');
    process.exit(1);
  }
}

function needsExperimentalSqliteFlag() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  return (maj === 22 && min >= 5 && min < 13) || (maj === 23 && min < 4);
}

function commandExists(cmd) {
  const probe = spawnSync(isWin ? 'where.exe' : 'which', [cmd], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return probe.status === 0;
}

function resolvePnpmCommand() {
  if (commandExists('pnpm')) return { bin: isWin ? 'pnpm.cmd' : 'pnpm', prefixArgs: [] };
  if (commandExists('corepack')) {
    return { bin: isWin ? 'corepack.cmd' : 'corepack', prefixArgs: ['pnpm'] };
  }
  return { bin: isWin ? 'npx.cmd' : 'npx', prefixArgs: ['--yes', 'pnpm'] };
}

function runPnpm(args, stepLabel) {
  const { bin, prefixArgs } = resolvePnpmCommand();
  const fullArgs = [...prefixArgs, ...args];
  console.log(`${stepLabel}（执行: ${bin} ${fullArgs.join(' ')}）...`);
  const res = spawnSync(bin, fullArgs, {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    shell: isWin,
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

function getHandoffMarkerPath(port) {
  return path.join(ROOT_DIR, '.data', `.starter-handoff-${port}`);
}

function markStarterHandoff(port) {
  try {
    const marker = getHandoffMarkerPath(port);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, String(Date.now()), 'utf8');
  } catch {
    // ignore
  }
}

function wasRecentlyReplacedByStarter(port) {
  try {
    const marker = getHandoffMarkerPath(port);
    if (!fs.existsSync(marker)) return false;
    const ts = Number(fs.readFileSync(marker, 'utf8').trim());
    return Number.isFinite(ts) && Date.now() - ts >= 0 && Date.now() - ts < 5_000;
  } catch {
    return false;
  }
}

function freeListeningPort(port) {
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
    if (pids.size > 0) {
      markStarterHandoff(port);
    }
    for (const pid of pids) {
      console.log(`      发现旧服务进程 PID=${pid}，正在停止进程树...`);
      spawnSync('taskkill.exe', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
    }
  } else {
    const res = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    for (const raw of (res.stdout || '').split(/\r?\n/)) {
      const pid = Number(raw.trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        pids.add(pid);
      }
    }
    if (pids.size > 0) {
      markStarterHandoff(port);
    }
    for (const pid of pids) {
      console.log(`      发现旧服务进程 PID=${pid}，正在停止...`);
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  if (pids.size > 0) {
    sleepSync(450);
  }
}

function main() {
  printHeader();
  checkNodeVersion();

  if (!commandExists('git')) {
    console.error('[错误] 未检测到 Git！请先安装 Git 并确保 git 命令在 PATH 中。');
    process.exit(1);
  }

  const rootNm = path.join(ROOT_DIR, 'node_modules');
  const serverNm = path.join(ROOT_DIR, 'server', 'node_modules');
  if (!fs.existsSync(rootNm) || !fs.existsSync(serverNm)) {
    runPnpm(['install'], '[1/3] 首次启动：正在安装依赖');
  }

  const serverEntry = path.join(ROOT_DIR, 'server', 'dist', 'index.js');
  const webEntry = path.join(ROOT_DIR, 'web', 'dist', 'index.html');
  if (!fs.existsSync(serverEntry) || !fs.existsSync(webEntry)) {
    runPnpm(['build'], '[2/3] 未找到构建产物，正在构建前后端');
  }

  freeListeningPort(PORT);

  console.log('');
  console.log(`[Codeup Auto] 正在启动本地服务，就绪后自动打开 http://127.0.0.1:${PORT}`);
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
    const child = spawn(process.execPath, serverArgs, {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: {
        ...process.env,
        PORT: String(PORT),
        CODEUP_MANAGED_BY_STARTER: '1',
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

      if (userSignaled || (isWin && code === 1 && wasRecentlyReplacedByStarter(PORT))) {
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

  launchServer(true);
}

main();
