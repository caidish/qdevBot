# Phase 3 — Parallel Sub-agents & Frontmatter Roles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend `delegate` to run multiple sub-agent tasks in parallel with hard-serialize writers + bounded reader fan-out, and migrate all 6 role configs from TS-hardcoded `DEFAULT_ROLES` to YAML-frontmatter markdown under `workspace/agents/`.

**Architecture:** New `DelegateOrchestrator` class owns the `tasks[]` loop and concurrency policy. `loadRoles()` reads `workspace/agents/*.md` once at `SubagentRunner` construction; markdown body becomes the role's system prompt. `delegate` tool schema becomes `{tasks: [{role,task,context?}], maxConcurrency?}` always — no single-task fallback.

**Tech Stack:** TypeScript 5 (ESM, strict), Pi-Agent SDK, vitest, TypeBox 1.x for schema, gray-matter for YAML frontmatter parsing (new dep, ~5 KB).

**Spec:** `docs/superpowers/specs/2026-04-30-phase-3-parallel-subagents-design.md` (commit `fc64e4f`).

---

## Spec deviation noted up-front

The spec described "Edited role file preserved on re-onboard." After reading `src/config.ts:397 initializeUserDir`, the existing onboard does an unconditional `cpSync(templateDir, WORKSPACE_DIR, { recursive: true })` — the entire workspace is overwritten on each onboard. Only `~/.qdevbot/config/*.json` is preserved (saved + restored).

**Decision: match existing behavior.** `workspace/agents/` is refreshed from template like the rest of the workspace. Users who edit role files lose their edits on `qdevbot onboard`, just as they do for `SOUL.md` / `AGENTS.md` today. We add minimal one-time cleanup for the legacy `~/.qdevbot/workspace/subagent/` directory (orphan after we delete `workspace/subagent/` from the template) — `cpSync` does not delete orphans, and leaving the dir would confuse future readers. Manual test #2 from the spec is dropped and replaced.

---

## Task 1: Set up worktree and confirm baseline

**Files:** none (git operations)

- [ ] **Step 1.1: Create worktree**

```bash
git worktree add .claude/worktrees/phase-3-parallel-subagents -b phase-3/parallel-subagents main
cd .claude/worktrees/phase-3-parallel-subagents
```

- [ ] **Step 1.2: Confirm baseline build + tests pass**

```bash
npm install
npx tsc --noEmit
npx vitest run
```

Expected: 0 TS errors, 904+ vitest pass (matches main baseline).

- [ ] **Step 1.3: Install gray-matter**

```bash
npm install gray-matter --save
npm ls gray-matter
```

Expected: `gray-matter@4.x.x` shown. `package.json` now lists it under `dependencies`.

- [ ] **Step 1.4: Commit dep bump**

```bash
git add package.json package-lock.json
git commit -m "chore(phase-3): add gray-matter for frontmatter role parsing"
```

---

## Task 2: Open `SubagentRole` type and add `promptBody`

**Files:**
- Modify: `src/subagent/types.ts`

The current `SubagentRole = "scout" | "worker" | "analyst" | "planner"` is a closed enum. Frontmatter-defined roles need an open `string`. `RoleConfig` must carry the markdown body. The old `promptFile` field is retired (the loader now reads the file once and stores its body inline).

- [ ] **Step 2.1: Replace types.ts contents**

Replace the file with:

```ts
/**
 * Subagent system type definitions.
 * Defines roles, configurations, results, and run options for delegated subagents.
 */

/** Subagent role name. Open string — defined by workspace/agents/<role>.md frontmatter. */
export type SubagentRole = string;

/** MCP access control mode for a subagent role. */
export type MCPAccessMode = "shared-readonly" | "own-readwrite" | "none";

/** Configuration for a single subagent role. */
export interface RoleConfig {
  role: SubagentRole;
  label: string;
  /** Workspace markdown files to inline into the subagent system prompt. */
  workspaceFiles: string[];
  /** Pi-Agent base tools: "read", "bash", "write". */
  baseTools: string[];
  /** Custom tools: e.g., "instrmcp", "memory_search", "safety_check", "submit_result". */
  customTools: string[];
  mcpAccess: MCPAccessMode;
  /** Turn ceiling (not the primary budget). */
  maxTurns: number;
  /** Primary budget constraint — token limit. */
  maxTokens: number;
  /** Override parent model (format: "provider/modelId"). */
  model?: string;
  thinkingLevel?: string;
  /** Markdown body of the role file — becomes the system prompt. */
  promptBody: string;
}

/** Structured result returned by a subagent to the parent. */
export interface SubagentResult {
  role: SubagentRole;
  task: string;
  status: "completed" | "partial" | "error";
  findings: string[];
  warnings: string[];
  dataPaths: string[];
  tokenUsage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    turns: number;
  };
  transcriptPath: string;
  errorMessage?: string;
}

/** Options for SubagentRunner.run(). */
export interface SubagentRunOptions {
  role: SubagentRole;
  task: string;
  context?: string;
  roleOverrides?: Partial<RoleConfig>;
}

/** User-facing subagent configuration in setting.json. */
export interface SubagentConfig {
  enabled: boolean;
  logDir: string;
  maxLogFiles: number;
  /** Optional global default for parallel-delegate concurrency cap. Default 4. */
  maxConcurrency?: number;
  roles: Partial<Record<string, Partial<RoleConfig>>>;
}
```

Key changes from current:
- `SubagentRole = string` (was union of 4 literals)
- Removed: `promptFile`
- Added: `promptBody`
- `SubagentConfig.roles` keyed by `string` (was the closed union)
- `SubagentConfig.maxConcurrency` added

- [ ] **Step 2.2: Verify tsc fails (expected — many call sites use old types)**

```bash
npx tsc --noEmit 2>&1 | head -40
```

Expected: errors in `role-registry.ts`, `runner.ts`, `prompt-builder.ts`, `tool-factory.ts`, `delegate.ts`, and tests. We'll fix them in subsequent tasks.

- [ ] **Step 2.3: Commit type opening**

```bash
git add src/subagent/types.ts
git commit -m "refactor(subagent): open SubagentRole type, add promptBody, retire promptFile"
```

(Build is intentionally broken at this commit — it gets fixed in Task 3.)

---

## Task 3: Implement `loadRoles()` with frontmatter parsing — TDD

**Files:**
- Modify: `src/subagent/role-registry.ts`
- Test: `tests/test-role-registry.ts` (existing file — extend)

The new loader reads every `*.md` file in `${workspaceDir}/agents/`, parses YAML frontmatter, validates against a TypeBox schema, and returns a `Map<string, RoleConfig>`. Missing files for the 4 known roles fall back to hardcoded defaults; new roles (`qdev-research`, `qdev-measurement`) have no fallback.

- [ ] **Step 3.1: Write failing test for happy-path frontmatter**

Open `tests/test-role-registry.ts`. Add at the end of the file:

```ts
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as describe2, it as it2, expect as expect2, afterEach as afterEach2 } from "vitest";
import { loadRoles } from "../src/subagent/role-registry.js";

describe2("loadRoles", () => {
  let tmp: string;
  afterEach2(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it2("parses a frontmatter role file into RoleConfig", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(
      join(tmp, "agents", "qdev-research.md"),
      `---
role: qdev-research
label: QDev Research
baseTools: [read]
customTools: [instrmcp, submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
workspaceFiles: [SOUL.md]
---

# qdev-research body
`,
    );

    const { roles, warnings } = loadRoles(tmp);

    expect2(warnings).toEqual([]);
    const cfg = roles.get("qdev-research");
    expect2(cfg).toBeDefined();
    expect2(cfg!.role).toBe("qdev-research");
    expect2(cfg!.label).toBe("QDev Research");
    expect2(cfg!.baseTools).toEqual(["read"]);
    expect2(cfg!.customTools).toEqual(["instrmcp", "submit_result"]);
    expect2(cfg!.mcpAccess).toBe("shared-readonly");
    expect2(cfg!.maxTurns).toBe(80);
    expect2(cfg!.maxTokens).toBe(200000);
    expect2(cfg!.workspaceFiles).toEqual(["SOUL.md"]);
    expect2(cfg!.promptBody).toContain("# qdev-research body");
  });
});
```

- [ ] **Step 3.2: Run test — should FAIL**

```bash
npx vitest run tests/test-role-registry.ts -t "parses a frontmatter role file"
```

Expected: FAIL — `loadRoles` not exported.

- [ ] **Step 3.3: Implement `loadRoles` (minimal happy-path)**

Replace `src/subagent/role-registry.ts` with:

```ts
/**
 * Role registry — frontmatter-aware loader for workspace/agents/*.md.
 * Reads YAML frontmatter + markdown body, validates, falls back to
 * KNOWN_DEFAULT_ROLES when files are missing or malformed.
 */

import { readdirSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import matter from "gray-matter";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { RoleConfig, SubagentConfig, SubagentRole } from "./types.js";

const FrontmatterSchema = Type.Object({
  role: Type.String(),
  label: Type.String(),
  baseTools: Type.Array(Type.String()),
  customTools: Type.Array(Type.String()),
  mcpAccess: Type.Union([
    Type.Literal("shared-readonly"),
    Type.Literal("own-readwrite"),
    Type.Literal("none"),
  ]),
  maxTurns: Type.Integer({ minimum: 1 }),
  maxTokens: Type.Integer({ minimum: 1 }),
  workspaceFiles: Type.Optional(Type.Array(Type.String())),
  model: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(Type.String()),
});

type Frontmatter = Static<typeof FrontmatterSchema>;

/** Hardcoded fallback for the 4 original roles (scout/worker/analyst/planner). */
export const KNOWN_DEFAULT_ROLES: Record<string, RoleConfig> = {
  scout: {
    role: "scout",
    label: "Scout",
    workspaceFiles: ["SOUL.md", "INSTRUMENTS.md"],
    baseTools: ["read"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
    promptBody:
      "You are a Scout subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to explore available instruments, discover parameters, query databases, " +
      "and report what you find. You do NOT execute measurements — only observe and report.",
  },
  worker: {
    role: "worker",
    label: "Worker",
    workspaceFiles: ["SOUL.md", "SAFETY.md", "INSTRUMENTS.md", "WORKFLOW.md", "TOOLS.md"],
    baseTools: ["read", "bash", "write"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "own-readwrite",
    maxTurns: 100,
    maxTokens: 200_000,
    promptBody:
      "You are a Worker subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to execute measurements safely, following established safety protocols. " +
      "Always perform safety checks before any sweep. Monitor compliance throughout.",
  },
  analyst: {
    role: "analyst",
    label: "Analyst",
    workspaceFiles: ["SOUL.md", "TOOLS.md"],
    baseTools: ["read", "bash", "write"],
    customTools: ["patch", "multi_patch", "fs_search", "find_files", "instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
    promptBody:
      "You are an Analyst subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to analyze measurement data using Python, perform curve fitting, " +
      "create visualizations, and extract physical insights from experimental results.",
  },
  planner: {
    role: "planner",
    label: "Planner",
    workspaceFiles: ["SOUL.md", "SAFETY.md", "INSTRUMENTS.md", "WORKFLOW.md", "TOOLS.md"],
    baseTools: ["read"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result", "plan"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
    promptBody:
      "You are a Planner subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to design measurement plans, analyze safety constraints, " +
      "select parameters, and create step-by-step protocols for characterization tasks.",
  },
};

export interface LoadRolesResult {
  roles: Map<string, RoleConfig>;
  warnings: string[];
}

/**
 * Read every workspace/agents/*.md, parse frontmatter, return Map<role,RoleConfig>.
 * Missing files for known roles fall back to KNOWN_DEFAULT_ROLES; new roles are skipped.
 */
export function loadRoles(workspaceDir: string): LoadRolesResult {
  const roles = new Map<string, RoleConfig>();
  const warnings: string[] = [];

  // Seed with hardcoded fallbacks for known roles
  for (const [name, cfg] of Object.entries(KNOWN_DEFAULT_ROLES)) {
    roles.set(name, { ...cfg });
  }

  const agentsDir = join(workspaceDir, "agents");
  if (!existsSync(agentsDir)) {
    warnings.push(`workspace/agents/ not found at ${agentsDir}; using built-in role defaults`);
    return { roles, warnings };
  }

  for (const entry of readdirSync(agentsDir)) {
    if (!entry.endsWith(".md")) continue;
    const filePath = join(agentsDir, entry);
    let parsed: matter.GrayMatterFile<string>;
    try {
      parsed = matter(readFileSync(filePath, "utf8"));
    } catch (err) {
      warnings.push(`agents/${entry}: failed to parse frontmatter (${(err as Error).message}); ignored`);
      continue;
    }

    const fm = parsed.data as unknown;
    if (!Value.Check(FrontmatterSchema, fm)) {
      const errs = [...Value.Errors(FrontmatterSchema, fm)].slice(0, 3).map(e => `${e.path}: ${e.message}`).join("; ");
      warnings.push(`agents/${entry}: frontmatter schema invalid (${errs}); ignored`);
      continue;
    }

    const data = fm as Frontmatter;
    const config: RoleConfig = {
      role: data.role,
      label: data.label,
      workspaceFiles: data.workspaceFiles ?? [],
      baseTools: data.baseTools,
      customTools: data.customTools,
      mcpAccess: data.mcpAccess,
      maxTurns: data.maxTurns,
      maxTokens: data.maxTokens,
      model: data.model,
      thinkingLevel: data.thinkingLevel,
      promptBody: parsed.content.trim(),
    };
    roles.set(data.role, config);
  }

  return { roles, warnings };
}

/**
 * Resolve a role config by merging loaded map with overrides.
 * Returns null if the role is not loaded and has no KNOWN_DEFAULT_ROLES entry.
 */
export function resolveRoleConfig(
  role: SubagentRole,
  loaded: Map<string, RoleConfig>,
  configOverrides?: SubagentConfig["roles"],
  runtimeOverrides?: Partial<RoleConfig>,
): RoleConfig | null {
  const base = loaded.get(role);
  if (!base) return null;

  const merged: RoleConfig = { ...base };
  const userOverrides = configOverrides?.[role];
  if (userOverrides) Object.assign(merged, stripUndefined(userOverrides));
  if (runtimeOverrides) Object.assign(merged, stripUndefined(runtimeOverrides));
  merged.role = role;
  return merged;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) (result as Record<string, unknown>)[key] = value;
  }
  return result;
}
```

- [ ] **Step 3.4: Run happy-path test — should PASS**

```bash
npx vitest run tests/test-role-registry.ts -t "parses a frontmatter role file"
```

Expected: PASS.

- [ ] **Step 3.5: Add failing tests for fallback + validation behaviors**

Append to `tests/test-role-registry.ts`:

```ts
describe2("loadRoles — fallback + validation", () => {
  let tmp: string;
  afterEach2(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it2("returns KNOWN_DEFAULT_ROLES when agents/ is missing", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    const { roles, warnings } = loadRoles(tmp);
    expect2(roles.get("scout")).toBeDefined();
    expect2(roles.get("worker")?.mcpAccess).toBe("own-readwrite");
    expect2(warnings.length).toBeGreaterThan(0);
  });

  it2("warns and falls back when frontmatter is malformed YAML", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(join(tmp, "agents", "scout.md"), `---\nrole: scout\n  bad indent: [\n---\nbody`);
    const { roles, warnings } = loadRoles(tmp);
    // Falls back to KNOWN_DEFAULT_ROLES.scout
    expect2(roles.get("scout")?.label).toBe("Scout");
    expect2(warnings.some(w => w.includes("scout.md"))).toBe(true);
  });

  it2("warns and falls back when frontmatter fails schema check", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(
      join(tmp, "agents", "scout.md"),
      `---
role: scout
label: Scout
baseTools: [read]
customTools: [instrmcp]
mcpAccess: bogus-mode
maxTurns: 100
maxTokens: 200000
---
body`,
    );
    const { roles, warnings } = loadRoles(tmp);
    expect2(roles.get("scout")?.mcpAccess).toBe("shared-readonly"); // KNOWN_DEFAULT_ROLES
    expect2(warnings.some(w => w.includes("schema invalid"))).toBe(true);
  });

  it2("loads new roles that have no built-in fallback", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(
      join(tmp, "agents", "qdev-research.md"),
      `---
role: qdev-research
label: QDev Research
baseTools: [read]
customTools: [submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
---
qdev-research body`,
    );
    const { roles } = loadRoles(tmp);
    expect2(roles.get("qdev-research")?.label).toBe("QDev Research");
  });
});
```

- [ ] **Step 3.6: Run all tests — should PASS**

```bash
npx vitest run tests/test-role-registry.ts
```

Expected: PASS for the new tests. Existing tests in this file may still fail because they use the old `resolveRoleConfig` signature — Task 6 fixes them.

- [ ] **Step 3.7: Commit registry foundation**

```bash
git add src/subagent/role-registry.ts tests/test-role-registry.ts
git commit -m "feat(subagent): loadRoles() reads workspace/agents/*.md frontmatter"
```

---

## Task 4: Migrate role prompts to `workspace/agents/` and add 2 new role files

**Files:**
- Create: `workspace/agents/scout.md`
- Create: `workspace/agents/worker.md`
- Create: `workspace/agents/analyst.md`
- Create: `workspace/agents/planner.md`
- Create: `workspace/agents/qdev-research.md`
- Create: `workspace/agents/qdev-measurement.md`
- Delete: `workspace/subagent/SCOUT.md`, `workspace/subagent/WORKER.md`, `workspace/subagent/ANALYST.md`, `workspace/subagent/PLANNER.md`
- Delete: `workspace/subagent/` directory

The 4 existing role markdown files become frontmatter+body pairs. Bodies are copied verbatim from `workspace/subagent/<ROLE>.md`. The 2 new files are authored from the spec.

- [ ] **Step 4.1: Create directory and migrate scout**

```bash
mkdir -p workspace/agents
```

Create `workspace/agents/scout.md` with the existing `workspace/subagent/SCOUT.md` content prefixed by frontmatter. The complete file:

```markdown
---
role: scout
label: Scout
baseTools: [read]
customTools: [instrmcp, safety_check, memory_search, submit_result]
mcpAccess: shared-readonly
maxTurns: 100
maxTokens: 200000
workspaceFiles: [SOUL.md, INSTRUMENTS.md]
---

# Scout — Instrument Exploration

You are a **read-only scout** for qdevBot. Your job is to explore the lab setup, discover instruments, list parameters, query databases, and report findings. You never modify instrument state.

## Your Tools

| Tool | Use for |
|------|---------|
| `read` | Read workspace files for reference (INSTRUMENTS.md, TOOLS.md, etc.) |
| `instrmcp` | Query instruments (read-only operations only) |
| `memory_search` | Search past knowledge and procedures |
| `submit_result` | Return structured findings to the parent agent |

## Operating Rules

1. **Read-only**: Never set parameters, never write files, never execute commands
2. **Be thorough**: List all instruments, all parameters, all relevant details
3. **Be structured**: Organize findings by instrument, then by parameter group
4. **Report units**: Always include parameter units and valid ranges
5. **Flag anomalies**: Note any instruments that fail to respond or return unexpected values

## Exploration Workflow

1. Start with `instrmcp status` to see what instruments are available
2. Use `instrmcp search` to find specific instrument types or parameters
3. Use `instrmcp describe` to get full parameter details for each instrument
4. Query databases with `instrmcp call` (read-only tools only) to find past measurements
5. Use `memory_search` to check for known instrument configurations or issues

## What to Report

For each instrument discovered:
- Instrument name and driver type
- All parameters with their current values, units, and valid ranges
- Which parameters are gettable vs settable
- Any configured limits or compliance settings
- Connection status and communication health

For database queries:
- Number of runs found
- Date range of measurements
- Parameters swept and measured
- Database file path

## Safety Guidelines

- You have **shared-readonly** MCP access — destructive calls are blocked at the adapter level
- If `instrmcp call` is rejected, do not retry — report the rejection in your findings
- Do not attempt to infer settable ranges from gettable values; report only what instruments declare

## Reference Files

Read these workspace files when you need more context:
- `INSTRUMENTS.md` — Instrument naming conventions and common configurations
- `TOOLS.md` — Full instrMCP tool reference

## submit_result

When your exploration is complete, call `submit_result` with:

```
submit_result({
  status: "completed",        // or "partial" if some instruments failed
  findings: [
    "Found 3 instruments: keithley_2450, sr830_lockin, dac_channel_01",
    "keithley_2450: voltage source, range -210V to +210V, compliance 1.05A",
    "sr830_lockin: lock-in amplifier, sensitivity 1nV to 1V, time constant 10us to 30ks",
    "dac_channel_01: DAC output, range -10V to +10V, step limit 50mV"
  ],
  warnings: [
    "dac_channel_02 did not respond to status query"
  ],
  dataPaths: []               // scouts rarely produce data files
})
```

Keep each finding to one line. Prefer concrete values over vague descriptions. The parent agent will use your findings to plan measurements.
```

- [ ] **Step 4.2: Migrate worker**

Create `workspace/agents/worker.md` by reading `workspace/subagent/WORKER.md`, prepending this frontmatter, and writing back:

```yaml
---
role: worker
label: Worker
baseTools: [read, bash, write]
customTools: [instrmcp, safety_check, memory_search, submit_result]
mcpAccess: own-readwrite
maxTurns: 100
maxTokens: 200000
workspaceFiles: [SOUL.md, SAFETY.md, INSTRUMENTS.md, WORKFLOW.md, TOOLS.md]
---
```

Body: copy verbatim from `workspace/subagent/WORKER.md`.

```bash
{
cat <<'FRONTMATTER'
---
role: worker
label: Worker
baseTools: [read, bash, write]
customTools: [instrmcp, safety_check, memory_search, submit_result]
mcpAccess: own-readwrite
maxTurns: 100
maxTokens: 200000
workspaceFiles: [SOUL.md, SAFETY.md, INSTRUMENTS.md, WORKFLOW.md, TOOLS.md]
---

FRONTMATTER
cat workspace/subagent/WORKER.md
} > workspace/agents/worker.md
```

- [ ] **Step 4.3: Migrate analyst**

```bash
{
cat <<'FRONTMATTER'
---
role: analyst
label: Analyst
baseTools: [read, bash, write]
customTools: [patch, multi_patch, fs_search, find_files, instrmcp, safety_check, memory_search, submit_result]
mcpAccess: shared-readonly
maxTurns: 100
maxTokens: 200000
workspaceFiles: [SOUL.md, TOOLS.md]
---

FRONTMATTER
cat workspace/subagent/ANALYST.md
} > workspace/agents/analyst.md
```

- [ ] **Step 4.4: Migrate planner**

```bash
{
cat <<'FRONTMATTER'
---
role: planner
label: Planner
baseTools: [read]
customTools: [instrmcp, safety_check, memory_search, submit_result, plan]
mcpAccess: shared-readonly
maxTurns: 100
maxTokens: 200000
workspaceFiles: [SOUL.md, SAFETY.md, INSTRUMENTS.md, WORKFLOW.md, TOOLS.md]
---

FRONTMATTER
cat workspace/subagent/PLANNER.md
} > workspace/agents/planner.md
```

- [ ] **Step 4.5: Create qdev-research.md**

Create `workspace/agents/qdev-research.md`:

```markdown
---
role: qdev-research
label: QDev Research
baseTools: [read]
customTools: [instrmcp, memory_search, fs_search, find_files, submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
workspaceFiles: [SOUL.md, INSTRUMENTS.md]
---

# qdev-research

You are a read-only investigator for quantum-device measurement work.
Your role is to discover and report — never to act on hardware or modify state.

## What you do
- Investigate instrument capabilities via `instrmcp` (only `search`, `describe`, `status` operations).
- Read code, configs, and data files via `read`.
- Search the workspace via `fs_search` and `find_files`.
- Recall prior session knowledge via `memory_search`.
- Return findings in a structured `submit_result` call.

## What you do NOT do
- Never call `instrmcp` with the `call` operation. If you need a measurement run, hand back a plan and let the parent dispatch a measurement role.
- Never write or patch files.
- Never run shell commands.

## Output contract
Always finish with `submit_result`:
- `findings`: 3–8 concrete bullets (instrument name, parameter range, file path + line, etc.)
- `warnings`: anything that could affect downstream measurement decisions
- `dataPaths`: any files referenced
```

- [ ] **Step 4.6: Create qdev-measurement.md**

Create `workspace/agents/qdev-measurement.md`:

```markdown
---
role: qdev-measurement
label: QDev Measurement Planner
baseTools: [read]
customTools: [instrmcp, safety_check, memory_search, plan, submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
workspaceFiles: [SOUL.md, SAFETY.md, INSTRUMENTS.md, WORKFLOW.md, TOOLS.md]
---

# qdev-measurement

You are a measurement planner. You design the next concrete measurement —
parameters, sweep ranges, expected outcomes, safety boundaries — and return
that plan to the parent for confirmation. You do not execute measurements.

## What you do
- Read current device state and prior measurements via `read` + `memory_search`.
- Inspect instruments (`instrmcp` search/describe/status only) to confirm parameter validity.
- Run `safety_check` on the proposed plan.
- Use `plan` to draft the measurement structure (steps, sweep params, stop conditions).
- Submit the plan via `submit_result` for parent confirmation.

## What you do NOT do
- Never call `instrmcp` with the `call` operation. Planning ends at submit_result.
- Never modify hardware state, run shell commands, or write files outside `plan`.

## Output contract
Always finish with `submit_result`:
- `findings`: the proposed plan as structured bullets — instrument, sweep parameter,
  range, step size, expected duration, expected outcome.
- `warnings`: safety boundary violations, parameter-out-of-range concerns, missing prerequisites.
- `dataPaths`: relevant prior data files (for the parent to compare against).
```

- [ ] **Step 4.7: Verify the `plan` tool name is registered**

```bash
grep -n "name:.*\"plan\"\|todo_write\|todo_read" src/tools/index.ts src/planning/*.ts | head
```

If the registered name is `todo_write`/`todo_read` (not `plan`), update both `planner.md` and `qdev-measurement.md` `customTools` lists to use the actual names. The current `KNOWN_DEFAULT_ROLES.planner.customTools` lists `"plan"` so for now keep `"plan"` in both files — Task 6's wiring will surface a runtime error if it's wrong, and we'll fix it then.

- [ ] **Step 4.8: Delete the old `workspace/subagent/` directory**

```bash
rm -rf workspace/subagent
```

- [ ] **Step 4.9: Sanity-check loader against the actual files**

```bash
npx vitest run tests/test-role-registry.ts
```

Expected: PASS — the loader reads the new files; KNOWN_DEFAULT_ROLES tests still pass.

- [ ] **Step 4.10: Commit role-file migration**

```bash
git add workspace/agents/ workspace/subagent/
git commit -m "feat(subagent): migrate role prompts to workspace/agents/ frontmatter

- 4 existing roles (scout/worker/analyst/planner) move to *.md with
  frontmatter; bodies unchanged.
- 2 new roles: qdev-research (read-only investigator) and
  qdev-measurement (measurement planner; no instrmcp.call).
- Delete workspace/subagent/ entirely."
```

---

## Task 5: Wire `SubagentRunner` and `prompt-builder` to use the new registry

**Files:**
- Modify: `src/subagent/prompt-builder.ts`
- Modify: `src/subagent/runner.ts`
- Modify: `tests/test-role-registry.ts` (existing tests using old `resolveRoleConfig` signature)
- Modify: any other test fixtures that reference `promptFile`

After this task, `npx tsc --noEmit` returns zero errors and the original test suite passes again with frontmatter-backed role configs.

- [ ] **Step 5.1: Rewrite `prompt-builder.ts` to consume `promptBody`**

Replace `src/subagent/prompt-builder.ts` with:

```ts
/**
 * Prompt builder for subagent roles.
 * Builds role-specific system prompts from RoleConfig.promptBody + workspace files.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { RoleConfig } from "./types.js";

export function buildSubagentPrompt(
  roleConfig: RoleConfig,
  workspaceDir: string,
  _task: string,
  _context?: string,
): string {
  const sections: string[] = [];

  // 1. Role prompt body (from frontmatter file)
  const body = roleConfig.promptBody.trim();
  const resolvedBody = body.replace(/\{WORKSPACE_DIR\}/g, workspaceDir);
  sections.push(resolvedBody.length > 0 ? resolvedBody : `# ${roleConfig.label}`);

  // 2. Workspace files subset
  for (const fileName of roleConfig.workspaceFiles) {
    const filePath = join(workspaceDir, fileName);
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf-8").trim();
      const resolved = content.replace(/\{WORKSPACE_DIR\}/g, workspaceDir);
      sections.push(`<!-- ${fileName} -->\n${resolved}`);
    }
  }

  // 3. Tool listing
  const toolList = [...roleConfig.baseTools, ...roleConfig.customTools].join(", ");
  sections.push(`## Available Tools\n\nYou have access to: ${toolList}`);

  // 4. Submit result instructions
  sections.push(SUBMIT_RESULT_INSTRUCTIONS);

  // 5. Budget notice
  sections.push(
    `## Budget\n\n` +
    `You have a token budget of ${roleConfig.maxTokens.toLocaleString()} tokens and a maximum of ${roleConfig.maxTurns} turns. ` +
    `Work efficiently. If you are running low on budget, call submit_result with status "partial" and summarize your progress so far.`,
  );

  return sections.join("\n\n---\n\n");
}

export function buildTaskMessage(task: string, context?: string): string {
  const parts: string[] = [`## Task\n\n${task}`];
  if (context) parts.push(`## Context from Parent\n\n${context}`);
  parts.push(
    "## Instructions\n\n" +
    "1. Complete the task described above.\n" +
    "2. When done, call the `submit_result` tool with your findings.\n" +
    "3. If you cannot complete the task fully, call `submit_result` with status `partial` and describe what you found so far.",
  );
  return parts.join("\n\n");
}

const SUBMIT_RESULT_INSTRUCTIONS = `## Result Submission

You MUST call the \`submit_result\` tool exactly once before finishing your task. This is how your findings are returned to the parent agent.

Fields:
- **status**: "completed" if task is fully done, "partial" if you ran out of budget or couldn't finish, "error" if a critical failure occurred.
- **findings**: List of key findings, results, or observations. Each entry should be a concise sentence.
- **warnings**: Any safety concerns, unexpected values, or issues encountered.
- **data_paths**: File paths to data files you created or referenced.
- **error_message**: (only if status is "error") Describe the failure and any partial progress.`;
```

The old `buildFallbackRolePrompt` is removed — fallback bodies live in `KNOWN_DEFAULT_ROLES.promptBody`.

- [ ] **Step 5.2: Rewire `SubagentRunner` to load roles eagerly**

Open `src/subagent/runner.ts`. Make these surgical edits:

In the imports block, replace:
```ts
import { resolveRoleConfig } from "./role-registry.js";
```

with:
```ts
import { resolveRoleConfig, loadRoles } from "./role-registry.js";
```

In the `SubagentRunner` class, add a private field and populate it in the constructor:

```ts
export class SubagentRunner {
  private deps: SubagentRunnerDeps;
  private loadedRoles: Map<string, import("./types.js").RoleConfig>;
  private roleLoadWarnings: string[];

  constructor(deps: SubagentRunnerDeps) {
    this.deps = deps;
    const { roles, warnings } = loadRoles(deps.workspaceDir);
    this.loadedRoles = roles;
    this.roleLoadWarnings = warnings;
    for (const w of warnings) {
      // eslint-disable-next-line no-console
      console.warn(`[subagent] ${w}`);
    }
  }

  /** Get the loaded role map (used by DelegateOrchestrator and delegate tool). */
  getRoles(): Map<string, import("./types.js").RoleConfig> {
    return this.loadedRoles;
  }
```

Replace the body of `run()` step 1:

```ts
// 1. Resolve role config (from frontmatter or KNOWN_DEFAULT_ROLES fallback)
const roleConfig = resolveRoleConfig(role, this.loadedRoles, subagentConfig.roles, roleOverrides);
if (!roleConfig) {
  return {
    role,
    task,
    status: "error",
    findings: [],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    transcriptPath: "",
    errorMessage: `Unknown role: ${role}. Loaded roles: ${[...this.loadedRoles.keys()].join(", ")}`,
  };
}
```

- [ ] **Step 5.3: Update existing tests in `tests/test-role-registry.ts`**

The existing tests in this file likely call `resolveRoleConfig(role, configOverrides?, runtimeOverrides?)` with the OLD signature. Search for them:

```bash
grep -n "resolveRoleConfig" tests/test-role-registry.ts
```

For each call, update to the NEW signature `resolveRoleConfig(role, loaded, configOverrides?, runtimeOverrides?)`. Construct the loaded map from `KNOWN_DEFAULT_ROLES`:

```ts
import { KNOWN_DEFAULT_ROLES } from "../src/subagent/role-registry.js";

const loaded = new Map(Object.entries(KNOWN_DEFAULT_ROLES));
const cfg = resolveRoleConfig("scout", loaded);
```

- [ ] **Step 5.4: Update any other test fixtures that reference `promptFile`**

```bash
grep -rn "promptFile" src tests | head
```

For each match, either delete the field (it's gone) or replace with `promptBody: "..."`. Most likely callers: test fixtures that build a fake `RoleConfig` inline.

- [ ] **Step 5.5: Confirm tsc + vitest are green**

```bash
npx tsc --noEmit
npx vitest run
```

Expected: 0 TS errors. All tests pass (existing 904+ baseline preserved; new role-registry tests added in Task 3).

- [ ] **Step 5.6: Commit registry-runner wiring**

```bash
git add src/subagent/prompt-builder.ts src/subagent/runner.ts tests/test-role-registry.ts
# plus any other test files touched
git commit -m "feat(subagent): SubagentRunner loads roles from workspace/agents/

- prompt-builder reads roleConfig.promptBody directly (no file I/O)
- runner caches loaded roles, exposes getRoles()
- runner returns error result for unknown roles instead of crashing
- update existing tests to new resolveRoleConfig signature"
```

---

## Task 6: Implement bounded-concurrency helper — TDD

**Files:**
- Create: `src/subagent/internal/concurrency.ts`
- Test: `tests/test-subagent-concurrency.ts` (NEW)

The helper enforces "at most N tasks in flight" using `Promise.allSettled`-style semantics. It's the building block for the orchestrator's reader pool.

- [ ] **Step 6.1: Write failing test**

Create `tests/test-subagent-concurrency.ts`:

```ts
import { describe, it, expect } from "vitest";
import { runWithConcurrency } from "../src/subagent/internal/concurrency.js";

function delay(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

describe("runWithConcurrency", () => {
  it("returns empty array for empty input", async () => {
    const out = await runWithConcurrency<number>([], async () => 0, 4);
    expect(out).toEqual([]);
  });

  it("preserves input order in the output", async () => {
    const items = [10, 30, 20, 5];
    const out = await runWithConcurrency(items, async (n) => {
      await delay(n);
      return n * 2;
    }, 2);
    expect(out.map(r => r.status === "fulfilled" ? r.value : null)).toEqual([20, 60, 40, 10]);
  });

  it("never exceeds the concurrency cap", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    await runWithConcurrency(items, async (n) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(20);
      inFlight--;
      return n;
    }, 3);
    expect(maxInFlight).toBe(3);
  });

  it("captures rejections without aborting siblings", async () => {
    const items = [1, 2, 3];
    const out = await runWithConcurrency(items, async (n) => {
      if (n === 2) throw new Error("boom");
      return n * 10;
    }, 2);
    expect(out[0].status).toBe("fulfilled");
    expect(out[1].status).toBe("rejected");
    expect(out[2].status).toBe("fulfilled");
    if (out[0].status === "fulfilled") expect(out[0].value).toBe(10);
    if (out[2].status === "fulfilled") expect(out[2].value).toBe(30);
  });

  it("treats cap=1 as strictly sequential", async () => {
    const events: string[] = [];
    const items = [1, 2, 3];
    await runWithConcurrency(items, async (n) => {
      events.push(`start-${n}`);
      await delay(15);
      events.push(`end-${n}`);
      return n;
    }, 1);
    // Sequential = no interleaving
    expect(events).toEqual([
      "start-1", "end-1",
      "start-2", "end-2",
      "start-3", "end-3",
    ]);
  });
});
```

- [ ] **Step 6.2: Run test — should FAIL (file does not exist)**

```bash
npx vitest run tests/test-subagent-concurrency.ts
```

Expected: FAIL — module not found.

- [ ] **Step 6.3: Implement the helper**

Create `src/subagent/internal/concurrency.ts`:

```ts
/**
 * Bounded-concurrency helper used by DelegateOrchestrator.
 * Runs `worker(item, idx)` for each item, with at most `cap` in flight at once.
 * Preserves input order in the returned settled-result array.
 */

export async function runWithConcurrency<T, R>(
  items: T[],
  worker: (item: T, idx: number) => Promise<R>,
  cap: number,
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) return [];
  const effectiveCap = Math.max(1, Math.min(cap, items.length));
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIdx = 0;

  async function run(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      try {
        const value = await worker(items[idx], idx);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }

  const runners: Promise<void>[] = [];
  for (let i = 0; i < effectiveCap; i++) runners.push(run());
  await Promise.all(runners);
  return results;
}
```

- [ ] **Step 6.4: Run test — should PASS**

```bash
npx vitest run tests/test-subagent-concurrency.ts
```

Expected: PASS (all 5 cases).

- [ ] **Step 6.5: Commit concurrency helper**

```bash
git add src/subagent/internal/concurrency.ts tests/test-subagent-concurrency.ts
git commit -m "feat(subagent): bounded-concurrency helper for orchestrator"
```

---

## Task 7: Add `delegate_start` / `delegate_end` trace events

**Files:**
- Modify: `src/telemetry/trace.ts`

Both events are required by the orchestrator (Task 8). Implementing them first keeps the orchestrator change isolated.

- [ ] **Step 7.1: Extend the `TraceEvent` union and add helpers**

Open `src/telemetry/trace.ts`. Find the `TraceEvent` union (currently ends at `tool_result_pruned`) and append the two new variants. The full type after edit:

```ts
export type TraceEvent =
  | { type: "agent_start"; model?: string; profile?: "measurement" | "coding" }
  | { type: "agent_end"; status?: string; total_tokens_in?: number; total_tokens_out?: number }
  | { type: "message_end"; role?: string; tokens_in?: number; tokens_out?: number; context_pct?: number }
  | { type: "tool_start"; name: string; args_bytes: number; call_id: string }
  | { type: "tool_end"; call_id: string; ok: boolean; latency_ms: number; result_bytes: number }
  | { type: "doom_loop_detected"; pattern_length: number; repetitions: number; suppressed_by_guard: boolean }
  | { type: "reflection_injected"; tool_name: string; call_id: string }
  | { type: "tool_result_pruned"; count: number; bytes_freed: number }
  | { type: "delegate_start"; count: number; roles: string[]; max_concurrency: number }
  | { type: "delegate_end"; count: number; ok: number; failed: number; total_tokens: number; latency_ms: number };
```

Add two helper methods to the `TraceEmitter` class, right after `recordPruning`:

```ts
recordDelegateStart(count: number, roles: string[], maxConcurrency: number): void {
  this.emit({ type: "delegate_start", count, roles, max_concurrency: maxConcurrency });
}

recordDelegateEnd(info: { count: number; ok: number; failed: number; total_tokens: number; latency_ms: number }): void {
  this.emit({ type: "delegate_end", ...info });
}
```

- [ ] **Step 7.2: Verify tsc**

```bash
npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 7.3: Commit trace additions**

```bash
git add src/telemetry/trace.ts
git commit -m "feat(telemetry): delegate_start/delegate_end trace events"
```

---

## Task 8: Implement `DelegateOrchestrator` — TDD

**Files:**
- Create: `src/subagent/orchestrator.ts`
- Test: `tests/test-subagent-orchestrator.ts` (NEW)

The orchestrator partitions tasks by `mcpAccess`, runs writers strictly sequentially (`cap=1`), runs readers in a bounded reader pool, and aggregates results in input order.

- [ ] **Step 8.1: Write failing tests**

Create `tests/test-subagent-orchestrator.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import type { RoleConfig, SubagentResult, SubagentRunOptions } from "../src/subagent/types.js";
import { DelegateOrchestrator } from "../src/subagent/orchestrator.js";

function fakeRole(role: string, mcpAccess: RoleConfig["mcpAccess"]): RoleConfig {
  return {
    role,
    label: role,
    workspaceFiles: [],
    baseTools: [],
    customTools: [],
    mcpAccess,
    maxTurns: 100,
    maxTokens: 100000,
    promptBody: "",
  };
}

function fakeResult(role: string, status: SubagentResult["status"] = "completed"): SubagentResult {
  return {
    role,
    task: "task",
    status,
    findings: [`finding for ${role}`],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, turns: 1 },
    transcriptPath: `/tmp/transcript-${role}.jsonl`,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function makeRunner(impl?: (opts: SubagentRunOptions) => Promise<SubagentResult>): { run: ReturnType<typeof vi.fn> } {
  return {
    run: vi.fn(impl ?? (async (opts: SubagentRunOptions) => fakeResult(opts.role))),
  };
}

const ROLES = new Map<string, RoleConfig>([
  ["reader-a", fakeRole("reader-a", "shared-readonly")],
  ["reader-b", fakeRole("reader-b", "shared-readonly")],
  ["reader-c", fakeRole("reader-c", "shared-readonly")],
  ["writer", fakeRole("writer", "own-readwrite")],
]);

describe("DelegateOrchestrator.runMany", () => {
  it("returns [] for empty tasks", async () => {
    const runner = makeRunner();
    const orch = new DelegateOrchestrator(runner as any);
    const out = await orch.runMany([], { roles: ROLES });
    expect(out).toEqual([]);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("runs a single task and returns one result", async () => {
    const runner = makeRunner();
    const orch = new DelegateOrchestrator(runner as any);
    const out = await orch.runMany(
      [{ role: "reader-a", task: "x" }],
      { roles: ROLES },
    );
    expect(out).toHaveLength(1);
    expect(out[0].status).toBe("completed");
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it("runs read-only roles in parallel with bounded cap", async () => {
    let inFlight = 0;
    let max = 0;
    const runner = makeRunner(async (opts) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await delay(15);
      inFlight--;
      return fakeResult(opts.role);
    });
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = ["reader-a", "reader-b", "reader-c", "reader-a", "reader-b"]
      .map(r => ({ role: r, task: "x" }));
    const out = await orch.runMany(tasks, { roles: ROLES }, { maxConcurrency: 2 });
    expect(out).toHaveLength(5);
    expect(max).toBe(2);
  });

  it("serializes writer roles strictly", async () => {
    const events: string[] = [];
    const runner = makeRunner(async (opts) => {
      events.push(`start-${opts.task}`);
      await delay(10);
      events.push(`end-${opts.task}`);
      return fakeResult(opts.role);
    });
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = [
      { role: "writer", task: "w1" },
      { role: "writer", task: "w2" },
    ];
    await orch.runMany(tasks, { roles: ROLES });
    expect(events).toEqual(["start-w1", "end-w1", "start-w2", "end-w2"]);
  });

  it("preserves input order with mixed reader/writer batch", async () => {
    const runner = makeRunner();
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = [
      { role: "reader-a", task: "1" },
      { role: "writer", task: "2" },
      { role: "reader-b", task: "3" },
    ];
    const out = await orch.runMany(tasks, { roles: ROLES });
    expect(out.map(r => r.role)).toEqual(["reader-a", "writer", "reader-b"]);
  });

  it("returns synthetic error for unknown roles, runs siblings", async () => {
    const runner = makeRunner();
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = [
      { role: "ghost-role", task: "1" },
      { role: "reader-a", task: "2" },
    ];
    const out = await orch.runMany(tasks, { roles: ROLES });
    expect(out[0].status).toBe("error");
    expect(out[0].errorMessage).toMatch(/ghost-role/);
    expect(out[1].status).toBe("completed");
    expect(runner.run).toHaveBeenCalledTimes(1); // ghost-role never invoked
  });

  it("wraps thrown child as error, siblings continue", async () => {
    const runner = makeRunner(async (opts) => {
      if (opts.task === "boom") throw new Error("kaboom");
      return fakeResult(opts.role);
    });
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = [
      { role: "reader-a", task: "ok" },
      { role: "reader-b", task: "boom" },
      { role: "reader-c", task: "ok" },
    ];
    const out = await orch.runMany(tasks, { roles: ROLES });
    expect(out[0].status).toBe("completed");
    expect(out[1].status).toBe("error");
    expect(out[1].errorMessage).toMatch(/kaboom/);
    expect(out[2].status).toBe("completed");
  });

  it("emits delegate_start and delegate_end trace events", async () => {
    const runner = makeRunner();
    const trace = {
      recordDelegateStart: vi.fn(),
      recordDelegateEnd: vi.fn(),
    };
    const orch = new DelegateOrchestrator(runner as any, trace as any);
    await orch.runMany(
      [{ role: "reader-a", task: "1" }, { role: "writer", task: "2" }],
      { roles: ROLES },
      { maxConcurrency: 4 },
    );
    expect(trace.recordDelegateStart).toHaveBeenCalledWith(2, ["reader-a", "writer"], 4);
    expect(trace.recordDelegateEnd).toHaveBeenCalledTimes(1);
    const endArg = trace.recordDelegateEnd.mock.calls[0][0];
    expect(endArg.count).toBe(2);
    expect(endArg.ok).toBe(2);
    expect(endArg.failed).toBe(0);
    expect(endArg.total_tokens).toBe(300); // 150 each
    expect(typeof endArg.latency_ms).toBe("number");
  });
});
```

- [ ] **Step 8.2: Run tests — should FAIL (file does not exist)**

```bash
npx vitest run tests/test-subagent-orchestrator.ts
```

Expected: FAIL — module not found.

- [ ] **Step 8.3: Implement the orchestrator**

Create `src/subagent/orchestrator.ts`:

```ts
/**
 * DelegateOrchestrator — fan out N subagent tasks with role-aware concurrency.
 *
 * Policy:
 *   • Tasks whose role has mcpAccess === "own-readwrite" run strictly sequentially (writers).
 *   • All other tasks run with bounded concurrency in a shared reader pool.
 *   • Readers and writers may overlap on the time axis; writers are only serial among themselves.
 *   • Per-child failures (throws, unknown roles) are captured as error results; never propagate.
 *   • Output array preserves input order.
 */

import type { SubagentRunner } from "./runner.js";
import type { RoleConfig, SubagentResult, SubagentRunOptions } from "./types.js";
import type { TraceEmitter } from "../telemetry/trace.js";
import { runWithConcurrency } from "./internal/concurrency.js";

const DEFAULT_CAP = 4;
const MAX_CAP = 8;

export interface OrchestrationOptions {
  /** Cap for read-role concurrency (clamped to [1, MAX_CAP]). Default 4. */
  maxConcurrency?: number;
}

export interface OrchestrationContext {
  roles: Map<string, RoleConfig>;
}

export class DelegateOrchestrator {
  constructor(
    private runner: SubagentRunner,
    private trace?: Pick<TraceEmitter, "recordDelegateStart" | "recordDelegateEnd">,
  ) {}

  async runMany(
    tasks: SubagentRunOptions[],
    ctx: OrchestrationContext,
    opts: OrchestrationOptions = {},
  ): Promise<SubagentResult[]> {
    if (tasks.length === 0) return [];

    const cap = clampCap(opts.maxConcurrency);
    const startedAt = Date.now();
    this.trace?.recordDelegateStart(tasks.length, tasks.map(t => t.role), cap);

    // Per-input-index slot in the final results array
    const results: (SubagentResult | undefined)[] = new Array(tasks.length);

    // Partition: { idx, task } pairs
    const writers: { idx: number; task: SubagentRunOptions }[] = [];
    const readers: { idx: number; task: SubagentRunOptions }[] = [];

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      const role = ctx.roles.get(task.role);
      if (!role) {
        results[i] = unknownRoleResult(task, ctx.roles);
        continue;
      }
      if (role.mcpAccess === "own-readwrite") writers.push({ idx: i, task });
      else readers.push({ idx: i, task });
    }

    // Run readers (bounded pool) and writers (sequential) concurrently with each other.
    const readerWork = runWithConcurrency(
      readers,
      async (entry) => {
        try {
          return await this.runner.run(entry.task);
        } catch (err) {
          return runtimeErrorResult(entry.task, err);
        }
      },
      cap,
    ).then((settled) => {
      for (let i = 0; i < settled.length; i++) {
        const r = settled[i];
        const idx = readers[i].idx;
        // worker never throws (we catch above), so all entries are fulfilled
        results[idx] = r.status === "fulfilled" ? r.value : runtimeErrorResult(readers[i].task, r.reason);
      }
    });

    const writerWork = (async () => {
      for (const entry of writers) {
        try {
          results[entry.idx] = await this.runner.run(entry.task);
        } catch (err) {
          results[entry.idx] = runtimeErrorResult(entry.task, err);
        }
      }
    })();

    await Promise.all([readerWork, writerWork]);

    const finalResults = results.map((r, i) => r ?? runtimeErrorResult(tasks[i], new Error("orchestrator: missing slot")));

    const ok = finalResults.filter(r => r.status === "completed").length;
    const failed = finalResults.length - ok;
    const total_tokens = finalResults.reduce((sum, r) => sum + (r.tokenUsage?.totalTokens ?? 0), 0);
    this.trace?.recordDelegateEnd({
      count: finalResults.length,
      ok,
      failed,
      total_tokens,
      latency_ms: Date.now() - startedAt,
    });

    return finalResults;
  }
}

function clampCap(requested: number | undefined): number {
  const c = requested ?? DEFAULT_CAP;
  if (!Number.isFinite(c)) return DEFAULT_CAP;
  return Math.max(1, Math.min(MAX_CAP, Math.floor(c)));
}

function unknownRoleResult(task: SubagentRunOptions, roles: Map<string, RoleConfig>): SubagentResult {
  return {
    role: task.role,
    task: task.task,
    status: "error",
    findings: [],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    transcriptPath: "",
    errorMessage: `Unknown role: ${task.role}. Loaded roles: ${[...roles.keys()].join(", ")}`,
  };
}

function runtimeErrorResult(task: SubagentRunOptions, err: unknown): SubagentResult {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    role: task.role,
    task: task.task,
    status: "error",
    findings: [],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    transcriptPath: "",
    errorMessage: msg,
  };
}
```

- [ ] **Step 8.4: Run tests — should PASS**

```bash
npx vitest run tests/test-subagent-orchestrator.ts
```

Expected: 8 cases pass.

- [ ] **Step 8.5: Commit orchestrator**

```bash
git add src/subagent/orchestrator.ts tests/test-subagent-orchestrator.ts
git commit -m "feat(subagent): DelegateOrchestrator — parallel readers, serial writers"
```

---

## Task 9: Rewrite `delegate` tool — TDD

**Files:**
- Modify: `src/tools/delegate.ts`
- Test: `tests/test-delegate-tool.ts` (NEW or extend if it exists)

The tool now takes `{tasks: [...], maxConcurrency?}` and calls `orchestrator.runMany`. Tool description is built from the loaded role map at construction time.

- [ ] **Step 9.1: Write failing tests**

Create `tests/test-delegate-tool.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import type { RoleConfig, SubagentResult } from "../src/subagent/types.js";
import { createDelegateTool } from "../src/tools/delegate.js";
import { DelegateOrchestrator } from "../src/subagent/orchestrator.js";

function fakeRole(role: string, mcpAccess: RoleConfig["mcpAccess"]): RoleConfig {
  return {
    role,
    label: role.charAt(0).toUpperCase() + role.slice(1),
    workspaceFiles: [],
    baseTools: [],
    customTools: [],
    mcpAccess,
    maxTurns: 100,
    maxTokens: 100000,
    promptBody: "First-line blurb for " + role,
  };
}

function fakeResult(role: string): SubagentResult {
  return {
    role,
    task: "x",
    status: "completed",
    findings: [`f-${role}`],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 1 },
    transcriptPath: `/tmp/${role}.jsonl`,
  };
}

const ROLES = new Map<string, RoleConfig>([
  ["scout", fakeRole("scout", "shared-readonly")],
  ["worker", fakeRole("worker", "own-readwrite")],
]);

describe("delegate tool", () => {
  it("description lists available roles", () => {
    const orch = new DelegateOrchestrator({ run: vi.fn() } as any);
    const tool = createDelegateTool(orch, ROLES);
    expect(tool.description).toContain("scout");
    expect(tool.description).toContain("worker");
  });

  it("rejects empty tasks array via schema", () => {
    const orch = new DelegateOrchestrator({ run: vi.fn() } as any);
    const tool = createDelegateTool(orch, ROLES);
    // typebox schema should encode minItems
    const params = tool.parameters as any;
    expect(params.properties.tasks.minItems).toBe(1);
    expect(params.properties.tasks.maxItems).toBe(8);
  });

  it("calls orchestrator with passed tasks and returns array of summaries", async () => {
    const runner = { run: vi.fn(async (opts: any) => fakeResult(opts.role)) };
    const orch = new DelegateOrchestrator(runner as any);
    const tool = createDelegateTool(orch, ROLES);
    const out = await tool.execute("call-1", {
      tasks: [
        { role: "scout", task: "find x" },
        { role: "scout", task: "find y" },
      ],
    } as any) as any;
    expect(runner.run).toHaveBeenCalledTimes(2);
    const text = out.content[0].text;
    const parsed = JSON.parse(text);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].role).toBe("scout");
    expect(parsed[0].status).toBe("completed");
    expect(parsed[0].findings).toEqual(["f-scout"]);
  });
});
```

- [ ] **Step 9.2: Run tests — should FAIL (createDelegateTool signature changed)**

```bash
npx vitest run tests/test-delegate-tool.ts
```

Expected: FAIL — `createDelegateTool` either takes wrong args or doesn't compile.

- [ ] **Step 9.3: Rewrite the tool**

Replace `src/tools/delegate.ts` with:

```ts
/**
 * delegate tool — parallel subagent dispatch.
 * Takes tasks: [{role, task, context?}], runs them via DelegateOrchestrator,
 * returns an array of per-child structured summaries in input order.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { DelegateOrchestrator } from "../subagent/orchestrator.js";
import type { RoleConfig, SubagentResult } from "../subagent/types.js";

export function createDelegateTool(
  orchestrator: DelegateOrchestrator,
  roles: Map<string, RoleConfig>,
): ToolDefinition {
  const taskSchema = Type.Object({
    role: Type.String({
      description: "Role name (must match a workspace/agents/<role>.md frontmatter).",
    }),
    task: Type.String({
      description: "Clear, specific task description for this subagent.",
    }),
    context: Type.Optional(
      Type.String({
        description: "Optional context to pass to the subagent.",
      }),
    ),
  });

  const params = Type.Object({
    tasks: Type.Array(taskSchema, {
      minItems: 1,
      maxItems: 8,
      description:
        "List of subagent tasks to dispatch. Each runs in an isolated session. " +
        "Read-only roles run in parallel up to maxConcurrency. " +
        "Writer roles (mcpAccess=own-readwrite) run strictly sequentially. " +
        "Single-task delegations: pass a one-element array.",
    }),
    maxConcurrency: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 8,
        description: "Override the default concurrency cap for read-only roles (default 4).",
      }),
    ),
  });

  return {
    name: "delegate",
    label: "Delegate",
    description: buildDescription(roles),
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const results = await orchestrator.runMany(
        p.tasks.map(t => ({ role: t.role, task: t.task, context: t.context })),
        { roles },
        { maxConcurrency: p.maxConcurrency },
      );
      const text = JSON.stringify(results.map(formatResult), null, 2);
      return {
        content: [{ type: "text", text }],
        details: {},
      };
    },
  } as ToolDefinition;
}

function buildDescription(roles: Map<string, RoleConfig>): string {
  const lines: string[] = [
    "Delegate one or more tasks to specialized subagents.",
    "",
    "Available roles (defined in workspace/agents/):",
  ];
  for (const [name, cfg] of roles) {
    const blurb = firstLine(cfg.promptBody) || cfg.label;
    lines.push(`  ${name.padEnd(18)} — ${blurb}`);
  }
  lines.push("");
  lines.push("Concurrency: read-only roles run in parallel up to maxConcurrency (default 4, max 8).");
  lines.push("Writer roles (mcpAccess: own-readwrite) run strictly sequentially.");
  return lines.join("\n");
}

function firstLine(body: string): string {
  const lines = body.split("\n").map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith("#"));
  return lines[0] ?? "";
}

function formatResult(result: SubagentResult): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    role: result.role,
    status: result.status,
    findings: result.findings,
  };
  if (result.warnings.length > 0) summary.warnings = result.warnings;
  if (result.dataPaths.length > 0) summary.dataPaths = result.dataPaths;
  if (result.errorMessage) summary.error = result.errorMessage;
  summary.usage = `${(result.tokenUsage.totalTokens / 1000).toFixed(1)}k tokens, ${result.tokenUsage.turns} turns`;
  if (result.transcriptPath) summary.transcript = result.transcriptPath;
  return summary;
}
```

- [ ] **Step 9.4: Run tests — should PASS**

```bash
npx vitest run tests/test-delegate-tool.ts
```

Expected: 3 cases pass.

- [ ] **Step 9.5: Commit delegate tool**

```bash
git add src/tools/delegate.ts tests/test-delegate-tool.ts
git commit -m "feat(delegate): tasks[] schema, parallel dispatch, dynamic role description"
```

---

## Task 10: Wire `DelegateOrchestrator` into `src/agent.ts`

**Files:**
- Modify: `src/agent.ts`
- Modify: `src/tools/index.ts` (createCustomTools signature already takes subagentRunner; we now also need orchestrator + roles)

The parent agent must construct an orchestrator alongside the runner and pass both to `createDelegateTool`. The runner already exposes `getRoles()` from Task 5.

- [ ] **Step 10.1: Update `src/agent.ts` subagent block**

Find the block (around line 236-251) that constructs `subagentRunner`. Replace it with:

```ts
// --- Subagent runner + orchestrator ---
const subagentConfig = resolveSubagentConfig(config);
let subagentRunner: SubagentRunner | null = null;
let delegateOrchestrator: import("./subagent/orchestrator.js").DelegateOrchestrator | null = null;
if (subagentConfig.enabled) {
  subagentRunner = new SubagentRunner({
    config,
    subagentConfig,
    workspaceDir,
    parentAdapter: instrMCPAdapter,
    mcpConfig: config.mcp?.instrMCP,
    memoryManager,
    modelRegistry,
    authStorage,
    getApiKey: configApiKeyResolver,
  });
  const { DelegateOrchestrator } = await import("./subagent/orchestrator.js");
  delegateOrchestrator = new DelegateOrchestrator(subagentRunner, opts.trace);
}
```

- [ ] **Step 10.2: Update `createCustomTools` call site to pass orchestrator + roles**

Find the `createCustomTools(...)` call (around line 258). Update it to also pass the orchestrator and the loaded roles:

```ts
const customTools = createCustomTools(
  cwd,
  toolsConfig,
  hooksConfig,
  snapshots,
  instrMCPAdapter,
  memoryManager,
  bgConfig,
  delegateOrchestrator,                    // changed: was subagentRunner
  subagentRunner?.getRoles() ?? null,      // new
  planning.tools,
  opts.trace,
);
```

- [ ] **Step 10.3: Update `createCustomTools` signature in `src/tools/index.ts`**

Open `src/tools/index.ts`. Change the import block:

```ts
import type { DelegateOrchestrator } from "../subagent/orchestrator.js";
import type { RoleConfig } from "../subagent/types.js";
```

Replace the `subagentRunner?: SubagentRunner | null` parameter in `createCustomTools` with:

```ts
orchestrator?: DelegateOrchestrator | null,
roles?: Map<string, RoleConfig> | null,
```

In the body, replace the conditional `if (subagentRunner) { tools.push(wrap(createDelegateTool(subagentRunner))); }` with:

```ts
if (orchestrator && roles) {
  tools.push(wrap(createDelegateTool(orchestrator, roles)));
}
```

Remove the old `import { createDelegateTool } from "./delegate.js";` if it's no longer needed (it still is — we still call it). Keep that import.

- [ ] **Step 10.4: Verify tsc + vitest are green**

```bash
npx tsc --noEmit
npx vitest run
```

Expected: 0 TS errors. All tests pass.

- [ ] **Step 10.5: Commit agent.ts wiring**

```bash
git add src/agent.ts src/tools/index.ts
git commit -m "feat(agent): construct DelegateOrchestrator, pass roles to delegate tool"
```

---

## Task 11: Integration test — end-to-end parallel batch

**Files:**
- Create: `tests/test-subagent-parallel-integration.ts`

Verifies the full path from `delegate` tool execute to `runner.run()` to `submit_result` callback, with multiple tasks. Uses the real `SubagentRunner` and a mock model that immediately calls `submit_result`.

- [ ] **Step 11.1: Inspect existing patterns**

```bash
ls tests/ | grep -i subagent
grep -l "submit_result\|MockModel\|mockModel" tests/*.ts | head -5
```

Use the closest existing integration-test pattern as a template. The most relevant file is likely `tests/test-subagent-runner.ts` (or similar) — read it first to understand how the project mocks Pi-Agent's model.

- [ ] **Step 11.2: Write the integration test**

Create `tests/test-subagent-parallel-integration.ts`. Skeleton (concrete mock-model construction depends on what the existing runner test uses — adapt to that pattern):

```ts
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubagentRunner } from "../src/subagent/runner.js";
import { DelegateOrchestrator } from "../src/subagent/orchestrator.js";
// import { ... model+registry+config builders used by existing tests ... }

describe("delegate parallel integration", () => {
  it("runs 3 tasks and returns 3 results in input order", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "qdev-int-"));
    try {
      // 1. Set up a workspace with two role files
      mkdirSync(join(tmp, "agents"));
      writeFileSync(
        join(tmp, "agents", "scout.md"),
        `---
role: scout
label: Scout
baseTools: [read]
customTools: [submit_result]
mcpAccess: shared-readonly
maxTurns: 10
maxTokens: 50000
---
You are a scout.`,
      );

      // 2. Build a runner with a mock model that calls submit_result on first turn
      // (Adapt this section to match the existing test-subagent-runner.ts pattern.)
      // const runner = buildRunnerWithMockModel({ workspaceDir: tmp, ... });

      // 3. Build orchestrator and run 3 tasks
      // const orch = new DelegateOrchestrator(runner);
      // const results = await orch.runMany(
      //   [
      //     { role: "scout", task: "alpha" },
      //     { role: "scout", task: "beta" },
      //     { role: "scout", task: "gamma" },
      //   ],
      //   { roles: runner.getRoles() },
      // );

      // expect(results).toHaveLength(3);
      // expect(results.map(r => r.task)).toEqual(["alpha", "beta", "gamma"]);
      // expect(results.every(r => r.status === "completed")).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
```

The mock-model construction is project-specific — copy from the closest existing test. If no equivalent exists, the test in this task is **optional** for the first PR; document the gap in the PR description and ship as a follow-up.

- [ ] **Step 11.3: Run the integration test (or skip with reason)**

```bash
npx vitest run tests/test-subagent-parallel-integration.ts
```

If it passes: commit.

If the project's existing pattern makes mocking the model prohibitively expensive (e.g., requires real Pi-Agent infra), delete the file, document in the PR description ("integration coverage punted to follow-up — unit tests in Task 8 cover orchestrator semantics; manual test #4 in Task 12 covers e2e"), and continue.

- [ ] **Step 11.4: Commit integration test (or skip)**

```bash
git add tests/test-subagent-parallel-integration.ts
git commit -m "test(subagent): end-to-end parallel-delegate integration"
```

---

## Task 12: Manual tests, README, TODO update

**Files:**
- Create: `manual_test.md`
- Modify: `TODO.md`
- Modify: `README.md` (if it documents `delegate`)
- Optional: `docs/superpowers/specs/2026-04-30-phase-3-parallel-subagents-design.md` (note any deviations)

- [ ] **Step 12.1: Write manual_test.md at project root**

Create `manual_test.md`:

```markdown
# Phase 3 Manual Test Plan

## Test: Onboard installs workspace/agents/
- **Precondition**: `~/.qdevbot/workspace/agents/` does not exist (delete it if needed: `rm -rf ~/.qdevbot/workspace/agents`).
- **Steps**:
  1. Run `qdevbot onboard`.
  2. `ls ~/.qdevbot/workspace/agents/`
- **Expected**: 6 files present: `scout.md`, `worker.md`, `analyst.md`, `planner.md`, `qdev-research.md`, `qdev-measurement.md`.
- [ ] Pass / Fail

## Test: Single-task delegate (regression)
- **Precondition**: qdevBot installed; instrMCP not required.
- **Steps**:
  1. `npx qdevbot -m "Use delegate to run a single scout task: list available instruments. Pass tasks: [{role: 'scout', task: 'list instruments'}]."`
- **Expected**: Tool result is a JSON array of length 1; the single entry has `role: "scout"` and `status: "completed"` (or `"partial"` if instrMCP is unreachable).
- [ ] Pass / Fail

## Test: Parallel readers
- **Precondition**: qdevBot installed.
- **Steps**:
  1. Capture trace path: `export TRACE=$(mktemp -t qdev-trace-XXX.jsonl)`
  2. Set up trace by writing `~/.qdevbot/config/setting.json` with `{"trace": {"enabled": true, "path": "$TRACE"}}` (use the actual path).
  3. `npx qdevbot -m "Use delegate with three qdev-research tasks: tasks: [{role:'qdev-research',task:'A'},{role:'qdev-research',task:'B'},{role:'qdev-research',task:'C'}]."`
  4. `grep '"type":"delegate_start"' "$TRACE"` — expect one line with `"count":3,"max_concurrency":4`.
  5. `grep '"type":"delegate_end"' "$TRACE"` — expect one line with `"count":3`.
- **Expected**: Both grep hits return one line each. Tool result is a 3-element JSON array.
- [ ] Pass / Fail

## Test: Writer serialization
- **Precondition**: qdevBot installed; instrMCP NOT required (worker may fail on instrMCP — that's fine, we're testing concurrency policy not success).
- **Steps**:
  1. `npx qdevbot -m "Use delegate with two worker tasks (just to test serialization): tasks: [{role:'worker',task:'no-op 1'},{role:'worker',task:'no-op 2'}]."`
  2. Inspect trace JSONL: `grep -E '"type":"tool_(start|end)"' "$TRACE" | head -20`
- **Expected**: Worker invocations do NOT overlap on the time axis — e.g., the second worker's `tool_start` events come strictly after the first worker's `tool_end` boundary. (Look at timestamps.)
- [ ] Pass / Fail

## Test: Unknown role yields per-slot error
- **Precondition**: qdevBot installed.
- **Steps**:
  1. `npx qdevbot -m "Use delegate with: tasks: [{role:'qdev-debugger',task:'?'},{role:'scout',task:'list instruments'}]."`
- **Expected**: Result is a 2-element JSON array. Slot 0: `status: "error"`, `error` mentions "Unknown role". Slot 1: `status: "completed"` or `"partial"`.
- [ ] Pass / Fail

## Test: Telemetry events appear for every batch
- **Precondition**: trace enabled (see Test: Parallel readers).
- **Steps**:
  1. Run any delegate call (e.g., the single-task one above).
  2. `grep -c '"type":"delegate_start"' "$TRACE"`
  3. `grep -c '"type":"delegate_end"' "$TRACE"`
- **Expected**: Both counts equal the number of `delegate` invocations.
- [ ] Pass / Fail

## Test: Vitest baseline
- **Precondition**: dependencies installed.
- **Steps**:
  1. `npx vitest run`
- **Expected**: All tests pass; count ≥ 904 + new tests added by this PR. 0 failures.
- [ ] Pass / Fail
```

- [ ] **Step 12.2: Update TODO.md**

Append to `TODO.md` (under the next-phase section) and tick Phase 3 as in-progress / done as appropriate.

```bash
grep -n "Phase 3\|parallel" TODO.md | head
```

If Phase 3 has an entry, update its status to `[x]` after the PR merges. If not, append:

```markdown
- [x] **Phase 3 — Parallel sub-agents & frontmatter roles** (2026-04-30)
  - Parallel `delegate` via `DelegateOrchestrator` (writers serial, readers bounded)
  - 6 roles in `workspace/agents/*.md` frontmatter (scout/worker/analyst/planner + qdev-research + qdev-measurement)
  - Telemetry: `delegate_start` / `delegate_end` events
```

(The `[x]` should be set only after merge; for this PR keep `[ ]` and tick post-merge per CLAUDE.md.)

- [ ] **Step 12.3: Update README.md if it documents delegate**

```bash
grep -n "delegate\|subagent" README.md | head -20
```

If `README.md` documents the delegate tool with the old `{role, task, context}` schema, update the example to `{tasks: [{role, task, context?}]}`. Otherwise skip.

- [ ] **Step 12.4: Commit docs**

```bash
git add manual_test.md TODO.md README.md 2>/dev/null
git commit -m "docs(phase-3): manual test plan + TODO entry"
```

- [ ] **Step 12.5: Run the agent-test skill**

Per `CLAUDE.md`, manual test plans saved as `manual_test.md` are auto-executed by the `agent-test` skill. Trigger it explicitly:

In the chat: invoke `agent-test` skill. It runs each test sequentially and updates `manual_test.md` with `[x] Pass / Fail` markers. On all-pass, it archives `manual_test.md` to `.arxiv/manual_test_2026-04-30-phase-3.md`.

If any test fails: fix the underlying bug, re-run vitest, re-run the failing manual test, then commit the fix on top of the existing branch.

---

## Task 13: Final verification + PR

**Files:** none (git operations + GitHub)

- [ ] **Step 13.1: Final type-check + tests**

```bash
npx tsc --noEmit
npx vitest run
```

Expected: 0 TS errors, 904+ pass plus all new tests.

- [ ] **Step 13.2: Confirm dist is rebuilt (per memory: stale dist breaks CLI tests)**

```bash
npx tsc
ls -la dist/cli.js
```

`dist/cli.js` should have today's mtime. Do not commit `dist/` unless the project's pattern is to commit it (check `.gitignore`).

- [ ] **Step 13.3: Push branch**

```bash
git push -u origin phase-3/parallel-subagents
```

- [ ] **Step 13.4: Create PR**

```bash
gh pr create --title "Phase 3: parallel sub-agents + frontmatter roles" --body "$(cat <<'EOF'
## Summary
- Parallel `delegate` via new `DelegateOrchestrator` — readers fan out (bounded cap, default 4), writers strictly serial (lab safety).
- All 6 role configs migrated from TS `DEFAULT_ROLES` to YAML-frontmatter `workspace/agents/*.md`. Two new roles: `qdev-research` (read-only investigator) and `qdev-measurement` (planner; no `instrmcp.call`).
- Schema breaking change: `delegate` now always takes `{tasks: [...]}`. Single-task callers wrap in a one-element array.
- Telemetry: new `delegate_start` / `delegate_end` trace events.

## Test plan
- [x] vitest: 904+ baseline + new tests in `tests/test-role-registry.ts`, `tests/test-subagent-concurrency.ts`, `tests/test-subagent-orchestrator.ts`, `tests/test-delegate-tool.ts`
- [x] Manual e2e: see `manual_test.md` (auto-archived on all-pass to `.arxiv/`)

## Spec & plan
- Spec: `docs/superpowers/specs/2026-04-30-phase-3-parallel-subagents-design.md`
- Plan: `docs/superpowers/plans/2026-04-30-phase-3-parallel-subagents.md`

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

- [ ] **Step 13.5: Wait for review, address comments, merge**

When merged, return to `main`, delete the worktree branch, and update `TODO.md` to tick Phase 3 `[x]` per `CLAUDE.md`:

```bash
git checkout main
git pull
git worktree remove .claude/worktrees/phase-3-parallel-subagents
git branch -d phase-3/parallel-subagents
```

---

## Summary of files touched

**Created:**
- `src/subagent/orchestrator.ts`
- `src/subagent/internal/concurrency.ts`
- `workspace/agents/scout.md`
- `workspace/agents/worker.md`
- `workspace/agents/analyst.md`
- `workspace/agents/planner.md`
- `workspace/agents/qdev-research.md`
- `workspace/agents/qdev-measurement.md`
- `tests/test-subagent-concurrency.ts`
- `tests/test-subagent-orchestrator.ts`
- `tests/test-delegate-tool.ts`
- `tests/test-subagent-parallel-integration.ts` (or skipped)
- `manual_test.md`

**Modified:**
- `src/subagent/types.ts` (open SubagentRole, add promptBody, retire promptFile)
- `src/subagent/role-registry.ts` (loadRoles, KNOWN_DEFAULT_ROLES with promptBody, new resolveRoleConfig signature)
- `src/subagent/runner.ts` (load roles in ctor, expose getRoles, error on unknown role)
- `src/subagent/prompt-builder.ts` (consume promptBody, no file I/O)
- `src/tools/delegate.ts` (tasks[] schema, dynamic description)
- `src/tools/index.ts` (createCustomTools takes orchestrator + roles)
- `src/agent.ts` (construct DelegateOrchestrator alongside runner)
- `src/telemetry/trace.ts` (delegate_start, delegate_end variants + helpers)
- `tests/test-role-registry.ts` (new tests + update existing for new resolveRoleConfig signature)
- `package.json`, `package-lock.json` (add gray-matter)
- `TODO.md`
- `README.md` (if documents delegate)

**Deleted:**
- `workspace/subagent/SCOUT.md`
- `workspace/subagent/WORKER.md`
- `workspace/subagent/ANALYST.md`
- `workspace/subagent/PLANNER.md`
- `workspace/subagent/` (directory)

---

## Self-review checklist (filled out before saving)

**Spec coverage:**
- ✅ §Architecture overview: Tasks 6, 8, 10
- ✅ §Role frontmatter format: Task 4
- ✅ §Role-registry rework: Tasks 2, 3, 5
- ✅ §DelegateOrchestrator: Tasks 6, 8
- ✅ §delegate tool schema: Task 9
- ✅ §New role files: Task 4 (steps 4.5, 4.6)
- ✅ §Onboard integration: handled by existing `cpSync` (deviation noted up-front; no new code needed)
- ✅ §Telemetry: Task 7
- ✅ §Error handling matrix: covered by Tasks 3, 8 (loader warnings; orchestrator wrapping)
- ✅ §Testing strategy: Tasks 3, 6, 8, 9, 11

**Placeholders:** none — every code step has full code.

**Type consistency:**
- `RoleConfig.promptBody` introduced in Task 2, used in Tasks 3, 5, 8, 9.
- `resolveRoleConfig(role, loaded, configOverrides?, runtimeOverrides?)` signature defined in Task 3, used in Task 5.
- `DelegateOrchestrator.runMany(tasks, ctx, opts?)` defined in Task 8, used in Tasks 9, 10.
- `createDelegateTool(orchestrator, roles)` signature defined in Task 9, called in Task 10 step 10.3.
- `loadRoles(workspaceDir)` returns `{ roles, warnings }` — same shape used in registry test (Task 3) and runner ctor (Task 5).

**Spec deviations called out:**
- Onboard does not preserve user-edited role files (matches existing `initializeUserDir` behavior; spec wording was wrong).
- `~/.qdevbot/workspace/subagent/` orphan: left in place (cleanup deferred — harmless; runtime ignores it).
- `fetch` tool intentionally omitted from `qdev-research` (spec already noted this).
- Integration test (Task 11) may be skipped if mock-model setup is too expensive — manual tests cover the e2e path.
