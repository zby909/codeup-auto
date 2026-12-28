import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare } from '../config.js';
import {
  ensureVerifiedRunAssetsSubdir,
  prepareVerifiedRunAssetFilePath,
  readVerifiedRunAssetText,
  resolveVerifiedRunAssetFilePath,
} from '../run-assets.js';
import {
  attachProcessExitCloseFallback,
  killChildProcessTree,
  removeFileWithRetry,
  resolveCliSpawnSpec,
  shouldHideChildWindow,
} from './detect.js';
import { readCodexConfigDefaults } from './models.js';
import {
  serializeTomlStringArray,
  validateOptionalCliArg,
  type RunnerExecutionParams,
  type RunningHandle,
} from './types.js';

function collectExternalWritableRoots(worktreePath: string, writableRoots?: string[]): string[] {
  if (!Array.isArray(writableRoots) || writableRoots.length === 0) return [];
  const cwdNorm = worktreePath ? normalizePathForCompare(worktreePath) : '';
  const seen = new Set<string>(cwdNorm ? [cwdNorm] : []);
  const out: string[] = [];
  for (const raw of writableRoots) {
    const dir = (raw || '').trim();
    if (!dir || !fs.existsSync(dir)) continue;
    const norm = normalizePathForCompare(dir);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(dir);
  }
  return out;
}

export function buildCodexExecArgs(opts: {
  mode: RunnerExecutionParams['mode'];
  permissionMode: RunnerExecutionParams['permissionMode'];
  reviewVerify?: boolean;
  worktreePath: string;
  writableRoots?: string[];
  lastMsgFile: string;
  assetsDir?: string;
  resumeSessionId?: string;
  model?: string;
  effort?: string;
  imagePaths?: string[];
}): string[] {
  const safeModel = validateOptionalCliArg('Codex 模型', opts.model);
  const safeEffort = validateOptionalCliArg('Codex 思考强度', opts.effort);
  const args: string[] = ['exec'];
  const isVerify = Boolean(opts.reviewVerify);
  const isReadOnly = !isVerify && (opts.mode !== 'execute' || opts.permissionMode === 'readonly');
  const isFullBypass = !isVerify && !isReadOnly && opts.permissionMode === 'full';
  const sandboxMode = isReadOnly ? 'read-only' : 'workspace-write';
  const externalWritableRoots = isReadOnly
    ? []
    : collectExternalWritableRoots(opts.worktreePath, opts.writableRoots);

  if (opts.resumeSessionId) {
    args.push('resume', '--json', '--skip-git-repo-check', '-o', opts.lastMsgFile);
    if (isFullBypass) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('-c', `sandbox_mode="${sandboxMode}"`);
      if (isReadOnly) {
        args.push('-c', 'sandbox_permissions=["disk-full-read-access"]', '-c', 'mcp_servers={}');
      } else {
        args.push('-c', 'approval_policy="never"');
        if (isVerify) {
          args.push('-c', 'sandbox_workspace_write.network_access=true');
        }
        if (externalWritableRoots.length > 0) {
          // Do NOT implicitly add parent `opts.assetsDir` here; only grant explicit cwd + writableRoots
          // (which already contains any managed `screenshots` subdir for writable/verify turns).
          const allWritable = [opts.worktreePath, ...externalWritableRoots].filter(Boolean);
          args.push(
            '-c',
            `sandbox_workspace_write.writable_roots=${serializeTomlStringArray(allWritable)}`
          );
        }
      }
    }
    if (safeModel) args.push('-m', safeModel);
    if (safeEffort) args.push('-c', `model_reasoning_effort="${safeEffort}"`);
    for (const img of opts.imagePaths || []) {
      args.push('-i', img);
    }
    args.push(opts.resumeSessionId, '-');
    return args;
  }

  args.push('--json', '--skip-git-repo-check', '-C', opts.worktreePath, '-o', opts.lastMsgFile);
  if (isFullBypass) {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (isVerify) {
    // Reviewer verification mode: workspace-write sandbox with localhost/CDP network access and
    // configured MCP servers active; source code protection is enforced by server-side snapshots.
    args.push('--approve-for-me', '-c', 'sandbox_workspace_write.network_access=true');
  } else if (isReadOnly) {
    args.push(
      '-s',
      'read-only',
      '-c',
      'sandbox_permissions=["disk-full-read-access"]',
      '-c',
      'mcp_servers={}'
    );
  } else {
    // --approve-for-me already enables workspace-write sandbox; Codex CLI forbids combining it with -s/--sandbox
    args.push('--approve-for-me');
  }
  // In reviewVerify mode, NEVER add parent `assetsDir` via `--add-dir` (which grants workspace-write
  // access in Codex); only grant explicit externalWritableRoots (managed screenshotsDir), matching resume!
  if (!isVerify && opts.assetsDir && fs.existsSync(opts.assetsDir)) {
    args.push('--add-dir', opts.assetsDir);
  }
  for (const extraDir of externalWritableRoots) {
    args.push('--add-dir', extraDir);
  }
  if (safeModel) args.push('-m', safeModel);
  if (safeEffort) args.push('-c', `model_reasoning_effort="${safeEffort}"`);
  for (const img of opts.imagePaths || []) {
    args.push('-i', img);
  }
  args.push('-');
  return args;
}

export function startCodexRun(params: RunnerExecutionParams): RunningHandle {
  const isWin = process.platform === 'win32';
  const assetsDir = ensureVerifiedRunAssetsSubdir(params.runId);
  const startedAt = Date.now();
  const lastMsgFilename = `codex-last-${params.turnIndex}-${startedAt}.txt`;
  const lastMsgFile = prepareVerifiedRunAssetFilePath(params.runId, lastMsgFilename);
  const cleanupLastMsgFile = (scheduleRetries = true) => {
    removeFileWithRetry(lastMsgFile, {
      scheduleRetries,
      verifyBeforeUnlink: () => resolveVerifiedRunAssetFilePath(params.runId, lastMsgFilename),
    });
  };
  const codexDefaultModel = readCodexConfigDefaults().model;
  const effectiveModel = params.model || codexDefaultModel || 'Codex 默认';

  const isVerify = Boolean(params.reviewVerify);
  const isReadOnly = !isVerify && (params.mode !== 'execute' || params.permissionMode === 'readonly');
  const isFullBypass = !isVerify && !isReadOnly && params.permissionMode === 'full';
  const sandboxLabel = isVerify
    ? 'verify (实测 · workspace-write + network + MCP)'
    : isReadOnly
      ? 'read-only'
      : isFullBypass
        ? 'danger-full-access (bypass)'
        : 'workspace-write (approve-for-me)';

  const args = buildCodexExecArgs({
    mode: params.mode,
    permissionMode: params.permissionMode,
    reviewVerify: isVerify,
    worktreePath: params.worktreePath,
    writableRoots: params.writableRoots,
    lastMsgFile,
    assetsDir,
    resumeSessionId: params.resumeSessionId,
    model: params.model,
    effort: params.effort,
    imagePaths: params.imagePaths,
  });

  params.onTelemetry?.({
    actualModel: effectiveModel,
    actualEffort: params.effort || 'default',
    usage: { verified: Boolean(params.model || codexDefaultModel) },
  });

  const spec = resolveCliSpawnSpec('codex');
  if (!spec || spec.shell) {
    return {
      abort: () => {},
      failedBeforeSpawn: true,
      done: Promise.resolve({
        exitCode: 1,
        summary: '',
        error: !spec
          ? '未找到 Codex CLI (codex) 可执行文件，请先安装并确认 PATH 配置正确'
          : `检测到无法直接安全传递参数的 Windows 批处理封装（${spec.displayPath}），已拒绝通过 cmd.exe 启动 codex`,
      }),
    };
  }
  const spawnCmd = spec.command;
  const spawnArgs = [...spec.prefixArgs, ...args];
  const child = spawn(spawnCmd, spawnArgs, {
    cwd: params.worktreePath,
    shell: false,
    detached: !isWin,
    windowsHide: shouldHideChildWindow(),
    env: { ...process.env, ...params.extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  // Pipe UTF-8 prompt through stdin ONLY after OS spawn succeeds, and confirm onSpawned
  // strictly after stdin finishes flushing without EPIPE/write error.
  let stdinErrored = false;
  let spawnConfirmed = false;
  child.stdin.on('error', () => {
    stdinErrored = true;
  });
  child.stdin.once('finish', () => {
    if (!stdinErrored && !spawnConfirmed) {
      spawnConfirmed = true;
      params.onSpawned?.();
    }
  });
  child.once('spawn', () => {
    child.stdin.write(params.prompt, 'utf8', (writeErr) => {
      if (writeErr || stdinErrored) {
        stdinErrored = true;
        return;
      }
      child.stdin.end();
    });
  });

  let buffer = '';
  let lastSummary = '';
  let stderrText = '';
  let aborted = false;
  let terminalError = '';
  let transientError = '';

  const handleJsonLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(trimmed);
    } catch {
      params.onEvent({ kind: 'system', title: 'codex', content: trimmed });
      return;
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      params.onEvent({ kind: 'system', title: 'codex', content: trimmed });
      return;
    }
    const obj = rawParsed as Record<string, unknown>;

    const type = String(obj.type || '');
    if (type === 'thread.started' && typeof obj.thread_id === 'string') {
      params.onSessionId(obj.thread_id);
      params.onEvent({
        kind: 'system',
        title: 'Codex 会话已启动',
        content: `Thread: ${obj.thread_id} | Model: ${effectiveModel} | Effort: ${params.effort || 'default'} | Sandbox: ${sandboxLabel}`,
      });
      return;
    }

    if (type === 'item.completed' || type === 'item.started') {
      const rawItem = obj.item;
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return;
      const item = rawItem as Record<string, unknown>;
      const itemType = String(item.type || '');

      if (itemType === 'reasoning' && type === 'item.completed') {
        const text = String(item.text || '');
        if (text) {
          params.onEvent({ kind: 'thinking', title: '思考过程', content: text });
        }
        return;
      }

      if (itemType === 'agent_message' && type === 'item.completed') {
        const text = String(item.text || '');
        if (text) {
          lastSummary = text;
          params.onSummary(text);
          params.onEvent({ kind: 'message', title: 'Codex 回复', content: text });
        }
        return;
      }

      const redact = params.redactText || ((s: string) => s);
      if (itemType === 'command_execution') {
        const cmd = redact(String(item.command || ''));
        if (type === 'item.started') {
          params.onEvent({ kind: 'tool_call', title: '执行命令', content: cmd });
        } else {
          const out = redact(String(item.aggregated_output || ''));
          const exitCode = item.exit_code;
          params.onEvent({
            kind: 'command',
            title: `命令结束 (exit ${exitCode ?? '?'})`,
            content: `$ ${cmd}\n${out.slice(0, 4000)}`.trim(),
            meta: { exitCode, command: cmd },
          });
        }
        return;
      }

      if (itemType === 'file_change' && type === 'item.completed') {
        const changes = Array.isArray(item.changes)
          ? (item.changes as Array<{ path?: string; kind?: string }>)
              .map((c) => `${c.kind || 'edit'}: ${c.path || ''}`)
              .join('\n')
          : redact(JSON.stringify(item));
        params.onEvent({ kind: 'tool_result', title: '文件已修改', content: changes });
        return;
      }

      if (type === 'item.completed' && itemType) {
        params.onEvent({
          kind: 'tool_result',
          title: `工具事件: ${itemType}`,
          content: redact(JSON.stringify(item)).slice(0, 1500),
        });
      }
      return;
    }

    if (type === 'turn.completed') {
      // Transient `error` events (e.g. auto-retried network hiccups) are cleared once the turn succeeds.
      transientError = '';
      const usage =
        obj.usage && typeof obj.usage === 'object' && !Array.isArray(obj.usage)
          ? (obj.usage as Record<string, unknown>)
          : undefined;
      if (usage) {
        const dur = (Date.now() - startedAt) / 1000;
        params.onTelemetry?.({
          actualModel: effectiveModel,
          actualEffort: params.effort || 'default',
          usage: {
            input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined,
            cache_read_tokens:
              typeof usage.cached_input_tokens === 'number' ? usage.cached_input_tokens : undefined,
            output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined,
            duration_seconds: dur,
            verified: true,
          },
        });
        params.onEvent({
          kind: 'system',
          title: '本轮完成',
          content: `耗时 ${dur.toFixed(1)}s | Tokens — input: ${usage.input_tokens ?? '-'}, cached: ${usage.cached_input_tokens ?? '-'}, output: ${usage.output_tokens ?? '-'}`,
          meta: { usage },
        });
      }
      return;
    }

    if (type === 'turn.failed') {
      const msg =
        String(obj.message || (obj.error as { message?: string } | undefined)?.message || JSON.stringify(obj));
      terminalError = msg;
      params.onEvent({ kind: 'error', title: 'Codex 错误', content: msg });
    } else if (type === 'error') {
      const msg =
        String(obj.message || (obj.error as { message?: string } | undefined)?.message || JSON.stringify(obj));
      transientError = msg;
      params.onEvent({ kind: 'error', title: 'Codex 错误', content: msg });
    }
  };

  const safeHandleJsonLine = (line: string) => {
    try {
      handleJsonLine(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const redact = params.redactText || ((s: string) => s);
      params.onEvent({
        kind: 'system',
        title: 'Codex 输出解析异常（已忽略单行）',
        content: `${redact(msg)}\n${redact(line).slice(0, 400)}`,
      });
    }
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', (chunk: string) => {
    params.onIo?.();
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) safeHandleJsonLine(line);
  });

  const HARMLESS_CODEX_STDERR_RE =
    /failed to record rollout items:|ExperimentalWarning:|DeprecationWarning:/i;

  let stderrBuf = '';
  const flushStderrLines = (flushRemainder = false) => {
    const parts = stderrBuf.split(/\r?\n/);
    stderrBuf = flushRemainder ? '' : (parts.pop() ?? '');
    const meaningfulLines = parts
      .map((l) => l.trim())
      .filter((l) => l && !HARMLESS_CODEX_STDERR_RE.test(l));
    if (meaningfulLines.length === 0) return;
    const redact = params.redactText || ((s: string) => s);
    const filtered = redact(meaningfulLines.join('\n'));
    if (stderrText.length < 32_000) {
      stderrText += `${filtered}\n`;
    }
    if (/error|failed/i.test(filtered)) {
      params.onEvent({
        kind: 'tool_result',
        title: 'stderr',
        content: filtered.slice(0, 2000),
        meta: { isStderr: true, isToolError: true },
      });
    }
  };

  child.stderr.on('data', (chunk: string) => {
    params.onIo?.();
    stderrBuf += chunk;
    flushStderrLines(false);
  });

  const done = new Promise<{
    exitCode: number;
    summary: string;
    error?: string;
    orphanedPipeAfterExit?: boolean;
  }>((resolve) => {
    let settled = false;
    const exitGuard = attachProcessExitCloseFallback(child, (code, { orphanedPipeAfterExit }) => {
      if (settled) return;
      settled = true;
      if (buffer.trim()) safeHandleJsonLine(buffer);
      if (stderrBuf.trim()) flushStderrLines(true);
      if (orphanedPipeAfterExit && !aborted) {
        params.onEvent({
          kind: 'system',
          title: '子进程已退出（检测到后台衍生进程持有管道）',
          content: 'Codex CLI 主进程已结束，已自动断开残留输出管道以结束本轮等待。',
        });
      }
      const exitCode = code ?? 1;
      if (!aborted && exitCode === 0) {
        try {
          const fromFile = (readVerifiedRunAssetText(params.runId, lastMsgFilename) || '').trim();
          const normFile = fromFile.replace(/\r\n/g, '\n');
          const normLast = lastSummary.trim().replace(/\r\n/g, '\n');
          if (fromFile && normFile !== normLast) {
            lastSummary = fromFile;
            params.onSummary(fromFile);
            params.onEvent({ kind: 'message', title: 'Codex 回复', content: fromFile });
          }
        } catch {
          // ignore
        }
      }
      // Always unlink unconditionally AFTER child exits (live-verifying managed dir on every retry).
      cleanupLastMsgFile(true);
      const orphanFlag = orphanedPipeAfterExit ? { orphanedPipeAfterExit: true } : {};
      if (aborted) {
        resolve({ exitCode: 130, summary: lastSummary, error: '已手动中止执行', ...orphanFlag });
      } else if (stdinErrored) {
        resolve({
          exitCode: exitCode || 1,
          summary: lastSummary,
          error:
            terminalError ||
            transientError ||
            stderrText.trim().slice(0, 1200) ||
            '向 Codex CLI 标准输入投递任务指令失败（子进程提前关闭管道）',
          ...orphanFlag,
        });
      } else if (terminalError || transientError || exitCode !== 0) {
        resolve({
          exitCode: exitCode || 1,
          summary: lastSummary,
          error:
            terminalError ||
            transientError ||
            stderrText.trim().slice(0, 1200) ||
            `Codex 退出码 ${exitCode}`,
          ...orphanFlag,
        });
      } else {
        resolve({ exitCode: 0, summary: lastSummary, ...orphanFlag });
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      exitGuard.cancel();
      cleanupLastMsgFile(true);
      resolve({ exitCode: 1, summary: lastSummary, error: err.message });
    });
  });

  return {
    abort: () => {
      aborted = true;
      killChildProcessTree(child);
      // Best-effort early cleanup without suppressing final cleanup in `close`.
      cleanupLastMsgFile(false);
    },
    done,
  };
}
