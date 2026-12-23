import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  FileCheck2,
  Loader2,
  X,
} from 'lucide-react';
import type {
  AnswerPatchItem,
  BankSummary,
  ChapterStat,
  Question,
  QuestionBank,
} from '../../shared/types';
import { extractJsonObjectsFromText } from '../../shared/json-repair';
import { backfillBankAnswersApi, fetchAnswerBackfillPromptApi } from '../api';
import { RichContent } from './RichContent';

interface AnswerBackfillModalProps {
  open: boolean;
  bankId: string;
  bankTitle: string;
  questions: Question[];
  chapters: ChapterStat[];
  onClose: () => void;
  onApplied: (bank: QuestionBank, summary: BankSummary) => void;
}

interface ParsedDiffRow {
  question: Question;
  patch: AnswerPatchItem;
  oldAnswerStr: string;
  newAnswerStr: string;
  isAiUpgrade: boolean;
  changed: boolean;
}

function formatAnswerDisplay(ans: string | string[]): string {
  return Array.isArray(ans) ? ans.join(' ； ') : ans;
}

function parsePatchItemsFromText(raw: string): AnswerPatchItem[] {
  const objects = extractJsonObjectsFromText(raw);
  const items: AnswerPatchItem[] = [];

  for (const obj of objects) {
    if (Array.isArray(obj)) {
      for (const it of obj) {
        if (it && typeof it === 'object') items.push(it as AnswerPatchItem);
      }
      continue;
    }
    if (obj && typeof obj === 'object') {
      const rec = obj as Record<string, unknown>;
      const list = Array.isArray(rec.answers)
        ? rec.answers
        : Array.isArray(rec.questions)
          ? rec.questions
          : null;
      if (list) {
        for (const it of list) {
          if (it && typeof it === 'object') items.push(it as AnswerPatchItem);
        }
      }
    }
  }

  return items.filter(
    (it) =>
      it.answer !== undefined &&
      it.answer !== null &&
      (Array.isArray(it.answer) ? it.answer.length > 0 : String(it.answer).trim().length > 0),
  );
}

export function AnswerBackfillModal({
  open,
  bankId,
  bankTitle,
  questions,
  chapters,
  onClose,
  onApplied,
}: AnswerBackfillModalProps) {
  const aiCount = useMemo(
    () => questions.filter((q) => q.answerSource === 'ai').length,
    [questions],
  );

  const [scope, setScope] = useState<'all' | 'ai'>('all');
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [batchSize, setBatchSize] = useState<number>(60);
  const [activeBatchIdx, setActiveBatchIdx] = useState<number>(0);
  const [copiedBatchIdx, setCopiedBatchIdx] = useState<number | null>(null);
  const [copyingPrompt, setCopyingPrompt] = useState(false);

  const [patchText, setPatchText] = useState('');
  const [diffRows, setDiffRows] = useState<ParsedDiffRow[]>([]);
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [unmatchedIds, setUnmatchedIds] = useState<string[]>([]);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setScope(aiCount > 0 ? 'ai' : 'all');
    setSelectedTag('');
    setActiveBatchIdx(0);
    setCopiedBatchIdx(null);
    setPatchText('');
    setDiffRows([]);
    setSelectedIds({});
    setUnmatchedIds([]);
    setError(null);
  }, [open, bankId, aiCount]);

  const scopedQuestions = useMemo(() => {
    return questions.filter((q) => {
      if (scope === 'ai' && q.answerSource !== 'ai') return false;
      if (selectedTag && !q.tags.includes(selectedTag)) return false;
      return true;
    });
  }, [questions, scope, selectedTag]);

  const promptBatches = useMemo(() => {
    const out: Question[][] = [];
    for (let i = 0; i < scopedQuestions.length; i += batchSize) {
      out.push(scopedQuestions.slice(i, i + batchSize));
    }
    return out;
  }, [scopedQuestions, batchSize]);

  useEffect(() => {
    if (activeBatchIdx >= promptBatches.length) {
      setActiveBatchIdx(0);
    }
  }, [promptBatches.length, activeBatchIdx]);

  if (!open) return null;

  async function handleCopyBatchPrompt(batchIdx: number) {
    const targetBatch = promptBatches[batchIdx];
    if (!targetBatch || targetBatch.length === 0) return;
    setCopyingPrompt(true);
    setError(null);
    try {
      const res = await fetchAnswerBackfillPromptApi({
        bankId,
        questionIds: targetBatch.map((q) => q.id),
      });
      await navigator.clipboard.writeText(res.prompt);
      setActiveBatchIdx(batchIdx);
      setCopiedBatchIdx(batchIdx);
      setTimeout(() => setCopiedBatchIdx((cur) => (cur === batchIdx ? null : cur)), 2500);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '生成回填 Prompt 失败');
    } finally {
      setCopyingPrompt(false);
    }
  }

  function handleParsePatch() {
    setError(null);
    if (!patchText.trim()) {
      setError('请先粘贴 AI 返回的答案补丁 JSON');
      return;
    }
    try {
      const patches = parsePatchItemsFromText(patchText);
      if (patches.length === 0) {
        setError('未在输入中找到有效的 answers 补丁条目，请检查 JSON 格式。');
        return;
      }

      const byId = new Map(questions.map((q) => [q.id, q]));
      const byNum = new Map<number, Question>();
      questions.forEach((q) => {
        if (typeof q.number === 'number') byNum.set(q.number, q);
      });

      const matchedMap = new Map<string, ParsedDiffRow>();
      const unmatched: string[] = [];

      for (const p of patches) {
        let q: Question | undefined;
        if (typeof p.id === 'string' && p.id.trim()) {
          q = byId.get(p.id.trim());
        }
        if (!q && typeof p.number === 'number' && Number.isFinite(p.number)) {
          q = byNum.get(Math.floor(p.number));
        }
        if (!q) {
          unmatched.push(p.id || (p.number !== undefined ? `#${p.number}` : '未知条目'));
          continue;
        }
        const oldStr = formatAnswerDisplay(q.answer);
        const newStr = formatAnswerDisplay(p.answer);
        matchedMap.set(q.id, {
          question: q,
          patch: { ...p, id: q.id },
          oldAnswerStr: oldStr,
          newAnswerStr: newStr,
          isAiUpgrade: q.answerSource === 'ai',
          changed: oldStr.trim() !== newStr.trim() || q.answerSource === 'ai',
        });
      }

      const rows = Array.from(matchedMap.values());
      if (rows.length === 0) {
        setError('补丁中的题目 ID 均未在当前题库中找到，请确认是否选对了题库。');
        return;
      }

      const nextSelected: Record<string, boolean> = {};
      for (const r of rows) nextSelected[r.question.id] = true;

      setDiffRows(rows);
      setSelectedIds(nextSelected);
      setUnmatchedIds(unmatched);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'JSON 解析失败，请检查格式是否完整');
    }
  }

  const checkedRows = diffRows.filter((r) => selectedIds[r.question.id]);

  async function handleApplyBackfill() {
    if (checkedRows.length === 0) return;
    setApplying(true);
    setError(null);
    try {
      const res = await backfillBankAnswersApi(
        bankId,
        checkedRows.map((r) => r.patch),
      );
      onApplied(res.bank, res.summary);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '回填答案失败');
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <FileCheck2 className="h-4 w-4 shrink-0 text-emerald-600" />
            <h2 className="truncate text-sm font-semibold text-slate-900">
              回填官方答案 · {bankTitle}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Step 1: Generate Compact Backfill Prompt */}
          <div className="space-y-3 rounded-2xl border border-indigo-100 bg-indigo-50/35 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-indigo-950">
                1. 生成极简题目索引 Prompt（发给 Chat AI + 官方答案文件）
              </div>
              <span className="text-[11px] text-slate-500">
                只传题号与简短题干，省 80% 输出 token · 保留原图与进度
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-slate-200/80 bg-white p-0.5 text-[11px]">
                {aiCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setScope('ai')}
                    className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                      scope === 'ai'
                        ? 'bg-amber-500 text-white shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    仅 AI 参考答案 ({aiCount})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setScope('all')}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    scope === 'all'
                      ? 'bg-indigo-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  全部题目 ({questions.length})
                </button>
              </div>

              {chapters.length > 0 && (
                <select
                  value={selectedTag}
                  onChange={(e) => setSelectedTag(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 outline-none focus:border-indigo-400"
                >
                  <option value="">全部标签</option>
                  {chapters.map((c) => (
                    <option key={c.tag} value={c.tag}>
                      {c.tag} ({c.total})
                    </option>
                  ))}
                </select>
              )}

              <div className="ml-auto inline-flex items-center gap-1 text-[11px] text-slate-500">
                <span>每批：</span>
                {[40, 60, 100].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setBatchSize(n)}
                    className={`rounded-md px-2 py-0.5 font-medium tabular-nums ${
                      batchSize === n
                        ? 'bg-white text-indigo-700 ring-1 ring-indigo-300'
                        : 'text-slate-600 hover:bg-white/70'
                    }`}
                  >
                    {n} 题
                  </button>
                ))}
              </div>
            </div>

            {promptBatches.length === 0 ? (
              <div className="text-xs text-slate-500">当前筛选范围内暂无题目。</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {promptBatches.map((batch, idx) => {
                  const startNum = idx * batchSize + 1;
                  const endNum = startNum + batch.length - 1;
                  const isCopied = copiedBatchIdx === idx;
                  return (
                    <button
                      key={idx}
                      type="button"
                      disabled={copyingPrompt}
                      onClick={() => void handleCopyBatchPrompt(idx)}
                      className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-colors ${
                        isCopied
                          ? 'bg-emerald-600 text-white shadow-xs'
                          : activeBatchIdx === idx
                            ? 'bg-indigo-600 text-white shadow-xs hover:bg-indigo-700'
                            : 'bg-white text-slate-700 ring-1 ring-slate-200 hover:border-indigo-300 hover:text-indigo-700'
                      }`}
                    >
                      {isCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      <span>
                        {promptBatches.length === 1
                          ? `复制回填 Prompt（${batch.length} 题）`
                          : `复制第 ${idx + 1} 批（第 ${startNum}–${endNum} 题）`}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Step 2: Paste Patch JSON */}
          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-800">
              2. 粘贴 AI 返回的答案补丁 JSON（支持一次粘贴多个 ```json 代码块）
            </label>
            <textarea
              value={patchText}
              onChange={(e) => setPatchText(e.target.value)}
              rows={5}
              placeholder='粘贴类似 {"answers": [{"id": "q-001", "answer": "B"}, ...]} 的内容...'
              className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-3 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-slate-400">
                自动兼容 LaTeX 单反斜杠转义，仅更新匹配题目的答案与解析并转为「标准答案」
              </span>
              <button
                type="button"
                onClick={handleParsePatch}
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
              >
                <FileCheck2 className="h-3.5 w-3.5" />
                <span>解析并预览差异</span>
              </button>
            </div>
          </div>

          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
              {error}
            </div>
          )}

          {/* Diff Preview */}
          {diffRows.length > 0 && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-800">
                    匹配预览：共 {diffRows.length} 题（已勾选 {checkedRows.length} 题）
                  </span>
                  {diffRows.some((r) => r.isAiUpgrade) && (
                    <span className="rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                      含 {diffRows.filter((r) => r.isAiUpgrade).length} 题从 AI 参考答案升级为标答
                    </span>
                  )}
                </div>
                {unmatchedIds.length > 0 && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-amber-700">
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                    {unmatchedIds.length} 条未匹配 ID 已跳过
                  </span>
                )}
              </div>

              <div className="max-h-72 space-y-2 overflow-y-auto pr-0.5">
                {diffRows.map((row) => {
                  const checked = Boolean(selectedIds[row.question.id]);
                  return (
                    <label
                      key={row.question.id}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-xs transition-colors ${
                        checked
                          ? 'border-emerald-200 bg-emerald-50/25'
                          : 'border-slate-200/80 bg-slate-50/40 opacity-60'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelectedIds((prev) => ({
                            ...prev,
                            [row.question.id]: e.target.checked,
                          }))
                        }
                        className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] text-slate-400">
                            #{row.question.number ?? row.question.id}
                          </span>
                          <span className="truncate font-medium text-slate-800">
                            <RichContent text={row.question.stem} inline />
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          <span className="rounded bg-slate-100 px-2 py-0.5 text-slate-500 line-through">
                            <RichContent text={row.oldAnswerStr} inline />
                          </span>
                          <ArrowRight className="h-3 w-3 shrink-0 text-slate-400" />
                          <span className="rounded bg-emerald-100/80 px-2 py-0.5 font-medium text-emerald-900">
                            <RichContent
                              text={row.newAnswerStr}
                              inline={row.question.type !== 'short_answer'}
                              compact
                            />
                          </span>
                          {row.isAiUpgrade && (
                            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200/80">
                              AI → 标答
                            </span>
                          )}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-slate-100 px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
          >
            取消
          </button>
          <button
            type="button"
            disabled={applying || checkedRows.length === 0}
            onClick={() => void handleApplyBackfill()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-emerald-700 disabled:opacity-40"
          >
            {applying ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            <span>确认回填 ({checkedRows.length} 题)</span>
          </button>
        </div>
      </div>
    </div>
  );
}
