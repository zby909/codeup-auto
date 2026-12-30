import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Camera,
  Check,
  Clock,
  Download,
  Eraser,
  ExternalLink,
  Eye,
  FileCode2,
  Film,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Paperclip,
  PanelRightOpen,
  Pencil,
  Send,
  SlidersHorizontal,
  Sparkles,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  QuickPromptPreset,
  UploadedAttachment,
  UploadedImage,
  WorkitemDetail,
  YunxiaoAttachmentItem,
} from '../types';
import { ImageLightbox, type LightboxImageItem } from './LazyImageLightbox';
import { MarkdownView, extractPreviewImagesFromMarkdown } from './MarkdownView';
import { formatAvatarInitial } from '../utils/format';
import {
  createMobileScrollHideState,
  stepMobileScrollHide,
} from '../utils/mobileScrollHide';
import {
  formatDateTime,
  formatItemTimestampsTooltip,
} from '../utils/timeFormat';
import {
  DEFAULT_QUICK_PROMPT_PRESETS, DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS,
  hasPresetInText, togglePresetInText,
} from '../utils/quickPrompts';

interface TaskDetailPaneProps {
  detail: WorkitemDetail;
  visible?: boolean;
  contextScopeKey: string;
  contextScopeKind: 'run' | 'workitem' | 'loading';
  contextScopeHint?: string;
  userNotes: string;
  userImages: UploadedImage[];
  userAttachments: UploadedAttachment[];
  hasPendingContextSync?: boolean;
  notesConflict?: { localNotes: string; serverNotes: string } | null;
  quickPromptPresets?: QuickPromptPreset[];
  flushPendingNotesRef?: MutableRefObject<(() => void) | null>;
  onTrackScopeUpload?: (scopeKey: string, promise: Promise<void>) => void;
  onManageQuickPrompts?: () => void;
  onUserNotesChange: (scopeKey: string, v: string, baseUserNotes?: string) => void;
  onUpdateConflictLocalNotes?: (scopeKey: string, localNotes: string) => void;
  onResolveNotesConflict?: (scopeKey: string, action: 'keep_local' | 'use_server') => void;
  onAddUserImages: (scopeKey: string, imgs: UploadedImage[]) => void;
  onRemoveUserImage: (scopeKey: string, filename: string) => void;
  onAddUserAttachments: (scopeKey: string, files: UploadedAttachment[]) => void;
  onRemoveUserAttachment: (scopeKey: string, filename: string) => void;
  onPostComment: (workitemId: string, content: string) => Promise<void>;
  onEditLocalTask: (detail: WorkitemDetail) => void;
  localBusy?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
  commandDeckBody?: ReactNode;
  commandDeckFooter?: ReactNode;
  narrowSummaryLabel?: string;
}

import { DOC_ACCEPT, formatBytes as formatBytesBase, readFileAsDataUrl } from '../utils/format';

export { DEFAULT_QUICK_PROMPT_PRESETS, DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS, QA_WORKITEM_QUICK_PROMPT_PRESETS } from '../utils/quickPrompts';

function isImageAlreadyInMarkdown(
  markdown: string | undefined,
  img: { fileId: string; proxyUrl: string }
): boolean {
  if (!markdown) return false;
  // Reuse MarkdownView's fenced/inline-code-aware parser so code examples and unrendered raw HTML
  // never falsely suppress real extraImages thumbnails.
  const embeddedUrls = extractPreviewImagesFromMarkdown(markdown).map((it) => it.src);
  if (embeddedUrls.length === 0) return false;
  const targetProxy = (img.proxyUrl || '').trim();
  const targetId = (img.fileId || '').trim();
  const encodedId = targetId ? encodeURIComponent(targetId) : '';
  for (const rawUrl of embeddedUrls) {
    if (targetProxy && rawUrl === targetProxy) return true;
    if (!targetId) continue;
    // Only treat local `/api/yunxiao/.../files/<id>` proxy URLs as equivalent to `img.proxyUrl`
    // so an unproxied/expired external URL can never hide the working proxy thumbnail.
    try {
      const parsed = new URL(rawUrl, 'http://local.invalid');
      if (parsed.origin !== 'http://local.invalid') continue;
      if (!parsed.pathname.startsWith('/api/yunxiao/')) continue;
      const segs = parsed.pathname.split('/').filter(Boolean);
      const filesIdx = segs.lastIndexOf('files');
      if (filesIdx >= 0 && filesIdx + 1 < segs.length) {
        const segId = segs[filesIdx + 1];
        if (segId === targetId || segId === encodedId) {
          return true;
        }
        try {
          if (decodeURIComponent(segId) === targetId) return true;
        } catch {
          // ignore malformed encoding
        }
      }
    } catch {
      // ignore malformed URL
    }
  }
  return false;
}

function formatChars(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k 字`;
  return `${n} 字`;
}

function formatBytes(bytes?: number): string {
  return formatBytesBase(bytes, { emptyWhenZero: true, kbDecimals: 0, mbDecimals: 1 });
}

const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a']);

function getAttachmentExt(att: YunxiaoAttachmentItem): string {
  if (att.suffix?.trim()) return att.suffix.trim().replace(/^\./, '').toLowerCase();
  const idx = att.name.lastIndexOf('.');
  return idx >= 0 ? att.name.slice(idx + 1).trim().toLowerCase() : '';
}

function getAttachmentProxyUrl(workitemId: string, att: YunxiaoAttachmentItem): string {
  return (
    att.proxyUrl ||
    `/api/yunxiao/workitems/${encodeURIComponent(workitemId)}/files/${encodeURIComponent(att.id)}`
  );
}

const VideoAttachmentCard = memo(function VideoAttachmentCard({
  workitemId,
  att,
  visible = true,
  captureDisabled = false,
  onCaptureFrame,
}: {
  workitemId: string;
  att: YunxiaoAttachmentItem;
  visible?: boolean;
  captureDisabled?: boolean;
  onCaptureFrame: (dataUrl: string, frameName: string) => Promise<void>;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playErr, setPlayErr] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [captureMsg, setCaptureMsg] = useState('');
  const [captureErr, setCaptureErr] = useState('');
  const src = getAttachmentProxyUrl(workitemId, att);
  const downloadHref = `${src}?download=1`;
  const ext = getAttachmentExt(att) || 'video';
  const sizeLabel = formatBytes(att.size);

  useEffect(() => {
    if (!visible && videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
  }, [visible]);

  const handleCaptureCurrentFrame = async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setCaptureErr('请先点击播放或等待视频画面加载后再截帧');
      return;
    }
    setCapturing(true);
    setCaptureErr('');
    setCaptureMsg('');
    try {
      const maxWidth = 1920;
      const scale = video.videoWidth > maxWidth ? maxWidth / video.videoWidth : 1;
      const w = Math.max(1, Math.round(video.videoWidth * scale));
      const h = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法初始化画布上下文');
      ctx.drawImage(video, 0, 0, w, h);
      let dataUrl = canvas.toDataURL('image/png');
      if (dataUrl.length > 3_200_000) {
        dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      }
      const sec = Math.max(0, Math.floor(video.currentTime || 0));
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      const baseName = att.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'video';
      const frameName = `${baseName}-${mm}m${ss}s.${dataUrl.startsWith('data:image/jpeg') ? 'jpg' : 'png'}`;
      await onCaptureFrame(dataUrl, frameName);
      setCaptureMsg(`已截取 ${mm}:${ss} 画面并添加到右侧补充截图`);
      setTimeout(() => setCaptureMsg(''), 3500);
    } catch (e) {
      setCaptureErr(e instanceof Error ? e.message : '截取视频帧失败');
    } finally {
      setCapturing(false);
    }
  };

  return (
    <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] overflow-hidden">
      <div className="px-3.5 py-2 border-b border-[#E4E4E7] bg-white flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <Film className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
          <span className="px-1.5 py-0.5 rounded bg-[#EFF6FF] text-[#2563EB] font-mono text-[10px] font-semibold uppercase shrink-0">
            {ext}
          </span>
          <span className="text-xs font-medium text-[#111113] truncate" title={att.name}>
            {att.name}
          </span>
          {sizeLabel && (
            <span className="text-[11px] font-mono text-[#71717A] shrink-0">{sizeLabel}</span>
          )}
          {att.creatorName && (
            <span className="text-[11px] text-[#71717A] hidden sm:inline shrink-0">
              · {att.creatorName}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={capturing || playErr || captureDisabled}
            onClick={() => void handleCaptureCurrentFrame()}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#111113] disabled:opacity-45 cursor-pointer transition"
            title="将视频当前暂停画面截成图片，自动添加到上方「人工补充要求」截图给 AI 查看"
          >
            {capturing ? (
              <Loader2 className="w-3 h-3 animate-spin text-[#2563EB]" />
            ) : captureMsg ? (
              <Check className="w-3 h-3 text-emerald-600" />
            ) : (
              <Camera className="w-3 h-3 text-[#52525B]" />
            )}
            <span>{captureMsg ? '已截帧给 AI' : '截取当前帧给 AI'}</span>
          </button>
          <a
            href={downloadHref}
            download={att.name}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-medium text-[#52525B] hover:text-[#111113] transition"
            title="下载视频到本地"
          >
            <Download className="w-3 h-3" />
            <span>下载</span>
          </a>
        </div>
      </div>

      <div className="p-3 space-y-2">
        {playErr ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 flex items-center justify-between gap-2 flex-wrap text-xs text-amber-900">
            <span>当前浏览器无法直接解码该视频格式（如 HEVC / 非标准编码），请下载后使用本地播放器观看。</span>
            <a
              href={downloadHref}
              download={att.name}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white border border-amber-300 text-amber-900 font-medium hover:bg-amber-100 transition"
            >
              <Download className="w-3 h-3" />
              <span>下载本地观看</span>
            </a>
          </div>
        ) : (
          <video
            ref={videoRef}
            src={src}
            controls
            preload="metadata"
            playsInline
            onError={() => setPlayErr(true)}
            className="w-full max-h-[420px] rounded-lg bg-black border border-[#E4E4E7]"
          />
        )}
        {captureMsg && (
          <div className="text-[11px] text-emerald-700 font-medium">{captureMsg}</div>
        )}
        {captureErr && (
          <div className="text-[11px] text-rose-600">{captureErr}</div>
        )}
      </div>
    </div>
  );
});

const YunxiaoAttachmentsSection = memo(function YunxiaoAttachmentsSection({
  workitemId,
  attachments,
  visible = true,
  captureDisabled = false,
  onPreviewImg,
  onCaptureVideoFrame,
}: {
  workitemId: string;
  attachments: YunxiaoAttachmentItem[];
  visible?: boolean;
  captureDisabled?: boolean;
  onPreviewImg: (url: string) => void;
  onCaptureVideoFrame: (dataUrl: string, frameName: string) => Promise<void>;
}) {
  if (!attachments || attachments.length === 0) return null;

  const videos = attachments.filter((a) => VIDEO_EXTS.has(getAttachmentExt(a)));
  const images = attachments.filter((a) => IMAGE_EXTS.has(getAttachmentExt(a)));
  const audios = attachments.filter((a) => AUDIO_EXTS.has(getAttachmentExt(a)));
  const others = attachments.filter((a) => {
    const ext = getAttachmentExt(a);
    return !VIDEO_EXTS.has(ext) && !IMAGE_EXTS.has(ext) && !AUDIO_EXTS.has(ext);
  });

  return (
    <section className="rounded-xl border border-[#E4E4E7] bg-white p-3.5 md:p-5 space-y-3.5">
      <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[#F0F0F2] pb-2.5">
        <div className="flex items-center gap-2">
          <Paperclip className="w-3.5 h-3.5 text-[#52525B]" />
          <h3 className="text-[13.5px] font-semibold text-[#111113] tracking-[-0.01em]">
            云效原单附件
          </h3>
          <span className="px-2 py-0.5 rounded bg-[#F4F4F5] text-[11px] font-mono text-[#71717A] tabular-nums">
            {attachments.length} 个
          </span>
        </div>
        {videos.length > 0 && (
          <span className="text-[11px] text-[#71717A]">
            支持在线播放与拖动进度；暂停在问题画面点「截取当前帧给 AI」即可发给 AI 分析
          </span>
        )}
      </div>

      {videos.length > 0 && (
        <div className="space-y-3">
          {videos.map((att) => (
            <VideoAttachmentCard
              key={att.id}
              workitemId={workitemId}
              att={att}
              visible={visible}
              captureDisabled={captureDisabled}
              onCaptureFrame={onCaptureVideoFrame}
            />
          ))}
        </div>
      )}

      {images.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
          {images.map((att) => {
            const src = getAttachmentProxyUrl(workitemId, att);
            const sizeLabel = formatBytes(att.size);
            return (
              <div
                key={att.id}
                className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-2 space-y-1.5"
              >
                <img
                  src={src}
                  alt={att.name}
                  onClick={() => onPreviewImg(src)}
                  className="w-full h-32 object-contain rounded-md bg-white cursor-zoom-in"
                />
                <div className="flex items-center justify-between gap-1.5 text-[11px]">
                  <span className="text-[#3F3F46] truncate" title={att.name}>
                    {att.name}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {sizeLabel && <span className="text-[#71717A] font-mono text-[10px]">{sizeLabel}</span>}
                    <a
                      href={`${src}?download=1`}
                      download={att.name}
                      className="p-0.5 rounded text-[#71717A] hover:text-[#111113] transition"
                      title="下载图片"
                    >
                      <Download className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {audios.length > 0 && (
        <div className="space-y-2">
          {audios.map((att) => {
            const src = getAttachmentProxyUrl(workitemId, att);
            return (
              <div
                key={att.id}
                className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3.5 py-2.5 space-y-2"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-[#111113] truncate">{att.name}</span>
                  <a
                    href={`${src}?download=1`}
                    download={att.name}
                    className="inline-flex items-center gap-1 text-[11px] text-[#52525B] hover:text-[#111113]"
                  >
                    <Download className="w-3 h-3" />
                    <span>下载</span>
                  </a>
                </div>
                <audio src={src} controls preload="metadata" className="w-full h-9" />
              </div>
            );
          })}
        </div>
      )}

      {others.length > 0 && (
        <div className="space-y-1.5">
          {others.map((att) => {
            const src = getAttachmentProxyUrl(workitemId, att);
            const ext = getAttachmentExt(att);
            const sizeLabel = formatBytes(att.size);
            const isPdf = ext === 'pdf';
            return (
              <div
                key={att.id}
                className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3 py-2 flex items-center justify-between gap-2"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <FileCode2 className="w-3.5 h-3.5 text-[#52525B] shrink-0" />
                  {ext && (
                    <span className="px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#52525B] font-mono text-[10px] uppercase shrink-0">
                      {ext}
                    </span>
                  )}
                  <span className="text-xs font-medium text-[#111113] truncate" title={att.name}>
                    {att.name}
                  </span>
                  {sizeLabel && (
                    <span className="text-[11px] font-mono text-[#71717A] shrink-0">{sizeLabel}</span>
                  )}
                  {att.creatorName && (
                    <span className="text-[11px] text-[#71717A] hidden sm:inline shrink-0">
                      · {att.creatorName}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {isPdf && (
                    <a
                      href={src}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] text-[#3F3F46] transition"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>预览</span>
                    </a>
                  )}
                  <a
                    href={`${src}?download=1`}
                    download={att.name}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] text-[#3F3F46] transition"
                  >
                    <Download className="w-3 h-3" />
                    <span>下载</span>
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});

const DescriptionSection = memo(function DescriptionSection({
  detail,
  onEditLocalTask,
  localBusy,
  onPreviewImg,
}: {
  localBusy: boolean;
  detail: WorkitemDetail;
  onEditLocalTask: (detail: WorkitemDetail) => void;
  onPreviewImg: (url: string) => void;
}) {
  if (detail.isTestcase) {
    const labels = detail.testcaseLabels || [];
    const steps = detail.testcaseSteps || [];
    return (
      <section className="rounded-xl border border-[#E4E4E7] bg-white p-3.5 md:p-5 space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[#F0F0F2] pb-2.5">
          <div className="flex items-center gap-2">
            <h3 className="text-[13.5px] font-semibold text-[#111113] tracking-[-0.01em]">
              测试用例详情
            </h3>
            <span className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-sky-700 text-[10.5px] font-medium">
              只读
            </span>
          </div>
          <div className="flex items-center gap-x-3 gap-y-1.5 flex-wrap text-xs text-[#71717A]">
            {detail.directoryName && <span>目录：{detail.directoryName}</span>}
            {detail.testcaseType && <span>类型：{detail.testcaseType}</span>}
            {detail.priority && detail.priority !== '-' && <span>优先级：{detail.priority}</span>}
            <span>负责人：{detail.assignedToName || '-'}</span>
            {labels.length > 0 && (
              <span className="inline-flex items-center gap-1">
                {labels.map((lbl) => (
                  <span
                    key={lbl.id || lbl.name}
                    className="px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#3F3F46] text-[10.5px] font-medium"
                  >
                    {lbl.name}
                  </span>
                ))}
              </span>
            )}
          </div>
        </div>

        {/* 前置条件 */}
        <div className="space-y-1.5">
          <div className="text-xs font-semibold text-[#3F3F46]">前置条件</div>
          <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3.5 py-2.5 text-xs text-[#27272A] leading-relaxed">
            {detail.preConditionMarkdown?.trim() ? (
              <MarkdownView content={detail.preConditionMarkdown} onPreviewImg={onPreviewImg} />
            ) : (
              <span className="text-[#71717A] italic">（无前置条件）</span>
            )}
          </div>
        </div>

        {/* 测试步骤与预期结果 */}
        {detail.stepsMode === 'STEP' && steps.length > 0 ? (
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-[#3F3F46]">测试步骤与预期结果</div>
            <div className="rounded-lg border border-[#E4E4E7] overflow-x-auto">
              <table className="w-full min-w-[440px] sm:min-w-0 text-xs border-collapse">
                <thead>
                  <tr className="bg-[#FAFAFA] border-b border-[#E4E4E7] text-left text-[11px] font-semibold text-[#52525B]">
                    <th className="w-10 px-3 py-2 text-center">#</th>
                    <th className="w-1/2 px-3 py-2 border-l border-[#E4E4E7]">操作步骤</th>
                    <th className="w-1/2 px-3 py-2 border-l border-[#E4E4E7]">预期结果</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F0F0F2]">
                  {steps.map((s) => (
                    <tr key={s.index} className="align-top">
                      <td className="px-3 py-2.5 text-center font-mono text-[#71717A]">
                        {s.index}
                      </td>
                      <td className="px-3 py-2.5 border-l border-[#F0F0F2]">
                        <MarkdownView content={s.step || '（无）'} onPreviewImg={onPreviewImg} />
                      </td>
                      <td className="px-3 py-2.5 border-l border-[#F0F0F2]">
                        <MarkdownView content={s.expected || '（无）'} onPreviewImg={onPreviewImg} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-[#3F3F46]">测试步骤</div>
              <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3.5 py-2.5 text-xs text-[#27272A] leading-relaxed min-h-[84px]">
                {detail.stepContentMarkdown?.trim() ? (
                  <MarkdownView content={detail.stepContentMarkdown} onPreviewImg={onPreviewImg} />
                ) : (
                  <span className="text-[#71717A] italic">（未填写测试步骤）</span>
                )}
              </div>
            </div>
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-[#3F3F46]">预期结果</div>
              <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3.5 py-2.5 text-xs text-[#27272A] leading-relaxed min-h-[84px]">
                {detail.expectedResultMarkdown?.trim() ? (
                  <MarkdownView
                    content={detail.expectedResultMarkdown}
                    onPreviewImg={onPreviewImg}
                  />
                ) : (
                  <span className="text-[#71717A] italic">（未填写预期结果）</span>
                )}
              </div>
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="rounded-xl border border-[#E4E4E7] bg-white p-3.5 md:p-5 space-y-3.5">
      <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[#F0F0F2] pb-2.5">
        <h3 className="text-[13.5px] font-semibold text-[#111113] tracking-[-0.01em]">
          {detail.isLocal ? '本地任务描述' : '需求 / 缺陷描述'}
        </h3>
        <div className="flex items-center gap-x-3 gap-y-1.5 flex-wrap text-xs text-[var(--ink-muted)]">
          {detail.isLocal ? (
            <>
              <span>优先级：{detail.priority}</span>
              <span>更新 {formatDateTime(detail.updatedAt)}</span>
              <button type="button" disabled={localBusy} onClick={() => onEditLocalTask(detail)}
                className="disabled:opacity-50 inline-flex items-center gap-1 rounded-md px-2 py-1 text-[var(--accent)] hover:bg-[var(--accent-soft)] cursor-pointer">
                <Pencil size={12} /> 编辑
              </button>
            </>
          ) : <span>创建人：{detail.creatorName || '-'}</span>}
          {!detail.isLocal && (
            <span
              className={`inline-flex items-center gap-1 ${
                detail.verifierName ? 'text-emerald-700 font-medium' : 'text-[#71717A]'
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
          {!detail.isLocal && detail.participantNames && detail.participantNames.length > 0 && (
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
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#F4F4F5] text-[#52525B] text-[11px] font-medium">
              <ImageIcon className="w-3 h-3 text-[#71717A]" />
              含 {detail.images.length} 张截图（AI 可直读）
            </span>
          )}
          {detail.attachments && detail.attachments.length > 0 && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#EFF6FF] text-[#2563EB] text-[11px] font-medium">
              <Paperclip className="w-3 h-3" />
              含 {detail.attachments.length} 个原单附件
            </span>
          )}
        </div>
      </div>

      {detail.descriptionMarkdown.trim() ? (
        <MarkdownView content={detail.descriptionMarkdown} onPreviewImg={onPreviewImg} />
      ) : detail.isLocal ? (
        <div className="text-xs text-[var(--ink-muted)]">
          暂无描述
          <button type="button" disabled={localBusy} onClick={() => onEditLocalTask(detail)}
            className="disabled:opacity-50 ml-2 py-1 text-[var(--accent)] hover:underline cursor-pointer">补充描述</button>
        </div>
      ) : (
        <div className="text-xs text-[#71717A] italic">
          该工作项正文为空，可查看下方评论或在上方「人工补充要求」中补充说明、粘贴截图或上传附件。
        </div>
      )}

      {(() => {
        const extraImages = detail.images.filter(
          (img) => !isImageAlreadyInMarkdown(detail.descriptionMarkdown, img)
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
                className="rounded-lg border border-[#E4E4E7] max-h-40 object-contain bg-[#FAFAFA] cursor-zoom-in"
              />
            ))}
          </div>
        );
      })()}
    </section>
  );
});

type CommentActivityTab = 'all' | 'comments' | 'activities';

function formatActivityTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const CommentsSection = memo(function CommentsSection({
  workitemId,
  comments,
  activities = [],
  isLocal,
  onPreviewImg,
  onPostComment,
}: {
  workitemId: string;
  comments: WorkitemDetail['comments'];
  activities?: WorkitemDetail['activities'];
  isLocal?: boolean;
  onPreviewImg: (url: string) => void;
  onPostComment: (workitemId: string, content: string) => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<CommentActivityTab>('all');
  const [commentInput, setCommentInput] = useState('');
  const [posting, setPosting] = useState(false);
  const [commentErr, setCommentErr] = useState('');

  const handleSubmitComment = async () => {
    const submitted = commentInput.trim();
    if (posting || !submitted) return;
    setPosting(true);
    setCommentErr('');
    try {
      await onPostComment(workitemId, submitted);
      setCommentInput((prev) => (prev.trim() === submitted ? '' : prev));
    } catch (e) {
      setCommentErr(e instanceof Error ? e.message : String(e));
    } finally {
      setPosting(false);
    }
  };

  const sortedComments = useMemo(
    () => [...comments].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
    [comments]
  );

  const mergedTimeline = useMemo(() => {
    type TimelineItem =
      | { kind: 'comment'; time: number; key: string; comment: WorkitemDetail['comments'][number] }
      | { kind: 'activity'; time: number; key: string; activity: NonNullable<WorkitemDetail['activities']>[number] };
    const items: TimelineItem[] = [];
    for (const c of sortedComments) {
      items.push({ kind: 'comment', time: c.createdAt || 0, key: `c-${c.id}`, comment: c });
    }
    for (const a of activities) {
      items.push({ kind: 'activity', time: a.eventTime || 0, key: `a-${a.id}`, activity: a });
    }
    items.sort((x, y) => y.time - x.time);
    return items;
  }, [sortedComments, activities]);

  const isLocalActivityOnly = Boolean(isLocal && comments.length === 0);
  const showTabs = !isLocalActivityOnly && (!isLocal || activities.length > 0);
  const effectiveTab: CommentActivityTab = isLocalActivityOnly
    ? 'activities'
    : showTabs
      ? activeTab
      : 'comments';
  const totalCount = comments.length + activities.length;

  const renderCommentCard = (c: WorkitemDetail['comments'][number], reactKey?: string) => {
    const extraImages = c.images.filter((img) => !isImageAlreadyInMarkdown(c.content, img));
    return (
      <div
        key={reactKey || c.id}
        data-testid={`workitem-comment-${c.id}`}
        className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-3.5 space-y-1.5"
      >
        <div className="flex items-center justify-between gap-2 text-[11px] text-[#71717A]">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-[#EFF6FF] border border-[#BFDBFE] text-[11px] font-semibold leading-none whitespace-nowrap overflow-hidden select-none text-[#2563EB] shrink-0">
              {formatAvatarInitial(c.authorName, '?')}
            </span>
            <span className="font-semibold text-[#111113] truncate">{c.authorName}</span>
            <span className="px-1.5 py-0.25 rounded bg-white border border-[#E4E4E7] text-[10px] text-[#71717A] shrink-0">
              评论
            </span>
          </div>
          <span className="font-mono tabular-nums shrink-0">
            {c.createdAt ? formatActivityTime(c.createdAt) : ''}
          </span>
        </div>
        <div className="text-xs text-[#3F3F46] leading-relaxed">
          <MarkdownView content={c.content} onPreviewImg={onPreviewImg} />
        </div>
        {extraImages.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {extraImages.map((img) => (
              <img
                key={img.fileId}
                src={img.proxyUrl}
                alt={img.name}
                onClick={() => onPreviewImg(img.proxyUrl)}
                className="rounded-md border border-[#E4E4E7] max-h-32 cursor-zoom-in bg-white"
              />
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderActivityRow = (
    act: NonNullable<WorkitemDetail['activities']>[number],
    showConnector: boolean,
    reactKey?: string
  ) => (
    <div
      key={reactKey || act.id}
      data-testid={`workitem-activity-${act.id}`}
      className="relative flex items-start gap-2.5 pl-1 py-1.5"
    >
      {showConnector && (
        <span
          aria-hidden="true"
          className="absolute left-[15.5px] top-7 bottom-0 w-px bg-[#E4E4E7]"
        />
      )}
      <span className="relative z-10 inline-flex items-center justify-center w-6 h-6 rounded-full bg-[#F4F4F5] border border-[#E4E4E7] text-[11px] font-medium leading-none whitespace-nowrap overflow-hidden select-none text-[#52525B] shrink-0 mt-0.5">
        {formatAvatarInitial(act.operatorName, '系')}
      </span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-2 flex-wrap text-[11.5px]">
          <span className="font-medium text-[#111113]">{act.operatorName || '系统'}</span>
          <span className="font-mono text-[11px] text-[#71717A] tabular-nums">
            {formatActivityTime(act.eventTime)}
          </span>
        </div>
        <div className="text-xs text-[#52525B] leading-relaxed break-words">
          {act.summary}
        </div>
      </div>
    </div>
  );

  return (
    <section
      data-testid="workitem-comments-activities-section"
      className="rounded-xl border border-[#E4E4E7] bg-white p-3.5 md:p-5 space-y-3.5"
    >
      <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[#F0F0F2] pb-2.5">
        <div className="flex items-center gap-3 flex-wrap">
          <h3 className="text-[13.5px] font-semibold text-[#111113] tracking-[-0.01em]">
            {isLocalActivityOnly ? '任务动态' : showTabs ? '动态与评论' : '云效评论'}
          </h3>
          {showTabs && (
            <div className="inline-flex items-center rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-0.5 text-[11px]">
              <button
                type="button"
                data-testid="activity-tab-all"
                onClick={() => setActiveTab('all')}
                className={`px-2 py-0.5 rounded-md font-medium transition cursor-pointer ${
                  effectiveTab === 'all'
                    ? 'bg-white text-[#111113] shadow-xs'
                    : 'text-[#71717A] hover:text-[#111113]'
                }`}
              >
                全部{totalCount > 0 ? ` · ${totalCount}` : ''}
              </button>
              <button
                type="button"
                data-testid="activity-tab-comments"
                onClick={() => setActiveTab('comments')}
                className={`px-2 py-0.5 rounded-md font-medium transition cursor-pointer ${
                  effectiveTab === 'comments'
                    ? 'bg-white text-[#111113] shadow-xs'
                    : 'text-[#71717A] hover:text-[#111113]'
                }`}
              >
                评论{comments.length > 0 ? ` · ${comments.length}` : ''}
              </button>
              <button
                type="button"
                data-testid="activity-tab-activities"
                onClick={() => setActiveTab('activities')}
                className={`px-2 py-0.5 rounded-md font-medium transition cursor-pointer ${
                  effectiveTab === 'activities'
                    ? 'bg-white text-[#111113] shadow-xs'
                    : 'text-[#71717A] hover:text-[#111113]'
                }`}
              >
                动态{activities.length > 0 ? ` · ${activities.length}` : ''}
              </button>
            </div>
          )}
        </div>
        <span className="px-2 py-0.5 rounded bg-[#F4F4F5] text-[11px] font-mono text-[#71717A] tabular-nums">
          {effectiveTab === 'activities'
            ? `${activities.length} 条动态`
            : effectiveTab === 'comments'
              ? `${comments.length} 条评论`
              : `${totalCount} 条`}
        </span>
      </div>

      {effectiveTab === 'comments' ? (
        sortedComments.length === 0 ? (
          <div className="text-xs text-[#71717A]">暂无评论</div>
        ) : (
          <div className="space-y-2.5">{sortedComments.map((c) => renderCommentCard(c, `c-${c.id}`))}</div>
        )
      ) : effectiveTab === 'activities' ? (
        activities.length === 0 ? (
          <div className="text-xs text-[#71717A]">暂无动态记录</div>
        ) : (
          <div className="space-y-1">
            {activities.map((act, idx) => renderActivityRow(act, idx < activities.length - 1, `a-${act.id}`))}
          </div>
        )
      ) : mergedTimeline.length === 0 ? (
        <div className="text-xs text-[#71717A]">暂无动态与评论</div>
      ) : (
        <div className="space-y-2.5">
          {mergedTimeline.map((entry, idx) =>
            entry.kind === 'comment'
              ? renderCommentCard(entry.comment, entry.key)
              : renderActivityRow(
                  entry.activity,
                  idx < mergedTimeline.length - 1 && mergedTimeline[idx + 1]?.kind === 'activity',
                  entry.key
                )
          )}
        </div>
      )}

      {!isLocal && (
        <div className="pt-3 border-t border-[#F0F0F2] space-y-2">
          <div className="flex gap-2">
            <input
              type="text"
              value={commentInput}
              disabled={posting}
              onChange={(e) => setCommentInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSubmitComment();
                }
              }}
              placeholder="直接发表一条评论到云效工作项..."
              className="flex-1 bg-[#FAFAFA] border border-[#E4E4E7] rounded-md px-3 py-1.5 text-xs text-[#111113] placeholder:text-[#71717A] focus:outline-none focus:border-[#18181B] focus:bg-white transition disabled:opacity-60"
            />
            <button
              type="button"
              disabled={posting || !commentInput.trim()}
              onClick={() => void handleSubmitComment()}
              className="btn-primary px-3.5 py-1.5 text-xs"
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
  contextScopeKey,
  contextScopeKind,
  contextScopeHint,
  userNotes,
  userImages,
  userAttachments,
  hasPendingContextSync = false,
  notesConflict = null,
  quickPromptPresets,
  flushPendingNotesRef,
  onTrackScopeUpload,
  onManageQuickPrompts,
  onUserNotesChange,
  onUpdateConflictLocalNotes,
  onResolveNotesConflict,
  onAddUserImages,
  onRemoveUserImage,
  onAddUserAttachments,
  onRemoveUserAttachment,
  onPostComment,
  onEditLocalTask,
  localBusy = false,
  onUploadingChange,
  commandDeckBody,
  commandDeckFooter,
  narrowSummaryLabel,
}: TaskDetailPaneProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showAllPresets, setShowAllPresets] = useState(false);
  const [mobileFooterCollapsed, setMobileFooterCollapsed] = useState(false);
  const rootContainerRef = useRef<HTMLDivElement>(null);
  const mobileScrollHideRef = useRef(createMobileScrollHideState(false));
  const programmaticScrollUntilRef = useRef(0);

  // Close narrow/mobile Command Deck drawer when switching workitems or leaving Tab 01
  useEffect(() => {
    setDrawerOpen(false);
    mobileScrollHideRef.current = createMobileScrollHideState(false);
    programmaticScrollUntilRef.current = 0;
    setMobileFooterCollapsed(false);
  }, [detail.id]);

  useEffect(() => {
    if (!visible) setDrawerOpen(false);
  }, [visible]);

  useEffect(() => {
    if (drawerOpen && mobileFooterCollapsed) {
      mobileScrollHideRef.current = createMobileScrollHideState(false);
      setMobileFooterCollapsed(false);
    }
  }, [drawerOpen, mobileFooterCollapsed]);

  // Keep auto-hide reset strictly aligned with the `@[900px]` workspace container breakpoint
  useEffect(() => {
    const syncNarrowBreakpoint = () => {
      const width = rootContainerRef.current?.clientWidth || window.innerWidth;
      if (width >= 900 && mobileScrollHideRef.current.collapsed) {
        mobileScrollHideRef.current = createMobileScrollHideState(false);
        setMobileFooterCollapsed(false);
      }
    };
    const el = rootContainerRef.current;
    let ro: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncNarrowBreakpoint);
      ro.observe(el);
    }
    window.addEventListener('resize', syncNarrowBreakpoint, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncNarrowBreakpoint);
    };
  }, []);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);
  const descAnchorRef = useRef<HTMLDivElement>(null);
  const attAnchorRef = useRef<HTMLDivElement>(null);
  const commentAnchorRef = useRef<HTMLDivElement>(null);
  const [notesDraft, setNotesDraft] = useState(userNotes);
  const notesSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNotesRef = useRef<{ scopeKey: string; val: string; baseUserNotes: string } | null>(
    null
  );
  const notesDraftRef = useRef(notesDraft);
  notesDraftRef.current = notesDraft;
  const notesConflictRef = useRef(notesConflict);
  notesConflictRef.current = notesConflict;
  const activeScopeKeyRef = useRef(contextScopeKey);
  activeScopeKeyRef.current = contextScopeKey;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const previewDocSeqRef = useRef(0);
  const onUserNotesChangeRef = useRef(onUserNotesChange);
  onUserNotesChangeRef.current = onUserNotesChange;
  const onUpdateConflictLocalNotesRef = useRef(onUpdateConflictLocalNotes);
  onUpdateConflictLocalNotesRef.current = onUpdateConflictLocalNotes;
  const onAddUserImagesRef = useRef(onAddUserImages);
  onAddUserImagesRef.current = onAddUserImages;
  const onAddUserAttachmentsRef = useRef(onAddUserAttachments);
  onAddUserAttachmentsRef.current = onAddUserAttachments;
  const onTrackScopeUploadRef = useRef(onTrackScopeUpload);
  onTrackScopeUploadRef.current = onTrackScopeUpload;
  const isScopeLoading = contextScopeKind === 'loading';

  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const lightboxItems = useMemo<LightboxImageItem[]>(() => {
    const items: LightboxImageItem[] = [];
    const seen = new Set<string>();
    const pushUnique = (src?: string, caption?: string) => {
      if (!src || seen.has(src)) return;
      seen.add(src);
      items.push({ src, caption });
    };
    for (const img of userImages) {
      pushUnique(img.url, img.name);
    }
    for (const mdImg of extractPreviewImagesFromMarkdown(detail.descriptionMarkdown || '')) {
      pushUnique(mdImg.src, mdImg.caption);
    }
    for (const img of detail.images || []) {
      pushUnique(img.proxyUrl, img.name);
    }
    for (const att of detail.attachments || []) {
      const ext = (att.suffix || att.name.split('.').pop() || '').toLowerCase();
      if (/^(png|jpe?g|gif|webp|bmp|svg)$/.test(ext)) {
        pushUnique(att.proxyUrl || att.url, att.name);
      }
    }
    for (const c of detail.comments || []) {
      for (const mdImg of extractPreviewImagesFromMarkdown(c.content || '')) {
        pushUnique(mdImg.src, mdImg.caption);
      }
      for (const img of c.images || []) {
        pushUnique(img.proxyUrl, img.name);
      }
    }
    return items;
  }, [userImages, detail.descriptionMarkdown, detail.images, detail.attachments, detail.comments]);
  const [previewDoc, setPreviewDoc] = useState<{
    name: string;
    charCount: number;
    content: string;
    truncated: boolean;
  } | null>(null);
  const [loadingDocPreview, setLoadingDocPreview] = useState(false);

  const [uploadingCount, setUploadingCount] = useState(0);
  const uploading = uploadingCount > 0;
  useEffect(() => {
    onUploadingChange?.(uploading);
  }, [uploading, onUploadingChange]);
  useEffect(() => {
    return () => {
      onUploadingChange?.(false);
    };
  }, [onUploadingChange]);
  const [uploadErr, setUploadErr] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);

  const commitPendingNotesSync = useCallback(() => {
    if (notesSyncTimerRef.current) {
      clearTimeout(notesSyncTimerRef.current);
      notesSyncTimerRef.current = null;
    }
    if (pendingNotesRef.current) {
      const { scopeKey, val, baseUserNotes } = pendingNotesRef.current;
      pendingNotesRef.current = null;
      if (scopeKey && !scopeKey.startsWith('loading:')) {
        onUserNotesChangeRef.current(scopeKey, val, baseUserNotes);
      }
    }
  }, []);

  useEffect(() => {
    if (!flushPendingNotesRef) return;
    flushPendingNotesRef.current = commitPendingNotesSync;
    return () => {
      if (flushPendingNotesRef.current === commitPendingNotesSync) {
        flushPendingNotesRef.current = null;
      }
    };
  }, [flushPendingNotesRef, commitPendingNotesSync]);

  // Sync draft when switching scope or when parent hydrates notes (NEVER overwrite active pending edits or unresolved conflict draft!)
  useEffect(() => {
    if (notesConflict) {
      if (pendingNotesRef.current?.scopeKey === contextScopeKey) {
        // Promote newer keystrokes typed during the 400ms debounce while an earlier save hit 409
        const newerVal = pendingNotesRef.current.val;
        if (notesSyncTimerRef.current) {
          clearTimeout(notesSyncTimerRef.current);
          notesSyncTimerRef.current = null;
        }
        pendingNotesRef.current = null;
        setNotesDraft(newerVal);
        if (newerVal !== notesConflict.localNotes) {
          onUpdateConflictLocalNotesRef.current?.(contextScopeKey, newerVal);
        }
        return;
      }
      setNotesDraft(notesConflict.localNotes);
      return;
    }
    if (pendingNotesRef.current?.scopeKey === contextScopeKey) return;
    setNotesDraft(userNotes);
  }, [contextScopeKey, userNotes, notesConflict]);

  // Reset left-side reading scroll and image lightbox ONLY when switching workitems (keep reading position when switching AI sessions)
  useEffect(() => {
    setPreviewImg(null);
    savedScrollTopRef.current = 0;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [detail.id]);

  // Reset supplement transient UI state on scope switch and flush any pending draft strictly to its ORIGINAL scopeKey
  useEffect(() => {
    previewDocSeqRef.current += 1;
    setUploadErr('');
    setDragOver(false);
    setPreviewDoc(null);
    setLoadingDocPreview(false);
    return () => {
      commitPendingNotesSync();
    };
  }, [contextScopeKey, commitPendingNotesSync]);

  // Flush pending notes & close portaled overlays when tab is hidden; restore scroll position when returning to Tab 01
  useEffect(() => {
    if (!visible) {
      commitPendingNotesSync();
      previewDocSeqRef.current += 1;
      setPreviewImg(null);
      setPreviewDoc(null);
      setLoadingDocPreview(false);
      return;
    }
    requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (el && savedScrollTopRef.current > 0) {
        programmaticScrollUntilRef.current = Date.now() + 200;
        el.scrollTop = savedScrollTopRef.current;
      }
    });
  }, [visible, commitPendingNotesSync]);

  // Close document preview modal on Escape (ImageLightbox handles its own Escape)
  const previewBackdropDownRef = useRef(false);
  useEffect(() => {
    if (!previewDoc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPreviewDoc(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [previewDoc]);

  const flushNotes = (val: string, immediate = false) => {
    const scopeKey = contextScopeKey;
    if (!scopeKey || scopeKey.startsWith('loading:')) return;
    // While an explicit multi-tab text conflict is unresolved, keep local edits strictly in conflict buffer
    // and NEVER auto-write until the user explicitly chooses "保留我的草稿并保存" or "采用云端最新内容".
    if (notesConflictRef.current) {
      if (notesSyncTimerRef.current) {
        clearTimeout(notesSyncTimerRef.current);
        notesSyncTimerRef.current = null;
      }
      pendingNotesRef.current = null;
      onUpdateConflictLocalNotes?.(scopeKey, val);
      return;
    }
    // Capture the exact pre-edit text visible to the user when starting an edit burst and preserve it
    // across the entire 400ms debounce so a concurrent SSE update from another tab NEVER advances the baseline!
    const capturedBase =
      pendingNotesRef.current?.scopeKey === scopeKey
        ? pendingNotesRef.current.baseUserNotes
        : notesDraftRef.current;
    if (notesSyncTimerRef.current) {
      clearTimeout(notesSyncTimerRef.current);
      notesSyncTimerRef.current = null;
    }
    if (immediate) {
      pendingNotesRef.current = null;
      onUserNotesChange(scopeKey, val, capturedBase);
    } else {
      pendingNotesRef.current = { scopeKey, val, baseUserNotes: capturedBase };
      notesSyncTimerRef.current = setTimeout(() => {
        notesSyncTimerRef.current = null;
        const pending = pendingNotesRef.current;
        if (pending?.scopeKey === scopeKey) {
          pendingNotesRef.current = null;
          onUserNotesChangeRef.current(scopeKey, pending.val, pending.baseUserNotes);
        } else {
          onUserNotesChangeRef.current(scopeKey, val, capturedBase);
        }
      }, 400);
    }
  };

  const handleMixedFiles = (files: File[]) => {
    const targetScopeKey = activeScopeKeyRef.current;
    if (files.length === 0 || !targetScopeKey || targetScopeKey.startsWith('loading:')) return;
    setUploadingCount((c) => c + 1);
    setUploadErr('');
    const uploadTask = (async () => {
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
        if (activeScopeKeyRef.current === targetScopeKey) {
          setUploadErr(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (uploadedImgs.length > 0) onAddUserImagesRef.current(targetScopeKey, uploadedImgs);
        if (uploadedDocs.length > 0) onAddUserAttachmentsRef.current(targetScopeKey, uploadedDocs);
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    })();
    onTrackScopeUploadRef.current?.(targetScopeKey, uploadTask);
    return uploadTask;
  };

  const handleCaptureVideoFrame = useCallback(async (dataUrl: string, frameName: string) => {
    const targetScopeKey = activeScopeKeyRef.current;
    if (!targetScopeKey || targetScopeKey.startsWith('loading:')) {
      throw new Error('正在加载会话上下文，请稍后再试');
    }
    setUploadingCount((c) => c + 1);
    let uploadErrCaught: unknown = null;
    const uploadTask = (async () => {
      try {
        const res = await api.uploadImage(dataUrl, frameName);
        onAddUserImagesRef.current(targetScopeKey, [res.image]);
      } catch (err) {
        uploadErrCaught = err;
      } finally {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    })();
    onTrackScopeUploadRef.current?.(targetScopeKey, uploadTask);
    await uploadTask;
    if (uploadErrCaught) throw uploadErrCaught;
  }, []);

  const handlePaste = (e: React.ClipboardEvent) => {
    if (isScopeLoading) return;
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
    if (isScopeLoading) return;
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) {
      void handleMixedFiles(files);
    }
  };

  const handlePreviewDoc = async (filename: string) => {
    const seq = ++previewDocSeqRef.current;
    const targetScopeKey = contextScopeKey;
    setLoadingDocPreview(true);
    setUploadErr('');
    try {
      const res = await api.previewUploadedFile(filename);
      if (
        seq !== previewDocSeqRef.current ||
        activeScopeKeyRef.current !== targetScopeKey ||
        !visibleRef.current
      ) {
        return;
      }
      setPreviewDoc({
        name: res.name,
        charCount: res.charCount,
        content: res.content,
        truncated: res.truncated,
      });
    } catch (e) {
      if (seq === previewDocSeqRef.current && activeScopeKeyRef.current === targetScopeKey) {
        setUploadErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (seq === previewDocSeqRef.current) {
        setLoadingDocPreview(false);
      }
    }
  };

  const allPresets =
    quickPromptPresets ??
    (detail.isTestcase ? DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS : DEFAULT_QUICK_PROMPT_PRESETS);
  const visiblePresets = showAllPresets ? allPresets : allPresets.slice(0, 6);
  const supplementsTotal =
    (notesDraft.trim() ? 1 : 0) + userImages.length + userAttachments.length;

  return (
    <div
      ref={rootContainerRef}
      className="relative flex-1 flex flex-col @[900px]:flex-row min-h-0 overflow-hidden"
    >
      {/* Left Primary Spec / Testcase Reading Surface (Full-height independent scroll) */}
      <div
        ref={scrollContainerRef}
        onTouchStart={() => {
          programmaticScrollUntilRef.current = 0;
        }}
        onWheel={() => {
          programmaticScrollUntilRef.current = 0;
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientHeight > 0) {
            savedScrollTopRef.current = el.scrollTop;
            const containerWidth = rootContainerRef.current?.clientWidth || window.innerWidth;
            const now = Date.now();
            const res = stepMobileScrollHide(mobileScrollHideRef.current, {
              scrollTop: el.scrollTop,
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
              now,
              isMobile: containerWidth < 900,
              isFocused: drawerOpen,
              programmatic: now < programmaticScrollUntilRef.current,
            });
            mobileScrollHideRef.current = res.next;
            if (res.changed) {
              setMobileFooterCollapsed(res.next.collapsed);
            }
          }
        }}
        className={`flex-1 min-w-0 overflow-y-auto px-3.5 py-3.5 md:px-6 md:py-5 ${
          mobileFooterCollapsed ? 'pb-16 @[900px]:pb-5' : ''
        }`}
        style={{ backgroundColor: 'var(--surface-editor)' }}
      >
        <div className="max-w-[920px] space-y-5 animate-panel-enter">
          {/* Quick Section Anchor Strip + Creation / Update Timestamps */}
          <div
            className="flex items-center justify-between gap-3 flex-wrap pb-2.5 text-[12px] font-medium"
            style={{
              borderBottom: '1px solid var(--line-subtle)',
              color: 'var(--ink-secondary)',
            }}
          >
            <div className="flex items-center gap-4">
              <button
                type="button"
                onClick={() => {
                  programmaticScrollUntilRef.current = Date.now() + 800;
                  descAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
                className="hover:underline cursor-pointer"
                style={{ color: 'var(--ink-primary)' }}
              >
                {detail.isTestcase ? '用例步骤与预期' : '原单正文'}
              </button>
              {detail.attachments.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    programmaticScrollUntilRef.current = Date.now() + 800;
                    attAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }}
                  className="hover:underline cursor-pointer inline-flex items-center gap-1"
                >
                  <span>附件</span>
                  <span className="font-mono text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                    {detail.attachments.length}
                  </span>
                </button>
              )}
              {!detail.isTestcase && (
                <button
                  type="button"
                  onClick={() => {
                    programmaticScrollUntilRef.current = Date.now() + 800;
                    commentAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }}
                  className="hover:underline cursor-pointer inline-flex items-center gap-1"
                >
                  <span>{detail.isLocal && detail.comments.length === 0 ? '动态' : '动态与评论'}</span>
                  <span className="font-mono text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                    {detail.comments.length + (detail.activities?.length || 0)}
                  </span>
                </button>
              )}
            </div>

            {!detail.isLocal && (detail.createdAt > 0 || detail.updatedAt > 0) && (
              <div
                className="inline-flex items-center gap-2 text-[11px] font-normal font-mono tabular-nums flex-wrap"
                style={{ color: 'var(--ink-muted)' }}
                title={formatItemTimestampsTooltip(detail.createdAt, detail.updatedAt)}
              >
                <Clock className="w-3 h-3 shrink-0 opacity-75" />
                {detail.createdAt > 0 && <span>创建 {formatDateTime(detail.createdAt)}</span>}
                {detail.updatedAt > 0 &&
                  (!detail.createdAt || Math.abs(detail.updatedAt - detail.createdAt) >= 60_000) && (
                    <>
                      {detail.createdAt > 0 && <span className="opacity-50">·</span>}
                      <span>更新 {formatDateTime(detail.updatedAt)}</span>
                    </>
                  )}
              </div>
            )}
          </div>

          {/* Original Requirement / Testcase Steps */}
          <div ref={descAnchorRef}>
            <DescriptionSection detail={detail} localBusy={localBusy} onPreviewImg={setPreviewImg} onEditLocalTask={onEditLocalTask} />
          </div>

          {/* Yunxiao Workitem Attachments (videos, images, audio, files) */}
          <div ref={attAnchorRef}>
            <YunxiaoAttachmentsSection
              workitemId={detail.id}
              attachments={detail.attachments}
              visible={visible}
              captureDisabled={isScopeLoading}
              onPreviewImg={setPreviewImg}
              onCaptureVideoFrame={handleCaptureVideoFrame}
            />
          </div>

          {/* Comments & Activities (Projex & local tasks only; Testhub v1 is read-only) */}
          {!detail.isTestcase && (
            <div ref={commentAnchorRef}>
              <CommentsSection
                key={detail.id}
                workitemId={detail.id}
                comments={detail.comments}
                activities={detail.activities}
                isLocal={detail.isLocal}
                onPreviewImg={setPreviewImg}
                onPostComment={onPostComment}
              />
            </div>
          )}
        </div>
      </div>

      {/* Narrow Backdrop when Command Deck Drawer is open (<900px workspace width) */}
      {drawerOpen && (
        <div
          data-codeup-overlay="true"
          className="@[900px]:hidden absolute inset-0 z-20 bg-black/25"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      {/* Right 348px AI Command Deck (Always docked >=900px; single mounted DOM slide-over <900px) */}
      <aside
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
        className={`w-full sm:w-[360px] @[900px]:w-[348px] max-w-full shrink-0 flex flex-col min-h-0 transition-transform duration-150 ${
          drawerOpen
            ? 'absolute inset-y-0 right-0 z-30 shadow-2xl translate-x-0 @[900px]:static @[900px]:shadow-none'
            : 'hidden @[900px]:flex'
        }`}
        style={{
          backgroundColor: dragOver ? 'var(--accent-soft)' : 'var(--surface-nav)',
          borderLeft: dragOver ? '2px dashed var(--accent)' : '1px solid var(--line)',
        }}
      >
        {/* Scrollable Deck Body: AI Supplements + Launch / Active Session Config */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* Section 1: AI Supplements (scoped per-session when a run is selected; task draft before first run) */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <h3
                  className="text-[12.5px] font-semibold tracking-tight truncate"
                  style={{ color: 'var(--ink-primary)' }}
                >
                  {contextScopeKind === 'run'
                    ? detail.isTestcase
                      ? '本会话测试补充'
                      : '本会话补充'
                    : detail.isTestcase
                      ? '给 AI 的测试补充'
                      : '给 AI 的补充'}
                </h3>
                <span
                  className="px-1.5 py-0.25 rounded text-[10px] font-medium shrink-0"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                  title={
                    contextScopeKind === 'run'
                      ? `仅作用于当前选中的会话${contextScopeHint ? `（${contextScopeHint}）` : ''}，不会影响其他会话`
                      : '最高优先级补充说明，启动首次会话时自动带入'
                  }
                >
                  {contextScopeKind === 'run' ? '仅当前会话' : '最高优先级'}
                </span>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {isScopeLoading ? (
                  <span className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                    切换中...
                  </span>
                ) : hasPendingContextSync ? (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium"
                    style={{
                      backgroundColor: 'var(--warning-soft)',
                      color: 'var(--warning)',
                    }}
                    title="当前会话会在下次追问或互审时自动同步你的最新补充"
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full"
                      style={{ backgroundColor: 'var(--warning)' }}
                    />
                    <span>待同步</span>
                  </span>
                ) : supplementsTotal > 0 ? (
                  <span className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                    已保存
                  </span>
                ) : null}

                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="@[900px]:hidden p-1 rounded-md hover:bg-[var(--surface-hover)] cursor-pointer"
                  style={{ color: 'var(--ink-muted)' }}
                  aria-label="关闭指挥台抽屉"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {notesConflict && (
              <div
                data-testid="run-notes-conflict-banner"
                className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 space-y-2 text-[11px] text-amber-950"
              >
                <div className="flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                  <div className="min-w-0 leading-relaxed">
                    <div className="font-semibold">另一窗口已更新本会话补充文字</div>
                    <div className="text-amber-800/90">
                      为防止静默覆盖，已暂存你当前的本地草稿；图片与附件仍可正常增删。
                    </div>
                  </div>
                </div>
                <div className="rounded border border-amber-200/80 bg-white/80 px-2 py-1.5 text-[10.5px] text-[#3F3F46] max-h-20 overflow-y-auto whitespace-pre-wrap break-words">
                  <span className="font-medium text-amber-900">云端最新内容：</span>
                  {notesConflict.serverNotes.trim() ? (
                    notesConflict.serverNotes
                  ) : (
                    <span className="italic text-[#71717A]">（另一窗口已清空文字）</span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => onResolveNotesConflict?.(contextScopeKey, 'keep_local')}
                    className="px-2 py-1 rounded-md bg-amber-600 hover:bg-amber-700 text-white font-medium transition cursor-pointer"
                  >
                    保留我的草稿并保存
                  </button>
                  <button
                    type="button"
                    onClick={() => onResolveNotesConflict?.(contextScopeKey, 'use_server')}
                    className="px-2 py-1 rounded-md border border-amber-300 bg-white hover:bg-amber-100 text-amber-900 font-medium transition cursor-pointer"
                  >
                    采用云端最新内容
                  </button>
                </div>
              </div>
            )}

            <textarea
              value={notesDraft}
              disabled={isScopeLoading}
              onChange={(e) => {
                const val = e.target.value;
                flushNotes(val, false);
                setNotesDraft(val);
              }}
              onBlur={() => {
                if (pendingNotesRef.current?.scopeKey === contextScopeKey) {
                  flushNotes(notesDraft, true);
                }
              }}
              rows={4}
              placeholder={
                isScopeLoading
                  ? '正在加载当前会话补充...'
                  : detail.isTestcase
                    ? '补充测试环境 URL、测试账号、前置数据或注意事项；支持 Ctrl+V 贴图、拖拽文档...'
                    : '补充修改约束、边界条件或需求重点；支持 Ctrl+V 贴图、拖拽 HTML/MD 文档...'
              }
              className="w-full min-h-[96px] rounded-lg px-3 py-2 text-[12.5px] resize-y leading-relaxed wb-input disabled:opacity-60"
            />

            {/* Compact Attachment / Paste / Clear Toolbar */}
            <div className="flex items-center justify-between gap-1.5 flex-wrap">
              <div className="flex items-center gap-1.5">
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
                  disabled={uploading || isScopeLoading}
                  onClick={() => docInputRef.current?.click()}
                  className="btn-secondary h-7 px-2 text-[11.5px]"
                  title={
                    detail.isTestcase
                      ? '上传 .html / .md / .txt / .json 等测试文档或接口样例'
                      : '上传 .html / .mhtml / .md / .txt / .json 等需求文档'
                  }
                >
                  {uploading ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Paperclip className="w-3 h-3" style={{ color: 'var(--ink-muted)' }} />
                  )}
                  <span>上传文档</span>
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
                  disabled={uploading || isScopeLoading}
                  onClick={() => imgInputRef.current?.click()}
                  className="btn-secondary h-7 px-2 text-[11.5px]"
                >
                  <ImagePlus className="w-3 h-3" style={{ color: 'var(--ink-muted)' }} />
                  <span>贴图</span>
                </button>
              </div>

              <div className="flex items-center gap-2">
                {onManageQuickPrompts && (
                  <button
                    type="button"
                    onClick={onManageQuickPrompts}
                    className="inline-flex items-center gap-1 text-[11px] hover:underline cursor-pointer"
                    style={{ color: 'var(--ink-muted)' }}
                    title="自定义、编辑或排序快捷指令"
                  >
                    <SlidersHorizontal className="w-3 h-3" />
                    <span>指令管理</span>
                  </button>
                )}
                {notesDraft.trim() && !isScopeLoading && (
                  <button
                    type="button"
                    onClick={() => {
                      flushNotes('', true);
                      setNotesDraft('');
                    }}
                    className="inline-flex items-center gap-1 text-[11px] hover:underline cursor-pointer"
                    style={{ color: 'var(--ink-muted)' }}
                    title="清空补充要求"
                  >
                    <Eraser className="w-3 h-3" />
                    <span>清空</span>
                  </button>
                )}
              </div>
            </div>

            {/* Quick Prompt Presets */}
            <div className="flex items-center gap-1 flex-wrap">
              {visiblePresets.map((preset, idx) => {
                const alreadyAdded = hasPresetInText(notesDraft, preset.text);
                return (
                  <button
                    key={`${preset.label}-${idx}`}
                    type="button"
                    disabled={isScopeLoading}
                    onClick={() => {
                      if (isScopeLoading) return;
                      const { next } = togglePresetInText(notesDraft, preset.text);
                      flushNotes(next, true);
                      setNotesDraft(next);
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
              {allPresets.length > 6 && (
                <button
                  type="button"
                  onClick={() => setShowAllPresets((v) => !v)}
                  className="px-1.5 py-0.5 text-[11px] hover:underline cursor-pointer"
                  style={{ color: 'var(--accent)' }}
                >
                  {showAllPresets ? '收起' : `+${allPresets.length - 6} 更多`}
                </button>
              )}
            </div>

            {uploadErr && (
              <div className="text-[11.5px]" style={{ color: 'var(--danger)' }}>
                {uploadErr}
              </div>
            )}

            {/* Uploaded Document Attachments */}
            {userAttachments.length > 0 && (
              <div className="space-y-1.5">
                {userAttachments.map((att) => (
                  <div
                    key={att.filename}
                    className="rounded-lg px-2.5 py-2 space-y-1"
                    style={{
                      backgroundColor: 'var(--surface-editor)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <FileCode2
                          className="w-3.5 h-3.5 shrink-0"
                          style={{ color: 'var(--ink-secondary)' }}
                        />
                        <span
                          className="text-[11.5px] font-medium truncate"
                          style={{ color: 'var(--ink-primary)' }}
                          title={att.name}
                        >
                          {att.name}
                        </span>
                        <span
                          className="text-[10.5px] font-mono shrink-0"
                          style={{ color: 'var(--ink-muted)' }}
                        >
                          {formatChars(att.charCount)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={loadingDocPreview}
                          onClick={() => void handlePreviewDoc(att.filename)}
                          className="p-1 rounded hover:bg-[var(--surface-hover)] cursor-pointer transition"
                          style={{ color: 'var(--ink-secondary)' }}
                          title="预览提取文本"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={isScopeLoading}
                          onClick={() => onRemoveUserAttachment(contextScopeKey, att.filename)}
                          className="p-1 rounded hover:bg-[var(--danger-soft)] cursor-pointer transition disabled:opacity-40"
                          style={{ color: 'var(--ink-muted)' }}
                          title="移除此附件"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    {att.warning && (
                      <div
                        className="flex items-start gap-1.5 text-[10.5px] rounded px-2 py-1"
                        style={{
                          backgroundColor: 'var(--warning-soft)',
                          color: 'var(--warning)',
                        }}
                      >
                        <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                        <span>{att.warning}</span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Uploaded / Pasted Images */}
            {userImages.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {userImages.map((img) => (
                  <div
                    key={img.filename}
                    className="group relative rounded-lg p-1"
                    style={{
                      backgroundColor: 'var(--surface-editor)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    <img
                      src={img.url}
                      alt={img.name}
                      onClick={() => setPreviewImg(img.url)}
                      className="h-14 w-20 object-cover rounded cursor-zoom-in"
                    />
                    <button
                      type="button"
                      disabled={isScopeLoading}
                      onClick={() => onRemoveUserImage(contextScopeKey, img.filename)}
                      title="移除此图片"
                      className="absolute -top-1.5 -right-1.5 w-4.5 h-4.5 rounded-full bg-[#18181B] text-white hover:bg-rose-600 flex items-center justify-center shadow cursor-pointer opacity-90 group-hover:opacity-100 transition disabled:opacity-40"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Divider + Launch Config or Active Session Summary */}
          {commandDeckBody && (
            <div className="pt-3.5" style={{ borderTop: '1px solid var(--line)' }}>
              {commandDeckBody}
            </div>
          )}
        </div>

        {/* Fixed Bottom Command Deck Footer (58px) */}
        {commandDeckFooter && (
          <div
            className="shrink-0 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] @[900px]:py-3"
            style={{
              backgroundColor: 'var(--surface-editor)',
              borderTop: '1px solid var(--line)',
            }}
          >
            {commandDeckFooter}
          </div>
        )}
      </aside>

      {/* Narrow-Screen Bottom Summary Bar (<900px workspace width; auto-hides on mobile downward scroll) */}
      {commandDeckFooter && (
        <>
          <div
            data-testid="mobile-detail-footer"
            className={`@[900px]:hidden shrink-0 px-3 @[560px]:px-4 py-2 @[560px]:py-0 @[560px]:h-12 ${
              mobileFooterCollapsed ? 'hidden' : 'flex'
            } flex-col @[560px]:flex-row @[560px]:items-center @[560px]:justify-between gap-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] @[560px]:pb-0`}
            style={{
              backgroundColor: 'var(--surface-editor)',
              borderTop: '1px solid var(--line)',
            }}
          >
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="inline-flex items-center justify-between @[560px]:justify-start gap-2 text-[12px] font-medium cursor-pointer min-w-0 w-full @[560px]:w-auto"
              style={{ color: 'var(--ink-primary)' }}
            >
              <span className="inline-flex items-center gap-2 min-w-0">
                <PanelRightOpen className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
                <span className="truncate">
                  {narrowSummaryLabel || 'AI 补充与启动配置'}
                  {supplementsTotal > 0 ? ` · 补充 +${supplementsTotal}` : ''}
                </span>
              </span>
              <span
                className="@[560px]:hidden text-[11px] font-medium shrink-0"
                style={{ color: 'var(--accent)' }}
              >
                展开配置
              </span>
            </button>
            <div className="w-full @[560px]:w-auto shrink-0">{commandDeckFooter}</div>
          </div>

          {mobileFooterCollapsed && !drawerOpen && (
            <div className="@[900px]:hidden absolute bottom-3 right-3 z-20 pb-safe pointer-events-none">
              <button
                type="button"
                data-testid="mobile-detail-expand-bar-btn"
                onClick={() => {
                  mobileScrollHideRef.current = {
                    ...createMobileScrollHideState(false),
                    lockUntil: Date.now() + 400,
                    initialized: true,
                    lastScrollTop: scrollContainerRef.current?.scrollTop ?? 0,
                  };
                  setMobileFooterCollapsed(false);
                }}
                className="pointer-events-auto inline-flex items-center gap-1.5 h-9 px-3.5 rounded-full shadow-lg text-xs font-medium cursor-pointer transition active:scale-95"
                style={{
                  backgroundColor: 'var(--primary)',
                  color: 'var(--primary-on)',
                }}
              >
                <PanelRightOpen className="w-3.5 h-3.5 shrink-0" />
                <span>配置 / 启动</span>
                {supplementsTotal > 0 && (
                  <span className="px-1.5 py-0 rounded-full text-[10px] font-mono bg-white/20">
                    +{supplementsTotal}
                  </span>
                )}
              </button>
            </div>
          )}
        </>
      )}

      {/* Extracted Document Preview Modal (portaled to body to escape scroll/transform ancestors) */}
      {visible &&
        previewDoc &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-codeup-overlay="true"
            className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] flex items-center justify-center p-2 sm:p-6"
            onMouseDown={(e) => {
              previewBackdropDownRef.current = e.target === e.currentTarget;
            }}
            onClick={(e) => {
              const shouldClose =
                previewBackdropDownRef.current && e.target === e.currentTarget;
              previewBackdropDownRef.current = false;
              if (shouldClose) setPreviewDoc(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              className="w-full max-w-3xl max-h-[90dvh] sm:max-h-[82vh] rounded-xl shadow-2xl flex flex-col overflow-hidden"
              style={{
                backgroundColor: 'var(--surface-raised)',
                border: '1px solid var(--line)',
              }}
            >
              <div
                className="px-5 py-3.5 flex items-center justify-between gap-3"
                style={{
                  backgroundColor: 'var(--surface-nav)',
                  borderBottom: '1px solid var(--line)',
                }}
              >
                <div className="min-w-0">
                  <div
                    className="text-xs font-semibold truncate"
                    style={{ color: 'var(--ink-primary)' }}
                  >
                    清洗后的文档内容：{previewDoc.name}
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                    共提取 {previewDoc.charCount} 字（以下即为发给 AI 的结构化文本）
                    {previewDoc.truncated ? ' · 预览已截断至前 80k 字' : ''}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewDoc(null)}
                  className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] cursor-pointer"
                  style={{ color: 'var(--ink-muted)' }}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <pre
                className="flex-1 overflow-y-auto p-5 text-xs font-mono whitespace-pre-wrap break-words leading-relaxed"
                style={{
                  backgroundColor: 'var(--surface-editor)',
                  color: 'var(--ink-body)',
                }}
              >
                {previewDoc.content || '（未提取到可读文本内容）'}
              </pre>
            </div>
          </div>,
          document.body
        )}

      {/* Image lightbox with wheel zoom, drag pan & prev/next navigation */}
      <ImageLightbox
        src={previewImg}
        items={lightboxItems}
        onClose={() => setPreviewImg(null)}
      />
    </div>
  );
});
