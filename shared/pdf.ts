import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { ensureDocxBuffer } from './doc-convert.js';
import { getImportSession, type StoredImportSession } from './docx.js';
import { IMPORT_TMP_DIR, writeJsonAtomic } from './store.js';
import type { AttachedAnswerFileInfo, PdfChapterSpan } from './types.js';

function sanitizeSessionId(sessionId: string): string {
  const clean = sessionId.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(clean)) {
    throw new Error(`Invalid import session id "${sessionId}".`);
  }
  return clean;
}

function makePdfSessionId(): string {
  return `pdf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function sanitizeChapters(raw: unknown, pageCount: number): PdfChapterSpan[] {
  if (!Array.isArray(raw)) return [];
  const out: PdfChapterSpan[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const title = String(obj.title ?? '').trim();
    const startPage = Math.max(1, Math.min(pageCount, Math.floor(Number(obj.startPage ?? 1) || 1)));
    const endPage = Math.max(startPage, Math.min(pageCount, Math.floor(Number(obj.endPage ?? startPage) || startPage)));
    if (!title) continue;
    out.push({
      index: out.length + 1,
      title,
      ...(typeof obj.chapterKey === 'string' && obj.chapterKey.trim()
        ? { chapterKey: obj.chapterKey.trim() }
        : {}),
      startPage,
      endPage,
      ...(typeof obj.midPageStart === 'boolean' ? { midPageStart: obj.midPageStart } : {}),
    });
  }
  return out;
}

export function getImportSessionPdfPath(sessionId: string, which: 'question' | 'answer'): string {
  const safeId = sanitizeSessionId(sessionId);
  return path.join(IMPORT_TMP_DIR, safeId, which === 'answer' ? 'answer.pdf' : 'source.pdf');
}

export function getImportSessionAnswerDocxPath(sessionId: string): string {
  const safeId = sanitizeSessionId(sessionId);
  return path.join(IMPORT_TMP_DIR, safeId, 'answer_annotated.docx');
}

export async function unpackPdfToSession(
  buffer: Buffer,
  fileName: string,
  rawChapters?: PdfChapterSpan[],
): Promise<StoredImportSession> {
  if (!buffer || buffer.length === 0) {
    throw new Error('PDF 文件内容为空。');
  }

  let pdfDoc: PDFDocument;
  try {
    pdfDoc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  } catch (err: unknown) {
    throw new Error(
      `无法解析 PDF 文件，请确认文件未损坏且未设置打开密码。（${err instanceof Error ? err.message : String(err)}）`,
    );
  }

  const pageCount = pdfDoc.getPageCount();
  if (pageCount <= 0) {
    throw new Error('PDF 文件不包含任何页面。');
  }

  const sessionId = makePdfSessionId();
  const sessionDir = path.join(IMPORT_TMP_DIR, sessionId);
  const imagesDir = path.join(sessionDir, 'images');
  await fs.mkdir(imagesDir, { recursive: true });
  await fs.writeFile(path.join(sessionDir, 'source.pdf'), buffer);

  const chapters = sanitizeChapters(rawChapters, pageCount);
  const partCount =
    chapters.length >= 2 ? chapters.length : Math.max(1, Math.ceil(pageCount / 6));

  const session: StoredImportSession = {
    sessionId,
    kind: 'pdf',
    fileName: fileName || 'document.pdf',
    createdAt: new Date().toISOString(),
    paragraphCount: 0,
    totalChars: 0,
    estimatedQuestionCount: Math.max(1, pageCount * 8),
    recommendedSplit: {
      strategy: pageCount <= 8 ? 'single' : 'by_size',
      batchSize: 40,
      partCount,
      reason:
        chapters.length >= 2
          ? `已识别 ${chapters.length} 个章节，建议按章切片喂给 AI，公式与题号最稳定`
          : pageCount <= 8
            ? `共 ${pageCount} 页，可直接整份发给 AI 一次转换`
            : `共 ${pageCount} 页，建议按每 6–8 页切片分批喂给 AI，避免截断`,
    },
    images: [],
    chunks: [],
    paragraphs: [],
    annotatedDownloadUrl: '',
    unsupportedCount: 0,
    pageCount,
    pdfUrl: `/api/import/sessions/${encodeURIComponent(sessionId)}/pdf`,
    chapters,
  };

  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

export async function updatePdfSessionChapters(
  sessionId: string,
  rawChapters: PdfChapterSpan[],
  target: 'question' | 'answer' = 'question',
): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }

  if (target === 'answer') {
    if (!session.answerFile || session.answerFile.kind !== 'pdf') {
      throw new Error('当前会话未附加 PDF 答案文件。');
    }
    const pageCount = session.answerFile.pageCount ?? 1;
    session.answerFile = {
      ...session.answerFile,
      chapters: sanitizeChapters(rawChapters, pageCount),
    };
  } else {
    const pageCount = session.pageCount ?? 1;
    session.chapters = sanitizeChapters(rawChapters, pageCount);
  }

  await writeJsonAtomic(path.join(IMPORT_TMP_DIR, safeId, 'meta.json'), session);
  return session;
}

export async function attachAnswerFileToSession(
  sessionId: string,
  buffer: Buffer,
  fileName: string,
  rawChapters?: PdfChapterSpan[],
): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }
  if (!buffer || buffer.length === 0) {
    throw new Error('答案文件内容为空。');
  }

  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  const lower = (fileName || '').toLowerCase();

  // Clean up any previous answer file
  await Promise.allSettled([
    fs.unlink(path.join(sessionDir, 'answer.pdf')),
    fs.unlink(path.join(sessionDir, 'answer_annotated.docx')),
  ]);

  let answerInfo: AttachedAnswerFileInfo;

  if (lower.endsWith('.pdf')) {
    let pdfDoc: PDFDocument;
    try {
      pdfDoc = await PDFDocument.load(buffer, { ignoreEncryption: true });
    } catch (err: unknown) {
      throw new Error(
        `无法解析答案 PDF 文件，请确认未加密且未损坏。（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    const pageCount = pdfDoc.getPageCount();
    if (pageCount <= 0) {
      throw new Error('答案 PDF 不包含任何页面。');
    }
    await fs.writeFile(path.join(sessionDir, 'answer.pdf'), buffer);
    answerInfo = {
      kind: 'pdf',
      fileName: fileName || 'answers.pdf',
      pageCount,
      chapters: sanitizeChapters(rawChapters, pageCount),
      pdfUrl: `/api/import/sessions/${encodeURIComponent(safeId)}/answer.pdf`,
    };
  } else if (lower.endsWith('.docx') || lower.endsWith('.doc')) {
    const converted = await ensureDocxBuffer(buffer, fileName);
    await fs.writeFile(path.join(sessionDir, 'answer_annotated.docx'), converted.buffer);
    answerInfo = {
      kind: 'docx',
      fileName: fileName || 'answers.docx',
      convertedFromDoc: converted.convertedFromDoc,
      annotatedDownloadUrl: `/api/import/sessions/${encodeURIComponent(safeId)}/answer-annotated.docx`,
    };
  } else {
    throw new Error('答案文件仅支持 .pdf、.docx 或 .doc 格式。');
  }

  session.answerFile = answerInfo;
  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

export async function removeAnswerFileFromSession(sessionId: string): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }
  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  await Promise.allSettled([
    fs.unlink(path.join(sessionDir, 'answer.pdf')),
    fs.unlink(path.join(sessionDir, 'answer_annotated.docx')),
  ]);
  delete session.answerFile;
  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

function clampRange(
  startRaw: number | undefined,
  endRaw: number | undefined,
  maxPages: number,
): [number, number] {
  const start = Math.max(1, Math.min(maxPages, Math.floor(startRaw ?? 1)));
  const end = Math.max(start, Math.min(maxPages, Math.floor(endRaw ?? maxPages)));
  return [start, end];
}

function stampPageLabel(
  page: ReturnType<PDFDocument['getPage']>,
  font: Awaited<ReturnType<PDFDocument['embedFont']>>,
  label: string,
  accent: 'question' | 'answer',
): void {
  try {
    const box = page.getCropBox?.() ?? page.getMediaBox();
    const fontSize = 8.5;
    const textWidth = font.widthOfTextAtSize(label, fontSize);
    const padX = 5;
    const padY = 2.5;
    const rectW = textWidth + padX * 2;
    const rectH = fontSize + padY * 2;
    const x = box.x + Math.max(8, box.width - rectW - 10);
    const y = box.y + Math.max(8, box.height - rectH - 8);

    page.drawRectangle({
      x,
      y,
      width: rectW,
      height: rectH,
      color: accent === 'question' ? rgb(0.94, 0.95, 1) : rgb(0.92, 0.99, 0.95),
      borderColor: accent === 'question' ? rgb(0.72, 0.76, 0.95) : rgb(0.65, 0.89, 0.76),
      borderWidth: 0.6,
      opacity: 0.9,
    });

    page.drawText(label, {
      x: x + padX,
      y: y + padY + 1,
      size: fontSize,
      font,
      color: accent === 'question' ? rgb(0.24, 0.28, 0.62) : rgb(0.08, 0.45, 0.28),
    });
  } catch {
    // Ignore stamping failures on exotic page geometries; original page stays intact
  }
}

function addSeparatorPage(
  outDoc: PDFDocument,
  font: Awaited<ReturnType<PDFDocument['embedFont']>>,
  boldFont: Awaited<ReturnType<PDFDocument['embedFont']>>,
  qStart: number,
  qEnd: number,
  aStart: number,
  aEnd: number,
): void {
  const page = outDoc.addPage([595, 842]);
  const cardX = 64;
  const cardY = 340;
  const cardW = 467;
  const cardH = 170;

  page.drawRectangle({
    x: cardX,
    y: cardY,
    width: cardW,
    height: cardH,
    color: rgb(0.96, 0.97, 1),
    borderColor: rgb(0.45, 0.49, 0.88),
    borderWidth: 1.5,
  });

  const title = 'PART 2 : REFERENCE ANSWERS';
  const titleSize = 20;
  const titleW = boldFont.widthOfTextAtSize(title, titleSize);
  page.drawText(title, {
    x: cardX + (cardW - titleW) / 2,
    y: cardY + 112,
    size: titleSize,
    font: boldFont,
    color: rgb(0.2, 0.24, 0.58),
  });

  const sub1 = `Questions: Pages ${qStart}-${qEnd}   |   Answers: Pages ${aStart}-${aEnd}`;
  const sub1Size = 11.5;
  const sub1W = font.widthOfTextAtSize(sub1, sub1Size);
  page.drawText(sub1, {
    x: cardX + (cardW - sub1W) / 2,
    y: cardY + 72,
    size: sub1Size,
    font,
    color: rgb(0.25, 0.3, 0.42),
  });

  const sub2 = 'Align each answer strictly by section/type and question number.';
  const sub2Size = 10;
  const sub2W = font.widthOfTextAtSize(sub2, sub2Size);
  page.drawText(sub2, {
    x: cardX + (cardW - sub2W) / 2,
    y: cardY + 42,
    size: sub2Size,
    font,
    color: rgb(0.42, 0.47, 0.58),
  });
}

function sanitizeFileSegment(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 36);
}

export async function buildPdfSliceBuffer(
  sessionId: string,
  opts: {
    kind: 'combined' | 'question' | 'answer';
    qStart?: number;
    qEnd?: number;
    aStart?: number;
    aEnd?: number;
    label?: string;
  },
): Promise<{ buffer: Buffer; downloadName: string }> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }

  const outDoc = await PDFDocument.create();
  const font = await outDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await outDoc.embedFont(StandardFonts.HelveticaBold);

  const wantQuestion = opts.kind === 'question' || opts.kind === 'combined';
  const wantAnswer = opts.kind === 'answer' || opts.kind === 'combined';

  let qRange: [number, number] | null = null;
  let aRange: [number, number] | null = null;

  if (wantQuestion) {
    const qPath = getImportSessionPdfPath(safeId, 'question');
    const qBytes = await fs.readFile(qPath);
    const qDoc = await PDFDocument.load(qBytes, { ignoreEncryption: true });
    const qTotal = qDoc.getPageCount();
    qRange = clampRange(opts.qStart, opts.qEnd, qTotal);

    const indices: number[] = [];
    for (let p = qRange[0]; p <= qRange[1]; p += 1) indices.push(p - 1);
    const copied = await outDoc.copyPages(qDoc, indices);
    copied.forEach((page, idx) => {
      outDoc.addPage(page);
      stampPageLabel(page, font, `[#Page ${qRange![0] + idx}]`, 'question');
    });
  }

  if (wantAnswer && session.answerFile?.kind === 'pdf') {
    const aPath = getImportSessionPdfPath(safeId, 'answer');
    const aBytes = await fs.readFile(aPath);
    const aDoc = await PDFDocument.load(aBytes, { ignoreEncryption: true });
    const aTotal = aDoc.getPageCount();
    aRange = clampRange(opts.aStart, opts.aEnd, aTotal);

    if (wantQuestion && qRange) {
      addSeparatorPage(outDoc, font, boldFont, qRange[0], qRange[1], aRange[0], aRange[1]);
    }

    const indices: number[] = [];
    for (let p = aRange[0]; p <= aRange[1]; p += 1) indices.push(p - 1);
    const copied = await outDoc.copyPages(aDoc, indices);
    copied.forEach((page, idx) => {
      outDoc.addPage(page);
      stampPageLabel(page, font, `[Ans P${aRange![0] + idx}]`, 'answer');
    });
  } else if (opts.kind === 'answer') {
    throw new Error('当前会话未附加 PDF 答案文件。');
  }

  if (outDoc.getPageCount() === 0) {
    throw new Error('未选择任何有效页面。');
  }

  const savedBytes = await outDoc.save();
  const baseName = sanitizeFileSegment(session.fileName.replace(/\.pdf$/i, '') || 'quiz');
  const labelPart = opts.label ? `_${sanitizeFileSegment(opts.label)}` : '';
  const qPart = qRange ? `_题P${qRange[0]}-${qRange[1]}` : '';
  const aPart = aRange ? `_答P${aRange[0]}-${aRange[1]}` : '';
  const downloadName = `${baseName}${labelPart}${qPart}${aPart}.pdf`;

  return {
    buffer: Buffer.from(savedBytes),
    downloadName,
  };
}
