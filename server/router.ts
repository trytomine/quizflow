import fs from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import AdmZip from 'adm-zip';
import {
  allocateNonCollidingAssetNames,
  appendBankSourceIndex,
  backfillBankAnswers,
  computeBankStats,
  createBank,
  createQuestion,
  deleteBank,
  deleteQuestion,
  drawQuestions,
  exportProgressSnapshot,
  findBankAssetPath,
  generateBankId,
  getBank,
  getBankAssetsDir,
  getBankSourceIndex,
  getBankSourcePdfPath,
  getProgress,
  getQuestionSourceContext,
  getSettings,
  listBanks,
  mergeProgressSnapshot,
  overrideAnswerResult,
  recordAnswer,
  resetProgress,
  rewriteQuestionImageTokens,
  rewriteTextImageTokens,
  sanitizeBankId,
  saveBankAssetFromBuffer,
  saveOrAppendBank,
  saveSettings,
  updateQuestion,
  updateQuestionProgress,
  validateBank,
  validateQuestionItem,
  validateQuestionList,
} from '../shared/store.js';
import {
  appendFilesToDocxSession,
  buildAnnotatedDocxBundleZip,
  commitImportSessionAssets,
  deleteImportSession,
  getImportSession,
  getImportSessionAnnotatedDocxPath,
  getImportSessionFileAnnotatedDocxPath,
  getImportSessionImagePath,
  matchQuestionsToSession,
  rechunkImportSession,
  removeFileFromDocxSession,
  reorderDocxSessionFiles,
  saveImportSessionImage,
  unpackDocxFilesToSession,
} from '../shared/docx.js';
import {
  appendFilesToPdfSession,
  attachAnswerFilesToSession,
  buildPdfSliceBuffer,
  getImportSessionAnswerDocxPath,
  getImportSessionPdfPath,
  removeAnswerFileFromSession,
  removeAnswerFileItemFromSession,
  removeFileFromPdfSession,
  reorderAnswerFilesInSession,
  reorderPdfSessionFiles,
  unpackPdfFilesToSession,
  updatePdfSessionChapters,
} from '../shared/pdf.js';
import { extractJsonObjectsFromText } from '../shared/json-repair.js';
import {
  buildAnswerBackfillPrompt,
  buildBankCleaningPrompt,
  buildDiagnosisPrompt,
  buildExplainPrompt,
  buildShortAnswerGradePrompt,
} from '../shared/prompts.js';
import {
  MAX_UPDATE_ZIP_BYTES,
  checkForUpdatesServer,
  detectRuntimeInfo,
  downloadAndStageOnlineUpdate,
  stageUpdateZipBuffer,
  triggerRestartForUpdate,
} from './updater.js';
import type {
  AnswerPatchItem,
  BankSourceIndex,
  DrawOptions,
  PdfChapterSpan,
  PdfDetectedFigure,
  PdfNormalizedRect,
  Question,
  QuestionProgress,
  SourceDocumentIndex,
  SplitStrategy,
  UpdateSource,
} from '../shared/types.js';

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

const MAX_BODY_BYTES = 120 * 1024 * 1024; // 120 MB for large .pdf/.docx/.zip uploads

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error('请求体过大（超过 120 MB 限制）。');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function parseDataUrl(dataUrl: string): { buffer: Buffer; ext: string } {
  const m = dataUrl.match(/^data:image\/([a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (!m) {
    throw new Error('无效的图片数据格式（需要 base64 Data URL）。');
  }
  const mimeSub = m[1].toLowerCase();
  const extMap: Record<string, string> = {
    png: '.png',
    jpeg: '.jpg',
    jpg: '.jpg',
    gif: '.gif',
    webp: '.webp',
    bmp: '.bmp',
    'svg+xml': '.svg',
  };
  const ext = extMap[mimeSub] ?? '.png';
  const buffer = Buffer.from(m[2], 'base64');
  if (buffer.length === 0) {
    throw new Error('图片内容为空。');
  }
  return { buffer, ext };
}

function extractJsonFromModelOutput(raw: string): unknown {
  const list = extractJsonObjectsFromText(raw);
  return list[0];
}

async function serveImageFile(res: ServerResponse, filePath: string | null): Promise<void> {
  if (!filePath) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Image not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) {
    res.statusCode = 415;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Unsupported image format');
    return;
  }
  const data = await fs.readFile(filePath);
  res.statusCode = 200;
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.end(data);
}

async function streamOpenAiCompletion(
  prompt: string,
  res: ServerResponse,
  onComplete?: (fullText: string) => Promise<void>,
): Promise<void> {
  const settings = await getSettings();
  const { baseUrl, apiKey, model } = settings.ai;

  if (!apiKey) {
    sendJson(res, 400, { error: '未配置 AI API Key，请先在设置中填写或使用「复制提问」交由外部 AI 解析。' });
    return;
  }

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const upstream = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || 'gpt-4o-mini',
      stream: true,
      temperature: 0.3,
      messages: [
        { role: 'system', content: '你是一个精准、简洁、善用结构化 Markdown 的学科复习助手。' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!upstream.ok || !upstream.body) {
    const errText = await upstream.text().catch(() => '');
    sendJson(res, upstream.status || 502, {
      error: `AI 接口返回错误 (${upstream.status}): ${errText.slice(0, 300) || upstream.statusText}`,
    });
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullText = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            fullText += delta;
            res.write(delta);
          }
        } catch {
          // ignore malformed partial SSE chunk
        }
      }
    }
    if (fullText.trim() && onComplete) {
      await onComplete(fullText.trim());
    }
  } finally {
    res.end();
  }
}

export async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const rawUrl = req.url ?? '/';
  if (!rawUrl.startsWith('/api')) return false;

  const url = new URL(rawUrl, 'http://localhost');
  const pathname = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();

  try {
    // =========================================================================
    // Assets: GET /api/assets/:bankId/:filename & POST /api/assets/:bankId/upload
    // =========================================================================
    const assetUploadMatch = pathname.match(/^\/api\/assets\/([^/]+)\/upload$/);
    if (assetUploadMatch && method === 'POST') {
      const bankId = decodeURIComponent(assetUploadMatch[1]);
      const body = await readJsonBody<{ dataUrl: string; preferredId?: string }>(req);
      const { buffer, ext } = parseDataUrl(body.dataUrl ?? '');
      const saved = await saveBankAssetFromBuffer(bankId, buffer, ext, body.preferredId);
      sendJson(res, 201, saved);
      return true;
    }

    const assetGetMatch = pathname.match(/^\/api\/assets\/([^/]+)\/([^/]+)$/);
    if (assetGetMatch && method === 'GET') {
      const bankId = decodeURIComponent(assetGetMatch[1]);
      const filename = decodeURIComponent(assetGetMatch[2]);
      const filePath = await findBankAssetPath(bankId, filename);
      await serveImageFile(res, filePath);
      return true;
    }

    // =========================================================================
    // Source PDFs: GET /api/sources/:bankId/pdf/:filename
    // =========================================================================
    const sourcePdfMatch = pathname.match(/^\/api\/sources\/([^/]+)\/pdf\/([^/]+)$/);
    if (sourcePdfMatch && method === 'GET') {
      const bankId = decodeURIComponent(sourcePdfMatch[1]);
      const filename = decodeURIComponent(sourcePdfMatch[2]);
      const pdfPath = await getBankSourcePdfPath(bankId, filename);
      if (!pdfPath) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('PDF not found');
        return true;
      }
      const data = await fs.readFile(pdfPath);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.end(data);
      return true;
    }

    // =========================================================================
    // Import Workbench: .docx / .pdf staging, answer attach, slicing, analyze, commit
    // =========================================================================
    if (method === 'POST' && pathname === '/api/import/docx') {
      const body = await readJsonBody<{
        fileName?: string;
        base64?: string;
        files?: Array<{ fileName?: string; base64?: string }>;
      }>(req);
      const rawFiles =
        Array.isArray(body.files) && body.files.length > 0
          ? body.files
          : body.base64
            ? [{ fileName: body.fileName ?? 'document.docx', base64: body.base64 }]
            : [];
      if (rawFiles.length === 0) {
        sendJson(res, 400, { error: '请上传有效的 .docx 或 .doc 文件。' });
        return true;
      }
      const parsedFiles = rawFiles.map((f, idx) => {
        if (!f.base64) throw new Error(`第 ${idx + 1} 个 Word 文件内容为空。`);
        return {
          fileName: f.fileName ?? `document_${idx + 1}.docx`,
          buffer: Buffer.from(f.base64, 'base64'),
        };
      });
      const session = await unpackDocxFilesToSession(parsedFiles);
      sendJson(res, 200, { session });
      return true;
    }

    if (method === 'POST' && pathname === '/api/import/pdf') {
      const body = await readJsonBody<{
        fileName?: string;
        base64?: string;
        chapters?: PdfChapterSpan[];
        figures?: PdfDetectedFigure[];
        files?: Array<{
          fileName?: string;
          base64?: string;
          chapters?: PdfChapterSpan[];
          figures?: PdfDetectedFigure[];
        }>;
      }>(req);
      const rawFiles =
        Array.isArray(body.files) && body.files.length > 0
          ? body.files
          : body.base64
            ? [
                {
                  fileName: body.fileName ?? 'document.pdf',
                  base64: body.base64,
                  chapters: body.chapters,
                  figures: body.figures,
                },
              ]
            : [];
      if (rawFiles.length === 0) {
        sendJson(res, 400, { error: '请上传有效的 .pdf 或图片文件。' });
        return true;
      }
      const parsedFiles = rawFiles.map((f, idx) => {
        if (!f.base64) throw new Error(`第 ${idx + 1} 个文件内容为空。`);
        return {
          fileName: f.fileName ?? `document_${idx + 1}.pdf`,
          buffer: Buffer.from(f.base64, 'base64'),
          chapters: f.chapters,
          figures: f.figures,
        };
      });
      const session = await unpackPdfFilesToSession(parsedFiles);
      sendJson(res, 200, { session });
      return true;
    }

    // Session source files management (append / reorder / remove / per-file annotated docx / bundle zip)
    const sessionFilesReorderMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/files\/reorder$/);
    if (sessionFilesReorderMatch && method === 'PUT') {
      const sessionId = decodeURIComponent(sessionFilesReorderMatch[1]);
      const existing = await getImportSession(sessionId);
      if (!existing) {
        sendJson(res, 404, { error: '导入会话不存在或已过期。' });
        return true;
      }
      const body = await readJsonBody<{ fileIds?: string[] }>(req);
      const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String) : [];
      const session =
        existing.kind === 'pdf'
          ? await reorderPdfSessionFiles(sessionId, fileIds)
          : await reorderDocxSessionFiles(sessionId, fileIds);
      sendJson(res, 200, { session });
      return true;
    }

    const sessionFileAnnotatedMatch = pathname.match(
      /^\/api\/import\/sessions\/([^/]+)\/files\/([^/]+)\/annotated\.docx$/,
    );
    if (sessionFileAnnotatedMatch && method === 'GET') {
      const sessionId = decodeURIComponent(sessionFileAnnotatedMatch[1]);
      const fileId = decodeURIComponent(sessionFileAnnotatedMatch[2]);
      const session = await getImportSession(sessionId);
      if (!session) {
        sendJson(res, 404, { error: '导入会话不存在或已过期。' });
        return true;
      }
      const entry = session.sourceFiles?.find((f) => f.id === fileId);
      const filePath = getImportSessionFileAnnotatedDocxPath(sessionId, fileId);
      const data = await fs.readFile(filePath);
      const baseName = (entry?.fileName ?? session.fileName).replace(/\.docx?$/i, '');
      const downloadName = `标注版_${baseName}.docx`;
      res.statusCode = 200;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="annotated.docx"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      );
      res.end(data);
      return true;
    }

    const sessionFileItemMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/files\/([^/]+)$/);
    if (sessionFileItemMatch && method === 'DELETE') {
      const sessionId = decodeURIComponent(sessionFileItemMatch[1]);
      const fileId = decodeURIComponent(sessionFileItemMatch[2]);
      const existing = await getImportSession(sessionId);
      if (!existing) {
        sendJson(res, 404, { error: '导入会话不存在或已过期。' });
        return true;
      }
      const result =
        existing.kind === 'pdf'
          ? await removeFileFromPdfSession(sessionId, fileId)
          : await removeFileFromDocxSession(sessionId, fileId);
      sendJson(res, 200, result);
      return true;
    }

    const sessionFilesMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/files$/);
    if (sessionFilesMatch && method === 'POST') {
      const sessionId = decodeURIComponent(sessionFilesMatch[1]);
      const existing = await getImportSession(sessionId);
      if (!existing) {
        sendJson(res, 404, { error: '导入会话不存在或已过期。' });
        return true;
      }
      const body = await readJsonBody<{
        files?: Array<{
          fileName?: string;
          base64?: string;
          chapters?: PdfChapterSpan[];
          figures?: PdfDetectedFigure[];
        }>;
      }>(req);
      const rawFiles = Array.isArray(body.files) ? body.files : [];
      if (rawFiles.length === 0) {
        sendJson(res, 400, { error: '请至少选择一个要追加的文件。' });
        return true;
      }
      const parsedFiles = rawFiles.map((f, idx) => {
        if (!f.base64) throw new Error(`第 ${idx + 1} 个文件内容为空。`);
        return {
          fileName: f.fileName ?? `file_${idx + 1}`,
          buffer: Buffer.from(f.base64, 'base64'),
          chapters: f.chapters,
          figures: f.figures,
        };
      });
      const session =
        existing.kind === 'pdf'
          ? await appendFilesToPdfSession(sessionId, parsedFiles)
          : await appendFilesToDocxSession(sessionId, parsedFiles);
      sendJson(res, 200, { session });
      return true;
    }

    const sessionAnnotatedBundleMatch = pathname.match(
      /^\/api\/import\/sessions\/([^/]+)\/annotated-bundle\.zip$/,
    );
    if (sessionAnnotatedBundleMatch && method === 'GET') {
      const sessionId = decodeURIComponent(sessionAnnotatedBundleMatch[1]);
      const { buffer, downloadName } = await buildAnnotatedDocxBundleZip(sessionId);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="annotated-bundle.zip"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      );
      res.end(buffer);
      return true;
    }

    const sessionChaptersMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/chapters$/);
    if (sessionChaptersMatch && method === 'PATCH') {
      const sessionId = decodeURIComponent(sessionChaptersMatch[1]);
      const body = await readJsonBody<{
        chapters?: PdfChapterSpan[];
        target?: 'question' | 'answer';
      }>(req);
      const session = await updatePdfSessionChapters(
        sessionId,
        Array.isArray(body.chapters) ? body.chapters : [],
        body.target === 'answer' ? 'answer' : 'question',
      );
      sendJson(res, 200, { session });
      return true;
    }

    const sessionAttachAnswerReorderMatch = pathname.match(
      /^\/api\/import\/sessions\/([^/]+)\/attach-answer\/reorder$/,
    );
    if (sessionAttachAnswerReorderMatch && method === 'PUT') {
      const sessionId = decodeURIComponent(sessionAttachAnswerReorderMatch[1]);
      const body = await readJsonBody<{ fileIds?: string[] }>(req);
      const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String) : [];
      const session = await reorderAnswerFilesInSession(sessionId, fileIds);
      sendJson(res, 200, { session });
      return true;
    }

    const sessionAttachAnswerItemMatch = pathname.match(
      /^\/api\/import\/sessions\/([^/]+)\/attach-answer\/([^/]+)$/,
    );
    if (sessionAttachAnswerItemMatch && method === 'DELETE') {
      const sessionId = decodeURIComponent(sessionAttachAnswerItemMatch[1]);
      const fileId = decodeURIComponent(sessionAttachAnswerItemMatch[2]);
      const session = await removeAnswerFileItemFromSession(sessionId, fileId);
      sendJson(res, 200, { session });
      return true;
    }

    const sessionAttachAnswerMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/attach-answer$/);
    if (sessionAttachAnswerMatch && method === 'POST') {
      const sessionId = decodeURIComponent(sessionAttachAnswerMatch[1]);
      const body = await readJsonBody<{
        fileName?: string;
        base64?: string;
        chapters?: PdfChapterSpan[];
        files?: Array<{ fileName?: string; base64?: string; chapters?: PdfChapterSpan[] }>;
        mode?: 'append' | 'replace';
      }>(req);
      const hasMulti = Array.isArray(body.files) && body.files.length > 0;
      const rawFiles = hasMulti
        ? body.files!
        : body.base64 && body.fileName
          ? [{ fileName: body.fileName, base64: body.base64, chapters: body.chapters }]
          : [];
      if (rawFiles.length === 0) {
        sendJson(res, 400, { error: '请上传有效的答案文件（.pdf / .docx / .doc 或图片截图）。' });
        return true;
      }
      const parsedFiles = rawFiles.map((f, idx) => {
        if (!f.base64) throw new Error(`第 ${idx + 1} 个答案文件内容为空。`);
        return {
          fileName: f.fileName ?? `answer_${idx + 1}.png`,
          buffer: Buffer.from(f.base64, 'base64'),
          chapters: f.chapters,
        };
      });
      const mode: 'append' | 'replace' =
        body.mode === 'replace' || (!hasMulti && body.mode !== 'append') ? 'replace' : 'append';
      const session = await attachAnswerFilesToSession(sessionId, parsedFiles, mode);
      sendJson(res, 200, { session });
      return true;
    }
    if (sessionAttachAnswerMatch && method === 'DELETE') {
      const sessionId = decodeURIComponent(sessionAttachAnswerMatch[1]);
      const session = await removeAnswerFileFromSession(sessionId);
      sendJson(res, 200, { session });
      return true;
    }

    const sessionPdfMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/(pdf|answer\.pdf)$/);
    if (sessionPdfMatch && method === 'GET') {
      const sessionId = decodeURIComponent(sessionPdfMatch[1]);
      const which = sessionPdfMatch[2] === 'answer.pdf' ? 'answer' : 'question';
      const pdfPath = getImportSessionPdfPath(sessionId, which);
      try {
        const data = await fs.readFile(pdfPath);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(data);
      } catch {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('PDF not found');
      }
      return true;
    }

    const sessionAnsDocxMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/answer-annotated\.docx$/);
    if (sessionAnsDocxMatch && method === 'GET') {
      const sessionId = decodeURIComponent(sessionAnsDocxMatch[1]);
      const session = await getImportSession(sessionId);
      if (!session?.answerFile) {
        sendJson(res, 404, { error: '未找到附加的答案 Word 文档。' });
        return true;
      }
      const filePath = getImportSessionAnswerDocxPath(sessionId);
      const data = await fs.readFile(filePath);
      const baseName = session.answerFile.fileName.replace(/\.docx?$/i, '');
      const downloadName = `参考答案_${baseName}.docx`;
      res.statusCode = 200;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="answers.docx"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      );
      res.end(data);
      return true;
    }

    const sessionPdfSliceMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/pdf-slice$/);
    if (sessionPdfSliceMatch && method === 'GET') {
      const sessionId = decodeURIComponent(sessionPdfSliceMatch[1]);
      const kindParam = url.searchParams.get('kind');
      const kind: 'combined' | 'question' | 'answer' =
        kindParam === 'question' || kindParam === 'answer' || kindParam === 'combined'
          ? kindParam
          : 'combined';
      const numOrUndef = (key: string) => {
        const v = Number(url.searchParams.get(key) ?? '');
        return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
      };
      const { buffer, downloadName } = await buildPdfSliceBuffer(sessionId, {
        kind,
        qStart: numOrUndef('qStart'),
        qEnd: numOrUndef('qEnd'),
        aStart: numOrUndef('aStart'),
        aEnd: numOrUndef('aEnd'),
        label: url.searchParams.get('label') ?? undefined,
        annotateFigures: url.searchParams.get('annotate') !== '0',
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="slice.pdf"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      );
      res.end(buffer);
      return true;
    }

    const sessionDeleteMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)$/);
    if (sessionDeleteMatch && method === 'DELETE') {
      const sessionId = decodeURIComponent(sessionDeleteMatch[1]);
      const deleted = await deleteImportSession(sessionId);
      sendJson(res, 200, { ok: true, deleted });
      return true;
    }

    const annotatedDocxMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/annotated\.docx$/);
    if (annotatedDocxMatch && method === 'GET') {
      const sessionId = decodeURIComponent(annotatedDocxMatch[1]);
      const session = await getImportSession(sessionId);
      if (!session) {
        sendJson(res, 404, { error: '导入会话不存在或已过期。' });
        return true;
      }
      const filePath = getImportSessionAnnotatedDocxPath(sessionId);
      const data = await fs.readFile(filePath);
      const baseName = session.fileName.replace(/\.docx?$/i, '');
      const downloadName = `标注版_${baseName}.docx`;
      res.statusCode = 200;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="annotated.docx"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      );
      res.end(data);
      return true;
    }

    const sessionImgGetMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/images\/([^/]+)$/);
    if (sessionImgGetMatch && method === 'GET') {
      const sessionId = decodeURIComponent(sessionImgGetMatch[1]);
      const filename = decodeURIComponent(sessionImgGetMatch[2]);
      const imgPath = await getImportSessionImagePath(sessionId, filename);
      await serveImageFile(res, imgPath);
      return true;
    }

    const sessionImgUploadMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/upload-image$/);
    if (sessionImgUploadMatch && method === 'POST') {
      const sessionId = decodeURIComponent(sessionImgUploadMatch[1]);
      const body = await readJsonBody<{
        dataUrl: string;
        preferredId?: string;
        sourcePage?: number;
        cropRect?: PdfNormalizedRect;
        autoSource?: 'figure' | 'ai_crop';
        figureId?: string;
      }>(req);
      const { buffer, ext } = parseDataUrl(body.dataUrl ?? '');
      const info = await saveImportSessionImage(sessionId, buffer, ext, {
        preferredId: body.preferredId,
        sourcePage: body.sourcePage,
        cropRect: body.cropRect,
        autoSource: body.autoSource,
        figureId: body.figureId,
      });
      sendJson(res, 201, { image: info });
      return true;
    }

    if (method === 'POST' && pathname === '/api/import/validate') {
      const body = await readJsonBody<{ questions?: unknown[]; bankId?: string }>(req);
      const rawQuestions = Array.isArray(body.questions) ? body.questions : [];
      const bankIdPrefix = (body.bankId || 'q').replace(/[^a-zA-Z0-9_-]/g, '') || 'q';
      const validated = validateQuestionList(rawQuestions, bankIdPrefix);
      sendJson(res, 200, { questions: validated });
      return true;
    }

    const sessionRechunkMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/rechunk$/);
    if (sessionRechunkMatch && method === 'POST') {
      const sessionId = decodeURIComponent(sessionRechunkMatch[1]);
      const body = await readJsonBody<{
        strategy?: SplitStrategy;
        batchSize?: number;
        partCount?: number;
      }>(req);
      const strategy: SplitStrategy =
        body.strategy === 'single' || body.strategy === 'by_size' || body.strategy === 'by_parts'
          ? body.strategy
          : 'single';
      const updatedSession = await rechunkImportSession(sessionId, {
        strategy,
        batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
        partCount: typeof body.partCount === 'number' ? body.partCount : undefined,
      });
      sendJson(res, 200, { session: updatedSession });
      return true;
    }

    const sessionAnalyzeMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/analyze$/);
    if (sessionAnalyzeMatch && method === 'POST') {
      const sessionId = decodeURIComponent(sessionAnalyzeMatch[1]);
      const session = await getImportSession(sessionId);
      if (!session) {
        sendJson(res, 404, { error: '导入会话不存在或已过期。' });
        return true;
      }
      const body = await readJsonBody<{ questions: unknown[]; bankId?: string }>(req);
      const rawQuestions = Array.isArray(body.questions) ? body.questions : [];
      const bankIdPrefix = (body.bankId || 'q').replace(/[^a-zA-Z0-9_-]/g, '') || 'q';
      const validated = validateQuestionList(rawQuestions, bankIdPrefix);

      const { enrichedQuestions, audit } = matchQuestionsToSession(validated, session);
      sendJson(res, 200, {
        questions: enrichedQuestions,
        audit,
        paragraphs: session.paragraphs,
        sessionImages: session.images,
      });
      return true;
    }

    const sessionCleanChunkMatch = pathname.match(/^\/api\/import\/sessions\/([^/]+)\/clean-chunk$/);
    if (sessionCleanChunkMatch && method === 'POST') {
      const sessionId = decodeURIComponent(sessionCleanChunkMatch[1]);
      const session = await getImportSession(sessionId);
      if (!session) {
        sendJson(res, 404, { error: '导入会话不存在或已过期。' });
        return true;
      }
      const body = await readJsonBody<{ chunkIndex: number }>(req);
      const chunk = session.chunks.find((c) => c.index === body.chunkIndex);
      if (!chunk) {
        sendJson(res, 404, { error: `未找到第 ${body.chunkIndex} 批文本片段。` });
        return true;
      }

      const settings = await getSettings();
      const { baseUrl, apiKey, model } = settings.ai;
      if (!apiKey) {
        sendJson(res, 400, { error: '未配置 AI API Key，请先在设置中填写或使用免费复制粘贴方式。' });
        return true;
      }

      const prompt = buildBankCleaningPrompt({
        mode: 'text_chunk',
        fileName: session.fileName,
        chunkIndex: chunk.index,
        totalChunks: chunk.total,
        chunkText: chunk.text,
      });

      const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: model || 'gpt-4o-mini',
          temperature: 0.1,
          messages: [
            { role: 'system', content: '你是一个严谨的题库数据清洗专家，只输出合法 JSON，绝不遗漏 [[IMG:...]] 标记。' },
            { role: 'user', content: prompt },
          ],
        }),
      });

      if (!upstream.ok) {
        const errText = await upstream.text().catch(() => '');
        sendJson(res, upstream.status || 502, {
          error: `AI 接口返回错误 (${upstream.status}): ${errText.slice(0, 300) || upstream.statusText}`,
        });
        return true;
      }

      const completion = (await upstream.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = completion.choices?.[0]?.message?.content ?? '';
      const parsed = extractJsonFromModelOutput(content);
      const rawQuestions = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).questions)
          ? ((parsed as Record<string, unknown>).questions as unknown[])
          : [];

      if (rawQuestions.length === 0) {
        sendJson(res, 400, { error: `第 ${chunk.index} 批未解析出有效题目，请重试或改用手动复制。` });
        return true;
      }

      sendJson(res, 200, {
        chunkIndex: chunk.index,
        questions: rawQuestions,
        title:
          parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).title === 'string'
            ? (parsed as Record<string, unknown>).title
            : undefined,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/import/commit') {
      const body = await readJsonBody<{
        id?: string;
        title?: string;
        description?: string;
        mode?: 'replace' | 'append';
        sessionId?: string;
        questions: unknown[];
      }>(req);

      const mode = body.mode === 'append' ? 'append' : 'replace';
      const safeId =
        mode === 'append'
          ? sanitizeBankId(body.id ?? '')
          : body.id && body.id.trim()
            ? sanitizeBankId(body.id)
            : generateBankId();
      let title = typeof body.title === 'string' ? body.title.trim() : '';
      if (mode === 'append' && !title) {
        const existing = await getBank(safeId);
        title = existing?.title || safeId;
      }

      let sourceFile: string | undefined;
      let questionsInput = body.questions;

      if (body.sessionId) {
        const committed = await commitImportSessionAssets(body.sessionId, safeId, mode);
        if (committed) {
          sourceFile = committed.session.fileName;
          const validated = (Array.isArray(body.questions) ? body.questions : []).map((raw, idx) =>
            validateQuestionItem(raw, idx, safeId),
          );
          const { enrichedQuestions } = matchQuestionsToSession(validated, committed.session);
          questionsInput = enrichedQuestions.map((q) => rewriteQuestionImageTokens(q, committed.imageIdMap));
        }
      }

      const saved = await saveOrAppendBank(
        {
          id: safeId,
          title,
          description: body.description,
          sourceFile,
          questions: questionsInput,
        },
        mode,
      );
      sendJson(res, 201, { bank: saved });
      return true;
    }

    // =========================================================================
    // Banks CRUD, Export/Import ZIP, In-Place Question Edit & Source Context
    // =========================================================================
    if (method === 'GET' && pathname === '/api/banks') {
      const banks = await listBanks();
      sendJson(res, 200, { banks });
      return true;
    }

    if (method === 'POST' && pathname === '/api/banks') {
      const body = await readJsonBody<{ title?: string; description?: string }>(req);
      const bank = await createBank({
        title: String(body.title ?? ''),
        description: typeof body.description === 'string' ? body.description : undefined,
      });
      const progress = await getProgress(bank.id);
      const summary = computeBankStats(bank, progress);
      sendJson(res, 201, { bank, summary });
      return true;
    }

    if (method === 'POST' && pathname === '/api/banks/import') {
      const body = await readJsonBody<Record<string, unknown>>(req);
      const mode = body.mode === 'append' ? 'append' : 'replace';
      if (mode === 'append' && typeof body.id === 'string' && (!body.title || !String(body.title).trim())) {
        const existing = await getBank(body.id).catch(() => null);
        if (existing) {
          body.title = existing.title;
        }
      }
      const saved = await saveOrAppendBank(body, mode);
      sendJson(res, 201, { bank: saved });
      return true;
    }

    if (method === 'POST' && pathname === '/api/banks/import-zip') {
      const body = await readJsonBody<{
        base64?: string;
        mode?: 'replace' | 'append';
        targetBankId?: string;
      }>(req);
      if (!body.base64) {
        sendJson(res, 400, { error: '请上传有效的题库 .zip 压缩包。' });
        return true;
      }
      const zip = new AdmZip(Buffer.from(body.base64, 'base64'));
      const bankEntry = zip.getEntry('bank.json');
      if (!bankEntry) {
        sendJson(res, 400, { error: '压缩包内未找到 bank.json，请确认是 QuizFlow 导出的题库包。' });
        return true;
      }

      const mode = body.mode === 'append' ? 'append' : 'replace';
      const bankJson = JSON.parse(bankEntry.getData().toString('utf8')) as Record<string, unknown>;
      if (mode === 'append' && body.targetBankId) {
        const targetSafeId = sanitizeBankId(body.targetBankId);
        bankJson.id = targetSafeId;
        const existing = await getBank(targetSafeId);
        if (existing) {
          bankJson.title = existing.title || bankJson.title;
        }
      }

      const validatedBank = validateBank(bankJson);
      const targetId = validatedBank.id;

      // Collect valid image entries from zip
      const zipAssetEntries: Array<{ id: string; filename: string; ext: string; data: Buffer }> = [];
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const normName = entry.entryName.replace(/\\/g, '/');
        if (normName.startsWith('assets/')) {
          const base = path.basename(normName);
          const ext = path.extname(base).toLowerCase();
          if (base && IMAGE_MIME[ext]) {
            const stem = base.slice(0, -ext.length);
            zipAssetEntries.push({ id: stem, filename: base, ext, data: entry.getData() });
          }
        }
      }

      let imageIdMap = new Map<string, string>();
      let filenameMap = new Map<string, string>();
      if (mode === 'append' && zipAssetEntries.length > 0) {
        const allocated = await allocateNonCollidingAssetNames(
          targetId,
          zipAssetEntries.map((a) => ({ id: a.id, filename: a.filename, ext: a.ext })),
        );
        imageIdMap = allocated.idMap;
        filenameMap = allocated.filenameMap;
      } else {
        for (const a of zipAssetEntries) {
          filenameMap.set(a.filename, a.filename);
        }
      }

      // Extract assets safely with non-colliding filenames
      if (zipAssetEntries.length > 0) {
        const assetsDir = getBankAssetsDir(targetId);
        await fs.mkdir(assetsDir, { recursive: true });
        for (const a of zipAssetEntries) {
          const destFilename = filenameMap.get(a.filename) ?? a.filename;
          await fs.writeFile(path.join(assetsDir, destFilename), a.data);
        }
      }

      const remappedQuestions = validatedBank.questions.map((q) =>
        rewriteQuestionImageTokens(q, imageIdMap),
      );
      const saved = await saveOrAppendBank(
        { ...validatedBank, questions: remappedQuestions },
        mode,
      );

      // Extract optional source index (supporting both legacy single-doc and multi-doc)
      const sourceEntry = zip.getEntry('source.json');
      if (sourceEntry) {
        try {
          const sourceIndex = JSON.parse(sourceEntry.getData().toString('utf8')) as BankSourceIndex;
          const rawDocs: SourceDocumentIndex[] =
            sourceIndex && Array.isArray(sourceIndex.documents) && sourceIndex.documents.length > 0
              ? sourceIndex.documents
              : sourceIndex && Array.isArray(sourceIndex.paragraphs)
                ? [
                    {
                      fileName: sourceIndex.fileName,
                      createdAt: sourceIndex.createdAt,
                      paragraphs: sourceIndex.paragraphs,
                      images: sourceIndex.images ?? [],
                    },
                  ]
                : [];
          if (rawDocs.length > 0) {
            const remappedDocs: SourceDocumentIndex[] = rawDocs.map((doc) => ({
              ...doc,
              paragraphs: doc.paragraphs.map((p) => ({
                index: p.index,
                text: rewriteTextImageTokens(p.text, imageIdMap),
                images: (p.images ?? []).map((imgId) => imageIdMap.get(imgId) ?? imgId),
              })),
              images: (doc.images ?? []).map((img) => ({
                id: imageIdMap.get(img.id) ?? img.id,
                filename: filenameMap.get(img.filename) ?? img.filename,
                supported: img.supported,
              })),
            }));
            await appendBankSourceIndex(saved.id, remappedDocs, mode);
          }
        } catch {
          // ignore invalid optional source.json
        }
      }

      sendJson(res, 201, { bank: saved });
      return true;
    }

    const exportZipMatch = pathname.match(/^\/api\/banks\/([^/]+)\/export-zip$/);
    if (exportZipMatch && method === 'GET') {
      const bankId = decodeURIComponent(exportZipMatch[1]);
      const bank = await getBank(bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${bankId}" not found.` });
        return true;
      }
      const zip = new AdmZip();
      zip.addFile('bank.json', Buffer.from(JSON.stringify(bank, null, 2), 'utf8'));

      const assetsDir = getBankAssetsDir(bank.id);
      try {
        const assetEntries = await fs.readdir(assetsDir, { withFileTypes: true });
        for (const entry of assetEntries) {
          if (!entry.isFile()) continue;
          const fileData = await fs.readFile(path.join(assetsDir, entry.name));
          zip.addFile(`assets/${entry.name}`, fileData);
        }
      } catch {
        // no assets directory
      }

      const sourceIndex = await getBankSourceIndex(bank.id);
      if (sourceIndex) {
        zip.addFile('source.json', Buffer.from(JSON.stringify(sourceIndex, null, 2), 'utf8'));
      }

      const zipBuf = zip.toBuffer();
      const downloadName = `${bank.title || bank.id}.quizflow.zip`;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${bank.id}.quizflow.zip"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      );
      res.end(zipBuf);
      return true;
    }

    const backfillMatch = pathname.match(/^\/api\/banks\/([^/]+)\/backfill-answers$/);
    if (backfillMatch && method === 'POST') {
      const bankId = decodeURIComponent(backfillMatch[1]);
      const body = await readJsonBody<{ answers?: AnswerPatchItem[] }>(req);
      const result = await backfillBankAnswers(bankId, Array.isArray(body.answers) ? body.answers : []);
      sendJson(res, 200, result);
      return true;
    }

    const sourceCtxMatch = pathname.match(/^\/api\/banks\/([^/]+)\/source-context\/([^/]+)$/);
    if (sourceCtxMatch && method === 'GET') {
      const bankId = decodeURIComponent(sourceCtxMatch[1]);
      const questionId = decodeURIComponent(sourceCtxMatch[2]);
      const ctx = await getQuestionSourceContext(bankId, questionId);
      sendJson(res, 200, ctx);
      return true;
    }

    const qCreateMatch = pathname.match(/^\/api\/banks\/([^/]+)\/questions$/);
    if (qCreateMatch && method === 'POST') {
      const bankId = decodeURIComponent(qCreateMatch[1]);
      const body = await readJsonBody<Record<string, unknown>>(req);
      const { question, summary } = await createQuestion(bankId, body);
      sendJson(res, 201, { question, summary });
      return true;
    }

    const qPatchMatch = pathname.match(/^\/api\/banks\/([^/]+)\/questions\/([^/]+)$/);
    if (qPatchMatch && method === 'PATCH') {
      const bankId = decodeURIComponent(qPatchMatch[1]);
      const questionId = decodeURIComponent(qPatchMatch[2]);
      const body = await readJsonBody<
        Partial<
          Pick<
            Question,
            'type' | 'stem' | 'options' | 'answer' | 'answerSource' | 'keyPoints' | 'tags' | 'explanation' | 'source'
          >
        >
      >(req);
      const { bank, question } = await updateQuestion(bankId, questionId, body);
      const progress = await getProgress(bankId);
      const summary = computeBankStats(bank, progress);
      sendJson(res, 200, { question, summary });
      return true;
    }

    if (qPatchMatch && method === 'DELETE') {
      const bankId = decodeURIComponent(qPatchMatch[1]);
      const questionId = decodeURIComponent(qPatchMatch[2]);
      const { progress, summary } = await deleteQuestion(bankId, questionId);
      sendJson(res, 200, { ok: true, deletedId: questionId, summary, progress });
      return true;
    }

    const bankMatch = pathname.match(/^\/api\/banks\/([^/]+)$/);
    if (bankMatch && method === 'GET') {
      const bankId = decodeURIComponent(bankMatch[1]);
      const bank = await getBank(bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${bankId}" not found.` });
        return true;
      }
      const progress = await getProgress(bankId);
      const summary = computeBankStats(bank, progress);
      sendJson(res, 200, { bank, progress, summary });
      return true;
    }

    if (bankMatch && method === 'DELETE') {
      const bankId = decodeURIComponent(bankMatch[1]);
      const deleted = await deleteBank(bankId);
      if (!deleted) {
        sendJson(res, 404, { error: `Bank "${bankId}" not found.` });
        return true;
      }
      const curSettings = await getSettings();
      if (curSettings.lastBankId === bankId) {
        await saveSettings({ lastBankId: '' });
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    const drawMatch = pathname.match(/^\/api\/banks\/([^/]+)\/draw$/);
    if (drawMatch && method === 'POST') {
      const bankId = decodeURIComponent(drawMatch[1]);
      const body = await readJsonBody<DrawOptions>(req);
      const questions = await drawQuestions(bankId, {
        mode: body.mode ?? 'random',
        tags: body.tags,
        types: body.types,
        count: body.count,
      });
      sendJson(res, 200, { questions });
      return true;
    }

    // =========================================================================
    // Progress & Override
    // =========================================================================
    const ansMatch = pathname.match(/^\/api\/progress\/([^/]+)\/answer$/);
    if (ansMatch && method === 'POST') {
      const bankId = decodeURIComponent(ansMatch[1]);
      const body = await readJsonBody<{
        questionId: string;
        answer?: string | string[];
        isCorrect?: boolean;
        selfGrade?: 'know' | 'fuzzy' | 'forgot';
        mode?: string;
      }>(req);
      const result = await recordAnswer(bankId, body.questionId, {
        answer: body.answer,
        isCorrect: body.isCorrect,
        selfGrade: body.selfGrade,
        mode: body.mode,
      });
      sendJson(res, 200, result);
      return true;
    }

    const overrideMatch = pathname.match(/^\/api\/progress\/([^/]+)\/override$/);
    if (overrideMatch && method === 'POST') {
      const bankId = decodeURIComponent(overrideMatch[1]);
      const body = await readJsonBody<{ questionId: string; isCorrect: boolean }>(req);
      const result = await overrideAnswerResult(bankId, body.questionId, Boolean(body.isCorrect));
      sendJson(res, 200, result);
      return true;
    }

    const progPatchMatch = pathname.match(/^\/api\/progress\/([^/]+)\/([^/]+)$/);
    if (progPatchMatch && method === 'PATCH') {
      const bankId = decodeURIComponent(progPatchMatch[1]);
      const questionId = decodeURIComponent(progPatchMatch[2]);
      const body = await readJsonBody<
        Partial<Pick<QuestionProgress, 'marked' | 'inWrongBook' | 'aiExplanation' | 'userNote'>>
      >(req);
      const updated = await updateQuestionProgress(bankId, questionId, body);
      sendJson(res, 200, { progress: updated });
      return true;
    }

    const progResetMatch = pathname.match(/^\/api\/progress\/([^/]+)$/);
    if (progResetMatch && method === 'DELETE') {
      const bankId = decodeURIComponent(progResetMatch[1]);
      await resetProgress(bankId);
      sendJson(res, 200, { ok: true });
      return true;
    }

    // =========================================================================
    // Progress Snapshot Export & Merge
    // =========================================================================
    if (pathname === '/api/progress-snapshot' && method === 'GET') {
      const bankId = url.searchParams.get('bankId') ?? undefined;
      const snapshot = await exportProgressSnapshot(bankId);
      sendJson(res, 200, snapshot);
      return true;
    }

    if (pathname === '/api/progress-snapshot/merge' && method === 'POST') {
      const body = await readJsonBody(req);
      const stats = await mergeProgressSnapshot(body);
      sendJson(res, 200, stats);
      return true;
    }

    // =========================================================================
    // Settings & AI
    // =========================================================================
    if (pathname === '/api/settings' && method === 'GET') {
      const settings = await getSettings();
      sendJson(res, 200, { settings });
      return true;
    }
    if (pathname === '/api/settings' && method === 'PUT') {
      const body = await readJsonBody(req);
      const settings = await saveSettings(body);
      sendJson(res, 200, { settings });
      return true;
    }

    if (pathname === '/api/ai/test' && method === 'POST') {
      const body = await readJsonBody<{ baseUrl?: string; apiKey?: string; model?: string }>(req);
      const current = await getSettings();
      const baseUrl = (body.baseUrl ?? current.ai.baseUrl).replace(/\/+$/, '');
      const apiKey = body.apiKey ?? current.ai.apiKey;
      const model = body.model ?? current.ai.model;

      if (!apiKey) {
        sendJson(res, 400, { ok: false, error: '请先填写 API Key' });
        return true;
      }

      const upstream = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: model || 'gpt-4o-mini',
          max_tokens: 16,
          messages: [{ role: 'user', content: '回复 OK' }],
        }),
      });
      if (!upstream.ok) {
        const text = await upstream.text().catch(() => '');
        sendJson(res, 200, {
          ok: false,
          error: `连接失败 (${upstream.status}): ${text.slice(0, 200) || upstream.statusText}`,
        });
        return true;
      }
      sendJson(res, 200, { ok: true, message: `连接成功 (${model})` });
      return true;
    }

    if (pathname === '/api/ai/explain' && method === 'POST') {
      const body = await readJsonBody<{ bankId: string; questionId: string }>(req);
      const bank = await getBank(body.bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${body.bankId}" not found.` });
        return true;
      }
      const question = bank.questions.find((q) => q.id === body.questionId);
      if (!question) {
        sendJson(res, 404, { error: `Question "${body.questionId}" not found.` });
        return true;
      }
      const progress = await getProgress(body.bankId);
      const prompt = buildExplainPrompt(question, progress.records[question.id]);
      await streamOpenAiCompletion(prompt, res, async (fullText) => {
        await updateQuestionProgress(body.bankId, body.questionId, { aiExplanation: fullText });
      });
      return true;
    }

    if (pathname === '/api/ai/grade-short' && method === 'POST') {
      const body = await readJsonBody<{ bankId: string; questionId: string; userAnswer: string }>(req);
      const bank = await getBank(body.bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${body.bankId}" not found.` });
        return true;
      }
      const question = bank.questions.find((q) => q.id === body.questionId);
      if (!question) {
        sendJson(res, 404, { error: `Question "${body.questionId}" not found.` });
        return true;
      }
      const prompt = buildShortAnswerGradePrompt(question, body.userAnswer ?? '');
      await streamOpenAiCompletion(prompt, res);
      return true;
    }

    if (pathname === '/api/ai/diagnose' && method === 'POST') {
      const body = await readJsonBody<{ bankId: string; tags?: string[]; limit?: number }>(req);
      const bank = await getBank(body.bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${body.bankId}" not found.` });
        return true;
      }
      const progress = await getProgress(body.bankId);
      const tagSet = body.tags && body.tags.length > 0 ? new Set(body.tags) : null;
      const wrongItems = bank.questions
        .filter((q) => {
          const rec = progress.records[q.id];
          if (!rec?.inWrongBook) return false;
          if (tagSet && !q.tags.some((t) => tagSet.has(t))) return false;
          return true;
        })
        .map((q) => ({ question: q, progress: progress.records[q.id] }))
        .sort((a, b) => b.progress.wrongCount - a.progress.wrongCount)
        .slice(0, body.limit ?? 35);

      if (wrongItems.length === 0) {
        sendJson(res, 400, { error: '当前筛选范围内暂无错题可供诊断。' });
        return true;
      }
      const prompt = buildDiagnosisPrompt(bank.title, wrongItems);
      await streamOpenAiCompletion(prompt, res);
      return true;
    }

    // =========================================================================
    // Prompts
    // =========================================================================
    const promptExplainMatch = pathname.match(/^\/api\/prompts\/explain\/([^/]+)\/([^/]+)$/);
    if (promptExplainMatch && method === 'GET') {
      const bankId = decodeURIComponent(promptExplainMatch[1]);
      const questionId = decodeURIComponent(promptExplainMatch[2]);
      const bank = await getBank(bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${bankId}" not found.` });
        return true;
      }
      const question = bank.questions.find((q) => q.id === questionId);
      if (!question) {
        sendJson(res, 404, { error: `Question "${questionId}" not found.` });
        return true;
      }
      const progress = await getProgress(bankId);
      sendJson(res, 200, { prompt: buildExplainPrompt(question, progress.records[questionId]) });
      return true;
    }

    const promptGradeMatch = pathname.match(/^\/api\/prompts\/grade-short\/([^/]+)\/([^/]+)$/);
    if (promptGradeMatch && method === 'GET') {
      const bankId = decodeURIComponent(promptGradeMatch[1]);
      const questionId = decodeURIComponent(promptGradeMatch[2]);
      const userAnswer = url.searchParams.get('answer') ?? '';
      const bank = await getBank(bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${bankId}" not found.` });
        return true;
      }
      const question = bank.questions.find((q) => q.id === questionId);
      if (!question) {
        sendJson(res, 404, { error: `Question "${questionId}" not found.` });
        return true;
      }
      sendJson(res, 200, { prompt: buildShortAnswerGradePrompt(question, userAnswer) });
      return true;
    }

    const promptDiagMatch = pathname.match(/^\/api\/prompts\/diagnose\/([^/]+)$/);
    if (promptDiagMatch && method === 'GET') {
      const bankId = decodeURIComponent(promptDiagMatch[1]);
      const tagFilter = url.searchParams.get('tag');
      const limit = Number(url.searchParams.get('limit') ?? '40') || 40;
      const bank = await getBank(bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${bankId}" not found.` });
        return true;
      }
      const progress = await getProgress(bankId);
      const wrongItems = bank.questions
        .filter((q) => {
          const rec = progress.records[q.id];
          if (!rec?.inWrongBook) return false;
          if (tagFilter && !q.tags.includes(tagFilter)) return false;
          return true;
        })
        .map((q) => ({ question: q, progress: progress.records[q.id] }))
        .sort((a, b) => b.progress.wrongCount - a.progress.wrongCount)
        .slice(0, limit);

      sendJson(res, 200, {
        wrongCount: wrongItems.length,
        prompt: wrongItems.length > 0 ? buildDiagnosisPrompt(bank.title, wrongItems) : '',
      });
      return true;
    }

    if (pathname === '/api/prompts/cleaning-schema' && method === 'GET') {
      const modeParam = url.searchParams.get('mode');
      const fileName = url.searchParams.get('fileName') ?? undefined;
      const splitModeParam = url.searchParams.get('splitMode');
      const batchSizeParam = Number(url.searchParams.get('batchSize') ?? '');
      const partCountParam = Number(url.searchParams.get('partCount') ?? '');
      const mode =
        modeParam === 'annotated_docx' ||
        modeParam === 'pdf_slice' ||
        modeParam === 'text_chunk' ||
        modeParam === 'general'
          ? modeParam
          : 'general';
      const splitMode: SplitStrategy | undefined =
        splitModeParam === 'single' || splitModeParam === 'by_size' || splitModeParam === 'by_parts'
          ? splitModeParam
          : undefined;
      const detectedFigureCountParam = Number(url.searchParams.get('detectedFigureCount') ?? '');
      const annotateFiguresParam = url.searchParams.get('annotateFigures');
      sendJson(res, 200, {
        prompt: buildBankCleaningPrompt({
          mode,
          fileName,
          splitMode,
          batchSize: Number.isFinite(batchSizeParam) && batchSizeParam > 0 ? batchSizeParam : undefined,
          partCount: Number.isFinite(partCountParam) && partCountParam > 0 ? partCountParam : undefined,
          hasSeparateAnswers: url.searchParams.get('hasSeparateAnswers') === '1',
          isCombinedPdf: url.searchParams.get('isCombinedPdf') === '1',
          answerFileName: url.searchParams.get('answerFileName') ?? undefined,
          batchLabel: url.searchParams.get('batchLabel') ?? undefined,
          questionPageRange: url.searchParams.get('questionPageRange') ?? undefined,
          answerPageRange: url.searchParams.get('answerPageRange') ?? undefined,
          detectedFigureCount:
            Number.isFinite(detectedFigureCountParam) && detectedFigureCountParam >= 0
              ? Math.floor(detectedFigureCountParam)
              : undefined,
          annotateFigures: annotateFiguresParam === '0' ? false : true,
        }),
      });
      return true;
    }

    if (pathname === '/api/prompts/backfill-answers' && method === 'POST') {
      const body = await readJsonBody<{
        bankId?: string;
        questionIds?: string[];
        answerFileName?: string;
      }>(req);
      if (!body.bankId) {
        sendJson(res, 400, { error: '缺少 bankId 参数。' });
        return true;
      }
      const bank = await getBank(body.bankId);
      if (!bank) {
        sendJson(res, 404, { error: `Bank "${body.bankId}" not found.` });
        return true;
      }
      const idSet =
        Array.isArray(body.questionIds) && body.questionIds.length > 0
          ? new Set(body.questionIds)
          : null;
      const targetQuestions = idSet
        ? bank.questions.filter((q) => idSet.has(q.id))
        : bank.questions;
      if (targetQuestions.length === 0) {
        sendJson(res, 400, { error: '当前筛选范围内没有可匹配的题目。' });
        return true;
      }
      const prompt = buildAnswerBackfillPrompt({
        bankTitle: bank.title,
        questions: targetQuestions,
        answerFileName: body.answerFileName,
      });
      sendJson(res, 200, { prompt, count: targetQuestions.length });
      return true;
    }

    // ------------------------------------------------------------------
    // Version & Auto-Update Routes
    // ------------------------------------------------------------------
    if (pathname === '/api/update/info' && method === 'GET') {
      sendJson(res, 200, detectRuntimeInfo());
      return true;
    }

    if (pathname === '/api/update/check' && method === 'POST') {
      const body = await readJsonBody<{
        source?: UpdateSource;
        customProxyUrl?: string;
      }>(req);
      const source =
        body.source === 'worker' || body.source === 'github' || body.source === 'mirror'
          ? body.source
          : undefined;
      const result = await checkForUpdatesServer({
        source,
        ...(typeof body.customProxyUrl === 'string' ? { customProxyUrl: body.customProxyUrl } : {}),
      });
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === '/api/update/apply' && method === 'POST') {
      const body = await readJsonBody<{
        tag?: string;
        source?: UpdateSource;
        customProxyUrl?: string;
      }>(req);
      const source =
        body.source === 'worker' || body.source === 'github' || body.source === 'mirror'
          ? body.source
          : undefined;
      const staged = await downloadAndStageOnlineUpdate({
        ...(typeof body.tag === 'string' ? { tag: body.tag } : {}),
        source,
        ...(typeof body.customProxyUrl === 'string' ? { customProxyUrl: body.customProxyUrl } : {}),
      });
      const { launcherManaged } = triggerRestartForUpdate();
      sendJson(res, 200, {
        ok: true,
        targetVersion: staged.targetVersion,
        restarting: true,
        launcherManaged,
      });
      return true;
    }

    if (pathname === '/api/update/apply-local' && method === 'POST') {
      const info = detectRuntimeInfo();
      if (!info.canSelfUpdate) {
        sendJson(res, 400, {
          error: '当前为源码运行模式，不支持导入更新包原地升级，请使用 git pull 更新。',
        });
        return true;
      }
      const body = await readJsonBody<{ base64?: string }>(req);
      if (typeof body.base64 !== 'string' || !body.base64.trim()) {
        sendJson(res, 400, { error: '缺少更新包文件内容（base64）。' });
        return true;
      }
      const cleanBase64 = body.base64.replace(/^data:[^;]+;base64,/, '').trim();
      const buf = Buffer.from(cleanBase64, 'base64');
      if (buf.byteLength === 0 || buf.byteLength > MAX_UPDATE_ZIP_BYTES) {
        sendJson(res, 400, { error: '更新包为空或超过 50 MB 安全限制。' });
        return true;
      }
      const staged = await stageUpdateZipBuffer(buf);
      const { launcherManaged } = triggerRestartForUpdate();
      sendJson(res, 200, {
        ok: true,
        targetVersion: staged.targetVersion,
        restarting: true,
        launcherManaged,
      });
      return true;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
    return true;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 400, { error: message });
    return true;
  }
}
