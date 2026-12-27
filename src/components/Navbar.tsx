import { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  BookPlus,
  Check,
  ChevronDown,
  FolderPlus,
  Layers,
  LayoutGrid,
  RefreshCw,
  Settings,
  Sparkles,
} from 'lucide-react';
import type { BankSummary } from '../../shared/types';

export type NavTab = 'home' | 'practice' | 'bank';

interface NavbarProps {
  banks: BankSummary[];
  activeBankId: string | null;
  activeTab: NavTab;
  hasPracticeSession: boolean;
  aiConfigured: boolean;
  hasUpdate?: boolean;
  syncReady?: boolean;
  syncing?: boolean;
  syncSuccess?: boolean;
  syncPending?: boolean;
  autoSyncEnabled?: boolean;
  onSelectBank: (bankId: string) => void;
  onChangeTab: (tab: NavTab) => void;
  onOpenCreateBank: () => void;
  onOpenImport: () => void;
  onOpenSettings: () => void;
  onQuickSync?: () => void;
}

export function Navbar({
  banks,
  activeBankId,
  activeTab,
  hasPracticeSession,
  aiConfigured,
  hasUpdate = false,
  syncReady = false,
  syncing = false,
  syncSuccess = false,
  syncPending = false,
  autoSyncEnabled = false,
  onSelectBank,
  onChangeTab,
  onOpenCreateBank,
  onOpenImport,
  onOpenSettings,
  onQuickSync,
}: NavbarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const activeBank = banks.find((b) => b.id === activeBankId);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  const tabs: Array<{ id: NavTab; label: string; icon: typeof LayoutGrid }> = [
    { id: 'home', label: '总览', icon: LayoutGrid },
    { id: 'practice', label: hasPracticeSession ? '练习中' : '练习', icon: Sparkles },
    { id: 'bank', label: '题库', icon: BookOpen },
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-3 px-4 sm:px-6">
        {/* Left: Brand + Bank Selector */}
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={() => onChangeTab('home')}
            className="flex shrink-0 items-center gap-2 text-slate-900 transition-opacity hover:opacity-80"
          >
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-xs">
              <Layers className="h-4 w-4" />
            </div>
            <span className="hidden text-[15px] font-semibold tracking-tight sm:inline">
              QuizFlow
            </span>
          </button>

          <span className="hidden h-4 w-px bg-slate-200 sm:inline-block" />

          {/* Bank Dropdown */}
          <div className="relative min-w-0" ref={menuRef}>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              className="flex max-w-[215px] items-center gap-1.5 rounded-full border border-slate-200/90 bg-slate-50/80 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-100/80 sm:max-w-[260px] sm:py-1"
            >
              <span className="truncate">{activeBank?.title ?? '选择题库'}</span>
              {activeBank && (
                <span className="shrink-0 rounded-full bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 tabular-nums">
                  {activeBank.total}
                </span>
              )}
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            </button>

            {menuOpen && (
              <div className="absolute left-0 mt-2 w-72 overflow-hidden rounded-xl border border-slate-200/90 bg-white p-1.5 shadow-lg shadow-slate-900/5">
                <div className="max-h-64 space-y-0.5 overflow-y-auto">
                  {banks.map((b) => {
                    const selected = b.id === activeBankId;
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => {
                          onSelectBank(b.id);
                          setMenuOpen(false);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                          selected
                            ? 'bg-indigo-50/90 font-medium text-indigo-700'
                            : 'text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate">{b.title}</div>
                          <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
                            {b.total} 题 · 错题 {b.wrongCount}
                          </div>
                        </div>
                        {selected && <Check className="h-3.5 w-3.5 shrink-0 text-indigo-600" />}
                      </button>
                    );
                  })}
                </div>
                <div className="mt-1 space-y-0.5 border-t border-slate-100 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenCreateBank();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 hover:text-indigo-700"
                  >
                    <BookPlus className="h-3.5 w-3.5 text-indigo-500" />
                    <span>新建空白题库</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenImport();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-indigo-600 transition-colors hover:bg-indigo-50/70"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    <span>导入新题库</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Center: 3 Clean Tabs (Desktop & Tablet) */}
        <nav className="hidden items-center rounded-full border border-slate-200/80 bg-slate-100/70 p-0.5 sm:flex">
          {tabs.map(({ id, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onChangeTab(id)}
                className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-all ${
                  active
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Icon className={`h-3.5 w-3.5 ${active ? 'text-indigo-600' : ''}`} />
                <span>{label}</span>
                {id === 'practice' && hasPracticeSession && !active && (
                  <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Right: Quick Sync + Quick Import (mobile) + Settings (desktop) */}
        <div className="flex items-center gap-1">
          {syncReady && onQuickSync && (
            <button
              type="button"
              disabled={syncing}
              onClick={onQuickSync}
              title={
                syncing
                  ? '正在云端同步...'
                  : syncPending
                    ? '有未上传的本地进度，将自动同步（点击立即同步）'
                    : autoSyncEnabled
                      ? '一键云端同步（已开启轻量自动同步）'
                      : '一键云端同步进度'
              }
              className={`relative flex h-8 w-8 items-center justify-center rounded-full transition-colors disabled:opacity-60 ${
                syncSuccess
                  ? 'bg-emerald-50 text-emerald-600'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-indigo-600'
              }`}
            >
              {syncSuccess ? (
                <Check className="h-4 w-4" />
              ) : (
                <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin text-indigo-600' : ''}`} />
              )}
              {syncPending && !syncing && !syncSuccess && (
                <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-indigo-500 ring-2 ring-white" />
              )}
            </button>
          )}

          <button
            type="button"
            onClick={onOpenImport}
            title="导入题库"
            className="flex h-8 w-8 items-center justify-center rounded-full text-indigo-600 transition-colors hover:bg-indigo-50 sm:hidden"
          >
            <FolderPlus className="h-4.5 w-4.5" />
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            title={hasUpdate ? '发现新版本，点击查看更新' : 'AI 与复习设置'}
            className="relative hidden h-8 w-8 items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 sm:flex"
          >
            <Settings className="h-4 w-4" />
            {hasUpdate ? (
              <span
                title="发现新版本"
                className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-white"
              />
            ) : aiConfigured ? (
              <span
                title="AI API 已配置"
                className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-white"
              />
            ) : null}
          </button>
        </div>
      </div>
    </header>
  );
}

interface MobileBottomNavProps {
  activeTab: NavTab;
  hasPracticeSession: boolean;
  aiConfigured: boolean;
  hasUpdate?: boolean;
  disabled?: boolean;
  onChangeTab: (tab: NavTab) => void;
  onOpenSettings: () => void;
}

export function MobileBottomNav({
  activeTab,
  hasPracticeSession,
  aiConfigured,
  hasUpdate = false,
  disabled = false,
  onChangeTab,
  onOpenSettings,
}: MobileBottomNavProps) {
  const items: Array<{ id: NavTab; label: string; icon: typeof LayoutGrid }> = [
    { id: 'home', label: '总览', icon: LayoutGrid },
    { id: 'practice', label: hasPracticeSession ? '练习中' : '练习', icon: Sparkles },
    { id: 'bank', label: '题库', icon: BookOpen },
  ];

  return (
    <nav className="safe-bottom fixed inset-x-0 bottom-0 z-30 border-t border-slate-200/90 bg-white/95 backdrop-blur-md sm:hidden">
      <div className="grid h-14 grid-cols-4">
        {items.map(({ id, label, icon: Icon }) => {
          const active = !disabled && activeTab === id;
          return (
            <button
              key={id}
              type="button"
              disabled={disabled}
              onClick={() => onChangeTab(id)}
              className={`relative flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors disabled:opacity-35 ${
                active ? 'text-indigo-600' : 'text-slate-500 active:text-slate-900'
              }`}
            >
              <div className="relative">
                <Icon className="h-5 w-5" />
                {id === 'practice' && hasPracticeSession && !active && (
                  <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-indigo-500 ring-2 ring-white" />
                )}
              </div>
              <span>{label}</span>
            </button>
          );
        })}

        <button
          type="button"
          onClick={onOpenSettings}
          className="relative flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-slate-500 transition-colors active:text-slate-900"
        >
          <div className="relative">
            <Settings className="h-5 w-5" />
            {hasUpdate ? (
              <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-white" />
            ) : aiConfigured ? (
              <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-white" />
            ) : null}
          </div>
          <span>设置</span>
        </button>
      </div>
    </nav>
  );
}
