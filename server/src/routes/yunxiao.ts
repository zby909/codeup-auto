import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { Router } from 'express';
import {
  createLocalTask,
  deleteLocalTask,
  getLatestRunsByWorkitem,
  getLatestTestRunsByWorkitem,
  getLocalTaskById,
  getRepoById,
  getRunById,
  getWorkitemPrefs,
  listRunBugsByWorkitemId,
  listRuns,
  listWorkitemSummaryPrefsForIds,
  localTaskStatusById,
  recordRunBug,
  saveSettings,
  updateLocalTask,
  upsertWorkitemPrefs,
  type LocalTaskPatch,
} from '../db/index.js';
import { readEmbeddableRunScreenshots } from '../testing/service.js';
import { validateOptionalCliArg } from '../runners/context-sync.js';
import { beginExternalWrite } from '../runners/runtime-state.js';
import { sanitizeRunForClient, sanitizeRunsForClient } from '../runners/stream-hub.js';
import { assertUpdateIdle, isUpdateInProgress } from '../updater/service.js';
import {
  parseStrictLinkedWorkspacesInput,
  sanitizeLinkedWorkspacePrefs,
} from '../runners/workspaces.js';
import {
  hasPrefsSupplements,
  hasRunSupplements,
  normalizeUploadAttachmentsInput,
  normalizeUploadImagesInput,
} from '../uploads/supplements.js';
import {
  createYunxiaoBugWorkitem,
  getIdentity,
  getProjectBugMeta,
  getWorkitemDetail,
  listProjects,
  listSprints,
  listWorkitemTypeFields,
  listWorkitems,
  localTaskSummary,
  openWorkitemFileStream,
  postWorkitemComment,
  resolveYunxiaoAuth,
  searchProjectWorkitemsBrief,
  updateWorkitemStatus,
} from '../yunxiao/client.js';
import type { YunxiaoWorkitemRelationType } from '../yunxiao/types.js';
import {
  getTestcaseDetail,
  isTestcaseWorkitemId,
  listTestDirectories,
  listTestRepos,
  parseTestcaseWorkitemId,
  searchTestcases,
  testcaseDetailToWorkitemDetail,
} from '../yunxiao/testhub.js';

export const yunxiaoRouter = Router();

yunxiaoRouter.get('/identity', async (req, res, next) => {
  try {
    const force = req.query.force === '1';
    const identity = await getIdentity(force);
    res.json(identity);
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.get('/projects', async (_req, res, next) => {
  try {
    const projects = await listProjects();
    res.json({ projects });
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.get('/projects/:projectId/sprints', async (req, res, next) => {
  try {
    const sprints = await listSprints(req.params.projectId);
    res.json({ sprints });
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.get('/projects/:projectId/bug-meta', async (req, res, next) => {
  try {
    const meta = await getProjectBugMeta(req.params.projectId);
    res.json(meta);
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.get('/projects/:projectId/workitem-types/:typeId/fields', async (req, res, next) => {
  try {
    const fields = await listWorkitemTypeFields(req.params.projectId, req.params.typeId);
    res.json({ fields });
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.get('/projects/:projectId/workitems-brief', async (req, res, next) => {
  try {
    const category =
      typeof req.query.category === 'string' && req.query.category.trim()
        ? req.query.category.trim()
        : 'Bug';
    const keyword = typeof req.query.keyword === 'string' ? req.query.keyword.trim() : '';
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 30;
    const result = await searchProjectWorkitemsBrief(req.params.projectId, {
      category,
      keyword,
      limit,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.post('/bugs', async (req, res, next) => {
  if (isUpdateInProgress()) {
    res.status(409).json({ error: '工作台正在执行在线更新，请等待更新完成后再创建云效缺陷' });
    return;
  }
  const releaseExternalWrite = beginExternalWrite();
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const spaceId = typeof body.spaceId === 'string' ? body.spaceId.trim() : '';
    const workitemTypeId = typeof body.workitemTypeId === 'string' ? body.workitemTypeId.trim() : '';
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const description = typeof body.description === 'string' ? body.description : '';
    const assignedTo = typeof body.assignedTo === 'string' ? body.assignedTo.trim() : '';
    const verifier = typeof body.verifier === 'string' ? body.verifier.trim() : undefined;
    const participants = Array.isArray(body.participants)
      ? body.participants.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
      : undefined;
    const sprint = typeof body.sprint === 'string' ? body.sprint.trim() : undefined;
    const rawRelated = Array.isArray(body.relatedWorkitems) ? body.relatedWorkitems : [];
    const relatedWorkitems = rawRelated
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const r = item as Record<string, unknown>;
        const workitemId = typeof r.workitemId === 'string' ? r.workitemId.trim() : '';
        if (!workitemId) return null;
        const relationType =
          typeof r.relationType === 'string'
            ? (r.relationType.trim() as YunxiaoWorkitemRelationType)
            : 'ASSOCIATED';
        const label = typeof r.label === 'string' ? r.label.trim() : undefined;
        return { workitemId, relationType, label };
      })
      .filter((x): x is { workitemId: string; relationType: YunxiaoWorkitemRelationType; label: string | undefined } => x !== null);
    const rawCustom = body.customFieldValues;
    const customFieldValues: Record<string, string> = {};
    if (rawCustom && typeof rawCustom === 'object' && !Array.isArray(rawCustom)) {
      for (const [k, v] of Object.entries(rawCustom as Record<string, unknown>)) {
        if (k && typeof v === 'string' && v.trim() !== '') {
          customFieldValues[k] = v.trim();
        }
      }
    }

    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    const workitemId = typeof body.workitemId === 'string' ? body.workitemId.trim() : '';
    const expectedProfileId =
      typeof body.expectedProfileId === 'string' ? body.expectedProfileId.trim() : undefined;
    const expectedOrgId =
      typeof body.expectedOrgId === 'string' ? body.expectedOrgId.trim() : undefined;
    const expectedUserId =
      typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : undefined;
    const embedImagePaths = Array.isArray(body.embedImagePaths)
      ? body.embedImagePaths.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
      : [];

    const sourceRun = runId ? getRunById(runId) : undefined;
    let inlineImages: Array<{ name: string; dataUri: string }> = [];
    let skippedImages: Array<{ name: string; reason: string }> = [];
    if (embedImagePaths.length > 0) {
      if (!sourceRun) {
        res.status(400).json({ error: '附带内嵌截图需要有效的 runId' });
        return;
      }
      const repo = sourceRun.repo_id ? getRepoById(sourceRun.repo_id) : undefined;
      const readRes = readEmbeddableRunScreenshots(sourceRun, embedImagePaths, repo?.local_path);
      inlineImages = readRes.images;
      skippedImages = readRes.skipped;
    }

    const created = await createYunxiaoBugWorkitem({
      spaceId,
      workitemTypeId,
      subject,
      description,
      assignedTo,
      verifier,
      participants,
      sprint,
      customFieldValues,
      inlineImages,
      relatedWorkitems,
      expectedProfileId,
      expectedOrgId,
      expectedUserId,
      requireExpectedIdentity: !spaceId.startsWith('mock-'),
    });

    let storageWarning: string | undefined;
    let recordedBug: ReturnType<typeof recordRunBug> | undefined;
    const resolvedWorkitemId = workitemId || sourceRun?.workitem_id || '';
    if (created.id && (runId || resolvedWorkitemId)) {
      const liveRun = runId ? getRunById(runId) : undefined;
      if (runId && !liveRun) {
        storageWarning = '缺陷已在云效创建成功，但关联的本地运行记录在提交期间已被删除，未写入本地关联记录';
      } else if (
        runId &&
        liveRun &&
        workitemId &&
        liveRun.workitem_id &&
        liveRun.workitem_id !== workitemId
      ) {
        storageWarning = '缺陷已在云效创建成功，但来源运行记录与工作项不匹配，未写入本地关联记录';
      } else {
        try {
          recordedBug = recordRunBug({
            run_id: runId || `direct-${resolvedWorkitemId}`,
            workitem_id: liveRun?.workitem_id || resolvedWorkitemId,
            profile_id: created.profileId || '',
            org_id: created.orgId || '',
            project_id: created.spaceId,
            bug_id: created.id,
            serial_number: created.serialNumber,
            subject: created.subject,
            web_url: created.webUrl,
            created_at: Date.now(),
          });
        } catch (dbErr) {
          storageWarning = `缺陷已在云效创建成功，但本地关联记录保存失败：${dbErr instanceof Error ? dbErr.message : String(dbErr)}`;
        }
      }
    }

    res.json({
      ok: true,
      bug: {
        ...created,
        ...(skippedImages.length > 0 ? { skippedImages } : {}),
        ...(storageWarning ? { storageWarning } : {}),
      },
      ...(recordedBug ? { runBug: recordedBug } : {}),
    });
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    next(err);
  } finally {
    releaseExternalWrite();
  }
});

yunxiaoRouter.get('/workitems', async (req, res, next) => {
  try {
    const auth = resolveYunxiaoAuth();
    const projectId =
      typeof req.query.projectId === 'string' && req.query.projectId.trim()
        ? req.query.projectId.trim()
        : auth.projectId;
    const sprintId =
      typeof req.query.sprintId === 'string'
        ? req.query.sprintId.trim()
        : auth.sprintId;

    const result = await listWorkitems(projectId, sprintId || undefined);
    const itemIds = result.items.map((item) => item.id);
    const latestRunByWorkitem = getLatestRunsByWorkitem(itemIds);
    const latestTestRunByWorkitem = getLatestTestRunsByWorkitem(itemIds);
    const prefsByWorkitem = listWorkitemSummaryPrefsForIds(itemIds);

    const runsToSanitize: Array<NonNullable<ReturnType<typeof latestRunByWorkitem.get>>> = [];
    const seenRunIds = new Set<string>();
    for (const item of result.items) {
      const lr = latestRunByWorkitem.get(item.id);
      if (lr && !seenRunIds.has(lr.id)) {
        seenRunIds.add(lr.id);
        runsToSanitize.push(lr);
      }
      const ltr = latestTestRunByWorkitem.get(item.id);
      if (ltr && !seenRunIds.has(ltr.id)) {
        seenRunIds.add(ltr.id);
        runsToSanitize.push(ltr);
      }
    }
    const sanitizedRunMap = new Map(
      sanitizeRunsForClient(runsToSanitize).map((r) => [r.id, r])
    );

    const items = result.items.map((item) => {
      const p = prefsByWorkitem.get(item.id);
      const latestRun = latestRunByWorkitem.get(item.id);
      const latestTestRun = latestTestRunByWorkitem.get(item.id);
      return {
        ...item,
        latestRun: latestRun ? sanitizedRunMap.get(latestRun.id) ?? null : null,
        latestTestRun: latestTestRun ? sanitizedRunMap.get(latestTestRun.id) ?? null : null,
        cachedRepoId: p?.repo_id || '',
        hasCachedContext: latestRun ? hasRunSupplements(latestRun) : hasPrefsSupplements(p),
      };
    });

    res.json({
      items,
      total: result.total,
      mode: result.mode,
      ...(result.partial ? { partial: true } : {}),
      ...(result.yunxiaoError ? { yunxiaoError: result.yunxiaoError } : {}),
    });
  } catch (err) {
    next(err);
  }
});

function parseStoredPrefsImages(rawJson: string) {
  try {
    return normalizeUploadImagesInput(JSON.parse(rawJson || '[]'));
  } catch {
    return [];
  }
}

function parseStoredPrefsAttachments(rawJson: string) {
  try {
    return normalizeUploadAttachmentsInput(JSON.parse(rawJson || '[]'));
  } catch {
    return [];
  }
}

yunxiaoRouter.get('/testhub/repos', async (_req, res, next) => {
  try {
    const result = await listTestRepos();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.get('/testhub/repos/:repoId/directories', async (req, res, next) => {
  try {
    const result = await listTestDirectories(req.params.repoId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.get('/testhub/repos/:repoId/testcases', async (req, res, next) => {
  try {
    const directoryId =
      typeof req.query.directoryId === 'string' ? req.query.directoryId.trim() : undefined;
    const keyword =
      typeof req.query.keyword === 'string' ? req.query.keyword.trim() : undefined;
    const onlyMine = req.query.onlyMine === '1' || req.query.onlyMine === 'true';
    const page = Number(req.query.page) || 1;
    const perPage = Number(req.query.perPage) || 50;

    const result = await searchTestcases(req.params.repoId, {
      directoryId,
      keyword,
      onlyMine,
      page,
      perPage,
    });
    const tcWorkitemIds = result.items.map((item) => item.workitemId);
    const latestRunByWorkitem = getLatestRunsByWorkitem(tcWorkitemIds);
    const latestTestRunByWorkitem = getLatestTestRunsByWorkitem(tcWorkitemIds);
    const prefsByWorkitem = listWorkitemSummaryPrefsForIds(tcWorkitemIds);

    const tcRunsToSanitize: Array<NonNullable<ReturnType<typeof latestRunByWorkitem.get>>> = [];
    const seenTcRunIds = new Set<string>();
    for (const item of result.items) {
      const lr = latestRunByWorkitem.get(item.workitemId);
      if (lr && !seenTcRunIds.has(lr.id)) {
        seenTcRunIds.add(lr.id);
        tcRunsToSanitize.push(lr);
      }
      const ltr = latestTestRunByWorkitem.get(item.workitemId);
      if (ltr && !seenTcRunIds.has(ltr.id)) {
        seenTcRunIds.add(ltr.id);
        tcRunsToSanitize.push(ltr);
      }
    }
    const sanitizedTcRunMap = new Map(
      sanitizeRunsForClient(tcRunsToSanitize).map((r) => [r.id, r])
    );

    const items = result.items.map((item) => {
      const p = prefsByWorkitem.get(item.workitemId);
      const latestRun = latestRunByWorkitem.get(item.workitemId);
      const latestTestRun = latestTestRunByWorkitem.get(item.workitemId);
      return {
        ...item,
        latestRun: latestRun ? sanitizedTcRunMap.get(latestRun.id) ?? null : null,
        latestTestRun: latestTestRun ? sanitizedTcRunMap.get(latestTestRun.id) ?? null : null,
        cachedRepoId: p?.repo_id || '',
        hasCachedContext: latestRun ? hasRunSupplements(latestRun) : hasPrefsSupplements(p),
      };
    });

    res.json({
      items,
      total: result.total,
      page: result.page,
      perPage: result.perPage,
      mode: result.mode,
    });
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.get('/workitems/:workitemId', async (req, res, next) => {
  try {
    const tcRef = parseTestcaseWorkitemId(req.params.workitemId);
    const detail = tcRef
      ? testcaseDetailToWorkitemDetail(
          await getTestcaseDetail(tcRef.testRepoId, tcRef.testcaseId)
        )
      : await getWorkitemDetail(req.params.workitemId);
    const runs = sanitizeRunsForClient(listRuns(req.params.workitemId));
    const rawPrefs = getWorkitemPrefs(req.params.workitemId);
    const prefs = rawPrefs
      ? {
          repo_id: rawPrefs.repo_id,
          base_branch: rawPrefs.base_branch,
          workspace_mode: rawPrefs.workspace_mode === 'direct' ? 'direct' : 'worktree',
          linked_workspaces: (() => {
            try {
              return sanitizeLinkedWorkspacePrefs(JSON.parse(rawPrefs.linked_workspaces_json || '[]'));
            } catch {
              return [];
            }
          })(),
          ...(rawPrefs.test_env_id_set || rawPrefs.test_env_id
            ? { test_env_id: rawPrefs.test_env_id || '' }
            : {}),
          runner: rawPrefs.runner,
          model: rawPrefs.model,
          effort: rawPrefs.effort,
          permission_mode: rawPrefs.permission_mode,
          review_runner: rawPrefs.review_runner || '',
          review_model: rawPrefs.review_model || '',
          review_effort: rawPrefs.review_effort || '',
          review_dialogue_mode: rawPrefs.review_dialogue_mode || '',
          review_execution_mode:
            rawPrefs.review_execution_mode === 'static' || rawPrefs.review_execution_mode === 'verify'
              ? rawPrefs.review_execution_mode
              : '',
          review_custom_prompt: rawPrefs.review_custom_prompt || '',
          user_notes: rawPrefs.user_notes,
          user_images: parseStoredPrefsImages(rawPrefs.user_images),
          user_attachments: parseStoredPrefsAttachments(rawPrefs.user_attachments),
          updated_at: rawPrefs.updated_at,
        }
      : null;
    res.json({
      workitem: detail,
      runs,
      prefs,
      runBugs: listRunBugsByWorkitemId(req.params.workitemId),
    });
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.put('/workitems/:workitemId/prefs', (req, res) => {
  const workitemId = req.params.workitemId;
  if (workitemId.startsWith('local-') && !getLocalTaskById(workitemId)) {
    res.status(404).json({ error: '该本地任务不存在或已被删除，无法保存偏好配置' });
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const patch: Record<string, string> = {};
  const cliOptionLabels: Record<string, string> = {
    model: '执行模型',
    effort: '思考强度',
    review_model: '审查模型',
    review_effort: '审查思考强度',
  };
  for (const k of [
    'repo_id',
    'base_branch',
    'test_env_id',
    'runner',
    'model',
    'effort',
    'permission_mode',
    'review_runner',
    'review_model',
    'review_effort',
    'review_dialogue_mode',
    'review_custom_prompt',
    'user_notes',
  ]) {
    if (typeof body[k] === 'string') {
      if (cliOptionLabels[k]) {
        try {
          patch[k] = validateOptionalCliArg(cliOptionLabels[k], body[k]) || '';
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
      } else {
        patch[k] = body[k];
      }
    }
  }
  if (body.workspace_mode === 'worktree' || body.workspace_mode === 'direct') {
    patch.workspace_mode = body.workspace_mode;
  }
  if (
    Object.prototype.hasOwnProperty.call(body, 'review_execution_mode') &&
    body.review_execution_mode !== undefined
  ) {
    if (body.review_execution_mode !== 'verify' && body.review_execution_mode !== 'static') {
      res.status(400).json({ error: 'review_execution_mode 参数无效（仅允许 verify 或 static）' });
      return;
    }
    patch.review_execution_mode = body.review_execution_mode;
  }
  if (body.linked_workspaces !== undefined) {
    try {
      const validatedLinked = parseStrictLinkedWorkspacesInput(body.linked_workspaces);
      patch.linked_workspaces_json = JSON.stringify(
        sanitizeLinkedWorkspacePrefs(validatedLinked)
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  } else if (typeof body.linked_workspaces_json === 'string') {
    try {
      const parsedLinked = JSON.parse(body.linked_workspaces_json || '[]');
      const validatedLinked = parseStrictLinkedWorkspacesInput(parsedLinked);
      patch.linked_workspaces_json = JSON.stringify(
        sanitizeLinkedWorkspacePrefs(validatedLinked)
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'linked_workspaces_json 格式无效' });
      return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'user_images')) {
    try {
      patch.user_images = JSON.stringify(
        normalizeUploadImagesInput(body.user_images, { strict: true })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'user_attachments')) {
    try {
      patch.user_attachments = JSON.stringify(
        normalizeUploadAttachmentsInput(body.user_attachments, { strict: true })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  }
  const saved = upsertWorkitemPrefs(req.params.workitemId, patch);

  if (body.updateLastUsed === true) {
    const lastPatch: Record<string, string> = {};
    if (
      typeof body.repo_id === 'string' &&
      body.repo_id &&
      body.repo_id !== '__testcase_scratch__'
    ) {
      lastPatch.last_used_repo_id = body.repo_id;
    }
    if (typeof body.test_env_id === 'string') {
      lastPatch.last_used_test_env_id = body.test_env_id;
    }
    if (typeof body.runner === 'string' && body.runner) lastPatch.last_used_runner = body.runner;
    if (typeof body.model === 'string') lastPatch.last_used_model = body.model;
    if (typeof body.effort === 'string') lastPatch.last_used_effort = body.effort;
    if (typeof body.permission_mode === 'string' && body.permission_mode) {
      lastPatch.last_used_permission_mode = body.permission_mode;
    }
    if (Object.keys(lastPatch).length > 0) {
      saveSettings(lastPatch);
    }
  }

  res.json({ ok: true, updated_at: saved.updated_at });
});

const SAFE_INLINE_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/mp4',
  'application/pdf',
]);

yunxiaoRouter.get('/workitems/:workitemId/files/:fileId', async (req, res, next) => {
  const controller = new AbortController();
  const abortUpstream = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.on('close', abortUpstream);
  try {
    const forceDownload = req.query.download === '1' || req.query.download === 'true';
    const rangeHeader =
      !forceDownload && typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const { response, contentType, fileName } = await openWorkitemFileStream(
      req.params.workitemId,
      req.params.fileId,
      { range: rangeHeader, signal: controller.signal }
    );

    const normalizedType = (contentType || '').split(';')[0].trim().toLowerCase();
    const canInline = !forceDownload && SAFE_INLINE_MEDIA_TYPES.has(normalizedType);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');

    // Pi P2-06: Handle HTTP 416 explicitly — preserve Content-Range, never forward a non-zero
    // upstream Content-Length when sending an empty body, and cancel the unread upstream stream!
    if (response.status === 416) {
      await response.body?.cancel().catch(() => {});
      const contentRange416 = response.headers.get('content-range');
      if (contentRange416) {
        res.setHeader('Content-Range', contentRange416);
      }
      res.setHeader('Content-Length', '0');
      res.status(416).end();
      return;
    }

    const acceptRanges = response.headers.get('accept-ranges');
    if (acceptRanges) {
      res.setHeader('Accept-Ranges', acceptRanges);
    } else if (canInline) {
      res.setHeader('Accept-Ranges', 'bytes');
    }
    const contentRange = response.headers.get('content-range');
    if (contentRange) {
      res.setHeader('Content-Range', contentRange);
    }
    const contentLength = response.headers.get('content-length');
    if (contentLength) {
      res.setHeader('Content-Length', contentLength);
    }

    if (canInline) {
      res.setHeader('Content-Type', normalizedType);
    } else {
      const rawName = (fileName || 'download').replace(/[\r\n]/g, ' ').trim() || 'download';
      const asciiFallback = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
      const encodedName = encodeURIComponent(rawName).replace(
        /['()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
      );
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`
      );
    }

    res.status(response.status === 206 ? 206 : 200);

    if (!response.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(response.body as unknown as NodeWebReadableStream<Uint8Array>);
    nodeStream.on('error', () => {
      if (!res.writableEnded) {
        res.destroy();
      }
    });
    res.on('close', () => {
      if (!nodeStream.destroyed) {
        nodeStream.destroy();
      }
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (controller.signal.aborted || res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    next(err);
  }
});

yunxiaoRouter.put('/workitems/:workitemId/status', async (req, res, next) => {
  try {
    if (isTestcaseWorkitemId(req.params.workitemId)) {
      res.status(400).json({ error: '第一版测试用例库为只读模式，暂不支持修改云效用例状态' });
      return;
    }
    const statusId = typeof req.body?.statusId === 'string' ? req.body.statusId.trim() : '';
    if (!statusId) {
      res.status(400).json({ error: '缺少目标 statusId' });
      return;
    }
    const expectedProfileId =
      typeof req.body?.expectedProfileId === 'string' ? req.body.expectedProfileId.trim() : undefined;
    const expectedOrgId =
      typeof req.body?.expectedOrgId === 'string' ? req.body.expectedOrgId.trim() : undefined;
    const expectedUserId =
      typeof req.body?.expectedUserId === 'string' ? req.body.expectedUserId.trim() : undefined;
    const isNonRemoteItem =
      req.params.workitemId.startsWith('local-') || req.params.workitemId.startsWith('mock-');
    const releaseExternalWrite = beginExternalWrite();
    try {
      assertUpdateIdle();
      const workitem = await updateWorkitemStatus(req.params.workitemId, statusId, {
        ...(expectedProfileId ? { expectedProfileId } : {}),
        ...(expectedOrgId ? { expectedOrgId } : {}),
        ...(expectedUserId ? { expectedUserId } : {}),
        requireExpectedIdentity: !isNonRemoteItem,
      });
      res.json({ ok: true, workitem });
    } finally {
      releaseExternalWrite();
    }
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.post('/workitems/:workitemId/comments', async (req, res, next) => {
  try {
    if (isTestcaseWorkitemId(req.params.workitemId)) {
      res.status(400).json({ error: '第一版测试用例库为只读模式，暂不支持向云效用例发送评论' });
      return;
    }
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    if (!content) {
      res.status(400).json({ error: '评论内容不能为空' });
      return;
    }
    const expectedProfileId =
      typeof req.body?.expectedProfileId === 'string' ? req.body.expectedProfileId.trim() : undefined;
    const expectedOrgId =
      typeof req.body?.expectedOrgId === 'string' ? req.body.expectedOrgId.trim() : undefined;
    const expectedUserId =
      typeof req.body?.expectedUserId === 'string' ? req.body.expectedUserId.trim() : undefined;
    const isNonRemoteItem =
      req.params.workitemId.startsWith('local-') || req.params.workitemId.startsWith('mock-');
    const releaseExternalWrite = beginExternalWrite();
    try {
      assertUpdateIdle();
      const result = await postWorkitemComment(req.params.workitemId, content, {
        ...(expectedProfileId ? { expectedProfileId } : {}),
        ...(expectedOrgId ? { expectedOrgId } : {}),
        ...(expectedUserId ? { expectedUserId } : {}),
        requireExpectedIdentity: !isNonRemoteItem,
      });
      res.json({ ok: true, result });
    } finally {
      releaseExternalWrite();
    }
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.post('/local-tasks', (req, res) => {
  const { subject = '', description = '', category = 'Task', priority = '中' } = req.body || {};
  const shortId = crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
  const task = createLocalTask({
    id: `local-${shortId.toLowerCase()}`,
    serial_number: `LOCAL-${shortId}`,
    subject,
    description,
    category,
    priority,
    status_name: '待处理',
    created_at: Date.now(),
  });
  res.json({ task, workitem: localTaskSummary(task) });
});

yunxiaoRouter.patch('/local-tasks/:id', (req, res) => {
  const body = req.body;
  const allowed = [
    'subject',
    'description',
    'category',
    'priority',
    'statusName',
    'statusId',
    'pinned',
    'expectedUpdatedAt',
  ];
  const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
  if (!fields.length || fields.some((key) => !allowed.includes(key))) {
    res.status(400).json({ error: '请提供有效的本地任务更新字段' });
    return;
  }
  const patch: LocalTaskPatch = {};
  for (const field of ['subject', 'description', 'category', 'priority'] as const) {
    if (field in body) patch[field] = body[field];
  }
  if ('pinned' in body) {
    patch.pinned = typeof body.pinned === 'boolean' ? Number(body.pinned) : body.pinned;
  }
  if ('statusName' in body) patch.status_name = body.statusName;
  if ('statusId' in body) {
    const status = localTaskStatusById(body.statusId);
    if ('statusName' in body && status.name !== body.statusName) {
      res.status(400).json({ error: '状态名称与状态 ID 不一致' });
      return;
    }
    patch.status_name = status.name;
  }
  let expectedUpdatedAt: number | undefined;
  if ('expectedUpdatedAt' in body && body.expectedUpdatedAt !== undefined) {
    if (
      typeof body.expectedUpdatedAt !== 'number' ||
      !Number.isFinite(body.expectedUpdatedAt) ||
      body.expectedUpdatedAt < 0
    ) {
      res.status(400).json({ error: 'expectedUpdatedAt 参数无效' });
      return;
    }
    expectedUpdatedAt = body.expectedUpdatedAt;
  }
  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: '请至少提供一个需要更新的字段' });
    return;
  }
  const task = updateLocalTask(
    req.params.id,
    patch,
    expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : undefined
  );
  res.json({ task, workitem: localTaskSummary(task) });
});

yunxiaoRouter.delete('/local-tasks/:id', (req, res) => {
  const result = deleteLocalTask(req.params.id);
  if (result === 'not_found') {
    res.status(404).json({ error: '未找到对应的本地任务（云效远程工作项不能通过此接口删除）' });
    return;
  }
  if (result === 'has_runs') {
    const relatedRuns = listRuns(req.params.id);
    res.status(409).json({
      error: `该任务关联了 ${relatedRuns.length || 1} 条历史运行记录。可将状态改为「已完成」或「已关闭」，开启「隐藏已关闭」收起任务。如需删除，请先删除关联的运行会话。`,
    });
    return;
  }
  res.json({ ok: true });
});
