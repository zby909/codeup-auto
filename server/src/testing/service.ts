import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  maskSecret,
  normalizePathForCompare,
  RUN_ASSETS_DIR,
  WORKTREES_DIR,
} from '../config.js';
import {
  listRunWorkspaces,
  type RunEventRecord,
  type RunRecord,
  type TestEnvProfileRecord,
} from '../db/index.js';
import { parseLocalFileHref } from '../git/local-files.js';
import {
  getWorktreeRegistryEntry,
  isManagedContainerPath,
  isManagedWorktreePath,
  isWorktreesRootSafeDirectory,
  readManagedContainerMarker,
} from '../git/worktree-registry.js';
import {
  areAllSegmentsNonSymlinkDirs,
  ensureRunScreenshotsDir,
  extractSameRunAssetsRelativeSubpath,
  getVerifiedRunAssetsDir,
  getVerifiedRunAssetsRoot,
  getVerifiedRunScreenshotsDir,
  hasUnsafeRunScreenshotsDir,
  isLexicalPathInsideRoot,
  isNonSymlinkDirectory,
  isPathInsideRoot,
  SAFE_RUN_ID_RE,
} from '../run-assets.js';

export {
  ensureRunScreenshotsDir,
  getVerifiedRunAssetsDir,
  getVerifiedRunAssetsRoot,
  getVerifiedRunScreenshotsDir,
};

export type TestBrowserMode = 'fresh_headed' | 'fresh_headless' | 'cdp_reuse';
export type TestAuthType = 'none' | 'storage' | 'credentials';
export type TestStorageKind = 'localStorage' | 'sessionStorage' | 'cookie';
export type TestVerdict = '' | 'pass' | 'fail' | 'blocked';

export interface TestStorageEntry {
  id: string;
  storage: TestStorageKind;
  key: string;
  value: string;
}

export interface JwtInspectResult {
  isJwt: boolean;
  expired: boolean;
  soonExpiring: boolean;
  hasExp?: boolean;
  expiresAt?: number;
  remainingMs?: number;
  label: string;
}

export interface SafeTestStorageEntry {
  id: string;
  storage: TestStorageKind;
  key: string;
  has_value: boolean;
  value_masked: string;
  jwt: JwtInspectResult;
}

export interface TestEnvJwtSummary {
  totalJwts: number;
  expiredCount: number;
  soonExpiringCount: number;
  nearestExpiresAt?: number;
  label: string;
  status: 'none' | 'valid' | 'soon' | 'expired' | 'unknown';
}

export interface SafeTestEnvProfile {
  id: string;
  name: string;
  base_url: string;
  browser_mode: TestBrowserMode;
  cdp_port: number;
  auth_type: TestAuthType;
  storage_entries: SafeTestStorageEntry[];
  login_url: string;
  username: string;
  has_password: boolean;
  password_masked: string;
  extra_notes: string;
  jwt_summary: TestEnvJwtSummary;
  created_at: number;
  updated_at: number;
}

export interface TestEnvSnapshot {
  name: string;
  base_url: string;
  browser_mode: TestBrowserMode;
  auth_type: TestAuthType;
  cdp_port: number;
}

export interface CdpStatusResult {
  reachable: boolean;
  port: number;
  browser?: string;
  webSocketDebuggerUrl?: string;
  tabsCount?: number;
  error?: string;
}

const VALID_BROWSER_MODES = new Set<TestBrowserMode>([
  'fresh_headed',
  'fresh_headless',
  'cdp_reuse',
]);
const VALID_AUTH_TYPES = new Set<TestAuthType>(['none', 'storage', 'credentials']);
const VALID_STORAGE_KINDS = new Set<TestStorageKind>(['localStorage', 'sessionStorage', 'cookie']);
const VALID_VERDICTS = new Set<TestVerdict>(['', 'pass', 'fail', 'blocked']);

const SENSITIVE_QUERY_KEY_RE =
  /^(?:access_?token|private_?token|id_?token|refresh_?token|auth(?:orization)?|token|api_?key|api_?secret|client_?secret|secret|sig(?:nature)?|ticket|code|session(?:_?id)?|pwd|password)$/i;

export function normalizeTestBrowserMode(raw: unknown): TestBrowserMode {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return VALID_BROWSER_MODES.has(s as TestBrowserMode) ? (s as TestBrowserMode) : 'fresh_headed';
}

export function normalizeTestAuthType(raw: unknown): TestAuthType {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return VALID_AUTH_TYPES.has(s as TestAuthType) ? (s as TestAuthType) : 'none';
}

export function parseStrictTestVerdict(raw: unknown): TestVerdict {
  if (typeof raw !== 'string') {
    throw new Error('测试结论格式无效（仅支持 pass / fail / blocked 或空字符串）');
  }
  const s = raw.trim().toLowerCase();
  if (!VALID_VERDICTS.has(s as TestVerdict)) {
    throw new Error(`无效的测试结论："${raw}"（仅支持 pass / fail / blocked 或空字符串）`);
  }
  return s as TestVerdict;
}

function hasSensitiveQueryString(qs: string): boolean {
  if (!qs) return false;
  const params = new URLSearchParams(qs);
  for (const k of params.keys()) {
    if (SENSITIVE_QUERY_KEY_RE.test(k)) return true;
  }
  return false;
}

function scrubSensitiveQueryString(qs: string): { next: string; mutated: boolean } {
  const params = new URLSearchParams(qs);
  let mutated = false;
  for (const k of Array.from(params.keys())) {
    if (SENSITIVE_QUERY_KEY_RE.test(k)) {
      params.delete(k);
      mutated = true;
    }
  }
  return { next: params.toString(), mutated };
}

function isKeyValueOAuthFragment(body: string): boolean {
  if (!body || body.startsWith('/')) return false;
  const eqIdx = body.indexOf('=');
  if (eqIdx <= 0) return false;
  const qIdx = body.indexOf('?');
  // Distinguish "#access_token=demo&next=/users?tab=active" (eqIdx < qIdx -> OAuth fragment)
  // from "#login?token=demo" (qIdx < eqIdx -> hash route with query string)
  return qIdx === -1 || eqIdx < qIdx;
}

function hasSensitiveHashParams(hash: string): boolean {
  if (!hash) return false;
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!body) return false;
  // 1. Key-value OAuth fragment (including mixed ones like #access_token=demo&next=/users?tab=active)
  if (isKeyValueOAuthFragment(body)) {
    const fragQs = new URLSearchParams(body);
    for (const [k, v] of fragQs.entries()) {
      if (SENSITIVE_QUERY_KEY_RE.test(k)) return true;
      const vq = v.indexOf('?');
      if (vq >= 0 && hasSensitiveQueryString(v.slice(vq + 1))) return true;
    }
  }
  // 2. Hash route with query string: #/users?token=abc or #login?token=demo
  const qIdx = body.indexOf('?');
  if (qIdx >= 0 && hasSensitiveQueryString(body.slice(qIdx + 1))) {
    return true;
  }
  return false;
}

export function normalizeTestEnvUrl(raw: unknown, fieldLabel = '入口地址'): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new Error(`${fieldLabel}必须为字符串`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldLabel}格式无效，请填写以 http:// 或 https:// 开头的完整地址`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${fieldLabel}仅支持 http:// 或 https:// 协议`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${fieldLabel}不能包含内嵌账号密码，请改用下方的账号密码或存储项认证配置`);
  }
  for (const k of parsed.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEY_RE.test(k)) {
      throw new Error(
        `${fieldLabel}不能携带敏感鉴权参数（${k}），请去掉该参数并改用下方的存储项或账号密码认证配置`
      );
    }
  }
  if (hasSensitiveHashParams(parsed.hash)) {
    throw new Error(
      `${fieldLabel}的 Hash / Fragment 不能携带敏感鉴权参数，请去掉后改用下方的认证配置`
    );
  }
  return trimmed;
}

/**
 * Strip embedded userinfo and sensitive auth query/hash/OAuth-fragment parameters from URLs
 * before persisting into environment snapshots, prompts, API responses, or Yunxiao bug drafts.
 */
export function sanitizeUrlForDisplay(rawUrl: string | undefined | null): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    u.username = '';
    u.password = '';
    for (const k of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEY_RE.test(k)) {
        u.searchParams.delete(k);
      }
    }
    if (u.hash) {
      const body = u.hash.startsWith('#') ? u.hash.slice(1) : u.hash;
      if (isKeyValueOAuthFragment(body)) {
        // Key-value OAuth fragment (including mixed #access_token=demo&next=/users?token=x&tab=active)
        const fragQs = new URLSearchParams(body);
        let mutated = false;
        const rebuilt: Array<[string, string]> = [];
        for (const [k, v] of fragQs.entries()) {
          if (SENSITIVE_QUERY_KEY_RE.test(k)) {
            mutated = true;
            continue;
          }
          const vq = v.indexOf('?');
          if (vq >= 0) {
            const sub = scrubSensitiveQueryString(v.slice(vq + 1));
            if (sub.mutated) {
              mutated = true;
              const prefix = v.slice(0, vq);
              rebuilt.push([k, sub.next ? `${prefix}?${sub.next}` : prefix]);
              continue;
            }
          }
          rebuilt.push([k, v]);
        }
        if (mutated) {
          const nextFrag = new URLSearchParams(rebuilt).toString();
          u.hash = nextFrag ? `#${nextFrag}` : '';
        }
      } else if (body.includes('?')) {
        // Hash route with query string: #/users?token=xxx&page=2
        const qIdx = u.hash.indexOf('?');
        const hashPath = u.hash.slice(0, qIdx);
        const sub = scrubSensitiveQueryString(u.hash.slice(qIdx + 1));
        if (sub.mutated) {
          u.hash = sub.next ? `${hashPath}?${sub.next}` : hashPath;
        }
      }
    }
    return u.toString();
  } catch {
    return trimmed;
  }
}

export interface RunSecretRedactor {
  hasSecrets: boolean;
  redactText: (input: string) => string;
  redactStreamSnapshot: (snapshot: string, isDone?: boolean) => string;
  redactMeta: <T>(meta: T) => T;
  createStreamFilter: (onEmit: (chunk: string) => void) => {
    push: (chunk: string) => void;
    flush: () => void;
  };
}

export function collectTestEnvSecrets(env: TestEnvProfileRecord | null | undefined): string[] {
  if (!env) return [];
  const rawSet = new Set<string>();
  const addVariants = (rawVal: string) => {
    const trimmed = rawVal.trim();
    if (!trimmed) return;
    // Protect short non-empty secrets cleanly: >= 2 chars are redacted directly (plus encoded/escaped forms);
    // 1-char edge-case secrets are redacted in structured quoted/key-value forms so normal prose isn't mangled.
    if (trimmed.length === 1) {
      rawSet.add(`"${trimmed}"`);
      rawSet.add(`'${trimmed}'`);
      rawSet.add(`\`${trimmed}\``);
      rawSet.add(`=${trimmed}`);
      return;
    }
    const candidates = new Set<string>([rawVal, trimmed]);
    const unquoted = trimmed.replace(/^["']|["']$/g, '').trim();
    if (unquoted.length >= 2) candidates.add(unquoted);
    const noBearer = unquoted.replace(/^Bearer\s+/i, '').trim();
    if (noBearer.length >= 2) candidates.add(noBearer);
    for (const c of Array.from(candidates)) {
      if (c.length < 2) continue;
      rawSet.add(c);
      try {
        const enc = encodeURIComponent(c);
        if (enc && enc !== c && enc.length >= 2) rawSet.add(enc);
      } catch {
        // ignore
      }
      try {
        const jsonEsc = JSON.stringify(c).slice(1, -1);
        if (jsonEsc && jsonEsc !== c && jsonEsc.length >= 2) rawSet.add(jsonEsc);
      } catch {
        // ignore
      }
    }
  };

  if (env.password) {
    addVariants(env.password);
  }
  for (const entry of parseStorageEntries(env.storage_entries)) {
    if (entry.value) {
      addVariants(entry.value);
    }
  }
  // Longest first so full "Bearer <token>" or quoted values redact cleanly before shorter substrings
  return Array.from(rawSet).sort((a, b) => b.length - a.length);
}

export function createRunSecretRedactor(secrets: string[]): RunSecretRedactor {
  const unique = Array.from(new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 2))).sort(
    (a, b) => b.length - a.length
  );
  if (unique.length === 0) {
    return {
      hasSecrets: false,
      redactText: (s) => s,
      redactStreamSnapshot: (s) => s,
      redactMeta: <T>(m: T) => m,
      createStreamFilter: (onEmit) => ({
        push: (chunk) => {
          if (chunk) onEmit(chunk);
        },
        flush: () => {},
      }),
    };
  }

  const maxLen = unique[0].length;
  const redactText = (input: string): string => {
    if (!input) return input;
    let out = input;
    for (const secret of unique) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[SECRET_REDACTED]');
      }
    }
    return out;
  };

  const redactMetaDeep = (val: unknown, depth = 0): unknown => {
    if (depth > 8 || val === null || val === undefined) return val;
    if (typeof val === 'string') return redactText(val);
    if (Array.isArray(val)) return val.map((item) => redactMetaDeep(item, depth + 1));
    if (typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = redactMetaDeep(v, depth + 1);
      }
      return out;
    }
    return val;
  };

  const longestPrefixHoldback = (buf: string): number => {
    const checkLen = Math.min(buf.length, maxLen - 1);
    if (checkLen <= 0) return 0;
    const tail = buf.slice(buf.length - checkLen);
    for (let len = checkLen; len >= 1; len -= 1) {
      const suffix = tail.slice(tail.length - len);
      for (const s of unique) {
        if (s.length > len && s.startsWith(suffix)) {
          return len;
        }
      }
    }
    return 0;
  };

  return {
    hasSecrets: true,
    redactText,
    redactStreamSnapshot: (snapshot: string, isDone = false) => {
      if (!snapshot) return snapshot;
      const cleaned = redactText(snapshot);
      if (isDone) return cleaned;
      const hold = longestPrefixHoldback(cleaned);
      return hold > 0 ? cleaned.slice(0, cleaned.length - hold) : cleaned;
    },
    redactMeta: <T>(m: T) => redactMetaDeep(m) as T,
    createStreamFilter: (onEmit) => {
      let pending = '';
      return {
        push: (chunk: string) => {
          if (!chunk) return;
          pending = redactText(pending + chunk);
          const hold = longestPrefixHoldback(pending);
          const emitLen = pending.length - hold;
          if (emitLen > 0) {
            onEmit(pending.slice(0, emitLen));
            pending = pending.slice(emitLen);
          }
        },
        flush: () => {
          if (!pending) return;
          const finalOut = redactText(pending);
          pending = '';
          if (finalOut) onEmit(finalOut);
        },
      };
    },
  };
}

export function buildTestEnvSnapshot(rec: TestEnvProfileRecord): string {
  const snap: TestEnvSnapshot = {
    name: rec.name,
    base_url: sanitizeUrlForDisplay(rec.base_url),
    browser_mode: normalizeTestBrowserMode(rec.browser_mode),
    auth_type: normalizeTestAuthType(rec.auth_type),
    cdp_port: Number(rec.cdp_port) || 9222,
  };
  return JSON.stringify(snap);
}

export function normalizeCdpPort(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 9222;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    throw new Error('调试端口必须是 1024 ~ 65535 之间的整数');
  }
  return num;
}

export function parseStorageEntries(rawJson: string | undefined | null): TestStorageEntry[] {
  if (!rawJson || !rawJson.trim()) return [];
  try {
    const arr = JSON.parse(rawJson);
    if (!Array.isArray(arr)) return [];
    const out: TestStorageEntry[] = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const storage = VALID_STORAGE_KINDS.has(obj.storage as TestStorageKind)
        ? (obj.storage as TestStorageKind)
        : 'localStorage';
      const key = typeof obj.key === 'string' ? obj.key.trim() : '';
      const value = typeof obj.value === 'string' ? obj.value : '';
      if (!key) continue;
      const id =
        typeof obj.id === 'string' && obj.id.trim()
          ? obj.id.trim()
          : `se-${crypto.createHash('sha1').update(`${storage}:${key}`).digest('hex').slice(0, 10)}`;
      out.push({ id, storage, key, value });
    }
    return out.slice(0, 20);
  } catch {
    return [];
  }
}

export function sanitizeStorageEntriesInput(
  raw: unknown,
  existingEntries: TestStorageEntry[] = []
): TestStorageEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error('存储项配置必须为数组');
  }
  if (raw.length > 20) {
    throw new Error('单个测试环境最多配置 20 条存储键值');
  }
  const existingById = new Map(existingEntries.map((e) => [e.id, e]));
  const existingByPair = new Map(existingEntries.map((e) => [`${e.storage}:${e.key}`, e]));
  const out: TestStorageEntry[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') {
      throw new Error(`第 ${i + 1} 条存储项格式无效`);
    }
    const obj = item as Record<string, unknown>;
    const rawStorage = typeof obj.storage === 'string' ? obj.storage.trim() : 'localStorage';
    if (!VALID_STORAGE_KINDS.has(rawStorage as TestStorageKind)) {
      throw new Error(`第 ${i + 1} 条存储项类型无效：${rawStorage}`);
    }
    const storage = rawStorage as TestStorageKind;
    const key = typeof obj.key === 'string' ? obj.key.trim() : '';
    if (!key) {
      throw new Error(`第 ${i + 1} 条存储项的 Key 不能为空`);
    }
    if (key.length > 128) {
      throw new Error(`存储项 Key「${key.slice(0, 16)}…」长度不能超过 128 字符`);
    }
    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const prev = (rawId ? existingById.get(rawId) : undefined) || existingByPair.get(`${storage}:${key}`);
    const keepExisting = obj.keep_existing === true;
    const rawValue = typeof obj.value === 'string' ? obj.value : '';
    const value = rawValue !== '' ? rawValue : keepExisting && prev ? prev.value : '';
    if (value.length > 16384) {
      throw new Error(`存储项「${key}」的值长度不能超过 16KB`);
    }
    let id = rawId || prev?.id || `se-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    if (seenIds.has(id)) {
      id = `se-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    }
    seenIds.add(id);
    out.push({ id, storage, key, value });
  }
  return out;
}

function formatDurationShort(absMs: number): string {
  const mins = Math.max(1, Math.round(absMs / 60_000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = absMs / 3_600_000;
  if (hours < 48) {
    return `${hours >= 10 ? Math.round(hours) : Number(hours.toFixed(1))} 小时`;
  }
  const days = absMs / 86_400_000;
  return `${days >= 10 ? Math.round(days) : Number(days.toFixed(1))} 天`;
}

function decodeBase64UrlJson(seg: string): Record<string, unknown> | null {
  try {
    const norm = seg.replace(/-/g, '+').replace(/_/g, '/');
    const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
    const jsonStr = Buffer.from(norm + pad, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonStr);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function stripOptionalTokenWrapper(raw: string): string {
  let s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  if (/^Bearer\s+/i.test(s)) {
    s = s.replace(/^Bearer\s+/i, '').trim();
  }
  return s;
}

export function inspectJwtToken(raw: string, nowMs = Date.now()): JwtInspectResult {
  const candidate = stripOptionalTokenWrapper(raw || '');
  if (!candidate) {
    return { isJwt: false, expired: false, soonExpiring: false, hasExp: false, label: '' };
  }
  const parts = candidate.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { isJwt: false, expired: false, soonExpiring: false, hasExp: false, label: '' };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) {
    return { isJwt: false, expired: false, soonExpiring: false, hasExp: false, label: '' };
  }
  const header = decodeBase64UrlJson(parts[0]);
  const payload = decodeBase64UrlJson(parts[1]);
  if (!header || !payload || typeof header.alg !== 'string') {
    return { isJwt: false, expired: false, soonExpiring: false, hasExp: false, label: '' };
  }
  const rawExp = payload.exp;
  if (typeof rawExp !== 'number' || !Number.isFinite(rawExp) || rawExp < 0) {
    return {
      isJwt: true,
      expired: false,
      soonExpiring: false,
      hasExp: false,
      label: '无法判断有效期（无 exp）',
    };
  }
  const expiresAt = rawExp < 1e12 ? Math.round(rawExp * 1000) : Math.round(rawExp);
  const remainingMs = expiresAt - nowMs;
  if (remainingMs <= 0) {
    return {
      isJwt: true,
      expired: true,
      soonExpiring: false,
      hasExp: true,
      expiresAt,
      remainingMs,
      label: `已过期 ${formatDurationShort(Math.abs(remainingMs))}`,
    };
  }
  const soonExpiring = remainingMs <= 30 * 60_000;
  return {
    isJwt: true,
    expired: false,
    soonExpiring,
    hasExp: true,
    expiresAt,
    remainingMs,
    label: `剩 ${formatDurationShort(remainingMs)}`,
  };
}

export function toSafeTestEnvProfile(
  rec: TestEnvProfileRecord,
  nowMs = Date.now()
): SafeTestEnvProfile {
  const entries = parseStorageEntries(rec.storage_entries);
  const safeEntries: SafeTestStorageEntry[] = entries.map((e) => {
    const jwt = inspectJwtToken(e.value, nowMs);
    return {
      id: e.id,
      storage: e.storage,
      key: e.key,
      has_value: Boolean(e.value.trim()),
      value_masked: maskSecret(stripOptionalTokenWrapper(e.value)),
      jwt,
    };
  });

  const jwtEntries = safeEntries.filter((e) => e.jwt.isJwt);
  const expiredEntries = jwtEntries
    .filter((e) => e.jwt.expired)
    .sort((a, b) => (a.jwt.expiresAt ?? 0) - (b.jwt.expiresAt ?? 0));
  const soonEntries = jwtEntries
    .filter((e) => !e.jwt.expired && e.jwt.soonExpiring)
    .sort((a, b) => (a.jwt.expiresAt ?? 0) - (b.jwt.expiresAt ?? 0));
  const validWithExp = jwtEntries
    .filter((e) => !e.jwt.expired && typeof e.jwt.expiresAt === 'number')
    .sort((a, b) => (a.jwt.expiresAt ?? 0) - (b.jwt.expiresAt ?? 0));

  let jwt_summary: TestEnvJwtSummary;
  if (jwtEntries.length === 0) {
    jwt_summary = {
      totalJwts: 0,
      expiredCount: 0,
      soonExpiringCount: 0,
      label: '',
      status: 'none',
    };
  } else if (expiredEntries.length > 0) {
    jwt_summary = {
      totalJwts: jwtEntries.length,
      expiredCount: expiredEntries.length,
      soonExpiringCount: soonEntries.length,
      nearestExpiresAt: expiredEntries[0].jwt.expiresAt,
      label:
        expiredEntries.length > 1
          ? `${expiredEntries.length} 个 Token 已过期`
          : `Token ${expiredEntries[0].jwt.label}`,
      status: 'expired',
    };
  } else if (soonEntries.length > 0) {
    jwt_summary = {
      totalJwts: jwtEntries.length,
      expiredCount: 0,
      soonExpiringCount: soonEntries.length,
      nearestExpiresAt: soonEntries[0].jwt.expiresAt,
      label: `Token 即将过期（${soonEntries[0].jwt.label}）`,
      status: 'soon',
    };
  } else if (validWithExp.length > 0) {
    const nearest = validWithExp[0];
    jwt_summary = {
      totalJwts: jwtEntries.length,
      expiredCount: 0,
      soonExpiringCount: 0,
      nearestExpiresAt: nearest.jwt.expiresAt,
      label: `Token 未到期（${nearest.jwt.label}）`,
      status: 'valid',
    };
  } else {
    jwt_summary = {
      totalJwts: jwtEntries.length,
      expiredCount: 0,
      soonExpiringCount: 0,
      label: '无法判断有效期（无 exp）',
      status: 'unknown',
    };
  }

  return {
    id: rec.id,
    name: rec.name,
    base_url: sanitizeUrlForDisplay(rec.base_url),
    browser_mode: normalizeTestBrowserMode(rec.browser_mode),
    cdp_port: Number(rec.cdp_port) || 9222,
    auth_type: normalizeTestAuthType(rec.auth_type),
    storage_entries: safeEntries,
    login_url: sanitizeUrlForDisplay(rec.login_url),
    username: rec.username,
    has_password: Boolean(rec.password),
    password_masked: rec.password ? '••••••••' : '',
    extra_notes: rec.extra_notes,
    jwt_summary,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
  };
}

/**
 * Strip fenced code blocks and markdown blockquotes before verdict extraction
 * so examples or quoted historical notes never produce false test verdicts.
 */
function stripCodeAndQuotes(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;
    if (trimmed.startsWith('>')) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * Extract structured test verdict conservatively from AI final summary text.
 * 1. Prefer explicit bracketed `[VERDICT: PASS|FAIL|BLOCKED]` / `[[VERDICT: ...]]`
 *    (excluding code blocks, blockquotes, and format-example lines), taking the last match.
 * 2. Fallback only to explicit Chinese conclusion lines or clear opening verdict statements,
 *    staying conservative (returns '') on ambiguous/partial/historical phrasing.
 */
export function extractTestVerdict(text: string | undefined | null): TestVerdict {
  const raw = (text || '').trim();
  if (!raw) return '';

  const cleaned = stripCodeAndQuotes(raw);
  const rawLines = cleaned.split('\n');

  const HISTORY_PREFIX_RE = /(?:上次|此前|之前|历史|原单)/;
  // Do NOT match bare "复测" so phrases like "上次复测通过" are NOT treated as current-turn verdicts
  const CURRENT_MARKER_RE = /(?:本次|当前|此次|目前|本轮|本次复测|重新实测)/;

  // 1. Explicit bracketed tag: prefer standalone `[VERDICT: ...]` lines first; for inline lines,
  //    filter per clause so "上次 [VERDICT: PASS]，本次测试失败。" ignores the historical clause.
  const tagRe = /\[{1,2}\s*VERDICT\s*[:：]\s*(PASS|FAIL|BLOCKED)\s*\]{1,2}/gi;
  const standaloneTagRe = /^\s*[*#_>\-\s]*\[{1,2}\s*VERDICT\s*[:：]\s*(PASS|FAIL|BLOCKED)\s*\]{1,2}[*_\s]*$/i;
  const EXAMPLE_HINT_RE = /(?:示例|格式|模板|例如|example|format)\s*[:：]?/i;
  let lastStandaloneTag: TestVerdict = '';
  let lastInlineTag: TestVerdict = '';
  const toVerdict = (token: string): TestVerdict => {
    const up = token.toUpperCase();
    if (up === 'PASS') return 'pass';
    if (up === 'FAIL') return 'fail';
    if (up === 'BLOCKED') return 'blocked';
    return '';
  };

  for (const line of rawLines) {
    const standaloneMatch = line.match(standaloneTagRe);
    if (standaloneMatch) {
      lastStandaloneTag = toVerdict(standaloneMatch[1]);
      continue;
    }
    const withoutInlineCode = line.replace(/`[^`]*`/g, '');
    const strippedLine = withoutInlineCode.replace(tagRe, '');
    tagRe.lastIndex = 0;
    if (EXAMPLE_HINT_RE.test(strippedLine)) {
      continue;
    }
    // Filter whole pure-historical lines FIRST, then split by sentence delimiters so
    // "上次测试，结论为 [VERDICT: PASS]。本次尚未执行。" drops the historical sentence cleanly
    // before clause-level splitting handles "上次 [VERDICT: PASS]，本次测试失败。".
    if (HISTORY_PREFIX_RE.test(strippedLine) && !CURRENT_MARKER_RE.test(strippedLine)) {
      continue;
    }
    const sentences = withoutInlineCode.split(/[。！？!]+/);
    for (const sentence of sentences) {
      const strippedSentence = sentence.replace(tagRe, '');
      tagRe.lastIndex = 0;
      if (HISTORY_PREFIX_RE.test(strippedSentence) && !CURRENT_MARKER_RE.test(strippedSentence)) {
        continue;
      }
      const clauses = sentence.split(/[，,；;]+/);
      for (const clause of clauses) {
        const strippedClause = clause.replace(tagRe, '');
        tagRe.lastIndex = 0;
        if (HISTORY_PREFIX_RE.test(strippedClause) && !CURRENT_MARKER_RE.test(strippedClause)) {
          continue;
        }
        let match: RegExpExecArray | null;
        while ((match = tagRe.exec(clause)) !== null) {
          const v = toVerdict(match[1]);
          if (v) lastInlineTag = v;
        }
        tagRe.lastIndex = 0;
      }
    }
  }
  if (lastStandaloneTag) return lastStandaloneTag;
  if (lastInlineTag) return lastInlineTag;

  const lines = rawLines
    .map((l) => l.replace(/[*`#]/g, '').trim())
    .filter(Boolean);

  const FAIL_RE = /(?:实测失败|测试失败|验证失败|执行失败|未通过|不通过|结果[:：]\s*失败|结论[:：]\s*失败)/i;
  const BLOCKED_RE = /(?:实测阻塞|测试阻塞|验证阻塞|已阻塞|被阻塞|无法验证|无法执行|环境不可用|结果[:：]\s*阻塞|结论[:：]\s*阻塞)/i;
  const PASS_RE = /(?:实测通过|测试通过|验证通过|全部通过|用例通过|结果[:：]\s*通过|结论[:：]\s*通过)/i;
  const PARTIAL_PENDING_RE =
    /(?:尚未验证|未验证|待验证|尚未执行|未执行|尚未实测|未实测|未开始|部分通过|仅.*通过)/i;

  const classifySegment = (seg: string): TestVerdict => {
    if (FAIL_RE.test(seg)) return 'fail';
    if (BLOCKED_RE.test(seg)) return 'blocked';
    if (PASS_RE.test(seg) && !PARTIAL_PENDING_RE.test(seg)) return 'pass';
    return '';
  };

  const classifyLine = (line: string): TestVerdict => {
    // Pure historical lines (e.g. "上次测试通过。") must never become the current run's verdict
    if (HISTORY_PREFIX_RE.test(line)) {
      if (!CURRENT_MARKER_RE.test(line)) return '';
      // Contrast sentence (e.g. "上次测试失败，本次实测通过" or "此前环境不可用，目前已恢复，测试通过")
      const clauses = line.split(/[，,；;。]/).map((c) => c.trim()).filter(Boolean);
      const curIdx = clauses.findIndex((c) => CURRENT_MARKER_RE.test(c));
      const tail = curIdx >= 0 ? clauses.slice(curIdx).join('，') : clauses.slice(-1).join('，');
      return classifySegment(tail);
    }
    return classifySegment(line);
  };

  // 2a. Explicit conclusion lines take precedence (check from last to first)
  const conclusionLines = lines.filter((l) =>
    /^(?:最终结论|总体结论|测试结论|实测结论|验证结论|结论|总体结果|测试结果)\s*[:：]/.test(l)
  );
  for (let i = conclusionLines.length - 1; i >= 0; i -= 1) {
    const v = classifyLine(conclusionLines[i]);
    if (v) return v;
  }

  // 2b. Concise opening summary lines (first 4 non-empty lines)
  const openingLines = lines.slice(0, 4);
  for (const line of openingLines) {
    const v = classifyLine(line);
    if (v === 'fail' || v === 'blocked') return v;
  }
  for (const line of openingLines) {
    const v = classifyLine(line);
    if (v === 'pass') return 'pass';
  }
  return '';
}

export async function probeCdpPort(portInput: unknown = 9222): Promise<CdpStatusResult> {
  const port = normalizeCdpPort(portInput);
  try {
    const versionRes = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!versionRes.ok) {
      return {
        reachable: false,
        port,
        error: `端口 ${port} 返回 HTTP ${versionRes.status}`,
      };
    }
    const ver = (await versionRes.json()) as {
      Browser?: string;
      webSocketDebuggerUrl?: string;
    };
    const wsUrl = typeof ver?.webSocketDebuggerUrl === 'string' ? ver.webSocketDebuggerUrl.trim() : '';
    if (!wsUrl || !/^wss?:\/\//i.test(wsUrl)) {
      return {
        reachable: false,
        port,
        error: `端口 ${port} 未返回有效的 Chrome DevTools WebSocket 地址（可能被其他 HTTP 服务占用）`,
      };
    }
    let tabsCount: number | undefined;
    try {
      const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(800),
      });
      if (listRes.ok) {
        const list = (await listRes.json()) as Array<{ type?: string }>;
        if (Array.isArray(list)) {
          tabsCount = list.filter((t) => !t.type || t.type === 'page').length;
        }
      }
    } catch {
      // tabsCount is optional
    }
    return {
      reachable: true,
      port,
      browser: ver.Browser || 'Chromium',
      webSocketDebuggerUrl: wsUrl,
      tabsCount,
    };
  } catch {
    return {
      reachable: false,
      port,
      error: `本机 127.0.0.1:${port} 调试端口未开启`,
    };
  }
}

export function detectLocalChromiumExecutable(): string | null {
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localApp
        ? [path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe')]
        : []),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localApp
        ? [path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
        : [])
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge'
    );
  }
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    } catch {
      // skip inaccessible candidate
    }
  }
  return null;
}

export async function launchDebuggingChrome(opts: {
  port?: unknown;
  initialUrl?: unknown;
}): Promise<
  CdpStatusResult & {
    launched: boolean;
    executablePath?: string;
    userDataDir?: string;
  }
> {
  const port = normalizeCdpPort(opts.port);
  const initialUrl = normalizeTestEnvUrl(opts.initialUrl, '初始打开地址');

  const already = await probeCdpPort(port);
  if (already.reachable) {
    return {
      ...already,
      launched: false,
    };
  }

  const exe = detectLocalChromiumExecutable();
  if (!exe) {
    throw new Error('未在本机检测到 Chrome / Edge 浏览器，请先安装 Chrome 或手动启动调试端口');
  }

  const userDataDir = path.join(DATA_DIR, 'chrome-cdp-profiles', `port-${port}`);
  fs.mkdirSync(userDataDir, { recursive: true });

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (initialUrl) {
    args.push(initialUrl);
  }

  let spawnErr: Error | null = null;
  const child = spawn(exe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  // Always listen for 'error' before unref() so EACCES/ENOENT/policy blocks never crash the Node process
  child.on('error', (err) => {
    spawnErr = err;
  });
  child.unref();

  for (let i = 0; i < 10; i += 1) {
    await new Promise((r) => setTimeout(r, 350));
    if (spawnErr) {
      throw new Error(`拉起浏览器失败：${(spawnErr as Error).message}`);
    }
    const status = await probeCdpPort(port);
    if (status.reachable) {
      return {
        ...status,
        launched: true,
        executablePath: exe,
        userDataDir,
      };
    }
  }

  if (spawnErr) {
    throw new Error(`拉起浏览器失败：${(spawnErr as Error).message}`);
  }

  return {
    reachable: false,
    port,
    launched: true,
    executablePath: exe,
    userDataDir,
    error: `已拉起浏览器进程，但端口 ${port} 尚未响应（可能仍在初始化或被占用）`,
  };
}

export interface RunScreenshotItem {
  name: string;
  path: string;
  size: number;
  mtime: number;
  previewUrl: string;
  canEmbedBase64: boolean;
  source: 'referenced' | 'workspace';
}

const IMAGE_FILE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const IGNORED_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.pnpm',
  '.next',
  '.vite',
  'coverage',
]);

export const MAX_EMBED_BUG_IMAGES = 4;
export const MAX_SINGLE_BUG_IMAGE_BYTES = 900 * 1024;
export const MAX_TOTAL_BUG_IMAGE_BYTES = 3 * 1024 * 1024;

function detectImageMimeFromMagicBytes(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: 47 49 46 38
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  // BMP: 42 4D
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  return null;
}

type ManagedDirOwnershipResult =
  | { kind: 'ok'; realDir: string }
  | { kind: 'missing' }
  | { kind: 'blocked'; blockedPaths: string[] };

function collectBlockedPaths(rawPath: string): string[] {
  const out: string[] = [];
  const resolved = path.resolve(rawPath);
  out.push(resolved);
  try {
    const real = fs.realpathSync(resolved);
    if (normalizePathForCompare(real) !== normalizePathForCompare(resolved)) {
      out.push(real);
    }
  } catch {
    // symlink target or broken path may not resolve
  }
  return out;
}

/**
 * Single fail-closed ownership & symlink verifier for run directories shared across
 * screenshot scanning, bug embedding, and Explorer directory opening.
 */
function validateRunDirectoryOwnership(
  run: RunRecord,
  candidateDir: string,
  mode: 'container' | 'worktree' | 'direct' | 'non_git' | 'scratch',
  repoLocalPath?: string
): ManagedDirOwnershipResult {
  const trimmed = (candidateDir || '').trim();
  if (!trimmed) return { kind: 'missing' };
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(trimmed);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'blocked', blockedPaths: collectBlockedPaths(trimmed) };
  }
  const resolved = path.resolve(trimmed);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
  }
  const isScratchOrAssets =
    mode === 'scratch' ||
    run.repo_id === '__testcase_scratch__' ||
    isLexicalPathInsideRoot(resolved, path.resolve(RUN_ASSETS_DIR)) ||
    isPathInsideRoot(resolved, path.resolve(RUN_ASSETS_DIR));

  try {
    if (isScratchOrAssets) {
      if (!SAFE_RUN_ID_RE.test(run.id)) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      const verifiedRunDir = getVerifiedRunAssetsDir(run.id);
      if (!verifiedRunDir) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      if (!areAllSegmentsNonSymlinkDirs(RUN_ASSETS_DIR, resolved)) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      const realDir = fs.realpathSync(resolved);
      if (!isPathInsideRoot(realDir, verifiedRunDir)) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      return { kind: 'ok', realDir };
    }

    if (mode === 'container') {
      const wtRoot = isWorktreesRootSafeDirectory();
      if (!wtRoot.ok || !isManagedContainerPath(resolved)) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      // Fail-closed: managed ws-* container MUST carry a valid non-symlink marker owned by THIS run
      const marker = readManagedContainerMarker(resolved);
      if (!marker || marker.runId !== run.id) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      const realDir = fs.realpathSync(resolved);
      if (!isPathInsideRoot(realDir, fs.realpathSync(WORKTREES_DIR))) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      return { kind: 'ok', realDir };
    }

    if (mode === 'worktree') {
      const wtRoot = isWorktreesRootSafeDirectory();
      if (!wtRoot.ok || !isManagedWorktreePath(resolved, repoLocalPath)) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      if (!areAllSegmentsNonSymlinkDirs(WORKTREES_DIR, resolved)) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      // Fail-closed: managed Git worktree MUST have a valid worktree-registry entry owned by THIS run
      const regEntry = getWorktreeRegistryEntry(resolved);
      if (!regEntry || regEntry.runId !== run.id) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      const realDir = fs.realpathSync(resolved);
      if (!isPathInsideRoot(realDir, fs.realpathSync(WORKTREES_DIR))) {
        return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
      }
      return { kind: 'ok', realDir };
    }

    // Direct or non-Git user-bound workspace directory (already verified non-symlink directory)
    return { kind: 'ok', realDir: fs.realpathSync(resolved) };
  } catch {
    return { kind: 'blocked', blockedPaths: collectBlockedPaths(resolved) };
  }
}

/**
 * Unified verified workspace & screenshot root resolver shared across screenshot scanning,
 * bug embedding, and Explorer directory opening.
 * Note: `verifiedContainerDir` (`ws-*`) is intentionally kept SEPARATE from `workspaceRoots`/`allRoots`
 * so a valid parent container can NEVER re-authorize a rejected child worktree or rogue subdirectory.
 */
export function resolveStrictRunScreenshotRoots(
  run: RunRecord,
  repoLocalPath?: string
): {
  worktreeRoot: string | null;
  workspaceRoots: string[];
  verifiedContainerDir: string | null;
  screenshotsRoot: string | null;
  blockedWorkspaceDirs: string[];
  sawBlocked: boolean;
  isMultiWs: boolean;
  allRoots: string[];
} {
  let worktreeRoot: string | null = null;
  const workspaceRoots: string[] = [];
  const seenWorkspaceNorms = new Set<string>();
  const blockedWorkspaceDirs: string[] = [];
  const seenBlockedNorms = new Set<string>();
  const screenshotsRoot = getVerifiedRunScreenshotsDir(run.id);
  let sawBlocked = !screenshotsRoot && hasUnsafeRunScreenshotsDir(run.id);

  const addValidWorkspace = (realDir: string) => {
    const norm = normalizePathForCompare(realDir);
    if (!seenWorkspaceNorms.has(norm)) {
      seenWorkspaceNorms.add(norm);
      workspaceRoots.push(realDir);
    }
    if (!worktreeRoot) {
      worktreeRoot = realDir;
    }
  };
  const addBlockedPaths = (paths: string[]) => {
    sawBlocked = true;
    for (const p of paths) {
      const norm = normalizePathForCompare(p);
      if (norm && !seenBlockedNorms.has(norm)) {
        seenBlockedNorms.add(norm);
        blockedWorkspaceDirs.push(p);
      }
    }
  };

  const workspaces = listRunWorkspaces(run.id);
  const isMultiWs = workspaces.length > 1 || Boolean(run.workspace_root_path);

  let verifiedContainerDir: string | null = null;
  if (run.workspace_root_path) {
    const cCheck = validateRunDirectoryOwnership(run, run.workspace_root_path, 'container', repoLocalPath);
    if (cCheck.kind === 'ok') {
      verifiedContainerDir = cCheck.realDir;
    } else if (cCheck.kind === 'blocked') {
      addBlockedPaths(cCheck.blockedPaths);
    }
  }

  if (workspaces.length > 0) {
    for (const ws of workspaces) {
      // P0-02: worktree-mode workspaces MUST NOT fall back to source_path after cleanup
      const dir =
        ws.workspace_mode === 'worktree'
          ? (ws.worktree_path || '').trim()
          : (ws.worktree_path || ws.source_path || '').trim();
      if (!dir) continue;
      const mode: 'worktree' | 'direct' | 'non_git' | 'scratch' =
        run.repo_id === '__testcase_scratch__'
          ? 'scratch'
          : ws.workspace_mode === 'worktree'
            ? 'worktree'
            : ws.is_git
              ? 'direct'
              : 'non_git';
      const check = validateRunDirectoryOwnership(run, dir, mode, ws.source_path || repoLocalPath);
      if (check.kind === 'ok') {
        addValidWorkspace(check.realDir);
      } else if (check.kind === 'blocked') {
        addBlockedPaths(check.blockedPaths);
      }
    }
  } else if (run.worktree_path) {
    const mode: 'worktree' | 'direct' | 'scratch' =
      run.repo_id === '__testcase_scratch__'
        ? 'scratch'
        : run.workspace_mode === 'worktree'
          ? 'worktree'
          : 'direct';
    const check = validateRunDirectoryOwnership(run, run.worktree_path, mode, repoLocalPath);
    if (check.kind === 'ok') {
      addValidWorkspace(check.realDir);
    } else if (check.kind === 'blocked') {
      addBlockedPaths(check.blockedPaths);
    }
  }

  // Exclude any workspace or container falling inside an explicitly blocked directory
  // (e.g. a child worktree sitting under a rejected/corrupt/foreign ws-* parent container).
  const isInsideBlocked = (dirPath: string): boolean =>
    blockedWorkspaceDirs.some(
      (b) => isLexicalPathInsideRoot(dirPath, b) || isPathInsideRoot(dirPath, b)
    );
  const filteredWorkspaceRoots: string[] = [];
  for (const wsDir of workspaceRoots) {
    if (isInsideBlocked(wsDir)) {
      addBlockedPaths([wsDir]);
      continue;
    }
    filteredWorkspaceRoots.push(wsDir);
  }
  if (verifiedContainerDir && isInsideBlocked(verifiedContainerDir)) {
    verifiedContainerDir = null;
  }
  worktreeRoot = filteredWorkspaceRoots[0] || null;

  const allRoots = [
    ...filteredWorkspaceRoots,
    ...(screenshotsRoot ? [screenshotsRoot] : []),
  ];
  return {
    worktreeRoot,
    workspaceRoots: filteredWorkspaceRoots,
    verifiedContainerDir,
    screenshotsRoot,
    blockedWorkspaceDirs,
    sawBlocked,
    isMultiWs,
    allRoots,
  };
}

/**
 * Strictly validate that a screenshot path belongs to THIS run's own execution workspace
 * or dedicated `run-assets/<runId>/screenshots` directory (never global uploads, system tmp,
 * original task input `images/`, `private/`, rejected child worktrees, non-files/empty files,
 * or symlinks/junctions escaping the run).
 */
function resolveStrictRunScreenshotPath(
  run: RunRecord,
  rawHref: string,
  repoLocalPath?: string
): { ok: true; filePath: string } | { ok: false; error: string } {
  const parsed = parseLocalFileHref(rawHref);
  if (!parsed || !parsed.filePath) {
    return { ok: false, error: '无效的本地截图路径' };
  }
  const cleanRaw = parsed.filePath;
  const {
    allRoots: allowedRoots,
    screenshotsRoot,
    workspaceRoots,
    blockedWorkspaceDirs,
  } = resolveStrictRunScreenshotRoots(run, repoLocalPath);
  if (allowedRoots.length === 0) {
    return { ok: false, error: '当前运行工作目录不存在、已被清理或未通过安全校验' };
  }

  const verifiedRunAssetsDir = getVerifiedRunAssetsDir(run.id);
  const resolvedRunAssetsRoot = path.resolve(RUN_ASSETS_DIR);
  const resolvedWorktreesRoot = path.resolve(WORKTREES_DIR);
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(cleanRaw);
  const isAbs = isWinAbs || path.isAbsolute(cleanRaw);

  const candidatePaths: string[] = [];
  if (isAbs) {
    candidatePaths.push(cleanRaw);
  } else {
    if (screenshotsRoot) {
      candidatePaths.push(path.resolve(screenshotsRoot, cleanRaw));
      if (verifiedRunAssetsDir) {
        const fromRunAssets = path.resolve(verifiedRunAssetsDir, cleanRaw);
        if (isLexicalPathInsideRoot(fromRunAssets, screenshotsRoot)) {
          candidatePaths.push(fromRunAssets);
        }
      }
    }
    for (const root of workspaceRoots) {
      candidatePaths.push(path.resolve(root, cleanRaw));
    }
  }

  // Excluded subdirectories inside run-assets/<runId> (original inputs / private auth)
  const excludedRoots: string[] = [];
  for (const sub of ['images', 'attachments', 'private']) {
    const dir = path.join(RUN_ASSETS_DIR, run.id, sub);
    if (fs.existsSync(dir)) {
      try {
        excludedRoots.push(fs.realpathSync(dir));
      } catch {
        // skip
      }
    }
  }

  const validateCandidate = (
    cand: string
  ): { ok: true; filePath: string } | { ok: false; error: string } | null => {
    if (!fs.existsSync(cand)) return null;
    let real: string;
    try {
      real = fs.realpathSync(cand);
    } catch {
      return null;
    }
    const resolvedCand = path.resolve(cand);
    if (
      blockedWorkspaceDirs.some(
        (b) =>
          isLexicalPathInsideRoot(resolvedCand, b) ||
          isPathInsideRoot(real, b) ||
          isPathInsideRoot(resolvedCand, b)
      )
    ) {
      return { ok: false, error: '截图所在工作区归属或安全校验未通过，已拒绝访问' };
    }
    const touchesRunAssets =
      isLexicalPathInsideRoot(resolvedCand, resolvedRunAssetsRoot) ||
      isPathInsideRoot(real, resolvedRunAssetsRoot);
    if (
      touchesRunAssets &&
      (!verifiedRunAssetsDir ||
        !areAllSegmentsNonSymlinkDirs(RUN_ASSETS_DIR, path.dirname(resolvedCand)) ||
        !isPathInsideRoot(real, verifiedRunAssetsDir))
    ) {
      return { ok: false, error: '受管会话截图目录校验未通过或路径越界，已拒绝外发' };
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(real);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size <= 0) {
      return { ok: false, error: '本地截图文件无效或为空' };
    }
    const ext = path.extname(real).toLowerCase();
    if (!IMAGE_FILE_EXTS.has(ext)) {
      return { ok: false, error: '仅允许内嵌 PNG / JPG / WebP / GIF / BMP 格式图片' };
    }
    if (excludedRoots.some((ex) => isPathInsideRoot(real, ex))) {
      return { ok: false, error: '原单附件或内部目录图片不允许直接外发' };
    }
    if (allowedRoots.some((root) => isPathInsideRoot(real, root))) {
      return { ok: true, filePath: real };
    }
    return { ok: false, error: '截图不在当前测试会话的工作目录范围内，已拒绝外发' };
  };

  for (const cand of candidatePaths) {
    const res = validateCandidate(cand);
    if (res) return res;
  }

  // Safe same-run re-anchoring fallback when the literal path does not exist on disk
  // (e.g. LLM dropped a parent folder segment before `.data/run-assets/<runId>/screenshots/...`
  // or portable directory was relocated).
  if (verifiedRunAssetsDir) {
    const resolvedLiteral = isAbs ? path.resolve(cleanRaw) : '';
    const isBlockedLexical = (targetPath: string) =>
      blockedWorkspaceDirs.some(
        (b) => isLexicalPathInsideRoot(targetPath, b) || isPathInsideRoot(targetPath, b)
      );
    const slashNormalizedRel = !isAbs && cleanRaw.includes('\\') ? cleanRaw.replace(/\\/g, '/') : '';
    const slashRelCandidates = slashNormalizedRel
      ? [
          ...(screenshotsRoot ? [path.resolve(screenshotsRoot, slashNormalizedRel)] : []),
          ...workspaceRoots.map((root) => path.resolve(root, slashNormalizedRel)),
        ]
      : [];
    const anyCandidateHitsBlocked =
      candidatePaths.some((cand) => isBlockedLexical(path.resolve(cand))) ||
      slashRelCandidates.some((cand) => isBlockedLexical(path.resolve(cand)));
    const literalInsideManagedOrBlocked =
      anyCandidateHitsBlocked ||
      (Boolean(resolvedLiteral) &&
        (isLexicalPathInsideRoot(resolvedLiteral, resolvedRunAssetsRoot) ||
          isLexicalPathInsideRoot(resolvedLiteral, resolvedWorktreesRoot) ||
          isBlockedLexical(resolvedLiteral)));
    if (!literalInsideManagedOrBlocked) {
      const reanchoredRel = extractSameRunAssetsRelativeSubpath(cleanRaw, run.id);
      if (reanchoredRel) {
        const reanchoredCandidates = [path.resolve(verifiedRunAssetsDir, reanchoredRel)];
        if (!reanchoredRel.includes('/') && screenshotsRoot) {
          reanchoredCandidates.push(path.resolve(screenshotsRoot, reanchoredRel));
        }
        for (const cand of reanchoredCandidates) {
          const res = validateCandidate(cand);
          if (res) return res;
        }
      }
    }
  }

  return { ok: false, error: '本地截图文件不存在或不在当前测试工作目录范围内' };
}

function extractCandidateImagePathsFromMarkdown(md: string): string[] {
  const out: string[] = [];
  if (!md) return out;
  // 1. Markdown links/images supporting balanced parens in filename: [text](path/foo(1).png)
  let i = 0;
  while (i < md.length) {
    const openBracket = md.indexOf('[', i);
    if (openBracket < 0) break;
    const closeBracket = md.indexOf(']', openBracket + 1);
    if (closeBracket < 0) break;
    if (md[closeBracket + 1] === '(') {
      let j = closeBracket + 2;
      let depth = 1;
      let raw = '';
      if (md[j] === '<') {
        const gt = md.indexOf('>', j + 1);
        const closeP = gt >= 0 ? md.indexOf(')', gt + 1) : -1;
        if (gt > j && closeP > gt) {
          raw = md.slice(j + 1, gt).trim();
          i = closeP + 1;
        } else {
          i = closeBracket + 2;
          continue;
        }
      } else {
        while (j < md.length && depth > 0 && md[j] !== '\n' && md[j] !== '\r') {
          if (md[j] === '(') depth++;
          else if (md[j] === ')') depth--;
          if (depth > 0) raw += md[j];
          j++;
        }
        i = j;
      }
      const dest = raw
        .trim()
        .replace(/\s+(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|\((?:\\.|[^()\r\n])*\))$/, '')
        .trim();
      if (dest && /\.(?:png|jpe?g|webp|gif|bmp)(?:$|[?#])/i.test(dest)) {
        out.push(dest);
      }
      continue;
    }
    i = closeBracket + 1;
  }
  // 2. Backticked local paths: `foo/bar.png` or `D:\...\shot.png`
  const codeRe = /`([^`\r\n]{3,320}\.(?:png|jpe?g|webp|gif|bmp))`/gi;
  let m: RegExpExecArray | null;
  while ((m = codeRe.exec(md)) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

function scanDirForImages(
  rootDir: string,
  maxDepth: number,
  collected: string[],
  seenNorm: Set<string>,
  maxFiles = 40
): void {
  if (!rootDir || !isNonSymlinkDirectory(rootDir) || collected.length >= maxFiles) return;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || collected.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (collected.length >= maxFiles) break;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(ent.name)) continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (IMAGE_FILE_EXTS.has(ext)) {
          const norm = normalizePathForCompare(full);
          if (!seenNorm.has(norm)) {
            seenNorm.add(norm);
            collected.push(full);
          }
        }
      }
    }
  };
  walk(rootDir, 0);
}

export function listRunScreenshots(
  run: RunRecord,
  events: RunEventRecord[],
  repoLocalPath?: string,
  opts?: { reportEventSeq?: number }
): RunScreenshotItem[] {
  const referencedCandidates: string[] = [];
  const secondaryCandidates: string[] = [];
  const targetSeq =
    typeof opts?.reportEventSeq === 'number' && Number.isFinite(opts.reportEventSeq)
      ? opts.reportEventSeq
      : undefined;

  // 1. Paths referenced in AI replies (if reportEventSeq is specified, ONLY that report's paths are 'referenced')
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.kind === 'message' && ev.content) {
      const paths = extractCandidateImagePathsFromMarkdown(ev.content);
      if (targetSeq === undefined || ev.seq === targetSeq) {
        referencedCandidates.push(...paths);
      } else {
        secondaryCandidates.push(...paths);
      }
    }
  }

  // 2. Files inside verified non-symlink screenshots dir + all validated run workspace directories (deduped before cap)
  const scanSeen = new Set<string>();
  const { workspaceRoots, screenshotsRoot } = resolveStrictRunScreenshotRoots(run, repoLocalPath);
  if (screenshotsRoot) {
    scanDirForImages(screenshotsRoot, 2, secondaryCandidates, scanSeen, 40);
  }
  const isScratch = run.repo_id === '__testcase_scratch__';
  for (const wsRoot of workspaceRoots) {
    // Scan dedicated screenshot subdirectories first (only if real non-symlink dirs inside wsRoot)
    for (const sub of ['screenshots', 'test-results', 'playwright-report', 'tmp']) {
      const subDir = path.join(wsRoot, sub);
      if (isNonSymlinkDirectory(subDir)) {
        try {
          if (isPathInsideRoot(fs.realpathSync(subDir), wsRoot)) {
            scanDirForImages(subDir, 2, secondaryCandidates, scanSeen, 40);
          }
        } catch {
          // skip
        }
      }
    }
    scanDirForImages(wsRoot, isScratch ? 2 : 1, secondaryCandidates, scanSeen, 40);
  }

  const seen = new Set<string>();
  const referencedItems: RunScreenshotItem[] = [];
  const workspaceItems: RunScreenshotItem[] = [];

  const collect = (rawList: string[], source: 'referenced' | 'workspace', target: RunScreenshotItem[]) => {
    for (const raw of rawList) {
      const resolved = resolveStrictRunScreenshotPath(run, raw, repoLocalPath);
      if (!resolved.ok) continue;
      const norm = normalizePathForCompare(resolved.filePath);
      if (seen.has(norm)) continue;
      seen.add(norm);
      try {
        const st = fs.statSync(resolved.filePath);
        if (!st.isFile() || st.size <= 0) continue;
        const mtime = Math.round(st.mtimeMs || Date.now());
        target.push({
          name: path.basename(resolved.filePath),
          path: resolved.filePath,
          size: st.size,
          mtime,
          previewUrl: `/api/runs/${encodeURIComponent(run.id)}/local-image?path=${encodeURIComponent(resolved.filePath)}&v=${mtime}-${st.size}`,
          canEmbedBase64: st.size <= MAX_SINGLE_BUG_IMAGE_BYTES,
          source,
        });
      } catch {
        // skip vanished file
      }
    }
  };

  collect(referencedCandidates, 'referenced', referencedItems);
  collect(secondaryCandidates, 'workspace', workspaceItems);

  referencedItems.sort((a, b) => b.mtime - a.mtime);
  workspaceItems.sort((a, b) => b.mtime - a.mtime);
  return [...referencedItems, ...workspaceItems].slice(0, 24);
}

export function readEmbeddableRunScreenshots(
  run: RunRecord,
  rawPaths: string[],
  repoLocalPath?: string
): {
  images: Array<{ name: string; dataUri: string }>;
  skipped: Array<{ name: string; reason: string }>;
} {
  const images: Array<{ name: string; dataUri: string }> = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const raw of rawPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = resolveStrictRunScreenshotPath(run, raw.trim(), repoLocalPath);
    const fallbackName = path.basename(raw.trim()) || 'screenshot';
    if (!resolved.ok) {
      skipped.push({ name: fallbackName, reason: resolved.error || '文件不在当前测试目录范围内' });
      continue;
    }
    const norm = normalizePathForCompare(resolved.filePath);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const name = path.basename(resolved.filePath);
    if (images.length >= MAX_EMBED_BUG_IMAGES) {
      skipped.push({ name, reason: `单次最多内嵌 ${MAX_EMBED_BUG_IMAGES} 张截图，请打开目录手动补充上传` });
      continue;
    }
    try {
      const st = fs.statSync(resolved.filePath);
      if (!st.isFile() || st.size <= 0) {
        skipped.push({ name, reason: '图片文件为空' });
        continue;
      }
      if (st.size > MAX_SINGLE_BUG_IMAGE_BYTES) {
        skipped.push({
          name,
          reason: `超过单图 900KB 内嵌限制（实际 ${Math.round(st.size / 1024)}KB），请打开截图目录拖入云效`,
        });
        continue;
      }
      if (totalBytes + st.size > MAX_TOTAL_BUG_IMAGE_BYTES) {
        skipped.push({ name, reason: '内嵌图片总大小超过 3MB 上限，请手动补充上传' });
        continue;
      }
      const buf = fs.readFileSync(resolved.filePath);
      const mime = detectImageMimeFromMagicBytes(buf);
      if (!mime) {
        skipped.push({ name, reason: '文件内容不是有效的 PNG/JPG/GIF/WebP/BMP 图片' });
        continue;
      }
      totalBytes += buf.length;
      images.push({
        name,
        dataUri: `data:${mime};base64,${buf.toString('base64')}`,
      });
    } catch {
      skipped.push({ name, reason: '无法读取本地截图文件' });
    }
  }

  return { images, skipped };
}

function validateSubdirInsideVerifiedRoot(dirPath: string, rootRealDir: string): string | null {
  if (!dirPath || !rootRealDir) return null;
  try {
    const resolvedDir = path.resolve(dirPath);
    if (!areAllSegmentsNonSymlinkDirs(rootRealDir, resolvedDir)) return null;
    const realDir = fs.realpathSync(resolvedDir);
    if (!isPathInsideRoot(realDir, rootRealDir)) return null;
    return realDir;
  } catch {
    return null;
  }
}

export type ResolvedRunScreenshotsOpenTarget =
  | {
      ok: true;
      directory: string;
      source: 'selected' | 'screenshots' | 'managed_dir' | 'workspace';
    }
  | {
      ok: false;
      status: 400 | 403 | 404;
      error: string;
    };

/**
 * Pure, strictly symlink-safe & ownership-verified resolver for which local directory to
 * display/open for a run's screenshots. Shared by both `GET /api/runs/:id/screenshots` (`openDir`)
 * and `POST /api/runs/:id/open-screenshots` so tooltip and Explorer target always match.
 */
export function resolveRunScreenshotsOpenTarget(opts: {
  run: RunRecord;
  screenshots: RunScreenshotItem[];
  repoLocalPath?: string;
  selectedScreenshotPath?: unknown;
}): ResolvedRunScreenshotsOpenTarget {
  const { run, screenshots, repoLocalPath, selectedScreenshotPath } = opts;
  const {
    worktreeRoot: primaryWorkspaceDir,
    verifiedContainerDir,
    screenshotsRoot: verifiedShotsDir,
    blockedWorkspaceDirs,
    sawBlocked,
    isMultiWs,
    allRoots,
  } = resolveStrictRunScreenshotRoots(run, repoLocalPath);

  const findValidatedContainingRoot = (filePath: string): { root: string; dir: string } | null => {
    const resolvedFile = path.resolve(filePath);
    if (
      blockedWorkspaceDirs.some(
        (b) =>
          isLexicalPathInsideRoot(resolvedFile, b) ||
          isPathInsideRoot(resolvedFile, b) ||
          isPathInsideRoot(filePath, b)
      )
    ) {
      return null;
    }
    for (const root of allRoots) {
      if (!isPathInsideRoot(filePath, root)) continue;
      const validDir = validateSubdirInsideVerifiedRoot(path.dirname(filePath), root);
      if (validDir) return { root, dir: validDir };
    }
    return null;
  };

  // 1. Optional client-selected screenshot: distinguish omitted (undefined) from invalid input,
  //    and strictly re-validate against THIS run's verified screenshots (non-empty file, owned root, not blocked).
  if (selectedScreenshotPath !== undefined) {
    if (typeof selectedScreenshotPath !== 'string' || !selectedScreenshotPath.trim()) {
      return {
        ok: false,
        status: 400,
        error: '无效的 screenshotPath 参数',
      };
    }
    const strict = resolveStrictRunScreenshotPath(run, selectedScreenshotPath.trim(), repoLocalPath);
    if (!strict.ok) {
      return {
        ok: false,
        status: 403,
        error: strict.error || '所选截图不属于当前会话或无效，已拒绝打开目录',
      };
    }
    const contained = findValidatedContainingRoot(strict.filePath);
    if (!contained) {
      return {
        ok: false,
        status: 403,
        error: '安全拦截：所选截图所在目录未通过归属或符号链接校验',
      };
    }
    return {
      ok: true,
      directory: contained.dir,
      source: 'selected',
    };
  }

  // 2. Prefer actual valid screenshots returned by listRunScreenshots() (not arbitrary CSV/ZIP files)
  const validShots: Array<{ root: string; dir: string }> = [];
  for (const shot of screenshots) {
    if (!shot?.path) continue;
    const contained = findValidatedContainingRoot(shot.path);
    if (contained) {
      validShots.push(contained);
    }
  }

  if (validShots.length > 0) {
    const primaryHit = validShots[0];
    if (
      verifiedShotsDir &&
      normalizePathForCompare(primaryHit.root) === normalizePathForCompare(verifiedShotsDir)
    ) {
      return { ok: true, directory: verifiedShotsDir, source: 'screenshots' };
    }
    const sameRootHits = validShots.filter(
      (h) => normalizePathForCompare(h.root) === normalizePathForCompare(primaryHit.root)
    );
    const uniqueDirs = new Set(sameRootHits.map((h) => normalizePathForCompare(h.dir)));
    const targetDir = uniqueDirs.size === 1 ? primaryHit.dir : primaryHit.root;
    return { ok: true, directory: targetDir, source: 'screenshots' };
  }

  // 3. No valid screenshots found yet: prefer verified managed screenshotsDir, then validated workspace fallback
  if (verifiedShotsDir) {
    return { ok: true, directory: verifiedShotsDir, source: 'managed_dir' };
  }
  const preferredWorkspaceFallback = isMultiWs
    ? verifiedContainerDir || primaryWorkspaceDir
    : primaryWorkspaceDir || verifiedContainerDir;
  if (preferredWorkspaceFallback) {
    return { ok: true, directory: preferredWorkspaceFallback, source: 'workspace' };
  }

  if (sawBlocked) {
    return {
      ok: false,
      status: 403,
      error: '安全拦截：目标截图或工作目录未通过真实目录与归属校验（禁止打开符号链接或越界目录）',
    };
  }
  return {
    ok: false,
    status: 404,
    error: '当前会话暂无可打开的截图目录（目录可能已被清理）',
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInlineMarkdownSafe(raw: string): string {
  let out = escapeHtml(raw);
  // Inline code
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Bold
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Safe http/https links
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer">$1</a>'
  );
  // Neutralize dangerous non-http markdown link schemes
  out = out.replace(/!?\[([^\]]+)\]\((?:javascript|vbscript|data):[^)\s]*\)/gi, '$1');
  // Convert local screenshot/file markdown links like [登录页](01-login-page.png) to clean text label
  out = out.replace(/!?\[([^\]]+)\]\((?!https?:\/\/)[^)\r\n]+\.(?:png|jpe?g|webp|gif|bmp)\)/gi, '$1');
  return out;
}

function splitGfmTableRow(line: string): string[] | null {
  if (!line.includes('|')) return null;
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += s[i];
    }
  }
  cells.push(cur.trim());
  return cells.length >= 2 ? cells : null;
}

function isGfmTableSeparator(line: string, expectedCols: number): boolean {
  const cells = splitGfmTableRow(line);
  if (!cells || cells.length !== expectedCols) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c));
}

export function markdownToSimpleYunxiaoHtml(md: string): string {
  const lines = (md || '').replace(/\r\n/g, '\n').split('\n');
  const htmlParts: string[] = [];
  let inCode = false;
  let codeBuf: string[] = [];
  let listTag: 'ul' | 'ol' | null = null;
  let paraBuf: string[] = [];

  const flushPara = () => {
    if (paraBuf.length === 0) return;
    htmlParts.push(`<p>${paraBuf.map(formatInlineMarkdownSafe).join('<br/>')}</p>`);
    paraBuf = [];
  };
  const closeList = () => {
    if (!listTag) return;
    htmlParts.push(`</${listTag}>`);
    listTag = null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.trim().startsWith('```')) {
      flushPara();
      closeList();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        htmlParts.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
        inCode = false;
        codeBuf = [];
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      closeList();
      continue;
    }

    // GFM Table: header row + separator row + 0..N body rows
    if (idx + 1 < lines.length && trimmed.includes('|')) {
      const headerCells = splitGfmTableRow(trimmed);
      if (headerCells && isGfmTableSeparator(lines[idx + 1], headerCells.length)) {
        flushPara();
        closeList();
        const thStyle =
          'border:1px solid #d4d4d8;padding:6px 10px;background:#f4f4f5;text-align:left;font-weight:600;';
        const tdStyle = 'border:1px solid #d4d4d8;padding:6px 10px;vertical-align:top;';
        const rowsHtml: string[] = [];
        let rowIdx = idx + 2;
        while (rowIdx < lines.length && lines[rowIdx].trim()) {
          const rowCells = splitGfmTableRow(lines[rowIdx]);
          if (!rowCells) break;
          const padded = headerCells.map((_, c) => rowCells[c] ?? '');
          rowsHtml.push(
            `<tr>${padded.map((cell) => `<td style="${tdStyle}">${formatInlineMarkdownSafe(cell)}</td>`).join('')}</tr>`
          );
          rowIdx += 1;
        }
        const thead = `<thead><tr>${headerCells.map((cell) => `<th style="${thStyle}">${formatInlineMarkdownSafe(cell)}</th>`).join('')}</tr></thead>`;
        const tbody = rowsHtml.length > 0 ? `<tbody>${rowsHtml.join('')}</tbody>` : '';
        htmlParts.push(
          `<table style="border-collapse:collapse;width:100%;margin:8px 0;">${thead}${tbody}</table>`
        );
        idx = rowIdx - 1;
        continue;
      }
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushPara();
      closeList();
      const level = Math.min(4, Math.max(2, headingMatch[1].length));
      htmlParts.push(`<h${level}>${formatInlineMarkdownSafe(headingMatch[2])}</h${level}>`);
      continue;
    }
    const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      if (listTag !== 'ul') {
        closeList();
        listTag = 'ul';
        htmlParts.push('<ul>');
      }
      htmlParts.push(`<li>${formatInlineMarkdownSafe(ulMatch[1])}</li>`);
      continue;
    }
    const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
    if (olMatch) {
      flushPara();
      if (listTag !== 'ol') {
        closeList();
        listTag = 'ol';
        htmlParts.push('<ol>');
      }
      htmlParts.push(`<li>${formatInlineMarkdownSafe(olMatch[1])}</li>`);
      continue;
    }
    closeList();
    paraBuf.push(trimmed);
  }
  if (inCode) {
    htmlParts.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
  }
  flushPara();
  closeList();
  return htmlParts.join('\n');
}
