import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Check,
  CheckCircle2,
  Compass,
  Copy,
  Eye,
  Flame,
  Loader2,
  RotateCcw,
  Sparkles,
  Stethoscope,
  X,
  XCircle,
} from 'lucide-react';
import type {
  BankProgress,
  BankSummary,
  DrawMode,
  Question,
  QuestionProgress,
  SelfGrade,
} from '../../shared/types';
import {
  fetchExplainPromptApi,
  fetchShortGradePromptApi,
  getAssetUrl,
  overrideAnswerApi,
  patchQuestionProgressApi,
  streamAiShortGrade,
  submitAnswerApi,
} from '../api';
import { AiPanel } from './AiPanel';
import { MarkdownMath } from './MarkdownMath';
import { QuestionEditorModal } from './QuestionEditorModal';
import { RichContent, stripImageTokens } from './RichContent';

export interface PracticeSession {
  id: string;
  mode: DrawMode;
  label: string;
  questions: Question[];
}

interface SessionResponse {
  answer?: string | string[];
  isCorrect: boolean;
  correctAnswer: string | string[];
  selfGrade?: SelfGrade;
}

interface PracticeViewProps {
  bankId: string;
  session: PracticeSession;
  progress: BankProgress;
  defaultInstantFeedback: boolean;
  aiConfigured: boolean;
  onProgressChange: (questionId: string, updated: QuestionProgress) => void;
  onQuestionUpdated: (updated: Question, summary: BankSummary) => void;
  onQuestionDeleted: (questionId: string, summary: BankSummary) => void;
  onExit: () => void;
  onRestartWrong: (wrongQuestions: Question[]) => void;
  onNewRandom: () => void;
  onOpenDiagnosis: () => void;
  onOpenSettings: () => void;
}

const TYPE_BADGE: Record<Question['type'], string> = {
  single_choice: '单选',
  multiple_choice: '多选',
  true_false: '判断',
  fill_blank: '填空',
  short_answer: '简答',
};

export function PracticeView({
  bankId,
  session,
  progress,
  defaultInstantFeedback,
  aiConfigured,
  onProgressChange,
  onQuestionUpdated,
  onQuestionDeleted,
  onExit,
  onRestartWrong,
  onNewRandom,
  onOpenDiagnosis,
  onOpenSettings,
}: PracticeViewProps) {
  const [index, setIndex] = useState(0);
  const [instantMode, setInstantMode] = useState(defaultInstantFeedback);
  const [responses, setResponses] = useState<Record<string, SessionResponse>>({});
  const [draftMulti, setDraftMulti] = useState<string[]>([]);
  const [draftBlanks, setDraftBlanks] = useState<string[]>(['']);
  const [draftText, setDraftText] = useState('');
  const [revealedShort, setRevealedShort] = useState(false);
  const [checkedKeyPoints, setCheckedKeyPoints] = useState<Record<number, boolean>>({});
  const [shortGradeMd, setShortGradeMd] = useState('');
  const [gradingShort, setGradingShort] = useState(false);
  const [copiedGradePrompt, setCopiedGradePrompt] = useState(false);
  const [examSubmitted, setExamSubmitted] = useState(false);
  const [finished, setFinished] = useState(false);
  const [showAi, setShowAi] = useState(false);
  const [autoTriggerAi, setAutoTriggerAi] = useState(false);
  const [copied, setCopied] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);

  const blankInputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const gradeAbortRef = useRef<AbortController | null>(null);

  // Reset local state only when a new practice session starts (keyed by explicit session.id)
  useEffect(() => {
    setIndex(0);
    setResponses({});
    setDraftMulti([]);
    setDraftBlanks(['']);
    setDraftText('');
    setRevealedShort(false);
    setCheckedKeyPoints({});
    setShortGradeMd('');
    setGradingShort(false);
    setExamSubmitted(false);
    setFinished(false);
    setShowAi(false);
    setAutoTriggerAi(false);
  }, [session.id]);

  // Safely clamp index if a question is deleted mid-session
  useEffect(() => {
    if (session.questions.length > 0 && index >= session.questions.length) {
      setIndex(session.questions.length - 1);
    }
  }, [session.questions.length, index]);

  const current = session.questions[index];
  const currentProgress = current ? progress.records[current.id] : undefined;
  const currentResponse = current ? responses[current.id] : undefined;
  const currentBlankCount =
    current?.type === 'fill_blank'
      ? Array.isArray(current.answer)
        ? Math.max(1, current.answer.length)
        : 1
      : 0;
  const isRevealed = Boolean(currentResponse) && (instantMode || examSubmitted);
  const imageResolver = (imgId: string) => getAssetUrl(bankId, imgId);

  // Sync per-question drafts when navigating
  useEffect(() => {
    if (!current) return;
    gradeAbortRef.current?.abort();
    setRevealedShort(false);
    setCheckedKeyPoints({});
    setShortGradeMd('');
    setGradingShort(false);
    setAutoTriggerAi(false);
    const existing = responses[current.id];
    if (current.type === 'multiple_choice') {
      setDraftMulti(Array.isArray(existing?.answer) ? existing.answer : []);
    } else if (current.type === 'fill_blank') {
      const blankCount = Array.isArray(current.answer) ? Math.max(1, current.answer.length) : 1;
      if (Array.isArray(existing?.answer)) {
        setDraftBlanks(
          Array.from({ length: blankCount }, (_, i) => String(existing.answer?.[i] ?? '')),
        );
      } else if (typeof existing?.answer === 'string') {
        setDraftBlanks([existing.answer, ...Array(Math.max(0, blankCount - 1)).fill('')]);
      } else {
        setDraftBlanks(Array(blankCount).fill(''));
      }
    } else if (current.type === 'short_answer') {
      setDraftText(typeof existing?.answer === 'string' ? existing.answer : '');
    }
    const rec = progress.records[current.id];
    setShowAi(Boolean(existing && (instantMode || examSubmitted) && rec?.aiExplanation));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, current?.id, current?.type, currentBlankCount]);

  const answeredCount = Object.keys(responses).length;
  const totalCount = session.questions.length;

  async function recordAndStore(
    question: Question,
    payload: { answer?: string | string[]; selfGrade?: SelfGrade },
  ) {
    const res = await submitAnswerApi(bankId, {
      questionId: question.id,
      answer: payload.answer,
      selfGrade: payload.selfGrade,
      mode: session.mode,
    });
    setResponses((prev) => ({
      ...prev,
      [question.id]: {
        answer: payload.answer,
        isCorrect: res.isCorrect,
        correctAnswer: res.correctAnswer,
        selfGrade: payload.selfGrade,
      },
    }));
    onProgressChange(question.id, res.progress);
    if (instantMode && res.progress.aiExplanation) {
      setShowAi(true);
    }
  }

  async function handleSelectSingle(key: string) {
    if (!current) return;
    if (instantMode && currentResponse) return;
    await recordAndStore(current, { answer: key });
  }

  function handleToggleMulti(key: string) {
    if (!current || (instantMode && currentResponse)) return;
    setDraftMulti((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key].sort(),
    );
  }

  async function handleSubmitMulti() {
    if (!current || draftMulti.length === 0) return;
    await recordAndStore(current, { answer: draftMulti });
  }

  async function handleSubmitFill() {
    if (!current) return;
    const trimmed = draftBlanks.map((b) => b.trim());
    if (trimmed.every((b) => !b)) return;
    const payload = trimmed.length > 1 ? trimmed : trimmed[0];
    await recordAndStore(current, { answer: payload });
  }

  async function handleOverrideCorrect() {
    if (!current || !currentResponse || currentResponse.isCorrect) return;
    const res = await overrideAnswerApi(bankId, current.id, true);
    setResponses((prev) => ({
      ...prev,
      [current.id]: {
        ...prev[current.id],
        isCorrect: true,
      },
    }));
    onProgressChange(current.id, res.progress);
  }

  async function handleShortGrade(grade: SelfGrade) {
    if (!current) return;
    await recordAndStore(current, { answer: draftText.trim() || undefined, selfGrade: grade });
  }

  async function handleAiGradeShort() {
    if (!current) return;
    if (!aiConfigured) {
      onOpenSettings();
      return;
    }
    gradeAbortRef.current?.abort();
    const ctrl = new AbortController();
    gradeAbortRef.current = ctrl;
    setGradingShort(true);
    setShortGradeMd('');
    try {
      await streamAiShortGrade(
        bankId,
        current.id,
        draftText,
        (acc) => setShortGradeMd(acc),
        ctrl.signal,
      );
    } catch (err: unknown) {
      if ((err as Error).name !== 'AbortError') {
        setShortGradeMd(`批改失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setGradingShort(false);
    }
  }

  async function handleCopyShortGradePrompt() {
    if (!current) return;
    const prompt = await fetchShortGradePromptApi(bankId, current.id, draftText);
    await navigator.clipboard.writeText(prompt);
    setCopiedGradePrompt(true);
    setTimeout(() => setCopiedGradePrompt(false), 1800);
  }

  async function handleToggleMark() {
    if (!current) return;
    const next = !currentProgress?.marked;
    const updated = await patchQuestionProgressApi(bankId, current.id, { marked: next });
    onProgressChange(current.id, updated);
  }

  async function handleToggleWrongBook() {
    if (!current) return;
    const next = !currentProgress?.inWrongBook;
    const updated = await patchQuestionProgressApi(bankId, current.id, { inWrongBook: next });
    onProgressChange(current.id, updated);
  }

  async function handleCopyPrompt() {
    if (!current) return;
    const prompt = await fetchExplainPromptApi(bankId, current.id);
    await navigator.clipboard.writeText(prompt);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  function handleNext() {
    if (index < totalCount - 1) {
      setIndex((i) => i + 1);
    } else {
      if (!instantMode && !examSubmitted) {
        setExamSubmitted(true);
      }
      setFinished(true);
    }
  }

  function handlePrev() {
    if (index > 0) setIndex((i) => i - 1);
  }

  // Keyboard shortcuts
  useEffect(() => {
    if (finished || editorOpen || !current) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const key = e.key.toLowerCase();
      if (key === 'm') {
        e.preventDefault();
        void handleToggleMark();
        return;
      }
      if (key === 'arrowright' || key === 'enter') {
        if (currentResponse || !instantMode) {
          e.preventDefault();
          handleNext();
        }
        return;
      }
      if (key === 'arrowleft') {
        e.preventDefault();
        handlePrev();
        return;
      }

      if (current.type === 'true_false') {
        if (key === 't' || key === '1' || key === 'y') {
          e.preventDefault();
          void handleSelectSingle('T');
        } else if (key === 'f' || key === '2' || key === 'n') {
          e.preventDefault();
          void handleSelectSingle('F');
        }
        return;
      }

      if (current.type === 'single_choice' && current.options) {
        const mapIdx: Record<string, number> = {
          a: 0,
          '1': 0,
          b: 1,
          '2': 1,
          c: 2,
          '3': 2,
          d: 3,
          '4': 3,
        };
        if (key in mapIdx) {
          const opt = current.options[mapIdx[key]];
          if (opt) {
            e.preventDefault();
            void handleSelectSingle(opt.key);
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finished, editorOpen, current, currentResponse, instantMode, index, totalCount, currentProgress?.marked]);

  const sessionStats = useMemo(() => {
    let correct = 0;
    const wrongList: Question[] = [];
    for (const q of session.questions) {
      const r = responses[q.id];
      if (r?.isCorrect) {
        correct += 1;
      } else if (r) {
        wrongList.push(q);
      }
    }
    const accuracy = answeredCount > 0 ? Math.round((correct / answeredCount) * 100) : 0;
    return { correct, wrongList, accuracy };
  }, [session.questions, responses, answeredCount]);

  if (!current) {
    return (
      <div className="mx-auto max-w-xl px-4 py-16 text-center">
        <p className="text-sm text-slate-500">当前筛选条件下没有题目</p>
        <button
          type="button"
          onClick={onExit}
          className="mt-4 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-medium text-white"
        >
          返回总览
        </button>
      </div>
    );
  }

  // Session Complete View
  if (finished) {
    return (
      <div className="mx-auto max-w-[680px] px-4 py-8 sm:px-6">
        <div className="rounded-2xl border border-slate-200/80 bg-white p-6 shadow-xs sm:p-8">
          <div className="flex flex-col items-center text-center">
            <div className="flex h-20 w-20 items-center justify-center rounded-full bg-indigo-50 text-2xl font-bold text-indigo-600 tabular-nums ring-4 ring-indigo-50/60">
              {sessionStats.accuracy}%
            </div>
            <h2 className="mt-4 text-lg font-semibold text-slate-900">本轮练习完成</h2>
            <div className="mt-2 flex items-center gap-4 text-xs text-slate-500 tabular-nums">
              <span>已答 {answeredCount} / {totalCount}</span>
              <span className="text-emerald-600">正确 {sessionStats.correct}</span>
              <span className="text-rose-600">错题 {sessionStats.wrongList.length}</span>
            </div>
          </div>

          {sessionStats.wrongList.length > 0 && (
            <div className="mt-6 border-t border-slate-100 pt-5">
              <div className="mb-3 flex items-center justify-between text-xs font-semibold text-slate-500">
                <span>本轮错题（已自动收入错题本并提升复习权重）</span>
                <span className="tabular-nums">{sessionStats.wrongList.length} 题</span>
              </div>
              <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                {sessionStats.wrongList.map((q) => {
                  const r = responses[q.id];
                  const qIdx = session.questions.findIndex((item) => item.id === q.id);
                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => {
                        setExamSubmitted(true);
                        setFinished(false);
                        setIndex(qIdx >= 0 ? qIdx : 0);
                      }}
                      className="flex w-full items-start justify-between gap-3 rounded-xl border border-slate-200/80 bg-slate-50/60 px-3.5 py-2.5 text-left transition-colors hover:border-indigo-200 hover:bg-indigo-50/30"
                    >
                      <div className="min-w-0">
                        <div className="line-clamp-2 text-xs font-medium text-slate-800">
                          {stripImageTokens(q.stem)}
                        </div>
                        <div className="mt-1 flex items-center gap-2 text-[11px]">
                          <span className="text-rose-600">
                            你的作答: {Array.isArray(r?.answer) ? r.answer.join(' / ') : r?.answer || '未掌握'}
                          </span>
                          <span className={q.answerSource === 'ai' ? 'text-amber-700' : 'text-emerald-600'}>
                            {q.answerSource === 'ai' ? 'AI参考' : '正解'}: {Array.isArray(q.answer) ? q.answer.join(' / ') : q.answer}
                          </span>
                        </div>
                      </div>
                      <span className="shrink-0 text-[11px] font-medium text-indigo-600">复盘</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
            {sessionStats.wrongList.length > 0 && (
              <button
                type="button"
                onClick={() => onRestartWrong(sessionStats.wrongList)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2.5 text-xs font-medium text-white shadow-xs hover:bg-rose-700"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>重刷本轮错题</span>
              </button>
            )}
            <button
              type="button"
              onClick={onNewRandom}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
            >
              <span>再来一组</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
            {sessionStats.wrongList.length > 0 && (
              <button
                type="button"
                onClick={onOpenDiagnosis}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Stethoscope className="h-3.5 w-3.5 text-rose-500" />
                <span>AI 诊断</span>
              </button>
            )}
            <button
              type="button"
              onClick={onExit}
              className="rounded-xl px-3.5 py-2.5 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            >
              返回总览
            </button>
          </div>
        </div>
      </div>
    );
  }

  const progressBarPct = ((index + 1) / totalCount) * 100;
  const checkedCount = Object.values(checkedKeyPoints).filter(Boolean).length;
  const isAiAnswer = current.answerSource === 'ai';

  return (
    <div className="mx-auto max-w-[740px] px-4 py-6 sm:px-6">
      {/* Top Meta Bar */}
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onExit}
            title="返回总览"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-white hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
          <span className="text-xs font-semibold text-slate-700 tabular-nums">
            {index + 1} <span className="font-normal text-slate-400">/ {totalCount}</span>
          </span>
          <span className="rounded-full bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200/80">
            {session.label}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setInstantMode((v) => !v)}
            title="切换即时判题或交卷判题"
            className="rounded-full bg-white px-2.5 py-1 text-[11px] font-medium text-slate-500 ring-1 ring-slate-200/80 transition-colors hover:text-slate-800"
          >
            {instantMode ? '即时判题' : '交卷模式'}
          </button>

          <button
            type="button"
            onClick={handleToggleMark}
            title="收藏标记 (快捷键 M)"
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium ring-1 transition-colors ${
              currentProgress?.marked
                ? 'bg-amber-50 text-amber-700 ring-amber-200'
                : 'bg-white text-slate-500 ring-slate-200/80 hover:text-slate-800'
            }`}
          >
            <Bookmark
              className={`h-3 w-3 ${currentProgress?.marked ? 'fill-amber-500 text-amber-500' : ''}`}
            />
            <span>{currentProgress?.marked ? '已标记' : '标记'}</span>
          </button>
        </div>
      </div>

      {/* Hairline Progress Bar */}
      <div className="mb-5 h-1 w-full overflow-hidden rounded-full bg-slate-200/70">
        <div
          className="h-full rounded-full bg-indigo-600 transition-all duration-300"
          style={{ width: `${progressBarPct}%` }}
        />
      </div>

      {/* Main Question Card */}
      <article className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-[0_2px_8px_rgba(15,23,42,0.04)] sm:p-7">
        {/* Tags row */}
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
            {TYPE_BADGE[current.type]}
          </span>
          {current.tags.map((tag) => (
            <span
              key={tag}
              className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600"
            >
              {tag}
            </span>
          ))}
          {currentProgress?.inWrongBook ? (
            <span className="inline-flex items-center gap-0.5 rounded-md bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-600">
              <Flame className="h-3 w-3" />
              错题本
            </span>
          ) : currentProgress && currentProgress.consecutiveCorrect >= 1 ? (
            <span className="inline-flex items-center gap-0.5 rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 tabular-nums">
              连对 {currentProgress.consecutiveCorrect} 次
            </span>
          ) : null}
        </div>

        {/* Question Stem */}
        <h2 className="text-[17px] leading-[1.7] font-medium text-slate-900">
          <RichContent
            text={current.stem}
            imageUrlResolver={imageResolver}
            onTodoClick={() => setEditorOpen(true)}
          />
        </h2>

        {/* Options / Answer Area */}
        <div className="mt-6">
          {/* True / False 2-column cards */}
          {current.type === 'true_false' && (
            <div className="grid grid-cols-2 gap-3">
              {[
                { key: 'T', label: '正确', hint: 'T / 1' },
                { key: 'F', label: '错误', hint: 'F / 2' },
              ].map((item) => {
                const selected = currentResponse?.answer === item.key;
                const correctKey = (Array.isArray(current.answer)
                  ? current.answer[0]
                  : current.answer
                ).toUpperCase();
                const isCorrectOpt = item.key === correctKey;

                let tileClass =
                  'border-slate-200/90 bg-white text-slate-800 hover:border-indigo-300 hover:bg-indigo-50/30';
                if (isRevealed) {
                  if (isCorrectOpt) {
                    tileClass = 'border-emerald-300 bg-emerald-50/80 text-emerald-900';
                  } else if (selected) {
                    tileClass = 'border-rose-300 bg-rose-50/80 text-rose-900';
                  } else {
                    tileClass = 'border-slate-200/60 bg-slate-50/40 text-slate-400';
                  }
                } else if (selected) {
                  tileClass = 'border-indigo-400 bg-indigo-50/60 text-indigo-950';
                }

                return (
                  <button
                    key={item.key}
                    type="button"
                    disabled={isRevealed}
                    onClick={() => handleSelectSingle(item.key)}
                    className={`flex items-center justify-between rounded-xl border px-4 py-4 text-left transition-all disabled:cursor-default ${tileClass}`}
                  >
                    <div className="flex items-center gap-2.5">
                      {item.key === 'T' ? (
                        <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                      ) : (
                        <XCircle className="h-5 w-5 text-rose-500" />
                      )}
                      <span className="text-[15px] font-semibold">{item.label}</span>
                    </div>
                    <span className="hidden font-mono text-[11px] text-slate-400 sm:inline">{item.hint}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Single Choice */}
          {current.type === 'single_choice' && current.options && (
            <div className="space-y-2.5">
              {current.options.map((opt) => {
                const selected = currentResponse?.answer === opt.key;
                const correctKey = Array.isArray(current.answer)
                  ? current.answer[0]
                  : current.answer;
                const isCorrectOpt = opt.key.toUpperCase() === correctKey.toUpperCase();

                let tileClass =
                  'border-slate-200/90 bg-white text-slate-800 hover:border-indigo-300 hover:bg-indigo-50/30';
                let badgeClass = 'bg-slate-100 text-slate-600';

                if (isRevealed) {
                  if (isCorrectOpt) {
                    tileClass = 'border-emerald-300 bg-emerald-50/70 text-emerald-950';
                    badgeClass = 'bg-emerald-600 text-white';
                  } else if (selected) {
                    tileClass = 'border-rose-300 bg-rose-50/70 text-rose-950';
                    badgeClass = 'bg-rose-500 text-white';
                  } else {
                    tileClass = 'border-slate-200/60 bg-slate-50/40 text-slate-400';
                    badgeClass = 'bg-slate-100 text-slate-400';
                  }
                } else if (selected) {
                  tileClass = 'border-indigo-400 bg-indigo-50/60 text-indigo-950';
                  badgeClass = 'bg-indigo-600 text-white';
                }

                return (
                  <button
                    key={opt.key}
                    type="button"
                    disabled={isRevealed}
                    onClick={() => handleSelectSingle(opt.key)}
                    className={`flex min-h-[48px] w-full items-start gap-3.5 rounded-xl border px-3.5 py-3.5 text-left transition-all disabled:cursor-default sm:px-4 ${tileClass}`}
                  >
                    <span
                      className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-xs font-semibold transition-colors ${badgeClass}`}
                    >
                      {opt.key}
                    </span>
                    <div className="flex-1 text-[15px] leading-relaxed">
                      <RichContent
                        text={opt.text}
                        imageUrlResolver={imageResolver}
                        compact
                        onTodoClick={() => setEditorOpen(true)}
                      />
                    </div>
                    {isRevealed && isCorrectOpt && (
                      <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
                    )}
                    {isRevealed && selected && !isCorrectOpt && (
                      <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-rose-500" />
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* Multiple Choice */}
          {current.type === 'multiple_choice' && current.options && (
            <div className="space-y-2.5">
              {current.options.map((opt) => {
                const checked = draftMulti.includes(opt.key);
                const expectedSet = new Set(
                  (Array.isArray(current.answer) ? current.answer : [current.answer]).map((x) =>
                    x.toUpperCase(),
                  ),
                );
                const isCorrectOpt = expectedSet.has(opt.key.toUpperCase());

                let tileClass = checked
                  ? 'border-indigo-400 bg-indigo-50/60 text-indigo-950'
                  : 'border-slate-200/90 bg-white text-slate-800 hover:border-indigo-300';
                let badgeClass = checked ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600';

                if (isRevealed) {
                  if (isCorrectOpt) {
                    tileClass = 'border-emerald-300 bg-emerald-50/70 text-emerald-950';
                    badgeClass = 'bg-emerald-600 text-white';
                  } else if (checked) {
                    tileClass = 'border-rose-300 bg-rose-50/70 text-rose-950';
                    badgeClass = 'bg-rose-500 text-white';
                  } else {
                    tileClass = 'border-slate-200/60 bg-slate-50/40 text-slate-400';
                    badgeClass = 'bg-slate-100 text-slate-400';
                  }
                }

                return (
                  <button
                    key={opt.key}
                    type="button"
                    disabled={isRevealed}
                    onClick={() => handleToggleMulti(opt.key)}
                    className={`flex min-h-[48px] w-full items-start gap-3.5 rounded-xl border px-3.5 py-3.5 text-left transition-all sm:px-4 ${tileClass}`}
                  >
                    <span
                      className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${badgeClass}`}
                    >
                      {opt.key}
                    </span>
                    <div className="flex-1 text-[15px] leading-relaxed">
                      <RichContent
                        text={opt.text}
                        imageUrlResolver={imageResolver}
                        compact
                        onTodoClick={() => setEditorOpen(true)}
                      />
                    </div>
                  </button>
                );
              })}

              {!isRevealed && (
                <div className="pt-2">
                  <button
                    type="button"
                    disabled={draftMulti.length === 0}
                    onClick={handleSubmitMulti}
                    className="rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-40"
                  >
                    确认提交（已选 {draftMulti.join('、') || '无'}）
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Fill Blank (single or multi-blank) */}
          {current.type === 'fill_blank' && (
            <div className="space-y-2.5">
              {draftBlanks.map((val, bi) => (
                <div key={bi} className="flex items-center gap-2.5">
                  {draftBlanks.length > 1 && (
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-xs font-semibold text-slate-600 tabular-nums">
                      {bi + 1}
                    </span>
                  )}
                  <input
                    ref={(el) => {
                      blankInputRefs.current[bi] = el;
                    }}
                    type="text"
                    value={val}
                    disabled={isRevealed}
                    onChange={(e) =>
                      setDraftBlanks((prev) =>
                        prev.map((item, idx2) => (idx2 === bi ? e.target.value : item)),
                      )
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isRevealed) {
                        e.preventDefault();
                        if (bi < draftBlanks.length - 1) {
                          blankInputRefs.current[bi + 1]?.focus();
                        } else {
                          void handleSubmitFill();
                        }
                      }
                    }}
                    placeholder={
                      draftBlanks.length > 1 ? `输入第 ${bi + 1} 空答案...` : '输入答案后按 Enter 提交...'
                    }
                    className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-4 py-3 text-sm text-slate-900 outline-none focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100 disabled:bg-slate-50"
                  />
                </div>
              ))}
              {!isRevealed && (
                <button
                  type="button"
                  disabled={draftBlanks.every((b) => !b.trim())}
                  onClick={handleSubmitFill}
                  className="rounded-xl bg-indigo-600 px-5 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-40"
                >
                  确认提交
                </button>
              )}
              {isRevealed && (
                <div
                  className={`rounded-xl border px-4 py-3 text-sm ${
                    isAiAnswer
                      ? 'border-amber-200 bg-amber-50/70 text-amber-950'
                      : 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                  }`}
                >
                  <span className="font-medium">
                    {isAiAnswer ? 'AI 参考答案（非标答，仅供参考）：' : '参考答案：'}
                  </span>
                  <RichContent
                    text={
                      Array.isArray(current.answer)
                        ? current.answer.map((a) => a.split('|')[0]).join(' ； ')
                        : current.answer.split('|')[0]
                    }
                    imageUrlResolver={imageResolver}
                    compact
                  />
                </div>
              )}
            </div>
          )}

          {/* Short Answer */}
          {current.type === 'short_answer' && (
            <div className="space-y-3.5">
              <textarea
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                rows={4}
                placeholder="先在脑海回忆或写下关键要点..."
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-3.5 text-sm text-slate-800 outline-none focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
              />

              {!revealedShort && !currentResponse ? (
                <button
                  type="button"
                  onClick={() => setRevealedShort(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-medium text-white hover:bg-indigo-700"
                >
                  <Eye className="h-3.5 w-3.5" />
                  <span>显示参考答案</span>
                </button>
              ) : (
                <div className="space-y-3">
                  <div
                    className={`rounded-xl border p-4 text-sm leading-relaxed text-slate-800 ${
                      isAiAnswer
                        ? 'border-amber-200 bg-amber-50/40'
                        : 'border-slate-200 bg-slate-50/80'
                    }`}
                  >
                    <div
                      className={`mb-1.5 flex items-center gap-1.5 text-xs font-semibold ${
                        isAiAnswer ? 'text-amber-800' : 'text-slate-500'
                      }`}
                    >
                      {isAiAnswer && <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />}
                      <span>{isAiAnswer ? 'AI 参考答案（非标答，仅供参考）' : '参考答案'}</span>
                    </div>
                    <RichContent
                      text={
                        Array.isArray(current.answer) ? current.answer.join('\n') : current.answer
                      }
                      imageUrlResolver={imageResolver}
                    />

                    {current.keyPoints && current.keyPoints.length > 0 && (
                      <div className="mt-3 border-t border-slate-200/70 pt-2.5">
                        <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-slate-500">
                          <span>点击勾选你答中的得分要点：</span>
                          <span className="tabular-nums text-indigo-600">
                            {checkedCount} / {current.keyPoints.length}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {current.keyPoints.map((kp, kIdx) => {
                            const hit = Boolean(checkedKeyPoints[kIdx]);
                            return (
                              <button
                                key={kIdx}
                                type="button"
                                onClick={() =>
                                  setCheckedKeyPoints((prev) => ({ ...prev, [kIdx]: !prev[kIdx] }))
                                }
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                                  hit
                                    ? 'bg-emerald-600 text-white'
                                    : 'bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-indigo-50 hover:text-indigo-700'
                                }`}
                              >
                                <Check className={`h-3 w-3 ${hit ? 'opacity-100' : 'opacity-30'}`} />
                                <RichContent text={kp} inline />
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Optional AI Grading for typed subjective answer */}
                  {draftText.trim() && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={gradingShort}
                        onClick={handleAiGradeShort}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/60 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70 disabled:opacity-50"
                      >
                        {gradingShort ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )}
                        <span>{aiConfigured ? 'AI 对照批改' : '配置 API 后可一键批改'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={handleCopyShortGradePrompt}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                      >
                        {copiedGradePrompt ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-600" />
                            <span className="text-emerald-700">已复制批改 Prompt</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            <span>复制给 Chat AI 批改</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {shortGradeMd && (
                    <div className="ai-markdown rounded-xl border border-indigo-100 bg-indigo-50/30 p-3.5 text-xs text-slate-800">
                      <MarkdownMath content={shortGradeMd} />
                    </div>
                  )}

                  {!currentResponse && (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => handleShortGrade('know')}
                        className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-700"
                      >
                        掌握
                      </button>
                      <button
                        type="button"
                        onClick={() => handleShortGrade('fuzzy')}
                        className="rounded-xl bg-amber-500 px-4 py-2 text-xs font-medium text-white hover:bg-amber-600"
                      >
                        模糊（入错题）
                      </button>
                      <button
                        type="button"
                        onClick={() => handleShortGrade('forgot')}
                        className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700"
                      >
                        不会（入错题）
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Original Explanation if present */}
        {isRevealed && current.explanation && (
          <div className="mt-4 rounded-xl border border-slate-200/80 bg-slate-50/70 px-4 py-3 text-xs leading-relaxed text-slate-700">
            <div className="mb-1 font-semibold text-slate-500">原题解析</div>
            <RichContent text={current.explanation} imageUrlResolver={imageResolver} compact />
          </div>
        )}

        {/* Instant Result Strip */}
        {isRevealed && currentResponse && (
          <div
            className={`mt-5 flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-2.5 text-xs font-medium ${
              currentResponse.isCorrect
                ? 'bg-emerald-50/90 text-emerald-800'
                : 'bg-rose-50/90 text-rose-800'
            }`}
          >
            <div className="flex items-center gap-2">
              {currentResponse.isCorrect ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              ) : (
                <XCircle className="h-4 w-4 text-rose-500" />
              )}
              <span>
                {currentResponse.isCorrect ? (
                  isAiAnswer ? (
                    '与 AI 参考答案一致（非标答，仅供参考）'
                  ) : (
                    '回答正确'
                  )
                ) : (
                  <>
                    <span>{isAiAnswer ? 'AI 参考答案' : '正确答案'}：</span>
                    <RichContent
                      text={
                        Array.isArray(currentResponse.correctAnswer)
                          ? currentResponse.correctAnswer.map((a) => a.split('|')[0]).join('、')
                          : currentResponse.correctAnswer === 'T' && current.type === 'true_false'
                            ? '正确'
                            : currentResponse.correctAnswer === 'F' && current.type === 'true_false'
                              ? '错误'
                              : currentResponse.correctAnswer.split('|')[0]
                      }
                      inline
                    />
                    {isAiAnswer ? '（非标答）' : ''}
                  </>
                )}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              {!currentResponse.isCorrect && (current.type === 'fill_blank' || isAiAnswer) && (
                <button
                  type="button"
                  onClick={handleOverrideCorrect}
                  className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                >
                  算我答对
                </button>
              )}

              {isAiAnswer && (
                <button
                  type="button"
                  onClick={() => setEditorOpen(true)}
                  className="rounded-lg bg-amber-100/90 px-2.5 py-1 text-[11px] font-medium text-amber-900 ring-1 ring-amber-300/80 hover:bg-amber-200/70"
                >
                  核对/修正
                </button>
              )}

              <button
                type="button"
                onClick={handleToggleWrongBook}
                className="rounded-lg bg-white/80 px-2.5 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200/80 hover:bg-white"
              >
                {currentProgress?.inWrongBook ? '移出错题本' : '加入错题本'}
              </button>
            </div>
          </div>
        )}

        {/* Inline AI Panel */}
        {isRevealed && showAi && (
          <AiPanel
            bankId={bankId}
            question={current}
            progress={currentProgress}
            aiConfigured={aiConfigured}
            autoTrigger={autoTriggerAi}
            onExplanationSaved={onProgressChange}
            onOpenSettings={onOpenSettings}
          />
        )}

        {/* Bottom Action Bar */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {isRevealed && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (!showAi && !currentProgress?.aiExplanation && aiConfigured) {
                      setAutoTriggerAi(true);
                    }
                    setShowAi((v) => !v);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    showAi
                      ? 'bg-indigo-50 text-indigo-700'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
                  <span>{currentProgress?.aiExplanation ? '查看解析' : 'AI 解析'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleCopyPrompt}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                      <span className="text-emerald-700">已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>复制给 AI</span>
                    </>
                  )}
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setEditorOpen(true)}
              title="查看原文位置、替换图片或修正题目"
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800"
            >
              <Compass className="h-3.5 w-3.5" />
              <span>溯源/纠错</span>
            </button>
          </div>

          <div className="flex w-full items-center gap-2 sm:w-auto">
            <button
              type="button"
              disabled={index === 0}
              onClick={handlePrev}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-35 sm:flex-none sm:py-2"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>上一题</span>
            </button>

            <button
              type="button"
              onClick={handleNext}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-medium text-white shadow-xs transition-colors hover:bg-slate-800 sm:flex-none sm:py-2"
            >
              <span>{index === totalCount - 1 ? (instantMode ? '完成本轮' : '交卷查看') : '下一题'}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </article>

      <QuestionEditorModal
        open={editorOpen}
        bankId={bankId}
        question={current}
        onClose={() => setEditorOpen(false)}
        onSaved={(updated, updatedSummary) => onQuestionUpdated(updated, updatedSummary)}
        onDeleted={(qid, updatedSummary) => {
          setEditorOpen(false);
          setResponses((prev) => {
            const next = { ...prev };
            delete next[qid];
            return next;
          });
          onQuestionDeleted(qid, updatedSummary);
        }}
      />
    </div>
  );
}
