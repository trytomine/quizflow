import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  Settings,
  Sparkles,
  Stethoscope,
  X,
} from 'lucide-react';
import type { ChapterStat } from '../../shared/types';
import { fetchDiagnosePromptApi, streamAiDiagnose } from '../api';
import { MarkdownMath } from './MarkdownMath';

interface DiagnosisModalProps {
  open: boolean;
  bankId: string;
  bankTitle: string;
  chapters: ChapterStat[];
  totalWrong: number;
  aiConfigured: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
}

export function DiagnosisModal({
  open,
  bankId,
  bankTitle,
  chapters,
  totalWrong,
  aiConfigured,
  onClose,
  onOpenSettings,
}: DiagnosisModalProps) {
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [report, setReport] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      setLoading(false);
      setSelectedTag('');
    }
  }, [open]);

  useEffect(() => {
    setSelectedTag('');
  }, [bankId]);

  if (!open) return null;

  const wrongChapters = chapters.filter((c) => c.wrongInBook > 0);
  const scopedWrongCount = selectedTag
    ? chapters.find((c) => c.tag === selectedTag)?.wrongInBook ?? 0
    : totalWrong;

  async function handleStreamDiagnose() {
    if (!aiConfigured) {
      setError('未配置 AI API Key，请先配置或直接复制诊断 Prompt 交给外部 AI。');
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    setReport('');
    try {
      await streamAiDiagnose(
        bankId,
        selectedTag ? [selectedTag] : undefined,
        (acc) => setReport(acc),
        controller.signal,
      );
    } catch (err: unknown) {
      if ((err as Error).name === 'AbortError') return;
      setError(err instanceof Error ? err.message : '诊断失败');
    } finally {
      setLoading(false);
    }
  }

  async function handleCopyPrompt() {
    setError(null);
    try {
      const { prompt, wrongCount } = await fetchDiagnosePromptApi(bankId, selectedTag || undefined);
      if (!prompt || wrongCount === 0) {
        setError('当前范围内暂无错题');
        return;
      }
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '复制失败');
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-rose-50 text-rose-600">
              <Stethoscope className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900">错题薄弱点诊断</h2>
              <p className="text-xs text-slate-400">{bankTitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scope & Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/70 px-5 py-3">
          <div className="flex items-center gap-2">
            {wrongChapters.length > 0 ? (
              <select
                value={selectedTag}
                onChange={(e) => setSelectedTag(e.target.value)}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 outline-none focus:border-indigo-400"
              >
                <option value="">全部错题 ({totalWrong})</option>
                {wrongChapters.map((c) => (
                  <option key={c.tag} value={c.tag}>
                    {c.tag} ({c.wrongInBook} 错题)
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-xs font-medium text-slate-700">
                全部错题 ({totalWrong})
              </span>
            )}
            <span className="text-xs text-slate-400 tabular-nums">
              已选 {scopedWrongCount} 题
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopyPrompt}
              disabled={scopedWrongCount === 0}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-40"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                  <span className="text-emerald-700">已复制 Prompt</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span>复制给外部 AI</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleStreamDiagnose}
              disabled={loading || scopedWrongCount === 0}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs transition-colors hover:bg-indigo-700 disabled:opacity-40"
            >
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <span>{loading ? '诊断中...' : 'AI 诊断分析'}</span>
            </button>
          </div>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {error && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs text-amber-800">
              <span>{error}</span>
              {!aiConfigured && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenSettings();
                  }}
                  className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1 font-medium text-slate-800 ring-1 ring-slate-200 hover:bg-slate-50"
                >
                  <Settings className="h-3 w-3" />
                  <span>配置 API</span>
                </button>
              )}
            </div>
          )}

          {report ? (
            <div className="ai-markdown">
              <MarkdownMath content={report} />
              {loading && (
                <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-indigo-500 align-middle" />
              )}
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-500" />
              <span>正在汇总错题并分析薄弱知识点...</span>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
                <Stethoscope className="h-5 w-5" />
              </div>
              <p className="text-sm font-medium text-slate-700">
                {scopedWrongCount > 0
                  ? `准备分析 ${scopedWrongCount} 道错题`
                  : '当前范围内暂无错题'}
              </p>
              <p className="mt-1 text-xs text-slate-400">
                支持内置 API 实时诊断，或一键复制结构化错题清单交给外部 AI / Agent
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
