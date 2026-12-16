import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowRight,
  Compass,
  FlaskConical,
  FolderGit2,
  Play,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import { PermissionSelect } from './PermissionSelect';
import {
  SCRATCH_REPO_ID,
  type CliInfo,
  type ModelOption,
  type PermissionMode,
  type RepoRecord,
  type RunMode,
  type RunnerModelsCatalog,
  type RunnerType,
  type RunRecord,
  type WorkspaceMode,
} from '../types';

export interface LaunchConfigProps {
  isTestcase?: boolean;
  repos: RepoRecord[];
  selectedRepoId: string;
  selectedRepoObj?: RepoRecord;
  selectedWorkspaceMode: WorkspaceMode;
  baseBranchOverride: string;
  clis: CliInfo[];
  selectedRunner: RunnerType;
  selectedModel: string;
  selectedEffort: string;
  selectedPermission: PermissionMode;
  modelsCatalog: RunnerModelsCatalog | null;
  selectedRunnerModels: ModelOption[];
  selectedRunnerEfforts: string[];
  effectiveDefaultEffort: string;
  launching: boolean;
  launchDisabled: boolean;
  onChangeRepo: (repoId: string) => void;
  onChangeWorkspaceMode: (mode: WorkspaceMode) => void;
  onChangeBaseBranch: (branch: string) => void;
  onBlurBaseBranch: () => void;
  onChangeRunner: (runner: RunnerType) => void;
  onChangeModel: (model: string) => void;
  onChangeEffort: (effort: string) => void;
  onChangePermission: (perm: PermissionMode) => void;
  onOpenRepoSettings: () => void;
  onLaunch: (mode: RunMode) => void;
}

export interface StepOneLaunchBarProps extends LaunchConfigProps {
  activeRun: RunRecord | null;
  hasPendingContextSync: boolean;
  hasPendingYunxiaoSync?: boolean;
  pendingYunxiaoSyncSummary?: string;
  onReturnToActiveRun: () => void;
  onOpenNewRunModal: () => void;
}

const DECK_FIELD_CLS =
  'w-full h-8 rounded-md px-2.5 text-[12px] wb-input cursor-pointer disabled:opacity-50';

/**
 * Vertical Launch Configuration & Active Session Card for the 356px Right Command Deck in View 01.
 */
export function StepOneCommandBody(props: StepOneLaunchBarProps) {
  const {
    isTestcase = false,
    activeRun,
    hasPendingContextSync,
    hasPendingYunxiaoSync = false,
    pendingYunxiaoSyncSummary = '',
    repos,
    selectedRepoId,
    selectedRepoObj,
    selectedWorkspaceMode,
    baseBranchOverride,
    clis,
    selectedRunner,
    selectedModel,
    selectedEffort,
    selectedPermission,
    modelsCatalog,
    selectedRunnerModels,
    selectedRunnerEfforts,
    effectiveDefaultEffort,
    launching,
    onChangeRepo,
    onChangeWorkspaceMode,
    onChangeBaseBranch,
    onBlurBaseBranch,
    onChangeRunner,
    onChangeModel,
    onChangeEffort,
    onChangePermission,
    onOpenRepoSettings,
  } = props;

  if (activeRun) {
    const runModel = activeRun.actual_model || activeRun.model || activeRun.runner.toUpperCase();
    const isScratchRun = activeRun.repo_id === SCRATCH_REPO_ID;
    const activeRunRepo = isScratchRun ? undefined : repos.find((r) => r.id === activeRun.repo_id);
    const isActiveRunning = activeRun.status === 'running' || activeRun.status === 'queued';

    return (
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span
            className="text-[12px] font-semibold tracking-tight"
            style={{ color: 'var(--ink-primary)' }}
          >
            {isActiveRunning ? '当前运行中会话' : '当前最新会话'}
          </span>
          <span
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-medium"
            style={
              isActiveRunning
                ? { backgroundColor: 'var(--running-soft)', color: 'var(--running)' }
                : activeRun.status === 'failed'
                  ? { backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }
                  : activeRun.status === 'aborted'
                    ? { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
                    : { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
            }
          >
            {isActiveRunning && (
              <span
                className="w-1.5 h-1.5 rounded-full animate-pulse"
                style={{ backgroundColor: 'var(--running)' }}
              />
            )}
            <span>
              {isActiveRunning
                ? '执行中'
                : activeRun.status === 'failed'
                  ? '执行异常'
                  : activeRun.status === 'aborted'
                    ? '已中止'
                    : activeRun.status === 'completed'
                      ? '已完成'
                      : isTestcase
                        ? '报告待看'
                        : activeRun.mode === 'plan'
                          ? '方案待确认'
                          : '待验收'}
            </span>
          </span>
        </div>

        <div
          className="rounded-lg p-3 space-y-2 text-[12px]"
          style={{
            backgroundColor: 'var(--surface-editor)',
            border: '1px solid var(--line)',
          }}
        >
          <div className="flex items-center gap-1.5 flex-wrap">
            {isScratchRun ? (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium"
                style={{ backgroundColor: 'var(--running-soft)', color: 'var(--running)' }}
                title={activeRun.worktree_path || '独立测试沙盒'}
              >
                <FlaskConical className="w-3 h-3 shrink-0" />
                <span>独立测试沙盒</span>
              </span>
            ) : activeRunRepo?.name ? (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium"
                style={{ backgroundColor: 'var(--surface-subtle)', color: 'var(--ink-primary)' }}
                title={activeRunRepo.local_path}
              >
                <FolderGit2 className="w-3 h-3 shrink-0" style={{ color: 'var(--ink-muted)' }} />
                <span className="truncate max-w-[160px]">{activeRunRepo.name}</span>
              </span>
            ) : null}
            <span
              className="font-mono font-medium truncate"
              style={{ color: 'var(--ink-primary)' }}
            >
              {activeRun.runner.toUpperCase()} / {runModel}
            </span>
          </div>

          {activeRun.branch_name && (
            <div
              className="font-mono text-[11.5px] truncate"
              style={{ color: 'var(--ink-secondary)' }}
              title={activeRun.branch_name}
            >
              分支：{activeRun.branch_name}
            </div>
          )}

          {(hasPendingContextSync || hasPendingYunxiaoSync) && (
            <div className="space-y-1.5 pt-1">
              {hasPendingYunxiaoSync && (
                <div
                  className="flex items-start gap-1.5 px-2 py-1.5 rounded-md text-[11px] font-medium"
                  style={{
                    backgroundColor: 'var(--running-soft)',
                    border: '1px solid var(--running-border)',
                    color: 'var(--running)',
                  }}
                >
                  <Sparkles className="w-3 h-3 shrink-0 mt-0.5" />
                  <span>
                    云效原单有新更新{pendingYunxiaoSyncSummary ? `（${pendingYunxiaoSyncSummary}）` : ''}，回到会话追问时自动同步
                  </span>
                </div>
              )}
              {hasPendingContextSync && (
                <div
                  className="flex items-start gap-1.5 px-2 py-1.5 rounded-md text-[11px] font-medium"
                  style={{
                    backgroundColor: 'var(--warning-soft)',
                    border: '1px solid var(--warning-border)',
                    color: 'var(--warning)',
                  }}
                >
                  <Sparkles className="w-3 h-3 shrink-0 mt-0.5" />
                  <span>上方补充说明或附件已更新，下次追问/互审时自动同步给 AI</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  const isScratch = isTestcase && (!selectedRepoId || selectedRepoId === SCRATCH_REPO_ID);
  const isNonGit = isScratch || Boolean(selectedRepoObj && selectedRepoObj.is_git === false);

  return (
    <div className="space-y-3">
      <div
        className="text-[12px] font-semibold tracking-tight"
        style={{ color: 'var(--ink-primary)' }}
      >
        执行环境与 AI 引擎
      </div>

      <fieldset disabled={launching} className="space-y-2.5 text-[12px] min-w-0 disabled:opacity-65">
        {/* Repo / Workspace */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            工作目录
          </span>
          {!isTestcase && repos.length === 0 ? (
            <button
              type="button"
              onClick={onOpenRepoSettings}
              className="h-8 px-2.5 rounded-md text-left text-[12px] font-medium cursor-pointer transition"
              style={{
                backgroundColor: 'var(--warning-soft)',
                border: '1px solid var(--warning-border)',
                color: 'var(--warning)',
              }}
            >
              + 绑定本地项目 / 目录 →
            </button>
          ) : (
            <select
              value={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
              onChange={(e) => onChangeRepo(e.target.value)}
              className={DECK_FIELD_CLS}
              title={
                isTestcase
                  ? '可免绑仓库直接测试，或选择本地项目/非 Git 目录'
                  : '该任务绑定的本地项目/目录（自动记忆）'
              }
            >
              {isTestcase && <option value={SCRATCH_REPO_ID}>免绑仓库（独立沙盒）</option>}
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                  {r.is_git === false ? ' [非Git]' : ''}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Workspace Isolation Mode & Base Branch */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            工作模式
          </span>
          {isNonGit ? (
            <div
              className="h-8 px-2.5 rounded-md inline-flex items-center gap-1.5 text-[11.5px] font-medium"
              style={{
                backgroundColor: 'var(--running-soft)',
                border: '1px solid var(--running-border)',
                color: 'var(--running)',
              }}
              title={
                isScratch
                  ? '独立测试工作区：无需绑定 Git 仓库，AI 可直接调浏览器/接口并保存截图'
                  : `非 Git 普通本地目录：直接工作在 ${selectedRepoObj?.local_path || '该目录'}`
              }
            >
              <FlaskConical className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{isScratch ? '独立测试沙盒（免 Git）' : '普通目录直连'}</span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <select
                value={selectedWorkspaceMode}
                onChange={(e) => onChangeWorkspaceMode(e.target.value as WorkspaceMode)}
                className="flex-1 min-w-0 h-8 rounded-md px-2 text-[12px] font-medium cursor-pointer wb-input"
                style={
                  selectedWorkspaceMode === 'direct'
                    ? {
                        backgroundColor: 'var(--warning-soft)',
                        borderColor: 'var(--warning-border)',
                        color: 'var(--warning)',
                      }
                    : undefined
                }
              >
                <option value="worktree">隔离 Worktree</option>
                <option value="direct">主目录直连</option>
              </select>
              {selectedWorkspaceMode === 'worktree' ? (
                <input
                  type="text"
                  value={baseBranchOverride}
                  onChange={(e) => onChangeBaseBranch(e.target.value)}
                  onBlur={onBlurBaseBranch}
                  className="w-[82px] h-8 rounded-md px-2 font-mono text-[11.5px] wb-input shrink-0"
                  placeholder="develop"
                  title="从该基准分支创建独立 Worktree"
                />
              ) : (
                <span
                  className="h-8 px-2 rounded-md inline-flex items-center font-mono text-[11px] font-semibold max-w-[92px] truncate shrink-0"
                  style={{
                    backgroundColor: 'var(--warning-soft)',
                    border: '1px solid var(--warning-border)',
                    color: 'var(--warning)',
                  }}
                  title={`直接工作在主目录当前分支：${selectedRepoObj?.inspection?.currentBranch || '当前分支'}`}
                >
                  {selectedRepoObj?.inspection?.currentBranch || '当前分支'}
                </span>
              )}
            </div>
          )}
        </div>

        {/* AI Runner */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            AI 引擎
          </span>
          <select
            value={selectedRunner}
            onChange={(e) => onChangeRunner(e.target.value as RunnerType)}
            className={DECK_FIELD_CLS}
          >
            {clis.map((c) => (
              <option key={c.id} value={c.id} disabled={!c.available}>
                {c.available ? '● ' : '○ '}
                {SHORT_RUNNER_LABEL[c.id] || c.name}
                {c.available ? '' : ' (未安装)'}
              </option>
            ))}
          </select>
        </div>

        {/* Model */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            执行模型
          </span>
          <select
            value={selectedModel}
            onChange={(e) => onChangeModel(e.target.value)}
            className={`${DECK_FIELD_CLS} font-mono text-[11.5px]`}
          >
            <option value="">
              默认
              {modelsCatalog?.defaults?.[selectedRunner]
                ? ` (${modelsCatalog.defaults[selectedRunner]})`
                : ''}
            </option>
            {selectedRunnerModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
            {selectedModel && !selectedRunnerModels.some((m) => m.id === selectedModel) && (
              <option value={selectedModel}>{selectedModel} (自定义)</option>
            )}
          </select>
        </div>

        {/* Thinking Effort */}
        {selectedRunnerEfforts.length > 0 && (
          <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
            <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
              思考档位
            </span>
            <select
              value={selectedEffort}
              onChange={(e) => onChangeEffort(e.target.value)}
              className={DECK_FIELD_CLS}
            >
              <option value="">
                最高{effectiveDefaultEffort ? ` (${effectiveDefaultEffort})` : ''}
              </option>
              {selectedRunnerEfforts.map((ef) => (
                <option key={ef} value={ef}>
                  {ef}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Execution Permission */}
        <div className="grid grid-cols-[68px_minmax(0,1fr)] items-center gap-2">
          <span className="text-[12px]" style={{ color: 'var(--ink-secondary)' }}>
            执行权限
          </span>
          <div className="min-w-0">
            <PermissionSelect
              runner={selectedRunner}
              value={selectedPermission}
              onChange={onChangePermission}
              size="sm"
              popoverDirection="up"
              popoverAlign="right"
            />
          </div>
        </div>
      </fieldset>
    </div>
  );
}

/**
 * Fixed Bottom CTA Footer for the 356px Right Command Deck in View 01.
 */
export function StepOneCommandFooter(props: StepOneLaunchBarProps) {
  const {
    isTestcase = false,
    activeRun,
    launching,
    launchDisabled,
    onReturnToActiveRun,
    onOpenNewRunModal,
    onLaunch,
  } = props;

  if (activeRun) {
    return (
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenNewRunModal}
          className="btn-secondary flex-1 h-[34px] px-3 text-[12.5px] whitespace-nowrap shrink-0"
          title="另起一个全新上下文或新分支的会话（不影响当前会话）"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          <span>新开会话</span>
        </button>
        <button
          type="button"
          onClick={onReturnToActiveRun}
          className="btn-primary flex-1 h-[34px] px-3 text-[12.5px] whitespace-nowrap shrink-0"
        >
          <span>返回会话</span>
          <ArrowRight className="w-3.5 h-3.5 shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        disabled={launchDisabled}
        onClick={() => onLaunch('plan')}
        className="btn-secondary flex-1 h-[34px] px-3 text-[12.5px] whitespace-nowrap shrink-0"
        title={
          isTestcase
            ? '仅只读分析用例前置条件、步骤与检查点，不执行实测'
            : '只读分析代码并输出改造方案，不会修改任何文件'
        }
      >
        <Compass className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ink-muted)' }} />
        <span>{launching ? '启动中...' : isTestcase ? '仅分析用例' : '只读出方案'}</span>
      </button>
      <button
        type="button"
        disabled={launchDisabled}
        onClick={() => onLaunch('execute')}
        className="btn-primary flex-1 h-[34px] px-3 text-[12.5px] whitespace-nowrap shrink-0"
        title={
          isTestcase
            ? '让 AI 按前置条件与测试步骤执行实际验证并输出测试报告与截图'
            : '立即让 AI 编写代码并自动执行校验'
        }
      >
        <Play className="w-3 h-3 fill-current shrink-0" />
        <span>{isTestcase ? '开始 AI 测试' : '开始编码'}</span>
      </button>
    </div>
  );
}

const SHORT_RUNNER_LABEL: Record<RunnerType, string> = {
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude Code',
  pi: 'Pi CLI',
};

const MODAL_FIELD_CLS =
  'w-full bg-white border border-[#E4E4E7] rounded-md px-2.5 py-1.5 text-xs text-[#111113] focus:outline-none focus:border-[#18181B] transition';

interface NewRunModalProps extends LaunchConfigProps {
  open: boolean;
  taskLabel: string;
  onClose: () => void;
}

export function NewRunModal(props: NewRunModalProps) {
  const {
    isTestcase = false,
    open,
    taskLabel,
    onClose,
    repos,
    selectedRepoId,
    selectedRepoObj,
    selectedWorkspaceMode,
    baseBranchOverride,
    clis,
    selectedRunner,
    selectedModel,
    selectedEffort,
    selectedPermission,
    modelsCatalog,
    selectedRunnerModels,
    selectedRunnerEfforts,
    effectiveDefaultEffort,
    launching,
    launchDisabled,
    onChangeRepo,
    onChangeWorkspaceMode,
    onChangeBaseBranch,
    onBlurBaseBranch,
    onChangeRunner,
    onChangeModel,
    onChangeEffort,
    onChangePermission,
    onOpenRepoSettings,
    onLaunch,
  } = props;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const isScratch = isTestcase && (!selectedRepoId || selectedRepoId === SCRATCH_REPO_ID);
  const isNonGit = isScratch || Boolean(selectedRepoObj && selectedRepoObj.is_git === false);

  const content = (
    <div
      className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="新建 AI 会话"
        className="w-full max-w-lg rounded-xl border border-[#E4E4E7] bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#E4E4E7] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[#111113]">新建 AI 会话</h3>
            <p className="text-[11px] text-[#71717A] truncate mt-0.5">{taskLabel}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer shrink-0"
            title="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 space-y-3.5">
          {/* Repo & Workspace Mode */}
          <div className={isNonGit ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 sm:grid-cols-2 gap-3'}>
            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                {isTestcase ? '测试工作区 / 关联目录（可选）' : '本地项目 / 目录'}
              </label>
              {!isTestcase && repos.length === 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenRepoSettings();
                  }}
                  className="w-full h-8 rounded-md border border-dashed border-[#CBD5E1] bg-[#FAFAFA] hover:bg-[#F4F4F5] text-xs font-medium text-[#2563EB] cursor-pointer transition"
                >
                  前往绑定项目/目录 →
                </button>
              ) : (
                <select
                  value={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
                  onChange={(e) => onChangeRepo(e.target.value)}
                  className={MODAL_FIELD_CLS}
                >
                  {isTestcase && (
                    <option value={SCRATCH_REPO_ID}>免绑仓库（独立测试工作区）</option>
                  )}
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                      {r.is_git === false ? ' [非Git目录]' : ''}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {!isNonGit && (
              <div>
                <label className="block text-[11px] font-medium text-[#52525B] mb-1">工作目录模式</label>
                <select
                  value={selectedWorkspaceMode}
                  onChange={(e) => onChangeWorkspaceMode(e.target.value as WorkspaceMode)}
                  className={MODAL_FIELD_CLS}
                >
                  <option value="worktree">隔离 Worktree（推荐）</option>
                  <option value="direct">主目录当前分支</option>
                </select>
              </div>
            )}
          </div>

          {isNonGit ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] text-sky-800">
              {isScratch
                ? '独立测试工作区：无需绑定 Git 仓库，将创建专属目录存放 AI 测试截图与日志，绝不影响业务代码。'
                : `非 Git 普通本地目录：将直接工作在 ${selectedRepoObj?.local_path || '所选目录'}，自动跳过所有 Git 分支与 Worktree 操作。`}
            </div>
          ) : selectedWorkspaceMode === 'worktree' ? (
            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                Worktree 基准分支
              </label>
              <input
                type="text"
                value={baseBranchOverride}
                onChange={(e) => onChangeBaseBranch(e.target.value)}
                onBlur={onBlurBaseBranch}
                placeholder="develop"
                className={`${MODAL_FIELD_CLS} font-mono`}
              />
            </div>
          ) : (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
              主目录直连模式：将直接在{' '}
              <span className="font-mono font-semibold">
                {selectedRepoObj?.inspection?.currentBranch || '当前分支'}
              </span>{' '}
              上工作，保留本地所有未入 Git 文件。
            </div>
          )}

          {/* AI Engine & Model */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">AI 执行引擎</label>
              <select
                value={selectedRunner}
                onChange={(e) => onChangeRunner(e.target.value as RunnerType)}
                className={MODAL_FIELD_CLS}
              >
                {clis.map((c) => (
                  <option key={c.id} value={c.id} disabled={!c.available}>
                    {c.available ? '● ' : '○ '}
                    {SHORT_RUNNER_LABEL[c.id] || c.name}
                    {c.available ? '' : '（未安装）'}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">模型</label>
              <select
                value={selectedModel}
                onChange={(e) => onChangeModel(e.target.value)}
                className={`${MODAL_FIELD_CLS} font-mono`}
              >
                <option value="">
                  默认
                  {modelsCatalog?.defaults?.[selectedRunner]
                    ? ` (${modelsCatalog.defaults[selectedRunner]})`
                    : ''}
                </option>
                {selectedRunnerModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                {selectedModel && !selectedRunnerModels.some((m) => m.id === selectedModel) && (
                  <option value={selectedModel}>{selectedModel} (自定义)</option>
                )}
              </select>
            </div>
          </div>

          {/* Effort & Permission */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            {selectedRunnerEfforts.length > 0 && (
              <div>
                <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                  思考 / 推理档位
                </label>
                <select
                  value={selectedEffort}
                  onChange={(e) => onChangeEffort(e.target.value)}
                  className={MODAL_FIELD_CLS}
                >
                  <option value="">
                    最高{effectiveDefaultEffort ? ` (${effectiveDefaultEffort})` : ''}
                  </option>
                  {selectedRunnerEfforts.map((ef) => (
                    <option key={ef} value={ef}>
                      {ef}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className={selectedRunnerEfforts.length > 0 ? '' : 'sm:col-span-2'}>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                编码权限模式（方案模式始终只读）
              </label>
              <PermissionSelect
                runner={selectedRunner}
                value={selectedPermission}
                onChange={onChangePermission}
                size="sm"
                popoverDirection="up"
              />
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[#E4E4E7] bg-[#FAFAFA] rounded-b-xl flex items-center justify-between gap-2 flex-wrap">
          <span className="text-[11px] text-[#71717A]">
            独立新会话，不影响已有记录
          </span>
          <div className="flex items-center gap-2 shrink-0 ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="h-8 px-3 rounded-md text-xs text-[#52525B] hover:text-[#111113] hover:bg-[#EAECEF] transition cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              disabled={launchDisabled}
              onClick={() => {
                onClose();
                onLaunch('plan');
              }}
              className="btn-secondary h-8 px-3 text-xs"
            >
              <Compass className="w-3.5 h-3.5 text-[#71717A]" />
              <span>{launching ? '启动中...' : isTestcase ? '仅分析用例' : '只读出方案'}</span>
            </button>
            <button
              type="button"
              disabled={launchDisabled}
              onClick={() => {
                onClose();
                onLaunch('execute');
              }}
              className="btn-primary h-8 px-3.5 text-xs"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>{isTestcase ? '开始 AI 测试' : '开始编码'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
