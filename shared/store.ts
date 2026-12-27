import fs from 'node:fs/promises';
import path from 'node:path';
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
  SubmitAnswerResult,
} from './types.js';
import {
  ALLOWED_IMAGE_EXTS,
  DEFAULT_SETTINGS,
  allocateNonCollidingAssetNamesFromExisting,
  appendSingleQuestionToBank,
  applyAnswerToProgress,
  applyBackfillAnswersToBank,
  applyOverrideToProgress,
  applyPatchToProgress,
  compareChapterTags,
  computeBankStats,
  computeQuestionWeight,
  createEmptyBankObject,
  drawQuestionsFromBank,
  evaluateAnswer,
  findBestParagraphIndex,
  generateBankId,
  mergeBankForAppend,
  mergeBankProgress,
  mergeQuestionProgress,
  mergeSettingsPatch,
  normalizeFillText,
  normalizeSettings,
  normalizeSourceDocuments,
  rewriteQuestionImageTokens,
  rewriteTextImageTokens,
  sanitizeAssetId,
  sanitizeBankId,
  sanitizeTags,
  validateBank,
  validateProgressSnapshot,
  validateQuestionItem,
  validateQuestionList,
  weightedShuffle,
} from './engine.js';

export {
  compareChapterTags,
  computeBankStats,
  computeQuestionWeight,
  evaluateAnswer,
  findBestParagraphIndex,
  generateBankId,
  mergeBankProgress,
  mergeQuestionProgress,
  normalizeFillText,
  normalizeSourceDocuments,
  rewriteQuestionImageTokens,
  rewriteTextImageTokens,
  sanitizeBankId,
  sanitizeTags,
  validateBank,
  validateProgressSnapshot,
  validateQuestionItem,
  validateQuestionList,
  weightedShuffle,
};

export const PROJECT_ROOT = process.env.QUIZFLOW_HOME
  ? path.resolve(process.env.QUIZFLOW_HOME)
  : path.resolve(import.meta.dirname, '..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const BANKS_DIR = path.join(DATA_DIR, 'banks');
export const PROGRESS_DIR = path.join(DATA_DIR, 'progress');
export const ASSETS_DIR = path.join(DATA_DIR, 'assets');
export const SOURCES_DIR = path.join(DATA_DIR, 'sources');
export const IMPORT_TMP_DIR = path.join(DATA_DIR, '.imports');
export const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');

export async function ensureDataDirs(): Promise<void> {
  await fs.mkdir(BANKS_DIR, { recursive: true });
  await fs.mkdir(PROGRESS_DIR, { recursive: true });
  await fs.mkdir(ASSETS_DIR, { recursive: true });
  await fs.mkdir(SOURCES_DIR, { recursive: true });
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function readJsonOrNull<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export async function getBank(bankId: string): Promise<QuestionBank | null> {
  const id = sanitizeBankId(bankId);
  return readJsonOrNull<QuestionBank>(path.join(BANKS_DIR, `${id}.json`));
}

export async function saveBank(bankInput: unknown): Promise<QuestionBank> {
  await ensureDataDirs();
  const bank = validateBank(bankInput);
  await writeJsonAtomic(path.join(BANKS_DIR, `${bank.id}.json`), bank);
  return bank;
}

export async function createBank(input: {
  title: string;
  description?: string;
  id?: string;
}): Promise<QuestionBank> {
  await ensureDataDirs();
  const bank = createEmptyBankObject(input);
  const existing = await getBank(bank.id);
  if (existing) {
    throw new Error(`题库 ID "${bank.id}" 已存在。`);
  }
  await writeJsonAtomic(path.join(BANKS_DIR, `${bank.id}.json`), bank);
  return bank;
}

export async function createQuestion(
  bankId: string,
  rawQuestion: Record<string, unknown>,
): Promise<{ bank: QuestionBank; question: Question; summary: BankSummary }> {
  const bank = await getBank(bankId);
  if (!bank) throw new Error(`Bank "${bankId}" not found.`);

  const { bank: nextBank, question } = appendSingleQuestionToBank(bank, rawQuestion);
  await writeJsonAtomic(path.join(BANKS_DIR, `${bank.id}.json`), nextBank);
  const progress = await getProgress(bank.id);
  return {
    bank: nextBank,
    question,
    summary: computeBankStats(nextBank, progress),
  };
}

export async function saveOrAppendBank(
  bankInput: unknown,
  mode: 'replace' | 'append' = 'replace',
): Promise<QuestionBank> {
  await ensureDataDirs();
  const incoming = validateBank(bankInput);
  if (mode !== 'append') {
    await writeJsonAtomic(path.join(BANKS_DIR, `${incoming.id}.json`), incoming);
    return incoming;
  }

  const existing = await getBank(incoming.id);
  if (!existing) {
    await writeJsonAtomic(path.join(BANKS_DIR, `${incoming.id}.json`), incoming);
    return incoming;
  }

  const merged = mergeBankForAppend(existing, incoming);
  await writeJsonAtomic(path.join(BANKS_DIR, `${merged.id}.json`), merged);
  return merged;
}

export async function updateQuestion(
  bankId: string,
  questionId: string,
  patch: Partial<
    Pick<
      Question,
      'type' | 'stem' | 'options' | 'answer' | 'answerSource' | 'keyPoints' | 'tags' | 'explanation' | 'source'
    >
  >,
): Promise<{ bank: QuestionBank; question: Question }> {
  const bank = await getBank(bankId);
  if (!bank) throw new Error(`Bank "${bankId}" not found.`);

  const idx = bank.questions.findIndex((q) => q.id === questionId);
  if (idx === -1) throw new Error(`Question "${questionId}" not found in bank "${bankId}".`);

  const current = bank.questions[idx];
  const mergedRaw = {
    ...current,
    ...patch,
    id: current.id,
  };
  const validated = validateQuestionItem(mergedRaw, idx, bank.id);

  const nextBank: QuestionBank = {
    ...bank,
    updatedAt: new Date().toISOString(),
    questions: bank.questions.map((q, i) => (i === idx ? validated : q)),
  };

  await writeJsonAtomic(path.join(BANKS_DIR, `${bank.id}.json`), nextBank);
  return { bank: nextBank, question: validated };
}

export async function deleteQuestion(
  bankId: string,
  questionId: string,
): Promise<{ bank: QuestionBank; progress: BankProgress; summary: BankSummary }> {
  const bank = await getBank(bankId);
  if (!bank) throw new Error(`Bank "${bankId}" not found.`);

  const exists = bank.questions.some((q) => q.id === questionId);
  if (!exists) throw new Error(`Question "${questionId}" not found in bank "${bankId}".`);

  const nextBank: QuestionBank = {
    ...bank,
    updatedAt: new Date().toISOString(),
    questions: bank.questions.filter((q) => q.id !== questionId),
  };

  await writeJsonAtomic(path.join(BANKS_DIR, `${bank.id}.json`), nextBank);

  const progress = await getProgress(bank.id);
  if (progress.records[questionId]) {
    delete progress.records[questionId];
    await saveProgress(progress);
  }

  return {
    bank: nextBank,
    progress,
    summary: computeBankStats(nextBank, progress),
  };
}

export async function deleteBank(bankId: string): Promise<boolean> {
  const id = sanitizeBankId(bankId);
  const bankPath = path.join(BANKS_DIR, `${id}.json`);
  try {
    await fs.unlink(bankPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
  await Promise.allSettled([
    fs.unlink(path.join(PROGRESS_DIR, `${id}.json`)),
    fs.unlink(path.join(SOURCES_DIR, `${id}.json`)),
    fs.rm(path.join(SOURCES_DIR, id), { recursive: true, force: true }),
    fs.rm(path.join(ASSETS_DIR, id), { recursive: true, force: true }),
  ]);
  return true;
}

export async function backfillBankAnswers(
  bankId: string,
  patches: AnswerPatchItem[],
): Promise<BackfillAnswersResult> {
  const bank = await getBank(bankId);
  if (!bank) {
    throw new Error(`Bank "${bankId}" not found.`);
  }
  const { bank: nextBank, appliedCount, skippedIds } = applyBackfillAnswersToBank(bank, patches);
  await writeJsonAtomic(path.join(BANKS_DIR, `${bank.id}.json`), nextBank);
  const progress = await getProgress(bank.id);
  const summary = computeBankStats(nextBank, progress);
  return { bank: nextBank, summary, appliedCount, skippedIds };
}

export async function getProgress(bankId: string): Promise<BankProgress> {
  const id = sanitizeBankId(bankId);
  const existing = await readJsonOrNull<BankProgress>(path.join(PROGRESS_DIR, `${id}.json`));
  if (existing) return existing;
  return {
    bankId: id,
    updatedAt: new Date().toISOString(),
    records: {},
  };
}

export async function saveProgress(progress: BankProgress): Promise<void> {
  await ensureDataDirs();
  const id = sanitizeBankId(progress.bankId);
  progress.updatedAt = new Date().toISOString();
  await writeJsonAtomic(path.join(PROGRESS_DIR, `${id}.json`), progress);
}

export async function resetProgress(bankId: string): Promise<void> {
  const id = sanitizeBankId(bankId);
  const progressPath = path.join(PROGRESS_DIR, `${id}.json`);
  try {
    await fs.unlink(progressPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
}

export async function exportProgressSnapshot(bankId?: string): Promise<ProgressSnapshot> {
  await ensureDataDirs();
  const banks: Record<string, BankProgress> = {};
  if (bankId && bankId.trim()) {
    const id = sanitizeBankId(bankId);
    banks[id] = await getProgress(id);
  } else {
    const entries = await fs.readdir(PROGRESS_DIR);
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const prog = await readJsonOrNull<BankProgress>(path.join(PROGRESS_DIR, name));
      if (prog && prog.bankId) {
        banks[prog.bankId] = prog;
      }
    }
  }
  return {
    format: 'quizflow-progress-v1',
    exportedAt: new Date().toISOString(),
    banks,
  };
}

export async function mergeProgressSnapshot(rawSnapshot: unknown): Promise<ProgressMergeStats> {
  await ensureDataDirs();
  const snapshot = validateProgressSnapshot(rawSnapshot);
  let banksMerged = 0;
  let addedCount = 0;
  let updatedCount = 0;
  let keptLocalCount = 0;

  for (const [bankId, remoteProg] of Object.entries(snapshot.banks)) {
    const localProg = await getProgress(bankId);
    const res = mergeBankProgress(localProg, remoteProg);
    await saveProgress(res.progress);
    banksMerged += 1;
    addedCount += res.addedCount;
    updatedCount += res.updatedCount;
    keptLocalCount += res.keptLocalCount;
  }

  return { banksMerged, addedCount, updatedCount, keptLocalCount };
}

export async function getSettings(): Promise<AppSettings> {
  const existing = await readJsonOrNull<Partial<AppSettings>>(SETTINGS_PATH);
  if (!existing) return structuredClone(DEFAULT_SETTINGS);
  return normalizeSettings(existing);
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  await ensureDataDirs();
  const current = await getSettings();
  const merged = mergeSettingsPatch(current, patch);
  await writeJsonAtomic(SETTINGS_PATH, merged);
  return merged;
}

export async function listBanks(): Promise<BankSummary[]> {
  await ensureDataDirs();
  const entries = await fs.readdir(BANKS_DIR);
  const summaries: BankSummary[] = [];

  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const bank = await readJsonOrNull<QuestionBank>(path.join(BANKS_DIR, name));
    if (!bank) continue;
    const progress = await getProgress(bank.id);
    summaries.push(computeBankStats(bank, progress));
  }

  return summaries.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
}

export async function getBankStats(bankId: string): Promise<BankSummary | null> {
  const bank = await getBank(bankId);
  if (!bank) return null;
  const progress = await getProgress(bank.id);
  return computeBankStats(bank, progress);
}

export async function recordAnswer(
  bankId: string,
  questionId: string,
  payload: {
    answer?: string | string[];
    isCorrect?: boolean;
    selfGrade?: SelfGrade;
    mode?: string;
  },
): Promise<SubmitAnswerResult> {
  const bank = await getBank(bankId);
  if (!bank) throw new Error(`Bank "${bankId}" not found.`);
  const question = bank.questions.find((q) => q.id === questionId);
  if (!question) throw new Error(`Question "${questionId}" not found in bank "${bankId}".`);

  const [progress, settings] = await Promise.all([getProgress(bankId), getSettings()]);
  const result = applyAnswerToProgress(question, progress.records[questionId], payload, settings);

  progress.records[questionId] = result.progress;
  await saveProgress(progress);

  return result;
}

export async function overrideAnswerResult(
  bankId: string,
  questionId: string,
  isCorrect: boolean,
): Promise<{ progress: QuestionProgress; isCorrect: boolean }> {
  const bank = await getBank(bankId);
  if (!bank) throw new Error(`Bank "${bankId}" not found.`);
  const exists = bank.questions.some((q) => q.id === questionId);
  if (!exists) throw new Error(`Question "${questionId}" not found in bank "${bankId}".`);

  const [progress, settings] = await Promise.all([getProgress(bankId), getSettings()]);
  const result = applyOverrideToProgress(progress.records[questionId], isCorrect, settings);

  progress.records[questionId] = result.progress;
  await saveProgress(progress);
  return result;
}

export async function updateQuestionProgress(
  bankId: string,
  questionId: string,
  patch: Partial<Pick<QuestionProgress, 'marked' | 'inWrongBook' | 'aiExplanation' | 'userNote'>>,
): Promise<QuestionProgress> {
  const bank = await getBank(bankId);
  if (!bank) throw new Error(`Bank "${bankId}" not found.`);
  const exists = bank.questions.some((q) => q.id === questionId);
  if (!exists) throw new Error(`Question "${questionId}" not found in bank "${bankId}".`);

  const progress = await getProgress(bankId);
  const rec = applyPatchToProgress(progress.records[questionId], patch);

  progress.records[questionId] = rec;
  await saveProgress(progress);
  return rec;
}

export async function drawQuestions(bankId: string, opts: DrawOptions): Promise<Question[]> {
  const bank = await getBank(bankId);
  if (!bank) throw new Error(`Bank "${bankId}" not found.`);
  const progress = await getProgress(bankId);
  return drawQuestionsFromBank(bank, progress, opts);
}

// ============================================================================
// Local Image Assets & Source Traceability Helpers
// ============================================================================

export function getBankAssetsDir(bankId: string): string {
  return path.join(ASSETS_DIR, sanitizeBankId(bankId));
}

export async function saveBankAssetFromBuffer(
  bankId: string,
  buffer: Buffer,
  rawExt: string,
  preferredId?: string,
): Promise<{ id: string; filename: string; url: string }> {
  const safeBankId = sanitizeBankId(bankId);
  const ext = rawExt.startsWith('.') ? rawExt.toLowerCase() : `.${rawExt.toLowerCase()}`;
  const finalExt = ALLOWED_IMAGE_EXTS.includes(ext) ? ext : '.png';
  const dir = getBankAssetsDir(safeBankId);
  await fs.mkdir(dir, { recursive: true });

  const id = preferredId
    ? sanitizeAssetId(preferredId)
    : `paste_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const filename = `${id}${finalExt}`;
  await fs.writeFile(path.join(dir, filename), buffer);

  return {
    id,
    filename,
    url: `/api/assets/${encodeURIComponent(safeBankId)}/${encodeURIComponent(filename)}`,
  };
}

export async function findBankAssetPath(bankId: string, filenameOrId: string): Promise<string | null> {
  const safeBankId = sanitizeBankId(bankId);
  const cleanName = path.basename(filenameOrId).trim();
  if (!cleanName || cleanName === '.' || cleanName === '..') return null;

  const dir = getBankAssetsDir(safeBankId);
  const directPath = path.join(dir, cleanName);
  try {
    const stat = await fs.stat(directPath);
    if (stat.isFile()) return directPath;
  } catch {
    // Try resolving stem ID -> known image extensions
  }

  for (const ext of ALLOWED_IMAGE_EXTS) {
    const candidate = path.join(dir, `${cleanName}${ext}`);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export async function listBankAssets(
  bankId: string,
): Promise<Array<{ id: string; filename: string; url: string }>> {
  const safeBankId = sanitizeBankId(bankId);
  const dir = getBankAssetsDir(safeBankId);
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => {
        const ext = path.extname(e.name);
        const id = ext ? e.name.slice(0, -ext.length) : e.name;
        return {
          id,
          filename: e.name,
          url: `/api/assets/${encodeURIComponent(safeBankId)}/${encodeURIComponent(e.name)}`,
        };
      })
      .sort((a, b) => a.filename.localeCompare(b.filename));
  } catch {
    return [];
  }
}

export async function allocateNonCollidingAssetNames(
  bankId: string,
  incoming: Array<{ id: string; filename: string; ext?: string }>,
): Promise<{
  idMap: Map<string, string>;
  filenameMap: Map<string, string>;
  remapped: Array<{ oldId: string; oldFilename: string; newId: string; newFilename: string }>;
}> {
  const dir = getBankAssetsDir(bankId);
  const existingFilenames: string[] = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) existingFilenames.push(entry.name);
    }
  } catch {
    // assets dir does not exist yet
  }
  return allocateNonCollidingAssetNamesFromExisting(existingFilenames, incoming);
}

export async function saveBankSourceIndex(bankId: string, index: BankSourceIndex): Promise<void> {
  const safeBankId = sanitizeBankId(bankId);
  await ensureDataDirs();
  await writeJsonAtomic(path.join(SOURCES_DIR, `${safeBankId}.json`), {
    ...index,
    bankId: safeBankId,
  });
}

export async function getBankSourceIndex(bankId: string): Promise<BankSourceIndex | null> {
  const safeBankId = sanitizeBankId(bankId);
  return readJsonOrNull<BankSourceIndex>(path.join(SOURCES_DIR, `${safeBankId}.json`));
}

export async function appendBankSourceIndex(
  bankId: string,
  incomingDocs: SourceDocumentIndex | SourceDocumentIndex[],
  mode: 'replace' | 'append' = 'replace',
): Promise<void> {
  const safeBankId = sanitizeBankId(bankId);
  const incomingList = Array.isArray(incomingDocs) ? incomingDocs : [incomingDocs];
  if (incomingList.length === 0) return;

  if (mode !== 'append') {
    const primary = incomingList[0];
    await saveBankSourceIndex(safeBankId, {
      bankId: safeBankId,
      fileName: primary.fileName,
      createdAt: primary.createdAt,
      paragraphs: primary.paragraphs,
      images: primary.images,
      documents: incomingList,
    });
    return;
  }

  const existing = await getBankSourceIndex(safeBankId);
  const docs = existing ? [...normalizeSourceDocuments(existing), ...incomingList] : incomingList;
  const primary = docs[0];
  await saveBankSourceIndex(safeBankId, {
    bankId: safeBankId,
    fileName: primary.fileName,
    createdAt: primary.createdAt,
    paragraphs: primary.paragraphs,
    images: primary.images,
    documents: docs,
  });
}

export async function getBankSourcePdfPath(bankId: string, filename: string): Promise<string | null> {
  const safeBankId = sanitizeBankId(bankId);
  const cleanName = path.basename(filename).trim();
  if (!cleanName || !cleanName.toLowerCase().endsWith('.pdf')) return null;
  const fullPath = path.join(SOURCES_DIR, safeBankId, cleanName);
  try {
    const stat = await fs.stat(fullPath);
    if (stat.isFile()) return fullPath;
  } catch {
    // not found
  }
  return null;
}

export async function getQuestionSourceContext(
  bankId: string,
  questionId: string,
): Promise<QuestionSourceContext> {
  const bank = await getBank(bankId);
  if (!bank) throw new Error(`Bank "${bankId}" not found.`);
  const question = bank.questions.find((q) => q.id === questionId);
  if (!question) throw new Error(`Question "${questionId}" not found in bank "${bankId}".`);

  const sourceIndex = await getBankSourceIndex(bankId);
  const docs = sourceIndex
    ? normalizeSourceDocuments(sourceIndex).filter(
        (d) => d.paragraphs.length > 0 || (d.kind === 'pdf' && Boolean(d.pdfFilename)),
      )
    : [];
  if (docs.length === 0) {
    const assets = await listBankAssets(bankId);
    return {
      hasSource: Boolean(question.source),
      fileName: question.source?.file ?? bank.sourceFile,
      source: question.source,
      contextParagraphs: [],
      nearbyImages: assets.slice(0, 12).map((a) => ({
        id: a.id,
        filename: a.filename,
        url: a.url,
        supported: true,
      })),
    };
  }

  let matchedDoc: SourceDocumentIndex | undefined;
  if (question.source?.docId) {
    matchedDoc = docs.find((d) => d.docId === question.source?.docId);
  }
  if (!matchedDoc && question.source?.file) {
    const sameNameDocs = docs.filter((d) => d.fileName === question.source?.file);
    if (sameNameDocs.length === 1) {
      matchedDoc = sameNameDocs[0];
    } else if (sameNameDocs.length > 1) {
      matchedDoc =
        sameNameDocs.find(
          (d) => d.paragraphs.length > 0 && findBestParagraphIndex(question.stem, d.paragraphs) !== undefined,
        ) ?? sameNameDocs[0];
    }
  }
  if (!matchedDoc && docs.length > 1) {
    matchedDoc = docs.find(
      (d) => d.paragraphs.length > 0 && findBestParagraphIndex(question.stem, d.paragraphs) !== undefined,
    );
  }
  const activeDoc = matchedDoc ?? docs[0];

  if (activeDoc.kind === 'pdf' && activeDoc.pdfFilename) {
    let pageNumber = question.source?.pageNumber;
    if (!pageNumber && question.source?.location) {
      const pm = question.source.location.match(/(?:page|p\.?)\s*(\d+)|第\s*(\d+)\s*页|#?P(\d+)/i);
      if (pm) {
        pageNumber = Number(pm[1] ?? pm[2] ?? pm[3]);
      }
    }
    if (pageNumber && activeDoc.pageCount) {
      pageNumber = Math.max(1, Math.min(activeDoc.pageCount, Math.floor(pageNumber)));
    }
    const assets = await listBankAssets(bankId);
    const resolvedSource: QuestionSource = {
      ...question.source,
      file: question.source?.file ?? activeDoc.fileName,
      ...(pageNumber ? { pageNumber, location: question.source?.location ?? `第 ${pageNumber} 页` } : {}),
    };
    return {
      hasSource: true,
      docKind: 'pdf',
      fileName: activeDoc.fileName,
      source: resolvedSource,
      contextParagraphs: [],
      nearbyImages: assets.slice(0, 12).map((a) => ({
        id: a.id,
        filename: a.filename,
        url: a.url,
        supported: true,
      })),
      pdfUrl: `/api/sources/${encodeURIComponent(bank.id)}/pdf/${encodeURIComponent(activeDoc.pdfFilename)}`,
      pdfPageCount: activeDoc.pageCount,
      pageNumber: pageNumber ?? 1,
      ...(activeDoc.answerPdfFilename
        ? {
            answerPdfUrl: `/api/sources/${encodeURIComponent(bank.id)}/pdf/${encodeURIComponent(activeDoc.answerPdfFilename)}`,
            answerPdfPageCount: activeDoc.answerPageCount,
          }
        : {}),
    };
  }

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
      url: `/api/assets/${encodeURIComponent(bank.id)}/${encodeURIComponent(info.filename)}`,
      supported: info.supported,
    });
  }

  if (nearbyImages.length === 0 && activeDoc.images.length > 0) {
    for (const info of activeDoc.images.slice(0, 12)) {
      nearbyImages.push({
        id: info.id,
        filename: info.filename,
        url: `/api/assets/${encodeURIComponent(bank.id)}/${encodeURIComponent(info.filename)}`,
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
