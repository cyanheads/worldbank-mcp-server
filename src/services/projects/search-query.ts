/**
 * @fileoverview Shared Projects and Documents search syntax.
 * @module services/projects/search-query
 */

/**
 * Straighten curly double quotes (`“`, `”`) only when they form balanced pairs
 * outside straight quotes (`"..."`). Single-pass O(n) scan so worst-case inputs
 * cannot backtrack, and unpaired/mixed curly quotes (such as `"27” solar"`,
 * `27” monitor`, `“a "b" c”`, or `“unmatched`) stay untouched rather than
 * introducing an odd straight-quote count upstream.
 */
function straightenBalancedCurlyQuotes(raw: string): string {
  if (!raw.includes('\u201c') && !raw.includes('\u201d')) return raw;

  const chars: string[] = new Array(raw.length);
  let inStraight = false;
  let openCurlyIndex = -1;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    chars[i] = ch;

    if (inStraight) {
      if (ch === '\\' && i + 1 < raw.length) {
        i++;
        chars[i] = raw[i] as string;
      } else if (ch === '"') {
        inStraight = false;
      }
      continue;
    }

    if (ch === '"') {
      openCurlyIndex = -1;
      inStraight = true;
    } else if (ch === '\u201c') {
      openCurlyIndex = i;
    } else if (ch === '\u201d' && openCurlyIndex !== -1) {
      chars[openCurlyIndex] = '"';
      chars[i] = '"';
      openCurlyIndex = -1;
    }
  }

  return chars.join('');
}

/**
 * Normalize caller query text before sending it to the search API:
 * 1. Straighten balanced curly double-quote pairs outside straight quotes and
 *    curly apostrophes everywhere first so `“solar wind”~5` retains its phrase
 *    proximity operator without breaking queries such as `"27” solar"`.
 * 2. Replace `?`, `:`, `^`, and any `~` not directly after `"` with a space
 *    (never backslash-escape: `solar\:wind` answers HTTP 400), then collapse
 *    whitespace and trim.
 */
export function normalizeQuery(raw: string): string {
  return straightenBalancedCurlyQuotes(raw)
    .replaceAll('\u2018', "'")
    .replaceAll('\u2019', "'")
    .replace(/[?:^]|(?<!")~/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Advance past a double-quoted span starting at `start`, honoring backslash escapes. */
function skipQuoted(query: string, start: number): number {
  let i = start + 1;
  while (i < query.length) {
    if (query[i] === '\\' && i + 1 < query.length) {
      i += 2;
      continue;
    }
    if (query[i] === '"') return i + 1;
    i++;
  }
  return i;
}

/**
 * True when a normalized query consists solely of excluded clauses (`NOT ...`
 * or `-...`, including parenthesized or quoted exclusions) with no positive
 * term. Single-pass linear scanner so worst-case inputs cannot backtrack.
 */
export function isExclusionOnlyQuery(query: string): boolean {
  const len = query.length;
  let i = 0;
  let sawExclusion = false;
  let negateNext = false;
  let negDepth = 0;
  const negStack: boolean[] = [];

  while (i < len) {
    const ch = query[i] as string;
    if (ch <= ' ') {
      i++;
      continue;
    }

    if (negDepth > 0) {
      if (ch === '"') {
        i = skipQuoted(query, i);
      } else if (ch === '(') {
        negStack.push(false);
        i++;
      } else if (ch === ')') {
        if (negStack.pop()) negDepth--;
        i++;
      } else {
        i++;
      }
      continue;
    }

    if (ch === '(') {
      negStack.push(negateNext);
      if (negateNext) {
        negDepth++;
        sawExclusion = true;
      }
      negateNext = false;
      i++;
      continue;
    }

    if (ch === ')') {
      if (negStack.pop()) negDepth--;
      negateNext = false;
      i++;
      continue;
    }

    if (ch === '"') {
      i = skipQuoted(query, i);
      // Consume any attached proximity suffix such as `~5`.
      while (i < len) {
        const next = query[i] as string;
        if (next <= ' ' || next === '(' || next === ')') break;
        i++;
      }
      if (!negateNext) return false;
      sawExclusion = true;
      negateNext = false;
      continue;
    }

    if (ch === '-' && i + 1 < len && (query[i + 1] as string) > ' ') {
      negateNext = true;
      i++;
      continue;
    }

    const start = i;
    while (i < len) {
      const next = query[i] as string;
      if (next <= ' ' || next === '(' || next === ')' || next === '"') break;
      i++;
    }
    const token = query.slice(start, i);
    if (token === 'NOT') {
      negateNext = true;
    } else if (token === 'AND' || token === 'OR') {
      negateNext = false;
    } else if (negateNext) {
      sawExclusion = true;
      negateNext = false;
    } else {
      return false;
    }
  }

  return sawExclusion;
}
