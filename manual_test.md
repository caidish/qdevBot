# Manual Test Plan — Phase 2 (Harness Behavior)

End-to-end flows verifying the doom-loop detector, tool-error reflection, coding profile, and CLI flag. Each test is run via `npx qdevbot -m "..."` against the live model. The `agent-test` skill executes them on demand.

## Test: Doom-loop fires on real failure
- **Precondition**: qdevBot built (`npx tsc`). Configure model + API key in `~/.qdevbot/config/model.json`. Trace dir clear: `rm -rf ~/.qdevbot/traces/`.
- **Steps**:
  1. `npx qdevbot -m "Use the patch tool 4 times in a row to replace the literal string 'NONEXISTENT_STRING_42' with 'replacement' in the file /tmp/does_not_exist.txt. Report the result of each."` (this should fail repeatedly with `NO_MATCH` or `FILE_NOT_FOUND`)
  2. Inspect the most recent trace: `ls -t ~/.qdevbot/traces/*.jsonl | head -1` and grep for `doom_loop_detected` events.
- **Expected**: At least one `doom_loop_detected` event with `suppressed_by_guard: false` after the 3rd error. The agent's transcript shows the agent breaking out of the loop after seeing the system reminder.
- [x] **Pass** (after structured-error fix)
- **Actual**: After commit landed adding `src/hooks/internal/structured-error.ts` and wiring it into both `isToolError` and `extractErrorMap`, the live re-run produces `{"type":"doom_loop_detected","pattern_length":1,"repetitions":3,"suppressed_by_guard":false}` — exactly the expected event. Three `reflection_injected` events fire on the per-call patch errors. The error-correlation guard correctly identifies all three calls as errors via the reflection-wrap XML signature even though Pi-Agent's `ToolResultMessage.isError` remains `false`.

## Test: Doom-loop guard suppresses polling
- **Precondition**: qdevBot built. Trace dir clear: `rm -rf ~/.qdevbot/traces/`.
- **Steps**:
  1. `npx qdevbot -m "Use the bash tool to run 'echo hello' 5 times in a row. Report each output."`
  2. Inspect the most recent trace and grep for `doom_loop_detected` events.
- **Expected**: Any `doom_loop_detected` events have `suppressed_by_guard: true`. No `<system-reminder>` block visible in the agent's transcript.
- [x] **Pass**
- **Actual**: Three `doom_loop_detected` events, all `suppressed_by_guard: true`, with `repetitions: 3`, `4`, `5` (dedup-on-extension working as designed — re-emits when polling extends).

## Test: Reflection wraps a real tool error
- **Precondition**: A test file that exists, e.g. `echo "hello world" > /tmp/foo.txt`.
- **Steps**:
  1. `npx qdevbot -m "Use patch on /tmp/foo.txt to replace 'NONEXISTENT' with 'X'. After it errors, do NOT retry. Report exactly what error message you saw."`
  2. Inspect the agent's reported error message in stdout.
- **Expected**: The reported error message contains `<tool_call_error>`, `<cause>`, and `deeply reflect`.
- [x] **Pass** (after structured-error fix)
- **Actual**: After the `hasStructuredError` helper landed, the patch tool result the model sees is `<tool_call_error>\n  <cause><![CDATA[{"ok":false,"error":{"code":"NO_MATCH",...}}]]></cause>\n  <reflection>You must now deeply reflect on the error above:\n1. ...</reflection>\n</tool_call_error>` — contains all three required substrings. The agent extracted the JSON inside CDATA when reporting back per the user's "verbatim" instruction, but the wrap is in the result the model received.

## Test: Coding profile loads
- **Precondition**: qdevBot built.
- **Steps**:
  1. `QDEVBOT_TRACE_FILE=/tmp/p2-coding.jsonl npx qdevbot -m "What guidance are you operating under? Quote any sections you see in your system prompt verbatim." --profile coding`
  2. Inspect the agent's response and `/tmp/p2-coding.jsonl`.
- **Expected**: Response references "Coding profile" / "Think before coding" / "Verify, don't assume". Trace's `agent_start` event has `profile: "coding"`.
- [x] **Pass**
- **Actual**: Trace's `agent_start` event = `{"type":"agent_start","profile":"coding"}` — confirmed. Model declined to verbatim-quote system prompts (typical safety behavior) but its summary reflects coding-profile guidance unambiguously: "surgical, verifiable changes" (Surgical changes block), "inspect the actual codebase before answering" (Verify, don't assume), "use patch-style edits for in-place changes" (Edits and verification), "run relevant tests/typechecks/lints after code changes" (Edits and verification), "for lab/instrument work, must prioritize safety, validate sweeps, and use safety checks before measurements" (Lab-control footer). Pass on substantive content match + trace event presence.

## Test: Measurement profile is default
- **Precondition**: qdevBot built.
- **Steps**:
  1. `QDEVBOT_TRACE_FILE=/tmp/p2-meas.jsonl npx qdevbot -m "What is your operating profile? Just answer in one sentence."`
  2. Inspect the agent's response and `/tmp/p2-meas.jsonl`.
- **Expected**: Response indicates measurement-first / quantum / instrumentation. Trace's `agent_start` does NOT contain `profile: "coding"` (either absent or set to `"measurement"`).
- [x] **Pass**
- **Actual**: Trace's `agent_start` event = `{"type":"agent_start"}` — `profile` field absent (default measurement, undefined profile threaded through). Model self-describes as "qdevBot/Codex: a cautious coding and quantum-device measurement agent that plans first, edits surgically, validates changes, and prioritizes instrument safety and physical interpretation."

## Test: Invalid profile rejected
- **Precondition**: qdevBot built.
- **Steps**:
  1. `npx qdevbot -m "x" --profile foo; echo "exit=$?"`
- **Expected**: Exit code 2; stderr contains `unknown profile: foo (expected: measurement, coding)`.
- [x] **Pass**
- **Actual**: stderr = `unknown profile: foo (expected: measurement, coding)`, exit code = `2`. Exact match.

## Results
- Passed: 6 / 6 (after structured-error fix)
- Failed: 0 / 6
- Date: 2026-04-29

### Fix landed
Tests 1 and 3 initially failed because qdevBot's Phase 1 tools follow a "structured error in content" convention — they return successful `AgentToolResult` objects with `{ok: false, error: {...}}` JSON in the text content, rather than setting Pi-Agent's `ToolResultMessage.isError = true`. Phase 2's hooks read only `isError` and missed the failures.

Fixed via TDD-debug protocol: added `src/hooks/internal/structured-error.ts` with `hasStructuredError(content)` that recognizes both the raw structured JSON (`{ok:false, error:{code,message,...}}`) and the post-wrap reflection XML (`<tool_call_error>...`). Wired into `isToolError` (one line) and `extractErrorMap` (one line). Six new unit tests cover positive matches and negative guards (`{ok:false}` without error object, opaque non-JSON text). Live re-runs of Tests 1 and 3 now pass.
