# In-Repo Silver Eval Harness — Design

**Date:** 2026-05-01
**Status:** Proposed
**Scope:** Move qdevbench silver tasks into this repo as the canonical eval set, swap the grader to qdevbench's two-stage extracted pipeline, add seeded runs, and ship a checkpoint workflow that lets us hill-climb the qdevbot harness against a stable in-repo benchmark.

## Goal

Make it possible to answer the question "did this harness change help?" with a single command, run a few times a week as a manual checkpoint, against an in-repo silver eval set that grows deliberately from 1 task today to ~10–15 tasks over time.

A typical session:

```bash
# Pick a baseline run by date (auto) and report deltas in markdown:
qdevbot-bench checkpoint --note "added sem_search to scout role"
```

Output is a markdown table of per-task graded scores (mean ± stdev across 3 seeds), each task's delta vs the auto-discovered baseline run, and a one-line summary across the suite.

This is the natural successor to Phase 28 (`qdevbot-bench run/grade/report`). It does not duplicate Phase 28's machinery — it extends it.

## Non-goals

- **Backwards compatibility** with the current `qdevbench_root` flag/env-var/manifest field. We rename cleanly. Early-stage project; clean break > shim cost.
- **Batch-API grading**, CI integration, GitHub Action, or scheduled nightly runs. Cadence is "manual checkpoint after interesting harness changes."
- **Mirroring the full 50-task qdevbench silver set**. We start at 1, grow to ~10–15 by hand-picking tasks that capture failure modes worth keeping.
- **Vendoring qdevbench's grader** into qdevbot. `pip install qdevbench` stays a hard dep of `qdevbot[bench]`.
- **Cross-model eval, harness profile A/B inside one run, plotting score-over-commits**. Out of scope; the JSON manifests support these later.
- **Touching the agent's own behavior** (prompts, tools, model). The eval is read-only on the agent.

## Architecture

Same three-layer structure as Phase 28; the changes are all in the orchestrator and per-task layout.

```
┌──────────────────────────────────────────────────────────────────────┐
│  qdevbot.bench (Python orchestrator) — qdevbot/bench/                │
│   • CLI: qdevbot-bench checkpoint / compare / run / grade / report   │
│   • Default --task-root = <repo>/benchmark/                          │
│   • Default --seeds = 3                                              │
│   • Two-stage grading via qdevbench.grading.extracted_grader         │
└──────────────┬──────────────────────────────────────┬────────────────┘
               │ shells out to                        │ imports
               ▼                                       ▼
┌──────────────────────────────────┐    ┌─────────────────────────────┐
│ docker/run_one.sh <task_dir>     │    │ qdevbench.grading           │
│ (unchanged from Phase 28)        │    │   .extracted_grader         │
│                                  │    │   (Code Analyzer → Judge,   │
│                                  │    │    both gpt-5.2 high)       │
└──────────────┬───────────────────┘    └─────────────────────────────┘
               │
               ▼
┌──────────────────────────────────────────────────────────────────────┐
│ docker compose: agent (qdevBot) + instrmcp (qdevbench-sidecar-base)  │
└──────────────────────────────────────────────────────────────────────┘
```

## Components

### 1. In-repo eval set: `benchmark/silver/`

Tasks live under `<repo>/benchmark/silver/QDB_<id>/` mirroring qdevbench's `benchmark_silver/QDB_<id>/` byte-for-byte (including hidden `.data/task.json`). Adding a new task is exactly:

```bash
cp -r ~/Documents/GitHub/qdevbench/benchmark_silver/QDB_<id> benchmark/silver/
```

Each task additionally carries one we-wrote-this file:

```
benchmark/silver/QDB_<id>/.eval-meta.yaml
```

Schema:
```yaml
added_at: 2026-05-01
added_in_commit: <sha>
added_because: "<one-sentence why this task is in the eval suite>"
exercises: [sweep2d, mapping, masking-bad-data]   # free-form tags
```

The current `QDB_11I1RKMGG` directory is already byte-identical to qdevbench's source. We add its `.eval-meta.yaml` retroactively.

### 2. Task-root resolution (clean rename, no back-compat)

Removed: `_resolve_qdevbench_root()`, `--qdevbench-root` CLI flag, `QDEVBENCH_ROOT` env var, `qdevbench_root` field in `bench.json`, `qdevbench_root` and `qdevbench_commit` fields in `Manifest`.

Added: `--task-root <dir>` CLI flag. Lookup is `<task-root>/<tier>/<task-id>/.data/task.json`. Default: `<repo-root>/benchmark/`. Env var: `QDEVBOT_TASK_ROOT`. `bench.json` field: `task_root`. `Manifest` field: `task_root` only (no `qdevbench_commit`; `qdevbot_commit` already pins the in-repo task tree).

`docker/run.sh` (the smoke-test back-compat shim that hardcoded `$QDEVBENCH_ROOT/benchmark_silver/QDB_11I1RKMGG`) is repointed at `<repo>/benchmark/silver/QDB_11I1RKMGG`. Smoke target unchanged.

`docker/run_one.sh` is unchanged — it already takes a `--task-dir` absolute path.

### 3. Two-stage grader swap

`qdevbot/bench/grader.py` swaps the import:

```python
# was
from qdevbench.grading.llm_grader import LLMGrader
# becomes
from qdevbench.grading.extracted_grader import ExtractedGrader
```

Verify the exact symbol name during implementation; if upstream renamed it (e.g. `TwoStageGrader`), adapt.

The `_build_response_payload(run_task_dir)` helper may need to grow: `ExtractedGrader`'s Code Analyzer stage may want to read raw notebook code, not just transcript. During implementation, inspect `code-analyzer-prompt.yaml` to determine the required input schema. **Contingency**: if it needs the executed `.ipynb`, the docker entrypoint copies the sidecar's notebook from its working dir into `/artifacts/<task-id>.ipynb` at end-of-run, before the agent container exits. The path lookup in the sidecar (Jupyter's working dir) is well-defined; no schema change to the manifest. **PRD candidate:** ask qdevbench to publish a JSON schema for the grader's input payload so we don't have to reverse-engineer it.

`grade.json` schema gains two fields:

```json
{
  "status": "ok",
  "total_score": 3.0,
  "max_score": 4.0,
  "percentage": 75.0,
  "feedback": "...",
  "judge_model": "gpt-5.2",
  "graded_at": "2026-05-01T...Z",
  "analyzer_path": "tasks/QDB_.../seed-0/analysis.md"
}
```

Note: `stage_costs` was initially planned but is not included. `qdevbench`'s `ExtractedRunGrader.GradeReport` does not expose per-stage cost data; if needed later, we'd wrap the LLM gateway calls ourselves to capture token counts.

`analyzer_path` lets us re-run *just* the Judge stage if we change the Judge prompt, without re-paying for the analyzer.

What stays the same: the `status: ok|error|skipped` envelope; `total_score/max_score/percentage` fields (assuming `ExtractedGrader` returns the same `GradeResult` shape — verify); idempotency (re-grade overwrites).

### 4. Seeds dimension (denormalized manifest)

Default `--seeds 3` on `qdevbot-bench run` and `qdevbot-bench checkpoint`. Manifest stays flat — one row per `(task_id, seed)`.

`TaskRow` schema gains one field:

```python
@dataclass
class TaskRow:
    task_id: str
    seed: int                          # NEW. 0..N-1.
    status: str                        # smoke_pass / smoke_fail / error / timeout
    reward: int                        # 0 or 1
    duration_seconds: float
    exit_code: int
    db_count: int
    png_count: int
    trace_path: Optional[str]
    grade: Optional[dict]
```

Per-seed artifact dir:
```
runs/<run-id>/tasks/<task-id>/seed-<n>/
  ├── instruction.md
  ├── agent_memory.md
  ├── reward.txt
  ├── result.json
  ├── agent.log
  ├── trace.jsonl
  ├── grade.json
  └── artifacts/   (.db, .png, .ipynb)
```

Compose project naming (`compose_project_name(run_id, slot_id)`) is unchanged — slots are reused across seeds; only one seed runs in a slot at a time.

`resume_filter()` becomes keyed on `(task_id, seed)`. Re-run only `(task, seed)` pairs whose latest row is `error` or `timeout`. Keep `smoke_pass` and `smoke_fail` rows as-is.

Aggregation (mean ± stdev across seeds for one task) is **derived in `compare`/`report`, never stored in the manifest**. Keeps the schema flat.

Edge cases:
- All seeds for a task fail → aggregate row in reports shows `error (N/N seeds)`, no score.
- Mixed (some pass, some fail) → mean over the seeds with a graded score, annotated `(K/N graded)`.
- Determinism caveat: we don't pass a seed to the agent. Variance comes from LLM sampling temperature. Seed is a label, not a determinant. If the agent or judge ever exposes a seed param, we wire it through then.

### 5. Checkpoint workflow

Two new CLI commands.

**`qdevbot-bench checkpoint [--baseline <run-id>] [--note "..."] [--no-compare] [--parallel N] [--seeds N]`**

The hill-climb entry point. Equivalent to `run --tier silver --seeds 3 --grade --compare`, but with one command and sane defaults.

Behavior:
1. Discover task set: every `<task-root>/silver/QDB_*/.data/task.json` that exists. The in-repo silver dir IS the eval suite — no `--tasks` filter needed.
2. Run all tasks × `seeds` (default 3). Sequential by default (`--parallel 1`); can crank.
3. Grade everything via two-stage `ExtractedGrader`.
4. Auto-discover baseline (rules below); emit comparison markdown to stdout AND save it to `runs/<run-id>/comparison.md`.
5. If `--note "msg"` was passed, store it in the manifest's new `note` field. Greppable later.

**Baseline auto-discovery rules** — pick the most recent run in `~/.qdevbot/bench/runs/` satisfying:
- Every task in the *current* checkpoint's task set is present in the baseline run.
- For every such task, at least one seed has `status=smoke_pass` AND a graded `grade.status=ok`.
- Manifest's `finished_at` is set (run wasn't aborted mid-batch).

If no run matches: comparison section says "no baseline found" and just shows current scores. The current run's manifest is still written normally; future checkpoints will discover it as a candidate baseline by the same rules.

`--baseline <run-id>` overrides discovery. `--no-compare` skips the comparison entirely.

**`qdevbot-bench compare <runA> <runB>`**

Standalone "diff two runs" command. Output is markdown to stdout:

```markdown
# Bench compare

- runA: `run_2026-04-30_180000_silver` (gpt-5.4, harness 1da1702, seeds=3) — note: "baseline before retrieval"
- runB: `run_2026-05-01_140000_silver` (gpt-5.4, harness 4f90b1b, seeds=3) — note: "after sem_search lands"

| task | runA score | runB score | Δ | smoke A | smoke B |
|---|---|---|---|---|---|
| QDB_11I1RKMGG | 2.7 ± 0.6 | 3.3 ± 0.5 | **+0.6** | 3/3 | 3/3 |

Mean across tasks: 2.7 → 3.3 (**Δ +0.6**), smoke pass-rate: 3/3 → 3/3.
```

Mean across tasks is the unweighted mean of per-task means (we don't pool seeds across tasks; different tasks have different score distributions). Regressions of ≥1.0 are bolded with a leading minus; smaller deltas are plain text.

### 6. Manifest schema (consolidated change list)

Added/renamed fields:
- `task_root` (replaces `qdevbench_root`)
- `note: Optional[str]` — free-text from `--note`
- `seeds: int` — count of seeds per task this run used (so reports don't have to count rows)
- (`qdevbench_commit` removed)

`TaskRow.seed: int` added (see Section 4).

## Out of scope (recap)

- Backwards-compat shims for any of the renamed flags/fields/env vars.
- Batch-API grading, scheduled runs, CI/GitHub Action.
- Full 50-task silver mirror.
- Vendoring qdevbench's grader.
- Plotting trends.
- Cross-model comparison.
- Agent-side behavior changes.

## qdevbench-side PRD candidates

Per the workflow rule: when implementation hits one of these, file a PRD-style GH issue against qdevbench rather than working around in qdevbot.

1. **Rename `benchmark_silver/` → `silver/` (and `benchmark_golden/` → `golden/`)** so a single `<root>/<tier>/<id>` lookup works against both this repo and qdevbench.
2. **Expose a stable top-level grader API** (e.g. `qdevbench.grading.Grader`) with documented input/output schemas, instead of consumers picking between `llm_grader` and `extracted_grader` by reading source.
3. **Document Code Analyzer input schema** — what files / payload shape `ExtractedGrader` expects (transcript only? raw notebook? artifact list?). Ideally a JSON schema.
4. **Publish JSON schema for `task.json`** so consumers can validate task copies (`jsonschema` one-liner).
5. **Publish `qdevbench-sidecar-base` as a versioned image** to a registry, tagged by qdevbench commit, so consumers don't need to clone qdevbench just to build the sidecar.

These are *candidates* — file the concrete one when it actually blocks, not the abstract one upfront.

## Testing strategy

Unit tests:
- Manifest schema round-trip (write → read) with the new `seed` field and `note` field.
- `resume_filter()` keyed on `(task_id, seed)`.
- Baseline auto-discovery: a fixture of three fake runs in a tmp dir, assert the right one is picked under the three rules and edge cases (no qualifying run; aborted run; missing-task run).
- `compare()` markdown rendering: golden-file test on a small fixture (2 tasks × 3 seeds × 2 runs).

Integration:
- One-task in-repo checkpoint (the existing `QDB_11I1RKMGG`) end-to-end. `--seeds 1` to keep it cheap. Asserts: manifest has 1 row, grade.status=ok or skipped, comparison markdown is non-empty.

Manual:
- Full `qdevbot-bench checkpoint` against `QDB_11I1RKMGG` with `--seeds 3`. Inspect `comparison.md`. (~30 min wall time, ~6 grading calls.)

## Open questions deferred to implementation

- Exact `ExtractedGrader` import path / constructor signature — verify when we get there. If upstream renamed to `TwoStageGrader` or restructured, adapt.
- Whether `ExtractedGrader` needs the executed `.ipynb` in `artifacts/`. If yes, wire the sidecar to copy it at end-of-run.
- Where `analyzer_path` actually lives on disk — depends on `ExtractedGrader`'s output layout.

## Migration / rollout

This is a single-PR change. No staged rollout. After merge:
1. Existing `bench.json` files with `qdevbench_root` will fail with a clear error message pointing at `task_root`.
2. Existing run dirs in `~/.qdevbot/bench/runs/` are tolerated (the new comparator handles old manifest format gracefully — falls back to "no baseline found" if the old manifest lacks required fields).
3. Documentation: update `qdevbot/bench/README.md` and `docker/README.md` to reflect new defaults; remove sister-repo prerequisite from "Prerequisites" section.
