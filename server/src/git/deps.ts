import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorktreeDepsMode } from '../db/index.js';
import { isNonSymlinkDirectory } from '../run-assets.js';
import { killChildProcessTree, resolveCliSpawnSpec, shouldHideChildWindow } from '../runners/detect.js';
import { runGit, type GitCommandResult } from './exec.js';
import { resolveSafeWorktreeCandidatePath } from './worktree-path-guard.js';
import {
  getWorktreeRegistryEntry,
  isManagedWorktreePath,
  recordWorktreeRegistryEntry,
  unlinkRecordedWorktreeNodeModules,
} from './worktree-registry.js';

export { resolveSafeWorktreeCandidatePath };

export type NodePackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

export interface WorktreeDepsDetection {
  hasPackageJson: boolean;
  packageManager: NodePackageManager | null;
  hasLockfile: boolean;
  hasModuleFederation: boolean;
  hasViteOrBundler: boolean;
  isWorkspace: boolean;
  reason: string;
}

const MF_PKG_RE = /^@module-federation\/|vite-plugin-federation|@originjs\/vite-plugin-federation/i;
const VITE_BUNDLER_PKGS = new Set([
  'vite',
  'vitest',
  'nuxt',
  'next',
  '@vitejs/plugin-vue',
  '@vitejs/plugin-react',
  '@vitejs/plugin-react-swc',
]);
const VITE_CONFIG_FILES = [
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mts',
  'vite.config.mjs',
  'vite.config.cts',
  'vite.config.cjs',
];

function readPkgJsonSafe(pkgPath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(pkgPath)) return null;
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function hasViteConfigInDir(dirPath: string): boolean {
  return VITE_CONFIG_FILES.some((name) => fs.existsSync(path.join(dirPath, name)));
}

export function detectWorktreeProjectDeps(dirPath: string): WorktreeDepsDetection {
  const rootPkgPath = path.join(dirPath, 'package.json');
  const rootPkg = readPkgJsonSafe(rootPkgPath);
  if (!rootPkg) {
    return {
      hasPackageJson: false,
      packageManager: null,
      hasLockfile: false,
      hasModuleFederation: false,
      hasViteOrBundler: false,
      isWorkspace: false,
      reason: '',
    };
  }

  let packageManager: NodePackageManager | null = null;
  let hasLockfile = false;
  if (fs.existsSync(path.join(dirPath, 'pnpm-lock.yaml'))) {
    packageManager = 'pnpm';
    hasLockfile = true;
  } else if (fs.existsSync(path.join(dirPath, 'yarn.lock'))) {
    packageManager = 'yarn';
    hasLockfile = true;
  } else if (
    fs.existsSync(path.join(dirPath, 'bun.lock')) ||
    fs.existsSync(path.join(dirPath, 'bun.lockb'))
  ) {
    packageManager = 'bun';
    hasLockfile = true;
  } else if (
    fs.existsSync(path.join(dirPath, 'package-lock.json')) ||
    fs.existsSync(path.join(dirPath, 'npm-shrinkwrap.json'))
  ) {
    packageManager = 'npm';
    hasLockfile = true;
  } else {
    const pmField = typeof rootPkg.packageManager === 'string' ? rootPkg.packageManager.toLowerCase() : '';
    if (pmField.startsWith('pnpm')) packageManager = 'pnpm';
    else if (pmField.startsWith('yarn')) packageManager = 'yarn';
    else if (pmField.startsWith('bun')) packageManager = 'bun';
    else if (fs.existsSync(path.join(dirPath, 'pnpm-workspace.yaml'))) packageManager = 'pnpm';
    else packageManager = 'npm';
  }

  const isWorkspace = Boolean(
    fs.existsSync(path.join(dirPath, 'pnpm-workspace.yaml')) ||
      Array.isArray(rootPkg.workspaces) ||
      (rootPkg.workspaces && typeof rootPkg.workspaces === 'object')
  );

  let hasModuleFederation = false;
  let hasViteOrBundler = hasViteConfigInDir(dirPath);

  const inspectPkg = (pkg: Record<string, unknown> | null) => {
    if (!pkg) return;
    for (const sec of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
      const bag = pkg[sec];
      if (!bag || typeof bag !== 'object') continue;
      for (const depName of Object.keys(bag as Record<string, unknown>)) {
        if (MF_PKG_RE.test(depName)) hasModuleFederation = true;
        if (VITE_BUNDLER_PKGS.has(depName.toLowerCase())) hasViteOrBundler = true;
      }
    }
  };

  inspectPkg(rootPkg);

  // Inspect common workspace / monorepo child folders (bounded, shallow, <2ms)
  const candidateDirs: string[] = [];
  for (const single of ['web', 'client', 'frontend', 'app']) {
    const sub = path.join(dirPath, single);
    if (fs.existsSync(sub)) candidateDirs.push(sub);
  }
  for (const container of ['apps', 'packages']) {
    const base = path.join(dirPath, container);
    if (!fs.existsSync(base)) continue;
    try {
      const entries = fs.readdirSync(base, { withFileTypes: true });
      for (const ent of entries) {
        if (candidateDirs.length >= 24) break;
        if (ent.isDirectory() && !ent.isSymbolicLink() && !ent.name.startsWith('.')) {
          candidateDirs.push(path.join(base, ent.name));
        }
      }
    } catch {
      // ignore unreadable workspace dir
    }
  }
  for (const subDir of candidateDirs) {
    if (hasModuleFederation && hasViteOrBundler) break;
    if (!hasViteOrBundler && hasViteConfigInDir(subDir)) hasViteOrBundler = true;
    inspectPkg(readPkgJsonSafe(path.join(subDir, 'package.json')));
  }

  const reasons: string[] = [];
  if (hasModuleFederation) reasons.push('Module Federation');
  if (hasViteOrBundler) reasons.push('Vite / 前端构建');
  if (isWorkspace && reasons.length === 0) reasons.push('Monorepo Workspace');

  return {
    hasPackageJson: true,
    packageManager,
    hasLockfile,
    hasModuleFederation,
    hasViteOrBundler,
    isWorkspace,
    reason: reasons.join(' + '),
  };
}

export function resolveEffectiveWorktreeDepsMode(
  repoMode: WorktreeDepsMode | undefined,
  dirPath: string,
  opts?: { hasBinary?: (pm: NodePackageManager) => boolean }
): {
  effectiveMode: 'install' | 'link' | 'none';
  detection: WorktreeDepsDetection;
  autoReason?: string;
} {
  const mode: WorktreeDepsMode =
    repoMode === 'install' || repoMode === 'link' || repoMode === 'none' ? repoMode : 'auto';
  const detection = detectWorktreeProjectDeps(dirPath);
  const hasBinary = opts?.hasBinary ?? ((pm: NodePackageManager) => Boolean(resolveCliSpawnSpec(pm)));

  if (mode === 'none') {
    return { effectiveMode: 'none', detection, autoReason: '仓库配置为不自动挂载或安装依赖' };
  }
  if (mode === 'link') {
    return { effectiveMode: 'link', detection };
  }
  if (mode === 'install') {
    if (!detection.hasPackageJson) {
      return {
        effectiveMode: 'none',
        detection,
        autoReason: '未检测到 package.json，跳过依赖安装',
      };
    }
    return { effectiveMode: 'install', detection, autoReason: '仓库已配置为独立安装依赖' };
  }

  // mode === 'auto'
  if (!detection.hasPackageJson || !detection.packageManager) {
    return { effectiveMode: 'link', detection };
  }
  if (detection.hasModuleFederation && hasBinary(detection.packageManager)) {
    return {
      effectiveMode: 'install',
      detection,
      autoReason: `检测到 Module Federation (${detection.packageManager})，自动独立安装依赖以避免目录联接路径拦截`,
    };
  }
  if (
    (detection.packageManager === 'pnpm' || detection.packageManager === 'bun') &&
    (detection.hasViteOrBundler || detection.isWorkspace) &&
    hasBinary(detection.packageManager)
  ) {
    return {
      effectiveMode: 'install',
      detection,
      autoReason: `检测到 ${detection.reason || '前端工程'} (${detection.packageManager})，自动独立安装隔离依赖（硬链接缓存）`,
    };
  }
  return { effectiveMode: 'link', detection };
}

export interface InstallWorktreeDepsResult {
  ok: boolean;
  skipped?: boolean;
  aborted?: boolean;
  commandLabel: string;
  durationMs: number;
  note: string;
  warning?: string;
}

export async function installWorktreeDependencies(
  worktreePath: string,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<InstallWorktreeDepsResult> {
  const detection = detectWorktreeProjectDeps(worktreePath);
  if (!detection.hasPackageJson || !detection.packageManager) {
    return {
      ok: true,
      skipped: true,
      commandLabel: '',
      durationMs: 0,
      note: '未检测到 package.json，跳过依赖安装',
    };
  }
  const pm = detection.packageManager;
  const spec = resolveCliSpawnSpec(pm);
  if (!spec) {
    return {
      ok: false,
      commandLabel: pm,
      durationMs: 0,
      note: '',
      warning: `本机未找到 ${pm} 命令，已跳过独立依赖安装（可在工作目录手动安装）`,
    };
  }

  const args =
    pm === 'pnpm'
      ? detection.hasLockfile
        ? ['install', '--frozen-lockfile', '--prefer-offline']
        : ['install', '--prefer-offline']
      : pm === 'yarn'
        ? detection.hasLockfile
          ? ['install', '--frozen-lockfile', '--prefer-offline']
          : ['install', '--prefer-offline']
        : pm === 'bun'
          ? detection.hasLockfile
            ? ['install', '--frozen-lockfile']
            : ['install']
          : detection.hasLockfile
            ? ['ci', '--prefer-offline']
            : ['install', '--prefer-offline'];
  const commandLabel = `${pm} ${args.join(' ')}`;

  if (options?.signal?.aborted) {
    return {
      ok: false,
      aborted: true,
      commandLabel,
      durationMs: 0,
      note: '',
      warning: '依赖安装已中止',
    };
  }

  const started = Date.now();
  const timeoutMs = options?.timeoutMs ?? 180_000;
  return new Promise<InstallWorktreeDepsResult>((resolve) => {
    const isPosix = process.platform !== 'win32';
    const child = spawn(spec.command, [...spec.prefixArgs, ...args], {
      cwd: worktreePath,
      shell: spec.shell,
      detached: isPosix,
      windowsHide: shouldHideChildWindow(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: 'true' },
    });

    let output = '';
    const cap = 40_000;
    const append = (chunk: string) => {
      if (output.length < cap) output += chunk.slice(0, cap - output.length);
    };
    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', append);

    let settled = false;
    let aborted = false;
    let timedOut = false;

    const killTree = () => {
      killChildProcessTree(child);
    };

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
      const durationMs = Date.now() - started;
      if (aborted) {
        resolve({
          ok: false,
          aborted: true,
          commandLabel,
          durationMs,
          note: '',
          warning: '依赖安装已中止',
        });
        return;
      }
      if (code === 0) {
        resolve({
          ok: true,
          commandLabel,
          durationMs,
          note: `已独立安装隔离依赖（${pm}，${(durationMs / 1000).toFixed(1)}s）`,
        });
        return;
      }
      const tail = output
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-4)
        .join(' | ')
        .slice(0, 260);
      resolve({
        ok: false,
        commandLabel,
        durationMs,
        note: '',
        warning: timedOut
          ? `独立依赖安装超时（>${Math.round(timeoutMs / 1000)}s）：${commandLabel}`
          : `独立依赖安装失败（${commandLabel}，退出码 ${code}）${tail ? `：${tail}` : ''}`,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      setTimeout(() => finish(124), 2_000);
    }, timeoutMs);

    child.on('error', (err) => {
      output += err.message;
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });
  });
}

/**
 * Strictly inspects historical/candidate `linkedNodeModules` paths for install safety:
 * - `replaced`: path currently exists on disk as a non-symlink (ordinary file or ordinary directory)
 * - `unverifiable`: path failed safe-candidate validation (e.g. parent junction) OR `lstatSync`
 *   failed with a non-ENOENT OS error (fail-closed: never silently treated as missing!).
 */
export function inspectHistoricalLinkedPathsForInstall(
  worktreePath: string,
  candidateRelPaths?: string[]
): { replaced: string[]; unverifiable: string[] } {
  if (!worktreePath || !isNonSymlinkDirectory(worktreePath)) {
    return { replaced: [], unverifiable: ['(worktree 根目录异常)'] };
  }
  const rawList =
    candidateRelPaths !== undefined
      ? candidateRelPaths
      : getWorktreeRegistryEntry(worktreePath)?.linkedNodeModules || [];
  const replaced: string[] = [];
  const unverifiable: string[] = [];
  const seen = new Set<string>();
  for (const rawRel of rawList) {
    if (!rawRel) continue;
    const key = rawRel.replace(/\\/g, '/').replace(/\/+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    const safe = resolveSafeWorktreeCandidatePath(worktreePath, rawRel);
    if (!safe) {
      unverifiable.push(rawRel);
      continue;
    }
    try {
      const st = fs.lstatSync(safe.fullPath);
      if (!st.isSymbolicLink()) {
        replaced.push(safe.normRel);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        unverifiable.push(safe.normRel);
      }
    }
  }
  return { replaced, unverifiable };
}

/**
 * Detects any historically recorded `linkedNodeModules` path that still exists on disk as a
 * non-symlink (i.e. replaced by an ordinary file or ordinary directory) inside `worktreePath`.
 */
export function findReplacedHistoricalLinkedPaths(worktreePath: string): string[] {
  return inspectHistoricalLinkedPathsForInstall(worktreePath).replaced;
}

export function findLinkedNodeModulesInWorktree(worktreePath: string): string[] {
  if (!worktreePath || !isNonSymlinkDirectory(worktreePath)) return [];
  const candidates = new Set<string>();
  const entry = getWorktreeRegistryEntry(worktreePath);
  for (const rel of entry?.linkedNodeModules || []) {
    if (rel) candidates.add(rel.replace(/\\/g, '/'));
  }
  candidates.add('node_modules');
  for (const single of ['web', 'server', 'client', 'frontend', 'app']) {
    candidates.add(`${single}/node_modules`);
  }
  for (const container of ['apps', 'packages']) {
    const base = path.join(worktreePath, container);
    if (!isNonSymlinkDirectory(base)) continue;
    try {
      for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.isSymbolicLink() && !ent.name.startsWith('.')) {
          candidates.add(`${container}/${ent.name}/node_modules`);
        }
      }
    } catch {
      // ignore
    }
  }

  const found: string[] = [];
  for (const rel of candidates) {
    const safe = resolveSafeWorktreeCandidatePath(worktreePath, rel);
    if (!safe) continue;
    try {
      const st = fs.lstatSync(safe.fullPath);
      if (st.isSymbolicLink()) {
        found.push(safe.normRel);
      }
    } catch {
      // path doesn't exist
    }
  }
  return Array.from(new Set(found)).sort((a, b) => a.length - b.length);
}

export async function isolateWorktreeNodeModules(
  worktreePath: string,
  repoLocalPath?: string,
  options?: {
    skipInstall?: boolean;
    signal?: AbortSignal;
    /** Optional test-only Git runner injection (defaults to `runGit`). */
    runGitFn?: (cwd: string, args: string[], timeoutMs?: number) => Promise<GitCommandResult>;
    /** Optional test-only dependency installer injection (defaults to `installWorktreeDependencies`). */
    installFn?: (
      worktreePath: string,
      opts?: { signal?: AbortSignal }
    ) => Promise<InstallWorktreeDepsResult>;
  }
): Promise<{ unlinkedPaths: string[]; install: InstallWorktreeDepsResult | null }> {
  if (!isManagedWorktreePath(worktreePath, repoLocalPath)) {
    throw new Error('硬护栏拦截：仅允许对工作台托管的隔离 Worktree 执行依赖独立化操作，绝不触碰主仓库目录');
  }
  if (!isNonSymlinkDirectory(worktreePath)) {
    throw new Error('Worktree 目录不存在或不是受管真实目录，已中止依赖独立化');
  }

  // Snapshot initial historical mounted paths BEFORE any async Git call or unlinking (R6-01)
  const initialRegEntry = getWorktreeRegistryEntry(worktreePath);
  const initialHistoricalPaths = [...(initialRegEntry?.linkedNodeModules || [])];

  const assertHistoricalSafeForInstall = (pathsToCheck: string[], stageLabel: string) => {
    const { replaced, unverifiable } = inspectHistoricalLinkedPathsForInstall(
      worktreePath,
      pathsToCheck
    );
    if (replaced.length > 0) {
      throw new Error(
        `安全拦截：${stageLabel}检测到历史挂载目录已被替换为普通本地目录或文件（${replaced.join('、')}），继续自动安装依赖可能会清空其中本地文件；已中止独立化并保留全部记录与原目录，请先确认或备份后再操作。`
      );
    }
    if (unverifiable.length > 0) {
      throw new Error(
        `安全拦截：${stageLabel}无法确认历史挂载路径的安全状态（${unverifiable.join('、')}），为防止误伤本地文件已中止自动安装。`
      );
    }
  };

  // R5-04: Preflight ALL historically recorded `linkedNodeModules` BEFORE unlinking or running any
  // package manager (`npm ci` / `pnpm install`)!
  if (!options?.skipInstall) {
    assertHistoricalSafeForInstall(initialHistoricalPaths, '');
  }

  const linked = findLinkedNodeModulesInWorktree(worktreePath);
  if (!options?.skipInstall) {
    const det = detectWorktreeProjectDeps(worktreePath);
    if (!det.hasPackageJson || !det.packageManager) {
      const hint = linked.length > 0 ? `（检测到子目录联接：${linked.join('、')}）` : '';
      throw new Error(
        `根目录未检测到 package.json${hint}，为避免拆掉现有可用依赖已中止操作，请在对应前端子目录手动解除联接并安装依赖。`
      );
    }
    if (!resolveCliSpawnSpec(det.packageManager)) {
      throw new Error(
        `本机未检测到 ${det.packageManager} 命令，为避免拆掉现有可用依赖已中止操作，请先确认 ${det.packageManager} 可用后再试。`
      );
    }
  }

  const gitExec = options?.runGitFn || runGit;
  const unlinkedPaths: string[] = [];
  for (const rel of linked) {
    const safeBefore = resolveSafeWorktreeCandidatePath(worktreePath, rel);
    if (!safeBefore) continue;
    try {
      const stBefore = fs.lstatSync(safeBefore.fullPath);
      if (!stBefore.isSymbolicLink()) continue;
      const tracked = await gitExec(
        worktreePath,
        ['ls-files', '--error-unmatch', '--', `:(literal)${safeBefore.normRel}`],
        5_000
      );
      if (tracked.exitCode === 0 && !tracked.executionError) continue; // Git-tracked symlink -> never unlink
      // Fail closed on ANY Git execution error, timeout, signal, or unexpected exit code (!= 1)
      if (tracked.executionError || tracked.exitCode !== 1) {
        throw new Error(
          `安全拦截：查询 ${safeBefore.normRel} 的 Git 追踪状态异常（exitCode=${tracked.exitCode}${tracked.executionError ? `, ${tracked.executionError}` : ''}），已中止解除联接`
        );
      }
      // Re-verify ALL intermediate parent dirs and live symlink type AFTER awaiting Git and right BEFORE unlinkSync
      const safeAfter = resolveSafeWorktreeCandidatePath(worktreePath, safeBefore.normRel);
      if (!safeAfter) {
        throw new Error(`安全拦截：${safeBefore.normRel} 的父目录校验失效，已中止解除联接`);
      }
      const stAfter = fs.lstatSync(safeAfter.fullPath);
      if (!stAfter.isSymbolicLink()) {
        if (!options?.skipInstall) {
          // R6-01: Target changed from symlink to ordinary file/directory during async Git check!
          // Immediately abort BEFORE automatic installation can wipe local files.
          throw new Error(
            `安全拦截：异步检查期间检测到 ${safeBefore.normRel} 已被替换为普通文件或目录，为防止自动安装清空本地文件已中止独立化并保留记录。`
          );
        }
        continue;
      }
      fs.unlinkSync(safeAfter.fullPath);
      unlinkedPaths.push(safeAfter.normRel);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('安全拦截：')) {
        throw err;
      }
      throw new Error(
        `解除 ${rel} 目录联接失败（若该 Worktree 正运行 Vite / dev server，请先停止后再试）：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // R6-01: Final re-verification across BOTH initial historical paths AND already-unlinked paths
  // right BEFORE mutating registry or launching the package manager (closes multi-mountpoint async window!)
  if (!options?.skipInstall) {
    assertHistoricalSafeForInstall([...initialHistoricalPaths, ...unlinkedPaths], '安装前最终复验');
  }

  const regEntry = getWorktreeRegistryEntry(worktreePath);
  if (regEntry) {
    // Only clear a path if it is verified ENOENT on disk right now.
    // Conservatively preserve any path that still exists on disk (including a path replaced or
    // re-created during async Git waits) or cannot be verified cleanly (non-ENOENT lstat error / invalid path).
    const remainingLinked = (regEntry.linkedNodeModules || []).filter((rawRel) => {
      const safe = resolveSafeWorktreeCandidatePath(worktreePath, rawRel);
      if (!safe) return true; // conservatively preserve unverifiable historical record
      try {
        fs.lstatSync(safe.fullPath);
        // Still exists on disk (even if previously unlinked and externally re-created!) -> KEEP protected!
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return code !== 'ENOENT'; // ENOENT -> safe to clear; any other OS error -> conservatively preserve
      }
    });
    recordWorktreeRegistryEntry(worktreePath, {
      ...regEntry,
      linkedNodeModules: remainingLinked,
    });
  }

  const runInstall = options?.installFn || installWorktreeDependencies;
  const install = options?.skipInstall
    ? null
    : await runInstall(worktreePath, { signal: options?.signal });
  return { unlinkedPaths, install };
}
