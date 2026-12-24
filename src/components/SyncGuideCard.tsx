import { useState } from 'react';
import { ChevronDown, HelpCircle } from 'lucide-react';

interface SyncGuideCardProps {
  defaultOpen?: boolean;
}

export function SyncGuideCard({ defaultOpen = false }: SyncGuideCardProps) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="rounded-xl border border-slate-200/80 bg-white">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50/80"
      >
        <span className="flex items-center gap-1.5">
          <HelpCircle className="h-3.5 w-3.5 text-indigo-600" />
          <span>同步原理与合并规则图解</span>
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 text-slate-400 transition-transform duration-200 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div className="space-y-3 border-t border-slate-100 px-3 pb-3.5 pt-3">
          {/* Native SVG Architecture & Auto-Sync Flow Diagram */}
          <div className="overflow-hidden rounded-lg border border-slate-100 bg-slate-50/70 p-2">
            <svg
              viewBox="0 0 520 156"
              role="img"
              aria-label="设备 A 与设备 B 通过云端中转箱双向合并进度的示意图"
              className="h-auto w-full select-none"
            >
              <defs>
                <marker
                  id="qf-arrow-indigo"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#4F46E5" />
                </marker>
                <marker
                  id="qf-arrow-emerald"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#059669" />
                </marker>
              </defs>

              {/* Left Node: Device A (PC) */}
              <rect
                x="10"
                y="24"
                width="132"
                height="96"
                rx="12"
                fill="#FFFFFF"
                stroke="#E2E8F0"
                strokeWidth="1.2"
              />
              {/* Simple Laptop Glyph */}
              <rect
                x="62"
                y="38"
                width="28"
                height="18"
                rx="2.5"
                fill="#EEF2FF"
                stroke="#4F46E5"
                strokeWidth="1.5"
              />
              <line x1="56" y1="60" x2="96" y2="60" stroke="#4F46E5" strokeWidth="1.8" strokeLinecap="round" />
              <text
                x="76"
                y="80"
                textAnchor="middle"
                fontSize="12"
                fontWeight="600"
                fill="#0F172A"
              >
                设备 A（电脑）
              </text>
              <text x="76" y="97" textAnchor="middle" fontSize="9.5" fill="#64748B">
                做题后延迟自动上传
              </text>
              <text x="76" y="110" textAnchor="middle" fontSize="9" fill="#94A3B8">
                本地独立保存进度
              </text>

              {/* Center Node: Cloud Relay */}
              <rect
                x="192"
                y="18"
                width="136"
                height="108"
                rx="14"
                fill="#EEF2FF"
                stroke="#C7D2FE"
                strokeWidth="1.4"
              />
              {/* Simple Cloud Glyph */}
              <path
                d="M248 54h25a7.5 7.5 0 0 0 1.2-14.9A10.5 10.5 0 0 0 254 35.5a8 8 0 0 0-7.6 5.6A6.5 6.5 0 0 0 248 54Z"
                fill="#FFFFFF"
                stroke="#4F46E5"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
              <text
                x="260"
                y="76"
                textAnchor="middle"
                fontSize="12.5"
                fontWeight="700"
                fill="#312E81"
              >
                云端中转箱
              </text>
              <text x="260" y="94" textAnchor="middle" fontSize="9.5" fill="#4338CA">
                Cloudflare KV
              </text>
              <text x="260" y="109" textAnchor="middle" fontSize="9" fill="#6366F1">
                按同步码加密隔离
              </text>

              {/* Right Node: Device B (Phone) */}
              <rect
                x="378"
                y="24"
                width="132"
                height="96"
                rx="12"
                fill="#FFFFFF"
                stroke="#E2E8F0"
                strokeWidth="1.2"
              />
              {/* Simple Phone Glyph */}
              <rect
                x="435"
                y="35"
                width="18"
                height="27"
                rx="3"
                fill="#ECFDF5"
                stroke="#059669"
                strokeWidth="1.5"
              />
              <circle cx="444" cy="58" r="1.2" fill="#059669" />
              <text
                x="444"
                y="80"
                textAnchor="middle"
                fontSize="12"
                fontWeight="600"
                fill="#0F172A"
              >
                设备 B（手机）
              </text>
              <text x="444" y="97" textAnchor="middle" fontSize="9.5" fill="#64748B">
                打开 / 切回自动拉取
              </text>
              <text x="444" y="110" textAnchor="middle" fontSize="9" fill="#94A3B8">
                也可随时点一键同步
              </text>

              {/* Connectors: A <-> Cloud */}
              <path
                d="M 144 58 Q 167 48 189 58"
                fill="none"
                stroke="#4F46E5"
                strokeWidth="1.5"
                markerEnd="url(#qf-arrow-indigo)"
              />
              <path
                d="M 189 84 Q 167 94 144 84"
                fill="none"
                stroke="#059669"
                strokeWidth="1.5"
                strokeDasharray="3 2.5"
                markerEnd="url(#qf-arrow-emerald)"
              />

              {/* Connectors: Cloud <-> B */}
              <path
                d="M 331 58 Q 354 48 376 58"
                fill="none"
                stroke="#059669"
                strokeWidth="1.5"
                strokeDasharray="3 2.5"
                markerEnd="url(#qf-arrow-emerald)"
              />
              <path
                d="M 376 84 Q 354 94 331 84"
                fill="none"
                stroke="#4F46E5"
                strokeWidth="1.5"
                markerEnd="url(#qf-arrow-indigo)"
              />

              {/* Legend Row */}
              <line x1="88" y1="142" x2="108" y2="142" stroke="#4F46E5" strokeWidth="1.8" />
              <text x="114" y="145.5" fontSize="9.5" fill="#475569">
                双向合并 (POST)
              </text>
              <line
                x1="264"
                y1="142"
                x2="284"
                y2="142"
                stroke="#059669"
                strokeWidth="1.8"
                strokeDasharray="3 2.5"
              />
              <text x="290" y="145.5" fontSize="9.5" fill="#475569">
                轻量检查 (GET · 零写入)
              </text>
            </svg>
          </div>

          {/* 3-Card Merge Rules */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="rounded-lg border border-indigo-100 bg-indigo-50/50 p-2.5">
              <div className="text-[11px] font-semibold text-indigo-900">异题互补</div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-600">
                两台设备分别刷不同题目，合并后全部保留，绝不整库覆盖。
              </p>
            </div>
            <div className="rounded-lg border border-emerald-100 bg-emerald-50/50 p-2.5">
              <div className="text-[11px] font-semibold text-emerald-900">同题较新优先</div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-600">
                同一道题两端都改过，自动保留最后操作时间更晚的那条记录。
              </p>
            </div>
            <div className="rounded-lg border border-sky-100 bg-sky-50/50 p-2.5">
              <div className="text-[11px] font-semibold text-sky-900">笔记与解析防丢失</div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-600">
                较新记录若缺少笔记或 AI 解析，会自动把旧记录中的内容补过来。
              </p>
            </div>
          </div>

          {/* 2 Practical Tips */}
          <div className="space-y-1.5 rounded-lg border border-amber-200/70 bg-amber-50/60 px-3 py-2 text-[11px] leading-relaxed text-amber-900/90">
            <div>
              <span className="font-semibold">题库需同源（.zip 导出）：</span>
              请用电脑「导出包」生成的 <code className="rounded bg-white/80 px-1 py-0.5 font-mono text-[10px]">.zip</code> 导入手机，保证两台设备的题库编号一致，进度才能自动对齐。
            </div>
            <div>
              <span className="font-semibold">彻底重置进度前先清云端：</span>
              本地「重置进度」不会删除云端副本；若想清零重刷，请先点击「清空云端副本」再重置本地进度。
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
