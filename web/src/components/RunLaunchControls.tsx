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

interface StepOneLaunchBarProps extends LaunchConfigProps {
  activeRun: RunRecord | null;
  hasPendingContextSync: boolean;
  hasPendingYunxiaoSync?: boolean;
  pendingYunxiaoSyncSummary?: string;
  onReturnToActiveRun: () => void;
  onOpenNewRunModal: () => void;
}

const SHORT_RUNNER_LABEL: Record<RunnerType, string> = {
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude Code',
  pi: 'Pi CLI',
};

const MODAL_FIELD_CLS =
  'w-full bg-white border border-[#E4E4E7] rounded-md px-2.5 py-1.5 text-xs text-[#111113] focus:outline-none focus:border-[#18181B] transition';

export function StepOneLaunchBar(props: StepOneLaunchBarProps) {
  const {
    isTestcase = false,
    activeRun,
    hasPendingContextSync,
    hasPendingYunxiaoSync = false,
    pendingYunxiaoSyncSummary = '',
    onReturnToActiveRun,
    onOpenNewRunModal,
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

  if (activeRun) {
    const runModel = activeRun.actual_model || activeRun.model || activeRun.runner.toUpperCase();
    const isScratchRun = activeRun.repo_id === SCRATCH_REPO_ID;
    const activeRunRepo = isScratchRun ? undefined : repos.find((r) => r.id === activeRun.repo_id);
    const isActiveRunning = activeRun.status === 'running' || activeRun.status === 'queued';
    return (
      <div className="shrink-0 border-t border-[#E4E4E7] bg-white px-5 py-2.5 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0 text-xs">
          {hasPendingContextSync || hasPendingYunxiaoSync ? (
            <div className="flex items-center gap-2 flex-wrap">
              {hasPendingYunxiaoSync && (
                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-[#BFDBFE] bg-[#EFF6FF] text-[#1D4ED8] text-[11px] font-medium">
                  <Sparkles className="w-3 h-3 shrink-0" />
                  <span>
                    检测到云效原单有新更新
                    {pendingYunxiaoSyncSummary ? `（${pendingYunxiaoSyncSummary}）` : ''}，回到会话追问时将自动同步给 AI
                  </span>
                </span>
              )}
              {hasPendingContextSync && (
                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-amber-200 bg-amber-50 text-amber-800 text-[11px] font-medium">
                  <Sparkles className="w-3 h-3 shrink-0" />
                  <span>已更新补充说明或附件，回到会话继续追问时将自动同步给 AI</span>
                </span>
              )}
            </div>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-[#52525B] min-w-0 flex-wrap">
              <span>{isActiveRunning ? '当前运行中会话：' : '当前最新会话：'}</span>
              {isScratchRun ? (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 text-[11px] font-medium"
                  title={activeRun.worktree_path || '独立测试沙盒'}
                >
                  <FlaskConical className="w-3 h-3 shrink-0" />
                  <span>独立测试沙盒</span>
                </span>
              ) : activeRunRepo?.name ? (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#111113] text-[11px] font-medium"
                  title={activeRunRepo.local_path}
                >
                  <FolderGit2 className="w-3 h-3 shrink-0 text-[#52525B]" />
                  <span>{activeRunRepo.name}</span>
                </span>
              ) : null}
              <span className="font-mono font-medium text-[#111113]">
                {activeRun.runner.toUpperCase()} / {runModel}
              </span>
              {activeRun.branch_name && (
                <span className="font-mono text-[#71717A]">· {activeRun.branch_name}</span>
              )}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenNewRunModal}
            className="btn-secondary h-8 px-3 text-xs"
            title="另起一个全新上下文或新分支的会话（不影响当前会话）"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新开会话</span>
          </button>
          <button
            type="button"
            onClick={onReturnToActiveRun}
            className="btn-primary h-8 px-3.5 text-xs"
          >
            <span>返回当前会话</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  const isScratch = isTestcase && (!selectedRepoId || selectedRepoId === SCRATCH_REPO_ID);
  const isNonGit = isScratch || Boolean(selectedRepoObj && selectedRepoObj.is_git === false);

  return (
    <div className="shrink-0 border-t border-[#E4E4E7] bg-white px-5 py-2.5 flex items-center justify-between gap-2.5 flex-wrap">
      {/* Compact Inline Config Controls */}
      <div className="flex items-center gap-0.5 flex-wrap rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-1.5 py-0.5 text-[11px]">
        <div className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md hover:bg-white transition">
          <FolderGit2 className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
          {!isTestcase && repos.length === 0 ? (
            <button
              type="button"
              onClick={onOpenRepoSettings}
              className="text-[#2563EB] font-medium hover:underline cursor-pointer whitespace-nowrap"
            >
              绑定项目/目录 →
            </button>
          ) : (
            <select
              value={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
              onChange={(e) => onChangeRepo(e.target.value)}
              className="bg-transparent text-[#111113] font-medium focus:outline-none max-w-[152px] truncate cursor-pointer"
              title={isTestcase ? '可免绑仓库直接测试，或选择本地项目/非 Git 目录' : '该任务绑定的本地项目/目录（自动记忆）'}
            >
              {isTestcase && (
                <option value={SCRATCH_REPO_ID}>免绑仓库</option>
              )}
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                  {r.is_git === false ? ' [非Git]' : ''}
                </option>
              ))}
            </select>
          )}
        </div>

        {isNonGit ? (
          <span
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-sky-50 text-[11px] font-medium text-sky-700"
            title={
              isScratch
                ? '独立测试工作区：无需绑定 Git 仓库，AI 可直接调浏览器/接口并保存截图'
                : `非 Git 普通本地目录：直接工作在 ${selectedRepoObj?.local_path || '该目录'}，跳过分支与 Worktree`
            }
          >
            {isScratch ? '独立测试沙盒' : '普通目录直连'}
          </span>
        ) : (
          <>
            <select
              value={selectedWorkspaceMode}
              onChange={(e) => onChangeWorkspaceMode(e.target.value as WorkspaceMode)}
              className={`rounded-md px-1.5 py-1 text-[11px] font-medium focus:outline-none transition cursor-pointer ${
                selectedWorkspaceMode === 'direct'
                  ? 'bg-amber-50 text-amber-800 ring-1 ring-amber-300/80'
                  : 'bg-transparent text-[#52525B] hover:text-[#111113] hover:bg-white'
              }`}
              title={
                selectedWorkspaceMode === 'direct'
                  ? '主目录直连：直接在本地项目目录当前分支执行，完整保留所有未入 Git 的本地忽略文件'
                  : '隔离 Worktree（默认推荐）：从基准分支创建独立目录并行开发，自动挂载全仓 node_modules 并拷贝非缓存的 Git 忽略文件'
              }
            >
              <option value="worktree">隔离 Worktree</option>
              <option value="direct">主目录当前分支</option>
            </select>

            {selectedWorkspaceMode === 'worktree' ? (
              <div className="inline-flex items-center gap-1 px-1 py-1 rounded-md hover:bg-white transition text-[11px]">
                <span className="text-[11px] text-[#71717A]">←</span>
                <input
                  type="text"
                  value={baseBranchOverride}
                  onChange={(e) => onChangeBaseBranch(e.target.value)}
                  onBlur={onBlurBaseBranch}
                  className="w-[56px] bg-transparent font-mono text-[11px] font-medium text-[#3F3F46] focus:outline-none"
                  title="从该开发分支创建独立 Worktree 分支（默认 develop）"
                />
              </div>
            ) : (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-50 text-[11px] font-mono text-amber-800"
                title={`将直接工作在 ${selectedRepoObj?.local_path || '主仓库'} 的当前分支`}
              >
                <span className="font-sans opacity-75">当前</span>
                <span className="font-semibold">
                  {selectedRepoObj?.inspection?.currentBranch || '主目录'}
                </span>
              </span>
            )}
          </>
        )}

        <span className="w-px h-3.5 bg-[#E4E4E7] mx-0.5 hidden md:inline-block" />

        <select
          value={selectedRunner}
          onChange={(e) => onChangeRunner(e.target.value as RunnerType)}
          className="bg-transparent hover:bg-white focus:bg-white rounded-md px-1.5 py-1 text-[11px] font-medium text-[#111113] focus:outline-none transition cursor-pointer"
          title="选择 AI 执行引擎"
        >
          {clis.map((c) => (
            <option key={c.id} value={c.id} disabled={!c.available}>
              {c.available ? '● ' : '○ '}
              {SHORT_RUNNER_LABEL[c.id] || c.name}
            </option>
          ))}
        </select>

        <select
          value={selectedModel}
          onChange={(e) => onChangeModel(e.target.value)}
          className="bg-transparent hover:bg-white focus:bg-white rounded-md px-1.5 py-1 text-[11px] font-mono text-[#3F3F46] max-w-[156px] truncate focus:outline-none transition cursor-pointer"
          title="选择本次执行使用的具体模型（自动记忆）"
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

        {selectedRunnerEfforts.length > 0 && (
          <select
            value={selectedEffort}
            onChange={(e) => onChangeEffort(e.target.value)}
            className="bg-transparent hover:bg-white focus:bg-white rounded-md px-1.5 py-1 text-[11px] font-medium text-[#52525B] hover:text-[#111113] focus:outline-none transition cursor-pointer"
            title="默认自动启用该模型真实支持的最高思考/推理档位，也可手动下调"
          >
            <option value="">
              思考: 最高
              {effectiveDefaultEffort ? ` (${effectiveDefaultEffort})` : ''}
            </option>
            {selectedRunnerEfforts.map((ef) => (
              <option key={ef} value={ef}>
                思考: {ef}
              </option>
            ))}
          </select>
        )}

        <PermissionSelect
          runner={selectedRunner}
          value={selectedPermission}
          onChange={onChangePermission}
          size="xs"
          variant="ghost"
          popoverDirection="up"
        />
      </div>

      {/* Primary Step 01 Actions */}
      <div className="flex items-center gap-2 shrink-0 ml-auto">
        <button
          type="button"
          disabled={launchDisabled}
          onClick={() => onLaunch('plan')}
          className="btn-secondary h-8 px-3 text-xs"
          title={
            isTestcase
              ? '仅只读分析用例前置条件、步骤与检查点，不执行实测'
              : '只读分析代码并输出改造方案，不会修改任何文件'
          }
        >
          <Compass className="w-3.5 h-3.5 text-[#71717A]" />
          <span>{launching ? '启动中...' : isTestcase ? '仅分析用例' : '只读出方案'}</span>
        </button>

        <button
          type="button"
          disabled={launchDisabled}
          onClick={() => onLaunch('execute')}
          className="btn-primary h-8 px-3.5 text-xs"
          title={
            isTestcase
              ? '让 AI 按前置条件与测试步骤执行实际验证并输出测试报告与截图'
              : '立即让 AI 编写代码并自动执行校验'
          }
        >
          <Play className="w-3 h-3 fill-current" />
          <span>{isTestcase ? '开始 AI 测试' : '开始编码'}</span>
        </button>
      </div>
    </div>
  );
}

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
