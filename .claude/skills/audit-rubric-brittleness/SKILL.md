---
name: audit-rubric-brittleness
description: Use to audit qdevbench benchmark task rubrics for brittleness — rubrics where a tiny or ambiguous interpretation difference swings the grade across bands (a poor signal for evolving). Runs a data-grounded per-task audit (loads each task's CSV, checks the rubric against the actual data) with adversarial verification, optionally cross-checks with empirical grading-variance, marks bad rubrics by tier, and guides the fix loop. Trigger when the user says "audit the rubrics", "check rubric brittleness", "which rubrics are bad", "find brittle/flaky tasks", after editing rubrics, or after a bench run shows unstable grades.
---

# audit-rubric-brittleness — find (and fix) brittle benchmark rubrics

## Overview

A **brittle rubric** grades equivalent-quality answers very differently because full
credit hinges on a tiny/boundary feature, the 0-band traps a valid reading, the
reference answer mismatches the dominant data, or the rubric is factually wrong about
the data. Brittle rubrics inject noise into benchmark-driven improvement, so they must
be found and fixed. The full defect taxonomy + the robust-rubric checklist live in
`criteria.md` (next to this file) — read it first.

**Two complementary methods (use the static one as the primary/sharp signal):**

| method | what it measures | cost | signal quality |
|---|---|---|---|
| **static** (this skill's workflow) | per-task: does the rubric match the *actual data*? (data-grounded structural defects) | ~10–15 min, ~3M tokens for 47 tasks | **sharp** — catches factual errors & tiny-feature hinges that don't happen to move grades |
| **empirical** (`qdevbot-bench variance`) | grade variance when the same answers are regraded / different seeds graded | needs a completed bench run; grading is fast | noisier — cross-seed spread mixes in agent variance + grader glitches |

The highest-confidence bad rubrics are flagged by **both**.

## When to use

- The user asks to audit/check rubrics, find brittle or flaky tasks, or asks "which rubrics are bad".
- After editing rubrics (re-audit to confirm a fix), or after a `qdevbot-bench` run shows unstable/zero-variance-looking grades.

**Do NOT use when:** the question is about a single answer's grade (that's grading, not rubric quality), or the data files aren't present (`qdevbot-bench fetch-data` first).

## Step 1 — Static audit (primary)

Run the workflow over the task ids you care about (default: all 47 silver tasks).

```
Get the task list:  ls -d benchmark/silver/QDB_* | xargs -n1 basename
Run via the Workflow tool with the script:
  Workflow({ scriptPath: ".claude/skills/audit-rubric-brittleness/audit_workflow.js", args: ["QDB_X","QDB_Y", ...] })
```

- `args` = array of task ids. Omit (or if the harness stringifies it) → it audits the built-in 47-task `DEFAULT_TASKS`. To audit a custom set reliably, edit `DEFAULT_TASKS` at the top of `audit_workflow.js`.
- Each task gets one **audit** agent (loads `benchmark/silver/<TASK>/.data/*.csv`, computes the real behavior, judges the rubric for the 5 defects). Brittleness ≥2 triggers an **adversarial verify** agent that tries to refute the flag (this catches false positives — e.g. it downgraded `QDB_1Y32UGYAL` when an auditor's "data is flat" claim was provably inverted).
- Returns `{ summary: {severe, brittle, minor, robust}, tasks: [...rows] }`. Each row has `defect_types`, `data_finding`, `rubric_requires`, `penalized_correct_answer`, `evidence`.

**Persist the result** to `docs/reports/rubric_audit_static.{json,md}` (parse the workflow result; the `.output` file is `{summary, result, logs, ...}` — the real return is under `result`). Note: an agent occasionally returns a hyphenated `QDB-XXXX` id or fails the StructuredOutput cap — re-run those task ids as direct agents and merge.

## Step 2 — Empirical cross-check (optional, needs a bench run)

If a completed run exists (each seed graded ≥3×), `qdevbot/bench/variance.py` marks tasks whose grades swing:

```bash
eval "$(grep -E '^[[:space:]]*export OR_API_KEY=' ~/.zshrc)"   # judge auth (deepseek/OpenRouter)
qdevbot-bench variance <run_id> --repeats 3                    # full run -> variance_report.{json,md}
qdevbot-bench variance <run_id> --task QDB_X --repeats 3       # one task (e.g. re-grade after a fix)
```

It re-grades each seed N times and marks **severe** (a seed's regrades of ONE answer span ≥2 bands — the cleanest signal, judge on identical input) / **moderate** (cross-seed range ≥2) / **ok**. To run a fresh benchmark first: `qdevbot-bench run --tier silver --seeds 3 --parallel 3` then `variance`. (Long runs die as harness-tracked bg tasks — launch in a detached `tmux` session, not `run_in_background`; macOS has no `setsid`.)

## Step 3 — Interpret (combine the two)

- **Within-seed** spread (same answer, different grades) = the purest rubric/judge-ambiguity signal. A lone `0` amid `4`s is usually a **deepseek parse glitch**, not the rubric.
- **Cross-seed** spread (different answers) over-flags: it mixes **agent variance** (one weak seed) with rubric-framing-sensitivity. Confirm against the static audit before trusting it.
- **static ∩ empirical = highest confidence** bad rubric. Empirical-only flags with stable within-seed are usually agent variance, not rubric defects.
- Write a combined `docs/reports/rubric_audit_combined.md` with three tiers: Tier-1 (both), Tier-2 (static-only structural/factual defects), Tier-3 (empirical-only = likely noise). **Don't edit rubrics during an audit** — marking only, unless the user asked to fix.

## Step 4 — Fix loop (only when the user asks to fix)

For each flagged rubric, rewrite `answer` + `rubrics` in `benchmark/silver/<TASK>/.data/task.json` so full credit is a **data-faithful description of the dominant behavior**, the 0-band no longer traps a valid reading, and every claim is factually correct (see the checklist in `criteria.md`). Edit only `answer` / `rubrics` (and `evaluation_criteria` if it repeats the defect); preserve `prompt` and the other fields. Back up originals first (git tracks `benchmark/silver/`, but also copy to `docs/reports/rubric_fixes/before/`). A fan-out **fixer workflow** (one rewrite agent + one adversarial verify agent per task) scales this; apply the structured rewrites with a Python script that swaps only those JSON fields.

**Re-test the same way:** re-run Step 1 on the fixed tasks (expect `robust`/`minor`), and Step 2 `--task <T>` to confirm the grade spread collapsed. These are qdevbench task defects → after validation, PR the same fixes upstream to qdevbench (don't leave them as a local-only shim).

## Anti-patterns

- **Don't trust cross-seed `moderate` alone** — confirm with the static audit or within-seed spread, or you'll "fix" rubrics that were fine (the variance was agent quality).
- **Don't treat a lone `0` (e.g. `[4,0,4]`) as brittleness** — it's almost always a grader parse glitch.
- **Don't skip the data computation** — a rubric audit that doesn't load the CSV is just opinion. Every verdict must cite the fraction/values it derived.
- **Don't edit rubrics during a marking-only audit.** Fixing is a separate, explicitly-requested step.
