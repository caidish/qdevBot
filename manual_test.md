# Manual Tests — Phase 23 Planning System Redesign

Follow these once the implementation plan is merged. Record results inline (replace `[ ]` with `[x]` for pass, `[F]` for fail).

## Setup

Activate the conda env and build:

```bash
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
npm install && npx tsc
```

Uses the default model from `~/.qdevbot/config/model.json`.

---

- [ ] **MT-1: Plan delegation creates a versioned plan file.**
  - **Precondition:** fresh `~/.qdevbot/workspace/plans/` (or move existing aside).
  - **Steps:**
    1. `npx qdevbot -m "plan a charge stability sweep for my device"`
    2. Observe the agent calls `delegate(role="planner", ...)`.
  - **Expected:** a new file at `~/.qdevbot/workspace/plans/{today}-charge-stability-sweep-v1.md` with sections `## Objective`, `## Background`, `## Implementation Plan` (with `- [ ]` checkboxes), `## Verification`, `## Risks`, `## Alternative Approaches`.

- [ ] **MT-2: Todo lifecycle + automatic reminder.**
  - **Precondition:** fresh session.
  - **Steps:**
    1. `npx qdevbot` (interactive mode).
    2. Send: *"Help me prepare a measurement: connect to instrument, calibrate, and take a sweep."*
    3. Expect the agent to call `todo_write` with 3 pending items (visible in the transcript).
    4. Reply with something deliberately off-topic: *"What's the weather today?"*
  - **Expected:** next agent turn receives a `<pending-todos>` block prepended to the user message (inspect via debug logging or session dump). StatusBar shows `3 todos` in cyan.

- [ ] **MT-3: Reminder dedup.**
  - **Precondition:** continuing MT-2.
  - **Steps:**
    1. Send another unrelated message: *"What's 2+2?"*.
    2. Inspect the raw prompt sent to the model (session log).
  - **Expected:** NO `<pending-todos>` block on this turn — the active set is unchanged since the last injection.

- [ ] **MT-4: Plan immutability / re-planning.**
  - **Precondition:** MT-1 completed; v1 file exists on disk.
  - **Steps:**
    1. `npx qdevbot -m "regenerate the charge stability sweep plan with smaller step size"`.
  - **Expected:** a new file `{today}-charge-stability-sweep-v2.md` created. The v1 file is untouched. If the planner tries v1 again it sees `error: plan_exists` and bumps the version.

- [ ] **MT-5: Todos survive compaction.**
  - **Precondition:** a session with 2-3 active todos (reach via MT-2 or similar).
  - **Steps:**
    1. Run `/compact` in the TUI.
    2. After compaction completes, ask: *"list current todos"*.
  - **Expected:** active todos are restored from `~/.qdevbot/workspace/compaction/todos.md` and appear in the response. `todo_read` returns the restored list.

- [ ] **MT-6: Onboarding refresh preserves config.**
  - **Precondition:** existing `~/.qdevbot/config/*.json`.
  - **Steps:**
    1. Modify `~/.qdevbot/workspace/subagent/PLANNER.md` by hand (e.g. add a comment).
    2. `npx qdevbot onboard`.
  - **Expected:** `~/.qdevbot/workspace/subagent/PLANNER.md` is refreshed to the template version (your manual edit is overwritten). `~/.qdevbot/config/*.json` files remain untouched.

- [ ] **MT-7: Planner subagent cannot write outside plans/.**
  - **Precondition:** a session where planner is delegated a task that tempts it to use `bash` or `write`.
  - **Steps:**
    1. `npx qdevbot -m "plan a measurement and also write a Python script to implement it"`.
  - **Expected:** planner refuses or ignores the script request; it only produces the plan file. Planner's tool list (visible in transcript) does NOT contain `bash`, `edit`, or `write`.

- [ ] **MT-8: StatusBar todo indicator.**
  - **Precondition:** fresh interactive session.
  - **Steps:**
    1. `npx qdevbot` (TUI).
    2. Observe StatusBar bottom line — no `todos` indicator yet.
    3. Trigger a `todo_write` (e.g. via MT-2).
  - **Expected:** StatusBar now shows `N todos` in cyan. After marking all completed, the indicator disappears.
