# Phase 1 — Tool Ergonomics Design

**Date:** 2026-04-29
**Status:** Proposed
**Scope:** Phase 1 from `research.md` §6 — port ForgeCode's terminal-benchmark-winning file/search tooling to qdevBot's TypeScript stack.

## Goal

Replace qdevBot's thin Pi-Agent passthroughs for file editing, file reading, and codebase search with richer, agent-friendly tools modeled on ForgeCode (`.ref_forgecode/`). Concretely:

- `patch` and `multi_patch` — exact-match-first editing with whitespace-tolerant fallback, file hashing, post-write validation hooks, per-session snapshots.
- `read` (replaces Pi-Agent's) — line ranges, per-line truncation, full-file SHA-256, image/PDF detection, "next range" continuation hint.
- `fs_search` — ripgrep-backed regex search with three output modes, context lines, type filters.
- `find_files` — glob-based file lookup with optional `.gitignore` filtering.

This is research.md item #1 (patch/multi_patch), #2 (richer read), and #3 (fs_search/find_files) — explicitly the highest-impact-per-effort items in the roadmap.

## Non-goals

- **Telemetry / trace export.** Phase 2.
- **Loop / failure-reflection injection.** Phase 2.
- **Coding-mode prompt section.** Phase 2.
- **Parallel `delegate`.** Phase 3.
- **Semantic / embedding search.** Phase 4 (this phase is lexical only via ripgrep).
- **Persisted snapshot DB.** In-memory `Map` per session is enough for benchmark runs.
- **Cross-file `multi_patch`.** Single-file only; cross-file is a parallel call pattern.
- **`expected_hash` input for optimistic concurrency.** Output hash is enough; matches Forge.
- **Rolling back on validation failure.** Surfacing errors is enough; matches Forge.
- **Image OCR or PDF text extraction.** `read` returns base64 + mime for visual content; downstream tools handle interpretation.

## Locked design decisions

These were agreed during brainstorming and are not open for re-litigation in the implementation plan:

1. **Search backend = `@vscode/ripgrep`** (bundled `rg` binary, spawned as subprocess, `--json` output). Pure-JS and system-`rg` were considered and rejected.
2. **Patch fuzzy fallback = whitespace/EOL normalization only** (no Levenshtein, no `diff` library). Exact match → normalized retry → error. Predictable.
3. **`patch` replaces `edit`.** Pi-Agent's `edit` is dropped from `createBaseToolsOverride`. `patch` and `multi_patch` are the only editing tools.

## Architecture

Eight new source files (2 tool entrypoints + 6 internal helpers) plus a rewrite of `read.ts`, edits to `index.ts` and `tooling.ts`, and deletion of `edit.ts`. Shared helpers live under `src/tools/internal/` so they can be unit-tested in isolation.

```
src/tools/
  patch.ts                  NEW    createPatchTool, createMultiPatchTool
  search.ts                 NEW    createFsSearchTool, createFindFilesTool
  read.ts                   REPLACE  thin passthrough → real implementation
  index.ts                  EDIT   register patch/multi_patch/fs_search/find_files,
                                   drop edit from baseToolsOverride
  edit.ts                   DELETE
  internal/
    fingerprint.ts          NEW    SHA-256 + file-type MIME detection
    line-range.ts           NEW    line slicing, truncation, line-number formatting
    rg.ts                   NEW    ripgrep spawn + --json stream parser
    patch-match.ts          NEW    exact + whitespace-normalized matcher
    snapshots.ts            NEW    in-memory per-session snapshot map
    validate.ts             NEW    post-write validation hook dispatcher

src/prompts/sections/
  tooling.ts                EDIT   describe new tools; remove orphan grep/find lines

tests/tools/                NEW    (project convention: test-<name>.ts)
  test-patch.ts
  test-multi-patch.ts
  test-search.ts
  test-find-files.ts
  test-read.ts
  internal/
    test-patch-match.ts
    test-line-range.ts
    test-rg.ts
    test-snapshots.ts
```

### New npm dependencies

| Package | Use | Approx install size |
|---|---|---|
| `@vscode/ripgrep` | Bundled `rg` binary, cross-platform | ~20 MB |
| `file-type` | Magic-byte MIME detection (TS analogue of Rust `infer`) | ~150 KB |
| `fast-glob` | `find_files` walk | ~700 KB |
| `ignore` | `.gitignore` post-filter for `find_files` | ~50 KB |

All ESM-compatible, all maintained, all already used widely across the Node ecosystem.

## Tool schemas

All schemas declared with `typebox` 1.x and exported as Pi-Agent `ToolDefinition`s (custom tools) or `AgentTool`s (base-tool overrides). Path semantics: absolute or cwd-relative; outputs always cwd-relative.

### `patch`

```ts
{
  file_path: string,            // required
  old_string: string,           // required
  new_string: string,           // required (may be empty for deletion)
  replace_all?: boolean,        // default false
}
```

### `multi_patch`

```ts
{
  file_path: string,            // required, single file
  edits: Array<{
    old_string: string,
    new_string: string,
    replace_all?: boolean,      // default false
  }>,                           // required, length ≥ 1
}
```

### `read` (replaces Pi-Agent's)

```ts
{
  file_path: string,            // required
  start_line?: number,          // 1-indexed inclusive
  end_line?: number,            // 1-indexed inclusive
}
```

Deliberately **no** `show_line_numbers` flag — line numbers are always emitted in a fixed format, so the model never has to reason about which mode the output is in.

### `fs_search`

```ts
{
  pattern: string,              // required, regex
  path?: string,                // default cwd
  glob?: string,                // e.g. "**/*.ts"
  output_mode?: "content" | "files_with_matches" | "count",  // default "content"
  case_insensitive?: boolean,   // default false
  multiline?: boolean,          // default false
  context?: number,             // default 0; applies to before AND after
  type?: string,                // ripgrep type, e.g. "ts", "py"
  head_limit?: number,          // default 50
  offset?: number,              // default 0
}
```

Default `output_mode = "content"` deliberately diverges from Forge's `files_with_matches` default — agents need line-level evidence in one turn, and `head_limit=50` bounds the token cost.

### `find_files`

```ts
{
  pattern: string,              // required, glob
  path?: string,                // default cwd
  respect_gitignore?: boolean,  // default true
  head_limit?: number,          // default 200
}
```

## Algorithms (non-obvious bits)

### `patch` — match, snapshot, write, validate

1. Read file, compute SHA-256 of original. Normalize CRLF/LF for **matching only**; preserve original byte sequence for the eventual write.
2. **Exact pass:** find all occurrences of `old_string`.
   - `replace_all=false` + 1 match → apply; + 0 matches → step 3; + >1 matches → error with line numbers of every occurrence.
   - `replace_all=true` → replace all; return count.
3. **Whitespace/EOL-normalized fallback** (only when exact = 0):
   - Normalize haystack and needle by trimming trailing whitespace per line and collapsing runs of internal whitespace to a single space; normalize EOL.
   - Build a parallel `originalIndexAt[i]` array during normalization that records, for each character index in the normalized haystack, the corresponding character index in the original. After finding the normalized match at `[lo, hi)`, splice `original[originalIndexAt[lo] .. originalIndexAt[hi]]` — this preserves the user's actual indentation and EOL choices in the spliced region.
   - 0 or >1 matches in normalized space → error.
4. Snapshot prior content into an in-memory `Map<absPath, prevContent>` owned by the `QdevBotSession`. Lives for the session lifetime; no DB, no cross-session persistence.
5. Write file.
6. Run post-write validation hook (`.ts/.tsx → tsc --noEmit <file>`, `.py → python -m py_compile <file>`, default no-op). Surface validation result in output but **do not roll back** — matches Forge.

### `multi_patch` — atomic per file

- Apply edits sequentially to an in-memory string. Each edit's `old_string` is searched in the post-previous-edit content.
- If **any** edit fails to match (exact + fuzzy both fail, or ambiguous when `replace_all=false`) → abort entirely, no write, no snapshot.
- One snapshot, one write, one validation pass at the end.

### `read` — visual detection, truncation, continuation hint

- Stat first; reject files over `maxFileBytes` (default 10 MB) before reading.
- Detect MIME from first 4 KB via `file-type`. If image (`image/*`) or `application/pdf` → return base64 + mime, no text body.
- Text path:
  - Read full file as UTF-8; error on invalid UTF-8 with a clear message.
  - Hash the **full** file content (so the hash is meaningful), then slice to range.
  - Default range when both `start_line` and `end_line` are omitted: `[1, min(2000, total_lines)]`.
  - Truncate each line to 500 chars at code-point boundaries; append `... [truncated, line exceeds 500 chars]` suffix.
  - Always emit line numbers in fixed format: `"   42→content"` (right-aligned width 5, then arrow).
  - When `end_line < total_lines`, append a `next_range_hint` field telling the model how to continue.

### `fs_search` — ripgrep wrapper

- Spawn `rg --json` from `@vscode/ripgrep`'s bundled binary. Stream parse `begin` / `match` / `context` / `end` events.
- Args derived from schema: `--type=<type>`, `-i`, `--multiline --multiline-dotall`, `-C=<context>` / `-l` / `-c` per `output_mode`, `--glob=<glob>`, `<path>`.
- Apply `offset` and `head_limit` post-parse (rg has `--max-count` per file but no global head limit).
- rg already skips binary files and respects `.gitignore` by default — no additional work.
- Spawn timeout = 30 s; if exceeded, kill and return a partial-results error.

### `find_files` — glob + gitignore

- `fast-glob` for the walk (`onlyFiles: true`, `dot: false`).
- `fast-glob` does not natively read `.gitignore`. When `respect_gitignore=true`, layer the `ignore` npm package: load `.gitignore`, `.git/info/exclude`, `.ignore` from cwd up to the path; filter results.
- Truncate at `head_limit`, set `truncated: true` if cut.

## Output shapes

All tools return structured objects (Pi-Agent serializes). Errors are structured in the return value, not thrown. Paths are cwd-relative.

### `patch` / `multi_patch`

```jsonc
// success
{
  ok: true,
  file_path: "src/foo.ts",
  edits_applied: 1,
  content_hash: "sha256:abcd…",
  validation: { ok: true }                 // or { ok: false, errors: ["..."] }
}

// failure
{
  ok: false,
  error: {
    code: "MULTIPLE_MATCHES" | "NO_MATCH" | "FILE_NOT_FOUND" | "WRITE_FAILED" | "INVALID_UTF8",
    message: "old_string matches 3 locations",
    hint: "set replace_all=true or add more context",
    locations?: [42, 108, 251]             // for MULTIPLE_MATCHES
  }
}
```

### `read`

```jsonc
// text
{
  content: "  1→import x from 'y';\n  2→…",
  info: {
    start_line: 1, end_line: 120, total_lines: 842,
    hash: "sha256:…", mime: "text/x-typescript",
    truncated_lines: 0,
    next_range_hint: "showing 1–120 of 842; read with start_line=121"
  }
}

// visual
{
  image: { base64: "…", mime: "image/png" },
  info: { hash: "sha256:…", mime: "image/png" }
}
```

### `fs_search`

```jsonc
// output_mode = "content"
{
  matches: [
    {
      path: "src/agent.ts",
      line_number: 241,
      line: "export function createQdevBotSession…",
      before_context: ["..."],
      after_context: ["..."]
    }
    // …
  ],
  total: 7,
  truncated: false
}

// output_mode = "files_with_matches"
{ matches: [{ path: "src/agent.ts" }, …], total: 7, truncated: false }

// output_mode = "count"
{ matches: [{ path: "src/agent.ts", count: 3 }, …], total: 12, truncated: false }
```

### `find_files`

```jsonc
{ files: ["tests/tools/test-patch.ts", …], truncated: false }
```

## Configuration

Add a single `tools` block to `qdevbot` config (defaults inline; nothing required from the user):

```ts
config.tools = {
  read: {
    maxFileBytes: 10 * 1024 * 1024,    // 10 MB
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
      enabled: true,                    // gated off in lab-control mode
      hooks: {
        // extension → command template; "{file}" replaced with abs path
        ".ts":  "tsc --noEmit {file}",
        ".tsx": "tsc --noEmit {file}",
        ".py":  "python -m py_compile {file}",
      },
      timeoutMs: 15_000,
    },
  },
};
```

The `validation.enabled` flag is the explicit lab-control safety gate from research.md §8 — measurement runs disable it; coding-mode runs leave it on.

## Prompt section update (`src/prompts/sections/tooling.ts`)

Currently mentions `grep` and `find` even though they aren't registered. Phase 1 fix:

- Remove the orphan `grep` and `find` mentions.
- Add one short paragraph each for `patch`, `multi_patch`, `read`, `fs_search`, `find_files`. Use Forge's tone: imperative, concrete, with one tiny example per tool.
- Replace the previous "use `edit` for file changes" guidance with "use `patch` for any file change; use `multi_patch` when multiple edits in one file must succeed atomically."

Length budget for the section: under 60 lines; this is reference material, not a tutorial.

## Testing strategy

Unit tests (vitest, no network, no rg subprocess) for everything in `src/tools/internal/`:

- `test-patch-match.ts` — exact, whitespace-normalized hits, ambiguous, no-match, CRLF/LF mixing, indentation preservation through normalized fallback.
- `test-line-range.ts` — clamping, defaults, line-number formatting at 3/4/5/6-digit widths, UTF-8 line truncation.
- `test-snapshots.ts` — store, recall, eviction (if any).

Integration tests (vitest, may spawn `rg` and write temp files):

- `test-patch.ts` — single-occurrence, replace_all, MULTIPLE_MATCHES error path, fallback, post-write validation hook, snapshot roundtrip.
- `test-multi-patch.ts` — sequential application, all-or-nothing rollback, atomic write.
- `test-read.ts` — small file, large file with default range cap, line truncation, image return path (use a tiny PNG fixture), invalid UTF-8.
- `test-search.ts` — content / files_with_matches / count modes, glob filter, type filter, multiline, head_limit, offset, binary skip (auto via rg).
- `test-find-files.ts` — basic glob, gitignore on/off, head_limit truncation.

Manual test plan: a fresh `manual_test.md` with end-to-end agent flows that exercise each tool through the live agent. Triggers `agent-test` skill.

`fingerprint.ts` and `validate.ts` are intentionally not given dedicated unit-test files: `fingerprint.ts` is a thin wrapper over `node:crypto` + `file-type` (testing it is testing the libraries), and `validate.ts` shells out to external commands and is covered through `test-patch.ts`. If either grows non-trivial logic, add unit tests at that point.

## Failure modes and edge cases

| Scenario | Behavior |
|---|---|
| `patch` `old_string` not found exactly or normalized | `NO_MATCH` error |
| `patch` `old_string` matches multiple locations, `replace_all=false` | `MULTIPLE_MATCHES` error with line numbers |
| `multi_patch` second edit can't match after first applied | abort, no write |
| `read` file > `maxFileBytes` | `FILE_TOO_LARGE` error before any read |
| `read` invalid UTF-8 | `INVALID_UTF8` error with byte offset of first invalid sequence |
| `fs_search` rg subprocess times out | partial results + `truncated: true` + `error: "TIMEOUT"` |
| `fs_search` rg binary missing (shouldn't happen via `@vscode/ripgrep`) | `RG_UNAVAILABLE` error at first call |
| `find_files` zero matches | `{ files: [], truncated: false }` (not an error) |
| Post-write validation hook missing executable | reported as `validation.errors`, write succeeds |

## Risks

- **`@vscode/ripgrep` install size on Docker images.** ~20 MB compressed across platforms. The Phase 27 Docker image already bundles a full Node + Pi-Agent stack; this is a small relative increment. If it becomes a problem, switch to system `rg` in Docker only.
- **Whitespace-normalized fallback false positives.** Possible if a file genuinely has two near-identical blocks differing only in whitespace. Mitigation: error on >1 normalized match, same as exact. Telemetry from Phase 2 will tell us if this needs tightening.
- **Post-write validation slowing agent loops.** Default hooks run `tsc --noEmit` per edit, which can be slow on large TS projects. Mitigation: 15 s timeout, single-file invocation, gate off in measurement mode. Future optimization: batched validation between turns.
- **`patch` replacing `edit` breaks model habits.** Mitigation: tooling.ts prompt update calls out `patch` explicitly. Worst case: revisit and add an `edit` alias in Phase 2 if telemetry shows confusion.

## Out of scope but adjacent (track for future phases)

- Persisted snapshots → if Phase 2 introduces a "revert last write" tool, in-memory becomes a limitation.
- Streaming `read` for very large files → not needed for terminal-bench-style tasks; revisit if real measurement-data files become readable text.
- Cross-file `multi_patch` → consider once parallel `delegate` (Phase 3) lands; the right primitive may be a transactional multi-file patch then.
