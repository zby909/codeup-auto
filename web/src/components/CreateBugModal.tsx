import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  CheckCircle2,
  Columns2,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  Image as ImageIcon,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react';
import { api } from '../api';
import {
  SCRATCH_REPO_ID,
  type RunBugRecord,
  type RunRecord,
  type RunScreenshotItem,
  type SafeTestEnvProfile,
  type WorkitemDetail,
  type YunxiaoBugMetaResult,
  type YunxiaoCreatedBugResult,
  type YunxiaoProject,
  type YunxiaoWorkitemBrief,
  type YunxiaoWorkitemField,
  type YunxiaoWorkitemRelationType,
} from '../types';
import {
  buildBugDraft,
  buildCopyableBugMarkdown,
  extractParentDir,
  matchPriorityOptionRegex,
  normalizeDirGroupKey,
} from '../utils/bugDraft';
import { copyTextSafe } from '../utils/clipboard';
import {
  MAX_BUG_EMBED_IMAGES,
  MAX_BUG_TOTAL_EMBED_BYTES,
  pickInitialBugScreenshots,
  reconcileRescannedBugScreenshots,
} from '../utils/runListSync';
import { formatBytes } from '../utils/format';
import { ImageLightbox, type LightboxImageItem } from './LazyImageLightbox';
import { MarkdownView } from './MarkdownView';

interface CreateBugModalProps {
  open: boolean;
  run: RunRecord | null;
  workitem: WorkitemDetail | null;
  testEnv?: SafeTestEnvProfile | null;
  initialReportMarkdown?: string;
  reportEventSeq?: number;
  projects: YunxiaoProject[];
  defaultProjectId: string;
  defaultSprintId: string;
  currentUserId: string;
  onClose: () => void;
  onCreated?: (bug: YunxiaoCreatedBugResult, runBug?: RunBugRecord) => void;
}

interface SelectedRelationItem {
  workitemId: string;
  serialNumber: string;
  subject: string;
  category: string;
  relationType: YunxiaoWorkitemRelationType;
}

type DescriptionViewMode = 'edit' | 'split' | 'preview';

const INPUT_CLS =
  'w-full bg-white border border-[#E4E4E7] rounded-md px-2.5 py-1.5 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B] transition';

const MAX_EMBED_IMAGES = MAX_BUG_EMBED_IMAGES;
const MAX_TOTAL_EMBED_BYTES = MAX_BUG_TOTAL_EMBED_BYTES;

const RELATION_TYPE_OPTIONS: Array<{ value: YunxiaoWorkitemRelationType; label: string }> = [
  { value: 'ASSOCIATED', label: '关联项' },
  { value: 'PARENT', label: '父项' },
  { value: 'DEPEND_ON', label: '依赖项' },
];

const RELATION_TYPE_LABELS: Record<YunxiaoWorkitemRelationType, string> = {
  ASSOCIATED: '关联',
  PARENT: '父项',
  SUB: '子项',
  DEPEND_ON: '依赖',
  DEPENDED_BY: '被依赖',
};

const BUILTIN_HANDLED_FIELD_IDS = new Set([
  'subject',
  'description',
  'assignedTo',
  'verifier',
  'sprint',
  'participants',
]);

const SUPPORTED_CUSTOM_FORMATS = new Set(['string', 'int', 'float', 'date', 'list', 'input']);

function formatFileSize(bytes: number): string {
  return formatBytes(bytes, { kbDecimals: 0, mbDecimals: 2 });
}

function isSupportedCustomField(f: YunxiaoWorkitemField): boolean {
  if (BUILTIN_HANDLED_FIELD_IDS.has(f.id)) return false;
  if (f.format === 'auto') return false;
  if (f.options.length > 0) return true;
  return SUPPORTED_CUSTOM_FORMATS.has(f.format);
}

function resolveInitialCustomValues(
  fields: YunxiaoWorkitemField[],
  sourcePriority?: string,
  isTestcaseSource?: boolean
): Record<string, string> {
  const values: Record<string, string> = {};
  // Avoid blindly mapping testcase priority to bug priority unless clearly P0-P3/中文; still prefer exact match
  const priorityRegex = isTestcaseSource ? null : matchPriorityOptionRegex(sourcePriority);
  for (const f of fields) {
    if (!isSupportedCustomField(f)) continue;
    if (f.id === 'priority' && f.options.length > 0 && priorityRegex) {
      const matched = f.options.find(
        (o) => priorityRegex.test(o.displayValue) || priorityRegex.test(o.value)
      );
      if (matched) {
        values[f.id] = matched.id;
        continue;
      }
    }
    if (f.defaultValue) {
      values[f.id] = f.defaultValue;
    } else if (f.required && f.options.length > 0) {
      values[f.id] = f.options[0].id;
    }
  }
  return values;
}

export function CreateBugModal({
  open,
  run,
  workitem,
  testEnv,
  initialReportMarkdown,
  reportEventSeq,
  projects,
  defaultProjectId,
  defaultSprintId,
  currentUserId,
  onClose,
  onCreated,
}: CreateBugModalProps) {
  const [spaceId, setSpaceId] = useState('');
  const [workitemTypeId, setWorkitemTypeId] = useState('');
  const [sprintId, setSprintId] = useState('');
  const [assignedTo, setAssignedTo] = useState('');
  const [verifier, setVerifier] = useState('');
  const [participants, setParticipants] = useState<string[]>([]);
  const [participantQuery, setParticipantQuery] = useState('');
  const [participantDropdownOpen, setParticipantDropdownOpen] = useState(false);

  const [relatedWorkitems, setRelatedWorkitems] = useState<SelectedRelationItem[]>([]);
  const [relationCategory, setRelationCategory] = useState<'Bug' | 'Bug,Req,Task'>('Bug');
  const [relationType, setRelationType] = useState<YunxiaoWorkitemRelationType>('ASSOCIATED');
  const [relationQuery, setRelationQuery] = useState('');
  const [relationDropdownOpen, setRelationDropdownOpen] = useState(false);
  const [relationCandidates, setRelationCandidates] = useState<YunxiaoWorkitemBrief[]>([]);
  const [loadingRelations, setLoadingRelations] = useState(false);
  const [relationSearchErr, setRelationSearchErr] = useState('');
  const [relationSearchWarning, setRelationSearchWarning] = useState('');

  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [descViewMode, setDescViewMode] = useState<DescriptionViewMode>('split');

  const [meta, setMeta] = useState<YunxiaoBugMetaResult | null>(null);
  const [fields, setFields] = useState<YunxiaoWorkitemField[]>([]);
  const [loadingMeta, setLoadingMeta] = useState(false);
  const [metaReloadTick, setMetaReloadTick] = useState(0);
  const [loadingFields, setLoadingFields] = useState(false);
  const [metaErr, setMetaErr] = useState('');
  const [fieldsErr, setFieldsErr] = useState('');

  const [screenshots, setScreenshots] = useState<RunScreenshotItem[]>([]);
  const [worktreePath, setWorktreePath] = useState('');
  const [screenshotsDir, setScreenshotsDir] = useState('');
  const [openDir, setOpenDir] = useState('');
  const [loadingShots, setLoadingShots] = useState(false);
  const [shotsErr, setShotsErr] = useState('');
  const [shotsNotice, setShotsNotice] = useState('');
  const [selectedShotPaths, setSelectedShotPaths] = useState<string[]>([]);
  const screenshotsRef = useRef<RunScreenshotItem[]>([]);
  screenshotsRef.current = screenshots;
  const selectedShotPathsRef = useRef<string[]>([]);
  selectedShotPathsRef.current = selectedShotPaths;
  const [previewState, setPreviewState] = useState<{ src: string; index?: number } | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState('');
  const [folderErr, setFolderErr] = useState('');
  const [createdBug, setCreatedBug] = useState<YunxiaoCreatedBugResult | null>(null);
  const [copiedTpl, setCopiedTpl] = useState(false);
  const [openingFolder, setOpeningFolder] = useState(false);

  // Unified session & context sequence guards so stale async responses from previous projects/types/runs never overwrite state
  const modalSessionRef = useRef(0);
  const contextSeqRef = useRef(0);
  const shotsSeqRef = useRef(0);
  const relationSeqRef = useRef(0);
  const participantBoxRef = useRef<HTMLDivElement | null>(null);
  const relationBoxRef = useRef<HTMLDivElement | null>(null);
  const workitemDefaultsRef = useRef({
    isTestcase: Boolean(workitem?.isTestcase),
    assignedToId: workitem?.assignedToId || '',
    priority: workitem?.priority || '',
  });
  workitemDefaultsRef.current = {
    isTestcase: Boolean(workitem?.isTestcase),
    assignedToId: workitem?.assignedToId || '',
    priority: workitem?.priority || '',
  };

  const isScratchRun = run?.repo_id === SCRATCH_REPO_ID;

  const handleSafeClose = useCallback(() => {
    if (submitting) return;
    modalSessionRef.current += 1;
    contextSeqRef.current += 1;
    shotsSeqRef.current += 1;
    onClose();
  }, [submitting, onClose]);

  const loadScreenshots = useCallback(
    (targetRunId: string, seqOverride?: number, mode: 'initial' | 'rescan' = 'initial') => {
      const sSeq = ++shotsSeqRef.current;
      const openSession = modalSessionRef.current;
      setLoadingShots(true);
      setShotsErr('');
      if (mode === 'initial') {
        setShotsNotice('');
      }
      void api
        .listRunScreenshots(targetRunId, { reportEventSeq: seqOverride })
        .then((res) => {
          if (sSeq !== shotsSeqRef.current || openSession !== modalSessionRef.current) return;
          const list = res.screenshots || [];
          const prevList = screenshotsRef.current;
          const prevSelected = selectedShotPathsRef.current;
          setScreenshots(list);
          setWorktreePath(res.worktreePath || run?.worktree_path || '');
          setScreenshotsDir(res.screenshotsDir || '');
          setOpenDir(res.openDir || '');
          if (mode === 'rescan') {
            const reconciled = reconcileRescannedBugScreenshots({
              prevScreenshots: prevList,
              prevSelectedPaths: prevSelected,
              nextScreenshots: list,
            });
            setSelectedShotPaths(reconciled.nextSelectedPaths);
            const parts: string[] = [];
            if (reconciled.newShotsCount > 0) {
              parts.push(`新发现 ${reconciled.newShotsCount} 张截图（默认未勾选）`);
            }
            if (reconciled.removedSelectedCount > 0) {
              parts.push(`已移除 ${reconciled.removedSelectedCount} 张失效或超限已选截图`);
            }
            if (reconciled.changedSelectedNames.length > 0) {
              parts.push(
                `以下已选截图在磁盘上已更新，请重新确认预览：${reconciled.changedSelectedNames.join('、')}`
              );
            }
            setShotsNotice(parts.length > 0 ? parts.join('；') : '重新扫描完成，已保留你的勾选结果。');
          } else {
            setSelectedShotPaths(
              pickInitialBugScreenshots(list, {
                isScratchRun,
                hasReportEventSeq: typeof seqOverride === 'number',
              })
            );
          }
        })
        .catch((err) => {
          if (sSeq !== shotsSeqRef.current || openSession !== modalSessionRef.current) return;
          const msg = err instanceof Error ? err.message : String(err);
          setShotsErr(`扫描测试目录截图失败：${msg}`);
          if (mode === 'initial') {
            setScreenshots([]);
            setWorktreePath(run?.worktree_path || '');
            setScreenshotsDir('');
            setOpenDir('');
            setSelectedShotPaths([]);
          }
        })
        .finally(() => {
          if (sSeq === shotsSeqRef.current && openSession === modalSessionRef.current) {
            setLoadingShots(false);
          }
        });
    },
    [run?.worktree_path, isScratchRun]
  );

  // Close popovers when clicking outside
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (participantBoxRef.current && !participantBoxRef.current.contains(target)) {
        setParticipantDropdownOpen(false);
      }
      if (relationBoxRef.current && !relationBoxRef.current.contains(target)) {
        setRelationDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open]);

  // Escape to close (respect open dropdowns, image lightbox, and active submission)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (previewState || submitting) return;
      if (participantDropdownOpen) {
        setParticipantDropdownOpen(false);
        return;
      }
      if (relationDropdownOpen) {
        setRelationDropdownOpen(false);
        return;
      }
      handleSafeClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, previewState, submitting, participantDropdownOpen, relationDropdownOpen, handleSafeClose]);

  // Hydrate initial draft & screenshots when opened
  useEffect(() => {
    if (!open) {
      modalSessionRef.current += 1;
      contextSeqRef.current += 1;
      shotsSeqRef.current += 1;
      relationSeqRef.current += 1;
      setSubmitting(false);
      setLoadingMeta(false);
      setLoadingFields(false);
      setLoadingShots(false);
      setLoadingRelations(false);
      return;
    }
    modalSessionRef.current += 1;
    contextSeqRef.current += 1;

    const draft = buildBugDraft({
      workitem,
      run,
      testEnv,
      reportMarkdown: initialReportMarkdown,
    });
    setSubject(draft.subject);
    setDescription(draft.description);
    setDescViewMode(
      typeof window !== 'undefined' && window.innerWidth < 768 ? 'edit' : 'split'
    );
    setCreatedBug(null);
    setSubmitErr('');
    setFolderErr('');
    setMetaErr('');
    setFieldsErr('');
    setCopiedTpl(false);
    setPreviewState(null);
    setParticipants([]);
    setParticipantQuery('');
    setParticipantDropdownOpen(false);
    setRelationType('ASSOCIATED');
    setRelationQuery('');
    setRelationDropdownOpen(false);
    setRelationCandidates([]);
    setRelationSearchErr('');
    setRelationSearchWarning('');

    // Immediately clear stale screenshots from any previous modal session before async fetch resolves
    setScreenshots([]);
    setSelectedShotPaths([]);
    setWorktreePath('');
    setScreenshotsDir('');
    setOpenDir('');

    // Remember testRepo -> project mapping if opened from Testhub
    let savedTestRepoProj = '';
    if (workitem?.isTestcase && workitem.testRepoId) {
      try {
        savedTestRepoProj =
          localStorage.getItem(`codeup_lastBugProjectByTestRepo_${workitem.testRepoId}`) || '';
      } catch {
        // ignore
      }
    }
    const initProj =
      (workitem?.projectId && projects.some((p) => p.id === workitem.projectId)
        ? workitem.projectId
        : '') ||
      (savedTestRepoProj && projects.some((p) => p.id === savedTestRepoProj)
        ? savedTestRepoProj
        : '') ||
      (defaultProjectId && projects.some((p) => p.id === defaultProjectId)
        ? defaultProjectId
        : '') ||
      projects[0]?.id ||
      '';
    setSpaceId(initProj);

    // Entrypoint B: if opened from a real same-project Requirement (Req), pre-link it by default (removable via ×)
    if (
      workitem &&
      !workitem.isLocal &&
      !workitem.isTestcase &&
      workitem.category === 'Req' &&
      workitem.id &&
      (!workitem.projectId || workitem.projectId === initProj)
    ) {
      setRelatedWorkitems([
        {
          workitemId: workitem.id,
          serialNumber: workitem.serialNumber,
          subject: workitem.subject,
          category: workitem.category,
          relationType: 'ASSOCIATED',
        },
      ]);
    } else {
      setRelatedWorkitems([]);
    }

    if (run?.id) {
      loadScreenshots(run.id, reportEventSeq, 'initial');
    } else {
      setLoadingShots(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, run?.id, workitem?.id, initialReportMarkdown, reportEventSeq]);

  // Load bug types, fields, project members, sprints when spaceId changes
  useEffect(() => {
    if (!open || !spaceId) {
      setMeta(null);
      setWorkitemTypeId('');
      setAssignedTo('');
      setVerifier('');
      setSprintId('');
      setParticipants([]);
      setFields([]);
      setCustomValues({});
      setFieldsErr('');
      setLoadingMeta(false);
      setLoadingFields(false);
      return;
    }
    const ctxSeq = ++contextSeqRef.current;
    const openSession = modalSessionRef.current;
    setLoadingMeta(true);
    setLoadingFields(false);
    setMetaErr('');
    setFieldsErr('');
    setMeta(null);
    setWorkitemTypeId('');
    setAssignedTo('');
    setVerifier('');
    setSprintId('');
    setParticipants([]);
    setFields([]);
    setCustomValues({});
    setRelationCandidates([]);
    void api
      .getProjectBugMeta(spaceId)
      .then((res) => {
        if (ctxSeq !== contextSeqRef.current || openSession !== modalSessionRef.current) return;
        setMeta(res);
        setWorkitemTypeId(res.defaultBugTypeId || res.bugTypes[0]?.id || '');
        if (res.fieldsError) {
          setFields([]);
          setCustomValues({});
          setFieldsErr(res.fieldsError);
        } else {
          setFields(res.fields || []);
          setCustomValues(
            resolveInitialCustomValues(
              res.fields || [],
              workitemDefaultsRef.current.priority,
              workitemDefaultsRef.current.isTestcase
            )
          );
        }

        const memberIds = new Set(res.members.map((m) => m.userId));
        setParticipants((prev) => prev.filter((uid) => memberIds.has(uid)));

        // Sprint default
        const preferredSprint =
          (defaultSprintId && res.sprints.some((s) => s.id === defaultSprintId)
            ? defaultSprintId
            : '') ||
          res.sprints.find((s) => /doing|running|in_progress|进行/i.test(s.status || ''))?.id ||
          '';
        setSprintId(preferredSprint);

        // Verifier default: current user (typically QA)
        const verDefault =
          currentUserId && res.members.some((m) => m.userId === currentUserId)
            ? currentUserId
            : '';
        setVerifier(verDefault);

        // Assignee default: last successfully used for this project -> non-testcase workitem assignee -> leave blank for explicit QA pick
        let savedAssignee = '';
        try {
          savedAssignee = localStorage.getItem(`codeup_lastBugAssignee_${spaceId}`) || '';
        } catch {
          // ignore
        }
        const resolvedAssignee =
          (savedAssignee && memberIds.has(savedAssignee) ? savedAssignee : '') ||
          (!workitemDefaultsRef.current.isTestcase &&
          workitemDefaultsRef.current.assignedToId &&
          memberIds.has(workitemDefaultsRef.current.assignedToId)
            ? workitemDefaultsRef.current.assignedToId
            : '');
        setAssignedTo(resolvedAssignee);
      })
      .catch((e) => {
        if (ctxSeq !== contextSeqRef.current || openSession !== modalSessionRef.current) return;
        setMeta(null);
        setWorkitemTypeId('');
        setAssignedTo('');
        setVerifier('');
        setSprintId('');
        setParticipants([]);
        setFields([]);
        setCustomValues({});
        setMetaErr(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (ctxSeq === contextSeqRef.current && openSession === modalSessionRef.current) {
          setLoadingMeta(false);
        }
      });
  }, [
    open,
    spaceId,
    metaReloadTick,
    defaultSprintId,
    currentUserId,
  ]);

  // Debounced search for related workitems/bugs when dropdown is open or query/category changes
  useEffect(() => {
    if (!open || !spaceId || !relationDropdownOpen) return;
    const seq = ++relationSeqRef.current;
    const openSession = modalSessionRef.current;
    const timer = window.setTimeout(() => {
      setLoadingRelations(true);
      setRelationSearchErr('');
      setRelationSearchWarning('');
      void api
        .searchProjectWorkitemsBrief(spaceId, {
          category: relationCategory,
          keyword: relationQuery.trim(),
          limit: 30,
        })
        .then((res) => {
          if (seq !== relationSeqRef.current || openSession !== modalSessionRef.current) return;
          setRelationCandidates(res.items || []);
          setRelationSearchWarning(res.warning || '');
        })
        .catch((e) => {
          if (seq !== relationSeqRef.current || openSession !== modalSessionRef.current) return;
          setRelationCandidates([]);
          setRelationSearchErr(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (seq === relationSeqRef.current && openSession === modalSessionRef.current) {
            setLoadingRelations(false);
          }
        });
    }, relationQuery.trim() ? 220 : 0);

    return () => window.clearTimeout(timer);
  }, [open, spaceId, relationDropdownOpen, relationCategory, relationQuery]);

  const handleChangeBugType = (nextTypeId: string) => {
    setWorkitemTypeId(nextTypeId);
    setFields([]);
    setCustomValues({});
    setFieldsErr('');
    if (!spaceId || !nextTypeId) return;
    const ctxSeq = ++contextSeqRef.current;
    const openSession = modalSessionRef.current;
    setLoadingFields(true);
    void api
      .listWorkitemTypeFields(spaceId, nextTypeId)
      .then((res) => {
        if (ctxSeq !== contextSeqRef.current || openSession !== modalSessionRef.current) return;
        setFields(res.fields || []);
        setCustomValues(
          resolveInitialCustomValues(
            res.fields || [],
            workitem?.priority,
            Boolean(workitem?.isTestcase)
          )
        );
      })
      .catch((e) => {
        if (ctxSeq !== contextSeqRef.current || openSession !== modalSessionRef.current) return;
        setFields([]);
        setCustomValues({});
        setFieldsErr(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (ctxSeq === contextSeqRef.current && openSession === modalSessionRef.current) {
          setLoadingFields(false);
        }
      });
  };

  // Visible dynamic fields: respect showWhenCreate, always show priority/seriousLevel & supported required fields
  const visibleCustomFields = useMemo(() => {
    return fields.filter((f) => {
      if (!isSupportedCustomField(f)) return false;
      if (f.id === 'priority' || f.id === 'seriousLevel') return true;
      return f.required || f.showWhenCreate;
    });
  }, [fields]);

  const unsupportedRequiredFields = useMemo(() => {
    return fields.filter((f) => {
      if (BUILTIN_HANDLED_FIELD_IDS.has(f.id)) return false;
      if (f.format === 'auto') return false;
      return f.required && !isSupportedCustomField(f);
    });
  }, [fields]);

  const hasVerifierField = useMemo(
    () => fields.length === 0 || fields.some((f) => f.id === 'verifier'),
    [fields]
  );

  const memberMap = useMemo(() => {
    const m = new Map<string, { userId: string; userName: string; roleName?: string }>();
    for (const item of meta?.members || []) {
      m.set(item.userId, item);
    }
    return m;
  }, [meta?.members]);

  const filteredParticipantOptions = useMemo(() => {
    const q = participantQuery.trim().toLowerCase();
    return (meta?.members || []).filter((m) => {
      if (!q) return true;
      return (
        m.userName.toLowerCase().includes(q) ||
        (m.roleName || '').toLowerCase().includes(q)
      );
    });
  }, [meta?.members, participantQuery]);

  const canQuickLinkCurrentWorkitem = useMemo(() => {
    if (!workitem || workitem.isLocal || workitem.isTestcase || !workitem.id) return false;
    if (workitem.id.startsWith('local-') || workitem.id.startsWith('tc:')) return false;
    return !relatedWorkitems.some((r) => r.workitemId === workitem.id);
  }, [workitem, relatedWorkitems]);

  const screenshotGallery = useMemo<LightboxImageItem[]>(
    () =>
      screenshots.map((s) => ({
        src: s.previewUrl,
        alt: s.name,
        caption: `${s.name} · ${formatFileSize(s.size)}`,
      })),
    [screenshots]
  );

  const selectedShotStats = useMemo(() => {
    const selectedSet = new Set(selectedShotPaths);
    let count = 0;
    let totalBytes = 0;
    for (const s of screenshots) {
      if (selectedSet.has(s.path) && s.canEmbedBase64) {
        count += 1;
        totalBytes += s.size;
      }
    }
    return { count, totalBytes };
  }, [screenshots, selectedShotPaths]);

  const referencedShotsCount = useMemo(
    () => screenshots.filter((s) => s.source === 'referenced').length,
    [screenshots]
  );

  const effectiveOpenTarget = useMemo(() => {
    const pickedShots = screenshots.filter((s) => selectedShotPaths.includes(s.path));
    if (pickedShots.length > 0) {
      const dirs = pickedShots.map((s) => extractParentDir(s.path)).filter(Boolean);
      const uniqueNorms = new Set(dirs.map((d) => normalizeDirGroupKey(d)));
      if (uniqueNorms.size === 1 && dirs[0]) {
        return {
          dirLabel: dirs[0],
          preferredScreenshotPath: pickedShots[0].path,
        };
      }
    }
    return {
      dirLabel: openDir || screenshotsDir || worktreePath,
      preferredScreenshotPath: undefined as string | undefined,
    };
  }, [screenshots, selectedShotPaths, openDir, screenshotsDir, worktreePath]);

  if (!open) return null;

  const toggleParticipant = (userId: string) => {
    setParticipants((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  const addRelatedWorkitem = (item: YunxiaoWorkitemBrief) => {
    setRelatedWorkitems((prev) => {
      if (prev.some((r) => r.workitemId === item.id)) return prev;
      return [
        ...prev,
        {
          workitemId: item.id,
          serialNumber: item.serialNumber,
          subject: item.subject,
          category: item.category,
          relationType,
        },
      ];
    });
  };

  const removeRelatedWorkitem = (workitemId: string) => {
    setRelatedWorkitems((prev) => prev.filter((r) => r.workitemId !== workitemId));
  };

  const handleQuickLinkCurrent = () => {
    if (!workitem || workitem.isLocal || workitem.isTestcase || !workitem.id) return;
    addRelatedWorkitem({
      id: workitem.id,
      serialNumber: workitem.serialNumber,
      subject: workitem.subject,
      category: workitem.category,
      workitemTypeName: workitem.workitemTypeName,
      statusName: workitem.statusName,
    });
  };

  const canSelectShot = (shot: RunScreenshotItem): { allowed: boolean; reason?: string } => {
    if (!shot.canEmbedBase64) {
      return { allowed: false, reason: '超过单图 900KB 上限，请打开目录手动拖入云效' };
    }
    if (selectedShotPaths.includes(shot.path)) return { allowed: true };
    if (selectedShotStats.count >= MAX_EMBED_IMAGES) {
      return { allowed: false, reason: `最多选择 ${MAX_EMBED_IMAGES} 张内嵌截图` };
    }
    if (selectedShotStats.totalBytes + shot.size > MAX_TOTAL_EMBED_BYTES) {
      return { allowed: false, reason: '勾选该图将超过 3MB 总大小上限' };
    }
    return { allowed: true };
  };

  const toggleShot = (shot: RunScreenshotItem) => {
    if (selectedShotPaths.includes(shot.path)) {
      setSelectedShotPaths((prev) => prev.filter((p) => p !== shot.path));
      return;
    }
    if (!canSelectShot(shot).allowed) return;
    setSelectedShotPaths((prev) => [...prev, shot.path]);
  };

  const handleCopyTemplate = async () => {
    const pickedShots = screenshots.filter((s) => selectedShotPaths.includes(s.path));
    const effectiveShots = pickedShots.length > 0 ? pickedShots : screenshots;
    const md = buildCopyableBugMarkdown({
      subject,
      description,
      screenshots: effectiveShots.map((s) => ({ name: s.name, path: s.path })),
      worktreePath: openDir || screenshotsDir || worktreePath,
    });
    const copied = await copyTextSafe(md);
    if (copied) {
      setCopiedTpl(true);
      setTimeout(() => setCopiedTpl(false), 2200);
    } else {
      setSubmitErr('剪贴板写入失败，请手动选中正文复制');
    }
  };

  const handleOpenFolder = async () => {
    if (!run?.id || openingFolder) return;
    setFolderErr('');
    setOpeningFolder(true);
    try {
      await api.openRunScreenshots(run.id, {
        screenshotPath: effectiveOpenTarget.preferredScreenshotPath,
        reportEventSeq,
      });
    } catch (e) {
      setFolderErr(e instanceof Error ? e.message : String(e));
    } finally {
      setOpeningFolder(false);
    }
  };

  const handleResetForNextBug = () => {
    // Keep project, bug type, sprint, assignee, verifier; reset bug-specific title, description, relations, and shots
    setCreatedBug(null);
    setSubmitErr('');
    setFolderErr('');
    setSubject(workitem?.serialNumber ? `【缺陷】（${workitem.serialNumber}）` : '【缺陷】');
    setDescription('### 复现步骤\n1. \n2. \n\n### 预期结果\n\n### 实际结果\n');
    setRelatedWorkitems([]);
    setSelectedShotPaths([]);
  };

  const handleSubmit = async () => {
    if (submitting || loadingMeta || loadingFields || loadingShots) return;
    setSubmitErr('');
    if (!spaceId) {
      setSubmitErr('请先选择目标云效项目（如未配置云效 Token，可先使用左下角「复制 Bug 模板」）');
      return;
    }
    if (metaErr || !meta) {
      setSubmitErr(
        `当前项目元数据未就绪${metaErr ? `（${metaErr}）` : ''}，请点击重试或切换项目后再提交（仍可使用左下角「复制 Bug 模板」）`
      );
      return;
    }
    if (!workitemTypeId) {
      setSubmitErr('未检测到当前项目的缺陷类型，请切换项目或点击刷新重试');
      return;
    }
    if (fieldsErr) {
      setSubmitErr(`缺陷字段加载失败（${fieldsErr}），请点击重试后再提交`);
      return;
    }
    if (unsupportedRequiredFields.length > 0) {
      setSubmitErr(
        `该项目包含暂不支持直填的必填自定义字段（${unsupportedRequiredFields.map((f) => f.name).join('、')}），请使用左下角「复制 Bug 模板」前往云效建单`
      );
      return;
    }
    if (!subject.trim()) {
      setSubmitErr('请填写缺陷标题');
      return;
    }
    if (!assignedTo) {
      setSubmitErr('请选择缺陷负责人');
      return;
    }
    const visibleCustomPayload: Record<string, string> = {};
    for (const f of visibleCustomFields) {
      const val = (customValues[f.id] || '').trim();
      if (f.required && !val) {
        setSubmitErr(`请填写必填字段「${f.name}」`);
        return;
      }
      if (val) {
        visibleCustomPayload[f.id] = val;
      }
    }

    const submitSession = modalSessionRef.current;
    setSubmitting(true);
    try {
      const embedPaths = selectedShotPaths.filter((p) =>
        screenshots.some((s) => s.path === p && s.canEmbedBase64)
      );
      const res = await api.createYunxiaoBug({
        spaceId,
        workitemTypeId,
        subject: subject.trim(),
        description,
        assignedTo,
        verifier: hasVerifierField && verifier ? verifier : undefined,
        participants: participants.length > 0 ? participants : undefined,
        sprint: sprintId || undefined,
        customFieldValues: visibleCustomPayload,
        runId: run?.id,
        workitemId: workitem?.id,
        expectedProfileId: meta?.mode === 'mock' ? 'mock' : meta?.profileId,
        expectedOrgId: meta?.orgId,
        expectedUserId: currentUserId || undefined,
        embedImagePaths: embedPaths.length > 0 ? embedPaths : undefined,
        relatedWorkitems:
          relatedWorkitems.length > 0
            ? relatedWorkitems.map((r) => ({
                workitemId: r.workitemId,
                relationType: r.relationType,
                label: `${r.serialNumber} ${r.subject}`,
              }))
            : undefined,
      });

      // Persist preferences ONLY after creation succeeds
      try {
        localStorage.setItem(`codeup_lastBugAssignee_${spaceId}`, assignedTo);
        if (workitem?.isTestcase && workitem.testRepoId) {
          localStorage.setItem(`codeup_lastBugProjectByTestRepo_${workitem.testRepoId}`, spaceId);
        }
      } catch {
        // ignore
      }

      onCreated?.(res.bug, res.runBug);
      if (submitSession !== modalSessionRef.current) return;
      setCreatedBug(res.bug);
    } catch (e) {
      if (submitSession !== modalSessionRef.current) return;
      setSubmitErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (submitSession === modalSessionRef.current) {
        setSubmitting(false);
      }
    }
  };

  const submitDisabled =
    submitting ||
    loadingMeta ||
    loadingFields ||
    loadingShots ||
    !meta ||
    Boolean(metaErr) ||
    Boolean(fieldsErr) ||
    unsupportedRequiredFields.length > 0;

  const modalNode = (
    <div
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-0 sm:p-5"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          handleSafeClose();
        }
      }}
      data-codeup-overlay="true"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="提云效缺陷（Bug）"
        className="w-full h-dvh sm:h-auto sm:w-[min(96vw,1080px)] sm:max-w-5xl sm:max-h-[92dvh] rounded-none sm:rounded-xl border-0 sm:border border-[#E4E4E7] bg-white shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-[#E4E4E7] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-7 h-7 rounded-md bg-rose-50 border border-rose-200 text-rose-600 inline-flex items-center justify-center shrink-0">
              <Bug className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-[#111113] leading-snug">
                提云效缺陷（Bug）
              </h3>
              <p className="hidden sm:block text-[11px] text-[#71717A] truncate">
                自动带入实测报告与工作区截图；支持 Markdown 实时预览、多人参与者与关联已有 Bug / 需求
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={handleSafeClose}
            className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] disabled:opacity-40 cursor-pointer transition shrink-0"
            aria-label="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-3.5 sm:px-5 py-3.5 sm:py-4 space-y-4">
          {createdBug ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/75 p-4 space-y-3">
              <div className="flex items-start gap-2.5">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-emerald-900">
                      {createdBug.mock ? '演示缺陷已生成' : '云效缺陷创建成功'}
                    </span>
                    {typeof createdBug.linkedCount === 'number' && createdBug.linkedCount > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 border border-emerald-200 text-emerald-800 text-[11px] font-medium">
                        <Link2 className="w-3 h-3" />
                        已关联 {createdBug.linkedCount} 个工作项
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-emerald-800 break-words">
                    <span className="font-mono font-semibold mr-1.5">
                      [{createdBug.serialNumber}]
                    </span>
                    <span>{createdBug.subject}</span>
                  </div>
                </div>
              </div>

              {createdBug.storageWarning && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                  {createdBug.storageWarning}
                </div>
              )}

              {createdBug.relationWarnings && createdBug.relationWarnings.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 space-y-1">
                  <div className="font-medium">
                    缺陷已创建成功，但以下关联工作项绑定未成功（可在云效缺陷详情页手动关联）：
                  </div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {createdBug.relationWarnings.map((rw, i) => (
                      <li key={i}>
                        <span className="font-medium">{rw.label || rw.workitemId}</span>：{rw.error}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {createdBug.skippedImages && createdBug.skippedImages.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 space-y-1">
                  <div className="font-medium">
                    部分截图未内嵌到正文（可点击下方「打开截图目录」直接拖入云效缺陷页）：
                  </div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {createdBug.skippedImages.map((sk, i) => (
                      <li key={i}>
                        <span className="font-mono">{sk.name}</span>：{sk.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="flex items-center gap-2 flex-wrap pt-1">
                {createdBug.webUrl && (
                  <a
                    href={createdBug.webUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="btn-primary h-8 px-3.5 text-xs inline-flex items-center gap-1.5"
                  >
                    <span>在云效中打开缺陷</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
                {effectiveOpenTarget.dirLabel && run?.id && (
                  <button
                    type="button"
                    disabled={openingFolder}
                    onClick={() => void handleOpenFolder()}
                    className="btn-secondary h-8 px-3 text-xs disabled:opacity-50"
                    title={`在资源管理器打开截图目录：${effectiveOpenTarget.dirLabel}`}
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>打开截图目录</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleResetForNextBug}
                  className="btn-secondary h-8 px-3 text-xs"
                  title="保留项目、迭代与人员配置，清空标题、正文与选图以新建下一条缺陷"
                >
                  清空正文提下一条
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCreatedBug(null);
                    setFolderErr('');
                  }}
                  className="h-8 px-3 rounded-md text-xs text-[#52525B] hover:text-[#111113] hover:bg-black/5 cursor-pointer"
                  title="保留刚刚填写的内容继续微调后提交"
                >
                  保留内容微调
                </button>
              </div>
              {(folderErr || submitErr) && (
                <div
                  data-testid="bug-modal-folder-error"
                  className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="break-words">{folderErr || submitErr}</span>
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Row 1: Project / Bug Type / Sprint */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                    目标云效项目 <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={spaceId}
                    onChange={(e) => {
                      setSpaceId(e.target.value);
                      setRelatedWorkitems([]);
                      setParticipants([]);
                    }}
                    disabled={projects.length === 0 || submitting}
                    className={`${INPUT_CLS} cursor-pointer`}
                  >
                    {projects.length === 0 ? (
                      <option value="">暂无可用云效项目</option>
                    ) : (
                      projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                    缺陷类型 <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={workitemTypeId}
                    onChange={(e) => handleChangeBugType(e.target.value)}
                    disabled={loadingMeta || !meta || meta.bugTypes.length === 0 || submitting}
                    className={`${INPUT_CLS} cursor-pointer`}
                  >
                    {loadingMeta ? (
                      <option value="">加载中...</option>
                    ) : !meta || meta.bugTypes.length === 0 ? (
                      <option value="">无缺陷类型</option>
                    ) : (
                      meta.bugTypes.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                    关联迭代（可选）
                  </label>
                  <select
                    value={sprintId}
                    onChange={(e) => setSprintId(e.target.value)}
                    disabled={loadingMeta || submitting}
                    className={`${INPUT_CLS} cursor-pointer`}
                  >
                    <option value="">暂不关联迭代</option>
                    {(meta?.sprints || []).map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {(metaErr || fieldsErr) && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 flex items-center justify-between gap-2">
                  <span>
                    拉取项目缺陷字段失败：{metaErr || fieldsErr}（仍可使用左下角「复制 Bug 模板」）
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (metaErr) {
                        setMetaReloadTick((n) => n + 1);
                      } else if (workitemTypeId) {
                        handleChangeBugType(workitemTypeId);
                      }
                    }}
                    className="inline-flex items-center gap-1 text-[#2563EB] hover:underline shrink-0 cursor-pointer"
                    title="重新拉取云效项目缺陷配置"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>重试</span>
                  </button>
                </div>
              )}

              {unsupportedRequiredFields.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                  <span>
                    当前项目缺陷类型包含暂不支持表单直填的必填自定义字段（
                    <strong>{unsupportedRequiredFields.map((f) => f.name).join('、')}</strong>
                    ），请使用左下角「复制 Bug 模板」前往云效建单。
                  </span>
                </div>
              )}

              {/* Row 2: Assignee + Verifier + Priority + SeriousLevel (+ any required custom fields) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                    负责人（指派给） <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={assignedTo}
                    onChange={(e) => setAssignedTo(e.target.value)}
                    disabled={loadingMeta || submitting}
                    className={`${INPUT_CLS} cursor-pointer`}
                  >
                    <option value="">请选择负责人</option>
                    {(meta?.members || []).map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.userName}
                        {m.roleName ? ` (${m.roleName})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                {hasVerifierField && (
                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                      验证者（默认本人）
                    </label>
                    <select
                      value={verifier}
                      onChange={(e) => setVerifier(e.target.value)}
                      disabled={loadingMeta || submitting}
                      className={`${INPUT_CLS} cursor-pointer`}
                    >
                      <option value="">不指定</option>
                      {(meta?.members || []).map((m) => (
                        <option key={m.userId} value={m.userId}>
                          {m.userName}
                          {m.userId === currentUserId ? ' (我)' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {visibleCustomFields.map((f) => (
                  <div key={f.id}>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                      {f.name}
                      {f.required && <span className="text-rose-500 ml-0.5">*</span>}
                    </label>
                    {f.options.length > 0 ? (
                      <select
                        value={customValues[f.id] || ''}
                        onChange={(e) =>
                          setCustomValues((prev) => ({ ...prev, [f.id]: e.target.value }))
                        }
                        disabled={loadingFields || submitting}
                        className={`${INPUT_CLS} cursor-pointer`}
                      >
                        {!f.required && <option value="">未选择</option>}
                        {f.options.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.displayValue}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type={f.format === 'date' ? 'date' : f.format === 'int' || f.format === 'float' ? 'number' : 'text'}
                        value={customValues[f.id] || ''}
                        onChange={(e) =>
                          setCustomValues((prev) => ({ ...prev, [f.id]: e.target.value }))
                        }
                        disabled={loadingFields || submitting}
                        placeholder={`请输入${f.name}`}
                        className={INPUT_CLS}
                      />
                    )}
                  </div>
                ))}
              </div>

              {/* Row 3: Participants (multi-select) + Related Bugs/Workitems (multi-select) */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                {/* Participants Multi-Select */}
                <div ref={participantBoxRef} className="relative">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label className="inline-flex items-center gap-1 text-[11px] font-medium text-[#52525B]">
                      <Users className="w-3 h-3 text-[#71717A]" />
                      <span>参与者（多选，可选）</span>
                      {participants.length > 0 && (
                        <span className="text-[10.5px] font-mono text-[#2563EB]">
                          已选 {participants.length}
                        </span>
                      )}
                    </label>
                    {participants.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setParticipants([])}
                        className="text-[10.5px] text-[#71717A] hover:text-[#111113] cursor-pointer"
                      >
                        清空
                      </button>
                    )}
                  </div>

                  <div className="rounded-md border border-[#E4E4E7] bg-white px-2 py-1.5 min-h-[34px] flex flex-wrap items-center gap-1.5 focus-within:border-[#18181B] transition">
                    {participants.map((uid) => {
                      const info = memberMap.get(uid);
                      return (
                        <span
                          key={uid}
                          data-testid={`participant-chip-${uid}`}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#EEF4FF] border border-[#DCE8FF] text-[#1D4ED8] text-[11px] font-medium"
                        >
                          <span>{info?.userName || uid}</span>
                          <button
                            type="button"
                            onClick={() => toggleParticipant(uid)}
                            className="hover:text-rose-600 cursor-pointer"
                            aria-label={`移除参与者 ${info?.userName || uid}`}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      );
                    })}
                    <input
                      type="text"
                      value={participantQuery}
                      onFocus={() => setParticipantDropdownOpen(true)}
                      onChange={(e) => {
                        setParticipantQuery(e.target.value);
                        setParticipantDropdownOpen(true);
                      }}
                      disabled={loadingMeta || submitting}
                      placeholder={
                        participants.length > 0 ? '继续添加参与者...' : '点击选择或搜索项目成员...'
                      }
                      aria-label="搜索并选择参与者"
                      className="flex-1 min-w-[120px] bg-transparent text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none py-0.5"
                    />
                  </div>

                  {participantDropdownOpen && (
                    <div
                      data-testid="participants-dropdown"
                      className="absolute left-0 right-0 mt-1 z-30 rounded-lg border border-[#E4E4E7] bg-white shadow-lg max-h-52 overflow-y-auto py-1"
                    >
                      {loadingMeta ? (
                        <div className="px-3 py-2 text-[11px] text-[#71717A] flex items-center gap-1.5">
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>正在加载项目成员...</span>
                        </div>
                      ) : filteredParticipantOptions.length === 0 ? (
                        <div className="px-3 py-2 text-[11px] text-[#71717A]">未匹配到项目成员</div>
                      ) : (
                        filteredParticipantOptions.map((m) => {
                          const selected = participants.includes(m.userId);
                          return (
                            <button
                              key={m.userId}
                              type="button"
                              onClick={() => toggleParticipant(m.userId)}
                              className={`w-full px-3 py-1.5 text-left text-xs flex items-center justify-between gap-2 hover:bg-[#F4F4F5] cursor-pointer transition ${
                                selected ? 'bg-[#EEF4FF]/60 text-[#1D4ED8] font-medium' : 'text-[#111113]'
                              }`}
                            >
                              <span className="truncate">
                                {m.userName}
                                {m.userId === currentUserId ? ' (我)' : ''}
                                {m.roleName ? (
                                  <span className="text-[10.5px] text-[#71717A] ml-1.5 font-normal">
                                    {m.roleName}
                                  </span>
                                ) : null}
                              </span>
                              {selected && <Check className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />}
                            </button>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>

                {/* Related Bugs / Workitems Picker */}
                <div ref={relationBoxRef} className="relative">
                  <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                    <label className="inline-flex items-center gap-1 text-[11px] font-medium text-[#52525B]">
                      <Link2 className="w-3 h-3 text-[#71717A]" />
                      <span>关联 Bug / 工作项（可选）</span>
                      {relatedWorkitems.length > 0 && (
                        <span className="text-[10.5px] font-mono text-[#2563EB]">
                          已选 {relatedWorkitems.length}
                        </span>
                      )}
                    </label>
                    <div className="flex items-center gap-1.5">
                      {canQuickLinkCurrentWorkitem && workitem && (
                        <button
                          type="button"
                          onClick={handleQuickLinkCurrent}
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-[#DCE8FF] bg-[#EEF4FF] hover:bg-[#E0ECFF] text-[#1D4ED8] text-[10.5px] font-medium cursor-pointer transition"
                          title={`一键关联当前工作项：${workitem.serialNumber} ${workitem.subject}`}
                        >
                          <Plus className="w-2.5 h-2.5" />
                          <span>关联当前单 {workitem.serialNumber}</span>
                        </button>
                      )}
                      <select
                        value={relationType}
                        onChange={(e) =>
                          setRelationType(e.target.value as YunxiaoWorkitemRelationType)
                        }
                        disabled={submitting}
                        aria-label="关联关系类型"
                        className="h-5 rounded border border-[#E4E4E7] bg-white px-1.5 text-[10.5px] text-[#52525B] focus:outline-none cursor-pointer"
                      >
                        {RELATION_TYPE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="rounded-md border border-[#E4E4E7] bg-white px-2 py-1.5 min-h-[34px] flex flex-wrap items-center gap-1.5 focus-within:border-[#18181B] transition">
                    {relatedWorkitems.map((rel) => (
                      <span
                        key={rel.workitemId}
                        data-testid={`related-chip-${rel.serialNumber}`}
                        className="inline-flex items-center gap-1 max-w-full px-2 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[#111113] text-[11px]"
                        title={`[${rel.serialNumber}] ${rel.subject}`}
                      >
                        <span className="font-mono font-semibold text-rose-600 shrink-0">
                          {rel.serialNumber}
                        </span>
                        <span className="truncate max-w-[140px]">{rel.subject}</span>
                        <span className="text-[10px] text-[#71717A] shrink-0">
                          ({RELATION_TYPE_LABELS[rel.relationType] || '关联'})
                        </span>
                        <button
                          type="button"
                          onClick={() => removeRelatedWorkitem(rel.workitemId)}
                          className="hover:text-rose-600 cursor-pointer shrink-0"
                          aria-label={`移除关联项 ${rel.serialNumber}`}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                    <div className="flex-1 min-w-[140px] flex items-center gap-1">
                      <Search className="w-3 h-3 text-[#71717A] shrink-0" />
                      <input
                        type="text"
                        value={relationQuery}
                        onFocus={() => setRelationDropdownOpen(true)}
                        onChange={(e) => {
                          setRelationQuery(e.target.value);
                          setRelationDropdownOpen(true);
                        }}
                        disabled={!spaceId || submitting}
                        placeholder="搜索编号（如 FGWH-1417）或标题关联..."
                        aria-label="搜索关联 Bug 或工作项"
                        className="w-full bg-transparent text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none py-0.5"
                      />
                    </div>
                  </div>

                  {relationDropdownOpen && (
                    <div
                      data-testid="related-workitems-dropdown"
                      className="absolute left-0 right-0 mt-1 z-30 rounded-lg border border-[#E4E4E7] bg-white shadow-lg overflow-hidden"
                    >
                      <div className="px-2.5 py-1.5 border-b border-[#F4F4F5] bg-[#FAFAFA] flex items-center justify-between gap-2 text-[10.5px]">
                        <div className="inline-flex items-center rounded border border-[#E4E4E7] bg-white p-0.5">
                          <button
                            type="button"
                            onClick={() => setRelationCategory('Bug')}
                            className={`px-2 py-0.5 rounded text-[10.5px] cursor-pointer transition ${
                              relationCategory === 'Bug'
                                ? 'bg-[#18181B] text-white font-medium'
                                : 'text-[#52525B] hover:text-[#111113]'
                            }`}
                          >
                            仅 Bug
                          </button>
                          <button
                            type="button"
                            onClick={() => setRelationCategory('Bug,Req,Task')}
                            className={`px-2 py-0.5 rounded text-[10.5px] cursor-pointer transition ${
                              relationCategory === 'Bug,Req,Task'
                                ? 'bg-[#18181B] text-white font-medium'
                                : 'text-[#52525B] hover:text-[#111113]'
                            }`}
                          >
                            全部工作项
                          </button>
                        </div>
                        <span className="text-[#71717A]">
                          {relationQuery.trim() ? '按编号/标题检索' : '最近工作项'}
                        </span>
                      </div>

                      {relationSearchWarning && (
                        <div className="px-3 py-1.5 bg-amber-50 border-b border-amber-200 text-[10.5px] text-amber-900">
                          {relationSearchWarning}
                        </div>
                      )}

                      <div className="max-h-56 overflow-y-auto py-1">
                        {loadingRelations ? (
                          <div className="px-3 py-2.5 text-[11px] text-[#71717A] flex items-center gap-1.5">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            <span>正在检索项目工作项...</span>
                          </div>
                        ) : relationSearchErr ? (
                          <div className="px-3 py-2 text-[11px] text-rose-600">
                            检索失败（请勿直接判定无重复单）：{relationSearchErr}
                          </div>
                        ) : relationCandidates.length === 0 ? (
                          <div className="px-3 py-2.5 text-[11px] text-[#71717A]">
                            未找到匹配的工作项，可尝试切换「全部工作项」或输入其他关键词
                          </div>
                        ) : (
                          relationCandidates.map((item) => {
                            const selected = relatedWorkitems.some((r) => r.workitemId === item.id);
                            return (
                              <button
                                key={item.id}
                                type="button"
                                onClick={() => {
                                  if (selected) {
                                    removeRelatedWorkitem(item.id);
                                  } else {
                                    addRelatedWorkitem(item);
                                  }
                                }}
                                className={`w-full px-3 py-1.5 text-left text-xs flex items-center justify-between gap-2 hover:bg-[#F4F4F5] cursor-pointer transition ${
                                  selected ? 'bg-[#EEF4FF]/60' : ''
                                }`}
                              >
                                <div className="min-w-0 flex items-center gap-1.5">
                                  <span
                                    className={`font-mono text-[11px] font-semibold shrink-0 ${
                                      item.category === 'Bug'
                                        ? 'text-rose-600'
                                        : item.category === 'Req'
                                          ? 'text-blue-600'
                                          : 'text-zinc-600'
                                    }`}
                                  >
                                    {item.serialNumber}
                                  </span>
                                  <span className="truncate text-[#111113]">{item.subject}</span>
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#52525B]">
                                    {item.statusName}
                                  </span>
                                  {selected && <Check className="w-3.5 h-3.5 text-[#2563EB]" />}
                                </div>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Subject */}
              <div>
                <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                  缺陷标题 <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  disabled={submitting}
                  placeholder="简明描述缺陷现象..."
                  className={INPUT_CLS}
                />
              </div>

              {/* Description with Markdown Live Preview (Edit / Split / Preview) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label className="text-[11px] font-medium text-[#52525B]">
                    缺陷描述（支持 Markdown 标题/列表/表格，带截图时自动转为富文本保留表格结构）
                  </label>
                  <div
                    className="inline-flex items-center rounded-md border border-[#E4E4E7] bg-[#FAFAFA] p-0.5 text-[11px]"
                    role="group"
                    aria-label="缺陷描述视图模式"
                  >
                    <button
                      type="button"
                      onClick={() => setDescViewMode('edit')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded cursor-pointer transition ${
                        descViewMode === 'edit'
                          ? 'bg-white text-[#111113] font-medium shadow-2xs border border-[#E4E4E7]'
                          : 'text-[#52525B] hover:text-[#111113]'
                      }`}
                    >
                      <Pencil className="w-3 h-3" />
                      <span>编辑</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDescViewMode('split')}
                      className={`hidden md:inline-flex items-center gap-1 px-2 py-0.5 rounded cursor-pointer transition ${
                        descViewMode === 'split'
                          ? 'bg-white text-[#111113] font-medium shadow-2xs border border-[#E4E4E7]'
                          : 'text-[#52525B] hover:text-[#111113]'
                      }`}
                    >
                      <Columns2 className="w-3 h-3" />
                      <span>分栏预览</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDescViewMode('preview')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded cursor-pointer transition ${
                        descViewMode === 'preview'
                          ? 'bg-white text-[#111113] font-medium shadow-2xs border border-[#E4E4E7]'
                          : 'text-[#52525B] hover:text-[#111113]'
                      }`}
                    >
                      <Eye className="w-3 h-3" />
                      <span>仅预览</span>
                    </button>
                  </div>
                </div>

                <div
                  className={
                    descViewMode === 'split'
                      ? 'grid grid-cols-1 lg:grid-cols-2 gap-3'
                      : 'block'
                  }
                >
                  {descViewMode !== 'preview' && (
                    <textarea
                      rows={12}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      disabled={submitting}
                      placeholder="使用 Markdown 编写缺陷描述、复现步骤、预期结果与实际结果..."
                      className={`${INPUT_CLS} font-mono text-[11.5px] leading-relaxed min-h-[260px] h-[300px] resize-y`}
                    />
                  )}
                  {descViewMode !== 'edit' && (
                    <div
                      data-testid="bug-description-preview"
                      className="rounded-md border border-[#E4E4E7] bg-[#FAFAFA] px-3.5 py-3 min-h-[260px] h-[300px] overflow-y-auto text-xs"
                    >
                      {description.trim() ? (
                        <MarkdownView
                          content={description}
                          runId={run?.id}
                          onPreviewImg={(url) => {
                            const directIdx = screenshotGallery.findIndex((item) => item.src === url);
                            if (directIdx >= 0) {
                              setPreviewState({ src: screenshotGallery[directIdx].src, index: directIdx });
                              return;
                            }
                            try {
                              const parsed = new URL(url, window.location.origin);
                              const rawPath = (parsed.searchParams.get('path') || '')
                                .replace(/\\/g, '/')
                                .toLowerCase();
                              if (rawPath) {
                                const baseName = rawPath.split('/').filter(Boolean).pop() || '';
                                let matchedIdx = screenshots.findIndex((s) => {
                                  const norm = s.path.replace(/\\/g, '/').toLowerCase();
                                  return norm === rawPath || norm.endsWith(`/${rawPath}`);
                                });
                                if (matchedIdx < 0 && baseName) {
                                  matchedIdx = screenshots.findIndex(
                                    (s) => s.name.toLowerCase() === baseName
                                  );
                                }
                                if (matchedIdx >= 0 && screenshotGallery[matchedIdx]) {
                                  setPreviewState({
                                    src: screenshotGallery[matchedIdx].src,
                                    index: matchedIdx,
                                  });
                                  return;
                                }
                              }
                            } catch {
                              // fallback to standalone preview URL
                            }
                            setPreviewState({ src: url });
                          }}
                        />
                      ) : (
                        <div className="text-[#71717A] italic">（暂无缺陷描述内容）</div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Workspace Screenshots with live quota budget */}
              <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap text-[11.5px] font-medium text-[#111113]">
                    <span className="inline-flex items-center gap-1.5">
                      <ImageIcon className="w-3.5 h-3.5 text-[#52525B]" />
                      <span>本次实测截图（{screenshots.length}）</span>
                    </span>
                    {loadingShots && <Loader2 className="w-3 h-3 animate-spin text-[#71717A]" />}
                    {screenshots.length > 0 && (
                      <span
                        data-testid="bug-screenshot-budget"
                        className={`font-mono text-[10.5px] px-1.5 py-0.5 rounded border ${
                          selectedShotStats.count >= MAX_EMBED_IMAGES ||
                          selectedShotStats.totalBytes >= MAX_TOTAL_EMBED_BYTES * 0.9
                            ? 'bg-amber-50 border-amber-200 text-amber-800'
                            : 'bg-white border-[#E4E4E7] text-[#52525B]'
                        }`}
                      >
                        已选 {selectedShotStats.count} / {MAX_EMBED_IMAGES} 张 ·{' '}
                        {formatFileSize(selectedShotStats.totalBytes)} / 3 MB
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 text-[10.5px] text-[#71717A] flex-wrap">
                    {referencedShotsCount > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedShotPaths(
                            pickInitialBugScreenshots(screenshots, {
                              isScratchRun: false,
                              hasReportEventSeq: true,
                            })
                          )
                        }
                        className="text-[#2563EB] hover:underline cursor-pointer"
                      >
                        仅选报告图
                      </button>
                    )}
                    {selectedShotPaths.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedShotPaths([])}
                        className="text-[#52525B] hover:text-[#111113] hover:underline cursor-pointer"
                      >
                        全部取消
                      </button>
                    )}
                    {run?.id && (
                      <button
                        type="button"
                        disabled={loadingShots}
                        onClick={() => loadScreenshots(run.id, reportEventSeq, 'rescan')}
                        className="inline-flex items-center gap-1 text-[#52525B] hover:text-[#111113] cursor-pointer disabled:opacity-40"
                        title="重新扫描当前测试目录截图（保留已有人工勾选）"
                      >
                        <RefreshCw className={`w-3 h-3 ${loadingShots ? 'animate-spin' : ''}`} />
                        <span>重新扫描</span>
                      </button>
                    )}
                  </div>
                </div>

                {shotsErr && (
                  <div className="flex items-center justify-between gap-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-md px-2.5 py-1.5">
                    <span className="break-words">{shotsErr}</span>
                    {run?.id && (
                      <button
                        type="button"
                        onClick={() =>
                          loadScreenshots(
                            run.id,
                            reportEventSeq,
                            screenshots.length > 0 ? 'rescan' : 'initial'
                          )
                        }
                        className="shrink-0 font-medium text-rose-800 underline cursor-pointer"
                      >
                        重试
                      </button>
                    )}
                  </div>
                )}

                {shotsNotice && !shotsErr && (
                  <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
                    {shotsNotice}
                  </div>
                )}

                {typeof reportEventSeq === 'number' &&
                  screenshots.length > 0 &&
                  !screenshots.some((s) => s.source === 'referenced') && (
                    <div className="text-[11px] text-[#71717A] bg-white border border-[#E4E4E7] rounded-md px-2.5 py-1.5">
                      该条回复未直接引用截图，可手动勾选下方工作区截图。
                    </div>
                  )}

                {screenshots.length === 0 ? (
                  <div className="text-[11px] text-[#71717A]">
                    {loadingShots
                      ? '正在扫描当前测试目录截图...'
                      : '未在当前测试目录检测到截图文件；如截图保存在其他位置，建单后可在云效页面直接粘贴上传。'}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-2.5">
                    {screenshots.map((shot, idx) => {
                      const checked = selectedShotPaths.includes(shot.path);
                      const pickCheck = canSelectShot(shot);
                      return (
                        <div
                          key={shot.path}
                          className={`rounded-lg border overflow-hidden bg-white transition ${
                            checked
                              ? 'border-[#2563EB] ring-1 ring-[#2563EB]/30'
                              : 'border-[#E4E4E7]'
                          }`}
                        >
                          <button
                            type="button"
                            data-testid={`bug-screenshot-thumb-${idx}`}
                            onClick={() =>
                              setPreviewState({ src: shot.previewUrl, index: idx })
                            }
                            className="relative group block w-full h-24 bg-[#F4F4F5] overflow-hidden cursor-zoom-in"
                            title={`点击放大预览（支持 ←/→ 切换）：${shot.name}`}
                          >
                            <img
                              src={shot.previewUrl}
                              alt={shot.name}
                              loading="lazy"
                              className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-150"
                            />
                            {shot.source === 'referenced' && (
                              <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-[#2563EB]/90 text-white text-[9px] font-medium">
                                报告引用
                              </span>
                            )}
                            <span className="absolute top-1 right-1 px-1.5 py-0.5 rounded bg-black/60 text-white text-[9.5px] font-mono opacity-0 group-hover:opacity-100 transition-opacity">
                              {idx + 1}/{screenshots.length}
                            </span>
                          </button>
                          <label
                            className={`flex items-center gap-1.5 px-2 py-1.5 text-[10.5px] ${
                              checked || pickCheck.allowed ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'
                            }`}
                            title={pickCheck.reason || shot.name}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!checked && !pickCheck.allowed}
                              onChange={() => toggleShot(shot)}
                            />
                            <span className="truncate flex-1 text-[#27272A]" title={shot.name}>
                              {shot.name}
                            </span>
                            <span
                              className={`font-mono text-[9.5px] shrink-0 ${
                                shot.canEmbedBase64 ? 'text-[#71717A]' : 'text-amber-700'
                              }`}
                            >
                              {formatFileSize(shot.size)}
                            </span>
                          </label>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {(submitErr || folderErr) && (
                <div
                  data-testid="bug-modal-form-error"
                  className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="break-words">{submitErr || folderErr}</span>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-3.5 sm:px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:py-3 border-t border-[#E4E4E7] bg-[#FAFAFA] flex items-center justify-between gap-2 flex-wrap shrink-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => void handleCopyTemplate()}
              className="btn-secondary h-8 px-2.5 text-xs"
              title="将标题、Markdown 描述与截图路径复制到剪贴板，方便手工建单或转发"
            >
              {copiedTpl ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span>{copiedTpl ? '已复制模板' : '复制 Bug 模板'}</span>
            </button>
            {effectiveOpenTarget.dirLabel && run?.id && (
              <button
                type="button"
                disabled={openingFolder}
                onClick={() => void handleOpenFolder()}
                className="hidden md:inline-flex btn-secondary h-8 px-2.5 text-xs disabled:opacity-50"
                title={`在资源管理器打开截图目录：${effectiveOpenTarget.dirLabel}`}
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>打开截图目录</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              disabled={submitting}
              onClick={handleSafeClose}
              className="h-8 px-3 rounded-md text-xs text-[#52525B] hover:text-[#111113] hover:bg-[#E4E4E7]/60 disabled:opacity-40 cursor-pointer transition"
            >
              {createdBug ? '关闭' : '取消'}
            </button>
            {!createdBug && (
              <button
                type="button"
                disabled={submitDisabled}
                onClick={() => void handleSubmit()}
                className="inline-flex items-center gap-1.5 h-8 px-4 rounded-md bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50 text-xs font-medium cursor-pointer transition shadow-xs"
              >
                {submitting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Bug className="w-3.5 h-3.5" />
                )}
                <span>
                  {submitting
                    ? '正在提交到云效...'
                    : loadingFields
                      ? '加载字段中...'
                      : loadingShots
                        ? '扫描截图中...'
                        : '一键提云效缺陷'}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>

      {previewState && (
        <ImageLightbox
          src={previewState.src}
          items={screenshotGallery}
          initialIndex={previewState.index}
          onClose={() => setPreviewState(null)}
        />
      )}
    </div>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(modalNode, document.body);
}
