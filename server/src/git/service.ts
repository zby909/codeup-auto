export {
  isSameOrChildPath,
  redactSecretsInGitText,
  runGit,
  type GitCommandResult,
  type GitExecutionErrorKind,
} from './exec.js';
export {
  getGitCommonDir,
  getRepoIdentityFingerprint,
  getSafeRepoIdentityHash,
  hashRemoteUrl,
  inspectGitRepo,
  isSafeBranchName,
  listRepoBranches,
  matchesRepoIdentityFingerprint,
  normalizeGitRemoteUrlForIdentity,
  type RepoBranchItem,
  type RepoBranchListResult,
  type RepoInspection,
} from './repo.js';
export {
  assertWorktreeBranchMatch,
  hasDirtyWorktree,
  inspectGitWorkspaceStatus,
  inspectWorktreeDotGit,
  isLinkedWorktreeDir,
  isRegisteredWorktreeOfRepo,
  listGitWorktrees,
  parseWorktreeListPorcelainZ,
  type GitStatusFileEntry,
  type GitWorkspaceStatus,
  type GitWorktreeInfo,
} from './status.js';
export {
  deleteWorktreeRegistryEntry,
  getWorktreeRegistryEntry,
  hasLocalIgnoredChanges,
  hasManagedContainerMarker,
  isManagedContainerPath,
  isManagedWorktreePath,
  isWorktreesRootSafeDirectory,
  MANAGED_CONTAINER_MARKER_FILE,
  removeEmptyManagedContainerDir,
  unlinkRecordedWorktreeNodeModules,
  writeManagedContainerMarker,
  type WorktreeRegistryEntry,
} from './worktree-registry.js';
export {
  detectWorktreeProjectDeps,
  findLinkedNodeModulesInWorktree,
  installWorktreeDependencies,
  isolateWorktreeNodeModules,
  resolveEffectiveWorktreeDepsMode,
  type InstallWorktreeDepsResult,
  type NodePackageManager,
  type WorktreeDepsDetection,
} from './deps.js';
export {
  cleanupWorktree,
  createMultiTaskWorktrees,
  createTaskWorktree,
  prepareDirectWorkspace,
  type CreatedMultiWorktreeItem,
  type MultiWorktreeCreateTarget,
} from './worktree.js';
export {
  getGitHeadOid,
  getWorktreeDiff,
  isGitAncestor,
  revertWorktreeFile,
  type DiffFileItem,
  type WorktreeDiffResult,
  type WorktreeDiffScope,
} from './diff.js';
export {
  commitAndPushWorktree,
  isValidConventionalCommitMessage,
  isWorktreeCommitEditMsgHookError,
  runCheckCommand,
} from './delivery.js';
export {
  getMergeArtifactsSummary,
  isManagedMergeWorktreePath,
  type MergeArtifactsManualReviewItem,
  type MergeArtifactsQuarantineItem,
  type MergeArtifactsSummary,
  type MergeBranchesLocalOptions,
  type MergeBranchesLocalResult,
  type MergeExecutionStrategy,
  type MergePushStatus,
  type MergeSideEffects,
  type MergeWarningCode,
  type OrphanMergeCleanupDetail,
  type OrphanMergeCleanupResult,
  type TemporaryMergeWorktreePhase,
} from './merge-state.js';
export { cleanupOrphanMergeWorktrees, queryRemoteRefExact } from './merge-worktree.js';
export { mergeBranchesLocal } from './merge.js';
export {
  openFileInEditor,
  openWorktreeExternally,
  parseLocalFileHref,
  pickLocalFolderDialog,
  resolveAllowedRunLocalFile,
  type ParsedLocalFileHref,
  type ResolvedRunLocalFile,
} from './local-files.js';
