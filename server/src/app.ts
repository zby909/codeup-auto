import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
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

const COMPRESSIBLE_STATIC_MIME: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const MAX_COMPRESSED_STATIC_CACHE_ENTRIES = 64;

function createCompressedStaticMiddleware(distDir: string): express.RequestHandler {
  const rootResolved = path.resolve(distDir);
  const cache = new Map<string, { stamp: string; etag: string; body: Buffer }>();

  const setCacheHeaders = (res: express.Response, relPosix: string) => {
    if (relPosix.startsWith('assets/')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (relPosix === 'index.html' || relPosix.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  };

  return (req, res, next) => {
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      next();
      return;
    }
    if (req.headers.range) {
      next();
      return;
    }
    const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
    const encoding: 'br' | 'gzip' | null = /\bbr\b/.test(accept)
      ? 'br'
      : /\bgzip\b/.test(accept)
        ? 'gzip'
        : null;
    if (!encoding) {
      next();
      return;
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(req.path || '/');
    } catch {
      next();
      return;
    }
    if (decodedPath.toLowerCase().startsWith('/api')) {
      next();
      return;
    }
    const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const ext = path.extname(relPath).toLowerCase();
    const mime = COMPRESSIBLE_STATIC_MIME[ext];
    if (!mime) {
      next();
      return;
    }
    const candidate = path.resolve(rootResolved, relPath);
    const relCheck = path.relative(rootResolved, candidate);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      next();
      return;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        next();
        return;
      }
      const realRoot = fs.realpathSync(rootResolved);
      const realCand = fs.realpathSync(candidate);
      const realRel = path.relative(realRoot, realCand);
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        next();
        return;
      }
    } catch {
      next();
      return;
    }
    if (stat.size < 1024 || stat.size > 5 * 1024 * 1024) {
      next();
      return;
    }

    const relPosix = relCheck.split(path.sep).join('/');
    const stamp = `${Math.floor(stat.mtimeMs)}:${stat.size}`;
    const cacheKey = `${relPosix}\0${encoding}`;
    let cached = cache.get(cacheKey);
    if (!cached || cached.stamp !== stamp) {
      try {
        const raw = fs.readFileSync(candidate);
        const body =
          encoding === 'br'
            ? zlib.brotliCompressSync(raw, {
                params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
              })
            : zlib.gzipSync(raw, { level: 6 });
        const etag = `W/"${stamp}-${encoding}"`;
        cached = { stamp, etag, body };
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
        if (cache.size > MAX_COMPRESSED_STATIC_CACHE_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
      } catch {
        next();
        return;
      }
    }

    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Encoding', encoding);
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('ETag', cached.etag);
    setCacheHeaders(res, relPosix);

    if (req.headers['if-none-match'] === cached.etag) {
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Length', String(cached.body.length));
    if (method === 'HEAD') {
      res.status(200).end();
      return;
    }
    res.status(200).end(cached.body);
  };
}

export function createApp(): express.Express {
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

  // Serve built frontend in production mode with gzip/brotli compression and immutable /assets caching
  if (fs.existsSync(WEB_DIST_DIR)) {
    app.use(createCompressedStaticMiddleware(WEB_DIST_DIR));
    app.use(
      express.static(WEB_DIST_DIR, {
        setHeaders(res, filePath) {
          const relPosix = path.relative(WEB_DIST_DIR, filePath).split(path.sep).join('/');
          if (relPosix.startsWith('assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (relPosix === 'index.html' || relPosix.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('/{*splat}', (req, res, next) => {
      if (req.path.toLowerCase().startsWith('/api')) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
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

  return app;
}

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

export function startServer(opts: { releaseLock: () => void }): void {
  const shouldOpenBrowser =
    process.argv.includes('--open') ||
    process.env.OPEN_BROWSER === '1' ||
    process.env.OPEN_BROWSER === 'true';

  const app = createApp();
  const server = app.listen(PORT, '127.0.0.1', () => {
    const dataOwner = ensureDataDirOwner(getDbPath(), {
      dbExistedBeforeOpen: didDbExistBeforeOpen(),
    });
    if (!dataOwner.ok) {
      console.error(
        `[codeup-auto] 数据目录归属校验失败：当前数据目录属于另一数据库（${dataOwner.ownerDbPath}），而非 ${getDbPath()}。请勿让不同数据库共享同一 CODEUP_DATA_DIR，已拒绝启动。`
      );
      opts.releaseLock();
      server.close(() => process.exit(1));
      return;
    }

    const recoveredCount = recoverStaleRunningRuns();
    if (recoveredCount > 0) {
      console.log(
        `[codeup-auto] Recovered ${recoveredCount} stale running task(s) from previous session.`
      );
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
    opts.releaseLock();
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
      opts.releaseLock();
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

  setUpdaterRestartHandler(() => {
    handleShutdown('UPDATE_RESTART', RESTART_EXIT_CODE);
  });

  process.on('SIGINT', () => handleShutdown('SIGINT', 0));
  process.on('SIGTERM', () => handleShutdown('SIGTERM', 0));
}
