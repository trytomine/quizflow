import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Compass,
  Copy,
  Crop,
  ImagePlus,
  Loader2,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AnswerSource,
  BankSummary,
  Question,
  QuestionOption,
  QuestionSourceContext,
} from '../../shared/types';
import {
  deleteQuestionApi,
  fetchQuestionSourceContextApi,
  getAssetUrl,
  updateQuestionApi,
  uploadBankAssetApi,
} from '../api';
import { PdfCropModal } from './PdfCropModal';
import { containsMathSyntax, RichContent, stripImageTokens } from './RichContent';

interface QuestionEditorModalProps {
  open: boolean;
  bankId: string;
  question: Question | null;
  onClose: () => void;
  onSaved: (updated: Question, summary: BankSummary) => void;
  onDeleted?: (questionId: string, summary: BankSummary) => void;
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

export function QuestionEditorModal({
  open,
  bankId,
  question,
  onClose,
  onSaved,
  onDeleted,
}: QuestionEditorModalProps) {
  const [stem, setStem] = useState('');
  const [options, setOptions] = useState<QuestionOption[]>([]);
  const [answerText, setAnswerText] = useState('');
  const [answerSource, setAnswerSource] = useState<AnswerSource>('official');
  const [tagsText, setTagsText] = useState('');
  const [keyPointsText, setKeyPointsText] = useState('');
  const [explanation, setExplanation] = useState('');

  const [sourceCtx, setSourceCtx] = useState<QuestionSourceContext | null>(null);
  const [loadingCtx, setLoadingCtx] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const [pdfCropOpen, setPdfCropOpen] = useState(false);
  const [copiedKeyword, setCopiedKeyword] = useState(false);

  const [uploadingImg, setUploadingImg] = useState(false);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || !question) return;
    setStem(question.stem);
    setOptions(question.options ? question.options.map((o) => ({ ...o })) : []);
    setAnswerText(
      Array.isArray(question.answer)
        ? question.type === 'fill_blank'
          ? question.answer.join('\n')
          : question.answer.join(',')
        : question.answer,
    );
    setTagsText(question.tags.join(', '));
    setAnswerSource(question.answerSource === 'ai' ? 'ai' : 'official');
    setKeyPointsText((question.keyPoints ?? []).join('\n'));
    setExplanation(question.explanation ?? '');
    setError(null);
    setPasteNotice(null);
    setShowContext(false);
    setPdfCropOpen(false);
    setConfirmDelete(false);
    setDeleting(false);

    setLoadingCtx(true);
    fetchQuestionSourceContextApi(bankId, question.id)
      .then((ctx) => {
        setSourceCtx(ctx);
        if (ctx.contextParagraphs.length > 0 && question.stem.includes('[[IMG:TODO')) {
          setShowContext(true);
        }
      })
      .catch(() => setSourceCtx(null))
      .finally(() => setLoadingCtx(false));
  }, [open, bankId, question]);

  function attachImageTokenToStem(imgId: string) {
    const token = `[[IMG:${imgId}]]`;
    setStem((prev) => {
      if (/\[\[IMG:TODO[^\]]*\]\]/i.test(prev)) {
        return prev.replace(/\[\[IMG:TODO[^\]]*\]\]/i, token);
      }
      if (prev.includes(token)) return prev;
      return `${prev.trimEnd()}\n${token}`;
    });
    setPasteNotice(`已插入图片标记 ${token}`);
    setTimeout(() => setPasteNotice(null), 2500);
  }

  async function handleImageBlob(blob: Blob) {
    setUploadingImg(true);
    setError(null);
    try {
      const dataUrl = await readFileAsDataUrl(blob);
      const saved = await uploadBankAssetApi(bankId, dataUrl);
      attachImageTokenToStem(saved.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '上传图片失败');
    } finally {
      setUploadingImg(false);
    }
  }

  // Listen to Ctrl+V image paste anywhere inside the open modal
  useEffect(() => {
    if (!open || !question) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            void handleImageBlob(blob);
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, bankId, question?.id]);

  if (!open || !question) return null;

  async function handleCopySearchKeyword() {
    const clean = stripImageTokens(stem || question?.stem || '').replace(/\[图\]/g, '').trim();
    const keyword = clean.slice(0, 16);
    if (!keyword) return;
    await navigator.clipboard.writeText(keyword);
    setCopiedKeyword(true);
    setTimeout(() => setCopiedKeyword(false), 1800);
  }

  async function handleSave() {
    if (!question) return;
    setError(null);
    setSaving(true);
    try {
      const tags = tagsText
        .split(/[,，、\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const keyPoints = keyPointsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      let answer: string | string[];
      if (question.type === 'multiple_choice') {
        answer = answerText
          .toUpperCase()
          .split(/[,，、\s]+/)
          .flatMap((part) => (/^[A-Z]{2,}$/.test(part) ? part.split('') : [part]))
          .filter(Boolean);
      } else if (question.type === 'fill_blank') {
        const lines = answerText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
        answer = lines.length > 1 ? lines : (lines[0] ?? '');
      } else {
        answer = answerText.trim();
      }

      const res = await updateQuestionApi(bankId, question.id, {
        stem: stem.trim(),
        options:
          question.type === 'single_choice' || question.type === 'multiple_choice'
            ? options.filter((o) => o.key.trim() && o.text.trim())
            : undefined,
        answer,
        answerSource,
        tags,
        keyPoints: keyPoints.length > 0 ? keyPoints : undefined,
        explanation: explanation.trim() || undefined,
      });

      onSaved(res.question, res.summary);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!question || !onDeleted) return;
    setError(null);
    setDeleting(true);
    try {
      const res = await deleteQuestionApi(bankId, question.id);
      onDeleted(res.deletedId, res.summary);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '删除题目失败');
    } finally {
      setDeleting(false);
    }
  }

  const imageResolver = (id: string) => getAssetUrl(bankId, id);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Compass className="h-4 w-4 text-indigo-600" />
            <h2 className="text-sm font-semibold text-slate-900">溯源与纠错</h2>
            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-500">
              {question.id}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Traceability Card */}
          <div className="rounded-xl border border-indigo-100/90 bg-indigo-50/40 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs">
                <div className="font-semibold text-slate-800">
                  原文溯源
                  {sourceCtx?.fileName && (
                    <span className="ml-2 font-normal text-slate-600">
                      {sourceCtx.fileName}
                      {sourceCtx.source?.location ? ` · ${sourceCtx.source.location}` : ''}
                    </span>
                  )}
                </div>
                {!loadingCtx && !sourceCtx?.fileName && (
                  <div className="mt-0.5 text-slate-500">
                    暂无原始文档锚点（可复制题干前 16 字在原 Word/PDF 中 Ctrl+F 定位）
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCopySearchKeyword}
                  className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50"
                >
                  {copiedKeyword ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-600" />
                      <span className="text-emerald-700">已复制定位词</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>复制 Ctrl+F 定位词</span>
                    </>
                  )}
                </button>

                {sourceCtx?.docKind === 'pdf' && sourceCtx.pdfUrl && (
                  <button
                    type="button"
                    onClick={() => setPdfCropOpen(true)}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700"
                  >
                    <Crop className="h-3 w-3" />
                    <span>
                      查看原 PDF{sourceCtx.pageNumber ? ` 第 ${sourceCtx.pageNumber} 页` : ''} / 框选补图
                    </span>
                  </button>
                )}

                {sourceCtx && sourceCtx.contextParagraphs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowContext((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700"
                  >
                    <span>{showContext ? '收起原文' : '查看原文与附近原图'}</span>
                    {showContext ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  </button>
                )}
              </div>
            </div>

            {showContext && sourceCtx && (
              <div className="mt-3 space-y-3 border-t border-indigo-100 pt-3">
                <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-slate-200/80 bg-white p-2.5 text-xs leading-relaxed">
                  {sourceCtx.contextParagraphs.map((p) => {
                    const isMatch = p.index === sourceCtx.source?.paragraphIndex;
                    return (
                      <div
                        key={p.index}
                        className={`rounded px-2 py-1 ${
                          isMatch ? 'bg-indigo-50 font-medium text-indigo-950' : 'text-slate-600'
                        }`}
                      >
                        <span className="mr-1.5 font-mono text-[10px] text-slate-400">P{p.index}</span>
                        <span>{p.text}</span>
                      </div>
                    );
                  })}
                </div>

                {sourceCtx.nearbyImages.length > 0 && (
                  <div>
                    <div className="mb-1.5 text-[11px] font-medium text-slate-500">
                      附近提取的原图（点击即可插入/替换到题干）：
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {sourceCtx.nearbyImages.map((img) => (
                        <button
                          key={img.id}
                          type="button"
                          onClick={() => attachImageTokenToStem(img.id)}
                          className="group flex flex-col items-center gap-1 rounded-lg border border-slate-200 bg-white p-1.5 transition-all hover:border-indigo-400 hover:shadow-xs"
                        >
                          {img.supported ? (
                            <img
                              src={img.url}
                              alt={img.id}
                              className="h-14 w-20 rounded object-contain bg-slate-50"
                            />
                          ) : (
                            <div className="flex h-14 w-20 items-center justify-center rounded bg-amber-50 text-[10px] text-amber-700">
                              WMF/EMF
                            </div>
                          )}
                          <span className="font-mono text-[10px] text-slate-600 group-hover:text-indigo-600">
                            {img.id}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Ctrl+V Screenshot Paste Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-xs text-slate-600">
              <ClipboardPaste className="h-4 w-4 text-indigo-500" />
              <span>
                直接按 <kbd className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] ring-1 ring-slate-200">Ctrl+V</kbd> 粘贴截图即可自动补图或替换待补图占位符
              </span>
            </div>
            <div className="flex items-center gap-2">
              {uploadingImg && <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImageBlob(file);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50"
              >
                <ImagePlus className="h-3.5 w-3.5" />
                <span>选本地图片</span>
              </button>
            </div>
          </div>

          {pasteNotice && (
            <div className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700">
              {pasteNotice}
            </div>
          )}

          {/* Stem */}
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">题干</label>
            <textarea
              value={stem}
              onChange={(e) => setStem(e.target.value)}
              rows={3}
              className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-3 text-sm text-slate-800 outline-none focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
            />
            {(stem.includes('[[IMG:') || containsMathSyntax(stem)) && (
              <div className="mt-2 rounded-xl border border-slate-200/70 bg-slate-50/50 p-3 text-xs">
                <div className="mb-1 text-[11px] font-medium text-slate-400">题干实时预览</div>
                <RichContent text={stem} imageUrlResolver={imageResolver} compact />
              </div>
            )}
          </div>

          {/* Options (for choice questions) */}
          {(question.type === 'single_choice' || question.type === 'multiple_choice') && (
            <div className="space-y-2">
              <label className="block text-xs font-medium text-slate-700">选项</label>
              {options.map((opt, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={opt.key}
                    onChange={(e) =>
                      setOptions((prev) =>
                        prev.map((o, i) => (i === idx ? { ...o, key: e.target.value.toUpperCase() } : o)),
                      )
                    }
                    className="w-12 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-center font-mono text-xs font-semibold text-slate-700 outline-none focus:border-indigo-400 focus:bg-white"
                  />
                  <input
                    type="text"
                    value={opt.text}
                    onChange={(e) =>
                      setOptions((prev) =>
                        prev.map((o, i) => (i === idx ? { ...o, text: e.target.value } : o)),
                      )
                    }
                    className="flex-1 rounded-lg border border-slate-200 bg-slate-50/50 px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
                  />
                </div>
              ))}
            </div>
          )}

          {/* Answer */}
          <div>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-medium text-slate-700">
                参考答案
                {question.type === 'fill_blank' && (
                  <span className="ml-1.5 font-normal text-slate-400">（多空请每行一空，同义词用 | 分隔）</span>
                )}
                {question.type === 'multiple_choice' && (
                  <span className="ml-1.5 font-normal text-slate-400">（如 A,C 或 AC）</span>
                )}
                {question.type === 'true_false' && (
                  <span className="ml-1.5 font-normal text-slate-400">（T 为正确，F 为错误）</span>
                )}
              </label>

              <div className="inline-flex items-center rounded-lg bg-slate-100 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setAnswerSource('official')}
                  className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                    answerSource === 'official'
                      ? 'bg-white text-emerald-700 shadow-2xs'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  标准答案
                </button>
                <button
                  type="button"
                  onClick={() => setAnswerSource('ai')}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-colors ${
                    answerSource === 'ai'
                      ? 'bg-amber-500 text-white shadow-2xs'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  <AlertTriangle className="h-3 w-3" />
                  <span>AI 参考答案</span>
                </button>
              </div>
            </div>
            {question.type === 'short_answer' || question.type === 'fill_blank' ? (
              <textarea
                value={answerText}
                onChange={(e) => setAnswerText(e.target.value)}
                rows={question.type === 'short_answer' ? 3 : 2}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-2.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
              />
            ) : (
              <input
                type="text"
                value={answerText}
                onChange={(e) => setAnswerText(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
              />
            )}
            {(answerText.includes('[[IMG:') || containsMathSyntax(answerText)) && (
              <div className="mt-2 rounded-xl border border-slate-200/70 bg-slate-50/50 p-3 text-xs">
                <div className="mb-1 text-[11px] font-medium text-slate-400">答案实时预览</div>
                <RichContent text={answerText} imageUrlResolver={imageResolver} compact />
              </div>
            )}
            {answerSource === 'ai' && (
              <div className="mt-1.5 flex items-center gap-1.5 rounded-lg border border-amber-200/80 bg-amber-50/70 px-2.5 py-1.5 text-[11px] text-amber-800">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                <span>
                  当前标注为 AI 生成参考答案，刷题时会提示“非标答”。核对或修正为真实标答后，可切换为「标准答案」。
                </span>
              </div>
            )}
          </div>

          {/* Tags & KeyPoints */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">标签（可选，逗号分隔）</label>
              <input
                type="text"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">原题解析（可选）</label>
              <input
                type="text"
                value={explanation}
                onChange={(e) => setExplanation(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
              />
            </div>
          </div>

          {question.type === 'short_answer' && (
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">得分要点（每行一条，可选）</label>
              <textarea
                value={keyPointsText}
                onChange={(e) => setKeyPointsText(e.target.value)}
                rows={2}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-2.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-slate-100 px-5 py-3.5">
          <div>
            {onDeleted && (
              confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium text-rose-700">确认删除此题？</span>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-lg bg-white px-2.5 py-1 text-xs text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={handleDelete}
                    className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    {deleting && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>确认删除</span>
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除此题</span>
                </button>
              )
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
            >
              取消
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleSave}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              <span>保存修改</span>
            </button>
          </div>
        </div>
      </div>

      {sourceCtx?.docKind === 'pdf' && sourceCtx.pdfUrl && (
        <PdfCropModal
          open={pdfCropOpen}
          pdfUrl={sourceCtx.pdfUrl}
          pdfFileName={sourceCtx.fileName}
          pageCount={sourceCtx.pdfPageCount}
          initialPage={sourceCtx.pageNumber ?? 1}
          answerPdfUrl={sourceCtx.answerPdfUrl}
          answerPageCount={sourceCtx.answerPdfPageCount}
          onClose={() => setPdfCropOpen(false)}
          onCropped={async (dataUrl) => {
            const saved = await uploadBankAssetApi(bankId, dataUrl);
            attachImageTokenToStem(saved.id);
          }}
        />
      )}
    </div>
  );
}
