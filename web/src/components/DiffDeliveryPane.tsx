import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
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
import { confirmDialog } from './ConfirmDialogHost';
import { ImageLightbox } from './ImageLightbox';
import { MarkdownView } from './MarkdownView';
import {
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
import {
  SCRATCH_REPO_ID,
  type CliInfo,
  type CrossReviewCheckpoint,
  type CrossReviewScope,
  type OpenWorktreeTarget,
  type QuickPromptPreset,
  type RepoBranchItem,
  RepoRecord,
  RunEventRecord,
  RunnerModelsCatalog,
  RunnerType,
  RunRecord,
  WorkitemDetail,
  WorkitemPrefs,
  WorktreeDiffResult,
} from '../types';

export { clearRunDeliveryDraft };

interface DiffDeliveryPaneProps {
  run: RunRecord | null;
  repo: RepoRecord | undefined;
  workitem: WorkitemDetail;
  workitemPrefs: WorkitemPrefs | null;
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
  onResumeCrossReview?: () => Promise<void>;
  onRunUpdated: () => Promise<void>;
  onWorkitemUpdated: () => Promise<void>;
  onAbort: () => Promise<void>;
  onGoToStream: () => void;
  onSendReviewToFix: (reviewMarkdown: string, customPrompt?: string) => Promise<void>;
  onSendCheckErrorToFix?: (command: string, exitCode: number, output: string) => Promise<void>;
}

export const DiffDeliveryPane = memo(function DiffDeliveryPane({
  run,
  repo,
  workitem,
  workitemPrefs,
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
  onResumeCrossReview,
  onRunUpdated,
  onWorkitemUpdated,
  onAbort,
  onGoToStream,
  onSendReviewToFix,
  onSendCheckErrorToFix,
}: DiffDeliveryPaneProps) {
  const [diff, setDiff] = useState<WorktreeDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const [openingTarget, setOpeningTarget] = useState<OpenWorktreeTarget | null>(null);
  const [revertingPath, setRevertingPath] = useState<string | null>(null);

  const [checkCmd, setCheckCmd] = useState(repo?.check_command || '');

  // Cross-engine Live Dual-AI config (hydrated & persisted per workitem)
  const [reviewRunner, setReviewRunner] = useState<RunnerType>('codex');
  const [reviewModel, setReviewModel] = useState('');
  const [reviewEffort, setReviewEffort] = useState('');
  const [dialogueMode, setDialogueMode] = useState<'single' | 'loop-2' | 'until-pass'>('until-pass');
  const [reviewScope, setReviewScope] = useState<CrossReviewScope>('full');
  const [reviewCustomPrompt, setReviewCustomPrompt] = useState('');
  const [startingReview, setStartingReview] = useState(false);
  const [copiedReview, setCopiedReview] = useState(false);
  const [sendingFix, setSendingFix] = useState(false);
  const [showReviewPreview, setShowReviewPreview] = useState(false);
  const [sendingCheckFix, setSendingCheckFix] = useState(false);
  const reviewPromptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingReviewPromptRef = useRef<{ wid: string; val: string } | null>(null);
  const onSaveReviewPrefsRef = useRef(onSaveReviewPrefs);
  onSaveReviewPrefsRef.current = onSaveReviewPrefs;
  const hydratedHistoryRunRef = useRef<string>('');

  // Flush any pending review prompt edit on unmount or workitem switch so rapid navigation never drops text
  useEffect(() => {
    return () => {
      if (reviewPromptTimerRef.current) {
        clearTimeout(reviewPromptTimerRef.current);
        reviewPromptTimerRef.current = null;
      }
      if (pendingReviewPromptRef.current) {
        const { wid, val } = pendingReviewPromptRef.current;
        pendingReviewPromptRef.current = null;
        onSaveReviewPrefsRef.current(wid, { review_custom_prompt: val });
      }
    };
  }, [workitem.id]);

  const [commitMsg, setCommitMsg] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [mrTitle, setMrTitle] = useState('');
  const [draftingTarget, setDraftingTarget] = useState<'commit' | 'comment' | null>(null);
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
  const [nextStatusId, setNextStatusId] = useState('');
  const activeRunIdRef = useRef<string>(run?.id || '');
  activeRunIdRef.current = run?.id || '';
  const [deliveryState, setDeliveryState] = useState<RunDeliveryState>(() =>
    getRunDeliveryState(run?.id || '')
  );
  const {
    submitting,
    checking,
    checkResult,
    commitResult,
    mergeResult,
    mrResult,
    yunxiaoResult,
    feedback,
    commentSynced,
    lastPostedComment,
  } = deliveryState;
  const setCommitResult = useCallback((val: CommitResultState | null) => {
    const id = activeRunIdRef.current;
    if (id) patchRunDeliveryState(id, { commitResult: val });
  }, []);
  const setMergeResult = useCallback((val: MergeResultState | null) => {
    const id = activeRunIdRef.current;
    if (id) patchRunDeliveryState(id, { mergeResult: val });
  }, []);
  const setMrResult = useCallback((val: MrResultState | null) => {
    const id = activeRunIdRef.current;
    if (id) patchRunDeliveryState(id, { mrResult: val });
  }, []);
  const setYunxiaoResult = useCallback((val: YunxiaoResultState | null) => {
    const id = activeRunIdRef.current;
    if (id) patchRunDeliveryState(id, { yunxiaoResult: val });
  }, []);
  const setFeedback = useCallback((val: DeliveryFeedbackState | null) => {
    const id = activeRunIdRef.current;
    if (id) patchRunDeliveryState(id, { feedback: val });
  }, []);
  const setCommentSynced = useCallback((val: boolean) => {
    const id = activeRunIdRef.current;
    if (id) patchRunDeliveryState(id, { commentSynced: val });
  }, []);
  const diffReqSeqRef = useRef(0);
  const branchReqSeqRef = useRef(0);
  const lastHandledDiffSeqRef = useRef(diffRefreshSeq);
  const loadedDiffRunIdRef = useRef<string>('');
  const loadedBranchesRepoIdRef = useRef<string>('');
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);
  const draftOwnerRunIdRef = useRef<string>(run?.id || '');
  const latestDraftEntryRef = useRef<DeliveryDraftCacheEntry>({
    commitMsg,
    mrTitle,
    commentBody,
    draftHint,
  });
  // Only mirror form fields into ref when state belongs to the currently active run
  if (run?.id && draftOwnerRunIdRef.current === run.id) {
    latestDraftEntryRef.current = { commitMsg, mrTitle, commentBody, draftHint };
  }

  // Persist user-edited Commit / MR / Comment drafts on unmount
  useEffect(() => {
    return () => {
      const ownerId = draftOwnerRunIdRef.current;
      if (ownerId) {
        saveDeliveryDraft(ownerId, latestDraftEntryRef.current);
      }
    };
  }, []);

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
      if (targetPickerRef.current && !targetPickerRef.current.contains(ev.target as Node)) {
        setTargetDropdownOpen(false);
        setTargetSearching(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [targetDropdownOpen]);

  useEffect(() => {
    setCheckCmd(repo?.check_command || '');
  }, [repo?.id, repo?.check_command]);

  useEffect(() => {
    const targetRepoId = repo?.id || run?.repo_id || '';
    if (!targetRepoId || targetRepoId === SCRATCH_REPO_ID || repo?.is_git === false) {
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
  }, [repo?.id, run?.repo_id, visible, loadRepoBranches]);

  const loadDiff = useCallback(async (runId: string) => {
    const seq = ++diffReqSeqRef.current;
    setLoadingDiff(true);
    try {
      const res = await api.getRunDiff(runId);
      if (seq !== diffReqSeqRef.current || activeRunIdRef.current !== runId) return;
      setDiff(res.diff);
    } catch (e) {
      if (seq !== diffReqSeqRef.current || activeRunIdRef.current !== runId) return;
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      if (seq === diffReqSeqRef.current) {
        setLoadingDiff(false);
      }
    }
  }, []);

  useEffect(() => {
    // Save previous run's draft BEFORE switching draftOwnerRunIdRef & hydrating the next run
    const prevOwner = draftOwnerRunIdRef.current;
    if (prevOwner && prevOwner !== (run?.id || '')) {
      saveDeliveryDraft(prevOwner, latestDraftEntryRef.current);
    }
    draftOwnerRunIdRef.current = run?.id || '';

    setDiff(null);
    setSendingCheckFix(false);
    setDraftingTarget(null);
    setStartingReview(false);
    setRevertingPath(null);
    setShowReviewPreview(false);
    setNextStatusId('');
    setPushBaseOnMerge(false);
    setTargetDropdownOpen(false);
    setTargetQuery('');
    setTargetSearching(false);
    savedScrollTopRef.current = 0;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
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
      setReviewCustomPrompt(workitemPrefs?.review_custom_prompt || '');
      setReviewScope(crossCheckpoint?.reviewScope === 'uncommitted' ? 'uncommitted' : 'full');

      const srcBranch = run.branch_name || run.base_branch || 'develop';
      setMergeSourceBranch(srcBranch);
      const recents = loadRecentMergeTargets(repo?.id || run.repo_id);
      setRecentMergeTargets(recents);
      if (run.workspace_mode !== 'direct' && run.base_branch && run.base_branch !== srcBranch) {
        setMergeTargetBranch(run.base_branch);
      } else {
        const firstOther = recents.find(
          (b) => b !== srcBranch && !isHardProtectedBranchName(b, repo?.protected_branches)
        );
        setMergeTargetBranch(firstOther || '');
      }

      const cachedDraft = deliveryDraftsByRun.get(run.id);
      if (cachedDraft) {
        setCommitMsg(cachedDraft.commitMsg);
        setMrTitle(cachedDraft.mrTitle);
        setCommentBody(cachedDraft.commentBody);
        setDraftHint(cachedDraft.draftHint);
        latestDraftEntryRef.current = cachedDraft;
      } else {
        const prefix =
          workitem.category === 'Bug' || workitem.workitemTypeName.includes('缺陷') ? 'fix' : 'feat';
        const nextEntry: DeliveryDraftCacheEntry = {
          commitMsg: `${prefix}(${run.workitem_serial}): ${run.workitem_subject}`,
          mrTitle: `[${run.workitem_serial}] ${run.workitem_subject}`,
          commentBody: run.summary
            ? `已完成 **${run.workitem_serial}** 修改（分支 \`${run.branch_name}\`）：\n\n${run.summary.slice(0, 600)}`
            : `已完成 **${run.workitem_serial}** 修改（分支 \`${run.branch_name}\`）。`,
          draftHint: {},
        };
        setCommitMsg(nextEntry.commitMsg);
        setMrTitle(nextEntry.mrTitle);
        setCommentBody(nextEntry.commentBody);
        setDraftHint(nextEntry.draftHint);
        latestDraftEntryRef.current = nextEntry;
      }
      loadedDiffRunIdRef.current = '';
    } else {
      loadedDiffRunIdRef.current = '';
      setDiff(null);
      setDraftHint({});
    }
  }, [run?.id, workitem.id]);

  // Keep merge source branch & delivery state synced when worktree is recreated in-place for the same run
  const lastRunWtRef = useRef<{ runId: string; branch: string; wtPath: string }>({
    runId: '',
    branch: '',
    wtPath: '',
  });
  useEffect(() => {
    const curRunId = run?.id || '';
    const curBranch = run?.branch_name || '';
    const curWt = run?.worktree_path || '';
    const prev = lastRunWtRef.current;
    lastRunWtRef.current = { runId: curRunId, branch: curBranch, wtPath: curWt };
    if (!curRunId || prev.runId !== curRunId) return;
    if (curBranch !== prev.branch || (curWt && curWt !== prev.wtPath)) {
      const nextSrc = curBranch || run?.base_branch || 'develop';
      setMergeSourceBranch(nextSrc);
      patchRunDeliveryState(curRunId, {
        commitResult: null,
        mergeResult: null,
        mrResult: null,
        checkResult: null,
      });
      const targetRepoId = repo?.id || run?.repo_id;
      if (targetRepoId) {
        void loadRepoBranches(targetRepoId, false);
      }
    }
  }, [run?.id, run?.branch_name, run?.worktree_path, run?.base_branch, run?.repo_id, repo?.id, loadRepoBranches]);

  // Hydrate & live-subscribe per-run delivery action states (commit/push/merge/MR/check/Yunxiao)
  // so switching tasks mid-operation preserves spinners and displays results upon returning.
  useEffect(() => {
    const id = run?.id || '';
    setDeliveryState(getRunDeliveryState(id));
    if (!id) return;
    return subscribeRunDeliveryState(id, (next, prev) => {
      setDeliveryState(next);
      if (
        (prev.submitting === 'commit' ||
          prev.submitting === 'push' ||
          prev.submitting === 'isolate-deps') &&
        next.submitting === null
      ) {
        void loadDiff(id);
      }
      if (prev.submitting === 'merge' && next.submitting === null && next.mergeResult?.type === 'ok') {
        const targetRepoId = repo?.id || run?.repo_id;
        if (targetRepoId) {
          setRecentMergeTargets(loadRecentMergeTargets(targetRepoId));
          void loadRepoBranches(targetRepoId, false);
        }
      }
      if (prev.submitting === 'cleanup' && next.submitting === null && next.feedback?.type === 'ok') {
        setDiff(null);
      }
    });
  }, [run?.id, run?.repo_id, repo?.id, loadDiff, loadRepoBranches]);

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

  // Restore Tab 03 scrollTop when returning from CSS hidden (`display: none`)
  useEffect(() => {
    if (!visible) return;
    requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (el && savedScrollTopRef.current > 0) {
        el.scrollTop = savedScrollTopRef.current;
      }
    });
  }, [visible]);

  // Lazy-fetch diff when Tab 03 becomes visible (kept mounted via CSS hidden so tab switches preserve state)
  useEffect(() => {
    if (!visible || !run) return;
    if (loadedDiffRunIdRef.current !== run.id || diffRefreshSeq !== lastHandledDiffSeqRef.current) {
      loadedDiffRunIdRef.current = run.id;
      lastHandledDiffSeqRef.current = diffRefreshSeq;
      void loadDiff(run.id);
    }
  }, [visible, run?.id, diffRefreshSeq, loadDiff]);

  // Fallback hydration from legacy cross-review banner if no saved review_runner in SQLite yet
  useEffect(() => {
    if (!run || workitemPrefs?.review_runner) return;
    if (hydratedHistoryRunRef.current === run.id) return;
    for (let i = events.length - 1; i >= 0; i--) {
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

  // Featherweight cross-review summary (zero duplicate timeline/Markdown rendering in Tab 03!)
  const crossSummary = useMemo(() => {
    const sessionIds = new Set<string>();
    let latestReviewerMarkdown = '';
    let lastCrossKind: RunEventRecord['kind'] | null = null;
    let latestVerdict: 'PASS' | 'NEEDS_FIX' | null = null;
    let latestRound = 0;
    let latestStagnated = false;
    let latestStaleVerdict = false;
    let latestReviewScope: CrossReviewScope = 'full';

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev.meta || !ev.meta.includes('isCrossDialogue')) continue;
      const m = parseEventMeta(ev.meta);
      if (m.isCrossDialogue !== true) continue;
      if (typeof m.crossSessionId === 'string' && m.crossSessionId) {
        sessionIds.add(m.crossSessionId);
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
        }
        latestStagnated = m.stagnated === true;
        latestStaleVerdict = m.staleVerdict === true;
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
      latestRound,
      latestStagnated,
      latestStaleVerdict,
      latestReviewScope,
    };
  }, [events]);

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

  const effectiveSourceBranch = (mergeSourceBranch || run?.branch_name || '').trim();
  const effectiveTargetBranch = mergeTargetBranch.trim();

  const selectableTargetBranches = useMemo(() => {
    return repoBranches.filter(
      (b) =>
        !isHardProtectedBranchName(b.name, repo?.protected_branches) &&
        b.name !== effectiveSourceBranch
    );
  }, [repoBranches, effectiveSourceBranch, repo?.protected_branches]);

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
        isHardProtectedBranchName(clean, repo?.protected_branches) ||
        picked.includes(clean)
      ) {
        return;
      }
      picked.push(clean);
    };
    if (run?.base_branch) addIfValid(run.base_branch);
    for (const r of recentMergeTargets) addIfValid(r);
    for (const b of selectableTargetBranches) {
      if (picked.length >= 4) break;
      if (/^(ai|agents)\//i.test(b.name)) continue;
      addIfValid(b.name);
    }
    return picked.slice(0, 4);
  }, [
    run?.base_branch,
    recentMergeTargets,
    selectableTargetBranches,
    effectiveSourceBranch,
    repo?.protected_branches,
  ]);

  const otherLocalSourceBranches = useMemo(() => {
    return repoBranches.filter(
      (b) =>
        b.hasLocal &&
        !isHardProtectedBranchName(b.name, repo?.protected_branches) &&
        b.name !== run?.branch_name &&
        b.name !== run?.base_branch
    );
  }, [repoBranches, run?.branch_name, run?.base_branch, repo?.protected_branches]);

  const selectedTargetIsRelease = useMemo(
    () =>
      Boolean(
        effectiveTargetBranch &&
          isReleaseBranchName(effectiveTargetBranch, repo?.release_branches)
      ),
    [effectiveTargetBranch, repo?.release_branches]
  );
  const selectedTargetIsHardProtected = useMemo(
    () =>
      Boolean(
        effectiveTargetBranch &&
          isHardProtectedBranchName(effectiveTargetBranch, repo?.protected_branches)
      ),
    [effectiveTargetBranch, repo?.protected_branches]
  );

  const handleRevertFile = useCallback(
    async (filePath: string, status: string, oldPath?: string) => {
      if (!run) return;
      const requestRunId = run.id;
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
        const res = await api.revertRunFile(requestRunId, filePath, oldPath);
        if (activeRunIdRef.current === requestRunId) {
          setFeedback({
            type: 'ok',
            text:
              res.action === 'deleted'
                ? `已删除新增文件：${res.filePath}`
                : isRename && oldPath
                  ? `已撤销重命名并还原：${oldPath}`
                  : `已撤销文件改动：${res.filePath}`,
          });
          await loadDiff(requestRunId);
        }
        await onRunUpdated();
      } catch (e) {
        if (activeRunIdRef.current === requestRunId) {
          setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
        }
      } finally {
        if (activeRunIdRef.current === requestRunId) {
          setRevertingPath(null);
        }
      }
    },
    [run, loadDiff, onRunUpdated]
  );

  if (!run) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-[#71717A] bg-[#FAFAFA]">
        请先启动一次 AI 运行后再审阅代码 Diff 与交付。
      </div>
    );
  }

  const handleRunCheck = async () => {
    if (!checkCmd.trim()) return;
    const requestRunId = run.id;
    patchRunDeliveryState(requestRunId, { checking: true, feedback: null });
    try {
      const res = await api.runCheck(requestRunId, checkCmd.trim());
      patchRunDeliveryState(requestRunId, { checkResult: res, checking: false });
    } catch (e) {
      patchRunDeliveryState(requestRunId, {
        feedback: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        checking: false,
      });
    }
  };

  const handleSendCheckErrorFix = async () => {
    if (!checkResult || checkResult.exitCode === 0 || !onSendCheckErrorToFix) return;
    const requestRunId = run.id;
    setSendingCheckFix(true);
    setFeedback(null);
    try {
      await onSendCheckErrorToFix(checkCmd.trim(), checkResult.exitCode, checkResult.output || '');
    } catch (e) {
      if (activeRunIdRef.current === requestRunId) {
        setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      if (activeRunIdRef.current === requestRunId) {
        setSendingCheckFix(false);
      }
    }
  };

  const handleGenerateDraft = async (target: 'commit' | 'comment') => {
    const requestRunId = run.id;
    setDraftingTarget(target);
    setFeedback(null);
    try {
      const { draft } = await api.draftDelivery(requestRunId, target);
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
        if (draft.commitMessage) setCommitMsg(draft.commitMessage);
        if (draft.mrTitle) setMrTitle(draft.mrTitle);
        setDraftHint((prev) => ({
          ...prev,
          commit: { text: `已由 ${sourceLabel} 生成`, isAi: draft.usedLlm },
        }));
        setFeedback({
          type: 'ok',
          text:
            draft.source === 'template'
              ? '已用内置模板生成 Commit Message（安装并配置本机 Pi / Codex / Claude Code CLI 可启用智能提炼）'
              : `已通过 ${sourceLabel} 根据当前 Diff 生成 Commit Message 与 MR 标题`,
        });
      } else {
        if (draft.commentBody) setCommentBody(draft.commentBody);
        setDraftHint((prev) => ({
          ...prev,
          comment: { text: `已由 ${sourceLabel} 生成`, isAi: draft.usedLlm },
        }));
        setFeedback({
          type: 'ok',
          text:
            draft.source === 'template'
              ? '已用内置模板生成云效评论草稿（安装并配置本机 Pi / Codex / Claude Code CLI 可启用智能总结）'
              : `已通过 ${sourceLabel} 生成云效工作项评论草稿`,
        });
      }
    } catch (e) {
      if (activeRunIdRef.current !== requestRunId) return;
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setDraftingTarget((prev) => (prev === target ? null : prev));
    }
  };

  const handleCommitPush = async (push: boolean) => {
    const requestRunId = run.id;
    patchRunDeliveryState(requestRunId, {
      submitting: push ? 'push' : 'commit',
      commitResult: null,
    });
    try {
      const res = await api.commitPush(requestRunId, commitMsg, push);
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
      patchRunDeliveryState(requestRunId, {
        commitResult: {
          type: 'ok',
          title: `${push ? '提交并推送分支成功' : '本地提交成功'} (${res.commitHash})`,
          detail: cleanedLines.join('\n') || undefined,
        },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestRunId, {
        commitResult: {
          type: 'err',
          title: push ? '提交或推送失败' : '本地提交失败',
          detail: e instanceof Error ? e.message : String(e),
        },
        submitting: null,
      });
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
    if (isHardProtectedBranchName(target, repo?.protected_branches)) {
      const ruleText = repo?.protected_branches?.trim() || DEFAULT_PROTECTED_BRANCH_SPEC;
      setMergeResult({
        type: 'err',
        text: `硬护栏拦截：禁止一键合并到受保护主干/生产分支 ${target}（规则：${ruleText}，可在仓库设置中调整）`,
      });
      return;
    }

    const isRelease = isReleaseBranchName(target, repo?.release_branches);
    const confirmMsg = isRelease
      ? `⚠️ 发布分支二次确认：\n\n即将执行本地合并：${source} → ${target}${
          pushBaseOnMerge
            ? `\n并推送远程：git push origin ${target}（可能触发自动发版/测试环境流水线）`
            : '\n（仅本地合并，暂不推送远程）'
        }\n\n合并完成后，主仓库会自动切回原分支。确认继续吗？`
      : `确认执行本地合并：${source} → ${target}${
          pushBaseOnMerge ? `，并执行 git push origin ${target}` : ''
        } 吗？\n（若当前主仓库不在 ${target}，合并完成后将自动切回原分支）`;

    const ok = await confirmDialog({
      title: isRelease ? '发布分支合并二次确认' : '确认本地合并分支',
      message: confirmMsg,
      confirmLabel: '确认合并',
      tone: isRelease ? 'warning' : 'default',
    });
    if (!ok) return;

    const requestRunId = run.id;
    const requestBranchName = run.branch_name;
    const requestBaseBranch = run.base_branch;
    const targetRepoId = repo?.id || run.repo_id;
    patchRunDeliveryState(requestRunId, { submitting: 'merge', mergeResult: null });
    try {
      const res = await api.mergeLocal(requestRunId, {
        sourceBranch: source,
        targetBranch: target,
        pushTarget: pushBaseOnMerge,
        allowReleaseTarget: isRelease,
      });
      rememberMergeTarget(targetRepoId, res.targetBranch);
      const summaryText = `已将 ${res.sourceBranch} 合并到 ${res.targetBranch}${
        res.pushed ? ` 并推送 origin/${res.targetBranch}` : ''
      }${res.restoredBranch ? `（主仓库已切回 ${res.restoredBranch}）` : ''}`;
      patchRunDeliveryState(requestRunId, {
        mergeResult: {
          type: 'ok',
          text: summaryText,
          canPromoteFromBase:
            res.sourceBranch === requestBranchName && res.targetBranch === requestBaseBranch,
        },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      patchRunDeliveryState(requestRunId, {
        mergeResult: { type: 'err', text: msg },
        submitting: null,
      });
    }
  };

  const handlePromoteFromBase = () => {
    const base = run.base_branch || 'develop';
    setMergeSourceBranch(base);
    const nextRecent = recentMergeTargets.find(
      (b) => b !== base && !isHardProtectedBranchName(b, repo?.protected_branches)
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
      if (shouldPostComment) {
        await api.postWorkitemComment(targetWorkitemId, trimmedComment);
        didPostComment = true;
        postedCommentText = trimmedComment;
        doneNotes.push('已发表云效评论');
      }
      if (nextStatusId && !workitem.isLocal) {
        await api.updateWorkitemStatus(targetWorkitemId, nextStatusId);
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
    if (!mrTitle.trim()) {
      setMrResult({ type: 'err', text: '请先填写 MR 标题' });
      return;
    }
    const requestRunId = run.id;
    patchRunDeliveryState(requestRunId, { submitting: 'mr', mrResult: null });
    try {
      const mrSource = effectiveSourceBranch || run.branch_name;
      const mrTarget =
        effectiveTargetBranch && effectiveTargetBranch !== mrSource
          ? effectiveTargetBranch
          : run.base_branch;
      const { mr } = await api.createMr(requestRunId, {
        title: mrTitle.trim(),
        description: commentBody,
        sourceBranch: mrSource,
        targetBranch: mrTarget,
      });
      patchRunDeliveryState(requestRunId, {
        mrResult: {
          type: 'ok',
          text: `Codeup MR (${mrSource} → ${mrTarget}) 已创建`,
          webUrl: mr.webUrl || undefined,
        },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestRunId, {
        mrResult: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        submitting: null,
      });
    }
  };

  const handleMarkCompleted = async () => {
    const requestRunId = run.id;
    patchRunDeliveryState(requestRunId, { submitting: 'complete', feedback: null });
    try {
      await api.completeRun(requestRunId);
      patchRunDeliveryState(requestRunId, {
        feedback: { type: 'ok', text: '已标记本轮任务为已完成' },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestRunId, {
        feedback: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        submitting: null,
      });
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
    patchRunDeliveryState(requestRunId, { submitting: 'isolate-deps', feedback: null });
    try {
      const res = await api.isolateRunDeps(requestRunId);
      patchRunDeliveryState(requestRunId, {
        feedback: { type: 'ok', text: res.message || '已完成 Worktree 依赖独立化' },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestRunId, {
        feedback: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        submitting: null,
      });
    }
  };

  const handleCleanup = async () => {
    const ok = await confirmDialog({
      title: '清理隔离 Worktree 目录',
      message: `确认清理隔离目录 ${run.worktree_path} 吗？\n\n将保留本地分支 ${run.branch_name}，但目录内未提交的改动会丢失。`,
      confirmLabel: '确认清理',
      tone: 'danger',
    });
    if (!ok) return;
    const requestRunId = run.id;
    patchRunDeliveryState(requestRunId, { submitting: 'cleanup', feedback: null });
    try {
      await api.cleanupRun(requestRunId, false);
      patchRunDeliveryState(requestRunId, {
        feedback: { type: 'ok', text: 'Worktree 隔离目录已清理' },
        submitting: null,
      });
      await onRunUpdated();
    } catch (e) {
      patchRunDeliveryState(requestRunId, {
        feedback: { type: 'err', text: e instanceof Error ? e.message : String(e) },
        submitting: null,
      });
    }
  };

  const handleOpenExternal = async (target: OpenWorktreeTarget) => {
    if (!run.worktree_path) return;
    setOpeningTarget(target);
    setFeedback(null);
    try {
      await api.openRunWorktree(run.id, target);
      setFeedback({
        type: 'ok',
        text:
          target === 'vscode'
            ? '已调用 VS Code 打开工作区'
            : target === 'explorer'
              ? '已在资源管理器中打开目录'
              : '已在终端中打开当前目录',
      });
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setOpeningTarget(null);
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
      onSaveReviewPrefs(wid, { review_custom_prompt: val });
    } else {
      pendingReviewPromptRef.current = { wid, val };
      reviewPromptTimerRef.current = setTimeout(() => {
        reviewPromptTimerRef.current = null;
        pendingReviewPromptRef.current = null;
        onSaveReviewPrefsRef.current(wid, { review_custom_prompt: val });
      }, 350);
    }
  };

  const handleCrossReview = async () => {
    setStartingReview(true);
    setFeedback(null);
    const trimmedPrompt = reviewCustomPrompt.trim();
    if (reviewPromptTimerRef.current) {
      clearTimeout(reviewPromptTimerRef.current);
      reviewPromptTimerRef.current = null;
    }
    pendingReviewPromptRef.current = null;
    onSaveReviewPrefs(workitem.id, {
      review_runner: reviewRunner,
      review_model: reviewModel,
      review_effort: reviewEffort,
      review_dialogue_mode: dialogueMode,
      review_custom_prompt: reviewCustomPrompt,
    });
    try {
      if (onBeforeCrossReview) {
        await onBeforeCrossReview();
      }
      const autoFix = dialogueMode !== 'single';
      const untilPass = dialogueMode === 'until-pass';
      const maxFixRounds = untilPass ? 8 : 2;
      await api.reviewRunDiff(run.id, {
        runner: reviewRunner,
        model: reviewModel || undefined,
        effort: reviewEffort || undefined,
        autoFix,
        untilPass,
        maxFixRounds,
        customPrompt: trimmedPrompt || undefined,
        reviewScope,
      });
      // Jump straight to Tab 02 so the user watches the live Dual-AI dialogue full-screen with zero duplicate rendering!
      onGoToStream();
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setStartingReview(false);
    }
  };

  const handleSendReviewFix = async () => {
    if (!crossSummary.latestReviewerMarkdown) return;
    setSendingFix(true);
    setFeedback(null);
    const trimmedPrompt = reviewCustomPrompt.trim();
    persistReviewPrompt(reviewCustomPrompt, true);
    try {
      await onSendReviewToFix(crossSummary.latestReviewerMarkdown, trimmedPrompt || undefined);
    } catch (e) {
      setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSendingFix(false);
    }
  };

  const effectiveReviewDefaultEffort =
    selectedReviewModelOpt?.defaultEffort ||
    (reviewRunnerEfforts.length > 0 ? reviewRunnerEfforts[reviewRunnerEfforts.length - 1] : '');
  const effectiveUncommittedCount =
    diff?.uncommittedFileCount ?? (diff?.hasUncommitted ? diff.files.length : 0);
  const reviewScopeFileCount =
    reviewScope === 'uncommitted' ? effectiveUncommittedCount : diff?.files.length ?? 0;

  const isNonGitRunView =
    Boolean(diff?.isNonGit) ||
    run.repo_id === SCRATCH_REPO_ID ||
    Boolean(repo && repo.is_git === false) ||
    (run.workspace_mode === 'direct' && !run.branch_name);

  if (isNonGitRunView) {
    const isScratch = run.repo_id === SCRATCH_REPO_ID;
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[#FAFAFA]">
        <div className="px-6 py-1.5 border-b border-[#E4E4E7] bg-white flex items-center justify-between gap-3 flex-wrap shrink-0 text-[11px]">
          <div className="flex items-center gap-2 text-[#71717A]">
            {isScratch ? (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 font-medium"
                title={run.worktree_path || '独立测试沙盒'}
              >
                <FlaskConical className="w-3 h-3 shrink-0" />
                <span>独立测试沙盒（无 Git）</span>
              </span>
            ) : (
              <>
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#111113] font-medium">
                  <FolderGit2 className="w-3 h-3 text-[#52525B]" />
                  <span>{repo?.name || '普通本地目录'}</span>
                </span>
                <span className="px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 font-medium">
                  非 Git 普通目录
                </span>
              </>
            )}
          </div>
          {run.worktree_path && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('vscode')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
              >
                <Code2 className="w-3 h-3" />
                <span>VS Code</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('explorer')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
              >
                <FolderOpen className="w-3 h-3" />
                <span>打开目录</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('terminal')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
              >
                <TerminalSquare className="w-3 h-3" />
                <span>终端</span>
              </button>
            </div>
          )}
        </div>
        <div className="flex-1 overflow-y-auto p-6">
          <div className="max-w-2xl mx-auto rounded-xl border border-[#E4E4E7] bg-white p-6 space-y-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-[#111113]">
                {isScratch ? '独立测试工作区（免 Git 交付）' : '非 Git 普通目录（免 Git 交付）'}
              </h3>
              <p className="text-xs text-[#52525B] leading-relaxed">
                {isScratch
                  ? '该测试用例会话运行在独立的测试沙盒目录中，不涉及代码分支、Git Diff 或提交合并。AI 生成的测试报告与截图可直接在「AI 对话」页查看，或点击上方按钮打开本地目录查看文件。'
                  : '当前目录不是 Git 仓库，因此无需代码 Diff 对比、提交推送或分支合并。你可以直接打开目录查看产出文件，或回到 AI 对话继续交互。'}
              </p>
              {run.worktree_path && (
                <div className="pt-1 text-[11px] font-mono text-[#71717A] break-all">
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
                <span>返回 AI 对话查看结果</span>
              </button>
              {run.worktree_path && (
                <button
                  type="button"
                  disabled={openingTarget !== null}
                  onClick={() => void handleOpenExternal('explorer')}
                  className="btn-secondary h-8 px-3 text-xs"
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

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[#FAFAFA]">
      {/* Crisp Single-line Header Ribbon */}
      <div className="px-6 py-1.5 border-b border-[#E4E4E7] bg-white flex items-center justify-between gap-3 flex-wrap shrink-0 text-[11px]">
        <div className="flex items-center gap-2 flex-wrap text-[#71717A]">
          {(() => {
            const repoDisplayName =
              repo?.name ||
              (run.workspace_mode === 'direct' && run.worktree_path
                ? run.worktree_path.split(/[\\/]/).filter(Boolean).pop() || ''
                : '');
            if (!repoDisplayName) return null;
            return (
              <>
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#111113] font-medium shrink-0 max-w-[180px]"
                  title={repo?.local_path || run.worktree_path || repoDisplayName}
                >
                  <FolderGit2 className="w-3 h-3 shrink-0 text-[#52525B]" />
                  <span className="truncate">{repoDisplayName}</span>
                </span>
                <span className="text-[#D4D4D8]">·</span>
              </>
            );
          })()}
          <span
            className={`inline-flex items-center gap-1 font-mono ${
              run.workspace_mode === 'direct' ? 'text-amber-700 font-medium' : 'text-[#111113] font-medium'
            }`}
            title={run.worktree_path || ''}
          >
            <GitBranch className="w-3 h-3 opacity-75" />
            {run.workspace_mode === 'direct'
              ? `主目录 · ${run.branch_name || '当前分支'}`
              : `${run.branch_name || '-'} → ${run.base_branch}`}
          </span>

          {diff && (
            <>
              <span className="text-[#D4D4D8]">·</span>
              <span className="tabular-nums">
                {diff.files.length} 个文件 (
                <span className="text-emerald-600 font-semibold">+{totalStats.adds}</span> /{' '}
                <span className="text-rose-600 font-semibold">-{totalStats.dels}</span>)
                {diff.commitCountAhead > 0 && ` · 领先 ${diff.commitCountAhead} commit`}
                {diff.hasUncommitted && ' · 未提交改动'}
              </span>
            </>
          )}

          <span className="text-[#D4D4D8] hidden md:inline">·</span>
          {(() => {
            const hardDisabled = /^(?:none|off|无)$/i.test((repo?.protected_branches || '').trim());
            const relDisabled = /^(?:none|off|无)$/i.test((repo?.release_branches || '').trim());
            const bothDisabled = hardDisabled && relDisabled;
            return (
              <span
                className={`hidden md:inline-flex items-center gap-1 font-medium ${
                  bothDisabled ? 'text-[#71717A]' : 'text-emerald-700'
                }`}
                title={`受保护主干（禁止直改/合并）：${repo?.protected_branches?.trim() || DEFAULT_PROTECTED_BRANCH_SPEC}；发布分支（二次确认）：${repo?.release_branches?.trim() || DEFAULT_RELEASE_BRANCH_SPEC}（可在设置 → 仓库配置中自定义）`}
              >
                <ShieldCheck className="w-3 h-3" />
                <span>{bothDisabled ? '分支护栏已关闭' : '分支护栏已启用'}</span>
              </span>
            );
          })()}
        </div>

        <div className="flex items-center gap-0.5 flex-wrap">
          {run.worktree_path && (
            <>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('vscode')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer disabled:opacity-45"
                title={`在 VS Code 中打开 ${run.worktree_path}`}
              >
                <Code2 className="w-3 h-3 text-[#71717A]" />
                <span>VS Code</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('explorer')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer disabled:opacity-45"
                title={`在资源管理器中打开 ${run.worktree_path}`}
              >
                <FolderOpen className="w-3 h-3 text-[#71717A]" />
                <span>目录</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('terminal')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer disabled:opacity-45"
                title={`在终端中打开 ${run.worktree_path}`}
              >
                <TerminalSquare className="w-3 h-3 text-[#71717A]" />
                <span>终端</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(run.worktree_path)
                    .then(() => {
                      setFeedback({ type: 'ok', text: `已复制目录路径：${run.worktree_path}` });
                    })
                    .catch(() => {
                      setFeedback({ type: 'err', text: '浏览器剪贴板写入失败，请手动复制路径' });
                    });
                }}
                className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
                title={`复制目录路径：${run.worktree_path}`}
              >
                <Copy className="w-3 h-3" />
              </button>
              <span className="h-3.5 w-px bg-[#E4E4E7] mx-1" />
            </>
          )}

          <button
            type="button"
            disabled={loadingDiff}
            onClick={() => void loadDiff(run.id)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer transition"
          >
            <RefreshCw className={`w-3 h-3 ${loadingDiff ? 'animate-spin text-[#2563EB]' : ''}`} />
            <span>刷新 Diff</span>
          </button>
          {run.status !== 'running' && run.status !== 'queued' && run.status !== 'completed' && (
            <button
              type="button"
              disabled={submitting === 'complete'}
              onClick={() => void handleMarkCompleted()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-[11px] font-medium text-emerald-700 disabled:opacity-40 cursor-pointer transition"
              title="若已在终端或 VS Code 手动提交代码，可一键标记本轮为已完成"
            >
              <CheckCircle2 className="w-3 h-3" />
              <span>{submitting === 'complete' ? '标记中...' : '标记完成'}</span>
            </button>
          )}
          {run.status === 'completed' && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-emerald-200 bg-emerald-50 text-[11px] font-medium text-emerald-700">
              <CheckCircle2 className="w-3 h-3" />
              <span>已完成</span>
            </span>
          )}
          {run.worktree_path && run.workspace_mode !== 'direct' && diff?.hasLinkedNodeModules && (
            <button
              type="button"
              disabled={Boolean(submitting) || run.status === 'running'}
              onClick={() => void handleIsolateDeps()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-amber-200 bg-amber-50 hover:bg-amber-100 text-[11px] font-medium text-amber-800 disabled:opacity-40 cursor-pointer transition"
              title="当前 Worktree 的 node_modules 联接自主仓库；若运行 Vite / 微前端报 404 或缓存冲突，点此一键解除联接并独立安装（不影响主仓库）"
            >
              {submitting === 'isolate-deps' ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Wrench className="w-3 h-3" />
              )}
              <span>{submitting === 'isolate-deps' ? '独立安装中...' : '独立依赖'}</span>
            </button>
          )}
          {run.worktree_path && run.workspace_mode !== 'direct' && (
            <button
              type="button"
              disabled={submitting === 'cleanup' || run.status === 'running'}
              onClick={() => void handleCleanup()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#71717A] hover:text-rose-600 hover:bg-rose-50 disabled:opacity-40 cursor-pointer transition"
            >
              <Trash2 className="w-3 h-3" />
              <span>清理目录</span>
            </button>
          )}
        </div>
      </div>

      {/* Pinned Non-Scrolling Notification Strip (always visible regardless of scroll position) */}
      {feedback && (
        <div
          className={`shrink-0 border-b px-6 py-2 text-xs font-medium flex items-start justify-between gap-3 ${
            feedback.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-700'
          }`}
        >
          <div className="flex items-start gap-2 min-w-0 flex-1 max-h-28 overflow-y-auto whitespace-pre-wrap leading-relaxed">
            {feedback.type === 'ok' ? (
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-600" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-600" />
            )}
            <span className="min-w-0 break-words">{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="p-0.5 rounded hover:bg-black/5 shrink-0 cursor-pointer transition"
            title="关闭提示"
            aria-label="关闭提示"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Full-Width Rail Delivery Scroll Body */}
      <div
        ref={scrollContainerRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientHeight > 0) {
            savedScrollTopRef.current = el.scrollTop;
          }
        }}
        className="flex-1 overflow-y-auto px-6 py-4"
      >
        <div className="w-full space-y-3.5 animate-panel-enter">

          {/* Sub-step 1: Check Command Runner */}
          <section className="rounded-xl border border-[#E4E4E7] bg-white p-4 sm:px-5 space-y-3">
            <div className="flex items-center gap-3 flex-wrap">
              <h3 className="text-[13.5px] font-semibold text-[#111113] tracking-[-0.01em] shrink-0">
                验收校验命令
              </h3>
              <input
                type="text"
                value={checkCmd}
                onChange={(e) => setCheckCmd(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.nativeEvent.isComposing &&
                    !checking &&
                    checkCmd.trim() &&
                    run.worktree_path &&
                    run.status !== 'running'
                  ) {
                    e.preventDefault();
                    void handleRunCheck();
                  }
                }}
                placeholder="例如：pnpm typecheck && pnpm build（回车运行）"
                className="flex-1 min-w-[220px] bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-3 py-1.5 text-xs font-mono text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B] focus:bg-white transition"
              />
              <button
                type="button"
                disabled={checking || !checkCmd.trim() || !run.worktree_path || run.status === 'running'}
                onClick={() => void handleRunCheck()}
                className="btn-secondary px-3 py-1.5 text-xs shrink-0"
              >
                {checking ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5 text-[#71717A]" />
                )}
                <span>{checking ? '校验中...' : '运行校验'}</span>
              </button>
            </div>
            {checkResult && (
              <div
                className={`rounded-lg border p-3 text-[11px] font-mono ${
                  checkResult.exitCode === 0
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                    : 'border-rose-200 bg-rose-50 text-rose-900'
                }`}
              >
                <div className="font-sans font-semibold mb-1.5 flex items-center justify-between gap-2 flex-wrap">
                  <span>
                    {checkResult.exitCode === 0 ? '校验通过' : `校验失败 (exit ${checkResult.exitCode})`} ·{' '}
                    {(checkResult.durationMs / 1000).toFixed(1)}s
                  </span>
                  {checkResult.exitCode !== 0 && onSendCheckErrorToFix && (
                    <button
                      type="button"
                      disabled={sendingCheckFix || run.status === 'running'}
                      onClick={() => void handleSendCheckErrorFix()}
                      className="btn-primary px-3 py-1 text-[11px] font-medium"
                    >
                      {sendingCheckFix ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Wrench className="w-3 h-3" />
                      )}
                      <span>{sendingCheckFix ? '发送中...' : '发给 AI 自动修复报错'}</span>
                    </button>
                  )}
                </div>
                <pre className="whitespace-pre-wrap max-h-48 overflow-y-auto text-[#3F3F46]">
                  {checkResult.output || '(无输出)'}
                </pre>
              </div>
            )}
          </section>

          {/* Sub-step 2: Default-Collapsed & On-Demand Memoized Diff Viewer */}
          <DiffViewerSection
            runId={run.id}
            visible={visible}
            diff={diff}
            totalStats={totalStats}
            loadingDiff={loadingDiff}
            canRevert={Boolean(run.worktree_path && run.status !== 'running')}
            revertingPath={revertingPath}
            onRevertFile={handleRevertFile}
          />

          {/* Sub-step 3: Cross-Engine Dual-AI Trigger & Lightweight Control Strip */}
          <section className="rounded-xl border border-[#E4E4E7] bg-white p-5 space-y-3.5">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="space-y-0.5">
                <h3 className="text-[13.5px] font-semibold text-[#111113] tracking-[-0.01em]">
                  双 AI 实时交叉验证（Reviewer ⇄ Coder）
                </h3>
                <p className="text-xs text-[#71717A]">
                  启动后自动跳转至「02 AI 规划与编码」观看 Reviewer ({reviewRunner.toUpperCase()}) 与 Coder ({run.runner.toUpperCase()}) 实时对话（自动记住本任务互审配置）。
                </p>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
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
                  className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-2 py-1.5 text-[11px] font-medium text-[#111113] focus:outline-none focus:border-[#18181B] cursor-pointer transition"
                  title="选择 Reviewer 引擎（按任务自动记忆）"
                >
                  {clis.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.available}>
                      Reviewer: {c.id.toUpperCase()}
                      {c.id === run.runner ? ' (同引擎)' : ''}
                      {c.available ? '' : ' (未装)'}
                    </option>
                  ))}
                </select>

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
                  className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-2 py-1.5 text-[11px] font-mono text-[#111113] max-w-[190px] truncate focus:outline-none focus:border-[#18181B] cursor-pointer transition"
                  title="选择 Reviewer 模型（按任务自动记忆）"
                >
                  <option value="">
                    默认模型{reviewRunnerDefault ? ` (${reviewRunnerDefault})` : ''}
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

                {reviewRunnerEfforts.length > 0 && (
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
                    className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-2 py-1.5 text-[11px] font-medium text-[#111113] focus:outline-none focus:border-[#18181B] transition cursor-pointer"
                    title="默认启用 Reviewer 模型的最高思考强度（按任务自动记忆）"
                  >
                    <option value="">
                      思考: 最高
                      {effectiveReviewDefaultEffort ? ` (${effectiveReviewDefaultEffort})` : ''}
                    </option>
                    {reviewRunnerEfforts.map((ef) => (
                      <option key={ef} value={ef}>
                        思考: {ef}
                      </option>
                    ))}
                  </select>
                )}

                <select
                  value={reviewScope}
                  onChange={(e) => setReviewScope(e.target.value as CrossReviewScope)}
                  disabled={startingReview || run.status === 'running'}
                  className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-2 py-1.5 text-[11px] font-medium text-[#111113] focus:outline-none focus:border-[#18181B] cursor-pointer transition"
                  title={
                    reviewScope === 'uncommitted'
                      ? '仅审查当前工作区未提交的净改动：由主 AI 先整理本次改动上下文参考，Reviewer 不拉取原始需求与补充，仅聚焦本次未提交改动并锁定启动基线'
                      : '全量需求审查：由主 AI 先整理上下文参考，Reviewer 同时获取任务需求与补充及整分支改动进行全面审查'
                  }
                >
                  <option value="full">
                    范围: 全量需求{diff ? ` (${diff.files.length} 文件)` : ''}
                  </option>
                  <option value="uncommitted">
                    范围: 仅未提交改动{diff ? ` (${effectiveUncommittedCount} 文件)` : ''}
                  </option>
                </select>

                <select
                  value={dialogueMode}
                  onChange={(e) => {
                    const nextDm = e.target.value as 'single' | 'loop-2' | 'until-pass';
                    setDialogueMode(nextDm);
                    onSaveReviewPrefs(workitem.id, { review_dialogue_mode: nextDm });
                  }}
                  disabled={startingReview || run.status === 'running'}
                  className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-2 py-1.5 text-[11px] font-medium text-[#111113] focus:outline-none focus:border-[#18181B] cursor-pointer transition"
                  title={
                    dialogueMode === 'until-pass'
                      ? '持续互审修复直到 Reviewer 给出 PASS 可提交结论（内置 8 轮安全上限 + 无改动分歧自动熔断 + 随时可中止）'
                      : '选择只读单轮审查，或让 Reviewer 与 Coder 自动来回修复并复核'
                  }
                >
                  <option value="until-pass">直至可提交 (循环修复 · 上限8轮)</option>
                  <option value="loop-2">双 AI 互审修复 (最多2轮)</option>
                  <option value="single">仅单轮只读 Review</option>
                </select>

                {isCrossRunning ? (
                  <button
                    type="button"
                    onClick={() => void onAbort()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-rose-50 hover:bg-rose-100 border border-rose-200 text-xs font-medium text-rose-700 transition cursor-pointer"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    <span>中止对话</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      startingReview ||
                      !run.worktree_path ||
                      !diff ||
                      reviewScopeFileCount === 0 ||
                      run.status === 'running'
                    }
                    title={
                      reviewScope === 'uncommitted' && diff && effectiveUncommittedCount === 0
                        ? '当前工作区没有未提交改动，可切换到「全量需求」模式审查已提交改动'
                        : undefined
                    }
                    onClick={() => void handleCrossReview()}
                    className="btn-primary px-3.5 py-1.5 text-xs"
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
                          ? '开始只读 Review'
                          : '启动双 AI 实时互审'}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {reviewScope === 'uncommitted' && diff && (
              <div
                className={`rounded-md border px-3 py-1.5 text-[11px] flex items-center justify-between gap-2 flex-wrap ${
                  effectiveUncommittedCount === 0
                    ? 'border-amber-200 bg-amber-50 text-amber-800'
                    : 'border-[#E4E4E7] bg-[#FAFAFA] text-[#52525B]'
                }`}
              >
                <span>
                  {effectiveUncommittedCount === 0
                    ? '当前工作区没有未提交净改动（所有改动均已 commit）。如需审查已提交分支改动，请切回「范围: 全量需求」。'
                    : `增量微调模式：由主 AI 先整理本次未提交改动（${effectiveUncommittedCount} 个文件）的上下文参考，Reviewer 不再获取需求与补充，仅聚焦本次未提交净改动并锁定启动基线。`}
                </span>
              </div>
            )}

            {/* Custom User Prompt for Cross-Review & Follow-up Fix */}
            <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#52525B]">
                    <Sparkles className="w-3 h-3 text-[#71717A]" />
                    <span>互审 / 修复补充 Prompt（可选，最高优先级）：</span>
                  </span>
                  {(reviewPromptPresets ?? REVIEW_PROMPT_PRESETS).map((preset, idx) => {
                    const added = reviewCustomPrompt.includes(preset.text);
                    return (
                      <button
                        key={`${preset.label}-${idx}`}
                        type="button"
                        disabled={startingReview || run.status === 'running'}
                        onClick={() => {
                          if (added) {
                            const normalizedPrompt = reviewCustomPrompt.replace(/\r\n/g, '\n');
                            const normalizedPreset = preset.text.replace(/\r\n/g, '\n');
                            const escaped = normalizedPreset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                            const blockRe = new RegExp(`(?:^|\\n)(?:-\\s*)?${escaped}(?=\\n|$)`, 'g');
                            const next = normalizedPrompt
                              .replace(blockRe, '')
                              .replace(/^\n+|\n+$/g, '')
                              .replace(/\n{3,}/g, '\n\n')
                              .trim();
                            setReviewCustomPrompt(next);
                            persistReviewPrompt(next, true);
                            return;
                          }
                          const trimmed = reviewCustomPrompt.trim();
                          const next = trimmed ? `${trimmed}\n- ${preset.text}` : `- ${preset.text}`;
                          setReviewCustomPrompt(next);
                          persistReviewPrompt(next, true);
                        }}
                        className={`px-2 py-0.5 rounded-md border text-[10.5px] transition cursor-pointer disabled:opacity-40 ${
                          added
                            ? 'animate-pop-spring bg-[#EFF6FF] border-[#BFDBFE] text-[#2563EB] font-medium'
                            : 'bg-white hover:bg-[#F4F4F5] border-[#E4E4E7] text-[#52525B] hover:text-[#111113]'
                        }`}
                        title={added ? `再次点击移除：${preset.text}` : preset.text}
                      >
                        {added ? `✓ ${preset.label}` : `+ ${preset.label}`}
                      </button>
                    );
                  })}
                  {onManageReviewPrompts && (
                    <button
                      type="button"
                      onClick={onManageReviewPrompts}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-dashed border-[#D4D4D8] text-[10.5px] text-[#71717A] hover:text-[#111113] hover:border-[#A1A1AA] transition cursor-pointer"
                      title="自定义、编辑或排序互审快捷指令"
                    >
                      <SlidersHorizontal className="w-2.5 h-2.5" />
                      <span>管理</span>
                    </button>
                  )}
                </div>
                {reviewCustomPrompt.trim() && (
                  <button
                    type="button"
                    disabled={startingReview || run.status === 'running'}
                    onClick={() => {
                      setReviewCustomPrompt('');
                      persistReviewPrompt('', true);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-[#71717A] hover:text-[#111113] cursor-pointer disabled:opacity-40 transition"
                    title="清空互审补充 Prompt"
                  >
                    <Eraser className="w-3 h-3" />
                    <span>清空</span>
                  </button>
                )}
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
                placeholder="可选：输入你希望 Reviewer 重点审查或 Coder 优先遵循的意见（例如：重点核查接口异常兜底、第 3 条建议先不改动、不要改某公共组件）..."
                className="w-full bg-white border border-[#E4E4E7] rounded-md px-3 py-2 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B] resize-y transition disabled:opacity-50"
              />
            </div>

            {/* Lightweight 1-Row Status & Action Strip */}
            {(crossSummary.sessionCount > 0 || isCrossRunning || Boolean(crossCheckpoint)) && (
              <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] overflow-hidden">
                {isCrossRunning && <div className="h-[2px] w-full jdix-live-filament" />}
                <div className="px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2 text-xs">
                    {isCrossRunning ? (
                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#EFF6FF] border border-[#BFDBFE] text-[#2563EB] text-[11px] font-medium">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        <span>{crossStreamingLabel || '双 AI 实时对话进行中...'}</span>
                      </span>
                    ) : crossCheckpoint ? (
                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-medium">
                        <RotateCcw className="w-3 h-3 text-amber-600" />
                        <span>
                          第 {crossCheckpoint.pass} 轮 ·{' '}
                          {crossCheckpoint.reviewScope === 'uncommitted' ? '仅未提交改动 · ' : ''}
                          {crossCheckpoint.stage === 'brief'
                            ? '主 AI 上下文交底'
                            : crossCheckpoint.stage === 'coder'
                              ? 'Coder 自动修复'
                              : 'Reviewer 只读审查'}{' '}
                          中断（可断点续跑）
                        </span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-[#111113] font-medium flex-wrap">
                        <ArrowLeftRight className="w-3.5 h-3.5 text-[#52525B]" />
                        <span>已完成 {crossSummary.sessionCount} 次交叉验证</span>
                        {crossSummary.latestReviewScope === 'uncommitted' && (
                          <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[10px] font-medium text-[#52525B]">
                            仅未提交改动
                          </span>
                        )}
                        {crossSummary.latestRound > 0 && (
                          <span className="text-[10.5px] font-mono text-[#71717A]">
                            (第 {crossSummary.latestRound} 轮)
                          </span>
                        )}
                        {crossSummary.latestVerdict === 'PASS' && !crossSummary.latestStaleVerdict && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10.5px] font-semibold">
                            <CheckCircle2 className="w-3 h-3" />
                            <span>PASS · 可提交</span>
                          </span>
                        )}
                        {crossSummary.latestStaleVerdict && (
                          <span
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10.5px] font-semibold"
                            title="Reviewer 审查期间代码又发生了新改动，结论仅针对旧快照，请重新复核"
                          >
                            <AlertTriangle className="w-3 h-3" />
                            <span>结论已过期 · 需复核</span>
                          </span>
                        )}
                        {crossSummary.latestVerdict === 'NEEDS_FIX' && !crossSummary.latestStaleVerdict && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10.5px] font-semibold">
                            <AlertTriangle className="w-3 h-3" />
                            <span>
                              {crossSummary.latestStagnated ? 'NEEDS_FIX · 分歧熔断' : 'NEEDS_FIX · 待处理'}
                            </span>
                          </span>
                        )}
                      </span>
                    )}
                    <span className="text-[11px] text-[#71717A] hidden sm:inline">
                      完整实时对话与结论可在「02 AI 规划与编码」中全屏查看
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {!isCrossRunning && crossCheckpoint && onResumeCrossReview && (
                      <button
                        type="button"
                        disabled={startingReview || run.status === 'running'}
                        onClick={async () => {
                          setStartingReview(true);
                          setFeedback(null);
                          try {
                            await onResumeCrossReview();
                            onGoToStream();
                          } catch (e) {
                            setFeedback({ type: 'err', text: e instanceof Error ? e.message : String(e) });
                          } finally {
                            setStartingReview(false);
                          }
                        }}
                        className="btn-primary px-2.5 py-1 text-[11px]"
                      >
                        {startingReview ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Play className="w-3 h-3 fill-current" />
                        )}
                        <span>断点续跑第 {crossCheckpoint.pass} 轮</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={onGoToStream}
                      className="group inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#111113] cursor-pointer transition"
                    >
                      <span>去执行流看完整对话</span>
                      <ArrowRight className="w-3 h-3 text-[#71717A] transition-transform duration-150 group-hover:translate-x-0.5" />
                    </button>

                    {crossSummary.latestReviewerMarkdown && (
                      <>
                        <button
                          type="button"
                          onClick={() => setShowReviewPreview((v) => !v)}
                          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-medium cursor-pointer transition ${
                            showReviewPreview
                              ? 'border-[#D4D4D8] bg-[#F4F4F5] text-[#111113]'
                              : 'border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[#52525B] hover:text-[#111113]'
                          }`}
                        >
                          <span>{showReviewPreview ? '收起结论' : '预览最新结论'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(crossSummary.latestReviewerMarkdown)
                              .then(() => {
                                setCopiedReview(true);
                                setTimeout(() => setCopiedReview(false), 1500);
                              })
                              .catch(() => {
                                setFeedback({ type: 'err', text: '浏览器剪贴板写入失败，请手动复制' });
                              });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#52525B] hover:text-[#111113] cursor-pointer transition"
                        >
                          {copiedReview ? (
                            <Check className="w-3 h-3 text-emerald-600 animate-pop-spring" />
                          ) : (
                            <Copy className="w-3 h-3 text-[#71717A]" />
                          )}
                          <span>{copiedReview ? '已复制' : '复制最新 Review'}</span>
                        </button>

                        {!isCrossRunning && (
                          <button
                            type="button"
                            disabled={sendingFix || run.status === 'running'}
                            onClick={() => void handleSendReviewFix()}
                            className="btn-secondary px-2.5 py-1 text-[11px]"
                            title={
                              reviewCustomPrompt.trim()
                                ? '将最新 Review 报告与上方补充 Prompt 一并发送给 Coder 修复'
                                : '将最新 Review 报告发送给 Coder 直接修复'
                            }
                          >
                            {sendingFix ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Send className="w-3 h-3" />
                            )}
                            <span>{sendingFix ? '发送中...' : '发回 Coder 修复'}</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
                {showReviewPreview && crossSummary.latestReviewerMarkdown && (
                  <div className="mx-3 mb-3 pt-3 border-t border-[#E4E4E7] max-h-72 overflow-y-auto rounded-lg bg-white px-4 py-3 border">
                    <MarkdownView
                      content={crossSummary.latestReviewerMarkdown}
                      runId={run.id}
                      onPreviewImg={setPreviewImg}
                    />
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Sub-step 4: Delivery Controls */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5">
            {/* Git Commit / Push / Local Merge */}
            <section className="rounded-xl border border-[#E4E4E7] bg-white p-5 space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[13.5px] font-semibold text-[#111113] tracking-[-0.01em]">
                  代码提交与合并
                </h3>
                <button
                  type="button"
                  disabled={Boolean(draftingTarget)}
                  onClick={() => void handleGenerateDraft('commit')}
                  title="根据当前 Git Diff 自动提炼 Commit Message 与 MR 标题"
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] disabled:opacity-50 disabled:cursor-not-allowed text-[#3F3F46] hover:text-[#111113] text-[11px] font-medium cursor-pointer transition shrink-0"
                >
                  {draftingTarget === 'commit' ? (
                    <Loader2 className="w-3 h-3 text-[#2563EB] animate-spin" />
                  ) : (
                    <Sparkles className="w-3 h-3 text-[#71717A]" />
                  )}
                  <span>{draftingTarget === 'commit' ? '生成 Commit 中...' : 'AI 生成 Commit'}</span>
                </button>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block text-[11px] font-medium text-[#52525B]">
                    Commit Message
                  </label>
                  {draftHint.commit && (
                    <span
                      className={`text-[11px] px-2 py-0.5 rounded border ${
                        draftHint.commit.isAi
                          ? 'text-emerald-700 bg-emerald-50 border-emerald-200/80'
                          : 'text-amber-700 bg-amber-50 border-amber-200/80'
                      }`}
                    >
                      {draftHint.commit.text}
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.target.value)}
                  className="w-full bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-3 py-1.5 text-xs font-mono text-[#111113] focus:outline-none focus:border-[#18181B] focus:bg-white transition"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={
                    Boolean(submitting) ||
                    !commitMsg.trim() ||
                    !run.worktree_path ||
                    run.status === 'running'
                  }
                  onClick={() => void handleCommitPush(false)}
                  className="btn-secondary px-3 py-1.5 text-xs"
                >
                  <CheckCircle2 className="w-3.5 h-3.5 text-[#71717A]" />
                  <span>{submitting === 'commit' ? '提交中（含钩子校验）...' : '仅本地 Commit'}</span>
                </button>
                <button
                  type="button"
                  disabled={
                    Boolean(submitting) ||
                    !commitMsg.trim() ||
                    !run.worktree_path ||
                    run.status === 'running'
                  }
                  onClick={() => void handleCommitPush(true)}
                  className="btn-primary px-3.5 py-1.5 text-xs"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>
                    {submitting === 'push'
                      ? '提交并推送中（含钩子校验）...'
                      : `Commit 并推送 ${run.branch_name}`}
                  </span>
                </button>
              </div>

              {commitResult && (
                <div
                  className={`animate-msg-enter rounded-lg border px-3 py-2 text-[11px] flex items-start justify-between gap-2 ${
                    commitResult.type === 'ok'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : 'border-rose-200 bg-rose-50 text-rose-700'
                  }`}
                >
                  <div className="flex items-start gap-2 min-w-0 flex-1">
                    {commitResult.type === 'ok' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-600" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-600" />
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
                    onClick={() => setCommitResult(null)}
                    className="p-0.5 rounded hover:bg-black/5 shrink-0 cursor-pointer transition"
                    title="关闭提示"
                    aria-label="关闭提示"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              )}

              {run.workspace_mode === 'direct' && (
                <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2 leading-relaxed">
                  当前为「主目录当前分支」直连模式，Commit / Push 会直接作用在{' '}
                  <code className="px-1.5 py-0.5 rounded bg-white text-amber-900 font-mono">
                    {run.branch_name}
                  </code>
                  ；提交后也可直接用下方功能将其合并到测试 / 发版流水线分支。
                </div>
              )}

              <div className="pt-3 border-t border-[#F0F0F2] space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-[11.5px] font-medium text-[#3F3F46] flex items-center gap-1.5">
                    <GitMerge className="w-3.5 h-3.5 text-[#71717A]" />
                    <span>合并到指定分支（支持触发测试 / 发版流水线）</span>
                  </div>
                  <button
                    type="button"
                    disabled={loadingBranches || !(repo?.id || run.repo_id)}
                    onClick={() => {
                      const rid = repo?.id || run.repo_id;
                      if (rid) void loadRepoBranches(rid, true);
                    }}
                    title="执行 git fetch --prune origin 刷新最新远程分支列表"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] disabled:opacity-45 cursor-pointer transition"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingBranches ? 'animate-spin text-[#2563EB]' : ''}`} />
                    <span>{loadingBranches ? '同步中...' : '刷新分支'}</span>
                  </button>
                </div>

                {/* Source Branch -> Target Branch */}
                <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.25fr)] items-end gap-2">
                  <div className="min-w-0">
                    <label className="block text-[10.5px] font-medium text-[#71717A] mb-1">
                      源分支
                    </label>
                    <select
                      value={effectiveSourceBranch}
                      onChange={(e) => {
                        const nextSrc = e.target.value;
                        setMergeSourceBranch(nextSrc);
                        setMergeResult(null);
                        if (nextSrc === mergeTargetBranch) {
                          const alt = recentMergeTargets.find(
                            (b) => b !== nextSrc && !isHardProtectedBranchName(b, repo?.protected_branches)
                          );
                          setMergeTargetBranch(alt || '');
                        }
                      }}
                      className="w-full bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-2.5 py-1.5 text-xs font-mono text-[#111113] focus:outline-none focus:border-[#18181B] focus:bg-white cursor-pointer transition"
                    >
                      {run.branch_name && (
                        <option value={run.branch_name}>
                          {run.branch_name}
                          {run.workspace_mode === 'direct' ? '（当前分支）' : '（本次运行）'}
                        </option>
                      )}
                      {run.base_branch && run.base_branch !== run.branch_name && (
                        <option value={run.base_branch}>
                          {run.base_branch}（基准分支）
                        </option>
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

                  <div className="hidden sm:flex items-center justify-center pb-2 text-[#71717A]">
                    <ArrowRight className="w-3.5 h-3.5" />
                  </div>

                  <div className="min-w-0 relative" ref={targetPickerRef}>
                    <label className="block text-[10.5px] font-medium text-[#71717A] mb-1">
                      目标分支（支持搜索或手动输入）
                    </label>
                    <div className="relative">
                      <input
                        type="text"
                        value={targetDropdownOpen ? targetQuery : mergeTargetBranch}
                        placeholder="选择或输入目标分支，如 develop / uat / release/..."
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
                        className="w-full bg-[#FAFAFA] border border-[#E4E4E7] rounded-md pl-2.5 pr-7 py-1.5 text-xs font-mono text-[#111113] focus:outline-none focus:border-[#18181B] focus:bg-white transition"
                      />
                      <button
                        type="button"
                        tabIndex={-1}
                        onClick={() => {
                          setTargetDropdownOpen((open) => {
                            if (!open) {
                              setTargetQuery(mergeTargetBranch);
                              setTargetSearching(false);
                            }
                            return !open;
                          });
                        }}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-[#71717A] hover:text-[#111113] cursor-pointer"
                        title="展开目标分支列表"
                      >
                        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${targetDropdownOpen ? 'rotate-180' : ''}`} />
                      </button>
                    </div>

                    {targetDropdownOpen && (
                      <div className="absolute left-0 right-0 bottom-full mb-1.5 rounded-xl border border-[#E4E4E7] bg-white shadow-xl z-30 overflow-hidden">
                        <div className="px-2.5 py-1.5 border-b border-[#F0F0F2] bg-[#FAFAFA] flex items-center gap-1.5 text-[11px] text-[#71717A]">
                          <Search className="w-3 h-3 shrink-0" />
                          <span>
                            {filteredTargetBranches.length > 0
                              ? `按最近提交排序，匹配 ${filteredTargetBranches.length} 个分支`
                              : '未匹配到已有分支（可点击「刷新分支」同步远程）'}
                          </span>
                        </div>
                        <div className="max-h-56 overflow-y-auto py-1">
                          {filteredTargetBranches.map((b) => {
                            const isSelected = b.name === mergeTargetBranch;
                            const isRecent = recentMergeTargets.includes(b.name);
                            return (
                              <button
                                key={b.name}
                                type="button"
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  setMergeTargetBranch(b.name);
                                  setTargetQuery(b.name);
                                  setTargetSearching(false);
                                  setTargetDropdownOpen(false);
                                  setMergeResult(null);
                                }}
                                className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 text-xs hover:bg-[#F4F4F5] cursor-pointer transition ${
                                  isSelected ? 'bg-[#F4F4F5] text-[#111113] font-medium' : 'text-[#27272A]'
                                }`}
                              >
                                <span className="font-mono truncate flex items-center gap-1.5">
                                  {isSelected ? (
                                    <Check className="w-3 h-3 text-[#2563EB] shrink-0" />
                                  ) : (
                                    <GitBranch className="w-3 h-3 text-[#71717A] shrink-0" />
                                  )}
                                  <span className="truncate">{b.name}</span>
                                </span>
                                <span className="flex items-center gap-1 shrink-0">
                                  {b.isBase && (
                                    <span className="px-1.5 py-0.5 rounded bg-[#EFF6FF] text-[#2563EB] text-[10px]">
                                      基准
                                    </span>
                                  )}
                                  {isRecent && !b.isBase && (
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px]">
                                      常用
                                    </span>
                                  )}
                                  {isReleaseBranchName(b.name, repo?.release_branches) && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200/70 text-[10px]">
                                      发布
                                    </span>
                                  )}
                                  {!b.hasLocal && b.hasRemote && (
                                    <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#71717A] text-[10px]">
                                      远程
                                    </span>
                                  )}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                        <div className="px-2.5 py-1.5 border-t border-[#F0F0F2] bg-[#FAFAFA] text-[10px] text-[#71717A]">
                          受保护分支规则：{repo?.protected_branches?.trim() || DEFAULT_PROTECTED_BRANCH_SPEC}（可在仓库设置中调整）
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Quick target branch buttons */}
                {quickTargetBranches.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10.5px] text-[#71717A]">快捷目标:</span>
                    {quickTargetBranches.map((branchName) => {
                      const active = effectiveTargetBranch === branchName;
                      const isRel = isReleaseBranchName(branchName, repo?.release_branches);
                      return (
                        <button
                          key={branchName}
                          type="button"
                          onClick={() => {
                            setMergeTargetBranch(branchName);
                            setTargetQuery(branchName);
                            setTargetDropdownOpen(false);
                            setMergeResult(null);
                          }}
                          className={`px-2 py-0.5 rounded-md text-[11px] font-mono border cursor-pointer transition ${
                            active
                              ? isRel
                                ? 'bg-amber-50 border-amber-300 text-amber-800 font-medium'
                                : 'bg-[#F4F4F5] border-[#D4D4D8] text-[#111113] font-semibold'
                              : 'bg-white border-[#E4E4E7] text-[#52525B] hover:border-[#D4D4D8] hover:text-[#111113]'
                          }`}
                        >
                          {branchName}
                        </button>
                      );
                    })}
                  </div>
                )}

                {branchRefreshNote && (
                  <div className="text-[11px] text-[#71717A]">{branchRefreshNote}</div>
                )}

                {selectedTargetIsHardProtected && (
                  <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2 flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>
                      硬护栏拦截：禁止一键本地合并到受保护主干/生产分支{' '}
                      <code className="font-mono font-semibold">{effectiveTargetBranch}</code>。
                    </span>
                  </div>
                )}

                {selectedTargetIsRelease && !selectedTargetIsHardProtected && (
                  <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 flex items-start gap-1.5 leading-relaxed">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                    <span>
                      <code className="font-mono font-semibold">{effectiveTargetBranch}</code>{' '}
                      属于发布分支，合并并推送后可能触发测试/发版流水线（点击后需二次确认；完成后主仓库会自动切回原分支）。
                    </span>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
                  <label className="inline-flex items-center gap-1.5 text-xs text-[#52525B] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pushBaseOnMerge}
                      onChange={(e) => setPushBaseOnMerge(e.target.checked)}
                      className="rounded border-[#D4D4D8] accent-[#18181B]"
                    />
                    <span>
                      合并后同步 push origin/{effectiveTargetBranch || '目标分支'}
                    </span>
                  </label>
                  <button
                    type="button"
                    disabled={
                      Boolean(submitting) ||
                      run.status === 'running' ||
                      !effectiveSourceBranch ||
                      !effectiveTargetBranch ||
                      effectiveSourceBranch === effectiveTargetBranch ||
                      selectedTargetIsHardProtected
                    }
                    onClick={() => void handleMergeLocal()}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium cursor-pointer transition ${
                      selectedTargetIsRelease && !selectedTargetIsHardProtected
                        ? 'bg-amber-50 hover:bg-amber-100 border-amber-300 text-amber-800'
                        : 'bg-emerald-50 hover:bg-emerald-100 border-emerald-200 text-emerald-700'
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

                {mergeResult && (
                  <div
                    className={`animate-msg-enter rounded-lg border px-3 py-2 text-[11px] flex items-center justify-between gap-2 flex-wrap ${
                      mergeResult.type === 'ok'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-rose-200 bg-rose-50 text-rose-700'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 min-w-0">
                      {mergeResult.type === 'ok' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-600" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                      )}
                      <span className="break-words">{mergeResult.text}</span>
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {mergeResult.type === 'ok' && mergeResult.canPromoteFromBase && (
                        <button
                          type="button"
                          onClick={handlePromoteFromBase}
                          className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100/60 font-medium cursor-pointer transition shrink-0"
                        >
                          <span>继续从 {run.base_branch} 合并到发版/测试分支</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setMergeResult(null)}
                        className="p-0.5 rounded hover:bg-black/5 cursor-pointer transition"
                        title="关闭提示"
                        aria-label="关闭提示"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {repo?.codeup_repo_id && (
                <div className="pt-3 border-t border-[#F0F0F2] space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11px] text-[#71717A]">
                      Codeup MR（{effectiveSourceBranch || run.branch_name} →{' '}
                      {effectiveTargetBranch && effectiveTargetBranch !== effectiveSourceBranch
                        ? effectiveTargetBranch
                        : run.base_branch}
                      ）
                    </span>
                    {run.mr_url && (
                      <a
                        href={run.mr_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-[#2563EB] hover:underline"
                      >
                        打开 MR <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={mrTitle}
                      onChange={(e) => setMrTitle(e.target.value)}
                      className="flex-1 bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-3 py-1.5 text-xs text-[#111113]"
                    />
                    <button
                      type="button"
                      disabled={Boolean(submitting) || run.status === 'running' || !mrTitle.trim()}
                      onClick={() => void handleCreateMr()}
                      className="btn-secondary px-3 py-1.5 text-xs shrink-0"
                    >
                      创建 MR
                    </button>
                  </div>
                  {mrResult && (
                    <div
                      className={`animate-msg-enter rounded-lg border px-3 py-2 text-[11px] flex items-center justify-between gap-2 flex-wrap ${
                        mrResult.type === 'ok'
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-rose-200 bg-rose-50 text-rose-700'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5 min-w-0 flex-wrap">
                        {mrResult.type === 'ok' ? (
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-600" />
                        ) : (
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                        )}
                        <span>{mrResult.text}</span>
                        {mrResult.webUrl && (
                          <a
                            href={mrResult.webUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[#2563EB] hover:underline font-medium"
                          >
                            打开 MR <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => setMrResult(null)}
                        className="p-0.5 rounded hover:bg-black/5 shrink-0 cursor-pointer transition"
                        title="关闭提示"
                        aria-label="关闭提示"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Yunxiao Comment & Status Writeback (hidden for read-only Testhub testcases) */}
            {!workitem.isTestcase && (
            <section className="rounded-xl border border-[#E4E4E7] bg-white p-5 space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[13.5px] font-semibold text-[#111113] tracking-[-0.01em]">
                  云效工作项回写（评论 + 状态流转）
                </h3>
                <button
                  type="button"
                  disabled={Boolean(draftingTarget) || workitem.isLocal}
                  onClick={() => void handleGenerateDraft('comment')}
                  title={
                    workitem.isLocal
                      ? '本地临时任务不支持云效评论回写'
                      : '根据当前代码改动与 AI 摘要自动生成云效工作项评论'
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] disabled:opacity-50 disabled:cursor-not-allowed text-[#3F3F46] hover:text-[#111113] text-[11px] font-medium cursor-pointer transition shrink-0"
                >
                  {draftingTarget === 'comment' ? (
                    <Loader2 className="w-3 h-3 text-[#2563EB] animate-spin" />
                  ) : (
                    <Sparkles className="w-3 h-3 text-[#71717A]" />
                  )}
                  <span>{draftingTarget === 'comment' ? '生成评论中...' : 'AI 生成评论'}</span>
                </button>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                  <div className="flex items-center gap-2">
                    <label className="block text-[11px] font-medium text-[#52525B]">
                      评论内容（Markdown）
                    </label>
                    {commentSynced && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10.5px] font-medium">
                        <Check className="w-3 h-3" />
                        <span>已发表</span>
                      </span>
                    )}
                    {run.mr_url && !commentBody.includes(run.mr_url) && (
                      <button
                        type="button"
                        onClick={() => {
                          setCommentBody((prev) =>
                            prev.trim() ? `${prev.trim()}\n\nMR 链接：${run.mr_url}` : `MR 链接：${run.mr_url}`
                          );
                          setCommentSynced(false);
                        }}
                        className="text-[10.5px] text-[#2563EB] hover:underline cursor-pointer"
                      >
                        + 附带 MR 链接
                      </button>
                    )}
                  </div>
                  {draftHint.comment && (
                    <span
                      className={`text-[11px] px-2 py-0.5 rounded border ${
                        draftHint.comment.isAi
                          ? 'text-emerald-700 bg-emerald-50 border-emerald-200/80'
                          : 'text-amber-700 bg-amber-50 border-amber-200/80'
                      }`}
                    >
                      {draftHint.comment.text}
                    </span>
                  )}
                </div>
                <textarea
                  value={commentBody}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setCommentBody(nextVal);
                    setCommentSynced(Boolean(lastPostedComment) && nextVal.trim() === lastPostedComment);
                  }}
                  rows={4}
                  className="w-full bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-3 py-2 text-xs text-[#111113] focus:outline-none focus:border-[#18181B] focus:bg-white resize-y transition"
                />
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-[#71717A]">同步修改状态：</span>
                  <select
                    value={nextStatusId}
                    onChange={(e) => setNextStatusId(e.target.value)}
                    disabled={workitem.isLocal || workitem.workflowStatuses.length === 0}
                    className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-2.5 py-1.5 text-xs text-[#111113] focus:outline-none focus:border-[#18181B] cursor-pointer"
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
                  disabled={Boolean(submitting) || workitem.isLocal}
                  onClick={() => void handleSyncYunxiao()}
                  className="btn-primary px-3.5 py-1.5 text-xs"
                >
                  <MessageSquarePlus className="w-3.5 h-3.5" />
                  <span>{submitting === 'yunxiao' ? '同步中...' : '回写到云效'}</span>
                </button>
              </div>
              {yunxiaoResult && (
                <div
                  className={`animate-msg-enter rounded-lg border px-3 py-2 text-[11px] flex items-center justify-between gap-2 ${
                    yunxiaoResult.type === 'ok'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : 'border-rose-200 bg-rose-50 text-rose-700'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    {yunxiaoResult.type === 'ok' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-600" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                    )}
                    <span className="break-words">{yunxiaoResult.text}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setYunxiaoResult(null)}
                    className="p-0.5 rounded hover:bg-black/5 shrink-0 cursor-pointer transition"
                    title="关闭提示"
                    aria-label="关闭提示"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              )}
            </section>
            )}
          </div>
        </div>
      </div>
      <ImageLightbox src={previewImg} onClose={() => setPreviewImg(null)} />
    </div>
  );
});
