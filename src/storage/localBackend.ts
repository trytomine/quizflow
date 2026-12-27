import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type {
  AnswerPatchItem,
  AppSettings,
  BackfillAnswersResult,
  BankProgress,
  BankSourceIndex,
  BankSummary,
  DrawOptions,
  ProgressMergeStats,
  ProgressSnapshot,
  Question,
  QuestionBank,
  QuestionProgress,
  QuestionSource,
  QuestionSourceContext,
  SelfGrade,
  SourceDocumentIndex,
  SplitStrategy,
  SubmitAnswerResult,
} from '../../shared/types';
import {
  ALLOWED_IMAGE_EXTS,
  IMAGE_MIME_BY_EXT,
  allocateNonCollidingAssetNamesFromExisting,
  appendSingleQuestionToBank,
  applyAnswerToProgress,
  applyBackfillAnswersToBank,
  applyOverrideToProgress,
  applyPatchToProgress,
  computeBankStats,
  createEmptyBankObject,
  drawQuestionsFromBank,
  findBestParagraphIndex,
  getFileExtension,
  getFileStem,
  mergeBankForAppend,
  mergeBankProgress,
  mergeSettingsPatch,
  normalizeSettings,
  normalizeSourceDocuments,
  rewriteQuestionImageTokens,
  rewriteTextImageTokens,
  sanitizeAssetId,
  sanitizeBankId,
  validateBank,
  validateProgressSnapshot,
  validateQuestionItem,
  validateQuestionList,
} from '../../shared/engine';
import {
  buildAnswerBackfillPrompt,
  buildBankCleaningPrompt,
  buildDiagnosisPrompt,
  buildExplainPrompt,
  buildShortAnswerGradePrompt,
} from '../../shared/prompts';
import {
  idbDelete,
  idbDeleteByIndex,
  idbGet,
  idbGetAll,
  idbGetAllByIndex,
  idbPut,
  idbPutMany,
  type StoredAssetRecord,
  type StoredKvRecord,
} from './idb';

// ============================================================================
// Synchronous Blob URL Cache for Offline Image Rendering
// ============================================================================

interface BankAssetCache {
  urls: Map<string, string>;
  objectUrls: string[];
}

const assetUrlCache = new Map<string, BankAssetCache>();

function registerAssetUrl(bankId: string, id: string, filename: string, blob: Blob): string {
  let entry = assetUrlCache.get(bankId);
  if (!entry) {
    entry = { urls: new Map(), objectUrls: [] };
    assetUrlCache.set(bankId, entry);
  }
  const url = URL.createObjectURL(blob);
  entry.objectUrls.push(url);
  entry.urls.set(filename, url);
  entry.urls.set(filename.toLowerCase(), url);
  entry.urls.set(id, url);
  entry.urls.set(id.toLowerCase(), url);
  return url;
}

export function revokeBankAssetUrls(bankId: string): void {
  const entry = assetUrlCache.get(bankId);
  if (!entry) return;
  for (const url of entry.objectUrls) {
    URL.revokeObjectURL(url);
  }
  assetUrlCache.delete(bankId);
}

export async function hydrateBankAssetUrls(bankId: string): Promise<void> {
  const safeId = sanitizeBankId(bankId);
  revokeBankAssetUrls(safeId);
  const records = await idbGetAllByIndex<StoredAssetRecord>('assets', 'by_bank', safeId);
  if (records.length === 0) return;
  for (const rec of records) {
    registerAssetUrl(safeId, rec.id, rec.filename, rec.blob);
  }
}

export function getLocalAssetUrl(bankId: string, imgIdOrFilename: string): string {
  const entry = assetUrlCache.get(bankId);
  if (!entry) return '';
  const trimmed = imgIdOrFilename.trim();
  return entry.urls.get(trimmed) ?? entry.urls.get(trimmed.toLowerCase()) ?? '';
}

// ============================================================================
// Binary & Download Helpers (Pure Browser)
// ============================================================================

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function parseDataUrlBrowser(dataUrl: string): { blob: Blob; ext: string; mime: string } {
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
  const mime = IMAGE_MIME_BY_EXT[ext] ?? `image/${mimeSub}`;
  const bytes = base64ToUint8Array(m[2]);
  if (bytes.length === 0) {
    throw new Error('图片内容为空。');
  }
  return { blob: new Blob([bytes as BlobPart], { type: mime }), ext, mime };
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ============================================================================
// Progress & Settings Helpers
// ============================================================================

async function getProgressLocal(bankId: string): Promise<BankProgress> {
  const id = sanitizeBankId(bankId);
  const existing = await idbGet<BankProgress>('progress', id);
  if (existing) return existing;
  return {
    bankId: id,
    updatedAt: new Date().toISOString(),
    records: {},
  };
}

async function saveProgressLocal(progress: BankProgress): Promise<void> {
  const id = sanitizeBankId(progress.bankId);
  await idbPut<BankProgress>('progress', {
    ...progress,
    bankId: id,
    updatedAt: new Date().toISOString(),
  });
}

export async function getSettingsLocal(): Promise<AppSettings> {
  const rec = await idbGet<StoredKvRecord>('kv', 'settings');
  return normalizeSettings((rec?.value as Partial<AppSettings>) ?? null);
}

export async function saveSettingsLocal(patch: Partial<AppSettings>): Promise<AppSettings> {
  const current = await getSettingsLocal();
  const merged = mergeSettingsPatch(current, patch);
  await idbPut<StoredKvRecord>('kv', { key: 'settings', value: merged });
  return merged;
}

// ============================================================================
// Banks & Questions CRUD
// ============================================================================

export async function listBanksLocal(): Promise<BankSummary[]> {
  const banks = await idbGetAll<QuestionBank>('banks');
  const summaries: BankSummary[] = [];
  for (const bank of banks) {
    const progress = await getProgressLocal(bank.id);
    summaries.push(computeBankStats(bank, progress));
  }
  return summaries.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
}

export async function fetchBankDetailLocal(bankId: string): Promise<{
  bank: QuestionBank;
  progress: BankProgress;
  summary: BankSummary;
}> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const [progress] = await Promise.all([getProgressLocal(id), hydrateBankAssetUrls(id)]);
  return {
    bank,
    progress,
    summary: computeBankStats(bank, progress),
  };
}

export async function importBankJsonLocal(payload: unknown): Promise<QuestionBank> {
  const obj = (payload ?? {}) as Record<string, unknown>;
  const mode: 'replace' | 'append' = obj.mode === 'append' ? 'append' : 'replace';
  const incoming = validateBank(payload);
  if (mode === 'append') {
    const existing = await idbGet<QuestionBank>('banks', incoming.id);
    if (existing) {
      const merged = mergeBankForAppend(existing, incoming);
      await idbPut('banks', merged);
      return merged;
    }
  }
  await idbPut('banks', incoming);
  return incoming;
}

export async function createBankLocal(input: {
  title: string;
  description?: string;
}): Promise<{ bank: QuestionBank; summary: BankSummary }> {
  const bank = createEmptyBankObject(input);
  await idbPut('banks', bank);
  const progress = await getProgressLocal(bank.id);
  return {
    bank,
    summary: computeBankStats(bank, progress),
  };
}

export async function createQuestionLocal(
  bankId: string,
  rawQuestion: Record<string, unknown>,
): Promise<{ question: Question; summary: BankSummary }> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);

  const { bank: nextBank, question } = appendSingleQuestionToBank(bank, rawQuestion);
  await idbPut('banks', nextBank);
  const progress = await getProgressLocal(id);
  return {
    question,
    summary: computeBankStats(nextBank, progress),
  };
}

export async function commitImportLocal(payload: {
  id?: string;
  title: string;
  description?: string;
  mode: 'replace' | 'append';
  questions: unknown[];
}): Promise<QuestionBank> {
  return importBankJsonLocal({
    ...(payload.id ? { id: payload.id } : {}),
    title: payload.title,
    description: payload.description,
    questions: payload.questions,
    mode: payload.mode,
  });
}

export async function validateImportQuestionsLocal(
  questions: unknown[],
  bankId = 'q',
): Promise<{ questions: Question[] }> {
  return { questions: validateQuestionList(questions, bankId) };
}

export async function deleteBankLocal(bankId: string): Promise<void> {
  const id = sanitizeBankId(bankId);
  revokeBankAssetUrls(id);
  await Promise.all([
    idbDelete('banks', id),
    idbDelete('progress', id),
    idbDelete('sources', id),
    idbDeleteByIndex('assets', 'by_bank', id),
  ]);
  const settings = await getSettingsLocal();
  if (settings.lastBankId === id) {
    await saveSettingsLocal({ lastBankId: '' });
  }
}

export async function drawBankQuestionsLocal(
  bankId: string,
  opts: DrawOptions,
): Promise<Question[]> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const progress = await getProgressLocal(id);
  return drawQuestionsFromBank(bank, progress, opts);
}

export async function updateQuestionLocal(
  bankId: string,
  questionId: string,
  patch: Partial<
    Pick<
      Question,
      'type' | 'stem' | 'options' | 'answer' | 'answerSource' | 'keyPoints' | 'tags' | 'explanation' | 'source'
    >
  >,
): Promise<{ question: Question; summary: BankSummary }> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const idx = bank.questions.findIndex((q) => q.id === questionId);
  if (idx === -1) throw new Error(`未找到题目 "${questionId}"。`);

  const current = bank.questions[idx];
  const validated = validateQuestionItem({ ...current, ...patch, id: current.id }, idx, bank.id);
  const nextBank: QuestionBank = {
    ...bank,
    updatedAt: new Date().toISOString(),
    questions: bank.questions.map((q, i) => (i === idx ? validated : q)),
  };
  await idbPut('banks', nextBank);
  const progress = await getProgressLocal(id);
  return {
    question: validated,
    summary: computeBankStats(nextBank, progress),
  };
}

export async function deleteQuestionLocal(
  bankId: string,
  questionId: string,
): Promise<{ ok: boolean; deletedId: string; summary: BankSummary; progress: BankProgress }> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  if (!bank.questions.some((q) => q.id === questionId)) {
    throw new Error(`未找到题目 "${questionId}"。`);
  }

  const nextBank: QuestionBank = {
    ...bank,
    updatedAt: new Date().toISOString(),
    questions: bank.questions.filter((q) => q.id !== questionId),
  };
  await idbPut('banks', nextBank);

  const progress = await getProgressLocal(id);
  if (progress.records[questionId]) {
    delete progress.records[questionId];
    await saveProgressLocal(progress);
  }
  return {
    ok: true,
    deletedId: questionId,
    summary: computeBankStats(nextBank, progress),
    progress,
  };
}

export async function backfillBankAnswersLocal(
  bankId: string,
  patches: AnswerPatchItem[],
): Promise<BackfillAnswersResult> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const { bank: nextBank, appliedCount, skippedIds } = applyBackfillAnswersToBank(bank, patches);
  await idbPut('banks', nextBank);
  const progress = await getProgressLocal(id);
  return {
    bank: nextBank,
    summary: computeBankStats(nextBank, progress),
    appliedCount,
    skippedIds,
  };
}

export async function uploadBankAssetLocal(
  bankId: string,
  dataUrl: string,
  preferredId?: string,
): Promise<{ id: string; filename: string; url: string }> {
  const safeBankId = sanitizeBankId(bankId);
  const { blob, ext, mime } = parseDataUrlBrowser(dataUrl);
  const finalExt = ALLOWED_IMAGE_EXTS.includes(ext) ? ext : '.png';
  const id = preferredId
    ? sanitizeAssetId(preferredId)
    : `paste_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const filename = `${id}${finalExt}`;

  const rec: StoredAssetRecord = {
    key: `${safeBankId}/${filename}`,
    bankId: safeBankId,
    id,
    filename,
    mime,
    blob,
  };
  await idbPut('assets', rec);
  const url = registerAssetUrl(safeBankId, id, filename, blob);
  return { id, filename, url };
}

export async function getQuestionSourceContextLocal(
  bankId: string,
  questionId: string,
): Promise<QuestionSourceContext> {
  const safeBankId = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', safeBankId);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const question = bank.questions.find((q) => q.id === questionId);
  if (!question) throw new Error(`未找到题目 "${questionId}"。`);

  const [sourceIndex, assetRecords] = await Promise.all([
    idbGet<BankSourceIndex>('sources', safeBankId),
    idbGetAllByIndex<StoredAssetRecord>('assets', 'by_bank', safeBankId),
  ]);

  const docs = sourceIndex
    ? normalizeSourceDocuments(sourceIndex).filter((d) => d.paragraphs.length > 0)
    : [];

  if (docs.length === 0) {
    return {
      hasSource: Boolean(question.source),
      fileName: question.source?.file ?? bank.sourceFile,
      source: question.source,
      contextParagraphs: [],
      nearbyImages: assetRecords.slice(0, 12).map((a) => ({
        id: a.id,
        filename: a.filename,
        url: getLocalAssetUrl(safeBankId, a.filename),
        supported: true,
      })),
    };
  }

  let matchedDoc: SourceDocumentIndex | undefined;
  if (question.source?.docId) {
    matchedDoc = docs.find((d) => d.docId === question.source?.docId);
  }
  if (!matchedDoc && question.source?.file) {
    matchedDoc = docs.find((d) => d.fileName === question.source?.file);
  }
  const activeDoc = matchedDoc ?? docs[0];

  let targetP = question.source?.paragraphIndex;
  if (!targetP || !activeDoc.paragraphs.some((p) => p.index === targetP)) {
    targetP = findBestParagraphIndex(question.stem, activeDoc.paragraphs);
  }

  const contextParagraphs = targetP
    ? activeDoc.paragraphs.filter((p) => p.index >= targetP! - 2 && p.index <= targetP! + 4)
    : activeDoc.paragraphs.slice(0, 6);

  const nearbyImgIds = new Set<string>();
  const widerParagraphs = targetP
    ? activeDoc.paragraphs.filter((p) => p.index >= targetP! - 6 && p.index <= targetP! + 10)
    : activeDoc.paragraphs.slice(0, 20);
  for (const p of widerParagraphs) {
    for (const imgId of p.images) nearbyImgIds.add(imgId);
  }

  const imageMap = new Map(activeDoc.images.map((img) => [img.id, img]));
  const nearbyImages: QuestionSourceContext['nearbyImages'] = [];
  for (const imgId of nearbyImgIds) {
    const info = imageMap.get(imgId);
    if (!info) continue;
    nearbyImages.push({
      id: info.id,
      filename: info.filename,
      url: getLocalAssetUrl(safeBankId, info.filename),
      supported: info.supported,
    });
  }

  if (nearbyImages.length === 0 && activeDoc.images.length > 0) {
    for (const info of activeDoc.images.slice(0, 12)) {
      nearbyImages.push({
        id: info.id,
        filename: info.filename,
        url: getLocalAssetUrl(safeBankId, info.filename),
        supported: info.supported,
      });
    }
  }

  const resolvedSource: QuestionSource | undefined = question.source
    ? {
        ...question.source,
        file: question.source.file ?? activeDoc.fileName,
        paragraphIndex: targetP ?? question.source.paragraphIndex,
        location: question.source.location ?? (targetP ? `第 ${targetP} 段` : undefined),
      }
    : targetP
      ? {
          file: activeDoc.fileName,
          paragraphIndex: targetP,
          location: `第 ${targetP} 段`,
        }
      : { file: activeDoc.fileName };

  return {
    hasSource: true,
    fileName: activeDoc.fileName,
    source: resolvedSource,
    contextParagraphs,
    nearbyImages,
  };
}

// ============================================================================
// ZIP Share Pack Import & Export (fflate — 100% compatible with Desktop AdmZip)
// ============================================================================

export async function importBankZipLocal(
  base64: string,
  mode: 'replace' | 'append' = 'replace',
  targetBankId?: string,
): Promise<QuestionBank> {
  const bytes = base64ToUint8Array(base64);
  const unzipped = unzipSync(bytes);
  const entryNames = Object.keys(unzipped);

  // Locate bank.json at root or inside a single top-level folder
  const bankKey =
    entryNames.find((name) => name.replace(/\\/g, '/') === 'bank.json') ??
    entryNames.find((name) => /(^|\/)bank\.json$/i.test(name.replace(/\\/g, '/')));

  if (!bankKey) {
    throw new Error('题库分享包中缺少 bank.json，请确认上传的是 QuizFlow 导出的 .zip 文件。');
  }

  const prefix = bankKey.replace(/\\/g, '/').replace(/bank\.json$/i, '');
  const bankJson = JSON.parse(strFromU8(unzipped[bankKey])) as Record<string, unknown>;

  if (mode === 'append' && targetBankId) {
    const targetSafeId = sanitizeBankId(targetBankId);
    bankJson.id = targetSafeId;
    const existing = await idbGet<QuestionBank>('banks', targetSafeId);
    if (existing) {
      bankJson.title = existing.title || bankJson.title;
    }
  }

  const validatedBank = validateBank(bankJson);
  const targetId = validatedBank.id;

  // Collect valid image entries under assets/
  const zipAssetEntries: Array<{ id: string; filename: string; ext: string; mime: string; data: Uint8Array }> = [];
  for (const rawName of entryNames) {
    const normName = rawName.replace(/\\/g, '/');
    if (normName.endsWith('/')) continue;
    const rel = prefix && normName.startsWith(prefix) ? normName.slice(prefix.length) : normName;
    if (!rel.startsWith('assets/')) continue;
    const base = rel.slice('assets/'.length).split('/').pop() ?? '';
    const ext = getFileExtension(base);
    const mime = IMAGE_MIME_BY_EXT[ext];
    if (base && mime) {
      const stem = getFileStem(base);
      zipAssetEntries.push({ id: stem, filename: base, ext, mime, data: unzipped[rawName] });
    }
  }

  let imageIdMap = new Map<string, string>();
  let filenameMap = new Map<string, string>();
  if (mode === 'append' && zipAssetEntries.length > 0) {
    const existingAssets = await idbGetAllByIndex<StoredAssetRecord>('assets', 'by_bank', targetId);
    const allocated = allocateNonCollidingAssetNamesFromExisting(
      existingAssets.map((a) => a.filename),
      zipAssetEntries.map((a) => ({ id: a.id, filename: a.filename, ext: a.ext })),
    );
    imageIdMap = allocated.idMap;
    filenameMap = allocated.filenameMap;
  } else {
    if (mode === 'replace') {
      revokeBankAssetUrls(targetId);
      await idbDeleteByIndex('assets', 'by_bank', targetId);
    }
    for (const a of zipAssetEntries) {
      filenameMap.set(a.filename, a.filename);
    }
  }

  if (zipAssetEntries.length > 0) {
    const assetRecords: StoredAssetRecord[] = zipAssetEntries.map((a) => {
      const destFilename = filenameMap.get(a.filename) ?? a.filename;
      const newId = imageIdMap.get(a.id) ?? a.id;
      return {
        key: `${targetId}/${destFilename}`,
        bankId: targetId,
        id: newId,
        filename: destFilename,
        mime: a.mime,
        blob: new Blob([a.data as BlobPart], { type: a.mime }),
      };
    });
    await idbPutMany('assets', assetRecords);
  }

  const remappedQuestions = validatedBank.questions.map((q) =>
    rewriteQuestionImageTokens(q, imageIdMap),
  );
  const saved = await importBankJsonLocal({
    ...validatedBank,
    questions: remappedQuestions,
    mode,
  });

  // Optional source.json
  const sourceKey =
    entryNames.find((name) => name.replace(/\\/g, '/') === `${prefix}source.json`) ??
    entryNames.find((name) => /(^|\/)source\.json$/i.test(name.replace(/\\/g, '/')));
  if (sourceKey) {
    try {
      const sourceIndex = JSON.parse(strFromU8(unzipped[sourceKey])) as BankSourceIndex;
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
        const existingSource = mode === 'append' ? await idbGet<BankSourceIndex>('sources', saved.id) : undefined;
        const docs = existingSource
          ? [...normalizeSourceDocuments(existingSource), ...remappedDocs]
          : remappedDocs;
        const primary = docs[0];
        await idbPut<BankSourceIndex>('sources', {
          bankId: saved.id,
          fileName: primary.fileName,
          createdAt: primary.createdAt,
          paragraphs: primary.paragraphs,
          images: primary.images,
          documents: docs,
        });
      }
    } catch {
      // ignore invalid optional source.json
    }
  }

  await hydrateBankAssetUrls(saved.id);
  return saved;
}

export async function exportBankZipLocal(bankId: string): Promise<void> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);

  const [assets, sourceIndex] = await Promise.all([
    idbGetAllByIndex<StoredAssetRecord>('assets', 'by_bank', id),
    idbGet<BankSourceIndex>('sources', id),
  ]);

  const files: Record<string, Uint8Array> = {
    'bank.json': strToU8(JSON.stringify(bank, null, 2)),
  };

  for (const item of assets) {
    const buf = await item.blob.arrayBuffer();
    files[`assets/${item.filename}`] = new Uint8Array(buf);
  }

  if (sourceIndex) {
    files['source.json'] = strToU8(JSON.stringify(sourceIndex, null, 2));
  }

  const zipped = zipSync(files, { level: 6 });
  const blob = new Blob([zipped as BlobPart], { type: 'application/zip' });
  const filename = `${bank.title || bank.id}.quizflow.zip`;
  triggerBlobDownload(blob, filename);
}

// ============================================================================
// Progress Mutations & Cross-Device Snapshot Merge
// ============================================================================

export async function submitAnswerLocal(
  bankId: string,
  payload: {
    questionId: string;
    answer?: string | string[];
    isCorrect?: boolean;
    selfGrade?: SelfGrade;
    mode?: string;
  },
): Promise<SubmitAnswerResult> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const question = bank.questions.find((q) => q.id === payload.questionId);
  if (!question) throw new Error(`未找到题目 "${payload.questionId}"。`);

  const [progress, settings] = await Promise.all([getProgressLocal(id), getSettingsLocal()]);
  const result = applyAnswerToProgress(question, progress.records[payload.questionId], payload, settings);
  progress.records[payload.questionId] = result.progress;
  await saveProgressLocal(progress);
  return result;
}

export async function overrideAnswerLocal(
  bankId: string,
  questionId: string,
  isCorrect: boolean,
): Promise<{ progress: QuestionProgress; isCorrect: boolean }> {
  const id = sanitizeBankId(bankId);
  const [progress, settings] = await Promise.all([getProgressLocal(id), getSettingsLocal()]);
  const result = applyOverrideToProgress(progress.records[questionId], isCorrect, settings);
  progress.records[questionId] = result.progress;
  await saveProgressLocal(progress);
  return result;
}

export async function patchQuestionProgressLocal(
  bankId: string,
  questionId: string,
  patch: Partial<Pick<QuestionProgress, 'marked' | 'inWrongBook' | 'aiExplanation' | 'userNote'>>,
): Promise<QuestionProgress> {
  const id = sanitizeBankId(bankId);
  const progress = await getProgressLocal(id);
  const rec = applyPatchToProgress(progress.records[questionId], patch);
  progress.records[questionId] = rec;
  await saveProgressLocal(progress);
  return rec;
}

export async function resetBankProgressLocal(bankId: string): Promise<void> {
  const id = sanitizeBankId(bankId);
  await idbDelete('progress', id);
}

export async function exportProgressSnapshotLocal(bankId?: string): Promise<ProgressSnapshot> {
  const banks: Record<string, BankProgress> = {};
  if (bankId && bankId.trim()) {
    const id = sanitizeBankId(bankId);
    banks[id] = await getProgressLocal(id);
  } else {
    const allProg = await idbGetAll<BankProgress>('progress');
    for (const p of allProg) {
      if (p?.bankId) {
        banks[p.bankId] = p;
      }
    }
  }
  return {
    format: 'quizflow-progress-v1',
    exportedAt: new Date().toISOString(),
    banks,
  };
}

export async function mergeProgressSnapshotLocal(rawSnapshot: unknown): Promise<ProgressMergeStats> {
  const snapshot = validateProgressSnapshot(rawSnapshot);
  let banksMerged = 0;
  let addedCount = 0;
  let updatedCount = 0;
  let keptLocalCount = 0;

  for (const [bankId, remoteProg] of Object.entries(snapshot.banks)) {
    const localProg = await getProgressLocal(bankId);
    const res = mergeBankProgress(localProg, remoteProg);
    await saveProgressLocal(res.progress);
    banksMerged += 1;
    addedCount += res.addedCount;
    updatedCount += res.updatedCount;
    keptLocalCount += res.keptLocalCount;
  }

  return { banksMerged, addedCount, updatedCount, keptLocalCount };
}

// ============================================================================
// Prompts & Direct Browser AI Streaming
// ============================================================================

export async function getExplainPromptLocal(bankId: string, questionId: string): Promise<string> {
  const id = sanitizeBankId(bankId);
  const [bank, progress] = await Promise.all([
    idbGet<QuestionBank>('banks', id),
    getProgressLocal(id),
  ]);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const question = bank.questions.find((q) => q.id === questionId);
  if (!question) throw new Error(`未找到题目 "${questionId}"。`);
  return buildExplainPrompt(question, progress.records[questionId]);
}

export async function getShortGradePromptLocal(
  bankId: string,
  questionId: string,
  userAnswer: string,
): Promise<string> {
  const id = sanitizeBankId(bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const question = bank.questions.find((q) => q.id === questionId);
  if (!question) throw new Error(`未找到题目 "${questionId}"。`);
  return buildShortAnswerGradePrompt(question, userAnswer);
}

export async function getDiagnosePromptLocal(
  bankId: string,
  tag?: string,
): Promise<{ prompt: string; wrongCount: number }> {
  const id = sanitizeBankId(bankId);
  const [bank, progress] = await Promise.all([
    idbGet<QuestionBank>('banks', id),
    getProgressLocal(id),
  ]);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const wrongItems = bank.questions
    .filter((q) => {
      const rec = progress.records[q.id];
      if (!rec?.inWrongBook) return false;
      if (tag && !q.tags.includes(tag)) return false;
      return true;
    })
    .map((q) => ({ question: q, progress: progress.records[q.id] }))
    .sort((a, b) => b.progress.wrongCount - a.progress.wrongCount)
    .slice(0, 35);

  return {
    prompt: buildDiagnosisPrompt(bank.title, wrongItems),
    wrongCount: wrongItems.length,
  };
}

export function getCleaningSchemaPromptLocal(opts?: {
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
}): string {
  return buildBankCleaningPrompt(opts);
}

export async function getAnswerBackfillPromptLocal(payload: {
  bankId: string;
  questionIds?: string[];
  answerFileName?: string;
}): Promise<{ prompt: string; count: number }> {
  const id = sanitizeBankId(payload.bankId);
  const bank = await idbGet<QuestionBank>('banks', id);
  if (!bank) throw new Error(`未找到题库 "${payload.bankId}"。`);
  const idSet =
    Array.isArray(payload.questionIds) && payload.questionIds.length > 0
      ? new Set(payload.questionIds)
      : null;
  const targets = idSet ? bank.questions.filter((q) => idSet.has(q.id)) : bank.questions;
  return {
    prompt: buildAnswerBackfillPrompt({
      bankTitle: bank.title,
      questions: targets,
      answerFileName: payload.answerFileName,
    }),
    count: targets.length,
  };
}

function formatBrowserFetchError(err: unknown): string {
  if (err instanceof TypeError) {
    return '请求被浏览器拦截（可能是该 API 中转站未开启 CORS 跨域）。你可以直接使用「复制给 AI」粘贴到豆包/Kimi/DeepSeek App，或更换支持跨域的 API 地址。';
  }
  return err instanceof Error ? err.message : '网络请求异常';
}

export async function testAiConnectionLocal(payload: {
  baseUrl: string;
  apiKey: string;
  model: string;
}): Promise<{ ok: boolean; message?: string; error?: string }> {
  const baseUrl = payload.baseUrl.trim().replace(/\/+$/, '');
  const apiKey = payload.apiKey.trim();
  const model = payload.model.trim() || 'gpt-4o-mini';

  if (!apiKey) {
    return { ok: false, error: '请先填写 API Key' };
  }

  try {
    const upstream = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: '回复 OK' }],
      }),
    });
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      return {
        ok: false,
        error: `连接失败 (${upstream.status}): ${text.slice(0, 180) || upstream.statusText}`,
      };
    }
    return { ok: true, message: `连接成功 (${model})` };
  } catch (err: unknown) {
    return { ok: false, error: formatBrowserFetchError(err) };
  }
}

async function streamOpenAiBrowser(
  prompt: string,
  onChunk: (accumulated: string) => void,
  signal?: AbortSignal,
  onComplete?: (fullText: string) => Promise<void>,
): Promise<string> {
  const settings = await getSettingsLocal();
  const apiKey = settings.ai.apiKey.trim();
  const baseUrl = settings.ai.baseUrl.trim().replace(/\/+$/, '');
  const model = settings.ai.model.trim() || 'gpt-4o-mini';

  if (!apiKey) {
    throw new Error('尚未配置 AI API Key，请先在右上角/底部「设置」中填写，或直接使用「复制给 AI」。');
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        stream: true,
        temperature: 0.4,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal,
    });
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new Error(formatBrowserFetchError(err));
  }

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    throw new Error(`AI 服务返回错误 (${upstream.status}): ${text.slice(0, 260) || upstream.statusText}`);
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullText = '';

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
          onChunk(fullText);
        }
      } catch {
        // ignore partial SSE JSON
      }
    }
  }

  if (fullText.trim() && onComplete) {
    await onComplete(fullText.trim());
  }
  return fullText;
}

export async function streamAiExplainLocal(
  bankId: string,
  questionId: string,
  onChunk: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const prompt = await getExplainPromptLocal(bankId, questionId);
  return streamOpenAiBrowser(prompt, onChunk, signal, async (fullText) => {
    await patchQuestionProgressLocal(bankId, questionId, { aiExplanation: fullText });
  });
}

export async function streamAiShortGradeLocal(
  bankId: string,
  questionId: string,
  userAnswer: string,
  onChunk: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const prompt = await getShortGradePromptLocal(bankId, questionId, userAnswer);
  return streamOpenAiBrowser(prompt, onChunk, signal);
}

export async function streamAiDiagnoseLocal(
  bankId: string,
  tags: string[] | undefined,
  onChunk: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const id = sanitizeBankId(bankId);
  const [bank, progress] = await Promise.all([
    idbGet<QuestionBank>('banks', id),
    getProgressLocal(id),
  ]);
  if (!bank) throw new Error(`未找到题库 "${bankId}"。`);
  const tagSet = tags && tags.length > 0 ? new Set(tags) : null;
  const wrongItems = bank.questions
    .filter((q) => {
      const rec = progress.records[q.id];
      if (!rec?.inWrongBook) return false;
      if (tagSet && !q.tags.some((t) => tagSet.has(t))) return false;
      return true;
    })
    .map((q) => ({ question: q, progress: progress.records[q.id] }))
    .sort((a, b) => b.progress.wrongCount - a.progress.wrongCount)
    .slice(0, 35);

  if (wrongItems.length === 0) {
    throw new Error('当前筛选范围内暂无错题可供诊断。');
  }
  const prompt = buildDiagnosisPrompt(bank.title, wrongItems);
  return streamOpenAiBrowser(prompt, onChunk, signal);
}
