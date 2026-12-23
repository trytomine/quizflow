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
import { getPdfjsLib, PDFJS_DOC_OPTIONS } from '../utils/pdfClient';

interface PdfCropModalProps {
  open: boolean;
  pdfUrl: string;
  pdfFileName?: string;
  pageCount?: number;
  initialPage?: number;
  answerPdfUrl?: string;
  answerPageCount?: number;
  hintText?: string;
  onClose: () => void;
  onCropped: (dataUrl: string) => Promise<void> | void;
}

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const RENDER_DPI_SCALE = 2.0;

export function PdfCropModal({
  open,
  pdfUrl,
  pdfFileName,
  pageCount: initialPageCount,
  initialPage = 1,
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
  const [cropRect, setCropRect] = useState<CropRect | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null);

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
    setCropRect(null);
    setError(null);
  }, [open, initialPage, pdfUrl]);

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
    setCropRect(null);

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
    setCropRect(null);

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

  function getRelativePoint(e: React.PointerEvent<HTMLDivElement>): { x: number; y: number } {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    return { x, y };
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = getRelativePoint(e);
    dragOriginRef.current = pt;
    setDragging(true);
    setCropRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging || !dragOriginRef.current) return;
    const pt = getRelativePoint(e);
    const ox = dragOriginRef.current.x;
    const oy = dragOriginRef.current.y;
    setCropRect({
      x: Math.min(ox, pt.x),
      y: Math.min(oy, pt.y),
      w: Math.abs(pt.x - ox),
      h: Math.abs(pt.y - oy),
    });
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging) return;
    setDragging(false);
    dragOriginRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setCropRect((prev) => (prev && prev.w >= 12 && prev.h >= 12 ? prev : null));
  }

  async function handleConfirmCrop() {
    if (!cropRect || !canvasRef.current || !overlayRef.current) return;
    const srcCanvas = canvasRef.current;
    const overlayW = overlayRef.current.clientWidth || shownW;
    const overlayH = overlayRef.current.clientHeight || shownH;
    if (overlayW <= 0 || overlayH <= 0) return;

    const scaleX = srcCanvas.width / overlayW;
    const scaleY = srcCanvas.height / overlayH;
    const sx = Math.max(0, Math.round(cropRect.x * scaleX));
    const sy = Math.max(0, Math.round(cropRect.y * scaleY));
    const sw = Math.max(1, Math.min(srcCanvas.width - sx, Math.round(cropRect.w * scaleX)));
    const sh = Math.max(1, Math.min(srcCanvas.height - sy, Math.round(cropRect.h * scaleY)));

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
      await onCropped(dataUrl);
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
              原页查看与框选补图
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
            在下方 PDF 页面上<strong>按住鼠标左键拖拽拉框</strong>即可截取配图
            {hintText ? `（当前待补图提示：${hintText}）` : ''}
          </span>
          {cropRect && (
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] text-indigo-700 tabular-nums">
                选区 {Math.round(cropRect.w)}×{Math.round(cropRect.h)}
              </span>
              <button
                type="button"
                onClick={() => setCropRect(null)}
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
                <span>截取并插入此图</span>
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

              {/* Selection Rectangle Overlay */}
              {cropRect && cropRect.w > 2 && cropRect.h > 2 && (
                <>
                  <div
                    style={{
                      left: `${cropRect.x}px`,
                      top: `${cropRect.y}px`,
                      width: `${cropRect.w}px`,
                      height: `${cropRect.h}px`,
                      boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.35)',
                    }}
                    className="pointer-events-none absolute border-2 border-indigo-500 bg-indigo-500/10"
                  />
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
