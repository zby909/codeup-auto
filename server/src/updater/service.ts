import crypto from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ROOT_DIR } from '../config.js';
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
  const clean = line.trim();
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
  try {
    const res = spawnSync('git', args, {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    });
    if (res.status === 0 && res.stdout) {
      return res.stdout.trim();
    }
  } catch {
    // ignore
  }
  return '';
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va > vb ? 1 : -1;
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

function getProxyAwareEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...resolveSystemProxyEnv(),
  };
}

async function httpGetText(url: string, accept = 'application/vnd.github+json'): Promise<string> {
  const curl = resolveCurlExe();
  try {
    const { stdout } = await execFileAsync(
      curl,
      [
        '-fsSL',
        '--connect-timeout',
        '10',
        '--max-time',
        '20',
        '-H',
        `Accept: ${accept}`,
        '-H',
        'User-Agent: codeup-auto-updater',
        url,
      ],
      {
        timeout: 25_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: getProxyAwareEnv(),
      }
    );
    return stdout;
  } catch (curlErr) {
    // Fallback to Node fetch when curl is unavailable or fails
    try {
      const res = await fetch(url, {
        headers: {
          Accept: accept,
          'User-Agent': 'codeup-auto-updater',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      return await res.text();
    } catch {
      const msg =
        curlErr instanceof Error
          ? ((curlErr as { stderr?: string }).stderr || curlErr.message).trim()
          : String(curlErr);
      throw new Error(msg || '网络请求失败');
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
        env: getProxyAwareEnv(),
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

  const repoFromOrigin = isGit ? parseGithubRepoFromUrl(runGitSyncQuiet(['remote', 'get-url', 'origin'])) : '';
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

      const [commitRaw, pkgRaw, latestReleaseRaw] = await Promise.all([
        httpGetText(commitApiUrl),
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

      const commitJson = JSON.parse(commitRaw) as {
        sha?: string;
        html_url?: string;
        commit?: {
          message?: string;
          author?: { name?: string; date?: string };
        };
      };

      const latestCommit = (commitJson.sha || '').trim();
      const latestCommitShort = latestCommit.slice(0, 7);
      const latestCommitMessage = (commitJson.commit?.message || '').split(/\r?\n/, 1)[0].trim();
      const latestCommitDate = commitJson.commit?.author?.date || '';
      const latestAuthor = commitJson.commit?.author?.name || '';

      let latestVersion = local.currentVersion;
      if (pkgRaw) {
        try {
          const remotePkg = JSON.parse(pkgRaw) as { version?: string };
          if (remotePkg.version) latestVersion = remotePkg.version.trim();
        } catch {
          // ignore malformed remote package.json
        }
      }

      let prebuiltReady = false;
      let prebuiltUrl = '';
      let prebuiltSha256 = '';
      let prebuiltSizeBytes = 0;
      if (manifestRaw) {
        try {
          const manifest = JSON.parse(manifestRaw) as PrebuiltReleaseManifest;
          const mSha = (manifest.commitSha || '').trim();
          const mHash = (manifest.sha256 || '').trim().toLowerCase();
          const mAsset = (manifest.assetName || '').trim();
          if (
            mSha &&
            latestCommit &&
            mSha === latestCommit &&
            /^[a-f0-9]{64}$/.test(mHash) &&
            /^[a-zA-Z0-9._-]+\.zip$/.test(mAsset)
          ) {
            prebuiltReady = true;
            prebuiltUrl =
              pinnedAssetUrls.get(mAsset) ||
              (pinnedReleaseTag
                ? `https://github.com/${local.githubRepo}/releases/download/${encodeURIComponent(pinnedReleaseTag)}/${encodeURIComponent(mAsset)}`
                : `https://github.com/${local.githubRepo}/releases/latest/download/${encodeURIComponent(mAsset)}`);
            prebuiltSha256 = mHash;
            prebuiltSizeBytes = Number(manifest.sizeBytes || 0);
          }
        } catch {
          // ignore malformed release manifest
        }
      }

      let hasUpdate = false;
      let aheadCount = 0;
      let behindCount = 0;
      let commits: UpdateCommitItem[] = [];

      if (latestCommit && local.currentCommit) {
        if (latestCommit !== local.currentCommit) {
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
            hasUpdate = behindCount > 0;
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
            // Compare failed (e.g. commit not on remote history) -> fall back to semver + recent commits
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
        // Legacy zip install without .codeup-release.json: compare semver, or fetch recent commits
        const verCmp = compareSemver(latestVersion, local.currentVersion);
        hasUpdate = verCmp > 0 || !local.currentCommit;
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

      const hasPendingRetry = fs.existsSync(UPDATE_PENDING_FILE);
      if (hasPendingRetry) {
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
        aheadCount,
        behindCount,
        commits,
        checkedAt: Date.now(),
      };
      cachedCheck = result;
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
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
      env: options.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = '';
    let settled = false;
    let timedOut = false;
    let forceRejectTimer: NodeJS.Timeout | null = null;
    const onData = (text: string) => {
      tail = (tail + text).slice(-2000);
      for (const line of text.split(/\r?\n/)) {
        const clean = line.trim();
        if (clean) appendLog(clean);
      }
    };
    child.stdout.setEncoding('utf8').on('data', onData);
    child.stderr.setEncoding('utf8').on('data', onData);

    const timeoutMsg = `命令超时（${Math.round((options.timeoutMs || 180_000) / 1000)}s）：${command} ${args.join(' ')}`;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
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
      finish(err);
    });
    child.on('close', (code) => {
      if (timedOut) {
        finish(new Error(timeoutMsg));
      } else if (code === 0) {
        finish();
      } else {
        finish(
          new Error(`命令退出码 ${code}：${tail.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')}`)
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

function assertSafeSyncTargetPath(targetPath: string): void {
  const realRoot = fs.realpathSync(ROOT_DIR);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(ROOT_DIR, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new UpdaterSecurityError(`安全护栏拦截：更新目标路径越出安装目录 (${resolved})`);
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = ROOT_DIR;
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

function assertDirectoryTreeNoSymlinks(dirPath: string): void {
  assertSafeSyncTargetPath(dirPath);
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

function syncDirectoryTree(srcDir: string, dstDir: string, pruneStale: boolean): void {
  assertSafeSyncTargetPath(dstDir);
  fs.mkdirSync(dstDir, { recursive: true });
  assertSafeSyncTargetPath(dstDir);
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((e) => e.name));

  if (pruneStale && fs.existsSync(dstDir)) {
    for (const existing of fs.readdirSync(dstDir, { withFileTypes: true })) {
      if (PROTECTED_NESTED_NAMES.has(existing.name)) continue;
      if (!srcNames.has(existing.name)) {
        const stalePath = path.join(dstDir, existing.name);
        if (existing.isSymbolicLink()) {
          fs.unlinkSync(stalePath);
        } else {
          assertSafeSyncTargetPath(stalePath);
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
      syncDirectoryTree(srcPath, dstPath, pruneStale);
    } else if (entry.isFile()) {
      assertSafeSyncTargetPath(dstPath);
      fs.copyFileSync(srcPath, dstPath);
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

function applyArchiveDirectory(extractedRoot: string, includeDist = false): void {
  const topEntries = fs.readdirSync(extractedRoot, { withFileTypes: true });
  const PRUNE_DIRS = new Set(['scripts']);

  for (const entry of topEntries) {
    if (PROTECTED_TOP_ENTRIES.has(entry.name)) continue;
    const srcPath = path.join(extractedRoot, entry.name);
    const dstPath = path.join(ROOT_DIR, entry.name);

    if (entry.isDirectory()) {
      if (entry.name === 'server' || entry.name === 'web') {
        assertSafeSyncTargetPath(dstPath);
        fs.mkdirSync(dstPath, { recursive: true });
        for (const sub of fs.readdirSync(srcPath, { withFileTypes: true })) {
          if (PROTECTED_NESTED_NAMES.has(sub.name)) continue;
          if (sub.name === 'dist' && !includeDist) continue;
          const subSrc = path.join(srcPath, sub.name);
          const subDst = path.join(dstPath, sub.name);
          if (sub.isDirectory()) {
            syncDirectoryTree(subSrc, subDst, sub.name === 'src' || sub.name === 'dist');
          } else if (sub.isFile()) {
            assertSafeSyncTargetPath(subDst);
            fs.copyFileSync(subSrc, subDst);
          }
        }
      } else {
        syncDirectoryTree(srcPath, dstPath, PRUNE_DIRS.has(entry.name));
      }
    } else if (entry.isFile()) {
      assertSafeSyncTargetPath(dstPath);
      fs.copyFileSync(srcPath, dstPath);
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
      applyArchiveDirectory(extractedRoot, true);
    } else {
      syncDirectoryTree(serverDist, path.join(ROOT_DIR, 'server', 'dist'), true);
      syncDirectoryTree(webDist, path.join(ROOT_DIR, 'web', 'dist'), true);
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
  setPhase('downloading', `正在从远端拉取 Git 更新（origin/${check.branch}）...`);
  const currentBranch = runGitSyncQuiet(['symbolic-ref', '--short', 'HEAD']);
  if (!currentBranch || currentBranch !== check.branch) {
    throw new Error(
      `当前工作台仓库位于分支 "${currentBranch || '游离 HEAD'}"，与更新目标分支 "${check.branch}" 不一致；请先切换回 "${check.branch}" 后再执行在线更新。`
    );
  }
  const dirty = runGitSyncQuiet(['status', '--porcelain', '--untracked-files=no']);
  if (dirty) {
    const preview = dirty
      .split(/\r?\n/)
      .slice(0, 5)
      .join('、');
    throw new Error(
      `检测到本地有未提交的源码改动，为防止覆盖已中止自动更新：${preview}。请先 commit 或 stash 后再更新。`
    );
  }

  const env = getProxyAwareEnv();
  await runCommandStreaming('git', ['fetch', 'origin', check.branch], {
    cwd: ROOT_DIR,
    env,
    timeoutMs: 60_000,
  });

  setPhase('applying', `正在快进合并 origin/${check.branch}...`);
  await runCommandStreaming('git', ['pull', '--ff-only', 'origin', check.branch], {
    cwd: ROOT_DIR,
    env,
    timeoutMs: 60_000,
  });
}

export async function startApplyUpdate(): Promise<UpdateJobState> {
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

  const check = await checkForUpdates(true);
  if (!check.configured) {
    const err = '当前未配置 GitHub 更新源仓库，请先配置仓库后再试。';
    updateJob.phase = 'failed';
    updateJob.error = err;
    updateJob.message = err;
    updateJob.finishedAt = Date.now();
    throw Object.assign(new Error(err), { status: 400 });
  }
  if (check.error) {
    updateJob.phase = 'failed';
    updateJob.error = check.error;
    updateJob.message = check.error;
    updateJob.finishedAt = Date.now();
    throw Object.assign(new Error(check.error), { status: 502 });
  }

  updateJob.targetVersion = check.latestVersion;
  updateJob.targetCommit = check.latestCommitShort;

  // Execute heavy download/build asynchronously so HTTP POST returns immediately and UI polls status
  void (async () => {
    try {
      const hadPendingIncompleteUpdate = fs.existsSync(UPDATE_PENDING_FILE);
      const depsBefore = hashDependencyManifests();
      const serverDepsBefore = serverRuntimeDeps();
      let prebuiltApplied = false;

      // Mark update transaction pending BEFORE modifying files so if install/build fails mid-way,
      // retries always know to re-run dependency installation and never skip pnpm install.
      assertSafeSyncTargetPath(UPDATE_PENDING_FILE);
      try {
        fs.writeFileSync(
          UPDATE_PENDING_FILE,
          JSON.stringify(
            {
              startedAt: new Date().toISOString(),
              targetCommit: check.latestCommit,
              installMode: check.installMode,
            },
            null,
            2
          ),
          'utf8'
        );
      } catch {
        // best-effort marker
      }

      if (check.installMode === 'git') {
        await applyGitUpdate(check);
        const pulledHead = runGitSyncQuiet(['rev-parse', 'HEAD']);
        if (check.prebuiltReady && pulledHead && pulledHead === check.latestCommit) {
          try {
            prebuiltApplied = await applyPrebuiltReleaseZip(check, 'dist-only');
          } catch (prebuiltErr) {
            if (prebuiltErr instanceof UpdaterSecurityError) throw prebuiltErr;
            const detail = prebuiltErr instanceof Error ? prebuiltErr.message : String(prebuiltErr);
            appendLog(`预编译包下载/校验失败（${detail}），自动回退为本机 pnpm build...`);
          }
        } else if (check.prebuiltReady && pulledHead && pulledHead !== check.latestCommit) {
          appendLog('检测到远端存在比预编译包更新的提交，将直接执行本机 pnpm build 以确保产物一致...');
        }
      } else if (check.prebuiltReady) {
        try {
          prebuiltApplied = await applyPrebuiltReleaseZip(check, 'full');
        } catch (prebuiltErr) {
          if (prebuiltErr instanceof UpdaterSecurityError) throw prebuiltErr;
          const detail = prebuiltErr instanceof Error ? prebuiltErr.message : String(prebuiltErr);
          appendLog(`预编译包下载/校验失败（${detail}），自动回退为源码包 + 本机 pnpm build...`);
          await applyArchiveUpdate(check);
        }
      } else {
        await applyArchiveUpdate(check);
      }

      const depsAfter = hashDependencyManifests();
      const serverDepsAfter = serverRuntimeDeps();
      const isPortableRuntime =
        fs.existsSync(path.join(ROOT_DIR, '.runtime', 'node')) ||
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
              env: getProxyAwareEnv(),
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
              ...getProxyAwareEnv(),
              npm_config_strict_dep_builds: 'false',
            },
            timeoutMs: 240_000,
          });
        }

        if (!prebuiltApplied) {
          assertDirectoryTreeNoSymlinks(path.join(ROOT_DIR, 'server', 'dist'));
          assertDirectoryTreeNoSymlinks(path.join(ROOT_DIR, 'web', 'dist'));
          setPhase('building', '正在重新构建前后端（pnpm build）...');
          await runCommandStreaming(pnpm.command, [...pnpm.prefixArgs, 'build'], {
            cwd: ROOT_DIR,
            shell: pnpm.shell,
            env: getProxyAwareEnv(),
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
      try {
        fs.rmSync(UPDATE_PENDING_FILE, { force: true });
      } catch {
        // ignore cleanup error
      }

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
      const msg = err instanceof Error ? err.message : String(err);
      updateJob.phase = 'failed';
      updateJob.error = msg;
      updateJob.message = `更新失败：${msg}`;
      updateJob.finishedAt = Date.now();
      appendLog(`ERROR: ${msg}`);
    }
  })();

  return getUpdateJobState();
}
