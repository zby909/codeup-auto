import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CliCapabilities,
  CliMcpItem,
  CliPluginItem,
  CliScannedLocation,
  CliSkillItem,
  RunnerType,
} from './types.js';

const MAX_SCAN_DEPTH = 4;
const MAX_VISITED_DIRS = 200;
const MAX_SKILL_FILE_BYTES = 24 * 1024;
const MAX_DESCRIPTION_CHARS = 200;

export interface ScanCapabilitiesOptions {
  homeDir?: string;
  piAgentDir?: string;
}

function isDirSafe(targetPath: string): boolean {
  try {
    return fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isFileSafe(targetPath: string): boolean {
  try {
    return fs.existsSync(targetPath) && fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function readTextCapped(filePath: string, maxBytes: number): string {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return '';
    if (stat.size <= maxBytes) {
      return fs.readFileSync(filePath, 'utf8');
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!isFileSafe(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function formatDisplayPath(fullPath: string, homeDir: string): string {
  const resolved = path.resolve(fullPath);
  const resolvedHome = path.resolve(homeDir);
  const cmpTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const cmpHome = process.platform === 'win32' ? resolvedHome.toLowerCase() : resolvedHome;

  if (cmpTarget === cmpHome) {
    return '~';
  }
  const homeWithSep = cmpHome.endsWith(path.sep) ? cmpHome : `${cmpHome}${path.sep}`;
  if (cmpTarget.startsWith(homeWithSep)) {
    const rel = resolved.slice(resolvedHome.length).replace(/^[\\/]+/, '').replace(/\\/g, '/');
    return rel ? `~/${rel}` : '~';
  }
  return resolved.replace(/\\/g, '/');
}

function truncateText(text: string, maxLen = MAX_DESCRIPTION_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

export function parseSkillFrontmatter(
  raw: string,
  fallbackName: string
): { name: string; description: string } {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/);
  if (!match) {
    return { name: fallbackName, description: '' };
  }

  const lines = match[1].split('\n');
  let name = '';
  let description = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const rest = kv[2].trim();

    if (key !== 'name' && key !== 'description') continue;

    let value = '';
    if (/^[>|][+-]?$/.test(rest) || rest === '') {
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (!nextLine.trim()) {
          blockLines.push('');
          i += 1;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        const indentLen = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indentLen;
        if (indentLen < baseIndent) break;
        blockLines.push(nextLine.trim());
        i += 1;
      }
      value = blockLines.join(' ');
    } else {
      const multiParts = [unquoteYamlScalar(rest)];
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (/^\s+\S/.test(nextLine) && !/^\s+[A-Za-z0-9_-]+\s*:/.test(nextLine)) {
          multiParts.push(nextLine.trim());
          i += 1;
        } else {
          break;
        }
      }
      value = multiParts.join(' ');
    }

    if (key === 'name' && !name) {
      name = value.trim();
    } else if (key === 'description' && !description) {
      description = truncateText(value);
    }
  }

  return {
    name: name || fallbackName,
    description,
  };
}

export function sanitizeMcpCommand(command: unknown): string | undefined {
  if (typeof command !== 'string') return undefined;
  let cleaned = command.trim();
  if (!cleaned) return undefined;

  // Unwrap leading quoted executable if present.
  if (cleaned.startsWith('"')) {
    cleaned = cleaned.slice(1).split('"')[0] || '';
  } else if (cleaned.startsWith("'")) {
    cleaned = cleaned.slice(1).split("'")[0] || '';
  } else {
    // Strip any inline CLI flags first.
    cleaned = cleaned.replace(/\s+-[\s\S]*$/, '').trim();
    // If an explicit executable extension is followed by arguments, keep only up to the executable.
    const exeMatch = cleaned.match(/^(.*?\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js|py))(?:\s+|$)/i);
    if (exeMatch?.[1]) {
      cleaned = exeMatch[1];
    } else if (!/[\\/]/.test(cleaned)) {
      cleaned = cleaned.split(/\s+/)[0] || '';
    }
  }

  const base = path.basename(cleaned.replace(/\\/g, '/')).trim();
  return base || undefined;
}

export function sanitizeMcpUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return undefined;
  }
}

interface ScanSkillDirOptions {
  homeDir: string;
  source: CliSkillItem['source'];
  sourceLabel: string;
  skipDirNames?: Set<string>;
  allowStandaloneMd?: boolean;
}

function scanSkillsDirectory(rootDir: string, options: ScanSkillDirOptions): CliSkillItem[] {
  if (!isDirSafe(rootDir)) return [];

  const results: CliSkillItem[] = [];
  const visitedRealDirs = new Set<string>();
  let visitedCount = 0;

  const walk = (dirPath: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || visitedCount >= MAX_VISITED_DIRS) return;
    let realPath = dirPath;
    try {
      realPath = fs.realpathSync(dirPath);
    } catch {
      return;
    }
    const realKey = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
    if (visitedRealDirs.has(realKey)) return;
    visitedRealDirs.add(realKey);
    visitedCount += 1;

    const skillMdPath = path.join(dirPath, 'SKILL.md');
    if (depth > 0 && isFileSafe(skillMdPath)) {
      const fallbackName = path.basename(dirPath);
      const raw = readTextCapped(skillMdPath, MAX_SKILL_FILE_BYTES);
      const parsed = parseSkillFrontmatter(raw, fallbackName);
      const resolvedDir = path.resolve(dirPath);
      results.push({
        name: parsed.name,
        description: parsed.description,
        source: options.source,
        sourceLabel: options.sourceLabel,
        path: formatDisplayPath(resolvedDir, options.homeDir),
        fullPath: resolvedDir,
      });
      return;
    }

    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (visitedCount >= MAX_VISITED_DIRS) break;
      const entryName = entry.name;
      if (entryName === 'node_modules' || entryName === '.git') continue;
      if (options.skipDirNames?.has(entryName)) continue;

      const fullEntryPath = path.join(dirPath, entryName);
      if (entry.isDirectory() || (entry.isSymbolicLink() && isDirSafe(fullEntryPath))) {
        if (entryName.startsWith('.')) continue;
        walk(fullEntryPath, depth + 1);
      } else if (
        options.allowStandaloneMd &&
        depth === 0 &&
        entryName.toLowerCase().endsWith('.md') &&
        entryName.toLowerCase() !== 'readme.md' &&
        (entry.isFile() || (entry.isSymbolicLink() && isFileSafe(fullEntryPath)))
      ) {
        const fallbackName = entryName.replace(/\.md$/i, '');
        const raw = readTextCapped(fullEntryPath, MAX_SKILL_FILE_BYTES);
        const parsed = parseSkillFrontmatter(raw, fallbackName);
        const resolvedFile = path.resolve(fullEntryPath);
        results.push({
          name: parsed.name,
          description: parsed.description,
          source: options.source,
          sourceLabel: options.sourceLabel,
          path: formatDisplayPath(resolvedFile, options.homeDir),
          fullPath: resolvedFile,
        });
      }
    }
  };

  walk(rootDir, 0);
  return results;
}

function parseJsonMcpServers(
  filePath: string,
  homeDir: string,
  source: CliMcpItem['source'],
  sourceLabel: string
): CliMcpItem[] {
  const parsed = readJsonSafe<Record<string, unknown>>(filePath);
  if (!parsed || typeof parsed !== 'object') return [];

  const rawServers =
    parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? (parsed.mcpServers as Record<string, unknown>)
      : null;
  if (!rawServers) return [];

  const resolvedFile = path.resolve(filePath);
  const displayFile = formatDisplayPath(resolvedFile, homeDir);
  const items: CliMcpItem[] = [];

  for (const [name, rawEntry] of Object.entries(rawServers)) {
    if (!name.trim() || !rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    const rawUrl = entry.url ?? entry.serverUrl ?? entry.httpUrl ?? entry.http_url;
    const rawCommand = entry.command;
    const rawType = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';

    let transport: CliMcpItem['transport'] = 'unknown';
    let target: string | undefined;

    if (typeof rawCommand === 'string' && rawCommand.trim()) {
      transport = 'stdio';
      target = sanitizeMcpCommand(rawCommand);
    } else if (typeof rawUrl === 'string' && rawUrl.trim()) {
      transport = 'http';
      target = sanitizeMcpUrl(rawUrl);
    } else if (rawType === 'stdio') {
      transport = 'stdio';
    } else if (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamable_http') {
      transport = 'http';
    }

    const enabled = entry.disabled !== true && entry.enabled !== false;
    const description =
      typeof entry.description === 'string' && entry.description.trim()
        ? truncateText(entry.description, 140)
        : undefined;

    items.push({
      name: name.trim(),
      transport,
      enabled,
      source,
      sourceLabel,
      path: displayFile,
      fullPath: resolvedFile,
      ...(target ? { target } : {}),
      ...(description ? { description } : {}),
    });
  }

  return items;
}

function stripTomlInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return undefined;
}

function splitTomlHeaderParts(headerBody: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < headerBody.length; i += 1) {
    const ch = headerBody[i];
    if (inDouble) {
      if (escaped) {
        current += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '.') {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts.filter(Boolean);
}

export function parseCodexMcpServersToml(
  raw: string,
  filePath: string,
  homeDir: string
): CliMcpItem[] {
  const resolvedFile = path.resolve(filePath);
  const displayFile = formatDisplayPath(resolvedFile, homeDir);
  const byName = new Map<
    string,
    { command?: string; url?: string; enabled?: boolean; disabled?: boolean; description?: string }
  >();

  let currentServer: string | null = null;
  let inMcpRoot = false;

  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith('[')) {
      if (line.startsWith('[[')) {
        currentServer = null;
        inMcpRoot = false;
        continue;
      }
      const endBracket = line.lastIndexOf(']');
      if (endBracket <= 0) {
        currentServer = null;
        inMcpRoot = false;
        continue;
      }
      const parts = splitTomlHeaderParts(line.slice(1, endBracket).trim());
      if (parts.length === 1 && parts[0] === 'mcp_servers') {
        inMcpRoot = true;
        currentServer = null;
      } else if (parts.length === 2 && parts[0] === 'mcp_servers') {
        // Direct [mcp_servers.<name>] table; subtables like [mcp_servers.<name>.env] have length >= 3 and are ignored.
        inMcpRoot = false;
        currentServer = parts[1];
        if (!byName.has(currentServer)) {
          byName.set(currentServer, {});
        }
      } else {
        inMcpRoot = false;
        currentServer = null;
      }
      continue;
    }

    if (currentServer) {
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
      const val = line.slice(eqIdx + 1).trim();
      const targetEntry = byName.get(currentServer);
      if (!targetEntry) continue;

      if (key === 'command') {
        targetEntry.command = parseTomlStringValue(val);
      } else if (key === 'url' || key === 'http_url') {
        targetEntry.url = parseTomlStringValue(val);
      } else if (key === 'enabled') {
        if (val === 'true') targetEntry.enabled = true;
        else if (val === 'false') targetEntry.enabled = false;
      } else if (key === 'disabled') {
        if (val === 'true') targetEntry.disabled = true;
        else if (val === 'false') targetEntry.disabled = false;
      } else if (key === 'description') {
        targetEntry.description = parseTomlStringValue(val);
      }
      continue;
    }

    if (inMcpRoot) {
      // Optional inline table form: server_name = { command = "npx", enabled = true }
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const serverName = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
      const val = line.slice(eqIdx + 1).trim();
      if (!serverName || !val.startsWith('{') || !val.endsWith('}')) continue;
      const body = val.slice(1, -1);
      const entry: {
        command?: string;
        url?: string;
        enabled?: boolean;
        disabled?: boolean;
        description?: string;
      } = {};
      const cmdMatch = body.match(/\bcommand\s*=\s*("[^"]*"|'[^']*')/);
      if (cmdMatch) entry.command = parseTomlStringValue(cmdMatch[1]);
      const urlMatch = body.match(/\b(?:url|http_url)\s*=\s*("[^"]*"|'[^']*')/);
      if (urlMatch) entry.url = parseTomlStringValue(urlMatch[1]);
      const enabledMatch = body.match(/\benabled\s*=\s*(true|false)\b/);
      if (enabledMatch) entry.enabled = enabledMatch[1] === 'true';
      const disabledMatch = body.match(/\bdisabled\s*=\s*(true|false)\b/);
      if (disabledMatch) entry.disabled = disabledMatch[1] === 'true';
      byName.set(serverName, entry);
    }
  }

  const items: CliMcpItem[] = [];
  for (const [name, entry] of byName.entries()) {
    let transport: CliMcpItem['transport'] = 'unknown';
    let target: string | undefined;

    if (entry.command) {
      transport = 'stdio';
      target = sanitizeMcpCommand(entry.command);
    } else if (entry.url) {
      transport = 'http';
      target = sanitizeMcpUrl(entry.url);
    }

    items.push({
      name,
      transport,
      enabled: entry.disabled !== true && entry.enabled !== false,
      source: 'user',
      sourceLabel: 'Codex 配置',
      path: displayFile,
      fullPath: resolvedFile,
      ...(target ? { target } : {}),
      ...(entry.description ? { description: truncateText(entry.description, 140) } : {}),
    });
  }

  return items;
}

export function parseCodexPluginsToml(raw: string): Map<string, boolean> {
  const states = new Map<string, boolean>();
  let currentPluginId: string | null = null;

  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith('[')) {
      if (line.startsWith('[[')) {
        currentPluginId = null;
        continue;
      }
      const endBracket = line.lastIndexOf(']');
      if (endBracket <= 0) {
        currentPluginId = null;
        continue;
      }
      const parts = splitTomlHeaderParts(line.slice(1, endBracket).trim());
      if (parts.length === 2 && parts[0] === 'plugins') {
        currentPluginId = parts[1];
        if (!states.has(currentPluginId)) {
          states.set(currentPluginId, true);
        }
      } else {
        currentPluginId = null;
      }
      continue;
    }

    if (currentPluginId) {
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
      const val = line.slice(eqIdx + 1).trim();
      if (key === 'enabled') {
        if (val === 'true') states.set(currentPluginId, true);
        else if (val === 'false') states.set(currentPluginId, false);
      } else if (key === 'disabled') {
        if (val === 'true') states.set(currentPluginId, false);
        else if (val === 'false') states.set(currentPluginId, true);
      }
    }
  }

  return states;
}

function dedupeSkills(items: CliSkillItem[]): CliSkillItem[] {
  const seen = new Set<string>();
  const out: CliSkillItem[] = [];
  for (const item of items) {
    const key = item.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  const sourceRank: Record<CliSkillItem['source'], number> = {
    user: 0,
    shared: 1,
    config: 2,
  };
  return out.sort(
    (a, b) =>
      sourceRank[a.source] - sourceRank[b.source] ||
      a.sourceLabel.localeCompare(b.sourceLabel) ||
      a.name.localeCompare(b.name)
  );
}

function dedupePlugins(items: CliPluginItem[]): CliPluginItem[] {
  const seen = new Set<string>();
  const out: CliPluginItem[] = [];
  for (const item of items) {
    const key = item.id.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  const sourceRank: Record<CliPluginItem['source'], number> = {
    user: 0,
    remote: 1,
    extension: 2,
    bundled: 3,
    runtime: 4,
  };
  return out.sort(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      sourceRank[a.source] - sourceRank[b.source] ||
      a.name.localeCompare(b.name)
  );
}

function dedupeMcps(items: CliMcpItem[]): CliMcpItem[] {
  const seen = new Set<string>();
  const out: CliMcpItem[] = [];
  for (const item of items) {
    const key = item.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  const sourceRank: Record<CliMcpItem['source'], number> = {
    user: 0,
    plugin: 1,
  };
  return out.sort(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      sourceRank[a.source] - sourceRank[b.source] ||
      a.name.localeCompare(b.name)
  );
}

function makeLocation(
  kind: CliScannedLocation['kind'],
  label: string,
  targetPath: string,
  homeDir: string,
  expectDir: boolean
): CliScannedLocation {
  const fullPath = path.resolve(targetPath);
  return {
    kind,
    label,
    path: formatDisplayPath(fullPath, homeDir),
    fullPath,
    exists: expectDir ? isDirSafe(fullPath) : isFileSafe(fullPath),
  };
}

function scanAgyCapabilities(homeDir: string): CliCapabilities {
  const configRoot = path.join(homeDir, '.gemini', 'config');
  const skillsDir = path.join(configRoot, 'skills');
  const cliGlobalSkillsDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'skills');
  const geminiSharedSkillsDir = path.join(homeDir, '.gemini', 'skills');
  const sharedAgentsSkillsDir = path.join(homeDir, '.agents', 'skills');
  const pluginsDir = path.join(configRoot, 'plugins');
  const mcpConfigPath = path.join(configRoot, 'mcp_config.json');
  const configJsonPath = path.join(configRoot, 'config.json');

  const locations: CliScannedLocation[] = [
    makeLocation('skills', '用户全局 Skills', skillsDir, homeDir, true),
    makeLocation('skills', 'AGY CLI 全局 Skills', cliGlobalSkillsDir, homeDir, true),
    makeLocation('skills', 'Gemini 共享 Skills', geminiSharedSkillsDir, homeDir, true),
    makeLocation('skills', '通用 Agent Skills', sharedAgentsSkillsDir, homeDir, true),
    makeLocation('mcp', '用户全局 MCP', mcpConfigPath, homeDir, false),
    makeLocation('plugins', '已装插件目录', pluginsDir, homeDir, true),
  ];

  const skills: CliSkillItem[] = [
    ...scanSkillsDirectory(skillsDir, {
      homeDir,
      source: 'user',
      sourceLabel: '用户全局',
    }),
    ...scanSkillsDirectory(cliGlobalSkillsDir, {
      homeDir,
      source: 'user',
      sourceLabel: 'AGY CLI 全局',
    }),
    ...scanSkillsDirectory(geminiSharedSkillsDir, {
      homeDir,
      source: 'shared',
      sourceLabel: '共享 ~/.gemini',
    }),
    ...scanSkillsDirectory(sharedAgentsSkillsDir, {
      homeDir,
      source: 'shared',
      sourceLabel: '共享 ~/.agents',
    }),
  ];
  const plugins: CliPluginItem[] = [];
  const mcps: CliMcpItem[] = parseJsonMcpServers(mcpConfigPath, homeDir, 'user', '用户配置');

  const configJson = readJsonSafe<{
    plugins?: Record<string, { enabled?: boolean }>;
  }>(configJsonPath);
  const pluginStates = configJson?.plugins || {};

  if (isDirSafe(pluginsDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const pluginDir = path.join(pluginsDir, entry.name);
      if (!(entry.isDirectory() || (entry.isSymbolicLink() && isDirSafe(pluginDir)))) continue;
      if (entry.name.startsWith('.')) continue;

      const enabled = pluginStates[entry.name]?.enabled !== false;
      const manifest = readJsonSafe<{
        displayName?: string;
        name?: string;
        version?: string;
        description?: string;
        mcpServers?: string;
      }>(path.join(pluginDir, 'plugin.json'));
      const displayName = (manifest?.displayName || manifest?.name || entry.name).trim();
      const version = typeof manifest?.version === 'string' && manifest.version.trim()
        ? manifest.version.trim()
        : undefined;
      const description =
        typeof manifest?.description === 'string' && manifest.description.trim()
          ? truncateText(manifest.description, 140)
          : undefined;
      const resolvedPluginDir = path.resolve(pluginDir);

      plugins.push({
        id: entry.name,
        name: displayName,
        ...(version ? { version } : {}),
        ...(description ? { description } : {}),
        enabled,
        source: 'user',
        sourceLabel: '已装插件',
        path: formatDisplayPath(resolvedPluginDir, homeDir),
        fullPath: resolvedPluginDir,
      });

      if (!enabled) continue;

      const sourceLabel = `插件 · ${displayName}`;
      const mcpCandidates: string[] = [];
      if (typeof manifest?.mcpServers === 'string' && manifest.mcpServers.trim()) {
        mcpCandidates.push(path.resolve(pluginDir, manifest.mcpServers.trim()));
      }
      mcpCandidates.push(
        path.join(pluginDir, 'mcp_config.json'),
        path.join(pluginDir, '.mcp.json')
      );

      for (const candidate of mcpCandidates) {
        if (isFileSafe(candidate)) {
          const found = parseJsonMcpServers(candidate, homeDir, 'plugin', sourceLabel);
          if (found.length > 0) {
            mcps.push(...found);
            break;
          }
        }
      }
    }
  }

  return {
    skills: dedupeSkills(skills),
    plugins: dedupePlugins(plugins),
    mcps: dedupeMcps(mcps),
    locations,
  };
}

function classifyCodexMarketplace(marketplace: string): {
  source: CliPluginItem['source'];
  sourceLabel: string;
} {
  if (marketplace === 'openai-curated-remote') {
    return { source: 'remote', sourceLabel: '云端插件' };
  }
  if (marketplace === 'created-by-me-remote') {
    return { source: 'user', sourceLabel: '自建插件' };
  }
  if (marketplace === 'openai-bundled') {
    return { source: 'bundled', sourceLabel: '内置插件' };
  }
  if (marketplace === 'openai-primary-runtime') {
    return { source: 'runtime', sourceLabel: '运行时插件' };
  }
  return { source: 'user', sourceLabel: marketplace };
}

function pickLatestCodexPluginVersionDir(pluginRootDir: string): {
  versionDir: string;
  versionName: string;
  manifestPath: string;
} | null {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(pluginRootDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: Array<{ versionDir: string; versionName: string; manifestPath: string }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('plugin-backup-')) continue;
    const candidateDir = path.join(pluginRootDir, entry.name);
    if (!(entry.isDirectory() || (entry.isSymbolicLink() && isDirSafe(candidateDir)))) continue;
    const nestedManifest = path.join(candidateDir, '.codex-plugin', 'plugin.json');
    const rootManifest = path.join(candidateDir, 'plugin.json');
    if (isFileSafe(nestedManifest)) {
      candidates.push({ versionDir: candidateDir, versionName: entry.name, manifestPath: nestedManifest });
    } else if (isFileSafe(rootManifest)) {
      candidates.push({ versionDir: candidateDir, versionName: entry.name, manifestPath: rootManifest });
    }
  }

  if (candidates.length === 0) return null;
  const nonLatest = candidates.filter((c) => c.versionName.toLowerCase() !== 'latest');
  const pool = nonLatest.length > 0 ? nonLatest : candidates;
  pool.sort((a, b) => b.versionName.localeCompare(a.versionName, undefined, { numeric: true }));
  return pool[0];
}

function scanCodexCapabilities(homeDir: string): CliCapabilities {
  const codexRoot = path.join(homeDir, '.codex');
  const codexSkillsDir = path.join(codexRoot, 'skills');
  const sharedSkillsDir = path.join(homeDir, '.agents', 'skills');
  const configTomlPath = path.join(codexRoot, 'config.toml');
  const pluginsCacheDir = path.join(codexRoot, 'plugins', 'cache');

  const locations: CliScannedLocation[] = [
    makeLocation('skills', 'Codex 全局 Skills', codexSkillsDir, homeDir, true),
    makeLocation('skills', '通用 Agent Skills', sharedSkillsDir, homeDir, true),
    makeLocation('mcp', 'Codex 配置文件', configTomlPath, homeDir, false),
    makeLocation('plugins', 'Codex 插件目录', pluginsCacheDir, homeDir, true),
  ];

  const skills: CliSkillItem[] = [
    ...scanSkillsDirectory(codexSkillsDir, {
      homeDir,
      source: 'user',
      sourceLabel: 'Codex 全局',
      skipDirNames: new Set(['.system']),
    }),
    ...scanSkillsDirectory(sharedSkillsDir, {
      homeDir,
      source: 'shared',
      sourceLabel: '共享 ~/.agents',
    }),
  ];

  const tomlRaw = isFileSafe(configTomlPath) ? readTextCapped(configTomlPath, 256 * 1024) : '';
  const mcps = tomlRaw ? parseCodexMcpServersToml(tomlRaw, configTomlPath, homeDir) : [];
  const pluginStates = tomlRaw ? parseCodexPluginsToml(tomlRaw) : new Map<string, boolean>();
  const plugins: CliPluginItem[] = [];
  const seenPluginIds = new Set<string>();

  if (isDirSafe(pluginsCacheDir)) {
    let marketplaces: fs.Dirent[] = [];
    try {
      marketplaces = fs.readdirSync(pluginsCacheDir, { withFileTypes: true });
    } catch {
      marketplaces = [];
    }

    for (const mkt of marketplaces.sort((a, b) => a.name.localeCompare(b.name))) {
      if (mkt.name.startsWith('.')) continue;
      const mktDir = path.join(pluginsCacheDir, mkt.name);
      if (!(mkt.isDirectory() || (mkt.isSymbolicLink() && isDirSafe(mktDir)))) continue;

      let pluginDirs: fs.Dirent[] = [];
      try {
        pluginDirs = fs.readdirSync(mktDir, { withFileTypes: true });
      } catch {
        pluginDirs = [];
      }

      const { source, sourceLabel } = classifyCodexMarketplace(mkt.name);

      for (const pDir of pluginDirs.sort((a, b) => a.name.localeCompare(b.name))) {
        if (pDir.name.startsWith('.') || pDir.name.startsWith('plugin-backup-')) continue;
        const pluginRootDir = path.join(mktDir, pDir.name);
        if (!(pDir.isDirectory() || (pDir.isSymbolicLink() && isDirSafe(pluginRootDir)))) continue;

        const pluginId = `${pDir.name}@${mkt.name}`;
        const hasConfigEntry = pluginStates.has(pluginId);
        const hasRemoteInstallMarker = isFileSafe(
          path.join(pluginRootDir, '.codex-remote-plugin-install.json')
        );
        if (!hasConfigEntry && !hasRemoteInstallMarker) continue;

        const enabled = hasConfigEntry ? pluginStates.get(pluginId) !== false : true;
        const picked = pickLatestCodexPluginVersionDir(pluginRootDir);
        const manifest = picked
          ? readJsonSafe<{
              name?: string;
              version?: string;
              description?: string;
              mcpServers?: string;
              interface?: { displayName?: string; shortDescription?: string };
            }>(picked.manifestPath)
          : null;

        const displayName = (
          manifest?.interface?.displayName ||
          manifest?.name ||
          pDir.name
        ).trim();
        const version =
          (typeof manifest?.version === 'string' && manifest.version.trim()) ||
          picked?.versionName ||
          undefined;
        const rawDesc =
          manifest?.interface?.shortDescription ||
          (typeof manifest?.description === 'string' ? manifest.description.split(/\r?\n/)[0] : '');
        const description = rawDesc?.trim() ? truncateText(rawDesc, 140) : undefined;
        const resolvedDir = path.resolve(picked?.versionDir || pluginRootDir);

        seenPluginIds.add(pluginId.toLowerCase());
        plugins.push({
          id: pluginId,
          name: displayName,
          ...(version ? { version } : {}),
          ...(description ? { description } : {}),
          enabled,
          source,
          sourceLabel,
          path: formatDisplayPath(resolvedDir, homeDir),
          fullPath: resolvedDir,
        });

        // Include MCP servers from enabled user/remote plugins (skip internal bundled/runtime plumbing).
        if (enabled && picked && (source === 'remote' || source === 'user')) {
          const mcpCandidates: string[] = [];
          if (typeof manifest?.mcpServers === 'string' && manifest.mcpServers.trim()) {
            mcpCandidates.push(path.resolve(picked.versionDir, manifest.mcpServers.trim()));
          }
          mcpCandidates.push(
            path.join(picked.versionDir, '.mcp.json'),
            path.join(picked.versionDir, 'mcp_config.json')
          );
          for (const candidate of mcpCandidates) {
            if (isFileSafe(candidate)) {
              const found = parseJsonMcpServers(
                candidate,
                homeDir,
                'plugin',
                `插件 · ${displayName}`
              );
              if (found.length > 0) {
                mcps.push(...found);
                break;
              }
            }
          }
        }
      }
    }
  }

  // Also include any [plugins."..."] entries declared in config.toml whose cache folder wasn't present.
  for (const [pluginId, enabled] of pluginStates.entries()) {
    if (seenPluginIds.has(pluginId.toLowerCase())) continue;
    const atIdx = pluginId.lastIndexOf('@');
    const namePart = atIdx > 0 ? pluginId.slice(0, atIdx) : pluginId;
    const mktPart = atIdx > 0 ? pluginId.slice(atIdx + 1) : '';
    const { source, sourceLabel } = mktPart
      ? classifyCodexMarketplace(mktPart)
      : { source: 'user' as const, sourceLabel: 'Codex 配置' };
    const resolvedCfg = path.resolve(configTomlPath);
    plugins.push({
      id: pluginId,
      name: namePart,
      enabled,
      source,
      sourceLabel,
      path: formatDisplayPath(resolvedCfg, homeDir),
      fullPath: resolvedCfg,
    });
  }

  return {
    skills: dedupeSkills(skills),
    plugins: dedupePlugins(plugins),
    mcps: dedupeMcps(mcps),
    locations,
  };
}

function expandHomePrefix(rawPath: string, homeDir: string, baseDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
}

function scanPiCapabilities(homeDir: string, explicitPiAgentDir?: string): CliCapabilities {
  const piAgentDir = explicitPiAgentDir || path.join(homeDir, '.pi', 'agent');
  const piSkillsDir = path.join(piAgentDir, 'skills');
  const sharedSkillsDir = path.join(homeDir, '.agents', 'skills');
  const mcpJsonPath = path.join(piAgentDir, 'mcp.json');
  const extensionsDir = path.join(piAgentDir, 'extensions');
  const settingsJsonPath = path.join(piAgentDir, 'settings.json');

  const locations: CliScannedLocation[] = [
    makeLocation('skills', 'Pi 全局 Skills', piSkillsDir, homeDir, true),
    makeLocation('skills', '通用 Agent Skills', sharedSkillsDir, homeDir, true),
    makeLocation('mcp', 'Pi MCP 配置', mcpJsonPath, homeDir, false),
    makeLocation('plugins', 'Pi 扩展目录', extensionsDir, homeDir, true),
  ];

  const skills: CliSkillItem[] = [
    ...scanSkillsDirectory(piSkillsDir, {
      homeDir,
      source: 'user',
      sourceLabel: 'Pi 全局',
      allowStandaloneMd: true,
    }),
    ...scanSkillsDirectory(sharedSkillsDir, {
      homeDir,
      source: 'shared',
      sourceLabel: '共享 ~/.agents',
    }),
  ];

  const plugins: CliPluginItem[] = [];

  if (isDirSafe(extensionsDir)) {
    let extEntries: fs.Dirent[] = [];
    try {
      extEntries = fs.readdirSync(extensionsDir, { withFileTypes: true });
    } catch {
      extEntries = [];
    }
    for (const entry of extEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullEntry = path.resolve(extensionsDir, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && isDirSafe(fullEntry))) {
        const pkg = readJsonSafe<{ name?: string; version?: string; description?: string }>(
          path.join(fullEntry, 'package.json')
        );
        plugins.push({
          id: `ext:${entry.name}`,
          name: (pkg?.name || entry.name).trim(),
          ...(pkg?.version ? { version: pkg.version } : {}),
          ...(pkg?.description ? { description: truncateText(pkg.description, 140) } : {}),
          enabled: true,
          source: 'extension',
          sourceLabel: 'Pi 扩展',
          path: formatDisplayPath(fullEntry, homeDir),
          fullPath: fullEntry,
        });
      } else if (/\.(?:[cm]?[tj]s)$/i.test(entry.name)) {
        const baseName = entry.name.replace(/\.(?:[cm]?[tj]s)$/i, '');
        plugins.push({
          id: `ext:${entry.name}`,
          name: baseName,
          enabled: true,
          source: 'extension',
          sourceLabel: 'Pi 扩展',
          path: formatDisplayPath(fullEntry, homeDir),
          fullPath: fullEntry,
        });
      }
    }
  }

  const settingsJson = readJsonSafe<{ skills?: unknown; packages?: unknown }>(settingsJsonPath);
  if (Array.isArray(settingsJson?.packages)) {
    const resolvedSettings = path.resolve(settingsJsonPath);
    for (const rawPkg of settingsJson.packages) {
      const pkgSpec =
        typeof rawPkg === 'string'
          ? rawPkg.trim()
          : rawPkg && typeof rawPkg === 'object' && typeof (rawPkg as { source?: unknown }).source === 'string'
            ? String((rawPkg as { source: string }).source).trim()
            : '';
      if (!pkgSpec) continue;
      const isLocal = pkgSpec.startsWith('.') || pkgSpec.startsWith('~') || path.isAbsolute(pkgSpec);
      const targetFull = isLocal ? path.resolve(expandHomePrefix(pkgSpec, homeDir, piAgentDir)) : resolvedSettings;
      const cleanName = pkgSpec.replace(/^(?:npm|git):/i, '');
      plugins.push({
        id: `pkg:${pkgSpec}`,
        name: cleanName,
        enabled: true,
        source: 'user',
        sourceLabel: 'Pi 包',
        path: formatDisplayPath(targetFull, homeDir),
        fullPath: targetFull,
      });
    }
  }

  if (Array.isArray(settingsJson?.skills)) {
    for (const rawEntry of settingsJson.skills) {
      if (typeof rawEntry !== 'string') continue;
      let spec = rawEntry.trim();
      if (!spec || spec.startsWith('!') || spec.startsWith('-')) continue;
      if (spec.startsWith('+')) spec = spec.slice(1).trim();
      if (!spec || /[*?[\]]/.test(spec)) continue;

      const resolvedTarget = expandHomePrefix(spec, homeDir, piAgentDir);
      if (isDirSafe(resolvedTarget)) {
        locations.push(makeLocation('skills', 'settings.json 额外目录', resolvedTarget, homeDir, true));
        skills.push(
          ...scanSkillsDirectory(resolvedTarget, {
            homeDir,
            source: 'config',
            sourceLabel: 'settings.json',
            allowStandaloneMd: true,
          })
        );
      } else if (isFileSafe(resolvedTarget) && resolvedTarget.toLowerCase().endsWith('.md')) {
        const fallbackName = path.basename(resolvedTarget).replace(/\.md$/i, '');
        const raw = readTextCapped(resolvedTarget, MAX_SKILL_FILE_BYTES);
        const parsed = parseSkillFrontmatter(raw, fallbackName);
        const resolved = path.resolve(resolvedTarget);
        skills.push({
          name: parsed.name,
          description: parsed.description,
          source: 'config',
          sourceLabel: 'settings.json',
          path: formatDisplayPath(resolved, homeDir),
          fullPath: resolved,
        });
      }
    }
  }

  const mcps = parseJsonMcpServers(mcpJsonPath, homeDir, 'user', 'Pi 配置');

  return {
    skills: dedupeSkills(skills),
    plugins: dedupePlugins(plugins),
    mcps: dedupeMcps(mcps),
    locations,
  };
}

function scanClaudeCapabilities(homeDir: string): CliCapabilities {
  const claudeDir = path.join(homeDir, '.claude');
  const skillsDir = path.join(claudeDir, 'skills');
  const sharedSkillsDir = path.join(homeDir, '.agents', 'skills');
  const pluginsDir = path.join(claudeDir, 'plugins');
  const installedPluginsJson = path.join(pluginsDir, 'installed_plugins.json');
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const settingsJsonPath = path.join(claudeDir, 'settings.json');

  const locations: CliScannedLocation[] = [
    makeLocation('skills', '用户 Skills', skillsDir, homeDir, true),
    makeLocation('skills', '共享 Agent Skills', sharedSkillsDir, homeDir, true),
    makeLocation('plugins', '已安装 Plugins', pluginsDir, homeDir, true),
    makeLocation('mcp', '全局 MCP 配置 (.claude.json)', claudeJsonPath, homeDir, false),
    makeLocation('mcp', '全局设置 (settings.json)', settingsJsonPath, homeDir, false),
  ];

  const skills: CliSkillItem[] = [
    ...scanSkillsDirectory(skillsDir, {
      homeDir,
      source: 'user',
      sourceLabel: '用户 Skills',
      allowStandaloneMd: true,
    }),
    ...scanSkillsDirectory(sharedSkillsDir, {
      homeDir,
      source: 'shared',
      sourceLabel: '共享 Skills',
      allowStandaloneMd: false,
    }),
  ];

  const plugins: CliPluginItem[] = [];
  if (isFileSafe(installedPluginsJson)) {
    const parsed = readJsonSafe(installedPluginsJson) as Record<string, unknown> | null;
    const pluginsObj =
      parsed && typeof parsed === 'object' && parsed.plugins && typeof parsed.plugins === 'object'
        ? (parsed.plugins as Record<string, unknown>)
        : parsed && typeof parsed === 'object'
          ? parsed
          : null;
    if (pluginsObj) {
      for (const [key, val] of Object.entries(pluginsObj)) {
        if (key === 'version' || !val) continue;
        const firstEntry = Array.isArray(val) ? val[0] : val;
        const rec =
          firstEntry && typeof firstEntry === 'object'
            ? (firstEntry as Record<string, unknown>)
            : {};
        const installPath =
          typeof rec.installPath === 'string' && rec.installPath.trim()
            ? path.resolve(rec.installPath.trim())
            : pluginsDir;
        plugins.push({
          id: key,
          name: key.split('@')[0] || key,
          version: typeof rec.version === 'string' ? rec.version : undefined,
          enabled: rec.enabled !== false,
          source: 'user',
          sourceLabel: 'Claude Plugins',
          path: formatDisplayPath(installPath, homeDir),
          fullPath: installPath,
        });
      }
    }
  } else if (isDirSafe(pluginsDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const full = path.join(pluginsDir, ent.name);
      const manifest = readJsonSafe(path.join(full, '.claude-plugin', 'plugin.json')) as Record<
        string,
        unknown
      > | null;
      plugins.push({
        id: ent.name,
        name: (typeof manifest?.name === 'string' && manifest.name.trim()) || ent.name,
        version: typeof manifest?.version === 'string' ? manifest.version : undefined,
        description: typeof manifest?.description === 'string' ? manifest.description : undefined,
        enabled: true,
        source: 'user',
        sourceLabel: 'Claude Plugins',
        path: formatDisplayPath(full, homeDir),
        fullPath: full,
      });
    }
  }

  const mcps: CliMcpItem[] = [
    ...parseJsonMcpServers(claudeJsonPath, homeDir, 'user', '~/.claude.json'),
    ...parseJsonMcpServers(settingsJsonPath, homeDir, 'user', 'settings.json'),
  ];

  return {
    skills: dedupeSkills(skills),
    plugins: dedupePlugins(plugins),
    mcps: dedupeMcps(mcps),
    locations,
  };
}

export function scanCliGlobalCapabilities(
  runner: RunnerType,
  options?: ScanCapabilitiesOptions
): CliCapabilities {
  const homeDir = options?.homeDir || os.homedir();
  const piAgentDir =
    options?.piAgentDir ||
    (!options?.homeDir && process.env.PI_CODING_AGENT_DIR?.trim()
      ? path.resolve(process.env.PI_CODING_AGENT_DIR.trim())
      : undefined);

  if (runner === 'agy') return scanAgyCapabilities(homeDir);
  if (runner === 'codex') return scanCodexCapabilities(homeDir);
  if (runner === 'claude') return scanClaudeCapabilities(homeDir);
  return scanPiCapabilities(homeDir, piAgentDir);
}
