import { spawn } from 'node:child_process';
import fs from 'node:fs';
import cors from 'cors';
import express from 'express';
import { ensureDataDirs, PORT, WEB_DIST_DIR } from './config.js';
import { recoverStaleRunningRuns } from './db/index.js';
import { reposRouter } from './routes/repos.js';
import { runsRouter } from './routes/runs.js';
import { settingsRouter } from './routes/settings.js';
import { updaterRouter } from './routes/updater.js';
import { uploadsRouter } from './routes/uploads.js';
import { yunxiaoRouter } from './routes/yunxiao.js';
import { abortAllActiveRuns } from './runners/manager.js';
import { RESTART_EXIT_CODE, setUpdaterRestartHandler } from './updater/service.js';

ensureDataDirs();

const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  'http://127.0.0.1:5178',
  'http://localhost:5178',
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
  res.json({ ok: true, time: new Date().toISOString() });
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

const server = app.listen(PORT, '127.0.0.1', () => {
  // Recover stale running tasks ONLY after successfully binding PORT so a duplicate
  // launch hitting EADDRINUSE never aborts active tasks of the primary instance.
  const recoveredCount = recoverStaleRunningRuns();
  if (recoveredCount > 0) {
    console.log(`[codeup-auto] Recovered ${recoveredCount} stale running task(s) from previous session.`);
  }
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

let shuttingDown = false;
function handleShutdown(signal: string, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[codeup-auto] Received ${signal}, shutting down active runs...`);
  try {
    abortAllActiveRuns();
  } catch {
    // ignore
  }
  server.close(() => {
    process.exit(exitCode);
  });
  // Drop open SSE keep-alive sockets immediately so restart never hits EADDRINUSE
  server.closeAllConnections?.();
  const forceExit = setTimeout(() => process.exit(exitCode), 2_000);
  forceExit.unref();
}

setUpdaterRestartHandler(() => {
  handleShutdown('UPDATE_RESTART', RESTART_EXIT_CODE);
});

process.on('SIGINT', () => handleShutdown('SIGINT', 0));
process.on('SIGTERM', () => handleShutdown('SIGTERM', 0));
