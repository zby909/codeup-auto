import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH, PORT, ROOT_DIR } from './config.js';

export function resolveCanonicalLockPath(rawDbPath: string): string {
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

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

type LockFileInspection =
  | { state: 'missing' }
  | {
      state: 'valid';
      pid: number;
      port?: number;
      ageMs: number;
      dev: number;
      ino: number;
      mtimeMs: number;
    }
  | {
      state: 'corrupt';
      ageMs: number;
      dev: number;
      ino: number;
      mtimeMs: number;
    }
  | {
      state: 'unreadable';
      code: string;
      message: string;
    };

/**
 * Pi P1-08: Strictly distinguish `ENOENT`, readable valid JSON, readable corrupt JSON,
 * and filesystem read/permission/I/O errors (`EACCES`, `EPERM`, `EBUSY`, `EIO`) so an
 * unreadable active lock file is NEVER mistaken for a stale lock and unlinked.
 */
function inspectLockFile(lockPath: string): LockFileInspection {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code || '';
    if (code === 'ENOENT') return { state: 'missing' };
    return {
      state: 'unreadable',
      code,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      state: 'unreadable',
      code: 'EINVAL',
      message: '锁路径为非普通文件或符号链接',
    };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code || '';
    if (code === 'ENOENT') return { state: 'missing' };
    return {
      state: 'unreadable',
      code,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const ageMs = Math.max(0, Date.now() - st.mtimeMs);
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; port?: unknown };
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return {
        state: 'valid',
        pid: parsed.pid,
        port: typeof parsed.port === 'number' ? parsed.port : undefined,
        ageMs,
        dev: st.dev,
        ino: st.ino,
        mtimeMs: st.mtimeMs,
      };
    }
  } catch {
    // fall through to corrupt state
  }
  return {
    state: 'corrupt',
    ageMs,
    dev: st.dev,
    ino: st.ino,
    mtimeMs: st.mtimeMs,
  };
}

let heldLockPath: string | null = null;

export function acquireDbInstanceLock(
  rawDbPath = DB_PATH,
  opts?: { port?: number; rootDir?: string }
): { ok: true; lockPath: string } | { ok: false; ownerPid?: number; ownerPort?: number; reason?: string } {
  const lockPath = resolveCanonicalLockPath(rawDbPath);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = JSON.stringify({
    pid: process.pid,
    port: opts?.port ?? PORT,
    rootDir: opts?.rootDir ?? ROOT_DIR,
    startedAt: Date.now(),
  });
  const CORRUPT_RECLAIM_MIN_AGE_MS = 10_000;

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      heldLockPath = lockPath;
      return { ok: true, lockPath };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        return {
          ok: false,
          reason: `无法创建数据库实例锁文件 ${lockPath}（${err instanceof Error ? err.message : String(err)}）`,
        };
      }

      const outerInspect = inspectLockFile(lockPath);
      if (outerInspect.state === 'missing') {
        continue;
      }
      if (outerInspect.state === 'unreadable') {
        if (outerInspect.code === 'EBUSY' && attempt < 4) {
          sleepSyncBrief(80);
          continue;
        }
        return {
          ok: false,
          reason: `无法读取数据库实例锁文件 ${lockPath}（${outerInspect.code || outerInspect.message}），为防止误删活跃实例锁已拒绝启动`,
        };
      }
      if (outerInspect.state === 'valid') {
        if (outerInspect.pid !== process.pid && isPidAlive(outerInspect.pid)) {
          return { ok: false, ownerPid: outerInspect.pid, ownerPort: outerInspect.port };
        }
      } else if (outerInspect.state === 'corrupt') {
        // Concurrent starter may still be writing the file: never unlink a freshly created corrupt/empty lock
        if (outerInspect.ageMs < CORRUPT_RECLAIM_MIN_AGE_MS) {
          if (attempt < 4) {
            sleepSyncBrief(80);
            continue;
          }
          return {
            ok: false,
            reason: `数据库实例锁文件 ${lockPath} 尚未写入完成或内容暂不可解析，已拒绝覆盖启动`,
          };
        }
      }

      // Inter-process atomic stale lock reclamation via `.reclaim` mutex (R2-P2-06: owner token + identity verified)
      const reclaimLockPath = `${lockPath}.reclaim`;
      const reclaimToken = crypto.randomUUID();
      let ownsReclaim = false;
      try {
        const rfd = fs.openSync(reclaimLockPath, 'wx');
        try {
          fs.writeFileSync(
            rfd,
            JSON.stringify({ pid: process.pid, token: reclaimToken, at: Date.now() }),
            'utf8'
          );
        } finally {
          fs.closeSync(rfd);
        }
        ownsReclaim = true;
      } catch (rErr) {
        if ((rErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
          const rInspect = inspectLockFile(reclaimLockPath);
          if (rInspect.state === 'missing') {
            continue;
          }
          if (rInspect.state === 'valid' && isPidAlive(rInspect.pid)) {
            sleepSyncBrief(80);
            continue;
          }
          if (rInspect.state === 'corrupt' && rInspect.ageMs < CORRUPT_RECLAIM_MIN_AGE_MS) {
            sleepSyncBrief(80);
            continue;
          }
          // R2-P2-06: Never unlink a stale `.reclaim` file by path (path-based unlink has a
          // check-then-delete race when two starters reclaim concurrently). Fail closed with
          // an explicit message so the operator can verify no live instance exists and remove it.
          const staleDesc =
            rInspect.state === 'valid'
              ? `原协调进程 PID=${rInspect.pid} 已退出`
              : rInspect.state === 'corrupt'
                ? '协调锁文件内容异常'
                : `${rInspect.code || rInspect.message}`;
          return {
            ok: false,
            reason: `检测到遗留的数据库锁回收协调文件 ${reclaimLockPath}（${staleDesc}），为避免并发竞争误删新锁未自动清除；请确认无其他工作台实例后手动删除该文件再启动`,
          };
        }
        return { ok: false, reason: `无法协调回收陈旧数据库锁 ${lockPath}` };
      }

      try {
        // Re-inspect inside `.reclaim` mutex: NEVER unlink on unreadable/EACCES or fresh corrupt locks!
        const innerInspect = inspectLockFile(lockPath);
        if (innerInspect.state === 'unreadable') {
          return {
            ok: false,
            reason: `无法读取数据库实例锁文件 ${lockPath}（${innerInspect.code || innerInspect.message}），为防止误删活跃实例锁已拒绝启动`,
          };
        }
        if (innerInspect.state === 'valid') {
          if (innerInspect.pid !== process.pid && isPidAlive(innerInspect.pid)) {
            return { ok: false, ownerPid: innerInspect.pid, ownerPort: innerInspect.port };
          }
          // Verify file identity has not changed between inspect & unlink
          const beforeUnlink = fs.lstatSync(lockPath);
          if (
            beforeUnlink.dev !== innerInspect.dev ||
            beforeUnlink.ino !== innerInspect.ino ||
            beforeUnlink.mtimeMs !== innerInspect.mtimeMs
          ) {
            continue;
          }
          fs.unlinkSync(lockPath);
        } else if (innerInspect.state === 'corrupt') {
          if (innerInspect.ageMs < CORRUPT_RECLAIM_MIN_AGE_MS) {
            sleepSyncBrief(80);
            continue;
          }
          const beforeUnlink = fs.lstatSync(lockPath);
          if (
            beforeUnlink.dev !== innerInspect.dev ||
            beforeUnlink.ino !== innerInspect.ino ||
            beforeUnlink.mtimeMs !== innerInspect.mtimeMs
          ) {
            continue;
          }
          fs.unlinkSync(lockPath);
        }

        try {
          const fd = fs.openSync(lockPath, 'wx');
          try {
            fs.writeFileSync(fd, payload, 'utf8');
          } finally {
            fs.closeSync(fd);
          }
          heldLockPath = lockPath;
          return { ok: true, lockPath };
        } catch {
          // Retry in outer loop if someone raced right after unlink
        }
      } finally {
        if (ownsReclaim) {
          try {
            const rawReclaim = fs.readFileSync(reclaimLockPath, 'utf8');
            const parsedReclaim = JSON.parse(rawReclaim) as { pid?: number; token?: string };
            if (parsedReclaim?.pid === process.pid && parsedReclaim?.token === reclaimToken) {
              fs.unlinkSync(reclaimLockPath);
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return { ok: false, reason: `竞争获取数据库实例锁 ${lockPath} 失败，请稍后重试` };
}

export function releaseDbInstanceLock(explicitLockPath?: string): void {
  const target = explicitLockPath || heldLockPath;
  if (!target) return;
  if (!explicitLockPath || explicitLockPath === heldLockPath) {
    heldLockPath = null;
  }
  try {
    if (fs.existsSync(target)) {
      const existing = JSON.parse(fs.readFileSync(target, 'utf8')) as { pid?: number };
      if (existing.pid === process.pid) {
        fs.unlinkSync(target);
      }
    }
  } catch {
    // ignore
  }
}
