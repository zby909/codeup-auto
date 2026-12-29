import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Compass, Eraser, FileCode2, ImagePlus, Loader2, Paperclip, Play, SlidersHorizontal, X } from 'lucide-react';
import { api } from '../api';
import { confirmDialog } from './ConfirmDialogHost';
import { PermissionSelect } from './PermissionSelect';
import { DOC_ACCEPT, readFileAsDataUrl } from '../utils/format';
import {
  DEFAULT_QUICK_PROMPT_PRESETS, DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS,
  hasPresetInText, togglePresetInText,
} from '../utils/quickPrompts';
import { countSupplementsDraft, type RunSupplementsDraft } from '../utils/runContext';
import {
  SCRATCH_REPO_ID, type QuickPromptPreset, type RunnerType, type RunMode,
  type UploadedAttachment, type UploadedImage, type WorkspaceMode,
} from '../types';
import { LinkedWorkspacesEditor, SHORT_RUNNER_LABEL, TestEnvInlineStatusCard, type LaunchConfigProps } from './RunLaunchControls';

const MODAL_FIELD_CLS =
  'w-full bg-white border border-[#E4E4E7] rounded-md px-2.5 py-1.5 text-xs text-[#111113] focus:outline-none focus:border-[#18181B] transition';

const MODAL_DOC_ACCEPT = DOC_ACCEPT;

const readModalFileAsDataUrl = readFileAsDataUrl;

interface NewRunModalProps extends LaunchConfigProps {
  taskLabel: string;
  hasExistingRuns?: boolean;
  initialSupplements: RunSupplementsDraft;
  importableSessionSupplements?: RunSupplementsDraft | null;
  importableLegacyPrefsSupplements?: RunSupplementsDraft | null;
  restoredFromStash?: boolean;
  launchError?: string;
  quickPromptPresets?: QuickPromptPreset[];
  onManageQuickPrompts?: () => void;
  onStashDraft?: (draft: RunSupplementsDraft) => void;
  onClose: () => void;
}

export function NewRunModal(props: NewRunModalProps) {
  const {
    isTestcase = false,
    taskLabel,
    hasExistingRuns = false,
    initialSupplements,
    importableSessionSupplements = null,
    importableLegacyPrefsSupplements = null,
    restoredFromStash = false,
    launchError = '',
    quickPromptPresets,
    onManageQuickPrompts,
    onStashDraft,
    onClose,
    repos,
    selectedRepoId,
    selectedRepoObj,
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
    onChangeLinkedWorkspaces,
    onChangeTestEnv,
    onTestEnvProfilesUpdated,
    onChangeRunner,
    onChangeModel,
    onChangeEffort,
    onChangePermission,
    onOpenRepoSettings,
    onOpenTestEnvSettings,
    onLaunch,
  } = props;

  // Strictly isolated local draft state for this modal instance — never mutates existing runs or shared prefs
  const [draftNotes, setDraftNotes] = useState(initialSupplements.userNotes);
  const [draftImages, setDraftImages] = useState<UploadedImage[]>(() => [
    ...initialSupplements.userImages,
  ]);
  const [draftAttachments, setDraftAttachments] = useState<UploadedAttachment[]>(() => [
    ...initialSupplements.userAttachments,
  ]);
  const [showAllPresets, setShowAllPresets] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [uploadErr, setUploadErr] = useState('');
  const [importedNotice, setImportedNotice] = useState(() =>
    restoredFromStash ? '已恢复跳转设置前暂存的补充草稿' : ''
  );
  const uploadingFiles = uploadingCount > 0;
  const imgInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const latestDraftRef = useRef<RunSupplementsDraft>({
    userNotes: draftNotes,
    userImages: draftImages,
    userAttachments: draftAttachments,
  });
  latestDraftRef.current = {
    userNotes: draftNotes,
    userImages: draftImages,
    userAttachments: draftAttachments,
  };

  const handleClose = async () => {
    if (launching) return;
    if (uploadingFiles) {
      const ok = await confirmDialog({
        title: '文件仍在上传中',
        message: '关闭弹窗将放弃尚未添加到草稿的上传结果，确定关闭吗？',
        confirmLabel: '放弃并关闭',
        cancelLabel: '继续等待',
      });
      if (!ok) return;
    }
    onClose();
  };

  const handleJumpToSettings = async (openSettingsFn: () => void) => {
    if (launching) return;
    if (uploadingFiles) {
      const ok = await confirmDialog({
        title: '文件仍在上传中',
        message: '现在前往设置会暂存已完成的草稿，但进行中的文件上传结果可能会丢失。确定继续吗？',
        confirmLabel: '继续前往设置',
        cancelLabel: '继续等待',
      });
      if (!ok || !mountedRef.current) return;
    }
    // Read latestDraftRef AFTER awaiting confirmDialog so any uploads completed while the modal was open are kept
    onStashDraft?.(latestDraftRef.current);
    openSettingsFn();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !launching && !uploadingFiles) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [launching, uploadingFiles, onClose]);

  const handleMixedUpload = async (files: File[]) => {
    if (files.length === 0) return;
    setUploadingCount((c) => c + 1);
    setUploadErr('');
    try {
      for (const file of files) {
        if (!mountedRef.current) break;
        const dataUrl = await readModalFileAsDataUrl(file);
        if (!mountedRef.current) break;
        if (file.type.startsWith('image/')) {
          const res = await api.uploadImage(dataUrl, file.name);
          if (mountedRef.current) {
            latestDraftRef.current = {
              ...latestDraftRef.current,
              userImages: [...latestDraftRef.current.userImages, res.image],
            };
            setDraftImages((prev) => [...prev, res.image]);
          }
        } else {
          const res = await api.uploadFile(file.name, dataUrl);
          if (mountedRef.current) {
            latestDraftRef.current = {
              ...latestDraftRef.current,
              userAttachments: [...latestDraftRef.current.userAttachments, res.file],
            };
            setDraftAttachments((prev) => [...prev, res.file]);
          }
        }
      }
    } catch (e) {
      if (mountedRef.current) {
        setUploadErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    }
  };

  const handleSupplementsPaste = (e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData?.items || []);
    const files: File[] = [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleMixedUpload(files);
    }
  };

  const handleApplyImportedDraft = async (source: RunSupplementsDraft, label: string) => {
    const currentHasDraft = countSupplementsDraft(latestDraftRef.current) > 0;
    if (currentHasDraft) {
      const ok = await confirmDialog({
        title: `替换当前补充草稿`,
        message: `当前弹窗内已填写或上传了补充内容，确认用「${label}」替换现有草稿吗？`,
        confirmLabel: '确认替换',
        cancelLabel: '取消',
      });
      if (!ok || !mountedRef.current) return;
    }
    setDraftNotes(source.userNotes);
    setDraftImages([...source.userImages]);
    setDraftAttachments([...source.userAttachments]);
    setImportedNotice(`已带入${label}（仅作用于新会话）`);
  };

  const handleLaunchClick = async (mode: RunMode) => {
    const ok = await onLaunch(mode, {
      userNotes: draftNotes,
      userImages: draftImages,
      userAttachments: draftAttachments,
    });
    if (ok !== false && mountedRef.current) {
      onClose();
    }
  };

  const isScratch =
    selectedRepoId === SCRATCH_REPO_ID ||
    (isTestcase && !selectedRepoId) ||
    (!selectedRepoId && repos.length === 0);
  const isNonGit = isScratch || Boolean(selectedRepoObj && selectedRepoObj.is_git === false);
  const selectedTestEnv = selectedTestEnvId
    ? testEnvProfiles.find((e) => e.id === selectedTestEnvId) || null
    : null;
  const effectiveLaunchDisabled = launchDisabled || uploadingFiles;
  const allPresets =
    quickPromptPresets ??
    (isTestcase || isScratch
      ? DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS
      : DEFAULT_QUICK_PROMPT_PRESETS);
  const visiblePresets = showAllPresets ? allPresets : allPresets.slice(0, 5);
  const canImportSession = Boolean(
    hasExistingRuns &&
      importableSessionSupplements &&
      countSupplementsDraft(importableSessionSupplements) > 0
  );
  const canImportLegacyPrefs = Boolean(
    hasExistingRuns &&
      importableLegacyPrefsSupplements &&
      countSupplementsDraft(importableLegacyPrefsSupplements) > 0
  );

  const content = (
    <div
      data-codeup-overlay="true"
      className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-0 sm:p-4"
      onClick={() => void handleClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="新建 AI 会话"
        className="w-full h-dvh sm:h-auto sm:max-w-xl sm:max-h-[92dvh] rounded-none sm:rounded-xl border-0 sm:border border-[#E4E4E7] bg-white shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-[#E4E4E7] flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[#111113]">新建 AI 会话</h3>
            <p className="text-[11px] text-[#71717A] truncate mt-0.5">{taskLabel}</p>
          </div>
          <button
            type="button"
            onClick={() => void handleClose()}
            className="p-1.5 rounded-md text-[#71717A] hover:text-[#111113] hover:bg-[#F4F4F5] transition cursor-pointer shrink-0"
            title="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-3.5 sm:py-4 space-y-3.5">
          {/* Repo & Workspace Mode */}
          <div className={isNonGit ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 sm:grid-cols-2 gap-3'}>
            <div>
              <label className="block text-[11px] font-medium text-[#52525B] mb-1">
                工作目录 / 独立测试沙盒
              </label>
              <div className="flex items-center gap-1.5">
                <select
                  value={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
                  onChange={(e) => onChangeRepo(e.target.value)}
                  className={`${MODAL_FIELD_CLS} flex-1 min-w-0`}
                >
                  <option value={SCRATCH_REPO_ID}>免绑仓库（独立测试沙盒）</option>
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                      {r.is_git === false ? ' [非Git目录]' : ''}
                    </option>
                  ))}
                </select>
                {repos.length === 0 && (
                  <button
                    type="button"
                    onClick={() => handleJumpToSettings(onOpenRepoSettings)}
                    className="h-8 px-2.5 rounded-md border border-[#E4E4E7] bg-[#FAFAFA] hover:bg-[#F4F4F5] text-[11px] font-medium text-[#2563EB] cursor-pointer shrink-0 transition"
                  >
                    + 项目
                  </button>
                )}
              </div>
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

          {/* Linked Workspaces (Optional Multi-Directory Support) */}
          <LinkedWorkspacesEditor
            repos={repos}
            primaryRepoId={isScratch ? SCRATCH_REPO_ID : selectedRepoId}
            linkedWorkspaces={linkedWorkspaces}
            onChange={onChangeLinkedWorkspaces}
            variant="modal"
          />

          {/* Test Environment Profile */}
          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium text-[#52525B]">
              测试环境预设（可选：自动注入入口 URL、独立浏览器模式与 Token 登录态）
            </label>
            <div className="flex items-center gap-1.5">
              <select
                value={selectedTestEnv ? selectedTestEnv.id : ''}
                onChange={(e) => onChangeTestEnv(e.target.value)}
                className={`${MODAL_FIELD_CLS} flex-1 min-w-0`}
              >
                <option value="">不使用（通用模式）</option>
                {testEnvProfiles.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.name}
                    {env.jwt_summary.status === 'expired'
                      ? ' [Token已过期]'
                      : env.jwt_summary.status === 'soon'
                        ? ' [即将过期]'
                        : ''}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => handleJumpToSettings(onOpenTestEnvSettings)}
                className="h-8 px-2.5 rounded-md border border-[#E4E4E7] bg-[#FAFAFA] hover:bg-[#F4F4F5] text-[11px] font-medium text-[#52525B] hover:text-[#111113] cursor-pointer shrink-0 transition"
              >
                管理环境
              </button>
            </div>
            {selectedTestEnv && (
              <TestEnvInlineStatusCard
                env={selectedTestEnv}
                onTestEnvProfilesUpdated={onTestEnvProfilesUpdated}
              />
            )}
          </div>

          {/* Isolated AI Supplements for this new session (never mutates existing sessions or shared prefs) */}
          <div
            onPaste={handleSupplementsPaste}
            className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-3 space-y-2"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 min-w-0">
                <label
                  htmlFor="new-run-supplements-input"
                  className="text-[11.5px] font-semibold text-[#111113]"
                >
                  {isTestcase || isScratch ? '给 AI 的测试补充' : '给 AI 的补充'}
                </label>
                <span
                  className="px-1.5 py-0.25 rounded text-[10px] font-medium shrink-0"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                >
                  仅本新会话
                </span>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                {canImportSession && (
                  <button
                    type="button"
                    data-testid="new-run-import-session-btn"
                    onClick={() =>
                      void handleApplyImportedDraft(importableSessionSupplements!, '当前会话补充')
                    }
                    className="text-[11px] font-medium text-[#2563EB] hover:text-[#1D4ED8] hover:underline cursor-pointer"
                  >
                    带入当前会话补充
                  </button>
                )}
                {canImportLegacyPrefs && (
                  <button
                    type="button"
                    data-testid="new-run-import-prefs-btn"
                    onClick={() =>
                      void handleApplyImportedDraft(importableLegacyPrefsSupplements!, '历史任务草稿')
                    }
                    className="text-[11px] text-[#52525B] hover:text-[#111113] hover:underline cursor-pointer"
                  >
                    带入历史任务草稿
                  </button>
                )}
                {!canImportSession && !canImportLegacyPrefs && (
                  <span className="text-[10.5px] text-[#71717A]">
                    {hasExistingRuns ? '仅用于新会话，不影响已有记录' : '可选 · 启动时自动带入'}
                  </span>
                )}
              </div>
            </div>

            {importedNotice && (
              <div className="text-[10.5px] text-[#2563EB]">{importedNotice}</div>
            )}

            <textarea
              id="new-run-supplements-input"
              data-testid="new-run-supplements-input"
              value={draftNotes}
              onChange={(e) => {
                setDraftNotes(e.target.value);
                if (importedNotice) setImportedNotice('');
              }}
              rows={3}
              placeholder={
                isTestcase || isScratch
                  ? '补充测试入口、测试账号、重点验证路径或注意事项（支持 Ctrl+V 贴图）...'
                  : '补充修改约束、边界条件或需求重点（支持 Ctrl+V 贴图）...'
              }
              className={`${MODAL_FIELD_CLS} min-h-[76px] resize-y leading-relaxed`}
            />

            {/* Compact toolbar: upload doc / image + manage presets / clear */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5">
                <input
                  ref={docInputRef}
                  type="file"
                  accept={MODAL_DOC_ACCEPT}
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files || []);
                    if (files.length > 0) void handleMixedUpload(files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingFiles}
                  onClick={() => docInputRef.current?.click()}
                  className="btn-secondary h-7 px-2 text-[11px]"
                  title="上传 .html / .md / .txt / .json 等文档作为 AI 参考上下文"
                >
                  {uploadingFiles ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Paperclip className="w-3 h-3 text-[#71717A]" />
                  )}
                  <span>文档</span>
                </button>

                <input
                  ref={imgInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files || []);
                    if (files.length > 0) void handleMixedUpload(files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingFiles}
                  onClick={() => imgInputRef.current?.click()}
                  className="btn-secondary h-7 px-2 text-[11px]"
                  title="上传参考截图（也可在输入框内直接 Ctrl+V 粘贴）"
                >
                  <ImagePlus className="w-3 h-3 text-[#71717A]" />
                  <span>贴图</span>
                </button>
              </div>

              <div className="flex items-center gap-2.5">
                {onManageQuickPrompts && (
                  <button
                    type="button"
                    onClick={() => handleJumpToSettings(onManageQuickPrompts)}
                    className="inline-flex items-center gap-1 text-[11px] text-[#71717A] hover:text-[#111113] hover:underline cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3 h-3" />
                    <span>指令管理</span>
                  </button>
                )}
                {(draftNotes.trim() || draftImages.length > 0 || draftAttachments.length > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftNotes('');
                      setDraftImages([]);
                      setDraftAttachments([]);
                      setImportedNotice('');
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-[#71717A] hover:text-[#111113] hover:underline cursor-pointer"
                  >
                    <Eraser className="w-3 h-3" />
                    <span>清空</span>
                  </button>
                )}
              </div>
            </div>

            {/* Quick Prompt Presets */}
            {allPresets.length > 0 && (
              <div className="flex items-center gap-1 flex-wrap">
                {visiblePresets.map((preset, idx) => {
                  const alreadyAdded = hasPresetInText(draftNotes, preset.text);
                  return (
                    <button
                      key={`${preset.label}-${idx}`}
                      type="button"
                      onClick={() => {
                        const { next } = togglePresetInText(draftNotes, preset.text);
                        setDraftNotes(next);
                      }}
                      className="px-2 py-0.5 rounded-md text-[11px] transition cursor-pointer"
                      style={
                        alreadyAdded
                          ? {
                              backgroundColor: 'var(--accent-soft)',
                              border: '1px solid var(--accent-border)',
                              color: 'var(--accent)',
                              fontWeight: 500,
                            }
                          : {
                              backgroundColor: 'var(--surface-editor)',
                              border: '1px solid var(--line)',
                              color: 'var(--ink-secondary)',
                            }
                      }
                      title={alreadyAdded ? `再次点击移除：${preset.text}` : preset.text}
                    >
                      {alreadyAdded ? `✓ ${preset.label}` : `+ ${preset.label}`}
                    </button>
                  );
                })}
                {allPresets.length > 5 && (
                  <button
                    type="button"
                    onClick={() => setShowAllPresets((v) => !v)}
                    className="px-1.5 py-0.5 text-[11px] hover:underline cursor-pointer"
                    style={{ color: 'var(--accent)' }}
                  >
                    {showAllPresets ? '收起' : `+${allPresets.length - 5} 更多`}
                  </button>
                )}
              </div>
            )}

            {uploadErr && <div className="text-[11px] text-rose-600">{uploadErr}</div>}

            {/* Local Doc Attachments & Images */}
            {draftAttachments.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {draftAttachments.map((att) => (
                  <span
                    key={att.filename}
                    className="inline-flex items-center gap-1.5 max-w-full px-2 py-1 rounded-md bg-white border border-[#E4E4E7] text-[11px] text-[#27272A]"
                  >
                    <FileCode2 className="w-3 h-3 text-[#71717A] shrink-0" />
                    <span className="truncate max-w-[180px]" title={att.name}>
                      {att.name}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftAttachments((prev) =>
                          prev.filter((x) => x.filename !== att.filename)
                        )
                      }
                      className="text-[#71717A] hover:text-rose-600 cursor-pointer shrink-0"
                      title="仅从本次新会话中移除此文档"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {draftImages.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {draftImages.map((img) => (
                  <div
                    key={img.filename}
                    className="group relative rounded-md p-0.5 bg-white border border-[#E4E4E7]"
                  >
                    <img
                      src={img.url}
                      alt={img.name}
                      className="h-12 w-16 object-cover rounded"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setDraftImages((prev) => prev.filter((x) => x.filename !== img.filename))
                      }
                      title="仅从本次新会话中移除此截图"
                      className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-[#18181B] text-white hover:bg-rose-600 flex items-center justify-center shadow cursor-pointer"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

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
                disableFull={linkedWorkspaces.some((w) => w.access === 'readonly')}
                size="sm"
                popoverDirection="up"
                popoverAlign={selectedRunnerEfforts.length > 0 ? 'right' : 'left'}
              />
            </div>
          </div>
          {selectedPermission === 'readonly' && (isTestcase || isScratch) && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 flex items-start gap-1.5 leading-snug">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
              <span>
                当前执行权限为「严格只读」，启动实测时会禁用浏览器与 MCP 工具。如需 AI 实际操作浏览器，请切回「工作区可写」。
              </span>
            </div>
          )}
          {launchError && (
            <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[11.5px] text-rose-700 flex items-start gap-1.5 leading-snug">
              <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />
              <span>{launchError}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:py-3 border-t border-[#E4E4E7] bg-[#FAFAFA] sm:rounded-b-xl flex items-center justify-between gap-2 flex-wrap shrink-0">
          <span className="hidden sm:inline text-[11px] text-[#71717A]">
            独立新会话，不影响已有记录
          </span>
          <div className="flex items-center gap-2 shrink-0 w-full sm:w-auto sm:ml-auto">
            <button
              type="button"
              disabled={launching}
              onClick={() => void handleClose()}
              className="hidden sm:inline-flex items-center justify-center h-8 px-3 rounded-md text-xs text-[#52525B] hover:text-[#111113] hover:bg-[#EAECEF] transition cursor-pointer disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              disabled={effectiveLaunchDisabled}
              onClick={() => void handleLaunchClick('plan')}
              className="btn-secondary flex-1 sm:flex-none h-9 sm:h-8 px-3 text-xs"
            >
              <Compass className="w-3.5 h-3.5 text-[#71717A]" />
              <span>
                {launching
                  ? '启动中...'
                  : isTestcase
                    ? '仅分析用例'
                    : isScratch
                      ? '分析 / 出用例'
                      : '只读出方案'}
              </span>
            </button>
            <button
              type="button"
              disabled={effectiveLaunchDisabled}
              onClick={() => void handleLaunchClick('execute')}
              className="btn-primary flex-1 sm:flex-none h-9 sm:h-8 px-3.5 text-xs"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>{isTestcase ? '开始 AI 测试' : isScratch ? '开始 AI 实测' : '开始编码'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
