import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Minus,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import { copyTextSafe, formatLocalPathForCopy } from '../utils/clipboard';

export interface LightboxImageItem {
  src: string;
  alt?: string;
  caption?: string;
}

interface ImageLightboxProps {
  src: string | null;
  alt?: string;
  /** Optional gallery list so users can switch prev/next with arrows or ArrowLeft/ArrowRight */
  items?: LightboxImageItem[];
  /** Optional explicit starting index when opening from a known gallery position */
  initialIndex?: number;
  onClose: () => void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 5;
const WHEEL_STEP = 1.15;
const BUTTON_STEP = 1.25;

function clampScale(next: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(next.toFixed(3))));
}

function deriveCaptionFromSrc(src: string): string {
  if (!src) return '';
  try {
    const url = new URL(src, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    const localPath = url.searchParams.get('path');
    if (localPath) {
      const seg = localPath.split(/[\\/]/).filter(Boolean).pop();
      if (seg) return seg;
    }
    const seg = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
    if (seg && /\.(?:png|jpe?g|webp|gif|bmp|svg)$/i.test(seg)) return seg;
  } catch {
    // ignore
  }
  return '';
}

export function ImageLightbox({
  src,
  alt = '图片预览',
  items,
  initialIndex,
  onClose,
}: ImageLightboxProps) {
  const { gallery, startIdx } = useMemo(() => {
    if (!src) return { gallery: [] as LightboxImageItem[], startIdx: 0 };
    const validItems = Array.isArray(items)
      ? items.filter((it) => it && typeof it.src === 'string' && Boolean(it.src))
      : [];
    if (validItems.length > 0) {
      if (
        typeof initialIndex === 'number' &&
        initialIndex >= 0 &&
        initialIndex < validItems.length &&
        validItems[initialIndex].src === src
      ) {
        return { gallery: validItems, startIdx: initialIndex };
      }
      const matchedIdx = validItems.findIndex((it) => it.src === src);
      if (matchedIdx >= 0) {
        return { gallery: validItems, startIdx: matchedIdx };
      }
    }
    return {
      gallery: [{ src, alt, caption: deriveCaptionFromSrc(src) || undefined }],
      startIdx: 0,
    };
  }, [src, alt, items, initialIndex]);

  const [currentIndex, setCurrentIndex] = useState(startIdx);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadErrorDetail, setLoadErrorDetail] = useState('');
  const [copiedLocalPath, setCopiedLocalPath] = useState(false);

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const scaleRef = useRef(1);
  scaleRef.current = scale;
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const suppressBackdropClickRef = useRef(false);

  // Sync current index whenever a new lightbox session opens or target src changes
  useEffect(() => {
    setCurrentIndex(startIdx);
  }, [src, initialIndex, startIdx]);

  const safeIndex =
    gallery.length > 0 ? Math.min(Math.max(0, currentIndex), gallery.length - 1) : 0;
  const activeItem = gallery[safeIndex] || (src ? { src, alt } : null);
  const activeSrc = activeItem?.src || null;
  const activeAlt = activeItem?.alt || activeItem?.caption || alt;
  const activeCaption = activeItem?.caption || (activeSrc ? deriveCaptionFromSrc(activeSrc) : '');
  const hasMulti = gallery.length > 1;

  // Reset zoom/pan whenever the displayed image changes
  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setDragging(false);
    setLoadFailed(false);
    setLoadErrorDetail('');
    setCopiedLocalPath(false);
    dragStateRef.current = null;
  }, [activeSrc]);

  useEffect(() => {
    if (!loadFailed || !activeSrc || !activeSrc.startsWith('/api/')) return;
    let cancelled = false;
    void fetch(activeSrc)
      .then(async (res) => {
        if (cancelled || res.ok) return;
        const text = await res.text();
        try {
          const parsed = JSON.parse(text) as { error?: string };
          if (parsed?.error) {
            setLoadErrorDetail(parsed.error);
            return;
          }
        } catch {
          // ignore
        }
        setLoadErrorDetail(`HTTP ${res.status}`);
      })
      .catch(() => {
        // ignore
      });
    return () => {
      cancelled = true;
    };
  }, [loadFailed, activeSrc]);

  const applyScale = useCallback((computeNext: (prev: number) => number) => {
    setScale((prev) => {
      const next = clampScale(computeNext(prev));
      if (next <= 1) {
        setOffset({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const handleReset = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const handlePrev = useCallback(() => {
    if (gallery.length <= 1) return;
    setCurrentIndex((prev) => (prev - 1 + gallery.length) % gallery.length);
  }, [gallery.length]);

  const handleNext = useCallback(() => {
    if (gallery.length <= 1) return;
    setCurrentIndex((prev) => (prev + 1) % gallery.length);
  }, [gallery.length]);

  // Non-passive wheel listener so mouse-wheel zooms smoothly without scrolling background page
  useEffect(() => {
    if (!activeSrc) return;
    const el = overlayRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.deltaY === 0) return;
      const factor = e.deltaY < 0 ? WHEEL_STEP : 1 / WHEEL_STEP;
      applyScale((prev) => prev * factor);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
    };
  }, [activeSrc, applyScale]);

  // Keyboard shortcuts: Escape close, ArrowLeft/ArrowRight switch, +/- zoom, 0 reset
  useEffect(() => {
    if (!activeSrc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowLeft' && hasMulti) {
        e.preventDefault();
        e.stopPropagation();
        handlePrev();
      } else if (e.key === 'ArrowRight' && hasMulti) {
        e.preventDefault();
        e.stopPropagation();
        handleNext();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        applyScale((prev) => prev * BUTTON_STEP);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        applyScale((prev) => prev / BUTTON_STEP);
      } else if (e.key === '0') {
        e.preventDefault();
        handleReset();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [activeSrc, hasMulti, onClose, handlePrev, handleNext, applyScale, handleReset]);

  if (!activeSrc || typeof document === 'undefined') return null;

  const pct = Math.round(scale * 100);
  const requestedLocalPath = (() => {
    if (!activeSrc.startsWith('/api/')) return '';
    try {
      const url = new URL(activeSrc, window.location.origin);
      const raw = url.searchParams.get('path') || '';
      return raw ? formatLocalPathForCopy(raw) : '';
    } catch {
      return '';
    }
  })();

  return createPortal(
    <div
      ref={overlayRef}
      data-codeup-overlay="true"
      data-testid="image-lightbox"
      className="fixed inset-0 z-[80] bg-black/80 backdrop-blur-xs flex items-center justify-center p-6 select-none overflow-hidden"
      onClick={(e) => {
        e.stopPropagation();
        if (suppressBackdropClickRef.current) {
          suppressBackdropClickRef.current = false;
          return;
        }
        onClose();
      }}
    >
      {/* Top Center Counter & Caption Pill */}
      {(hasMulti || activeCaption) && (
        <div
          className="absolute top-4 left-1/2 -translate-x-1/2 z-10 inline-flex items-center gap-2 max-w-[72vw] rounded-full bg-zinc-900/90 text-zinc-100 border border-white/15 px-3.5 py-1.5 shadow-xl backdrop-blur-md text-xs"
          onClick={(e) => e.stopPropagation()}
        >
          {hasMulti && (
            <span
              data-testid="lightbox-counter"
              className="font-mono tabular-nums text-[11.5px] font-semibold text-white shrink-0"
            >
              {safeIndex + 1} / {gallery.length}
            </span>
          )}
          {hasMulti && activeCaption && <span className="w-px h-3 bg-white/20 shrink-0" />}
          {activeCaption && (
            <span className="truncate text-[11.5px] text-zinc-200" title={activeCaption}>
              {activeCaption}
            </span>
          )}
        </div>
      )}

      {/* Top-right Close Button */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className="absolute top-4 right-4 z-10 p-2 rounded-lg bg-white/95 text-[#111113] hover:bg-white shadow-lg cursor-pointer transition"
        aria-label="关闭大图预览"
        title="关闭 (ESC)"
      >
        <X className="w-5 h-5" />
      </button>

      {/* Left / Right Prev-Next Navigation Buttons */}
      {hasMulti && (
        <>
          <button
            type="button"
            data-testid="lightbox-prev"
            onClick={(e) => {
              e.stopPropagation();
              handlePrev();
            }}
            className="absolute left-4 sm:left-6 top-1/2 -translate-y-1/2 z-10 w-11 h-11 rounded-full bg-zinc-900/80 hover:bg-zinc-900 text-white border border-white/15 shadow-xl backdrop-blur-md flex items-center justify-center cursor-pointer transition"
            aria-label="上一张截图"
            title="上一张 (←)"
          >
            <ChevronLeft className="w-6 h-6" />
          </button>
          <button
            type="button"
            data-testid="lightbox-next"
            onClick={(e) => {
              e.stopPropagation();
              handleNext();
            }}
            className="absolute right-4 sm:right-6 top-1/2 -translate-y-1/2 z-10 w-11 h-11 rounded-full bg-zinc-900/80 hover:bg-zinc-900 text-white border border-white/15 shadow-xl backdrop-blur-md flex items-center justify-center cursor-pointer transition"
            aria-label="下一张截图"
            title="下一张 (→)"
          >
            <ChevronRight className="w-6 h-6" />
          </button>
        </>
      )}

      {/* Zoomable & Pannable Image (or clean error fallback if local temp file was cleaned up) */}
      {loadFailed ? (
        <div
          onClick={(e) => e.stopPropagation()}
          className="rounded-xl border border-white/15 bg-zinc-900/95 text-zinc-100 px-6 py-5 shadow-2xl max-w-md text-center space-y-2"
        >
          <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-amber-500/15 text-amber-400">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div className="text-sm font-medium">图片无法加载</div>
          <div className="text-xs text-zinc-400 leading-relaxed">
            {loadErrorDetail ||
              '该本地截图文件可能已被系统临时目录或 Worktree 清理，或不在当前任务允许读取的目录范围内。'}
          </div>
          {requestedLocalPath && (
            <div className="space-y-2 pt-1">
              <div className="select-text text-[11px] font-mono text-zinc-300 break-all bg-black/35 border border-white/10 rounded-lg px-2.5 py-1.5 text-left">
                {requestedLocalPath}
              </div>
              <button
                type="button"
                data-testid="lightbox-copy-path-btn"
                onClick={() => {
                  void copyTextSafe(requestedLocalPath).then((ok) => {
                    if (ok) {
                      setCopiedLocalPath(true);
                      window.setTimeout(() => setCopiedLocalPath(false), 2000);
                    }
                  });
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md border border-white/15 bg-white/10 hover:bg-white/20 text-xs font-medium text-zinc-100 cursor-pointer transition"
              >
                {copiedLocalPath ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                    <span>已复制路径</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>复制路径</span>
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      ) : (
        <img
          src={activeSrc}
          alt={activeAlt}
          draggable={false}
          onError={() => setLoadFailed(true)}
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            transition: dragging ? 'none' : 'transform 120ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className={`max-w-[84vw] max-h-[80vh] rounded-xl shadow-2xl border border-white/15 bg-white object-contain will-change-transform ${
            scale > 1
              ? dragging
                ? 'cursor-grabbing'
                : 'cursor-grab'
              : 'cursor-zoom-in'
          }`}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (scaleRef.current > 1.05) {
              handleReset();
            } else {
              setScale(2);
            }
          }}
          onPointerDown={(e) => {
            if (scaleRef.current <= 1) return;
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragStateRef.current = {
              pointerId: e.pointerId,
              startX: e.clientX,
              startY: e.clientY,
              originX: offset.x,
              originY: offset.y,
              moved: false,
            };
            setDragging(true);
          }}
          onPointerMove={(e) => {
            const st = dragStateRef.current;
            if (!st || st.pointerId !== e.pointerId) return;
            const dx = e.clientX - st.startX;
            const dy = e.clientY - st.startY;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
              st.moved = true;
            }
            setOffset({ x: st.originX + dx, y: st.originY + dy });
          }}
          onPointerUp={(e) => {
            const st = dragStateRef.current;
            if (!st || st.pointerId !== e.pointerId) return;
            if (st.moved) {
              suppressBackdropClickRef.current = true;
              window.setTimeout(() => {
                suppressBackdropClickRef.current = false;
              }, 60);
            }
            dragStateRef.current = null;
            setDragging(false);
          }}
          onPointerCancel={() => {
            dragStateRef.current = null;
            setDragging(false);
          }}
        />
      )}

      {/* Bottom Floating Zoom & Gallery Controls */}
      <div
        className="absolute bottom-5 left-1/2 -translate-x-1/2 z-10 inline-flex items-center gap-1 rounded-full bg-zinc-900/90 text-zinc-100 border border-white/15 px-2.5 py-1.5 shadow-xl backdrop-blur-md text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        {hasMulti && (
          <>
            <button
              type="button"
              onClick={handlePrev}
              className="p-1 rounded-full hover:bg-white/15 cursor-pointer transition"
              title="上一张 (←)"
              aria-label="上一张"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono tabular-nums text-[11px] text-zinc-300 px-1">
              {safeIndex + 1}/{gallery.length}
            </span>
            <button
              type="button"
              onClick={handleNext}
              className="p-1 rounded-full hover:bg-white/15 cursor-pointer transition"
              title="下一张 (→)"
              aria-label="下一张"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            <span className="w-px h-3.5 bg-white/20 mx-1" />
          </>
        )}

        <button
          type="button"
          disabled={scale <= MIN_SCALE}
          onClick={() => applyScale((prev) => prev / BUTTON_STEP)}
          className="p-1 rounded-full hover:bg-white/15 disabled:opacity-35 cursor-pointer transition"
          title="缩小 (-)"
          aria-label="缩小"
        >
          <Minus className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={handleReset}
          data-testid="lightbox-zoom-pct"
          className="min-w-[48px] text-center font-mono tabular-nums text-[11.5px] font-medium px-1.5 py-0.5 rounded hover:bg-white/15 cursor-pointer transition"
          title="点击重置为 100% (0)"
        >
          {pct}%
        </button>

        <button
          type="button"
          disabled={scale >= MAX_SCALE}
          onClick={() => applyScale((prev) => prev * BUTTON_STEP)}
          className="p-1 rounded-full hover:bg-white/15 disabled:opacity-35 cursor-pointer transition"
          title="放大 (+)"
          aria-label="放大"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>

        <span className="w-px h-3.5 bg-white/20 mx-1" />

        <button
          type="button"
          disabled={scale === 1 && offset.x === 0 && offset.y === 0}
          onClick={handleReset}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full hover:bg-white/15 disabled:opacity-35 text-[11px] cursor-pointer transition"
          title="恢复原始比例 (0)"
        >
          <RotateCcw className="w-3 h-3" />
          <span>重置</span>
        </button>

        <span className="hidden sm:inline text-[10.5px] text-zinc-400 pl-1.5 pr-1">
          {hasMulti
            ? scale > 1
              ? '←/→ 切换 · 拖拽平移'
              : '←/→ 切换 · 滚轮缩放'
            : scale > 1
              ? '滚轮缩放 · 拖拽平移'
              : '滚轮缩放 · 双击放大'}
        </span>
      </div>
    </div>,
    document.body
  );
}
