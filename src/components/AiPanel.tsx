import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  PencilLine,
  RefreshCw,
  Save,
  Settings,
  Sparkles,
  X,
} from 'lucide-react';
import type { Question, QuestionProgress } from '../../shared/types';
import {
  fetchExplainPromptApi,
  patchQuestionProgressApi,
  streamAiExplain,
} from '../api';
import { MarkdownMath } from './MarkdownMath';
import { RichContent } from './RichContent';

interface AiPanelProps {
  bankId: string;
  question: Question;
  progress?: QuestionProgress;
  aiConfigured: boolean;
  autoTrigger?: boolean;
  onExplanationSaved: (questionId: string, updated: QuestionProgress) => void;
  onOpenSettings: () => void;
}

export function AiPanel({
  bankId,
  question,
  progress,
  aiConfigured,
  autoTrigger,
  onExplanationSaved,
  onOpenSettings,
}: AiPanelProps) {
  const [streamingText, setStreamingText] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const cachedExplanation = progress?.aiExplanation || '';
  const displayText = loading ? streamingText : cachedExplanation || streamingText;

  useEffect(() => {
    // Reset local transient state when switching question
    abortRef.current?.abort();
    setStreamingText('');
    setLoading(false);
    setError(null);
    setEditing(false);
    setDraft(progress?.aiExplanation || '');
  }, [question.id]);

  useEffect(() => {
    if (autoTrigger && !cachedExplanation && aiConfigured && !loading) {
      void handleRunAi();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoTrigger, question.id]);

  async function handleRunAi() {
    if (!aiConfigured) {
      setError('未配置 AI API Key');
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    setEditing(false);
    setStreamingText('');

    try {
      const full = await streamAiExplain(
        bankId,
        question.id,
        (acc) => setStreamingText(acc),
        controller.signal,
      );
      if (full.trim()) {
        onExplanationSaved(question.id, {
          attempts: progress?.attempts ?? 0,
          correctCount: progress?.correctCount ?? 0,
          wrongCount: progress?.wrongCount ?? 0,
          consecutiveCorrect: progress?.consecutiveCorrect ?? 0,
          inWrongBook: progress?.inWrongBook ?? false,
          marked: progress?.marked ?? false,
          ...progress,
          aiExplanation: full.trim(),
        });
      }
    } catch (err: unknown) {
      if ((err as Error).name === 'AbortError') return;
      setError(err instanceof Error ? err.message : 'AI 解析失败');
    } finally {
      setLoading(false);
    }
  }

  async function handleCopyPrompt() {
    try {
      const prompt = await fetchExplainPromptApi(bankId, question.id);
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '复制失败');
    }
  }

  async function handleSaveDraft() {
    setSaving(true);
    setError(null);
    try {
      const updated = await patchQuestionProgressApi(bankId, question.id, {
        aiExplanation: draft.trim(),
      });
      onExplanationSaved(question.id, updated);
      setStreamingText('');
      setEditing(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-4 overflow-hidden rounded-xl border border-slate-200/90 bg-slate-50/70">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/70 bg-white/70 px-3.5 py-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
          <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
          <span>解析笔记</span>
          {cachedExplanation && !loading && (
            <span className="rounded-full bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600">
              已缓存
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleCopyPrompt}
            title="复制结构化 Prompt 粘贴给外部 AI"
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600" />
                <span className="text-emerald-700">已复制</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                <span>复制提问</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              if (!editing) setDraft(displayText);
              setEditing((v) => !v);
            }}
            title="手动粘贴或编辑外部 AI 给出的解析"
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
          >
            <PencilLine className="h-3.5 w-3.5" />
            <span>{editing ? '取消' : '粘贴/编辑'}</span>
          </button>

          {loading ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              className="inline-flex items-center gap-1 rounded-lg bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-100"
            >
              <X className="h-3.5 w-3.5" />
              <span>停止</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={handleRunAi}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white shadow-xs transition-colors hover:bg-indigo-700"
            >
              {displayText ? (
                <>
                  <RefreshCw className="h-3 w-3" />
                  <span>重新生成</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-3 w-3" />
                  <span>AI 生成</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="p-4">
        {question.explanation && (
          <div className="mb-3 rounded-lg border border-slate-200/70 bg-white px-3 py-2 text-xs text-slate-600">
            <span className="mr-1.5 font-semibold text-slate-800">原题解析</span>
            <RichContent text={question.explanation} compact />
          </div>
        )}

        {error && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200/80 bg-amber-50/80 px-3 py-2 text-xs text-amber-800">
            <span>{error}</span>
            <div className="flex items-center gap-1.5">
              {!aiConfigured && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 font-medium text-slate-800 shadow-2xs ring-1 ring-slate-200 hover:bg-slate-50"
                >
                  <Settings className="h-3 w-3" />
                  <span>配置 API</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleCopyPrompt}
                className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2 py-1 font-medium text-white hover:bg-amber-700"
              >
                <Copy className="h-3 w-3" />
                <span>复制给外部 AI</span>
              </button>
            </div>
          </div>
        )}

        {editing ? (
          <div className="space-y-2.5">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={7}
              placeholder="支持 Markdown，可直接粘贴外部 AI 的解析回答..."
              className="w-full rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSaveDraft}
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                <span>保存解析</span>
              </button>
            </div>
          </div>
        ) : displayText ? (
          <div className="ai-markdown">
            <MarkdownMath content={displayText} />
            {loading && (
              <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-indigo-500 align-middle" />
            )}
          </div>
        ) : loading ? (
          <div className="flex items-center gap-2 py-2 text-xs text-slate-500">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
            <span>正在生成解析...</span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs text-slate-400">
            <span>暂无解析 · 可直连 API 生成，或复制提问给外部 AI 后粘贴保存</span>
          </div>
        )}
      </div>
    </div>
  );
}
