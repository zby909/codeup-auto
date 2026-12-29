import type {
  CdpStatusResult,
  CliInfo,
  CrossReviewCheckpoint,
  CrossReviewExecutionMode,
  CrossReviewScope,
  CrossUserInterjection,
  DeliveryDraft,
  LinkedWorkspaceDraft,
  LocalTaskInput,
  LocalTaskResult,
  OpenWorktreeTarget,
  PermissionMode,
  QueuedFollowupItem,
  RepoBranchListResult,
  RepoInspection,
  RepoRecord,
  RunBugRecord,
  RunEventRecord,
  RunEventsMeta,
  RunMode,
  RunnerModelsCatalog,
  RunnerType,
  RunRecord,
  RunScreenshotItem,
  RunWorkspaceDiffSummary,
  SafeSettings,
  SafeTestEnvProfile,
  SafeYunxiaoProfile,
  RemoveStorageWorktreeResult,
  StorageCleanupOptions,
  StorageCleanupResult,
  StorageOverview,
  TestAuthType,
  TestBrowserMode,
  TestStorageKind,
  TestVerdict,
  UpdateCheckResult,
  UpdateJobState,
  UploadedAttachment,
  UploadedImage,
  WorkitemDetail,
  WorkitemPrefs,
  WorkitemSummary,
  WorkspaceMode,
  WorktreeDiffResult,
  YunxiaoBugMetaResult,
  YunxiaoCreatedBugResult,
  YunxiaoIdentity,
  YunxiaoProject,
  YunxiaoSprint,
  YunxiaoTestDirectory,
  YunxiaoTestRepo,
  YunxiaoTestcaseSummary,
  YunxiaoWorkitemBrief,
  YunxiaoWorkitemField,
  YunxiaoWorkitemRelationType,
} from './types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const errBody = data as { error?: string; code?: string } | null;
    const errMsg = errBody?.error || `请求失败 (${res.status})`;
    const err = new Error(errMsg) as Error & { status?: number; code?: string; data?: unknown };
    err.status = res.status;
    err.data = data;
    if (errBody?.code) err.code = errBody.code;
    throw err;
  }
  return data as T;
}

export const api = {
  getSettings: () =>
    request<{
      settings: SafeSettings;
      yunxiaoProfiles: SafeYunxiaoProfile[];
      testEnvProfiles: SafeTestEnvProfile[];
      clis: CliInfo[];
    }>('/api/settings'),
  saveSettings: (payload: Record<string, unknown>) =>
    request<{ ok: boolean }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  saveYunxiaoProfile: (payload: {
    id?: string;
    name: string;
    domain?: string;
    token?: string;
    clear_token?: boolean;
    org_id?: string;
    activate?: boolean;
  }) =>
    request<{ ok: boolean; profile: SafeYunxiaoProfile; yunxiaoProfiles: SafeYunxiaoProfile[] }>(
      '/api/settings/yunxiao-profiles',
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  activateYunxiaoProfile: (id: string) =>
    request<{ ok: boolean; profile: SafeYunxiaoProfile; yunxiaoProfiles: SafeYunxiaoProfile[] }>(
      `/api/settings/yunxiao-profiles/${encodeURIComponent(id)}/activate`,
      { method: 'POST' }
    ),
  testYunxiaoProfile: (payload: { id?: string; domain?: string; token?: string; org_id?: string }) =>
    request<{
      ok: boolean;
      userName: string;
      orgId: string;
      orgs: Array<{ id: string; name: string }>;
    }>('/api/settings/yunxiao-profiles/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteYunxiaoProfile: (id: string) =>
    request<{ ok: boolean; yunxiaoProfiles: SafeYunxiaoProfile[] }>(
      `/api/settings/yunxiao-profiles/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  saveTestEnvProfile: (payload: {
    id?: string;
    name: string;
    base_url?: string;
    browser_mode: TestBrowserMode;
    cdp_port?: number;
    auth_type: TestAuthType;
    storage_entries?: Array<{
      id?: string;
      storage: TestStorageKind;
      key: string;
      value: string;
      keep_existing?: boolean;
    }>;
    login_url?: string;
    username?: string;
    password?: string;
    clear_password?: boolean;
    extra_notes?: string;
  }) =>
    request<{ ok: boolean; profile: SafeTestEnvProfile; testEnvProfiles: SafeTestEnvProfile[] }>(
      payload.id
        ? `/api/settings/test-envs/${encodeURIComponent(payload.id)}`
        : '/api/settings/test-envs',
      { method: payload.id ? 'PUT' : 'POST', body: JSON.stringify(payload) }
    ),
  patchTestEnvToken: (
    id: string,
    payload: { entryId?: string; key?: string; storage?: TestStorageKind; value: string }
  ) =>
    request<{ ok: boolean; profile: SafeTestEnvProfile; testEnvProfiles: SafeTestEnvProfile[] }>(
      `/api/settings/test-envs/${encodeURIComponent(id)}/token`,
      { method: 'PATCH', body: JSON.stringify(payload) }
    ),
  deleteTestEnvProfile: (id: string) =>
    request<{ ok: boolean; testEnvProfiles: SafeTestEnvProfile[] }>(
      `/api/settings/test-envs/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  getCdpStatus: (port = 9222) =>
    request<CdpStatusResult>(`/api/settings/cdp/status?port=${encodeURIComponent(String(port))}`),
  launchCdpBrowser: (payload: { port?: number; initialUrl?: string }) =>
    request<CdpStatusResult & { ok: boolean; launched: boolean; executablePath?: string; userDataDir?: string }>(
      '/api/settings/cdp/launch',
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  refreshClis: () => request<{ clis: CliInfo[] }>('/api/settings/clis?force=1'),
  getModelsCatalog: (force = false) =>
    request<RunnerModelsCatalog>(`/api/settings/models${force ? '?force=1' : ''}`),
  parseYunxiaoUrl: (url: string, save = true) =>
    request<{
      projectId?: string;
      sprintId?: string;
      workitemId?: string;
      testRepoId?: string;
      testDirectoryId?: string;
      testcaseId?: string;
    }>('/api/settings/parse-url', { method: 'POST', body: JSON.stringify({ url, save }) }),

  getIdentity: (force = false) =>
    request<YunxiaoIdentity>(`/api/yunxiao/identity${force ? '?force=1' : ''}`),
  listProjects: () =>
    request<{ projects: YunxiaoProject[] }>('/api/yunxiao/projects'),
  listSprints: (projectId: string) =>
    request<{ sprints: YunxiaoSprint[] }>(
      `/api/yunxiao/projects/${encodeURIComponent(projectId)}/sprints`
    ),
  getProjectBugMeta: (projectId: string) =>
    request<YunxiaoBugMetaResult>(
      `/api/yunxiao/projects/${encodeURIComponent(projectId)}/bug-meta`
    ),
  listWorkitemTypeFields: (projectId: string, typeId: string) =>
    request<{ fields: YunxiaoWorkitemField[] }>(
      `/api/yunxiao/projects/${encodeURIComponent(projectId)}/workitem-types/${encodeURIComponent(typeId)}/fields`
    ),
  searchProjectWorkitemsBrief: (
    projectId: string,
    opts?: { category?: string; keyword?: string; limit?: number }
  ) => {
    const q = new URLSearchParams();
    if (opts?.category) q.set('category', opts.category);
    if (opts?.keyword?.trim()) q.set('keyword', opts.keyword.trim());
    if (opts?.limit) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<{ items: YunxiaoWorkitemBrief[]; mode: 'live' | 'mock'; warning?: string }>(
      `/api/yunxiao/projects/${encodeURIComponent(projectId)}/workitems-brief${qs ? `?${qs}` : ''}`
    );
  },
  createYunxiaoBug: (payload: {
    spaceId: string;
    workitemTypeId: string;
    subject: string;
    description: string;
    assignedTo: string;
    verifier?: string;
    participants?: string[];
    sprint?: string;
    customFieldValues?: Record<string, string>;
    runId?: string;
    workitemId?: string;
    expectedProfileId?: string;
    expectedOrgId?: string;
    expectedUserId?: string;
    embedImagePaths?: string[];
    relatedWorkitems?: Array<{
      workitemId: string;
      relationType?: YunxiaoWorkitemRelationType;
      label?: string;
    }>;
  }) =>
    request<{ ok: boolean; bug: YunxiaoCreatedBugResult; runBug?: RunBugRecord }>('/api/yunxiao/bugs', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listWorkitems: (projectId: string, sprintId?: string) => {
    const q = new URLSearchParams();
    if (projectId) q.set('projectId', projectId);
    if (sprintId !== undefined) q.set('sprintId', sprintId);
    return request<{
      items: WorkitemSummary[];
      total: number;
      mode: 'live' | 'mock';
      yunxiaoError?: string;
      partial?: boolean;
    }>(`/api/yunxiao/workitems?${q.toString()}`);
  },
  listTestRepos: () =>
    request<{ repos: YunxiaoTestRepo[]; mode: 'live' | 'mock' }>('/api/yunxiao/testhub/repos'),
  listTestDirectories: (repoId: string) =>
    request<{ directories: YunxiaoTestDirectory[]; mode: 'live' | 'mock' }>(
      `/api/yunxiao/testhub/repos/${encodeURIComponent(repoId)}/directories`
    ),
  searchTestcases: (
    repoId: string,
    opts?: {
      directoryId?: string;
      keyword?: string;
      onlyMine?: boolean;
      page?: number;
      perPage?: number;
    }
  ) => {
    const q = new URLSearchParams();
    if (opts?.directoryId) q.set('directoryId', opts.directoryId);
    if (opts?.keyword?.trim()) q.set('keyword', opts.keyword.trim());
    if (opts?.onlyMine) q.set('onlyMine', '1');
    if (opts?.page) q.set('page', String(opts.page));
    if (opts?.perPage) q.set('perPage', String(opts.perPage));
    const qs = q.toString();
    return request<{
      items: YunxiaoTestcaseSummary[];
      total: number;
      page: number;
      perPage: number;
      mode: 'live' | 'mock';
    }>(`/api/yunxiao/testhub/repos/${encodeURIComponent(repoId)}/testcases${qs ? `?${qs}` : ''}`);
  },
  getWorkitemDetail: (workitemId: string) =>
    request<{
      workitem: WorkitemDetail;
      runs: RunRecord[];
      prefs: WorkitemPrefs | null;
      runBugs?: RunBugRecord[];
    }>(`/api/yunxiao/workitems/${encodeURIComponent(workitemId)}`),
  saveWorkitemPrefs: (
    workitemId: string,
    payload: Partial<WorkitemPrefs> & { updateLastUsed?: boolean }
  ) =>
    request<{ ok: boolean; updated_at: number }>(
      `/api/yunxiao/workitems/${encodeURIComponent(workitemId)}/prefs`,
      { method: 'PUT', body: JSON.stringify(payload) }
    ),
  updateWorkitemStatus: (
    workitemId: string,
    statusId: string,
    expected?: { expectedProfileId?: string; expectedOrgId?: string; expectedUserId?: string }
  ) =>
    request<{ ok: boolean; workitem?: WorkitemSummary }>(
      `/api/yunxiao/workitems/${encodeURIComponent(workitemId)}/status`,
      {
        method: 'PUT',
        body: JSON.stringify({
          statusId,
          ...(expected?.expectedProfileId ? { expectedProfileId: expected.expectedProfileId } : {}),
          ...(expected?.expectedOrgId ? { expectedOrgId: expected.expectedOrgId } : {}),
          ...(expected?.expectedUserId ? { expectedUserId: expected.expectedUserId } : {}),
        }),
      }
    ),
  postWorkitemComment: (
    workitemId: string,
    content: string,
    expected?: { expectedProfileId?: string; expectedOrgId?: string; expectedUserId?: string }
  ) =>
    request<{ ok: boolean }>(
      `/api/yunxiao/workitems/${encodeURIComponent(workitemId)}/comments`,
      {
        method: 'POST',
        body: JSON.stringify({
          content,
          ...(expected?.expectedProfileId ? { expectedProfileId: expected.expectedProfileId } : {}),
          ...(expected?.expectedOrgId ? { expectedOrgId: expected.expectedOrgId } : {}),
          ...(expected?.expectedUserId ? { expectedUserId: expected.expectedUserId } : {}),
        }),
      }
    ),
  createLocalTask: (input: LocalTaskInput) =>
    request<LocalTaskResult>('/api/yunxiao/local-tasks', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateLocalTask: (
    id: string,
    patch: Partial<LocalTaskInput> & { expectedUpdatedAt?: number; statusId?: string; statusName?: string; pinned?: boolean }
  ) =>
    request<LocalTaskResult>(`/api/yunxiao/local-tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteLocalTask: (id: string) =>
    request<{ ok: boolean }>(`/api/yunxiao/local-tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  listRepos: (inspect = false) =>
    request<{ repos: RepoRecord[] }>(`/api/repos${inspect ? '?inspect=1' : ''}`),
  inspectRepo: (localPath: string) =>
    request<RepoInspection>('/api/repos/inspect', {
      method: 'POST',
      body: JSON.stringify({ localPath }),
    }),
  pickRepoFolder: () =>
    request<{ cancelled: boolean; path: string; inspection: RepoInspection | null }>(
      '/api/repos/pick-folder',
      { method: 'POST' }
    ),
  saveRepo: (repo: Partial<RepoRecord>) =>
    request<{ repo: RepoRecord; inspection: RepoInspection }>('/api/repos', {
      method: 'POST',
      body: JSON.stringify(repo),
    }),
  listRepoBranches: (repoId: string, refresh = false) =>
    request<RepoBranchListResult>(
      `/api/repos/${encodeURIComponent(repoId)}/branches${refresh ? '?refresh=1' : ''}`
    ),
  deleteRepo: (id: string) =>
    request<{ ok: boolean }>(`/api/repos/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  uploadImage: (dataUrl: string, name?: string) =>
    request<{ image: UploadedImage }>('/api/uploads/image', {
      method: 'POST',
      body: JSON.stringify({ dataUrl, name }),
    }),
  uploadFile: (name: string, dataBase64: string) =>
    request<{ file: UploadedAttachment }>('/api/uploads/file', {
      method: 'POST',
      body: JSON.stringify({ name, dataBase64 }),
    }),
  previewUploadedFile: (filename: string) =>
    request<{
      filename: string;
      name: string;
      charCount: number;
      content: string;
      truncated: boolean;
    }>(`/api/uploads/file/${encodeURIComponent(filename)}/preview`),
  deleteUploadedImage: (filename: string) =>
    request<{ ok: boolean }>(`/api/uploads/${encodeURIComponent(filename)}`, {
      method: 'DELETE',
    }),

  listRuns: (workitemId?: string, opts?: { signal?: AbortSignal }) =>
    request<{ runs: RunRecord[]; activeRunIds: string[]; serverInstanceId?: string }>(
      workitemId ? `/api/runs?workitemId=${encodeURIComponent(workitemId)}` : '/api/runs',
      opts?.signal ? { signal: opts.signal } : undefined
    ),
  startRun: (payload: {
    workitemId: string;
    repoId?: string;
    testEnvId?: string;
    retestOfRunId?: string;
    runner: RunnerType;
    model?: string;
    effort?: string;
    permissionMode?: PermissionMode;
    workspaceMode?: WorkspaceMode;
    linkedWorkspaces?: LinkedWorkspaceDraft[];
    mode: RunMode;
    baseBranch?: string;
    userNotes?: string;
    userImageFiles?: string[];
    userAttachmentFiles?: string[];
    userImages?: UploadedImage[];
    userAttachments?: UploadedAttachment[];
  }) =>
    request<{ run: RunRecord }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateRunContext: (
    runId: string,
    payload: {
      user_notes?: string;
      base_user_notes?: string;
      user_images?: UploadedImage[];
      add_images?: UploadedImage[];
      remove_image_filenames?: string[];
      user_attachments?: UploadedAttachment[];
      add_attachments?: UploadedAttachment[];
      remove_attachment_filenames?: string[];
      expected_context_revision?: number;
    }
  ) =>
    request<{ ok: boolean; run: RunRecord }>(
      `/api/runs/${encodeURIComponent(runId)}/context`,
      { method: 'PATCH', body: JSON.stringify(payload) }
    ),
  updateRunVerdict: (runId: string, verdict: TestVerdict) =>
    request<{ ok: boolean; run: RunRecord }>(
      `/api/runs/${encodeURIComponent(runId)}/verdict`,
      { method: 'PATCH', body: JSON.stringify({ verdict }) }
    ),
  listRunScreenshots: (runId: string, opts?: { reportEventSeq?: number }) => {
    const qs =
      typeof opts?.reportEventSeq === 'number' && opts.reportEventSeq > 0
        ? `?reportEventSeq=${encodeURIComponent(String(opts.reportEventSeq))}`
        : '';
    return request<{
      screenshots: RunScreenshotItem[];
      worktreePath: string;
      screenshotsDir?: string;
      openDir?: string;
    }>(
      `/api/runs/${encodeURIComponent(runId)}/screenshots${qs}`
    );
  },
  openRunScreenshots: (
    runId: string,
    opts?: { screenshotPath?: string; reportEventSeq?: number }
  ) => {
    const payload: Record<string, unknown> = {};
    if (opts?.screenshotPath) payload.screenshotPath = opts.screenshotPath;
    if (typeof opts?.reportEventSeq === 'number' && opts.reportEventSeq > 0) {
      payload.reportEventSeq = opts.reportEventSeq;
    }
    return request<{
      ok: boolean;
      target: 'explorer';
      directory: string;
      source?: string;
      launched: string;
      path: string;
    }>(
      `/api/runs/${encodeURIComponent(runId)}/open-screenshots`,
      {
        method: 'POST',
        ...(Object.keys(payload).length > 0 ? { body: JSON.stringify(payload) } : {}),
      }
    );
  },
  getRun: (runId: string, opts?: { limit?: number; all?: boolean }) => {
    const q = new URLSearchParams();
    if (opts?.limit) q.set('limit', String(opts.limit));
    if (opts?.all) q.set('all', '1');
    const qs = q.toString();
    return request<{
      run: RunRecord;
      serverInstanceId?: string;
      events: RunEventRecord[];
      eventsMeta?: RunEventsMeta;
      active: boolean;
      worktreeExists?: boolean;
      missingWorkspaceIds?: string[];
      crossCheckpoint?: CrossReviewCheckpoint | null;
      queue?: QueuedFollowupItem[];
      runBugs?: RunBugRecord[];
      workitemBugs?: RunBugRecord[];
    }>(`/api/runs/${encodeURIComponent(runId)}${qs ? `?${qs}` : ''}`);
  },
  getRunEventsOlder: (
    runId: string,
    beforeSeq: number,
    opts?: { limit?: number; all?: boolean }
  ) => {
    const q = new URLSearchParams({ beforeSeq: String(beforeSeq) });
    if (opts?.limit) q.set('limit', String(opts.limit));
    if (opts?.all) q.set('all', '1');
    return request<{
      events: RunEventRecord[];
      eventsMeta: RunEventsMeta;
    }>(`/api/runs/${encodeURIComponent(runId)}/events?${q.toString()}`);
  },
  getRunEventsAfter: (runId: string, afterSeq: number, limit = 500) => {
    const q = new URLSearchParams({
      afterSeq: String(afterSeq),
      limit: String(limit),
    });
    return request<{
      events: RunEventRecord[];
      hasMoreAfter: boolean;
      total: number;
    }>(`/api/runs/${encodeURIComponent(runId)}/events?${q.toString()}`);
  },
  continueRun: (
    runId: string,
    payload: {
      message: string;
      mode?: RunMode;
      runner?: RunnerType;
      model?: string;
      effort?: string;
      permissionMode?: PermissionMode;
      userImageFiles?: string[];
      userAttachmentFiles?: string[];
    }
  ) =>
    request<{ run: RunRecord; queue?: QueuedFollowupItem[] }>(
      `/api/runs/${encodeURIComponent(runId)}/continue`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  getRunQueue: (runId: string) =>
    request<{ queue: QueuedFollowupItem[] }>(
      `/api/runs/${encodeURIComponent(runId)}/queue`
    ),
  enqueueRunFollowup: (
    runId: string,
    payload: {
      message: string;
      mode?: RunMode;
      runner?: RunnerType;
      model?: string;
      effort?: string;
      permissionMode?: PermissionMode;
      userImageFiles?: string[];
      userAttachmentFiles?: string[];
    }
  ) =>
    request<{
      mode: 'queued' | 'started';
      item?: QueuedFollowupItem;
      run?: RunRecord;
      queue: QueuedFollowupItem[];
    }>(`/api/runs/${encodeURIComponent(runId)}/queue`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  steerRun: (
    runId: string,
    payload: {
      message: string;
      mode?: RunMode;
      runner?: RunnerType;
      model?: string;
      effort?: string;
      permissionMode?: PermissionMode;
      userImageFiles?: string[];
      userAttachmentFiles?: string[];
    }
  ) =>
    request<{ run: RunRecord; queue: QueuedFollowupItem[] }>(
      `/api/runs/${encodeURIComponent(runId)}/steer`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  runQueuedFollowupNow: (runId: string, itemId: string) =>
    request<{ run: RunRecord; queue: QueuedFollowupItem[] }>(
      `/api/runs/${encodeURIComponent(runId)}/queue/${encodeURIComponent(itemId)}/run-now`,
      { method: 'POST' }
    ),
  completeRun: (runId: string) =>
    request<{ ok: boolean; run: RunRecord }>(
      `/api/runs/${encodeURIComponent(runId)}/complete`,
      { method: 'POST' }
    ),
  removeQueuedFollowup: (runId: string, itemId: string) =>
    request<{ ok: boolean; removed: QueuedFollowupItem | null; queue: QueuedFollowupItem[] }>(
      `/api/runs/${encodeURIComponent(runId)}/queue/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' }
    ),
  clearRunQueue: (runId: string) =>
    request<{ ok: boolean; queue: QueuedFollowupItem[] }>(
      `/api/runs/${encodeURIComponent(runId)}/queue`,
      { method: 'DELETE' }
    ),
  abortRun: (runId: string) =>
    request<{ ok: boolean; aborted: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}/abort`,
      { method: 'POST' }
    ),
  getRunDiffs: (runId: string, opts?: { scope?: CrossReviewScope; includeWorkspaceId?: string }) => {
    const params = new URLSearchParams();
    if (opts?.scope) params.set('scope', opts.scope);
    if (opts?.includeWorkspaceId) params.set('includeWorkspaceId', opts.includeWorkspaceId);
    const qs = params.toString();
    return request<{
      scope: CrossReviewScope;
      workspaces?: RunWorkspaceDiffSummary[];
      diffs?: RunWorkspaceDiffSummary[];
      activeDiff?: WorktreeDiffResult | null;
      aggregatedFingerprint?: string;
    }>(`/api/runs/${encodeURIComponent(runId)}/diffs${qs ? `?${qs}` : ''}`);
  },
  getRunDiff: (runId: string, opts?: { workspaceId?: string; scope?: CrossReviewScope }) => {
    const q = new URLSearchParams();
    if (opts?.workspaceId) q.set('workspaceId', opts.workspaceId);
    if (opts?.scope) q.set('scope', opts.scope);
    const qs = q.toString();
    return request<{ diff: WorktreeDiffResult; workspaceId?: string; repoName?: string }>(
      `/api/runs/${encodeURIComponent(runId)}/diff${qs ? `?${qs}` : ''}`
    );
  },
  isolateRunDeps: (runId: string, workspaceId?: string) =>
    request<{ ok: boolean; message: string; unlinkedPaths: string[]; workspaceId?: string }>(
      `/api/runs/${encodeURIComponent(runId)}/isolate-deps`,
      { method: 'POST', body: JSON.stringify(workspaceId ? { workspaceId } : {}) }
    ),
  draftDelivery: (
    runId: string,
    target: 'commit' | 'comment' | 'all' = 'all',
    workspaceId?: string
  ) =>
    request<{ draft: DeliveryDraft }>(
      `/api/runs/${encodeURIComponent(runId)}/draft-delivery`,
      {
        method: 'POST',
        body: JSON.stringify({ target, ...(workspaceId ? { workspaceId } : {}) }),
      }
    ),
  commitPush: (runId: string, commitMessage: string, push: boolean, workspaceId?: string) =>
    request<{
      committed: boolean;
      pushed: boolean;
      commitHash: string;
      output: string;
      workspaceId?: string;
      repoName?: string;
    }>(`/api/runs/${encodeURIComponent(runId)}/commit-push`, {
      method: 'POST',
      body: JSON.stringify({ commitMessage, push, ...(workspaceId ? { workspaceId } : {}) }),
    }),
  mergeLocal: (
    runId: string,
    payload: {
      sourceBranch?: string;
      targetBranch: string;
      pushTarget: boolean;
      allowReleaseTarget?: boolean;
      workspaceId?: string;
    }
  ) =>
    request<{
      sourceBranch: string;
      targetBranch: string;
      pushed: boolean;
      strategy?: 'existing-worktree' | 'temporary-worktree' | 'push-only';
      localMerged?: boolean;
      localResultPresent?: boolean;
      pushPerformed?: boolean;
      alreadyDelivered?: boolean;
      pushStatus?: 'not-requested' | 'succeeded' | 'failed' | 'unknown';
      targetWorktreePath?: string;
      sourceSha?: string;
      targetSha?: string;
      retryablePush?: boolean;
      pushError?: string;
      warnings?: string[];
      warningCodes?: string[];
      restoredBranch?: string;
      output: string;
      workspaceId?: string;
      repoName?: string;
    }>(`/api/runs/${encodeURIComponent(runId)}/merge-local`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  createMr: (
    runId: string,
    payload: {
      title: string;
      description: string;
      codeupRepoId?: string;
      expectedProfileId?: string;
      expectedOrgId?: string;
      expectedUserId?: string;
      sourceBranch?: string;
      targetBranch?: string;
      workspaceId?: string;
    }
  ) =>
    request<{ mr: { webUrl: string; localId?: number }; workspaceId?: string; repoName?: string }>(
      `/api/runs/${encodeURIComponent(runId)}/create-mr`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  cleanupRun: (runId: string, deleteBranch = false, workspaceId?: string) =>
    request<{ ok: boolean }>(`/api/runs/${encodeURIComponent(runId)}/cleanup`, {
      method: 'POST',
      body: JSON.stringify({ deleteBranch, ...(workspaceId ? { workspaceId } : {}) }),
    }),
  recreateRunWorktree: (runId: string, workspaceId?: string) =>
    request<{
      run: RunRecord;
      worktree: {
        worktreePath: string;
        branchName: string;
        baseBranch: string;
        baseRef: string;
        fetchNote: string;
      };
    }>(`/api/runs/${encodeURIComponent(runId)}/recreate-worktree`, {
      method: 'POST',
      body: JSON.stringify(workspaceId ? { workspaceId } : {}),
    }),
  cleanupCompletedRuns: (runIds?: string[]) =>
    request<{
      ok: boolean;
      cleaned: number;
      skippedProtected?: number;
      skippedReasons?: { dirty: number; resumable: number; queued: number };
    }>('/api/runs/cleanup-completed', {
      method: 'POST',
      body: JSON.stringify(runIds ? { runIds } : {}),
    }),
  openRunWorktree: (runId: string, target: OpenWorktreeTarget, workspaceId?: string) =>
    request<{ ok: boolean; target: OpenWorktreeTarget; launched: string; path: string; multiRoot?: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}/open`,
      {
        method: 'POST',
        body: JSON.stringify({ target, ...(workspaceId ? { workspaceId } : {}) }),
      }
    ),
  openRunFile: (runId: string, filePath: string) =>
    request<{ ok: boolean; launched: string; path: string }>(
      `/api/runs/${encodeURIComponent(runId)}/open-file`,
      {
        method: 'POST',
        body: JSON.stringify({ path: filePath }),
      }
    ),
  revertRunFile: (runId: string, filePath: string, oldPath?: string, workspaceId?: string) =>
    request<{ ok: boolean; action: 'reverted' | 'deleted'; filePath: string; workspaceId?: string }>(
      `/api/runs/${encodeURIComponent(runId)}/revert-file`,
      {
        method: 'POST',
        body: JSON.stringify({
          filePath,
          ...(oldPath ? { oldPath } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        }),
      }
    ),
  reviewRunDiff: (
    runId: string,
    payload: {
      runner: RunnerType;
      model?: string;
      effort?: string;
      autoFix?: boolean;
      untilPass?: boolean;
      maxFixRounds?: number;
      customPrompt?: string;
      reviewScope?: CrossReviewScope;
      reviewExecutionMode?: CrossReviewExecutionMode;
    }
  ) =>
    request<{ ok: boolean; run: RunRecord; crossSessionId: string }>(
      `/api/runs/${encodeURIComponent(runId)}/review-diff`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  resumeCrossReview: (runId: string) =>
    request<{ ok: boolean; run: RunRecord; crossSessionId: string }>(
      `/api/runs/${encodeURIComponent(runId)}/review-diff/resume`,
      { method: 'POST' }
    ),
  acknowledgeCrossIntegrity: (runId: string) =>
    request<{ ok: boolean; run: RunRecord }>(
      `/api/runs/${encodeURIComponent(runId)}/review-diff/acknowledge-integrity`,
      { method: 'POST' }
    ),
  interjectCrossReview: (
    runId: string,
    payload: {
      message: string;
      userImageFiles?: string[];
      interruptCurrent?: boolean;
    }
  ) =>
    request<{
      ok: boolean;
      mode: 'interrupted' | 'next_handoff';
      interjection: CrossUserInterjection;
      run: RunRecord;
    }>(`/api/runs/${encodeURIComponent(runId)}/review-diff/interject`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteRun: (runId: string, force = false) =>
    request<{ ok: boolean; worktreeWarning?: string }>(
      `/api/runs/${encodeURIComponent(runId)}${force ? '?force=1' : ''}`,
      { method: 'DELETE' }
    ),

  // Storage stats & safe one-click cleanup
  getStorageOverview: () => request<StorageOverview>('/api/settings/storage'),
  cleanupStorage: (options: StorageCleanupOptions) =>
    request<StorageCleanupResult>('/api/settings/storage/cleanup', {
      method: 'POST',
      body: JSON.stringify(options),
    }),
  removeStorageWorktree: (name: string, opts?: { metadataOnly?: boolean }) =>
    request<RemoveStorageWorktreeResult>('/api/settings/storage/worktree/remove', {
      method: 'POST',
      body: JSON.stringify({
        name,
        ...(opts?.metadataOnly ? { metadataOnly: true } : {}),
      }),
    }),
  cleanupMergeWorktrees: () =>
    request<import('./types').CleanupMergeWorktreesResult>(
      '/api/settings/storage/cleanup-merge-worktrees',
      { method: 'POST' }
    ),

  // Self-updater (GitHub public repo / git pull dual-mode)
  checkUpdates: (force = false) =>
    request<{ update: UpdateCheckResult; job: UpdateJobState }>(
      `/api/updater/check${force ? '?force=1' : ''}`
    ),
  getUpdateStatus: () => request<{ job: UpdateJobState }>('/api/updater/status'),
  applyUpdate: () =>
    request<{ job: UpdateJobState }>('/api/updater/apply', {
      method: 'POST',
    }),
  healthCheck: () =>
    request<{
      ok: boolean;
      pid?: number;
      activeRunCount?: number;
      activeWriteOps?: number;
      updating?: boolean;
      time: string;
    }>('/api/health'),
};
