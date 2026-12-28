import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCompare } from '../config.js';
import { ensureVerifiedRunAssetsSubdir, writeVerifiedRunAssetFile } from '../run-assets.js';
import {
  attachProcessExitCloseFallback,
  killChildProcessTree,
  resolveCliSpawnSpec,
  shouldHideChildWindow,
} from './detect.js';
import {
  inferEffortFromModelId,
  readAgyConfigDefaultModel,
  resolveAgyConcreteModel,
} from './models.js';
import type { RunnerExecutionParams, RunningHandle } from './types.js';

function summarizeToolTarget(
  parameters: unknown,
  redact: (s: string) => string = (s) => s
): string {
  if (!parameters || typeof parameters !== 'object') return '';
  const p = parameters as Record<string, unknown>;
  const filePath = p.Path || p.TargetFile || p.AbsolutePath || p.DirectoryPath || p.SearchPath;
  if (typeof filePath === 'string' && filePath.trim()) {
    const clean = redact(filePath.trim());
    const base = path.basename(clean);
    return base || clean.slice(-48);
  }
  const cmd = p.CommandLine || p.command;
  if (typeof cmd === 'string' && cmd.trim()) {
    const single = redact(cmd.replace(/\s+/g, ' ').trim());
    return single.length > 64 ? `${single.slice(0, 64)}...` : single;
  }
  const query = p.Query || p.Pattern;
  if (typeof query === 'string' && query.trim()) {
    return redact(query.trim()).slice(0, 48);
  }
  return '';
}

// Pure Go RE2 compatible deny regex:
// 1. Mutating commands in command position:
//    - Blocks `git restore`, `git stash` mutating forms (`push`/`save`/`pop`/`apply`/`drop`/`clear`/`branch`/`create`/`store`/bare/flags) while allowing `git stash list`/`show`
//    - Blocks ANY `git clean` lacking `-n`/`--dry-run` (even `git clean -d` under `clean.requireForce=false`), while allowing dry-run `git clean -n`, `-nd`, `-nf`, `-fn`, `--dry-run`
// 2. Unquoted shell file redirection (`>` / `>>` / `1>` / `2>` not targeting `&fd` like `2>&1`)
export const AGY_READONLY_MUTATING_CMD_REGEX =
  '(?i)(?:(?:^|.*[;&|]\\s*)(?:git(?:\\s+(?:-[Cc]\\s+\\S+|--(?:git-dir|work-tree|namespace|super-prefix)(?:=\\S+|\\s+\\S+)|--(?:no-pager|paginate|bare|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks)|-[pP]))*\\s+(?:(?:push|commit|reset|checkout|switch|restore|merge|rebase|cherry-pick|revert|add|rm|mv)\\b|clean(?:\\s+(?:-[a-mo-z0-9]+|--(?:force|interactive|quiet|exclude(?:=\\S+)?)|[^\\s-][^\\s;&|]*))*(?:\\s+--(?:\\s+[^\\r\\n;&|]*)?)?(?:\\s*(?:$|[;&|]))|stash(?:\\s*(?:$|[;&|])|\\s+(?:(?:push|save|pop|apply|drop|clear|branch|create|store)\\b|-)))|(?:rm|rmdir|del|erase|rd|mv|move|ren|rename|cp|copy|xcopy|robocopy|remove-item|set-content|add-content|out-file|new-item|move-item|copy-item|rename-item|clear-content|tee-object|touch|mkdir|md|(?:npm|pnpm|yarn|bun)\\s+(?:install|i|add|remove|rm|uninstall|update|up|publish))\\b).*|^(?:[^"\']|"[^"]*"|\'[^\']*\')*[12]?>>?\\s*[^&\\s].*)';

export function buildAgyPlanSettings(): {
  permissions: { allow: string[]; deny: string[] };
} {
  // agy CLI has no standalone list_dir/grep tools and relies on run_command for folder listing & code search.
  // Allow read_file(*), command(*), and read_url(*) while strictly denying write_file(*), mcp(*),
  // execute_url(*), and mutating shell commands. Explicitly denying mcp(*) and execute_url(*)
  // prevents headless plan/review runs from aborting with `no output produced — a tool required
  // the "..." permission` when those permissions default to `ask`.
  return {
    permissions: {
      allow: ['read_file(*)', 'command(*)', 'read_url(*)'],
      deny: [
        'write_file(*)',
        'mcp(*)',
        'execute_url(*)',
        `command(regex:${AGY_READONLY_MUTATING_CMD_REGEX})`,
      ],
    },
  };
}

export function buildAgyVerifySettings(): {
  permissions: { allow: string[]; deny: string[] };
} {
  // Reviewer verification mode: allow read_file(*), command(*), mcp(*) (e.g. Chrome DevTools /
  // Playwright MCP), read_url(*), and execute_url(*) (AGY built-in browser / URL interaction tools),
  // while denying write_file(*) and mutating shell commands.
  // Server-side workspace snapshots still enforce hard integrity checks after every turn.
  return {
    permissions: {
      allow: ['read_file(*)', 'command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'],
      deny: ['write_file(*)', `command(regex:${AGY_READONLY_MUTATING_CMD_REGEX})`],
    },
  };
}

export function buildAgyExecArgs(opts: {
  mode: RunnerExecutionParams['mode'];
  permissionMode?: RunnerExecutionParams['permissionMode'];
  reviewVerify?: boolean;
  settingsPath?: string;
  concreteModel?: string;
  effectiveEffort?: string;
  resumeSessionId?: string;
  worktreePath?: string;
  assetsDir?: string;
  writableRoots?: string[];
  readOnlyDirs?: string[];
}): string[] {
  const isVerify = Boolean(opts.reviewVerify);
  const isReadOnly = !isVerify && (opts.mode !== 'execute' || opts.permissionMode === 'readonly');

  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    isVerify || isReadOnly ? 'plan' : 'auto',
  ];

  if (isVerify || isReadOnly) {
    if (opts.settingsPath) {
      args.push('--settings', opts.settingsPath);
    }
  } else {
    args.push('--dangerously-skip-permissions');
  }

  if (opts.concreteModel) {
    args.push('--model', opts.concreteModel);
  }
  if (opts.effectiveEffort && !inferEffortFromModelId(opts.concreteModel || '')) {
    args.push('--effort', opts.effectiveEffort);
  }
  if (opts.resumeSessionId) {
    args.push('--conversation', opts.resumeSessionId);
  }

  const seenAddDirs = new Set<string>(
    opts.worktreePath ? [normalizePathForCompare(opts.worktreePath)] : []
  );
  // In reviewVerify mode, NEVER implicitly grant parent `assetsDir` (which holds settings/temp files);
  // grant ONLY explicit writableRoots (managed screenshotsDir) and explicit readOnlyDirs (images/attachments).
  if (!isVerify && opts.assetsDir && fs.existsSync(opts.assetsDir)) {
    args.push('--add-dir', opts.assetsDir);
    seenAddDirs.add(normalizePathForCompare(opts.assetsDir));
  }
  if (isVerify && Array.isArray(opts.readOnlyDirs)) {
    for (const rawDir of opts.readOnlyDirs) {
      const dir = (rawDir || '').trim();
      if (!dir || !fs.existsSync(dir)) continue;
      const norm = normalizePathForCompare(dir);
      if (!norm || seenAddDirs.has(norm)) continue;
      seenAddDirs.add(norm);
      args.push('--add-dir', dir);
    }
  }
  if (!isReadOnly && Array.isArray(opts.writableRoots)) {
    for (const rawDir of opts.writableRoots) {
      const dir = (rawDir || '').trim();
      if (!dir || !fs.existsSync(dir)) continue;
      const norm = normalizePathForCompare(dir);
      if (!norm || seenAddDirs.has(norm)) continue;
      seenAddDirs.add(norm);
      args.push('--add-dir', dir);
    }
  }

  return args;
}

export function extractUnemittedAgyResultResponse(
  resultResponse: string,
  emittedResponses: readonly string[]
): string {
  const normalizedResult = resultResponse.replace(/\r\n/g, '\n').trim();
  if (!normalizedResult) return '';
  if (emittedResponses.length === 0) return normalizedResult;

  const normalizedParts = emittedResponses
    .map((part) => part.replace(/\r\n/g, '\n').trim())
    .filter(Boolean);
  if (normalizedParts.length === 0) return normalizedResult;

  // 1. Exact match against any already-emitted step (single-step or last-step-only result)
  if (normalizedParts.some((part) => part === normalizedResult)) {
    return '';
  }

  // 2. Sequential match against emitted steps (allowing 0+ whitespace/newlines between parts):
  //    - From startIdx = 0: agy CLI concatenates all turn `agent_response` steps into `result.response`;
  //      if all already-emitted steps match in order, emit ONLY any un-emitted trailing suffix (or nothing).
  //    - From startIdx > 0: if a contiguous suffix of emitted steps matches the entire result, skip duplicate.
  for (let startIdx = 0; startIdx < normalizedParts.length; startIdx += 1) {
    let cursor = 0;
    let matched = true;
    for (let i = startIdx; i < normalizedParts.length; i += 1) {
      while (cursor < normalizedResult.length && /\s/.test(normalizedResult[cursor])) {
        cursor += 1;
      }
      const part = normalizedParts[i];
      if (!normalizedResult.startsWith(part, cursor)) {
        matched = false;
        break;
      }
      cursor += part.length;
    }
    if (!matched) continue;
    const remainder = normalizedResult.slice(cursor).trim();
    if (startIdx === 0) {
      return remainder;
    }
    if (!remainder) {
      return '';
    }
  }

  return normalizedResult;
}

export function createAgyStreamProcessor(opts: {
  startedAt: number;
  concreteModel: string;
  effectiveEffort: string;
  onSessionId: RunnerExecutionParams['onSessionId'];
  onTelemetry?: RunnerExecutionParams['onTelemetry'];
  onEvent: RunnerExecutionParams['onEvent'];
  onStreamDelta?: RunnerExecutionParams['onStreamDelta'];
  onProgress?: RunnerExecutionParams['onProgress'];
  onSummary: RunnerExecutionParams['onSummary'];
  redactText?: RunnerExecutionParams['redactText'];
}): {
  handleLine: (line: string) => void;
  flushOpenStreams: () => void;
  getState: () => { lastSummary: string; terminalError: string };
} {
  let lastSummary = '';
  let terminalError = '';

  const stepTextBuffers = new Map<string, string>();
  const thinkingBuffers = new Map<string, string>();
  const emittedResponses: string[] = [];
  const finishedResponseSteps = new Set<string>();
  const finishedThinkingSteps = new Set<string>();
  const startedToolSteps = new Set<string>();
  const finishedToolSteps = new Set<string>();
  const lastToolOutputByKey = new Map<string, string>();
  const lastStepStateByKey = new Map<string, string>();
  const activeAnonToolKeys = new Map<string, string>();
  let anonStepSeq = 0;
  let activeAnonThinkingKey: string | null = null;
  let activeAnonResponseKey: string | null = null;
  const MAX_THINKING_BUFFER_CHARS = 64_000;

  const buildAnonToolSig = (su: Record<string, unknown>): string => {
    const toolInfoRaw = (su.tool_info || {}) as { name?: string; parameters?: unknown };
    const toolName = String(su.tool_name || toolInfoRaw.name || 'tool');
    let paramSig = '';
    try {
      paramSig = toolInfoRaw.parameters !== undefined ? JSON.stringify(toolInfoRaw.parameters) : '';
    } catch {
      paramSig = '';
    }
    return `${toolName}\0${paramSig}`;
  };

  const resolveStepKey = (
    su: Record<string, unknown>,
    stepType: string,
    state: string
  ): { key: string; isStable: boolean } => {
    if (typeof su.step_index === 'number' && Number.isFinite(su.step_index) && su.step_index >= 0) {
      return { key: String(su.step_index), isStable: true };
    }
    const explicitId =
      (typeof su.step_id === 'string' && su.step_id.trim()) ||
      (typeof su.id === 'string' && su.id.trim()) ||
      (typeof su.tool_call_id === 'string' && su.tool_call_id.trim());
    if (explicitId) {
      return { key: `id:${stepType}:${explicitId}`, isStable: true };
    }
    // For sequential streamed thinking/agent_response steps lacking step_index, reuse ONE active
    // anonymous key across delta chunks until DONE/result closes it so deltas accumulate cleanly.
    if (stepType === 'thinking') {
      if (!activeAnonThinkingKey) activeAnonThinkingKey = `anon:thinking:${++anonStepSeq}`;
      return { key: activeAnonThinkingKey, isStable: true };
    }
    if (stepType === 'agent_response') {
      if (!activeAnonResponseKey) activeAnonResponseKey = `anon:agent_response:${++anonStepSeq}`;
      return { key: activeAnonResponseKey, isStable: true };
    }
    // For anonymous tool steps lacking step_index/id, reuse the active key keyed by (toolName, parameters)
    // across repeated ACTIVE/RUNNING keepalive frames so identical RUNNING frames never spam new
    // `tool_call` events or falsely reset the silence watchdog!
    if (stepType === 'tool') {
      const sig = buildAnonToolSig(su);
      if (state === 'ACTIVE' || state === 'RUNNING') {
        let existingKey = activeAnonToolKeys.get(sig);
        if (!existingKey) {
          existingKey = `anon:tool:${++anonStepSeq}`;
          activeAnonToolKeys.set(sig, existingKey);
        }
        return { key: existingKey, isStable: true };
      }
      if (state === 'DONE') {
        const existingKey = activeAnonToolKeys.get(sig);
        if (existingKey) {
          activeAnonToolKeys.delete(sig);
          return { key: existingKey, isStable: true };
        }
        return { key: `anon:tool:${++anonStepSeq}`, isStable: false };
      }
    }
    return { key: `anon:${stepType}:${++anonStepSeq}`, isStable: false };
  };

  const handleJsonLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(trimmed);
    } catch {
      opts.onEvent({ kind: 'system', title: 'agy', content: trimmed });
      return;
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      opts.onEvent({ kind: 'system', title: 'agy', content: trimmed });
      return;
    }
    const obj = rawParsed as Record<string, unknown>;

    const eventType = String(obj.event || '');

    if (eventType === 'init') {
      const convId = typeof obj.conversation_id === 'string' ? obj.conversation_id : '';
      if (convId) opts.onSessionId(convId);
      const initObj =
        obj.init && typeof obj.init === 'object' && !Array.isArray(obj.init)
          ? (obj.init as Record<string, unknown>)
          : {};
      const confirmedModel =
        typeof initObj.model === 'string' && initObj.model.trim() ? initObj.model.trim() : '';
      const resolvedModel =
        confirmedModel || opts.concreteModel || readAgyConfigDefaultModel() || 'AGY 默认模型';
      const resolvedEffort =
        inferEffortFromModelId(resolvedModel) || opts.effectiveEffort || 'default';

      opts.onTelemetry?.({
        actualModel: resolvedModel,
        actualEffort: resolvedEffort,
        usage: { verified: Boolean(confirmedModel) },
      });

      opts.onEvent({
        kind: 'system',
        title: 'Antigravity 会话已就绪',
        content: `Conversation: ${convId || '-'} | Model: ${resolvedModel}${confirmedModel ? ' (CLI已确认)' : ''} | Effort: ${resolvedEffort}${initObj.permission_mode ? ` | Permission: ${String(initObj.permission_mode)}` : ''}`,
      });
      return;
    }

    if (eventType === 'step_update') {
      const su =
        obj.step_update && typeof obj.step_update === 'object' && !Array.isArray(obj.step_update)
          ? (obj.step_update as Record<string, unknown>)
          : {};
      if (typeof su.conversation_id === 'string' && su.conversation_id) {
        opts.onSessionId(su.conversation_id);
      }

      const stepType = String(su.step_type || '');
      const state = String(su.state || '');
      const { key: stepKey, isStable: hasStableStepId } = resolveStepKey(su, stepType, state);
      const redact = opts.redactText || ((s: string) => s);

      if (stepType === 'thinking') {
        if (hasStableStepId && finishedThinkingSteps.has(stepKey)) {
          return;
        }
        const delta =
          typeof su.thinking_delta === 'string'
            ? su.thinking_delta
            : typeof su.text_delta === 'string'
              ? su.text_delta
              : '';
        if (delta) {
          const prev = thinkingBuffers.get(stepKey) || '';
          if (prev.length < MAX_THINKING_BUFFER_CHARS) {
            thinkingBuffers.set(stepKey, (prev + delta).slice(0, MAX_THINKING_BUFFER_CHARS));
          }
          if (state !== 'DONE') {
            opts.onProgress?.('思考中...');
          }
        }
        if (state === 'DONE') {
          if (hasStableStepId) finishedThinkingSteps.add(stepKey);
          if (activeAnonThinkingKey === stepKey) activeAnonThinkingKey = null;
          const direct =
            typeof su.thinking === 'string'
              ? su.thinking
              : typeof su.text === 'string'
                ? su.text
                : '';
          const fullThinking = (thinkingBuffers.get(stepKey) || direct).trim();
          thinkingBuffers.delete(stepKey);
          if (fullThinking) {
            // Redact BEFORE slicing so secrets crossing the 6000-char boundary never leave partial leaks
            opts.onEvent({
              kind: 'thinking',
              title: '思考过程',
              content: redact(fullThinking).slice(0, 6000),
            });
          }
        }
        return;
      }

      if (stepType === 'agent_response') {
        if (hasStableStepId && finishedResponseSteps.has(stepKey)) {
          return;
        }
        const delta = typeof su.text_delta === 'string' ? su.text_delta : '';
        if (delta) {
          const nextBuf = (stepTextBuffers.get(stepKey) || '') + delta;
          stepTextBuffers.set(stepKey, nextBuf);
          if (state !== 'DONE') {
            opts.onStreamDelta?.({ stepKey: `agy-${stepKey}`, text: nextBuf, done: false });
          }
        }
        if (state === 'DONE') {
          if (hasStableStepId) finishedResponseSteps.add(stepKey);
          if (activeAnonResponseKey === stepKey) activeAnonResponseKey = null;
          const directResp = typeof su.text === 'string' ? su.text : '';
          const fullText = (stepTextBuffers.get(stepKey) || directResp).trim();
          stepTextBuffers.delete(stepKey);
          opts.onStreamDelta?.({ stepKey: `agy-${stepKey}`, text: fullText, done: true });
          if (fullText) {
            emittedResponses.push(fullText);
            lastSummary = fullText;
            opts.onSummary(fullText);
            opts.onEvent({
              kind: 'message',
              title: 'Antigravity 回复',
              content: fullText,
            });
          }
        }
        return;
      }

      if (stepType === 'tool') {
        const toolName = String(
          su.tool_name || (su.tool_info as { name?: string } | undefined)?.name || 'tool'
        );
        const toolInfo = (su.tool_info || {}) as {
          name?: string;
          parameters?: unknown;
          output?: string;
          error?: { type?: string; message?: string };
        };
        const targetHint = summarizeToolTarget(toolInfo.parameters, redact);
        const suffix = targetHint ? ` · ${targetHint}` : '';

        if (state === 'ACTIVE' || state === 'RUNNING') {
          if (!hasStableStepId || !startedToolSteps.has(stepKey)) {
            if (hasStableStepId) startedToolSteps.add(stepKey);
            // Redact secrets BEFORE slicing so truncated tokens never escape redaction
            const paramPreview = toolInfo.parameters
              ? redact(JSON.stringify(toolInfo.parameters, null, 2)).slice(0, 1200)
              : '';
            opts.onEvent({
              kind: 'tool_call',
              title: `调用工具: ${toolName}${suffix}`,
              content: paramPreview,
              meta: { toolName },
            });
            return;
          }
          // Ongoing RUNNING tool step: advance progress ONLY if live tool output signature actually changed
          if (typeof toolInfo.output === 'string' && toolInfo.output) {
            const outSig = `${toolInfo.output.length}:${toolInfo.output.slice(-2048)}`;
            const prevOut = lastToolOutputByKey.get(stepKey) || '';
            if (outSig !== prevOut) {
              lastToolOutputByKey.set(stepKey, outSig);
              opts.onProgress?.(`执行工具: ${toolName}${suffix}`);
            }
          }
          return;
        }

        if (state === 'DONE' && (!hasStableStepId || !finishedToolSteps.has(stepKey))) {
          if (hasStableStepId) finishedToolSteps.add(stepKey);
          lastToolOutputByKey.delete(stepKey);
          if (toolInfo.error?.message) {
            opts.onEvent({
              kind: 'tool_result',
              title: `${toolName} 失败${suffix}`,
              content: redact(toolInfo.error.message).slice(0, 2000),
              meta: { toolName, isToolError: true },
            });
            return;
          }
          const isCmd = toolName === 'run_command' || toolName === 'bash';
          const cmdLine =
            toolInfo.parameters && typeof toolInfo.parameters === 'object'
              ? String((toolInfo.parameters as Record<string, unknown>).CommandLine || '')
              : '';
          const out = typeof toolInfo.output === 'string' ? toolInfo.output : '';
          opts.onEvent({
            kind: isCmd ? 'command' : 'tool_result',
            title: `${toolName} 完成${suffix}${typeof su.duration_seconds === 'number' ? ` (${su.duration_seconds.toFixed(1)}s)` : ''}`,
            content: redact(cmdLine ? `$ ${cmdLine}\n${out}` : out).slice(0, 3500).trim(),
            meta: { toolName },
          });
        }
        return;
      }
      // Track real step-state transitions for other step types (e.g. background task / system steps)
      // without letting repeated identical keepalive frames reset the silence watchdog.
      if (hasStableStepId && state) {
        const stateSig = `${stepType}:${state}`;
        if (lastStepStateByKey.get(stepKey) !== stateSig) {
          lastStepStateByKey.set(stepKey, stateSig);
          opts.onProgress?.();
        }
      }
      return;
    }

    if (eventType === 'result') {
      const pendingEntries = Array.from(stepTextBuffers.entries()).sort((a, b) => {
        const aIsNum = /^\d+$/.test(a[0]);
        const bIsNum = /^\d+$/.test(b[0]);
        if (aIsNum && bIsNum) return Number(a[0]) - Number(b[0]);
        if (aIsNum) return -1;
        if (bIsNum) return 1;
        return 0;
      });
      for (const [key] of pendingEntries) {
        opts.onStreamDelta?.({ stepKey: `agy-${key}`, text: '', done: true });
      }
      stepTextBuffers.clear();
      thinkingBuffers.clear();
      lastToolOutputByKey.clear();
      activeAnonToolKeys.clear();
      activeAnonThinkingKey = null;
      activeAnonResponseKey = null;

      const resObj =
        obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)
          ? (obj.result as {
              conversation_id?: string;
              status?: string;
              response?: string;
              error?: string;
              duration_seconds?: number;
              usage?: Record<string, unknown>;
            })
          : {};
      if (resObj.conversation_id) opts.onSessionId(resObj.conversation_id);
      const isFailedResult = Boolean(resObj.status && resObj.status !== 'SUCCESS');
      const rawResultResponse = typeof resObj.response === 'string' ? resObj.response.trim() : '';

      if (isFailedResult) {
        terminalError =
          (typeof resObj.error === 'string' && resObj.error.trim()) ||
          rawResultResponse ||
          `Antigravity 状态异常: ${resObj.status}`;
        opts.onEvent({ kind: 'error', title: 'Antigravity 错误', content: terminalError });
        return;
      }

      if (rawResultResponse) {
        const unemitted = extractUnemittedAgyResultResponse(rawResultResponse, emittedResponses);
        if (unemitted) {
          emittedResponses.push(unemitted);
          lastSummary = unemitted;
          opts.onSummary(unemitted);
          opts.onEvent({ kind: 'message', title: 'Antigravity 回复', content: unemitted });
        }
      } else {
        for (const [key, buf] of pendingEntries) {
          if (finishedResponseSteps.has(key)) continue;
          const text = buf.trim();
          if (!text) continue;
          finishedResponseSteps.add(key);
          emittedResponses.push(text);
          lastSummary = text;
          opts.onSummary(text);
          opts.onEvent({ kind: 'message', title: 'Antigravity 回复', content: text });
        }
      }

      // Measure real per-turn wall-clock duration instead of agy's cumulative conversation age
      const turnDurationSec = Math.max(0, (Date.now() - opts.startedAt) / 1000);
      const u = resObj.usage;
      opts.onTelemetry?.({
        usage: {
          input_tokens: typeof u?.input_tokens === 'number' ? u.input_tokens : undefined,
          cache_read_tokens:
            typeof u?.cache_read_tokens === 'number' ? u.cache_read_tokens : undefined,
          thinking_tokens:
            typeof u?.thinking_tokens === 'number' ? u.thinking_tokens : undefined,
          output_tokens: typeof u?.output_tokens === 'number' ? u.output_tokens : undefined,
          total_tokens: typeof u?.total_tokens === 'number' ? u.total_tokens : undefined,
          duration_seconds: turnDurationSec,
          verified: true,
        },
      });
      opts.onEvent({
        kind: 'system',
        title: '本轮完成',
        content: u
          ? `本轮耗时 ${turnDurationSec.toFixed(1)}s | 会话累计 Tokens — input: ${u.input_tokens ?? '-'}, cache: ${u.cache_read_tokens ?? '-'}, thinking: ${u.thinking_tokens ?? '-'}, output: ${u.output_tokens ?? '-'}`
          : `本轮耗时 ${turnDurationSec.toFixed(1)}s`,
        meta: u ? { usage: u, turnDurationSec } : { turnDurationSec },
      });
    }
  };

  return {
    handleLine: (line: string) => {
      try {
        handleJsonLine(line);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const redact = opts.redactText || ((s: string) => s);
        opts.onEvent({
          kind: 'system',
          title: 'Antigravity 输出解析异常（已忽略单行）',
          content: `${redact(msg)}\n${redact(line).slice(0, 400)}`,
        });
      }
    },
    flushOpenStreams: () => {
      for (const key of Array.from(stepTextBuffers.keys())) {
        opts.onStreamDelta?.({ stepKey: `agy-${key}`, text: '', done: true });
      }
      stepTextBuffers.clear();
      thinkingBuffers.clear();
      lastToolOutputByKey.clear();
      activeAnonToolKeys.clear();
      activeAnonThinkingKey = null;
      activeAnonResponseKey = null;
    },
    getState: () => ({ lastSummary, terminalError }),
  };
}

export function startAgyRun(params: RunnerExecutionParams): RunningHandle {
  const isWin = process.platform === 'win32';
  const startedAt = Date.now();
  const spec = resolveCliSpawnSpec('agy');
  const assetsDir = ensureVerifiedRunAssetsSubdir(params.runId);

  const isVerify = Boolean(params.reviewVerify);
  const isReadOnly = !isVerify && (params.mode !== 'execute' || params.permissionMode === 'readonly');

  let settingsPath: string | undefined;
  if (isVerify) {
    settingsPath = writeVerifiedRunAssetFile(
      assetsDir,
      'agy-verify-settings.json',
      JSON.stringify(buildAgyVerifySettings(), null, 2),
      { mode: 'replace' }
    );
  } else if (isReadOnly) {
    settingsPath = writeVerifiedRunAssetFile(
      assetsDir,
      'agy-plan-settings.json',
      JSON.stringify(buildAgyPlanSettings(), null, 2),
      { mode: 'replace' }
    );
  }

  const { concreteModel, effectiveEffort } = resolveAgyConcreteModel(
    params.model,
    params.effort
  );

  const verifyReadOnlyDirs: string[] = [];
  if (isVerify) {
    const imgDir = path.join(assetsDir, 'images');
    const attDir = path.join(assetsDir, 'attachments');
    if (params.imagePaths.length > 0 && fs.existsSync(imgDir)) verifyReadOnlyDirs.push(imgDir);
    if ((params.attachmentPaths || []).length > 0 && fs.existsSync(attDir)) {
      verifyReadOnlyDirs.push(attDir);
    }
  }

  const args = buildAgyExecArgs({
    mode: params.mode,
    permissionMode: params.permissionMode,
    reviewVerify: isVerify,
    settingsPath,
    concreteModel,
    effectiveEffort,
    resumeSessionId: params.resumeSessionId,
    worktreePath: params.worktreePath,
    assetsDir,
    writableRoots: params.writableRoots,
    readOnlyDirs: verifyReadOnlyDirs,
  });

  if (!spec || spec.shell) {
    return {
      abort: () => {},
      failedBeforeSpawn: true,
      done: Promise.resolve({
        exitCode: 1,
        summary: '',
        error: !spec
          ? '未找到 Antigravity CLI (agy) 可执行文件，请先安装并确认 PATH 配置正确'
          : `检测到无法直接安全传递参数的 Windows 批处理封装（${spec.displayPath}），已拒绝通过 cmd.exe 启动 agy`,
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

  const modeLabel = isVerify
    ? 'plan (实测审查 · 允许浏览器/MCP/命令，禁写源码)'
    : isReadOnly
      ? 'plan (只读禁写)'
      : 'auto (Turbo 自动执行)';
  params.onEvent({
    kind: 'system',
    title: 'Antigravity CLI (agy) 已启动',
    content: `Mode: ${modeLabel} | Model: ${concreteModel || readAgyConfigDefaultModel() || '本机默认'}${effectiveEffort ? ` | Effort: ${effectiveEffort}` : ''}`,
  });

  const imageLines =
    params.imagePaths.length > 0
      ? `\n\n附带需求截图本地路径（请务必使用 read_file 工具查看这些图片）：\n${params.imagePaths.map((p) => `- ${p}`).join('\n')}`
      : '';

  const userPayload = JSON.stringify({
    event: 'user',
    message: { content: params.prompt + imageLines },
  });
  let stdinErrored = false;
  let spawnConfirmed = false;
  child.stdin.on('error', () => {
    // Track EPIPE/write failure so onSpawned never confirms undelivered input
    stdinErrored = true;
  });
  child.stdin.once('finish', () => {
    if (!stdinErrored && !spawnConfirmed) {
      spawnConfirmed = true;
      params.onSpawned?.();
    }
  });
  child.once('spawn', () => {
    child.stdin.write(`${userPayload}\n`, 'utf8', (writeErr) => {
      if (writeErr || stdinErrored) {
        stdinErrored = true;
        return;
      }
      child.stdin.end();
    });
  });

  let buffer = '';
  let stderrText = '';
  let aborted = false;

  const streamProcessor = createAgyStreamProcessor({
    startedAt,
    concreteModel,
    effectiveEffort,
    onSessionId: params.onSessionId,
    onTelemetry: params.onTelemetry,
    onEvent: params.onEvent,
    onStreamDelta: params.onStreamDelta,
    onProgress: params.onProgress,
    onSummary: params.onSummary,
    redactText: params.redactText,
  });

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', (chunk: string) => {
    params.onIo?.();
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) streamProcessor.handleLine(line);
  });

  const HARMLESS_STDERR_LINE_RE =
    /http:\s*TLS handshake error from 127\.0\.0\.1|client sent an HTTP request to an HTTPS server|ExperimentalWarning:|DeprecationWarning:/i;

  let stderrBuf = '';
  const flushStderrLines = (flushRemainder = false) => {
    const parts = stderrBuf.split(/\r?\n/);
    stderrBuf = flushRemainder ? '' : (parts.pop() ?? '');
    const meaningfulLines = parts
      .map((l) => l.trim())
      .filter((l) => l && !HARMLESS_STDERR_LINE_RE.test(l));
    if (meaningfulLines.length === 0) return;
    const redact = params.redactText || ((s: string) => s);
    const filtered = redact(meaningfulLines.join('\n'));
    if (stderrText.length < 32_000) {
      stderrText += `${filtered}\n`;
    }
    if (/error|failed|auth|permission|denied|no output/i.test(filtered)) {
      params.onEvent({
        kind: 'tool_result',
        title: 'stderr',
        content: filtered.slice(0, 1500),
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
    const exitGuard = attachProcessExitCloseFallback(
      child,
      (code, { orphanedPipeAfterExit }) => {
        if (settled) return;
        settled = true;
        if (buffer.trim()) streamProcessor.handleLine(buffer);
        streamProcessor.flushOpenStreams();
        if (stderrBuf.trim()) flushStderrLines(true);
        if (orphanedPipeAfterExit && !aborted) {
          params.onEvent({
            kind: 'system',
            title: '子进程已退出（检测到后台衍生进程持有管道）',
            content: 'Antigravity CLI 主进程已结束，已自动断开残留输出管道以结束本轮等待。',
          });
        }
        const { lastSummary, terminalError } = streamProcessor.getState();
        const exitCode = code ?? 1;
        const deniedOrEmpty =
          !lastSummary.trim() &&
          (/no output produced|auto-denied/i.test(stderrText) || exitCode === 0);
        const orphanFlag = orphanedPipeAfterExit ? { orphanedPipeAfterExit: true } : {};

        if (aborted) {
          resolve({ exitCode: 130, summary: lastSummary, error: '已手动中止执行', ...orphanFlag });
        } else if (stdinErrored) {
          resolve({
            exitCode: exitCode || 1,
            summary: lastSummary,
            error:
              terminalError ||
              stderrText.trim().slice(0, 1200) ||
              '向 Antigravity CLI 标准输入投递任务指令失败（子进程提前关闭管道）',
            ...orphanFlag,
          });
        } else if (terminalError || exitCode !== 0) {
          resolve({
            exitCode: exitCode || 1,
            summary: lastSummary,
            error:
              terminalError ||
              stderrText.trim().slice(0, 1200) ||
              `Antigravity CLI 退出码 ${exitCode}`,
            ...orphanFlag,
          });
        } else if (deniedOrEmpty) {
          resolve({
            exitCode: 1,
            summary: '',
            error:
              stderrText.trim().slice(0, 1200) ||
              'Antigravity 本轮未输出正文内容（可能触发了权限拦截或提前中止），请重试。',
            ...orphanFlag,
          });
        } else {
          resolve({ exitCode: 0, summary: lastSummary, ...orphanFlag });
        }
      }
    );

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      exitGuard.cancel();
      streamProcessor.flushOpenStreams();
      resolve({
        exitCode: 1,
        summary: streamProcessor.getState().lastSummary,
        error: `无法启动 Antigravity CLI (agy)：${err.message}`,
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
