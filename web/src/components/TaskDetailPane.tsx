import { memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Eraser,
  Eye,
  FileCode2,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Paperclip,
  Send,
  Sparkles,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { UploadedAttachment, UploadedImage, WorkitemDetail } from '../types';
import { MarkdownView } from './MarkdownView';

interface TaskDetailPaneProps {
  detail: WorkitemDetail;
  visible?: boolean;
  userNotes: string;
  userImages: UploadedImage[];
  userAttachments: UploadedAttachment[];
  hasPendingContextSync?: boolean;
  onUserNotesChange: (workitemId: string, v: string, immediate?: boolean) => void;
  onAddUserImages: (workitemId: string, imgs: UploadedImage[]) => void;
  onRemoveUserImage: (workitemId: string, filename: string) => void;
  onAddUserAttachments: (workitemId: string, files: UploadedAttachment[]) => void;
  onRemoveUserAttachment: (workitemId: string, filename: string) => void;
  onPostComment: (workitemId: string, content: string) => Promise<void>;
}

const DOC_ACCEPT = '.html,.htm,.mhtml,.mht,.md,.txt,.json,.yaml,.yml,.csv,.sql,.xml,.log';

const QUICK_PROMPT_PRESETS: Array<{ label: string; text: string }> = [
  {
    label: '先盘点线上已有差异',
    text: '先完整盘点当前代码库中已实现的功能与需求文档的差异，列出已实现/待补充/需改造清单，避免重复开发。',
  },
  {
    label: '仅前端（接口先 Mock）',
    text: '仅负责前端实现；若后端接口尚未就绪，请先按需求定义清晰 TypeScript 类型与 Mock 占位，并在方案中列出接口契约。',
  },
  {
    label: '最小范围修改',
    text: '请严格控制修改范围，不做无关文件格式化或重构，保持项目既有代码风格与公共组件复用。',
  },
  {
    label: '自查空态/异常/权限',
    text: '请重点自查空状态、Loading、接口报错兜底与权限边界条件，并在方案中注明关键自测点。',
  },
];

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function formatChars(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k 字`;
  return `${n} 字`;
}

const DescriptionSection = memo(function DescriptionSection({
  detail,
  onPreviewImg,
}: {
  detail: WorkitemDetail;
  onPreviewImg: (url: string) => void;
}) {
  return (
    <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-3.5 transition-colors hover:border-[#D6DCE6]">
      <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[#F1F5F9] pb-2.5">
        <h3 className="flex items-center gap-2 font-serif text-[16px] font-medium text-[#171717] tracking-[-0.015em]">
          <span className="jdix-section-dot" />
          <span>需求 / 缺陷描述</span>
        </h3>
        <div className="flex items-center gap-x-3 gap-y-1.5 flex-wrap text-xs text-[#71717A]">
          <span>创建人：{detail.creatorName || '-'}</span>
          {!detail.isLocal && (
            <span
              className={`inline-flex items-center gap-1 ${
                detail.verifierName ? 'text-emerald-700 font-medium' : 'text-[#94A3B8]'
              }`}
              title={
                detail.verifierName
                  ? `验证人 / 测试负责：${detail.verifierName}`
                  : '云效原单暂未指定验证人'
              }
            >
              <UserCheck className="w-3.5 h-3.5 shrink-0" />
              <span>验证人：{detail.verifierName || '未指定'}</span>
            </span>
          )}
          {detail.participantNames && detail.participantNames.length > 0 && (
            <span
              className="inline-flex items-center gap-1 text-[#52525B]"
              title={`参与者：${detail.participantNames.join('、')}`}
            >
              <Users className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
              <span>参与者：{detail.participantNames.join('、')}</span>
            </span>
          )}
          {detail.seriousLevel && <span>严重程度：{detail.seriousLevel}</span>}
          {detail.images.length > 0 && (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border border-[#DCE8FF] bg-[#EEF4FF] text-[#052563] text-[11px] font-medium">
              <ImageIcon className="w-3 h-3 text-[#0757F3]" />
              含 {detail.images.length} 张截图（AI 可直读）
            </span>
          )}
        </div>
      </div>

      {detail.descriptionMarkdown ? (
        <MarkdownView content={detail.descriptionMarkdown} onPreviewImg={onPreviewImg} />
      ) : (
        <div className="text-xs text-[#52647A] italic">
          该工作项正文为空，可查看下方评论或在上方「人工补充要求」中补充说明、粘贴截图或上传蓝湖导出的 HTML 文档。
        </div>
      )}

      {(() => {
        const extraImages = detail.images.filter(
          (img) => !detail.descriptionMarkdown || !detail.descriptionMarkdown.includes(img.proxyUrl)
        );
        if (extraImages.length === 0) return null;
        return (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 pt-2">
            {extraImages.map((img) => (
              <img
                key={img.fileId}
                src={img.proxyUrl}
                alt={img.name}
                onClick={() => onPreviewImg(img.proxyUrl)}
                className="rounded-xl border border-[#E5E7EB] max-h-40 object-contain bg-[#F8FAFC] cursor-zoom-in"
              />
            ))}
          </div>
        );
      })()}
    </section>
  );
});

const CommentsSection = memo(function CommentsSection({
  workitemId,
  comments,
  isLocal,
  onPreviewImg,
  onPostComment,
}: {
  workitemId: string;
  comments: WorkitemDetail['comments'];
  isLocal?: boolean;
  onPreviewImg: (url: string) => void;
  onPostComment: (workitemId: string, content: string) => Promise<void>;
}) {
  const [commentInput, setCommentInput] = useState('');
  const [posting, setPosting] = useState(false);
  const [commentErr, setCommentErr] = useState('');

  const handleSubmitComment = async () => {
    if (!commentInput.trim()) return;
    setPosting(true);
    setCommentErr('');
    try {
      await onPostComment(workitemId, commentInput.trim());
      setCommentInput('');
    } catch (e) {
      setCommentErr(e instanceof Error ? e.message : String(e));
    } finally {
      setPosting(false);
    }
  };

  return (
    <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-3.5 transition-colors hover:border-[#D6DCE6]">
      <div className="flex items-center justify-between border-b border-[#F1F5F9] pb-2.5">
        <h3 className="flex items-center gap-2 font-serif text-[16px] font-medium text-[#171717] tracking-[-0.015em]">
          <span className="jdix-section-dot" />
          <span>云效评论</span>
        </h3>
        <span className="px-2.5 py-0.5 rounded-full border border-[#E5E7EB] bg-[#F8FAFC] text-[11px] font-mono text-[#71717A] tabular-nums">
          {comments.length} 条
        </span>
      </div>

      {comments.length === 0 ? (
        <div className="text-xs text-[#52647A]">暂无评论</div>
      ) : (
        <div className="space-y-3">
          {comments.map((c) => (
            <div
              key={c.id}
              className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC]/80 p-4 space-y-1.5"
            >
              <div className="flex items-center justify-between text-[11px] text-[#71717A]">
                <span className="font-semibold text-[#171717]">{c.authorName}</span>
                <span className="font-mono tabular-nums">
                  {c.createdAt ? new Date(c.createdAt).toLocaleString('zh-CN') : ''}
                </span>
              </div>
              <div className="text-xs text-[#3F3F46] leading-relaxed">
                <MarkdownView content={c.content} />
              </div>
              {c.images.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {c.images.map((img) => (
                    <img
                      key={img.fileId}
                      src={img.proxyUrl}
                      alt={img.name}
                      onClick={() => onPreviewImg(img.proxyUrl)}
                      className="rounded-lg border border-[#E5E7EB] max-h-32 cursor-zoom-in bg-white"
                    />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {!isLocal && (
        <div className="pt-3 border-t border-[#F1F5F9] space-y-2">
          <div className="flex gap-2">
            <input
              type="text"
              value={commentInput}
              onChange={(e) => setCommentInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSubmitComment();
                }
              }}
              placeholder="直接发表一条评论到云效工作项..."
              className="flex-1 bg-[#F8FAFC] border border-[#E5E7EB] rounded-lg px-3.5 py-2 text-xs text-[#171717] placeholder:text-[#94A3B8] focus:outline-none focus:border-[#0757F3] focus:bg-white transition"
            />
            <button
              type="button"
              disabled={posting || !commentInput.trim()}
              onClick={() => void handleSubmitComment()}
              className="btn-jdix-primary px-4 py-2 text-xs"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{posting ? '发送中...' : '发评论'}</span>
            </button>
          </div>
          {commentErr && <div className="text-[11px] text-rose-600">{commentErr}</div>}
        </div>
      )}
    </section>
  );
});

export const TaskDetailPane = memo(function TaskDetailPane({
  detail,
  visible = true,
  userNotes,
  userImages,
  userAttachments,
  hasPendingContextSync = false,
  onUserNotesChange,
  onAddUserImages,
  onRemoveUserImage,
  onAddUserAttachments,
  onRemoveUserAttachment,
  onPostComment,
}: TaskDetailPaneProps) {
  const [notesDraft, setNotesDraft] = useState(userNotes);
  const notesSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNotesRef = useRef<{ wid: string; val: string } | null>(null);
  const activeWorkitemIdRef = useRef(detail.id);
  activeWorkitemIdRef.current = detail.id;
  const onUserNotesChangeRef = useRef(onUserNotesChange);
  onUserNotesChangeRef.current = onUserNotesChange;

  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const [previewDoc, setPreviewDoc] = useState<{
    name: string;
    charCount: number;
    content: string;
    truncated: boolean;
  } | null>(null);
  const [loadingDocPreview, setLoadingDocPreview] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);

  // Sync draft when switching workitem or when parent hydrates notes (without overwriting active pending edits for the same item)
  useEffect(() => {
    if (pendingNotesRef.current?.wid === detail.id) return;
    setNotesDraft(userNotes);
  }, [detail.id, userNotes]);

  // Reset transient UI state on workitem switch and flush any pending draft strictly to its ORIGINAL workitemId
  useEffect(() => {
    setUploadErr('');
    setDragOver(false);
    setPreviewImg(null);
    setPreviewDoc(null);
    savedScrollTopRef.current = 0;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
    return () => {
      if (notesSyncTimerRef.current) {
        clearTimeout(notesSyncTimerRef.current);
        notesSyncTimerRef.current = null;
      }
      if (pendingNotesRef.current) {
        const { wid, val } = pendingNotesRef.current;
        pendingNotesRef.current = null;
        onUserNotesChangeRef.current(wid, val, true);
      }
    };
  }, [detail.id]);

  // Close portaled overlays when tab is hidden & restore scroll position when returning to Tab 01
  useEffect(() => {
    if (!visible) {
      setPreviewImg(null);
      setPreviewDoc(null);
      return;
    }
    requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (el && savedScrollTopRef.current > 0) {
        el.scrollTop = savedScrollTopRef.current;
      }
    });
  }, [visible]);

  // Close lightbox / document preview modal on Escape
  useEffect(() => {
    if (!previewImg && !previewDoc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPreviewImg(null);
        setPreviewDoc(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewImg, previewDoc]);

  const flushNotes = (val: string, immediate = false) => {
    const wid = detail.id;
    if (notesSyncTimerRef.current) {
      clearTimeout(notesSyncTimerRef.current);
      notesSyncTimerRef.current = null;
    }
    if (immediate) {
      pendingNotesRef.current = null;
      onUserNotesChange(wid, val, true);
    } else {
      pendingNotesRef.current = { wid, val };
      notesSyncTimerRef.current = setTimeout(() => {
        notesSyncTimerRef.current = null;
        if (pendingNotesRef.current?.wid === wid) {
          pendingNotesRef.current = null;
        }
        onUserNotesChangeRef.current(wid, val, false);
      }, 220);
    }
  };

  const handleMixedFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const targetWid = detail.id;
    setUploading(true);
    setUploadErr('');
    const uploadedImgs: UploadedImage[] = [];
    const uploadedDocs: UploadedAttachment[] = [];
    try {
      for (const file of files) {
        const dataUrl = await readFileAsDataUrl(file);
        if (file.type.startsWith('image/')) {
          const res = await api.uploadImage(dataUrl, file.name);
          uploadedImgs.push(res.image);
        } else {
          const res = await api.uploadFile(file.name, dataUrl);
          uploadedDocs.push(res.file);
        }
      }
    } catch (e) {
      if (activeWorkitemIdRef.current === targetWid) {
        setUploadErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (uploadedImgs.length > 0) onAddUserImages(targetWid, uploadedImgs);
      if (uploadedDocs.length > 0) onAddUserAttachments(targetWid, uploadedDocs);
      setUploading(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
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
      void handleMixedFiles(files);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) {
      void handleMixedFiles(files);
    }
  };

  const handlePreviewDoc = async (filename: string) => {
    setLoadingDocPreview(true);
    setUploadErr('');
    try {
      const res = await api.previewUploadedFile(filename);
      setPreviewDoc({
        name: res.name,
        charCount: res.charCount,
        content: res.content,
        truncated: res.truncated,
      });
    } catch (e) {
      setUploadErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingDocPreview(false);
    }
  };

  return (
    <div
      ref={scrollContainerRef}
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.clientHeight > 0) {
          savedScrollTopRef.current = el.scrollTop;
        }
      }}
      className="flex-1 overflow-y-auto px-6 py-4 bg-[#F8FAFC]/55"
    >
      <div className="w-full space-y-4 animate-panel-enter">
        {/* Human extra notes + pasted screenshots + uploaded HTML/MHTML/MD docs for AI */}
        <section
          onPaste={handlePaste}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragOver(false);
            }
          }}
          onDrop={handleDrop}
          className={`jdix-card-sheen rounded-2xl border bg-white p-5 transition-colors ${
            dragOver
              ? 'border-[#0757F3] border-dashed bg-[#EEF4FF]/40'
              : 'border-[#E5E7EB] hover:border-[#D6DCE6]'
          }`}
        >
          <div className="relative z-10 flex items-center justify-between mb-3 gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="jdix-section-dot" />
              <h3 className="font-serif text-[16px] font-medium text-[#171717] tracking-[-0.015em]">
                人工补充要求 / 给 AI 的额外上下文
              </h3>
              <span className="px-2 py-0.5 rounded-full bg-[#EEF4FF] border border-[#DCE8FF] text-[#052563] text-[10.5px] font-medium">
                最高优先级
              </span>
              {userImages.length > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-[#EEF4FF] text-[10.5px] text-[#052563] font-medium">
                  {userImages.length} 张图
                </span>
              )}
              {userAttachments.length > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-[#F4F5F7] text-[10.5px] text-[#52525B] font-medium">
                  {userAttachments.length} 份附件
                </span>
              )}
              {hasPendingContextSync && (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10.5px] font-medium"
                  title="当前运行会在下次追问或启动双 AI 互审时自动同步你的最新补充"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  <span>有新补充 · 下次执行自动同步</span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-[#94A3B8] hidden xl:inline mr-1">
                Ctrl+V 贴图 · 拖拽 HTML/MD 文档
              </span>

              <input
                ref={docInputRef}
                type="file"
                accept={DOC_ACCEPT}
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  if (files.length > 0) void handleMixedFiles(files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => docInputRef.current?.click()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[11px] font-medium text-[#3F3F46] transition cursor-pointer disabled:opacity-50"
                title="上传蓝湖另存为的 .html / .mhtml 页面或 .md / .txt / .json 文档"
              >
                {uploading ? (
                  <Loader2 className="w-3 h-3 animate-spin text-[#0757F3]" />
                ) : (
                  <Paperclip className="w-3 h-3 text-[#71717A]" />
                )}
                <span>上传附件</span>
              </button>

              <input
                ref={imgInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  if (files.length > 0) void handleMixedFiles(files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => imgInputRef.current?.click()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-[#E5E7EB] bg-[#F8FAFC] hover:bg-[#F1F5F9] text-[11px] font-medium text-[#3F3F46] transition cursor-pointer disabled:opacity-50"
              >
                <ImagePlus className="w-3 h-3 text-[#71717A]" />
                <span>添加图片</span>
              </button>
            </div>
          </div>

          {/* Quick Prompt Preset Pills */}
          <div className="relative z-10 flex items-center justify-between gap-2 mb-2.5 flex-wrap">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="inline-flex items-center gap-1 text-[11px] text-[#71717A] mr-0.5">
                <Sparkles className="w-3 h-3 text-[#0757F3]" />
                <span>快捷指令:</span>
              </span>
              {QUICK_PROMPT_PRESETS.map((preset) => {
                const alreadyAdded = notesDraft.includes(preset.text);
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      if (alreadyAdded) return;
                      const trimmed = notesDraft.trim();
                      const next = trimmed ? `${trimmed}\n- ${preset.text}` : `- ${preset.text}`;
                      setNotesDraft(next);
                      flushNotes(next, true);
                    }}
                    className={`px-2.5 py-0.5 rounded-full border text-[11px] transition cursor-pointer ${
                      alreadyAdded
                        ? 'animate-pop-spring border-[#DCE8FF] bg-[#EEF4FF] text-[#052563] font-medium'
                        : 'border-[#E5E7EB] bg-[#F8FAFC] hover:bg-white hover:border-[#CBD5E1] text-[#52525B] hover:text-[#171717]'
                    }`}
                    title={preset.text}
                  >
                    {alreadyAdded ? `✓ ${preset.label}` : `+ ${preset.label}`}
                  </button>
                );
              })}
            </div>
            {notesDraft.trim() && (
              <button
                type="button"
                onClick={() => {
                  setNotesDraft('');
                  flushNotes('', true);
                }}
                className="inline-flex items-center gap-1 text-[11px] text-[#94A3B8] hover:text-[#171717] cursor-pointer transition"
                title="清空补充要求"
              >
                <Eraser className="w-3 h-3" />
                <span>清空</span>
              </button>
            )}
          </div>

          <textarea
            value={notesDraft}
            onChange={(e) => {
              const val = e.target.value;
              setNotesDraft(val);
              flushNotes(val, false);
            }}
            onBlur={() => flushNotes(notesDraft, true)}
            rows={2}
            placeholder="补充修改约束或需求重点；可直接 Ctrl+V 粘贴截图，或拖入蓝湖另存为的 .html / .mhtml 需求文档（自动清洗表格为 Markdown）..."
            className="relative z-10 w-full bg-[#F8FAFC] border border-[#E5E7EB] rounded-xl px-3.5 py-2 text-xs text-[#171717] placeholder:text-[#94A3B8] focus:outline-none focus:border-[#0757F3] focus:bg-white resize-y transition leading-relaxed"
          />

          {uploadErr && <div className="text-[11px] text-rose-600 mt-1.5">{uploadErr}</div>}

          {/* Uploaded Document Attachments */}
          {userAttachments.length > 0 && (
            <div className="mt-3 space-y-1.5">
              {userAttachments.map((att) => (
                <div
                  key={att.filename}
                  className="rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] px-3.5 py-2 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <FileCode2 className="w-3.5 h-3.5 text-[#0757F3] shrink-0" />
                      <span className="px-1.5 py-0.5 rounded bg-[#EEF4FF] text-[#052563] font-mono text-[10px] uppercase shrink-0">
                        {att.ext}
                      </span>
                      <span
                        className="text-xs font-medium text-[#171717] truncate"
                        title={att.name}
                      >
                        {att.name}
                      </span>
                      <span className="text-[11px] text-[#71717A] font-mono shrink-0">
                        已提取 {formatChars(att.charCount)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={loadingDocPreview}
                        onClick={() => void handlePreviewDoc(att.filename)}
                        className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-white hover:bg-[#EEF4FF] border border-[#E5E7EB] hover:border-[#DCE8FF] text-[11px] text-[#3F3F46] hover:text-[#052563] cursor-pointer transition"
                      >
                        <Eye className="w-3 h-3" />
                        <span>预览文本</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onRemoveUserAttachment(detail.id, att.filename)}
                        className="p-1 rounded-full text-[#94A3B8] hover:text-rose-600 hover:bg-rose-50 cursor-pointer transition"
                        title="移除此附件"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  {att.warning && (
                    <div className="flex items-start gap-1.5 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{att.warning}</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Uploaded / Pasted Images */}
          {userImages.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2.5">
              {userImages.map((img) => (
                <div
                  key={img.filename}
                  className="group relative rounded-xl border border-[#E5E7EB] bg-[#F8FAFC] p-1"
                >
                  <img
                    src={img.url}
                    alt={img.name}
                    onClick={() => setPreviewImg(img.url)}
                    className="h-20 w-28 object-cover rounded-lg cursor-zoom-in bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => onRemoveUserImage(detail.id, img.filename)}
                    title="移除此图片"
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#052563] text-white hover:bg-rose-600 flex items-center justify-center shadow cursor-pointer opacity-90 group-hover:opacity-100 transition"
                  >
                    <X className="w-3 h-3" />
                  </button>
                  <div
                    className="text-[10px] text-[#71717A] truncate max-w-[112px] mt-1 px-0.5"
                    title={img.name}
                  >
                    {img.name}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Workitem Description */}
        <DescriptionSection detail={detail} onPreviewImg={setPreviewImg} />

        {/* Comments */}
        <CommentsSection
          key={detail.id}
          workitemId={detail.id}
          comments={detail.comments}
          isLocal={detail.isLocal}
          onPreviewImg={setPreviewImg}
          onPostComment={onPostComment}
        />

        {/* Extracted Document Preview Modal (portaled to body to escape scroll/transform ancestors) */}
        {previewDoc &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              data-codeup-overlay="true"
              className="fixed inset-0 z-50 bg-slate-950/35 backdrop-blur-[2px] flex items-center justify-center p-6"
              onClick={() => setPreviewDoc(null)}
            >
              <div
                className="w-full max-w-3xl max-h-[82vh] rounded-2xl border border-[#E5E7EB] bg-white shadow-2xl flex flex-col overflow-hidden"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="px-5 py-3.5 border-b border-[#E5E7EB] bg-[#F8FAFC] flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[#171717] truncate">
                      清洗后的文档内容：{previewDoc.name}
                    </div>
                    <div className="text-[11px] text-[#71717A]">
                      共提取 {previewDoc.charCount} 字（以下即为发给 AI 的结构化文本）
                      {previewDoc.truncated ? ' · 预览已截断至前 80k 字' : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPreviewDoc(null)}
                    className="p-1.5 rounded-full text-[#94A3B8] hover:text-[#171717] hover:bg-[#F1F5F9] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <pre className="flex-1 overflow-y-auto p-5 text-xs font-mono text-[#27272A] whitespace-pre-wrap break-words leading-relaxed bg-white">
                  {previewDoc.content || '（未提取到可读文本内容）'}
                </pre>
              </div>
            </div>,
            document.body
          )}

        {/* Image lightbox (portaled to body so scroll position never clips the image or close button) */}
        {previewImg &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              data-codeup-overlay="true"
              className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-6"
              onClick={() => setPreviewImg(null)}
            >
              <button
                type="button"
                onClick={() => setPreviewImg(null)}
                className="absolute top-4 right-4 p-2 rounded-full bg-white text-[#171717] hover:bg-[#F4F5F7] shadow-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
              <img
                src={previewImg}
                alt="preview"
                className="max-w-full max-h-full rounded-xl shadow-2xl border border-[#E5E7EB] bg-white"
                onClick={(e) => e.stopPropagation()}
              />
            </div>,
            document.body
          )}
      </div>
    </div>
  );
});
