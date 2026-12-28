import fs from 'node:fs';
import { DB_PATH, ensureDataDirOwner, ensureDataDirs } from './config.js';
import { acquireDbInstanceLock, releaseDbInstanceLock } from './db-lock.js';

// Backend P1-2: Acquire the exclusive per-DB instance lock and validate data-dir ownership
// BEFORE dynamically importing `./app.js` / `./db/index.js`, so a duplicate instance can NEVER
// open SQLite, touch WAL files, or run schema migrations against an occupied database.
ensureDataDirs();

const lock = acquireDbInstanceLock(DB_PATH);
if (!lock.ok) {
  const msg = lock.ownerPid
    ? `[codeup-auto] 检测到数据库 ${DB_PATH} 正被另一个工作台实例占用（PID=${lock.ownerPid}${lock.ownerPort ? `, PORT=${lock.ownerPort}` : ''}），已拒绝重复启动以保护运行中的任务。如需多开实例，请同时设置独立的 PORT 与 CODEUP_DB_PATH。`
    : `[codeup-auto] ${lock.reason || '获取数据库实例锁失败'}，已拒绝启动以防止并发破坏数据。`;
  console.error(msg);
  process.exit(1);
}

process.on('exit', () => releaseDbInstanceLock());

const preOpenOwner = ensureDataDirOwner(DB_PATH, {
  dbExistedBeforeOpen: fs.existsSync(DB_PATH),
});
if (!preOpenOwner.ok) {
  console.error(
    `[codeup-auto] 数据目录归属校验失败：当前数据目录属于另一数据库（${preOpenOwner.ownerDbPath}），而非 ${DB_PATH}。请勿让不同数据库共享同一 CODEUP_DATA_DIR，已拒绝启动。`
  );
  releaseDbInstanceLock();
  process.exit(1);
}

try {
  const { startServer } = await import('./app.js');
  startServer({ releaseLock: () => releaseDbInstanceLock() });
} catch (err) {
  releaseDbInstanceLock();
  console.error('[codeup-auto] 服务启动失败：', err instanceof Error ? err.message : String(err));
  process.exit(1);
}
