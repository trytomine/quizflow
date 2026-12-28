import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Crop,
  Loader2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { PdfNormalizedRect } from '../../shared/types';
import { getPdfjsLib, PDFJS_DOC_OPTIONS } from '../utils/pdfClient';

export interface PdfCropResultMeta {
  page: number;
  rect: PdfNormalizedRect;
  sourceKind: 'question' | 'answer';
}

interface PdfCropModalProps {
  open: boolean;
  pdfUrl: string;
  pdfFileName?: string;
  pageCount?: number;
  initialPage?: number;
  initialCropRect?: PdfNormalizedRect;
  title?: string;
  answerPdfUrl?: string;
  answerPageCount?: number;
  hintText?: string;
  onClose: () => void;
  onCropped: (dataUrl: string, meta?: PdfCropResultMeta) => Promise<void> | void;
}

type DragHandle = 'draw' | 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface DragState {
  mode: DragHandle;
  originNorm: { x: number; y: number };
  startRect: PdfNormalizedRect;
}

const RENDER_DPI_SCALE = 2.0;
const MIN_NORM_SIZE = 0.015;

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

export function PdfCropModal({
  open,
  pdfUrl,
  pdfFileName,
  pageCount: initialPageCount,
  initialPage = 1,
  initialCropRect,
  title,
  answerPdfUrl,
  answerPageCount,
  hintText,
  onClose,
  onCropped,
}: PdfCropModalProps) {
  const [sourceKind, setSourceKind] = useState<'question' | 'answer'>('question');
  const [pageNum, setPageNum] = useState(Math.max(1, initialPage));
  const [pageInput, setPageInput] = useState(String(Math.max(1, initialPage)));
  const [totalPages, setTotalPages] = useState(initialPageCount ?? 1);
  const [displayZoom, setDisplayZoom] = useState(1.0);

  const [loadingDoc, setLoadingDoc] = useState(false);
  const [renderingPage, setRenderingPage] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [canvasDisplaySize, setCanvasDisplaySize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [cropRectNorm, setCropRectNorm] = useState<PdfNormalizedRect | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragStateRef = useRef<DragState | null>(null);
  const pendingInitialCropRef = useRef<{ page: number; rect: PdfNormalizedRect } | null>(null);

  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<{ destroy: () => Promise<void> } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const activeUrl = sourceKind === 'answer' && answerPdfUrl ? answerPdfUrl : pdfUrl;

  // Reset initial page & source when modal opens
  useEffect(() => {
    if (!open) return;
    setSourceKind('question');
    const startP = Math.max(1, initialPage || 1);
    setPageNum(startP);
    setPageInput(String(startP));
    if (initialCropRect) {
      pendingInitialCropRef.current = { page: startP, rect: initialCropRect };
      setCropRectNorm(initialCropRect);
    } else {
      pendingInitialCropRef.current = null;
      setCropRectNorm(null);
    }
    setError(null);
  }, [open, initialPage, initialCropRect, pdfUrl]);

  // ESC to close
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Load PDF document whenever activeUrl changes while open
  useEffect(() => {
    if (!open || !activeUrl) return;
    let cancelled = false;
    setLoadingDoc(true);
    setError(null);
    if (!pendingInitialCropRef.current || sourceKind !== 'question') {
      setCropRectNorm(null);
    }

    const pdfjs = getPdfjsLib();
    const task = pdfjs.getDocument({
      url: activeUrl,
      ...PDFJS_DOC_OPTIONS,
    });

    task.promise
      .then((doc) => {
        if (cancelled) {
          void task.destroy().catch(() => undefined);
          return;
        }
        if (loadingTaskRef.current && loadingTaskRef.current !== task) {
          void loadingTaskRef.current.destroy().catch(() => undefined);
        }
        loadingTaskRef.current = task;
        pdfDocRef.current = doc;
        setTotalPages(doc.numPages);
        setPageNum((prev) => {
          const clamped = Math.max(1, Math.min(doc.numPages, prev));
          setPageInput(String(clamped));
          return clamped;
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '加载 PDF 失败');
      })
      .finally(() => {
        if (!cancelled) setLoadingDoc(false);
      });

    return () => {
      cancelled = true;
      void task.destroy().catch(() => undefined);
    };
  }, [open, activeUrl]);

  // Cleanup PDF proxy on unmount or close
  useEffect(() => {
    if (open) return;
    if (loadingTaskRef.current) {
      void loadingTaskRef.current.destroy().catch(() => undefined);
      loadingTaskRef.current = null;
    }
    pdfDocRef.current = null;
  }, [open]);

  // Render current page onto high-DPI canvas
  useEffect(() => {
    if (!open || loadingDoc || !pdfDocRef.current) return;
    const doc = pdfDocRef.current;
    const targetPage = Math.max(1, Math.min(doc.numPages, pageNum));
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;

    setRenderingPage(true);
    if (
      sourceKind === 'question' &&
      pendingInitialCropRef.current &&
      pendingInitialCropRef.current.page === targetPage
    ) {
      setCropRectNorm(pendingInitialCropRef.current.rect);
      pendingInitialCropRef.current = null;
    } else {
      setCropRectNorm(null);
    }

    doc
      .getPage(targetPage)
      .then((page) => {
        if (cancelled) return;
        const viewport = page.getViewport({ scale: RENDER_DPI_SCALE });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);

        const baseDisplayW = Math.floor(viewport.width / RENDER_DPI_SCALE);
        const baseDisplayH = Math.floor(viewport.height / RENDER_DPI_SCALE);
        setCanvasDisplaySize({ w: baseDisplayW, h: baseDisplayH });

        renderTask = page.render({
          canvasContext: ctx,
          viewport,
          canvas,
        });
        return renderTask.promise.finally(() => {
          page.cleanup();
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (!/Rendering cancelled/i.test(msg)) {
          setError(`渲染第 ${targetPage} 页失败：${msg}`);
        }
      })
      .finally(() => {
        if (!cancelled) setRenderingPage(false);
      });

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [open, loadingDoc, pageNum, totalPages, activeUrl]);

  if (!open) return null;

  const shownW = Math.round(canvasDisplaySize.w * displayZoom);
  const shownH = Math.round(canvasDisplaySize.h * displayZoom);
  const cropRect =
    cropRectNorm && shownW > 0 && shownH > 0
      ? {
          x: cropRectNorm.x * shownW,
          y: cropRectNorm.y * shownH,
          w: cropRectNorm.w * shownW,
          h: cropRectNorm.h * shownH,
        }
      : null;

  function getNormalizedPoint(e: React.PointerEvent<HTMLDivElement>): { x: number; y: number } {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: clamp01((e.clientX - rect.left) / rect.width),
      y: clamp01((e.clientY - rect.top) / rect.height),
    };
  }

  function startDrag(e: React.PointerEvent<HTMLDivElement>, mode: DragHandle) {
    if (e.button !== 0) return;
    e.stopPropagation();
    const overlay = overlayRef.current;
    if (overlay) {
      try {
        overlay.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
    const pt = getNormalizedPoint(e);
    const startRect: PdfNormalizedRect =
      mode === 'draw' || !cropRectNorm
        ? { x: pt.x, y: pt.y, w: 0, h: 0 }
        : { ...cropRectNorm };
    dragStateRef.current = { mode, originNorm: pt, startRect };
    setDragging(true);
    if (mode === 'draw') {
      setCropRectNorm({ x: pt.x, y: pt.y, w: 0, h: 0 });
    }
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    startDrag(e, 'draw');
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging || !dragStateRef.current) return;
    const { mode, originNorm, startRect } = dragStateRef.current;
    const pt = getNormalizedPoint(e);

    if (mode === 'draw') {
      const x1 = Math.min(originNorm.x, pt.x);
      const y1 = Math.min(originNorm.y, pt.y);
      const x2 = Math.max(originNorm.x, pt.x);
      const y2 = Math.max(originNorm.y, pt.y);
      setCropRectNorm({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
      return;
    }

    if (mode === 'move') {
      const dx = pt.x - originNorm.x;
      const dy = pt.y - originNorm.y;
      const nextX = Math.max(0, Math.min(1 - startRect.w, startRect.x + dx));
      const nextY = Math.max(0, Math.min(1 - startRect.h, startRect.y + dy));
      setCropRectNorm({ x: nextX, y: nextY, w: startRect.w, h: startRect.h });
      return;
    }

    let x1 = startRect.x;
    let y1 = startRect.y;
    let x2 = startRect.x + startRect.w;
    let y2 = startRect.y + startRect.h;

    if (mode.includes('w')) x1 = Math.min(x2 - MIN_NORM_SIZE, clamp01(pt.x));
    if (mode.includes('e')) x2 = Math.max(x1 + MIN_NORM_SIZE, clamp01(pt.x));
    if (mode.includes('n')) y1 = Math.min(y2 - MIN_NORM_SIZE, clamp01(pt.y));
    if (mode.includes('s')) y2 = Math.max(y1 + MIN_NORM_SIZE, clamp01(pt.y));

    setCropRectNorm({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging) return;
    setDragging(false);
    const wasDraw = dragStateRef.current?.mode === 'draw';
    dragStateRef.current = null;
    try {
      overlayRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (wasDraw) {
      setCropRectNorm((prev) => {
        if (!prev) return null;
        const pxW = prev.w * shownW;
        const pxH = prev.h * shownH;
        return pxW >= 12 && pxH >= 12 ? prev : null;
      });
    }
  }

  async function handleConfirmCrop() {
    if (!cropRectNorm || !canvasRef.current) return;
    const srcCanvas = canvasRef.current;

    const sx = Math.max(0, Math.round(cropRectNorm.x * srcCanvas.width));
    const sy = Math.max(0, Math.round(cropRectNorm.y * srcCanvas.height));
    const sw = Math.max(
      1,
      Math.min(srcCanvas.width - sx, Math.round(cropRectNorm.w * srcCanvas.width)),
    );
    const sh = Math.max(
      1,
      Math.min(srcCanvas.height - sy, Math.round(cropRectNorm.h * srcCanvas.height)),
    );

    const outCanvas = document.createElement('canvas');
    outCanvas.width = sw;
    outCanvas.height = sh;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) return;
    outCtx.fillStyle = '#FFFFFF';
    outCtx.fillRect(0, 0, sw, sh);
    outCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

    const dataUrl = outCanvas.toDataURL('image/png');
    setSubmitting(true);
    setError(null);
    try {
      await onCropped(dataUrl, {
        page: pageNum,
        rect: cropRectNorm,
        sourceKind,
      });
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '保存裁剪图片失败');
    } finally {
      setSubmitting(false);
    }
  }

  function jumpToPage(next: number) {
    const clamped = Math.max(1, Math.min(totalPages, Math.floor(next) || 1));
    setPageNum(clamped);
    setPageInput(String(clamped));
  }

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-[2px]">
      <div className="flex h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-2xl">
        {/* Header Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-100 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Crop className="h-4 w-4 shrink-0 text-indigo-600" />
            <span className="truncate text-sm font-semibold text-slate-900">
              {title ?? '原页查看与框选补图'}
            </span>
            {pdfFileName && (
              <span className="hidden truncate rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600 sm:inline">
                {pdfFileName}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {answerPdfUrl && (
              <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    setSourceKind('question');
                    setPageNum(Math.max(1, initialPage));
                    setPageInput(String(Math.max(1, initialPage)));
                  }}
                  className={`rounded-md px-2 py-1 font-medium transition-colors ${
                    sourceKind === 'question'
                      ? 'bg-white text-indigo-700 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  题目原稿
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSourceKind('answer');
                    setPageNum(1);
                    setPageInput('1');
                    if (answerPageCount) setTotalPages(answerPageCount);
                  }}
                  className={`rounded-md px-2 py-1 font-medium transition-colors ${
                    sourceKind === 'answer'
                      ? 'bg-white text-emerald-700 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  参考答案
                </button>
              </div>
            )}

            {/* Page Navigation */}
            <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50/70 px-1.5 py-1 text-xs">
              <button
                type="button"
                disabled={pageNum <= 1}
                onClick={() => jumpToPage(pageNum - 1)}
                className="rounded p-0.5 text-slate-600 hover:bg-white disabled:opacity-35"
                title="上一页"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-[11px] text-slate-500">第</span>
              <input
                type="number"
                min={1}
                max={totalPages}
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={() => jumpToPage(Number(pageInput))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') jumpToPage(Number(pageInput));
                }}
                className="w-12 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-center font-mono text-xs text-slate-800 outline-none focus:border-indigo-400"
              />
              <span className="text-[11px] text-slate-500">/ {totalPages} 页</span>
              <button
                type="button"
                disabled={pageNum >= totalPages}
                onClick={() => jumpToPage(pageNum + 1)}
                className="rounded p-0.5 text-slate-600 hover:bg-white disabled:opacity-35"
                title="下一页"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            {/* Zoom Controls */}
            <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50/70 px-1.5 py-1 text-xs">
              <button
                type="button"
                onClick={() => setDisplayZoom((z) => Math.max(0.6, Number((z - 0.2).toFixed(2))))}
                className="rounded p-0.5 text-slate-600 hover:bg-white"
                title="缩小"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="min-w-[3rem] text-center font-mono text-[11px] text-slate-600 tabular-nums">
                {Math.round(displayZoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => setDisplayZoom((z) => Math.min(2.0, Number((z + 0.2).toFixed(2))))}
                className="rounded p-0.5 text-slate-600 hover:bg-white"
                title="放大"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              title="关闭 (ESC)"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Instruction Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-100 bg-indigo-50/50 px-4 py-2 text-xs text-indigo-900">
          <span>
            {cropRect
              ? '可直接拖拽选框四边/四角微调，拖拽框内移动位置，或在空白处重新拉框'
              : '在下方 PDF 页面上按住鼠标左键拖拽拉框即可截取配图'}
            {hintText ? `（${hintText}）` : ''}
          </span>
          {cropRect && (
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] text-indigo-700 tabular-nums">
                选区 {Math.round(cropRect.w)}×{Math.round(cropRect.h)}
              </span>
              <button
                type="button"
                onClick={() => setCropRectNorm(null)}
                className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
              >
                <RotateCcw className="h-3 w-3" />
                <span>重选</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleConfirmCrop()}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-[11px] font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Check className="h-3 w-3" />
                )}
                <span>{initialCropRect ? '确认微调并替换' : '截取并插入此图'}</span>
              </button>
            </div>
          )}
        </div>

        {error && (
          <div className="mx-4 mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-700">
            {error}
          </div>
        )}

        {/* Canvas Viewport */}
        <div className="relative flex-1 overflow-auto bg-slate-100/90 p-5">
          {(loadingDoc || renderingPage) && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-slate-100/60">
              <div className="inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2.5 text-xs font-medium text-slate-700 shadow-md ring-1 ring-slate-200">
                <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
                <span>{loadingDoc ? '正在加载 PDF...' : `正在渲染第 ${pageNum} 页...`}</span>
              </div>
            </div>
          )}

          <div className="mx-auto flex justify-center">
            <div
              ref={overlayRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              style={{
                width: shownW > 0 ? `${shownW}px` : undefined,
                height: shownH > 0 ? `${shownH}px` : undefined,
              }}
              className="relative select-none overflow-hidden rounded-lg bg-white shadow-lg ring-1 ring-slate-300/80 cursor-crosshair"
            >
              <canvas
                ref={canvasRef}
                style={{
                  width: shownW > 0 ? `${shownW}px` : '100%',
                  height: shownH > 0 ? `${shownH}px` : 'auto',
                }}
                className="block"
              />

              {/* Selection Rectangle Overlay with Move & 8-Handle Resize */}
              {cropRect && cropRect.w > 2 && cropRect.h > 2 && (
                <div
                  onPointerDown={(e) => startDrag(e, 'move')}
                  style={{
                    left: `${cropRect.x}px`,
                    top: `${cropRect.y}px`,
                    width: `${cropRect.w}px`,
                    height: `${cropRect.h}px`,
                    boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.35)',
                  }}
                  className="absolute cursor-move border-2 border-indigo-500 bg-indigo-500/10"
                >
                  {/* 4 Corner Handles */}
                  <div
                    onPointerDown={(e) => startDrag(e, 'nw')}
                    className="absolute -left-1.5 -top-1.5 h-3 w-3 cursor-nwse-resize rounded-sm border border-indigo-600 bg-white shadow-xs"
                  />
                  <div
                    onPointerDown={(e) => startDrag(e, 'ne')}
                    className="absolute -right-1.5 -top-1.5 h-3 w-3 cursor-nesw-resize rounded-sm border border-indigo-600 bg-white shadow-xs"
                  />
                  <div
                    onPointerDown={(e) => startDrag(e, 'sw')}
                    className="absolute -bottom-1.5 -left-1.5 h-3 w-3 cursor-nesw-resize rounded-sm border border-indigo-600 bg-white shadow-xs"
                  />
                  <div
                    onPointerDown={(e) => startDrag(e, 'se')}
                    className="absolute -bottom-1.5 -right-1.5 h-3 w-3 cursor-nwse-resize rounded-sm border border-indigo-600 bg-white shadow-xs"
                  />
                  {/* 4 Edge Handles */}
                  <div
                    onPointerDown={(e) => startDrag(e, 'n')}
                    className="absolute -top-1 left-2 right-2 h-2 cursor-ns-resize"
                  />
                  <div
                    onPointerDown={(e) => startDrag(e, 's')}
                    className="absolute -bottom-1 left-2 right-2 h-2 cursor-ns-resize"
                  />
                  <div
                    onPointerDown={(e) => startDrag(e, 'w')}
                    className="absolute -left-1 bottom-2 top-2 w-2 cursor-ew-resize"
                  />
                  <div
                    onPointerDown={(e) => startDrag(e, 'e')}
                    className="absolute -right-1 bottom-2 top-2 w-2 cursor-ew-resize"
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
