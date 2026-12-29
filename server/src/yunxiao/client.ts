import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readLocalYunxiaoToken } from '../config.js';
import { ensureVerifiedRunAssetsSubdir, writeVerifiedRunAssetFile } from '../run-assets.js';
import { markdownToSimpleYunxiaoHtml } from '../testing/service.js';
import {
  getSettings,
  getYunxiaoProfileById,
  getLocalTaskById,
  LOCAL_TASK_STATUSES,
  localTaskStatusById,
  listLocalTaskSummaries,
  updateLocalTask,
  type LocalTaskRecord,
  type LocalTaskSummaryRecord,
  listYunxiaoProfiles,
  saveSettings,
  upsertYunxiaoProfile,
  type YunxiaoProfileRecord,
} from '../db/index.js';
import { MOCK_PROJECTS, MOCK_SPRINTS, MOCK_USER, MOCK_WORKITEMS, toSummary } from './mock.js';
import { parseYunxiaoRichText } from './richtext.js';
import type {
  YunxiaoActivity,
  YunxiaoAttachment,
  YunxiaoComment,
  YunxiaoCreatedBugResult,
  YunxiaoOrg,
  YunxiaoProject,
  YunxiaoProjectMember,
  YunxiaoSprint,
  YunxiaoUser,
  YunxiaoWorkitemBrief,
  YunxiaoWorkitemField,
  YunxiaoWorkitemFieldOption,
  YunxiaoWorkitemRelationType,
  YunxiaoWorkitemTypeOption,
  YunxiaoWorkflowStatus,
  YunxiaoWorkitemDetail,
  YunxiaoWorkitemSummary,
} from './types.js';

interface CachedIdentity {
  tokenHash: string;
  user: YunxiaoUser;
  orgs: YunxiaoOrg[];
  orgId: string;
  fetchedAt: number;
}

let identityCache: CachedIdentity | null = null;
let cacheEpoch = 0;
const workflowCache = new Map<string, { fetchedAt: number; statuses: YunxiaoWorkflowStatus[] }>();
const fileMetaCache = new Map<
  string,
  { fetchedAt: number; name: string; suffix: string; size?: number; url: string }
>();

function simpleHash(str: string): string {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return String(h);
}

const DEFAULT_YUNXIAO_ORIGIN = 'https://openapi-rdc.aliyuncs.com';

export function isDefaultYunxiaoOrigin(domain: string): boolean {
  try {
    return new URL(domain).origin.toLowerCase() === DEFAULT_YUNXIAO_ORIGIN;
  } catch {
    return false;
  }
}

export function ensureDefaultYunxiaoProfile(): YunxiaoProfileRecord[] {
  const existing = listYunxiaoProfiles();
  if (existing.length > 0) return existing;

  const settings = getSettings();
  if (settings.yunxiao_default_local_deleted === 'true') {
    return [];
  }
  const local = readLocalYunxiaoToken();
  const legacyToken = settings.yunxiao_token.trim();
  if (!legacyToken && !local?.token) {
    return [];
  }

  const now = Date.now();
  const seeded = upsertYunxiaoProfile({
    id: 'default-local',
    name: legacyToken ? '默认云效主体' : '默认云效（本地令牌）',
    domain: (settings.yunxiao_domain || 'https://openapi-rdc.aliyuncs.com').trim(),
    token: legacyToken,
    org_id: settings.yunxiao_org_id.trim(),
    project_id: settings.yunxiao_project_id.trim(),
    sprint_id: settings.yunxiao_sprint_id.trim(),
    created_at: now,
    updated_at: now,
  });
  saveSettings({ active_yunxiao_profile_id: seeded.id });
  return [seeded];
}

export function resolveYunxiaoAuth(): {
  token: string;
  source: string;
  domain: string;
  orgId: string;
  projectId: string;
  sprintId: string;
  profileId: string;
  profileName: string;
  useMock: boolean;
} {
  const profiles = ensureDefaultYunxiaoProfile();
  const settings = getSettings();
  const useMock = settings.yunxiao_use_mock === 'true';
  const local = readLocalYunxiaoToken();

  const activeProfile =
    (settings.active_yunxiao_profile_id
      ? getYunxiaoProfileById(settings.active_yunxiao_profile_id)
      : undefined) || profiles[0];

  if (activeProfile) {
    const domain = (activeProfile.domain || DEFAULT_YUNXIAO_ORIGIN).replace(/\/+$/, '');
    const explicitToken = activeProfile.token.trim();
    const fallbackLocal =
      !explicitToken &&
      activeProfile.id === 'default-local' &&
      settings.yunxiao_default_local_deleted !== 'true' &&
      isDefaultYunxiaoOrigin(domain)
        ? local
        : null;
    const token = explicitToken || fallbackLocal?.token || '';
    const source = explicitToken
      ? `主体: ${activeProfile.name}`
      : fallbackLocal?.source || 'none';
    return {
      token,
      source,
      domain,
      orgId: activeProfile.org_id.trim(),
      projectId: activeProfile.project_id.trim(),
      sprintId: activeProfile.sprint_id.trim(),
      profileId: activeProfile.id,
      profileName: activeProfile.name,
      useMock: useMock || !token,
    };
  }

  const domain = (settings.yunxiao_domain || 'https://openapi-rdc.aliyuncs.com').replace(/\/+$/, '');
  if (settings.yunxiao_default_local_deleted === 'true') {
    return {
      token: '',
      source: 'none',
      domain,
      orgId: '',
      projectId: '',
      sprintId: '',
      profileId: '',
      profileName: '',
      useMock: true,
    };
  }
  if (settings.yunxiao_token.trim()) {
    return {
      token: settings.yunxiao_token.trim(),
      source: 'settings',
      domain,
      orgId: settings.yunxiao_org_id.trim(),
      projectId: settings.yunxiao_project_id.trim(),
      sprintId: settings.yunxiao_sprint_id.trim(),
      profileId: '',
      profileName: '',
      useMock,
    };
  }
  if (local?.token && isDefaultYunxiaoOrigin(domain)) {
    return {
      token: local.token,
      source: local.source,
      domain,
      orgId: settings.yunxiao_org_id.trim(),
      projectId: settings.yunxiao_project_id.trim(),
      sprintId: settings.yunxiao_sprint_id.trim(),
      profileId: '',
      profileName: '',
      useMock,
    };
  }
  return {
    token: '',
    source: 'none',
    domain,
    orgId: '',
    projectId: '',
    sprintId: '',
    profileId: '',
    profileName: '',
    useMock: true,
  };
}

async function fetchSameOriginAuthed(
  baseDomain: string,
  apiPath: string,
  init: RequestInit
): Promise<Response> {
  const initialUrl = `${baseDomain}${apiPath}`;
  const expectedOrigin = new URL(initialUrl).origin.toLowerCase();
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= 2; hop++) {
    const res = await fetch(currentUrl, {
      ...init,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) {
        throw new Error(`云效接口返回异常重定向 (${res.status})，缺少 Location 头`);
      }
      const nextUrl = new URL(loc, currentUrl);
      if (nextUrl.origin.toLowerCase() !== expectedOrigin) {
        throw new Error(
          `安全拦截：云效接口尝试跨源重定向到 ${nextUrl.origin}，已拒绝转发访问令牌`
        );
      }
      currentUrl = nextUrl.toString();
      continue;
    }
    return res;
  }
  throw new Error('云效接口重定向次数过多，已中止请求');
}

export async function testYunxiaoConnection(params: {
  domain?: string;
  token: string;
  orgId?: string;
}): Promise<{ user: YunxiaoUser; orgs: YunxiaoOrg[]; orgId: string }> {
  const cleanToken = params.token.trim();
  if (!cleanToken) {
    throw new Error('请先输入个人访问令牌（Token）后再测试连接');
  }
  const cleanDomain = (params.domain || 'https://openapi-rdc.aliyuncs.com')
    .trim()
    .replace(/\/+$/, '');
  const fetchDirect = async <T>(apiPath: string): Promise<T> => {
    const res = await fetchSameOriginAuthed(cleanDomain, apiPath, {
      method: 'GET',
      headers: {
        'x-yunxiao-token': cleanToken,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // keep raw
    }
    if (!res.ok) {
      const errObj = parsed as { errorMessage?: string; message?: string } | null;
      const msg =
        errObj?.errorMessage ||
        errObj?.message ||
        (typeof parsed === 'string' ? parsed.slice(0, 200) : `HTTP ${res.status}`);
      throw new Error(`云效验证失败 (${res.status}): ${msg}`);
    }
    return parsed as T;
  };

  const [user, orgsRaw] = await Promise.all([
    fetchDirect<YunxiaoUser>('/oapi/v1/platform/user'),
    fetchDirect<YunxiaoOrg[]>('/oapi/v1/platform/organizations'),
  ]);
  const orgs = Array.isArray(orgsRaw) ? orgsRaw : [];
  const orgId = (params.orgId || '').trim() || user.lastOrganization || orgs[0]?.id || '';
  if (!orgId) {
    throw new Error('令牌有效，但未查到关联组织 ID，请手动填写组织 ID');
  }
  return { user, orgs, orgId };
}

export function clearYunxiaoCache(): void {
  cacheEpoch++;
  identityCache = null;
  workflowCache.clear();
  fileMetaCache.clear();
}

export function parseYunxiaoUrl(url: string): {
  projectId?: string;
  sprintId?: string;
  workitemId?: string;
  testRepoId?: string;
  testDirectoryId?: string;
  testcaseId?: string;
} {
  const result: {
    projectId?: string;
    sprintId?: string;
    workitemId?: string;
    testRepoId?: string;
    testDirectoryId?: string;
    testcaseId?: string;
  } = {};
  const projMatch = url.match(/\/projex\/project\/([a-zA-Z0-9]+)/);
  if (projMatch) result.projectId = projMatch[1];
  const sprintMatch = url.match(/\/sprint\/([a-zA-Z0-9]+)/);
  if (sprintMatch) result.sprintId = sprintMatch[1];
  const wiMatch = url.match(/\/workitem\/([a-zA-Z0-9]+)/);
  if (wiMatch) result.workitemId = wiMatch[1];

  const testRepoMatch = url.match(/\/testhub\/repo\/([a-zA-Z0-9]+)/);
  if (testRepoMatch) {
    result.testRepoId = testRepoMatch[1];
    const dirMatch = url.match(/[?&#]selectedTreeIdentifier=([a-zA-Z0-9]+)/);
    if (dirMatch) result.testDirectoryId = dirMatch[1];
    const tcMatch = url.match(/[?&#]openWorkitemIdentifier=([a-zA-Z0-9]+)/);
    if (tcMatch) {
      result.testcaseId = tcMatch[1];
      result.workitemId = `tc:${testRepoMatch[1]}:${tcMatch[1]}`;
    }
  }
  return result;
}

export async function yunxiaoFetch<T>(
  method: string,
  apiPath: string,
  body?: unknown,
  authOverride?: { token: string; domain: string },
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<{ data: T; headers: Headers }> {
  const { token, domain } = authOverride || resolveYunxiaoAuth();
  if (!token) {
    throw new Error('未配置云效个人访问令牌，请在「设置 → 云效连接」中填写，或配置环境变量 YUNXIAO_TOKEN');
  }
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 30_000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const effectiveSignal = opts?.signal
    ? AbortSignal.any([opts.signal, timeoutSignal])
    : timeoutSignal;

  const res = await fetchSameOriginAuthed(domain, apiPath, {
    method,
    headers: {
      'x-yunxiao-token': token,
      'Content-Type': 'application/json',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: effectiveSignal,
  });

  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }

  if (!res.ok) {
    const errObj = parsed as { errorMessage?: string; message?: string; errorCode?: string } | null;
    const msg =
      errObj?.errorMessage ||
      errObj?.message ||
      (typeof parsed === 'string' ? parsed.slice(0, 240) : `HTTP ${res.status}`);
    const err = new Error(`云效接口错误 (${res.status}): ${msg}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  return { data: parsed as T, headers: res.headers };
}

export async function getIdentity(
  forceRefresh = false,
  opts?: { signal?: AbortSignal }
): Promise<{
  mode: 'live' | 'mock';
  tokenSource: string;
  profileId: string;
  profileName: string;
  user: YunxiaoUser;
  orgs: YunxiaoOrg[];
  orgId: string;
}> {
  const auth = resolveYunxiaoAuth();
  if (auth.useMock || !auth.token) {
    return {
      mode: 'mock',
      tokenSource: auth.source,
      profileId: auth.profileId,
      profileName: auth.profileName,
      user: MOCK_USER,
      orgs: [{ id: 'mock-org-1', name: '演示组织' }],
      orgId: 'mock-org-1',
    };
  }

  const hash = simpleHash(`${auth.domain}|${auth.token}|${auth.orgId}`);
  const epochAtStart = cacheEpoch;
  if (!forceRefresh && identityCache && identityCache.tokenHash === hash && Date.now() - identityCache.fetchedAt < 5 * 60_000) {
    return {
      mode: 'live',
      tokenSource: auth.source,
      profileId: auth.profileId,
      profileName: auth.profileName,
      user: identityCache.user,
      orgs: identityCache.orgs,
      orgId: identityCache.orgId,
    };
  }

  const authSnap = { token: auth.token, domain: auth.domain };
  const fetchOpts = opts?.signal ? { signal: opts.signal } : undefined;
  const [userRes, orgsRes] = await Promise.all([
    yunxiaoFetch<YunxiaoUser>('GET', '/oapi/v1/platform/user', undefined, authSnap, fetchOpts),
    yunxiaoFetch<YunxiaoOrg[]>(
      'GET',
      '/oapi/v1/platform/organizations',
      undefined,
      authSnap,
      fetchOpts
    ),
  ]);

  const user = userRes.data;
  const orgs = Array.isArray(orgsRes.data) ? orgsRes.data : [];
  const orgId = auth.orgId || user.lastOrganization || orgs[0]?.id || '';

  if (!orgId) {
    throw new Error('无法识别云效组织 ID，请在设置中手动填写');
  }

  if (cacheEpoch === epochAtStart) {
    identityCache = {
      tokenHash: hash,
      user,
      orgs,
      orgId,
      fetchedAt: Date.now(),
    };
  }

  return {
    mode: 'live',
    tokenSource: auth.source,
    profileId: auth.profileId,
    profileName: auth.profileName,
    user,
    orgs,
    orgId,
  };
}

export async function listProjects(): Promise<YunxiaoProject[]> {
  const id = await getIdentity();
  if (id.mode === 'mock') return MOCK_PROJECTS;

  const orgSeg = encodeURIComponent(id.orgId);
  const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
    'POST',
    `/oapi/v1/projex/organizations/${orgSeg}/projects:search`,
    { page: 1, perPage: 100 }
  );

  const list: YunxiaoProject[] = (Array.isArray(data) ? data : []).map((p) => ({
    id: String(p.id || ''),
    name: String(p.name || ''),
    customCode: typeof p.customCode === 'string' ? p.customCode : undefined,
    description: typeof p.description === 'string' ? p.description : undefined,
    statusName: (p.status as { name?: string } | null)?.name,
  }));

  // Ensure configured projectId is present even if outside top 100
  const configuredProj = resolveYunxiaoAuth().projectId;
  if (configuredProj && !list.some((p) => p.id === configuredProj)) {
    try {
      const { data: single } = await yunxiaoFetch<Record<string, unknown>>(
        'GET',
        `/oapi/v1/projex/organizations/${orgSeg}/projects/${encodeURIComponent(configuredProj)}`
      );
      if (single?.id) {
        list.unshift({
          id: String(single.id),
          name: String(single.name || configuredProj),
          customCode: typeof single.customCode === 'string' ? single.customCode : undefined,
          statusName: (single.status as { name?: string } | null)?.name,
        });
      }
    } catch {
      // ignore if project not accessible
    }
  }

  return list;
}

export async function listSprints(projectId: string): Promise<YunxiaoSprint[]> {
  const id = await getIdentity();
  if (id.mode === 'mock') return MOCK_SPRINTS;
  if (!projectId) return [];

  const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
    'GET',
    `/oapi/v1/projex/organizations/${encodeURIComponent(id.orgId)}/projects/${encodeURIComponent(projectId)}/sprints?perPage=100`
  );

  return (Array.isArray(data) ? data : []).map((s) => ({
    id: String(s.id || ''),
    name: String(s.name || ''),
    status: typeof s.status === 'string' ? s.status : undefined,
    startDate: typeof s.startDate === 'number' ? s.startDate : null,
    endDate: typeof s.endDate === 'number' ? s.endDate : null,
  }));
}

function extractCustomField(
  fields: Array<Record<string, unknown>> | null | undefined,
  fieldId: string
): string {
  if (!Array.isArray(fields)) return '';
  const found = fields.find((f) => f.fieldId === fieldId);
  if (!found || !Array.isArray(found.values)) return '';
  return (found.values as Array<{ displayValue?: string }>)
    .map((v) => v.displayValue || '')
    .filter(Boolean)
    .join(', ');
}

function extractVerifiers(
  raw: Record<string, unknown>,
  fields: Array<Record<string, unknown>> | null | undefined
): { verifierIds: string[]; verifierNames: string[]; verifierName: string } {
  const idSet = new Set<string>();
  const nameSet = new Set<string>();
  const addUser = (id?: unknown, name?: unknown) => {
    const cleanId =
      typeof id === 'string' || typeof id === 'number' ? String(id).trim() : '';
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanId) idSet.add(cleanId);
    if (cleanName) nameSet.add(cleanName);
  };

  // 1. Standard Yunxiao `verifier` field (common on Bug workitems)
  const rawVerifier = raw.verifier;
  if (Array.isArray(rawVerifier)) {
    for (const v of rawVerifier) {
      if (v && typeof v === 'object') {
        const obj = v as {
          id?: unknown;
          identifier?: unknown;
          userId?: unknown;
          name?: unknown;
          displayValue?: unknown;
        };
        addUser(obj.id ?? obj.identifier ?? obj.userId, obj.name || obj.displayValue);
      }
    }
  } else if (rawVerifier && typeof rawVerifier === 'object') {
    const obj = rawVerifier as {
      id?: unknown;
      identifier?: unknown;
      userId?: unknown;
      name?: unknown;
      displayValue?: unknown;
    };
    addUser(obj.id ?? obj.identifier ?? obj.userId, obj.name || obj.displayValue);
  }

  // 2. Custom fields (e.g., "任务验证者", "验证人", "测试负责人", "QA", "Tester")
  if (Array.isArray(fields)) {
    for (const f of fields) {
      const fname = String(f.fieldName || '');
      const fid = String(f.fieldId || '');
      const fmt = String(f.fieldFormat || '').toLowerCase();
      const isVerifierField =
        /(验证人|验证者|测试人|测试负责|测试人员|qa|verifier|tester)/i.test(`${fname} ${fid}`);
      if (!isVerifierField) continue;
      if (fmt && fmt !== 'user' && fmt !== 'multiuser' && fmt !== 'member' && fmt !== 'list') {
        continue;
      }
      if (!Array.isArray(f.values)) continue;
      for (const v of f.values as Array<Record<string, unknown>>) {
        if (!v || typeof v !== 'object') continue;
        addUser(v.identifier ?? v.id ?? v.userId, v.displayValue || v.name || v.value);
      }
    }
  }

  const verifierIds = Array.from(idSet);
  const verifierNames = Array.from(nameSet);
  return {
    verifierIds,
    verifierNames,
    verifierName: verifierNames.join('、'),
  };
}

export function normalizeWorkitemSummary(
  raw: Record<string, unknown>,
  currentUserId: string
): YunxiaoWorkitemSummary {
  const assignedTo = raw.assignedTo as { id?: string; name?: string } | null | undefined;
  const creator = raw.creator as { id?: string; name?: string } | null | undefined;
  const status = raw.status as { id?: string; name?: string; displayName?: string } | null | undefined;
  const workitemType = raw.workitemType as { id?: string; name?: string } | null | undefined;
  const sprint = raw.sprint as { id?: string; name?: string } | null | undefined;
  const space = raw.space as { id?: string; name?: string } | null | undefined;
  const participants = Array.isArray(raw.participants)
    ? (raw.participants as Array<{ id?: string; name?: string }>)
    : [];
  const customFieldValues = raw.customFieldValues as Array<Record<string, unknown>> | null | undefined;

  const participantIds = participants.map((p) => String(p.id || '')).filter(Boolean);
  const participantNames = Array.from(
    new Set(participants.map((p) => String(p.name || '').trim()).filter(Boolean))
  );
  const { verifierIds, verifierNames, verifierName } = extractVerifiers(raw, customFieldValues);
  const assignedToId = assignedTo?.id ? String(assignedTo.id) : undefined;
  const isMine =
    Boolean(currentUserId) &&
    (assignedToId === currentUserId ||
      participantIds.includes(currentUserId) ||
      verifierIds.includes(currentUserId));

  const categoryId = String(raw.categoryId || '');
  const typeName = String(workitemType?.name || categoryId || '工作项');
  let category = categoryId || 'Task';
  if (!categoryId) {
    if (typeName.includes('缺陷') || typeName.toLowerCase().includes('bug')) category = 'Bug';
    else if (typeName.includes('需求') || typeName.toLowerCase().includes('req')) category = 'Req';
    else category = 'Task';
  }

  const projectId = space?.id ? String(space.id) : undefined;
  const idStr = String(raw.id || '');

  return {
    id: idStr,
    serialNumber: String(raw.serialNumber || idStr.slice(0, 8)),
    subject: String(raw.subject || '(无标题)'),
    category,
    workitemTypeId: workitemType?.id ? String(workitemType.id) : undefined,
    workitemTypeName: typeName,
    statusId: String(status?.id || ''),
    statusName: String(status?.displayName || status?.name || '未知'),
    assignedToId,
    assignedToName: String(assignedTo?.name || '未分配'),
    creatorName: String(creator?.name || ''),
    verifierIds,
    verifierNames,
    verifierName,
    participantIds,
    participantNames,
    priority: extractCustomField(customFieldValues, 'priority') || '-',
    seriousLevel: extractCustomField(customFieldValues, 'seriousLevel') || '',
    sprintId: sprint?.id ? String(sprint.id) : undefined,
    sprintName: sprint?.name ? String(sprint.name) : undefined,
    projectId,
    projectName: space?.name ? String(space.name) : undefined,
    createdAt: parseTimestampMs(raw.gmtCreate) || parseTimestampMs(raw.createTime),
    updatedAt:
      parseTimestampMs(raw.gmtModified) ||
      parseTimestampMs(raw.updateTime) ||
      parseTimestampMs(raw.gmtCreate) ||
      parseTimestampMs(raw.createTime),
    isMine,
    webUrl: projectId
      ? `https://devops.aliyun.com/projex/project/${projectId}/workitem/${idStr}`
      : undefined,
  };
}

export function parseTimestampMs(val: unknown): number {
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return 0;
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return 0;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const asNum = Number(trimmed);
      if (!Number.isFinite(asNum) || asNum <= 0) return 0;
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function localTaskSummary(t: LocalTaskSummaryRecord | LocalTaskRecord) {
  const status = LOCAL_TASK_STATUSES.find((s) => s.name === t.status_name) ?? LOCAL_TASK_STATUSES[0];
  return {
    id: t.id,
    serialNumber: t.serial_number,
    subject: t.subject,
    category: t.category,
    workitemTypeName: t.category === 'Bug' ? '缺陷' : t.category === 'Req' ? '需求' : '任务',
    statusId: status.id,
    statusName: status.name,
    workflowStatuses: LOCAL_TASK_STATUSES.map((s) => ({ ...s, displayName: s.name })),
    assignedToId: 'local',
    assignedToName: '我',
    creatorName: '我',
    verifierIds: [],
    verifierNames: [],
    verifierName: '',
    participantIds: [],
    participantNames: [],
    priority: t.priority,
    seriousLevel: '',
    createdAt: t.created_at,
    updatedAt: t.updated_at || t.created_at,
    isMine: true,
    isLocal: true,
    isPinned: t.pinned === 1,
  } satisfies YunxiaoWorkitemSummary;
}

export async function listWorkitems(
  projectId: string,
  sprintId?: string
): Promise<{
  items: YunxiaoWorkitemSummary[];
  total: number;
  mode: 'live' | 'mock';
  partial?: boolean;
  yunxiaoError?: string;
}> {
  const currentLocalItems = () => listLocalTaskSummaries().map(localTaskSummary);

  const auth = resolveYunxiaoAuth();
  let id: Awaited<ReturnType<typeof getIdentity>>;
  try {
    id = await getIdentity();
  } catch (err) {
    const localItems = currentLocalItems();
    const errMsg = err instanceof Error ? err.message : String(err);
    if (localItems.length > 0) {
      return {
        items: localItems,
        total: localItems.length,
        mode: 'live',
        partial: true,
        yunxiaoError: errMsg,
      };
    }
    throw err;
  }

  if (id.mode === 'mock') {
    const combined = [...currentLocalItems(), ...MOCK_WORKITEMS.map(toSummary)];
    return { items: combined, total: combined.length, mode: 'mock' };
  }

  if (!projectId) {
    const localItems = currentLocalItems();
    return { items: localItems, total: localItems.length, mode: 'live' };
  }

  const authSnap = { token: auth.token, domain: auth.domain };
  const conditions = sprintId
    ? JSON.stringify({
        conditionGroups: [
          [
            {
              fieldIdentifier: 'sprint',
              operator: 'CONTAINS',
              value: [sprintId],
              toValue: null,
              className: 'sprint',
              format: 'list',
            },
          ],
        ],
      })
    : undefined;

  const PAGE_SIZE = 200;
  const fetchPage = async (page: number) =>
    yunxiaoFetch<Array<Record<string, unknown>>>(
      'POST',
      `/oapi/v1/projex/organizations/${encodeURIComponent(id.orgId)}/workitems:search`,
      {
        spaceId: projectId,
        spaceType: 'Project',
        category: 'Req,Bug,Task',
        page,
        perPage: PAGE_SIZE,
        ...(conditions ? { conditions } : {}),
      },
      authSnap
    );

  let first: Awaited<ReturnType<typeof fetchPage>>;
  try {
    first = await fetchPage(1);
  } catch (err) {
    const localItems = currentLocalItems();
    if (localItems.length > 0) {
      return {
        items: localItems,
        total: localItems.length,
        mode: 'live',
        partial: true,
        yunxiaoError: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
  const firstPageRows = Array.isArray(first.data) ? first.data : [];
  const rawHeader = first.headers.get('x-total');
  const parsedTotalHeader = rawHeader !== null && rawHeader.trim() !== '' ? Number(rawHeader) : NaN;
  const hasKnownTotal = Number.isFinite(parsedTotalHeader) && parsedTotalHeader >= 0;

  const rawList: Array<Record<string, unknown>> = [];
  const seenRemoteIds = new Set<string>();
  const appendUnique = (rows: Array<Record<string, unknown>>): number => {
    let added = 0;
    for (const row of rows) {
      const wid = String(row?.id || row?.identifier || '').trim();
      if (wid) {
        if (seenRemoteIds.has(wid)) continue;
        seenRemoteIds.add(wid);
      }
      rawList.push(row);
      added += 1;
    }
    return added;
  };
  appendUnique(firstPageRows);

  const MAX_PAGES = 5;
  let partial = false;
  let pageErrorMsg = '';
  let lastPageFull = firstPageRows.length >= PAGE_SIZE;

  for (let page = 2; page <= MAX_PAGES; page++) {
    if (hasKnownTotal && rawList.length >= parsedTotalHeader) break;
    if (!hasKnownTotal && !lastPageFull) break;
    try {
      const next = await fetchPage(page);
      if (!Array.isArray(next.data) || next.data.length === 0) {
        lastPageFull = false;
        break;
      }
      const added = appendUnique(next.data);
      lastPageFull = next.data.length >= PAGE_SIZE;
      if (added === 0) {
        partial = hasKnownTotal && rawList.length < parsedTotalHeader;
        break;
      }
      if (!lastPageFull) break;
    } catch (err) {
      partial = true;
      pageErrorMsg = err instanceof Error ? err.message : String(err);
      break;
    }
  }

  if (
    !partial &&
    ((hasKnownTotal && rawList.length < parsedTotalHeader) || (!hasKnownTotal && lastPageFull))
  ) {
    partial = true;
  }

  // Read local state after remote pagination, which may overlap local edits.
  const localItems = currentLocalItems();
  const items = [
    ...localItems,
    ...rawList.map((r) => normalizeWorkitemSummary(r, id.user.id)),
  ];
  const remoteTotal = hasKnownTotal ? Math.max(parsedTotalHeader, rawList.length) : rawList.length;

  return {
    items,
    total: remoteTotal + localItems.length,
    mode: 'live',
    ...(partial ? { partial: true } : {}),
    ...(pageErrorMsg
      ? { yunxiaoError: `云效工作项分页拉取未完整（已加载 ${rawList.length} 条）：${pageErrorMsg}` }
      : {}),
  };
}

async function getWorkflowStatuses(
  orgId: string,
  projectId: string | undefined,
  workitemTypeId: string | undefined
): Promise<YunxiaoWorkflowStatus[]> {
  if (!projectId || !workitemTypeId) return [];
  const auth = resolveYunxiaoAuth();
  const epochAtStart = cacheEpoch;
  const cacheKey = `${auth.domain}:${orgId}:${projectId}:${workitemTypeId}`;
  const cached = workflowCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < 10 * 60_000) {
    return cached.statuses;
  }

  try {
    const { data } = await yunxiaoFetch<{ statuses?: Array<Record<string, unknown>> }>(
      'GET',
      `/oapi/v1/projex/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/workitemTypes/${encodeURIComponent(workitemTypeId)}/workflows`,
      undefined,
      { token: auth.token, domain: auth.domain }
    );
    const statuses: YunxiaoWorkflowStatus[] = (Array.isArray(data?.statuses) ? data.statuses : []).map(
      (s) => ({
        id: String(s.id || ''),
        name: String(s.name || ''),
        displayName: String(s.displayName || s.name || ''),
        nameEn: typeof s.nameEn === 'string' ? s.nameEn : undefined,
      })
    );
    if (cacheEpoch === epochAtStart) {
      workflowCache.set(cacheKey, { fetchedAt: Date.now(), statuses });
    }
    return statuses;
  } catch {
    return [];
  }
}

export async function getWorkitemDetail(
  workitemId: string,
  opts?: { includeActivities?: boolean }
): Promise<YunxiaoWorkitemDetail> {
  // 1. Check local manual tasks
  if (workitemId.startsWith('local-')) {
    const local = getLocalTaskById(workitemId);
    if (!local) throw Object.assign(new Error('本地任务不存在'), { status: 404 });
    return {
      ...localTaskSummary(local),
      descriptionMarkdown: local.description,
      images: [],
      comments: [],
      activities: [
        {
          id: `local-create-${local.id}`,
          eventType: 'workitem.created',
          actionType: 'created',
          eventTime: local.created_at,
          operatorName: '我',
          summary: '创建了本地任务',
        },
      ],
      attachments: [],
    };
  }

  // 2. Check mock tasks
  const auth = resolveYunxiaoAuth();
  const id = await getIdentity();
  if (id.mode === 'mock' || workitemId.startsWith('mock-')) {
    const found = MOCK_WORKITEMS.find((m) => m.id === workitemId);
    if (!found) throw new Error('演示任务不存在');
    return found;
  }

  // 3. Real Yunxiao API
  const authSnap = { token: auth.token, domain: auth.domain };
  const orgSeg = encodeURIComponent(id.orgId);
  const wiSeg = encodeURIComponent(workitemId);
  const includeActivities = opts?.includeActivities !== false;
  const [detailRes, commentsRes, attachmentsRes, rawActivities] = await Promise.all([
    yunxiaoFetch<Record<string, unknown>>(
      'GET',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}`,
      undefined,
      authSnap
    ),
    fetchWorkitemCommentsAll(orgSeg, wiSeg, authSnap),
    yunxiaoFetch<Array<Record<string, unknown>>>(
      'GET',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}/attachments`,
      undefined,
      authSnap
    )
      .then((res) => ({ data: Array.isArray(res.data) ? res.data : [], failed: false }))
      .catch(() => ({ data: [] as Array<Record<string, unknown>>, failed: true })),
    includeActivities
      ? fetchWorkitemActivitiesRaw(orgSeg, wiSeg, authSnap)
      : Promise.resolve([] as Array<Record<string, unknown>>),
  ]);

  const raw = detailRes.data;
  const summary = normalizeWorkitemSummary(raw, id.user.id);
  const parsedDesc = parseYunxiaoRichText(
    typeof raw.description === 'string' ? raw.description : '',
    workitemId
  );

  const comments: YunxiaoComment[] = (Array.isArray(commentsRes.data) ? commentsRes.data : []).map(
    (c) => {
      const user = c.user as { id?: string; name?: string } | null | undefined;
      const rawContent = typeof c.content === 'string' ? c.content : '';
      const parsed = parseYunxiaoRichText(rawContent, workitemId);
      return {
        id: String(c.id || ''),
        content: parsed.markdown || rawContent,
        rawContent,
        authorName: String(user?.name || '未知'),
        authorId: user?.id ? String(user.id) : undefined,
        createdAt: parseActivityTimestamp(c.createTime ?? c.gmtCreate),
        images: parsed.images,
      };
    }
  );

  const activities = normalizeWorkitemActivities(rawActivities, summary.workitemTypeName);

  const attachments: YunxiaoAttachment[] = (
    Array.isArray(attachmentsRes.data) ? attachmentsRes.data : []
  )
    .map((a) => {
      const fileId = String(a.fileId || a.id || a.fileIdentifier || '').trim();
      const rawName = String(a.fileName || a.name || '附件').trim() || '附件';
      const rawSuffix =
        typeof a.suffix === 'string' && a.suffix.trim()
          ? a.suffix.trim().replace(/^\./, '').toLowerCase()
          : path.extname(rawName).replace(/^\./, '').toLowerCase();
      const creatorObj = a.creator as { name?: string } | null | undefined;
      return {
        id: fileId,
        name: rawName,
        size: typeof a.size === 'number' ? a.size : undefined,
        suffix: rawSuffix || undefined,
        url: typeof a.url === 'string' ? a.url : undefined,
        proxyUrl: fileId
          ? `/api/yunxiao/workitems/${encodeURIComponent(workitemId)}/files/${encodeURIComponent(fileId)}`
          : undefined,
        creatorName: typeof creatorObj?.name === 'string' ? creatorObj.name.trim() || undefined : undefined,
        createdAt: Number(a.gmtCreate || a.createTime || 0) || undefined,
      };
    })
    .filter((a) => Boolean(a.id));

  const workflowStatuses = await getWorkflowStatuses(
    id.orgId,
    summary.projectId,
    summary.workitemTypeId
  );

  return {
    ...summary,
    descriptionMarkdown: parsedDesc.markdown,
    descriptionHtml: parsedDesc.html,
    images: parsedDesc.images,
    comments,
    ...(commentsRes.failed ? { commentsLoadFailed: true } : {}),
    ...(commentsRes.partial ? { commentsPartial: true } : {}),
    activities,
    attachments,
    ...(attachmentsRes.failed ? { attachmentsLoadFailed: true } : {}),
    workflowStatuses,
  };
}

export async function fetchWorkitemCommentsAll(
  orgSeg: string,
  wiSeg: string,
  authSnap?: { token: string; domain: string },
  opts?: {
    perPage?: number;
    maxPages?: number;
    fetchPage?: (page: number, perPage: number) => Promise<Array<Record<string, unknown>>>;
  }
): Promise<{ data: Array<Record<string, unknown>>; failed: boolean; partial: boolean }> {
  const perPage = Math.max(1, Math.min(200, Math.floor(opts?.perPage ?? 100)));
  const maxPages = Math.max(1, Math.min(20, Math.floor(opts?.maxPages ?? 10)));
  const fetchPage =
    opts?.fetchPage ??
    (async (page: number, pageSize: number) => {
      const res = await yunxiaoFetch<Array<Record<string, unknown>>>(
        'GET',
        `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}/comments?page=${page}&perPage=${pageSize}`,
        undefined,
        authSnap
      );
      // R2-P2-02: Never silently coerce non-array HTTP 200 payloads to `[]` (which would wipe baseline)
      if (!Array.isArray(res.data)) {
        throw new Error('云效评论接口返回非数组响应结构');
      }
      return res.data;
    });

  const all: Array<Record<string, unknown>> = [];
  const seenIds = new Set<string>();
  let partial = false;
  for (let page = 1; page <= maxPages; page++) {
    let batch: Array<Record<string, unknown>>;
    try {
      batch = await fetchPage(page, perPage);
    } catch {
      return { data: all, failed: true, partial: true };
    }
    if (!Array.isArray(batch)) {
      return { data: all, failed: true, partial: true };
    }
    if (batch.length === 0) {
      break;
    }
    let addedNew = 0;
    let sawKeyedItem = false;
    for (const item of batch) {
      const rawId = item && typeof item === 'object' ? String(item.id || '').trim() : '';
      if (rawId) {
        sawKeyedItem = true;
        if (seenIds.has(rawId)) continue;
        seenIds.add(rawId);
      }
      all.push(item);
      addedNew++;
    }
    if (batch.length < perPage) {
      break;
    }
    // Pi P2-03: If the server echoed page 1 on page > 1 (ignored `page`), OR if we hit `maxPages`
    // while still receiving a full page, mark `partial: true` so existing baselines are preserved!
    if (page > 1 && sawKeyedItem && addedNew === 0) {
      partial = true;
      break;
    }
    if (page === maxPages) {
      partial = true;
      break;
    }
  }
  return { data: all, failed: false, partial };
}

const ACTIVITY_PROPERTY_LABEL_MAP: Record<string, string> = {
  status: '状态',
  assignedto: '负责人',
  assignee: '负责人',
  priority: '优先级',
  seriouslevel: '严重程度',
  sprint: '迭代',
  subject: '标题',
  description: '描述',
  verifier: '验证人',
  participant: '参与者',
  participants: '参与者',
  tracker: '抄送人',
  tag: '标签',
  tags: '标签',
  attachment: '附件',
  workitemtype: '类型',
  planstarttime: '计划开始时间',
  planendtime: '计划完成时间',
};

function parseActivityTimestamp(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 && raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw.trim());
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e11 ? asNum * 1000 : asNum;
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function formatActivityValueList(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const items = Array.isArray(raw) ? raw : [raw];
  const texts: string[] = [];
  for (const item of items) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      const s = String(item).trim();
      if (s) texts.push(s);
      continue;
    }
    if (typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const rawVal =
        rec.displayValue ??
        rec.name ??
        rec.plainValue ??
        rec.value ??
        rec.identifier;
      const val =
        typeof rawVal === 'string'
          ? rawVal.trim()
          : typeof rawVal === 'number' || typeof rawVal === 'boolean'
            ? String(rawVal)
            : '';
      if (val) texts.push(val);
    }
  }
  const joined = texts.join('、').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  if (joined.length > 120) return `${joined.slice(0, 120)}…`;
  return joined;
}

function hasRichTextPayloadEnvelope(raw: unknown): boolean {
  const check = (val: unknown): boolean => {
    if (typeof val === 'string') {
      return val.includes('"htmlValue"') || val.includes('"jsonMLValue"');
    }
    if (Array.isArray(val)) return val.some(check);
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      return (
        'htmlValue' in rec ||
        'jsonMLValue' in rec ||
        check(rec.plainValue) ||
        check(rec.value) ||
        check(rec.displayValue)
      );
    }
    return false;
  };
  return check(raw);
}

function extractActivityListPayload(data: unknown): {
  recognized: boolean;
  list: Array<Record<string, unknown>>;
} {
  if (Array.isArray(data)) {
    return {
      recognized: true,
      list: data.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')),
    };
  }
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    const directList = obj.activities ?? obj.result ?? obj.items ?? obj.data;
    if (Array.isArray(directList)) {
      return {
        recognized: true,
        list: directList.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')),
      };
    }
    if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      const nested = obj.data as Record<string, unknown>;
      const nestedList = nested.activities ?? nested.result ?? nested.items;
      if (Array.isArray(nestedList)) {
        return {
          recognized: true,
          list: nestedList.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')),
        };
      }
    }
  }
  return { recognized: false, list: [] };
}

const ACTIVITIES_TOTAL_BUDGET_MS = 3_500;

async function fetchWorkitemActivitiesRaw(
  orgSeg: string,
  wiSeg: string,
  authSnap?: { token: string; domain: string }
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + ACTIVITIES_TOTAL_BUDGET_MS;
  const primaryPath = `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}/activities`;
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return [];
    }
    const res = await yunxiaoFetch<unknown>('GET', primaryPath, undefined, authSnap, {
      timeoutMs: remaining,
    });
    const extracted = extractActivityListPayload(res.data);
    // Do NOT fall back to `/getActivity` on a 2xx response even if payload shape is unrecognized
    return extracted.recognized ? extracted.list : [];
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    // P1-05: Only fall back to legacy `/getActivity` when `/activities` explicitly returns HTTP 404/405
    if (status !== 404 && status !== 405) {
      return [];
    }
  }
  const remainingForFallback = deadline - Date.now();
  if (remainingForFallback <= 0) {
    return [];
  }
  try {
    const res = await yunxiaoFetch<unknown>(
      'GET',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}/getActivity`,
      undefined,
      authSnap,
      { timeoutMs: remainingForFallback }
    );
    return extractActivityListPayload(res.data).list;
  } catch {
    return [];
  }
}

export function normalizeWorkitemActivities(
  rawList: Array<Record<string, unknown>>,
  workitemTypeName = '工作项'
): YunxiaoActivity[] {
  const activities: YunxiaoActivity[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const row = rawList[i];
    const eventType = String(row.eventType || '').trim();
    const actionType = String(row.actionType || '').trim();
    if (
      eventType.toLowerCase().includes('comment') ||
      actionType.toLowerCase().includes('comment')
    ) {
      continue;
    }

    const operatorObj = (row.operator || row.user || row.creator) as
      | Record<string, unknown>
      | null
      | undefined;
    const operatorName =
      (typeof operatorObj?.name === 'string' && operatorObj.name.trim()) ||
      (typeof operatorObj?.displayName === 'string' && operatorObj.displayName.trim()) ||
      (typeof operatorObj?.nickName === 'string' && operatorObj.nickName.trim()) ||
      (typeof row.operatorName === 'string' && row.operatorName.trim()) ||
      '系统';
    const operatorId =
      typeof operatorObj?.id === 'string'
        ? operatorObj.id
        : typeof operatorObj?.identifier === 'string'
          ? operatorObj.identifier
          : undefined;

    const eventTime = parseActivityTimestamp(
      row.eventTime ?? row.gmtCreate ?? row.createTime ?? row.timestamp
    );

    const propObj = (row.property || {}) as Record<string, unknown>;
    const propDisplayName =
      typeof propObj.displayName === 'string' ? propObj.displayName.trim() : '';
    const rawPropKey =
      (typeof propObj.propertyName === 'string' && propObj.propertyName.trim()) ||
      (typeof propObj.name === 'string' && propObj.name.trim()) ||
      (typeof propObj.propertyIdentifier === 'string' && propObj.propertyIdentifier.trim()) ||
      (typeof propObj.propertyId === 'string' && propObj.propertyId.trim()) ||
      '';
    const mappedLabel =
      ACTIVITY_PROPERTY_LABEL_MAP[rawPropKey.toLowerCase().replace(/[\s_-]+/g, '')] ||
      (propDisplayName
        ? ACTIVITY_PROPERTY_LABEL_MAP[propDisplayName.toLowerCase().replace(/[\s_-]+/g, '')]
        : '');
    const propertyName = mappedLabel || propDisplayName || rawPropKey;
    const propertyType =
      typeof propObj.propertyType === 'string' ? propObj.propertyType.trim() : undefined;

    const isRichField =
      propertyName === '描述' ||
      rawPropKey.toLowerCase().includes('description') ||
      rawPropKey.toLowerCase().includes('richtext') ||
      /(?:richtext|html)/i.test(propertyType || '') ||
      hasRichTextPayloadEnvelope(row.oldValue) ||
      hasRichTextPayloadEnvelope(row.newValue);
    const oldVal = isRichField ? '' : formatActivityValueList(row.oldValue);
    const newVal = isRichField ? '' : formatActivityValueList(row.newValue);

    const evtLower = eventType.toLowerCase();
    const actLower = actionType.toLowerCase();
    let summary = '';
    if (
      evtLower === 'workitem.created' ||
      evtLower === 'workitem_create' ||
      evtLower.endsWith('.created') ||
      evtLower.endsWith('_create') ||
      ((actLower === 'created' || actLower === 'create') && !propertyName)
    ) {
      summary = `创建了 ${propertyName || workitemTypeName || '工作项'}`;
    } else if (evtLower.includes('attachment') || propertyName === '附件') {
      if (actLower === 'delete' || actLower === 'deleted' || (!newVal && oldVal)) {
        summary = oldVal ? `删除了 附件「${oldVal}」` : '删除了 附件';
      } else {
        summary = newVal ? `上传了 附件「${newVal}」` : '上传了 附件';
      }
    } else if (evtLower.includes('association') || actLower === 'associate' || actLower === 'unassociate') {
      if (actLower === 'unassociate' || actLower === 'delete' || (!newVal && oldVal)) {
        summary = `取消关联 ${propertyName ? `${propertyName} ` : ''}${oldVal || newVal}`.trim();
      } else {
        summary = `关联了 ${propertyName ? `${propertyName} ` : ''}${newVal || oldVal}`.trim();
      }
    } else if (isRichField) {
      summary = `更新了 ${propertyName || '描述'}`;
    } else if (propertyName) {
      if (oldVal && newVal) {
        summary = `将 ${propertyName} 从 ${oldVal} 置为 ${newVal}`;
      } else if (newVal) {
        summary = `将 ${propertyName} 置为 ${newVal}`;
      } else if (oldVal) {
        summary = `清空了 ${propertyName}（原值：${oldVal}）`;
      } else {
        summary = `更新了 ${propertyName}`;
      }
    } else if (oldVal && newVal) {
      summary = `从 ${oldVal} 更新为 ${newVal}`;
    } else if (newVal) {
      summary = `更新为 ${newVal}`;
    } else {
      summary =
        actLower === 'delete' || actLower === 'deleted'
          ? `删除了 ${workitemTypeName || '工作项'}`
          : `更新了 ${workitemTypeName || '工作项'}`;
    }

    const id = String(row.eventId ?? row.id ?? `act-${eventTime || i}-${i}`);
    activities.push({
      id,
      eventType,
      actionType,
      eventTime,
      ...(operatorId ? { operatorId } : {}),
      operatorName,
      ...(propertyName ? { propertyName } : {}),
      ...(propertyType ? { propertyType } : {}),
      ...(oldVal && !isRichField ? { oldValue: oldVal } : {}),
      ...(newVal && !isRichField ? { newValue: newVal } : {}),
      summary,
    });
  }

  activities.sort((a, b) => b.eventTime - a.eventTime);
  return activities;
}

const SUFFIX_MIME_MAP: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  pdf: 'application/pdf',
};

const IMAGE_ATTACHMENT_SUFFIXES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

export function resolveSafeMediaContentType(upstreamHeader: string | null, suffix: string): string {
  const cleanHeader = (upstreamHeader || '').split(';')[0].trim().toLowerCase();
  const cleanSuffix = (suffix || '').trim().replace(/^\./, '').toLowerCase();
  if (cleanHeader && cleanHeader !== 'application/octet-stream' && cleanHeader !== 'binary/octet-stream') {
    return cleanHeader;
  }
  return SUFFIX_MIME_MAP[cleanSuffix] || cleanHeader || 'application/octet-stream';
}

const YUNXIAO_ATTACHMENT_HOST_SUFFIXES = [
  'aliyun.com',
  'aliyuncs.com',
  'alicdn.com',
  'aliyun-inc.com',
  'dingtalk.com',
];

function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function extractMappedIpv4FromIpv6(ip: string): string | null {
  const lower = ip.toLowerCase();
  const dottedMatch = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dottedMatch) return dottedMatch[1];
  const hexMatch = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const clean = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ipVersion = net.isIP(clean);
  if (ipVersion === 0) return true;

  const ipv4Candidate = ipVersion === 4 ? clean : extractMappedIpv4FromIpv6(clean);
  if (ipv4Candidate) {
    const n = parseIpv4ToInt(ipv4Candidate);
    if (n === null) return true;
    const a = (n >>> 24) & 0xff;
    const b = (n >>> 16) & 0xff;
    const c = (n >>> 8) & 0xff;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  // IPv6 private/reserved checks
  if (clean === '::' || clean === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(clean) || /^f[cd][0-9a-f]{2}$/.test(clean)) return true; // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/.test(clean)) return true; // fe80::/10 link-local
  if (/^ff[0-9a-f]{2}:/.test(clean)) return true; // ff00::/8 multicast
  if (/^::(?:0:)*0$/.test(clean) || /^0+(?::0+)*:0*1$/.test(clean)) return true;
  return false;
}

function isAllowedAttachmentHost(hostname: string, configuredHost: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (configuredHost && host === configuredHost) return true;
  return YUNXIAO_ATTACHMENT_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );
}

export async function assertSafeAttachmentTargetUrl(
  rawUrl: string,
  configuredDomain: string,
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>
): Promise<URL> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('云效返回的文件链接无效');
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error('云效附件链接不允许包含内嵌认证信息');
  }

  let configuredOrigin = '';
  let configuredHost = '';
  try {
    const cfgUrl = new URL(configuredDomain || DEFAULT_YUNXIAO_ORIGIN);
    configuredOrigin = cfgUrl.origin.toLowerCase();
    configuredHost = cfgUrl.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    // keep empty
  }

  const isExactConfiguredOrigin =
    Boolean(configuredOrigin) && parsedUrl.origin.toLowerCase() === configuredOrigin;
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isExactConfiguredOrigin)) {
    throw new Error('云效附件链接仅允许 HTTPS 协议（或与当前云效配置同源）');
  }

  const hostname = parsedUrl.hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!isAllowedAttachmentHost(hostname, configuredHost)) {
    throw new Error(`云效附件域名不在受信任白名单内：${hostname}`);
  }

  // Allow explicitly configured local/self-hosted origin (e.g. localhost mock or private Yunxiao host)
  // without failing private-IP checks, while strictly guarding every external / redirect host.
  if (isExactConfiguredOrigin) {
    return parsedUrl;
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error(`已拦截指向内网或保留地址的附件下载链接：${hostname}`);
    }
    return parsedUrl;
  }

  const resolved = lookupImpl
    ? await lookupImpl(hostname)
    : await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error(`无法解析云效附件域名：${hostname}`);
  }
  for (const item of resolved) {
    if (!item?.address || isPrivateOrReservedIp(item.address)) {
      throw new Error(`已拦截解析到内网或保留地址的附件下载链接：${hostname}`);
    }
  }
  return parsedUrl;
}

/**
 * R2-P1-09: Accepts a lazy factory `fn` (NEVER a pre-created Promise) so an already-aborted
 * signal rejects immediately without spawning unhandled background Promises, AND attaches a
 * defensive `.catch(() => {})` on the spawned Promise so late DNS rejections after abort can
 * NEVER trigger Node 22 `unhandledRejection` crashes.
 */
function raceWithAbortSignal<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'aborted'))
    );
  }
  const promise = Promise.resolve().then(fn);
  promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'aborted'))
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export async function fetchSafeYunxiaoAttachment(
  rawUrl: string,
  options: {
    configuredDomain: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** When true, timeout applies ONLY to DNS/connect/redirect/response-headers (never aborts long body streaming). */
    headersOnlyTimeout?: boolean;
    maxRedirects?: number;
    fetchImpl?: typeof fetch;
    lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>;
  }
): Promise<Response> {
  const timeoutMs = Math.max(1000, options.timeoutMs ?? 30_000);
  const maxRedirects = Math.max(0, Math.min(10, options.maxRedirects ?? 5));
  const fetchFn = options.fetchImpl ?? fetch;

  let headerAbortController: AbortController | null = null;
  let headerTimer: ReturnType<typeof setTimeout> | null = null;
  let combinedSignal: AbortSignal;

  if (options.headersOnlyTimeout) {
    headerAbortController = new AbortController();
    headerTimer = setTimeout(() => {
      headerAbortController?.abort(new Error(`获取云效附件响应头超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    combinedSignal = options.signal
      ? AbortSignal.any([options.signal, headerAbortController.signal])
      : headerAbortController.signal;
  } else {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
  }

  let currentUrl = rawUrl;
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      // Pi P2-05 + R2-P1-09: Enforce the header/connect deadline across DNS validation lazily without unhandledRejection
      const validated = await raceWithAbortSignal(
        () => assertSafeAttachmentTargetUrl(currentUrl, options.configuredDomain, options.lookupImpl),
        combinedSignal
      );
      const res = await fetchFn(validated.toString(), {
        headers: options.headers,
        redirect: 'manual',
        signal: combinedSignal,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(`云效附件重定向响应缺少 Location (${res.status})`);
        }
        if (hop === maxRedirects) {
          throw new Error('云效附件重定向次数过多，已中止下载');
        }
        currentUrl = new URL(location, validated).toString();
        continue;
      }
      return res;
    }

    throw new Error('云效附件重定向次数过多，已中止下载');
  } finally {
    if (headerTimer) {
      clearTimeout(headerTimer);
      headerTimer = null;
    }
  }
}

export async function getWorkitemFileMeta(
  workitemId: string,
  fileId: string,
  forceRefresh = false,
  opts?: { signal?: AbortSignal; lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>> }
): Promise<{ name: string; suffix: string; size?: number; url: string }> {
  // R2-P2-03: Thread unified header-phase abort/timeout signal into `getIdentity` as well!
  const id = await getIdentity(false, opts?.signal ? { signal: opts.signal } : undefined);
  if (id.mode === 'mock') {
    throw new Error('演示模式不支持下载云效文件');
  }

  const auth = resolveYunxiaoAuth();
  const epochAtStart = cacheEpoch;
  const cacheKey = `${auth.domain}:${id.orgId}:${workitemId}:${fileId}`;
  const cached = !forceRefresh ? fileMetaCache.get(cacheKey) : undefined;
  if (cached && Date.now() - cached.fetchedAt < 60_000) {
    return {
      name: cached.name,
      suffix: cached.suffix,
      size: cached.size,
      url: cached.url,
    };
  }

  // Testhub testcases use synthetic `tc:<testRepoId>:<testcaseId>` IDs internally,
  // while Yunxiao's Projex workitem file API expects the native `testcaseId` (workitem identifier).
  const tcIdMatch = workitemId.match(/^tc:[^:]+:(.+)$/);
  const nativeWorkitemId = tcIdMatch?.[1]?.trim() || workitemId;

  const { data } = await yunxiaoFetch<{
    name?: string;
    fileName?: string;
    suffix?: string;
    size?: number;
    url?: string;
  }>(
    'GET',
    `/oapi/v1/projex/organizations/${encodeURIComponent(id.orgId)}/workitems/${encodeURIComponent(nativeWorkitemId)}/files/${encodeURIComponent(fileId)}`,
    undefined,
    { token: auth.token, domain: auth.domain },
    opts?.signal ? { signal: opts.signal } : undefined
  );

  if (!data?.url) {
    throw new Error('未获取到文件下载链接');
  }
  // R2-P2-03: Apply the caller's deadline/abort signal to the initial file-meta DNS check as well!
  const urlToValidate = data.url;
  if (opts?.signal) {
    await raceWithAbortSignal(
      () => assertSafeAttachmentTargetUrl(urlToValidate, auth.domain, opts.lookupImpl),
      opts.signal
    );
  } else {
    await assertSafeAttachmentTargetUrl(urlToValidate, auth.domain, opts?.lookupImpl);
  }

  const rawName = (data.name || data.fileName || '').trim();
  const suffix = (
    (data.suffix || path.extname(rawName) || '').trim().replace(/^\./, '').toLowerCase()
  );
  const meta = {
    name: rawName || (suffix ? `${fileId}.${suffix}` : fileId),
    suffix,
    size: typeof data.size === 'number' ? data.size : undefined,
    url: data.url,
  };
  if (cacheEpoch === epochAtStart) {
    if (fileMetaCache.size > 200) {
      fileMetaCache.clear();
    }
    fileMetaCache.set(cacheKey, { fetchedAt: Date.now(), ...meta });
  }
  return meta;
}

export async function openWorkitemFileStream(
  workitemId: string,
  fileId: string,
  options?: { range?: string; signal?: AbortSignal; timeoutMs?: number }
): Promise<{
  response: Response;
  contentType: string;
  fileName: string;
  suffix: string;
}> {
  const cleanRange =
    options?.range && /^bytes=\d*-\d*$/i.test(options.range.trim())
      ? options.range.trim()
      : undefined;
  const auth = resolveYunxiaoAuth();
  const headerTimeoutMs = Math.max(1000, options?.timeoutMs ?? 30_000);
  const headerAbort = new AbortController();
  const headerTimer = setTimeout(() => {
    headerAbort.abort(new Error(`获取云效附件响应头超时 (${headerTimeoutMs}ms)`));
  }, headerTimeoutMs);
  const headerPhaseSignal = options?.signal
    ? AbortSignal.any([options.signal, headerAbort.signal])
    : headerAbort.signal;

  const fetchFromMeta = async (forceRefresh: boolean) => {
    // R2-P2-03: Single shared deadline covers getWorkitemFileMeta (incl. first DNS check) + redirects + headers,
    // then `finally` clears `headerTimer` so long-running media body streaming is never aborted by header timeout!
    const meta = await getWorkitemFileMeta(workitemId, fileId, forceRefresh, {
      signal: headerPhaseSignal,
    });
    const headers: Record<string, string> = {};
    if (cleanRange) headers.Range = cleanRange;
    const response = await fetchSafeYunxiaoAttachment(meta.url, {
      configuredDomain: auth.domain,
      headers,
      signal: headerPhaseSignal,
      timeoutMs: headerTimeoutMs,
      headersOnlyTimeout: true,
    });
    return { meta, response };
  };

  try {
    let { meta, response } = await fetchFromMeta(false);
    if (response.status === 403 || response.status === 401) {
      await response.body?.cancel().catch(() => {});
      ({ meta, response } = await fetchFromMeta(true));
    }
    if (!response.ok && response.status !== 206 && response.status !== 416) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`获取云效附件失败 (${response.status})`);
    }

    return {
      response,
      contentType: resolveSafeMediaContentType(response.headers.get('content-type'), meta.suffix),
      fileName: meta.name,
      suffix: meta.suffix,
    };
  } finally {
    clearTimeout(headerTimer);
  }
}

export async function downloadWorkitemFile(
  workitemId: string,
  fileId: string
): Promise<{ buffer: Buffer; contentType: string; fileName: string }> {
  const auth = resolveYunxiaoAuth();
  const MAX_REMOTE_FILE_BYTES = 25 * 1024 * 1024;

  const fetchFromMeta = async (forceRefresh: boolean) => {
    const meta = await getWorkitemFileMeta(workitemId, fileId, forceRefresh);
    const binRes = await fetchSafeYunxiaoAttachment(meta.url, {
      configuredDomain: auth.domain,
      timeoutMs: 30_000,
    });
    return { meta, binRes };
  };

  let { meta, binRes } = await fetchFromMeta(false);
  if (binRes.status === 403 || binRes.status === 401) {
    await binRes.body?.cancel().catch(() => {});
    ({ meta, binRes } = await fetchFromMeta(true));
  }
  if (!binRes.ok) {
    await binRes.body?.cancel().catch(() => {});
    throw new Error(`下载云效附件失败 (${binRes.status})`);
  }
  const declaredLen = Number(binRes.headers.get('content-length') || 0);
  if (declaredLen > MAX_REMOTE_FILE_BYTES) {
    await binRes.body?.cancel().catch(() => {});
    throw new Error('云效附件体积超过 25MB 上限，已跳过代理下载');
  }

  let buffer: Buffer;
  if (binRes.body) {
    const reader = binRes.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_REMOTE_FILE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('云效附件体积超过 25MB 上限，已跳过代理下载');
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }
    } finally {
      reader.releaseLock();
    }
    buffer = Buffer.concat(chunks, totalBytes);
  } else {
    const arr = await binRes.arrayBuffer();
    if (arr.byteLength > MAX_REMOTE_FILE_BYTES) {
      throw new Error('云效附件体积超过 25MB 上限，已跳过代理下载');
    }
    buffer = Buffer.from(arr);
  }
  const suffix = (meta.suffix || 'png').toLowerCase();
  const contentType = resolveSafeMediaContentType(binRes.headers.get('content-type'), suffix);

  return {
    buffer,
    contentType,
    fileName: meta.name || `${fileId}.${suffix}`,
  };
}

export function collectWorkitemImageRefs(
  detail: YunxiaoWorkitemDetail
): Array<{ fileId: string; name: string }> {
  const imageAttachmentRefs = (detail.attachments || [])
    .filter((att) => {
      const ext = (att.suffix || path.extname(att.name || '')).replace(/^\./, '').toLowerCase();
      return Boolean(att.id) && IMAGE_ATTACHMENT_SUFFIXES.has(ext);
    })
    .map((att) => ({ fileId: att.id, name: att.name }));
  const allRefs = [
    ...(detail.images || []),
    ...(detail.comments || []).flatMap((c) => c.images || []),
    ...imageAttachmentRefs,
  ];
  const unique = new Map<string, string>();
  for (const r of allRefs) {
    if (r?.fileId && !unique.has(r.fileId)) {
      unique.set(r.fileId, r.name || `${r.fileId}.png`);
    }
  }
  return Array.from(unique.entries()).map(([fileId, name]) => ({ fileId, name }));
}

export async function saveWorkitemImageRefsForRun(
  workitemId: string,
  refs: Array<{ fileId: string; name: string }>,
  runId: string,
  options?: { prefix?: string; maxCount?: number }
): Promise<{ paths: string[]; downloadedFileIds: string[]; skippedOverflowIds: string[] }> {
  if (!workitemId || workitemId.startsWith('local-') || workitemId.startsWith('mock-')) {
    return { paths: [], downloadedFileIds: [], skippedOverflowIds: [] };
  }
  if (!refs || refs.length === 0) {
    return { paths: [], downloadedFileIds: [], skippedOverflowIds: [] };
  }

  const maxCount = options?.maxCount ?? 8;
  const prefix = options?.prefix ? `${options.prefix}-` : '';
  const dir = ensureVerifiedRunAssetsSubdir(runId, 'images');

  const savedPaths: string[] = [];
  const downloadedFileIds: string[] = [];
  const skippedOverflowIds: string[] = [];
  let idx = 0;
  for (const { fileId, name } of refs) {
    if (idx >= maxCount) {
      skippedOverflowIds.push(fileId);
      continue;
    }
    idx++;
    try {
      const downloaded = await downloadWorkitemFile(workitemId, fileId);
      const safeName = `${prefix}${idx}-${(downloaded.fileName || name).replace(/[^a-zA-Z0-9._-]+/g, '_')}`;
      // Re-verify managed assets directory right before writing (closing the async download gap!)
      const verifiedDir = ensureVerifiedRunAssetsSubdir(runId, 'images');
      const outPath = writeVerifiedRunAssetFile(verifiedDir, safeName, downloaded.buffer, {
        mode: 'replace',
      });
      savedPaths.push(outPath);
      downloadedFileIds.push(fileId);
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 403 || status === 409) throw err;
      // non-fatal if one image fails
    }
  }
  return { paths: savedPaths, downloadedFileIds, skippedOverflowIds };
}

export async function saveWorkitemImagesWithTracking(
  detail: YunxiaoWorkitemDetail,
  runId: string,
  options?: { prefix?: string; maxCount?: number }
): Promise<{ paths: string[]; downloadedFileIds: string[]; skippedOverflowIds: string[] }> {
  if (detail.isLocal || detail.id.startsWith('mock-')) {
    return { paths: [], downloadedFileIds: [], skippedOverflowIds: [] };
  }
  return saveWorkitemImageRefsForRun(detail.id, collectWorkitemImageRefs(detail), runId, options);
}

export interface YunxiaoIdentityExpectation {
  expectedProfileId?: string;
  expectedOrgId?: string;
  expectedUserId?: string;
  /** When true (enforced on live HTTP write routes), rejects requests missing `expectedUserId` or `expectedOrgId` with 409. */
  requireExpectedIdentity?: boolean;
}

export function assertYunxiaoIdentityMatch(
  live: { mode: 'live' | 'mock'; profileId: string; orgId: string; userId?: string },
  expectation?: YunxiaoIdentityExpectation
): void {
  if (!expectation) return;
  const expProfile = (expectation.expectedProfileId || '').trim();
  const expOrg = (expectation.expectedOrgId || '').trim();
  const expUser = (expectation.expectedUserId || '').trim();
  if (expProfile) {
    const liveProfile = live.mode === 'mock' ? 'mock' : (live.profileId || '').trim();
    if (live.mode === 'mock' && expProfile !== 'mock') {
      throw Object.assign(
        new Error('当前云效连接已切换至演示模式，已拦截写入操作，请刷新页面核对后再试'),
        { status: 409 }
      );
    }
    if (live.mode !== 'mock' && expProfile === 'mock') {
      throw Object.assign(
        new Error('当前云效连接已切换为真实账号，已拦截演示模式写入，请刷新页面核对后再试'),
        { status: 409 }
      );
    }
    if (expProfile !== liveProfile) {
      throw Object.assign(
        new Error('当前云效连接主体已切换，为避免写入错误公司/组织，请刷新页面核对后再试'),
        { status: 409 }
      );
    }
  }
  if (expOrg && (!live.orgId || expOrg !== live.orgId)) {
    throw Object.assign(
      new Error('当前云效组织上下文已变化或缺失，为避免写入错误组织，请刷新页面核对后再试'),
      { status: 409 }
    );
  }
  if (expUser && (!live.userId || expUser !== live.userId)) {
    throw Object.assign(
      new Error('当前云效登录账号已变更或缺失，为避免以错误账号提交已拦截，请刷新页面核对后再试'),
      { status: 409 }
    );
  }
}

async function resolveVerifiedYunxiaoWriteContext(expectation?: YunxiaoIdentityExpectation): Promise<{
  id: Awaited<ReturnType<typeof getIdentity>>;
  authSnap: { token: string; domain: string };
}> {
  const authBefore = resolveYunxiaoAuth();
  const id = await getIdentity();
  const authAfter = resolveYunxiaoAuth();
  if (
    authBefore.token !== authAfter.token ||
    authBefore.domain !== authAfter.domain ||
    authBefore.profileId !== authAfter.profileId ||
    authBefore.useMock !== authAfter.useMock
  ) {
    throw Object.assign(
      new Error('云效连接配置在提交过程中发生了切换，为避免写入错误账号已拦截，请刷新页面后重试'),
      { status: 409 }
    );
  }
  // R2-P1-07: Real Yunxiao writes must have a complete live identity (valid user.id + orgId),
  // and HTTP write routes strictly require the client to supply expected userId + orgId (prevents
  // stale pre-upgrade tabs from writing under a rotated token for a different user!).
  if (id.mode === 'live') {
    if (!id.user?.id || !id.orgId) {
      throw Object.assign(
        new Error('当前云效账号身份信息不完整，无法校验操作人归属，已拦截写入，请刷新页面后重试'),
        { status: 409 }
      );
    }
    if (
      expectation?.requireExpectedIdentity &&
      (!expectation.expectedUserId?.trim() || !expectation.expectedOrgId?.trim())
    ) {
      throw Object.assign(
        new Error(
          '请求缺少期望的云效账号或组织上下文（可能来自旧版已打开页面），为避免以错误账号写入已拦截，请刷新页面后重试'
        ),
        { status: 409 }
      );
    }
  }
  assertYunxiaoIdentityMatch(
    { mode: id.mode, profileId: id.profileId, orgId: id.orgId, userId: id.user?.id || '' },
    expectation
  );
  return {
    id,
    authSnap: { token: authBefore.token, domain: authBefore.domain },
  };
}

export async function updateWorkitemStatus(
  workitemId: string,
  statusId: string,
  expectation?: YunxiaoIdentityExpectation
): Promise<YunxiaoWorkitemSummary | undefined> {
  if (workitemId.startsWith('local-')) {
    const status = localTaskStatusById(statusId);
    return localTaskSummary(updateLocalTask(workitemId, { status_name: status.name }));
  }
  if (workitemId.startsWith('mock-')) return;
  const { id, authSnap } = await resolveVerifiedYunxiaoWriteContext(expectation);
  if (id.mode === 'mock') return;
  await yunxiaoFetch(
    'PUT',
    `/oapi/v1/projex/organizations/${encodeURIComponent(id.orgId)}/workitems/${encodeURIComponent(workitemId)}`,
    { status: statusId },
    authSnap
  );
}

export async function postWorkitemComment(
  workitemId: string,
  content: string,
  expectation?: YunxiaoIdentityExpectation
): Promise<unknown> {
  if (workitemId.startsWith('local-') || workitemId.startsWith('mock-')) {
    return { ok: true, mock: true };
  }
  const { id, authSnap } = await resolveVerifiedYunxiaoWriteContext(expectation);
  if (id.mode === 'mock') {
    return { ok: true, mock: true };
  }
  const orgSeg = encodeURIComponent(id.orgId);
  const wiSeg = encodeURIComponent(workitemId);
  try {
    const res = await yunxiaoFetch(
      'POST',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}/comments`,
      { content },
      authSnap
    );
    return res.data;
  } catch (err) {
    // Only fall back to alternate v1 comment route when the primary route is explicitly unsupported (404 / 405).
    // Never auto-retry non-idempotent POST on timeout, connection reset, 5xx, or unknown outcomes.
    const errStatus = (err as { status?: number })?.status;
    if (errStatus !== 404 && errStatus !== 405) {
      throw err;
    }
    try {
      const res2 = await yunxiaoFetch(
        'POST',
        `/oapi/v1/projex/organizations/${orgSeg}/workitems/comment`,
        {
          workitemIdentifier: workitemId,
          content,
          formatType: 'MARKDOWN',
          parentId: '0',
        },
        authSnap
      );
      return res2.data;
    } catch {
      throw err;
    }
  }
}

export interface NormalizedGitRemoteIdentity {
  host: string;
  repoPath: string;
}

export function parseGitRemoteIdentity(rawUrl: string): NormalizedGitRemoteIdentity | null {
  const s = (rawUrl || '').trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const host = u.hostname.toLowerCase();
      let decodedPath = u.pathname;
      try {
        decodedPath = decodeURIComponent(u.pathname);
      } catch {
        // keep raw pathname if malformed percent-encoding
      }
      const repoPath = decodedPath
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .replace(/\.git$/i, '')
        .toLowerCase();
      if (!host || !repoPath) return null;
      return { host, repoPath };
    } catch {
      return null;
    }
  }
  // SCP-style SSH URL: [user@]host:org/repo(.git)
  const scpMatch = s.match(/^(?:[^@\s/]+@)?([a-z0-9.-]+):(.+)$/i);
  if (scpMatch) {
    const host = scpMatch[1].toLowerCase();
    const repoPath = scpMatch[2]
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .toLowerCase();
    if (!host || !repoPath) return null;
    return { host, repoPath };
  }
  return null;
}

export function extractCodeupRepoIdentityFromMrWebUrl(
  webUrl: string
): NormalizedGitRemoteIdentity | null {
  const s = (webUrl || '').trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    let decodedPath = u.pathname;
    try {
      decodedPath = decodeURIComponent(u.pathname);
    } catch {
      // keep raw
    }
    const m = decodedPath.match(/^\/(.+?)\/(?:change|merge_requests)\/\d+(?:\/.*)?$/i);
    if (!m?.[1]) return null;
    const repoPath = m[1]
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .toLowerCase();
    if (!host || !repoPath) return null;
    return { host, repoPath };
  } catch {
    return null;
  }
}

function isOfficialCodeupHost(host: string): boolean {
  const h = (host || '').trim().toLowerCase();
  return h === 'codeup.aliyun.com' || h.endsWith('.codeup.aliyun.com');
}

/**
 * Strictly verifies whether local `origin` URL belongs to the exact Codeup repository
 * where a Change Request was created.
 * - NEVER trusts numeric repo ID string equality without trusted remote URL metadata.
 * - Requires BOTH normalized host AND exact full repository path match (never `.endsWith()`).
 */
export function doesOriginMatchCodeupRepoTarget(input: {
  originUrl: string;
  codeupRepoId: string;
  mrWebUrl?: string;
  trustedRepoUrls?: string[];
  trustedPathWithNamespace?: string;
}): boolean {
  const origin = parseGitRemoteIdentity(input.originUrl);
  if (!origin) return false;

  const expected: NormalizedGitRemoteIdentity[] = [];
  for (const rawUrl of input.trustedRepoUrls || []) {
    const parsed = parseGitRemoteIdentity(rawUrl);
    if (parsed) expected.push(parsed);
  }
  const fromMr = input.mrWebUrl ? extractCodeupRepoIdentityFromMrWebUrl(input.mrWebUrl) : null;
  if (fromMr) expected.push(fromMr);

  const trustedPath = (input.trustedPathWithNamespace || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  if (trustedPath) {
    const hostHint = fromMr?.host || expected[0]?.host || 'codeup.aliyun.com';
    expected.push({ host: hostHint, repoPath: trustedPath });
  }

  if (expected.length > 0) {
    return expected.some(
      (exp) => origin.host === exp.host && origin.repoPath === exp.repoPath
    );
  }

  // Fallback for path-based codeupRepoId ONLY when host is official Codeup AND full path matches exactly
  const rawId = (input.codeupRepoId || '').trim();
  if (rawId.includes('/')) {
    const normTarget = rawId
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .toLowerCase();
    return Boolean(normTarget) && isOfficialCodeupHost(origin.host) && origin.repoPath === normTarget;
  }

  // Numeric repository ID without trusted remote URL proof -> fail closed
  return false;
}

export async function getCodeupRepositoryIdentity(codeupRepoId: string): Promise<{
  urls: string[];
  pathWithNamespace: string;
} | null> {
  const trimmed = (codeupRepoId || '').trim();
  if (!trimmed) return null;
  try {
    const id = await getIdentity();
    if (id.mode === 'mock') return null;
    const { data } = await yunxiaoFetch<Record<string, unknown>>(
      'GET',
      `/oapi/v1/codeup/organizations/${encodeURIComponent(id.orgId)}/repositories/${encodeURIComponent(trimmed)}`
    );
    if (!data || typeof data !== 'object') return null;
    const urls = [
      data.httpUrlToRepo,
      data.http_url_to_repo,
      data.sshUrlToRepo,
      data.ssh_url_to_repo,
      data.webUrl,
      data.web_url,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());
    const pathWithNamespace = String(
      data.pathWithNamespace || data.path_with_namespace || ''
    ).trim();
    if (urls.length === 0 && !pathWithNamespace) return null;
    return { urls, pathWithNamespace };
  } catch {
    return null;
  }
}

export async function createCodeupChangeRequest(
  input: {
    codeupRepoId: string;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description: string;
    workitemId?: string;
  },
  expectation?: YunxiaoIdentityExpectation
): Promise<{ webUrl: string; localId?: number; sourceCommitSha?: string; raw: unknown }> {
  const { id, authSnap } = await resolveVerifiedYunxiaoWriteContext(expectation);
  if (id.mode === 'mock') {
    throw new Error('演示模式无法在 Codeup 创建真实 MR');
  }
  if (!input.codeupRepoId.trim()) {
    throw new Error('当前仓库未填写 Codeup 仓库 ID（或路径），请先在仓库设置中补充');
  }

  const encodedRepo = encodeURIComponent(input.codeupRepoId.trim());
  const body: Record<string, unknown> = {
    sourceBranch: input.sourceBranch,
    targetBranch: input.targetBranch,
    title: input.title,
    description: input.description,
    createFrom: 'WEB',
  };
  if (
    input.workitemId &&
    !input.workitemId.startsWith('local-') &&
    !input.workitemId.startsWith('tc:')
  ) {
    body.workItemIds = [input.workitemId];
  }

  try {
    const { data } = await yunxiaoFetch<Record<string, unknown>>(
      'POST',
      `/oapi/v1/codeup/organizations/${encodeURIComponent(id.orgId)}/repositories/${encodedRepo}/changeRequests`,
      body,
      authSnap
    );
    const rawCommitCandidate =
      data?.sourceCommitId ??
      data?.sourceCommitSha ??
      data?.headCommitId ??
      data?.latestCommitId;
    const sourceCommitSha =
      typeof rawCommitCandidate === 'string' &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rawCommitCandidate.trim())
        ? rawCommitCandidate.trim()
        : undefined;
    return {
      webUrl: String(data?.webUrl || data?.detailUrl || ''),
      localId: typeof data?.localId === 'number' ? data.localId : undefined,
      ...(sourceCommitSha ? { sourceCommitSha } : {}),
      raw: data,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('403') || msg.includes('Forbidden') || msg.includes('权限')) {
      throw new Error(
        `当前云效 Token 未开启「代码管理 → 合并请求」读写权限，无法通过 API 建 MR（你仍可直接使用下方「推送分支」或「本地合并到 develop」）。原始错误：${msg}`
      );
    }
    throw err;
  }
}

const MOCK_BUG_TYPES: YunxiaoWorkitemTypeOption[] = [
  { id: 'mock-bug-type-1', name: '缺陷', categoryId: 'Bug', defaultType: true, enable: true },
];

const MOCK_BUG_FIELDS: YunxiaoWorkitemField[] = [
  {
    id: 'assignedTo',
    name: '负责人',
    type: 'NativeField',
    format: 'user',
    required: true,
    showWhenCreate: true,
    defaultValue: '',
    options: [],
  },
  {
    id: 'verifier',
    name: '验证者',
    type: 'Role',
    format: 'user',
    required: false,
    showWhenCreate: true,
    defaultValue: '',
    options: [],
  },
  {
    id: 'participants',
    name: '参与者',
    type: 'Role',
    format: 'multiUser',
    required: false,
    showWhenCreate: true,
    defaultValue: '',
    options: [],
  },
  {
    id: 'priority',
    name: '优先级',
    type: 'SystemCustomField',
    format: 'list',
    required: true,
    showWhenCreate: true,
    defaultValue: 'mock-prio-mid',
    options: [
      { id: 'mock-prio-urgent', value: '紧急', displayValue: '紧急' },
      { id: 'mock-prio-high', value: '高', displayValue: '高' },
      { id: 'mock-prio-mid', value: '中', displayValue: '中' },
      { id: 'mock-prio-low', value: '低', displayValue: '低' },
    ],
  },
  {
    id: 'seriousLevel',
    name: '严重程度',
    type: 'SystemCustomField',
    format: 'list',
    required: true,
    showWhenCreate: true,
    defaultValue: 'mock-sev-normal',
    options: [
      { id: 'mock-sev-fatal', value: '1-致命', displayValue: '1-致命' },
      { id: 'mock-sev-severe', value: '2-严重', displayValue: '2-严重' },
      { id: 'mock-sev-normal', value: '3-一般', displayValue: '3-一般' },
      { id: 'mock-sev-minor', value: '4-轻微', displayValue: '4-轻微' },
    ],
  },
  {
    id: 'sprint',
    name: '迭代',
    type: 'Application',
    format: 'sprint',
    required: false,
    showWhenCreate: true,
    defaultValue: '',
    options: [],
  },
];

const MOCK_PROJECT_MEMBERS: YunxiaoProjectMember[] = [
  { userId: MOCK_USER.id, userName: MOCK_USER.name, roleName: '测试' },
  { userId: 'mock-dev-1', userName: '林工', roleName: '研发' },
  { userId: 'mock-dev-2', userName: '陈工', roleName: '前端开发' },
];

export async function listProjectBugTypes(projectId: string): Promise<YunxiaoWorkitemTypeOption[]> {
  const id = await getIdentity();
  if (id.mode === 'mock' || projectId.startsWith('mock-')) {
    return MOCK_BUG_TYPES;
  }
  const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
    'GET',
    `/oapi/v1/projex/organizations/${encodeURIComponent(id.orgId)}/projects/${encodeURIComponent(projectId)}/workitemTypes?category=Bug`
  );
  const raw = Array.isArray(data) ? data : [];
  return raw
    .filter((t) => t && t.enable !== false)
    .map((t) => ({
      id: String(t.id || ''),
      name: String(t.name || '缺陷'),
      categoryId: String(t.categoryId || 'Bug'),
      defaultType: Boolean(t.defaultType || t.systemDefault),
      enable: t.enable !== false,
    }))
    .filter((t) => Boolean(t.id))
    .sort((a, b) => Number(Boolean(b.defaultType)) - Number(Boolean(a.defaultType)));
}

export async function listWorkitemTypeFields(
  projectId: string,
  workitemTypeId: string
): Promise<YunxiaoWorkitemField[]> {
  const id = await getIdentity();
  if (id.mode === 'mock' || projectId.startsWith('mock-') || workitemTypeId.startsWith('mock-')) {
    return MOCK_BUG_FIELDS;
  }
  const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
    'GET',
    `/oapi/v1/projex/organizations/${encodeURIComponent(id.orgId)}/projects/${encodeURIComponent(projectId)}/workitemTypes/${encodeURIComponent(workitemTypeId)}/fields`
  );
  const raw = Array.isArray(data) ? data : [];
  return raw
    .map((f) => {
      const rawOpts = Array.isArray(f.options) ? (f.options as Array<Record<string, unknown>>) : [];
      const options: YunxiaoWorkitemFieldOption[] = rawOpts
        .map((o) => ({
          id: String(o?.id ?? o?.value ?? ''),
          value: String(o?.value ?? o?.id ?? ''),
          displayValue: String(o?.displayValue ?? o?.value ?? o?.id ?? ''),
        }))
        .filter((o) => Boolean(o.id));
      return {
        id: String(f.id || ''),
        name: String(f.name || ''),
        type: String(f.type || ''),
        format: String(f.format || ''),
        required: Boolean(f.required ?? f.isRequired),
        showWhenCreate: f.showWhenCreate !== false,
        defaultValue:
          typeof f.defaultValue === 'string'
            ? f.defaultValue
            : typeof f.defaultValue === 'number'
              ? String(f.defaultValue)
              : '',
        options,
      };
    })
    .filter((f) => Boolean(f.id));
}

export async function listProjectMembers(projectId: string): Promise<YunxiaoProjectMember[]> {
  const id = await getIdentity();
  if (id.mode === 'mock' || projectId.startsWith('mock-')) {
    return MOCK_PROJECT_MEMBERS;
  }
  const orgSeg = encodeURIComponent(id.orgId);
  const projSeg = encodeURIComponent(projectId);
  const map = new Map<string, { userName: string; roles: Set<string> }>();
  try {
    const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
      'GET',
      `/oapi/v1/projex/organizations/${orgSeg}/projects/${projSeg}/members`
    );
    if (Array.isArray(data)) {
      for (const m of data) {
        const uid = String(m?.userId || m?.id || '').trim();
        const uname = String(m?.userName || m?.name || '').trim();
        const rname = String(m?.roleName || '').trim();
        if (!uid || !uname) continue;
        const cur = map.get(uid) || { userName: uname, roles: new Set<string>() };
        if (rname) cur.roles.add(rname);
        map.set(uid, cur);
      }
    }
  } catch {
    // fallback to org members below
  }

  if (map.size === 0) {
    try {
      const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
        'GET',
        `/oapi/v1/platform/organizations/${orgSeg}/members?page=1&perPage=100`
      );
      if (Array.isArray(data)) {
        for (const m of data) {
          const uid = String(m?.userId || m?.id || '').trim();
          const uname = String(m?.name || m?.userName || '').trim();
          if (!uid || !uname) continue;
          if (!map.has(uid)) {
            map.set(uid, { userName: uname, roles: new Set<string>() });
          }
        }
      }
    } catch {
      // ignore if org members permission is absent
    }
  }

  if (id.user.id && !map.has(id.user.id)) {
    map.set(id.user.id, { userName: id.user.name || '我', roles: new Set<string>() });
  }

  return Array.from(map.entries())
    .map(([userId, info]) => ({
      userId,
      userName: info.userName,
      roleName: Array.from(info.roles).slice(0, 2).join(' / '),
    }))
    .sort((a, b) => a.userName.localeCompare(b.userName, 'zh-CN'));
}

export async function getProjectBugMeta(projectId: string): Promise<{
  bugTypes: YunxiaoWorkitemTypeOption[];
  defaultBugTypeId: string;
  fields: YunxiaoWorkitemField[];
  fieldsError?: string;
  members: YunxiaoProjectMember[];
  sprints: YunxiaoSprint[];
  profileId: string;
  orgId: string;
  mode: 'live' | 'mock';
}> {
  const id = await getIdentity();
  const [bugTypes, members, sprints] = await Promise.all([
    listProjectBugTypes(projectId),
    listProjectMembers(projectId),
    listSprints(projectId).catch(() => [] as YunxiaoSprint[]),
  ]);
  const defaultBugTypeId = bugTypes.find((t) => t.defaultType)?.id || bugTypes[0]?.id || '';
  let fields: YunxiaoWorkitemField[] = [];
  let fieldsError: string | undefined;
  if (defaultBugTypeId) {
    try {
      fields = await listWorkitemTypeFields(projectId, defaultBugTypeId);
    } catch (err) {
      fieldsError = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    bugTypes,
    defaultBugTypeId,
    fields,
    ...(fieldsError ? { fieldsError } : {}),
    members,
    sprints,
    profileId: id.mode === 'mock' ? 'mock' : id.profileId,
    orgId: id.orgId,
    mode: id.mode,
  };
}

const VALID_RELATION_TYPES = new Set<YunxiaoWorkitemRelationType>([
  'ASSOCIATED',
  'PARENT',
  'SUB',
  'DEPEND_ON',
  'DEPENDED_BY',
]);

export async function searchProjectWorkitemsBrief(
  projectId: string,
  opts?: { category?: string; keyword?: string; limit?: number }
): Promise<{ items: YunxiaoWorkitemBrief[]; mode: 'live' | 'mock'; warning?: string }> {
  const cleanProjectId = projectId.trim();
  const limit = Math.min(50, Math.max(1, Number(opts?.limit) || 30));
  const rawCats = String(opts?.category || 'Bug')
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c === 'Bug' || c === 'Req' || c === 'Task');
  const categories = rawCats.length > 0 ? Array.from(new Set(rawCats)) : ['Bug'];
  const categoryParam = categories.join(',');
  const keyword = String(opts?.keyword || '').trim();

  const id = await getIdentity();
  if (id.mode === 'mock' || !cleanProjectId || cleanProjectId.startsWith('mock-')) {
    const kwLower = keyword.toLowerCase();
    const items: YunxiaoWorkitemBrief[] = MOCK_WORKITEMS.map(toSummary)
      .filter((w) => categories.includes(w.category))
      .filter((w) => {
        if (!kwLower) return true;
        return (
          w.serialNumber.toLowerCase().includes(kwLower) ||
          w.subject.toLowerCase().includes(kwLower)
        );
      })
      .slice(0, limit)
      .map((w) => ({
        id: w.id,
        serialNumber: w.serialNumber,
        subject: w.subject,
        category: w.category,
        workitemTypeName: w.workitemTypeName,
        statusName: w.statusName,
      }));
    return { items, mode: 'mock' };
  }

  const orgSeg = encodeURIComponent(id.orgId);
  const runSearch = async (conditionsObj?: unknown): Promise<YunxiaoWorkitemBrief[]> => {
    const body: Record<string, unknown> = {
      spaceId: cleanProjectId,
      spaceType: 'Project',
      category: categoryParam,
      page: 1,
      perPage: limit,
      orderBy: 'gmtCreate',
      sort: 'desc',
    };
    if (conditionsObj) {
      body.conditions = JSON.stringify(conditionsObj);
    }
    const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
      'POST',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems:search`,
      body
    );
    const list = Array.isArray(data) ? data : [];
    return list
      .map((raw) => {
        const s = normalizeWorkitemSummary(raw, id.user.id);
        return {
          id: s.id,
          serialNumber: s.serialNumber,
          subject: s.subject,
          category: s.category,
          workitemTypeName: s.workitemTypeName,
          statusName: s.statusName,
        };
      })
      .filter((item) => Boolean(item.id));
  };

  if (!keyword) {
    const items = await runSearch();
    return { items: items.slice(0, limit), mode: 'live' };
  }

  const subjectCond = {
    conditionGroups: [
      [
        {
          fieldIdentifier: 'subject',
          operator: 'CONTAINS',
          value: [keyword],
          toValue: null,
          className: 'string',
          format: 'input',
        },
      ],
    ],
  };

  const looksLikeSerial = /^[A-Za-z0-9_-]{2,32}$/.test(keyword) && /\d/.test(keyword);
  const serialCond = looksLikeSerial
    ? {
        conditionGroups: [
          [
            {
              fieldIdentifier: 'serialNumber',
              operator: 'CONTAINS',
              value: [keyword],
              toValue: null,
              className: 'string',
              format: 'input',
            },
          ],
        ],
      }
    : null;

  let serialErr = '';
  let subjectErr = '';
  const [serialHits, subjectHits] = await Promise.all([
    serialCond
      ? runSearch(serialCond).catch((err) => {
          serialErr = err instanceof Error ? err.message : String(err);
          return [] as YunxiaoWorkitemBrief[];
        })
      : Promise.resolve([] as YunxiaoWorkitemBrief[]),
    runSearch(subjectCond).catch((err) => {
      subjectErr = err instanceof Error ? err.message : String(err);
      return [] as YunxiaoWorkitemBrief[];
    }),
  ]);

  if (subjectErr && (!serialCond || serialErr)) {
    throw new Error(subjectErr || serialErr);
  }

  const seen = new Set<string>();
  const merged: YunxiaoWorkitemBrief[] = [];
  for (const item of [...serialHits, ...subjectHits]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
    if (merged.length >= limit) break;
  }
  const partialWarning =
    serialErr && !subjectErr
      ? `按编号检索失败（${serialErr}），当前仅展示标题匹配结果`
      : subjectErr && !serialErr
        ? `按标题检索失败（${subjectErr}），当前仅展示编号匹配结果`
        : undefined;
  return { items: merged, mode: 'live', ...(partialWarning ? { warning: partialWarning } : {}) };
}

export async function createYunxiaoBugWorkitem(input: {
  spaceId: string;
  workitemTypeId: string;
  subject: string;
  description: string;
  assignedTo: string;
  verifier?: string;
  participants?: string[];
  sprint?: string;
  customFieldValues?: Record<string, string>;
  inlineImages?: Array<{ name: string; dataUri: string }>;
  relatedWorkitems?: Array<{
    workitemId: string;
    relationType?: YunxiaoWorkitemRelationType;
    label?: string;
  }>;
  expectedProfileId?: string;
  expectedOrgId?: string;
  expectedUserId?: string;
  requireExpectedIdentity?: boolean;
}): Promise<YunxiaoCreatedBugResult> {
  const spaceId = input.spaceId.trim();
  const workitemTypeId = input.workitemTypeId.trim();
  const subject = input.subject.trim();
  const assignedTo = input.assignedTo.trim();
  if (!spaceId) throw Object.assign(new Error('请选择目标云效项目'), { status: 400 });
  if (!workitemTypeId) throw Object.assign(new Error('请选择缺陷类型'), { status: 400 });
  if (!subject) throw Object.assign(new Error('请填写缺陷标题'), { status: 400 });
  if (!assignedTo) throw Object.assign(new Error('请选择缺陷负责人'), { status: 400 });

  const participants = Array.from(
    new Set(
      (Array.isArray(input.participants) ? input.participants : [])
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter(Boolean)
    )
  );

  const relatedWorkitems: Array<{
    workitemId: string;
    relationType: YunxiaoWorkitemRelationType;
    label?: string;
  }> = [];
  const seenRelations = new Set<string>();
  for (const rel of Array.isArray(input.relatedWorkitems) ? input.relatedWorkitems : []) {
    const wid = typeof rel?.workitemId === 'string' ? rel.workitemId.trim() : '';
    if (!wid || wid.startsWith('local-') || wid.startsWith('tc:')) continue;
    const rawType = rel?.relationType;
    const relationType: YunxiaoWorkitemRelationType =
      rawType && VALID_RELATION_TYPES.has(rawType) ? rawType : 'ASSOCIATED';
    const dedupeKey = `${wid}:${relationType}`;
    if (seenRelations.has(dedupeKey)) continue;
    seenRelations.add(dedupeKey);
    relatedWorkitems.push({
      workitemId: wid,
      relationType,
      label: typeof rel?.label === 'string' && rel.label.trim() ? rel.label.trim() : undefined,
    });
  }

  // Capture & verify a single immutable auth snapshot + user identity before any write or mock branch
  const { id, authSnap } = await resolveVerifiedYunxiaoWriteContext({
    expectedProfileId: input.expectedProfileId,
    expectedOrgId: input.expectedOrgId,
    expectedUserId: input.expectedUserId,
    requireExpectedIdentity: input.requireExpectedIdentity,
  });

  if (id.mode === 'mock' || spaceId.startsWith('mock-')) {
    const shortId = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    const num = Math.floor(100 + Math.random() * 900);
    return {
      id: `mock-bug-${shortId}`,
      serialNumber: `DEMO-BUG-${num}`,
      subject,
      webUrl: `https://devops.aliyun.com/projex/project/${encodeURIComponent(spaceId)}/workitem/mock-bug-${shortId}`,
      spaceId,
      profileId: id.profileId || 'mock',
      orgId: id.orgId || 'mock-org-1',
      mock: true,
      ...(relatedWorkitems.length > 0 ? { linkedCount: relatedWorkitems.length } : {}),
    };
  }

  const inlineImages = Array.isArray(input.inlineImages) ? input.inlineImages : [];
  let finalDescription = input.description || '';
  let formatType: 'MARKDOWN' | 'RICHTEXT' = 'MARKDOWN';

  if (inlineImages.length > 0) {
    const baseHtml = markdownToSimpleYunxiaoHtml(finalDescription);
    const imgHtml = inlineImages
      .map((img) => {
        const safeName = img.name
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
        return `<p><strong>${safeName}</strong></p><p><img src="${img.dataUri}" alt="${safeName}" /></p>`;
      })
      .join('\n');
    finalDescription = `${baseHtml}\n<h3>实测截图</h3>\n${imgHtml}`;
    formatType = 'RICHTEXT';
  }

  const body: Record<string, unknown> = {
    spaceId,
    workitemTypeId,
    subject,
    description: finalDescription,
    formatType,
    assignedTo,
  };
  if (input.verifier?.trim()) {
    body.verifier = input.verifier.trim();
  }
  if (participants.length > 0) {
    body.participants = participants;
  }
  if (input.sprint?.trim()) {
    body.sprint = input.sprint.trim();
  }
  if (input.customFieldValues && Object.keys(input.customFieldValues).length > 0) {
    const cleanedCustom: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.customFieldValues)) {
      if (k && typeof v === 'string' && v.trim() !== '') {
        cleanedCustom[k] = v.trim();
      }
    }
    if (Object.keys(cleanedCustom).length > 0) {
      body.customFieldValues = cleanedCustom;
    }
  }

  const orgSeg = encodeURIComponent(id.orgId);
  const { data } = await yunxiaoFetch<Record<string, unknown>>(
    'POST',
    `/oapi/v1/projex/organizations/${orgSeg}/workitems`,
    body,
    authSnap
  );

  const createdId = String(data?.id || data?.identifier || data?.workitemId || '').trim();
  if (!createdId) {
    throw Object.assign(
      new Error(
        '云效接口已返回成功但未包含新建缺陷 ID，当前结果待确认；请先前往云效项目核查是否已生成，避免重复提单'
      ),
      { status: 502 }
    );
  }

  let serialNumber = String(data?.serialNumber || '').trim();
  if (!serialNumber) {
    try {
      const detailRes = await yunxiaoFetch<Record<string, unknown>>(
        'GET',
        `/oapi/v1/projex/organizations/${orgSeg}/workitems/${encodeURIComponent(createdId)}`,
        undefined,
        authSnap
      );
      serialNumber = String(detailRes.data?.serialNumber || '').trim();
    } catch {
      // non-fatal; created bug id & url are already valid
    }
  }

  // Bind related workitems/bugs non-fatally after creation succeeds using the same auth snapshot
  let linkedCount = 0;
  const relationWarnings: Array<{ workitemId: string; label?: string; error: string }> = [];
  if (relatedWorkitems.length > 0) {
    for (const rel of relatedWorkitems) {
      if (rel.workitemId === createdId || rel.workitemId.startsWith('mock-')) continue;
      try {
        await yunxiaoFetch(
          'POST',
          `/oapi/v1/projex/organizations/${orgSeg}/workitems/${encodeURIComponent(createdId)}/relationRecords`,
          {
            workitemId: rel.workitemId,
            relationType: rel.relationType,
          },
          authSnap
        );
        linkedCount++;
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const isPermErr = /403|Forbidden|权限|Permission/i.test(rawMsg);
        relationWarnings.push({
          workitemId: rel.workitemId,
          label: rel.label,
          error: isPermErr
            ? `缺少权限（请确认云效 Token 已勾选「项目协作 → 工作项相关项：读写」）：${rawMsg}`
            : rawMsg,
        });
      }
    }
  }

  return {
    id: createdId,
    serialNumber: serialNumber || createdId.slice(0, 8),
    subject,
    webUrl: `https://devops.aliyun.com/projex/project/${encodeURIComponent(spaceId)}/workitem/${encodeURIComponent(createdId)}`,
    spaceId,
    profileId: id.profileId,
    orgId: id.orgId,
    ...(linkedCount > 0 ? { linkedCount } : {}),
    ...(relationWarnings.length > 0 ? { relationWarnings } : {}),
  };
}
