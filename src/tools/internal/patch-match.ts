/**
 * Patch matching: exact pass + whitespace/EOL-normalized fallback with
 * byte-range back-mapping so the original indentation is preserved on splice.
 */

export interface Match {
  /** Inclusive start index in the original haystack. */
  start: number;
  /** Exclusive end index in the original haystack. */
  end: number;
  /** 1-indexed line number where the match begins. */
  line: number;
}

/** Find every exact occurrence of `needle` in `haystack`. */
export function findExactMatches(haystack: string, needle: string): Match[] {
  if (needle.length === 0) return [];
  const matches: Match[] = [];
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    matches.push({
      start: idx,
      end: idx + needle.length,
      line: lineNumberAt(haystack, idx),
    });
    from = idx + needle.length;
  }
  return matches;
}

/** 1-indexed line number for a given character index in `text`. */
function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) line++;
  }
  return line;
}

interface NormalizedView {
  /** The normalized text. */
  text: string;
  /** For each index `i` in `text`, the corresponding index in the original. */
  origIndex: number[];
}

/**
 * Build a normalized view: trim trailing whitespace per line, collapse runs of
 * internal whitespace (spaces and tabs) to a single space, normalize CRLF to LF.
 * `origIndex[i]` maps each character of the normalized text back to the
 * starting character index of the corresponding chunk in the original.
 */
function normalize(text: string): NormalizedView {
  const out: string[] = [];
  const origIndex: number[] = [];
  const len = text.length;
  let i = 0;
  while (i < len) {
    const ch = text[i];
    // Collapse \r\n -> \n
    if (ch === "\r" && i + 1 < len && text[i + 1] === "\n") {
      // Trim trailing whitespace on this line: peek backward in `out`.
      while (out.length > 0 && (out[out.length - 1] === " " || out[out.length - 1] === "\t")) {
        out.pop();
        origIndex.pop();
      }
      out.push("\n");
      origIndex.push(i);
      i += 2;
      continue;
    }
    if (ch === "\n") {
      while (out.length > 0 && (out[out.length - 1] === " " || out[out.length - 1] === "\t")) {
        out.pop();
        origIndex.pop();
      }
      out.push("\n");
      origIndex.push(i);
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      // Collapse run of spaces/tabs to a single space.
      const runStart = i;
      while (i < len && (text[i] === " " || text[i] === "\t")) i++;
      out.push(" ");
      origIndex.push(runStart);
      continue;
    }
    out.push(ch);
    origIndex.push(i);
    i += 1;
  }
  // origIndex needs one trailing entry pointing past end so we can map [start, end).
  origIndex.push(len);
  return { text: out.join(""), origIndex };
}

/**
 * Find a single normalized match of `needle` in `haystack`.
 * Returns null if zero or multiple normalized matches exist.
 * On success, `start` and `end` are byte ranges in the ORIGINAL haystack.
 */
export function findNormalizedMatch(haystack: string, needle: string): Match | null {
  const hView = normalize(haystack);
  const nView = normalize(needle);
  if (nView.text.length === 0) return null;

  const matches: { lo: number; hi: number }[] = [];
  let from = 0;
  while (true) {
    const idx = hView.text.indexOf(nView.text, from);
    if (idx === -1) break;
    matches.push({ lo: idx, hi: idx + nView.text.length });
    from = idx + 1; // overlapping search to detect ambiguity
  }
  if (matches.length !== 1) return null;
  const m = matches[0];
  const origStart = hView.origIndex[m.lo];
  const origEnd = hView.origIndex[m.hi];
  return {
    start: origStart,
    end: origEnd,
    line: lineNumberAt(haystack, origStart),
  };
}

/** Splice a replacement into `haystack` at the given match's byte range. */
export function applyMatch(haystack: string, match: Match, replacement: string): string {
  return haystack.slice(0, match.start) + replacement + haystack.slice(match.end);
}

/** Apply a replacement at every exact occurrence of `needle`. Returns updated text + count. */
export function replaceAllExact(
  haystack: string,
  needle: string,
  replacement: string,
): { result: string; count: number } {
  const matches = findExactMatches(haystack, needle);
  if (matches.length === 0) return { result: haystack, count: 0 };
  const parts: string[] = [];
  let cursor = 0;
  for (const m of matches) {
    parts.push(haystack.slice(cursor, m.start));
    parts.push(replacement);
    cursor = m.end;
  }
  parts.push(haystack.slice(cursor));
  return { result: parts.join(""), count: matches.length };
}
