import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { scanCliGlobalCapabilities } from './capabilities.js';
import type { CliInfo, RunnerType } from './types.js';

const execFileAsync = promisify(execFile);

const CLI_DEFS: Array<{
  id: RunnerType;
  bin: string;
  name: string;
  hint: string;
  npmPkgs: string[];
}> = [
  {
    id: 'agy',
    bin: 'agy',
    name: 'Antigravity CLI (agy)',
    hint: '原生支持 Gemini 4 / Claude 5.5 多模型、plan/auto 模式、图片/附件直读与会话续聊',
    npmPkgs: [],
  },
  {
    id: 'codex',
    bin: 'codex',
    name: 'Codex CLI (ChatGPT/Codex Pro)',
    hint: '适合主力编码、复杂 Bug 排查与重构，支持 read-only 规划、多图输入与会话续聊',
    npmPkgs: ['@openai/codex'],
  },
  {
    id: 'claude',
    bin: 'claude',
    name: 'Claude Code CLI',
    hint: 'Anthropic 官方编码代理，支持 Opus/Sonnet/Haiku 多模型、Plan 只读规划、会话续聊与 Skills/MCP 生态',
    npmPkgs: ['@anthropic-ai/claude-code'],
  },
  {
    id: 'pi',
    bin: 'pi',
    name: 'Pi CLI (多模型)',
    hint: '支持多模型切换与只读工具集规划，直接使用本机已配置好的 Pi CLI',
    npmPkgs: ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent', '@earendil-works/pi'],
  },
];

function collectFallbackSearchDirs(): string[] {
  const dirs = new Set<string>();
  const addIfExists = (p?: string) => {
    if (p && fs.existsSync(p)) dirs.add(p);
  };

  if (process.platform === 'win32') {
    addIfExists(path.join(os.homedir(), '.local', 'bin'));
    addIfExists(path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin'));
    addIfExists(process.env.NVM_SYMLINK);
    addIfExists(process.env.NVM_HOME);
    addIfExists(path.join(process.env.APPDATA || '', 'npm'));
    addIfExists(path.join(process.env.LOCALAPPDATA || '', 'pnpm'));
    addIfExists('C:\\Program Files\\nodejs');

    // Scan any PATH directory whose name includes "nvm" (e.g., D:\software\nvm)
    const nvmRoots = new Set<string>();
    if (process.env.NVM_HOME) nvmRoots.add(process.env.NVM_HOME);
    for (const seg of (process.env.PATH || '').split(';')) {
      const trimmed = seg.trim();
      if (trimmed && /nvm/i.test(trimmed) && fs.existsSync(trimmed)) {
        nvmRoots.add(trimmed);
      }
    }
    for (const root of nvmRoots) {
      try {
        const entries = fs
          .readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isDirectory() && /^v?\d+/i.test(e.name))
          .map((e) => e.name)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const verDir of entries) {
          dirs.add(path.join(root, verDir));
        }
      } catch {
        // ignore unreadable dir
      }
    }
  } else {
    const home = os.homedir();
    addIfExists('/opt/homebrew/bin');
    addIfExists('/usr/local/bin');
    addIfExists(path.join(home, '.local', 'bin'));
    addIfExists(path.join(home, '.agy', 'bin'));
    addIfExists(path.join(home, '.npm-global', 'bin'));
    addIfExists(path.join(home, 'Library', 'pnpm'));
    addIfExists(path.join(home, '.local', 'share', 'pnpm'));
    addIfExists(path.join(home, '.volta', 'bin'));

    const nvmVersionsDir = path.join(home, '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmVersionsDir)) {
      try {
        const vers = fs
          .readdirSync(nvmVersionsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const v of vers) {
          addIfExists(path.join(nvmVersionsDir, v, 'bin'));
        }
      } catch {
        // ignore
      }
    }
  }

  return Array.from(dirs);
}

function isRegularFileSafe(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findCliExecutableSync(bin: string): string {
  const isWin = process.platform === 'win32';
  const candidates = isWin ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];

  // 1. Check active PATH first
  const pathSep = isWin ? ';' : ':';
  for (const dir of (process.env.PATH || '').split(pathSep)) {
    const clean = dir.trim();
    if (!clean) continue;
    for (const file of candidates) {
      const full = path.join(clean, file);
      if (isRegularFileSafe(full)) {
        return full;
      }
    }
  }

  // 2. Fallback: scan nvm version directories & common global npm/pnpm dirs
  for (const dir of collectFallbackSearchDirs()) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      if (isRegularFileSafe(full)) {
        return full;
      }
    }
  }

  return '';
}

/**
 * On Windows, `windowsHide: true` passes `CREATE_NO_WINDOW` to `CreateProcessW`,
 * which detaches the child process from the parent's existing console (`启动工作台.cmd`).
 * When an AI CLI (`agy`/`codex`/`pi`) or `git` (hooks) then spawns grandchild console
 * binaries (`node` MCP servers, `git`, `powershell`, `cmd`, `rg`) without `CREATE_NO_WINDOW`,
 * Windows allocates a brand-new visible black `conhost.exe` window that flashes on screen.
 *
 * When the workbench server itself already has an attached console (launched from
 * `启动工作台.cmd` or any terminal) and child `stdio` is piped, setting `windowsHide: false`
 * lets the child and its entire grandchild subtree silently inherit the existing background
 * console with zero popup windows and zero terminal output pollution.
 *
 * When running truly headless (no attached console, e.g. GUI parent / service), we keep
 * `windowsHide: true` so direct child processes never allocate a console window.
 */
export function shouldHideChildWindow(opts?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  stdoutIsTTY?: boolean;
  stderrIsTTY?: boolean;
}): boolean {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'win32') return false;
  const env = opts?.env ?? process.env;
  if (env.CODEUP_FORCE_WINDOWS_HIDE === '1') return true;
  if (env.CODEUP_FORCE_WINDOWS_HIDE === '0') return false;
  const stdoutIsTTY = opts?.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
  const stderrIsTTY = opts?.stderrIsTTY ?? Boolean(process.stderr.isTTY);
  const hasConsole = stdoutIsTTY || stderrIsTTY || env.CODEUP_HAS_CONSOLE === '1';
  return !hasConsole;
}

/**
 * Terminates a spawned CLI runner and any descendant subprocesses it started.
 * On Windows, calls `taskkill /PID <pid> /T /F`.
 * On POSIX (when spawned with `detached: true`), signals the entire process group `-pid`
 * with `SIGTERM` and escalates to `SIGKILL` after 3s if still alive.
 */
export function killChildProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  try {
    if (process.platform === 'win32' && pid) {
      const killerEnv: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (/^(?:github_token|gh_token)$/i.test(k)) continue;
        killerEnv[k] = v;
      }
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        env: killerEnv,
      });
      killer.on('error', () => {
        // ignore
      });
      return;
    }
    if (process.platform !== 'win32' && pid) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      const timer = setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore (ESRCH when process group already exited)
          }
        }
      }, 3_000);
      timer.unref();
      return;
    }
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

/**
 * Guards CLI runner promises against an OS pipe-inheritance hang where the main CLI child
 * process exits (`exit` fires), yet a detached/background grandchild daemon (e.g. Vite dev
 * server or esbuild) inherited the stdout/stderr pipe handles so Node's `close` event never fires.
 *
 * On normal exit, `close` fires almost immediately and cancels the timer with zero overhead.
 * If `close` still has not fired after `graceMs` (extended slightly while data is actively
 * draining, up to `maxWaitMs`), local pipe readers are destroyed and `onFinalize` is invoked
 * once with the child's real exit code.
 */
export function attachProcessExitCloseFallback(
  child: ChildProcess,
  onFinalize: (code: number | null, info: { orphanedPipeAfterExit: boolean }) => void,
  options?: {
    graceMs?: number;
    maxWaitMs?: number;
    onOrphanedPipe?: () => void;
  }
): { cancel: () => void } {
  const graceMs = Math.max(50, options?.graceMs ?? 2_500);
  const maxWaitMs = Math.max(graceMs, options?.maxWaitMs ?? 6_000);
  const postDataExtendMs = 500;
  let settled = false;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let exitedMonoMs = 0;
  let hardDeadlineMonoMs = 0;
  let currentDeadlineMonoMs = 0;
  let exitedCode: number | null = null;

  const detachPostExitData = () => {
    child.stdout?.off('data', onPostExitData);
    child.stderr?.off('data', onPostExitData);
  };

  const clearDrainTimer = () => {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  };

  const cleanup = () => {
    clearDrainTimer();
    detachPostExitData();
    child.off('close', onClose);
    child.off('exit', onExit);
  };

  const finish = (code: number | null, orphanedPipeAfterExit: boolean) => {
    if (settled) return;
    settled = true;
    cleanup();
    onFinalize(code, { orphanedPipeAfterExit });
  };

  const armDeadlineTimer = (deadlineMonoMs: number) => {
    clearDrainTimer();
    currentDeadlineMonoMs = deadlineMonoMs;
    const delayMs = Math.max(1, Math.ceil(deadlineMonoMs - performance.now()));
    drainTimer = setTimeout(() => {
      if (settled) return;
      // Settle and detach `onClose` BEFORE destroying pipes or invoking hooks so a synchronous
      // `close` fired by `destroy()` can NEVER override `orphanedPipeAfterExit: true`.
      settled = true;
      cleanup();
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      try {
        options?.onOrphanedPipe?.();
      } catch {
        // ignore
      }
      onFinalize(exitedCode, { orphanedPipeAfterExit: true });
    }, delayMs);
    drainTimer.unref?.();
  };

  const onPostExitData = () => {
    if (settled || !exitedMonoMs) return;
    const now = performance.now();
    // Monotonically extend deadline on active post-exit draining without EVER shrinking
    // below `exitedMonoMs + graceMs` or exceeding `exitedMonoMs + maxWaitMs`.
    const candidateDeadline = Math.min(
      hardDeadlineMonoMs,
      Math.max(currentDeadlineMonoMs, now + postDataExtendMs)
    );
    if (candidateDeadline > currentDeadlineMonoMs + 10) {
      armDeadlineTimer(candidateDeadline);
    }
  };

  const onClose = (code: number | null) => {
    finish(code, false);
  };

  const onExit = (code: number | null) => {
    if (settled) return;
    exitedCode = code;
    exitedMonoMs = performance.now();
    hardDeadlineMonoMs = exitedMonoMs + maxWaitMs;
    child.stdout?.on('data', onPostExitData);
    child.stderr?.on('data', onPostExitData);
    armDeadlineTimer(exitedMonoMs + graceMs);
  };

  child.once('close', onClose);
  child.once('exit', onExit);

  return {
    cancel: () => {
      if (settled) return;
      settled = true;
      cleanup();
    },
  };
}

const DEFAULT_UNLINK_RETRY_DELAYS_MS = [150, 500, 1500];

/**
 * Unlink a regular temporary file (e.g. `pi-prompt-*.md`, `codex-last-*.txt`) with explicit
 * bounded async retries on transient Windows file locks (`EBUSY` / `EPERM` / `EACCES`).
 * Note: Node's `fs.rmSync` ignores `maxRetries`/`retryDelay` for non-recursive file deletes.
 */
export function removeFileWithRetry(
  filePath: string,
  opts?: {
    scheduleRetries?: boolean;
    retryDelaysMs?: number[];
    /**
     * Optional live safety verifier invoked right BEFORE every unlink attempt (initial and delayed retries).
     * Return a verified real file path to unlink, or `null` to stop safely without unlinking (e.g. if the
     * file is already gone, parent directory was swapped to a junction, or target became a symlink).
     */
    verifyBeforeUnlink?: () => string | null;
    /** Optional test-only unlink implementation injection (defaults to `fs.unlinkSync`). */
    unlinkFn?: (targetPath: string) => void;
  }
): boolean {
  const doUnlink = opts?.unlinkFn || fs.unlinkSync;
  const tryUnlink = (): { done: boolean; retryable: boolean } => {
    let targetPath = filePath;
    if (opts?.verifyBeforeUnlink) {
      const verified = opts.verifyBeforeUnlink();
      if (!verified) {
        return { done: true, retryable: false };
      }
      targetPath = verified;
    }
    try {
      doUnlink(targetPath);
      return { done: true, retryable: false };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return { done: true, retryable: false };
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      return { done: false, retryable };
    }
  };

  const first = tryUnlink();
  if (first.done) return true;
  if (!first.retryable || opts?.scheduleRetries === false) return false;

  const delays = opts?.retryDelaysMs ?? DEFAULT_UNLINK_RETRY_DELAYS_MS;
  let idx = 0;
  const runNext = () => {
    if (idx >= delays.length) return;
    const delay = delays[idx++];
    const timer = setTimeout(() => {
      const res = tryUnlink();
      if (!res.done && res.retryable) {
        runNext();
      }
    }, delay);
    timer.unref?.();
  };
  runNext();
  return false;
}

export interface CliSpawnSpec {
  command: string;
  prefixArgs: string[];
  shell: boolean;
  displayPath: string;
}

function resolveNativeCodexExe(shimPath: string): string {
  const shimDir = path.dirname(shimPath);
  const isArm64 = process.arch === 'arm64';
  const pkg = isArm64 ? '@openai/codex-win32-arm64' : '@openai/codex-win32-x64';
  const triple = isArm64 ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const candidates = [
    path.join(shimDir, 'node_modules', '@openai', 'codex', 'node_modules', ...pkg.split('/'), 'vendor', triple, 'bin', 'codex.exe'),
    path.join(shimDir, 'node_modules', ...pkg.split('/'), 'vendor', triple, 'bin', 'codex.exe'),
    path.join(shimDir, 'node_modules', '@openai', 'codex', 'vendor', triple, 'bin', 'codex.exe'),
  ];
  for (const c of candidates) {
    if (isRegularFileSafe(c)) return c;
  }
  return '';
}

function resolveNpmCmdShimNodeEntry(shimPath: string): { nodeExe: string; jsEntry: string } | null {
  try {
    const raw = fs.readFileSync(shimPath, 'utf8');
    const match =
      raw.match(/"%dp0%\\([^"]+\.(?:m?js|cjs))"/i) ||
      raw.match(/"%~dp0\\?([^"]+\.(?:m?js|cjs))"/i);
    if (!match?.[1]) return null;
    const shimDir = path.dirname(shimPath);
    const jsEntry = path.resolve(shimDir, match[1]);
    if (!isRegularFileSafe(jsEntry)) return null;
    const siblingNode = path.join(shimDir, 'node.exe');
    const nodeExe = isRegularFileSafe(siblingNode) ? siblingNode : process.execPath;
    return { nodeExe, jsEntry };
  } catch {
    return null;
  }
}

function resolveNpmCmdShimExeEntry(shimPath: string, bin: string): string | null {
  const shimDir = path.dirname(shimPath);
  try {
    const raw = fs.readFileSync(shimPath, 'utf8');
    const match =
      raw.match(/"%dp0%\\([^"]+\.exe)"\s+%\*/i) ||
      raw.match(/"%~dp0\\?([^"]+\.exe)"\s+%\*/i);
    if (match?.[1]) {
      const candidate = path.resolve(shimDir, match[1]);
      if (path.basename(candidate).toLowerCase() !== 'node.exe' && isRegularFileSafe(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore unreadable shim
  }
  if (bin === 'claude') {
    const claudeExe = path.join(
      shimDir,
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'bin',
      'claude.exe'
    );
    if (isRegularFileSafe(claudeExe)) {
      return claudeExe;
    }
  }
  return null;
}

/**
 * Resolve the cleanest direct executable + prefixArgs for a CLI so Windows never needs
 * to spawn cmd.exe / .cmd shims (which flash transient black console windows and break
 * windowsHide inheritance when Node shims re-spawn native binaries like codex.exe).
 */
export function resolveCliSpawnSpec(bin: string, explicitPath?: string): CliSpawnSpec | null {
  const resolved = explicitPath || findCliExecutableSync(bin);
  if (!resolved) return null;

  if (process.platform !== 'win32') {
    return { command: resolved, prefixArgs: [], shell: false, displayPath: resolved };
  }

  const lower = resolved.toLowerCase();
  if (lower.endsWith('.exe')) {
    return { command: resolved, prefixArgs: [], shell: false, displayPath: resolved };
  }

  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    if (bin === 'codex') {
      const nativeCodex = resolveNativeCodexExe(resolved);
      if (nativeCodex) {
        return { command: nativeCodex, prefixArgs: [], shell: false, displayPath: nativeCodex };
      }
    }
    const shimNode = resolveNpmCmdShimNodeEntry(resolved);
    if (shimNode) {
      return {
        command: shimNode.nodeExe,
        prefixArgs: [shimNode.jsEntry],
        shell: false,
        displayPath: resolved,
      };
    }
    const shimExe = resolveNpmCmdShimExeEntry(resolved, bin);
    if (shimExe) {
      return {
        command: shimExe,
        prefixArgs: [],
        shell: false,
        displayPath: shimExe,
      };
    }
    const quoted = resolved.includes(' ') ? `"${resolved}"` : resolved;
    return { command: quoted, prefixArgs: [], shell: true, displayPath: resolved };
  }

  return { command: resolved, prefixArgs: [], shell: false, displayPath: resolved };
}

function readFastNpmVersion(commandPath: string, npmPkgs: string[]): string {
  const dir = path.dirname(commandPath);
  for (const pkg of npmPkgs) {
    const pkgJsonPath = path.join(dir, 'node_modules', ...pkg.split('/'), 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version?: string };
        if (parsed.version) return parsed.version;
      } catch {
        // ignore
      }
    }
  }
  return '';
}

async function probeBinary(
  bin: string,
  npmPkgs: string[]
): Promise<{ available: boolean; version: string; commandPath: string }> {
  let commandPath = findCliExecutableSync(bin);

  if (!commandPath) {
    const isWin = process.platform === 'win32';
    try {
      const whereCmd = isWin ? 'where.exe' : 'which';
      const { stdout } = await execFileAsync(whereCmd, [bin], { timeout: 5000, windowsHide: true });
      const lines = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      commandPath =
        (isWin
          ? lines.find((l) => l.toLowerCase().endsWith('.exe')) ||
            lines.find((l) => l.toLowerCase().endsWith('.cmd'))
          : lines[0]) ||
        lines[0] ||
        '';
    } catch {
      return { available: false, version: '', commandPath: '' };
    }
  }

  if (!commandPath) {
    return { available: false, version: '', commandPath: '' };
  }

  const spec = resolveCliSpawnSpec(bin, commandPath);
  if (!spec || spec.shell) {
    return { available: false, version: '', commandPath };
  }

  const fastVersion = readFastNpmVersion(commandPath, npmPkgs);
  if (fastVersion) {
    return { available: true, version: fastVersion, commandPath };
  }

  try {
    const { stdout, stderr } = await execFileAsync(spec.command, [...spec.prefixArgs, '--version'], {
      timeout: 15_000,
      windowsHide: shouldHideChildWindow(),
      shell: false,
    });
    const firstLine =
      (stdout || stderr)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || 'installed';
    return { available: true, version: firstLine, commandPath };
  } catch {
    return { available: true, version: 'installed', commandPath };
  }
}

let cachedClis: { at: number; items: CliInfo[] } | null = null;

export async function detectAvailableClis(force = false): Promise<CliInfo[]> {
  if (!force && cachedClis && Date.now() - cachedClis.at < 60_000) {
    return cachedClis.items;
  }
  const items = await Promise.all(
    CLI_DEFS.map(async (def) => {
      const probed = await probeBinary(def.bin, def.npmPkgs);
      return {
        id: def.id,
        name: def.name,
        available: probed.available,
        version: probed.version,
        commandPath: probed.commandPath,
        hint: def.hint,
        capabilities: scanCliGlobalCapabilities(def.id),
      };
    })
  );
  cachedClis = { at: Date.now(), items };
  return items;
}
