import { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Flame,
  FolderPlus,
  Plus,
  Shuffle,
  Stethoscope,
} from 'lucide-react';
import type { BankSummary, DrawMode, QuestionType } from '../../shared/types';

interface HomeViewProps {
  summary: BankSummary;
  onStartPractice: (opts: {
    mode: DrawMode;
    count?: number;
    tags?: string[];
    types?: QuestionType[];
  }) => void;
  onOpenDiagnosis: () => void;
  onOpenCreateQuestion?: () => void;
  onOpenImport?: () => void;
}

const TYPE_LABELS: Record<QuestionType, string> = {
  single_choice: '单选',
  multiple_choice: '多选',
  true_false: '判断',
  fill_blank: '填空',
  short_answer: '简答',
};

const COUNT_OPTIONS = [
  { label: '10 题', value: 10 },
  { label: '20 题', value: 20 },
  { label: '50 题', value: 50 },
  { label: '全部', value: 0 },
];

export function HomeView({
  summary,
  onStartPractice,
  onOpenDiagnosis,
  onOpenCreateQuestion,
  onOpenImport,
}: HomeViewProps) {
  const [drawCount, setDrawCount] = useState<number>(20);
  const [drawMode, setDrawMode] = useState<'random' | 'unseen' | 'marked'>('random');
  const [selectedType, setSelectedType] = useState<QuestionType | 'all'>('all');

  useEffect(() => {
    setSelectedType('all');
  }, [summary.id]);

  const progressPct = summary.total > 0 ? Math.round((summary.attempted / summary.total) * 100) : 0;
  const availableTypes = (Object.entries(summary.typeCounts ?? {}) as Array<[QuestionType, number]>).filter(
    ([, count]) => count > 0,
  );
  const hasMultipleTypes = availableTypes.length >= 2;
  const activeTypesFilter = selectedType !== 'all' ? [selectedType] : undefined;
  const wrongTags = summary.chapters.filter((c) => c.wrongInBook > 0).slice(0, 5);

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-7 sm:px-6">
      {/* Top Mastery Strip */}
      <section className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_1px_3px_rgba(15,23,42,0.03)]">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-slate-900">
              {summary.title}
            </h1>
            <div className="mt-1 flex items-center gap-3 text-xs text-slate-500 tabular-nums">
              <span>进度 {progressPct}%</span>
              <span className="h-3 w-px bg-slate-200" />
              <span>已标记 {summary.markedCount}</span>
            </div>
          </div>

          <div className="grid w-full grid-cols-4 gap-2 sm:w-auto sm:gap-5">
            <div className="text-center sm:text-right">
              <div className="text-[11px] font-medium text-slate-400">总题数</div>
              <div className="mt-0.5 text-lg font-semibold text-slate-900 tabular-nums">
                {summary.total}
              </div>
            </div>
            <div className="text-center sm:text-right">
              <div className="text-[11px] font-medium text-slate-400">已练习</div>
              <div className="mt-0.5 text-lg font-semibold text-indigo-600 tabular-nums">
                {summary.attempted}
              </div>
            </div>
            <div className="text-center sm:text-right">
              <div className="text-[11px] font-medium text-slate-400">错题本</div>
              <div className="mt-0.5 text-lg font-semibold text-rose-600 tabular-nums">
                {summary.wrongCount}
              </div>
            </div>
            <div className="text-center sm:text-right">
              <div className="text-[11px] font-medium text-slate-400">正确率</div>
              <div className="mt-0.5 text-lg font-semibold text-emerald-600 tabular-nums">
                {summary.attempted > 0 ? `${summary.accuracy}%` : '—'}
              </div>
            </div>
          </div>
        </div>

        {/* Hairline Progress Bar */}
        <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            className="h-full rounded-full bg-indigo-600 transition-all duration-500"
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </section>

      {summary.total === 0 && (onOpenCreateQuestion || onOpenImport) && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-indigo-200/80 bg-indigo-50/50 px-5 py-4">
          <div>
            <div className="text-sm font-semibold text-slate-900">当前题库还没有题目</div>
            <p className="mt-0.5 text-xs text-slate-500">
              可以直接手动录入题目，或从 Word / PDF / JSON / 分享包批量导入。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenCreateQuestion && (
              <button
                type="button"
                onClick={onOpenCreateQuestion}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>手动新建题目</span>
              </button>
            )}
            {onOpenImport && (
              <button
                type="button"
                onClick={onOpenImport}
                className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-white px-3.5 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
              >
                <FolderPlus className="h-3.5 w-3.5" />
                <span>导入题目</span>
              </button>
            )}
          </div>
        </section>
      )}

      {/* Hero Action Cards */}
      <section className="grid gap-4 md:grid-cols-2">
        {/* Card 1: Random Practice */}
        <div className="flex flex-col justify-between rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_1px_3px_rgba(15,23,42,0.03)] transition-colors hover:border-indigo-200/90">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
                  <Shuffle className="h-4.5 w-4.5" />
                </div>
                <div className="flex items-center gap-2">
                  <h2 className="text-[15px] font-semibold text-slate-900">随机抽题</h2>
                  <span
                    title="连续答对次数越多刷新权重越低，答错立即重置回高权重"
                    className="rounded-md bg-indigo-50/80 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600"
                  >
                    智能权重
                  </span>
                </div>
              </div>

              <div className="flex rounded-lg bg-slate-100/90 p-0.5 text-[11px] font-medium">
                {(
                  [
                    { id: 'random', label: '全库' },
                    { id: 'unseen', label: '未做优先' },
                    { id: 'marked', label: '仅标记' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setDrawMode(item.id)}
                    className={`rounded-md px-2 py-1 transition-all ${
                      drawMode === item.id
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-4 flex flex-wrap gap-1.5">
              {COUNT_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setDrawCount(opt.value)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium tabular-nums transition-all ${
                    drawCount === opt.value
                      ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200'
                      : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {hasMultipleTypes && (
              <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-3">
                <button
                  type="button"
                  onClick={() => setSelectedType('all')}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    selectedType === 'all'
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  全部题型
                </button>
                {availableTypes.map(([type, count]) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setSelectedType(type)}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-medium tabular-nums transition-colors ${
                      selectedType === type
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {TYPE_LABELS[type]} {count}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-5">
            <button
              type="button"
              disabled={summary.total === 0 || (drawMode === 'marked' && summary.markedCount === 0)}
              onClick={() =>
                onStartPractice({
                  mode: drawMode,
                  count: drawCount > 0 ? drawCount : undefined,
                  types: activeTypesFilter,
                })
              }
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-xs transition-all hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span>
                {summary.total === 0
                  ? '当前题库暂无题目'
                  : drawMode === 'marked' && summary.markedCount === 0
                    ? '暂无已标记题目'
                    : '开始练习'}
              </span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Card 2: Wrong Book */}
        <div className="flex flex-col justify-between rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_1px_3px_rgba(15,23,42,0.03)] transition-colors hover:border-rose-200/90">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5">
                <div
                  className={`flex h-9 w-9 items-center justify-center rounded-xl ${
                    summary.wrongCount > 0
                      ? 'bg-rose-50 text-rose-600'
                      : 'bg-emerald-50 text-emerald-600'
                  }`}
                >
                  {summary.wrongCount > 0 ? (
                    <Flame className="h-4.5 w-4.5" />
                  ) : (
                    <CheckCircle2 className="h-4.5 w-4.5" />
                  )}
                </div>
                <h2 className="text-[15px] font-semibold text-slate-900">错题专项</h2>
              </div>

              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums ${
                  summary.wrongCount > 0
                    ? 'bg-rose-50 text-rose-600'
                    : 'bg-emerald-50 text-emerald-600'
                }`}
              >
                {summary.wrongCount > 0 ? `${summary.wrongCount} 题待消灭` : '已清空'}
              </span>
            </div>

            <div className="mt-4 flex flex-wrap gap-1.5">
              {wrongTags.map((c) => (
                <button
                  key={c.tag}
                  type="button"
                  onClick={() => onStartPractice({ mode: 'wrong', tags: [c.tag] })}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-50/70 px-2.5 py-1 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-100/80"
                >
                  <span>{c.tag}</span>
                  <span className="text-[11px] opacity-75 tabular-nums">{c.wrongInBook}</span>
                </button>
              ))}
              {summary.wrongCount > 0 && wrongTags.length === 0 && (
                <div className="py-1 text-xs text-slate-400">
                  已自动收录所有答错题目，连续答对后自动移出
                </div>
              )}
              {summary.wrongCount === 0 && (
                <div className="py-1 text-xs text-slate-400">
                  答错的题目会自动汇总到这里，连续答对后自动移出
                </div>
              )}
            </div>
          </div>

          <div className="mt-5 flex gap-2">
            <button
              type="button"
              disabled={summary.wrongCount === 0}
              onClick={() => onStartPractice({ mode: 'wrong' })}
              className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-medium text-white shadow-xs transition-all hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400 disabled:shadow-none"
            >
              <span>刷全部错题</span>
              <ArrowRight className="h-4 w-4" />
            </button>

            <button
              type="button"
              disabled={summary.wrongCount === 0}
              onClick={onOpenDiagnosis}
              title="AI 错题薄弱点诊断"
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Stethoscope className="h-4 w-4 text-rose-500" />
              <span>AI 诊断</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
