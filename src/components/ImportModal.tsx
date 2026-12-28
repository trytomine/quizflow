import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Compass,
  Copy,
  Crop,
  Download,
  FileJson,
  FilePlus2,
  FileText,
  ImageIcon,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  BankSummary,
  DocxImageInfo,
  DocxParagraph,
  DocxSessionSummary,
  ImportAuditResult,
  PdfBatchPlan,
  PdfNormalizedRect,
  Question,
  QuestionBank,
  QuestionType,
  SplitStrategy,
} from '../../shared/types';
import { generateBankId } from '../../shared/engine';
import { parseJsonWithLatexRepair } from '../../shared/json-repair';
import { matchAutoFigureId, parsePdfCropToken } from '../../shared/pdf-figures';
import {
  IS_STATIC_MODE,
  analyzeImportSessionQuestionsApi,
  appendImportSessionFilesApi,
  attachAnswerFilesToSessionApi,
  cleanImportChunkWithAiApi,
  commitImportApi,
  deleteImportSessionApi,
  fetchBankDetail,
  fetchCleaningSchemaPromptApi,
  getAnnotatedBundleZipUrl,
  getPdfSliceDownloadUrl,
  importBankJson,
  importBankZipApi,
  rechunkImportSessionApi,
  removeAnswerFileFromSessionApi,
  removeAnswerFileItemFromSessionApi,
  removeImportSessionFileApi,
  reorderAnswerFilesInSessionApi,
  reorderImportSessionFilesApi,
  uploadDocxFilesForImportApi,
  uploadImportSessionImageApi,
  uploadPdfFilesForImportApi,
  validateImportQuestionsApi,
} from '../api';
import {
  buildPdfBatchPlans,
  inspectPdfFromBuffer,
  normalizeImageFileForPdf,
  renderAndCropPdfRegions,
  sortFilesNaturally,
  type NormalizedUploadFile,
  type PdfCropRequest,
} from '../utils/pdfClient';
import { PdfCropModal, type PdfCropResultMeta } from './PdfCropModal';
import { extractImageTokens, RichContent, stripImageTokens } from './RichContent';

interface ImportModalProps {
  open: boolean;
  initialMode?: 'replace' | 'append';
  initialTargetBankId?: string | null;
  existingBanks: BankSummary[];
  aiConfigured: boolean;
  onClose: () => void;
  onImported: (bank: QuestionBank, mode: 'replace' | 'append') => void;
}

type ImportTab = 'docx' | 'json' | 'zip';
type DocxStage = 'upload' | 'handoff' | 'review';
type ReviewFilter = 'all' | 'issues' | 'images' | 'duplicates' | 'ai_answer';

interface StagedBatch {
  batchId: string;
  label: string;
  questions: Question[];
  hasMoreHint?: boolean;
  addedAt: string;
}

interface StagingSnapshot {
  batches: StagedBatch[];
  actionLabel: string;
}

const MAX_UNDO_HISTORY = 30;
const SIZE_PRESETS = [20, 30, 40, 50, 80];
const PART_PRESETS = [2, 3, 4, 6];

const TYPE_LABELS: Record<QuestionType, string> = {
  single_choice: '单选',
  multiple_choice: '多选',
  true_false: '判断',
  fill_blank: '填空',
  short_answer: '简答',
};

function makeBatchId(): string {
  return `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(blob);
  });
}

function isImageUploadFile(file: File): boolean {
  return /\.(?:png|jpe?g|webp|bmp|gif)$/i.test(file.name) || file.type.startsWith('image/');
}

function isPdfUploadFile(file: File): boolean {
  return /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
}

function isWordUploadFile(file: File): boolean {
  return /\.docx?$/i.test(file.name);
}

function chunkFilesByByteBudget(files: File[], maxBytes = 25 * 1024 * 1024): File[][] {
  const chunks: File[][] = [];
  let cur: File[] = [];
  let curBytes = 0;
  for (const f of files) {
    if (cur.length > 0 && curBytes + f.size > maxBytes) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += f.size;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

function deriveDefaultBankTitle(files: File[]): string {
  const first = files[0]?.name.replace(/\.(?:docx?|pdf|png|jpe?g|webp|bmp|gif)$/i, '').trim() || '新题库';
  if (files.length <= 1) return first;
  const cleaned = first
    .replace(/\s*第\s*[一二三四五六七八九十百\d]+\s*[次章讲节单元套份篇回课].*$/, '')
    .trim();
  return cleaned.length >= 2 ? cleaned : first;
}

function normalizeStemKey(stem: string): string {
  return stripImageTokens(stem)
    .toLowerCase()
    .replace(/^\s*(?:第?\s*\d{1,4}\s*[.．、）)\]]|\(\d{1,4}\)|（\d{1,4}）)\s*/, '')
    .replace(/[\s，。、；：！？,.;:!?《》“”"'()（）[\]【】\-_]/g, '');
}

function findDuplicateQuestionIds(questions: Question[]): Set<string> {
  const seen = new Set<string>();
  const dupIds = new Set<string>();
  for (const q of questions) {
    const key = normalizeStemKey(q.stem);
    if (!key) continue;
    if (seen.has(key)) {
      dupIds.add(q.id);
    } else {
      seen.add(key);
    }
  }
  return dupIds;
}

function extractHasMore(obj: Record<string, unknown>): boolean | undefined {
  if (typeof obj.hasMore === 'boolean') return obj.hasMore;
  if (obj.batch && typeof obj.batch === 'object') {
    const b = obj.batch as Record<string, unknown>;
    if (typeof b.hasMore === 'boolean') return b.hasMore;
  }
  return undefined;
}

function parseSingleJsonObject(body: string): {
  questions: unknown[];
  id?: string;
  title?: string;
  description?: string;
  hasMore?: boolean;
} {
  const parsed = parseJsonWithLatexRepair(body);
  if (Array.isArray(parsed)) {
    return { questions: parsed };
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.questions)) {
      return {
        questions: obj.questions,
        id: typeof obj.id === 'string' ? obj.id : undefined,
        title: typeof obj.title === 'string' ? obj.title : undefined,
        description: typeof obj.description === 'string' ? obj.description : undefined,
        hasMore: extractHasMore(obj),
      };
    }
  }
  throw new Error('JSON 中未找到 questions 数组，请检查 AI 输出是否完整。');
}

function tryExtractOutermostJson(text: string): string | null {
  const firstObj = text.indexOf('{');
  const firstArr = text.indexOf('[');
  let start = -1;
  let openCh = '';
  let closeCh = '';
  if (firstObj >= 0 && (firstArr < 0 || firstObj < firstArr)) {
    start = firstObj;
    openCh = '{';
    closeCh = '}';
  } else if (firstArr >= 0) {
    start = firstArr;
    openCh = '[';
    closeCh = ']';
  }
  if (start < 0) return null;
  const end = text.lastIndexOf(closeCh);
  if (end <= start) return null;
  const candidate = text.slice(start, end + 1);
  if (!candidate.startsWith(openCh)) return null;
  return candidate;
}

function formatJsonParseError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (/Unexpected end of JSON|Unterminated string|Expected ',' or/i.test(msg)) {
    return new Error(
      'JSON 不完整（可能是 AI 单次输出过长被截断）。建议调小「每批题数」后重新生成，或让 AI 补全末尾。',
    );
  }
  return err instanceof Error ? err : new Error('JSON 解析失败，请检查格式是否完整。');
}

function parseJsonPayload(raw: string): {
  questions: unknown[];
  id?: string;
  title?: string;
  description?: string;
  hasMore?: boolean;
} {
  const trimmed = raw.trim();
  const fenceMatches = Array.from(trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi));

  if (fenceMatches.length > 0) {
    const mergedQuestions: unknown[] = [];
    let id: string | undefined;
    let title: string | undefined;
    let description: string | undefined;
    let hasMore: boolean | undefined;
    let lastErr: unknown = null;
    let parsedBlocks = 0;

    for (const m of fenceMatches) {
      const body = m[1].trim();
      if (!body) continue;
      try {
        const res = parseSingleJsonObject(body);
        mergedQuestions.push(...res.questions);
        if (!id && res.id) id = res.id;
        if (!title && res.title) title = res.title;
        if (!description && res.description) description = res.description;
        if (typeof res.hasMore === 'boolean') hasMore = res.hasMore;
        parsedBlocks += 1;
      } catch (err) {
        lastErr = err;
      }
    }

    if (parsedBlocks > 0) {
      return { questions: mergedQuestions, id, title, description, hasMore };
    }
    if (lastErr) throw formatJsonParseError(lastErr);
  }

  try {
    return parseSingleJsonObject(trimmed);
  } catch (directErr) {
    const extracted = tryExtractOutermostJson(trimmed);
    if (extracted && extracted !== trimmed) {
      try {
        return parseSingleJsonObject(extracted);
      } catch (extractedErr) {
        throw formatJsonParseError(extractedErr);
      }
    }
    throw formatJsonParseError(directErr);
  }
}

function getBatchParagraphRange(batch: StagedBatch): string | null {
  const nums = batch.questions
    .map((q) => q.source?.paragraphIndex)
    .filter((n): n is number => typeof n === 'number' && n > 0);
  if (nums.length === 0) return null;
  const minP = Math.min(...nums);
  const maxP = Math.max(...nums);
  return minP === maxP ? `P${minP}` : `P${minP}-P${maxP}`;
}

function buildContinuePrompt(opts: {
  batchCount: number;
  totalQuestions: number;
  lastQuestion?: Question;
  splitMode: SplitStrategy;
  batchSize: number;
  partCount: number;
  isWordMode: boolean;
}): string {
  const lastStem = opts.lastQuestion
    ? stripImageTokens(opts.lastQuestion.stem).replace(/\s+/g, ' ').trim().slice(0, 28)
    : '';
  const lastPara = opts.lastQuestion?.source?.paragraphIndex;

  const anchorParts: string[] = [];
  if (lastPara) anchorParts.push(`位于 #P${lastPara}`);
  if (lastStem) anchorParts.push(`「${lastStem}${lastStem.length >= 28 ? '...' : ''}」`);
  const anchorText = anchorParts.length > 0 ? `，最后一道题${anchorParts.join('：')}` : '';

  const nextBatchNum = opts.batchCount + 1;
  let sizeHint = '';
  if (opts.splitMode === 'by_size') {
    sizeHint = `（本批约 ${opts.batchSize} 题）`;
  } else if (opts.splitMode === 'by_parts') {
    sizeHint = `（第 ${nextBatchNum} / ${opts.partCount} 批）`;
  }

  const preserveRule = opts.isWordMode
    ? '严格保持相同 JSON 结构、[[IMG:img_xx]] 图片标记与 [#Pxx] 段落溯源号'
    : '严格保持相同的 QuizFlow JSON 格式';

  return [
    `已收到第 ${opts.batchCount} 批（当前累计 ${opts.totalQuestions} 题${anchorText}）。`,
    `请紧接该题之后继续输出下一批合法 JSON${sizeHint}，${preserveRule}，切勿重复已输出的题目。`,
    '如果本批已包含全部剩余题目，请在 JSON 顶层标注 "hasMore": false；如果后面还有题目，请标注 "hasMore": true。',
  ].join('\n');
}

export function ImportModal({
  open,
  initialMode = 'replace',
  initialTargetBankId = null,
  existingBanks,
  aiConfigured,
  onClose,
  onImported,
}: ImportModalProps) {
  const [tab, setTab] = useState<ImportTab>(IS_STATIC_MODE ? 'zip' : 'docx');
  const [error, setError] = useState<string | null>(null);

  // Unified target destination (shared across Word / JSON / ZIP tabs)
  const [importMode, setImportMode] = useState<'replace' | 'append'>(
    initialMode === 'append' && existingBanks.length > 0 ? 'append' : 'replace',
  );
  const [targetBankId, setTargetBankId] = useState<string>(
    initialTargetBankId && existingBanks.some((b) => b.id === initialTargetBankId)
      ? initialTargetBankId
      : existingBanks[0]?.id ?? '',
  );
  const [targetBankStemKeys, setTargetBankStemKeys] = useState<Set<string>>(() => new Set());

  // Word / PDF state
  const [docxStage, setDocxStage] = useState<DocxStage>('upload');
  const [uploadingDocx, setUploadingDocx] = useState(false);
  const [uploadingIsLegacyDoc, setUploadingIsLegacyDoc] = useState(false);
  const [uploadingIsPdf, setUploadingIsPdf] = useState(false);
  const [session, setSession] = useState<DocxSessionSummary | null>(null);
  const [attachingAnswer, setAttachingAnswer] = useState(false);
  const [mutatingFiles, setMutatingFiles] = useState(false);
  const [pdfSplitMode, setPdfSplitMode] = useState<'files' | 'chapters' | 'by_pages' | 'single'>('chapters');
  const [pdfPagesPerBatch, setPdfPagesPerBatch] = useState<number>(6);
  const [pdfBatchPlans, setPdfBatchPlans] = useState<PdfBatchPlan[]>([]);
  const [copiedPdfBatchIds, setCopiedPdfBatchIds] = useState<Record<string, boolean>>({});
  const [pdfCropTarget, setPdfCropTarget] = useState<{
    questionId: string;
    initialPage: number;
    hintText?: string;
    replaceImgId?: string;
    initialCropRect?: PdfNormalizedRect;
  } | null>(null);
  const [annotatePdfSlices, setAnnotatePdfSlices] = useState<boolean>(true);
  const [autoCroppingStatus, setAutoCroppingStatus] = useState<string | null>(null);
  const [confirmWordAction, setConfirmWordAction] = useState<'discard' | 'replace' | null>(null);
  const [draggingOverWordCard, setDraggingOverWordCard] = useState(false);
  const [draggingOverAnswerCard, setDraggingOverAnswerCard] = useState(false);
  const [wordSplitMode, setWordSplitMode] = useState<SplitStrategy>('single');
  const [wordBatchSize, setWordBatchSize] = useState<number>(40);
  const [wordPartCount, setWordPartCount] = useState<number>(2);
  const [rechunking, setRechunking] = useState(false);
  const [copiedAnnotatedPrompt, setCopiedAnnotatedPrompt] = useState(false);
  const [copiedWordContinue, setCopiedWordContinue] = useState(false);
  const [showTextChunks, setShowTextChunks] = useState(false);
  const [copiedChunks, setCopiedChunks] = useState<Record<number, boolean>>({});
  const [aiCleaning, setAiCleaning] = useState(false);
  const [aiCleanStatus, setAiCleanStatus] = useState<string | null>(null);
  const [batchJsonInput, setBatchJsonInput] = useState('');
  const [analyzing, setAnalyzing] = useState(false);

  // Word batch-tracked staging & undo stack
  const [wordBatches, setWordBatches] = useState<StagedBatch[]>([]);
  const [wordUndoStack, setWordUndoStack] = useState<StagingSnapshot[]>([]);
  const [audit, setAudit] = useState<ImportAuditResult | null>(null);
  const [sessionParagraphs, setSessionParagraphs] = useState<DocxParagraph[]>([]);
  const [sessionImages, setSessionImages] = useState<DocxImageInfo[]>([]);
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const [showUnusedTray, setShowUnusedTray] = useState(false);
  const [activeDrawerQid, setActiveDrawerQid] = useState<string | null>(null);
  const [pastingQid, setPastingQid] = useState<string | null>(null);
  const [wordToast, setWordToast] = useState<string | null>(null);

  // Commit metadata (Word tab)
  const [bankTitle, setBankTitle] = useState('');
  const [committing, setCommitting] = useState(false);

  // JSON tab state (multi-batch + undo + preview)
  const [jsonText, setJsonText] = useState('');
  const [loadedJsonFile, setLoadedJsonFile] = useState<{ name: string; size: number } | null>(null);
  const [jsonBatches, setJsonBatches] = useState<StagedBatch[]>([]);
  const [jsonUndoStack, setJsonUndoStack] = useState<StagingSnapshot[]>([]);
  const [jsonSplitMode, setJsonSplitMode] = useState<SplitStrategy>('single');
  const [jsonBatchSize, setJsonBatchSize] = useState<number>(50);
  const [jsonPartCount, setJsonPartCount] = useState<number>(2);
  const [jsonBankTitle, setJsonBankTitle] = useState('');
  const [jsonShowPreview, setJsonShowPreview] = useState(false);
  const [copiedGeneralPrompt, setCopiedGeneralPrompt] = useState(false);
  const [copiedJsonContinue, setCopiedJsonContinue] = useState(false);
  const [validatingJson, setValidatingJson] = useState(false);
  const [submittingJson, setSubmittingJson] = useState(false);
  const [jsonToast, setJsonToast] = useState<string | null>(null);

  // ZIP tab state
  const [selectedZipFile, setSelectedZipFile] = useState<File | null>(null);
  const [draggingOverZipCard, setDraggingOverZipCard] = useState(false);
  const [submittingZip, setSubmittingZip] = useState(false);

  const docxInputRef = useRef<HTMLInputElement>(null);
  const addQuestionFilesInputRef = useRef<HTMLInputElement>(null);
  const answerFileInputRef = useRef<HTMLInputElement>(null);
  const appendAnswerFilesInputRef = useRef<HTMLInputElement>(null);
  const jsonFileRef = useRef<HTMLInputElement>(null);
  const zipFileRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const uploadSeqRef = useRef(0);

  const previewQuestions = useMemo(
    () => wordBatches.flatMap((b) => b.questions),
    [wordBatches],
  );

  const questionToBatchLabel = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of wordBatches) {
      for (const q of b.questions) map.set(q.id, b.label);
    }
    return map;
  }, [wordBatches]);

  const wordDuplicateIds = useMemo(
    () => findDuplicateQuestionIds(previewQuestions),
    [previewQuestions],
  );

  const wordExistingDupIds = useMemo(() => {
    const dup = new Set<string>();
    if (importMode !== 'append' || targetBankStemKeys.size === 0) return dup;
    for (const q of previewQuestions) {
      const key = normalizeStemKey(q.stem);
      if (key && targetBankStemKeys.has(key)) dup.add(q.id);
    }
    return dup;
  }, [previewQuestions, importMode, targetBankStemKeys]);

  const wordAllDupIds = useMemo(() => {
    const combined = new Set(wordDuplicateIds);
    for (const id of wordExistingDupIds) combined.add(id);
    return combined;
  }, [wordDuplicateIds, wordExistingDupIds]);

  const wordAiAnswerCount = useMemo(
    () => previewQuestions.filter((q) => q.answerSource === 'ai').length,
    [previewQuestions],
  );

  const jsonPreviewQuestions = useMemo(
    () => jsonBatches.flatMap((b) => b.questions),
    [jsonBatches],
  );

  const jsonDuplicateIds = useMemo(
    () => findDuplicateQuestionIds(jsonPreviewQuestions),
    [jsonPreviewQuestions],
  );

  const jsonExistingDupIds = useMemo(() => {
    const dup = new Set<string>();
    if (importMode !== 'append' || targetBankStemKeys.size === 0) return dup;
    for (const q of jsonPreviewQuestions) {
      const key = normalizeStemKey(q.stem);
      if (key && targetBankStemKeys.has(key)) dup.add(q.id);
    }
    return dup;
  }, [jsonPreviewQuestions, importMode, targetBankStemKeys]);

  const jsonAllDupIds = useMemo(() => {
    const combined = new Set(jsonDuplicateIds);
    for (const id of jsonExistingDupIds) combined.add(id);
    return combined;
  }, [jsonDuplicateIds, jsonExistingDupIds]);

  const jsonAiAnswerCount = useMemo(
    () => jsonPreviewQuestions.filter((q) => q.answerSource === 'ai').length,
    [jsonPreviewQuestions],
  );

  const wordCoverage = useMemo(() => {
    const nums = previewQuestions
      .map((q) => q.source?.paragraphIndex)
      .filter((n): n is number => typeof n === 'number' && n > 0);
    if (nums.length === 0) return null;
    const minP = Math.min(...nums);
    const maxP = Math.max(...nums);
    const totalP = session?.paragraphCount ?? 0;
    const pct = totalP > 0 ? Math.min(100, Math.round((maxP / totalP) * 100)) : 0;
    return { minP, maxP, totalP, pct };
  }, [previewQuestions, session?.paragraphCount]);

  // Sync unified mode & target bank whenever modal opens
  useEffect(() => {
    if (!open) return;
    setError(null);
    const canAppend = existingBanks.length > 0;
    setImportMode(initialMode === 'append' && canAppend ? 'append' : 'replace');
    const preferred =
      initialTargetBankId && existingBanks.some((b) => b.id === initialTargetBankId)
        ? initialTargetBankId
        : existingBanks[0]?.id ?? '';
    setTargetBankId(preferred);
  }, [open, initialMode, initialTargetBankId, existingBanks]);

  // Keep targetBankId valid if banks list changes while open
  useEffect(() => {
    if (existingBanks.length === 0) {
      setImportMode('replace');
      setTargetBankId('');
    } else if (!existingBanks.some((b) => b.id === targetBankId)) {
      setTargetBankId(existingBanks[0].id);
    }
  }, [existingBanks, targetBankId]);

  // Load existing target bank's question stem keys in append mode for duplicate detection
  useEffect(() => {
    if (!open || importMode !== 'append' || !targetBankId) {
      setTargetBankStemKeys(new Set());
      return;
    }
    let cancelled = false;
    fetchBankDetail(targetBankId)
      .then((detail) => {
        if (cancelled) return;
        const keys = new Set<string>();
        for (const q of detail.bank.questions) {
          const k = normalizeStemKey(q.stem);
          if (k) keys.add(k);
        }
        setTargetBankStemKeys(keys);
      })
      .catch(() => {
        if (!cancelled) setTargetBankStemKeys(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, [open, importMode, targetBankId]);

  // Listen to Ctrl+V when in handoff stage to quickly attach pasted answer screenshots
  useEffect(() => {
    if (
      !open ||
      tab !== 'docx' ||
      docxStage !== 'handoff' ||
      !session ||
      uploadingDocx ||
      attachingAnswer
    ) {
      return;
    }
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageBlobs: Blob[] = [];
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) imageBlobs.push(blob);
        }
      }
      if (imageBlobs.length === 0) return;
      e.preventDefault();
      const existingCount = session.answerFile?.files?.length ?? (session.answerFile ? 1 : 0);
      const files = imageBlobs.map(
        (blob, idx) =>
          new File([blob], `答案截图_${existingCount + idx + 1}.png`, {
            type: blob.type || 'image/png',
          }),
      );
      void handleAttachAnswerFiles(files, 'append');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab, docxStage, session, uploadingDocx, attachingAnswer]);

  // Listen to Ctrl+V when a question's source/image drawer is open in Stage 3
  useEffect(() => {
    if (!open || tab !== 'docx' || docxStage !== 'review' || !activeDrawerQid || !session) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            void handlePasteImageIntoPreviewQuestion(activeDrawerQid, blob);
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab, docxStage, activeDrawerQid, session, wordBatches]);

  const issueIdSet = useMemo(() => {
    const s = new Set<string>();
    if (!audit) return s;
    for (const id of audit.todoQuestionIds) s.add(id);
    for (const ref of audit.missingImageRefs) s.add(ref.questionId);
    for (const ref of audit.unsupportedImageRefs) s.add(ref.questionId);
    return s;
  }, [audit]);

  const filteredPreviewQuestions = useMemo(() => {
    return previewQuestions.filter((q) => {
      if (reviewFilter === 'issues') return issueIdSet.has(q.id);
      if (reviewFilter === 'duplicates') return wordAllDupIds.has(q.id);
      if (reviewFilter === 'ai_answer') return q.answerSource === 'ai';
      if (reviewFilter === 'images') {
        return (
          extractImageTokens(q.stem).length > 0 ||
          (q.options ?? []).some((o) => extractImageTokens(o.text).length > 0)
        );
      }
      return true;
    });
  }, [previewQuestions, reviewFilter, issueIdSet, wordAllDupIds]);

  if (!open) return null;

  function showWordToast(msg: string) {
    setWordToast(msg);
    setTimeout(() => setWordToast((cur) => (cur === msg ? null : cur)), 2800);
  }

  function showJsonToast(msg: string) {
    setJsonToast(msg);
    setTimeout(() => setJsonToast((cur) => (cur === msg ? null : cur)), 2800);
  }

  function handleCancelDocxUpload() {
    if (uploadAbortRef.current) {
      uploadAbortRef.current.abort();
      uploadAbortRef.current = null;
    }
    uploadSeqRef.current += 1;
    setUploadingDocx(false);
    setUploadingIsLegacyDoc(false);
    setUploadingIsPdf(false);
  }

  function handleModalClose() {
    handleCancelDocxUpload();
    setConfirmWordAction(null);
    setDraggingOverWordCard(false);
    setSelectedZipFile(null);
    setDraggingOverZipCard(false);
    onClose();
  }

  function resetDocxFlow(opts?: { deleteServerSession?: boolean }) {
    if (opts?.deleteServerSession !== false && session?.sessionId) {
      void deleteImportSessionApi(session.sessionId).catch(() => {});
    }
    handleCancelDocxUpload();
    setDocxStage('upload');
    setSession(null);
    setBatchJsonInput('');
    setWordBatches([]);
    setWordUndoStack([]);
    setAudit(null);
    setSessionParagraphs([]);
    setSessionImages([]);
    setActiveDrawerQid(null);
    setCopiedChunks({});
    setAiCleanStatus(null);
    setWordToast(null);
    setReviewFilter('all');
    setBankTitle('');
    setShowTextChunks(false);
    setShowUnusedTray(false);
    setCopiedAnnotatedPrompt(false);
    setCopiedWordContinue(false);
    setConfirmWordAction(null);
    setDraggingOverWordCard(false);
    setAttachingAnswer(false);
    setPdfBatchPlans([]);
    setCopiedPdfBatchIds({});
    setPdfCropTarget(null);
    setError(null);
  }

  function requestWordFileAction(action: 'discard' | 'replace') {
    const hasUnsavedWork = wordBatches.length > 0 || batchJsonInput.trim().length > 0;
    if (hasUnsavedWork) {
      setConfirmWordAction(action);
      return;
    }
    setConfirmWordAction(null);
    if (action === 'discard') {
      resetDocxFlow({ deleteServerSession: true });
    } else {
      docxInputRef.current?.click();
    }
  }

  function resetJsonFlow() {
    setJsonText('');
    setLoadedJsonFile(null);
    setJsonBatches([]);
    setJsonUndoStack([]);
    setJsonBankTitle('');
    setJsonShowPreview(false);
    setJsonToast(null);
    setError(null);
  }

  async function syncWordSplitWithServer(
    nextMode: SplitStrategy,
    nextSize: number,
    nextParts: number,
  ): Promise<DocxSessionSummary | null> {
    if (!session) return null;
    setRechunking(true);
    try {
      const updated = await rechunkImportSessionApi(session.sessionId, {
        strategy: nextMode,
        batchSize: nextSize,
        partCount: nextParts,
      });
      setSession(updated);
      setCopiedChunks({});
      return updated;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '更新分段失败');
      return null;
    } finally {
      setRechunking(false);
    }
  }

  function updateWordSplit(nextMode: SplitStrategy, nextSize = wordBatchSize, nextParts = wordPartCount) {
    setWordSplitMode(nextMode);
    setWordBatchSize(nextSize);
    setWordPartCount(nextParts);
    if (showTextChunks && session) {
      void syncWordSplitWithServer(nextMode, nextSize, nextParts);
    }
  }

  async function handleToggleTextChunks() {
    const nextOpen = !showTextChunks;
    setShowTextChunks(nextOpen);
    if (nextOpen && session) {
      await syncWordSplitWithServer(wordSplitMode, wordBatchSize, wordPartCount);
    }
  }

  function rebuildPdfPlansFromSession(
    nextSession: DocxSessionSummary,
    modeOverride?: 'files' | 'chapters' | 'by_pages' | 'single',
    pagesPerBatchOverride?: number,
  ) {
    if (nextSession.kind !== 'pdf' || !nextSession.pageCount) {
      setPdfBatchPlans([]);
      return;
    }
    const qFiles = nextSession.sourceFiles ?? [];
    const qChs = nextSession.chapters ?? [];
    const aFiles =
      nextSession.answerFile?.kind === 'pdf' ? nextSession.answerFile.files ?? [] : [];
    const aChs = nextSession.answerFile?.kind === 'pdf' ? nextSession.answerFile.chapters ?? [] : [];
    const aPageCount =
      nextSession.answerFile?.kind === 'pdf' ? nextSession.answerFile.pageCount : undefined;

    let resolvedMode = modeOverride;
    if (!resolvedMode) {
      if (qFiles.length >= 2) resolvedMode = 'files';
      else if (qChs.length >= 2) resolvedMode = 'chapters';
      else if (nextSession.pageCount > 8) resolvedMode = 'by_pages';
      else resolvedMode = 'single';
    }
    if (resolvedMode === 'files' && qFiles.length < 2) {
      resolvedMode =
        qChs.length >= 2 ? 'chapters' : nextSession.pageCount > 8 ? 'by_pages' : 'single';
    }
    if (resolvedMode === 'chapters' && qChs.length < 2) {
      resolvedMode =
        qFiles.length >= 2 ? 'files' : nextSession.pageCount > 8 ? 'by_pages' : 'single';
    }
    const perBatch = pagesPerBatchOverride ?? pdfPagesPerBatch;
    setPdfSplitMode(resolvedMode);
    setPdfPagesPerBatch(perBatch);
    setPdfBatchPlans(
      buildPdfBatchPlans({
        qPageCount: nextSession.pageCount,
        qChapters: qChs,
        qSourceFiles: qFiles,
        aPageCount,
        aChapters: aChs,
        aSourceFiles: aFiles,
        mode: resolvedMode,
        pagesPerBatch: perBatch,
      }),
    );
    setCopiedPdfBatchIds({});
  }

  async function preparePdfOrImagePayloads(files: File[]): Promise<NormalizedUploadFile[]> {
    return Promise.all(
      files.map(async (file) => {
        if (isImageUploadFile(file)) {
          return normalizeImageFileForPdf(file);
        }
        const [base64, detected] = await Promise.all([
          fileToBase64(file),
          file
            .arrayBuffer()
            .then((buf) => inspectPdfFromBuffer(buf))
            .catch(() => ({ pageCount: 0, chapters: [], figures: [] })),
        ]);
        return {
          fileName: file.name,
          base64,
          ...(detected.chapters.length > 0 ? { chapters: detected.chapters } : {}),
          ...(detected.figures.length > 0 ? { figures: detected.figures } : {}),
        };
      }),
    );
  }

  async function handleDocxFiles(rawFiles: FileList | File[]) {
    const list = sortFilesNaturally(Array.from(rawFiles));
    if (list.length === 0) return;

    const allWord = list.every((f) => isWordUploadFile(f));
    const allPdfOrImg = list.every((f) => isPdfUploadFile(f) || isImageUploadFile(f));

    if (!allWord && !allPdfOrImg) {
      const hasWord = list.some((f) => isWordUploadFile(f));
      const hasPdfOrImg = list.some((f) => isPdfUploadFile(f) || isImageUploadFile(f));
      if (hasWord && hasPdfOrImg) {
        setError('暂不支持在同一批中混选 Word 与 PDF / 图片，请分开导入，或将 Word 另存为 PDF 后一起合并。');
      } else {
        setError('请选择 .pdf、.docx、.doc 或题目截图（.png / .jpg / .webp）。');
      }
      return;
    }

    if (uploadAbortRef.current) {
      uploadAbortRef.current.abort();
    }
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    const seq = ++uploadSeqRef.current;
    const prevSessionId = session?.sessionId;

    setConfirmWordAction(null);
    setError(null);
    setUploadingIsLegacyDoc(allWord && list.some((f) => f.name.toLowerCase().endsWith('.doc')));
    setUploadingIsPdf(allPdfOrImg);
    setUploadingDocx(true);

    try {
      const chunks = chunkFilesByByteBudget(list);
      let unpacked: DocxSessionSummary | null = null;

      for (let ci = 0; ci < chunks.length; ci += 1) {
        const chunk = chunks[ci];
        if (allPdfOrImg) {
          const payloads = await preparePdfOrImagePayloads(chunk);
          if (seq !== uploadSeqRef.current) return;
          unpacked =
            ci === 0
              ? await uploadPdfFilesForImportApi(payloads, controller.signal)
              : await appendImportSessionFilesApi(unpacked!.sessionId, payloads, controller.signal);
        } else {
          const payloads = await Promise.all(
            chunk.map(async (f) => ({ fileName: f.name, base64: await fileToBase64(f) })),
          );
          if (seq !== uploadSeqRef.current) return;
          unpacked =
            ci === 0
              ? await uploadDocxFilesForImportApi(payloads, controller.signal)
              : await appendImportSessionFilesApi(unpacked!.sessionId, payloads, controller.signal);
        }
      }

      if (!unpacked) return;
      if (seq !== uploadSeqRef.current) {
        void deleteImportSessionApi(unpacked.sessionId).catch(() => {});
        return;
      }
      if (prevSessionId && prevSessionId !== unpacked.sessionId) {
        void deleteImportSessionApi(prevSessionId).catch(() => {});
      }
      setSession(unpacked);
      setSessionImages(unpacked.images);
      setBatchJsonInput('');
      setWordBatches([]);
      setWordUndoStack([]);
      setAudit(null);
      setSessionParagraphs([]);
      setActiveDrawerQid(null);
      setCopiedChunks({});
      setShowTextChunks(false);
      setShowUnusedTray(false);
      setReviewFilter('all');
      setWordToast(null);
      setPdfCropTarget(null);
      setWordSplitMode(unpacked.recommendedSplit.strategy);
      setWordBatchSize(unpacked.recommendedSplit.batchSize);
      setWordPartCount(Math.max(2, unpacked.recommendedSplit.partCount));
      if (unpacked.kind === 'pdf') {
        rebuildPdfPlansFromSession(unpacked);
      } else {
        setPdfBatchPlans([]);
      }
      const defaultTitle = deriveDefaultBankTitle(list);
      setBankTitle(defaultTitle);
      setDocxStage('handoff');
    } catch (err: unknown) {
      if (
        seq !== uploadSeqRef.current ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        return;
      }
      setError(
        err instanceof Error
          ? err.message
          : allPdfOrImg
            ? '解析 PDF / 图片失败'
            : '解析 Word 文档失败',
      );
    } finally {
      if (seq === uploadSeqRef.current) {
        uploadAbortRef.current = null;
        setUploadingDocx(false);
        setUploadingIsLegacyDoc(false);
        setUploadingIsPdf(false);
      }
    }
  }

  async function handleAppendQuestionFiles(rawFiles: FileList | File[]) {
    if (!session) return;
    const list = sortFilesNaturally(Array.from(rawFiles));
    if (list.length === 0) return;

    const isPdfSession = session.kind === 'pdf';
    if (isPdfSession) {
      const valid = list.every((f) => isPdfUploadFile(f) || isImageUploadFile(f));
      if (!valid) {
        setError('当前为 PDF / 图片会话，仅支持继续添加 .pdf 或图片截图；如需添加 Word，请先另存为 PDF 或新建导入。');
        return;
      }
    } else {
      const valid = list.every((f) => isWordUploadFile(f));
      if (!valid) {
        setError('当前为 Word 会话，仅支持继续添加 .docx 或 .doc 文档。');
        return;
      }
    }

    setMutatingFiles(true);
    setError(null);
    try {
      const chunks = chunkFilesByByteBudget(list);
      let updated: DocxSessionSummary = session;
      for (const chunk of chunks) {
        const payloads = isPdfSession
          ? await preparePdfOrImagePayloads(chunk)
          : await Promise.all(
              chunk.map(async (f) => ({ fileName: f.name, base64: await fileToBase64(f) })),
            );
        updated = await appendImportSessionFilesApi(updated.sessionId, payloads);
      }
      setSession(updated);
      setSessionImages(updated.images);
      if (updated.kind === 'pdf') {
        const nextMode =
          (updated.sourceFiles?.length ?? 0) >= 2 && (session.sourceFiles?.length ?? 1) < 2
            ? 'files'
            : pdfSplitMode;
        rebuildPdfPlansFromSession(updated, nextMode, pdfPagesPerBatch);
      }
      showWordToast(`已追加 ${list.length} 个文件，当前共 ${updated.sourceFiles?.length ?? 1} 个文件`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '追加文件失败');
    } finally {
      setMutatingFiles(false);
    }
  }

  async function handleRemoveQuestionFile(fileId: string) {
    if (!session) return;
    setMutatingFiles(true);
    setError(null);
    try {
      const res = await removeImportSessionFileApi(session.sessionId, fileId);
      if (res.empty || !res.session) {
        resetDocxFlow({ deleteServerSession: false });
        return;
      }
      setSession(res.session);
      setSessionImages(res.session.images);
      if (res.session.kind === 'pdf') {
        rebuildPdfPlansFromSession(res.session, pdfSplitMode, pdfPagesPerBatch);
      }
      showWordToast('已移除该文件');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '移除文件失败');
    } finally {
      setMutatingFiles(false);
    }
  }

  async function handleMoveQuestionFile(index: number, delta: -1 | 1) {
    if (!session?.sourceFiles) return;
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= session.sourceFiles.length) return;
    const ids = session.sourceFiles.map((f) => f.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(targetIdx, 0, moved);

    setMutatingFiles(true);
    setError(null);
    try {
      const updated = await reorderImportSessionFilesApi(session.sessionId, ids);
      setSession(updated);
      setSessionImages(updated.images);
      if (updated.kind === 'pdf') {
        rebuildPdfPlansFromSession(updated, pdfSplitMode, pdfPagesPerBatch);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '调整文件顺序失败');
    } finally {
      setMutatingFiles(false);
    }
  }

  async function handleAttachAnswerFiles(rawFiles: FileList | File[], mode: 'append' | 'replace') {
    if (!session) return;
    const list = sortFilesNaturally(Array.from(rawFiles));
    if (list.length === 0) return;

    const allWord = list.every((f) => isWordUploadFile(f));
    const allPdfOrImg = list.every((f) => isPdfUploadFile(f) || isImageUploadFile(f));
    if (!allWord && !allPdfOrImg) {
      const hasWord = list.some((f) => isWordUploadFile(f));
      const hasPdfOrImg = list.some((f) => isPdfUploadFile(f) || isImageUploadFile(f));
      if (hasWord && hasPdfOrImg) {
        setError('请将 Word 答案与 PDF / 截图分开附加，或将 Word 另存为 PDF 后与截图合并。');
      } else {
        setError('答案仅支持 .pdf、.docx、.doc 或图片截图（.png / .jpg / .webp）。');
      }
      return;
    }

    setAttachingAnswer(true);
    setError(null);
    try {
      const chunks = chunkFilesByByteBudget(list);
      let updated: DocxSessionSummary = session;
      for (let ci = 0; ci < chunks.length; ci += 1) {
        const chunk = chunks[ci];
        const chunkMode: 'append' | 'replace' = ci === 0 ? mode : 'append';
        const payloads = allPdfOrImg
          ? await preparePdfOrImagePayloads(chunk)
          : await Promise.all(
              chunk.map(async (f) => ({ fileName: f.name, base64: await fileToBase64(f) })),
            );
        updated = await attachAnswerFilesToSessionApi(updated.sessionId, payloads, chunkMode);
      }
      setSession(updated);
      if (updated.kind === 'pdf') {
        rebuildPdfPlansFromSession(updated, pdfSplitMode, pdfPagesPerBatch);
      }
      showWordToast(
        list.length === 1
          ? `已附加答案：${list[0].name}`
          : `已附加 ${list.length} 份答案（当前共 ${updated.answerFile?.pageCount ?? list.length} 页）`,
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '附加答案失败');
    } finally {
      setAttachingAnswer(false);
    }
  }

  async function handlePasteAnswerFromClipboard() {
    if (!session || attachingAnswer) return;
    setError(null);
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
        setError('当前浏览器不支持直接读取剪贴板图片，请截图后直接在此页面按 Ctrl+V 粘贴。');
        return;
      }
      const items = await navigator.clipboard.read();
      const imageBlobs: Blob[] = [];
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith('image/'));
        if (imgType) {
          imageBlobs.push(await item.getType(imgType));
        }
      }
      if (imageBlobs.length === 0) {
        setError('未检测到剪贴板图片；请先截图（如 Win+Shift+S），或直接在此页面按 Ctrl+V 粘贴。');
        return;
      }
      const existingCount = session.answerFile?.files?.length ?? (session.answerFile ? 1 : 0);
      const files = imageBlobs.map(
        (blob, idx) =>
          new File([blob], `答案截图_${existingCount + idx + 1}.png`, {
            type: blob.type || 'image/png',
          }),
      );
      await handleAttachAnswerFiles(files, 'append');
    } catch {
      setError('未能读取剪贴板图片（可能未授权）；请直接在此页面按 Ctrl+V 粘贴截图，或点击「附加答案」选择图片文件。');
    }
  }

  async function handleRemoveAnswerItem(fileId: string) {
    if (!session) return;
    setAttachingAnswer(true);
    setError(null);
    try {
      const updated = await removeAnswerFileItemFromSessionApi(session.sessionId, fileId);
      setSession(updated);
      if (updated.kind === 'pdf') {
        rebuildPdfPlansFromSession(updated, pdfSplitMode, pdfPagesPerBatch);
      }
      showWordToast('已移除该份答案');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '移除答案失败');
    } finally {
      setAttachingAnswer(false);
    }
  }

  async function handleMoveAnswerItem(index: number, delta: -1 | 1) {
    if (!session?.answerFile?.files) return;
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= session.answerFile.files.length) return;
    const ids = session.answerFile.files.map((f) => f.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(targetIdx, 0, moved);

    setAttachingAnswer(true);
    setError(null);
    try {
      const updated = await reorderAnswerFilesInSessionApi(session.sessionId, ids);
      setSession(updated);
      if (updated.kind === 'pdf') {
        rebuildPdfPlansFromSession(updated, pdfSplitMode, pdfPagesPerBatch);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '调整答案顺序失败');
    } finally {
      setAttachingAnswer(false);
    }
  }

  async function handleRemoveAnswerFile() {
    if (!session) return;
    setAttachingAnswer(true);
    setError(null);
    try {
      const updated = await removeAnswerFileFromSessionApi(session.sessionId);
      setSession(updated);
      if (updated.kind === 'pdf') {
        rebuildPdfPlansFromSession(updated, pdfSplitMode, pdfPagesPerBatch);
      }
      showWordToast('已移除附加答案文件');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '移除答案文件失败');
    } finally {
      setAttachingAnswer(false);
    }
  }

  function updatePdfBatchField(
    batchId: string,
    field: 'label' | 'qStart' | 'qEnd' | 'aStart' | 'aEnd',
    value: string | number,
  ) {
    if (!session) return;
    const qMax = session.pageCount ?? 1;
    const aMax = session.answerFile?.pageCount ?? 1;
    setPdfBatchPlans((prev) =>
      prev.map((b) => {
        if (b.id !== batchId) return b;
        if (field === 'label') return { ...b, label: String(value) };
        const num = Math.max(1, Math.floor(Number(value) || 1));
        if (field === 'qStart') {
          const qs = Math.min(qMax, num);
          return { ...b, qStart: qs, qEnd: Math.max(qs, b.qEnd) };
        }
        if (field === 'qEnd') {
          const qe = Math.min(qMax, Math.max(b.qStart, num));
          return { ...b, qEnd: qe };
        }
        if (field === 'aStart') {
          const as = Math.min(aMax, num);
          return { ...b, aStart: as, aEnd: Math.max(as, b.aEnd ?? as) };
        }
        const ae = Math.min(aMax, Math.max(b.aStart ?? 1, num));
        return { ...b, aStart: b.aStart ?? 1, aEnd: ae };
      }),
    );
  }

  function handleAddCustomPdfBatch() {
    if (!session?.pageCount) return;
    const last = pdfBatchPlans[pdfBatchPlans.length - 1];
    const nextQStart = last ? Math.min(session.pageCount, last.qEnd + 1) : 1;
    const nextQEnd = Math.min(session.pageCount, nextQStart + pdfPagesPerBatch - 1);
    const hasAnsPdf = session.answerFile?.kind === 'pdf' && session.answerFile.pageCount;
    const nextAStart =
      hasAnsPdf && last?.aEnd ? Math.min(session.answerFile!.pageCount!, last.aEnd + 1) : 1;
    const nextAEnd = hasAnsPdf
      ? Math.min(session.answerFile!.pageCount!, nextAStart + pdfPagesPerBatch - 1)
      : undefined;
    setPdfBatchPlans((prev) => [
      ...prev,
      {
        id: `batch-custom-${Date.now().toString(36)}`,
        label: `自定义第 ${prev.length + 1} 批`,
        qStart: nextQStart,
        qEnd: nextQEnd,
        ...(hasAnsPdf ? { aStart: nextAStart, aEnd: nextAEnd } : {}),
      },
    ]);
  }

  function handleRemovePdfBatch(batchId: string) {
    setPdfBatchPlans((prev) => prev.filter((b) => b.id !== batchId));
  }

  async function handleCopyPdfBatchPrompt(plan: PdfBatchPlan) {
    if (!session) return;
    try {
      const hasAnsPdf =
        session.answerFile?.kind === 'pdf' &&
        plan.aStart !== undefined &&
        plan.aEnd !== undefined;
      const hasSeparateAnswers = Boolean(session.answerFile);
      const prompt = await fetchCleaningSchemaPromptApi({
        mode: 'pdf_slice',
        fileName: session.fileName,
        splitMode: 'single',
        hasSeparateAnswers,
        isCombinedPdf: hasAnsPdf,
        answerFileName: session.answerFile?.fileName,
        batchLabel: plan.label,
        questionPageRange: `P${plan.qStart}–P${plan.qEnd}`,
        answerPageRange: hasAnsPdf ? `P${plan.aStart}–P${plan.aEnd}` : undefined,
        detectedFigureCount: session.figures?.length ?? 0,
        annotateFigures: annotatePdfSlices,
      });
      await navigator.clipboard.writeText(prompt);
      setCopiedPdfBatchIds((prev) => ({ ...prev, [plan.id]: true }));
      showWordToast(`已复制「${plan.label}」清洗 Prompt`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '复制 Prompt 失败');
    }
  }

  async function replaceImageInPreviewQuestion(
    questionId: string,
    oldImgId: string,
    newImgId: string,
  ) {
    const oldToken = `[[IMG:${oldImgId}]]`;
    const newToken = `[[IMG:${newImgId}]]`;
    const replaceStr = (s: string) => (s.includes(oldToken) ? s.split(oldToken).join(newToken) : s);

    const nextBatches = wordBatches.map((b) => ({
      ...b,
      questions: b.questions.map((q) => {
        if (q.id !== questionId) return q;
        return {
          ...q,
          stem: replaceStr(q.stem),
          ...(q.options
            ? { options: q.options.map((o) => ({ ...o, text: replaceStr(o.text) })) }
            : {}),
          answer: Array.isArray(q.answer)
            ? q.answer.map((a) => replaceStr(a))
            : replaceStr(q.answer),
          ...(q.explanation ? { explanation: replaceStr(q.explanation) } : {}),
        };
      }),
    }));
    await applyWordBatchesWithAnalyze(nextBatches, {
      pushUndoLabel: `微调裁切图片 ${newImgId}`,
    });
    showWordToast(`已更新裁切图片 ${newImgId}`);
  }

  async function handlePdfCroppedForPreviewQuestion(
    dataUrl: string,
    meta?: PdfCropResultMeta,
  ) {
    if (!session || !pdfCropTarget) return;
    const uploaded = await uploadImportSessionImageApi(session.sessionId, dataUrl, {
      sourcePage: meta?.page ?? pdfCropTarget.initialPage,
      cropRect: meta?.rect,
    });
    if (pdfCropTarget.replaceImgId) {
      await replaceImageInPreviewQuestion(
        pdfCropTarget.questionId,
        pdfCropTarget.replaceImgId,
        uploaded.id,
      );
    } else {
      await attachImageToPreviewQuestion(pdfCropTarget.questionId, uploaded.id);
    }
    setPdfCropTarget(null);
  }

  async function materializePdfAutoTokens(
    rawQuestions: unknown[],
  ): Promise<{ questions: unknown[]; autoCroppedCount: number; reusedCount: number }> {
    if (!session || session.kind !== 'pdf' || !session.pdfUrl) {
      return { questions: rawQuestions, autoCroppedCount: 0, reusedCount: 0 };
    }

    const figureById = new Map((session.figures ?? []).map((f) => [f.id.toUpperCase(), f]));
    const existingByFigId = new Map<string, DocxImageInfo>();
    for (const img of sessionImages) {
      if (img.figureId) existingByFigId.set(img.figureId.toUpperCase(), img);
    }

    interface PendingCropTask {
      key: string;
      page: number;
      rect: PdfNormalizedRect;
      autoSource: 'figure' | 'ai_crop';
      figureId?: string;
      preferredId: string;
      hint?: string;
    }

    const tokenToKey = new Map<string, string>();
    const keyToExistingImgId = new Map<string, string>();
    const pendingTasks = new Map<string, PendingCropTask>();
    const maxPages = session.pageCount ?? 1;

    const scanText = (text: unknown) => {
      if (typeof text !== 'string' || !text.includes('[[IMG:')) return;
      const tokens = extractImageTokens(text);
      for (const rawTok of tokens) {
        if (tokenToKey.has(rawTok)) continue;

        const figId = matchAutoFigureId(rawTok);
        if (figId && figureById.has(figId)) {
          const fig = figureById.get(figId)!;
          const key = `fig:${fig.id}`;
          tokenToKey.set(rawTok, key);
          const already = existingByFigId.get(fig.id.toUpperCase());
          if (already) {
            keyToExistingImgId.set(key, already.id);
          } else if (!pendingTasks.has(key)) {
            pendingTasks.set(key, {
              key,
              page: fig.page,
              rect: fig.rect,
              autoSource: 'figure',
              figureId: fig.id,
              preferredId: `fig_${fig.id}`,
            });
          }
          continue;
        }

        const parsedCrop = parsePdfCropToken(rawTok);
        if (parsedCrop && parsedCrop.page >= 1 && parsedCrop.page <= maxPages) {
          const r = parsedCrop.rect;
          const key = `crop:p${parsedCrop.page}:${Math.round(r.x * 1000)}_${Math.round(r.y * 1000)}_${Math.round(r.w * 1000)}_${Math.round(r.h * 1000)}`;
          tokenToKey.set(rawTok, key);
          if (!pendingTasks.has(key)) {
            pendingTasks.set(key, {
              key,
              page: parsedCrop.page,
              rect: parsedCrop.rect,
              autoSource: 'ai_crop',
              preferredId: `crop_p${parsedCrop.page}`,
              hint: parsedCrop.hint,
            });
          }
        }
      }
    };

    for (const item of rawQuestions) {
      if (!item || typeof item !== 'object') continue;
      const q = item as Record<string, unknown>;
      scanText(q.stem);
      if (Array.isArray(q.options)) {
        for (const opt of q.options) {
          if (opt && typeof opt === 'object') scanText((opt as Record<string, unknown>).text);
        }
      }
      if (Array.isArray(q.answer)) {
        for (const a of q.answer) scanText(a);
      } else {
        scanText(q.answer);
      }
      scanText(q.explanation);
    }

    if (tokenToKey.size === 0) {
      return { questions: rawQuestions, autoCroppedCount: 0, reusedCount: 0 };
    }

    const keyToImgId = new Map<string, string>(keyToExistingImgId);
    const failedKeys = new Map<string, PendingCropTask>();
    let autoCroppedCount = 0;
    const reusedCount = keyToExistingImgId.size;

    if (pendingTasks.size > 0) {
      setAutoCroppingStatus(`正在从原 PDF 自动裁切 ${pendingTasks.size} 张配图...`);
      try {
        const cropReqs: PdfCropRequest[] = Array.from(pendingTasks.values()).map((t) => ({
          key: t.key,
          page: t.page,
          rect: t.rect,
        }));
        const croppedMap = await renderAndCropPdfRegions(session.pdfUrl, cropReqs, 2.0);
        for (const task of pendingTasks.values()) {
          const dataUrl = croppedMap.get(task.key);
          if (!dataUrl) {
            failedKeys.set(task.key, task);
            continue;
          }
          try {
            const uploaded = await uploadImportSessionImageApi(session.sessionId, dataUrl, {
              preferredId: task.preferredId,
              sourcePage: task.page,
              cropRect: task.rect,
              autoSource: task.autoSource,
              figureId: task.figureId,
            });
            keyToImgId.set(task.key, uploaded.id);
            autoCroppedCount += 1;
          } catch {
            failedKeys.set(task.key, task);
          }
        }
      } finally {
        setAutoCroppingStatus(null);
      }
    }

    const rewriteStr = (val: unknown): unknown => {
      if (typeof val !== 'string' || !val.includes('[[IMG:')) return val;
      return val.replace(/\[\[IMG:([^\]]+)\]\]/g, (full, inner: string) => {
        const rawTok = inner.trim();
        const key = tokenToKey.get(rawTok);
        if (!key) return full;
        const imgId = keyToImgId.get(key);
        if (imgId) return `[[IMG:${imgId}]]`;
        const failed = failedKeys.get(key);
        if (failed) {
          const desc = failed.hint ? ` ${failed.hint}` : '';
          return `[[IMG:TODO: 第${failed.page}页${desc} 自动裁图失败，请手动框选]]`;
        }
        return full;
      });
    };

    const rewritten = rawQuestions.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const q = item as Record<string, unknown>;
      return {
        ...q,
        stem: rewriteStr(q.stem),
        ...(Array.isArray(q.options)
          ? {
              options: q.options.map((opt) =>
                opt && typeof opt === 'object'
                  ? { ...(opt as Record<string, unknown>), text: rewriteStr((opt as Record<string, unknown>).text) }
                  : opt,
              ),
            }
          : {}),
        answer: Array.isArray(q.answer) ? q.answer.map((a) => rewriteStr(a)) : rewriteStr(q.answer),
        ...(typeof q.explanation === 'string' ? { explanation: rewriteStr(q.explanation) } : {}),
      };
    });

    return { questions: rewritten, autoCroppedCount, reusedCount };
  }

  async function handleCopyAnnotatedPrompt() {
    if (!session) return;
    try {
      const prompt = await fetchCleaningSchemaPromptApi({
        mode: 'annotated_docx',
        fileName: session.fileName,
        splitMode: wordSplitMode,
        batchSize: wordSplitMode === 'by_size' ? wordBatchSize : undefined,
        partCount: wordSplitMode === 'by_parts' ? wordPartCount : undefined,
        hasSeparateAnswers: Boolean(session.answerFile),
        answerFileName: session.answerFile?.fileName,
      });
      await navigator.clipboard.writeText(prompt);
      setCopiedAnnotatedPrompt(true);
      setTimeout(() => setCopiedAnnotatedPrompt(false), 2000);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '复制失败');
    }
  }

  async function handleCopyWordContinuePrompt() {
    const lastQ = previewQuestions[previewQuestions.length - 1];
    const prompt = buildContinuePrompt({
      batchCount: wordBatches.length,
      totalQuestions: previewQuestions.length,
      lastQuestion: lastQ,
      splitMode: wordSplitMode,
      batchSize: wordBatchSize,
      partCount: wordPartCount,
      isWordMode: true,
    });
    await navigator.clipboard.writeText(prompt);
    setCopiedWordContinue(true);
    setTimeout(() => setCopiedWordContinue(false), 2000);
  }

  async function handleCopyChunk(chunkIdx: number) {
    if (!session) return;
    const chunk = session.chunks.find((c) => c.index === chunkIdx);
    if (!chunk) return;
    const header = [
      `请将下方原始题库片段（第 ${chunk.index} / ${chunk.total} 批）清洗并转换为 QuizFlow JSON。`,
      '要求：',
      '1. 只输出一个合法的 ```json 代码块（含 questions 数组），不要省略本批内的任何题目。',
      '2. 严格原样保留文中的 [[IMG:img_xx]] 图片编号在对应题目的 stem/options/explanation 中。',
      '3. 把每道题开头的 [#Pxx] 写入该题 "source": { "location": "Pxx" }，并从 stem 中移除 [#Pxx]。',
      '4. 支持 single_choice / multiple_choice / true_false(T/F) / fill_blank(多空用数组) / short_answer(可附 keyPoints)。',
      '',
      chunk.text,
    ].join('\n');
    await navigator.clipboard.writeText(header);
    setCopiedChunks((prev) => ({ ...prev, [chunkIdx]: true }));
  }

  async function applyWordBatchesWithAnalyze(
    nextBatches: StagedBatch[],
    opts?: {
      pushUndoLabel?: string;
      suggestedTitle?: string;
      suggestedId?: string;
      rawIncomingCount?: number;
      rawIncomingList?: unknown[];
      incomingBatchMeta?: { label: string; hasMoreHint?: boolean };
    },
  ): Promise<StagedBatch[]> {
    if (!session) return nextBatches;
    setAnalyzing(true);
    setError(null);
    try {
      const existingFlat: unknown[] = nextBatches.flatMap((b) => b.questions);
      const combinedRaw = opts?.rawIncomingList
        ? [...existingFlat, ...opts.rawIncomingList]
        : existingFlat;

      if (combinedRaw.length === 0) {
        if (opts?.pushUndoLabel) {
          setWordUndoStack((prev) =>
            [...prev, { batches: wordBatches, actionLabel: opts.pushUndoLabel! }].slice(
              -MAX_UNDO_HISTORY,
            ),
          );
        }
        setWordBatches([]);
        setAudit(null);
        return [];
      }

      const res = await analyzeImportSessionQuestionsApi(
        session.sessionId,
        combinedRaw,
        importMode === 'append' && targetBankId ? targetBankId : 'q',
      );

      // Slice enriched questions back into exact batch boundaries
      let cursor = 0;
      const rebuilt: StagedBatch[] = [];
      for (const b of nextBatches) {
        const slice = res.questions.slice(cursor, cursor + b.questions.length);
        cursor += b.questions.length;
        if (slice.length > 0) {
          rebuilt.push({ ...b, questions: slice });
        }
      }
      if (opts?.rawIncomingList && opts.rawIncomingList.length > 0 && opts.incomingBatchMeta) {
        const incomingSlice = res.questions.slice(cursor);
        if (incomingSlice.length > 0) {
          rebuilt.push({
            batchId: makeBatchId(),
            label: opts.incomingBatchMeta.label,
            questions: incomingSlice,
            hasMoreHint: opts.incomingBatchMeta.hasMoreHint,
            addedAt: new Date().toISOString(),
          });
        }
      }

      if (opts?.pushUndoLabel) {
        setWordUndoStack((prev) =>
          [...prev, { batches: wordBatches, actionLabel: opts.pushUndoLabel! }].slice(
            -MAX_UNDO_HISTORY,
          ),
        );
      }

      setWordBatches(rebuilt);
      setAudit(res.audit);
      setSessionParagraphs(res.paragraphs);
      setSessionImages(res.sessionImages);
      if (opts?.suggestedTitle && !bankTitle) setBankTitle(opts.suggestedTitle);
      return rebuilt;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '解析校验失败');
      throw err;
    } finally {
      setAnalyzing(false);
    }
  }

  async function handleAddWordBatch(enterReviewAfter: boolean) {
    if (!batchJsonInput.trim()) {
      if (enterReviewAfter && previewQuestions.length > 0) {
        setDocxStage('review');
        return;
      }
      setError('请先粘贴 AI 返回的 JSON 内容');
      return;
    }
    setError(null);
    try {
      const parsed = parseJsonPayload(batchJsonInput);
      if (parsed.questions.length === 0) {
        setError('JSON 中的 questions 数组为空，请检查粘贴内容。');
        return;
      }
      const nextNum = wordBatches.length + 1;
      const label = `第 ${nextNum} 批`;
      const materialized = await materializePdfAutoTokens(parsed.questions);
      const rebuilt = await applyWordBatchesWithAnalyze(wordBatches, {
        pushUndoLabel: `追加${label} (+${materialized.questions.length} 题)`,
        suggestedTitle: parsed.title,
        suggestedId: parsed.id,
        rawIncomingList: materialized.questions,
        incomingBatchMeta: { label, hasMoreHint: parsed.hasMore },
      });
      setBatchJsonInput('');
      const totalNow = rebuilt.reduce((sum, b) => sum + b.questions.length, 0);
      const cropMsg =
        materialized.autoCroppedCount > 0
          ? `，自动从原 PDF 裁切绑定 ${materialized.autoCroppedCount} 张配图`
          : materialized.reusedCount > 0
            ? `，复用 ${materialized.reusedCount} 张已裁切配图`
            : '';
      showWordToast(
        `已暂存${label}（+${materialized.questions.length} 题${cropMsg}），当前累计 ${totalNow} 题`,
      );
      if (enterReviewAfter) {
        setDocxStage('review');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'JSON 解析失败，请确认粘贴了完整代码块');
    }
  }

  async function handleAutoCleanWithApi() {
    if (!session) return;
    setAiCleaning(true);
    setError(null);
    try {
      const synced = await syncWordSplitWithServer(wordSplitMode, wordBatchSize, wordPartCount);
      const activeSession = synced ?? session;
      const collected: unknown[] = [];
      let detectedTitle: string | undefined;
      for (const chunk of activeSession.chunks) {
        setAiCleanStatus(`正在清洗第 ${chunk.index} / ${chunk.total} 批...`);
        const res = await cleanImportChunkWithAiApi(activeSession.sessionId, chunk.index);
        collected.push(...res.questions);
        if (!detectedTitle && res.title) detectedTitle = res.title;
      }
      setAiCleanStatus(null);
      const nextNum = wordBatches.length + 1;
      await applyWordBatchesWithAnalyze(wordBatches, {
        pushUndoLabel: `AI 自动清洗 (+${collected.length} 题)`,
        suggestedTitle: detectedTitle,
        rawIncomingList: collected,
        incomingBatchMeta: { label: `第 ${nextNum} 批 (AI 自动)`, hasMoreHint: false },
      });
      setDocxStage('review');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '内置 AI 自动清洗失败');
      setAiCleanStatus(null);
    } finally {
      setAiCleaning(false);
    }
  }

  async function handleRemoveWordBatch(batchId: string) {
    const target = wordBatches.find((b) => b.batchId === batchId);
    if (!target) return;
    const nextBatches = wordBatches.filter((b) => b.batchId !== batchId);
    await applyWordBatchesWithAnalyze(nextBatches, {
      pushUndoLabel: `移除${target.label} (${target.questions.length} 题)`,
    });
    showWordToast(`已移除${target.label}（可点击「撤销」恢复）`);
  }

  async function handleClearWordBatches() {
    if (wordBatches.length === 0) return;
    await applyWordBatchesWithAnalyze([], {
      pushUndoLabel: `清空全部暂存 (${previewQuestions.length} 题)`,
    });
    showWordToast('已清空暂存题目（可点击「撤销」恢复）');
  }

  async function handleDeletePreviewQuestion(questionId: string) {
    const nextBatches = wordBatches
      .map((b) => ({
        ...b,
        questions: b.questions.filter((q) => q.id !== questionId),
      }))
      .filter((b) => b.questions.length > 0);
    await applyWordBatchesWithAnalyze(nextBatches, {
      pushUndoLabel: '移除 1 道题',
    });
    showWordToast('已移除 1 道题（可点击「撤销」恢复）');
  }

  async function handleDeduplicateWordBatches() {
    if (wordAllDupIds.size === 0) return;
    const removedCount = wordAllDupIds.size;
    const nextBatches = wordBatches
      .map((b) => ({
        ...b,
        questions: b.questions.filter((q) => !wordAllDupIds.has(q.id)),
      }))
      .filter((b) => b.questions.length > 0);
    await applyWordBatchesWithAnalyze(nextBatches, {
      pushUndoLabel: `一键去重 (移除 ${removedCount} 题)`,
    });
    if (reviewFilter === 'duplicates') setReviewFilter('all');
    showWordToast(`已自动去除 ${removedCount} 道重复题（可点击「撤销」恢复）`);
  }

  async function handleUndoWord() {
    if (wordUndoStack.length === 0) return;
    const top = wordUndoStack[wordUndoStack.length - 1];
    setWordUndoStack((prev) => prev.slice(0, -1));
    await applyWordBatchesWithAnalyze(top.batches);
    showWordToast(`已撤销：${top.actionLabel}`);
  }

  async function attachImageToPreviewQuestion(questionId: string, imgId: string) {
    const token = `[[IMG:${imgId}]]`;
    const nextBatches = wordBatches.map((b) => ({
      ...b,
      questions: b.questions.map((q) => {
        if (q.id !== questionId) return q;
        let nextStem = q.stem;
        if (/\[\[IMG:TODO[^\]]*\]\]/i.test(nextStem)) {
          nextStem = nextStem.replace(/\[\[IMG:TODO[^\]]*\]\]/i, token);
        } else if (!nextStem.includes(token)) {
          nextStem = `${nextStem.trimEnd()}\n${token}`;
        }
        return { ...q, stem: nextStem };
      }),
    }));
    await applyWordBatchesWithAnalyze(nextBatches, {
      pushUndoLabel: `绑定图片 ${imgId}`,
    });
    showWordToast(`已绑定图片 ${imgId}`);
  }

  async function handlePasteImageIntoPreviewQuestion(questionId: string, blob: Blob) {
    if (!session) return;
    setPastingQid(questionId);
    setError(null);
    try {
      const dataUrl = await blobToDataUrl(blob);
      const uploaded = await uploadImportSessionImageApi(session.sessionId, dataUrl);
      await attachImageToPreviewQuestion(questionId, uploaded.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '粘贴图片失败');
    } finally {
      setPastingQid(null);
    }
  }

  async function handleCommitDocxImport() {
    if (previewQuestions.length === 0) {
      setError('当前没有可导入的题目');
      return;
    }
    if (importMode === 'append' && !targetBankId) {
      setError('请选择要追加的目标题库');
      return;
    }
    const targetId = importMode === 'append' ? targetBankId : generateBankId();
    const targetTitle =
      importMode === 'append'
        ? existingBanks.find((b) => b.id === targetId)?.title || bankTitle || targetId
        : bankTitle.trim() ||
          session?.fileName.replace(/\.(?:docx?|pdf|png|jpe?g|webp|bmp|gif)$/i, '') ||
          '未命名题库';

    setCommitting(true);
    setError(null);
    try {
      const saved = await commitImportApi({
        id: targetId,
        title: targetTitle,
        mode: importMode,
        sessionId: session?.sessionId,
        questions: previewQuestions,
      });
      resetDocxFlow({ deleteServerSession: true });
      onImported(saved, importMode);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '保存题库失败');
    } finally {
      setCommitting(false);
    }
  }

  // =========================================================================
  // JSON Tab handlers (supports both single-shot and multi-batch staging)
  // =========================================================================
  async function handleJsonFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    const text = await file.text();
    setLoadedJsonFile({ name: file.name, size: file.size });
    setJsonText(text);
    if (jsonBatches.length === 0) {
      const base = file.name.replace(/\.json$/i, '');
      setJsonBankTitle(base);
    }
    e.target.value = '';
  }

  function handleDiscardJsonFile() {
    setLoadedJsonFile(null);
    setJsonText('');
    setError(null);
    if (jsonBatches.length === 0) {
      setJsonBankTitle('');
    }
  }

  async function handleCopyGeneralPrompt() {
    const prompt = await fetchCleaningSchemaPromptApi({
      mode: 'general',
      splitMode: jsonSplitMode,
      batchSize: jsonSplitMode === 'by_size' ? jsonBatchSize : undefined,
      partCount: jsonSplitMode === 'by_parts' ? jsonPartCount : undefined,
    });
    await navigator.clipboard.writeText(prompt);
    setCopiedGeneralPrompt(true);
    setTimeout(() => setCopiedGeneralPrompt(false), 2000);
  }

  async function handleCopyJsonContinuePrompt() {
    const lastQ = jsonPreviewQuestions[jsonPreviewQuestions.length - 1];
    const prompt = buildContinuePrompt({
      batchCount: jsonBatches.length,
      totalQuestions: jsonPreviewQuestions.length,
      lastQuestion: lastQ,
      splitMode: jsonSplitMode,
      batchSize: jsonBatchSize,
      partCount: jsonPartCount,
      isWordMode: false,
    });
    await navigator.clipboard.writeText(prompt);
    setCopiedJsonContinue(true);
    setTimeout(() => setCopiedJsonContinue(false), 2000);
  }

  async function applyJsonBatchesWithValidate(
    nextBatches: StagedBatch[],
    opts?: {
      pushUndoLabel?: string;
      rawIncomingList?: unknown[];
      incomingBatchMeta?: { label: string; hasMoreHint?: boolean };
      suggestedTitle?: string;
      suggestedId?: string;
    },
  ): Promise<StagedBatch[]> {
    setValidatingJson(true);
    setError(null);
    try {
      const existingFlat: unknown[] = nextBatches.flatMap((b) => b.questions);
      const combinedRaw = opts?.rawIncomingList
        ? [...existingFlat, ...opts.rawIncomingList]
        : existingFlat;

      if (combinedRaw.length === 0) {
        if (opts?.pushUndoLabel) {
          setJsonUndoStack((prev) =>
            [...prev, { batches: jsonBatches, actionLabel: opts.pushUndoLabel! }].slice(
              -MAX_UNDO_HISTORY,
            ),
          );
        }
        setJsonBatches([]);
        return [];
      }

      const res = await validateImportQuestionsApi(
        combinedRaw,
        importMode === 'append' && targetBankId ? targetBankId : 'q',
      );
      let cursor = 0;
      const rebuilt: StagedBatch[] = [];
      for (const b of nextBatches) {
        const slice = res.questions.slice(cursor, cursor + b.questions.length);
        cursor += b.questions.length;
        if (slice.length > 0) rebuilt.push({ ...b, questions: slice });
      }
      if (opts?.rawIncomingList && opts.rawIncomingList.length > 0 && opts.incomingBatchMeta) {
        const incomingSlice = res.questions.slice(cursor);
        if (incomingSlice.length > 0) {
          rebuilt.push({
            batchId: makeBatchId(),
            label: opts.incomingBatchMeta.label,
            questions: incomingSlice,
            hasMoreHint: opts.incomingBatchMeta.hasMoreHint,
            addedAt: new Date().toISOString(),
          });
        }
      }

      if (opts?.pushUndoLabel) {
        setJsonUndoStack((prev) =>
          [...prev, { batches: jsonBatches, actionLabel: opts.pushUndoLabel! }].slice(
            -MAX_UNDO_HISTORY,
          ),
        );
      }

      setJsonBatches(rebuilt);
      if (opts?.suggestedTitle && !jsonBankTitle) setJsonBankTitle(opts.suggestedTitle);
      return rebuilt;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'JSON 校验失败');
      throw err;
    } finally {
      setValidatingJson(false);
    }
  }

  async function handleAddJsonBatch() {
    if (!jsonText.trim()) {
      setError('请先粘贴 AI 返回的 JSON 内容');
      return;
    }
    setError(null);
    try {
      const parsed = parseJsonPayload(jsonText);
      if (parsed.questions.length === 0) {
        setError('JSON 中的 questions 数组为空，请检查粘贴内容。');
        return;
      }
      const nextNum = jsonBatches.length + 1;
      const label = `第 ${nextNum} 批`;
      const rebuilt = await applyJsonBatchesWithValidate(jsonBatches, {
        pushUndoLabel: `追加${label} (+${parsed.questions.length} 题)`,
        rawIncomingList: parsed.questions,
        incomingBatchMeta: { label, hasMoreHint: parsed.hasMore },
        suggestedTitle: parsed.title,
        suggestedId: parsed.id,
      });
      setJsonText('');
      const totalNow = rebuilt.reduce((sum, b) => sum + b.questions.length, 0);
      showJsonToast(`已暂存${label}（+${parsed.questions.length} 题），当前累计 ${totalNow} 题`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'JSON 解析失败，请检查格式');
    }
  }

  async function handleRemoveJsonBatch(batchId: string) {
    const target = jsonBatches.find((b) => b.batchId === batchId);
    if (!target) return;
    const next = jsonBatches.filter((b) => b.batchId !== batchId);
    await applyJsonBatchesWithValidate(next, {
      pushUndoLabel: `移除${target.label} (${target.questions.length} 题)`,
    });
    showJsonToast(`已移除${target.label}（可点击「撤销」恢复）`);
  }

  async function handleDeleteJsonQuestion(questionId: string) {
    const next = jsonBatches
      .map((b) => ({
        ...b,
        questions: b.questions.filter((q) => q.id !== questionId),
      }))
      .filter((b) => b.questions.length > 0);
    await applyJsonBatchesWithValidate(next, { pushUndoLabel: '移除 1 道题' });
    showJsonToast('已移除 1 道题（可点击「撤销」恢复）');
  }

  async function handleDeduplicateJsonBatches() {
    if (jsonAllDupIds.size === 0) return;
    const removedCount = jsonAllDupIds.size;
    const next = jsonBatches
      .map((b) => ({
        ...b,
        questions: b.questions.filter((q) => !jsonAllDupIds.has(q.id)),
      }))
      .filter((b) => b.questions.length > 0);
    await applyJsonBatchesWithValidate(next, {
      pushUndoLabel: `一键去重 (移除 ${removedCount} 题)`,
    });
    showJsonToast(`已自动去除 ${removedCount} 道重复题（可点击「撤销」恢复）`);
  }

  async function handleUndoJson() {
    if (jsonUndoStack.length === 0) return;
    const top = jsonUndoStack[jsonUndoStack.length - 1];
    setJsonUndoStack((prev) => prev.slice(0, -1));
    await applyJsonBatchesWithValidate(top.batches);
    showJsonToast(`已撤销：${top.actionLabel}`);
  }

  async function handleSubmitJson() {
    setError(null);
    const activeTargetBank = existingBanks.find((b) => b.id === targetBankId);

    // Multi-batch staged commit path
    if (jsonBatches.length > 0) {
      if (importMode === 'append' && !targetBankId) {
        setError('请选择要追加的目标题库');
        return;
      }
      const targetId = importMode === 'append' ? targetBankId : generateBankId();
      const targetTitle =
        importMode === 'append'
          ? activeTargetBank?.title || jsonBankTitle || targetId
          : jsonBankTitle.trim() || '未命名题库';

      setSubmittingJson(true);
      try {
        const saved = await commitImportApi({
          id: targetId,
          title: targetTitle,
          mode: importMode,
          questions: jsonPreviewQuestions,
        });
        resetJsonFlow();
        onImported(saved, importMode);
        onClose();
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : '保存题库失败');
      } finally {
        setSubmittingJson(false);
      }
      return;
    }

    // Fast single-shot JSON import path
    if (!jsonText.trim()) {
      setError('请上传 JSON 文件或粘贴题库 JSON 内容');
      return;
    }
    if (importMode === 'append' && !targetBankId) {
      setError('请选择要追加的目标题库');
      return;
    }
    setSubmittingJson(true);
    try {
      const parsed = parseJsonPayload(jsonText);
      const id = importMode === 'append' ? targetBankId : generateBankId();
      const title =
        importMode === 'append'
          ? activeTargetBank?.title || parsed.title || id
          : parsed.title?.trim() ||
            loadedJsonFile?.name.replace(/\.json$/i, '') ||
            '未命名题库';
      const saved = await importBankJson({
        id,
        title,
        description: parsed.description,
        questions: parsed.questions,
        mode: importMode,
      });
      resetJsonFlow();
      onImported(saved, importMode);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '导入失败，请检查 JSON 格式');
    } finally {
      setSubmittingJson(false);
    }
  }

  // ZIP Tab handlers
  function handleSelectZipFile(file: File) {
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setError('请选择 .zip 格式的 QuizFlow 题库分享包。');
      return;
    }
    setError(null);
    setSelectedZipFile(file);
  }

  async function handleConfirmZipImport() {
    if (!selectedZipFile) return;
    setError(null);
    if (importMode === 'append' && !targetBankId) {
      setError('请选择要追加的目标题库');
      return;
    }
    setSubmittingZip(true);
    try {
      const base64 = await fileToBase64(selectedZipFile);
      const saved = await importBankZipApi(
        base64,
        importMode,
        importMode === 'append' ? targetBankId : undefined,
      );
      setSelectedZipFile(null);
      onImported(saved, importMode);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '导入题库包失败');
    } finally {
      setSubmittingZip(false);
    }
  }

  const sessionImgResolver = (imgId: string) => {
    if (!session) return '';
    return `/api/import/sessions/${encodeURIComponent(session.sessionId)}/images/${encodeURIComponent(imgId)}`;
  };

  const wordLastBatch = wordBatches[wordBatches.length - 1];
  const wordLooksComplete =
    wordLastBatch?.hasMoreHint === false ||
    (wordCoverage !== null && wordCoverage.totalP > 0 && wordCoverage.pct >= 90);

  const jsonLastBatch = jsonBatches[jsonBatches.length - 1];

  const wordPromptBadge =
    wordSplitMode === 'single'
      ? '一次输出'
      : wordSplitMode === 'by_size'
        ? `每批 ${wordBatchSize} 题`
        : `分 ${wordPartCount} 批`;

  const selectedTargetBank = existingBanks.find((b) => b.id === targetBankId) ?? null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[2px]">
      <div
        className={`flex max-h-[90vh] w-full flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xl transition-all ${
          (tab === 'docx' && docxStage === 'review') || (tab === 'json' && jsonShowPreview)
            ? 'max-w-4xl'
            : 'max-w-2xl'
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <Upload className="h-4 w-4 shrink-0 text-indigo-600" />
            <h2 className="truncate text-sm font-semibold text-slate-900">
              {importMode === 'append' && selectedTargetBank
                ? `追加题目到「${selectedTargetBank.title}」`
                : '导入新题库'}
            </h2>
            {importMode === 'append' && selectedTargetBank && (
              <span className="shrink-0 rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700 tabular-nums">
                现有 {selectedTargetBank.total} 题
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={handleModalClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Unified Target Destination Bar */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2.5 border-b px-5 py-2.5 text-xs ${
            importMode === 'append'
              ? 'border-indigo-100 bg-indigo-50/45'
              : 'border-slate-100 bg-slate-50/50'
          }`}
        >
          <div className="inline-flex items-center rounded-lg border border-slate-200/80 bg-white p-0.5">
            {existingBanks.length > 0 && (
              <button
                type="button"
                onClick={() => setImportMode('append')}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  importMode === 'append'
                    ? 'bg-indigo-600 text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                追加到已有题库
              </button>
            )}
            <button
              type="button"
              onClick={() => setImportMode('replace')}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                importMode === 'replace'
                  ? 'bg-indigo-600 text-white shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              新建题库
            </button>
          </div>

          {importMode === 'append' && existingBanks.length > 0 ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
              <select
                value={targetBankId}
                onChange={(e) => setTargetBankId(e.target.value)}
                className="max-w-xs truncate rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 outline-none focus:border-indigo-400"
              >
                {existingBanks.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.title}（当前 {b.total} 题）
                  </option>
                ))}
              </select>
              <span className="hidden text-[11px] text-indigo-700/80 sm:inline">
                保留原题、图片与进度 · 自动续编题号
              </span>
            </div>
          ) : (
            <span className="text-[11px] text-slate-500">将创建一个独立的新题库</span>
          )}
        </div>

        {/* Mode Tabs */}
        <div className="flex gap-1 border-b border-slate-100 bg-slate-50/70 px-5 pt-2">
          {(IS_STATIC_MODE
            ? [
                { id: 'zip' as const, label: '题库分享包 (.zip)', icon: Archive },
                { id: 'json' as const, label: 'JSON / 文本导入', icon: FileJson },
              ]
            : [
                { id: 'docx' as const, label: '文档导入 (Word / PDF)', icon: FileText },
                { id: 'json' as const, label: 'JSON / 文本导入', icon: FileJson },
                { id: 'zip' as const, label: '题库分享包 (.zip)', icon: Archive },
              ]
          ).map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTab(item.id);
                  setError(null);
                }}
                className={`inline-flex items-center gap-1.5 rounded-t-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                  tab === item.id
                    ? 'border-b-2 border-indigo-600 bg-white text-indigo-700'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* Main Content */}
        <div className="flex-1 overflow-y-auto p-5">
          {/* ============================================================== */}
          {/* TAB 1: Word (.docx / .doc) & PDF Smart Import                  */}
          {/* ============================================================== */}
          {tab === 'docx' && (
            <>
              <input
                ref={docxInputRef}
                type="file"
                multiple
                accept=".pdf,.docx,.doc,.png,.jpg,.jpeg,.webp,.bmp,.gif"
                className="hidden"
                onChange={(e) => {
                  const files = e.target.files;
                  if (files && files.length > 0) void handleDocxFiles(files);
                  e.target.value = '';
                }}
              />
              <input
                ref={addQuestionFilesInputRef}
                type="file"
                multiple
                accept={
                  session?.kind === 'pdf'
                    ? '.pdf,.png,.jpg,.jpeg,.webp,.bmp,.gif'
                    : '.docx,.doc'
                }
                className="hidden"
                onChange={(e) => {
                  const files = e.target.files;
                  if (files && files.length > 0) void handleAppendQuestionFiles(files);
                  e.target.value = '';
                }}
              />
              <input
                ref={answerFileInputRef}
                type="file"
                multiple
                accept=".pdf,.docx,.doc,.png,.jpg,.jpeg,.webp,.bmp,.gif"
                className="hidden"
                onChange={(e) => {
                  const files = e.target.files;
                  if (files && files.length > 0) void handleAttachAnswerFiles(files, 'replace');
                  e.target.value = '';
                }}
              />
              <input
                ref={appendAnswerFilesInputRef}
                type="file"
                multiple
                accept=".pdf,.png,.jpg,.jpeg,.webp,.bmp,.gif"
                className="hidden"
                onChange={(e) => {
                  const files = e.target.files;
                  if (files && files.length > 0) void handleAttachAnswerFiles(files, 'append');
                  e.target.value = '';
                }}
              />
            </>
          )}

          {tab === 'docx' && docxStage === 'upload' && (
            <div className="space-y-4">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (uploadingDocx) return;
                  const files = e.dataTransfer.files;
                  if (files && files.length > 0) void handleDocxFiles(files);
                }}
                onClick={() => {
                  if (!uploadingDocx) docxInputRef.current?.click();
                }}
                className={`flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/60 px-6 py-12 text-center transition-colors ${
                  uploadingDocx
                    ? 'cursor-default'
                    : 'cursor-pointer hover:border-indigo-300 hover:bg-indigo-50/30'
                }`}
              >
                {uploadingDocx ? (
                  <>
                    <Loader2 className="h-8 w-8 animate-spin text-indigo-600" />
                    <p className="mt-3 text-sm font-medium text-slate-700">
                      {uploadingIsPdf
                        ? '正在合并并读取 PDF / 图片页数，自动扫描章节目录...'
                        : uploadingIsLegacyDoc
                          ? '正在转换老版 .doc 并解包提取图片（约需数秒）...'
                          : '正在解包文档并提取图片...'}
                    </p>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCancelDocxUpload();
                      }}
                      className="mt-3 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 shadow-2xs hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>取消上传</span>
                    </button>
                  </>
                ) : (
                  <>
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                      <FileText className="h-6 w-6" />
                    </div>
                    <p className="mt-3 text-sm font-semibold text-slate-800">
                      拖入 Word / PDF / 题目截图，或点击选择文件（支持一次多选）
                    </p>
                    <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-500">
                      支持一次选中多份 PDF 或截图自动合并并按源文件分批，也支持在下一步随时继续添加文件、附加答案文档或直接粘贴答案截图合成「题+答 PDF」。
                    </p>
                  </>
                )}
              </div>
            </div>
          )}

          {tab === 'docx' && docxStage === 'handoff' && session && (
            <div className="space-y-4">
              {/* Uploaded File Card (native multi-file append, reorder, remove, replace & withdraw) */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDraggingOverWordCard(true);
                }}
                onDragLeave={() => setDraggingOverWordCard(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDraggingOverWordCard(false);
                  if (uploadingDocx || mutatingFiles) return;
                  const files = e.dataTransfer.files;
                  if (files && files.length > 0) void handleAppendQuestionFiles(files);
                }}
                className={`rounded-xl border px-4 py-3 transition-colors ${
                  draggingOverWordCard
                    ? 'border-indigo-400 bg-indigo-50/70 ring-2 ring-indigo-200'
                    : 'border-slate-200/90 bg-slate-50/80'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 ring-1 ring-indigo-100">
                      <FileText className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-slate-900">
                          {session.fileName}
                        </span>
                        {(session.sourceFiles?.length ?? 0) >= 2 && (
                          <span className="rounded-md bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                            共 {session.sourceFiles!.length} 个文件
                          </span>
                        )}
                        {session.convertedFromDoc && (
                          <span className="rounded-md bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">
                            已自动转为 .docx
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        {session.kind === 'pdf' ? (
                          <>
                            <span className="rounded-md bg-rose-50 px-2 py-0.5 font-medium text-rose-700">
                              PDF · 共 {session.pageCount ?? 0} 页
                            </span>
                            {(session.chapters?.length ?? 0) >= 2 && (
                              <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-indigo-700">
                                已自动识别 {session.chapters!.length} 章
                              </span>
                            )}
                            <span className="inline-flex items-center gap-1 rounded-md bg-violet-50 px-2 py-0.5 font-medium text-violet-700">
                              <ImageIcon className="h-3 w-3" />
                              {(session.figures?.length ?? 0) > 0
                                ? `自动标图 ${session.figures!.length} 处`
                                : '页边标尺坐标兜底'}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="rounded-md bg-white px-2 py-0.5 text-slate-600 ring-1 ring-slate-200">
                              共 {session.paragraphCount} 段 · 约 {session.totalChars} 字
                            </span>
                            {session.estimatedQuestionCount > 0 && (
                              <span className="rounded-md bg-white px-2 py-0.5 text-slate-600 ring-1 ring-slate-200">
                                估算约 {session.estimatedQuestionCount} 题
                              </span>
                            )}
                            <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-indigo-700">
                              <ImageIcon className="h-3 w-3" />
                              提取 {session.images.length} 张图片
                            </span>
                          </>
                        )}
                        {draggingOverWordCard && (
                          <span className="rounded-md bg-indigo-600 px-2 py-0.5 font-medium text-white">
                            松开以追加到当前文件列表
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    {uploadingDocx || mutatingFiles ? (
                      <div className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-medium text-indigo-700">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>
                          {mutatingFiles
                            ? '正在更新文件列表...'
                            : uploadingIsLegacyDoc
                              ? '正在转换新文件...'
                              : '正在解析新文件...'}
                        </span>
                        {uploadingDocx && (
                          <button
                            type="button"
                            onClick={handleCancelDocxUpload}
                            className="ml-1 rounded px-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            取消
                          </button>
                        )}
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => addQuestionFilesInputRef.current?.click()}
                          title={
                            session.kind === 'pdf'
                              ? '继续添加更多 PDF 或题目截图到此会话（也可直接拖入此卡片）'
                              : '继续添加更多 Word 文档到此会话（也可直接拖入此卡片）'
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50/80 px-2.5 py-1.5 text-xs font-medium text-indigo-700 shadow-2xs transition-colors hover:border-indigo-300 hover:bg-indigo-100/70"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>添加文件</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => requestWordFileAction('replace')}
                          title="重新选择文件并替换当前全部文件"
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 shadow-2xs transition-colors hover:border-indigo-300 hover:bg-indigo-50/60 hover:text-indigo-700"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          <span>更换文件</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => requestWordFileAction('discard')}
                          title="撤销当前上传的文件并返回上传页"
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-200/80 bg-white px-2.5 py-1.5 text-xs font-medium text-rose-600 shadow-2xs transition-colors hover:border-rose-300 hover:bg-rose-50"
                        >
                          <X className="h-3.5 w-3.5" />
                          <span>撤销文件</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Multi-file ordered list (shown when 2+ files are added) */}
                {(session.sourceFiles?.length ?? 0) >= 2 && (
                  <div className="mt-2.5 max-h-40 space-y-1 overflow-y-auto border-t border-slate-200/80 pt-2.5 pr-0.5">
                    {session.sourceFiles!.map((f, idx) => (
                      <div
                        key={f.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[11px] ring-1 ring-slate-200/70"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-slate-100 font-mono text-[10px] font-semibold text-slate-500">
                            {idx + 1}
                          </span>
                          <span
                            className={`shrink-0 rounded px-1 py-0.5 text-[10px] font-semibold ${
                              f.kind === 'image'
                                ? 'bg-amber-50 text-amber-700'
                                : f.kind === 'pdf'
                                  ? 'bg-rose-50 text-rose-700'
                                  : 'bg-indigo-50 text-indigo-700'
                            }`}
                          >
                            {f.kind === 'image' ? '截图' : f.kind === 'pdf' ? 'PDF' : 'Word'}
                          </span>
                          <span className="truncate font-medium text-slate-800" title={f.fileName}>
                            {f.fileName}
                          </span>
                          {f.startPage !== undefined && f.endPage !== undefined && (
                            <span className="shrink-0 font-mono text-[10px] text-slate-400">
                              {f.startPage === f.endPage
                                ? `P${f.startPage}`
                                : `P${f.startPage}–P${f.endPage}`}
                              {f.pageCount ? ` (${f.pageCount}页)` : ''}
                            </span>
                          )}
                          {f.startParagraph !== undefined && f.endParagraph !== undefined && (
                            <span className="shrink-0 font-mono text-[10px] text-slate-400">
                              P{f.startParagraph}–P{f.endParagraph}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {f.kind === 'docx' && f.annotatedDownloadUrl && (
                            <a
                              href={f.annotatedDownloadUrl}
                              download
                              title="单独下载此份标注版 Word"
                              className="rounded p-1 text-slate-400 hover:bg-indigo-50 hover:text-indigo-600"
                            >
                              <Download className="h-3 w-3" />
                            </a>
                          )}
                          <button
                            type="button"
                            disabled={mutatingFiles || idx === 0}
                            onClick={() => void handleMoveQuestionFile(idx, -1)}
                            title="上移"
                            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30"
                          >
                            <ArrowUp className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            disabled={mutatingFiles || idx === session.sourceFiles!.length - 1}
                            onClick={() => void handleMoveQuestionFile(idx, 1)}
                            title="下移"
                            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30"
                          >
                            <ArrowDown className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            disabled={mutatingFiles}
                            onClick={() => void handleRemoveQuestionFile(f.id)}
                            title="从此列表中移除"
                            className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {confirmWordAction && (
                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs text-amber-900">
                    <span className="inline-flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                      {wordBatches.length > 0
                        ? `当前已暂存 ${previewQuestions.length} 题，${confirmWordAction === 'discard' ? '撤销' : '更换'}文件将清空这些暂存内容。`
                        : `输入框中有未加入的 JSON 内容，${confirmWordAction === 'discard' ? '撤销' : '更换'}文件将一并清空。`}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmWordAction(null)}
                        className="rounded-md bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
                      >
                        保留当前文件
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const act = confirmWordAction;
                          setConfirmWordAction(null);
                          if (act === 'discard') {
                            resetDocxFlow({ deleteServerSession: true });
                          } else {
                            docxInputRef.current?.click();
                          }
                        }}
                        className="rounded-md bg-rose-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-700"
                      >
                        {confirmWordAction === 'discard' ? '确认撤销文件' : '确认选择新文件'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Optional Attached Answer File Slot (Separated Q/A + Screenshot Support) */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDraggingOverAnswerCard(true);
                }}
                onDragLeave={() => setDraggingOverAnswerCard(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDraggingOverAnswerCard(false);
                  if (attachingAnswer) return;
                  const files = e.dataTransfer.files;
                  if (files && files.length > 0) {
                    void handleAttachAnswerFiles(
                      files,
                      session.answerFile?.kind === 'pdf' ? 'append' : 'replace',
                    );
                  }
                }}
                className={`rounded-xl border px-4 py-2.5 transition-colors ${
                  draggingOverAnswerCard
                    ? 'border-emerald-400 bg-emerald-50/70 ring-2 ring-emerald-200'
                    : session.answerFile
                      ? 'border-emerald-200 bg-emerald-50/45'
                      : 'border-dashed border-slate-200 bg-slate-50/50 hover:border-indigo-300'
                }`}
              >
                {session.answerFile ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                        <span className="shrink-0 rounded-md bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                          已附答案
                        </span>
                        <span className="truncate font-semibold text-slate-800">
                          {session.answerFile.fileName}
                        </span>
                        {session.answerFile.kind === 'pdf' && session.answerFile.pageCount && (
                          <span className="shrink-0 rounded bg-white px-1.5 py-0.5 text-[11px] text-slate-600 ring-1 ring-emerald-200">
                            共 {session.answerFile.pageCount} 页
                            {(session.answerFile.imageCount ?? 0) > 0
                              ? ` · 含 ${session.answerFile.imageCount} 张截图`
                              : ''}
                            {(session.answerFile.chapters?.length ?? 0) >= 2
                              ? ` · 识别 ${session.answerFile.chapters!.length} 章`
                              : ''}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {attachingAnswer ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-600" />
                        ) : (
                          <>
                            {session.answerFile.kind === 'pdf' && (
                              <button
                                type="button"
                                onClick={() => appendAnswerFilesInputRef.current?.click()}
                                title="继续追加更多答案 PDF 或截图"
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/10 px-2 py-1 text-[11px] font-medium text-emerald-800 ring-1 ring-emerald-300/80 hover:bg-emerald-600/20"
                              >
                                <Plus className="h-3 w-3" />
                                <span>继续添加</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handlePasteAnswerFromClipboard()}
                              title="从剪贴板粘贴答案截图（也可直接按 Ctrl+V）"
                              className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50"
                            >
                              <ClipboardPaste className="h-3 w-3" />
                              <span>粘贴截图</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => answerFileInputRef.current?.click()}
                              className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50"
                            >
                              <RefreshCw className="h-3 w-3" />
                              <span>更换</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRemoveAnswerFile()}
                              className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11px] font-medium text-rose-600 ring-1 ring-rose-200 hover:bg-rose-50"
                            >
                              <X className="h-3 w-3" />
                              <span>移除</span>
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Attached answer files list (shown when 2+ files or image screenshots attached) */}
                    {session.answerFile.kind === 'pdf' &&
                      session.answerFile.files &&
                      (session.answerFile.files.length >= 2 ||
                        (session.answerFile.imageCount ?? 0) > 0) && (
                        <div className="max-h-32 space-y-1 overflow-y-auto border-t border-emerald-200/70 pt-2 pr-0.5">
                          {session.answerFile.files.map((af, idx) => (
                            <div
                              key={af.id}
                              className="flex items-center justify-between gap-2 rounded-lg bg-white px-2.5 py-1 text-[11px] ring-1 ring-emerald-200/60"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-emerald-50 font-mono text-[10px] font-semibold text-emerald-700">
                                  {idx + 1}
                                </span>
                                <span
                                  className={`shrink-0 rounded px-1 py-0.5 text-[10px] font-semibold ${
                                    af.kind === 'image'
                                      ? 'bg-amber-50 text-amber-700'
                                      : 'bg-emerald-50 text-emerald-700'
                                  }`}
                                >
                                  {af.kind === 'image' ? '截图' : 'PDF'}
                                </span>
                                <span className="truncate font-medium text-slate-800" title={af.fileName}>
                                  {af.fileName}
                                </span>
                                {af.startPage !== undefined && af.endPage !== undefined && (
                                  <span className="shrink-0 font-mono text-[10px] text-slate-400">
                                    {af.startPage === af.endPage
                                      ? `答 P${af.startPage}`
                                      : `答 P${af.startPage}–P${af.endPage}`}
                                  </span>
                                )}
                              </div>
                              <div className="flex shrink-0 items-center gap-0.5">
                                <button
                                  type="button"
                                  disabled={attachingAnswer || idx === 0}
                                  onClick={() => void handleMoveAnswerItem(idx, -1)}
                                  title="上移"
                                  className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30"
                                >
                                  <ArrowUp className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={
                                    attachingAnswer ||
                                    idx === session.answerFile!.files!.length - 1
                                  }
                                  onClick={() => void handleMoveAnswerItem(idx, 1)}
                                  title="下移"
                                  className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-30"
                                >
                                  <ArrowDown className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={attachingAnswer}
                                  onClick={() => void handleRemoveAnswerItem(af.id)}
                                  title="移除此份答案"
                                  className="rounded p-0.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 text-slate-600">
                      <FilePlus2 className="h-4 w-4 shrink-0 text-indigo-500" />
                      <span>
                        <strong className="font-medium text-slate-700">题答分离？</strong>
                        可附加参考答案（支持 .pdf / Word / 答案截图，可多选或直接 Ctrl+V 粘贴截图），自动合成单批「题+答 PDF」
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={attachingAnswer}
                        onClick={() => answerFileInputRef.current?.click()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50 disabled:opacity-50"
                      >
                        {attachingAnswer ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Plus className="h-3 w-3" />
                        )}
                        <span>附加答案（文件 / 截图）</span>
                      </button>
                      <button
                        type="button"
                        disabled={attachingAnswer}
                        onClick={() => void handlePasteAnswerFromClipboard()}
                        title="直接粘贴剪贴板中的答案截图（也可按 Ctrl+V）"
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:border-indigo-300 hover:bg-indigo-50/60 hover:text-indigo-700 disabled:opacity-50"
                      >
                        <ClipboardPaste className="h-3 w-3" />
                        <span>粘贴截图</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {session.unsupportedCount > 0 && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs text-amber-800">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <span>
                    检测到 {session.unsupportedCount} 张 Word 老式矢量/公式图（WMF/EMF），浏览器无法直接显示；导入预览时会自动标出，直接 Ctrl+V 截图替换即可。
                  </span>
                </div>
              )}

              {/* Primary Path: PDF Batch Slicing & Q+A Pairing OR Annotated .docx */}
              {session.kind === 'pdf' ? (
                <div className="rounded-2xl border border-indigo-200/80 bg-indigo-50/35 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-indigo-950">
                      PDF 分批切片工作台（保留原页公式与插图，直接拖给网页 Chat AI）
                    </div>
                    <span className="rounded-full bg-indigo-600 px-2 py-0.5 text-[10px] font-medium text-white">
                      {session.answerFile?.kind === 'pdf' ? '题答自动配对' : '0 门槛'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600">
                    每批切片会自动在右上角轻标 <code className="rounded bg-white px-1 font-mono text-[11px]">[#Page N]</code> 页码，AI 会将数学公式转成 LaTeX，并在配图题留 <code className="rounded bg-white px-1 font-mono text-[11px]">待补图</code> 供预览页一键框选裁剪。
                  </p>

                  {/* Slice Mode Controls */}
                  <div className="rounded-xl border border-indigo-100 bg-white/90 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-slate-600">切片方式：</span>
                        {(session.sourceFiles?.length ?? 0) >= 2 && (
                          <button
                            type="button"
                            onClick={() => rebuildPdfPlansFromSession(session, 'files')}
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              pdfSplitMode === 'files'
                                ? 'bg-indigo-600 text-white'
                                : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70'
                            }`}
                          >
                            <span>按源文件分批 ({session.sourceFiles!.length} 批)</span>
                            <span
                              className={`rounded px-1 text-[9px] font-semibold ${
                                pdfSplitMode === 'files'
                                  ? 'bg-white/20 text-white'
                                  : 'bg-indigo-100 text-indigo-700'
                              }`}
                            >
                              推荐
                            </span>
                          </button>
                        )}
                        {(session.chapters?.length ?? 0) >= 2 && (
                          <button
                            type="button"
                            onClick={() => rebuildPdfPlansFromSession(session, 'chapters')}
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              pdfSplitMode === 'chapters'
                                ? 'bg-indigo-600 text-white'
                                : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70'
                            }`}
                          >
                            <span>按识别章节 ({session.chapters!.length} 批)</span>
                            {(session.sourceFiles?.length ?? 0) < 2 && (
                              <span
                                className={`rounded px-1 text-[9px] font-semibold ${
                                  pdfSplitMode === 'chapters'
                                    ? 'bg-white/20 text-white'
                                    : 'bg-indigo-100 text-indigo-700'
                                }`}
                              >
                                推荐
                              </span>
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => rebuildPdfPlansFromSession(session, 'by_pages', pdfPagesPerBatch)}
                          className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            pdfSplitMode === 'by_pages'
                              ? 'bg-indigo-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70'
                          }`}
                        >
                          按固定页数
                        </button>
                        <button
                          type="button"
                          onClick={() => rebuildPdfPlansFromSession(session, 'single')}
                          className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            pdfSplitMode === 'single'
                              ? 'bg-indigo-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70'
                          }`}
                        >
                          整本不拆分
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={handleAddCustomPdfBatch}
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-indigo-50 hover:text-indigo-700"
                      >
                        <Plus className="h-3 w-3" />
                        <span>自定义切片</span>
                      </button>
                    </div>

                    {pdfSplitMode === 'by_pages' && (
                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-slate-500">每批页数：</span>
                        {[4, 6, 8, 12].map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => rebuildPdfPlansFromSession(session, 'by_pages', n)}
                            className={`rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                              pdfPagesPerBatch === n
                                ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-300'
                                : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
                            }`}
                          >
                            {n} 页
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Auto-figure & margin ruler toggle */}
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-indigo-50/60 px-2.5 py-1.5 text-[11px] text-indigo-900">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium">
                      <input
                        type="checkbox"
                        checked={annotatePdfSlices}
                        onChange={(e) => setAnnotatePdfSlices(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-indigo-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      <span>
                        切片 PDF 自动标注图号 [#Fn] 与页边 0–100 标尺
                      </span>
                    </label>
                    <span className="text-[10px] text-indigo-700/80">
                      {(session.figures?.length ?? 0) > 0
                        ? `已定位 ${session.figures!.length} 处插图，AI 引用 [[IMG:F1]] 后将从无框原页自动裁图`
                        : '扫描件/未框图可由 AI 报标尺坐标自动初裁，导入后可微调'}
                    </span>
                  </div>

                  {/* Batch List */}
                  <div className="max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
                    {pdfBatchPlans.map((plan) => {
                      const hasAnsPdf =
                        session.answerFile?.kind === 'pdf' &&
                        plan.aStart !== undefined &&
                        plan.aEnd !== undefined;
                      const qCount = Math.max(1, plan.qEnd - plan.qStart + 1);
                      const aCount = hasAnsPdf ? Math.max(1, plan.aEnd! - plan.aStart! + 1) : 0;
                      const combinedUrl = getPdfSliceDownloadUrl(session.sessionId, {
                        kind: hasAnsPdf ? 'combined' : 'question',
                        qStart: plan.qStart,
                        qEnd: plan.qEnd,
                        ...(hasAnsPdf ? { aStart: plan.aStart, aEnd: plan.aEnd } : {}),
                        label: plan.label,
                        annotate: annotatePdfSlices,
                      });
                      const qOnlyUrl = getPdfSliceDownloadUrl(session.sessionId, {
                        kind: 'question',
                        qStart: plan.qStart,
                        qEnd: plan.qEnd,
                        label: plan.label,
                        annotate: annotatePdfSlices,
                      });
                      const aOnlyUrl = hasAnsPdf
                        ? getPdfSliceDownloadUrl(session.sessionId, {
                            kind: 'answer',
                            aStart: plan.aStart,
                            aEnd: plan.aEnd,
                            label: `${plan.label}_答案`,
                          })
                        : '';
                      const isCopied = Boolean(copiedPdfBatchIds[plan.id]);

                      return (
                        <div
                          key={plan.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-white px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                            <span className="max-w-[11rem] truncate font-semibold text-slate-800" title={plan.label}>
                              {plan.label}
                            </span>

                            <div className="inline-flex items-center gap-1 rounded-md bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-600 ring-1 ring-slate-200/80">
                              <span>题 P</span>
                              <input
                                type="number"
                                min={1}
                                max={session.pageCount ?? 1}
                                value={plan.qStart}
                                onChange={(e) => updatePdfBatchField(plan.id, 'qStart', e.target.value)}
                                className="w-10 rounded border border-slate-200 bg-white px-1 text-center font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400"
                              />
                              <span>–</span>
                              <input
                                type="number"
                                min={1}
                                max={session.pageCount ?? 1}
                                value={plan.qEnd}
                                onChange={(e) => updatePdfBatchField(plan.id, 'qEnd', e.target.value)}
                                className="w-10 rounded border border-slate-200 bg-white px-1 text-center font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400"
                              />
                            </div>

                            {hasAnsPdf && (
                              <div className="inline-flex items-center gap-1 rounded-md bg-emerald-50/70 px-1.5 py-0.5 text-[11px] text-emerald-800 ring-1 ring-emerald-200/80">
                                <span>答 P</span>
                                <input
                                  type="number"
                                  min={1}
                                  max={session.answerFile?.pageCount ?? 1}
                                  value={plan.aStart}
                                  onChange={(e) => updatePdfBatchField(plan.id, 'aStart', e.target.value)}
                                  className="w-10 rounded border border-emerald-200 bg-white px-1 text-center font-mono text-[11px] text-slate-800 outline-none focus:border-emerald-400"
                                />
                                <span>–</span>
                                <input
                                  type="number"
                                  min={1}
                                  max={session.answerFile?.pageCount ?? 1}
                                  value={plan.aEnd}
                                  onChange={(e) => updatePdfBatchField(plan.id, 'aEnd', e.target.value)}
                                  className="w-10 rounded border border-emerald-200 bg-white px-1 text-center font-mono text-[11px] text-slate-800 outline-none focus:border-emerald-400"
                                />
                              </div>
                            )}

                            <span className="text-[10px] text-slate-400 tabular-nums">
                              共 {qCount + aCount} 页
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <a
                              href={combinedUrl}
                              download
                              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white shadow-2xs hover:bg-indigo-700"
                            >
                              <Download className="h-3 w-3" />
                              <span>{hasAnsPdf ? '下载题+答 PDF' : '下载本批 PDF'}</span>
                            </a>
                            {hasAnsPdf && (
                              <>
                                <a
                                  href={qOnlyUrl}
                                  download
                                  title="仅下载本批题目页"
                                  className="rounded-lg bg-slate-50 px-1.5 py-1 text-[10px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100"
                                >
                                  仅题
                                </a>
                                <a
                                  href={aOnlyUrl}
                                  download
                                  title="仅下载本批答案页"
                                  className="rounded-lg bg-slate-50 px-1.5 py-1 text-[10px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100"
                                >
                                  仅答
                                </a>
                              </>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleCopyPdfBatchPrompt(plan)}
                              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                isCopied
                                  ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                                  : 'bg-white text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50'
                              }`}
                            >
                              {isCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                              <span>{isCopied ? '已复制' : '复制 Prompt'}</span>
                            </button>
                            {pdfBatchPlans.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleRemovePdfBatch(plan.id)}
                                title="移除此切片"
                                className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
              <div className="rounded-2xl border border-indigo-200/80 bg-indigo-50/35 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-indigo-950">
                    推荐方式：把「标注版 Word」发给任意网页 Chat AI（0 门槛）
                  </div>
                  <span className="rounded-full bg-indigo-600 px-2 py-0.5 text-[10px] font-medium text-white">
                    最省心
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600">
                  已自动写入 <code className="rounded bg-white px-1 font-mono text-[11px]">[[IMG:img_01]]</code> 图片编号与 <code className="rounded bg-white px-1 font-mono text-[11px]">[#P12]</code> 段落锚点。下载后拖进豆包 / Kimi / DeepSeek / ChatGPT，粘贴 Prompt 发送即可：
                </p>

                {/* Configurable Split Strategy Bar */}
                <div className="mt-3 rounded-xl border border-indigo-100 bg-white/85 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-600">输出拆分：</span>
                      {(
                        [
                          { id: 'single' as const, label: '一次输出' },
                          { id: 'by_size' as const, label: '按每批题数' },
                          { id: 'by_parts' as const, label: '按指定批数' },
                        ]
                      ).map((opt) => {
                        const isRec = session.recommendedSplit.strategy === opt.id;
                        const active = wordSplitMode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => updateWordSplit(opt.id)}
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              active
                                ? 'bg-indigo-600 text-white'
                                : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70'
                            }`}
                          >
                            <span>{opt.label}</span>
                            {isRec && (
                              <span
                                className={`rounded px-1 py-0.2 text-[9px] font-semibold ${
                                  active ? 'bg-white/20 text-white' : 'bg-indigo-100 text-indigo-700'
                                }`}
                              >
                                推荐
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                    <span className="text-[11px] text-slate-400">
                      {session.recommendedSplit.reason}
                    </span>
                  </div>

                  {wordSplitMode === 'by_size' && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-slate-500">每批约：</span>
                      {SIZE_PRESETS.map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => updateWordSplit('by_size', n, wordPartCount)}
                          className={`rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors ${
                            wordBatchSize === n
                              ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-300'
                              : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
                          }`}
                        >
                          {n} 题
                        </button>
                      ))}
                      <div className="ml-1 inline-flex items-center gap-1">
                        <input
                          type="number"
                          min={5}
                          max={300}
                          value={wordBatchSize}
                          onChange={(e) => {
                            const val = Math.max(5, Math.min(300, Number(e.target.value) || 40));
                            updateWordSplit('by_size', val, wordPartCount);
                          }}
                          className="w-14 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-center font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400"
                        />
                        <span className="text-[11px] text-slate-500">题/批</span>
                      </div>
                    </div>
                  )}

                  {wordSplitMode === 'by_parts' && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-slate-500">均分为：</span>
                      {PART_PRESETS.map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => updateWordSplit('by_parts', wordBatchSize, n)}
                          className={`rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors ${
                            wordPartCount === n
                              ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-300'
                              : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
                          }`}
                        >
                          {n} 批
                        </button>
                      ))}
                      <div className="ml-1 inline-flex items-center gap-1">
                        <input
                          type="number"
                          min={2}
                          max={20}
                          value={wordPartCount}
                          onChange={(e) => {
                            const val = Math.max(2, Math.min(20, Number(e.target.value) || 2));
                            updateWordSplit('by_parts', wordBatchSize, val);
                          }}
                          className="w-12 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-center font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400"
                        />
                        <span className="text-[11px] text-slate-500">批</span>
                      </div>
                    </div>
                  )}
                </div>

                <div className="mt-3 flex flex-wrap gap-2">
                  <a
                    href={
                      (session.sourceFiles?.length ?? 0) >= 2
                        ? getAnnotatedBundleZipUrl(session.sessionId)
                        : session.annotatedDownloadUrl
                    }
                    download
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>
                      {(session.sourceFiles?.length ?? 0) >= 2
                        ? `1. 下载全部标注版 Word (.zip，共 ${session.sourceFiles!.length} 份)`
                        : '1. 下载标注版 Word'}
                    </span>
                  </a>

                  {session.answerFile && (
                    <a
                      href={
                        session.answerFile.kind === 'pdf'
                          ? session.answerFile.pdfUrl
                          : session.answerFile.annotatedDownloadUrl
                      }
                      download
                      className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2 text-xs font-medium text-emerald-800 hover:bg-emerald-100/70"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>
                        {session.answerFile.kind === 'pdf'
                          ? `下载参考答案 PDF（${session.answerFile.pageCount ?? 1} 页）`
                          : '下载附加答案文件'}
                      </span>
                    </a>
                  )}

                  <button
                    type="button"
                    onClick={handleCopyAnnotatedPrompt}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-white px-4 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                  >
                    {copiedAnnotatedPrompt ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                        <span className="text-emerald-700">已复制清洗 Prompt</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        <span>2. 复制清洗 Prompt（{wordPromptBadge}）</span>
                      </>
                    )}
                  </button>

                  {aiConfigured && (
                    <button
                      type="button"
                      disabled={aiCleaning}
                      onClick={handleAutoCleanWithApi}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                    >
                      {aiCleaning ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5 text-amber-300" />
                      )}
                      <span>{aiCleanStatus || '用内置 API 一键自动清洗'}</span>
                    </button>
                  )}
                </div>

                {/* Collapsible Text Chunks */}
                <div className="mt-3 border-t border-indigo-100/80 pt-2.5">
                  <button
                    type="button"
                    onClick={() => void handleToggleTextChunks()}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-indigo-700"
                  >
                    {showTextChunks ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    <span>
                      备选：按批次复制纯文本（当前 {session.chunks.length} 批，随上方拆分方式同步）
                    </span>
                    {rechunking && <Loader2 className="h-3 w-3 animate-spin text-indigo-500" />}
                  </button>

                  {showTextChunks && (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {session.chunks.map((ch) => (
                        <button
                          key={ch.index}
                          type="button"
                          onClick={() => handleCopyChunk(ch.index)}
                          className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                            copiedChunks[ch.index]
                              ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                              : 'bg-white text-slate-700 ring-1 ring-slate-200 hover:border-indigo-300 hover:text-indigo-700'
                          }`}
                        >
                          {copiedChunks[ch.index] ? (
                            <Check className="h-3 w-3" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          <span>
                            第 {ch.index} 批（P{ch.startParagraph}-P{ch.endParagraph}）
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              )}

              {/* Staged Batches Queue & Explicit Next-Step Banner */}
              {wordBatches.length > 0 && (
                <div className="space-y-2.5 rounded-xl border border-slate-200/90 bg-slate-50/70 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="inline-flex items-center gap-1 font-semibold text-slate-800">
                        <Layers className="h-3.5 w-3.5 text-indigo-600" />
                        已暂存 {wordBatches.length} 批 · 共 {previewQuestions.length} 题
                      </span>
                      {wordCoverage && (
                        <span className="rounded-md bg-white px-2 py-0.5 text-[11px] text-slate-600 ring-1 ring-slate-200 tabular-nums">
                          已覆盖 P{wordCoverage.minP}–P{wordCoverage.maxP} / {wordCoverage.totalP} 段（{wordCoverage.pct}%）
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      {wordUndoStack.length > 0 && (
                        <button
                          type="button"
                          onClick={() => void handleUndoWord()}
                          title={`撤销：${wordUndoStack[wordUndoStack.length - 1].actionLabel}`}
                          className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>撤销</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleClearWordBatches()}
                        className="rounded-lg px-2 py-1 text-[11px] font-medium text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      >
                        清空
                      </button>
                    </div>
                  </div>

                  {/* Batch Pills */}
                  <div className="flex flex-wrap gap-1.5">
                    {wordBatches.map((b) => {
                      const range = getBatchParagraphRange(b);
                      return (
                        <span
                          key={b.batchId}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200"
                        >
                          <span>{b.label}</span>
                          <span className="text-indigo-600 tabular-nums">{b.questions.length} 题</span>
                          {range && <span className="text-[10px] text-slate-400">{range}</span>}
                          <button
                            type="button"
                            onClick={() => void handleRemoveWordBatch(b.batchId)}
                            title={`移除${b.label}`}
                            className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      );
                    })}
                  </div>

                  {/* Duplicate Warning */}
                  {wordAllDupIds.size > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-800">
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                        检测到 {wordAllDupIds.size} 道重复题
                        {wordExistingDupIds.size > 0 && wordDuplicateIds.size > 0
                          ? `（其中 ${wordExistingDupIds.size} 题已在目标题库中，${wordDuplicateIds.size} 题为批内重复）`
                          : wordExistingDupIds.size > 0
                            ? '（目标题库中已存在相同题干）'
                            : '（可能是多复制了同一批或批次衔接重叠）'}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleDeduplicateWordBatches()}
                        className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                      >
                        一键去重
                      </button>
                    </div>
                  )}

                  {/* Explicit Continuation / Completion Banner */}
                  {wordLooksComplete ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs text-emerald-800">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                        已基本覆盖到文档末尾，可直接进入预览核对；如还有遗漏也可继续粘贴下一批。
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyWordContinuePrompt}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-200 hover:bg-emerald-50"
                      >
                        {copiedWordContinue ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedWordContinue ? '已复制话术' : '仍要继续？复制续写话术'}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-900">
                      <span>
                        还有下一批？复制下方指令发给 AI，再把回复的 JSON 粘贴到下方输入框累加：
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyWordContinuePrompt}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-medium text-white shadow-xs hover:bg-indigo-700"
                      >
                        {copiedWordContinue ? (
                          <>
                            <Check className="h-3 w-3" />
                            <span>已复制「继续」话术</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            <span>复制「继续下一批」话术</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {wordToast && (
                <div className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700">
                  {wordToast}
                </div>
              )}

              {/* Step 3: Paste JSON Output */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-800">
                    {wordBatches.length === 0
                      ? '3. 粘贴 AI 返回的 JSON（支持分多批在此页连续累加）'
                      : `3. 继续粘贴第 ${wordBatches.length + 1} 批 JSON（或直接进入预览核对）`}
                  </label>
                  {previewQuestions.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setDocxStage('review')}
                      className="text-xs font-medium text-indigo-600 hover:text-indigo-700"
                    >
                      去预览核对已暂存的 {previewQuestions.length} 题 →
                    </button>
                  )}
                </div>

                <textarea
                  value={batchJsonInput}
                  onChange={(e) => setBatchJsonInput(e.target.value)}
                  rows={7}
                  placeholder={
                    wordBatches.length === 0
                      ? '把 Chat AI 回复的 ```json ... ``` 直接粘贴到这里...'
                      : `把 Chat AI 回复的第 ${wordBatches.length + 1} 批 \`\`\`json ... \`\`\` 粘贴到这里...`
                  }
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-3 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
                />

                {autoCroppingStatus && (
                  <div className="flex items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs font-medium text-indigo-800">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />
                    <span>{autoCroppingStatus}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={handleModalClose}
                    className="rounded-lg px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={analyzing || Boolean(autoCroppingStatus) || !batchJsonInput.trim()}
                    onClick={() => void handleAddWordBatch(false)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3.5 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70 disabled:opacity-40"
                  >
                    {analyzing || autoCroppingStatus ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    <span>加入本批并继续粘贴</span>
                  </button>
                  <button
                    type="button"
                    disabled={
                      analyzing ||
                      Boolean(autoCroppingStatus) ||
                      (!batchJsonInput.trim() && previewQuestions.length === 0)
                    }
                    onClick={() => void handleAddWordBatch(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-40"
                  >
                    {(analyzing || autoCroppingStatus) && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    )}
                    <span>
                      {batchJsonInput.trim()
                        ? '加入并预览核对'
                        : `进入预览核对（${previewQuestions.length} 题）`}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'docx' && docxStage === 'review' && session && (
            <div className="space-y-4">
              {/* Compact Uploaded File Strip in Review */}
              <div className="rounded-xl border border-slate-200/80 bg-white px-3.5 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-indigo-600" />
                    <span className="truncate font-medium text-slate-800">{session.fileName}</span>
                    {session.convertedFromDoc && (
                      <span className="shrink-0 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                        已转 .docx
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {uploadingDocx ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>正在解析新文件...</span>
                        <button
                          type="button"
                          onClick={handleCancelDocxUpload}
                          className="ml-1 text-slate-400 hover:text-rose-600"
                        >
                          取消
                        </button>
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => requestWordFileAction('replace')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50/70 px-2 py-1 text-[11px] font-medium text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/60 hover:text-indigo-700"
                        >
                          <RefreshCw className="h-3 w-3" />
                          <span>更换文件</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => requestWordFileAction('discard')}
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-200/80 bg-white px-2 py-1 text-[11px] font-medium text-rose-600 hover:border-rose-300 hover:bg-rose-50"
                        >
                          <X className="h-3 w-3" />
                          <span>撤销文件</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {confirmWordAction && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/90 px-3 py-1.5 text-xs text-amber-900">
                    <span className="inline-flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                      当前已暂存 {previewQuestions.length} 题，{confirmWordAction === 'discard' ? '撤销' : '更换'}文件将清空这些暂存内容。
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmWordAction(null)}
                        className="rounded-md bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
                      >
                        保留当前文件
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const act = confirmWordAction;
                          setConfirmWordAction(null);
                          if (act === 'discard') {
                            resetDocxFlow({ deleteServerSession: true });
                          } else {
                            docxInputRef.current?.click();
                          }
                        }}
                        className="rounded-md bg-rose-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-700"
                      >
                        {confirmWordAction === 'discard' ? '确认撤销文件' : '确认选择新文件'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Audit & Undo Strip */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/80 px-4 py-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setReviewFilter('all')}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                      reviewFilter === 'all' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 ring-1 ring-slate-200'
                    }`}
                  >
                    全部 {previewQuestions.length} 题
                  </button>
                  <button
                    type="button"
                    onClick={() => setReviewFilter('images')}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                      reviewFilter === 'images' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600 ring-1 ring-slate-200'
                    }`}
                  >
                    含图题
                  </button>
                  <button
                    type="button"
                    onClick={() => setReviewFilter('issues')}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium ${
                      reviewFilter === 'issues'
                        ? 'bg-amber-600 text-white'
                        : issueIdSet.size > 0
                          ? 'bg-amber-50 text-amber-800 ring-1 ring-amber-200'
                          : 'bg-white text-slate-500 ring-1 ring-slate-200'
                    }`}
                  >
                    <AlertTriangle className="h-3 w-3" />
                    <span>待补图 / 异常 {issueIdSet.size}</span>
                  </button>
                  {wordAllDupIds.size > 0 && (
                    <button
                      type="button"
                      onClick={() => setReviewFilter('duplicates')}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium ${
                        reviewFilter === 'duplicates'
                          ? 'bg-rose-600 text-white'
                          : 'bg-rose-50 text-rose-700 ring-1 ring-rose-200'
                      }`}
                    >
                      <span>
                        重复题 {wordAllDupIds.size}
                        {wordExistingDupIds.size > 0 ? `（含库内 ${wordExistingDupIds.size}）` : ''}
                      </span>
                    </button>
                  )}
                  {wordAiAnswerCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setReviewFilter('ai_answer')}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium ${
                        reviewFilter === 'ai_answer'
                          ? 'bg-amber-600 text-white'
                          : 'bg-amber-50 text-amber-800 ring-1 ring-amber-200'
                      }`}
                    >
                      <AlertTriangle className="h-3 w-3" />
                      <span>AI参考答案 {wordAiAnswerCount}</span>
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={wordUndoStack.length === 0 || analyzing}
                    onClick={() => void handleUndoWord()}
                    title={
                      wordUndoStack.length > 0
                        ? `撤销：${wordUndoStack[wordUndoStack.length - 1].actionLabel}`
                        : '暂无可撤销操作'
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100 disabled:opacity-40"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>撤销{wordUndoStack.length > 0 ? ` (${wordUndoStack.length})` : ''}</span>
                  </button>

                  {audit && audit.unusedSessionImages.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowUnusedTray((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-amber-700 ring-1 ring-amber-200 hover:bg-amber-50"
                    >
                      <ImageIcon className="h-3.5 w-3.5" />
                      <span>未绑定原图 ({audit.unusedSessionImages.length})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setDocxStage('handoff')}
                    className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50"
                  >
                    <ArrowLeft className="h-3 w-3" />
                    <span>继续追加批次</span>
                  </button>
                </div>
              </div>

              {/* Batch Management Strip in Review */}
              {wordBatches.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/70 bg-white px-3.5 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-slate-400">已导入批次：</span>
                    {wordBatches.map((b) => {
                      const range = getBatchParagraphRange(b);
                      return (
                        <span
                          key={b.batchId}
                          className="inline-flex items-center gap-1 rounded-md bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700 ring-1 ring-slate-200/80"
                        >
                          <span className="font-medium">{b.label}</span>
                          <span className="text-indigo-600 tabular-nums">{b.questions.length}题</span>
                          {range && <span className="text-[10px] text-slate-400">{range}</span>}
                          <button
                            type="button"
                            onClick={() => void handleRemoveWordBatch(b.batchId)}
                            title={`撤销/移除${b.label}`}
                            className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                  {wordAllDupIds.size > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleDeduplicateWordBatches()}
                      className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                    >
                      一键去重（移除 {wordAllDupIds.size} 题）
                    </button>
                  )}
                </div>
              )}

              {wordToast && (
                <div className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700">
                  {wordToast}
                </div>
              )}

              {/* Unused Images Tray */}
              {showUnusedTray && audit && audit.unusedSessionImages.length > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-3">
                  <div className="mb-2 text-xs font-medium text-amber-900">
                    以下原图从 Word 中提取但尚未被任何题目引用（如果某题漏图，展开该题「原文对照与补图」即可一键绑定）：
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {audit.unusedSessionImages.map((img) => (
                      <div
                        key={img.id}
                        className="flex flex-col items-center gap-1 rounded-lg border border-amber-200/80 bg-white p-1.5"
                      >
                        {img.supported ? (
                          <img src={img.url} alt={img.id} className="h-14 w-20 rounded object-contain bg-slate-50" />
                        ) : (
                          <div className="flex h-14 w-20 items-center justify-center rounded bg-amber-50 text-[10px] text-amber-700">
                            WMF/EMF
                          </div>
                        )}
                        <span className="font-mono text-[10px] text-slate-600">
                          {img.id} {img.paragraphIndices[0] ? `(P${img.paragraphIndices[0]})` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Question Preview List */}
              <div className="max-h-[40vh] space-y-2.5 overflow-y-auto pr-1">
                {filteredPreviewQuestions.map((q, idx) => {
                  const hasIssue = issueIdSet.has(q.id);
                  const isInternalDup = wordDuplicateIds.has(q.id);
                  const isExistingDup = wordExistingDupIds.has(q.id);
                  const isDup = isInternalDup || isExistingDup;
                  const batchLabel = questionToBatchLabel.get(q.id);
                  const drawerOpen = activeDrawerQid === q.id;
                  const pIdx = q.source?.paragraphIndex;
                  const ctxParas = pIdx
                    ? sessionParagraphs.filter((p) => p.index >= pIdx - 2 && p.index <= pIdx + 4)
                    : [];
                  const nearbyImgIds = new Set(
                    (pIdx
                      ? sessionParagraphs.filter((p) => p.index >= pIdx - 5 && p.index <= pIdx + 8)
                      : sessionParagraphs.slice(0, 15)
                    ).flatMap((p) => p.images),
                  );
                  const nearbyImgs =
                    nearbyImgIds.size > 0
                      ? sessionImages.filter((img) => nearbyImgIds.has(img.id))
                      : sessionImages.slice(0, 10);

                  return (
                    <div
                      key={q.id}
                      className={`rounded-xl border p-3.5 ${
                        isDup
                          ? 'border-rose-300 bg-rose-50/25'
                          : hasIssue
                            ? 'border-amber-300 bg-amber-50/25'
                            : 'border-slate-200/80 bg-white'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] text-slate-400">#{idx + 1}</span>
                          <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                            {TYPE_LABELS[q.type]}
                          </span>
                          {q.tags[0] && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                              {q.tags[0]}
                            </span>
                          )}
                          {wordBatches.length > 1 && batchLabel && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                              {batchLabel}
                            </span>
                          )}
                          {q.source?.location && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                              {q.source.location}
                            </span>
                          )}
                          {isInternalDup && (
                            <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                              重复题
                            </span>
                          )}
                          {isExistingDup && (
                            <span
                              title="目标题库中已存在相同题干"
                              className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800"
                            >
                              库内已有
                            </span>
                          )}
                          {hasIssue && (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                              需检查图片
                            </span>
                          )}
                          {q.answerSource === 'ai' && (
                            <span
                              title="原素材未提供标答，此答案由 AI 生成，仅供参考"
                              className="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 ring-1 ring-amber-200/80"
                            >
                              <AlertTriangle className="h-2.5 w-2.5" />
                              AI参考答案
                            </span>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setActiveDrawerQid(drawerOpen ? null : q.id)}
                            className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                              drawerOpen
                                ? 'bg-indigo-600 text-white'
                                : 'bg-slate-50 text-slate-600 hover:bg-indigo-50 hover:text-indigo-700'
                            }`}
                          >
                            <Compass className="h-3 w-3" />
                            <span>{drawerOpen ? '收起对照' : '原文对照与补图'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeletePreviewQuestion(q.id)}
                            title="移除此题（可撤销）"
                            className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="mt-2 text-xs leading-relaxed text-slate-800">
                        <RichContent
                          text={q.stem}
                          imageUrlResolver={sessionImgResolver}
                          compact
                          onTodoClick={(rawToken) => {
                            if (session.kind === 'pdf' && session.pdfUrl) {
                              const parsedCrop = parsePdfCropToken(rawToken);
                              setPdfCropTarget({
                                questionId: q.id,
                                initialPage: parsedCrop?.page ?? q.source?.pageNumber ?? 1,
                                initialCropRect: parsedCrop?.rect,
                                hintText:
                                  parsedCrop?.hint ||
                                  rawToken.replace(/^(?:TODO|CROP)[:：\s-]*/i, '').trim() ||
                                  undefined,
                              });
                            } else {
                              setActiveDrawerQid(q.id);
                            }
                          }}
                        />
                        {session.kind === 'pdf' &&
                          session.pdfUrl &&
                          (() => {
                            const boundIds = Array.from(
                              new Set(
                                [
                                  ...extractImageTokens(q.stem),
                                  ...(q.options ?? []).flatMap((o) => extractImageTokens(o.text)),
                                  ...(Array.isArray(q.answer)
                                    ? q.answer.flatMap((a) => extractImageTokens(a))
                                    : extractImageTokens(q.answer)),
                                  ...(q.explanation ? extractImageTokens(q.explanation) : []),
                                ].filter(
                                  (tok) =>
                                    !tok.toUpperCase().startsWith('TODO') &&
                                    !tok.toUpperCase().startsWith('CROP'),
                                ),
                              ),
                            );
                            if (boundIds.length === 0) return null;
                            return (
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                {boundIds.map((imgId) => {
                                  const metaImg = sessionImages.find((im) => im.id === imgId);
                                  const pageHint = metaImg?.sourcePage ?? q.source?.pageNumber ?? 1;
                                  const badgeLabel =
                                    metaImg?.autoSource === 'figure'
                                      ? `自动标图 ${metaImg.figureId ?? imgId}`
                                      : metaImg?.autoSource === 'ai_crop'
                                        ? 'AI坐标初裁'
                                        : imgId;
                                  return (
                                    <button
                                      key={imgId}
                                      type="button"
                                      onClick={() =>
                                        setPdfCropTarget({
                                          questionId: q.id,
                                          initialPage: pageHint,
                                          initialCropRect: metaImg?.cropRect,
                                          replaceImgId: imgId,
                                          hintText: `正在微调 ${badgeLabel}（第 ${pageHint} 页）`,
                                        })
                                      }
                                      className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50/70 px-2 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100"
                                      title="打开原页并预置当前裁切框进行微调"
                                    >
                                      <Crop className="h-3 w-3" />
                                      <span>
                                        微调 {badgeLabel}（P{pageHint}）
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            );
                          })()}
                      </div>

                      <div
                        className={`mt-1.5 flex flex-wrap items-baseline gap-1 text-[11px] ${
                          q.answerSource === 'ai' ? 'text-amber-700' : 'text-emerald-700'
                        }`}
                      >
                        <span className="shrink-0 font-medium">
                          {q.answerSource === 'ai' ? 'AI参考答案：' : '答案：'}
                        </span>
                        <RichContent
                          text={Array.isArray(q.answer) ? q.answer.join('、') : q.answer}
                          imageUrlResolver={sessionImgResolver}
                          inline={q.type !== 'short_answer'}
                          compact
                        />
                      </div>

                      {/* Source Context & Ctrl+V / PDF Crop Drawer */}
                      {drawerOpen && (
                        <div className="mt-3 space-y-2.5 border-t border-slate-200/70 pt-3">
                          {session.kind === 'pdf' && session.pdfUrl && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-[11px] text-indigo-950">
                              <span className="inline-flex items-center gap-1.5">
                                <Crop className="h-3.5 w-3.5 text-indigo-600" />
                                直接在原 PDF 页面上拖拽拉框即可高清截取几何图/坐标系图
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setPdfCropTarget({
                                    questionId: q.id,
                                    initialPage: q.source?.pageNumber ?? 1,
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white shadow-2xs hover:bg-indigo-700"
                              >
                                <Crop className="h-3 w-3" />
                                <span>
                                  打开原 PDF {q.source?.pageNumber ? `第 ${q.source.pageNumber} 页` : ''}框选补图
                                </span>
                              </button>
                            </div>
                          )}

                          <div className="flex items-center justify-between rounded-lg border border-dashed border-indigo-300 bg-indigo-50/40 px-3 py-2 text-[11px] text-indigo-900">
                            <span className="inline-flex items-center gap-1.5">
                              <ClipboardPaste className="h-3.5 w-3.5 text-indigo-600" />
                              直接按 <kbd className="rounded bg-white px-1 py-0.5 font-mono ring-1 ring-indigo-200">Ctrl+V</kbd> 粘贴截图即可为本题补图 / 替换待补图
                            </span>
                            {pastingQid === q.id && (
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />
                            )}
                          </div>

                          {ctxParas.length > 0 && (
                            <div className="max-h-32 space-y-0.5 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/70 p-2 text-[11px] leading-relaxed">
                              {ctxParas.map((p) => (
                                <div
                                  key={p.index}
                                  className={`rounded px-1.5 py-0.5 ${
                                    p.index === pIdx ? 'bg-indigo-100/80 font-medium text-indigo-950' : 'text-slate-600'
                                  }`}
                                >
                                  <span className="mr-1 font-mono text-[10px] text-slate-400">P{p.index}</span>
                                  {p.text}
                                </div>
                              ))}
                            </div>
                          )}

                          {nearbyImgs.length > 0 && (
                            <div>
                              <div className="mb-1 text-[11px] text-slate-500">点击附近原图绑定到本题：</div>
                              <div className="flex flex-wrap gap-2">
                                {nearbyImgs.map((img) => (
                                  <button
                                    key={img.id}
                                    type="button"
                                    onClick={() => void attachImageToPreviewQuestion(q.id, img.id)}
                                    className="flex flex-col items-center gap-0.5 rounded-lg border border-slate-200 bg-white p-1 hover:border-indigo-400"
                                  >
                                    {img.supported ? (
                                      <img
                                        src={img.url}
                                        alt={img.id}
                                        className="h-12 w-16 rounded object-contain bg-slate-50"
                                      />
                                    ) : (
                                      <div className="flex h-12 w-16 items-center justify-center rounded bg-amber-50 text-[10px] text-amber-700">
                                        WMF
                                      </div>
                                    )}
                                    <span className="font-mono text-[10px] text-slate-600">{img.id}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Commit Form */}
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5">
                {importMode === 'replace' ? (
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium text-slate-500">题库名称</label>
                      <span className="text-[10px] text-slate-400">
                        保存时自动分配全局唯一 UUID，不会与已有题库冲突
                      </span>
                    </div>
                    <input
                      type="text"
                      value={bankTitle}
                      onChange={(e) => setBankTitle(e.target.value)}
                      placeholder="如：高数期中复习题库"
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-indigo-400"
                    />
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-700">
                    <span>
                      将向 <strong>《{selectedTargetBank?.title ?? targetBankId}》</strong> 追加{' '}
                      <strong className="text-indigo-700">{previewQuestions.length}</strong> 题
                      {selectedTargetBank
                        ? `（现有 ${selectedTargetBank.total} 题 → 合并后 ${selectedTargetBank.total + previewQuestions.length} 题）`
                        : ''}
                    </span>
                    <span className="text-[11px] text-slate-500">
                      原有配图、溯源与练习进度均会保留
                    </span>
                  </div>
                )}

                <div className="mt-3 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={handleModalClose}
                    className="rounded-lg px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-200/60"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={committing || previewQuestions.length === 0}
                    onClick={handleCommitDocxImport}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {committing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>
                      {importMode === 'append'
                        ? `确认追加（+${previewQuestions.length} 题）`
                        : `确认新建题库（${previewQuestions.length} 题）`}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* TAB 2: JSON / Text Import (Single-shot & Multi-batch Collector) */}
          {/* ============================================================== */}
          {tab === 'json' && (
            <div className="space-y-3.5">
              {/* Top Helper & Split Preference Bar */}
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={jsonFileRef}
                      type="file"
                      accept=".json,application/json"
                      onChange={handleJsonFileChange}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => jsonFileRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      <span>选择 .json 文件</span>
                    </button>

                    <div className="flex items-center gap-1">
                      {(
                        [
                          { id: 'single' as const, label: '一次输出' },
                          { id: 'by_size' as const, label: '按每批题数' },
                          { id: 'by_parts' as const, label: '按指定批数' },
                        ]
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setJsonSplitMode(opt.id)}
                          className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                            jsonSplitMode === opt.id
                              ? 'bg-indigo-600 text-white'
                              : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={handleCopyGeneralPrompt}
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                  >
                    {copiedGeneralPrompt ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                        <span className="text-emerald-700">已复制清洗 Prompt</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        <span>复制通用 AI 清洗 Prompt</span>
                      </>
                    )}
                  </button>
                </div>

                {jsonSplitMode === 'by_size' && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="text-[11px] text-slate-500">每批约：</span>
                    {SIZE_PRESETS.map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setJsonBatchSize(n)}
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                          jsonBatchSize === n
                            ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-300'
                            : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {n} 题
                      </button>
                    ))}
                    <input
                      type="number"
                      min={5}
                      max={300}
                      value={jsonBatchSize}
                      onChange={(e) => setJsonBatchSize(Math.max(5, Math.min(300, Number(e.target.value) || 50)))}
                      className="ml-1 w-14 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-center font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400"
                    />
                    <span className="text-[11px] text-slate-500">题/批</span>
                  </div>
                )}

                {jsonSplitMode === 'by_parts' && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="text-[11px] text-slate-500">均分为：</span>
                    {PART_PRESETS.map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setJsonPartCount(n)}
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                          jsonPartCount === n
                            ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-300'
                            : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {n} 批
                      </button>
                    ))}
                    <input
                      type="number"
                      min={2}
                      max={20}
                      value={jsonPartCount}
                      onChange={(e) => setJsonPartCount(Math.max(2, Math.min(20, Number(e.target.value) || 2)))}
                      className="ml-1 w-12 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-center font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400"
                    />
                    <span className="text-[11px] text-slate-500">批</span>
                  </div>
                )}
              </div>

              {/* Staged Batches Queue (JSON Tab) */}
              {jsonBatches.length > 0 && (
                <div className="space-y-2.5 rounded-xl border border-slate-200/90 bg-slate-50/70 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex flex-wrap items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <Layers className="h-3.5 w-3.5 text-indigo-600" />
                      已暂存 {jsonBatches.length} 批 · 共 {jsonPreviewQuestions.length} 题
                      {jsonAiAnswerCount > 0 && (
                        <span className="inline-flex items-center gap-0.5 rounded-md bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200/80">
                          <AlertTriangle className="h-2.5 w-2.5" />
                          含 {jsonAiAnswerCount} 题 AI参考
                        </span>
                      )}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setJsonShowPreview((v) => !v)}
                        className="rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50"
                      >
                        {jsonShowPreview ? '收起预览' : `预览/逐题删除 (${jsonPreviewQuestions.length})`}
                      </button>
                      {jsonUndoStack.length > 0 && (
                        <button
                          type="button"
                          onClick={() => void handleUndoJson()}
                          title={`撤销：${jsonUndoStack[jsonUndoStack.length - 1].actionLabel}`}
                          className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>撤销 ({jsonUndoStack.length})</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={resetJsonFlow}
                        className="rounded-lg px-2 py-1 text-[11px] font-medium text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      >
                        清空
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {jsonBatches.map((b) => (
                      <span
                        key={b.batchId}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200"
                      >
                        <span>{b.label}</span>
                        <span className="text-indigo-600 tabular-nums">{b.questions.length} 题</span>
                        <button
                          type="button"
                          onClick={() => void handleRemoveJsonBatch(b.batchId)}
                          title={`移除${b.label}`}
                          className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>

                  {jsonAllDupIds.size > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-800">
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                        检测到 {jsonAllDupIds.size} 道重复题
                        {jsonExistingDupIds.size > 0 && jsonDuplicateIds.size > 0
                          ? `（其中 ${jsonExistingDupIds.size} 题已在目标题库中，${jsonDuplicateIds.size} 题为批内重复）`
                          : jsonExistingDupIds.size > 0
                            ? '（目标题库中已存在相同题干）'
                            : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleDeduplicateJsonBatches()}
                        className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                      >
                        一键去重
                      </button>
                    </div>
                  )}

                  {/* Explicit Next-Step Banner */}
                  {jsonLastBatch?.hasMoreHint === false ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs text-emerald-800">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                        AI 已标注全部输出完毕，可直接点击下方「确认导入」。
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyJsonContinuePrompt}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-200 hover:bg-emerald-50"
                      >
                        {copiedJsonContinue ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedJsonContinue ? '已复制话术' : '复制续写话术'}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-900">
                      <span>
                        还有下一批？复制下方指令发给 AI，再把回复粘贴到输入框点击「加入本批」累加：
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyJsonContinuePrompt}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-medium text-white shadow-xs hover:bg-indigo-700"
                      >
                        {copiedJsonContinue ? (
                          <>
                            <Check className="h-3 w-3" />
                            <span>已复制「继续」话术</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            <span>复制「继续下一批」话术</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {/* Inline Preview & Per-Question Delete */}
                  {jsonShowPreview && (
                    <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-lg border border-slate-200 bg-white p-2.5">
                      {jsonPreviewQuestions.map((q, idx) => {
                        const isInternalDup = jsonDuplicateIds.has(q.id);
                        const isExistingDup = jsonExistingDupIds.has(q.id);
                        const isDup = isInternalDup || isExistingDup;
                        return (
                          <div
                            key={q.id}
                            className={`flex items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                              isDup ? 'border-rose-200 bg-rose-50/40' : 'border-slate-100 bg-slate-50/40'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono text-[10px] text-slate-400">#{idx + 1}</span>
                                <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                                  {TYPE_LABELS[q.type]}
                                </span>
                                {isInternalDup && (
                                  <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                                    重复
                                  </span>
                                )}
                                {isExistingDup && (
                                  <span
                                    title="目标题库中已存在相同题干"
                                    className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800"
                                  >
                                    库内已有
                                  </span>
                                )}
                                {q.answerSource === 'ai' && (
                                  <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 ring-1 ring-amber-200/80">
                                    AI参考
                                  </span>
                                )}
                                <span className="truncate text-slate-800">{stripImageTokens(q.stem)}</span>
                              </div>
                              <div
                                className={`mt-0.5 truncate text-[11px] ${
                                  q.answerSource === 'ai' ? 'text-amber-700' : 'text-emerald-700'
                                }`}
                              >
                                {q.answerSource === 'ai' ? 'AI参考答案：' : '答案：'}
                                {Array.isArray(q.answer) ? q.answer.join('、') : q.answer}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => void handleDeleteJsonQuestion(q.id)}
                              title="移除此题（可撤销）"
                              className="shrink-0 rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {jsonToast && (
                <div className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700">
                  {jsonToast}
                </div>
              )}

              {/* Loaded JSON File Bar or Quick Clear */}
              {loadedJsonFile ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200/80 bg-indigo-50/40 px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    <FileJson className="h-4 w-4 shrink-0 text-indigo-600" />
                    <span className="truncate font-semibold text-slate-800">{loadedJsonFile.name}</span>
                    <span className="shrink-0 rounded-md bg-white px-1.5 py-0.5 text-[11px] text-slate-500 ring-1 ring-slate-200 tabular-nums">
                      {formatFileSize(loadedJsonFile.size)}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => jsonFileRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 shadow-2xs hover:border-indigo-300 hover:bg-indigo-50/60 hover:text-indigo-700"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>更换文件</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDiscardJsonFile}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200/80 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-600 shadow-2xs hover:border-rose-300 hover:bg-rose-50"
                    >
                      <X className="h-3 w-3" />
                      <span>撤销文件</span>
                    </button>
                  </div>
                </div>
              ) : (
                jsonText.trim().length > 0 && (
                  <div className="flex items-center justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        setJsonText('');
                        setError(null);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <X className="h-3 w-3" />
                      <span>清空输入内容</span>
                    </button>
                  </div>
                )
              )}

              {/* JSON Paste Textarea */}
              <textarea
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
                rows={jsonBatches.length > 0 ? 6 : 9}
                placeholder={
                  jsonBatches.length === 0
                    ? '粘贴标准 QuizFlow JSON（支持直接粘贴带 ```json 代码块的 AI 输出，也支持分批粘贴累加）...'
                    : `继续粘贴第 ${jsonBatches.length + 1} 批 AI 返回的 JSON...`
                }
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-3 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
              />

              {/* Commit Metadata (when creating a new bank with staged batches) or Append Summary */}
              {importMode === 'replace' && jsonBatches.length > 0 && (
                <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3">
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label className="text-[11px] font-medium text-slate-500">题库名称</label>
                    <span className="text-[10px] text-slate-400">
                      保存时自动分配全局唯一 UUID，不会与已有题库冲突
                    </span>
                  </div>
                  <input
                    type="text"
                    value={jsonBankTitle}
                    onChange={(e) => setJsonBankTitle(e.target.value)}
                    placeholder="如：课程复习题库"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-indigo-400"
                  />
                </div>
              )}

              {importMode === 'append' && selectedTargetBank && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-100 bg-indigo-50/40 px-3.5 py-2.5 text-xs text-slate-700">
                  <span>
                    将追加到 <strong>《{selectedTargetBank.title}》</strong>（当前 {selectedTargetBank.total} 题）
                  </span>
                  <span className="text-[11px] text-slate-500">自动续编题号，不覆盖原题与进度</span>
                </div>
              )}

              {jsonBatches.length > 0 && jsonText.trim() && (
                <div className="text-right text-[11px] text-amber-700">
                  输入框中还有未加入的 JSON，请先点击「加入本批并继续粘贴」再确认导入。
                </div>
              )}

              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleModalClose}
                  className="rounded-lg px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={validatingJson || !jsonText.trim()}
                  onClick={() => void handleAddJsonBatch()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3.5 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70 disabled:opacity-40"
                >
                  {validatingJson ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  <span>加入本批并继续粘贴</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleSubmitJson()}
                  disabled={
                    submittingJson ||
                    (jsonBatches.length === 0 ? !jsonText.trim() : Boolean(jsonText.trim()))
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
                >
                  {submittingJson && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {jsonBatches.length > 0
                      ? importMode === 'append'
                        ? `确认追加（+${jsonPreviewQuestions.length} 题）`
                        : `确认新建题库（${jsonPreviewQuestions.length} 题）`
                      : importMode === 'append'
                        ? '直接校验并追加'
                        : '直接校验并导入'}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* TAB 3: Bank Share Package (.zip)                               */}
          {/* ============================================================== */}
          {tab === 'zip' && (
            <div className="space-y-4">
              {IS_STATIC_MODE && (
                <div className="rounded-xl border border-indigo-100 bg-indigo-50/50 px-3.5 py-2.5 text-xs leading-relaxed text-indigo-900">
                  在电脑版 QuizFlow 的「题库」页点击 <strong>导出包</strong> 生成 <code className="rounded bg-white/80 px-1 py-0.5 text-[11px]">.zip</code>，传到手机后在此选择即可完整导入题目与配图。
                </div>
              )}
              <input
                ref={zipFileRef}
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleSelectZipFile(file);
                  e.target.value = '';
                }}
              />

              {!selectedZipFile ? (
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const file = e.dataTransfer.files?.[0];
                    if (file) handleSelectZipFile(file);
                  }}
                  onClick={() => zipFileRef.current?.click()}
                  className="flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/60 px-6 py-12 text-center transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
                >
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                    <Archive className="h-6 w-6" />
                  </div>
                  <p className="mt-3 text-sm font-semibold text-slate-800">
                    拖入 QuizFlow 题库包 (.quizflow.zip) 或点击选择
                  </p>
                  <p className="mt-1.5 max-w-md text-xs text-slate-500">
                    {importMode === 'append' && selectedTargetBank
                      ? `将压缩包内的题目、配图与原文溯源追加到《${selectedTargetBank.title}》（自动防图片重名，保留原进度）。`
                      : '一键导入别人分享的完整题库（自动包含题目、所有配图与原文溯源信息）。'}
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDraggingOverZipCard(true);
                    }}
                    onDragLeave={() => setDraggingOverZipCard(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDraggingOverZipCard(false);
                      const file = e.dataTransfer.files?.[0];
                      if (file) handleSelectZipFile(file);
                    }}
                    className={`rounded-xl border px-4 py-4 transition-colors ${
                      draggingOverZipCard
                        ? 'border-indigo-400 bg-indigo-50/70 ring-2 ring-indigo-200'
                        : 'border-slate-200/90 bg-slate-50/80'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600 ring-1 ring-indigo-100">
                          <Archive className="h-4.5 w-4.5" />
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-semibold text-slate-900">
                              {selectedZipFile.name}
                            </span>
                            <span className="rounded-md bg-white px-2 py-0.5 text-[11px] text-slate-500 ring-1 ring-slate-200 tabular-nums">
                              {formatFileSize(selectedZipFile.size)}
                            </span>
                          </div>
                          <p className="text-xs text-slate-500">
                            {importMode === 'append' && selectedTargetBank
                              ? `确认后将把包内题目、配图与原文溯源追加到《${selectedTargetBank.title}》（自动防图片重名，保留原进度）。`
                              : '确认后将作为独立新题库导入（包含题目、配图与原文溯源）。'}
                          </p>
                        </div>
                      </div>

                      {!submittingZip && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => zipFileRef.current?.click()}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 shadow-2xs transition-colors hover:border-indigo-300 hover:bg-indigo-50/60 hover:text-indigo-700"
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            <span>更换文件</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedZipFile(null);
                              setError(null);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-200/80 bg-white px-2.5 py-1.5 text-xs font-medium text-rose-600 shadow-2xs transition-colors hover:border-rose-300 hover:bg-rose-50"
                          >
                            <X className="h-3.5 w-3.5" />
                            <span>撤销文件</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      disabled={submittingZip}
                      onClick={handleModalClose}
                      className="rounded-lg px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={submittingZip}
                      onClick={() => void handleConfirmZipImport()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {submittingZip && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>
                        {submittingZip
                          ? importMode === 'append'
                            ? '正在追加题库包...'
                            : '正在导入题库包...'
                          : importMode === 'append'
                            ? '确认追加题库包'
                            : '确认导入题库包'}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
              {error}
            </div>
          )}
        </div>
      </div>

      {session?.kind === 'pdf' && session.pdfUrl && pdfCropTarget && (
        <PdfCropModal
          open={Boolean(pdfCropTarget)}
          pdfUrl={session.pdfUrl}
          pdfFileName={session.fileName}
          pageCount={session.pageCount}
          initialPage={pdfCropTarget.initialPage}
          initialCropRect={pdfCropTarget.initialCropRect}
          title={pdfCropTarget.replaceImgId ? '微调配图裁切框' : undefined}
          answerPdfUrl={session.answerFile?.kind === 'pdf' ? session.answerFile.pdfUrl : undefined}
          answerPageCount={
            session.answerFile?.kind === 'pdf' ? session.answerFile.pageCount : undefined
          }
          hintText={pdfCropTarget.hintText}
          onClose={() => setPdfCropTarget(null)}
          onCropped={handlePdfCroppedForPreviewQuestion}
        />
      )}
    </div>
  );
}
