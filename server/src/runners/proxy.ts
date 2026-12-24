import { spawnSync } from 'node:child_process';

let cachedProxy: { at: number; env: Record<string, string> } | null = null;
const PROXY_CACHE_TTL_MS = 10_000;

function ensureHttpScheme(raw: string, defaultScheme = 'http'): string {
  const s = raw.trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  return `${defaultScheme}://${s}`;
}

function normalizeNoProxy(rawOverride?: string): string {
  const base = ['localhost', '127.0.0.1', '::1'];
  if (!rawOverride) return base.join(',');
  const parts = rawOverride
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== '<local>');
  return Array.from(new Set([...base, ...parts])).join(',');
}

function buildMinimalSystemProbeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(?:github_token|gh_token)$/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

function detectWindowsSystemProxy(): Record<string, string> {
  const res = spawnSync(
    'reg.exe',
    ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
    { encoding: 'utf8', timeout: 2500, windowsHide: true, env: buildMinimalSystemProbeEnv() }
  );
  if (res.status !== 0 || !res.stdout) return {};

  const out = res.stdout;
  const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
  if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) {
    return {};
  }

  const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
  const rawServer = (serverMatch?.[1] || '').trim();
  if (!rawServer) return {};

  const overrideMatch = out.match(/ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i);
  const noProxy = normalizeNoProxy(overrideMatch?.[1]);

  let httpProxy = '';
  let httpsProxy = '';
  let allProxy = '';

  if (rawServer.includes('=')) {
    for (const seg of rawServer.split(';')) {
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      const proto = seg.slice(0, eq).trim().toLowerCase();
      const host = seg.slice(eq + 1).trim();
      if (!host) continue;
      if (proto === 'http') httpProxy = ensureHttpScheme(host, 'http');
      else if (proto === 'https') httpsProxy = ensureHttpScheme(host, 'http');
      else if (proto === 'socks' || proto === 'socks5') {
        allProxy = ensureHttpScheme(host, 'socks5');
      }
    }
    if (!httpsProxy && httpProxy) httpsProxy = httpProxy;
    if (!httpProxy && httpsProxy) httpProxy = httpsProxy;
    if (!allProxy) allProxy = httpsProxy || httpProxy;
  } else {
    const url = ensureHttpScheme(rawServer, 'http');
    httpProxy = url;
    httpsProxy = url;
    allProxy = url;
  }

  const env: Record<string, string> = {};
  if (httpProxy) env.HTTP_PROXY = httpProxy;
  if (httpsProxy) env.HTTPS_PROXY = httpsProxy;
  if (allProxy) env.ALL_PROXY = allProxy;
  if (Object.keys(env).length > 0) {
    env.NO_PROXY = noProxy;
  }
  return env;
}

function detectMacSystemProxy(): Record<string, string> {
  const res = spawnSync('scutil', ['--proxy'], {
    encoding: 'utf8',
    timeout: 2500,
    env: buildMinimalSystemProbeEnv(),
  });
  if (res.status !== 0 || !res.stdout) return {};
  const out = res.stdout;
  const readVal = (key: string): string => {
    const m = out.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'));
    return m ? m[1].trim() : '';
  };

  let httpProxy = '';
  let httpsProxy = '';
  let allProxy = '';

  if (readVal('HTTPEnable') === '1') {
    const host = readVal('HTTPProxy');
    const port = readVal('HTTPPort');
    if (host && port) httpProxy = `http://${host}:${port}`;
  }
  if (readVal('HTTPSEnable') === '1') {
    const host = readVal('HTTPSProxy');
    const port = readVal('HTTPSPort');
    if (host && port) httpsProxy = `http://${host}:${port}`;
  }
  if (readVal('SOCKSEnable') === '1') {
    const host = readVal('SOCKSProxy');
    const port = readVal('SOCKSPort');
    if (host && port) allProxy = `socks5://${host}:${port}`;
  }
  if (!httpsProxy && httpProxy) httpsProxy = httpProxy;
  if (!httpProxy && httpsProxy) httpProxy = httpsProxy;
  if (!allProxy) allProxy = httpsProxy || httpProxy;

  const env: Record<string, string> = {};
  if (httpProxy) env.HTTP_PROXY = httpProxy;
  if (httpsProxy) env.HTTPS_PROXY = httpsProxy;
  if (allProxy) env.ALL_PROXY = allProxy;
  if (Object.keys(env).length > 0) {
    env.NO_PROXY = 'localhost,127.0.0.1,::1';
  }
  return env;
}

/**
 * Automatically inherits OS system proxy (Windows WinINet Registry / macOS scutil)
 * for child AI CLI subprocesses when HTTP_PROXY / HTTPS_PROXY / ALL_PROXY are not
 * already explicitly set in the process environment (e.g. when launched via double-clicking 启动工作台.cmd).
 */
export function resolveSystemProxyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const hasExplicitProxy = Boolean(
    baseEnv.HTTPS_PROXY ||
      baseEnv.https_proxy ||
      baseEnv.HTTP_PROXY ||
      baseEnv.http_proxy ||
      baseEnv.ALL_PROXY ||
      baseEnv.all_proxy
  );
  if (hasExplicitProxy) return {};

  if (cachedProxy && Date.now() - cachedProxy.at < PROXY_CACHE_TTL_MS) {
    return { ...cachedProxy.env };
  }

  let detected: Record<string, string> = {};
  try {
    if (process.platform === 'win32') {
      detected = detectWindowsSystemProxy();
    } else if (process.platform === 'darwin') {
      detected = detectMacSystemProxy();
    }
  } catch {
    detected = {};
  }

  cachedProxy = { at: Date.now(), env: detected };
  return { ...detected };
}
