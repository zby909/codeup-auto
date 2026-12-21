import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorktreeDepsMode } from '../db/index.js';
import { killChildProcessTree, resolveCliSpawnSpec, shouldHideChildWindow } from '../runners/detect.js';
import { runGit } from './exec.js';
import {
  getWorktreeRegistryEntry,
  isManagedWorktreePath,
  recordWorktreeRegistryEntry,
  unlinkRecordedWorktreeNodeModules,
} from './worktree-registry.js';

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

export function findLinkedNodeModulesInWorktree(worktreePath: string): string[] {
  if (!worktreePath || !fs.existsSync(worktreePath)) return [];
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
    if (!fs.existsSync(base)) continue;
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
    const full = path.join(worktreePath, rel);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        found.push(rel);
      }
    } catch {
      // path doesn't exist
    }
  }
  return found.sort((a, b) => a.length - b.length);
}

export async function isolateWorktreeNodeModules(
  worktreePath: string,
  repoLocalPath?: string,
  options?: { skipInstall?: boolean; signal?: AbortSignal }
): Promise<{ unlinkedPaths: string[]; install: InstallWorktreeDepsResult | null }> {
  if (!isManagedWorktreePath(worktreePath, repoLocalPath)) {
    throw new Error('硬护栏拦截：仅允许对工作台托管的隔离 Worktree 执行依赖独立化操作，绝不触碰主仓库目录');
  }
  if (!fs.existsSync(worktreePath)) {
    throw new Error('Worktree 目录不存在，可能已被清理');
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

  const unlinkedPaths: string[] = [];
  for (const rel of linked) {
    const full = path.join(worktreePath, rel);
    try {
      const st = fs.lstatSync(full);
      if (!st.isSymbolicLink()) continue;
      const tracked = await runGit(
        worktreePath,
        ['ls-files', '--error-unmatch', '--', `:(literal)${rel}`],
        5_000
      );
      if (tracked.exitCode === 0) continue;
      fs.unlinkSync(full);
      unlinkedPaths.push(rel);
    } catch (err) {
      throw new Error(
        `解除 ${rel} 目录联接失败（若该 Worktree 正运行 Vite / dev server，请先停止后再试）：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const regEntry = getWorktreeRegistryEntry(worktreePath);
  if (regEntry) {
    recordWorktreeRegistryEntry(worktreePath, {
      ...regEntry,
      linkedNodeModules: [],
    });
  }

  const install = options?.skipInstall
    ? null
    : await installWorktreeDependencies(worktreePath, { signal: options?.signal });
  return { unlinkedPaths, install };
}
