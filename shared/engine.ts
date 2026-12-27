import type {
  AnswerPatchItem,
  AnswerSource,
  AppSettings,
  BankProgress,
  BankSourceIndex,
  BankSummary,
  ChapterStat,
  DrawOptions,
  ProgressSnapshot,
  Question,
  QuestionBank,
  QuestionProgress,
  QuestionSource,
  QuestionType,
  SelfGrade,
  SourceDocumentIndex,
  SubmitAnswerResult,
  SyncSettings,
  UpdateSettings,
  UpdateSource,
} from './types.js';
import { DEFAULT_UPDATE_SETTINGS } from './version.js';

export const VALID_TYPES = new Set<QuestionType>([
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
]);

export const ALLOWED_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'];

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

export const DEFAULT_SETTINGS: AppSettings = {
  ai: {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
  },
  wrongBookClearStreak: 1,
  instantFeedback: true,
  update: { ...DEFAULT_UPDATE_SETTINGS },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidLike(id: string): boolean {
  return UUID_RE.test(id.trim());
}

export function generateBankId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    hex.push(bytes[i].toString(16).padStart(2, '0'));
  }
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export function sanitizeBankId(bankId: string): string {
  const clean = bankId.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(clean)) {
    throw new Error(`Invalid bank id "${bankId}". Only letters, digits, "-" and "_" are allowed.`);
  }
  return clean;
}

export function sanitizeAssetId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || `img_${Date.now().toString(36)}`;
}

export function getFileExtension(filename: string): string {
  const clean = filename.split(/[\\/]/).pop() ?? filename;
  const dot = clean.lastIndexOf('.');
  if (dot <= 0) return '';
  return clean.slice(dot).toLowerCase();
}

export function getFileStem(filename: string): string {
  const clean = filename.split(/[\\/]/).pop() ?? filename;
  const dot = clean.lastIndexOf('.');
  if (dot <= 0) return clean;
  return clean.slice(0, dot);
}

const CN_NUM_MAP: Record<string, number> = {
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

function chapterSortKey(tag: string): [number, number, string] {
  const trimmed = tag.trim();
  if (trimmed === '导论' || trimmed === '绪论' || trimmed === '总论') {
    return [0, 0, trimmed];
  }
  const m = trimmed.match(/^第([一二三四五六七八九十百\d]+)[章节讲单元]/);
  if (m) {
    const token = m[1];
    if (/^\d+$/.test(token)) {
      return [1, Number(token), trimmed];
    }
    let val = 0;
    if (token === '十') {
      val = 10;
    } else if (token.startsWith('十')) {
      val = 10 + (CN_NUM_MAP[token[1]] ?? 0);
    } else if (token.endsWith('十')) {
      val = (CN_NUM_MAP[token[0]] ?? 1) * 10;
    } else if (token.includes('十')) {
      const [tens, ones] = token.split('十');
      val = (CN_NUM_MAP[tens] ?? 1) * 10 + (CN_NUM_MAP[ones] ?? 0);
    } else {
      val = CN_NUM_MAP[token] ?? 99;
    }
    return [1, val, trimmed];
  }
  return [2, 0, trimmed];
}

export function compareChapterTags(a: string, b: string): number {
  const [ga, na, sa] = chapterSortKey(a);
  const [gb, nb, sb] = chapterSortKey(b);
  if (ga !== gb) return ga - gb;
  if (na !== nb) return na - nb;
  return sa.localeCompare(sb, 'zh-CN');
}

function normalizeTrueFalseAnswer(raw: string): string {
  const s = raw.trim().toUpperCase();
  if (['T', 'TRUE', 'Y', 'YES', '对', '正确', '√', '1'].includes(s)) return 'T';
  if (['F', 'FALSE', 'N', 'NO', '错', '错误', '×', '✕', '0'].includes(s)) return 'F';
  return s;
}

function normalizeMultipleChoiceAnswer(raw: string | string[]): string[] {
  if (Array.isArray(raw)) {
    const flat: string[] = [];
    for (const item of raw) {
      const s = String(item).trim().toUpperCase();
      if (/^[A-Z]{2,}$/.test(s)) {
        flat.push(...s.split(''));
      } else if (s) {
        flat.push(s);
      }
    }
    return Array.from(new Set(flat));
  }
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return [];
  if (/^[A-Z]+$/.test(s)) {
    return Array.from(new Set(s.split('')));
  }
  return Array.from(
    new Set(
      s
        .split(/[,，、;\s]+/)
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean),
    ),
  );
}

function parseAnswerSource(raw: unknown, legacyFlag?: unknown): AnswerSource | undefined {
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (
      ['ai', 'ai_generated', 'ai-generated', 'generated', 'inferred', 'reference', 'estimated', 'unverified'].includes(s)
    ) {
      return 'ai';
    }
    if (['official', 'standard', 'original', 'source', 'verified', 'human'].includes(s)) {
      return 'official';
    }
  }
  if (legacyFlag === true) return 'ai';
  return undefined;
}

function parseSource(rawSource: unknown, rawSrcShorthand?: unknown): QuestionSource | undefined {
  if (rawSource && typeof rawSource === 'object') {
    const s = rawSource as Record<string, unknown>;
    const docId = typeof s.docId === 'string' && s.docId.trim() ? s.docId.trim() : undefined;
    const file = typeof s.file === 'string' && s.file.trim() ? s.file.trim() : undefined;
    let location = typeof s.location === 'string' && s.location.trim() ? s.location.trim() : undefined;
    let paragraphIndex =
      typeof s.paragraphIndex === 'number' && Number.isFinite(s.paragraphIndex) && s.paragraphIndex > 0
        ? Math.floor(s.paragraphIndex)
        : undefined;
    let pageNumber =
      typeof s.pageNumber === 'number' && Number.isFinite(s.pageNumber) && s.pageNumber > 0
        ? Math.floor(s.pageNumber)
        : undefined;
    const excerpt = typeof s.excerpt === 'string' && s.excerpt.trim() ? s.excerpt.trim() : undefined;

    if (!pageNumber && location) {
      const pm = location.match(/(?:page)\s*(\d+)|第\s*(\d+)\s*页/i);
      if (pm) {
        pageNumber = Number(pm[1] ?? pm[2]);
      }
    }
    if (!paragraphIndex && !pageNumber && location) {
      const m = location.match(/#?P(\d+)|第\s*(\d+)\s*段/i);
      if (m) {
        paragraphIndex = Number(m[1] ?? m[2]);
      }
    }
    if (!location && pageNumber) {
      location = `第 ${pageNumber} 页`;
    } else if (!location && paragraphIndex) {
      location = `第 ${paragraphIndex} 段`;
    }
    if (docId || file || location || paragraphIndex || pageNumber || excerpt) {
      return {
        ...(docId ? { docId } : {}),
        ...(file ? { file } : {}),
        ...(location ? { location } : {}),
        ...(paragraphIndex ? { paragraphIndex } : {}),
        ...(pageNumber ? { pageNumber } : {}),
        ...(excerpt ? { excerpt } : {}),
      };
    }
  }

  if (typeof rawSrcShorthand === 'string' && rawSrcShorthand.trim()) {
    const loc = rawSrcShorthand.trim();
    const m = loc.match(/#?P(\d+)|第\s*(\d+)\s*段/i);
    const pIdx = m ? Number(m[1] ?? m[2]) : undefined;
    return {
      location: pIdx ? `第 ${pIdx} 段` : loc,
      ...(pIdx ? { paragraphIndex: pIdx } : {}),
    };
  }

  return undefined;
}

const REDUNDANT_TAG_SET = new Set([
  '单选',
  '单选题',
  '单项选择',
  '单项选择题',
  '多选',
  '多选题',
  '多项选择',
  '多项选择题',
  '不定项选择',
  '不定项选择题',
  '判断',
  '判断题',
  '是非题',
  '填空',
  '填空题',
  '简答',
  '简答题',
  '论述',
  '论述题',
  '问答',
  '问答题',
  '主观题',
  '选择题',
  '客观题',
  '未分类',
]);

export function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .map((t) => String(t).trim())
    .filter((t) => Boolean(t) && !REDUNDANT_TAG_SET.has(t));
  return Array.from(new Set(cleaned));
}

export function validateQuestionItem(raw: unknown, idx: number, bankId: string): Question {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Question at index ${idx} must be an object.`);
  }
  const q = raw as Record<string, unknown>;
  const defaultPrefix = isUuidLike(bankId) ? 'q' : bankId;
  const qid = String(q.id ?? `${defaultPrefix}-${String(idx + 1).padStart(3, '0')}`).trim();
  if (!qid) {
    throw new Error(`Question at index ${idx} is missing an "id".`);
  }

  const type = String(q.type ?? 'single_choice') as QuestionType;
  if (!VALID_TYPES.has(type)) {
    throw new Error(`Question "${qid}" has invalid type "${type}".`);
  }

  let stem = String(q.stem ?? '').trim();
  let extractedAnchorFromStem: string | undefined;
  const leadingAnchor = stem.match(/^\[#?(P\d+)\]\s*/i);
  if (leadingAnchor) {
    extractedAnchorFromStem = leadingAnchor[1].toUpperCase();
    stem = stem.slice(leadingAnchor[0].length).trim();
  }

  if (!stem) {
    throw new Error(`Question "${qid}" has empty "stem".`);
  }

  if (Array.isArray(q.images)) {
    const extras: string[] = [];
    for (const img of q.images) {
      const cleanId = String(img ?? '').trim().replace(/^\[\[IMG:|\]\]$/g, '');
      if (!cleanId) continue;
      const token = `[[IMG:${cleanId}]]`;
      if (!stem.includes(token)) {
        extras.push(token);
      }
    }
    if (extras.length > 0) {
      stem = `${stem}\n${extras.join('\n')}`;
    }
  }

  let options: { key: string; text: string }[] | undefined;
  if (type === 'single_choice' || type === 'multiple_choice' || type === 'true_false') {
    if (!Array.isArray(q.options) || q.options.length < 2) {
      if (type === 'true_false') {
        options = [
          { key: 'T', text: '正确' },
          { key: 'F', text: '错误' },
        ];
      } else {
        throw new Error(`Question "${qid}" (${type}) must have at least 2 options.`);
      }
    } else {
      options = q.options.map((opt, oi) => {
        if (!opt || typeof opt !== 'object') {
          throw new Error(`Question "${qid}" option ${oi} is invalid.`);
        }
        const o = opt as Record<string, unknown>;
        const key = String(o.key ?? '').trim().toUpperCase();
        const text = String(o.text ?? '').trim();
        if (!key || !text) {
          throw new Error(`Question "${qid}" option ${oi} requires non-empty key and text.`);
        }
        return { key, text };
      });
    }
  }

  let answer: string | string[];
  if (type === 'multiple_choice') {
    const arr = normalizeMultipleChoiceAnswer(q.answer as string | string[]);
    if (arr.length === 0) {
      throw new Error(`Question "${qid}" is missing "answer".`);
    }
    answer = arr;
  } else if (type === 'true_false') {
    const rawAns = Array.isArray(q.answer) ? String(q.answer[0] ?? '') : String(q.answer ?? '');
    const norm = normalizeTrueFalseAnswer(rawAns);
    if (!norm) {
      throw new Error(`Question "${qid}" is missing "answer".`);
    }
    answer = norm;
  } else if (Array.isArray(q.answer)) {
    answer = q.answer.map((a) => String(a).trim()).filter(Boolean);
    if (answer.length === 0) {
      throw new Error(`Question "${qid}" has empty "answer" array.`);
    }
  } else {
    const str = String(q.answer ?? '').trim();
    if (!str) {
      throw new Error(`Question "${qid}" is missing "answer".`);
    }
    answer = type === 'single_choice' ? str.toUpperCase() : str;
  }

  const tags = sanitizeTags(q.tags);

  const keyPoints = Array.isArray(q.keyPoints)
    ? q.keyPoints.map((k) => String(k).trim()).filter(Boolean)
    : undefined;

  const source = parseSource(q.source, q.src ?? extractedAnchorFromStem);
  const answerSource = parseAnswerSource(q.answerSource, q.isAiAnswer ?? q.aiAnswer);

  const result: Question = {
    id: qid,
    type,
    stem,
    answer,
    tags,
  };
  if (typeof q.number === 'number' && Number.isFinite(q.number)) {
    result.number = q.number;
  }
  if (options) result.options = options;
  if (answerSource) result.answerSource = answerSource;
  if (keyPoints && keyPoints.length > 0) result.keyPoints = keyPoints;
  if (typeof q.explanation === 'string' && q.explanation.trim()) {
    result.explanation = q.explanation.trim();
  }
  if (source) result.source = source;
  return result;
}

export function validateQuestionList(rawQuestions: unknown[], bankIdPrefix = 'q'): Question[] {
  const seenIds = new Set<string>();
  return rawQuestions.map((raw, idx) => {
    const q = validateQuestionItem(raw, idx, bankIdPrefix);
    if (seenIds.has(q.id)) {
      let suffix = 2;
      while (seenIds.has(`${q.id}-${suffix}`)) suffix += 1;
      q.id = `${q.id}-${suffix}`;
    }
    seenIds.add(q.id);
    return q;
  });
}

export function validateBank(input: unknown): QuestionBank {
  if (!input || typeof input !== 'object') {
    throw new Error('Bank payload must be a JSON object.');
  }
  const obj = input as Record<string, unknown>;
  const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
  const id = rawId ? sanitizeBankId(rawId) : generateBankId();
  const title = String(obj.title ?? '').trim();
  if (!title) {
    throw new Error('Bank "title" is required.');
  }
  if (!Array.isArray(obj.questions)) {
    throw new Error('Bank "questions" must be an array.');
  }

  const questions = validateQuestionList(obj.questions, id);

  const now = new Date().toISOString();
  return {
    id,
    title,
    description: typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim() : undefined,
    sourceFile: typeof obj.sourceFile === 'string' && obj.sourceFile.trim() ? obj.sourceFile.trim() : undefined,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : now,
    updatedAt: now,
    questions,
  };
}

export function createEmptyBankObject(
  input: { title: string; description?: string; id?: string },
  nowIso = new Date().toISOString(),
): QuestionBank {
  const title = String(input.title ?? '').trim();
  if (!title) {
    throw new Error('请填写题库名称。');
  }
  const rawId = typeof input.id === 'string' ? input.id.trim() : '';
  const id = rawId ? sanitizeBankId(rawId) : generateBankId();
  const description =
    typeof input.description === 'string' && input.description.trim()
      ? input.description.trim()
      : undefined;
  return {
    id,
    title,
    ...(description ? { description } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
    questions: [],
  };
}

export function appendSingleQuestionToBank(
  bank: QuestionBank,
  rawQuestion: Record<string, unknown>,
  nowIso = new Date().toISOString(),
): { bank: QuestionBank; question: Question } {
  const seenIds = new Set(bank.questions.map((q) => q.id));
  const nextNumber =
    bank.questions.reduce((acc, q) => Math.max(acc, q.number ?? 0), bank.questions.length) + 1;

  const explicitId = typeof rawQuestion.id === 'string' ? rawQuestion.id.trim() : '';
  let candidateId = explicitId || `q-${String(nextNumber).padStart(3, '0')}`;
  if (seenIds.has(candidateId)) {
    let suffix = 2;
    while (seenIds.has(`${candidateId}-${suffix}`)) suffix += 1;
    candidateId = `${candidateId}-${suffix}`;
  }

  const validated = validateQuestionItem(
    {
      ...rawQuestion,
      id: candidateId,
      number:
        typeof rawQuestion.number === 'number' && Number.isFinite(rawQuestion.number)
          ? rawQuestion.number
          : nextNumber,
    },
    bank.questions.length,
    bank.id,
  );

  return {
    bank: {
      ...bank,
      updatedAt: nowIso,
      questions: [...bank.questions, validated],
    },
    question: validated,
  };
}

export function mergeBankForAppend(
  existing: QuestionBank,
  incoming: QuestionBank,
  nowIso = new Date().toISOString(),
): QuestionBank {
  const seenIds = new Set(existing.questions.map((q) => q.id));
  const maxNumber = existing.questions.reduce((acc, q) => Math.max(acc, q.number ?? 0), existing.questions.length);
  const appended = incoming.questions.map((q, idx) => {
    let nextId = q.id;
    if (seenIds.has(nextId)) {
      let suffix = 2;
      while (seenIds.has(`${nextId}-${suffix}`)) suffix += 1;
      nextId = `${nextId}-${suffix}`;
    }
    seenIds.add(nextId);
    return {
      ...q,
      id: nextId,
      number: maxNumber + idx + 1,
    };
  });

  return {
    ...existing,
    title: existing.title || incoming.title,
    description: existing.description ?? incoming.description,
    sourceFile: existing.sourceFile ?? incoming.sourceFile,
    updatedAt: nowIso,
    questions: [...existing.questions, ...appended],
  };
}

export function applyBackfillAnswersToBank(
  bank: QuestionBank,
  patches: AnswerPatchItem[],
  nowIso = new Date().toISOString(),
): { bank: QuestionBank; appliedCount: number; skippedIds: string[] } {
  if (!Array.isArray(patches) || patches.length === 0) {
    throw new Error('答案补丁列表为空。');
  }

  const byId = new Map<string, number>();
  const byNumber = new Map<number, number>();
  bank.questions.forEach((q, idx) => {
    byId.set(q.id, idx);
    if (typeof q.number === 'number') {
      byNumber.set(q.number, idx);
    }
  });

  const nextQuestions = [...bank.questions];
  let appliedCount = 0;
  const skippedIds: string[] = [];

  for (const patch of patches) {
    if (!patch || typeof patch !== 'object') continue;
    let targetIdx: number | undefined;
    if (typeof patch.id === 'string' && patch.id.trim()) {
      targetIdx = byId.get(patch.id.trim());
    }
    if (targetIdx === undefined && typeof patch.number === 'number' && Number.isFinite(patch.number)) {
      targetIdx = byNumber.get(Math.floor(patch.number));
    }
    if (targetIdx === undefined) {
      if (patch.id) skippedIds.push(String(patch.id));
      else if (patch.number !== undefined) skippedIds.push(`#${patch.number}`);
      continue;
    }

    const current = nextQuestions[targetIdx];
    const mergedRaw: Record<string, unknown> = {
      ...current,
      answer: patch.answer,
      answerSource: 'official',
      ...(Array.isArray(patch.keyPoints) && patch.keyPoints.length > 0
        ? { keyPoints: patch.keyPoints }
        : {}),
      ...(typeof patch.explanation === 'string' && patch.explanation.trim()
        ? { explanation: patch.explanation.trim() }
        : {}),
    };

    try {
      const validated = validateQuestionItem(mergedRaw, targetIdx, bank.id);
      nextQuestions[targetIdx] = validated;
      appliedCount += 1;
    } catch {
      skippedIds.push(current.id);
    }
  }

  return {
    bank: {
      ...bank,
      updatedAt: nowIso,
      questions: nextQuestions,
    },
    appliedCount,
    skippedIds,
  };
}

function normalizeSyncSettings(raw?: Partial<SyncSettings> | null): SyncSettings | undefined {
  if (!raw) return undefined;
  const code = typeof raw.code === 'string' ? raw.code.trim() : '';
  const serverUrl =
    typeof raw.serverUrl === 'string' ? raw.serverUrl.trim().replace(/\/+$/, '') : '';
  const lastSyncedAt =
    typeof raw.lastSyncedAt === 'string' && raw.lastSyncedAt.trim()
      ? raw.lastSyncedAt.trim()
      : undefined;
  const autoSync = typeof raw.autoSync === 'boolean' ? raw.autoSync : undefined;
  if (!code && !serverUrl && !lastSyncedAt && autoSync === undefined) return undefined;
  return {
    code,
    serverUrl,
    ...(lastSyncedAt ? { lastSyncedAt } : {}),
    ...(autoSync !== undefined ? { autoSync } : {}),
  };
}

function normalizeUpdateSettings(raw?: Partial<UpdateSettings> | null): UpdateSettings {
  const autoCheck =
    typeof raw?.autoCheck === 'boolean' ? raw.autoCheck : DEFAULT_UPDATE_SETTINGS.autoCheck;
  const source: UpdateSource =
    raw?.source === 'worker' || raw?.source === 'github' || raw?.source === 'mirror'
      ? raw.source
      : DEFAULT_UPDATE_SETTINGS.source;
  const customProxyUrl = typeof raw?.customProxyUrl === 'string' ? raw.customProxyUrl.trim() : '';
  const lastCheckedAt =
    typeof raw?.lastCheckedAt === 'string' && raw.lastCheckedAt.trim()
      ? raw.lastCheckedAt.trim()
      : undefined;
  const ignoredVersion =
    typeof raw?.ignoredVersion === 'string' && raw.ignoredVersion.trim()
      ? raw.ignoredVersion.trim()
      : undefined;
  return {
    autoCheck,
    source,
    customProxyUrl,
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    ...(ignoredVersion ? { ignoredVersion } : {}),
  };
}

export function normalizeSettings(existing?: Partial<AppSettings> | null): AppSettings {
  if (!existing) return structuredClone(DEFAULT_SETTINGS);
  const sync = normalizeSyncSettings(existing.sync);
  const update = normalizeUpdateSettings(existing.update);
  return {
    ai: {
      baseUrl: existing.ai?.baseUrl ?? DEFAULT_SETTINGS.ai.baseUrl,
      apiKey: existing.ai?.apiKey ?? DEFAULT_SETTINGS.ai.apiKey,
      model: existing.ai?.model ?? DEFAULT_SETTINGS.ai.model,
    },
    wrongBookClearStreak:
      typeof existing.wrongBookClearStreak === 'number'
        ? existing.wrongBookClearStreak
        : DEFAULT_SETTINGS.wrongBookClearStreak,
    instantFeedback:
      typeof existing.instantFeedback === 'boolean'
        ? existing.instantFeedback
        : DEFAULT_SETTINGS.instantFeedback,
    ...(typeof existing.lastBankId === 'string' && existing.lastBankId.trim()
      ? { lastBankId: existing.lastBankId.trim() }
      : {}),
    ...(sync ? { sync } : {}),
    update,
  };
}

export function mergeSettingsPatch(current: AppSettings, patch: Partial<AppSettings>): AppSettings {
  const nextLastBankId =
    patch.lastBankId !== undefined ? patch.lastBankId.trim() || undefined : current.lastBankId;
  const nextSync =
    patch.sync !== undefined
      ? normalizeSyncSettings({
          code: patch.sync.code !== undefined ? patch.sync.code : (current.sync?.code ?? ''),
          serverUrl:
            patch.sync.serverUrl !== undefined
              ? patch.sync.serverUrl
              : (current.sync?.serverUrl ?? ''),
          lastSyncedAt:
            patch.sync.lastSyncedAt !== undefined
              ? patch.sync.lastSyncedAt
              : current.sync?.lastSyncedAt,
          autoSync:
            patch.sync.autoSync !== undefined
              ? patch.sync.autoSync
              : current.sync?.autoSync,
        })
      : current.sync;
  const curUpdate = normalizeUpdateSettings(current.update);
  const nextUpdate =
    patch.update !== undefined
      ? normalizeUpdateSettings({
          autoCheck:
            patch.update.autoCheck !== undefined ? patch.update.autoCheck : curUpdate.autoCheck,
          source: patch.update.source !== undefined ? patch.update.source : curUpdate.source,
          customProxyUrl:
            patch.update.customProxyUrl !== undefined
              ? patch.update.customProxyUrl
              : curUpdate.customProxyUrl,
          lastCheckedAt:
            patch.update.lastCheckedAt !== undefined
              ? patch.update.lastCheckedAt
              : curUpdate.lastCheckedAt,
          ignoredVersion:
            patch.update.ignoredVersion !== undefined
              ? patch.update.ignoredVersion
              : curUpdate.ignoredVersion,
        })
      : curUpdate;
  return {
    ai: {
      baseUrl: patch.ai?.baseUrl !== undefined ? patch.ai.baseUrl.trim() : current.ai.baseUrl,
      apiKey: patch.ai?.apiKey !== undefined ? patch.ai.apiKey.trim() : current.ai.apiKey,
      model: patch.ai?.model !== undefined ? patch.ai.model.trim() : current.ai.model,
    },
    wrongBookClearStreak:
      typeof patch.wrongBookClearStreak === 'number'
        ? Math.max(0, Math.min(10, Math.floor(patch.wrongBookClearStreak)))
        : current.wrongBookClearStreak,
    instantFeedback:
      typeof patch.instantFeedback === 'boolean' ? patch.instantFeedback : current.instantFeedback,
    ...(nextLastBankId ? { lastBankId: nextLastBankId } : {}),
    ...(nextSync ? { sync: nextSync } : {}),
    update: nextUpdate,
  };
}

export function computeBankStats(bank: QuestionBank, progress: BankProgress): BankSummary {
  const total = bank.questions.length;
  let attempted = 0;
  let masteredCount = 0;
  let totalCorrect = 0;
  let totalAttempts = 0;
  let wrongCount = 0;
  let markedCount = 0;
  let aiAnswerCount = 0;
  const typeCounts: Partial<Record<QuestionType, number>> = {};

  const chapterMap = new Map<
    string,
    { total: number; attempted: number; correct: number; wrongInBook: number; marked: number; attempts: number }
  >();

  for (const q of bank.questions) {
    typeCounts[q.type] = (typeCounts[q.type] ?? 0) + 1;
    if (q.answerSource === 'ai') aiAnswerCount += 1;
    const rec = progress.records[q.id];
    const isAttempted = Boolean(rec && rec.attempts > 0);
    if (isAttempted && rec) {
      attempted += 1;
      totalCorrect += rec.correctCount;
      totalAttempts += rec.attempts;
      if (rec.consecutiveCorrect >= 2 && !rec.inWrongBook) {
        masteredCount += 1;
      }
    }
    if (rec?.inWrongBook) wrongCount += 1;
    if (rec?.marked) markedCount += 1;

    for (const tag of q.tags) {
      const entry = chapterMap.get(tag) ?? {
        total: 0,
        attempted: 0,
        correct: 0,
        wrongInBook: 0,
        marked: 0,
        attempts: 0,
      };
      entry.total += 1;
      if (isAttempted && rec) {
        entry.attempted += 1;
        entry.correct += rec.correctCount;
        entry.attempts += rec.attempts;
      }
      if (rec?.inWrongBook) entry.wrongInBook += 1;
      if (rec?.marked) entry.marked += 1;
      chapterMap.set(tag, entry);
    }
  }

  const chapters: ChapterStat[] = Array.from(chapterMap.entries())
    .sort(([a], [b]) => compareChapterTags(a, b))
    .map(([tag, s]) => ({
      tag,
      total: s.total,
      attempted: s.attempted,
      correct: s.correct,
      wrongInBook: s.wrongInBook,
      marked: s.marked,
      accuracy: s.attempts > 0 ? Math.round((s.correct / s.attempts) * 100) : 0,
    }));

  return {
    id: bank.id,
    title: bank.title,
    description: bank.description,
    sourceFile: bank.sourceFile,
    total,
    attempted,
    masteredCount,
    wrongCount,
    markedCount,
    aiAnswerCount,
    accuracy: totalAttempts > 0 ? Math.round((totalCorrect / totalAttempts) * 100) : 0,
    typeCounts,
    chapters,
    createdAt: bank.createdAt,
    updatedAt: bank.updatedAt,
  };
}

export function normalizeFillText(s: string): string {
  return s
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[，。、；：！？,.;:!?《》“”"'()（）]+|[，。、；：！？,.;:!?《》“”"'()（）]+$/g, '');
}

export function evaluateAnswer(
  question: Question,
  answer?: string | string[],
  selfGrade?: SelfGrade,
  overrideCorrect?: boolean,
): boolean {
  if (typeof overrideCorrect === 'boolean') return overrideCorrect;

  if (question.type === 'short_answer') {
    return selfGrade === 'know';
  }

  if (question.type === 'single_choice' || question.type === 'true_false') {
    const expectedRaw = Array.isArray(question.answer)
      ? question.answer[0] ?? ''
      : question.answer;
    const actualRaw = Array.isArray(answer) ? answer[0] ?? '' : String(answer ?? '');
    const expected =
      question.type === 'true_false'
        ? normalizeTrueFalseAnswer(expectedRaw)
        : expectedRaw.trim().toUpperCase();
    const actual =
      question.type === 'true_false'
        ? normalizeTrueFalseAnswer(actualRaw)
        : actualRaw.trim().toUpperCase();
    return Boolean(expected) && actual === expected;
  }

  if (question.type === 'multiple_choice') {
    const expectedList = normalizeMultipleChoiceAnswer(question.answer);
    const actualList = normalizeMultipleChoiceAnswer(answer ?? '');
    const expectedSet = new Set(expectedList);
    const actualSet = new Set(actualList);
    if (expectedSet.size !== actualSet.size) return false;
    for (const item of expectedSet) {
      if (!actualSet.has(item)) return false;
    }
    return expectedSet.size > 0;
  }

  if (question.type === 'fill_blank') {
    const expectedList = Array.isArray(question.answer) ? question.answer : [question.answer];
    const actualList = Array.isArray(answer) ? answer : [String(answer ?? '')];
    if (expectedList.length !== actualList.length) return false;
    return expectedList.every((exp, i) => {
      const actualNorm = normalizeFillText(String(actualList[i] ?? ''));
      if (!actualNorm) return false;
      const aliases = exp
        .split('|')
        .map((part) => normalizeFillText(part))
        .filter(Boolean);
      return aliases.includes(actualNorm);
    });
  }

  return false;
}

export function emptyQuestionProgress(): QuestionProgress {
  return {
    attempts: 0,
    correctCount: 0,
    wrongCount: 0,
    consecutiveCorrect: 0,
    inWrongBook: false,
    marked: false,
  };
}

export function applyAnswerToProgress(
  question: Question,
  currentRecord: QuestionProgress | undefined,
  payload: {
    answer?: string | string[];
    isCorrect?: boolean;
    selfGrade?: SelfGrade;
    mode?: string;
  },
  settings: AppSettings,
  nowIso = new Date().toISOString(),
): SubmitAnswerResult {
  const rec: QuestionProgress = { ...emptyQuestionProgress(), ...(currentRecord ?? {}) };
  const isCorrect = evaluateAnswer(question, payload.answer, payload.selfGrade, payload.isCorrect);

  rec.attempts += 1;
  if (payload.answer !== undefined) rec.lastAnswer = payload.answer;
  if (payload.selfGrade !== undefined) rec.lastSelfGrade = payload.selfGrade;
  rec.lastAnsweredAt = nowIso;
  rec.updatedAt = nowIso;

  if (isCorrect) {
    rec.correctCount += 1;
    rec.consecutiveCorrect += 1;
    if (
      rec.inWrongBook &&
      settings.wrongBookClearStreak > 0 &&
      rec.consecutiveCorrect >= settings.wrongBookClearStreak
    ) {
      rec.inWrongBook = false;
    }
  } else {
    rec.wrongCount += 1;
    rec.consecutiveCorrect = 0;
    rec.inWrongBook = true;
  }

  return {
    progress: rec,
    isCorrect,
    correctAnswer: question.answer,
  };
}

export function applyOverrideToProgress(
  currentRecord: QuestionProgress | undefined,
  isCorrect: boolean,
  settings: AppSettings,
  nowIso = new Date().toISOString(),
): { progress: QuestionProgress; isCorrect: boolean } {
  const rec: QuestionProgress = { ...emptyQuestionProgress(), ...(currentRecord ?? {}) };
  rec.updatedAt = nowIso;

  if (isCorrect) {
    if (rec.wrongCount > 0) rec.wrongCount -= 1;
    rec.correctCount += 1;
    rec.consecutiveCorrect += 1;
    if (
      rec.inWrongBook &&
      (settings.wrongBookClearStreak === 0 || rec.consecutiveCorrect >= settings.wrongBookClearStreak)
    ) {
      rec.inWrongBook = false;
    }
  } else {
    if (rec.correctCount > 0) rec.correctCount -= 1;
    rec.wrongCount += 1;
    rec.consecutiveCorrect = 0;
    rec.inWrongBook = true;
  }

  return { progress: rec, isCorrect };
}

export function applyPatchToProgress(
  currentRecord: QuestionProgress | undefined,
  patch: Partial<Pick<QuestionProgress, 'marked' | 'inWrongBook' | 'aiExplanation' | 'userNote'>>,
  nowIso = new Date().toISOString(),
): QuestionProgress {
  const rec: QuestionProgress = { ...emptyQuestionProgress(), ...(currentRecord ?? {}) };

  if (typeof patch.marked === 'boolean') rec.marked = patch.marked;
  if (typeof patch.inWrongBook === 'boolean') {
    rec.inWrongBook = patch.inWrongBook;
    if (!patch.inWrongBook) rec.consecutiveCorrect = 0;
  }
  if (typeof patch.aiExplanation === 'string') rec.aiExplanation = patch.aiExplanation;
  if (typeof patch.userNote === 'string') rec.userNote = patch.userNote;
  rec.updatedAt = nowIso;

  return rec;
}

/**
 * Compute sampling weight for smart spaced-repetition-like random draw:
 * - Unseen: 1.0
 * - In wrong book or recently missed (consecutiveCorrect === 0): 1.5 (resets immediately on miss)
 * - Consecutive correct k >= 1: max(0.05, 0.4^k) -> 0.40, 0.16, 0.064, 0.05...
 */
export function computeQuestionWeight(rec?: QuestionProgress): number {
  if (!rec || rec.attempts === 0) return 1.0;
  if (rec.inWrongBook || rec.consecutiveCorrect <= 0) return 1.5;
  return Math.max(0.05, Math.pow(0.4, rec.consecutiveCorrect));
}

function fisherYatesShuffle<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Efraimidis-Spirakis weighted random sampling without replacement.
 */
export function weightedShuffle<T>(items: T[], getWeight: (item: T) => number): T[] {
  const keyed = items.map((item) => {
    const w = Math.max(0.001, getWeight(item));
    const u = Math.max(1e-12, Math.random());
    return { item, key: Math.pow(u, 1 / w) };
  });
  keyed.sort((a, b) => b.key - a.key);
  return keyed.map((k) => k.item);
}

export function drawQuestionsFromBank(
  bank: QuestionBank,
  progress: BankProgress,
  opts: DrawOptions,
): Question[] {
  let pool = bank.questions;

  if (opts.tags && opts.tags.length > 0) {
    const tagSet = new Set(opts.tags);
    pool = pool.filter((q) => q.tags.some((t) => tagSet.has(t)));
  }

  if (opts.types && opts.types.length > 0) {
    const typeSet = new Set(opts.types);
    pool = pool.filter((q) => typeSet.has(q.type));
  }

  let ordered: Question[];

  if (opts.mode === 'sequential') {
    ordered = [...pool];
  } else if (opts.mode === 'wrong') {
    const wrongPool = pool.filter((q) => progress.records[q.id]?.inWrongBook);
    ordered = weightedShuffle(
      wrongPool,
      (q) => 1 + (progress.records[q.id]?.wrongCount ?? 1) * 0.35,
    );
  } else if (opts.mode === 'marked') {
    const markedPool = pool.filter((q) => progress.records[q.id]?.marked);
    ordered = weightedShuffle(markedPool, (q) => computeQuestionWeight(progress.records[q.id]));
  } else if (opts.mode === 'unseen') {
    const unseen = pool.filter((q) => !progress.records[q.id] || progress.records[q.id].attempts === 0);
    const seen = pool.filter((q) => progress.records[q.id] && progress.records[q.id].attempts > 0);
    if (unseen.length > 0) {
      const shuffledUnseen = fisherYatesShuffle(unseen);
      const weightedSeen = weightedShuffle(seen, (q) => computeQuestionWeight(progress.records[q.id]));
      ordered = [...shuffledUnseen, ...weightedSeen];
    } else {
      ordered = weightedShuffle(pool, (q) => computeQuestionWeight(progress.records[q.id]));
    }
  } else {
    ordered = weightedShuffle(pool, (q) => computeQuestionWeight(progress.records[q.id]));
  }

  if (opts.count && opts.count > 0) {
    return ordered.slice(0, opts.count);
  }
  return ordered;
}

// ============================================================================
// Image Token & Asset Collision Helpers (Browser-safe)
// ============================================================================

export function rewriteTextImageTokens(text: string, idMap: Map<string, string>): string {
  if (!text || idMap.size === 0) return text;
  return text.replace(/\[\[IMG:([^\]]+)\]\]/g, (full, rawId: string) => {
    const trimmed = rawId.trim();
    const mapped = idMap.get(trimmed);
    return mapped ? `[[IMG:${mapped}]]` : full;
  });
}

export function rewriteQuestionImageTokens(q: Question, idMap: Map<string, string>): Question {
  if (idMap.size === 0) return q;
  return {
    ...q,
    stem: rewriteTextImageTokens(q.stem, idMap),
    ...(q.options
      ? {
          options: q.options.map((opt) => ({
            ...opt,
            text: rewriteTextImageTokens(opt.text, idMap),
          })),
        }
      : {}),
    answer: Array.isArray(q.answer)
      ? q.answer.map((a) => rewriteTextImageTokens(a, idMap))
      : rewriteTextImageTokens(q.answer, idMap),
    ...(q.explanation ? { explanation: rewriteTextImageTokens(q.explanation, idMap) } : {}),
  };
}

export function allocateNonCollidingAssetNamesFromExisting(
  existingFilenames: string[],
  incoming: Array<{ id: string; filename: string; ext?: string }>,
): {
  idMap: Map<string, string>;
  filenameMap: Map<string, string>;
  remapped: Array<{ oldId: string; oldFilename: string; newId: string; newFilename: string }>;
} {
  const usedStems = new Set<string>();
  const usedFiles = new Set<string>();
  let maxImgNum = 0;

  for (const name of existingFilenames) {
    if (!name) continue;
    usedFiles.add(name.toLowerCase());
    const stem = getFileStem(name);
    usedStems.add(stem.toLowerCase());
    const numMatch = stem.match(/^img_(\d+)$/i);
    if (numMatch) {
      maxImgNum = Math.max(maxImgNum, Number(numMatch[1]));
    }
  }

  const idMap = new Map<string, string>();
  const filenameMap = new Map<string, string>();
  const remapped: Array<{ oldId: string; oldFilename: string; newId: string; newFilename: string }> = [];

  for (const item of incoming) {
    const rawExt = item.ext || getFileExtension(item.filename) || '.png';
    const ext = (rawExt.startsWith('.') ? rawExt : `.${rawExt}`).toLowerCase();
    let newId = item.id;
    let newFilename = item.filename;

    if (usedStems.has(newId.toLowerCase()) || usedFiles.has(newFilename.toLowerCase())) {
      if (/^img_\d+$/i.test(item.id)) {
        do {
          maxImgNum += 1;
          newId = `img_${String(maxImgNum).padStart(2, '0')}`;
          newFilename = `${newId}${ext}`;
        } while (usedStems.has(newId.toLowerCase()) || usedFiles.has(newFilename.toLowerCase()));
      } else {
        let suffix = 2;
        do {
          newId = `${item.id}_${suffix}`;
          newFilename = `${newId}${ext}`;
          suffix += 1;
        } while (usedStems.has(newId.toLowerCase()) || usedFiles.has(newFilename.toLowerCase()));
      }
    } else {
      const numMatch = newId.match(/^img_(\d+)$/i);
      if (numMatch) {
        maxImgNum = Math.max(maxImgNum, Number(numMatch[1]));
      }
    }

    usedStems.add(newId.toLowerCase());
    usedFiles.add(newFilename.toLowerCase());

    if (newId !== item.id || newFilename !== item.filename) {
      idMap.set(item.id, newId);
      idMap.set(item.filename, newFilename);
    }
    filenameMap.set(item.filename, newFilename);
    remapped.push({
      oldId: item.id,
      oldFilename: item.filename,
      newId,
      newFilename,
    });
  }

  return { idMap, filenameMap, remapped };
}

export function normalizeSourceDocuments(index: BankSourceIndex): SourceDocumentIndex[] {
  if (Array.isArray(index.documents) && index.documents.length > 0) {
    return index.documents;
  }
  return [
    {
      fileName: index.fileName,
      createdAt: index.createdAt,
      paragraphs: index.paragraphs ?? [],
      images: index.images ?? [],
    },
  ];
}

function normalizeForMatch(text: string): string {
  return text
    .replace(/\[\[IMG:[^\]]+\]\]/g, '')
    .replace(/\[#?P\d+\]/gi, '')
    .replace(/[\s\p{P}]+/gu, '')
    .toLowerCase();
}

function bigramOverlapScore(a: string, b: string): number {
  if (!a || !b) return 0;
  if (b.includes(a.slice(0, Math.min(18, a.length))) && a.length >= 6) return 0.95;
  if (a.includes(b.slice(0, Math.min(18, b.length))) && b.length >= 6) return 0.85;
  if (a.length < 2 || b.length < 2) return 0;
  const setA = new Set<string>();
  for (let i = 0; i < a.length - 1; i += 1) setA.add(a.slice(i, i + 2));
  let hit = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    if (setA.has(b.slice(i, i + 2))) hit += 1;
  }
  return hit / Math.max(1, Math.min(setA.size, b.length - 1));
}

export function findBestParagraphIndex(
  stem: string,
  paragraphs: Array<{ index: number; text: string }>,
): number | undefined {
  const normStem = normalizeForMatch(stem).slice(0, 60);
  if (normStem.length < 4) return undefined;

  let bestIdx: number | undefined;
  let bestScore = 0.28;
  for (const p of paragraphs) {
    const normP = normalizeForMatch(p.text);
    if (!normP) continue;
    const score = bigramOverlapScore(normStem, normP);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = p.index;
      if (score >= 0.94) break;
    }
  }
  return bestIdx;
}

// ============================================================================
// Per-Question Progress Merge & Snapshot Validation (Cross-Device Sync Core)
// ============================================================================

export function getRecordTimestamp(rec?: QuestionProgress): number {
  if (!rec) return 0;
  const raw = rec.updatedAt ?? rec.lastAnsweredAt;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sanitizeQuestionProgressRecord(raw: unknown): QuestionProgress | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const rec: QuestionProgress = {
    attempts: typeof r.attempts === 'number' && Number.isFinite(r.attempts) ? Math.max(0, Math.floor(r.attempts)) : 0,
    correctCount:
      typeof r.correctCount === 'number' && Number.isFinite(r.correctCount)
        ? Math.max(0, Math.floor(r.correctCount))
        : 0,
    wrongCount:
      typeof r.wrongCount === 'number' && Number.isFinite(r.wrongCount)
        ? Math.max(0, Math.floor(r.wrongCount))
        : 0,
    consecutiveCorrect:
      typeof r.consecutiveCorrect === 'number' && Number.isFinite(r.consecutiveCorrect)
        ? Math.max(0, Math.floor(r.consecutiveCorrect))
        : 0,
    inWrongBook: Boolean(r.inWrongBook),
    marked: Boolean(r.marked),
  };
  if (typeof r.lastAnswer === 'string' || Array.isArray(r.lastAnswer)) {
    rec.lastAnswer = Array.isArray(r.lastAnswer)
      ? r.lastAnswer.map((x) => String(x))
      : r.lastAnswer;
  }
  if (r.lastSelfGrade === 'know' || r.lastSelfGrade === 'fuzzy' || r.lastSelfGrade === 'forgot') {
    rec.lastSelfGrade = r.lastSelfGrade;
  }
  if (typeof r.lastAnsweredAt === 'string' && r.lastAnsweredAt.trim()) {
    rec.lastAnsweredAt = r.lastAnsweredAt.trim();
  }
  if (typeof r.updatedAt === 'string' && r.updatedAt.trim()) {
    rec.updatedAt = r.updatedAt.trim();
  }
  if (typeof r.aiExplanation === 'string' && r.aiExplanation.trim()) {
    rec.aiExplanation = r.aiExplanation;
  }
  if (typeof r.userNote === 'string' && r.userNote.trim()) {
    rec.userNote = r.userNote;
  }
  return rec;
}

export function mergeQuestionProgress(
  localRec: QuestionProgress | undefined,
  remoteRec: QuestionProgress | undefined,
): { record: QuestionProgress; winner: 'local' | 'remote' | 'merged' } {
  if (!localRec && remoteRec) {
    return { record: { ...remoteRec }, winner: 'remote' };
  }
  if (localRec && !remoteRec) {
    return { record: { ...localRec }, winner: 'local' };
  }
  if (!localRec || !remoteRec) {
    return { record: emptyQuestionProgress(), winner: 'local' };
  }

  const localTs = getRecordTimestamp(localRec);
  const remoteTs = getRecordTimestamp(remoteRec);

  if (remoteTs > localTs) {
    const merged: QuestionProgress = {
      ...remoteRec,
      ...(!remoteRec.aiExplanation && localRec.aiExplanation
        ? { aiExplanation: localRec.aiExplanation }
        : {}),
      ...(!remoteRec.userNote && localRec.userNote ? { userNote: localRec.userNote } : {}),
    };
    return { record: merged, winner: 'remote' };
  }

  if (localTs > remoteTs) {
    let filled = false;
    const merged: QuestionProgress = { ...localRec };
    if (!merged.aiExplanation && remoteRec.aiExplanation) {
      merged.aiExplanation = remoteRec.aiExplanation;
      filled = true;
    }
    if (!merged.userNote && remoteRec.userNote) {
      merged.userNote = remoteRec.userNote;
      filled = true;
    }
    return { record: merged, winner: filled ? 'merged' : 'local' };
  }

  // Equal or missing timestamps: pick record with higher attempts (tie-break local), preserve annotations & union mark
  const useRemoteBase = remoteRec.attempts > localRec.attempts;
  const base = useRemoteBase ? remoteRec : localRec;
  const other = useRemoteBase ? localRec : remoteRec;
  const merged: QuestionProgress = {
    ...base,
    marked: Boolean(localRec.marked || remoteRec.marked),
    ...(base.aiExplanation || other.aiExplanation
      ? { aiExplanation: base.aiExplanation || other.aiExplanation }
      : {}),
    ...(base.userNote || other.userNote ? { userNote: base.userNote || other.userNote } : {}),
  };
  const changed =
    useRemoteBase ||
    merged.marked !== localRec.marked ||
    merged.aiExplanation !== localRec.aiExplanation ||
    merged.userNote !== localRec.userNote;
  return { record: merged, winner: changed ? 'merged' : 'local' };
}

export function mergeBankProgress(
  local: BankProgress,
  remote: BankProgress,
  nowIso = new Date().toISOString(),
): {
  progress: BankProgress;
  addedCount: number;
  updatedCount: number;
  keptLocalCount: number;
} {
  const allIds = new Set<string>([
    ...Object.keys(local.records ?? {}),
    ...Object.keys(remote.records ?? {}),
  ]);

  const records: Record<string, QuestionProgress> = {};
  let addedCount = 0;
  let updatedCount = 0;
  let keptLocalCount = 0;

  for (const qid of allIds) {
    const l = local.records?.[qid];
    const r = remote.records?.[qid];
    if (!l && r) {
      records[qid] = { ...r };
      addedCount += 1;
      continue;
    }
    if (l && !r) {
      records[qid] = { ...l };
      keptLocalCount += 1;
      continue;
    }
    const res = mergeQuestionProgress(l, r);
    records[qid] = res.record;
    if (res.winner === 'remote' || res.winner === 'merged') {
      updatedCount += 1;
    } else {
      keptLocalCount += 1;
    }
  }

  return {
    progress: {
      bankId: local.bankId,
      updatedAt: nowIso,
      records,
    },
    addedCount,
    updatedCount,
    keptLocalCount,
  };
}

export function validateProgressSnapshot(raw: unknown): ProgressSnapshot {
  if (!raw || typeof raw !== 'object') {
    throw new Error('进度文件格式无效（需要 JSON 对象）。');
  }
  const obj = raw as Record<string, unknown>;
  const now = new Date().toISOString();

  // Tolerate a single BankProgress object { bankId, records }
  if (typeof obj.bankId === 'string' && obj.records && typeof obj.records === 'object') {
    const bankId = sanitizeBankId(obj.bankId);
    const cleanRecords: Record<string, QuestionProgress> = {};
    for (const [qid, rec] of Object.entries(obj.records as Record<string, unknown>)) {
      const sanitized = sanitizeQuestionProgressRecord(rec);
      if (sanitized) cleanRecords[qid] = sanitized;
    }
    return {
      format: 'quizflow-progress-v1',
      exportedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : now,
      banks: {
        [bankId]: {
          bankId,
          updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : now,
          records: cleanRecords,
        },
      },
    };
  }

  if (obj.format !== 'quizflow-progress-v1' || !obj.banks || typeof obj.banks !== 'object') {
    throw new Error('不支持的进度备份格式，请选择 QuizFlow 导出的进度备份 .json 文件。');
  }

  const banks: Record<string, BankProgress> = {};
  for (const [rawBankId, rawProg] of Object.entries(obj.banks as Record<string, unknown>)) {
    if (!rawProg || typeof rawProg !== 'object') continue;
    const p = rawProg as Record<string, unknown>;
    const bankId = sanitizeBankId(typeof p.bankId === 'string' ? p.bankId : rawBankId);
    const rawRecords = p.records && typeof p.records === 'object' ? (p.records as Record<string, unknown>) : {};
    const cleanRecords: Record<string, QuestionProgress> = {};
    for (const [qid, rec] of Object.entries(rawRecords)) {
      const sanitized = sanitizeQuestionProgressRecord(rec);
      if (sanitized) cleanRecords[qid] = sanitized;
    }
    banks[bankId] = {
      bankId,
      updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : now,
      records: cleanRecords,
    };
  }

  return {
    format: 'quizflow-progress-v1',
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : now,
    banks,
  };
}

// ============================================================================
// Cloud Sync Code Helpers (Browser + Node + Cloudflare Worker)
// ============================================================================

export const SYNC_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizeSyncCode(raw: string): string {
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

export function validateSyncCode(raw: string): string {
  const code = normalizeSyncCode(raw);
  const alnumCount = code.replace(/-/g, '').length;
  if (
    code.length < 12 ||
    code.length > 64 ||
    !/^[A-Z0-9-]+$/.test(code) ||
    alnumCount < 12
  ) {
    throw new Error('同步码格式无效：需包含至少 12 位字母或数字（可含短横线）。');
  }
  return code;
}

export function generateSyncCode(): string {
  const bytes = new Uint8Array(16);
  if (!globalThis.crypto?.getRandomValues) {
    throw new Error('当前环境不支持安全随机数生成。');
  }
  globalThis.crypto.getRandomValues(bytes);
  let chars = '';
  for (let i = 0; i < bytes.length; i += 1) {
    chars += SYNC_CODE_ALPHABET[bytes[i] & 31];
  }
  return `QF-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}
