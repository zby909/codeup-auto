import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PI_SESSIONS_DIR } from '../config.js';
import {
  ensureVerifiedManagedDir,
  ensureVerifiedRunAssetsSubdir,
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

/**
 * Mirrors Pi CLI's SettingsManager `resolveDefaultTools()` so resuming a previously
 * read-only session re-enables the user's actual configured default tools (e.g.
 * `read, bash, edit, write` or custom `powershell` overrides in `~/.pi/agent/settings.json`).
 */
export function resolvePiDefaultTools(piAgentDir?: string): string[] {
  const agentDir =
    piAgentDir ||
    (process.env.PI_CODING_AGENT_DIR || '').trim() ||
    path.join(os.homedir(), '.pi', 'agent');
  const settingsPath = path.join(agentDir, 'settings.json');
  if (!fs.existsSync(settingsPath)) return [...PI_DEFAULT_TOOL_NAMES];
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as { defaultTools?: unknown };
    if (!Array.isArray(parsed?.defaultTools)) return [...PI_DEFAULT_TOOL_NAMES];
    const entries = parsed.defaultTools
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim())
      .filter(Boolean);
    const isMod = (s: string) => s.startsWith('+') || s.startsWith('-');
    const plain = entries.filter((s) => !isMod(s));
    const tools = plain.length > 0 || entries.length === 0 ? [...plain] : [...PI_DEFAULT_TOOL_NAMES];
    for (const entry of entries) {
      if (!isMod(entry)) continue;
      const name = entry.slice(1).trim();
      if (!name) continue;
      const idx = tools.indexOf(name);
      if (entry.startsWith('+') && idx === -1) tools.push(name);
      else if (entry.startsWith('-') && idx !== -1) tools.splice(idx, 1);
    }
    return Array.from(new Set(tools.filter(isExactToolName)));
  } catch {
    return [...PI_DEFAULT_TOOL_NAMES];
  }
}

function findPiSessionTranscriptFile(sessionId: string, sessionsDir: string): string | null {
  if (!sessionId || !sessionsDir || !fs.existsSync(sessionsDir)) return null;
  try {
    const suffix = `_${sessionId}.jsonl`;
    const exact = `${sessionId}.jsonl`;
    let bestPath: string | null = null;
    let bestMtime = -1;
    for (const file of fs.readdirSync(sessionsDir)) {
      if (file !== exact && !file.endsWith(suffix)) continue;
      const full = path.join(sessionsDir, file);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs >= bestMtime) {
          bestMtime = st.mtimeMs;
          bestPath = full;
        }
      } catch {
        // ignore unreadable entry
      }
    }
    return bestPath;
  } catch {
    return null;
  }
}

export function hasPiSessionTranscriptFile(
  sessionId: string,
  sessionsDir = PI_SESSIONS_DIR
): boolean {
  return Boolean(findPiSessionTranscriptFile(sessionId, sessionsDir));
}

/**
 * Replays recorded `toolsAdded`/`toolsRemoved` entries on the active branch of a Pi CLI
 * session transcript. Pi CLI restores its last recorded tool loadout when resuming a
 * session without `--tools`, which leaves built-in coding tools (`bash`/`edit`/`write`)
 * locked out if an earlier turn ran in `plan` or `readonly` mode.
 */
export function inspectPiSessionTranscriptTools(
  sessionId: string,
  sessionsDir = PI_SESSIONS_DIR
): { hasRecordedLoadout: boolean; activeTools: string[]; removedTools: string[] } {
  const empty = { hasRecordedLoadout: false, activeTools: [], removedTools: [] };
  const filePath = findPiSessionTranscriptFile(sessionId, sessionsDir);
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
      if (added) {
        for (const item of added) {
          const name = extractToolName(item);
          if (!name) continue;
          activeSet.add(name);
          removedSet.delete(name);
        }
      }
      if (removed) {
        for (const item of removed) {
          const name = extractToolName(item);
          if (!name) continue;
          activeSet.delete(name);
          removedSet.add(name);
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
 * Computes `+tool` CLI modifiers needed when resuming a Pi session in writable `execute`
 * mode after an earlier `plan`/`readonly` turn restricted its persisted tool loadout.
 * Returns `[]` for fresh sessions, older Pi versions without recorded loadouts, or sessions
 * that already have full default tools active.
 */
export function computePiResumeToolModifiers(opts: {
  resumeSessionId?: string;
  isReadOnly: boolean;
  excludedTools?: string[];
  sessionsDir?: string;
  piAgentDir?: string;
}): string[] {
  if (opts.isReadOnly || !opts.resumeSessionId) return [];
  const state = inspectPiSessionTranscriptTools(
    opts.resumeSessionId,
    opts.sessionsDir ?? PI_SESSIONS_DIR
  );
  if (!state.hasRecordedLoadout) return [];

  const activeSet = new Set(state.activeTools);
  const excludedSet = new Set(
    (opts.excludedTools || []).map((t) => t.trim().toLowerCase()).filter(Boolean)
  );
  const defaultTools = resolvePiDefaultTools(opts.piAgentDir);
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
}): { args: string[]; unlockedTools: string[] } {
  const sessionDir = opts.sessionDir ?? PI_SESSIONS_DIR;
  const args: string[] = [
    '--mode',
    'json',
    '--print',
    '--session-dir',
    sessionDir,
    '--session-id',
    opts.sessionId,
  ];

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
      sessionsDir: sessionDir,
      piAgentDir: opts.piAgentDir,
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
      sessionsDir: sessionDir,
      piAgentDir: opts.piAgentDir,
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

  return { args, unlockedTools };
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
  const assetsDir = ensureVerifiedRunAssetsSubdir(params.runId);
  ensureVerifiedManagedDir(PI_SESSIONS_DIR, 'Pi 会话目录');

  // Write prompt safely via atomic temp + symlink guard so Windows shell never hits escaping or 8KB arg limits
  const promptFilename = `pi-prompt-${params.turnIndex}.md`;
  const promptFile = writeVerifiedRunAssetFile(assetsDir, promptFilename, params.prompt, {
    mode: 'replace',
  });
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
  let child: ReturnType<typeof spawn>;
  try {
    const built = buildPiExecArgs({
      sessionId,
      sessionDir: PI_SESSIONS_DIR,
      mode: params.mode,
      permissionMode: params.permissionMode,
      reviewVerify: Boolean(params.reviewVerify),
      model: params.model,
      provider: params.provider,
      effort: params.effort,
      resumeSessionId: params.resumeSessionId,
      promptFile,
      imagePaths: params.imagePaths,
    });
    unlockedTools = built.unlockedTools;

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
      env: { ...process.env, ...params.extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    cleanupPromptFile();
    throw err;
  }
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
    content: `Session: ${sessionId} | Mode: ${params.reviewVerify ? 'verify (实测禁改源码 · 允许浏览器/MCP/命令)' : params.mode} | Model: ${params.model || '默认'}${params.effort ? ` | Thinking: ${params.effort}` : ''}${unlockedTools.length > 0 ? ` | 已恢复执行工具: ${unlockedTools.slice(0, 6).join(', ')}${unlockedTools.length > 6 ? ` 等 ${unlockedTools.length} 项` : ''}` : ''}`,
  });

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
