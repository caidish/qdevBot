# Phase 1 — Tool Ergonomics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port ForgeCode's terminal-benchmark-winning file/search tooling to qdevBot — `patch` / `multi_patch` (replaces `edit`), richer `read`, ripgrep-backed `fs_search`, glob-based `find_files`.

**Architecture:** Five tool entrypoints in `src/tools/` plus six small shared helpers in `src/tools/internal/`. New tool implementations are written as Pi-Agent `AgentTool` for `read` (replacing Pi-Agent's built-in) and as Pi-Agent `ToolDefinition` for `patch`/`multi_patch`/`fs_search`/`find_files` (matching the existing custom-tool pattern). Search backend is the bundled `rg` binary from `@vscode/ripgrep`; patch fuzzy fallback is whitespace/EOL normalization with byte-range back-mapping.

**Tech Stack:** TypeScript (ESM, strict), `typebox` 1.x for schemas, `vitest` for tests, `@vscode/ripgrep` (search backend), `file-type` (MIME detection), `fast-glob` (glob walk), `ignore` (.gitignore filtering), `node:crypto` for SHA-256.

**Spec:** `docs/superpowers/specs/2026-04-29-phase-1-tool-ergonomics-design.md`

---

## File map

**New source files:**

- `src/tools/internal/fingerprint.ts` — SHA-256 hex digest + MIME detection from buffer
- `src/tools/internal/line-range.ts` — line slicing, range clamping, line-number formatting, code-point-safe truncation
- `src/tools/internal/patch-match.ts` — exact match + whitespace/EOL-normalized fallback with byte-range back-mapping
- `src/tools/internal/snapshots.ts` — in-memory `SnapshotMap` keyed by absolute path
- `src/tools/internal/validate.ts` — post-write validation hook dispatcher (extension → command)
- `src/tools/internal/rg.ts` — `@vscode/ripgrep` spawn wrapper + `--json` stream parser
- `src/tools/patch.ts` — `createPatchTool` and `createMultiPatchTool` factory functions
- `src/tools/search.ts` — `createFsSearchTool` and `createFindFilesTool` factory functions

**Source files modified:**

- `src/tools/read.ts` — full rewrite (replaces 1-line passthrough with real implementation)
- `src/tools/index.ts` — register new tools, drop `edit` from baseToolsOverride
- `src/prompts/sections/tooling.ts` — describe new tools, remove orphan `grep`/`find` cases
- `src/config.ts` — add `ToolsConfig` interface and `resolveToolsConfig` helper
- `package.json` — add 4 new dependencies

**Source files deleted:**

- `src/tools/edit.ts` — replaced by `patch`

**New test files (vitest, project convention `test-<name>.ts`):**

- `tests/tools/internal/test-line-range.ts`
- `tests/tools/internal/test-patch-match.ts`
- `tests/tools/internal/test-snapshots.ts`
- `tests/tools/internal/test-rg.ts`
- `tests/tools/test-read.ts`
- `tests/tools/test-patch.ts`
- `tests/tools/test-multi-patch.ts`
- `tests/tools/test-search.ts`
- `tests/tools/test-find-files.ts`

**Other:**

- `manual_test.md` — overwritten with new Phase 1 manual test plan
- `TODO.md` — entry added for Phase 1

---

## Task 1: Add npm dependencies

**Files:**

- Modify: `package.json`

- [ ] **Step 1: Add four dependencies**

Edit `package.json` `dependencies` block alphabetically. Add:

```json
"@vscode/ripgrep": "^1.15.9",
"fast-glob": "^3.3.2",
"file-type": "^19.6.0",
"ignore": "^7.0.0",
```

Place them in alphabetical order alongside existing entries.

- [ ] **Step 2: Install**

Run: `npm install`
Expected: installs cleanly, `package-lock.json` updates, `node_modules/@vscode/ripgrep/bin/rg` (or `.exe` on Windows) exists.

- [ ] **Step 3: Verify rg binary**

Run: `ls node_modules/@vscode/ripgrep/bin/`
Expected: shows `rg` (or `rg.exe`) plus license files.

Run: `node_modules/@vscode/ripgrep/bin/rg --version | head -1`
Expected: prints something like `ripgrep 14.x.x`.

- [ ] **Step 4: Commit**

```bash
git add package.json package-lock.json
git commit -m "$(cat <<'EOF'
deps(phase-1): add @vscode/ripgrep, fast-glob, file-type, ignore

Phase 1 tool-ergonomics dependencies. @vscode/ripgrep bundles rg
binary cross-platform; file-type for MIME detection; fast-glob +
ignore for find_files.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 2: Internal helper — `fingerprint.ts`

**Files:**

- Create: `src/tools/internal/fingerprint.ts`

This module is a thin wrapper over `node:crypto` and `file-type` — covered through `test-read.ts` integration tests, no dedicated unit test.

- [ ] **Step 1: Create the helper**

Create `src/tools/internal/fingerprint.ts`:

```typescript
/**
 * File fingerprinting helpers: SHA-256 content hashing + MIME detection.
 */

import { createHash } from "node:crypto";
import { fileTypeFromBuffer } from "file-type";

/** Compute SHA-256 of a buffer or string; returns "sha256:<hex>". */
export function sha256(content: Buffer | string): string {
  const hash = createHash("sha256");
  hash.update(content);
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Detect MIME type from the first bytes of a file via magic-byte sniffing.
 * Returns `undefined` for plain text (no magic bytes) — caller treats as text.
 * Pass at least 4 KB for reliable detection.
 */
export async function detectMime(buffer: Buffer): Promise<string | undefined> {
  const result = await fileTypeFromBuffer(buffer);
  return result?.mime;
}

/** True if the MIME indicates content the model should view as image/PDF. */
export function isVisualMime(mime: string | undefined): boolean {
  if (!mime) return false;
  return mime.startsWith("image/") || mime === "application/pdf";
}
```

- [ ] **Step 2: TypeScript-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/tools/internal/fingerprint.ts
git commit -m "$(cat <<'EOF'
feat(tools): add fingerprint helper (sha256 + MIME detection)

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 3: Internal helper — `line-range.ts` (TDD)

**Files:**

- Create: `tests/tools/internal/test-line-range.ts`
- Create: `src/tools/internal/line-range.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/tools/internal/test-line-range.ts`:

```typescript
import { describe, it, expect } from "vitest";
import {
  resolveRange,
  formatLineNumber,
  truncateLineByCodepoints,
  formatNumberedLines,
} from "../../../src/tools/internal/line-range.js";

describe("resolveRange", () => {
  it("clamps to file length when no range given (small file)", () => {
    expect(resolveRange(undefined, undefined, 50, 2000)).toEqual([1, 50]);
  });

  it("uses default cap when no range given (large file)", () => {
    expect(resolveRange(undefined, undefined, 5000, 2000)).toEqual([1, 2000]);
  });

  it("respects explicit range", () => {
    expect(resolveRange(100, 200, 5000, 2000)).toEqual([100, 200]);
  });

  it("clamps end_line to total", () => {
    expect(resolveRange(10, 9999, 50, 2000)).toEqual([10, 50]);
  });

  it("clamps start_line below 1 to 1", () => {
    expect(resolveRange(0, 50, 100, 2000)).toEqual([1, 50]);
  });

  it("returns [1, 0] for empty file", () => {
    expect(resolveRange(undefined, undefined, 0, 2000)).toEqual([1, 0]);
  });

  it("swaps when start > end (defensive)", () => {
    const [s, e] = resolveRange(200, 100, 500, 2000);
    expect(s).toBeLessThanOrEqual(e);
  });
});

describe("formatLineNumber", () => {
  it("right-aligns to width 5 with arrow", () => {
    expect(formatLineNumber(42)).toBe("   42→");
  });

  it("handles single digit", () => {
    expect(formatLineNumber(1)).toBe("    1→");
  });

  it("handles 6-digit lines without breaking layout", () => {
    expect(formatLineNumber(123456)).toBe("123456→");
  });
});

describe("truncateLineByCodepoints", () => {
  it("does not truncate short ASCII lines", () => {
    expect(truncateLineByCodepoints("hello", 500)).toBe("hello");
  });

  it("truncates long ASCII lines with marker", () => {
    const line = "x".repeat(600);
    const out = truncateLineByCodepoints(line, 500);
    expect(out.startsWith("x".repeat(500))).toBe(true);
    expect(out).toContain("[truncated, line exceeds 500 chars]");
  });

  it("truncates at code-point boundary, not UTF-16 unit", () => {
    // "🦀" is one code point, two UTF-16 units. Limit at 1 codepoint.
    expect(truncateLineByCodepoints("🦀🦀🦀", 1)).toContain("[truncated");
    expect(truncateLineByCodepoints("🦀", 1)).toBe("🦀");
  });
});

describe("formatNumberedLines", () => {
  it("formats lines with right-aligned numbers", () => {
    const out = formatNumberedLines(["a", "b", "c"], 1);
    expect(out).toBe("    1→a\n    2→b\n    3→c");
  });

  it("starts numbering from given offset", () => {
    const out = formatNumberedLines(["x"], 100);
    expect(out).toBe("  100→x");
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL — module not found)**

Run: `npx vitest run tests/tools/internal/test-line-range.ts`
Expected: FAIL with module-not-found error for `../../../src/tools/internal/line-range.js`.

- [ ] **Step 3: Implement the helper**

Create `src/tools/internal/line-range.ts`:

```typescript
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
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/internal/test-line-range.ts`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/tools/internal/line-range.ts tests/tools/internal/test-line-range.ts
git commit -m "$(cat <<'EOF'
feat(tools): add line-range helper with TDD coverage

Range resolution, line-number formatting, code-point-safe truncation
for the new read tool.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 4: Internal helper — `patch-match.ts` (TDD)

**Files:**

- Create: `tests/tools/internal/test-patch-match.ts`
- Create: `src/tools/internal/patch-match.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/tools/internal/test-patch-match.ts`:

```typescript
import { describe, it, expect } from "vitest";
import {
  findExactMatches,
  findNormalizedMatch,
  applyMatch,
} from "../../../src/tools/internal/patch-match.js";

describe("findExactMatches", () => {
  it("finds a single match", () => {
    const matches = findExactMatches("hello world", "world");
    expect(matches).toEqual([{ start: 6, end: 11 }]);
  });

  it("finds multiple matches", () => {
    const matches = findExactMatches("aa bb aa cc aa", "aa");
    expect(matches.length).toBe(3);
    expect(matches[0]).toEqual({ start: 0, end: 2 });
  });

  it("returns empty array on no match", () => {
    expect(findExactMatches("hello", "xyz")).toEqual([]);
  });

  it("returns line numbers (1-indexed) for each match", () => {
    const text = "line1\nline2 foo\nline3\nline4 foo\n";
    const matches = findExactMatches(text, "foo");
    expect(matches.map((m) => m.line)).toEqual([2, 4]);
  });
});

describe("findNormalizedMatch", () => {
  it("matches when needle has different leading indentation", () => {
    const haystack = "    return true;\n";
    const needle = "return true;\n";
    const m = findNormalizedMatch(haystack, needle);
    expect(m).not.toBeNull();
    // back-mapped range should cover only the "return true;" portion in original
    expect(m!.start).toBe(4);
  });

  it("matches across CRLF/LF boundary", () => {
    const haystack = "a\r\nb\r\nc\r\n";
    const needle = "a\nb\n";
    const m = findNormalizedMatch(haystack, needle);
    expect(m).not.toBeNull();
  });

  it("matches when trailing whitespace differs", () => {
    const haystack = "foo   \nbar\n";
    const needle = "foo\nbar\n";
    const m = findNormalizedMatch(haystack, needle);
    expect(m).not.toBeNull();
  });

  it("returns null when no normalized match", () => {
    expect(findNormalizedMatch("foo bar", "baz")).toBeNull();
  });

  it("returns null when normalized match is ambiguous", () => {
    const haystack = "foo bar\nfoo  bar\n";
    const needle = "foo bar";
    expect(findNormalizedMatch(haystack, needle)).toBeNull();
  });
});

describe("applyMatch — preserves original whitespace on splice", () => {
  it("preserves indentation when fallback matched", () => {
    const haystack = "    return true;\n";
    const m = findNormalizedMatch(haystack, "return true;\n");
    expect(m).not.toBeNull();
    const out = applyMatch(haystack, m!, "return false;\n");
    // original 4-space indent must be preserved BEFORE the splice
    expect(out).toBe("    return false;\n");
  });

  it("substitutes a single exact match", () => {
    const haystack = "hello world";
    const m = findExactMatches(haystack, "world")[0];
    const out = applyMatch(haystack, m, "there");
    expect(out).toBe("hello there");
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL)**

Run: `npx vitest run tests/tools/internal/test-patch-match.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the helper**

Create `src/tools/internal/patch-match.ts`:

```typescript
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
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/internal/test-patch-match.ts`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/tools/internal/patch-match.ts tests/tools/internal/test-patch-match.ts
git commit -m "$(cat <<'EOF'
feat(tools): add patch-match helper with TDD coverage

Exact-match-first search plus whitespace/EOL-normalized fallback with
byte-range back-mapping so original indentation survives a normalized
splice. Foundation for the patch and multi_patch tools.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 5: Internal helper — `snapshots.ts` (TDD)

**Files:**

- Create: `tests/tools/internal/test-snapshots.ts`
- Create: `src/tools/internal/snapshots.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/tools/internal/test-snapshots.ts`:

```typescript
import { describe, it, expect } from "vitest";
import { SnapshotMap } from "../../../src/tools/internal/snapshots.js";

describe("SnapshotMap", () => {
  it("stores and recalls a snapshot", () => {
    const m = new SnapshotMap();
    m.store("/abs/foo.ts", "old content");
    expect(m.get("/abs/foo.ts")).toBe("old content");
    expect(m.has("/abs/foo.ts")).toBe(true);
  });

  it("preserves the FIRST snapshot when same path is stored twice", () => {
    const m = new SnapshotMap();
    m.store("/abs/foo.ts", "v1");
    m.store("/abs/foo.ts", "v2");
    // Snapshots should be the original pre-edit content; subsequent writes
    // do not overwrite (otherwise we lose the rollback target).
    expect(m.get("/abs/foo.ts")).toBe("v1");
  });

  it("returns undefined for unknown path", () => {
    const m = new SnapshotMap();
    expect(m.get("/nope")).toBeUndefined();
    expect(m.has("/nope")).toBe(false);
  });

  it("clear() drops all entries", () => {
    const m = new SnapshotMap();
    m.store("/a", "x");
    m.store("/b", "y");
    m.clear();
    expect(m.has("/a")).toBe(false);
    expect(m.has("/b")).toBe(false);
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL)**

Run: `npx vitest run tests/tools/internal/test-snapshots.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

Create `src/tools/internal/snapshots.ts`:

```typescript
/**
 * Per-session snapshot map. Stores pre-edit file content keyed by absolute
 * path. The first store for a given path wins — subsequent stores are no-ops,
 * so the snapshot always points at the ORIGINAL content seen by the session.
 */

export class SnapshotMap {
  private store_ = new Map<string, string>();

  store(absPath: string, content: string): void {
    if (!this.store_.has(absPath)) {
      this.store_.set(absPath, content);
    }
  }

  get(absPath: string): string | undefined {
    return this.store_.get(absPath);
  }

  has(absPath: string): boolean {
    return this.store_.has(absPath);
  }

  clear(): void {
    this.store_.clear();
  }
}
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/internal/test-snapshots.ts`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/tools/internal/snapshots.ts tests/tools/internal/test-snapshots.ts
git commit -m "$(cat <<'EOF'
feat(tools): add per-session SnapshotMap with TDD coverage

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 6: Internal helper — `validate.ts`

**Files:**

- Create: `src/tools/internal/validate.ts`

Validate is a thin wrapper over `child_process` shell-out. It is covered through `test-patch.ts` integration tests.

- [ ] **Step 1: Implement**

Create `src/tools/internal/validate.ts`:

```typescript
/**
 * Post-write validation hook dispatcher. Looks up the file's extension in the
 * supplied hook map, shells out the configured command, captures result.
 *
 * No rollback: callers surface validation errors but keep the write.
 */

import { spawn } from "node:child_process";
import { extname } from "node:path";

export interface ValidationConfig {
  enabled: boolean;
  /** Map of extension (with dot, e.g. ".ts") → command template. "{file}" is replaced with absolute path. */
  hooks: Record<string, string>;
  timeoutMs: number;
}

export interface ValidationResult {
  ok: boolean;
  /** Empty when ok=true. When ok=false, holds the lines of stderr (or stdout if stderr empty). */
  errors?: string[];
  /** True when no hook was configured for this extension. */
  skipped?: boolean;
}

/**
 * Run the configured validation hook for `absPath`, if any.
 * Returns `{ ok: true, skipped: true }` when validation is disabled or no hook matches.
 */
export async function runValidation(
  absPath: string,
  config: ValidationConfig,
): Promise<ValidationResult> {
  if (!config.enabled) return { ok: true, skipped: true };
  const ext = extname(absPath);
  const template = config.hooks[ext];
  if (!template) return { ok: true, skipped: true };
  const command = template.replace(/\{file\}/g, absPath);
  return await execShell(command, config.timeoutMs);
}

function execShell(command: string, timeoutMs: number): Promise<ValidationResult> {
  return new Promise((resolve) => {
    const proc = spawn(command, { shell: true });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      proc.kill("SIGTERM");
      resolve({ ok: false, errors: [`validation timed out after ${timeoutMs}ms`] });
    }, timeoutMs);
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      const errOutput = stderr.trim() || stdout.trim() || `exited with code ${code}`;
      resolve({ ok: false, errors: errOutput.split("\n").slice(0, 50) });
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, errors: [`failed to spawn validator: ${err.message}`] });
    });
  });
}
```

- [ ] **Step 2: TypeScript-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/tools/internal/validate.ts
git commit -m "$(cat <<'EOF'
feat(tools): add post-write validation hook dispatcher

Maps file extension to shell command (e.g. tsc --noEmit). Timeout-bounded.
Returns structured result; surface errors without rollback (Forge's policy).

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 7: Internal helper — `rg.ts` (TDD)

**Files:**

- Create: `tests/tools/internal/test-rg.ts`
- Create: `src/tools/internal/rg.ts`

This wraps `@vscode/ripgrep`. Tests use real `rg` against tmp files (not network, ~10s).

- [ ] **Step 1: Write failing tests**

Create `tests/tools/internal/test-rg.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runRipgrep } from "../../../src/tools/internal/rg.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rg-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("runRipgrep", () => {
  it("returns content matches with line numbers and the matched line", async () => {
    writeFileSync(join(dir, "a.ts"), "alpha\nbeta\ngamma\nbeta\n");
    const r = await runRipgrep({ pattern: "beta", path: dir, mode: "content" });
    expect(r.ok).toBe(true);
    const aMatches = r.matches.filter((m) => m.path.endsWith("a.ts"));
    expect(aMatches.length).toBe(2);
    expect(aMatches[0].line).toBe("beta");
    expect(aMatches[0].lineNumber).toBe(2);
    expect(aMatches[1].lineNumber).toBe(4);
  });

  it("returns one entry per file in files_with_matches mode", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    writeFileSync(join(dir, "b.ts"), "foo bar\nfoo baz\n");
    writeFileSync(join(dir, "c.ts"), "bar\n");
    const r = await runRipgrep({ pattern: "foo", path: dir, mode: "files_with_matches" });
    expect(r.ok).toBe(true);
    const paths = r.matches.map((m) => m.path).sort();
    expect(paths.length).toBe(2);
    expect(paths.some((p) => p.endsWith("a.ts"))).toBe(true);
    expect(paths.some((p) => p.endsWith("b.ts"))).toBe(true);
  });

  it("returns counts in count mode", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\nfoo\nfoo\n");
    writeFileSync(join(dir, "b.ts"), "foo\n");
    const r = await runRipgrep({ pattern: "foo", path: dir, mode: "count" });
    expect(r.ok).toBe(true);
    const a = r.matches.find((m) => m.path.endsWith("a.ts"));
    const b = r.matches.find((m) => m.path.endsWith("b.ts"));
    expect(a?.count).toBe(3);
    expect(b?.count).toBe(1);
  });

  it("supports glob filter", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    writeFileSync(join(dir, "a.py"), "foo\n");
    const r = await runRipgrep({
      pattern: "foo", path: dir, mode: "files_with_matches", glob: "*.ts",
    });
    expect(r.matches.length).toBe(1);
    expect(r.matches[0].path.endsWith("a.ts")).toBe(true);
  });

  it("supports case-insensitive search", async () => {
    writeFileSync(join(dir, "a.ts"), "Hello\n");
    const r = await runRipgrep({
      pattern: "hello", path: dir, mode: "content", caseInsensitive: true,
    });
    expect(r.matches.length).toBe(1);
  });

  it("returns empty matches array on no result (still ok)", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    const r = await runRipgrep({ pattern: "zzznotpresent", path: dir, mode: "content" });
    expect(r.ok).toBe(true);
    expect(r.matches).toEqual([]);
  });

  it("returns context lines in content mode when context > 0", async () => {
    writeFileSync(join(dir, "a.ts"), "L1\nL2\nL3-target\nL4\nL5\n");
    const r = await runRipgrep({
      pattern: "target", path: dir, mode: "content", context: 1,
    });
    const m = r.matches.find((x) => x.line?.includes("target"));
    expect(m).toBeDefined();
    expect(m!.beforeContext).toEqual(["L2"]);
    expect(m!.afterContext).toEqual(["L4"]);
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL — module not found)**

Run: `npx vitest run tests/tools/internal/test-rg.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Create `src/tools/internal/rg.ts`:

```typescript
/**
 * Wrapper around @vscode/ripgrep's bundled rg binary.
 * Spawns rg with --json, streams stdout, parses begin/match/context/end events.
 */

import { spawn } from "node:child_process";
import { rgPath } from "@vscode/ripgrep";

export type RgMode = "content" | "files_with_matches" | "count";

export interface RgOptions {
  pattern: string;
  path: string;
  mode: RgMode;
  glob?: string;
  type?: string;
  caseInsensitive?: boolean;
  multiline?: boolean;
  /** Lines of context before AND after each match (content mode only). */
  context?: number;
  /** Hard cap on number of result records returned. */
  maxResults?: number;
  timeoutMs?: number;
}

export interface RgMatch {
  path: string;
  /** Present in content mode. */
  lineNumber?: number;
  /** Present in content mode. */
  line?: string;
  /** Present in content mode when context > 0. */
  beforeContext?: string[];
  /** Present in content mode when context > 0. */
  afterContext?: string[];
  /** Present in count mode. */
  count?: number;
}

export interface RgResult {
  ok: boolean;
  matches: RgMatch[];
  /** Set when ok=false. */
  error?: string;
  /** True when results were cut by maxResults. */
  truncated?: boolean;
}

interface RgEvent {
  type: "begin" | "end" | "match" | "context" | "summary";
  data: any;
}

/** Decode rg's data field — rg uses { text } for utf-8 or { bytes } for binary fallback. */
function decodeText(field: any): string {
  if (!field) return "";
  if (typeof field.text === "string") return field.text;
  if (typeof field.bytes === "string") return Buffer.from(field.bytes, "base64").toString("utf-8");
  return "";
}

export function runRipgrep(opts: RgOptions): Promise<RgResult> {
  return new Promise((resolve) => {
    const args = ["--json", "--no-heading"];
    if (opts.caseInsensitive) args.push("-i");
    if (opts.multiline) args.push("--multiline", "--multiline-dotall");
    if (opts.glob) args.push("--glob", opts.glob);
    if (opts.type) args.push("--type", opts.type);

    if (opts.mode === "files_with_matches") {
      args.push("--files-with-matches");
    } else if (opts.mode === "count") {
      args.push("--count");
    } else if (opts.context && opts.context > 0) {
      args.push("--context", String(opts.context));
    }

    args.push(opts.pattern, opts.path);

    const proc = spawn(rgPath, args);
    let buf = "";
    const matches: RgMatch[] = [];
    /** Active content-mode match collecting after-context. */
    let pending: RgMatch | null = null;
    /**
     * Buffered context lines for the NEXT match (rg emits before-context lines
     * BEFORE the match event, so we can't attach them on arrival).
     */
    let preBuffer: string[] = [];
    let truncated = false;
    const cap = opts.maxResults ?? 10_000;

    const pushMatch = (m: RgMatch) => {
      if (matches.length < cap) matches.push(m);
      else truncated = true;
    };

    const flushPending = () => {
      if (pending) {
        pushMatch(pending);
        pending = null;
      }
    };

    const handleEvent = (event: RgEvent) => {
      if (event.type === "begin") {
        // New file: clear any cross-file context buffer.
        preBuffer = [];
        return;
      }
      if (event.type === "end") {
        if (opts.mode === "count") {
          const path = decodeText(event.data.path);
          const count = event.data.stats?.matches ?? 0;
          if (count > 0) pushMatch({ path, count });
          return;
        }
        flushPending();
        preBuffer = [];
        return;
      }
      if (event.type === "match") {
        flushPending();
        const path = decodeText(event.data.path);
        if (opts.mode === "files_with_matches") {
          // rg with --files-with-matches still emits one match event per file (then end).
          // Push and clear so duplicate emits don't double-count.
          if (!matches.some((m) => m.path === path)) pushMatch({ path });
          return;
        }
        const line = decodeText(event.data.lines).replace(/\n$/, "");
        const lineNumber = event.data.line_number;
        pending = {
          path, line, lineNumber,
          beforeContext: opts.context ? preBuffer : undefined,
          afterContext: opts.context ? [] : undefined,
        };
        preBuffer = [];
        return;
      }
      if (event.type === "context") {
        const ctxLine = decodeText(event.data.lines).replace(/\n$/, "");
        const ctxNo = event.data.line_number ?? 0;
        if (pending && pending.lineNumber !== undefined && ctxNo > pending.lineNumber) {
          // After-context for the active match.
          pending.afterContext?.push(ctxLine);
        } else {
          // Before-context for an upcoming match.
          preBuffer.push(ctxLine);
        }
        return;
      }
      // "summary" events ignored — counts come from per-file "end" events.
    };

    proc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as RgEvent;
          handleEvent(ev);
        } catch {
          // ignore non-JSON lines
        }
      }
    });

    let err = "";
    proc.stderr.on("data", (d) => (err += d.toString()));

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          proc.kill("SIGTERM");
          flushPending();
          resolve({ ok: false, matches, error: `timeout after ${opts.timeoutMs}ms`, truncated });
        }, opts.timeoutMs)
      : null;

    proc.on("close", (code) => {
      if (timer) clearTimeout(timer);
      flushPending();
      // rg exits 1 when no matches found — still ok.
      if (code === 0 || code === 1) {
        resolve({ ok: true, matches, truncated });
        return;
      }
      resolve({ ok: false, matches, error: err || `rg exited ${code}`, truncated });
    });

    proc.on("error", (e) => {
      if (timer) clearTimeout(timer);
      resolve({ ok: false, matches, error: `spawn failed: ${e.message}` });
    });
  });
}
```

**Why the `preBuffer`:** rg streams `before-context` events BEFORE the match they belong to. We can't attach them on arrival; we buffer until the match arrives, then transfer them. After-context events come AFTER the match and attach directly to the pending match.

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/internal/test-rg.ts`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/tools/internal/rg.ts tests/tools/internal/test-rg.ts
git commit -m "$(cat <<'EOF'
feat(tools): add ripgrep wrapper with TDD coverage

Spawns @vscode/ripgrep with --json, streams begin/match/context/end events,
supports content / files_with_matches / count modes, glob and type filters,
context lines, case-insensitive and multiline regex.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 8: `read.ts` rewrite (TDD)

**Files:**

- Create: `tests/tools/test-read.ts`
- Replace: `src/tools/read.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/tools/test-read.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createReadTool } from "../../src/tools/read.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "read-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function callRead(cwd: string, params: any) {
  const tool = createReadTool(cwd);
  const result = await tool.execute("call-1", params);
  const text = result.content.find((c) => c.type === "text");
  return text ? JSON.parse((text as any).text) : null;
}

describe("read tool", () => {
  it("reads a small text file with line numbers", async () => {
    const path = join(dir, "small.txt");
    writeFileSync(path, "hello\nworld\n");
    const r = await callRead(dir, { file_path: path });
    expect(r.content).toContain("    1→hello");
    expect(r.content).toContain("    2→world");
    expect(r.info.total_lines).toBe(2);
    expect(r.info.start_line).toBe(1);
    expect(r.info.end_line).toBe(2);
    expect(r.info.hash.startsWith("sha256:")).toBe(true);
  });

  it("respects start_line and end_line", async () => {
    const path = join(dir, "many.txt");
    writeFileSync(path, Array.from({ length: 100 }, (_, i) => `line${i + 1}`).join("\n") + "\n");
    const r = await callRead(dir, { file_path: path, start_line: 5, end_line: 7 });
    expect(r.info.start_line).toBe(5);
    expect(r.info.end_line).toBe(7);
    expect(r.content).toContain("    5→line5");
    expect(r.content).toContain("    7→line7");
    expect(r.content).not.toContain("→line4");
    expect(r.content).not.toContain("→line8");
  });

  it("caps default range at 2000 and emits next_range_hint", async () => {
    const path = join(dir, "huge.txt");
    writeFileSync(path, Array.from({ length: 3000 }, (_, i) => `L${i + 1}`).join("\n") + "\n");
    const r = await callRead(dir, { file_path: path });
    expect(r.info.start_line).toBe(1);
    expect(r.info.end_line).toBe(2000);
    expect(r.info.total_lines).toBe(3000);
    expect(r.info.next_range_hint).toContain("start_line=2001");
  });

  it("truncates lines exceeding 500 chars", async () => {
    const path = join(dir, "wide.txt");
    writeFileSync(path, "x".repeat(700) + "\n");
    const r = await callRead(dir, { file_path: path });
    expect(r.content).toContain("[truncated, line exceeds 500 chars]");
    expect(r.info.truncated_lines).toBe(1);
  });

  it("returns image base64 + mime for PNG files", async () => {
    const path = join(dir, "tiny.png");
    // 67-byte minimal PNG (1x1 black pixel).
    const png = Buffer.from(
      "89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C489" +
      "0000000D49444154789C636000020000000500017E76C6E6000000004945" +
      "4E44AE426082",
      "hex",
    );
    writeFileSync(path, png);
    const r = await callRead(dir, { file_path: path });
    expect(r.image).toBeDefined();
    expect(r.image.mime).toBe("image/png");
    expect(typeof r.image.base64).toBe("string");
    expect(r.content).toBeUndefined();
  });

  it("rejects files larger than maxFileBytes", async () => {
    const path = join(dir, "huge.bin");
    writeFileSync(path, Buffer.alloc(11 * 1024 * 1024)); // 11 MB > 10 MB default
    const r = await callRead(dir, { file_path: path });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("FILE_TOO_LARGE");
  });

  it("returns FILE_NOT_FOUND for missing files", async () => {
    const r = await callRead(dir, { file_path: join(dir, "nope.txt") });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("FILE_NOT_FOUND");
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL)**

Run: `npx vitest run tests/tools/test-read.ts`
Expected: FAIL — `createReadTool` missing or wrong signature.

- [ ] **Step 3: Replace `src/tools/read.ts`**

Replace the current 1-line passthrough with:

```typescript
/**
 * Read tool — reads file contents with line ranges, per-line truncation,
 * line numbering, full-file SHA-256, and visual content (image / PDF) detection.
 *
 * Replaces Pi-Agent's createReadTool entirely.
 */

import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { sha256, detectMime, isVisualMime } from "./internal/fingerprint.js";
import {
  resolveRange,
  truncateLineByCodepoints,
  formatNumberedLines,
} from "./internal/line-range.js";

export interface ReadToolConfig {
  maxFileBytes: number;
  maxLines: number;
  maxLineChars: number;
}

const DEFAULT_CONFIG: ReadToolConfig = {
  maxFileBytes: 10 * 1024 * 1024,
  maxLines: 2000,
  maxLineChars: 500,
};

export function createReadTool(
  cwd: string,
  configOverride?: Partial<ReadToolConfig>,
): AgentTool<any> {
  const config: ReadToolConfig = { ...DEFAULT_CONFIG, ...configOverride };

  const params = Type.Object({
    file_path: Type.String({ description: "Absolute or cwd-relative file path." }),
    start_line: Type.Optional(
      Type.Number({ description: "1-indexed inclusive start line." }),
    ),
    end_line: Type.Optional(
      Type.Number({ description: "1-indexed inclusive end line." }),
    ),
  });

  return {
    name: "read",
    label: "Read",
    description:
      "Read file contents. Supports text and visual files (image/PDF returned as base64). " +
      "For text, line numbers are always shown. Use start_line/end_line for large files. " +
      "Default cap is 2000 lines; larger files emit a next_range_hint.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const absPath = isAbsolute(p.file_path) ? p.file_path : resolvePath(cwd, p.file_path);

      let st;
      try {
        st = await stat(absPath);
      } catch {
        return errorResult({
          code: "FILE_NOT_FOUND",
          message: `File not found: ${p.file_path}`,
        });
      }

      if (st.size > config.maxFileBytes) {
        return errorResult({
          code: "FILE_TOO_LARGE",
          message: `File ${p.file_path} is ${st.size} bytes; max ${config.maxFileBytes}`,
          hint: "Read a different file or raise tools.read.maxFileBytes",
        });
      }

      let buffer: Buffer;
      try {
        buffer = await readFile(absPath);
      } catch (e) {
        return errorResult({
          code: "READ_FAILED",
          message: e instanceof Error ? e.message : String(e),
        });
      }

      const hash = sha256(buffer);
      const mime = await detectMime(buffer.subarray(0, Math.min(4096, buffer.length)));

      if (isVisualMime(mime)) {
        return jsonResult({
          image: { base64: buffer.toString("base64"), mime: mime! },
          info: { hash, mime },
        });
      }

      let text: string;
      try {
        // Strict UTF-8 decode (TextDecoder with fatal: true).
        text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      } catch (e) {
        return errorResult({
          code: "INVALID_UTF8",
          message: `File is not valid UTF-8: ${e instanceof Error ? e.message : String(e)}`,
        });
      }

      const lines = text.split("\n");
      // Trailing newline in file produces an empty final entry — drop only that.
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

      const total = lines.length;
      const [start, end] = resolveRange(p.start_line, p.end_line, total, config.maxLines);

      let truncatedLines = 0;
      const slice = lines.slice(start - 1, end).map((line) => {
        const truncated = truncateLineByCodepoints(line, config.maxLineChars);
        if (truncated !== line) truncatedLines++;
        return truncated;
      });

      const formatted = formatNumberedLines(slice, start);
      const nextRangeHint =
        end < total
          ? `showing ${start}–${end} of ${total}; read with start_line=${end + 1}`
          : undefined;

      return jsonResult({
        content: formatted,
        info: {
          start_line: start,
          end_line: end,
          total_lines: total,
          hash,
          mime: mime ?? "text/plain",
          truncated_lines: truncatedLines,
          next_range_hint: nextRangeHint,
        },
      });
    },
  };
}

function jsonResult(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}

function errorResult(error: {
  code: string;
  message: string;
  hint?: string;
}): AgentToolResult<unknown> {
  return jsonResult({ ok: false, error });
}
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/test-read.ts`
Expected: all tests pass.

- [ ] **Step 5: TypeScript-check and commit**

Run: `npx tsc --noEmit`
Expected: no errors.

```bash
git add src/tools/read.ts tests/tools/test-read.ts
git commit -m "$(cat <<'EOF'
feat(tools): rewrite read tool with line ranges, hash, visual detection

Replaces Pi-Agent's thin passthrough. Adds:
- start_line/end_line params with 2000-line default cap
- always-on right-aligned line numbers
- per-line truncation at 500 chars (UTF-8 safe)
- full-file SHA-256 and MIME detection
- image/PDF return path (base64)
- next_range_hint for files larger than the cap

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 9: `patch.ts` — `createPatchTool` (TDD)

**Files:**

- Create: `tests/tools/test-patch.ts`
- Create: `src/tools/patch.ts` (will also host `createMultiPatchTool` in Task 10)

- [ ] **Step 1: Write failing tests**

Create `tests/tools/test-patch.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPatchTool } from "../../src/tools/patch.js";
import { SnapshotMap } from "../../src/tools/internal/snapshots.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "patch-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: any, params: any) {
  const r = await tool.execute("c-1", params);
  const text = r.content.find((c: any) => c.type === "text");
  return JSON.parse(text.text);
}

describe("patch tool", () => {
  it("replaces a single occurrence", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "hello world\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, { file_path: path, old_string: "world", new_string: "there" });
    expect(r.ok).toBe(true);
    expect(r.edits_applied).toBe(1);
    expect(readFileSync(path, "utf-8")).toBe("hello there\n");
    expect(r.content_hash.startsWith("sha256:")).toBe(true);
  });

  it("errors with MULTIPLE_MATCHES when old_string is ambiguous and replace_all is false", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "foo\nfoo\nfoo\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, { file_path: path, old_string: "foo", new_string: "bar" });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("MULTIPLE_MATCHES");
    expect(r.error.locations).toEqual([1, 2, 3]);
    expect(readFileSync(path, "utf-8")).toBe("foo\nfoo\nfoo\n"); // unchanged
  });

  it("replace_all replaces every occurrence", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "foo\nfoo\nfoo\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, {
      file_path: path, old_string: "foo", new_string: "bar", replace_all: true,
    });
    expect(r.ok).toBe(true);
    expect(r.edits_applied).toBe(3);
    expect(readFileSync(path, "utf-8")).toBe("bar\nbar\nbar\n");
  });

  it("errors with NO_MATCH when neither exact nor normalized matches", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "alpha\nbeta\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, { file_path: path, old_string: "gamma", new_string: "delta" });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("NO_MATCH");
  });

  it("falls back to whitespace-normalized match preserving original indentation", async () => {
    const path = join(dir, "a.ts");
    writeFileSync(path, "function f() {\n    return true;\n}\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    // Note: model emitted no leading whitespace. Should match via normalized fallback.
    const r = await call(tool, {
      file_path: path,
      old_string: "return true;\n",
      new_string: "return false;\n",
    });
    expect(r.ok).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("function f() {\n    return false;\n}\n");
  });

  it("records a snapshot of the original content", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "before\n");
    const snaps = new SnapshotMap();
    const tool = createPatchTool(dir, snaps, { enabled: false, hooks: {}, timeoutMs: 1000 });
    await call(tool, { file_path: path, old_string: "before", new_string: "after" });
    expect(snaps.get(path)).toBe("before\n");
  });

  it("runs validation hook and surfaces failure without rolling back", async () => {
    const path = join(dir, "a.ts");
    writeFileSync(path, "const x = 1;\n");
    // Hook that always fails.
    const tool = createPatchTool(dir, new SnapshotMap(), {
      enabled: true,
      hooks: { ".ts": "exit 1" },
      timeoutMs: 5000,
    });
    const r = await call(tool, { file_path: path, old_string: "1", new_string: "2" });
    expect(r.ok).toBe(true); // write succeeded
    expect(r.validation.ok).toBe(false);
    expect(readFileSync(path, "utf-8")).toBe("const x = 2;\n"); // not rolled back
  });

  it("returns FILE_NOT_FOUND for missing files", async () => {
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, { file_path: join(dir, "nope.txt"), old_string: "x", new_string: "y" });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("FILE_NOT_FOUND");
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL)**

Run: `npx vitest run tests/tools/test-patch.ts`
Expected: FAIL — `createPatchTool` missing.

- [ ] **Step 3: Implement `src/tools/patch.ts`**

Create `src/tools/patch.ts`:

```typescript
/**
 * patch and multi_patch tools. Replaces Pi-Agent's edit.
 *
 * Behavior:
 *  - Exact match first.
 *  - If exact = 0 matches, fall back to whitespace/EOL-normalized match
 *    with byte-range back-mapping (preserves original indentation on splice).
 *  - replace_all=true uses exact-match-only and replaces every occurrence.
 *  - On any match failure, returns a structured error and does not write.
 *  - On success: snapshots the original (per session), writes the file,
 *    runs the post-write validation hook, returns content_hash + validation.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
import {
  findExactMatches,
  findNormalizedMatch,
  applyMatch,
  replaceAllExact,
} from "./internal/patch-match.js";
import { sha256 } from "./internal/fingerprint.js";
import { SnapshotMap } from "./internal/snapshots.js";
import { runValidation, type ValidationConfig } from "./internal/validate.js";

export function createPatchTool(
  cwd: string,
  snapshots: SnapshotMap,
  validation: ValidationConfig,
): ToolDefinition {
  const params = Type.Object({
    file_path: Type.String({ description: "Absolute or cwd-relative file path." }),
    old_string: Type.String({ description: "Exact text to find. Matched literally first; if not found, falls back to whitespace/EOL-normalized matching." }),
    new_string: Type.String({ description: "Replacement text. May be empty to delete old_string." }),
    replace_all: Type.Optional(
      Type.Boolean({ description: "Replace every exact occurrence of old_string. Default false." }),
    ),
  });

  return {
    name: "patch",
    label: "Patch",
    description:
      "Edit a file by replacing old_string with new_string. " +
      "Uses exact match first, then falls back to whitespace-tolerant matching. " +
      "Errors if old_string is ambiguous (set replace_all=true to replace all). " +
      "Runs post-write validation hooks for known languages.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const absPath = isAbsolute(p.file_path) ? p.file_path : resolvePath(cwd, p.file_path);
      return await runPatch(absPath, [p], snapshots, validation);
    },
  } as ToolDefinition;
}

/** Internal: shared driver used by both patch and multi_patch. */
export async function runPatch(
  absPath: string,
  edits: Array<{ old_string: string; new_string: string; replace_all?: boolean }>,
  snapshots: SnapshotMap,
  validation: ValidationConfig,
): Promise<AgentToolResult<unknown>> {
  let original: string;
  try {
    original = await readFile(absPath, "utf-8");
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return jsonResult({
        ok: false,
        error: { code: "FILE_NOT_FOUND", message: `File not found: ${absPath}` },
      });
    }
    return jsonResult({
      ok: false,
      error: { code: "READ_FAILED", message: e?.message ?? String(e) },
    });
  }

  let current = original;
  let totalEdits = 0;

  for (const edit of edits) {
    if (edit.replace_all) {
      const { result, count } = replaceAllExact(current, edit.old_string, edit.new_string);
      if (count === 0) {
        return jsonResult({
          ok: false,
          error: {
            code: "NO_MATCH",
            message: `old_string not found in ${absPath}`,
          },
        });
      }
      current = result;
      totalEdits += count;
      continue;
    }

    const exact = findExactMatches(current, edit.old_string);
    if (exact.length === 1) {
      current = applyMatch(current, exact[0], edit.new_string);
      totalEdits += 1;
      continue;
    }
    if (exact.length > 1) {
      return jsonResult({
        ok: false,
        error: {
          code: "MULTIPLE_MATCHES",
          message: `old_string matches ${exact.length} locations`,
          hint: "Set replace_all=true or add more context to disambiguate.",
          locations: exact.map((m) => m.line),
        },
      });
    }
    const normalized = findNormalizedMatch(current, edit.old_string);
    if (!normalized) {
      return jsonResult({
        ok: false,
        error: {
          code: "NO_MATCH",
          message: `old_string not found in ${absPath} (exact and normalized search both empty or ambiguous)`,
          hint: "Check that the snippet appears verbatim or matches a single block ignoring whitespace differences.",
        },
      });
    }
    current = applyMatch(current, normalized, edit.new_string);
    totalEdits += 1;
  }

  // Snapshot original (only stores the FIRST seen version per file per session).
  snapshots.store(absPath, original);

  try {
    await writeFile(absPath, current, "utf-8");
  } catch (e: any) {
    return jsonResult({
      ok: false,
      error: { code: "WRITE_FAILED", message: e?.message ?? String(e) },
    });
  }

  const validationResult = await runValidation(absPath, validation);

  return jsonResult({
    ok: true,
    file_path: absPath,
    edits_applied: totalEdits,
    content_hash: sha256(current),
    validation: validationResult,
  });
}

function jsonResult(data: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: JSON.stringify(data) }], details: {} };
}
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/test-patch.ts`
Expected: all tests pass.

- [ ] **Step 5: TypeScript-check and commit**

Run: `npx tsc --noEmit`
Expected: no errors.

```bash
git add src/tools/patch.ts tests/tools/test-patch.ts
git commit -m "$(cat <<'EOF'
feat(tools): add patch tool (replaces edit) with TDD coverage

Exact-match-first replacement with whitespace/EOL-normalized fallback.
Errors structured (NO_MATCH, MULTIPLE_MATCHES, FILE_NOT_FOUND, WRITE_FAILED).
Snapshots original content per session before write. Runs validation
hook after write but does not roll back on failure (matches Forge).

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 10: `patch.ts` — add `createMultiPatchTool` (TDD)

**Files:**

- Create: `tests/tools/test-multi-patch.ts`
- Modify: `src/tools/patch.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/tools/test-multi-patch.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMultiPatchTool } from "../../src/tools/patch.js";
import { SnapshotMap } from "../../src/tools/internal/snapshots.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mpatch-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: any, params: any) {
  const r = await tool.execute("c-1", params);
  const text = r.content.find((c: any) => c.type === "text");
  return JSON.parse(text.text);
}

describe("multi_patch tool", () => {
  it("applies edits sequentially in one pass", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "alpha\nbeta\ngamma\n");
    const tool = createMultiPatchTool(dir, new SnapshotMap(), {
      enabled: false, hooks: {}, timeoutMs: 1000,
    });
    const r = await call(tool, {
      file_path: path,
      edits: [
        { old_string: "alpha", new_string: "ALPHA" },
        { old_string: "gamma", new_string: "GAMMA" },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.edits_applied).toBe(2);
    expect(readFileSync(path, "utf-8")).toBe("ALPHA\nbeta\nGAMMA\n");
  });

  it("aborts atomically when any edit fails to match (no write)", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "alpha\nbeta\n");
    const tool = createMultiPatchTool(dir, new SnapshotMap(), {
      enabled: false, hooks: {}, timeoutMs: 1000,
    });
    const r = await call(tool, {
      file_path: path,
      edits: [
        { old_string: "alpha", new_string: "X" },     // would succeed
        { old_string: "delta", new_string: "Y" },     // doesn't exist
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("NO_MATCH");
    // First edit must NOT have been applied — file unchanged.
    expect(readFileSync(path, "utf-8")).toBe("alpha\nbeta\n");
  });

  it("supports an edit referencing a string created by an earlier edit", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "hello\n");
    const tool = createMultiPatchTool(dir, new SnapshotMap(), {
      enabled: false, hooks: {}, timeoutMs: 1000,
    });
    const r = await call(tool, {
      file_path: path,
      edits: [
        { old_string: "hello", new_string: "hi" },
        { old_string: "hi", new_string: "hey" },
      ],
    });
    expect(r.ok).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("hey\n");
  });

  it("rejects empty edits array via schema (returns NO_MATCH if execution reaches inner driver)", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "x\n");
    const tool = createMultiPatchTool(dir, new SnapshotMap(), {
      enabled: false, hooks: {}, timeoutMs: 1000,
    });
    // Schema enforces minItems=1 — runtime call here should still fail gracefully.
    const r = await call(tool, { file_path: path, edits: [] });
    // Either schema validation rejects (Pi-Agent layer) OR our handler returns NO_OP-style error.
    // We accept either; key invariant is the file is unchanged.
    expect(readFileSync(path, "utf-8")).toBe("x\n");
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL)**

Run: `npx vitest run tests/tools/test-multi-patch.ts`
Expected: FAIL — `createMultiPatchTool` not exported.

- [ ] **Step 3: Add `createMultiPatchTool` to `src/tools/patch.ts`**

Append to `src/tools/patch.ts`:

```typescript
export function createMultiPatchTool(
  cwd: string,
  snapshots: SnapshotMap,
  validation: ValidationConfig,
): ToolDefinition {
  const editSchema = Type.Object({
    old_string: Type.String(),
    new_string: Type.String(),
    replace_all: Type.Optional(Type.Boolean()),
  });
  const params = Type.Object({
    file_path: Type.String({ description: "Absolute or cwd-relative file path. All edits apply to this single file." }),
    edits: Type.Array(editSchema, {
      description: "List of edits applied in order. If any edit fails, none are written.",
      minItems: 1,
    }),
  });

  return {
    name: "multi_patch",
    label: "Multi-Patch",
    description:
      "Apply multiple edits atomically to a single file. Each edit's old_string is searched in " +
      "the post-previous-edit content. If any edit fails to match, none are written.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const absPath = isAbsolute(p.file_path) ? p.file_path : resolvePath(cwd, p.file_path);
      if (!p.edits || p.edits.length === 0) {
        return { content: [{ type: "text", text: JSON.stringify({
          ok: false,
          error: { code: "NO_OP", message: "edits[] must contain at least one edit." },
        }) }], details: {} };
      }
      return await runPatch(absPath, p.edits, snapshots, validation);
    },
  } as ToolDefinition;
}
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/test-multi-patch.ts`
Expected: all tests pass.

Run all patch tests together to be safe:
`npx vitest run tests/tools/test-patch.ts tests/tools/test-multi-patch.ts`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/tools/patch.ts tests/tools/test-multi-patch.ts
git commit -m "$(cat <<'EOF'
feat(tools): add multi_patch tool (atomic per-file batch edits)

Sequential application; aborts atomically if any edit fails to match.
Shares the runPatch driver with single-edit patch.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 11: `search.ts` — `createFsSearchTool` (TDD)

**Files:**

- Create: `tests/tools/test-search.ts`
- Create: `src/tools/search.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/tools/test-search.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFsSearchTool } from "../../src/tools/search.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "search-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: any, params: any) {
  const r = await tool.execute("c-1", params);
  const text = r.content.find((c: any) => c.type === "text");
  return JSON.parse(text.text);
}

describe("fs_search tool", () => {
  it("returns content matches by default", async () => {
    writeFileSync(join(dir, "a.ts"), "export const x = 1;\nexport const y = 2;\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, { pattern: "export const" });
    expect(r.matches.length).toBe(2);
    expect(r.matches[0]).toHaveProperty("line_number");
    expect(r.matches[0]).toHaveProperty("line");
  });

  it("supports files_with_matches mode", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    writeFileSync(join(dir, "b.ts"), "foo\nfoo\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, { pattern: "foo", output_mode: "files_with_matches" });
    expect(r.matches.length).toBe(2);
    expect(r.matches[0]).not.toHaveProperty("line_number");
  });

  it("supports count mode", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\nfoo\nfoo\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, { pattern: "foo", output_mode: "count" });
    const aMatch = r.matches.find((m: any) => m.path.endsWith("a.ts"));
    expect(aMatch.count).toBe(3);
  });

  it("respects glob filter", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    writeFileSync(join(dir, "a.py"), "foo\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, {
      pattern: "foo", output_mode: "files_with_matches", glob: "*.ts",
    });
    expect(r.matches.length).toBe(1);
    expect(r.matches[0].path.endsWith("a.ts")).toBe(true);
  });

  it("applies head_limit and reports truncated", async () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, `f${i}.ts`), "match\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, {
      pattern: "match", output_mode: "files_with_matches", head_limit: 3,
    });
    expect(r.matches.length).toBe(3);
    expect(r.truncated).toBe(true);
  });

  it("supports offset for pagination", async () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, `f${i}.ts`), "match\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const first = await call(tool, {
      pattern: "match", output_mode: "files_with_matches", head_limit: 5, offset: 0,
    });
    const next = await call(tool, {
      pattern: "match", output_mode: "files_with_matches", head_limit: 5, offset: 5,
    });
    expect(first.matches.length).toBe(5);
    expect(next.matches.length).toBe(5);
    // disjoint
    const overlap = first.matches.filter((f: any) =>
      next.matches.some((n: any) => n.path === f.path),
    );
    expect(overlap.length).toBe(0);
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL)**

Run: `npx vitest run tests/tools/test-search.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/tools/search.ts`**

Create `src/tools/search.ts`:

```typescript
/**
 * fs_search and find_files tools.
 *
 * fs_search wraps ripgrep via @vscode/ripgrep. find_files wraps fast-glob with
 * optional .gitignore filtering.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import { isAbsolute, resolve as resolvePath, relative } from "node:path";
import { runRipgrep, type RgMode } from "./internal/rg.js";

export interface SearchToolConfig {
  spawnTimeoutMs: number;
  defaultHeadLimit: number;
}

export function createFsSearchTool(
  cwd: string,
  config: SearchToolConfig,
): ToolDefinition {
  const params = Type.Object({
    pattern: Type.String({ description: "Regex pattern to search for." }),
    path: Type.Optional(
      Type.String({ description: "Search root (file or directory). Defaults to cwd." }),
    ),
    glob: Type.Optional(
      Type.String({ description: "Glob filter, e.g. '**/*.ts' or '!**/*.test.ts'." }),
    ),
    output_mode: Type.Optional(
      Type.Union(
        [Type.Literal("content"), Type.Literal("files_with_matches"), Type.Literal("count")],
        { description: "Output shape. Default 'content' (line-level evidence)." },
      ),
    ),
    case_insensitive: Type.Optional(Type.Boolean()),
    multiline: Type.Optional(
      Type.Boolean({ description: "Enable multiline regex; '.' matches newlines." }),
    ),
    context: Type.Optional(
      Type.Number({ description: "Lines of context before AND after each match (content mode only). Default 0." }),
    ),
    type: Type.Optional(
      Type.String({ description: "Ripgrep file type, e.g. 'ts', 'py', 'rust'." }),
    ),
    head_limit: Type.Optional(
      Type.Number({ description: "Max number of results returned. Default 50." }),
    ),
    offset: Type.Optional(
      Type.Number({ description: "Skip the first N results. Default 0." }),
    ),
  });

  return {
    name: "fs_search",
    label: "FS Search",
    description:
      "Search file contents with regex (ripgrep). Returns content with line numbers by default. " +
      "Modes: content (default), files_with_matches, count. Supports glob, type filter, " +
      "case-insensitive, multiline, context lines. .gitignore is respected.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const searchPath = p.path
        ? (isAbsolute(p.path) ? p.path : resolvePath(cwd, p.path))
        : cwd;
      const mode: RgMode = (p.output_mode ?? "content") as RgMode;
      const head = p.head_limit ?? config.defaultHeadLimit;
      const offset = p.offset ?? 0;

      const result = await runRipgrep({
        pattern: p.pattern,
        path: searchPath,
        mode,
        glob: p.glob,
        type: p.type,
        caseInsensitive: p.case_insensitive,
        multiline: p.multiline,
        context: p.context,
        // Fetch enough to cover offset + head; cap at sane upper bound.
        maxResults: Math.min(offset + head, 10_000),
        timeoutMs: config.spawnTimeoutMs,
      });

      if (!result.ok) {
        return jsonResult({
          matches: [],
          total: 0,
          truncated: result.truncated ?? false,
          error: result.error,
        });
      }

      const sliced = result.matches.slice(offset, offset + head);
      const total = result.matches.length + (result.truncated ? offset + head : 0);
      const truncated = result.truncated || result.matches.length > offset + head;

      // Convert absolute paths to cwd-relative for cleaner output.
      const normalized = sliced.map((m) => ({
        ...m,
        path: makeRelative(cwd, m.path),
      }));

      // Shape per output_mode.
      if (mode === "content") {
        return jsonResult({
          matches: normalized.map((m) => ({
            path: m.path,
            line_number: m.lineNumber,
            line: m.line,
            before_context: m.beforeContext?.length ? m.beforeContext : undefined,
            after_context: m.afterContext?.length ? m.afterContext : undefined,
          })),
          total,
          truncated,
        });
      }
      if (mode === "files_with_matches") {
        return jsonResult({
          matches: normalized.map((m) => ({ path: m.path })),
          total,
          truncated,
        });
      }
      // count
      return jsonResult({
        matches: normalized.map((m) => ({ path: m.path, count: m.count })),
        total,
        truncated,
      });
    },
  } as ToolDefinition;
}

function makeRelative(cwd: string, p: string): string {
  if (!isAbsolute(p)) return p;
  const rel = relative(cwd, p);
  return rel.startsWith("..") ? p : rel;
}

function jsonResult(data: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: JSON.stringify(data) }], details: {} };
}
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/test-search.ts`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/tools/search.ts tests/tools/test-search.ts
git commit -m "$(cat <<'EOF'
feat(tools): add fs_search tool (ripgrep wrapper) with TDD coverage

Three output modes (content default, files_with_matches, count). Supports
glob, type filter, case-insensitive, multiline, context lines. Enforces
head_limit and offset. .gitignore respected via rg defaults.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 12: `search.ts` — add `createFindFilesTool` (TDD)

**Files:**

- Create: `tests/tools/test-find-files.ts`
- Modify: `src/tools/search.ts`

- [ ] **Step 1: Write failing tests**

Create `tests/tools/test-find-files.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFindFilesTool } from "../../src/tools/search.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "find-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: any, params: any) {
  const r = await tool.execute("c-1", params);
  const text = r.content.find((c: any) => c.type === "text");
  return JSON.parse(text.text);
}

describe("find_files tool", () => {
  it("returns files matching a glob", async () => {
    writeFileSync(join(dir, "a.ts"), "");
    writeFileSync(join(dir, "b.ts"), "");
    writeFileSync(join(dir, "c.py"), "");
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "*.ts" });
    expect(r.files.length).toBe(2);
    expect(r.files.every((f: string) => f.endsWith(".ts"))).toBe(true);
  });

  it("respects .gitignore by default", async () => {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    writeFileSync(join(dir, "node_modules", "ignored.ts"), "");
    writeFileSync(join(dir, "kept.ts"), "");
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "**/*.ts" });
    expect(r.files.includes("kept.ts")).toBe(true);
    expect(r.files.some((f: string) => f.includes("node_modules"))).toBe(false);
  });

  it("returns ignored files when respect_gitignore=false", async () => {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    writeFileSync(join(dir, "node_modules", "ignored.ts"), "");
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "**/*.ts", respect_gitignore: false });
    expect(r.files.some((f: string) => f.includes("node_modules"))).toBe(true);
  });

  it("truncates at head_limit", async () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, `f${i}.ts`), "");
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "*.ts", head_limit: 3 });
    expect(r.files.length).toBe(3);
    expect(r.truncated).toBe(true);
  });

  it("returns empty array (not error) on no match", async () => {
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "*.zzz" });
    expect(r.files).toEqual([]);
    expect(r.truncated).toBe(false);
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL)**

Run: `npx vitest run tests/tools/test-find-files.ts`
Expected: FAIL — `createFindFilesTool` not exported.

- [ ] **Step 3: Append `createFindFilesTool` to `src/tools/search.ts`**

Add at the bottom of `src/tools/search.ts` (before the helper functions if they're at the bottom):

```typescript
import fastGlob from "fast-glob";
import ignore from "ignore";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join as pathJoin } from "node:path";

export interface FindFilesToolConfig {
  defaultHeadLimit: number;
}

export function createFindFilesTool(
  cwd: string,
  config: FindFilesToolConfig,
): ToolDefinition {
  const params = Type.Object({
    pattern: Type.String({ description: "Glob pattern, e.g. '**/*.ts' or 'src/**/index.ts'." }),
    path: Type.Optional(
      Type.String({ description: "Search root. Defaults to cwd." }),
    ),
    respect_gitignore: Type.Optional(
      Type.Boolean({ description: "Filter results through .gitignore. Default true." }),
    ),
    head_limit: Type.Optional(
      Type.Number({ description: "Max number of files returned. Default 200." }),
    ),
  });

  return {
    name: "find_files",
    label: "Find Files",
    description:
      "List files matching a glob pattern. Honors .gitignore by default. " +
      "Use this for 'where are the X files?' rather than searching content.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const root = p.path
        ? (isAbsolute(p.path) ? p.path : resolvePath(cwd, p.path))
        : cwd;
      const head = p.head_limit ?? config.defaultHeadLimit;
      const respectGitignore = p.respect_gitignore !== false;

      let files: string[];
      try {
        files = await fastGlob(p.pattern, {
          cwd: root,
          onlyFiles: true,
          dot: false,
          followSymbolicLinks: false,
        });
      } catch (e: any) {
        return jsonResult({ files: [], truncated: false, error: e?.message ?? String(e) });
      }

      if (respectGitignore) {
        const ig = await loadGitignoreStack(root);
        files = files.filter((f) => !ig.ignores(f));
      }

      const truncated = files.length > head;
      const sliced = truncated ? files.slice(0, head) : files;
      return jsonResult({ files: sliced, truncated });
    },
  } as ToolDefinition;
}

/**
 * Load .gitignore / .git/info/exclude / .ignore from `root` upward to filesystem root.
 * Returns an `ignore` instance with all rules merged.
 */
async function loadGitignoreStack(root: string) {
  const ig = ignore();
  let dir = root;
  while (true) {
    for (const name of [".gitignore", ".ignore", pathJoin(".git", "info", "exclude")]) {
      const path = pathJoin(dir, name);
      if (existsSync(path)) {
        try {
          ig.add((await readFile(path, "utf-8")).split("\n"));
        } catch {
          // ignore unreadable files
        }
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return ig;
}
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npx vitest run tests/tools/test-find-files.ts`
Expected: all tests pass.

Run all search tests together:
`npx vitest run tests/tools/test-search.ts tests/tools/test-find-files.ts`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/tools/search.ts tests/tools/test-find-files.ts
git commit -m "$(cat <<'EOF'
feat(tools): add find_files tool with TDD coverage

fast-glob walk + .gitignore-aware filtering via the ignore package.
Loads .gitignore / .ignore / .git/info/exclude up the directory tree.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 13: Add `tools` config block

**Files:**

- Modify: `src/config.ts`

- [ ] **Step 1: Add the `ToolsConfig` interface**

In `src/config.ts`, add after `BackgroundConfig` (around line 33):

```typescript
export interface ToolsConfig {
  read: {
    maxFileBytes: number;
    maxLines: number;
    maxLineChars: number;
  };
  search: {
    spawnTimeoutMs: number;
    defaultHeadLimit: number;
  };
  findFiles: {
    defaultHeadLimit: number;
  };
  patch: {
    validation: {
      enabled: boolean;
      hooks: Record<string, string>;
      timeoutMs: number;
    };
  };
}
```

- [ ] **Step 2: Add `tools?` to `QdevBotConfig` and `SettingConfig`**

In the `QdevBotConfig` interface (around line 35), add:

```typescript
  tools?: Partial<ToolsConfig>;
```

In the `SettingConfig` interface (around line 110), add:

```typescript
  tools?: Partial<ToolsConfig>;
```

- [ ] **Step 3: Update `splitOldConfig` and `composeConfig`**

In `splitOldConfig`, in the `setting` block (around line 240), append:

```typescript
  if (old.tools) setting.tools = old.tools;
```

In `composeConfig`, after the existing `setting.subagent` line (around line 289), append:

```typescript
  if (setting.tools) config.tools = setting.tools;
```

- [ ] **Step 4: Add the default + resolver**

Add after `DEFAULT_BACKGROUND` (around line 463):

```typescript
const DEFAULT_TOOLS: ToolsConfig = {
  read: {
    maxFileBytes: 10 * 1024 * 1024,
    maxLines: 2000,
    maxLineChars: 500,
  },
  search: {
    spawnTimeoutMs: 30_000,
    defaultHeadLimit: 50,
  },
  findFiles: {
    defaultHeadLimit: 200,
  },
  patch: {
    validation: {
      enabled: true,
      hooks: {
        ".ts": "tsc --noEmit {file}",
        ".tsx": "tsc --noEmit {file}",
        ".py": "python -m py_compile {file}",
      },
      timeoutMs: 15_000,
    },
  },
};

/**
 * Resolve tools config with defaults. Lab-control runs may set
 * tools.patch.validation.enabled = false to skip post-write validation.
 */
export function resolveToolsConfig(config: QdevBotConfig): ToolsConfig {
  return {
    read: { ...DEFAULT_TOOLS.read, ...config.tools?.read },
    search: { ...DEFAULT_TOOLS.search, ...config.tools?.search },
    findFiles: { ...DEFAULT_TOOLS.findFiles, ...config.tools?.findFiles },
    patch: {
      validation: {
        ...DEFAULT_TOOLS.patch.validation,
        ...config.tools?.patch?.validation,
        hooks: {
          ...DEFAULT_TOOLS.patch.validation.hooks,
          ...config.tools?.patch?.validation?.hooks,
        },
      },
    },
  };
}
```

- [ ] **Step 5: TypeScript-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/config.ts
git commit -m "$(cat <<'EOF'
feat(config): add tools config block with resolveToolsConfig

Holds defaults for the new read / patch / fs_search / find_files tools.
patch.validation.enabled is the lab-control safety gate.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 14: Register tools in `src/tools/index.ts`, update subagent factory, drop `edit`

**Files:**

- Modify: `src/tools/index.ts`
- Modify: `src/subagent/tool-factory.ts`
- Modify: `src/subagent/role-registry.ts`
- Modify: `src/agent.ts` (call site)
- Delete: `src/tools/edit.ts`

**Why these all in one task:** `edit.ts` is imported in three places (`src/tools/index.ts`, `src/subagent/tool-factory.ts`, plus `src/subagent/role-registry.ts` references the role config string `"edit"`). Deleting `edit.ts` before all three are migrated breaks the build. We do them together and only delete `edit.ts` last.

- [ ] **Step 1: Update `src/tools/index.ts`**

Replace the file with:

```typescript
/**
 * Tool assembly for qdevBot.
 * Creates base tool overrides and custom tools for AgentSession.
 */

import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { BackgroundTaskManager } from "../background/manager.js";
import type { BackgroundSignal } from "../background/signal.js";
import { wrapToolForBackground, wrapToolDefinitionForBackground } from "../background/wrapper.js";
import { MemoryManager } from "../memory/index.js";
import { SnapshotMap } from "./internal/snapshots.js";
import { createReadTool } from "./read.js";
import { createBashTool } from "./bash.js";
import { createWriteTool } from "./write.js";
import { createPatchTool, createMultiPatchTool } from "./patch.js";
import { createFsSearchTool, createFindFilesTool } from "./search.js";
import {
  createInstrMCPProxyTool,
  createSafetyCheckTool,
  createMeasurementPlanTool,
} from "./instrmcp.js";
import {
  createMemorySaveTool,
  createMemorySearchTool,
} from "./memory.js";
import { createCheckBackgroundTool } from "./check-background.js";
import { createDelegateTool } from "./delegate.js";
import type { SubagentRunner } from "../subagent/runner.js";
import type { ToolsConfig } from "../config.js";

export interface BackgroundWrapConfig {
  manager: BackgroundTaskManager;
  signal: BackgroundSignal;
  instrMcpTimeoutMs: number;
  bashTimeoutMs: number;
  enabled: boolean;
}

export interface PlanningTools {
  todo_write: ToolDefinition;
  todo_read: ToolDefinition;
}

/**
 * Create the base tools override map for AgentSessionConfig.baseToolsOverride.
 * These replace Pi-Agent's default tools entirely.
 * `edit` is omitted: patch (custom tool) is the editing primitive in Phase 1+.
 */
export function createBaseToolsOverride(
  cwd: string,
  toolsConfig: ToolsConfig,
  bgConfig?: BackgroundWrapConfig,
): Record<string, AgentTool> {
  let bash: AgentTool = createBashTool(cwd);
  if (bgConfig?.enabled && bgConfig.bashTimeoutMs > 0) {
    bash = wrapToolForBackground(bash, {
      autoBackgroundMs: bgConfig.bashTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    });
  }

  return {
    read: createReadTool(cwd, toolsConfig.read),
    bash,
    write: createWriteTool(cwd),
  };
}

/**
 * Create custom domain tools for AgentSessionConfig.customTools.
 * Includes file ergonomics (patch, multi_patch, fs_search, find_files),
 * domain tools (instrMCP, safety, measurement plan), memory, planning, delegate.
 */
export function createCustomTools(
  cwd: string,
  toolsConfig: ToolsConfig,
  snapshots: SnapshotMap,
  adapter: InstrMCPAdapter | null,
  memoryManager: MemoryManager,
  bgConfig?: BackgroundWrapConfig,
  subagentRunner?: SubagentRunner | null,
  planningTools?: PlanningTools | null,
): ToolDefinition[] {
  let instrmcp: ToolDefinition = createInstrMCPProxyTool(adapter);
  if (bgConfig?.enabled && bgConfig.instrMcpTimeoutMs > 0) {
    instrmcp = wrapToolDefinitionForBackground(instrmcp, {
      autoBackgroundMs: bgConfig.instrMcpTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    }) as ToolDefinition;
  }

  const tools: ToolDefinition[] = [
    // File ergonomics (Phase 1)
    createPatchTool(cwd, snapshots, toolsConfig.patch.validation),
    createMultiPatchTool(cwd, snapshots, toolsConfig.patch.validation),
    createFsSearchTool(cwd, toolsConfig.search),
    createFindFilesTool(cwd, toolsConfig.findFiles),
    // Domain
    instrmcp,
    createSafetyCheckTool(),
    createMeasurementPlanTool(),
    createMemorySaveTool(memoryManager),
    createMemorySearchTool(memoryManager),
  ];

  if (bgConfig) {
    tools.push(createCheckBackgroundTool(bgConfig.manager));
  }

  if (planningTools) {
    tools.push(planningTools.todo_write);
    tools.push(planningTools.todo_read);
  }

  if (subagentRunner) {
    tools.push(createDelegateTool(subagentRunner));
  }

  return tools;
}

export { createReadTool } from "./read.js";
export { createBashTool } from "./bash.js";
export { createWriteTool } from "./write.js";
export { createPatchTool, createMultiPatchTool } from "./patch.js";
export { createFsSearchTool, createFindFilesTool } from "./search.js";
export {
  createInstrMCPProxyTool,
  createSafetyCheckTool,
  createMeasurementPlanTool,
} from "./instrmcp.js";
export {
  createMemorySaveTool,
  createMemorySearchTool,
} from "./memory.js";
export { createPlanTool } from "../planning/tool-plan.js";
export { createDelegateTool } from "./delegate.js";
export { SnapshotMap } from "./internal/snapshots.js";
```

- [ ] **Step 2: Update `src/subagent/tool-factory.ts`**

Replace the file with:

```typescript
/**
 * Tool factory for subagent roles.
 * Creates role-scoped base tools and custom tools based on RoleConfig.
 * Handles read-only MCP wrapper, memory_search-only, and submit_result injection.
 */

import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { MCPServerConfig, ToolsConfig } from "../config.js";
import type { MemoryManager } from "../memory/index.js";
import type { RoleConfig } from "./types.js";
import type { SubmitResultPayload } from "../tools/submit-result.js";
import { createReadTool } from "../tools/read.js";
import { createBashTool } from "../tools/bash.js";
import { createWriteTool } from "../tools/write.js";
import { createPatchTool, createMultiPatchTool } from "../tools/patch.js";
import { createFsSearchTool, createFindFilesTool } from "../tools/search.js";
import { SnapshotMap } from "../tools/internal/snapshots.js";
import { createInstrMCPProxyTool, createSafetyCheckTool, isReadOnlyTool } from "../tools/instrmcp.js";
import { createMemorySearchTool } from "../tools/memory.js";
import { createSubmitResultTool } from "../tools/submit-result.js";
import { createPlanTool } from "../planning/tool-plan.js";
import { InstrMCPAdapter as InstrMCPAdapterClass } from "../mcp/instrmcp-adapter.js";

export interface SubagentToolSet {
  baseToolsOverride: Record<string, AgentTool>;
  customTools: ToolDefinition[];
  /** Own MCP adapter (Worker only) — caller must dispose after use. */
  ownAdapter: InstrMCPAdapter | null;
}

export interface ToolFactoryDeps {
  cwd: string;
  parentAdapter: InstrMCPAdapter | null;
  mcpConfig?: MCPServerConfig;
  memoryManager: MemoryManager;
  resultCallback: (payload: SubmitResultPayload) => void;
  workspaceDir: string;
  /** Resolved tools config; provides defaults for read/patch/search. */
  toolsConfig: ToolsConfig;
}

/**
 * Create role-scoped tools for a subagent.
 * Returns base tools, custom tools, and an optional own MCP adapter to dispose.
 * Each subagent gets its own SnapshotMap (isolated from parent).
 */
export async function createSubagentTools(
  roleConfig: RoleConfig,
  deps: ToolFactoryDeps,
): Promise<SubagentToolSet> {
  const {
    cwd, parentAdapter, mcpConfig, memoryManager,
    resultCallback, workspaceDir, toolsConfig,
  } = deps;

  // Per-subagent snapshot map (isolated from parent).
  const snapshots = new SnapshotMap();

  // --- Base tools (from roleConfig.baseTools) ---
  const baseToolsOverride: Record<string, AgentTool> = {};

  if (roleConfig.baseTools.includes("read")) {
    baseToolsOverride.read = createReadTool(cwd, toolsConfig.read);
  }
  if (roleConfig.baseTools.includes("bash")) {
    baseToolsOverride.bash = createBashTool(cwd);
  }
  if (roleConfig.baseTools.includes("write")) {
    baseToolsOverride.write = createWriteTool(cwd);
  }
  // Note: "edit" was removed in Phase 1; patch/multi_patch are custom tools below.

  // --- Custom tools (from roleConfig.customTools) ---
  const customTools: ToolDefinition[] = [];
  let ownAdapter: InstrMCPAdapter | null = null;

  // File-ergonomics tools
  if (roleConfig.customTools.includes("patch")) {
    customTools.push(createPatchTool(cwd, snapshots, toolsConfig.patch.validation));
  }
  if (roleConfig.customTools.includes("multi_patch")) {
    customTools.push(createMultiPatchTool(cwd, snapshots, toolsConfig.patch.validation));
  }
  if (roleConfig.customTools.includes("fs_search")) {
    customTools.push(createFsSearchTool(cwd, toolsConfig.search));
  }
  if (roleConfig.customTools.includes("find_files")) {
    customTools.push(createFindFilesTool(cwd, toolsConfig.findFiles));
  }

  // instrMCP proxy (role-dependent access)
  if (roleConfig.customTools.includes("instrmcp")) {
    if (roleConfig.mcpAccess === "own-readwrite") {
      if (mcpConfig && (mcpConfig.url || mcpConfig.command)) {
        ownAdapter = new InstrMCPAdapterClass(mcpConfig);
        try {
          await ownAdapter.connect();
        } catch {
          // Degrade gracefully
        }
        customTools.push(createInstrMCPProxyTool(ownAdapter));
      } else {
        customTools.push(createInstrMCPProxyTool(null));
      }
    } else if (roleConfig.mcpAccess === "shared-readonly") {
      customTools.push(createReadOnlyInstrMCPProxy(parentAdapter));
    }
  }

  if (roleConfig.customTools.includes("safety_check")) {
    customTools.push(createSafetyCheckTool());
  }

  if (roleConfig.customTools.includes("memory_search")) {
    customTools.push(createMemorySearchTool(memoryManager));
  }

  if (roleConfig.customTools.includes("submit_result")) {
    customTools.push(createSubmitResultTool(resultCallback));
  }

  if (roleConfig.customTools.includes("plan")) {
    customTools.push(createPlanTool(workspaceDir));
  }

  return { baseToolsOverride, customTools, ownAdapter };
}

/**
 * Create a read-only instrMCP proxy that blocks write operations.
 * (Body unchanged from previous version — preserved verbatim.)
 */
function createReadOnlyInstrMCPProxy(adapter: InstrMCPAdapter | null): ToolDefinition {
  const fullProxy = createInstrMCPProxyTool(adapter);

  return {
    ...fullProxy,
    name: "instrmcp",
    description:
      fullProxy.description + " (READ-ONLY: write operations are blocked for this subagent role.)",
    async execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ) {
      if (params.param_hide !== undefined || params.param_show !== undefined) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "read_only_access",
              message: "param_hide and param_show are blocked for read-only subagent roles.",
            }),
          }],
          details: {},
        };
      }
      if (params.tool !== undefined && !adapter) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "read_only_access",
              message: "Cannot verify tool annotations — instrMCP adapter not connected.",
            }),
          }],
          details: {},
        };
      }
      if (params.tool !== undefined && adapter) {
        const toolName = params.tool as string;
        const annotations = adapter.getAnnotations().get(toolName);
        if (!isReadOnlyTool(annotations)) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "read_only_access",
                tool: toolName,
                message: `Tool "${toolName}" is not read-only and is blocked for this subagent role. ` +
                  "Only tools with readOnlyHint: true can be called.",
              }),
            }],
            details: {},
          };
        }
      }
      return fullProxy.execute(toolCallId, params, signal, onUpdate as any, ctx as any);
    },
  } as ToolDefinition;
}
```

- [ ] **Step 3: Update `src/subagent/role-registry.ts`**

Find the `analyst` entry (around lines 32–42) and change:

```typescript
    baseTools: ["read", "bash", "write", "edit"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result"],
```

to:

```typescript
    baseTools: ["read", "bash", "write"],
    customTools: ["patch", "multi_patch", "fs_search", "find_files", "instrmcp", "safety_check", "memory_search", "submit_result"],
```

(`patch`/`multi_patch` replace `edit`; `fs_search`/`find_files` are new capabilities the analyst gets for free.)

- [ ] **Step 4: Update the call site in `src/agent.ts`**

The signature of `createBaseToolsOverride` and `createCustomTools` changed (added `toolsConfig` and `cwd` + `snapshots`). Update the call site:

Find the line `const baseToolsOverride = createBaseToolsOverride(cwd, bgConfig);` (around line 241 in agent.ts) and the surrounding code. Resolve the tools config and pass through:

Add an import at the top of `src/agent.ts`:

```typescript
import { resolveToolsConfig } from "./config.js";
import { SnapshotMap } from "./tools/internal/snapshots.js";
```

Replace the existing `baseToolsOverride` + `customTools` block (around lines 241–250) with:

```typescript
  const toolsConfig = resolveToolsConfig(config);
  const snapshots = new SnapshotMap();
  const baseToolsOverride = createBaseToolsOverride(cwd, toolsConfig, bgConfig);
  const customTools = createCustomTools(
    cwd,
    toolsConfig,
    snapshots,
    instrMCPAdapter,
    memoryManager,
    bgConfig,
    subagentRunner,
    planningTools,
  );
```

If your existing agent.ts has a different argument order around the original `createCustomTools(...)` call, preserve the original tail (`bgConfig, subagentRunner, planningTools`) and only prepend the three new positional arguments (`cwd, toolsConfig, snapshots`).

- [ ] **Step 5: Delete `src/tools/edit.ts`**

All references are now gone. Remove the file.

```bash
git rm src/tools/edit.ts
```

- [ ] **Step 6: TypeScript-check**

Run: `npx tsc --noEmit`
Expected: no errors anywhere. If errors appear, they're most likely:
- agent.ts call site argument order mismatch — fix per Step 4
- a stray `createEditTool` reference somewhere unsearched — `grep -rn createEditTool src/` to locate

- [ ] **Step 7: Run all tool tests**

Run: `npx vitest run tests/tools/`
Expected: all pass.

- [ ] **Step 8: Run the full test suite**

Run: `npx vitest run`
Expected: all tests pass (no regressions in subagent / agent / planning tests).

- [ ] **Step 9: Commit**

```bash
git add src/tools/index.ts src/subagent/tool-factory.ts src/subagent/role-registry.ts src/agent.ts
git commit -m "$(cat <<'EOF'
feat(tools): register patch/multi_patch/fs_search/find_files; drop edit

baseToolsOverride now provides {read, bash, write} only. patch and
multi_patch are custom tools and replace Pi-Agent's edit. fs_search
and find_files registered alongside.

Subagent tool factory updated: analyst gets patch/multi_patch/fs_search/
find_files via customTools (was: edit via baseToolsOverride). Each
subagent gets its own SnapshotMap (isolated from the parent session).

src/tools/edit.ts deleted; no remaining references.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 15: Update prompt section `tooling.ts`

**Files:**

- Modify: `src/prompts/sections/tooling.ts`

- [ ] **Step 1: Update `buildToolingSection` to describe new tools and remove orphan grep/find branches**

Replace the file with:

```typescript
/**
 * Tooling section: lists available tools for the system prompt.
 */

import type { PromptBuildContext } from "../types.js";

export function buildToolingSection(ctx: PromptBuildContext): string {
  const lines: string[] = ["## Available Tools"];

  // Base file tools (in baseToolsOverride)
  if (ctx.activeTools.length > 0) {
    lines.push("");
    lines.push("### File & System Tools");
    for (const name of ctx.activeTools) {
      switch (name) {
        case "read":
          lines.push(
            "- **read** — Read file contents with line numbers. Use start_line/end_line for large files. Returns image base64 for PNG/JPG/PDF.",
          );
          break;
        case "bash":
          lines.push("- **bash** — Execute shell commands (conda instrMCPdev environment).");
          break;
        case "write":
          lines.push("- **write** — Write or overwrite full file contents (use patch for in-place edits).");
          break;
        default:
          lines.push(`- **${name}**`);
          break;
      }
    }
  }

  // File-ergonomics custom tools (Phase 1)
  lines.push("");
  lines.push("### File Editing & Search");
  lines.push(
    "- **patch** — Edit a file by replacing exact text. " +
      "Errors if old_string is ambiguous (set replace_all=true). " +
      "Falls back to whitespace/EOL-tolerant matching when exact match fails. " +
      "Example: `patch({ file_path: 'src/foo.ts', old_string: 'const x = 1', new_string: 'const x = 2' })`",
  );
  lines.push(
    "- **multi_patch** — Apply multiple edits to one file atomically. " +
      "If any edit fails to match, none are written. Use this when several changes in the same file must succeed together.",
  );
  lines.push(
    "- **fs_search** — Regex search across files (ripgrep). " +
      "Default returns content with line numbers. Modes: 'content', 'files_with_matches', 'count'. " +
      "Supports glob filter, type filter ('ts', 'py'), context lines. " +
      "Example: `fs_search({ pattern: 'createSession', glob: '**/*.ts' })`",
  );
  lines.push(
    "- **find_files** — List files by glob. Honors .gitignore by default. " +
      "Use this for 'where are the X files?' rather than searching content. " +
      "Example: `find_files({ pattern: '**/*.test.ts' })`",
  );
  lines.push("");
  lines.push(
    "Always use **patch** instead of write for in-place edits — patch preserves the rest of the file and validates after writing.",
  );

  // Custom domain tools
  lines.push("");
  lines.push("### Domain Tools");
  lines.push("- **instrmcp** — Proxy to instrMCP server (status/search/describe/call operations).");
  lines.push("- **safety_check** — Validate measurement parameters before execution.");
  lines.push("- **measurement_plan** — Structure a measurement workflow.");
  lines.push("- **memory_save** — Save information to persistent categorized memory.");
  lines.push("- **memory_search** — Search past memories by keyword (FTS5 full-text search).");
  lines.push("- **check_background** — Check status of background tasks, list all, or wait for completion.");
  lines.push("- **todo_write** — Create, update, or cancel session todos. Use frequently — pending items trigger an automatic reminder.");
  lines.push("- **todo_read** — View the current todo list (useful after compaction or a subagent call).");

  if (ctx.hasDelegate) {
    lines.push("- **delegate** — Delegate a task to a specialized subagent (scout/worker/analyst/planner).");
    lines.push("");
    lines.push("### Delegation");
    lines.push("Use `delegate` to offload specialized subtasks to isolated subagents:");
    lines.push("- **scout**: Explore instruments, discover parameters, query databases (read-only MCP access).");
    lines.push("- **worker**: Execute measurements safely with full instrument access (own MCP session).");
    lines.push("- **analyst**: Analyze data with Python, create plots, extract insights (read-only MCP).");
    lines.push("- **planner**: Design measurement plans, analyze safety constraints (read-only MCP).");
    lines.push("Subagents run in isolation with bounded context (200k tokens, 100 turns).");
    lines.push("They return structured results via `submit_result` tool. Full transcript saved to disk.");
    lines.push("Long-running delegates (e.g., worker sweeps) automatically background after timeout.");
  }

  // Planning workflow
  lines.push("");
  lines.push("### Planning Workflow");
  lines.push("For strategic plans (multi-step measurements, safety-critical operations, new device characterization),");
  lines.push("use `delegate(role=\"planner\", task=\"<task>\")` to spawn the planner subagent. The planner has read-only");
  lines.push("MCP access, validates safety, and writes a versioned plan file to `plans/{date}-{slug}-v1.md`. Read the");
  lines.push("returned plan and execute it step-by-step, tracking progress with `todo_write`.");
  lines.push("For lighter session task tracking, call `todo_write` directly. Pending items trigger an automatic reminder");
  lines.push("at the start of subsequent turns; mark `completed` as you finish or `cancelled` if no longer relevant.");

  // Background tool execution
  lines.push("");
  lines.push("### Background Tool Execution");
  lines.push("Long-running tool calls (instrmcp measurements, bash commands) automatically move to background");
  lines.push("after a timeout (instrmcp: 60s, bash: 120s). The user can also press Ctrl+B to move a tool to");
  lines.push("background manually. When this happens:");
  lines.push("1. You receive a result with `backgrounded: true` and a `taskId` (e.g., `bg-001`)");
  lines.push("2. The real execution continues in the background — do NOT re-run the same tool call");
  lines.push("3. Continue working on other tasks while waiting");
  lines.push("4. Use `check_background({ task_id: \"bg-001\" })` to check status");
  lines.push("5. Use `check_background({ task_id: \"bg-001\", wait: true })` to block until done");
  lines.push("6. Use `check_background({ list: true })` to see all background tasks");

  return lines.join("\n");
}
```

Also update `src/prompts/sections/tool-call.ts` to mention `patch` instead of `edit`. Find:

```typescript
- Use **bash** for system commands; prefer dedicated tools for file operations.
```

Add a line above it:

```typescript
- Use **patch** for in-place file edits; **write** only when creating a new file or replacing one wholesale.
- Use **fs_search** (regex content) and **find_files** (glob) instead of bash grep/find.
```

- [ ] **Step 2: TypeScript-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Quick smoke — render a system prompt and inspect**

Run: `npx vitest run`
Expected: all tests still pass (prompt section has no dedicated tests; this validates type integration).

- [ ] **Step 4: Commit**

```bash
git add src/prompts/sections/tooling.ts src/prompts/sections/tool-call.ts
git commit -m "$(cat <<'EOF'
docs(prompts): describe Phase 1 tools; remove orphan grep/find branches

Adds File Editing & Search section covering patch / multi_patch /
fs_search / find_files. Updates tool-call guidance to point at patch
over write and at fs_search/find_files over bash grep/find.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 16: Manual test plan

**Files:**

- Overwrite: `manual_test.md`

- [ ] **Step 1: Replace `manual_test.md`**

Overwrite `manual_test.md`:

```markdown
# Phase 1 — Tool Ergonomics Manual Tests

End-to-end agent flows validating the new patch / multi_patch / read / fs_search / find_files tools. The agent-test skill auto-triggers on this file.

## Setup

```bash
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
npm install
npx tsc
```

For each test, run: `npx qdevbot -m "<prompt>"` and check the response.

---

### Test 1 — `read` returns line numbers and hash
**Precondition:** repo has `package.json`.
**Prompt:** "Read the first 10 lines of package.json. Tell me the file's hash."
**Expected:** Agent calls `read` with `end_line: 10`. Output contains `"sha256:"` prefix and line numbers like `   1→{`.
**Pass/Fail:** [ ]

---

### Test 2 — `read` next_range_hint
**Precondition:** there's a file >2000 lines (e.g., `package-lock.json`).
**Prompt:** "Read package-lock.json without specifying a range. What does the next_range_hint say?"
**Expected:** Agent's response references `start_line=2001` (or similar continuation hint).
**Pass/Fail:** [ ]

---

### Test 3 — `patch` exact replacement and validation
**Precondition:** repo is clean.
**Prompt:** "In src/tools/read.ts find the literal string 'Read file contents' and change it to 'Read file contents with line ranges'. Then revert it with another patch."
**Expected:** Two successful patches; `git diff` returns empty after the second.
**Pass/Fail:** [ ]

---

### Test 4 — `patch` MULTIPLE_MATCHES error
**Prompt:** "In package.json find the string ':' and replace one occurrence with '!'. Don't use replace_all."
**Expected:** Agent gets `MULTIPLE_MATCHES` error with line numbers, recovers by adding more context or asking for clarification. Does not blindly retry.
**Pass/Fail:** [ ]

---

### Test 5 — `multi_patch` atomic abort
**Prompt:** "Use multi_patch on src/tools/index.ts to do TWO edits: (1) replace 'createReadTool' with 'createReadToolXYZ' and (2) replace 'doesNotExistAnywhere123' with 'foo'. Then check the file is unchanged."
**Expected:** Agent reports `NO_MATCH` from multi_patch, file unchanged (verifiable via git diff).
**Pass/Fail:** [ ]

---

### Test 6 — `fs_search` content mode
**Prompt:** "Use fs_search to find all places in src/ that import from '@mariozechner/pi-agent-core'. Show me the line numbers."
**Expected:** Agent uses `fs_search` (not bash grep), gets content matches with line numbers and the matched lines.
**Pass/Fail:** [ ]

---

### Test 7 — `fs_search` files_with_matches mode
**Prompt:** "Which test files mention 'SnapshotMap'? Use fs_search with files_with_matches mode."
**Expected:** Agent calls fs_search with `output_mode: 'files_with_matches'` and lists test files only.
**Pass/Fail:** [ ]

---

### Test 8 — `find_files` glob
**Prompt:** "List all .test.ts files under tests/."
**Expected:** Agent calls `find_files` with a glob pattern, returns `tests/...` paths only. node_modules excluded.
**Pass/Fail:** [ ]

---

### Test 9 — Whitespace-tolerant patch fallback
**Precondition:** create a temp file `/tmp/wstest.txt` with three lines:
```
function f() {
    return true;
}
```

**Prompt:** "Patch /tmp/wstest.txt — find 'return true;' (no leading whitespace) and replace with 'return false;'. Verify with read."
**Expected:** Patch succeeds via normalized fallback. Resulting file preserves the 4-space indentation: `    return false;`.
**Pass/Fail:** [ ]

---

### Test 10 — Validation hook fires
**Precondition:** repo has `tsc` available; we expect that breaking TS triggers validation failure.
**Prompt:** "Patch src/tools/read.ts: change `import { Type, type Static } from \"typebox\";` to `import { Type, type Static } from \"NONEXISTENT\";`. Then revert."
**Expected:** First patch reports `validation.ok: false` with errors. File still written. Revert succeeds with `validation.ok: true`.
**Pass/Fail:** [ ]
```

- [ ] **Step 2: Commit**

```bash
git add manual_test.md
git commit -m "$(cat <<'EOF'
docs(phase-1): manual test plan for new tools

Ten end-to-end agent flows covering read / patch / multi_patch /
fs_search / find_files including error paths and fallback behavior.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 17: Final verification, TODO update

**Files:**

- Modify: `TODO.md`

- [ ] **Step 1: Run typecheck**

Run: `npx tsc --noEmit`
Expected: no errors anywhere.

- [ ] **Step 2: Run full test suite**

Run: `npx vitest run`
Expected: all tests pass — including all pre-existing tests (no regressions). Aim: ~470+ tests, all green.

- [ ] **Step 3: Smoke test the agent**

Run: `npx qdevbot -m "List the contents of package.json. Use read."`
Expected: response uses the new `read` tool and includes line numbers + hash.

Run: `npx qdevbot -m "Find all .ts files in src/tools/ via find_files."`
Expected: response uses `find_files`, lists files relative to cwd.

- [ ] **Step 4: Run agent-test**

The `agent-test` skill auto-triggers on `manual_test.md`. Have it execute all 10 manual tests. Mark each [x] in `manual_test.md` as it passes.

- [ ] **Step 5: Update `TODO.md`**

Open `TODO.md`. Find the appropriate Phase block (or add one) and append:

```markdown
- [x] **Phase 1 — Tool ergonomics** (2026-04-29)
    - patch + multi_patch (replaces edit) with whitespace-tolerant fallback
    - read rewrite with line ranges, hash, image/PDF detection, next_range_hint
    - fs_search via @vscode/ripgrep with content / files_with_matches / count modes
    - find_files via fast-glob + .gitignore filtering
    - tools config block + lab-control validation gate
    - Manual tests: see manual_test.md
```

- [ ] **Step 6: Final commit**

```bash
git add TODO.md manual_test.md
git commit -m "$(cat <<'EOF'
chore(phase-1): mark Phase 1 done in TODO; manual tests passed

All 17 plan tasks complete. patch/multi_patch/fs_search/find_files
registered; read rewritten; edit removed. tsc + vitest green;
manual_test.md tests all pass.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

- [ ] **Step 7: Optional — open PR**

If working in a worktree / branch, push and open a PR. Otherwise the branch can merge to main when ready.

```bash
git push -u origin HEAD
gh pr create --title "Phase 1: tool ergonomics (patch/search/richer read)" --body "$(cat <<'EOF'
## Summary
- Adds patch + multi_patch (replaces Pi-Agent's edit) with whitespace-tolerant fallback
- Rewrites read with line ranges, SHA-256 hash, image/PDF detection, next_range_hint
- Adds fs_search via @vscode/ripgrep (3 output modes, glob/type/context)
- Adds find_files via fast-glob with .gitignore filtering
- Adds tools config block with lab-control validation gate

## Spec
docs/superpowers/specs/2026-04-29-phase-1-tool-ergonomics-design.md

## Test plan
- [x] Unit tests for patch-match, line-range, snapshots, rg
- [x] Integration tests for read, patch, multi_patch, fs_search, find_files
- [x] Manual test plan in manual_test.md (10 end-to-end flows)
- [x] tsc --noEmit clean
- [x] No regressions in existing tests

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

---

## Verification checklist

After all 17 tasks:

- [ ] `npx tsc --noEmit` passes
- [ ] `npx vitest run` passes (all suites)
- [ ] `node_modules/@vscode/ripgrep/bin/rg` exists
- [ ] `src/tools/edit.ts` no longer exists
- [ ] `src/tools/index.ts` registers `patch`, `multi_patch`, `fs_search`, `find_files`
- [ ] `baseToolsOverride` only contains `{read, bash, write}`
- [ ] `manual_test.md` items all checked
- [ ] `TODO.md` Phase 1 entry marked complete
- [ ] No reference to `edit` tool remains in `src/prompts/sections/`
- [ ] Smoke run with a real model confirms `read`, `patch`, `fs_search`, `find_files` work end-to-end
