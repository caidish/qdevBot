# Phase 4 — Retrieval (workspace indexing + `sem_search`)

**Status:** Design approved 2026-04-30
**Branch:** `phase-4/retrieval`
**Worktree:** `.claude/worktrees/phase-4-retrieval`
**Predecessor:** Phase 3 — Parallel subagents (PR #6, merged at `d8a877a` on `main`)
**Source roadmap:** `research.md` §6 Phase 4

## 1. Goal

Give qdevBot agents an FTS5-backed search over the workspace knowledge base so they can recall workflow/safety/instrument guidance with a query, instead of relying on regex (`fs_search`) or full-file `read`.

Phase 4 ships:

1. A `WorkspaceIndexer` over `~/.qdevbot/workspace/` that splits markdown files into per-heading sections and stores them in SQLite FTS5 with per-file mtime tracking.
2. A `sem_search` tool exposed to read-oriented subagents (`scout`, `worker`, `analyst`, `qdev-research`).
3. A `qdevbot index` CLI subcommand for manual rebuild and status.
4. Two TUI slash commands: `/index` (status + rebuild) and `/search <query>` (inline retrieval that does not burn an LLM turn).

Out of scope for Phase 4: embeddings, vector search, semantic ranking beyond BM25, indexing memory or compaction state, indexing user project code outside `~/.qdevbot/workspace/`. The tool name `sem_search` is forward-looking — Phase 4 implements it with pure lexical FTS5; embeddings are deferred to a later phase per `research.md` ("FTS first, embeddings if needed").

## 2. Context

Existing search-adjacent surface that `sem_search` does **not** replace:

- `fs_search` — ripgrep regex over the user's project at `cwd`. Phase 4 does not touch.
- `find_files` — glob over `cwd`. Phase 4 does not touch.
- `memory_search` — FTS5 over `~/.qdevbot/workspace/memory/` (`knowledge.md`, `procedures.md`, `preferences.md`, `log/*.md`). Phase 4 keeps this separate; memory has different ownership (user-curated runtime data) and lifecycle (incremental growth) than workspace knowledge (template-derived, edited in place).

`sem_search` covers the gap: workspace knowledge files (workflow, agent role docs, skills) ranked by BM25 relevance, returned as section snippets the agent can paste into its reasoning.

Existing patterns Phase 4 mirrors:

- `MemoryManager` (`src/memory/index.ts`) — same SQLite FTS5 setup via `better-sqlite3`, same `createRequire` for the native module, same fallback-on-FTS-syntax-error pattern.
- `/mcp` slash command (`src/tui/commands.ts:406+`) — subcommand dispatch shape that `/index` reuses.

## 3. Architecture

```
src/retrieval/
  index.ts          WorkspaceIndexer — public API (reindex, reindexIfStale, search, close, status)
  parser.ts         splitMarkdownSections — pure, heading-based segmentation
  scope.ts          enumerateScope — list files the indexer covers

src/tools/sem-search.ts
  createSemSearchTool(indexer) — ToolDefinition; wraps WorkspaceIndexer.search

src/cli.ts (extended)
  qdevbot index               → full rebuild
  qdevbot index --status      → row count, file count, last reindex timestamp

src/tui/commands.ts (extended)
  SLASH_COMMANDS gains /index and /search entries
  formatIndexText(indexer, subcommand?)
  formatSearchText(indexer, query)

src/tui/App.tsx (extended)
  Branches for /index and /search near the existing /compact branch

src/agent.ts (extended)
  Constructs WorkspaceIndexer once per QdevBotSession; passes through to createCustomTools
  Exposes getWorkspaceIndexer() so slash-command handlers can reuse the same instance

Storage:
  ~/.qdevbot/workspace/index.sqlite
    workspace_fts          (FTS5 virtual table; tokenize = 'porter unicode61')
    file_meta              (per-file mtime + section count)
```

**Module boundaries:**

- `parser.ts` knows nothing about SQLite. Pure function: `(text, filePath) → SectionRow[]`.
- `index.ts` knows nothing about `ToolDefinition` / `AgentToolResult`. Pure indexer + search API.
- `sem-search.ts` is the only place that wraps results in `AgentToolResult`.
- `commands.ts` formats results as markdown for `SystemMessage`; doesn't know JSON envelopes.

**Data flow on a search call:**

1. Caller invokes `WorkspaceIndexer.search(query, limit)`.
2. `reindexIfStale()` walks the file scope, compares `statSync(file).mtimeMs` against the stored `file_meta.mtime_ms`. For changed/missing/new files it deletes their old rows in `workspace_fts`, parses the file with `splitMarkdownSections`, inserts new section rows, and upserts `file_meta`. All within one transaction per file.
3. Files in `file_meta` but missing from disk → drop their rows + meta entry.
4. FTS5 query: `SELECT file_path, heading, heading_path, start_line, snippet(...), highlight(...), rank FROM workspace_fts WHERE workspace_fts MATCH ? ORDER BY rank LIMIT ?`.
5. Caller receives `WorkspaceSearchResult[]`.

## 4. File scope

Indexed (relative to `~/.qdevbot/workspace/`):

- Top-level `*.md` — `SOUL.md`, `AGENTS.md`, `WORKFLOW.md`, `TOOLS.md`, `INSTRUMENTS.md`, `SAFETY.md`.
- `agents/**/*.md` — all role files (Phase 3 frontmatter format included).
- `skills/**/*.md` — physicist + measureit skill markdown.

Excluded:

- `memory/` — already covered by `memory_search`.
- `compaction/` — dynamic state files written by Phase 22's state extractor; not knowledge.
- Anything > 1 MB — knowledge files are tiny; large file = accidental binary or log. Skip with `console.warn("[retrieval] skipping large file: <path> (NM bytes)")`.
- Hidden files (leading dot).

`enumerateScope(workspaceDir)` walks these directories with `readdirSync(... withFileTypes: true)`, filters by extension and size, returns absolute paths plus the relative `filePath` used as the FTS5 key.

## 5. Section parser (`src/retrieval/parser.ts`)

Pure function:

```typescript
export interface SectionRow {
  filePath: string;        // relative, e.g. "WORKFLOW.md", "agents/scout.md"
  heading: string;         // last heading on path, e.g. "Phase 1: Planning"
  headingPath: string;     // breadcrumb: "WORKFLOW.md > Phase 1: Planning"
  startLine: number;       // 1-based line number of the heading line (or 1 for preamble)
  endLine: number;
  content: string;         // body, including the heading line itself
}

export function splitMarkdownSections(text: string, filePath: string): SectionRow[];
```

**Rules:**

1. Walk lines; track a stack of open headings keyed by level (`#`, `##`, `###`, ...).
2. A new heading at level *N* closes any open headings at level ≥ *N*, emits their rows, then opens itself.
3. **Code-fence safety:** lines inside a fenced code block (delimiters of three or more backticks, optionally with a language tag) are not treated as headings even if they begin with `#`. The parser holds an `inFence` flag and toggles it whenever a line's leading non-whitespace characters are three-or-more backticks. Same toggle handles open + close.
4. **YAML frontmatter strip:** if the file starts with a line `---`, find the next line `---` and skip the frontmatter (inclusive of both fences) before section detection. Frontmatter is metadata, not searchable content. All `agents/*.md` use frontmatter.
5. **Preamble:** non-heading content before the first heading becomes a synthetic section with `heading: "(preamble)"`, `headingPath: "<filePath> > (preamble)"`, `startLine: 1`.
6. A file with no headings at all → one row, `heading: "(file)"`, `headingPath: "<filePath>"`, `startLine: 1`.
7. **Section content includes nested children's bodies.** A `##` section spans until the next `#` or `##` (whichever comes first). The nested `###` headings inside still get their own rows. This dual-row approach lets BM25 pick the parent when the query matches framing prose, the child when the query matches specifics.
8. Empty sections (heading immediately followed by another at same level) keep one row containing just the heading line — preserves navigation.

Unit tests cover each rule with hand-crafted markdown; no filesystem.

## 6. WorkspaceIndexer (`src/retrieval/index.ts`)

```typescript
export interface WorkspaceSearchResult {
  filePath: string;        // relative to workspace root
  heading: string;
  headingPath: string;
  startLine: number;
  snippet: string;         // FTS5 snippet() output, ~30 tokens around best match
  matchedTerms: string[];  // unique lowercased terms from FTS5 highlight()
  rank: number;            // BM25 rank (negative; lower = better in SQLite FTS5)
}

export interface WorkspaceIndexerStatus {
  filesIndexed: number;
  sectionsIndexed: number;
  lastReindexAt: number | null;  // epoch ms, null if never run
}

export class WorkspaceIndexer {
  constructor(workspaceDir: string);
  reindex(): { filesIndexed: number; sectionsIndexed: number };
  reindexIfStale(): { filesChanged: number };
  search(query: string, limit?: number): WorkspaceSearchResult[];
  status(): WorkspaceIndexerStatus;
  close(): void;
}
```

**Schema:**

```sql
CREATE VIRTUAL TABLE workspace_fts USING fts5(
  file_path UNINDEXED,
  heading UNINDEXED,
  heading_path UNINDEXED,
  start_line UNINDEXED,
  content,
  tokenize = 'porter unicode61'
);

CREATE TABLE file_meta (
  file_path TEXT PRIMARY KEY,
  mtime_ms INTEGER NOT NULL,
  section_count INTEGER NOT NULL
);

PRAGMA journal_mode = WAL;
```

**`reindexIfStale()` algorithm:**

1. Call `enumerateScope(workspaceDir)` for absolute + relative paths.
2. Build a `Set<string>` of present relative paths.
3. For each path: `statSync(absPath).mtimeMs`. Look up `file_meta.mtime_ms`. Skip if equal or older.
4. Otherwise, in one transaction: `DELETE FROM workspace_fts WHERE file_path = ?`, parse, insert each `SectionRow`, `INSERT OR REPLACE INTO file_meta (file_path, mtime_ms, section_count) VALUES (?, ?, ?)`.
5. After the loop, find rows in `file_meta` whose `file_path` is not in the present set. For each: delete `workspace_fts` rows + the `file_meta` row.
6. Update `lastReindexAt` to `Date.now()`.
7. Return `{ filesChanged }` (count of touched paths in steps 4 + 5).

**`reindex()` (full clean rebuild):** wipe both tables (`DELETE FROM workspace_fts; DELETE FROM file_meta;`), then run step 4 for all scope files.

**Search:**

```sql
SELECT
  file_path, heading, heading_path, start_line,
  snippet(workspace_fts, 4, '<mark>', '</mark>', '…', 30) AS snippet,
  highlight(workspace_fts, 4, char(1), char(1)) AS hl,
  rank
FROM workspace_fts
WHERE workspace_fts MATCH ?
ORDER BY rank
LIMIT ?;
```

`matchedTerms` derivation: split `hl` on the U+0001 sentinel (chosen because it cannot occur in markdown content); odd-indexed segments are the highlighted spans; lowercase, dedupe, sort.

**Fallback on FTS5 syntax error:** wrap the `MATCH` query in `try/catch`. On error, run `SELECT ... FROM workspace_fts WHERE content LIKE ? LIMIT ?` with `%query%`. Returns `rank: 0` and `matchedTerms: []` since FTS metadata is unavailable. Logs `console.warn("[retrieval] FTS5 syntax error, falling back to LIKE: <message>")`.

**Concurrency:** WAL mode lets `qdevbot index` (writer) coexist with a running TUI session (reader) without locking each other out. Each `WorkspaceIndexer` instance owns its `Database` handle; they don't share in-process.

## 7. `sem_search` tool (`src/tools/sem-search.ts`)

```typescript
export function createSemSearchTool(indexer: WorkspaceIndexer): ToolDefinition {
  const params = Type.Object({
    query: Type.String({
      description: "Free-text query. FTS5 syntax allowed (AND, OR, \"phrase\", prefix*).",
    }),
    limit: Type.Optional(Type.Integer({
      minimum: 1, maximum: 20,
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
      return jsonResult({
        results: results.map(r => ({
          path: r.filePath,
          line: r.startLine,
          heading: r.headingPath,
          snippet: r.snippet,
          matched_terms: r.matchedTerms,
        })),
        total: results.length,
      });
    },
  } as ToolDefinition;
}
```

**Schema decisions:**

- Two parameters: `query` (required), `limit` (optional, capped 1–20, default 5). No `path_filter`, no `glob`, no `category` — agent can post-filter; add only if recall is empirically poor.
- Default 5 keeps result blocks pasteable at typical context sizes; max 20 caps blow-up.
- No `force_refresh` flag — `reindexIfStale()` is automatic on every `search()`.

**Result shape (what the model sees):**

```json
{
  "results": [
    {
      "path": "WORKFLOW.md",
      "line": 23,
      "heading": "WORKFLOW.md > Phase 1: Planning > Planning workflow",
      "snippet": "…use `delegate(tasks=[{role:\"planner\", …}])` to spawn the <mark>planner</mark>…",
      "matched_terms": ["planner", "delegate"]
    }
  ],
  "total": 1
}
```

**Tools-registry wiring** (`src/tools/index.ts`):

- `createCustomTools` gains `indexer?: WorkspaceIndexer | null` parameter (placed alongside `memoryManager`).
- If non-null, push `wrap(createSemSearchTool(indexer))` into the tool array (reflection wrapper applied like every other custom tool).

## 8. CLI: `qdevbot index`

`src/cli.ts` extension:

**Argv parsing additions** in `parseArgs()`:

- New positional command `"index"` recognised in the switch.
- New CLIArgs field `indexAction?: "rebuild" | "status"`. Defaults to `"rebuild"` when command is `"index"`.
- New flag `--status` sets `indexAction = "status"`.

**Help text additions** in `printHelp()`:

```
qdevbot index                   Rebuild workspace search index from scratch
qdevbot index --status          Show index stats (files, sections, last update)
```

**Handler:**

```typescript
async function runIndex(args: CLIArgs): Promise<void> {
  if (!isInitialized()) {
    console.error("Error: ~/.qdevbot/ not found. Run 'qdevbot onboard' first.");
    process.exit(1);
  }
  const { WorkspaceIndexer } = await import("./retrieval/index.js");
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

**Switch wiring** in `main()`:

```typescript
case "index":
  await runIndex(args);
  break;
```

`qdevbot onboard` does **not** trigger an index build. The first `sem_search` call (or first `qdevbot index` / `/index rebuild`) materialises it. Onboard stays fast and the index is a derived artifact.

## 9. Slash commands

Two new entries in `src/tui/commands.ts`:

```typescript
{ name: "/index",  aliases: [], description: "Manage workspace search index (status, rebuild)" },
{ name: "/search", aliases: [], description: "Search workspace knowledge files" },
```

`formatHelpText()` automatically picks them up since it iterates `SLASH_COMMANDS`.

**`formatIndexText`** mirrors the `/mcp` subcommand pattern:

```typescript
export function formatIndexText(
  indexer: WorkspaceIndexer,
  subcommand?: string,
): string {
  const sub = (subcommand || "status").trim();

  if (sub === "rebuild") {
    const t0 = Date.now();
    const r = indexer.reindex();
    return `Rebuilt index: ${r.filesIndexed} files, ${r.sectionsIndexed} sections in ${Date.now() - t0}ms.`;
  }

  // default: status (also handles unknown subcommand)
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

**`formatSearchText`** for inline retrieval (no LLM turn consumed):

```typescript
export function formatSearchText(
  indexer: WorkspaceIndexer,
  query: string,
): string {
  const trimmed = query.trim();
  if (!trimmed) {
    return "Usage: `/search <query>` — searches ~/.qdevbot/workspace/ knowledge files.";
  }
  const results = indexer.search(trimmed, 10);  // higher limit for human reader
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

**App.tsx wiring** (near the existing `/compact` branch, ~line 387):

```typescript
if (text === "/index" || text.startsWith("/index ")) {
  const sub = text === "/index" ? "" : text.slice("/index ".length);
  const out = formatIndexText(session.getWorkspaceIndexer(), sub);
  appendSystemMessage(out);
  return;
}
if (text === "/search") {
  appendSystemMessage("Usage: `/search <query>`");
  return;
}
if (text.startsWith("/search ")) {
  const query = text.slice("/search ".length);
  const out = formatSearchText(session.getWorkspaceIndexer(), query);
  appendSystemMessage(out);
  return;
}
```

`QdevBotSession` exposes `getWorkspaceIndexer(): WorkspaceIndexer`. The indexer is constructed eagerly in `agent.ts` (it's cheap; just opens a SQLite handle), but the first `reindexIfStale()` is deferred to the first search call.

## 10. Workspace template integration

**Frontmatter `customTools` updates** in `workspace/agents/`:

- `scout.md` — add `sem_search`
- `worker.md` — add `sem_search`
- `analyst.md` — add `sem_search`
- `qdev-research.md` — add `sem_search`
- `planner.md` — **not** added (writer role; delegates to readers)
- `qdev-measurement.md` — **not** added (planner role; delegates to readers)

**`workspace/TOOLS.md`** gains a row in the Common Patterns section documenting `sem_search` alongside `fs_search` / `find_files`. Distinguish the use cases: regex-over-code → `fs_search`, glob-listing → `find_files`, knowledge-recall → `sem_search`.

**`workspace/AGENTS.md` and `workspace/SOUL.md`** — one-line mentions so the parent agent knows the tool exists and when to use it.

## 11. Telemetry

`src/telemetry/trace.ts` adds two events to the `TraceEvent` union:

```typescript
| { type: "sem_search"; query: string; results: number; latency_ms: number }
| { type: "workspace_reindex"; files_changed: number; sections_total: number; latency_ms: number };
```

- `sem_search` emitted from `WorkspaceIndexer.search()` after the FTS query returns.
- `workspace_reindex` emitted from `reindexIfStale()` when `filesChanged > 0` (skip the no-op case to avoid noise) and from `reindex()`.

These give qdevbench downstream a way to measure recall quality and indexing cost.

## 12. Error handling

| Failure | Handling |
|---|---|
| `~/.qdevbot/workspace/` missing | `WorkspaceIndexer` constructor throws. `agent.ts` catches → leaves `indexer = null` → `sem_search` / `/search` / `/index` are not registered. CLI handler prints "run onboard first" and exits 1. |
| FTS5 syntax error in user query | try/catch around `MATCH`; fall back to `LIKE %query%` over `content` (drops rank, returns at most `limit` rows, empties `matchedTerms`). |
| File deleted between scope walk and statSync | Catch ENOENT, skip the file. Next reindex run drops the stale `file_meta` row. |
| File too large (>1 MB) | Skip with `console.warn("[retrieval] skipping large file: <path> (NM bytes)")`. |
| `better-sqlite3` native module missing | Reuse `MemoryManager`'s `createRequire` pattern; the existing error message applies. |
| Index DB corrupt | `search()` catches the SQLite error, returns `[]`, warns once. User runs `qdevbot index` (or `/index rebuild`) to rebuild. |
| Concurrent CLI rebuild + TUI search | WAL mode; reader sees the pre-rebuild snapshot until the rebuild commits. No deadlock. |

## 13. Testing

**Vitest unit / integration:**

| File | Coverage |
|---|---|
| `tests/test-retrieval-parser.ts` | Heading split, code-fence safety, frontmatter strip, no-headings file, nested headings → child + parent rows, empty sections, preamble, deeply-nested levels |
| `tests/test-retrieval-indexer.ts` | Cold reindex, mtime-based incremental (touch one file → only that file reindexed), file deletion drops rows, FTS5 query, fallback on syntax error, status() shape, large-file skip |
| `tests/test-sem-search-tool.ts` | Param validation, result envelope shape, limit clamp at 20, indexer error → empty results, snippet/highlight conversion |
| `tests/test-cli-index.ts` | `qdevbot index` rebuild + `--status` output (uses tmp `~/.qdevbot/`); not-initialised error path |
| `tests/test-slash-index-search.ts` | `formatIndexText("status"|"rebuild"|"")` shapes, `formatSearchText("query"|"")` shapes |

Target: ~25 new test cases. Existing 927-pass baseline must remain green; 0 TS errors.

**Manual tests** (saved as `manual_test.md` in worktree root, archived to `.arxiv/` after green run per project convention):

1. Cold start: `qdevbot index --status` after fresh onboard → `Last reindex: never`, files 0, sections 0.
2. First rebuild: `qdevbot index` → non-zero counts, completion timing in ms.
3. Edit + auto-refresh: edit `~/.qdevbot/workspace/SOUL.md` (add a unique sentinel string), run `/search <sentinel>` in TUI → match found without manual rebuild.
4. File deletion: delete a `workspace/skills/` markdown file, run `/search` for a term that was unique to it → no stale matches.
5. Agent end-to-end: prompt `"how does delegate work in this codebase"` → `sem_search` tool called, returns the relevant `WORKFLOW.md` planning section.
6. FTS syntax error tolerance: `/search foo:bar(` → returns LIKE-fallback results, no crash, warning in stderr.
7. Index corruption recovery: `rm ~/.qdevbot/workspace/index.sqlite`, then run `/search anything` → indexer rebuilds and returns results on the same call.

## 14. Phase 4 success criteria

- 0 TS errors; full vitest suite green (existing 927 + ~25 new = ~952 pass).
- All 7 manual tests pass; `manual_test.md` archived to `.arxiv/`.
- `sem_search` callable from `scout`, `worker`, `analyst`, `qdev-research`. Not registered for `planner`, `qdev-measurement`, or the parent `qdevbot` agent unless added later.
- `qdevbot index` and `qdevbot index --status` both round-trip on a fresh `~/.qdevbot/`.
- `/index` and `/search` slash commands appear in `/help`, support tab-completion, render as expected.
- `TODO.md` updated with Phase 4 entry; relevant memory entries refreshed if any non-obvious lessons emerge.

## 15. Out of scope / future work

- **Embeddings / vector search.** `research.md` says "embeddings if needed" — Phase 4 ships pure FTS5. Re-evaluate after using it.
- **Re-ranking layer.** Could call a small LLM to rescore top-N FTS results. Adds cost and an external dependency. Defer.
- **Indexing user project code at `cwd`.** Different scope, different ownership, different lifecycle. Belongs in a separate phase if/when needed.
- **Indexing `memory/` and `compaction/`.** Conflates ownership; `memory_search` already covers memory.
- **Cross-section query expansion** (e.g. follow links in markdown). YAGNI.
- **Persistent index across `qdevbot uninstall`.** Index is at `~/.qdevbot/workspace/index.sqlite` and gets removed by uninstall — correct behaviour, no special handling.
