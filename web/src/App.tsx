import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  FlaskConical,
  Loader2,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from './api';
import { ActivityRail, MobileBottomNav } from './components/ActivityRail';
import { confirmDialog } from './components/ConfirmDialogHost';
import { clearRunDeliveryDraft } from './components/diff/deliveryHelpers';
import { clearRunComposerDraft } from './components/stream/streamHelpers';
import type { HelpGuideSection } from './components/HelpGuideModal';
import { createLocalTaskListSync, isClosedStatus, mergeLocalTask, syncTaskTitle } from './utils/localTasks';
import { ResourceSidebar } from './components/ResourceSidebar';
import {
  StepOneCommandBody,
  StepOneCommandFooter,
  type LaunchConfigProps,
} from './components/RunLaunchControls';
import type { PresetGroupType, SettingsTab } from './components/SettingsModal';
import { TaskDetailPane } from './components/TaskDetailPane';
import { TaskSidebar } from './components/TaskSidebar';
import type { SidebarMode } from './components/TesthubSidebar';
import { TopBar } from './components/TopBar';
import { UpdateNoticeToast } from './components/UpdateNoticeToast';
import { WorkspaceHeader } from './components/WorkspaceHeader';
import { contiguousWindowEnd, mergeEventsBySeq } from './utils/runEvents';
import {
  applyRunUpdateToListItem,
  evictDeletedRunFromListItem,
  makeWorkitemScopeKey,
  mergeSameIdRunSnapshots,
  mergeWorkitemRefreshItem,
  preservePartialRefreshWorkitems,
  pickNextLatestRun,
  pickNextLatestTestRun,
  resolveRetestTestEnvChoice,
} from './utils/runListSync';
import {
  observeRunStatusTransition,
  type RunNotificationPayload,
} from './utils/runNotification';
import {
  createUpdateCheckCoordinator,
  DESKTOP_NOTIFICATIONS_STORAGE,
  detectUpgradedVersion,
  DISMISSED_UPDATE_KEY_STORAGE,
  getUpdateNotificationKey,
  isUpdateJobBusy,
  LAST_SEEN_VERSION_STORAGE,
  resolveNotificationStorageSync,
  shouldShowUpdateBanner,
  startBusyUpdateRecoveryPolling,
  tryDispatchUpdateDesktopNotification,
  UPDATE_POLL_INTERVAL_MS,
  type UpdateCheckCoordinator,
} from './utils/updateNotification';
import {
  createEpochSingleFlight,
  createServerInstanceTracker,
  DEFAULT_RUN_REFRESH_TIMEOUT_MS,
  evaluateIncomingServerInstance,
  evaluateStalledRuns,
  markLocalRunAnchorActivity,
  RUN_STALL_WARN_MS,
  RUN_SYNC_STALE_BACKGROUND_MS,
  RUN_SYNC_STALE_MS,
  shouldApplyWorkitemDetailRuns,
  shouldEventResetLocalSilence,
  syncRuntimeAnchorFromRun,
  type EpochSingleFlightCoordinator,
  type RunRuntimeClockAnchor,
  type ServerInstanceTracker,
  type StalledRunInfo,
} from './utils/runStall';
import {
  applyUnsavedRunContext,
  countSupplementsDraft,
  extractRunSupplementsDraft,
  hasPendingRunContextSync,
  hasRunSupplementsClient,
  mergeConfirmedRunSnapshot,
  mergeRunContextPatches,
  reconcileActiveRunIds,
  reconcileAllRunsSnapshot,
  reconcileQueueMutationResponse,
  reconcileTaskDetailRuns,
  reconcileTaskRunsFromList,
  resolveDetailContextScope,
  stripNotesFromRunContextPatch,
  upsertTaskRunList,
  type RunContextPatch,
  type RunSupplementsDraft,
} from './utils/runContext';
import {
  createPatchWriter,
  createPrefsWriter,
  mergePrefs,
  type PrefsPatch,
} from './utils/workitemPrefs';
import { inspectPendingYunxiaoSync } from './utils/yunxiaoSync';
import {
  SCRATCH_REPO_ID,
  type CliInfo,
  type CrossReviewCheckpoint,
  type LinkedWorkspaceDraft,
  type LocalTaskInput,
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
  type RunStatus,
  type SafeSettings,
  type SafeTestEnvProfile,
  type SafeYunxiaoProfile,
  type StreamDeltaState,
  type TestVerdict,
  type ThemeMode,
  type UpdateCheckResult,
  type UpdateJobState,
  type UploadedAttachment,
  type UploadedImage,
  type WorkitemDetail,
  type WorkitemPrefs,
  type WorkitemSummary,
  type WorkspaceMode,
  type YunxiaoIdentity,
  type YunxiaoProject,
  type YunxiaoSprint,
  type YunxiaoTestDirectory,
  type YunxiaoTestRepo,
  type YunxiaoTestcaseSummary,
} from './types';

const SettingsModal = lazy(() => import('./components/SettingsModal').then(m => ({ default: m.SettingsModal })));
const CreateBugModal = lazy(() => import('./components/CreateBugModal').then(m => ({ default: m.CreateBugModal })));
const HelpGuideModal = lazy(() => import('./components/HelpGuideModal').then(m => ({ default: m.HelpGuideModal })));
const UpdateModal = lazy(() => import('./components/UpdateModal').then(m => ({ default: m.UpdateModal })));
const LocalTaskModal = lazy(() => import('./components/LocalTaskModal').then(m => ({ default: m.LocalTaskModal })));
const NewRunModal = lazy(() => import('./components/NewRunModal').then(m => ({ default: m.NewRunModal })));
const RunsDrawer = lazy(() => import('./components/RunsDrawer').then(m => ({ default: m.RunsDrawer })));
const TesthubSidebar = lazy(() => import('./components/TesthubSidebar').then(m => ({ default: m.TesthubSidebar })));
const DiffDeliveryPane = lazy(() => import('./components/DiffDeliveryPane').then(m => ({ default: m.DiffDeliveryPane })));
const RunStreamPane = lazy(() => import('./components/RunStreamPane').then(m => ({ default: m.RunStreamPane })));

const loadingPanel = <div role="status" className="p-3 text-xs text-[var(--ink-muted)]">加载中…</div>;
const loadingDialog = <div role="status" className="fixed inset-0 z-50 grid place-items-center bg-black/35 text-sm text-white">加载中…</div>;

function useOnceVisible(visible: boolean) {
  const [visited, setVisited] = useState(visible);
  useEffect(() => { if (visible) setVisited(true); }, [visible]);
  return visible || visited;
}

function mapIfChanged<T>(list: T[], transform: (item: T) => T): T[] {
  let result: T[] | undefined;
  for (let i = 0; i < list.length; i++) {
    const next = transform(list[i]);
    if (next !== list[i]) {
      result ??= list.slice();
      result[i] = next;
    }
  }
  return result ?? list;
}

function stableList<T>(prev: T[], next: T[]) {
  return prev.length === next.length && prev.every((item, index) => item === next[index]) ? prev : next;
}

function stableIds(prev: string[], incoming: string[]) {
  if (prev.length !== incoming.length) return incoming;
  const ids = new Set(incoming);
  return prev.every(id => ids.has(id)) ? prev : incoming;
}

function firstProjectItem(items: WorkitemSummary[]) {
  const cloud = items.filter(item => !item.isLocal);
  return cloud.find(item => item.isMine && !isClosedStatus(item.statusName))?.id
    ?? cloud[0]?.id ?? items[0]?.id ?? null;
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    if (v === 'true') return true;
    if (v === 'false') return false;
  } catch {
    // ignore
  }
  return fallback;
}

function readStoredStr(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function readStoredNum(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {
    // ignore
  }
  return fallback;
}

export default function App() {
  const [settings, setSettings] = useState<SafeSettings | null>(null);
  const [yunxiaoProfiles, setYunxiaoProfiles] = useState<SafeYunxiaoProfile[]>([]);
  const [testEnvProfiles, setTestEnvProfiles] = useState<SafeTestEnvProfile[]>([]);
  const testEnvProfilesRef = useRef<SafeTestEnvProfile[]>(testEnvProfiles);
  testEnvProfilesRef.current = testEnvProfiles;
  const [clis, setClis] = useState<CliInfo[]>([]);
  const [modelsCatalog, setModelsCatalog] = useState<RunnerModelsCatalog | null>(null);
  const [repos, setRepos] = useState<RepoRecord[]>([]);
  const [identity, setIdentity] = useState<YunxiaoIdentity | null>(null);
  const [projects, setProjects] = useState<YunxiaoProject[]>([]);
  const [sprints, setSprints] = useState<YunxiaoSprint[]>([]);
  const [projectId, setProjectId] = useState('');
  const [sprintId, setSprintId] = useState('');

  const [taskListSync] = useState(() => createLocalTaskListSync(api.listWorkitems));
  const [workitems, setWorkitems] = useState<WorkitemSummary[]>([]);
  const workitemsRef = useRef<WorkitemSummary[]>(workitems);
  workitemsRef.current = workitems;
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState('');
  const [detailLoadError, setDetailLoadError] = useState('');
  const lastSelectedByModeRef = useRef<{ projex: string | null; testhub: string | null }>({
    projex: null,
    testhub: null,
  });

  // Left sidebar mode: Yunxiao Projex workitems vs Yunxiao Testhub testcases (v1 read-only)
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(() =>
    readStoredStr('codeup_sidebarMode', 'projex') === 'testhub' ? 'testhub' : 'projex'
  );
  const sidebarModeRef = useRef<SidebarMode>(sidebarMode);
  sidebarModeRef.current = sidebarMode;
  useEffect(() => {
    try {
      localStorage.setItem('codeup_sidebarMode', sidebarMode);
    } catch {
      // ignore
    }
  }, [sidebarMode]);

  // Testhub state
  const [testRepos, setTestRepos] = useState<YunxiaoTestRepo[]>([]);
  const [selectedTestRepoId, setSelectedTestRepoId] = useState(() =>
    readStoredStr('codeup_testRepoId', '')
  );
  const [testDirectories, setTestDirectories] = useState<YunxiaoTestDirectory[]>([]);
  const [selectedTestDirId, setSelectedTestDirId] = useState('');
  const [testcases, setTestcases] = useState<YunxiaoTestcaseSummary[]>([]);
  const [testcasesTotal, setTestcasesTotal] = useState(0);
  const [testcasesPage, setTestcasesPage] = useState(1);
  const [testcaseKeyword, setTestcaseKeyword] = useState('');
  const [debouncedTestcaseKeyword, setDebouncedTestcaseKeyword] = useState('');
  const [testcaseOnlyMine, setTestcaseOnlyMine] = useState(() =>
    readStoredBool('codeup_testcaseOnlyMine', false)
  );
  const [loadingTestRepos, setLoadingTestRepos] = useState(false);
  const [loadingTestcases, setLoadingTestcases] = useState(false);
  const [testhubError, setTesthubError] = useState('');
  const [testhubReloadTick, setTesthubReloadTick] = useState(0);
  const testhubSearchInputRef = useRef<HTMLInputElement | null>(null);
  const testhubReposSeqRef = useRef(0);
  const testhubDirSeqRef = useRef(0);
  const testhubSearchSeqRef = useRef(0);
  const mergeIncomingListItemRunsRef = useRef<
    <
      T extends {
        latestRun?: RunRecord | null;
        latestTestRun?: RunRecord | null;
        hasCachedContext?: boolean;
      }
    >(
      item: T,
      wid: string,
      opts?: { preserveDeletedMarkers?: boolean }
    ) => T
  >((item) => item);
  const selectedTestRepoIdRef = useRef(selectedTestRepoId);
  selectedTestRepoIdRef.current = selectedTestRepoId;
  const TESTHUB_PER_PAGE = 50;

  useEffect(() => {
    try {
      localStorage.setItem('codeup_testRepoId', selectedTestRepoId);
    } catch {
      // ignore
    }
  }, [selectedTestRepoId]);

  useEffect(() => {
    try {
      localStorage.setItem('codeup_testcaseOnlyMine', String(testcaseOnlyMine));
    } catch {
      // ignore
    }
  }, [testcaseOnlyMine]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedTestcaseKeyword(testcaseKeyword.trim());
    }, 280);
    return () => window.clearTimeout(timer);
  }, [testcaseKeyword]);

  useEffect(() => {
    if (sidebarMode !== 'testhub') return;
    const onFocusSearch = () => {
      requestAnimationFrame(() => {
        testhubSearchInputRef.current?.focus();
        testhubSearchInputRef.current?.select();
      });
    };
    window.addEventListener('codeup:focus-search', onFocusSearch);
    return () => window.removeEventListener('codeup:focus-search', onFocusSearch);
  }, [sidebarMode]);

  useEffect(() => {
    if (sidebarMode !== 'testhub') return;
    const seq = ++testhubReposSeqRef.current;
    setLoadingTestRepos(true);
    setTesthubError('');
    void api
      .listTestRepos()
      .then((res) => {
        if (seq !== testhubReposSeqRef.current) return;
        const list = res.repos || [];
        setTestRepos(list);
        setSelectedTestRepoId((prev) => {
          if (prev && list.some((r) => r.id === prev)) return prev;
          return list[0]?.id || '';
        });
      })
      .catch((e) => {
        if (seq !== testhubReposSeqRef.current) return;
        setTesthubError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (seq === testhubReposSeqRef.current) setLoadingTestRepos(false);
      });
  }, [sidebarMode, testhubReloadTick]);

  useEffect(() => {
    if (sidebarMode !== 'testhub' || !selectedTestRepoId) {
      if (!selectedTestRepoId) setTestDirectories([]);
      return;
    }
    const seq = ++testhubDirSeqRef.current;
    void api
      .listTestDirectories(selectedTestRepoId)
      .then((res) => {
        if (seq !== testhubDirSeqRef.current) return;
        setTestDirectories(res.directories || []);
      })
      .catch(() => {
        if (seq !== testhubDirSeqRef.current) return;
        setTestDirectories([]);
      });
  }, [sidebarMode, selectedTestRepoId, testhubReloadTick]);

  useEffect(() => {
    if (sidebarMode !== 'testhub' || !selectedTestRepoId) {
      if (!selectedTestRepoId) {
        setTestcases([]);
        setTestcasesTotal(0);
      }
      return;
    }
    const seq = ++testhubSearchSeqRef.current;
    setLoadingTestcases(true);
    setTesthubError('');
    void api
      .searchTestcases(selectedTestRepoId, {
        directoryId: selectedTestDirId || undefined,
        keyword: debouncedTestcaseKeyword || undefined,
        onlyMine: testcaseOnlyMine,
        page: testcasesPage,
        perPage: TESTHUB_PER_PAGE,
      })
      .then((res) => {
        if (seq !== testhubSearchSeqRef.current) return;
        const items = (res.items || []).map((item) =>
          mergeIncomingListItemRunsRef.current(item, item.workitemId)
        );
        setTestcases(items);
        setTestcasesTotal(res.total || 0);
      })
      .catch((e) => {
        if (seq !== testhubSearchSeqRef.current) return;
        setTesthubError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (seq === testhubSearchSeqRef.current) setLoadingTestcases(false);
      });
  }, [
    sidebarMode,
    selectedTestRepoId,
    selectedTestDirId,
    debouncedTestcaseKeyword,
    testcaseOnlyMine,
    testcasesPage,
    testhubReloadTick,
  ]);

  const handleSelectTestRepo = useCallback(
    (nextRepoId: string, opts?: { preserveSelection?: boolean }) => {
      const changedRepo = selectedTestRepoIdRef.current !== nextRepoId;
      selectedTestRepoIdRef.current = nextRepoId;
      setSelectedTestRepoId(nextRepoId);
      setSelectedTestDirId('');
      setTestcasesPage(1);
      if (changedRepo) {
        setTestcases([]);
        setTestcasesTotal(0);
        setTestDirectories([]);
      }
      if (!opts?.preserveSelection) {
        const expectedPrefix = nextRepoId ? `tc:${nextRepoId}:` : '';
        const savedTc = lastSelectedByModeRef.current.testhub;
        if (savedTc && (!expectedPrefix || !savedTc.startsWith(expectedPrefix))) {
          lastSelectedByModeRef.current.testhub = null;
        }
        const curId = selectedWorkitemIdRef.current;
        if (curId && curId.startsWith('tc:') && (!expectedPrefix || !curId.startsWith(expectedPrefix))) {
          setSelectedWorkitemId(null);
        }
      }
    },
    []
  );

  const handleSelectTestDir = useCallback((dirId: string) => {
    setSelectedTestDirId(dirId);
    setTestcasesPage(1);
  }, []);

  const handleTestcaseKeywordChange = useCallback((kw: string) => {
    setTestcaseKeyword(kw);
    setTestcasesPage(1);
  }, []);

  const handleTestcaseOnlyMineChange = useCallback((v: boolean) => {
    setTestcaseOnlyMine(v);
    setTestcasesPage(1);
  }, []);

  // Theme mode (light / dark / system) persisted in localStorage
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const raw = readStoredStr('codeup_theme', 'system');
    return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system';
  });
  const [systemPrefersDark, setSystemPrefersDark] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    setSystemPrefersDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const isDark = themeMode === 'dark' || (themeMode === 'system' && systemPrefersDark);

  useEffect(() => {
    const root = document.documentElement;
    const prevDark = root.classList.contains('dark');
    if (prevDark !== isDark) {
      root.classList.add('theme-switching');
      root.classList.toggle('dark', isDark);
      void root.offsetHeight;
      requestAnimationFrame(() => root.classList.remove('theme-switching'));
    }
    try {
      localStorage.setItem('codeup_theme', themeMode);
    } catch {
      // ignore
    }
  }, [isDark, themeMode]);

  const handleToggleTheme = useCallback(() => {
    setThemeMode((prev) => {
      const currentlyDark = prev === 'dark' || (prev === 'system' && systemPrefersDark);
      return currentlyDark ? 'light' : 'dark';
    });
  }, [systemPrefersDark]);

  // Resizable & collapsible sidebar state (new default 304px; respects existing stored width)
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredNum('codeup_sidebarWidth', 304, 240, 560)
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    readStoredBool('codeup_sidebarCollapsed', false)
  );
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;

  useEffect(() => {
    try {
      localStorage.setItem('codeup_sidebarWidth', String(sidebarWidth));
      localStorage.setItem('codeup_sidebarCollapsed', String(sidebarCollapsed));
    } catch {
      // ignore
    }
  }, [sidebarWidth, sidebarCollapsed]);

  const hasOpenOverlayRef = useRef(false);
  const showStep3TabRef = useRef(true);

  // Global keyboard shortcuts: Ctrl+B (sidebar), Ctrl+K (focus search), Alt+1/2/3 (workspace tabs)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (hasOpenOverlayRef.current || document.querySelector('[data-codeup-overlay="true"]')) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 'b') {
          e.preventDefault();
          setSidebarCollapsed((v) => !v);
          return;
        }
        if (key === 'k') {
          e.preventDefault();
          setSidebarCollapsed(false);
          window.dispatchEvent(new CustomEvent('codeup:focus-search'));
          return;
        }
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const target = e.target as HTMLElement | null;
        const isEditable =
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable);
        if (isEditable) return;
        if (e.key === '1' || e.code === 'Digit1') {
          e.preventDefault();
          setWorkspaceTab('context');
        } else if (e.key === '2' || e.code === 'Digit2') {
          e.preventDefault();
          setWorkspaceTab('stream');
        } else if ((e.key === '3' || e.code === 'Digit3') && showStep3TabRef.current) {
          e.preventDefault();
          setWorkspaceTab('diff');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const sidebarResizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      sidebarResizeCleanupRef.current?.();
    };
  }, []);

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((v) => !v);
  }, []);

  const handleResetSidebarWidth = useCallback(() => {
    setSidebarWidth(304);
  }, []);

  const handleStartSidebarResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    sidebarResizeCleanupRef.current?.();
    const startX = e.clientX;
    const startW = sidebarWidthRef.current;
    setIsResizingSidebar(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      const next = Math.min(560, Math.max(240, startW + (ev.clientX - startX)));
      setSidebarWidth(next);
    };
    const cleanup = () => {
      setIsResizingSidebar(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      window.removeEventListener('blur', cleanup);
      sidebarResizeCleanupRef.current = null;
    };

    sidebarResizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    window.addEventListener('blur', cleanup);
  }, []);

  // Persisted sidebar filters
  const [search, setSearch] = useState('');
  const [onlyActiveRuns, setOnlyActiveRuns] = useState(false);
  const [localCollapsed, setLocalCollapsed] = useState(() =>
    readStoredBool('codeup-auto:local-tasks-collapsed', false)
  );
  const [onlyMine, setOnlyMine] = useState(() => readStoredBool('codeup_onlyMine', true));
  const [hideClosed, setHideClosed] = useState(() => readStoredBool('codeup_hideClosed', true));
  const [categoryFilter, setCategoryFilter] = useState(() =>
    readStoredStr('codeup_categoryFilter', 'ALL')
  );
  const [statusFilters, setStatusFilters] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('codeup_statusFilters');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      // ignore
    }
    return [];
  });

  useEffect(() => {
    try {
      localStorage.setItem('codeup_onlyMine', String(onlyMine));
      localStorage.setItem('codeup-auto:local-tasks-collapsed', String(localCollapsed));
      localStorage.setItem('codeup_hideClosed', String(hideClosed));
      localStorage.setItem('codeup_categoryFilter', categoryFilter);
      localStorage.setItem('codeup_statusFilters', JSON.stringify(statusFilters));
    } catch {
      // ignore
    }
  }, [onlyMine, localCollapsed, hideClosed, categoryFilter, statusFilters]);

  // Mobile single-column navigation state (< md): starts on full-width list view
  const [mobilePane, setMobilePane] = useState<'list' | 'workspace'>('list');

  // Selected workitem & runs
  const [selectedWorkitemId, setSelectedWorkitemId] = useState<string | null>(null);
  useEffect(() => {
    if (!selectedWorkitemId) {
      setMobilePane('list');
    }
  }, [selectedWorkitemId]);
  const [detail, setDetail] = useState<WorkitemDetail | null>(null);
  const [workitemPrefs, setWorkitemPrefs] = useState<WorkitemPrefs | null>(null);
  const workitemPrefsRef = useRef<WorkitemPrefs | null>(null);
  const workitemPrefsOwnerIdRef = useRef<string | null>(null);
  const retestReqSeqRef = useRef(0);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [taskRuns, setTaskRuns] = useState<RunRecord[]>([]);
  const taskRunsRef = useRef<RunRecord[]>([]);
  taskRunsRef.current = taskRuns;
  const recentlyDeletedRunIdsRef = useRef<Set<string>>(new Set());
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<RunRecord | null>(null);
  const [activeRunBugs, setActiveRunBugs] = useState<RunBugRecord[]>([]);
  const [workitemBugs, setWorkitemBugs] = useState<RunBugRecord[]>([]);
  const [serverCrossCheckpoint, setServerCrossCheckpoint] = useState<{
    runId: string;
    cp: CrossReviewCheckpoint | null;
  } | null>(null);
  const [runEvents, setRunEvents] = useState<RunEventRecord[]>([]);
  const runEventsRef = useRef<RunEventRecord[]>([]);
  const [runEventsMeta, setRunEventsMeta] = useState<RunEventsMeta | null>(null);
  const runEventsMetaRef = useRef<RunEventsMeta | null>(null);
  runEventsMetaRef.current = runEventsMeta;
  const [loadingOlderEvents, setLoadingOlderEvents] = useState(false);
  const [runQueue, setRunQueue] = useState<QueuedFollowupItem[]>([]);
  const runQueueRef = useRef<QueuedFollowupItem[]>([]);
  runQueueRef.current = runQueue;
  const optimisticHiddenQueueIdsRef = useRef<Map<string, Set<string>>>(new Map());
  const latestQueueSnapshotRef = useRef<{ runId: string; queue: QueuedFollowupItem[] } | null>(null);
  const idleQueueFetchSeqRef = useRef(0);

  const applyServerQueue = useCallback((runId: string, incoming: QueuedFollowupItem[]) => {
    idleQueueFetchSeqRef.current += 1;
    latestQueueSnapshotRef.current = { runId, queue: incoming };
    const hidden = optimisticHiddenQueueIdsRef.current.get(runId);
    if (!hidden || hidden.size === 0) {
      setRunQueue(incoming);
      return;
    }
    setRunQueue(incoming.filter((it) => !hidden.has(it.id)));
  }, []);
  const [streamingDelta, publishDelta] = useState<StreamDeltaState | null>(null);
  const latestDeltaRef = useRef<StreamDeltaState | null>(null);
  const streamVisibleRef = useRef(false);
  const setStreamingDelta = useCallback((next: StreamDeltaState | null) => {
    const previous = latestDeltaRef.current;
    latestDeltaRef.current = next;
    if (streamVisibleRef.current || !next || previous?.crossSessionId !== next.crossSessionId || previous?.label !== next.label) {
      publishDelta(next);
    }
  }, []);
  const [diffRefreshSeq, setDiffRefreshSeq] = useState(0);
  const [allRuns, setAllRuns] = useState<RunRecord[]>([]);
  const allRunsRef = useRef<RunRecord[]>(allRuns);
  allRunsRef.current = allRuns;
  const [globalRunningIds, setGlobalRunningIds] = useState<string[]>([]);
  const [runsDrawerOpen, setRunsDrawerOpen] = useState(false);

  // Desktop Notification toggle
  const notificationSupported = typeof window !== 'undefined' && 'Notification' in window;
  const [notificationsEnabled, setNotificationsEnabled] = useState(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return false;
    return (
      readStoredBool('codeup_desktopNotifications', false) && Notification.permission === 'granted'
    );
  });

  // Launcher controls (hydrated per workitem from SQLite workitem_prefs, falling back to last_used_*)
  const [selectedRepoId, setSelectedRepoId] = useState('');
  const [selectedTestEnvId, setSelectedTestEnvId] = useState('');
  const [selectedRunner, setSelectedRunner] = useState<RunnerType>('agy');
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedEffort, setSelectedEffort] = useState('');
  const [selectedPermission, setSelectedPermission] = useState<PermissionMode>('workspace');
  const [selectedWorkspaceMode, setSelectedWorkspaceMode] = useState<WorkspaceMode>('worktree');
  const [baseBranchOverride, setBaseBranchOverride] = useState('develop');
  const [linkedWorkspaces, setLinkedWorkspaces] = useState<LinkedWorkspaceDraft[]>([]);
  // FE-P1-4: Keep linkedWorkspaces pruned whenever repos reload (e.g. repo deleted in Settings) or primary changes
  useEffect(() => {
    setLinkedWorkspaces((prev) => {
      if (prev.length === 0) return prev;
      if (selectedRepoId === SCRATCH_REPO_ID) return [];
      const validIds = new Set(repos.map((r) => r.id));
      const filtered = prev.filter((w) => w.repoId !== selectedRepoId && validIds.has(w.repoId));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [repos, selectedRepoId]);
  const [userNotesMap, setUserNotesMap] = useState<Record<string, string>>({});
  const [userImagesMap, setUserImagesMap] = useState<Record<string, UploadedImage[]>>({});
  const [userAttachmentsMap, setUserAttachmentsMap] = useState<
    Record<string, UploadedAttachment[]>
  >({});
  const [launching, setLaunching] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<'context' | 'stream' | 'diff'>('context');
  useLayoutEffect(() => {
    streamVisibleRef.current = workspaceTab === 'stream';
    if (streamVisibleRef.current) publishDelta(latestDeltaRef.current);
  }, [workspaceTab]);
  const [newRunModalOpen, setNewRunModalOpen] = useState(false);
  const [newRunModalError, setNewRunModalError] = useState('');
  const [bugModalState, setBugModalState] = useState<{
    open: boolean;
    reportMarkdown?: string;
    reportEventSeq?: number;
  }>({
    open: false,
  });

  useEffect(() => {
    setNewRunModalOpen(false);
    setNewRunModalError('');
    setBugModalState({ open: false });
    setActiveRunBugs([]);
  }, [selectedWorkitemId]);

  // Modals & notifications
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('repos');
  const [settingsPresetGroup, setSettingsPresetGroup] = useState<PresetGroupType>('task');
  const [focusPresetsToken, setFocusPresetsToken] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpSection, setHelpSection] = useState<HelpGuideSection>('quickstart');
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const updateModalOpenRef = useRef(updateModalOpen);
  updateModalOpenRef.current = updateModalOpen;
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateJob, setUpdateJob] = useState<UpdateJobState | null>(null);
  const [dismissedUpdateKey, setDismissedUpdateKey] = useState<string>(() => {
    try {
      return localStorage.getItem(DISMISSED_UPDATE_KEY_STORAGE) || '';
    } catch {
      return '';
    }
  });
  const [sessionDismissedUpdateKey, setSessionDismissedUpdateKey] = useState('');
  const updateCoordinatorRef = useRef<UpdateCheckCoordinator | null>(null);
  const upgradedVersionNotifiedRef = useRef(false);
  const [localTaskEditor, setLocalTaskEditor] = useState<'create' | WorkitemDetail | null>(null);
  const localTaskEditorRef = useRef(localTaskEditor);
  localTaskEditorRef.current = localTaskEditor;
  const [bannerError, setBannerError] = useState('');
  const [stalledByRunId, setStalledByRunId] = useState<Record<string, StalledRunInfo>>({});
  const [serverSyncDegraded, setServerSyncDegraded] = useState(false);
  const runtimeAnchorsRef = useRef<Map<string, RunRuntimeClockAnchor>>(new Map());
  const notifiedStallKeysRef = useRef<Set<string>>(new Set());
  const serverInstanceTrackerRef = useRef<ServerInstanceTracker>(createServerInstanceTracker());
  const lastSuccessfulSyncPerfMsRef = useRef<number>(0);
  const lastStallConfirmReqPerfMsRef = useRef<number>(0);
  const refreshAllRunsCoordinatorRef = useRef<EpochSingleFlightCoordinator<void>>(
    createEpochSingleFlight<void>()
  );
  const refreshAllRunsRef = useRef<(opts?: { timeoutMs?: number }) => Promise<void>>(async () => {});
  const stalledByRunIdRef = useRef<Record<string, StalledRunInfo>>(stalledByRunId);
  stalledByRunIdRef.current = stalledByRunId;
  const serverSyncDegradedRef = useRef(serverSyncDegraded);
  serverSyncDegradedRef.current = serverSyncDegraded;
  const recomputeStalledRunsRef = useRef<(runs: RunRecord[], degraded: boolean) => void>(() => {});
  const [onboardingDismissed, setOnboardingDismissed] = useState(() =>
    readStoredBool('codeup_onboardingDismissed', false)
  );
  const hasOpenOverlay =
    settingsOpen ||
    helpOpen ||
    updateModalOpen ||
    localTaskEditor !== null ||
    runsDrawerOpen ||
    newRunModalOpen ||
    bugModalState.open;
  hasOpenOverlayRef.current = hasOpenOverlay;

  // Keep refs to latest settings/repos/filters for clean hydration & stable callbacks
  const identityScopeRef = useRef('');
  identityScopeRef.current = identity
    ? identity.mode === 'mock'
      ? 'mock'
      : `${identity.profileId || ''}:${identity.orgId || ''}`
    : '';
  const committedWorkitemsScopeRef = useRef<string | null>(null);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const sprintIdRef = useRef(sprintId);
  sprintIdRef.current = sprintId;
  const settingsRef = useRef<SafeSettings | null>(null);
  const reposRef = useRef<RepoRecord[]>([]);
  const userNotesMapRef = useRef<Record<string, string>>(userNotesMap);
  const userImagesMapRef = useRef<Record<string, UploadedImage[]>>(userImagesMap);
  const userAttachmentsMapRef = useRef<Record<string, UploadedAttachment[]>>(userAttachmentsMap);
  userNotesMapRef.current = userNotesMap;
  userImagesMapRef.current = userImagesMap;
  userAttachmentsMapRef.current = userAttachmentsMap;
  const latestLaunchCfgRef = useRef({
    repoId: selectedRepoId,
    testEnvId: selectedTestEnvId,
    workspaceMode: selectedWorkspaceMode,
    baseBranch: baseBranchOverride,
    linkedWorkspaces,
    runner: selectedRunner,
    model: selectedModel,
    effort: selectedEffort,
    permissionMode: selectedPermission,
  });
  latestLaunchCfgRef.current = {
    repoId: selectedRepoId,
    testEnvId: selectedTestEnvId,
    workspaceMode: selectedWorkspaceMode,
    baseBranch: baseBranchOverride,
    linkedWorkspaces,
    runner: selectedRunner,
    model: selectedModel,
    effort: selectedEffort,
    permissionMode: selectedPermission,
  };
  const detailReqSeqRef = useRef(0);
  const listReqSeqRef = useRef(0);
  const loadingListRef = useRef(loadingList);
  loadingListRef.current = loadingList;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const lastWorkitemsSyncAtRef = useRef(0);
  const silentWorkitemsRefreshInFlightRef = useRef(false);
  const selectedWorkitemIdRef = useRef<string | null>(selectedWorkitemId);
  selectedWorkitemIdRef.current = selectedWorkitemId;
  const [prefsWriter] = useState(() => createPrefsWriter(api.saveWorkitemPrefs));
  // Stores ONLY pure server-confirmed RunRecord snapshots (NEVER overlays optimistic unsaved edits)
  const confirmedRunCacheRef = useRef<Map<string, RunRecord>>(new Map());
  // Tracks monotonic observation seq for runs seen via SSE/mutations so stale listRuns() never drops them
  const runLifecycleSeqRef = useRef(0);
  const runObservedSeqRef = useRef<Map<string, number>>(new Map());
  const scopeUploadPromisesRef = useRef<Map<string, Set<Promise<void>>>>(new Map());
  const detailNotesFlushRef = useRef<(() => void) | null>(null);
  const applyMergedRunRef = useRef<(run: RunRecord) => RunRecord | null>(() => null);
  const stashedNewRunDraftRef = useRef<{
    workitemId: string;
    draft: RunSupplementsDraft;
    reopenOnSettingsClose: boolean;
  } | null>(null);
  const [runNotesConflicts, setRunNotesConflicts] = useState<
    Record<string, { localNotes: string; serverNotes: string }>
  >({});
  const runNotesConflictsRef = useRef<
    Record<string, { localNotes: string; serverNotes: string }>
  >({});
  runNotesConflictsRef.current = runNotesConflicts;
  const [runContextWriter] = useState(() =>
    createPatchWriter<RunContextPatch, { ok: boolean; run: RunRecord }>(
      (runId, patch) => api.updateRunContext(runId, patch),
      {
        errorLabel: '会话补充保存失败',
        mergePatches: mergeRunContextPatches,
        // Fires strictly AFTER entry.active is cleared so multi-tab higher revisions converge cleanly
        onSaved: (_runId, res) => {
          applyMergedRunRef.current(res.run);
        },
        // On HTTP 409 text conflict, NEVER auto-rebase & silently overwrite on future flushes!
        // Strip ONLY `user_notes`/`base_user_notes` into explicit conflict UI state, keep any
        // non-conflicting image/attachment deltas in queue, and apply server latest AFTER replacing pending.
        onError: (runId, error, failedPatch, newerPending) => {
          const errObj = error as {
            status?: number;
            data?: { conflict?: boolean; run?: RunRecord };
          };
          if (errObj?.status === 409 && errObj?.data?.conflict && errObj?.data?.run) {
            const latestServerRun = errObj.data.run;
            const preservedLocalNotes =
              newerPending?.user_notes ?? failedPatch.user_notes ?? '';
            const nextConflict = {
              localNotes: preservedLocalNotes,
              serverNotes: latestServerRun.user_notes || '',
            };
            runNotesConflictsRef.current = {
              ...runNotesConflictsRef.current,
              [runId]: nextConflict,
            };
            setRunNotesConflicts((prev) => ({
              ...prev,
              [runId]: nextConflict,
            }));
            const failedNonText = stripNotesFromRunContextPatch(failedPatch);
            const newerNonText = stripNotesFromRunContextPatch(newerPending);
            const replacePending =
              failedNonText && newerNonText
                ? mergeRunContextPatches(failedNonText, newerNonText)
                : newerNonText || failedNonText;
            return {
              replacePending,
              retryReplacedPending: Boolean(replacePending),
              afterReplace: () => {
                applyMergedRunRef.current(latestServerRun);
              },
            };
          }
          return undefined;
        },
        onBackgroundError: (runId, error) => {
          if (!recentlyDeletedRunIdsRef.current.has(runId)) {
            setBannerError(error instanceof Error ? error.message : String(error));
          }
        },
      }
    )
  );
  const editsDuringLoadRef = useRef<{
    id: string;
    patch: PrefsPatch;
    local?: Partial<WorkitemDetail>;
  } | null>(null);
  const notificationsEnabledRef = useRef(notificationsEnabled);
  const runStatusMapRef = useRef<Record<string, RunStatus>>({});
  const notifiedRunKeysRef = useRef<Set<string>>(new Set());
  const globalRunningIdsRef = useRef<string[]>(globalRunningIds);
  globalRunningIdsRef.current = globalRunningIds;
  const [notifToast, setNotifToast] = useState<{
    tone: 'ok' | 'warn' | 'info';
    text: string;
    loading?: boolean;
  } | null>(null);
  const notifToastTimerRef = useRef<number | null>(null);
  const clearNotifToast = useCallback(() => {
    if (notifToastTimerRef.current) {
      window.clearTimeout(notifToastTimerRef.current);
      notifToastTimerRef.current = null;
    }
    setNotifToast(null);
  }, []);
  const showNotifToast = useCallback(
    (tone: 'ok' | 'warn' | 'info', text: string, durationMs = 5000, loading = false) => {
      setNotifToast({ tone, text, loading });
      if (notifToastTimerRef.current) {
        window.clearTimeout(notifToastTimerRef.current);
        notifToastTimerRef.current = null;
      }
      if (durationMs > 0) {
        notifToastTimerRef.current = window.setTimeout(() => {
          setNotifToast(null);
          notifToastTimerRef.current = null;
        }, durationMs);
      }
    },
    []
  );
  const [deletingRunIds, setDeletingRunIds] = useState<string[]>([]);
  const deletingRunIdsRef = useRef<Set<string>>(new Set());
  const [deletingTaskIds, setDeletingTaskIds] = useState<string[]>([]);
  const deletingTaskIdsRef = useRef<Set<string>>(new Set());
  const deletedLocalTaskIdsRef = useRef<Set<string>>(new Set());
  const resyncActiveRunRef = useRef<(reqRunId: string) => Promise<void>>(async () => {});
  const [updatingStatusIds, setUpdatingStatusIds] = useState<string[]>([]);
  const updatingStatusIdsRef = useRef<Set<string>>(new Set());
  const [uploadingDetailFiles, setUploadingDetailFiles] = useState(false);
  const [activeRunWorktreeExists, setActiveRunWorktreeExists] = useState(true);
  const [activeRunMissingWorkspaceIds, setActiveRunMissingWorkspaceIds] = useState<string[]>([]);
  const [loadingActiveRun, setLoadingActiveRun] = useState(false);
  const [runLoadError, setRunLoadError] = useState('');
  const activeRunRef = useRef<RunRecord | null>(null);
  activeRunRef.current = activeRun;
  useEffect(() => {
    return () => {
      if (notifToastTimerRef.current) window.clearTimeout(notifToastTimerRef.current);
    };
  }, []);
  const pendingRunSelectRef = useRef<{
    workitemId: string;
    runId: string;
    tab: 'stream' | 'diff';
  } | null>(null);
  const selectRunHandlerRef = useRef<(run: RunRecord, tab: 'stream' | 'diff') => void>(() => {});
  settingsRef.current = settings;
  reposRef.current = repos;
  const clisRef = useRef<CliInfo[]>(clis);
  clisRef.current = clis;
  const selectedRunnerRef = useRef<RunnerType>(selectedRunner);
  selectedRunnerRef.current = selectedRunner;
  notificationsEnabledRef.current = notificationsEnabled;

  const fireDesktopNotification = useCallback((run: RunRecord, payload: RunNotificationPayload) => {
    if (
      !notificationsEnabledRef.current ||
      typeof Notification === 'undefined' ||
      Notification.permission !== 'granted'
    ) {
      return;
    }
    try {
      const notif = new Notification(payload.title, {
        body: payload.body,
        tag: payload.tag,
      });
      notif.onclick = () => {
        window.focus();
        selectRunHandlerRef.current(run, payload.targetTab);
        notif.close();
      };
      notif.onerror = () => {
        console.warn('[codeup-auto] Desktop notification failed to display:', payload.title);
      };
    } catch (err) {
      console.warn('[codeup-auto] Failed to create Notification:', err);
    }
  }, []);

  const observeRunStatus = useCallback(
    (updated: RunRecord) => {
      const payload = observeRunStatusTransition(
        runStatusMapRef.current,
        notifiedRunKeysRef.current,
        updated
      );
      if (payload) {
        fireDesktopNotification(updated, payload);
      }
    },
    [fireDesktopNotification]
  );

  const observeServerInstanceId = useCallback(
    (
      incomingId?: string,
      opts?: { requestEpoch?: number; isLiveStreamHello?: boolean }
    ): 'stale' | 'unchanged' | 'switched' => {
      const tracker = serverInstanceTrackerRef.current;
      const hadPrev = Boolean(tracker.currentInstanceId);
      const outcome = evaluateIncomingServerInstance(tracker, incomingId, opts);
      if (outcome === 'switched') {
        // Invalidate/abort any pre-restart single-flight listRuns request so post-restart refreshes
        // NEVER piggyback on (and get discarded with) an obsolete pre-restart Promise!
        refreshAllRunsCoordinatorRef.current.invalidateBefore(tracker.epoch);
      }
      if (outcome === 'switched' && hadPrev) {
        const clean = tracker.currentInstanceId;
        // Server restarted: clear pre-restart monotonic anchors and stall flags cleanly
        runtimeAnchorsRef.current.clear();
        for (const [id, cached] of confirmedRunCacheRef.current.entries()) {
          if (cached.runtime && cached.runtime.serverInstanceId !== clean) {
            const { runtime: _oldRt, ...rest } = cached;
            confirmedRunCacheRef.current.set(id, rest);
          }
        }
        setStalledByRunId((prevStalled) =>
          Object.keys(prevStalled).length > 0 ? {} : prevStalled
        );
      }
      return outcome;
    },
    []
  );

  const recomputeStalledRuns = useCallback(
    (runs: RunRecord[], degraded: boolean) => {
      const nowPerf = performance.now();
      const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
      const syncStaleLimitMs = isVisible ? RUN_SYNC_STALE_MS : RUN_SYNC_STALE_BACKGROUND_MS;
      const { stalledByRunId: nextMap, newNotifications, needsConfirmationRunIds, syncStale } =
        evaluateStalledRuns({
          runs,
          anchors: runtimeAnchorsRef.current,
          notifiedKeys: notifiedStallKeysRef.current,
          nowPerfMs: nowPerf,
          serverSyncDegraded: degraded,
          lastSuccessfulSyncPerfMs: lastSuccessfulSyncPerfMsRef.current,
          syncStaleLimitMs,
        });
      if (syncStale && !degraded && globalRunningIdsRef.current.length > 0) {
        setServerSyncDegraded(true);
      }
      setStalledByRunId((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(nextMap);
        if (
          prevKeys.length === nextKeys.length &&
          nextKeys.every((k) => {
            const a = prev[k];
            const b = nextMap[k];
            return (
              a &&
              b &&
              Math.floor(a.silentMs / 60_000) === Math.floor(b.silentMs / 60_000) &&
              a.attemptId === b.attemptId &&
              a.progressSeq === b.progressSeq &&
              a.lastEventTitle === b.lastEventTitle
            );
          })
        ) {
          return prev;
        }
        return nextMap;
      });
      if (
        needsConfirmationRunIds.length > 0 &&
        !degraded &&
        !syncStale &&
        nowPerf - lastStallConfirmReqPerfMsRef.current >= 15_000
      ) {
        // Confirm fresh server state BEFORE firing a brand-new stall alert (cooldown-guarded)
        lastStallConfirmReqPerfMsRef.current = nowPerf;
        void refreshAllRunsRef.current({ timeoutMs: 8_000 });
      }
      for (const item of newNotifications) {
        showNotifToast('warn', item.payload.title, 8000);
        fireDesktopNotification(item.run, item.payload);
      }
    },
    [fireDesktopNotification, showNotifToast]
  );
  recomputeStalledRunsRef.current = recomputeStalledRuns;

  const mergeIncomingRun = useCallback(
    (
      incoming: RunRecord,
      opts?: { recordObserved?: boolean; authoritativeSnapshot?: boolean }
    ): RunRecord | null => {
      if (recentlyDeletedRunIdsRef.current.has(incoming.id)) return null;
      const tracker = serverInstanceTrackerRef.current;
      // Reject runtime payload belonging to a retired pre-restart server instance so delayed
      // responses or cached snapshots can never re-introduce obsolete runtime state.
      const incomingRuntimeIsRetired = Boolean(
        incoming.runtime?.serverInstanceId &&
          tracker.retiredInstanceIds.has(incoming.runtime.serverInstanceId)
      );
      const sanitizedIncoming = incomingRuntimeIsRetired
        ? (() => {
            const { runtime: _staleRt, ...rest } = incoming;
            return rest as RunRecord;
          })()
        : incoming;
      const prevConfirmed = confirmedRunCacheRef.current.get(sanitizedIncoming.id);
      const confirmed = mergeConfirmedRunSnapshot(prevConfirmed, sanitizedIncoming, {
        authoritativeSnapshot: opts?.authoritativeSnapshot && !incomingRuntimeIsRetired,
      });
      const incomingRuntimeWon = Boolean(
        sanitizedIncoming.runtime && confirmed.runtime === sanitizedIncoming.runtime
      );
      if (incomingRuntimeWon && sanitizedIncoming.runtime?.serverInstanceId) {
        observeServerInstanceId(sanitizedIncoming.runtime.serverInstanceId);
      }
      // Persist ONLY the pure server-confirmed snapshot (never pollute with optimistic unsaved fields)
      confirmedRunCacheRef.current.set(confirmed.id, confirmed);
      const syncRes = syncRuntimeAnchorFromRun(
        runtimeAnchorsRef.current,
        confirmed,
        performance.now(),
        {
          currentServerInstanceId: tracker.currentInstanceId || undefined,
          authoritativeSnapshot: opts?.authoritativeSnapshot && !incomingRuntimeIsRetired,
          incomingRuntimeWon,
        }
      );
      const hasStaleWarning = Boolean(stalledByRunIdRef.current[confirmed.id]);
      if (
        hasStaleWarning &&
        (confirmed.status !== 'running' ||
          syncRes.cleared ||
          syncRes.progressed ||
          (incomingRuntimeWon &&
            confirmed.runtime &&
            confirmed.runtime.silentForMs < RUN_STALL_WARN_MS))
      ) {
        setStalledByRunId((prev) => {
          if (!prev[confirmed.id]) return prev;
          const next = { ...prev };
          delete next[confirmed.id];
          return next;
        });
      }
      if (opts?.recordObserved) {
        runObservedSeqRef.current.set(confirmed.id, ++runLifecycleSeqRef.current);
      }
      // Keep any open text conflict banner's server preview synced with newer SSE snapshots
      const existingConflict = runNotesConflictsRef.current[confirmed.id];
      if (existingConflict && existingConflict.serverNotes !== (confirmed.user_notes || '')) {
        const updatedConflict = {
          ...existingConflict,
          serverNotes: confirmed.user_notes || '',
        };
        runNotesConflictsRef.current = {
          ...runNotesConflictsRef.current,
          [confirmed.id]: updatedConflict,
        };
        setRunNotesConflicts((prev) =>
          prev[confirmed.id] ? { ...prev, [confirmed.id]: updatedConflict } : prev
        );
      }
      return applyUnsavedRunContext(confirmed, runContextWriter.unsaved(confirmed.id));
    },
    [observeServerInstanceId, runContextWriter]
  );

  const collectRunsObservedAfter = useCallback((startSeq: number): Set<string> => {
    const ids = new Set<string>();
    for (const [id, seq] of runObservedSeqRef.current.entries()) {
      if (seq > startSeq) ids.add(id);
    }
    return ids;
  }, []);

  const hasWorkitemPrefsSupplements = useCallback((wid: string): boolean => {
    return Boolean(
      (userNotesMapRef.current[wid] || '').trim() ||
        (userImagesMapRef.current[wid]?.length || 0) > 0 ||
        (userAttachmentsMapRef.current[wid]?.length || 0) > 0
    );
  }, []);

  const mergeIncomingListItemRuns = useCallback(
    <
      T extends {
        latestRun?: RunRecord | null;
        latestTestRun?: RunRecord | null;
        hasCachedContext?: boolean;
      }
    >(
      item: T,
      wid: string,
      opts?: { preserveDeletedMarkers?: boolean }
    ): T => {
      const nextLatest = item.latestRun
        ? mergeIncomingRun(item.latestRun) ??
          (opts?.preserveDeletedMarkers ? item.latestRun : null)
        : item.latestRun ?? null;
      const nextLatestTest = item.latestTestRun
        ? mergeIncomingRun(item.latestTestRun) ??
          (opts?.preserveDeletedMarkers ? item.latestTestRun : null)
        : item.latestTestRun ?? null;
      const nextHasCachedContext =
        item.hasCachedContext !== undefined
          ? nextLatest && !recentlyDeletedRunIdsRef.current.has(nextLatest.id)
            ? hasRunSupplementsClient(nextLatest)
            : item.latestRun && (!nextLatest || recentlyDeletedRunIdsRef.current.has(nextLatest.id))
              ? hasWorkitemPrefsSupplements(wid)
              : item.hasCachedContext
          : undefined;
      if (
        nextLatest === item.latestRun &&
        nextLatestTest === item.latestTestRun &&
        nextHasCachedContext === item.hasCachedContext
      ) {
        return item;
      }
      return {
        ...item,
        latestRun: nextLatest,
        latestTestRun: nextLatestTest,
        ...(nextHasCachedContext !== undefined ? { hasCachedContext: nextHasCachedContext } : {}),
      };
    },
    [hasWorkitemPrefsSupplements, mergeIncomingRun]
  );
  mergeIncomingListItemRunsRef.current = mergeIncomingListItemRuns;

  const refreshAllRuns = useCallback(async (opts?: { timeoutMs?: number }) => {
    const listReqEpoch = serverInstanceTrackerRef.current.epoch;
    const effectiveTimeoutMs =
      opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_RUN_REFRESH_TIMEOUT_MS;
    return refreshAllRunsCoordinatorRef.current.run(
      listReqEpoch,
      async (coordinatorSignal) => {
        try {
          const listStartSeq = runLifecycleSeqRef.current;
          const runsRes = await api.listRuns(undefined, { signal: coordinatorSignal });
        const instanceOutcome = observeServerInstanceId(runsRes.serverInstanceId, {
          requestEpoch: listReqEpoch,
        });
        if (instanceOutcome === 'stale') {
          // Server restarted to a newer instance while this HTTP response was in flight; drop it!
          return;
        }
        lastSuccessfulSyncPerfMsRef.current = performance.now();
        const rawRunIds = new Set(runsRes.runs.map((r) => r.id));
        const mergedIncomingRuns = runsRes.runs
          .map((r) => mergeIncomingRun(r, { authoritativeSnapshot: true }))
          .filter((r): r is RunRecord => Boolean(r));
        const observedAfterStartIds = collectRunsObservedAfter(listStartSeq);
        const reconciledRuns = reconcileAllRunsSnapshot({
          prevAllRuns: allRunsRef.current,
          mergedIncomingRuns,
          rawIncomingIds: rawRunIds,
          confirmedCache: confirmedRunCacheRef.current,
          deletedIds: recentlyDeletedRunIdsRef.current,
          observedAfterStartIds,
          overlayUnsaved: (confirmed) =>
            applyUnsavedRunContext(confirmed, runContextWriter.unsaved(confirmed.id)),
        });
        setAllRuns(prev => stableList(prev, reconciledRuns));
        const nextActiveIds = reconcileActiveRunIds({
          incomingActiveIds: runsRes.activeRunIds,
          mergedRuns: reconciledRuns,
          rawRunIds,
          prevActiveIds: globalRunningIdsRef.current,
          confirmedCache: confirmedRunCacheRef.current,
          deletedIds: recentlyDeletedRunIdsRef.current,
        });
        setGlobalRunningIds(prev => stableIds(prev, nextActiveIds));
        const activeIdSet = new Set(nextActiveIds);
        const seenIds = new Set<string>(activeIdSet);
        const latestByWorkitem = new Map<string, RunRecord>();
        const latestTestByWorkitem = new Map<string, RunRecord>();
        for (const r of reconciledRuns) {
          seenIds.add(r.id);
          observeRunStatus(r);
          latestByWorkitem.set(r.workitem_id, pickNextLatestRun(latestByWorkitem.get(r.workitem_id), r));
          const nextTest = pickNextLatestTestRun(latestTestByWorkitem.get(r.workitem_id), r);
          if (nextTest) {
            latestTestByWorkitem.set(r.workitem_id, nextTest);
          }
        }
        for (const id of Object.keys(runStatusMapRef.current)) {
          if (!seenIds.has(id)) {
            delete runStatusMapRef.current[id];
          }
        }
        const scheduledBackfills = new Set<string>();
        const scheduleLatestTestBackfill = (wid: string) => {
          if (scheduledBackfills.has(wid)) return;
          scheduledBackfills.add(wid);
          queueMicrotask(() => {
            const backfillEpoch = serverInstanceTrackerRef.current.epoch;
            void api
              .listRuns(wid)
              .then((fullRes) => {
                if (
                  observeServerInstanceId(fullRes.serverInstanceId, {
                    requestEpoch: backfillEpoch,
                  }) === 'stale'
                ) {
                  return;
                }
                const mergedFull = fullRes.runs
                  .map((r) => mergeIncomingRun(r))
                  .filter((r): r is RunRecord => Boolean(r));
                let bestTest: RunRecord | null = null;
                for (const r of mergedFull) {
                  const next = pickNextLatestTestRun(bestTest, r, mergedFull);
                  if (next) bestTest = next;
                }
                if (!bestTest) return;
                const resolvedBest = bestTest;
                setWorkitems((prev) =>
                  mapIfChanged(prev, (it) =>
                    it.id === wid ? applyRunUpdateToListItem(it, resolvedBest, mergedFull) : it
                  )
                );
                setTestcases((prev) =>
                  mapIfChanged(prev, (it) =>
                    it.workitemId === wid
                      ? applyRunUpdateToListItem(it, resolvedBest, mergedFull)
                      : it
                  )
                );
              })
              .catch(() => {});
          });
        };
        const mergeRefreshItem = <
          T extends {
            latestRun?: RunRecord | null;
            latestTestRun?: RunRecord | null;
            hasCachedContext?: boolean;
          }
        >(
          item: T,
          wid: string
        ): T => {
          let nextItem = item;
          const latest = latestByWorkitem.get(wid);
          if (latest) nextItem = applyRunUpdateToListItem(nextItem, latest, reconciledRuns);
          const latestTest = latestTestByWorkitem.get(wid);
          if (latestTest && latestTest !== latest) {
            nextItem = applyRunUpdateToListItem(nextItem, latestTest, reconciledRuns);
          }
          // If a different older latestTestRun wasn't invalidated by latest, preserve it across bounded fetches.
          // If the same latestTestRun became ineligible (e.g. resumed running with empty verdict) and bounded
          // reconciledRuns lacked an older replacement, DO NOT restore the ineligible run — query full history.
          if (item.latestTestRun && !nextItem.latestTestRun) {
            if (item.latestTestRun.id !== latest?.id) {
              return { ...nextItem, latestTestRun: item.latestTestRun };
            }
            scheduleLatestTestBackfill(wid);
          }
          return nextItem;
        };
        setWorkitems((prev) => mapIfChanged(prev, (item) => mergeRefreshItem(item, item.id)));
        setTestcases((prev) => mapIfChanged(prev, (item) => mergeRefreshItem(item, item.workitemId)));
        const curWid = selectedWorkitemIdRef.current;
        if (curWid) {
          const nextTaskRuns = reconcileTaskRunsFromList(
            taskRunsRef.current,
            reconciledRuns,
            curWid,
            recentlyDeletedRunIdsRef.current
          );
          setTaskRuns(prev => stableList(prev, nextTaskRuns));
          const byId = new Map(nextTaskRuns.map((r) => [r.id, r]));
          if (!activeRunIdRef.current && nextTaskRuns.length > 0) {
            setActiveRunId(nextTaskRuns[0].id);
            setActiveRun(nextTaskRuns[0]);
          } else {
            setActiveRun((prev) => (prev ? byId.get(prev.id) ?? prev : prev));
          }
        }
        setServerSyncDegraded(false);
        recomputeStalledRuns(reconciledRuns, false);
      } catch {
        // Ignore errors from superseded pre-restart requests so they NEVER overwrite the new instance's sync state!
        if (serverInstanceTrackerRef.current.epoch !== listReqEpoch) {
          return;
        }
        if (globalRunningIdsRef.current.length > 0) {
          setServerSyncDegraded(true);
          recomputeStalledRuns(allRunsRef.current, true);
        }
      }
    }, { timeoutMs: effectiveTimeoutMs });
  }, [
    collectRunsObservedAfter,
    mergeIncomingRun,
    observeRunStatus,
    observeServerInstanceId,
    recomputeStalledRuns,
    runContextWriter,
  ]);
  refreshAllRunsRef.current = refreshAllRuns;

  const sendTestDesktopNotification = useCallback(() => {
    try {
      const testNotif = new Notification('Codeup Auto 桌面通知已开启', {
        body: 'AI 在后台完成规划、编码、测试或出现异常时会自动提醒你。',
        tag: 'codeup-notif-test',
      });
      testNotif.onerror = () => {
        showNotifToast(
          'warn',
          '系统拦截了桌面通知弹窗，请检查操作系统「专注助手/勿扰模式」或浏览器系统通知权限。',
          6500
        );
      };
      showNotifToast(
        'ok',
        '桌面通知已开启并发送测试提醒（若未看到右下角弹窗，请检查系统通知/专注助手设置）。',
        5000
      );
    } catch (err) {
      console.warn('[codeup-auto] Test Notification failed:', err);
      showNotifToast('warn', '桌面通知发送失败，请检查当前浏览器是否允许通知权限。', 6000);
    }
  }, [showNotifToast]);

  const handleToggleNotifications = useCallback(async () => {
    if (!notificationSupported) return;
    if (notificationsEnabled) {
      setNotificationsEnabled(false);
      try {
        localStorage.setItem('codeup_desktopNotifications', 'false');
      } catch {
        // ignore
      }
      showNotifToast('ok', '已关闭浏览器桌面通知', 2500);
      return;
    }
    if (!window.isSecureContext) {
      showNotifToast(
        'warn',
        '当前地址不是安全上下文（请使用 127.0.0.1 / localhost 或 HTTPS），浏览器禁止发送桌面通知。',
        6500
      );
      return;
    }
    if (Notification.permission === 'granted') {
      setNotificationsEnabled(true);
      try {
        localStorage.setItem('codeup_desktopNotifications', 'true');
      } catch {
        // ignore
      }
      sendTestDesktopNotification();
      return;
    }
    if (Notification.permission === 'denied') {
      showNotifToast(
        'warn',
        '浏览器已禁止本站发送桌面通知，请点击地址栏左侧图标将「通知」改为允许后重试。',
        6500
      );
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        setNotificationsEnabled(true);
        try {
          localStorage.setItem('codeup_desktopNotifications', 'true');
        } catch {
          // ignore
        }
        sendTestDesktopNotification();
      } else if (perm === 'denied') {
        showNotifToast(
          'warn',
          '未授予桌面通知权限，如需开启请点击地址栏左侧图标将「通知」改为允许。',
          6500
        );
      }
    } catch {
      showNotifToast('warn', '请求浏览器通知权限失败，请在浏览器站点设置中手动允许通知。', 6000);
    }
  }, [notificationSupported, notificationsEnabled, sendTestDesktopNotification, showNotifToast]);

  const handleSelectRunFromDrawer = useCallback(
    (run: RunRecord, tab: 'stream' | 'diff') => {
      setRunsDrawerOpen(false);
      const isTc = run.workitem_id.startsWith('tc:');
      if (isTc) {
        setSidebarMode('testhub');
        const tcParts = run.workitem_id.split(':');
        const targetTestRepoId = tcParts.length >= 3 ? tcParts[1] : '';
        if (targetTestRepoId && targetTestRepoId !== selectedTestRepoId) {
          handleSelectTestRepo(targetTestRepoId, { preserveSelection: true });
        }
      } else {
        setSidebarMode('projex');
      }
      const effectiveTab: 'stream' | 'diff' =
        tab === 'diff' && (!run.repo_id || run.repo_id === SCRATCH_REPO_ID)
          ? 'stream'
          : tab;
      setMobilePane('workspace');
      if (selectedWorkitemId === run.workitem_id) {
        setActiveRunId(run.id);
        setWorkspaceTab(effectiveTab);
      } else {
        pendingRunSelectRef.current = {
          workitemId: run.workitem_id,
          runId: run.id,
          tab: effectiveTab,
        };
        setSelectedWorkitemId(run.workitem_id);
      }
    },
    [selectedWorkitemId, selectedTestRepoId, handleSelectTestRepo]
  );
  selectRunHandlerRef.current = handleSelectRunFromDrawer;

  const persistPrefs = useCallback(
    (workitemId: string, patch: PrefsPatch) => {
      if (!workitemId || deletedLocalTaskIdsRef.current.has(workitemId)) return;
      if (editsDuringLoadRef.current?.id === workitemId) {
        Object.assign(editsDuringLoadRef.current.patch, patch);
      }
      void prefsWriter.write(workitemId, patch).catch((error) => {
        if (!deletedLocalTaskIdsRef.current.has(workitemId)) {
          setBannerError(error.message);
        }
      });
      if (selectedWorkitemIdRef.current === workitemId) {
        setWorkitemPrefs((prev) => {
          const merged = mergePrefs(prev, patch);
          workitemPrefsRef.current = merged;
          workitemPrefsOwnerIdRef.current = workitemId;
          return merged;
        });
      }
      if (patch.repo_id !== undefined) {
        setWorkitems((prev) =>
          prev.map((item) =>
            item.id === workitemId ? { ...item, cachedRepoId: patch.repo_id || '' } : item
          )
        );
      }
      if (patch.updateLastUsed) {
        setSettings((prev) =>
          prev
            ? {
                ...prev,
                ...(patch.repo_id && patch.repo_id !== SCRATCH_REPO_ID
                  ? { last_used_repo_id: patch.repo_id }
                  : {}),
                ...(patch.test_env_id !== undefined
                  ? { last_used_test_env_id: patch.test_env_id }
                  : {}),
                ...(patch.runner ? { last_used_runner: patch.runner } : {}),
                ...(patch.model !== undefined ? { last_used_model: patch.model } : {}),
                ...(patch.effort !== undefined ? { last_used_effort: patch.effort } : {}),
                ...(patch.permission_mode
                  ? { last_used_permission_mode: patch.permission_mode }
                  : {}),
              }
            : prev
        );
      }
    },
    [prefsWriter]
  );

  const bootstrapSeqRef = useRef(0);
  const loadBootstrap = useCallback(async () => {
    const bootSeq = ++bootstrapSeqRef.current;
    const bootStartSeq = runLifecycleSeqRef.current;
    const bootReqEpoch = serverInstanceTrackerRef.current.epoch;
    setLoadingList(true);
    setListError('');
    try {
      const [settingsRes, reposRes, runsRes] = await Promise.all([
        api.getSettings(),
        api.listRepos(true),
        api.listRuns(),
      ]);
      if (bootSeq !== bootstrapSeqRef.current) return;
      setSettings(settingsRes.settings);
      setYunxiaoProfiles(settingsRes.yunxiaoProfiles || []);
      setTestEnvProfiles(settingsRes.testEnvProfiles || []);
      setClis(settingsRes.clis);
      setRepos(reposRes.repos);
      const bootInstanceOutcome = observeServerInstanceId(runsRes.serverInstanceId, {
        requestEpoch: bootReqEpoch,
      });
      if (bootInstanceOutcome === 'stale') {
        // Server restarted while bootstrap was in flight: do not roll back runtime state; refresh from new instance
        void refreshAllRunsRef.current({ timeoutMs: 8_000 });
      } else {
        lastSuccessfulSyncPerfMsRef.current = performance.now();
        const rawBootRunIds = new Set(runsRes.runs.map((r) => r.id));
        const mergedIncomingBootRuns = runsRes.runs
          .map((r) => mergeIncomingRun(r, { authoritativeSnapshot: true }))
          .filter((r): r is RunRecord => Boolean(r));
        const mergedBootRuns = reconcileAllRunsSnapshot({
          prevAllRuns: allRunsRef.current,
          mergedIncomingRuns: mergedIncomingBootRuns,
          rawIncomingIds: rawBootRunIds,
          confirmedCache: confirmedRunCacheRef.current,
          deletedIds: recentlyDeletedRunIdsRef.current,
          observedAfterStartIds: collectRunsObservedAfter(bootStartSeq),
          overlayUnsaved: (confirmed) =>
            applyUnsavedRunContext(confirmed, runContextWriter.unsaved(confirmed.id)),
        });
        setAllRuns(mergedBootRuns);
        const nextBootActiveIds = reconcileActiveRunIds({
          incomingActiveIds: runsRes.activeRunIds,
          mergedRuns: mergedBootRuns,
          rawRunIds: rawBootRunIds,
          prevActiveIds: globalRunningIdsRef.current,
          confirmedCache: confirmedRunCacheRef.current,
          deletedIds: recentlyDeletedRunIdsRef.current,
        });
        setGlobalRunningIds(prev => stableIds(prev, nextBootActiveIds));
        const statusMap: Record<string, RunStatus> = {};
        for (const r of mergedBootRuns) statusMap[r.id] = r.status;
        for (const id of nextBootActiveIds) {
          if (!statusMap[id]) {
            statusMap[id] = confirmedRunCacheRef.current.get(id)?.status || 'running';
          }
        }
        runStatusMapRef.current = statusMap;
      }

      const preferredRunner =
        (settingsRes.settings.last_used_runner as RunnerType) ||
        settingsRes.settings.default_runner ||
        'agy';
      const preferredAvailable = settingsRes.clis.some(
        (c) => c.id === preferredRunner && c.available
      );
      const firstAvailableCli = settingsRes.clis.find((c) => c.available)?.id;
      const fallbackRunner: RunnerType = preferredAvailable
        ? preferredRunner
        : firstAvailableCli || preferredRunner;

      if (!selectedWorkitemIdRef.current) {
        setSelectedRunner(fallbackRunner);
        setSelectedPermission(
          (settingsRes.settings.last_used_permission_mode as PermissionMode) ||
            settingsRes.settings.default_permission_mode ||
            'workspace'
        );
      } else {
        const curRunner = selectedRunnerRef.current;
        const curStillAvailable =
          settingsRes.clis.length === 0 ||
          settingsRes.clis.some((c) => c.id === curRunner && c.available);
        if (!curStillAvailable && firstAvailableCli) {
          setSelectedRunner(firstAvailableCli);
          setSelectedModel('');
          setSelectedEffort('');
        }
      }

      // Fetch available models per CLI in background so UI paints immediately
      void api.getModelsCatalog().then(setModelsCatalog).catch(() => {});

      if (reposRes.repos.length > 0) {
        const preferredRepo = settingsRes.settings.last_used_repo_id;
        setSelectedRepoId((prev) => {
          if (prev === SCRATCH_REPO_ID) return prev;
          if (prev && reposRes.repos.some((r) => r.id === prev)) return prev;
          if (preferredRepo && reposRes.repos.some((r) => r.id === preferredRepo)) {
            return preferredRepo;
          }
          return reposRes.repos[0].id;
        });
      } else {
        setSelectedRepoId(SCRATCH_REPO_ID);
      }
      setSelectedTestEnvId((prev) =>
        prev && (settingsRes.testEnvProfiles || []).some((e) => e.id === prev) ? prev : ''
      );

      let idRes: YunxiaoIdentity | null = null;
      let projList: YunxiaoProject[] = [];
      let yunxiaoBootError = '';
      try {
        idRes = await api.getIdentity();
        if (bootSeq !== bootstrapSeqRef.current) return;
        setIdentity(idRes);
        const projRes = await api.listProjects();
        if (bootSeq !== bootstrapSeqRef.current) return;
        projList = projRes.projects;
        setProjects(projList);
      } catch (e) {
        if (bootSeq !== bootstrapSeqRef.current) return;
        yunxiaoBootError = e instanceof Error ? e.message : String(e);
        setIdentity(null);
        setProjects([]);
      }

      const savedProj = settingsRes.settings.yunxiao_project_id;
      const targetProj =
        (savedProj && projList.some((p) => p.id === savedProj) ? savedProj : '') ||
        projList[0]?.id ||
        '';
      setProjectId(targetProj);

      const seq = ++listReqSeqRef.current;
      let targetSprint = settingsRes.settings.yunxiao_sprint_id || '';
      let sprintsOk = false;
      if (targetProj) {
        try {
          const sprRes = await api.listSprints(targetProj);
          if (bootSeq !== bootstrapSeqRef.current || seq !== listReqSeqRef.current) return;
          setSprints(sprRes.sprints);
          if (!targetSprint || !sprRes.sprints.some((s) => s.id === targetSprint)) {
            const activeSprint = sprRes.sprints.find((s) =>
              /doing|running|in_progress|进行/i.test(s.status || '')
            );
            targetSprint = activeSprint?.id || sprRes.sprints[0]?.id || '';
          }
          setSprintId(targetSprint);
          sprintsOk = true;
        } catch (sprErr) {
          if (bootSeq !== bootstrapSeqRef.current || seq !== listReqSeqRef.current) return;
          yunxiaoBootError = sprErr instanceof Error ? sprErr.message : String(sprErr);
          setSprints([]);
          setSprintId('');
        }
      }

      const bootIdentityScope = idRes
        ? idRes.mode === 'mock'
          ? 'mock'
          : `${idRes.profileId || ''}:${idRes.orgId || ''}`
        : '';
      if (targetProj && sprintsOk) {
        const wiRes = await taskListSync.load(targetProj, targetSprint);
        if (bootSeq !== bootstrapSeqRef.current || seq !== listReqSeqRef.current) return;
        lastWorkitemsSyncAtRef.current = Date.now();
        const mergedWi = wiRes.items.map((item) => mergeIncomingListItemRuns(item, item.id));
        committedWorkitemsScopeRef.current = makeWorkitemScopeKey(
          bootIdentityScope,
          targetProj,
          targetSprint
        );
        setWorkitems(mergedWi);
        if (wiRes.yunxiaoError) setListError(wiRes.yunxiaoError);
        if (sidebarModeRef.current === 'projex') {
          setSelectedWorkitemId((prev) => {
            if (prev && mergedWi.some((i) => i.id === prev)) return prev;
            const firstMine = mergedWi.find((i) =>
              i.isMine && !i.statusName.includes('关闭') && i.statusId !== 'local:done'
            );
            return firstMine?.id || mergedWi[0]?.id || null;
          });
        } else {
          setSelectedWorkitemId((prev) => (prev && prev.startsWith('tc:') ? prev : null));
        }
      } else {
        setSprints([]);
        setSprintId('');
        try {
          const wiRes = await taskListSync.load('', '');
          if (bootSeq !== bootstrapSeqRef.current || seq !== listReqSeqRef.current) return;
          lastWorkitemsSyncAtRef.current = Date.now();
          const mergedWi = wiRes.items.map((item) => mergeIncomingListItemRuns(item, item.id));
          committedWorkitemsScopeRef.current = makeWorkitemScopeKey(bootIdentityScope, '', '');
          setWorkitems(mergedWi);
          if (yunxiaoBootError || wiRes.yunxiaoError) {
            setListError(yunxiaoBootError || wiRes.yunxiaoError || '');
          }
          if (sidebarModeRef.current === 'projex') {
            setSelectedWorkitemId((prev) =>
              prev && mergedWi.some((i) => i.id === prev) ? prev : mergedWi[0]?.id || null
            );
          } else {
            setSelectedWorkitemId((prev) => (prev && prev.startsWith('tc:') ? prev : null));
          }
        } catch (wiErr) {
          if (bootSeq !== bootstrapSeqRef.current || seq !== listReqSeqRef.current) return;
          setListError(yunxiaoBootError || (wiErr instanceof Error ? wiErr.message : String(wiErr)));
        }
      }
      if (sidebarModeRef.current === 'testhub') {
        setTesthubReloadTick((n) => n + 1);
      }
    } catch (e) {
      if (bootSeq !== bootstrapSeqRef.current) return;
      setListError(e instanceof Error ? e.message : String(e));
    } finally {
      if (bootSeq === bootstrapSeqRef.current) {
        setLoadingList(false);
      }
    }
  }, [
    collectRunsObservedAfter,
    mergeIncomingListItemRuns,
    mergeIncomingRun,
    observeServerInstanceId,
    runContextWriter,
    taskListSync,
  ]);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  // Global SSE for live status badges, Runs Center, and desktop notifications
  useEffect(() => {
    const es = new EventSource('/api/runs/stream');
    let hasConnectedOnce = false;
    es.addEventListener('ping', () => {
      lastSuccessfulSyncPerfMsRef.current = performance.now();
    });
    es.addEventListener('hello', (e) => {
      try {
        lastSuccessfulSyncPerfMsRef.current = performance.now();
        setServerSyncDegraded(false);
        const data = JSON.parse((e as MessageEvent).data) as {
          activeRunIds?: string[];
          serverInstanceId?: string;
        };
        const helloInstanceOutcome = data.serverInstanceId
          ? observeServerInstanceId(data.serverInstanceId, { isLiveStreamHello: true })
          : 'unchanged';
        let hasUnknownActive = false;
        if (Array.isArray(data.activeRunIds)) {
          const activeIds = data.activeRunIds;
          setGlobalRunningIds(prev => stableIds(prev, activeIds));
          for (const activeId of data.activeRunIds) {
            if (!runStatusMapRef.current[activeId]) {
              runStatusMapRef.current[activeId] = 'running';
            }
            if (!confirmedRunCacheRef.current.has(activeId)) {
              hasUnknownActive = true;
            }
          }
        }
        // Always refresh authoritative list when server restarted (switched instance), reconnected,
        // or reports unknown active runs — even if the new instance has 0 active runs!
        if (hasConnectedOnce || hasUnknownActive || helloInstanceOutcome === 'switched') {
          void refreshAllRuns({ timeoutMs: 8_000 });
          // Pi P2-04: On global SSE reconnect, also reconcile queue for an idle viewed run so
          // queue deletions made in another tab while disconnected are never missed.
          const curIdleRunId = activeRunIdRef.current;
          if (curIdleRunId && prevStreamingRunIdRef.current !== curIdleRunId) {
            const reqSeq = ++idleQueueFetchSeqRef.current;
            const snapBefore = latestQueueSnapshotRef.current;
            void api
              .getRunQueue(curIdleRunId)
              .then((res) => {
                if (
                  reqSeq === idleQueueFetchSeqRef.current &&
                  activeRunIdRef.current === curIdleRunId &&
                  latestQueueSnapshotRef.current === snapBefore &&
                  Array.isArray(res.queue)
                ) {
                  applyServerQueue(curIdleRunId, res.queue);
                }
              })
              .catch(() => {});
          }
        }
        hasConnectedOnce = true;
      } catch {
        // ignore parse error
      }
    });
    es.onerror = () => {
      if (globalRunningIdsRef.current.length > 0) {
        // Verify connectivity with a bounded HTTP probe so transient proxies don't false-alarm,
        // while an actually dead/hung server promptly switches to degraded mode.
        void refreshAllRuns({ timeoutMs: 6_000 });
      }
    };
    es.addEventListener('run_status', (e) => {
      try {
        lastSuccessfulSyncPerfMsRef.current = performance.now();
        if (serverSyncDegradedRef.current) setServerSyncDegraded(false);
        const rawUpdated = JSON.parse((e as MessageEvent).data) as RunRecord;
        const updated = mergeIncomingRun(rawUpdated, { recordObserved: true });
        if (!updated) return;
        observeRunStatus(updated);

        setAllRuns((prev) => {
          const exists = prev.some((r) => r.id === updated.id);
          if (exists) {
            return mapIfChanged(prev, (r) => (r.id === updated.id ? updated : r));
          }
          return [updated, ...prev];
        });
        setWorkitems((prev) =>
          mapIfChanged(prev, (item) =>
            item.id === updated.workitem_id
              ? applyRunUpdateToListItem(item, updated, allRunsRef.current)
              : item
          )
        );
        setTestcases((prev) =>
          mapIfChanged(prev, (item) =>
            item.workitemId === updated.workitem_id
              ? applyRunUpdateToListItem(item, updated, allRunsRef.current)
              : item
          )
        );
        const curWid = selectedWorkitemIdRef.current;
        setTaskRuns((prev) => upsertTaskRunList(prev, updated, curWid));
        const prevActiveRun = activeRunRef.current;
        const isCurrentActiveRun = prevActiveRun?.id === updated.id || activeRunIdRef.current === updated.id;
        if (curWid === updated.workitem_id && !activeRunIdRef.current) {
          // Cross-tab first session created for this 0-run task -> bind immediately so Tab 01 switches to run scope
          setActiveRunId(updated.id);
          setActiveRun(updated);
        } else {
          setActiveRun((prev) => (prev?.id === updated.id ? updated : prev));
        }
        if (isCurrentActiveRun) {
          const prevCrossState = (prevActiveRun?.cross_state || '').trim();
          const nextCrossState = (updated.cross_state || '').trim();
          if (!nextCrossState) {
            setServerCrossCheckpoint((prev) => (prev?.runId === updated.id ? null : prev));
          }
          const prevWsPaths = (prevActiveRun?.workspaces || [])
            .filter((w) => w.access === 'write')
            .map((w) => `${w.id}:${w.worktree_path || ''}`)
            .join('|');
          const nextWsPaths = (updated.workspaces || [])
            .filter((w) => w.access === 'write')
            .map((w) => `${w.id}:${w.worktree_path || ''}`)
            .join('|');
          if (updated.workspaces && updated.workspaces.length > 0) {
            const clearedWorktreeIds = updated.workspaces
              .filter((w) => w.access === 'write' && w.workspace_mode === 'worktree' && !w.worktree_path)
              .map((w) => w.id);
            if (clearedWorktreeIds.length > 0) {
              setActiveRunWorktreeExists(false);
              setActiveRunMissingWorkspaceIds((prev) =>
                Array.from(new Set([...prev, ...clearedWorktreeIds]))
              );
            } else if (nextWsPaths !== prevWsPaths) {
              setActiveRunWorktreeExists(true);
              setActiveRunMissingWorkspaceIds([]);
            }
          } else if (updated.worktree_path && !prevActiveRun?.worktree_path) {
            setActiveRunWorktreeExists(true);
            setActiveRunMissingWorkspaceIds([]);
          } else if (!updated.worktree_path && updated.workspace_mode !== 'direct') {
            setActiveRunWorktreeExists(false);
          }
          // When per-run SSE is idle/closed and cross_state or worktree paths changed from another tab, resync active run cleanly
          if (
            prevActiveRun?.id === updated.id &&
            updated.status !== 'running' &&
            (prevCrossState !== nextCrossState ||
              prevWsPaths !== nextWsPaths ||
              (prevActiveRun.worktree_path || '') !== (updated.worktree_path || ''))
          ) {
            void resyncActiveRunRef.current(updated.id);
          }
        }
        setGlobalRunningIds((prev) => {
          const set = new Set(prev);
          if (updated.status === 'running' || updated.status === 'queued') set.add(updated.id);
          else set.delete(updated.id);
          return set.size === prev.length ? prev : Array.from(set);
        });
      } catch {
        // ignore parse error
      }
    });
    es.addEventListener('queue_changed', (e) => {
      try {
        lastSuccessfulSyncPerfMsRef.current = performance.now();
        if (serverSyncDegradedRef.current) setServerSyncDegraded(false);
        const data = JSON.parse((e as MessageEvent).data) as { runId?: string };
        const changedRunId = typeof data?.runId === 'string' ? data.runId : '';
        if (
          changedRunId &&
          activeRunIdRef.current === changedRunId &&
          prevStreamingRunIdRef.current !== changedRunId
        ) {
          // Pi P2-04: Monotonic sequence + snapshot guard prevents out-of-order GET /queue responses
          // from overwriting newer cross-tab queue mutations.
          const reqSeq = ++idleQueueFetchSeqRef.current;
          const snapBefore = latestQueueSnapshotRef.current;
          void api
            .getRunQueue(changedRunId)
            .then((res) => {
              if (
                reqSeq === idleQueueFetchSeqRef.current &&
                activeRunIdRef.current === changedRunId &&
                latestQueueSnapshotRef.current === snapBefore &&
                Array.isArray(res.queue)
              ) {
                applyServerQueue(changedRunId, res.queue);
              }
            })
            .catch(() => {});
        }
      } catch {
        // ignore parse error
      }
    });
    return () => es.close();
  }, [applyServerQueue, mergeIncomingRun, observeRunStatus, observeServerInstanceId, refreshAllRuns]);

  // Safety net for throttled/slept tabs: re-check background runs & notification permission on tab wake-up
  useEffect(() => {
    const onVisibilityWake = () => {
      if (document.visibilityState !== 'visible') return;
      if (
        typeof Notification !== 'undefined' &&
        Notification.permission !== 'granted' &&
        notificationsEnabledRef.current
      ) {
        setNotificationsEnabled(false);
      }
      if (globalRunningIdsRef.current.length > 0) {
        void refreshAllRuns({ timeoutMs: 8_000 });
      }
    };
    document.addEventListener('visibilitychange', onVisibilityWake);
    return () => document.removeEventListener('visibilitychange', onVisibilityWake);
  }, [refreshAllRuns]);

  const hasAnyGlobalRunning = globalRunningIds.length > 0;
  // Centralized silent-stall watchdog & periodic snapshot calibration for ALL active runs.
  // - Foreground: ticks every 10s, calibrates with server every 20s (single-flight + 8s timeout).
  // - Background tab: runs low-frequency 60s calibration so desktop stall notifications still work
  //   when the user switches to another tab.
  // - Never auto-kills runs and suppresses false stall alerts if the local workbench server is unreachable.
  useEffect(() => {
    if (!hasAnyGlobalRunning) {
      setStalledByRunId((prev) => (Object.keys(prev).length > 0 ? {} : prev));
      setServerSyncDegraded(false);
      return;
    }
    let lastSyncDispatchMono = performance.now();
    // Frontend P2-7: When transitioning from idle (0 running) to running after >90s of quiet,
    // trigger a fresh calibration instead of immediately flagging serverSyncDegraded on an old idle timestamp.
    const syncAgeMs =
      lastSuccessfulSyncPerfMsRef.current > 0
        ? lastSyncDispatchMono - lastSuccessfulSyncPerfMsRef.current
        : 0;
    if (syncAgeMs >= RUN_SYNC_STALE_MS) {
      void refreshAllRuns({ timeoutMs: 8_000 });
    } else {
      recomputeStalledRuns(allRunsRef.current, serverSyncDegradedRef.current);
    }
    const tickTimer = setInterval(() => {
      const nowMono = performance.now();
      const isVisible = document.visibilityState === 'visible';
      const syncCadenceMs = isVisible ? 20_000 : 60_000;
      if (nowMono - lastSyncDispatchMono >= syncCadenceMs) {
        lastSyncDispatchMono = nowMono;
        void refreshAllRuns({ timeoutMs: 8_000 });
        return;
      }
      recomputeStalledRuns(allRunsRef.current, serverSyncDegradedRef.current);
    }, 10_000);
    return () => {
      clearInterval(tickTimer);
    };
  }, [hasAnyGlobalRunning, recomputeStalledRuns, refreshAllRuns]);

  const loadWorkitemDetailRef = useRef<(workitemId: string) => Promise<void>>(async () => {});
  const loadWorkitemDetail = useCallback(async (workitemId: string) => {
    if (!workitemId || selectedWorkitemIdRef.current !== workitemId) return;
    const seq = ++detailReqSeqRef.current;
    const detailStartSeq = runLifecycleSeqRef.current;
    const detailReqEpoch = serverInstanceTrackerRef.current.epoch;
    const edits: NonNullable<typeof editsDuringLoadRef.current> = {
      id: workitemId, patch: prefsWriter.unsaved(workitemId),
    };
    editsDuringLoadRef.current = edits;
    setLoadingDetail(true);
    setBannerError('');
    setDetailLoadError('');
    try {
      const res = await api.getWorkitemDetail(workitemId);
      if (seq !== detailReqSeqRef.current || selectedWorkitemIdRef.current !== workitemId) return;
      // P1-06 + P2: Check server instance epoch BEFORE mutating detail, prefs, runs, or selection —
      // if the server restarted while this detail fetch was in flight, reload from the new instance!
      if (!shouldApplyWorkitemDetailRuns(detailReqEpoch, serverInstanceTrackerRef.current.epoch)) {
        setTimeout(() => {
          if (selectedWorkitemIdRef.current === workitemId) {
            void loadWorkitemDetailRef.current(workitemId);
          }
        }, 0);
        return;
      }
      setDetailLoadError('');
      if (edits.local) res.workitem = { ...res.workitem, ...edits.local };
      setDetail(res.workitem);
      // A response may predate edits that were saved while this request was in flight.
      const prefs = Object.keys(edits.patch).length ? mergePrefs(res.prefs, edits.patch) : res.prefs;
      workitemPrefsRef.current = prefs;
      workitemPrefsOwnerIdRef.current = workitemId;
      setWorkitemPrefs(prefs);
      const rawDetailRunIds = new Set(res.runs.map((r) => r.id));
      const mergedDetailRuns = res.runs
        .map((r) => mergeIncomingRun(r))
        .filter((r): r is RunRecord => Boolean(r));
      const observedAfterStartIds = collectRunsObservedAfter(detailStartSeq);
      const mergedTaskRuns = reconcileTaskDetailRuns({
        workitemId,
        prevTaskRuns: taskRunsRef.current,
        mergedIncomingRuns: mergedDetailRuns,
        rawIncomingIds: rawDetailRunIds,
        confirmedCache: confirmedRunCacheRef.current,
        deletedIds: recentlyDeletedRunIdsRef.current,
        observedAfterStartIds,
        overlayUnsaved: (confirmed) =>
          applyUnsavedRunContext(confirmed, runContextWriter.unsaved(confirmed.id)),
      });
      setTaskRuns(mergedTaskRuns);
      const detailLatestRun = mergedTaskRuns[0] ?? null;
      const detailHasPrefsSupplements = Boolean(
        prefs &&
          (prefs.user_notes.trim() ||
            (prefs.user_images?.length || 0) > 0 ||
            (prefs.user_attachments?.length || 0) > 0)
      );
      setWorkitems((prev) =>
        prev.map((item) => {
          if (item.id !== workitemId) return item;
          const nextLatest = detailLatestRun
            ? pickNextLatestRun(item.latestRun, detailLatestRun)
            : null;
          return {
            ...item,
            subject: res.workitem.subject,
            category: res.workitem.category,
            workitemTypeName: res.workitem.workitemTypeName,
            isPinned: res.workitem.isPinned,
            statusId: res.workitem.statusId,
            statusName: res.workitem.statusName,
            assignedToId: res.workitem.assignedToId,
            assignedToName: res.workitem.assignedToName,
            verifierIds: res.workitem.verifierIds,
            verifierNames: res.workitem.verifierNames,
            verifierName: res.workitem.verifierName,
            participantIds: res.workitem.participantIds,
            participantNames: res.workitem.participantNames,
            isMine: res.workitem.isMine,
            priority: res.workitem.priority,
            seriousLevel: res.workitem.seriousLevel,
            updatedAt: res.workitem.updatedAt,
            latestRun: nextLatest,
            hasCachedContext: nextLatest
              ? hasRunSupplementsClient(nextLatest)
              : detailHasPrefsSupplements,
          };
        })
      );
      if (workitemId.startsWith('tc:')) {
        setTestcases((prev) =>
          prev.map((item) => {
            if (item.workitemId !== workitemId) return item;
            const nextLatest = detailLatestRun
              ? pickNextLatestRun(item.latestRun, detailLatestRun)
              : null;
            return {
              ...item,
              latestRun: nextLatest,
              hasCachedContext: nextLatest
                ? hasRunSupplementsClient(nextLatest)
                : detailHasPrefsSupplements,
            };
          })
        );
      }

      // Hydrate persisted workitem bugs + per-task cached preferences
      setWorkitemBugs(Array.isArray(res.runBugs) ? res.runBugs : []);
      const latestRun = mergedTaskRuns[0];
      const curSettings = settingsRef.current;
      const curRepos = reposRef.current;
      const isTestcase = Boolean(res.workitem.isTestcase);

      const isValidRepoChoice = (id?: string) => {
        if (!id) return false;
        if (id === SCRATCH_REPO_ID) return true;
        return curRepos.some((r) => r.id === id);
      };

      const resolvedRepoId = isTestcase
        ? (isValidRepoChoice(prefs?.repo_id) ? prefs!.repo_id : '') ||
          (isValidRepoChoice(latestRun?.repo_id) ? latestRun!.repo_id : '') ||
          SCRATCH_REPO_ID
        : (isValidRepoChoice(prefs?.repo_id) ? prefs!.repo_id : '') ||
          (isValidRepoChoice(latestRun?.repo_id) ? latestRun!.repo_id : '') ||
          (isValidRepoChoice(curSettings?.last_used_repo_id)
            ? curSettings!.last_used_repo_id
            : '') ||
          curRepos[0]?.id ||
          SCRATCH_REPO_ID;
      setSelectedRepoId(resolvedRepoId);

      const curTestEnvs = testEnvProfilesRef.current;
      const isValidEnvId = (id?: string) =>
        Boolean(id && curTestEnvs.some((env) => env.id === id));
      const resolvedTestEnvId =
        (prefs?.test_env_id !== undefined
          ? isValidEnvId(prefs.test_env_id)
            ? prefs.test_env_id
            : ''
          : isValidEnvId(latestRun?.test_env_id)
            ? latestRun!.test_env_id!
            : isTestcase || resolvedRepoId === SCRATCH_REPO_ID
              ? isValidEnvId(curSettings?.last_used_test_env_id)
                ? curSettings!.last_used_test_env_id!
                : ''
              : '');
      setSelectedTestEnvId(resolvedTestEnvId);

      const resolvedRepoObj =
        resolvedRepoId === SCRATCH_REPO_ID
          ? undefined
          : curRepos.find((r) => r.id === resolvedRepoId);
      const resolvedIsNonGit =
        resolvedRepoId === SCRATCH_REPO_ID || resolvedRepoObj?.is_git === false;
      setBaseBranchOverride(
        resolvedIsNonGit
          ? ''
          : prefs?.base_branch || latestRun?.base_branch || resolvedRepoObj?.base_branch || 'develop'
      );
      // Default safely to 'worktree' for Git repos, always 'direct' for scratch/non-Git directories
      const resolvedWsMode: WorkspaceMode = resolvedIsNonGit
        ? 'direct'
        : prefs?.workspace_mode === 'direct' ||
            (!prefs?.workspace_mode && latestRun?.workspace_mode === 'direct')
          ? 'direct'
          : 'worktree';
      setSelectedWorkspaceMode(resolvedWsMode);

      // Hydrate per-workitem linked workspaces (filtering deleted repos & primary duplicate)
      const rawLinked: LinkedWorkspaceDraft[] =
        resolvedRepoId === SCRATCH_REPO_ID
          ? []
          : Array.isArray(prefs?.linked_workspaces)
            ? prefs!.linked_workspaces
            : (latestRun?.workspaces || [])
                .filter((w) => w.role === 'linked')
                .map((w) => ({
                  repoId: w.repo_id,
                  access: w.access,
                  workspaceMode: w.workspace_mode,
                  ...(w.base_branch ? { baseBranch: w.base_branch } : {}),
                }));
      const seenLinked = new Set<string>([resolvedRepoId]);
      const validLinked = rawLinked.filter((item) => {
        if (!item?.repoId || seenLinked.has(item.repoId)) return false;
        if (!curRepos.some((r) => r.id === item.repoId)) return false;
        seenLinked.add(item.repoId);
        return true;
      });
      setLinkedWorkspaces(validLinked);

      const hasExplicitPrefsOrRun = Boolean(prefs?.runner || latestRun?.runner);
      const rawResolvedRunner = ((prefs?.runner ||
        latestRun?.runner ||
        curSettings?.last_used_runner ||
        curSettings?.default_runner ||
        'agy') as RunnerType);
      const curClis = clisRef.current;
      const firstAvailCli = curClis.find((c) => c.available)?.id;
      const resolvedRunner: RunnerType =
        hasExplicitPrefsOrRun ||
        curClis.length === 0 ||
        curClis.some((c) => c.id === rawResolvedRunner && c.available)
          ? rawResolvedRunner
          : firstAvailCli || rawResolvedRunner;
      const canInheritGlobalLastModel =
        !hasExplicitPrefsOrRun && resolvedRunner === curSettings?.last_used_runner;
      setSelectedRunner(resolvedRunner);
      setSelectedModel(
        prefs?.model !== undefined && prefs.runner
          ? prefs.model
          : latestRun?.model || (canInheritGlobalLastModel ? curSettings?.last_used_model || '' : '')
      );
      setSelectedEffort(
        prefs?.effort !== undefined && prefs.runner
          ? prefs.effort
          : latestRun?.effort ||
              (canInheritGlobalLastModel ? curSettings?.last_used_effort || '' : '')
      );
      const restoredPerm = ((prefs?.permission_mode ||
        latestRun?.permission_mode ||
        curSettings?.last_used_permission_mode ||
        curSettings?.default_permission_mode ||
        'workspace') as PermissionMode);
      // P0-01 E: Never restore 'full' when readonly reference workspaces are attached
      setSelectedPermission(
        restoredPerm === 'full' && validLinked.some((w) => w.access === 'readonly')
          ? 'workspace'
          : restoredPerm
      );

      if (prefs) {
        setUserNotesMap((prev) => ({ ...prev, [workitemId]: prefs.user_notes || '' }));
        setUserImagesMap((prev) => ({ ...prev, [workitemId]: prefs.user_images || [] }));
        setUserAttachmentsMap((prev) => ({ ...prev, [workitemId]: prefs.user_attachments || [] }));
      } else {
        setUserNotesMap((prev) => ({ ...prev, [workitemId]: prev[workitemId] ?? '' }));
        setUserImagesMap((prev) => ({ ...prev, [workitemId]: prev[workitemId] ?? [] }));
        setUserAttachmentsMap((prev) => ({ ...prev, [workitemId]: prev[workitemId] ?? [] }));
      }

      const pendingSelect =
        pendingRunSelectRef.current?.workitemId === workitemId ? pendingRunSelectRef.current : null;
      if (pendingSelect) {
        pendingRunSelectRef.current = null;
      }

      if (mergedTaskRuns.length > 0) {
        if (pendingSelect && mergedTaskRuns.some((r) => r.id === pendingSelect.runId)) {
          const picked = mergedTaskRuns.find((r) => r.id === pendingSelect.runId)!;
          setActiveRunId(picked.id);
          setActiveRun(picked);
          setWorkspaceTab(pendingSelect.tab);
        } else {
          const curActiveId = activeRunIdRef.current;
          const refreshedCur = curActiveId
            ? mergedTaskRuns.find((r) => r.id === curActiveId)
            : undefined;
          const targetRun = refreshedCur ?? mergedTaskRuns[0];
          setActiveRunId(targetRun.id);
          // Immediately sync activeRun even when activeRunId stays unchanged (prevents stale rev after detail reload)
          setActiveRun(targetRun);
        }
      } else {
        setActiveRunId(null);
        setActiveRun(null);
        setServerCrossCheckpoint(null);
        setRunEvents([]);
        setRunQueue([]);
        setStreamingDelta(null);
        setWorkspaceTab('context');
      }
    } catch (e) {
      if (seq !== detailReqSeqRef.current || selectedWorkitemIdRef.current !== workitemId) return;
      if (!shouldApplyWorkitemDetailRuns(detailReqEpoch, serverInstanceTrackerRef.current.epoch)) {
        setTimeout(() => {
          if (selectedWorkitemIdRef.current === workitemId) {
            void loadWorkitemDetailRef.current(workitemId);
          }
        }, 0);
        return;
      }
      const errMsg = e instanceof Error ? e.message : String(e);
      setDetailLoadError(errMsg);
      setBannerError(errMsg);
    } finally {
      if (editsDuringLoadRef.current === edits) editsDuringLoadRef.current = null;
      if (seq === detailReqSeqRef.current) {
        setLoadingDetail(false);
      }
    }
  }, [collectRunsObservedAfter, mergeIncomingRun, prefsWriter, runContextWriter]);
  loadWorkitemDetailRef.current = loadWorkitemDetail;

  useEffect(() => {
    if (selectedWorkitemId) {
      const targetBucket: SidebarMode = selectedWorkitemId.startsWith('tc:') ? 'testhub' : 'projex';
      lastSelectedByModeRef.current[targetBucket] = selectedWorkitemId;
      void loadWorkitemDetail(selectedWorkitemId);
    } else {
      detailReqSeqRef.current++;
      setDetail(null);
      setDetailLoadError('');
      workitemPrefsRef.current = null;
      workitemPrefsOwnerIdRef.current = null;
      setWorkitemPrefs(null);
      setTaskRuns([]);
      setActiveRunId(null);
    }
  }, [selectedWorkitemId, loadWorkitemDetail]);

  const handleSwitchSidebarMode = useCallback((nextMode: SidebarMode) => {
    if (nextMode === sidebarModeRef.current) return;
    const curId = selectedWorkitemIdRef.current;
    if (curId) {
      lastSelectedByModeRef.current[curId.startsWith('tc:') ? 'testhub' : 'projex'] = curId;
    }
    setSidebarMode(nextMode);
    const saved = lastSelectedByModeRef.current[nextMode];
    if (saved) {
      setSelectedWorkitemId(saved);
    } else if (nextMode === 'projex') {
      const list = workitemsRef.current;
      const firstMine = list.find((i) => i.isMine && !i.statusName.includes('关闭') && i.statusId !== 'local:done');
      setSelectedWorkitemId(firstMine?.id || list[0]?.id || null);
    } else {
      setSelectedWorkitemId(null);
    }
  }, []);

  type ResyncActiveRunOpts = {
    seenSeqs?: Set<number>;
    drainPending?: () => RunEventRecord[];
    onSnapshot?: (run: RunRecord) => void;
  };
  const resyncInFlightRef = useRef<Set<string>>(new Set());
  const resyncPendingRef = useRef<Map<string, ResyncActiveRunOpts | undefined>>(new Map());
  const prevStreamingRunIdRef = useRef<string | null>(null);

  const syncRunSnapshotToLists = useCallback(
    (incoming: RunRecord, opts?: { authoritativeSnapshot?: boolean }): RunRecord | null => {
      lastSuccessfulSyncPerfMsRef.current = performance.now();
      if (serverSyncDegradedRef.current) setServerSyncDegraded(false);
      const updated = mergeIncomingRun(incoming, {
        recordObserved: true,
        authoritativeSnapshot: opts?.authoritativeSnapshot,
      });
      if (!updated) return null;
      observeRunStatus(updated);
      setAllRuns((prev) =>
        prev.some((r) => r.id === updated.id)
          ? mapIfChanged(prev, (r) => (r.id === updated.id ? updated : r))
          : [updated, ...prev]
      );
      setTaskRuns((prev) => upsertTaskRunList(prev, updated, selectedWorkitemIdRef.current));
      setActiveRun((prev) => (prev?.id === updated.id ? updated : prev));
      setWorkitems((prev) =>
        mapIfChanged(prev, (item) =>
          item.id === updated.workitem_id
            ? applyRunUpdateToListItem(item, updated, allRunsRef.current)
            : item
        )
      );
      setTestcases((prev) =>
        mapIfChanged(prev, (item) =>
          item.workitemId === updated.workitem_id
            ? applyRunUpdateToListItem(item, updated, allRunsRef.current)
            : item
        )
      );
      setGlobalRunningIds((prev) => {
        const set = new Set(prev);
        if (updated.status === 'running' || updated.status === 'queued') set.add(updated.id);
        else set.delete(updated.id);
        return set.size === prev.length ? prev : Array.from(set);
      });
      return updated;
    },
    [mergeIncomingRun, observeRunStatus]
  );
  applyMergedRunRef.current = syncRunSnapshotToLists;

  const resyncActiveRun = useCallback(
    async (reqRunId: string, opts?: ResyncActiveRunOpts) => {
      if (!reqRunId) return;
      if (resyncInFlightRef.current.has(reqRunId)) {
        // Coalesce trailing resync and merge callbacks so SSE seenSeqs / drainPending / onSnapshot are never dropped.
        const prev = resyncPendingRef.current.get(reqRunId);
        const merged: ResyncActiveRunOpts | undefined =
          prev || opts
            ? {
                seenSeqs: opts?.seenSeqs ?? prev?.seenSeqs,
                drainPending: opts?.drainPending ?? prev?.drainPending,
                onSnapshot:
                  prev?.onSnapshot && opts?.onSnapshot && prev.onSnapshot !== opts.onSnapshot
                    ? (r) => {
                        prev.onSnapshot?.(r);
                        opts.onSnapshot?.(r);
                      }
                    : opts?.onSnapshot ?? prev?.onSnapshot,
              }
            : undefined;
        resyncPendingRef.current.set(reqRunId, merged);
        return;
      }
      resyncInFlightRef.current.add(reqRunId);
      resyncPendingRef.current.delete(reqRunId);
      try {
        const queueBeforeFetch = latestQueueSnapshotRef.current;
        const queueSeqBeforeFetch = idleQueueFetchSeqRef.current;
        const runReqEpoch = serverInstanceTrackerRef.current.epoch;
        const res = await api.getRun(reqRunId);
        const runInstanceOutcome = observeServerInstanceId(
          res.serverInstanceId ?? res.run.runtime?.serverInstanceId,
          {
            requestEpoch: runReqEpoch,
          }
        );
        if (runInstanceOutcome === 'stale') {
          return;
        }
        lastSuccessfulSyncPerfMsRef.current = performance.now();
        if (activeRunIdRef.current !== reqRunId) return;
        const mergedRun = syncRunSnapshotToLists(res.run, { authoritativeSnapshot: true });
        if (!mergedRun) return;
        opts?.onSnapshot?.(mergedRun);
        if (opts?.seenSeqs) {
          for (const ev of res.events) opts.seenSeqs.add(ev.seq);
        }
        setActiveRun(mergedRun);
        setActiveRunWorktreeExists(res.worktreeExists !== false);
        setActiveRunMissingWorkspaceIds(
          Array.isArray(res.missingWorkspaceIds) ? res.missingWorkspaceIds : []
        );
        setActiveRunBugs(Array.isArray(res.runBugs) ? res.runBugs : []);
        if (Array.isArray(res.workitemBugs)) {
          setWorkitemBugs(res.workitemBugs);
        }
        setRunLoadError('');
        setLoadingActiveRun(false);
        setServerCrossCheckpoint({ runId: mergedRun.id, cp: res.crossCheckpoint ?? null });
        // R2-P2-04: A slow detail request may predate a newer `queue_changed` GET or mutation —
        // check BOTH snapshot identity AND monotonic queue fetch sequence before writing queue!
        if (
          latestQueueSnapshotRef.current === queueBeforeFetch &&
          idleQueueFetchSeqRef.current === queueSeqBeforeFetch
        ) {
          applyServerQueue(reqRunId, Array.isArray(res.queue) ? res.queue : []);
        }
        if (mergedRun.status !== 'running') {
          setStreamingDelta(null);
        }
        const prevContiguousEnd = contiguousWindowEnd(
          runEventsRef.current,
          runEventsMetaRef.current?.windowStartSeq ?? 0
        );

        // If SSE reconnected after >1 window of events, catch up the middle gap via afterSeq
        const caughtUpEvents: RunEventRecord[] = [];
        if (
          prevContiguousEnd > 0 &&
          res.eventsMeta &&
          res.eventsMeta.windowStartSeq > prevContiguousEnd + 1
        ) {
          let cursor = prevContiguousEnd;
          for (let page = 0; page < 4 && cursor < res.eventsMeta.windowStartSeq - 1; page++) {
            const remaining = res.eventsMeta.windowStartSeq - 1 - cursor;
            const deltaRes = await api.getRunEventsAfter(reqRunId, cursor, Math.min(500, remaining));
            if (activeRunIdRef.current !== reqRunId) return;
            if (deltaRes.events.length === 0) break;
            for (const ev of deltaRes.events) {
              caughtUpEvents.push(ev);
              if (ev.seq > cursor) cursor = ev.seq;
            }
            if (!deltaRes.hasMoreAfter) break;
          }
        }

        // Read the LATEST ref & drain live SSE pending buffer AFTER all awaits so events arriving
        // mid-resync are never overwritten by a stale pre-await snapshot.
        const latestSameRunPrev = runEventsRef.current;
        const pending = opts?.drainPending ? opts.drainPending() : [];
        const incoming = [
          ...caughtUpEvents,
          ...res.events,
          ...pending,
        ];
        const merged = mergeEventsBySeq(reqRunId, latestSameRunPrev, incoming);
        if (opts?.seenSeqs) {
          for (const ev of merged) opts.seenSeqs.add(ev.seq);
        }
        const mergedLen = merged.length;
        const unchanged =
          runEventsRef.current.length === mergedLen &&
          runEventsRef.current[0]?.seq === merged[0]?.seq &&
          runEventsRef.current[runEventsRef.current.length - 1]?.seq ===
            merged[mergedLen - 1]?.seq;
        if (!unchanged) {
          runEventsRef.current = merged;
          setRunEvents(merged);
        }
        if (res.eventsMeta) {
          const serverMeta = res.eventsMeta;
          setRunEventsMeta((prevMeta) => {
            // Inspect actual seq gaps FIRST before comparing counts (e.g. [1..100, 102..402] has
            // length 401 == snapshot total 401, yet still misses seq 101!).
            const maxLoadedSeq = mergedLen > 0 ? merged[mergedLen - 1].seq : 0;
            const total = Math.max(prevMeta?.total || 0, serverMeta.total, maxLoadedSeq, mergedLen);
            let nextWindowStart = serverMeta.windowStartSeq;
            let foundMiddleGap = false;
            for (let i = merged.length - 1; i > 0; i--) {
              if (merged[i].seq > merged[i - 1].seq + 1) {
                nextWindowStart = merged[i].seq;
                foundMiddleGap = true;
                break;
              }
            }
            const hasLeadingGap = mergedLen > 0 && merged[0].seq > 1;
            const missingCount = Math.max(0, total - mergedLen);
            if (!foundMiddleGap && !hasLeadingGap && missingCount === 0) {
              return {
                total: mergedLen,
                loaded: mergedLen,
                hasMore: false,
                omittedCount: 0,
                windowStartSeq: merged[0]?.seq ?? 0,
              };
            }
            if (!foundMiddleGap && hasLeadingGap) {
              nextWindowStart = merged[0].seq;
            } else if (
              !foundMiddleGap &&
              prevMeta &&
              prevMeta.windowStartSeq > 0 &&
              prevMeta.windowStartSeq < serverMeta.windowStartSeq
            ) {
              nextWindowStart = prevMeta.windowStartSeq;
            }
            return {
              ...serverMeta,
              total,
              loaded: mergedLen,
              omittedCount: Math.max(missingCount, foundMiddleGap || hasLeadingGap ? 1 : 0),
              hasMore: foundMiddleGap || hasLeadingGap || missingCount > 0,
              windowStartSeq: nextWindowStart,
            };
          });
        }
      } catch (e) {
        if (activeRunIdRef.current === reqRunId) {
          setLoadingActiveRun(false);
          if (!activeRunRef.current || activeRunRef.current.id !== reqRunId) {
            setRunLoadError(e instanceof Error ? e.message : String(e));
          }
        }
      } finally {
        resyncInFlightRef.current.delete(reqRunId);
        if (resyncPendingRef.current.has(reqRunId)) {
          const nextOpts = resyncPendingRef.current.get(reqRunId);
          resyncPendingRef.current.delete(reqRunId);
          if (activeRunIdRef.current === reqRunId) {
            void resyncActiveRun(reqRunId, nextOpts);
          }
        }
      }
    },
    [applyServerQueue, syncRunSnapshotToLists]
  );
  resyncActiveRunRef.current = resyncActiveRun;

  // Effect 1: Load initial snapshot when activeRunId changes
  useEffect(() => {
    latestQueueSnapshotRef.current = null;
    runEventsMetaRef.current = null;
    setActiveRunBugs([]);
    if (!activeRunId) {
      prevStreamingRunIdRef.current = null;
      setActiveRun(null);
      setActiveRunWorktreeExists(true);
      setActiveRunMissingWorkspaceIds([]);
      setLoadingActiveRun(false);
      setRunLoadError('');
      setServerCrossCheckpoint(null);
      runEventsRef.current = [];
      setRunEvents([]);
      setRunEventsMeta(null);
      setLoadingOlderEvents(false);
      setRunQueue([]);
      setStreamingDelta(null);
      return;
    }
    setActiveRun((prev) => (prev?.id === activeRunId ? prev : null));
    setActiveRunWorktreeExists(true);
    setActiveRunMissingWorkspaceIds([]);
    setRunLoadError('');
    setLoadingActiveRun(true);
    setServerCrossCheckpoint(null);
    runEventsRef.current = [];
    setRunEvents([]);
    setRunEventsMeta(null);
    setLoadingOlderEvents(false);
    setRunQueue([]);
    setStreamingDelta(null);
    void resyncActiveRun(activeRunId);
  }, [activeRunId, resyncActiveRun]);

  // Only keep per-run SSE open while the selected run is actually running/queued;
  // idle runs rely on the single global /api/runs/stream to avoid exhausting browser HTTP/1.1 6-connection pools.
  const isActiveRunStreaming = Boolean(
    activeRunId &&
      (activeRun?.status === 'running' ||
        activeRun?.status === 'queued' ||
        globalRunningIds.includes(activeRunId))
  );

  const mountTesthub = useOnceVisible(sidebarMode === 'testhub');
  const mountStream = useOnceVisible(workspaceTab === 'stream' || isActiveRunStreaming);
  const mountDiff = useOnceVisible(workspaceTab === 'diff');

  // Effect 2: Subscribe to per-run SSE strictly while streaming (throttled stream_delta + O(1) batched event dedup)
  useEffect(() => {
    if (!activeRunId) return;
    if (!isActiveRunStreaming) {
      if (prevStreamingRunIdRef.current === activeRunId) {
        prevStreamingRunIdRef.current = null;
        setStreamingDelta(null);
        setDiffRefreshSeq((n) => n + 1);
        void resyncActiveRun(activeRunId);
      }
      return;
    }

    prevStreamingRunIdRef.current = activeRunId;
    let cancelled = false;
    const seenSeqs = new Set<number>(
      runEventsRef.current.filter((e) => e.run_id === activeRunId).map((e) => e.seq)
    );
    let pendingEvents: RunEventRecord[] = [];
    let eventsFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingDelta: StreamDeltaState | null | undefined = undefined;
    let deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let currentRunStatus: RunStatus = 'running';
    let lastActivityAt = Date.now();

    const flushPendingEvents = () => {
      eventsFlushTimer = null;
      if (cancelled || pendingEvents.length === 0) return;
      const batch = pendingEvents;
      pendingEvents = [];
      const prev = runEventsRef.current;
      const merged = mergeEventsBySeq(activeRunId, prev, batch);
      const addedCount = Math.max(0, merged.length - prev.length);
      runEventsRef.current = merged;
      setRunEvents(merged);
      if (addedCount > 0) {
        setRunEventsMeta((prevMeta) =>
          prevMeta
            ? {
                ...prevMeta,
                total: Math.max(prevMeta.total, merged.at(-1)?.seq ?? 0, merged.length),
                loaded: merged.length,
                windowStartSeq: prevMeta.windowStartSeq || merged[0]?.seq || 0,
              }
            : null
        );
      }
    };

    const flushPendingDelta = () => {
      deltaFlushTimer = null;
      if (cancelled || pendingDelta === undefined) return;
      const next = pendingDelta;
      pendingDelta = undefined;
      setStreamingDelta(next);
    };

    const triggerResync = () =>
      void resyncActiveRun(activeRunId, {
        seenSeqs,
        drainPending: () => {
          if (eventsFlushTimer) {
            clearTimeout(eventsFlushTimer);
            eventsFlushTimer = null;
          }
          const drained = pendingEvents;
          pendingEvents = [];
          return drained;
        },
        onSnapshot: (run) => {
          lastActivityAt = Date.now();
          currentRunStatus = run.status;
          if (run.status !== 'running' && deltaFlushTimer) {
            clearTimeout(deltaFlushTimer);
            deltaFlushTimer = null;
            pendingDelta = undefined;
          }
        },
      });

    const es = new EventSource(`/api/runs/${encodeURIComponent(activeRunId)}/stream`);
    es.addEventListener('ping', () => {
      lastActivityAt = Date.now();
      lastSuccessfulSyncPerfMsRef.current = performance.now();
    });
    let lastStreamDeltaText = '';
    es.onopen = () => {
      lastActivityAt = Date.now();
      // Always resync after subscribe (safely coalesced) to eliminate any subscribe-before-snapshot event gap
      triggerResync();
    };
    es.addEventListener('event', (e) => {
      try {
        lastActivityAt = Date.now();
        lastSuccessfulSyncPerfMsRef.current = performance.now();
        const ev = JSON.parse((e as MessageEvent).data) as RunEventRecord;
        if (ev.kind === 'message' || ev.kind === 'done' || ev.kind === 'error') {
          if (deltaFlushTimer) {
            clearTimeout(deltaFlushTimer);
            deltaFlushTimer = null;
          }
          pendingDelta = undefined;
          lastStreamDeltaText = '';
          setStreamingDelta(null);
        }
        // Deduplicate by `seq` BEFORE updating local runtime activity anchor so replayed events
        // cannot falsely reset silence duration! Also ignore repeated diagnostic noise tagged with
        // `progressSuppressed: true` by the backend.
        if (seenSeqs.has(ev.seq)) return;
        seenSeqs.add(ev.seq);
        if (shouldEventResetLocalSilence(ev)) {
          markLocalRunAnchorActivity(
            runtimeAnchorsRef.current,
            activeRunId,
            performance.now(),
            ev.title
          );
          if (stalledByRunIdRef.current[activeRunId]) {
            recomputeStalledRunsRef.current(allRunsRef.current, serverSyncDegradedRef.current);
          }
        }
        pendingEvents.push(ev);
        if (ev.kind === 'message' || ev.kind === 'user' || ev.kind === 'done' || ev.kind === 'error') {
          if (eventsFlushTimer) {
            clearTimeout(eventsFlushTimer);
            eventsFlushTimer = null;
          }
          flushPendingEvents();
        } else if (!eventsFlushTimer) {
          eventsFlushTimer = setTimeout(flushPendingEvents, 60);
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('stream_delta', (e) => {
      try {
        lastActivityAt = Date.now();
        lastSuccessfulSyncPerfMsRef.current = performance.now();
        const chunk = JSON.parse((e as MessageEvent).data) as {
          text?: string;
          done?: boolean;
          actor?: 'coder' | 'reviewer';
          runner?: RunnerType;
          model?: string;
          label?: string;
          round?: number;
          crossSessionId?: string;
        };
        if (chunk.done) {
          if (deltaFlushTimer) {
            clearTimeout(deltaFlushTimer);
            deltaFlushTimer = null;
          }
          pendingDelta = undefined;
          lastStreamDeltaText = '';
          setStreamingDelta(null);
        } else if (typeof chunk.text === 'string') {
          if (chunk.text.length > 0 && chunk.text !== lastStreamDeltaText) {
            lastStreamDeltaText = chunk.text;
            markLocalRunAnchorActivity(runtimeAnchorsRef.current, activeRunId, performance.now());
            if (stalledByRunIdRef.current[activeRunId]) {
              recomputeStalledRunsRef.current(allRunsRef.current, serverSyncDegradedRef.current);
            }
          }
          pendingDelta = {
            text: chunk.text,
            actor: chunk.actor,
            runner: chunk.runner,
            model: chunk.model,
            label: chunk.label,
            round: chunk.round,
            crossSessionId: chunk.crossSessionId,
          };
          if (!streamVisibleRef.current) {
            if (deltaFlushTimer) clearTimeout(deltaFlushTimer);
            flushPendingDelta();
          } else if (!deltaFlushTimer) {
            deltaFlushTimer = setTimeout(flushPendingDelta, chunk.text.length > 4000 ? 275 : 100);
          }
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('diff_updated', () => {
      lastActivityAt = Date.now();
      setDiffRefreshSeq((n) => n + 1);
    });
    es.addEventListener('queue_update', (e) => {
      try {
        lastActivityAt = Date.now();
        const data = JSON.parse((e as MessageEvent).data) as {
          runId?: string;
          queue?: QueuedFollowupItem[];
        };
        if (Array.isArray(data.queue)) {
          applyServerQueue(data.runId || activeRunId, data.queue);
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('run_status', (e) => {
      try {
        lastActivityAt = Date.now();
        const rawUpdated = JSON.parse((e as MessageEvent).data) as RunRecord;
        const updated = mergeIncomingRun(rawUpdated, { recordObserved: true });
        if (!updated) return;
        currentRunStatus = updated.status;
        observeRunStatus(updated);
        const prevWsPaths = (activeRunRef.current?.workspaces || [])
          .filter((w) => w.access === 'write')
          .map((w) => `${w.id}:${w.worktree_path || ''}`)
          .join('|');
        const nextWsPaths = (updated.workspaces || [])
          .filter((w) => w.access === 'write')
          .map((w) => `${w.id}:${w.worktree_path || ''}`)
          .join('|');
        if (updated.workspaces && updated.workspaces.length > 0) {
          const clearedWorktreeIds = updated.workspaces
            .filter((w) => w.access === 'write' && w.workspace_mode === 'worktree' && !w.worktree_path)
            .map((w) => w.id);
          if (clearedWorktreeIds.length > 0) {
            setActiveRunWorktreeExists(false);
            setActiveRunMissingWorkspaceIds((prev) =>
              Array.from(new Set([...prev, ...clearedWorktreeIds]))
            );
          } else if (nextWsPaths !== prevWsPaths) {
            setActiveRunWorktreeExists(true);
            setActiveRunMissingWorkspaceIds([]);
          }
        } else if (updated.worktree_path && !activeRunRef.current?.worktree_path) {
          setActiveRunWorktreeExists(true);
          setActiveRunMissingWorkspaceIds([]);
        } else if (!updated.worktree_path && updated.workspace_mode !== 'direct') {
          setActiveRunWorktreeExists(false);
        }
        setActiveRun(updated);
        setTaskRuns((prev) => mapIfChanged(prev, (r) => (r.id === updated.id ? updated : r)));
        if (updated.status !== 'running') {
          if (deltaFlushTimer) {
            clearTimeout(deltaFlushTimer);
            deltaFlushTimer = null;
          }
          pendingDelta = undefined;
          setStreamingDelta(null);
        }
      } catch {
        // ignore
      }
    });

    // Named heartbeat every 20s. Quiet open streams get a small gap check before a full reload.
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && (currentRunStatus === 'running' || Date.now() - lastActivityAt > 8_000)) {
        triggerResync();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    let checkingGap = false;
    let lastGapCheckAt = 0;
    const watchdogTimer = setInterval(() => {
      if (document.visibilityState === 'hidden' || currentRunStatus !== 'running' || checkingGap) return;
      const idleMs = Date.now() - lastActivityAt;
      const open = es.readyState === EventSource.OPEN;
      if (idleMs < (open ? 45_000 : 12_000)) return;
      const cursor = open && runEventsRef.current.length > 0
        ? contiguousWindowEnd(runEventsRef.current, runEventsMetaRef.current?.windowStartSeq ?? 0)
        : 0;
      if (!cursor || idleMs >= 90_000) {
        triggerResync();
        return;
      }
      if (Date.now() - lastGapCheckAt < 30_000) return;
      lastGapCheckAt = Date.now();
      checkingGap = true;
      void api.getRunEventsAfter(activeRunId, cursor, 100).then(({ events, hasMoreAfter }) => {
        if (cancelled || document.visibilityState === 'hidden' || activeRunIdRef.current !== activeRunId) return;
        for (const event of events) {
          if (seenSeqs.has(event.seq)) continue;
          seenSeqs.add(event.seq);
          pendingEvents.push(event);
        }
        if (eventsFlushTimer) clearTimeout(eventsFlushTimer);
        flushPendingEvents();
        if (hasMoreAfter || events.some(event => event.kind === 'done' || event.kind === 'error')) triggerResync();
      }).catch(() => {
        if (!cancelled && document.visibilityState !== 'hidden') triggerResync();
      }).finally(() => { checkingGap = false; });
    }, 6_000);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearInterval(watchdogTimer);
      if (eventsFlushTimer) clearTimeout(eventsFlushTimer);
      if (deltaFlushTimer) clearTimeout(deltaFlushTimer);
      es.close();
    };
  }, [activeRunId, isActiveRunStreaming, observeRunStatus, resyncActiveRun]);

  const resetYunxiaoWorkspaceContext = useCallback(() => {
    bootstrapSeqRef.current += 1;
    listReqSeqRef.current += 1;
    detailReqSeqRef.current += 1;
    testhubReposSeqRef.current += 1;
    testhubDirSeqRef.current += 1;
    testhubSearchSeqRef.current += 1;
    lastSelectedByModeRef.current = { projex: null, testhub: null };
    committedWorkitemsScopeRef.current = null;
    setIdentity(null);
    setProjects([]);
    setSprints([]);
    setWorkitems([]);
    setSelectedWorkitemId(null);
    setDetail(null);
    setDetailLoadError('');
    setActiveRunId(null);
    setActiveRun(null);
    setTaskRuns([]);
    setProjectId('');
    setSprintId('');
    setTestRepos([]);
    setSelectedTestRepoId('');
    setTestDirectories([]);
    setSelectedTestDirId('');
    setTestcases([]);
    setTestcasesTotal(0);
    setTestcasesPage(1);
    setLoadingTestRepos(false);
    setLoadingTestcases(false);
    setTesthubError('');
  }, []);

  const handleSettingsSaved = useCallback(
    async (opts?: { resetYunxiaoContext?: boolean; scope?: 'settings' | 'repos' | 'full' }) => {
      if (opts?.resetYunxiaoContext) {
        resetYunxiaoWorkspaceContext();
        await loadBootstrap();
        return;
      }
      if (opts?.scope === 'settings') {
        const res = await api.getSettings();
        settingsRef.current = res.settings;
        setSettings(res.settings);
        setYunxiaoProfiles(res.yunxiaoProfiles || []);
        setTestEnvProfiles(res.testEnvProfiles || []);
        setClis(res.clis || []);
        return;
      }
      if (opts?.scope === 'repos') {
        const res = await api.listRepos(true);
        reposRef.current = res.repos;
        setRepos(res.repos);
        return;
      }
      await loadBootstrap();
    },
    [resetYunxiaoWorkspaceContext, loadBootstrap]
  );

  const handleSwitchYunxiaoProfile = async (profileId: string) => {
    setListError('');
    setLoadingList(true);
    try {
      await api.activateYunxiaoProfile(profileId);
      resetYunxiaoWorkspaceContext();
      await loadBootstrap();
    } catch (e) {
      setListError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingList(false);
    }
  };

  const handleChangeProject = async (nextProjId: string) => {
    const seq = ++listReqSeqRef.current;
    setSidebarMode('projex');
    setProjectId(nextProjId);
    setLoadingList(true);
    setListError('');
    try {
      const sprRes = await api.listSprints(nextProjId);
      if (seq !== listReqSeqRef.current) return;
      setSprints(sprRes.sprints);
      const nextSprint = sprRes.sprints[0]?.id || '';
      setSprintId(nextSprint);
      if (nextProjId) {
        void api
          .saveSettings({ yunxiao_project_id: nextProjId, yunxiao_sprint_id: nextSprint })
          .catch(() => {});
      }
      const wiRes = await taskListSync.load(nextProjId, nextSprint);
      if (seq !== listReqSeqRef.current) return;
      lastWorkitemsSyncAtRef.current = Date.now();
      const mergedWi = wiRes.items.map((item) => mergeIncomingListItemRuns(item, item.id));
      committedWorkitemsScopeRef.current = makeWorkitemScopeKey(
        identityScopeRef.current,
        nextProjId,
        nextSprint
      );
      setWorkitems(mergedWi);
      if (wiRes.yunxiaoError) setListError(wiRes.yunxiaoError);
      if (sidebarModeRef.current === 'projex') {
        setSelectedWorkitemId(firstProjectItem(mergedWi));
      }
    } catch (e) {
      if (seq !== listReqSeqRef.current) return;
      setListError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === listReqSeqRef.current) setLoadingList(false);
    }
  };

  const handleChangeSprint = async (nextSprintId: string) => {
    const seq = ++listReqSeqRef.current;
    setSidebarMode('projex');
    setSprintId(nextSprintId);
    setLoadingList(true);
    setListError('');
    try {
      const targetProj = projectIdRef.current;
      if (targetProj) {
        void api
          .saveSettings({ yunxiao_project_id: targetProj, yunxiao_sprint_id: nextSprintId })
          .catch(() => {});
      }
      const wiRes = await taskListSync.load(targetProj, nextSprintId);
      if (seq !== listReqSeqRef.current) return;
      lastWorkitemsSyncAtRef.current = Date.now();
      const mergedWi = wiRes.items.map((item) => mergeIncomingListItemRuns(item, item.id));
      committedWorkitemsScopeRef.current = makeWorkitemScopeKey(
        identityScopeRef.current,
        targetProj,
        nextSprintId
      );
      setWorkitems(mergedWi);
      if (wiRes.yunxiaoError) setListError(wiRes.yunxiaoError);
      if (sidebarModeRef.current === 'projex') {
        setSelectedWorkitemId(firstProjectItem(mergedWi));
      }
    } catch (e) {
      if (seq !== listReqSeqRef.current) return;
      setListError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === listReqSeqRef.current) setLoadingList(false);
    }
  };

  const handleParseUrl = async (url: string) => {
    const parsed = await api.parseYunxiaoUrl(url, true);
    if (parsed.testRepoId) {
      setSidebarMode('testhub');
      handleSelectTestRepo(parsed.testRepoId, { preserveSelection: Boolean(parsed.workitemId) });
      if (parsed.testDirectoryId) {
        setSelectedTestDirId(parsed.testDirectoryId);
      }
      if (parsed.workitemId) {
        setSelectedWorkitemId(parsed.workitemId);
        setMobilePane('workspace');
      } else if (
        selectedWorkitemIdRef.current &&
        !selectedWorkitemIdRef.current.startsWith(`tc:${parsed.testRepoId}:`)
      ) {
        setSelectedWorkitemId(null);
      }
      return;
    }
    const nextProj = parsed.projectId || projectId;
    if (!nextProj) {
      throw new Error('未能确定目标云效项目 ID，请粘贴含 /projex/project/ 的完整链接');
    }
    setSidebarMode('projex');
    const switchedProj = Boolean(parsed.projectId && parsed.projectId !== projectId);
    const seq = ++listReqSeqRef.current;
    setProjectId(nextProj);
    setLoadingList(true);
    setListError('');
    try {
      const sprRes = await api.listSprints(nextProj);
      if (seq !== listReqSeqRef.current) return;
      setSprints(sprRes.sprints);
      const resolvedSprint =
        parsed.sprintId ??
        (switchedProj
          ? sprRes.sprints.find((s) => /doing|running|in_progress|进行/i.test(s.status || ''))?.id ||
            sprRes.sprints[0]?.id ||
            ''
          : sprintId);
      setSprintId(resolvedSprint);
      if (nextProj) {
        void api
          .saveSettings({ yunxiao_project_id: nextProj, yunxiao_sprint_id: resolvedSprint })
          .catch(() => {});
      }
      const wiRes = await taskListSync.load(nextProj, resolvedSprint);
      if (seq !== listReqSeqRef.current) return;
      lastWorkitemsSyncAtRef.current = Date.now();
      const mergedWi = wiRes.items.map((item) => mergeIncomingListItemRuns(item, item.id));
      committedWorkitemsScopeRef.current = makeWorkitemScopeKey(
        identityScopeRef.current,
        nextProj,
        resolvedSprint
      );
      setWorkitems(mergedWi);
      if (wiRes.yunxiaoError) setListError(wiRes.yunxiaoError);
      if (parsed.workitemId) {
        setSelectedWorkitemId(parsed.workitemId);
        setMobilePane('workspace');
      } else {
        setSelectedWorkitemId(firstProjectItem(mergedWi));
      }
    } finally {
      if (seq === listReqSeqRef.current) setLoadingList(false);
    }
  };

  const handleRefreshTesthub = useCallback(() => {
    setTesthubReloadTick((n) => n + 1);
    const curWid = selectedWorkitemIdRef.current;
    if (curWid && curWid.startsWith('tc:')) {
      void loadWorkitemDetail(curWid);
    }
  }, [loadWorkitemDetail]);

  const mergeSameScopeRefresh = useCallback(
    (
      prev: WorkitemSummary[],
      wiRes: { items: WorkitemSummary[]; partial?: boolean; yunxiaoError?: string },
      sameScope: boolean
    ): WorkitemSummary[] => {
      const prevById = new Map(prev.map((item) => [item.id, item]));
      const refreshed = wiRes.items.map((raw) => {
        const fresh = mergeIncomingListItemRuns(raw, raw.id, {
          preserveDeletedMarkers: true,
        });
        return mergeWorkitemRefreshItem(
          fresh,
          prevById.get(fresh.id),
          recentlyDeletedRunIdsRef.current,
          hasWorkitemPrefsSupplements(fresh.id)
        );
      });
      return preservePartialRefreshWorkitems(prev, refreshed, {
        partial: wiRes.partial,
        yunxiaoError: wiRes.yunxiaoError,
        sameScope,
      });
    },
    [hasWorkitemPrefsSupplements, mergeIncomingListItemRuns]
  );

  const handleRefreshWorkitems = useCallback(
    async (reloadDetail = true) => {
      if (sidebarModeRef.current === 'testhub') {
        setTesthubReloadTick((n) => n + 1);
      }
      const seq = ++listReqSeqRef.current;
      const reqProfile = identityScopeRef.current;
      const reqProj = projectIdRef.current;
      const reqSprint = sprintIdRef.current;
      const reqScope = makeWorkitemScopeKey(reqProfile, reqProj, reqSprint);
      setLoadingList(true);
      setListError('');
      try {
        const wiRes = await taskListSync.load(reqProj, reqSprint);
        if (
          seq !== listReqSeqRef.current ||
          reqProfile !== identityScopeRef.current ||
          reqProj !== projectIdRef.current ||
          reqSprint !== sprintIdRef.current
        ) {
          return;
        }
        lastWorkitemsSyncAtRef.current = Date.now();
        const isSameScope = committedWorkitemsScopeRef.current === reqScope;
        committedWorkitemsScopeRef.current = reqScope;
        setWorkitems((prev) => mergeSameScopeRefresh(prev, wiRes, isSameScope));
        if (wiRes.yunxiaoError) setListError(wiRes.yunxiaoError);
        if (reloadDetail && selectedWorkitemIdRef.current) {
          await loadWorkitemDetail(selectedWorkitemIdRef.current);
        }
      } catch (e) {
        if (seq !== listReqSeqRef.current) return;
        setListError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === listReqSeqRef.current) setLoadingList(false);
      }
    },
    [loadWorkitemDetail, mergeSameScopeRefresh, taskListSync]
  );

  // Quietly refresh sidebar Yunxiao statuses when returning from an external tab/window (e.g. Yunxiao web UI)
  useEffect(() => {
    const SILENT_REFRESH_COOLDOWN_MS = 20_000;
    const triggerSilentRefresh = () => {
      if (document.visibilityState !== 'visible') return;
      if (silentWorkitemsRefreshInFlightRef.current || loadingListRef.current) return;
      const reqProfile = identityScopeRef.current;
      const reqProj = projectIdRef.current;
      const reqSprint = sprintIdRef.current;
      const reqScope = makeWorkitemScopeKey(reqProfile, reqProj, reqSprint);
      if (!reqProj && !detailRef.current?.isLocal) return;
      if (Date.now() - lastWorkitemsSyncAtRef.current < SILENT_REFRESH_COOLDOWN_MS) return;

      const seqAtStart = listReqSeqRef.current;
      const detailSeqAtStart = detailReqSeqRef.current;
      lastWorkitemsSyncAtRef.current = Date.now();
      silentWorkitemsRefreshInFlightRef.current = true;
      void taskListSync
        .load(reqProj, reqSprint)
        .then((wiRes) => {
          if (
            seqAtStart !== listReqSeqRef.current ||
            reqProfile !== identityScopeRef.current ||
            reqProj !== projectIdRef.current ||
            reqSprint !== sprintIdRef.current
          ) {
            return;
          }
          lastWorkitemsSyncAtRef.current = Date.now();
          const isSameScope = committedWorkitemsScopeRef.current === reqScope;
          committedWorkitemsScopeRef.current = reqScope;
          setWorkitems((prev) => mergeSameScopeRefresh(prev, wiRes, isSameScope));
          const curDetail = detailRef.current;
          if (curDetail && detailSeqAtStart === detailReqSeqRef.current && !editsDuringLoadRef.current &&
              curDetail.id === selectedWorkitemIdRef.current && !(curDetail.isLocal && localTaskEditorRef.current)) {
            const freshMatch = wiRes.items.find((i) => i.id === curDetail.id);
            if (
              freshMatch &&
              (freshMatch.statusId !== curDetail.statusId ||
                freshMatch.statusName !== curDetail.statusName ||
                freshMatch.subject !== curDetail.subject ||
                freshMatch.updatedAt !== curDetail.updatedAt)
            ) {
              const targetId = curDetail.id;
              const detailSeq = ++detailReqSeqRef.current;
              return api.getWorkitemDetail(targetId).then(({ workitem }) => {
                if (detailReqSeqRef.current !== detailSeq || seqAtStart !== listReqSeqRef.current ||
                    selectedWorkitemIdRef.current !== targetId || (curDetail.isLocal && localTaskEditorRef.current)) return;
                setDetail(prev => prev === curDetail && (!prev.isLocal || workitem.updatedAt >= prev.updatedAt)
                  ? workitem : prev);
              });
            }
          }
        })
        .catch(() => {
          // Non-fatal background sync; keep current list intact
        })
        .finally(() => {
          silentWorkitemsRefreshInFlightRef.current = false;
        });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') triggerSilentRefresh();
    };
    const onWindowFocus = () => {
      triggerSilentRefresh();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onWindowFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onWindowFocus);
    };
  }, [hasWorkitemPrefsSupplements, mergeIncomingListItemRuns, taskListSync]);

  const handleCloseRunsDrawer = useCallback(() => setRunsDrawerOpen(false), []);
  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
    setFocusPresetsToken(0);
    const stashed = stashedNewRunDraftRef.current;
    if (stashed && stashed.reopenOnSettingsClose && stashed.workitemId === selectedWorkitemIdRef.current) {
      stashed.reopenOnSettingsClose = false;
      setNewRunModalError('');
      setNewRunModalOpen(true);
    }
  }, []);
  const handleOpenUpdateFromSettings = useCallback(() => {
    if (stashedNewRunDraftRef.current) {
      stashedNewRunDraftRef.current.reopenOnSettingsClose = false;
    }
    setSettingsOpen(false);
    setFocusPresetsToken(0);
    setUpdateModalOpen(true);
  }, []);
  const handleOpenHelpFromSettings = useCallback((section: HelpGuideSection = 'quickstart') => {
    if (stashedNewRunDraftRef.current) {
      stashedNewRunDraftRef.current.reopenOnSettingsClose = false;
    }
    setSettingsOpen(false);
    setFocusPresetsToken(0);
    setHelpSection(section);
    setHelpOpen(true);
  }, []);
  const handleManageQuickPrompts = useCallback(() => {
    setSettingsTab('ai');
    setSettingsPresetGroup(detailRef.current?.isTestcase ? 'testcase' : 'task');
    setFocusPresetsToken((n) => n + 1);
    setSettingsOpen(true);
  }, []);
  const handleTestEnvProfilesChange = useCallback((next: SafeTestEnvProfile[]) => {
    setTestEnvProfiles(next);
    setSelectedTestEnvId((prev) => (prev && next.some((e) => e.id === prev) ? prev : ''));
  }, []);
  const handleManageReviewPrompts = useCallback(() => {
    setSettingsTab('ai');
    setSettingsPresetGroup('review');
    setFocusPresetsToken((n) => n + 1);
    setSettingsOpen(true);
  }, []);
  const handleCloseUpdateModal = useCallback(() => setUpdateModalOpen(false), []);
  const handleCloseHelp = useCallback(() => setHelpOpen(false), []);
  const handleCloseLocalTask = useCallback(() => setLocalTaskEditor(null), []);
  const handleEditLocalTask = useCallback((task: WorkitemDetail) => {
    if (task.isLocal && !deletingTaskIdsRef.current.has(task.id) && !updatingStatusIdsRef.current.has(task.id)) {
      setLocalTaskEditor(task);
    }
  }, []);
  const handleRefreshRunsDrawer = useCallback(async () => {
    const curRunId = activeRunIdRef.current;
    await Promise.all([
      refreshAllRuns(),
      handleRefreshWorkitems(false),
      curRunId ? resyncActiveRun(curRunId) : Promise.resolve(),
    ]);
  }, [refreshAllRuns, handleRefreshWorkitems, resyncActiveRun]);

  const handleTrackScopeUpload = useCallback((scopeKey: string, promise: Promise<void>) => {
    if (!scopeKey || scopeKey.startsWith('loading:')) return;
    let set = scopeUploadPromisesRef.current.get(scopeKey);
    if (!set) {
      set = new Set<Promise<void>>();
      scopeUploadPromisesRef.current.set(scopeKey, set);
    }
    set.add(promise);
    void promise.finally(() => {
      const current = scopeUploadPromisesRef.current.get(scopeKey);
      current?.delete(promise);
      if (current && current.size === 0) {
        scopeUploadPromisesRef.current.delete(scopeKey);
      }
    });
  }, []);

  const flushActiveContext = useCallback(
    async (targetWid?: string | null, targetRunId?: string | null) => {
      // 1. Synchronously commit any pending 400ms debounced textarea notes into their original scope writer
      detailNotesFlushRef.current?.();
      const wid = targetWid !== undefined ? targetWid : selectedWorkitemIdRef.current;
      const runId = targetRunId !== undefined ? targetRunId : activeRunIdRef.current;

      // 2. Wait for any in-flight file uploads belonging strictly to this target scope
      const uploadWaits: Promise<void>[] = [];
      if (wid) {
        const wiUploads = scopeUploadPromisesRef.current.get(`wi:${wid}`);
        if (wiUploads) uploadWaits.push(...Array.from(wiUploads));
      }
      if (runId) {
        const runUploads = scopeUploadPromisesRef.current.get(`run:${runId}`);
        if (runUploads) uploadWaits.push(...Array.from(runUploads));
      }
      if (uploadWaits.length > 0) {
        await Promise.allSettled(uploadWaits);
        detailNotesFlushRef.current?.();
      }

      // 3. Refuse to proceed if an unresolved multi-tab text conflict exists on this run (never auto-overwrite!)
      if (runId && runNotesConflictsRef.current[runId]) {
        throw new Error(
          '本会话补充文字存在多窗口编辑冲突，请先在「任务简报」中选择「保留我的草稿并保存」或「采用云端最新内容」后再继续'
        );
      }

      // 4. Flush serialized PATCH/PUT writers for the captured target workitem and/or run
      await Promise.all([
        wid ? prefsWriter.flush(wid) : Promise.resolve(),
        runId ? runContextWriter.flush(runId) : Promise.resolve(),
      ]);
    },
    [prefsWriter, runContextWriter]
  );

  const handleBeforeCrossReview = useCallback(
    () => flushActiveContext(selectedWorkitemIdRef.current, activeRunIdRef.current),
    [flushActiveContext]
  );

  const handleLaunchRun = async (
    mode: RunMode,
    supplementsOverride?: RunSupplementsDraft
  ): Promise<boolean> => {
    if (!detail || launching) return false;
    if (selectedWorkitemId && detail.id !== selectedWorkitemId) return false;
    const launchWid = detail.id;
    const launchDetailSeq = detailReqSeqRef.current;
    const isTestcaseLaunch = Boolean(detail.isTestcase);
    const preCfg = latestLaunchCfgRef.current;
    const preIsScratch = Boolean(
      preCfg.repoId === SCRATCH_REPO_ID ||
        (isTestcaseLaunch && !preCfg.repoId) ||
        (!preCfg.repoId && reposRef.current.length === 0)
    );
    if (!preIsScratch && !preCfg.repoId) {
      setSettingsTab('repos');
      setSettingsOpen(true);
      return false;
    }
    setLaunching(true);
    setBannerError('');
    if (supplementsOverride) {
      setNewRunModalError('');
    }
    try {
      // Only flush workitem_prefs draft when launching directly from Tab 01 (0-run task draft);
      // NewRunModal supplies its own isolated local draft.
      if (!supplementsOverride) {
        await flushActiveContext(launchWid, null);
      } else {
        await prefsWriter.flush(launchWid);
      }
      // Cancel launch if user switched tasks or detail reloaded while waiting for prefs flush
      if (
        selectedWorkitemIdRef.current !== launchWid ||
        detailReqSeqRef.current !== launchDetailSeq
      ) {
        return false;
      }
      const cfg = latestLaunchCfgRef.current;
      const isScratch = Boolean(
        cfg.repoId === SCRATCH_REPO_ID ||
          (isTestcaseLaunch && !cfg.repoId) ||
          (!cfg.repoId && reposRef.current.length === 0)
      );
      const targetRepoObj = isScratch ? undefined : reposRef.current.find((r) => r.id === cfg.repoId);
      const isNonGit = isScratch || targetRepoObj?.is_git === false;
      const validTestEnvId =
        cfg.testEnvId && testEnvProfilesRef.current.some((e) => e.id === cfg.testEnvId)
          ? cfg.testEnvId
          : '';
      const effectiveLaunchPerm: PermissionMode =
        cfg.permissionMode === 'full' &&
        !isScratch &&
        cfg.linkedWorkspaces.some((w) => w.access === 'readonly')
          ? 'workspace'
          : cfg.permissionMode;
      const launchNotes = supplementsOverride
        ? supplementsOverride.userNotes
        : userNotesMapRef.current[launchWid] || '';
      const launchImages = supplementsOverride
        ? supplementsOverride.userImages
        : userImagesMapRef.current[launchWid] || [];
      const launchAttachments = supplementsOverride
        ? supplementsOverride.userAttachments
        : userAttachmentsMapRef.current[launchWid] || [];
      const { run: rawRun } = await api.startRun({
        workitemId: launchWid,
        repoId: isScratch ? SCRATCH_REPO_ID : cfg.repoId,
        testEnvId: validTestEnvId || undefined,
        runner: cfg.runner,
        model: cfg.model || undefined,
        effort: cfg.effort || undefined,
        permissionMode: effectiveLaunchPerm,
        workspaceMode: isNonGit ? 'direct' : cfg.workspaceMode,
        linkedWorkspaces:
          !isScratch && cfg.linkedWorkspaces.length > 0 ? cfg.linkedWorkspaces : undefined,
        mode,
        baseBranch: isNonGit ? '' : cfg.baseBranch,
        userNotes: launchNotes,
        userImages: launchImages,
        userAttachments: launchAttachments,
        userImageFiles: launchImages.map((i) => i.filename),
        userAttachmentFiles: launchAttachments.map((a) => a.filename),
      });
      const run = syncRunSnapshotToLists(rawRun);
      if (stashedNewRunDraftRef.current?.workitemId === launchWid) {
        stashedNewRunDraftRef.current = null;
      }
      if (!run) {
        setNewRunModalError('');
        return true;
      }
      if (selectedWorkitemIdRef.current === launchWid) {
        const alreadyActiveViaSse = activeRunIdRef.current === run.id;
        setTaskRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
        setActiveRunId(run.id);
        setActiveRun(run);
        if (!alreadyActiveViaSse) {
          setActiveRunBugs([]);
          setServerCrossCheckpoint(null);
          runEventsRef.current = [];
          setRunEvents([]);
          setRunQueue([]);
          setStreamingDelta(null);
        }
        setWorkspaceTab('stream');
      }
      setNewRunModalError('');
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (selectedWorkitemIdRef.current === launchWid) {
        if (supplementsOverride) {
          setNewRunModalError(msg);
        } else {
          setBannerError(msg);
        }
      }
      return false;
    } finally {
      setLaunching(false);
    }
  };

  // Publish confirmed local fields without rehydrating the active session or draft inputs.
  const applyLocalTask = useCallback((task: WorkitemSummary, description?: string) => {
    if (deletedLocalTaskIdsRef.current.has(task.id)) return;
    taskListSync.record(task.id, task);
    setWorkitems((prev) => mergeLocalTask(prev, task));
    const fields = { ...task, ...(description !== undefined ? { descriptionMarkdown: description } : {}) };
    const edits = editsDuringLoadRef.current;
    if (edits?.id === task.id) edits.local = { ...edits.local, ...fields };
    setDetail((prev) => prev?.id === task.id ? { ...prev, ...fields } : prev);
    const rename = (run: RunRecord) => syncTaskTitle(run, task);
    if (workitemsRef.current.find((item) => item.id === task.id)?.subject === task.subject) return;
    for (const [id, run] of confirmedRunCacheRef.current) {
      if (run.workitem_id === task.id) confirmedRunCacheRef.current.set(id, rename(run));
    }
    setAllRuns((prev) => prev.map(rename));
    setTaskRuns((prev) => prev.map(rename));
    setActiveRun((prev) => prev && rename(prev));
  }, [taskListSync]);

  const handleStatusChange = async (newStatusId: string) => {
    if (!detail || !newStatusId) return;
    const targetWid = detail.id;
    const isRealYunxiaoItem = !detail.isLocal && !targetWid.startsWith('local-');
    if (
      isRealYunxiaoItem &&
      (!identity || (identity.mode !== 'mock' && (!identity.user?.id || !identity.orgId)))
    ) {
      setBannerError('云效账号身份信息尚未加载完成，无法校验操作人归属，请稍候刷新页面后再试');
      return;
    }
    const expectedContext = {
      expectedProfileId:
        identity?.mode === 'mock' ? 'mock' : identity?.profileId || undefined,
      expectedOrgId: identity?.orgId || undefined,
      expectedUserId: identity?.user?.id || undefined,
    };
    if (updatingStatusIdsRef.current.has(targetWid) || deletingTaskIdsRef.current.has(targetWid)) return;
    updatingStatusIdsRef.current.add(targetWid);
    setUpdatingStatusIds(Array.from(updatingStatusIdsRef.current));
    try {
      if (detail.isLocal || targetWid.startsWith('local-')) {
        // Use PATCH so the response carries the authoritative latest `task.description` along with
        // the new `updatedAt`, preventing stale-body + new-timestamp hybrid detail state (P1-02).
        const { task, workitem } = await api.updateLocalTask(targetWid, { statusId: newStatusId });
        applyLocalTask(workitem, task.description);
        return;
      }
      const { workitem } = await api.updateWorkitemStatus(targetWid, newStatusId, expectedContext);
      if (workitem?.isLocal) {
        applyLocalTask(workitem);
        return;
      }
      if (selectedWorkitemIdRef.current === targetWid) {
        await loadWorkitemDetail(targetWid);
      }
      void handleRefreshWorkitems(false);
    } catch (e) {
      if (selectedWorkitemIdRef.current === targetWid) {
        setBannerError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      updatingStatusIdsRef.current.delete(targetWid);
      setUpdatingStatusIds(Array.from(updatingStatusIdsRef.current));
    }
  };

  const handlePostComment = useCallback(
    async (targetWorkitemId: string, content: string) => {
      if (!targetWorkitemId) return;
      const isRealYunxiaoItem = !targetWorkitemId.startsWith('local-');
      if (
        isRealYunxiaoItem &&
        (!identity || (identity.mode !== 'mock' && (!identity.user?.id || !identity.orgId)))
      ) {
        throw new Error('云效账号身份信息尚未加载完成，无法校验操作人归属，请稍候刷新页面后再试');
      }
      const expectedContext = {
        expectedProfileId:
          identity?.mode === 'mock' ? 'mock' : identity?.profileId || undefined,
        expectedOrgId: identity?.orgId || undefined,
        expectedUserId: identity?.user?.id || undefined,
      };
      await api.postWorkitemComment(targetWorkitemId, content, expectedContext);
      if (selectedWorkitemIdRef.current === targetWorkitemId) {
        await loadWorkitemDetail(targetWorkitemId);
      }
    },
    [identity, loadWorkitemDetail]
  );

  const handleContinueRun = useCallback(
    async (payload: {
      message: string;
      mode?: RunMode;
      runner?: RunnerType;
      model?: string;
      effort?: string;
      permissionMode?: PermissionMode;
      userImageFiles?: string[];
    }) => {
      const reqRunId = activeRunIdRef.current;
      const reqWid = selectedWorkitemIdRef.current;
      if (!reqRunId) return;
      await flushActiveContext(reqWid, reqRunId);
      try {
        const res = await api.continueRun(reqRunId, payload);
        const merged = syncRunSnapshotToLists(res.run);
        if (activeRunIdRef.current === reqRunId) {
          if (merged) setActiveRun(merged);
          if (Array.isArray(res.queue)) applyServerQueue(reqRunId, res.queue);
        }
      } catch (err) {
        if (
          activeRunIdRef.current === reqRunId &&
          (err as { status?: number })?.status === 409 &&
          (err as { code?: string })?.code !== 'CONTEXT_CONFLICT'
        ) {
          void resyncActiveRun(reqRunId);
        }
        throw err;
      }
    },
    [applyServerQueue, flushActiveContext, resyncActiveRun, syncRunSnapshotToLists]
  );

  const applyReconciledQueueResponse = useCallback(
    (
      reqRunId: string,
      responseQueue: QueuedFollowupItem[],
      snapshotBeforeRequest: { runId: string; queue: QueuedFollowupItem[] } | null
    ) => {
      if (activeRunIdRef.current !== reqRunId) return;
      const reconciled = reconcileQueueMutationResponse({
        runId: reqRunId,
        responseQueue,
        snapshotBeforeRequest,
        latestSnapshot: latestQueueSnapshotRef.current,
      });
      applyServerQueue(reqRunId, reconciled.queue);
      if (reconciled.shouldResync) {
        void resyncActiveRun(reqRunId);
      }
    },
    [applyServerQueue, resyncActiveRun]
  );

  const handleEnqueueFollowup = useCallback(
    async (payload: {
      message: string;
      mode?: RunMode;
      runner?: RunnerType;
      model?: string;
      effort?: string;
      permissionMode?: PermissionMode;
      userImageFiles?: string[];
    }) => {
      const reqRunId = activeRunIdRef.current;
      const reqWid = selectedWorkitemIdRef.current;
      if (!reqRunId) return;
      const queueBeforeReq = latestQueueSnapshotRef.current;
      await flushActiveContext(reqWid, reqRunId);
      try {
        const res = await api.enqueueRunFollowup(reqRunId, payload);
        const merged = res.run ? syncRunSnapshotToLists(res.run) : null;
        if (activeRunIdRef.current === reqRunId) {
          applyReconciledQueueResponse(reqRunId, res.queue, queueBeforeReq);
          if (merged) setActiveRun(merged);
        }
      } catch (err) {
        if (
          activeRunIdRef.current === reqRunId &&
          (err as { status?: number })?.status === 409 &&
          (err as { code?: string })?.code !== 'CONTEXT_CONFLICT'
        ) {
          void resyncActiveRun(reqRunId);
        }
        throw err;
      }
    },
    [applyReconciledQueueResponse, flushActiveContext, resyncActiveRun, syncRunSnapshotToLists]
  );

  const handleSteerRun = useCallback(
    async (payload: {
      message: string;
      mode?: RunMode;
      runner?: RunnerType;
      model?: string;
      effort?: string;
      permissionMode?: PermissionMode;
      userImageFiles?: string[];
    }) => {
      const reqRunId = activeRunIdRef.current;
      const reqWid = selectedWorkitemIdRef.current;
      if (!reqRunId) return;
      const queueBeforeReq = latestQueueSnapshotRef.current;
      await flushActiveContext(reqWid, reqRunId);
      try {
        const res = await api.steerRun(reqRunId, payload);
        const merged = syncRunSnapshotToLists(res.run);
        if (activeRunIdRef.current === reqRunId) {
          if (merged) setActiveRun(merged);
          applyReconciledQueueResponse(reqRunId, res.queue, queueBeforeReq);
        }
      } catch (err) {
        if (
          activeRunIdRef.current === reqRunId &&
          (err as { status?: number })?.status === 409 &&
          (err as { code?: string })?.code !== 'CONTEXT_CONFLICT'
        ) {
          void resyncActiveRun(reqRunId);
        }
        throw err;
      }
    },
    [applyReconciledQueueResponse, flushActiveContext, resyncActiveRun, syncRunSnapshotToLists]
  );

  const handleRunQueuedNow = useCallback(
    async (itemId: string) => {
      const reqRunId = activeRunIdRef.current;
      const reqWid = selectedWorkitemIdRef.current;
      if (!reqRunId) return;
      const prevQueue = runQueueRef.current;
      const queueBeforeDispatch = latestQueueSnapshotRef.current;
      let hidden = optimisticHiddenQueueIdsRef.current.get(reqRunId);
      if (!hidden) {
        hidden = new Set<string>();
        optimisticHiddenQueueIdsRef.current.set(reqRunId, hidden);
      }
      hidden.add(itemId);
      // Immediately remove the queued item from UI so it never lingers while previous CLI exits
      setRunQueue((prev) => prev.filter((it) => it.id !== itemId));

      try {
        await flushActiveContext(reqWid, reqRunId);
        const res = await api.runQueuedFollowupNow(reqRunId, itemId);
        hidden.delete(itemId);
        if (hidden.size === 0) optimisticHiddenQueueIdsRef.current.delete(reqRunId);
        const merged = syncRunSnapshotToLists(res.run);
        if (activeRunIdRef.current === reqRunId) {
          if (merged) setActiveRun(merged);
          applyReconciledQueueResponse(reqRunId, res.queue, queueBeforeDispatch);
        }
      } catch (err) {
        hidden.delete(itemId);
        if (hidden.size === 0) optimisticHiddenQueueIdsRef.current.delete(reqRunId);
        if (activeRunIdRef.current === reqRunId) {
          const latest = latestQueueSnapshotRef.current;
          const restoredQueue =
            latest?.runId === reqRunId &&
            (latest === queueBeforeDispatch || latest.queue.some((it) => it.id === itemId))
              ? latest.queue
              : prevQueue;
          applyServerQueue(reqRunId, restoredQueue);
          void resyncActiveRun(reqRunId);
        }
        throw err;
      }
    },
    [applyReconciledQueueResponse, applyServerQueue, flushActiveContext, resyncActiveRun, syncRunSnapshotToLists]
  );

  const handleRemoveQueuedItem = useCallback(
    async (itemId: string) => {
      const reqRunId = activeRunIdRef.current;
      if (!reqRunId) return null;
      const prevQueue = runQueueRef.current;
      const queueBeforeReq = latestQueueSnapshotRef.current;
      let hidden = optimisticHiddenQueueIdsRef.current.get(reqRunId);
      if (!hidden) {
        hidden = new Set<string>();
        optimisticHiddenQueueIdsRef.current.set(reqRunId, hidden);
      }
      hidden.add(itemId);
      setRunQueue((prev) => prev.filter((it) => it.id !== itemId));
      try {
        const res = await api.removeQueuedFollowup(reqRunId, itemId);
        hidden.delete(itemId);
        if (hidden.size === 0) optimisticHiddenQueueIdsRef.current.delete(reqRunId);
        applyReconciledQueueResponse(reqRunId, res.queue, queueBeforeReq);
        return res.removed;
      } catch (err) {
        hidden.delete(itemId);
        if (hidden.size === 0) optimisticHiddenQueueIdsRef.current.delete(reqRunId);
        if (activeRunIdRef.current === reqRunId) {
          const latest = latestQueueSnapshotRef.current;
          const restored =
            latest?.runId === reqRunId && latest !== queueBeforeReq ? latest.queue : prevQueue;
          applyServerQueue(reqRunId, restored);
          void resyncActiveRun(reqRunId);
        }
        throw err;
      }
    },
    [applyReconciledQueueResponse, applyServerQueue, resyncActiveRun]
  );

  const handleClearQueue = useCallback(async () => {
    const reqRunId = activeRunIdRef.current;
    if (!reqRunId) return;
    const prevQueue = runQueueRef.current;
    const queueBeforeReq = latestQueueSnapshotRef.current;
    const idsToHide = prevQueue.map((it) => it.id);
    let hidden = optimisticHiddenQueueIdsRef.current.get(reqRunId);
    if (!hidden) {
      hidden = new Set<string>();
      optimisticHiddenQueueIdsRef.current.set(reqRunId, hidden);
    }
    for (const id of idsToHide) hidden.add(id);
    setRunQueue([]);
    try {
      const res = await api.clearRunQueue(reqRunId);
      for (const id of idsToHide) hidden.delete(id);
      if (hidden.size === 0) optimisticHiddenQueueIdsRef.current.delete(reqRunId);
      applyReconciledQueueResponse(reqRunId, res.queue, queueBeforeReq);
    } catch (e) {
      for (const id of idsToHide) hidden.delete(id);
      if (hidden.size === 0) optimisticHiddenQueueIdsRef.current.delete(reqRunId);
      if (activeRunIdRef.current === reqRunId) {
        const latest = latestQueueSnapshotRef.current;
        const restored =
          latest?.runId === reqRunId && latest !== queueBeforeReq ? latest.queue : prevQueue;
        applyServerQueue(reqRunId, restored);
        void resyncActiveRun(reqRunId);
        setBannerError(e instanceof Error ? e.message : String(e));
      }
    }
  }, [applyReconciledQueueResponse, applyServerQueue, resyncActiveRun]);

  const handleAbortRun = useCallback(async () => {
    const reqRunId = activeRunIdRef.current;
    if (!reqRunId) return;
    try {
      await api.abortRun(reqRunId);
    } catch (e) {
      if (activeRunIdRef.current === reqRunId) {
        setBannerError(e instanceof Error ? e.message : String(e));
      }
    }
  }, []);

  const handleUpdateRunVerdict = useCallback(
    async (runId: string, verdict: TestVerdict) => {
      try {
        const res = await api.updateRunVerdict(runId, verdict);
        const merged = syncRunSnapshotToLists(res.run);
        if (merged && activeRunIdRef.current === runId) {
          setActiveRun(merged);
        }
      } catch (e) {
        setBannerError(e instanceof Error ? e.message : String(e));
      }
    },
    [syncRunSnapshotToLists]
  );

  const handleRetestRun = useCallback(
    async (sourceRun: RunRecord) => {
      const targetWid = sourceRun.workitem_id;
      const sourceRunId = sourceRun.id;
      const retestSeq = ++retestReqSeqRef.current;
      const launchDetailSeq = detailReqSeqRef.current;
      const isStaleRetest = () =>
        retestSeq !== retestReqSeqRef.current ||
        selectedWorkitemIdRef.current !== targetWid ||
        detailReqSeqRef.current !== launchDetailSeq ||
        activeRunIdRef.current !== sourceRunId;

      setBannerError('');

      // Never silently elevate strict readonly runs to writable workspace mode without explicit confirmation
      let effectivePerm: PermissionMode = sourceRun.permission_mode || 'workspace';
      if (sourceRun.permission_mode === 'readonly') {
        const confirmed = await confirmDialog({
          title: '重新实测需要工作区可写权限',
          message:
            '原会话使用严格只读权限，无法正常调用浏览器及 MCP 工具。是否授权本次复测使用工作区可写权限？',
          confirmLabel: '授权并重新实测',
          cancelLabel: '取消',
        });
        if (!confirmed || isStaleRetest()) return;
        effectivePerm = 'workspace';
      }

      try {
        await flushActiveContext(targetWid, sourceRun.id);
        if (isStaleRetest()) return;

        const targetPrefs =
          workitemPrefsOwnerIdRef.current === targetWid ? workitemPrefsRef.current : null;
        const envChoice = resolveRetestTestEnvChoice({
          workitemPrefs: targetPrefs,
          sourceRun,
          testEnvProfiles: testEnvProfilesRef.current,
        });
        if (envChoice.missingHint) {
          setBannerError(envChoice.missingHint);
        }

        const isScratch = sourceRun.repo_id === SCRATCH_REPO_ID;
        const targetRepoObj = isScratch
          ? undefined
          : reposRef.current.find((r) => r.id === sourceRun.repo_id);
        const isNonGit = isScratch || targetRepoObj?.is_git === false;

        const allSourceLinked =
          !isScratch && (sourceRun.workspaces?.length || 0) > 1
            ? sourceRun.workspaces!.filter((w) => w.role === 'linked')
            : [];
        const missingLinked = allSourceLinked.filter(
          (w) => !reposRef.current.some((r) => r.id === w.repo_id)
        );
        if (missingLinked.length > 0) {
          const missingLabels = missingLinked
            .map((w) => `${w.repo_name || w.repo_id}（${w.access === 'readonly' ? '只读参考' : '可写联动'}）`)
            .join('、');
          const confirmed = await confirmDialog({
            title: '部分联动项目配置已删除',
            message: `原会话包含的以下联动项目已不在当前设置中：${missingLabels}。\n\n继续复测将移除这些缺失项目并缩小工作区范围；如需保持完整联动，请先取消并在设置中重新添加目录。`,
            confirmLabel: '移除缺失项目并继续复测',
            cancelLabel: '取消',
          });
          if (!confirmed || isStaleRetest()) return;
        }
        const sourceLinkedWorkspaces: LinkedWorkspaceDraft[] | undefined =
          allSourceLinked.length > 0
            ? allSourceLinked
                .filter((w) => reposRef.current.some((r) => r.id === w.repo_id))
                .map((w) => ({
                  repoId: w.repo_id,
                  access: w.access,
                  workspaceMode: w.workspace_mode,
                  ...(w.base_branch ? { baseBranch: w.base_branch } : {}),
                }))
            : undefined;
        // P0-01 E: Normalize 'full' -> 'workspace' when retest inherits readonly reference directories
        if (
          effectivePerm === 'full' &&
          sourceLinkedWorkspaces?.some((w) => w.access === 'readonly')
        ) {
          effectivePerm = 'workspace';
        }

        // Read the FRESH post-flush confirmed supplements of sourceRun (never stale pre-flush sourceRun or shared workitem prefs)
        const latestSourceRun =
          confirmedRunCacheRef.current.get(sourceRun.id) ||
          (activeRunRef.current?.id === sourceRun.id ? activeRunRef.current : null) ||
          taskRunsRef.current.find((r) => r.id === sourceRun.id) ||
          allRunsRef.current.find((r) => r.id === sourceRun.id) ||
          sourceRun;
        const effectiveSource = applyUnsavedRunContext(
          latestSourceRun,
          runContextWriter.unsaved(sourceRun.id)
        );
        const retestNotes = effectiveSource.user_notes || '';
        const retestImages = Array.isArray(effectiveSource.user_images)
          ? effectiveSource.user_images
          : [];
        const retestAttachments = Array.isArray(effectiveSource.user_attachments)
          ? effectiveSource.user_attachments
          : [];

        const { run: rawRun } = await api.startRun({
          workitemId: targetWid,
          repoId: sourceRun.repo_id || SCRATCH_REPO_ID,
          testEnvId: envChoice.envId || undefined,
          retestOfRunId: sourceRun.id,
          runner: sourceRun.runner,
          model: sourceRun.model || undefined,
          effort: sourceRun.effort || undefined,
          permissionMode: effectivePerm,
          workspaceMode: isNonGit ? 'direct' : sourceRun.workspace_mode || 'worktree',
          linkedWorkspaces:
            sourceLinkedWorkspaces && sourceLinkedWorkspaces.length > 0
              ? sourceLinkedWorkspaces
              : undefined,
          mode: 'execute',
          baseBranch: isNonGit ? '' : sourceRun.base_branch || undefined,
          userNotes: retestNotes,
          userImages: retestImages,
          userAttachments: retestAttachments,
          userImageFiles: retestImages.map((i) => i.filename),
          userAttachmentFiles: retestAttachments.map((a) => a.filename),
        });
        const run = syncRunSnapshotToLists(rawRun);
        if (!run) return;
        if (
          selectedWorkitemIdRef.current === targetWid &&
          detailReqSeqRef.current === launchDetailSeq &&
          activeRunIdRef.current === sourceRunId &&
          retestSeq === retestReqSeqRef.current
        ) {
          const alreadyActiveViaSse = activeRunIdRef.current === run.id;
          setTaskRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
          setActiveRunId(run.id);
          setActiveRun(run);
          if (!alreadyActiveViaSse) {
            setActiveRunBugs([]);
            setServerCrossCheckpoint(null);
            runEventsRef.current = [];
            setRunEvents([]);
            setRunQueue([]);
            setStreamingDelta(null);
          }
          setWorkspaceTab('stream');
        }
      } catch (e) {
        setBannerError(e instanceof Error ? e.message : String(e));
      }
    },
    [flushActiveContext, runContextWriter, syncRunSnapshotToLists]
  );

  const handleOpenCreateBug = useCallback((reportMarkdown?: string, reportEventSeq?: number) => {
    setBugModalState({ open: true, reportMarkdown, reportEventSeq });
  }, []);

  const handleCloseCreateBug = useCallback(() => {
    setBugModalState({ open: false });
  }, []);

  const handleCrossReviewStarted = useCallback(
    (startedRun: RunRecord) => {
      const merged = syncRunSnapshotToLists(startedRun);
      if (activeRunIdRef.current === startedRun.id) {
        if (merged) setActiveRun(merged);
        setServerCrossCheckpoint(null);
      }
    },
    [syncRunSnapshotToLists]
  );

  const handleResumeCrossReview = useCallback(async () => {
    const reqRunId = activeRunIdRef.current;
    const reqWid = selectedWorkitemIdRef.current;
    if (!reqRunId) return;
    await flushActiveContext(reqWid, reqRunId);
    try {
      const res = await api.resumeCrossReview(reqRunId);
      const merged = syncRunSnapshotToLists(res.run);
      if (activeRunIdRef.current === reqRunId) {
        if (merged) setActiveRun(merged);
        setServerCrossCheckpoint(null);
      }
    } catch (err) {
      if (
        activeRunIdRef.current === reqRunId &&
        (err as { status?: number })?.status === 409 &&
        (err as { code?: string })?.code !== 'CONTEXT_CONFLICT'
      ) {
        void resyncActiveRun(reqRunId);
      }
      throw err;
    }
  }, [flushActiveContext, resyncActiveRun, syncRunSnapshotToLists]);

  const handleAcknowledgeCrossIntegrity = useCallback(async () => {
    const reqRunId = activeRunIdRef.current;
    if (!reqRunId) return;
    const res = await api.acknowledgeCrossIntegrity(reqRunId);
    const merged = syncRunSnapshotToLists(res.run);
    if (activeRunIdRef.current === reqRunId) {
      if (merged) setActiveRun(merged);
      setServerCrossCheckpoint(null);
    }
  }, [syncRunSnapshotToLists]);

  const handleInterjectCrossReview = useCallback(
    async (payload: {
      message: string;
      userImageFiles?: string[];
      interruptCurrent?: boolean;
    }) => {
      const reqRunId = activeRunIdRef.current;
      const reqWid = selectedWorkitemIdRef.current;
      if (!reqRunId) throw new Error('当前没有选中的运行记录');
      await flushActiveContext(reqWid, reqRunId);
      const res = await api.interjectCrossReview(reqRunId, payload);
      const merged = syncRunSnapshotToLists(res.run);
      if (activeRunIdRef.current === reqRunId && merged) {
        setActiveRun(merged);
      }
      return { mode: res.mode };
    },
    [flushActiveContext, syncRunSnapshotToLists]
  );

  const handleGoToDiff = useCallback(() => {
    setWorkspaceTab('diff');
  }, []);

  const handleGoToStream = useCallback(() => {
    setWorkspaceTab('stream');
  }, []);

  const getBaseRunContext = useCallback(
    (runId: string) => {
      const confirmed =
        confirmedRunCacheRef.current.get(runId) ||
        (activeRunRef.current?.id === runId ? activeRunRef.current : null) ||
        taskRunsRef.current.find((r) => r.id === runId) ||
        allRunsRef.current.find((r) => r.id === runId);
      const unsaved = runContextWriter.unsaved(runId);
      if (confirmed) {
        const effective = applyUnsavedRunContext(confirmed, unsaved);
        return {
          user_notes: effective.user_notes || '',
          user_images: Array.isArray(effective.user_images) ? effective.user_images : [],
          user_attachments: Array.isArray(effective.user_attachments)
            ? effective.user_attachments
            : [],
        };
      }
      return {
        user_notes: unsaved.user_notes ?? '',
        user_images: unsaved.user_images ?? unsaved.add_images ?? [],
        user_attachments: unsaved.user_attachments ?? unsaved.add_attachments ?? [],
      };
    },
    [runContextWriter]
  );

  const applyOptimisticRunContextPatch = useCallback(
    (runId: string, patch: RunContextPatch) => {
      if (!runId || recentlyDeletedRunIdsRef.current.has(runId)) return;
      // Enqueue into writer FIRST so `runContextWriter.unsaved(runId)` includes `patch` synchronously,
      // while NEVER mutating `confirmedRunCacheRef` with unconfirmed optimistic fields!
      void runContextWriter
        .write(runId, patch)
        .catch((error) => {
          if (!recentlyDeletedRunIdsRef.current.has(runId)) {
            setBannerError(error.message);
          }
        });
      const nextCtx = getBaseRunContext(runId);
      const patchRun = (r: RunRecord): RunRecord =>
        r.id === runId
          ? {
              ...r,
              user_notes: nextCtx.user_notes,
              user_images: nextCtx.user_images,
              user_attachments: nextCtx.user_attachments,
            }
          : r;
      setActiveRun((prev) => (prev ? patchRun(prev) : prev));
      setTaskRuns((prev) => prev.map(patchRun));
      setAllRuns((prev) => prev.map(patchRun));
      const patchedForSidebar = (item: {
        latestRun?: RunRecord | null;
        latestTestRun?: RunRecord | null;
        hasCachedContext?: boolean;
      }) => {
        if (item.latestRun?.id !== runId && item.latestTestRun?.id !== runId) return item;
        const nextLatest = item.latestRun ? patchRun(item.latestRun) : item.latestRun;
        const nextLatestTest = item.latestTestRun ? patchRun(item.latestTestRun) : item.latestTestRun;
        return {
          ...item,
          latestRun: nextLatest,
          latestTestRun: nextLatestTest,
          ...(item.hasCachedContext !== undefined && nextLatest
            ? { hasCachedContext: hasRunSupplementsClient(nextLatest) }
            : {}),
        };
      };
      setWorkitems((prev) => prev.map((item) => patchedForSidebar(item) as WorkitemSummary));
      setTestcases((prev) => prev.map((item) => patchedForSidebar(item) as YunxiaoTestcaseSummary));
    },
    [getBaseRunContext, runContextWriter]
  );

  const handleUserNotesChange = useCallback(
    (scopeKey: string, val: string, baseUserNotes?: string) => {
      if (scopeKey.startsWith('run:')) {
        const runId = scopeKey.slice(4);
        if (runNotesConflictsRef.current[runId]) {
          // While a text conflict is active, NEVER auto-save; wait for explicit user resolution
          const nextConflict = {
            ...runNotesConflictsRef.current[runId],
            localNotes: val,
          };
          runNotesConflictsRef.current = {
            ...runNotesConflictsRef.current,
            [runId]: nextConflict,
          };
          setRunNotesConflicts((prev) => ({ ...prev, [runId]: nextConflict }));
          return;
        }
        const confirmedNotes =
          confirmedRunCacheRef.current.get(runId)?.user_notes ??
          (activeRunRef.current?.id === runId ? activeRunRef.current.user_notes : '') ??
          '';
        applyOptimisticRunContextPatch(runId, {
          user_notes: val,
          base_user_notes: baseUserNotes !== undefined ? baseUserNotes : confirmedNotes,
        });
        return;
      }
      if (!scopeKey.startsWith('wi:')) return;
      const wid = scopeKey.slice(3);
      if (deletedLocalTaskIdsRef.current.has(wid)) return;
      userNotesMapRef.current = { ...userNotesMapRef.current, [wid]: val };
      setUserNotesMap((prev) => ({ ...prev, [wid]: val }));
      persistPrefs(wid, { user_notes: val });
    },
    [applyOptimisticRunContextPatch, persistPrefs]
  );

  const handleUpdateConflictLocalNotes = useCallback((scopeKey: string, localNotes: string) => {
    if (!scopeKey.startsWith('run:')) return;
    const runId = scopeKey.slice(4);
    const cur = runNotesConflictsRef.current[runId];
    if (!cur) return;
    const next = { ...cur, localNotes };
    runNotesConflictsRef.current = { ...runNotesConflictsRef.current, [runId]: next };
    setRunNotesConflicts((prev) => (prev[runId] ? { ...prev, [runId]: next } : prev));
  }, []);

  const handleResolveNotesConflict = useCallback(
    (scopeKey: string, action: 'keep_local' | 'use_server') => {
      if (!scopeKey.startsWith('run:')) return;
      const runId = scopeKey.slice(4);
      const cur = runNotesConflictsRef.current[runId];
      if (!cur) return;
      const nextMap = { ...runNotesConflictsRef.current };
      delete nextMap[runId];
      runNotesConflictsRef.current = nextMap;
      setRunNotesConflicts(nextMap);
      setBannerError('');
      if (action === 'keep_local') {
        const latestServerNotes =
          confirmedRunCacheRef.current.get(runId)?.user_notes ?? cur.serverNotes;
        applyOptimisticRunContextPatch(runId, {
          user_notes: cur.localNotes,
          base_user_notes: latestServerNotes,
        });
      } else if (Object.keys(runContextWriter.unsaved(runId)).length > 0) {
        // Ensure any remaining non-text deltas (e.g. images/attachments that failed transiently) flush cleanly
        void runContextWriter.flush(runId).catch((error) => {
          if (!recentlyDeletedRunIdsRef.current.has(runId)) {
            setBannerError(error instanceof Error ? error.message : String(error));
          }
        });
      }
    },
    [applyOptimisticRunContextPatch, runContextWriter]
  );

  const handleAddUserImages = useCallback(
    (scopeKey: string, imgs: UploadedImage[]) => {
      if (scopeKey.startsWith('run:')) {
        const runId = scopeKey.slice(4);
        if (recentlyDeletedRunIdsRef.current.has(runId) || imgs.length === 0) return;
        // Atomic additive delta: concurrent tabs pasting different images merge losslessly on server
        applyOptimisticRunContextPatch(runId, { add_images: imgs });
        return;
      }
      if (!scopeKey.startsWith('wi:')) return;
      const wid = scopeKey.slice(3);
      if (deletedLocalTaskIdsRef.current.has(wid) || imgs.length === 0) return;
      const next = [...(userImagesMapRef.current[wid] || []), ...imgs];
      userImagesMapRef.current = { ...userImagesMapRef.current, [wid]: next };
      setUserImagesMap((prev) => ({ ...prev, [wid]: next }));
      persistPrefs(wid, { user_images: next });
    },
    [applyOptimisticRunContextPatch, persistPrefs]
  );

  const handleRemoveUserImage = useCallback(
    (scopeKey: string, filename: string) => {
      if (scopeKey.startsWith('run:')) {
        const runId = scopeKey.slice(4);
        if (recentlyDeletedRunIdsRef.current.has(runId) || !filename) return;
        // Atomic removal delta: unbind from this run only without overwriting concurrent uploads in other tabs
        applyOptimisticRunContextPatch(runId, { remove_image_filenames: [filename] });
        return;
      }
      if (!scopeKey.startsWith('wi:')) return;
      const wid = scopeKey.slice(3);
      const next = (userImagesMapRef.current[wid] || []).filter((x) => x.filename !== filename);
      userImagesMapRef.current = { ...userImagesMapRef.current, [wid]: next };
      setUserImagesMap((prev) => ({ ...prev, [wid]: next }));
      // Unbind from workitem_prefs only; physical cleanup is reference-checked via storage GC so historical timeline thumbnails stay intact
      persistPrefs(wid, { user_images: next });
    },
    [applyOptimisticRunContextPatch, persistPrefs]
  );

  const handleAddUserAttachments = useCallback(
    (scopeKey: string, files: UploadedAttachment[]) => {
      if (scopeKey.startsWith('run:')) {
        const runId = scopeKey.slice(4);
        if (recentlyDeletedRunIdsRef.current.has(runId) || files.length === 0) return;
        // Atomic additive delta: concurrent tabs uploading different docs merge losslessly on server
        applyOptimisticRunContextPatch(runId, { add_attachments: files });
        return;
      }
      if (!scopeKey.startsWith('wi:')) return;
      const wid = scopeKey.slice(3);
      if (deletedLocalTaskIdsRef.current.has(wid) || files.length === 0) return;
      const next = [...(userAttachmentsMapRef.current[wid] || []), ...files];
      userAttachmentsMapRef.current = { ...userAttachmentsMapRef.current, [wid]: next };
      setUserAttachmentsMap((prev) => ({ ...prev, [wid]: next }));
      persistPrefs(wid, { user_attachments: next });
    },
    [applyOptimisticRunContextPatch, persistPrefs]
  );

  const handleRemoveUserAttachment = useCallback(
    (scopeKey: string, filename: string) => {
      if (scopeKey.startsWith('run:')) {
        const runId = scopeKey.slice(4);
        if (recentlyDeletedRunIdsRef.current.has(runId) || !filename) return;
        // Atomic removal delta: unbind from this run only without overwriting concurrent uploads in other tabs
        applyOptimisticRunContextPatch(runId, { remove_attachment_filenames: [filename] });
        return;
      }
      if (!scopeKey.startsWith('wi:')) return;
      const wid = scopeKey.slice(3);
      const next = (userAttachmentsMapRef.current[wid] || []).filter((x) => x.filename !== filename);
      userAttachmentsMapRef.current = { ...userAttachmentsMapRef.current, [wid]: next };
      setUserAttachmentsMap((prev) => ({ ...prev, [wid]: next }));
      // Unbind from workitem_prefs only; physical file & extracted markdown are reclaimed safely via reference-checked storage GC
      persistPrefs(wid, { user_attachments: next });
    },
    [applyOptimisticRunContextPatch, persistPrefs]
  );

  const patchLocalTask = useCallback(async (id: string, patch: Parameters<typeof api.updateLocalTask>[1]) => {
    if (updatingStatusIdsRef.current.has(id) || deletingTaskIdsRef.current.has(id)) {
      throw new Error('任务正在更新，请稍后重试');
    }
    updatingStatusIdsRef.current.add(id);
    setUpdatingStatusIds(Array.from(updatingStatusIdsRef.current));
    try {
      const { task, workitem } = await api.updateLocalTask(id, patch);
      applyLocalTask(workitem, task.description);
    } finally {
      updatingStatusIdsRef.current.delete(id);
      setUpdatingStatusIds(Array.from(updatingStatusIdsRef.current));
    }
  }, [applyLocalTask]);

  const handleTogglePin = useCallback((item: WorkitemSummary) => {
    if (!item.isLocal) return;
    void patchLocalTask(item.id, { pinned: !item.isPinned }).catch((err) => {
      showNotifToast('warn', err instanceof Error ? err.message : String(err), 4000);
    });
  }, [patchLocalTask, showNotifToast]);

  const handleSaveLocalTask = async (input: LocalTaskInput) => {
    if (localTaskEditor !== 'create') return;
    const { task, workitem } = await api.createLocalTask(input);
    applyLocalTask(workitem, task.description);
    setSidebarMode('projex');
    setSidebarCollapsed(false);
    setLocalCollapsed(false);
    setSearch('');
    setOnlyActiveRuns(false);
    if (categoryFilter !== input.category) setCategoryFilter('ALL');
    if (statusFilters.length > 0 && !statusFilters.includes(workitem.statusName)) setStatusFilters([]);
    setSelectedWorkitemId(task.id);
    setMobilePane('workspace');
  };

  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRunId;
  const handleLoadOlderEvents = useCallback(async (all = false) => {
    const reqRunId = activeRunIdRef.current;
    const meta = runEventsMetaRef.current;
    if (!reqRunId || !meta || !meta.hasMore || meta.windowStartSeq <= 1) return;
    setLoadingOlderEvents(true);
    try {
      const res = await api.getRunEventsOlder(reqRunId, meta.windowStartSeq, {
        limit: 400,
        all,
      });
      if (activeRunIdRef.current !== reqRunId) return;
      const merged = mergeEventsBySeq(reqRunId, runEventsRef.current, res.events);
      runEventsRef.current = merged;
      setRunEvents(merged);
      setRunEventsMeta((prevMeta) => ({
        total: Math.max(prevMeta?.total || 0, res.eventsMeta.total, merged.length),
        loaded: merged.length,
        hasMore: res.eventsMeta.hasMore,
        omittedCount: res.eventsMeta.omittedCount,
        windowStartSeq: res.eventsMeta.windowStartSeq,
      }));
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    } finally {
      if (activeRunIdRef.current === reqRunId) {
        setLoadingOlderEvents(false);
      }
    }
  }, []);

  const handleDeleteLocalTask = async (task: WorkitemDetail) => {
    if (!task.isLocal) return;
    if (deletingTaskIdsRef.current.has(task.id)) {
      showNotifToast('info', '正在删除本地任务，请稍候...', 2500, true);
      return;
    }
    const ok = await confirmDialog({
      title: '删除本地任务',
      message: `确认删除本地任务「${task.subject}」吗？\n\n若该任务已有运行记录，请先在运行记录中按需清理；主代码仓库不受影响。`,
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok || deletingTaskIdsRef.current.has(task.id) || updatingStatusIdsRef.current.has(task.id)) {
      return;
    }
    deletingTaskIdsRef.current.add(task.id);
    setDeletingTaskIds(Array.from(deletingTaskIdsRef.current));
    showNotifToast('info', `正在删除本地任务「${task.subject}」...`, 0, true);
    try {
      await api.deleteLocalTask(task.id);
      deletedLocalTaskIdsRef.current.add(task.id);
      taskListSync.record(task.id, null);
      prefsWriter.discard(task.id);
      scopeUploadPromisesRef.current.delete(`wi:${task.id}`);
      if (userNotesMapRef.current[task.id] !== undefined) {
        const nextNotes = { ...userNotesMapRef.current };
        delete nextNotes[task.id];
        userNotesMapRef.current = nextNotes;
        setUserNotesMap(nextNotes);
      }
      if (userImagesMapRef.current[task.id] !== undefined) {
        const nextImgs = { ...userImagesMapRef.current };
        delete nextImgs[task.id];
        userImagesMapRef.current = nextImgs;
        setUserImagesMap(nextImgs);
      }
      if (userAttachmentsMapRef.current[task.id] !== undefined) {
        const nextAtts = { ...userAttachmentsMapRef.current };
        delete nextAtts[task.id];
        userAttachmentsMapRef.current = nextAtts;
        setUserAttachmentsMap(nextAtts);
      }
      setWorkitems((prev) => prev.filter((item) => item.id !== task.id));
      if (lastSelectedByModeRef.current.projex === task.id) {
        lastSelectedByModeRef.current.projex = null;
      }
      if (selectedWorkitemIdRef.current === task.id) {
        setSelectedWorkitemId(null);
      }
      showNotifToast('ok', `已删除本地任务「${task.subject}」`, 3000);
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      showNotifToast('warn', `删除本地任务失败：${errMsg}`, 6000);
      if (selectedWorkitemIdRef.current === task.id) setBannerError(errMsg);
    } finally {
      deletingTaskIdsRef.current.delete(task.id);
      setDeletingTaskIds(Array.from(deletingTaskIdsRef.current));
    }
  };

  const handleRecreateWorktree = useCallback(async () => {
    const reqRunId = activeRunIdRef.current;
    if (!reqRunId) return;
    try {
      const res = await api.recreateRunWorktree(reqRunId);
      const merged = syncRunSnapshotToLists(res.run);
      if (activeRunIdRef.current === reqRunId) {
        if (merged) setActiveRun(merged);
        setDiffRefreshSeq((n) => n + 1);
        void resyncActiveRun(reqRunId);
      }
      void refreshAllRuns();
    } catch (err) {
      if (
        activeRunIdRef.current === reqRunId &&
        (err as { status?: number })?.status === 409 &&
        (err as { code?: string })?.code !== 'CONTEXT_CONFLICT'
      ) {
        void resyncActiveRun(reqRunId);
      }
      throw err;
    }
  }, [refreshAllRuns, resyncActiveRun, syncRunSnapshotToLists]);

  const handleStorageCleaned = useCallback(async () => {
    await refreshAllRuns();
    const curRunId = activeRunIdRef.current;
    if (curRunId) {
      await resyncActiveRun(curRunId);
    }
  }, [refreshAllRuns, resyncActiveRun]);

  const handleDiffRunUpdated = useCallback(async () => {
    const curRunId = activeRunIdRef.current;
    if (curRunId) {
      await resyncActiveRun(curRunId);
    }
    setDiffRefreshSeq((n) => n + 1);
    await refreshAllRuns();
    await handleRefreshWorkitems(false);
  }, [resyncActiveRun, refreshAllRuns, handleRefreshWorkitems]);

  const handleDiffWorkitemUpdated = useCallback(async () => {
    const curWid = selectedWorkitemIdRef.current;
    if (curWid) {
      await loadWorkitemDetail(curWid);
    }
    await handleRefreshWorkitems(false);
  }, [loadWorkitemDetail, handleRefreshWorkitems]);

  const handleSendReviewToFix = useCallback(
    async (reviewMarkdown: string, customPrompt?: string) => {
      const curRunId = activeRunIdRef.current;
      const curWid = selectedWorkitemIdRef.current;
      if (!curRunId) return;
      await flushActiveContext(curWid, curRunId);
      const trimmedCustom = (customPrompt || '').trim();
      const prompt = trimmedCustom
        ? [
            '## 用户补充要求 / 意见（最高优先级）',
            trimmedCustom,
            '',
            '请务必优先遵守并落实上述用户意见，再结合以下交叉 Code Review 报告中的「阻塞问题」与「修复清单」，逐项核实并在当前工作分支直接完成代码修复与校验；若 Review 建议与用户意见冲突或不适用，以用户意见为准并在回复中简短说明原因：',
            '',
            '---',
            reviewMarkdown,
          ].join('\n')
        : [
            '请根据以下交叉 Code Review 报告中的「阻塞问题」与「修复清单」，逐项核实并在当前工作分支直接完成代码修复与校验；若某条建议不适用，请在回复中简短说明原因：',
            '',
            reviewMarkdown,
          ].join('\n');
      try {
        const { run: rawRun } = await api.continueRun(curRunId, {
          message: prompt,
          mode: 'execute',
        });
        const merged = syncRunSnapshotToLists(rawRun);
        if (activeRunIdRef.current === curRunId) {
          if (merged) setActiveRun(merged);
          setWorkspaceTab('stream');
        }
      } catch (err) {
        if (
          activeRunIdRef.current === curRunId &&
          (err as { status?: number })?.status === 409 &&
          (err as { code?: string })?.code !== 'CONTEXT_CONFLICT'
        ) {
          void resyncActiveRun(curRunId);
        }
        throw err;
      }
    },
    [flushActiveContext, resyncActiveRun, syncRunSnapshotToLists]
  );

  const handleDeleteRun = async (runId: string) => {
    if (deletingRunIdsRef.current.has(runId)) {
      showNotifToast('info', '正在删除运行记录并清理目录，请稍候...', 2500, true);
      return;
    }
    const targetRun = taskRuns.find((r) => r.id === runId) || allRuns.find((r) => r.id === runId);
    const isScratch = targetRun?.repo_id === SCRATCH_REPO_ID;
    const managedWorktreeWs = (targetRun?.workspaces || []).filter(
      (w) => w.access === 'write' && w.workspace_mode !== 'direct' && Boolean(w.worktree_path)
    );
    const hasManagedWorktrees =
      managedWorktreeWs.length > 0 ||
      ((targetRun?.workspaces || []).length === 0 &&
        targetRun?.workspace_mode !== 'direct' &&
        Boolean(targetRun?.worktree_path));
    const isDirectOnly = !isScratch && !hasManagedWorktrees;
    const confirmMsg = isScratch
      ? '确认删除该次测试用例运行记录并清理其独立临时测试目录吗？'
      : isDirectOnly
        ? '确认删除该次运行记录吗？\n\n直连/已清理目录模式：仅删除运行记录，绝不会删除你的本地代码目录与文件。'
        : managedWorktreeWs.length > 1
          ? `确认删除该次运行记录并清理全部 ${managedWorktreeWs.length} 个临时 Worktree 目录（${managedWorktreeWs.map((w) => w.repo_name).filter(Boolean).join('、')}）吗？\n\n若任一 Worktree 仍有未提交改动，系统会汇总提醒确认；绝不会影响你的主代码仓库。`
          : '确认删除该次运行记录并清理其临时 Worktree 目录吗？\n\n若该 Worktree 仍有未提交改动，系统会再次提醒确认；绝不会影响你的主代码仓库。';
    const ok = await confirmDialog({
      title: '删除运行记录',
      message: confirmMsg,
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok || deletingRunIdsRef.current.has(runId)) return;

    deletingRunIdsRef.current.add(runId);
    setDeletingRunIds(Array.from(deletingRunIdsRef.current));
    setBannerError('');
    const pendingMsg = isScratch
      ? '正在删除测试运行记录并清理独立目录...'
      : isDirectOnly
        ? '正在删除运行记录...'
        : '正在删除运行记录并清理临时 Worktree 目录，请稍候...';
    showNotifToast('info', pendingMsg, 0, true);

    const afterDeleted = async (worktreeWarning?: string) => {
      clearRunComposerDraft(runId);
      clearRunDeliveryDraft(runId);
      runContextWriter.discard(runId);
      if (runNotesConflictsRef.current[runId]) {
        const nextConflicts = { ...runNotesConflictsRef.current };
        delete nextConflicts[runId];
        runNotesConflictsRef.current = nextConflicts;
        setRunNotesConflicts(nextConflicts);
      }
      confirmedRunCacheRef.current.delete(runId);
      runtimeAnchorsRef.current.delete(runId);
      if (stalledByRunIdRef.current[runId]) {
        setStalledByRunId((prev) => {
          if (!prev[runId]) return prev;
          const next = { ...prev };
          delete next[runId];
          return next;
        });
      }
      runObservedSeqRef.current.delete(runId);
      scopeUploadPromisesRef.current.delete(`run:${runId}`);
      recentlyDeletedRunIdsRef.current.add(runId);
      if (recentlyDeletedRunIdsRef.current.size > 100) {
        const oldest = recentlyDeletedRunIdsRef.current.values().next().value;
        if (oldest) recentlyDeletedRunIdsRef.current.delete(oldest);
      }
      // Immediately evict deleted run from local React state so UI stays accurate even if remote Yunxiao refresh fails.
      // Combine full task history (`remainingTaskRuns`) with bounded global runs (`remainingAllRuns`) so older
      // runs outside the global top-100 window are never misclassified as zero-run tasks.
      const remainingTaskRuns = taskRunsRef.current.filter((r) => r.id !== runId);
      const remainingAllRuns = allRunsRef.current.filter((r) => r.id !== runId);
      const remainingById = new Map<string, RunRecord>();
      for (const r of remainingAllRuns) remainingById.set(r.id, r);
      for (const r of remainingTaskRuns) {
        const prev = remainingById.get(r.id);
        remainingById.set(r.id, prev ? mergeSameIdRunSnapshots(prev, r) : r);
      }
      const remainingKnownRuns = Array.from(remainingById.values());
      setAllRuns(remainingAllRuns);
      setTaskRuns(remainingTaskRuns);
      setWorkitems((prev) =>
        prev.map((item) =>
          evictDeletedRunFromListItem(
            item,
            item.id,
            runId,
            remainingKnownRuns,
            hasWorkitemPrefsSupplements(item.id)
          )
        )
      );
      setTestcases((prev) =>
        prev.map((item) =>
          evictDeletedRunFromListItem(
            item,
            item.workitemId,
            runId,
            remainingKnownRuns,
            hasWorkitemPrefsSupplements(item.workitemId)
          )
        )
      );
      if (activeRunIdRef.current === runId) {
        const fallbackRun = remainingTaskRuns[0] || null;
        setActiveRunId(fallbackRun ? fallbackRun.id : null);
        if (!fallbackRun) {
          setActiveRun(null);
          setServerCrossCheckpoint(null);
          runEventsRef.current = [];
          setRunEvents([]);
          setRunEventsMeta(null);
          setRunQueue([]);
          setStreamingDelta(null);
          setWorkspaceTab('context');
        }
      }
      await refreshAllRuns();
      const curWid = selectedWorkitemIdRef.current;
      if (curWid) {
        await loadWorkitemDetail(curWid);
      }
      if (curWid?.startsWith('tc:') || sidebarModeRef.current === 'testhub') {
        setTesthubReloadTick((n) => n + 1);
      }
      void handleRefreshWorkitems(false);
      if (worktreeWarning) {
        showNotifToast('warn', worktreeWarning, 7500);
      }
    };
    try {
      const res = await api.deleteRun(runId, false);
      await afterDeleted(res?.worktreeWarning);
      if (!res?.worktreeWarning) {
        showNotifToast('ok', '已删除运行记录', 3000);
      }
    } catch (e) {
      const apiErr = e as Error & { code?: string };
      if (apiErr?.code === 'WORKTREE_DIRTY') {
        clearNotifToast();
        const dirtyDetail = apiErr.message
          ? `${apiErr.message}\n\n确认放弃上述未提交改动并强制删除吗？（绝不会影响你的主代码仓库）`
          : '检测到该隔离 Worktree 内仍有尚未提交的代码改动！\n\n强制删除将永久丢弃这些未提交改动（不会影响主仓库）。确认放弃未提交改动并强制删除吗？';
        const forceOk = await confirmDialog({
          title: 'Worktree 存在未提交改动',
          message: dirtyDetail,
          confirmLabel: '放弃改动并强制删除',
          tone: 'danger',
        });
        if (!forceOk) return;
        showNotifToast('info', '正在强制清理 Worktree 并删除运行记录，请稍候...', 0, true);
        try {
          const forceRes = await api.deleteRun(runId, true);
          await afterDeleted(forceRes?.worktreeWarning);
          if (!forceRes?.worktreeWarning) {
            showNotifToast('ok', '已强制清理 Worktree 并删除运行记录', 3500);
          }
        } catch (forceErr) {
          const errMsg = forceErr instanceof Error ? forceErr.message : String(forceErr);
          showNotifToast('warn', `强制删除运行记录失败：${errMsg}`, 6000);
          setBannerError(errMsg);
        }
        return;
      }
      const errMsg = e instanceof Error ? e.message : String(e);
      showNotifToast('warn', `删除运行记录失败：${errMsg}`, 6000);
      setBannerError(errMsg);
    } finally {
      deletingRunIdsRef.current.delete(runId);
      setDeletingRunIds(Array.from(deletingRunIdsRef.current));
    }
  };

  const waitingReviewCount = useMemo(
    () => allRuns.filter((r) => r.status === 'waiting_review').length,
    [allRuns]
  );

  const activeRepo = useMemo(
    () => repos.find((r) => r.id === (activeRun?.repo_id || selectedRepoId)),
    [repos, activeRun?.repo_id, selectedRepoId]
  );

  const selectedRepoObj = useMemo(
    () => repos.find((r) => r.id === selectedRepoId),
    [repos, selectedRepoId]
  );

  const effectiveModelsCatalog = useMemo<RunnerModelsCatalog | null>(() => {
    if (!modelsCatalog) return null;
    const piOverride =
      settings?.pi_model && settings?.pi_provider && !settings.pi_model.includes('/')
        ? `${settings.pi_provider}/${settings.pi_model}`
        : settings?.pi_model || '';
    return {
      ...modelsCatalog,
      defaults: {
        agy: settings?.agy_model?.trim() || modelsCatalog.defaults.agy || '',
        codex: settings?.codex_model?.trim() || modelsCatalog.defaults.codex || '',
        claude: settings?.claude_model?.trim() || modelsCatalog.defaults.claude || '',
        pi: piOverride.trim() || modelsCatalog.defaults.pi || '',
      },
    };
  }, [modelsCatalog, settings]);

  const selectedRunnerModels = effectiveModelsCatalog?.models?.[selectedRunner] || [];
  const selectedModelOption = useMemo(() => {
    if (selectedModel) {
      return (
        selectedRunnerModels.find(
          (m) => m.id === selectedModel || Object.values(m.variantMap || {}).includes(selectedModel)
        ) || null
      );
    }
    const def = effectiveModelsCatalog?.defaults?.[selectedRunner] || '';
    if (!def) return selectedRunnerModels[0] || null;
    return (
      selectedRunnerModels.find(
        (m) => m.id === def || Object.values(m.variantMap || {}).includes(def)
      ) || null
    );
  }, [selectedModel, selectedRunnerModels, effectiveModelsCatalog, selectedRunner]);

  const selectedRunnerEfforts = useMemo(() => {
    if (selectedModelOption && Array.isArray(selectedModelOption.efforts)) {
      return selectedModelOption.efforts;
    }
    return effectiveModelsCatalog?.efforts?.[selectedRunner] || [];
  }, [selectedModelOption, effectiveModelsCatalog, selectedRunner]);

  useEffect(() => {
    if (selectedEffort && selectedRunnerEfforts.length > 0 && !selectedRunnerEfforts.includes(selectedEffort)) {
      setSelectedEffort('');
    }
  }, [selectedEffort, selectedRunnerEfforts]);

  const effectiveDefaultEffort =
    selectedModelOption?.defaultEffort ||
    (selectedRunnerEfforts.length > 0 ? selectedRunnerEfforts[selectedRunnerEfforts.length - 1] : '');

  const detailContextScope = useMemo(
    () => resolveDetailContextScope(detail, activeRunId, activeRun, taskRuns),
    [detail, activeRunId, activeRun, taskRuns]
  );

  const selectedRunForDetail =
    detailContextScope.kind === 'run' ? detailContextScope.run : null;

  const activeSupplementDraft = useMemo<RunSupplementsDraft>(() => {
    if (detailContextScope.kind === 'run') {
      return extractRunSupplementsDraft(detailContextScope.run);
    }
    if (detailContextScope.kind === 'workitem') {
      const wid = detailContextScope.workitemId;
      return {
        userNotes: userNotesMap[wid] || '',
        userImages: userImagesMap[wid] || [],
        userAttachments: userAttachmentsMap[wid] || [],
      };
    }
    return { userNotes: '', userImages: [], userAttachments: [] };
  }, [detailContextScope, userNotesMap, userImagesMap, userAttachmentsMap]);

  const currentSupplementsCount = countSupplementsDraft(activeSupplementDraft);

  // Detect whether THIS selected session's supplementary notes/images/attachments changed since last sync
  const hasPendingContextSync = useMemo(
    () => hasPendingRunContextSync(selectedRunForDetail),
    [selectedRunForDetail]
  );

  const yunxiaoSyncInfo = useMemo(
    () => inspectPendingYunxiaoSync(detail, selectedRunForDetail),
    [detail, selectedRunForDetail]
  );

  // If the backend live-fetched a newer Yunxiao workitem during a follow-up while Tab 01 still holds an older snapshot,
  // quietly refresh `detail` in the background without touching user's form inputs or unsaved notes.
  const staleYunxiaoRefreshKeyRef = useRef<string>('');
  useEffect(() => {
    if (!yunxiaoSyncInfo.detailIsStale || !detail || !activeRun?.synced_yunxiao_state) return;
    const key = `${detail.id}:${activeRun.synced_yunxiao_state}`;
    if (staleYunxiaoRefreshKeyRef.current === key) return;
    staleYunxiaoRefreshKeyRef.current = key;
    let cancelled = false;
    const targetId = detail.id;
    void api
      .getWorkitemDetail(targetId)
      .then((res) => {
        if (cancelled) return;
        setDetail((prev) => (prev && prev.id === targetId ? res.workitem : prev));
        setWorkitems((prev) =>
          prev.map((item) =>
            item.id === targetId
              ? {
                  ...item,
                  subject: res.workitem.subject,
                  statusId: res.workitem.statusId,
                  statusName: res.workitem.statusName,
                  updatedAt: res.workitem.updatedAt,
                }
              : item
          )
        );
      })
      .catch(() => {
        // non-fatal; user can still manually refresh
      });
    return () => {
      cancelled = true;
    };
  }, [yunxiaoSyncInfo.detailIsStale, detail, activeRun?.synced_yunxiao_state]);

  const activeCrossCheckpoint = useMemo<CrossReviewCheckpoint | null>(() => {
    if (!activeRun || activeRun.status === 'running') return null;
    const hasAnyResumableGitWorkspace =
      activeRun.workspaces && activeRun.workspaces.length > 0
        ? activeRun.workspaces.some(
            (w) =>
              w.access === 'write' &&
              w.is_git &&
              Boolean(w.workspace_mode === 'worktree' ? w.worktree_path : w.worktree_path || w.source_path) &&
              !activeRunMissingWorkspaceIds.includes(w.id)
          )
        : Boolean(activeRun.worktree_path) && activeRunWorktreeExists !== false;
    if (activeRun.cross_state && activeRun.cross_state.trim()) {
      try {
        const parsed = JSON.parse(activeRun.cross_state) as CrossReviewCheckpoint;
        if (parsed && parsed.crossSessionId) {
          const isPendingUnverified =
            parsed.reviewExecutionMode === 'verify' && parsed.integrityStatus === 'pending';
          const effectiveViolation =
            (parsed.integrityViolation || '').trim() ||
            (isPendingUnverified
              ? '上次 Reviewer 实测验证尚未完成工作区完整性核验（进程可能异常中断），禁止直接断点续跑，请人工核查工作区改动后再重新发起互审。'
              : '');
          if (effectiveViolation || hasAnyResumableGitWorkspace) {
            return {
              ...parsed,
              ...(effectiveViolation ? { integrityViolation: effectiveViolation } : {}),
              status: 'interrupted',
            };
          }
        }
      } catch {
        // ignore parse error
      }
    }
    if (serverCrossCheckpoint && serverCrossCheckpoint.runId === activeRun.id) {
      const cp = serverCrossCheckpoint.cp;
      if (
        cp?.integrityViolation ||
        (cp?.reviewExecutionMode === 'verify' && cp?.integrityStatus === 'pending') ||
        (Boolean(cp) && hasAnyResumableGitWorkspace)
      ) {
        return cp;
      }
    }
    return null;
  }, [activeRun, activeRunMissingWorkspaceIds, activeRunWorktreeExists, serverCrossCheckpoint]);

  const effectiveActiveRun =
    activeRun || (activeRunId ? taskRuns.find((r) => r.id === activeRunId) || null : null);
  const effectiveActiveRepo = effectiveActiveRun?.repo_id
    ? repos.find((r) => r.id === effectiveActiveRun.repo_id)
    : activeRepo;
  const effectiveRunHasWritableGit = Boolean(
    effectiveActiveRun &&
      (effectiveActiveRun.workspaces && effectiveActiveRun.workspaces.length > 0
        ? effectiveActiveRun.workspaces.some((w) => w.access === 'write' && w.is_git)
        : effectiveActiveRun.repo_id &&
          effectiveActiveRun.repo_id !== SCRATCH_REPO_ID &&
          effectiveActiveRepo?.is_git !== false)
  );
  const showStep3Tab = Boolean(
    (!detail?.isTestcase && (!effectiveActiveRun || effectiveRunHasWritableGit)) ||
      (detail?.isTestcase && effectiveRunHasWritableGit)
  );
  showStep3TabRef.current = showStep3Tab;

  useEffect(() => {
    const detailMatchesSelection = !selectedWorkitemId || detail?.id === selectedWorkitemId;
    const runResolved = !activeRunId || Boolean(effectiveActiveRun);
    if (!loadingDetail && detailMatchesSelection && runResolved && !showStep3Tab && workspaceTab === 'diff') {
      setWorkspaceTab(effectiveActiveRun ? 'stream' : 'context');
    }
  }, [loadingDetail, selectedWorkitemId, detail?.id, activeRunId, effectiveActiveRun, showStep3Tab, workspaceTab]);

  const handleGoToContext = useCallback(() => {
    setWorkspaceTab('context');
  }, []);

  const handleOpenNewRunModal = useCallback(() => {
    // Synchronously flush any debounced textarea edits so "带入当前会话补充" sees the latest draft
    detailNotesFlushRef.current?.();
    setNewRunModalError('');
    setNewRunModalOpen(true);
  }, []);

  const handleCloseNewRunModal = useCallback(() => {
    stashedNewRunDraftRef.current = null;
    setNewRunModalError('');
    setNewRunModalOpen(false);
  }, []);

  const handleStashNewRunDraft = useCallback((draft: RunSupplementsDraft) => {
    const wid = selectedWorkitemIdRef.current;
    if (wid) {
      stashedNewRunDraftRef.current = {
        workitemId: wid,
        draft,
        reopenOnSettingsClose: true,
      };
    }
    setNewRunModalError('');
    setNewRunModalOpen(false);
  }, []);

  // Stabilize WorkspaceHeader & RunStreamPane callbacks so 100ms streamingDelta ticks never defeat React.memo
  const headerActionsRef = useRef({
    changeStatus: handleStatusChange,
    deleteRun: handleDeleteRun,
    deleteLocalTask: handleDeleteLocalTask,
  });
  headerActionsRef.current = {
    changeStatus: handleStatusChange,
    deleteRun: handleDeleteRun,
    deleteLocalTask: handleDeleteLocalTask,
  };
  const handleMobileBack = useCallback(() => setMobilePane('list'), []);
  const handleHeaderChangeStatus = useCallback((stId: string) => {
    void headerActionsRef.current.changeStatus(stId);
  }, []);
  const handleHeaderDeleteRun = useCallback((rid: string) => {
    void headerActionsRef.current.deleteRun(rid);
  }, []);
  const handleHeaderDeleteLocalTask = useCallback((d: WorkitemDetail) => {
    void headerActionsRef.current.deleteLocalTask(d);
  }, []);
  const handleRetryLoadRun = useCallback(() => {
    const rid = activeRunIdRef.current;
    if (!rid) return;
    setRunLoadError('');
    setLoadingActiveRun(true);
    void resyncActiveRun(rid);
  }, [resyncActiveRun]);

  // Keep memo(TopBar) completely insulated from live SSE token streaming re-renders
  const topBarActionsRef = useRef({
    switchProfile: handleSwitchYunxiaoProfile,
    changeProject: handleChangeProject,
    changeSprint: handleChangeSprint,
    selectTestRepo: handleSelectTestRepo,
    parseUrl: handleParseUrl,
    refresh: () => {
      if (sidebarModeRef.current === 'testhub') {
        handleRefreshTesthub();
      } else {
        void handleRefreshWorkitems();
      }
    },
    toggleNotifications: handleToggleNotifications,
    refreshAllRuns,
  });
  topBarActionsRef.current = {
    switchProfile: handleSwitchYunxiaoProfile,
    changeProject: handleChangeProject,
    changeSprint: handleChangeSprint,
    selectTestRepo: handleSelectTestRepo,
    parseUrl: handleParseUrl,
    refresh: () => {
      if (sidebarModeRef.current === 'testhub') {
        handleRefreshTesthub();
      } else {
        void handleRefreshWorkitems();
      }
    },
    toggleNotifications: handleToggleNotifications,
    refreshAllRuns,
  };
  const onTopBarSwitchProfile = useCallback(
    (id: string) => topBarActionsRef.current.switchProfile(id),
    []
  );
  const onTopBarChangeProject = useCallback((p: string) => void topBarActionsRef.current.changeProject(p), []);
  const onTopBarChangeSprint = useCallback((s: string) => void topBarActionsRef.current.changeSprint(s), []);
  const onTopBarSelectTestRepo = useCallback((id: string) => topBarActionsRef.current.selectTestRepo(id), []);
  const onTopBarParseUrl = useCallback((url: string) => topBarActionsRef.current.parseUrl(url), []);
  const onTopBarRefresh = useCallback(() => topBarActionsRef.current.refresh(), []);
  const onTopBarToggleNotifications = useCallback(
    () => void topBarActionsRef.current.toggleNotifications(),
    []
  );
  const onTopBarOpenRunsDrawer = useCallback(() => {
    setRunsDrawerOpen(true);
    void topBarActionsRef.current.refreshAllRuns();
  }, []);
  const onTopBarOpenSettings = useCallback(
    (t: 'repos' | 'test-envs' | 'yunxiao' | 'ai' = 'repos') => {
      setSettingsTab(t);
      setSettingsOpen(true);
    },
    []
  );
  const handleOpenHelp = useCallback((section: HelpGuideSection = 'quickstart') => {
    setHelpSection(section);
    setHelpOpen(true);
  }, []);
  const onTopBarOpenHelp = useCallback(() => {
    handleOpenHelp('quickstart');
  }, [handleOpenHelp]);
  const onTopBarOpenUpdateModal = useCallback(() => setUpdateModalOpen(true), []);

  const isUpdateBusy = isUpdateJobBusy(updateJob);
  const isUpdateBusyRef = useRef(isUpdateBusy);
  isUpdateBusyRef.current = isUpdateBusy;

  const processUpdateNotificationEffects = useCallback(
    (
      info: UpdateCheckResult | null | undefined,
      job: UpdateJobState | null | undefined,
      allowDesktopNotify: boolean
    ) => {
      if (!info) return;

      // 1. One-time celebratory toast when the running app genuinely reloads onto a strictly newer version
      if (!upgradedVersionNotifiedRef.current) {
        try {
          const prevStored = localStorage.getItem(LAST_SEEN_VERSION_STORAGE) || '';
          const { upgraded, shouldPersist, completedCheck, nextStoredVersion } =
            detectUpgradedVersion(info, job, prevStored);
          if (shouldPersist && nextStoredVersion) {
            localStorage.setItem(LAST_SEEN_VERSION_STORAGE, nextStoredVersion);
          }
          if (completedCheck) {
            upgradedVersionNotifiedRef.current = true;
          }
          if (upgraded && nextStoredVersion) {
            showNotifToast('ok', `工作台已更新至 v${nextStoredVersion}`, 5500);
          }
        } catch {
          // Do not consume one-shot check flag on transient storage errors
        }
      }

      // 2. Cross-tab serialized, bounded-history OS desktop notification
      const permission: NotificationPermission | 'unsupported' =
        typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
      let storage: Storage | null = null;
      try {
        storage = window.localStorage;
      } catch {
        storage = null;
      }
      const locks =
        typeof navigator !== 'undefined' && 'locks' in navigator
          ? (navigator.locks as unknown as {
              request: <T>(
                name: string,
                options: { ifAvailable?: boolean },
                callback: (lock: unknown | null) => Promise<T> | T
              ) => Promise<T>;
            })
          : null;
      void tryDispatchUpdateDesktopNotification({
        info,
        job,
        allowDesktopNotify,
        isModalOpen: updateModalOpenRef.current,
        notificationsEnabled: notificationsEnabledRef.current,
        permission,
        storage,
        locks,
        createNotification: (payload) => {
          const notif = new Notification(payload.title, {
            body: payload.body,
            tag: payload.tag,
          });
          notif.onclick = () => {
            try {
              window.focus();
            } catch {
              // ignore
            }
            setUpdateModalOpen(true);
            notif.close();
          };
        },
      });
    },
    [showNotifToast]
  );

  const processUpdateNotificationEffectsRef = useRef(processUpdateNotificationEffects);
  processUpdateNotificationEffectsRef.current = processUpdateNotificationEffects;

  const handleUpdateJobState = useCallback((job: UpdateJobState) => {
    const coord = updateCoordinatorRef.current;
    if (coord) {
      coord.noteExternalJobState(job);
    } else {
      isUpdateBusyRef.current = isUpdateJobBusy(job);
      setUpdateJob(job);
    }
  }, []);

  const handleModalCheckUpdates = useCallback(async (force: boolean) => {
    const coord = updateCoordinatorRef.current;
    if (!coord) return null;
    return coord.runCheck({
      force,
      bypassCooldown: true,
      allowDesktopNotify: false,
      skipIfBusy: false,
      isBusy: isUpdateBusyRef.current,
    });
  }, []);

  const onTopBarOpenNewLocalTask = useCallback(() => setLocalTaskEditor('create'), []);

  // Unified update check coordinator created inside the mount effect (React 18 StrictMode-safe):
  // - 2.5s after mount, every 30m while visible, and on tab wake-up (15m success / 60s error cooldown)
  // - Sequences background checks, manual UpdateModal checks, and external `/apply` & `/status` job updates
  // - Decoupled from transient `isUpdateBusy` effect cleanups (P1-01)
  // - Synchronizes cross-tab storage (dismissed version, desktop notification toggle, localStorage.clear)
  useEffect(() => {
    const coord = createUpdateCheckCoordinator({
      fetchCheck: (force) => api.checkUpdates(force),
      onCommit: ({ update, job, allowDesktopNotify }) => {
        isUpdateBusyRef.current = isUpdateJobBusy(job);
        setUpdateInfo(update);
        setUpdateJob(job);
        processUpdateNotificationEffectsRef.current(update, job, allowDesktopNotify);
      },
      onJobState: (job) => {
        isUpdateBusyRef.current = isUpdateJobBusy(job);
        setUpdateJob(job);
      },
    });
    updateCoordinatorRef.current = coord;

    const runBgCheck = (bypassCooldown = false) => {
      void coord
        .runCheck({
          force: false,
          bypassCooldown,
          allowDesktopNotify: true,
          skipIfBusy: true,
          isBusy: isUpdateBusyRef.current,
        })
        .catch(() => {
          // ignore offline / unconfigured update check errors
        });
    };

    const initTimer = window.setTimeout(() => runBgCheck(true), 2500);
    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        runBgCheck(false);
      }
    }, UPDATE_POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        runBgCheck(false);
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (
        e.key !== null &&
        e.key !== DISMISSED_UPDATE_KEY_STORAGE &&
        e.key !== DESKTOP_NOTIFICATIONS_STORAGE
      ) {
        return;
      }
      const perm: NotificationPermission | 'unsupported' =
        typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
      const patch = resolveNotificationStorageSync(e.key, e.newValue, perm);
      if (patch.dismissedUpdateKey !== undefined) {
        setDismissedUpdateKey(patch.dismissedUpdateKey);
      }
      if (patch.notificationsEnabled !== undefined) {
        setNotificationsEnabled(patch.notificationsEnabled);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.clearTimeout(initTimer);
      window.clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('storage', onStorage);
      coord.dispose();
      if (updateCoordinatorRef.current === coord) {
        updateCoordinatorRef.current = null;
      }
    };
  }, []);

  // P1-01: When another tab starts an update and this tab observes a busy job without UpdateModal open,
  // poll lightweight `/api/updater/status` until the job settles; exiting busy mode hands off the fresh
  // `recovery: true` check to the mount-scoped `updateCoordinatorRef` so this effect's cleanup NEVER cancels it.
  useEffect(() => {
    if (!isUpdateBusy || updateModalOpen) return;
    const coord = updateCoordinatorRef.current;
    if (!coord) return;
    const poller = startBusyUpdateRecoveryPolling({
      coordinator: coord,
      fetchStatus: () => api.getUpdateStatus(),
      isVisible: () => document.visibilityState === 'visible',
    });
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void poller.pollOnce();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      poller.cleanup();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [isUpdateBusy, updateModalOpen]);

  const currentUpdateKey = useMemo(() => getUpdateNotificationKey(updateInfo), [updateInfo]);
  const hasActionableUpdate = Boolean(currentUpdateKey);
  const showUpdateNotice = useMemo(
    () =>
      shouldShowUpdateBanner({
        info: updateInfo,
        dismissedKey: dismissedUpdateKey,
        sessionDismissedKey: sessionDismissedUpdateKey,
        modalOpen: hasOpenOverlay || Boolean(notifToast),
        isUpdateBusy,
      }),
    [
      updateInfo,
      dismissedUpdateKey,
      sessionDismissedUpdateKey,
      hasOpenOverlay,
      notifToast,
      isUpdateBusy,
    ]
  );

  const handleOpenUpdateFromNotice = useCallback(() => {
    if (currentUpdateKey) {
      setSessionDismissedUpdateKey(currentUpdateKey);
    }
    setUpdateModalOpen(true);
  }, [currentUpdateKey]);

  const handleSnoozeUpdateNotice = useCallback(() => {
    if (currentUpdateKey) {
      setSessionDismissedUpdateKey(currentUpdateKey);
    }
  }, [currentUpdateKey]);

  const handleDismissUpdateVersion = useCallback(() => {
    if (!currentUpdateKey) return;
    setDismissedUpdateKey(currentUpdateKey);
    setSessionDismissedUpdateKey(currentUpdateKey);
    try {
      localStorage.setItem(DISMISSED_UPDATE_KEY_STORAGE, currentUpdateKey);
    } catch {
      // ignore storage quota errors
    }
  }, [currentUpdateKey]);

  const busyTaskIds = useMemo(() => [...updatingStatusIds, ...deletingTaskIds], [updatingStatusIds, deletingTaskIds]);
  const selectSidebarTask = useCallback((id: string) => {
    setSelectedWorkitemId(id);
    setMobilePane('workspace');
  }, []);
  const selectSidebarTestcase = useCallback((item: YunxiaoTestcaseSummary) => {
    selectSidebarTask(item.workitemId);
  }, [selectSidebarTask]);
  const selectMobileMode = useCallback((mode: SidebarMode) => {
    handleSwitchSidebarMode(mode);
    setMobilePane('list');
  }, [handleSwitchSidebarMode]);
  const openMobileSettings = useCallback(() => onTopBarOpenSettings('repos'), [onTopBarOpenSettings]);

  const needsSetupDot =
    Boolean(identity) &&
    (identity?.mode === 'mock' ||
      (sidebarMode === 'projex' && repos.length === 0) ||
      !clis.some((c) => c.available));

  return (
    <div
      className="h-dvh flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--canvas)', color: 'var(--ink-primary)' }}
    >
      <TopBar
        sidebarMode={sidebarMode}
        mobileHidden={mobilePane === 'workspace'}
        identity={identity}
        yunxiaoProfiles={yunxiaoProfiles}
        projects={projects}
        sprints={sprints}
        projectId={projectId}
        sprintId={sprintId}
        testRepos={testRepos}
        selectedTestRepoId={selectedTestRepoId}
        loadingTestRepos={loadingTestRepos}
        loading={sidebarMode === 'testhub' ? loadingTestcases : loadingList}
        activeRunCount={globalRunningIds.length}
        waitingReviewCount={waitingReviewCount}
        totalRunCount={allRuns.length}
        repoCount={repos.length}
        notificationsEnabled={notificationsEnabled}
        notificationSupported={notificationSupported}
        hasUpdate={hasActionableUpdate}
        updateBusy={isUpdateBusy}
        updateLatestVersion={updateInfo?.latestVersion}
        isDark={isDark}
        onToggleTheme={handleToggleTheme}
        onOpenHelp={onTopBarOpenHelp}
        onSwitchYunxiaoProfile={onTopBarSwitchProfile}
        onChangeProject={onTopBarChangeProject}
        onChangeSprint={onTopBarChangeSprint}
        onSelectTestRepo={onTopBarSelectTestRepo}
        onParseUrl={onTopBarParseUrl}
        onRefresh={onTopBarRefresh}
        onToggleNotifications={onTopBarToggleNotifications}
        onOpenUpdateModal={onTopBarOpenUpdateModal}
        onOpenRunsDrawer={onTopBarOpenRunsDrawer}
        onOpenSettings={onTopBarOpenSettings}
        onOpenNewLocalTask={onTopBarOpenNewLocalTask}
      />

      {!onboardingDismissed &&
        identity &&
        (identity.mode === 'mock' || repos.length === 0 || !clis.some((c) => c.available)) && (
          <div
            className={`px-3 py-1.5 md:px-4 md:py-2 bg-[#FAFAFA] border-b border-[#E4E4E7] ${
              mobilePane === 'workspace' ? 'hidden md:flex' : 'flex'
            } items-center justify-between gap-2 md:gap-3 flex-nowrap overflow-x-auto no-scrollbar md:flex-wrap md:overflow-visible text-xs shrink-0 whitespace-nowrap`}
          >
            <div className="flex items-center gap-2 flex-nowrap md:flex-wrap shrink-0">
              <span className="inline-flex items-center gap-1.5 font-medium text-[#111113]">
                <Sparkles className="w-3.5 h-3.5 text-[#2563EB]" />
                <span>首次使用 3 步就绪：</span>
              </span>

              <button
                type="button"
                onClick={() => {
                  setSettingsTab('yunxiao');
                  setSettingsOpen(true);
                }}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium transition cursor-pointer ${
                  identity.mode === 'live'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    : 'bg-white border-[#E4E4E7] text-[#111113] hover:bg-[#F4F4F5]'
                }`}
              >
                <span>{identity.mode === 'live' ? '✓ ① 云效已连接' : '① 配置云效 Token（当前演示模式）'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSettingsTab('repos');
                  setSettingsOpen(true);
                }}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium transition cursor-pointer ${
                  repos.length > 0
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    : 'bg-white border-[#E4E4E7] text-[#111113] hover:bg-[#F4F4F5]'
                }`}
              >
                <span>{repos.length > 0 ? `✓ ② 已绑定 ${repos.length} 个仓库` : '② 绑定本地代码仓库'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSettingsTab('ai');
                  setSettingsOpen(true);
                }}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium transition cursor-pointer ${
                  clis.some((c) => c.available)
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    : 'bg-white border-amber-300 text-amber-800 hover:bg-amber-50'
                }`}
              >
                <span>
                  {clis.some((c) => c.available)
                    ? `✓ ③ 已检测到 ${clis
                        .filter((c) => c.available)
                        .map((c) => c.id.toUpperCase())
                        .join(' / ')}`
                    : '③ 检测或安装本机 AI CLI (AGY / Codex / Claude Code / Pi)'}
                </span>
              </button>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => handleOpenHelp('yunxiao')}
                className="text-[11px] font-medium text-[#2563EB] hover:underline cursor-pointer transition"
              >
                使用说明 / Token 权限
              </button>
              <button
                type="button"
                onClick={() => {
                  setOnboardingDismissed(true);
                  try {
                    localStorage.setItem('codeup_onboardingDismissed', 'true');
                  } catch {
                    // ignore
                  }
                }}
                className="text-[11px] text-[#71717A] hover:text-[#111113] cursor-pointer transition"
              >
                暂不提示
              </button>
            </div>
          </div>
        )}

      {listError && (
        <div className="mx-3 md:mx-5 mt-2 px-3 md:px-3.5 py-2 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-center justify-between gap-2">
          <span className="break-words min-w-0">云效数据加载异常：{listError}</span>
          <button
            type="button"
            onClick={() => {
              setSettingsTab('yunxiao');
              setSettingsOpen(true);
            }}
            className="underline font-medium cursor-pointer shrink-0"
          >
            检查设置
          </button>
        </div>
      )}

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* 48px Titanium × Cobalt Functional Activity Rail (Desktop >= md) */}
        <ActivityRail
          sidebarMode={sidebarMode}
          sidebarCollapsed={sidebarCollapsed}
          activeRunCount={globalRunningIds.length}
          waitingReviewCount={waitingReviewCount}
          needsSetupDot={needsSetupDot}
          isDark={isDark}
          themeMode={themeMode}
          onSelectMode={handleSwitchSidebarMode}
          onToggleSidebar={handleToggleSidebar}
          onOpenRunsDrawer={onTopBarOpenRunsDrawer}
          onToggleTheme={handleToggleTheme}
          onOpenHelp={onTopBarOpenHelp}
          onOpenSettings={onTopBarOpenSettings}
        />

        {/* Unified Resizable Resource Sidebar + Collapsible Mini Parallel Runs */}
        <ResourceSidebar
          width={sidebarWidth}
          collapsed={sidebarCollapsed}
          mobileVisible={mobilePane === 'list'}
          isResizing={isResizingSidebar}
          allRuns={allRuns}
          activeRunId={activeRunId}
          stalledByRunId={stalledByRunId}
          onStartResize={handleStartSidebarResize}
          onResetWidth={handleResetSidebarWidth}
          onSelectRun={handleSelectRunFromDrawer}
          onOpenRunsDrawer={onTopBarOpenRunsDrawer}
        >
          <TaskSidebar
            active={sidebarMode === 'projex'}
            items={workitems}
            repos={repos}
            selectedId={selectedWorkitemId}
            loading={loadingList}
            search={search}
            onlyMine={onlyMine}
            hideClosed={hideClosed}
            categoryFilter={categoryFilter}
            statusFilters={statusFilters}
            onSearchChange={setSearch}
            onOnlyMineChange={setOnlyMine}
            onHideClosedChange={setHideClosed}
            onCategoryChange={setCategoryFilter}
            onStatusFiltersChange={setStatusFilters}
            localCollapsed={localCollapsed}
            onLocalCollapsedChange={setLocalCollapsed}
            onlyActiveRuns={onlyActiveRuns}
            onOnlyActiveRunsChange={setOnlyActiveRuns}
            onNewLocalTask={onTopBarOpenNewLocalTask}
            onTogglePin={handleTogglePin}
            busyTaskIds={busyTaskIds}
            onSelect={selectSidebarTask}
          />
          {mountTesthub && <Suspense fallback={sidebarMode === 'testhub' ? loadingPanel : null}>
          <TesthubSidebar
            active={sidebarMode === 'testhub'}
            selectedTestRepoId={selectedTestRepoId}
            directories={testDirectories}
            selectedDirectoryId={selectedTestDirId}
            onSelectDirectory={handleSelectTestDir}
            items={testcases}
            total={testcasesTotal}
            page={testcasesPage}
            perPage={TESTHUB_PER_PAGE}
            loading={loadingTestcases}
            error={testhubError}
            keyword={testcaseKeyword}
            onKeywordChange={handleTestcaseKeywordChange}
            onlyMine={testcaseOnlyMine}
            onOnlyMineChange={handleTestcaseOnlyMineChange}
            onPageChange={setTestcasesPage}
            selectedWorkitemId={selectedWorkitemId || ''}
            onSelectTestcase={selectSidebarTestcase}
            searchInputRef={testhubSearchInputRef}
          />
          </Suspense>}
        </ResourceSidebar>

        {/* Primary Object Workspace (Container Query Root) */}
        <main
          className={`@container relative flex-1 flex-col min-w-0 min-h-0 overflow-hidden ${
            mobilePane === 'workspace' ? 'flex' : 'hidden md:flex'
          }`}
          style={{ backgroundColor: 'var(--canvas)' }}
        >
          {selectedWorkitemId && detail?.id !== selectedWorkitemId ? (
            loadingDetail ? (
              <div className="flex-1 flex items-center justify-center gap-2 text-xs text-[#71717A] bg-[#FAFAFA]">
                <Loader2 className="w-4 h-4 animate-spin text-[#2563EB]" />
                <span>
                  {selectedWorkitemId.startsWith('tc:')
                    ? '正在加载测试用例详情与步骤...'
                    : '正在加载工作项详情、评论与缓存配置...'}
                </span>
              </div>
            ) : detailLoadError ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 p-10 text-center bg-[#FAFAFA]">
                <div className="text-sm font-semibold text-[#111113]">加载详情失败</div>
                <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3.5 py-2 max-w-md break-words">
                  {detailLoadError}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setMobilePane('list')}
                    className="md:hidden btn-secondary h-8 px-3.5 text-xs"
                  >
                    返回列表
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadWorkitemDetail(selectedWorkitemId)}
                    className="btn-secondary h-8 px-3.5 text-xs"
                  >
                    重试加载
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center gap-2 text-xs text-[#71717A] bg-[#FAFAFA]">
                <Loader2 className="w-4 h-4 animate-spin text-[#2563EB]" />
                <span>正在准备任务详情...</span>
              </div>
            )
          ) : !detail ? (
            <div className="relative flex-1 flex flex-col items-center justify-center text-[#71717A] gap-3 p-10 text-center bg-[#FAFAFA]">
              <div className="w-11 h-11 rounded-xl bg-white border border-[#E4E4E7] flex items-center justify-center shadow-xs">
                {sidebarMode === 'testhub' ? (
                  <FlaskConical className="w-5 h-5 text-[#52525B]" />
                ) : (
                  <Bot className="w-5 h-5 text-[#52525B]" />
                )}
              </div>
              <div className="text-[16px] font-semibold text-[#111113] tracking-[-0.02em]">
                {sidebarMode === 'testhub'
                  ? '从左侧选择一条测试用例开始 AI 实测'
                  : '从左侧选择一条研发任务开始'}
              </div>
              <div className="text-xs max-w-md text-[#71717A] leading-relaxed">
                {sidebarMode === 'testhub' ? (
                  <>
                    支持直接读取云效用例库的前置条件、测试步骤与预期结果；默认在免绑仓库的独立测试沙盒运行
                    AI（原测试用例保持只读，支持独立创建云效缺陷），也可按需绑定本地项目目录。
                  </>
                ) : (
                  <>
                    工作台会为你自动创建基于{' '}
                    <code className="px-1.5 py-0.5 rounded bg-white border border-[#E4E4E7] text-[#111113] font-mono text-[11px]">
                      develop
                    </code>{' '}
                    的隔离 Git Worktree，并自动记住每条任务选择的仓库、引擎、最高思考档位与互审配置。
                  </>
                )}
              </div>
            </div>
          ) : (
            <>
              <WorkspaceHeader
                detail={detail}
                workspaceTab={workspaceTab}
                showStep3Tab={showStep3Tab}
                currentSupplementsCount={currentSupplementsCount}
                activeRun={activeRun}
                activeRunId={activeRunId}
                taskRuns={taskRuns}
                repos={repos}
                runEventCount={runEventsMeta?.total || runEvents.length}
                bannerError={bannerError}
                onMobileBack={handleMobileBack}
                onChangeTab={setWorkspaceTab}
                onChangeStatus={handleHeaderChangeStatus}
                onSelectRunId={setActiveRunId}
                onOpenNewRunModal={handleOpenNewRunModal}
                updatingStatus={updatingStatusIds.includes(detail.id)}
                deletingRun={Boolean(activeRunId && deletingRunIds.includes(activeRunId))}
                deletingLocalTask={Boolean(detail.isLocal && deletingTaskIds.includes(detail.id))}
                onDeleteRun={handleHeaderDeleteRun}
                onEditLocalTask={handleEditLocalTask}
                onTogglePin={handleTogglePin}
                onDeleteLocalTask={handleHeaderDeleteLocalTask}
              />

              {/* Tab Content (keep mounted via CSS hidden so switching 01/02/03 preserves scroll, Diff selection, & check results) */}
              {(() => {
                const launchConfig: LaunchConfigProps = {
                  repos,
                  selectedRepoId,
                  selectedRepoObj,
                  isTestcase: Boolean(detail.isTestcase),
                  selectedWorkspaceMode,
                  baseBranchOverride,
                  linkedWorkspaces,
                  testEnvProfiles,
                  selectedTestEnvId,
                  clis,
                  selectedRunner,
                  selectedModel,
                  selectedEffort,
                  selectedPermission,
                  modelsCatalog: effectiveModelsCatalog,
                  selectedRunnerModels,
                  selectedRunnerEfforts,
                  effectiveDefaultEffort,
                  launching,
                  launchDisabled:
                    launching ||
                    loadingDetail ||
                    uploadingDetailFiles ||
                    Boolean(selectedWorkitemId && detail.id !== selectedWorkitemId),
                  onChangeRepo: (nextRepoId) => {
                    const prevWasNonGit =
                      !selectedRepoId ||
                      selectedRepoId === SCRATCH_REPO_ID ||
                      selectedRepoObj?.is_git === false;
                    setSelectedRepoId(nextRepoId);
                    const isScratchNext = nextRepoId === SCRATCH_REPO_ID;
                    const rObj = isScratchNext ? undefined : repos.find((r) => r.id === nextRepoId);
                    const nextIsNonGit = isScratchNext || rObj?.is_git === false;
                    const nextBase = nextIsNonGit ? '' : rObj?.base_branch || 'develop';
                    setBaseBranchOverride(nextBase);
                    const nextWsModePatch: { workspace_mode?: WorkspaceMode } = {};
                    if (nextIsNonGit) {
                      setSelectedWorkspaceMode('direct');
                      nextWsModePatch.workspace_mode = 'direct';
                    } else if (prevWasNonGit) {
                      // Switching from scratch / non-Git folder back to a Git repo restores safe worktree isolation
                      setSelectedWorkspaceMode('worktree');
                      nextWsModePatch.workspace_mode = 'worktree';
                    }
                    const nextLinked = isScratchNext
                      ? []
                      : linkedWorkspaces.filter((w) => w.repoId !== nextRepoId);
                    const linkedChanged = nextLinked.length !== linkedWorkspaces.length;
                    if (linkedChanged) {
                      setLinkedWorkspaces(nextLinked);
                    }
                    persistPrefs(detail.id, {
                      repo_id: nextRepoId,
                      base_branch: nextBase,
                      ...nextWsModePatch,
                      ...(linkedChanged ? { linked_workspaces: nextLinked } : {}),
                      updateLastUsed: !isScratchNext,
                    });
                  },
                  onChangeLinkedWorkspaces: (nextLinked) => {
                    setLinkedWorkspaces(nextLinked);
                    const hasReadonly = nextLinked.some((w) => w.access === 'readonly');
                    if (hasReadonly && selectedPermission === 'full') {
                      setSelectedPermission('workspace');
                      persistPrefs(detail.id, {
                        linked_workspaces: nextLinked,
                        permission_mode: 'workspace',
                      });
                    } else {
                      persistPrefs(detail.id, { linked_workspaces: nextLinked });
                    }
                  },
                  onChangeWorkspaceMode: (nextMode) => {
                    setSelectedWorkspaceMode(nextMode);
                    persistPrefs(detail.id, { workspace_mode: nextMode });
                  },
                  onChangeBaseBranch: (nextBranch) => setBaseBranchOverride(nextBranch),
                  onBlurBaseBranch: () =>
                    persistPrefs(detail.id, {
                      base_branch: baseBranchOverride.trim() || 'develop',
                    }),
                  onChangeTestEnv: (nextEnvId) => {
                    setSelectedTestEnvId(nextEnvId);
                    persistPrefs(detail.id, {
                      test_env_id: nextEnvId,
                      updateLastUsed: Boolean(nextEnvId),
                    });
                  },
                  onTestEnvProfilesUpdated: handleTestEnvProfilesChange,
                  onChangeRunner: (r) => {
                    setSelectedRunner(r);
                    setSelectedModel('');
                    setSelectedEffort('');
                    persistPrefs(detail.id, {
                      runner: r,
                      model: '',
                      effort: '',
                      updateLastUsed: true,
                    });
                  },
                  onChangeModel: (m) => {
                    setSelectedModel(m);
                    setSelectedEffort('');
                    persistPrefs(detail.id, {
                      runner: selectedRunner,
                      model: m,
                      effort: '',
                      updateLastUsed: true,
                    });
                  },
                  onChangeEffort: (ef) => {
                    setSelectedEffort(ef);
                    persistPrefs(detail.id, {
                      runner: selectedRunner,
                      model: selectedModel,
                      effort: ef,
                      updateLastUsed: true,
                    });
                  },
                  onChangePermission: (p) => {
                    setSelectedPermission(p);
                    persistPrefs(detail.id, {
                      permission_mode: p,
                      updateLastUsed: true,
                    });
                  },
                  onOpenRepoSettings: () => {
                    setSettingsTab('repos');
                    setSettingsOpen(true);
                  },
                  onOpenTestEnvSettings: () => {
                    setSettingsTab('test-envs');
                    setSettingsOpen(true);
                  },
                  onLaunch: (mode, supplementsOverride) =>
                    handleLaunchRun(mode, supplementsOverride),
                };

                const workitemDraftSupplements: RunSupplementsDraft = {
                  userNotes: userNotesMap[detail.id] || '',
                  userImages: userImagesMap[detail.id] || [],
                  userAttachments: userAttachmentsMap[detail.id] || [],
                };
                const hasExistingRunsForTask = taskRuns.some((r) => r.workitem_id === detail.id);
                const importableSessionSupplements =
                  hasExistingRunsForTask && selectedRunForDetail
                    ? extractRunSupplementsDraft(selectedRunForDetail)
                    : null;
                const importableLegacyPrefsSupplements = (() => {
                  if (!hasExistingRunsForTask) return null;
                  if (countSupplementsDraft(workitemDraftSupplements) === 0) return null;
                  if (importableSessionSupplements) {
                    const sameNotes =
                      workitemDraftSupplements.userNotes.trim() ===
                      importableSessionSupplements.userNotes.trim();
                    const sameImgs =
                      workitemDraftSupplements.userImages.map((i) => i.filename).join(',') ===
                      importableSessionSupplements.userImages.map((i) => i.filename).join(',');
                    const sameAtts =
                      workitemDraftSupplements.userAttachments.map((a) => a.filename).join(',') ===
                      importableSessionSupplements.userAttachments.map((a) => a.filename).join(',');
                    if (sameNotes && sameImgs && sameAtts) return null;
                  }
                  return workitemDraftSupplements;
                })();
                const modalLaunchDisabled =
                  launching ||
                  loadingDetail ||
                  Boolean(selectedWorkitemId && detail.id !== selectedWorkitemId);

                return (
                  <>
                    <div
                      className={
                        workspaceTab === 'context'
                          ? 'flex-1 flex flex-col min-h-0 overflow-hidden'
                          : 'hidden'
                      }
                    >
                      <TaskDetailPane
                        detail={detail}
                        visible={workspaceTab === 'context'}
                        contextScopeKey={detailContextScope.key}
                        contextScopeKind={detailContextScope.kind}
                        contextScopeHint={
                          selectedRunForDetail
                            ? `${selectedRunForDetail.runner.toUpperCase()}${
                                selectedRunForDetail.branch_name
                                  ? ` · ${selectedRunForDetail.branch_name}`
                                  : ''
                              }`
                            : undefined
                        }
                        userNotes={activeSupplementDraft.userNotes}
                        userImages={activeSupplementDraft.userImages}
                        userAttachments={activeSupplementDraft.userAttachments}
                        hasPendingContextSync={hasPendingContextSync}
                        notesConflict={
                          detailContextScope.kind === 'run'
                            ? runNotesConflicts[detailContextScope.runId] ?? null
                            : null
                        }
                        quickPromptPresets={
                          detail.isTestcase || selectedRepoId === SCRATCH_REPO_ID
                            ? settings?.testcase_quick_prompt_presets
                            : settings?.quick_prompt_presets
                        }
                        flushPendingNotesRef={detailNotesFlushRef}
                        onTrackScopeUpload={handleTrackScopeUpload}
                        onManageQuickPrompts={handleManageQuickPrompts}
                        onUserNotesChange={handleUserNotesChange}
                        onUpdateConflictLocalNotes={handleUpdateConflictLocalNotes}
                        onResolveNotesConflict={handleResolveNotesConflict}
                        onAddUserImages={handleAddUserImages}
                        onRemoveUserImage={handleRemoveUserImage}
                        onAddUserAttachments={handleAddUserAttachments}
                        onRemoveUserAttachment={handleRemoveUserAttachment}
                        onEditLocalTask={handleEditLocalTask}
                        localBusy={busyTaskIds.includes(detail.id)}
                        onPostComment={handlePostComment}
                        onUploadingChange={setUploadingDetailFiles}
                        narrowSummaryLabel={
                          selectedRunForDetail
                            ? `${selectedRunForDetail.runner.toUpperCase()} · ${
                                selectedRunForDetail.branch_name ||
                                (selectedRunForDetail.repo_id === SCRATCH_REPO_ID
                                  ? '独立沙盒'
                                  : '普通目录')
                              }`
                            : `${selectedRunner.toUpperCase()} · ${
                                selectedRepoObj?.name ||
                                (selectedRepoId === SCRATCH_REPO_ID ||
                                detail.isTestcase ||
                                repos.length === 0
                                  ? '独立沙盒'
                                  : '未选目录')
                              }`
                        }
                        commandDeckBody={
                          workspaceTab === 'context' ? (
                            <StepOneCommandBody
                              {...launchConfig}
                              activeRun={selectedRunForDetail}
                              hasPendingContextSync={hasPendingContextSync}
                              hasPendingYunxiaoSync={yunxiaoSyncInfo.hasPending}
                              pendingYunxiaoSyncSummary={yunxiaoSyncInfo.summary}
                              onReturnToActiveRun={handleGoToStream}
                              onOpenNewRunModal={handleOpenNewRunModal}
                            />
                          ) : undefined
                        }
                        commandDeckFooter={
                          workspaceTab === 'context' ? (
                            <StepOneCommandFooter
                              {...launchConfig}
                              activeRun={selectedRunForDetail}
                              hasPendingContextSync={hasPendingContextSync}
                              hasPendingYunxiaoSync={yunxiaoSyncInfo.hasPending}
                              pendingYunxiaoSyncSummary={yunxiaoSyncInfo.summary}
                              onReturnToActiveRun={handleGoToStream}
                              onOpenNewRunModal={handleOpenNewRunModal}
                            />
                          ) : undefined
                        }
                      />
                    </div>

                    <div
                      className={
                        workspaceTab === 'stream'
                          ? 'flex-1 flex flex-col min-h-0 overflow-hidden'
                          : 'hidden'
                      }
                    >
                      {mountStream && <Suspense fallback={loadingPanel}>
                      <RunStreamPane
                        run={activeRun}
                        worktreeExists={activeRunWorktreeExists}
                        missingWorkspaceIds={activeRunMissingWorkspaceIds}
                        loadingRun={loadingActiveRun}
                        runLoadError={runLoadError}
                        onRetryLoadRun={handleRetryLoadRun}
                        repo={activeRepo}
                        visible={workspaceTab === 'stream'}
                        events={runEvents}
                        eventsMeta={runEventsMeta}
                        loadingOlderEvents={loadingOlderEvents}
                        onLoadOlderEvents={handleLoadOlderEvents}
                        streamingDelta={streamingDelta}
                        clis={clis}
                        modelsCatalog={effectiveModelsCatalog}
                        workitem={detail}
                        hasPendingContextSync={hasPendingContextSync}
                        hasPendingYunxiaoSync={yunxiaoSyncInfo.hasPending}
                        pendingYunxiaoSyncSummary={yunxiaoSyncInfo.summary}
                        crossCheckpoint={activeCrossCheckpoint}
                        queuedFollowups={runQueue}
                        onContinue={handleContinueRun}
                        onEnqueue={handleEnqueueFollowup}
                        onSteer={handleSteerRun}
                        onRunQueuedNow={handleRunQueuedNow}
                        onRemoveQueued={handleRemoveQueuedItem}
                        onClearQueue={handleClearQueue}
                        onResumeCrossReview={handleResumeCrossReview}
                        onAcknowledgeIntegrity={handleAcknowledgeCrossIntegrity}
                        onInterjectCrossReview={handleInterjectCrossReview}
                        onAbort={handleAbortRun}
                        onGoToDiff={handleGoToDiff}
                        onGoToContext={handleGoToContext}
                        onOpenNewRunModal={handleOpenNewRunModal}
                        onRecreateWorktree={handleRecreateWorktree}
                        onUpdateVerdict={handleUpdateRunVerdict}
                        onRetest={handleRetestRun}
                        retestTargetEnvLabel={(() => {
                          if (!activeRun) return undefined;
                          const targetPrefs =
                            detail?.id === activeRun.workitem_id ? workitemPrefs : null;
                          const choice = resolveRetestTestEnvChoice({
                            workitemPrefs: targetPrefs,
                            sourceRun: activeRun,
                            testEnvProfiles,
                          });
                          return choice.envName
                            ? `测试环境「${choice.envName}」`
                            : '通用模式（不注入测试环境）';
                        })()}
                        onCreateBug={handleOpenCreateBug}
                        runBugs={activeRunBugs}
                        workitemBugs={workitemBugs}
                        stalledInfo={activeRun ? stalledByRunId[activeRun.id] : undefined}
                        serverSyncDegraded={serverSyncDegraded}
                      />
                      </Suspense>}
                    </div>

                    <div
                      className={
                        workspaceTab === 'diff'
                          ? 'flex-1 flex flex-col min-h-0 overflow-hidden'
                          : 'hidden'
                      }
                    >
                      {mountDiff && <Suspense fallback={loadingPanel}>
                      <DiffDeliveryPane
                        run={activeRun}
                        visible={workspaceTab === 'diff'}
                        repo={activeRepo}
                        repos={repos}
                        workitem={detail}
                        workitemPrefs={workitemPrefs}
                        yunxiaoProfileId={
                          identity?.mode === 'mock' ? 'mock' : identity?.profileId || undefined
                        }
                        yunxiaoOrgId={identity?.orgId || undefined}
                        yunxiaoUserId={identity?.user?.id || undefined}
                        missingWorkspaceIds={activeRunMissingWorkspaceIds}
                        events={runEvents}
                        crossStreamingLabel={
                          streamingDelta?.crossSessionId
                            ? streamingDelta.label || '双 AI 实时对话进行中...'
                            : null
                        }
                        crossCheckpoint={activeCrossCheckpoint}
                        diffRefreshSeq={diffRefreshSeq}
                        clis={clis}
                        modelsCatalog={effectiveModelsCatalog}
                        reviewPromptPresets={settings?.review_prompt_presets}
                        onManageReviewPrompts={handleManageReviewPrompts}
                        onSaveReviewPrefs={persistPrefs}
                        onBeforeCrossReview={handleBeforeCrossReview}
                        onCrossReviewStarted={handleCrossReviewStarted}
                        onResumeCrossReview={handleResumeCrossReview}
                        onAcknowledgeIntegrity={handleAcknowledgeCrossIntegrity}
                        onRunUpdated={handleDiffRunUpdated}
                        onWorkitemUpdated={handleDiffWorkitemUpdated}
                        onAbort={handleAbortRun}
                        onGoToStream={handleGoToStream}
                        onSendReviewToFix={handleSendReviewToFix}
                      />
                      </Suspense>}
                    </div>

                    {newRunModalOpen && <Suspense fallback={loadingDialog}>
                      <NewRunModal
                        key={detail.id}
                        {...launchConfig}
                        launchDisabled={modalLaunchDisabled}
                        taskLabel={`${detail.serialNumber} · ${detail.subject}`}
                        hasExistingRuns={hasExistingRunsForTask}
                        initialSupplements={
                          stashedNewRunDraftRef.current?.workitemId === detail.id
                            ? stashedNewRunDraftRef.current.draft
                            : hasExistingRunsForTask
                              ? { userNotes: '', userImages: [], userAttachments: [] }
                              : workitemDraftSupplements
                        }
                        restoredFromStash={stashedNewRunDraftRef.current?.workitemId === detail.id}
                        importableSessionSupplements={importableSessionSupplements}
                        importableLegacyPrefsSupplements={importableLegacyPrefsSupplements}
                        launchError={newRunModalError}
                        quickPromptPresets={
                          detail.isTestcase || selectedRepoId === SCRATCH_REPO_ID
                            ? settings?.testcase_quick_prompt_presets
                            : settings?.quick_prompt_presets
                        }
                        onManageQuickPrompts={handleManageQuickPrompts}
                        onStashDraft={handleStashNewRunDraft}
                        onClose={handleCloseNewRunModal}
                      />
                    </Suspense>}
                  </>
                );
              })()}
            </>
          )}
        </main>
      </div>

      {/* Mobile Bottom Tab Navigation (< md, shown on task/testcase list view) */}
      {mobilePane === 'list' && (
        <MobileBottomNav
          sidebarMode={sidebarMode}
          activeRunCount={globalRunningIds.length}
          waitingReviewCount={waitingReviewCount}
          needsSetupDot={needsSetupDot}
          hasUpdate={hasActionableUpdate}
          onSelectMode={selectMobileMode}
          onOpenRunsDrawer={onTopBarOpenRunsDrawer}
          onOpenSettings={openMobileSettings}
        />
      )}

      {runsDrawerOpen && <Suspense fallback={loadingDialog}>
      <RunsDrawer
        open
        runs={allRuns}
        repos={repos}
        activeRunId={activeRunId}
        stalledByRunId={stalledByRunId}
        onClose={handleCloseRunsDrawer}
        onRefresh={handleRefreshRunsDrawer}
        onSelectRun={handleSelectRunFromDrawer}
      />
      </Suspense>}

      {settingsOpen && <Suspense fallback={loadingDialog}>
        <SettingsModal
          open={settingsOpen}
          initialTab={settingsTab}
          initialPresetGroup={settingsPresetGroup}
          focusPresetsToken={focusPresetsToken}
          settings={settings}
          yunxiaoProfiles={yunxiaoProfiles}
          testEnvProfiles={testEnvProfiles}
          clis={clis}
          modelsCatalog={modelsCatalog}
          repos={repos}
          themeMode={themeMode}
          hasUpdate={hasActionableUpdate}
          onChangeThemeMode={setThemeMode}
          onOpenHelp={handleOpenHelpFromSettings}
          onOpenUpdateModal={handleOpenUpdateFromSettings}
          onClose={handleCloseSettings}
          onSaved={handleSettingsSaved}
          onTestEnvProfilesChange={handleTestEnvProfilesChange}
          onModelsCatalogUpdated={setModelsCatalog}
          onStorageCleaned={handleStorageCleaned}
        />
      </Suspense>}

      {updateModalOpen && <Suspense fallback={loadingDialog}>
      <UpdateModal
        open
        updateInfo={updateInfo}
        updateJob={updateJob}
        activeRunCount={globalRunningIds.length}
        onCheckUpdates={handleModalCheckUpdates}
        onUpdateJobState={handleUpdateJobState}
        onClose={handleCloseUpdateModal}
      />
      </Suspense>}

      {helpOpen && <Suspense fallback={loadingDialog}>
      <HelpGuideModal
        open
        initialSection={helpSection}
        onClose={handleCloseHelp}
        onOpenSettings={onTopBarOpenSettings}
      />
      </Suspense>}

      {localTaskEditor && <Suspense fallback={loadingDialog}>
        <LocalTaskModal
          key={localTaskEditor === 'create' ? 'create' : `${localTaskEditor.id}:${localTaskEditor.updatedAt}`}
          initialTask={localTaskEditor === 'create' ? undefined : localTaskEditor}
          onClose={handleCloseLocalTask}
          onSave={handleSaveLocalTask}
          onPatch={patchLocalTask}
          onReload={(task) => {
            setLocalTaskEditor(task);
            applyLocalTask(task, task.descriptionMarkdown);
          }}
        />
      </Suspense>}

      {bugModalState.open && <Suspense fallback={loadingDialog}>
      <CreateBugModal
        open
        run={activeRun}
        workitem={detail}
        testEnv={
          activeRun
            ? activeRun.test_env_id
              ? testEnvProfiles.find((env) => env.id === activeRun.test_env_id) || null
              : null
            : testEnvProfiles.find((env) => env.id === selectedTestEnvId) || null
        }
        initialReportMarkdown={bugModalState.reportMarkdown}
        reportEventSeq={bugModalState.reportEventSeq}
        projects={projects}
        defaultProjectId={projectId}
        defaultSprintId={sprintId}
        currentUserId={identity?.user?.id || ''}
        onClose={handleCloseCreateBug}
        onCreated={(_bug, runBug) => {
          if (runBug) {
            if (activeRun && runBug.run_id === activeRun.id) {
              setActiveRunBugs((prev) => [
                runBug,
                ...prev.filter((b) => b.bug_id !== runBug.bug_id),
              ]);
            }
            if (detail && runBug.workitem_id === detail.id) {
              setWorkitemBugs((prev) => [
                runBug,
                ...prev.filter((b) => b.bug_id !== runBug.bug_id),
              ]);
            }
          }
          void handleRefreshWorkitems(false);
        }}
      />
      </Suspense>}

      {notifToast && (
        <div className="fixed top-12 sm:top-14 left-3 right-3 sm:left-auto sm:right-4 z-[60] sm:w-[360px] max-h-[calc(100dvh-4rem)] overflow-y-auto pointer-events-none">
          <div
            className={`pointer-events-auto rounded-lg border px-3.5 py-2.5 text-xs shadow-lg flex items-start gap-2.5 animate-panel-enter ${
              notifToast.tone === 'warn'
                ? 'border-amber-300 bg-amber-50 text-amber-900'
                : notifToast.tone === 'info'
                  ? 'border-[var(--line)] bg-[var(--surface-raised)] text-[var(--ink-primary)]'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
            role="status"
          >
            {notifToast.loading && (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 mt-0.5 text-[var(--accent)]" />
            )}
            <span className="leading-relaxed flex-1">{notifToast.text}</span>
            <button
              type="button"
              onClick={clearNotifToast}
              className="p-0.5 rounded opacity-70 hover:opacity-100 cursor-pointer shrink-0"
              aria-label="关闭提示"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Update Notice sits at z-[25] (below TopBar z-30 popovers & z-50 modals) and yields to overlays/toasts */}
      {showUpdateNotice && updateInfo && (
        <div className="fixed top-12 sm:top-14 left-3 right-3 sm:left-auto sm:right-4 z-[25] sm:w-[360px] max-h-[calc(100dvh-4rem)] overflow-y-auto pointer-events-none">
          <UpdateNoticeToast
            updateInfo={updateInfo}
            onOpenUpdateModal={handleOpenUpdateFromNotice}
            onSnooze={handleSnoozeUpdateNotice}
            onDismissVersion={handleDismissUpdateVersion}
          />
        </div>
      )}
    </div>
  );
}
