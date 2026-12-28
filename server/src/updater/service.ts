import crypto from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DATA_DIR, DB_PATH, normalizePathForCompare, ROOT_DIR } from '../config.js';
import {
  killChildProcessTree,
  resolveCliSpawnSpec,
  shouldHideChildWindow,
} from '../runners/detect.js';
import {
  getActiveRunIds,
  getActiveWriteOperationCount,
  getPendingRunStartCount,
} from '../runners/runtime-state.js';
import { resolveSystemProxyEnv } from '../runners/proxy.js';

const execFileAsync = promisify(execFile);

export const RESTART_EXIT_CODE = 75;

const SAFE_GITHUB_REPO_RE = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const SAFE_BRANCH_RE = /^[a-zA-Z0-9._/-]+$/;
const RELEASE_META_FILE = path.join(ROOT_DIR, '.codeup-release.json');
const UPDATE_PENDING_FILE = path.join(ROOT_DIR, '.codeup-update-pending.json');

const PROTECTED_TOP_ENTRIES = new Set([
  '.data',
  '.local',
  '.runtime',
  'node_modules',
  'release',
  '.git',
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.codeup-release.json',
  '.codeup-update-pending.json',
]);

const PROTECTED_NESTED_NAMES = new Set([
  'node_modules',
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.data',
  '.local',
  '.runtime',
]);

export interface UpdateCommitItem {
  sha: string;
  shortSha: string;
  message: string;
  author: string;
  date: string;
  url: string;
}

export interface UpdateCheckResult {
  configured: boolean;
  githubRepo: string;
  branch: string;
  repoUrl: string;
  releasesUrl: string;
  installMode: 'git' | 'archive';
  canAutoRestart: boolean;
  prebuiltReady: boolean;
  prebuiltUrl: string;
  prebuiltSha256: string;
  prebuiltSizeBytes: number;
  currentVersion: string;
  currentCommit: string;
  currentCommitShort: string;
  latestVersion: string;
  latestCommit: string;
  latestCommitShort: string;
  latestCommitDate: string;
  latestCommitMessage: string;
  hasUpdate: boolean;
  isDowngradeTarget?: boolean;
  aheadCount: number;
  behindCount: number;
  commits: UpdateCommitItem[];
  checkedAt: number;
  error?: string;
}

interface PrebuiltReleaseManifest {
  version?: string;
  commitSha?: string;
  commitShort?: string;
  commitMessage?: string;
  commitDate?: string;
  assetName?: string;
  sha256?: string;
  sizeBytes?: number;
  builtAt?: string;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'applying'
  | 'installing'
  | 'building'
  | 'restarting'
  | 'completed'
  | 'failed';

export interface UpdateJobState {
  phase: UpdatePhase;
  message: string;
  logs: string[];
  startedAt: number | null;
  finishedAt: number | null;
  error?: string;
  needsManualRestart?: boolean;
  targetVersion?: string;
  targetCommit?: string;
}

interface ReleaseMetaFile {
  version?: string;
  commitSha?: string;
  commitShort?: string;
  commitMessage?: string;
  commitDate?: string;
  githubRepo?: string;
  branch?: string;
  updatedAt?: string;
}

interface RootPkgJson {
  version?: string;
  repository?: string | { url?: string };
  update?: {
    githubRepo?: string;
    branch?: string;
  };
}

let cachedCheck: UpdateCheckResult | null = null;
let inFlightCheck: Promise<UpdateCheckResult> | null = null;
let restartHandler: (() => void) | null = null;

const updateJob: UpdateJobState = {
  phase: 'idle',
  message: '',
  logs: [],
  startedAt: null,
  finishedAt: null,
};

const BUSY_UPDATE_PHASES: ReadonlySet<UpdatePhase> = new Set([
  'checking',
  'downloading',
  'applying',
  'installing',
  'building',
  'restarting',
]);

export function isUpdateInProgress(): boolean {
  return BUSY_UPDATE_PHASES.has(updateJob.phase);
}

export function assertUpdateIdle(): void {
  if (isUpdateInProgress()) {
    throw Object.assign(new Error('平台正在执行在线更新，请等待更新重启完成后再操作'), { status: 409 });
  }
}

export function setUpdaterRestartHandler(fn: () => void): void {
  restartHandler = fn;
}

export function getUpdateJobState(): UpdateJobState {
  return {
    ...updateJob,
    logs: [...updateJob.logs],
  };
}

function appendLog(line: string): void {
  const clean = redactGithubToken(line.trim());
  if (!clean) return;
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  updateJob.logs.push(`[${ts}] ${clean}`);
  if (updateJob.logs.length > 120) {
    updateJob.logs.splice(0, updateJob.logs.length - 120);
  }
}

function setPhase(phase: UpdatePhase, message: string): void {
  updateJob.phase = phase;
  updateJob.message = message;
  appendLog(message);
}

function parseGithubRepoFromUrl(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (SAFE_GITHUB_REPO_RE.test(trimmed)) return trimmed;
  const m = trimmed.match(/github\.com[:/]([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (m?.[1] && SAFE_GITHUB_REPO_RE.test(m[1])) {
    return m[1];
  }
  return '';
}

function readRootPkgJson(): RootPkgJson {
  try {
    const raw = fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8');
    return JSON.parse(raw) as RootPkgJson;
  } catch {
    return {};
  }
}

function readReleaseMeta(): ReleaseMetaFile {
  if (!fs.existsSync(RELEASE_META_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(RELEASE_META_FILE, 'utf8')) as ReleaseMetaFile;
  } catch {
    return {};
  }
}

function runGitSyncQuiet(args: string[]): string {
  const res = runGitSyncChecked(args);
  return res.ok ? res.stdout : '';
}

export function runGitSyncChecked(
  args: string[],
  cwd = ROOT_DIR
): { ok: boolean; stdout: string; stderr: string; exitCode: number | null; error?: string } {
  try {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8_000,
      env: getUpdaterChildEnv(),
    });
    const stdout = typeof res.stdout === 'string' ? res.stdout.trim() : '';
    const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
    if (res.error) {
      return {
        ok: false,
        stdout,
        stderr,
        exitCode: res.status ?? null,
        error: res.error.message || String(res.error),
      };
    }
    if (res.signal) {
      return {
        ok: false,
        stdout,
        stderr,
        exitCode: res.status ?? null,
        error: `git 被信号 ${res.signal} 中止`,
      };
    }
    return {
      ok: res.status === 0,
      stdout,
      stderr,
      exitCode: res.status ?? null,
      ...(res.status !== 0 ? { error: stderr || `git exit ${res.status}` } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runGitAsyncQuiet(args: string[], timeoutMs = 8_000): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: getUpdaterChildEnv(),
    });
    return (stdout || '').trim();
  } catch {
    return '';
  }
}

export interface PendingUpdateMarker {
  status?: 'pending' | 'completed';
  startedAt?: string;
  completedAt?: string;
  targetCommit?: string;
  targetVersion?: string;
  installMode?: string;
}

export async function reconcilePendingMarkerOnUpdateCheck(opts?: {
  markerPath?: string;
  onWarn?: (msg: string) => void;
  fsOps?: PendingMarkerFsOps;
}): Promise<{
  pendingMarker: PendingUpdateMarker | null;
  cleanupOutcome?: 'removed' | 'marked_completed' | 'failed';
}> {
  const markerPath = opts?.markerPath || UPDATE_PENDING_FILE;
  const pendingMarker = readPendingUpdateMarker(markerPath);
  if (pendingMarker?.status === 'completed') {
    const res = await finalizePendingUpdateMarker({
      markerPath,
      maxAttempts: 2,
      retryDelayMs: 40,
      writeCompletedFallback: false,
      onWarn: opts?.onWarn ?? ((msg) => console.warn(`[codeup-auto] ${msg}`)),
      fsOps: opts?.fsOps,
    });
    return { pendingMarker, cleanupOutcome: res.outcome };
  }
  return { pendingMarker };
}

export function readPendingUpdateMarker(markerPath = UPDATE_PENDING_FILE): PendingUpdateMarker | null {
  if (!fs.existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as PendingUpdateMarker;
  } catch {
    return null;
  }
}

const TRANSIENT_UNLINK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);

export interface PendingMarkerFsOps {
  existsSync?: (p: string) => boolean;
  lstatSync?: (p: string) => { isSymbolicLink: () => boolean; isDirectory: () => boolean };
  unlinkSync?: (p: string) => void;
  writeFileSync?: (p: string, data: string, encoding: BufferEncoding) => void;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Single-file bounded retry cleanup for `.codeup-update-pending.json` (never uses `recursive: true`).
 * Node's `fs.rmSync({ maxRetries })` only retries when `recursive: true`, so we perform an explicit
 * bounded retry loop for single-file `unlinkSync`, and fall back to writing `status: 'completed'`
 * when the marker remains locked after all retries.
 */
export async function finalizePendingUpdateMarker(opts: {
  markerPath?: string;
  targetCommit?: string;
  targetVersion?: string;
  installMode?: string;
  maxAttempts?: number;
  retryDelayMs?: number;
  writeCompletedFallback?: boolean;
  onWarn?: (msg: string) => void;
  fsOps?: PendingMarkerFsOps;
}): Promise<{ outcome: 'removed' | 'marked_completed' | 'failed'; attempts: number; error?: string }> {
  const markerPath = opts.markerPath || UPDATE_PENDING_FILE;
  const maxAttempts = Math.max(1, Math.min(8, Math.floor(opts.maxAttempts ?? 4)));
  const retryDelayMs = Math.max(0, Math.floor(opts.retryDelayMs ?? 80));
  const existsFn = opts.fsOps?.existsSync ?? fs.existsSync;
  const lstatFn = opts.fsOps?.lstatSync ?? fs.lstatSync;
  const unlinkFn = opts.fsOps?.unlinkSync ?? fs.unlinkSync;
  const writeFn = opts.fsOps?.writeFileSync ?? ((p, d, enc) => fs.writeFileSync(p, d, enc));
  const sleepFn =
    opts.fsOps?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let attempts = 0;
  let lastErr: unknown = null;

  for (let i = 0; i < maxAttempts; i += 1) {
    attempts += 1;
    if (!existsFn(markerPath)) {
      return { outcome: 'removed', attempts };
    }
    try {
      const st = lstatFn(markerPath);
      if (st.isSymbolicLink() || st.isDirectory()) {
        const msg = '更新事务标记路径异常（符号链接或目录），已拒绝删除';
        opts.onWarn?.(`⚠️ ${msg}`);
        return { outcome: 'failed', attempts, error: msg };
      }
      unlinkFn(markerPath);
      if (!existsFn(markerPath)) {
        return { outcome: 'removed', attempts };
      }
      lastErr = new Error('删除后标记文件仍存在');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code || '';
      if (code === 'ENOENT') {
        return { outcome: 'removed', attempts };
      }
      lastErr = err;
      if (!TRANSIENT_UNLINK_ERROR_CODES.has(code) && i + 1 < maxAttempts) {
        // Non-transient error: break early and try completed fallback
        break;
      }
    }
    if (i + 1 < maxAttempts && retryDelayMs > 0) {
      await sleepFn(retryDelayMs);
    }
  }

  const removeDetail = lastErr instanceof Error ? lastErr.message : String(lastErr || '未知错误');
  if (opts.writeCompletedFallback === false) {
    opts.onWarn?.(`⚠️ 清理已完成更新标记文件失败（${removeDetail}）`);
    return { outcome: 'failed', attempts, error: removeDetail };
  }

  opts.onWarn?.(
    `⚠️ 清理更新事务标记文件失败（${removeDetail}），尝试标记为 completed 以避免重复提示更新...`
  );
  try {
    writeFn(
      markerPath,
      JSON.stringify(
        {
          status: 'completed',
          completedAt: new Date().toISOString(),
          targetCommit: opts.targetCommit,
          targetVersion: opts.targetVersion,
          installMode: opts.installMode,
        } satisfies PendingUpdateMarker,
        null,
        2
      ),
      'utf8'
    );
    return { outcome: 'marked_completed', attempts };
  } catch (markErr) {
    const markDetail = markErr instanceof Error ? markErr.message : String(markErr);
    opts.onWarn?.(
      `⚠️ 更新已完成，但无法清理或更新 .codeup-update-pending.json（${markDetail}）；若下次检查重复提示同版本更新，可手动删除该文件。`
    );
    return { outcome: 'failed', attempts, error: markDetail };
  }
}

/**
 * Pure strict pending-retry evaluator shared by `checkForUpdates()` and unit tests.
 * - Corrupted/missing markers or markers without a valid 40-char `targetCommit` NEVER force updates.
 * - Same-version recovery requires exact `targetCommit` match (and `targetVersion` match if recorded).
 * - Downgrade targets are NEVER allowed.
 */
export function computePendingRetryAllowsUpdate(input: {
  pendingMarker: PendingUpdateMarker | null;
  currentVersion: string;
  latestVersion: string;
  latestCommit: string;
  isDowngradeTarget: boolean;
}): boolean {
  const { pendingMarker, currentVersion, latestVersion, latestCommit, isDowngradeTarget } = input;
  if (!pendingMarker || isDowngradeTarget || pendingMarker.status === 'completed') return false;
  const pendingCommit =
    typeof pendingMarker.targetCommit === 'string' ? pendingMarker.targetCommit.trim() : '';
  if (!SHA40_RE.test(pendingCommit) || !SHA40_RE.test((latestCommit || '').trim())) {
    return false;
  }
  const cmp = compareSemver(latestVersion, currentVersion);
  if (cmp < 0) return false;
  if (cmp > 0) return true;
  // Same-version retry: strictly require exact commit match; if `targetVersion` property is present at all,
  // it MUST be a non-empty string matching `latestVersion` (reject non-string / blank / mismatched values).
  if (pendingCommit.toLowerCase() !== latestCommit.trim().toLowerCase()) {
    return false;
  }
  if (
    Object.prototype.hasOwnProperty.call(pendingMarker, 'targetVersion') &&
    pendingMarker.targetVersion !== undefined
  ) {
    if (
      typeof pendingMarker.targetVersion !== 'string' ||
      !pendingMarker.targetVersion.trim() ||
      pendingMarker.targetVersion.trim() !== latestVersion.trim()
    ) {
      return false;
    }
  }
  return true;
}

export interface AtomicUpdateTargetResolution {
  latestCommit: string;
  latestVersion: string;
  latestCommitMessage: string;
  latestCommitDate: string;
  targetFromManifest: boolean;
  prebuiltReady: boolean;
  isDowngradeTarget: boolean;
}

const SHA40_RE = /^[0-9a-f]{40}$/i;

/**
 * Strictly parses a real GitHub Git remote URL via exact raw syntax matching BEFORE normalization:
 * - `https://github.com/<owner>/<repo>(.git)` (HTTPS only, NO port including `:443`, NO credentials/query/hash/backslashes)
 * - `ssh://git@github.com[:22]/<owner>/<repo>(.git)` (case-sensitive `git@`, optional `:22` only, NO password/query/hash)
 * - `git@github.com:<owner>/<repo>(.git)` (case-sensitive `git@`)
 * Rejects HTTP, bare `owner/repo` shorthand, spoofed hosts (`evil-github.com`), path-embedded
 * `github.com`, any HTTPS port (`:443`/`:8443`), custom SSH ports, wrong SSH user/case, and extra segments.
 */
export function parseStrictGithubRemoteRepo(rawUrl?: string): string {
  const s = (rawUrl || '').trim();
  if (!s) return '';
  let owner = '';
  let repoName = '';
  const httpsMatch = s.match(
    /^https:\/\/github\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/
  );
  if (httpsMatch) {
    owner = httpsMatch[1];
    repoName = httpsMatch[2];
  } else {
    const sshUrlMatch = s.match(
      /^ssh:\/\/git@github\.com(?::22)?\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/
    );
    if (sshUrlMatch) {
      owner = sshUrlMatch[1];
      repoName = sshUrlMatch[2];
    } else {
      const scpMatch = s.match(
        /^git@github\.com:([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/
      );
      if (scpMatch) {
        owner = scpMatch[1];
        repoName = scpMatch[2];
      }
    }
  }
  if (!owner || !repoName || owner === '.' || owner === '..' || repoName === '.' || repoName === '..') {
    return '';
  }
  const repo = `${owner}/${repoName}`;
  return SAFE_GITHUB_REPO_RE.test(repo) ? repo : '';
}

/**
 * Verifies local Git `origin` strictly resolves to the expected GitHub `owner/repo` BEFORE
 * any Git remote network call (`ls-remote` or `fetch`) is permitted.
 */
export function verifyGitOriginMatchesTargetRepo(
  originUrl: string,
  targetGithubRepo: string
): string {
  const originRepo = parseStrictGithubRemoteRepo(originUrl);
  if (!originRepo || !targetGithubRepo || originRepo.toLowerCase() !== targetGithubRepo.toLowerCase()) {
    throw new Error(
      `安全拦截：本地 Git origin（${originRepo || '未知或非受信任 GitHub 地址'}）与更新源配置（${targetGithubRepo || '未配置'}）不一致，已中止操作。`
    );
  }
  return originRepo;
}

/**
 * Pure atomic target resolver shared by `checkForUpdates()` and unit tests.
 * Guarantees that `(latestCommit, latestVersion, prebuiltReady)` ALWAYS come from one coherent
 * commit/release target:
 * - Non-empty invalid Commit API SHA throws IMMEDIATELY (never masked by Manifest fallback).
 * - Fixed SHA targets NEVER fall back to floating branch `package.json` (must use pinned SHA
 *   `package.json` or an exact same-SHA manifest).
 * - Manifest fallback aborts whenever floating `rawBranchPkgVersion > manifest.version`.
 */
export function resolveCoherentUpdateTarget(input: {
  currentVersion: string;
  commitApiSha?: string;
  commitApiMessage?: string;
  commitApiDate?: string;
  lsRemoteSha?: string;
  pinnedPkgVersion?: string;
  rawBranchPkgVersion?: string;
  manifest?: PrebuiltReleaseManifest | null;
  commitApiErrorMessage?: string;
}): AtomicUpdateTargetResolution {
  const currentVersion = (input.currentVersion || '0.0.0').trim();
  const rawCommitApiSha = (input.commitApiSha || '').trim();
  const commitApiSha = SHA40_RE.test(rawCommitApiSha) ? rawCommitApiSha : '';
  // Reject malformed non-empty Commit API SHA immediately BEFORE any fallback branch (R3-03)
  if (rawCommitApiSha && !commitApiSha) {
    throw new Error('远端返回的提交 SHA 格式无效，无法确认更新目标');
  }
  const rawLsRemoteSha = (input.lsRemoteSha || '').trim();
  const lsRemoteSha = SHA40_RE.test(rawLsRemoteSha) ? rawLsRemoteSha : '';
  const pinnedPkgVersion = (input.pinnedPkgVersion || '').trim();
  const rawBranchPkgVersion = (input.rawBranchPkgVersion || '').trim();
  const parsedManifest = input.manifest || null;

  let latestCommit = '';
  let latestVersion = '';
  let latestCommitMessage = (input.commitApiMessage || '').split(/\r?\n/, 1)[0].trim();
  let latestCommitDate = input.commitApiDate || '';
  let targetFromManifest = false;

  const resolveFixedShaVersion = (sha: string): string => {
    if (pinnedPkgVersion) return pinnedPkgVersion;
    const mSha = (parsedManifest?.commitSha || '').trim();
    const mVer = (parsedManifest?.version || '').trim();
    if (mSha && mSha.toLowerCase() === sha.toLowerCase() && mVer) {
      return mVer;
    }
    return '';
  };

  if (commitApiSha) {
    latestCommit = commitApiSha;
    latestVersion = resolveFixedShaVersion(latestCommit);
    if (!latestVersion) {
      throw new Error(
        `无法确认目标提交 ${latestCommit.slice(0, 7)} 对应的版本号（固定提交 package.json 获取失败），为防止版本与提交错配已暂停更新，请稍后重试`
      );
    }
  } else if (lsRemoteSha) {
    latestCommit = lsRemoteSha;
    latestVersion = resolveFixedShaVersion(latestCommit);
    if (
      parsedManifest &&
      (parsedManifest.commitSha || '').trim().toLowerCase() === latestCommit.toLowerCase()
    ) {
      if (!latestCommitMessage && parsedManifest.commitMessage) {
        latestCommitMessage = String(parsedManifest.commitMessage).split(/\r?\n/, 1)[0].trim();
      }
      if (!latestCommitDate && parsedManifest.commitDate) {
        latestCommitDate = String(parsedManifest.commitDate);
      }
    }
    if (!latestVersion) {
      throw new Error(
        `无法确认目标提交 ${latestCommit.slice(0, 7)} 对应的版本号（固定提交 package.json 获取失败），为防止版本与提交错配已暂停更新，请稍后重试`
      );
    }
  } else if (parsedManifest) {
    const manifestSha = (parsedManifest.commitSha || '').trim();
    const manifestVer = (parsedManifest.version || '').trim();
    if (SHA40_RE.test(manifestSha) && manifestVer) {
      if (rawBranchPkgVersion && compareSemver(rawBranchPkgVersion, manifestVer) > 0) {
        throw new Error(
          `GitHub API 触发限流，检测到新版本 v${rawBranchPkgVersion}，但最新预编译发布清单仍为 v${manifestVer}；为防止版本错配或降级已暂停更新，请稍后重试或配置 GITHUB_TOKEN`
        );
      }
      targetFromManifest = true;
      latestCommit = manifestSha;
      latestVersion = manifestVer;
      latestCommitMessage = String(parsedManifest.commitMessage || '').split(/\r?\n/, 1)[0].trim();
      latestCommitDate = String(parsedManifest.commitDate || '');
    }
  }

  if (!latestCommit) {
    const rawErrMsg = redactGithubToken(input.commitApiErrorMessage || '');
    if (rawErrMsg && isRateLimitedErrorMessage(rawErrMsg)) {
      throw new Error(
        `GitHub API 触发匿名限流（60次/小时），且无法确认目标提交版本，请稍后重试或设置环境变量 GITHUB_TOKEN（${rawErrMsg}）`
      );
    }
    throw new Error(rawErrMsg || '无法确认远端最新提交信息');
  }

  let prebuiltReady = false;
  if (parsedManifest) {
    const mSha = (parsedManifest.commitSha || '').trim();
    const mHash = (parsedManifest.sha256 || '').trim().toLowerCase();
    const mAsset = (parsedManifest.assetName || '').trim();
    const mVer = (parsedManifest.version || '').trim();
    const manifestVersionMatches = !mVer || mVer === latestVersion;
    if (
      mSha &&
      mSha.toLowerCase() === latestCommit.toLowerCase() &&
      manifestVersionMatches &&
      /^[a-f0-9]{64}$/.test(mHash) &&
      /^[a-zA-Z0-9._-]+\.zip$/.test(mAsset)
    ) {
      prebuiltReady = true;
    }
  }

  return {
    latestCommit,
    latestVersion,
    latestCommitMessage,
    latestCommitDate,
    targetFromManifest,
    prebuiltReady,
    isDowngradeTarget: compareSemver(latestVersion, currentVersion) < 0,
  };
}

/**
 * Unified server-side update admission gate shared by `startApplyUpdate()` and unit tests.
 * Refuses unconfigured/errored checks, invalid SHAs, downgrade targets, and no-op up-to-date targets.
 */
export function validateUpdateApplyEligibility(check: UpdateCheckResult): void {
  if (!check.configured) {
    throw Object.assign(new Error('当前未配置 GitHub 更新源仓库，请先配置仓库后再试。'), {
      status: 400,
    });
  }
  if (check.error) {
    throw Object.assign(new Error(redactGithubToken(check.error)), { status: 502 });
  }
  if (!check.latestCommit || !SHA40_RE.test(check.latestCommit.trim())) {
    throw Object.assign(
      new Error('更新校验失败：未获取到有效的 40 位目标提交 SHA，已拒绝执行更新。'),
      { status: 409 }
    );
  }
  if (
    check.isDowngradeTarget ||
    compareSemver(check.latestVersion || '0.0.0', check.currentVersion || '0.0.0') < 0
  ) {
    throw Object.assign(
      new Error(
        `安全拦截：拒绝执行降级更新（目标版本 v${check.latestVersion} 低于当前版本 v${check.currentVersion}）。`
      ),
      { status: 409 }
    );
  }
  if (!check.hasUpdate) {
    throw Object.assign(
      new Error(`当前已是最新版本（v${check.currentVersion}），无需重复执行更新。`),
      { status: 409 }
    );
  }
}

/**
 * Verifies an extracted update package's `package.json` version matches the checked target version
 * and never downgrades the currently installed version.
 */
export function verifyExtractedPackageVersion(
  rootDir: string,
  expectedVersion: string,
  currentVersion: string
): void {
  const pkgPath = path.join(rootDir, 'package.json');
  let extractedVersion = '';
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    extractedVersion = typeof parsed.version === 'string' ? parsed.version : '';
  } catch {
    throw new UpdaterSecurityError('更新包校验失败：无法读取或解析解压后的 package.json');
  }
  if (!extractedVersion || !isStrictPackageSemver(extractedVersion)) {
    throw new UpdaterSecurityError(
      `更新包校验失败：解压后的 package.json 版本号无效（${extractedVersion || '空'}）`
    );
  }
  if (compareSemver(extractedVersion, currentVersion) < 0) {
    throw new UpdaterSecurityError(
      `安全拦截：更新包实际版本 v${extractedVersion} 低于当前版本 v${currentVersion}，已拒绝降级覆盖`
    );
  }
  if (expectedVersion && extractedVersion !== expectedVersion.trim()) {
    throw new UpdaterSecurityError(
      `安全拦截：更新包实际版本 v${extractedVersion} 与预期目标版本 v${expectedVersion} 不一致，已中止覆盖`
    );
  }
}

/**
 * Verifies the actual `package.json` inside a fetched Git commit BEFORE fast-forward merging,
 * ensuring HEAD and working tree remain completely untouched on version mismatch or downgrade.
 */
export function verifyGitCommitPackageVersion(
  repoDir: string,
  commitSha: string,
  expectedVersion: string,
  currentVersion: string
): void {
  const res = spawnSync('git', ['show', `${commitSha}:package.json`], {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5_000,
    env: getUpdaterChildEnv(),
  });
  if (res.status !== 0 || !res.stdout) {
    throw new UpdaterSecurityError(
      `更新校验失败：无法读取目标提交 ${commitSha.slice(0, 7)} 中的 package.json，已中止合并`
    );
  }
  let commitVersion = '';
  try {
    const parsed = JSON.parse(res.stdout) as { version?: unknown };
    commitVersion = typeof parsed.version === 'string' ? parsed.version : '';
  } catch {
    throw new UpdaterSecurityError(
      `更新校验失败：目标提交 ${commitSha.slice(0, 7)} 中的 package.json 格式无效，已中止合并`
    );
  }
  if (!commitVersion || !isStrictPackageSemver(commitVersion)) {
    throw new UpdaterSecurityError(
      `更新校验失败：目标提交 ${commitSha.slice(0, 7)} 的 package.json 版本号无效（${commitVersion || '空'}）`
    );
  }
  if (compareSemver(commitVersion, currentVersion) < 0) {
    throw new UpdaterSecurityError(
      `安全拦截：目标提交 ${commitSha.slice(0, 7)} 的实际版本 v${commitVersion} 低于当前版本 v${currentVersion}，已拒绝合并`
    );
  }
  if (expectedVersion && commitVersion !== expectedVersion.trim()) {
    throw new UpdaterSecurityError(
      `安全拦截：目标提交 ${commitSha.slice(0, 7)} 的实际版本 v${commitVersion} 与预期目标版本 v${expectedVersion} 不一致，已中止合并`
    );
  }
}

const STRICT_RAW_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function hasValidPrereleaseIdents(preStr: string | undefined): boolean {
  if (!preStr) return true;
  for (const ident of preStr.split('.')) {
    if (/^\d+$/.test(ident) && ident.length > 1 && ident.startsWith('0')) {
      return false;
    }
  }
  return true;
}

/**
 * Strict SemVer 2.0.0 validation for `package.json.version`: rejects `v` prefixes and whitespace.
 */
export function isStrictPackageSemver(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const m = raw.match(STRICT_RAW_SEMVER_RE);
  return Boolean(m && hasValidPrereleaseIdents(m[4]));
}

/**
 * Tag-compatible SemVer 2.0.0 validation (allows optional leading `v` for Git release tags).
 */
export function isValidSemver(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().replace(/^v/i, '');
  return isStrictPackageSemver(normalized);
}

function parseSemverStrict(raw: string): { core: [bigint, bigint, bigint]; prerelease: string[] } | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/^v/i, '');
  const m = normalized.match(STRICT_RAW_SEMVER_RE);
  if (!m || !hasValidPrereleaseIdents(m[4])) return null;
  return {
    core: [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])],
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverStrict(a);
  const pb = parseSemverStrict(b);
  if (!pa || !pb) {
    // Fallback for malformed inputs: never equate invalid string with valid SemVer
    if (!pa && !pb) return (a || '').trim().localeCompare((b || '').trim());
    return pa ? 1 : -1;
  }
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] > pb.core[i] ? 1 : -1;
  }
  // SemVer 2.0.0: a version without pre-release has higher precedence than one with pre-release
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const maxPre = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxPre; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const numA = /^\d+$/.test(ia);
    const numB = /^\d+$/.test(ib);
    if (numA && numB) {
      const ba = BigInt(ia);
      const bb = BigInt(ib);
      if (ba !== bb) return ba > bb ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

function resolveCurlExe(): string {
  if (process.platform === 'win32') {
    const sysCurl = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'curl.exe');
    if (fs.existsSync(sysCurl)) return sysCurl;
    return 'curl.exe';
  }
  return 'curl';
}

export function getUpdaterChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...resolveSystemProxyEnv(baseEnv),
  };
  // Case-insensitively strip GitHub auth tokens from ALL updater child process environments
  // (git/curl/pnpm/npm/lifecycle scripts); HTTP GitHub API auth is sent strictly via
  // in-process fetch header or curl stdin (`-K -`).
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(merged)) {
    if (/^(?:github_token|gh_token)$/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

export function createLineBufferedLogSink(
  onLine: (line: string) => void,
  transformLine?: (line: string) => string
): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let pending = '';
  const emit = (rawLine: string) => {
    const transformed = transformLine ? transformLine(rawLine) : rawLine;
    const clean = transformed.trim();
    if (clean) onLine(clean);
  };
  return {
    push(chunk: string) {
      if (!chunk) return;
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) {
        emit(line);
      }
      // Redact BEFORE slicing unbounded single-line output so a secret spanning the 8KB boundary is never leaked!
      if (pending.length > 8_192) {
        const safePending = transformLine ? transformLine(pending) : pending;
        if (safePending.length > 8_192) {
          const flushed = safePending.slice(0, safePending.length - 512);
          pending = safePending.slice(-512);
          emit(flushed);
        } else {
          pending = safePending;
        }
      }
    },
    flush() {
      const rest = pending;
      pending = '';
      if (rest) emit(rest);
    },
  };
}

function resolveGithubAuthToken(): string {
  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  return token && !/[\r\n]/.test(token) ? token : '';
}

export function redactGithubToken(text: string): string {
  if (!text) return '';
  let out = text.replace(/(Authorization\s*:\s*Bearer\s+)[^\s"'`]+/gi, '$1[REDACTED]');
  const token = resolveGithubAuthToken();
  if (token) {
    out = out.split(token).join('[REDACTED]');
  }
  return out;
}

function isRateLimitedErrorMessage(msg: string): boolean {
  return /\b(?:403|429)\b|rate limit/i.test(msg);
}

function runCurlTextViaStdinConfig(
  curl: string,
  url: string,
  accept: string,
  ghToken: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      '-fsSL',
      '--connect-timeout',
      '10',
      '--max-time',
      '20',
      '-H',
      `Accept: ${accept}`,
      '-H',
      'User-Agent: codeup-auto-updater',
    ];
    if (ghToken) {
      // Pass Authorization via stdin config (`-K -`) so the token NEVER appears in OS argv or error messages
      args.push('-K', '-');
    }
    args.push(url);
    const child = spawn(curl, args, {
      windowsHide: true,
      env: getUpdaterChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChildProcessTree(child);
      reject(new Error('网络请求超时（curl）'));
    }, 25_000);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(redactGithubToken(err.message || 'curl 启动失败')));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(redactGithubToken(stderr.trim() || `curl 退出码 ${code ?? 1}`)));
      }
    });
    child.stdin?.on('error', () => {
      // ignore EPIPE if curl exits before reading stdin config
    });
    if (ghToken) {
      const escapedToken = ghToken.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      child.stdin?.end(`header = "Authorization: Bearer ${escapedToken}"\n`);
    } else {
      child.stdin?.end();
    }
  });
}

async function fetchTextDirect(url: string, accept: string, ghToken: string): Promise<string> {
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': 'codeup-auto-updater',
  };
  if (ghToken) {
    headers.Authorization = `Bearer ${ghToken}`;
  }
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    const rateHint =
      (res.status === 403 || res.status === 429) && remaining === '0'
        ? '（GitHub API 匿名限流已耗尽）'
        : '';
    throw new Error(`HTTP ${res.status} ${res.statusText}${rateHint}`);
  }
  return await res.text();
}

export async function httpGetText(
  url: string,
  accept = 'application/vnd.github+json',
  opts?: {
    /** Optional test-only curl fallback injection (defaults to `runCurlTextViaStdinConfig`). */
    curlTextFn?: (url: string, accept: string, ghToken: string) => Promise<string>;
  }
): Promise<string> {
  const curl = resolveCurlExe();
  const runCurl = opts?.curlTextFn
    ? (u: string, a: string, t: string) => opts.curlTextFn!(u, a, t)
    : (u: string, a: string, t: string) => runCurlTextViaStdinConfig(curl, u, a, t);
  const isGithubApi = /^https:\/\/api\.github\.com\//i.test(url);
  const ghToken = isGithubApi ? resolveGithubAuthToken() : '';

  // When a GitHub token is present, prefer in-process Node `fetch` FIRST so credentials never touch
  // external process arguments; fall back to curl with stdin `-K -` (still never in argv).
  if (ghToken) {
    try {
      return await fetchTextDirect(url, accept, ghToken);
    } catch (fetchErr) {
      try {
        return await runCurl(url, accept, ghToken);
      } catch (curlErr) {
        const fetchMsg = redactGithubToken(fetchErr instanceof Error ? fetchErr.message : String(fetchErr));
        const curlMsg = redactGithubToken(curlErr instanceof Error ? curlErr.message : String(curlErr));
        throw new Error(isRateLimitedErrorMessage(fetchMsg) ? fetchMsg : curlMsg || fetchMsg || '网络请求失败');
      }
    }
  }

  try {
    return await runCurl(url, accept, '');
  } catch (curlErr) {
    try {
      return await fetchTextDirect(url, accept, '');
    } catch (fetchErr) {
      const fetchMsg = redactGithubToken(fetchErr instanceof Error ? fetchErr.message : String(fetchErr));
      const curlMsg = redactGithubToken(curlErr instanceof Error ? curlErr.message : String(curlErr));
      throw new Error(isRateLimitedErrorMessage(fetchMsg) ? fetchMsg : curlMsg || fetchMsg || '网络请求失败');
    }
  }
}

export const MAX_UPDATE_PACKAGE_BYTES = 512 * 1024 * 1024;

export async function streamResponseToFileWithCap(
  res: Response,
  destFile: string,
  opts?: { maxBytes?: number; expectedSizeBytes?: number }
): Promise<number> {
  const maxBytes = Math.max(1, opts?.maxBytes ?? MAX_UPDATE_PACKAGE_BYTES);
  const expectedSizeBytes =
    opts?.expectedSizeBytes && opts.expectedSizeBytes > 0 ? opts.expectedSizeBytes : 0;
  if (expectedSizeBytes > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`更新包声明体积超过上限（${Math.round(maxBytes / 1024 / 1024)} MB），已拒绝下载`);
  }
  const declaredLen = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`更新包体积超过上限（${Math.round(maxBytes / 1024 / 1024)} MB），已中止下载`);
  }

  let totalBytes = 0;
  let fd: number | null = null;
  let failed = false;
  try {
    fd = fs.openSync(destFile, 'w');
    if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => {});
              throw new Error(
                `更新包下载体积超过上限（${Math.round(maxBytes / 1024 / 1024)} MB），已中止下载`
              );
            }
            const chunkBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            fs.writeSync(fd, chunkBuf);
          }
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const arr = await res.arrayBuffer();
      if (arr.byteLength > maxBytes) {
        throw new Error(
          `更新包下载体积超过上限（${Math.round(maxBytes / 1024 / 1024)} MB），已中止下载`
        );
      }
      totalBytes = arr.byteLength;
      if (totalBytes > 0) {
        fs.writeSync(fd, Buffer.from(arr));
      }
    }
    if (totalBytes === 0) {
      throw new Error('下载的更新包为空');
    }
    if (expectedSizeBytes > 0 && totalBytes !== expectedSizeBytes) {
      throw new Error(
        `下载的更新包大小与清单不一致（期望 ${expectedSizeBytes} B，实际 ${totalBytes} B）`
      );
    }
    return totalBytes;
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (failed) {
      try {
        fs.rmSync(destFile, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

async function httpDownloadFile(
  url: string,
  destFile: string,
  expectedSizeBytes?: number
): Promise<void> {
  if (expectedSizeBytes && expectedSizeBytes > MAX_UPDATE_PACKAGE_BYTES) {
    throw new Error(
      `更新包声明体积超过上限（${Math.round(MAX_UPDATE_PACKAGE_BYTES / 1024 / 1024)} MB），已拒绝下载`
    );
  }
  const curl = resolveCurlExe();
  try {
    await execFileAsync(
      curl,
      [
        '-fsSL',
        '--connect-timeout',
        '15',
        '--max-time',
        '120',
        '--max-filesize',
        String(MAX_UPDATE_PACKAGE_BYTES),
        '-H',
        'User-Agent: codeup-auto-updater',
        '-o',
        destFile,
        url,
      ],
      {
        timeout: 130_000,
        windowsHide: true,
        env: getUpdaterChildEnv(),
      }
    );
    if (!fs.existsSync(destFile)) {
      throw new Error('下载的更新包为空');
    }
    const downloadedSize = fs.statSync(destFile).size;
    if (downloadedSize === 0) {
      fs.rmSync(destFile, { force: true });
      throw new Error('下载的更新包为空');
    }
    if (downloadedSize > MAX_UPDATE_PACKAGE_BYTES) {
      fs.rmSync(destFile, { force: true });
      throw new Error(
        `更新包下载体积超过上限（${Math.round(MAX_UPDATE_PACKAGE_BYTES / 1024 / 1024)} MB），已中止下载`
      );
    }
    if (expectedSizeBytes && expectedSizeBytes > 0 && downloadedSize !== expectedSizeBytes) {
      fs.rmSync(destFile, { force: true });
      throw new Error(
        `下载的更新包大小与清单不一致（期望 ${expectedSizeBytes} B，实际 ${downloadedSize} B）`
      );
    }
  } catch (curlErr) {
    try {
      fs.rmSync(destFile, { force: true });
    } catch {
      // ignore
    }
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'codeup-auto-updater' },
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      await streamResponseToFileWithCap(res, destFile, {
        maxBytes: MAX_UPDATE_PACKAGE_BYTES,
        expectedSizeBytes,
      });
    } catch (fallbackErr) {
      const curlMsg =
        curlErr instanceof Error
          ? ((curlErr as { stderr?: string }).stderr || curlErr.message).trim()
          : String(curlErr);
      const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      throw new Error(`下载更新包失败：${fallbackMsg || curlMsg}`);
    }
  }
}

export function getLocalInstallInfo(): {
  githubRepo: string;
  branch: string;
  installMode: 'git' | 'archive';
  currentVersion: string;
  currentCommit: string;
  currentCommitShort: string;
  canAutoRestart: boolean;
} {
  const pkg = readRootPkgJson();
  const releaseMeta = readReleaseMeta();
  const isGit = fs.existsSync(path.join(ROOT_DIR, '.git'));

  const repoFromOrigin = isGit ? parseStrictGithubRemoteRepo(runGitSyncQuiet(['remote', 'get-url', 'origin'])) : '';
  const repoFromPkg =
    parseGithubRepoFromUrl(pkg.update?.githubRepo) ||
    parseGithubRepoFromUrl(typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url);
  const repoFromEnv = parseGithubRepoFromUrl(process.env.CODEUP_UPDATE_REPO);
  const repoFromMeta = parseGithubRepoFromUrl(releaseMeta.githubRepo);

  const githubRepo = repoFromEnv || repoFromPkg || repoFromOrigin || repoFromMeta || '';

  const gitBranch = isGit ? runGitSyncQuiet(['rev-parse', '--abbrev-ref', 'HEAD']) : '';
  const rawBranch =
    (process.env.CODEUP_UPDATE_BRANCH || '').trim() ||
    (pkg.update?.branch || '').trim() ||
    (gitBranch && gitBranch !== 'HEAD' ? gitBranch : '') ||
    (releaseMeta.branch || '').trim() ||
    'main';
  const branch = SAFE_BRANCH_RE.test(rawBranch) && !rawBranch.includes('..') ? rawBranch : 'main';

  const currentVersion = (pkg.version || releaseMeta.version || '0.1.0').trim();
  const currentCommit = isGit
    ? runGitSyncQuiet(['rev-parse', 'HEAD'])
    : (releaseMeta.commitSha || '').trim();

  return {
    githubRepo,
    branch,
    installMode: isGit ? 'git' : 'archive',
    currentVersion,
    currentCommit,
    currentCommitShort: currentCommit ? currentCommit.slice(0, 7) : '',
    canAutoRestart: process.env.CODEUP_MANAGED_BY_STARTER === '1',
  };
}

export async function checkForUpdates(force = false): Promise<UpdateCheckResult> {
  if (!force && cachedCheck && !cachedCheck.error && Date.now() - cachedCheck.checkedAt < 5 * 60_000) {
    return cachedCheck;
  }
  if (!force && inFlightCheck) {
    return inFlightCheck;
  }

  const runCheck = async (): Promise<UpdateCheckResult> => {
    const local = getLocalInstallInfo();
    const baseResult: UpdateCheckResult = {
      configured: Boolean(local.githubRepo),
      githubRepo: local.githubRepo,
      branch: local.branch,
      repoUrl: local.githubRepo ? `https://github.com/${local.githubRepo}` : '',
      releasesUrl: local.githubRepo ? `https://github.com/${local.githubRepo}/releases` : '',
      installMode: local.installMode,
      canAutoRestart: local.canAutoRestart,
      prebuiltReady: false,
      prebuiltUrl: '',
      prebuiltSha256: '',
      prebuiltSizeBytes: 0,
      currentVersion: local.currentVersion,
      currentCommit: local.currentCommit,
      currentCommitShort: local.currentCommitShort,
      latestVersion: local.currentVersion,
      latestCommit: local.currentCommit,
      latestCommitShort: local.currentCommitShort,
      latestCommitDate: '',
      latestCommitMessage: '',
      hasUpdate: false,
      aheadCount: 0,
      behindCount: 0,
      commits: [],
      checkedAt: Date.now(),
    };

    if (!local.githubRepo) {
      cachedCheck = baseResult;
      return baseResult;
    }

    try {
      const commitApiUrl = `https://api.github.com/repos/${local.githubRepo}/commits/${encodeURIComponent(local.branch)}`;
      const rawPkgUrl = `https://raw.githubusercontent.com/${local.githubRepo}/${encodeURIComponent(local.branch)}/package.json`;
      const latestReleaseApiUrl = `https://api.github.com/repos/${local.githubRepo}/releases/latest`;
      const floatingManifestUrl = `https://github.com/${local.githubRepo}/releases/latest/download/release-manifest.json`;

      let commitApiErr: unknown = null;
      const [commitRaw, pkgRaw, latestReleaseRaw] = await Promise.all([
        httpGetText(commitApiUrl).catch((err) => {
          commitApiErr = err;
          return '';
        }),
        httpGetText(rawPkgUrl, 'application/json').catch(() => ''),
        httpGetText(latestReleaseApiUrl).catch(() => ''),
      ]);

      // Resolve pinned asset URLs from one atomic GitHub Release tag so manifest & zip
      // can never come from two different releases during a concurrent tag/main publish.
      let pinnedReleaseTag = '';
      const pinnedAssetUrls = new Map<string, string>();
      if (latestReleaseRaw) {
        try {
          const relJson = JSON.parse(latestReleaseRaw) as {
            tag_name?: string;
            assets?: Array<{ name?: string; browser_download_url?: string }>;
          };
          pinnedReleaseTag = (relJson.tag_name || '').trim();
          for (const a of relJson.assets || []) {
            if (a?.name && a?.browser_download_url) {
              pinnedAssetUrls.set(a.name.trim(), a.browser_download_url.trim());
            }
          }
        } catch {
          // ignore malformed release metadata
        }
      }
      const manifestUrl = pinnedAssetUrls.get('release-manifest.json') || floatingManifestUrl;
      const manifestRaw = await httpGetText(manifestUrl, 'application/json').catch(() => '');

      let parsedManifest: PrebuiltReleaseManifest | null = null;
      if (manifestRaw) {
        try {
          parsedManifest = JSON.parse(manifestRaw) as PrebuiltReleaseManifest;
        } catch {
          parsedManifest = null;
        }
      }

      let commitJson: {
        sha?: string;
        html_url?: string;
        commit?: {
          message?: string;
          author?: { name?: string; date?: string };
        };
      } = {};
      if (commitRaw) {
        commitJson = JSON.parse(commitRaw);
      }

      const commitApiSha = (commitJson.sha || '').trim();
      const commitApiMessage = (commitJson.commit?.message || '').split(/\r?\n/, 1)[0].trim();
      const commitApiDate = commitJson.commit?.author?.date || '';
      const latestAuthor = commitJson.commit?.author?.name || '';

      let rawBranchPkgVersion = '';
      if (pkgRaw) {
        try {
          const remotePkg = JSON.parse(pkgRaw) as { version?: string };
          if (remotePkg.version) rawBranchPkgVersion = remotePkg.version.trim();
        } catch {
          // ignore malformed remote package.json
        }
      }

      const fetchPinnedPkgVersion = async (sha: string): Promise<string> => {
        if (!/^[0-9a-f]{40}$/i.test(sha)) return '';
        const pinnedUrl = `https://raw.githubusercontent.com/${local.githubRepo}/${sha}/package.json`;
        const raw = await httpGetText(pinnedUrl, 'application/json').catch(() => '');
        if (!raw) return '';
        try {
          const parsed = JSON.parse(raw) as { version?: string };
          return parsed.version ? parsed.version.trim() : '';
        } catch {
          return '';
        }
      };

      let lsRemoteSha = '';
      if (!commitApiSha && local.installMode === 'git') {
        // Strictly verify local `origin` belongs to `local.githubRepo` BEFORE making ANY Git remote network call (R4-03)
        const strictOriginRepo = parseStrictGithubRemoteRepo(
          runGitSyncQuiet(['remote', 'get-url', 'origin'])
        );
        if (strictOriginRepo && strictOriginRepo.toLowerCase() === local.githubRepo.toLowerCase()) {
          const lsRemoteOut = await runGitAsyncQuiet([
            'ls-remote',
            'origin',
            `refs/heads/${local.branch}`,
          ]);
          const firstToken = lsRemoteOut.split(/\s+/)[0]?.trim() || '';
          if (/^[0-9a-f]{40}$/i.test(firstToken)) {
            lsRemoteSha = firstToken;
          }
        }
      }
      const candidateShaForPinnedPkg = commitApiSha || lsRemoteSha;
      const pinnedPkgVersion = candidateShaForPinnedPkg
        ? await fetchPinnedPkgVersion(candidateShaForPinnedPkg)
        : '';

      const target = resolveCoherentUpdateTarget({
        currentVersion: local.currentVersion,
        commitApiSha,
        commitApiMessage,
        commitApiDate,
        lsRemoteSha,
        pinnedPkgVersion,
        rawBranchPkgVersion,
        manifest: parsedManifest,
        commitApiErrorMessage:
          commitApiErr instanceof Error ? commitApiErr.message : String(commitApiErr || ''),
      });

      const {
        latestCommit,
        latestVersion,
        latestCommitMessage,
        latestCommitDate,
        targetFromManifest,
        prebuiltReady,
        isDowngradeTarget,
      } = target;
      const latestCommitShort = latestCommit.slice(0, 7);

      let prebuiltUrl = '';
      let prebuiltSha256 = '';
      let prebuiltSizeBytes = 0;
      if (prebuiltReady && parsedManifest) {
        const mAsset = (parsedManifest.assetName || '').trim();
        prebuiltUrl =
          pinnedAssetUrls.get(mAsset) ||
          (pinnedReleaseTag
            ? `https://github.com/${local.githubRepo}/releases/download/${encodeURIComponent(pinnedReleaseTag)}/${encodeURIComponent(mAsset)}`
            : `https://github.com/${local.githubRepo}/releases/latest/download/${encodeURIComponent(mAsset)}`);
        prebuiltSha256 = (parsedManifest.sha256 || '').trim().toLowerCase();
        prebuiltSizeBytes = Number(parsedManifest.sizeBytes || 0);
      }

      let hasUpdate = false;
      let aheadCount = 0;
      let behindCount = 0;
      let commits: UpdateCommitItem[] = [];

      if (latestCommit && local.currentCommit) {
        if (latestCommit !== local.currentCommit && !(targetFromManifest && isDowngradeTarget)) {
          try {
            const cmpUrl = `https://api.github.com/repos/${local.githubRepo}/compare/${encodeURIComponent(local.currentCommit)}...${encodeURIComponent(latestCommit)}`;
            const cmpRaw = await httpGetText(cmpUrl);
            const cmpJson = JSON.parse(cmpRaw) as {
              status?: string;
              ahead_by?: number;
              behind_by?: number;
              commits?: Array<{
                sha?: string;
                html_url?: string;
                commit?: {
                  message?: string;
                  author?: { name?: string; date?: string };
                };
              }>;
            };
            // base=currentCommit, head=latestCommit: ahead_by means remote has new commits for user
            behindCount = Number(cmpJson.ahead_by || 0);
            aheadCount = Number(cmpJson.behind_by || 0);
            hasUpdate = behindCount > 0 && !isDowngradeTarget;
            if (Array.isArray(cmpJson.commits)) {
              commits = cmpJson.commits
                .slice(-20)
                .reverse()
                .map((c) => {
                  const sha = (c.sha || '').trim();
                  return {
                    sha,
                    shortSha: sha.slice(0, 7),
                    message: (c.commit?.message || '').split(/\r?\n/, 1)[0].trim(),
                    author: c.commit?.author?.name || '',
                    date: c.commit?.author?.date || '',
                    url: c.html_url || `https://github.com/${local.githubRepo}/commit/${sha}`,
                  };
                });
            }
          } catch {
            // Compare failed (e.g. commit not on remote history or rate limited) -> strict semver upgrade only (never downgrade!)
            hasUpdate = compareSemver(latestVersion, local.currentVersion) > 0;
            behindCount = hasUpdate ? 1 : 0;
            if (latestCommit) {
              commits = [
                {
                  sha: latestCommit,
                  shortSha: latestCommitShort,
                  message: latestCommitMessage,
                  author: latestAuthor,
                  date: latestCommitDate,
                  url: commitJson.html_url || `https://github.com/${local.githubRepo}/commit/${latestCommit}`,
                },
              ];
            }
          }
        }
      } else if (latestCommit) {
        // Legacy zip install without .codeup-release.json: compare semver (never downgrade!)
        const verCmp = compareSemver(latestVersion, local.currentVersion);
        hasUpdate = verCmp > 0 || (!local.currentCommit && verCmp >= 0);
        behindCount = hasUpdate ? 1 : 0;
        commits = [
          {
            sha: latestCommit,
            shortSha: latestCommitShort,
            message: latestCommitMessage,
            author: latestAuthor,
            date: latestCommitDate,
            url: commitJson.html_url || `https://github.com/${local.githubRepo}/commit/${latestCommit}`,
          },
        ];
      }

      const { pendingMarker } = await reconcilePendingMarkerOnUpdateCheck();
      const hasSafePendingRetry = computePendingRetryAllowsUpdate({
        pendingMarker,
        currentVersion: local.currentVersion,
        latestVersion,
        latestCommit,
        isDowngradeTarget,
      });
      if (hasSafePendingRetry) {
        hasUpdate = true;
      }

      const result: UpdateCheckResult = {
        ...baseResult,
        prebuiltReady,
        prebuiltUrl,
        prebuiltSha256,
        prebuiltSizeBytes,
        latestVersion,
        latestCommit,
        latestCommitShort,
        latestCommitDate,
        latestCommitMessage,
        hasUpdate,
        isDowngradeTarget,
        aheadCount,
        behindCount,
        commits,
        checkedAt: Date.now(),
      };
      cachedCheck = result;
      return result;
    } catch (err) {
      const msg = redactGithubToken(err instanceof Error ? err.message : String(err));
      const result: UpdateCheckResult = {
        ...baseResult,
        checkedAt: Date.now(),
        error: `检查 GitHub 更新失败：${msg}`,
      };
      return result;
    }
  };

  inFlightCheck = runCheck().finally(() => {
    inFlightCheck = null;
  });
  return inFlightCheck;
}

function hashDependencyManifests(): string {
  const hash = crypto.createHash('sha256');
  const files = [
    path.join(ROOT_DIR, 'package.json'),
    path.join(ROOT_DIR, 'pnpm-lock.yaml'),
    path.join(ROOT_DIR, 'server', 'package.json'),
    path.join(ROOT_DIR, 'web', 'package.json'),
  ];
  for (const f of files) {
    hash.update(f);
    if (fs.existsSync(f)) {
      try {
        const content = fs.readFileSync(f, 'utf8');
        if (f.endsWith('package.json')) {
          const parsed = JSON.parse(content) as Record<string, unknown>;
          hash.update(
            JSON.stringify({
              dependencies: parsed.dependencies || {},
              devDependencies: parsed.devDependencies || {},
            })
          );
        } else {
          hash.update(content);
        }
      } catch {
        hash.update('err');
      }
    }
  }
  return hash.digest('hex');
}

function runCommandStreaming(
  command: string,
  args: string[],
  options: { cwd: string; shell?: boolean; env?: NodeJS.ProcessEnv; timeoutMs?: number }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: Boolean(options.shell),
      detached: !isWin,
      windowsHide: shouldHideChildWindow(),
      env: options.env || getUpdaterChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const recentRedactedLines: string[] = [];
    let settled = false;
    let timedOut = false;
    let forceRejectTimer: NodeJS.Timeout | null = null;
    const recordRedactedLine = (safeLine: string) => {
      appendLog(safeLine);
      recentRedactedLines.push(safeLine.slice(-600));
      if (recentRedactedLines.length > 10) {
        recentRedactedLines.shift();
      }
    };
    const stdoutSink = createLineBufferedLogSink(recordRedactedLine, redactGithubToken);
    const stderrSink = createLineBufferedLogSink(recordRedactedLine, redactGithubToken);
    child.stdout.setEncoding('utf8').on('data', (text: string) => stdoutSink.push(text));
    child.stderr.setEncoding('utf8').on('data', (text: string) => stderrSink.push(text));

    const timeoutMsg = `命令超时（${Math.round((options.timeoutMs || 180_000) / 1000)}s）：${command} ${args.join(' ')}`;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      stdoutSink.flush();
      stderrSink.flush();
      clearTimeout(timer);
      if (forceRejectTimer) clearTimeout(forceRejectTimer);
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChildProcessTree(child);
      // Wait briefly for child process tree to exit before releasing the update lock
      forceRejectTimer = setTimeout(() => finish(new Error(timeoutMsg)), 3_000);
    }, options.timeoutMs || 180_000);

    child.on('error', (err) => {
      finish(new Error(redactGithubToken(err.message || String(err))));
    });
    child.on('close', (code) => {
      stdoutSink.flush();
      stderrSink.flush();
      if (timedOut) {
        finish(new Error(timeoutMsg));
      } else if (code === 0) {
        finish();
      } else {
        finish(
          new Error(`命令退出码 ${code}：${recentRedactedLines.slice(-3).join(' | ')}`)
        );
      }
    });
  });
}

function serverRuntimeDeps(): { manifest: string; missing: boolean } {
  const dir = path.join(ROOT_DIR, 'server');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const deps = pkg.dependencies || {};
    return {
      manifest: JSON.stringify(deps),
      missing: Object.keys(deps).some((name) =>
        !fs.existsSync(path.join(dir, 'node_modules', name, 'package.json'))
      ),
    };
  } catch {
    return { manifest: '', missing: true };
  }
}

function resolveNpmExec(): { command: string; prefixArgs: string[]; shell: boolean } {
  const nodeDir = path.dirname(process.execPath);
  const bundledCliCandidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const cliPath of bundledCliCandidates) {
    if (fs.existsSync(cliPath)) {
      return { command: process.execPath, prefixArgs: [cliPath], shell: false };
    }
  }
  const npmSpec = resolveCliSpawnSpec('npm');
  if (npmSpec) {
    return { command: npmSpec.command, prefixArgs: npmSpec.prefixArgs, shell: npmSpec.shell };
  }
  const isWin = process.platform === 'win32';
  return { command: isWin ? 'npm.cmd' : 'npm', prefixArgs: [], shell: isWin };
}

function resolvePnpmExec(): { command: string; prefixArgs: string[]; shell: boolean } {
  const pnpmSpec = resolveCliSpawnSpec('pnpm');
  if (pnpmSpec) {
    return { command: pnpmSpec.command, prefixArgs: pnpmSpec.prefixArgs, shell: pnpmSpec.shell };
  }
  const corepackSpec = resolveCliSpawnSpec('corepack');
  if (corepackSpec) {
    return {
      command: corepackSpec.command,
      prefixArgs: [...corepackSpec.prefixArgs, 'pnpm'],
      shell: corepackSpec.shell,
    };
  }
  const npxSpec = resolveCliSpawnSpec('npx');
  if (npxSpec) {
    return {
      command: npxSpec.command,
      prefixArgs: [...npxSpec.prefixArgs, '--yes', 'pnpm'],
      shell: npxSpec.shell,
    };
  }
  const isWin = process.platform === 'win32';
  return { command: isWin ? 'pnpm.cmd' : 'pnpm', prefixArgs: [], shell: isWin };
}

class UpdaterSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpdaterSecurityError';
  }
}

export function isPortableRuntimeInstall(rootDir = ROOT_DIR): boolean {
  return fs.existsSync(path.join(rootDir, '.runtime', 'node'));
}

function resolvePathBestEffortReal(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk upward until an existing ancestor is found so symlinks above non-existent files still resolve
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...tail);
      } catch {
        // continue upward
      }
    }
  }
}

function isSameOrNestedPath(childPath: string, parentPath: string): boolean {
  const rel = path.relative(
    normalizePathForCompare(parentPath),
    normalizePathForCompare(childPath)
  );
  // R2-P1-05: Only treat standalone `..` or `..<sep>` as parent traversal — never misclassify
  // legal directory names starting with two dots like `..runtime-data`!
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Pi P1-05: Refuse updater file sync/prune whenever configured `DATA_DIR` or `DB_PATH`
 * (including WAL/SHM/lock sidecars) overlaps with any directory/file the updater will write or prune.
 */
export function assertUpdaterProtectedPathsSafe(opts: {
  targetPaths: string[];
  dataDir?: string;
  dbPath?: string;
}): void {
  const dataDir = (opts.dataDir ?? DATA_DIR).trim();
  const dbPath = (opts.dbPath ?? DB_PATH).trim();
  const rawProtected = [
    dataDir,
    dbPath,
    dbPath ? `${dbPath}-wal` : '',
    dbPath ? `${dbPath}-shm` : '',
    dbPath ? `${dbPath}.instance.lock` : '',
  ].filter(Boolean);

  const protectedVariants = rawProtected.map((p) => ({
    display: p,
    lexical: path.resolve(p),
    real: resolvePathBestEffortReal(p),
  }));

  for (const rawTarget of opts.targetPaths) {
    if (!rawTarget) continue;
    const targetLex = path.resolve(rawTarget);
    const targetReal = resolvePathBestEffortReal(rawTarget);
    for (const prot of protectedVariants) {
      const overlaps =
        isSameOrNestedPath(prot.lexical, targetLex) ||
        isSameOrNestedPath(targetLex, prot.lexical) ||
        isSameOrNestedPath(prot.real, targetReal) ||
        isSameOrNestedPath(targetReal, prot.real);
      if (overlaps) {
        throw new UpdaterSecurityError(
          `安全护栏拦截：检测到数据目录或数据库路径（${prot.display}）与待更新路径（${rawTarget}）存在重叠，为防止覆盖或误删本地数据已中止更新。请将 CODEUP_DATA_DIR / CODEUP_DB_PATH 移至安装目录外或默认 .data 目录后重试。`
        );
      }
    }
  }
}

function assertSafeSyncTargetPath(targetPath: string, rootDir = ROOT_DIR): void {
  const realRoot = fs.realpathSync(rootDir);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(rootDir, resolved);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new UpdaterSecurityError(`安全护栏拦截：更新目标路径越出安装目录 (${resolved})`);
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = rootDir;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw new UpdaterSecurityError(
        `安全护栏拦截：无法校验更新目标路径 (${cursor})：${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (st.isSymbolicLink()) {
      throw new UpdaterSecurityError(
        `安全护栏拦截：安装目录内存在符号链接/目录联接 (${cursor})，已中止更新以避免修改外部文件`
      );
    }
    const realCursor = fs.realpathSync(cursor);
    const rootPrefix = realRoot + path.sep;
    const inside =
      process.platform === 'win32'
        ? realCursor.toLowerCase() === realRoot.toLowerCase() ||
          realCursor.toLowerCase().startsWith(rootPrefix.toLowerCase())
        : realCursor === realRoot || realCursor.startsWith(rootPrefix);
    if (!inside) {
      throw new UpdaterSecurityError(
        `安全护栏拦截：目标路径实际指向安装目录外 (${realCursor})，已中止更新`
      );
    }
  }
}

function assertDirectoryTreeNoSymlinks(dirPath: string, rootDir = ROOT_DIR): void {
  assertSafeSyncTargetPath(dirPath, rootDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw new UpdaterSecurityError(
      `安全护栏拦截：无法读取输出目录 (${dirPath})：${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!rootStat.isDirectory()) return;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const child = path.join(cur, entry.name);
      const st = fs.lstatSync(child);
      if (st.isSymbolicLink()) {
        throw new UpdaterSecurityError(
          `安全护栏拦截：构建输出目录内存在符号链接/目录联接 (${child})，已中止本地构建`
        );
      }
      if (st.isDirectory()) {
        stack.push(child);
      }
    }
  }
}

interface ArchiveRollbackJournal {
  backupRoot: string;
  seq: number;
  recordedTargets: Set<string>;
  ops: Array<
    | { kind: 'created_file'; dstPath: string }
    | { kind: 'created_dir'; dstPath: string }
    | { kind: 'restored_file'; dstPath: string; backupPath: string }
    | { kind: 'restored_dir'; dstPath: string; backupPath: string }
    | { kind: 'restored_symlink'; dstPath: string; linkTarget: string }
  >;
}

function lexicalPathKey(p: string): string {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function recordArchiveRollbackBeforeWrite(
  journal: ArchiveRollbackJournal | undefined,
  dstPath: string,
  opKind: 'write_file' | 'mkdir' | 'delete_entry'
): void {
  if (!journal) return;
  // R2-P1-08: Use lexical directory-entry path (NEVER `realpathSync`) as the dedup key so pruning
  // an obsolete symlink `old-start.mjs -> start.mjs` NEVER skips backing up the real `start.mjs`!
  const key = lexicalPathKey(dstPath);
  if (journal.recordedTargets.has(key)) return;
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(dstPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  journal.recordedTargets.add(key);
  if (!st) {
    if (opKind === 'mkdir') {
      journal.ops.push({ kind: 'created_dir', dstPath });
    } else if (opKind === 'write_file') {
      journal.ops.push({ kind: 'created_file', dstPath });
    }
    return;
  }
  if (opKind === 'mkdir') {
    // Existing directory untouched
    return;
  }
  const backupPath = path.join(journal.backupRoot, `entry-${++journal.seq}`);
  if (st.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(dstPath);
    journal.ops.push({ kind: 'restored_symlink', dstPath, linkTarget });
  } else if (st.isDirectory()) {
    fs.cpSync(dstPath, backupPath, { recursive: true, force: true, verbatimSymlinks: true });
    journal.ops.push({ kind: 'restored_dir', dstPath, backupPath });
  } else {
    fs.copyFileSync(dstPath, backupPath);
    journal.ops.push({ kind: 'restored_file', dstPath, backupPath });
  }
}

function replayArchiveRollbackJournal(journal: ArchiveRollbackJournal): string[] {
  const errors: string[] = [];
  for (const op of [...journal.ops].reverse()) {
    try {
      if (op.kind === 'created_file') {
        if (fs.existsSync(op.dstPath)) fs.rmSync(op.dstPath, { force: true });
      } else if (op.kind === 'created_dir') {
        if (fs.existsSync(op.dstPath)) {
          fs.rmSync(op.dstPath, { recursive: true, force: true });
        }
      } else if (op.kind === 'restored_file') {
        fs.mkdirSync(path.dirname(op.dstPath), { recursive: true });
        fs.copyFileSync(op.backupPath, op.dstPath);
      } else if (op.kind === 'restored_dir') {
        if (fs.existsSync(op.dstPath)) {
          fs.rmSync(op.dstPath, { recursive: true, force: true });
        }
        fs.mkdirSync(path.dirname(op.dstPath), { recursive: true });
        fs.cpSync(op.backupPath, op.dstPath, {
          recursive: true,
          force: true,
          verbatimSymlinks: true,
        });
      } else if (op.kind === 'restored_symlink') {
        if (fs.existsSync(op.dstPath)) fs.unlinkSync(op.dstPath);
        fs.symlinkSync(op.linkTarget, op.dstPath);
      }
    } catch (rbErr) {
      errors.push(`${op.dstPath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
    }
  }
  return errors;
}

function syncDirectoryTree(
  srcDir: string,
  dstDir: string,
  pruneStale: boolean,
  opts?: {
    rootDir?: string;
    dataDir?: string;
    dbPath?: string;
    journal?: ArchiveRollbackJournal;
    copyFileSyncImpl?: typeof fs.copyFileSync;
  }
): void {
  const rootDir = opts?.rootDir ?? ROOT_DIR;
  const copyFileFn = opts?.copyFileSyncImpl ?? fs.copyFileSync;
  assertSafeSyncTargetPath(dstDir, rootDir);
  assertUpdaterProtectedPathsSafe({
    targetPaths: [dstDir],
    dataDir: opts?.dataDir,
    dbPath: opts?.dbPath,
  });
  recordArchiveRollbackBeforeWrite(opts?.journal, dstDir, 'mkdir');
  fs.mkdirSync(dstDir, { recursive: true });
  assertSafeSyncTargetPath(dstDir, rootDir);
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((e) => e.name));

  if (pruneStale && fs.existsSync(dstDir)) {
    for (const existing of fs.readdirSync(dstDir, { withFileTypes: true })) {
      if (PROTECTED_NESTED_NAMES.has(existing.name)) continue;
      if (!srcNames.has(existing.name)) {
        const stalePath = path.join(dstDir, existing.name);
        if (existing.isSymbolicLink()) {
          recordArchiveRollbackBeforeWrite(opts?.journal, stalePath, 'delete_entry');
          fs.unlinkSync(stalePath);
        } else {
          assertSafeSyncTargetPath(stalePath, rootDir);
          assertUpdaterProtectedPathsSafe({
            targetPaths: [stalePath],
            dataDir: opts?.dataDir,
            dbPath: opts?.dbPath,
          });
          recordArchiveRollbackBeforeWrite(opts?.journal, stalePath, 'delete_entry');
          fs.rmSync(stalePath, { recursive: true, force: true });
        }
      }
    }
  }

  for (const entry of srcEntries) {
    if (PROTECTED_NESTED_NAMES.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      syncDirectoryTree(srcPath, dstPath, pruneStale, opts);
    } else if (entry.isFile()) {
      assertSafeSyncTargetPath(dstPath, rootDir);
      assertUpdaterProtectedPathsSafe({
        targetPaths: [dstPath],
        dataDir: opts?.dataDir,
        dbPath: opts?.dbPath,
      });
      recordArchiveRollbackBeforeWrite(opts?.journal, dstPath, 'write_file');
      copyFileFn(srcPath, dstPath);
      if (
        process.platform !== 'win32' &&
        (entry.name.endsWith('.command') || entry.name.endsWith('.sh'))
      ) {
        try {
          fs.chmodSync(dstPath, 0o755);
        } catch {
          // ignore chmod errors on exotic filesystems
        }
      }
    }
  }
}

function sleepSyncUpdater(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function renameSyncWithRetry(fromPath: string, toPath: string, renameFn = fs.renameSync): void {
  const retryCodes = new Set(['EBUSY', 'EPERM', 'EACCES']);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameFn(fromPath, toPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code || '';
      if (!retryCodes.has(code) || attempt === 3) {
        throw err;
      }
      sleepSyncUpdater(60 * (attempt + 1));
    }
  }
  throw lastErr;
}

/**
 * Backend P1-5: Stage new `dist` directories into sibling `.next-*` folders, then swap live
 * directories via `.bak-*` with automatic reverse rollback if any copy or rename fails.
 */
export function replaceDistDirectoriesWithRollback(
  pairs: Array<{ srcDir: string; dstDir: string; label?: string }>,
  opts?: {
    rootDir?: string;
    dataDir?: string;
    dbPath?: string;
    renameSyncImpl?: typeof fs.renameSync;
    /** Optional hook run AFTER all dist swaps succeed and BEFORE `.bak-*` backups are removed.
     * Throwing here rolls back EVERY swapped dist directory to its original `.bak-*` backup! */
    afterSwapBeforeCleanup?: () => void;
  }
): void {
  const rootDir = opts?.rootDir ?? ROOT_DIR;
  const renameFn = opts?.renameSyncImpl ?? fs.renameSync;
  const suffix = `${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

  // Phase 0: Pre-validate all sources, targets, symlinks, and protected data/DB paths BEFORE mutating anything
  for (const pair of pairs) {
    if (!fs.existsSync(pair.srcDir)) {
      throw new Error(`预编译目录缺失：${pair.label || pair.srcDir}`);
    }
    assertSafeSyncTargetPath(pair.dstDir, rootDir);
    assertDirectoryTreeNoSymlinks(pair.dstDir, rootDir);
    assertUpdaterProtectedPathsSafe({
      targetPaths: [pair.dstDir],
      dataDir: opts?.dataDir,
      dbPath: opts?.dbPath,
    });
  }

  const staged: Array<{
    dstDir: string;
    stageDir: string;
    backupDir: string;
    label: string;
    hadOriginal: boolean;
    swapped: boolean;
  }> = [];

  // Phase 1: Stage complete copies into sibling `.next-*` dirs (live dirs untouched!)
  try {
    for (const pair of pairs) {
      const parentDir = path.dirname(pair.dstDir);
      fs.mkdirSync(parentDir, { recursive: true });
      const base = path.basename(pair.dstDir);
      const stageDir = path.join(parentDir, `.${base}.next-${suffix}`);
      const backupDir = path.join(parentDir, `.${base}.bak-${suffix}`);
      staged.push({
        dstDir: pair.dstDir,
        stageDir,
        backupDir,
        label: pair.label || base,
        hadOriginal: false,
        swapped: false,
      });
      syncDirectoryTree(pair.srcDir, stageDir, false, {
        rootDir,
        dataDir: opts?.dataDir,
        dbPath: opts?.dbPath,
      });
    }
  } catch (stageErr) {
    for (const item of staged) {
      try {
        fs.rmSync(item.stageDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
    throw stageErr;
  }

  // Phase 2: Swap live dirs -> `.bak-*` and `.next-*` -> live dirs; run optional post-swap hook
  // (e.g. syncing remaining source/package files) while backups are still intact; rollback on any failure.
  try {
    for (const item of staged) {
      if (fs.existsSync(item.dstDir)) {
        renameSyncWithRetry(item.dstDir, item.backupDir, renameFn);
        item.hadOriginal = true;
      }
      renameSyncWithRetry(item.stageDir, item.dstDir, renameFn);
      item.swapped = true;
    }
    opts?.afterSwapBeforeCleanup?.();
  } catch (swapErr) {
    const rollbackErrors: string[] = [];
    for (const item of [...staged].reverse()) {
      try {
        if (item.swapped && fs.existsSync(item.dstDir)) {
          fs.rmSync(item.dstDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
        if (item.hadOriginal && fs.existsSync(item.backupDir)) {
          renameSyncWithRetry(item.backupDir, item.dstDir);
        }
      } catch (rbErr) {
        rollbackErrors.push(
          `${item.label}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
        );
      }
      try {
        if (fs.existsSync(item.stageDir)) {
          fs.rmSync(item.stageDir, { recursive: true, force: true });
        }
      } catch {
        // ignore stage cleanup error
      }
    }
    const detail = swapErr instanceof Error ? swapErr.message : String(swapErr);
    const survivingBackups = staged
      .filter((item) => item.hadOriginal && fs.existsSync(item.backupDir))
      .map((item) => `${item.label}: ${item.backupDir}`);
    const rbNote =
      rollbackErrors.length === 0
        ? '已自动回滚至原有构建产物，当前服务不受影响'
        : `⚠️ 自动回滚部分失败（${rollbackErrors.join('；')}）${
            survivingBackups.length > 0 ? `；未恢复备份目录保留于：${survivingBackups.join('、')}` : ''
          }`;
    const wrappedMsg = `替换构建产物失败（${detail}）；${rbNote}`;
    // R2-P1-08: Preserve `UpdaterSecurityError` AND promote any failed dist rollback (`rollbackErrors.length > 0`)
    // to `UpdaterSecurityError` so outer update orchestration NEVER falls back to archive overwrite/rebuild!
    if (swapErr instanceof UpdaterSecurityError || rollbackErrors.length > 0) {
      throw new UpdaterSecurityError(wrappedMsg);
    }
    throw new Error(wrappedMsg);
  }

  // Phase 3: Best-effort cleanup of `.bak-*` directories after ALL swaps succeeded
  for (const item of staged) {
    if (item.hadOriginal && fs.existsSync(item.backupDir)) {
      try {
        fs.rmSync(item.backupDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // leave harmless backup for next cleanup if briefly locked
      }
    }
  }
}

export function collectArchiveTargetPaths(
  extractedRoot: string,
  includeDist = false,
  rootDir = ROOT_DIR
): string[] {
  const topEntries = fs.readdirSync(extractedRoot, { withFileTypes: true });
  const plannedTargets: string[] = [];
  for (const entry of topEntries) {
    if (PROTECTED_TOP_ENTRIES.has(entry.name)) continue;
    const srcPath = path.join(extractedRoot, entry.name);
    const dstPath = path.join(rootDir, entry.name);
    if (entry.isDirectory() && (entry.name === 'server' || entry.name === 'web')) {
      for (const sub of fs.readdirSync(srcPath, { withFileTypes: true })) {
        if (PROTECTED_NESTED_NAMES.has(sub.name)) continue;
        if (sub.name === 'dist' && !includeDist) continue;
        plannedTargets.push(path.join(dstPath, sub.name));
      }
    } else {
      plannedTargets.push(dstPath);
    }
  }
  return plannedTargets;
}

/**
 * R2-P1-08: Transactional archive sync — snapshots every modified/pruned source & manifest entry
 * into a temporary backup folder and automatically restores ALL touched files on any mid-sync failure.
 */
export function applyArchiveDirectory(
  extractedRoot: string,
  includeDist = false,
  opts?: {
    rootDir?: string;
    dataDir?: string;
    dbPath?: string;
    copyFileSyncImpl?: typeof fs.copyFileSync;
  }
): void {
  const rootDir = opts?.rootDir ?? ROOT_DIR;
  const copyFileFn = opts?.copyFileSyncImpl ?? fs.copyFileSync;
  const topEntries = fs.readdirSync(extractedRoot, { withFileTypes: true });
  const PRUNE_DIRS = new Set(['scripts']);

  // Pi P1-05: Upfront check ALL target paths against configured DATA_DIR / DB_PATH BEFORE writing anything
  assertUpdaterProtectedPathsSafe({
    targetPaths: collectArchiveTargetPaths(extractedRoot, includeDist, rootDir),
    dataDir: opts?.dataDir,
    dbPath: opts?.dbPath,
  });

  const backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-src-bak-'));
  const journal: ArchiveRollbackJournal = {
    backupRoot,
    seq: 0,
    recordedTargets: new Set<string>(),
    ops: [],
  };
  let preserveBackupOnRollbackFailure = false;

  try {
    for (const entry of topEntries) {
      if (PROTECTED_TOP_ENTRIES.has(entry.name)) continue;
      const srcPath = path.join(extractedRoot, entry.name);
      const dstPath = path.join(rootDir, entry.name);

      if (entry.isDirectory()) {
        if (entry.name === 'server' || entry.name === 'web') {
          assertSafeSyncTargetPath(dstPath, rootDir);
          recordArchiveRollbackBeforeWrite(journal, dstPath, 'mkdir');
          fs.mkdirSync(dstPath, { recursive: true });
          for (const sub of fs.readdirSync(srcPath, { withFileTypes: true })) {
            if (PROTECTED_NESTED_NAMES.has(sub.name)) continue;
            if (sub.name === 'dist' && !includeDist) continue;
            const subSrc = path.join(srcPath, sub.name);
            const subDst = path.join(dstPath, sub.name);
            if (sub.isDirectory()) {
              syncDirectoryTree(subSrc, subDst, sub.name === 'src' || sub.name === 'dist', {
                rootDir,
                dataDir: opts?.dataDir,
                dbPath: opts?.dbPath,
                journal,
                copyFileSyncImpl: copyFileFn,
              });
            } else if (sub.isFile()) {
              assertSafeSyncTargetPath(subDst, rootDir);
              assertUpdaterProtectedPathsSafe({
                targetPaths: [subDst],
                dataDir: opts?.dataDir,
                dbPath: opts?.dbPath,
              });
              recordArchiveRollbackBeforeWrite(journal, subDst, 'write_file');
              copyFileFn(subSrc, subDst);
            }
          }
        } else {
          syncDirectoryTree(srcPath, dstPath, PRUNE_DIRS.has(entry.name), {
            rootDir,
            dataDir: opts?.dataDir,
            dbPath: opts?.dbPath,
            journal,
            copyFileSyncImpl: copyFileFn,
          });
        }
      } else if (entry.isFile()) {
        assertSafeSyncTargetPath(dstPath, rootDir);
        assertUpdaterProtectedPathsSafe({
          targetPaths: [dstPath],
          dataDir: opts?.dataDir,
          dbPath: opts?.dbPath,
        });
        recordArchiveRollbackBeforeWrite(journal, dstPath, 'write_file');
        copyFileFn(srcPath, dstPath);
        if (
          process.platform !== 'win32' &&
          (entry.name.endsWith('.command') || entry.name.endsWith('.sh'))
        ) {
          try {
            fs.chmodSync(dstPath, 0o755);
          } catch {
            // ignore chmod errors on exotic filesystems
          }
        }
      }
    }
  } catch (syncErr) {
    const rbErrors = replayArchiveRollbackJournal(journal);
    if (rbErrors.length > 0) {
      // R2-P1-08: When rollback itself partially fails, KEEP `backupRoot` intact for manual recovery
      // and throw `UpdaterSecurityError` so callers NEVER auto-fallback to archive rebuild!
      preserveBackupOnRollbackFailure = true;
      const baseMsg = syncErr instanceof Error ? syncErr.message : String(syncErr);
      throw new UpdaterSecurityError(
        `${baseMsg}（源码回滚部分失败：${rbErrors.join('；')}；原始文件备份已保留于 ${backupRoot} 供人工恢复）`
      );
    }
    throw syncErr;
  } finally {
    if (!preserveBackupOnRollbackFailure) {
      try {
        fs.rmSync(backupRoot, { recursive: true, force: true });
      } catch {
        // ignore backup cleanup error
      }
    }
  }
}

function verifyZipSha256(zipFile: string, expectedSha256: string): void {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(zipFile, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  const actual = hash.digest('hex');
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `预编译包 SHA-256 校验不通过（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…），已中止覆盖。`
    );
  }
  appendLog(`SHA-256 校验通过（${actual.slice(0, 12)}…）`);
}

async function extractZipToDir(zipFile: string, extractDir: string, cwd: string): Promise<string> {
  fs.mkdirSync(extractDir, { recursive: true });
  if (process.platform === 'win32') {
    const psCmd = `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`;
    await runCommandStreaming(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { cwd, timeoutMs: 60_000 }
    );
  } else {
    await runCommandStreaming('unzip', ['-q', '-o', zipFile, '-d', extractDir], {
      cwd,
      timeoutMs: 60_000,
    });
  }

  const extractedTop = fs
    .readdirSync(extractDir, { withFileTypes: true })
    .find((e) => e.isDirectory());
  if (!extractedTop) {
    throw new Error('更新包目录结构异常，未找到项目根目录');
  }
  return path.join(extractDir, extractedTop.name);
}

/**
 * Download & verify a GitHub Actions pre-built Release archive.
 * - `mode === 'full'`: syncs source + pre-built server/dist & web/dist (for zip/archive installs)
 * - `mode === 'dist-only'`: overlays only server/dist & web/dist (for git clone installs after git pull)
 */
async function applyPrebuiltReleaseZip(
  check: UpdateCheckResult,
  mode: 'full' | 'dist-only'
): Promise<boolean> {
  if (!check.prebuiltReady || !check.prebuiltUrl || !check.prebuiltSha256) return false;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-prebuilt-'));
  const zipFile = path.join(tmpDir, 'prebuilt.zip');
  const extractDir = path.join(tmpDir, 'extracted');

  try {
    const sizeLabel =
      check.prebuiltSizeBytes > 0 ? ` · ${(check.prebuiltSizeBytes / 1024).toFixed(0)} KB` : '';
    setPhase(
      'downloading',
      `正在下载 GitHub 预编译 Release 包（${check.latestCommitShort || check.latestVersion}${sizeLabel}）...`
    );
    await httpDownloadFile(
      check.prebuiltUrl,
      zipFile,
      check.prebuiltSizeBytes > 0 ? check.prebuiltSizeBytes : undefined
    );
    verifyZipSha256(zipFile, check.prebuiltSha256);

    setPhase(
      'applying',
      mode === 'full'
        ? '正在解压并同步源码与预编译产物（自动保留 .data / .local / .runtime / node_modules）...'
        : '正在解压并覆写预编译产物 server/dist 与 web/dist（免本机编译）...'
    );
    const extractedRoot = await extractZipToDir(zipFile, extractDir, tmpDir);

    const serverDist = path.join(extractedRoot, 'server', 'dist');
    const webDist = path.join(extractedRoot, 'web', 'dist');
    if (
      !fs.existsSync(path.join(serverDist, 'index.js')) ||
      !fs.existsSync(path.join(webDist, 'index.html'))
    ) {
      throw new Error('预编译包缺少 server/dist/index.js 或 web/dist/index.html');
    }

    if (mode === 'full') {
      if (
        !fs.existsSync(path.join(extractedRoot, 'package.json')) ||
        !fs.existsSync(path.join(extractedRoot, 'server', 'package.json')) ||
        !fs.existsSync(path.join(extractedRoot, 'web', 'package.json'))
      ) {
        throw new Error('预编译包校验失败：缺少核心 package.json 文件');
      }
      verifyExtractedPackageVersion(extractedRoot, check.latestVersion, check.currentVersion);
      // Pi P1-09: Preflight ALL source/scripts/dist target paths BEFORE mutating ANY file,
      // then keep `.bak-*` dist backups intact until `applyArchiveDirectory` finishes cleanly so
      // any error during source sync automatically rolls back `server/dist` and `web/dist`!
      assertUpdaterProtectedPathsSafe({
        targetPaths: [
          ...collectArchiveTargetPaths(extractedRoot, false),
          path.join(ROOT_DIR, 'server', 'dist'),
          path.join(ROOT_DIR, 'web', 'dist'),
        ],
      });
      replaceDistDirectoriesWithRollback(
        [
          { srcDir: serverDist, dstDir: path.join(ROOT_DIR, 'server', 'dist'), label: 'server/dist' },
          { srcDir: webDist, dstDir: path.join(ROOT_DIR, 'web', 'dist'), label: 'web/dist' },
        ],
        {
          afterSwapBeforeCleanup: () => {
            applyArchiveDirectory(extractedRoot, false);
          },
        }
      );
    } else {
      if (fs.existsSync(path.join(extractedRoot, 'package.json'))) {
        verifyExtractedPackageVersion(extractedRoot, check.latestVersion, check.currentVersion);
      }
      replaceDistDirectoriesWithRollback([
        { srcDir: serverDist, dstDir: path.join(ROOT_DIR, 'server', 'dist'), label: 'server/dist' },
        { srcDir: webDist, dstDir: path.join(ROOT_DIR, 'web', 'dist'), label: 'web/dist' },
      ]);
    }

    appendLog('预编译产物已就绪，将跳过本机重新编译步骤。');
    return true;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

async function applyArchiveUpdate(check: UpdateCheckResult): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-auto-update-'));
  const zipFile = path.join(tmpDir, 'update.zip');
  const extractDir = path.join(tmpDir, 'extracted');

  try {
    // Require exact 40-char commit SHA so archive fallback can never drift from recorded commitSha
    if (!/^[a-f0-9]{40}$/i.test(check.latestCommit || '')) {
      throw new Error('更新校验失败：未获取到有效的 40 位目标提交 SHA，已拒绝按分支名下载源码包');
    }
    const zipUrl = `https://codeload.github.com/${check.githubRepo}/zip/${check.latestCommit}`;
    setPhase('downloading', `正在从 GitHub 下载最新源码包（${check.latestCommitShort || check.latestCommit.slice(0, 7)}）...`);
    await httpDownloadFile(zipUrl, zipFile);

    setPhase('applying', '正在解压并安全同步源码（自动保留 .data / .local / .runtime / node_modules）...');
    const extractedRoot = await extractZipToDir(zipFile, extractDir, tmpDir);
    if (
      !fs.existsSync(path.join(extractedRoot, 'package.json')) ||
      !fs.existsSync(path.join(extractedRoot, 'server', 'package.json')) ||
      !fs.existsSync(path.join(extractedRoot, 'web', 'package.json'))
    ) {
      throw new Error('更新包校验失败：缺少核心 package.json 文件');
    }
    verifyExtractedPackageVersion(extractedRoot, check.latestVersion, check.currentVersion);

    applyArchiveDirectory(extractedRoot, false);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

async function applyGitUpdate(check: UpdateCheckResult): Promise<void> {
  if (!check.latestCommit || !SHA40_RE.test(check.latestCommit)) {
    throw new Error('更新校验失败：目标提交 SHA 无效，已拒绝执行 Git 更新。');
  }
  const targetSha = check.latestCommit.trim();
  const originRes = runGitSyncChecked(['remote', 'get-url', 'origin']);
  if (!originRes.ok) {
    throw new Error(
      `更新前无法读取本地 origin 远端地址（${originRes.error || originRes.stderr || 'git 执行失败'}），已中止自动更新。`
    );
  }
  verifyGitOriginMatchesTargetRepo(originRes.stdout, check.githubRepo);
  setPhase('downloading', `正在从远端拉取 Git 更新（origin/${check.branch} · ${targetSha.slice(0, 7)}）...`);
  const branchRes = runGitSyncChecked(['symbolic-ref', '--short', 'HEAD']);
  const currentBranch = branchRes.ok ? branchRes.stdout : '';
  if (!currentBranch || currentBranch !== check.branch) {
    throw new Error(
      `当前工作台仓库位于分支 "${currentBranch || '游离 HEAD'}"，与更新目标分支 "${check.branch}" 不一致；请先切换回 "${check.branch}" 后再执行在线更新。`
    );
  }
  const dirtyRes = runGitSyncChecked(['status', '--porcelain', '--untracked-files=no']);
  if (!dirtyRes.ok) {
    throw new Error(
      `更新前检查本地 Git 工作区状态失败（${dirtyRes.error || dirtyRes.stderr || `exit=${dirtyRes.exitCode}`}），为防止覆盖未提交改动已中止自动更新。`
    );
  }
  if (dirtyRes.stdout) {
    const preview = dirtyRes.stdout
      .split(/\r?\n/)
      .slice(0, 5)
      .join('、');
    throw new Error(
      `检测到本地有未提交的源码改动，为防止覆盖已中止自动更新：${preview}。请先 commit 或 stash 后再更新。`
    );
  }

  const env = getUpdaterChildEnv();
  await runCommandStreaming('git', ['fetch', 'origin', check.branch], {
    cwd: ROOT_DIR,
    env,
    timeoutMs: 60_000,
  });
  if (runGitSyncQuiet(['cat-file', '-t', targetSha]) !== 'commit') {
    await runCommandStreaming('git', ['fetch', 'origin', targetSha], {
      cwd: ROOT_DIR,
      env,
      timeoutMs: 60_000,
    }).catch(() => {});
  }
  if (runGitSyncQuiet(['cat-file', '-t', targetSha]) !== 'commit') {
    throw new Error(
      `安全拦截：远端未找到已校验的目标提交 ${targetSha.slice(0, 7)}，请重新检查更新后再试。`
    );
  }
  const ancestorRes = spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', targetSha], {
    cwd: ROOT_DIR,
    windowsHide: true,
    timeout: 5_000,
    env,
  });
  if (ancestorRes.status !== 0) {
    throw new Error(
      `安全拦截：本地 HEAD 无法快进至已校验目标提交 ${targetSha.slice(0, 7)}（存在分叉或目标落后），已中止自动更新。`
    );
  }
  // Verify the actual `package.json` inside `targetSha` BEFORE modifying HEAD or working tree (R3-05)
  verifyGitCommitPackageVersion(ROOT_DIR, targetSha, check.latestVersion, check.currentVersion);

  setPhase('applying', `正在快进合并已校验提交 ${targetSha.slice(0, 7)}...`);
  await runCommandStreaming('git', ['merge', '--ff-only', targetSha], {
    cwd: ROOT_DIR,
    env,
    timeoutMs: 60_000,
  });
  const mergedHead = runGitSyncQuiet(['rev-parse', 'HEAD']);
  if (!mergedHead || mergedHead.toLowerCase() !== targetSha.toLowerCase()) {
    throw new Error(
      `安全拦截：合并后实际 HEAD（${mergedHead.slice(0, 7) || '未知'}）与目标提交 ${targetSha.slice(0, 7)} 不一致，已中止更新。`
    );
  }
  verifyExtractedPackageVersion(ROOT_DIR, check.latestVersion, check.currentVersion);
}

export async function startApplyUpdate(opts?: {
  /** Optional test-only update check dependency injection (defaults to `checkForUpdates`). */
  checkFn?: (force: boolean) => Promise<UpdateCheckResult>;
}): Promise<UpdateJobState> {
  if (isUpdateInProgress()) {
    throw Object.assign(new Error('已有更新任务正在进行中，请稍候...'), { status: 409 });
  }

  const activeRuns = getActiveRunIds();
  const pendingStarts = getPendingRunStartCount();
  const activeWriteOps = getActiveWriteOperationCount();
  if (activeRuns.length > 0 || pendingStarts > 0 || activeWriteOps > 0) {
    throw Object.assign(
      new Error(
        activeRuns.length + pendingStarts > 0
          ? `当前有 ${activeRuns.length + pendingStarts} 个正在运行或启动中的 AI 任务，请等待完成或中止后再更新。`
          : `当前有 ${activeWriteOps} 项正在执行的仓库提交、合并或依赖安装操作，请等待完成后再更新。`
      ),
      { status: 409 }
    );
  }

  updateJob.logs = [];
  updateJob.error = undefined;
  updateJob.needsManualRestart = false;
  updateJob.startedAt = Date.now();
  updateJob.finishedAt = null;
  setPhase('checking', '正在校验 GitHub 最新版本信息...');

  const runCheckFn = opts?.checkFn || checkForUpdates;
  let check: UpdateCheckResult;
  try {
    check = await runCheckFn(true);
    validateUpdateApplyEligibility(check);
  } catch (eligErr) {
    const msg = redactGithubToken(eligErr instanceof Error ? eligErr.message : String(eligErr));
    updateJob.phase = 'failed';
    updateJob.error = msg;
    updateJob.message = msg;
    updateJob.finishedAt = Date.now();
    throw eligErr;
  }

  // Pi P1-01: Pre-check build output directories (`server/dist`, `web/dist`) against configured
  // `DATA_DIR` / `DB_PATH` BEFORE starting any update mutation (Vite's `emptyOutDir` cleans `web/dist`!).
  try {
    assertUpdaterProtectedPathsSafe({
      targetPaths: [path.join(ROOT_DIR, 'server', 'dist'), path.join(ROOT_DIR, 'web', 'dist')],
    });
  } catch (protErr) {
    const msg = redactGithubToken(protErr instanceof Error ? protErr.message : String(protErr));
    updateJob.phase = 'failed';
    updateJob.error = msg;
    updateJob.message = msg;
    updateJob.finishedAt = Date.now();
    throw Object.assign(new Error(msg), { status: 409 });
  }

  // Backend P1-5: Fail fast for portable runtime installs when prebuilt release package is not ready,
  // before mutating `.codeup-update-pending.json` or falling back to `pnpm install && pnpm build`.
  const isPortableInstall = isPortableRuntimeInstall();
  if (check.installMode !== 'git' && isPortableInstall && !check.prebuiltReady) {
    const msg = `便携免安装版仅支持通过 GitHub 预编译 Release 包更新；当前目标版本（${check.latestVersion || check.latestCommitShort}）的预编译包尚未就绪，请等待 GitHub Actions 构建完成后重试。`;
    updateJob.phase = 'failed';
    updateJob.error = msg;
    updateJob.message = msg;
    updateJob.finishedAt = Date.now();
    throw Object.assign(new Error(msg), { status: 409 });
  }

  updateJob.targetVersion = check.latestVersion;
  updateJob.targetCommit = check.latestCommitShort;

  // Execute heavy download/build asynchronously so HTTP POST returns immediately and UI polls status
  void (async () => {
    try {
      const existingPendingMarker = readPendingUpdateMarker();
      const hadPendingIncompleteUpdate = Boolean(
        existingPendingMarker && existingPendingMarker.status !== 'completed'
      );
      const depsBefore = hashDependencyManifests();
      const serverDepsBefore = serverRuntimeDeps();
      let prebuiltApplied = false;

      // Mark update transaction pending BEFORE modifying files so if install/build fails mid-way,
      // retries always know to re-run dependency installation and never skip pnpm install.
      // Fail-closed: if the marker cannot be written atomically, abort BEFORE touching Git/files.
      assertSafeSyncTargetPath(UPDATE_PENDING_FILE);
      const pendingPayload = JSON.stringify(
        {
          status: 'pending',
          startedAt: new Date().toISOString(),
          targetCommit: check.latestCommit,
          targetVersion: check.latestVersion,
          installMode: check.installMode,
        } satisfies PendingUpdateMarker,
        null,
        2
      );
      const pendingTmp = `${UPDATE_PENDING_FILE}.tmp-${process.pid}-${Date.now().toString(36)}`;
      try {
        fs.writeFileSync(pendingTmp, pendingPayload, { encoding: 'utf8', flag: 'wx' });
        assertSafeSyncTargetPath(UPDATE_PENDING_FILE);
        fs.renameSync(pendingTmp, UPDATE_PENDING_FILE);
        // Confirm readable after rename before mutating Git/source files
        fs.readFileSync(UPDATE_PENDING_FILE, 'utf8');
      } catch (markerErr) {
        try {
          fs.rmSync(pendingTmp, { force: true });
        } catch {
          // ignore cleanup failure
        }
        const detail = markerErr instanceof Error ? markerErr.message : String(markerErr);
        throw new Error(
          `无法写入更新事务标记文件（.codeup-update-pending.json），为避免源码与构建产物不一致已中止更新：${detail}`
        );
      }

      if (check.installMode === 'git') {
        await applyGitUpdate(check);
        const pulledHead = runGitSyncQuiet(['rev-parse', 'HEAD']);
        if (check.prebuiltReady && pulledHead && pulledHead.toLowerCase() === check.latestCommit.toLowerCase()) {
          try {
            prebuiltApplied = await applyPrebuiltReleaseZip(check, 'dist-only');
          } catch (prebuiltErr) {
            if (prebuiltErr instanceof UpdaterSecurityError) throw prebuiltErr;
            const detail = prebuiltErr instanceof Error ? prebuiltErr.message : String(prebuiltErr);
            appendLog(`预编译包下载/校验失败（${detail}），自动回退为本机 pnpm build...`);
          }
        } else if (check.prebuiltReady && pulledHead && pulledHead.toLowerCase() !== check.latestCommit.toLowerCase()) {
          throw new Error(
            `安全拦截：当前 HEAD（${pulledHead.slice(0, 7)}）与目标提交（${check.latestCommitShort}）不一致，已中止构建`
          );
        }
      } else if (check.prebuiltReady) {
        try {
          prebuiltApplied = await applyPrebuiltReleaseZip(check, 'full');
        } catch (prebuiltErr) {
          if (prebuiltErr instanceof UpdaterSecurityError) throw prebuiltErr;
          const detail = prebuiltErr instanceof Error ? prebuiltErr.message : String(prebuiltErr);
          if (isPortableInstall) {
            throw new Error(
              `便携免安装版预编译包更新失败（${detail}），为防止缺少编译环境导致运行目录损坏已中止更新（不回退本地 pnpm 构建），请稍后重试。`
            );
          }
          appendLog(`预编译包下载/校验失败（${detail}），自动回退为源码包 + 本机 pnpm build...`);
          await applyArchiveUpdate(check);
        }
      } else {
        if (isPortableInstall) {
          throw new Error(
            '便携免安装版不支持无预编译包的源码覆盖构建，请等待 GitHub Actions 发布预编译 Release 包后重试。'
          );
        }
        await applyArchiveUpdate(check);
      }

      const depsAfter = hashDependencyManifests();
      const serverDepsAfter = serverRuntimeDeps();
      const isPortableRuntime =
        isPortableInstall ||
        (prebuiltApplied && !fs.existsSync(path.join(ROOT_DIR, 'web', 'node_modules')));

      if (prebuiltApplied && isPortableRuntime) {
        const needsServerRuntimeInstall =
          hadPendingIncompleteUpdate ||
          serverDepsBefore.manifest !== serverDepsAfter.manifest ||
          serverDepsAfter.missing;
        if (needsServerRuntimeInstall) {
          const npm = resolveNpmExec();
          setPhase(
            'installing',
            '检测到服务端运行依赖变更，正在通过内置 npm 同步轻量依赖...'
          );
          await runCommandStreaming(
            npm.command,
            [...npm.prefixArgs, 'install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock'],
            {
              cwd: path.join(ROOT_DIR, 'server'),
              shell: npm.shell,
              env: getUpdaterChildEnv(),
              timeoutMs: 180_000,
            }
          );
        }
      } else {
        const pnpm = resolvePnpmExec();
        const needsInstall =
          hadPendingIncompleteUpdate ||
          depsBefore !== depsAfter ||
          !fs.existsSync(path.join(ROOT_DIR, 'node_modules')) ||
          serverDepsAfter.missing ||
          !fs.existsSync(path.join(ROOT_DIR, 'web', 'node_modules'));

        if (needsInstall) {
          setPhase(
            'installing',
            hadPendingIncompleteUpdate
              ? '检测到上次更新未完整结束，正在执行 pnpm install 确保依赖一致...'
              : '检测到依赖变更，正在执行 pnpm install...'
          );
          await runCommandStreaming(pnpm.command, [...pnpm.prefixArgs, 'install'], {
            cwd: ROOT_DIR,
            shell: pnpm.shell,
            env: {
              ...getUpdaterChildEnv(),
              npm_config_strict_dep_builds: 'false',
            },
            timeoutMs: 240_000,
          });
        }

        if (!prebuiltApplied) {
          assertUpdaterProtectedPathsSafe({
            targetPaths: [
              path.join(ROOT_DIR, 'server', 'dist'),
              path.join(ROOT_DIR, 'web', 'dist'),
            ],
          });
          assertDirectoryTreeNoSymlinks(path.join(ROOT_DIR, 'server', 'dist'));
          assertDirectoryTreeNoSymlinks(path.join(ROOT_DIR, 'web', 'dist'));
          setPhase('building', '正在重新构建前后端（pnpm build）...');
          await runCommandStreaming(pnpm.command, [...pnpm.prefixArgs, 'build'], {
            cwd: ROOT_DIR,
            shell: pnpm.shell,
            env: getUpdaterChildEnv(),
            timeoutMs: 240_000,
          });
        }
      }

      // Only persist .codeup-release.json & clear pending marker AFTER install & build succeed
      if (check.installMode === 'archive') {
        assertSafeSyncTargetPath(RELEASE_META_FILE);
        fs.writeFileSync(
          RELEASE_META_FILE,
          JSON.stringify(
            {
              version: check.latestVersion,
              commitSha: check.latestCommit,
              commitShort: check.latestCommitShort,
              commitMessage: check.latestCommitMessage,
              commitDate: check.latestCommitDate,
              githubRepo: check.githubRepo,
              branch: check.branch,
              updatedAt: new Date().toISOString(),
            } satisfies ReleaseMetaFile,
            null,
            2
          ),
          'utf8'
        );
      }
      await finalizePendingUpdateMarker({
        markerPath: UPDATE_PENDING_FILE,
        targetCommit: check.latestCommit,
        targetVersion: check.latestVersion,
        installMode: check.installMode,
        maxAttempts: 4,
        retryDelayMs: 80,
        writeCompletedFallback: true,
        onWarn: appendLog,
      });

      cachedCheck = null;

      if (process.env.CODEUP_MANAGED_BY_STARTER === '1' && restartHandler) {
        const skipRestartIfBusy = () => {
          if (!getActiveRunIds().length && !getPendingRunStartCount() && !getActiveWriteOperationCount()) {
            return false;
          }
          updateJob.needsManualRestart = true;
          setPhase(
            'completed',
            '代码与产物已更新完成，仍有 AI 任务或工作区写操作正在进行，已跳过自动重启。请在操作结束后手动重启服务。'
          );
          updateJob.finishedAt = Date.now();
          return true;
        };
        if (skipRestartIfBusy()) return;
        setPhase(
          'restarting',
          prebuiltApplied
            ? '预编译包更新就绪！正在原窗口平滑重启服务，页面稍后自动刷新...'
            : '构建完成！正在原窗口平滑重启服务，页面稍后自动刷新...'
        );
        updateJob.finishedAt = Date.now();
        setTimeout(() => {
          if (!skipRestartIfBusy()) restartHandler?.();
        }, 650);
      } else {
        updateJob.needsManualRestart = true;
        setPhase(
          'completed',
          '代码与产物已更新完成！由于当前未通过「启动工作台.cmd」托管启动，请手动重启后端服务以生效。'
        );
        updateJob.finishedAt = Date.now();
      }
    } catch (err) {
      const msg = redactGithubToken(err instanceof Error ? err.message : String(err));
      updateJob.phase = 'failed';
      updateJob.error = msg;
      updateJob.message = `更新失败：${msg}`;
      updateJob.finishedAt = Date.now();
      appendLog(`ERROR: ${msg}`);
    }
  })();

  return getUpdateJobState();
}
