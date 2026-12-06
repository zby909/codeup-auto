import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RUN_ASSETS_DIR } from '../config.js';
import { resolveCliSpawnSpec } from './detect.js';
import { readCodexConfigDefaults } from './models.js';
import type { RunnerExecutionParams, RunningHandle } from './types.js';

export function startCodexRun(params: RunnerExecutionParams): RunningHandle {
  const isWin = process.platform === 'win32';
  const assetsDir = path.join(RUN_ASSETS_DIR, params.runId);
  fs.mkdirSync(assetsDir, { recursive: true });
  const startedAt = Date.now();
  const lastMsgFile = path.join(assetsDir, `codex-last-${params.turnIndex}-${startedAt}.txt`);
  const codexDefaultModel = readCodexConfigDefaults().model;
  const effectiveModel = params.model || codexDefaultModel || 'Codex 默认';

  const args: string[] = ['exec'];
  const isReadOnly = params.mode !== 'execute' || params.permissionMode === 'readonly';
  const isFullBypass = !isReadOnly && params.permissionMode === 'full';
  const sandboxMode = isReadOnly ? 'read-only' : 'workspace-write';

  if (params.resumeSessionId) {
    args.push('resume', '--json', '-o', lastMsgFile);
    if (isFullBypass) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('-c', `sandbox_mode="${sandboxMode}"`);
      if (isReadOnly) {
        args.push('-c', 'sandbox_permissions=["disk-full-read-access"]', '-c', 'mcp_servers={}');
      } else {
        args.push('-c', 'approval_policy="never"');
      }
    }
    if (params.model) args.push('-m', params.model);
    if (params.effort) args.push('-c', `model_reasoning_effort="${params.effort}"`);
    for (const img of params.imagePaths) {
      args.push('-i', img);
    }
    args.push(params.resumeSessionId, '-');
  } else {
    args.push('--json', '-C', params.worktreePath, '-o', lastMsgFile);
    if (isFullBypass) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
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
      args.push('-s', 'workspace-write', '--approve-for-me');
    }
    if (fs.existsSync(assetsDir)) {
      args.push('--add-dir', assetsDir);
    }
    if (params.model) args.push('-m', params.model);
    if (params.effort) args.push('-c', `model_reasoning_effort="${params.effort}"`);
    for (const img of params.imagePaths) {
      args.push('-i', img);
    }
    args.push('-');
  }

  params.onTelemetry?.({
    actualModel: effectiveModel,
    actualEffort: params.effort || 'default',
    usage: { verified: Boolean(params.model || codexDefaultModel) },
  });

  const spec = resolveCliSpawnSpec('codex');
  const spawnCmd = spec ? spec.command : isWin ? 'codex.cmd' : 'codex';
  const spawnArgs = spec ? [...spec.prefixArgs, ...args] : args;
  const child = spawn(spawnCmd, spawnArgs, {
    cwd: params.worktreePath,
    shell: spec ? spec.shell : isWin,
    windowsHide: true,
    env: { ...process.env, ...params.extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  // Pipe UTF-8 prompt through stdin so Windows cmd.exe never mangles quotes/newlines
  child.stdin.on('error', () => {
    // ignore EPIPE if child exited early
  });
  child.stdin.write(params.prompt, 'utf8');
  child.stdin.end();

  let buffer = '';
  let lastSummary = '';
  let stderrText = '';
  let aborted = false;
  let terminalError = '';

  const handleJsonLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      params.onEvent({ kind: 'system', title: 'codex', content: trimmed });
      return;
    }

    const type = String(obj.type || '');
    if (type === 'thread.started' && typeof obj.thread_id === 'string') {
      params.onSessionId(obj.thread_id);
      params.onEvent({
        kind: 'system',
        title: 'Codex 会话已启动',
        content: `Thread: ${obj.thread_id} | Model: ${effectiveModel} | Effort: ${params.effort || 'default'} | Sandbox: ${sandboxMode}`,
      });
      return;
    }

    if (type === 'item.completed' || type === 'item.started') {
      const item = obj.item as Record<string, unknown> | undefined;
      if (!item) return;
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

      if (itemType === 'command_execution') {
        const cmd = String(item.command || '');
        if (type === 'item.started') {
          params.onEvent({ kind: 'tool_call', title: '执行命令', content: cmd });
        } else {
          const out = String(item.aggregated_output || '');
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
          : JSON.stringify(item);
        params.onEvent({ kind: 'tool_result', title: '文件已修改', content: changes });
        return;
      }

      if (type === 'item.completed' && itemType) {
        params.onEvent({
          kind: 'tool_result',
          title: `工具事件: ${itemType}`,
          content: JSON.stringify(item).slice(0, 1500),
        });
      }
      return;
    }

    if (type === 'turn.completed') {
      const usage = obj.usage as Record<string, unknown> | undefined;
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

    if (type === 'error' || type === 'turn.failed') {
      const msg =
        String(obj.message || (obj.error as { message?: string } | undefined)?.message || JSON.stringify(obj));
      terminalError = msg;
      params.onEvent({ kind: 'error', title: 'Codex 错误', content: msg });
    }
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) handleJsonLine(line);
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
    const filtered = meaningfulLines.join('\n');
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
    stderrBuf += chunk;
    flushStderrLines(false);
  });

  const done = new Promise<{ exitCode: number; summary: string; error?: string }>((resolve) => {
    child.on('close', (code) => {
      if (buffer.trim()) handleJsonLine(buffer);
      if (stderrBuf.trim()) flushStderrLines(true);
      const exitCode = code ?? 1;
      if (!aborted && exitCode === 0 && fs.existsSync(lastMsgFile)) {
        try {
          const fromFile = fs.readFileSync(lastMsgFile, 'utf8').trim();
          if (fromFile && fromFile !== lastSummary) {
            lastSummary = fromFile;
            params.onSummary(fromFile);
            params.onEvent({ kind: 'message', title: 'Codex 回复', content: fromFile });
          }
        } catch {
          // ignore
        }
      }
      if (aborted) {
        resolve({ exitCode: 130, summary: lastSummary, error: '已手动中止执行' });
      } else if (terminalError || exitCode !== 0) {
        resolve({
          exitCode: exitCode || 1,
          summary: lastSummary,
          error: terminalError || stderrText.trim().slice(0, 1200) || `Codex 退出码 ${exitCode}`,
        });
      } else {
        resolve({ exitCode: 0, summary: lastSummary });
      }
    });

    child.on('error', (err) => {
      resolve({ exitCode: 1, summary: lastSummary, error: err.message });
    });
  });

  return {
    abort: () => {
      aborted = true;
      try {
        if (isWin && child.pid) {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.on('error', () => {
            // ignore
          });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // ignore
      }
    },
    done,
  };
}
