# Phase 2 — Harness Behavior Design

**Date:** 2026-04-29
**Status:** Proposed
**Scope:** Phase 2 from `research.md` §6 — port ForgeCode's harness-behavior layer (doom-loop detection, tool-error reflection) and add an opt-in coding profile.

## Goal

Port ForgeCode's harness-behavior layer to qdevBot. Specifically:

- **Doom-loop detector** — port Forge's pattern algorithm (length-1..N, threshold = 3 consecutive repetitions) with one physics-aware modification: an error-correlation guard that suppresses firing unless a majority of the matched calls produced errors.
- **Tool-error reflection** — match Forge's single-stage approach: every tool error is wrapped with a reflection prompt embedded in the tool result XML, attached at tool-execute time.
- **Coding profile** — a `--profile coding` CLI flag plus config field that swaps in a coding-focused prompt section. Layers Karpathy-style discipline (think before coding, simplicity, surgical changes, goal-driven execution) on top of Forge-style tooling discipline (verify with tools, run tests after edits, mark todos complete only after verification).

This is research.md §6 items #5 (coding-mode prompt section), #6 (loop + failure recovery transforms), and the prompt-level half of #8 (post-edit validation). Telemetry export (#11) is already shipped via Phase 28's `TraceEmitter`; this phase only extends its event vocabulary.

## Non-goals

- **New telemetry workstream.** Phase 28 already shipped `src/telemetry/trace.ts`. We extend the `TraceEvent` union; we do not add a new emitter.
- **Semantic-similarity doom-loop detection.** Lexical pattern detection on `(toolName, canonicalArgs)` is enough.
- **Multi-stage reflection escalation.** Forge ships single-stage; the `forge-tool-retry-message.md` template with `{{attempts_left}}` is dead code in the reference tree. Match Forge — one consistent reflection text on every error.
- **Hard-mechanism todo verification** (schema-level evidence field). Defer to Phase 5 if telemetry shows the prompt-level guidance is insufficient.
- **Auto-detection of coding vs. measurement profile from cwd.** Explicit `--profile` flag only.
- **A separate top-level agent profile** à la Forge's `forge`/`muse`/`sage` split. qdevBot stays single-agent — coding profile is a prompt-section swap, not a new agent identity.
- **Prompt-cache invalidation handling.** Profile changes shift the prompt prefix and may invalidate the prefix cache; we accept this for now.
- **Per-tool reflection text.** A single shared reflection template suffices for all tools.

## Locked design decisions

These were agreed during brainstorming and are not open for re-litigation in the implementation plan:

1. **Doom-loop algorithm = port of Forge's `crates/forge_app/src/hooks/doom_loop.rs`** — pattern detection at the suffix, lengths 1..N, threshold = 3 repetitions.
2. **Error-correlation guard is required by default** (`errorCorrelationRequired: true`). qdevBot diverges from Forge here because measurement workflows legitimately poll the same tool — without the guard, polling triggers false positives.
3. **Doom-loop reminder is appended as a synthetic user-role message** at the end of context (matches Forge). It is NOT prepended to the last user message — the detector fires mid-tool-loop where the last message is typically a tool result, so prepending would land in the wrong place.
4. **Reflection is single-stage and unconditional.** Every tool error is wrapped. No attempt counter, no escalation. Default exclusion list contains only `safety_check`.
5. **Reflection wrapper runs AFTER the background-task wrapper.** Background-wrapped synthetic `{backgrounded: true}` results are not treated as errors and pass through unchanged.
6. **Coding profile is opt-in via `--profile coding`** (CLI) or `profile: "coding"` (config). Default is `measurement`. Per-session. No environment variable, no auto-detection.
7. **Coding profile is additive, not replacement.** SOUL.md, AGENTS.md, workspace memory all still load. The coding section appears once near the top of the assembled prompt.
8. **Coding profile flips `tools.patch.validation.enabled` to default-on.** User-set values still win — this is a default change, not a hard override.
9. **`harness/` is rejected as a directory name; `src/hooks/` is the home for the two hook-shaped behaviors**, with the prompt section living at `src/prompts/sections/coding-profile.ts`. Mechanism-based split, not phase-based.
10. **CLI flag is `--profile`, config field is `profile`.** `--mode` already means `interactive | json | rpc` and is not renamed.

## Architecture

Two new source files for hooks, one new prompt section, plus edits to `cli.ts`, `config.ts`, `agent.ts`, `tools/index.ts`, and `telemetry/trace.ts`.

```
src/hooks/                       NEW directory
  doom-loop.ts                   detector + transformContext stage
  reflection.ts                  tool-execute wrapper for error results
  index.ts                       HooksConfig types, factory exports

src/prompts/sections/
  coding-profile.ts              NEW   coding-focused prompt section
  identity.ts (or context.ts)    EDIT  conditionally include coding-profile section

src/cli.ts                       EDIT  parse --profile flag
src/config.ts                    EDIT  add `profile` and `hooks` config fields
src/agent.ts                     EDIT  wire doom-loop transform; thread profile to prompts
src/tools/index.ts               EDIT  apply reflection wrapper around all tool exec
src/telemetry/trace.ts           EDIT  extend TraceEvent union (doom_loop_detected,
                                        reflection_injected, agent_start.profile)

tests/hooks/                     NEW
  test-doom-loop.ts
  test-reflection.ts
tests/prompts/                   NEW
  test-coding-profile.ts
tests/
  test-cli.ts                    NEW   (no CLI tests exist today; flat convention)
```

Three new behavior files, three new test files. Smaller surface than Phase 1 (which had 9 new src files).

### No new npm dependencies

All work is in-tree. No new packages.

## Doom-loop detector

### Algorithm (port of Forge's, with error-correlation guard)

1. **Extract signatures.** Walk the conversation messages, collect every assistant tool call as `(toolName, canonicalArgs)` where `canonicalArgs` is `JSON.stringify` with sorted keys. This is a flat sequence in chronological order. Tool calls without resolvable arguments are skipped (never crash).
2. **Pattern detection at the suffix.** For pattern length `L = 1..signatures.length`, count how many times the last-`L` slice repeats consecutively, walking backwards from the most recent call. If any `L` produces ≥ `threshold` (default 3) repetitions, that's a candidate.
3. **Error-correlation guard.** When `errorCorrelationRequired: true`, look at the tool results corresponding to the matched signatures. If fewer than `errorMajorityFraction` (default 0.5) of those calls produced an error, **suppress** the detection. Only fire if a majority errored.
4. **Dedup.** Track the last detection's `(patternLength, repetitions)` tuple in session-scoped detector state. Re-fire only when the new detection extends beyond the last one (i.e., the model continued the loop after our previous reminder).

### Injection point

A `transformContext` async stage, slotting in **before** the existing tool-result pruner so the detector sees full results (not pruned placeholders). The transform chain becomes:

```
doom-loop  →  pruner  →  state-loader  →  auto-recall  →  pending-todos
```

Because the detector fires mid-loop (the last message is typically a tool result, not a user message), it does **not** use the `if last is user, skip` early-return pattern that auto-recall and pending-todos use. When fired, it appends a synthetic user-role message containing the reminder block:

```xml
<system-reminder>
You appear to be stuck in a repetitive loop, having made N similar tool calls
without progress. Reconsider your approach. Try a different tool or different
arguments. If still stuck, explain what you're trying to accomplish and ask for
clarification.
</system-reminder>
```

### Why append a synthetic user message

The existing transforms prepend to the last user message because they fire on user-input boundaries. Doom-loop fires mid-tool-loop, where there is no upcoming user message. Appending a synthetic user-role message is the correct injection style — Forge does the same.

### Config

```ts
config.hooks.doomLoop = {
  enabled: true,
  threshold: 3,                    // Forge default; ≥3 repetitions of any pattern length
  errorCorrelationRequired: true,  // qdevBot-specific physics-aware guard
  errorMajorityFraction: 0.5,      // ≥50% of matched calls must have errored
};
```

### Telemetry

```ts
| { type: "doom_loop_detected"; pattern_length: number; repetitions: number; suppressed_by_guard: boolean }
```

`suppressed_by_guard` fires even when we do **not** inject — Phase 5 wants visibility into how often the guard saved a false positive.

### Failure modes

| Scenario | Behavior |
|---|---|
| Tool call without resolvable args | Skip that signature; never crash |
| Conversation has no assistant tool calls | No-op |
| `enabled: false` | Factory returns identity transform |
| Detector throws | Emit warning to stderr, return messages unchanged |

## Tool-error reflection

### Mechanism

Wrap every tool's `execute()` so that error results are augmented with a reflection prompt. Same wrapper pattern Phase 21 used for background-task interception:

- `wrapToolForReflection(tool, config, traceEmitter)` for `AgentTool`
- `wrapToolDefinitionForReflection(tool, config, traceEmitter)` for `ToolDefinition`

**Wrap order:** `original execute` → `background wrapper` → `reflection wrapper`. The reflection wrapper inspects the result; if it indicates an error, it transforms the result content. Otherwise it passes through untouched. Pure post-processing, never throws.

### Output shape (Forge-exact XML)

```xml
<tool_call_error>
  <cause><![CDATA[
{original error message}
  ]]></cause>
  <reflection>
You must now deeply reflect on the error above:
1. Pinpoint exactly what was wrong with the tool call — was it the wrong tool,
   incorrect or missing parameters, or malformed structure?
2. Explain why that mistake happened. Did you misunderstand the tool's schema?
   Miss a required field? Misread the context?
3. Make the correct tool call as it should have been made.

Do NOT skip this reflection.
  </reflection>
</tool_call_error>
```

The reflection text lives as a constant in `src/hooks/reflection.ts` (no template engine — it's static). The `cause` block preserves the original error verbatim inside CDATA so error text with XML-like characters does not break parsing.

### Error detection heuristic

A result is an error if **any** of the following hold:
- The result is a thrown exception caught by the wrapper
- The result object has `isError === true`
- The result object has an `error` field that is truthy

Synthetic `{backgrounded: true}` results from the background wrapper have none of these and pass through unchanged.

### Config

```ts
config.hooks.reflection = {
  enabled: true,
  neverReflectTools: ["safety_check"],  // lab-control: safety errors stay raw
};
```

`safety_check` is the only default exclusion — its error text is already structured for the model. Configurable so the user can opt-out additional tools.

### Wiring point

`src/tools/index.ts`. Both `createBaseToolsOverride` and `createCustomTools` apply the reflection wrapper after the background wrapper:

```ts
const wrapped = wrapToolForBackground(tool, bgConfig, manager, signal);
const reflected = hooksConfig.reflection.enabled
  ? wrapToolForReflection(wrapped, hooksConfig.reflection, traceEmitter)
  : wrapped;
```

### Telemetry

```ts
| { type: "reflection_injected"; tool_name: string; call_id: string }
```

Emitted only when the wrapper actually augments a result.

### Failure modes

| Scenario | Behavior |
|---|---|
| `isError` flag missing on result | Heuristic: check for `error` field; if none, treat as success |
| Tool in `neverReflectTools` errors | Pass through unchanged |
| Wrapper throws (shouldn't happen) | Log to stderr, return original result |
| Background-wrapper synthetic `{backgrounded: true}` | Treat as success — that result is not a tool error |

## Coding profile

### Activation

Config field `profile: "measurement" | "coding"` (default `"measurement"`) plus CLI flag `--profile coding`. CLI flag overrides config; config overrides default. Per-session.

### CLI

`src/cli.ts` parses `--profile <value>` alongside the existing `--mode`, `--model`, `--cwd`. Validates against `["measurement", "coding"]`. Invalid values exit 2 with `unknown profile: foo (expected: measurement, coding)`.

### Prompt section

`src/prompts/sections/coding-profile.ts` exports `buildCodingProfileSection(profile: Profile): string | null` — returns the section text when `profile === "coding"`, returns `null` otherwise. Wired into the existing prompt assembly so the section appears once near the top of the assembled prompt, after identity and before tool descriptions.

### Section content (~50 lines)

```markdown
## Coding profile

You are operating in coding mode for software-engineering tasks. This guidance
layers on top of your base identity. Lab-control safety guards are NOT relaxed.

### Think before coding
- State your assumptions explicitly. If uncertain, ask before implementing.
- Don't pick silently between multiple interpretations — surface them.
- If a simpler approach exists, say so.
- If something is unclear, stop. Name what's confusing. Ask.

### Simplicity first
- Minimum code that solves the problem. Nothing speculative.
- No abstractions for single-use code. No flexibility you weren't asked for.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite.

### Surgical changes
- Touch only what you must. Don't "improve" adjacent code or formatting.
- Don't refactor things that aren't broken. Match existing style.
- If you notice unrelated dead code, mention it — don't delete it.
- Every changed line should trace directly to the user's request.

### Verify, don't assume
- ALWAYS verify codebase facts with `read` / `fs_search` / `find_files`
  before answering. Never rely on prior knowledge of how this code works.
- "Where is X" or "how does Y work" → locate the actual definition first.

### Edits and verification
- Use `patch` for any change. `multi_patch` when multiple edits in one file
  must succeed atomically.
- After edits, run the project's tests / typecheck / lint. Don't ask permission.
- Convert tasks to verifiable goals: "fix the bug" → "write a test that
  reproduces it, then make it pass."

### Todos
- Use `todo_write` frequently. Mark a todo `completed` ONLY after
  (1) the implementation has actually executed and
  (2) it is verified (test pass, file diff, build green).
- Don't batch completions. Mark each todo done as soon as it actually is.

### Failures
- When a tool errors or a test fails, reflect on the cause before retrying.
  The same call with the same args produces the same error.
- After two failed retries, stop and explain what you've tried.
- Don't claim a task done when tests are failing.

### Lab-control still applies
- Coding mode does NOT disable measurement safety. Do not bypass
  `safety_check`. Do not call `instrmcp` for non-measurement purposes.
```

Three Karpathy-style discipline blocks (think-before, simplicity, surgical) + four Forge-style tooling blocks (verify, edits/verification, todos, failures) + a lab-control footer.

### Lab-control gate flip

When `profile === "coding"`, the existing `tools.patch.validation.enabled` flag (Phase 1's lab-control gate) flips to default-on. In `measurement` mode it stays default-off. User-set values still win — this is a default change, not a hard override.

### Telemetry

`agent_start` gains a `profile` field:

```ts
| { type: "agent_start"; model?: string; profile?: "measurement" | "coding" }
```

### Failure modes

| Scenario | Behavior |
|---|---|
| `--profile foo` (invalid) | CLI exits 2 with `unknown profile: foo (expected: measurement, coding)` |
| `profile` field missing in config | Default to `measurement` |
| Coding section file missing on disk | Return `null` (section omitted), warn to stderr |

## Configuration

Full `config.profile` and `config.hooks` block (defaults inline; nothing required from the user):

```ts
config.profile = "measurement";   // "measurement" | "coding"

config.hooks = {
  doomLoop: {
    enabled: true,
    threshold: 3,
    errorCorrelationRequired: true,
    errorMajorityFraction: 0.5,
  },
  reflection: {
    enabled: true,
    neverReflectTools: ["safety_check"],
  },
};
```

Both `profile` and `hooks` are optional in `setting.json`. `splitOldConfig` and `composeConfig` round-trip them losslessly (same pattern Phase 1 used for `tools`). Default object materialized via `resolveHooksConfig(config)` — mirrors `resolveToolsConfig`.

## Telemetry

Extending the existing `TraceEvent` union in `src/telemetry/trace.ts`:

```ts
| { type: "agent_start"; model?: string; profile?: "measurement" | "coding" }
| { type: "doom_loop_detected"; pattern_length: number; repetitions: number; suppressed_by_guard: boolean }
| { type: "reflection_injected"; tool_name: string; call_id: string }
```

`agent_start` extension is one line. The two new events are emitted from inside the doom-loop transform and the reflection wrapper. No new file in `src/telemetry/`.

## Testing strategy

Targeting roughly Phase 1 coverage density (~60+ unit cases across the new code) plus integration tests for the wiring points and a 6-case manual plan. Each unit test names a specific behavior or boundary, not just a category.

### Unit tests (vitest, no network, no subprocess)

#### `tests/hooks/test-doom-loop.ts` (~25 cases)

**Detection algorithm (port of Forge):**
- Empty signature stream → no detection
- Single tool call → no detection (below threshold)
- Two consecutive identical → no detection (default threshold = 3)
- Three consecutive identical → detection at length 1, repetitions 3
- `[A,B,C][A,B,C][A,B,C]` → detection at length 3, repetitions 3
- `[A,B][A,B][A,B]` → detection at length 2, repetitions 3
- `[A,B,C][A,B]` partial trailing match → no detection
- `[A,A,B]` → no detection (most recent breaks pattern)
- Mixed long history `[1,2,3,1,2,3,4,5,4,5,4,5]` → detection on `[4,5]`
- Custom threshold = 2 → fires earlier
- Different args on same tool → does not match (e.g., `read{path:a}` vs `read{path:b}`)

**Args canonicalization:**
- `{a:1,b:2}` and `{b:2,a:1}` produce identical signatures
- Nested objects sorted recursively
- Tools with no args produce stable empty signature

**Error-correlation guard:**
- All-success polling pattern with `errorCorrelationRequired=true` → suppressed; emits `suppressed_by_guard: true`
- All-error pattern → fires; emits `suppressed_by_guard: false`
- 50/50 split with `errorMajorityFraction=0.5` → fires (≥ threshold)
- 50/50 split with `errorMajorityFraction=0.66` → suppressed
- Same all-success pattern with `errorCorrelationRequired=false` → fires (Forge-exact mode)

**Dedup and re-fire:**
- Same `(patternLength, repetitions)` detected twice in a row → injected once
- Loop extends from 3 → 4 repetitions → re-fires (confirms "extended detection" behavior)
- Loop breaks then resumes with different pattern → fires for the new pattern

**Injection format:**
- Appended message has `role: "user"`
- Content contains `<system-reminder>` block with the count baked in
- Original message array unmodified (functional clone returned)

**Failure & gating:**
- `enabled: false` → identity transform
- Tool call with malformed/unparseable args → signature skipped, never crashes
- Detector throws on internal bug → catches, warns to stderr, returns messages unchanged

#### `tests/hooks/test-reflection.ts` (~18 cases)

**Error detection heuristic:**
- Result with `isError: true` → wrapped
- Result with `error: "..."` truthy field → wrapped
- Result with `error: null` → passes through
- Wrapper catches a thrown exception → wrapped with the thrown message in `<cause>`
- Result lacking error markers → passes through unchanged
- Background synthetic `{backgrounded: true, taskId: "bg-001"}` → passes through (not an error)

**Output shape:**
- Wrapped result is parseable as XML (use a tiny parser fixture or string-asserts)
- `<cause>` content matches original error message byte-for-byte (CDATA-wrapped)
- `<reflection>` text matches the constant template verbatim
- Error text containing `]]>` → CDATA-escaped via split-and-rejoin so XML stays valid
- Error text with newlines preserved
- Empty error string → wraps with empty `<cause><![CDATA[]]></cause>`, still valid XML

**Configuration:**
- `neverReflectTools: ["safety_check"]` → safety_check error passes through unchanged
- `enabled: false` → wrapper is identity
- Tool name normalization: `"InstrMCP"` and `"instrmcp"` matched case-sensitively (Forge convention)

**Telemetry:**
- Emits `reflection_injected` with `tool_name` and `call_id` on every wrap
- Does NOT emit on success-path passthroughs
- Does NOT emit when `neverReflectTools` excludes the call

**Wrapper interface:**
- `AgentTool` shape preserved: `name`, `label`, `parameters`, all metadata fields
- `ToolDefinition` shape preserved: `promptSnippet`, schema, etc.
- Wrapped tool is callable with same signature; result type unchanged on success

#### `tests/prompts/test-coding-profile.ts` (~10 cases)

**Section presence:**
- `profile: "measurement"` → `buildCodingProfileSection` returns `null`
- `profile: "coding"` → returns non-null string
- Section omitted from prompt when null
- Section appears once and only once when included

**Section content:**
- Contains all four Karpathy block headings (`Think before coding`, `Simplicity first`, `Surgical changes`, `Goal-Driven Execution` text)
- Contains the four Forge-style block headings (`Verify, don't assume`, `Edits and verification`, `Todos`, `Failures`)
- Contains the lab-control footer mentioning `safety_check` and `instrmcp`
- Length under 60 lines (project convention)

**Lab-control gate flip:**
- Profile = `coding`, no user override → `tools.patch.validation.enabled` resolves to `true`
- Profile = `measurement`, no user override → resolves to `false`
- User explicitly sets `tools.patch.validation.enabled = false` with profile `coding` → user value wins
- User explicitly sets `tools.patch.validation.enabled = true` with profile `measurement` → user value wins

#### `tests/test-cli.ts` (NEW, ~8 cases)

- `--profile coding` parses to `args.profile === "coding"`
- `--profile measurement` parses to `args.profile === "measurement"` (explicit default)
- `--profile foo` exits with code 2 and prints `unknown profile: foo (expected: measurement, coding)` to stderr
- No `--profile` flag → `args.profile === undefined` (so config can decide)
- CLI `--profile coding` overrides `setting.json` profile field
- `setting.json: { profile: "coding" }` with no CLI flag → resolves to `coding`
- Mixed flags: `--mode interactive --profile coding --model X` parses each correctly
- `--help` text includes the `--profile` description

#### `tests/test-config.ts` (existing test file gains ~6 cases)

- `splitOldConfig` produces a `setting.json` containing `profile` and `hooks`
- `composeConfig` round-trips both fields losslessly
- `resolveHooksConfig(config)` materializes defaults when fields are missing
- Partial `hooks.doomLoop = { threshold: 2 }` merges with default `errorCorrelationRequired: true`
- `resolveToolsConfig` honors profile-driven default flip for `validation.enabled`
- Invalid profile value in config → exits 2 at config-load time

### Integration tests (~6 cases, may write temp files; no docker)

`tests/integration/test-phase2-wiring.ts` (NEW):
- Session start with `profile: "coding"` → assembled system prompt contains the coding-profile section
- Session start with `profile: "measurement"` → does not contain it
- Tool wrap order: a tool that returns `{backgrounded: true}` (background path) is NOT wrapped by reflection; a tool that throws is wrapped
- Doom-loop transform sits **before** the tool-result pruner in the resolved transform chain (assert order via debug-exposed chain or by simulating both transforms and checking the detector saw a non-pruned result)
- `agent_start` trace event emitted by `TraceEmitter` includes `profile` field
- Doom-loop firing produces a `doom_loop_detected` event with the correct `pattern_length` and `repetitions`

### Manual test plan (`manual_test.md`, written at implementation time, ~6 cases)

End-to-end via `npx qdevbot -m "..."` against the live model. Each test follows the project format (Test name, Precondition, Steps, Expected, Pass/Fail checkbox).

1. **Doom-loop fires on real failure.** Force a tool-call loop by giving the agent an impossible task with a single broken tool. Expected: after 3 identical-error repetitions, the next prompt context contains the `<system-reminder>` block; the model breaks the loop in its next response.
2. **Doom-loop guard suppresses polling.** Ask the agent to poll instrMCP voltage 5 times in succession with sleep between. Expected: `suppressed_by_guard: true` events appear in the trace; no reminder injected.
3. **Reflection appears on tool error.** Run a `patch` with a non-matching `old_string`. Expected: the tool result the model sees contains the `<tool_call_error><cause><reflection>` XML; the model's next turn references the reflection guidance.
4. **Coding profile loads.** Run `npx qdevbot -m "..." --profile coding`. Expected: dump the system prompt (via debug flag or trace inspection); the `## Coding profile` section is present.
5. **Measurement profile is default.** Run `npx qdevbot -m "..."` with no flags. Expected: no coding-profile section in the system prompt; `tools.patch.validation.enabled` defaults to `false` in the resolved config.
6. **Invalid profile rejected.** Run `npx qdevbot --profile foo`. Expected: exit code 2, stderr matches expected error message; nothing else runs.

Manual tests trigger the `agent-test` skill at execution time per project convention.

## Failure modes and edge cases

| Scenario | Behavior |
|---|---|
| Doom-loop fires on a measurement polling loop with errors | Correct behavior — the model is genuinely stuck despite legitimate polling |
| Reflection text doubles model output tokens on error-heavy sessions | Pure tradeoff. Disable per-session via `hooks.reflection.enabled = false` |
| Coding profile leaks into measurement workflows | Profile is per-session, no persistence. Lab-control gates remain independently configurable |
| User sets both CLI `--profile` and config `profile` | CLI wins |
| Detector and reflection both fire in the same turn | Both emit telemetry events; reminder appended after pruner runs, reflection wrapped at tool-result time. No interaction issues |
| Conversation older than the detector's session lifetime (e.g., resumed via session-id) | Detector state is in-memory per session. After resume, the detector starts fresh — may re-fire on a loop that was already reminded. Acceptable |

## Risks

- **Doom-loop false positives despite the error guard.** Possible if the model legitimately retries-with-errors three times in a row. Mitigation: track `suppressed_by_guard` rate in telemetry; if false-positive rate is non-trivial in real runs, raise `errorMajorityFraction` to 0.66.
- **Reflection text doubles error response tokens.** Real cost on error-heavy sessions. Mitigation: opt-out via `neverReflectTools` for noisy tools; opt-out wholesale via `hooks.reflection.enabled = false`.
- **Coding profile shifts prompt prefix and invalidates prefix cache.** Profile changes are infrequent enough that we accept this. Future: mid-prompt profile injection rather than top-of-prompt, if cache misses become measurable.
- **Pattern detection cost (O(N²) over conversation).** Forge runs this in production; qdevBot sessions cap below 1000 tool calls in practice. If a long session exhibits slowdown, batch the detector to run every K turns instead of every turn.
- **Wrap order interaction with future tool wrappers.** Reflection runs after background; future Phase 3 wrappers (e.g., parallel-delegation) need to declare their order explicitly. Mitigation: document the wrap order in `src/tools/index.ts` and add a wrap-order test.

## Out of scope but adjacent (track for future phases)

- **Hard-mechanism todo verification** (schema-level evidence field). Defer to Phase 5 if telemetry shows the prompt-level guidance is insufficient.
- **Multi-stage reflection escalation.** Single-stage is enough. If telemetry shows persistent post-reflection errors, add a heavier intervention later.
- **Forge-style separate agent profiles** (`forge`/`muse`/`sage`). qdevBot stays single-agent until Phase 3 introduces `qdev-research` / `qdev-measurement`.
- **Per-tool reflection text.** Single shared template suffices.
- **Prompt-cache awareness.** Mid-prompt profile injection if cache invalidation cost becomes measurable.
- **Trace consumer / dashboard.** Phase 28 ships JSONL traces; visualization is out of scope here.
