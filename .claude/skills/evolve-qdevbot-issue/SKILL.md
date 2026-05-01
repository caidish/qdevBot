---
name: evolve-qdevbot-issue
description: Use after a `qdevbot-bench` run to capture lessons as a GitHub issue labeled "evolving". Runs the analyzer script against a run dir, fills the Observation/Analyze sections from data, drafts Recommendation prose by mapping detected patterns to known fixes, and posts via `gh`. Trigger when the user says "file an evolving issue", "evolve from this run", "capture lessons", or after any failed/partial bench checkpoint.
---

# evolve-qdevbot-issue — Capture benchmark lessons as `evolving` GH issues

## Overview

This is the artifact step of the harness self-evolution loop: a benchmark run finishes, this skill turns the trace + log into a structured issue against [caidish/qdevBot](https://github.com/caidish/qdevBot) labeled `evolving`. The issue follows a fixed three-section schema (Observation / Analyze / Recommendation) so a future reader can audit the loop.

**Core principle:** observation is data-driven (script), analysis is data-driven (script), recommendation is judgment-driven (you, using the script's detected patterns + the fix mapping below).

## When to use

- After any `qdevbot-bench checkpoint` or `qdevbot-bench run` that surfaces a failure mode, partial result, or surprising behavior worth capturing.
- When the user says: "file an evolving issue", "capture this", "what did we learn from that run", "evolve the harness from this".
- Even on `smoke_pass` runs if the agent did something inefficient or unexpected — partial-success patterns matter for hill-climbing too.

**Do NOT use when:**
- The run is irrelevant (e.g., aborted by the user, infrastructure failure unrelated to the agent or harness). File a regular issue instead.
- A previous issue already covers the same pattern. Search `gh issue list --label evolving` first.

## Workflow

```dot
digraph evolve {
  "User asks to evolve" -> "Run analyzer script";
  "Run analyzer script" -> "Read JSON output";
  "Read JSON output" -> "No patterns detected?" [label="parse"];
  "No patterns detected?" -> "Inspect manually, expand script" [label="yes"];
  "No patterns detected?" -> "Map patterns → fixes" [label="no"];
  "Map patterns → fixes" -> "Synthesize Recommendation prose";
  "Synthesize Recommendation prose" -> "Show user proposed body";
  "Show user proposed body" -> "User approves?" [label="confirm"];
  "User approves?" -> "Post via gh issue create" [label="yes"];
  "User approves?" -> "Iterate" [label="changes requested"];
  "Iterate" -> "Synthesize Recommendation prose";
}
```

## Step-by-step

### 1. Run the analyzer

The script lives at `.claude/skills/evolve-qdevbot-issue/analyze_run.py`. It joins `trace.jsonl` (timestamps + call_ids) with `artifacts/agent.log` (full args + results) and emits structured findings.

```bash
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
python .claude/skills/evolve-qdevbot-issue/analyze_run.py --latest --format json
```

Other forms:

| Form | Use |
|---|---|
| `--latest` | most recent run under `~/.qdevbot/bench/runs/`, seed-0 of the first task |
| `--run-dir <path>` | a specific seed dir, e.g. `~/.qdevbot/bench/runs/<id>/tasks/<task>/seed-0` |
| `--format md` | render the issue body markdown (Observation + Analyze; Recommendation is a placeholder you fill) |
| `--format json` | structured output: `{run, tool_distribution, milestones, patterns, title, body}` — useful when you want to mutate the body before posting |
| `--post` | also call `gh issue create --label evolving` with the rendered body |
| `--yes` | skip the interactive confirmation when posting |
| `--title "..."` | override the auto-derived title |

**Default invocation in this skill:** `--format json`. You parse the JSON, fill the Recommendation section, then post.

### 2. Read the JSON output

Capture these fields from the analyzer's JSON:

- `run.run_id`, `run.task_id`, `run.seed`, `run.status` — for the issue title.
- `tool_distribution` — table of categories with counts/percentages.
- `milestones` — first-time-X timestamps. Pay attention to which are `null` ("never").
- `patterns` — list of `{label, confidence, evidence, refs}`. **This is the load-bearing field.** Each pattern label maps to one or more recommended fixes (table below).
- `body` — the script's pre-rendered markdown with everything except Recommendation filled in. You replace the `_To be filled..._` placeholder with your synthesized prose.

If `patterns` is empty:
- The analyzer doesn't recognize the failure mode yet. Inspect `agent.log` and `trace.jsonl` manually. If you find a real pattern, note it in the issue AND propose extending `analyze_run.py` to detect it next time. Add a `## Suggested analyzer extension` section to the issue body.

### 3. Pattern → fix mapping

For each detected pattern, write a focused recommendation block citing the specific evidence. Use this table as the canonical mapping.

| Pattern | Root cause | Recommended fixes (most-leveraged first) |
|---|---|---|
| `api_exploration_tarpit` | Agent has no shortcut to ready-to-run code, so it tries to learn the API by reading source. | (1) Add a one-line directive to `src/prompts/sections/mcp.ts`: "Before writing any sweep cell, fetch a template via `instrmcp({resource_uri: '...'})`. Do not introspect source first." (2) Extend the doom-loop hook (`src/hooks/doom-loop.ts`, Phase 2) to detect ≥3 consecutive `notebook_execute_active_cell` calls with `inspect.getsource` and inject a reflection note pointing at templates. |
| `template_signal_ignored` | Templates exist but are surfaced only as docstring examples, not as primary tool surface. | (1) Promote resources to first-class status output: extend `InstrMCPAdapter.status()` (`src/mcp/instrmcp-adapter.ts`) to live-fetch and return a `resources: <count>` field plus (when ≤20) a flat `resource_uris: [...]` list. (2) Index resources in the cache: extend `ToolCache` (`src/mcp/tool-cache.ts`) with a `resources?: MCPResource[]` field and have `manager.connect()` populate it. (3) Extend `adapter.search()` to match resource URI/title/description so `search:"sweep2d"` returns the template URI as a top hit. |
| `tool_name_guessing` | Agent guesses tool names rather than discovering them. | (1) `adapter.describe()` (`src/mcp/instrmcp-adapter.ts`) on a not-found name should fuzzy-match and suggest the closest 3 valid names ("Did you mean: `measureit_get_status`, `mcp_get_resource`?"). (2) Reflection-wrapper (`src/hooks/reflection.ts`, Phase 2) on Tool-not-found errors should embed the suggestion list. |
| `discovery_starvation` | The first signal the agent gets about instrMCP omits resources entirely, so resources never enter the discovery loop. | Same as #1 of `template_signal_ignored` — `status` must surface resources. This is the single highest-leverage qdevbot-side change. |
| `closest_miss_no_action` | Agent prepared the action (ran `safety_check`) but never executed it. Usually downstream of `api_exploration_tarpit` — the agent kept "preparing" and never acted. | (1) Inject a stronger nudge after `safety_check` passes: "Safety cleared. Write the action cell now via `notebook_add_cell` and execute it. Do not run further inspections." Could be a wrapper around the `safety_check` tool result. (2) If `closest_miss_no_action` co-occurs with `api_exploration_tarpit`, prioritize the tarpit fix — it's likely the root cause. |

For each pattern that fires, write 1–2 sentences in the Recommendation section citing the **specific evidence from this run** (not the table prose above) and naming the **specific file path** where the fix would land. The table is your starting library; the issue is the concrete instance.

Recommendations should also note when a fix logically belongs to a sister repo (e.g. instrMCP), not qdevbot. Per project memory, those are filed as separate issues against the upstream repo, not bundled here.

### 4. Show the user the proposed body

Before posting, present the rendered body so the user can review:

```
Proposed `evolving` issue:

  Title: <auto-derived or --title>
  Label: evolving
  Body (preview):
  ----
  <body content>
  ----

Post? [y/N]
```

If the user requests changes, edit the body in memory (or rerun the analyzer with adjusted args) and re-show. **Only post once the user confirms.**

### 5. Post

Two ways:

**A. Let the script post.** Cleanest when no body edits are needed:

```bash
python .claude/skills/evolve-qdevbot-issue/analyze_run.py --latest --post --yes
```

This skips the Recommendation-fill step (the body uses the placeholder), so prefer this only for quick observation-only issues.

**B. Post with custom body.** Use this when you've added the Recommendation prose:

```bash
gh issue create --label evolving --title "<title>" --body "$(cat <<'EOF'
<full body with Recommendation filled in>
EOF
)"
```

Capture the returned issue URL. Show it to the user.

## Issue title conventions

Default (script-generated): `<task_id> (<status>, <run_id>) — bench failure analysis`.

Override when a clearer one-line summary fits, e.g.:
- `QDB_11I1RKMGG: agent never reaches instrMCP templates — soft-lockout in discovery surface` (issue #9 — primary insight in title)
- `QDB_<X>: doom-loop on notebook_apply_patch retries`
- `QDB_<Y>: agent picks wrong sweep type given device shape`

Lead with the task ID; lead the description with the most actionable insight.

## Examples

### Example 1 — first invocation (the issue this skill was born from)

```
User: file an evolving issue from the last bench run
Claude:
  [runs `analyze_run.py --latest --format json`]
  [parses JSON: 5 patterns detected]
  [maps each pattern to fixes in the table; writes 5-paragraph Recommendation
   citing specific timestamps, tool calls, file paths]
  [shows proposed body to user]
User: looks good, post
Claude:
  [calls `gh issue create --label evolving --title "..." --body "..."`]
  [reports issue URL]
```

### Example 2 — script doesn't recognize the pattern

```
User: file evolving for run_2026-05-15_...
Claude:
  [runs analyzer; patterns: []]
  [reads agent.log manually, identifies a NEW pattern: agent created
   the right cell but lost the variable name across compactions]
  [writes the issue with manual evidence + adds a
   `## Suggested analyzer extension` section proposing how to detect this
   compaction-state-loss pattern programmatically]
  [shows user, posts after confirmation]
```

### Example 3 — partial success worth capturing

```
User: that run got 2/4 — capture what happened
Claude:
  [analyzer runs even on smoke_pass, just no failure patterns fire]
  [Claude inspects manually, finds: agent ran one Sweep1D but skipped
   the masking step, so dataset includes overflow values]
  [issue body: Observation = "smoke_pass but masking skipped", Analyze =
   "agent treated bad-data masking as optional", Recommendation =
   "tighten the wording in the seed instruction.md template that
   `qdevbot/bench/instructions.py` generates"]
```

## Anti-patterns

- **Don't post without showing the body first.** This is a shared-state mutation (creates a public issue). Always confirm.
- **Don't bundle multiple unrelated patterns into one issue.** If the analyzer fires `api_exploration_tarpit` AND a totally unrelated `database_path_corruption` pattern, file two issues. The `evolving` corpus is more useful when each issue is one focused insight.
- **Don't paraphrase the script's evidence** — copy the timestamps and call counts verbatim. The whole point of the data-driven Observation section is that future readers can re-verify against the run dir.
- **Don't recommend fixes you can't justify from the evidence in this run.** Generic "improve discovery" recommendations rot; "fix line 119 of `instrmcp-adapter.ts` so `status` returns `resources: <count>`" stays actionable.

## Extending the analyzer

When you encounter a failure mode the script doesn't detect:

1. Add the detection to `detect_patterns()` in `analyze_run.py`. Each pattern is ~10 lines of regex/aggregation against the joined `ToolCall` list.
2. Add the pattern label + fix recipe to the table in this skill.
3. Test against the run that surfaced the pattern (`--run-dir <path>`).
4. Commit both the script change and the skill update in one commit: `feat(skill): detect <pattern> in analyze_run.py`.

The corpus of detected patterns IS the harness's institutional memory of failure modes. Expand it deliberately.

## Integration

**Pairs with:**
- `qdevbot-bench checkpoint` — produces the run dir this skill consumes
- `superpowers:brainstorming` — if a recommendation grows into a multi-step harness change, hand off to brainstorming/writing-plans for the actual implementation

**Distinct from:**
- `gh issue create` for normal bugs — those are unlabeled and target specific code defects, not benchmark insights.
