import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { PI_SESSIONS_DIR } from '../config.js';
import {
  ensureVerifiedManagedDir,
  ensureVerifiedRunAssetsSubdir,
  isNonSymlinkDirectory,
  isPathInsideRoot,
  resolveVerifiedRunAssetFilePath,
  writeVerifiedRunAssetFile,
} from '../run-assets.js';
import {
  attachProcessExitCloseFallback,
  killChildProcessTree,
  removeFileWithRetry,
  resolveCliSpawnSpec,
  shouldHideChildWindow,
} from './detect.js';
import type { RunnerExecutionParams, RunningHandle } from './types.js';

const PI_DEFAULT_TOOL_NAMES = ['read', 'bash', 'edit', 'write'] as const;
const PI_BUILTIN_TOOL_NAMES = new Set([
  'read',
  'bash',
  'powershell',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
]);

function isExactToolName(name: string): boolean {
  return Boolean(name) && !name.includes('*') && !name.includes(',') && !/\s/.test(name);
}

function normalizeWindowsShellPath(filePath: string): string {
  if (process.platform !== 'win32') return filePath;
  if (!filePath.startsWith('/') || filePath.startsWith('//') || filePath.includes('\\')) {
    return filePath;
  }
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replace(/\//g, '\\') ?? '';
  return `${match[1].toUpperCase()}:\\${suffix}`;
}

function expandPiPath(rawPath: string, baseDir?: string, homeDir = os.homedir()): string {
  // R2-P0-01B + R3-P0-01: Preserve raw string semantics (no `.trim()`, case-sensitive `file://`),
  // and always pass `baseDir || process.cwd()` to `path.resolve(...)` so Windows drive-relative
  // root paths like `\projects\repo\logs` inherit the execution `cwd` drive letter (matching Pi 1.12.0!).
  if (!rawPath) return '';
  let expanded = normalizeWindowsShellPath(rawPath);
  if (expanded === '~') {
    expanded = homeDir;
  } else if (
    expanded.startsWith('~/') ||
    (process.platform === 'win32' && expanded.startsWith('~\\'))
  ) {
    expanded = path.join(homeDir, expanded.slice(2));
  } else if (/^file:\/\//.test(expanded)) {
    try {
      expanded = fileURLToPath(expanded);
    } catch {
      // keep raw path if malformed file URL
    }
  }
  return path.resolve(baseDir || process.cwd(), expanded);
}

function piPathsEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isPathOverlappingManagedDir(targetDir: string, managedDir: string): boolean {
  if (!targetDir || !managedDir) return false;
  return isPathInsideRoot(targetDir, managedDir) || isPathInsideRoot(managedDir, targetDir);
}

export function resolvePiAgentDir(
  piAgentDir?: string,
  opts?: { cwd?: string; homeDir?: string; env?: NodeJS.ProcessEnv }
): string {
  const homeDir = opts?.homeDir || os.homedir();
  const env = opts?.env || process.env;
  const raw = piAgentDir || env.PI_CODING_AGENT_DIR || '';
  if (raw) return expandPiPath(raw, opts?.cwd, homeDir);
  return path.join(homeDir, '.pi', 'agent');
}

/**
 * Mirrors Pi CLI `getDefaultSessionDirPath(cwd)` directory naming under `~/.pi/agent/sessions/`:
 * `--<resolved-cwd-with-leading-slash-stripped-and-separators/colons-replaced-by-hyphen>--`
 */
export function encodePiSessionCwdDirName(cwd: string): string {
  const resolvedCwd = path.resolve(cwd);
  return `--${resolvedCwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

interface PiSettingsSnapshot {
  sessionDir?: string;
  defaultTools?: string[];
  defaultProjectTrust?: string;
}

interface PiSettingsReadResult {
  snapshot: PiSettingsSnapshot;
  unavailableReason?: string;
}

function readPiSettingsFile(settingsPath: string): PiSettingsReadResult {
  if (!settingsPath) return { snapshot: {} };
  let raw: string;
  try {
    raw = fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { snapshot: {} };
    }
    return {
      snapshot: {},
      unavailableReason: `无法读取 Pi 配置文件（${settingsPath}）：${code || (err instanceof Error ? err.message : String(err))}`,
    };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { snapshot: {} };
    const out: PiSettingsSnapshot = {};
    // Preserve raw `sessionDir` string without `.trim()` (matching Pi 1.12.0 `SettingsManager.getSessionDir()`)
    if (typeof parsed.sessionDir === 'string' && parsed.sessionDir.length > 0) {
      out.sessionDir = parsed.sessionDir;
    }
    if (Array.isArray(parsed.defaultTools)) {
      out.defaultTools = parsed.defaultTools
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter(Boolean);
    }
    // R2-P2-01: Strict equality matching Pi 1.12.0 `settings-manager.js:802-805`
    if (parsed.defaultProjectTrust === 'always' || parsed.defaultProjectTrust === 'never') {
      out.defaultProjectTrust = parsed.defaultProjectTrust;
    }
    return { snapshot: out };
  } catch {
    return { snapshot: {} };
  }
}

function isPiProjectTrusted(
  cwd: string,
  agentDir: string,
  globalSettings: PiSettingsSnapshot
): boolean {
  const trustPath = path.join(agentDir, 'trust.json');
  let decision: boolean | null = null;
  if (fs.existsSync(trustPath)) {
    try {
      const raw = fs.readFileSync(trustPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        let curDir = path.resolve(cwd);
        try {
          curDir = fs.realpathSync(curDir);
        } catch {
          // keep resolved path
        }
        const keys = Object.keys(parsed);
        while (true) {
          let matched: boolean | null = null;
          for (const key of keys) {
            if (!piPathsEqual(key, curDir)) continue;
            const val = parsed[key];
            if (val === true || val === false) {
              matched = val;
              break;
            }
          }
          if (matched !== null) {
            decision = matched;
            break;
          }
          const parent = path.dirname(curDir);
          if (parent === curDir) break;
          curDir = parent;
        }
      }
    } catch {
      decision = null;
    }
  }
  if (decision !== null) return decision;
  // Headless print mode has no interactive UI; only `defaultProjectTrust: "always"` auto-trusts.
  return globalSettings.defaultProjectTrust === 'always';
}

export type PiSessionStorageSource = 'env' | 'project' | 'global' | 'default';

export interface ResolvedPiSessionStorage {
  /** Directory Pi CLI will read/write for this cwd when `--session-dir` is omitted. */
  dir: string;
  /** True when redirected by `PI_CODING_AGENT_SESSION_DIR` or settings `sessionDir`. */
  isCustom: boolean;
  /** Exact precedence layer that produced `dir`. */
  source: PiSessionStorageSource;
  /** Base `<agentDir>/sessions` root directory. */
  sessionsRoot: string;
  /** Default cwd-scoped directory `<agentDir>/sessions/--<encoded-cwd>--` (empty if no cwd). */
  defaultCwdDir: string;
  /** Global `<agentDir>/settings.json` `sessionDir` resolved (empty if unset). */
  globalSessionDir: string;
  /** Non-empty when a relevant settings.json could not be read due to I/O/permission error. */
  settingsUnavailableReason?: string;
}

/**
 * Resolves Pi CLI's native session storage location when `--session-dir` is NOT passed,
 * matching Pi 1.12.0 precedence:
 * 1. `PI_CODING_AGENT_SESSION_DIR`
 * 2. `<cwd>/.pi/settings.json` -> `sessionDir`
 * 3. `<agentDir>/settings.json` -> `sessionDir`
 * 4. `<agentDir>/sessions/--<encoded-cwd>--`
 */
export function resolvePiNativeSessionStorage(opts?: {
  cwd?: string;
  piAgentDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): ResolvedPiSessionStorage {
  const homeDir = opts?.homeDir || os.homedir();
  const env = opts?.env || process.env;
  const agentDir = resolvePiAgentDir(opts?.piAgentDir, { cwd: opts?.cwd, homeDir, env });
  const sessionsRoot = path.join(agentDir, 'sessions');
  const defaultCwdDir = opts?.cwd ? path.join(sessionsRoot, encodePiSessionCwdDirName(opts.cwd)) : '';

  // Highest precedence: PI_CODING_AGENT_SESSION_DIR (never blocked by unreadable settings.json!)
  const envSessionDir = env.PI_CODING_AGENT_SESSION_DIR || '';
  if (envSessionDir) {
    return {
      dir: expandPiPath(envSessionDir, opts?.cwd, homeDir),
      isCustom: true,
      source: 'env',
      sessionsRoot,
      defaultCwdDir,
      globalSessionDir: '',
    };
  }

  const globalSettingsRes = readPiSettingsFile(path.join(agentDir, 'settings.json'));
  const globalSessionDir = globalSettingsRes.snapshot.sessionDir
    ? expandPiPath(globalSettingsRes.snapshot.sessionDir, opts?.cwd, homeDir)
    : '';

  let projectUnavailableReason: string | undefined;
  if (opts?.cwd) {
    const projectSettingsRes = readPiSettingsFile(
      path.join(path.resolve(opts.cwd), '.pi', 'settings.json')
    );
    if (projectSettingsRes.snapshot.sessionDir) {
      return {
        dir: expandPiPath(projectSettingsRes.snapshot.sessionDir, opts.cwd, homeDir),
        isCustom: true,
        source: 'project',
        sessionsRoot,
        defaultCwdDir,
        globalSessionDir,
        ...(globalSettingsRes.unavailableReason
          ? { settingsUnavailableReason: globalSettingsRes.unavailableReason }
          : {}),
      };
    }
    projectUnavailableReason = projectSettingsRes.unavailableReason;
  }

  if (projectUnavailableReason) {
    return {
      dir: globalSessionDir || defaultCwdDir,
      isCustom: Boolean(globalSessionDir),
      source: globalSessionDir ? 'global' : 'default',
      sessionsRoot,
      defaultCwdDir,
      globalSessionDir,
      settingsUnavailableReason: projectUnavailableReason,
    };
  }

  if (globalSessionDir) {
    return {
      dir: globalSessionDir,
      isCustom: true,
      source: 'global',
      sessionsRoot,
      defaultCwdDir,
      globalSessionDir,
    };
  }

  return {
    dir: defaultCwdDir,
    isCustom: false,
    source: 'default',
    sessionsRoot,
    defaultCwdDir,
    globalSessionDir,
    ...(globalSettingsRes.unavailableReason
      ? { settingsUnavailableReason: globalSettingsRes.unavailableReason }
      : {}),
  };
}

function collectProtectedWorkspaceRoots(opts?: {
  cwd?: string;
  protectedWorkspaceRoots?: string[];
  writableRoots?: string[];
  referenceRoots?: string[];
}): string[] {
  const raw = [
    opts?.cwd,
    ...(opts?.protectedWorkspaceRoots || []),
    ...(opts?.writableRoots || []),
    ...(opts?.referenceRoots || []),
  ];
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = (item || '').trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function isDirInsideAnyProtectedRoot(targetDir: string, protectedRoots: string[]): boolean {
  if (!targetDir || protectedRoots.length === 0) return false;
  return protectedRoots.some((root) => isPathInsideRoot(targetDir, root));
}

export interface SafePiSessionStorageResult {
  storage: ResolvedPiSessionStorage;
  /** Effective directory where Pi will read/write after applying safety guards. */
  effectiveDir: string;
  /** Non-empty when we must pass `--session-dir` to override an unsafe project-level redirect. */
  overrideSessionDir?: string;
  /** True when `<cwd>/.pi/settings.json` pointed into a protected workspace/reference root and was redirected. */
  projectRedirectBlocked: boolean;
  /** Original unsafe project-configured path (for user-visible notice). */
  blockedProjectSessionDir?: string;
  /** Non-empty when effective storage is unsafe and cannot fall back safely. */
  unsafeReason?: string;
  /** Non-empty when a relevant Pi settings.json could not be read due to I/O/permission error. */
  unavailableReason?: string;
}

/**
 * Enforces P0-01 safety boundary: Pi reads `<cwd>/.pi/settings.json` `sessionDir` BEFORE project
 * trust checks, so a repo config like `{ "sessionDir": "./session-logs" }` would persist full task
 * prompts (and test credentials) inside the Git worktree (subsequently staged by `git add -A`) or
 * trigger `reviewVerify` integrity violations.
 *
 * - If project-level `.pi/settings.json` redirects inside any protected workspace/reference root,
 *   automatically override with the safe global or default native directory (`~/.pi/agent/sessions/--...--`).
 * - If env/global/default storage itself falls inside a protected root, fail closed (when `throwOnUnsafe`).
 */
export function resolveSafePiSessionStorage(opts?: {
  cwd?: string;
  protectedWorkspaceRoots?: string[];
  writableRoots?: string[];
  referenceRoots?: string[];
  piAgentDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  throwOnUnsafe?: boolean;
}): SafePiSessionStorageResult {
  const storage = resolvePiNativeSessionStorage(opts);
  const protectedRoots = collectProtectedWorkspaceRoots(opts);
  // If a relevant settings.json (project or global, when not superseded by a safe higher-priority source)
  // failed to read with an I/O error, propagate `unavailableReason` so callers never wipe DB bindings.
  const effectiveSettingsUnavailable =
    storage.source !== 'project' ? storage.settingsUnavailableReason : undefined;

  if (!storage.dir || !isDirInsideAnyProtectedRoot(storage.dir, protectedRoots)) {
    if (effectiveSettingsUnavailable && opts?.throwOnUnsafe) {
      throw Object.assign(new Error(effectiveSettingsUnavailable), { status: 409 });
    }
    return {
      storage,
      effectiveDir: effectiveSettingsUnavailable ? '' : storage.dir,
      projectRedirectBlocked: false,
      ...(effectiveSettingsUnavailable ? { unavailableReason: effectiveSettingsUnavailable } : {}),
    };
  }

  if (storage.source === 'project') {
    if (storage.settingsUnavailableReason) {
      if (opts?.throwOnUnsafe) {
        throw Object.assign(new Error(storage.settingsUnavailableReason), { status: 409 });
      }
      return {
        storage,
        effectiveDir: '',
        projectRedirectBlocked: true,
        blockedProjectSessionDir: storage.dir,
        unavailableReason: storage.settingsUnavailableReason,
      };
    }
    const candidates = [storage.globalSessionDir, storage.defaultCwdDir].filter(Boolean);
    for (const fallback of candidates) {
      if (!isDirInsideAnyProtectedRoot(fallback, protectedRoots)) {
        return {
          storage,
          effectiveDir: fallback,
          overrideSessionDir: fallback,
          projectRedirectBlocked: true,
          blockedProjectSessionDir: storage.dir,
        };
      }
    }
  }

  const unsafeReason = `安全拦截：Pi 会话存储目录（${storage.dir}）位于当前代码工作区或只读参考目录内，已拒绝启动以防会话记录与测试凭据被写入代码仓库`;
  if (opts?.throwOnUnsafe) {
    throw Object.assign(new Error(unsafeReason), { status: 403 });
  }

  return {
    storage,
    effectiveDir: '',
    projectRedirectBlocked: storage.source === 'project',
    ...(storage.source === 'project' ? { blockedProjectSessionDir: storage.dir } : {}),
    unsafeReason,
  };
}

/**
 * Mirrors Pi CLI's SettingsManager `resolveDefaultTools()` (including trusted project-level
 * `<cwd>/.pi/settings.json` merging) so resuming a previously read-only session re-enables
 * the user's actual configured default tools.
 */
export function resolvePiDefaultTools(
  piAgentDir?: string,
  opts?: { cwd?: string; homeDir?: string; env?: NodeJS.ProcessEnv }
): string[] {
  const agentDir = resolvePiAgentDir(piAgentDir, opts);
  const globalSettings = readPiSettingsFile(path.join(agentDir, 'settings.json')).snapshot;
  const isMod = (s: string) => s.startsWith('+') || s.startsWith('-');

  let mergedEntries: string[] | undefined = globalSettings.defaultTools;
  if (opts?.cwd && isPiProjectTrusted(opts.cwd, agentDir, globalSettings)) {
    const projectSettings = readPiSettingsFile(
      path.join(path.resolve(opts.cwd), '.pi', 'settings.json')
    ).snapshot;
    if (projectSettings.defaultTools !== undefined) {
      // Mirrors Pi 1.12.0 `mergeDefaultTools` (`settings-manager.js:78-84`):
      // `[].every(isMod)` is `true`, so an empty project array preserves global `defaultTools`.
      if (Array.isArray(mergedEntries) && projectSettings.defaultTools.every(isMod)) {
        mergedEntries = [...mergedEntries, ...projectSettings.defaultTools];
      } else {
        mergedEntries = [...projectSettings.defaultTools];
      }
    }
  }

  if (!Array.isArray(mergedEntries)) return [...PI_DEFAULT_TOOL_NAMES];
  const plain = mergedEntries.filter((s) => !isMod(s));
  const tools =
    plain.length > 0 || mergedEntries.length === 0 ? [...plain] : [...PI_DEFAULT_TOOL_NAMES];
  for (const entry of mergedEntries) {
    if (!isMod(entry)) continue;
    const name = entry.slice(1).trim();
    if (!name) continue;
    const idx = tools.indexOf(name);
    if (entry.startsWith('+') && idx === -1) tools.push(name);
    else if (entry.startsWith('-') && idx !== -1) tools.splice(idx, 1);
  }
  return Array.from(new Set(tools.filter(isExactToolName)));
}

export interface PiSessionLookupOptions {
  sessionsDir?: string;
  cwd?: string;
  protectedWorkspaceRoots?: string[];
  writableRoots?: string[];
  referenceRoots?: string[];
  piAgentDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  legacySessionsDir?: string;
  includeLegacy?: boolean;
}

export interface LocatedPiSessionTranscript {
  filePath: string;
  dir: string;
  source: 'explicit' | 'native' | 'legacy';
}

export type PiSessionLookupStatus =
  | { status: 'found'; transcript: LocatedPiSessionTranscript }
  | { status: 'missing' }
  | { status: 'unsafe'; reason: string }
  | { status: 'unavailable'; reason: string };

const MAX_PI_HEADER_SCAN_BYTES = 1024 * 1024; // Matches Pi 1.12.0 1 MiB header scan bound

type ParsedPiHeader =
  | { kind: 'session'; id: string; cwd: string }
  | { kind: 'non_session' }
  | { kind: 'invalid' }
  | { kind: 'unavailable'; reason: string };

function parsePiHeaderCandidateLine(line: string): ParsedPiHeader | undefined {
  // R2-P2-02: Do NOT strip UTF-8 BOM — matches Pi 1.12.0 `parseSessionEntryLine()` (`JSON.parse(line)`).
  if (!line.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'non_session' };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.type === 'session') {
    if (typeof rec.id !== 'string' || !rec.id.trim()) {
      return { kind: 'invalid' };
    }
    return {
      kind: 'session',
      id: rec.id,
      cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
    };
  }
  return { kind: 'non_session' };
}

/**
 * Mirrors Pi 1.12.0 `readSessionHeader()` (`core/session-manager.js:380-446`):
 * bounded 1 MiB scan using `StringDecoder('utf8')` (multi-byte safe across chunks)
 * plus 1-byte EOF probe when hitting the scan limit without a trailing newline.
 */
function readPiSessionHeader(filePath: string): ParsedPiHeader {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.allocUnsafe(8192);
    const lineChunks: string[] = [];
    let scannedBytes = 0;

    while (scannedBytes < MAX_PI_HEADER_SCAN_BYTES) {
      const readLen = Math.min(buffer.length, MAX_PI_HEADER_SCAN_BYTES - scannedBytes);
      const bytesRead = fs.readSync(fd, buffer, 0, readLen, null);
      if (bytesRead === 0) {
        lineChunks.push(decoder.end());
        return parsePiHeaderCandidateLine(lineChunks.join('')) ?? { kind: 'invalid' };
      }
      scannedBytes += bytesRead;
      const chunk = decoder.write(buffer.subarray(0, bytesRead));
      let lineStart = 0;
      let nlIdx = chunk.indexOf('\n', lineStart);
      while (nlIdx !== -1) {
        lineChunks.push(chunk.slice(lineStart, nlIdx));
        const res = parsePiHeaderCandidateLine(lineChunks.join(''));
        if (res !== undefined) return res;
        lineChunks.length = 0;
        lineStart = nlIdx + 1;
        nlIdx = chunk.indexOf('\n', lineStart);
      }
      lineChunks.push(chunk.slice(lineStart));
    }

    // Probe for EOF so a valid header without trailing newline ending right at 1 MiB succeeds
    const probe = Buffer.allocUnsafe(1);
    if (fs.readSync(fd, probe, 0, 1, null) === 0) {
      lineChunks.push(decoder.end());
      return parsePiHeaderCandidateLine(lineChunks.join('')) ?? { kind: 'invalid' };
    }
    return { kind: 'invalid' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'invalid' };
    }
    return {
      kind: 'unavailable',
      reason: `无法读取 Pi 会话文件（${filePath}）：${code || (err instanceof Error ? err.message : String(err))}`,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function collectCwdVariants(cwd?: string): string[] {
  if (!cwd) return [];
  const resolved = path.resolve(cwd);
  const out = [resolved];
  try {
    const real = fs.realpathSync(resolved);
    if (real && !piPathsEqual(real, resolved)) {
      out.push(real);
    }
  } catch {
    // cwd may not exist yet or be virtual in unit tests
  }
  return out;
}

function matchesAnyCwdVariant(headerCwd: string, cwdVariants: string[]): boolean {
  if (cwdVariants.length === 0) return true;
  if (!headerCwd) return false;
  return cwdVariants.some((variant) => piPathsEqual(headerCwd, variant));
}

function isVerifiedNonSymlinkSessionFile(fullPath: string, realRootDir: string): boolean {
  try {
    const lst = fs.lstatSync(fullPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const realFile = fs.realpathSync(fullPath);
    return isPathInsideRoot(realFile, realRootDir) && realFile !== realRootDir;
  } catch {
    return false;
  }
}

type DirSearchOutcome =
  | { kind: 'found'; filePath: string; mtimeMs: number }
  | { kind: 'missing' }
  | { kind: 'unavailable'; reason: string };

function findPiSessionTranscriptInDir(
  sessionId: string,
  dir: string,
  opts?: {
    cwdVariants?: string[];
    strictHeader?: boolean;
    rejectSymlinks?: boolean;
    protectedRoots?: string[];
  }
): DirSearchOutcome {
  if (!sessionId || !dir) return { kind: 'missing' };

  let realRootDir = '';
  if (opts?.rejectSymlinks) {
    try {
      const rootStat = fs.lstatSync(dir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { kind: 'missing' };
      }
      realRootDir = fs.realpathSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      return { kind: 'unavailable', reason: `无法访问 Pi 会话目录（${dir}）：${code || String(err)}` };
    }
  }

  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    return { kind: 'unavailable', reason: `无法读取 Pi 会话目录（${dir}）：${code || String(err)}` };
  }

  const suffix = `_${sessionId}.jsonl`;
  const exact = `${sessionId}.jsonl`;
  let unavailableReason = '';

  // R2-P1-01: Iterate in exact `readdirSync(dir)` order (matching Pi 1.12.0 `SessionManager.findById()`
  // with NO filename-first reordering) so workbench and Pi select the exact same transcript.
  for (const file of files) {
    if (!file.endsWith('.jsonl')) continue;
    const isFilenameMatch = file === exact || file.endsWith(suffix);
    const full = path.join(dir, file);
    try {
      const lst = fs.lstatSync(full);
      // R3-P1-02: Never follow file symlinks on any strict lookup (native, custom, or legacy)
      if (opts?.rejectSymlinks || opts?.strictHeader !== false) {
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const realFile = fs.realpathSync(full);
        if (opts?.rejectSymlinks && (!isPathInsideRoot(realFile, realRootDir) || realFile === realRootDir)) {
          continue;
        }
        if (
          opts?.protectedRoots &&
          opts.protectedRoots.length > 0 &&
          isDirInsideAnyProtectedRoot(realFile, opts.protectedRoots)
        ) {
          continue;
        }
      } else {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
      }
      const header = readPiSessionHeader(full);
      if (header.kind === 'unavailable') {
        if (!unavailableReason || isFilenameMatch) unavailableReason = header.reason;
        continue;
      }
      if (header.kind === 'invalid') continue;
      if (header.kind === 'non_session') {
        // Only explicit unit-test directories with synthetic non-header fixtures may match by filename
        if (opts?.strictHeader !== false || !isFilenameMatch) continue;
        return { kind: 'found', filePath: full, mtimeMs: lst.mtimeMs };
      }
      if (header.id !== sessionId) continue;
      if (opts?.cwdVariants && opts.cwdVariants.length > 0) {
        if (!matchesAnyCwdVariant(header.cwd, opts.cwdVariants)) continue;
      }
      return { kind: 'found', filePath: full, mtimeMs: lst.mtimeMs };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
        const msg = `无法访问 Pi 会话文件（${full}）：${code}`;
        if (!unavailableReason || isFilenameMatch) unavailableReason = msg;
      }
    }
  }

  if (unavailableReason) {
    return { kind: 'unavailable', reason: unavailableReason };
  }
  return { kind: 'missing' };
}

function normalizeLookupOptions(
  sessionsDirOrOpts?: string | PiSessionLookupOptions
): PiSessionLookupOptions {
  if (typeof sessionsDirOrOpts === 'string') {
    return { sessionsDir: sessionsDirOrOpts };
  }
  return sessionsDirOrOpts || {};
}

/**
 * Classifies a Pi session lookup into `found` / `missing` / `unsafe` / `unavailable` (R2-P1-04)
 * so callers NEVER mistake an unsafe sessionDir config or temporary directory I/O error for a
 * deleted session (preventing premature DB `session_id` wipes).
 */
export function inspectPiSessionTranscriptStatus(
  sessionId: string,
  sessionsDirOrOpts?: string | PiSessionLookupOptions
): PiSessionLookupStatus {
  if (!sessionId) return { status: 'missing' };
  const opts = normalizeLookupOptions(sessionsDirOrOpts);
  const legacyDir = opts.legacySessionsDir ?? PI_SESSIONS_DIR;
  const cwdVariants = collectCwdVariants(opts.cwd);

  // 1. Explicit directory override (used by tests or explicit custom sessionDir)
  if (opts.sessionsDir) {
    const isManagedLegacy = isPathOverlappingManagedDir(opts.sessionsDir, legacyDir);
    const res = findPiSessionTranscriptInDir(sessionId, opts.sessionsDir, {
      cwdVariants: undefined,
      strictHeader: false,
      rejectSymlinks: isManagedLegacy,
    });
    if (res.kind === 'found') {
      return {
        status: 'found',
        transcript: { filePath: res.filePath, dir: opts.sessionsDir, source: 'explicit' },
      };
    }
    if (res.kind === 'unavailable') {
      return { status: 'unavailable', reason: res.reason };
    }
    return { status: 'missing' };
  }

  // 2. Pi CLI's native session storage (~/.pi/agent/sessions/--<encoded-cwd>--,
  //    or PI_CODING_AGENT_SESSION_DIR / project or global settings.json `sessionDir`),
  //    respecting the P0-01 workspace safety boundary.
  const safeTarget = resolveSafePiSessionStorage({
    cwd: opts.cwd,
    protectedWorkspaceRoots: opts.protectedWorkspaceRoots,
    writableRoots: opts.writableRoots,
    referenceRoots: opts.referenceRoots,
    piAgentDir: opts.piAgentDir,
    homeDir: opts.homeDir,
    env: opts.env,
    throwOnUnsafe: false,
  });
  if (safeTarget.unsafeReason) {
    return { status: 'unsafe', reason: safeTarget.unsafeReason };
  }
  if (safeTarget.unavailableReason) {
    return { status: 'unavailable', reason: safeTarget.unavailableReason };
  }

  const native = safeTarget.storage;
  const effectiveNativeDir = safeTarget.effectiveDir;
  const protectedRoots = collectProtectedWorkspaceRoots(opts);
  let unavailableReason = '';

  if (effectiveNativeDir) {
    const isManagedLegacyOverlap = isPathOverlappingManagedDir(effectiveNativeDir, legacyDir);
    if (native.isCustom || safeTarget.projectRedirectBlocked) {
      const res = findPiSessionTranscriptInDir(sessionId, effectiveNativeDir, {
        cwdVariants: cwdVariants.length > 0 ? cwdVariants : undefined,
        strictHeader: true,
        rejectSymlinks: isManagedLegacyOverlap,
        protectedRoots,
      });
      if (res.kind === 'found') {
        return {
          status: 'found',
          transcript: { filePath: res.filePath, dir: effectiveNativeDir, source: 'native' },
        };
      }
      if (res.kind === 'unavailable') unavailableReason = res.reason;
    } else if (cwdVariants.length > 0) {
      const seenDirs = new Set<string>();
      for (const variant of cwdVariants) {
        const candidateDir = path.join(native.sessionsRoot, encodePiSessionCwdDirName(variant));
        const key = process.platform === 'win32' ? candidateDir.toLowerCase() : candidateDir;
        if (seenDirs.has(key)) continue;
        seenDirs.add(key);
        const res = findPiSessionTranscriptInDir(sessionId, candidateDir, {
          // Require header.cwd to stay compatible with current execution cwd so `--session <path>`
          // never jumps Pi into an unrelated working directory.
          cwdVariants,
          strictHeader: true,
          rejectSymlinks: isPathOverlappingManagedDir(candidateDir, legacyDir),
          protectedRoots,
        });
        if (res.kind === 'found') {
          return {
            status: 'found',
            transcript: { filePath: res.filePath, dir: candidateDir, source: 'native' },
          };
        }
        if (res.kind === 'unavailable' && !unavailableReason) unavailableReason = res.reason;
      }
    }
  } else if (!native.isCustom && cwdVariants.length === 0) {
    try {
      const entries = fs.readdirSync(native.sessionsRoot, { withFileTypes: true });
      let best: { filePath: string; dir: string; mtimeMs: number } | null = null;
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        const subDir = path.join(native.sessionsRoot, ent.name);
        const res = findPiSessionTranscriptInDir(sessionId, subDir, {
          strictHeader: true,
          protectedRoots,
        });
        if (res.kind === 'found' && (!best || res.mtimeMs >= best.mtimeMs)) {
          best = { filePath: res.filePath, dir: subDir, mtimeMs: res.mtimeMs };
        } else if (res.kind === 'unavailable' && !unavailableReason) {
          unavailableReason = res.reason;
        }
      }
      if (best) {
        return {
          status: 'found',
          transcript: { filePath: best.filePath, dir: best.dir, source: 'native' },
        };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        unavailableReason = `无法读取 Pi 原生会话根目录（${native.sessionsRoot}）：${code || String(err)}`;
      }
    }
  }

  // 3. Backward-compatible fallback to legacy `.data/pi-sessions/` (strictly non-symlink root & files)
  if (opts.includeLegacy !== false) {
    const res = findPiSessionTranscriptInDir(sessionId, legacyDir, {
      cwdVariants: cwdVariants.length > 0 ? cwdVariants : undefined,
      strictHeader: true,
      rejectSymlinks: true,
      protectedRoots,
    });
    if (res.kind === 'found') {
      return {
        status: 'found',
        transcript: { filePath: res.filePath, dir: legacyDir, source: 'legacy' },
      };
    }
    if (res.kind === 'unavailable' && !unavailableReason) unavailableReason = res.reason;
  }

  if (unavailableReason) {
    return { status: 'unavailable', reason: unavailableReason };
  }
  return { status: 'missing' };
}

export function locatePiSessionTranscriptFile(
  sessionId: string,
  sessionsDirOrOpts?: string | PiSessionLookupOptions
): LocatedPiSessionTranscript | null {
  const res = inspectPiSessionTranscriptStatus(sessionId, sessionsDirOrOpts);
  return res.status === 'found' ? res.transcript : null;
}

function findPiSessionTranscriptFile(
  sessionId: string,
  sessionsDirOrOpts?: string | PiSessionLookupOptions
): string | null {
  return locatePiSessionTranscriptFile(sessionId, sessionsDirOrOpts)?.filePath ?? null;
}

export function hasPiSessionTranscriptFile(
  sessionId: string,
  sessionsDirOrOpts?: string | PiSessionLookupOptions
): boolean {
  return Boolean(findPiSessionTranscriptFile(sessionId, sessionsDirOrOpts));
}

export function inspectPiSessionTranscriptToolsFromFile(
  filePath: string | null | undefined
): { hasRecordedLoadout: boolean; activeTools: string[]; removedTools: string[] } {
  const empty = { hasRecordedLoadout: false, activeTools: [], removedTools: [] };
  if (!filePath) return empty;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const entries: Array<Record<string, unknown>> = [];
    const byId = new Map<string, Record<string, unknown>>();
    let leafId: string | null = null;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      if (rec.type === 'session') continue;
      entries.push(rec);
      if (typeof rec.id === 'string' && rec.id) {
        byId.set(rec.id, rec);
        leafId = rec.id;
      }
    }

    // Walk active branch (leaf -> root) when id/parentId chain exists, else use file order
    let branch: Array<Record<string, unknown>> = entries;
    if (leafId && byId.size > 0) {
      const walked: Array<Record<string, unknown>> = [];
      const visited = new Set<string>();
      let curId: string | null = leafId;
      while (curId && !visited.has(curId)) {
        visited.add(curId);
        const node = byId.get(curId);
        if (!node) break;
        walked.push(node);
        curId = typeof node.parentId === 'string' && node.parentId ? node.parentId : null;
      }
      if (walked.length > 0) {
        branch = walked.reverse();
      }
    }

    let hasRecordedLoadout = false;
    const activeSet = new Set<string>();
    const removedSet = new Set<string>();
    const extractToolName = (item: unknown): string => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
        return ((item as { name: string }).name || '').trim();
      }
      return '';
    };

    for (const rec of branch) {
      if (rec.type !== 'message') continue;
      const msg = rec.message;
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
      const m = msg as Record<string, unknown>;
      if (m.role !== 'system') continue;
      const added = Array.isArray(m.toolsAdded) ? m.toolsAdded : null;
      const removed = Array.isArray(m.toolsRemoved) ? m.toolsRemoved : null;
      if (!added && !removed) continue;
      hasRecordedLoadout = true;
      // Mirrors Pi `@earendil-works/pi-ai` `transcript.js:41-50`: apply removals BEFORE additions
      // so a tool replaced/updated within the same system message ends up active.
      if (removed) {
        for (const item of removed) {
          const name = extractToolName(item);
          if (!name) continue;
          activeSet.delete(name);
          removedSet.add(name);
        }
      }
      if (added) {
        for (const item of added) {
          const name = extractToolName(item);
          if (!name) continue;
          activeSet.add(name);
          removedSet.delete(name);
        }
      }
    }

    return {
      hasRecordedLoadout,
      activeTools: Array.from(activeSet),
      removedTools: Array.from(removedSet),
    };
  } catch {
    return empty;
  }
}

/**
 * Replays recorded `toolsAdded`/`toolsRemoved` entries on the active branch of a Pi CLI
 * session transcript. Pi CLI restores its last recorded tool loadout when resuming a
 * session without `--tools`, which leaves built-in coding tools (`bash`/`edit`/`write`)
 * locked out if an earlier turn ran in `plan` or `readonly` mode.
 */
export function inspectPiSessionTranscriptTools(
  sessionId: string,
  sessionsDirOrOpts?: string | PiSessionLookupOptions
): { hasRecordedLoadout: boolean; activeTools: string[]; removedTools: string[] } {
  const filePath = findPiSessionTranscriptFile(sessionId, sessionsDirOrOpts);
  return inspectPiSessionTranscriptToolsFromFile(filePath);
}

/**
 * Computes `+tool` CLI modifiers needed when resuming a Pi session in writable `execute`
 * mode after an earlier `plan`/`readonly` turn restricted its persisted tool loadout.
 * Returns `[]` for fresh sessions, older Pi versions without recorded loadouts, or sessions
 * that already have full default tools active.
 */
export function computePiResumeToolModifiers(opts: {
  resumeSessionId?: string;
  isReadOnly: boolean;
  excludedTools?: string[];
  transcriptFilePath?: string | null;
  sessionsDir?: string;
  cwd?: string;
  writableRoots?: string[];
  referenceRoots?: string[];
  piAgentDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  legacySessionsDir?: string;
}): string[] {
  if (opts.isReadOnly || !opts.resumeSessionId) return [];
  const state =
    opts.transcriptFilePath !== undefined
      ? inspectPiSessionTranscriptToolsFromFile(opts.transcriptFilePath)
      : inspectPiSessionTranscriptTools(opts.resumeSessionId, {
          sessionsDir: opts.sessionsDir,
          cwd: opts.cwd,
          writableRoots: opts.writableRoots,
          referenceRoots: opts.referenceRoots,
          piAgentDir: opts.piAgentDir,
          homeDir: opts.homeDir,
          env: opts.env,
          legacySessionsDir: opts.legacySessionsDir,
        });
  if (!state.hasRecordedLoadout) return [];

  const activeSet = new Set(state.activeTools);
  const excludedSet = new Set(
    (opts.excludedTools || []).map((t) => t.trim().toLowerCase()).filter(Boolean)
  );
  const defaultTools = resolvePiDefaultTools(opts.piAgentDir, {
    cwd: opts.cwd,
    homeDir: opts.homeDir,
    env: opts.env,
  });
  const modifiers: string[] = [];
  const seen = new Set<string>();

  for (const tool of defaultTools) {
    if (
      !excludedSet.has(tool.toLowerCase()) &&
      !activeSet.has(tool) &&
      isExactToolName(tool) &&
      !seen.has(tool)
    ) {
      seen.add(tool);
      modifiers.push(`+${tool}`);
    }
  }
  // If an intermediate readonly turn (`--no-mcp`) removed previously active MCP/extension
  // tools from this session, re-add them too so resuming writable/verify mode restores full parity.
  for (const tool of state.removedTools) {
    if (
      !excludedSet.has(tool.toLowerCase()) &&
      !PI_BUILTIN_TOOL_NAMES.has(tool) &&
      !activeSet.has(tool) &&
      isExactToolName(tool) &&
      !seen.has(tool)
    ) {
      seen.add(tool);
      modifiers.push(`+${tool}`);
    }
  }
  return modifiers;
}

const PI_REVIEW_VERIFY_EXCLUDED_TOOLS = ['edit', 'write'];

export function buildPiExecArgs(opts: {
  sessionId: string;
  sessionDir?: string;
  cwd?: string;
  protectedWorkspaceRoots?: string[];
  writableRoots?: string[];
  referenceRoots?: string[];
  mode: RunnerExecutionParams['mode'];
  permissionMode?: RunnerExecutionParams['permissionMode'];
  reviewVerify?: boolean;
  model?: string;
  provider?: string;
  effort?: string;
  resumeSessionId?: string;
  promptFile: string;
  imagePaths?: string[];
  piAgentDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  legacySessionsDir?: string;
}): {
  args: string[];
  unlockedTools: string[];
  effectiveSessionDir?: string;
  locatedFilePath?: string;
  locatedSource?: LocatedPiSessionTranscript['source'];
  projectRedirectBlocked?: boolean;
  blockedProjectSessionDir?: string;
} {
  // By default omit `--session-dir` so Pi CLI stores sessions in its native location
  // (`~/.pi/agent/sessions/--<encoded-cwd>--/`, or `PI_CODING_AGENT_SESSION_DIR` / `settings.json`),
  // allowing external tools such as CC-Switch and `pi --resume` to discover them seamlessly.
  // Exceptions where we explicitly pass `--session-dir`:
  // 1. Caller explicitly supplied `opts.sessionDir`.
  // 2. P0-01 safety guard: `<cwd>/.pi/settings.json` redirected `sessionDir` into a protected
  //    workspace / readonly reference root -> override with the safe native fallback dir.
  // 3. Backward-compatible resume of a legacy session stored in `.data/pi-sessions/` (or symlinked cwd dir).
  let effectiveSessionDir = opts.sessionDir || undefined;
  let projectRedirectBlocked = false;
  let blockedProjectSessionDir: string | undefined;
  let located: LocatedPiSessionTranscript | null = null;

  if (effectiveSessionDir) {
    if (opts.resumeSessionId) {
      const lookupRes = inspectPiSessionTranscriptStatus(opts.resumeSessionId, {
        sessionsDir: effectiveSessionDir,
        legacySessionsDir: opts.legacySessionsDir,
      });
      if (lookupRes.status === 'found') {
        located = lookupRes.transcript;
      } else if (lookupRes.status === 'unavailable') {
        throw Object.assign(new Error(lookupRes.reason), { status: 409 });
      } else {
        throw Object.assign(
          new Error('原 Pi 会话文件已不存在或校验失败，已中止续跑以避免在无历史上下文下隐式新建会话'),
          { status: 409 }
        );
      }
    }
  } else {
    const safeTarget = resolveSafePiSessionStorage({
      cwd: opts.cwd,
      protectedWorkspaceRoots: opts.protectedWorkspaceRoots,
      writableRoots: opts.writableRoots,
      referenceRoots: opts.referenceRoots,
      piAgentDir: opts.piAgentDir,
      homeDir: opts.homeDir,
      env: opts.env,
      throwOnUnsafe: true,
    });
    if (safeTarget.overrideSessionDir) {
      effectiveSessionDir = safeTarget.overrideSessionDir;
      projectRedirectBlocked = safeTarget.projectRedirectBlocked;
      blockedProjectSessionDir = safeTarget.blockedProjectSessionDir;
    }

    if (opts.resumeSessionId) {
      const lookupRes = inspectPiSessionTranscriptStatus(opts.resumeSessionId, {
        cwd: opts.cwd,
        protectedWorkspaceRoots: opts.protectedWorkspaceRoots,
        writableRoots: opts.writableRoots,
        referenceRoots: opts.referenceRoots,
        piAgentDir: opts.piAgentDir,
        homeDir: opts.homeDir,
        env: opts.env,
        legacySessionsDir: opts.legacySessionsDir,
      });
      if (lookupRes.status === 'unsafe') {
        throw Object.assign(new Error(lookupRes.reason), { status: 403 });
      }
      if (lookupRes.status === 'unavailable') {
        throw Object.assign(new Error(lookupRes.reason), { status: 409 });
      }
      if (lookupRes.status === 'missing') {
        // R2-P1-02: Fail fast instead of letting Pi silently create an empty session under the old ID
        throw Object.assign(
          new Error('原 Pi 会话文件已不存在或校验失败，已中止续跑以避免在无历史上下文下隐式新建会话'),
          { status: 409 }
        );
      }
      located = lookupRes.transcript;
      if (located.source === 'legacy') {
        effectiveSessionDir = located.dir;
      } else if (
        located.source === 'native' &&
        !effectiveSessionDir &&
        safeTarget.effectiveDir &&
        !piPathsEqual(located.dir, safeTarget.effectiveDir)
      ) {
        effectiveSessionDir = located.dir;
      }
    }
  }

  const args: string[] = ['--mode', 'json', '--print'];
  if (effectiveSessionDir) {
    args.push('--session-dir', effectiveSessionDir);
  }
  // R2-P1-01: When resuming an already-verified transcript, pass `--session <exact-file-path>`
  // (never combined with `--session-id`) so Pi CLI opens the exact file we validated & replayed
  // tools from, eliminating re-enumeration / symlink / alias divergence.
  if (opts.resumeSessionId && located) {
    args.push('--session', located.filePath);
  } else {
    args.push('--session-id', opts.sessionId);
  }

  // If model already uses "provider/model" syntax (e.g. "q2-gpt/Flux"), pass --model directly.
  // Never pass --provider without --model, as Pi CLI rejects standalone --provider.
  if (opts.model) {
    if (opts.provider && !opts.model.includes('/')) {
      args.push('--provider', opts.provider);
    }
    args.push('--model', opts.model);
  }

  if (opts.effort) {
    args.push('--thinking', opts.effort);
  }

  const isVerify = Boolean(opts.reviewVerify);
  const isReadOnly = !isVerify && (opts.mode !== 'execute' || opts.permissionMode === 'readonly');
  let unlockedTools: string[] = [];
  if (isVerify) {
    // Reviewer verification mode: keep read/search/bash/powershell + ALL MCP/extension tools active,
    // while strictly disabling built-in file editing tools (`edit`, `write`).
    const modifiers = computePiResumeToolModifiers({
      resumeSessionId: opts.resumeSessionId,
      isReadOnly: false,
      excludedTools: PI_REVIEW_VERIFY_EXCLUDED_TOOLS,
      transcriptFilePath: located?.filePath ?? null,
      cwd: opts.cwd,
      piAgentDir: opts.piAgentDir,
      homeDir: opts.homeDir,
      env: opts.env,
    });
    if (modifiers.length > 0) {
      args.push('--tools', modifiers.join(','));
      unlockedTools = modifiers.map((m) => m.slice(1));
    }
    args.push('--exclude-tools', PI_REVIEW_VERIFY_EXCLUDED_TOOLS.join(','));
  } else if (isReadOnly) {
    args.push('--tools', 'read,grep,find,ls', '--no-mcp');
  } else {
    const modifiers = computePiResumeToolModifiers({
      resumeSessionId: opts.resumeSessionId,
      isReadOnly: false,
      transcriptFilePath: located?.filePath ?? null,
      cwd: opts.cwd,
      piAgentDir: opts.piAgentDir,
      homeDir: opts.homeDir,
      env: opts.env,
    });
    if (modifiers.length > 0) {
      args.push('--tools', modifiers.join(','));
      unlockedTools = modifiers.map((m) => m.slice(1));
    }
  }

  args.push('--');
  args.push(`@${opts.promptFile}`);
  for (const img of opts.imagePaths || []) {
    args.push(`@${img}`);
  }
  args.push('请完整阅读附带的任务文件与图片并按要求执行。');

  return {
    args,
    unlockedTools,
    ...(effectiveSessionDir ? { effectiveSessionDir } : {}),
    ...(located ? { locatedFilePath: located.filePath, locatedSource: located.source } : {}),
    ...(projectRedirectBlocked ? { projectRedirectBlocked, blockedProjectSessionDir } : {}),
  };
}

export function extractPiMessageEndError(msg: Record<string, unknown>): {
  isError: boolean;
  isLengthTruncated: boolean;
  errorMessage: string;
} {
  const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason.trim().toLowerCase() : '';
  const rawErr = typeof msg.errorMessage === 'string' ? msg.errorMessage.trim() : '';
  if (stopReason === 'error' || stopReason === 'aborted') {
    return {
      isError: true,
      isLengthTruncated: false,
      errorMessage:
        rawErr ||
        (stopReason === 'aborted'
          ? 'Pi 模型请求已中止'
          : 'Pi 模型请求失败（stopReason=error）'),
    };
  }
  return {
    isError: false,
    isLengthTruncated: stopReason === 'length',
    errorMessage: '',
  };
}

export function startPiRun(params: RunnerExecutionParams): RunningHandle {
  const isWin = process.platform === 'win32';
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...params.extraEnv };
  const promptFilename = `pi-prompt-${params.turnIndex}.md`;
  let promptFile = '';
  try {
    const assetsDir = ensureVerifiedRunAssetsSubdir(params.runId);
    // Write prompt safely via atomic temp + symlink guard so Windows shell never hits escaping or 8KB arg limits
    promptFile = writeVerifiedRunAssetFile(assetsDir, promptFilename, params.prompt, {
      mode: 'replace',
    });
  } catch (prepErr) {
    if (prepErr && typeof prepErr === 'object') {
      (prepErr as { failedBeforeSpawn?: boolean }).failedBeforeSpawn = true;
    }
    throw prepErr;
  }
  const cleanupPromptFile = (scheduleRetries = true) => {
    removeFileWithRetry(promptFile, {
      scheduleRetries,
      verifyBeforeUnlink: () => resolveVerifiedRunAssetFilePath(params.runId, promptFilename),
    });
  };
  const redact = params.redactText || ((s: string) => s);

  const startedAt = Date.now();
  // Always generate a fresh unique session ID when not explicitly resuming, so independent
  // cross-reviews on the same run never pollute each other with stale history.
  const sessionId =
    params.resumeSessionId || `codeup-${params.runId}-t${params.turnIndex}-${startedAt.toString(36)}`;

  let unlockedTools: string[] = [];
  let projectRedirectNotice = '';
  let child: ReturnType<typeof spawn>;
  try {
    const built = buildPiExecArgs({
      sessionId,
      cwd: params.worktreePath,
      protectedWorkspaceRoots: params.protectedWorkspaceRoots,
      writableRoots: params.writableRoots,
      referenceRoots: params.referenceRoots,
      mode: params.mode,
      permissionMode: params.permissionMode,
      reviewVerify: Boolean(params.reviewVerify),
      model: params.model,
      provider: params.provider,
      effort: params.effort,
      resumeSessionId: params.resumeSessionId,
      promptFile,
      imagePaths: params.imagePaths,
      env: childEnv,
    });
    unlockedTools = built.unlockedTools;
    if (built.projectRedirectBlocked) {
      projectRedirectNotice = `已拦截项目 .pi/settings.json 的危险 sessionDir（${built.blockedProjectSessionDir || '工作区内路径'}），已安全改写至 Pi 原生目录`;
    }
    // R3-P1-02: Uniform final verification on EVERY resumed Pi transcript right before spawn:
    // 1) lstat regular non-symlink file, 2) realpath outside all protected workspace roots,
    // 3) unidirectional containment inside PI_SESSIONS_DIR when resuming legacy, 4) live header id + cwd check.
    if (params.resumeSessionId && built.locatedFilePath) {
      let liveLst: fs.Stats;
      let realLocatedFile: string;
      try {
        liveLst = fs.lstatSync(built.locatedFilePath);
        if (liveLst.isSymbolicLink() || !liveLst.isFile()) {
          throw Object.assign(
            new Error('安全拦截：Pi 续跑会话文件不能是符号链接或非普通文件'),
            { status: 403 }
          );
        }
        realLocatedFile = fs.realpathSync(built.locatedFilePath);
      } catch (err) {
        if ((err as { status?: number })?.status === 403) throw err;
        throw Object.assign(new Error('原 Pi 会话文件在启动前已失效或不可访问，已中止续跑'), {
          status: 409,
        });
      }
      const protectedRoots = collectProtectedWorkspaceRoots({
        cwd: params.worktreePath,
        protectedWorkspaceRoots: params.protectedWorkspaceRoots,
        writableRoots: params.writableRoots,
        referenceRoots: params.referenceRoots,
      });
      if (isDirInsideAnyProtectedRoot(realLocatedFile, protectedRoots)) {
        throw Object.assign(
          new Error('安全拦截：Pi 续跑会话文件真实路径位于受保护工作区或只读参考目录内，已拒绝启动'),
          { status: 403 }
        );
      }
      const isLegacyTarget =
        built.locatedSource === 'legacy' || isPathInsideRoot(realLocatedFile, PI_SESSIONS_DIR);
      if (isLegacyTarget) {
        const verifiedLegacyRoot = ensureVerifiedManagedDir(PI_SESSIONS_DIR, 'Pi 会话目录');
        if (!isVerifiedNonSymlinkSessionFile(built.locatedFilePath, verifiedLegacyRoot)) {
          throw Object.assign(
            new Error('安全拦截：旧版 Pi 会话文件校验失败（可能为符号链接或越界文件）'),
            { status: 403 }
          );
        }
      }
      const liveHeader = readPiSessionHeader(built.locatedFilePath);
      if (liveHeader.kind === 'unavailable') {
        throw Object.assign(new Error(liveHeader.reason), { status: 409 });
      }
      const liveCwdVariants = collectCwdVariants(params.worktreePath);
      if (
        liveHeader.kind !== 'session' ||
        liveHeader.id !== params.resumeSessionId ||
        !matchesAnyCwdVariant(liveHeader.cwd, liveCwdVariants)
      ) {
        throw Object.assign(
          new Error('原 Pi 会话文件在启动前已失效、ID 不匹配或工作目录不兼容，已中止续跑'),
          { status: 409 }
        );
      }
    }

    const spec = resolveCliSpawnSpec('pi');
    if (!spec || spec.shell) {
      cleanupPromptFile();
      return {
        abort: () => {},
        failedBeforeSpawn: true,
        done: Promise.resolve({
          exitCode: 1,
          summary: '',
          error: !spec
            ? '未找到 Pi CLI (pi) 可执行文件，请先安装并确认 PATH 配置正确'
            : `检测到无法直接安全传递参数的 Windows 批处理封装（${spec.displayPath}），已拒绝通过 cmd.exe 启动 pi`,
        }),
      };
    }
    const spawnCmd = spec.command;
    const spawnArgs = [...spec.prefixArgs, ...built.args];
    child = spawn(spawnCmd, spawnArgs, {
      cwd: params.worktreePath,
      shell: false,
      detached: !isWin,
      windowsHide: shouldHideChildWindow(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    cleanupPromptFile();
    // R3-P1-04: Mark synchronous pre-spawn failures explicitly so callers know OS spawn never occurred
    if (err && typeof err === 'object') {
      (err as { failedBeforeSpawn?: boolean }).failedBeforeSpawn = true;
    }
    throw err;
  }
  child.once('spawn', () => {
    // Only persist session_id & confirm spawn AFTER OS process actually spawned without ENOENT/EACCES
    params.onSessionId(sessionId);
    params.onSpawned?.();
  });

  try {
    params.onTelemetry?.({
      actualModel: params.model || 'Pi 默认',
      actualEffort: params.effort || 'default',
      usage: { verified: false },
    });

    params.onEvent({
      kind: 'system',
      title: 'Pi CLI 已启动',
      content: `Session: ${sessionId} | Mode: ${params.reviewVerify ? 'verify (实测禁改源码 · 允许浏览器/MCP/命令)' : params.mode} | Model: ${params.model || '默认'}${params.effort ? ` | Thinking: ${params.effort}` : ''}${unlockedTools.length > 0 ? ` | 已恢复执行工具: ${unlockedTools.slice(0, 6).join(', ')}${unlockedTools.length > 6 ? ` 等 ${unlockedTools.length} 项` : ''}` : ''}${projectRedirectNotice ? ` | ${projectRedirectNotice}` : ''}`,
    });
  } catch {
    // Post-spawn telemetry/event write failure must NEVER lose control of the live child handle
  }

  let buffer = '';
  let lastSummary = '';
  let lastReplyTruncated = false;
  let stderrText = '';
  let aborted = false;
  let terminalError = '';
  let streamingAcc = '';
  let hasOpenStreamDelta = false;
  let turnInputTokens = 0;
  let turnOutputTokens = 0;
  let turnCacheReadTokens = 0;
  let turnTotalTokens = 0;
  let hasTurnUsage = false;

  const extractContentBlocks = (content: unknown): { text: string; thinking: string } => {
    if (typeof content === 'string') return { text: content, thinking: '' };
    if (!Array.isArray(content)) return { text: '', thinking: '' };
    const texts: string[] = [];
    const thinkings: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
      if (b.type === 'thinking' && typeof b.thinking === 'string') thinkings.push(b.thinking);
    }
    return { text: texts.join('\n').trim(), thinking: thinkings.join('\n').trim() };
  };

  const handleJsonLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(trimmed);
    } catch {
      params.onEvent({ kind: 'system', title: 'pi', content: trimmed });
      return;
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      params.onEvent({ kind: 'system', title: 'pi', content: trimmed });
      return;
    }
    const obj = rawParsed as Record<string, unknown>;

    const type = String(obj.type || '');
    if (type === 'session' && typeof obj.id === 'string') {
      params.onSessionId(obj.id);
      return;
    }

    if (type === 'message_update') {
      const ame =
        obj.assistantMessageEvent && typeof obj.assistantMessageEvent === 'object'
          ? (obj.assistantMessageEvent as { type?: string; delta?: string })
          : undefined;
      if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
        streamingAcc += ame.delta;
        hasOpenStreamDelta = true;
        params.onStreamDelta?.({ stepKey: `pi-${params.turnIndex}`, text: streamingAcc, done: false });
      } else if (ame?.type === 'thinking_delta' && typeof ame.delta === 'string' && ame.delta) {
        params.onProgress?.('思考中...');
      }
      return;
    }

    if (type === 'message_end') {
      const rawMsg = obj.message;
      if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) return;
      const msg = rawMsg as Record<string, unknown>;
      if (msg.role !== 'assistant') return;
      streamingAcc = '';
      hasOpenStreamDelta = false;
      params.onStreamDelta?.({ stepKey: `pi-${params.turnIndex}`, text: '', done: true });

      const endState = extractPiMessageEndError(msg);
      if (endState.isError) {
        terminalError = endState.errorMessage;
        params.onEvent({
          kind: 'error',
          title: 'Pi 模型请求失败',
          content: endState.errorMessage,
        });
      } else {
        // Clear any transient error from an earlier failed attempt if Pi auto-retry succeeded
        terminalError = '';
        if (endState.isLengthTruncated) {
          params.onEvent({
            kind: 'system',
            title: 'Pi 输出达到最大长度上限',
            content: '模型因达到最大输出长度限制提前截断，如需继续请追问「继续完成」。',
          });
        }
      }

      const msgModel = typeof msg.model === 'string' ? msg.model : '';
      const msgProvider = typeof msg.provider === 'string' ? msg.provider : '';
      const usage =
        msg.usage && typeof msg.usage === 'object' && !Array.isArray(msg.usage)
          ? (msg.usage as Record<string, unknown>)
          : undefined;
      if (msgModel || usage) {
        const confirmed = msgProvider && msgModel ? `${msgProvider}/${msgModel}` : msgModel || params.model || 'Pi 默认';
        if (usage) {
          hasTurnUsage = true;
          if (typeof usage.input === 'number') turnInputTokens += usage.input;
          if (typeof usage.output === 'number') turnOutputTokens += usage.output;
          if (typeof usage.cacheRead === 'number') turnCacheReadTokens += usage.cacheRead;
          if (typeof usage.totalTokens === 'number') turnTotalTokens += usage.totalTokens;
        }
        params.onTelemetry?.({
          actualModel: confirmed,
          actualEffort: params.effort || 'default',
          usage: {
            input_tokens: hasTurnUsage ? turnInputTokens : undefined,
            output_tokens: hasTurnUsage ? turnOutputTokens : undefined,
            cache_read_tokens: hasTurnUsage ? turnCacheReadTokens : undefined,
            total_tokens: hasTurnUsage ? turnTotalTokens : undefined,
            duration_seconds: (Date.now() - startedAt) / 1000,
            verified: Boolean(msgModel),
          },
        });
      }
      const { text, thinking } = extractContentBlocks(msg.content);
      if (thinking) {
        params.onEvent({ kind: 'thinking', title: 'Pi 思考过程', content: thinking });
      }
      if (text) {
        lastSummary = text;
        lastReplyTruncated = Boolean(!endState.isError && endState.isLengthTruncated);
        params.onSummary(text);
        params.onEvent({ kind: 'message', title: 'Pi 回复', content: text });
      } else if (!endState.isError && endState.isLengthTruncated) {
        lastReplyTruncated = true;
      }
      return;
    }

    if (type === 'tool_execution_start') {
      const toolName = String(obj.toolName || 'tool');
      // Redact secrets BEFORE slicing so truncated partial tokens can never escape redaction
      const argsPreview = obj.args ? redact(JSON.stringify(obj.args)).slice(0, 1200) : '';
      params.onEvent({
        kind: 'tool_call',
        title: `调用工具: ${toolName}`,
        content: argsPreview,
        meta: { toolName },
      });
      return;
    }

    if (type === 'tool_execution_end') {
      const toolName = String(obj.toolName || 'tool');
      const isError = Boolean(obj.isError);
      const resObj = obj.result as { content?: unknown } | string | undefined;
      let text = '';
      if (typeof resObj === 'string') {
        text = resObj;
      } else if (resObj && typeof resObj === 'object') {
        text = extractContentBlocks(resObj.content).text || JSON.stringify(resObj);
      }
      params.onEvent({
        kind: 'tool_result',
        title: `${toolName} ${isError ? '失败' : '完成'}`,
        content: redact(text).slice(0, 3000),
        meta: { toolName, isToolError: isError },
      });
      return;
    }

    if (type === 'error') {
      const msg = String(obj.message || obj.error || JSON.stringify(obj));
      terminalError = msg;
      params.onEvent({
        kind: 'error',
        title: 'Pi 错误',
        content: msg,
      });
    }
  };

  const safeHandleJsonLine = (line: string) => {
    try {
      handleJsonLine(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      params.onEvent({
        kind: 'system',
        title: 'Pi 输出解析异常（已忽略单行）',
        content: `${msg}\n${redact(line).slice(0, 400)}`,
      });
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');

  child.stdout?.on('data', (chunk: string) => {
    params.onIo?.();
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) safeHandleJsonLine(line);
  });

  // Only suppress "No project session found ... creating a new session" on fresh sessions;
  // when resuming an existing session, surface it so unexpected context loss is never hidden.
  const HARMLESS_PI_STDERR_RE = params.resumeSessionId
    ? /ExperimentalWarning:|DeprecationWarning:/i
    : /Warning:\s*No project session found with id|creating a new session with that id|ExperimentalWarning:|DeprecationWarning:/i;

  let stderrBuf = '';
  const flushStderrLines = (flushRemainder = false) => {
    const parts = stderrBuf.split(/\r?\n/);
    stderrBuf = flushRemainder ? '' : (parts.pop() ?? '');
    const meaningfulLines = parts
      .map((l) => l.trim())
      .filter((l) => l && !HARMLESS_PI_STDERR_RE.test(l));
    if (meaningfulLines.length === 0) return;
    const filtered = redact(meaningfulLines.join('\n'));
    if (stderrText.length < 32_000) {
      stderrText += `${filtered}\n`;
    }
    params.onEvent({
      kind: 'tool_result',
      title: 'stderr',
      content: filtered.slice(0, 2000),
      meta: { isStderr: true, isToolError: true },
    });
  };

  child.stderr?.on('data', (chunk: string) => {
    params.onIo?.();
    stderrBuf += chunk;
    flushStderrLines(false);
  });

  const done = new Promise<{
    exitCode: number;
    summary: string;
    error?: string;
    orphanedPipeAfterExit?: boolean;
    outputTruncated?: boolean;
  }>((resolve) => {
    let settled = false;
    const exitGuard = attachProcessExitCloseFallback(child, (code, { orphanedPipeAfterExit }) => {
      if (settled) return;
      settled = true;
      cleanupPromptFile(true);
      if (buffer.trim()) safeHandleJsonLine(buffer);
      if (hasOpenStreamDelta) {
        hasOpenStreamDelta = false;
        streamingAcc = '';
        params.onStreamDelta?.({ stepKey: `pi-${params.turnIndex}`, text: '', done: true });
      }
      if (stderrBuf.trim()) flushStderrLines(true);
      if (orphanedPipeAfterExit && !aborted) {
        params.onEvent({
          kind: 'system',
          title: '子进程已退出（检测到后台衍生进程持有管道）',
          content: 'Pi CLI 主进程已结束，已自动断开残留输出管道以结束本轮等待。',
        });
      }
      const exitCode = code ?? 1;
      const orphanFlag = orphanedPipeAfterExit ? { orphanedPipeAfterExit: true } : {};
      const truncatedFlag = lastReplyTruncated ? { outputTruncated: true } : {};
      if (aborted) {
        resolve({ exitCode: 130, summary: lastSummary, error: '已手动中止执行', ...orphanFlag });
      } else if (terminalError || exitCode !== 0) {
        resolve({
          exitCode: exitCode || 1,
          summary: lastSummary,
          error: terminalError || stderrText.trim().slice(0, 1200) || `Pi 退出码 ${exitCode}`,
          ...orphanFlag,
          ...truncatedFlag,
        });
      } else {
        resolve({ exitCode: 0, summary: lastSummary, ...orphanFlag, ...truncatedFlag });
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      exitGuard.cancel();
      cleanupPromptFile(true);
      if (hasOpenStreamDelta) {
        hasOpenStreamDelta = false;
        streamingAcc = '';
        params.onStreamDelta?.({ stepKey: `pi-${params.turnIndex}`, text: '', done: true });
      }
      resolve({ exitCode: 1, summary: lastSummary, error: err.message });
    });
  });

  return {
    abort: () => {
      aborted = true;
      killChildProcessTree(child);
      cleanupPromptFile(false);
    },
    done,
  };
}
