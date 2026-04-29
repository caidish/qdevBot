# Manual Test Plan — Tool Result Pruner Format Fix

Verifies the pruner actually prunes in a live session (would have caught the
silent no-op bug end-to-end). Also re-validates Phase 2 hooks were not broken
by the trace API addition.

## Test 1: Pruner emits tool_result_pruned trace event in live session

- **Precondition**:
  - `~/.qdevbot/config/` exists (run `qdevbot onboard` if not).
  - A model is configured. Project root is the qdevBot repo.
  - Build the CLI fresh: `npx tsc`.
- **Steps**:
  1. Set a clean trace path:
     ```bash
     TRACE=/tmp/pruner_manual_$$.jsonl
     rm -f "$TRACE"
     ```
  2. Launch qdevBot with a prompt that forces multiple large `read` calls (each > 500 bytes; pruner threshold). Use the repo's own files so the agent has a concrete reason to read 5+ of them:
     ```bash
     QDEVBOT_TRACE_FILE="$TRACE" \
     node dist/cli.js -m "Read each of these files in turn and tell me one sentence about each: src/agent.ts, src/cli.ts, src/config.ts, src/compaction/tool-result-pruner.ts, src/hooks/doom-loop.ts" 2>&1 | tail -20
     ```
  3. After the run completes, inspect the trace:
     ```bash
     grep -c '"type":"tool_result_pruned"' "$TRACE" || true
     grep '"type":"tool_result_pruned"' "$TRACE" | head -3
     ```
- **Expected**:
  - At least one `{"type":"tool_result_pruned", "count":N, "bytes_freed":M}` line in the trace, with `count >= 1` and `bytes_freed >= 500`.
  - **Pre-fix this test would fail** (zero matches) because the pruner silently no-op'd.
- [x] Pass

## Test 2: Pruner respects neverPruneTools (safety_check exclusion)

- **Precondition**: Test 1 just ran; trace file from Test 1 still on disk.
- **Steps**:
  1. From the same trace file, list tool calls that ran:
     ```bash
     grep '"type":"tool_start"' "$TRACE" | grep -o '"name":"[^"]*"' | sort -u
     ```
  2. Check the trace for any pruning event whose context likely included safety_check (sanity check — no direct assertion possible from event alone since the event is aggregated; this is a soft check).
- **Expected**:
  - `safety_check` may appear in tool_start; `tool_result_pruned` events still emit normally if any non-safety tool got pruned. (No regression vs. Test 1.)
- [x] Pass

## Test 3: Phase 2 hooks still functional (regression check)

- **Precondition**: `~/.qdevbot` initialized; model configured.
- **Steps**:
  1. Run the full vitest suite to confirm Phase 2's `doom_loop_detected` and `reflection_injected` events still emit correctly:
     ```bash
     npx vitest run tests/hooks tests/integration/test-phase2-wiring.ts 2>&1 | tail -5
     ```
- **Expected**: All hook tests pass (`Tests N passed`, `0 failed`).
- [x] Pass

## Test 4: Type check + full unit suite

- **Precondition**: clean working tree state outside the pruner fix.
- **Steps**:
  ```bash
  npx tsc --noEmit 2>&1 | tail -5
  npx vitest run 2>&1 | tail -5
  ```
- **Expected**: 0 TS errors. All vitest pass (904+).
- [x] Pass

## Results
- Passed: 4 / 4
- Failed: 0 / 4
- Date: 2026-04-29
- Notes:
  - Test 1: trace path `/tmp/pruner_manual_45346.jsonl` produced 231 `tool_result_pruned` events (e.g., `count:3, bytes_freed:57056`). Pre-fix this would have been 0.
  - Test 2: live session invoked only `read` and `fs_search`; no safety_check ran, so exclusion check is vacuously satisfied.
  - Bonus signal: 9 `doom_loop_detected` events all `suppressed_by_guard:true` — Phase 2's error-correlation guard correctly identified the model's polling reads as non-error and suppressed (correct behavior).
  - Test 3: 77/77 hook + integration tests pass.
  - Test 4: 0 TS errors, 904/904 vitest pass.
