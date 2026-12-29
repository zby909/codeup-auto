import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eraser,
  ExternalLink,
  FlaskConical,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitMerge,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  TerminalSquare,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import { api } from '../api';
import { copyTextSafe } from '../utils/clipboard';
import { confirmDialog } from './ConfirmDialogHost';
import { samePaneProps } from '../utils/runEvents';
import { ImageLightbox } from './LazyImageLightbox';
import { MarkdownView, extractPreviewImagesFromMarkdown } from './MarkdownView';
import {
  buildMergeResultState,
  clearRunDeliveryDraft,
  DEFAULT_PROTECTED_BRANCH_SPEC,
  DEFAULT_RELEASE_BRANCH_SPEC,
  deliveryDraftsByRun,
  getRunDeliveryState,
  isHardProtectedBranchName,
  isReleaseBranchName,
  loadRecentMergeTargets,
  parseEventMeta,
  patchRunDeliveryState,
  rememberMergeTarget,
  resolveEffectiveReviewExecutionMode,
  REVIEW_PROMPT_PRESETS,
  saveDeliveryDraft,
  subscribeRunDeliveryState,
  type CommitResultState,
  type DeliveryDraftCacheEntry,
  type DeliveryFeedbackState,
  type MergeResultState,
  type MrResultState,
  type RunDeliveryState,
  type YunxiaoResultState,
} from './diff/deliveryHelpers';
import { DiffViewerSection } from './diff/DiffViewerSection';
import { hasPresetInText, togglePresetInText } from '../utils/quickPrompts';
import {
  SCRATCH_REPO_ID,
  type CliInfo,
  type CrossReviewCheckpoint,
  type CrossReviewExecutionMode,
  type CrossReviewScope,
  type OpenWorktreeTarget,
  type QuickPromptPreset,
  type RepoBranchItem,
  RepoRecord,
  RunEventRecord,
  RunnerModelsCatalog,
  RunnerType,
  RunRecord,
  RunWorkspaceDiffSummary,
  WorkitemDetail,
  WorkitemPrefs,
  WorktreeDiffResult,
} from '../types';

export { clearRunDeliveryDraft };

interface DiffDeliveryPaneProps {
  run: RunRecord | null;
  repo: RepoRecord | undefined;
  repos?: RepoRecord[];
  workitem: WorkitemDetail;
  workitemPrefs: WorkitemPrefs | null;
  yunxiaoProfileId?: string;
  yunxiaoOrgId?: string;
  yunxiaoUserId?: string;
  missingWorkspaceIds?: string[];
  events: RunEventRecord[];
  crossStreamingLabel: string | null;
  crossCheckpoint?: CrossReviewCheckpoint | null;
  diffRefreshSeq: number;
  visible?: boolean;
  clis: CliInfo[];
  modelsCatalog: RunnerModelsCatalog | null;
  reviewPromptPresets?: QuickPromptPreset[];
  onManageReviewPrompts?: () => void;
  onSaveReviewPrefs: (workitemId: string, patch: Partial<WorkitemPrefs>) => void;
  onBeforeCrossReview?: () => Promise<void>;
  onCrossReviewStarted?: (run: RunRecord) => void;
  onResumeCrossReview?: () => Promise<void>;
  onAcknowledgeIntegrity?: () => Promise<void>;
  onRunUpdated: () => Promise<void>;
  onWorkitemUpdated: () => Promise<void>;
  onAbort: () => Promise<void>;
  onGoToStream: () => void;
  onSendReviewToFix: (reviewMarkdown: string, customPrompt?: string) => Promise<void>;
}

export const DiffDeliveryPane = memo(function DiffDeliveryPane({
  run,
  repo,
  repos = [],
  workitem,
  workitemPrefs,
  yunxiaoProfileId,
  yunxiaoOrgId,
  yunxiaoUserId,
  missingWorkspaceIds = [],
  events,
  crossStreamingLabel,
  crossCheckpoint = null,
  diffRefreshSeq,
  visible = true,
  clis,
  modelsCatalog,
  reviewPromptPresets,
  onManageReviewPrompts,
  onSaveReviewPrefs,
  onBeforeCrossReview,
  onCrossReviewStarted,
  onResumeCrossReview,
  onAcknowledgeIntegrity,
  onRunUpdated,
  onWorkitemUpdated,
  onAbort,
  onGoToStream,
  onSendReviewToFix,
}: DiffDeliveryPaneProps) {
  const [diff, setDiff] = useState<WorktreeDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [workspaceDiffSummaries, setWorkspaceDiffSummaries] = useState<RunWorkspaceDiffSummary[]>([]);
  const [aggregatedDiffFingerprint, setAggregatedDiffFingerprint] = useState('');
  const [aggregatedFpStatus, setAggregatedFpStatus] = useState<'idle' | 'checking' | 'ready' | 'error'>('idle');
  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const [openingTargetState, setOpeningTargetState] = useState<{
    runId: string;
    target: OpenWorktreeTarget;
  } | null>(null);
  const openingTarget =
    run && openingTargetState?.runId === run.id ? openingTargetState.target : null;
  const [revertingPath, setRevertingPath] = useState<string | null>(null);

  const boundWorkspaces = useMemo(() => run?.workspaces || [], [run?.workspaces]);
  const writableGitWorkspaces = useMemo(
    () => boundWorkspaces.filter((w) => w.access === 'write' && w.is_git),
    [boundWorkspaces]
  );
  const readonlyWorkspaces = useMemo(
    () => boundWorkspaces.filter((w) => w.access === 'readonly'),
    [boundWorkspaces]
  );
  const isMultiWorkspace = boundWorkspaces.length > 1;
  const isMultiGit = writableGitWorkspaces.length > 1;
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>('');
  const activeWorkspace = useMemo(() => {
    if (writableGitWorkspaces.length === 0) return null;
    return (
      writableGitWorkspaces.find((w) => w.id === activeWorkspaceId) ||
      writableGitWorkspaces[0] ||
      null
    );
  }, [writableGitWorkspaces, activeWorkspaceId]);
  const effectiveWorkspaceId = activeWorkspace?.id || '';
  const activeRepo = useMemo(() => {
    if (activeWorkspace) {
      return repos.find((r) => r.id === activeWorkspace.repo_id) || (repo?.id === activeWorkspace.repo_id ? repo : undefined);
    }
    return repo;
  }, [activeWorkspace, repos, repo]);
  const activeRepoId = activeRepo?.id || activeWorkspace?.repo_id || run?.repo_id || '';
  const activeBranchName = activeWorkspace?.branch_name ?? run?.branch_name ?? '';
  const activeBaseBranch = activeWorkspace?.base_branch ?? run?.base_branch ?? '';
  const activeWorktreePath = activeWorkspace
    ? activeWorkspace.workspace_mode === 'worktree'
      ? activeWorkspace.worktree_path
      : activeWorkspace.worktree_path || activeWorkspace.source_path
    : run?.worktree_path || '';
  const activeWorkspaceMode = activeWorkspace?.workspace_mode ?? run?.workspace_mode ?? 'worktree';
  const activeMrUrl = activeWorkspace ? activeWorkspace.mr_url : run?.mr_url || '';
  const deliveryKey = run
    ? isMultiGit && effectiveWorkspaceId
      ? `${run.id}:${effectiveWorkspaceId}`
      : run.id
    : '';
  const yunxiaoKey = run?.id || '';

  useEffect(() => {
    if (writableGitWorkspaces.length === 0) {
      setActiveWorkspaceId('');
      return;
    }
    setActiveWorkspaceId((prev) =>
      prev && writableGitWorkspaces.some((w) => w.id === prev) ? prev : writableGitWorkspaces[0].id
    );
  }, [run?.id, writableGitWorkspaces]);

  // Cross-engine Live Dual-AI config (hydrated & persisted per workitem)
  const [reviewRunner, setReviewRunner] = useState<RunnerType>('codex');
  const [reviewModel, setReviewModel] = useState('');
  const [reviewEffort, setReviewEffort] = useState('');
  const [dialogueMode, setDialogueMode] = useState<'single' | 'loop-2' | 'until-pass'>('until-pass');
  const [reviewScope, setReviewScope] = useState<CrossReviewScope>('full');
  const [reviewExecOverride, setReviewExecOverride] = useState<{
    scopeKey: string;
    mode: CrossReviewExecutionMode;
  } | null>(null);
  const reviewExecScopeKey = `${workitem.id}:${run?.id || ''}`;
  const reviewExecutionMode = useMemo<CrossReviewExecutionMode>(
    () =>
      resolveEffectiveReviewExecutionMode({
        runId: run?.id || '',
        userOverride:
          reviewExecOverride && reviewExecOverride.scopeKey === reviewExecScopeKey
            ? reviewExecOverride.mode
            : null,
        savedPrefMode: workitemPrefs?.review_execution_mode,
        events,
      }),
    [run?.id, reviewExecOverride, reviewExecScopeKey, workitemPrefs?.review_execution_mode, events]
  );
  const [reviewCustomPrompt, setReviewCustomPrompt] = useState('');
  const [startingReview, setStartingReview] = useState(false);
  const [copiedReview, setCopiedReview] = useState(false);
  const [sendingFix, setSendingFix] = useState(false);
  const [showReviewPreview, setShowReviewPreview] = useState(false);
  const [markingCompleteRunId, setMarkingCompleteRunId] = useState<string | null>(null);
  const isMarkingComplete = Boolean(run?.id && markingCompleteRunId === run.id);
  const reviewPromptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingReviewPromptRef = useRef<{ wid: string; val: string } | null>(null);
  const lastFlushedReviewPromptRef = useRef<{ wid: string; val: string } | null>(null);
  const onSaveReviewPrefsRef = useRef(onSaveReviewPrefs);
  onSaveReviewPrefsRef.current = onSaveReviewPrefs;
  const hydratedHistoryRunRef = useRef<string>('');

  // Clear flushed cache once parent props catch up or workitem changes
  useEffect(() => {
    const flushed = lastFlushedReviewPromptRef.current;
    if (!flushed) return;
    if (flushed.wid !== workitem.id || (workitemPrefs?.review_custom_prompt ?? '') === flushed.val) {
      lastFlushedReviewPromptRef.current = null;
    }
  }, [workitem.id, workitemPrefs?.review_custom_prompt]);

  // Flush any pending review prompt edit on unmount, workitem switch, OR run switch so rapid switching never reverts text
  useEffect(() => {
    return () => {
      if (reviewPromptTimerRef.current) {
        clearTimeout(reviewPromptTimerRef.current);
        reviewPromptTimerRef.current = null;
      }
      if (pendingReviewPromptRef.current) {
        const { wid, val } = pendingReviewPromptRef.current;
        pendingReviewPromptRef.current = null;
        lastFlushedReviewPromptRef.current = { wid, val };
        onSaveReviewPrefsRef.current(wid, { review_custom_prompt: val });
      }
    };
  }, [workitem.id, run?.id]);

  const [commitMsg, setCommitMsg] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [mrTitle, setMrTitle] = useState('');
  // P1-10: Split commit vs comment draft loading states cleanly so switching workspaces never strands comment loading!
  const [draftingCommitKeys, setDraftingCommitKeys] = useState<string[]>([]);
  const [draftingCommentRunId, setDraftingCommentRunId] = useState<string | null>(null);
  const isDraftingCommit = Boolean(deliveryKey && draftingCommitKeys.includes(deliveryKey));
  const isDraftingComment = Boolean(run?.id && draftingCommentRunId === run.id);
  const [draftHint, setDraftHint] = useState<{
    commit?: { text: string; isAi: boolean };
    comment?: { text: string; isAi: boolean };
  }>({});
  const [pushBaseOnMerge, setPushBaseOnMerge] = useState(false);
  const [repoBranches, setRepoBranches] = useState<RepoBranchItem[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [branchRefreshNote, setBranchRefreshNote] = useState<string | null>(null);
  const [recentMergeTargets, setRecentMergeTargets] = useState<string[]>([]);
  const [mergeSourceBranch, setMergeSourceBranch] = useState('');
  const [mergeTargetBranch, setMergeTargetBranch] = useState('');
  const [targetQuery, setTargetQuery] = useState('');
  const [targetSearching, setTargetSearching] = useState(false);
  const [targetDropdownOpen, setTargetDropdownOpen] = useState(false);
  const targetPickerRef = useRef<HTMLDivElement | null>(null);
  const targetDropdownRef = useRef<HTMLDivElement | null>(null);
  const [integrateMode, setIntegrateMode] = useState<'merge' | 'mr'>('merge');
  const [yunxiaoOpen, setYunxiaoOpen] = useState(true);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [dismissedBanners, setDismissedBanners] = useState<{
    commit?: boolean;
    merge?: boolean;
    mr?: boolean;
  }>({});
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);
  const commitSectionRef = useRef<HTMLDivElement | null>(null);
  const integrateSectionRef = useRef<HTMLDivElement | null>(null);
  const reviewSectionRef = useRef<HTMLDivElement | null>(null);

  const [nextStatusId, setNextStatusId] = useState('');
  const activeRunIdRef = useRef<string>(run?.id || '');
  activeRunIdRef.current = run?.id || '';
  const activeDeliveryKeyRef = useRef<string>(deliveryKey);
  activeDeliveryKeyRef.current = deliveryKey;
  const activeWorkspaceIdRef = useRef<string>(effectiveWorkspaceId);
  activeWorkspaceIdRef.current = effectiveWorkspaceId;
  const [deliveryState, setDeliveryState] = useState<RunDeliveryState>(() =>
    getRunDeliveryState(deliveryKey)
  );
  const [yunxiaoState, setYunxiaoState] = useState<RunDeliveryState>(() =>
    getRunDeliveryState(yunxiaoKey)
  );
  const { submitting: wsSubmitting, commitResult, mergeResult, mrResult, feedback } = deliveryState;
  const {
    submitting: yxSubmitting,
    yunxiaoResult,
    commentSynced,
    lastPostedComment,
  } = deliveryKey === yunxiaoKey ? deliveryState : yunxiaoState;
  const submitting = wsSubmitting || (deliveryKey !== yunxiaoKey && yxSubmitting === 'yunxiao' ? 'yunxiao' : null);
  const setCommitResult = useCallback((val: CommitResultState | null) => {
    const key = activeDeliveryKeyRef.current;
    if (key) patchRunDeliveryState(key, { commitResult: val });
  }, []);
  const setMergeResult = useCallback((val: MergeResultState | null) => {
    const key = activeDeliveryKeyRef.current;
    if (key) patchRunDeliveryState(key, { mergeResult: val });
  }, []);
  const setMrResult = useCallback((val: MrResultState | null) => {
    const key = activeDeliveryKeyRef.current;
    if (key) patchRunDeliveryState(key, { mrResult: val });
  }, []);
  const setYunxiaoResult = useCallback((val: YunxiaoResultState | null) => {
    const id = activeRunIdRef.current;
    if (id) patchRunDeliveryState(id, { yunxiaoResult: val });
  }, []);
  const setFeedback = useCallback((val: DeliveryFeedbackState | null) => {
    const key = activeDeliveryKeyRef.current;
    if (key) patchRunDeliveryState(key, { feedback: val });
  }, []);
  const setCommentSynced = useCallback((val: boolean) => {
    const id = activeRunIdRef.current;
    if (id) patchRunDeliveryState(id, { commentSynced: val });
  }, []);
  const diffReqSeqRef = useRef(0);
  const branchReqSeqRef = useRef(0);
  const lastHandledDiffSeqRef = useRef(diffRefreshSeq);
  const loadedDiffKeyRef = useRef<string>('');
  const loadedBranchesRepoIdRef = useRef<string>('');
  const draftOwnerKeyRef = useRef<string>(deliveryKey);
  const draftOwnerRunIdRef = useRef<string>(run?.id || '');
  const latestDraftEntryRef = useRef<DeliveryDraftCacheEntry>({
    commitMsg,
    mrTitle,
    commentBody,
    draftHint,
  });
  // Only mirror form fields into ref when state belongs to the currently active deliveryKey
  if (deliveryKey && draftOwnerKeyRef.current === deliveryKey) {
    latestDraftEntryRef.current = { commitMsg, mrTitle, commentBody, draftHint };
  }
  const syncRunCommentCache = useCallback(
    (targetRunId: string, nextCommentBody: string, commentHint?: { text: string; isAi: boolean }) => {
      if (!targetRunId) return;
      const prevGlobal = deliveryDraftsByRun.get(targetRunId);
      saveDeliveryDraft(targetRunId, {
        commitMsg: prevGlobal?.commitMsg || latestDraftEntryRef.current.commitMsg,
        mrTitle: prevGlobal?.mrTitle || latestDraftEntryRef.current.mrTitle,
        commentBody: nextCommentBody,
        draftHint: {
          ...(prevGlobal?.draftHint || {}),
          ...(commentHint ? { comment: commentHint } : {}),
        },
      });
    },
    []
  );

  const commitDraftReqSeqByKeyRef = useRef<Map<string, number>>(new Map());
  const commentDraftReqSeqRef = useRef(0);
  const commitMsgEditSeqByKeyRef = useRef<Map<string, number>>(new Map());
  const mrTitleEditSeqByKeyRef = useRef<Map<string, number>>(new Map());
  const commentBodyEditSeqRef = useRef(0);
  const bumpCommitEditSeq = (key: string) => {
    if (!key) return;
    commitMsgEditSeqByKeyRef.current.set(key, (commitMsgEditSeqByKeyRef.current.get(key) || 0) + 1);
  };
  const bumpMrTitleEditSeq = (key: string) => {
    if (!key) return;
    mrTitleEditSeqByKeyRef.current.set(key, (mrTitleEditSeqByKeyRef.current.get(key) || 0) + 1);
  };

  // Persist user-edited Commit / MR / Comment drafts on unmount (both per-workspace AND run-level comment cache)
  useEffect(() => {
    return () => {
      const ownerKey = draftOwnerKeyRef.current;
      const ownerRunId = draftOwnerRunIdRef.current;
      if (ownerKey) {
        saveDeliveryDraft(ownerKey, latestDraftEntryRef.current);
      }
      if (ownerRunId && ownerKey !== ownerRunId) {
        syncRunCommentCache(
          ownerRunId,
          latestDraftEntryRef.current.commentBody,
          latestDraftEntryRef.current.draftHint.comment
        );
      }
    };
  }, [syncRunCommentCache]);

  const loadRepoBranches = useCallback(async (repoId: string, refresh = false) => {
    const seq = ++branchReqSeqRef.current;
    setLoadingBranches(true);
    if (refresh) setBranchRefreshNote(null);
    try {
      const res = await api.listRepoBranches(repoId, refresh);
      if (seq !== branchReqSeqRef.current) return;
      setRepoBranches(res.branches);
      if (res.fetchWarning) {
        setBranchRefreshNote(res.fetchWarning);
      } else if (refresh) {
        setBranchRefreshNote(`已刷新分支列表（共 ${res.branches.length} 个）`);
      } else {
        setBranchRefreshNote(null);
      }
    } catch (e) {
      if (seq !== branchReqSeqRef.current) return;
      setBranchRefreshNote(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === branchReqSeqRef.current) {
        setLoadingBranches(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!targetDropdownOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      const target = ev.target as Node;
      const inInput = targetPickerRef.current?.contains(target) ?? false;
      const inList = targetDropdownRef.current?.contains(target) ?? false;
      if (!inInput && !inList) {
        setTargetDropdownOpen(false);
        setTargetSearching(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [targetDropdownOpen]);

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (workspaceMenuRef.current && !workspaceMenuRef.current.contains(ev.target as Node)) {
        setWorkspaceMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [workspaceMenuOpen]);

  useEffect(() => {
    setDismissedBanners((prev) => (prev.commit ? { ...prev, commit: false } : prev));
  }, [commitResult]);
  useEffect(() => {
    setDismissedBanners((prev) => (prev.merge ? { ...prev, merge: false } : prev));
  }, [mergeResult]);
  useEffect(() => {
    setDismissedBanners((prev) => (prev.mr ? { ...prev, mr: false } : prev));
  }, [mrResult]);

  useEffect(() => {
    if (yunxiaoResult) setYunxiaoOpen(true);
  }, [yunxiaoResult]);

  useEffect(() => {
    const targetRepoId = activeRepoId;
    if (!targetRepoId || targetRepoId === SCRATCH_REPO_ID || activeRepo?.is_git === false) {
      loadedBranchesRepoIdRef.current = '';
      setRepoBranches([]);
      setRecentMergeTargets([]);
      return;
    }
    setRecentMergeTargets(loadRecentMergeTargets(targetRepoId));
    if (loadedBranchesRepoIdRef.current !== targetRepoId) {
      setRepoBranches([]);
      setBranchRefreshNote(null);
    }
    if (!visible) return;
    if (loadedBranchesRepoIdRef.current === targetRepoId) return;
    loadedBranchesRepoIdRef.current = targetRepoId;
    void loadRepoBranches(targetRepoId, false);
  }, [activeRepoId, activeRepo?.is_git, visible, loadRepoBranches]);

  const loadDiff = useCallback(
    async (runId: string, workspaceId?: string, fetchAllSummaries = false) => {
      const seq = ++diffReqSeqRef.current;
      setLoadingDiff(true);
      if (fetchAllSummaries) {
        setAggregatedFpStatus('checking');
        setAggregatedDiffFingerprint('');
      }
      try {
        const summariesRes = fetchAllSummaries
          ? await api.getRunDiffs(runId, { scope: 'full', includeWorkspaceId: workspaceId }).catch(() => null)
          : null;
        if (seq !== diffReqSeqRef.current || activeRunIdRef.current !== runId) return;
        const activeDiff = summariesRes?.activeDiff ??
          (await api.getRunDiff(runId, { workspaceId, scope: 'full' })).diff;
        if (
          seq !== diffReqSeqRef.current ||
          activeRunIdRef.current !== runId ||
          (workspaceId && activeWorkspaceIdRef.current && activeWorkspaceIdRef.current !== workspaceId)
        ) {
          return;
        }
        setDiff(activeDiff);
        if (fetchAllSummaries) {
          if (summariesRes) {
            setWorkspaceDiffSummaries(summariesRes.workspaces ?? summariesRes.diffs ?? []);
            setAggregatedDiffFingerprint(summariesRes.aggregatedFingerprint || '');
            setAggregatedFpStatus('ready');
          } else {
            // P1-09: Fail closed when aggregated diff fetch fails — never reuse stale fingerprint or summaries!
            setWorkspaceDiffSummaries([]);
            setAggregatedDiffFingerprint('');
            setAggregatedFpStatus('error');
          }
        }
      } catch (e) {
        if (seq !== diffReqSeqRef.current || activeRunIdRef.current !== runId) return;
        setDiff(null);
        if (fetchAllSummaries) {
          setWorkspaceDiffSummaries([]);
          setAggregatedDiffFingerprint('');
          setAggregatedFpStatus('error');
        }
        setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
      } finally {
        if (seq === diffReqSeqRef.current) {
          setLoadingDiff(false);
        }
      }
    },
    [setFeedback]
  );

  // Hydrate run-level review preferences & clear workspace summaries when run changes
  useEffect(() => {
    setWorkspaceDiffSummaries([]);
    setAggregatedDiffFingerprint('');
    setAggregatedFpStatus('idle');
    setDraftingCommitKeys([]);
    setDraftingCommentRunId(null);
    commitDraftReqSeqByKeyRef.current.clear();
    commitMsgEditSeqByKeyRef.current.clear();
    mrTitleEditSeqByKeyRef.current.clear();
    commentDraftReqSeqRef.current += 1;
    setStartingReview(false);
    setRevertingPath(null);
    setShowReviewPreview(false);
    setNextStatusId('');
    setYunxiaoOpen(true);
    setWorkspaceMenuOpen(false);
    hydratedHistoryRunRef.current = '';
    lastHandledDiffSeqRef.current = diffRefreshSeq;
    if (run) {
      const savedRunner = workitemPrefs?.review_runner;
      const validSavedRunner =
        savedRunner === 'agy' ||
        savedRunner === 'codex' ||
        savedRunner === 'claude' ||
        savedRunner === 'pi'
          ? savedRunner
          : null;
      const availableClis = clis.filter((c) => c.available);
      const savedIsAvailable =
        validSavedRunner !== null &&
        (clis.length === 0 || availableClis.some((c) => c.id === validSavedRunner));
      const usableSavedRunner = savedIsAvailable ? validSavedRunner : null;
      const different = availableClis.find((c) => c.id !== run.runner);
      const nextRevRunner = (usableSavedRunner || different?.id || availableClis[0]?.id || 'codex') as RunnerType;
      setReviewRunner(nextRevRunner);
      setReviewModel(usableSavedRunner ? workitemPrefs?.review_model || '' : '');
      setReviewEffort(usableSavedRunner ? workitemPrefs?.review_effort || '' : '');
      const savedMode = workitemPrefs?.review_dialogue_mode as string | undefined;
      setDialogueMode(
        savedMode === 'single' || savedMode === 'loop-2' || savedMode === 'until-pass'
          ? savedMode
          : savedMode === 'loop-1'
            ? 'loop-2'
            : 'until-pass'
      );
      setReviewCustomPrompt(
        pendingReviewPromptRef.current?.wid === workitem.id
          ? pendingReviewPromptRef.current.val
          : lastFlushedReviewPromptRef.current?.wid === workitem.id
            ? lastFlushedReviewPromptRef.current.val
            : workitemPrefs?.review_custom_prompt || ''
      );
      setReviewScope(crossCheckpoint?.reviewScope === 'uncommitted' ? 'uncommitted' : 'full');
      setReviewExecOverride(null);
    } else {
      setDiff(null);
      setDraftHint({});
    }
  }, [run?.id, workitem.id]);

  // Hydrate per-workspace (or single-run) Commit/Merge/MR drafts & branch defaults when run OR active workspace switches
  useEffect(() => {
    const prevOwner = draftOwnerKeyRef.current;
    const prevRunId = draftOwnerRunIdRef.current;
    if (prevOwner && prevOwner !== deliveryKey) {
      saveDeliveryDraft(prevOwner, latestDraftEntryRef.current);
      // P1-10: Always save commentBody into the PREVIOUS run's global comment cache (even across run switches!)
      if (prevRunId && prevOwner !== prevRunId) {
        syncRunCommentCache(
          prevRunId,
          latestDraftEntryRef.current.commentBody,
          latestDraftEntryRef.current.draftHint.comment
        );
      }
    }
    draftOwnerKeyRef.current = deliveryKey;
    draftOwnerRunIdRef.current = run?.id || '';
    // P1-10: Workspace switch keeps comment draft loading & per-key commit requests completely independent!

    setDiff(null);
    setRevertingPath(null);
    setPushBaseOnMerge(false);
    setTargetDropdownOpen(false);
    setTargetQuery('');
    setTargetSearching(false);
    setIntegrateMode('merge');
    setWorkspaceMenuOpen(false);
    setDismissedBanners({});
    loadedDiffKeyRef.current = '';

    if (run && deliveryKey) {
      const srcBranch = activeBranchName || activeBaseBranch || 'develop';
      setMergeSourceBranch(srcBranch);
      const recents = loadRecentMergeTargets(activeRepoId);
      setRecentMergeTargets(recents);
      if (activeWorkspaceMode !== 'direct' && activeBaseBranch && activeBaseBranch !== srcBranch) {
        setMergeTargetBranch(activeBaseBranch);
      } else {
        const firstOther = recents.find(
          (b) => b !== srcBranch && !isHardProtectedBranchName(b, activeRepo?.protected_branches)
        );
        setMergeTargetBranch(firstOther || '');
      }

      const cachedDraft = deliveryDraftsByRun.get(deliveryKey);
      const runGlobalDraft = deliveryKey !== run.id ? deliveryDraftsByRun.get(run.id) : undefined;
      const runGlobalCommentDraft = runGlobalDraft?.commentBody;
      const runGlobalCommentHint = runGlobalDraft?.draftHint?.comment;
      if (cachedDraft) {
        const mergedDraftHint = {
          ...cachedDraft.draftHint,
          ...(runGlobalCommentHint ? { comment: runGlobalCommentHint } : {}),
        };
        setCommitMsg(cachedDraft.commitMsg);
        setMrTitle(cachedDraft.mrTitle);
        setCommentBody(runGlobalCommentDraft ?? cachedDraft.commentBody);
        setDraftHint(mergedDraftHint);
        latestDraftEntryRef.current = {
          ...cachedDraft,
          commentBody: runGlobalCommentDraft ?? cachedDraft.commentBody,
          draftHint: mergedDraftHint,
        };
      } else {
        const prefix =
          workitem.category === 'Bug' || workitem.workitemTypeName.includes('缺陷') ? 'fix' : 'feat';
        const branchDesc = isMultiGit
          ? writableGitWorkspaces.map((w) => `${w.repo_name}:${w.branch_name || '-'}`).join(' / ')
          : activeBranchName;
        const defaultComment =
          runGlobalCommentDraft ??
          (run.summary
            ? `已完成 **${run.workitem_serial}** 修改（分支 \`${branchDesc}\`）：\n\n${run.summary.slice(0, 600)}`
            : `已完成 **${run.workitem_serial}** 修改（分支 \`${branchDesc}\`）。`);
        const nextEntry: DeliveryDraftCacheEntry = {
          commitMsg: `${prefix}(${run.workitem_serial}): ${run.workitem_subject}`,
          mrTitle: `[${run.workitem_serial}] ${run.workitem_subject}`,
          commentBody: defaultComment,
          draftHint: runGlobalCommentHint ? { comment: runGlobalCommentHint } : {},
        };
        setCommitMsg(nextEntry.commitMsg);
        setMrTitle(nextEntry.mrTitle);
        setCommentBody(nextEntry.commentBody);
        setDraftHint(nextEntry.draftHint);
        latestDraftEntryRef.current = nextEntry;
      }
    } else {
      setDiff(null);
      setDraftHint({});
    }
  }, [run?.id, deliveryKey, workitem.id]);

  // Keep merge source branch & delivery state synced when worktree is recreated in-place for the same workspace
  const lastRunWtRef = useRef<{ key: string; branch: string; wtPath: string }>({
    key: '',
    branch: '',
    wtPath: '',
  });
  useEffect(() => {
    const curKey = deliveryKey;
    const curBranch = activeBranchName;
    const curWt = activeWorktreePath;
    const prev = lastRunWtRef.current;
    lastRunWtRef.current = { key: curKey, branch: curBranch, wtPath: curWt };
    if (!curKey || prev.key !== curKey) return;
    if (curBranch !== prev.branch || (curWt && curWt !== prev.wtPath)) {
      const nextSrc = curBranch || activeBaseBranch || 'develop';
      setMergeSourceBranch(nextSrc);
      patchRunDeliveryState(curKey, {
        commitResult: null,
        mergeResult: null,
        mrResult: null,
      });
      if (activeRepoId) {
        void loadRepoBranches(activeRepoId, false);
      }
    }
  }, [deliveryKey, activeBranchName, activeWorktreePath, activeBaseBranch, activeRepoId, loadRepoBranches]);

  // Hydrate & live-subscribe per-workspace delivery action states (commit/push/merge/MR) + run-global Yunxiao state
  // NOTE: Diff reloads are driven strictly by `diffRefreshSeq` (via `onRunUpdated()`) when `visible === true`,
  // avoiding duplicate back-to-back `getRunDiff` + `getRunDiffs` requests on every commit/push/merge/cleanup.
  useEffect(() => {
    setDeliveryState(getRunDeliveryState(deliveryKey));
    if (!deliveryKey || !run?.id) return;
    return subscribeRunDeliveryState(deliveryKey, (next, prev) => {
      setDeliveryState(next);
      if (
        prev.submitting === 'merge' &&
        next.submitting === null &&
        (next.mergeResult?.type === 'ok' ||
          (next.mergeResult?.type === 'warn' && next.mergeResult.localMerged))
      ) {
        if (activeRepoId) {
          setRecentMergeTargets(loadRecentMergeTargets(activeRepoId));
          void loadRepoBranches(activeRepoId, false);
        }
      }
      if (prev.submitting === 'cleanup' && next.submitting === null && next.feedback?.type === 'ok') {
        // P1-09: Immediately clear cached diff, summaries & aggregated fingerprint so stale PASS is invalidated!
        setDiff(null);
        setWorkspaceDiffSummaries([]);
        setAggregatedDiffFingerprint('');
        setAggregatedFpStatus('idle');
        loadedDiffKeyRef.current = '';
      }
    });
  }, [deliveryKey, run?.id, activeRepoId, loadRepoBranches]);

  useEffect(() => {
    setYunxiaoState(getRunDeliveryState(yunxiaoKey));
    if (!yunxiaoKey || yunxiaoKey === deliveryKey) return;
    return subscribeRunDeliveryState(yunxiaoKey, (next) => {
      setYunxiaoState(next);
    });
  }, [yunxiaoKey, deliveryKey]);

  // Re-validate reviewRunner if CLI availability changes (e.g. after re-detect in Settings)
  useEffect(() => {
    if (clis.length === 0) return;
    const avail = clis.filter((c) => c.available);
    if (avail.length === 0) return;
    if (!avail.some((c) => c.id === reviewRunner)) {
      const alt = avail.find((c) => c.id !== run?.runner) || avail[0];
      setReviewRunner(alt.id);
      setReviewModel('');
      setReviewEffort('');
    }
  }, [clis, reviewRunner, run?.runner]);

  // P1-09: Invalidate aggregated fingerprint whenever any workspace path/branch topology changes (e.g. cleanup or recreate)
  const workspacesTopologySig = (run?.workspaces || [])
    .map((w) => `${w.id}:${w.worktree_path || ''}:${w.branch_name || ''}`)
    .join('|');
  const prevTopologySigRef = useRef<string>('');
  useEffect(() => {
    const nextSig = `${run?.id || ''}|${workspacesTopologySig}`;
    const prevSig = prevTopologySigRef.current;
    prevTopologySigRef.current = nextSig;
    if (run && prevSig.startsWith(`${run.id}|`) && prevSig !== nextSig) {
      ++diffReqSeqRef.current;
      setDiff(null);
      setLoadingDiff(false);
      setAggregatedDiffFingerprint('');
      setAggregatedFpStatus('idle');
      setWorkspaceDiffSummaries([]);
      loadedDiffKeyRef.current = '';
    }
    if (!visible || !run) return;
    const reqKey = `${run.id}:${effectiveWorkspaceId}`;
    if (loadedDiffKeyRef.current !== reqKey || diffRefreshSeq !== lastHandledDiffSeqRef.current) {
      loadedDiffKeyRef.current = reqKey;
      lastHandledDiffSeqRef.current = diffRefreshSeq;
      void loadDiff(run.id, effectiveWorkspaceId || undefined, isMultiWorkspace);
    }
  }, [visible, run?.id, workspacesTopologySig, effectiveWorkspaceId, isMultiWorkspace, diffRefreshSeq, loadDiff]);

  // Fallback hydration from legacy cross-review banner if no saved review_runner in SQLite yet
  useEffect(() => {
    if (!run || workitemPrefs?.review_runner) return;
    if (hydratedHistoryRunRef.current === run.id) return;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].run_id !== run.id) continue;
      const m = parseEventMeta(events[i].meta);
      if (m.isCrossBanner === true && typeof m.reviewerRunner === 'string') {
        const rr = m.reviewerRunner;
        if (rr === 'agy' || rr === 'codex' || rr === 'claude' || rr === 'pi') {
          hydratedHistoryRunRef.current = run.id;
          setReviewRunner(rr);
          if (typeof m.reviewerModel === 'string') setReviewModel(m.reviewerModel);
          if (typeof m.customPrompt === 'string' && !reviewCustomPrompt) {
            setReviewCustomPrompt(m.customPrompt);
          }
          if (m.autoFix === false) setDialogueMode('single');
          else if (m.untilPass === true) setDialogueMode('until-pass');
          else setDialogueMode('loop-2');
        }
        break;
      }
    }
  }, [run?.id, events, workitemPrefs?.review_runner]);

  // Featherweight cross-review summary strictly scoped to the LATEST cross-review session
  // (never inherits an older PASS across a restarted/aborted/baseInvalidated session)
  const crossSummary = useMemo(() => {
    const sessionIds = new Set<string>();
    let currentSessionId = '';
    let latestReviewerMarkdown = '';
    let lastCrossKind: RunEventRecord['kind'] | null = null;
    let latestVerdict: 'PASS' | 'NEEDS_FIX' | null = null;
    let latestStoppedWithoutVerdict = false;
    let latestRound = 0;
    let latestStagnated = false;
    let latestStaleVerdict = false;
    let latestPassFullDiffFingerprint = '';
    let hasCodingEventAfterPass = false;
    let latestReviewScope: CrossReviewScope = 'full';

    const resetSessionFields = () => {
      latestReviewerMarkdown = '';
      latestVerdict = null;
      latestStoppedWithoutVerdict = false;
      latestRound = 0;
      latestStagnated = false;
      latestStaleVerdict = false;
      latestPassFullDiffFingerprint = '';
      hasCodingEventAfterPass = false;
    };

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev.meta || !ev.meta.includes('isCrossDialogue')) {
        if (
          latestVerdict === 'PASS' &&
          (ev.kind === 'tool_call' || ev.kind === 'command' || ev.kind === 'done')
        ) {
          hasCodingEventAfterPass = true;
        }
        continue;
      }
      const m = parseEventMeta(ev.meta);
      if (m.isCrossDialogue !== true) {
        if (
          latestVerdict === 'PASS' &&
          (ev.kind === 'tool_call' || ev.kind === 'command' || ev.kind === 'done')
        ) {
          hasCodingEventAfterPass = true;
        }
        continue;
      }
      const sid = typeof m.crossSessionId === 'string' ? m.crossSessionId : '';
      if (sid) {
        sessionIds.add(sid);
        if (sid !== currentSessionId) {
          currentSessionId = sid;
          resetSessionFields();
        }
      } else if (m.isCrossBanner === true) {
        resetSessionFields();
      }
      if (m.isCrossBanner === true) {
        latestReviewScope = m.reviewScope === 'uncommitted' ? 'uncommitted' : 'full';
      }
      lastCrossKind = ev.kind;
      if (typeof m.round === 'number' && m.round > 0) {
        latestRound = m.round;
      }
      if (ev.kind === 'message' && m.actor === 'reviewer' && ev.content.trim()) {
        latestReviewerMarkdown = ev.content;
      }
      if (ev.kind === 'done') {
        if (m.verdict === 'PASS' || m.verdict === 'NEEDS_FIX') {
          latestVerdict = m.verdict;
          latestStoppedWithoutVerdict = false;
        } else {
          latestVerdict = null;
          latestStoppedWithoutVerdict = true;
        }
        latestStagnated = m.stagnated === true;
        latestStaleVerdict = m.staleVerdict === true;
        latestPassFullDiffFingerprint =
          m.verdict === 'PASS'
            ? typeof m.fullDiffFingerprint === 'string' && m.fullDiffFingerprint
              ? m.fullDiffFingerprint
              : m.reviewScope !== 'uncommitted' && typeof m.diffFingerprint === 'string'
                ? m.diffFingerprint
                : ''
            : '';
        hasCodingEventAfterPass = false;
      } else if (ev.kind === 'error') {
        latestVerdict = null;
        latestStoppedWithoutVerdict = true;
        latestPassFullDiffFingerprint = '';
        hasCodingEventAfterPass = false;
      }
    }

    let latestEventIsCross = false;
    if (events.length > 0) {
      const lastEv = events[events.length - 1];
      if (lastEv.meta && lastEv.meta.includes('isCrossDialogue')) {
        latestEventIsCross = parseEventMeta(lastEv.meta).isCrossDialogue === true;
      }
    }

    return {
      sessionCount: sessionIds.size,
      latestReviewerMarkdown,
      lastCrossKind,
      latestEventIsCross,
      latestVerdict,
      latestStoppedWithoutVerdict,
      latestRound,
      latestStagnated,
      latestStaleVerdict,
      latestPassFullDiffFingerprint,
      hasCodingEventAfterPass,
      latestReviewScope,
    };
  }, [events]);

  const currentFullFingerprintForPass = isMultiGit
    ? aggregatedFpStatus === 'ready'
      ? aggregatedDiffFingerprint
      : ''
    : diff?.fingerprint || '';

  const isPassVerifying = Boolean(
    crossSummary.latestVerdict === 'PASS' &&
      !crossSummary.latestStaleVerdict &&
      !crossSummary.hasCodingEventAfterPass &&
      ((loadingDiff && !diff) || (isMultiGit && aggregatedFpStatus === 'checking'))
  );

  const isPassVerdictStale = Boolean(
    crossSummary.latestStaleVerdict ||
      (crossSummary.latestVerdict === 'PASS' &&
        !isPassVerifying &&
        (crossSummary.hasCodingEventAfterPass ||
          !currentFullFingerprintForPass ||
          !crossSummary.latestPassFullDiffFingerprint ||
          crossSummary.latestPassFullDiffFingerprint !== currentFullFingerprintForPass))
  );

  const isCrossRunning = Boolean(
    run?.status === 'running' &&
      (crossStreamingLabel ||
        (crossSummary.latestEventIsCross &&
          crossSummary.lastCrossKind !== 'done' &&
          crossSummary.lastCrossKind !== 'error'))
  );

  const reviewRunnerModels = modelsCatalog?.models?.[reviewRunner] || [];
  const reviewRunnerDefault = modelsCatalog?.defaults?.[reviewRunner] || '';
  const selectedReviewModelOpt = useMemo(() => {
    if (reviewModel) {
      return (
        reviewRunnerModels.find(
          (m) => m.id === reviewModel || Object.values(m.variantMap || {}).includes(reviewModel)
        ) || null
      );
    }
    if (!reviewRunnerDefault) return reviewRunnerModels[0] || null;
    return (
      reviewRunnerModels.find(
        (m) =>
          m.id === reviewRunnerDefault ||
          Object.values(m.variantMap || {}).includes(reviewRunnerDefault)
      ) || null
    );
  }, [reviewModel, reviewRunnerModels, reviewRunnerDefault]);

  const reviewRunnerEfforts = useMemo(() => {
    if (selectedReviewModelOpt && Array.isArray(selectedReviewModelOpt.efforts)) {
      return selectedReviewModelOpt.efforts;
    }
    return modelsCatalog?.efforts?.[reviewRunner] || [];
  }, [selectedReviewModelOpt, modelsCatalog, reviewRunner]);

  useEffect(() => {
    if (reviewEffort && reviewRunnerEfforts.length > 0 && !reviewRunnerEfforts.includes(reviewEffort)) {
      setReviewEffort('');
    }
  }, [reviewEffort, reviewRunnerEfforts]);

  const totalStats = useMemo(() => {
    if (!diff) return { adds: 0, dels: 0 };
    return diff.files.reduce(
      (acc, f) => ({ adds: acc.adds + f.additions, dels: acc.dels + f.deletions }),
      { adds: 0, dels: 0 }
    );
  }, [diff]);

  const effectiveSourceBranch = (mergeSourceBranch || activeBranchName || '').trim();
  const effectiveTargetBranch = mergeTargetBranch.trim();

  const selectableTargetBranches = useMemo(() => {
    return repoBranches.filter(
      (b) =>
        !isHardProtectedBranchName(b.name, activeRepo?.protected_branches) &&
        b.name !== effectiveSourceBranch
    );
  }, [repoBranches, effectiveSourceBranch, activeRepo?.protected_branches]);

  const filteredTargetBranches = useMemo(() => {
    const q = targetSearching ? targetQuery.trim().toLowerCase() : '';
    const list = q
      ? selectableTargetBranches.filter((b) => b.name.toLowerCase().includes(q))
      : selectableTargetBranches;
    return list.slice(0, 60);
  }, [selectableTargetBranches, targetQuery, targetSearching]);

  const quickTargetBranches = useMemo(() => {
    const picked: string[] = [];
    const addIfValid = (name?: string) => {
      const clean = (name || '').trim();
      if (
        !clean ||
        clean === effectiveSourceBranch ||
        isHardProtectedBranchName(clean, activeRepo?.protected_branches) ||
        picked.includes(clean)
      ) {
        return;
      }
      picked.push(clean);
    };
    if (activeBaseBranch) addIfValid(activeBaseBranch);
    for (const r of recentMergeTargets) addIfValid(r);
    for (const b of selectableTargetBranches) {
      if (picked.length >= 4) break;
      if (/^(ai|agents)\//i.test(b.name)) continue;
      addIfValid(b.name);
    }
    return picked.slice(0, 4);
  }, [
    activeBaseBranch,
    recentMergeTargets,
    selectableTargetBranches,
    effectiveSourceBranch,
    activeRepo?.protected_branches,
  ]);

  const otherLocalSourceBranches = useMemo(() => {
    return repoBranches.filter(
      (b) =>
        b.hasLocal &&
        !isHardProtectedBranchName(b.name, activeRepo?.protected_branches) &&
        b.name !== activeBranchName &&
        b.name !== activeBaseBranch
    );
  }, [repoBranches, activeBranchName, activeBaseBranch, activeRepo?.protected_branches]);

  const selectedTargetIsRelease = useMemo(
    () =>
      Boolean(
        effectiveTargetBranch &&
          isReleaseBranchName(effectiveTargetBranch, activeRepo?.release_branches)
      ),
    [effectiveTargetBranch, activeRepo?.release_branches]
  );
  const selectedTargetIsHardProtected = useMemo(
    () =>
      Boolean(
        effectiveTargetBranch &&
          isHardProtectedBranchName(effectiveTargetBranch, activeRepo?.protected_branches)
      ),
    [effectiveTargetBranch, activeRepo?.protected_branches]
  );

  const handleRevertFile = useCallback(
    async (filePath: string, status: string, oldPath?: string) => {
      if (!run) return;
      const requestRunId = run.id;
      const requestWsId = activeWorkspaceIdRef.current || undefined;
      const requestDeliveryKey = activeDeliveryKeyRef.current;
      const isSameContext = () =>
        activeRunIdRef.current === requestRunId &&
        (!requestWsId || activeWorkspaceIdRef.current === requestWsId) &&
        activeDeliveryKeyRef.current === requestDeliveryKey;
      const isRename = status === 'R' && Boolean(oldPath);
      const isUntracked = !isRename && (status === '?' || status === '??' || status === 'A');
      const ok = await confirmDialog({
        title: isRename ? '撤销文件重命名' : '撤销文件改动',
        message: isRename
          ? `确认撤销文件重命名（${oldPath} → ${filePath}）吗？\n\n将移除新路径并还原原文件 ${oldPath}。`
          : `确认撤销文件 ${filePath} 的改动吗？\n\n${
              isUntracked ? '如果是未提交的新增文件，该文件将被删除。' : '将还原为当前分支 HEAD 版本。'
            }`,
        confirmLabel: '确认撤销',
        tone: 'danger',
      });
      if (!ok) return;
      setRevertingPath(filePath);
      setFeedback(null);
      try {
        const res = await api.revertRunFile(requestRunId, filePath, oldPath, requestWsId);
        // P1-10: Only refresh the currently active workspace so Repo A revert never clobbers Repo B's diff load!
        if (isSameContext()) {
          setFeedback({
            type: 'ok',
            text:
              res.action === 'deleted'
                ? `已删除新增文件：${res.filePath}`
                : isRename && oldPath
                  ? `已撤销重命名并还原：${oldPath}`
                  : `已撤销文件改动：${res.filePath}`,
          });
          await loadDiff(requestRunId, requestWsId, isMultiWorkspace);
        }
        await onRunUpdated();
      } catch (e) {
        if (isSameContext()) {
          setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
        }
      } finally {
        if (isSameContext()) {
          setRevertingPath(null);
        }
      }
    },
    [run, isMultiWorkspace, loadDiff, onRunUpdated, setFeedback]
  );

  if (!run) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-[var(--ink-muted)] bg-[var(--surface-nav)]">
        请先启动一次 AI 运行后再审阅代码 Diff 与交付。
      </div>
    );
  }

  const handleGenerateDraft = async (target: 'commit' | 'comment') => {
    const requestRunId = run.id;
    const requestWsId = target === 'commit' ? effectiveWorkspaceId || undefined : undefined;
    const requestDeliveryKey = deliveryKey;
    const commitReqSeq =
      target === 'commit'
        ? (commitDraftReqSeqByKeyRef.current.get(requestDeliveryKey) || 0) + 1
        : 0;
    const commentReqSeq = target === 'comment' ? ++commentDraftReqSeqRef.current : 0;
    const startCommitEditSeq =
      target === 'commit' ? commitMsgEditSeqByKeyRef.current.get(requestDeliveryKey) || 0 : 0;
    const startMrTitleEditSeq =
      target === 'commit' ? mrTitleEditSeqByKeyRef.current.get(requestDeliveryKey) || 0 : 0;
    const startCommentEditSeq = commentBodyEditSeqRef.current;

    if (target === 'commit') {
      commitDraftReqSeqByKeyRef.current.set(requestDeliveryKey, commitReqSeq);
      setDraftingCommitKeys((prev) =>
        prev.includes(requestDeliveryKey) ? prev : [...prev, requestDeliveryKey]
      );
    } else {
      setDraftingCommentRunId(requestRunId);
    }
    setFeedback(null);

    try {
      const { draft } = await api.draftDelivery(requestRunId, target, requestWsId);
      if (activeRunIdRef.current !== requestRunId) return;

      const sourceLabel =
        draft.source === 'pi'
          ? '本机 Pi CLI'
          : draft.source === 'codex'
            ? '本机 Codex CLI'
            : draft.source === 'claude'
              ? '本机 Claude Code CLI'
              : draft.usedLlm
                ? 'AI 模型'
                : '内置模板';

      if (target === 'commit') {
        if (commitDraftReqSeqByKeyRef.current.get(requestDeliveryKey) !== commitReqSeq) return;
        const commitEdited =
          (commitMsgEditSeqByKeyRef.current.get(requestDeliveryKey) || 0) !== startCommitEditSeq;
        const mrEdited =
          (mrTitleEditSeqByKeyRef.current.get(requestDeliveryKey) || 0) !== startMrTitleEditSeq;

        // P1-10: If user switched to another repo while commit draft was generating,
        // save ONLY unedited fields into the original repo's cache without overwriting manual edits!
        if (activeDeliveryKeyRef.current !== requestDeliveryKey) {
          const cached = deliveryDraftsByRun.get(requestDeliveryKey);
          saveDeliveryDraft(requestDeliveryKey, {
            commitMsg:
              !commitEdited && draft.commitMessage
                ? draft.commitMessage
                : cached?.commitMsg || '',
            mrTitle:
              !mrEdited && draft.mrTitle
                ? draft.mrTitle
                : cached?.mrTitle || '',
            commentBody: cached?.commentBody || '',
            draftHint: {
              ...(cached?.draftHint || {}),
              commit: { text: `已由 ${sourceLabel} 生成`, isAi: draft.usedLlm },
            },
          });
          return;
        }

        const skippedEdited: string[] = [];
        if (draft.commitMessage) {
          if (!commitEdited) {
            setCommitMsg(draft.commitMessage);
          } else {
            skippedEdited.push('Commit Message');
          }
        }
        if (draft.mrTitle) {
          if (!mrEdited) {
            setMrTitle(draft.mrTitle);
          } else {
            skippedEdited.push('MR 标题');
          }
        }
        setDraftHint((prev) => ({
          ...prev,
          commit: { text: `已由 ${sourceLabel} 生成`, isAi: draft.usedLlm },
        }));
        const keepNote =
          skippedEdited.length > 0 ? `（已保留你手动修改的 ${skippedEdited.join('、')}）` : '';
        setFeedback({
          type: 'ok',
          text:
            draft.source === 'template'
              ? `已用内置模板生成 Commit Message（安装并配置本机 Pi / Codex / Claude Code CLI 可启用智能提炼）${keepNote}`
              : `已通过 ${sourceLabel} 根据当前 Diff 生成 Commit Message 与 MR 标题${keepNote}`,
        });
      } else {
        if (commentReqSeq !== commentDraftReqSeqRef.current) return;
        const keptManualComment = commentBodyEditSeqRef.current !== startCommentEditSeq;
        if (draft.commentBody && !keptManualComment) {
          setCommentBody(draft.commentBody);
          const prevGlobal = deliveryDraftsByRun.get(requestRunId);
          saveDeliveryDraft(requestRunId, {
            commitMsg: prevGlobal?.commitMsg || latestDraftEntryRef.current.commitMsg,
            mrTitle: prevGlobal?.mrTitle || latestDraftEntryRef.current.mrTitle,
            commentBody: draft.commentBody,
            draftHint: {
              ...(prevGlobal?.draftHint || {}),
              comment: { text: `已由 ${sourceLabel} 生成`, isAi: draft.usedLlm },
            },
          });
        }
        setDraftHint((prev) => ({
          ...prev,
          comment: { text: `已由 ${sourceLabel} 生成`, isAi: draft.usedLlm },
        }));
        const keepNote = keptManualComment
          ? '（检测到你在等待期间已手动编辑，已保留你的正文）'
          : '';
        setFeedback({
          type: 'ok',
          text:
            draft.source === 'template'
              ? `已用内置模板生成云效评论草稿（安装并配置本机 Pi / Codex / Claude Code CLI 可启用智能总结）${keepNote}`
              : `已通过 ${sourceLabel} 生成云效工作项评论草稿${keepNote}`,
        });
      }
    } catch (e) {
      if (activeRunIdRef.current !== requestRunId) return;
      if (target === 'commit') {
        if (
          commitDraftReqSeqByKeyRef.current.get(requestDeliveryKey) !== commitReqSeq ||
          activeDeliveryKeyRef.current !== requestDeliveryKey
        ) {
          return;
        }
      } else if (commentReqSeq !== commentDraftReqSeqRef.current) {
        return;
      }
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      if (target === 'commit') {
        if (commitDraftReqSeqByKeyRef.current.get(requestDeliveryKey) === commitReqSeq) {
          setDraftingCommitKeys((prev) => prev.filter((k) => k !== requestDeliveryKey));
        }
      } else if (commentReqSeq === commentDraftReqSeqRef.current) {
        setDraftingCommentRunId((prev) => (prev === requestRunId ? null : prev));
      }
    }
  };

  const handleCommitPush = async (push: boolean) => {
    const requestRunId = run.id;
    const requestKey = deliveryKey;
    const requestWsId = effectiveWorkspaceId || undefined;
    patchRunDeliveryState(requestKey, {
      submitting: push ? 'push' : 'commit',
      commitResult: null,
    });
    try {
      const res = await api.commitPush(requestRunId, commitMsg, push, requestWsId);
      const cleanedLines = (res.output || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(
          (l) =>
            l &&
            !/^To\s+\S+/i.test(l) &&
            !/^[0-9a-f]{7,}\.\.[0-9a-f]{7,}\s+/i.test(l) &&
            !/^branch\s+['"].+['"]\s+set up to track/i.test(l)
        )
        .slice(0, 4);
      patchRunDeliveryState(requestKey, {
        commitResult: {
          type: 'ok',
          title: `${push ? '提交并推送分支成功' : '本地提交成功'} (${res.commitHash})`,
          detail: cleanedLines.join('\n') || undefined,
        },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestKey, {
        commitResult: {
          type: 'err',
          title: push ? '提交或推送失败' : '本地提交失败',
          detail: e instanceof Error ? e.message : String(e),
        },
        submitting: null,
      });
      if ((e as { status?: number })?.status === 409) {
        void onRunUpdated();
      }
    }
  };

  const handleMergeLocal = async () => {
    const source = effectiveSourceBranch;
    const target = effectiveTargetBranch;
    if (!source || !target) {
      setMergeResult({ type: 'err', text: '请先选择要合并的目标分支' });
      return;
    }
    if (source === target) {
      setMergeResult({ type: 'err', text: `源分支与目标分支相同（${source}），请选择其他目标分支` });
      return;
    }
    if (isHardProtectedBranchName(target, activeRepo?.protected_branches)) {
      const ruleText = activeRepo?.protected_branches?.trim() || DEFAULT_PROTECTED_BRANCH_SPEC;
      setMergeResult({
        type: 'err',
        text: `硬护栏拦截：禁止一键合并到受保护主干/生产分支 ${target}（规则：${ruleText}，可在仓库设置中调整）`,
      });
      return;
    }

    const isRelease = isReleaseBranchName(target, activeRepo?.release_branches);
    const behaviorNote =
      '工作台不会切换主仓库当前分支：若目标分支未被任何工作区检出，将在独立临时工作区完成合并并自动清理；若已检出在安全工作区，将原地更新该目录文件。若源分支是未推送到远程的隔离任务分支且目标已前进，工作台会先尝试安全自动 rebase 以保持线性历史。';
    const confirmMsg = isRelease
      ? `⚠️ 发布分支二次确认：\n\n即将把已提交的 ${source} 合并到本地 ${target}${
          pushBaseOnMerge
            ? `，并推送本次合并结果至 origin/${target}（可能触发自动发版/测试环境流水线）`
            : '（仅本地合并，暂不推送远程）'
        }。\n\n${behaviorNote}\n\n确认继续吗？`
      : `确认将已提交的 ${source} 合并到本地 ${target}${
          pushBaseOnMerge ? `，并推送本次合并结果至 origin/${target}` : '（不推送远程）'
        } 吗？\n\n${behaviorNote}`;

    const ok = await confirmDialog({
      title: isRelease ? '发布分支合并二次确认' : '确认本地合并分支',
      message: confirmMsg,
      confirmLabel: '确认合并',
      tone: isRelease ? 'warning' : 'default',
    });
    if (!ok) return;

    const requestRunId = run.id;
    const requestKey = deliveryKey;
    const requestWsId = effectiveWorkspaceId || undefined;
    const requestBranchName = activeBranchName;
    const requestBaseBranch = activeBaseBranch;
    const targetRepoId = activeRepoId;
    patchRunDeliveryState(requestKey, { submitting: 'merge', mergeResult: null });
    let shouldRefresh = false;
    try {
      const res = await api.mergeLocal(requestRunId, {
        sourceBranch: source,
        targetBranch: target,
        pushTarget: pushBaseOnMerge,
        allowReleaseTarget: isRelease,
        ...(requestWsId ? { workspaceId: requestWsId } : {}),
      });
      rememberMergeTarget(targetRepoId, res.targetBranch);
      shouldRefresh = Boolean(res.localMerged || res.localResultPresent || res.pushed);
      patchRunDeliveryState(requestKey, {
        mergeResult: buildMergeResultState(res, {
          requestBranchName,
          requestBaseBranch,
        }),
        submitting: null,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      patchRunDeliveryState(requestKey, {
        mergeResult: { type: 'err', text: msg },
        submitting: null,
      });
      if ((e as { status?: number })?.status === 409) {
        void onRunUpdated();
      }
      return;
    }
    if (shouldRefresh) {
      try {
        await onRunUpdated();
      } catch (refreshErr) {
        console.warn('[codeup-auto] Failed to refresh run state after merge:', refreshErr);
      }
    }
  };

  const handlePromoteFromBase = () => {
    const base = activeBaseBranch || 'develop';
    setMergeSourceBranch(base);
    const nextRecent = recentMergeTargets.find(
      (b) => b !== base && !isHardProtectedBranchName(b, activeRepo?.protected_branches)
    );
    setMergeTargetBranch(nextRecent || '');
    setPushBaseOnMerge(true);
    setMergeResult(null);
    if (!nextRecent) {
      setTargetDropdownOpen(true);
    }
  };

  const handleSyncYunxiao = async () => {
    const requestRunId = run.id;
    const targetWorkitemId = workitem.id;
    const trimmedComment = commentBody.trim();
    const shouldPostComment = Boolean(
      trimmedComment && !workitem.isLocal && trimmedComment !== lastPostedComment
    );
    patchRunDeliveryState(requestRunId, { submitting: 'yunxiao', yunxiaoResult: null });
    try {
      const doneNotes: string[] = [];
      let postedCommentText = lastPostedComment;
      let didPostComment = commentSynced;
      const expectedContext = {
        expectedProfileId: yunxiaoProfileId,
        expectedOrgId: yunxiaoOrgId,
        expectedUserId: yunxiaoUserId,
      };
      if (
        !workitem.isLocal &&
        (shouldPostComment || Boolean(nextStatusId)) &&
        yunxiaoProfileId !== 'mock' &&
        (!yunxiaoUserId || !yunxiaoOrgId)
      ) {
        throw new Error('云效账号身份信息尚未加载完成，无法校验操作人归属，请稍候刷新页面后再试');
      }
      if (shouldPostComment) {
        await api.postWorkitemComment(targetWorkitemId, trimmedComment, expectedContext);
        didPostComment = true;
        postedCommentText = trimmedComment;
        doneNotes.push('已发表云效评论');
        // Persist comment dedupe immediately so a subsequent status-update failure won't repost on retry
        patchRunDeliveryState(requestRunId, {
          commentSynced: true,
          lastPostedComment: trimmedComment,
        });
      }
      if (nextStatusId && !workitem.isLocal) {
        await api.updateWorkitemStatus(targetWorkitemId, nextStatusId, expectedContext);
        doneNotes.push('已更新云效任务状态');
      }
      patchRunDeliveryState(requestRunId, {
        commentSynced: didPostComment,
        lastPostedComment: postedCommentText,
        yunxiaoResult:
          doneNotes.length === 0
            ? {
                type: 'err',
                text:
                  trimmedComment && trimmedComment === lastPostedComment
                    ? '当前评论内容已发表过，如需流转状态请先选择目标状态，或修改评论后再发表'
                    : '请填写评论内容或选择目标状态',
              }
            : { type: 'ok', text: doneNotes.join('，') },
        submitting: null,
      });
      if (doneNotes.length > 0) {
        await onWorkitemUpdated();
      }
    } catch (e) {
      patchRunDeliveryState(requestRunId, {
        yunxiaoResult: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        submitting: null,
      });
    }
  };

  const handleCreateMr = async () => {
    if (yunxiaoProfileId !== 'mock' && (!yunxiaoUserId || !yunxiaoOrgId)) {
      setMrResult({ type: 'err', text: '云效身份尚未就绪，请刷新页面并确认账号后再创建 MR。' });
      return;
    }
    if (!mrTitle.trim()) {
      setMrResult({ type: 'err', text: '请先填写 MR 标题' });
      return;
    }
    const requestRunId = run.id;
    const requestKey = deliveryKey;
    const requestWsId = effectiveWorkspaceId || undefined;
    patchRunDeliveryState(requestKey, { submitting: 'mr', mrResult: null });
    try {
      const mrSource = effectiveSourceBranch || activeBranchName;
      const mrTarget =
        effectiveTargetBranch && effectiveTargetBranch !== mrSource
          ? effectiveTargetBranch
          : activeBaseBranch;
      const { mr } = await api.createMr(requestRunId, {
        expectedProfileId: yunxiaoProfileId,
        expectedOrgId: yunxiaoOrgId,
        expectedUserId: yunxiaoUserId,
        title: mrTitle.trim(),
        description: commentBody,
        sourceBranch: mrSource,
        targetBranch: mrTarget,
        ...(requestWsId ? { workspaceId: requestWsId } : {}),
      });
      patchRunDeliveryState(requestKey, {
        mrResult: {
          type: 'ok',
          text: `Codeup MR (${mrSource} → ${mrTarget}) 已创建`,
          webUrl: mr.webUrl || undefined,
        },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestKey, {
        mrResult: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        submitting: null,
      });
      if ((e as { status?: number })?.status === 409) {
        void onRunUpdated();
      }
    }
  };

  const handleMarkCompleted = async () => {
    const requestRunId = run.id;
    const requestKey = deliveryKey;
    setMarkingCompleteRunId(requestRunId);
    patchRunDeliveryState(requestKey, { feedback: null });
    try {
      await api.completeRun(requestRunId);
      patchRunDeliveryState(requestKey, {
        feedback: { type: 'ok', text: '已标记本轮任务为已完成' },
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestKey, {
        feedback: { type: 'err', text: e instanceof Error ? e.message : String(e) },
      });
      if ((e as { status?: number })?.status === 409) {
        void onRunUpdated();
      }
    } finally {
      setMarkingCompleteRunId((prev) => (prev === requestRunId ? null : prev));
    }
  };

  const handleIsolateDeps = async () => {
    const ok = await confirmDialog({
      title: '将当前 Worktree 转为独立依赖',
      message: `将安全解除当前 Worktree 内的 node_modules 目录联接（绝不影响原主仓库），并在该 Worktree 内执行离线优先依赖安装。\n\n若该 Worktree 正在运行 Vite / dev server，请先停止服务后再点确认。`,
      confirmLabel: '解除联接并独立安装',
      tone: 'default',
    });
    if (!ok) return;
    const requestRunId = run.id;
    const requestKey = deliveryKey;
    const requestWsId = effectiveWorkspaceId || undefined;
    patchRunDeliveryState(requestKey, { submitting: 'isolate-deps', feedback: null });
    try {
      const res = await api.isolateRunDeps(requestRunId, requestWsId);
      patchRunDeliveryState(requestKey, {
        feedback: { type: 'ok', text: res.message || '已完成 Worktree 依赖独立化' },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestKey, {
        feedback: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        submitting: null,
      });
    }
  };

  const handleCleanup = async () => {
    const ok = await confirmDialog({
      title: '清理隔离 Worktree 目录',
      message: `确认清理隔离目录 ${activeWorktreePath} 吗？\n\n将保留本地分支 ${activeBranchName}，但目录内未提交的改动会丢失。`,
      confirmLabel: '确认清理',
      tone: 'danger',
    });
    if (!ok) return;
    const requestRunId = run.id;
    const requestKey = deliveryKey;
    const requestWsId = effectiveWorkspaceId || undefined;
    patchRunDeliveryState(requestKey, { submitting: 'cleanup', feedback: null });
    try {
      await api.cleanupRun(requestRunId, false, requestWsId);
      patchRunDeliveryState(requestKey, {
        feedback: { type: 'ok', text: 'Worktree 隔离目录已清理' },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestKey, {
        feedback: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        submitting: null,
      });
    }
  };

  const handleOpenExternal = async (target: OpenWorktreeTarget) => {
    if (!activeWorktreePath && !run.worktree_path) return;
    const requestRunId = run.id;
    const requestWsId =
      target === 'vscode' && isMultiWorkspace ? undefined : effectiveWorkspaceId || undefined;
    setOpeningTargetState({ runId: requestRunId, target });
    setFeedback(null);
    try {
      const res = await api.openRunWorktree(requestRunId, target, requestWsId);
      if (activeRunIdRef.current !== requestRunId) return;
      setFeedback({
        type: 'ok',
        text:
          target === 'vscode'
            ? res.multiRoot
              ? `已用 VS Code 打开多根工作区（${boundWorkspaces.length} 个目录）`
              : '已调用 VS Code 打开工作区'
            : target === 'explorer'
              ? '已在资源管理器中打开目录'
              : '已在终端中打开当前目录',
      });
    } catch (e) {
      if (activeRunIdRef.current !== requestRunId) return;
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setOpeningTargetState((prev) => (prev?.runId === requestRunId ? null : prev));
    }
  };

  const persistReviewPrompt = (val: string, immediate = false) => {
    const wid = workitem.id;
    if (reviewPromptTimerRef.current) {
      clearTimeout(reviewPromptTimerRef.current);
      reviewPromptTimerRef.current = null;
    }
    if (immediate) {
      pendingReviewPromptRef.current = null;
      lastFlushedReviewPromptRef.current = { wid, val };
      onSaveReviewPrefs(wid, { review_custom_prompt: val });
    } else {
      pendingReviewPromptRef.current = { wid, val };
      reviewPromptTimerRef.current = setTimeout(() => {
        reviewPromptTimerRef.current = null;
        pendingReviewPromptRef.current = null;
        lastFlushedReviewPromptRef.current = { wid, val };
        onSaveReviewPrefsRef.current(wid, { review_custom_prompt: val });
      }, 350);
    }
  };

  const handleCrossReview = async () => {
    const requestRunId = run.id;
    setStartingReview(true);
    setFeedback(null);
    const trimmedPrompt = reviewCustomPrompt.trim();
    if (reviewPromptTimerRef.current) {
      clearTimeout(reviewPromptTimerRef.current);
      reviewPromptTimerRef.current = null;
    }
    pendingReviewPromptRef.current = null;
    lastFlushedReviewPromptRef.current = { wid: workitem.id, val: reviewCustomPrompt };
    onSaveReviewPrefs(workitem.id, {
      review_runner: reviewRunner,
      review_model: reviewModel,
      review_effort: reviewEffort,
      review_dialogue_mode: dialogueMode,
      review_execution_mode: reviewExecutionMode,
      review_custom_prompt: reviewCustomPrompt,
    });
    try {
      if (onBeforeCrossReview) {
        await onBeforeCrossReview();
      }
      if (activeRunIdRef.current !== requestRunId) return;
      const autoFix = dialogueMode !== 'single';
      const untilPass = dialogueMode === 'until-pass';
      const maxFixRounds = untilPass ? 8 : 2;
      const reviewRes = await api.reviewRunDiff(requestRunId, {
        runner: reviewRunner,
        model: reviewModel || undefined,
        effort: reviewEffort || undefined,
        autoFix,
        untilPass,
        maxFixRounds,
        customPrompt: trimmedPrompt || undefined,
        reviewScope,
        reviewExecutionMode,
      });
      if (activeRunIdRef.current !== requestRunId) return;
      if (reviewRes?.run) {
        onCrossReviewStarted?.(reviewRes.run);
      }
      // Jump straight to Tab 02 so the user watches the live Dual-AI dialogue full-screen with zero duplicate rendering!
      onGoToStream();
    } catch (e) {
      if (activeRunIdRef.current === requestRunId) {
        setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
        if ((e as { status?: number })?.status === 409) {
          void onRunUpdated();
        }
      }
    } finally {
      if (activeRunIdRef.current === requestRunId) {
        setStartingReview(false);
      }
    }
  };

  const handleSendReviewFix = async () => {
    if (!crossSummary.latestReviewerMarkdown) return;
    const requestRunId = run.id;
    setSendingFix(true);
    setFeedback(null);
    const trimmedPrompt = reviewCustomPrompt.trim();
    persistReviewPrompt(reviewCustomPrompt, true);
    try {
      await onSendReviewToFix(crossSummary.latestReviewerMarkdown, trimmedPrompt || undefined);
    } catch (e) {
      if (activeRunIdRef.current === requestRunId) {
        setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      if (activeRunIdRef.current === requestRunId) {
        setSendingFix(false);
      }
    }
  };

  const effectiveReviewDefaultEffort =
    selectedReviewModelOpt?.defaultEffort ||
    (reviewRunnerEfforts.length > 0 ? reviewRunnerEfforts[reviewRunnerEfforts.length - 1] : '');
  const effectiveUncommittedCount =
    isMultiGit && workspaceDiffSummaries.length > 0
      ? workspaceDiffSummaries
          .filter((s) => s.access === 'write' && s.isGit && s.hasUncommitted)
          .reduce((sum, s) => sum + (s.uncommittedFileCount ?? s.fileCount), 0)
      : diff?.uncommittedFileCount ?? (diff?.hasUncommitted ? diff.files.length : 0);
  const aggregatedFullFileCount =
    isMultiGit && workspaceDiffSummaries.length > 0
      ? workspaceDiffSummaries
          .filter((s) => s.access === 'write' && s.isGit)
          .reduce((sum, s) => sum + s.fileCount, 0)
      : diff?.files.length ?? 0;
  const reviewScopeFileCount =
    reviewScope === 'uncommitted' ? effectiveUncommittedCount : aggregatedFullFileCount;

  const isNonGitRunView =
    writableGitWorkspaces.length === 0 &&
    (Boolean(diff?.isNonGit) ||
      run.repo_id === SCRATCH_REPO_ID ||
      Boolean(activeRepo && activeRepo.is_git === false) ||
      (activeWorkspaceMode === 'direct' && !activeBranchName));

  if (isNonGitRunView) {
    const isScratch = run.repo_id === SCRATCH_REPO_ID;
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[var(--canvas)]">
        <div className="h-9 px-3 md:px-4 border-b border-[var(--line)] bg-[var(--surface-editor)] flex items-center justify-between gap-2 md:gap-3 shrink-0 text-[11px]">
          <div className="flex items-center gap-2 text-[var(--ink-secondary)] min-w-0">
            {isScratch ? (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--running-soft)] border border-[var(--running-border)] text-[var(--running)] font-medium"
                title={run.worktree_path || '独立测试沙盒'}
              >
                <FlaskConical className="w-3 h-3 shrink-0" />
                <span>独立测试沙盒（无 Git）</span>
              </span>
            ) : (
              <>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--surface-subtle)] text-[var(--ink-primary)] font-medium">
                  <FolderGit2 className="w-3 h-3 text-[var(--ink-secondary)]" />
                  <span>{repo?.name || '普通本地目录'}</span>
                </span>
                <span className="px-2 py-0.5 rounded bg-[var(--running-soft)] border border-[var(--running-border)] text-[var(--running)] font-medium">
                  非 Git 普通目录
                </span>
              </>
            )}
          </div>
          {run.worktree_path && (
            <div className="hidden md:flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('vscode')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition cursor-pointer"
              >
                <Code2 className="w-3 h-3" />
                <span>VS Code</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('explorer')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition cursor-pointer"
              >
                <FolderOpen className="w-3 h-3" />
                <span>打开目录</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('terminal')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition cursor-pointer"
              >
                <TerminalSquare className="w-3 h-3" />
                <span>终端</span>
              </button>
            </div>
          )}
        </div>
        <div className="flex-1 overflow-y-auto p-3.5 md:p-6">
          <div className="max-w-2xl mx-auto rounded-lg border border-[var(--line)] bg-[var(--surface-editor)] p-4 md:p-6 space-y-4">
            <div className="space-y-1.5">
              <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
                {isScratch ? '独立测试工作区（免 Git 交付）' : '非 Git 普通目录（免 Git 交付）'}
              </h3>
              <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                {isScratch
                  ? '该测试用例会话运行在独立的测试沙盒目录中，不涉及代码分支、Git Diff 或提交合并。AI 生成的测试报告与截图可直接在「执行会话」页查看，或点击上方按钮打开本地目录查看文件。'
                  : '当前目录不是 Git 仓库，因此无需代码 Diff 对比、提交推送或分支合并。你可以直接打开目录查看产出文件，或回到「执行会话」继续交互。'}
              </p>
              {run.worktree_path && (
                <div className="pt-1 text-[11px] font-mono text-[var(--ink-muted)] break-all">
                  工作目录：{run.worktree_path}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2 flex-wrap pt-1">
              <button
                type="button"
                onClick={onGoToStream}
                className="btn-primary h-8 px-3.5 text-xs"
              >
                <span>返回执行会话查看结果</span>
              </button>
              {run.worktree_path && (
                <button
                  type="button"
                  disabled={openingTarget !== null}
                  onClick={() => void handleOpenExternal('explorer')}
                  className="hidden md:inline-flex btn-secondary h-8 px-3 text-xs"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>打开工作目录</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  type ChipTone = 'muted' | 'running' | 'success' | 'warning' | 'danger' | 'accent' | 'reviewer';
  interface OverviewChip {
    id: 'review' | 'commit' | 'merge';
    label: string;
    value: string;
    tone: ChipTone;
    spinning?: boolean;
    title?: string;
    onClick: () => void;
  }

  const scrollToRef = (ref: React.RefObject<HTMLDivElement | null>) => {
    requestAnimationFrame(() =>
      ref.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    );
  };

  const scrollToIntegrate = (preferMr = false) => {
    if (preferMr && activeRepo?.codeup_repo_id) setIntegrateMode('mr');
    scrollToRef(integrateSectionRef);
  };

  const reviewChip: OverviewChip = isCrossRunning
    ? {
        id: 'review',
        label: '双 AI 互审',
        value: '互审中',
        tone: 'running',
        spinning: true,
        title: crossStreamingLabel || '双 AI 实时对话进行中',
        onClick: () => scrollToRef(reviewSectionRef),
      }
    : crossCheckpoint?.integrityViolation
      ? {
          id: 'review',
          label: '双 AI 互审',
          value: `R${crossCheckpoint.pass} 需人工核查`,
          tone: 'danger',
          title: 'Reviewer 实测期间触发工作区只读护栏拦截，请人工核查改动',
          onClick: () => scrollToRef(reviewSectionRef),
        }
      : crossCheckpoint
        ? {
            id: 'review',
            label: '双 AI 互审',
            value: `R${crossCheckpoint.pass} 可续跑`,
            tone: 'warning',
            onClick: () => scrollToRef(reviewSectionRef),
          }
      : isPassVerifying
        ? {
            id: 'review',
            label: '双 AI 互审',
            value: 'PASS · 核验中...',
            tone: 'muted',
            spinning: true,
            onClick: () => scrollToRef(reviewSectionRef),
          }
        : isPassVerdictStale
        ? {
            id: 'review',
            label: '双 AI 互审',
            value: '结论已过期',
            tone: 'warning',
            onClick: () => scrollToRef(reviewSectionRef),
          }
        : crossSummary.latestVerdict === 'PASS'
          ? {
              id: 'review',
              label: '双 AI 互审',
              value: 'PASS · 可提交',
              tone: 'success',
              onClick: () => scrollToRef(reviewSectionRef),
            }
          : crossSummary.latestVerdict === 'NEEDS_FIX'
            ? {
                id: 'review',
                label: '双 AI 互审',
                value: crossSummary.latestStagnated ? '分歧熔断' : 'NEEDS_FIX',
                tone: 'warning',
                onClick: () => scrollToRef(reviewSectionRef),
              }
            : crossSummary.latestStoppedWithoutVerdict
              ? {
                  id: 'review',
                  label: '双 AI 互审',
                  value: '已停止 · 无有效结论',
                  tone: 'warning',
                  onClick: () => scrollToRef(reviewSectionRef),
                }
              : crossSummary.sessionCount > 0
                ? {
                    id: 'review',
                    label: '双 AI 互审',
                    value: `已完成 ${crossSummary.sessionCount} 次`,
                    tone: 'reviewer',
                    onClick: () => scrollToRef(reviewSectionRef),
                  }
                : {
                    id: 'review',
                    label: '双 AI 互审',
                    value: '未互审',
                    tone: 'muted',
                    onClick: () => scrollToRef(reviewSectionRef),
                  };

  const commitChip: OverviewChip =
    submitting === 'commit' || submitting === 'push'
      ? {
          id: 'commit',
          label: '代码提交',
          value: submitting === 'push' ? '推送中' : '提交中',
          tone: 'running',
          spinning: true,
          onClick: () => scrollToRef(commitSectionRef),
        }
      : commitResult?.type === 'err'
        ? {
            id: 'commit',
            label: '代码提交',
            value: '提交失败',
            tone: 'danger',
            title: commitResult.title,
            onClick: () => scrollToRef(commitSectionRef),
          }
        : loadingDiff && !diff
          ? {
              id: 'commit',
              label: '代码提交',
              value: '计算中...',
              tone: 'muted',
              spinning: true,
              onClick: () => scrollToRef(commitSectionRef),
            }
          : !diff
            ? {
                id: 'commit',
                label: '代码提交',
                value: commitResult?.type === 'ok' ? '已提交' : '未获取 Diff',
                tone: commitResult?.type === 'ok' ? 'success' : 'muted',
                onClick: () => scrollToRef(commitSectionRef),
              }
            : diff.hasUncommitted
              ? {
                  id: 'commit',
                  label: '代码提交',
                  value: '有未提交改动',
                  tone: 'warning',
                  onClick: () => scrollToRef(commitSectionRef),
                }
              : commitResult?.type === 'ok'
                ? {
                    id: 'commit',
                    label: '代码提交',
                    value: '已提交',
                    tone: 'success',
                    title: commitResult.title,
                    onClick: () => scrollToRef(commitSectionRef),
                  }
                : diff.commitCountAhead > 0
                  ? {
                      id: 'commit',
                      label: '代码提交',
                      value: `领先 ${diff.commitCountAhead} 笔`,
                      tone: 'success',
                      onClick: () => scrollToRef(commitSectionRef),
                    }
                  : {
                      id: 'commit',
                      label: '代码提交',
                      value: '无改动',
                      tone: 'muted',
                      onClick: () => scrollToRef(commitSectionRef),
                    };

  const mrChip: OverviewChip | null =
    mrResult?.type === 'err'
      ? {
          id: 'merge',
          label: '分支集成',
          value: 'MR 创建失败',
          tone: 'danger',
          title: mrResult.text,
          onClick: () => scrollToIntegrate(true),
        }
      : mrResult?.type === 'ok' || Boolean(activeMrUrl)
        ? {
            id: 'merge',
            label: '分支集成',
            value: '已建 MR',
            tone: 'accent',
            title: mrResult?.text || activeMrUrl || 'Codeup MR 已创建',
            onClick: () => scrollToIntegrate(true),
          }
        : null;

  const localMergeChip: OverviewChip | null =
    mergeResult?.type === 'err'
      ? {
          id: 'merge',
          label: '分支集成',
          value: '合并失败',
          tone: 'danger',
          title: mergeResult.text,
          onClick: () => scrollToIntegrate(false),
        }
      : mergeResult?.type === 'warn'
        ? {
            id: 'merge',
            label: '分支集成',
            value: mergeResult.chipLabel || '已合并 · 待处理',
            tone: 'warning',
            title: mergeResult.text,
            onClick: () => scrollToIntegrate(false),
          }
        : mergeResult?.type === 'ok'
        ? {
            id: 'merge',
            label: '分支集成',
            value: '已合并',
            tone: 'success',
            title: mergeResult.text,
            onClick: () => scrollToIntegrate(false),
          }
        : null;

  const mergeChip: OverviewChip =
    submitting === 'merge'
      ? {
          id: 'merge',
          label: '分支集成',
          value: '合并中',
          tone: 'running',
          spinning: true,
          onClick: () => scrollToIntegrate(false),
        }
      : submitting === 'mr'
        ? {
            id: 'merge',
            label: '分支集成',
            value: '创建 MR 中',
            tone: 'running',
            spinning: true,
            onClick: () => scrollToIntegrate(true),
          }
        : integrateMode === 'mr' && activeRepo?.codeup_repo_id
          ? mrChip ||
            localMergeChip || {
              id: 'merge',
              label: '分支集成',
              value: '待建 MR',
              tone: 'muted',
              onClick: () => scrollToIntegrate(true),
            }
          : localMergeChip ||
            mrChip || {
              id: 'merge',
              label: '分支集成',
              value: '待合并',
              tone: 'muted',
              onClick: () => scrollToIntegrate(false),
            };

  const overviewChips: OverviewChip[] = [commitChip, mergeChip, reviewChip];

  const chipStyle = (tone: ChipTone) => {
    switch (tone) {
      case 'running':
        return {
          dot: 'bg-[var(--running)]',
          value: 'text-[var(--running)]',
          box: 'border-[var(--running-border)] bg-[var(--running-soft)]/50',
        };
      case 'success':
        return {
          dot: 'bg-[var(--success)]',
          value: 'text-[var(--success)]',
          box: 'border-[var(--success-border)] bg-[var(--success-soft)]/45',
        };
      case 'warning':
        return {
          dot: 'bg-[var(--warning)]',
          value: 'text-[var(--warning)]',
          box: 'border-[var(--warning-border)] bg-[var(--warning-soft)]/50',
        };
      case 'danger':
        return {
          dot: 'bg-[var(--danger)]',
          value: 'text-[var(--danger)]',
          box: 'border-[var(--danger-border)] bg-[var(--danger-soft)]/50',
        };
      case 'accent':
        return {
          dot: 'bg-[var(--accent)]',
          value: 'text-[var(--accent)]',
          box: 'border-[var(--accent-border)] bg-[var(--accent-soft)]/45',
        };
      case 'reviewer':
        return {
          dot: 'bg-[var(--reviewer)]',
          value: 'text-[var(--reviewer)]',
          box: 'border-[var(--reviewer-border)] bg-[var(--reviewer-soft)]/50',
        };
      default:
        return {
          dot: 'bg-[var(--line-control)]',
          value: 'text-[var(--ink-muted)]',
          box: 'border-[var(--line)] bg-[var(--surface-editor)]',
        };
    }
  };

  const repoDisplayName =
    activeRepo?.name ||
    activeWorkspace?.repo_name ||
    (activeWorkspaceMode === 'direct' && activeWorktreePath
      ? activeWorktreePath.split(/[\\/]/).filter(Boolean).pop() || ''
      : '');

  const hardDisabled = /^(?:none|off|无)$/i.test((activeRepo?.protected_branches || '').trim());
  const relDisabled = /^(?:none|off|无)$/i.test((activeRepo?.release_branches || '').trim());
  const bothGuardsDisabled = hardDisabled && relDisabled;

  const showWorktreeMenu = Boolean(activeWorktreePath && activeWorkspaceMode !== 'direct');
  const showYunxiaoCard = !workitem.isTestcase && !workitem.isLocal;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[var(--canvas)]">
      {/* Crisp 36px Top Delivery Context Ribbon */}
      <div className="h-9 px-3 md:px-5 border-b border-[var(--line)] bg-[var(--surface-editor)] flex items-center justify-between gap-2 shrink-0 text-[11px]">
        <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden text-[var(--ink-secondary)]">
          {repoDisplayName && (
            <>
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--surface-subtle)] text-[var(--ink-primary)] font-medium shrink-0 max-w-[160px]"
                title={activeRepo?.local_path || activeWorktreePath || repoDisplayName}
              >
                <FolderGit2 className="w-3 h-3 shrink-0 text-[var(--ink-secondary)]" />
                <span className="truncate">{repoDisplayName}</span>
              </span>
              <span className="text-[var(--line-control)] shrink-0">·</span>
            </>
          )}

          <span
            className={`inline-flex items-center gap-1 font-mono truncate min-w-0 ${
              activeWorkspaceMode === 'direct'
                ? 'text-[var(--warning)] font-medium'
                : 'text-[var(--ink-primary)] font-medium'
            }`}
            title={activeWorktreePath || ''}
          >
            <GitBranch className="w-3 h-3 opacity-75 shrink-0" />
            <span className="truncate">
              {activeWorkspaceMode === 'direct'
                ? `主目录 · ${activeBranchName || '当前分支'}`
                : `${activeBranchName || '-'} → ${activeBaseBranch}`}
            </span>
          </span>

          {diff && (
            <>
              <span className="text-[var(--line-control)] shrink-0 hidden @[680px]:inline">·</span>
              <span className="tabular-nums shrink-0 hidden @[680px]:inline-flex items-center gap-1 text-[var(--ink-secondary)]">
                <span>{diff.files.length} 文件</span>
                <span className="diff-line-add-marker font-semibold">+{totalStats.adds}</span>
                <span className="diff-line-del-marker font-semibold">-{totalStats.dels}</span>
                {diff.commitCountAhead > 0 && (
                  <span className="text-[var(--ink-muted)] hidden @[960px]:inline">
                    · 领先 {diff.commitCountAhead}
                  </span>
                )}
                {diff.hasUncommitted && (
                  <span className="text-[var(--warning)] hidden @[960px]:inline">· 未提交</span>
                )}
              </span>
            </>
          )}

          <span
            className={`hidden @[1040px]:inline-flex items-center gap-1 shrink-0 ml-0.5 ${
              bothGuardsDisabled ? 'text-[var(--ink-muted)]' : 'text-[var(--success)]'
            }`}
            title={`受保护主干（禁止直改/合并）：${activeRepo?.protected_branches?.trim() || DEFAULT_PROTECTED_BRANCH_SPEC}；发布分支（二次确认）：${activeRepo?.release_branches?.trim() || DEFAULT_RELEASE_BRANCH_SPEC}（可在设置 → 仓库配置中自定义）`}
          >
            <ShieldCheck className="w-3 h-3" />
          </span>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            disabled={loadingDiff}
            onClick={() => void loadDiff(run.id, effectiveWorkspaceId || undefined, isMultiWorkspace)}
            className="inline-flex items-center gap-1 h-7 px-2 rounded text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] cursor-pointer transition"
            title="重新计算当前工作区 Diff"
          >
            <RefreshCw className={`w-3 h-3 ${loadingDiff ? 'animate-spin text-[var(--accent)]' : ''}`} />
            <span className="hidden @[760px]:inline">刷新</span>
          </button>

          {activeWorktreePath && (
            <>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('vscode')}
                className="hidden md:inline-flex items-center gap-1 h-7 px-2 rounded text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition cursor-pointer disabled:opacity-45"
                title={
                  isMultiWorkspace
                    ? `在 VS Code 中以多根工作区一起打开全部 ${boundWorkspaces.length} 个目录`
                    : `在 VS Code 中打开 ${activeWorktreePath}`
                }
              >
                <Code2 className="w-3 h-3 text-[var(--ink-muted)]" />
                <span className="hidden @[820px]:inline">VS Code</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('explorer')}
                className="hidden md:inline-flex items-center gap-1 h-7 px-2 rounded text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition cursor-pointer disabled:opacity-45"
                title={`在资源管理器中打开 ${activeWorktreePath}`}
              >
                <FolderOpen className="w-3 h-3 text-[var(--ink-muted)]" />
                <span className="hidden @[920px]:inline">目录</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('terminal')}
                className="hidden md:inline-flex items-center gap-1 h-7 px-2 rounded text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition cursor-pointer disabled:opacity-45"
                title={`在终端中打开 ${activeWorktreePath}`}
              >
                <TerminalSquare className="w-3 h-3 text-[var(--ink-muted)]" />
                <span className="hidden @[920px]:inline">终端</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const targetPath = activeWorktreePath;
                  const requestRunId = run.id;
                  void copyTextSafe(targetPath).then((ok) => {
                    if (activeRunIdRef.current !== requestRunId) return;
                    setFeedback(
                      ok
                        ? { type: 'ok', text: `已复制目录路径：${targetPath}` }
                        : { type: 'err', text: '浏览器剪贴板写入失败，请手动复制路径' }
                    );
                  });
                }}
                className="h-7 w-7 inline-flex items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition cursor-pointer"
                title={`复制目录路径：${activeWorktreePath}`}
              >
                <Copy className="w-3 h-3" />
              </button>
            </>
          )}

          <span className="h-3.5 w-px bg-[var(--line)] mx-1" />

          {run.status === 'completed' ? (
            <span className="inline-flex items-center gap-1 h-6 px-2 rounded border border-[var(--success-border)] bg-[var(--success-soft)] text-[11px] font-medium text-[var(--success)]">
              <CheckCircle2 className="w-3 h-3" />
              <span>已完成</span>
            </span>
          ) : (
            <button
              type="button"
              disabled={
                isMarkingComplete || run.status === 'running' || run.status === 'queued'
              }
              onClick={() => void handleMarkCompleted()}
              className="inline-flex items-center gap-1 h-6 px-2 rounded border border-[var(--success-border)] bg-[var(--success-soft)] hover:brightness-95 text-[11px] font-medium text-[var(--success)] disabled:opacity-40 cursor-pointer transition"
              title="若已在终端或 VS Code 手动提交代码，可一键标记本轮为已完成"
            >
              {isMarkingComplete ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3 h-3" />
              )}
              <span>{isMarkingComplete ? '标记中...' : '标记完成'}</span>
            </button>
          )}

          {showWorktreeMenu && (
            <div className="relative ml-0.5" ref={workspaceMenuRef}>
              <button
                type="button"
                disabled={run.status === 'running'}
                onClick={() => setWorkspaceMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1 h-6 px-2 rounded border border-[var(--line)] bg-[var(--surface-nav)] hover:bg-[var(--surface-hover)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-40 cursor-pointer transition"
                title="管理隔离 Worktree 目录"
              >
                <MoreHorizontal className="w-3.5 h-3.5" />
                <span className="hidden @[720px]:inline">工作区</span>
                {diff?.hasLinkedNodeModules && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-[var(--warning)]"
                    title="当前 Worktree 使用联接依赖"
                  />
                )}
              </button>

              {workspaceMenuOpen && (
                <div className="absolute right-0 top-full mt-1.5 w-48 rounded-lg border border-[var(--line)] bg-[var(--surface-raised)] shadow-xl z-40 py-1 text-xs">
                  {diff?.hasLinkedNodeModules && (
                    <button
                      type="button"
                      disabled={Boolean(submitting) || run.status === 'running'}
                      onClick={() => {
                        setWorkspaceMenuOpen(false);
                        void handleIsolateDeps();
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-[var(--warning)] hover:bg-[var(--surface-hover)] disabled:opacity-40 cursor-pointer transition"
                    >
                      {submitting === 'isolate-deps' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                      ) : (
                        <Wrench className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>{submitting === 'isolate-deps' ? '独立安装中...' : '转为独立依赖'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={submitting === 'cleanup' || run.status === 'running'}
                    onClick={() => {
                      setWorkspaceMenuOpen(false);
                      void handleCleanup();
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-[var(--danger)] hover:bg-[var(--danger-soft)] disabled:opacity-40 cursor-pointer transition"
                  >
                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                    <span>清理隔离目录</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Multi-Workspace Repo Switcher Bar (hidden for single-repo runs) */}
      {(isMultiGit || readonlyWorkspaces.length > 0) && (
        <div
          data-testid="diff-multi-workspace-bar"
          className="px-3 md:px-5 py-1.5 border-b border-[var(--line)] bg-[var(--surface-nav)] flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0 text-[11.5px]"
        >
          {writableGitWorkspaces.map((ws) => {
            const active = ws.id === effectiveWorkspaceId;
            const summary = workspaceDiffSummaries.find((s) => s.workspaceId === ws.id);
            const st = ws.delivery_status || summary?.deliveryStatus;
            const isMissingDir = summary?.exists === false || (ws.workspace_mode === 'worktree' && !ws.worktree_path);
            const stBadge =
              summary?.hasUncommitted
                ? { text: '未提交', cls: 'text-[var(--warning)] bg-[var(--warning-soft)]' }
                : st === 'merged'
                  ? { text: '已合并', cls: 'text-[var(--success)] bg-[var(--success-soft)]' }
                  : st === 'mr_created'
                    ? { text: '已建MR', cls: 'text-[var(--accent)] bg-[var(--accent-soft)]' }
                    : st === 'pushed'
                      ? { text: '已推送', cls: 'text-[var(--success)] bg-[var(--success-soft)]' }
                      : st === 'local_committed'
                        ? { text: '已提交', cls: 'text-[var(--ink-secondary)] bg-[var(--surface-subtle)]' }
                        : null;
            return (
              <button
                key={ws.id}
                type="button"
                data-testid={`diff-ws-tab-${ws.id}`}
                onClick={() => setActiveWorkspaceId(ws.id)}
                className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border transition cursor-pointer whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-[var(--accent-border)] bg-[var(--surface-editor)] text-[var(--ink-primary)] font-semibold shadow-2xs'
                    : 'border-[var(--line)] bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]'
                }`}
                title={`${ws.repo_name} (${ws.branch_name || '-'} → ${ws.base_branch})`}
              >
                <FolderGit2 className={`w-3 h-3 shrink-0 ${active ? 'text-[var(--accent)]' : 'opacity-70'}`} />
                <span>{ws.repo_name || ws.repo_id}</span>
                {summary && (
                  <span className="font-mono text-[10.5px] tabular-nums inline-flex items-center gap-0.5">
                    {isMissingDir ? (
                      <span className="text-[var(--warning)]">
                        {ws.workspace_mode === 'worktree' ? '已清理' : '目录缺失'}
                      </span>
                    ) : summary.fileCount > 0 ? (
                      <>
                        <span className="diff-line-add-marker">+{summary.additions}</span>
                        <span className="diff-line-del-marker">-{summary.deletions}</span>
                      </>
                    ) : summary.commitCountAhead > 0 ? (
                      <span className="text-[var(--ink-muted)]">+{summary.commitCountAhead}笔</span>
                    ) : (
                      <span className="text-[var(--ink-muted)]">无改动</span>
                    )}
                  </span>
                )}
                {stBadge && (
                  <span className={`px-1 py-0.25 rounded text-[9.5px] font-medium ${stBadge.cls}`}>
                    {stBadge.text}
                  </span>
                )}
              </button>
            );
          })}
          {readonlyWorkspaces.map((ws) => (
            <span
              key={ws.id}
              className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-dashed border-[var(--line)] text-[10.5px] text-[var(--ink-muted)] whitespace-nowrap shrink-0"
              title={`只读参考目录（不参与 Git 交付）：${ws.source_path}`}
            >
              <span>只读参考: {ws.repo_name || ws.repo_id}</span>
            </span>
          ))}
        </div>
      )}

      {/* Pinned Global Feedback Strip */}
      {feedback && (
        <div
          className={`shrink-0 border-b px-3 md:px-5 py-1.5 text-xs font-medium flex items-start justify-between gap-3 ${
            feedback.type === 'ok'
              ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
              : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
          }`}
        >
          <div className="flex items-start gap-2 min-w-0 flex-1 max-h-24 overflow-y-auto whitespace-pre-wrap leading-relaxed">
            {feedback.type === 'ok' ? (
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            )}
            <span className="min-w-0 break-words">{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="p-0.5 rounded hover:bg-black/10 shrink-0 cursor-pointer transition"
            title="关闭提示"
            aria-label="关闭提示"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Delivery-First Main Workspace */}
      <div className="flex-1 overflow-y-auto px-3 py-3 md:px-5 md:py-4">
        <div className="max-w-[1320px] mx-auto space-y-3.5 animate-panel-enter">
          {/* Row 1: 3-Chip Live Status Overview */}
          <div className="grid grid-cols-1 @[560px]:grid-cols-3 gap-2">
            {overviewChips.map((chip) => {
              const s = chipStyle(chip.tone);
              return (
                <button
                  key={chip.id}
                  type="button"
                  onClick={chip.onClick}
                  title={chip.title || `${chip.label}：${chip.value}`}
                  className={`rounded-lg border px-3 py-2 flex items-center justify-between gap-2 text-left transition cursor-pointer hover:brightness-97 ${s.box}`}
                >
                  <span className="text-[11px] font-medium text-[var(--ink-secondary)] shrink-0">
                    {chip.label}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1.5 text-[11.5px] font-semibold truncate ${s.value}`}
                  >
                    {chip.spinning ? (
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                    ) : (
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${s.dot}`} />
                    )}
                    <span className="truncate">{chip.value}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {/* Row 2: Compact Collapsible Changed Files & Diff Bar (Collapsed by Default) */}
          <DiffViewerSection
            runId={deliveryKey || run.id}
            visible={visible}
            diff={diff}
            totalStats={totalStats}
            loadingDiff={loadingDiff}
            canRevert={Boolean(
              activeWorktreePath && run.status !== 'running' && diff?.hasUncommitted
            )}
            revertingPath={revertingPath}
            onRevertFile={handleRevertFile}
            fullscreenFeedback={feedback}
            onDismissFeedback={() => setFeedback(null)}
          />

          {/* Row 3: Spacious 2-Column Command Center (Left: Code Delivery | Right: Cross-Review & Check) */}
          <div className="grid grid-cols-1 @[920px]:grid-cols-12 gap-4 items-start">
            {/* ==================== LEFT 7 COLS: CODE DELIVERY ==================== */}
            <div className="@[920px]:col-span-7 space-y-3.5">
              {/* Card 1: Commit & Push */}
              <section
                ref={commitSectionRef}
                className="rounded-lg border border-[var(--line)] bg-[var(--surface-editor)] p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[13px] font-semibold text-[var(--ink-primary)] tracking-[-0.01em]">
                    提交与推送
                  </h3>
                  <button
                    type="button"
                    disabled={isDraftingCommit}
                    onClick={() => void handleGenerateDraft('commit')}
                    title="根据当前 Git Diff 自动提炼 Commit Message 与 MR 标题"
                    className="btn-secondary h-7 px-2.5 text-[11px]"
                  >
                    {isDraftingCommit ? (
                      <Loader2 className="w-3 h-3 text-[var(--accent)] animate-spin" />
                    ) : (
                      <Sparkles className="w-3 h-3 text-[var(--accent)]" />
                    )}
                    <span>{isDraftingCommit ? '生成中...' : 'AI 生成 Commit'}</span>
                  </button>
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label className="text-[11px] font-medium text-[var(--ink-secondary)]">
                      Commit Message
                    </label>
                    {draftHint.commit && (
                      <span
                        className={`text-[10.5px] px-1.5 py-0.5 rounded border ${
                          draftHint.commit.isAi
                            ? 'text-[var(--success)] bg-[var(--success-soft)] border-[var(--success-border)]'
                            : 'text-[var(--warning)] bg-[var(--warning-soft)] border-[var(--warning-border)]'
                        }`}
                      >
                        {draftHint.commit.text}
                      </span>
                    )}
                  </div>
                  <input
                    type="text"
                    value={commitMsg}
                    onChange={(e) => {
                      bumpCommitEditSeq(deliveryKey);
                      setCommitMsg(e.target.value);
                    }}
                    placeholder="feat(serial): ..."
                    className="wb-input w-full rounded-md px-3 py-1.5 text-xs font-mono"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={
                      Boolean(submitting) ||
                      !commitMsg.trim() ||
                      !activeWorktreePath ||
                      run.status === 'running'
                    }
                    onClick={() => void handleCommitPush(false)}
                    className="btn-secondary h-8 px-3 text-xs"
                  >
                    {submitting === 'commit' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
                    )}
                    <span>{submitting === 'commit' ? '提交中（含钩子）...' : '仅本地 Commit'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={
                      Boolean(submitting) ||
                      !commitMsg.trim() ||
                      !activeWorktreePath ||
                      run.status === 'running'
                    }
                    onClick={() => void handleCommitPush(true)}
                    className="btn-primary h-8 px-3.5 text-xs"
                  >
                    {submitting === 'push' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Upload className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {submitting === 'push'
                        ? '提交并推送中...'
                        : `Commit 并推送 ${activeBranchName}`}
                    </span>
                  </button>
                </div>

                {commitResult && !dismissedBanners.commit && (
                  <div
                    className={`animate-msg-enter rounded-md border px-3 py-2 text-[11px] flex items-start justify-between gap-2 ${
                      commitResult.type === 'ok'
                        ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                        : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
                    }`}
                  >
                    <div className="flex items-start gap-2 min-w-0 flex-1">
                      {commitResult.type === 'ok' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="font-semibold">{commitResult.title}</div>
                        {commitResult.detail && (
                          <div className="whitespace-pre-wrap break-words font-mono text-[10.5px] opacity-90 max-h-36 overflow-y-auto">
                            {commitResult.detail}
                          </div>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (commitResult.type === 'err') {
                          setCommitResult(null);
                        } else {
                          setDismissedBanners((prev) => ({ ...prev, commit: true }));
                        }
                      }}
                      className="p-0.5 rounded hover:bg-black/10 shrink-0 cursor-pointer"
                      aria-label="关闭提示"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                )}

                {activeWorkspaceMode === 'direct' && (
                  <div className="text-[11px] text-[var(--warning)] bg-[var(--warning-soft)] border border-[var(--warning-border)] rounded-md px-3 py-1.5 leading-relaxed">
                    当前为「主目录当前分支」直连模式，Commit / Push 直接作用在{' '}
                    <code className="font-mono font-semibold">{activeBranchName}</code>。
                  </div>
                )}
              </section>

              {/* Card 2: Branch Integration (Local Merge | Codeup MR) */}
              <section
                ref={integrateSectionRef}
                className="rounded-lg border border-[var(--line)] bg-[var(--surface-editor)] p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <h3 className="text-[13px] font-semibold text-[var(--ink-primary)] tracking-[-0.01em] inline-flex items-center gap-1.5">
                      <GitMerge className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
                      <span>分支集成</span>
                    </h3>
                    {activeRepo?.codeup_repo_id && (
                      <div className="inline-flex items-center p-0.5 rounded-md border border-[var(--line)] bg-[var(--surface-subtle)] text-[11px]">
                        <button
                          type="button"
                          onClick={() => setIntegrateMode('merge')}
                          className={`px-2.5 py-0.5 rounded-[4px] font-medium transition cursor-pointer ${
                            integrateMode === 'merge'
                              ? 'bg-[var(--surface-editor)] text-[var(--ink-primary)] font-semibold shadow-xs'
                              : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                          }`}
                        >
                          本地合并
                        </button>
                        <button
                          type="button"
                          onClick={() => setIntegrateMode('mr')}
                          className={`px-2.5 py-0.5 rounded-[4px] font-medium transition cursor-pointer ${
                            integrateMode === 'mr'
                              ? 'bg-[var(--surface-editor)] text-[var(--ink-primary)] font-semibold shadow-xs'
                              : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                          }`}
                        >
                          创建 Codeup MR
                        </button>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={loadingBranches || !activeRepoId}
                    onClick={() => {
                      if (activeRepoId) void loadRepoBranches(activeRepoId, true);
                    }}
                    title="执行 git fetch --prune origin 刷新最新远程分支列表"
                    className="inline-flex items-center gap-1 h-7 px-2 rounded text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 cursor-pointer transition"
                  >
                    <RefreshCw
                      className={`w-3 h-3 ${loadingBranches ? 'animate-spin text-[var(--accent)]' : ''}`}
                    />
                    <span>{loadingBranches ? '同步中...' : '刷新分支'}</span>
                  </button>
                </div>

                {/* Horizontal Source -> Target Picker */}
                <div className="grid grid-cols-1 @[540px]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.25fr)] items-end gap-2">
                  <div className="min-w-0">
                    <label className="block text-[10.5px] font-medium text-[var(--ink-secondary)] mb-1">
                      源分支
                    </label>
                    <select
                      value={effectiveSourceBranch}
                      disabled={submitting === 'merge'}
                      onChange={(e) => {
                        const nextSrc = e.target.value;
                        setMergeSourceBranch(nextSrc);
                        setMergeResult(null);
                        if (nextSrc === mergeTargetBranch) {
                          const alt = recentMergeTargets.find(
                            (b) =>
                              b !== nextSrc &&
                              !isHardProtectedBranchName(b, activeRepo?.protected_branches)
                          );
                          setMergeTargetBranch(alt || '');
                        }
                      }}
                      className="wb-input w-full rounded-md px-2.5 py-1.5 text-xs font-mono cursor-pointer"
                    >
                      {activeBranchName && (
                        <option value={activeBranchName}>
                          {activeBranchName}
                          {activeWorkspaceMode === 'direct' ? '（当前分支）' : '（本次运行）'}
                        </option>
                      )}
                      {activeBaseBranch && activeBaseBranch !== activeBranchName && (
                        <option value={activeBaseBranch}>{activeBaseBranch}（基准分支）</option>
                      )}
                      {otherLocalSourceBranches.length > 0 && (
                        <optgroup label="其他本地分支">
                          {otherLocalSourceBranches.map((b) => (
                            <option key={b.name} value={b.name}>
                              {b.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                  </div>

                  <div className="hidden @[540px]:flex items-center justify-center pb-2 text-[var(--ink-muted)]">
                    <ArrowRight className="w-3.5 h-3.5" />
                  </div>

                  <div className="min-w-0" ref={targetPickerRef}>
                    <label className="block text-[10.5px] font-medium text-[var(--ink-secondary)] mb-1">
                      目标分支（支持搜索或手动输入）
                    </label>
                    <div className="relative">
                      <input
                        type="text"
                        disabled={submitting === 'merge'}
                        value={targetDropdownOpen ? targetQuery : mergeTargetBranch}
                        placeholder="选择或输入，如 develop / uat / release/..."
                        onFocus={(e) => {
                          setTargetQuery(mergeTargetBranch);
                          setTargetSearching(false);
                          setTargetDropdownOpen(true);
                          e.currentTarget.select();
                        }}
                        onChange={(e) => {
                          setTargetQuery(e.target.value);
                          setMergeTargetBranch(e.target.value);
                          setTargetSearching(true);
                          setMergeResult(null);
                          if (!targetDropdownOpen) setTargetDropdownOpen(true);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            setTargetDropdownOpen(false);
                            setTargetSearching(false);
                          } else if (
                            e.key === 'Enter' &&
                            targetDropdownOpen &&
                            targetQuery.trim() &&
                            filteredTargetBranches.length > 0
                          ) {
                            e.preventDefault();
                            const typedLower = targetQuery.trim().toLowerCase();
                            const exact = filteredTargetBranches.find(
                              (b) => b.name.toLowerCase() === typedLower
                            );
                            const chosen = (exact || filteredTargetBranches[0]).name;
                            setMergeTargetBranch(chosen);
                            setTargetQuery(chosen);
                            setTargetSearching(false);
                            setTargetDropdownOpen(false);
                          }
                        }}
                        className="wb-input w-full rounded-md pl-2.5 pr-7 py-1.5 text-xs font-mono"
                      />
                      <button
                        type="button"
                        tabIndex={-1}
                        disabled={submitting === 'merge'}
                        onClick={() => {
                          setTargetDropdownOpen((open) => {
                            if (!open) {
                              setTargetQuery(mergeTargetBranch);
                              setTargetSearching(false);
                            }
                            return !open;
                          });
                        }}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                        title="展开目标分支列表"
                      >
                        <ChevronDown
                          className={`w-3.5 h-3.5 transition-transform ${
                            targetDropdownOpen ? 'rotate-180' : ''
                          }`}
                        />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Inline Expandable Target Branch Picker (Zero Clipping) */}
                {targetDropdownOpen && (
                  <div
                    ref={targetDropdownRef}
                    className="rounded-lg border border-[var(--line)] bg-[var(--surface-raised)] shadow-sm overflow-hidden"
                  >
                    <div className="px-3 py-1.5 border-b border-[var(--line-subtle)] bg-[var(--surface-nav)] flex items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
                      <span className="inline-flex items-center gap-1.5">
                        <Search className="w-3 h-3 shrink-0" />
                        <span>
                          {filteredTargetBranches.length > 0
                            ? `按最近提交排序，匹配 ${filteredTargetBranches.length} 个分支`
                            : '未匹配到已有分支（可点击「刷新分支」同步远程）'}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setTargetDropdownOpen(false)}
                        className="p-0.5 rounded hover:bg-[var(--surface-hover)] cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                    <div className="max-h-52 overflow-y-auto py-1">
                      {filteredTargetBranches.map((b) => {
                        const isSelected = b.name === mergeTargetBranch;
                        const isRecent = recentMergeTargets.includes(b.name);
                        return (
                          <button
                            key={b.name}
                            type="button"
                            disabled={submitting === 'merge'}
                            onClick={() => {
                              setMergeTargetBranch(b.name);
                              setTargetQuery(b.name);
                              setTargetSearching(false);
                              setTargetDropdownOpen(false);
                              setMergeResult(null);
                            }}
                            className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 text-xs hover:bg-[var(--surface-hover)] cursor-pointer transition ${
                              isSelected
                                ? 'bg-[var(--surface-hover)] text-[var(--ink-primary)] font-medium'
                                : 'text-[var(--ink-body)]'
                            }`}
                          >
                            <span className="font-mono truncate flex items-center gap-1.5">
                              {isSelected ? (
                                <Check className="w-3 h-3 text-[var(--accent)] shrink-0" />
                              ) : (
                                <GitBranch className="w-3 h-3 text-[var(--ink-muted)] shrink-0" />
                              )}
                              <span className="truncate">{b.name}</span>
                            </span>
                            <span className="flex items-center gap-1 shrink-0">
                              {b.isBase && (
                                <span className="px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent)] text-[10px]">
                                  基准
                                </span>
                              )}
                              {isRecent && !b.isBase && (
                                <span className="px-1.5 py-0.5 rounded bg-[var(--success-soft)] text-[var(--success)] text-[10px]">
                                  常用
                                </span>
                              )}
                              {isReleaseBranchName(b.name, activeRepo?.release_branches) && (
                                <span className="px-1.5 py-0.5 rounded bg-[var(--warning-soft)] text-[var(--warning)] text-[10px]">
                                  发布
                                </span>
                              )}
                              {!b.hasLocal && b.hasRemote && (
                                <span className="px-1.5 py-0.5 rounded bg-[var(--surface-subtle)] text-[var(--ink-muted)] text-[10px]">
                                  远程
                                </span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="px-3 py-1.5 border-t border-[var(--line-subtle)] bg-[var(--surface-nav)] text-[10.5px] text-[var(--ink-muted)]">
                      受保护分支规则：{activeRepo?.protected_branches?.trim() || DEFAULT_PROTECTED_BRANCH_SPEC}
                    </div>
                  </div>
                )}

                {/* Quick Target Branch Chips */}
                {quickTargetBranches.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10.5px] text-[var(--ink-muted)]">快捷目标:</span>
                    {quickTargetBranches.map((branchName) => {
                      const active = effectiveTargetBranch === branchName;
                      const isRel = isReleaseBranchName(branchName, activeRepo?.release_branches);
                      return (
                        <button
                          key={branchName}
                          type="button"
                          disabled={submitting === 'merge'}
                          onClick={() => {
                            setMergeTargetBranch(branchName);
                            setTargetQuery(branchName);
                            setTargetDropdownOpen(false);
                            setMergeResult(null);
                          }}
                          className={`px-2 py-0.5 rounded text-[11px] font-mono border cursor-pointer transition ${
                            active
                              ? isRel
                                ? 'bg-[var(--warning-soft)] border-[var(--warning-border)] text-[var(--warning)] font-semibold'
                                : 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)] font-semibold'
                              : 'bg-[var(--surface-nav)] border-[var(--line)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                          }`}
                        >
                          {branchName}
                        </button>
                      );
                    })}
                  </div>
                )}

                {branchRefreshNote && (
                  <div className="text-[11px] text-[var(--ink-muted)]">{branchRefreshNote}</div>
                )}

                {/* Local Merge Controls */}
                {(!activeRepo?.codeup_repo_id || integrateMode === 'merge') && (
                  <div className="space-y-2.5 pt-0.5">
                    {selectedTargetIsHardProtected && (
                      <div className="text-[11px] text-[var(--danger)] bg-[var(--danger-soft)] border border-[var(--danger-border)] rounded-md px-3 py-2 flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>
                          硬护栏拦截：禁止一键本地合并到受保护分支{' '}
                          <code className="font-mono font-semibold">{effectiveTargetBranch}</code>。
                        </span>
                      </div>
                    )}

                    {selectedTargetIsRelease && !selectedTargetIsHardProtected && (
                      <div className="text-[11px] text-[var(--warning)] bg-[var(--warning-soft)] border border-[var(--warning-border)] rounded-md px-3 py-2 flex items-start gap-1.5 leading-relaxed">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>
                          <code className="font-mono font-semibold">{effectiveTargetBranch}</code>{' '}
                          属于发布分支，合并并推送后可能触发流水线（需二次确认，工作台不会切换主仓库当前分支）。
                        </span>
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)] cursor-pointer select-none">
                        <input
                          type="checkbox"
                          disabled={submitting === 'merge'}
                          checked={pushBaseOnMerge}
                          onChange={(e) => setPushBaseOnMerge(e.target.checked)}
                          className="rounded border-[var(--line-control)] accent-[var(--accent)]"
                        />
                        <span>合并后同步 push origin/{effectiveTargetBranch || '目标分支'}</span>
                      </label>

                      <button
                        type="button"
                        disabled={
                          Boolean(submitting) ||
                          run.status === 'running' ||
                          run.status === 'queued' ||
                          !effectiveSourceBranch ||
                          !effectiveTargetBranch ||
                          effectiveSourceBranch === effectiveTargetBranch ||
                          selectedTargetIsHardProtected
                        }
                        onClick={() => void handleMergeLocal()}
                        className={`inline-flex items-center gap-1.5 h-8 px-3.5 rounded-md border disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium cursor-pointer transition ${
                          selectedTargetIsRelease && !selectedTargetIsHardProtected
                            ? 'bg-[var(--warning-soft)] hover:brightness-95 border-[var(--warning-border)] text-[var(--warning)]'
                            : 'bg-[var(--success-soft)] hover:brightness-95 border-[var(--success-border)] text-[var(--success)]'
                        }`}
                      >
                        {submitting === 'merge' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <GitMerge className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {submitting === 'merge'
                            ? '合并中...'
                            : effectiveTargetBranch
                              ? pushBaseOnMerge
                                ? `合并并推送 ${effectiveTargetBranch}`
                                : `本地合并到 ${effectiveTargetBranch}`
                              : '请先选择目标分支'}
                        </span>
                      </button>
                    </div>

                    {mergeResult && !dismissedBanners.merge && (
                      <div
                        className={`animate-msg-enter rounded-md border px-3 py-2 text-[11px] flex items-start justify-between gap-2 flex-wrap ${
                          mergeResult.type === 'ok'
                            ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                            : mergeResult.type === 'warn'
                              ? 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
                              : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
                        }`}
                      >
                        <span className="inline-flex items-start gap-1.5 min-w-0 flex-1">
                          {mergeResult.type === 'ok' ? (
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          )}
                          <span className="break-words [overflow-wrap:anywhere] whitespace-pre-wrap leading-relaxed min-w-0">
                            {mergeResult.text}
                          </span>
                        </span>
                        <div className="flex items-center flex-wrap gap-1.5">
                          {(mergeResult.type === 'ok' || mergeResult.type === 'warn') &&
                            mergeResult.canPromoteFromBase &&
                            (!mergeResult.sourceBranch || mergeResult.sourceBranch === effectiveSourceBranch) &&
                            (!mergeResult.targetBranch || mergeResult.targetBranch === effectiveTargetBranch) && (
                              <button
                                type="button"
                                onClick={handlePromoteFromBase}
                                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-[var(--surface-editor)] border border-[var(--success-border)] text-[var(--success)] hover:bg-[var(--surface-hover)] font-medium cursor-pointer transition"
                              >
                                <span>继续从 {activeBaseBranch} 合并到发版分支</span>
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            )}
                          <button
                            type="button"
                            onClick={() => {
                              if (mergeResult.type === 'err') {
                                setMergeResult(null);
                              } else {
                                setDismissedBanners((prev) => ({ ...prev, merge: true }));
                              }
                            }}
                            className="p-0.5 rounded hover:bg-black/10 cursor-pointer"
                            aria-label="关闭提示"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Codeup MR Controls */}
                {activeRepo?.codeup_repo_id && integrateMode === 'mr' && (
                  <div className="space-y-2.5 pt-0.5">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
                      <span className="font-mono truncate">
                        MR 方向：{effectiveSourceBranch || activeBranchName} →{' '}
                        {effectiveTargetBranch && effectiveTargetBranch !== effectiveSourceBranch
                          ? effectiveTargetBranch
                          : activeBaseBranch}
                      </span>
                      {activeMrUrl && (
                        <a
                          href={activeMrUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline shrink-0 font-medium"
                        >
                          打开已有 MR <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>

                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={mrTitle}
                        onChange={(e) => {
                          bumpMrTitleEditSeq(deliveryKey);
                          setMrTitle(e.target.value);
                        }}
                        placeholder="MR 标题"
                        className="wb-input flex-1 rounded-md px-3 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={Boolean(submitting) || run.status === 'running' || !mrTitle.trim()}
                        onClick={() => void handleCreateMr()}
                        className="btn-primary h-8 px-3.5 text-xs shrink-0"
                      >
                        {submitting === 'mr' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <ExternalLink className="w-3.5 h-3.5" />
                        )}
                        <span>{submitting === 'mr' ? '创建中...' : '创建 MR'}</span>
                      </button>
                    </div>

                    <div>
                      <label className="block text-[10.5px] font-medium text-[var(--ink-secondary)] mb-1">
                        {showYunxiaoCard ? 'MR 描述（与云效评论草稿同步）' : 'MR 描述'}
                      </label>
                      <textarea
                        value={commentBody}
                        onChange={(e) => {
                          commentBodyEditSeqRef.current += 1;
                          const nextVal = e.target.value;
                          setCommentBody(nextVal);
                          syncRunCommentCache(run.id, nextVal, draftHint.comment);
                          setCommentSynced(
                            Boolean(lastPostedComment) && nextVal.trim() === lastPostedComment
                          );
                        }}
                        rows={3}
                        placeholder="留空将由服务端附带本次运行摘要..."
                        className="wb-input w-full rounded-md px-3 py-1.5 text-xs resize-y"
                      />
                    </div>

                    {mrResult && !dismissedBanners.mr && (
                      <div
                        className={`animate-msg-enter rounded-md border px-3 py-2 text-[11px] flex items-center justify-between gap-2 flex-wrap ${
                          mrResult.type === 'ok'
                            ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                            : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
                        }`}
                      >
                        <span className="inline-flex items-center gap-1.5 min-w-0 flex-wrap">
                          {mrResult.type === 'ok' ? (
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>{mrResult.text}</span>
                          {mrResult.webUrl && (
                            <a
                              href={mrResult.webUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline font-semibold"
                            >
                              打开 MR <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            if (mrResult.type === 'err') {
                              setMrResult(null);
                            } else {
                              setDismissedBanners((prev) => ({ ...prev, mr: true }));
                            }
                          }}
                          className="p-0.5 rounded hover:bg-black/10 shrink-0 cursor-pointer"
                          aria-label="关闭提示"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Card 3: Yunxiao Comment & Status Writeback (Hidden for local/testcase) */}
              {showYunxiaoCard && (
                <section className="rounded-lg border border-[var(--line)] bg-[var(--surface-editor)] overflow-hidden">
                  <div
                    onClick={() => setYunxiaoOpen((v) => !v)}
                    className="px-4 py-3 flex items-center justify-between gap-2 cursor-pointer hover:bg-[var(--surface-nav)]/60 transition select-none"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {yunxiaoOpen ? (
                        <ChevronDown className="w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0" />
                      )}
                      <h3 className="text-[13px] font-semibold text-[var(--ink-primary)] tracking-[-0.01em] truncate">
                        云效工作项回写（评论 + 状态流转）
                      </h3>
                      {commentSynced && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[var(--success-soft)] border border-[var(--success-border)] text-[var(--success)] text-[10px] font-medium shrink-0">
                          <Check className="w-2.5 h-2.5" />
                          <span>已发表</span>
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={isDraftingComment}
                      onClick={(e) => {
                        e.stopPropagation();
                        setYunxiaoOpen(true);
                        void handleGenerateDraft('comment');
                      }}
                      className="btn-secondary h-7 px-2.5 text-[11px] shrink-0"
                    >
                      {isDraftingComment ? (
                        <Loader2 className="w-3 h-3 text-[var(--accent)] animate-spin" />
                      ) : (
                        <Sparkles className="w-3 h-3 text-[var(--accent)]" />
                      )}
                      <span>{isDraftingComment ? '生成中...' : 'AI 生成评论'}</span>
                    </button>
                  </div>

                  {yunxiaoOpen && (
                    <div className="px-4 pb-4 pt-1 border-t border-[var(--line-subtle)] space-y-3">
                      <div className="flex items-center justify-between gap-2 flex-wrap pt-1.5">
                        <div className="flex items-center gap-2">
                          <label className="text-[11px] font-medium text-[var(--ink-secondary)]">
                            评论内容（Markdown）
                          </label>
                          {activeMrUrl && !commentBody.includes(activeMrUrl) && (
                            <button
                              type="button"
                              onClick={() => {
                                commentBodyEditSeqRef.current += 1;
                                const nextVal = commentBody.trim()
                                  ? `${commentBody.trim()}\n\nMR 链接：${activeMrUrl}`
                                  : `MR 链接：${activeMrUrl}`;
                                setCommentBody(nextVal);
                                syncRunCommentCache(run.id, nextVal, draftHint.comment);
                                setCommentSynced(false);
                              }}
                              className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                            >
                              + 附带 MR 链接
                            </button>
                          )}
                        </div>
                        {draftHint.comment && (
                          <span
                            className={`text-[10.5px] px-1.5 py-0.5 rounded border ${
                              draftHint.comment.isAi
                                ? 'text-[var(--success)] bg-[var(--success-soft)] border-[var(--success-border)]'
                                : 'text-[var(--warning)] bg-[var(--warning-soft)] border-[var(--warning-border)]'
                            }`}
                          >
                            {draftHint.comment.text}
                          </span>
                        )}
                      </div>

                      <textarea
                        value={commentBody}
                        onChange={(e) => {
                          commentBodyEditSeqRef.current += 1;
                          const nextVal = e.target.value;
                          setCommentBody(nextVal);
                          syncRunCommentCache(run.id, nextVal, draftHint.comment);
                          setCommentSynced(
                            Boolean(lastPostedComment) && nextVal.trim() === lastPostedComment
                          );
                        }}
                        rows={3}
                        className="wb-input w-full rounded-md px-3 py-2 text-xs resize-y"
                      />

                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-[var(--ink-secondary)]">同步修改状态：</span>
                          <select
                            value={nextStatusId}
                            onChange={(e) => setNextStatusId(e.target.value)}
                            disabled={workitem.workflowStatuses.length === 0}
                            className="wb-input rounded-md px-2.5 py-1.5 text-xs cursor-pointer"
                          >
                            <option value="">（不修改状态）</option>
                            {workitem.workflowStatuses.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.displayName}
                              </option>
                            ))}
                          </select>
                        </div>

                        <button
                          type="button"
                          disabled={Boolean(submitting)}
                          onClick={() => void handleSyncYunxiao()}
                          className="btn-primary h-8 px-3.5 text-xs"
                        >
                          {submitting === 'yunxiao' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <MessageSquarePlus className="w-3.5 h-3.5" />
                          )}
                          <span>{submitting === 'yunxiao' ? '同步中...' : '回写到云效'}</span>
                        </button>
                      </div>

                      {yunxiaoResult && (
                        <div
                          className={`animate-msg-enter rounded-md border px-3 py-2 text-[11px] flex items-center justify-between gap-2 ${
                            yunxiaoResult.type === 'ok'
                              ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                              : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
                          }`}
                        >
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            {yunxiaoResult.type === 'ok' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span className="break-words">{yunxiaoResult.text}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => setYunxiaoResult(null)}
                            className="p-0.5 rounded hover:bg-black/10 shrink-0 cursor-pointer"
                            aria-label="关闭提示"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}
            </div>

            {/* ==================== RIGHT 5 COLS: CROSS-REVIEW & CHECK ==================== */}
            <div className="@[920px]:col-span-5 space-y-3.5">
              {/* Card 4: Dual-AI Cross-Review */}
              <section
                ref={reviewSectionRef}
                className="rounded-lg border border-[var(--line)] bg-[var(--surface-editor)] p-4 space-y-3"
              >
                <div>
                  <h3 className="text-[13px] font-semibold text-[var(--ink-primary)] tracking-[-0.01em]">
                    双 AI 实时交叉验证
                  </h3>
                  <p className="text-[11px] text-[var(--ink-muted)] mt-0.5 leading-relaxed">
                    Reviewer ({reviewRunner.toUpperCase()}) ⇄ Coder ({run.runner.toUpperCase()}
                    )，启动后自动跳转「执行会话」实时观看。
                    {isMultiGit && (
                      <span className="text-[var(--accent)] font-medium">
                        {' '}
                        本次将聚合审查全部 {writableGitWorkspaces.length} 个可写 Git 仓库的改动。
                      </span>
                    )}
                  </p>
                </div>

                {/* Compact 2-Column Config Form */}
                <div className="space-y-2 text-[11.5px]">
                  <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
                    <span className="text-[var(--ink-secondary)]">审查引擎</span>
                    <select
                      value={reviewRunner}
                      onChange={(e) => {
                        const nextR = e.target.value as RunnerType;
                        setReviewRunner(nextR);
                        setReviewModel('');
                        setReviewEffort('');
                        onSaveReviewPrefs(workitem.id, {
                          review_runner: nextR,
                          review_model: '',
                          review_effort: '',
                        });
                      }}
                      disabled={startingReview || run.status === 'running'}
                      className="wb-input h-7 rounded-md px-2 text-xs font-medium cursor-pointer"
                    >
                      {clis.map((c) => (
                        <option key={c.id} value={c.id} disabled={!c.available}>
                          {c.id.toUpperCase()}
                          {c.id === run.runner ? ' (同引擎)' : ''}
                          {c.available ? '' : ' (未装)'}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
                    <span className="text-[var(--ink-secondary)]">审查模型</span>
                    <select
                      value={reviewModel}
                      onChange={(e) => {
                        const nextM = e.target.value;
                        setReviewModel(nextM);
                        setReviewEffort('');
                        onSaveReviewPrefs(workitem.id, {
                          review_runner: reviewRunner,
                          review_model: nextM,
                          review_effort: '',
                        });
                      }}
                      disabled={startingReview || run.status === 'running'}
                      className="wb-input h-7 rounded-md px-2 text-[11.5px] font-mono truncate cursor-pointer"
                    >
                      <option value="">
                        默认{reviewRunnerDefault ? ` (${reviewRunnerDefault})` : ''}
                      </option>
                      {reviewRunnerModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                      {reviewModel && !reviewRunnerModels.some((m) => m.id === reviewModel) && (
                        <option value={reviewModel}>{reviewModel} (自定义)</option>
                      )}
                    </select>
                  </div>

                  {reviewRunnerEfforts.length > 0 && (
                    <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
                      <span className="text-[var(--ink-secondary)]">思考强度</span>
                      <select
                        value={reviewEffort}
                        onChange={(e) => {
                          const nextEf = e.target.value;
                          setReviewEffort(nextEf);
                          onSaveReviewPrefs(workitem.id, {
                            review_runner: reviewRunner,
                            review_model: reviewModel,
                            review_effort: nextEf,
                          });
                        }}
                        disabled={startingReview || run.status === 'running'}
                        className="wb-input h-7 rounded-md px-2 text-xs cursor-pointer"
                      >
                        <option value="">
                          最高{effectiveReviewDefaultEffort ? ` (${effectiveReviewDefaultEffort})` : ''}
                        </option>
                        {reviewRunnerEfforts.map((ef) => (
                          <option key={ef} value={ef}>
                            {ef}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
                    <span className="text-[var(--ink-secondary)]">审查范围</span>
                    <select
                      value={reviewScope}
                      onChange={(e) => setReviewScope(e.target.value as CrossReviewScope)}
                      disabled={startingReview || run.status === 'running'}
                      className="wb-input h-7 rounded-md px-2 text-xs cursor-pointer"
                    >
                      <option value="full">
                        全量需求{diff || workspaceDiffSummaries.length > 0 ? ` (${aggregatedFullFileCount} 文件)` : ''}
                      </option>
                      <option value="uncommitted">
                        仅未提交改动{diff || workspaceDiffSummaries.length > 0 ? ` (${effectiveUncommittedCount} 文件)` : ''}
                      </option>
                    </select>
                  </div>

                  <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
                    <span className="text-[var(--ink-secondary)]">审查方式</span>
                    <div className="grid grid-cols-2 rounded-md border border-[var(--line)] bg-[var(--surface-nav)] p-0.5 gap-0.5">
                      {(
                        [
                          { id: 'verify' as const, label: '实测验证' },
                          { id: 'static' as const, label: '纯静态' },
                        ] as const
                      ).map((opt) => {
                        const active = reviewExecutionMode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={startingReview || run.status === 'running'}
                            onClick={() => {
                              setReviewExecOverride({ scopeKey: reviewExecScopeKey, mode: opt.id });
                              onSaveReviewPrefs(workitem.id, { review_execution_mode: opt.id });
                            }}
                            className={`h-6 rounded text-[11px] font-medium transition cursor-pointer disabled:opacity-45 ${
                              active
                                ? 'bg-[var(--surface-panel)] text-[var(--ink-primary)] shadow-sm border border-[var(--line)]'
                                : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
                    <span className="text-[var(--ink-secondary)]">协作模式</span>
                    <select
                      value={dialogueMode}
                      onChange={(e) => {
                        const nextDm = e.target.value as 'single' | 'loop-2' | 'until-pass';
                        setDialogueMode(nextDm);
                        onSaveReviewPrefs(workitem.id, { review_dialogue_mode: nextDm });
                      }}
                      disabled={startingReview || run.status === 'running'}
                      className="wb-input h-7 rounded-md px-2 text-xs cursor-pointer"
                    >
                      <option value="until-pass">直至 PASS（上限 8 轮）</option>
                      <option value="loop-2">互审修复（最多 2 轮）</option>
                      <option value="single">
                        {reviewExecutionMode === 'verify' ? '仅单轮 Review（实测）' : '仅单轮只读 Review'}
                      </option>
                    </select>
                  </div>
                </div>

                {reviewExecutionMode === 'verify' && (
                  <div className="rounded-md border border-[var(--line)] bg-[var(--surface-nav)] px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
                    实测验证：允许 Reviewer 按需使用浏览器、MCP 和测试命令；禁止修改源码，轮后自动核验工作区，异常时中止互审并保留现场。
                    {(activeWorkspaceMode === 'direct' || readonlyWorkspaces.length > 0) &&
                      '（直连与只读参考目录同步受快照护栏保护）'}
                  </div>
                )}

                {reviewScope === 'uncommitted' && diff && (
                  <div
                    className={`rounded-md border px-2.5 py-1.5 text-[11px] leading-relaxed ${
                      effectiveUncommittedCount === 0
                        ? 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
                        : 'border-[var(--line)] bg-[var(--surface-nav)] text-[var(--ink-secondary)]'
                    }`}
                  >
                    {effectiveUncommittedCount === 0
                      ? '当前工作区无未提交净改动，请切回「全量需求」审查已提交改动。'
                      : `增量模式：仅聚焦当前未提交改动（${effectiveUncommittedCount} 个文件）并锁定基线。`}
                  </div>
                )}

                {/* Custom Prompt & Presets */}
                <div className="space-y-2 pt-2 border-t border-[var(--line-subtle)]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ink-secondary)]">
                      <Sparkles className="w-3 h-3 text-[var(--reviewer)]" />
                      <span>互审补充 Prompt（最高优先级）</span>
                    </span>
                    <div className="flex items-center gap-2">
                      {onManageReviewPrompts && (
                        <button
                          type="button"
                          onClick={onManageReviewPrompts}
                          className="inline-flex items-center gap-0.5 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                          title="自定义、编辑或排序互审快捷指令"
                        >
                          <SlidersHorizontal className="w-2.5 h-2.5" />
                          <span>管理</span>
                        </button>
                      )}
                      {reviewCustomPrompt.trim() && (
                        <button
                          type="button"
                          disabled={startingReview || run.status === 'running'}
                          onClick={() => {
                            setReviewCustomPrompt('');
                            persistReviewPrompt('', true);
                          }}
                          className="inline-flex items-center gap-0.5 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer disabled:opacity-40"
                        >
                          <Eraser className="w-2.5 h-2.5" />
                          <span>清空</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {(reviewPromptPresets ?? REVIEW_PROMPT_PRESETS).map((preset, idx) => {
                      const added = hasPresetInText(reviewCustomPrompt, preset.text);
                      return (
                        <button
                          key={`${preset.label}-${idx}`}
                          type="button"
                          disabled={startingReview || run.status === 'running'}
                          onClick={() => {
                            const { next } = togglePresetInText(reviewCustomPrompt, preset.text);
                            setReviewCustomPrompt(next);
                            persistReviewPrompt(next, true);
                          }}
                          className={`px-2 py-0.5 rounded border text-[10.5px] transition cursor-pointer disabled:opacity-40 ${
                            added
                              ? 'animate-pop-spring bg-[var(--reviewer-soft)] border-[var(--reviewer-border)] text-[var(--reviewer)] font-medium'
                              : 'bg-[var(--surface-nav)] hover:bg-[var(--surface-hover)] border-[var(--line)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                          }`}
                          title={added ? `再次点击移除：${preset.text}` : preset.text}
                        >
                          {added ? `✓ ${preset.label}` : `+ ${preset.label}`}
                        </button>
                      );
                    })}
                  </div>

                  <textarea
                    value={reviewCustomPrompt}
                    disabled={startingReview || run.status === 'running'}
                    onChange={(e) => {
                      const val = e.target.value;
                      setReviewCustomPrompt(val);
                      persistReviewPrompt(val, false);
                    }}
                    onBlur={() => persistReviewPrompt(reviewCustomPrompt, true)}
                    rows={2}
                    placeholder="可选：输入审查重点或需要豁免的项..."
                    className="wb-input w-full rounded-md px-3 py-1.5 text-xs resize-y disabled:opacity-50"
                  />
                </div>

                {/* Primary Launch / Abort CTA */}
                {isCrossRunning ? (
                  <button
                    type="button"
                    onClick={() => void onAbort()}
                    className="w-full inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-md bg-[var(--danger-soft)] hover:brightness-95 border border-[var(--danger-border)] text-xs font-medium text-[var(--danger)] transition cursor-pointer"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    <span>中止双 AI 互审</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      startingReview ||
                      !(isMultiGit
                        ? aggregatedFpStatus !== 'checking' &&
                          aggregatedFpStatus !== 'error' &&
                          workspaceDiffSummaries.length > 0 &&
                          writableGitWorkspaces.every((w) => {
                            if (missingWorkspaceIds.includes(w.id)) return false;
                            const s = workspaceDiffSummaries.find((x) => x.workspaceId === w.id);
                            return Boolean(s && s.exists);
                          })
                        : Boolean(activeWorktreePath || run.worktree_path) &&
                          diff?.exists === true &&
                          (!effectiveWorkspaceId ||
                            !missingWorkspaceIds.includes(effectiveWorkspaceId))) ||
                      (!diff && workspaceDiffSummaries.length === 0) ||
                      reviewScopeFileCount === 0 ||
                      run.status === 'running'
                    }
                    title={
                      reviewScope === 'uncommitted' && diff && effectiveUncommittedCount === 0
                        ? '当前工作区没有未提交改动，可切换到「全量需求」模式审查已提交改动'
                        : undefined
                    }
                    onClick={() => void handleCrossReview()}
                    className="btn-primary w-full h-8 text-xs"
                  >
                    {startingReview ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ScanSearch className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {startingReview
                        ? '启动中...'
                        : dialogueMode === 'single'
                          ? reviewExecutionMode === 'verify'
                            ? '开始实测 Review'
                            : '开始只读 Review'
                          : '启动双 AI 实时互审'}
                    </span>
                  </button>
                )}

                {/* Latest Cross-Review Status & Actions */}
                {(crossSummary.sessionCount > 0 || isCrossRunning || Boolean(crossCheckpoint)) && (
                  <div className="rounded-md border border-[var(--line)] bg-[var(--surface-nav)] overflow-hidden">
                    {isCrossRunning && <div className="h-[2px] w-full jdix-live-filament" />}
                    <div className="p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
                        {isCrossRunning ? (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--running-soft)] border border-[var(--running-border)] text-[var(--running)] text-[11px] font-medium">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            <span className="truncate">
                              {crossStreamingLabel || '双 AI 实时对话进行中...'}
                            </span>
                          </span>
                        ) : crossCheckpoint?.integrityViolation ? (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--danger-soft)] border border-[var(--danger-border)] text-[var(--danger)] text-[11px] font-medium">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            <span>
                              第 {crossCheckpoint.pass} 轮 · 只读护栏拦截（禁止自动续跑）
                            </span>
                          </span>
                        ) : crossCheckpoint ? (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--warning-soft)] border border-[var(--warning-border)] text-[var(--warning)] text-[11px] font-medium">
                            <RotateCcw className="w-3 h-3 shrink-0" />
                            <span>
                              第 {crossCheckpoint.pass} 轮 ·{' '}
                              {crossCheckpoint.stage === 'brief'
                                ? '交底'
                                : crossCheckpoint.stage === 'coder'
                                  ? '修复'
                                  : crossCheckpoint.reviewExecutionMode === 'verify'
                                    ? '实测审查'
                                    : '审查'}
                              中断（可续跑）
                            </span>
                          </span>
                        ) : (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <ArrowLeftRight className="w-3.5 h-3.5 text-[var(--reviewer)]" />
                            <span className="font-medium text-[var(--ink-primary)]">
                              已完成 {crossSummary.sessionCount} 次互审
                            </span>
                            {crossSummary.latestRound > 0 && (
                              <span className="text-[10.5px] font-mono text-[var(--ink-muted)]">
                                (R{crossSummary.latestRound})
                              </span>
                            )}
                            {crossSummary.latestVerdict === 'PASS' && isPassVerifying && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--surface-subtle)] border border-[var(--line)] text-[var(--ink-secondary)] text-[10px] font-medium">
                                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                                核验中...
                              </span>
                            )}
                            {crossSummary.latestVerdict === 'PASS' &&
                              !isPassVerifying &&
                              !isPassVerdictStale && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--success-soft)] border border-[var(--success-border)] text-[var(--success)] text-[10px] font-semibold">
                                  <CheckCircle2 className="w-2.5 h-2.5" />
                                  PASS
                                </span>
                              )}
                            {isPassVerdictStale && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--warning-soft)] border border-[var(--warning-border)] text-[var(--warning)] text-[10px] font-semibold">
                                <AlertTriangle className="w-2.5 h-2.5" />
                                结论已过期
                              </span>
                            )}
                            {crossSummary.latestVerdict === 'NEEDS_FIX' &&
                              !isPassVerdictStale && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--warning-soft)] border border-[var(--warning-border)] text-[var(--warning)] text-[10px] font-semibold">
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  {crossSummary.latestStagnated ? '分歧熔断' : 'NEEDS_FIX'}
                                </span>
                              )}
                            {crossSummary.latestStoppedWithoutVerdict &&
                              !crossSummary.latestVerdict && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--warning-soft)] border border-[var(--warning-border)] text-[var(--warning)] text-[10px] font-semibold">
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  已停止 · 无有效结论
                                </span>
                              )}
                          </div>
                        )}
                      </div>

                      {!isCrossRunning && crossCheckpoint?.integrityViolation && (
                        <div className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-2 text-[11px] text-[var(--danger)] space-y-1.5">
                          <div className="font-medium">
                            {crossCheckpoint.integrityStatus === 'pending'
                              ? 'Reviewer 实测核验未完成（进程异常中断/重启），无法确认工作区与参考目录是否发生变更。已保留现场并暂停续跑，请先人工核查后再解除拦截：'
                              : '检测到受保护目录在互审期间发生变更，已保留工作区现场（未执行 reset/clean）并暂停续跑。请先人工核查改动后再解除拦截：'}
                          </div>
                          <div className="whitespace-pre-wrap break-all font-mono text-[10.5px] opacity-90 max-h-24 overflow-y-auto">
                            {crossCheckpoint.integrityViolation}
                          </div>
                          {onAcknowledgeIntegrity && (
                            <div className="pt-0.5">
                              <button
                                type="button"
                                disabled={startingReview || run.status === 'running'}
                                onClick={async () => {
                                  const ok = await confirmDialog({
                                    title: '确认解除完整性护栏拦截？',
                                    message:
                                      '解除后不会自动还原任何文件，仅清除安全拦截状态，允许继续发送普通追问或重新发起双 AI 互审。请确认已人工核查当前工作区 Diff 与参考目录。',
                                    confirmLabel: '我已核查，解除拦截',
                                    cancelLabel: '再核查一下',
                                    tone: 'warning',
                                  });
                                  if (!ok) return;
                                  const requestRunId = run.id;
                                  setStartingReview(true);
                                  setFeedback(null);
                                  try {
                                    await onAcknowledgeIntegrity();
                                  } catch (e) {
                                    if (activeRunIdRef.current === requestRunId) {
                                      setFeedback({
                                        type: 'err',
                                        text: e instanceof Error ? e.message : String(e),
                                      });
                                    }
                                  } finally {
                                    if (activeRunIdRef.current === requestRunId) {
                                      setStartingReview(false);
                                    }
                                  }
                                }}
                                className="btn-secondary h-7 px-2.5 text-[11px]"
                              >
                                <ShieldCheck className="w-3 h-3" />
                                <span>已核查现场，解除拦截</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {!isCrossRunning &&
                          crossCheckpoint &&
                          !crossCheckpoint.integrityViolation &&
                          onResumeCrossReview && (() => {
                            const canResumeAllWritableGit = isMultiGit
                              ? aggregatedFpStatus !== 'checking' &&
                                aggregatedFpStatus !== 'error' &&
                                workspaceDiffSummaries.length > 0 &&
                                writableGitWorkspaces.every((w) => {
                                  if (missingWorkspaceIds.includes(w.id)) return false;
                                  const s = workspaceDiffSummaries.find(
                                    (x) => x.workspaceId === w.id
                                  );
                                  return Boolean(s && s.exists);
                                })
                              : Boolean(activeWorktreePath || run.worktree_path) &&
                                diff?.exists === true &&
                                (!effectiveWorkspaceId ||
                                  !missingWorkspaceIds.includes(effectiveWorkspaceId));
                            return (
                              <button
                                type="button"
                                disabled={
                                  startingReview ||
                                  run.status === 'running' ||
                                  !canResumeAllWritableGit
                                }
                                title={
                                  !canResumeAllWritableGit
                                    ? '部分可写工作区目录已缺失，请先恢复缺失的 Worktree 后再断点续跑'
                                    : undefined
                                }
                                onClick={async () => {
                                  const requestRunId = run.id;
                                  setStartingReview(true);
                                  setFeedback(null);
                                  try {
                                    await onResumeCrossReview();
                                    if (activeRunIdRef.current !== requestRunId) return;
                                    onGoToStream();
                                  } catch (e) {
                                    if (activeRunIdRef.current === requestRunId) {
                                      setFeedback({
                                        type: 'err',
                                        text: e instanceof Error ? e.message : String(e),
                                      });
                                    }
                                  } finally {
                                    if (activeRunIdRef.current === requestRunId) {
                                      setStartingReview(false);
                                    }
                                  }
                                }}
                                className="btn-primary h-7 px-2.5 text-[11px]"
                              >
                                {startingReview ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Play className="w-3 h-3 fill-current" />
                                )}
                                <span>断点续跑 R{crossCheckpoint.pass}</span>
                              </button>
                            );
                          })()}

                        <button
                          type="button"
                          onClick={onGoToStream}
                          className="btn-secondary h-7 px-2.5 text-[11px]"
                        >
                          <span>看完整对话</span>
                          <ArrowRight className="w-3 h-3 text-[var(--ink-muted)]" />
                        </button>

                        {crossSummary.latestReviewerMarkdown && (
                          <>
                            <button
                              type="button"
                              onClick={() => setShowReviewPreview((v) => !v)}
                              className="btn-secondary h-7 px-2.5 text-[11px]"
                            >
                              <span>{showReviewPreview ? '收起结论' : '预览结论'}</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                const requestRunId = run.id;
                                void copyTextSafe(crossSummary.latestReviewerMarkdown).then((ok) => {
                                  if (activeRunIdRef.current !== requestRunId) return;
                                  if (ok) {
                                    setCopiedReview(true);
                                    setTimeout(() => setCopiedReview(false), 1500);
                                  } else {
                                    setFeedback({
                                      type: 'err',
                                      text: '浏览器剪贴板写入失败，请手动复制',
                                    });
                                  }
                                });
                              }}
                              className="btn-secondary h-7 px-2 text-[11px]"
                              title="复制最新 Review 报告"
                            >
                              {copiedReview ? (
                                <Check className="w-3 h-3 text-[var(--success)]" />
                              ) : (
                                <Copy className="w-3 h-3 text-[var(--ink-muted)]" />
                              )}
                              <span>{copiedReview ? '已复制' : '复制'}</span>
                            </button>

                            {!isCrossRunning && !crossCheckpoint?.integrityViolation && (
                              <button
                                type="button"
                                disabled={sendingFix || run.status === 'running'}
                                onClick={() => void handleSendReviewFix()}
                                className="btn-secondary h-7 px-2.5 text-[11px]"
                              >
                                {sendingFix ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Send className="w-3 h-3" />
                                )}
                                <span>{sendingFix ? '发送中...' : '发回修复'}</span>
                              </button>
                            )}
                          </>
                        )}
                      </div>

                      {showReviewPreview && crossSummary.latestReviewerMarkdown && (
                        <div className="pt-2.5 border-t border-[var(--line)] max-h-72 overflow-y-auto rounded bg-[var(--surface-editor)] p-3 text-xs">
                          <MarkdownView
                            content={crossSummary.latestReviewerMarkdown}
                            runId={run.id}
                            onPreviewImg={setPreviewImg}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </section>
            </div>
          </div>
        </div>
      </div>

      <ImageLightbox
        src={previewImg}
        items={
          previewImg && crossSummary.latestReviewerMarkdown
            ? extractPreviewImagesFromMarkdown(crossSummary.latestReviewerMarkdown, run.id)
            : []
        }
        onClose={() => setPreviewImg(null)}
      />
    </div>
  );
}, samePaneProps<DiffDeliveryPaneProps>);
