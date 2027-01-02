export type RunnerType = 'agy' | 'codex' | 'claude' | 'pi';
export type RunMode = 'plan' | 'execute';
export type PermissionMode = 'workspace' | 'full' | 'readonly';
export type CrossReviewExecutionMode = 'verify' | 'static';
export type WorkspaceMode = 'worktree' | 'direct';
export type WorkspaceAccess = 'write' | 'readonly';
export type WorkspaceRole = 'primary' | 'linked';
export type WorkspaceDeliveryStatus =
  | 'pending'
  | 'local_committed'
  | 'pushed'
  | 'merged'
  | 'mr_created'
  | 'skipped';
export type RunAbortReason = 'manual' | 'steer' | 'shutdown' | 'delete';

export interface LinkedWorkspaceInput {
  repoId: string;
  access?: WorkspaceAccess;
  workspaceMode?: WorkspaceMode;
  baseBranch?: string;
}

/**
 * Safely serialize string arrays as valid TOML basic-string arrays (e.g. for Codex `-c`).
 * Rejects NUL bytes so CLI / TOML parsing can never be truncated or injected.
 */
export function serializeTomlStringArray(items: string[]): string {
  const escaped = items.map((item) => {
    if (typeof item !== 'string' || item.includes('\0') || /[\r\n]/.test(item)) {
      throw new Error(`TOML 路径数组包含非法控制字符：${String(item).slice(0, 40)}`);
    }
    return JSON.stringify(item);
  });
  return `[${escaped.join(',')}]`;
}

export const SAFE_CLI_OPTION_RE = /^[a-zA-Z0-9@][a-zA-Z0-9._/:@+-]{0,119}$/;

export function validateOptionalCliArg(label: string, raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${label} 参数类型无效，必须为字符串`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!SAFE_CLI_OPTION_RE.test(trimmed)) {
    throw new Error(`${label} 包含非法字符或不能以 - 开头：${trimmed.slice(0, 40)}`);
  }
  return trimmed;
}

export type NormalizedEventKind =
  | 'system'
  | 'user'
  | 'thinking'
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'command'
  | 'error'
  | 'done';

export interface NormalizedAgentEvent {
  kind: NormalizedEventKind;
  title: string;
  content: string;
  meta?: Record<string, unknown>;
}

export interface RunUsageTelemetry {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
  duration_seconds?: number;
  verified?: boolean;
}

export interface RunTelemetryUpdate {
  actualModel?: string;
  actualEffort?: string;
  usage?: RunUsageTelemetry;
}

export interface LiveRunRuntimeSnapshot {
  serverInstanceId: string;
  attemptId: string;
  attemptSeq: number;
  progressSeq: number;
  silentForMs: number;
  lastEventTitle?: string;
}

export interface RunnerExecutionParams {
  runId: string;
  turnIndex: number;
  worktreePath: string;
  /** Additional external writable directories outside `worktreePath` (NEVER includes readonly reference dirs). */
  writableRoots?: string[];
  /** Read-only reference directories (diagnostics only; NEVER passed to CLI writable flags). */
  referenceRoots?: string[];
  /**
   * All workspace & reference roots that external CLI session logs (e.g. Pi `sessionDir`) must NEVER write into.
   * Kept separate from `writableRoots` so read-only / Reviewer turns still protect external writable repos without granting write flags.
   */
  protectedWorkspaceRoots?: string[];
  mode: RunMode;
  prompt: string;
  imagePaths: string[];
  attachmentPaths?: string[];
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  /**
   * Reviewer live-verification mode during Dual-AI Cross-Review:
   * enables browser/MCP/read/diagnostic commands and writing screenshots to `screenshotsDir`,
   * while disabling built-in source editing tools where the CLI supports it and NEVER granting `full` bypass.
   */
  reviewVerify?: boolean;
  provider?: string;
  resumeSessionId?: string;
  extraEnv?: Record<string, string>;
  /** Exact secret values delivered to this turn (for unified output/event/stream redaction). */
  redactSecrets?: string[];
  /** Injected by launchRunnerProcess so runners can redact tool previews before slicing. */
  redactText?: (input: string) => string;
  /** Injected by launchRunnerProcess so chunked stderr streams can buffer partial secret prefixes. */
  createStreamFilter?: (onEmit: (chunk: string) => void) => {
    push: (chunk: string) => void;
    flush: () => void;
  };
  onSessionId: (sessionId: string) => void;
  onEvent: (event: NormalizedAgentEvent) => void;
  onSummary: (summary: string) => void;
  onTelemetry?: (update: RunTelemetryUpdate) => void;
  onStreamDelta?: (chunk: { stepKey: string; text: string; done?: boolean }) => void;
  onProgress?: (title?: string) => void;
  onIo?: () => void;
  onSpawned?: () => void;
}

export interface RunningHandle {
  abort: (reason?: RunAbortReason) => void;
  done: Promise<{
    exitCode: number;
    summary: string;
    error?: string;
    orphanedPipeAfterExit?: boolean;
    outputTruncated?: boolean;
  }>;
  failedBeforeSpawn?: boolean;
}

export interface CliSkillItem {
  name: string;
  description: string;
  source: 'user' | 'shared' | 'config';
  sourceLabel: string;
  path: string;
  fullPath: string;
}

export interface CliPluginItem {
  id: string;
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  source: 'user' | 'remote' | 'bundled' | 'runtime' | 'extension';
  sourceLabel: string;
  path: string;
  fullPath: string;
}

export interface CliMcpItem {
  name: string;
  transport: 'stdio' | 'http' | 'unknown';
  enabled: boolean;
  source: 'user' | 'plugin';
  sourceLabel: string;
  path: string;
  fullPath: string;
  target?: string;
  description?: string;
}

export interface CliScannedLocation {
  kind: 'skills' | 'mcp' | 'plugins';
  label: string;
  path: string;
  fullPath: string;
  exists: boolean;
}

export interface CliCapabilities {
  skills: CliSkillItem[];
  plugins: CliPluginItem[];
  mcps: CliMcpItem[];
  locations: CliScannedLocation[];
}

export interface CliInfo {
  id: RunnerType;
  name: string;
  available: boolean;
  version: string;
  commandPath: string;
  hint: string;
  capabilities?: CliCapabilities;
}
