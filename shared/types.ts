export type QuestionType =
  | 'single_choice'
  | 'multiple_choice'
  | 'true_false'
  | 'fill_blank'
  | 'short_answer';

export interface QuestionOption {
  key: string;
  text: string;
}

export interface QuestionSource {
  docId?: string;
  file?: string;
  location?: string;
  paragraphIndex?: number;
  pageNumber?: number;
  excerpt?: string;
}

export type AnswerSource = 'official' | 'ai';

export interface Question {
  id: string;
  number?: number;
  type: QuestionType;
  stem: string;
  options?: QuestionOption[];
  answer: string | string[];
  answerSource?: AnswerSource;
  keyPoints?: string[];
  tags: string[];
  explanation?: string;
  source?: QuestionSource;
}

export interface QuestionBank {
  id: string;
  title: string;
  description?: string;
  sourceFile?: string;
  createdAt: string;
  updatedAt: string;
  questions: Question[];
}

export type SelfGrade = 'know' | 'fuzzy' | 'forgot';

export interface QuestionProgress {
  attempts: number;
  correctCount: number;
  wrongCount: number;
  consecutiveCorrect: number;
  inWrongBook: boolean;
  marked: boolean;
  lastAnswer?: string | string[];
  lastSelfGrade?: SelfGrade;
  lastAnsweredAt?: string;
  updatedAt?: string;
  aiExplanation?: string;
  userNote?: string;
}

export interface BankProgress {
  bankId: string;
  updatedAt: string;
  records: Record<string, QuestionProgress>;
}

export interface AiSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface SyncSettings {
  code: string;
  serverUrl: string;
  lastSyncedAt?: string;
  autoSync?: boolean;
}

export type UpdateSource = 'worker' | 'github' | 'mirror';

export interface UpdateSettings {
  autoCheck: boolean;
  source: UpdateSource;
  customProxyUrl?: string;
  lastCheckedAt?: string;
  ignoredVersion?: string;
}

export type RuntimeMode = 'portable' | 'source' | 'pwa';

export interface UpdateManifestAsset {
  name: string;
  size: number;
  sha256?: string;
  downloadUrl?: string;
}

export interface UpdateManifest {
  format: 'quizflow-update-manifest-v1';
  version: string;
  tag: string;
  publishedAt: string;
  releaseUrl: string;
  notes: string;
  updateZip?: UpdateManifestAsset;
  portableZip?: UpdateManifestAsset;
}

export interface UpdateInfoResponse {
  version: string;
  runtimeMode: RuntimeMode;
  canSelfUpdate: boolean;
  repo: string;
  defaultWorkerUrl: string;
  state: 'idle' | 'downloading' | 'verifying' | 'staging' | 'restarting' | 'error';
  message?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  runtimeMode: RuntimeMode;
  canSelfUpdate: boolean;
  hasRelease: boolean;
  hasUpdate: boolean;
  latestVersion?: string;
  tag?: string;
  publishedAt?: string;
  releaseUrl?: string;
  notes?: string;
  updateZip?: UpdateManifestAsset;
  usedChannel: UpdateSource;
  usedEndpoint?: string;
  fallbackNotice?: string;
  checkedAt: string;
}

export interface AppSettings {
  ai: AiSettings;
  wrongBookClearStreak: number;
  instantFeedback: boolean;
  lastBankId?: string;
  sync?: SyncSettings;
  update?: UpdateSettings;
}

export interface ChapterStat {
  tag: string;
  total: number;
  attempted: number;
  correct: number;
  wrongInBook: number;
  marked: number;
  accuracy: number;
}

export interface BankSummary {
  id: string;
  title: string;
  description?: string;
  sourceFile?: string;
  total: number;
  attempted: number;
  masteredCount: number;
  wrongCount: number;
  markedCount: number;
  aiAnswerCount?: number;
  accuracy: number;
  typeCounts: Partial<Record<QuestionType, number>>;
  chapters: ChapterStat[];
  createdAt: string;
  updatedAt: string;
}

export type DrawMode = 'random' | 'wrong' | 'marked' | 'unseen' | 'sequential';

export interface DrawOptions {
  mode: DrawMode;
  tags?: string[];
  types?: QuestionType[];
  count?: number;
}

export interface SubmitAnswerPayload {
  questionId: string;
  answer?: string | string[];
  isCorrect?: boolean;
  selfGrade?: SelfGrade;
  mode?: string;
}

export interface SubmitAnswerResult {
  progress: QuestionProgress;
  isCorrect: boolean;
  correctAnswer: string | string[];
}

export interface DocxImageInfo {
  id: string;
  filename: string;
  ext: string;
  supported: boolean;
  warning?: string;
  url: string;
  paragraphIndices: number[];
  sourcePage?: number;
  cropRect?: PdfNormalizedRect;
  autoSource?: 'figure' | 'ai_crop';
  figureId?: string;
}

export interface DocxParagraph {
  index: number;
  text: string;
  images: string[];
}

export interface DocxChunk {
  index: number;
  total: number;
  startParagraph: number;
  endParagraph: number;
  charCount: number;
  text: string;
  images: string[];
}

export type SplitStrategy = 'single' | 'by_size' | 'by_parts';

export interface RecommendedSplit {
  strategy: 'single' | 'by_size';
  batchSize: number;
  partCount: number;
  reason: string;
}

export type SourceDocKind = 'docx' | 'pdf';

export interface PdfNormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfDetectedFigure {
  id: string;
  page: number;
  rect: PdfNormalizedRect;
  kind: 'image' | 'form' | 'vector';
}

export interface PdfChapterSpan {
  index: number;
  title: string;
  chapterKey?: string;
  startPage: number;
  endPage: number;
  midPageStart?: boolean;
}

export interface PdfBatchPlan {
  id: string;
  label: string;
  qStart: number;
  qEnd: number;
  aStart?: number;
  aEnd?: number;
}

export interface SessionSourceFileEntry {
  id: string;
  fileName: string;
  kind: 'pdf' | 'image' | 'docx';
  startPage?: number;
  endPage?: number;
  pageCount?: number;
  chapters?: PdfChapterSpan[];
  figures?: PdfDetectedFigure[];
  startParagraph?: number;
  endParagraph?: number;
  paragraphCount?: number;
  imageCount?: number;
  convertedFromDoc?: boolean;
  annotatedDownloadUrl?: string;
}

export interface AttachedAnswerFileInfo {
  kind: SourceDocKind;
  fileName: string;
  pageCount?: number;
  chapters?: PdfChapterSpan[];
  paragraphCount?: number;
  convertedFromDoc?: boolean;
  annotatedDownloadUrl?: string;
  pdfUrl?: string;
  files?: SessionSourceFileEntry[];
  imageCount?: number;
}

export interface DocxSessionSummary {
  sessionId: string;
  kind?: SourceDocKind;
  fileName: string;
  createdAt: string;
  paragraphCount: number;
  totalChars: number;
  estimatedQuestionCount: number;
  recommendedSplit: RecommendedSplit;
  images: DocxImageInfo[];
  chunks: DocxChunk[];
  annotatedDownloadUrl: string;
  unsupportedCount: number;
  convertedFromDoc?: boolean;
  converterUsed?: string;
  pageCount?: number;
  pdfUrl?: string;
  chapters?: PdfChapterSpan[];
  figures?: PdfDetectedFigure[];
  sourceFiles?: SessionSourceFileEntry[];
  answerFile?: AttachedAnswerFileInfo;
}

export interface SourceDocumentIndex {
  docId?: string;
  kind?: SourceDocKind;
  fileName: string;
  createdAt: string;
  paragraphs: DocxParagraph[];
  images: Array<{ id: string; filename: string; supported: boolean }>;
  pdfFilename?: string;
  pageCount?: number;
  answerPdfFilename?: string;
  answerPageCount?: number;
}

export interface BankSourceIndex {
  bankId: string;
  fileName: string;
  createdAt: string;
  paragraphs: DocxParagraph[];
  images: Array<{ id: string; filename: string; supported: boolean }>;
  documents?: SourceDocumentIndex[];
}

export interface QuestionSourceContext {
  hasSource: boolean;
  docKind?: SourceDocKind;
  fileName?: string;
  source?: QuestionSource;
  contextParagraphs: DocxParagraph[];
  nearbyImages: Array<{ id: string; filename: string; url: string; supported: boolean }>;
  pdfUrl?: string;
  pdfPageCount?: number;
  pageNumber?: number;
  answerPdfUrl?: string;
  answerPdfPageCount?: number;
}

export interface AnswerPatchItem {
  id?: string;
  number?: number;
  answer: string | string[];
  keyPoints?: string[];
  explanation?: string;
}

export interface BackfillAnswersResult {
  bank: QuestionBank;
  summary: BankSummary;
  appliedCount: number;
  skippedIds: string[];
}

export interface ImportAuditResult {
  boundImageIds: string[];
  todoQuestionIds: string[];
  missingImageRefs: Array<{ questionId: string; imgId: string }>;
  unsupportedImageRefs: Array<{ questionId: string; imgId: string }>;
  unusedSessionImages: DocxImageInfo[];
}

export interface ProgressSnapshot {
  format: 'quizflow-progress-v1';
  exportedAt: string;
  banks: Record<string, BankProgress>;
}

export interface ProgressMergeStats {
  banksMerged: number;
  addedCount: number;
  updatedCount: number;
  keptLocalCount: number;
}

export interface CloudSyncResponse {
  snapshot: ProgressSnapshot;
  updatedAt: string;
  wroteCloud: boolean;
  stats: {
    totalBanks: number;
    addedCount: number;
    updatedCount: number;
    keptCloudCount: number;
  };
}
