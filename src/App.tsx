import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, FolderPlus, Loader2, RefreshCw, X, XCircle } from 'lucide-react';
import type {
  AppSettings,
  BankProgress,
  BankSummary,
  DrawMode,
  Question,
  QuestionBank,
  QuestionProgress,
  QuestionType,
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
import { runCloudSync } from './sync';
import { MobileBottomNav, Navbar, type NavTab } from './components/Navbar';
import { HomeView } from './components/HomeView';
import { PracticeView, type PracticeSession } from './components/PracticeView';
import { BankView } from './components/BankView';
import { DiagnosisModal } from './components/DiagnosisModal';
import { ImportModal } from './components/ImportModal';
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
  const [importLaunch, setImportLaunch] = useState<{
    open: boolean;
    mode: 'replace' | 'append';
    targetBankId: string | null;
  }>({ open: false, mode: 'replace', targetBankId: null });
  const [diagnosisOpen, setDiagnosisOpen] = useState(false);

  const [quickSyncing, setQuickSyncing] = useState(false);
  const [quickSyncSuccess, setQuickSyncSuccess] = useState(false);
  const [syncBanner, setSyncBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const [pendingPairCode, setPendingPairCode] = useState<string | null>(null);
  const hashPairCheckedRef = useRef(false);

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

  const executeCloudSync = useCallback(
    async (code: string, serverUrl?: string, fromQr = false) => {
      setQuickSyncing(true);
      setQuickSyncSuccess(false);
      try {
        const result = await runCloudSync({ code, serverUrl });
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
        setQuickSyncing(false);
      }
    },
    [refreshAll, showSyncToast],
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

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F7F8FA]">
        <Loader2 className="h-5 w-5 animate-spin text-indigo-600" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F7F8FA]">
      <Navbar
        banks={banks}
        activeBankId={activeBankId}
        activeTab={tab}
        hasPracticeSession={Boolean(session)}
        aiConfigured={aiConfigured}
        syncReady={syncReady}
        syncing={quickSyncing}
        syncSuccess={quickSyncSuccess}
        onSelectBank={handleSelectBank}
        onChangeTab={handleChangeTab}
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
          <button
            type="button"
            onClick={() => setImportLaunch({ open: true, mode: 'replace', targetBankId: null })}
            className="mt-5 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-3 text-xs font-medium text-white shadow-xs hover:bg-indigo-700"
          >
            <FolderPlus className="h-4 w-4" />
            <span>{IS_STATIC_MODE ? '导入 .zip 题库包' : '导入第一个题库'}</span>
          </button>
        </div>
      ) : (
        <main className="pb-24 sm:pb-16">
          {tab === 'home' && (
            <HomeView
              summary={summary}
              onStartPractice={handleStartPractice}
              onOpenDiagnosis={() => setDiagnosisOpen(true)}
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
      />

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
