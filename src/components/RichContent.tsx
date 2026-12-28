import { useEffect, useState } from 'react';
import katex from 'katex';
import { AlertTriangle, ImageIcon, X, ZoomIn } from 'lucide-react';

const TOKEN_RE = /\[\[IMG:([^\]]+)\]\]/g;

export function extractImageTokens(text: string): string[] {
  const tokens: string[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(text)) !== null) {
    tokens.push(m[1].trim());
  }
  return tokens;
}

export function stripImageTokens(text: string): string {
  return text.replace(TOKEN_RE, ' [图] ').replace(/\s+/g, ' ').trim();
}

export function containsMathSyntax(text: string): boolean {
  return /\$[^$\n]+\$|\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]/.test(text);
}

interface RichContentProps {
  text: string;
  imageUrlResolver?: (imgId: string) => string;
  className?: string;
  compact?: boolean;
  inline?: boolean;
  onTodoClick?: (token: string) => void;
}

type Segment =
  | { kind: 'text'; value: string }
  | { kind: 'todo'; raw: string; hint: string }
  | { kind: 'image'; id: string };

type MathPart =
  | { kind: 'plain'; value: string }
  | { kind: 'math'; expr: string; display: boolean };

function parseSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = TOKEN_RE.exec(text)) !== null) {
    if (m.index > lastIndex) {
      segments.push({ kind: 'text', value: text.slice(lastIndex, m.index) });
    }
    const token = m[1].trim();
    const upper = token.toUpperCase();
    if (upper.startsWith('TODO')) {
      const hint = token.replace(/^TODO[:：\s-]*/i, '').trim();
      segments.push({ kind: 'todo', raw: token, hint });
    } else if (upper.startsWith('CROP')) {
      const hint = token.replace(/^CROP[:：\s-]*/i, '').trim();
      segments.push({ kind: 'todo', raw: token, hint: hint ? `坐标补图 · ${hint}` : '坐标补图' });
    } else {
      segments.push({ kind: 'image', id: token });
    }
    lastIndex = m.index + m[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ kind: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

/**
 * Split plain text into prose + math expressions supporting:
 * - Display math: $$...$$ and \[...\]
 * - Inline math:  $...$ (avoiding escaped \$ and bare currency like $100) and \(...\)
 */
function parseMathParts(text: string): MathPart[] {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) {
    return [{ kind: 'plain', value: text }];
  }

  const parts: MathPart[] = [];
  let buf = '';
  let i = 0;

  const flushBuf = () => {
    if (buf) {
      parts.push({ kind: 'plain', value: buf });
      buf = '';
    }
  };

  while (i < text.length) {
    // Escaped dollar \$
    if (text[i] === '\\' && text[i + 1] === '$') {
      buf += '$';
      i += 2;
      continue;
    }

    // Display math: \[ ... \]
    if (text[i] === '\\' && text[i + 1] === '[') {
      const closeIdx = text.indexOf('\\]', i + 2);
      if (closeIdx > i + 2) {
        flushBuf();
        parts.push({ kind: 'math', expr: text.slice(i + 2, closeIdx).trim(), display: true });
        i = closeIdx + 2;
        continue;
      }
    }

    // Inline math: \( ... \)
    if (text[i] === '\\' && text[i + 1] === '(') {
      const closeIdx = text.indexOf('\\)', i + 2);
      if (closeIdx > i + 2) {
        flushBuf();
        parts.push({ kind: 'math', expr: text.slice(i + 2, closeIdx).trim(), display: false });
        i = closeIdx + 2;
        continue;
      }
    }

    // Display math: $$ ... $$
    if (text[i] === '$' && text[i + 1] === '$') {
      const closeIdx = text.indexOf('$$', i + 2);
      if (closeIdx > i + 2) {
        flushBuf();
        parts.push({ kind: 'math', expr: text.slice(i + 2, closeIdx).trim(), display: true });
        i = closeIdx + 2;
        continue;
      }
    }

    // Inline math: $ ... $
    if (text[i] === '$') {
      let j = i + 1;
      let found = -1;
      while (j < text.length) {
        if (text[j] === '\\' && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (text[j] === '\n') {
          break;
        }
        if (text[j] === '$') {
          found = j;
          break;
        }
        j += 1;
      }
      if (found > i + 1) {
        const inner = text.slice(i + 1, found);
        // Guard against bare currency spans like "$100 to $200" where inner starts/ends with spaces
        const looksLikeMath =
          inner.trim().length > 0 &&
          !(inner.startsWith(' ') && inner.endsWith(' ')) &&
          !(inner.length > 0 && /^\d[\d,.\s]*$/.test(inner) && text[found + 1] === ' ');
        if (looksLikeMath) {
          flushBuf();
          parts.push({ kind: 'math', expr: inner.trim(), display: false });
          i = found + 1;
          continue;
        }
      }
    }

    buf += text[i];
    i += 1;
  }

  flushBuf();
  return parts;
}

function renderMathText(text: string, inlineMode = false) {
  const parts = parseMathParts(text);
  if (parts.length === 1 && parts[0].kind === 'plain') {
    return parts[0].value;
  }

  return parts.map((part, idx) => {
    if (part.kind === 'plain') {
      return <span key={idx}>{part.value}</span>;
    }
    const useDisplay = part.display && !inlineMode;
    try {
      const html = katex.renderToString(part.expr, {
        displayMode: useDisplay,
        throwOnError: false,
        strict: 'ignore',
      });
      if (useDisplay) {
        return (
          <span
            key={idx}
            className="block my-1 overflow-x-auto"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      }
      return (
        <span
          key={idx}
          className="inline-block align-middle"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      );
    } catch {
      return <span key={idx}>{part.display ? `$$${part.expr}$$` : `$${part.expr}$`}</span>;
    }
  });
}

export function RichContent({
  text,
  imageUrlResolver,
  className = '',
  compact = false,
  inline = false,
  onTodoClick,
}: RichContentProps) {
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [brokenIds, setBrokenIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!lightboxUrl) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxUrl(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxUrl]);

  if (inline) {
    const clean = stripImageTokens(text);
    return <span className={className}>{renderMathText(clean, true)}</span>;
  }

  const segments = parseSegments(text);
  const hasImages = segments.some((s) => s.kind !== 'text');

  if (!hasImages) {
    return <span className={`whitespace-pre-wrap ${className}`}>{renderMathText(text, false)}</span>;
  }

  return (
    <>
      <div className={`space-y-2 ${className}`}>
        {segments.map((seg, idx) => {
          if (seg.kind === 'text') {
            const trimmed = seg.value;
            if (!trimmed.trim()) return null;
            return (
              <span key={idx} className="block whitespace-pre-wrap">
                {renderMathText(trimmed.replace(/^\n+|\n+$/g, ''), false)}
              </span>
            );
          }

          if (seg.kind === 'todo') {
            return (
              <button
                key={idx}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onTodoClick?.(seg.raw);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-amber-300 bg-amber-50/80 px-3 py-1.5 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-100/80"
              >
                <ImageIcon className="h-3.5 w-3.5 text-amber-600" />
                <span>待补图{seg.hint ? `：${seg.hint}` : ''}</span>
              </button>
            );
          }

          const url = imageUrlResolver ? imageUrlResolver(seg.id) : '';
          if (!url || brokenIds[seg.id]) {
            return (
              <div
                key={idx}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-1.5 text-xs text-amber-800"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                <span>
                  图片 <code className="font-mono">{seg.id}</code> 无法显示（可能未绑定或为老式 WMF/EMF），可在「溯源/纠错」中粘贴截图替换
                </span>
              </div>
            );
          }

          return (
            <div key={idx} className="my-1.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightboxUrl(url);
                }}
                className="group relative inline-block overflow-hidden rounded-xl border border-slate-200/90 bg-slate-50/60 p-1.5 transition-all hover:border-indigo-300 hover:shadow-xs"
                title="点击放大查看图片"
              >
                <img
                  src={url}
                  alt={seg.id}
                  onError={() => setBrokenIds((prev) => ({ ...prev, [seg.id]: true }))}
                  className={`${compact ? 'max-h-36' : 'max-h-64'} max-w-full rounded-lg object-contain`}
                />
                <span className="pointer-events-none absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-md bg-slate-900/65 px-1.5 py-0.5 text-[10px] font-medium text-white opacity-0 transition-opacity group-hover:opacity-100">
                  <ZoomIn className="h-3 w-3" />
                  <span>放大</span>
                </span>
              </button>
            </div>
          );
        })}
      </div>

      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/75 p-6 backdrop-blur-xs"
        >
          <button
            type="button"
            onClick={() => setLightboxUrl(null)}
            className="absolute right-5 top-5 flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white transition-colors hover:bg-white/25"
            title="关闭 (ESC)"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxUrl}
            alt="放大预览"
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-[92vw] rounded-xl bg-white object-contain p-2 shadow-2xl"
          />
        </div>
      )}
    </>
  );
}
