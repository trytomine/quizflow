import type {
  AnswerPatchItem,
  AppSettings,
  BackfillAnswersResult,
  BankProgress,
  BankSummary,
  DocxImageInfo,
  DocxParagraph,
  DocxSessionSummary,
  DrawOptions,
  ImportAuditResult,
  PdfChapterSpan,
  PdfDetectedFigure,
  PdfNormalizedRect,
  ProgressMergeStats,
  ProgressSnapshot,
  Question,
  QuestionBank,
  QuestionProgress,
  QuestionSourceContext,
  SelfGrade,
  SplitStrategy,
  SubmitAnswerResult,
} from '../shared/types';
import * as localBackend from './storage/localBackend';

export const IS_STATIC_MODE = import.meta.env.VITE_QUIZFLOW_MODE === 'static';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `请求失败 (${res.status})`);
  }
  return data as T;
}

export function getAssetUrl(bankId: string, imgIdOrFilename: string): string {
  if (IS_STATIC_MODE) {
    return localBackend.getLocalAssetUrl(bankId, imgIdOrFilename);
  }
  return `/api/assets/${encodeURIComponent(bankId)}/${encodeURIComponent(imgIdOrFilename)}`;
}

export function getExportBankZipUrl(bankId: string): string {
  return `/api/banks/${encodeURIComponent(bankId)}/export-zip`;
}

export async function exportBankZipApi(bankId: string, title?: string): Promise<void> {
  if (IS_STATIC_MODE) {
    await localBackend.exportBankZipLocal(bankId);
    return;
  }
  const a = document.createElement('a');
  a.href = getExportBankZipUrl(bankId);
  a.download = `${title || bankId}.quizflow.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export async function fetchBanks(): Promise<BankSummary[]> {
  if (IS_STATIC_MODE) return localBackend.listBanksLocal();
  const data = await requestJson<{ banks: BankSummary[] }>('/api/banks');
  return data.banks;
}

export async function fetchBankDetail(bankId: string): Promise<{
  bank: QuestionBank;
  progress: BankProgress;
  summary: BankSummary;
}> {
  if (IS_STATIC_MODE) return localBackend.fetchBankDetailLocal(bankId);
  return requestJson(`/api/banks/${encodeURIComponent(bankId)}`);
}

export async function createBankApi(payload: {
  title: string;
  description?: string;
}): Promise<{ bank: QuestionBank; summary: BankSummary }> {
  if (IS_STATIC_MODE) return localBackend.createBankLocal(payload);
  return requestJson('/api/banks', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function importBankJson(payload: unknown): Promise<QuestionBank> {
  if (IS_STATIC_MODE) return localBackend.importBankJsonLocal(payload);
  const data = await requestJson<{ bank: QuestionBank }>('/api/banks/import', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return data.bank;
}

export async function importBankZipApi(
  base64: string,
  mode: 'replace' | 'append' = 'replace',
  targetBankId?: string,
): Promise<QuestionBank> {
  if (IS_STATIC_MODE) {
    return localBackend.importBankZipLocal(base64, mode, targetBankId);
  }
  const data = await requestJson<{ bank: QuestionBank }>('/api/banks/import-zip', {
    method: 'POST',
    body: JSON.stringify({
      base64,
      mode,
      ...(targetBankId ? { targetBankId } : {}),
    }),
  });
  return data.bank;
}

export async function deleteBankApi(bankId: string): Promise<void> {
  if (IS_STATIC_MODE) {
    await localBackend.deleteBankLocal(bankId);
    return;
  }
  await requestJson(`/api/banks/${encodeURIComponent(bankId)}`, { method: 'DELETE' });
}

export async function drawBankQuestions(bankId: string, opts: DrawOptions): Promise<Question[]> {
  if (IS_STATIC_MODE) return localBackend.drawBankQuestionsLocal(bankId, opts);
  const data = await requestJson<{ questions: Question[] }>(
    `/api/banks/${encodeURIComponent(bankId)}/draw`,
    {
      method: 'POST',
      body: JSON.stringify(opts),
    },
  );
  return data.questions;
}

export type CreateQuestionPayload = Pick<Question, 'type' | 'stem' | 'answer'> &
  Partial<
    Pick<
      Question,
      'options' | 'answerSource' | 'keyPoints' | 'tags' | 'explanation' | 'source'
    >
  >;

export async function createQuestionApi(
  bankId: string,
  payload: CreateQuestionPayload,
): Promise<{ question: Question; summary: BankSummary }> {
  if (IS_STATIC_MODE) return localBackend.createQuestionLocal(bankId, payload);
  return requestJson(`/api/banks/${encodeURIComponent(bankId)}/questions`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateQuestionApi(
  bankId: string,
  questionId: string,
  patch: Partial<
    Pick<
      Question,
      'type' | 'stem' | 'options' | 'answer' | 'answerSource' | 'keyPoints' | 'tags' | 'explanation' | 'source'
    >
  >,
): Promise<{ question: Question; summary: BankSummary }> {
  if (IS_STATIC_MODE) return localBackend.updateQuestionLocal(bankId, questionId, patch);
  return requestJson(
    `/api/banks/${encodeURIComponent(bankId)}/questions/${encodeURIComponent(questionId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
}

export async function deleteQuestionApi(
  bankId: string,
  questionId: string,
): Promise<{ ok: boolean; deletedId: string; summary: BankSummary; progress: BankProgress }> {
  if (IS_STATIC_MODE) return localBackend.deleteQuestionLocal(bankId, questionId);
  return requestJson(
    `/api/banks/${encodeURIComponent(bankId)}/questions/${encodeURIComponent(questionId)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function fetchQuestionSourceContextApi(
  bankId: string,
  questionId: string,
): Promise<QuestionSourceContext> {
  if (IS_STATIC_MODE) return localBackend.getQuestionSourceContextLocal(bankId, questionId);
  return requestJson(
    `/api/banks/${encodeURIComponent(bankId)}/source-context/${encodeURIComponent(questionId)}`,
  );
}

export async function uploadBankAssetApi(
  bankId: string,
  dataUrl: string,
  preferredId?: string,
): Promise<{ id: string; filename: string; url: string }> {
  if (IS_STATIC_MODE) return localBackend.uploadBankAssetLocal(bankId, dataUrl, preferredId);
  return requestJson(`/api/assets/${encodeURIComponent(bankId)}/upload`, {
    method: 'POST',
    body: JSON.stringify({ dataUrl, preferredId }),
  });
}

export async function submitAnswerApi(
  bankId: string,
  payload: {
    questionId: string;
    answer?: string | string[];
    isCorrect?: boolean;
    selfGrade?: SelfGrade;
    mode?: string;
  },
): Promise<SubmitAnswerResult> {
  if (IS_STATIC_MODE) return localBackend.submitAnswerLocal(bankId, payload);
  return requestJson(`/api/progress/${encodeURIComponent(bankId)}/answer`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function overrideAnswerApi(
  bankId: string,
  questionId: string,
  isCorrect: boolean,
): Promise<{ progress: QuestionProgress; isCorrect: boolean }> {
  if (IS_STATIC_MODE) return localBackend.overrideAnswerLocal(bankId, questionId, isCorrect);
  return requestJson(`/api/progress/${encodeURIComponent(bankId)}/override`, {
    method: 'POST',
    body: JSON.stringify({ questionId, isCorrect }),
  });
}

export async function patchQuestionProgressApi(
  bankId: string,
  questionId: string,
  patch: Partial<Pick<QuestionProgress, 'marked' | 'inWrongBook' | 'aiExplanation' | 'userNote'>>,
): Promise<QuestionProgress> {
  if (IS_STATIC_MODE) return localBackend.patchQuestionProgressLocal(bankId, questionId, patch);
  const data = await requestJson<{ progress: QuestionProgress }>(
    `/api/progress/${encodeURIComponent(bankId)}/${encodeURIComponent(questionId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
  return data.progress;
}

export async function resetBankProgressApi(bankId: string): Promise<void> {
  if (IS_STATIC_MODE) {
    await localBackend.resetBankProgressLocal(bankId);
    return;
  }
  await requestJson(`/api/progress/${encodeURIComponent(bankId)}`, { method: 'DELETE' });
}

export async function exportProgressSnapshotApi(bankId?: string): Promise<ProgressSnapshot> {
  if (IS_STATIC_MODE) return localBackend.exportProgressSnapshotLocal(bankId);
  const qs = bankId ? `?bankId=${encodeURIComponent(bankId)}` : '';
  return requestJson<ProgressSnapshot>(`/api/progress-snapshot${qs}`);
}

export async function mergeProgressSnapshotApi(snapshot: unknown): Promise<ProgressMergeStats> {
  if (IS_STATIC_MODE) return localBackend.mergeProgressSnapshotLocal(snapshot);
  return requestJson<ProgressMergeStats>('/api/progress-snapshot/merge', {
    method: 'POST',
    body: JSON.stringify(snapshot),
  });
}

export async function fetchSettings(): Promise<AppSettings> {
  if (IS_STATIC_MODE) return localBackend.getSettingsLocal();
  const data = await requestJson<{ settings: AppSettings }>('/api/settings');
  return data.settings;
}

export async function updateSettingsApi(patch: Partial<AppSettings>): Promise<AppSettings> {
  if (IS_STATIC_MODE) return localBackend.saveSettingsLocal(patch);
  const data = await requestJson<{ settings: AppSettings }>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return data.settings;
}

export async function testAiConnectionApi(payload: {
  baseUrl: string;
  apiKey: string;
  model: string;
}): Promise<{ ok: boolean; message?: string; error?: string }> {
  if (IS_STATIC_MODE) return localBackend.testAiConnectionLocal(payload);
  return requestJson('/api/ai/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function fetchExplainPromptApi(bankId: string, questionId: string): Promise<string> {
  if (IS_STATIC_MODE) return localBackend.getExplainPromptLocal(bankId, questionId);
  const data = await requestJson<{ prompt: string }>(
    `/api/prompts/explain/${encodeURIComponent(bankId)}/${encodeURIComponent(questionId)}`,
  );
  return data.prompt;
}

export async function fetchShortGradePromptApi(
  bankId: string,
  questionId: string,
  userAnswer: string,
): Promise<string> {
  if (IS_STATIC_MODE) return localBackend.getShortGradePromptLocal(bankId, questionId, userAnswer);
  const qs = `?answer=${encodeURIComponent(userAnswer)}`;
  const data = await requestJson<{ prompt: string }>(
    `/api/prompts/grade-short/${encodeURIComponent(bankId)}/${encodeURIComponent(questionId)}${qs}`,
  );
  return data.prompt;
}

export async function fetchDiagnosePromptApi(
  bankId: string,
  tag?: string,
): Promise<{ prompt: string; wrongCount: number }> {
  if (IS_STATIC_MODE) return localBackend.getDiagnosePromptLocal(bankId, tag);
  const qs = tag ? `?tag=${encodeURIComponent(tag)}` : '';
  return requestJson(`/api/prompts/diagnose/${encodeURIComponent(bankId)}${qs}`);
}

export async function fetchCleaningSchemaPromptApi(opts?: {
  mode?: 'annotated_docx' | 'pdf_slice' | 'general';
  fileName?: string;
  splitMode?: SplitStrategy;
  batchSize?: number;
  partCount?: number;
  hasSeparateAnswers?: boolean;
  isCombinedPdf?: boolean;
  answerFileName?: string;
  batchLabel?: string;
  questionPageRange?: string;
  answerPageRange?: string;
  detectedFigureCount?: number;
  annotateFigures?: boolean;
}): Promise<string> {
  if (IS_STATIC_MODE) return localBackend.getCleaningSchemaPromptLocal(opts);
  const params = new URLSearchParams();
  if (opts?.mode) params.set('mode', opts.mode);
  if (opts?.fileName) params.set('fileName', opts.fileName);
  if (opts?.splitMode) params.set('splitMode', opts.splitMode);
  if (opts?.batchSize) params.set('batchSize', String(opts.batchSize));
  if (opts?.partCount) params.set('partCount', String(opts.partCount));
  if (opts?.hasSeparateAnswers) params.set('hasSeparateAnswers', '1');
  if (opts?.isCombinedPdf) params.set('isCombinedPdf', '1');
  if (opts?.answerFileName) params.set('answerFileName', opts.answerFileName);
  if (opts?.batchLabel) params.set('batchLabel', opts.batchLabel);
  if (opts?.questionPageRange) params.set('questionPageRange', opts.questionPageRange);
  if (opts?.answerPageRange) params.set('answerPageRange', opts.answerPageRange);
  if (typeof opts?.detectedFigureCount === 'number') {
    params.set('detectedFigureCount', String(opts.detectedFigureCount));
  }
  if (opts?.annotateFigures === false) params.set('annotateFigures', '0');
  const qs = params.toString() ? `?${params.toString()}` : '';
  const data = await requestJson<{ prompt: string }>(`/api/prompts/cleaning-schema${qs}`);
  return data.prompt;
}

export async function fetchAnswerBackfillPromptApi(payload: {
  bankId: string;
  questionIds?: string[];
  answerFileName?: string;
}): Promise<{ prompt: string; count: number }> {
  if (IS_STATIC_MODE) return localBackend.getAnswerBackfillPromptLocal(payload);
  return requestJson('/api/prompts/backfill-answers', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function backfillBankAnswersApi(
  bankId: string,
  answers: AnswerPatchItem[],
): Promise<BackfillAnswersResult> {
  if (IS_STATIC_MODE) return localBackend.backfillBankAnswersLocal(bankId, answers);
  return requestJson(`/api/banks/${encodeURIComponent(bankId)}/backfill-answers`, {
    method: 'POST',
    body: JSON.stringify({ answers }),
  });
}

export async function validateImportQuestionsApi(
  questions: unknown[],
  bankId?: string,
): Promise<{ questions: Question[] }> {
  if (IS_STATIC_MODE) return localBackend.validateImportQuestionsLocal(questions, bankId);
  return requestJson('/api/import/validate', {
    method: 'POST',
    body: JSON.stringify({ questions, bankId }),
  });
}

export async function rechunkImportSessionApi(
  sessionId: string,
  opts: { strategy: SplitStrategy; batchSize?: number; partCount?: number },
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持 Word/PDF 拆解，请在电脑端导出 .zip 分享包后导入。');
  const data = await requestJson<{ session: DocxSessionSummary }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/rechunk`,
    {
      method: 'POST',
      body: JSON.stringify(opts),
    },
  );
  return data.session;
}

// ============================================================================
// Import Workbench (.docx / .pdf staging — Desktop Server Mode Only)
// ============================================================================

export async function uploadDocxForImportApi(
  fileName: string,
  base64: string,
  signal?: AbortSignal,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持 Word 解析，请在电脑端导出 .zip 分享包后导入。');
  const data = await requestJson<{ session: DocxSessionSummary }>('/api/import/docx', {
    method: 'POST',
    body: JSON.stringify({ fileName, base64 }),
    signal,
  });
  return data.session;
}

export async function uploadDocxFilesForImportApi(
  files: Array<{ fileName: string; base64: string }>,
  signal?: AbortSignal,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持 Word 解析，请在电脑端导出 .zip 分享包后导入。');
  const data = await requestJson<{ session: DocxSessionSummary }>('/api/import/docx', {
    method: 'POST',
    body: JSON.stringify({ files }),
    signal,
  });
  return data.session;
}

export async function uploadPdfForImportApi(
  fileName: string,
  base64: string,
  chapters?: PdfChapterSpan[],
  signal?: AbortSignal,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持 PDF 切片，请在电脑端导出 .zip 分享包后导入。');
  const data = await requestJson<{ session: DocxSessionSummary }>('/api/import/pdf', {
    method: 'POST',
    body: JSON.stringify({ fileName, base64, chapters }),
    signal,
  });
  return data.session;
}

export async function uploadPdfFilesForImportApi(
  files: Array<{
    fileName: string;
    base64: string;
    chapters?: PdfChapterSpan[];
    figures?: PdfDetectedFigure[];
  }>,
  signal?: AbortSignal,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持 PDF 切片，请在电脑端导出 .zip 分享包后导入。');
  const data = await requestJson<{ session: DocxSessionSummary }>('/api/import/pdf', {
    method: 'POST',
    body: JSON.stringify({ files }),
    signal,
  });
  return data.session;
}

export async function appendImportSessionFilesApi(
  sessionId: string,
  files: Array<{
    fileName: string;
    base64: string;
    chapters?: PdfChapterSpan[];
    figures?: PdfDetectedFigure[];
  }>,
  signal?: AbortSignal,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  const data = await requestJson<{ session: DocxSessionSummary }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/files`,
    {
      method: 'POST',
      body: JSON.stringify({ files }),
      signal,
    },
  );
  return data.session;
}

export async function removeImportSessionFileApi(
  sessionId: string,
  fileId: string,
): Promise<{ session: DocxSessionSummary | null; empty: boolean }> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  return requestJson(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function reorderImportSessionFilesApi(
  sessionId: string,
  fileIds: string[],
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  const data = await requestJson<{ session: DocxSessionSummary }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/files/reorder`,
    {
      method: 'PUT',
      body: JSON.stringify({ fileIds }),
    },
  );
  return data.session;
}

export function getAnnotatedBundleZipUrl(sessionId: string): string {
  return `/api/import/sessions/${encodeURIComponent(sessionId)}/annotated-bundle.zip`;
}

export async function attachAnswerFileToSessionApi(
  sessionId: string,
  fileName: string,
  base64: string,
  chapters?: PdfChapterSpan[],
  signal?: AbortSignal,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  const data = await requestJson<{ session: DocxSessionSummary }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/attach-answer`,
    {
      method: 'POST',
      body: JSON.stringify({ fileName, base64, chapters }),
      signal,
    },
  );
  return data.session;
}

export async function attachAnswerFilesToSessionApi(
  sessionId: string,
  files: Array<{ fileName: string; base64: string; chapters?: PdfChapterSpan[] }>,
  mode: 'append' | 'replace' = 'append',
  signal?: AbortSignal,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  const data = await requestJson<{ session: DocxSessionSummary }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/attach-answer`,
    {
      method: 'POST',
      body: JSON.stringify({ files, mode }),
      signal,
    },
  );
  return data.session;
}

export async function removeAnswerFileFromSessionApi(
  sessionId: string,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  const data = await requestJson<{ session: DocxSessionSummary }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/attach-answer`,
    {
      method: 'DELETE',
    },
  );
  return data.session;
}

export async function removeAnswerFileItemFromSessionApi(
  sessionId: string,
  fileId: string,
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  const data = await requestJson<{ session: DocxSessionSummary }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/attach-answer/${encodeURIComponent(fileId)}`,
    {
      method: 'DELETE',
    },
  );
  return data.session;
}

export async function reorderAnswerFilesInSessionApi(
  sessionId: string,
  fileIds: string[],
): Promise<DocxSessionSummary> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  const data = await requestJson<{ session: DocxSessionSummary }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/attach-answer/reorder`,
    {
      method: 'PUT',
      body: JSON.stringify({ fileIds }),
    },
  );
  return data.session;
}

export function getPdfSliceDownloadUrl(
  sessionId: string,
  opts: {
    kind: 'combined' | 'question' | 'answer';
    qStart?: number;
    qEnd?: number;
    aStart?: number;
    aEnd?: number;
    label?: string;
    annotate?: boolean;
  },
): string {
  const params = new URLSearchParams();
  params.set('kind', opts.kind);
  if (opts.qStart) params.set('qStart', String(opts.qStart));
  if (opts.qEnd) params.set('qEnd', String(opts.qEnd));
  if (opts.aStart) params.set('aStart', String(opts.aStart));
  if (opts.aEnd) params.set('aEnd', String(opts.aEnd));
  if (opts.label) params.set('label', opts.label);
  if (opts.annotate === false) params.set('annotate', '0');
  return `/api/import/sessions/${encodeURIComponent(sessionId)}/pdf-slice?${params.toString()}`;
}

export async function deleteImportSessionApi(sessionId: string): Promise<void> {
  if (IS_STATIC_MODE) return;
  await requestJson(`/api/import/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

export async function uploadImportSessionImageApi(
  sessionId: string,
  dataUrl: string,
  meta?: {
    preferredId?: string;
    sourcePage?: number;
    cropRect?: PdfNormalizedRect;
    autoSource?: 'figure' | 'ai_crop';
    figureId?: string;
  },
): Promise<DocxImageInfo> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  const data = await requestJson<{ image: DocxImageInfo }>(
    `/api/import/sessions/${encodeURIComponent(sessionId)}/upload-image`,
    {
      method: 'POST',
      body: JSON.stringify({ dataUrl, ...(meta ?? {}) }),
    },
  );
  return data.image;
}

export async function analyzeImportSessionQuestionsApi(
  sessionId: string,
  questions: unknown[],
  bankId?: string,
): Promise<{
  questions: Question[];
  audit: ImportAuditResult;
  paragraphs: DocxParagraph[];
  sessionImages: DocxImageInfo[];
}> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  return requestJson(`/api/import/sessions/${encodeURIComponent(sessionId)}/analyze`, {
    method: 'POST',
    body: JSON.stringify({ questions, bankId }),
  });
}

export async function cleanImportChunkWithAiApi(
  sessionId: string,
  chunkIndex: number,
): Promise<{ chunkIndex: number; questions: unknown[]; title?: string }> {
  if (IS_STATIC_MODE) throw new Error('便携网页版不支持文档解析。');
  return requestJson(`/api/import/sessions/${encodeURIComponent(sessionId)}/clean-chunk`, {
    method: 'POST',
    body: JSON.stringify({ chunkIndex }),
  });
}

export async function commitImportApi(payload: {
  id?: string;
  title: string;
  description?: string;
  mode: 'replace' | 'append';
  sessionId?: string;
  questions: unknown[];
}): Promise<QuestionBank> {
  if (IS_STATIC_MODE) return localBackend.commitImportLocal(payload);
  const data = await requestJson<{ bank: QuestionBank }>('/api/import/commit', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return data.bank;
}

// ============================================================================
// Streaming AI Helpers
// ============================================================================

async function streamTextEndpoint(
  url: string,
  body: unknown,
  onChunk: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error((errData as { error?: string }).error || `AI 请求失败 (${res.status})`);
  }
  if (!res.body) {
    throw new Error('响应流不可用');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let full = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    full += decoder.decode(value, { stream: true });
    onChunk(full);
  }
  return full;
}

export async function streamAiExplain(
  bankId: string,
  questionId: string,
  onChunk: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (IS_STATIC_MODE) {
    return localBackend.streamAiExplainLocal(bankId, questionId, onChunk, signal);
  }
  return streamTextEndpoint('/api/ai/explain', { bankId, questionId }, onChunk, signal);
}

export async function streamAiShortGrade(
  bankId: string,
  questionId: string,
  userAnswer: string,
  onChunk: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (IS_STATIC_MODE) {
    return localBackend.streamAiShortGradeLocal(bankId, questionId, userAnswer, onChunk, signal);
  }
  return streamTextEndpoint(
    '/api/ai/grade-short',
    { bankId, questionId, userAnswer },
    onChunk,
    signal,
  );
}

export async function streamAiDiagnose(
  bankId: string,
  tags: string[] | undefined,
  onChunk: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (IS_STATIC_MODE) {
    return localBackend.streamAiDiagnoseLocal(bankId, tags, onChunk, signal);
  }
  return streamTextEndpoint('/api/ai/diagnose', { bankId, tags }, onChunk, signal);
}
