import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Compass,
  Copy,
  Crop,
  ImagePlus,
  Loader2,
  Plus,
  PlusCircle,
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
  QuestionType,
} from '../../shared/types';
import {
  createQuestionApi,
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
  mode?: 'create' | 'edit';
  bankId: string;
  question?: Question | null;
  onClose: () => void;
  onSaved: (saved: Question, summary: BankSummary, opts?: { keepOpen?: boolean }) => void;
  onDeleted?: (questionId: string, summary: BankSummary) => void;
}

const QUESTION_TYPES: Array<{ id: QuestionType; label: string }> = [
  { id: 'single_choice', label: '单选题' },
  { id: 'multiple_choice', label: '多选题' },
  { id: 'true_false', label: '判断题' },
  { id: 'fill_blank', label: '填空题' },
  { id: 'short_answer', label: '简答题' },
];

const OPTION_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

function makeDefaultOptions(): QuestionOption[] {
  return [
    { key: 'A', text: '' },
    { key: 'B', text: '' },
    { key: 'C', text: '' },
    { key: 'D', text: '' },
  ];
}

function parseChoiceAnswerKeys(raw: string): string[] {
  const parts = raw
    .toUpperCase()
    .split(/[,，、;\s]+/)
    .flatMap((part) => (/^[A-Z]{2,}$/.test(part) ? part.split('') : [part]))
    .filter(Boolean);
  return Array.from(new Set(parts));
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
  mode = 'edit',
  bankId,
  question = null,
  onClose,
  onSaved,
  onDeleted,
}: QuestionEditorModalProps) {
  const isCreate = mode === 'create';

  const [questionType, setQuestionType] = useState<QuestionType>('single_choice');
  const [stem, setStem] = useState('');
  const [options, setOptions] = useState<QuestionOption[]>(makeDefaultOptions);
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
  const [createdBanner, setCreatedBanner] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const stemRef = useRef<HTMLTextAreaElement>(null);
  const focusedFieldRef = useRef<'stem' | 'answer' | 'explanation'>('stem');

  useEffect(() => {
    if (!open) return;
    if (isCreate) {
      setQuestionType('single_choice');
      setStem('');
      setOptions(makeDefaultOptions());
      setAnswerText('');
      setAnswerSource('official');
      setTagsText('');
      setKeyPointsText('');
      setExplanation('');
      setSourceCtx(null);
      setLoadingCtx(false);
      setShowContext(false);
      setPdfCropOpen(false);
      setConfirmDelete(false);
      setDeleting(false);
      setError(null);
      setPasteNotice(null);
      setCreatedBanner(null);
      focusedFieldRef.current = 'stem';
      const timer = window.setTimeout(() => stemRef.current?.focus(), 40);
      return () => window.clearTimeout(timer);
    }

    if (!question) return;
    setQuestionType(question.type);
    setStem(question.stem);
    setOptions(
      question.options && question.options.length > 0
        ? question.options.map((o) => ({ ...o }))
        : makeDefaultOptions(),
    );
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
    setCreatedBanner(null);
    setShowContext(false);
    setPdfCropOpen(false);
    setConfirmDelete(false);
    setDeleting(false);
    focusedFieldRef.current = 'stem';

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
  }, [open, isCreate, bankId, question]);

  function attachImageToken(imgId: string, target: 'stem' | 'answer' | 'explanation' = 'stem') {
    const token = `[[IMG:${imgId}]]`;
    const apply = (prev: string) => {
      if (/\[\[IMG:TODO[^\]]*\]\]/i.test(prev)) {
        return prev.replace(/\[\[IMG:TODO[^\]]*\]\]/i, token);
      }
      if (prev.includes(token)) return prev;
      return prev.trim() ? `${prev.trimEnd()}\n${token}` : token;
    };

    if (
      target === 'answer' &&
      (questionType === 'short_answer' || questionType === 'fill_blank')
    ) {
      setAnswerText(apply);
      setPasteNotice(`已插入图片到参考答案 ${token}`);
    } else if (target === 'explanation') {
      setExplanation(apply);
      setPasteNotice(`已插入图片到原题解析 ${token}`);
    } else {
      setStem(apply);
      setPasteNotice(`已插入图片到题干 ${token}`);
    }
    window.setTimeout(() => setPasteNotice(null), 2500);
  }

  async function handleImageBlob(blob: Blob) {
    setUploadingImg(true);
    setError(null);
    try {
      const dataUrl = await readFileAsDataUrl(blob);
      const saved = await uploadBankAssetApi(bankId, dataUrl);
      attachImageToken(saved.id, focusedFieldRef.current);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '上传图片失败');
    } finally {
      setUploadingImg(false);
    }
  }

  // Listen to Ctrl+V image paste anywhere inside the open modal
  useEffect(() => {
    if (!open || (!isCreate && !question)) return;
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
  }, [open, isCreate, bankId, question?.id, questionType]);

  if (!open || (!isCreate && !question)) return null;

  const isChoiceType = questionType === 'single_choice' || questionType === 'multiple_choice';
  const selectedChoiceKeys = isChoiceType ? parseChoiceAnswerKeys(answerText) : [];

  function handleSwitchType(nextType: QuestionType) {
    if (nextType === questionType) return;
    setError(null);

    if (nextType === 'single_choice' || nextType === 'multiple_choice') {
      if (options.length < 2) {
        setOptions(makeDefaultOptions());
      }
      if (nextType === 'single_choice') {
        const keys = parseChoiceAnswerKeys(answerText);
        setAnswerText(keys[0] ?? '');
      } else if (questionType === 'single_choice') {
        const keys = parseChoiceAnswerKeys(answerText);
        setAnswerText(keys.join(','));
      } else {
        setAnswerText('');
      }
    } else if (nextType === 'true_false') {
      const upper = answerText.trim().toUpperCase();
      setAnswerText(upper === 'F' ? 'F' : 'T');
    } else {
      // Switching to fill_blank or short_answer: clear leftover choice/TF keys
      if (
        questionType === 'single_choice' ||
        questionType === 'multiple_choice' ||
        questionType === 'true_false'
      ) {
        setAnswerText('');
      }
    }
    setQuestionType(nextType);
  }

  function handleToggleChoiceAnswer(optKey: string) {
    const key = optKey.trim().toUpperCase();
    if (!key) return;
    if (questionType === 'single_choice') {
      setAnswerText(key);
    } else {
      const current = parseChoiceAnswerKeys(answerText);
      const next = current.includes(key)
        ? current.filter((k) => k !== key)
        : [...current, key].sort();
      setAnswerText(next.join(','));
    }
  }

  function handleAddOption() {
    if (options.length >= 10) return;
    const used = new Set(options.map((o) => o.key.trim().toUpperCase()));
    const nextLetter =
      OPTION_LETTERS.find((letter) => !used.has(letter)) ?? String(options.length + 1);
    setOptions((prev) => [...prev, { key: nextLetter, text: '' }]);
  }

  function handleRemoveOption(idx: number) {
    if (options.length <= 2) return;
    const removedKey = options[idx]?.key.trim().toUpperCase();
    setOptions((prev) => prev.filter((_, i) => i !== idx));
    if (removedKey && isChoiceType) {
      const remaining = parseChoiceAnswerKeys(answerText).filter((k) => k !== removedKey);
      setAnswerText(questionType === 'single_choice' ? (remaining[0] ?? '') : remaining.join(','));
    }
  }

  async function handleCopySearchKeyword() {
    const clean = stripImageTokens(stem || question?.stem || '').replace(/\[图\]/g, '').trim();
    const keyword = clean.slice(0, 16);
    if (!keyword) return;
    await navigator.clipboard.writeText(keyword);
    setCopiedKeyword(true);
    window.setTimeout(() => setCopiedKeyword(false), 1800);
  }

  async function handleSave(keepOpen = false) {
    setError(null);
    const trimmedStem = stem.trim();
    if (!trimmedStem) {
      setError('请填写题干内容。');
      return;
    }

    const tags = tagsText
      .split(/[,，、\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const keyPoints = keyPointsText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    let finalOptions: QuestionOption[] | undefined;
    let answer: string | string[];

    if (questionType === 'single_choice' || questionType === 'multiple_choice') {
      finalOptions = options
        .map((o) => ({ key: o.key.trim().toUpperCase(), text: o.text.trim() }))
        .filter((o) => o.key && o.text);
      if (finalOptions.length < 2) {
        setError('选择题至少需要填写 2 个非空选项。');
        return;
      }
      const validKeySet = new Set(finalOptions.map((o) => o.key));
      const parsedKeys = parseChoiceAnswerKeys(answerText).filter((k) => validKeySet.has(k));
      if (parsedKeys.length === 0) {
        setError('请点击选项左侧字母，选择至少一个有效选项作为参考答案。');
        return;
      }
      answer = questionType === 'multiple_choice' ? parsedKeys : parsedKeys[0];
    } else if (questionType === 'true_false') {
      const upper = answerText.trim().toUpperCase();
      if (upper !== 'T' && upper !== 'F') {
        setError('请选择“正确 (T)”或“错误 (F)”作为参考答案。');
        return;
      }
      answer = upper;
    } else if (questionType === 'fill_blank') {
      const lines = answerText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length === 0) {
        setError('请填写填空题参考答案。');
        return;
      }
      answer = lines.length > 1 ? lines : lines[0];
    } else {
      const trimmedAns = answerText.trim();
      if (!trimmedAns) {
        setError('请填写参考答案。');
        return;
      }
      answer = trimmedAns;
    }

    setSaving(true);
    try {
      if (isCreate) {
        const res = await createQuestionApi(bankId, {
          type: questionType,
          stem: trimmedStem,
          options: finalOptions,
          answer,
          answerSource,
          tags,
          keyPoints: keyPoints.length > 0 ? keyPoints : undefined,
          explanation: explanation.trim() || undefined,
        });
        onSaved(res.question, res.summary, { keepOpen });
        if (keepOpen) {
          setStem('');
          setOptions(makeDefaultOptions());
          setAnswerText(questionType === 'true_false' ? 'T' : '');
          setKeyPointsText('');
          setExplanation('');
          setPasteNotice(null);
          setCreatedBanner(
            `已添加第 #${res.question.number ?? res.summary.total} 题，可继续录入下一题`,
          );
          focusedFieldRef.current = 'stem';
          window.setTimeout(() => stemRef.current?.focus(), 40);
        } else {
          onClose();
        }
      } else if (question) {
        const res = await updateQuestionApi(bankId, question.id, {
          type: questionType,
          stem: trimmedStem,
          options: finalOptions,
          answer,
          answerSource,
          tags,
          keyPoints: keyPoints.length > 0 ? keyPoints : undefined,
          explanation: explanation.trim() || undefined,
        });
        onSaved(res.question, res.summary, { keepOpen: false });
        onClose();
      }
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
  const blankLineCount =
    questionType === 'fill_blank'
      ? answerText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean).length
      : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div className="flex items-center gap-2">
            {isCreate ? (
              <>
                <PlusCircle className="h-4 w-4 text-indigo-600" />
                <h2 className="text-sm font-semibold text-slate-900">手动新建题目</h2>
              </>
            ) : (
              <>
                <Compass className="h-4 w-4 text-indigo-600" />
                <h2 className="text-sm font-semibold text-slate-900">溯源与纠错</h2>
                {question && (
                  <span className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-500">
                    {question.id}
                  </span>
                )}
              </>
            )}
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
          {createdBanner && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-medium text-emerald-800">
              <div className="flex items-center gap-1.5">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                <span>{createdBanner}</span>
              </div>
              <button
                type="button"
                onClick={() => setCreatedBanner(null)}
                className="rounded p-0.5 opacity-60 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Traceability Card (Edit Mode Only) */}
          {!isCreate && (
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
                            onClick={() => attachImageToken(img.id, 'stem')}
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
          )}

          {/* Question Type Selector */}
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700">题型</label>
            <div className="flex flex-wrap gap-1.5">
              {QUESTION_TYPES.map((t) => {
                const active = questionType === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => handleSwitchType(t.id)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                      active
                        ? 'bg-indigo-600 text-white shadow-xs'
                        : 'bg-slate-100/80 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                    }`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Ctrl+V Screenshot Paste Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-xs text-slate-600">
              <ClipboardPaste className="h-4 w-4 shrink-0 text-indigo-500" />
              <span>
                直接按{' '}
                <kbd className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] ring-1 ring-slate-200">
                  Ctrl+V
                </kbd>{' '}
                粘贴截图即可插图（支持 <code className="font-mono text-[11px]">$...$</code> LaTeX 公式）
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
            <label className="mb-1 block text-xs font-medium text-slate-700">
              题干 <span className="text-rose-500">*</span>
            </label>
            <textarea
              ref={stemRef}
              value={stem}
              onFocus={() => {
                focusedFieldRef.current = 'stem';
              }}
              onChange={(e) => setStem(e.target.value)}
              rows={3}
              placeholder="输入题干内容，支持 $公式$ 或 Ctrl+V 直接粘贴配图..."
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
          {isChoiceType && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-slate-700">
                  选项与答案
                  <span className="ml-1.5 font-normal text-slate-400">
                    （点击左侧字母即可{questionType === 'single_choice' ? '设为唯一答案' : '多选正确答案'}）
                  </span>
                </label>
                {selectedChoiceKeys.length > 0 && (
                  <span className="rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                    已选答案：{selectedChoiceKeys.join(', ')}
                  </span>
                )}
              </div>

              <div className="space-y-2">
                {options.map((opt, idx) => {
                  const normKey = opt.key.trim().toUpperCase();
                  const isCorrectOpt = Boolean(normKey && selectedChoiceKeys.includes(normKey));
                  return (
                    <div key={idx} className="space-y-1">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleToggleChoiceAnswer(opt.key)}
                          title={isCorrectOpt ? '取消设为正确答案' : '设为正确答案'}
                          className={`flex h-8 w-8 shrink-0 items-center justify-center text-xs font-semibold transition-all ${
                            questionType === 'single_choice' ? 'rounded-full' : 'rounded-lg'
                          } ${
                            isCorrectOpt
                              ? 'bg-emerald-600 text-white shadow-xs ring-2 ring-emerald-200'
                              : 'border border-slate-200 bg-slate-50 text-slate-500 hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700'
                          }`}
                        >
                          {isCorrectOpt ? <Check className="h-3.5 w-3.5" /> : opt.key || '?'}
                        </button>

                        <input
                          type="text"
                          value={opt.key}
                          onChange={(e) => {
                            const nextKey = e.target.value.toUpperCase().slice(0, 3);
                            const prevKey = opt.key.trim().toUpperCase();
                            setOptions((prev) =>
                              prev.map((o, i) => (i === idx ? { ...o, key: nextKey } : o)),
                            );
                            if (prevKey && selectedChoiceKeys.includes(prevKey)) {
                              const replaced = selectedChoiceKeys
                                .map((k) => (k === prevKey ? nextKey.trim() : k))
                                .filter(Boolean);
                              setAnswerText(
                                questionType === 'single_choice'
                                  ? (replaced[0] ?? '')
                                  : Array.from(new Set(replaced)).join(','),
                              );
                            }
                          }}
                          className="w-11 shrink-0 rounded-lg border border-slate-200 bg-slate-50 px-1.5 py-1.5 text-center font-mono text-xs font-semibold text-slate-700 outline-none focus:border-indigo-400 focus:bg-white"
                        />

                        <input
                          type="text"
                          value={opt.text}
                          onChange={(e) =>
                            setOptions((prev) =>
                              prev.map((o, i) => (i === idx ? { ...o, text: e.target.value } : o)),
                            )
                          }
                          placeholder={`输入选项 ${opt.key || idx + 1} 内容...`}
                          className="flex-1 rounded-lg border border-slate-200 bg-slate-50/50 px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
                        />

                        {options.length > 2 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveOption(idx)}
                            title="删除此选项"
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>

                      {(opt.text.includes('[[IMG:') || containsMathSyntax(opt.text)) && (
                        <div className="ml-10 rounded-lg border border-slate-200/70 bg-slate-50/50 px-2.5 py-1.5 text-xs">
                          <RichContent text={opt.text} imageUrlResolver={imageResolver} compact />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {options.length < 10 && (
                <button
                  type="button"
                  onClick={handleAddOption}
                  className="inline-flex items-center gap-1 rounded-lg border border-dashed border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-600 hover:border-indigo-300 hover:bg-indigo-50/50 hover:text-indigo-700"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>添加选项</span>
                </button>
              )}
            </div>
          )}

          {/* Answer (for non-choice types, or answerSource toggle for all types) */}
          <div>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-medium text-slate-700">
                {isChoiceType ? '答案来源标记' : '参考答案'}
                {!isChoiceType && <span className="ml-0.5 text-rose-500">*</span>}
                {questionType === 'fill_blank' && (
                  <span className="ml-1.5 font-normal text-slate-400">
                    （多空请每行一空，同义词用 | 分隔
                    {blankLineCount > 0 ? ` · 当前 ${blankLineCount} 空` : ''}）
                  </span>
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

            {questionType === 'true_false' && (
              <div className="grid grid-cols-2 gap-2.5">
                {(
                  [
                    { val: 'T', label: '正确 (T)' },
                    { val: 'F', label: '错误 (F)' },
                  ] as const
                ).map((item) => {
                  const active = answerText.trim().toUpperCase() === item.val;
                  return (
                    <button
                      key={item.val}
                      type="button"
                      onClick={() => setAnswerText(item.val)}
                      className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-xs font-semibold transition-all ${
                        active
                          ? 'border-emerald-400 bg-emerald-50 text-emerald-800 ring-2 ring-emerald-100'
                          : 'border-slate-200 bg-slate-50/50 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {active && <Check className="h-3.5 w-3.5 text-emerald-600" />}
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {(questionType === 'short_answer' || questionType === 'fill_blank') && (
              <>
                <textarea
                  value={answerText}
                  onFocus={() => {
                    focusedFieldRef.current = 'answer';
                  }}
                  onChange={(e) => setAnswerText(e.target.value)}
                  rows={questionType === 'short_answer' ? 3 : 2}
                  placeholder={
                    questionType === 'fill_blank'
                      ? '第一空答案（可用 | 写多个等价答案）\n第二空答案...'
                      : '输入完整参考答案，支持 $公式$ 与 Ctrl+V 粘贴解答截图...'
                  }
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-2.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
                />
                {(answerText.includes('[[IMG:') || containsMathSyntax(answerText)) && (
                  <div className="mt-2 rounded-xl border border-slate-200/70 bg-slate-50/50 p-3 text-xs">
                    <div className="mb-1 text-[11px] font-medium text-slate-400">答案实时预览</div>
                    <RichContent text={answerText} imageUrlResolver={imageResolver} compact />
                  </div>
                )}
              </>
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
              <label className="mb-1 block text-xs font-medium text-slate-700">
                标签（可选，逗号分隔）
              </label>
              <input
                type="text"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="如：第一章, 重点易错"
                className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
              />
            </div>
            {questionType === 'short_answer' && (
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">
                  得分要点（每行一条，可选）
                </label>
                <textarea
                  value={keyPointsText}
                  onChange={(e) => setKeyPointsText(e.target.value)}
                  rows={2}
                  placeholder="要点 1&#10;要点 2"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-2 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
                />
              </div>
            )}
          </div>

          {/* Explanation */}
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">
              原题解析（可选）
            </label>
            <textarea
              value={explanation}
              onFocus={() => {
                focusedFieldRef.current = 'explanation';
              }}
              onChange={(e) => setExplanation(e.target.value)}
              rows={2}
              placeholder="可填写解题思路、易错提示或公式推导..."
              className="w-full rounded-xl border border-slate-200 bg-slate-50/50 p-2.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
            />
            {(explanation.includes('[[IMG:') || containsMathSyntax(explanation)) && (
              <div className="mt-2 rounded-xl border border-slate-200/70 bg-slate-50/50 p-3 text-xs">
                <div className="mb-1 text-[11px] font-medium text-slate-400">解析实时预览</div>
                <RichContent text={explanation} imageUrlResolver={imageResolver} compact />
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-5 py-3.5">
          <div>
            {!isCreate && onDeleted && (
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

            {isCreate && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3.5 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70 disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                <span>保存并继续添加</span>
              </button>
            )}

            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave(false)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              <span>{isCreate ? '保存题目' : '保存修改'}</span>
            </button>
          </div>
        </div>
      </div>

      {!isCreate && sourceCtx?.docKind === 'pdf' && sourceCtx.pdfUrl && (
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
            attachImageToken(saved.id, focusedFieldRef.current);
          }}
        />
      )}
    </div>
  );
}
