import crypto from 'node:crypto';
import { Router } from 'express';
import {
  DEFAULT_REVIEW_PROMPT_PRESETS,
  DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS,
  maskSecret,
  parseQuickPromptPresets,
  readLocalYunxiaoToken,
  sanitizeQuickPromptPresets,
} from '../config.js';
import {
  deleteTestEnvProfile,
  deleteYunxiaoProfile,
  getSettings,
  getTestEnvProfileById,
  getYunxiaoProfileById,
  listTestEnvProfiles,
  listYunxiaoProfiles,
  saveSettings,
  updateYunxiaoProfilePartial,
  upsertTestEnvProfile,
  upsertYunxiaoProfile,
  type YunxiaoProfileRecord,
} from '../db/index.js';
import {
  launchDebuggingChrome,
  normalizeCdpPort,
  normalizeTestAuthType,
  normalizeTestBrowserMode,
  normalizeTestEnvUrl,
  parseStorageEntries,
  probeCdpPort,
  sanitizeStorageEntriesInput,
  toSafeTestEnvProfile,
} from '../testing/service.js';
import { detectAvailableClis } from '../runners/detect.js';
import { validateOptionalCliArg } from '../runners/context-sync.js';
import { getRunnerModelsCatalog } from '../runners/models.js';
import {
  cleanupOrphanMergeWorktreesForStorage,
  cleanupStorage,
  getStorageOverview,
  removeStorageWorktree,
  StorageActionError,
} from '../storage/service.js';
import { assertUpdateIdle } from '../updater/service.js';
import {
  clearYunxiaoCache,
  ensureDefaultYunxiaoProfile,
  isDefaultYunxiaoOrigin,
  parseYunxiaoUrl,
  resolveYunxiaoAuth,
  testYunxiaoConnection,
} from '../yunxiao/client.js';

export const settingsRouter = Router();

function assertSafeYunxiaoDomain(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('云效服务域名格式无效，请填写以 https:// 开头的合法地址');
  }
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('云效服务域名仅允许 https:// 地址（或本地 localhost 调试地址）');
  }
  return clean;
}

function getOriginSafe(urlStr: string): string {
  try {
    return new URL(urlStr).origin.toLowerCase();
  } catch {
    return '';
  }
}

function toSafeProfile(p: YunxiaoProfileRecord, activeProfileId: string) {
  const local =
    !p.token.trim() &&
    p.id === 'default-local' &&
    isDefaultYunxiaoOrigin(p.domain || 'https://openapi-rdc.aliyuncs.com')
      ? readLocalYunxiaoToken()
      : null;
  const effectiveToken = p.token.trim() || local?.token || '';
  return {
    id: p.id,
    name: p.name,
    domain: p.domain,
    org_id: p.org_id,
    project_id: p.project_id,
    sprint_id: p.sprint_id,
    has_token: Boolean(effectiveToken),
    token_masked: maskSecret(effectiveToken),
    token_source: p.token.trim() ? 'saved' : local?.source || 'none',
    is_active: p.id === activeProfileId,
    updated_at: p.updated_at,
  };
}

settingsRouter.get('/', async (_req, res, next) => {
  try {
    const profiles = ensureDefaultYunxiaoProfile();
    const settings = getSettings();
    const auth = resolveYunxiaoAuth();
    const clis = await detectAvailableClis();
    const availableCliIds = clis.filter((c) => c.available).map((c) => c.id);
    const effectiveDefaultRunner =
      availableCliIds.includes(settings.default_runner) || availableCliIds.length === 0
        ? settings.default_runner
        : availableCliIds[0];

    res.json({
      settings: {
        active_yunxiao_profile_id: auth.profileId,
        yunxiao_domain: auth.domain,
        yunxiao_org_id: auth.orgId,
        yunxiao_project_id: auth.projectId,
        yunxiao_sprint_id: auth.sprintId,
        yunxiao_use_mock: settings.yunxiao_use_mock === 'true',
        has_yunxiao_token: Boolean(auth.token),
        yunxiao_token_source: auth.source,
        yunxiao_token_masked: maskSecret(auth.token),
        default_runner: effectiveDefaultRunner,
        default_permission_mode: settings.default_permission_mode,
        last_used_repo_id: settings.last_used_repo_id,
        last_used_test_env_id: settings.last_used_test_env_id,
        last_used_runner: settings.last_used_runner,
        last_used_model: settings.last_used_model,
        last_used_effort: settings.last_used_effort,
        last_used_permission_mode: settings.last_used_permission_mode,
        agy_model: settings.agy_model,
        codex_model: settings.codex_model,
        claude_model: settings.claude_model,
        pi_provider: settings.pi_provider,
        pi_model: settings.pi_model,
        openai_base_url: settings.openai_base_url,
        has_openai_key: Boolean(settings.openai_api_key.trim()),
        openai_api_key_masked: maskSecret(settings.openai_api_key.trim()),
        openai_model: settings.openai_model,
        quick_prompt_presets: parseQuickPromptPresets(settings.quick_prompt_presets),
        testcase_quick_prompt_presets: parseQuickPromptPresets(
          settings.testcase_quick_prompt_presets,
          DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS
        ),
        review_prompt_presets: parseQuickPromptPresets(
          settings.review_prompt_presets,
          DEFAULT_REVIEW_PROMPT_PRESETS
        ),
      },
      yunxiaoProfiles: profiles.map((p) => toSafeProfile(p, auth.profileId)),
      testEnvProfiles: listTestEnvProfiles().map((env) => toSafeTestEnvProfile(env)),
      clis,
    });
  } catch (err) {
    next(err);
  }
});

settingsRouter.post('/yunxiao-profiles', (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const rawDomain =
    (typeof body.domain === 'string' ? body.domain.trim() : '') ||
    'https://openapi-rdc.aliyuncs.com';
  let domain = rawDomain;
  try {
    domain = assertSafeYunxiaoDomain(rawDomain);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    return;
  }
  const orgId = typeof body.org_id === 'string' ? body.org_id.trim() : '';
  const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
  const clearToken = body.clear_token === true;
  const activate = body.activate !== false;

  if (!name) {
    res.status(400).json({ error: '请填写公司/云效主体名称' });
    return;
  }

  const existing = id ? getYunxiaoProfileById(id) : undefined;
  // Prevent silently forwarding an existing saved token to a different origin
  if (
    existing &&
    !rawToken &&
    !clearToken &&
    getOriginSafe(domain) !== getOriginSafe(existing.domain || 'https://openapi-rdc.aliyuncs.com')
  ) {
    res.status(400).json({ error: '修改云效服务域名时请重新输入个人访问令牌（Token），防止旧令牌误发往新域名' });
    return;
  }

  const nextToken = clearToken ? '' : rawToken || existing?.token || '';
  const localFallbackAllowed =
    existing?.id === 'default-local' &&
    isDefaultYunxiaoOrigin(domain) &&
    Boolean(readLocalYunxiaoToken()?.token);
  if (!nextToken && !localFallbackAllowed) {
    res.status(400).json({ error: '请填写该主体的云效个人访问令牌（Token）' });
    return;
  }

  const now = Date.now();
  const saved = upsertYunxiaoProfile({
    id: existing?.id || `yx-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
    name,
    domain,
    token: nextToken,
    org_id: orgId,
    project_id: existing?.project_id || '',
    sprint_id: existing?.sprint_id || '',
    created_at: existing?.created_at || now,
    updated_at: now,
  });

  if (activate) {
    saveSettings({
      active_yunxiao_profile_id: saved.id,
      yunxiao_use_mock: 'false',
    });
  }
  clearYunxiaoCache();

  const auth = resolveYunxiaoAuth();
  const profiles = listYunxiaoProfiles();
  res.json({
    ok: true,
    profile: toSafeProfile(saved, auth.profileId),
    yunxiaoProfiles: profiles.map((p) => toSafeProfile(p, auth.profileId)),
  });
});

settingsRouter.post('/yunxiao-profiles/:id/activate', (req, res) => {
  const target = getYunxiaoProfileById(req.params.id);
  if (!target) {
    res.status(404).json({ error: '未找到对应的云效主体连接' });
    return;
  }
  saveSettings({
    active_yunxiao_profile_id: target.id,
    yunxiao_use_mock: 'false',
    yunxiao_project_id: target.project_id,
    yunxiao_sprint_id: target.sprint_id,
  });
  clearYunxiaoCache();
  const profiles = listYunxiaoProfiles();
  res.json({
    ok: true,
    profile: toSafeProfile(target, target.id),
    yunxiaoProfiles: profiles.map((p) => toSafeProfile(p, target.id)),
  });
});

settingsRouter.post('/yunxiao-profiles/test', async (req, res, next) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const profileId = typeof body.id === 'string' ? body.id.trim() : '';
    const existing = profileId ? getYunxiaoProfileById(profileId) : undefined;
    const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
    const rawDomain =
      (typeof body.domain === 'string' && body.domain.trim()) ||
      existing?.domain ||
      'https://openapi-rdc.aliyuncs.com';
    let domain: string;
    try {
      domain = assertSafeYunxiaoDomain(rawDomain);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const fallbackLocal =
      !rawToken &&
      !existing?.token &&
      existing?.id === 'default-local' &&
      isDefaultYunxiaoOrigin(domain)
        ? readLocalYunxiaoToken()?.token || ''
        : '';
    const token = rawToken || existing?.token || fallbackLocal;

    // Never forward a stored/local secret token to a different origin than the profile's saved domain
    if (!rawToken && existing) {
      const savedOrigin = getOriginSafe(existing.domain || 'https://openapi-rdc.aliyuncs.com');
      if (getOriginSafe(domain) !== savedOrigin) {
        res.status(400).json({ error: '使用已保存的令牌测试时不可更改目标域名，请重新填写令牌' });
        return;
      }
    }

    const orgId =
      typeof body.org_id === 'string' ? body.org_id.trim() : existing?.org_id || '';

    const result = await testYunxiaoConnection({ domain, token, orgId });
    res.json({
      ok: true,
      userName: result.user.name,
      orgId: result.orgId,
      orgs: result.orgs,
    });
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete('/yunxiao-profiles/:id', (req, res) => {
  const target = getYunxiaoProfileById(req.params.id);
  if (!target) {
    res.status(404).json({ error: '未找到对应的云效主体连接' });
    return;
  }
  deleteYunxiaoProfile(target.id);
  const remaining = listYunxiaoProfiles();
  const settings = getSettings();
  const settingsPatch: Record<string, string> = {};
  if (target.id === 'default-local') {
    settingsPatch.yunxiao_default_local_deleted = 'true';
    settingsPatch.yunxiao_token = '';
  }
  if (settings.active_yunxiao_profile_id === target.id) {
    const nextActive = remaining[0]?.id || '';
    settingsPatch.active_yunxiao_profile_id = nextActive;
    settingsPatch.yunxiao_project_id = remaining[0]?.project_id || '';
    settingsPatch.yunxiao_sprint_id = remaining[0]?.sprint_id || '';
  }
  if (Object.keys(settingsPatch).length > 0) {
    saveSettings(settingsPatch);
  }
  clearYunxiaoCache();
  const auth = resolveYunxiaoAuth();
  res.json({
    ok: true,
    yunxiaoProfiles: remaining.map((p) => toSafeProfile(p, auth.profileId)),
  });
});

settingsRouter.put('/', async (req, res, next) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const patch: Record<string, string> = {};

    const directFields = [
      'yunxiao_domain',
      'yunxiao_org_id',
      'yunxiao_project_id',
      'yunxiao_sprint_id',
      'default_runner',
      'default_permission_mode',
      'agy_model',
      'codex_model',
      'claude_model',
      'pi_provider',
      'pi_model',
      'openai_base_url',
      'openai_model',
    ];
    for (const k of directFields) {
      if (body[k] !== undefined && body[k] !== null) {
        if (typeof body[k] !== 'string') {
          res.status(400).json({ error: `设置字段 ${k} 类型无效，必须为字符串` });
          return;
        }
        patch[k] = body[k].trim();
      }
    }
    if (patch.default_runner && !['agy', 'codex', 'claude', 'pi'].includes(patch.default_runner)) {
      res.status(400).json({ error: `无效的默认 CLI：${patch.default_runner}` });
      return;
    }
    if (
      patch.default_permission_mode &&
      !['workspace', 'full', 'readonly'].includes(patch.default_permission_mode)
    ) {
      res.status(400).json({ error: `无效的默认权限模式：${patch.default_permission_mode}` });
      return;
    }
    try {
      for (const [key, label] of [
        ['agy_model', 'AGY 默认模型'],
        ['codex_model', 'Codex 默认模型'],
        ['claude_model', 'Claude Code 默认模型'],
        ['pi_provider', 'Pi Provider'],
        ['pi_model', 'Pi 默认模型'],
        ['openai_model', 'OpenAI 模型名称'],
      ] as const) {
        if (patch[key]) {
          patch[key] = validateOptionalCliArg(label, patch[key]) || '';
        }
      }
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (patch.yunxiao_domain !== undefined) {
      const currentAuth = resolveYunxiaoAuth();
      const newTokenProvided =
        typeof body.yunxiao_token === 'string' && Boolean(body.yunxiao_token.trim());
      if (patch.yunxiao_domain) {
        try {
          patch.yunxiao_domain = assertSafeYunxiaoDomain(patch.yunxiao_domain);
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }
      const nextOrigin = getOriginSafe(patch.yunxiao_domain || 'https://openapi-rdc.aliyuncs.com');
      const prevOrigin = getOriginSafe(currentAuth.domain || 'https://openapi-rdc.aliyuncs.com');
      if (
        currentAuth.token &&
        !newTokenProvided &&
        body.clear_yunxiao_token !== true &&
        nextOrigin !== prevOrigin
      ) {
        res.status(400).json({
          error: '修改云效 API 域名时请重新输入 Token（或勾选清除），防止旧令牌误发往新域名',
        });
        return;
      }
    }
    if (patch.openai_base_url !== undefined) {
      if (patch.openai_base_url) {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(patch.openai_base_url);
        } catch {
          res.status(400).json({ error: 'OpenAI API Base URL 格式无效，请填写 http:// 或 https:// 地址' });
          return;
        }
        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
          res.status(400).json({ error: 'OpenAI API Base URL 仅允许 http:// 或 https:// 协议' });
          return;
        }
      }
      const prevSettings = getSettings();
      const newKeyProvided =
        typeof body.openai_api_key === 'string' && Boolean(body.openai_api_key.trim());
      const prevOrigin = prevSettings.openai_base_url.trim()
        ? getOriginSafe(prevSettings.openai_base_url)
        : '';
      const nextOrigin = patch.openai_base_url ? getOriginSafe(patch.openai_base_url) : '';
      if (
        prevSettings.openai_api_key.trim() &&
        !newKeyProvided &&
        body.clear_openai_key !== true &&
        nextOrigin !== prevOrigin
      ) {
        res.status(400).json({
          error: '修改或清空 OpenAI API 域名时请重新输入 API Key（或勾选清除），防止旧 Key 误发往其他域名',
        });
        return;
      }
    }
    if (typeof body.yunxiao_use_mock === 'boolean') {
      patch.yunxiao_use_mock = body.yunxiao_use_mock ? 'true' : 'false';
    }
    if (typeof body.yunxiao_token === 'string' && body.yunxiao_token.trim()) {
      patch.yunxiao_token = body.yunxiao_token.trim();
    } else if (body.clear_yunxiao_token === true) {
      patch.yunxiao_token = '';
    }
    if (typeof body.openai_api_key === 'string' && body.openai_api_key.trim()) {
      patch.openai_api_key = body.openai_api_key.trim();
    } else if (body.clear_openai_key === true) {
      patch.openai_api_key = '';
    }
    for (const presetField of [
      'quick_prompt_presets',
      'testcase_quick_prompt_presets',
      'review_prompt_presets',
    ] as const) {
      if (body[presetField] !== undefined) {
        if (body[presetField] === null || body[presetField] === '') {
          patch[presetField] = '';
        } else {
          try {
            const cleaned = sanitizeQuickPromptPresets(body[presetField]);
            patch[presetField] = JSON.stringify(cleaned);
          } catch (err) {
            res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }
      }
    }

    saveSettings(patch);
    // Keep active Yunxiao profile in sync if legacy yunxiao_* fields were updated via PUT /api/settings
    const activeId = getSettings().active_yunxiao_profile_id;
    if (activeId) {
      const profileSync: Partial<YunxiaoProfileRecord> = {};
      if (patch.yunxiao_domain !== undefined) profileSync.domain = patch.yunxiao_domain;
      if (patch.yunxiao_org_id !== undefined) profileSync.org_id = patch.yunxiao_org_id;
      if (patch.yunxiao_project_id !== undefined) profileSync.project_id = patch.yunxiao_project_id;
      if (patch.yunxiao_sprint_id !== undefined) profileSync.sprint_id = patch.yunxiao_sprint_id;
      if (patch.yunxiao_token !== undefined) profileSync.token = patch.yunxiao_token;
      if (Object.keys(profileSync).length > 0) {
        updateYunxiaoProfilePartial(activeId, profileSync);
      }
    }
    clearYunxiaoCache();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

settingsRouter.get('/clis', async (req, res, next) => {
  try {
    const force = req.query.force === '1';
    const clis = await detectAvailableClis(force);
    res.json({ clis });
  } catch (err) {
    next(err);
  }
});

settingsRouter.get('/models', async (req, res, next) => {
  try {
    const force = req.query.force === '1';
    const catalog = await getRunnerModelsCatalog(force);
    res.json(catalog);
  } catch (err) {
    next(err);
  }
});

settingsRouter.post('/parse-url', (req, res) => {
  const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  const parsed = parseYunxiaoUrl(url);
  if (!parsed.projectId && !parsed.sprintId && !parsed.testRepoId) {
    res.status(400).json({ error: '未能从链接中识别云效项目、迭代或测试用例库 ID，请粘贴完整 URL' });
    return;
  }
  if (req.body?.save === true && (parsed.projectId || parsed.sprintId)) {
    const patch: Record<string, string> = {};
    if (parsed.projectId) patch.yunxiao_project_id = parsed.projectId;
    if (parsed.sprintId) patch.yunxiao_sprint_id = parsed.sprintId;
    saveSettings(patch);
    const auth = resolveYunxiaoAuth();
    if (auth.profileId) {
      updateYunxiaoProfilePartial(auth.profileId, {
        ...(parsed.projectId ? { project_id: parsed.projectId } : {}),
        ...(parsed.sprintId ? { sprint_id: parsed.sprintId } : {}),
      });
    }
  }
  res.json(parsed);
});

settingsRouter.get('/storage', async (_req, res, next) => {
  try {
    res.json(await getStorageOverview());
  } catch (err) {
    next(err);
  }
});

settingsRouter.post('/storage/cleanup', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const body = (req.body || {}) as Record<string, unknown>;
    const result = await cleanupStorage({
      worktrees: body.worktrees === true,
      piSessions: body.piSessions === true,
      uploads: body.uploads === true,
      runAssets: body.runAssets === true,
      vacuumDb: body.vacuumDb === true,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

settingsRouter.post('/storage/cleanup-merge-worktrees', async (_req, res, next) => {
  try {
    assertUpdateIdle();
    const result = await cleanupOrphanMergeWorktreesForStorage();
    res.json(result);
  } catch (err) {
    if (err instanceof StorageActionError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
});

settingsRouter.post('/storage/worktree/remove', async (req, res, next) => {
  try {
    assertUpdateIdle();
    const body = (req.body || {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name : '';
    const metadataOnly = body.metadataOnly === true;
    if (!name.trim()) {
      res.status(400).json({ error: '请提供要清理的 Worktree 目录名称' });
      return;
    }
    const result = await removeStorageWorktree(name, { metadataOnly });
    res.json(result);
  } catch (err) {
    if (err instanceof StorageActionError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
});

function saveTestEnvFromBody(
  body: Record<string, unknown>,
  explicitId?: string
): { profile: ReturnType<typeof toSafeTestEnvProfile>; testEnvProfiles: ReturnType<typeof toSafeTestEnvProfile>[] } {
  const id =
    explicitId?.trim() || (typeof body.id === 'string' && body.id.trim() ? body.id.trim() : '');
  const existing = id ? getTestEnvProfileById(id) : undefined;
  if (explicitId && !existing) {
    throw Object.assign(new Error('未找到对应的测试环境预设'), { status: 404 });
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) {
    throw Object.assign(new Error('请填写测试环境名称（例如：Staging · Admin）'), { status: 400 });
  }
  if (name.length > 60) {
    throw Object.assign(new Error('测试环境名称不能超过 60 个字符'), { status: 400 });
  }

  let baseUrl = '';
  let loginUrl = '';
  let cdpPort = 9222;
  let storageEntries: ReturnType<typeof sanitizeStorageEntriesInput> = [];
  const browserMode = normalizeTestBrowserMode(body.browser_mode);
  const authType = normalizeTestAuthType(body.auth_type);

  const existingEntries = existing ? parseStorageEntries(existing.storage_entries) : [];
  try {
    baseUrl = normalizeTestEnvUrl(body.base_url, '测试入口 URL');
    loginUrl = normalizeTestEnvUrl(body.login_url, '登录页 URL');
    cdpPort = normalizeCdpPort(body.cdp_port);
  } catch (err) {
    throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), {
      status: 400,
    });
  }

  // Guard against silently carrying over old credentials when the site origin (or effective login target origin) changes
  const oldBaseOrigin = existing ? getOriginSafe(existing.base_url) : '';
  const newBaseOrigin = getOriginSafe(baseUrl);
  const oldLoginOrigin = existing ? getOriginSafe(existing.login_url) : '';
  const newLoginOrigin = getOriginSafe(loginUrl);
  const oldEffectiveLoginOrigin = oldLoginOrigin || oldBaseOrigin;
  const newEffectiveLoginOrigin = newLoginOrigin || newBaseOrigin;
  // Compare site base origin and effective login target origin (so adding a same-origin login_url
  // to an env whose login_url was previously blank does NOT falsely trigger 409)
  const originChanged =
    Boolean(existing) &&
    (oldBaseOrigin !== newBaseOrigin || oldEffectiveLoginOrigin !== newEffectiveLoginOrigin);

  const rawPassword = typeof body.password === 'string' ? body.password : '';
  const clearPassword = body.clear_password === true;
  const existingById = new Map(existingEntries.map((e) => [e.id, e]));
  const existingByPair = new Map(existingEntries.map((e) => [`${e.storage}:${e.key}`, e]));

  let wouldReuseStorageSecret = false;
  if (authType === 'storage') {
    if (body.storage_entries === undefined) {
      // PUT omitting storage_entries carries over existingEntries verbatim
      wouldReuseStorageSecret = existingEntries.some((e) => Boolean(e.value));
    } else if (Array.isArray(body.storage_entries)) {
      wouldReuseStorageSecret = body.storage_entries.some((it) => {
        if (!it || typeof it !== 'object') return false;
        const obj = it as Record<string, unknown>;
        const explicitVal = typeof obj.value === 'string' ? obj.value : '';
        if (explicitVal !== '') return false;
        if (obj.keep_existing !== true) return false;
        const id = typeof obj.id === 'string' ? obj.id.trim() : '';
        const storage = typeof obj.storage === 'string' ? obj.storage.trim() : 'localStorage';
        const key = typeof obj.key === 'string' ? obj.key.trim() : '';
        const prev = (id ? existingById.get(id) : undefined) || existingByPair.get(`${storage}:${key}`);
        return Boolean(prev?.value);
      });
    }
  }
  const wouldReusePassword =
    authType === 'credentials' &&
    Boolean(existing?.password) &&
    rawPassword === '' &&
    !clearPassword;

  if (originChanged && body.confirm_origin_change !== true && (wouldReuseStorageSecret || wouldReusePassword)) {
    throw Object.assign(
      new Error(
        '检测到测试环境站点域名（Origin）或登录页地址已变更，为防止旧环境凭据误发至新站点，请重新输入新站点的 Token / 密码或先清空旧凭据后再保存'
      ),
      { status: 409 }
    );
  }

  try {
    if (authType !== 'storage') {
      storageEntries = [];
    } else {
      storageEntries =
        body.storage_entries !== undefined
          ? sanitizeStorageEntriesInput(body.storage_entries, existingEntries)
          : existingEntries;
    }
  } catch (err) {
    throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), {
      status: 400,
    });
  }

  const username =
    authType === 'credentials'
      ? typeof body.username === 'string'
        ? body.username.trim().slice(0, 200)
        : existing?.username || ''
      : '';
  const password =
    authType !== 'credentials' || clearPassword
      ? ''
      : rawPassword !== ''
        ? rawPassword.slice(0, 500)
        : existing?.password || '';
  const extraNotes =
    typeof body.extra_notes === 'string'
      ? body.extra_notes.trim().slice(0, 4000)
      : existing?.extra_notes || '';

  const now = Date.now();
  const saved = upsertTestEnvProfile({
    id: existing?.id || `env-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
    name,
    base_url: baseUrl,
    browser_mode: browserMode,
    cdp_port: cdpPort,
    auth_type: authType,
    storage_entries: JSON.stringify(storageEntries),
    login_url: loginUrl,
    username,
    password,
    extra_notes: extraNotes,
    created_at: existing?.created_at || now,
    updated_at: now,
  });

  const all = listTestEnvProfiles().map((env) => toSafeTestEnvProfile(env));
  return {
    profile: toSafeTestEnvProfile(saved),
    testEnvProfiles: all,
  };
}

settingsRouter.get('/test-envs', (_req, res) => {
  res.json({
    testEnvProfiles: listTestEnvProfiles().map((env) => toSafeTestEnvProfile(env)),
  });
});

settingsRouter.post('/test-envs', (req, res, next) => {
  try {
    const result = saveTestEnvFromBody((req.body || {}) as Record<string, unknown>);
    res.json({ ok: true, ...result });
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    next(err);
  }
});

settingsRouter.put('/test-envs/:id', (req, res, next) => {
  try {
    const result = saveTestEnvFromBody(
      (req.body || {}) as Record<string, unknown>,
      req.params.id
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    next(err);
  }
});

settingsRouter.patch('/test-envs/:id/token', (req, res) => {
  const existing = getTestEnvProfileById(req.params.id);
  if (!existing) {
    res.status(404).json({ error: '未找到对应的测试环境预设' });
    return;
  }
  if (existing.auth_type === 'credentials') {
    res.status(400).json({
      error:
        '当前测试环境使用「账号密码」认证，不支持快捷更新 Token；如需改用 Token / Cookie 注入，请前往测试环境设置修改认证方式',
    });
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const rawValue = typeof body.value === 'string' ? body.value.trim() : '';
  if (!rawValue) {
    res.status(400).json({ error: '请粘贴新的 Token 值' });
    return;
  }
  if (rawValue.length > 16384) {
    res.status(400).json({ error: 'Token 长度不能超过 16KB' });
    return;
  }
  const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
  const entryKey = typeof body.key === 'string' ? body.key.trim() : '';
  const hasExplicitStorage = typeof body.storage === 'string' && body.storage.trim() !== '';
  const rawStorage = typeof body.storage === 'string' ? body.storage.trim() : 'localStorage';
  const storage =
    rawStorage === 'sessionStorage' || rawStorage === 'cookie' ? rawStorage : 'localStorage';

  const entries = parseStorageEntries(existing.storage_entries);
  let target: (typeof entries)[number] | undefined;
  if (entryId) {
    target = entries.find((e) => e.id === entryId);
    if (!target) {
      res.status(409).json({ error: '目标存储项已不存在或已被修改，请刷新测试环境配置后重试' });
      return;
    }
    if (
      (entryKey && target.key !== entryKey) ||
      (hasExplicitStorage && target.storage !== storage)
    ) {
      res
        .status(409)
        .json({ error: '目标存储项的 Key 或存储类型已被其他窗口修改，请刷新测试环境配置后重试' });
      return;
    }
  } else if (entryKey) {
    // Strictly match both storage type and key (never silently mutate another storage kind)
    target = entries.find((e) => e.key === entryKey && e.storage === storage);
  } else if (entries.length === 1) {
    target = entries[0];
  } else if (entries.length > 1) {
    res.status(400).json({ error: '该测试环境包含多个存储项，请明确选择要更新的 Key' });
    return;
  }

  if (target) {
    target.value = rawValue;
  } else {
    if (entries.length >= 20) {
      res.status(400).json({ error: '单个测试环境最多配置 20 条存储键值，请先删除旧项后再新增' });
      return;
    }
    const keyName = entryKey || 'token';
    entries.push({
      id: `se-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
      storage,
      key: keyName,
      value: rawValue,
    });
  }

  const saved = upsertTestEnvProfile({
    ...existing,
    auth_type: existing.auth_type === 'none' ? 'storage' : existing.auth_type,
    storage_entries: JSON.stringify(entries),
    updated_at: Date.now(),
  });
  res.json({
    ok: true,
    profile: toSafeTestEnvProfile(saved),
    testEnvProfiles: listTestEnvProfiles().map((env) => toSafeTestEnvProfile(env)),
  });
});

settingsRouter.delete('/test-envs/:id', (req, res) => {
  const existing = getTestEnvProfileById(req.params.id);
  if (!existing) {
    res.status(404).json({ error: '未找到对应的测试环境预设' });
    return;
  }
  deleteTestEnvProfile(existing.id);
  res.json({
    ok: true,
    testEnvProfiles: listTestEnvProfiles().map((env) => toSafeTestEnvProfile(env)),
  });
});

settingsRouter.get('/cdp/status', async (req, res, next) => {
  try {
    let port: number;
    try {
      port = normalizeCdpPort(req.query.port);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const status = await probeCdpPort(port);
    res.json(status);
  } catch (err) {
    next(err);
  }
});

settingsRouter.post('/cdp/launch', async (req, res, next) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      const result = await launchDebuggingChrome({
        port: body.port,
        initialUrl: body.initialUrl,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  } catch (err) {
    next(err);
  }
});
