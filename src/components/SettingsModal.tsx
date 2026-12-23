import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  Loader2,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type { AppSettings } from '../../shared/types';
import {
  IS_STATIC_MODE,
  exportProgressSnapshotApi,
  mergeProgressSnapshotApi,
  resetBankProgressApi,
  testAiConnectionApi,
  updateSettingsApi,
} from '../api';

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  activeBankId: string | null;
  activeBankTitle?: string;
  onClose: () => void;
  onSaved: (settings: AppSettings) => void;
  onProgressReset: () => void;
  onProgressMerged?: () => void;
  onDeleteBank?: (bankId: string) => Promise<void> | void;
}

const MODEL_PRESETS = ['gpt-4o-mini', 'deepseek-chat', 'gemini-2.5-flash', 'qwen-plus'];

export function SettingsModal({
  open,
  settings,
  activeBankId,
  activeBankTitle,
  onClose,
  onSaved,
  onProgressReset,
  onProgressMerged,
  onDeleteBank,
}: SettingsModalProps) {
  const [baseUrl, setBaseUrl] = useState(settings.ai.baseUrl);
  const [apiKey, setApiKey] = useState(settings.ai.apiKey);
  const [model, setModel] = useState(settings.ai.model);
  const [showKey, setShowKey] = useState(false);
  const [clearStreak, setClearStreak] = useState(settings.wrongBookClearStreak);
  const [instantFeedback, setInstantFeedback] = useState(settings.instantFeedback);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirmDeleteBank, setConfirmDeleteBank] = useState(false);
  const [deletingBank, setDeletingBank] = useState(false);
  const [exportingProgress, setExportingProgress] = useState(false);
  const [mergingProgress, setMergingProgress] = useState(false);
  const [mergeNotice, setMergeNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const progressFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setBaseUrl(settings.ai.baseUrl);
      setApiKey(settings.ai.apiKey);
      setModel(settings.ai.model);
      setClearStreak(settings.wrongBookClearStreak);
      setInstantFeedback(settings.instantFeedback);
      setTestResult(null);
      setConfirmReset(false);
      setConfirmDeleteBank(false);
      setMergeNotice(null);
    }
  }, [open, settings]);

  if (!open) return null;

  async function handleTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testAiConnectionApi({ baseUrl, apiKey, model });
      setTestResult({
        ok: res.ok,
        text: res.ok ? res.message || '连接成功' : res.error || '连接失败',
      });
    } catch (err: unknown) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : '连接异常' });
    } finally {
      setTesting(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    try {
      const updated = await updateSettingsApi({
        ai: { baseUrl, apiKey, model },
        wrongBookClearStreak: clearStreak,
        instantFeedback,
      });
      onSaved(updated);
      onClose();
    } finally {
      setSaving(false);
    }
  }

  async function handleResetProgress() {
    if (!activeBankId) return;
    setResetting(true);
    try {
      await resetBankProgressApi(activeBankId);
      setConfirmReset(false);
      onProgressReset();
    } finally {
      setResetting(false);
    }
  }

  async function handleDeleteCurrentBank() {
    if (!activeBankId || !onDeleteBank) return;
    setDeletingBank(true);
    try {
      await onDeleteBank(activeBankId);
      setConfirmDeleteBank(false);
      onClose();
    } finally {
      setDeletingBank(false);
    }
  }

  async function handleExportProgress() {
    setExportingProgress(true);
    setMergeNotice(null);
    try {
      const snapshot = await exportProgressSnapshotApi();
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `quizflow-progress-${dateStr}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      const bankCount = Object.keys(snapshot.banks).length;
      setMergeNotice({ ok: true, text: `已导出 ${bankCount} 个题库的进度备份。` });
    } catch (err: unknown) {
      setMergeNotice({ ok: false, text: err instanceof Error ? err.message : '导出进度失败' });
    } finally {
      setExportingProgress(false);
    }
  }

  async function handleImportProgressFile(file: File) {
    setMergingProgress(true);
    setMergeNotice(null);
    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText);
      const stats = await mergeProgressSnapshotApi(parsed);
      setMergeNotice({
        ok: true,
        text: `已智能合并 ${stats.banksMerged} 个题库：新增 ${stats.addedCount} 题、更新 ${stats.updatedCount} 题，保留本地 ${stats.keptLocalCount} 题。`,
      });
      onProgressMerged?.();
    } catch (err: unknown) {
      setMergeNotice({ ok: false, text: err instanceof Error ? err.message : '导入进度失败，请检查文件格式' });
    } finally {
      setMergingProgress(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <h2 className="text-sm font-semibold text-slate-900">设置</h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-6 overflow-y-auto p-5">
          {/* AI API Section */}
          <section className="space-y-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
              <Sparkles className="h-3.5 w-3.5 text-indigo-600" />
              <span>AI 接口（OpenAI 兼容协议）</span>
            </div>

            <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/50 p-3.5">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">Base URL</label>
                <input
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.openai.com/v1"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                />
                {IS_STATIC_MODE && (
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    网页版由浏览器直连接口，需服务商支持 CORS；未配置 API 也可直接用「复制给 AI」粘贴到豆包 / Kimi / DeepSeek。
                  </p>
                )}
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">API Key</label>
                <div className="relative">
                  <input
                    type={showKey ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="sk-..."
                    className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-3 pr-9 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                  >
                    {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">Model</label>
                <input
                  type="text"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="gpt-4o-mini"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                />
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {MODEL_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setModel(preset)}
                      className={`rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                        model === preset
                          ? 'bg-indigo-100 font-medium text-indigo-700'
                          : 'bg-white text-slate-500 ring-1 ring-slate-200/80 hover:text-slate-800'
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={handleTest}
                  disabled={testing}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>测试连接</span>
                </button>

                {testResult && (
                  <span
                    className={`inline-flex items-center gap-1 text-xs ${
                      testResult.ok ? 'text-emerald-600' : 'text-rose-600'
                    }`}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5" />
                    )}
                    <span className="max-w-[240px] truncate">{testResult.text}</span>
                  </span>
                )}
              </div>
            </div>
          </section>

          {/* Review Preferences */}
          <section className="space-y-3">
            <div className="text-xs font-semibold text-slate-800">复习规则</div>
            <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/50 p-3.5">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-slate-700">错题自动移出</span>
                <select
                  value={clearStreak}
                  onChange={(e) => setClearStreak(Number(e.target.value))}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-indigo-400"
                >
                  <option value={1}>答对 1 次自动移出</option>
                  <option value={2}>连续答对 2 次移出</option>
                  <option value={3}>连续答对 3 次移出</option>
                  <option value={0}>仅手动移出</option>
                </select>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-slate-700">默认判题方式</span>
                <div className="flex rounded-lg border border-slate-200 bg-white p-0.5">
                  <button
                    type="button"
                    onClick={() => setInstantFeedback(true)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      instantFeedback ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    即时反馈
                  </button>
                  <button
                    type="button"
                    onClick={() => setInstantFeedback(false)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      !instantFeedback ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    交卷判题
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* Progress Backup & Smart Merge */}
          <section className="space-y-3">
            <div className="text-xs font-semibold text-slate-800">进度备份与合并（跨端迁移）</div>
            <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/50 p-3.5">
              <p className="text-[11px] leading-relaxed text-slate-500">
                电脑与手机之间可通过几十 KB 的进度文件合并刷题记录、错题本、标记与笔记——按题号智能合并，较新记录优先，不会覆盖另一端已刷的新题。
              </p>
              <input
                ref={progressFileRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportProgressFile(file);
                  e.target.value = '';
                }}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={exportingProgress}
                  onClick={() => void handleExportProgress()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {exportingProgress ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5 text-indigo-600" />
                  )}
                  <span>导出进度备份</span>
                </button>
                <button
                  type="button"
                  disabled={mergingProgress}
                  onClick={() => progressFileRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70 disabled:opacity-50"
                >
                  {mergingProgress ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Upload className="h-3.5 w-3.5" />
                  )}
                  <span>导入并合并进度</span>
                </button>
              </div>
              {mergeNotice && (
                <div
                  className={`flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11px] ${
                    mergeNotice.ok
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'bg-rose-50 text-rose-700'
                  }`}
                >
                  {mergeNotice.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{mergeNotice.text}</span>
                </div>
              )}
            </div>
          </section>

          {/* Danger Zone */}
          {activeBankId && (
            <section className="rounded-xl border border-rose-200/70 bg-rose-50/40 p-3.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-rose-900">重置当前题库进度</div>
                  <div className="truncate text-[11px] text-rose-600/80">
                    清空《{activeBankTitle}》的刷题记录与错题本
                  </div>
                </div>
                {confirmReset ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setConfirmReset(false)}
                      className="rounded-lg bg-white px-2.5 py-1 text-xs text-slate-600 ring-1 ring-slate-200"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={handleResetProgress}
                      disabled={resetting}
                      className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                    >
                      {resetting ? '清空中...' : '确认清空'}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmReset(true)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>重置</span>
                  </button>
                )}
              </div>

              {onDeleteBank && (
                <div className="mt-3 flex items-center justify-between gap-3 border-t border-rose-200/60 pt-3">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-rose-900">删除当前题库</div>
                    <div className="truncate text-[11px] text-rose-600/80">
                      永久删除《{activeBankTitle}》的全部题目、图片与进度
                    </div>
                  </div>
                  {confirmDeleteBank ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteBank(false)}
                        className="rounded-lg bg-white px-2.5 py-1 text-xs text-slate-600 ring-1 ring-slate-200"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={handleDeleteCurrentBank}
                        disabled={deletingBank}
                        className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                      >
                        {deletingBank ? '删除中...' : '确认删除'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteBank(true)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>删除</span>
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            <span>保存设置</span>
          </button>
        </div>
      </div>
    </div>
  );
}
