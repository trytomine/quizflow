import type { PdfNormalizedRect } from './types.js';

export interface PdfTextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
}

export interface PdfPageDetectionInput {
  fnArray: ArrayLike<number>;
  argsArray: ArrayLike<unknown>;
  textItems: PdfTextItemLike[];
  viewportWidth: number;
  viewportHeight: number;
  viewportTransform: number[];
  ops: Record<string, number>;
}

export interface DetectedFigureCandidate {
  rect: PdfNormalizedRect;
  kind: 'image' | 'form' | 'vector';
}

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface TypedBox extends Box {
  kind: 'image' | 'form' | 'vector';
}

function mulMat(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function transformBox(m: number[], minX: number, minY: number, maxX: number, maxY: number): Box {
  const pts: Array<[number, number]> = [
    [minX, minY],
    [maxX, minY],
    [minX, maxY],
    [maxX, maxY],
  ];
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const [x, y] of pts) {
    const tx = m[0] * x + m[2] * y + m[4];
    const ty = m[1] * x + m[3] * y + m[5];
    if (tx < x1) x1 = tx;
    if (ty < y1) y1 = ty;
    if (tx > x2) x2 = tx;
    if (ty > y2) y2 = ty;
  }
  return { x1, y1, x2, y2 };
}

function clampBox(b: Box, W: number, H: number): Box {
  return {
    x1: Math.max(0, Math.min(W, b.x1)),
    y1: Math.max(0, Math.min(H, b.y1)),
    x2: Math.max(0, Math.min(W, b.x2)),
    y2: Math.max(0, Math.min(H, b.y2)),
  };
}

function boxW(b: Box): number {
  return Math.max(0, b.x2 - b.x1);
}

function boxH(b: Box): number {
  return Math.max(0, b.y2 - b.y1);
}

function overlapRatio(a: Box, b: Box): number {
  const ix1 = Math.max(a.x1, b.x1);
  const iy1 = Math.max(a.y1, b.y1);
  const ix2 = Math.min(a.x2, b.x2);
  const iy2 = Math.min(a.y2, b.y2);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const minArea = Math.min(boxW(a) * boxH(a), boxW(b) * boxH(b));
  return minArea > 0 ? inter / minArea : 0;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function asNumberArray(val: unknown, minLen: number): number[] | null {
  if (!val || typeof val !== 'object') return null;
  const arr = val as ArrayLike<number>;
  if (typeof arr.length !== 'number' || arr.length < minLen) return null;
  const out: number[] = [];
  for (let i = 0; i < minLen; i += 1) {
    const n = Number(arr[i]);
    if (!Number.isFinite(n)) return null;
    out.push(n);
  }
  return out;
}

/**
 * Pure geometric figure detector for a single PDF page.
 * Detects:
 * 1. Embedded raster images (/Image XObjects, excluding tiny icons & full-page scans)
 * 2. Large vector /Form XObjects (excluding small MathType formula boxes)
 * 3. Clustered top-level inline vector drawings (Word/WPS shapes, excluding underlines/rules)
 */
export function detectFiguresFromPdfPageData(
  opts: PdfPageDetectionInput,
): DetectedFigureCandidate[] {
  const { fnArray, argsArray, textItems, viewportWidth: W, viewportHeight: H, ops } = opts;
  if (!(W > 0 && H > 0)) return [];

  const paintOpIds = new Set<number>(
    [
      ops.stroke,
      ops.closeStroke,
      ops.fill,
      ops.eoFill,
      ops.fillStroke,
      ops.eoFillStroke,
      ops.closeFillStroke,
      ops.closeEOFillStroke,
    ].filter((v): v is number => typeof v === 'number'),
  );

  let ctm = [...opts.viewportTransform];
  const stack: number[][] = [];
  let formDepth = 0;

  const strongBoxes: TypedBox[] = [];
  const pathPrimitives: Box[] = [];

  for (let i = 0; i < fnArray.length; i += 1) {
    const fn = fnArray[i];
    const args = argsArray[i] as unknown[] | undefined;

    if (fn === ops.save) {
      stack.push([...ctm]);
    } else if (fn === ops.restore) {
      const popped = stack.pop();
      if (popped) ctm = popped;
    } else if (fn === ops.transform) {
      const mat = asNumberArray(args, 6);
      if (mat) ctm = mulMat(ctm, mat);
    } else if (fn === ops.paintFormXObjectBegin) {
      stack.push([...ctm]);
      const matrix = asNumberArray(args?.[0], 6);
      const bbox = asNumberArray(args?.[1], 4);
      if (matrix) {
        ctm = mulMat(ctm, matrix);
      }
      if (formDepth === 0 && bbox) {
        const b = clampBox(transformBox(ctm, bbox[0], bbox[1], bbox[2], bbox[3]), W, H);
        const w = boxW(b);
        const h = boxH(b);
        if (w >= 46 && h >= 38 && (w * h) / (W * H) < 0.72) {
          strongBoxes.push({ ...b, kind: 'form' });
        }
      }
      formDepth += 1;
    } else if (fn === ops.paintFormXObjectEnd) {
      formDepth = Math.max(0, formDepth - 1);
      const popped = stack.pop();
      if (popped) ctm = popped;
    } else if (
      fn === ops.paintImageXObject ||
      fn === ops.paintInlineImageXObject
    ) {
      // Skip tiny raster patterns/masks (e.g. 2x2 stipples inside MathType formulas)
      const natW = typeof args?.[1] === 'number' ? args[1] : null;
      const natH = typeof args?.[2] === 'number' ? args[2] : null;
      if ((natW !== null && natW < 16) || (natH !== null && natH < 16)) continue;

      const b = clampBox(transformBox(ctm, 0, 0, 1, 1), W, H);
      const w = boxW(b);
      const h = boxH(b);
      const area = w * h;
      const areaRatio = area / (W * H);
      if (Math.max(w, h) >= 34 && Math.min(w, h) >= 14 && area >= 650 && areaRatio < 0.72) {
        strongBoxes.push({ ...b, kind: 'image' });
      }
    } else if (fn === ops.constructPath && formDepth === 0) {
      const paintOp = args?.[0];
      const minMax = asNumberArray(args?.[2], 4);
      if (typeof paintOp === 'number' && paintOpIds.has(paintOp) && minMax) {
        const b = clampBox(transformBox(ctm, minMax[0], minMax[1], minMax[2], minMax[3]), W, H);
        const w = boxW(b);
        const h = boxH(b);
        const areaRatio = (w * h) / (W * H);
        if (areaRatio > 0.55) continue;
        if (w < 1.5 && h < 1.5) continue;
        // Skip header rules & fill-in-the-blank underlines
        if (h <= 2.5 && w >= 20) continue;
        // Skip top-right [#Page N] stamp badge
        if (b.x1 > W * 0.78 && b.y2 < H * 0.06) continue;
        pathPrimitives.push(b);
      }
    }
  }

  // Exclude primitives already contained in a strong image/form box
  const freePrimitives = pathPrimitives.filter(
    (p) =>
      !strongBoxes.some(
        (sb) =>
          p.x1 >= sb.x1 - 4 && p.x2 <= sb.x2 + 4 && p.y1 >= sb.y1 - 4 && p.y2 <= sb.y2 + 4,
      ),
  );

  // Cluster remaining inline vector primitives (gap = 14pt)
  const clusters: TypedBox[] = [];
  const used = new Array<boolean>(freePrimitives.length).fill(false);
  const GAP = 14;

  for (let i = 0; i < freePrimitives.length; i += 1) {
    if (used[i]) continue;
    used[i] = true;
    const cur = { ...freePrimitives[i], count: 1 };
    let changed = true;
    while (changed) {
      changed = false;
      for (let j = 0; j < freePrimitives.length; j += 1) {
        if (used[j]) continue;
        const p = freePrimitives[j];
        if (
          p.x1 <= cur.x2 + GAP &&
          p.x2 >= cur.x1 - GAP &&
          p.y1 <= cur.y2 + GAP &&
          p.y2 >= cur.y1 - GAP
        ) {
          used[j] = true;
          cur.x1 = Math.min(cur.x1, p.x1);
          cur.y1 = Math.min(cur.y1, p.y1);
          cur.x2 = Math.max(cur.x2, p.x2);
          cur.y2 = Math.max(cur.y2, p.y2);
          cur.count += 1;
          changed = true;
        }
      }
    }
    const w = boxW(cur);
    const h = boxH(cur);
    if (cur.count >= 3 && w >= 42 && h >= 34 && (w * h) / (W * H) < 0.55) {
      clusters.push({ x1: cur.x1, y1: cur.y1, x2: cur.x2, y2: cur.y2, kind: 'vector' });
    }
  }

  // Merge ONLY significantly overlapping boxes (>= 25% of smaller box); never merge merely adjacent figures
  const all: TypedBox[] = [...strongBoxes, ...clusters];
  const merged: TypedBox[] = [];
  for (const b of all) {
    const hit = merged.find((m) => overlapRatio(m, b) >= 0.25);
    if (hit) {
      hit.x1 = Math.min(hit.x1, b.x1);
      hit.y1 = Math.min(hit.y1, b.y1);
      hit.x2 = Math.max(hit.x2, b.x2);
      hit.y2 = Math.max(hit.y2, b.y2);
    } else {
      merged.push({ ...b });
    }
  }

  // Collect text item bounding boxes in viewport coordinates
  const textBoxes: Array<Box & { str: string }> = [];
  for (const it of textItems) {
    const str = (it.str ?? '').trim();
    if (!str) continue;
    const itemTransform = asNumberArray(it.transform, 6);
    if (!itemTransform) continue;
    const tx = mulMat(opts.viewportTransform, itemTransform);
    const fontH = Math.hypot(tx[2], tx[3]) || Math.abs(it.height ?? 0) || 10;
    const x1 = tx[4];
    const y2 = tx[5];
    const y1 = y2 - fontH;
    const x2 = x1 + (it.width && it.width > 0 ? it.width : str.length * fontH * 0.6);
    textBoxes.push({ str, x1, y1, x2, y2 });
  }

  // Non-chaining expansion: always measure proximity against `orig`
  for (const b of merged) {
    const orig: Box = { x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 };
    const isVec = b.kind === 'vector';

    for (const tb of textBoxes) {
      const isCaption = /^(?:图|Fig\.?)\s*[\d\-－—.]+/i.test(tb.str);
      if (isCaption) {
        const horizOverlap = Math.min(orig.x2 + 12, tb.x2) - Math.max(orig.x1 - 12, tb.x1);
        const below = tb.y1 >= orig.y2 - 6 && tb.y1 <= orig.y2 + 24;
        if (horizOverlap > 0 && below) {
          b.x1 = Math.min(b.x1, tb.x1);
          b.x2 = Math.max(b.x2, tb.x2);
          b.y2 = Math.max(b.y2, tb.y2);
        }
        continue;
      }

      if (tb.str.length > 6) continue;
      if (/[，。？！；：、（）()[\]的了是在有为中与和]/.test(tb.str)) continue;
      if (/^\d+[、.．]?$/.test(tb.str)) continue;

      const padX = isVec ? 16 : 8;
      const padY = isVec ? 14 : 6;
      const nearX = tb.x1 <= orig.x2 + padX && tb.x2 >= orig.x1 - padX;
      const nearY = tb.y1 <= orig.y2 + padY && tb.y2 >= orig.y1 - padY;
      if (nearX && nearY) {
        b.x1 = Math.min(b.x1, tb.x1);
        b.y1 = Math.min(b.y1, tb.y1);
        b.x2 = Math.max(b.x2, tb.x2);
        b.y2 = Math.max(b.y2, tb.y2);
      }
    }

    // Add subtle padding & clamp to page bounds
    b.x1 = Math.max(0, b.x1 - 5);
    b.y1 = Math.max(0, b.y1 - 5);
    b.x2 = Math.min(W, b.x2 + 5);
    b.y2 = Math.min(H, b.y2 + 5);
  }

  // Sort reading order: top-to-bottom, left-to-right
  merged.sort((a, b) => (Math.abs(a.y1 - b.y1) > 25 ? a.y1 - b.y1 : a.x1 - b.x1));

  return merged
    .filter((b) => boxW(b) >= 10 && boxH(b) >= 10)
    .map((b) => ({
      kind: b.kind,
      rect: {
        x: round4(b.x1 / W),
        y: round4(b.y1 / H),
        w: round4((b.x2 - b.x1) / W),
        h: round4((b.y2 - b.y1) / H),
      },
    }));
}

/**
 * Match auto-detected PDF figure tokens such as "F1", "#F1", "f12".
 */
export function matchAutoFigureId(rawToken: string): string | null {
  const m = rawToken.trim().match(/^#?(F\d+)$/i);
  return m ? m[1].toUpperCase() : null;
}

/**
 * Parse ruler-based crop tokens emitted by external multimodal Chat AI, e.g.:
 * - "CROP: P1 72,60,96,78 图1-2"
 * - "CROP: page=1 box=[72,60,96,78] 示意图"
 * - "CROP: 第3页 720,600,960,780"
 */
export function parsePdfCropToken(
  rawToken: string,
): { page: number; rect: PdfNormalizedRect; hint?: string } | null {
  const trimmed = rawToken.trim();
  if (!/^CROP(?:\b|[:：\s-])/i.test(trimmed)) return null;
  const body = trimmed.replace(/^CROP[:：\s-]*/i, '').trim();
  if (!body) return null;

  // 1. Extract 1-based page number
  const pageMatch = body.match(/(?:page\s*[=:]?\s*|#?p\.?\s*|第\s*)(\d{1,4})\s*页?/i);
  if (!pageMatch) return null;
  const page = Number(pageMatch[1]);
  if (!Number.isFinite(page) || page < 1) return null;

  const afterPage = body.slice((pageMatch.index ?? 0) + pageMatch[0].length);

  // 2. Extract 4 numeric coordinates [x1, y1, x2, y2]
  const coordsMatch = afterPage.match(
    /(?:box\s*[=:]?\s*|bbox\s*[=:]?\s*)?\[?\s*(\d+(?:\.\d+)?)\s*[,，\s]+\s*(\d+(?:\.\d+)?)\s*[,，\s]+\s*(\d+(?:\.\d+)?)\s*[,，\s]+\s*(\d+(?:\.\d+)?)\s*\]?/i,
  );
  if (!coordsMatch) return null;

  let x1 = Number(coordsMatch[1]);
  let y1 = Number(coordsMatch[2]);
  let x2 = Number(coordsMatch[3]);
  let y2 = Number(coordsMatch[4]);
  if (![x1, y1, x2, y2].every((n) => Number.isFinite(n))) return null;

  const maxCoord = Math.max(x1, y1, x2, y2);
  if (maxCoord > 100) {
    // 0..1000 normalized scale
    x1 /= 1000;
    y1 /= 1000;
    x2 /= 1000;
    y2 /= 1000;
  } else if (maxCoord > 1.05) {
    // 0..100 percentage scale
    x1 /= 100;
    y1 /= 100;
    x2 /= 100;
    y2 /= 100;
  }

  x1 = Math.max(0, Math.min(1, x1));
  y1 = Math.max(0, Math.min(1, y1));
  x2 = Math.max(0, Math.min(1, x2));
  y2 = Math.max(0, Math.min(1, y2));

  if (x2 <= x1 + 0.02 || y2 <= y1 + 0.02) return null;

  const hintRaw = afterPage
    .slice((coordsMatch.index ?? 0) + coordsMatch[0].length)
    .replace(/^[\s,，:：\-]+/, '')
    .replace(/^(?:desc|label)\s*[=:]\s*/i, '')
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .trim();

  return {
    page: Math.floor(page),
    rect: {
      x: round4(x1),
      y: round4(y1),
      w: round4(x2 - x1),
      h: round4(y2 - y1),
    },
    ...(hintRaw ? { hint: hintRaw } : {}),
  };
}
