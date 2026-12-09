import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PI_SESSIONS_DIR, RUN_ASSETS_DIR } from '../config.js';
import { resolveCliSpawnSpec, shouldHideChildWindow } from './detect.js';
import type { RunnerExecutionParams, RunningHandle } from './types.js';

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
  const assetsDir = path.join(RUN_ASSETS_DIR, params.runId);
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(PI_SESSIONS_DIR, { recursive: true });

  // Write prompt to file so Windows shell never hits escaping or 8KB arg limits
  const promptFile = path.join(assetsDir, `pi-prompt-${params.turnIndex}.md`);
  fs.writeFileSync(promptFile, params.prompt, 'utf8');

  const startedAt = Date.now();
  // Always generate a fresh unique session ID when not explicitly resuming, so independent
  // cross-reviews on the same run never pollute each other with stale history.
  const sessionId =
    params.resumeSessionId || `codeup-${params.runId}-t${params.turnIndex}-${startedAt.toString(36)}`;

  const args: string[] = [
    '--mode',
    'json',
    '--print',
    '--session-dir',
    PI_SESSIONS_DIR,
    '--session-id',
    sessionId,
  ];

  // If model already uses "provider/model" syntax (e.g. "q2-gpt/Flux"), pass --model directly.
  // Never pass --provider without --model, as Pi CLI rejects standalone --provider.
  if (params.model) {
    if (params.provider && !params.model.includes('/')) {
      args.push('--provider', params.provider);
    }
    args.push('--model', params.model);
  }

  if (params.effort) {
    args.push('--thinking', params.effort);
  }

  if (params.mode !== 'execute' || params.permissionMode === 'readonly') {
    args.push('--tools', 'read,grep,find,ls', '--no-mcp');
  }

  args.push('--');
  args.push(`@${promptFile}`);
  for (const img of params.imagePaths) {
    args.push(`@${img}`);
  }
  args.push('请完整阅读附带的任务文件与图片并按要求执行。');

  const spec = resolveCliSpawnSpec('pi');
  if (!spec || spec.shell) {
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
  const spawnArgs = [...spec.prefixArgs, ...args];
  const child = spawn(spawnCmd, spawnArgs, {
    cwd: params.worktreePath,
    shell: false,
    windowsHide: shouldHideChildWindow(),
    env: { ...process.env, ...params.extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.once('spawn', () => {
    // Only persist session_id & confirm spawn AFTER OS process actually spawned without ENOENT/EACCES
    params.onSessionId(sessionId);
    params.onSpawned?.();
  });

  params.onTelemetry?.({
    actualModel: params.model || 'Pi 默认',
    actualEffort: params.effort || 'default',
    usage: { verified: false },
  });

  params.onEvent({
    kind: 'system',
    title: 'Pi CLI 已启动',
    content: `Session: ${sessionId} | Mode: ${params.mode} | Model: ${params.model || '默认'}${params.effort ? ` | Thinking: ${params.effort}` : ''}`,
  });

  let buffer = '';
  let lastSummary = '';
  let stderrText = '';
  let aborted = false;
  let terminalError = '';
  let streamingAcc = '';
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
        params.onStreamDelta?.({ stepKey: `pi-${params.turnIndex}`, text: streamingAcc, done: false });
      }
      return;
    }

    if (type === 'message_end') {
      const rawMsg = obj.message;
      if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) return;
      const msg = rawMsg as Record<string, unknown>;
      if (msg.role !== 'assistant') return;
      streamingAcc = '';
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
        params.onSummary(text);
        params.onEvent({ kind: 'message', title: 'Pi 回复', content: text });
      }
      return;
    }

    if (type === 'tool_execution_start') {
      const toolName = String(obj.toolName || 'tool');
      const argsPreview = obj.args ? JSON.stringify(obj.args).slice(0, 1200) : '';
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
        content: text.slice(0, 3000),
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
        content: `${msg}\n${line.slice(0, 400)}`,
      });
    }
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) safeHandleJsonLine(line);
  });

  const HARMLESS_PI_STDERR_RE =
    /Warning:\s*No project session found with id|creating a new session with that id|ExperimentalWarning:|DeprecationWarning:/i;

  let stderrBuf = '';
  const flushStderrLines = (flushRemainder = false) => {
    const parts = stderrBuf.split(/\r?\n/);
    stderrBuf = flushRemainder ? '' : (parts.pop() ?? '');
    const meaningfulLines = parts
      .map((l) => l.trim())
      .filter((l) => l && !HARMLESS_PI_STDERR_RE.test(l));
    if (meaningfulLines.length === 0) return;
    const filtered = meaningfulLines.join('\n');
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

  child.stderr.on('data', (chunk: string) => {
    stderrBuf += chunk;
    flushStderrLines(false);
  });

  const done = new Promise<{ exitCode: number; summary: string; error?: string }>((resolve) => {
    child.on('close', (code) => {
      if (buffer.trim()) safeHandleJsonLine(buffer);
      if (stderrBuf.trim()) flushStderrLines(true);
      const exitCode = code ?? 1;
      if (aborted) {
        resolve({ exitCode: 130, summary: lastSummary, error: '已手动中止执行' });
      } else if (terminalError || exitCode !== 0) {
        resolve({
          exitCode: exitCode || 1,
          summary: lastSummary,
          error: terminalError || stderrText.trim().slice(0, 1200) || `Pi 退出码 ${exitCode}`,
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
