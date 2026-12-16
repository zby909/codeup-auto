import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { Router } from 'express';
import {
  createLocalTask,
  deleteLocalTask,
  getLatestRunsByWorkitem,
  getLocalTaskById,
  getWorkitemPrefs,
  listAllWorkitemPrefs,
  listRuns,
  saveSettings,
  upsertWorkitemPrefs,
} from '../db/index.js';
import { resolveSafeUploadPath } from './uploads.js';
import {
  getIdentity,
  getWorkitemDetail,
  listProjects,
  listSprints,
  listWorkitems,
  openWorkitemFileStream,
  postWorkitemComment,
  resolveYunxiaoAuth,
  updateWorkitemStatus,
} from '../yunxiao/client.js';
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
    const latestRunByWorkitem = getLatestRunsByWorkitem();

    const allPrefs = listAllWorkitemPrefs();
    const prefsByWorkitem = new Map(allPrefs.map((p) => [p.workitem_id, p]));

    const items = result.items.map((item) => {
      const p = prefsByWorkitem.get(item.id);
      return {
        ...item,
        latestRun: latestRunByWorkitem.get(item.id) || null,
        cachedRepoId: p?.repo_id || '',
        hasCachedContext: Boolean(
          p &&
            (p.user_notes.trim() ||
              (p.user_images && p.user_images !== '[]') ||
              (p.user_attachments && p.user_attachments !== '[]'))
        ),
      };
    });

    res.json({
      items,
      total: result.total,
      mode: result.mode,
      ...(result.yunxiaoError ? { yunxiaoError: result.yunxiaoError } : {}),
    });
  } catch (err) {
    next(err);
  }
});

function parseValidUploadList<T extends { filename?: string }>(rawJson: string): T[] {
  try {
    const arr = JSON.parse(rawJson || '[]') as T[];
    if (!Array.isArray(arr)) return [];
    return arr.filter((x) => x && typeof x.filename === 'string' && resolveSafeUploadPath(x.filename));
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
    const latestRunByWorkitem = getLatestRunsByWorkitem();
    const allPrefs = listAllWorkitemPrefs();
    const prefsByWorkitem = new Map(allPrefs.map((p) => [p.workitem_id, p]));

    const items = result.items.map((item) => {
      const p = prefsByWorkitem.get(item.workitemId);
      return {
        ...item,
        latestRun: latestRunByWorkitem.get(item.workitemId) || null,
        cachedRepoId: p?.repo_id || '',
        hasCachedContext: Boolean(
          p &&
            (p.user_notes.trim() ||
              (p.user_images && p.user_images !== '[]') ||
              (p.user_attachments && p.user_attachments !== '[]'))
        ),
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
    const runs = listRuns(req.params.workitemId);
    const rawPrefs = getWorkitemPrefs(req.params.workitemId);
    const prefs = rawPrefs
      ? {
          repo_id: rawPrefs.repo_id,
          base_branch: rawPrefs.base_branch,
          workspace_mode: rawPrefs.workspace_mode === 'direct' ? 'direct' : 'worktree',
          runner: rawPrefs.runner,
          model: rawPrefs.model,
          effort: rawPrefs.effort,
          permission_mode: rawPrefs.permission_mode,
          review_runner: rawPrefs.review_runner || '',
          review_model: rawPrefs.review_model || '',
          review_effort: rawPrefs.review_effort || '',
          review_dialogue_mode: rawPrefs.review_dialogue_mode || '',
          review_custom_prompt: rawPrefs.review_custom_prompt || '',
          user_notes: rawPrefs.user_notes,
          user_images: parseValidUploadList(rawPrefs.user_images),
          user_attachments: parseValidUploadList(rawPrefs.user_attachments),
          updated_at: rawPrefs.updated_at,
        }
      : null;
    res.json({ workitem: detail, runs, prefs });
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
  for (const k of [
    'repo_id',
    'base_branch',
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
      patch[k] = body[k];
    }
  }
  if (body.workspace_mode === 'worktree' || body.workspace_mode === 'direct') {
    patch.workspace_mode = body.workspace_mode;
  }
  if (Array.isArray(body.user_images)) {
    patch.user_images = JSON.stringify(body.user_images);
  }
  if (Array.isArray(body.user_attachments)) {
    patch.user_attachments = JSON.stringify(body.user_attachments);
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

    res.status(response.status === 206 || response.status === 416 ? response.status : 200);

    if (!response.body || response.status === 416) {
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
    await updateWorkitemStatus(req.params.workitemId, statusId);
    res.json({ ok: true });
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
    const result = await postWorkitemComment(req.params.workitemId, content);
    res.json({ ok: true, result });
  } catch (err) {
    next(err);
  }
});

yunxiaoRouter.post('/local-tasks', (req, res) => {
  const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  const category = typeof req.body?.category === 'string' ? req.body.category.trim() : 'Task';
  if (!subject) {
    res.status(400).json({ error: '任务标题不能为空' });
    return;
  }
  const shortId = crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
  const task = createLocalTask({
    id: `local-${shortId.toLowerCase()}`,
    serial_number: `LOCAL-${shortId}`,
    subject,
    description,
    category,
    status_name: '待处理',
    created_at: Date.now(),
  });
  res.json({ task });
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
      error: `该本地任务关联了 ${relatedRuns.length || 1} 条历史运行记录，请先删除对应运行记录后再删除任务，以免留下无法回看的孤儿记录`,
    });
    return;
  }
  res.json({ ok: true });
});
