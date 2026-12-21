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

export async function getGitCommonDir(dirPath: string): Promise<string> {
  if (!dirPath || !fs.existsSync(dirPath)) return '';
  const res = await runGit(dirPath, ['rev-parse', '--git-common-dir'], 8_000);
  if (res.exitCode !== 0 || !res.stdout.trim()) return '';
  const raw = res.stdout.trim();
  const abs = path.isAbsolute(raw) ? raw : path.resolve(dirPath, raw);
  return normalizePathForCompare(abs);
}

/**
 * Returns a credential-free stable repository identity fingerprint combining canonical
 * git-common-dir, root commit SHA(s), and SHA-256 hash of the normalized remote URL.
 */
export async function getRepoIdentityFingerprint(dirPath: string): Promise<string> {
  const commonDir = await getGitCommonDir(dirPath);
  if (!commonDir) return '';
  const [rootsRes, originRes] = await Promise.all([
    runGit(dirPath, ['rev-list', '--max-parents=0', 'HEAD'], 8_000),
    runGit(dirPath, ['remote', 'get-url', 'origin'], 8_000),
  ]);
  const roots =
    rootsRes.exitCode === 0
      ? rootsRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .sort()
          .join(',')
      : '';
  const rawOrigin = originRes.exitCode === 0 ? originRes.stdout.trim() : '';
  const originPart = rawOrigin ? `remote:${hashRemoteUrl(rawOrigin, dirPath)}` : 'local';
  return `${commonDir}|${roots || 'unborn'}|${originPart}`;
}

/**
 * Compares a stored repository identity fingerprint against a live directory, supporting:
 * 1. Current credential-free hashed fingerprint (`commonDir|roots|remote:<sha256>`)
 * 2. Common-dir-only legacy format (`commonDir`)
 * 3. Pre-v0.5.3 legacy format (`commonDir|roots|<rawLowerOriginUrl>`) strictly in-memory without persisting raw URLs
 */
export async function matchesRepoIdentityFingerprint(
  expected: string,
  dirPath: string
): Promise<boolean> {
  if (!expected || !dirPath) return false;
  const [actualSafe, actualCommonDir] = await Promise.all([
    getRepoIdentityFingerprint(dirPath),
    getGitCommonDir(dirPath),
  ]);
  if (!actualSafe || !actualCommonDir) return false;
  if (expected === actualSafe || expected === actualCommonDir) return true;

  // Legacy migration check: pre-v0.5.3 stored `commonDir|roots|<lowerOriginUrl>` without `remote:` prefix
  if (expected.startsWith(`${actualCommonDir}|`)) {
    const [rootsRes, originRes] = await Promise.all([
      runGit(dirPath, ['rev-list', '--max-parents=0', 'HEAD'], 8_000),
      runGit(dirPath, ['remote', 'get-url', 'origin'], 8_000),
    ]);
    const roots =
      rootsRes.exitCode === 0
        ? rootsRes.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
            .sort()
            .join(',')
        : '';
    const legacyOrigin = originRes.exitCode === 0 ? originRes.stdout.trim().toLowerCase() : 'local';
    const legacyFp = `${actualCommonDir}|${roots || 'unborn'}|${legacyOrigin || 'local'}`;
    if (expected === legacyFp) return true;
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
