import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Works from both server/src and server/dist
const SERVER_DIR = path.resolve(__dirname, '..');
export const ROOT_DIR = path.resolve(SERVER_DIR, '..');
const explicitDataDir = process.env.CODEUP_DATA_DIR?.trim();
const explicitDbPath = process.env.CODEUP_DB_PATH?.trim();
export const DATA_DIR = explicitDataDir
  ? path.resolve(explicitDataDir)
  : explicitDbPath
    ? path.dirname(path.resolve(explicitDbPath))
    : path.join(ROOT_DIR, '.data');
export const DB_PATH = explicitDbPath
  ? path.resolve(explicitDbPath)
  : path.join(DATA_DIR, 'workbench.db');
export const DATA_OWNER_FILE = path.join(DATA_DIR, '.data-owner.json');
export const WORKTREES_DIR = path.join(DATA_DIR, 'worktrees');
export const RUN_ASSETS_DIR = path.join(DATA_DIR, 'run-assets');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const PI_SESSIONS_DIR = path.join(DATA_DIR, 'pi-sessions');
const LOCAL_SECRETS_DIR = path.join(ROOT_DIR, '.local');
export const WEB_DIST_DIR = path.join(ROOT_DIR, 'web', 'dist');

export function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  const realpathFn = fs.realpathSync.native ?? fs.realpathSync;
  let real = resolved;
  try {
    real = realpathFn(resolved);
  } catch {
    // target may not exist yet; canonicalize parent dir if possible
    try {
      real = path.join(realpathFn(path.dirname(resolved)), path.basename(resolved));
    } catch {
      // keep logical resolved path
    }
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function hasExistingDataArtifacts(): boolean {
  for (const sub of [WORKTREES_DIR, UPLOADS_DIR, PI_SESSIONS_DIR, RUN_ASSETS_DIR]) {
    try {
      if (fs.existsSync(sub) && fs.readdirSync(sub).length > 0) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function ensureDataDirOwner(
  dbPath: string,
  opts?: { dbExistedBeforeOpen?: boolean }
): { ok: true } | { ok: false; ownerDbPath: string } {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const targetNorm = normalizePathForCompare(dbPath);
  if (!fs.existsSync(DATA_OWNER_FILE) && hasExistingDataArtifacts()) {
    const legacyDefaultDb = path.join(DATA_DIR, 'workbench.db');
    const isLegacyDefaultPath = targetNorm === normalizePathForCompare(legacyDefaultDb);
    // Only allow first-time claiming of an existing non-empty `.data/` if the legacy default
    // `workbench.db` ALREADY existed on disk BEFORE this process opened/created SQLite!
    // A brand-new empty DB (even at the default path!) must NEVER hijack another DB's legacy artifacts.
    const existed =
      opts?.dbExistedBeforeOpen !== undefined
        ? opts.dbExistedBeforeOpen
        : fs.existsSync(legacyDefaultDb);
    if (!isLegacyDefaultPath || !existed) {
      return {
        ok: false,
        ownerDbPath: '已有历史素材但缺少 .data-owner.json 归属标记（禁止新建空库自动认领并清理历史素材）',
      };
    }
  }
  const payload = JSON.stringify({ dbPath: path.resolve(dbPath), updatedAt: Date.now() }, null, 2);
  try {
    const fd = fs.openSync(DATA_OWNER_FILE, 'wx');
    try {
      fs.writeFileSync(fd, payload, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      return { ok: false, ownerDbPath: '(无法写入数据目录归属文件)' };
    }
  }
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_OWNER_FILE, 'utf8')) as { dbPath?: string };
    if (raw?.dbPath && normalizePathForCompare(raw.dbPath) === targetNorm) {
      return { ok: true };
    }
    return { ok: false, ownerDbPath: raw?.dbPath || '(未知数据库)' };
  } catch {
    return { ok: false, ownerDbPath: '(归属文件已损坏)' };
  }
}

export function isDataDirOwnedByDb(dbPath: string): boolean {
  try {
    // NEVER auto-claim ownership during GC when .data-owner.json is missing
    if (!fs.existsSync(DATA_OWNER_FILE)) {
      return false;
    }
    const raw = JSON.parse(fs.readFileSync(DATA_OWNER_FILE, 'utf8')) as { dbPath?: string };
    return Boolean(raw?.dbPath && normalizePathForCompare(raw.dbPath) === normalizePathForCompare(dbPath));
  } catch {
    return false;
  }
}

export const PORT = Number(process.env.PORT || 4318);
const HARD_PROTECTED_BRANCH_PATTERNS = [
  /^main$/i,
  /^master$/i,
  /^prod\/.*/i,
  /^production$/i,
];
const RELEASE_BRANCH_PATTERNS = [/^release\/.*/i];
const PROTECTED_BRANCH_PATTERNS = [
  ...HARD_PROTECTED_BRANCH_PATTERNS,
  ...RELEASE_BRANCH_PATTERNS,
];

export function ensureDataDirs(): void {
  for (const dir of [DATA_DIR, WORKTREES_DIR, RUN_ASSETS_DIR, UPLOADS_DIR, PI_SESSIONS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function readLocalYunxiaoToken(): { token: string; source: string } | null {
  if (process.env.YUNXIAO_ACCESS_TOKEN) {
    return { token: process.env.YUNXIAO_ACCESS_TOKEN.trim(), source: 'env:YUNXIAO_ACCESS_TOKEN' };
  }
  if (!fs.existsSync(LOCAL_SECRETS_DIR)) return null;

  const stat = fs.statSync(LOCAL_SECRETS_DIR);
  if (stat.isFile()) {
    const token = extractTokenLine(fs.readFileSync(LOCAL_SECRETS_DIR, 'utf8'));
    if (token) return { token, source: '.local' };
    return null;
  }

  const preferred = path.join(LOCAL_SECRETS_DIR, '云效token.txt');
  if (fs.existsSync(preferred)) {
    try {
      const token = extractTokenLine(fs.readFileSync(preferred, 'utf8'));
      if (token) return { token, source: '.local/云效token.txt' };
    } catch {
      // ignore unreadable preferred file
    }
  }

  const entries = fs.readdirSync(LOCAL_SECRETS_DIR);
  for (const name of entries) {
    if (!name.toLowerCase().includes('token')) continue;
    const full = path.join(LOCAL_SECRETS_DIR, name);
    try {
      if (fs.statSync(full).isFile()) {
        const token = extractTokenLine(fs.readFileSync(full, 'utf8'));
        if (token) return { token, source: `.local/${name}` };
      }
    } catch {
      // ignore broken symlink or unreadable file
    }
  }
  return null;
}

function extractTokenLine(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (!lines.length) return '';
  const first = lines[0];
  const eq = first.indexOf('=');
  if (eq > 0 && /^[A-Za-z0-9_]+$/.test(first.slice(0, eq).trim())) {
    return first.slice(eq + 1).trim();
  }
  return first;
}

export function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 4)}••••••${value.slice(-4)}`;
}

export function normalizeBranchName(branch: string): string {
  return branch
    .trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^origin\//, '')
    .trim();
}

export function isHardProtectedBranch(branch: string): boolean {
  const normalized = normalizeBranchName(branch);
  return HARD_PROTECTED_BRANCH_PATTERNS.some((re) => re.test(normalized));
}

export function isReleaseBranch(branch: string): boolean {
  const normalized = normalizeBranchName(branch);
  return RELEASE_BRANCH_PATTERNS.some((re) => re.test(normalized));
}

export function isProtectedBranch(branch: string): boolean {
  const normalized = normalizeBranchName(branch);
  return PROTECTED_BRANCH_PATTERNS.some((re) => re.test(normalized));
}
