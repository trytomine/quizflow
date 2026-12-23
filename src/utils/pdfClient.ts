import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PdfBatchPlan, PdfChapterSpan } from '../../shared/types';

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
 * Inspect a PDF ArrayBuffer in browser via pdfjs-dist and auto-detect
 * chapter page spans (handling mid-page chapter starts so shared boundary pages are preserved).
 */
export async function detectPdfChaptersFromBuffer(
  data: ArrayBuffer,
): Promise<{ pageCount: number; chapters: PdfChapterSpan[] }> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(data.slice(0)),
    ...PDFJS_DOC_OPTIONS,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    const pageCount = pdfDoc.numPages;

    // 1. Try PDF Outline (bookmarks) first if it has >= 2 chapter-like entries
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
          const chapters: PdfChapterSpan[] = outlineHits.map((h, i) => {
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
          return { pageCount, chapters };
        }
      }
    } catch {
      // fallback to visual text scan
    }

    // 2. Scan page text lines in parallel batches of 6
    const rawHits: Array<{
      page: number;
      title: string;
      chapterKey: string;
      midPageStart: boolean;
    }> = [];

    const BATCH = 6;
    for (let start = 1; start <= pageCount; start += BATCH) {
      const end = Math.min(pageCount, start + BATCH - 1);
      const pageNums = Array.from({ length: end - start + 1 }, (_, i) => start + i);
      const batchResults = await Promise.all(
        pageNums.map(async (pageNum) => {
          const page = await pdfDoc.getPage(pageNum);
          try {
            const viewport = page.getViewport({ scale: 1 });
            const textContent = await page.getTextContent();
            const lines = groupTextItemsIntoLines(
              textContent.items as Array<{ str?: string; transform?: number[] }>,
            );
            const hitsOnPage: Array<{
              page: number;
              title: string;
              chapterKey: string;
              midPageStart: boolean;
            }> = [];

            for (let li = 0; li < lines.length; li += 1) {
              const matched = matchChapterHeading(lines[li].text);
              if (!matched) continue;

              // Count substantial lines above this heading (excluding bare page numbers / "参考答案")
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
              // Usually at most 1-2 chapter headings per page
            }
            return hitsOnPage;
          } finally {
            page.cleanup();
          }
        }),
      );
      for (const list of batchResults) rawHits.push(...list);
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
      return { pageCount, chapters: [] };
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

    return { pageCount, chapters };
  } finally {
    await loadingTask.destroy();
  }
}

export function buildPdfBatchPlans(opts: {
  qPageCount: number;
  qChapters?: PdfChapterSpan[];
  aPageCount?: number;
  aChapters?: PdfChapterSpan[];
  mode: 'chapters' | 'by_pages' | 'single';
  pagesPerBatch?: number;
}): PdfBatchPlan[] {
  const qTotal = Math.max(1, opts.qPageCount);
  const aTotal = opts.aPageCount && opts.aPageCount > 0 ? opts.aPageCount : undefined;
  const qChs = opts.qChapters ?? [];
  const aChs = opts.aChapters ?? [];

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
