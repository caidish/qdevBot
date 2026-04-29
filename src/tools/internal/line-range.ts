/**
 * Line-range utilities for the read tool: range resolution, line numbering,
 * code-point-safe truncation.
 */

/**
 * Resolve a [start_line, end_line] window (1-indexed inclusive) given:
 *   - `start` and `end` user inputs (either may be undefined),
 *   - `total` total line count in the file,
 *   - `maxLines` default cap when both inputs are missing.
 * Always returns [start, end] with start <= end (or [1, 0] for empty file).
 */
export function resolveRange(
  start: number | undefined,
  end: number | undefined,
  total: number,
  maxLines: number,
): [number, number] {
  if (total === 0) return [1, 0];
  if (start === undefined && end === undefined) {
    return [1, Math.min(total, maxLines)];
  }
  let s = start ?? 1;
  let e = end ?? total;
  if (s < 1) s = 1;
  if (e > total) e = total;
  if (s > e) [s, e] = [e, s];
  return [s, e];
}

/** Right-align line number to width 5, suffix "→". 6-digit numbers extend. */
export function formatLineNumber(n: number): string {
  return `${String(n).padStart(5, " ")}→`;
}

/**
 * Truncate a single line at `maxChars` code points (not UTF-16 units).
 * Appends `... [truncated, line exceeds N chars]` when truncation occurs.
 */
export function truncateLineByCodepoints(line: string, maxChars: number): string {
  const codepoints = Array.from(line);
  if (codepoints.length <= maxChars) return line;
  return (
    codepoints.slice(0, maxChars).join("") +
    `... [truncated, line exceeds ${maxChars} chars]`
  );
}

/** Format an array of lines as numbered text starting at `startLine`. */
export function formatNumberedLines(lines: string[], startLine: number): string {
  return lines
    .map((line, i) => `${formatLineNumber(startLine + i)}${line}`)
    .join("\n");
}
