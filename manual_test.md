# Phase 3 Manual Test Plan

## Test 1: Onboard installs workspace/agents/
- **Precondition**: `~/.qdevbot/workspace/agents/` does not exist (delete it if present: `rm -rf ~/.qdevbot/workspace/agents`).
- **Steps**:
  1. From this worktree, run `npx tsc` (rebuilds `dist/`).
  2. Run `node ./dist/cli.js onboard` (or `npx qdevbot onboard` if linked globally).
  3. `ls ~/.qdevbot/workspace/agents/`
- **Expected**: 6 files present: `scout.md`, `worker.md`, `analyst.md`, `planner.md`, `qdev-research.md`, `qdev-measurement.md`.
- [ ] Pass / Fail

## Test 2: workspace/subagent/ legacy directory not recreated
- **Precondition**: After Test 1, examine `~/.qdevbot/workspace/`.
- **Steps**:
  1. `ls ~/.qdevbot/workspace/`
- **Expected**: No `subagent/` directory in the listing. The template no longer ships one. If the user has a leftover `subagent/` from a prior install, it's harmless but should be deleted manually with `rm -rf ~/.qdevbot/workspace/subagent`.
- [ ] Pass / Fail

## Test 3: Vitest baseline
- **Precondition**: dependencies installed in this worktree.
- **Steps**:
  1. `npx tsc --noEmit` — must report no errors.
  2. `npx vitest run`
- **Expected**: 927+ tests pass (baseline 904 + Phase 3 additions); 0 failures.
- [ ] Pass / Fail

## Test 4: Single-task delegate (regression)
- **Precondition**: qdevBot installed with a configured model provider; instrMCP not required.
- **Steps**:
  1. From the worktree, `node ./dist/cli.js -m "Use delegate to run a single scout task: tasks: [{role: 'scout', task: 'list available instruments'}]"`
- **Expected**: Tool result is a JSON array of length 1; the single entry has `role: "scout"` and `status: "completed"` (or `"partial"` if instrMCP is unreachable). The agent's final answer references the scout's findings.
- [ ] Pass / Fail

## Test 5: Parallel readers + telemetry
- **Precondition**:
  - qdevBot installed.
  - Trace enabled. In `~/.qdevbot/config/setting.json`, ensure `"trace": { "enabled": true, "path": "/tmp/qdev-trace.jsonl" }` (or similar). If the key doesn't exist, add it.
  - Empty the trace file: `> /tmp/qdev-trace.jsonl`
- **Steps**:
  1. `node ./dist/cli.js -m "Use delegate with three qdev-research tasks: tasks:[{role:'qdev-research',task:'A'},{role:'qdev-research',task:'B'},{role:'qdev-research',task:'C'}]"`
  2. `grep '"type":"delegate_start"' /tmp/qdev-trace.jsonl`
  3. `grep '"type":"delegate_end"' /tmp/qdev-trace.jsonl`
- **Expected**:
  - Step 2: one line containing `"count":3,"max_concurrency":4`.
  - Step 3: one line containing `"count":3` and an `"ok"` field summing to 3 (or `"partial"`/`"failed"` if subagents had issues).
- [ ] Pass / Fail

## Test 6: Writer serialization (no concurrency overlap)
- **Precondition**: qdevBot installed; instrMCP NOT strictly required (workers may fail on instrMCP — we're testing concurrency policy not success).
- **Steps**:
  1. Empty trace file: `> /tmp/qdev-trace.jsonl`
  2. `node ./dist/cli.js -m "Use delegate with two worker tasks: tasks:[{role:'worker',task:'no-op 1'},{role:'worker',task:'no-op 2'}]"`
  3. Inspect timestamps of `tool_start`/`tool_end` events for the two worker children: `grep -E '"type":"tool_(start|end)"' /tmp/qdev-trace.jsonl | head -40`
- **Expected**: The two workers do NOT overlap on the time axis — every `tool_end` event for worker #1's children precedes any `tool_start` event for worker #2's children. (Visual inspection of `t` field timestamps.)
- [ ] Pass / Fail

## Test 7: Unknown role yields per-slot error
- **Precondition**: qdevBot installed.
- **Steps**:
  1. `node ./dist/cli.js -m "Use delegate with: tasks:[{role:'qdev-debugger',task:'?'},{role:'scout',task:'list instruments'}]"`
- **Expected**: Result is a 2-element JSON array. Slot 0: `status: "error"`, `error` mentions `"Unknown role"` and `"qdev-debugger"`. Slot 1: `status: "completed"` or `"partial"`.
- [ ] Pass / Fail
