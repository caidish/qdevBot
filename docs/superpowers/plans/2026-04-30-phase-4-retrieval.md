# Phase 4 — Retrieval (workspace indexing + `sem_search`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship an FTS5-backed search over `~/.qdevbot/workspace/` so qdevBot agents can recall workflow/safety/instrument guidance with a query, plus the supporting CLI subcommand and TUI slash commands.

**Architecture:** New `src/retrieval/` module (`scope.ts`, `parser.ts`, `index.ts`) wraps SQLite FTS5 over per-heading markdown sections with per-file mtime tracking. New `sem_search` tool exposes it to read-oriented subagents. `qdevbot index` CLI subcommand and `/index` + `/search` slash commands round out the surface. Mirrors `MemoryManager` + `memory_search` patterns end-to-end.

**Tech Stack:** TypeScript ESM strict, `better-sqlite3` (already a dep), TypeBox 1.x, vitest. No new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-04-30-phase-4-retrieval-design.md`

**Baseline:** Phase 3 merged at `d8a877a` on `main`. Branch `phase-4/retrieval` in worktree `.claude/worktrees/phase-4-retrieval`. `npx tsc` clean; `npx vitest run` 927/927 pass. Run `npm install` once if `node_modules/gray-matter` is missing on a fresh clone.

---

## File Structure

**New files (10):**

| Path | Purpose |
|---|---|
| `src/retrieval/scope.ts` | `enumerateScope(workspaceDir)` — list indexable files + sizes |
| `src/retrieval/parser.ts` | `splitMarkdownSections(text, filePath)` — pure heading splitter |
| `src/retrieval/index.ts` | `WorkspaceIndexer` class — FTS5 indexer + search |
| `src/tools/sem-search.ts` | `createSemSearchTool(indexer)` — ToolDefinition |
| `tests/test-retrieval-scope.ts` | scope tests |
| `tests/test-retrieval-parser.ts` | parser tests |
| `tests/test-retrieval-indexer.ts` | indexer tests |
| `tests/test-sem-search-tool.ts` | tool tests |
| `tests/test-cli-index.ts` | CLI tests |
| `tests/test-slash-index-search.ts` | slash-command tests |

**Modified files (13):**

| Path | Change |
|---|---|
| `src/telemetry/trace.ts` | Two new TraceEvent variants + helpers |
| `src/tools/index.ts` | Wire `createSemSearchTool` into `createCustomTools` |
| `src/agent.ts` | Instantiate `WorkspaceIndexer`, expose `getWorkspaceIndexer()`, close on dispose |
| `src/cli.ts` | Argv parsing for `index`, `runIndex` handler, switch case |
| `src/tui/commands.ts` | `SLASH_COMMANDS` entries + `formatIndexText` + `formatSearchText` |
| `src/tui/App.tsx` | Slash-command branches for `/index` + `/search` |
| `workspace/agents/scout.md` | Add `sem_search` to `customTools` |
| `workspace/agents/worker.md` | Add `sem_search` to `customTools` |
| `workspace/agents/analyst.md` | Add `sem_search` to `customTools` |
| `workspace/agents/qdev-research.md` | Add `sem_search` to `customTools` |
| `workspace/TOOLS.md` | Document `sem_search` row |
| `workspace/AGENTS.md` | One-line mention of `sem_search` |
| `workspace/SOUL.md` | One-line mention of `sem_search` |
| `TODO.md` | Phase 4 entry |

---

## Task 1: Telemetry events

Lay the foundation: extend the `TraceEvent` union and add helpers. This task has no other dependencies and lets later tasks emit traces from day one.

**Files:**
- Modify: `src/telemetry/trace.ts`
- Test: `tests/test-trace-retrieval-events.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test-trace-retrieval-events.ts`:

```typescript
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceEmitter } from "../src/telemetry/trace.js";

describe("TraceEmitter retrieval events", () => {
  let dir: string;
  let path: string;
  let emitter: TraceEmitter;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-trace-"));
    path = join(dir, "trace.jsonl");
    emitter = new TraceEmitter(path);
  });

  function readLines(): any[] {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  it("recordSemSearch emits sem_search event", () => {
    emitter.recordSemSearch({ query: "pinch-off", results: 3, latency_ms: 12 });
    const events = readLines();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "sem_search",
      query: "pinch-off",
      results: 3,
      latency_ms: 12,
    });
    expect(typeof events[0].t).toBe("number");
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordWorkspaceReindex emits workspace_reindex event", () => {
    emitter.recordWorkspaceReindex({ files_changed: 2, sections_total: 47, latency_ms: 5 });
    const events = readLines();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "workspace_reindex",
      files_changed: 2,
      sections_total: 47,
      latency_ms: 5,
    });
    rmSync(dir, { recursive: true, force: true });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-trace-retrieval-events.ts`
Expected: FAIL with "recordSemSearch is not a function" (or similar — methods don't exist yet).

- [ ] **Step 3: Extend the TraceEvent union**

In `src/telemetry/trace.ts`, after the `delegate_end` line (~line 25), add two more variants:

```typescript
  | { type: "delegate_end"; count: number; ok: number; partial: number; failed: number; total_tokens: number; latency_ms: number }
  | { type: "sem_search"; query: string; results: number; latency_ms: number }
  | { type: "workspace_reindex"; files_changed: number; sections_total: number; latency_ms: number };
```

(Replace the trailing `;` on the previous line with no trailing punctuation, then add the two `|` lines and the closing `;` after the last variant.)

- [ ] **Step 4: Add the helper methods**

In the `TraceEmitter` class, after `recordDelegateEnd`, add:

```typescript
  recordSemSearch(info: { query: string; results: number; latency_ms: number }): void {
    this.emit({ type: "sem_search", ...info });
  }

  recordWorkspaceReindex(info: { files_changed: number; sections_total: number; latency_ms: number }): void {
    this.emit({ type: "workspace_reindex", ...info });
  }
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run tests/test-trace-retrieval-events.ts`
Expected: PASS, 2/2.

- [ ] **Step 6: Run typecheck and full suite**

Run: `npx tsc && npx vitest run --reporter=basic`
Expected: 0 TS errors; 929/929 tests pass (927 baseline + 2 new).

- [ ] **Step 7: Commit**

```bash
git add src/telemetry/trace.ts tests/test-trace-retrieval-events.ts
git commit -m "feat(phase-4): trace events for sem_search and workspace_reindex"
```

---

## Task 2: Scope enumeration

Pure file walker that produces the list of files the indexer covers. No SQLite, no parsing — just `readdirSync` + size filtering.

**Files:**
- Create: `src/retrieval/scope.ts`
- Test: `tests/test-retrieval-scope.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/test-retrieval-scope.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enumerateScope } from "../src/retrieval/scope.js";

describe("enumerateScope", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-scope-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function touch(rel: string, body: string = "x"): void {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }

  it("includes top-level *.md files", () => {
    touch("SOUL.md");
    touch("AGENTS.md");
    touch("WORKFLOW.md");
    const result = enumerateScope(dir);
    const rels = result.map((f) => f.relPath).sort();
    expect(rels).toEqual(["AGENTS.md", "SOUL.md", "WORKFLOW.md"]);
  });

  it("includes agents/**/*.md and skills/**/*.md", () => {
    touch("agents/scout.md");
    touch("agents/qdev-research.md");
    touch("skills/physicist/intro.md");
    touch("skills/measureit/sweep.md");
    const result = enumerateScope(dir);
    const rels = result.map((f) => f.relPath).sort();
    expect(rels).toEqual([
      "agents/qdev-research.md",
      "agents/scout.md",
      "skills/measureit/sweep.md",
      "skills/physicist/intro.md",
    ]);
  });

  it("excludes memory/ and compaction/", () => {
    touch("memory/knowledge.md");
    touch("compaction/COMPACT.md");
    touch("SOUL.md");
    const result = enumerateScope(dir);
    expect(result.map((f) => f.relPath)).toEqual(["SOUL.md"]);
  });

  it("excludes hidden files (leading dot)", () => {
    touch(".hidden.md");
    touch("SOUL.md");
    const result = enumerateScope(dir);
    expect(result.map((f) => f.relPath)).toEqual(["SOUL.md"]);
  });

  it("excludes non-markdown files", () => {
    touch("SOUL.md");
    touch("notes.txt");
    touch("config.json");
    const result = enumerateScope(dir);
    expect(result.map((f) => f.relPath)).toEqual(["SOUL.md"]);
  });

  it("skips files larger than 1MB and warns", () => {
    const big = "x".repeat(1_048_577);  // 1MB + 1
    touch("BIG.md", big);
    touch("SOUL.md");
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => warns.push(m);
    try {
      const result = enumerateScope(dir);
      expect(result.map((f) => f.relPath)).toEqual(["SOUL.md"]);
      expect(warns.some((w) => w.includes("[retrieval] skipping large file") && w.includes("BIG.md"))).toBe(true);
    } finally {
      console.warn = orig;
    }
  });

  it("returns empty array when workspace dir does not exist", () => {
    const missing = join(dir, "nope");
    expect(enumerateScope(missing)).toEqual([]);
  });

  it("returns absPath alongside relPath", () => {
    touch("agents/scout.md");
    const result = enumerateScope(dir);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      relPath: "agents/scout.md",
      absPath: join(dir, "agents/scout.md"),
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-retrieval-scope.ts`
Expected: FAIL with "Cannot find module '../src/retrieval/scope.js'".

- [ ] **Step 3: Implement scope.ts**

Create `src/retrieval/scope.ts`:

```typescript
/**
 * Enumerate workspace files that should be indexed by sem_search.
 *
 * Scope:
 *   - Top-level *.md
 *   - agents/**\/*.md
 *   - skills/**\/*.md
 *
 * Excludes memory/, compaction/, hidden files, files > 1 MB.
 */

import { readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";

export interface ScopeFile {
  absPath: string;
  relPath: string;  // relative to workspaceDir, forward slashes
  sizeBytes: number;
}

const MAX_FILE_BYTES = 1_048_576;  // 1 MB
const TOP_LEVEL_DIRS_TO_RECURSE = new Set(["agents", "skills"]);

export function enumerateScope(workspaceDir: string): ScopeFile[] {
  if (!existsSync(workspaceDir)) return [];
  const out: ScopeFile[] = [];

  // Top-level *.md
  for (const entry of readdirSync(workspaceDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && entry.name.endsWith(".md")) {
      pushIfWithinSize(workspaceDir, entry.name, out);
    } else if (entry.isDirectory() && TOP_LEVEL_DIRS_TO_RECURSE.has(entry.name)) {
      walkDir(workspaceDir, entry.name, out);
    }
    // Implicit exclusions: memory/, compaction/, anything else
  }

  return out;
}

function walkDir(workspaceDir: string, relDir: string, out: ScopeFile[]): void {
  const absDir = join(workspaceDir, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isFile() && entry.name.endsWith(".md")) {
      pushIfWithinSize(workspaceDir, childRel, out);
    } else if (entry.isDirectory()) {
      walkDir(workspaceDir, childRel, out);
    }
  }
}

function pushIfWithinSize(workspaceDir: string, relPath: string, out: ScopeFile[]): void {
  const absPath = join(workspaceDir, relPath);
  let sizeBytes: number;
  try {
    sizeBytes = statSync(absPath).size;
  } catch {
    return;  // disappeared between readdir and stat
  }
  if (sizeBytes > MAX_FILE_BYTES) {
    console.warn(`[retrieval] skipping large file: ${relPath} (${sizeBytes}B)`);
    return;
  }
  out.push({ absPath, relPath, sizeBytes });
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/test-retrieval-scope.ts`
Expected: PASS, 8/8.

- [ ] **Step 5: Run typecheck**

Run: `npx tsc`
Expected: 0 errors.

- [ ] **Step 6: Commit**

```bash
git add src/retrieval/scope.ts tests/test-retrieval-scope.ts
git commit -m "feat(phase-4): retrieval scope enumeration"
```

---

## Task 3: Section parser

Pure function: `(text, filePath) → SectionRow[]`. No filesystem; tested with hand-crafted markdown strings.

**Files:**
- Create: `src/retrieval/parser.ts`
- Test: `tests/test-retrieval-parser.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/test-retrieval-parser.ts`:

```typescript
import { describe, it, expect } from "vitest";
import { splitMarkdownSections } from "../src/retrieval/parser.js";

describe("splitMarkdownSections", () => {
  it("splits on # / ## / ### headings", () => {
    const text = `# A
body of A

## B
body of B

### C
body of C

# D
body of D`;
    const rows = splitMarkdownSections(text, "test.md");
    expect(rows.map((r) => r.heading)).toEqual(["A", "B", "C", "D"]);
    expect(rows.map((r) => r.startLine)).toEqual([1, 4, 7, 10]);
  });

  it("includes nested children's bodies in parent section content", () => {
    const text = `## A
body of A

### B
body of B

## C
body of C`;
    const rows = splitMarkdownSections(text, "x.md");
    const a = rows.find((r) => r.heading === "A")!;
    const b = rows.find((r) => r.heading === "B")!;
    expect(a.content).toContain("body of A");
    expect(a.content).toContain("body of B");
    expect(a.content).toContain("### B");
    expect(b.content).toContain("body of B");
    expect(b.content).not.toContain("body of C");
  });

  it("emits a heading-only row for empty sections (preserves navigation)", () => {
    const text = `# A
## B
## C
body C`;
    const rows = splitMarkdownSections(text, "x.md");
    const b = rows.find((r) => r.heading === "B")!;
    expect(b).toBeDefined();
    expect(b.content.trim()).toBe("## B");
  });

  it("returns one row with heading '(file)' when there are no headings", () => {
    const text = `just some text\nmore text`;
    const rows = splitMarkdownSections(text, "x.md");
    expect(rows).toHaveLength(1);
    expect(rows[0].heading).toBe("(file)");
    expect(rows[0].headingPath).toBe("x.md");
    expect(rows[0].startLine).toBe(1);
    expect(rows[0].content).toBe(text);
  });

  it("returns a '(preamble)' synthetic section for content before first heading", () => {
    const text = `intro text
more intro

# A
body of A`;
    const rows = splitMarkdownSections(text, "x.md");
    const pre = rows[0];
    expect(pre.heading).toBe("(preamble)");
    expect(pre.headingPath).toBe("x.md > (preamble)");
    expect(pre.startLine).toBe(1);
    expect(pre.content).toContain("intro text");
    expect(pre.content).not.toContain("# A");
  });

  it("does not treat # inside fenced code blocks as a heading", () => {
    const text = `# Real heading
\`\`\`python
# this is a comment
def foo():
    pass
\`\`\`
after fence
## Another heading`;
    const rows = splitMarkdownSections(text, "x.md");
    expect(rows.map((r) => r.heading)).toEqual(["Real heading", "Another heading"]);
  });

  it("strips YAML frontmatter before parsing", () => {
    const text = `---
role: scout
customTools: [foo]
---
# Real Heading
body`;
    const rows = splitMarkdownSections(text, "x.md");
    expect(rows).toHaveLength(1);
    expect(rows[0].heading).toBe("Real Heading");
    expect(rows[0].content).toContain("body");
    expect(rows[0].content).not.toContain("role:");
  });

  it("builds heading_path breadcrumb across nested levels", () => {
    const text = `# Top
## Middle
### Leaf
body`;
    const rows = splitMarkdownSections(text, "x.md");
    const leaf = rows.find((r) => r.heading === "Leaf")!;
    expect(leaf.headingPath).toBe("x.md > Top > Middle > Leaf");
  });

  it("computes endLine correctly", () => {
    const text = `# A
line 2
line 3
# B
line 5`;
    const rows = splitMarkdownSections(text, "x.md");
    const a = rows.find((r) => r.heading === "A")!;
    const b = rows.find((r) => r.heading === "B")!;
    expect(a.startLine).toBe(1);
    expect(a.endLine).toBe(3);
    expect(b.startLine).toBe(4);
    expect(b.endLine).toBe(5);
  });

  it("handles deeply nested levels (#### and beyond)", () => {
    const text = `# H1
## H2
### H3
#### H4
##### H5
body`;
    const rows = splitMarkdownSections(text, "x.md");
    expect(rows.map((r) => r.heading)).toEqual(["H1", "H2", "H3", "H4", "H5"]);
    const h5 = rows.find((r) => r.heading === "H5")!;
    expect(h5.headingPath).toBe("x.md > H1 > H2 > H3 > H4 > H5");
  });

  it("handles empty file", () => {
    const rows = splitMarkdownSections("", "empty.md");
    expect(rows).toHaveLength(1);
    expect(rows[0].heading).toBe("(file)");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-retrieval-parser.ts`
Expected: FAIL with "Cannot find module '../src/retrieval/parser.js'".

- [ ] **Step 3: Implement parser.ts**

Create `src/retrieval/parser.ts`:

```typescript
/**
 * Pure markdown section parser for the retrieval indexer.
 *
 * Splits a markdown document into one row per heading (#, ##, ###, ...).
 * Handles code-fence safety, YAML frontmatter strip, preamble, no-headings,
 * and nested heading inclusion (parent content includes children's bodies).
 */

export interface SectionRow {
  filePath: string;
  heading: string;
  headingPath: string;
  startLine: number;
  endLine: number;
  content: string;
}

interface OpenSection {
  level: number;
  heading: string;
  startLine: number;  // 1-based
  startIdx: number;   // 0-based line array index where section begins
  parentPath: string[];
}

export function splitMarkdownSections(text: string, filePath: string): SectionRow[] {
  const stripped = stripFrontmatter(text);
  const allLines = stripped.text.split("\n");
  const lineOffset = stripped.offset;  // number of lines we skipped (frontmatter)

  // Detect headings while honoring code fences.
  type HeadingHit = { level: number; title: string; lineIdx: number };
  const hits: HeadingHit[] = [];
  let inFence = false;
  for (let i = 0; i < allLines.length; i++) {
    const line = allLines[i];
    const trimmed = line.trim();
    if (/^`{3,}/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (m) {
      hits.push({ level: m[1].length, title: m[2], lineIdx: i });
    }
  }

  if (hits.length === 0) {
    if (allLines.length === 1 && allLines[0] === "") {
      return [{
        filePath,
        heading: "(file)",
        headingPath: filePath,
        startLine: 1,
        endLine: 1,
        content: "",
      }];
    }
    return [{
      filePath,
      heading: "(file)",
      headingPath: filePath,
      startLine: 1,
      endLine: allLines.length,
      content: allLines.join("\n"),
    }];
  }

  const rows: SectionRow[] = [];

  // Preamble (content before first heading)
  if (hits[0].lineIdx > 0) {
    const preLines = allLines.slice(0, hits[0].lineIdx);
    rows.push({
      filePath,
      heading: "(preamble)",
      headingPath: `${filePath} > (preamble)`,
      startLine: 1 + lineOffset,
      endLine: hits[0].lineIdx + lineOffset,  // last line before first heading
      content: preLines.join("\n"),
    });
  }

  // Walk hits with a stack of open sections
  const stack: OpenSection[] = [];
  for (const hit of hits) {
    // Close any open sections at level >= hit.level
    while (stack.length > 0 && stack[stack.length - 1].level >= hit.level) {
      const closed = stack.pop()!;
      rows.push(closeSection(closed, hit.lineIdx - 1, allLines, filePath, lineOffset));
    }
    const parentPath = stack.map((s) => s.heading);
    stack.push({
      level: hit.level,
      heading: hit.title,
      startLine: hit.lineIdx + 1,
      startIdx: hit.lineIdx,
      parentPath,
    });
  }
  // Close remaining open sections at end of file
  while (stack.length > 0) {
    const closed = stack.pop()!;
    rows.push(closeSection(closed, allLines.length - 1, allLines, filePath, lineOffset));
  }

  // Sort rows by startLine for deterministic output (parent before child)
  rows.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
  return rows;
}

function closeSection(
  s: OpenSection,
  endIdx: number,
  allLines: string[],
  filePath: string,
  lineOffset: number,
): SectionRow {
  const sliceLines = allLines.slice(s.startIdx, endIdx + 1);
  const headingPath = [filePath, ...s.parentPath, s.heading].join(" > ");
  return {
    filePath,
    heading: s.heading,
    headingPath,
    startLine: s.startLine + lineOffset,
    endLine: endIdx + 1 + lineOffset,
    content: sliceLines.join("\n"),
  };
}

function stripFrontmatter(text: string): { text: string; offset: number } {
  const lines = text.split("\n");
  if (lines.length === 0 || lines[0].trim() !== "---") return { text, offset: 0 };
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      const remaining = lines.slice(i + 1).join("\n");
      return { text: remaining, offset: i + 1 };
    }
  }
  // Unterminated frontmatter — treat as no frontmatter
  return { text, offset: 0 };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/test-retrieval-parser.ts`
Expected: PASS, 11/11.

- [ ] **Step 5: Run typecheck**

Run: `npx tsc`
Expected: 0 errors.

- [ ] **Step 6: Commit**

```bash
git add src/retrieval/parser.ts tests/test-retrieval-parser.ts
git commit -m "feat(phase-4): markdown section parser for workspace indexer"
```

---

## Task 4: WorkspaceIndexer

The FTS5-backed indexer. Uses `better-sqlite3` (already a dep) via the same `createRequire` pattern as `MemoryManager`.

**Files:**
- Create: `src/retrieval/index.ts`
- Test: `tests/test-retrieval-indexer.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/test-retrieval-indexer.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceIndexer } from "../src/retrieval/index.js";

describe("WorkspaceIndexer", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-indexer-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function touch(rel: string, body: string): void {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }

  it("reindex() populates FTS over all scope files", () => {
    touch("SOUL.md", "# Welcome\nThe purpose of qdevBot is to measure quantum devices.");
    touch("agents/scout.md", "---\nrole: scout\n---\n# Scout\nThe scout role explores instruments.");
    const idx = new WorkspaceIndexer(dir);
    const r = idx.reindex();
    expect(r.filesIndexed).toBe(2);
    expect(r.sectionsIndexed).toBeGreaterThanOrEqual(2);
    const status = idx.status();
    expect(status.filesIndexed).toBe(2);
    expect(status.lastReindexAt).toBeGreaterThan(0);
    idx.close();
  });

  it("search() returns ranked results with snippet and matched terms", () => {
    touch("WORKFLOW.md", "# Phase 1\nUse the planner role for strategic plans.\n# Phase 2\nExecute measurements.");
    touch("AGENTS.md", "# Roles\nScout, planner, worker, analyst.");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    const results = idx.search("planner", 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].filePath).toMatch(/\.md$/);
    expect(results[0].matchedTerms).toContain("planner");
    expect(results[0].snippet.length).toBeGreaterThan(0);
    idx.close();
  });

  it("reindexIfStale() only reindexes changed files", () => {
    touch("A.md", "# A\nalpha content here");
    touch("B.md", "# B\nbeta content here");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();

    // No changes → reindexIfStale should report 0
    const r1 = idx.reindexIfStale();
    expect(r1.filesChanged).toBe(0);

    // Touch A.md with a future mtime
    const future = Date.now() / 1000 + 10;
    utimesSync(join(dir, "A.md"), future, future);
    writeFileSync(join(dir, "A.md"), "# A\nalpha modified");
    utimesSync(join(dir, "A.md"), future, future);

    const r2 = idx.reindexIfStale();
    expect(r2.filesChanged).toBe(1);
    const results = idx.search("modified", 5);
    expect(results.some((r) => r.filePath === "A.md")).toBe(true);
    idx.close();
  });

  it("reindexIfStale() removes rows for deleted files", () => {
    touch("A.md", "# A\nunique-sentinel-zzx");
    touch("B.md", "# B\nbeta content");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    expect(idx.search("unique-sentinel-zzx", 5)).toHaveLength(1);

    unlinkSync(join(dir, "A.md"));
    const r = idx.reindexIfStale();
    expect(r.filesChanged).toBeGreaterThanOrEqual(1);
    expect(idx.search("unique-sentinel-zzx", 5)).toHaveLength(0);
    idx.close();
  });

  it("falls back to LIKE search on FTS5 syntax error", () => {
    touch("SOUL.md", "# Soul\nsome text with quote: foo:bar\nand more");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    // ":" is not a valid FTS5 token in this position
    const results = idx.search("foo:bar(", 5);
    // Should not throw; either returns LIKE matches or empty array
    expect(Array.isArray(results)).toBe(true);
    idx.close();
  });

  it("close() releases the database handle", () => {
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    idx.close();
    // Should not throw on second close
    idx.close();
  });

  it("status() returns zeroes for an empty index", () => {
    const idx = new WorkspaceIndexer(dir);
    const status = idx.status();
    expect(status.filesIndexed).toBe(0);
    expect(status.sectionsIndexed).toBe(0);
    expect(status.lastReindexAt).toBeNull();
    idx.close();
  });

  it("constructor throws when workspaceDir does not exist", () => {
    const missing = join(dir, "nope");
    expect(() => new WorkspaceIndexer(missing)).toThrow();
  });

  it("emits workspace_reindex telemetry when trace provided", () => {
    touch("A.md", "# A\nalpha");
    const events: any[] = [];
    const trace = { recordWorkspaceReindex: (info: any) => events.push(info), recordSemSearch: () => {} } as any;
    const idx = new WorkspaceIndexer(dir, trace);
    idx.reindex();
    expect(events.length).toBe(1);
    expect(events[0].sections_total).toBeGreaterThan(0);
    idx.close();
  });

  it("emits sem_search telemetry when trace provided", () => {
    touch("A.md", "# A\npinch-off voltage");
    const events: any[] = [];
    const trace = { recordSemSearch: (info: any) => events.push(info), recordWorkspaceReindex: () => {} } as any;
    const idx = new WorkspaceIndexer(dir, trace);
    idx.reindex();
    idx.search("pinch", 5);
    expect(events.length).toBe(1);
    expect(events[0].query).toBe("pinch");
    idx.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-retrieval-indexer.ts`
Expected: FAIL with "Cannot find module '../src/retrieval/index.js'".

- [ ] **Step 3: Implement WorkspaceIndexer**

Create `src/retrieval/index.ts`:

```typescript
/**
 * WorkspaceIndexer — FTS5-backed search over ~/.qdevbot/workspace/ knowledge files.
 *
 * Mirrors the MemoryManager pattern: lazy SQLite handle via createRequire,
 * porter+unicode61 tokenizer, BM25 ranking, LIKE fallback on FTS syntax error.
 *
 * Key differences from MemoryManager:
 *   - Per-file mtime tracking (not blanket throttle): only reindex changed files.
 *   - Section-level rows (one per markdown heading) via splitMarkdownSections.
 *   - Workspace, not memory: scope is determined by enumerateScope().
 */

import { existsSync, statSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { enumerateScope } from "./scope.js";
import { splitMarkdownSections } from "./parser.js";
import type { TraceEmitter } from "../telemetry/trace.js";

const require = createRequire(import.meta.url);

export interface WorkspaceSearchResult {
  filePath: string;
  heading: string;
  headingPath: string;
  startLine: number;
  snippet: string;
  matchedTerms: string[];
  rank: number;
}

export interface WorkspaceIndexerStatus {
  filesIndexed: number;
  sectionsIndexed: number;
  lastReindexAt: number | null;
}

type BetterSqlite3Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
  transaction<T extends (...args: any[]) => unknown>(fn: T): T;
  close(): void;
};

type BetterSqlite3Constructor = new (path: string) => BetterSqlite3Database;

const HIGHLIGHT = "\u0001";  // U+0001 sentinel: cannot occur in markdown

export class WorkspaceIndexer {
  private workspaceDir: string;
  private db: BetterSqlite3Database | null = null;
  private trace?: TraceEmitter;

  constructor(workspaceDir: string, trace?: TraceEmitter) {
    if (!existsSync(workspaceDir)) {
      throw new Error(`Workspace directory not found: ${workspaceDir}`);
    }
    this.workspaceDir = workspaceDir;
    this.trace = trace;
  }

  reindex(): { filesIndexed: number; sectionsIndexed: number } {
    const t0 = Date.now();
    const db = this.getDb();
    db.exec("DELETE FROM workspace_fts; DELETE FROM file_meta;");

    let sections = 0;
    const files = enumerateScope(this.workspaceDir);
    const tx = db.transaction((scope: typeof files) => {
      for (const f of scope) {
        sections += this.indexFile(db, f.absPath, f.relPath);
      }
    });
    tx(files);

    this.setLastReindex(db, Date.now());
    if (this.trace) {
      this.trace.recordWorkspaceReindex({
        files_changed: files.length,
        sections_total: sections,
        latency_ms: Date.now() - t0,
      });
    }
    return { filesIndexed: files.length, sectionsIndexed: sections };
  }

  reindexIfStale(): { filesChanged: number } {
    const t0 = Date.now();
    const db = this.getDb();
    const files = enumerateScope(this.workspaceDir);
    const presentRel = new Set(files.map((f) => f.relPath));

    let changed = 0;

    // Step 1: reindex changed/new files
    const reindexFile = db.transaction((absPath: string, relPath: string) => {
      db.prepare("DELETE FROM workspace_fts WHERE file_path = ?").run(relPath);
      this.indexFile(db, absPath, relPath);
    });

    for (const f of files) {
      let mtimeMs: number;
      try {
        mtimeMs = statSync(f.absPath).mtimeMs;
      } catch {
        continue;
      }
      const row = db.prepare("SELECT mtime_ms FROM file_meta WHERE file_path = ?").get(f.relPath) as { mtime_ms?: number } | undefined;
      if (row && typeof row.mtime_ms === "number" && mtimeMs <= row.mtime_ms) continue;
      reindexFile(f.absPath, f.relPath);
      changed++;
    }

    // Step 2: drop rows for files that disappeared
    const allMeta = db.prepare("SELECT file_path FROM file_meta").all() as Array<{ file_path: string }>;
    for (const m of allMeta) {
      if (!presentRel.has(m.file_path)) {
        db.prepare("DELETE FROM workspace_fts WHERE file_path = ?").run(m.file_path);
        db.prepare("DELETE FROM file_meta WHERE file_path = ?").run(m.file_path);
        changed++;
      }
    }

    if (changed > 0) {
      const sectionsTotal = (db.prepare("SELECT COUNT(*) AS c FROM workspace_fts").get() as { c: number }).c;
      this.setLastReindex(db, Date.now());
      if (this.trace) {
        this.trace.recordWorkspaceReindex({
          files_changed: changed,
          sections_total: sectionsTotal,
          latency_ms: Date.now() - t0,
        });
      }
    }
    return { filesChanged: changed };
  }

  search(query: string, limit: number = 5): WorkspaceSearchResult[] {
    const t0 = Date.now();
    const db = this.getDb();
    this.reindexIfStale();

    let rows: Array<{
      file_path: string; heading: string; heading_path: string;
      start_line: number; snippet: string; hl: string; rank: number;
    }>;
    try {
      rows = db.prepare(
        `SELECT file_path, heading, heading_path, start_line,
                snippet(workspace_fts, 4, '<mark>', '</mark>', '…', 30) AS snippet,
                highlight(workspace_fts, 4, ?, ?) AS hl,
                rank
         FROM workspace_fts
         WHERE workspace_fts MATCH ?
         ORDER BY rank
         LIMIT ?`
      ).all(HIGHLIGHT, HIGHLIGHT, query, limit) as typeof rows;
    } catch (err) {
      console.warn(`[retrieval] FTS5 syntax error, falling back to LIKE: ${(err as Error).message}`);
      rows = this.fallbackLike(db, query, limit);
    }

    const results = rows.map((r) => ({
      filePath: r.file_path,
      heading: r.heading,
      headingPath: r.heading_path,
      startLine: r.start_line,
      snippet: r.snippet,
      matchedTerms: extractMatchedTerms(r.hl),
      rank: r.rank,
    }));

    if (this.trace) {
      this.trace.recordSemSearch({
        query,
        results: results.length,
        latency_ms: Date.now() - t0,
      });
    }
    return results;
  }

  status(): WorkspaceIndexerStatus {
    const db = this.getDb();
    const files = (db.prepare("SELECT COUNT(*) AS c FROM file_meta").get() as { c: number }).c;
    const sections = (db.prepare("SELECT COUNT(*) AS c FROM workspace_fts").get() as { c: number }).c;
    const last = db.prepare("SELECT value FROM index_meta WHERE key = 'last_reindex_at'").get() as { value?: string } | undefined;
    return {
      filesIndexed: files,
      sectionsIndexed: sections,
      lastReindexAt: last?.value ? parseInt(last.value, 10) : null,
    };
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  // --- Private helpers ---

  private indexFile(db: BetterSqlite3Database, absPath: string, relPath: string): number {
    let body: string;
    let mtimeMs: number;
    try {
      body = readFileSync(absPath, "utf-8");
      mtimeMs = statSync(absPath).mtimeMs;
    } catch {
      return 0;
    }
    const sections = splitMarkdownSections(body, relPath);
    const insert = db.prepare(
      "INSERT INTO workspace_fts (file_path, heading, heading_path, start_line, content) VALUES (?, ?, ?, ?, ?)",
    );
    for (const s of sections) {
      insert.run(s.filePath, s.heading, s.headingPath, s.startLine, s.content);
    }
    db.prepare(
      "INSERT OR REPLACE INTO file_meta (file_path, mtime_ms, section_count) VALUES (?, ?, ?)",
    ).run(relPath, mtimeMs, sections.length);
    return sections.length;
  }

  private fallbackLike(db: BetterSqlite3Database, query: string, limit: number): Array<{
    file_path: string; heading: string; heading_path: string;
    start_line: number; snippet: string; hl: string; rank: number;
  }> {
    const rows = db.prepare(
      `SELECT file_path, heading, heading_path, start_line,
              substr(content, 1, 200) AS snippet,
              '' AS hl,
              0 AS rank
       FROM workspace_fts
       WHERE content LIKE ?
       LIMIT ?`,
    ).all(`%${query}%`, limit) as Array<{
      file_path: string; heading: string; heading_path: string;
      start_line: number; snippet: string; hl: string; rank: number;
    }>;
    return rows;
  }

  private setLastReindex(db: BetterSqlite3Database, epoch: number): void {
    db.prepare(
      "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('last_reindex_at', ?)",
    ).run(String(epoch));
  }

  private getDb(): BetterSqlite3Database {
    if (!this.db) {
      const Database = require("better-sqlite3") as BetterSqlite3Constructor;
      const dbPath = join(this.workspaceDir, "index.sqlite");
      this.db = new Database(dbPath);
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE VIRTUAL TABLE IF NOT EXISTS workspace_fts USING fts5(
          file_path UNINDEXED,
          heading UNINDEXED,
          heading_path UNINDEXED,
          start_line UNINDEXED,
          content,
          tokenize = 'porter unicode61'
        );
        CREATE TABLE IF NOT EXISTS file_meta (
          file_path TEXT PRIMARY KEY,
          mtime_ms INTEGER NOT NULL,
          section_count INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS index_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    }
    return this.db;
  }
}

function extractMatchedTerms(hl: string): string[] {
  if (!hl) return [];
  const parts = hl.split(HIGHLIGHT);
  const terms = new Set<string>();
  for (let i = 1; i < parts.length; i += 2) {
    const term = parts[i].toLowerCase().trim();
    if (term) terms.add(term);
  }
  return Array.from(terms).sort();
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/test-retrieval-indexer.ts`
Expected: PASS, 9/9.

- [ ] **Step 5: Run typecheck and full suite**

Run: `npx tsc && npx vitest run --reporter=basic`
Expected: 0 TS errors; 949+/949+ tests pass.

- [ ] **Step 6: Commit**

```bash
git add src/retrieval/index.ts tests/test-retrieval-indexer.ts
git commit -m "feat(phase-4): WorkspaceIndexer — FTS5 search over workspace knowledge"
```

---

## Task 5: `sem_search` tool

Wraps the indexer in a `ToolDefinition`. Same pattern as `memory_search`.

**Files:**
- Create: `src/tools/sem-search.ts`
- Test: `tests/test-sem-search-tool.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/test-sem-search-tool.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceIndexer } from "../src/retrieval/index.js";
import { createSemSearchTool } from "../src/tools/sem-search.js";

describe("sem_search tool", () => {
  let dir: string;
  let indexer: WorkspaceIndexer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-semtool-"));
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "WORKFLOW.md"), "# Phase 1\nUse the planner role to design measurements.");
    writeFileSync(join(dir, "agents/scout.md"), "---\nrole: scout\n---\n# Scout\nThe scout explores instruments.");
    indexer = new WorkspaceIndexer(dir);
    indexer.reindex();
  });

  afterEach(() => {
    indexer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns ToolDefinition with name 'sem_search'", () => {
    const tool = createSemSearchTool(indexer);
    expect(tool.name).toBe("sem_search");
    expect(tool.label).toBe("Workspace Search");
    expect(tool.description.length).toBeGreaterThan(20);
  });

  it("execute() returns results envelope on a successful query", async () => {
    const tool = createSemSearchTool(indexer);
    const out = await tool.execute("call-1", { query: "planner" });
    const text = (out.content[0] as { text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.total).toBeGreaterThan(0);
    expect(parsed.results[0]).toMatchObject({
      path: expect.any(String),
      line: expect.any(Number),
      heading: expect.any(String),
      snippet: expect.any(String),
      matched_terms: expect.any(Array),
    });
  });

  it("respects limit parameter", async () => {
    writeFileSync(join(dir, "WORKFLOW.md"), `# A\nplanner one\n# B\nplanner two\n# C\nplanner three`);
    indexer.reindex();
    const tool = createSemSearchTool(indexer);
    const out = await tool.execute("call-2", { query: "planner", limit: 2 });
    const parsed = JSON.parse((out.content[0] as { text: string }).text);
    expect(parsed.total).toBe(2);
  });

  it("returns total: 0 envelope when no matches", async () => {
    const tool = createSemSearchTool(indexer);
    const out = await tool.execute("call-3", { query: "zzz-nonexistent-zzz" });
    const parsed = JSON.parse((out.content[0] as { text: string }).text);
    expect(parsed.total).toBe(0);
    expect(parsed.results).toEqual([]);
  });

  it("default limit is 5 when omitted", async () => {
    let body = "";
    for (let i = 0; i < 10; i++) body += `# Section ${i}\nplanner content ${i}\n`;
    writeFileSync(join(dir, "WORKFLOW.md"), body);
    indexer.reindex();
    const tool = createSemSearchTool(indexer);
    const out = await tool.execute("call-4", { query: "planner" });
    const parsed = JSON.parse((out.content[0] as { text: string }).text);
    expect(parsed.total).toBeLessThanOrEqual(5);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-sem-search-tool.ts`
Expected: FAIL with "Cannot find module '../src/tools/sem-search.js'".

- [ ] **Step 3: Implement sem-search.ts**

Create `src/tools/sem-search.ts`:

```typescript
/**
 * sem_search tool: searches workspace knowledge files via WorkspaceIndexer.
 *
 * Returns ranked sections with path, line, heading, snippet, matched_terms.
 * Use for "how do I X" / "where is Y documented" queries against the workspace.
 * For regex over arbitrary code at cwd, use fs_search instead.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { WorkspaceIndexer } from "../retrieval/index.js";

export function createSemSearchTool(indexer: WorkspaceIndexer): ToolDefinition {
  const params = Type.Object({
    query: Type.String({
      description: "Free-text query. FTS5 syntax allowed (AND, OR, \"phrase\", prefix*).",
    }),
    limit: Type.Optional(Type.Integer({
      minimum: 1,
      maximum: 20,
      description: "Max results. Default 5.",
    })),
  });

  return {
    name: "sem_search",
    label: "Workspace Search",
    description:
      "Search workspace knowledge files by content (BM25 ranking over markdown sections). " +
      "Indexes ~/.qdevbot/workspace/*.md, agents/, skills/. Returns ranked sections with " +
      "path, line, snippet, matched terms. Use for 'how do I X' / 'where is Y documented' " +
      "questions. For regex over arbitrary code, use fs_search instead.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const limit = p.limit ?? 5;
      const results = indexer.search(p.query, limit);
      const payload = {
        results: results.map((r) => ({
          path: r.filePath,
          line: r.startLine,
          heading: r.headingPath,
          snippet: r.snippet,
          matched_terms: r.matchedTerms,
        })),
        total: results.length,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        details: {},
      };
    },
  } as ToolDefinition;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/test-sem-search-tool.ts`
Expected: PASS, 5/5.

- [ ] **Step 5: Commit**

```bash
git add src/tools/sem-search.ts tests/test-sem-search-tool.ts
git commit -m "feat(phase-4): sem_search tool wrapping WorkspaceIndexer"
```

---

## Task 6: Tools registry wiring

Thread the indexer through `createCustomTools` so the `sem_search` tool is registered when an indexer is provided.

**Files:**
- Modify: `src/tools/index.ts`

- [ ] **Step 1: Update the imports**

In `src/tools/index.ts`, after the existing `createMemorySaveTool, createMemorySearchTool` import block (~line 30), add:

```typescript
import { createSemSearchTool } from "./sem-search.js";
import type { WorkspaceIndexer } from "../retrieval/index.js";
```

- [ ] **Step 2: Extend `createCustomTools` signature**

Find the `createCustomTools` function (currently `~line 83`). Add a new optional parameter `indexer?: WorkspaceIndexer | null` between `memoryManager` and `bgConfig`:

```typescript
export function createCustomTools(
  cwd: string,
  toolsConfig: ToolsConfig,
  hooksConfig: HooksConfig,
  snapshots: SnapshotMap,
  adapter: InstrMCPAdapter | null,
  memoryManager: MemoryManager,
  indexer: WorkspaceIndexer | null,           // <-- new
  bgConfig?: BackgroundWrapConfig,
  orchestrator?: DelegateOrchestrator | null,
  roles?: Map<string, RoleConfig> | null,
  planningTools?: PlanningTools | null,
  trace?: TraceEmitter,
): ToolDefinition[] {
```

- [ ] **Step 3: Push the tool conditionally**

Inside `createCustomTools`, after the `wrap(createMemorySearchTool(memoryManager))` line, add:

```typescript
    wrap(createMemorySaveTool(memoryManager)),
    wrap(createMemorySearchTool(memoryManager)),
    ...(indexer ? [wrap(createSemSearchTool(indexer))] : []),
  ];
```

(The `...(indexer ? [...] : [])` spread keeps the array literal clean. Place it as the last entry inside the `tools` array literal, then keep the closing `];`.)

- [ ] **Step 4: Re-export createSemSearchTool**

At the bottom of the file (after `export { createMemorySaveTool, createMemorySearchTool } from "./memory.js";`), add:

```typescript
export { createSemSearchTool } from "./sem-search.js";
```

- [ ] **Step 5: Run typecheck**

Run: `npx tsc`
Expected: ERRORS in `src/agent.ts` because the `createCustomTools` call there now has a new positional argument. We fix this in Task 7.

- [ ] **Step 6: Commit**

```bash
git add src/tools/index.ts
git commit -m "feat(phase-4): wire createSemSearchTool into createCustomTools"
```

---

## Task 7: agent.ts wiring

Instantiate `WorkspaceIndexer` in `createQdevBotSession`, pass it to `createCustomTools`, expose it via `getWorkspaceIndexer()`, and close it on dispose. Add to the `QdevBotSession` interface.

**Files:**
- Modify: `src/agent.ts`

- [ ] **Step 1: Add the import**

After the existing `import { MemoryManager } from "./memory/index.js";` line, add:

```typescript
import { WorkspaceIndexer } from "./retrieval/index.js";
```

- [ ] **Step 2: Extend `QdevBotSession` interface**

Inside `export interface QdevBotSession { ... }`, after the `subagentRunner: SubagentRunner | null;` line, add:

```typescript
  /** Workspace search indexer — null when workspace dir is unavailable. */
  workspaceIndexer: WorkspaceIndexer | null;
  /** Get the workspace indexer (lazy access for slash commands). */
  getWorkspaceIndexer: () => WorkspaceIndexer | null;
```

- [ ] **Step 3: Instantiate the indexer**

After the line `const memoryManager = new MemoryManager(memoryDir);` (~line 229), add:

```typescript
  let workspaceIndexer: WorkspaceIndexer | null = null;
  try {
    workspaceIndexer = new WorkspaceIndexer(workspaceDir, opts.trace);
  } catch (err: any) {
    console.warn(`[retrieval] indexer unavailable: ${err.message}`);
  }
```

- [ ] **Step 4: Pass `workspaceIndexer` to `createCustomTools`**

Find the `createCustomTools(...)` call (~line 261). Add `workspaceIndexer` as the new positional argument between `memoryManager` and `bgConfig`:

```typescript
  const customTools = createCustomTools(
    cwd,
    toolsConfig,
    hooksConfig,
    snapshots,
    instrMCPAdapter,
    memoryManager,
    workspaceIndexer,                       // <-- new
    bgConfig,
    delegateOrchestrator,
    subagentRunner?.getRoles() ?? null,
    planning.tools,
    opts.trace,
  );
```

- [ ] **Step 5: Close the indexer on dispose**

Inside the `dispose` function (~line 372), after `session.dispose();`, add:

```typescript
  async function dispose(): Promise<void> {
    session.dispose();
    if (bgManager) bgManager.dispose();
    if (bgSignal) bgSignal.dispose();
    if (workspaceIndexer) workspaceIndexer.close();
    if (instrMCPAdapter) {
      await instrMCPAdapter.disconnect();
    }
  }
```

- [ ] **Step 6: Expose in the return object**

In the `return { session, ... }` block at the bottom of `createQdevBotSession` (~line 381), add the two new fields:

```typescript
  return {
    session,
    sessionManager,
    config,
    compactionConfig,
    instrMCPAdapter,
    bgManager,
    bgSignal,
    todoManager,
    subagentRunner,
    workspaceDir,
    workspaceIndexer,                       // <-- new
    getWorkspaceIndexer: () => workspaceIndexer,    // <-- new
    getContextUsage,
    compact: compactSession,
    dispose,
    trace: opts.trace,
  };
```

- [ ] **Step 7: Run typecheck and tests**

Run: `npx tsc && npx vitest run --reporter=basic`
Expected: 0 TS errors; all tests still passing (existing 927 + Tasks 1–5 new tests).

- [ ] **Step 8: Commit**

```bash
git add src/agent.ts
git commit -m "feat(phase-4): wire WorkspaceIndexer into QdevBotSession"
```

---

## Task 8: `qdevbot index` CLI subcommand

Add argv parsing for the `index` positional and the `--status` flag, plus the `runIndex` handler.

**Files:**
- Modify: `src/cli.ts`
- Test: `tests/test-cli-index.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/test-cli-index.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cliPath = resolve(__dirname, "../dist/cli.js");

describe("qdevbot index CLI", () => {
  let homeDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "qdev-cli-index-"));
    // Create a minimal ~/.qdevbot/ structure to pass isInitialized()
    mkdirSync(join(homeDir, ".qdevbot/config"), { recursive: true });
    mkdirSync(join(homeDir, ".qdevbot/workspace/agents"), { recursive: true });
    writeFileSync(join(homeDir, ".qdevbot/config/model.json"), "{}");
    writeFileSync(join(homeDir, ".qdevbot/workspace/SOUL.md"), "# SOUL\nI am qdevBot.");
    writeFileSync(join(homeDir, ".qdevbot/workspace/agents/scout.md"), "---\nrole: scout\n---\n# Scout\nI explore.");
    env = { ...process.env, HOME: homeDir };
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("'qdevbot index' rebuilds the index", () => {
    if (!existsSync(cliPath)) return;  // skip if not built
    const out = execFileSync("node", [cliPath, "index"], { env, encoding: "utf8" });
    expect(out).toMatch(/Indexed \d+ files, \d+ sections in \d+ms/);
    expect(existsSync(join(homeDir, ".qdevbot/workspace/index.sqlite"))).toBe(true);
  });

  it("'qdevbot index --status' shows stats", () => {
    if (!existsSync(cliPath)) return;
    // First build
    execFileSync("node", [cliPath, "index"], { env, encoding: "utf8" });
    // Then status
    const out = execFileSync("node", [cliPath, "index", "--status"], { env, encoding: "utf8" });
    expect(out).toContain("Workspace index:");
    expect(out).toContain("Files indexed:");
    expect(out).toContain("Sections indexed:");
    expect(out).toContain("Last reindex:");
    expect(out).not.toContain("never");
  });

  it("'qdevbot index --status' on fresh dir reports 'never'", () => {
    if (!existsSync(cliPath)) return;
    const out = execFileSync("node", [cliPath, "index", "--status"], { env, encoding: "utf8" });
    expect(out).toContain("Last reindex:     never");
    expect(out).toMatch(/Files indexed:\s+0/);
    expect(out).toMatch(/Sections indexed:\s+0/);
  });

  it("'qdevbot index' fails when ~/.qdevbot/ does not exist", () => {
    if (!existsSync(cliPath)) return;
    const empty = mkdtempSync(join(tmpdir(), "qdev-empty-"));
    try {
      let threw = false;
      try {
        execFileSync("node", [cliPath, "index"], { env: { ...process.env, HOME: empty }, encoding: "utf8" });
      } catch (e: any) {
        threw = true;
        expect(e.status).toBe(1);
        expect(e.stderr || e.message).toContain("run 'qdevbot onboard' first");
      }
      expect(threw).toBe(true);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsc && npx vitest run tests/test-cli-index.ts`
Expected: FAIL — `qdevbot index` command not recognised yet (CLI prints help text or treats it as invalid).

- [ ] **Step 3: Extend CLIArgs and parseArgs**

In `src/cli.ts`, find the `interface CLIArgs` (~line 19). Add the index-related fields:

```typescript
interface CLIArgs {
  mode: "interactive" | "json" | "rpc";
  message?: string;
  model?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  cwd: string;
  command: "run" | "onboard" | "setup" | "uninstall" | "help" | "index";
  sessionId?: string;
  plain?: boolean;
  profile?: Profile;
  indexAction?: "rebuild" | "status";
}
```

In `parseArgs()`, add a case for `--status` inside the switch:

```typescript
      case "--status":
        args.indexAction = "status";
        break;
      case "index":
        args.command = "index";
        if (args.indexAction === undefined) args.indexAction = "rebuild";
        break;
```

(Place these inside the existing `switch (arg) { ... }` alongside `case "onboard":`.)

- [ ] **Step 4: Update help text**

Inside `printHelp()`, in the Usage block, after the `qdevbot uninstall` line add:

```
  qdevbot index                   Rebuild workspace search index from scratch
  qdevbot index --status          Show index stats (files, sections, last update)
```

- [ ] **Step 5: Add the `runIndex` handler**

After `runUninstall` and before `runSetup` (or wherever fits the file order), add:

```typescript
/**
 * Build or inspect the workspace search index.
 */
async function runIndex(args: CLIArgs): Promise<void> {
  if (!isInitialized()) {
    console.error("Error: ~/.qdevbot/ not found. Run 'qdevbot onboard' first.");
    process.exit(1);
  }
  const { WorkspaceIndexer } = await import("./retrieval/index.js");
  const { getWorkspaceDir } = await import("./config.js");
  const workspaceDir = getWorkspaceDir();
  const indexer = new WorkspaceIndexer(workspaceDir);

  try {
    if (args.indexAction === "status") {
      const s = indexer.status();
      console.log(`Workspace index: ${workspaceDir}/index.sqlite`);
      console.log(`  Files indexed:    ${s.filesIndexed}`);
      console.log(`  Sections indexed: ${s.sectionsIndexed}`);
      console.log(
        `  Last reindex:     ${s.lastReindexAt ? new Date(s.lastReindexAt).toISOString() : "never"}`,
      );
    } else {
      const t0 = Date.now();
      const r = indexer.reindex();
      console.log(`Indexed ${r.filesIndexed} files, ${r.sectionsIndexed} sections in ${Date.now() - t0}ms.`);
    }
  } finally {
    indexer.close();
  }
}
```

(Note: `getWorkspaceDir` is already imported at the top of the file via `import { initializeUserDir, isInitialized, getQdevBotDir, ... }`. Verify the import line includes it; if not, add it. The dynamic `await import(...)` for `WorkspaceIndexer` keeps cold-start cost off the interactive path.)

- [ ] **Step 6: Wire in `main()` switch**

Inside the `switch (args.command) { ... }` (~line 376), before the `case "run":` line, add:

```typescript
    case "index":
      await runIndex(args);
      break;
```

- [ ] **Step 7: Build and run tests**

Run: `npx tsc && npx vitest run tests/test-cli-index.ts`
Expected: PASS, 4/4.

- [ ] **Step 8: Run full suite**

Run: `npx vitest run --reporter=basic`
Expected: 949+/949+ tests pass; 0 TS errors.

- [ ] **Step 9: Commit**

```bash
git add src/cli.ts tests/test-cli-index.ts
git commit -m "feat(phase-4): qdevbot index CLI subcommand (rebuild + --status)"
```

---

## Task 9: Slash command formatters

Add `/index` and `/search` to the registry, plus `formatIndexText` and `formatSearchText` helpers in `src/tui/commands.ts`.

**Files:**
- Modify: `src/tui/commands.ts`
- Test: `tests/test-slash-index-search.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/test-slash-index-search.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceIndexer } from "../src/retrieval/index.js";
import { formatIndexText, formatSearchText, SLASH_COMMANDS } from "../src/tui/commands.js";

describe("slash commands /index and /search", () => {
  let dir: string;
  let indexer: WorkspaceIndexer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-slash-"));
    mkdirSync(join(dir, ".qdevbot/workspace/agents"), { recursive: true });
    writeFileSync(join(dir, ".qdevbot/workspace/SOUL.md"), "# SOUL\nThe planner role designs measurements.");
    writeFileSync(join(dir, ".qdevbot/workspace/agents/scout.md"), "---\nrole: scout\n---\n# Scout\nThe scout role explores.");
    process.env.HOME = dir;  // so getWorkspaceDir returns this path
    indexer = new WorkspaceIndexer(join(dir, ".qdevbot/workspace"));
    indexer.reindex();
  });

  afterEach(() => {
    indexer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("registers /index and /search in SLASH_COMMANDS", () => {
    const names = SLASH_COMMANDS.map((c) => c.name);
    expect(names).toContain("/index");
    expect(names).toContain("/search");
  });

  it("formatIndexText() defaults to status", () => {
    const out = formatIndexText(indexer);
    expect(out).toContain("Workspace Index");
    expect(out).toContain("**Files:**");
    expect(out).toContain("**Sections:**");
    expect(out).toContain("**Last reindex:**");
  });

  it("formatIndexText('rebuild') rebuilds and reports", () => {
    const out = formatIndexText(indexer, "rebuild");
    expect(out).toMatch(/Rebuilt index: \d+ files, \d+ sections in \d+ms/);
  });

  it("formatIndexText() with unknown subcommand notes it then shows status", () => {
    const out = formatIndexText(indexer, "foo");
    expect(out).toContain("Unknown subcommand 'foo'");
    expect(out).toContain("Workspace Index");
  });

  it("formatSearchText('') returns usage hint", () => {
    const out = formatSearchText(indexer, "");
    expect(out).toContain("Usage:");
    expect(out).toContain("/search <query>");
  });

  it("formatSearchText(query) returns markdown with hits", () => {
    const out = formatSearchText(indexer, "planner");
    expect(out).toContain("## Search: planner");
    expect(out.toLowerCase()).toContain("planner");
  });

  it("formatSearchText(query) returns 'No matches' when empty", () => {
    const out = formatSearchText(indexer, "zzz-nonexistent-zzz");
    expect(out).toContain("No matches for: zzz-nonexistent-zzz");
  });

  it("formatSearchText converts <mark> to **bold**", () => {
    const out = formatSearchText(indexer, "planner");
    expect(out).not.toContain("<mark>");
    expect(out).not.toContain("</mark>");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-slash-index-search.ts`
Expected: FAIL — `formatIndexText` and `formatSearchText` not exported.

- [ ] **Step 3: Add SLASH_COMMANDS entries**

In `src/tui/commands.ts`, find `SLASH_COMMANDS` (~line 19). Add two entries:

```typescript
export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "/exit", aliases: [], description: "Exit qdevBot" },
  { name: "/help", aliases: [], description: "Show available commands" },
  { name: "/clear", aliases: [], description: "Clear conversation" },
  { name: "/memory", aliases: [], description: "Show workspace memory" },
  { name: "/context", aliases: [], description: "Show agent context" },
  { name: "/compact", aliases: [], description: "Compact conversation context" },
  { name: "/mcp", aliases: [], description: "instrMCP status and tools" },
  { name: "/model", aliases: [], description: "Show or change model and thinking level" },
  { name: "/instrmcp-config", aliases: ["/params"], description: "Configure instrMCP parameter visibility" },
  { name: "/index", aliases: [], description: "Manage workspace search index (status, rebuild)" },
  { name: "/search", aliases: [], description: "Search workspace knowledge files" },
];
```

- [ ] **Step 4: Add the WorkspaceIndexer import**

At the top of `src/tui/commands.ts`, after the existing imports, add:

```typescript
import type { WorkspaceIndexer } from "../retrieval/index.js";
```

- [ ] **Step 5: Implement `formatIndexText`**

At the bottom of `src/tui/commands.ts`, before any trailing `// ---` separators, add:

```typescript
/**
 * Format the /index slash command output (status / rebuild / unknown subcommand).
 */
export function formatIndexText(
  indexer: WorkspaceIndexer,
  subcommand?: string,
): string {
  const sub = (subcommand || "").trim();

  if (sub === "rebuild") {
    const t0 = Date.now();
    const r = indexer.reindex();
    return `Rebuilt index: ${r.filesIndexed} files, ${r.sectionsIndexed} sections in ${Date.now() - t0}ms.`;
  }

  // status (also handles unknown subcommand and empty)
  const s = indexer.status();
  const header = sub && sub !== "status"
    ? [`Unknown subcommand '${sub}'; showing status.`, ""]
    : [];
  const lines = [
    ...header,
    "## Workspace Index",
    "",
    `**Path:** ${getWorkspaceDir()}/index.sqlite`,
    `**Files:** ${s.filesIndexed}`,
    `**Sections:** ${s.sectionsIndexed}`,
    `**Last reindex:** ${s.lastReindexAt ? new Date(s.lastReindexAt).toISOString() : "never"}`,
    "",
    "### Subcommands",
    "- `/index` — show this status",
    "- `/index rebuild` — full rebuild from scratch",
  ];
  return lines.join("\n");
}
```

- [ ] **Step 6: Implement `formatSearchText`**

After `formatIndexText`, add:

```typescript
/**
 * Format the /search slash command output (inline retrieval, no LLM turn).
 */
export function formatSearchText(
  indexer: WorkspaceIndexer,
  query: string,
): string {
  const trimmed = query.trim();
  if (!trimmed) {
    return "Usage: `/search <query>` — searches ~/.qdevbot/workspace/ knowledge files.";
  }
  const results = indexer.search(trimmed, 10);
  if (results.length === 0) {
    return `No matches for: ${trimmed}`;
  }
  const lines = [`## Search: ${trimmed}`, ""];
  for (const r of results) {
    lines.push(`### ${r.headingPath} _(line ${r.startLine})_`);
    lines.push(r.snippet.replace(/<mark>/g, "**").replace(/<\/mark>/g, "**"));
    if (r.matchedTerms.length > 0) {
      lines.push(`*matched: ${r.matchedTerms.join(", ")}*`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
```

- [ ] **Step 7: Run tests to verify they pass**

Run: `npx vitest run tests/test-slash-index-search.ts`
Expected: PASS, 8/8.

- [ ] **Step 8: Run typecheck and full suite**

Run: `npx tsc && npx vitest run --reporter=basic`
Expected: 0 errors; full suite green.

- [ ] **Step 9: Commit**

```bash
git add src/tui/commands.ts tests/test-slash-index-search.ts
git commit -m "feat(phase-4): /index and /search slash command formatters"
```

---

## Task 10: App.tsx slash branches

Wire the two new slash commands into the App reducer, mirroring the `/compact` and `/mcp` patterns.

**Files:**
- Modify: `src/tui/App.tsx`

- [ ] **Step 1: Update the import**

Find the existing import line (`~line 19`):

```typescript
import { isQuitCommand, formatHelpText, formatMemoryText, formatContextText, buildContextSections, formatMCPText, formatModelText } from "./commands.js";
```

Replace it with:

```typescript
import { isQuitCommand, formatHelpText, formatMemoryText, formatContextText, buildContextSections, formatMCPText, formatModelText, formatIndexText, formatSearchText } from "./commands.js";
```

- [ ] **Step 2: Add the `/index` branch**

Find the `/compact` branch (~line 387). Right after that branch's closing `}`, add:

```typescript
        if (text === "/index" || text.startsWith("/index ")) {
          const indexer = botSession.getWorkspaceIndexer();
          if (!indexer) {
            dispatch({ type: "SYSTEM_MESSAGE", text: "Workspace indexer not available." });
            return;
          }
          const sub = text === "/index" ? "" : text.slice("/index ".length);
          dispatch({ type: "SYSTEM_MESSAGE", text: formatIndexText(indexer, sub) });
          return;
        }
```

- [ ] **Step 3: Add the `/search` branch**

Right after the `/index` branch, add:

```typescript
        if (text === "/search" || text.startsWith("/search ")) {
          const indexer = botSession.getWorkspaceIndexer();
          if (!indexer) {
            dispatch({ type: "SYSTEM_MESSAGE", text: "Workspace indexer not available." });
            return;
          }
          const query = text === "/search" ? "" : text.slice("/search ".length);
          dispatch({ type: "SYSTEM_MESSAGE", text: formatSearchText(indexer, query) });
          return;
        }
```

- [ ] **Step 4: Run typecheck and full suite**

Run: `npx tsc && npx vitest run --reporter=basic`
Expected: 0 errors; full suite green (no new tests in this task — App.tsx is exercised manually).

- [ ] **Step 5: Commit**

```bash
git add src/tui/App.tsx
git commit -m "feat(phase-4): wire /index and /search slash commands in App.tsx"
```

---

## Task 11: Workspace template integration

Add `sem_search` to read-oriented agents' frontmatter, document it in `TOOLS.md`, mention it in `AGENTS.md` and `SOUL.md`.

**Files:**
- Modify: `workspace/agents/scout.md`
- Modify: `workspace/agents/worker.md`
- Modify: `workspace/agents/analyst.md`
- Modify: `workspace/agents/qdev-research.md`
- Modify: `workspace/TOOLS.md`
- Modify: `workspace/AGENTS.md`
- Modify: `workspace/SOUL.md`

- [ ] **Step 1: Update scout.md frontmatter**

Read `workspace/agents/scout.md`. Find the `customTools:` line in the frontmatter. Append `sem_search` to the array:

```yaml
customTools: [instrmcp, safety_check, memory_search, sem_search, submit_result]
```

- [ ] **Step 2: Update worker.md frontmatter**

Read `workspace/agents/worker.md`. Update the `customTools:` line:

```yaml
customTools: [instrmcp, safety_check, memory_search, sem_search, submit_result]
```

- [ ] **Step 3: Update analyst.md frontmatter**

Read `workspace/agents/analyst.md`. Update the `customTools:` line:

```yaml
customTools: [patch, multi_patch, fs_search, find_files, instrmcp, safety_check, memory_search, sem_search, submit_result]
```

- [ ] **Step 4: Update qdev-research.md frontmatter**

Read `workspace/agents/qdev-research.md`. Update the `customTools:` line:

```yaml
customTools: [instrmcp, memory_search, sem_search, fs_search, find_files, submit_result]
```

- [ ] **Step 5: Document `sem_search` in TOOLS.md**

In `workspace/TOOLS.md`, find the existing entry covering `fs_search` and `find_files`. After it, add a `sem_search` row in whatever table or section format the file uses. The shape (matching style):

```markdown
### `sem_search`

Workspace knowledge search via FTS5 over markdown sections of `~/.qdevbot/workspace/`.

**Args:** `query: string`, `limit?: int (default 5, max 20)`.
**Returns:** `{results: [{path, line, heading, snippet, matched_terms}], total}`.

Use for: "how do I X" / "where is Y documented" / "what is the procedure for Z" — anything you'd ask of the SOUL/AGENTS/WORKFLOW/SAFETY/INSTRUMENTS docs or the agent role files.

Distinct from:
- `fs_search` — regex over your project at cwd.
- `find_files` — glob over cwd.
- `memory_search` — past memories you saved (separate index).
```

- [ ] **Step 6: Mention sem_search in AGENTS.md**

In `workspace/AGENTS.md`, find the section listing tools or capabilities. Add one line:

```markdown
- `sem_search` — search workspace knowledge files (workflow, safety, instrument docs, agent roles) by content. Use when you need to recall how something is documented before asking the user.
```

- [ ] **Step 7: Mention sem_search in SOUL.md**

In `workspace/SOUL.md`, find a paragraph describing what tools you have available. Add a brief mention of `sem_search` there if such a paragraph exists, otherwise add a single sentence at the most natural spot. Example:

```markdown
You can search the workspace knowledge files with `sem_search` to recall procedures, safety constraints, and role definitions before acting.
```

(Keep both AGENTS.md and SOUL.md edits surgical — single-sentence additions, not paragraphs.)

- [ ] **Step 8: Run typecheck and full suite**

Run: `npx tsc && npx vitest run --reporter=basic`
Expected: 0 errors; full suite green.

- [ ] **Step 9: Commit**

```bash
git add workspace/agents/scout.md workspace/agents/worker.md workspace/agents/analyst.md workspace/agents/qdev-research.md workspace/TOOLS.md workspace/AGENTS.md workspace/SOUL.md
git commit -m "docs(phase-4): expose sem_search to read-oriented agents + workspace docs"
```

---

## Task 12: Manual test plan

Save the 7-test manual plan to the project root as `manual_test.md` so the `agent-test` skill can execute it after the implementation lands.

**Files:**
- Create: `manual_test.md`

- [ ] **Step 1: Write the manual_test.md file**

Create `manual_test.md` at the worktree root:

```markdown
# Manual Test Plan — Phase 4 Retrieval

## Test: Cold start — `qdevbot index --status` after fresh onboard
- **Precondition**: `rm -rf ~/.qdevbot/workspace/index.sqlite`; `~/.qdevbot/` exists with workspace files.
- **Steps**:
  1. Run `npx qdevbot index --status`.
- **Expected**: Output shows `Last reindex:     never`, `Files indexed: 0`, `Sections indexed: 0`.
- [ ] Pass / Fail

## Test: First rebuild — `qdevbot index`
- **Precondition**: Same as Test 1 (cold).
- **Steps**:
  1. Run `npx qdevbot index`.
  2. Run `npx qdevbot index --status`.
- **Expected**: Step 1 prints `Indexed N files, M sections in Xms` with N ≥ 5, M ≥ 10. Step 2 shows non-zero files/sections and a recent ISO timestamp for `Last reindex`.
- [ ] Pass / Fail

## Test: Edit + auto-refresh via /search
- **Precondition**: Index built (Test 2 passed).
- **Steps**:
  1. Add a unique sentinel string `xx-phase4-sentinel-yy` to `~/.qdevbot/workspace/SOUL.md` (any line).
  2. Start `npx qdevbot` (TUI).
  3. Type `/search xx-phase4-sentinel-yy` and press Enter.
- **Expected**: Search returns a hit in `SOUL.md` without the user running `qdevbot index` between steps 1 and 3.
- [ ] Pass / Fail

## Test: File deletion is reflected
- **Precondition**: Index built.
- **Steps**:
  1. Add a one-off file `~/.qdevbot/workspace/skills/junk_test.md` containing `unique-junk-zzz`.
  2. Run `/search unique-junk-zzz` in TUI → confirm one hit.
  3. `rm ~/.qdevbot/workspace/skills/junk_test.md`.
  4. Run `/search unique-junk-zzz` again.
- **Expected**: Step 4 returns `No matches for: unique-junk-zzz`.
- [ ] Pass / Fail

## Test: Agent end-to-end via `sem_search` tool
- **Precondition**: Index built.
- **Steps**:
  1. Run `npx qdevbot -m "look up how delegate works in my workspace docs"`.
- **Expected**: JSON response shows a `tool_calls` entry for `sem_search` with `query` containing "delegate"; the result envelope returns at least one match in `WORKFLOW.md` or `AGENTS.md`. Final text response references the section.
- [ ] Pass / Fail

## Test: FTS5 syntax error tolerance
- **Precondition**: Index built. Open a TUI session.
- **Steps**:
  1. Run `/search foo:bar(`.
- **Expected**: Either a "No matches" message or a list of LIKE-fallback results; no crash; a `[retrieval] FTS5 syntax error, falling back to LIKE: ...` warning appears in stderr.
- [ ] Pass / Fail

## Test: Index corruption recovery
- **Precondition**: Index built.
- **Steps**:
  1. Stop any running TUI session.
  2. `rm ~/.qdevbot/workspace/index.sqlite`.
  3. Start `npx qdevbot`.
  4. Run `/search anything`.
- **Expected**: Step 4 produces results (the indexer rebuilt the DB lazily on the search call). No errors visible to the user.
- [ ] Pass / Fail
```

- [ ] **Step 2: Commit**

```bash
git add manual_test.md
git commit -m "docs(phase-4): manual test plan — 7 tests covering retrieval surface"
```

---

## Task 13: TODO.md entry

Mark Phase 4 in the project todo list.

**Files:**
- Modify: `TODO.md`

- [ ] **Step 1: Read TODO.md to find the Phase 3 entry**

Run: `grep -n "Phase 3" TODO.md` to locate where Phase 3 is documented.

- [ ] **Step 2: Add a Phase 4 entry**

Just below the Phase 3 entry, add a Phase 4 section in the same format the file uses (the existing TODO.md entries are short bulleted lists). Example shape — adapt to existing file conventions:

```markdown
## Phase 4 — Retrieval (workspace indexing + sem_search)

- [x] Spec at docs/superpowers/specs/2026-04-30-phase-4-retrieval-design.md
- [x] Plan at docs/superpowers/plans/2026-04-30-phase-4-retrieval.md
- [x] WorkspaceIndexer over ~/.qdevbot/workspace/ (FTS5, per-file mtime tracking)
- [x] sem_search tool exposed to scout/worker/analyst/qdev-research
- [x] qdevbot index CLI subcommand (rebuild + --status)
- [x] /index and /search slash commands
- [x] Two new telemetry events (sem_search, workspace_reindex)
- [x] 25+ vitest tests added; full suite green
- [x] 7 manual tests pass; manual_test.md archived to .arxiv/
```

(If the existing TODO.md format differs, mirror it. The bullet content above is the substance to preserve.)

- [ ] **Step 3: Commit**

```bash
git add TODO.md
git commit -m "chore(phase-4): mark Phase 4 done in TODO.md"
```

---

## Final verification

After all tasks complete:

- [ ] **Step 1: Final typecheck**

Run: `npx tsc`
Expected: 0 errors.

- [ ] **Step 2: Final test suite**

Run: `npx vitest run --reporter=basic`
Expected: ~952 tests passing (927 baseline + ~25 new). 0 failures.

- [ ] **Step 3: Run the manual test plan via the `agent-test` skill**

The `agent-test` skill auto-triggers on `manual_test.md` per project convention. After all 7 tests pass, the skill archives the file to `.arxiv/manual_test_2026-04-30-phase-4.md`.

If any test fails, fix the underlying issue — do not edit the test expectations. After the fix, re-run.

- [ ] **Step 4: Open PR**

Push the branch:

```bash
git push -u origin phase-4/retrieval
```

Then `gh pr create` with a summary that lists the new files, modified files, and the success criteria from the spec. Title: `feat(phase-4): workspace indexing + sem_search retrieval`.

---

## Notes for implementers

- **TDD discipline**: every code task starts with a failing test step. Don't skip step 1 ("write the failing test") — running the test first proves the test actually exercises the code path.
- **Commit cadence**: one commit per task, message = `feat/docs/chore(phase-4): <subject>`. The plan does not co-mingle commits because review is per-task.
- **Type consistency**: `WorkspaceSearchResult.filePath` (camelCase) on the indexer, but `path` (no prefix) in the tool's JSON envelope and `r.path` in slash command rendering. The mapping happens in `sem-search.ts:execute` and in `formatSearchText`. Keep these names exactly as defined; renaming one without the others breaks the chain.
- **When stuck on the parser**: the rules are dense but tested with concrete strings. If a test fails, write the failing input + expected output as a new it() and iterate from there.
- **Path separator**: scope uses `${relDir}/${name}` literal forward slashes. On Windows this would need `posix.join`, but the project targets darwin/linux only so plain `/` is fine.
- **`getWorkspaceDir` in commands.ts**: the function is already imported at the top of `src/tui/commands.ts` (used by `formatMemoryText` etc.). Reuse the same import.
- **Subagent role frontmatter**: do NOT add `sem_search` to `planner.md` or `qdev-measurement.md` — those are writer/planner roles that delegate to readers, per the spec's role partition.
- **If a test hits a flaky `mtime` issue**: SQLite stores `mtimeMs` as INTEGER, but `node:fs` returns floats. Round in the query or store with `Math.floor`. The Task 4 test uses `utimesSync` with future timestamps to dodge this.
