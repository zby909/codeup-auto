import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizePathForCompare } from '../config.js';
import { shouldHideChildWindow } from '../runners/detect.js';

const execFileAsync = promisify(execFile);

export type GitExecutionErrorKind = 'timeout' | 'max-buffer' | 'spawn' | 'signal';

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
  executionError?: GitExecutionErrorKind;
  signal?: string;
}

const READONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'diff-index',
  'diff-files',
  'diff-tree',
  'ls-files',
  'describe',
  'rev-parse',
  'rev-list',
  'merge-base',
  'show-ref',
  'for-each-ref',
  'symbolic-ref',
  'log',
  'show',
  'ls-tree',
  'cat-file',
  'check-ignore',
]);

const GIT_OPTS_WITH_VALUE = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

export function detectGitSubcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (arg === '--') return '';
    if (GIT_OPTS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    return arg;
  }
  return '';
}

export function shouldDisableOptionalLocks(args: string[]): boolean {
  const sub = detectGitSubcommand(args);
  return READONLY_GIT_SUBCOMMANDS.has(sub);
}

export function isGitIndexLockError(res: GitCommandResult): boolean {
  if (res.exitCode === 0 || res.executionError) return false;
  const combined = `${res.stderr}\n${res.stdout}`;
  return /Unable to create .*index\.lock['"]?:\s*(?:File exists|文件已存在)|index\.lock['"]?:\s*(?:File exists|文件已存在)/i.test(
    combined
  );
}

export async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 30_000
): Promise<GitCommandResult> {
  // On Windows, unconditionally prepend `-c core.longpaths=true` (Git accepts multiple `-c`
  // flags before subcommands, e.g. `-c core.quotepath=false status`), so deeply nested paths
  // (>260 chars in monorepo node_modules/.pnpm) never fail during remove/status/diff/clean.
  const finalArgs =
    process.platform === 'win32' && args.length > 0
      ? ['-c', 'core.longpaths=true', ...args]
      : args;
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (shouldDisableOptionalLocks(args)) {
    env.GIT_OPTIONAL_LOCKS = '0';
  }
  try {
    const { stdout, stderr } = await execFileAsync('git', finalArgs, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: shouldHideChildWindow(),
      env,
    });
    return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode: 0, timedOut: false };
  } catch (err: unknown) {
    const e = err as {
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      code?: number | string;
      killed?: boolean;
      signal?: string | null;
      message?: string;
    };
    const rawStderr = e.stderr ? e.stderr.toString() : '';
    const isMaxBuffer = e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    const isTimeout = Boolean(e.killed) && !isMaxBuffer;
    const hasNumericExit = typeof e.code === 'number';
    const signalStr = typeof e.signal === 'string' && e.signal ? e.signal : undefined;
    let executionError: GitExecutionErrorKind | undefined;
    if (isMaxBuffer) executionError = 'max-buffer';
    else if (isTimeout) executionError = 'timeout';
    else if (signalStr && !hasNumericExit) executionError = 'signal';
    else if (!hasNumericExit) executionError = 'spawn';
    const stderr = isMaxBuffer
      ? [rawStderr, e.message || 'maxBuffer length exceeded'].filter(Boolean).join('\n')
      : rawStderr || e.message || 'git failed';
    return {
      stdout: e.stdout ? e.stdout.toString() : '',
      stderr,
      // Never collapse execution failures (spawn/timeout/maxBuffer/signal) into business exit code 1
      exitCode: hasNumericExit && !executionError ? (e.code as number) : -1,
      timedOut: isTimeout,
      executionError,
      signal: signalStr,
    };
  }
}

export function redactSecretsInGitText(text: string): string {
  if (!text) return '';
  let out = text.replace(
    /\b((?:https?|ssh|git|ftp):\/\/)([^@\s/]+)@/gi,
    '$1***@'
  );
  out = out.replace(
    /([?&;])(access_?token|private_?token|refresh_?token|id_?token|token|password|passwd|pwd|client_?secret|api_?secret|secret|api_?key|apikey|auth|authorization|sig|signature|session(?:_?id)?|ticket|key)=([^&\s#;'"`]+)/gi,
    '$1$2=***'
  );
  out = out.replace(
    /(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s'"`\r\n]+)/gi,
    '$1***'
  );
  return out;
}

export function formatGitFailureOutput(res: GitCommandResult, maxChars = 1800): string {
  const parts = [res.stderr.trim(), res.stdout.trim()].filter(Boolean);
  const combined = redactSecretsInGitText(parts.join('\n').trim());
  if (!combined) return '';
  if (combined.length <= maxChars) return combined;
  return `…（前文已省略）\n${combined.slice(-maxChars)}`;
}

export function writeJsonFileAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const serialized = JSON.stringify(data, null, 2);
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

export function createHttpError(message: string, status = 400): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

export function isSameOrChildPath(parentPath: string, childPath: string): boolean {
  if (!parentPath || !childPath) return false;
  const np = normalizePathForCompare(parentPath);
  const nc = normalizePathForCompare(childPath);
  const rel = path.relative(np, nc);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isPathOverlapping(a: string, b: string): boolean {
  return isSameOrChildPath(a, b) || isSameOrChildPath(b, a);
}

