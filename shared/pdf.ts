import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { ensureDocxBuffer } from './doc-convert.js';
import { getImportSession, type StoredImportSession } from './docx.js';
import { IMPORT_TMP_DIR, writeJsonAtomic } from './store.js';
import type {
  AttachedAnswerFileInfo,
  PdfChapterSpan,
  PdfDetectedFigure,
  SessionSourceFileEntry,
} from './types.js';

export interface UploadedPdfOrImageInput {
  fileName: string;
  buffer: Buffer;
  chapters?: PdfChapterSpan[];
  figures?: PdfDetectedFigure[];
}

function sanitizeSessionId(sessionId: string): string {
  const clean = sessionId.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(clean)) {
    throw new Error(`Invalid import session id "${sessionId}".`);
  }
  return clean;
}

function sanitizeFileId(fileId: string): string {
  const clean = fileId.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(clean)) {
    throw new Error(`Invalid file id "${fileId}".`);
  }
  return clean;
}

function makePdfSessionId(): string {
  return `pdf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function makeEntryId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export function isImageFileName(name: string): boolean {
  return /\.(png|jpe?g|webp|bmp|gif)$/i.test(name || '');
}

export function detectImageFormat(buffer: Buffer): 'png' | 'jpeg' | null {
  if (!buffer || buffer.length < 4) return null;
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }
  return null;
}

export async function imageBufferToPdfBuffer(buffer: Buffer): Promise<Buffer> {
  const fmt = detectImageFormat(buffer);
  if (!fmt) {
    throw new Error('图片格式不受支持，请使用 PNG 或 JPG 截图。');
  }

  const doc = await PDFDocument.create();
  // Copy into a standalone Uint8Array (byteOffset === 0) to avoid pdf-lib JpegEmbedder bug on pooled Node Buffers
  const cleanBytes = new Uint8Array(buffer.byteLength);
  cleanBytes.set(buffer);
  const img = fmt === 'png' ? await doc.embedPng(cleanBytes) : await doc.embedJpg(cleanBytes);

  const naturalW = Math.max(1, img.width);
  const naturalH = Math.max(1, img.height);

  // Preserve aspect ratio cleanly; target 571pt width inside 595pt (A4 width), cap extreme heights
  let drawW = 571;
  let drawH = (naturalH / naturalW) * drawW;
  if (drawH > 13800) {
    const scale = 13800 / drawH;
    drawW = Math.max(100, drawW * scale);
    drawH = 13800;
  }

  const marginSide = 12;
  const marginBottom = 12;
  const marginTop = 24;
  const pageW = drawW + marginSide * 2;
  const pageH = drawH + marginTop + marginBottom;

  const page = doc.addPage([pageW, pageH]);
  page.drawRectangle({
    x: 0,
    y: 0,
    width: pageW,
    height: pageH,
    color: rgb(1, 1, 1),
  });
  page.drawImage(img, {
    x: marginSide,
    y: marginBottom,
    width: drawW,
    height: drawH,
  });

  const saved = await doc.save();
  return Buffer.from(saved);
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
    const endPage = Math.max(
      startPage,
      Math.min(pageCount, Math.floor(Number(obj.endPage ?? startPage) || startPage)),
    );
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

function sanitizeFigures(raw: unknown, pageCount: number): PdfDetectedFigure[] {
  if (!Array.isArray(raw)) return [];
  const out: PdfDetectedFigure[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const page = Math.max(1, Math.min(pageCount, Math.floor(Number(obj.page ?? 1) || 1)));
    const rectObj = obj.rect && typeof obj.rect === 'object' ? (obj.rect as Record<string, unknown>) : null;
    if (!rectObj) continue;
    const x = Math.max(0, Math.min(1, Number(rectObj.x ?? 0)));
    const y = Math.max(0, Math.min(1, Number(rectObj.y ?? 0)));
    const w = Math.max(0, Math.min(1 - x, Number(rectObj.w ?? 0)));
    const h = Math.max(0, Math.min(1 - y, Number(rectObj.h ?? 0)));
    if (![x, y, w, h].every((n) => Number.isFinite(n)) || w < 0.01 || h < 0.01) continue;
    const kind: 'image' | 'form' | 'vector' =
      obj.kind === 'image' || obj.kind === 'form' || obj.kind === 'vector' ? obj.kind : 'image';
    out.push({
      id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `F${out.length + 1}`,
      page,
      rect: {
        x: Math.round(x * 10000) / 10000,
        y: Math.round(y * 10000) / 10000,
        w: Math.round(w * 10000) / 10000,
        h: Math.round(h * 10000) / 10000,
      },
      kind,
    });
  }
  return out;
}

async function normalizeSingleFileToPdf(input: UploadedPdfOrImageInput): Promise<{
  pdfBuffer: Buffer;
  pageCount: number;
  kind: 'pdf' | 'image';
  chapters: PdfChapterSpan[];
  figures: PdfDetectedFigure[];
}> {
  if (!input.buffer || input.buffer.length === 0) {
    throw new Error(`文件「${input.fileName}」内容为空。`);
  }

  const lower = (input.fileName || '').toLowerCase();
  const imgFmt = detectImageFormat(input.buffer);

  if (imgFmt || isImageFileName(lower)) {
    const pdfBuffer = await imageBufferToPdfBuffer(input.buffer);
    return {
      pdfBuffer,
      pageCount: 1,
      kind: 'image',
      chapters: [],
      figures: [],
    };
  }

  if (lower.endsWith('.pdf')) {
    let pdfDoc: PDFDocument;
    try {
      pdfDoc = await PDFDocument.load(input.buffer, { ignoreEncryption: true });
    } catch (err: unknown) {
      throw new Error(
        `无法解析 PDF 文件「${input.fileName}」，请确认文件未损坏且未设置打开密码。（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    const pageCount = pdfDoc.getPageCount();
    if (pageCount <= 0) {
      throw new Error(`PDF 文件「${input.fileName}」不包含任何页面。`);
    }
    return {
      pdfBuffer: input.buffer,
      pageCount,
      kind: 'pdf',
      chapters: sanitizeChapters(input.chapters, pageCount),
      figures: sanitizeFigures(input.figures, pageCount),
    };
  }

  throw new Error(`不支持的文件格式「${input.fileName}」，请上传 .pdf 或常见图片截图（.png / .jpg）。`);
}

function formatMultiFileDisplayName(entries: SessionSourceFileEntry[], fallback: string): string {
  if (entries.length === 0) return fallback;
  if (entries.length === 1) return entries[0].fileName;
  const allImages = entries.every((e) => e.kind === 'image');
  if (allImages) {
    return `${entries[0].fileName} 等 ${entries.length} 张截图`;
  }
  return `${entries[0].fileName} 等 ${entries.length} 个文件`;
}

async function rebuildMergedPdf(
  filesDir: string,
  entries: SessionSourceFileEntry[],
  outPath: string,
): Promise<{
  entries: SessionSourceFileEntry[];
  totalPages: number;
  mergedChapters: PdfChapterSpan[];
  mergedFigures: PdfDetectedFigure[];
}> {
  const merged = await PDFDocument.create();
  const updatedEntries: SessionSourceFileEntry[] = [];
  const mergedChapters: PdfChapterSpan[] = [];
  const mergedFiguresRaw: PdfDetectedFigure[] = [];
  let pageCursor = 1;

  for (const entry of entries) {
    const filePath = path.join(filesDir, `${sanitizeFileId(entry.id)}.pdf`);
    const bytes = await fs.readFile(filePath);
    const srcDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const count = srcDoc.getPageCount();
    const indices = Array.from({ length: count }, (_, idx) => idx);
    const copied = await merged.copyPages(srcDoc, indices);
    for (const p of copied) merged.addPage(p);

    const startPage = pageCursor;
    const endPage = pageCursor + count - 1;

    const entryChapters = sanitizeChapters(entry.chapters, count);
    for (const ch of entryChapters) {
      mergedChapters.push({
        ...ch,
        index: mergedChapters.length + 1,
        startPage: startPage + ch.startPage - 1,
        endPage: startPage + ch.endPage - 1,
      });
    }

    const entryFigures = sanitizeFigures(entry.figures, count);
    for (const fig of entryFigures) {
      mergedFiguresRaw.push({
        ...fig,
        page: startPage + fig.page - 1,
      });
    }

    updatedEntries.push({
      ...entry,
      startPage,
      endPage,
      pageCount: count,
      ...(entryChapters.length > 0 ? { chapters: entryChapters } : {}),
      ...(entryFigures.length > 0 ? { figures: entryFigures } : {}),
    });

    pageCursor = endPage + 1;
  }

  mergedFiguresRaw.sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    if (Math.abs(a.rect.y - b.rect.y) > 0.03) return a.rect.y - b.rect.y;
    return a.rect.x - b.rect.x;
  });
  const mergedFigures: PdfDetectedFigure[] = mergedFiguresRaw.map((fig, idx) => ({
    ...fig,
    id: `F${idx + 1}`,
  }));

  const savedBytes = await merged.save();
  await fs.writeFile(outPath, Buffer.from(savedBytes));

  return {
    entries: updatedEntries,
    totalPages: Math.max(0, pageCursor - 1),
    mergedChapters,
    mergedFigures,
  };
}

function buildPdfRecommendedSplit(
  pageCount: number,
  chapters: PdfChapterSpan[],
  sourceFiles: SessionSourceFileEntry[],
) {
  const partCount =
    sourceFiles.length >= 2
      ? sourceFiles.length
      : chapters.length >= 2
        ? chapters.length
        : Math.max(1, Math.ceil(pageCount / 6));

  let reason: string;
  if (sourceFiles.length >= 2) {
    reason = `共 ${sourceFiles.length} 个文件（${pageCount} 页），推荐按源文件分批或合并切片`;
  } else if (chapters.length >= 2) {
    reason = `已识别 ${chapters.length} 个章节，建议按章切片喂给 AI，公式与题号最稳定`;
  } else if (pageCount <= 8) {
    reason = `共 ${pageCount} 页，可直接整份发给 AI 一次转换`;
  } else {
    reason = `共 ${pageCount} 页，建议按每 6–8 页切片分批喂给 AI，避免截断`;
  }

  return {
    strategy: (pageCount <= 8 && sourceFiles.length <= 1 ? 'single' : 'by_size') as
      | 'single'
      | 'by_size',
    batchSize: 40,
    partCount,
    reason,
  };
}

async function ensureLegacyPdfFilesMigrated(
  sessionDir: string,
  session: StoredImportSession,
): Promise<SessionSourceFileEntry[]> {
  const filesDir = path.join(sessionDir, 'files');
  await fs.mkdir(filesDir, { recursive: true });
  if (session.sourceFiles && session.sourceFiles.length > 0) {
    return session.sourceFiles;
  }
  const srcPdfPath = path.join(sessionDir, 'source.pdf');
  const firstId = 'f_1';
  await fs.copyFile(srcPdfPath, path.join(filesDir, `${firstId}.pdf`));
  const count = session.pageCount ?? 1;
  return [
    {
      id: firstId,
      fileName: session.fileName || 'document.pdf',
      kind: 'pdf',
      startPage: 1,
      endPage: count,
      pageCount: count,
      ...(session.chapters && session.chapters.length > 0 ? { chapters: session.chapters } : {}),
    },
  ];
}

export function getImportSessionPdfPath(sessionId: string, which: 'question' | 'answer'): string {
  const safeId = sanitizeSessionId(sessionId);
  return path.join(IMPORT_TMP_DIR, safeId, which === 'answer' ? 'answer.pdf' : 'source.pdf');
}

export function getImportSessionAnswerDocxPath(sessionId: string): string {
  const safeId = sanitizeSessionId(sessionId);
  return path.join(IMPORT_TMP_DIR, safeId, 'answer_annotated.docx');
}

export async function unpackPdfFilesToSession(
  files: UploadedPdfOrImageInput[],
): Promise<StoredImportSession> {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('请至少上传一个 .pdf 或图片文件。');
  }

  const normalizedList = await Promise.all(
    files.map(async (f) => ({
      fileName: path.basename(f.fileName || 'document.pdf'),
      ...(await normalizeSingleFileToPdf(f)),
    })),
  );

  const sessionId = makePdfSessionId();
  const sessionDir = path.join(IMPORT_TMP_DIR, sessionId);
  const imagesDir = path.join(sessionDir, 'images');
  const filesDir = path.join(sessionDir, 'files');
  await fs.mkdir(imagesDir, { recursive: true });
  await fs.mkdir(filesDir, { recursive: true });

  const initialEntries: SessionSourceFileEntry[] = [];
  for (let i = 0; i < normalizedList.length; i += 1) {
    const item = normalizedList[i];
    const id = `f_${i + 1}_${Math.random().toString(36).slice(2, 5)}`;
    await fs.writeFile(path.join(filesDir, `${id}.pdf`), item.pdfBuffer);
    initialEntries.push({
      id,
      fileName: item.fileName,
      kind: item.kind,
      pageCount: item.pageCount,
      ...(item.chapters.length > 0 ? { chapters: item.chapters } : {}),
      ...(item.figures.length > 0 ? { figures: item.figures } : {}),
    });
  }

  const rebuilt = await rebuildMergedPdf(filesDir, initialEntries, path.join(sessionDir, 'source.pdf'));
  const pageCount = rebuilt.totalPages;
  const displayName = formatMultiFileDisplayName(rebuilt.entries, 'document.pdf');

  const session: StoredImportSession = {
    sessionId,
    kind: 'pdf',
    fileName: displayName,
    createdAt: new Date().toISOString(),
    paragraphCount: 0,
    totalChars: 0,
    estimatedQuestionCount: Math.max(1, pageCount * 8),
    recommendedSplit: buildPdfRecommendedSplit(pageCount, rebuilt.mergedChapters, rebuilt.entries),
    images: [],
    chunks: [],
    paragraphs: [],
    annotatedDownloadUrl: '',
    unsupportedCount: 0,
    pageCount,
    pdfUrl: `/api/import/sessions/${encodeURIComponent(sessionId)}/pdf?v=${Date.now()}`,
    chapters: rebuilt.mergedChapters,
    figures: rebuilt.mergedFigures,
    sourceFiles: rebuilt.entries,
  };

  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

export async function unpackPdfToSession(
  buffer: Buffer,
  fileName: string,
  rawChapters?: PdfChapterSpan[],
): Promise<StoredImportSession> {
  return unpackPdfFilesToSession([{ fileName, buffer, chapters: rawChapters }]);
}

export async function appendFilesToPdfSession(
  sessionId: string,
  files: UploadedPdfOrImageInput[],
): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }
  if (session.kind !== 'pdf') {
    throw new Error('当前会话为 Word 会话，不能直接追加 PDF 或图片。');
  }
  if (!Array.isArray(files) || files.length === 0) {
    return session;
  }

  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  const filesDir = path.join(sessionDir, 'files');
  const existingEntries = await ensureLegacyPdfFilesMigrated(sessionDir, session);

  const normalizedList = await Promise.all(
    files.map(async (f) => ({
      fileName: path.basename(f.fileName || 'document.pdf'),
      ...(await normalizeSingleFileToPdf(f)),
    })),
  );

  const nextEntries = [...existingEntries];
  for (const item of normalizedList) {
    const id = makeEntryId('f');
    await fs.writeFile(path.join(filesDir, `${id}.pdf`), item.pdfBuffer);
    nextEntries.push({
      id,
      fileName: item.fileName,
      kind: item.kind,
      pageCount: item.pageCount,
      ...(item.chapters.length > 0 ? { chapters: item.chapters } : {}),
      ...(item.figures.length > 0 ? { figures: item.figures } : {}),
    });
  }

  const rebuilt = await rebuildMergedPdf(filesDir, nextEntries, path.join(sessionDir, 'source.pdf'));
  session.fileName = formatMultiFileDisplayName(rebuilt.entries, 'document.pdf');
  session.pageCount = rebuilt.totalPages;
  session.chapters = rebuilt.mergedChapters;
  session.figures = rebuilt.mergedFigures;
  session.sourceFiles = rebuilt.entries;
  session.estimatedQuestionCount = Math.max(1, rebuilt.totalPages * 8);
  session.recommendedSplit = buildPdfRecommendedSplit(
    rebuilt.totalPages,
    rebuilt.mergedChapters,
    rebuilt.entries,
  );
  session.pdfUrl = `/api/import/sessions/${encodeURIComponent(safeId)}/pdf?v=${Date.now()}`;

  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

export async function removeFileFromPdfSession(
  sessionId: string,
  fileId: string,
): Promise<{ session: StoredImportSession | null; empty: boolean }> {
  const safeId = sanitizeSessionId(sessionId);
  const safeFileId = sanitizeFileId(fileId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }

  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  const filesDir = path.join(sessionDir, 'files');
  const existingEntries = await ensureLegacyPdfFilesMigrated(sessionDir, session);

  const remaining = existingEntries.filter((e) => e.id !== safeFileId);
  await fs.unlink(path.join(filesDir, `${safeFileId}.pdf`)).catch(() => undefined);

  if (remaining.length === 0) {
    await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
    return { session: null, empty: true };
  }

  const rebuilt = await rebuildMergedPdf(filesDir, remaining, path.join(sessionDir, 'source.pdf'));
  session.fileName = formatMultiFileDisplayName(rebuilt.entries, 'document.pdf');
  session.pageCount = rebuilt.totalPages;
  session.chapters = rebuilt.mergedChapters;
  session.figures = rebuilt.mergedFigures;
  session.sourceFiles = rebuilt.entries;
  session.estimatedQuestionCount = Math.max(1, rebuilt.totalPages * 8);
  session.recommendedSplit = buildPdfRecommendedSplit(
    rebuilt.totalPages,
    rebuilt.mergedChapters,
    rebuilt.entries,
  );
  session.pdfUrl = `/api/import/sessions/${encodeURIComponent(safeId)}/pdf?v=${Date.now()}`;

  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return { session, empty: false };
}

export async function reorderPdfSessionFiles(
  sessionId: string,
  fileIds: string[],
): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }

  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  const filesDir = path.join(sessionDir, 'files');
  const existingEntries = await ensureLegacyPdfFilesMigrated(sessionDir, session);

  const byId = new Map(existingEntries.map((e) => [e.id, e]));
  const ordered: SessionSourceFileEntry[] = [];
  const seen = new Set<string>();
  for (const id of fileIds) {
    const entry = byId.get(id);
    if (entry && !seen.has(id)) {
      ordered.push(entry);
      seen.add(id);
    }
  }
  for (const entry of existingEntries) {
    if (!seen.has(entry.id)) ordered.push(entry);
  }

  const rebuilt = await rebuildMergedPdf(filesDir, ordered, path.join(sessionDir, 'source.pdf'));
  session.fileName = formatMultiFileDisplayName(rebuilt.entries, 'document.pdf');
  session.pageCount = rebuilt.totalPages;
  session.chapters = rebuilt.mergedChapters;
  session.figures = rebuilt.mergedFigures;
  session.sourceFiles = rebuilt.entries;
  session.recommendedSplit = buildPdfRecommendedSplit(
    rebuilt.totalPages,
    rebuilt.mergedChapters,
    rebuilt.entries,
  );
  session.pdfUrl = `/api/import/sessions/${encodeURIComponent(safeId)}/pdf?v=${Date.now()}`;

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

async function ensureLegacyAnswerFilesMigrated(
  sessionDir: string,
  answerFile: AttachedAnswerFileInfo,
): Promise<SessionSourceFileEntry[]> {
  const answerFilesDir = path.join(sessionDir, 'answer_files');
  await fs.mkdir(answerFilesDir, { recursive: true });
  if (answerFile.files && answerFile.files.length > 0) {
    return answerFile.files;
  }
  const ansPdfPath = path.join(sessionDir, 'answer.pdf');
  const firstId = 'af_1';
  await fs.copyFile(ansPdfPath, path.join(answerFilesDir, `${firstId}.pdf`));
  const count = answerFile.pageCount ?? 1;
  return [
    {
      id: firstId,
      fileName: answerFile.fileName || 'answers.pdf',
      kind: 'pdf',
      startPage: 1,
      endPage: count,
      pageCount: count,
      ...(answerFile.chapters && answerFile.chapters.length > 0
        ? { chapters: answerFile.chapters }
        : {}),
    },
  ];
}

export async function attachAnswerFilesToSession(
  sessionId: string,
  files: UploadedPdfOrImageInput[],
  mode: 'append' | 'replace' = 'append',
): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('请上传有效的答案文件（.pdf / .docx / .doc 或图片截图）。');
  }

  const hasWord = files.some((f) => /\.docx?$/i.test(f.fileName || ''));
  const hasPdfOrImg = files.some(
    (f) => /\.pdf$/i.test(f.fileName || '') || isImageFileName(f.fileName || '') || detectImageFormat(f.buffer) !== null,
  );

  if (hasWord && hasPdfOrImg) {
    throw new Error('请将 Word 答案与 PDF / 截图分开附加，或将 Word 另存为 PDF 后与截图合并。');
  }

  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  const answerFilesDir = path.join(sessionDir, 'answer_files');

  if (hasWord) {
    if (files.length > 1) {
      throw new Error('答案暂不支持一次附加多个 Word 文档，请合并为一个 Word 或另存为 PDF 后多选。');
    }
    const target = files[0];
    if (!target.buffer || target.buffer.length === 0) {
      throw new Error('答案文件内容为空。');
    }
    await Promise.allSettled([
      fs.unlink(path.join(sessionDir, 'answer.pdf')),
      fs.rm(answerFilesDir, { recursive: true, force: true }),
    ]);
    const converted = await ensureDocxBuffer(target.buffer, target.fileName);
    await fs.writeFile(path.join(sessionDir, 'answer_annotated.docx'), converted.buffer);
    session.answerFile = {
      kind: 'docx',
      fileName: path.basename(target.fileName || 'answers.docx'),
      convertedFromDoc: converted.convertedFromDoc,
      annotatedDownloadUrl: `/api/import/sessions/${encodeURIComponent(safeId)}/answer-annotated.docx`,
    };
    await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
    return session;
  }

  // PDF and/or image screenshots
  const normalizedList = await Promise.all(
    files.map(async (f) => ({
      fileName: path.basename(f.fileName || 'answer.png'),
      ...(await normalizeSingleFileToPdf(f)),
    })),
  );

  let existingEntries: SessionSourceFileEntry[] = [];
  if (mode === 'replace' || session.answerFile?.kind !== 'pdf') {
    await Promise.allSettled([
      fs.unlink(path.join(sessionDir, 'answer_annotated.docx')),
      fs.unlink(path.join(sessionDir, 'answer.pdf')),
      fs.rm(answerFilesDir, { recursive: true, force: true }),
    ]);
    await fs.mkdir(answerFilesDir, { recursive: true });
  } else {
    existingEntries = await ensureLegacyAnswerFilesMigrated(sessionDir, session.answerFile);
  }

  const nextEntries = [...existingEntries];
  for (const item of normalizedList) {
    const id = makeEntryId('af');
    await fs.writeFile(path.join(answerFilesDir, `${id}.pdf`), item.pdfBuffer);
    nextEntries.push({
      id,
      fileName: item.fileName,
      kind: item.kind,
      pageCount: item.pageCount,
      ...(item.chapters.length > 0 ? { chapters: item.chapters } : {}),
    });
  }

  const rebuilt = await rebuildMergedPdf(
    answerFilesDir,
    nextEntries,
    path.join(sessionDir, 'answer.pdf'),
  );
  const imageCount = rebuilt.entries.filter((e) => e.kind === 'image').length;

  session.answerFile = {
    kind: 'pdf',
    fileName: formatMultiFileDisplayName(rebuilt.entries, 'answers.pdf'),
    pageCount: rebuilt.totalPages,
    chapters: rebuilt.mergedChapters,
    files: rebuilt.entries,
    ...(imageCount > 0 ? { imageCount } : {}),
    pdfUrl: `/api/import/sessions/${encodeURIComponent(safeId)}/answer.pdf?v=${Date.now()}`,
  };

  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

export async function attachAnswerFileToSession(
  sessionId: string,
  buffer: Buffer,
  fileName: string,
  rawChapters?: PdfChapterSpan[],
): Promise<StoredImportSession> {
  return attachAnswerFilesToSession(
    sessionId,
    [{ fileName, buffer, chapters: rawChapters }],
    'replace',
  );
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
    fs.rm(path.join(sessionDir, 'answer_files'), { recursive: true, force: true }),
  ]);
  delete session.answerFile;
  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

export async function removeAnswerFileItemFromSession(
  sessionId: string,
  fileId: string,
): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const safeFileId = sanitizeFileId(fileId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }
  if (!session.answerFile || session.answerFile.kind !== 'pdf') {
    return removeAnswerFileFromSession(safeId);
  }

  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  const answerFilesDir = path.join(sessionDir, 'answer_files');
  const existingEntries = await ensureLegacyAnswerFilesMigrated(sessionDir, session.answerFile);

  const remaining = existingEntries.filter((e) => e.id !== safeFileId);
  await fs.unlink(path.join(answerFilesDir, `${safeFileId}.pdf`)).catch(() => undefined);

  if (remaining.length === 0) {
    return removeAnswerFileFromSession(safeId);
  }

  const rebuilt = await rebuildMergedPdf(
    answerFilesDir,
    remaining,
    path.join(sessionDir, 'answer.pdf'),
  );
  const imageCount = rebuilt.entries.filter((e) => e.kind === 'image').length;

  session.answerFile = {
    kind: 'pdf',
    fileName: formatMultiFileDisplayName(rebuilt.entries, 'answers.pdf'),
    pageCount: rebuilt.totalPages,
    chapters: rebuilt.mergedChapters,
    files: rebuilt.entries,
    ...(imageCount > 0 ? { imageCount } : {}),
    pdfUrl: `/api/import/sessions/${encodeURIComponent(safeId)}/answer.pdf?v=${Date.now()}`,
  };

  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

export async function reorderAnswerFilesInSession(
  sessionId: string,
  fileIds: string[],
): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) {
    throw new Error('导入会话不存在或已过期。');
  }
  if (!session.answerFile || session.answerFile.kind !== 'pdf') {
    return session;
  }

  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  const answerFilesDir = path.join(sessionDir, 'answer_files');
  const existingEntries = await ensureLegacyAnswerFilesMigrated(sessionDir, session.answerFile);

  const byId = new Map(existingEntries.map((e) => [e.id, e]));
  const ordered: SessionSourceFileEntry[] = [];
  const seen = new Set<string>();
  for (const id of fileIds) {
    const entry = byId.get(id);
    if (entry && !seen.has(id)) {
      ordered.push(entry);
      seen.add(id);
    }
  }
  for (const entry of existingEntries) {
    if (!seen.has(entry.id)) ordered.push(entry);
  }

  const rebuilt = await rebuildMergedPdf(
    answerFilesDir,
    ordered,
    path.join(sessionDir, 'answer.pdf'),
  );
  const imageCount = rebuilt.entries.filter((e) => e.kind === 'image').length;

  session.answerFile = {
    kind: 'pdf',
    fileName: formatMultiFileDisplayName(rebuilt.entries, 'answers.pdf'),
    pageCount: rebuilt.totalPages,
    chapters: rebuilt.mergedChapters,
    files: rebuilt.entries,
    ...(imageCount > 0 ? { imageCount } : {}),
    pdfUrl: `/api/import/sessions/${encodeURIComponent(safeId)}/answer.pdf?v=${Date.now()}`,
  };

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

function stampMarginRuler(
  page: ReturnType<PDFDocument['getPage']>,
  font: Awaited<ReturnType<PDFDocument['embedFont']>>,
): void {
  try {
    const rot = page.getRotation?.()?.angle ?? 0;
    if (((rot % 360) + 360) % 360 !== 0) return;

    const box = page.getCropBox?.() ?? page.getMediaBox();
    const tickColor = rgb(0.66, 0.70, 0.76);
    const fontSize = 5.5;
    const tickLen = 3;

    for (let pct = 10; pct <= 90; pct += 10) {
      const label = String(pct);
      const tw = font.widthOfTextAtSize(label, fontSize);

      // Top & bottom horizontal ticks (X: 0..100 from left)
      const xPos = box.x + (pct / 100) * box.width;
      // Skip top-right zone where [#Page N] badge sits
      if (pct < 85) {
        page.drawLine({
          start: { x: xPos, y: box.y + box.height },
          end: { x: xPos, y: box.y + box.height - tickLen },
          thickness: 0.45,
          color: tickColor,
          opacity: 0.75,
        });
        page.drawText(label, {
          x: xPos - tw / 2,
          y: box.y + box.height - tickLen - fontSize - 0.5,
          size: fontSize,
          font,
          color: tickColor,
          opacity: 0.85,
        });
      }
      page.drawLine({
        start: { x: xPos, y: box.y },
        end: { x: xPos, y: box.y + tickLen },
        thickness: 0.45,
        color: tickColor,
        opacity: 0.75,
      });
      page.drawText(label, {
        x: xPos - tw / 2,
        y: box.y + tickLen + 1,
        size: fontSize,
        font,
        color: tickColor,
        opacity: 0.85,
      });

      // Left & right vertical ticks (Y: 0..100 from top)
      const yPos = box.y + (1 - pct / 100) * box.height;
      page.drawLine({
        start: { x: box.x, y: yPos },
        end: { x: box.x + tickLen, y: yPos },
        thickness: 0.45,
        color: tickColor,
        opacity: 0.75,
      });
      page.drawText(label, {
        x: box.x + tickLen + 1,
        y: yPos - fontSize / 2 + 0.5,
        size: fontSize,
        font,
        color: tickColor,
        opacity: 0.85,
      });

      page.drawLine({
        start: { x: box.x + box.width, y: yPos },
        end: { x: box.x + box.width - tickLen, y: yPos },
        thickness: 0.45,
        color: tickColor,
        opacity: 0.75,
      });
      page.drawText(label, {
        x: box.x + box.width - tickLen - tw - 1,
        y: yPos - fontSize / 2 + 0.5,
        size: fontSize,
        font,
        color: tickColor,
        opacity: 0.85,
      });
    }
  } catch {
    // Ignore ruler stamping errors on unusual page geometries
  }
}

function stampDetectedFigures(
  page: ReturnType<PDFDocument['getPage']>,
  boldFont: Awaited<ReturnType<PDFDocument['embedFont']>>,
  figures: PdfDetectedFigure[],
): void {
  if (figures.length === 0) return;
  try {
    const rot = page.getRotation?.()?.angle ?? 0;
    if (((rot % 360) + 360) % 360 !== 0) return;

    const box = page.getCropBox?.() ?? page.getMediaBox();
    const accent = rgb(0.31, 0.27, 0.90);
    const white = rgb(1, 1, 1);
    const fontSize = 7.5;
    const padX = 3.5;
    const padY = 1.8;

    for (const fig of figures) {
      const rx = box.x + fig.rect.x * box.width;
      const rw = fig.rect.w * box.width;
      const rh = fig.rect.h * box.height;
      const ry = box.y + (1 - fig.rect.y - fig.rect.h) * box.height;

      // Dashed frame (transparent interior so figure content stays 100% legible)
      page.drawRectangle({
        x: rx,
        y: ry,
        width: rw,
        height: rh,
        borderColor: accent,
        borderWidth: 0.9,
        borderDashArray: [3, 2],
        borderOpacity: 0.78,
      });

      const tag = `[#${fig.id}]`;
      const tw = boldFont.widthOfTextAtSize(tag, fontSize);
      const badgeW = tw + padX * 2;
      const badgeH = fontSize + padY * 2;

      // For right-margin figures, anchor badge at top-right so it sits in open margin instead of touching question text
      const preferRight = fig.rect.x + fig.rect.w > 0.65;
      const rawBadgeX = preferRight ? rx + rw - badgeW : rx;
      const badgeX = Math.max(box.x + 12, Math.min(box.x + box.width - badgeW - 12, rawBadgeX));
      let badgeY = ry + rh + 1.5;
      // Avoid top margin / [#Page N] badge area
      if (badgeY + badgeH > box.y + box.height - 22) {
        if (ry - badgeH - 1.5 >= box.y + 12) {
          badgeY = ry - badgeH - 1.5;
        } else {
          badgeY = ry + rh - badgeH - 1;
        }
      }

      page.drawRectangle({
        x: badgeX,
        y: badgeY,
        width: badgeW,
        height: badgeH,
        color: accent,
        opacity: 0.92,
      });
      page.drawText(tag, {
        x: badgeX + padX,
        y: badgeY + padY + 0.8,
        size: fontSize,
        font: boldFont,
        color: white,
      });
    }
  } catch {
    // Ignore figure stamping errors
  }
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
    annotateFigures?: boolean;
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
  const annotateFigures = opts.annotateFigures !== false;

  const figuresByPage = new Map<number, PdfDetectedFigure[]>();
  if (annotateFigures && Array.isArray(session.figures)) {
    for (const fig of session.figures) {
      const list = figuresByPage.get(fig.page) ?? [];
      list.push(fig);
      figuresByPage.set(fig.page, list);
    }
  }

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
      const origPage = qRange![0] + idx;
      outDoc.addPage(page);
      if (annotateFigures) {
        stampMarginRuler(page, font);
        const pageFigs = figuresByPage.get(origPage);
        if (pageFigs && pageFigs.length > 0) {
          stampDetectedFigures(page, boldFont, pageFigs);
        }
      }
      stampPageLabel(page, font, `[#Page ${origPage}]`, 'question');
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
