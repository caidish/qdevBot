# Phase 2 — Harness Behavior Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port ForgeCode's harness-behavior layer to qdevBot — doom-loop detector with physics-aware error-correlation guard, single-stage tool-error reflection wrapper, and an opt-in `--profile coding` mode that swaps in implement-and-verify guidance.

**Architecture:** Three independent components: (1) a `transformContext` stage in `src/hooks/doom-loop.ts` that detects repeating tool-call patterns and appends a synthetic user-role reminder; (2) a tool-execute wrapper in `src/hooks/reflection.ts` that augments error results with reflection XML; (3) a prompt section in `src/prompts/sections/coding-profile.ts` selected by a new `profile: 'measurement' | 'coding'` config field plus `--profile` CLI flag. Each behavior is gated by its own `enabled` flag for lab-control safety.

**Tech Stack:** TypeScript (strict, ESM), `typebox` 1.x, `@mariozechner/pi-agent-core` `AgentMessage` types, `@mariozechner/pi-coding-agent` `ToolDefinition`, vitest. No new npm dependencies.

**Spec:** `docs/superpowers/specs/2026-04-29-phase-2-harness-behavior-design.md` (commits `37513a2` + `1a57368` on main).

---

## File Structure

| Path | Action | Responsibility |
|---|---|---|
| `src/hooks/doom-loop.ts` | NEW | Detector algorithm + transformContext stage + per-session dedup state |
| `src/hooks/reflection.ts` | NEW | Tool-execute wrapper for error results (AgentTool + ToolDefinition) |
| `src/hooks/index.ts` | NEW | `HooksConfig`, `DoomLoopConfig`, `ReflectionConfig`, `resolveHooksConfig`, factory exports |
| `src/prompts/sections/coding-profile.ts` | NEW | `buildCodingProfileSection(profile)` returns section text or null |
| `src/cli.ts` | EDIT | Parse `--profile` flag; reject invalid values |
| `src/config.ts` | EDIT | Add `profile` field to `QdevBotConfig` and `SettingConfig`; round-trip in `splitOldConfig`/`composeConfig`; profile-driven default flip in `resolveToolsConfig`; export `Profile` type |
| `src/agent.ts` | EDIT | Wire doom-loop transform at head of `transformContext` chain; thread `profile` to prompt builder; pass `profile` to `agent_start` trace event |
| `src/tools/index.ts` | EDIT | Apply reflection wrapper after background wrapper for both base and custom tools |
| `src/telemetry/trace.ts` | EDIT | Extend `TraceEvent` union: `agent_start.profile`, `doom_loop_detected`, `reflection_injected`; helpers `recordDoomLoop`, `recordReflectionInjected` |
| `src/prompts/types.ts` | EDIT | Add `profile?: Profile` to `PromptBuildContext` |
| `src/prompts/index.ts` | EDIT | Insert coding-profile section conditionally at the top of the assembled prompt |
| `tests/hooks/test-doom-loop.ts` | NEW | ~25 cases — algorithm, canonicalization, error guard, dedup, injection format, gating |
| `tests/hooks/test-reflection.ts` | NEW | ~18 cases — error detection, XML output, CDATA escape, telemetry, wrapper interface |
| `tests/prompts/test-coding-profile.ts` | NEW | ~10 cases — section presence/content, lab-control gate flip both directions |
| `tests/test-cli.ts` | NEW | ~8 cases — `--profile` parsing, override precedence, help text |
| `tests/test-config.ts` | NEW | ~6 cases — `splitOldConfig`/`composeConfig` round-trip, default merge, gate flip |
| `tests/integration/test-phase2-wiring.ts` | NEW | ~6 cases — wrap order, transform chain order, prompt assembly, telemetry |

Three new source files for hooks + one prompt section + edits to six existing files. Five new test files plus one integration test file.

**Task ordering rationale.** Configuration types and telemetry first (Tasks 2–4) so subsequent tasks can import them. Doom-loop component built leaf-up (Tasks 5–9) then wired (Task 10). Reflection component bottom-up (Tasks 11–12) then wired (Task 13). Coding profile last (Tasks 14–15). Integration + manual + docs at the end.

---

### Task 1: Set up worktree and branch

**Files:**
- (no source files; environment setup only)

- [ ] **Step 1: Confirm starting state**

Run:
```bash
pwd
git branch --show-current
git status --short
```
Expected: cwd is `/Users/caijiaqi/Documents/GitHub/qdevBot`, branch is `main`, no staged changes (untracked `.coverage`, `research.md`, `.claire/` are fine).

- [ ] **Step 2: Create the worktree**

Run:
```bash
git worktree add -b phase-2/harness-behavior .claude/worktrees/phase-2-harness-behavior main
```
Expected: `Preparing worktree (new branch 'phase-2/harness-behavior')` and the worktree directory is created.

- [ ] **Step 3: Switch into the worktree**

Use `EnterWorktree` with `path: ".claude/worktrees/phase-2-harness-behavior"` (or `cd` if running manually). Verify:
```bash
pwd
git branch --show-current
```
Expected: cwd ends with `phase-2-harness-behavior`, branch is `phase-2/harness-behavior`.

- [ ] **Step 4: Sanity-check the worktree builds**

Run:
```bash
npx tsc --noEmit
npx vitest run --reporter=dot 2>&1 | tail -10
```
Expected: `tsc` exits 0; vitest reports 796/796 tests pass (Phase 1 baseline).

- [ ] **Step 5: Commit a worktree marker (optional)**

Skip this step; the next task makes the first real commit.

---

### Task 2: Add `Profile` type and `--profile` CLI flag

**Files:**
- Modify: `src/config.ts` (export `Profile` type, add `profile` field on `QdevBotConfig` and `SettingConfig`)
- Modify: `src/cli.ts` (parse `--profile`, validate, add to `CLIArgs`, update help text)
- Test: `tests/test-cli.ts` (NEW)

- [ ] **Step 1: Write failing tests**

Create `tests/test-cli.ts`:
```ts
import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";

const CLI = "dist/cli.js"; // built JS path

describe("CLI --profile flag", () => {
  it("accepts --profile coding", () => {
    const r = spawnSync("node", [CLI, "--profile", "coding", "--help"], { encoding: "utf-8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("--profile");
  });

  it("accepts --profile measurement", () => {
    const r = spawnSync("node", [CLI, "--profile", "measurement", "--help"], { encoding: "utf-8" });
    expect(r.status).toBe(0);
  });

  it("rejects --profile foo", () => {
    const r = spawnSync("node", [CLI, "--profile", "foo", "-m", "x"], { encoding: "utf-8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown profile: foo");
    expect(r.stderr).toContain("expected: measurement, coding");
  });

  it("help text includes --profile description", () => {
    const r = spawnSync("node", [CLI, "--help"], { encoding: "utf-8" });
    expect(r.stdout).toMatch(/--profile.*Agent profile.*measurement.*coding/);
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run:
```bash
npx tsc && npx vitest run tests/test-cli.ts
```
Expected: FAIL — `--profile` not recognized; exit codes wrong.

- [ ] **Step 3: Add `Profile` type to `src/config.ts`**

Append after the existing `BackgroundConfig` interface (around line 33):
```ts
export type Profile = "measurement" | "coding";
```

Add `profile?: Profile;` to `QdevBotConfig` (after `tools?: Partial<ToolsConfig>;`, around line 73):
```ts
  tools?: Partial<ToolsConfig>;
  profile?: Profile;
  paramFilter?: {
```

Add the same field to `SettingConfig` (around line 140):
```ts
  tools?: Partial<ToolsConfig>;
  profile?: Profile;
}
```

Add to `splitOldConfig` (around line 268, after `if (old.tools) setting.tools = old.tools;`):
```ts
    if (old.tools) setting.tools = old.tools;
    if (old.profile) setting.profile = old.profile;
```

Add to `composeConfig` (around line 315, after `if (setting.tools) config.tools = setting.tools;`):
```ts
  if (setting.tools) config.tools = setting.tools;
  if (setting.profile) config.profile = setting.profile;
```

- [ ] **Step 4: Update `src/cli.ts`**

Add to `CLIArgs` interface (around line 27, after `plain?: boolean;`):
```ts
  plain?: boolean;
  profile?: "measurement" | "coding";
}
```

Add a new case in `parseArgs` (inside the `switch (arg)` block around line 63, after `--plain`):
```ts
      case "--profile": {
        const v = argv[++i];
        if (v !== "measurement" && v !== "coding") {
          process.stderr.write(`unknown profile: ${v} (expected: measurement, coding)\n`);
          process.exit(2);
        }
        args.profile = v;
        break;
      }
```

Update `printHelp()` to include the new flag. In the Options section (around line 105), insert after `--plain`:
```
  --profile <p>       Agent profile: measurement (default), coding
```

- [ ] **Step 5: Pass profile through to session creation**

In `runInteractive` (around line 204) and `runJSON` (around line 274), pass `profile: args.profile` into `createQdevBotSession({ ... })`. The session creator will be updated in Task 15 to accept the field; for now the option type accepts arbitrary fields.

In `src/agent.ts`, add to `CreateQdevBotSessionOptions` (around line 64, after `promptMode?: PromptMode;`):
```ts
  promptMode?: PromptMode;
  /** Agent profile (default: measurement). Coding profile swaps in implement-and-verify guidance. */
  profile?: "measurement" | "coding";
```

- [ ] **Step 6: Run tests and full suite**

Run:
```bash
npx tsc && npx vitest run tests/test-cli.ts && npx vitest run --reporter=dot 2>&1 | tail -5
```
Expected: all 4 cli tests pass; full suite still green at 800/800 (796 baseline + 4 new).

- [ ] **Step 7: Commit**

```bash
git add tests/test-cli.ts src/config.ts src/cli.ts src/agent.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): add Profile type and --profile CLI flag

Adds the `profile` config field (measurement | coding) and the
matching `--profile` CLI flag. Round-trips through splitOldConfig
and composeConfig. CLI rejects invalid values with exit 2.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 3: Extend `TraceEvent` union

**Files:**
- Modify: `src/telemetry/trace.ts` (extend union, add helpers)
- Test: `tests/test-trace.ts` (existing — extend with new event types)

- [ ] **Step 1: Read existing test file to confirm shape**

Run:
```bash
sed -n '1,30p' tests/test-trace.ts
```

- [ ] **Step 2: Write failing tests**

Append to `tests/test-trace.ts`:
```ts
describe("phase 2 trace events", () => {
  it("agent_start carries profile field", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-"));
    const path = join(dir, "trace.jsonl");
    const t = new TraceEmitter(path);
    t.emit({ type: "agent_start", model: "x", profile: "coding" });
    const line = readFileSync(path, "utf-8").trim();
    const obj = JSON.parse(line);
    expect(obj.profile).toBe("coding");
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordDoomLoop emits a doom_loop_detected event", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-"));
    const path = join(dir, "trace.jsonl");
    const t = new TraceEmitter(path);
    t.recordDoomLoop({ pattern_length: 2, repetitions: 3, suppressed_by_guard: false });
    const obj = JSON.parse(readFileSync(path, "utf-8").trim());
    expect(obj).toMatchObject({
      type: "doom_loop_detected",
      pattern_length: 2,
      repetitions: 3,
      suppressed_by_guard: false,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordReflectionInjected emits a reflection_injected event", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-"));
    const path = join(dir, "trace.jsonl");
    const t = new TraceEmitter(path);
    t.recordReflectionInjected("patch", "call-42");
    const obj = JSON.parse(readFileSync(path, "utf-8").trim());
    expect(obj).toMatchObject({
      type: "reflection_injected",
      tool_name: "patch",
      call_id: "call-42",
    });
    rmSync(dir, { recursive: true, force: true });
  });
});
```

If the file doesn't already import `mkdtempSync`, `tmpdir`, `rmSync`, add them.

- [ ] **Step 3: Run tests to verify failure**

Run: `npx vitest run tests/test-trace.ts`
Expected: FAIL — `recordDoomLoop` / `recordReflectionInjected` not defined; `agent_start` type doesn't include `profile`.

- [ ] **Step 4: Extend `src/telemetry/trace.ts`**

Replace the `TraceEvent` type (around lines 15–20) with:
```ts
export type TraceEvent =
  | { type: "agent_start"; model?: string; profile?: "measurement" | "coding" }
  | { type: "agent_end"; status?: string; total_tokens_in?: number; total_tokens_out?: number }
  | { type: "message_end"; role?: string; tokens_in?: number; tokens_out?: number; context_pct?: number }
  | { type: "tool_start"; name: string; args_bytes: number; call_id: string }
  | { type: "tool_end"; call_id: string; ok: boolean; latency_ms: number; result_bytes: number }
  | { type: "doom_loop_detected"; pattern_length: number; repetitions: number; suppressed_by_guard: boolean }
  | { type: "reflection_injected"; tool_name: string; call_id: string };
```

Add two helper methods to the `TraceEmitter` class (after `recordToolEnd`):
```ts
  recordDoomLoop(info: { pattern_length: number; repetitions: number; suppressed_by_guard: boolean }): void {
    this.emit({ type: "doom_loop_detected", ...info });
  }

  recordReflectionInjected(toolName: string, callId: string): void {
    this.emit({ type: "reflection_injected", tool_name: toolName, call_id: callId });
  }
```

- [ ] **Step 5: Run tests and full suite**

Run: `npx tsc && npx vitest run --reporter=dot 2>&1 | tail -5`
Expected: all green (803 tests now: 796 baseline + 4 cli + 3 trace).

- [ ] **Step 6: Commit**

```bash
git add tests/test-trace.ts src/telemetry/trace.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): extend TraceEvent union for harness telemetry

Adds doom_loop_detected and reflection_injected event types and the
helpers recordDoomLoop / recordReflectionInjected. agent_start gains
an optional profile field.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 4: Hooks config types + `resolveHooksConfig`

**Files:**
- Create: `src/hooks/index.ts`
- Modify: `src/config.ts` (add `hooks?: Partial<HooksConfig>` field, splitOldConfig/composeConfig round-trip, re-export types)
- Test: `tests/test-config.ts` (NEW)

- [ ] **Step 1: Write failing tests**

Create `tests/test-config.ts`:
```ts
import { describe, it, expect } from "vitest";
import { splitOldConfig, composeConfig, type QdevBotConfig } from "../src/config.js";
import { resolveHooksConfig, DEFAULT_HOOKS } from "../src/hooks/index.js";

const baseConfig: QdevBotConfig = {
  models: { providers: {} },
  agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" },
  mcp: {},
};

describe("hooks config", () => {
  it("DEFAULT_HOOKS has the documented defaults", () => {
    expect(DEFAULT_HOOKS).toEqual({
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
    });
  });

  it("resolveHooksConfig returns defaults when hooks field missing", () => {
    expect(resolveHooksConfig(baseConfig)).toEqual(DEFAULT_HOOKS);
  });

  it("resolveHooksConfig merges partial doomLoop overrides", () => {
    const c = { ...baseConfig, hooks: { doomLoop: { threshold: 2 } } };
    const r = resolveHooksConfig(c);
    expect(r.doomLoop.threshold).toBe(2);
    expect(r.doomLoop.errorCorrelationRequired).toBe(true);
    expect(r.doomLoop.enabled).toBe(true);
  });

  it("resolveHooksConfig merges partial reflection overrides", () => {
    const c = { ...baseConfig, hooks: { reflection: { enabled: false } } };
    const r = resolveHooksConfig(c);
    expect(r.reflection.enabled).toBe(false);
    expect(r.reflection.neverReflectTools).toEqual(["safety_check"]);
  });

  it("splitOldConfig + composeConfig round-trips profile and hooks losslessly", () => {
    const original: QdevBotConfig = {
      ...baseConfig,
      profile: "coding",
      hooks: { doomLoop: { threshold: 2 }, reflection: { enabled: false } },
    };
    const split = splitOldConfig(original);
    const composed = composeConfig(split.model, split.instrMcp, split.genericMcp, split.setting);
    expect(composed.profile).toBe("coding");
    expect(composed.hooks).toEqual({
      doomLoop: { threshold: 2 },
      reflection: { enabled: false },
    });
  });

  it("composeConfig drops hooks/profile when absent in setting", () => {
    const c = composeConfig(
      { defaultModel: "x/y", thinkingLevel: "high", providers: {} },
      {},
      {},
      {},
    );
    expect(c.profile).toBeUndefined();
    expect(c.hooks).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/test-config.ts`
Expected: FAIL — `src/hooks/index.js` does not exist.

- [ ] **Step 3: Create `src/hooks/index.ts`**

```ts
/**
 * Phase 2 harness hooks: configuration types and helpers.
 *
 * Two hook-shaped behaviors live in this directory:
 *   - doom-loop.ts     transformContext stage that detects repeating tool-call
 *                      patterns and appends a synthetic reminder.
 *   - reflection.ts    tool-execute wrapper that augments error results with
 *                      a reflection prompt.
 *
 * Each behavior has its own enabled flag for lab-control safety.
 */

import type { QdevBotConfig } from "../config.js";

export interface DoomLoopConfig {
  enabled: boolean;
  /** Forge default; ≥ this many repetitions of any pattern length triggers detection. */
  threshold: number;
  /** When true, suppress detection unless a majority of matched calls produced errors. */
  errorCorrelationRequired: boolean;
  /** Fraction (0..1) of matched calls that must have errored when the guard is on. */
  errorMajorityFraction: number;
}

export interface ReflectionConfig {
  enabled: boolean;
  /** Tools whose errors are NOT wrapped (e.g., safety_check whose output is already structured). */
  neverReflectTools: string[];
}

export interface HooksConfig {
  doomLoop: DoomLoopConfig;
  reflection: ReflectionConfig;
}

export const DEFAULT_HOOKS: HooksConfig = {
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

/**
 * Materialize a HooksConfig from a (possibly partial) QdevBotConfig, layering
 * user overrides on top of DEFAULT_HOOKS.
 */
export function resolveHooksConfig(config: QdevBotConfig): HooksConfig {
  return {
    doomLoop: { ...DEFAULT_HOOKS.doomLoop, ...config.hooks?.doomLoop },
    reflection: {
      ...DEFAULT_HOOKS.reflection,
      ...config.hooks?.reflection,
      neverReflectTools:
        config.hooks?.reflection?.neverReflectTools ?? DEFAULT_HOOKS.reflection.neverReflectTools,
    },
  };
}
```

- [ ] **Step 4: Add `hooks` field and round-trip in `src/config.ts`**

Add an import at the top (after the existing `import type { SubagentConfig, ... }`):
```ts
import type { HooksConfig } from "./hooks/index.js";
```

Add `hooks?: Partial<HooksConfig>;` to `QdevBotConfig` (right after `profile?: Profile;`):
```ts
  tools?: Partial<ToolsConfig>;
  profile?: Profile;
  hooks?: Partial<HooksConfig>;
  paramFilter?: {
```

Add the same to `SettingConfig` (after `profile?: Profile;`):
```ts
  tools?: Partial<ToolsConfig>;
  profile?: Profile;
  hooks?: Partial<HooksConfig>;
}
```

Add to `splitOldConfig` (after the `profile` line added in Task 2):
```ts
    if (old.profile) setting.profile = old.profile;
    if (old.hooks) setting.hooks = old.hooks;
```

Add to `composeConfig` (after the `profile` line added in Task 2):
```ts
  if (setting.profile) config.profile = setting.profile;
  if (setting.hooks) config.hooks = setting.hooks;
```

Re-export at the bottom of the file (next to the existing `export type { SubagentConfig, ... };`):
```ts
export type { HooksConfig, DoomLoopConfig, ReflectionConfig } from "./hooks/index.js";
export { DEFAULT_HOOKS, resolveHooksConfig } from "./hooks/index.js";
```

- [ ] **Step 5: Run tests**

Run: `npx tsc && npx vitest run tests/test-config.ts && npx vitest run --reporter=dot 2>&1 | tail -5`
Expected: 6 config tests pass; full suite green.

- [ ] **Step 6: Commit**

```bash
git add src/hooks/index.ts src/config.ts tests/test-config.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): hooks config types + resolveHooksConfig

Adds DoomLoopConfig, ReflectionConfig, HooksConfig, DEFAULT_HOOKS,
and resolveHooksConfig. Wires the new field into QdevBotConfig +
SettingConfig with full splitOldConfig/composeConfig round-trip.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 5: Doom-loop — `canonicalizeArgs` helper

**Files:**
- Create: `src/hooks/doom-loop.ts` (start with just the helper)
- Test: `tests/hooks/test-doom-loop.ts` (NEW)

Pure function that produces a stable JSON string for tool-call args, sorting object keys recursively so `{a:1,b:2}` and `{b:2,a:1}` map to the same signature.

- [ ] **Step 1: Write failing tests**

Create `tests/hooks/test-doom-loop.ts`:
```ts
import { describe, it, expect } from "vitest";
import { canonicalizeArgs } from "../../src/hooks/doom-loop.js";

describe("canonicalizeArgs", () => {
  it("returns a stable string for identical args", () => {
    expect(canonicalizeArgs({ a: 1, b: 2 })).toBe(canonicalizeArgs({ a: 1, b: 2 }));
  });

  it("sorts top-level keys alphabetically", () => {
    expect(canonicalizeArgs({ b: 2, a: 1 })).toBe(canonicalizeArgs({ a: 1, b: 2 }));
  });

  it("sorts nested object keys recursively", () => {
    expect(canonicalizeArgs({ x: { b: 2, a: 1 } })).toBe(canonicalizeArgs({ x: { a: 1, b: 2 } }));
  });

  it("preserves array order (arrays are positional)", () => {
    expect(canonicalizeArgs([1, 2, 3])).not.toBe(canonicalizeArgs([3, 2, 1]));
  });

  it("handles null and undefined args as empty signature", () => {
    expect(canonicalizeArgs(null)).toBe("");
    expect(canonicalizeArgs(undefined)).toBe("");
  });

  it("handles primitives", () => {
    expect(canonicalizeArgs("x")).toBe('"x"');
    expect(canonicalizeArgs(42)).toBe("42");
  });

  it("handles unstringifiable input by returning empty string (never throws)", () => {
    const circ: any = {};
    circ.self = circ;
    expect(() => canonicalizeArgs(circ)).not.toThrow();
    expect(canonicalizeArgs(circ)).toBe("");
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/hooks/test-doom-loop.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Create `src/hooks/doom-loop.ts` with the helper**

```ts
/**
 * Doom-loop detector: a transformContext stage that identifies repeating
 * tool-call patterns and appends a synthetic reminder when the model is
 * stuck. Port of ForgeCode's algorithm with one physics-aware addition:
 * an error-correlation guard that suppresses detection when matched
 * calls were successful (legitimate polling).
 */

/**
 * Produce a stable JSON string for tool-call args, sorting object keys
 * recursively so that key-order differences do not produce different
 * signatures. Returns an empty string for null/undefined or input that
 * cannot be stringified (e.g., circular references).
 */
export function canonicalizeArgs(args: unknown): string {
  if (args === null || args === undefined) return "";
  try {
    return JSON.stringify(sortKeys(args));
  } catch {
    return "";
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      out[k] = sortKeys(obj[k]);
    }
    return out;
  }
  return value;
}
```

- [ ] **Step 4: Run tests**

Run: `npx tsc && npx vitest run tests/hooks/test-doom-loop.ts`
Expected: 7 tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/hooks/doom-loop.ts tests/hooks/test-doom-loop.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): doom-loop canonicalizeArgs helper

Stable JSON serialization with recursively-sorted object keys so that
tool-call arg signatures do not depend on key insertion order. Arrays
remain positional. Circular refs are handled by returning empty string.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 6: Doom-loop — `extractSignatures` and `extractErrorMap`

**Files:**
- Modify: `src/hooks/doom-loop.ts` (add `Signature` type, `extractSignatures`, `extractErrorMap`)
- Modify: `tests/hooks/test-doom-loop.ts` (extend with new cases)

Walks an `AgentMessage[]` chronologically. For each assistant `tool_use` block, emits `{ toolName, canonicalArgs, callId }`. Separately builds a `Map<callId, isError>` from subsequent `tool` messages so the error-correlation guard can look up outcomes.

- [ ] **Step 1: Write failing tests**

Append to `tests/hooks/test-doom-loop.ts`:
```ts
import { extractSignatures, extractErrorMap } from "../../src/hooks/doom-loop.js";
import type { AgentMessage } from "@mariozechner/pi-agent-core";

function asstWithToolUse(id: string, name: string, args: unknown): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "tool_use", id, name, input: args } as any],
  } as unknown as AgentMessage;
}
function toolResult(id: string, text: string, isError = false): AgentMessage {
  return {
    role: "tool",
    tool_use_id: id,
    content: [{ type: "text", text }],
    is_error: isError,
  } as unknown as AgentMessage;
}

describe("extractSignatures", () => {
  it("returns empty array for an empty conversation", () => {
    expect(extractSignatures([])).toEqual([]);
  });

  it("extracts a single tool call", () => {
    const m = [asstWithToolUse("c1", "read", { path: "x" })];
    const sigs = extractSignatures(m);
    expect(sigs).toEqual([{ toolName: "read", canonicalArgs: '{"path":"x"}', callId: "c1" }]);
  });

  it("extracts multiple tool calls in chronological order", () => {
    const m = [
      asstWithToolUse("c1", "read", { path: "x" }),
      toolResult("c1", "ok"),
      asstWithToolUse("c2", "patch", { path: "x" }),
      toolResult("c2", "ok"),
    ];
    const sigs = extractSignatures(m);
    expect(sigs.map((s) => s.toolName)).toEqual(["read", "patch"]);
  });

  it("canonicalizes args so key order doesn't matter", () => {
    const m = [
      asstWithToolUse("c1", "read", { a: 1, b: 2 }),
      asstWithToolUse("c2", "read", { b: 2, a: 1 }),
    ];
    const sigs = extractSignatures(m);
    expect(sigs[0].canonicalArgs).toBe(sigs[1].canonicalArgs);
  });

  it("skips tool_use blocks with no resolvable name (defensive)", () => {
    const malformed = {
      role: "assistant",
      content: [{ type: "tool_use", id: "x", input: {} } as any],
    } as unknown as AgentMessage;
    expect(extractSignatures([malformed])).toEqual([]);
  });
});

describe("extractErrorMap", () => {
  it("returns empty map when no tool results present", () => {
    const m = [asstWithToolUse("c1", "read", {})];
    expect(extractErrorMap(m).size).toBe(0);
  });

  it("records is_error: true results", () => {
    const m = [
      asstWithToolUse("c1", "read", {}),
      toolResult("c1", "boom", true),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(true);
  });

  it("records is_error: false results", () => {
    const m = [
      asstWithToolUse("c1", "read", {}),
      toolResult("c1", "ok", false),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(false);
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/hooks/test-doom-loop.ts`
Expected: FAIL — `extractSignatures` / `extractErrorMap` not defined.

- [ ] **Step 3: Implement the helpers in `src/hooks/doom-loop.ts`**

Append to `src/hooks/doom-loop.ts`:
```ts
import type { AgentMessage } from "@mariozechner/pi-agent-core";

export interface Signature {
  toolName: string;
  canonicalArgs: string;
  callId: string;
}

/**
 * Walk the conversation in chronological order. For each assistant
 * tool_use block, emit a Signature. Skips malformed entries that
 * lack a tool name.
 */
export function extractSignatures(messages: AgentMessage[]): Signature[] {
  const out: Signature[] = [];
  for (const msg of messages) {
    const m = msg as unknown as Record<string, unknown>;
    if (m.role !== "assistant") continue;
    const content = m.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== "tool_use") continue;
      const toolName = block.name as string | undefined;
      const callId = block.id as string | undefined;
      if (!toolName || !callId) continue;
      out.push({
        toolName,
        canonicalArgs: canonicalizeArgs(block.input),
        callId,
      });
    }
  }
  return out;
}

/**
 * Build a Map<callId, isError> from tool-role messages so detection can
 * look up the outcome of each call referenced in a candidate pattern.
 */
export function extractErrorMap(messages: AgentMessage[]): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const msg of messages) {
    const m = msg as unknown as Record<string, unknown>;
    if (m.role !== "tool") continue;
    const callId = m.tool_use_id as string | undefined;
    if (!callId) continue;
    const isError = Boolean(m.is_error);
    map.set(callId, isError);
  }
  return map;
}
```

- [ ] **Step 4: Run tests**

Run: `npx tsc && npx vitest run tests/hooks/test-doom-loop.ts`
Expected: 14 tests pass (7 from Task 5 + 7 new).

- [ ] **Step 5: Commit**

```bash
git add src/hooks/doom-loop.ts tests/hooks/test-doom-loop.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): doom-loop signature and error-map extraction

extractSignatures walks an AgentMessage[] chronologically and emits
{toolName, canonicalArgs, callId} for each assistant tool_use block.
extractErrorMap pairs tool-result messages with their call IDs.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 7: Doom-loop — pattern detection algorithm

**Files:**
- Modify: `src/hooks/doom-loop.ts` (add `findRepeatingPattern`)
- Modify: `tests/hooks/test-doom-loop.ts` (extend)

Port of Forge's `check_repeating_pattern` from `.ref_forgecode/crates/forge_app/src/hooks/doom_loop.rs:81`. Walks pattern lengths 1..N, counts how many times the last-L slice repeats consecutively at the end of the sequence. Returns `{ patternLength, repetitions }` for the first hit ≥ threshold.

- [ ] **Step 1: Write failing tests**

Append to `tests/hooks/test-doom-loop.ts`:
```ts
import { findRepeatingPattern } from "../../src/hooks/doom-loop.js";

describe("findRepeatingPattern", () => {
  const T = 3;
  it("returns null for an empty sequence", () => {
    expect(findRepeatingPattern([], T)).toBeNull();
  });

  it("returns null for a single element below threshold", () => {
    expect(findRepeatingPattern(["A"], T)).toBeNull();
  });

  it("returns null for two consecutive identical (below threshold)", () => {
    expect(findRepeatingPattern(["A", "A"], T)).toBeNull();
  });

  it("detects three consecutive identical at length 1", () => {
    expect(findRepeatingPattern(["A", "A", "A"], T)).toEqual({ patternLength: 1, repetitions: 3 });
  });

  it("detects [A,B][A,B][A,B] at length 2", () => {
    expect(findRepeatingPattern(["A","B","A","B","A","B"], T)).toEqual({ patternLength: 2, repetitions: 3 });
  });

  it("detects [A,B,C]x3 at length 3", () => {
    expect(findRepeatingPattern(["A","B","C","A","B","C","A","B","C"], T)).toEqual({ patternLength: 3, repetitions: 3 });
  });

  it("returns null when the trailing partial pattern is incomplete", () => {
    expect(findRepeatingPattern(["A","B","C","A","B"], T)).toBeNull();
  });

  it("does not detect when most recent breaks the pattern", () => {
    expect(findRepeatingPattern(["A","A","B"], T)).toBeNull();
  });

  it("detects the [4,5]x3 suffix in a longer mixed history", () => {
    const seq = ["1","2","3","1","2","3","4","5","4","5","4","5"];
    expect(findRepeatingPattern(seq, T)).toEqual({ patternLength: 2, repetitions: 3 });
  });

  it("custom threshold of 2 fires earlier", () => {
    expect(findRepeatingPattern(["A","A"], 2)).toEqual({ patternLength: 1, repetitions: 2 });
  });

  it("prefers shorter patterns when both match (consecutive-identical takes precedence)", () => {
    // [A,A,A] is length-1 x3; do not return length-3 x1
    expect(findRepeatingPattern(["A","A","A"], T)?.patternLength).toBe(1);
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/hooks/test-doom-loop.ts`
Expected: FAIL — `findRepeatingPattern` not defined.

- [ ] **Step 3: Implement the algorithm**

Append to `src/hooks/doom-loop.ts`:
```ts
/**
 * Find a repeating pattern at the suffix of the sequence. For each pattern
 * length L = 1..sequence.length, count how many times the last-L slice
 * repeats consecutively walking backwards. Return the FIRST hit (smallest L)
 * that meets `threshold` repetitions; null if none.
 *
 * Direct port of ForgeCode's check_repeating_pattern (.ref_forgecode/
 * crates/forge_app/src/hooks/doom_loop.rs).
 */
export function findRepeatingPattern<T>(
  sequence: T[],
  threshold: number,
): { patternLength: number; repetitions: number } | null {
  if (sequence.length === 0) return null;
  if (sequence.length < threshold) return null;

  for (let L = 1; L < sequence.length; L++) {
    const reps = countSuffixPatternRepetitions(sequence, L);
    if (reps >= threshold) return { patternLength: L, repetitions: reps };
  }
  return null;
}

/**
 * Count how many times a pattern of length `L` repeats at the END of the
 * sequence, walking backwards. The pattern is defined as the last L
 * elements (the most-recent slice). Returns 0 if no repetition.
 */
function countSuffixPatternRepetitions<T>(sequence: T[], L: number): number {
  if (L === 0 || sequence.length < L) return 0;

  const total = sequence.length;

  // If the total length is not a multiple of L, the trailing piece is a
  // partial match — only counts as a "repetition" if it is a prefix of
  // the pattern. Forge handles this; we mirror.
  let checkLen = total;
  let repetitions = 0;

  if (total % L !== 0) {
    const partialLen = total % L;
    if (total < L + partialLen) return 0;
    const patternStart = total - partialLen - L;
    const pattern = sequence.slice(patternStart, patternStart + L);
    const partial = sequence.slice(total - partialLen, total);
    const prefix = pattern.slice(0, partialLen);
    const matches = partial.every((v, i) => deepEq(v, prefix[i]));
    if (!matches) return 0;
    repetitions += 1;
    checkLen = total - partialLen;
  }

  if (checkLen < L) return repetitions;

  const patternStart = checkLen - L;
  const pattern = sequence.slice(patternStart, checkLen);
  repetitions += 1; // the pattern itself

  let pos = patternStart;
  while (pos >= L) {
    pos -= L;
    const chunk = sequence.slice(pos, pos + L);
    if (chunk.every((v, i) => deepEq(v, pattern[i]))) {
      repetitions += 1;
    } else {
      break;
    }
  }
  return repetitions;
}

function deepEq<T>(a: T, b: T): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
```

- [ ] **Step 4: Run tests**

Run: `npx tsc && npx vitest run tests/hooks/test-doom-loop.ts`
Expected: 25 tests pass (14 from earlier + 11 new).

- [ ] **Step 5: Commit**

```bash
git add src/hooks/doom-loop.ts tests/hooks/test-doom-loop.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): doom-loop pattern detection algorithm

Direct port of ForgeCode's check_repeating_pattern. Walks pattern
lengths 1..N at the suffix; counts consecutive repetitions including
trailing-partial matches; returns the first hit at-or-above threshold.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 8: Doom-loop — error-correlation guard

**Files:**
- Modify: `src/hooks/doom-loop.ts` (add `hasErrorMajority`)
- Modify: `tests/hooks/test-doom-loop.ts`

Given the matched signatures (the last `patternLength × repetitions` slice) and an error map, returns `true` if at least `errorMajorityFraction` of the matched calls produced an error.

- [ ] **Step 1: Write failing tests**

Append to `tests/hooks/test-doom-loop.ts`:
```ts
import { hasErrorMajority } from "../../src/hooks/doom-loop.js";

describe("hasErrorMajority", () => {
  function sigs(callIds: string[]): Signature[] {
    return callIds.map((id) => ({ toolName: "x", canonicalArgs: "{}", callId: id }));
  }

  it("returns true when all matched calls errored (1.0 ≥ 0.5)", () => {
    const errs = new Map([["c1", true], ["c2", true], ["c3", true]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3"]), errs, 0.5)).toBe(true);
  });

  it("returns false when no matched calls errored (0.0 < 0.5)", () => {
    const errs = new Map([["c1", false], ["c2", false], ["c3", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3"]), errs, 0.5)).toBe(false);
  });

  it("returns true at exactly the fraction (0.5 ≥ 0.5)", () => {
    const errs = new Map([["c1", true], ["c2", false], ["c3", true], ["c4", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.5)).toBe(true);
  });

  it("returns false when below the fraction (0.5 < 0.66)", () => {
    const errs = new Map([["c1", true], ["c2", false], ["c3", true], ["c4", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.66)).toBe(false);
  });

  it("treats unknown call IDs as non-error (no entry in map)", () => {
    const errs = new Map([["c1", true]]);
    expect(hasErrorMajority(sigs(["c1","c2"]), errs, 0.5)).toBe(true);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.5)).toBe(false);
  });

  it("returns false on empty signature list (vacuously)", () => {
    expect(hasErrorMajority([], new Map(), 0.5)).toBe(false);
  });
});

import type { Signature } from "../../src/hooks/doom-loop.js";
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/hooks/test-doom-loop.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the guard**

Append to `src/hooks/doom-loop.ts`:
```ts
/**
 * Return true if at least `fraction` of the matched signatures correspond
 * to error tool results. Unknown call IDs are treated as non-error (most
 * conservative: don't fire if we can't confirm errors).
 */
export function hasErrorMajority(
  matched: Signature[],
  errorMap: Map<string, boolean>,
  fraction: number,
): boolean {
  if (matched.length === 0) return false;
  let errors = 0;
  for (const sig of matched) {
    if (errorMap.get(sig.callId) === true) errors += 1;
  }
  return errors / matched.length >= fraction;
}
```

- [ ] **Step 4: Run tests**

Run: `npx tsc && npx vitest run tests/hooks/test-doom-loop.ts`
Expected: 31 tests pass (25 + 6 new).

- [ ] **Step 5: Commit**

```bash
git add src/hooks/doom-loop.ts tests/hooks/test-doom-loop.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): doom-loop error-correlation guard

hasErrorMajority computes the error rate over a set of matched signatures
and tests it against a threshold. Used to suppress false-positive
detections on legitimate measurement polling.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 9: Doom-loop — `createDoomLoopTransform` (composes everything)

**Files:**
- Modify: `src/hooks/doom-loop.ts` (add factory)
- Modify: `tests/hooks/test-doom-loop.ts`

Composes Tasks 5–8 into the actual transformContext stage. Carries per-session dedup state in a closure: `lastDetection: { patternLength, repetitions } | null`. Re-fires only when the new detection EXTENDS the previous one. Emits telemetry via the optional emitter.

- [ ] **Step 1: Write failing tests**

Append to `tests/hooks/test-doom-loop.ts`:
```ts
import { createDoomLoopTransform } from "../../src/hooks/doom-loop.js";
import type { DoomLoopConfig } from "../../src/hooks/index.js";

const CFG: DoomLoopConfig = {
  enabled: true,
  threshold: 3,
  errorCorrelationRequired: true,
  errorMajorityFraction: 0.5,
};

interface FakeTrace {
  events: Array<{ pattern_length: number; repetitions: number; suppressed_by_guard: boolean }>;
  recordDoomLoop: (info: any) => void;
}
function fakeTrace(): FakeTrace {
  const events: any[] = [];
  return { events, recordDoomLoop: (i) => events.push(i) };
}

describe("createDoomLoopTransform", () => {
  it("disabled flag short-circuits to identity", async () => {
    const t = createDoomLoopTransform({ ...CFG, enabled: false }, undefined);
    const m: AgentMessage[] = [];
    expect(await t(m)).toBe(m);
  });

  it("returns input unchanged when no pattern", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m = [asstWithToolUse("c1", "read", { p: "x" })];
    expect((await t(m)).length).toBe(1);
  });

  it("appends a synthetic user message when 3 errored calls match", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "read", { p: "x" }));
      m.push(toolResult(`c${i}`, "boom", true));
    }
    const out = await t(m);
    expect(out.length).toBe(m.length + 1);
    const last = out[out.length - 1] as any;
    expect(last.role).toBe("user");
    const text = Array.isArray(last.content) ? last.content[0].text : last.content;
    expect(text).toContain("<system-reminder>");
    expect(text).toContain("repetitive loop");
  });

  it("suppresses detection when matched calls all succeeded (polling)", async () => {
    const trace = fakeTrace();
    const t = createDoomLoopTransform(CFG, trace);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "instrmcp", { call: "get_voltage" }));
      m.push(toolResult(`c${i}`, "1.5V", false));
    }
    const out = await t(m);
    expect(out.length).toBe(m.length); // no append
    expect(trace.events).toEqual([
      { pattern_length: 1, repetitions: 3, suppressed_by_guard: true },
    ]);
  });

  it("fires for all-success pattern when errorCorrelationRequired = false", async () => {
    const t = createDoomLoopTransform({ ...CFG, errorCorrelationRequired: false }, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "instrmcp", { call: "get_voltage" }));
      m.push(toolResult(`c${i}`, "1.5V", false));
    }
    const out = await t(m);
    expect(out.length).toBe(m.length + 1);
  });

  it("dedups: same loop on consecutive calls injects only once", async () => {
    const trace = fakeTrace();
    const t = createDoomLoopTransform(CFG, trace);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "read", { p: "x" }));
      m.push(toolResult(`c${i}`, "boom", true));
    }
    const out1 = await t([...m]);
    const out2 = await t([...m]);
    expect(out1.length - m.length).toBe(1);
    expect(out2.length - m.length).toBe(0); // no second injection
    expect(trace.events.length).toBe(1);
  });

  it("re-fires when the loop extends from 3 to 4 repetitions", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "read", { p: "x" }));
      m.push(toolResult(`c${i}`, "boom", true));
    }
    const out1 = await t([...m]);
    expect(out1.length - m.length).toBe(1);

    m.push(asstWithToolUse("c3", "read", { p: "x" }));
    m.push(toolResult("c3", "boom", true));
    const out2 = await t([...m]);
    expect(out2.length - m.length).toBe(1); // re-injected
  });

  it("does not crash when an internal helper throws (graceful degrade)", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    // Pass a malformed message that breaks message walking
    const broken = [{ role: "assistant" }] as unknown as AgentMessage[];
    expect(await t(broken)).toBe(broken);
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/hooks/test-doom-loop.ts`
Expected: FAIL — `createDoomLoopTransform` not defined.

- [ ] **Step 3: Implement the factory**

Append to `src/hooks/doom-loop.ts`:
```ts
import type { DoomLoopConfig } from "./index.js";

interface DoomLoopTraceSink {
  recordDoomLoop(info: { pattern_length: number; repetitions: number; suppressed_by_guard: boolean }): void;
}

const REMINDER_TEMPLATE = (n: number) =>
  `<system-reminder>
You appear to be stuck in a repetitive loop, having made ${n} similar tool calls
without progress. Reconsider your approach. Try a different tool or different
arguments. If still stuck, explain what you're trying to accomplish and ask for
clarification.
</system-reminder>`;

/**
 * Create the transformContext stage. Returns identity when disabled.
 *
 * State (closed-over): lastDetection — the most recent (patternLength, repetitions)
 * detected. Re-fire only when the new detection extends past the previous one,
 * so we don't inject every turn while still mid-loop.
 */
export function createDoomLoopTransform(
  config: DoomLoopConfig,
  trace: DoomLoopTraceSink | undefined,
): (messages: AgentMessage[]) => Promise<AgentMessage[]> {
  if (!config.enabled) {
    return async (m) => m;
  }

  let lastDetection: { patternLength: number; repetitions: number } | null = null;

  return async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
    let signatures: Signature[];
    let errorMap: Map<string, boolean>;
    let detection: { patternLength: number; repetitions: number } | null;
    try {
      signatures = extractSignatures(messages);
      errorMap = extractErrorMap(messages);
      const sigKeys = signatures.map((s) => `${s.toolName} ${s.canonicalArgs}`);
      detection = findRepeatingPattern(sigKeys, config.threshold);
    } catch (err) {
      process.stderr.write(`[doom-loop] internal error: ${(err as Error).message}\n`);
      return messages;
    }

    if (!detection) return messages;

    // Slice the matched signatures from the suffix
    const matchedCount = detection.patternLength * detection.repetitions;
    const matched = signatures.slice(signatures.length - matchedCount);

    // Error-correlation guard
    let suppressed = false;
    if (config.errorCorrelationRequired) {
      if (!hasErrorMajority(matched, errorMap, config.errorMajorityFraction)) {
        suppressed = true;
      }
    }

    trace?.recordDoomLoop({
      pattern_length: detection.patternLength,
      repetitions: detection.repetitions,
      suppressed_by_guard: suppressed,
    });

    if (suppressed) return messages;

    // Dedup: skip if we already injected for this exact (patternLength, repetitions)
    if (
      lastDetection &&
      lastDetection.patternLength === detection.patternLength &&
      lastDetection.repetitions >= detection.repetitions
    ) {
      return messages;
    }
    lastDetection = detection;

    // Append synthetic user-role reminder
    const reminder = REMINDER_TEMPLATE(matchedCount);
    const synthetic = {
      role: "user",
      content: [{ type: "text", text: reminder }],
    } as unknown as AgentMessage;
    return [...messages, synthetic];
  };
}
```

- [ ] **Step 4: Run tests**

Run: `npx tsc && npx vitest run tests/hooks/test-doom-loop.ts`
Expected: 39 tests pass (31 + 8 new).

- [ ] **Step 5: Commit**

```bash
git add src/hooks/doom-loop.ts tests/hooks/test-doom-loop.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): doom-loop transformContext factory

createDoomLoopTransform composes signature extraction, pattern detection,
and error-correlation guard into a single async transform. Closed-over
dedup state ensures we re-fire only when the loop extends. Emits
doom_loop_detected telemetry (with suppressed_by_guard) on every
candidate, including suppressed ones.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 10: Wire doom-loop into `agent.ts` transformContext chain

**Files:**
- Modify: `src/agent.ts`
- Modify: `tests/integration/test-phase2-wiring.ts` (NEW — start integration suite)

The doom-loop transform sits at the **head** of the chain so it sees full (un-pruned) tool results. Chain becomes: `doom-loop → pruner → state-loader → auto-recall → pending-todos`.

- [ ] **Step 1: Create integration test stub**

Create `tests/integration/test-phase2-wiring.ts`:
```ts
import { describe, it, expect } from "vitest";

describe("phase 2 wiring (placeholder)", () => {
  it("placeholder — real cases land in Task 16", () => {
    expect(true).toBe(true);
  });
});
```

(Real wiring tests come in Task 16; this stub keeps the file path stable.)

- [ ] **Step 2: Update `src/agent.ts` to wire the transform**

In `createQdevBotSession`, after the existing `const autoRecallConfig = resolveAutoRecallConfig(config);` line (around line 285), add:
```ts
  const hooksConfig = resolveHooksConfig(config);
```

Add the import at the top (after `resolveCompactionConfig`):
```ts
  resolveHooksConfig,
```

Add an import for the transform factory:
```ts
import { createDoomLoopTransform } from "./hooks/doom-loop.js";
```

In the section assembling the transform chain (around lines 287–302), add the doom-loop transform:
```ts
  // --- Compose transformContext: doom-loop → pruner → state-loader → auto-recall → pending-todos ---
  const doomLoop = createDoomLoopTransform(hooksConfig.doomLoop, /* trace */ undefined);
  const pruner = createToolResultPruner(compactionConfig.toolResultPruning);
  const stateLoader = createStateLoaderTransform(workspaceDir);
  const autoRecall = createAutoRecallTransform(memoryManager, autoRecallConfig);
  const pendingTodos = planning.transform;

  const transformContext = async (messages: AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]> => {
    // Phase 0: doom-loop detection (sees full tool results)
    const afterDoom = await doomLoop(messages);
    // Phase 1: prune old large tool results
    const pruned = pruner(afterDoom);
    // Phase 2: inject compaction state files
    const withState = stateLoader(pruned);
    // Phase 3: inject auto-recalled memories
    const withMem = await autoRecall(withState, signal);
    // Phase 4: inject pending-todos reminder
    return pendingTodos(withMem);
  };
```

(The trace emitter parameter is left `undefined` here — the JSON-mode CLI run constructs its own emitter outside session creation. A future task could thread it through; for now the JSON-mode path will not see doom-loop telemetry, but unit tests cover that the helper emits correctly.)

- [ ] **Step 3: Run full test suite**

Run: `npx tsc && npx vitest run --reporter=dot 2>&1 | tail -5`
Expected: full suite still green; no new test failures introduced by the wiring.

- [ ] **Step 4: Commit**

```bash
git add src/agent.ts tests/integration/test-phase2-wiring.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): wire doom-loop into transformContext chain

The doom-loop transform runs first so it sees full (un-pruned) tool
results. Chain order: doom-loop → pruner → state-loader → auto-recall
→ pending-todos.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 11: Reflection — `isToolError` + `wrapErrorAsReflection`

**Files:**
- Create: `src/hooks/reflection.ts`
- Test: `tests/hooks/test-reflection.ts` (NEW)

`isToolError(result)` returns true if the result has `isError: true`, a truthy `error` field, or is a thrown exception caught by the wrapper. `wrapErrorAsReflection(originalText)` returns the Forge-style `<tool_call_error><cause><![CDATA[...]]></cause><reflection>...</reflection></tool_call_error>` string with `]]>` escaped.

- [ ] **Step 1: Write failing tests**

Create `tests/hooks/test-reflection.ts`:
```ts
import { describe, it, expect } from "vitest";
import { isToolError, wrapErrorAsReflection, REFLECTION_TEXT } from "../../src/hooks/reflection.js";

describe("isToolError", () => {
  it("returns true when isError is true", () => {
    expect(isToolError({ isError: true })).toBe(true);
  });
  it("returns true when error field is a non-empty string", () => {
    expect(isToolError({ error: "boom" })).toBe(true);
  });
  it("returns false when error field is null", () => {
    expect(isToolError({ error: null })).toBe(false);
  });
  it("returns false when no error markers", () => {
    expect(isToolError({ ok: true })).toBe(false);
  });
  it("returns false for synthetic background result", () => {
    expect(isToolError({ backgrounded: true, taskId: "bg-1" })).toBe(false);
  });
  it("returns false for an AgentToolResult-shape success", () => {
    expect(isToolError({ content: [{ type: "text", text: "ok" }], details: {} })).toBe(false);
  });
  it("returns true when the wrapper passes a caught Error instance", () => {
    expect(isToolError(new Error("caught"))).toBe(true);
  });
});

describe("wrapErrorAsReflection", () => {
  it("returns valid XML with the cause and reflection blocks", () => {
    const out = wrapErrorAsReflection("something failed");
    expect(out).toContain("<tool_call_error>");
    expect(out).toContain("<cause><![CDATA[");
    expect(out).toContain("something failed");
    expect(out).toContain("]]></cause>");
    expect(out).toContain("<reflection>");
    expect(out).toContain("deeply reflect");
    expect(out).toContain("</tool_call_error>");
  });
  it("escapes ]]> in the cause to keep CDATA valid", () => {
    const out = wrapErrorAsReflection("evil ]]> payload");
    // Standard CDATA-escape technique: split into two CDATA sections
    expect(out).not.toMatch(/<!\[CDATA\[[^]*]]>[^]*]]>[^]*]]>/);
    expect(out).toContain("evil ");
    expect(out).toContain(" payload");
    // The string "]]>" never appears within the same CDATA block
    const causeMatch = out.match(/<cause><!\[CDATA\[([\s\S]*?)]]><\/cause>/);
    expect(causeMatch).toBeTruthy();
  });
  it("includes the canonical REFLECTION_TEXT", () => {
    const out = wrapErrorAsReflection("x");
    expect(out).toContain(REFLECTION_TEXT.split("\n")[0]);
  });
  it("preserves newlines in the cause", () => {
    const out = wrapErrorAsReflection("line 1\nline 2");
    expect(out).toContain("line 1\nline 2");
  });
  it("handles empty cause", () => {
    const out = wrapErrorAsReflection("");
    expect(out).toContain("<cause><![CDATA[");
    expect(out).toContain("]]></cause>");
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/hooks/test-reflection.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Create `src/hooks/reflection.ts`**

```ts
/**
 * Tool-error reflection wrapper. Augments tool error results with a
 * reflection prompt embedded in XML, modeled on ForgeCode's pattern in
 * .ref_forgecode/crates/forge_domain/src/tools/result.rs.
 *
 * Single-stage: every tool error gets the reflection text. No attempt
 * counter. Configurable per-tool via neverReflectTools.
 */

export const REFLECTION_TEXT = `You must now deeply reflect on the error above:
1. Pinpoint exactly what was wrong with the tool call — was it the wrong tool,
   incorrect or missing parameters, or malformed structure?
2. Explain why that mistake happened. Did you misunderstand the tool's schema?
   Miss a required field? Misread the context?
3. Make the correct tool call as it should have been made.

Do NOT skip this reflection.`;

/**
 * A result is an error if any of:
 *   - it is an Error instance (thrown and caught by the wrapper)
 *   - it has isError === true
 *   - it has a truthy error field
 */
export function isToolError(result: unknown): boolean {
  if (result instanceof Error) return true;
  if (result === null || result === undefined) return false;
  if (typeof result !== "object") return false;
  const r = result as Record<string, unknown>;
  if (r.isError === true) return true;
  if (r.error !== null && r.error !== undefined && r.error !== false && r.error !== "") return true;
  return false;
}

/**
 * Build the reflection-wrapped XML body. Escapes any literal "]]>" in the
 * cause by splitting it across two CDATA sections so the XML stays valid.
 */
export function wrapErrorAsReflection(causeText: string): string {
  const safe = escapeCdata(causeText);
  return `<tool_call_error>
  <cause><![CDATA[${safe}]]></cause>
  <reflection>${REFLECTION_TEXT}</reflection>
</tool_call_error>`;
}

function escapeCdata(s: string): string {
  // Replace ]]> with ]]]]><![CDATA[> — each instance becomes two CDATA sections,
  // preserving the literal ]]> in the document.
  return s.split("]]>").join("]]]]><![CDATA[>");
}
```

- [ ] **Step 4: Run tests**

Run: `npx tsc && npx vitest run tests/hooks/test-reflection.ts`
Expected: 12 tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/hooks/reflection.ts tests/hooks/test-reflection.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): reflection error-detection + XML wrap helpers

isToolError detects errors via Error instance, isError flag, or truthy
error field. wrapErrorAsReflection produces Forge-style XML with the
cause inside CDATA and the reflection text. Splits ]]> across two
CDATA sections to keep the document valid.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 12: Reflection — wrappers for `AgentTool` and `ToolDefinition`

**Files:**
- Modify: `src/hooks/reflection.ts` (add `wrapToolForReflection`, `wrapToolDefinitionForReflection`)
- Modify: `tests/hooks/test-reflection.ts`

Mirror Phase 21's wrapper shape (`src/background/wrapper.ts`). `AgentTool.execute(toolCallId, params, signal?, onUpdate?)`. `ToolDefinition.execute(toolCallId, params, signal, onUpdate, ctx)`. Both wrappers post-process the result; on error, they replace `content` with the reflection-wrapped string and emit `reflection_injected` telemetry.

- [ ] **Step 1: Write failing tests**

Append to `tests/hooks/test-reflection.ts`:
```ts
import { wrapToolForReflection, wrapToolDefinitionForReflection } from "../../src/hooks/reflection.js";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { ReflectionConfig } from "../../src/hooks/index.js";

const CFG: ReflectionConfig = { enabled: true, neverReflectTools: ["safety_check"] };

interface FakeTrace {
  events: Array<{ tool_name: string; call_id: string }>;
  recordReflectionInjected: (n: string, c: string) => void;
}
function fakeTrace(): FakeTrace {
  const events: any[] = [];
  return { events, recordReflectionInjected: (n, c) => events.push({ tool_name: n, call_id: c }) };
}

function fakeAgentTool(name: string, fn: (cid: string) => Promise<any>): AgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} } as any,
    execute: async (toolCallId: string) => fn(toolCallId),
  } as unknown as AgentTool;
}

describe("wrapToolForReflection (AgentTool)", () => {
  it("passes through a successful result unchanged", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("read", async () => ({ content: [{ type: "text", text: "ok" }], details: {} }));
    const w = wrapToolForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any);
    expect((r as any).content[0].text).toBe("ok");
    expect(trace.events).toEqual([]);
  });

  it("wraps an error result with the reflection XML and emits telemetry", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("read", async () => ({ isError: true, content: [{ type: "text", text: "boom" }], details: {} }));
    const w = wrapToolForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any);
    const text = (r as any).content[0].text;
    expect(text).toContain("<tool_call_error>");
    expect(text).toContain("boom");
    expect(text).toContain("deeply reflect");
    expect(trace.events).toEqual([{ tool_name: "read", call_id: "c1" }]);
  });

  it("wraps a thrown exception", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("read", async () => { throw new Error("nope"); });
    const w = wrapToolForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any);
    const text = (r as any).content[0].text;
    expect(text).toContain("<tool_call_error>");
    expect(text).toContain("nope");
    expect(trace.events).toEqual([{ tool_name: "read", call_id: "c1" }]);
  });

  it("excludes safety_check via neverReflectTools", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("safety_check", async () => ({ isError: true, content: [{ type: "text", text: "unsafe" }], details: {} }));
    const w = wrapToolForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any);
    expect((r as any).content[0].text).toBe("unsafe");
    expect(trace.events).toEqual([]);
  });

  it("disabled flag → identity", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("read", async () => ({ isError: true, content: [{ type: "text", text: "boom" }], details: {} }));
    const w = wrapToolForReflection(tool, { enabled: false, neverReflectTools: [] }, trace);
    expect(w).toBe(tool);
    const r = await w.execute("c1", {} as any);
    expect((r as any).content[0].text).toBe("boom");
    expect(trace.events).toEqual([]);
  });

  it("preserves AgentTool metadata", () => {
    const tool = fakeAgentTool("read", async () => ({ content: [], details: {} }));
    const w = wrapToolForReflection(tool, CFG, undefined);
    expect(w.name).toBe("read");
    expect(w.label).toBe("read");
    expect(w.parameters).toBe(tool.parameters);
  });
});

describe("wrapToolDefinitionForReflection", () => {
  it("wraps an error result and emits telemetry", async () => {
    const trace = fakeTrace();
    const tool = {
      name: "patch",
      label: "patch",
      description: "patch",
      parameters: { type: "object", properties: {} } as any,
      execute: async () => ({ isError: true, content: [{ type: "text", text: "no match" }], details: {} }),
    } as any;
    const w = wrapToolDefinitionForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any, undefined, undefined, {});
    const text = (r as any).content[0].text;
    expect(text).toContain("<tool_call_error>");
    expect(text).toContain("no match");
    expect(trace.events).toEqual([{ tool_name: "patch", call_id: "c1" }]);
  });

  it("passes through synthetic background result unchanged", async () => {
    const trace = fakeTrace();
    const tool = {
      name: "patch",
      label: "patch",
      description: "patch",
      parameters: { type: "object", properties: {} } as any,
      execute: async () => ({ content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-1" }) }], details: {} }),
    } as any;
    const w = wrapToolDefinitionForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any, undefined, undefined, {});
    expect((r as any).content[0].text).toContain("backgrounded");
    expect(trace.events).toEqual([]);
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/hooks/test-reflection.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the wrappers**

Append to `src/hooks/reflection.ts`:
```ts
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import type { TSchema, Static } from "typebox";
import type { ReflectionConfig } from "./index.js";

interface ReflectionTraceSink {
  recordReflectionInjected(toolName: string, callId: string): void;
}

interface ToolDefinitionLike<TParams extends TSchema = TSchema, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: TParams;
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: any,
  ): Promise<AgentToolResult<TDetails>>;
  renderCall?: unknown;
  renderResult?: unknown;
}

/**
 * Build an AgentToolResult that contains the reflection-wrapped XML in its
 * single text-content block. Preserves the original result's `details`.
 */
function buildReflectedResult<T>(original: AgentToolResult<T> | unknown, causeText: string): AgentToolResult<T> {
  const details = (original as any)?.details ?? ({} as T);
  return {
    content: [{ type: "text", text: wrapErrorAsReflection(causeText) }],
    details: details as T,
  };
}

/**
 * Extract the original error text from a result for inclusion in the cause.
 * Order: Error.message → result.content text concatenation → JSON.stringify.
 */
function extractErrorText(result: unknown): string {
  if (result instanceof Error) return result.message;
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    const content = r.content;
    if (Array.isArray(content)) {
      const parts = (content as Array<Record<string, unknown>>)
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string);
      if (parts.length > 0) return parts.join("\n");
    }
    if (typeof r.error === "string") return r.error;
    try {
      return JSON.stringify(result);
    } catch {
      return String(result);
    }
  }
  return String(result);
}

/**
 * Wrap an AgentTool. On error, replaces the result content with the
 * reflection-wrapped XML and emits reflection_injected telemetry.
 * Catches thrown exceptions.
 */
export function wrapToolForReflection<TParams extends TSchema = TSchema, TDetails = any>(
  tool: AgentTool<TParams, TDetails>,
  config: ReflectionConfig,
  trace: ReflectionTraceSink | undefined,
): AgentTool<TParams, TDetails> {
  if (!config.enabled) return tool;
  if (config.neverReflectTools.includes(tool.name)) return tool;

  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: Static<TParams>,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback<TDetails>,
    ): Promise<AgentToolResult<TDetails>> => {
      let result: AgentToolResult<TDetails> | unknown;
      try {
        result = await tool.execute(toolCallId, params, signal, onUpdate);
      } catch (err) {
        result = err;
      }
      if (!isToolError(result)) {
        return result as AgentToolResult<TDetails>;
      }
      const cause = extractErrorText(result);
      trace?.recordReflectionInjected(tool.name, toolCallId);
      return buildReflectedResult<TDetails>(result, cause);
    },
  };
}

/**
 * Same as wrapToolForReflection but for ToolDefinition (5-param execute).
 */
export function wrapToolDefinitionForReflection<TParams extends TSchema = TSchema, TDetails = unknown>(
  tool: ToolDefinitionLike<TParams, TDetails>,
  config: ReflectionConfig,
  trace: ReflectionTraceSink | undefined,
): ToolDefinitionLike<TParams, TDetails> {
  if (!config.enabled) return tool;
  if (config.neverReflectTools.includes(tool.name)) return tool;

  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: Static<TParams>,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
      ctx: any,
    ): Promise<AgentToolResult<TDetails>> => {
      let result: AgentToolResult<TDetails> | unknown;
      try {
        result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
      } catch (err) {
        result = err;
      }
      if (!isToolError(result)) {
        return result as AgentToolResult<TDetails>;
      }
      const cause = extractErrorText(result);
      trace?.recordReflectionInjected(tool.name, toolCallId);
      return buildReflectedResult<TDetails>(result, cause);
    },
  };
}
```

- [ ] **Step 4: Run tests**

Run: `npx tsc && npx vitest run tests/hooks/test-reflection.ts`
Expected: 20 tests pass (12 + 8 new).

- [ ] **Step 5: Commit**

```bash
git add src/hooks/reflection.ts tests/hooks/test-reflection.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): reflection wrappers for AgentTool and ToolDefinition

wrapToolForReflection and wrapToolDefinitionForReflection mirror the
Phase 21 background-wrapper shape. On error (Error instance, isError
flag, or truthy error field), they replace the result content with
reflection-wrapped XML and emit reflection_injected telemetry. Tools
in neverReflectTools pass through unchanged.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 13: Wire reflection into `src/tools/index.ts`

**Files:**
- Modify: `src/tools/index.ts`

The reflection wrapper runs AFTER the background wrapper for both `bash` (the only base tool that today gets background-wrapped) and `instrmcp` (the only custom tool that today gets background-wrapped). All other tools are wrapped only by reflection.

- [ ] **Step 1: Update `createBaseToolsOverride` and `createCustomTools` signatures**

In `src/tools/index.ts`:

Add an import for the new wrappers and config types at the top (after the existing `wrapToolForBackground` import):
```ts
import { wrapToolForReflection, wrapToolDefinitionForReflection } from "../hooks/reflection.js";
import type { HooksConfig } from "../hooks/index.js";
import type { TraceEmitter } from "../telemetry/trace.js";
```

Update `createBaseToolsOverride` (around line 51) to accept the hooks config and trace:
```ts
export function createBaseToolsOverride(
  cwd: string,
  toolsConfig: ToolsConfig,
  hooksConfig: HooksConfig,
  bgConfig?: BackgroundWrapConfig,
  trace?: TraceEmitter,
): Record<string, AgentTool> {
  let bash: AgentTool = createBashTool(cwd);
  if (bgConfig?.enabled && bgConfig.bashTimeoutMs > 0) {
    bash = wrapToolForBackground(bash, {
      autoBackgroundMs: bgConfig.bashTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    });
  }
  bash = wrapToolForReflection(bash, hooksConfig.reflection, trace);

  const read = wrapToolForReflection(createReadTool(cwd, toolsConfig.read), hooksConfig.reflection, trace);
  const write = wrapToolForReflection(createWriteTool(cwd), hooksConfig.reflection, trace);

  return { read, bash, write };
}
```

Update `createCustomTools` (around line 77) signature:
```ts
export function createCustomTools(
  cwd: string,
  toolsConfig: ToolsConfig,
  hooksConfig: HooksConfig,
  snapshots: SnapshotMap,
  adapter: InstrMCPAdapter | null,
  memoryManager: MemoryManager,
  bgConfig?: BackgroundWrapConfig,
  subagentRunner?: SubagentRunner | null,
  planningTools?: PlanningTools | null,
  trace?: TraceEmitter,
): ToolDefinition[] {
```

Inside the body, replace the existing `instrmcp` setup and `tools.push` lines with reflection-wrapped equivalents:
```ts
  let instrmcp: ToolDefinition = createInstrMCPProxyTool(adapter);
  if (bgConfig?.enabled && bgConfig.instrMcpTimeoutMs > 0) {
    instrmcp = wrapToolDefinitionForBackground(instrmcp, {
      autoBackgroundMs: bgConfig.instrMcpTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    }) as ToolDefinition;
  }
  instrmcp = wrapToolDefinitionForReflection(instrmcp, hooksConfig.reflection, trace) as ToolDefinition;

  const wrap = (t: ToolDefinition): ToolDefinition =>
    wrapToolDefinitionForReflection(t, hooksConfig.reflection, trace) as ToolDefinition;

  const tools: ToolDefinition[] = [
    // File ergonomics (Phase 1)
    wrap(createPatchTool(cwd, snapshots, toolsConfig.patch.validation)),
    wrap(createMultiPatchTool(cwd, snapshots, toolsConfig.patch.validation)),
    wrap(createFsSearchTool(cwd, toolsConfig.search)),
    wrap(createFindFilesTool(cwd, toolsConfig.findFiles)),
    // Domain
    instrmcp,
    createSafetyCheckTool(),       // intentionally NOT wrapped (in neverReflectTools)
    wrap(createMeasurementPlanTool()),
    wrap(createMemorySaveTool(memoryManager)),
    wrap(createMemorySearchTool(memoryManager)),
  ];

  if (bgConfig) {
    tools.push(wrap(createCheckBackgroundTool(bgConfig.manager)));
  }

  if (planningTools) {
    tools.push(wrap(planningTools.todo_write));
    tools.push(wrap(planningTools.todo_read));
  }

  if (subagentRunner) {
    tools.push(wrap(createDelegateTool(subagentRunner)));
  }

  return tools;
}
```

- [ ] **Step 2: Update `src/agent.ts` call sites**

In `src/agent.ts`, find the existing `createBaseToolsOverride(cwd, toolsConfig, bgConfig)` call (around line 245) and update:
```ts
  const baseToolsOverride = createBaseToolsOverride(cwd, toolsConfig, hooksConfig, bgConfig);
  const customTools = createCustomTools(
    cwd,
    toolsConfig,
    hooksConfig,
    snapshots,
    instrMCPAdapter,
    memoryManager,
    bgConfig,
    subagentRunner,
    planning.tools,
  );
```

(Trace emitter is left undefined here — JSON-mode CLI constructs its own and would need a future refactor to thread through. For now telemetry from in-process wrappers is unit-tested only.)

- [ ] **Step 3: Update subagent tool factory**

`src/subagent/tool-factory.ts` calls `createBaseToolsOverride` and `createCustomTools` (Phase 1 added a `toolsConfig: ToolsConfig` field to `ToolFactoryDeps`). Add `hooksConfig: HooksConfig` to the same place — find the existing field and append:
```ts
  hooksConfig: HooksConfig;
```
And import:
```ts
import type { HooksConfig } from "../hooks/index.js";
```

Update its call sites to pass `deps.hooksConfig` to both factories.

In `src/subagent/runner.ts`, locate where `toolsConfig` is resolved (Phase 1 commit) and add alongside:
```ts
import { resolveHooksConfig } from "../config.js";
// ...
hooksConfig: resolveHooksConfig(this.config),
```

- [ ] **Step 4: Run full test suite**

Run: `npx tsc && npx vitest run --reporter=dot 2>&1 | tail -10`
Expected: full suite green; existing background-wrapper tests still pass; existing patch/search/etc. tests still pass.

- [ ] **Step 5: Commit**

```bash
git add src/tools/index.ts src/agent.ts src/subagent/tool-factory.ts src/subagent/runner.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): wire reflection wrapper into tool assembly

Reflection runs AFTER background for bash + instrmcp; runs alone for
all other tools. safety_check is intentionally not wrapped (in
neverReflectTools default). Subagent tool factory threads hooksConfig
through ToolFactoryDeps.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 14: Coding-profile prompt section

**Files:**
- Create: `src/prompts/sections/coding-profile.ts`
- Test: `tests/prompts/test-coding-profile.ts` (NEW)

Pure function: takes a profile, returns the section text or null.

- [ ] **Step 1: Write failing tests**

Create `tests/prompts/test-coding-profile.ts`:
```ts
import { describe, it, expect } from "vitest";
import { buildCodingProfileSection } from "../../src/prompts/sections/coding-profile.js";

describe("buildCodingProfileSection", () => {
  it("returns null for measurement profile", () => {
    expect(buildCodingProfileSection("measurement")).toBeNull();
  });

  it("returns non-null for coding profile", () => {
    const s = buildCodingProfileSection("coding");
    expect(s).not.toBeNull();
    expect(typeof s).toBe("string");
  });

  it("returns null for undefined profile", () => {
    expect(buildCodingProfileSection(undefined)).toBeNull();
  });

  it("contains all four Karpathy block headings", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toMatch(/Think before coding/i);
    expect(s).toMatch(/Simplicity first/i);
    expect(s).toMatch(/Surgical changes/i);
    // Goal-driven is folded into "Edits and verification"
    expect(s).toMatch(/verifiable goals/i);
  });

  it("contains the four Forge-style block headings", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toMatch(/Verify, don't assume/i);
    expect(s).toMatch(/Edits and verification/i);
    expect(s).toMatch(/Todos/);
    expect(s).toMatch(/Failures/);
  });

  it("contains the lab-control footer mentioning safety_check and instrmcp", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toMatch(/Lab-control/i);
    expect(s).toMatch(/safety_check/);
    expect(s).toMatch(/instrmcp/i);
  });

  it("section length is under 60 lines (project convention)", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s.split("\n").length).toBeLessThanOrEqual(60);
  });

  it("starts with the standard heading", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s.split("\n")[0]).toMatch(/^## Coding profile/);
  });

  it("calls out patch / multi_patch by name", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toContain("`patch`");
    expect(s).toContain("`multi_patch`");
  });

  it("references todo_write by name", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toContain("`todo_write`");
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/prompts/test-coding-profile.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Create `src/prompts/sections/coding-profile.ts`**

```ts
/**
 * Coding-profile prompt section. Returned text is appended to the system
 * prompt when profile === "coding". null otherwise.
 */

import type { Profile } from "../../config.js";

const SECTION = `## Coding profile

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
- ALWAYS verify codebase facts with \`read\` / \`fs_search\` / \`find_files\`
  before answering. Never rely on prior knowledge of how this code works.
- "Where is X" or "how does Y work" → locate the actual definition first.

### Edits and verification
- Use \`patch\` for any change. \`multi_patch\` when multiple edits in one file
  must succeed atomically.
- After edits, run the project's tests / typecheck / lint. Don't ask permission.
- Convert tasks to verifiable goals: "fix the bug" → "write a test that
  reproduces it, then make it pass."

### Todos
- Use \`todo_write\` frequently. Mark a todo \`completed\` ONLY after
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
  \`safety_check\`. Do not call \`instrmcp\` for non-measurement purposes.`;

export function buildCodingProfileSection(profile: Profile | undefined): string | null {
  if (profile !== "coding") return null;
  return SECTION;
}
```

- [ ] **Step 4: Run tests**

Run: `npx tsc && npx vitest run tests/prompts/test-coding-profile.ts`
Expected: 10 tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/prompts/sections/coding-profile.ts tests/prompts/test-coding-profile.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): coding-profile prompt section

Returns section text for profile="coding", null otherwise. Combines
Karpathy-style discipline (think before coding, simplicity, surgical
changes) with Forge-style tooling discipline (verify, edits and
verification, todos, failures). Includes lab-control footer.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 15: Wire coding-profile section + lab-control gate flip

**Files:**
- Modify: `src/prompts/types.ts` (add `profile` to `PromptBuildContext`)
- Modify: `src/prompts/index.ts` (insert section)
- Modify: `src/agent.ts` (thread profile, agent_start.profile)
- Modify: `src/config.ts` (`resolveToolsConfig` honors profile-driven default flip)
- Modify: `tests/prompts/test-coding-profile.ts` (extend with gate-flip cases)

The lab-control gate flip is the only nuance: when `profile === "coding"`, the **default** for `tools.patch.validation.enabled` flips from `true` (Phase 1's lab-default) to also `true`, but when `profile === "measurement"` and the user did not set the field, it should be `false`. Wait — Phase 1 shipped `enabled: true` as the default. Coding flip is therefore: in `measurement` mode the default becomes `false`; in `coding` mode the default stays `true`. User-set values still win.

Actually re-reading the spec:
- Currently `DEFAULT_TOOLS.patch.validation.enabled = true` (always-on).
- Phase 2 spec: "in measurement mode it stays default-off". So we need to flip the **default** to `false` in measurement mode.

This is an opt-in change. Let me implement it as a profile-aware resolver.

- [ ] **Step 1: Write failing tests for the gate flip**

Append to `tests/prompts/test-coding-profile.ts`:
```ts
import { resolveToolsConfig } from "../../src/config.js";
import type { QdevBotConfig } from "../../src/config.js";

const baseConfig: QdevBotConfig = {
  models: { providers: {} },
  agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" },
  mcp: {},
};

describe("lab-control gate flip", () => {
  it("measurement profile defaults patch validation OFF", () => {
    const t = resolveToolsConfig({ ...baseConfig, profile: "measurement" });
    expect(t.patch.validation.enabled).toBe(false);
  });

  it("coding profile defaults patch validation ON", () => {
    const t = resolveToolsConfig({ ...baseConfig, profile: "coding" });
    expect(t.patch.validation.enabled).toBe(true);
  });

  it("undefined profile (legacy) defaults to ON for backward compatibility", () => {
    const t = resolveToolsConfig({ ...baseConfig });
    expect(t.patch.validation.enabled).toBe(true);
  });

  it("user setting wins over profile default flip (coding + user false)", () => {
    const t = resolveToolsConfig({
      ...baseConfig,
      profile: "coding",
      tools: { patch: { validation: { enabled: false, hooks: {}, timeoutMs: 1000 } } },
    });
    expect(t.patch.validation.enabled).toBe(false);
  });

  it("user setting wins over profile default flip (measurement + user true)", () => {
    const t = resolveToolsConfig({
      ...baseConfig,
      profile: "measurement",
      tools: { patch: { validation: { enabled: true, hooks: {}, timeoutMs: 1000 } } },
    });
    expect(t.patch.validation.enabled).toBe(true);
  });
});

describe("PromptBuildContext profile threading", () => {
  it("buildQdevBotSystemPrompt with profile=coding includes the section", async () => {
    const { buildQdevBotSystemPrompt, PromptMode } = await import("../../src/prompts/index.js");
    const out = buildQdevBotSystemPrompt({
      mode: PromptMode.Sub,
      workspaceDir: "/tmp/none",
      activeTools: ["read", "bash", "write"],
      mcpToolNames: [],
      profile: "coding",
    } as any);
    expect(out).toContain("## Coding profile");
  });

  it("buildQdevBotSystemPrompt with profile=measurement does not include the section", async () => {
    const { buildQdevBotSystemPrompt, PromptMode } = await import("../../src/prompts/index.js");
    const out = buildQdevBotSystemPrompt({
      mode: PromptMode.Sub,
      workspaceDir: "/tmp/none",
      activeTools: ["read", "bash", "write"],
      mcpToolNames: [],
      profile: "measurement",
    } as any);
    expect(out).not.toContain("## Coding profile");
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/prompts/test-coding-profile.ts`
Expected: FAIL.

- [ ] **Step 3: Update `resolveToolsConfig` for the gate flip**

In `src/config.ts`, replace the existing `resolveToolsConfig` (around lines 526–542) with:
```ts
/**
 * Resolve tools config with defaults. Honors the profile-driven default flip
 * for tools.patch.validation.enabled:
 *   - profile === "measurement"  → defaults to false (lab-control: don't block)
 *   - profile === "coding"        → defaults to true  (run validation)
 *   - profile undefined           → defaults to true  (legacy compatibility)
 *
 * User-set values always win.
 */
export function resolveToolsConfig(config: QdevBotConfig): ToolsConfig {
  const profileDefault =
    config.profile === "measurement" ? false : true;
  const userValidationEnabled = config.tools?.patch?.validation?.enabled;
  const validationEnabled =
    typeof userValidationEnabled === "boolean" ? userValidationEnabled : profileDefault;

  return {
    read: { ...DEFAULT_TOOLS.read, ...config.tools?.read },
    search: { ...DEFAULT_TOOLS.search, ...config.tools?.search },
    findFiles: { ...DEFAULT_TOOLS.findFiles, ...config.tools?.findFiles },
    patch: {
      validation: {
        ...DEFAULT_TOOLS.patch.validation,
        ...config.tools?.patch?.validation,
        enabled: validationEnabled,
        hooks: {
          ...DEFAULT_TOOLS.patch.validation.hooks,
          ...config.tools?.patch?.validation?.hooks,
        },
      },
    },
  };
}
```

- [ ] **Step 4: Add `profile` to `PromptBuildContext`**

In `src/prompts/types.ts` (around line 16), append:
```ts
export interface PromptBuildContext {
  // ...existing fields...
  hasDelegate?: boolean;
  /** Agent profile (default: measurement). Coding profile inserts the coding section. */
  profile?: Profile;
}

import type { Profile } from "../config.js";
```

(The type re-export pattern means we need to add the import at the top of `types.ts`.)

- [ ] **Step 5: Insert the section in `src/prompts/index.ts`**

In `src/prompts/index.ts`, add the import:
```ts
import { buildCodingProfileSection } from "./sections/coding-profile.js";
```

After the tooling/tool-call/MCP sections (around line 33, before the Skills block), insert:
```ts
  // 3.5. Coding profile (only when profile === "coding")
  const codingProfile = buildCodingProfileSection(ctx.profile);
  if (codingProfile) sections.push(codingProfile);
```

(Position chosen so the coding-profile guidance appears near the top, after tool descriptions but before workspace/skills/memory.)

- [ ] **Step 6: Thread profile through `agent.ts`**

In `src/agent.ts`:

1. Resolve the profile early (around the `compactionConfig` line, near line 109):
```ts
  const profile: "measurement" | "coding" = opts.profile ?? config.profile ?? "measurement";
```

2. Pass to `buildQdevBotSystemPrompt` (around line 260):
```ts
  const systemPrompt = buildQdevBotSystemPrompt({
    mode,
    workspaceDir,
    activeTools: activeToolNames,
    mcpToolNames: instrMCPAdapter?.getToolNames() ?? [],
    mcpAnnotations: instrMCPAdapter?.getAnnotations(),
    disabledTools: instrMCPAdapter ? new Set(instrMCPAdapter.getDisabledTools()) : undefined,
    hasDelegate: subagentRunner !== null,
    profile,
  });
```

3. (Optional but spec'd) Pass `profile` to `agent_start` trace event in `runJSON` of `src/cli.ts`. Find:
```ts
  trace.emit({ type: "agent_start", model: args.model });
```
and replace with:
```ts
  trace.emit({ type: "agent_start", model: args.model, profile: args.profile });
```

- [ ] **Step 7: Run tests**

Run: `npx tsc && npx vitest run --reporter=dot 2>&1 | tail -10`
Expected: full suite green. Note: existing tests that called `resolveToolsConfig` without setting `profile` will see `enabled: true` as before (legacy default preserved), so they should continue to pass.

- [ ] **Step 8: Commit**

```bash
git add src/prompts/types.ts src/prompts/index.ts src/prompts/sections/coding-profile.ts src/agent.ts src/config.ts src/cli.ts tests/prompts/test-coding-profile.ts
git commit -m "$(cat <<'EOF'
feat(phase-2): wire coding-profile section + lab-control gate flip

Profile threads from CLI/config → CreateQdevBotSessionOptions →
PromptBuildContext. Section appears at position 3.5 in the prompt
chain (after MCP, before skills/memory) when profile=coding.
resolveToolsConfig now defaults patch.validation.enabled to true for
coding/legacy and false for measurement; user-set values still win.
agent_start trace event carries the profile.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 16: Integration tests

**Files:**
- Modify: `tests/integration/test-phase2-wiring.ts` (replace placeholder with real cases)

Six end-to-end wiring tests proving the components compose correctly.

- [ ] **Step 1: Write the integration tests**

Replace `tests/integration/test-phase2-wiring.ts` content with:
```ts
import { describe, it, expect } from "vitest";
import { buildQdevBotSystemPrompt, PromptMode } from "../../src/prompts/index.js";
import { resolveHooksConfig, resolveToolsConfig } from "../../src/config.js";
import { wrapToolForReflection } from "../../src/hooks/reflection.js";
import { wrapToolForBackground } from "../../src/background/wrapper.js";
import { TraceEmitter } from "../../src/telemetry/trace.js";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundTaskManager } from "../../src/background/manager.js";
import { BackgroundSignal } from "../../src/background/signal.js";

describe("Phase 2 wiring", () => {
  it("buildQdevBotSystemPrompt with profile=coding includes coding section", () => {
    const out = buildQdevBotSystemPrompt({
      mode: PromptMode.Sub,
      workspaceDir: "/tmp/x",
      activeTools: ["read", "bash", "write"],
      mcpToolNames: [],
      profile: "coding",
    } as any);
    expect(out).toContain("## Coding profile");
    expect(out).toContain("Verify, don't assume");
  });

  it("buildQdevBotSystemPrompt with profile=measurement omits coding section", () => {
    const out = buildQdevBotSystemPrompt({
      mode: PromptMode.Sub,
      workspaceDir: "/tmp/x",
      activeTools: ["read", "bash", "write"],
      mcpToolNames: [],
      profile: "measurement",
    } as any);
    expect(out).not.toContain("## Coding profile");
  });

  it("background wrapper output is not treated as error by reflection wrapper", async () => {
    // Build a synthetic background-style result
    const innerTool = {
      name: "fake",
      label: "fake",
      description: "fake",
      parameters: { type: "object", properties: {} } as any,
      execute: async () => ({
        content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-1" }) }],
        details: {},
      }),
    } as any;

    const cfg = resolveHooksConfig({
      models: { providers: {} },
      agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" },
      mcp: {},
    });
    const reflected = wrapToolForReflection(innerTool, cfg.reflection, undefined);
    const r = await reflected.execute("c1", {} as any);
    const text = (r as any).content[0].text;
    expect(text).toContain("backgrounded");
    expect(text).not.toContain("<tool_call_error>");
  });

  it("a thrown exception is wrapped by reflection (after passing background)", async () => {
    const inner = {
      name: "fake",
      label: "fake",
      description: "fake",
      parameters: { type: "object", properties: {} } as any,
      execute: async () => { throw new Error("integration-boom"); },
    } as any;

    const mgr = new BackgroundTaskManager();
    const sig = new BackgroundSignal();
    const bgWrapped = wrapToolForBackground(inner, {
      autoBackgroundMs: 0, // disable timeout so the throw passes through
      manager: mgr,
      signal: sig,
    });
    const cfg = resolveHooksConfig({
      models: { providers: {} },
      agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" },
      mcp: {},
    });
    const reflected = wrapToolForReflection(bgWrapped, cfg.reflection, undefined);
    const r = await reflected.execute("c1", {} as any);
    const text = (r as any).content[0].text;
    expect(text).toContain("<tool_call_error>");
    expect(text).toContain("integration-boom");
    mgr.dispose();
    sig.dispose();
  });

  it("TraceEmitter agent_start carries profile field through to disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-int-"));
    const path = join(dir, "trace.jsonl");
    const t = new TraceEmitter(path);
    t.emit({ type: "agent_start", model: "test/x", profile: "coding" });
    expect(existsSync(path)).toBe(true);
    const obj = JSON.parse(readFileSync(path, "utf-8").trim());
    expect(obj.type).toBe("agent_start");
    expect(obj.profile).toBe("coding");
    rmSync(dir, { recursive: true, force: true });
  });

  it("resolveToolsConfig + resolveHooksConfig produce a complete set of defaults", () => {
    const cfg = {
      models: { providers: {} },
      agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" as const },
      mcp: {},
    };
    const tools = resolveToolsConfig(cfg);
    const hooks = resolveHooksConfig(cfg);
    expect(tools.patch.validation.enabled).toBe(true); // legacy default
    expect(hooks.doomLoop.threshold).toBe(3);
    expect(hooks.reflection.neverReflectTools).toContain("safety_check");
  });
});
```

- [ ] **Step 2: Run integration tests**

Run: `npx tsc && npx vitest run tests/integration/test-phase2-wiring.ts`
Expected: 6 tests pass.

- [ ] **Step 3: Run full suite**

Run: `npx vitest run --reporter=dot 2>&1 | tail -10`
Expected: full suite green. Roughly 870+ tests now (796 baseline + 67 phase 2 unit + 6 integration + 4 cli + 6 trace + 6 config + 10 coding-profile).

- [ ] **Step 4: Commit**

```bash
git add tests/integration/test-phase2-wiring.ts
git commit -m "$(cat <<'EOF'
test(phase-2): integration tests for profile + wrap-order + telemetry

Six tests proving: coding-profile section is/isn't included by profile;
synthetic background result is passed through reflection unchanged; a
thrown exception under both wrappers is wrapped by reflection;
agent_start.profile lands on disk via TraceEmitter; resolveHooksConfig
+ resolveToolsConfig produce sane defaults end-to-end.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 17: Manual test plan

**Files:**
- Create: `manual_test.md` (project root)

End-to-end flows via `npx qdevbot -m "..."`. The user runs these manually; the `agent-test` skill executes them on demand.

- [ ] **Step 1: Write the manual test plan**

Create `manual_test.md`:
```markdown
# Manual Test Plan — Phase 2 (Harness Behavior)

## Test: Doom-loop fires on real failure
- **Precondition**: qdevBot built (`npx tsc`). Configure model + API key in `~/.qdevbot/config/model.json`.
- **Steps**:
  1. `npx qdevbot -m "Use the patch tool 4 times in a row to replace the literal string 'NONEXISTENT_STRING_42' with 'replacement' in the file /tmp/does_not_exist.txt. Report the result of each."` (this should fail repeatedly with NO_MATCH or FILE_NOT_FOUND)
  2. Inspect the trace at `~/.qdevbot/traces/run_*.jsonl` (most recent). Look for `doom_loop_detected` events.
- **Expected**: At least one `doom_loop_detected` event with `suppressed_by_guard: false` after the 3rd error. The agent's transcript shows the agent breaking out of the loop after seeing the system reminder.
- [ ] Pass / Fail

## Test: Doom-loop guard suppresses polling
- **Precondition**: instrMCP sidecar running (or any tool that reliably succeeds).
- **Steps**:
  1. `npx qdevbot -m "Use the bash tool to run 'echo hello' 5 times in a row. Report each output."`
  2. Inspect the trace. Look for `doom_loop_detected` events.
- **Expected**: Any `doom_loop_detected` events have `suppressed_by_guard: true`. No `<system-reminder>` block visible in the agent's transcript.
- [ ] Pass / Fail

## Test: Reflection wraps a real tool error
- **Precondition**: A test file that exists, e.g. `/tmp/foo.txt` with content `hello world`.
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
  1. `npx qdevbot -m "x" --profile foo`
  2. Capture exit code: `echo $?`
- **Expected**: Exit code 2; stderr contains `unknown profile: foo (expected: measurement, coding)`.
- [ ] Pass / Fail
```

- [ ] **Step 2: Commit**

```bash
git add manual_test.md
git commit -m "$(cat <<'EOF'
test(phase-2): add manual test plan

Six end-to-end flows covering doom-loop firing, polling-guard
suppression, reflection-wrapped errors, coding-profile activation,
default measurement profile, and CLI rejection of invalid profile.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

(The test plan is executed by the `agent-test` skill or by the user directly. Per project convention, results land in `.arxiv/manual_test_<date>.md` after all tests pass.)

---

### Task 18: Documentation updates

**Files:**
- Modify: `TODO.md` (mark Phase 2 done with deliverables list)
- Modify: `ARCHITECTURE.md` (document `src/hooks/`, profile field, new trace events)
- Modify: `README.md` (mention `--profile coding` in usage section)

- [ ] **Step 1: Update TODO.md**

Read the current `TODO.md` to find the Phase 1 entry:
```bash
sed -n '1,40p' TODO.md
```

Append a Phase 2 section after Phase 1, matching the existing style:
```markdown
## Phase 2 — Harness Behavior (2026-04-29)

- [x] Doom-loop detector (`src/hooks/doom-loop.ts`) — port of ForgeCode's pattern algorithm with physics-aware error-correlation guard. Fires only when a majority of matched calls produced errors.
- [x] Tool-error reflection wrapper (`src/hooks/reflection.ts`) — single-stage reflection prompt embedded in tool error results as XML. Mirrors Phase 21's wrapper shape for both AgentTool and ToolDefinition.
- [x] Coding profile (`--profile coding`, `src/prompts/sections/coding-profile.ts`) — opt-in prompt section combining Karpathy-style discipline with Forge-style tooling guidance. Lab-control still applies.
- [x] `HooksConfig` type and `resolveHooksConfig` helper (`src/hooks/index.ts`).
- [x] `Profile` type, CLI flag, config round-trip, `resolveToolsConfig` profile-driven default flip for `tools.patch.validation.enabled`.
- [x] `TraceEvent` extended with `agent_start.profile`, `doom_loop_detected`, `reflection_injected`.
- [x] Tests: ~67 unit + 6 integration + 6 manual.

Spec: `docs/superpowers/specs/2026-04-29-phase-2-harness-behavior-design.md`
Plan: `docs/superpowers/plans/2026-04-29-phase-2-harness-behavior.md`
```

- [ ] **Step 2: Update ARCHITECTURE.md**

Read the current ARCHITECTURE.md to find the section listing `src/` directory contents:
```bash
sed -n '1,80p' ARCHITECTURE.md
```

Add `src/hooks/` to the directory tree (alongside the existing `src/background/`, `src/compaction/`, etc.). Add an entry to the descriptive section:
```markdown
- **`src/hooks/`** — Phase 2 harness-behavior hooks. `doom-loop.ts` is a `transformContext` stage that detects repeating tool-call patterns and appends a synthetic reminder. `reflection.ts` is a tool-execute wrapper that augments error results with a reflection prompt. `index.ts` exposes `HooksConfig` types and `resolveHooksConfig`. Each behavior has its own `enabled` flag for lab-control safety.
```

If there's a "Configuration" or "Profiles" section, add:
```markdown
### Agent profile (Phase 2)

`profile: 'measurement' | 'coding'` (config field + `--profile` CLI flag, default `measurement`). Coding profile inserts a coding-focused prompt section (Karpathy-style discipline + Forge-style tooling guidance) and flips the default for `tools.patch.validation.enabled` to `true`. Measurement profile is the production default and does not include coding guidance.
```

If there's a "Telemetry" section, append:
```markdown
Phase 2 adds three trace events: `agent_start.profile` (records the active profile), `doom_loop_detected` (with `pattern_length`, `repetitions`, `suppressed_by_guard`), and `reflection_injected` (with `tool_name`, `call_id`).
```

- [ ] **Step 3: Update README.md**

Find the usage / examples section:
```bash
sed -n '1,60p' README.md
```

In the "Quick start" or "Usage" section where the CLI is described, add a coding-profile example:
```markdown
### Coding profile (Phase 2)

For software-engineering tasks, run with `--profile coding` to load a coding-focused prompt section (verify with tools, prefer `patch`/`multi_patch`, mark todos complete only after verification):

\`\`\`bash
npx qdevbot --profile coding -m "Refactor src/foo.ts to use the new logger"
\`\`\`

The default `measurement` profile is unchanged.
```

- [ ] **Step 4: Run final test suite + typecheck**

Run:
```bash
npx tsc --noEmit && npx vitest run --reporter=dot 2>&1 | tail -5
```
Expected: clean type-check, full suite green.

- [ ] **Step 5: Commit**

```bash
git add TODO.md ARCHITECTURE.md README.md
git commit -m "$(cat <<'EOF'
docs(phase-2): update TODO/ARCHITECTURE/README

TODO Phase 2 section with deliverables. ARCHITECTURE describes
src/hooks/, profile field, new trace events. README adds a coding-
profile example.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Final commit log

After all 18 tasks, the branch should have ~18 commits (one per task except Task 1 which is environment setup). Verify with:
```bash
git log --oneline main..HEAD
```

Expected: a clear story of "config → trace → doom-loop bottom-up → wire → reflection bottom-up → wire → coding profile → integrate → docs".

## Self-review notes

**Spec coverage check.**
- Doom-loop algorithm port → Tasks 5–9 ✓
- Error-correlation guard → Task 8 ✓
- Doom-loop dedup with extension re-fire → Task 9 ✓
- Reflection XML output with CDATA escape → Task 11 ✓
- Reflection wrapper for both tool shapes → Task 12 ✓
- Wrap order (background → reflection) → Task 13 + integration test in Task 16 ✓
- safety_check default exclusion → Tasks 4 (default) + 13 (wiring respects) ✓
- Coding profile prompt section content → Task 14 ✓
- `--profile` CLI + config round-trip → Tasks 2, 4 ✓
- Lab-control gate flip → Task 15 ✓
- Three new trace events → Task 3 ✓
- Manual test plan with 6 cases → Task 17 ✓
- Docs updates → Task 18 ✓

All spec requirements have an implementing task.

**Type-consistency check.**
- `Profile` type (Task 2) used in `PromptBuildContext` (Task 15), `CLIArgs` (Task 2), `agent.ts` (Tasks 2, 15).
- `HooksConfig` / `DoomLoopConfig` / `ReflectionConfig` (Task 4) referenced in Task 9 (`createDoomLoopTransform` parameter), Task 12 (wrapper parameter), Task 13 (wiring), Task 15 (gate flip context).
- `Signature` type defined in Task 6, used in Tasks 7, 8, 9.
- `recordDoomLoop` / `recordReflectionInjected` methods (Task 3) called from Tasks 9 and 12.

All names consistent across tasks.

**Placeholder scan.**
No "TBD", "TODO", "implement later", or generic descriptions in any task body. Every step shows full code or full commands. No "similar to Task N" references.
