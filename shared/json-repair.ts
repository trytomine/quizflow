/**
 * Smart JSON parser that repairs unescaped LaTeX backslashes commonly emitted
 * by Chat AIs inside JSON strings (e.g. `\frac`, `\lim`, `\sin`, `\tan`, `\beta`, `\right`, `\neq`).
 */

const LATEX_N_CMD_RE =
  /^(?:eq\b|e\b|u\b|abla|ot\b|atural|ewline|eg\b|i\b|orm|mid|less|gtr|leq|geq|Rightarrow)/;

const LATEX_T_RESTORE_RE =
  /\x09(?=(?:an\b|o\b|heta|imes|ext|frac|au\b|ilde|op\b|riangle|anh\b|extbf|extrm))/g;

const LATEX_R_RESTORE_RE =
  /\x0d(?=(?:ight|ho\b|angle|ceil|floor|m\b|eg\b|Vert|vert|ightarrow))/g;

/**
 * Recover accidental JSON control characters produced when valid JSON contained
 * single-backslash LaTeX commands like `\frac` (\x0c + rac), `\beta` (\x08 + eta),
 * `\tan` (\x09 + an), or `\right` (\x0d + ight).
 */
function restoreControlCharsInString(s: string): string {
  if (!/[\x08\x09\x0c\x0d]/.test(s)) return s;
  return s
    .replace(/\x0c(?=[a-zA-Z])/g, '\\f')
    .replace(/\x08(?=[a-zA-Z])/g, '\\b')
    .replace(LATEX_T_RESTORE_RE, '\\t')
    .replace(LATEX_R_RESTORE_RE, '\\r');
}

function walkRestoreControlChars<T>(value: T): T {
  if (typeof value === 'string') {
    return restoreControlCharsInString(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => walkRestoreControlChars(item)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = walkRestoreControlChars(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Scan raw JSON text and double-escape invalid or LaTeX-like single backslashes
 * inside double-quoted JSON strings without touching valid JSON structure.
 */
export function repairLatexJsonEscapes(raw: string): string {
  let out = '';
  let inString = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      i += 1;
      continue;
    }

    // Inside a JSON string literal
    if (ch === '"') {
      out += ch;
      inString = false;
      i += 1;
      continue;
    }

    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }

    // Encountered a backslash inside a JSON string
    if (i + 1 >= raw.length) {
      out += '\\\\';
      i += 1;
      continue;
    }

    const next = raw[i + 1];

    // Already-escaped backslash, quote, or slash
    if (next === '\\' || next === '"' || next === '/') {
      out += '\\' + next;
      i += 2;
      continue;
    }

    // Valid \uXXXX unicode escape
    if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += raw.slice(i, i + 6);
      i += 6;
      continue;
    }

    // \n: keep as newline UNLESS clearly a LaTeX command (\neq, \nu, \nabla, etc.)
    if (next === 'n') {
      const rest = raw.slice(i + 2, i + 16);
      if (LATEX_N_CMD_RE.test(rest)) {
        out += '\\\\n';
      } else {
        out += '\\n';
      }
      i += 2;
      continue;
    }

    // \f, \b, \t, \r: if followed by ASCII letter, almost certainly LaTeX (\frac, \beta, \tan, \right)
    if (next === 'f' || next === 'b' || next === 't' || next === 'r') {
      const after = raw[i + 2] ?? '';
      if (/[a-zA-Z]/.test(after)) {
        out += '\\\\' + next;
      } else {
        out += '\\' + next;
      }
      i += 2;
      continue;
    }

    // Any other char after backslash is illegal in JSON -> escape the backslash
    out += '\\\\' + next;
    i += 2;
  }

  return out;
}

export function parseJsonWithLatexRepair<T = unknown>(raw: string): T {
  const trimmed = raw.trim();
  try {
    const parsed = JSON.parse(trimmed) as T;
    return walkRestoreControlChars(parsed);
  } catch (directErr) {
    const repaired = repairLatexJsonEscapes(trimmed);
    if (repaired !== trimmed) {
      try {
        const parsed = JSON.parse(repaired) as T;
        return walkRestoreControlChars(parsed);
      } catch {
        // fall through to throw original or repaired error
      }
    }
    throw directErr;
  }
}

function tryExtractOutermostJson(text: string): string | null {
  const firstObj = text.indexOf('{');
  const firstArr = text.indexOf('[');
  let start = -1;
  let openCh = '';
  let closeCh = '';
  if (firstObj >= 0 && (firstArr < 0 || firstObj < firstArr)) {
    start = firstObj;
    openCh = '{';
    closeCh = '}';
  } else if (firstArr >= 0) {
    start = firstArr;
    openCh = '[';
    closeCh = ']';
  }
  if (start < 0) return null;
  const end = text.lastIndexOf(closeCh);
  if (end <= start) return null;
  const candidate = text.slice(start, end + 1);
  if (!candidate.startsWith(openCh)) return null;
  return candidate;
}

/**
 * Extract and parse one or more JSON blocks from Chat AI output
 * (supports multiple fenced ```json blocks, single raw JSON, or surrounding prose).
 */
export function extractJsonObjectsFromText(raw: string): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('输入内容为空。');
  }

  const fenceMatches = Array.from(trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi));
  if (fenceMatches.length > 0) {
    const results: unknown[] = [];
    let lastErr: unknown = null;
    for (const m of fenceMatches) {
      const body = m[1].trim();
      if (!body) continue;
      try {
        results.push(parseJsonWithLatexRepair(body));
      } catch (err) {
        lastErr = err;
      }
    }
    if (results.length > 0) return results;
    if (lastErr) throw lastErr;
  }

  try {
    return [parseJsonWithLatexRepair(trimmed)];
  } catch (directErr) {
    const extracted = tryExtractOutermostJson(trimmed);
    if (extracted && extracted !== trimmed) {
      return [parseJsonWithLatexRepair(extracted)];
    }
    throw directErr;
  }
}
