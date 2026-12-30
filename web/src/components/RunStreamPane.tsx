import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowRight,
  Bot,
  Bug,
  CheckCircle2,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Code2,
  Copy,
  ExternalLink,
  FlaskConical,
  FolderGit2,
  FolderOpen,
  GitBranch,
  ImagePlus,
  ListPlus,
  Loader2,
  MessageSquare,
  Pencil,
  Play,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Square,
  TerminalSquare,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { copyTextSafe } from '../utils/clipboard';
import { readFileAsDataUrl } from '../utils/format';
import {
  createMobileScrollHideState,
  stepMobileScrollHide,
} from '../utils/mobileScrollHide';
import { confirmDialog } from './ConfirmDialogHost';
import { samePaneProps } from '../utils/runEvents';
import { ImageLightbox, type LightboxImageItem } from './LazyImageLightbox';
import {
  SCRATCH_REPO_ID,
  type CliInfo,
  type CrossReviewCheckpoint,
  type OpenWorktreeTarget,
  type PermissionMode,
  type QueuedFollowupItem,
  type RepoRecord,
  type RunBugRecord,
  type RunEventRecord,
  type RunEventsMeta,
  type RunMode,
  type RunnerModelsCatalog,
  type RunnerType,
  type RunRecord,
  type StreamDeltaState,
  type TestVerdict,
  type UploadedImage,
  type WorkitemDetail,
} from '../types';
import { MarkdownView, extractPreviewImagesFromMarkdown } from './MarkdownView';
import { PermissionSelect } from './PermissionSelect';
import { EventsTimelineList } from './stream/EventsTimelineList';
import {
  formatSilentDurationZh,
  RUN_STALL_WARN_MS,
  type StalledRunInfo,
} from '../utils/runStall';
import {
  clearRunComposerDraft,
  composerDraftsByRun,
  formatDuration,
  formatTok,
  parseMeta,
  parseUsage,
  permissionLabel,
  saveComposerDraft,
  type FollowupPayload,
} from './stream/streamHelpers';

export { clearRunComposerDraft };

interface RunStreamPaneProps {
  run: RunRecord | null;
  worktreeExists?: boolean;
  missingWorkspaceIds?: string[];
  loadingRun?: boolean;
  runLoadError?: string;
  onRetryLoadRun?: () => void;
  repo?: RepoRecord;
  events: RunEventRecord[];
  eventsMeta?: RunEventsMeta | null;
  loadingOlderEvents?: boolean;
  onLoadOlderEvents?: (all?: boolean) => Promise<void>;
  streamingDelta: StreamDeltaState | null;
  clis: CliInfo[];
  modelsCatalog: RunnerModelsCatalog | null;
  workitem?: WorkitemDetail | null;
  hasPendingContextSync?: boolean;
  hasPendingYunxiaoSync?: boolean;
  pendingYunxiaoSyncSummary?: string;
  crossCheckpoint?: CrossReviewCheckpoint | null;
  queuedFollowups?: QueuedFollowupItem[];
  onContinue: (payload: FollowupPayload) => Promise<void>;
  onEnqueue?: (payload: FollowupPayload) => Promise<void>;
  onSteer?: (payload: FollowupPayload) => Promise<void>;
  onRunQueuedNow?: (itemId: string) => Promise<void>;
  onRemoveQueued?: (itemId: string) => Promise<QueuedFollowupItem | null>;
  onClearQueue?: () => Promise<void>;
  onResumeCrossReview?: () => Promise<void>;
  onAcknowledgeIntegrity?: () => Promise<void>;
  onInterjectCrossReview?: (payload: {
    message: string;
    userImageFiles?: string[];
    interruptCurrent?: boolean;
  }) => Promise<{ mode: 'interrupted' | 'next_handoff' }>;
  onAbort: () => Promise<void>;
  onGoToDiff: () => void;
  onGoToContext?: () => void;
  onOpenNewRunModal?: () => void;
  onRecreateWorktree?: () => Promise<void>;
  onUpdateVerdict?: (runId: string, verdict: TestVerdict) => Promise<void>;
  onRetest?: (run: RunRecord) => Promise<void>;
  retestTargetEnvLabel?: string;
  onCreateBug?: (reportMarkdown?: string, reportEventSeq?: number) => void;
  runBugs?: RunBugRecord[];
  workitemBugs?: RunBugRecord[];
  stalledInfo?: StalledRunInfo;
  serverSyncDegraded?: boolean;
  visible?: boolean;
}

/**
 * Isolated floating bottom composer so typing, pasting, and vertical
 * drag-resizing NEVER trigger re-renders of the timeline events or MarkdownView cards above.
 */
const MAX_FOLLOWUP_IMAGES = 8;

const RunComposer = memo(function RunComposer({
  run,
  worktreeExists = true,
  missingWorkspaceIds = [],
  clis,
  modelsCatalog,
  wasCrossInterrupted,
  crossCheckpoint,
  hasPendingContextSync,
  hasPendingYunxiaoSync,
  pendingYunxiaoSyncSummary,
  queuedFollowups,
  onContinue,
  onEnqueue,
  onSteer,
  onRunQueuedNow,
  onRemoveQueued,
  onClearQueue,
  onResumeCrossReview,
  onAcknowledgeIntegrity,
  onInterjectCrossReview,
  onAbort,
  onRecreateWorktree,
  onAfterSend,
  onGoToDiff,
  onPreviewImage,
  mobileCollapsed = false,
  onFocusStateChange,
  onDraftStateChange,
  textareaRefExternal,
}: {
  run: RunRecord;
  worktreeExists?: boolean;
  missingWorkspaceIds?: string[];
  clis: CliInfo[];
  modelsCatalog: RunnerModelsCatalog | null;
  wasCrossInterrupted: boolean;
  crossCheckpoint: CrossReviewCheckpoint | null;
  hasPendingContextSync: boolean;
  hasPendingYunxiaoSync: boolean;
  pendingYunxiaoSyncSummary: string;
  queuedFollowups: QueuedFollowupItem[];
  onContinue: RunStreamPaneProps['onContinue'];
  onEnqueue?: RunStreamPaneProps['onEnqueue'];
  onSteer?: RunStreamPaneProps['onSteer'];
  onRunQueuedNow?: RunStreamPaneProps['onRunQueuedNow'];
  onRemoveQueued?: RunStreamPaneProps['onRemoveQueued'];
  onClearQueue?: RunStreamPaneProps['onClearQueue'];
  onResumeCrossReview?: () => Promise<void>;
  onAcknowledgeIntegrity?: () => Promise<void>;
  onInterjectCrossReview?: RunStreamPaneProps['onInterjectCrossReview'];
  onAbort: () => Promise<void>;
  onRecreateWorktree?: () => Promise<void>;
  onAfterSend: () => void;
  onGoToDiff: () => void;
  onPreviewImage?: (url: string) => void;
  mobileCollapsed?: boolean;
  onFocusStateChange?: (focused: boolean) => void;
  onDraftStateChange?: (hasDraft: boolean) => void;
  textareaRefExternal?: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const [followup, setFollowup] = useState(() => composerDraftsByRun.get(run.id)?.text || '');
  const [followupImages, setFollowupImages] = useState<UploadedImage[]>(
    () => composerDraftsByRun.get(run.id)?.images || []
  );
  const activeDraftRunIdRef = useRef<string>(run.id);
  const draftVersionRef = useRef(0);
  const latestDraftRef = useRef<{ text: string; images: UploadedImage[] }>({
    text: followup,
    images: followupImages,
  });
  if (activeDraftRunIdRef.current === run.id) {
    latestDraftRef.current = { text: followup, images: followupImages };
  }
  const [uploadingImgCount, setUploadingImgCount] = useState(0);
  const uploadingImg = uploadingImgCount > 0;
  const [nextMode, setNextMode] = useState<RunMode>(run.mode || 'execute');
  const [nextRunner, setNextRunner] = useState<RunnerType>(run.runner || 'agy');
  const [nextModel, setNextModel] = useState<string>(run.model || '');
  const [nextEffort, setNextEffort] = useState<string>(run.effort || '');
  const hasReadonlyWorkspace = (run.workspaces || []).some((w) => w.access === 'readonly');
  const normalizeComposerPerm = (p?: PermissionMode): PermissionMode => {
    const base = p || 'workspace';
    return base === 'full' && hasReadonlyWorkspace ? 'workspace' : base;
  };
  const [nextPerm, setNextPerm] = useState<PermissionMode>(() =>
    normalizeComposerPerm(run.permission_mode)
  );
  const [sending, setSending] = useState<
    'send' | 'queue' | 'steer' | 'interject' | 'interject_interrupt' | null
  >(null);
  const sendTokenRef = useRef(0);
  const actionTokenRef = useRef(0);
  const queueActionTokenRef = useRef(0);
  const [busyQueueId, setBusyQueueId] = useState<string | null>(null);
  const [aborting, setAborting] = useState(false);
  const [resumingCross, setResumingCross] = useState(false);
  const [recreatingWorktree, setRecreatingWorktree] = useState(false);
  const [err, setErr] = useState('');
  const [inputHeight, setInputHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('codeup_chatInputHeight'));
      if (Number.isFinite(saved) && saved >= 44 && saved <= 360) return saved;
    } catch {
      // ignore
    }
    return 56;
  });
  const [isResizingInput, setIsResizingInput] = useState(false);
  const [mobileConfigOpen, setMobileConfigOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const hasCurrentDraft = Boolean(followup.trim() || followupImages.length > 0);
  useEffect(() => {
    onDraftStateChange?.(hasCurrentDraft);
  }, [hasCurrentDraft, onDraftStateChange]);

  useEffect(() => {
    setMobileConfigOpen(false);
  }, [run.id]);

  // Isolate unsent follow-up drafts per run.id across run switches AND reset transient busy locks
  useEffect(() => {
    if (activeDraftRunIdRef.current !== run.id) {
      saveComposerDraft(activeDraftRunIdRef.current, latestDraftRef.current);
      activeDraftRunIdRef.current = run.id;
      sendTokenRef.current += 1;
      actionTokenRef.current += 1;
      queueActionTokenRef.current += 1;
      const saved = composerDraftsByRun.get(run.id);
      const nextText = saved?.text || '';
      const nextImages = saved?.images || [];
      latestDraftRef.current = { text: nextText, images: nextImages };
      setFollowup(nextText);
      setFollowupImages(nextImages);
      setSending(null);
      setBusyQueueId(null);
      setAborting(false);
      setResumingCross(false);
      setRecreatingWorktree(false);
      setErr('');
    }
  }, [run.id]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      saveComposerDraft(activeDraftRunIdRef.current, latestDraftRef.current);
    };
  }, []);

  const userTouchedConfigRef = useRef(false);
  useEffect(() => {
    userTouchedConfigRef.current = false;
    setNextMode(run.mode);
    setNextRunner(run.runner);
    setNextModel(run.model || '');
    setNextEffort(run.effort || '');
    setNextPerm(normalizeComposerPerm(run.permission_mode));
  }, [run.id]);

  useEffect(() => {
    if (userTouchedConfigRef.current) return;
    setNextMode(run.mode);
    setNextRunner(run.runner);
    setNextModel(run.model || '');
    setNextEffort(run.effort || '');
    setNextPerm(normalizeComposerPerm(run.permission_mode));
  }, [run.mode, run.runner, run.model, run.effort, run.permission_mode, hasReadonlyWorkspace]);

  useEffect(() => {
    try {
      localStorage.setItem('codeup_chatInputHeight', String(inputHeight));
    } catch {
      // ignore
    }
  }, [inputHeight]);

  const handleStartInputResize = (e: React.MouseEvent) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startY = e.clientY;
    const startH = inputHeight;
    setIsResizingInput(true);
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      const maxH = Math.min(280, Math.max(120, Math.floor(window.innerHeight * 0.32)));
      const next = Math.min(maxH, Math.max(44, startH + delta));
      setInputHeight(next);
    };
    const cleanup = () => {
      setIsResizingInput(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      window.removeEventListener('blur', cleanup);
      resizeCleanupRef.current = null;
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    window.addEventListener('blur', cleanup);
  };

  const runnerModels = modelsCatalog?.models?.[nextRunner] || [];
  const runnerDefaultModel = modelsCatalog?.defaults?.[nextRunner] || '';
  const selectedNextModelOption = useMemo(() => {
    if (nextModel) {
      return (
        runnerModels.find(
          (m) => m.id === nextModel || Object.values(m.variantMap || {}).includes(nextModel)
        ) || null
      );
    }
    if (!runnerDefaultModel) return runnerModels[0] || null;
    return (
      runnerModels.find(
        (m) =>
          m.id === runnerDefaultModel ||
          Object.values(m.variantMap || {}).includes(runnerDefaultModel)
      ) || null
    );
  }, [nextModel, runnerModels, runnerDefaultModel]);

  const runnerEfforts = useMemo(() => {
    if (selectedNextModelOption && Array.isArray(selectedNextModelOption.efforts)) {
      return selectedNextModelOption.efforts;
    }
    return modelsCatalog?.efforts?.[nextRunner] || [];
  }, [selectedNextModelOption, modelsCatalog, nextRunner]);

  useEffect(() => {
    if (nextEffort && runnerEfforts.length > 0 && !runnerEfforts.includes(nextEffort)) {
      setNextEffort('');
    }
  }, [nextEffort, runnerEfforts]);

  const isRunning = run.status === 'running';
  useEffect(() => {
    if (!isRunning) setAborting(false);
  }, [isRunning, run.id]);

  const handleAbort = async () => {
    if (aborting) return;
    const reqRunId = run.id;
    const myActionToken = ++actionTokenRef.current;
    setAborting(true);
    setErr('');
    try {
      await onAbort();
    } catch (e) {
      if (isMountedRef.current && activeDraftRunIdRef.current === reqRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (isMountedRef.current && actionTokenRef.current === myActionToken) {
        setAborting(false);
      }
    }
  };
  const willSwitchRunner = nextRunner !== run.runner;

  const activeCrossState = useMemo<CrossReviewCheckpoint | null>(() => {
    if (run.status !== 'running' || !run.cross_state?.trim()) return null;
    try {
      const parsed = JSON.parse(run.cross_state) as CrossReviewCheckpoint;
      return parsed && parsed.crossSessionId && parsed.status === 'running' ? parsed : null;
    } catch {
      return null;
    }
  }, [run.status, run.cross_state]);
  const isCrossReviewRunning = Boolean(activeCrossState);

  const handleInterjectCross = async (interruptCurrent: boolean) => {
    if (!onInterjectCrossReview || sending || busyQueueId) return;
    const text = followup.trim();
    const imgFiles = followupImages.map((i) => i.filename);
    if (!text && imgFiles.length === 0) return;
    if (imgFiles.length > MAX_FOLLOWUP_IMAGES) {
      setErr(`单次插话最多附带 ${MAX_FOLLOWUP_IMAGES} 张截图（当前 ${imgFiles.length} 张），请先移除多余截图后再发送。`);
      return;
    }
    const reqRunId = run.id;
    const sentVersion = draftVersionRef.current;
    const mySendToken = ++sendTokenRef.current;
    setSending(interruptCurrent ? 'interject_interrupt' : 'interject');
    setErr('');
    try {
      await onInterjectCrossReview({
        message: text || '请查看我附带的截图并按图调整。',
        userImageFiles: imgFiles,
        interruptCurrent,
      });
      if (activeDraftRunIdRef.current !== reqRunId || draftVersionRef.current === sentVersion) {
        clearComposerDraft(reqRunId);
      }
      if (activeDraftRunIdRef.current === reqRunId) {
        onAfterSend();
      }
    } catch (e) {
      if (activeDraftRunIdRef.current === reqRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (isMountedRef.current && sendTokenRef.current === mySendToken) {
        setSending(null);
      }
    }
  };

  const handleUploadFiles = async (files: File[]) => {
    const imgFiles = files.filter((f) => f.type.startsWith('image/'));
    if (imgFiles.length === 0) return;
    const targetRunId = run.id;
    const currentCount =
      activeDraftRunIdRef.current === targetRunId
        ? latestDraftRef.current.images.length
        : (composerDraftsByRun.get(targetRunId)?.images.length ?? 0);
    const remaining = Math.max(0, MAX_FOLLOWUP_IMAGES - currentCount);
    if (remaining === 0) {
      setErr(`单次追问最多附带 ${MAX_FOLLOWUP_IMAGES} 张截图，请先移除部分截图后再添加。`);
      return;
    }
    const acceptedFiles = imgFiles.slice(0, remaining);
    const overflowCount = imgFiles.length - acceptedFiles.length;
    setUploadingImgCount((c) => c + 1);
    setErr(
      overflowCount > 0
        ? `单次追问最多附带 ${MAX_FOLLOWUP_IMAGES} 张截图，已自动忽略超出的 ${overflowCount} 张。`
        : ''
    );
    const added: UploadedImage[] = [];
    try {
      for (const file of acceptedFiles) {
        const dataUrl = await readFileAsDataUrl(file);
        const res = await api.uploadImage(dataUrl, file.name);
        added.push(res.image);
      }
    } catch (e) {
      if (isMountedRef.current && activeDraftRunIdRef.current === targetRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (added.length > 0) {
        if (isMountedRef.current && activeDraftRunIdRef.current === targetRunId) {
          draftVersionRef.current += 1;
          setFollowupImages((prev) => {
            const combined = [...prev, ...added];
            if (combined.length > MAX_FOLLOWUP_IMAGES) {
              setErr(`当前已附带 ${combined.length} 张截图，超过单次 ${MAX_FOLLOWUP_IMAGES} 张上限，发送前请移除多余截图。`);
            }
            return combined;
          });
        } else {
          const prev = composerDraftsByRun.get(targetRunId) || { text: '', images: [] };
          saveComposerDraft(targetRunId, {
            text: prev.text,
            images: [...prev.images, ...added],
          });
        }
      }
      if (isMountedRef.current) {
        setUploadingImgCount((c) => Math.max(0, c - 1));
      }
    }
  };

  const buildCurrentPayload = (customMessage?: string, overrideMode?: RunMode): FollowupPayload | null => {
    const text = (customMessage ?? followup).trim();
    const imgFiles = customMessage ? [] : followupImages.map((i) => i.filename);
    if (!text && imgFiles.length === 0) return null;
    if (imgFiles.length > MAX_FOLLOWUP_IMAGES) {
      setErr(`单次追问最多附带 ${MAX_FOLLOWUP_IMAGES} 张截图（当前 ${imgFiles.length} 张），请先移除多余截图后再发送。`);
      return null;
    }
    return {
      message: text || '请查看我附带的截图并按图调整。',
      mode: overrideMode ?? nextMode,
      runner: nextRunner,
      model: nextModel,
      effort: nextEffort,
      permissionMode: normalizeComposerPerm(nextPerm),
      userImageFiles: imgFiles,
    };
  };

  const clearComposerDraft = (targetRunId: string) => {
    composerDraftsByRun.delete(targetRunId);
    if (activeDraftRunIdRef.current === targetRunId) {
      latestDraftRef.current = { text: '', images: [] };
      setFollowup('');
      setFollowupImages([]);
    }
  };

  const handleSendFollowup = async (customMessage?: string, overrideMode?: RunMode) => {
    if (sending || busyQueueId) return;
    const payload = buildCurrentPayload(customMessage, overrideMode);
    if (!payload) return;
    const reqRunId = run.id;
    const sentVersion = draftVersionRef.current;
    const mySendToken = ++sendTokenRef.current;
    setSending('send');
    setErr('');
    try {
      await onContinue(payload);
      if (activeDraftRunIdRef.current === reqRunId) {
        userTouchedConfigRef.current = false;
      }
      if (!customMessage && (activeDraftRunIdRef.current !== reqRunId || draftVersionRef.current === sentVersion)) {
        clearComposerDraft(reqRunId);
      }
      if (activeDraftRunIdRef.current === reqRunId) {
        onAfterSend();
      }
    } catch (e) {
      if (activeDraftRunIdRef.current === reqRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (isMountedRef.current && sendTokenRef.current === mySendToken) {
        setSending(null);
      }
    }
  };

  const handleQueueFollowup = async () => {
    if (sending || busyQueueId) return;
    const payload = buildCurrentPayload();
    if (!payload) return;
    const reqRunId = run.id;
    const sentVersion = draftVersionRef.current;
    const mySendToken = ++sendTokenRef.current;
    setSending('queue');
    setErr('');
    try {
      if (onEnqueue) {
        await onEnqueue(payload);
      } else {
        await onContinue(payload);
      }
      if (activeDraftRunIdRef.current !== reqRunId || draftVersionRef.current === sentVersion) {
        clearComposerDraft(reqRunId);
      }
    } catch (e) {
      if (activeDraftRunIdRef.current === reqRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (isMountedRef.current && sendTokenRef.current === mySendToken) {
        setSending(null);
      }
    }
  };

  const handleSteerNow = async () => {
    if (sending || busyQueueId) return;
    const payload = buildCurrentPayload();
    if (!payload) return;
    const reqRunId = run.id;
    const sentVersion = draftVersionRef.current;
    const mySendToken = ++sendTokenRef.current;
    setSending('steer');
    setErr('');
    try {
      if (onSteer) {
        await onSteer(payload);
      } else {
        await onContinue(payload);
      }
      if (activeDraftRunIdRef.current === reqRunId) {
        userTouchedConfigRef.current = false;
      }
      if (activeDraftRunIdRef.current !== reqRunId || draftVersionRef.current === sentVersion) {
        clearComposerDraft(reqRunId);
      }
      if (activeDraftRunIdRef.current === reqRunId) {
        onAfterSend();
      }
    } catch (e) {
      if (activeDraftRunIdRef.current === reqRunId) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (isMountedRef.current && sendTokenRef.current === mySendToken) {
        setSending(null);
      }
    }
  };

  const handleRunQueuedItemNow = async (itemId: string) => {
    if (!onRunQueuedNow || !run) return;
    const reqRunId = run.id;
    const myQueueToken = ++queueActionTokenRef.current;
    setBusyQueueId(itemId);
    setErr('');
    try {
      await onRunQueuedNow(itemId);
      if (
        isMountedRef.current &&
        activeDraftRunIdRef.current === reqRunId &&
        queueActionTokenRef.current === myQueueToken
      ) {
        onAfterSend();
      }
    } catch (e) {
      if (
        isMountedRef.current &&
        activeDraftRunIdRef.current === reqRunId &&
        queueActionTokenRef.current === myQueueToken
      ) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (isMountedRef.current && queueActionTokenRef.current === myQueueToken) {
        setBusyQueueId(null);
      }
    }
  };

  const handleEditQueuedItem = async (item: QueuedFollowupItem) => {
    if (!onRemoveQueued || !run) return;
    const reqRunId = run.id;
    const myQueueToken = ++queueActionTokenRef.current;
    setBusyQueueId(item.id);
    setErr('');
    try {
      const removed = await onRemoveQueued(item.id);
      if (!removed) return;
      if (!isMountedRef.current || activeDraftRunIdRef.current !== reqRunId) {
        // Run switched or composer unmounted while awaiting deletion: preserve removed item in original run's draft
        const existingDraft = composerDraftsByRun.get(reqRunId) || { text: '', images: [] };
        const mergedText = existingDraft.text.trim()
          ? `${removed.message}\n${existingDraft.text}`
          : removed.message;
        const seen = new Set(existingDraft.images.map((x) => x.filename));
        const restoredImgs: UploadedImage[] = [];
        for (const fn of removed.userImageFiles || []) {
          if (!fn || seen.has(fn)) continue;
          seen.add(fn);
          restoredImgs.push({
            filename: fn,
            name: fn,
            size: 0,
            url: `/api/uploads/${encodeURIComponent(fn)}`,
          });
        }
        saveComposerDraft(reqRunId, {
          text: mergedText,
          images: [...restoredImgs, ...existingDraft.images],
        });
        return;
      }
      // Always restore the already-removed queued message/images into the active run's draft so nothing is lost
      draftVersionRef.current += 1;
      setFollowup((prev) => (prev.trim() ? `${removed.message}\n${prev}` : removed.message));
      if (removed.userImageFiles && removed.userImageFiles.length > 0) {
        setFollowupImages((prev) => {
          const seen = new Set(prev.map((x) => x.filename));
          const restored: UploadedImage[] = [];
          for (const fn of removed.userImageFiles || []) {
            if (!fn || seen.has(fn)) continue;
            seen.add(fn);
            restored.push({
              filename: fn,
              name: fn,
              size: 0,
              url: `/api/uploads/${encodeURIComponent(fn)}`,
            });
          }
          return [...restored, ...prev];
        });
      }
      // Only overwrite composer config (mode/runner/model/effort/perm) when this action token is still current
      if (queueActionTokenRef.current === myQueueToken) {
        if (
          removed.mode ||
          removed.runner ||
          removed.model !== undefined ||
          removed.effort !== undefined ||
          removed.permissionMode
        ) {
          userTouchedConfigRef.current = true;
        }
        if (removed.mode) setNextMode(removed.mode);
        if (removed.runner) setNextRunner(removed.runner);
        if (removed.model !== undefined) setNextModel(removed.model);
        if (removed.effort !== undefined) setNextEffort(removed.effort);
        if (removed.permissionMode) setNextPerm(removed.permissionMode);
      }
    } catch (e) {
      if (
        isMountedRef.current &&
        activeDraftRunIdRef.current === reqRunId &&
        queueActionTokenRef.current === myQueueToken
      ) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (isMountedRef.current && queueActionTokenRef.current === myQueueToken) {
        setBusyQueueId(null);
      }
    }
  };

  const handleDeleteQueuedItem = async (itemId: string) => {
    if (!onRemoveQueued || !run) return;
    const reqRunId = run.id;
    const myQueueToken = ++queueActionTokenRef.current;
    setBusyQueueId(itemId);
    setErr('');
    try {
      await onRemoveQueued(itemId);
    } catch (e) {
      if (
        isMountedRef.current &&
        activeDraftRunIdRef.current === reqRunId &&
        queueActionTokenRef.current === myQueueToken
      ) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (isMountedRef.current && queueActionTokenRef.current === myQueueToken) {
        setBusyQueueId(null);
      }
    }
  };

  const effectiveNextDefaultEffort =
    selectedNextModelOption?.defaultEffort ||
    (runnerEfforts.length > 0 ? runnerEfforts[runnerEfforts.length - 1] : '');

  const boundWsForRecovery = run.workspaces || [];
  const missingIdSetForRecovery = new Set(missingWorkspaceIds);
  const writableWorktreeWsForRecovery = boundWsForRecovery.filter(
    (w) => w.access === 'write' && w.is_git && w.workspace_mode === 'worktree'
  );
  const writableDirectWsForRecovery = boundWsForRecovery.filter(
    (w) => w.access === 'write' && w.workspace_mode === 'direct'
  );
  const missingWorktreeWs = writableWorktreeWsForRecovery.filter(
    (w) => !w.worktree_path || missingIdSetForRecovery.has(w.id)
  );
  const missingDirectWs = writableDirectWsForRecovery.filter(
    (w) => !w.worktree_path || missingIdSetForRecovery.has(w.id)
  );
  const missingLegacyWorktree =
    boundWsForRecovery.length === 0 &&
    run.workspace_mode !== 'direct' &&
    (!run.worktree_path || worktreeExists === false);
  const missingLegacyDirect =
    boundWsForRecovery.length === 0 &&
    run.workspace_mode === 'direct' &&
    (!run.worktree_path || worktreeExists === false);
  const neverInitializedFailed =
    run.status === 'failed' &&
    !run.summary &&
    !run.session_id &&
    !run.branch_name &&
    boundWsForRecovery.every((w) => !w.branch_name);
  const canShowRecreate =
    !isRunning &&
    Boolean(onRecreateWorktree) &&
    !neverInitializedFailed &&
    (missingWorktreeWs.length > 0 || missingLegacyWorktree);
  const showMissingDirectNotice =
    !isRunning && (missingDirectWs.length > 0 || missingLegacyDirect);

  return (
    <div
      data-testid="run-composer-container"
      onFocusCapture={() => onFocusStateChange?.(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          onFocusStateChange?.(false);
        }
      }}
      className={`${
        mobileCollapsed ? 'hidden md:block' : 'block'
      } px-2.5 md:px-6 pt-2 pb-[max(0.625rem,env(safe-area-inset-bottom))] md:pb-3.5 shrink-0`}
      style={{ backgroundColor: 'var(--surface-editor)' }}
    >
      <div className="max-w-[960px] mx-auto w-full space-y-2">
        {!isRunning && run.mode === 'plan' && run.status === 'waiting_review' && run.worktree_path && worktreeExists !== false && (() => {
          const isTestcaseRun = run.workitem_id.startsWith('tc:');
          const isScratchSandboxRun = run.repo_id === SCRATCH_REPO_ID;
          const isTestExecRun = isTestcaseRun || isScratchSandboxRun;
          const isNonGitExec =
            isScratchSandboxRun ||
            (run.workspace_mode === 'direct' && !run.branch_name);
          return (
            <div className="flex items-center justify-between gap-2.5 md:gap-3 flex-wrap rounded-xl border border-[#BFDBFE] bg-[#EFF6FF] px-3 md:px-4 py-2.5">
              <div className="text-xs text-[#111113]">
                {isTestcaseRun
                  ? '用例分析已完成！点击即可切换为「AI 实测」按前置条件与步骤执行验证并截图留证。'
                  : isScratchSandboxRun
                    ? '测试分析已完成！点击即可切换为「独立沙盒实测」执行验证、复现问题并截图留证。'
                    : isNonGitExec
                      ? '方案已生成！认可上方方案即可一键切换为「目录执行」继续处理当前本地目录。'
                      : run.workspace_mode === 'direct'
                        ? '方案已生成！认可上方方案即可一键切换为「编码执行」在主目录当前分支直接写代码。'
                        : '方案已生成！认可上方方案即可一键切换为「编码执行」在当前隔离分支直接写代码。'}
              </div>
              <button
                type="button"
                disabled={Boolean(sending)}
                onClick={() =>
                  void handleSendFollowup(
                    isTestExecRun
                      ? '分析确认，请按上述测试方案与步骤执行真实浏览器/接口实测并截图留证，最后给出明确的通过/失败/阻塞结论。'
                      : '方案确认，请严格按照上方规划直接完成代码修改并执行必要校验。',
                    'execute'
                  )
                }
                className="btn-primary px-3.5 py-1.5 text-xs shrink-0"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>
                  {isTestExecRun
                    ? '开始 AI 实测'
                    : isNonGitExec
                      ? '确认方案 → 开始执行'
                      : '确认方案 → 开始编码'}
                </span>
              </button>
            </div>
          );
        })()}

        {(() => {
          if (!canShowRecreate && !showMissingDirectNotice) {
            return null;
          }
          const missingWorktreeNames = missingWorktreeWs
            .map((w) => w.repo_name)
            .filter(Boolean);
          const missingDirectNames = missingDirectWs
            .map((w) => w.repo_name || w.source_path)
            .filter(Boolean);
          return (
            <div className="space-y-2">
              {showMissingDirectNotice && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                  <span>
                    {missingDirectNames.length > 0
                      ? `直连/普通工作目录「${missingDirectNames.join('、')}」当前在磁盘上不存在或已被移动，请恢复原路径或在「设置 → 本地项目」核对后再继续。`
                      : '当前直连工作目录在磁盘上不存在或已被移动，请检查本地项目路径后重试。'}
                  </span>
                </div>
              )}
              {canShowRecreate && (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-[#BFDBFE] bg-[#EFF6FF] px-4 py-2.5 flex-wrap">
                  <div className="text-xs text-[#111113] min-w-0">
                    {missingWorktreeNames.length > 0 ? (
                      <>
                        工作区「{missingWorktreeNames.join('、')}」的隔离 Worktree 已清理或移除，当前完整历史对话上下文仍保留；可一键重建 Worktree 继续追问或返工。
                      </>
                    ) : (
                      <>
                        {worktreeExists === false
                          ? '检测到该会话有隔离 Worktree 目录已从磁盘移除，当前完整历史对话上下文仍保留；可基于最新 '
                          : '隔离 Worktree 已清理，当前完整历史对话上下文仍保留；可基于最新 '}
                        <span className="font-mono font-medium">{run.base_branch || 'develop'}</span>{' '}
                        一键重建 Worktree 继续追问或返工。
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={recreatingWorktree || Boolean(sending)}
                    onClick={async () => {
                      const reqRunId = run.id;
                      const myActionToken = ++actionTokenRef.current;
                      setRecreatingWorktree(true);
                      setErr('');
                      try {
                        await onRecreateWorktree!();
                        if (activeDraftRunIdRef.current === reqRunId) {
                          onAfterSend();
                        }
                      } catch (e) {
                        if (activeDraftRunIdRef.current === reqRunId) {
                          setErr(e instanceof Error ? e.message : String(e));
                        }
                      } finally {
                        if (isMountedRef.current && actionTokenRef.current === myActionToken) {
                          setRecreatingWorktree(false);
                        }
                      }
                    }}
                    className="btn-primary px-3.5 py-1.5 text-xs shrink-0"
                  >
                    {recreatingWorktree ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <GitBranch className="w-3.5 h-3.5" />
                    )}
                    <span>{recreatingWorktree ? '正在重建 Worktree...' : '重建 Worktree 继续此会话'}</span>
                  </button>
                </div>
              )}
            </div>
          );
        })()}

        {!isRunning && run.status === 'failed' && run.error_message && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div className="min-w-0 whitespace-pre-wrap break-words leading-relaxed max-h-28 overflow-y-auto">
              <span className="font-semibold">执行失败原因：</span>
              {run.error_message}
            </div>
          </div>
        )}

        {!isRunning && (() => {
          const writableGitWs = (run.workspaces || []).filter(
            (w) => w.access === 'write' && w.is_git
          );
          const hasAllWritableGitForCross =
            run.workspaces && run.workspaces.length > 0
              ? writableGitWs.length > 0 &&
                writableGitWs.every(
                  (w) =>
                    Boolean(
                      w.workspace_mode === 'worktree'
                        ? w.worktree_path
                        : w.worktree_path || w.source_path
                    ) && !missingWorkspaceIds.includes(w.id)
                )
              : Boolean(run.worktree_path) && worktreeExists !== false;
          const canShowCrossCheckpointBanner =
            Boolean(crossCheckpoint) &&
            (Boolean(crossCheckpoint?.integrityViolation) || Boolean(onResumeCrossReview));
          const hasUsableWorkspaceForRetry =
            run.repo_id === SCRATCH_REPO_ID ||
            (run.workspaces && run.workspaces.length > 0
              ? run.workspaces.some(
                  (w) =>
                    w.access === 'write' &&
                    Boolean(
                      w.workspace_mode === 'worktree' ? w.worktree_path : w.worktree_path || w.source_path
                    ) &&
                    !missingWorkspaceIds.includes(w.id)
                )
              : Boolean(run.worktree_path) && worktreeExists !== false);
          const canShowFailedOrAbortedBanner =
            !crossCheckpoint &&
            (run.status === 'failed' || run.status === 'aborted') &&
            (wasCrossInterrupted || hasUsableWorkspaceForRetry);
          if (!canShowCrossCheckpointBanner && !canShowFailedOrAbortedBanner) return null;
          return (
          <div
            className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-2.5 flex-wrap ${
              crossCheckpoint?.integrityViolation
                ? 'border-rose-200 bg-rose-50'
                : 'border-amber-200 bg-amber-50'
            }`}
          >
            {crossCheckpoint?.integrityViolation ? (
              <>
                <div className="text-xs text-rose-950 min-w-0">
                  <span className="font-semibold">
                    {crossCheckpoint.integrityStatus === 'pending'
                      ? `双 AI 互审在第 ${crossCheckpoint.pass} 轮实测核验完成前异常中断（已禁止自动续跑）`
                      : `双 AI 互审在第 ${crossCheckpoint.pass} 轮触发工作区只读护栏拦截（已禁止自动续跑）`}
                  </span>
                  <span className="text-rose-800/90">
                    {crossCheckpoint.integrityStatus === 'pending'
                      ? '（无法确认受保护目录是否发生变更，已保留工作区现场并暂停续跑，请先人工核查后再解除拦截）。'
                      : '（检测到受保护目录发生变更，已保留工作区现场未自动还原，请先人工核查代码改动后再解除拦截）。'}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {onAcknowledgeIntegrity && (
                    <button
                      type="button"
                      disabled={resumingCross || Boolean(sending)}
                      onClick={async () => {
                        const ok = await confirmDialog({
                          title: '确认解除完整性护栏拦截？',
                          message:
                            '解除后不会自动还原任何文件，仅清除安全拦截状态，允许继续普通追问或重新发起互审。请确认已人工核查当前工作区改动。',
                          confirmLabel: '我已核查，解除拦截',
                          cancelLabel: '再核查一下',
                          tone: 'warning',
                        });
                        if (!ok) return;
                        const reqRunId = run.id;
                        const myActionToken = ++actionTokenRef.current;
                        setResumingCross(true);
                        setErr('');
                        try {
                          await onAcknowledgeIntegrity();
                        } catch (e) {
                          if (activeDraftRunIdRef.current === reqRunId) {
                            setErr(e instanceof Error ? e.message : String(e));
                          }
                        } finally {
                          if (isMountedRef.current && actionTokenRef.current === myActionToken) {
                            setResumingCross(false);
                          }
                        }
                      }}
                      className="btn-secondary px-3 py-1.5 text-xs shrink-0"
                    >
                      <span>已核查，解除拦截</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onGoToDiff}
                    className="btn-secondary px-3 py-1.5 text-xs shrink-0"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5" />
                    <span>去审阅页核查 / 重配</span>
                  </button>
                </div>
              </>
            ) : crossCheckpoint && onResumeCrossReview ? (
              <>
                <div className="text-xs text-amber-950 min-w-0">
                  <span className="font-semibold">
                    双 AI 互审在「第 {crossCheckpoint.pass} 轮 ·{' '}
                    {crossCheckpoint.reviewScope === 'uncommitted' ? '仅未提交改动 · ' : ''}
                    {crossCheckpoint.stage === 'brief'
                      ? '主 AI 上下文交底'
                      : crossCheckpoint.stage === 'coder'
                        ? 'Coder 自动修复'
                        : crossCheckpoint.reviewExecutionMode === 'verify'
                          ? 'Reviewer 实测审查'
                          : 'Reviewer 只读审查'}
                    」处中断
                  </span>
                  <span className="text-amber-800/90">
                    {hasAllWritableGitForCross
                      ? '（已保留代码改动与双方会话，续跑将自动衔接后续复核轮次）。'
                      : '（部分可写工作区目录已缺失，请先在上方重建缺失的 Worktree 后再续跑）。'}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {hasAllWritableGitForCross && (
                  <button
                    type="button"
                    disabled={resumingCross || Boolean(sending)}
                    onClick={async () => {
                      const reqRunId = run.id;
                      const myActionToken = ++actionTokenRef.current;
                      setResumingCross(true);
                      setErr('');
                      try {
                        await onResumeCrossReview();
                        if (activeDraftRunIdRef.current === reqRunId) {
                          onAfterSend();
                        }
                      } catch (e) {
                        if (activeDraftRunIdRef.current === reqRunId) {
                          setErr(e instanceof Error ? e.message : String(e));
                        }
                      } finally {
                        if (isMountedRef.current && actionTokenRef.current === myActionToken) {
                          setResumingCross(false);
                        }
                      }
                    }}
                    className="btn-primary px-3 py-1.5 text-xs shrink-0"
                  >
                    {resumingCross ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Play className="w-3.5 h-3.5 fill-current" />
                    )}
                    <span>{resumingCross ? '续跑中...' : '一键断点续跑'}</span>
                  </button>
                  )}
                  <button
                    type="button"
                    onClick={onGoToDiff}
                    className="btn-secondary px-3 py-1.5 text-xs shrink-0"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5" />
                    <span>去审阅页重配</span>
                  </button>
                </div>
              </>
            ) : wasCrossInterrupted ? (
              <>
                <div className="text-xs text-amber-900">
                  双 AI 交叉验证被中断（已保留全部代码改动与互审配置），可一键前往「03 审阅与交付」重跑互审，或在下方直接给 Coder 发追问。
                </div>
                <button
                  type="button"
                  onClick={onGoToDiff}
                  className="btn-secondary px-3 py-1.5 text-xs shrink-0"
                >
                  <ArrowLeftRight className="w-3.5 h-3.5" />
                  <span>去审阅页重跑互审</span>
                </button>
              </>
            ) : (
              <>
                <div className="text-xs text-amber-900">
                  本轮执行未完成，可直接一键重试（保留现有
                  {run.repo_id === SCRATCH_REPO_ID
                    ? '独立测试沙盒'
                    : run.workspace_mode === 'direct'
                      ? '主目录当前分支'
                      : '隔离 Worktree'}
                  、截图与附件上下文）。
                </div>
                <button
                  type="button"
                  disabled={Boolean(sending)}
                  onClick={() => {
                    const isTestRetry =
                      run.workitem_id.startsWith('tc:') || run.repo_id === SCRATCH_REPO_ID;
                    void handleSendFollowup(
                      nextMode === 'plan'
                        ? isTestRetry
                          ? '请继续完成上一步未完成的测试分析与检查点梳理（Markdown 格式）。'
                          : '请继续完成上一步未完成的只读分析，并输出完整清晰的技术方案（Markdown 格式）。'
                        : isTestRetry
                          ? '请继续完成上一步未完成的实测验证并截图留证，最后给出明确的通过/失败/阻塞结论。'
                          : '请继续完成上一步未完成的代码修改并进行校验。',
                      nextMode
                    );
                  }}
                  className="btn-secondary px-3 py-1.5 text-xs shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>一键重试本轮</span>
                </button>
              </>
            )}
          </div>
          );
        })()}

        {((!isCrossReviewRunning && willSwitchRunner) ||
          hasPendingContextSync ||
          hasPendingYunxiaoSync) && (
          <div className="flex items-center gap-2 flex-wrap">
            {hasPendingYunxiaoSync && (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#EFF6FF] border border-[#BFDBFE] text-[11px] text-[#1D4ED8]">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)]" />
                <span>
                  检测到云效原单有新更新
                  {pendingYunxiaoSyncSummary ? `（${pendingYunxiaoSyncSummary}）` : ''}，下轮追问将自动同步给 AI
                </span>
              </div>
            )}
            {hasPendingContextSync && (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-800">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                <span>检测到「01 需求与补充」有新修改，下轮追问将自动同步给 AI</span>
              </div>
            )}
            {!isCrossReviewRunning && willSwitchRunner && (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#F4F4F5] border border-[#E4E4E7] text-[11px] text-[#3F3F46]">
                <SlidersHorizontal className="w-3 h-3 text-[#71717A]" />
                <span>
                  下轮将切换至 {nextRunner.toUpperCase()}（自动交接任务上下文）
                </span>
              </div>
            )}
          </div>
        )}

        {/* Crisp Floating Composer Card */}
        <div
          className="relative rounded-xl focus-within:ring-2 focus-within:ring-[var(--accent)]/20 transition"
          style={{
            backgroundColor: 'var(--surface-raised)',
            border: '1px solid var(--line)',
            boxShadow: '0 4px 16px -4px var(--shadow-composer)',
          }}
        >
          {/* Subtle top drag-resize bar (desktop only; double-click to reset) */}
          <div
            onMouseDown={handleStartInputResize}
            onDoubleClick={() => setInputHeight(56)}
            title="上下拖动调整输入框高度（双击恢复默认 2 行）"
            className="hidden md:flex group absolute -top-1.5 left-12 right-12 h-3 cursor-row-resize z-20 items-center justify-center"
          >
            <div
              className={`w-10 h-1 rounded-full transition-colors ${
                isResizingInput
                  ? 'bg-[var(--accent)]'
                  : 'bg-[#D4D4D8] group-hover:bg-[#A1A1AA]'
              }`}
            />
          </div>

          {/* Active Cross-Review Interjection Banner */}
          {isCrossReviewRunning && activeCrossState && (
            <div className="rounded-t-xl border-b border-[#BFDBFE] bg-[#EFF6FF]/80 px-3.5 py-1.5 flex items-center justify-between gap-2 flex-wrap text-[11px]">
              <span className="inline-flex items-center gap-1.5 text-[#111113] font-medium">
                <ArrowLeftRight className="w-3 h-3 text-[#2563EB] shrink-0" />
                <span>
                  双 AI 互审中（第 {activeCrossState.pass || 1} 轮 ·{' '}
                  {activeCrossState.stage === 'brief'
                    ? '主 AI 上下文交底'
                    : activeCrossState.stage === 'coder'
                      ? 'Coder 修复中'
                      : activeCrossState.reviewExecutionMode === 'verify'
                        ? 'Reviewer 实测审查中'
                        : 'Reviewer 只读审查中'}
                  ）· 插话将作为最高优先级人工裁决注入互审
                </span>
              </span>
              {(() => {
                const list = activeCrossState.userInterjections || [];
                if (list.length === 0) return null;
                const pendingCount = list.filter(
                  (item) => !item.deliveredToReviewer && !item.deliveredToCoder
                ).length;
                return (
                  <span className="px-1.5 py-0.5 rounded bg-white border border-[#BFDBFE] text-[#2563EB] font-medium text-[10.5px] shrink-0">
                    {pendingCount > 0
                      ? `已插话 ${list.length} 条（${pendingCount} 条等待下一棒生效）`
                      : `已注入 ${list.length} 条人工裁决`}
                  </span>
                );
              })()}
            </div>
          )}

          {/* Pending Follow-up Queue Tray */}
          {queuedFollowups.length > 0 && (
            <div
              className={`rounded-t-xl border-b px-3.5 py-2 space-y-1.5 ${
                isRunning
                  ? 'bg-[#FAFAFA] border-[#E4E4E7]'
                  : 'bg-amber-50/75 border-amber-200/80'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span
                  className={`inline-flex items-center gap-1.5 font-medium ${
                    isRunning ? 'text-[#111113]' : 'text-amber-900'
                  }`}
                >
                  <Clock className={`w-3 h-3 ${isRunning ? 'text-[#2563EB]' : 'text-amber-600'}`} />
                  <span>
                    {isRunning
                      ? `待发送队列 (${queuedFollowups.length}) · 本轮完成后自动按序执行`
                      : `待发送队列已暂停 (${queuedFollowups.length}) · 可点「立即执行」继续或清空`}
                  </span>
                </span>
                {onClearQueue && (
                  <button
                    type="button"
                    disabled={Boolean(busyQueueId || sending)}
                    onClick={() => void onClearQueue()}
                    className="text-[11px] text-[#71717A] hover:text-rose-600 cursor-pointer disabled:opacity-40 transition"
                  >
                    清空
                  </button>
                )}
              </div>

              <div className="space-y-1 max-h-32 overflow-y-auto">
                {queuedFollowups.map((item, idx) => {
                  const isBusy = busyQueueId === item.id;
                  return (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[#E4E4E7] bg-white px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#52525B] font-mono text-[10px] font-semibold shrink-0">
                          #{idx + 1}
                        </span>
                        <span
                          className="text-[#27272A] truncate text-[11.5px]"
                          title={item.message}
                        >
                          {item.message}
                        </span>
                        {item.mode && item.mode !== run.mode && (
                          <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#52525B] text-[10px] shrink-0">
                            {item.mode === 'plan' ? '只读规划' : '编码执行'}
                          </span>
                        )}
                        {item.runner && item.runner !== run.runner && (
                          <span className="px-1.5 py-0.5 rounded bg-[#EFF6FF] text-[#2563EB] text-[10px] font-mono shrink-0">
                            {item.runner.toUpperCase()}
                          </span>
                        )}
                        {item.userImageFiles && item.userImageFiles.length > 0 && (
                          <div className="inline-flex items-center gap-1 shrink-0">
                            {item.userImageFiles.slice(0, 3).map((fn) => {
                              const url = `/api/uploads/${encodeURIComponent(fn)}`;
                              return (
                                <button
                                  key={fn}
                                  type="button"
                                  onClick={() => onPreviewImage?.(url)}
                                  className="rounded border border-[#E4E4E7] hover:border-[#18181B] overflow-hidden cursor-zoom-in transition"
                                  title="点击查看大图"
                                >
                                  <img
                                    src={url}
                                    alt={fn}
                                    className="h-5 w-7 object-cover bg-white"
                                  />
                                </button>
                              );
                            })}
                            {item.userImageFiles.length > 3 && (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px]">
                                +{item.userImageFiles.length - 3}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={Boolean(busyQueueId || sending)}
                          onClick={() => void handleRunQueuedItemNow(item.id)}
                          title={
                            isRunning
                              ? '安全中止当前轮并立即插队执行此条追问'
                              : '立即执行此条追问'
                          }
                          className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-md border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-800 text-[10.5px] font-medium cursor-pointer disabled:opacity-40 transition"
                        >
                          {isBusy ? (
                            <Loader2 className="w-2.5 h-2.5 animate-spin" />
                          ) : (
                            <Zap className="w-2.5 h-2.5" />
                          )}
                          <span>立即执行</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyQueueId || sending)}
                          onClick={() => void handleEditQueuedItem(item)}
                          title="移回输入框修改"
                          className="p-1 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer disabled:opacity-40 transition"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyQueueId || sending)}
                          onClick={() => void handleDeleteQueuedItem(item.id)}
                          title="移出队列"
                          className="p-1 rounded-md text-[#71717A] hover:text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-40 transition"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {followupImages.length > 0 && (
            <div className="flex flex-wrap gap-2 px-4 pt-3">
              {followupImages.map((img) => (
                <div
                  key={img.filename}
                  className="relative rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-0.5"
                >
                  <button
                    type="button"
                    onClick={() => onPreviewImage?.(img.url)}
                    className="block rounded-md overflow-hidden cursor-zoom-in"
                    title={`点击查看大图 (${img.name})`}
                  >
                    <img
                      src={img.url}
                      alt={img.name}
                      className="h-12 w-16 object-cover rounded-md bg-white hover:opacity-90 transition"
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      draftVersionRef.current += 1;
                      setFollowupImages((prev) => prev.filter((x) => x.filename !== img.filename));
                      void api.deleteUploadedImage(img.filename).catch(() => {});
                    }}
                    className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-[#18181B] text-white hover:bg-rose-600 flex items-center justify-center cursor-pointer transition"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRefExternal}
            value={followup}
            rows={2}
            style={{ height: `${inputHeight}px`, maxHeight: '32vh' }}
            disabled={Boolean(sending) || !run.worktree_path || worktreeExists === false}
            onChange={(e) => {
              draftVersionRef.current += 1;
              setFollowup(e.target.value);
            }}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items || []);
              const files: File[] = [];
              for (const it of items) {
                if (it.type.startsWith('image/')) {
                  const f = it.getAsFile();
                  if (f) files.push(f);
                }
              }
              if (files.length > 0) {
                e.preventDefault();
                void handleUploadFiles(files);
              }
            }}
            onKeyDown={(e) => {
              const isCoarseTouch =
                typeof window !== 'undefined' &&
                typeof window.matchMedia === 'function' &&
                window.matchMedia('(pointer: coarse)').matches;
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                (!isCoarseTouch || e.ctrlKey || e.metaKey)
              ) {
                e.preventDefault();
                if (uploadingImg || Boolean(busyQueueId) || Boolean(sending)) return;
                if (isCrossReviewRunning && onInterjectCrossReview) {
                  void handleInterjectCross(Boolean(e.ctrlKey || e.metaKey));
                } else if (isRunning) {
                  if (e.ctrlKey || e.metaKey) {
                    void handleSteerNow();
                  } else {
                    void handleQueueFollowup();
                  }
                } else {
                  void handleSendFollowup();
                }
              }
            }}
            placeholder={
              !run.worktree_path || worktreeExists === false
                ? isRunning
                  ? '正在准备工作目录并启动 AI 会话，就绪后可随时输入追问或点击右下角「中止」...'
                  : neverInitializedFailed
                    ? '该任务初始化失败（未生成工作目录），请返回「任务简报 / 用例简报」调整配置后重新启动'
                    : canShowRecreate
                      ? '该任务 Worktree 已清理或不存在，可点击上方「重建 Worktree 继续此会话」保留上下文继续，或右上角新建会话'
                      : showMissingDirectNotice
                        ? '直连/普通工作目录在磁盘上不存在或已被移动，请恢复本地路径或在「设置 → 本地项目」核对后再继续'
                        : '该任务工作目录已清理或不存在，请点击右上角新建会话'
                : isCrossReviewRunning
                  ? '双 AI 互审中：随时输入指导意见或人工裁决（Enter 下一棒注入继续互审 · Ctrl+Enter 打断当前棒并继续互审 · Shift+Enter 换行）...'
                  : isRunning
                    ? 'AI 正在回复中：可随时输入追问（Enter 加入排队 · Ctrl+Enter 立即打断执行 · Shift+Enter 换行）...'
                    : '继续追问、指出细节调整，或 Ctrl+V 粘贴截图（Enter 发送，Shift+Enter 换行，顶部横条可拖动调高）...'
            }
            className="w-full bg-transparent px-3 md:px-4 pt-2.5 md:pt-3 pb-2 text-[13px] leading-relaxed text-[#111113] placeholder:text-[#71717A] focus:outline-none disabled:opacity-50 resize-none overflow-y-auto"
          />

          {/* Borderless Inline Controls Footer */}
          <div className="px-2 md:px-3 py-1.5 border-t border-[#F0F0F2] flex items-center justify-between gap-1.5 md:gap-2 flex-wrap">
            <div className="flex items-center gap-0.5 min-w-0 shrink-0">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  if (files.length > 0) void handleUploadFiles(files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={Boolean(sending) || uploadingImg || !run.worktree_path || worktreeExists === false}
                onClick={() => fileInputRef.current?.click()}
                className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] disabled:opacity-40 cursor-pointer shrink-0 transition"
                title="上传或 Ctrl+V 粘贴截图"
              >
                {uploadingImg ? (
                  <Loader2 className="w-4 h-4 animate-spin text-[#2563EB]" />
                ) : (
                  <ImagePlus className="w-4 h-4" />
                )}
              </button>

              <span className="h-3.5 w-px bg-[#E4E4E7] mx-1" />

              {isCrossReviewRunning && activeCrossState ? (
                <div className="inline-flex items-center gap-1.5 px-1.5 py-0.5 text-[11px] text-[#52525B]">
                  <span className="font-mono font-semibold text-[#111113]">
                    Reviewer ({activeCrossState.reviewerRunner.toUpperCase()}) ⇄ Coder ({run.runner.toUpperCase()})
                  </span>
                  <span className="text-[#A1A1AA] hidden sm:inline">·</span>
                  <span className="text-[#71717A] hidden sm:inline">
                    双 AI 互审进行中
                  </span>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="mobile-composer-config-toggle"
                  onClick={() => setMobileConfigOpen((v) => !v)}
                  aria-expanded={mobileConfigOpen}
                  className={`md:hidden inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition cursor-pointer ${
                    mobileConfigOpen
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent-border)]'
                      : 'bg-[var(--surface-subtle)] text-[var(--ink-secondary)] border border-[var(--line)]'
                  }`}
                  title="展开或收起引擎、模型与模式配置"
                >
                  <SlidersHorizontal className="w-3 h-3 shrink-0" />
                  <span className="font-semibold uppercase">{nextRunner}</span>
                  <span className="opacity-60">·</span>
                  <span>
                    {nextMode === 'plan'
                      ? run.workitem_id.startsWith('tc:') || run.repo_id === SCRATCH_REPO_ID
                        ? '分析'
                        : '规划'
                      : run.workitem_id.startsWith('tc:') || run.repo_id === SCRATCH_REPO_ID
                        ? '实测'
                        : '编码'}
                  </span>
                  <ChevronDown
                    className={`w-3 h-3 shrink-0 transition-transform ${
                      mobileConfigOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>
              )}
            </div>

            {!(isCrossReviewRunning && activeCrossState) && (
              <div
                className={`${
                  mobileConfigOpen
                    ? 'flex flex-wrap items-center gap-1 w-full pt-1.5 mt-0.5 border-t border-[#F0F0F2] order-last'
                    : 'hidden'
                } md:flex md:flex-wrap md:items-center md:gap-0.5 md:w-auto md:pt-0 md:mt-0 md:border-0 md:order-none min-w-0`}
              >
                <select
                  value={nextRunner}
                  onChange={(e) => {
                    const r = e.target.value as RunnerType;
                    userTouchedConfigRef.current = true;
                    setNextRunner(r);
                    setNextModel('');
                    setNextEffort('');
                  }}
                  disabled={Boolean(sending)}
                  className="bg-transparent hover:bg-[#F4F4F5] focus:bg-[#F4F4F5] rounded-md px-2 py-1 text-[11px] font-semibold text-[#111113] focus:outline-none cursor-pointer transition"
                  title="本轮/下轮追问引擎"
                >
                  {clis.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.available}>
                      {c.id.toUpperCase()}
                      {c.available ? '' : ' (未装)'}
                    </option>
                  ))}
                </select>

                <select
                  value={nextModel}
                  onChange={(e) => {
                    userTouchedConfigRef.current = true;
                    setNextModel(e.target.value);
                    setNextEffort('');
                  }}
                  disabled={Boolean(sending)}
                  className="bg-transparent hover:bg-[#F4F4F5] focus:bg-[#F4F4F5] rounded-md px-1.5 md:px-2 py-1 text-[11px] font-mono text-[#52525B] max-w-[120px] sm:max-w-[210px] truncate focus:outline-none cursor-pointer transition"
                  title="切换本轮/下轮模型"
                >
                  <option value="">
                    默认{runnerDefaultModel ? ` (${runnerDefaultModel})` : ''}
                  </option>
                  {runnerModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                  {nextModel && !runnerModels.some((m) => m.id === nextModel) && (
                    <option value={nextModel}>{nextModel} (自定义)</option>
                  )}
                </select>

                {runnerEfforts.length > 0 && (
                  <select
                    value={nextEffort}
                    onChange={(e) => {
                      userTouchedConfigRef.current = true;
                      setNextEffort(e.target.value);
                    }}
                    disabled={Boolean(sending)}
                    className="bg-transparent hover:bg-[#F4F4F5] focus:bg-[#F4F4F5] rounded-md px-2 py-1 text-[11px] font-medium text-[#52525B] focus:outline-none cursor-pointer transition"
                    title="默认使用该模型真实支持的最高思考/推理档位"
                  >
                    <option value="">
                      思考: 最高
                      {effectiveNextDefaultEffort ? ` (${effectiveNextDefaultEffort})` : ''}
                    </option>
                    {runnerEfforts.map((ef) => (
                      <option key={ef} value={ef}>
                        思考: {ef}
                      </option>
                    ))}
                  </select>
                )}

                <PermissionSelect
                  runner={nextRunner}
                  value={nextPerm}
                  onChange={(val) => {
                    userTouchedConfigRef.current = true;
                    setNextPerm(val);
                  }}
                  disabled={Boolean(sending)}
                  forcedReadonly={nextMode === 'plan'}
                  disableFull={(run.workspaces || []).some((w) => w.access === 'readonly')}
                  size="xs"
                  popoverDirection="up"
                  variant="ghost"
                />

                <select
                  value={nextMode}
                  onChange={(e) => {
                    userTouchedConfigRef.current = true;
                    setNextMode(e.target.value as RunMode);
                  }}
                  disabled={Boolean(sending)}
                  className="bg-transparent hover:bg-[#F4F4F5] focus:bg-[#F4F4F5] rounded-md px-2 py-1 text-[11px] font-medium text-[#52525B] focus:outline-none cursor-pointer transition"
                  title="本轮/下轮追问模式"
                >
                  <option value="plan">
                    {run.workitem_id.startsWith('tc:') || run.repo_id === SCRATCH_REPO_ID
                      ? '只读分析'
                      : '只读规划'}
                  </option>
                  <option value="execute">
                    {run.workitem_id.startsWith('tc:') || run.repo_id === SCRATCH_REPO_ID
                      ? 'AI 实测'
                      : '编码执行'}
                  </option>
                </select>
              </div>
            )}

            {(() => {
              const hasDraft = Boolean(followup.trim() || followupImages.length > 0);
              const stopBtn = (
                <button
                  type="button"
                  disabled={aborting}
                  onClick={() => void handleAbort()}
                  title={
                    isCrossReviewRunning
                      ? '中止当前双 AI 互审（保留代码改动与断点，可随时续跑或转单聊）'
                      : '中止当前正在执行的 AI 轮次'
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 disabled:opacity-50 text-xs font-medium cursor-pointer transition shrink-0"
                >
                  {aborting ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Square className="w-2.5 h-2.5 fill-current" />
                  )}
                  <span>{aborting ? '中止中...' : isCrossReviewRunning ? '中止互审' : '中止'}</span>
                </button>
              );

              if (isCrossReviewRunning && onInterjectCrossReview) {
                return (
                  <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                    {hasDraft && (
                      <>
                        <button
                          type="button"
                          disabled={Boolean(sending) || uploadingImg || !run.worktree_path}
                          onClick={() => void handleInterjectCross(true)}
                          title="立即中止当前 AI 这一棒，带着你的指示继续双 AI 互审 (Ctrl+Enter)"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium cursor-pointer transition shrink-0"
                        >
                          {sending === 'interject_interrupt' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Zap className="w-3.5 h-3.5 text-amber-600" />
                          )}
                          <span>{sending === 'interject_interrupt' ? '打断中...' : '打断当前棒'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(sending) || uploadingImg || !run.worktree_path}
                          onClick={() => void handleInterjectCross(false)}
                          title="不打断当前棒，在下一棒交接时作为最高优先级人工裁决注入双 AI 互审 (Enter)"
                          className="btn-primary px-3 py-1 text-xs shrink-0"
                        >
                          {sending === 'interject' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Send className="w-3.5 h-3.5" />
                          )}
                          <span>{sending === 'interject' ? '注入中...' : '插话注入'}</span>
                        </button>
                      </>
                    )}
                    {stopBtn}
                  </div>
                );
              }

              if (isRunning) {
                return (
                  <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                    {hasDraft && (
                      <>
                        <button
                          type="button"
                          disabled={
                            Boolean(sending) ||
                            Boolean(busyQueueId) ||
                            uploadingImg ||
                            !run.worktree_path ||
                            worktreeExists === false
                          }
                          onClick={() => void handleSteerNow()}
                          title="安全中止当前轮并立即按此指令续跑 (Ctrl+Enter)"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium cursor-pointer transition shrink-0"
                        >
                          {sending === 'steer' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Zap className="w-3.5 h-3.5 text-amber-600" />
                          )}
                          <span>{sending === 'steer' ? '切换中...' : '立即执行'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={
                            Boolean(sending) ||
                            Boolean(busyQueueId) ||
                            uploadingImg ||
                            !run.worktree_path ||
                            worktreeExists === false
                          }
                          onClick={() => void handleQueueFollowup()}
                          title="加入待发送队列，当前轮结束后自动按序执行 (Enter)"
                          className="btn-primary px-3 py-1 text-xs shrink-0"
                        >
                          {sending === 'queue' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <ListPlus className="w-3.5 h-3.5" />
                          )}
                          <span>{sending === 'queue' ? '排队中...' : '加入排队'}</span>
                        </button>
                      </>
                    )}
                    {stopBtn}
                  </div>
                );
              }

              return (
                <button
                  type="button"
                  disabled={
                    Boolean(sending) ||
                    Boolean(busyQueueId) ||
                    uploadingImg ||
                    !hasDraft ||
                    !run.worktree_path ||
                    worktreeExists === false
                  }
                  onClick={() => void handleSendFollowup()}
                  className="btn-primary px-3.5 py-1 text-xs shrink-0 ml-auto"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{sending === 'send' ? '发送中' : '发送'}</span>
                </button>
              );
            })()}
          </div>
        </div>

        {err && <div className="text-[11px] text-rose-600 px-1">{err}</div>}
      </div>
    </div>
  );
});

export const RunStreamPane = memo(function RunStreamPane({
  run,
  worktreeExists = true,
  missingWorkspaceIds = [],
  loadingRun = false,
  runLoadError = '',
  onRetryLoadRun,
  repo,
  events,
  eventsMeta = null,
  loadingOlderEvents = false,
  onLoadOlderEvents,
  streamingDelta,
  clis,
  modelsCatalog,
  workitem,
  hasPendingContextSync = false,
  hasPendingYunxiaoSync = false,
  pendingYunxiaoSyncSummary = '',
  crossCheckpoint = null,
  queuedFollowups = [],
  onContinue,
  onEnqueue,
  onSteer,
  onRunQueuedNow,
  onRemoveQueued,
  onClearQueue,
  onResumeCrossReview,
  onAcknowledgeIntegrity,
  onInterjectCrossReview,
  onAbort,
  onGoToDiff,
  onGoToContext,
  onOpenNewRunModal,
  onRecreateWorktree,
  onUpdateVerdict,
  onRetest,
  retestTargetEnvLabel,
  onCreateBug,
  runBugs = [],
  workitemBugs = [],
  stalledInfo,
  serverSyncDegraded = false,
  visible = true,
}: RunStreamPaneProps) {
  const streamingText = streamingDelta?.text || '';
  const [openingTargetState, setOpeningTargetState] = useState<{
    runId: string;
    target: OpenWorktreeTarget;
  } | null>(null);
  const [savingVerdictRunId, setSavingVerdictRunId] = useState<string | null>(null);
  const [retestingRunId, setRetestingRunId] = useState<string | null>(null);
  const [abortingStalledRunId, setAbortingStalledRunId] = useState<string | null>(null);
  const openingTarget =
    run && openingTargetState?.runId === run.id ? openingTargetState.target : null;
  const savingVerdict = Boolean(run && savingVerdictRunId === run.id);
  const retesting = Boolean(run && retestingRunId === run.id);
  const abortingStalled = Boolean(run && abortingStalledRunId === run.id);
  const currentRunIdRef = useRef<string | null>(run?.id ?? null);
  currentRunIdRef.current = run?.id ?? null;
  const [openToast, setOpenToast] = useState('');
  const [openErr, setOpenErr] = useState('');
  const [expandAllProcess, setExpandAllProcess] = useState(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [mobileComposerCollapsed, setMobileComposerCollapsed] = useState(false);
  const [hasComposerDraft, setHasComposerDraft] = useState(false);
  const [mobileAborting, setMobileAborting] = useState(false);
  const composerFocusedRef = useRef(false);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mobileScrollHideRef = useRef(createMobileScrollHideState(false));
  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const [wsPopoverOpen, setWsPopoverOpen] = useState(false);
  const wsPopoverRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const savedScrollTopRef = useRef(0);
  const programmaticScrollUntilRef = useRef(0);
  const openToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollContainerRef.current;
    if (!el) return;
    autoScrollRef.current = true;
    setShowJumpToBottom(false);
    if (smooth) {
      programmaticScrollUntilRef.current = Date.now() + 700;
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      programmaticScrollUntilRef.current = Date.now() + 120;
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleAfterSend = useCallback(() => {
    scrollToBottom(false);
  }, [scrollToBottom]);

  const handleLoadOlderWithAnchor = useCallback(
    async (all = false) => {
      if (!onLoadOlderEvents || loadingOlderEvents) return;
      const el = scrollContainerRef.current;
      const prevHeight = el?.scrollHeight ?? 0;
      const prevTop = el?.scrollTop ?? 0;
      autoScrollRef.current = false;
      await onLoadOlderEvents(all);
      requestAnimationFrame(() => {
        const cur = scrollContainerRef.current;
        if (cur && prevHeight > 0) {
          const delta = cur.scrollHeight - prevHeight;
          if (delta > 0) {
            programmaticScrollUntilRef.current = Date.now() + 200;
            cur.scrollTop = prevTop + delta;
          }
        }
      });
    },
    [onLoadOlderEvents, loadingOlderEvents]
  );

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || el.clientHeight === 0 || el.scrollHeight === 0) return;
    savedScrollTopRef.current = el.scrollTop;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom <= 72;
    const now = Date.now();
    const isProgrammatic = now < programmaticScrollUntilRef.current;
    if (isProgrammatic && autoScrollRef.current) {
      mobileScrollHideRef.current = {
        ...mobileScrollHideRef.current,
        lastScrollTop: el.scrollTop,
        downAccum: 0,
        upAccum: 0,
        initialized: true,
      };
      if (atBottom) {
        programmaticScrollUntilRef.current = 0;
        setShowJumpToBottom(false);
      }
      return;
    }
    autoScrollRef.current = atBottom;
    setShowJumpToBottom((prev) => (prev === !atBottom ? prev : !atBottom));

    const hideStep = stepMobileScrollHide(mobileScrollHideRef.current, {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      now,
      isMobile: typeof window !== 'undefined' && window.innerWidth < 768,
      isFocused: composerFocusedRef.current,
      programmatic: isProgrammatic,
    });
    mobileScrollHideRef.current = hideStep.next;
    if (hideStep.changed) {
      setMobileComposerCollapsed(hideStep.next.collapsed);
    }
  }, []);

  const handleComposerFocusState = useCallback((focused: boolean) => {
    composerFocusedRef.current = focused;
    if (focused && mobileScrollHideRef.current.collapsed) {
      mobileScrollHideRef.current = {
        ...createMobileScrollHideState(false),
        lockUntil: Date.now() + 360,
        initialized: true,
        lastScrollTop: scrollContainerRef.current?.scrollTop ?? 0,
      };
      setMobileComposerCollapsed(false);
    }
  }, []);

  const handleExpandMobileComposer = useCallback((focusInput = true) => {
    mobileScrollHideRef.current = {
      ...createMobileScrollHideState(false),
      lockUntil: Date.now() + 400,
      initialized: true,
      lastScrollTop: scrollContainerRef.current?.scrollTop ?? 0,
    };
    setMobileComposerCollapsed(false);
    if (focusInput) {
      requestAnimationFrame(() => {
        composerTextareaRef.current?.focus();
      });
    }
  }, []);

  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth >= 768 && mobileScrollHideRef.current.collapsed) {
        mobileScrollHideRef.current = createMobileScrollHideState(false);
        setMobileComposerCollapsed(false);
      }
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (openToastTimerRef.current) {
      clearTimeout(openToastTimerRef.current);
      openToastTimerRef.current = null;
    }
    autoScrollRef.current = true;
    savedScrollTopRef.current = 0;
    mobileScrollHideRef.current = createMobileScrollHideState(false);
    composerFocusedRef.current = false;
    setMobileComposerCollapsed(false);
    setMobileAborting(false);
    setShowJumpToBottom(false);
    setOpenErr('');
    setOpenToast('');
    setExpandAllProcess(false);
    setPreviewImg(null);
    setWsPopoverOpen(false);
    requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (el && el.scrollHeight > 0) {
        programmaticScrollUntilRef.current = Date.now() + 120;
        el.scrollTop = el.scrollHeight;
      }
    });
    return () => {
      if (openToastTimerRef.current) {
        clearTimeout(openToastTimerRef.current);
        openToastTimerRef.current = null;
      }
    };
  }, [run?.id]);

  useEffect(() => {
    if (!visible || !autoScrollRef.current) return;
    const el = scrollContainerRef.current;
    if (el && el.scrollHeight > 0) {
      programmaticScrollUntilRef.current = Date.now() + 120;
      el.scrollTop = el.scrollHeight;
    }
  }, [events.length, streamingText.length]);

  // Restore scrollTop across CSS hidden (`display: none`) tab switches, or snap to bottom if following live output
  useEffect(() => {
    if (!visible) {
      setPreviewImg(null);
      return;
    }
    requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (!el || el.scrollHeight === 0) return;
      if (autoScrollRef.current) {
        programmaticScrollUntilRef.current = Date.now() + 120;
        el.scrollTop = el.scrollHeight;
      } else if (savedScrollTopRef.current > 0) {
        programmaticScrollUntilRef.current = Date.now() + 200;
        el.scrollTop = savedScrollTopRef.current;
      }
    });
  }, [visible]);

  useEffect(() => {
    if (!wsPopoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (wsPopoverRef.current && !wsPopoverRef.current.contains(e.target as Node)) {
        setWsPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWsPopoverOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [wsPopoverOpen]);

  const usage = useMemo(() => parseUsage(run?.last_usage), [run?.last_usage]);

  const liveActorLabel = useMemo(() => {
    if (streamingDelta?.label) return streamingDelta.label;
    if (!run || run.status !== 'running') return '';
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const m = parseMeta(ev.meta);
      if (m.isCrossDialogue === true) {
        if (ev.kind === 'done') return '';
        const actorRole = m.actor === 'reviewer' ? 'Reviewer' : m.actor === 'coder' ? 'Coder' : '';
        const runnerName =
          typeof m.runner === 'string' && m.runner
            ? m.runner.toUpperCase()
            : typeof m.reviewerRunner === 'string' && m.reviewerRunner
              ? m.reviewerRunner.toUpperCase()
              : '';
        const modelName =
          typeof m.model === 'string' && m.model
            ? m.model
            : typeof m.reviewerModel === 'string' && m.reviewerModel
              ? m.reviewerModel
              : '';
        const phase = typeof m.phaseLabel === 'string' ? m.phaseLabel : '';
        if (actorRole || runnerName) {
          const head = [actorRole, runnerName].filter(Boolean).join(' · ');
          const detail = [modelName ? `(${modelName})` : '', phase].filter(Boolean).join(' · ');
          return detail ? `${head} ${detail}` : head;
        }
        return '双 AI 交叉验证';
      }
      if (ev.kind === 'user' || ev.kind === 'system' || ev.kind === 'tool_call' || ev.kind === 'tool_result') {
        return '';
      }
    }
    return '';
  }, [streamingDelta?.label, run?.status, events]);

  // Compute lightbox gallery lazily ONLY while the lightbox is actually open (0ms cost during streaming!)
  const lightboxItems = useMemo<LightboxImageItem[]>(() => {
    if (!previewImg || !run?.id) return [];
    const items: LightboxImageItem[] = [];
    const seen = new Set<string>();
    const pushUnique = (src: string, caption?: string) => {
      if (!src || seen.has(src)) return;
      seen.add(src);
      items.push({ src, caption });
    };
    for (const ev of events) {
      if (ev.kind === 'user') {
        const meta = parseMeta(ev.meta);
        if (Array.isArray(meta.userImageFiles)) {
          for (const fn of meta.userImageFiles) {
            if (typeof fn === 'string' && fn.trim()) {
              pushUnique(`/api/uploads/${encodeURIComponent(fn)}`, fn);
            }
          }
        }
      } else if (ev.kind === 'message' && ev.content) {
        for (const img of extractPreviewImagesFromMarkdown(ev.content, run.id)) {
          pushUnique(img.src, img.caption);
        }
      }
    }
    if (streamingText) {
      for (const img of extractPreviewImagesFromMarkdown(streamingText, run.id)) {
        pushUnique(img.src, img.caption);
      }
    }
    return items;
  }, [previewImg, run?.id, events, streamingText]);

  const wasCrossInterrupted = useMemo(() => {
    if (!run || (run.status !== 'aborted' && run.status !== 'failed')) return false;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const m = parseMeta(ev.meta);
      if (m.isInterruptedCross === true) return true;
      // Skip legacy server-restart error event without cross meta to inspect the actual interrupted turn
      if (ev.kind === 'error' && m.isCrossDialogue !== true && ev.title.startsWith('进程中断')) {
        continue;
      }
      if (m.isCrossDialogue === true) {
        return ev.kind !== 'done' || ev.title.includes('已中止');
      }
      return false;
    }
    return false;
  }, [run?.status, events]);

  if (!run) {
    const isTestcase = Boolean(workitem?.isTestcase);
    if (loadingRun && !runLoadError) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center p-10 text-center bg-[#FAFAFA] space-y-2.5">
          <Loader2 className="w-5 h-5 animate-spin text-[var(--accent)]" />
          <div className="text-xs text-[#71717A]">正在加载会话记录...</div>
        </div>
      );
    }
    if (runLoadError) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center p-10 text-center bg-[#FAFAFA] space-y-3">
          <div className="w-11 h-11 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-center">
            <AlertCircle className="w-5 h-5 text-rose-600" />
          </div>
          <div className="text-[15px] font-semibold tracking-[-0.015em] text-[#111113]">
            加载会话记录失败
          </div>
          <div className="text-xs text-[#71717A] max-w-md leading-relaxed break-words">
            {runLoadError}
          </div>
          {onRetryLoadRun && (
            <button
              type="button"
              onClick={onRetryLoadRun}
              className="btn-primary h-8 px-3.5 text-xs"
            >
              重新加载
            </button>
          )}
        </div>
      );
    }
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-10 text-center bg-[#FAFAFA] space-y-3.5">
        <div className="w-11 h-11 rounded-xl bg-white border border-[#E4E4E7] flex items-center justify-center shadow-xs">
          {isTestcase ? (
            <FlaskConical className="w-5 h-5 text-[#52525B]" />
          ) : (
            <Bot className="w-5 h-5 text-[#52525B]" />
          )}
        </div>
        <div className="text-[15px] font-semibold tracking-[-0.015em] text-[#111113]">
          {isTestcase ? '尚未启动 AI 测试会话' : '尚未启动 AI 会话'}
        </div>
        <div className="text-xs text-[#71717A] max-w-md leading-relaxed">
          {isTestcase
            ? '可在「01 用例与补充」底部确认执行引擎后直接点「开始 AI 测试」（默认免绑仓库独立沙盒），或先「仅分析用例」。'
            : '可在「01 需求与补充」底部选好本地仓库与 AI 引擎后启动，或直接点下方新建会话；建议先「只读出方案」，确认后再切「编码执行」。'}
        </div>
        <div className="flex items-center gap-2 pt-1">
          {onGoToContext && (
            <button
              type="button"
              onClick={onGoToContext}
              className="btn-secondary h-8 px-3 text-xs"
            >
              {isTestcase ? '前往 01 用例与补充' : '前往 01 需求与补充'}
            </button>
          )}
          {onOpenNewRunModal && (
            <button
              type="button"
              onClick={onOpenNewRunModal}
              className="btn-primary h-8 px-3.5 text-xs"
            >
              {isTestcase ? '新建测试会话' : '新建 AI 会话'}
            </button>
          )}
        </div>
      </div>
    );
  }

  const isRunning = run.status === 'running';
  const isScratchRun = run.repo_id === SCRATCH_REPO_ID;
  const boundWorkspaces = run.workspaces || [];
  const isMultiWorkspace = boundWorkspaces.length > 1;
  const openableWorkspaces = boundWorkspaces.filter((w) =>
    w.workspace_mode === 'worktree' ? Boolean(w.worktree_path) : Boolean(w.worktree_path || w.source_path)
  );
  const hasAnyOpenablePath =
    boundWorkspaces.length > 0 ? openableWorkspaces.length > 0 : Boolean(run.worktree_path);
  const copyTargetPath =
    (run.workspace_root_path && hasAnyOpenablePath ? run.workspace_root_path : '') ||
    run.worktree_path ||
    openableWorkspaces[0]?.worktree_path ||
    openableWorkspaces[0]?.source_path ||
    '';
  const hasAnyWritableGitWorkspace = isMultiWorkspace
    ? boundWorkspaces.some((w) => w.access === 'write' && w.is_git)
    : !isScratchRun &&
      repo?.is_git !== false &&
      !(run.workspace_mode === 'direct' && !run.branch_name);
  const primaryWs = boundWorkspaces.find((w) => w.role === 'primary') || boundWorkspaces[0];
  const primaryIsNonGit =
    isScratchRun ||
    (primaryWs
      ? !primaryWs.is_git
      : Boolean(repo && repo.is_git === false) ||
        (run.workspace_mode === 'direct' && !run.branch_name));
  const displayedModel =
    run.actual_model ||
    run.model ||
    modelsCatalog?.defaults?.[run.runner] ||
    '本机默认模型';
  const displayedEffort = run.actual_effort || run.effort || 'max';
  const hasUsageStats =
    typeof usage.input_tokens === 'number' ||
    typeof usage.output_tokens === 'number' ||
    typeof usage.thinking_tokens === 'number';

  const handleOpenExternal = async (target: OpenWorktreeTarget, workspaceId?: string) => {
    if (!hasAnyOpenablePath) return;
    const reqRunId = run.id;
    setOpeningTargetState({ runId: reqRunId, target });
    setOpenErr('');
    setOpenToast('');
    try {
      const res = await api.openRunWorktree(reqRunId, target, workspaceId);
      if (currentRunIdRef.current !== reqRunId) return;
      const label =
        target === 'vscode'
          ? res.multiRoot
            ? `已用 VS Code 打开多根工作区（${boundWorkspaces.length} 个目录）`
            : '已调用 VS Code 打开工作目录'
          : target === 'explorer'
            ? '已在资源管理器中打开目录'
            : '已在终端中打开当前目录';
      setOpenToast(label);
      if (openToastTimerRef.current) clearTimeout(openToastTimerRef.current);
      openToastTimerRef.current = setTimeout(() => setOpenToast(''), 2500);
    } catch (e) {
      if (currentRunIdRef.current === reqRunId) {
        setOpenErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setOpeningTargetState((prev) => (prev?.runId === reqRunId ? null : prev));
    }
  };

  return (
    <div
      className="flex-1 flex flex-col min-h-0"
      style={{ backgroundColor: 'var(--surface-editor)' }}
    >
      {/* Crisp 36px Single-Line Session Telemetry Ribbon (compact horizontal scroll on mobile) */}
      <div
        className="min-h-9 px-2.5 md:px-4 py-1 flex items-center justify-between gap-1.5 md:gap-2 text-[11.5px] shrink-0 flex-nowrap overflow-x-auto no-scrollbar md:overflow-visible md:flex-wrap xl:flex-nowrap"
        style={{
          backgroundColor: 'var(--surface-nav)',
          borderBottom: '1px solid var(--line)',
        }}
      >
        <div className="flex items-center gap-1.5 text-[#71717A] min-w-0 shrink-0 md:shrink md:flex-wrap overflow-visible whitespace-nowrap">
          {/* Active Local Repository / Sandbox & Branch */}
          {isScratchRun ? (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 font-medium shrink-0"
              title={run.worktree_path || '免绑仓库独立测试沙盒'}
            >
              <FlaskConical className="w-3 h-3 shrink-0" />
              <span>独立测试沙盒</span>
            </span>
          ) : (
            <>
              {(() => {
                const repoDisplayName =
                  repo?.name ||
                  boundWorkspaces[0]?.repo_name ||
                  (run.workspace_mode === 'direct' && run.worktree_path
                    ? run.worktree_path.split(/[\\/]/).filter(Boolean).pop() || ''
                    : '');
                if (!repoDisplayName) return null;
                if (isMultiWorkspace) {
                  return (
                    <>
                      <div ref={wsPopoverRef} className="relative shrink-0">
                        <button
                          type="button"
                          data-testid="stream-multi-workspace-pill"
                          onClick={() => setWsPopoverOpen((v) => !v)}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#EFF6FF] border border-[#BFDBFE] text-[#1D4ED8] font-medium hover:bg-[#E1ECFF] transition cursor-pointer max-w-[200px]"
                          title="点击查看并快速打开所有联动工作区目录"
                        >
                          <FolderGit2 className="w-3 h-3 shrink-0" />
                          <span className="truncate">{repoDisplayName}</span>
                          <span className="font-mono text-[10.5px] font-semibold shrink-0">
                            +{boundWorkspaces.length - 1}
                          </span>
                          <ChevronDown className="w-3 h-3 shrink-0 opacity-75" />
                        </button>
                        {wsPopoverOpen && (
                          <div
                            data-testid="stream-multi-workspace-popover"
                            className="fixed inset-x-3 top-28 md:inset-x-auto md:absolute md:left-0 md:top-full md:mt-1.5 md:w-[340px] max-w-[calc(100vw-24px)] rounded-xl border border-[#E4E4E7] bg-white shadow-xl z-40 p-2 space-y-1.5 text-left whitespace-normal"
                          >
                            <div className="px-2 py-1 flex items-center justify-between gap-2 border-b border-[#F4F4F5]">
                              <span className="text-[11px] font-semibold text-[#111113]">
                                本会话绑定目录（{boundWorkspaces.length}）
                              </span>
                              {hasAnyOpenablePath && (
                                <button
                                  type="button"
                                  disabled={openingTarget !== null}
                                  onClick={() => {
                                    setWsPopoverOpen(false);
                                    void handleOpenExternal('vscode');
                                  }}
                                  className="inline-flex items-center gap-1 text-[10.5px] font-medium text-[#2563EB] hover:underline cursor-pointer"
                                >
                                  <Code2 className="w-3 h-3" />
                                  <span>VS Code 一起打开</span>
                                </button>
                              )}
                            </div>
                            <div className="space-y-1 max-h-[260px] overflow-y-auto">
                              {boundWorkspaces.map((ws) => {
                                // P0-02: Never fall back to source_path when a worktree-mode workspace has been cleaned
                                const wsPath =
                                  ws.workspace_mode === 'worktree'
                                    ? ws.worktree_path
                                    : ws.worktree_path || ws.source_path;
                                const isCleanedWorktree = ws.workspace_mode === 'worktree' && !ws.worktree_path;
                                const statusLabel =
                                  ws.delivery_status === 'pushed'
                                    ? '已推送'
                                    : ws.delivery_status === 'merged'
                                      ? '已合并'
                                      : ws.delivery_status === 'mr_created'
                                        ? '已建MR'
                                        : ws.delivery_status === 'local_committed'
                                          ? '已提交'
                                          : '';
                                return (
                                  <div
                                    key={ws.id}
                                    className="rounded-lg border border-[#F4F4F5] bg-[#FAFAFA] px-2.5 py-1.5 space-y-1"
                                  >
                                    <div className="flex items-center justify-between gap-1.5">
                                      <div className="flex items-center gap-1 min-w-0">
                                        <span className="text-[11.5px] font-semibold text-[#111113] truncate">
                                          {ws.repo_name || ws.repo_id}
                                        </span>
                                        <span className="px-1 py-0.25 rounded text-[9.5px] font-medium bg-white border border-[#E4E4E7] text-[#52525B] shrink-0">
                                          {ws.role === 'primary' ? '主' : '联动'}
                                        </span>
                                        {ws.access === 'readonly' && (
                                          <span className="px-1 py-0.25 rounded text-[9.5px] font-medium bg-[#F4F4F5] text-[#52525B] shrink-0">
                                            只读参考
                                          </span>
                                        )}
                                        {isCleanedWorktree && (
                                          <span className="px-1 py-0.25 rounded text-[9.5px] font-medium bg-amber-50 text-amber-700 shrink-0">
                                            已清理
                                          </span>
                                        )}
                                        {statusLabel && (
                                          <span className="px-1 py-0.25 rounded text-[9.5px] font-medium bg-emerald-50 text-emerald-700 shrink-0">
                                            {statusLabel}
                                          </span>
                                        )}
                                      </div>
                                      {wsPath && (
                                        <div className="flex items-center gap-0.5 shrink-0">
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setWsPopoverOpen(false);
                                              void handleOpenExternal('vscode', ws.id);
                                            }}
                                            className="p-1 rounded hover:bg-[#EAECEF] text-[#52525B] cursor-pointer"
                                            title={`在 VS Code 中打开 ${ws.repo_name}`}
                                          >
                                            <Code2 className="w-3 h-3" />
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setWsPopoverOpen(false);
                                              void handleOpenExternal('explorer', ws.id);
                                            }}
                                            className="p-1 rounded hover:bg-[#EAECEF] text-[#52525B] cursor-pointer"
                                            title={`在资源管理器中打开 ${ws.repo_name}`}
                                          >
                                            <FolderOpen className="w-3 h-3" />
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setWsPopoverOpen(false);
                                              void handleOpenExternal('terminal', ws.id);
                                            }}
                                            className="p-1 rounded hover:bg-[#EAECEF] text-[#52525B] cursor-pointer"
                                            title={`在终端中打开 ${ws.repo_name}`}
                                          >
                                            <TerminalSquare className="w-3 h-3" />
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                    <div className="text-[10px] font-mono text-[#71717A] truncate" title={wsPath}>
                                      {ws.is_git
                                        ? ws.workspace_mode === 'direct'
                                          ? `直连 · ${ws.branch_name || '当前分支'}`
                                          : `${ws.branch_name || '-'} → ${ws.base_branch}`
                                        : '非 Git 目录'}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                      <span className="text-[#D4D4D8] shrink-0">·</span>
                    </>
                  );
                }
                return (
                  <>
                    <span
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#111113] font-medium shrink-0 max-w-[160px] 2xl:max-w-[220px]"
                      title={repo?.local_path || run.worktree_path || repoDisplayName}
                    >
                      <FolderGit2 className="w-3 h-3 shrink-0 text-[#52525B]" />
                      <span className="truncate">{repoDisplayName}</span>
                    </span>
                    <span className="text-[#D4D4D8] shrink-0">·</span>
                  </>
                );
              })()}

              {primaryIsNonGit ? (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 font-medium shrink-0"
                  title={run.worktree_path || ''}
                >
                  <span>非 Git 目录</span>
                </span>
              ) : (
                <span
                  className={`inline-flex items-center gap-1 font-mono shrink-0 ${
                    run.workspace_mode === 'direct' ? 'text-amber-700 font-medium' : 'text-[#3F3F46]'
                  }`}
                  title={run.worktree_path || ''}
                >
                  <GitBranch className="w-3 h-3 shrink-0 opacity-75" />
                  <span className="truncate max-w-[155px] 2xl:max-w-[220px]">
                    {run.workspace_mode === 'direct'
                      ? `主目录 · ${run.branch_name || '当前分支'}`
                      : run.branch_name || '准备分支...'}
                  </span>
                </span>
              )}
            </>
          )}

          {/* Applied Test Env Badge */}
          {run.test_env_name && (
            <>
              <span className="text-[#D4D4D8] shrink-0">·</span>
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#EFF6FF] border border-[#BFDBFE] text-[#1D4ED8] text-[10.5px] font-medium shrink-0 max-w-[150px]"
                title={`已应用测试环境：${run.test_env_name}`}
              >
                <FlaskConical className="w-2.5 h-2.5 shrink-0" />
                <span className="truncate">{run.test_env_name}</span>
              </span>
            </>
          )}

          {/* Live Running Engine/Model (only shown while actively executing; idle config lives solely in the bottom composer) */}
          {isRunning && (
            <>
              <span className="text-[#D4D4D8] shrink-0">·</span>
              <span
                className="inline-flex items-center gap-1.5 min-w-0"
                title={`本轮实时执行中 · ${
                  run.mode === 'plan'
                    ? '只读规划'
                    : `编码 · ${permissionLabel(run.runner, run.permission_mode)}`
                }`}
              >
                <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-[var(--running)] animate-pulse" />
                <span className="uppercase font-semibold text-[#52525B] shrink-0">{run.runner}</span>
                <span className="font-mono text-[#111113] font-medium truncate max-w-[150px] 2xl:max-w-[220px]">
                  {displayedModel}
                </span>
                <span className="text-[#71717A] shrink-0">({displayedEffort})</span>
              </span>
            </>
          )}

          {/* Token Telemetry */}
          {hasUsageStats && (
            <>
              <span className="text-[#D4D4D8] hidden 2xl:inline shrink-0">·</span>
              <span
                className="hidden 2xl:inline-flex items-center gap-1.5 font-mono text-[10.5px] text-[#71717A] tabular-nums shrink-0"
                title={`输入: ${usage.input_tokens ?? '-'} | 缓存命中: ${usage.cache_read_tokens ?? '-'} | 思考: ${usage.thinking_tokens ?? '-'} | 输出: ${usage.output_tokens ?? '-'}`}
              >
                {typeof usage.thinking_tokens === 'number' && (
                  <span className="text-[#111113] font-medium">
                    思考 {formatTok(usage.thinking_tokens)}
                  </span>
                )}
                <span>
                  入 {formatTok(usage.input_tokens)} / 出 {formatTok(usage.output_tokens)}
                </span>
                {typeof usage.duration_seconds === 'number' && (
                  <span className="text-[#71717A] hidden 2xl:inline">
                    {formatDuration(usage.duration_seconds)}
                  </span>
                )}
              </span>
            </>
          )}
        </div>

        {/* Quiet Ghost Actions */}
        <div className="flex items-center gap-0.5 flex-nowrap md:flex-wrap shrink-0 whitespace-nowrap">
          {onUpdateVerdict &&
            (run.workitem_id.startsWith('tc:') ||
              run.repo_id === SCRATCH_REPO_ID ||
              Boolean(run.test_env_id)) && (
              <div
                className="inline-flex items-center rounded-md border border-[#E4E4E7] bg-white p-0.5 mr-1.5 shrink-0"
                title="自动提取或手动标注本条测试结论（点击已选状态可清除）"
              >
                {(
                  [
                    {
                      id: 'pass' as const,
                      label: '通过',
                      Icon: CheckCircle2,
                      activeCls: 'bg-emerald-600 text-white',
                      idleCls: 'text-[#52525B] hover:text-emerald-700 hover:bg-emerald-50',
                    },
                    {
                      id: 'fail' as const,
                      label: '失败',
                      Icon: XCircle,
                      activeCls: 'bg-rose-600 text-white',
                      idleCls: 'text-[#52525B] hover:text-rose-700 hover:bg-rose-50',
                    },
                    {
                      id: 'blocked' as const,
                      label: '阻塞',
                      Icon: AlertTriangle,
                      activeCls: 'bg-amber-500 text-white',
                      idleCls: 'text-[#52525B] hover:text-amber-800 hover:bg-amber-50',
                    },
                  ] as const
                ).map(({ id, label, Icon, activeCls, idleCls }) => {
                  const active = run.test_verdict === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      disabled={savingVerdict}
                      onClick={async () => {
                        if (savingVerdict) return;
                        const reqRunId = run.id;
                        setSavingVerdictRunId(reqRunId);
                        try {
                          await onUpdateVerdict(reqRunId, active ? '' : id);
                        } finally {
                          setSavingVerdictRunId((prev) => (prev === reqRunId ? null : prev));
                        }
                      }}
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-medium transition cursor-pointer disabled:opacity-50 ${
                        active ? activeCls : idleCls
                      }`}
                    >
                      <Icon className="w-3 h-3" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            )}

          {onRetest &&
            !isRunning &&
            (run.workitem_id.startsWith('tc:') ||
              run.repo_id === SCRATCH_REPO_ID ||
              Boolean(run.test_env_id)) && (
              <button
                type="button"
                disabled={retesting}
                onClick={async () => {
                  if (retesting) return;
                  const reqRunId = run.id;
                  setRetestingRunId(reqRunId);
                  try {
                    await onRetest(run);
                  } finally {
                    setRetestingRunId((prev) => (prev === reqRunId ? null : prev));
                  }
                }}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[#111113] text-[11px] font-medium mr-1 transition cursor-pointer shrink-0 disabled:opacity-50"
                title={
                  retestTargetEnvLabel
                    ? `将使用${retestTargetEnvLabel}另起一条独立新会话重新实测（保留当前历史证据与已提缺陷）`
                    : '另起一条独立新会话重新实测（保留当前历史证据与已提缺陷）'
                }
              >
                {retesting ? (
                  <Loader2 className="w-3 h-3 animate-spin text-[#2563EB]" />
                ) : (
                  <RotateCcw className="w-3 h-3 text-[#2563EB]" />
                )}
                <span>{retesting ? '启动中...' : '重新实测'}</span>
              </button>
            )}

          {onCreateBug &&
            (run.workitem_id.startsWith('tc:') ||
              run.repo_id === SCRATCH_REPO_ID ||
              Boolean(run.test_env_id) ||
              run.test_verdict === 'fail') && (() => {
              // When the current workitem itself is already a Yunxiao Bug, demote "Create New Bug"
              // to avoid accidentally filing duplicate Bugs on retest failures.
              const isExistingBugWorkitem = Boolean(workitem && !workitem.isTestcase && workitem.category === 'Bug');
              const emphasizeRed = run.test_verdict === 'fail' && !isExistingBugWorkitem;
              return (
                <button
                  type="button"
                  onClick={() => onCreateBug(undefined, undefined)}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium mr-1 transition cursor-pointer shrink-0 ${
                    emphasizeRed
                      ? 'bg-rose-600 hover:bg-rose-700 text-white shadow-xs'
                      : isExistingBugWorkitem
                        ? 'border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[#52525B]'
                        : 'border border-rose-200 bg-rose-50/70 hover:bg-rose-100 text-rose-700'
                  }`}
                  title={
                    isExistingBugWorkitem
                      ? '当前原单本身就是云效缺陷；若复测发现的是另一个新问题，可点此另建新缺陷（否则建议回原单评论/流转状态）'
                      : '基于当前实测结果与工作区截图，一键提云效缺陷（Bug）'
                  }
                >
                  <Bug className="w-3 h-3" />
                  <span>{isExistingBugWorkitem ? '另提新 Bug' : '提云效 Bug'}</span>
                </button>
              );
            })()}

          {events.length > 0 && (
            <button
              type="button"
              onClick={() => setExpandAllProcess((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition cursor-pointer ${
                expandAllProcess
                  ? 'bg-[#F4F4F5] text-[#111113]'
                  : 'text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5]'
              }`}
              title={expandAllProcess ? '折叠连续的工具调用与命令记录' : '展开全部工具调用与命令记录'}
            >
              {expandAllProcess ? (
                <ChevronsDownUp className="w-3 h-3" />
              ) : (
                <ChevronsUpDown className="w-3 h-3" />
              )}
              <span>{expandAllProcess ? '折叠过程' : '展开过程'}</span>
            </button>
          )}

          {hasAnyOpenablePath && (
            <>
              {events.length > 0 && <span className="hidden md:inline-block h-3.5 w-px bg-[#E4E4E7] mx-1" />}
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('vscode')}
                className="hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer disabled:opacity-45"
                title={
                  isMultiWorkspace
                    ? `在 VS Code 中以多根工作区一起打开全部 ${openableWorkspaces.length} 个可用目录`
                    : `在 VS Code 中打开 ${copyTargetPath}`
                }
              >
                <Code2 className="w-3 h-3 text-[#71717A]" />
                <span>VS Code</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('explorer')}
                className="hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer disabled:opacity-45"
                title={`在资源管理器中打开 ${copyTargetPath}`}
              >
                <FolderOpen className="w-3 h-3 text-[#71717A]" />
                <span>目录</span>
              </button>
              <button
                type="button"
                disabled={openingTarget !== null}
                onClick={() => void handleOpenExternal('terminal')}
                className="hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer disabled:opacity-45"
                title={`在终端中打开 ${copyTargetPath}`}
              >
                <TerminalSquare className="w-3 h-3 text-[#71717A]" />
                <span>终端</span>
              </button>
              {copyTargetPath && (
                <button
                  type="button"
                  onClick={() => {
                    void copyTextSafe(copyTargetPath).then((ok) => {
                      if (ok) {
                        setOpenToast(`已复制路径：${copyTargetPath}`);
                        if (openToastTimerRef.current) clearTimeout(openToastTimerRef.current);
                        openToastTimerRef.current = setTimeout(() => setOpenToast(''), 2500);
                      } else {
                        setOpenErr('浏览器剪贴板写入失败，请手动复制路径');
                      }
                    });
                  }}
                  className="hidden md:inline-flex p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer"
                  title={`复制目录路径：${copyTargetPath}`}
                >
                  <Copy className="w-3 h-3" />
                </button>
              )}
            </>
          )}

          {!isRunning &&
            run.mode === 'execute' &&
            hasAnyWritableGitWorkspace && (
              <button
                type="button"
                onClick={onGoToDiff}
                className="group ml-1 btn-secondary px-2.5 py-1 text-[11px]"
              >
                <span>去审阅 Diff</span>
                <ArrowRight className="w-3 h-3 text-[#71717A] transition-transform duration-150 group-hover:translate-x-0.5" />
              </button>
            )}
        </div>
      </div>

      {/* Persisted Filed Bugs Traceability Bar (current run + historical workitem bugs) */}
      {(() => {
        const ownRunBugs = run?.id ? runBugs.filter((b) => b.run_id === run.id) : [];
        const currentBugIds = new Set(ownRunBugs.map((b) => b.bug_id));
        const historicalBugs = workitemBugs.filter((b) => !currentBugIds.has(b.bug_id));
        if (ownRunBugs.length === 0 && historicalBugs.length === 0) return null;
        return (
          <div
            data-testid="run-filed-bugs-bar"
            className="px-2.5 md:px-4 py-1.5 border-b border-[#E4E4E7] bg-[#FAFAFA] flex items-center gap-2 flex-wrap text-[11px] shrink-0"
          >
            {ownRunBugs.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="inline-flex items-center gap-1 text-rose-700 font-medium shrink-0">
                  <Bug className="w-3 h-3" />
                  <span>本次已提 ({ownRunBugs.length})</span>
                </span>
                {ownRunBugs.map((b) => (
                  <a
                    key={`${b.run_id}-${b.bug_id}`}
                    href={b.web_url || '#'}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-800 transition max-w-[260px]"
                    title={`[${b.serial_number}] ${b.subject}`}
                  >
                    <span className="font-mono font-semibold shrink-0">{b.serial_number}</span>
                    <span className="truncate">{b.subject}</span>
                    <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-75" />
                  </a>
                ))}
              </div>
            )}
            {historicalBugs.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[#71717A] font-medium shrink-0">
                  {ownRunBugs.length > 0 ? '· 历史已提' : '历史已提缺陷'} ({historicalBugs.length})
                </span>
                {historicalBugs.slice(0, 5).map((b) => (
                  <a
                    key={`hist-${b.run_id}-${b.bug_id}`}
                    href={b.web_url || '#'}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] text-[#3F3F46] transition max-w-[240px]"
                    title={`[${b.serial_number}] ${b.subject}`}
                  >
                    <span className="font-mono font-medium shrink-0">{b.serial_number}</span>
                    <span className="truncate">{b.subject}</span>
                    <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-60" />
                  </a>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      {/* External open status toast / error */}
      {openToast && (
        <div className="px-3 md:px-6 py-1.5 bg-emerald-50 border-b border-emerald-200 text-[11px] text-emerald-800 font-medium shrink-0 break-all">
          ✓ {openToast}
        </div>
      )}
      {openErr && (
        <div className="px-3 md:px-6 py-1.5 bg-rose-50 border-b border-rose-200 text-[11px] text-rose-700 shrink-0 break-words">
          打开目录失败：{openErr}
        </div>
      )}

      {/* Full-Width Rail Events Timeline */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          onTouchStart={() => {
            // Immediately yield programmatic scroll guard so mobile touch swipe-up never gets yanked back
            programmaticScrollUntilRef.current = 0;
          }}
          onLoadCapture={(e) => {
            if (!visible || !autoScrollRef.current) return;
            const target = e.target as HTMLElement | null;
            if (target?.tagName === 'IMG') {
              const el = scrollContainerRef.current;
              if (el && el.scrollHeight > 0) {
                programmaticScrollUntilRef.current = Date.now() + 120;
                el.scrollTop = el.scrollHeight;
              }
            }
          }}
          onWheel={(e) => {
            if (e.deltaY < 0) {
              programmaticScrollUntilRef.current = 0;
              autoScrollRef.current = false;
            }
          }}
          className={`flex-1 overflow-y-auto px-3 py-3 md:px-6 md:py-5 ${
            mobileComposerCollapsed ? 'pb-16 md:pb-5' : ''
          }`}
        >
          <div className="max-w-[960px] mx-auto w-full space-y-4 animate-panel-enter">
            {eventsMeta?.hasMore && eventsMeta.omittedCount > 0 && onLoadOlderEvents && (
              <div className="flex items-center justify-between gap-3 flex-wrap rounded-lg border border-[#E4E4E7] bg-white px-3.5 py-2 text-xs text-[#3F3F46]">
                <div className="flex items-center gap-2 min-w-0">
                  <Clock className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
                  <span className="leading-snug">
                    已完整保留全部对话与互审结论，已按需折叠更早的{' '}
                    <strong className="font-mono tabular-nums text-[#111113]">{eventsMeta.omittedCount}</strong>{' '}
                    条过程事件（当前 {events.length} / {eventsMeta.total} 条）
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={loadingOlderEvents}
                    onClick={() => void handleLoadOlderWithAnchor(false)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] text-[#111113] text-[11px] font-medium cursor-pointer transition disabled:opacity-50"
                  >
                    {loadingOlderEvents ? (
                      <Loader2 className="w-3 h-3 animate-spin text-[#2563EB]" />
                    ) : (
                      <ChevronsUpDown className="w-3 h-3 text-[#71717A]" />
                    )}
                    <span>{loadingOlderEvents ? '加载中...' : '加载更早 400 条'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={loadingOlderEvents}
                    onClick={() => void handleLoadOlderWithAnchor(true)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5] text-[11px] font-medium cursor-pointer transition disabled:opacity-50"
                    title="一次性展开该任务全部历史工具与命令记录"
                  >
                    <span>全部展开</span>
                  </button>
                </div>
              </div>
            )}
            <EventsTimelineList
              events={events}
              runId={run.id}
              windowStartSeq={eventsMeta?.windowStartSeq ?? 0}
              serialNumber={run.workitem_serial}
              onCreateBug={onCreateBug}
              onPreviewImage={setPreviewImg}
              isRunning={isRunning}
              expandAllProcess={expandAllProcess}
            />

            {/* Live streaming Markdown preview while AI is typing */}
            {visible && isRunning && streamingText.trim() && (
              <div
                className="animate-msg-enter w-full max-w-[920px] overflow-hidden rounded-lg"
                style={
                  streamingDelta?.actor === 'reviewer'
                    ? {
                        border: '1px solid var(--reviewer-border)',
                        borderLeft: '3px solid var(--reviewer)',
                        backgroundColor: 'color-mix(in srgb, var(--reviewer-soft) 36%, var(--surface-editor))',
                      }
                    : streamingDelta?.actor === 'coder'
                      ? {
                          border: '1px solid var(--accent-border)',
                          borderLeft: '3px solid var(--accent)',
                          backgroundColor: 'color-mix(in srgb, var(--accent-soft) 32%, var(--surface-editor))',
                        }
                      : {
                          border: '1px solid var(--line)',
                          backgroundColor: 'var(--surface-editor)',
                        }
                }
              >
                <div className="h-[2px] w-full jdix-live-filament" />
                <div className="px-4 py-3.5 space-y-2.5">
                  <div
                    className="flex items-center justify-between text-[12px] font-semibold pb-2"
                    style={{
                      borderBottom: '1px solid var(--line-subtle)',
                      color:
                        streamingDelta?.actor === 'reviewer'
                          ? 'var(--reviewer)'
                          : streamingDelta?.actor === 'coder'
                            ? 'var(--accent)'
                            : 'var(--ink-primary)',
                    }}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>{streamingDelta?.label || '正在实时输出...'}</span>
                    </span>
                    <span
                      className="font-mono text-[10.5px] tabular-nums"
                      style={{ color: 'var(--ink-muted)' }}
                    >
                      {streamingText.length} 字
                    </span>
                  </div>
                  <MarkdownView content={streamingText} runId={run.id} onPreviewImg={setPreviewImg} />
                </div>
              </div>
            )}

            {isRunning && !streamingText.trim() && (
              <div className="flex items-center gap-2.5 text-xs text-[#52525B] py-2 font-medium">
                <Loader2 className="w-4 h-4 animate-spin text-[#2563EB] shrink-0" />
                <span>
                  {liveActorLabel
                    ? `${liveActorLabel} 正在分析与处理中...`
                    : `${run.runner.toUpperCase()} (${displayedModel} · 思考 ${displayedEffort}) 正在${
                        isScratchRun
                          ? '独立测试沙盒'
                          : isMultiWorkspace
                            ? '多工作区目录'
                            : primaryIsNonGit
                              ? '普通本地目录'
                              : run.workspace_mode === 'direct'
                                ? '主目录当前分支'
                                : '隔离 Worktree '
                      }中分析与处理...`}
                </span>
              </div>
            )}

            {isRunning && serverSyncDegraded && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/75 px-3.5 py-2.5 flex items-center gap-2 text-xs text-amber-900">
                <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>与本地工作台服务连接暂时异常，正在尝试重新同步运行状态，暂不判定 AI 卡死。</span>
              </div>
            )}

            {isRunning &&
              !serverSyncDegraded &&
              stalledInfo &&
              stalledInfo.silentMs >= RUN_STALL_WARN_MS &&
              (!run.runtime || stalledInfo.attemptId === run.runtime.attemptId) && (
                <div className="rounded-xl border border-amber-300 bg-amber-50/90 px-3.5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950">
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-semibold">
                        已连续 {formatSilentDurationZh(stalledInfo.silentMs)} 无新输出
                      </div>
                      <div className="text-[11px] text-amber-900/85 break-words">
                        AI 可能正在执行耗时命令，或卡在后台脚本、浏览器调试连接中
                        {stalledInfo.lastEventTitle
                          ? `（最后动态：${stalledInfo.lastEventTitle}）`
                          : ''}
                        。工作台不会自动强杀，确认异常时可手动中止（已写入工作区的代码改动不会丢失）。
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={abortingStalled}
                    onClick={async () => {
                      if (abortingStalled) return;
                      const reqRunId = run.id;
                      setAbortingStalledRunId(reqRunId);
                      try {
                        await onAbort();
                      } finally {
                        setAbortingStalledRunId((prev) => (prev === reqRunId ? null : prev));
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11.5px] font-medium transition cursor-pointer shrink-0 disabled:opacity-50"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    <span>{abortingStalled ? '中止中...' : '中止运行'}</span>
                  </button>
                </div>
              )}
          </div>
        </div>

        {showJumpToBottom && (
          <button
            type="button"
            onClick={() => scrollToBottom(!isRunning)}
            className={`animate-msg-enter ${
              mobileComposerCollapsed ? 'hidden md:inline-flex' : 'inline-flex'
            } absolute bottom-3 right-3 md:right-6 z-10 items-center gap-1.5 px-3 py-1.5 rounded-md bg-white hover:bg-[#FAFAFA] border border-[#E4E4E7] shadow-sm text-xs font-medium text-[#111113] transition cursor-pointer`}
          >
            {isRunning && <span className="w-1.5 h-1.5 rounded-full bg-[var(--running)] animate-pulse" />}
            <ArrowDown className="w-3.5 h-3.5 text-[#71717A]" />
            <span>{isRunning ? '回到底部看实时输出' : '回到底部'}</span>
          </button>
        )}

        {/* Mobile Floating Action Bar while Composer is Auto-Hidden on Downward Scroll */}
        {mobileComposerCollapsed && (
          <div
            data-testid="mobile-collapsed-composer-bar"
            className="md:hidden absolute bottom-3 inset-x-3 z-20 flex items-center justify-between gap-2 pointer-events-none pb-safe"
          >
            <div className="pointer-events-auto">
              {showJumpToBottom && (
                <button
                  type="button"
                  onClick={() => scrollToBottom(!isRunning)}
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-full bg-[var(--surface-raised)] border border-[var(--line)] shadow-md text-xs font-medium text-[var(--ink-primary)] cursor-pointer transition active:scale-95"
                >
                  {isRunning && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--running)] animate-pulse" />
                  )}
                  <ArrowDown className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
                  <span>底部</span>
                </button>
              )}
            </div>

            <div className="pointer-events-auto flex items-center gap-1.5 ml-auto">
              {isRunning && (
                <button
                  type="button"
                  disabled={mobileAborting}
                  onClick={async () => {
                    if (mobileAborting) return;
                    setMobileAborting(true);
                    try {
                      await onAbort();
                    } finally {
                      setMobileAborting(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 h-9 px-3 rounded-full bg-rose-50 border border-rose-200 text-rose-700 shadow-md text-xs font-medium cursor-pointer transition active:scale-95 disabled:opacity-50"
                >
                  {mobileAborting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Square className="w-3 h-3 fill-current" />
                  )}
                  <span>中止</span>
                </button>
              )}

              <button
                type="button"
                data-testid="mobile-expand-composer-btn"
                onClick={() =>
                  handleExpandMobileComposer(
                    !(
                      !isRunning &&
                      run.mode === 'plan' &&
                      run.status === 'waiting_review' &&
                      !hasComposerDraft
                    )
                  )
                }
                className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-full shadow-lg text-xs font-medium cursor-pointer transition active:scale-95"
                style={{
                  backgroundColor: 'var(--primary)',
                  color: 'var(--primary-on)',
                }}
              >
                <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {hasComposerDraft
                    ? '继续草稿'
                    : isRunning
                      ? '排队 / 插话'
                      : run.mode === 'plan' && run.status === 'waiting_review'
                        ? '确认方案 / 追问'
                        : '追问 / 输入'}
                </span>
                {(hasComposerDraft || queuedFollowups.length > 0) && (
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: 'var(--accent)' }}
                  />
                )}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Isolated Floating Composer (kept mounted across mobile scroll-hide so drafts never clear) */}
      <RunComposer
        run={run}
        worktreeExists={worktreeExists}
        missingWorkspaceIds={missingWorkspaceIds}
        clis={clis}
        modelsCatalog={modelsCatalog}
        wasCrossInterrupted={wasCrossInterrupted}
        crossCheckpoint={crossCheckpoint}
        hasPendingContextSync={hasPendingContextSync}
        hasPendingYunxiaoSync={hasPendingYunxiaoSync}
        pendingYunxiaoSyncSummary={pendingYunxiaoSyncSummary}
        queuedFollowups={queuedFollowups}
        onContinue={onContinue}
        onEnqueue={onEnqueue}
        onSteer={onSteer}
        onRunQueuedNow={onRunQueuedNow}
        onRemoveQueued={onRemoveQueued}
        onClearQueue={onClearQueue}
        onResumeCrossReview={onResumeCrossReview}
        onAcknowledgeIntegrity={onAcknowledgeIntegrity}
        onInterjectCrossReview={onInterjectCrossReview}
        onAbort={onAbort}
        onRecreateWorktree={onRecreateWorktree}
        onAfterSend={handleAfterSend}
        onGoToDiff={onGoToDiff}
        onPreviewImage={setPreviewImg}
        mobileCollapsed={mobileComposerCollapsed}
        onFocusStateChange={handleComposerFocusState}
        onDraftStateChange={setHasComposerDraft}
        textareaRefExternal={composerTextareaRef}
      />

      {/* Portaled Image Lightbox for Tab 02 conversation, queue & composer images */}
      <ImageLightbox
        src={previewImg}
        items={lightboxItems}
        onClose={() => setPreviewImg(null)}
      />
    </div>
  );
}, samePaneProps<RunStreamPaneProps>);
