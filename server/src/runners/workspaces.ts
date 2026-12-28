import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureVerifiedRunAssetsSubdir, writeVerifiedRunAssetFile } from '../run-assets.js';
import {
  normalizeBranchName,
  normalizePathForCompare,
  RUN_ASSETS_DIR,
  WORKTREES_DIR,
} from '../config.js';
import {
  getRepoById,
  listRunWorkspaces,
  updateRunWorkspace,
  type RepoRecord,
  type RunRecord,
  type RunWorkspaceAccess,
  type RunWorkspaceDeliveryStatus,
  type RunWorkspaceRecord,
} from '../db/index.js';
import {
  assertWorktreeBranchMatch,
  getGitCommonDir,
  getWorktreeDiff,
  hasDirtyWorktree,
  inspectGitRepo,
  isSameOrChildPath,
  matchesRepoIdentityFingerprint,
  runGit,
} from '../git/service.js';
import {
  hasActiveDirectRunOnRepo,
  isRepoCommonMergeActive,
  isRepoMergeActive,
  normalizePhysicalRepoKey,
  resolveGitCommonDirSync,
  SCRATCH_REPO_ID,
} from './runtime-state.js';
import type { LinkedWorkspaceInput, PermissionMode, RunMode, WorkspaceMode } from './types.js';

export const MAX_LINKED_WORKSPACES = 4;

export interface PlannedWorkspaceSpec {
  id: string;
  repo: RepoRecord;
  role: 'primary' | 'linked';
  access: RunWorkspaceAccess;
  workspaceMode: WorkspaceMode;
  baseBranch: string;
  isGit: boolean;
  sortOrder: number;
}

/**
 * Resolves the concrete working path for a workspace row.
 * CRITICAL (P0-02): In `worktree` mode, NEVER fall back to `source_path` when `worktree_path` is empty
 * (e.g. after cleanup) — doing so would silently redirect diff/check/execution onto the user's main repo!
 */
export function getEffectiveWorkspacePath(
  ws: Pick<RunWorkspaceRecord, 'workspace_mode' | 'worktree_path' | 'source_path'>
): string {
  if (ws.workspace_mode === 'worktree') {
    return (ws.worktree_path || '').trim();
  }
  return (ws.worktree_path || ws.source_path || '').trim();
}

/**
 * Strictly parses an optional `workspaceId` from HTTP query or JSON body (P1-01).
 * - `undefined` => omitted (caller defaults to primary workspace).
 * - Non-string or blank string => throws 400 so invalid types NEVER silently fall back to primary!
 */
export function parseOptionalWorkspaceId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('workspaceId 参数无效（必须为非空字符串）'), { status: 400 });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw Object.assign(new Error('workspaceId 参数不能为空字符串'), { status: 400 });
  }
  return trimmed;
}

/**
 * Computes the deterministic aggregated Diff fingerprint across ordered writable Git workspaces.
 * Shared by `GET /:id/diffs` and `cross-review.ts` so both always stay cryptographically aligned.
 */
export function computeAggregatedWorkspaceFingerprint(
  orderedWritableIds: string[],
  fingerprintByWorkspaceId: Map<string, string> | Record<string, string>
): string {
  if (orderedWritableIds.length === 0) return '';
  const lookup = (id: string) =>
    fingerprintByWorkspaceId instanceof Map
      ? fingerprintByWorkspaceId.get(id) || ''
      : fingerprintByWorkspaceId[id] || '';
  if (orderedWritableIds.length === 1) {
    return lookup(orderedWritableIds[0]);
  }
  const pairs: Array<[string, string]> = [];
  for (const id of orderedWritableIds) {
    const fp = lookup(id);
    if (!fp) return '';
    pairs.push([id, fp]);
  }
  return crypto.createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
}

export function isWorkspaceGit(ws: RunWorkspaceRecord): boolean {
  if (!ws.is_git) return false;
  if (!ws.repo_id || ws.repo_id === SCRATCH_REPO_ID) return false;
  return true;
}

/**
 * Resolve all bound workspaces for a run. Falls back cleanly to a synthesized primary workspace
 * for legacy or test-created RunRecords that do not have `run_workspaces` rows yet.
 */
export function resolveRunWorkspaces(run: RunRecord): RunWorkspaceRecord[] {
  const rows = listRunWorkspaces(run.id);
  if (rows.length > 0) return rows;
  if (!run.repo_id || run.repo_id === SCRATCH_REPO_ID) {
    return [];
  }
  const repo = getRepoById(run.repo_id);
  const isGit = repo ? repo.is_git !== false : Boolean(run.branch_name || run.base_branch);
  return [
    {
      id: `${run.id}:primary`,
      run_id: run.id,
      repo_id: run.repo_id,
      repo_name: repo?.name || '',
      source_path: repo?.local_path || run.worktree_path || '',
      is_git: isGit,
      role: 'primary',
      access: 'write',
      workspace_mode: run.workspace_mode === 'direct' ? 'direct' : 'worktree',
      worktree_path: run.worktree_path || '',
      branch_name: run.branch_name || '',
      base_branch: run.base_branch || '',
      repo_common_dir: run.repo_common_dir || '',
      mr_url: run.mr_url || '',
      delivery_status: run.mr_url ? 'mr_created' : 'pending',
      sort_order: 0,
      created_at: run.created_at,
    },
  ];
}

export function isMultiWorkspaceRun(run: RunRecord): boolean {
  return resolveRunWorkspaces(run).length > 1;
}

export function getPrimaryRunWorkspace(run: RunRecord): RunWorkspaceRecord | undefined {
  const all = resolveRunWorkspaces(run);
  return all.find((w) => w.role === 'primary') || all[0];
}

export function getWritableRunWorkspaces(run: RunRecord): RunWorkspaceRecord[] {
  return resolveRunWorkspaces(run).filter((w) => w.access === 'write');
}

export function getWritableGitRunWorkspaces(run: RunRecord): RunWorkspaceRecord[] {
  return resolveRunWorkspaces(run).filter((w) => w.access === 'write' && isWorkspaceGit(w));
}

export function getReferenceRunWorkspaces(run: RunRecord): RunWorkspaceRecord[] {
  return resolveRunWorkspaces(run).filter((w) => w.access === 'readonly');
}

/**
 * Strictly resolve a target workspace for a run-scoped API route.
 * Defaults to the primary workspace when `workspaceId` is omitted; rejects unknown or foreign IDs with 404.
 */
export function resolveRunTargetWorkspace(
  run: RunRecord,
  workspaceId?: string
): RunWorkspaceRecord {
  const all = resolveRunWorkspaces(run);
  const reqId = (workspaceId || '').trim();
  if (!reqId) {
    const primary = all.find((w) => w.role === 'primary') || all[0];
    if (!primary) {
      throw Object.assign(new Error('当前会话未绑定任何工作目录'), { status: 400 });
    }
    return primary;
  }
  const found = all.find((w) => w.id === reqId);
  if (!found) {
    throw Object.assign(new Error(`未找到该会话下的工作区 "${reqId}"`), { status: 404 });
  }
  return found;
}

export function assertWorkspaceWritable(ws: RunWorkspaceRecord, actionLabel: string): void {
  if (ws.access === 'readonly') {
    throw Object.assign(
      new Error(`工作区「${ws.repo_name || ws.id}」为只读参考目录，不支持执行「${actionLabel}」`),
      { status: 400 }
    );
  }
}

export interface RunExecutionRoots {
  cwd: string;
  /** External writable paths NOT already inside `cwd`. NEVER includes `access === 'readonly'` paths. */
  writableRoots: string[];
  /** Read-only reference paths (Prompt & file-preview only; NEVER passed to CLI writable flags). */
  referenceRoots: string[];
  /** All concrete workspace paths for safe local-file / screenshot resolution. */
  allWorkspacePaths: string[];
}

export function resolveRunExecutionRoots(
  run: RunRecord,
  overrideWorkspaces?: RunWorkspaceRecord[]
): RunExecutionRoots {
  const workspaces = overrideWorkspaces ?? resolveRunWorkspaces(run);
  const rootContainer = (run.workspace_root_path || '').trim();
  const hasValidContainer = Boolean(rootContainer && fs.existsSync(rootContainer));
  const primary = workspaces.find((w) => w.role === 'primary') || workspaces[0];
  const cwd = hasValidContainer
    ? rootContainer
    : (primary ? getEffectiveWorkspacePath(primary) : '') || run.worktree_path || '';

  const writableRoots: string[] = [];
  const referenceRoots: string[] = [];
  const allWorkspacePaths: string[] = [];
  const seenWritable = new Set<string>();
  const seenRef = new Set<string>();
  const seenAll = new Set<string>();

  for (const ws of workspaces) {
    const p = getEffectiveWorkspacePath(ws);
    if (!p) continue;
    const norm = normalizePathForCompare(p);
    if (!seenAll.has(norm)) {
      seenAll.add(norm);
      allWorkspacePaths.push(p);
    }
    if (ws.access === 'readonly') {
      if (!seenRef.has(norm)) {
        seenRef.add(norm);
        referenceRoots.push(p);
      }
      continue;
    }
    // Only include writable workspaces that lie OUTSIDE `cwd`
    if (cwd && isSameOrChildPath(cwd, p)) {
      continue;
    }
    if (!seenWritable.has(norm)) {
      seenWritable.add(norm);
      writableRoots.push(p);
    }
  }

  return {
    cwd,
    writableRoots,
    referenceRoots,
    allWorkspacePaths,
  };
}

/**
 * Resolves execution roots AND enforces hard isolation invariants (P0-01):
 * 1. Verifies realpath non-overlap between every `readonly` reference root and (`cwd` + all writable roots).
 * 2. Blocks `permissionMode === 'full'` during `execute` whenever `referenceRoots.length > 0`
 *    (full-bypass flags disable OS sandboxes and directly violate readonly isolation).
 */
export function validateExecutionRootIsolation(
  run: RunRecord,
  opts?: {
    mode?: RunMode;
    permissionMode?: PermissionMode;
    overrideWorkspaces?: RunWorkspaceRecord[];
  }
): RunExecutionRoots {
  const roots = resolveRunExecutionRoots(run, opts?.overrideWorkspaces);
  if (
    opts?.mode === 'execute' &&
    opts?.permissionMode === 'full' &&
    roots.referenceRoots.length > 0
  ) {
    throw Object.assign(
      new Error(
        '当前会话包含只读参考目录，为避免破坏只读隔离，禁止使用「完全放开 (Full)」权限模式；请改用「默认读写 (Workspace)」或移除只读参考目录'
      ),
      { status: 400 }
    );
  }
  if (roots.referenceRoots.length > 0) {
    const toReal = (p: string): string => {
      if (!p) return '';
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const runAssetsPath = run.id ? path.join(RUN_ASSETS_DIR, run.id) : '';
    const writeScopePaths = [roots.cwd, ...roots.writableRoots, runAssetsPath]
      .filter(Boolean)
      .map(toReal);
    for (const refDir of roots.referenceRoots) {
      const refReal = toReal(refDir);
      for (const writeReal of writeScopePaths) {
        if (isSameOrChildPath(writeReal, refReal) || isSameOrChildPath(refReal, writeReal)) {
          throw Object.assign(
            new Error(
              `安全拦截：只读参考目录「${refDir}」与可写目录「${writeReal}」存在路径重叠，已中止启动`
            ),
            { status: 400 }
          );
        }
      }
    }
  }
  return roots;
}

export interface ReferenceRootSnapshot {
  dirPath: string;
  isGit: boolean;
  includeIgnoredFiles?: boolean;
  headOid: string;
  headRef?: string;
  commonDir?: string;
  statusPorcelain: string;
  gitContentDigest: string;
  nonGitDigest: string;
  complete: boolean;
  truncated?: boolean;
  skippedLargeCount?: number;
  skippedTreeItems?: boolean;
  missingBefore?: boolean;
  gitProbeFailed?: boolean;
  probeError?: string;
}

export interface ContainerShellSnapshot {
  containerDir: string;
  excludedNames: string[];
  digest: string;
  entries: string[];
  complete: boolean;
  incompleteReasons: string[];
  error?: string;
}

export function snapshotContainerShell(
  containerDir: string,
  childWorkspacePaths: string[]
): ContainerShellSnapshot {
  const excludedSet = new Set<string>();
  const normContainer = normalizePathForCompare(containerDir);
  for (const child of childWorkspacePaths) {
    if (!child) continue;
    const rel = path.relative(normContainer, normalizePathForCompare(child));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const topSeg = rel.split(/[\\/]/)[0];
    if (topSeg) excludedSet.add(process.platform === 'win32' ? topSeg.toLowerCase() : topSeg);
  }
  const excludedNames = Array.from(excludedSet).sort();
  if (!containerDir || !fs.existsSync(containerDir)) {
    return {
      containerDir,
      excludedNames,
      digest: '',
      entries: [],
      complete: false,
      incompleteReasons: [],
      error: '容器工作区根目录不存在或无法访问',
    };
  }
  try {
    const dirents = fs.readdirSync(containerDir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    const entries: string[] = [];
    const incompleteReasons: string[] = [];
    for (const ent of dirents) {
      const key = process.platform === 'win32' ? ent.name.toLowerCase() : ent.name;
      if (excludedSet.has(key)) continue;
      const abs = path.join(containerDir, ent.name);
      if (ent.isSymbolicLink()) {
        try {
          const target = fs.readlinkSync(abs);
          entries.push(`L:${ent.name}->${target}`);
        } catch {
          entries.push(`L:${ent.name}->ERR`);
          incompleteReasons.push(`符号链接 ${ent.name} 无法读取目标`);
        }
      } else if (ent.isDirectory()) {
        const sub = computeNonGitDirQuickDigest(abs, 500);
        entries.push(`D:${ent.name}:${sub.digest}`);
        if (!sub.complete) {
          const parts: string[] = [];
          if (sub.truncated) parts.push('深度超限或超过 500 项已抽样截断');
          if (sub.errorCount > 0) parts.push(`${sub.errorCount} 个条目无法读取`);
          if (sub.skippedLargeCount > 0) parts.push(`${sub.skippedLargeCount} 个大文件仅比对元信息`);
          if (sub.skippedTreeItems) parts.push('跳过了构建产物目录或符号链接');
          incompleteReasons.push(`子目录 ${ent.name}（${parts.join('；') || '含未完整校验项'}）`);
        }
      } else {
        const fh = hashFileQuick(abs);
        entries.push(`F:${ent.name}:${fh.sig}`);
        if (fh.readError) {
          incompleteReasons.push(`顶层文件 ${ent.name} 无法读取内容`);
        } else if (fh.skippedLarge) {
          incompleteReasons.push(`顶层文件 ${ent.name} 大于 4MB 仅比对大小与修改时间`);
        }
      }
    }
    const digest = crypto.createHash('sha256').update(entries.join('\n')).digest('hex');
    return {
      containerDir,
      excludedNames,
      digest,
      entries,
      complete: incompleteReasons.length === 0,
      incompleteReasons,
    };
  } catch (err) {
    return {
      containerDir,
      excludedNames,
      digest: '',
      entries: [],
      complete: false,
      incompleteReasons: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function verifyContainerShellUnchanged(
  before: ContainerShellSnapshot,
  childWorkspacePaths: string[]
): ReferenceRootVerificationItem | null {
  if (before.error) {
    return {
      dirPath: before.containerDir,
      detail: `无法完成多仓容器根目录核验（${before.error}）`,
      severity: 'violation',
    };
  }
  const after = snapshotContainerShell(before.containerDir, childWorkspacePaths);
  if (after.error) {
    return {
      dirPath: before.containerDir,
      detail: `多仓容器根目录执行后异常（${after.error}）`,
      severity: 'violation',
    };
  }
  if (after.digest !== before.digest) {
    const beforeSet = new Set(before.entries);
    const diffNames = after.entries
      .filter((e) => !beforeSet.has(e))
      .map((e) => e.split(':')[1] || e)
      .slice(0, 6);
    return {
      dirPath: before.containerDir,
      detail:
        diffNames.length > 0
          ? `多仓容器根目录出现新增或修改条目：${diffNames.join('、')}`
          : '多仓容器根目录顶层条目在实测期间发生变更',
      severity: 'violation',
    };
  }
  if (!before.complete || !after.complete) {
    const reasons = Array.from(
      new Set([...(before.incompleteReasons || []), ...(after.incompleteReasons || [])])
    ).slice(0, 4);
    return {
      dirPath: before.containerDir,
      detail: `多仓容器根目录抽样范围内未发现变化（${reasons.join('；') || '含未完整校验条目'}）`,
      severity: 'incomplete',
    };
  }
  return null;
}

interface FileQuickHashResult {
  sig: string;
  readError: boolean;
  skippedLarge: boolean;
}

function hashFileQuick(absPath: string, maxHashBytes = 4 * 1024 * 1024): FileQuickHashResult {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) {
      try {
        const linkTarget = fs.readlinkSync(absPath);
        return { sig: `SYMLINK:${linkTarget}`, readError: false, skippedLarge: false };
      } catch {
        return { sig: 'SYMLINK:ERR', readError: true, skippedLarge: false };
      }
    }
    if (!st.isFile()) return { sig: 'NONFILE', readError: false, skippedLarge: false };
    if (st.size > maxHashBytes) {
      return {
        sig: `L:${st.size}:${Math.round(st.mtimeMs)}`,
        readError: false,
        skippedLarge: true,
      };
    }
    const contentHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(absPath))
      .digest('hex');
    return {
      sig: `${st.size}:${Math.round(st.mtimeMs)}:${contentHash}`,
      readError: false,
      skippedLarge: false,
    };
  } catch {
    return { sig: 'ERR', readError: true, skippedLarge: false };
  }
}

function computeNonGitDirQuickDigest(
  rootDir: string,
  maxFiles = 2000
): {
  digest: string;
  complete: boolean;
  truncated: boolean;
  errorCount: number;
  skippedLargeCount: number;
  skippedTreeItems: boolean;
} {
  const entries: string[] = [];
  let visited = 0;
  let truncated = false;
  let errorCount = 0;
  let skippedLargeCount = 0;
  let skippedTreeItems = false;
  const skipDirs = new Set(['.git', 'node_modules', '.pnpm', 'dist', 'build', '.next', '.vite']);
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || visited >= maxFiles) {
      truncated = true;
      return;
    }
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      errorCount++;
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of items) {
      if (visited >= maxFiles) {
        truncated = true;
        break;
      }
      if (ent.isSymbolicLink()) {
        skippedTreeItems = true;
        continue;
      }
      if (ent.isDirectory() && skipDirs.has(ent.name)) {
        skippedTreeItems = true;
        continue;
      }
      const abs = path.join(dir, ent.name);
      const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
      try {
        const st = fs.lstatSync(abs);
        visited++;
        if (st.isDirectory()) {
          entries.push(`D:${rel}`);
          walk(abs, depth + 1);
        } else if (st.isFile()) {
          const fh = hashFileQuick(abs);
          if (fh.readError) errorCount++;
          if (fh.skippedLarge) skippedLargeCount++;
          entries.push(`F:${rel}:${fh.sig}`);
        }
      } catch {
        errorCount++;
      }
    }
  };
  walk(rootDir, 0);
  return {
    digest: crypto.createHash('sha256').update(entries.join('\n')).digest('hex'),
    complete: !truncated && errorCount === 0 && skippedLargeCount === 0 && !skippedTreeItems,
    truncated,
    errorCount,
    skippedLargeCount,
    skippedTreeItems,
  };
}

/**
 * Captures content-level digest of ALL tracked modifications (unstaged + staged) AND untracked files
 * inside a Git readonly reference repo so re-editing an already-dirty file is ALWAYS detected (P0-01).
 */
const GIT_IGNORED_SKIP_DIRS = new Set(['node_modules', '.pnpm', '.git']);

function isInsideSkippedIgnoredDir(relPath: string): boolean {
  const segs = relPath.split(/[\\/]/);
  return segs.some((s) => GIT_IGNORED_SKIP_DIRS.has(s));
}

async function computeGitContentSnapshot(
  dirPath: string,
  opts?: { includeIgnoredFiles?: boolean }
): Promise<{
  headOid: string;
  headRef: string;
  commonDir: string;
  statusPorcelain: string;
  gitContentDigest: string;
  complete: boolean;
  truncated: boolean;
  skippedLargeCount: number;
  skippedTreeItems: boolean;
  readErrorCount: number;
  probeError?: string;
}> {
  const includeIgnored = opts?.includeIgnoredFiles === true;
  const [
    headRes,
    symRes,
    commonRes,
    statusRes,
    diffUnstagedRes,
    diffStagedRes,
    untrackedRes,
    ignoredRes,
  ] = await Promise.all([
    runGit(dirPath, ['rev-parse', 'HEAD'], 6_000),
    runGit(dirPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 6_000),
    runGit(dirPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 6_000),
    runGit(dirPath, ['status', '--porcelain', '--untracked-files=all'], 8_000),
    runGit(dirPath, ['diff', '--binary', '--no-ext-diff', '--'], 12_000),
    runGit(dirPath, ['diff', '--cached', '--binary', '--no-ext-diff', '--'], 12_000),
    runGit(dirPath, ['ls-files', '--others', '--exclude-standard', '-z'], 8_000),
    includeIgnored
      ? runGit(
          dirPath,
          ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
          8_000
        )
      : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
  ]);
  // `symbolic-ref --quiet` exits 0 on a named branch and 1 on detached HEAD; any other exit is a probe failure.
  const symOk = symRes.exitCode === 0 || symRes.exitCode === 1;
  const headRef =
    symRes.exitCode === 0 && symRes.stdout.trim()
      ? `branch:${symRes.stdout.trim()}`
      : symRes.exitCode === 1
        ? 'detached'
        : '';
  const commonDir =
    commonRes.exitCode === 0 && commonRes.stdout.trim()
      ? normalizePathForCompare(commonRes.stdout.trim())
      : '';
  const failed =
    headRes.exitCode !== 0 ||
    !symOk ||
    commonRes.exitCode !== 0 ||
    statusRes.exitCode !== 0 ||
    diffUnstagedRes.exitCode !== 0 ||
    diffStagedRes.exitCode !== 0 ||
    untrackedRes.exitCode !== 0 ||
    (includeIgnored && ignoredRes.exitCode !== 0);

  const h = crypto.createHash('sha256');
  h.update(`H:${headRes.stdout.trim()}\0`);
  h.update(`R:${headRef}\0`);
  h.update(`G:${commonDir}\0`);
  h.update(`S:${statusRes.stdout}\0`);
  h.update(`U:${diffUnstagedRes.stdout}\0`);
  h.update(`C:${diffStagedRes.stdout}\0`);

  const untrackedFiles = untrackedRes.stdout
    .split('\0')
    .filter(Boolean)
    .sort();
  let truncated = false;
  let skippedLargeCount = 0;
  let skippedTreeItems = false;
  let readErrorCount = 0;
  const maxUntracked = 500;
  for (let i = 0; i < untrackedFiles.length; i++) {
    if (i >= maxUntracked) {
      truncated = true;
      break;
    }
    const rel = untrackedFiles[i];
    const fh = hashFileQuick(path.join(dirPath, rel));
    if (fh.readError) readErrorCount++;
    if (fh.skippedLarge) skippedLargeCount++;
    h.update(`N:${rel}:${fh.sig}\0`);
  }

  if (includeIgnored && ignoredRes.exitCode === 0) {
    const rawIgnored = ignoredRes.stdout.split('\0').filter(Boolean).sort();
    const scanIgnored: string[] = [];
    const maxIgnored = 500;
    const maxIgnoredDepth = 8;

    const walkIgnoredDir = (relDir: string, depth: number) => {
      if (scanIgnored.length >= maxIgnored) {
        truncated = true;
        return;
      }
      if (depth > maxIgnoredDepth) {
        truncated = true;
        return;
      }
      const absDir = path.join(dirPath, relDir);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name)
        );
      } catch {
        readErrorCount++;
        return;
      }
      for (const ent of entries) {
        if (scanIgnored.length >= maxIgnored) {
          truncated = true;
          return;
        }
        const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (ent.isDirectory() && !ent.isSymbolicLink()) {
          if (GIT_IGNORED_SKIP_DIRS.has(ent.name)) {
            skippedTreeItems = true;
            continue;
          }
          walkIgnoredDir(childRel, depth + 1);
        } else {
          scanIgnored.push(childRel);
        }
      }
    };

    for (const rawEntry of rawIgnored) {
      if (scanIgnored.length >= maxIgnored) {
        truncated = true;
        break;
      }
      const isDirEntry = rawEntry.endsWith('/');
      const rel = isDirEntry ? rawEntry.slice(0, -1) : rawEntry;
      if (!rel) continue;
      if (isInsideSkippedIgnoredDir(rel)) {
        skippedTreeItems = true;
        continue;
      }
      if (isDirEntry) {
        // Distinguish real directory vs symlinked directory (symlink hashed directly without following)
        try {
          const st = fs.lstatSync(path.join(dirPath, rel));
          if (st.isSymbolicLink()) {
            scanIgnored.push(rel);
          } else if (st.isDirectory()) {
            walkIgnoredDir(rel, 0);
          } else {
            scanIgnored.push(rel);
          }
        } catch {
          readErrorCount++;
        }
      } else {
        scanIgnored.push(rel);
      }
    }

    scanIgnored.sort();
    for (let i = 0; i < scanIgnored.length; i++) {
      if (i >= maxIgnored) {
        truncated = true;
        break;
      }
      const rel = scanIgnored[i];
      const fh = hashFileQuick(path.join(dirPath, rel));
      if (fh.readError) readErrorCount++;
      if (fh.skippedLarge) skippedLargeCount++;
      h.update(`I:${rel}:${fh.sig}\0`);
    }
  }

  return {
    headOid: headRes.exitCode === 0 ? headRes.stdout.trim() : '',
    headRef,
    commonDir,
    statusPorcelain: statusRes.exitCode === 0 ? statusRes.stdout : '',
    gitContentDigest: h.digest('hex'),
    complete:
      !failed && !truncated && !skippedTreeItems && skippedLargeCount === 0 && readErrorCount === 0,
    truncated,
    skippedLargeCount,
    skippedTreeItems,
    readErrorCount,
    probeError: failed
      ? 'Git 状态、分支引用或 Diff 探测命令返回非零退出码'
      : readErrorCount > 0
        ? `${readErrorCount} 个未追踪/忽略文件无法读取内容`
        : undefined,
  };
}

export async function snapshotReferenceRoots(
  referenceRoots: string[],
  opts?: { includeIgnoredFiles?: boolean }
): Promise<ReferenceRootSnapshot[]> {
  // Default true for readonly reference directories (catches `.gitignore`d `.env`/local file tampering!);
  // callers protecting writable worktrees during Reviewer live tests explicitly pass `false` so `.vite/` caches don't false-positive.
  const includeIgnoredFiles = opts?.includeIgnoredFiles !== false;
  const snaps: ReferenceRootSnapshot[] = [];
  for (const dirPath of referenceRoots) {
    if (!dirPath) continue;
    if (!fs.existsSync(dirPath)) {
      snaps.push({
        dirPath,
        isGit: false,
        includeIgnoredFiles,
        headOid: '',
        statusPorcelain: '',
        gitContentDigest: '',
        nonGitDigest: '',
        complete: false,
        missingBefore: true,
        probeError: '执行前只读参考目录不存在或无法访问',
      });
      continue;
    }
    const gitCheck = await inspectGitRepo(dirPath);
    if (!gitCheck.valid) {
      // P0-01: Never silently downgrade a failed Git probe into a normal non-Git snapshot!
      snaps.push({
        dirPath,
        isGit: true,
        includeIgnoredFiles,
        headOid: '',
        statusPorcelain: '',
        gitContentDigest: '',
        nonGitDigest: '',
        complete: false,
        gitProbeFailed: true,
        probeError: gitCheck.error || 'Git 仓库状态探测失败',
      });
      continue;
    }
    if (gitCheck.isGitRepo) {
      const g = await computeGitContentSnapshot(dirPath, { includeIgnoredFiles });
      snaps.push({
        dirPath,
        isGit: true,
        includeIgnoredFiles,
        headOid: g.headOid,
        headRef: g.headRef,
        commonDir: g.commonDir,
        statusPorcelain: g.statusPorcelain,
        gitContentDigest: g.gitContentDigest,
        nonGitDigest: '',
        complete: g.complete,
        truncated: g.truncated,
        skippedLargeCount: g.skippedLargeCount,
        skippedTreeItems: g.skippedTreeItems,
        probeError: g.probeError,
      });
    } else {
      const ng = computeNonGitDirQuickDigest(dirPath);
      snaps.push({
        dirPath,
        isGit: false,
        headOid: '',
        statusPorcelain: '',
        gitContentDigest: '',
        nonGitDigest: ng.digest,
        complete: ng.complete,
        truncated: ng.truncated,
        skippedLargeCount: ng.skippedLargeCount,
        skippedTreeItems: ng.skippedTreeItems,
        probeError: ng.errorCount > 0 ? `${ng.errorCount} 个条目无法读取` : undefined,
      });
    }
  }
  return snaps;
}

/**
 * Shared live precheck for ALL writable workspaces before spawning a writable CLI turn
 * (used by both `executeTurn` in manager.ts and AutoFix `runActorTurn` in cross-review.ts — closes P1-04).
 */
export async function precheckWritableRunWorkspaces(
  run: RunRecord,
  opts: {
    mode: RunMode;
    permissionMode: PermissionMode;
    actionLabel: string;
    checkDirectConflicts?: boolean;
    excludeRunId?: string;
  }
): Promise<RunExecutionRoots> {
  const execRoots = validateExecutionRootIsolation(run, {
    mode: opts.mode,
    permissionMode: opts.permissionMode,
  });
  const writableWorkspaces = getWritableRunWorkspaces(run);
  const multi = writableWorkspaces.length > 1;
  for (const ws of writableWorkspaces) {
    const wsPath = getEffectiveWorkspacePath(ws);
    const label = ws.repo_name || ws.repo_id || ws.id;
    if (!wsPath || !fs.existsSync(wsPath)) {
      throw new Error(`工作区「${label}」目录不存在或已被清理，请重建 Worktree`);
    }
    const wsRepo =
      ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID ? getRepoById(ws.repo_id) : undefined;
    const wsIsGit = isWorkspaceGit(ws);
    if (ws.workspace_mode === 'direct' && ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID) {
      if (opts.checkDirectConflicts) {
        const busyDirect = hasActiveDirectRunOnRepo(ws.repo_id, opts.excludeRunId);
        if (busyDirect) {
          throw new Error(
            `工作区「${label}」已有主目录直连任务 [${busyDirect.workitem_serial}] 正在运行，请等待其结束后再继续。`
          );
        }
      }
    }
    if (wsIsGit) {
      // P1-04: Enforce repo common-dir merge lock AND branch/identity protection on ALL Git workspaces
      // (both worktree and direct, even if legacy `ws.branch_name` is empty!)
      if (
        isRepoCommonMergeActive(wsPath) ||
        (wsRepo?.local_path && isRepoCommonMergeActive(wsRepo.local_path)) ||
        isRepoMergeActive(wsPath, opts.excludeRunId)
      ) {
        throw new Error(
          `仓库「${label}」当前正在执行本地分支合并，请等待合并完成后再执行「${opts.actionLabel}」。`
        );
      }
      await assertWorktreeBranchMatch(wsPath, ws.branch_name || '', {
        requireWritable: true,
        actionLabel: multi ? `${opts.actionLabel}（${label}）` : opts.actionLabel,
        branchRules: wsRepo,
        expectedRepoIdentity: ws.repo_common_dir || undefined,
      });
    } else if (ws.repo_id && ws.repo_id !== SCRATCH_REPO_ID) {
      const liveInsp = await inspectGitRepo(wsPath);
      if (!liveInsp.valid || liveInsp.isGitRepo) {
        throw new Error(
          liveInsp.isGitRepo
            ? `安全护栏拦截：目录「${label}」已变为 Git 仓库，已阻止可写执行，请先在「设置 → 本地项目」重新检测。`
            : `安全护栏拦截：目录「${label}」Git 状态异常（${liveInsp.error || '无法探测'}），已阻止可写执行。`
        );
      }
    }
  }
  return execRoots;
}

export interface ReferenceRootVerificationItem {
  dirPath: string;
  detail: string;
  severity: 'violation' | 'incomplete';
}

export async function verifyReferenceRootsUnchanged(
  before: ReferenceRootSnapshot[],
  opts?: { dirLabel?: string }
): Promise<ReferenceRootVerificationItem[]> {
  const dirLabel = (opts?.dirLabel || '只读参考目录').trim() || '只读参考目录';
  const items: ReferenceRootVerificationItem[] = [];
  for (const snap of before) {
    if (snap.missingBefore) {
      items.push({
        dirPath: snap.dirPath,
        detail: fs.existsSync(snap.dirPath)
          ? `${dirLabel}执行前不存在，但执行后出现了该路径，请核实`
          : snap.probeError || `执行前${dirLabel}不存在，无法完成变更核验`,
        severity: 'violation',
      });
      continue;
    }
    if (!snap.dirPath || !fs.existsSync(snap.dirPath)) {
      items.push({
        dirPath: snap.dirPath,
        detail: `${dirLabel}在执行后已不存在或被移动`,
        severity: 'violation',
      });
      continue;
    }
    if (snap.gitProbeFailed) {
      items.push({
        dirPath: snap.dirPath,
        detail: `无法完成${dirLabel}的 Git 核验（${snap.probeError || 'Git 状态异常'}），请人工确认该目录未被修改`,
        severity: 'violation',
      });
      continue;
    }
    if (snap.isGit) {
      const after = await computeGitContentSnapshot(snap.dirPath, {
        includeIgnoredFiles: snap.includeIgnoredFiles === true,
      });
      if (snap.probeError || after.probeError) {
        items.push({
          dirPath: snap.dirPath,
          detail: `无法完成${dirLabel}的完整 Git 核验（${after.probeError || snap.probeError}），请人工确认该目录未被修改`,
          severity: 'violation',
        });
        continue;
      }
      if (
        after.commonDir !== (snap.commonDir ?? after.commonDir) ||
        after.headRef !== (snap.headRef ?? after.headRef) ||
        after.headOid !== snap.headOid ||
        after.statusPorcelain !== snap.statusPorcelain ||
        after.gitContentDigest !== snap.gitContentDigest
      ) {
        const beforeLines = new Set(snap.statusPorcelain.split(/\r?\n/).filter(Boolean));
        const newLines = after.statusPorcelain
          .split(/\r?\n/)
          .filter((l) => l && !beforeLines.has(l))
          .slice(0, 8);
        const detail =
          snap.commonDir && after.commonDir !== snap.commonDir
            ? 'Git 仓库身份（common-dir）在执行后发生变更'
            : snap.headRef && after.headRef !== snap.headRef
              ? `分支引用发生变更（${snap.headRef} → ${after.headRef || 'unknown'}）`
              : after.headOid !== snap.headOid
                ? `HEAD 发生变更（${snap.headOid.slice(0, 7)} → ${after.headOid.slice(0, 7)}）`
                : newLines.length > 0
                  ? `检测到工作区新增/修改文件：${newLines.join('；')}`
                  : snap.includeIgnoredFiles
                    ? '检测到已有修改文件、未追踪文件或 .gitignore 忽略文件的内容发生变更'
                    : '检测到已有修改文件或未追踪文件的内容发生变更';
        items.push({ dirPath: snap.dirPath, detail, severity: 'violation' });
      } else if (!snap.complete || !after.complete) {
        const reasons: string[] = [];
        if (snap.truncated || after.truncated) reasons.push('未追踪/忽略文件超过 500 项已截断');
        const largeCnt = Math.max(snap.skippedLargeCount || 0, after.skippedLargeCount || 0);
        if (largeCnt > 0) reasons.push(`${largeCnt} 个大于 4MB 文件仅比对大小与修改时间`);
        if (snap.skippedTreeItems || after.skippedTreeItems) {
          reasons.push('已跳过 node_modules / .pnpm 等依赖目录中的忽略文件');
        }
        items.push({
          dirPath: snap.dirPath,
          detail: `Git ${dirLabel}抽样范围内未发现变化（${reasons.join('；') || '含未完整校验项'}${snap.includeIgnoredFiles ? '' : '；不含 .gitignore 忽略文件'}）`,
          severity: 'incomplete',
        });
      }
    } else {
      const after = computeNonGitDirQuickDigest(snap.dirPath);
      if (after.digest !== snap.nonGitDigest) {
        items.push({
          dirPath: snap.dirPath,
          detail: `${dirLabel}的文件内容或修改时间在执行后发生变化`,
          severity: 'violation',
        });
      } else if (snap.probeError || after.errorCount > 0) {
        items.push({
          dirPath: snap.dirPath,
          detail: `非 Git ${dirLabel}存在无法读取的条目（${snap.probeError || `${after.errorCount} 个条目`}），无法确认完整只读性`,
          severity: 'incomplete',
        });
      } else if (!snap.complete || !after.complete) {
        const reasons: string[] = [];
        if (snap.truncated || after.truncated) reasons.push('深度超过 6 层或文件超过 2000 项已抽样截断');
        const largeCnt = Math.max(snap.skippedLargeCount || 0, after.skippedLargeCount || 0);
        if (largeCnt > 0) reasons.push(`${largeCnt} 个大于 4MB 文件仅比对大小与修改时间`);
        if (snap.skippedTreeItems || after.skippedTreeItems) {
          reasons.push('已跳过 node_modules / dist / build 等产物目录或符号链接');
        }
        items.push({
          dirPath: snap.dirPath,
          detail: `非 Git ${dirLabel}抽样范围内未发现变化（${reasons.join('；')}）`,
          severity: 'incomplete',
        });
      }
    }
  }
  return items;
}

/**
 * Strictly validates HTTP input for `linkedWorkspaces` (P1-02).
 * Rejects invalid `access` / `workspaceMode` values with 400 instead of silently promoting to `write`!
 */
export function parseStrictLinkedWorkspacesInput(raw: unknown): LinkedWorkspaceInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw Object.assign(new Error('linkedWorkspaces 参数无效（必须为数组）'), { status: 400 });
  }
  if (raw.length > MAX_LINKED_WORKSPACES) {
    throw Object.assign(
      new Error(`单次会话最多支持联动 ${MAX_LINKED_WORKSPACES} 个附加目录（共 ${MAX_LINKED_WORKSPACES + 1} 个）`),
      { status: 400 }
    );
  }
  const out: LinkedWorkspaceInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error(`第 ${i + 1} 个联动目录配置无效`), { status: 400 });
    }
    const rec = item as Record<string, unknown>;
    const repoId = typeof rec.repoId === 'string' ? rec.repoId.trim() : '';
    if (!repoId || repoId === SCRATCH_REPO_ID) {
      throw Object.assign(new Error(`第 ${i + 1} 个联动目录缺少有效的项目 ID`), { status: 400 });
    }
    let access: RunWorkspaceAccess = 'write';
    if (rec.access !== undefined) {
      if (rec.access !== 'write' && rec.access !== 'readonly') {
        throw Object.assign(
          new Error(`第 ${i + 1} 个联动目录的 access 参数无效（仅允许 write 或 readonly）`),
          { status: 400 }
        );
      }
      access = rec.access;
    }
    let workspaceMode: WorkspaceMode = access === 'readonly' ? 'direct' : 'worktree';
    if (rec.workspaceMode !== undefined) {
      if (rec.workspaceMode !== 'worktree' && rec.workspaceMode !== 'direct') {
        throw Object.assign(
          new Error(`第 ${i + 1} 个联动目录的 workspaceMode 参数无效（仅允许 worktree 或 direct）`),
          { status: 400 }
        );
      }
      workspaceMode = access === 'readonly' ? 'direct' : rec.workspaceMode;
    }
    if (rec.baseBranch !== undefined && typeof rec.baseBranch !== 'string') {
      throw Object.assign(new Error(`第 ${i + 1} 个联动目录的 baseBranch 参数无效`), { status: 400 });
    }
    const baseBranch =
      typeof rec.baseBranch === 'string' ? normalizeBranchName(rec.baseBranch) : '';
    out.push({
      repoId,
      access,
      workspaceMode,
      ...(baseBranch && access === 'write' && workspaceMode === 'worktree' ? { baseBranch } : {}),
    });
  }
  return out;
}

export function sanitizeLinkedWorkspacePrefs(raw: unknown): LinkedWorkspaceInput[] {
  if (!Array.isArray(raw)) return [];
  const out: LinkedWorkspaceInput[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const repoId = typeof rec.repoId === 'string' ? rec.repoId.trim() : '';
    if (!repoId || repoId === SCRATCH_REPO_ID || seen.has(repoId)) continue;
    // Never silently promote an unknown/corrupt `access` enum to `write` (P1-02)
    if (rec.access !== undefined && rec.access !== 'write' && rec.access !== 'readonly') {
      continue;
    }
    if (
      rec.workspaceMode !== undefined &&
      rec.workspaceMode !== 'worktree' &&
      rec.workspaceMode !== 'direct'
    ) {
      continue;
    }
    seen.add(repoId);
    const access: RunWorkspaceAccess = rec.access === 'readonly' ? 'readonly' : 'write';
    const workspaceMode: WorkspaceMode =
      access === 'readonly' ? 'direct' : rec.workspaceMode === 'direct' ? 'direct' : 'worktree';
    const baseBranch =
      typeof rec.baseBranch === 'string' ? normalizeBranchName(rec.baseBranch) : '';
    out.push({
      repoId,
      access,
      workspaceMode,
      ...(baseBranch && access === 'write' && workspaceMode === 'worktree' ? { baseBranch } : {}),
    });
    if (out.length >= MAX_LINKED_WORKSPACES) break;
  }
  return out;
}

/**
 * Validate and normalize primary + linked workspace selections BEFORE creating any worktree or DB row.
 * Rejects duplicate repo IDs, duplicate physical paths, parent/child path overlaps, and shared Git common-dirs.
 */
export async function validateAndPlanRunWorkspaces(opts: {
  runId: string;
  primaryRepo: RepoRecord;
  primaryWorkspaceMode: WorkspaceMode;
  primaryBaseBranch?: string;
  linkedWorkspaces?: LinkedWorkspaceInput[];
}): Promise<PlannedWorkspaceSpec[]> {
  const linkedInputs = opts.linkedWorkspaces || [];
  if (linkedInputs.length > MAX_LINKED_WORKSPACES) {
    throw Object.assign(
      new Error(`单次会话最多支持联动 ${MAX_LINKED_WORKSPACES} 个附加目录（共 ${MAX_LINKED_WORKSPACES + 1} 个）`),
      { status: 400 }
    );
  }

  const primaryIsGit = opts.primaryRepo.is_git !== false;
  const primarySpec: PlannedWorkspaceSpec = {
    id: `${opts.runId}:primary`,
    repo: opts.primaryRepo,
    role: 'primary',
    access: 'write',
    workspaceMode: primaryIsGit ? opts.primaryWorkspaceMode : 'direct',
    baseBranch: primaryIsGit
      ? normalizeBranchName(opts.primaryBaseBranch || opts.primaryRepo.base_branch || 'develop') ||
        'develop'
      : '',
    isGit: primaryIsGit,
    sortOrder: 0,
  };

  const specs: PlannedWorkspaceSpec[] = [primarySpec];

  for (let i = 0; i < linkedInputs.length; i++) {
    const raw = linkedInputs[i];
    const repoId = String(raw?.repoId || '').trim();
    if (!repoId || repoId === SCRATCH_REPO_ID) {
      throw Object.assign(new Error('联动目录配置缺少有效的项目 ID'), { status: 400 });
    }
    const repo = getRepoById(repoId);
    if (!repo) {
      throw Object.assign(new Error(`未找到联动项目配置：${repoId}`), { status: 404 });
    }
    if (!repo.local_path || !fs.existsSync(repo.local_path)) {
      throw Object.assign(new Error(`联动项目「${repo.name}」的本地目录不存在：${repo.local_path}`), {
        status: 400,
      });
    }
    if (
      raw.access !== undefined &&
      raw.access !== 'write' &&
      raw.access !== 'readonly'
    ) {
      throw Object.assign(
        new Error(`联动项目「${repo.name}」的 access 参数无效（仅允许 write 或 readonly）`),
        { status: 400 }
      );
    }
    if (
      raw.workspaceMode !== undefined &&
      raw.workspaceMode !== 'worktree' &&
      raw.workspaceMode !== 'direct'
    ) {
      throw Object.assign(
        new Error(`联动项目「${repo.name}」的 workspaceMode 参数无效（仅允许 worktree 或 direct）`),
        { status: 400 }
      );
    }
    const access: RunWorkspaceAccess = raw.access === 'readonly' ? 'readonly' : 'write';
    const isGit = repo.is_git !== false;
    // Readonly linked workspaces NEVER create worktrees; non-Git repos always run direct
    const workspaceMode: WorkspaceMode =
      access === 'readonly' || !isGit
        ? 'direct'
        : raw.workspaceMode === 'direct'
          ? 'direct'
          : 'worktree';
    const baseBranch =
      isGit && access === 'write'
        ? normalizeBranchName(raw.baseBranch || repo.base_branch || 'develop') || 'develop'
        : '';

    specs.push({
      id: `${opts.runId}:ws${i + 1}`,
      repo,
      role: 'linked',
      access,
      workspaceMode,
      baseBranch,
      isGit,
      sortOrder: i + 1,
    });
  }

  // Enforce uniqueness across repo ID, physical directory / nesting overlap, and Git common-dir
  const seenRepoIds = new Map<string, string>();
  const seenPhysKeys = new Map<string, string>();
  const seenCommonDirs = new Map<string, string>();
  const seenResolvedPaths: Array<{ name: string; rawPath: string }> = [];

  for (const spec of specs) {
    const label = spec.repo.name || spec.repo.id;
    const prevById = seenRepoIds.get(spec.repo.id);
    if (prevById) {
      throw Object.assign(
        new Error(`项目「${label}」已被重复选择，请勿在同一会话中绑定同一个项目两次`),
        { status: 400 }
      );
    }
    seenRepoIds.set(spec.repo.id, label);

    const physKey = normalizePhysicalRepoKey(spec.repo.local_path);
    if (physKey) {
      const prevByPhys = seenPhysKeys.get(physKey);
      if (prevByPhys) {
        throw Object.assign(
          new Error(`项目「${prevByPhys}」与「${label}」指向同一物理目录或同一 Git 仓库，禁止同时绑定`),
          { status: 400 }
        );
      }
      seenPhysKeys.set(physKey, label);
    }

    for (const prev of seenResolvedPaths) {
      if (
        isSameOrChildPath(prev.rawPath, spec.repo.local_path) ||
        isSameOrChildPath(spec.repo.local_path, prev.rawPath)
      ) {
        throw Object.assign(
          new Error(`项目「${prev.name}」与「${label}」存在目录包含或路径重叠，禁止在同一会话中同时绑定`),
          { status: 400 }
        );
      }
    }
    seenResolvedPaths.push({ name: label, rawPath: spec.repo.local_path });

    const commonDir =
      (await getGitCommonDir(spec.repo.local_path)) || resolveGitCommonDirSync(spec.repo.local_path);
    if (commonDir) {
      const prevByCommon = seenCommonDirs.get(commonDir);
      if (prevByCommon) {
        throw Object.assign(
          new Error(
            `项目「${prevByCommon}」与「${label}」属于同一个底层 Git 仓库（common-dir 相同），禁止在同一会话中重复绑定`
          ),
          { status: 400 }
        );
      }
      seenCommonDirs.set(commonDir, label);
    }
  }

  // P1-05: Pre-check BEFORE creating any worktree/container/marker that NO readonly reference dir
  // overlaps `WORKTREES_DIR` (when any worktree will be created) or `RUN_ASSETS_DIR/<runId>`!
  const readonlySpecs = specs.filter((s) => s.access === 'readonly');
  if (readonlySpecs.length > 0) {
    const toReal = (p: string): string => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const willCreateWorktree = specs.some(
      (s) => s.access === 'write' && s.isGit && s.workspaceMode === 'worktree'
    );
    const managedRootsToCheck: Array<{ label: string; dir: string }> = [
      { label: '运行资产目录', dir: toReal(path.join(RUN_ASSETS_DIR, opts.runId)) },
    ];
    if (willCreateWorktree) {
      managedRootsToCheck.push({ label: '托管 Worktree 目录', dir: toReal(WORKTREES_DIR) });
    }
    for (const roSpec of readonlySpecs) {
      const refReal = toReal(roSpec.repo.local_path);
      for (const managed of managedRootsToCheck) {
        if (isSameOrChildPath(refReal, managed.dir) || isSameOrChildPath(managed.dir, refReal)) {
          throw Object.assign(
            new Error(
              `安全拦截：只读参考目录「${roSpec.repo.name}」(${roSpec.repo.local_path}) 与工作台${managed.label}存在路径重叠，已中止初始化（未写入任何文件）`
            ),
            { status: 400 }
          );
        }
      }
    }
  }

  return specs;
}

/**
 * Generates/updates `.data/run-assets/<runId>/workspace.code-workspace` for VS Code Multi-Root open.
 */
export function generateRunVsCodeWorkspaceFile(run: RunRecord): string {
  const workspaces = resolveRunWorkspaces(run);
  const folders: Array<{ name: string; path: string }> = [];
  const readonlyPatterns: Record<string, boolean> = {};
  const seen = new Set<string>();

  for (const ws of workspaces) {
    const dir = getEffectiveWorkspacePath(ws);
    if (!dir || !fs.existsSync(dir)) continue;
    const norm = normalizePathForCompare(dir);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const label = ws.repo_name || path.basename(dir);
    const resolvedDir = path.resolve(dir);
    folders.push({
      name: ws.access === 'readonly' ? `${label} (只读参考)` : label,
      path: resolvedDir,
    });
    if (ws.access === 'readonly') {
      const posixPath = resolvedDir.replace(/\\/g, '/').replace(/\/+$/, '');
      readonlyPatterns[`${posixPath}/**`] = true;
    }
  }

  if (folders.length === 0) {
    throw Object.assign(new Error('当前会话没有可打开的有效工作目录'), { status: 400 });
  }

  const assetsDir = ensureVerifiedRunAssetsSubdir(run.id);
  const settings: Record<string, unknown> =
    Object.keys(readonlyPatterns).length > 0
      ? { 'files.readonlyInclude': readonlyPatterns }
      : {};
  const content = JSON.stringify({ folders, settings }, null, 2);
  return writeVerifiedRunAssetFile(assetsDir, 'workspace.code-workspace', `${content}\n`, {
    mode: 'replace',
  });
}

/**
 * Resets settled `delivery_status` back to `'pending'` on any writable Git workspace that became dirty
 * OR advanced its HEAD beyond `delivered_head_oid` after a write turn (P1-07).
 */
export async function invalidateModifiedWorkspaceDeliveries(run: RunRecord): Promise<void> {
  for (const ws of getWritableGitRunWorkspaces(run)) {
    if (ws.delivery_status === 'pending') continue;
    const wp = getEffectiveWorkspacePath(ws);
    if (!wp || !fs.existsSync(wp)) continue;
    let shouldInvalidate = await hasDirtyWorktree(wp).catch(() => false);
    if (!shouldInvalidate && ws.delivered_head_oid) {
      const headRes = await runGit(wp, ['rev-parse', 'HEAD'], 6_000).catch(() => null);
      const liveHead = headRes && headRes.exitCode === 0 ? headRes.stdout.trim() : '';
      if (liveHead && liveHead !== ws.delivered_head_oid) {
        shouldInvalidate = true;
      }
    }
    if (shouldInvalidate) {
      updateRunWorkspace(run.id, ws.id, { delivery_status: 'pending', delivered_head_oid: '' });
    }
  }
}

/**
 * Determines whether a run should automatically transition to `completed` after a workspace delivery.
 * Uniformly enforces dirty-tree, `delivered_head_oid`, and remote-ref verification across BOTH
 * single-workspace and multi-workspace Git runs (P1-07).
 */
export async function computeShouldAutoCompleteRun(
  run: RunRecord,
  justDelivered?: {
    workspaceId: string;
    status: RunWorkspaceDeliveryStatus;
    deliveredHeadOid: string;
    remoteVerified?: boolean;
  }
): Promise<boolean> {
  const writableGit = getWritableGitRunWorkspaces(run);
  if (writableGit.length === 0) return true;
  const settledStates = new Set(['pushed', 'merged', 'mr_created', 'skipped']);
  for (const ws of writableGit) {
    const effectiveStatus =
      justDelivered && justDelivered.workspaceId === ws.id
        ? justDelivered.status
        : ws.delivery_status;
    const effectiveDeliveredOid =
      justDelivered && justDelivered.workspaceId === ws.id
        ? justDelivered.deliveredHeadOid
        : ws.delivered_head_oid || '';
    const isSettled = settledStates.has(effectiveStatus);
    // P1-02: Local-only commits are NEVER settled/auto-completable even if working tree is clean or base ref is missing
    if (effectiveStatus === 'local_committed') {
      return false;
    }
    // P1-07: Fail closed uniformly whenever an actual delivery status lacks a recorded delivered_head_oid
    if (
      (effectiveStatus === 'merged' ||
        effectiveStatus === 'pushed' ||
        effectiveStatus === 'mr_created') &&
      !effectiveDeliveredOid
    ) {
      return false;
    }
    const wtPath = getEffectiveWorkspacePath(ws);
    if (!wtPath || !fs.existsSync(wtPath)) {
      if (!isSettled) return false;
      // R2-P1-01: Even when a worktree was cleaned up, fail closed unless we positively verify
      // the bound branch in the identity-verified main repo either matches `effectiveDeliveredOid`
      // or has genuinely been deleted (`git rev-parse --verify --quiet` exitCode === 1).
      if (effectiveStatus !== 'skipped' && ws.branch_name && effectiveDeliveredOid) {
        const repo = ws.repo_id ? getRepoById(ws.repo_id) : undefined;
        if (!repo?.local_path || !fs.existsSync(repo.local_path)) {
          return false;
        }
        const expectedFp = ws.repo_common_dir || (ws.role === 'primary' ? run.repo_common_dir : '');
        if (!expectedFp) {
          return false;
        }
        let repoMatches = false;
        try {
          repoMatches = await matchesRepoIdentityFingerprint(expectedFp, repo.local_path);
        } catch {
          repoMatches = false;
        }
        if (!repoMatches) {
          return false;
        }
        const branchRefRes = await runGit(
          repo.local_path,
          ['rev-parse', '--verify', '--quiet', `refs/heads/${ws.branch_name}`],
          6_000
        ).catch(() => null);
        if (!branchRefRes || branchRefRes.executionError || branchRefRes.timedOut) {
          return false;
        }
        if (branchRefRes.exitCode === 0) {
          if (branchRefRes.stdout.trim() !== effectiveDeliveredOid) {
            return false;
          }
        } else if (branchRefRes.exitCode !== 1) {
          // Non-1 exit code indicates a Git/repo error rather than a genuinely deleted branch -> fail closed
          return false;
        }
      }
      continue;
    }
    try {
      // Fail closed on dirty working tree / index (independent of diff truncation)
      const statusRes = await runGit(wtPath, ['status', '--porcelain', '--untracked-files=normal'], 6_000);
      if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
        return false;
      }
      if (isSettled) {
        if (effectiveStatus === 'skipped') {
          continue;
        }
        // P1-07: Check recorded `delivered_head_oid` across ALL settled states (including `merged`, `pushed`, `mr_created`)!
        const headRes = await runGit(wtPath, ['rev-parse', 'HEAD'], 6_000);
        if (headRes.exitCode !== 0) return false;
        const liveHead = headRes.stdout.trim();
        if (liveHead !== effectiveDeliveredOid) {
          return false;
        }
        const justVerifiedLiveRemote = Boolean(
          justDelivered && justDelivered.workspaceId === ws.id && justDelivered.remoteVerified
        );
        if (
          !justVerifiedLiveRemote &&
          (effectiveStatus === 'pushed' || effectiveStatus === 'mr_created') &&
          ws.branch_name
        ) {
          const remoteRef = `refs/remotes/origin/${ws.branch_name}`;
          const hasRemote = await runGit(wtPath, ['rev-parse', '--verify', '--quiet', remoteRef], 6_000);
          if (hasRemote.executionError || hasRemote.timedOut) {
            // Git timeout / spawn / execution failure -> fail closed unconditionally!
            return false;
          }
          if (hasRemote.exitCode !== 0) {
            // Only treat exitCode === 1 (git rev-parse --verify --quiet ref missing) as genuinely absent ref;
            // any other non-zero exit code (e.g. 128 repo error) fails closed!
            if (hasRemote.exitCode !== 1 || !effectiveDeliveredOid) return false;
          } else {
            const aheadRemote = await runGit(
              wtPath,
              ['rev-list', '--count', `${remoteRef}..HEAD`],
              6_000
            );
            if (aheadRemote.exitCode !== 0) return false;
            const unpushedCount = Number(aheadRemote.stdout.trim());
            if (!Number.isFinite(unpushedCount) || unpushedCount > 0) return false;
          }
        }
        continue;
      }
      // P1-02: For unsettled `pending` workspaces, fail closed if bound branch is missing,
      // checked-out branch drifted from bound branch, OR configured base branch cannot be resolved!
      if (!ws.branch_name) {
        return false;
      }
      const curBranchRes = await runGit(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD'], 6_000);
      if (curBranchRes.exitCode !== 0 || curBranchRes.stdout.trim() !== ws.branch_name) {
        return false;
      }
      const baseRef = ws.base_branch || 'develop';
      let baseRefResolved = false;
      for (const candidate of [`origin/${baseRef}`, baseRef]) {
        const mb = await runGit(wtPath, ['merge-base', candidate, 'HEAD'], 6_000);
        if (mb.exitCode === 0 && mb.stdout.trim()) {
          baseRefResolved = true;
          break;
        }
      }
      if (!baseRefResolved) {
        return false;
      }
      const diff = await getWorktreeDiff(wtPath, baseRef);
      const hasChanges =
        diff.hasUncommitted ||
        diff.files.length > 0 ||
        (diff.commitCountAhead || 0) > 0 ||
        Boolean(diff.patch.trim());
      if (hasChanges) return false;
    } catch {
      return false;
    }
  }
  return true;
}
