import { getIdentity, yunxiaoFetch } from './client.js';
import { parseYunxiaoRichText } from './richtext.js';
import type {
  YunxiaoImageRef,
  YunxiaoTestDirectory,
  YunxiaoTestRepo,
  YunxiaoTestcaseDetail,
  YunxiaoTestcaseLabel,
  YunxiaoTestcaseStep,
  YunxiaoTestcaseSummary,
  YunxiaoWorkitemDetail,
} from './types.js';

const TESTCASE_WORKITEM_PREFIX = 'tc:';
const TESTCASE_CODE_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

export function buildTestcaseWebUrl(
  testRepoId: string,
  testcaseId?: string,
  directoryId?: string
): string {
  if (!testRepoId || testRepoId.startsWith('mock-')) {
    return 'https://devops.aliyun.com/testhub/repo';
  }
  const base = `https://devops.aliyun.com/testhub/repo/${encodeURIComponent(testRepoId)}/case`;
  const hashParts: string[] = [];
  if (directoryId) {
    hashParts.push(`selectedTreeIdentifier=${encodeURIComponent(directoryId)}`);
  }
  if (testcaseId) {
    hashParts.push(`openWorkitemIdentifier=${encodeURIComponent(testcaseId)}`);
  }
  return hashParts.length > 0 ? `${base}#${hashParts.join('&')}` : base;
}

export function buildTestcaseWorkitemId(testRepoId: string, testcaseId: string): string {
  return `${TESTCASE_WORKITEM_PREFIX}${testRepoId}:${testcaseId}`;
}

export function parseTestcaseWorkitemId(
  workitemId: string
): { testRepoId: string; testcaseId: string } | null {
  if (!workitemId || !workitemId.startsWith(TESTCASE_WORKITEM_PREFIX)) return null;
  const rest = workitemId.slice(TESTCASE_WORKITEM_PREFIX.length);
  const idx = rest.indexOf(':');
  if (idx <= 0 || idx >= rest.length - 1) return null;
  const testRepoId = rest.slice(0, idx).trim();
  const testcaseId = rest.slice(idx + 1).trim();
  if (!testRepoId || !testcaseId) return null;
  return { testRepoId, testcaseId };
}

export function isTestcaseWorkitemId(workitemId: string): boolean {
  return parseTestcaseWorkitemId(workitemId) !== null;
}

const MOCK_TEST_REPOS: YunxiaoTestRepo[] = [
  {
    id: 'mock-repo-1',
    name: '示例产品测试用例库',
    description: '本地演示用例库（配置云效 Token 后可读取真实 Testhub 用例库）',
    scope: 'public',
    createdAt: Date.now() - 86_400_000 * 30,
  },
];

const MOCK_TEST_DIRS: YunxiaoTestDirectory[] = [
  { id: 'mock-dir-root', name: '全部用例', parentId: null },
  { id: 'mock-dir-web', name: '用户端通用功能', parentId: 'mock-dir-root' },
  { id: 'mock-dir-admin', name: '管理端通用功能', parentId: 'mock-dir-root' },
];

const MOCK_TESTCASES: YunxiaoTestcaseDetail[] = [
  {
    id: 'mock-tc-1',
    workitemId: 'tc:mock-repo-1:mock-tc-1',
    testRepoId: 'mock-repo-1',
    testRepoName: '示例产品测试用例库',
    customCode: 'DEMO-TC-01',
    subject: '【保存校验】未选择模型时点击 Save 应拦截并提示必填',
    directoryId: 'mock-dir-admin',
    directoryName: '管理端通用功能',
    assignedToId: 'mock-user-1',
    assignedToName: 'Alex',
    priority: 'P1',
    caseType: '功能测试',
    labels: [{ id: 'lbl-1', name: '反向', color: '#F98E1B' }],
    createdAt: Date.now() - 86_400_000 * 3,
    updatedAt: Date.now() - 86_400_000,
    isMine: true,
    webUrl: 'https://devops.aliyun.com/testhub/repo',
    preConditionMarkdown: '已进入管理端配置页面，开启功能开关，模型下拉框为空。',
    stepsMode: 'TEXT',
    stepContentMarkdown: '1. 其他字段按默认值填写完整\n2. 不选择模型，直接点击底部 Save 按钮',
    expectedResultMarkdown: '1. 表单提交被拦截，未发起保存请求\n2. 模型输入框高亮红框并显示必填提示文案',
    steps: [],
    images: [],
    descriptionMarkdown: '',
  },
];

function extractTestcaseCustomField(
  fields: Array<Record<string, unknown>> | null | undefined,
  fieldIdMatch: string,
  nameRegex: RegExp
): string {
  if (!Array.isArray(fields)) return '';
  const hit = fields.find((f) => {
    const fid = String(f.fieldId || '').trim();
    const fname = String(f.fieldName || '').trim();
    return fid === fieldIdMatch || nameRegex.test(fname);
  });
  if (!hit || !Array.isArray(hit.values)) return '';
  return (hit.values as Array<{ displayValue?: string; name?: string; value?: string }>)
    .map((v) => String(v?.displayValue || v?.name || v?.value || '').trim())
    .filter(Boolean)
    .join('、');
}

function parseRichOrPlain(
  raw: unknown,
  format: unknown,
  workitemId: string
): { markdown: string; images: YunxiaoImageRef[] } {
  const str = typeof raw === 'string' ? raw : '';
  if (!str.trim()) return { markdown: '', images: [] };
  const hasHtml = /<[a-z!/][^>]*>/i.test(str);
  const fmt = String(format || '').toUpperCase();
  if (hasHtml || (fmt === 'RICHTEXT' && /&(?:lt|gt|amp|nbsp|quot);/i.test(str))) {
    const parsed = parseYunxiaoRichText(str, workitemId);
    return { markdown: parsed.markdown.trim(), images: parsed.images };
  }
  return { markdown: str.replace(/\r\n/g, '\n').trim(), images: [] };
}

export function parseTesthubSteps(
  rawSteps: unknown,
  workitemId: string
): {
  stepsMode: 'TEXT' | 'STEP';
  stepContentMarkdown: string;
  expectedResultMarkdown: string;
  steps: YunxiaoTestcaseStep[];
  images: YunxiaoImageRef[];
} {
  if (!rawSteps || typeof rawSteps !== 'object' || Array.isArray(rawSteps)) {
    return {
      stepsMode: 'TEXT',
      stepContentMarkdown: '',
      expectedResultMarkdown: '',
      steps: [],
      images: [],
    };
  }
  const obj = rawSteps as Record<string, unknown>;
  const contentType = String(obj.contentType || 'TEXT').toUpperCase();
  const images: YunxiaoImageRef[] = [];

  const isTableLike =
    Array.isArray(obj.content) &&
    (contentType === 'TABLE' || contentType === 'STEP' || obj.content.length > 0);

  if (isTableLike && Array.isArray(obj.content)) {
    const steps: YunxiaoTestcaseStep[] = [];
    let idx = 0;
    for (const row of obj.content) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const stepRes = parseRichOrPlain(
        r.step ?? r.stepContent ?? r.content ?? '',
        r.stepFormat ?? obj.stepContentFormat,
        workitemId
      );
      const expRes = parseRichOrPlain(
        r.expected ?? r.expectedResult ?? r.expect ?? '',
        r.expectedFormat ?? obj.expectedResultFormat,
        workitemId
      );
      images.push(...stepRes.images, ...expRes.images);
      if (stepRes.markdown || expRes.markdown) {
        idx++;
        steps.push({ index: idx, step: stepRes.markdown, expected: expRes.markdown });
      }
    }
    if (steps.length > 0 || (!obj.stepContent && !obj.expectedResult)) {
      return {
        stepsMode: 'STEP',
        stepContentMarkdown: steps.map((s) => `${s.index}. ${s.step}`).join('\n'),
        expectedResultMarkdown: steps.map((s) => `${s.index}. ${s.expected}`).join('\n'),
        steps,
        images,
      };
    }
  }

  const stepRes = parseRichOrPlain(obj.stepContent, obj.stepContentFormat, workitemId);
  const expRes = parseRichOrPlain(obj.expectedResult, obj.expectedResultFormat, workitemId);
  images.push(...stepRes.images, ...expRes.images);
  return {
    stepsMode: 'TEXT',
    stepContentMarkdown: stepRes.markdown,
    expectedResultMarkdown: expRes.markdown,
    steps: [],
    images,
  };
}

export function buildTestcaseDescriptionMarkdown(tc: {
  preConditionMarkdown: string;
  stepsMode: 'TEXT' | 'STEP';
  stepContentMarkdown: string;
  expectedResultMarkdown: string;
  steps: YunxiaoTestcaseStep[];
}): string {
  const parts: string[] = [];
  if (tc.preConditionMarkdown.trim()) {
    parts.push(`### 前置条件\n${tc.preConditionMarkdown.trim()}`);
  }
  if (tc.stepsMode === 'STEP' && tc.steps.length > 0) {
    const rows = tc.steps.map(
      (s) =>
        `#### 步骤 ${s.index}\n- **操作步骤**：${s.step || '（无）'}\n- **预期结果**：${s.expected || '（无）'}`
    );
    parts.push(`### 测试步骤与预期结果\n${rows.join('\n\n')}`);
  } else {
    if (tc.stepContentMarkdown.trim()) {
      parts.push(`### 测试步骤\n${tc.stepContentMarkdown.trim()}`);
    }
    if (tc.expectedResultMarkdown.trim()) {
      parts.push(`### 预期结果\n${tc.expectedResultMarkdown.trim()}`);
    }
  }
  return parts.join('\n\n');
}

export function buildTestcaseSearchConditions(
  keyword?: string,
  assignedToId?: string
): string | undefined {
  const kw = (keyword || '').trim();
  const mineCond = assignedToId
    ? {
        fieldIdentifier: 'assignedTo',
        operator: 'CONTAINS',
        value: [assignedToId],
        toValue: null,
        className: 'user',
        format: 'list',
      }
    : null;

  if (!kw && !mineCond) return undefined;

  const groups: Array<Array<Record<string, unknown>>> = [];
  if (kw) {
    const subjectCond = {
      fieldIdentifier: 'subject',
      operator: 'CONTAINS',
      value: [kw],
      toValue: null,
      className: 'string',
      format: 'input',
    };
    groups.push(mineCond ? [subjectCond, mineCond] : [subjectCond]);
    // Yunxiao Testhub rejects `serialNumber` condition unless keyword matches exact code pattern (e.g. JSTC-4230)
    if (TESTCASE_CODE_RE.test(kw)) {
      const codeCond = {
        fieldIdentifier: 'serialNumber',
        operator: 'CONTAINS',
        value: [kw],
        toValue: null,
        className: 'string',
        format: 'input',
      };
      groups.push(mineCond ? [codeCond, mineCond] : [codeCond]);
    }
  } else if (mineCond) {
    groups.push([mineCond]);
  }

  return JSON.stringify({ conditionGroups: groups });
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

function normalizeTestcaseSummary(
  raw: Record<string, unknown>,
  testRepoId: string,
  currentUserId: string
): YunxiaoTestcaseSummary {
  const idStr = String(raw.id || raw.identifier || '');
  const directory = raw.directory as { id?: string; name?: string } | null | undefined;
  const assignedTo = raw.assignedTo as { id?: string; name?: string } | null | undefined;
  const customFieldValues = raw.customFieldValues as Array<Record<string, unknown>> | null | undefined;
  const rawLabels = Array.isArray(raw.labels)
    ? (raw.labels as Array<{ id?: string; name?: string; color?: string }>)
    : [];

  const labels: YunxiaoTestcaseLabel[] = rawLabels
    .map((l) => ({
      id: String(l?.id || ''),
      name: String(l?.name || '').trim(),
      color: typeof l?.color === 'string' ? l.color : undefined,
    }))
    .filter((l) => l.name);

  const assignedToId = assignedTo?.id ? String(assignedTo.id) : undefined;
  const priority =
    extractTestcaseCustomField(customFieldValues, 'tc.priority', /优先级|priority/i) || '-';
  const caseType =
    extractTestcaseCustomField(customFieldValues, 'tc.type', /^类型$|用例类型|type/i) || '测试用例';

  const directoryId = directory?.id ? String(directory.id) : '';
  return {
    id: idStr,
    workitemId: buildTestcaseWorkitemId(testRepoId, idStr),
    testRepoId,
    customCode: String(raw.customCode || raw.serialNumber || idStr.slice(0, 8)),
    subject: String(raw.subject || '(无标题)'),
    directoryId,
    directoryName: directory?.name ? String(directory.name) : '',
    assignedToId,
    assignedToName: String(assignedTo?.name || '未分配'),
    priority,
    caseType,
    labels,
    createdAt: parseTimestampMs(raw.gmtCreate) || parseTimestampMs(raw.createTime),
    updatedAt:
      parseTimestampMs(raw.gmtModified) ||
      parseTimestampMs(raw.updateTime) ||
      parseTimestampMs(raw.gmtCreate) ||
      parseTimestampMs(raw.createTime),
    isMine: Boolean(currentUserId) && assignedToId === currentUserId,
    webUrl: buildTestcaseWebUrl(testRepoId, idStr, directoryId),
  };
}

export async function listTestRepos(): Promise<{ repos: YunxiaoTestRepo[]; mode: 'live' | 'mock' }> {
  const id = await getIdentity();
  if (id.mode === 'mock') {
    return { repos: MOCK_TEST_REPOS, mode: 'mock' };
  }
  const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
    'GET',
    `/oapi/v1/testhub/organizations/${encodeURIComponent(id.orgId)}/testRepo/list?page=1&perPage=100`
  );
  const repos: YunxiaoTestRepo[] = (Array.isArray(data) ? data : [])
    .map((r) => ({
      id: String(r.testRepoIdentifier || r.id || ''),
      name: String(r.name || r.title || '(未命名用例库)'),
      description: String(r.description || ''),
      scope: String(r.scope || ''),
      createdAt: Number(r.gmtCreate || 0),
    }))
    .filter((r) => Boolean(r.id));
  return { repos, mode: 'live' };
}

export async function listTestDirectories(
  testRepoId: string
): Promise<{ directories: YunxiaoTestDirectory[]; mode: 'live' | 'mock' }> {
  const id = await getIdentity();
  if (id.mode === 'mock' || testRepoId.startsWith('mock-')) {
    return { directories: MOCK_TEST_DIRS, mode: 'mock' };
  }
  const { data } = await yunxiaoFetch<Array<Record<string, unknown>>>(
    'GET',
    `/oapi/v1/testhub/organizations/${encodeURIComponent(id.orgId)}/testRepos/${encodeURIComponent(testRepoId)}/directories`
  );
  const directories: YunxiaoTestDirectory[] = (Array.isArray(data) ? data : [])
    .map((d) => ({
      id: String(d.id || d.identifier || ''),
      name: String(d.name || ''),
      parentId:
        typeof d.parentId === 'string' && d.parentId.trim()
          ? d.parentId.trim()
          : typeof d.parentIdentifier === 'string' && d.parentIdentifier.trim()
            ? d.parentIdentifier.trim()
            : null,
    }))
    .filter((d) => Boolean(d.id));
  return { directories, mode: 'live' };
}

export async function searchTestcases(
  testRepoId: string,
  opts: {
    directoryId?: string;
    keyword?: string;
    onlyMine?: boolean;
    page?: number;
    perPage?: number;
  } = {}
): Promise<{
  items: YunxiaoTestcaseSummary[];
  total: number;
  page: number;
  perPage: number;
  mode: 'live' | 'mock';
}> {
  const page = Math.max(1, Math.floor(opts.page || 1));
  const perPage = Math.min(100, Math.max(1, Math.floor(opts.perPage || 50)));
  const id = await getIdentity();

  if (id.mode === 'mock' || testRepoId.startsWith('mock-')) {
    const kw = (opts.keyword || '').trim().toLowerCase();
    const filtered = MOCK_TESTCASES.filter((tc) => {
      if (opts.directoryId && opts.directoryId !== 'mock-dir-root' && tc.directoryId !== opts.directoryId) {
        return false;
      }
      if (opts.onlyMine && !tc.isMine) return false;
      if (kw && !`${tc.customCode} ${tc.subject}`.toLowerCase().includes(kw)) return false;
      return true;
    });
    return {
      items: filtered.slice((page - 1) * perPage, page * perPage),
      total: filtered.length,
      page,
      perPage,
      mode: 'mock',
    };
  }

  const conditions = buildTestcaseSearchConditions(
    opts.keyword,
    opts.onlyMine ? id.user.id : undefined
  );
  const body: Record<string, unknown> = {
    page,
    perPage,
    orderBy: 'gmtCreate',
    sort: 'desc',
  };
  if (opts.directoryId && opts.directoryId.trim()) {
    body.directoryId = opts.directoryId.trim();
  }
  if (conditions) {
    body.conditions = conditions;
  }

  const { data, headers } = await yunxiaoFetch<Array<Record<string, unknown>>>(
    'POST',
    `/oapi/v1/testhub/organizations/${encodeURIComponent(id.orgId)}/testRepos/${encodeURIComponent(testRepoId)}/testcases:search`,
    body
  );
  const rawList = Array.isArray(data) ? data : [];
  const totalHeader = Number(headers.get('x-total') || rawList.length);
  const items = rawList.map((r) => normalizeTestcaseSummary(r, testRepoId, id.user.id));

  return {
    items,
    total: Number.isFinite(totalHeader) ? totalHeader : items.length,
    page,
    perPage,
    mode: 'live',
  };
}

export async function getTestcaseDetail(
  testRepoId: string,
  testcaseId: string
): Promise<YunxiaoTestcaseDetail> {
  const id = await getIdentity();
  if (testRepoId.startsWith('mock-')) {
    const found = MOCK_TESTCASES.find((t) => t.id === testcaseId);
    if (!found) {
      throw Object.assign(new Error(`未找到演示测试用例：${testcaseId}`), { status: 404 });
    }
    return {
      ...found,
      descriptionMarkdown: buildTestcaseDescriptionMarkdown(found),
    };
  }
  if (id.mode === 'mock') {
    throw Object.assign(
      new Error('当前处于离线演示模式或未配置云效 Token，无法读取真实云效测试用例'),
      { status: 400 }
    );
  }

  const { data } = await yunxiaoFetch<Record<string, unknown>>(
    'GET',
    `/oapi/v1/testhub/organizations/${encodeURIComponent(id.orgId)}/testRepos/${encodeURIComponent(testRepoId)}/testcases/${encodeURIComponent(testcaseId)}`
  );
  const raw = data || {};
  const summary = normalizeTestcaseSummary(raw, testRepoId, id.user.id);
  const testRepoObj = raw.testRepo as { id?: string; name?: string } | null | undefined;
  const preRes = parseRichOrPlain(raw.preCondition, raw.preConditionFormat, summary.workitemId);
  const stepsRes = parseTesthubSteps(raw.testSteps, summary.workitemId);

  const imgMap = new Map<string, YunxiaoImageRef>();
  for (const img of [...preRes.images, ...stepsRes.images]) {
    if (!imgMap.has(img.fileId)) imgMap.set(img.fileId, img);
  }

  const detail: YunxiaoTestcaseDetail = {
    ...summary,
    testRepoName: testRepoObj?.name ? String(testRepoObj.name) : undefined,
    preConditionMarkdown: preRes.markdown,
    stepsMode: stepsRes.stepsMode,
    stepContentMarkdown: stepsRes.stepContentMarkdown,
    expectedResultMarkdown: stepsRes.expectedResultMarkdown,
    steps: stepsRes.steps,
    images: Array.from(imgMap.values()),
    descriptionMarkdown: '',
  };
  detail.descriptionMarkdown = buildTestcaseDescriptionMarkdown(detail);
  return detail;
}

export function testcaseDetailToWorkitemDetail(tc: YunxiaoTestcaseDetail): YunxiaoWorkitemDetail {
  return {
    id: tc.workitemId,
    serialNumber: tc.customCode,
    subject: tc.subject,
    category: 'TestCase',
    workitemTypeName: tc.caseType || '测试用例',
    statusId: 'testhub-readonly',
    statusName: tc.directoryName || '测试用例',
    assignedToId: tc.assignedToId,
    assignedToName: tc.assignedToName,
    creatorName: tc.assignedToName,
    verifierIds: [],
    verifierNames: [],
    verifierName: '',
    participantIds: [],
    participantNames: [],
    priority: tc.priority,
    seriousLevel: '',
    createdAt: tc.createdAt,
    updatedAt: tc.updatedAt,
    isMine: tc.isMine,
    webUrl: tc.webUrl,
    descriptionMarkdown: tc.descriptionMarkdown,
    images: tc.images,
    comments: [],
    attachments: [],
    workflowStatuses: [],
    isTestcase: true,
    testRepoId: tc.testRepoId,
    testRepoName: tc.testRepoName,
    directoryId: tc.directoryId,
    directoryName: tc.directoryName,
    testcaseType: tc.caseType,
    testcaseLabels: tc.labels,
    preConditionMarkdown: tc.preConditionMarkdown,
    stepsMode: tc.stepsMode,
    stepContentMarkdown: tc.stepContentMarkdown,
    expectedResultMarkdown: tc.expectedResultMarkdown,
    testcaseSteps: tc.steps,
  };
}
