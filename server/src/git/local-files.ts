import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  normalizePathForCompare,
  PORT,
  RUN_ASSETS_DIR,
  UPLOADS_DIR,
  WORKTREES_DIR,
} from '../config.js';
import {
  areAllSegmentsNonSymlinkDirs,
  extractSameRunAssetsRelativeSubpath,
  getVerifiedRunAssetsDir,
  getVerifiedRunScreenshotsDir,
  isLexicalPathInsideRoot,
  isPathInsideRoot,
} from '../run-assets.js';
import { resolveCliSpawnSpec, shouldHideChildWindow } from '../runners/detect.js';

const execFileAsync = promisify(execFile);

let cachedWindowsDesktopName: string | null | undefined;

function getWindowsDesktopName(): string | null {
  if (process.platform !== 'win32') return null;
  if (cachedWindowsDesktopName !== undefined) return cachedWindowsDesktopName;
  const script = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class CodeupDeskProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint threadId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  public static string Name() {
    uint need = 0;
    var sb = new StringBuilder(256);
    if (GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, sb, 256, out need)) {
      return sb.ToString();
    }
    return "";
  }
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Write-Output ([CodeupDeskProbe]::Name())
`.trim();
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { timeout: 6_000, windowsHide: true, encoding: 'utf8' }
    );
    const name = (res.stdout || '').trim();
    cachedWindowsDesktopName = name || null;
  } catch {
    cachedWindowsDesktopName = null;
  }
  return cachedWindowsDesktopName;
}

function assertInteractiveWindowsDesktop(actionLabel: string): void {
  if (process.platform !== 'win32') return;
  const desktop = getWindowsDesktopName();
  if (desktop && desktop.toLowerCase() !== 'default') {
    throw new Error(
      `当前 ${PORT} 服务运行在后台隔离桌面（${desktop}，通常是由 AI 助手终端启动），无法直接向你的 Windows 桌面弹出「${actionLabel}」窗口。请在自己的桌面使用相同端口和数据目录运行「启动工作台.cmd」接管服务。`
    );
  }
}

function runHiddenPowerShellScript(script: string): void {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      timeout: 8_000,
      windowsHide: true,
      encoding: 'utf8',
    }
  );
  if (res.error) {
    throw new Error(`启动系统程序失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(detail || `启动系统程序失败 (exit ${res.status})`);
  }
}

export function openWorktreeExternally(
  worktreePath: string,
  target: 'vscode' | 'explorer' | 'terminal'
): { launched: string; path: string } {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error('目标工作目录不存在或已被清理');
  }
  const isWorkspaceFile =
    target === 'vscode' &&
    worktreePath.toLowerCase().endsWith('.code-workspace') &&
    fs.statSync(worktreePath).isFile();
  if (!isWorkspaceFile && target !== 'vscode' && !fs.statSync(worktreePath).isDirectory()) {
    throw new Error('目标工作路径不是有效目录');
  }

  if (process.platform === 'win32') {
    const winPath = path.win32.resolve(worktreePath);
    const psPath = `'${winPath.replace(/'/g, "''")}'`;

    if (target === 'explorer') {
      assertInteractiveWindowsDesktop('资源管理器目录');
      const windirExplorer = path.join(process.env.WINDIR || 'C:\\Windows', 'explorer.exe');
      const explorerExe = fs.existsSync(windirExplorer) ? windirExplorer : 'explorer.exe';
      const child = spawn(explorerExe, [winPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => {
        // ignore async spawn errors after unref
      });
      child.unref();
      return { launched: 'explorer', path: winPath };
    }

    if (target === 'terminal') {
      assertInteractiveWindowsDesktop('终端');
      // Probe wt.exe via where.exe (hidden, zero PowerShell flash) and spawn directly when present.
      let wtExe = '';
      try {
        const probe = spawnSync('where.exe', ['wt.exe'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3_000,
        });
        if (probe.status === 0 && probe.stdout) {
          wtExe =
            probe.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .find(Boolean) || '';
        }
      } catch {
        // ignore probe error
      }
      if (wtExe) {
        const child = spawn(wtExe, ['-w', 'new', '-d', winPath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.on('error', () => {
          // ignore async spawn errors after unref
        });
        child.unref();
        return { launched: 'terminal', path: winPath };
      }
      runHiddenPowerShellScript(
        `Start-Process -FilePath 'powershell.exe' -WorkingDirectory ${psPath} -ArgumentList '-NoExit' -WindowStyle Normal`
      );
      return { launched: 'terminal', path: winPath };
    }

    // VS Code: spawn Code.exe directly without intermediate cmd/PowerShell wrapper
    const vscodeCandidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
      'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      'C:\\Program Files (x86)\\Microsoft VS Code\\Code.exe',
    ];
    const codeExe = vscodeCandidates.find((p) => fs.existsSync(p));
    if (codeExe) {
      const child = spawn(codeExe, [winPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => {
        // ignore async spawn errors after unref
      });
      child.unref();
    } else {
      runHiddenPowerShellScript(`
$p = ${psPath}
$code = Get-Command code.cmd, code.exe, code -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $code) { throw '未在本机 PATH 中找到 VS Code (code)' }
Start-Process -FilePath $code.Source -ArgumentList ('"' + $p + '"') -WindowStyle Hidden
`.trim());
    }
    return { launched: 'vscode', path: winPath };
  }

  if (process.platform === 'darwin') {
    const spawnDetached = (cmd: string, args: string[]) => {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => {
        // ignore async spawn errors after unref
      });
      child.unref();
    };
    if (target === 'vscode') {
      const codeRes = spawnSync('which', ['code'], { encoding: 'utf8' });
      const cmd = codeRes.status === 0 ? 'code' : 'open';
      const args = codeRes.status === 0 ? [worktreePath] : ['-a', 'Visual Studio Code', worktreePath];
      spawnDetached(cmd, args);
      return { launched: 'vscode', path: worktreePath };
    }
    if (target === 'terminal') {
      spawnDetached('open', ['-a', 'Terminal', worktreePath]);
      return { launched: 'terminal', path: worktreePath };
    }
    spawnDetached('open', [worktreePath]);
    return { launched: 'finder', path: worktreePath };
  }

  // Linux fallback
  const spawnDetachedLinux = (cmd: string, args: string[]) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // ignore async spawn errors after unref
    });
    child.unref();
  };
  if (target === 'vscode') {
    spawnDetachedLinux('code', [worktreePath]);
    return { launched: 'vscode', path: worktreePath };
  }
  if (target === 'terminal') {
    const candidates: Array<[string, string[]]> = [
      ['x-terminal-emulator', ['--working-directory', worktreePath]],
      ['gnome-terminal', ['--working-directory', worktreePath]],
      ['konsole', ['--workdir', worktreePath]],
      ['xfce4-terminal', ['--working-directory', worktreePath]],
    ];
    for (const [bin, args] of candidates) {
      if (spawnSync('which', [bin], { encoding: 'utf8' }).status === 0) {
        spawnDetachedLinux(bin, args);
        return { launched: bin, path: worktreePath };
      }
    }
    throw new Error('未检测到可用终端程序（x-terminal-emulator / gnome-terminal / konsole）');
  }
  spawnDetachedLinux('xdg-open', [worktreePath]);
  return { launched: 'xdg-open', path: worktreePath };
}

const SAFE_LOCAL_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

const MAX_LOCAL_IMAGE_BYTES = 25 * 1024 * 1024;

export interface ParsedLocalFileHref {
  filePath: string;
  line?: number;
  col?: number;
}

export function parseLocalFileHref(raw: string): ParsedLocalFileHref | null {
  let s = String(raw || '').trim();
  if (!s || s.includes('\0')) return null;
  if (/^(?:https?|mailto|javascript|vbscript|data):/i.test(s)) return null;
  if (s.startsWith('#')) return null;

  let line: number | undefined;
  let col: number | undefined;

  const hashIdx = s.indexOf('#');
  if (hashIdx >= 0) {
    const hash = s.slice(hashIdx + 1);
    s = s.slice(0, hashIdx);
    const m = hash.match(/^L?(\d+)(?:C(\d+))?/i);
    if (m) {
      line = Number(m[1]);
      if (m[2]) col = Number(m[2]);
    }
  }

  const qIdx = s.indexOf('?');
  if (qIdx >= 0) {
    s = s.slice(0, qIdx);
  }

  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/(?:localhost)?/i, '');
  }

  try {
    s = decodeURIComponent(s);
  } catch {
    // keep raw string if percent-encoding is malformed
  }

  if (/^\/+[A-Za-z]:[\\/]/.test(s)) {
    s = s.replace(/^\/+/, '');
  }
  // Git Bash / MSYS2 drive prefix on Windows: `/d/code/foo.png` -> `D:\code\foo.png`
  if (process.platform === 'win32') {
    const msysDrive = s.match(/^\/([A-Za-z])\/(.+)$/);
    if (msysDrive) {
      s = `${msysDrive[1].toUpperCase()}:/${msysDrive[2]}`;
    }
  }

  // Strip trailing :line or :line:col while preserving Windows drive letter (e.g. D:)
  const lineColMatch = s.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (lineColMatch && lineColMatch[1] && !/^[A-Za-z]$/.test(lineColMatch[1])) {
    s = lineColMatch[1];
    if (line === undefined) {
      line = Number(lineColMatch[2]);
      if (lineColMatch[3]) col = Number(lineColMatch[3]);
    }
  }

  s = s.trim();
  if (!s) return null;
  // Reject Windows NTFS Alternate Data Streams (any colon outside the drive prefix `X:`)
  if (process.platform === 'win32') {
    const colonTarget = /^[A-Za-z]:/.test(s) ? s.slice(2) : s;
    if (colonTarget.includes(':')) return null;
  }
  return { filePath: s, line, col };
}

function isRealPathInsideRoot(realFilePath: string, rootDir: string): boolean {
  if (!rootDir || !fs.existsSync(rootDir)) return false;
  const normFile = normalizePathForCompare(realFilePath);
  const normRoot = normalizePathForCompare(rootDir);
  if (!normFile || !normRoot) return false;
  const rel = path.relative(normRoot, normFile);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface ResolvedRunLocalFile {
  filePath: string;
  mimeType?: string;
  size?: number;
  line?: number;
  col?: number;
}

export function resolveAllowedRunLocalFile(opts: {
  runId: string;
  worktreePath?: string;
  repoLocalPath?: string;
  extraWorkspaceRoots?: string[];
  blockedRoots?: string[];
  rawHref: string;
  kind: 'image' | 'code';
}): { ok: true; file: ResolvedRunLocalFile } | { ok: false; status: number; error: string } {
  const parsed = parseLocalFileHref(opts.rawHref);
  if (!parsed) {
    return { ok: false, status: 400, error: '无效的本地文件路径' };
  }

  const ext = path.extname(parsed.filePath).toLowerCase();
  if (opts.kind === 'image' && !SAFE_LOCAL_IMAGE_MIME[ext]) {
    return { ok: false, status: 400, error: '仅允许预览常见位图格式（png / jpg / webp / gif / bmp）' };
  }

  const verifiedRunAssetsDir = getVerifiedRunAssetsDir(opts.runId);
  const verifiedRunScreenshotsDir = getVerifiedRunScreenshotsDir(opts.runId);
  const resolvedRunAssetsRoot = path.resolve(RUN_ASSETS_DIR);
  const resolvedWorktreesRoot = path.resolve(WORKTREES_DIR);
  const blockedRoots = (opts.blockedRoots || []).filter(Boolean);
  const isBlockedPath = (candPath: string, realPath?: string): boolean =>
    blockedRoots.some(
      (b) =>
        isLexicalPathInsideRoot(candPath, b) ||
        isPathInsideRoot(candPath, b) ||
        (realPath ? isLexicalPathInsideRoot(realPath, b) || isPathInsideRoot(realPath, b) : false)
    );

  const safeWorkspaceRoot = (candidate: string): string => {
    const trimmed = (candidate || '').trim();
    if (!trimmed || !fs.existsSync(trimmed)) return '';
    const resolved = path.resolve(trimmed);
    if (isBlockedPath(resolved)) return '';
    if (
      isLexicalPathInsideRoot(resolved, resolvedRunAssetsRoot) ||
      isPathInsideRoot(resolved, resolvedRunAssetsRoot)
    ) {
      if (!verifiedRunAssetsDir) return '';
      if (!areAllSegmentsNonSymlinkDirs(RUN_ASSETS_DIR, resolved)) return '';
      try {
        const real = fs.realpathSync(resolved);
        return isPathInsideRoot(real, verifiedRunAssetsDir) ? real : '';
      } catch {
        return '';
      }
    }
    return trimmed;
  };

  const explicitWorkspaceRoots = Array.from(
    new Set(
      [
        safeWorkspaceRoot(opts.worktreePath || ''),
        safeWorkspaceRoot(opts.repoLocalPath || ''),
        ...(opts.extraWorkspaceRoots || []).map((r) => safeWorkspaceRoot(r)),
      ].filter((p) => Boolean(p && fs.existsSync(p)))
    )
  );

  const homeDir = os.homedir();
  const baseRoots = Array.from(
    new Set(
      (opts.kind === 'image'
        ? [
            verifiedRunAssetsDir || '',
            verifiedRunScreenshotsDir || '',
            ...explicitWorkspaceRoots,
            UPLOADS_DIR,
            os.tmpdir(),
            process.env.TEMP || '',
            process.env.TMP || '',
          ]
        : [
            ...explicitWorkspaceRoots,
            verifiedRunAssetsDir || '',
            verifiedRunScreenshotsDir || '',
            UPLOADS_DIR,
            os.tmpdir(),
            process.env.TEMP || '',
            process.env.TMP || '',
          ]
      ).filter((p) => Boolean(p && fs.existsSync(p)))
    )
  );

  const winTmpImageRoots: string[] = [];
  if (opts.kind === 'image' && process.platform === 'win32') {
    const driveRoots = new Set<string>(['C:\\']);
    for (const r of baseRoots) {
      const m = r.match(/^([A-Za-z]:)[\\/]/);
      if (m) driveRoots.add(`${m[1].toUpperCase()}\\`);
    }
    for (const drv of driveRoots) {
      const tmpDir = path.join(drv, 'tmp');
      if (fs.existsSync(tmpDir)) winTmpImageRoots.push(tmpDir);
    }
  }

  const allowedRoots =
    opts.kind === 'image'
      ? [
          ...baseRoots,
          ...winTmpImageRoots,
          path.join(homeDir, '.gemini'),
          path.join(homeDir, '.codex'),
          path.join(homeDir, '.claude'),
          path.join(homeDir, '.pi'),
        ].filter((p) => Boolean(p && fs.existsSync(p)))
      : baseRoots;

  const isWinAbs = /^[A-Za-z]:[\\/]/.test(parsed.filePath);
  const isAbs = isWinAbs || path.isAbsolute(parsed.filePath);

  const candidates: string[] = [];
  if (process.platform === 'win32' && /^\/tmp\/(.+)$/i.test(parsed.filePath)) {
    const relTmp = parsed.filePath.replace(/^\/tmp\//i, '');
    candidates.push(path.resolve(os.tmpdir(), relTmp));
    for (const tmpRoot of winTmpImageRoots) {
      candidates.push(path.resolve(tmpRoot, relTmp));
    }
  }
  if (isAbs) {
    candidates.push(path.resolve(parsed.filePath));
    // On Windows, a leading `/` like `/v2-dark-top.png` may actually be relative to worktree/repo root
    if (process.platform === 'win32' && !isWinAbs && /^\/[^/]/.test(parsed.filePath)) {
      const stripped = parsed.filePath.replace(/^\/+/, '');
      for (const root of baseRoots) {
        candidates.push(path.resolve(root, stripped));
      }
    }
  } else {
    for (const root of baseRoots) {
      candidates.push(path.resolve(root, parsed.filePath));
    }
  }

  let matchedRealPath = '';
  let sawExistingOutsideRoot = false;
  let priorityDenyError = '';

  const evaluateCandidate = (cand: string): boolean => {
    if (!fs.existsSync(cand)) return false;
    let realPath = '';
    try {
      realPath = fs.realpathSync(cand);
    } catch {
      return false;
    }
    const resolvedCand = path.resolve(cand);

    // Priority deny 1: explicitly blocked workspace / container paths can NEVER be re-authorized by generic roots (e.g. os.tmpdir())
    if (isBlockedPath(resolvedCand, realPath)) {
      priorityDenyError = '安全限制：目标所在工作区未通过归属或安全校验，已拒绝访问';
      return false;
    }

    // Priority deny 2: any path touching managed RUN_ASSETS_DIR MUST pass strict non-symlink verification for THIS run
    const touchesRunAssets =
      isLexicalPathInsideRoot(resolvedCand, resolvedRunAssetsRoot) ||
      isPathInsideRoot(realPath, resolvedRunAssetsRoot);
    if (touchesRunAssets) {
      const parentSafe =
        Boolean(verifiedRunAssetsDir) &&
        areAllSegmentsNonSymlinkDirs(RUN_ASSETS_DIR, path.dirname(resolvedCand)) &&
        isPathInsideRoot(realPath, verifiedRunAssetsDir!);
      if (!parentSafe) {
        priorityDenyError = '安全限制：受管会话资产目录校验未通过或路径越界，已拒绝访问';
        return false;
      }
      const relFromRunAssets = path.relative(
        normalizePathForCompare(verifiedRunAssetsDir!),
        normalizePathForCompare(realPath)
      );
      const firstRunAssetSeg = relFromRunAssets.split(/[\\/]/)[0]?.toLowerCase() || '';
      if (firstRunAssetSeg === 'private') {
        priorityDenyError = '安全限制：会话私有目录文件禁止直接访问';
        return false;
      }
      matchedRealPath = realPath;
      return true;
    }

    // Priority deny 3: any path touching managed WORKTREES_DIR MUST belong to THIS run's explicitly validated workspaces
    const touchesWorktrees =
      isLexicalPathInsideRoot(resolvedCand, resolvedWorktreesRoot) ||
      isPathInsideRoot(realPath, resolvedWorktreesRoot);
    if (touchesWorktrees) {
      const insideExplicitWs = explicitWorkspaceRoots.some((root) =>
        isRealPathInsideRoot(realPath, root)
      );
      if (!insideExplicitWs) {
        priorityDenyError = '安全限制：目标受管工作区不属于当前会话或未通过归属校验，已拒绝访问';
        return false;
      }
      matchedRealPath = realPath;
      return true;
    }

    const insideAllowed = allowedRoots.some((root) => isRealPathInsideRoot(realPath, root));
    if (!insideAllowed) {
      sawExistingOutsideRoot = true;
      return false;
    }
    matchedRealPath = realPath;
    return true;
  };

  for (const cand of candidates) {
    if (evaluateCandidate(cand)) break;
  }

  // Safe same-run re-anchoring fallback: if the literal path does not exist (and no security deny
  // or outside-root hit occurred), recover paths whose outer install prefix was truncated/typo'd
  // by an LLM or invalidated after moving the portable directory (e.g. `.../run-assets/<runId>/screenshots/a.png`).
  if (!matchedRealPath && !priorityDenyError && !sawExistingOutsideRoot && verifiedRunAssetsDir) {
    const resolvedLiteral = isAbs ? path.resolve(parsed.filePath) : '';
    const slashNormalizedRel = !isAbs && parsed.filePath.includes('\\')
      ? parsed.filePath.replace(/\\/g, '/')
      : '';
    const slashRelCandidates = slashNormalizedRel
      ? baseRoots.map((root) => path.resolve(root, slashNormalizedRel))
      : [];
    const anyCandidateHitsBlocked =
      candidates.some((cand) => isBlockedPath(path.resolve(cand))) ||
      slashRelCandidates.some((cand) => isBlockedPath(path.resolve(cand)));
    const literalInsideManagedOrBlocked =
      anyCandidateHitsBlocked ||
      (Boolean(resolvedLiteral) &&
        (isLexicalPathInsideRoot(resolvedLiteral, resolvedRunAssetsRoot) ||
          isLexicalPathInsideRoot(resolvedLiteral, resolvedWorktreesRoot) ||
          isBlockedPath(resolvedLiteral)));
    if (!literalInsideManagedOrBlocked) {
      const reanchoredRel = extractSameRunAssetsRelativeSubpath(parsed.filePath, opts.runId);
      if (reanchoredRel) {
        const reanchoredCandidates = [path.resolve(verifiedRunAssetsDir, reanchoredRel)];
        if (!reanchoredRel.includes('/') && verifiedRunScreenshotsDir) {
          reanchoredCandidates.push(path.resolve(verifiedRunScreenshotsDir, reanchoredRel));
        }
        for (const cand of reanchoredCandidates) {
          if (evaluateCandidate(cand)) break;
        }
      }
    }
  }

  if (!matchedRealPath) {
    if (priorityDenyError) {
      return { ok: false, status: 403, error: priorityDenyError };
    }
    if (sawExistingOutsideRoot) {
      return { ok: false, status: 403, error: '安全限制：拒绝访问当前工作区与受信任目录之外的文件' };
    }
    return {
      ok: false,
      status: 404,
      error: opts.kind === 'image' ? '本地截图文件不存在或已被清理' : '本地文件不存在或已被清理',
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(matchedRealPath);
  } catch {
    return { ok: false, status: 404, error: '无法读取目标文件信息' };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 400, error: '目标路径不是常规文件' };
  }
  if (opts.kind === 'image') {
    const realExt = path.extname(matchedRealPath).toLowerCase();
    const mimeType = SAFE_LOCAL_IMAGE_MIME[realExt];
    if (!mimeType) {
      return { ok: false, status: 400, error: '目标文件不是受支持的图片格式' };
    }
    if (stat.size > MAX_LOCAL_IMAGE_BYTES) {
      return { ok: false, status: 413, error: '图片文件过大（上限 25 MB）' };
    }
    return {
      ok: true,
      file: {
        filePath: matchedRealPath,
        mimeType,
        size: stat.size,
      },
    };
  }

  return {
    ok: true,
    file: {
      filePath: matchedRealPath,
      line: parsed.line,
      col: parsed.col,
    },
  };
}

export function openFileInEditor(
  filePath: string,
  line?: number,
  col?: number
): { launched: string; path: string } {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('目标文件不存在或已被清理');
  }
  const hasLine = typeof line === 'number' && Number.isFinite(line) && line > 0;
  const hasCol = hasLine && typeof col === 'number' && Number.isFinite(col) && col > 0;

  if (process.platform === 'win32') {
    assertInteractiveWindowsDesktop('VS Code 文件定位');
    const winPath = path.win32.resolve(filePath);
    const gotoTarget = hasLine ? `${winPath}:${line}${hasCol ? `:${col}` : ''}` : winPath;
    const args = hasLine ? ['--goto', gotoTarget] : [winPath];
    const vscodeCandidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
      'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      'C:\\Program Files (x86)\\Microsoft VS Code\\Code.exe',
    ];
    const codeExe = vscodeCandidates.find((p) => fs.existsSync(p));
    if (codeExe) {
      const child = spawn(codeExe, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => {
        // ignore async spawn errors after unref
      });
      child.unref();
    } else {
      const psGoto = `'${gotoTarget.replace(/'/g, "''")}'`;
      const psArgList = hasLine ? `'--goto', ('"' + $p + '"')` : `('"' + $p + '"')`;
      runHiddenPowerShellScript(`
$p = ${psGoto}
$code = Get-Command code.cmd, code.exe, code -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $code) { throw '未在本机 PATH 中找到 VS Code (code)' }
Start-Process -FilePath $code.Source -ArgumentList @(${psArgList}) -WindowStyle Hidden
`.trim());
    }
    return { launched: 'vscode', path: gotoTarget };
  }

  const gotoTarget = hasLine ? `${filePath}:${line}${hasCol ? `:${col}` : ''}` : filePath;
  const args = hasLine ? ['--goto', gotoTarget] : [filePath];
  const spawnDetached = (cmd: string, cmdArgs: string[]) => {
    const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // ignore async spawn errors after unref
    });
    child.unref();
  };

  if (process.platform === 'darwin') {
    const codeRes = spawnSync('which', ['code'], { encoding: 'utf8' });
    if (codeRes.status === 0) {
      spawnDetached('code', args);
    } else {
      spawnDetached('open', ['-a', 'Visual Studio Code', filePath]);
    }
    return { launched: 'vscode', path: gotoTarget };
  }

  spawnDetached('code', args);
  return { launched: 'vscode', path: gotoTarget };
}

export async function pickLocalFolderDialog(): Promise<string | null> {
  if (process.platform === 'win32') {
    assertInteractiveWindowsDesktop('系统目录选择器');
    const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$owner.WindowState = 'Minimized'
$owner.ShowInTaskbar = $false
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择本地 Git 代码仓库目录（含 .git 文件夹）'
$dlg.ShowNewFolderButton = $false
$result = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
`.trim();
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return new Promise((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        err += chunk;
      });
      child.on('error', (e) => reject(new Error(`无法打开系统目录选择器：${e.message}`)));
      child.on('close', (code) => {
        const picked = out.trim();
        if (picked) {
          resolve(picked);
        } else if (code && code !== 0 && err.trim()) {
          reject(new Error(`打开目录选择器失败：${err.trim().slice(0, 200)}`));
        } else {
          resolve(null);
        }
      });
    });
  }

  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      const child = spawn(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "选择本地 Git 代码仓库目录")'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
      });
      child.on('close', (code) => {
        const picked = out.trim().replace(/\/+$/, '');
        resolve(code === 0 && picked ? picked : null);
      });
      child.on('error', () => resolve(null));
    });
  }

  // Linux: zenity or kdialog
  for (const [bin, args] of [
    ['zenity', ['--file-selection', '--directory', '--title=选择本地 Git 代码仓库目录']],
    ['kdialog', ['--getexistingdirectory', '.']],
  ] as const) {
    if (spawnSync('which', [bin], { encoding: 'utf8' }).status === 0) {
      return new Promise((resolve) => {
        const child = spawn(bin, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          out += chunk;
        });
        child.on('close', (code) => {
          const picked = out.trim();
          resolve(code === 0 && picked ? picked : null);
        });
        child.on('error', () => resolve(null));
      });
    }
  }
  throw new Error('当前系统不支持图形目录选择器，请直接粘贴本地仓库绝对路径');
}
