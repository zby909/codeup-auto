import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare } from '../config.js';
import { ensureVerifiedRunAssetsSubdir } from '../run-assets.js';
import {
  attachProcessExitCloseFallback,
  killChildProcessTree,
  resolveCliSpawnSpec,
  shouldHideChildWindow,
} from './detect.js';
import { readClaudeConfigDefaults } from './models.js';
import type { RunnerExecutionParams, RunningHandle } from './types.js';

const CLAUDE_WORKSPACE_TOOLS =
  'Read,Glob,Grep,Edit,Write,MultiEdit,NotebookEdit,Bash,PowerShell,LS,WebFetch,WebSearch,mcp__*';
const CLAUDE_READONLY_DISALLOWED_TOOLS = 'Edit,Write,MultiEdit,NotebookEdit,Bash,PowerShell';
const CLAUDE_REVIEW_VERIFY_ALLOWED_TOOLS =
  'Read,Glob,Grep,LS,Bash,PowerShell,WebFetch,WebSearch,mcp__*';
const CLAUDE_REVIEW_VERIFY_DISALLOWED_TOOLS = 'Edit,Write,MultiEdit,NotebookEdit';

function summarizeClaudeToolInput(
  toolName: string,
  input: unknown,
  redact: (s: string) => string = (s) => s
): string {
  if (!input || typeof input !== 'object') return '';
  const p = input as Record<string, unknown>;
  const filePath = p.file_path || p.path || p.notebook_path || p.target_file;
  if (typeof filePath === 'string' && filePath.trim()) {
    const clean = redact(filePath.trim());
    return path.basename(clean) || clean.slice(-48);
  }
  const cmd = p.command;
  if (typeof cmd === 'string' && cmd.trim()) {
    const single = redact(cmd.replace(/\s+/g, ' ').trim());
    return single.length > 64 ? `${single.slice(0, 64)}...` : single;
  }
  const query = p.pattern || p.query || p.url;
  if (typeof query === 'string' && query.trim()) {
    return redact(query.trim()).slice(0, 48);
  }
  if (toolName === 'TodoWrite' && Array.isArray(p.todos)) {
    return `${p.todos.length} 项待办`;
  }
  return '';
}

export function buildClaudeExecArgs(opts: {
  mode: RunnerExecutionParams['mode'];
  permissionMode?: RunnerExecutionParams['permissionMode'];
  reviewVerify?: boolean;
  worktreePath?: string;
  writableRoots?: string[];
  readOnlyDirs?: string[];
  assetsDir?: string;
  resumeSessionId?: string;
  model?: string;
  effort?: string;
}): string[] {
  const isVerify = Boolean(opts.reviewVerify);
  const isReadOnly = !isVerify && (opts.mode !== 'execute' || opts.permissionMode === 'readonly');
  const isFullBypass = !isVerify && !isReadOnly && opts.permissionMode === 'full';

  const args: string[] = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
  ];

  if (isVerify) {
    // Reviewer verification mode: allow browser/MCP/read/diagnostic shell tools without interactive
    // prompts (`dontAsk`), while hard-disabling all built-in file editing tools (NEVER full bypass).
    args.push(
      '--permission-mode',
      'dontAsk',
      '--allowedTools',
      CLAUDE_REVIEW_VERIFY_ALLOWED_TOOLS,
      '--disallowedTools',
      CLAUDE_REVIEW_VERIFY_DISALLOWED_TOOLS
    );
  } else if (isReadOnly) {
    args.push(
      '--permission-mode',
      'plan',
      '--strict-mcp-config',
      '--disallowedTools',
      CLAUDE_READONLY_DISALLOWED_TOOLS
    );
  } else if (isFullBypass) {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--permission-mode', 'acceptEdits', '--allowedTools', CLAUDE_WORKSPACE_TOOLS);
  }

  if (opts.resumeSessionId) {
    args.push('--resume', opts.resumeSessionId);
  }

  if (opts.model) {
    args.push('--model', opts.model);
  }

  if (opts.effort) {
    args.push('--effort', opts.effort);
  }

  const seenDirs = new Set<string>(
    opts.worktreePath ? [normalizePathForCompare(opts.worktreePath)] : []
  );
  // In reviewVerify mode, NEVER implicitly grant parent `assetsDir`; grant ONLY explicit
  // writableRoots (managed screenshotsDir) and explicit readOnlyDirs (images/attachments subdirs).
  if (!isVerify && opts.assetsDir && fs.existsSync(opts.assetsDir)) {
    args.push('--add-dir', opts.assetsDir);
    seenDirs.add(normalizePathForCompare(opts.assetsDir));
  }
  if (isVerify && Array.isArray(opts.readOnlyDirs)) {
    for (const rawDir of opts.readOnlyDirs) {
      const dir = (rawDir || '').trim();
      if (!dir || !fs.existsSync(dir)) continue;
      const norm = normalizePathForCompare(dir);
      if (!norm || seenDirs.has(norm)) continue;
      seenDirs.add(norm);
      args.push('--add-dir', dir);
    }
  }
  // Only grant `--add-dir` to external writable roots when NOT in readonly/plan mode
  if (!isReadOnly && Array.isArray(opts.writableRoots)) {
    for (const rawDir of opts.writableRoots) {
      const dir = (rawDir || '').trim();
      if (!dir || !fs.existsSync(dir)) continue;
      const norm = normalizePathForCompare(dir);
      if (!norm || seenDirs.has(norm)) continue;
      seenDirs.add(norm);
      args.push('--add-dir', dir);
    }
  }

  return args;
}

export function extractClaudeResultError(
  ev: Record<string, unknown>,
  redact: (s: string) => string = (s) => s
): string {
  const isErr =
    ev.is_error === true ||
    (typeof ev.subtype === 'string' && ev.subtype.toLowerCase().startsWith('error'));
  if (!isErr) return '';
  if (Array.isArray(ev.errors) && ev.errors.length > 0) {
    const msgs = ev.errors
      .map((x) => (typeof x === 'string' ? x.trim() : ''))
      .filter(Boolean);
    if (msgs.length > 0) return redact(msgs.join('\n')).slice(0, 1200);
  }
  if (typeof ev.result === 'string' && ev.result.trim()) {
    return redact(ev.result.trim()).slice(0, 1200);
  }
  if (typeof ev.error === 'string' && ev.error.trim()) {
    return redact(ev.error.trim()).slice(0, 1200);
  }
  return `Claude Code 执行失败（${String(ev.subtype || 'error')}）`;
}

export function startClaudeRun(params: RunnerExecutionParams): RunningHandle {
  const isWin = process.platform === 'win32';
  const assetsDir = ensureVerifiedRunAssetsSubdir(params.runId);

  const claudeDefaults = readClaudeConfigDefaults();
  const isVerify = Boolean(params.reviewVerify);
  const isReadOnly = !isVerify && (params.mode !== 'execute' || params.permissionMode === 'readonly');
  const isFullBypass = !isVerify && !isReadOnly && params.permissionMode === 'full';
  const permLabel = isVerify
    ? 'verify (实测禁改源码 · 允许浏览器/MCP/命令)'
    : isReadOnly
      ? 'plan (只读禁写)'
      : isFullBypass
        ? 'dangerously-skip-permissions (完全放行)'
        : 'acceptEdits + workspace tools (工作区自动)';

  const verifyReadOnlyDirs: string[] = [];
  if (isVerify) {
    const imgDir = path.join(assetsDir, 'images');
    const attDir = path.join(assetsDir, 'attachments');
    if (params.imagePaths.length > 0 && fs.existsSync(imgDir)) verifyReadOnlyDirs.push(imgDir);
    if ((params.attachmentPaths || []).length > 0 && fs.existsSync(attDir)) {
      verifyReadOnlyDirs.push(attDir);
    }
  }

  const effectiveModel = params.model || claudeDefaults.model || 'Claude 默认';
  const args = buildClaudeExecArgs({
    mode: params.mode,
    permissionMode: params.permissionMode,
    reviewVerify: isVerify,
    worktreePath: params.worktreePath,
    writableRoots: params.writableRoots,
    readOnlyDirs: verifyReadOnlyDirs,
    assetsDir,
    resumeSessionId: params.resumeSessionId,
    model: params.model,
    effort: params.effort,
  });

  params.onTelemetry?.({
    actualModel: effectiveModel,
    actualEffort: params.effort || 'default',
    usage: { verified: Boolean(params.model || claudeDefaults.model) },
  });

  const spec = resolveCliSpawnSpec('claude');
  if (!spec || spec.shell) {
    return {
      abort: () => {},
      failedBeforeSpawn: true,
      done: Promise.resolve({
        exitCode: 1,
        summary: '',
        error: !spec
          ? '未找到 Claude Code CLI (claude) 可执行文件，请先安装并确认 PATH 配置正确'
          : `检测到无法直接安全传递参数的 Windows 批处理封装（${spec.displayPath}），已拒绝通过 cmd.exe 启动 claude`,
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

  params.onEvent({
    kind: 'system',
    title: 'Claude Code CLI 已启动',
    content: `Mode: ${permLabel} | Model: ${effectiveModel}${params.effort ? ` | Effort: ${params.effort}` : ''}`,
  });

  const imageLines =
    params.imagePaths.length > 0
      ? `\n\n附带需求截图本地路径（请使用 Read 工具查看这些图片）：\n${params.imagePaths.map((p) => `- ${p}`).join('\n')}`
      : '';
  const fullPrompt = params.prompt + imageLines;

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
    child.stdin.write(fullPrompt, 'utf8', (writeErr) => {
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
  let sessionReported = false;
  let streamingAcc = '';
  const seenToolIds = new Set<string>();
  const toolNameById = new Map<string, string>();
  const seenToolResultIds = new Set<string>();
  const seenAssistantBlockKeys = new Set<string>();
  let lastAnonymousThinking = '';
  let lastAnonymousText = '';
  const streamKey = `claude-t${params.turnIndex}`;

  const reportSession = (sid: unknown) => {
    if (sessionReported || typeof sid !== 'string' || !sid.trim()) return;
    sessionReported = true;
    params.onSessionId(sid.trim());
  };

  const handleJsonLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      return;
    }
    const ev = rawParsed as Record<string, unknown>;

    reportSession(ev.session_id);
    const type = String(ev.type || '');

    if (type === 'system' && ev.subtype === 'init') {
      const model = typeof ev.model === 'string' && ev.model.trim() ? ev.model.trim() : effectiveModel;
      const perm = typeof ev.permissionMode === 'string' ? ev.permissionMode : permLabel;
      params.onTelemetry?.({
        actualModel: model,
        actualEffort: params.effort || 'default',
        usage: { verified: true },
      });
      params.onEvent({
        kind: 'system',
        title: 'Claude Code 会话已就绪',
        content: `Session: ${String(ev.session_id || 'new')} | Model: ${model} (CLI已确认) | Permission: ${perm}`,
      });
      return;
    }

    if (type === 'stream_event') {
      const inner = ev.event as Record<string, unknown> | undefined;
      if (!inner) return;
      const innerType = String(inner.type || '');
      if (innerType === 'content_block_delta') {
        const delta = inner.delta as Record<string, unknown> | undefined;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          streamingAcc += delta.text;
          params.onStreamDelta?.({ stepKey: streamKey, text: streamingAcc });
        } else if (
          delta?.type === 'thinking_delta' &&
          typeof delta.thinking === 'string' &&
          delta.thinking
        ) {
          params.onProgress?.('思考中...');
        }
      }
      return;
    }

    if (type === 'assistant') {
      const msg = (ev.message || {}) as Record<string, unknown>;
      if (typeof msg.model === 'string' && msg.model.trim()) {
        params.onTelemetry?.({
          actualModel: msg.model.trim(),
          actualEffort: params.effort || 'default',
          usage: { verified: true },
        });
      }
      const msgId = typeof msg.id === 'string' ? msg.id.trim() : '';
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const textParts: string[] = [];
      const thinkingParts: string[] = [];

      for (const rawBlock of blocks) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const b = rawBlock as Record<string, unknown>;
        const bType = String(b.type || '');
        if (bType === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
          const trimmedThinking = b.thinking.trim();
          if (msgId) {
            const key = `${msgId}:thinking:${trimmedThinking}`;
            if (seenAssistantBlockKeys.has(key)) continue;
            seenAssistantBlockKeys.add(key);
          }
          thinkingParts.push(trimmedThinking);
        } else if (bType === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const trimmedText = b.text.trim();
          if (msgId) {
            const key = `${msgId}:text:${trimmedText}`;
            if (seenAssistantBlockKeys.has(key)) continue;
            seenAssistantBlockKeys.add(key);
          }
          textParts.push(trimmedText);
        } else if (bType === 'tool_use') {
          const toolId = typeof b.id === 'string' ? b.id : '';
          if (toolId && seenToolIds.has(toolId)) continue;
          if (toolId) seenToolIds.add(toolId);
          const toolName = String(b.name || 'Tool');
          if (toolId) toolNameById.set(toolId, toolName);
          const redact = params.redactText || ((s: string) => s);
          const target = summarizeClaudeToolInput(toolName, b.input, redact);
          const isCmd = toolName === 'Bash' || toolName === 'PowerShell';
          params.onEvent({
            kind: isCmd ? 'command' : 'tool_call',
            title: isCmd
              ? `执行命令${target ? `: ${target}` : ''}`
              : `调用工具: ${toolName}${target ? ` (${target})` : ''}`,
            content: target || toolName,
          });
        }
      }

      if (thinkingParts.length > 0) {
        const joinedThinking = thinkingParts.join('\n\n');
        if (msgId || joinedThinking !== lastAnonymousThinking) {
          if (!msgId) lastAnonymousThinking = joinedThinking;
          const redact = params.redactText || ((s: string) => s);
          params.onEvent({
            kind: 'thinking',
            title: 'Claude Code 思考过程',
            content: redact(joinedThinking).slice(0, 4000),
          });
        }
      }
      if (textParts.length > 0) {
        const text = textParts.join('\n\n');
        if (msgId || text !== lastAnonymousText) {
          if (!msgId) lastAnonymousText = text;
          lastSummary = text;
          streamingAcc = '';
          params.onStreamDelta?.({ stepKey: streamKey, text: '', done: true });
          params.onSummary(text);
          params.onEvent({
            kind: 'message',
            title: 'Claude Code 回复',
            content: text,
          });
        }
      }
      return;
    }

    if (type === 'user') {
      const msg = (ev.message || {}) as Record<string, unknown>;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const redact = params.redactText || ((s: string) => s);
      for (const rawBlock of blocks) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const b = rawBlock as Record<string, unknown>;
        if (String(b.type || '') !== 'tool_result') continue;
        const toolUseId = typeof b.tool_use_id === 'string' ? b.tool_use_id.trim() : '';
        if (toolUseId && seenToolResultIds.has(toolUseId)) continue;
        if (toolUseId) seenToolResultIds.add(toolUseId);
        const toolName = (toolUseId && toolNameById.get(toolUseId)) || 'Tool';
        const isError = Boolean(b.is_error);
        let rawContent = '';
        if (typeof b.content === 'string') {
          rawContent = b.content;
        } else if (Array.isArray(b.content)) {
          rawContent = b.content
            .map((part) => {
              if (typeof part === 'string') return part;
              if (part && typeof part === 'object') {
                const rec = part as Record<string, unknown>;
                if (typeof rec.text === 'string') return rec.text;
              }
              return '';
            })
            .filter(Boolean)
            .join('\n');
        } else if (b.content && typeof b.content === 'object') {
          rawContent = JSON.stringify(b.content);
        }
        const safeText = redact(rawContent).slice(0, 3000);
        params.onEvent({
          kind: 'tool_result',
          title: `${toolName} ${isError ? '失败' : '完成'}`,
          content: safeText,
          meta: {
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            isToolError: isError,
          },
        });
      }
      return;
    }

    if (type === 'result') {
      const usage = (ev.usage || {}) as Record<string, unknown>;
      const inputTokens = Number(usage.input_tokens || 0);
      const outputTokens = Number(usage.output_tokens || 0);
      const cacheReadTokens = Number(usage.cache_read_input_tokens || 0);
      const cacheCreateTokens = Number(usage.cache_creation_input_tokens || 0);
      const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens;
      const durationMs = Number(ev.duration_ms || 0);
      if (totalTokens > 0 || durationMs > 0) {
        params.onTelemetry?.({
          usage: {
            input_tokens: inputTokens + cacheCreateTokens,
            output_tokens: outputTokens,
            cache_read_tokens: cacheReadTokens,
            total_tokens: totalTokens || undefined,
            duration_seconds: durationMs > 0 ? durationMs / 1000 : undefined,
            verified: true,
          },
        });
      }

      const errMsg = extractClaudeResultError(ev, params.redactText);
      if (errMsg) {
        terminalError = errMsg;
        params.onEvent({
          kind: 'error',
          title: 'Claude Code 执行异常',
          content: errMsg,
        });
      } else if (typeof ev.result === 'string' && ev.result.trim() && !lastSummary) {
        lastSummary = ev.result.trim();
        streamingAcc = '';
        params.onStreamDelta?.({ stepKey: streamKey, text: '', done: true });
        params.onSummary(lastSummary);
        params.onEvent({
          kind: 'message',
          title: 'Claude Code 回复',
          content: lastSummary,
        });
      }
    }
  };

  const safeHandleJsonLine = (line: string) => {
    try {
      handleJsonLine(line);
    } catch (err) {
      console.warn('[claude] ignored malformed event line:', err instanceof Error ? err.message : String(err));
    }
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', (chunk: string) => {
    params.onIo?.();
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      safeHandleJsonLine(line);
    }
  });

  const emitCleanStderr = (safeChunk: string) => {
    if (!safeChunk) return;
    if (stderrText.length < 32_768) {
      stderrText += safeChunk.slice(0, 32_768 - stderrText.length);
    }
    const clean = safeChunk.trim();
    if (clean && !/ExperimentalWarning|DeprecationWarning/i.test(clean)) {
      params.onEvent({
        kind: 'system',
        title: 'Claude Code 输出',
        content: clean.slice(0, 1000),
      });
    }
  };
  const stderrFilter = params.createStreamFilter
    ? params.createStreamFilter(emitCleanStderr)
    : {
        push: emitCleanStderr,
        flush: () => {},
      };

  child.stderr.on('data', (text: string) => {
    params.onIo?.();
    stderrFilter.push(text);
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
      stderrFilter.flush();
      if (streamingAcc) {
        params.onStreamDelta?.({ stepKey: streamKey, text: '', done: true });
      }
      if (orphanedPipeAfterExit && !aborted) {
        params.onEvent({
          kind: 'system',
          title: '子进程已退出（检测到后台衍生进程持有管道）',
          content: 'Claude Code CLI 主进程已结束，已自动断开残留输出管道以结束本轮等待。',
        });
      }
      const exitCode = code ?? 1;
      const orphanFlag = orphanedPipeAfterExit ? { orphanedPipeAfterExit: true } : {};
      if (aborted) {
        resolve({ exitCode: 130, summary: lastSummary, error: '已手动中止执行', ...orphanFlag });
      } else if (stdinErrored && !spawnConfirmed) {
        resolve({
          exitCode: exitCode || 1,
          summary: lastSummary,
          error:
            terminalError ||
            stderrText.trim().slice(0, 1200) ||
            '向 Claude Code CLI 标准输入投递任务指令失败（子进程提前关闭管道）',
          ...orphanFlag,
        });
      } else if (terminalError || exitCode !== 0) {
        resolve({
          exitCode: exitCode || 1,
          summary: lastSummary,
          error:
            terminalError ||
            stderrText.trim().slice(0, 1200) ||
            `Claude Code 退出码 ${exitCode}`,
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
      resolve({
        exitCode: 1,
        summary: lastSummary,
        error: `无法启动 Claude Code CLI (claude)：${err.message}`,
      });
    });
  });

  return {
    abort: () => {
      aborted = true;
      killChildProcessTree(child);
    },
    done,
  };
}
