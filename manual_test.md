# Manual Tests — Planning Frontend (2026-04-22)

All tests must run against a real LLM in a real terminal — no mocks.

## Test 1: Multi-step todo lifecycle (real conversation)
**Precondition:** clean session, `npx qdevbot` interactive in a real terminal (not --plain).
**Steps:**
1. Prompt: `Calculate 1+1, then 1+2, then 1+3. Use the todo system to track each calculation as a separate task.`
2. Observe agent calls `todo_write` with 3 pending items.
**Expected immediately after first todo_write:**
- TodoPanel above input box shows all 3 items, all with `○` (white).
- Inline render in conversation under the `todo_write` line shows `(new)` suffix on each.
- StatusBar shows `○3` (no completed/in_progress yet).
3. Wait for the agent to mark item 1 in_progress, then completed, then item 2, etc.
**Expected after each transition:**
- TodoPanel updates live (in_progress is `⏵` cyan bold; completed is `✓` green strikethrough).
- Inline diff appears in the conversation showing only the changed item with `(was X)` suffix.
- StatusBar count updates each time.
**Pass/Fail:** [ ]

## Test 2: ctrl+\ panel toggle
**Precondition:** session from Test 1 with active todos, panel visible.
**Steps:**
1. Press `ctrl+\`.
**Expected:** Panel collapses to single line `─── todos: ✓N ⏵N ○N (ctrl+\ to expand) ───`.
2. Press `ctrl+\` again.
**Expected:** Panel re-expands to full list.
**Pass/Fail:** [ ]

## Test 3: Plan-file toast (real subagent delegation)
**Precondition:** clean session.
**Steps:**
1. Prompt: `Plan a charge stability sweep of gate Vg1 with reasonable parameters.`
2. Wait for `delegate("planner", ...)` call to complete.
**Expected:**
- Conversation shows `📋 Plan written: plans/2026-04-22-charge-stability-...-v1.md` in cyan.
- File exists on disk at the indicated path.
- File contains sections: `## Objective`, `## Implementation Plan`, `## Verification`, `## Risks`.
**Pass/Fail:** [ ]

## Test 4: Empty-state hiding
**Precondition:** session with all todos completed (or no todos).
**Steps:**
1. From a session with 1+ todos, mark all completed via further prompts; then start a new session.
**Expected:**
- TodoPanel auto-hides when there are no non-cancelled todos.
- StatusBar omits the todo breakdown entirely (no `✓N` slot).
**Pass/Fail:** [ ]

## Test 5: Compaction round-trip with real LLM
**Precondition:** session with 3+ active todos at varying statuses, near 70%+ context usage.
**Steps:**
1. Trigger `/compact`.
2. Wait for compaction to complete.
3. Observe the panel.
**Expected:** Panel shows the same todos with the same statuses (restored from `compaction/todos.md`).
**Pass/Fail:** [ ]

## Test 6: Docker E2E (regression)
**Precondition:** `docker/.env` configured, `qdevbench-sidecar-base:latest` built.
**Steps:**
1. Run `./docker/run.sh`.
**Expected:**
- `docker/artifacts/reward.txt` contains `1`.
- The agent log (`docker/artifacts/agent.log`) shows at least one `delegate(planner)` and one `todo_write` call firing.
**Pass/Fail:** [ ]
