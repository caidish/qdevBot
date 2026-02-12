# Background Tool Execution — Manual Tests

## BG-T1: TypeScript compilation passes
- **Precondition**: Project root
- **Steps**:
  1. Run `npx tsc --noEmit`
- **Expected**: Zero errors, clean exit
- [x] Pass

## BG-T2: All automated tests pass
- **Precondition**: Project root
- **Steps**:
  1. Run `npx vitest run`
- **Expected**: 396 tests pass across 5 test files, 0 failures
- [x] Pass

## BG-T3: BackgroundTaskManager creates tasks with incrementing IDs
- **Precondition**: Node REPL or inline test
- **Steps**:
  1. Run inline Node test with BackgroundTaskManager create/complete/getRunning
- **Expected**: t1.id=bg-001, t2.id=bg-002, status=running, running=2, after complete status=completed, running=1
- [x] Pass

## BG-T4: Wrapper passes through fast tool results (zero overhead)
- **Precondition**: Node with ESM
- **Steps**:
  1. Run wrapped fast tool with 5000ms timeout
- **Expected**: result=quick, bg tasks=0 (no background task created)
- [x] Pass

## BG-T5: Wrapper backgrounds slow tool on timeout
- **Precondition**: Node with ESM
- **Steps**:
  1. Run wrapped slow tool (500ms exec, 100ms timeout)
- **Expected**: backgrounded=true, taskId=bg-001, final status=completed
- [x] Pass

## BG-T6: check_background tool lists tasks
- **Precondition**: Node with ESM
- **Steps**:
  1. Create 2 tasks, call check_background({ list: true })
- **Expected**: count=2, both tasks listed with running status
- [x] Pass

## BG-T7: Config resolves defaults correctly
- **Precondition**: Node with ESM
- **Steps**:
  1. Call resolveBackgroundConfig with default and custom configs
- **Expected**: defaults: enabled=true, instrMcpTimeoutMs=60000, bashTimeoutMs=120000; custom: enabled=false, bashTimeoutMs=30000, instrMcpTimeoutMs=60000
- [x] Pass

## BG-T8: TUI StatusBar shows background task count (visual)
- **Precondition**: qdevbot running with TUI
- **Steps**:
  1. Launch `npx qdevbot`
  2. Observe the StatusBar at the bottom
- **Expected**: No "bg" indicator when no background tasks (baseline check). StatusBar shows model + phase as normal.
- [ ] Skipped (requires human)

## BG-T9: Ctrl+B keybinding registered (visual)
- **Precondition**: qdevbot running with a tool executing
- **Steps**:
  1. Launch `npx qdevbot`
  2. Ask it to run a long bash command
  3. While tool is executing, press Ctrl+B
- **Expected**: If tool is running, Ctrl+B triggers background signal (tool moves to background with ⇡ icon)
- [ ] Skipped (requires human)

## BG-T10: ToolPanel shows backgrounded icon (visual)
- **Precondition**: qdevbot running, a tool backgrounded
- **Steps**:
  1. Trigger a background tool execution (via Ctrl+B or timeout)
  2. Observe the ToolPanel display
- **Expected**: Backgrounded tool shows ⇡ icon and "→ bg-001 (running in background)" summary
- [ ] Skipped (requires human)

## Results
- Passed: 7 / 10
- Skipped: 3 / 10 (require human visual inspection)
- Failed: 0 / 10
- Date: 2026-02-12
