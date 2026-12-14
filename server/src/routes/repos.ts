import crypto from 'node:crypto';
import { Router } from 'express';
import { isProtectedBranch, normalizeBranchName } from '../config.js';
import {
  countRunsByRepoId,
  deleteRepo,
  getRepoById,
  listRepos,
  upsertRepo,
  type WorktreeDepsMode,
} from '../db/index.js';
import {
  inspectGitRepo,
  isSafeBranchName,
  listRepoBranches,
  pickLocalFolderDialog,
} from '../git/service.js';
import { hasActiveRunForRepo } from '../runners/manager.js';
import { normalizePhysicalRepoKey } from '../runners/runtime-state.js';

export const reposRouter = Router();

reposRouter.get('/', async (req, res, next) => {
  try {
    const repos = listRepos();
    const withStatus = req.query.inspect === '1';
    if (!withStatus) {
      res.json({ repos });
      return;
    }
    const enriched = await Promise.all(
      repos.map(async (r) => ({
        ...r,
        inspection: await inspectGitRepo(r.local_path),
      }))
    );
    res.json({ repos: enriched });
  } catch (err) {
    next(err);
  }
});

reposRouter.post('/inspect', async (req, res, next) => {
  try {
    const localPath = typeof req.body?.localPath === 'string' ? req.body.localPath.trim() : '';
    const inspection = await inspectGitRepo(localPath);
    res.json(inspection);
  } catch (err) {
    next(err);
  }
});

reposRouter.post('/pick-folder', async (_req, res, next) => {
  try {
    const pickedPath = await pickLocalFolderDialog();
    if (!pickedPath) {
      res.json({ cancelled: true, path: '', inspection: null });
      return;
    }
    const inspection = await inspectGitRepo(pickedPath);
    res.json({ cancelled: false, path: pickedPath, inspection });
  } catch (err) {
    next(err);
  }
});

reposRouter.post('/', async (req, res, next) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const name = String(body.name || '').trim();
    const localPath = String(body.local_path || '').trim();
    const baseBranch =
      normalizeBranchName(String(body.base_branch || 'develop')) || 'develop';
    const branchPrefix = String(body.branch_prefix || 'ai/').trim() || 'ai/';
    const checkCommand = String(body.check_command || '').trim();
    const codeupRepoId = String(body.codeup_repo_id || '').trim();
    const extraRules = String(body.extra_rules || '').trim();
    const rawDepsMode = typeof body.worktree_deps_mode === 'string' ? body.worktree_deps_mode.trim() : '';
    const protectedBranches =
      typeof body.protected_branches === 'string' ? body.protected_branches.trim() : '';
    const releaseBranches =
      typeof body.release_branches === 'string' ? body.release_branches.trim() : '';
    const branchRules = {
      protected_branches: protectedBranches,
      release_branches: releaseBranches,
    };

    if (!name || !localPath) {
      res.status(400).json({ error: '项目名称和本地目录路径不能为空' });
      return;
    }

    const inspection = await inspectGitRepo(localPath);
    if (!inspection.valid) {
      res.status(400).json({ error: `本地路径校验失败：${inspection.error}` });
      return;
    }
    const isGitRepo = inspection.isGitRepo !== false;

    if (isGitRepo) {
      if (!isSafeBranchName(baseBranch)) {
        res.status(400).json({ error: `基准分支名称无效：${baseBranch}` });
        return;
      }
      const cleanPrefix = branchPrefix.replace(/\/+$/, '');
      if (!cleanPrefix || !isSafeBranchName(cleanPrefix)) {
        res.status(400).json({ error: `分支前缀名称无效：${branchPrefix}` });
        return;
      }
      if (isProtectedBranch(baseBranch, branchRules)) {
        res.status(400).json({
          error: `基准分支 (${baseBranch}) 命中了当前仓库的受保护/发布分支规则，请改用其他开发分支或先调整下方分支保护规则`,
        });
        return;
      }
    }

    const existingId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : '';
    const existing = existingId ? getRepoById(existingId) : undefined;
    const canonicalLocalPath = inspection.topLevelPath || localPath;
    const incomingPhysKey = normalizePhysicalRepoKey(canonicalLocalPath);
    if (
      existing &&
      normalizePhysicalRepoKey(existing.local_path) !== incomingPhysKey &&
      countRunsByRepoId(existing.id) > 0
    ) {
      res.status(409).json({
        error: '该项目已有历史运行记录，不允许原地更改本地目录路径，以免历史任务关联到错误目录；请新增独立项目配置',
      });
      return;
    }
    const duplicate = listRepos().find(
      (r) => r.id !== existing?.id && normalizePhysicalRepoKey(r.local_path) === incomingPhysKey
    );
    if (duplicate) {
      res.status(409).json({
        error: `该本地目录（或其子目录）已被「${duplicate.name}」登记，请直接复用或编辑已有项目配置，避免重复绑定同一目录`,
      });
      return;
    }
    const worktreeDepsMode: WorktreeDepsMode = !isGitRepo
      ? 'none'
      : rawDepsMode === 'auto' ||
          rawDepsMode === 'install' ||
          rawDepsMode === 'link' ||
          rawDepsMode === 'none'
        ? rawDepsMode
        : existing?.worktree_deps_mode || 'auto';
    const repo = upsertRepo({
      id: existing?.id || crypto.randomUUID().replace(/-/g, '').slice(0, 12),
      name,
      local_path: canonicalLocalPath,
      is_git: isGitRepo,
      base_branch: isGitRepo ? baseBranch : '',
      branch_prefix: isGitRepo ? branchPrefix : '',
      check_command: checkCommand,
      codeup_repo_id: isGitRepo ? codeupRepoId : '',
      extra_rules: extraRules,
      worktree_deps_mode: worktreeDepsMode,
      protected_branches: isGitRepo ? protectedBranches : '',
      release_branches: isGitRepo ? releaseBranches : '',
      created_at: existing?.created_at || Date.now(),
    });

    res.json({ repo, inspection });
  } catch (err) {
    next(err);
  }
});

reposRouter.get('/:id/branches', async (req, res, next) => {
  try {
    const repo = getRepoById(req.params.id);
    if (!repo) {
      res.status(404).json({ error: '未找到关联本地项目/仓库' });
      return;
    }
    if (!repo.is_git) {
      res.json({
        isGitRepo: false,
        currentBranch: '',
        baseBranch: '',
        branches: [],
      });
      return;
    }
    const refreshRemote = req.query.refresh === '1';
    const result = await listRepoBranches(repo.local_path, {
      baseBranch: repo.base_branch,
      refreshRemote,
      branchRules: repo,
    });
    res.json({ isGitRepo: true, ...result });
  } catch (err) {
    next(err);
  }
});

reposRouter.delete('/:id', (req, res) => {
  if (hasActiveRunForRepo(req.params.id)) {
    res.status(409).json({ error: '该仓库当前有正在执行的 AI 任务，请先停止任务后再删除仓库配置' });
    return;
  }
  deleteRepo(req.params.id);
  res.json({ ok: true });
});
