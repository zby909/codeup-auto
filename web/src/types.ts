export type RunnerType = 'agy' | 'codex' | 'claude' | 'pi';
export type RunMode = 'plan' | 'execute';
export type PermissionMode = 'workspace' | 'full' | 'readonly';
export type WorkspaceMode = 'worktree' | 'direct';
export type WorkspaceAccess = 'write' | 'readonly';
export type WorkspaceRole = 'primary' | 'linked';
export type WorkspaceDeliveryStatus =
  | 'pending'
  | 'local_committed'
  | 'pushed'
  | 'merged'
  | 'mr_created'
  | 'skipped';

export interface LinkedWorkspaceDraft {
  repoId: string;
  access: WorkspaceAccess;
  workspaceMode: WorkspaceMode;
  baseBranch?: string;
}

export interface RunWorkspaceRecord {
  id: string;
  run_id: string;
  repo_id: string;
  repo_name: string;
  source_path: string;
  is_git: boolean;
  role: WorkspaceRole;
  access: WorkspaceAccess;
  workspace_mode: WorkspaceMode;
  worktree_path: string;
  branch_name: string;
  base_branch: string;
  mr_url: string;
  delivery_status: WorkspaceDeliveryStatus;
  sort_order: number;
  created_at: number;
}

export interface RunWorkspaceDiffSummary {
  workspaceId: string;
  repoId: string;
  repoName: string;
  role: WorkspaceRole;
  access: WorkspaceAccess;
  workspaceMode: WorkspaceMode;
  isGit: boolean;
  branchName: string;
  baseBranch: string;
  exists: boolean;
  hasUncommitted: boolean;
  commitCountAhead: number;
  fileCount: number;
  uncommittedFileCount?: number;
  additions: number;
  deletions: number;
  deliveryStatus: WorkspaceDeliveryStatus;
  mrUrl: string;
  fingerprint?: string;
}
export type ThemeMode = 'light' | 'dark' | 'system';
export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_review'
  | 'completed'
  | 'failed'
  | 'aborted';

export interface CliSkillItem {
  name: string;
  description: string;
  source: 'user' | 'shared' | 'config';
  sourceLabel: string;
  path: string;
  fullPath: string;
}

export interface CliPluginItem {
  id: string;
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  source: 'user' | 'remote' | 'bundled' | 'runtime' | 'extension';
  sourceLabel: string;
  path: string;
  fullPath: string;
}

export interface CliMcpItem {
  name: string;
  transport: 'stdio' | 'http' | 'unknown';
  enabled: boolean;
  source: 'user' | 'plugin';
  sourceLabel: string;
  path: string;
  fullPath: string;
  target?: string;
  description?: string;
}

export interface CliScannedLocation {
  kind: 'skills' | 'mcp' | 'plugins';
  label: string;
  path: string;
  fullPath: string;
  exists: boolean;
}

export interface CliCapabilities {
  skills: CliSkillItem[];
  plugins: CliPluginItem[];
  mcps: CliMcpItem[];
  locations: CliScannedLocation[];
}

export interface CliInfo {
  id: RunnerType;
  name: string;
  available: boolean;
  version: string;
  commandPath: string;
  hint: string;
  capabilities?: CliCapabilities;
}

export interface ModelOption {
  id: string;
  label: string;
  meta?: string;
  efforts?: string[];
  defaultEffort?: string;
  variantMap?: Record<string, string>;
}

export interface RunnerModelsCatalog {
  models: Record<RunnerType, ModelOption[]>;
  defaults: Record<RunnerType, string>;
  efforts: Record<RunnerType, string[]>;
}

export interface RunUsageTelemetry {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
  duration_seconds?: number;
  verified?: boolean;
}

export interface SafeYunxiaoProfile {
  id: string;
  name: string;
  domain: string;
  org_id: string;
  project_id: string;
  sprint_id: string;
  has_token: boolean;
  token_masked: string;
  token_source: string;
  is_active: boolean;
  updated_at: number;
}

export type TestBrowserMode = 'fresh_headed' | 'fresh_headless' | 'cdp_reuse';
export type TestAuthType = 'none' | 'storage' | 'credentials';
export type TestStorageKind = 'localStorage' | 'sessionStorage' | 'cookie';
export type TestVerdict = '' | 'pass' | 'fail' | 'blocked';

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

export interface CdpStatusResult {
  reachable: boolean;
  port: number;
  browser?: string;
  webSocketDebuggerUrl?: string;
  tabsCount?: number;
  error?: string;
}

export type QuickPromptSource = 'system' | 'custom';

export interface QuickPromptPreset {
  label: string;
  text: string;
  source?: QuickPromptSource;
}

export interface SafeSettings {
  active_yunxiao_profile_id?: string;
  yunxiao_domain: string;
  yunxiao_org_id: string;
  yunxiao_project_id: string;
  yunxiao_sprint_id: string;
  yunxiao_use_mock: boolean;
  has_yunxiao_token: boolean;
  yunxiao_token_source: string;
  yunxiao_token_masked: string;
  default_runner: RunnerType;
  default_permission_mode?: PermissionMode;
  last_used_repo_id?: string;
  last_used_test_env_id?: string;
  last_used_runner?: string;
  last_used_model?: string;
  last_used_effort?: string;
  last_used_permission_mode?: string;
  agy_model: string;
  codex_model: string;
  claude_model?: string;
  pi_provider: string;
  pi_model: string;
  openai_base_url: string;
  has_openai_key: boolean;
  openai_api_key_masked: string;
  openai_model: string;
  quick_prompt_presets?: QuickPromptPreset[];
  testcase_quick_prompt_presets?: QuickPromptPreset[];
  review_prompt_presets?: QuickPromptPreset[];
}

export interface RepoInspection {
  valid: boolean;
  isGitRepo?: boolean;
  error?: string;
  topLevelPath?: string;
  currentBranch?: string;
  branches?: string[];
  remoteUrl?: string;
  hasDevelop?: boolean;
  isDirty?: boolean;
}

export interface RepoBranchItem {
  name: string;
  hasLocal: boolean;
  hasRemote: boolean;
  isCurrent: boolean;
  isBase: boolean;
  isHardProtected: boolean;
  isReleaseBranch: boolean;
  committerDate: number;
}

export interface RepoBranchListResult {
  isGitRepo?: boolean;
  currentBranch: string;
  baseBranch: string;
  branches: RepoBranchItem[];
  fetchWarning?: string;
}

export type WorktreeDepsMode = 'auto' | 'install' | 'link' | 'none';

export const SCRATCH_REPO_ID = '__testcase_scratch__';

export interface RepoRecord {
  id: string;
  name: string;
  local_path: string;
  is_git?: boolean;
  base_branch: string;
  branch_prefix: string;
  check_command: string;
  codeup_repo_id: string;
  extra_rules: string;
  worktree_deps_mode?: WorktreeDepsMode;
  protected_branches?: string;
  release_branches?: string;
  created_at: number;
  inspection?: RepoInspection;
}

export interface YunxiaoIdentity {
  mode: 'live' | 'mock';
  tokenSource: string;
  profileId?: string;
  profileName?: string;
  user: { id: string; name: string };
  orgs: Array<{ id: string; name: string }>;
  orgId: string;
}

export interface YunxiaoProject {
  id: string;
  name: string;
  customCode?: string;
  statusName?: string;
}

export interface YunxiaoSprint {
  id: string;
  name: string;
  status?: string;
}

export interface YunxiaoImageRef {
  fileId: string;
  name: string;
  proxyUrl: string;
}

export interface YunxiaoComment {
  id: string;
  content: string;
  authorName: string;
  createdAt: number;
  images: YunxiaoImageRef[];
}

export interface YunxiaoActivity {
  id: string;
  actionType: string;
  eventType: string;
  eventTime: number;
  operatorName: string;
  operatorId?: string;
  propertyName?: string;
  oldValue?: string;
  newValue?: string;
  summary: string;
}

export interface YunxiaoWorkflowStatus {
  id: string;
  name: string;
  displayName: string;
}

export type CrossReviewScope = 'full' | 'uncommitted';
export type CrossReviewExecutionMode = 'verify' | 'static';

export interface CrossUserInterjection {
  id: string;
  message: string;
  userImageFiles?: string[];
  createdAt: number;
  deliveredToReviewer?: boolean;
  deliveredToCoder?: boolean;
}

export interface CrossReviewCheckpoint {
  crossSessionId: string;
  reviewerRunner: RunnerType;
  reviewerModel: string;
  reviewerEffort: string;
  autoFix: boolean;
  untilPass?: boolean;
  maxFixRounds: number;
  customPrompt: string;
  reviewScope?: CrossReviewScope;
  reviewExecutionMode?: CrossReviewExecutionMode;
  baseHeadOid?: string;
  coderBrief?: string;
  userInterjections?: CrossUserInterjection[];
  reviewerSessionId: string;
  pass: number;
  stage: 'brief' | 'reviewer' | 'coder';
  lastReviewSummary: string;
  lastReviewerActualModel: string;
  lastCoderReply: string;
  status: 'running' | 'interrupted';
  interruptedReason?: string;
  integrityStatus?: 'pending' | 'verified' | 'incomplete' | 'violation';
  integrityViolation?: string;
  updatedAt: number;
}

export interface QueuedFollowupItem {
  id: string;
  message: string;
  mode?: RunMode;
  runner?: RunnerType;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  userImageFiles?: string[];
  userAttachmentFiles?: string[];
  createdAt: number;
}

export interface LiveRunRuntimeSnapshot {
  serverInstanceId: string;
  attemptId: string;
  attemptSeq: number;
  progressSeq: number;
  silentForMs: number;
  lastEventTitle?: string;
}

export interface RunRecord {
  id: string;
  workitem_id: string;
  workitem_serial: string;
  workitem_subject: string;
  workitem_type: string;
  repo_id: string;
  runner: RunnerType;
  model: string;
  effort?: string;
  actual_model?: string;
  actual_effort?: string;
  last_usage?: string;
  permission_mode?: PermissionMode;
  workspace_mode?: WorkspaceMode;
  mode: RunMode;
  status: RunStatus;
  branch_name: string;
  base_branch: string;
  worktree_path: string;
  workspace_root_path?: string;
  workspaces?: RunWorkspaceRecord[];
  runtime?: LiveRunRuntimeSnapshot;
  session_id: string;
  user_notes: string;
  user_images?: UploadedImage[];
  user_attachments?: UploadedAttachment[];
  runtime_revision?: number;
  context_revision?: number;
  verdict_revision?: number;
  synced_user_notes?: string | null;
  synced_user_images?: string | null;
  synced_user_attachments?: string | null;
  synced_yunxiao_state?: string | null;
  cross_state?: string;
  test_env_id?: string;
  test_env_name?: string;
  test_verdict?: TestVerdict;
  test_verdict_source?: '' | 'auto' | 'manual';
  test_executed_at?: number;
  test_env_snapshot?: string;
  test_env_updated_at?: number;
  retest_of_run_id?: string;
  summary: string;
  error_message: string;
  mr_url: string;
  created_at: number;
  updated_at: number;
}

export interface RunBugRecord {
  id?: number;
  run_id: string;
  workitem_id: string;
  profile_id: string;
  org_id: string;
  project_id: string;
  bug_id: string;
  serial_number: string;
  subject: string;
  web_url: string;
  created_at: number;
}

export interface RunEventRecord {
  id?: number;
  run_id: string;
  seq: number;
  kind:
    | 'system'
    | 'user'
    | 'thinking'
    | 'message'
    | 'tool_call'
    | 'tool_result'
    | 'command'
    | 'error'
    | 'done';
  title: string;
  content: string;
  meta: string;
  created_at: number;
}

export interface RunEventsMeta {
  total: number;
  loaded: number;
  hasMore: boolean;
  omittedCount: number;
  windowStartSeq: number;
}

export interface StorageCategoryStats {
  bytes: number;
  count: number;
  cleanableBytes: number;
  cleanableCount: number;
  protectedCount: number;
}

export type StorageWorktreeProtectionCode =
  | 'cleanable'
  | 'active'
  | 'waiting_review'
  | 'resumable'
  | 'queued'
  | 'protected_repo'
  | 'grace_period'
  | 'broken_orphan'
  | 'legacy_unregistered'
  | 'ownership_mismatch'
  | 'dirty'
  | 'unverified_owner';

export interface StorageWorktreeItem {
  name: string;
  fullPath: string;
  bytes: number;
  protected: boolean;
  protectionCode: StorageWorktreeProtectionCode;
  protectionReason: string;
  canManualForceDelete: boolean;
  metadataOnly?: boolean;
  runId?: string;
  workspaceId?: string;
  repoName?: string;
  containerName?: string;
  workitemSerial?: string;
  runStatus?: string;
  branchName?: string;
}

export interface MergeArtifactsManualReviewItem {
  worktreePath: string;
  targetBranch: string;
  phase: string;
  reason: string;
  createdAt: number;
}

export interface MergeArtifactsQuarantineItem {
  sourceBranch: string;
  taintedSha: string;
  origSha: string;
  reason: string;
  quarantinedAt: number;
}

export interface MergeArtifactsSummary {
  mergeWorktreesBytes: number;
  mergeWorktreesCount: number;
  cleanableOrphanCount: number;
  manualReviewItems: MergeArtifactsManualReviewItem[];
  receiptCount: number;
  receiptFileBytes: number;
  quarantineItems: MergeArtifactsQuarantineItem[];
  inMemoryQuarantinedCount: number;
  writeFailedRepoCount: number;
  warnings: string[];
}

export interface StorageOverview {
  dataDir: string;
  totalBytes: number;
  cleanableBytes: number;
  activeRunCount: number;
  worktrees: StorageCategoryStats;
  worktreeItems: StorageWorktreeItem[];
  piSessions: StorageCategoryStats;
  uploads: StorageCategoryStats;
  runAssets: StorageCategoryStats;
  mergeArtifacts?: MergeArtifactsSummary;
  database: {
    bytes: number;
    dbBytes: number;
    walBytes: number;
    runCount: number;
    eventCount: number;
    queueCount: number;
  };
}

export interface CleanupMergeWorktreesResult {
  removed: number;
  remaining: number;
  details: Array<{
    worktreePath: string;
    targetBranch: string;
    phase: string;
    status: 'removed' | 'remaining';
    reason?: string;
  }>;
  overview: StorageOverview;
}

export interface RemoveStorageWorktreeResult {
  removed: boolean;
  name: string;
  freedBytes: number;
  overview: StorageOverview;
}

export interface StorageCleanupOptions {
  worktrees?: boolean;
  piSessions?: boolean;
  uploads?: boolean;
  runAssets?: boolean;
  vacuumDb?: boolean;
}

export interface StorageCleanupResult {
  freedBytes: number;
  removedWorktrees: number;
  removedPiSessions: number;
  removedUploads: number;
  removedRunAssets: number;
  vacuumed: boolean;
  warnings: string[];
  overview: StorageOverview;
}

export interface LocalTaskInput {
  subject: string;
  description: string;
  category: 'Task' | 'Bug' | 'Req';
  priority: '高' | '中' | '低';
}

export interface LocalTaskResult {
  task: LocalTaskInput & {
    id: string;
    serial_number: string;
    status_name: string;
    pinned: 0 | 1;
    created_at: number;
    updated_at: number;
  };
  workitem: WorkitemSummary;
}

export interface WorkitemSummary {
  id: string;
  serialNumber: string;
  subject: string;
  category: string;
  workitemTypeName: string;
  statusId: string;
  statusName: string;
  assignedToId?: string;
  assignedToName: string;
  creatorName: string;
  verifierIds?: string[];
  verifierNames?: string[];
  verifierName?: string;
  participantIds: string[];
  participantNames: string[];
  priority: string;
  seriousLevel: string;
  sprintId?: string;
  sprintName?: string;
  projectId?: string;
  projectName?: string;
  createdAt: number;
  updatedAt: number;
  isMine: boolean;
  isLocal?: boolean;
  isPinned?: boolean;
  workflowStatuses?: YunxiaoWorkflowStatus[];
  webUrl?: string;
  latestRun?: RunRecord | null;
  latestTestRun?: RunRecord | null;
  cachedRepoId?: string;
  hasCachedContext?: boolean;
}

export interface WorkitemPrefs {
  repo_id: string;
  base_branch: string;
  workspace_mode?: WorkspaceMode;
  linked_workspaces?: LinkedWorkspaceDraft[];
  test_env_id?: string;
  runner: string;
  model: string;
  effort: string;
  permission_mode: string;
  review_runner?: string;
  review_model?: string;
  review_effort?: string;
  review_dialogue_mode?: 'single' | 'loop-2' | 'until-pass' | '';
  review_execution_mode?: CrossReviewExecutionMode;
  review_custom_prompt?: string;
  user_notes: string;
  user_images: UploadedImage[];
  user_attachments: UploadedAttachment[];
  updated_at?: number;
}

export interface YunxiaoAttachmentItem {
  id: string;
  name: string;
  size?: number;
  suffix?: string;
  url?: string;
  proxyUrl?: string;
  creatorName?: string;
  createdAt?: number;
}

export interface YunxiaoTestRepo {
  id: string;
  name: string;
  description: string;
  scope: string;
  createdAt: number;
}

export interface YunxiaoTestDirectory {
  id: string;
  name: string;
  parentId: string | null;
}

export interface YunxiaoTestcaseLabel {
  id: string;
  name: string;
  color?: string;
}

export interface YunxiaoTestcaseStep {
  index: number;
  step: string;
  expected: string;
}

export interface YunxiaoTestcaseSummary {
  id: string;
  workitemId: string;
  testRepoId: string;
  customCode: string;
  subject: string;
  directoryId: string;
  directoryName: string;
  assignedToId?: string;
  assignedToName: string;
  priority: string;
  caseType: string;
  labels: YunxiaoTestcaseLabel[];
  createdAt: number;
  updatedAt: number;
  isMine: boolean;
  webUrl?: string;
  latestRun?: RunRecord | null;
  latestTestRun?: RunRecord | null;
  cachedRepoId?: string;
  hasCachedContext?: boolean;
}

export interface YunxiaoWorkitemTypeOption {
  id: string;
  name: string;
  categoryId: string;
  defaultType?: boolean;
  enable?: boolean;
}

export interface YunxiaoWorkitemFieldOption {
  id: string;
  value: string;
  displayValue: string;
}

export interface YunxiaoWorkitemField {
  id: string;
  name: string;
  type: string;
  format: string;
  required: boolean;
  showWhenCreate: boolean;
  defaultValue: string;
  options: YunxiaoWorkitemFieldOption[];
}

export interface YunxiaoProjectMember {
  userId: string;
  userName: string;
  roleName?: string;
}

export type YunxiaoWorkitemRelationType =
  | 'ASSOCIATED'
  | 'PARENT'
  | 'SUB'
  | 'DEPEND_ON'
  | 'DEPENDED_BY';

export interface YunxiaoWorkitemBrief {
  id: string;
  serialNumber: string;
  subject: string;
  category: string;
  workitemTypeName: string;
  statusName: string;
}

export interface YunxiaoBugMetaResult {
  bugTypes: YunxiaoWorkitemTypeOption[];
  defaultBugTypeId: string;
  fields: YunxiaoWorkitemField[];
  fieldsError?: string;
  members: YunxiaoProjectMember[];
  sprints: YunxiaoSprint[];
  profileId?: string;
  orgId?: string;
  mode: 'live' | 'mock';
}

export interface YunxiaoCreatedBugResult {
  id: string;
  serialNumber: string;
  subject: string;
  webUrl: string;
  spaceId: string;
  profileId?: string;
  orgId?: string;
  mock?: boolean;
  skippedImages?: Array<{ name: string; reason: string }>;
  linkedCount?: number;
  relationWarnings?: Array<{ workitemId: string; label?: string; error: string }>;
  storageWarning?: string;
}

export interface RunScreenshotItem {
  name: string;
  path: string;
  size: number;
  mtime: number;
  previewUrl: string;
  canEmbedBase64: boolean;
  source?: 'referenced' | 'workspace';
}

export interface WorkitemDetail extends WorkitemSummary {
  descriptionMarkdown: string;
  descriptionHtml?: string;
  images: YunxiaoImageRef[];
  comments: YunxiaoComment[];
  activities?: YunxiaoActivity[];
  attachments: YunxiaoAttachmentItem[];
  workflowStatuses: YunxiaoWorkflowStatus[];
  isTestcase?: boolean;
  testRepoId?: string;
  testRepoName?: string;
  directoryId?: string;
  directoryName?: string;
  testcaseType?: string;
  testcaseLabels?: YunxiaoTestcaseLabel[];
  preConditionMarkdown?: string;
  stepsMode?: 'TEXT' | 'STEP';
  stepContentMarkdown?: string;
  expectedResultMarkdown?: string;
  testcaseSteps?: YunxiaoTestcaseStep[];
}

export interface DiffFileItem {
  path: string;
  oldPath?: string;
  status: string;
  additions: number;
  deletions: number;
  uncommitted?: boolean;
}

export interface WorktreeDiffResult {
  exists: boolean;
  isNonGit?: boolean;
  branchName: string;
  hasUncommitted: boolean;
  uncommittedFileCount?: number;
  commitCountAhead: number;
  scope?: CrossReviewScope;
  baseHeadOid?: string;
  files: DiffFileItem[];
  patch: string;
  statusText: string;
  fingerprint?: string;
  truncated?: boolean;
  hasLinkedNodeModules?: boolean;
}

export type DeliveryDraftTarget = 'commit' | 'comment' | 'all';
export type DeliveryDraftSource = 'openai' | 'pi' | 'codex' | 'claude' | 'template';

export interface DeliveryDraft {
  commitMessage: string;
  mrTitle: string;
  commentBody: string;
  usedLlm: boolean;
  source?: DeliveryDraftSource;
  target?: DeliveryDraftTarget;
}

export interface UploadedImage {
  filename: string;
  name: string;
  size: number;
  url: string;
}

export interface UploadedAttachment {
  filename: string;
  name: string;
  ext: string;
  size: number;
  charCount: number;
  preview?: string;
  warning?: string;
}

export type OpenWorktreeTarget = 'vscode' | 'explorer' | 'terminal';

export interface StreamDeltaState {
  text: string;
  actor?: 'coder' | 'reviewer';
  runner?: RunnerType;
  model?: string;
  label?: string;
  round?: number;
  crossSessionId?: string;
}

export interface UpdateCommitItem {
  sha: string;
  shortSha: string;
  message: string;
  author: string;
  date: string;
  url: string;
}

export interface UpdateCheckResult {
  configured: boolean;
  githubRepo: string;
  branch: string;
  repoUrl: string;
  releasesUrl: string;
  installMode: 'git' | 'archive';
  canAutoRestart: boolean;
  prebuiltReady: boolean;
  prebuiltUrl: string;
  prebuiltSha256: string;
  prebuiltSizeBytes: number;
  currentVersion: string;
  currentCommit: string;
  currentCommitShort: string;
  latestVersion: string;
  latestCommit: string;
  latestCommitShort: string;
  latestCommitDate: string;
  latestCommitMessage: string;
  hasUpdate: boolean;
  isDowngradeTarget?: boolean;
  aheadCount: number;
  behindCount: number;
  commits: UpdateCommitItem[];
  checkedAt: number;
  error?: string;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'applying'
  | 'installing'
  | 'building'
  | 'restarting'
  | 'completed'
  | 'failed';

export interface UpdateJobState {
  phase: UpdatePhase;
  message: string;
  logs: string[];
  startedAt: number | null;
  finishedAt: number | null;
  error?: string;
  needsManualRestart?: boolean;
  targetVersion?: string;
  targetCommit?: string;
}
