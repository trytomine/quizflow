import { useCallback, useEffect, useState } from 'react';
import { FolderPlus, Loader2 } from 'lucide-react';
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
import {
  IS_STATIC_MODE,
  deleteBankApi,
  drawBankQuestions,
  fetchBankDetail,
  fetchBanks,
  fetchSettings,
  updateSettingsApi,
} from './api';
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

  useEffect(() => {
    void refreshAll();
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
        onSelectBank={handleSelectBank}
        onChangeTab={handleChangeTab}
        onOpenImport={() =>
          setImportLaunch({ open: true, mode: 'replace', targetBankId: activeBankId })
        }
        onOpenSettings={() => setSettingsOpen(true)}
      />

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
