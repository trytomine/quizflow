import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Link2,
  Loader2,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AppSettings,
  UpdateCheckResult,
  UpdateInfoResponse,
  UpdateSource,
} from '../../shared/types';
import { generateSyncCode, validateSyncCode } from '../../shared/engine';
import { DEFAULT_UPDATE_SETTINGS, GITHUB_RELEASES_URL } from '../../shared/version';
import {
  IS_STATIC_MODE,
  exportProgressSnapshotApi,
  mergeProgressSnapshotApi,
  resetBankProgressApi,
  testAiConnectionApi,
  updateSettingsApi,
} from '../api';
import { buildSyncPairUrl, clearCloudSyncData, runCloudSync } from '../sync';
import {
  CURRENT_APP_VERSION,
  applyLocalUpdateZipApi,
  applyOnlineUpdateApi,
  checkForUpdatesApi,
} from '../update';
import { applyPwaUpdate } from '../pwaUpdate';
import { QrCodeSvg } from './QrCodeSvg';
import { SyncGuideCard } from './SyncGuideCard';

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  activeBankId: string | null;
  activeBankTitle?: string;
  updateInfo?: UpdateInfoResponse | null;
  updateCheck?: UpdateCheckResult | null;
  pwaUpdateReady?: boolean;
  onClose: () => void;
  onSaved: (settings: AppSettings) => void;
  onProgressReset: () => void;
  onProgressMerged?: () => void;
  onDeleteBank?: (bankId: string) => Promise<void> | void;
  onUpdateChecked?: (result: UpdateCheckResult) => void;
  onUpdateRestarting?: (targetVersion: string) => void;
}

const MODEL_PRESETS = ['gpt-4o-mini', 'deepseek-chat', 'gemini-2.5-flash', 'qwen-plus'];

export function SettingsModal({
  open,
  settings,
  activeBankId,
  activeBankTitle,
  updateInfo,
  updateCheck,
  pwaUpdateReady = false,
  onClose,
  onSaved,
  onProgressReset,
  onProgressMerged,
  onDeleteBank,
  onUpdateChecked,
  onUpdateRestarting,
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

  const [syncCode, setSyncCode] = useState(settings.sync?.code ?? '');
  const [syncServerUrl, setSyncServerUrl] = useState(settings.sync?.serverUrl ?? '');
  const [lastSyncedAt, setLastSyncedAt] = useState(settings.sync?.lastSyncedAt ?? '');
  const [autoSync, setAutoSync] = useState(settings.sync?.autoSync ?? true);
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [showQr, setShowQr] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedPairLink, setCopiedPairLink] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [confirmClearCloud, setConfirmClearCloud] = useState(false);
  const [clearingCloud, setClearingCloud] = useState(false);

  const [updateAutoCheck, setUpdateAutoCheck] = useState(
    settings.update?.autoCheck ?? DEFAULT_UPDATE_SETTINGS.autoCheck,
  );
  const [updateSource, setUpdateSource] = useState<UpdateSource>(
    settings.update?.source ?? DEFAULT_UPDATE_SETTINGS.source,
  );
  const [updateCustomProxyUrl, setUpdateCustomProxyUrl] = useState(
    settings.update?.customProxyUrl ?? '',
  );
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [localUpdateResult, setLocalUpdateResult] = useState<UpdateCheckResult | null>(
    updateCheck ?? null,
  );
  const [updateNotice, setUpdateNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const [copiedGitCmd, setCopiedGitCmd] = useState(false);
  const localUpdateFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setBaseUrl(settings.ai.baseUrl);
      setApiKey(settings.ai.apiKey);
      setModel(settings.ai.model);
      setClearStreak(settings.wrongBookClearStreak);
      setInstantFeedback(settings.instantFeedback);
      setSyncCode(settings.sync?.code ?? '');
      setSyncServerUrl(settings.sync?.serverUrl ?? '');
      setLastSyncedAt(settings.sync?.lastSyncedAt ?? '');
      setAutoSync(settings.sync?.autoSync ?? true);
      setUpdateAutoCheck(settings.update?.autoCheck ?? DEFAULT_UPDATE_SETTINGS.autoCheck);
      setUpdateSource(settings.update?.source ?? DEFAULT_UPDATE_SETTINGS.source);
      setUpdateCustomProxyUrl(settings.update?.customProxyUrl ?? '');
      setLocalUpdateResult(updateCheck ?? null);
      setUpdateNotice(null);
      setCopiedGitCmd(false);
      setTestResult(null);
      setConfirmReset(false);
      setConfirmDeleteBank(false);
      setMergeNotice(null);
      setSyncNotice(null);
      setShowQr(false);
      setCopiedCode(false);
      setCopiedPairLink(false);
      setConfirmRegenerate(false);
      setConfirmClearCloud(false);
    }
  }, [open, settings, updateCheck]);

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
        sync: {
          code: syncCode.trim(),
          serverUrl: syncServerUrl.trim(),
          autoSync,
          ...(lastSyncedAt ? { lastSyncedAt } : {}),
        },
        update: {
          autoCheck: updateAutoCheck,
          source: updateSource,
          customProxyUrl: updateCustomProxyUrl.trim(),
          ...(settings.update?.lastCheckedAt
            ? { lastCheckedAt: settings.update.lastCheckedAt }
            : {}),
          ...(settings.update?.ignoredVersion
            ? { ignoredVersion: settings.update.ignoredVersion }
            : {}),
        },
      });
      onSaved(updated);
      onClose();
    } finally {
      setSaving(false);
    }
  }

  async function handleCheckUpdate() {
    setCheckingUpdate(true);
    setUpdateNotice(null);
    try {
      const res = await checkForUpdatesApi({
        source: updateSource,
        customProxyUrl: updateCustomProxyUrl.trim(),
      });
      setLocalUpdateResult(res);
      onUpdateChecked?.(res);
      if (!res.hasRelease) {
        setUpdateNotice({
          ok: true,
          text: `当前为 v${res.currentVersion}，GitHub 暂未发布正式 Release。`,
        });
      } else if (res.hasUpdate && res.latestVersion) {
        setUpdateNotice({
          ok: true,
          text: `发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}）！`,
        });
      } else {
        setUpdateNotice({
          ok: true,
          text: `已是最新版本（v${res.currentVersion}）。`,
        });
      }
    } catch (err: unknown) {
      setUpdateNotice({
        ok: false,
        text: err instanceof Error ? err.message : '检查更新失败，请检查网络连接。',
      });
    } finally {
      setCheckingUpdate(false);
    }
  }

  async function handleApplyOnlineUpdate() {
    setApplyingUpdate(true);
    setUpdateNotice(null);
    try {
      const res = await applyOnlineUpdateApi({
        tag: localUpdateResult?.tag,
        source: updateSource,
        customProxyUrl: updateCustomProxyUrl.trim(),
      });
      onClose();
      onUpdateRestarting?.(res.targetVersion || localUpdateResult?.latestVersion || '');
    } catch (err: unknown) {
      setUpdateNotice({
        ok: false,
        text: err instanceof Error ? err.message : '下载或应用更新失败。',
      });
      setApplyingUpdate(false);
    }
  }

  async function handleApplyLocalUpdateZip(file: File) {
    setApplyingUpdate(true);
    setUpdateNotice(null);
    try {
      const res = await applyLocalUpdateZipApi(file);
      onClose();
      onUpdateRestarting?.(res.targetVersion);
    } catch (err: unknown) {
      setUpdateNotice({
        ok: false,
        text: err instanceof Error ? err.message : '导入本地更新包失败。',
      });
      setApplyingUpdate(false);
    }
  }

  async function handleCopyGitCommand() {
    try {
      await navigator.clipboard.writeText('git pull && npm install');
      setCopiedGitCmd(true);
      window.setTimeout(() => setCopiedGitCmd(false), 1800);
    } catch {
      setUpdateNotice({ ok: false, text: '复制失败，请手动执行 git pull && npm install。' });
    }
  }

  async function persistSyncDraft(opts: {
    code: string;
    serverUrl: string;
    autoSync: boolean;
    clearLastSynced?: boolean;
  }): Promise<AppSettings> {
    const updated = await updateSettingsApi({
      sync: {
        code: opts.code.trim(),
        serverUrl: opts.serverUrl.trim(),
        autoSync: opts.autoSync,
        ...(opts.clearLastSynced
          ? { lastSyncedAt: '' }
          : lastSyncedAt
            ? { lastSyncedAt }
            : {}),
      },
    });
    if (opts.clearLastSynced) {
      setLastSyncedAt('');
    }
    onSaved(updated);
    return updated;
  }

  async function handleGenerateCode(force = false) {
    if (syncCode.trim() && !force) {
      setConfirmRegenerate(true);
      return;
    }
    const next = generateSyncCode();
    setSyncCode(next);
    setConfirmRegenerate(false);
    setConfirmClearCloud(false);
    setSyncNotice(null);
    setShowQr(true);
    try {
      await persistSyncDraft({
        code: next,
        serverUrl: syncServerUrl,
        autoSync,
        clearLastSynced: true,
      });
      setSyncNotice({
        ok: true,
        text: '已生成并自动保存新同步码，扫码配对后直接关闭窗口也不会丢失。',
      });
    } catch (err: unknown) {
      setSyncNotice({
        ok: false,
        text: err instanceof Error ? `新同步码自动保存失败：${err.message}` : '新同步码自动保存失败，请点击底部「保存设置」。',
      });
    }
  }

  async function handleToggleQr() {
    const nextOpen = !showQr;
    setShowQr(nextOpen);
    if (!nextOpen || !isSyncCodeValid) return;

    const draftChanged =
      syncCode.trim() !== (settings.sync?.code ?? '').trim() ||
      syncServerUrl.trim() !== (settings.sync?.serverUrl ?? '').trim() ||
      autoSync !== (settings.sync?.autoSync ?? true);

    if (draftChanged) {
      try {
        await persistSyncDraft({
          code: syncCode,
          serverUrl: syncServerUrl,
          autoSync,
          clearLastSynced: syncCode.trim() !== (settings.sync?.code ?? '').trim(),
        });
      } catch {
        // Silent fallback: user can still click Save Settings
      }
    }
  }

  async function handleToggleAutoSync() {
    const nextAuto = !autoSync;
    setAutoSync(nextAuto);
    if (isSyncCodeValid && (IS_STATIC_MODE || syncServerUrl.trim())) {
      try {
        await persistSyncDraft({
          code: syncCode,
          serverUrl: syncServerUrl,
          autoSync: nextAuto,
        });
      } catch {
        // Will still be saved on handleSave / handleCloudSync
      }
    }
  }

  async function handleCopyText(text: string, target: 'code' | 'link') {
    try {
      await navigator.clipboard.writeText(text);
      if (target === 'code') {
        setCopiedCode(true);
        window.setTimeout(() => setCopiedCode(false), 1800);
      } else {
        setCopiedPairLink(true);
        window.setTimeout(() => setCopiedPairLink(false), 1800);
      }
    } catch {
      setSyncNotice({ ok: false, text: '复制失败，请手动选中复制。' });
    }
  }

  async function handleCloudSync() {
    setSyncing(true);
    setSyncNotice(null);
    setConfirmRegenerate(false);
    setConfirmClearCloud(false);
    try {
      const result = await runCloudSync({
        code: syncCode,
        serverUrl: syncServerUrl,
        autoSync,
      });
      setSyncCode(result.settings.sync?.code ?? syncCode);
      setSyncServerUrl(result.settings.sync?.serverUrl ?? syncServerUrl);
      setLastSyncedAt(result.syncedAt);
      onSaved(result.settings);
      onProgressMerged?.();
      setSyncNotice({
        ok: true,
        text: `同步完成（共 ${result.cloudStats.totalBanks} 个题库）：本地新增 ${result.localMerge.addedCount} 题、更新 ${result.localMerge.updatedCount} 题。`,
      });
    } catch (err: unknown) {
      setSyncNotice({
        ok: false,
        text: err instanceof Error ? err.message : '云端同步失败，请稍后重试。',
      });
    } finally {
      setSyncing(false);
    }
  }

  async function handleClearCloud() {
    setClearingCloud(true);
    setSyncNotice(null);
    try {
      await clearCloudSyncData({
        code: syncCode,
        serverUrl: syncServerUrl,
      });
      setConfirmClearCloud(false);
      setSyncNotice({ ok: true, text: '已清空该同步码对应的云端进度副本（本地记录不受影响）。' });
    } catch (err: unknown) {
      setSyncNotice({
        ok: false,
        text: err instanceof Error ? err.message : '清空云端副本失败。',
      });
    } finally {
      setClearingCloud(false);
    }
  }

  let isSyncCodeValid = false;
  try {
    if (syncCode.trim()) {
      validateSyncCode(syncCode);
      isSyncCodeValid = true;
    }
  } catch {
    isSyncCodeValid = false;
  }

  const pairUrl = isSyncCodeValid ? buildSyncPairUrl(syncCode, syncServerUrl) : null;

  function formatSyncTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

          {/* Cloud Progress Sync (Sync Code + QR) */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <Cloud className="h-3.5 w-3.5 text-indigo-600" />
                <span>云端进度同步（同步码 + 二维码）</span>
              </div>
              {lastSyncedAt && (
                <span className="text-[11px] text-slate-400 tabular-nums">
                  上次同步 {formatSyncTime(lastSyncedAt)}
                </span>
              )}
            </div>

            <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/50 p-3.5">
              <p className="text-[11px] leading-relaxed text-slate-500">
                每个同步码独立隔离，无需注册登录；仅同步做题进度、错题本与笔记，不同步题库图片与 API Key。
              </p>

              {!IS_STATIC_MODE ? (
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-600">
                    云同步地址（Cloudflare 网页版地址）
                  </label>
                  <input
                    type="url"
                    value={syncServerUrl}
                    onChange={(e) => setSyncServerUrl(e.target.value)}
                    placeholder="https://quizflow.你的子域.workers.dev"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                  />
                </div>
              ) : (
                <div className="text-[11px] text-emerald-700/90">
                  已自动连接当前网页的云端同步服务。
                </div>
              )}

              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-slate-600">同步码</label>
                  {confirmRegenerate ? (
                    <div className="flex items-center gap-1.5 text-[11px]">
                      <span className="text-amber-700">替换当前同步码？</span>
                      <button
                        type="button"
                        onClick={() => setConfirmRegenerate(false)}
                        className="rounded bg-white px-1.5 py-0.5 text-slate-600 ring-1 ring-slate-200"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleGenerateCode(true)}
                        className="rounded bg-indigo-600 px-1.5 py-0.5 font-medium text-white"
                      >
                        确认生成
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleGenerateCode(false)}
                      className="text-[11px] font-medium text-indigo-600 hover:text-indigo-700"
                    >
                      生成新同步码
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={syncCode}
                    onChange={(e) => {
                      setSyncCode(e.target.value);
                      setConfirmRegenerate(false);
                      setConfirmClearCloud(false);
                    }}
                    placeholder="点击右上角生成，或粘贴另一台设备的同步码"
                    className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                  />
                  {syncCode.trim() && (
                    <button
                      type="button"
                      onClick={() => void handleCopyText(syncCode.trim(), 'code')}
                      title="复制同步码"
                      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-600 hover:bg-slate-50"
                    >
                      {copiedCode ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      <span>{copiedCode ? '已复制' : '复制'}</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  disabled={syncing || !isSyncCodeValid}
                  onClick={() => void handleCloudSync()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {syncing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  <span>{syncing ? '同步中...' : '立即同步（双向合并）'}</span>
                </button>

                {isSyncCodeValid && (
                  <button
                    type="button"
                    onClick={() => void handleToggleQr()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    <QrCode className="h-3.5 w-3.5 text-indigo-600" />
                    <span>{showQr ? '收起二维码' : '配对二维码'}</span>
                  </button>
                )}

                {isSyncCodeValid && (
                  confirmClearCloud ? (
                    <div className="ml-auto flex items-center gap-1.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setConfirmClearCloud(false)}
                        className="rounded-md bg-white px-2 py-1 text-slate-600 ring-1 ring-slate-200"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={clearingCloud}
                        onClick={() => void handleClearCloud()}
                        className="rounded-md bg-rose-600 px-2 py-1 font-medium text-white disabled:opacity-50"
                      >
                        {clearingCloud ? '清空中...' : '确认清空云端'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmClearCloud(true)}
                      className="ml-auto text-[11px] text-slate-400 hover:text-rose-600"
                    >
                      清空云端副本
                    </button>
                  )
                )}
              </div>

              {showQr && isSyncCodeValid && (
                <div className="flex flex-col items-center gap-2.5 rounded-xl border border-slate-200/80 bg-white p-3.5 text-center">
                  {pairUrl ? (
                    <>
                      <QrCodeSvg value={pairUrl} size={160} className="rounded-lg ring-1 ring-slate-100" />
                      <p className="text-[11px] leading-relaxed text-slate-500">
                        用手机扫码打开即可自动绑定同一同步码并合并进度（同步码仅保存在链接井号后，不经服务器日志）。
                      </p>
                      <button
                        type="button"
                        onClick={() => void handleCopyText(pairUrl, 'link')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                      >
                        {copiedPairLink ? (
                          <Check className="h-3.5 w-3.5 text-emerald-600" />
                        ) : (
                          <Link2 className="h-3.5 w-3.5 text-indigo-600" />
                        )}
                        <span>{copiedPairLink ? '已复制配对链接' : '复制配对链接'}</span>
                      </button>
                    </>
                  ) : (
                    <p className="text-[11px] leading-relaxed text-amber-700">
                      请先在上方填写你的 Cloudflare 网页版地址，才能生成手机可扫码打开的配对二维码。
                    </p>
                  )}
                </div>
              )}

              {/* Lightweight Auto-Sync Toggle */}
              <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200/70 bg-white/80 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-700">轻量自动同步</div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                    做题约 20 秒后自动上传，打开或切回页面自动检查云端新进度（无改动零写入，极省额度）。
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoSync}
                  onClick={() => void handleToggleAutoSync()}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    autoSync ? 'bg-indigo-600' : 'bg-slate-300'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
                      autoSync ? 'translate-x-[18px]' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              {syncNotice && (
                <div
                  className={`flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11px] ${
                    syncNotice.ok
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'bg-rose-50 text-rose-700'
                  }`}
                >
                  {syncNotice.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{syncNotice.text}</span>
                </div>
              )}

              <SyncGuideCard />
            </div>
          </section>

          {/* Progress Backup & Smart Merge */}
          <section className="space-y-3">
            <div className="text-xs font-semibold text-slate-800">离线进度文件（手动备份与合并）</div>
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

          {/* Version & Auto-Update */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <ArrowUpCircle className="h-3.5 w-3.5 text-indigo-600" />
                <span>版本与更新</span>
              </div>
              <div className="flex items-center gap-1.5 text-[11px]">
                <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono font-medium text-slate-600">
                  v{updateInfo?.version || CURRENT_APP_VERSION}
                </span>
                <span className="rounded-full bg-indigo-50 px-2 py-0.5 font-medium text-indigo-700">
                  {IS_STATIC_MODE
                    ? '网页 PWA'
                    : updateInfo?.runtimeMode === 'portable'
                      ? 'Windows 便携版'
                      : '源码模式'}
                </span>
              </div>
            </div>

            <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/50 p-3.5">
              {/* Check & Action Row */}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={checkingUpdate || applyingUpdate}
                  onClick={() => void handleCheckUpdate()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {checkingUpdate ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5 text-indigo-600" />
                  )}
                  <span>{checkingUpdate ? '正在检查...' : '检查更新'}</span>
                </button>

                {IS_STATIC_MODE && pwaUpdateReady && (
                  <button
                    type="button"
                    onClick={() => applyPwaUpdate()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>立即刷新生效新版</span>
                  </button>
                )}

                {!IS_STATIC_MODE && updateInfo?.canSelfUpdate && (
                  <>
                    <input
                      ref={localUpdateFileRef}
                      type="file"
                      accept=".zip,application/zip"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleApplyLocalUpdateZip(file);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      disabled={applyingUpdate}
                      onClick={() => localUpdateFileRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <Upload className="h-3.5 w-3.5 text-slate-500" />
                      <span>导入本地更新包 (.zip)</span>
                    </button>
                  </>
                )}

                <a
                  href={localUpdateResult?.releaseUrl || GITHUB_RELEASES_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-700"
                >
                  <span>GitHub 发布页</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              </div>

              {/* Update Available Card */}
              {localUpdateResult?.hasUpdate && localUpdateResult.latestVersion && (
                <div className="space-y-2.5 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-indigo-900">
                      发现新版本 v{localUpdateResult.latestVersion}
                      {localUpdateResult.updateZip?.size ? (
                        <span className="ml-1.5 font-normal text-indigo-700/80">
                          （轻量更新包约 {(localUpdateResult.updateZip.size / (1024 * 1024)).toFixed(1)} MB）
                        </span>
                      ) : null}
                    </div>
                    <span className="rounded bg-white/80 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                      通道：
                      {localUpdateResult.usedChannel === 'worker'
                        ? '云端转发'
                        : localUpdateResult.usedChannel === 'mirror'
                          ? '自定义镜像'
                          : '直连 GitHub'}
                    </span>
                  </div>

                  {localUpdateResult.notes && (
                    <pre className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded-md bg-white/80 p-2 font-sans text-[11px] leading-relaxed text-slate-600">
                      {localUpdateResult.notes}
                    </pre>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    {!IS_STATIC_MODE && updateInfo?.canSelfUpdate ? (
                      <button
                        type="button"
                        disabled={applyingUpdate}
                        onClick={() => void handleApplyOnlineUpdate()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
                      >
                        {applyingUpdate ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {applyingUpdate
                            ? '正在下载并校验更新包...'
                            : '一键更新并重启（保留题库与进度）'}
                        </span>
                      </button>
                    ) : IS_STATIC_MODE ? (
                      <button
                        type="button"
                        onClick={() => applyPwaUpdate()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>刷新获取最新版</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleCopyGitCommand()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
                      >
                        {copiedGitCmd ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        <span>{copiedGitCmd ? '已复制命令' : '复制 git pull && npm install'}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {localUpdateResult?.fallbackNotice && (
                <div className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">
                  {localUpdateResult.fallbackNotice}
                </div>
              )}

              {updateNotice && (
                <div
                  className={`flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11px] ${
                    updateNotice.ok
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'bg-rose-50 text-rose-700'
                  }`}
                >
                  {updateNotice.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{updateNotice.text}</span>
                </div>
              )}

              {/* Channel Configuration */}
              <div className="space-y-2 border-t border-slate-200/70 pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-600">更新下载通道</span>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600">
                    <input
                      type="checkbox"
                      checked={updateAutoCheck}
                      onChange={(e) => setUpdateAutoCheck(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span>启动时自动检查（每天最多 1 次）</span>
                  </label>
                </div>

                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'worker', label: '云端转发（默认）' },
                      { id: 'github', label: '直连 GitHub' },
                      { id: 'mirror', label: '自定义镜像' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setUpdateSource(item.id)}
                      className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition-colors ${
                        updateSource === item.id
                          ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                {updateSource === 'worker' && (
                  <div>
                    <input
                      type="url"
                      value={updateCustomProxyUrl}
                      onChange={(e) => setUpdateCustomProxyUrl(e.target.value)}
                      placeholder={
                        IS_STATIC_MODE
                          ? '留空默认使用当前站点转发（可填其他 Worker 地址）'
                          : '选填：自定义转发地址，留空自动复用上方云同步地址'
                      }
                      className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none"
                    />
                    <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                      优先经 Cloudflare 转发检查与下载（含边缘缓存），不可用时自动降级直连 GitHub。
                    </p>
                  </div>
                )}

                {updateSource === 'mirror' && (
                  <div>
                    <input
                      type="url"
                      value={updateCustomProxyUrl}
                      onChange={(e) => setUpdateCustomProxyUrl(e.target.value)}
                      placeholder="例如 https://gh-proxy.com/"
                      className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none"
                    />
                    <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                      将自动拼接在 GitHub Releases 下载链接前，适合自建或常用 GitHub 加速前缀。
                    </p>
                  </div>
                )}
              </div>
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
