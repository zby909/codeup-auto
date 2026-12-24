import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  BookOpen,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  ExternalLink,
  FlaskConical,
  FolderGit2,
  FolderOpen,
  HardDrive,
  KeyRound,
  Monitor,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import { CliCapabilitiesPanel } from './CliCapabilitiesPanel';
import { confirmDialog } from './ConfirmDialogHost';
import {
  DEFAULT_PROTECTED_BRANCH_SPEC,
  DEFAULT_RELEASE_BRANCH_SPEC,
  REVIEW_PROMPT_PRESETS,
} from './diff/deliveryHelpers';
import { YUNXIAO_PAT_URL, type HelpGuideSection } from './HelpGuideModal';
import { StorageCleanupTab } from './StorageCleanupTab';
import {
  DEFAULT_QUICK_PROMPT_PRESETS,
  DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS,
  QA_WORKITEM_QUICK_PROMPT_PRESETS,
} from './TaskDetailPane';
import { TestEnvSettingsTab } from './TestEnvSettingsTab';
import type {
  CliInfo,
  ModelOption,
  PermissionMode,
  QuickPromptPreset,
  RepoInspection,
  RepoRecord,
  RunnerModelsCatalog,
  RunnerType,
  SafeSettings,
  SafeTestEnvProfile,
  SafeYunxiaoProfile,
  ThemeMode,
  WorktreeDepsMode,
} from '../types';

export type SettingsTab = 'repos' | 'test-envs' | 'yunxiao' | 'ai' | 'storage';
export type PresetGroupType = 'task' | 'testcase' | 'review';

interface SettingsModalProps {
  open: boolean;
  initialTab: SettingsTab;
  initialPresetGroup?: PresetGroupType;
  focusPresetsToken?: number;
  settings: SafeSettings | null;
  yunxiaoProfiles: SafeYunxiaoProfile[];
  testEnvProfiles: SafeTestEnvProfile[];
  clis: CliInfo[];
  modelsCatalog: RunnerModelsCatalog | null;
  repos: RepoRecord[];
  themeMode: ThemeMode;
  hasUpdate: boolean;
  onChangeThemeMode: (mode: ThemeMode) => void;
  onOpenHelp: (section?: HelpGuideSection) => void;
  onOpenUpdateModal: () => void;
  onClose: () => void;
  onSaved: (opts?: { resetYunxiaoContext?: boolean; scope?: 'settings' | 'repos' | 'full' }) => Promise<void>;
  onTestEnvProfilesChange?: (next: SafeTestEnvProfile[]) => void;
  onModelsCatalogUpdated?: (catalog: RunnerModelsCatalog) => void;
  onStorageCleaned?: () => Promise<void>;
}

const INPUT_CLS =
  'w-full bg-white border border-[#E4E4E7] rounded-md px-3 py-1.5 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B] transition';

const CUSTOM_MODEL_SENTINEL = '__custom__';

function RunnerModelField({
  label,
  value,
  onChange,
  customOpen,
  onToggleCustom,
  options,
  defaultModelId,
  available,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  customOpen: boolean;
  onToggleCustom: (open: boolean) => void;
  options: ModelOption[];
  defaultModelId: string;
  available: boolean;
  placeholder: string;
}) {
  const matched = value ? options.find((m) => m.id === value) : undefined;
  const isCustom = customOpen || (Boolean(value) && !matched);
  const selectValue = isCustom ? CUSTOM_MODEL_SENTINEL : value;
  const defaultOpt = defaultModelId
    ? options.find((m) => m.id.toLowerCase() === defaultModelId.toLowerCase())
    : undefined;
  const defaultDisplay = (defaultOpt ? defaultOpt.label : defaultModelId)
    .replace(/\s*\(本机默认\)\s*$/, '')
    .trim();
  const defaultOptionLabel = defaultDisplay
    ? `跟随本机默认（${defaultDisplay}）`
    : available
      ? '跟随本机默认配置'
      : '跟随本机默认（未检测到 CLI）';

  return (
    <div>
      <label className="block text-[11px] font-medium text-[#52525B] mb-1">{label}</label>
      <select
        value={selectValue}
        onChange={(e) => {
          const next = e.target.value;
          if (next === CUSTOM_MODEL_SENTINEL) {
            onToggleCustom(true);
            return;
          }
          onToggleCustom(false);
          onChange(next);
        }}
        className={`${INPUT_CLS} cursor-pointer`}
      >
        <option value="">{defaultOptionLabel}</option>
        {options.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
            {m.label !== m.id && !m.label.includes(m.id) ? ` (${m.id})` : ''}
          </option>
        ))}
        <option value={CUSTOM_MODEL_SENTINEL}>自定义模型 ID…</option>
      </select>
      {isCustom && (
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className={`${INPUT_CLS} font-mono mt-1.5`}
        />
      )}
    </div>
  );
}

export function SettingsModal({
  open,
  initialTab,
  initialPresetGroup = 'task',
  focusPresetsToken = 0,
  settings,
  yunxiaoProfiles,
  testEnvProfiles,
  clis,
  modelsCatalog,
  repos,
  themeMode,
  hasUpdate,
  onChangeThemeMode,
  onOpenHelp,
  onOpenUpdateModal,
  onClose,
  onSaved,
  onTestEnvProfilesChange,
  onModelsCatalogUpdated,
  onStorageCleaned,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [cliList, setCliList] = useState<CliInfo[]>(clis);

  // Repo form
  const [editingRepoId, setEditingRepoId] = useState<string>('');
  const [repoName, setRepoName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [baseBranch, setBaseBranch] = useState('develop');
  const [branchPrefix, setBranchPrefix] = useState('ai/');
  const [checkCommand, setCheckCommand] = useState('');
  const [codeupRepoId, setCodeupRepoId] = useState('');
  const [extraRules, setExtraRules] = useState('');
  const [worktreeDepsMode, setWorktreeDepsMode] = useState<WorktreeDepsMode>('auto');
  const [protectedBranches, setProtectedBranches] = useState('');
  const [releaseBranches, setReleaseBranches] = useState('');
  const [inspection, setInspection] = useState<RepoInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);

  // Yunxiao multi-profile form
  const [editingProfileId, setEditingProfileId] = useState('');
  const [profileName, setProfileName] = useState('');
  const [yunxiaoDomain, setYunxiaoDomain] = useState('https://openapi-rdc.aliyuncs.com');
  const [yunxiaoToken, setYunxiaoToken] = useState('');
  const [yunxiaoOrgId, setYunxiaoOrgId] = useState('');
  const [yunxiaoUseMock, setYunxiaoUseMock] = useState(false);
  const [testingProfile, setTestingProfile] = useState(false);
  const [switchingProfileId, setSwitchingProfileId] = useState('');
  const [profileTestResult, setProfileTestResult] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  // AI form
  const [defaultRunner, setDefaultRunner] = useState<RunnerType>('agy');
  const [defaultPermMode, setDefaultPermMode] = useState<PermissionMode>('workspace');
  const [agyModel, setAgyModel] = useState('');
  const [codexModel, setCodexModel] = useState('');
  const [claudeModel, setClaudeModel] = useState('');
  const [piModel, setPiModel] = useState('');
  const [customModelOpen, setCustomModelOpen] = useState<Record<RunnerType, boolean>>({
    agy: false,
    codex: false,
    claude: false,
    pi: false,
  });
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [selectedCapCli, setSelectedCapCli] = useState<RunnerType>('agy');
  const [capPanelOpen, setCapPanelOpen] = useState(false);

  // Quick Prompt Presets manager (01 需求快捷指令 / 01 用例测试指令 / 03 互审快捷指令)
  const [presetGroup, setPresetGroup] = useState<PresetGroupType>(initialPresetGroup);
  const [quickPresets, setQuickPresets] = useState<QuickPromptPreset[]>(
    () => DEFAULT_QUICK_PROMPT_PRESETS
  );
  const [testcasePresets, setTestcasePresets] = useState<QuickPromptPreset[]>(
    () => DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS
  );
  const [reviewPresets, setReviewPresets] = useState<QuickPromptPreset[]>(
    () => REVIEW_PROMPT_PRESETS
  );
  const [presetFormOpen, setPresetFormOpen] = useState(false);
  const [editingPresetIdx, setEditingPresetIdx] = useState<number | null>(null);
  const [presetLabel, setPresetLabel] = useState('');
  const [presetText, setPresetText] = useState('');
  const [savingPresets, setSavingPresets] = useState(false);
  const presetSectionRef = useRef<HTMLDivElement>(null);
  const lastScrolledTokenRef = useRef(0);
  const aiHydratedOpenRef = useRef(false);

  const [saving, setSaving] = useState(false);
  const [refreshingClis, setRefreshingClis] = useState(false);
  const [tokenGuideOpen, setTokenGuideOpen] = useState(true);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setTab(initialTab);
    setPresetGroup(initialPresetGroup);
    if (open) {
      setMsg(null);
      setProfileTestResult(null);
      setInspection(null);
      setYunxiaoToken('');
      setCapPanelOpen(false);
      setPresetFormOpen(false);
      setEditingPresetIdx(null);
      setPresetLabel('');
      setPresetText('');
    }
  }, [initialTab, initialPresetGroup, open]);

  useEffect(() => {
    if (!open || tab !== 'ai' || !focusPresetsToken) return;
    if (lastScrolledTokenRef.current === focusPresetsToken) return;
    lastScrolledTokenRef.current = focusPresetsToken;
    const raf = window.requestAnimationFrame(() => {
      presetSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, tab, focusPresetsToken]);

  useEffect(() => {
    if (!open) {
      lastScrolledTokenRef.current = 0;
      aiHydratedOpenRef.current = false;
    }
  }, [open]);

  useEffect(() => {
    setCliList(clis);
  }, [clis]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Hydrate AI form fields only once per modal open so saving presets or re-detecting CLIs never wipes unsaved edits
  useEffect(() => {
    if (!open || !settings) return;
    setYunxiaoUseMock(settings.yunxiao_use_mock);
    if (!aiHydratedOpenRef.current) {
      aiHydratedOpenRef.current = true;
      setDefaultRunner(settings.default_runner || 'agy');
      setSelectedCapCli(settings.default_runner || 'agy');
      setDefaultPermMode(settings.default_permission_mode || 'workspace');
      setAgyModel(settings.agy_model || '');
      setCodexModel(settings.codex_model || '');
      setClaudeModel(settings.claude_model || '');
      const hydratedPiModel =
        settings.pi_model && settings.pi_provider && !settings.pi_model.includes('/')
          ? `${settings.pi_provider}/${settings.pi_model}`
          : settings.pi_model || '';
      setPiModel(hydratedPiModel);
      setCustomModelOpen({ agy: false, codex: false, claude: false, pi: false });
    }
    setQuickPresets(
      settings.quick_prompt_presets
        ? settings.quick_prompt_presets.map((item) => ({ ...item }))
        : DEFAULT_QUICK_PROMPT_PRESETS.map((item) => ({ ...item }))
    );
    setTestcasePresets(
      settings.testcase_quick_prompt_presets
        ? settings.testcase_quick_prompt_presets.map((item) => ({ ...item }))
        : DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS.map((item) => ({ ...item }))
    );
    setReviewPresets(
      settings.review_prompt_presets
        ? settings.review_prompt_presets.map((item) => ({ ...item }))
        : REVIEW_PROMPT_PRESETS.map((item) => ({ ...item }))
    );
  }, [settings, open]);

  const profileTestSeqRef = useRef(0);
  const profileFormKeyRef = useRef('');
  profileFormKeyRef.current = `${editingProfileId}|${profileName.trim()}|${yunxiaoDomain.trim()}|${yunxiaoToken.trim()}|${yunxiaoOrgId.trim()}`;

  if (!open) return null;

  const resetProfileForm = () => {
    profileTestSeqRef.current += 1;
    setTestingProfile(false);
    setEditingProfileId('');
    setProfileName('');
    setYunxiaoDomain('https://openapi-rdc.aliyuncs.com');
    setYunxiaoToken('');
    setYunxiaoOrgId('');
    setProfileTestResult(null);
  };

  const loadProfileToForm = (p: SafeYunxiaoProfile) => {
    profileTestSeqRef.current += 1;
    setTestingProfile(false);
    setEditingProfileId(p.id);
    setProfileName(p.name);
    setYunxiaoDomain(p.domain || 'https://openapi-rdc.aliyuncs.com');
    setYunxiaoToken('');
    setYunxiaoOrgId(p.org_id || '');
    setProfileTestResult(null);
  };

  const resetRepoForm = () => {
    setEditingRepoId('');
    setRepoName('');
    setRepoPath('');
    setBaseBranch('develop');
    setBranchPrefix('ai/');
    setCheckCommand('');
    setCodeupRepoId('');
    setExtraRules('');
    setWorktreeDepsMode('auto');
    setProtectedBranches('');
    setReleaseBranches('');
    setInspection(null);
  };

  const loadRepoToForm = (r: RepoRecord) => {
    setEditingRepoId(r.id);
    setRepoName(r.name);
    setRepoPath(r.local_path);
    setBaseBranch(r.base_branch);
    setBranchPrefix(r.branch_prefix);
    setCheckCommand(r.check_command);
    setCodeupRepoId(r.codeup_repo_id);
    setExtraRules(r.extra_rules);
    setWorktreeDepsMode(r.worktree_deps_mode || 'auto');
    setProtectedBranches(r.protected_branches || '');
    setReleaseBranches(r.release_branches || '');
    setInspection(null);
  };

  const applyRepoInspection = (targetPath: string, res: RepoInspection) => {
    setInspection(res);
    if (res.valid) {
      if (!repoName.trim()) {
        const folder = targetPath.trim().split(/[\\/]/).filter(Boolean).pop() || '本地项目';
        setRepoName(folder);
      }
      if (res.isGitRepo !== false) {
        if (res.hasDevelop) {
          setBaseBranch('develop');
        } else if (res.currentBranch) {
          setBaseBranch(res.currentBranch);
        }
      }
    }
  };

  const handleInspectPath = async () => {
    if (!repoPath.trim()) return;
    setInspecting(true);
    setMsg(null);
    try {
      const res = await api.inspectRepo(repoPath.trim());
      applyRepoInspection(repoPath.trim(), res);
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setInspecting(false);
    }
  };

  const handlePickFolder = async () => {
    setPickingFolder(true);
    setMsg(null);
    try {
      const res = await api.pickRepoFolder();
      if (!res.cancelled && res.path) {
        setRepoPath(res.path);
        if (res.inspection) {
          applyRepoInspection(res.path, res.inspection);
        }
      }
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setPickingFolder(false);
    }
  };

  const handleSaveRepo = async () => {
    setSaving(true);
    setMsg(null);
    try {
      await api.saveRepo({
        id: editingRepoId || undefined,
        name: repoName,
        local_path: repoPath,
        base_branch: baseBranch,
        branch_prefix: branchPrefix,
        check_command: checkCommand,
        codeup_repo_id: codeupRepoId,
        extra_rules: extraRules,
        worktree_deps_mode: worktreeDepsMode,
        protected_branches: protectedBranches,
        release_branches: releaseBranches,
      });
      resetRepoForm();
      await onSaved({ scope: 'repos' });
      setMsg({ type: 'ok', text: '本地项目/目录已保存' });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRepo = async (id: string) => {
    const ok = await confirmDialog({
      title: '移除本地仓库配置',
      message: '确认移除这个仓库配置吗？\n\n仅从工作台配置列表中移除，不会删除本地磁盘文件。',
      confirmLabel: '确认移除',
      tone: 'danger',
    });
    if (!ok) return;
    setMsg(null);
    try {
      await api.deleteRepo(id);
      if (editingRepoId === id) resetRepoForm();
      await onSaved({ scope: 'repos' });
      setMsg({ type: 'ok', text: '仓库配置已移除' });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    }
  };

  const handleTestYunxiaoProfile = async () => {
    const seq = ++profileTestSeqRef.current;
    const reqKey = profileFormKeyRef.current;
    const reqOrgId = yunxiaoOrgId.trim();
    const reqName = profileName.trim();
    setTestingProfile(true);
    setProfileTestResult(null);
    setMsg(null);
    try {
      const res = await api.testYunxiaoProfile({
        id: editingProfileId || undefined,
        domain: yunxiaoDomain.trim() || 'https://openapi-rdc.aliyuncs.com',
        token: yunxiaoToken.trim() || undefined,
        org_id: reqOrgId || undefined,
      });
      if (seq !== profileTestSeqRef.current || profileFormKeyRef.current !== reqKey) return;
      const orgName = res.orgs.find((o) => o.id === res.orgId)?.name || res.orgId;
      if (!reqOrgId && res.orgId) {
        setYunxiaoOrgId(res.orgId);
      }
      if (!reqName && orgName) {
        setProfileName(orgName);
      }
      setProfileTestResult({
        ok: true,
        text: `验证通过：${res.userName} · 组织 ${orgName}${res.orgs.length > 1 ? `（共 ${res.orgs.length} 个可选组织）` : ''}`,
      });
    } catch (e) {
      if (seq !== profileTestSeqRef.current || profileFormKeyRef.current !== reqKey) return;
      setProfileTestResult({
        ok: false,
        text: e instanceof Error ? e.message : String(e),
      });
    } finally {
      if (seq === profileTestSeqRef.current) {
        setTestingProfile(false);
      }
    }
  };

  const handleSaveYunxiaoProfile = async (activate = true) => {
    setSaving(true);
    setMsg(null);
    try {
      await api.saveYunxiaoProfile({
        id: editingProfileId || undefined,
        name: profileName.trim(),
        domain: yunxiaoDomain.trim() || 'https://openapi-rdc.aliyuncs.com',
        token: yunxiaoToken.trim() || undefined,
        org_id: yunxiaoOrgId.trim(),
        activate,
      });
      resetProfileForm();
      await onSaved({ resetYunxiaoContext: activate });
      setMsg({
        type: 'ok',
        text: activate ? '云效主体已保存并切换生效' : '云效主体配置已保存',
      });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const handleActivateProfile = async (id: string) => {
    setSwitchingProfileId(id);
    setMsg(null);
    try {
      await api.activateYunxiaoProfile(id);
      await onSaved({ resetYunxiaoContext: true });
      setMsg({ type: 'ok', text: '已切换云效主体并刷新项目与任务列表' });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSwitchingProfileId('');
    }
  };

  const handleDeleteProfile = async (p: SafeYunxiaoProfile) => {
    const ok = await confirmDialog({
      title: '删除云效主体',
      message: `确认删除云效主体「${p.name}」吗？\n\n不会影响已保存的历史 AI 运行记录。`,
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok) {
      return;
    }
    setMsg(null);
    try {
      await api.deleteYunxiaoProfile(p.id);
      if (editingProfileId === p.id) resetProfileForm();
      await onSaved({ resetYunxiaoContext: p.is_active });
      setMsg({ type: 'ok', text: `已删除云效主体「${p.name}」` });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    }
  };

  const handleToggleMockMode = async (nextMock: boolean) => {
    setYunxiaoUseMock(nextMock);
    setMsg(null);
    try {
      await api.saveSettings({ yunxiao_use_mock: nextMock });
      await onSaved({ resetYunxiaoContext: true });
      setMsg({
        type: 'ok',
        text: nextMock ? '已切换为离线演示模式' : '已关闭离线演示模式，恢复连接真实云效',
      });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    }
  };

  const handleSaveAi = async () => {
    setSaving(true);
    setMsg(null);
    try {
      await api.saveSettings({
        default_runner: defaultRunner,
        default_permission_mode: defaultPermMode,
        agy_model: agyModel,
        codex_model: codexModel,
        claude_model: claudeModel,
        pi_provider: '',
        pi_model: piModel,
      });
      await onSaved({ scope: 'settings' });
      setMsg({ type: 'ok', text: 'AI 引擎配置已保存' });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const activePresets =
    presetGroup === 'review'
      ? reviewPresets
      : presetGroup === 'testcase'
        ? testcasePresets
        : quickPresets;
  const activePresetField =
    presetGroup === 'review'
      ? 'review_prompt_presets'
      : presetGroup === 'testcase'
        ? 'testcase_quick_prompt_presets'
        : 'quick_prompt_presets';
  const activePresetTitle =
    presetGroup === 'review'
      ? '互审快捷指令'
      : presetGroup === 'testcase'
        ? '用例测试快捷指令'
        : '需求快捷指令';
  const activePresetDefaults =
    presetGroup === 'review'
      ? REVIEW_PROMPT_PRESETS
      : presetGroup === 'testcase'
        ? DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS
        : DEFAULT_QUICK_PROMPT_PRESETS;
  const builtInPresetBank =
    presetGroup === 'review'
      ? REVIEW_PROMPT_PRESETS
      : presetGroup === 'testcase'
        ? DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS
        : [...DEFAULT_QUICK_PROMPT_PRESETS, ...QA_WORKITEM_QUICK_PROMPT_PRESETS];
  const resolvePresetOrigin = (
    item: QuickPromptPreset
  ): 'system' | 'system_edited' | 'custom' => {
    if (item.source === 'custom') return 'custom';
    const exactBuiltIn = builtInPresetBank.some(
      (b) => b.label === item.label && b.text === item.text
    );
    if (exactBuiltIn) return 'system';
    if (item.source === 'system') return 'system_edited';
    return 'custom';
  };
  const systemPresetCount = activePresets.filter(
    (item) => resolvePresetOrigin(item) !== 'custom'
  ).length;
  const customPresetCount = activePresets.length - systemPresetCount;
  const setActivePresets = (next: QuickPromptPreset[]) => {
    if (presetGroup === 'review') setReviewPresets(next);
    else if (presetGroup === 'testcase') setTestcasePresets(next);
    else setQuickPresets(next);
  };

  const handleAppendQaTaskPresets = async () => {
    const existingLabels = new Set(quickPresets.map((p) => p.label));
    const toAdd = QA_WORKITEM_QUICK_PROMPT_PRESETS.filter((p) => !existingLabels.has(p.label));
    if (toAdd.length === 0) {
      setMsg({ type: 'ok', text: '测试常用工作项指令已全部存在，无需重复添加' });
      return;
    }
    if (quickPresets.length + toAdd.length > 20) {
      setMsg({ type: 'err', text: '快捷指令总数超出 20 条上限，请先删除部分指令后再追加' });
      return;
    }
    const prev = quickPresets.map((item) => ({ ...item }));
    const next = [...prev, ...toAdd.map((item) => ({ ...item, source: 'system' as const }))];
    setQuickPresets(next);
    const ok = await persistPresets(next, `已追加 ${toAdd.length} 条测试常用需求/验收指令`);
    if (!ok) setQuickPresets(prev);
  };

  const persistPresets = async (
    next: QuickPromptPreset[] | null,
    okText: string
  ): Promise<boolean> => {
    setSavingPresets(true);
    setMsg(null);
    try {
      await api.saveSettings({ [activePresetField]: next });
      await onSaved({ scope: 'settings' });
      setMsg({ type: 'ok', text: okText });
      return true;
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
      return false;
    } finally {
      setSavingPresets(false);
    }
  };

  const openAddPresetForm = () => {
    setEditingPresetIdx(null);
    setPresetLabel('');
    setPresetText('');
    setPresetFormOpen(true);
  };

  const openEditPresetForm = (idx: number) => {
    const item = activePresets[idx];
    if (!item) return;
    setEditingPresetIdx(idx);
    setPresetLabel(item.label);
    setPresetText(item.text);
    setPresetFormOpen(true);
  };

  const handleSavePresetForm = async () => {
    const label = presetLabel.trim();
    const text = presetText.trim();
    if (!label || !text) {
      setMsg({ type: 'err', text: '请填写快捷指令的按钮标题与提示内容' });
      return;
    }
    const prev = activePresets.map((item) => ({ ...item }));
    const next = activePresets.map((item) => ({ ...item }));
    const isEdit = editingPresetIdx !== null && editingPresetIdx >= 0 && editingPresetIdx < next.length;
    if (isEdit && editingPresetIdx !== null) {
      const existingItem = next[editingPresetIdx];
      const existingOrigin = resolvePresetOrigin(existingItem);
      const preservedSource: QuickPromptPreset['source'] =
        existingItem.source ?? (existingOrigin === 'custom' ? 'custom' : 'system');
      next[editingPresetIdx] = { label, text, source: preservedSource };
    } else {
      if (next.length >= 20) {
        setMsg({ type: 'err', text: '最多支持配置 20 条快捷指令' });
        return;
      }
      next.push({ label, text, source: 'custom' });
    }
    setActivePresets(next);
    const ok = await persistPresets(
      next,
      isEdit ? `${activePresetTitle}已更新` : `${activePresetTitle}已添加`
    );
    if (ok) {
      setPresetFormOpen(false);
      setEditingPresetIdx(null);
      setPresetLabel('');
      setPresetText('');
    } else {
      setActivePresets(prev);
    }
  };

  const handleMovePreset = async (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= activePresets.length) return;
    const prev = activePresets.map((item) => ({ ...item }));
    const next = activePresets.map((item) => ({ ...item }));
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    setPresetFormOpen(false);
    setEditingPresetIdx(null);
    setActivePresets(next);
    const ok = await persistPresets(next, `${activePresetTitle}排序已保存`);
    if (!ok) {
      setActivePresets(prev);
    }
  };

  const handleDeletePreset = async (idx: number) => {
    const prev = activePresets.map((item) => ({ ...item }));
    const next = activePresets.filter((_, i) => i !== idx);
    setPresetFormOpen(false);
    setEditingPresetIdx(null);
    setActivePresets(next);
    const ok = await persistPresets(next, `${activePresetTitle}已删除`);
    if (!ok) {
      setActivePresets(prev);
    }
  };

  const handleResetQuickPresets = async () => {
    const okConfirm = await confirmDialog({
      title: `恢复默认${activePresetTitle}`,
      message: `确认将「${activePresetTitle}」恢复为系统内置默认列表吗？`,
      confirmLabel: '恢复默认',
      tone: 'warning',
    });
    if (!okConfirm) return;
    const prev = activePresets.map((item) => ({ ...item }));
    setPresetFormOpen(false);
    setEditingPresetIdx(null);
    setActivePresets(activePresetDefaults.map((item) => ({ ...item })));
    const ok = await persistPresets(null, `已恢复默认${activePresetTitle}`);
    if (!ok) {
      setActivePresets(prev);
    }
  };

  const handleRefreshClis = async () => {
    setRefreshingClis(true);
    setMsg(null);
    try {
      const [res, catalog] = await Promise.all([
        api.refreshClis(),
        api.getModelsCatalog(true).catch(() => null),
      ]);
      setCliList(res.clis);
      if (catalog && onModelsCatalogUpdated) {
        onModelsCatalogUpdated(catalog);
      }
      await onSaved({ scope: 'settings' });
      setMsg({ type: 'ok', text: '已重新检测本机 AI CLI、全局 Skills / MCP 与模型列表' });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setRefreshingClis(false);
    }
  };

  const handleRefreshModels = async () => {
    setRefreshingModels(true);
    setMsg(null);
    try {
      const catalog = await api.getModelsCatalog(true);
      onModelsCatalogUpdated?.(catalog);
      setMsg({ type: 'ok', text: '已刷新各 CLI 的可用模型列表' });
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setRefreshingModels(false);
    }
  };

  return (
    <div
      data-codeup-overlay="true"
      className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full h-dvh sm:h-auto sm:max-w-4xl sm:max-h-[88dvh] rounded-none sm:rounded-xl border-0 sm:border border-[#E4E4E7] bg-white shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header — Clean Single-Row Title Bar + Flush Underline Tabs */}
        <div className="border-b border-[#E4E4E7] bg-white shrink-0">
          <div className="px-4 sm:px-6 pt-3 sm:pt-3.5 pb-2.5 flex items-center justify-between gap-2 sm:gap-3">
            <h2 className="text-[15px] font-semibold tracking-[-0.015em] text-[#111113] shrink-0">
              工作台设置
            </h2>
            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenUpdateModal();
                }}
                className={`inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-md border text-[11px] font-medium transition cursor-pointer ${
                  hasUpdate
                    ? 'border-[#BFDBFE] bg-[#EFF6FF] text-[#2563EB]'
                    : 'border-[#E4E4E7] bg-white text-[#52525B] hover:text-[#111113] hover:bg-[#F4F4F5]'
                }`}
                title="检查工作台新版本并支持一键原地升级"
              >
                <ArrowUpCircle className={`w-3.5 h-3.5 ${hasUpdate ? 'text-[#2563EB]' : ''}`} />
                <span className="hidden sm:inline">{hasUpdate ? '有新版本' : '检查更新'}</span>
              </button>
              <div
                className="inline-flex items-center gap-0.5 rounded-md border border-[#E4E4E7] bg-[#F4F4F5] p-0.5 text-[11px]"
                role="group"
                aria-label="外观主题"
              >
                {(
                  [
                    { id: 'light', label: '浅色', Icon: Sun },
                    { id: 'dark', label: '暗色', Icon: Moon },
                    { id: 'system', label: '自动', Icon: Monitor },
                  ] as const
                ).map(({ id, label, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onChangeThemeMode(id)}
                    title={
                      id === 'light'
                        ? '始终使用浅色模式'
                        : id === 'dark'
                          ? '始终使用暗色模式'
                          : '跟随操作系统外观自动切换'
                    }
                    className={`inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded-[4px] transition cursor-pointer ${
                      themeMode === id
                        ? 'bg-white text-[#111113] font-semibold shadow-xs'
                        : 'text-[#52525B] hover:text-[#111113]'
                    }`}
                  >
                    <Icon className="w-3 h-3" />
                    <span className="hidden sm:inline">{label}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={onClose}
                className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer transition"
                aria-label="关闭设置"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="px-4 sm:px-6 flex items-center gap-4 sm:gap-5 text-xs overflow-x-auto whitespace-nowrap no-scrollbar">
            <button
              type="button"
              onClick={() => {
                setTab('repos');
                setMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 pb-2.5 pt-0.5 border-b-2 -mb-px transition-colors cursor-pointer shrink-0 ${
                tab === 'repos'
                  ? 'border-[#18181B] text-[#111113] font-semibold'
                  : 'border-transparent text-[#71717A] hover:text-[#111113] font-medium'
              }`}
            >
              <FolderGit2 className="w-3.5 h-3.5" />
              <span>本地项目 ({repos.length})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('test-envs');
                setMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 pb-2.5 pt-0.5 border-b-2 -mb-px transition-colors cursor-pointer shrink-0 ${
                tab === 'test-envs'
                  ? 'border-[#18181B] text-[#111113] font-semibold'
                  : 'border-transparent text-[#71717A] hover:text-[#111113] font-medium'
              }`}
            >
              <FlaskConical className="w-3.5 h-3.5" />
              <span>测试环境 ({testEnvProfiles.length})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('yunxiao');
                setMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 pb-2.5 pt-0.5 border-b-2 -mb-px transition-colors cursor-pointer shrink-0 ${
                tab === 'yunxiao'
                  ? 'border-[#18181B] text-[#111113] font-semibold'
                  : 'border-transparent text-[#71717A] hover:text-[#111113] font-medium'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>云效连接</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('ai');
                setMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 pb-2.5 pt-0.5 border-b-2 -mb-px transition-colors cursor-pointer shrink-0 ${
                tab === 'ai'
                  ? 'border-[#18181B] text-[#111113] font-semibold'
                  : 'border-transparent text-[#71717A] hover:text-[#111113] font-medium'
              }`}
            >
              <Cpu className="w-3.5 h-3.5" />
              <span>AI 引擎</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('storage');
                setMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 pb-2.5 pt-0.5 border-b-2 -mb-px transition-colors cursor-pointer shrink-0 ${
                tab === 'storage'
                  ? 'border-[#18181B] text-[#111113] font-semibold'
                  : 'border-transparent text-[#71717A] hover:text-[#111113] font-medium'
              }`}
            >
              <HardDrive className="w-3.5 h-3.5" />
              <span>存储清理</span>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-4 bg-white">
          {msg && (
            <div
              className={`rounded-xl border px-4 py-2.5 text-xs font-medium ${
                msg.type === 'ok'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-700'
              }`}
            >
              {msg.text}
            </div>
          )}

          {tab === 'repos' && (() => {
            const editingRepoObj = editingRepoId ? repos.find((r) => r.id === editingRepoId) : undefined;
            const formIsNonGit = inspection
              ? inspection.valid && inspection.isGitRepo === false
              : Boolean(editingRepoObj && editingRepoObj.is_git === false);
            return (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Saved repos */}
              <div className="lg:col-span-5 space-y-2.5">
                <div className="flex items-center justify-between text-xs font-semibold text-[#52525B]">
                  <span>已绑定的本地项目 / 目录</span>
                  {editingRepoId && (
                    <button
                      type="button"
                      onClick={resetRepoForm}
                      className="text-[#0757F3] hover:text-[#052563] hover:underline text-[11px] font-medium cursor-pointer"
                    >
                      + 新增目录
                    </button>
                  )}
                </div>
                {repos.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[#CBD5E1] bg-[#F8FAFC] p-5 text-xs text-[#71717A] leading-relaxed">
                    还没有绑定本地项目目录。请在右侧填入 Git 代码仓或普通本地目录（如文档、测试脚本目录，支持添加多个）。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {repos.map((r) => (
                      <div
                        key={r.id}
                        className={`rounded-2xl border p-3.5 space-y-1 transition ${
                          editingRepoId === r.id
                            ? 'border-[#0757F3]/60 bg-[#EEF4FF]/60'
                            : 'border-[#E5E7EB] bg-white hover:border-[#CBD5E1]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <button
                              type="button"
                              onClick={() => loadRepoToForm(r)}
                              className="text-xs font-semibold text-[#171717] hover:text-[#0757F3] truncate cursor-pointer transition"
                            >
                              {r.name}
                            </button>
                            {r.is_git === false && (
                              <span className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-sky-700 text-[10px] font-medium shrink-0">
                                非 Git 目录
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleDeleteRepo(r.id)}
                            className="p-1 text-[#94A3B8] hover:text-rose-600 cursor-pointer transition"
                            title="移除配置"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <div className="text-[11px] font-mono text-[#71717A] truncate" title={r.local_path}>
                          {r.local_path}
                        </div>
                        {r.is_git === false ? (
                          <div className="text-[11px] text-[#71717A]">
                            普通本地目录 · 直连运行，跳过分支与 Worktree
                          </div>
                        ) : (
                          <>
                            <div className="text-[11px] text-[#71717A] flex items-center gap-1.5 flex-wrap">
                              <span>
                                基准分支：<span className="text-[#052563] font-mono font-medium">{r.base_branch}</span> · 前缀：
                                <span className="font-mono">{r.branch_prefix}</span>
                              </span>
                              <span className="text-[#D4D4D8]">·</span>
                              <span>
                                依赖：
                                {r.worktree_deps_mode === 'install'
                                  ? '独立安装'
                                  : r.worktree_deps_mode === 'link'
                                    ? '联接主仓库'
                                    : r.worktree_deps_mode === 'none'
                                      ? '手动处理'
                                      : '智能隔离'}
                              </span>
                            </div>
                            {(r.protected_branches?.trim() || r.release_branches?.trim()) && (
                              <div className="text-[10.5px] text-[#71717A] font-mono truncate">
                                护栏：{r.protected_branches?.trim() || DEFAULT_PROTECTED_BRANCH_SPEC}
                                {' · '}发布：{r.release_branches?.trim() || DEFAULT_RELEASE_BRANCH_SPEC}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Add/Edit repo form */}
              <div className="lg:col-span-7 rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-5 space-y-3.5">
                <div className="text-xs font-semibold text-[#171717] flex items-center gap-1.5">
                  <Plus className="w-3.5 h-3.5 text-[#0757F3]" />
                  <span>{editingRepoId ? '编辑本地项目 / 目录' : '添加本地项目或目录'}</span>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                    本地目录绝对路径（支持 Git 仓库或普通非 Git 目录）
                  </label>
                  <div className="flex flex-wrap sm:flex-nowrap gap-2">
                    <input
                      type="text"
                      value={repoPath}
                      onChange={(e) => {
                        setRepoPath(e.target.value);
                        setInspection(null);
                      }}
                      placeholder="例如：D:\work\my-project 或 D:\qa\test-workspace"
                      className={`${INPUT_CLS} flex-1 min-w-[200px] font-mono`}
                    />
                    <button
                      type="button"
                      disabled={pickingFolder}
                      onClick={() => void handlePickFolder()}
                      className="btn-jdix-secondary px-3 py-1.5 text-xs shrink-0"
                      title="打开系统文件夹选择窗口"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      <span>{pickingFolder ? '选择中...' : '选择目录'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={inspecting || !repoPath.trim()}
                      onClick={() => void handleInspectPath()}
                      className="btn-jdix-secondary px-3 py-1.5 text-xs shrink-0"
                    >
                      {inspecting ? '检测中...' : '检测目录'}
                    </button>
                  </div>
                  {inspection && (
                    <div
                      className={`mt-1.5 text-[11px] ${
                        !inspection.valid
                          ? 'text-rose-600'
                          : inspection.isGitRepo === false
                            ? 'text-sky-700'
                            : 'text-emerald-700'
                      }`}
                    >
                      {!inspection.valid
                        ? inspection.error
                        : inspection.isGitRepo === false
                          ? '已识别为普通本地目录（非 Git 仓库）· AI 将直接在此目录运行，自动跳过分支与 Worktree'
                          : `有效 Git 仓库 · 当前分支: ${inspection.currentBranch} · ${
                              inspection.hasDevelop ? '已检测到 develop 分支' : '未检测到 develop，请确认基准分支'
                            }`}
                    </div>
                  )}
                </div>

                <div className={formIsNonGit ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-2 gap-3'}>
                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">显示名称</label>
                    <input
                      type="text"
                      value={repoName}
                      onChange={(e) => setRepoName(e.target.value)}
                      placeholder={formIsNonGit ? '如：测试工作目录 / 需求文档库' : '如：前端仓 / 后端仓'}
                      className={INPUT_CLS}
                    />
                  </div>
                  {!formIsNonGit && (
                    <div>
                      <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                        基准开发分支（默认 develop）
                      </label>
                      <input
                        type="text"
                        value={baseBranch}
                        onChange={(e) => setBaseBranch(e.target.value)}
                        className={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  )}
                </div>

                <div className={formIsNonGit ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-2 gap-3'}>
                  {!formIsNonGit && (
                    <div>
                      <label className="block text-[11px] font-medium text-[#52525B] mb-1">AI 分支前缀</label>
                      <input
                        type="text"
                        value={branchPrefix}
                        onChange={(e) => setBranchPrefix(e.target.value)}
                        placeholder="ai/"
                        className={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  )}
                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                      校验命令（可选，供 AI 执行完参考）
                    </label>
                    <input
                      type="text"
                      value={checkCommand}
                      onChange={(e) => setCheckCommand(e.target.value)}
                      placeholder={formIsNonGit ? '如：pytest 或 node verify.mjs（可留空）' : '如：pnpm typecheck && pnpm build'}
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                </div>

                {!formIsNonGit && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                          受保护主干分支（禁止 AI 修改与合并）
                        </label>
                        <input
                          type="text"
                          value={protectedBranches}
                          onChange={(e) => setProtectedBranches(e.target.value)}
                          placeholder={`留空默认：${DEFAULT_PROTECTED_BRANCH_SPEC}`}
                          className={`${INPUT_CLS} font-mono`}
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                          发布分支规则（合并前二次确认）
                        </label>
                        <input
                          type="text"
                          value={releaseBranches}
                          onChange={(e) => setReleaseBranches(e.target.value)}
                          placeholder={`留空默认：${DEFAULT_RELEASE_BRANCH_SPEC}`}
                          className={`${INPUT_CLS} font-mono`}
                        />
                      </div>
                    </div>
                    <p className="-mt-2 text-[10.5px] text-[#71717A] leading-relaxed">
                      支持逗号分隔与 <code className="font-mono">*</code> 通配符（如 <code className="font-mono">prod/*, pre/*</code>）；留空走默认护栏，填 <code className="font-mono">none</code> 可针对该仓库单独关闭。
                    </p>

                    <div>
                      <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                        Worktree 依赖处理方式（node_modules）
                      </label>
                      <select
                        value={worktreeDepsMode}
                        onChange={(e) => setWorktreeDepsMode(e.target.value as WorktreeDepsMode)}
                        className={`${INPUT_CLS} cursor-pointer`}
                      >
                        <option value="auto">
                          智能隔离（推荐 · Vite / 微前端 / pnpm Monorepo 自动独立安装，其余秒级联接）
                        </option>
                        <option value="install">
                          强制独立安装（不联接主仓库，建 Worktree 后自动离线优先安装依赖）
                        </option>
                        <option value="link">
                          秒级联接主仓库 node_modules（0 秒就绪，不适合同时跑 Vite / 微前端 dev server）
                        </option>
                        <option value="none">
                          不处理（不建联接也不自动安装，保持纯净目录）
                        </option>
                      </select>
                      <p className="mt-1 text-[10.5px] text-[#71717A] leading-relaxed">
                        Vite / Module Federation 若共用目录联接会触发 Vite 路径安全拦截（404）或 .vite 缓存冲突；选「智能隔离」或「强制独立安装」将走本地硬链接缓存快速独立安装，互不干扰。
                      </p>
                    </div>
                  </>
                )}

                <div>
                  <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                    {formIsNonGit ? '目录说明 / 上下文提示（可选，每次都会发给 AI）' : '仓库编码规范/上下文提示（可选，每次都会发给 AI）'}
                  </label>
                  <textarea
                    value={extraRules}
                    onChange={(e) => setExtraRules(e.target.value)}
                    rows={2}
                    placeholder={
                      formIsNonGit
                        ? '例如：测试环境地址、常用账号说明、脚本约定等...'
                        : '例如：本项目使用 Vue3 + Element Plus + TypeScript，接口请求统一放在 src/api/...'
                    }
                    className={INPUT_CLS}
                  />
                </div>

                {!formIsNonGit && (
                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                      Codeup 仓库 ID 或路径（可选，仅在需要 API 建 MR 时填写）
                    </label>
                    <input
                      type="text"
                      value={codeupRepoId}
                      onChange={(e) => setCodeupRepoId(e.target.value)}
                      placeholder="留空即可，平时可用本地 Git 推送与合并"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-1">
                  {editingRepoId && (
                    <button
                      type="button"
                      onClick={resetRepoForm}
                      className="px-3 py-1.5 rounded-lg text-xs text-[#71717A] hover:text-[#171717] hover:bg-[#EAECEF] cursor-pointer transition"
                    >
                      取消编辑
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={saving || !repoName.trim() || !repoPath.trim()}
                    onClick={() => void handleSaveRepo()}
                    className="btn-jdix-primary px-4 py-1.5 text-xs"
                  >
                    {saving ? '保存中...' : editingRepoId ? '更新配置' : formIsNonGit ? '保存目录' : '保存仓库'}
                  </button>
                </div>
              </div>
            </div>
            );
          })()}

          {tab === 'yunxiao' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                {/* Existing Yunxiao company profiles */}
                <div className="lg:col-span-5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#171717]">
                      已配置的云效主体 ({yunxiaoProfiles.length})
                    </span>
                    <button
                      type="button"
                      onClick={resetProfileForm}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0757F3] hover:text-[#052563] cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                      <span>新增主体</span>
                    </button>
                  </div>

                  {yunxiaoProfiles.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-[#CBD5E1] bg-[#F8FAFC] p-5 text-xs text-[#71717A] leading-relaxed">
                      尚未添加云效主体连接。请在右侧新增公司主体的云效 Token（可添加多个公司主体并在顶部栏一键切换）。
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {yunxiaoProfiles.map((p) => {
                        const isEditing = editingProfileId === p.id;
                        return (
                          <div
                            key={p.id}
                            className={`rounded-2xl border p-3.5 space-y-2 transition ${
                              isEditing
                                ? 'border-[#0757F3] bg-[#EEF4FF]/60'
                                : p.is_active && !yunxiaoUseMock
                                  ? 'border-emerald-200 bg-emerald-50/40'
                                  : 'border-[#E5E7EB] bg-white hover:border-[#CBD5E1]'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => loadProfileToForm(p)}
                                className="text-left min-w-0 flex-1 cursor-pointer"
                              >
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <Building2 className="w-3.5 h-3.5 text-[#0757F3] shrink-0" />
                                  <span className="text-xs font-semibold text-[#171717] truncate">
                                    {p.name}
                                  </span>
                                  {p.is_active && !yunxiaoUseMock && (
                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-medium">
                                      <CheckCircle2 className="w-2.5 h-2.5" />
                                      当前使用
                                    </span>
                                  )}
                                </div>
                              </button>
                              <div className="flex items-center gap-1 shrink-0">
                                {(!p.is_active || yunxiaoUseMock) && (
                                  <button
                                    type="button"
                                    disabled={switchingProfileId === p.id}
                                    onClick={() => void handleActivateProfile(p.id)}
                                    className="px-2.5 py-0.5 rounded-full border border-[#DCE8FF] bg-[#EEF4FF] hover:bg-[#0757F3] text-[#052563] hover:text-white text-[10.5px] font-medium transition cursor-pointer disabled:opacity-50"
                                  >
                                    {switchingProfileId === p.id ? '切换中...' : '切换'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteProfile(p)}
                                  className="p-1 text-[#94A3B8] hover:text-rose-600 cursor-pointer transition"
                                  title="删除此云效主体"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>

                            <div className="text-[11px] font-mono text-[#71717A] truncate" title={p.domain}>
                              {p.domain}
                            </div>
                            <div className="flex items-center justify-between gap-2 text-[10.5px] text-[#71717A]">
                              <span className="font-mono">
                                {p.has_token
                                  ? `Token: ${p.token_masked}${p.token_source !== 'saved' ? ` (${p.token_source})` : ''}`
                                  : '未配置 Token'}
                              </span>
                              {p.org_id && (
                                <span className="font-mono truncate max-w-[120px]" title={`组织 ID: ${p.org_id}`}>
                                  Org: {p.org_id.slice(0, 8)}…
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Add / Edit profile form */}
                <div className="lg:col-span-7 rounded-2xl border border-[#E5E7EB] bg-[#F8FAFC] p-5 space-y-3.5">
                  <div className="text-xs font-semibold text-[#171717] flex items-center gap-1.5">
                    <Plus className="w-3.5 h-3.5 text-[#0757F3]" />
                    <span>{editingProfileId ? '编辑云效主体连接' : '新增公司 / 云效主体连接'}</span>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                      主体名称（用于顶部栏快速识别与切换）
                    </label>
                    <input
                      type="text"
                      value={profileName}
                      onChange={(e) => setProfileName(e.target.value)}
                      placeholder="例如：总部主体 / 子公司 B / 外包项目云效"
                      className={INPUT_CLS}
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                      云效 OpenAPI 接入点
                    </label>
                    <input
                      type="text"
                      value={yunxiaoDomain}
                      onChange={(e) => setYunxiaoDomain(e.target.value)}
                      placeholder="https://openapi-rdc.aliyuncs.com"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label className="block text-[11px] font-medium text-[#52525B]">
                        {editingProfileId
                          ? '更新个人访问令牌（留空则保持当前已保存的 Token）'
                          : '个人访问令牌（云效个人设置 → 个人访问令牌）'}
                      </label>
                      <a
                        href={YUNXIAO_PAT_URL}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0757F3] hover:text-[#052563] hover:underline shrink-0"
                      >
                        <span>去云效获取 Token</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="password"
                        value={yunxiaoToken}
                        onChange={(e) => setYunxiaoToken(e.target.value)}
                        placeholder={editingProfileId ? '留空保持不变，输入新 pt-... 覆盖' : 'pt-...'}
                        className={`${INPUT_CLS} flex-1 font-mono`}
                      />
                      <button
                        type="button"
                        disabled={testingProfile || (!yunxiaoToken.trim() && !editingProfileId)}
                        onClick={() => void handleTestYunxiaoProfile()}
                        className="btn-jdix-secondary px-3 py-1.5 text-xs shrink-0"
                        title="校验 Token 是否有效并自动获取组织名称"
                      >
                        {testingProfile ? '验证中...' : '测试连接'}
                      </button>
                    </div>
                    {profileTestResult && (
                      <div
                        className={`mt-1.5 text-[11px] ${
                          profileTestResult.ok ? 'text-emerald-700' : 'text-rose-600'
                        }`}
                      >
                        {profileTestResult.ok ? `✓ ${profileTestResult.text}` : profileTestResult.text}
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                      组织 ID（可选，留空将通过 Token 自动识别）
                    </label>
                    <input
                      type="text"
                      value={yunxiaoOrgId}
                      onChange={(e) => setYunxiaoOrgId(e.target.value)}
                      placeholder="自动识别（点「测试连接」也会自动填入）"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
                    {editingProfileId && (
                      <button
                        type="button"
                        onClick={resetProfileForm}
                        className="px-3 py-1.5 rounded-lg text-xs text-[#71717A] hover:text-[#171717] hover:bg-[#EAECEF] cursor-pointer transition"
                      >
                        取消编辑
                      </button>
                    )}
                    {editingProfileId && (
                      <button
                        type="button"
                        disabled={saving || !profileName.trim()}
                        onClick={() => void handleSaveYunxiaoProfile(false)}
                        className="btn-jdix-secondary px-3.5 py-1.5 text-xs"
                      >
                        仅保存修改
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={
                        saving ||
                        !profileName.trim() ||
                        (!editingProfileId && !yunxiaoToken.trim())
                      }
                      onClick={() => void handleSaveYunxiaoProfile(true)}
                      className="btn-jdix-primary px-4 py-1.5 text-xs"
                    >
                      {saving ? '保存中...' : editingProfileId ? '保存并切换使用' : '添加并切换使用'}
                    </button>
                  </div>
                </div>
              </div>

              {/* Inline Yunxiao Token Acquisition & Minimum Permission Guide */}
              <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] overflow-hidden">
                <div className="px-4 py-2.5 flex items-center justify-between gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => setTokenGuideOpen((v) => !v)}
                    className="inline-flex items-center gap-2 text-xs font-semibold text-[#111113] cursor-pointer"
                  >
                    <ShieldCheck className="w-4 h-4 text-[#52525B] shrink-0" />
                    <span>云效 Token 获取方式与推荐最小权限说明</span>
                    {tokenGuideOpen ? (
                      <ChevronUp className="w-3.5 h-3.5 text-[#71717A]" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-[#71717A]" />
                    )}
                  </button>
                  <div className="flex items-center gap-2 shrink-0">
                    <a
                      href={YUNXIAO_PAT_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[#111113] text-[11px] font-medium transition"
                    >
                      <span>打开云效令牌页</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenHelp('yunxiao');
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[#2563EB] text-[11px] font-medium transition cursor-pointer"
                    >
                      <BookOpen className="w-3 h-3" />
                      <span>完整使用说明</span>
                    </button>
                  </div>
                </div>

                {tokenGuideOpen && (
                  <div className="px-4 pb-3.5 pt-2 border-t border-[#E4E4E7] grid grid-cols-1 md:grid-cols-12 gap-3.5 text-[11.5px] leading-relaxed">
                    <div className="md:col-span-5 space-y-1.5">
                      <div className="font-semibold text-[#111113]">1. 获取路径</div>
                      <ol className="list-decimal pl-4 space-y-1 text-[#3F3F46]">
                        <li>
                          登录云效，右上角<strong>头像 → 个人设置 → 个人访问令牌</strong>（或点上方按钮直达）。
                        </li>
                        <li>
                          点击<strong>新建令牌</strong>，按右侧勾选权限并设置过期时间，<strong>立即复制 <code className="font-mono text-[#111113]">pt-...</code></strong>（仅显示一次）。
                        </li>
                        <li>
                          粘贴至上方输入框后点<strong>测试连接</strong>，会自动校验并识别组织 ID。
                        </li>
                      </ol>
                    </div>

                    <div className="md:col-span-7 space-y-1.5">
                      <div className="font-semibold text-[#111113]">
                        2. 推荐最小权限（基础仅 2 项读写，测试 / 关联缺陷 / MR 按需加选）
                      </div>
                      <div className="space-y-1.5 text-[#3F3F46]">
                        <div className="flex items-start gap-2">
                          <span className="px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-semibold shrink-0 mt-0.5">
                            读写
                          </span>
                          <span>
                            <strong>项目协作：</strong>
                            <strong className="text-[#111113]">工作项</strong>（拉取详情、切换状态与一键提缺陷）、
                            <strong className="text-[#111113]">工作项评论</strong>（读取与回写评论）
                          </span>
                        </div>
                        <div className="flex items-start gap-2">
                          <span className="px-1.5 py-0.5 rounded bg-[#EFF6FF] border border-[#BFDBFE] text-[#2563EB] text-[10px] font-semibold shrink-0 mt-0.5">
                            只读
                          </span>
                          <span>
                            <strong>组织管理</strong>（组织/用户成员信息）+ <strong>项目协作</strong>（项目、项目成员、迭代、工作项类型、工作流、附件、文件）
                          </span>
                        </div>
                        <div className="flex items-start gap-2">
                          <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[#52525B] text-[10px] font-semibold shrink-0 mt-0.5">
                            按需
                          </span>
                          <span>
                            <strong>测试管理（Testhub · 只读）</strong>：测试用例库/用例目录/测试用例（QA 用例实测必选）；
                            <strong>项目协作 → 工作项相关项（读写）</strong>：提缺陷关联已有 Bug/需求必选；
                            <strong>代码管理 → 合并请求（读写）</strong>：仅工作台建 MR 时需要。
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Footer tip & Offline Mock toggle */}
              <div className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap text-[11px] text-[#71717A]">
                <span>
                  每个主体独立记住各自上次选择的项目与迭代；也可通过环境变量 <code className="px-1 py-0.5 rounded bg-[#EEF4FF] text-[#052563]">YUNXIAO_TOKEN</code> 注入默认令牌。
                </span>
                <label className="inline-flex items-center gap-1.5 text-xs text-[#3F3F46] cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={yunxiaoUseMock}
                    onChange={(e) => void handleToggleMockMode(e.target.checked)}
                    className="accent-[#0757F3]"
                  />
                  <span>离线演示模式</span>
                </label>
              </div>
            </div>
          )}

          {tab === 'ai' && (
            <div className="space-y-5">
              {/* Detected CLIs */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#171717]">本机 Coding CLI 检测</span>
                  <button
                    type="button"
                    disabled={refreshingClis}
                    onClick={() => void handleRefreshClis()}
                    className="inline-flex items-center gap-1 text-xs text-[#0757F3] hover:text-[#052563] hover:underline font-medium cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${refreshingClis ? 'animate-spin' : ''}`} />
                    <span>{refreshingClis ? '检测中...' : '重新检测'}</span>
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
                  {cliList.map((c) => {
                    const isFocused = capPanelOpen && c.id === selectedCapCli;
                    const skillCount = c.capabilities?.skills.length ?? 0;
                    const pluginCount = c.capabilities?.plugins.length ?? 0;
                    const mcpCount = c.capabilities?.mcps.length ?? 0;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => {
                          if (capPanelOpen && selectedCapCli === c.id) {
                            setCapPanelOpen(false);
                          } else {
                            setSelectedCapCli(c.id);
                            setCapPanelOpen(true);
                          }
                        }}
                        className={`text-left rounded-2xl border p-3.5 flex flex-col justify-between gap-2.5 transition cursor-pointer ${
                          c.available
                            ? isFocused
                              ? 'border-[#0757F3]/60 bg-emerald-50/45'
                              : 'border-emerald-200 bg-emerald-50/45 hover:border-emerald-300'
                            : isFocused
                              ? 'border-[#0757F3]/60 bg-[#F8FAFC]'
                              : 'border-[#E5E7EB] bg-[#F8FAFC] opacity-80 hover:opacity-100'
                        }`}
                      >
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[#171717] truncate">
                              {c.name}
                            </span>
                            {c.available ? (
                              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                            ) : (
                              <XCircle className="w-4 h-4 text-[#94A3B8] shrink-0" />
                            )}
                          </div>
                          <div className="text-[11px] font-mono text-[#3F3F46]">
                            {c.available ? c.version : '未安装'}
                          </div>
                          <div className="text-[11px] text-[#71717A] leading-relaxed">{c.hint}</div>
                        </div>

                        <div className="pt-2 border-t border-[#E4E4E7] flex items-center justify-between gap-1.5 text-[10.5px]">
                          <div className="flex items-center gap-1.5 text-[#52525B] font-mono min-w-0 truncate">
                            <span>Skill {skillCount}</span>
                            <span className="text-[#CBD5E1]">·</span>
                            <span>插件 {pluginCount}</span>
                            <span className="text-[#CBD5E1]">·</span>
                            <span>MCP {mcpCount}</span>
                          </div>
                          <span
                            className={`text-[10px] font-medium shrink-0 ${
                              isFocused ? 'text-[#0757F3]' : 'text-[#71717A]'
                            }`}
                          >
                            {isFocused ? '收起' : '查看'}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Read-only Global Skills & MCP Inspector */}
              <CliCapabilitiesPanel
                clis={cliList}
                selectedCliId={selectedCapCli}
                expanded={capPanelOpen}
                onToggleExpanded={() => setCapPanelOpen((v) => !v)}
                onSelectCli={setSelectedCapCli}
              />

              {/* Engine defaults */}
              <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <div className="text-xs font-semibold text-[#111113]">CLI 默认参数</div>
                    <span className="text-[11px] text-[#71717A]">
                      仅作用于工作台内默认启动项，不改动本机 CLI 配置文件
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={refreshingModels}
                    onClick={() => void handleRefreshModels()}
                    className="inline-flex items-center gap-1 text-[11px] text-[#0757F3] hover:text-[#052563] hover:underline font-medium cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${refreshingModels ? 'animate-spin' : ''}`} />
                    <span>{refreshingModels ? '刷新中...' : '刷新模型列表'}</span>
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">默认执行引擎</label>
                    <select
                      value={defaultRunner}
                      onChange={(e) => setDefaultRunner(e.target.value as RunnerType)}
                      className={INPUT_CLS}
                    >
                      {(cliList.length > 0
                        ? cliList
                        : ([
                            { id: 'agy', name: 'Antigravity CLI (agy)', available: true },
                            { id: 'codex', name: 'Codex CLI', available: true },
                            { id: 'claude', name: 'Claude Code CLI', available: true },
                            { id: 'pi', name: 'Pi CLI', available: true },
                          ] as Array<{ id: RunnerType; name: string; available: boolean }>)
                      ).map((c) => {
                        const anyAvailable = cliList.some((x) => x.available);
                        const disabled = anyAvailable && !c.available && c.id !== defaultRunner;
                        return (
                          <option key={c.id} value={c.id} disabled={disabled}>
                            {c.name}
                            {c.available ? '' : '（未安装）'}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                      默认编码权限模式（Plan 模式始终强制只读）
                    </label>
                    <select
                      value={defaultPermMode}
                      onChange={(e) => setDefaultPermMode(e.target.value as PermissionMode)}
                      className={`${INPUT_CLS} pr-6`}
                    >
                      <option value="workspace">
                        默认读写（Codex 帮我批准 / Claude 工作区自动 / AGY Turbo / Pi 默认）
                      </option>
                      <option value="full">
                        完全放行（Codex / Claude Skip Perms；AGY 与 Pi 同默认）
                      </option>
                      <option value="readonly">
                        严格只读（禁止文件写入，仅只读分析）
                      </option>
                    </select>
                  </div>
                  <RunnerModelField
                    label="Antigravity (agy) 默认模型"
                    value={agyModel}
                    onChange={setAgyModel}
                    customOpen={customModelOpen.agy}
                    onToggleCustom={(isOpen) =>
                      setCustomModelOpen((prev) => ({ ...prev, agy: isOpen }))
                    }
                    options={modelsCatalog?.models.agy || []}
                    defaultModelId={modelsCatalog?.defaults.agy || ''}
                    available={Boolean(cliList.find((c) => c.id === 'agy')?.available)}
                    placeholder="输入自定义 AGY 模型 ID"
                  />
                  <RunnerModelField
                    label="Codex 默认模型"
                    value={codexModel}
                    onChange={setCodexModel}
                    customOpen={customModelOpen.codex}
                    onToggleCustom={(isOpen) =>
                      setCustomModelOpen((prev) => ({ ...prev, codex: isOpen }))
                    }
                    options={modelsCatalog?.models.codex || []}
                    defaultModelId={modelsCatalog?.defaults.codex || ''}
                    available={Boolean(cliList.find((c) => c.id === 'codex')?.available)}
                    placeholder="输入自定义 Codex 模型 ID"
                  />
                  <RunnerModelField
                    label="Claude Code 默认模型"
                    value={claudeModel}
                    onChange={setClaudeModel}
                    customOpen={customModelOpen.claude}
                    onToggleCustom={(isOpen) =>
                      setCustomModelOpen((prev) => ({ ...prev, claude: isOpen }))
                    }
                    options={modelsCatalog?.models.claude || []}
                    defaultModelId={modelsCatalog?.defaults.claude || ''}
                    available={Boolean(cliList.find((c) => c.id === 'claude')?.available)}
                    placeholder="如 sonnet / opus / haiku 或 Bedrock / 代理完整模型 ID"
                  />
                  <RunnerModelField
                    label="Pi 默认模型"
                    value={piModel}
                    onChange={setPiModel}
                    customOpen={customModelOpen.pi}
                    onToggleCustom={(isOpen) =>
                      setCustomModelOpen((prev) => ({ ...prev, pi: isOpen }))
                    }
                    options={modelsCatalog?.models.pi || []}
                    defaultModelId={modelsCatalog?.defaults.pi || ''}
                    available={Boolean(cliList.find((c) => c.id === 'pi')?.available)}
                    placeholder="格式：provider/model"
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveAi()}
                  className="btn-jdix-primary px-4 py-1.5 text-xs"
                >
                  {saving ? '保存中...' : '保存 AI 配置'}
                </button>
              </div>

              {/* Configurable & reorderable Quick Prompt Presets (Task & Cross-Review) */}
              <div
                ref={presetSectionRef}
                className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-[#52525B]" />
                      <span className="text-xs font-semibold text-[#111113]">快捷指令管理</span>
                    </div>
                    <div className="inline-flex items-center rounded-lg border border-[#E4E4E7] bg-white p-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setPresetGroup('task');
                          setPresetFormOpen(false);
                          setEditingPresetIdx(null);
                        }}
                        className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition cursor-pointer ${
                          presetGroup === 'task'
                            ? 'bg-[#18181B] text-white'
                            : 'text-[#52525B] hover:text-[#111113]'
                        }`}
                      >
                        01 需求补充 ({quickPresets.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setPresetGroup('testcase');
                          setPresetFormOpen(false);
                          setEditingPresetIdx(null);
                        }}
                        className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition cursor-pointer ${
                          presetGroup === 'testcase'
                            ? 'bg-[#18181B] text-white'
                            : 'text-[#52525B] hover:text-[#111113]'
                        }`}
                      >
                        01 用例测试 ({testcasePresets.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setPresetGroup('review');
                          setPresetFormOpen(false);
                          setEditingPresetIdx(null);
                        }}
                        className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition cursor-pointer ${
                          presetGroup === 'review'
                            ? 'bg-[#18181B] text-white'
                            : 'text-[#52525B] hover:text-[#111113]'
                        }`}
                      >
                        03 互审 / 修复 ({reviewPresets.length})
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {presetGroup === 'task' && (
                      <button
                        type="button"
                        disabled={savingPresets}
                        onClick={() => void handleAppendQaTaskPresets()}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-sky-200 bg-sky-50 hover:bg-sky-100 text-[11px] font-medium text-sky-800 cursor-pointer disabled:opacity-45 transition"
                        title="往需求补充指令中一键追加测试常用的「生成用例」「Bug 实测验收」指令"
                      >
                        <FlaskConical className="w-3 h-3" />
                        <span>追加测试指令</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={savingPresets}
                      onClick={() => void handleResetQuickPresets()}
                      className="inline-flex items-center gap-1 text-[11px] text-[#71717A] hover:text-[#111113] cursor-pointer disabled:opacity-45 transition"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>恢复默认</span>
                    </button>
                    <button
                      type="button"
                      disabled={savingPresets || activePresets.length >= 20}
                      onClick={openAddPresetForm}
                      className="btn-jdix-secondary px-2.5 py-1 text-[11px] disabled:opacity-45"
                    >
                      <Plus className="w-3 h-3" />
                      <span>新增指令</span>
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 flex-wrap -mt-1">
                  <p className="text-[11px] text-[#71717A]">
                    {presetGroup === 'review'
                      ? '在「03 审阅与交付」的双 AI 互审 / 修复补充 Prompt 中一键注入（最高优先级），支持自由增删、修改与上下调整顺序（即时保存，上限 20 条）。'
                      : presetGroup === 'testcase'
                        ? '在云效「测试用例库 → 01 用例与补充」中一键注入测试常用要求，支持自由增删、修改与排序（即时保存，上限 20 条）。'
                        : '在「01 需求与补充」的人工补充要求中一键注入，支持自由增删、修改与上下调整顺序（即时保存，上限 20 条）。'}
                  </p>
                  {activePresets.length > 0 && (
                    <div className="flex items-center gap-1.5 text-[10.5px] shrink-0">
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[#52525B]">
                        系统自带 {systemPresetCount}
                      </span>
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#EFF6FF] border border-[#BFDBFE] text-[#2563EB]">
                        自定义 {customPresetCount}
                      </span>
                    </div>
                  )}
                </div>

                {presetFormOpen && (
                  <div className="rounded-lg border border-[#D4D4D8] bg-white p-3 space-y-2.5">
                    <div>
                      <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                        按钮标题（最多 40 字）
                      </label>
                      <input
                        type="text"
                        maxLength={40}
                        value={presetLabel}
                        onChange={(e) => setPresetLabel(e.target.value)}
                        placeholder={
                          presetGroup === 'review'
                            ? '如：禁止过度防御 / 重点核对鉴权与越权'
                            : '如：接口变更同步更新单测 / 浏览器测试复用调试端口'
                        }
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                        注入给 AI 的提示正文
                      </label>
                      <textarea
                        rows={2}
                        maxLength={1000}
                        value={presetText}
                        onChange={(e) => setPresetText(e.target.value)}
                        placeholder={
                          presetGroup === 'review'
                            ? '点击后追加到「互审 / 修复补充 Prompt」的具体要求...'
                            : '点击后追加到「人工补充要求」的具体指令内容...'
                        }
                        className={INPUT_CLS}
                      />
                    </div>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setPresetFormOpen(false);
                          setEditingPresetIdx(null);
                        }}
                        className="px-2.5 py-1 rounded-md text-[11px] text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] cursor-pointer transition"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={savingPresets || !presetLabel.trim() || !presetText.trim()}
                        onClick={() => void handleSavePresetForm()}
                        className="btn-jdix-primary px-3 py-1 text-[11px]"
                      >
                        {editingPresetIdx !== null ? '保存修改' : '确认添加'}
                      </button>
                    </div>
                  </div>
                )}

                {activePresets.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[#D4D4D8] bg-white px-3.5 py-4 text-center text-[11.5px] text-[#71717A]">
                    当前无{activePresetTitle}，点击上方「新增指令」或「恢复默认」。
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {activePresets.map((item, idx) => {
                      const origin = resolvePresetOrigin(item);
                      return (
                        <div
                          key={`${presetGroup}-${item.label}-${idx}`}
                          data-testid={`quick-preset-row-${idx}`}
                          className="rounded-lg border border-[#E4E4E7] bg-white px-3 py-2 flex items-center gap-2.5"
                        >
                          <span className="text-[10.5px] font-mono text-[#A1A1AA] w-4 text-right shrink-0">
                            {idx + 1}.
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-xs font-medium text-[#111113] truncate">
                                {item.label}
                              </span>
                              {origin === 'system' ? (
                                <span
                                  data-testid={`preset-origin-badge-${idx}`}
                                  className="px-1.5 py-0.25 rounded bg-[#F4F4F5] border border-[#E4E4E7] text-[10px] font-medium text-[#52525B] shrink-0"
                                  title="平台内置默认指令"
                                >
                                  系统自带
                                </span>
                              ) : origin === 'system_edited' ? (
                                <span
                                  data-testid={`preset-origin-badge-${idx}`}
                                  className="px-1.5 py-0.25 rounded bg-amber-50 border border-amber-200 text-[10px] font-medium text-amber-700 shrink-0"
                                  title="基于平台内置指令修改过内容"
                                >
                                  系统自带 · 已改
                                </span>
                              ) : (
                                <span
                                  data-testid={`preset-origin-badge-${idx}`}
                                  className="px-1.5 py-0.25 rounded bg-[#EFF6FF] border border-[#BFDBFE] text-[10px] font-medium text-[#2563EB] shrink-0"
                                  title="用户手动添加的自定义指令"
                                >
                                  自定义
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-[#71717A] truncate mt-0.5" title={item.text}>
                              {item.text}
                            </div>
                          </div>
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            disabled={savingPresets || idx === 0}
                            onClick={() => void handleMovePreset(idx, -1)}
                            className="p-1 rounded text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed transition"
                            title="上移"
                          >
                            <ChevronUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={savingPresets || idx === activePresets.length - 1}
                            onClick={() => void handleMovePreset(idx, 1)}
                            className="p-1 rounded text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed transition"
                            title="下移"
                          >
                            <ChevronDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={savingPresets}
                            onClick={() => openEditPresetForm(idx)}
                            className="p-1 rounded text-[#71717A] hover:text-[#0757F3] hover:bg-[#EEF4FF] disabled:opacity-30 cursor-pointer transition"
                            title="编辑"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            disabled={savingPresets}
                            onClick={() => void handleDeletePreset(idx)}
                            className="p-1 rounded text-[#94A3B8] hover:text-rose-600 hover:bg-rose-50 disabled:opacity-30 cursor-pointer transition"
                            title="删除"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'test-envs' && (
            <TestEnvSettingsTab
              profiles={testEnvProfiles}
              onProfilesChange={(next) => {
                onTestEnvProfilesChange?.(next);
              }}
            />
          )}

          {tab === 'storage' && <StorageCleanupTab onCleaned={onStorageCleaned || onSaved} />}
        </div>
      </div>
    </div>
  );
}
