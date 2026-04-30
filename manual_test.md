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
