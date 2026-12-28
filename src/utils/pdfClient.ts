import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { detectFiguresFromPdfPageData } from '../../shared/pdf-figures';
import type {
  PdfBatchPlan,
  PdfChapterSpan,
  PdfDetectedFigure,
  PdfNormalizedRect,
  SessionSourceFileEntry,
} from '../../shared/types';

export interface NormalizedUploadFile {
  fileName: string;
  base64: string;
  chapters?: PdfChapterSpan[];
  figures?: PdfDetectedFigure[];
}

export function sortFilesNaturally(files: File[]): File[] {
  return [...files].sort((a, b) =>
    a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }),
  );
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(''));
}

export async function normalizeImageFileForPdf(
  file: File,
): Promise<{ fileName: string; base64: string }> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const isPng =
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47;
  const isJpeg =
    bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

  if (isPng || isJpeg) {
    return {
      fileName: file.name,
      base64: arrayBufferToBase64(buf),
    };
  }

  // Convert WebP / BMP / GIF / other browser-decodable image formats to lossless PNG via canvas
  let width = 0;
  let height = 0;
  const canvas = document.createElement('canvas');

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    try {
      width = bitmap.width;
      height = bitmap.height;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('浏览器不支持 Canvas 绘图，无法转换图片。');
      ctx.drawImage(bitmap, 0, 0);
    } finally {
      bitmap.close();
    }
  } else {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error(`无法解码图片「${file.name}」`));
        el.src = objectUrl;
      });
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('浏览器不支持 Canvas 绘图，无法转换图片。');
      ctx.drawImage(img, 0, 0);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  const pngBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error(`转换图片「${file.name}」为 PNG 失败`));
    }, 'image/png');
  });

  const pngBuf = await pngBlob.arrayBuffer();
  const nextName = /\.png$/i.test(file.name)
    ? file.name
    : `${file.name.replace(/\.[^.]+$/, '') || 'screenshot'}.png`;
  return {
    fileName: nextName,
    base64: arrayBufferToBase64(pngBuf),
  };
}

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export const PDFJS_DOC_OPTIONS = {
  cMapUrl: '/pdfjs/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: '/pdfjs/standard_fonts/',
} as const;

export function getPdfjsLib() {
  return pdfjsLib;
}

const CN_DIGIT: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseChineseOrArabicNum(token: string): number | null {
  const clean = token.trim();
  if (/^\d+$/.test(clean)) return Number(clean);
  if (clean === '十') return 10;
  if (clean.startsWith('十') && clean.length === 2 && CN_DIGIT[clean[1]] !== undefined) {
    return 10 + CN_DIGIT[clean[1]];
  }
  if (clean.endsWith('十') && clean.length === 2 && CN_DIGIT[clean[0]] !== undefined) {
    return CN_DIGIT[clean[0]] * 10;
  }
  if (clean.includes('十')) {
    const [t, o] = clean.split('十');
    const tens = t ? CN_DIGIT[t] : 1;
    const ones = o ? CN_DIGIT[o] : 0;
    if (tens !== undefined && ones !== undefined) return tens * 10 + ones;
  }
  if (clean.length === 1 && CN_DIGIT[clean] !== undefined) {
    return CN_DIGIT[clean];
  }
  return null;
}

const CN_CHAPTER_RE = /^第\s*([一二三四五六七八九十百\d]+)\s*[章讲单元篇](?:\s+(.{0,32}))?$/;
const EN_CHAPTER_RE = /^(?:Chapter|Unit|Part)\s+(\d+)(?:\s*[:.\-–]?\s*(.{0,32}))?$/i;
const INTRO_CHAPTER_RE = /^(导论|绪论|总论|前言)$/;

function matchChapterHeading(rawLine: string): { title: string; chapterKey: string } | null {
  const line = rawLine.replace(/\s+/g, ' ').trim();
  if (!line || line.length > 38) return null;
  if (/[。？！；;?!]$/.test(line)) return null;

  if (INTRO_CHAPTER_RE.test(line)) {
    return { title: line, chapterKey: 'ch-0' };
  }

  const cn = line.match(CN_CHAPTER_RE);
  if (cn) {
    const num = parseChineseOrArabicNum(cn[1]);
    if (num !== null && num > 0 && num <= 99) {
      return { title: line, chapterKey: `ch-${num}` };
    }
  }

  const en = line.match(EN_CHAPTER_RE);
  if (en) {
    const num = Number(en[1]);
    if (Number.isFinite(num) && num > 0 && num <= 99) {
      return { title: line, chapterKey: `ch-${num}` };
    }
  }

  return null;
}

interface VisualLine {
  y: number;
  text: string;
}

function groupTextItemsIntoLines(
  items: Array<{ str?: string; transform?: number[] }>,
): VisualLine[] {
  const buckets: Array<{ y: number; items: Array<{ x: number; str: string }> }> = [];

  for (const item of items) {
    const str = typeof item.str === 'string' ? item.str : '';
    if (!str.trim()) continue;
    const transform = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
    const x = transform[4] ?? 0;
    const y = transform[5] ?? 0;

    let bucket = buckets.find((b) => Math.abs(b.y - y) <= 4.5);
    if (!bucket) {
      bucket = { y, items: [] };
      buckets.push(bucket);
    }
    bucket.items.push({ x, str });
  }

  // Sort top-to-bottom (higher Y first in PDF coordinates)
  buckets.sort((a, b) => b.y - a.y);

  return buckets
    .map((b) => {
      b.items.sort((a, c) => a.x - c.x);
      return {
        y: b.y,
        text: b.items
          .map((it) => it.str)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim(),
      };
    })
    .filter((line) => line.text.length > 0);
}

/**
 * Inspect a PDF ArrayBuffer in browser via pdfjs-dist in a single pass:
 * - Auto-detect chapter page spans (handling mid-page chapter starts)
 * - Auto-detect embedded figures (raster images, large vector Forms, inline vector drawings)
 */
export async function inspectPdfFromBuffer(
  data: ArrayBuffer,
): Promise<{ pageCount: number; chapters: PdfChapterSpan[]; figures: PdfDetectedFigure[] }> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(data.slice(0)),
    ...PDFJS_DOC_OPTIONS,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    const pageCount = pdfDoc.numPages;

    // 1. Try PDF Outline (bookmarks) first for chapters if it has >= 2 entries
    let outlineChapters: PdfChapterSpan[] | null = null;
    try {
      const outline = await pdfDoc.getOutline();
      if (Array.isArray(outline) && outline.length >= 2) {
        const outlineHits: Array<{ page: number; title: string; chapterKey?: string }> = [];
        for (const entry of outline) {
          const title = String(entry.title ?? '').replace(/\s+/g, ' ').trim();
          if (!title) continue;
          let dest: unknown = entry.dest;
          if (typeof dest === 'string') {
            dest = await pdfDoc.getDestination(dest);
          }
          if (Array.isArray(dest) && dest[0]) {
            try {
              const pageIdx = await pdfDoc.getPageIndex(dest[0]);
              const matched = matchChapterHeading(title);
              outlineHits.push({
                page: pageIdx + 1,
                title,
                chapterKey: matched?.chapterKey,
              });
            } catch {
              // ignore unresolvable outline destination
            }
          }
        }
        if (outlineHits.length >= 2) {
          outlineHits.sort((a, b) => a.page - b.page);
          outlineChapters = outlineHits.map((h, i) => {
            const next = outlineHits[i + 1];
            const endPage = next ? Math.max(h.page, next.page - 1) : pageCount;
            return {
              index: i + 1,
              title: h.title,
              ...(h.chapterKey ? { chapterKey: h.chapterKey } : {}),
              startPage: h.page,
              endPage,
            };
          });
        }
      }
    } catch {
      // fallback to visual text scan
    }

    // 2. Scan page text lines + operator lists in parallel batches of 6
    const rawHits: Array<{
      page: number;
      title: string;
      chapterKey: string;
      midPageStart: boolean;
    }> = [];
    const rawFigures: Array<{
      page: number;
      rect: PdfNormalizedRect;
      kind: 'image' | 'form' | 'vector';
    }> = [];

    const opsMap = pdfjsLib.OPS as unknown as Record<string, number>;
    const BATCH = 6;
    for (let start = 1; start <= pageCount; start += BATCH) {
      const end = Math.min(pageCount, start + BATCH - 1);
      const pageNums = Array.from({ length: end - start + 1 }, (_, i) => start + i);
      const batchResults = await Promise.all(
        pageNums.map(async (pageNum) => {
          const page = await pdfDoc.getPage(pageNum);
          try {
            const viewport = page.getViewport({ scale: 1 });
            const [textContent, opList] = await Promise.all([
              page.getTextContent(),
              page.getOperatorList().catch(() => null),
            ]);

            const textItems = textContent.items as Array<{
              str?: string;
              transform?: number[];
              width?: number;
              height?: number;
            }>;

            const hitsOnPage: Array<{
              page: number;
              title: string;
              chapterKey: string;
              midPageStart: boolean;
            }> = [];

            if (!outlineChapters) {
              const lines = groupTextItemsIntoLines(textItems);
              for (let li = 0; li < lines.length; li += 1) {
                const matched = matchChapterHeading(lines[li].text);
                if (!matched) continue;

                const substantialAbove = lines
                  .slice(0, li)
                  .filter(
                    (above) =>
                      !/^\d{1,3}$/.test(above.text) &&
                      !/^参\s*考\s*答\s*案$/.test(above.text) &&
                      above.text.length >= 3,
                  ).length;

                const midPageStart = lines[li].y < viewport.height * 0.85 && substantialAbove >= 2;
                hitsOnPage.push({
                  page: pageNum,
                  title: matched.title,
                  chapterKey: matched.chapterKey,
                  midPageStart,
                });
              }
            }

            const pageFigs = opList
              ? detectFiguresFromPdfPageData({
                  fnArray: opList.fnArray,
                  argsArray: opList.argsArray,
                  textItems,
                  viewportWidth: viewport.width,
                  viewportHeight: viewport.height,
                  viewportTransform: viewport.transform,
                  ops: opsMap,
                }).map((f) => ({ page: pageNum, rect: f.rect, kind: f.kind }))
              : [];

            return { hitsOnPage, pageFigs };
          } finally {
            page.cleanup();
          }
        }),
      );
      for (const res of batchResults) {
        rawHits.push(...res.hitsOnPage);
        rawFigures.push(...res.pageFigs);
      }
    }

    const figures: PdfDetectedFigure[] = rawFigures.map((f, idx) => ({
      id: `F${idx + 1}`,
      page: f.page,
      rect: f.rect,
      kind: f.kind,
    }));

    if (outlineChapters) {
      return { pageCount, chapters: outlineChapters, figures };
    }

    // Deduplicate same chapterKey appearing consecutively (e.g. running header)
    const deduped: typeof rawHits = [];
    const seenKeys = new Set<string>();
    for (const hit of rawHits) {
      if (seenKeys.has(hit.chapterKey)) continue;
      seenKeys.add(hit.chapterKey);
      deduped.push(hit);
    }

    if (deduped.length < 2) {
      return { pageCount, chapters: [], figures };
    }

    const chapters: PdfChapterSpan[] = deduped.map((cur, idx) => {
      const next = deduped[idx + 1];
      const endPage = next
        ? next.midPageStart
          ? next.page
          : Math.max(cur.page, next.page - 1)
        : pageCount;
      return {
        index: idx + 1,
        title: cur.title,
        chapterKey: cur.chapterKey,
        startPage: cur.page,
        endPage,
        midPageStart: cur.midPageStart,
      };
    });

    return { pageCount, chapters, figures };
  } finally {
    await loadingTask.destroy();
  }
}

export async function detectPdfChaptersFromBuffer(
  data: ArrayBuffer,
): Promise<{ pageCount: number; chapters: PdfChapterSpan[] }> {
  const { pageCount, chapters } = await inspectPdfFromBuffer(data);
  return { pageCount, chapters };
}

export interface PdfCropRequest {
  key: string;
  page: number;
  rect: PdfNormalizedRect;
}

/**
 * Render each referenced page of a clean original PDF once onto an offscreen canvas
 * and crop all requested normalized bounding boxes into PNG data URLs.
 */
export async function renderAndCropPdfRegions(
  pdfUrl: string,
  requests: PdfCropRequest[],
  scale = 2.0,
): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  if (!pdfUrl || requests.length === 0) return results;

  const byPage = new Map<number, PdfCropRequest[]>();
  for (const req of requests) {
    const p = Math.max(1, Math.floor(req.page));
    const list = byPage.get(p) ?? [];
    list.push(req);
    byPage.set(p, list);
  }

  const loadingTask = pdfjsLib.getDocument({
    url: pdfUrl,
    ...PDFJS_DOC_OPTIONS,
  });

  try {
    const pdfDoc = await loadingTask.promise;
    const pageNums = Array.from(byPage.keys()).sort((a, b) => a - b);

    for (const pageNum of pageNums) {
      if (pageNum < 1 || pageNum > pdfDoc.numPages) continue;
      const pageReqs = byPage.get(pageNum);
      if (!pageReqs || pageReqs.length === 0) continue;

      const page = await pdfDoc.getPage(pageNum);
      try {
        const viewport = page.getViewport({ scale });
        const pageCanvas = document.createElement('canvas');
        pageCanvas.width = Math.max(1, Math.floor(viewport.width));
        pageCanvas.height = Math.max(1, Math.floor(viewport.height));
        const ctx = pageCanvas.getContext('2d');
        if (!ctx) continue;

        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);

        await page.render({
          canvasContext: ctx,
          viewport,
          canvas: pageCanvas,
        }).promise;

        for (const req of pageReqs) {
          const x = Math.max(0, Math.min(1, req.rect.x));
          const y = Math.max(0, Math.min(1, req.rect.y));
          const w = Math.max(0.01, Math.min(1 - x, req.rect.w));
          const h = Math.max(0.01, Math.min(1 - y, req.rect.h));

          const sx = Math.max(0, Math.floor(x * pageCanvas.width));
          const sy = Math.max(0, Math.floor(y * pageCanvas.height));
          const sw = Math.max(1, Math.min(pageCanvas.width - sx, Math.ceil(w * pageCanvas.width)));
          const sh = Math.max(1, Math.min(pageCanvas.height - sy, Math.ceil(h * pageCanvas.height)));

          const outCanvas = document.createElement('canvas');
          outCanvas.width = sw;
          outCanvas.height = sh;
          const outCtx = outCanvas.getContext('2d');
          if (!outCtx) continue;
          outCtx.fillStyle = '#FFFFFF';
          outCtx.fillRect(0, 0, sw, sh);
          outCtx.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
          results.set(req.key, outCanvas.toDataURL('image/png'));
        }
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }

  return results;
}

function extractSequenceKey(fileName: string): string | null {
  const base = fileName.replace(/\.(?:pdf|png|jpe?g|webp|bmp|gif|docx?)$/i, '').trim();
  if (!base) return null;

  const cnMatch = base.match(/第\s*([一二三四五六七八九十百\d]+)\s*[次章讲节单元套份篇回课]/);
  if (cnMatch) {
    const num = parseChineseOrArabicNum(cnMatch[1]);
    if (num !== null && num > 0) return `seq-${num}`;
  }

  const kwMatch = base.match(
    /(?:hw|homework|assignment|lab|ch|chapter|unit|part|set|test|exam|ans|answer|key|作业|练习|实验|测试|试卷|答案|解答)[_\-\s第]*(\d{1,3})/i,
  );
  if (kwMatch) {
    const num = Number(kwMatch[1]);
    if (Number.isFinite(num) && num > 0) return `seq-${num}`;
  }

  // Strip parenthesized course codes like (2) / （2） before falling back to standalone number
  const withoutParens = base.replace(/[（(][^）)]{1,6}[）)]/g, ' ');
  const nums = Array.from(withoutParens.matchAll(/(\d{1,3})/g));
  if (nums.length > 0) {
    const lastNum = Number(nums[nums.length - 1][1]);
    if (Number.isFinite(lastNum) && lastNum > 0) return `seq-${lastNum}`;
  }
  return null;
}

export function buildPdfBatchPlans(opts: {
  qPageCount: number;
  qChapters?: PdfChapterSpan[];
  qSourceFiles?: SessionSourceFileEntry[];
  aPageCount?: number;
  aChapters?: PdfChapterSpan[];
  aSourceFiles?: SessionSourceFileEntry[];
  mode: 'files' | 'chapters' | 'by_pages' | 'single';
  pagesPerBatch?: number;
}): PdfBatchPlan[] {
  const qTotal = Math.max(1, opts.qPageCount);
  const aTotal = opts.aPageCount && opts.aPageCount > 0 ? opts.aPageCount : undefined;
  const qChs = opts.qChapters ?? [];
  const aChs = opts.aChapters ?? [];
  const qFiles = opts.qSourceFiles ?? [];
  const aFiles = opts.aSourceFiles ?? [];

  if (opts.mode === 'single') {
    return [
      {
        id: 'batch-1',
        label: '整本全部页面',
        qStart: 1,
        qEnd: qTotal,
        ...(aTotal ? { aStart: 1, aEnd: aTotal } : {}),
      },
    ];
  }

  if (opts.mode === 'files' && qFiles.length >= 2) {
    // Build unique key lookup for answer source files
    const aKeyCounts = new Map<string, number>();
    const aKeyEntry = new Map<string, SessionSourceFileEntry>();
    for (const af of aFiles) {
      const k = extractSequenceKey(af.fileName);
      if (!k) continue;
      aKeyCounts.set(k, (aKeyCounts.get(k) ?? 0) + 1);
      aKeyEntry.set(k, af);
    }
    const uniqueAnsByKey = new Map<string, SessionSourceFileEntry>();
    for (const [k, count] of aKeyCounts.entries()) {
      if (count === 1) {
        const entry = aKeyEntry.get(k);
        if (entry) uniqueAnsByKey.set(k, entry);
      }
    }

    return qFiles.map((qf, idx) => {
      const qStart = qf.startPage ?? 1;
      const qEnd = qf.endPage ?? qStart;
      const label =
        qf.fileName.replace(/\.(?:pdf|png|jpe?g|webp|bmp|gif)$/i, '').trim() || qf.fileName;

      let aStart: number | undefined;
      let aEnd: number | undefined;

      if (aTotal) {
        let matchedAns: SessionSourceFileEntry | undefined;
        if (aFiles.length >= 2) {
          const qKey = extractSequenceKey(qf.fileName);
          if (qKey && uniqueAnsByKey.has(qKey)) {
            matchedAns = uniqueAnsByKey.get(qKey);
          } else if (aFiles.length === qFiles.length) {
            matchedAns = aFiles[idx];
          }
        }

        if (matchedAns && matchedAns.startPage !== undefined) {
          aStart = matchedAns.startPage;
          aEnd = matchedAns.endPage ?? matchedAns.startPage;
        } else {
          aStart = Math.max(1, Math.min(aTotal, Math.round(((qStart - 1) / qTotal) * aTotal) + 1));
          aEnd = Math.max(aStart, Math.min(aTotal, Math.round((qEnd / qTotal) * aTotal)));
        }
      }

      return {
        id: `batch-file-${qf.id}`,
        label,
        qStart,
        qEnd,
        ...(aStart !== undefined && aEnd !== undefined ? { aStart, aEnd } : {}),
      };
    });
  }

  if (opts.mode === 'chapters' && qChs.length >= 2) {
    const ansByKey = new Map<string, PdfChapterSpan>();
    for (const ac of aChs) {
      if (ac.chapterKey) ansByKey.set(ac.chapterKey, ac);
    }

    return qChs.map((qc, idx) => {
      let matchedAns: PdfChapterSpan | undefined;
      if (qc.chapterKey && ansByKey.has(qc.chapterKey)) {
        matchedAns = ansByKey.get(qc.chapterKey);
      } else if (aChs.length === qChs.length) {
        matchedAns = aChs[idx];
      }

      let aStart: number | undefined;
      let aEnd: number | undefined;
      if (matchedAns) {
        aStart = matchedAns.startPage;
        aEnd = matchedAns.endPage;
      } else if (aTotal) {
        // Proportional fallback when answer PDF lacks matching chapter headings
        aStart = Math.max(1, Math.min(aTotal, Math.round(((qc.startPage - 1) / qTotal) * aTotal) + 1));
        aEnd = Math.max(aStart, Math.min(aTotal, Math.round((qc.endPage / qTotal) * aTotal)));
      }

      return {
        id: `batch-ch-${idx + 1}`,
        label: qc.title,
        qStart: qc.startPage,
        qEnd: qc.endPage,
        ...(aStart !== undefined && aEnd !== undefined ? { aStart, aEnd } : {}),
      };
    });
  }

  // Fixed pages per batch
  const perBatch = Math.max(1, Math.floor(opts.pagesPerBatch ?? 6));
  const plans: PdfBatchPlan[] = [];
  let idx = 0;
  for (let p = 1; p <= qTotal; p += perBatch) {
    idx += 1;
    const qStart = p;
    const qEnd = Math.min(qTotal, p + perBatch - 1);
    let aStart: number | undefined;
    let aEnd: number | undefined;
    if (aTotal) {
      aStart = Math.max(1, Math.min(aTotal, Math.round(((qStart - 1) / qTotal) * aTotal) + 1));
      aEnd = Math.max(aStart, Math.min(aTotal, Math.round((qEnd / qTotal) * aTotal)));
    }
    plans.push({
      id: `batch-p-${idx}`,
      label: `第 ${idx} 批`,
      qStart,
      qEnd,
      ...(aStart !== undefined && aEnd !== undefined ? { aStart, aEnd } : {}),
    });
  }
  return plans;
}
