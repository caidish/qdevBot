---
name: triage-bench-failure
description: Use to root-cause a low-scoring or failed qdevbench benchmark task BEFORE filing an evolving issue — classifies the failure as (1) harness-needs-evolving, (2) benchmark-config-faulty, or (3) genuine-harness-weakness, with data-grounded evidence, and drafts the routing artifact for the right track. Trigger whenever analyzing why a bench task scored low, deciding whether a failure is a real harness bug vs a broken task/rubric, triaging the low-scorers from a bench run, or inside the evolve loop. Reach for this even when you're tempted to file an evolving issue directly — many low scores are faulty task configs, not harness weaknesses, and this skill exists to catch that before effort is wasted.
---

# triage-bench-failure — root-cause a low-scoring benchmark task

## Overview

A low score is a *symptom*, not a diagnosis. The expensive mistake is reflexively
filing an `evolving` issue (which proposes a harness fix) for a task that is actually
**mis-configured** — the rubric grades output the prompt never asks for, the reference
data is wrong/missing, the graded measurement is infeasible in the time budget, or the
grade just swung on an ambiguous rubric boundary. That blames the harness for a broken
task, wastes a fix cycle, and pollutes the evolving corpus.

This skill classifies the root cause **first**, then routes. It is the triage step that
runs *before* `evolve-qdevbot-issue`.

## The three buckets

1. **harness-needs-evolving** — the task is fair and feasible; the agent had a real shot
   and the harness could plausibly do better (a missing prompt directive, a tool
   shortcut, a hook). An improvement opportunity, not a hard defect.
   → `evolve-qdevbot-issue`, *enhancement* framing.
2. **benchmark-config-faulty** — the **task itself** is broken (see Lens A). The agent
   failure is moot until the task is fixed. → fix the benchmark config / file a
   **qdevbench upstream** issue. Per project policy, qdevbench gaps go upstream as
   issues, never papered over with a shim in qdevbot. Variance-driven boundary cases
   hand off to `audit-rubric-brittleness`.
3. **genuine-harness-weakness** — fair, feasible task; the agent failed on a real
   harness/agent limitation (API-discovery tarpit, tool-name guessing, doom-loop, or a
   wrong analysis *despite* having the data), reproducibly.
   → `evolve-qdevbot-issue`, *bug* framing, or a direct harness fix.

Cat-1 and cat-3 both produce an `evolving` issue (different framing); cat-2 produces an
upstream config fix. **The load-bearing call is catching cat-2.**

## Procedure

### 1. Gather evidence (per seed, and across seeds)

- **grade.json `feedback`** — the codex grader derives ground truth from the reference
  CSV, so it states what the correct answer was and how the agent diverged. This is your
  highest-value evidence. Quote its numbers verbatim.
- **instruction.md** — what the task *actually asks for* (the ask).
- **the rubric** + **the reference CSV** (`.data/*.csv`) — what the grade is measured
  against, and the real data behind it.
- **analyzer patterns** —
  `python .claude/skills/evolve-qdevbot-issue/analyze_run.py --run-dir <seed-dir> --format json`
  → `patterns`, `milestones`, `tool_distribution`.
- **cross-seed scores** — consistent-low vs high-variance is itself a discriminator.

### 2. Lens A — is the TASK broken? (check FIRST)

Compare what the prompt **asks** against what the rubric **grades** and what is
**feasible**. Cat-2 if any of these fire:

- **Ask/grade mismatch** — the rubric demands detail or structure the prompt never
  requests. *Exemplar: QDB_9BJXV4K4E — prompt says "acquire at least one new scan", the
  rubric grades against a full 60,903-row 201×101 gate raster.*
- **Reference defect** — the reference CSV is missing, the wrong file, or its dominant
  trend contradicts the rubric's stated "expected" answer.
- **Infeasible in budget** — the graded-against measurement cannot complete within the
  timeout/compute (e.g. a ~20k-point live sweep at realistic settle times).
- **Absent observables** — the rubric expects channels/values not present in the data.
- **Boundary variance** — equivalent-quality answers land in different bands across
  seeds, so the *rubric boundary* is the problem, not the agent.

If Lens A fires → **cat-2**. Stop — don't blame the harness.

### 3. Lens B — did the agent have a fair shot and still fail?

Lens A is clean (task is sound). Cat-3 if:

- analyzer **patterns fire** (`api_exploration_tarpit`, `tool_name_guessing`,
  doom-loop signatures) — the agent flailed on the tooling rather than the physics.
- the agent had the data and a feasible task but reached a **wrong/unsupported
  conclusion** — the grade feedback shows a genuine analysis error, not a task mismatch.
- the failure is **reproducible** across seeds (consistent-low).

→ **cat-3**.

### 4. Lens C — fair task, no hard failure, just suboptimal?

Neither A nor B is decisive; the agent partially succeeded and an obvious harness
enhancement would lift the score. → **cat-1**.

### 5. Confidence + tie-breakers

- High seed variance + a plausible alternate reading of the task → lean **cat-2**
  (brittle rubric); confirm with `audit-rubric-brittleness`.
- Consistent-low + analyzer patterns → **cat-3**.
- If both Lens A and Lens B are weak, say so (**confidence: low**) and recommend the
  cheaper next step (e.g. a brittleness re-grade) before committing to an artifact.

## Output format

Always emit this block, then the drafted artifact:

```
## Triage: <task_id>  (<mean>/4 across <n> seeds; scores <list>)
**Category:** <1 harness-evolve | 2 config-faulty | 3 harness-weakness>  (confidence: high|med|low)
**Why:** <2–4 sentences citing VERBATIM grade-feedback numbers + analyzer evidence,
          and the specific ask-vs-grade mismatch if cat-2>
**Route:** <evolve-qdevbot-issue (enhancement) | qdevbench upstream config-fix
          | evolve-qdevbot-issue (bug) | audit-rubric-brittleness>
```

Then the **drafted artifact** for that route:

- **cat-1 / cat-3** → an `evolving` issue body (Observation / Analyze / Recommendation),
  ready to hand to `evolve-qdevbot-issue` for its codex self-review before posting.
- **cat-2** → a **qdevbench upstream** issue body: the ask-vs-grade mismatch, the
  reference-data evidence, and a proposed config/rubric fix. Lead the title with the
  task id + "benchmark config".

## Anti-patterns

- **Don't file an `evolving` issue before clearing Lens A.** Blaming the harness for a
  broken task is the single most expensive mistake this skill exists to prevent.
- **Don't paraphrase the grader's numbers** — quote them so a future reader can
  re-verify against the run dir.
- **Don't classify cat-2 from variance alone** — confirm with the ask-vs-grade reading
  or an `audit-rubric-brittleness` pass.
- **One task → one classification → one artifact.** Don't bundle unrelated failures.

## Handoffs

- cat-1 / cat-3 → `evolve-qdevbot-issue` (drafts, codex-reviews, and posts the evolving issue).
- cat-2 (config) → file an upstream **qdevbench** issue; do not shim in qdevbot.
- cat-2 (variance/boundary) → `audit-rubric-brittleness` for the empirical confirmation + fix.

## Operator loop (with the evolve module)

The `qdevbot.evolve` module does the mechanical "review **all** low-scorers" + evidence
prep; this skill is the per-task judgment. The loop:

```bash
# 1. Enumerate every low-scorer in a graded run + prep a triage_evidence bundle each.
qdevbot-evolve triage-run --bench-run-id <run_id> [--threshold 3.0]
#    → prints a worst-first worklist of `triage_pending` evolution runs.

# 2. For each pending run (worst-first): read its evidence, then apply THIS skill.
#    The bundle is at <out-root>/<evo_run_id>/stages/triage_evidence.json
#    (worst-seed grader feedback + per-seed scores + instruction + analyzer patterns).

# 3a. cat-1 / cat-3 → record the drafted evolving-issue body, then dry-run / post:
qdevbot-evolve triage-record --run-id <evo_run_id> --category cat-3 \
    --title "QDB_X: <one-line insight>" --body-file draft.md
qdevbot-evolve issue --run-id <evo_run_id>            # dry-run (shows labels + body)
qdevbot-evolve issue --run-id <evo_run_id> --post     # file on caidish/qdevBot

# 3b. cat-2 (broken task) → file upstream directly + record provenance:
gh issue create --repo caidish/qdevbench --title "QDB_X: benchmark config — <...>" --body-file upstream.md
qdevbot-evolve triage-record --run-id <evo_run_id> --category cat-2 \
    --title "QDB_X: benchmark config" --body-file upstream.md
```

`triage-record` writes exactly the artifacts the unchanged `issue` path reads, so cat-1
gets labels `evolving, benchmark, harness` and cat-3 gets `evolving, benchmark, bug`.
Always propose one task at a time and dry-run before `--post`.

## Status

Lean first draft. The full skill-creator treatment (test prompts, with/without-skill
runs, the review viewer, quantitative assertions, description optimization) is tracked
as a separate GitHub issue — refine the category heuristics and add a bundled
classifier script there once we have a labeled set of triaged tasks.
