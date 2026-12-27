import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Compass,
  Download,
  Eye,
  EyeOff,
  FileCheck2,
  Flame,
  FolderPlus,
  ImageIcon,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Stethoscope,
  Trash2,
} from 'lucide-react';
import type {
  BankProgress,
  BankSummary,
  Question,
  QuestionBank,
  QuestionProgress,
  QuestionType,
} from '../../shared/types';
import {
  deleteQuestionApi,
  exportBankZipApi,
  getAssetUrl,
  patchQuestionProgressApi,
} from '../api';
import { AiPanel } from './AiPanel';
import { AnswerBackfillModal } from './AnswerBackfillModal';
import { QuestionEditorModal } from './QuestionEditorModal';
import { extractImageTokens, RichContent } from './RichContent';

interface BankViewProps {
  bank: QuestionBank;
  progress: BankProgress;
  summary: BankSummary;
  aiConfigured: boolean;
  onProgressChange: (questionId: string, updated: QuestionProgress) => void;
  onQuestionCreated: (created: Question, summary: BankSummary) => void;
  onQuestionUpdated: (updated: Question, summary: BankSummary) => void;
  onBankReplaced: (bank: QuestionBank, summary: BankSummary) => void;
  onQuestionDeleted: (questionId: string, summary: BankSummary) => void;
  onDeleteBank: (bankId: string) => Promise<void> | void;
  onOpenDiagnosis: () => void;
  onOpenImport: () => void;
  onOpenSettings: () => void;
}

type StatusFilter = 'all' | 'wrong' | 'marked' | 'unseen';

const TYPE_LABELS: Record<QuestionType, string> = {
  single_choice: '单选',
  multiple_choice: '多选',
  true_false: '判断',
  fill_blank: '填空',
  short_answer: '简答',
};

export function BankView({
  bank,
  progress,
  summary,
  aiConfigured,
  onProgressChange,
  onQuestionCreated,
  onQuestionUpdated,
  onBankReplaced,
  onQuestionDeleted,
  onDeleteBank,
  onOpenDiagnosis,
  onOpenImport,
  onOpenSettings,
}: BankViewProps) {
  const [status, setStatus] = useState<StatusFilter>('all');
  const [chapter, setChapter] = useState<string>('');
  const [typeFilter, setTypeFilter] = useState<string>('');
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [revealedAnswers, setRevealedAnswers] = useState<Record<string, boolean>>({});
  const [editorState, setEditorState] = useState<
    { mode: 'create' } | { mode: 'edit'; question: Question } | null
  >(null);
  const [backfillOpen, setBackfillOpen] = useState(false);
  const [confirmDeleteQid, setConfirmDeleteQid] = useState<string | null>(null);
  const [deletingQid, setDeletingQid] = useState<string | null>(null);
  const [confirmDeleteBank, setConfirmDeleteBank] = useState(false);
  const [deletingBank, setDeletingBank] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);

  useEffect(() => {
    setConfirmDeleteBank(false);
    setConfirmDeleteQid(null);
    setEditorState(null);
    setChapter('');
    setTypeFilter('');
  }, [bank.id]);

  const availableTypes = (Object.entries(summary.typeCounts ?? {}) as Array<[QuestionType, number]>).filter(
    ([, count]) => count > 0,
  );
  const hasMultipleTypes = availableTypes.length >= 2;
  const imageResolver = (id: string) => getAssetUrl(bank.id, id);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bank.questions.filter((item) => {
      const rec = progress.records[item.id];
      if (status === 'wrong' && !rec?.inWrongBook) return false;
      if (status === 'marked' && !rec?.marked) return false;
      if (status === 'unseen' && rec && rec.attempts > 0) return false;
      if (chapter && !item.tags.includes(chapter)) return false;
      if (typeFilter && item.type !== typeFilter) return false;
      if (q) {
        const hay = `${item.stem} ${(item.options ?? []).map((o) => o.text).join(' ')} ${item.tags.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [bank.questions, progress.records, status, chapter, typeFilter, query]);

  async function toggleMark(q: Question) {
    const cur = Boolean(progress.records[q.id]?.marked);
    const updated = await patchQuestionProgressApi(bank.id, q.id, { marked: !cur });
    onProgressChange(q.id, updated);
  }

  async function toggleWrong(q: Question) {
    const cur = Boolean(progress.records[q.id]?.inWrongBook);
    const updated = await patchQuestionProgressApi(bank.id, q.id, { inWrongBook: !cur });
    onProgressChange(q.id, updated);
  }

  async function handleDeleteQuestion(q: Question) {
    setDeletingQid(q.id);
    try {
      const res = await deleteQuestionApi(bank.id, q.id);
      setConfirmDeleteQid(null);
      if (expandedId === q.id) setExpandedId(null);
      onQuestionDeleted(res.deletedId, res.summary);
    } finally {
      setDeletingQid(null);
    }
  }

  async function handleConfirmDeleteBank() {
    setDeletingBank(true);
    try {
      await onDeleteBank(bank.id);
      setConfirmDeleteBank(false);
    } finally {
      setDeletingBank(false);
    }
  }

  const filterTabs: Array<{ id: StatusFilter; label: string; count: number }> = [
    { id: 'all', label: '全部', count: summary.total },
    { id: 'wrong', label: '错题本', count: summary.wrongCount },
    { id: 'marked', label: '已标记', count: summary.markedCount },
    { id: 'unseen', label: '未做', count: summary.total - summary.attempted },
  ];

  return (
    <div className="mx-auto max-w-5xl space-y-4 px-4 py-6 sm:px-6">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200/80 bg-white p-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="flex flex-wrap items-center gap-1.5">
          {filterTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setStatus(t.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                status === t.id
                  ? 'bg-indigo-50 text-indigo-700'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <span>{t.label}</span>
              <span className="text-[11px] opacity-70 tabular-nums">{t.count}</span>
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasMultipleTypes && (
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-indigo-400 focus:bg-white"
            >
              <option value="">全部题型</option>
              {availableTypes.map(([type, count]) => (
                <option key={type} value={type}>
                  {TYPE_LABELS[type]} ({count})
                </option>
              ))}
            </select>
          )}

          {summary.chapters.length > 0 && (
            <select
              value={chapter}
              onChange={(e) => setChapter(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-indigo-400 focus:bg-white"
            >
              <option value="">全部标签</option>
              {summary.chapters.map((c) => (
                <option key={c.tag} value={c.tag}>
                  {c.tag} ({c.total})
                </option>
              ))}
            </select>
          )}

          <div className="relative w-full sm:w-auto">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索题干或选项..."
              className="w-full rounded-lg border border-slate-200 bg-slate-50/70 py-1.5 pl-8 pr-3 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white sm:w-48"
            />
          </div>

          <button
            type="button"
            disabled={summary.wrongCount === 0}
            onClick={onOpenDiagnosis}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            <Stethoscope className="h-3.5 w-3.5 text-rose-500" />
            <span>错题诊断</span>
          </button>

          <button
            type="button"
            disabled={summary.total === 0}
            onClick={() => setBackfillOpen(true)}
            title="批量匹配并回填官方标准答案（保留配图与刷题进度）"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            <FileCheck2 className="h-3.5 w-3.5 text-emerald-600" />
            <span>回填答案</span>
          </button>

          <button
            type="button"
            disabled={exportingZip}
            onClick={() => {
              setExportingZip(true);
              void exportBankZipApi(bank.id, bank.title).finally(() => setExportingZip(false));
            }}
            title="导出完整题库分享包 (.zip)，含所有图片与溯源"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {exportingZip ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-500" />
            ) : (
              <Download className="h-3.5 w-3.5 text-slate-500" />
            )}
            <span>{exportingZip ? '打包中...' : '导出包'}</span>
          </button>

          <button
            type="button"
            onClick={() => setEditorState({ mode: 'create' })}
            title="手动创建一道新题目"
            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建题目</span>
          </button>

          <button
            type="button"
            onClick={onOpenImport}
            title="从 Word / PDF / JSON / 分享包批量导入题目到当前题库"
            className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            <span>追加导入</span>
          </button>

          <button
            type="button"
            onClick={() => setConfirmDeleteBank((v) => !v)}
            title="删除当前题库"
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
              confirmDeleteBank
                ? 'border-rose-300 bg-rose-50 text-rose-700'
                : 'border-slate-200 bg-white text-slate-500 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600'
            }`}
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">删除题库</span>
          </button>
        </div>
      </div>

      {confirmDeleteBank && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50/80 px-4 py-3 text-xs text-rose-900">
          <span>
            确定永久删除题库 <strong>《{bank.title}》</strong>（共 {summary.total} 题、配图与全部练习进度）？此操作不可恢复。
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmDeleteBank(false)}
              className="rounded-lg bg-white px-3 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
            >
              取消
            </button>
            <button
              type="button"
              disabled={deletingBank}
              onClick={handleConfirmDeleteBank}
              className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
            >
              {deletingBank && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>确认永久删除</span>
            </button>
          </div>
        </div>
      )}

      {/* Question List */}
      <div className="space-y-2">
        {summary.total === 0 ? (
          <div className="flex flex-col items-center rounded-2xl border border-slate-200/80 bg-white px-6 py-14 text-center">
            <p className="text-sm font-semibold text-slate-800">当前题库还是空的</p>
            <p className="mt-1.5 text-xs text-slate-400">
              可以手动逐题录入（支持公式与 Ctrl+V 贴图），也可以从文档批量导入。
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => setEditorState({ mode: 'create' })}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>手动新建题目</span>
              </button>
              <button
                type="button"
                onClick={onOpenImport}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <FolderPlus className="h-3.5 w-3.5 text-indigo-500" />
                <span>批量导入题目</span>
              </button>
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <div className="rounded-2xl border border-slate-200/80 bg-white py-14 text-center text-xs text-slate-400">
            没有匹配的题目
          </div>
        ) : (
          filtered.map((q) => {
            const rec = progress.records[q.id];
            const expanded = expandedId === q.id;
            const showAns = Boolean(revealedAnswers[q.id]);
            const answerStr = Array.isArray(q.answer) ? q.answer.join('、') : q.answer;
            const hasImages =
              extractImageTokens(q.stem).length > 0 ||
              (q.options ?? []).some((o) => extractImageTokens(o.text).length > 0);

            return (
              <div
                key={q.id}
                className="overflow-hidden rounded-xl border border-slate-200/80 bg-white transition-colors hover:border-slate-300/90"
              >
                <button
                  type="button"
                  onClick={() => setExpandedId(expanded ? null : q.id)}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 font-mono text-[11px] text-slate-400 tabular-nums">
                      #{q.number ?? q.id}
                    </span>
                    {hasMultipleTypes && (
                      <span className="shrink-0 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                        {TYPE_LABELS[q.type]}
                      </span>
                    )}
                    {q.tags[0] && (
                      <span className="shrink-0 rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                        {q.tags[0]}
                      </span>
                    )}
                    {hasImages && (
                      <span title="包含图片" className="shrink-0 text-indigo-500">
                        <ImageIcon className="h-3.5 w-3.5" />
                      </span>
                    )}
                    <span className="truncate text-sm text-slate-800">
                      <RichContent text={q.stem} inline />
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {rec?.aiExplanation && (
                      <span title="已有解析" className="text-indigo-500">
                        <Sparkles className="h-3.5 w-3.5" />
                      </span>
                    )}
                    {rec && !rec.inWrongBook && rec.consecutiveCorrect >= 2 && (
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 tabular-nums">
                        连对 {rec.consecutiveCorrect}
                      </span>
                    )}
                    {rec?.inWrongBook && (
                      <span className="inline-flex items-center gap-0.5 rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-600 tabular-nums">
                        <Flame className="h-2.5 w-2.5" />
                        错 {rec.wrongCount}
                      </span>
                    )}
                    {rec?.marked && (
                      <Bookmark className="h-3.5 w-3.5 fill-amber-500 text-amber-500" />
                    )}
                    {expanded ? (
                      <ChevronUp className="h-4 w-4 text-slate-400" />
                    ) : (
                      <ChevronDown className="h-4 w-4 text-slate-400" />
                    )}
                  </div>
                </button>

                {expanded && (
                  <div className="border-t border-slate-100 bg-slate-50/40 px-4 py-4">
                    <div className="text-sm leading-relaxed font-medium text-slate-900">
                      <RichContent
                        text={q.stem}
                        imageUrlResolver={imageResolver}
                        onTodoClick={() => setEditorState({ mode: 'edit', question: q })}
                      />
                    </div>

                    {q.options && (
                      <div className="mt-3 space-y-1.5">
                        {q.options.map((opt) => {
                          const isAns =
                            showAns &&
                            (Array.isArray(q.answer)
                              ? q.answer.map((a) => a.toUpperCase()).includes(opt.key.toUpperCase())
                              : q.answer.toUpperCase() === opt.key.toUpperCase());
                          return (
                            <div
                              key={opt.key}
                              className={`flex items-start gap-2.5 rounded-lg border px-3 py-2 text-xs ${
                                isAns
                                  ? q.answerSource === 'ai'
                                    ? 'border-amber-300 bg-amber-50/80 font-medium text-amber-950'
                                    : 'border-emerald-300 bg-emerald-50/80 font-medium text-emerald-900'
                                  : 'border-slate-200/70 bg-white text-slate-700'
                              }`}
                            >
                              <span className="font-semibold">{opt.key}.</span>
                              <div className="flex-1">
                                <RichContent text={opt.text} imageUrlResolver={imageResolver} compact />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Controls Row */}
                    <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setRevealedAnswers((prev) => ({ ...prev, [q.id]: !prev[q.id] }))
                          }
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          {showAns ? (
                            <>
                              <EyeOff className="h-3.5 w-3.5" />
                              <span>隐藏答案</span>
                            </>
                          ) : (
                            <>
                              <Eye className="h-3.5 w-3.5" />
                              <span>查看答案</span>
                            </>
                          )}
                        </button>

                        {showAns && (
                          <div
                            className={`inline-flex flex-wrap items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-semibold ${
                              q.answerSource === 'ai'
                                ? 'bg-amber-50 text-amber-800 ring-1 ring-amber-200/80'
                                : 'bg-emerald-50 text-emerald-700'
                            }`}
                          >
                            {q.answerSource === 'ai' && <AlertTriangle className="h-3 w-3 text-amber-600" />}
                            <span>{q.answerSource === 'ai' ? 'AI参考答案：' : '答案：'}</span>
                            <RichContent
                              text={answerStr}
                              imageUrlResolver={imageResolver}
                              inline={q.type !== 'short_answer'}
                              compact
                            />
                            {q.answerSource === 'ai' && <span>（非标答）</span>}
                          </div>
                        )}

                        {q.source?.location && (
                          <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-500">
                            来源：{q.source.location}
                          </span>
                        )}

                        {rec?.lastAnswer && (
                          <span className="text-xs text-slate-400">
                            上次作答：{Array.isArray(rec.lastAnswer) ? rec.lastAnswer.join(',') : rec.lastAnswer}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditorState({ mode: 'edit', question: q })}
                          className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50 hover:text-indigo-700"
                        >
                          <Compass className="h-3 w-3" />
                          <span>溯源/编辑</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleMark(q)}
                          className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                            rec?.marked
                              ? 'bg-amber-50 text-amber-700 ring-1 ring-amber-200'
                              : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          {rec?.marked ? '取消标记' : '标记'}
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleWrong(q)}
                          className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                            rec?.inWrongBook
                              ? 'bg-rose-50 text-rose-700 ring-1 ring-rose-200'
                              : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          {rec?.inWrongBook ? '移出错题本' : '加入错题本'}
                        </button>
                        {confirmDeleteQid === q.id ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteQid(null)}
                              className="rounded-lg bg-white px-2 py-1 text-xs text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={deletingQid === q.id}
                              onClick={() => handleDeleteQuestion(q)}
                              className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                            >
                              {deletingQid === q.id && <Loader2 className="h-3 w-3 animate-spin" />}
                              <span>确认删除</span>
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteQid(q.id)}
                            title="删除此题"
                            className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-xs font-medium text-slate-400 ring-1 ring-slate-200 transition-colors hover:bg-rose-50 hover:text-rose-600 hover:ring-rose-200"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>删除</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Inline AI Panel */}
                    <AiPanel
                      bankId={bank.id}
                      question={q}
                      progress={rec}
                      aiConfigured={aiConfigured}
                      onExplanationSaved={onProgressChange}
                      onOpenSettings={onOpenSettings}
                    />
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <AnswerBackfillModal
        open={backfillOpen}
        bankId={bank.id}
        bankTitle={bank.title}
        questions={bank.questions}
        chapters={summary.chapters}
        onClose={() => setBackfillOpen(false)}
        onApplied={(updatedBank, updatedSummary) => {
          onBankReplaced(updatedBank, updatedSummary);
          setBackfillOpen(false);
        }}
      />

      <QuestionEditorModal
        open={Boolean(editorState)}
        mode={editorState?.mode ?? 'edit'}
        bankId={bank.id}
        question={editorState?.mode === 'edit' ? editorState.question : null}
        onClose={() => setEditorState(null)}
        onSaved={(saved, updatedSummary, opts) => {
          if (editorState?.mode === 'create') {
            onQuestionCreated(saved, updatedSummary);
            if (!opts?.keepOpen) {
              setEditorState(null);
            }
          } else {
            onQuestionUpdated(saved, updatedSummary);
            setEditorState(null);
          }
        }}
        onDeleted={(qid, updatedSummary) => {
          setEditorState(null);
          onQuestionDeleted(qid, updatedSummary);
        }}
      />
    </div>
  );
}
