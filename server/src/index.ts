import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import {
  DATA_DIR,
  ensureDataDirOwner,
  ensureDataDirs,
  PORT,
  ROOT_DIR,
  WEB_DIST_DIR,
} from './config.js';
import { didDbExistBeforeOpen, getDbPath, recoverStaleRunningRuns } from './db/index.js';
import { cleanupOrphanMergeWorktrees } from './git/service.js';
import { reposRouter } from './routes/repos.js';
import { runsRouter } from './routes/runs.js';
import { settingsRouter } from './routes/settings.js';
import { updaterRouter } from './routes/updater.js';
import { uploadsRouter } from './routes/uploads.js';
import { yunxiaoRouter } from './routes/yunxiao.js';
import { sweepStaleRunnerTempFiles } from './runners/context-sync.js';
import { abortAllActiveRuns, getActiveRunIds } from './runners/manager.js';
import { closeAllSseStreams } from './runners/stream-hub.js';
import {
  getActiveWriteOperationCount,
  getPendingRunStartCount,
  isServerShuttingDown,
  markServerShuttingDown,
} from './runners/runtime-state.js';
import { isUpdateInProgress, RESTART_EXIT_CODE, setUpdaterRestartHandler } from './updater/service.js';

ensureDataDirs();

const webPort = Number(process.env.WEB_PORT || 5178);
const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${webPort}`,
  `http://localhost:${webPort}`,
  'http://127.0.0.1:5173',
  'http://localhost:5173',
]);

const app = express();
app.use((req, res, next) => {
  // DNS-rebinding & CSRF guard: only allow loopback Host headers and trusted localhost Origins
  const host = (req.headers.host || '').trim().toLowerCase();
  const isLoopbackHost =
    !host ||
    host === 'localhost' ||
    host.startsWith('localhost:') ||
    host === '127.0.0.1' ||
    host.startsWith('127.0.0.1:') ||
    host === '[::1]' ||
    host.startsWith('[::1]:');
  if (!isLoopbackHost) {
    res.status(403).json({ error: '禁止非本机 Host 访问工作台服务' });
    return;
  }

  const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
  if (isMutating) {
    if (isServerShuttingDown()) {
      res.status(503).json({ error: '服务正在关闭或重启，暂不接受新的写操作，请稍后重试' });
      return;
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const fetchSite =
      typeof req.headers['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].trim().toLowerCase()
        : '';
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      res.status(403).json({ error: '禁止跨站 Origin 调用本机写操作接口' });
      return;
    }
    if (fetchSite === 'cross-site') {
      res.status(403).json({ error: '禁止跨站请求调用本机写操作接口' });
      return;
    }
  }
  next();
});
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || ALLOWED_ORIGINS.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
  })
);
app.use(express.json({ limit: '30mb' }));

app.get('/api/health', (_req, res) => {
  const activeWriteOps = getActiveWriteOperationCount();
  res.json({
    ok: true,
    app: 'codeup-auto',
    pid: process.pid,
    rootDir: ROOT_DIR,
    dataDir: DATA_DIR,
    dbPath: getDbPath(),
    activeRunCount: getActiveRunIds().length + getPendingRunStartCount() + activeWriteOps,
    activeWriteOps,
    updating: isUpdateInProgress(),
    time: new Date().toISOString(),
  });
});

app.use('/api/settings', settingsRouter);
app.use('/api/repos', reposRouter);
app.use('/api/yunxiao', yunxiaoRouter);
app.use('/api/runs', runsRouter);
app.use('/api/uploads', uploadsRouter);
app.use('/api/updater', updaterRouter);

// Serve built frontend in production mode
if (fs.existsSync(WEB_DIST_DIR)) {
  app.use(express.static(WEB_DIST_DIR));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.toLowerCase().startsWith('/api')) {
      next();
      return;
    }
    res.sendFile('index.html', { root: WEB_DIST_DIR, dotfiles: 'allow' });
  });
}

app.use(
  (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    const status =
      typeof err === 'object' &&
      err !== null &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message = err instanceof Error ? err.message : String(err);
    res.status(status).json({ error: message });
  }
);

function openBrowserUrl(url: string): void {
  try {
    let child: ReturnType<typeof spawn>;
    if (process.platform === 'win32') {
      child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {
      // ignore async spawn failure in headless environments
    });
    child.unref();
  } catch {
    // ignore browser launch failure in headless environments
  }
}

const shouldOpenBrowser =
  process.argv.includes('--open') || process.env.OPEN_BROWSER === '1' || process.env.OPEN_BROWSER === 'true';

function resolveCanonicalLockPath(rawDbPath: string): string {
  const realpathFn = fs.realpathSync.native ?? fs.realpathSync;
  let canonical = path.resolve(rawDbPath);
  try {
    canonical = realpathFn(canonical);
  } catch {
    try {
      canonical = path.join(realpathFn(path.dirname(canonical)), path.basename(canonical));
    } catch {
      // keep resolved path
    }
  }
  return `${canonical}.instance.lock`;
}

function sleepSyncBrief(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

const DB_LOCK_PATH = resolveCanonicalLockPath(getDbPath());
let ownsDbLock = false;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function acquireDbInstanceLock():
  | { ok: true }
  | { ok: false; ownerPid?: number; ownerPort?: number; reason?: string } {
  const payload = JSON.stringify({
    pid: process.pid,
    port: PORT,
    rootDir: ROOT_DIR,
    startedAt: Date.now(),
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(DB_LOCK_PATH, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      ownsDbLock = true;
      return { ok: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        return {
          ok: false,
          reason: `无法创建数据库实例锁文件 ${DB_LOCK_PATH}（${err instanceof Error ? err.message : String(err)}）`,
        };
      }
      // Lock file already exists: inspect owner PID carefully without racing a concurrent writer
      let parsedOwner: { pid?: number; port?: number } | null = null;
      let fileAgeMs = 0;
      try {
        const st = fs.statSync(DB_LOCK_PATH);
        fileAgeMs = Date.now() - st.mtimeMs;
        parsedOwner = JSON.parse(fs.readFileSync(DB_LOCK_PATH, 'utf8')) as {
          pid?: number;
          port?: number;
        };
      } catch {
        // Concurrent starter may still be writing the file: wait briefly instead of unlinking a fresh lock
        if (fileAgeMs < 5_000 && attempt < 4) {
          sleepSyncBrief(80);
          continue;
        }
        if (fileAgeMs < 5_000) {
          return { ok: false, reason: `数据库实例锁文件 ${DB_LOCK_PATH} 正被并发写入，已拒绝启动` };
        }
      }
      if (parsedOwner?.pid && parsedOwner.pid !== process.pid && isPidAlive(parsedOwner.pid)) {
        return { ok: false, ownerPid: parsedOwner.pid, ownerPort: parsedOwner.port };
      }
      // Inter-process atomic stale lock reclamation: acquire a short-lived `.reclaim` mutex via
      // `openSync('wx')`, re-verify the lock file is STILL stale, unlink it, and immediately create
      // our own `DB_LOCK_PATH` while holding `.reclaim` so two racing starters can never delete each other's new lock.
      const reclaimLockPath = `${DB_LOCK_PATH}.reclaim`;
      let ownsReclaim = false;
      try {
        const rfd = fs.openSync(reclaimLockPath, 'wx');
        try {
          fs.writeFileSync(rfd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
        } finally {
          fs.closeSync(rfd);
        }
        ownsReclaim = true;
      } catch (rErr) {
        if ((rErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
          // NEVER unlink `.reclaim` solely by age while its holder PID is still alive!
          // Only unlink if its recorded owner PID is confirmed dead (or file is corrupt AND >10s old).
          try {
            const rst = fs.statSync(reclaimLockPath);
            let holderAlive = false;
            try {
              const rOwner = JSON.parse(fs.readFileSync(reclaimLockPath, 'utf8')) as {
                pid?: number;
              };
              if (rOwner?.pid && isPidAlive(rOwner.pid)) {
                holderAlive = true;
              }
            } catch {
              holderAlive = Date.now() - rst.mtimeMs < 10_000;
            }
            if (!holderAlive) {
              fs.unlinkSync(reclaimLockPath);
            }
          } catch {
            // ignore
          }
          sleepSyncBrief(80);
          continue;
        }
        return { ok: false, reason: `无法协调回收陈旧数据库锁 ${DB_LOCK_PATH}` };
      }
      try {
        // Re-read inside `.reclaim` mutex to ensure a live process did NOT replace it in the meantime
        let stillStale = true;
        try {
          const latest = JSON.parse(fs.readFileSync(DB_LOCK_PATH, 'utf8')) as {
            pid?: number;
            port?: number;
          };
          if (latest?.pid && latest.pid !== process.pid && isPidAlive(latest.pid)) {
            return { ok: false, ownerPid: latest.pid, ownerPort: latest.port };
          }
        } catch (readErr) {
          if ((readErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
            stillStale = false;
          }
        }
        if (stillStale) {
          try {
            fs.unlinkSync(DB_LOCK_PATH);
          } catch {
            // ignore
          }
        }
        try {
          const fd = fs.openSync(DB_LOCK_PATH, 'wx');
          try {
            fs.writeFileSync(fd, payload, 'utf8');
          } finally {
            fs.closeSync(fd);
          }
          ownsDbLock = true;
          return { ok: true };
        } catch {
          // Retry in outer loop if someone raced right after unlink
        }
      } finally {
        if (ownsReclaim) {
          try {
            fs.unlinkSync(reclaimLockPath);
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return { ok: false, reason: `竞争获取数据库实例锁 ${DB_LOCK_PATH} 失败，请稍后重试` };
}

function releaseDbInstanceLock(): void {
  if (!ownsDbLock) return;
  ownsDbLock = false;
  try {
    if (fs.existsSync(DB_LOCK_PATH)) {
      const existing = JSON.parse(fs.readFileSync(DB_LOCK_PATH, 'utf8')) as { pid?: number };
      if (existing.pid === process.pid) {
        fs.unlinkSync(DB_LOCK_PATH);
      }
    }
  } catch {
    // ignore
  }
}

const server = app.listen(PORT, '127.0.0.1', () => {
  // Acquire per-DB exclusive instance lock BEFORE recovery so launching a second port against
  // the same SQLite database can NEVER mark the primary instance's active runs as aborted.
  const lock = acquireDbInstanceLock();
  if (!lock.ok) {
    const msg = lock.ownerPid
      ? `[codeup-auto] 检测到数据库 ${getDbPath()} 正被另一个工作台实例占用（PID=${lock.ownerPid}${lock.ownerPort ? `, PORT=${lock.ownerPort}` : ''}），已拒绝重复启动以保护运行中的任务。如需多开实例，请同时设置独立的 PORT 与 CODEUP_DB_PATH。`
      : `[codeup-auto] ${lock.reason || '获取数据库实例锁失败'}，已拒绝启动以防止并发破坏数据。`;
    console.error(msg);
    server.close(() => process.exit(1));
    return;
  }

  const dataOwner = ensureDataDirOwner(getDbPath(), {
    dbExistedBeforeOpen: didDbExistBeforeOpen(),
  });
  if (!dataOwner.ok) {
    console.error(
      `[codeup-auto] 数据目录归属校验失败：当前数据目录属于另一数据库（${dataOwner.ownerDbPath}），而非 ${getDbPath()}。请勿让不同数据库共享同一 CODEUP_DATA_DIR，已拒绝启动。`
    );
    releaseDbInstanceLock();
    server.close(() => process.exit(1));
    return;
  }

  const recoveredCount = recoverStaleRunningRuns();
  if (recoveredCount > 0) {
    console.log(`[codeup-auto] Recovered ${recoveredCount} stale running task(s) from previous session.`);
  }
  const sweptTemps = sweepStaleRunnerTempFiles();
  if (sweptTemps.removed > 0) {
    console.log(
      `[codeup-auto] Swept ${sweptTemps.removed} stale runner temp file(s) from run-assets.`
    );
  }
  void cleanupOrphanMergeWorktrees()
    .then(({ removed, remaining, details }) => {
      if (removed > 0 || remaining > 0) {
        console.log(
          `[codeup-auto] Temporary merge worktree sweep: removed=${removed}, remaining=${remaining}`
        );
      }
      for (const item of details || []) {
        if (item.status === 'remaining') {
          console.warn(
            `[codeup-auto] Retained temporary merge worktree: path=${item.worktreePath} branch=${item.targetBranch || '-'} phase=${item.phase || '-'} reason=${item.reason || 'unknown'}`
          );
        }
      }
    })
    .catch((err) => {
      console.warn('[codeup-auto] Temporary merge worktree sweep failed:', err);
    });
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`[codeup-auto] Server running at ${url}`);
  if (shouldOpenBrowser) {
    openBrowserUrl(url);
  }
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `[codeup-auto] 端口 ${PORT} 已被占用。请关闭已有工作台进程，或设置环境变量 PORT=4319 后重新启动。`
    );
    process.exit(1);
  }
  throw err;
});

// Disable Node's default 5-minute requestTimeout so long-lived SSE streams never silently drop
server.requestTimeout = 0;
server.headersTimeout = 65_000;

function handleShutdown(signal: string, exitCode = 0): void {
  if (isServerShuttingDown()) return;
  markServerShuttingDown();
  console.log(`[codeup-auto] Received ${signal}, shutting down active runs...`);
  try {
    abortAllActiveRuns('shutdown');
  } catch {
    // ignore
  }
  const finalizeExit = () => {
    releaseDbInstanceLock();
    process.exit(exitCode);
  };
  let closed = false;
  // Close active SSE streams immediately so browser tabs don't hold the server open for 1.5s+
  try {
    closeAllSseStreams();
  } catch {
    // ignore
  }
  server.close(() => {
    closed = true;
  });
  // Drop idle/SSE keep-alive sockets so restart never hangs on EADDRINUSE
  server.closeIdleConnections?.();
  const maxWaitMs = 8_000;
  const startedAt = Date.now();
  const poll = setInterval(() => {
    const remainingWrites = getActiveWriteOperationCount();
    const elapsed = Date.now() - startedAt;
    if (remainingWrites === 0 && (closed || elapsed >= 1_500)) {
      clearInterval(poll);
      server.closeAllConnections?.();
      finalizeExit();
      return;
    }
    if (elapsed >= maxWaitMs) {
      clearInterval(poll);
      console.warn(
        `[codeup-auto] Shutdown wait timed out after ${maxWaitMs}ms with ${remainingWrites} active write operation(s); exiting.`
      );
      server.closeAllConnections?.();
      finalizeExit();
    }
  }, 150);
}

process.on('exit', releaseDbInstanceLock);

setUpdaterRestartHandler(() => {
  handleShutdown('UPDATE_RESTART', RESTART_EXIT_CODE);
});

process.on('SIGINT', () => handleShutdown('SIGINT', 0));
process.on('SIGTERM', () => handleShutdown('SIGTERM', 0));
