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
export const MERGE_WORKTREES_DIR = path.join(DATA_DIR, 'merge-worktrees');
export const RUN_ASSETS_DIR = path.join(DATA_DIR, 'run-assets');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const PI_SESSIONS_DIR = path.join(DATA_DIR, 'pi-sessions');
const LOCAL_SECRETS_DIR = path.join(ROOT_DIR, '.local');
export const WEB_DIST_DIR = path.join(ROOT_DIR, 'web', 'dist');

function stripWinVerbatimPrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\') || p.startsWith('\\\\?\\unc\\')) {
    return `\\\\${p.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (p.startsWith('\\\\?\\')) {
    return p.slice('\\\\?\\'.length);
  }
  return p;
}

export function normalizePathForCompare(p: string): string {
  if (!p) return '';
  const resolved = path.resolve(stripWinVerbatimPrefix(p));
  const realpathFn = fs.realpathSync.native ?? fs.realpathSync;
  let real = resolved;
  try {
    real = realpathFn(resolved);
  } catch {
    // Target (and possibly multiple trailing segments, e.g. container/child) may not exist yet:
    // walk up to the deepest existing ancestor so symlink/junction ancestors & Windows 8.3 short
    // paths still canonicalize identically across aliases!
    const suffixSegments: string[] = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      suffixSegments.unshift(path.basename(cursor));
      cursor = parent;
      try {
        real = path.join(realpathFn(cursor), ...suffixSegments);
        break;
      } catch {
        // continue walking up
      }
    }
  }
  const clean = path.resolve(stripWinVerbatimPrefix(real));
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function hasExistingDataArtifacts(): boolean {
  for (const sub of [WORKTREES_DIR, MERGE_WORKTREES_DIR, UPLOADS_DIR, PI_SESSIONS_DIR, RUN_ASSETS_DIR]) {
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
export interface BranchProtectionRules {
  /** Comma-separated glob patterns (e.g. "main, master, prod/*"). Empty = default; "none" = disable */
  protected_branches?: string;
  /** Comma-separated glob patterns (e.g. "release/*"). Empty = default; "none" = disable */
  release_branches?: string;
}

const HARD_PROTECTED_BRANCH_PATTERNS = [
  /^main$/i,
  /^master$/i,
  /^prod\/.*/i,
  /^production$/i,
];
const RELEASE_BRANCH_PATTERNS = [/^release\/.*/i];

function compileBranchPatternSpec(spec: string | undefined, defaultPatterns: RegExp[]): RegExp[] {
  const raw = (spec || '').trim();
  if (!raw) return defaultPatterns;
  if (/^(?:none|off|无)$/i.test(raw)) return [];
  const tokens = raw
    .split(/[,，;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) return defaultPatterns;
  return tokens.map((tok) => {
    const escaped = tok.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i');
  });
}

export function ensureDataDirs(): void {
  for (const dir of [DATA_DIR, WORKTREES_DIR, MERGE_WORKTREES_DIR, RUN_ASSETS_DIR, UPLOADS_DIR, PI_SESSIONS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function readLocalYunxiaoToken(): { token: string; source: string } | null {
  const envToken = process.env.YUNXIAO_TOKEN?.trim();
  if (envToken) {
    return { token: envToken, source: 'env:YUNXIAO_TOKEN' };
  }
  const legacyEnvToken = process.env.YUNXIAO_ACCESS_TOKEN?.trim();
  if (legacyEnvToken) {
    return { token: legacyEnvToken, source: 'env:YUNXIAO_ACCESS_TOKEN' };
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
  if (value.length <= 14) return '••••••••';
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

export function isHardProtectedBranch(branch: string, rules?: BranchProtectionRules): boolean {
  const normalized = normalizeBranchName(branch);
  if (!normalized) return false;
  const patterns = compileBranchPatternSpec(rules?.protected_branches, HARD_PROTECTED_BRANCH_PATTERNS);
  return patterns.some((re) => re.test(normalized));
}

export function isReleaseBranch(branch: string, rules?: BranchProtectionRules): boolean {
  const normalized = normalizeBranchName(branch);
  if (!normalized) return false;
  const patterns = compileBranchPatternSpec(rules?.release_branches, RELEASE_BRANCH_PATTERNS);
  return patterns.some((re) => re.test(normalized));
}

export function isProtectedBranch(branch: string, rules?: BranchProtectionRules): boolean {
  return isHardProtectedBranch(branch, rules) || isReleaseBranch(branch, rules);
}

export type QuickPromptSource = 'system' | 'custom';

export interface QuickPromptPreset {
  label: string;
  text: string;
  source?: QuickPromptSource;
}

const LEGACY_BROWSER_REUSE_PRESET_LABEL = '浏览器测试复用调试端口';
const LEGACY_BROWSER_REUSE_PRESET_TEXT =
  '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（DevTools / CDP debugger 端口）；该浏览器一般已有登录态，直接复用即可，无需新开空白浏览器或重新登录。';
const CURRENT_BROWSER_REUSE_PRESET_TEXT =
  '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（DevTools / CDP debugger 端口）；该浏览器一般已有登录态，直接复用或点击登录即可，一般无需新开空白浏览器或让用户手动重新登录。';

export const DEFAULT_QUICK_PROMPT_PRESETS: QuickPromptPreset[] = [
  {
    label: '仅前端（接口先 Mock）',
    text: '仅负责前端实现；若后端接口尚未就绪，请先按需求定义清晰 TypeScript 类型与 Mock 占位，并在方案中列出接口契约。',
    source: 'system',
  },
  {
    label: '最小范围修改',
    text: '请严格控制修改范围，不做无关文件格式化或重构，保持项目既有代码风格与公共组件复用。',
    source: 'system',
  },
  {
    label: LEGACY_BROWSER_REUSE_PRESET_LABEL,
    text: CURRENT_BROWSER_REUSE_PRESET_TEXT,
    source: 'system',
  },
];

export const DEFAULT_REVIEW_PROMPT_PRESETS: QuickPromptPreset[] = [
  {
    label: '禁止过度防御',
    text: '严禁过度防御性编程：不要为极窄时序窗口或低概率假设场景扩写兜底代码，禁止顺着上轮修复继续套娃加复杂度，也不要为小概率边界去牵连改动无关组件；修补成本远大于收益的边缘风险请直接放行或采用最简局部方案。',
    source: 'system',
  },
  {
    label: '只查阻塞 Bug 忽略风格',
    text: '仅报告会导致功能错误、数据错乱、类型报错或回归的阻塞问题，忽略纯代码风格偏好。',
    source: 'system',
  },
  {
    label: '核对需求有无遗漏',
    text: '逐条核对本次代码改动是否完整覆盖工作项需求与验收点，指出任何遗漏或偏差。',
    source: 'system',
  },
  {
    label: '严查空值与边界态',
    text: '重点检查空数据、分页切换、异步竞态、接口失败重试与权限边界，防止运行时崩溃。',
    source: 'system',
  },
  {
    label: '检查性能与重复请求',
    text: '重点排查是否存在不必要的重复接口请求、全量重渲染或内存/监听泄漏风险。',
    source: 'system',
  },
];

const LEGACY_TESTCASE_SCREENSHOT_PRESET_LABEL = '按步骤实测并留关键截图';
const LEGACY_TESTCASE_SCREENSHOT_PRESET_TEXT =
  '严格按用例的前置条件、操作步骤与预期结果逐条实测，关键页面状态和失败现场必须截图保存到当前工作目录，并在结果表格中逐条附截图链接。';
const CURRENT_TESTCASE_SCREENSHOT_PRESET_TEXT =
  '严格按用例的前置条件、操作步骤与预期结果逐条实测，关键页面状态和失败现场必须截图，并在结果表格中逐条附截图链接。';

export const DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS: QuickPromptPreset[] = [
  {
    label: LEGACY_TESTCASE_SCREENSHOT_PRESET_LABEL,
    text: CURRENT_TESTCASE_SCREENSHOT_PRESET_TEXT,
    source: 'system',
  },
  {
    label: '新开独立浏览器并行验证',
    text: '请新开独立空白浏览器（非无头可见窗口）执行本用例，不要复用本机共享调试端口，避免与其他并行测试窗口冲突。',
    source: 'system',
  },
  {
    label: LEGACY_BROWSER_REUSE_PRESET_LABEL,
    text: CURRENT_BROWSER_REUSE_PRESET_TEXT,
    source: 'system',
  },
  {
    label: '重点校验接口参数与返回码',
    text: '实测过程中同步观察 Network 请求或通过 Apifox CLI 核对接口请求参数、HTTP 状态码与响应体，若接口数据异常请记录具体 URL、Payload 与返回内容。',
    source: 'system',
  },
  {
    label: '输出结构化缺陷复现说明',
    text: '若本条用例实测失败，请额外输出一段可直接提缺陷单的结构化复现说明（含测试环境、前置条件、复现步骤、预期结果、实际结果与关键截图路径）。',
    source: 'system',
  },
];

export function sanitizeQuickPromptPresets(input: unknown): QuickPromptPreset[] {
  if (!Array.isArray(input)) {
    throw new Error('快捷指令配置必须为数组');
  }
  if (input.length > 20) {
    throw new Error('快捷指令最多支持配置 20 条');
  }
  const result: QuickPromptPreset[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    if (!item || typeof item !== 'object') {
      throw new Error(`第 ${i + 1} 条快捷指令格式无效`);
    }
    const rawLabel = (item as Record<string, unknown>).label;
    const rawText = (item as Record<string, unknown>).text;
    const rawSource = (item as Record<string, unknown>).source;
    const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!label || !text) {
      throw new Error(`第 ${i + 1} 条快捷指令的标题与内容均不能为空`);
    }
    if (label.length > 40) {
      throw new Error(`快捷指令标题「${label.slice(0, 12)}…」不能超过 40 字`);
    }
    if (text.length > 1000) {
      throw new Error(`快捷指令「${label}」的正文不能超过 1000 字`);
    }
    const source: QuickPromptSource | undefined =
      rawSource === 'system' || rawSource === 'custom' ? rawSource : undefined;
    result.push(source ? { label, text, source } : { label, text });
  }
  return result;
}

export function parseQuickPromptPresets(
  raw: string | undefined,
  defaults: QuickPromptPreset[] = DEFAULT_QUICK_PROMPT_PRESETS
): QuickPromptPreset[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return defaults.map((item) => ({ ...item, source: 'system' }));
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      return defaults.map((item) => ({ ...item, source: 'system' }));
    }
    return parsed
      .filter(
        (item): item is QuickPromptPreset =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).label === 'string' &&
          typeof (item as Record<string, unknown>).text === 'string' &&
          Boolean((item as Record<string, unknown>).label && (item as Record<string, unknown>).text)
      )
      .map((item) => {
        const rawSrc = (item as unknown as Record<string, unknown>).source;
        const source: QuickPromptSource | undefined =
          rawSrc === 'system' || rawSrc === 'custom' ? rawSrc : undefined;
        const label = item.label.trim().slice(0, 40);
        let text = item.text.trim().slice(0, 1000);
        // Seamlessly migrate only exact untouched legacy built-in presets
        // (preserving any custom or user-edited presets untouched).
        if (source !== 'custom') {
          if (
            label === LEGACY_TESTCASE_SCREENSHOT_PRESET_LABEL &&
            text === LEGACY_TESTCASE_SCREENSHOT_PRESET_TEXT
          ) {
            text = CURRENT_TESTCASE_SCREENSHOT_PRESET_TEXT;
          } else if (
            label === LEGACY_BROWSER_REUSE_PRESET_LABEL &&
            text === LEGACY_BROWSER_REUSE_PRESET_TEXT
          ) {
            text = CURRENT_BROWSER_REUSE_PRESET_TEXT;
          }
        }
        return {
          label,
          text,
          ...(source ? { source } : {}),
        };
      })
      .filter((item) => item.label && item.text)
      .slice(0, 20);
  } catch {
    return defaults.map((item) => ({ ...item, source: 'system' }));
  }
}
