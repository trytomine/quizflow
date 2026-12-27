import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  BookPlus,
  CheckCircle2,
  FolderPlus,
  Loader2,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AppSettings,
  BankProgress,
  BankSummary,
  DrawMode,
  Question,
  QuestionBank,
  QuestionProgress,
  QuestionType,
  UpdateCheckResult,
  UpdateInfoResponse,
} from '../shared/types';
import { normalizeSyncCode, validateSyncCode } from '../shared/engine';
import {
  IS_STATIC_MODE,
  deleteBankApi,
  drawBankQuestions,
  fetchBankDetail,
  fetchBanks,
  fetchSettings,
  updateSettingsApi,
} from './api';
import { pullCloudSyncIfNewer, runCloudSync } from './sync';
import {
  CURRENT_APP_VERSION,
  checkForUpdatesApi,
  fetchUpdateInfoApi,
  waitForServerRestart,
} from './update';
import { applyPwaUpdate, onPwaUpdateReady } from './pwaUpdate';
import { MobileBottomNav, Navbar, type NavTab } from './components/Navbar';
import { HomeView } from './components/HomeView';
import { PracticeView, type PracticeSession } from './components/PracticeView';
import { BankView } from './components/BankView';
import { CreateBankModal } from './components/CreateBankModal';
import { DiagnosisModal } from './components/DiagnosisModal';
import { ImportModal } from './components/ImportModal';
import { QuestionEditorModal } from './components/QuestionEditorModal';
import { SettingsModal } from './components/SettingsModal';

const LAST_BANK_STORAGE_KEY = 'quizflow:lastBankId';

function makeSessionId(): string {
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function readSavedBankId(): string | null {
  try {
    const val = window.localStorage.getItem(LAST_BANK_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function writeSavedBankId(bankId: string | null): void {
  try {
    if (bankId) {
      window.localStorage.setItem(LAST_BANK_STORAGE_KEY, bankId);
    } else {
      window.localStorage.removeItem(LAST_BANK_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

const DEFAULT_SETTINGS: AppSettings = {
  ai: { baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini' },
  wrongBookClearStreak: 1,
  instantFeedback: true,
};

export function App() {
  const [banks, setBanks] = useState<BankSummary[]>([]);
  const [activeBankId, setActiveBankId] = useState<string | null>(null);
  const [bank, setBank] = useState<QuestionBank | null>(null);
  const [progress, setProgress] = useState<BankProgress | null>(null);
  const [summary, setSummary] = useState<BankSummary | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  const [tab, setTab] = useState<NavTab>('home');
  const [session, setSession] = useState<PracticeSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [createBankOpen, setCreateBankOpen] = useState(false);
  const [quickCreateQuestionOpen, setQuickCreateQuestionOpen] = useState(false);
  const [importLaunch, setImportLaunch] = useState<{
    open: boolean;
    mode: 'replace' | 'append';
    targetBankId: string | null;
  }>({ open: false, mode: 'replace', targetBankId: null });
  const [diagnosisOpen, setDiagnosisOpen] = useState(false);

  const [quickSyncing, setQuickSyncing] = useState(false);
  const [quickSyncSuccess, setQuickSyncSuccess] = useState(false);
  const [syncPending, setSyncPending] = useState(false);
  const [syncBanner, setSyncBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const [pendingPairCode, setPendingPairCode] = useState<string | null>(null);
  const hashPairCheckedRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const syncDirtyRef = useRef(false);
  const lastAutoPullAtRef = useRef(0);
  const pushDebounceTimerRef = useRef<number | null>(null);
  const initialAutoSyncDoneRef = useRef(false);
  const prevTabRef = useRef<NavTab>(tab);
  const settingsRef = useRef(settings);
  const tabRef = useRef(tab);
  const activeBankIdRef = useRef(activeBankId);
  const autoSyncEnabledRef = useRef(false);

  const [updateInfo, setUpdateInfo] = useState<UpdateInfoResponse | null>(null);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResult | null>(null);
  const [pwaUpdateReady, setPwaUpdateReady] = useState(false);
  const [pwaBannerDismissed, setPwaBannerDismissed] = useState(false);
  const [restartingUpdateVersion, setRestartingUpdateVersion] = useState<string | null>(null);
  const [restartTimedOut, setRestartTimedOut] = useState(false);
  const autoUpdateCheckedRef = useRef(false);

  const loadBankDetail = useCallback(async (bankId: string) => {
    const detail = await fetchBankDetail(bankId);
    setBank(detail.bank);
    setProgress(detail.progress);
    setSummary(detail.summary);
  }, []);

  const persistLastBank = useCallback((bankId: string) => {
    writeSavedBankId(bankId);
    setSettings((prev) => ({ ...prev, lastBankId: bankId }));
    void updateSettingsApi({ lastBankId: bankId }).catch(() => undefined);
  }, []);

  const refreshAll = useCallback(
    async (preferredBankId?: string) => {
      try {
        const [bankList, loadedSettings] = await Promise.all([fetchBanks(), fetchSettings()]);
        setBanks(bankList);
        setSettings(loadedSettings);

        const candidates = [
          preferredBankId,
          activeBankId,
          readSavedBankId(),
          loadedSettings.lastBankId,
        ];
        const targetId =
          candidates.find((id): id is string => Boolean(id && bankList.some((b) => b.id === id))) ??
          bankList[0]?.id ??
          null;

        setActiveBankId(targetId);
        writeSavedBankId(targetId);
        if (targetId) {
          await loadBankDetail(targetId);
        } else {
          setBank(null);
          setProgress(null);
          setSummary(null);
        }
        setError(null);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : '加载失败');
      } finally {
        setLoading(false);
      }
    },
    [activeBankId, loadBankDetail],
  );

  const showSyncToast = useCallback((ok: boolean, text: string) => {
    setSyncBanner({ ok, text });
    if (ok) {
      window.setTimeout(() => {
        setSyncBanner((curr) => (curr?.text === text ? null : curr));
      }, 6000);
    }
  }, []);

  const refreshDataSilently = useCallback(async () => {
    try {
      const bankList = await fetchBanks();
      setBanks(bankList);
      const currentBankId = activeBankIdRef.current;
      if (currentBankId && bankList.some((b) => b.id === currentBankId)) {
        const detail = await fetchBankDetail(currentBankId);
        setProgress(detail.progress);
        setSummary(detail.summary);
      }
    } catch {
      // Silent background refresh: ignore transient errors
    }
  }, []);

  const executeCloudSync = useCallback(
    async (code: string, serverUrl?: string, fromQr = false) => {
      if (syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      initialAutoSyncDoneRef.current = true;
      if (pushDebounceTimerRef.current !== null) {
        window.clearTimeout(pushDebounceTimerRef.current);
        pushDebounceTimerRef.current = null;
      }
      setQuickSyncing(true);
      setQuickSyncSuccess(false);
      try {
        const result = await runCloudSync({ code, serverUrl });
        syncDirtyRef.current = false;
        setSyncPending(false);
        lastAutoPullAtRef.current = Date.now();
        setSettings(result.settings);
        setQuickSyncSuccess(true);
        window.setTimeout(() => setQuickSyncSuccess(false), 2200);
        await refreshAll();
        showSyncToast(
          true,
          `${fromQr ? '已通过配对二维码完成同步' : '云端同步完成'}（共 ${result.cloudStats.totalBanks} 个题库，本地新增 ${result.localMerge.addedCount} 题、更新 ${result.localMerge.updatedCount} 题）。`,
        );
      } catch (err: unknown) {
        showSyncToast(false, err instanceof Error ? err.message : '云端同步失败，请稍后重试。');
      } finally {
        syncInFlightRef.current = false;
        setQuickSyncing(false);
      }
    },
    [refreshAll, showSyncToast],
  );

  const runAutoSync = useCallback(
    async (
      reason:
        | 'init'
        | 'focus'
        | 'online'
        | 'dirty_debounce'
        | 'leave_practice'
        | 'hide'
        | 'poll',
    ) => {
      if (!autoSyncEnabledRef.current || syncInFlightRef.current) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

      const sync = settingsRef.current.sync;
      if (!sync?.code?.trim()) return;
      try {
        validateSyncCode(sync.code);
      } catch {
        return;
      }

      if (!syncDirtyRef.current) {
        const now = Date.now();
        if (reason === 'focus' && now - lastAutoPullAtRef.current < 30_000) return;
        if (reason === 'poll' && now - lastAutoPullAtRef.current < 85_000) return;
      }

      syncInFlightRef.current = true;
      setQuickSyncing(true);
      try {
        if (syncDirtyRef.current) {
          if (pushDebounceTimerRef.current !== null) {
            window.clearTimeout(pushDebounceTimerRef.current);
            pushDebounceTimerRef.current = null;
          }
          syncDirtyRef.current = false;
          setSyncPending(false);

          try {
            const res = await runCloudSync({
              code: sync.code,
              serverUrl: sync.serverUrl,
            });
            setSettings(res.settings);
            lastAutoPullAtRef.current = Date.now();
            if (res.localMerge.addedCount > 0 || res.localMerge.updatedCount > 0) {
              await refreshDataSilently();
            }
            setQuickSyncSuccess(true);
            window.setTimeout(() => setQuickSyncSuccess(false), 1800);
          } catch {
            // Restore dirty flag silently for retry on next event
            syncDirtyRef.current = true;
            setSyncPending(true);
          }
        } else {
          const res = await pullCloudSyncIfNewer({
            code: sync.code,
            serverUrl: sync.serverUrl,
            lastSyncedAt: sync.lastSyncedAt,
          });
          lastAutoPullAtRef.current = Date.now();
          if (res.settings) {
            setSettings(res.settings);
          }
          if (res.updated && res.localMerge) {
            await refreshDataSilently();
            setQuickSyncSuccess(true);
            window.setTimeout(() => setQuickSyncSuccess(false), 1800);
            if (tabRef.current !== 'practice') {
              showSyncToast(
                true,
                `已从云端自动同步新进度（新增 ${res.localMerge.addedCount} 题、更新 ${res.localMerge.updatedCount} 题）。`,
              );
            }
          }
        }
      } catch {
        // Silent background check: ignore transient/offline errors
      } finally {
        syncInFlightRef.current = false;
        setQuickSyncing(false);
      }
    },
    [refreshDataSilently, showSyncToast],
  );

  useEffect(() => {
    void (async () => {
      await refreshAll();
      if (hashPairCheckedRef.current) return;
      hashPairCheckedRef.current = true;

      const rawHash = window.location.hash;
      const match = rawHash.match(/^#sync=([^&]+)/);
      if (!match) return;

      window.history.replaceState(null, '', window.location.pathname + window.location.search);

      let incomingCode: string;
      try {
        incomingCode = validateSyncCode(decodeURIComponent(match[1]));
      } catch (err: unknown) {
        showSyncToast(false, err instanceof Error ? err.message : '二维码中的同步码格式无效。');
        return;
      }

      const loaded = await fetchSettings().catch(() => DEFAULT_SETTINGS);
      const existingCode = loaded.sync?.code?.trim()
        ? normalizeSyncCode(loaded.sync.code)
        : '';

      if (!existingCode || existingCode === incomingCode) {
        await executeCloudSync(incomingCode, loaded.sync?.serverUrl, true);
      } else {
        setPendingPairCode(incomingCode);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleSelectBank(bankId: string) {
    setActiveBankId(bankId);
    persistLastBank(bankId);
    setSession(null);
    setTab('home');
    await loadBankDetail(bankId);
  }

  async function handleStartPractice(opts: {
    mode: DrawMode;
    count?: number;
    tags?: string[];
    types?: QuestionType[];
  }) {
    if (!activeBankId) return;
    const questions = await drawBankQuestions(activeBankId, opts);
    if (questions.length === 0) return;

    const labelParts: string[] = [];
    if (opts.tags && opts.tags.length > 0) labelParts.push(opts.tags.join(' / '));
    if (opts.types && opts.types.length > 0) {
      const typeMap: Record<QuestionType, string> = {
        single_choice: '单选',
        multiple_choice: '多选',
        true_false: '判断',
        fill_blank: '填空',
        short_answer: '简答',
      };
      labelParts.push(opts.types.map((t) => typeMap[t]).join('/'));
    }
    const modeMap: Record<DrawMode, string> = {
      random: '随机练习',
      wrong: '错题专项',
      marked: '标记巩固',
      unseen: '未做优先',
      sequential: '顺序练习',
    };
    labelParts.push(modeMap[opts.mode]);

    setSession({
      id: makeSessionId(),
      mode: opts.mode,
      label: labelParts.join(' · '),
      questions,
    });
    setTab('practice');
  }

  function handleBankReplaced(updatedBank: QuestionBank, updatedSummary: BankSummary) {
    setBank(updatedBank);
    setSummary(updatedSummary);
    setBanks((prev) => prev.map((b) => (b.id === updatedSummary.id ? updatedSummary : b)));
    setSession((prev) => {
      if (!prev) return prev;
      const byId = new Map(updatedBank.questions.map((q) => [q.id, q]));
      return {
        ...prev,
        questions: prev.questions.map((q) => byId.get(q.id) ?? q),
      };
    });
  }

  function handleBankCreated(createdBank: QuestionBank, createdSummary: BankSummary) {
    setBanks((prev) =>
      [...prev.filter((b) => b.id !== createdSummary.id), createdSummary].sort((a, b) =>
        a.title.localeCompare(b.title, 'zh-CN'),
      ),
    );
    setActiveBankId(createdBank.id);
    persistLastBank(createdBank.id);
    setBank(createdBank);
    setSummary(createdSummary);
    setProgress({
      bankId: createdBank.id,
      updatedAt: createdBank.updatedAt,
      records: {},
    });
    setSession(null);
    setTab('bank');
  }

  function handleQuestionCreated(created: Question, updatedSummary: BankSummary) {
    setBank((prev) =>
      prev
        ? {
            ...prev,
            updatedAt: updatedSummary.updatedAt,
            questions: prev.questions.some((q) => q.id === created.id)
              ? prev.questions.map((q) => (q.id === created.id ? created : q))
              : [...prev.questions, created],
          }
        : prev,
    );
    setSummary(updatedSummary);
    setBanks((prev) => prev.map((b) => (b.id === updatedSummary.id ? updatedSummary : b)));
  }

  function handleQuestionUpdated(updated: Question, updatedSummary: BankSummary) {
    setBank((prev) =>
      prev
        ? {
            ...prev,
            questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
          }
        : prev,
    );
    setSession((prev) =>
      prev
        ? {
            ...prev,
            questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
          }
        : prev,
    );
    setSummary(updatedSummary);
    setBanks((prev) => prev.map((b) => (b.id === updatedSummary.id ? updatedSummary : b)));
  }

  function handleQuestionDeleted(questionId: string, updatedSummary: BankSummary) {
    setBank((prev) =>
      prev
        ? {
            ...prev,
            questions: prev.questions.filter((q) => q.id !== questionId),
          }
        : prev,
    );
    setProgress((prev) => {
      if (!prev) return prev;
      const nextRecords = { ...prev.records };
      delete nextRecords[questionId];
      return { ...prev, records: nextRecords };
    });
    setSession((prev) => {
      if (!prev) return prev;
      const remaining = prev.questions.filter((q) => q.id !== questionId);
      if (remaining.length === 0) {
        setTab('home');
        return null;
      }
      return { ...prev, questions: remaining };
    });
    setSummary(updatedSummary);
    setBanks((prev) => prev.map((b) => (b.id === updatedSummary.id ? updatedSummary : b)));
  }

  async function handleDeleteBank(bankId: string) {
    await deleteBankApi(bankId);
    setSession(null);
    setTab('home');
    if (readSavedBankId() === bankId) {
      writeSavedBankId(null);
    }
    const [bankList, loadedSettings] = await Promise.all([fetchBanks(), fetchSettings()]);
    setBanks(bankList);
    setSettings(loadedSettings);
    const nextId = bankList[0]?.id ?? null;
    setActiveBankId(nextId);
    writeSavedBankId(nextId);
    if (nextId) {
      persistLastBank(nextId);
      await loadBankDetail(nextId);
    } else {
      setBank(null);
      setProgress(null);
      setSummary(null);
    }
  }

  function handleProgressChange(questionId: string, updated: QuestionProgress) {
    setProgress((prev) =>
      prev
        ? {
            ...prev,
            records: { ...prev.records, [questionId]: updated },
          }
        : prev,
    );
    if (autoSyncEnabledRef.current) {
      syncDirtyRef.current = true;
      setSyncPending(true);
      if (pushDebounceTimerRef.current !== null) {
        window.clearTimeout(pushDebounceTimerRef.current);
      }
      pushDebounceTimerRef.current = window.setTimeout(() => {
        pushDebounceTimerRef.current = null;
        void runAutoSync('dirty_debounce');
      }, 20_000);
    }
    // Refresh summary counters asynchronously without interrupting practice
    if (activeBankId) {
      void fetchBankDetail(activeBankId).then((detail) => {
        setSummary(detail.summary);
        setBanks((prev) =>
          prev.map((b) => (b.id === detail.summary.id ? detail.summary : b)),
        );
      });
    }
  }

  function handleChangeTab(next: NavTab) {
    if (next === 'practice' && !session && activeBankId) {
      void handleStartPractice({ mode: 'random', count: 20 });
      return;
    }
    setTab(next);
  }

  const aiConfigured = Boolean(settings.ai.apiKey.trim());
  const syncReady = Boolean(
    settings.sync?.code?.trim() && (IS_STATIC_MODE || settings.sync?.serverUrl?.trim()),
  );
  const autoSyncEnabled = syncReady && (settings.sync?.autoSync ?? true);

  settingsRef.current = settings;
  tabRef.current = tab;
  activeBankIdRef.current = activeBankId;
  autoSyncEnabledRef.current = autoSyncEnabled;

  useEffect(() => {
    if (loading || !autoSyncEnabled || initialAutoSyncDoneRef.current) return;
    initialAutoSyncDoneRef.current = true;
    void runAutoSync('init');
  }, [loading, autoSyncEnabled, runAutoSync]);

  useEffect(() => {
    if (!autoSyncEnabled) return;

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void runAutoSync('focus');
      } else if (document.visibilityState === 'hidden' && syncDirtyRef.current) {
        void runAutoSync('hide');
      }
    };
    const handleFocus = () => {
      void runAutoSync('focus');
    };
    const handleOnline = () => {
      void runAutoSync('online');
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
    };
  }, [autoSyncEnabled, runAutoSync]);

  useEffect(() => {
    if (prevTabRef.current === 'practice' && tab !== 'practice' && syncDirtyRef.current) {
      void runAutoSync('leave_practice');
    }
    prevTabRef.current = tab;
  }, [tab, runAutoSync]);

  useEffect(() => {
    if (!autoSyncEnabled) return;
    const timer = window.setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        tabRef.current !== 'practice' &&
        !syncDirtyRef.current
      ) {
        void runAutoSync('poll');
      }
    }, 90_000);
    return () => window.clearInterval(timer);
  }, [autoSyncEnabled, runAutoSync]);

  useEffect(() => {
    return () => {
      if (pushDebounceTimerRef.current !== null) {
        window.clearTimeout(pushDebounceTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!IS_STATIC_MODE) return;
    return onPwaUpdateReady(() => {
      setPwaUpdateReady(true);
      setPwaBannerDismissed(false);
    });
  }, []);

  useEffect(() => {
    void fetchUpdateInfoApi()
      .then((info) => setUpdateInfo(info))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (loading || autoUpdateCheckedRef.current) return;
    autoUpdateCheckedRef.current = true;

    const upd = settings.update;
    if (upd?.autoCheck === false) return;
    const lastTs = upd?.lastCheckedAt ? Date.parse(upd.lastCheckedAt) : 0;
    const DAY_MS = 24 * 60 * 60 * 1000;
    if (Number.isFinite(lastTs) && lastTs > 0 && Date.now() - lastTs < DAY_MS) {
      return;
    }

    void checkForUpdatesApi({
      source: upd?.source,
      customProxyUrl: upd?.customProxyUrl,
    })
      .then((res) => {
        setUpdateCheck(res);
      })
      .catch(() => {
        // Silent background check: ignore offline/network errors
      });
  }, [loading, settings.update]);

  const handleUpdateRestarting = useCallback((targetVersion: string) => {
    setRestartingUpdateVersion(targetVersion || '新版本');
    setRestartTimedOut(false);
    void waitForServerRestart(targetVersion || undefined).then((res) => {
      if (res.ok) {
        window.location.reload();
      } else {
        setRestartTimedOut(true);
      }
    });
  }, []);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F7F8FA]">
        <Loader2 className="h-5 w-5 animate-spin text-indigo-600" />
      </div>
    );
  }

  async function handleIgnoreUpdateVersion(version: string) {
    try {
      const updated = await updateSettingsApi({
        update: {
          autoCheck: settings.update?.autoCheck ?? true,
          source: settings.update?.source ?? 'worker',
          customProxyUrl: settings.update?.customProxyUrl ?? '',
          ...(settings.update?.lastCheckedAt ? { lastCheckedAt: settings.update.lastCheckedAt } : {}),
          ignoredVersion: version,
        },
      });
      setSettings(updated);
    } catch {
      setSettings((prev) => ({
        ...prev,
        update: {
          autoCheck: prev.update?.autoCheck ?? true,
          source: prev.update?.source ?? 'worker',
          customProxyUrl: prev.update?.customProxyUrl ?? '',
          ...prev.update,
          ignoredVersion: version,
        },
      }));
    }
  }

  const hasUnignoredReleaseUpdate = Boolean(
    updateCheck?.hasUpdate &&
      updateCheck.latestVersion &&
      updateCheck.latestVersion !== settings.update?.ignoredVersion,
  );
  const hasAnyUpdate = hasUnignoredReleaseUpdate || pwaUpdateReady;

  return (
    <div className="min-h-screen bg-[#F7F8FA]">
      <Navbar
        banks={banks}
        activeBankId={activeBankId}
        activeTab={tab}
        hasPracticeSession={Boolean(session)}
        aiConfigured={aiConfigured}
        hasUpdate={hasAnyUpdate}
        syncReady={syncReady}
        syncing={quickSyncing}
        syncSuccess={quickSyncSuccess}
        syncPending={syncPending}
        autoSyncEnabled={autoSyncEnabled}
        onSelectBank={handleSelectBank}
        onChangeTab={handleChangeTab}
        onOpenCreateBank={() => setCreateBankOpen(true)}
        onOpenImport={() =>
          setImportLaunch({ open: true, mode: 'replace', targetBankId: activeBankId })
        }
        onOpenSettings={() => setSettingsOpen(true)}
        onQuickSync={() => {
          if (!settings.sync?.code) return;
          void executeCloudSync(settings.sync.code, settings.sync.serverUrl, false);
        }}
      />

      {pendingPairCode && (
        <div className="mx-auto mt-3 max-w-5xl px-4 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
            <div className="min-w-0">
              检测到新的配对同步码{' '}
              <code className="rounded bg-white/80 px-1.5 py-0.5 font-mono text-[11px]">
                {pendingPairCode}
              </code>
              （当前已绑定{' '}
              <code className="rounded bg-white/80 px-1.5 py-0.5 font-mono text-[11px]">
                {settings.sync?.code}
              </code>
              ），是否替换为新同步码并同步？
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setPendingPairCode(null)}
                className="rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
              >
                忽略
              </button>
              <button
                type="button"
                disabled={quickSyncing}
                onClick={() => {
                  const codeToApply = pendingPairCode;
                  setPendingPairCode(null);
                  void executeCloudSync(codeToApply, settings.sync?.serverUrl, true);
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${quickSyncing ? 'animate-spin' : ''}`} />
                <span>替换并同步</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {syncBanner && (
        <div className="mx-auto mt-3 max-w-5xl px-4 sm:px-6">
          <div
            className={`flex items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs ${
              syncBanner.ok
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-700'
            }`}
          >
            <div className="flex items-center gap-2">
              {syncBanner.ok ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
              ) : (
                <XCircle className="h-4 w-4 shrink-0 text-rose-600" />
              )}
              <span>{syncBanner.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setSyncBanner(null)}
              className="rounded-md p-0.5 opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {tab !== 'practice' && pwaUpdateReady && !pwaBannerDismissed && (
        <div className="mx-auto mt-3 max-w-5xl px-4 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/90 px-4 py-2.5 text-xs text-indigo-900">
            <div className="flex items-center gap-2">
              <ArrowUpCircle className="h-4 w-4 shrink-0 text-indigo-600" />
              <span>新版网页已就绪，点击刷新即可生效（本地题库与进度不受影响）。</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setPwaBannerDismissed(true)}
                className="rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
              >
                稍后
              </button>
              <button
                type="button"
                onClick={() => applyPwaUpdate()}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700"
              >
                <RefreshCw className="h-3 w-3" />
                <span>立即刷新</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {tab !== 'practice' && hasUnignoredReleaseUpdate && updateCheck?.latestVersion && !pwaUpdateReady && (
        <div className="mx-auto mt-3 max-w-5xl px-4 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200/80 bg-indigo-50/70 px-4 py-2.5 text-xs text-indigo-900">
            <div className="flex items-center gap-2">
              <ArrowUpCircle className="h-4 w-4 shrink-0 text-indigo-600" />
              <span>
                发现 QuizFlow 新版本{' '}
                <strong className="font-semibold">v{updateCheck.latestVersion}</strong>
                （当前 v{updateInfo?.version || CURRENT_APP_VERSION}）
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => void handleIgnoreUpdateVersion(updateCheck.latestVersion!)}
                className="rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
              >
                暂不提醒
              </button>
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700"
              >
                <span>查看并更新</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="mx-auto mt-4 max-w-5xl px-4 sm:px-6">
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
            {error}
          </div>
        </div>
      )}

      {!bank || !progress || !summary ? (
        <div className="mx-auto flex max-w-md flex-col items-center px-4 py-20 pb-28 text-center sm:py-24">
          <p className="text-base font-semibold text-slate-800">还没有题库</p>
          {IS_STATIC_MODE && (
            <p className="mt-2 text-xs leading-relaxed text-slate-500">
              在电脑版 QuizFlow 的「题库」页点击「导出包」生成 <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px]">.zip</code>，传到手机后导入即可离线刷题（含全部配图与公式）。
            </p>
          )}
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => setImportLaunch({ open: true, mode: 'replace', targetBankId: null })}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-3 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
            >
              <FolderPlus className="h-4 w-4" />
              <span>{IS_STATIC_MODE ? '导入 .zip 题库包' : '导入第一个题库'}</span>
            </button>
            <button
              type="button"
              onClick={() => setCreateBankOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs font-medium text-slate-700 shadow-2xs hover:bg-slate-50"
            >
              <BookPlus className="h-4 w-4 text-indigo-600" />
              <span>新建空白题库</span>
            </button>
          </div>
        </div>
      ) : (
        <main className="pb-24 sm:pb-16">
          {tab === 'home' && (
            <HomeView
              summary={summary}
              onStartPractice={handleStartPractice}
              onOpenDiagnosis={() => setDiagnosisOpen(true)}
              onOpenCreateQuestion={() => setQuickCreateQuestionOpen(true)}
              onOpenImport={() =>
                setImportLaunch({ open: true, mode: 'append', targetBankId: bank.id })
              }
            />
          )}

          {tab === 'practice' && session && (
            <PracticeView
              bankId={bank.id}
              session={session}
              progress={progress}
              defaultInstantFeedback={settings.instantFeedback}
              aiConfigured={aiConfigured}
              onProgressChange={handleProgressChange}
              onQuestionUpdated={handleQuestionUpdated}
              onQuestionDeleted={handleQuestionDeleted}
              onExit={() => setTab('home')}
              onRestartWrong={(wrongQuestions: Question[]) => {
                setSession({
                  id: makeSessionId(),
                  mode: 'wrong',
                  label: '本轮错题重刷',
                  questions: wrongQuestions,
                });
              }}
              onNewRandom={() => void handleStartPractice({ mode: 'random', count: 20 })}
              onOpenDiagnosis={() => setDiagnosisOpen(true)}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          )}

          {tab === 'bank' && (
            <BankView
              bank={bank}
              progress={progress}
              summary={summary}
              aiConfigured={aiConfigured}
              onProgressChange={handleProgressChange}
              onQuestionCreated={handleQuestionCreated}
              onQuestionUpdated={handleQuestionUpdated}
              onBankReplaced={handleBankReplaced}
              onQuestionDeleted={handleQuestionDeleted}
              onDeleteBank={handleDeleteBank}
              onOpenDiagnosis={() => setDiagnosisOpen(true)}
              onOpenImport={() =>
                setImportLaunch({ open: true, mode: 'append', targetBankId: bank.id })
              }
              onOpenSettings={() => setSettingsOpen(true)}
            />
          )}
        </main>
      )}

      <MobileBottomNav
        activeTab={tab}
        hasPracticeSession={Boolean(session)}
        aiConfigured={aiConfigured}
        hasUpdate={hasAnyUpdate}
        disabled={!bank}
        onChangeTab={handleChangeTab}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* Modals */}
      <SettingsModal
        open={settingsOpen}
        settings={settings}
        activeBankId={activeBankId}
        activeBankTitle={summary?.title}
        updateInfo={updateInfo}
        updateCheck={updateCheck}
        pwaUpdateReady={pwaUpdateReady}
        onClose={() => setSettingsOpen(false)}
        onSaved={(updated) => setSettings(updated)}
        onProgressReset={() => {
          setSession(null);
          if (activeBankId) void refreshAll(activeBankId);
        }}
        onProgressMerged={() => {
          setSession(null);
          void refreshAll(activeBankId ?? undefined);
        }}
        onDeleteBank={handleDeleteBank}
        onUpdateChecked={(res) => setUpdateCheck(res)}
        onUpdateRestarting={handleUpdateRestarting}
      />

      {restartingUpdateVersion && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
          <div className="w-full max-w-sm rounded-2xl bg-white p-6 text-center shadow-2xl">
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-indigo-50 text-indigo-600">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>
            <h3 className="mt-4 text-sm font-semibold text-slate-900">
              正在更新至 v{restartingUpdateVersion} 并重启服务
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-500">
              本地题库、错题本与刷题进度已完整保留，通常只需 3–5 秒即可自动刷新进入新版本。
            </p>
            {restartTimedOut && (
              <div className="mt-4 space-y-2 rounded-xl bg-amber-50 p-3 text-[11px] text-amber-800">
                <p>等待重启超时。请检查黑窗口是否已重新启动，然后手动刷新页面。</p>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>立即刷新页面</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <CreateBankModal
        open={createBankOpen}
        onClose={() => setCreateBankOpen(false)}
        onCreated={handleBankCreated}
      />

      {bank && (
        <QuestionEditorModal
          open={quickCreateQuestionOpen}
          mode="create"
          bankId={bank.id}
          onClose={() => setQuickCreateQuestionOpen(false)}
          onSaved={(created, updatedSummary, opts) => {
            handleQuestionCreated(created, updatedSummary);
            if (!opts?.keepOpen) {
              setQuickCreateQuestionOpen(false);
            }
          }}
        />
      )}

      <ImportModal
        open={importLaunch.open}
        initialMode={importLaunch.mode}
        initialTargetBankId={importLaunch.targetBankId}
        existingBanks={banks}
        aiConfigured={aiConfigured}
        onClose={() => setImportLaunch((prev) => ({ ...prev, open: false }))}
        onImported={(imported, mode) => {
          setSession(null);
          if (!(mode === 'append' && imported.id === activeBankId)) {
            setTab('home');
          }
          persistLastBank(imported.id);
          void refreshAll(imported.id);
        }}
      />

      {summary && (
        <DiagnosisModal
          open={diagnosisOpen}
          bankId={summary.id}
          bankTitle={summary.title}
          chapters={summary.chapters}
          totalWrong={summary.wrongCount}
          aiConfigured={aiConfigured}
          onClose={() => setDiagnosisOpen(false)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}
    </div>
  );
}
