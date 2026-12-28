import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isHardProtectedBranch,
  isReleaseBranch,
  normalizeBranchName,
  normalizePathForCompare,
  type BranchProtectionRules,
} from '../config.js';
import { acquireRepoSharedMetaOp, isRepoCommonMergeActive } from '../runners/runtime-state.js';
import { sanitizeUrlForDisplay } from '../testing/service.js';
import { redactSecretsInGitText, runGit } from './exec.js';

export interface RepoInspection {
  valid: boolean;
  isGitRepo?: boolean;
  error?: string;
  topLevelPath?: string;
  currentBranch?: string;
  branches?: string[];
  remoteUrl?: string;
  hasDevelop?: boolean;
  isDirty?: boolean;
}

function hasAncestorDotGit(dirPath: string): boolean {
  let curr = path.resolve(dirPath);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(curr, '.git'))) return true;
    const parent = path.dirname(curr);
    if (!parent || parent === curr) break;
    curr = parent;
  }
  return false;
}

export async function inspectGitRepo(localPath: string): Promise<RepoInspection> {
  if (!localPath || !fs.existsSync(localPath)) {
    return { valid: false, isGitRepo: false, error: '路径不存在' };
  }
  try {
    if (!fs.statSync(localPath).isDirectory()) {
      return { valid: false, isGitRepo: false, error: '所选路径不是文件夹目录' };
    }
  } catch {
    return { valid: false, isGitRepo: false, error: '无法访问该本地目录' };
  }
  const top = await runGit(localPath, ['rev-parse', '--is-inside-work-tree']);
  if (top.exitCode !== 0 || top.stdout.trim() !== 'true') {
    const errText = `${top.stderr}\n${top.stdout}`.trim();
    const isGenuineNonGit =
      /not a git repository/i.test(errText) && !hasAncestorDotGit(localPath);
    if (isGenuineNonGit) {
      return {
        valid: true,
        isGitRepo: false,
        topLevelPath: path.resolve(localPath),
      };
    }
    if (/dubious ownership/i.test(errText)) {
      return {
        valid: false,
        isGitRepo: false,
        error: `Git 拒绝访问该仓库（safe.directory 所有权校验未通过），请先执行 git config --global --add safe.directory "${path.resolve(localPath)}"`,
      };
    }
    if (/ENOENT|not recognized|command not found/i.test(errText)) {
      return {
        valid: false,
        isGitRepo: false,
        error: '无法调用本机 git 命令，请确认已安装 Git 并加入系统 PATH',
      };
    }
    if (hasAncestorDotGit(localPath)) {
      return {
        valid: false,
        isGitRepo: false,
        error: `检测到 .git 目录，但 Git 仓库探测失败：${errText.slice(0, 200) || '请检查仓库状态'}`,
      };
    }
    return {
      valid: false,
      isGitRepo: false,
      error: `目录 Git 状态探测异常：${errText.slice(0, 200) || `exitCode=${top.exitCode}`}`,
    };
  }

  const [topDirRes, branchRes, listRes, remoteRes, statusRes] = await Promise.all([
    runGit(localPath, ['rev-parse', '--show-toplevel']),
    runGit(localPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(localPath, ['branch', '-a', '--format=%(refname:short)']),
    runGit(localPath, ['remote', 'get-url', 'origin']),
    runGit(localPath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']),
  ]);

  const branches = Array.from(
    new Set(
      listRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.includes('HEAD'))
    )
  );
  const hasDevelop = branches.some((b) => b === 'develop' || b === 'origin/develop');

  const topLevelPath =
    topDirRes.exitCode === 0 ? path.resolve(topDirRes.stdout.trim()) : path.resolve(localPath);
  const rawRemoteUrl = remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : '';

  return {
    valid: true,
    isGitRepo: true,
    topLevelPath,
    currentBranch: branchRes.stdout.trim(),
    branches,
    remoteUrl: rawRemoteUrl ? formatSafeRemoteDisplay(rawRemoteUrl, topLevelPath) : '',
    hasDevelop,
    isDirty: statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0,
  };
}

export interface RepoBranchItem {
  name: string;
  hasLocal: boolean;
  hasRemote: boolean;
  isCurrent: boolean;
  isBase: boolean;
  isHardProtected: boolean;
  isReleaseBranch: boolean;
  committerDate: number;
}

export interface RepoBranchListResult {
  isGitRepo?: boolean;
  currentBranch: string;
  baseBranch: string;
  branches: RepoBranchItem[];
  fetchWarning?: string;
}

export function isSafeBranchName(branch: string): boolean {
  if (
    !branch ||
    branch === 'HEAD' ||
    branch === '@' ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.includes('@{')
  ) {
    return false;
  }
  if (/[\s~^:?*[\]\\]/.test(branch)) return false;
  return true;
}

export async function listRepoBranches(
  localPath: string,
  options?: { baseBranch?: string; refreshRemote?: boolean; branchRules?: BranchProtectionRules }
): Promise<RepoBranchListResult> {
  if (!localPath || !fs.existsSync(localPath)) {
    throw new Error('本地仓库路径不存在');
  }
  const baseBranch = normalizeBranchName(options?.baseBranch || 'develop') || 'develop';
  let fetchWarning: string | undefined;

  if (options?.refreshRemote) {
    if (isRepoCommonMergeActive(localPath)) {
      fetchWarning = '当前仓库正在执行分支合并，已跳过远程 fetch --prune（暂展示本地缓存分支）';
    } else {
      const releaseMeta = acquireRepoSharedMetaOp(localPath, '刷新远程分支');
      try {
        const fetchRes = await runGit(localPath, ['fetch', '--prune', 'origin'], 20_000);
        if (fetchRes.exitCode !== 0) {
          fetchWarning = `同步远程分支失败（已展示本地缓存分支）：${redactSecretsInGitText(
            (fetchRes.stderr || fetchRes.stdout).trim()
          ).slice(0, 140)}`;
        }
      } finally {
        releaseMeta();
      }
    }
  }

  const [headRes, localRes, remoteRes] = await Promise.all([
    runGit(localPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(localPath, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)\t%(committerdate:unix)',
      'refs/heads',
    ]),
    runGit(localPath, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)\t%(committerdate:unix)',
      'refs/remotes/origin',
    ]),
  ]);

  const currentBranch = headRes.stdout.trim();
  const map = new Map<string, RepoBranchItem>();

  const upsert = (rawName: string, unixStr: string, source: 'local' | 'remote') => {
    const trimmed = rawName.trim();
    if (!trimmed || trimmed === 'origin' || trimmed === 'origin/HEAD' || trimmed.endsWith('/HEAD')) {
      return;
    }
    const name = source === 'remote' ? trimmed.replace(/^origin\//, '') : trimmed;
    if (!name || name === 'HEAD') return;
    const ts = Number(unixStr) || 0;
    const existing = map.get(name);
    if (existing) {
      if (source === 'local') existing.hasLocal = true;
      else existing.hasRemote = true;
      if (ts > existing.committerDate) existing.committerDate = ts;
    } else {
      map.set(name, {
        name,
        hasLocal: source === 'local',
        hasRemote: source === 'remote',
        isCurrent: name === currentBranch,
        isBase: name === baseBranch,
        isHardProtected: isHardProtectedBranch(name, options?.branchRules),
        isReleaseBranch: isReleaseBranch(name, options?.branchRules),
        committerDate: ts,
      });
    }
  };

  for (const line of localRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ref, ts] = line.split('\t');
    upsert(ref || '', ts || '0', 'local');
  }
  for (const line of remoteRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ref, ts] = line.split('\t');
    upsert(ref || '', ts || '0', 'remote');
  }

  const getRank = (item: RepoBranchItem): number => {
    if (item.isBase) return 0;
    if (item.isHardProtected) return 3;
    if (/^(ai|agents)\//i.test(item.name)) return 2;
    return 1;
  };

  const branches = Array.from(map.values()).sort((a, b) => {
    const ra = getRank(a);
    const rb = getRank(b);
    if (ra !== rb) return ra - rb;
    return b.committerDate - a.committerDate || a.name.localeCompare(b.name);
  });

  return {
    currentBranch,
    baseBranch,
    branches,
    fetchWarning,
  };
}

export async function getGitCommonDir(
  dirPath: string,
  options?: { runGitFn?: typeof runGit }
): Promise<string> {
  if (!dirPath || !fs.existsSync(dirPath)) return '';
  const gitExec = options?.runGitFn || runGit;
  const res = await gitExec(dirPath, ['rev-parse', '--git-common-dir'], 8_000);
  if (res.executionError || res.timedOut || res.exitCode !== 0 || !res.stdout.trim()) return '';
  const raw = res.stdout.trim();
  const abs = path.isAbsolute(raw) ? raw : path.resolve(dirPath, raw);
  return normalizePathForCompare(abs);
}

const GIT_COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function isStrongRootsSegment(seg: string): boolean {
  if (!seg || seg === 'unborn') return false;
  return seg.split(',').every((sha) => GIT_COMMIT_SHA_RE.test(sha));
}

function isValidRootsSegment(seg: string): boolean {
  if (!seg) return false;
  if (seg === 'unborn') return true;
  return isStrongRootsSegment(seg);
}

/**
 * Returns a credential-free stable repository identity fingerprint combining canonical
 * git-common-dir, root commit SHA(s), and 32-hex SHA-256 hash of the normalized remote URL.
 * R11-P1-03 + R12-P1-02: Fails closed (`''`) on Git execution errors, timeouts, empty remote stdout,
 * or unexpected non-zero exits instead of fabricating a pseudo-canonical `<commonDir>|unborn|local`
 * fingerprint!
 */
export async function getRepoIdentityFingerprint(
  dirPath: string,
  options?: { runGitFn?: typeof runGit }
): Promise<string> {
  const gitExec = options?.runGitFn || runGit;
  const commonDir = await getGitCommonDir(dirPath, { runGitFn: gitExec });
  if (!commonDir) return '';
  const [rootsRes, originRes] = await Promise.all([
    gitExec(dirPath, ['rev-list', '--max-parents=0', 'HEAD'], 8_000),
    gitExec(dirPath, ['remote', 'get-url', 'origin'], 8_000),
  ]);
  if (rootsRes.executionError || rootsRes.timedOut || originRes.executionError || originRes.timedOut) {
    return '';
  }

  let rootsPart = '';
  if (rootsRes.exitCode === 0) {
    const shas = rootsRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .sort();
    if (shas.length > 0) {
      if (!shas.every((sha) => GIT_COMMIT_SHA_RE.test(sha))) {
        return '';
      }
      rootsPart = shas.join(',');
    }
  }
  if (!rootsPart) {
    // Only accept `'unborn'` when Git explicitly confirms HEAD is unborn AND no refs exist in the repo
    const combinedRootsErr = `${rootsRes.stderr}\n${rootsRes.stdout}`;
    const looksUnborn =
      rootsRes.exitCode === 0 ||
      /unknown revision|bad revision|ambiguous argument 'HEAD'|does not have any commits yet|needed a single revision/i.test(
        combinedRootsErr
      );
    if (!looksUnborn) {
      return '';
    }
    const [headCheck, refsCheck] = await Promise.all([
      gitExec(dirPath, ['rev-parse', '--verify', '-q', 'HEAD'], 5_000),
      gitExec(dirPath, ['for-each-ref', '--count=1'], 5_000),
    ]);
    if (
      headCheck.executionError ||
      headCheck.timedOut ||
      headCheck.exitCode !== 1 ||
      /\bfatal:/i.test(headCheck.stderr || '') ||
      refsCheck.executionError ||
      refsCheck.timedOut ||
      refsCheck.exitCode !== 0 ||
      Boolean(refsCheck.stdout.trim())
    ) {
      // Either HEAD/refs check errored, HEAD actually exists, or other branches/refs contain commits!
      return '';
    }
    rootsPart = 'unborn';
  }

  let originPart = '';
  if (originRes.exitCode === 0) {
    const rawOrigin = originRes.stdout.trim();
    // R12-P1-02: Successful `remote get-url origin` with empty stdout is incomplete -> fail closed!
    if (!rawOrigin) {
      return '';
    }
    originPart = `remote:${hashRemoteUrl(rawOrigin, dirPath)}`;
  } else {
    // Only accept `'local'` when Git explicitly reports missing `origin` remote (exitCode 2 / "No such remote")
    const looksNoOrigin =
      originRes.exitCode === 2 || /no such remote/i.test(originRes.stderr || '');
    if (!looksNoOrigin) {
      return '';
    }
    originPart = 'local';
  }

  return `${commonDir}|${rootsPart}|${originPart}`;
}

/**
 * Returns true ONLY for the current canonical credential-free repository identity fingerprint
 * format (`<commonDir>|<roots>|local` or `<commonDir>|<roots>|remote:<32-hex-sha256>`).
 * Returns false for legacy path-only or pre-v0.5.3 raw-remote-URL strings so cleanup/recreate
 * automatically upgrades them to the canonical format before persisting to DB!
 */
export function isCanonicalRepoIdentityFingerprint(fp: string | undefined | null): fp is string {
  const s = (fp || '').trim();
  if (!s) return false;
  const parts = s.split('|');
  if (parts.length !== 3 || !parts[0] || !isValidRootsSegment(parts[1])) return false;
  return parts[2] === 'local' || /^remote:[a-f0-9]{32}$/i.test(parts[2]);
}

/**
 * Returns true ONLY when `fp` contains strong Git root-commit SHA identity (`<commonDir>|<sha[,sha...]>|<origin>`),
 * covering both canonical hashed fingerprints and pre-v0.5.3 legacy URL fingerprints with real commits.
 * R12-P1-02: Returns `false` for empty strings, weak legacy path-only `<commonDir>` strings, AND
 * `'unborn'` fingerprints (two unrelated commit-less repos at the same path share `<commonDir>|unborn|local`,
 * so `'unborn'` CANNOT independently authorize destructive orphan cleanup without positive adminDir proof!).
 */
export function isStrongRepoIdentityFingerprint(fp: string | undefined | null): fp is string {
  const s = (fp || '').trim();
  if (!s) return false;
  const parts = s.split('|');
  return parts.length === 3 && Boolean(parts[0]) && isStrongRootsSegment(parts[1]) && Boolean(parts[2]);
}

/**
 * Compares a stored repository identity fingerprint against a live directory, supporting:
 * 1. Current credential-free hashed fingerprint (`commonDir|roots|remote:<32-hex-sha256>` or `local`)
 * 2. Common-dir-only legacy format (`commonDir`)
 * 3. Pre-v0.5.3 legacy format (`commonDir|roots|<rawLowerOriginUrl>`) strictly in-memory without persisting raw URLs
 * R12-P1-02: Canonical fingerprints NEVER fall through into legacy fallback, and legacy raw-URL comparison
 * strictly reuses fail-closed Git identity checks (never swallowing timeout/execution errors!).
 */
export async function matchesRepoIdentityFingerprint(
  expected: string,
  dirPath: string,
  options?: { runGitFn?: typeof runGit }
): Promise<boolean> {
  if (!expected || !dirPath) return false;
  const gitExec = options?.runGitFn || runGit;
  const [actualSafe, actualCommonDir] = await Promise.all([
    getRepoIdentityFingerprint(dirPath, { runGitFn: gitExec }),
    getGitCommonDir(dirPath, { runGitFn: gitExec }),
  ]);
  if (!actualSafe || !actualCommonDir) return false;
  if (expected === actualSafe || expected === actualCommonDir) return true;

  // R12-P1-02: If `expected` is already in canonical format and did NOT equal `actualSafe`, reject immediately!
  if (isCanonicalRepoIdentityFingerprint(expected as string | undefined)) {
    return false;
  }

  // Legacy migration check: ONLY for pre-v0.5.3 `commonDir|roots|<lowerOriginUrl>` (non-canonical 3rd segment)
  if (expected.startsWith(`${actualCommonDir}|`)) {
    const expParts = expected.split('|');
    if (
      expParts.length === 3 &&
      isValidRootsSegment(expParts[1]) &&
      expParts[2] &&
      expParts[2] !== 'local' &&
      !/^remote:[a-f0-9]{32}$/i.test(expParts[2])
    ) {
      const actualParts = actualSafe.split('|');
      const actualRoots = actualParts[1];
      if (!actualRoots || expParts[1] !== actualRoots) {
        return false;
      }
      const originRes = await gitExec(dirPath, ['remote', 'get-url', 'origin'], 8_000);
      if (originRes.executionError || originRes.timedOut || originRes.exitCode !== 0) {
        return false;
      }
      const legacyOrigin = originRes.stdout.trim().toLowerCase();
      if (!legacyOrigin) {
        return false;
      }
      const legacyFp = `${actualCommonDir}|${actualRoots}|${legacyOrigin}`;
      if (expected === legacyFp) return true;
    }
  }
  return false;
}

/**
 * Normalizes a Git remote URL for stable identity hashing:
 * - Strips embedded userinfo credentials and sensitive query/fragment tokens
 * - Lowercases scheme and host (DNS is case-insensitive), while PRESERVING path case
 *   (so case-sensitive Git services / POSIX paths / SSH paths remain distinct)
 * - Normalizes Windows drive-letter casing and trailing slashes on local paths
 */
const ALLOWED_REMOTE_URL_PROTOCOLS = new Set([
  'http:',
  'https:',
  'ssh:',
  'git+ssh:',
  'ssh+git:',
  'git:',
  'file:',
]);

export function isSshProtocol(proto: string): boolean {
  return proto === 'ssh:' || proto === 'git+ssh:' || proto === 'ssh+git:';
}

export function isSupportedRemoteUrlScheme(rawUrl: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    return ALLOWED_REMOTE_URL_PROTOCOLS.has(`${schemeMatch[1].toLowerCase()}:`);
  }
  // Reject unknown remote helper syntax like `ext::...`
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*::/.test(trimmed)) return false;
  return true;
}

export function normalizeGitRemoteUrlForIdentity(rawUrl: string, gitCwd?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const proto = u.protocol.toLowerCase();
      // Preserve SSH username identity via one-way hash (never plaintext) across ssh://, git+ssh://, ssh+git://
      const sshUserTag =
        isSshProtocol(proto) && u.username
          ? `${crypto.createHash('sha256').update(u.username).digest('hex').slice(0, 12)}@`
          : '';
      const host = u.host.toLowerCase();
      let pathname = u.pathname;
      if (proto === 'file:' && process.platform === 'win32') {
        pathname = pathname.replace(/^\/([A-Za-z]:)/, (_, d: string) => `/${d.toLowerCase()}`);
      }
      if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
      // Strip all sensitive query params (run both sanitizers so neither leaves tokens behind)
      const sanitized = redactSecretsInGitText(sanitizeUrlForDisplay(trimmed) || trimmed);
      let safeSearch = '';
      try {
        safeSearch = new URL(sanitized).search;
      } catch {
        safeSearch = '';
      }
      return `${proto}//${sshUserTag}${host}${pathname}${safeSearch}`;
    } catch {
      return redactSecretsInGitText(trimmed).replace(/\/+$/, '');
    }
  }
  // SCP-like SSH syntax: [user@]host:path
  // Preserve leading-slash distinction (git@host:team/r vs git@host:/team/r) and hash username (never plaintext)
  const scpMatch = trimmed.match(/^(?:([^@:\s/]+)@)?([A-Za-z0-9._-]+):(.+)$/);
  if (scpMatch && !(process.platform === 'win32' && /^[A-Za-z]$/.test(scpMatch[2]))) {
    const userHash = scpMatch[1]
      ? crypto.createHash('sha256').update(scpMatch[1]).digest('hex').slice(0, 12)
      : 'default';
    const host = scpMatch[2].toLowerCase();
    const rawPath = scpMatch[3];
    const isAbs = rawPath.startsWith('/');
    const cleanPath = rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
    return `scp://${userHash}@${host}/${isAbs ? 'abs' : 'rel'}:${cleanPath}`;
  }
  // Local filesystem path: resolve relative paths against the ACTUAL Git cwd (never Node's process.cwd()!)
  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : gitCwd
      ? path.resolve(gitCwd, trimmed)
      : path.resolve(trimmed);
  if (process.platform === 'win32') {
    return normalizePathForCompare(resolved).replace(/\\+$/, '');
  }
  return resolved.replace(/\/+$/, '');
}

export function hashRemoteUrl(rawUrl: string, gitCwd?: string): string {
  const norm = normalizeGitRemoteUrlForIdentity(rawUrl, gitCwd);
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

export function formatSafeRemoteDisplay(rawUrl: string, gitCwd?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '未知';
  const shortHash = hashRemoteUrl(trimmed, gitCwd).slice(0, 8);
  const redacted = redactSecretsInGitText(sanitizeUrlForDisplay(trimmed) || trimmed);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(redacted)) {
    try {
      const u = new URL(redacted);
      // Omit query & fragment entirely in mismatch diagnostics so no secret param can ever leak
      return `${u.protocol}//${u.host}${u.pathname} (#${shortHash})`;
    } catch {
      return `remote (#${shortHash})`;
    }
  }
  const scpMatch = redacted.match(/^(?:([^@:\s/]+)@)?([A-Za-z0-9._-]+):(.+)$/);
  if (scpMatch && !(process.platform === 'win32' && /^[A-Za-z]$/.test(scpMatch[2]))) {
    return `${scpMatch[2]}:${scpMatch[3]} (#${shortHash})`;
  }
  return `${normalizeGitRemoteUrlForIdentity(trimmed, gitCwd)} (#${shortHash})`;
}

export async function getSafeRepoIdentityHash(dirPath: string): Promise<string> {
  const commonDir = await getGitCommonDir(dirPath);
  if (!commonDir) return '';
  const [rootsRes, originRes] = await Promise.all([
    runGit(dirPath, ['rev-list', '--max-parents=0', 'HEAD'], 8_000),
    runGit(dirPath, ['remote', 'get-url', 'origin'], 8_000),
  ]);
  if (rootsRes.executionError || originRes.executionError) return '';
  const roots =
    rootsRes.exitCode === 0
      ? rootsRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .sort()
          .join(',')
      : 'unborn';
  const originHash =
    originRes.exitCode === 0 && originRes.stdout.trim()
      ? hashRemoteUrl(originRes.stdout.trim(), dirPath)
      : 'local';
  return crypto
    .createHash('sha256')
    .update(`v2|${commonDir}|${roots}|${originHash}`)
    .digest('hex')
    .slice(0, 32);
}
