import fs from 'node:fs';
import path from 'node:path';
import { readLocalYunxiaoToken, RUN_ASSETS_DIR } from '../config.js';
import {
  getSettings,
  getYunxiaoProfileById,
  listLocalTasks,
  listYunxiaoProfiles,
  saveSettings,
  upsertYunxiaoProfile,
  type YunxiaoProfileRecord,
} from '../db/index.js';
import { MOCK_PROJECTS, MOCK_SPRINTS, MOCK_USER, MOCK_WORKITEMS, toSummary } from './mock.js';
import { parseYunxiaoRichText } from './richtext.js';
import type {
  YunxiaoAttachment,
  YunxiaoComment,
  YunxiaoOrg,
  YunxiaoProject,
  YunxiaoSprint,
  YunxiaoUser,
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
  authOverride?: { token: string; domain: string }
): Promise<{ data: T; headers: Headers }> {
  const { token, domain } = authOverride || resolveYunxiaoAuth();
  if (!token) {
    throw new Error('未配置云效个人访问令牌，请在「设置 → 云效连接」中填写，或配置环境变量 YUNXIAO_TOKEN');
  }

  const res = await fetchSameOriginAuthed(domain, apiPath, {
    method,
    headers: {
      'x-yunxiao-token': token,
      'Content-Type': 'application/json',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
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
    throw new Error(`云效接口错误 (${res.status}): ${msg}`);
  }

  return { data: parsed as T, headers: res.headers };
}

export async function getIdentity(forceRefresh = false): Promise<{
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
  const [userRes, orgsRes] = await Promise.all([
    yunxiaoFetch<YunxiaoUser>('GET', '/oapi/v1/platform/user', undefined, authSnap),
    yunxiaoFetch<YunxiaoOrg[]>('GET', '/oapi/v1/platform/organizations', undefined, authSnap),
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

function parseTimestampMs(val: unknown): number {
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

export async function listWorkitems(
  projectId: string,
  sprintId?: string
): Promise<{
  items: YunxiaoWorkitemSummary[];
  total: number;
  mode: 'live' | 'mock';
  yunxiaoError?: string;
}> {
  const buildLocalItems = (userId: string, userName: string): YunxiaoWorkitemSummary[] =>
    listLocalTasks().map((t) => ({
      id: t.id,
      serialNumber: t.serial_number,
      subject: t.subject,
      category: t.category,
      workitemTypeName: t.category === 'Bug' ? '缺陷' : t.category === 'Req' ? '需求' : '本地任务',
      statusId: 'local',
      statusName: t.status_name,
      assignedToId: userId,
      assignedToName: userName,
      creatorName: userName,
      verifierIds: [],
      verifierNames: [],
      verifierName: '',
      participantIds: [userId],
      participantNames: [userName],
      priority: '中',
      seriousLevel: '',
      createdAt: t.created_at,
      updatedAt: t.created_at,
      isMine: true,
      isLocal: true,
    }));

  let id: Awaited<ReturnType<typeof getIdentity>>;
  try {
    id = await getIdentity();
  } catch (err) {
    const localItems = buildLocalItems('local', '我');
    const errMsg = err instanceof Error ? err.message : String(err);
    if (localItems.length > 0) {
      return {
        items: localItems,
        total: localItems.length,
        mode: 'live',
        yunxiaoError: errMsg,
      };
    }
    throw err;
  }

  const localItems = buildLocalItems(id.user.id, id.user.name);

  if (id.mode === 'mock') {
    const combined = [...localItems, ...MOCK_WORKITEMS.map(toSummary)];
    return { items: combined, total: combined.length, mode: 'mock' };
  }

  if (!projectId) {
    return { items: localItems, total: localItems.length, mode: 'live' };
  }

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

  const fetchPage = async (page: number) =>
    yunxiaoFetch<Array<Record<string, unknown>>>(
      'POST',
      `/oapi/v1/projex/organizations/${encodeURIComponent(id.orgId)}/workitems:search`,
      {
        spaceId: projectId,
        spaceType: 'Project',
        category: 'Req,Bug,Task',
        page,
        perPage: 200,
        ...(conditions ? { conditions } : {}),
      }
    );

  let first: Awaited<ReturnType<typeof fetchPage>>;
  try {
    first = await fetchPage(1);
  } catch (err) {
    if (localItems.length > 0) {
      return {
        items: localItems,
        total: localItems.length,
        mode: 'live',
        yunxiaoError: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
  const rawList = Array.isArray(first.data) ? [...first.data] : [];
  const totalHeader = Number(first.headers.get('x-total') || rawList.length);

  const MAX_PAGES = 5;
  for (let page = 2; page <= MAX_PAGES && rawList.length < totalHeader; page++) {
    try {
      const next = await fetchPage(page);
      if (!Array.isArray(next.data) || next.data.length === 0) break;
      rawList.push(...next.data);
      if (next.data.length < 200) break;
    } catch {
      break;
    }
  }

  const items = [
    ...localItems,
    ...rawList.map((r) => normalizeWorkitemSummary(r, id.user.id)),
  ];

  return { items, total: totalHeader + localItems.length, mode: 'live' };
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

export async function getWorkitemDetail(workitemId: string): Promise<YunxiaoWorkitemDetail> {
  // 1. Check local manual tasks
  if (workitemId.startsWith('local-')) {
    const local = listLocalTasks().find((t) => t.id === workitemId);
    if (!local) throw new Error('本地任务不存在');
    return {
      id: local.id,
      serialNumber: local.serial_number,
      subject: local.subject,
      category: local.category,
      workitemTypeName: local.category === 'Bug' ? '缺陷' : local.category === 'Req' ? '需求' : '本地任务',
      statusId: 'local',
      statusName: local.status_name,
      assignedToName: '我',
      creatorName: '我',
      verifierIds: [],
      verifierNames: [],
      verifierName: '',
      participantIds: [],
      participantNames: [],
      priority: '中',
      seriousLevel: '',
      createdAt: local.created_at,
      updatedAt: local.created_at,
      isMine: true,
      isLocal: true,
      descriptionMarkdown: local.description,
      images: [],
      comments: [],
      attachments: [],
      workflowStatuses: [],
    };
  }

  // 2. Check mock tasks
  const id = await getIdentity();
  if (id.mode === 'mock' || workitemId.startsWith('mock-')) {
    const found = MOCK_WORKITEMS.find((m) => m.id === workitemId);
    if (!found) throw new Error('演示任务不存在');
    return found;
  }

  // 3. Real Yunxiao API
  const orgSeg = encodeURIComponent(id.orgId);
  const wiSeg = encodeURIComponent(workitemId);
  const [detailRes, commentsRes, attachmentsRes] = await Promise.all([
    yunxiaoFetch<Record<string, unknown>>(
      'GET',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}`
    ),
    yunxiaoFetch<Array<Record<string, unknown>>>(
      'GET',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}/comments`
    ).catch(() => ({ data: [] as Array<Record<string, unknown>> })),
    yunxiaoFetch<Array<Record<string, unknown>>>(
      'GET',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}/attachments`
    ).catch(() => ({ data: [] as Array<Record<string, unknown>> })),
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
        createdAt: Number(c.createTime || c.gmtCreate || 0),
        images: parsed.images,
      };
    }
  );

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
    attachments,
    workflowStatuses,
  };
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

export async function getWorkitemFileMeta(
  workitemId: string,
  fileId: string,
  forceRefresh = false
): Promise<{ name: string; suffix: string; size?: number; url: string }> {
  const id = await getIdentity();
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
    { token: auth.token, domain: auth.domain }
  );

  if (!data?.url) {
    throw new Error('未获取到文件下载链接');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(data.url);
  } catch {
    throw new Error('云效返回的文件链接无效');
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error('云效返回了不支持的文件链接协议');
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
  options?: { range?: string; signal?: AbortSignal }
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

  const fetchFromMeta = async (forceRefresh: boolean) => {
    const meta = await getWorkitemFileMeta(workitemId, fileId, forceRefresh);
    const headers: Record<string, string> = {};
    if (cleanRange) headers.Range = cleanRange;
    const response = await fetch(meta.url, {
      headers,
      signal: options?.signal,
    });
    return { meta, response };
  };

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
}

export async function downloadWorkitemFile(
  workitemId: string,
  fileId: string
): Promise<{ buffer: Buffer; contentType: string; fileName: string }> {
  const meta = await getWorkitemFileMeta(workitemId, fileId, false);

  const MAX_REMOTE_FILE_BYTES = 25 * 1024 * 1024;
  const binRes = await fetch(meta.url, { signal: AbortSignal.timeout(30_000) });
  if (!binRes.ok) {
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
  const dir = path.join(RUN_ASSETS_DIR, runId, 'images');
  fs.mkdirSync(dir, { recursive: true });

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
      const outPath = path.join(dir, safeName);
      fs.writeFileSync(outPath, downloaded.buffer);
      savedPaths.push(outPath);
      downloadedFileIds.push(fileId);
    } catch {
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

export async function updateWorkitemStatus(workitemId: string, statusId: string): Promise<void> {
  const id = await getIdentity();
  if (id.mode === 'mock' || workitemId.startsWith('local-')) return;
  await yunxiaoFetch(
    'PUT',
    `/oapi/v1/projex/organizations/${encodeURIComponent(id.orgId)}/workitems/${encodeURIComponent(workitemId)}`,
    { status: statusId }
  );
}

export async function postWorkitemComment(workitemId: string, content: string): Promise<unknown> {
  const id = await getIdentity();
  if (id.mode === 'mock' || workitemId.startsWith('local-')) {
    return { ok: true, mock: true };
  }
  const orgSeg = encodeURIComponent(id.orgId);
  const wiSeg = encodeURIComponent(workitemId);
  try {
    const res = await yunxiaoFetch(
      'POST',
      `/oapi/v1/projex/organizations/${orgSeg}/workitems/${wiSeg}/comments`,
      { content }
    );
    return res.data;
  } catch (err) {
    // Fallback to alternate v1 comment route format if needed
    try {
      const res2 = await yunxiaoFetch(
        'POST',
        `/oapi/v1/projex/organizations/${orgSeg}/workitems/comment`,
        {
          workitemIdentifier: workitemId,
          content,
          formatType: 'MARKDOWN',
          parentId: '0',
        }
      );
      return res2.data;
    } catch {
      throw err;
    }
  }
}

export async function createCodeupChangeRequest(input: {
  codeupRepoId: string;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
  workitemId?: string;
}): Promise<{ webUrl: string; localId?: number; raw: unknown }> {
  const id = await getIdentity();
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
      body
    );
    return {
      webUrl: String(data?.webUrl || data?.detailUrl || ''),
      localId: typeof data?.localId === 'number' ? data.localId : undefined,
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
