import fs from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { ensureDocxBuffer } from './doc-convert.js';
import {
  allocateNonCollidingAssetNames,
  appendBankSourceIndex,
  findBestParagraphIndex,
  getBankAssetsDir,
  IMPORT_TMP_DIR,
  rewriteTextImageTokens,
  SOURCES_DIR,
  writeJsonAtomic,
} from './store.js';
import type {
  DocxChunk,
  DocxImageInfo,
  DocxParagraph,
  DocxSessionSummary,
  ImportAuditResult,
  Question,
  RecommendedSplit,
  SourceDocumentIndex,
  SplitStrategy,
} from './types.js';

const BROWSER_SUPPORTED_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
const IMAGE_TOKEN_RE = /\[\[IMG:([^\]]+)\]\]/g;
const STALE_SESSION_MS = 7 * 24 * 60 * 60 * 1000;

export interface StoredImportSession extends DocxSessionSummary {
  paragraphs: DocxParagraph[];
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function sanitizeSessionId(sessionId: string): string {
  const clean = sessionId.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(clean)) {
    throw new Error(`Invalid import session id "${sessionId}".`);
  }
  return clean;
}

function parseImageRelationships(relsXml: string): Map<string, string> {
  const map = new Map<string, string>();
  const relRegex = /<Relationship\b([^>]*?)\/?\s*>/g;
  let match: RegExpExecArray | null;
  while ((match = relRegex.exec(relsXml)) !== null) {
    const attrs = match[1];
    const idMatch = attrs.match(/\bId="([^"]+)"/);
    const targetMatch = attrs.match(/\bTarget="([^"]+)"/);
    const typeMatch = attrs.match(/\bType="([^"]+)"/);
    if (!idMatch || !targetMatch) continue;
    const type = typeMatch?.[1] ?? '';
    const target = targetMatch[1];
    const isImage =
      type.includes('/image') ||
      /(?:^|\/)media\/.+\.(png|jpe?g|gif|webp|bmp|svg|wmf|emf)$/i.test(target);
    if (!isImage) continue;

    // Normalize relative target under word/
    let normalized = target.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalized.startsWith('../')) {
      normalized = normalized.replace(/^\.\.\//, '');
    } else if (!normalized.startsWith('word/')) {
      normalized = `word/${normalized}`;
    }
    map.set(idMatch[1], normalized);
  }
  return map;
}

interface TopLevelSpan {
  start: number;
  end: number;
  openTagEnd: number;
  content: string;
}

/**
 * Find top-level balanced <w:p ...>...</w:p> spans inside word/document.xml,
 * safely ignoring nested <w:p> inside drawing textboxes (<w:txbxContent>).
 */
function findTopLevelParagraphSpans(xml: string): TopLevelSpan[] {
  const spans: TopLevelSpan[] = [];
  const tagRegex = /<(\/?)w:p(?=[\s>/])[^>]*(\/?)>/g;
  let depth = 0;
  let start = -1;
  let openTagEnd = -1;
  let m: RegExpExecArray | null;

  while ((m = tagRegex.exec(xml)) !== null) {
    const isClose = m[1] === '/';
    const isSelfClosing = m[2] === '/';
    if (isSelfClosing) continue;

    if (!isClose) {
      if (depth === 0) {
        start = m.index;
        openTagEnd = m.index + m[0].length;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const end = m.index + m[0].length;
        spans.push({
          start,
          end,
          openTagEnd,
          content: xml.slice(openTagEnd, m.index),
        });
        start = -1;
      }
    }
  }

  return spans;
}

/**
 * Find balanced <w:r ...>...</w:r> spans inside a paragraph body.
 */
function findRunSpans(innerXml: string): TopLevelSpan[] {
  const spans: TopLevelSpan[] = [];
  const tagRegex = /<(\/?)w:r(?=[\s>/])[^>]*(\/?)>/g;
  let depth = 0;
  let start = -1;
  let openTagEnd = -1;
  let m: RegExpExecArray | null;

  while ((m = tagRegex.exec(innerXml)) !== null) {
    const isClose = m[1] === '/';
    const isSelfClosing = m[2] === '/';
    if (isSelfClosing) continue;

    if (!isClose) {
      if (depth === 0) {
        start = m.index;
        openTagEnd = m.index + m[0].length;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const end = m.index + m[0].length;
        spans.push({
          start,
          end,
          openTagEnd,
          content: innerXml.slice(openTagEnd, m.index),
        });
        start = -1;
      }
    }
  }

  return spans;
}

function extractImageRelIdsFromRun(runXml: string): string[] {
  const ids: string[] = [];
  const regex =
    /<a:blip\b[^>]*?\br:embed="([^"]+)"|<v:imagedata\b[^>]*?\br:id="([^"]+)"|<v:imagedata\b[^>]*?\bo:relid="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(runXml)) !== null) {
    const rId = m[1] ?? m[2] ?? m[3];
    if (rId) ids.push(rId);
  }
  return ids;
}

function extractTextFromRun(runXml: string): string {
  let out = '';
  const tokenRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:tab\b[^>]*\/>/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(runXml)) !== null) {
    if (m[1] !== undefined) {
      out += decodeXmlEntities(m[1]);
    } else if (m[0].startsWith('<w:br')) {
      out += '\n';
    } else if (m[0].startsWith('<w:tab')) {
      out += ' ';
    }
  }
  return out;
}

async function cleanupStaleSessions(): Promise<void> {
  try {
    const entries = await fs.readdir(IMPORT_TMP_DIR, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(IMPORT_TMP_DIR, entry.name);
      const stat = await fs.stat(fullPath).catch(() => null);
      if (stat && now - stat.mtimeMs > STALE_SESSION_MS) {
        await fs.rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } catch {
    // ignore if IMPORT_TMP_DIR does not exist yet
  }
}

const QUESTION_START_RE = /^(?:第?\s*\d{1,4}\s*[.．、）)\]]|\(\d{1,4}\)|（\d{1,4}）)/;
const CHAPTER_HEADER_RE = /^第\s*[一二三四五六七八九十百\d]+\s*[章节讲单元篇]/;
const BOUNDARY_RE = /^(?:第[一二三四五六七八九十百\d]+[章节讲单元篇]|(?:\d+|[一二三四五六七八九十]+)\s*[.．、）)])/;

function isQuestionStartLine(text: string): boolean {
  const t = text.trim();
  if (!t || CHAPTER_HEADER_RE.test(t)) return false;
  return QUESTION_START_RE.test(t);
}

export function estimateQuestionCount(paragraphs: DocxParagraph[]): number {
  let count = 0;
  for (const p of paragraphs) {
    if (isQuestionStartLine(p.text)) count += 1;
  }
  return count;
}

export function computeRecommendedSplit(
  totalChars: number,
  estimatedQuestionCount: number,
): RecommendedSplit {
  if (totalChars <= 4500 && estimatedQuestionCount <= 45) {
    return {
      strategy: 'single',
      batchSize: Math.max(30, estimatedQuestionCount || 40),
      partCount: 1,
      reason: '文档篇幅适中，推荐一次完整输出',
    };
  }

  const avgChars = estimatedQuestionCount > 5 ? totalChars / estimatedQuestionCount : 110;
  const rawSize = Math.round(4200 / Math.max(60, avgChars));
  const batchSize = Math.max(20, Math.min(80, Math.round(rawSize / 10) * 10));
  const partCount = Math.max(2, Math.ceil(totalChars / 4200));
  const reason =
    estimatedQuestionCount > 0
      ? `约 ${totalChars} 字（估算约 ${estimatedQuestionCount} 题），推荐分批避免 AI 截断`
      : `约 ${totalChars} 字，推荐分约 ${partCount} 批避免 AI 截断`;

  return {
    strategy: 'by_size',
    batchSize,
    partCount,
    reason,
  };
}

function finalizeChunks(rawGroups: DocxParagraph[][]): DocxChunk[] {
  return rawGroups.map((group, idx) => {
    const text = group.map((p) => `[#P${p.index}] ${p.text}`).join('\n');
    const images = Array.from(new Set(group.flatMap((p) => p.images)));
    return {
      index: idx + 1,
      total: rawGroups.length,
      startParagraph: group[0].index,
      endParagraph: group[group.length - 1].index,
      charCount: text.length,
      text,
      images,
    };
  });
}

export function buildSmartChunks(
  paragraphs: DocxParagraph[],
  opts?: { strategy?: SplitStrategy; batchSize?: number; partCount?: number },
): DocxChunk[] {
  if (paragraphs.length === 0) return [];

  if (!opts || !opts.strategy) {
    const totalChars = paragraphs.reduce((sum, p) => sum + p.text.length, 0);
    const estCount = estimateQuestionCount(paragraphs);
    const rec = computeRecommendedSplit(totalChars, estCount);
    return buildSmartChunks(paragraphs, {
      strategy: rec.strategy,
      batchSize: rec.batchSize,
      partCount: rec.partCount,
    });
  }

  if (opts.strategy === 'single') {
    return finalizeChunks([paragraphs]);
  }

  if (opts.strategy === 'by_parts') {
    const targetParts = Math.max(1, Math.min(20, Math.floor(opts.partCount ?? 2)));
    if (targetParts === 1) return finalizeChunks([paragraphs]);

    const lineLens = paragraphs.map((p) => `[#P${p.index}] ${p.text}`.length + 1);
    const totalLen = lineLens.reduce((a, b) => a + b, 0);
    const targetPerChunk = Math.ceil(totalLen / targetParts);
    const soft = Math.floor(targetPerChunk * 0.85);
    const hard = Math.ceil(targetPerChunk * 1.25);

    const rawGroups: DocxParagraph[][] = [];
    let current: DocxParagraph[] = [];
    let currentChars = 0;

    for (let i = 0; i < paragraphs.length; i += 1) {
      const p = paragraphs[i];
      const lineLen = lineLens[i];
      const canSplitMore = rawGroups.length < targetParts - 1;
      const isBoundary = BOUNDARY_RE.test(p.text.trim());

      if (
        canSplitMore &&
        current.length > 0 &&
        ((currentChars >= soft && isBoundary) || currentChars + lineLen > hard)
      ) {
        rawGroups.push(current);
        current = [];
        currentChars = 0;
      }

      current.push(p);
      currentChars += lineLen;
    }
    if (current.length > 0) {
      rawGroups.push(current);
    }
    return finalizeChunks(rawGroups);
  }

  // strategy === 'by_size'
  const size = Math.max(5, Math.min(300, Math.floor(opts.batchSize ?? 40)));
  const detectedTotal = estimateQuestionCount(paragraphs);

  if (detectedTotal >= Math.max(6, Math.floor(size / 2))) {
    const safetyCharCap = Math.max(8000, size * 260);
    const rawGroups: DocxParagraph[][] = [];
    let current: DocxParagraph[] = [];
    let currentQuestions = 0;
    let currentChars = 0;

    for (const p of paragraphs) {
      const lineLen = `[#P${p.index}] ${p.text}`.length + 1;
      const isQStart = isQuestionStartLine(p.text);

      if (
        current.length > 0 &&
        ((isQStart && currentQuestions >= size) || currentChars + lineLen > safetyCharCap)
      ) {
        rawGroups.push(current);
        current = [];
        currentQuestions = 0;
        currentChars = 0;
      }

      current.push(p);
      currentChars += lineLen;
      if (isQStart) currentQuestions += 1;
    }
    if (current.length > 0) {
      rawGroups.push(current);
    }
    return finalizeChunks(rawGroups);
  }

  // Fallback to proportional char-based splitting when question numbers aren't detected
  const SOFT_LIMIT = Math.max(1800, size * 85);
  const HARD_LIMIT = Math.max(3000, size * 140);
  const rawGroups: DocxParagraph[][] = [];
  let current: DocxParagraph[] = [];
  let currentChars = 0;

  for (const p of paragraphs) {
    const lineLen = `[#P${p.index}] ${p.text}`.length + 1;
    const isBoundary = BOUNDARY_RE.test(p.text.trim());
    if (
      current.length > 0 &&
      ((currentChars >= SOFT_LIMIT && isBoundary) || currentChars + lineLen > HARD_LIMIT)
    ) {
      rawGroups.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(p);
    currentChars += lineLen;
  }
  if (current.length > 0) {
    rawGroups.push(current);
  }

  return finalizeChunks(rawGroups);
}

export async function unpackDocxToSession(
  buffer: Buffer,
  originalFileName: string,
): Promise<StoredImportSession> {
  await cleanupStaleSessions();

  const { buffer: docxBuffer, convertedFromDoc, converterUsed } = await ensureDocxBuffer(
    buffer,
    originalFileName,
  );

  let zip: AdmZip;
  try {
    zip = new AdmZip(docxBuffer);
  } catch {
    throw new Error('无法读取该 Word 文档，请确认上传的是有效的 .docx 或 .doc 文件。');
  }

  const docEntry = zip.getEntry('word/document.xml');
  if (!docEntry) {
    throw new Error('文档中缺少 word/document.xml，请确认上传的是有效的 .docx 文件。');
  }

  const sessionId = `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const sessionDir = path.join(IMPORT_TMP_DIR, sessionId);
  const imagesDir = path.join(sessionDir, 'images');
  await fs.mkdir(imagesDir, { recursive: true });

  const docXml = docEntry.getData().toString('utf8');
  const relsEntry = zip.getEntry('word/_rels/document.xml.rels');
  const relMap = relsEntry ? parseImageRelationships(relsEntry.getData().toString('utf8')) : new Map<string, string>();

  // Map zip target path -> extracted DocxImageInfo
  const targetToImage = new Map<string, DocxImageInfo>();
  const imagesList: DocxImageInfo[] = [];

  const getOrExtractImage = async (targetPath: string, paragraphIndex: number): Promise<DocxImageInfo | null> => {
    const existing = targetToImage.get(targetPath);
    if (existing) {
      if (!existing.paragraphIndices.includes(paragraphIndex)) {
        existing.paragraphIndices.push(paragraphIndex);
      }
      return existing;
    }

    const mediaEntry = zip.getEntry(targetPath);
    if (!mediaEntry) return null;

    const imgIndex = imagesList.length + 1;
    const id = `img_${String(imgIndex).padStart(2, '0')}`;
    const ext = (path.extname(targetPath) || '.png').toLowerCase();
    const filename = `${id}${ext}`;
    const supported = BROWSER_SUPPORTED_EXTS.has(ext);
    const data = mediaEntry.getData();
    await fs.writeFile(path.join(imagesDir, filename), data);

    const info: DocxImageInfo = {
      id,
      filename,
      ext,
      supported,
      warning: supported
        ? undefined
        : 'Word 老式矢量/公式图（WMF/EMF），浏览器无法直接显示，建议在预览页 Ctrl+V 截图替换',
      url: `/api/import/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(filename)}`,
      paragraphIndices: [paragraphIndex],
    };

    targetToImage.set(targetPath, info);
    imagesList.push(info);
    return info;
  };

  const pSpans = findTopLevelParagraphSpans(docXml);
  const paragraphs: DocxParagraph[] = [];

  // Build annotated XML pieces in exact order
  const annotatedParts: string[] = [];
  let cursor = 0;

  for (const span of pSpans) {
    annotatedParts.push(docXml.slice(cursor, span.start));
    cursor = span.end;

    const runs = findRunSpans(span.content);
    let rawText = '';
    const pImageIds: string[] = [];
    const runImageInjections: Array<{ afterPos: number; imgIds: string[] }> = [];

    const tentativeIndex = paragraphs.length + 1;

    if (runs.length > 0) {
      for (const run of runs) {
        const textPart = extractTextFromRun(run.content);
        rawText += textPart;

        const rIds = extractImageRelIdsFromRun(run.content);
        const runExtractedIds: string[] = [];
        for (const rId of rIds) {
          const target = relMap.get(rId);
          if (!target) continue;
          const imgInfo = await getOrExtractImage(target, tentativeIndex);
          if (imgInfo) {
            runExtractedIds.push(imgInfo.id);
            pImageIds.push(imgInfo.id);
            rawText += ` [[IMG:${imgInfo.id}]] `;
          }
        }
        if (runExtractedIds.length > 0) {
          runImageInjections.push({ afterPos: run.end, imgIds: runExtractedIds });
        }
      }
    } else {
      // Fallback for paragraphs without standard <w:r> wrappers
      rawText = extractTextFromRun(span.content);
    }

    const cleanedText = rawText
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim();

    if (!cleanedText && pImageIds.length === 0) {
      // Keep original empty paragraph unmodified in annotated.docx
      annotatedParts.push(docXml.slice(span.start, span.end));
      continue;
    }

    paragraphs.push({
      index: tentativeIndex,
      text: cleanedText,
      images: Array.from(new Set(pImageIds)),
    });

    // Mutate this paragraph cleanly for annotated.docx
    let mutatedInner = span.content;

    // 1. Insert [[IMG:img_xx]] runs right after the runs containing drawings (reverse order to keep offsets valid)
    for (let i = runImageInjections.length - 1; i >= 0; i -= 1) {
      const inj = runImageInjections[i];
      const markerText = inj.imgIds.map((id) => ` [[IMG:${id}]] `).join('');
      const markerRun = `<w:r><w:t xml:space="preserve">${markerText}</w:t></w:r>`;
      mutatedInner =
        mutatedInner.slice(0, inj.afterPos) + markerRun + mutatedInner.slice(inj.afterPos);
    }

    // 2. Insert [#Pxx] anchor run at the beginning of the paragraph (after </w:pPr> if present)
    const anchorRun = `<w:r><w:t xml:space="preserve">[#P${tentativeIndex}] </w:t></w:r>`;
    const pPrMatch = mutatedInner.match(/^(\s*<w:pPr\b[\s\S]*?<\/w:pPr>)/);
    if (pPrMatch) {
      const insertPos = pPrMatch[1].length;
      mutatedInner = mutatedInner.slice(0, insertPos) + anchorRun + mutatedInner.slice(insertPos);
    } else {
      mutatedInner = anchorRun + mutatedInner;
    }

    const openTag = docXml.slice(span.start, span.openTagEnd);
    annotatedParts.push(`${openTag}${mutatedInner}</w:p>`);
  }

  annotatedParts.push(docXml.slice(cursor));
  const annotatedXml = annotatedParts.join('');

  // Write annotated.docx
  const annotatedZip = new AdmZip(docxBuffer);
  annotatedZip.updateFile('word/document.xml', Buffer.from(annotatedXml, 'utf8'));
  await fs.writeFile(path.join(sessionDir, 'annotated.docx'), annotatedZip.toBuffer());

  const totalChars = paragraphs.reduce((sum, p) => sum + p.text.length, 0);
  const estimatedQuestionCount = estimateQuestionCount(paragraphs);
  const recommendedSplit = computeRecommendedSplit(totalChars, estimatedQuestionCount);
  const chunks = buildSmartChunks(paragraphs, {
    strategy: recommendedSplit.strategy,
    batchSize: recommendedSplit.batchSize,
    partCount: recommendedSplit.partCount,
  });
  const unsupportedCount = imagesList.filter((i) => !i.supported).length;

  const session: StoredImportSession = {
    sessionId,
    fileName: path.basename(originalFileName || 'document.docx'),
    createdAt: new Date().toISOString(),
    paragraphCount: paragraphs.length,
    totalChars,
    estimatedQuestionCount,
    recommendedSplit,
    images: imagesList,
    chunks,
    annotatedDownloadUrl: `/api/import/sessions/${encodeURIComponent(sessionId)}/annotated.docx`,
    unsupportedCount,
    ...(convertedFromDoc ? { convertedFromDoc: true, converterUsed } : {}),
    paragraphs,
  };

  await writeJsonAtomic(path.join(sessionDir, 'meta.json'), session);
  return session;
}

export async function getImportSession(sessionId: string): Promise<StoredImportSession | null> {
  const safeId = sanitizeSessionId(sessionId);
  try {
    const raw = await fs.readFile(path.join(IMPORT_TMP_DIR, safeId, 'meta.json'), 'utf8');
    const parsed = JSON.parse(raw) as StoredImportSession;
    if (typeof parsed.totalChars !== 'number' || !parsed.recommendedSplit) {
      const totalChars = (parsed.paragraphs ?? []).reduce((sum, p) => sum + p.text.length, 0);
      const estimatedQuestionCount = estimateQuestionCount(parsed.paragraphs ?? []);
      parsed.totalChars = totalChars;
      parsed.estimatedQuestionCount = estimatedQuestionCount;
      parsed.recommendedSplit = computeRecommendedSplit(totalChars, estimatedQuestionCount);
    }
    return parsed;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

export async function rechunkImportSession(
  sessionId: string,
  opts: { strategy: SplitStrategy; batchSize?: number; partCount?: number },
): Promise<StoredImportSession> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) throw new Error('导入会话不存在或已过期，请重新上传文档。');

  session.chunks = buildSmartChunks(session.paragraphs, opts);
  await writeJsonAtomic(path.join(IMPORT_TMP_DIR, safeId, 'meta.json'), session);
  return session;
}

export function getImportSessionAnnotatedDocxPath(sessionId: string): string {
  const safeId = sanitizeSessionId(sessionId);
  return path.join(IMPORT_TMP_DIR, safeId, 'annotated.docx');
}

export async function getImportSessionImagePath(
  sessionId: string,
  filenameOrId: string,
): Promise<string | null> {
  const safeId = sanitizeSessionId(sessionId);
  const cleanName = path.basename(filenameOrId).trim();
  if (!cleanName || cleanName === '.' || cleanName === '..') return null;

  const imagesDir = path.join(IMPORT_TMP_DIR, safeId, 'images');
  const direct = path.join(imagesDir, cleanName);
  try {
    const st = await fs.stat(direct);
    if (st.isFile()) return direct;
  } catch {
    // try matching by id stem
  }

  for (const ext of ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.wmf', '.emf']) {
    const candidate = path.join(imagesDir, `${cleanName}${ext}`);
    try {
      const st = await fs.stat(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export async function saveImportSessionImage(
  sessionId: string,
  buffer: Buffer,
  rawExt: string,
): Promise<DocxImageInfo> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) throw new Error('导入会话不存在或已过期，请重新上传文档。');

  const ext = rawExt.startsWith('.') ? rawExt.toLowerCase() : `.${rawExt.toLowerCase()}`;
  const finalExt = BROWSER_SUPPORTED_EXTS.has(ext) ? ext : '.png';
  const id = `paste_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const filename = `${id}${finalExt}`;

  const imagesDir = path.join(IMPORT_TMP_DIR, safeId, 'images');
  await fs.mkdir(imagesDir, { recursive: true });
  await fs.writeFile(path.join(imagesDir, filename), buffer);

  const info: DocxImageInfo = {
    id,
    filename,
    ext: finalExt,
    supported: true,
    url: `/api/import/sessions/${encodeURIComponent(safeId)}/images/${encodeURIComponent(filename)}`,
    paragraphIndices: [],
  };

  session.images.push(info);
  await writeJsonAtomic(path.join(IMPORT_TMP_DIR, safeId, 'meta.json'), session);
  return info;
}

function collectQuestionImageTokens(q: Question): string[] {
  const texts: string[] = [q.stem];
  if (q.options) {
    for (const o of q.options) texts.push(o.text);
  }
  if (Array.isArray(q.answer)) {
    texts.push(...q.answer);
  } else {
    texts.push(q.answer);
  }
  if (q.explanation) texts.push(q.explanation);

  const tokens: string[] = [];
  for (const t of texts) {
    IMAGE_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = IMAGE_TOKEN_RE.exec(t)) !== null) {
      tokens.push(m[1].trim());
    }
  }
  return tokens;
}

export function matchQuestionsToSession(
  questions: Question[],
  session: StoredImportSession,
): { enrichedQuestions: Question[]; audit: ImportAuditResult } {
  const imgById = new Map(session.images.map((img) => [img.id, img]));
  const imgByFilename = new Map(session.images.map((img) => [img.filename, img]));
  const paraByIndex = new Map(session.paragraphs.map((p) => [p.index, p]));

  const boundImageIds = new Set<string>();
  const todoQuestionIds = new Set<string>();
  const missingImageRefs: Array<{ questionId: string; imgId: string }> = [];
  const unsupportedImageRefs: Array<{ questionId: string; imgId: string }> = [];

  const isPdfSession = session.kind === 'pdf';

  const enrichedQuestions = questions.map((q) => {
    let nextSource: Question['source'];

    if (isPdfSession) {
      let pageNum = q.source?.pageNumber;
      if (!pageNum && q.source?.location) {
        const pm = q.source.location.match(/(?:page|p\.?)\s*(\d+)|第\s*(\d+)\s*页|#?P(\d+)/i);
        if (pm) {
          pageNum = Number(pm[1] ?? pm[2] ?? pm[3]);
        }
      }
      if (pageNum && session.pageCount) {
        pageNum = Math.max(1, Math.min(session.pageCount, Math.floor(pageNum)));
      }
      nextSource = {
        docId: q.source?.docId ?? session.sessionId,
        file: q.source?.file ?? session.fileName,
        ...(pageNum
          ? { pageNumber: pageNum, location: `第 ${pageNum} 页` }
          : q.source?.location
            ? { location: q.source.location }
            : {}),
        ...(q.source?.excerpt ? { excerpt: q.source.excerpt } : {}),
      };
    } else {
      // 1. Resolve source paragraph anchor (Word session)
      let pIdx = q.source?.paragraphIndex;
      if (!pIdx || !paraByIndex.has(pIdx)) {
        pIdx = findBestParagraphIndex(q.stem, session.paragraphs);
      }
      const matchedPara = pIdx ? paraByIndex.get(pIdx) : undefined;

      nextSource = {
        docId: q.source?.docId ?? session.sessionId,
        file: q.source?.file ?? session.fileName,
        ...(pIdx ? { paragraphIndex: pIdx, location: q.source?.location ?? `第 ${pIdx} 段` } : {}),
        ...(matchedPara
          ? { excerpt: matchedPara.text.replace(IMAGE_TOKEN_RE, '[图]').slice(0, 90) }
          : q.source?.excerpt
            ? { excerpt: q.source.excerpt }
            : {}),
      };
    }

    // 2. Audit image references
    const tokens = collectQuestionImageTokens(q);
    for (const token of tokens) {
      if (token.toUpperCase().startsWith('TODO')) {
        todoQuestionIds.add(q.id);
        continue;
      }
      const info = imgById.get(token) ?? imgByFilename.get(token);
      if (!info) {
        missingImageRefs.push({ questionId: q.id, imgId: token });
      } else {
        boundImageIds.add(info.id);
        if (!info.supported) {
          unsupportedImageRefs.push({ questionId: q.id, imgId: info.id });
        }
      }
    }

    return {
      ...q,
      source: nextSource,
    };
  });

  const unusedSessionImages = session.images.filter(
    (img) => !boundImageIds.has(img.id) && !img.id.startsWith('paste_'),
  );

  return {
    enrichedQuestions,
    audit: {
      boundImageIds: Array.from(boundImageIds),
      todoQuestionIds: Array.from(todoQuestionIds),
      missingImageRefs,
      unsupportedImageRefs,
      unusedSessionImages,
    },
  };
}

export async function commitImportSessionAssets(
  sessionId: string,
  bankId: string,
  mode: 'replace' | 'append' = 'replace',
): Promise<{ session: StoredImportSession; imageIdMap: Map<string, string> } | null> {
  const safeId = sanitizeSessionId(sessionId);
  const session = await getImportSession(safeId);
  if (!session) return null;

  const srcImagesDir = path.join(IMPORT_TMP_DIR, safeId, 'images');
  const destAssetsDir = getBankAssetsDir(bankId);
  await fs.mkdir(destAssetsDir, { recursive: true });

  let imageIdMap = new Map<string, string>();
  let filenameMap = new Map<string, string>();

  if (mode === 'append' && session.images.length > 0) {
    const allocated = await allocateNonCollidingAssetNames(
      bankId,
      session.images.map((img) => ({ id: img.id, filename: img.filename, ext: img.ext })),
    );
    imageIdMap = allocated.idMap;
    filenameMap = allocated.filenameMap;
  } else {
    for (const img of session.images) {
      filenameMap.set(img.filename, img.filename);
    }
  }

  for (const img of session.images) {
    const destFilename = filenameMap.get(img.filename) ?? img.filename;
    const srcPath = path.join(srcImagesDir, img.filename);
    const destPath = path.join(destAssetsDir, destFilename);
    try {
      await fs.copyFile(srcPath, destPath);
    } catch {
      // skip if missing
    }
  }

  let pdfFilename: string | undefined;
  let answerPdfFilename: string | undefined;
  let answerPageCount: number | undefined;

  if (session.kind === 'pdf') {
    const bankSourceDir = path.join(SOURCES_DIR, bankId);
    await fs.mkdir(bankSourceDir, { recursive: true });
    const srcPdf = path.join(IMPORT_TMP_DIR, safeId, 'source.pdf');
    const targetPdfName = `${session.sessionId}_source.pdf`;
    try {
      await fs.copyFile(srcPdf, path.join(bankSourceDir, targetPdfName));
      pdfFilename = targetPdfName;
    } catch {
      // ignore if missing
    }

    if (session.answerFile?.kind === 'pdf') {
      const srcAnsPdf = path.join(IMPORT_TMP_DIR, safeId, 'answer.pdf');
      const targetAnsName = `${session.sessionId}_answer.pdf`;
      try {
        await fs.copyFile(srcAnsPdf, path.join(bankSourceDir, targetAnsName));
        answerPdfFilename = targetAnsName;
        answerPageCount = session.answerFile.pageCount;
      } catch {
        // ignore if missing
      }
    }
  }

  const docIndex: SourceDocumentIndex = {
    docId: session.sessionId,
    kind: session.kind ?? 'docx',
    fileName: session.fileName,
    createdAt: new Date().toISOString(),
    paragraphs: session.paragraphs.map((p) => ({
      index: p.index,
      text: rewriteTextImageTokens(p.text, imageIdMap),
      images: p.images.map((imgId) => imageIdMap.get(imgId) ?? imgId),
    })),
    images: session.images.map((img) => ({
      id: imageIdMap.get(img.id) ?? img.id,
      filename: filenameMap.get(img.filename) ?? img.filename,
      supported: img.supported,
    })),
    ...(pdfFilename ? { pdfFilename, pageCount: session.pageCount } : {}),
    ...(answerPdfFilename ? { answerPdfFilename, answerPageCount } : {}),
  };

  await appendBankSourceIndex(bankId, docIndex, mode);

  return { session, imageIdMap };
}

export async function deleteImportSession(sessionId: string): Promise<boolean> {
  let safeId: string;
  try {
    safeId = sanitizeSessionId(sessionId);
  } catch {
    return false;
  }

  const sessionDir = path.join(IMPORT_TMP_DIR, safeId);
  try {
    await fs.stat(sessionDir);
  } catch {
    return false;
  }

  await fs.rm(sessionDir, { recursive: true, force: true });
  return true;
}
