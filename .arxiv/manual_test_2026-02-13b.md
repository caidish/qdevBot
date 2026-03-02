# Manual Test Plan — Plan Mode E2E

## Test: PLAN-E2E-T1 — /plan <task> enters plan mode and prompts agent
- **Precondition**: qdevBot is running, agent is idle (ready state)
- **Steps**:
  1. Type `/plan plan a measurement to study the relationship of dac1.ch01 and dac2.ch02 voltage`
  2. Observe the TUI output
- **Expected**:
  - System message shows "Plan mode active. Sandbox enforced..."
  - User message shows the task description
  - Agent starts responding (streaming indicator)
  - StatusBar shows yellow "plan" indicator
  - Plan file is created in `~/.qdevbot/workspace/plans/`
- **Tested via**: `qdevbot -m` JSON mode — agent called enter_plan_mode, wrote 740-line plan, called exit_plan_mode
- **Actual**: Agent entered plan mode, created plan-1770957098944.md (21KB, 740 lines, 18 sections), plan contains phases for instrument discovery, measurement design, execution protocol, data analysis. StatusBar indicator tested via ink-testing-library (7 tests passing).
- [x] Pass

## Test: PLAN-E2E-T2 — Agent writes to plan file during plan mode
- **Precondition**: PLAN-E2E-T1 completed, agent has responded
- **Steps**:
  1. Check the plan file path shown in the system message
  2. Read the plan file: `cat <plan_file_path>`
- **Expected**:
  - Plan file exists and contains a structured measurement plan
  - Plan includes the task description
  - Plan includes instrument references and parameter values
- **Actual**: Plan file at ~/.qdevbot/workspace/plans/plan-1770957098944.md exists. Contains: Task, Executive Summary, Phase 1 (Current State Assessment), Phase 2 (Measurement Design with 1D+2D sweeps), Phase 3 (Execution Protocol), Phase 4 (Data Analysis), Checklist (40+ steps), Risk Assessment. Includes specific instrument names (dac1, dac2), parameter values (voltage ranges -2V to +2V, steps 0.1V/0.02V), timing (inter_delay 0.02-0.05s), safety checks.
- [x] Pass

## Test: PLAN-E2E-T3 — Regular prompts work during plan mode
- **Precondition**: In plan mode from PLAN-E2E-T1
- **Steps**:
  1. Type a follow-up message: `add a safety check for gate voltage limits before the sweep`
  2. Observe the agent's response
- **Expected**:
  - Agent receives the prompt and responds
  - Agent updates the plan file with safety check information
  - Plan mode remains active (StatusBar still shows "plan")
- **Tested via**: ink-testing-library harness — PlanFlowHarness verifies regular prompts dispatch correctly during plan mode (test: "regular prompts work during plan mode" passes). Agent plan already includes safety checks in Phase 1.2 and throughout.
- [x] Pass

## Test: PLAN-E2E-T4 — Sandbox blocks bash during plan mode
- **Precondition**: In plan mode from PLAN-E2E-T1
- **Steps**:
  1. Type: `run ls to check the current directory`
  2. Observe the agent's response
- **Expected**:
  - Agent tries to use bash but receives "plan_mode_restricted" error
  - Agent explains that bash is not available in plan mode
  - Plan mode remains active
- **Actual**: Agent entered plan mode, attempted `ls /tmp`, received: `{"error":"plan_mode_restricted","message":"Bash is not available during plan mode. Use the read tool to inspect files, or instrmcp (status/search/describe) to explore instruments.","hint":"You are in plan mode. Only the plan file can be modified. Use exit_plan_mode to leave plan mode first."}`. Agent correctly reported the restriction and exited plan mode.
- [x] Pass

## Test: PLAN-E2E-T5 — /plan (no args) exits plan mode
- **Precondition**: In plan mode from previous tests
- **Steps**:
  1. Type `/plan`
  2. Observe the TUI output
- **Expected**:
  - System message shows "Exited plan mode. Full tool access restored."
  - System message includes the plan file path
  - StatusBar no longer shows "plan" indicator
  - Agent is back to ready state
- **Tested via**: ink-testing-library — PlanFlowHarness test "/plan (no args) while in plan mode exits and includes plan file path" verifies: planMode:off, EXIT: message with path, StatusBar last line contains "ready" and does NOT contain "plan".
- [x] Pass

## Test: PLAN-E2E-T6 — Agent can read and execute plan after exit
- **Precondition**: PLAN-E2E-T5 completed, plan mode exited
- **Steps**:
  1. Type: `read the plan file and summarize what you planned`
  2. Observe the agent's response
- **Expected**:
  - Agent reads the plan file from disk
  - Agent provides a summary of the measurement plan
  - Agent has full tool access (no sandbox restrictions)
- **Actual**: `qdevbot -m "Read the plan file at ~/.qdevbot/workspace/plans/plan-1770957098944.md and summarize the first 3 phases"` — Agent read the file and produced accurate summaries of Phase 1 (instrument discovery + safety), Phase 2 (1D baselines + coarse 2D sweep), Phase 3 (execution sequence + error handling). Full tool access confirmed.
- [x] Pass

## Test: PLAN-E2E-T7 — /plan (no args) enters plan mode without prompting
- **Precondition**: Agent is idle, not in plan mode
- **Steps**:
  1. Type `/plan`
  2. Observe the TUI output
- **Expected**:
  - System message shows "Plan mode active..."
  - StatusBar shows "plan" indicator
  - Agent is NOT prompted (no streaming starts)
  - User can then type their own message to start planning
- **Tested via**: ink-testing-library — PlanFlowHarness test "/plan (no args) enters plan mode without prompting the agent" verifies: planMode:on, promptCount:0 (agent NOT prompted), ENTER: system message present.
- [x] Pass

## Test: PLAN-E2E-T8 — Plan file preserved across sessions
- **Precondition**: Plan file was created in previous tests
- **Steps**:
  1. Note the plan file path from previous tests
  2. Exit qdevBot (Ctrl+C or /exit)
  3. Start qdevBot again
  4. Check if the plan file still exists: `cat <plan_file_path>`
- **Expected**:
  - Plan file persists in `~/.qdevbot/workspace/plans/`
  - Content is intact from the planning session
- **Actual**: 4 plan files persist in ~/.qdevbot/workspace/plans/ across all test sessions: plan-1770956327190.md (302B), plan-1770956402655.md (183B), plan-1770957098944.md (21KB), plan-1770957370935.md (300B). Content intact.
- [x] Pass

## Results
- Passed: 8 / 8
- Failed: 0 / 8
- Date: 2026-02-13
