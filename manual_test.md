# Manual Test Plan — Phase 2 (Harness Behavior)

End-to-end flows verifying the doom-loop detector, tool-error reflection, coding profile, and CLI flag. Each test is run via `npx qdevbot -m "..."` against the live model. The `agent-test` skill executes them on demand.

## Test: Doom-loop fires on real failure
- **Precondition**: qdevBot built (`npx tsc`). Configure model + API key in `~/.qdevbot/config/model.json`. Trace dir clear: `rm -rf ~/.qdevbot/traces/`.
- **Steps**:
  1. `npx qdevbot -m "Use the patch tool 4 times in a row to replace the literal string 'NONEXISTENT_STRING_42' with 'replacement' in the file /tmp/does_not_exist.txt. Report the result of each."` (this should fail repeatedly with `NO_MATCH` or `FILE_NOT_FOUND`)
  2. Inspect the most recent trace: `ls -t ~/.qdevbot/traces/*.jsonl | head -1` and grep for `doom_loop_detected` events.
- **Expected**: At least one `doom_loop_detected` event with `suppressed_by_guard: false` after the 3rd error. The agent's transcript shows the agent breaking out of the loop after seeing the system reminder.
- [ ] Pass / Fail

## Test: Doom-loop guard suppresses polling
- **Precondition**: qdevBot built. Trace dir clear: `rm -rf ~/.qdevbot/traces/`.
- **Steps**:
  1. `npx qdevbot -m "Use the bash tool to run 'echo hello' 5 times in a row. Report each output."`
  2. Inspect the most recent trace and grep for `doom_loop_detected` events.
- **Expected**: Any `doom_loop_detected` events have `suppressed_by_guard: true`. No `<system-reminder>` block visible in the agent's transcript.
- [ ] Pass / Fail

## Test: Reflection wraps a real tool error
- **Precondition**: A test file that exists, e.g. `echo "hello world" > /tmp/foo.txt`.
- **Steps**:
  1. `npx qdevbot -m "Use patch on /tmp/foo.txt to replace 'NONEXISTENT' with 'X'. After it errors, do NOT retry. Report exactly what error message you saw."`
  2. Inspect the agent's reported error message in stdout.
- **Expected**: The reported error message contains `<tool_call_error>`, `<cause>`, and `deeply reflect`.
- [ ] Pass / Fail

## Test: Coding profile loads
- **Precondition**: qdevBot built.
- **Steps**:
  1. `QDEVBOT_TRACE_FILE=/tmp/p2-coding.jsonl npx qdevbot -m "What guidance are you operating under? Quote any sections you see in your system prompt verbatim." --profile coding`
  2. Inspect the agent's response and `/tmp/p2-coding.jsonl`.
- **Expected**: Response references "Coding profile" / "Think before coding" / "Verify, don't assume". Trace's `agent_start` event has `profile: "coding"`.
- [ ] Pass / Fail

## Test: Measurement profile is default
- **Precondition**: qdevBot built.
- **Steps**:
  1. `QDEVBOT_TRACE_FILE=/tmp/p2-meas.jsonl npx qdevbot -m "What is your operating profile? Just answer in one sentence."`
  2. Inspect the agent's response and `/tmp/p2-meas.jsonl`.
- **Expected**: Response indicates measurement-first / quantum / instrumentation. Trace's `agent_start` does NOT contain `profile: "coding"` (either absent or set to `"measurement"`).
- [ ] Pass / Fail

## Test: Invalid profile rejected
- **Precondition**: qdevBot built.
- **Steps**:
  1. `npx qdevbot -m "x" --profile foo; echo "exit=$?"`
- **Expected**: Exit code 2; stderr contains `unknown profile: foo (expected: measurement, coding)`.
- [ ] Pass / Fail
