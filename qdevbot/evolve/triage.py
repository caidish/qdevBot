"""Triage low-scoring bench tasks: enumerate low-scorers + prepare per-task evidence.

The evolve module orchestrates iteration + evidence prep ("review ALL low-scorers");
the agent then applies the `triage-bench-failure` skill to classify each task
(cat-1 harness-evolve / cat-2 config-faulty / cat-3 harness-weakness) one-by-one.

Scoring reuses `bench compare`'s helpers, and grade.json / instruction.md are read
HERE — never inside `ingest_bench_run` (that stage's no-grade contract is load-bearing).
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from itertools import groupby
from pathlib import Path
from typing import TYPE_CHECKING, Optional

from qdevbot.bench.compare import _seed_score, _task_aggregate
from qdevbot.bench.manifest import Manifest

from .stages.analyze import analyze
from .stages.ingest import ingest_bench_run

if TYPE_CHECKING:
    from .schema import EvolutionRun
    from .store import EvolutionStore

# Triage category → the rank `primary_bucket` whose label compute_labels emits.
# cat-1 (harness-evolve / enhancement) → "harness"; cat-3 (harness-weakness) → "bug".
# cat-2 (config-faulty) has no bucket — it is routed to the qdevbench upstream, not posted here.
CATEGORY_BUCKET = {"cat-1": "harness_defect", "cat-3": "qdevbot_defect"}

_INSTRUCTION_EXCERPT_CHARS = 1200
_FEEDBACK_EXCERPT_CHARS = 600


@dataclass
class SeedRef:
    seed: int
    score: Optional[float]
    status: str
    seed_dir: str


@dataclass
class LowScorer:
    task_id: str
    mean: float
    stdev: Optional[float]
    smoke_str: str
    scores: list[float]
    seeds: list[SeedRef]
    worst_seed_dir: str


def select_low_scorers(bench_run_dir: Path, threshold: float = 3.0) -> list[LowScorer]:
    """Return tasks whose per-task mean codex grade is below `threshold`, worst-first.

    Reuses `qdevbot.bench.compare._task_aggregate` / `_seed_score`, so the scoring
    semantics match `bench compare` exactly (only smoke_pass + grade.status==ok seeds
    count; a task with no scorable seed has mean None and is skipped).
    """
    bench_run_dir = Path(bench_run_dir)
    manifest = Manifest.read(bench_run_dir / "manifest.json")
    out: list[LowScorer] = []
    rows_by_task = groupby(sorted(manifest.tasks, key=lambda r: r.task_id),
                           key=lambda r: r.task_id)
    for task_id, group in rows_by_task:
        rows = list(group)
        agg = _task_aggregate(rows)
        if agg["mean"] is None or agg["mean"] >= threshold:
            continue
        seeds = [
            SeedRef(seed=r.seed, score=_seed_score(r), status=r.status,
                    seed_dir=str(bench_run_dir / "tasks" / task_id / f"seed-{r.seed}"))
            for r in sorted(rows, key=lambda r: r.seed)
        ]
        # worst seed = lowest score (ungraded sorts last); tie-break lowest seed number.
        worst = min(seeds, key=lambda s: (s.score if s.score is not None else float("inf"), s.seed))
        out.append(LowScorer(
            task_id=task_id, mean=agg["mean"], stdev=agg["stdev"],
            smoke_str=agg["smoke_str"],
            scores=[s.score for s in seeds if s.score is not None],
            seeds=seeds, worst_seed_dir=worst.seed_dir,
        ))
    out.sort(key=lambda ls: (ls.mean, ls.task_id))
    return out


def _read_grade(seed_dir: Path) -> dict:
    try:
        return json.loads((seed_dir / "grade.json").read_text())
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}


def _read_instruction(seed_dir: Path) -> str:
    try:
        return (seed_dir / "instruction.md").read_text()[:_INSTRUCTION_EXCERPT_CHARS]
    except (FileNotFoundError, OSError):
        return ""


def triage_evidence(low: LowScorer) -> dict:
    """Build the per-task evidence bundle the agent triages with `triage-bench-failure`.

    Analyzer signals (patterns / milestones / tool_distribution) come from the existing
    ingest+analyze stages; grade feedback + instruction are read here so the ingest
    no-grade contract is untouched. An analyzer failure (e.g. a missing agent.log)
    degrades to `{"error": ...}` rather than aborting the whole worklist — the grader
    feedback alone is often enough to triage.
    """
    worst_dir = Path(low.worst_seed_dir)
    try:
        bundle = ingest_bench_run(worst_dir)
        a = analyze(bundle)
        analyzer = {"tool_distribution": a.tool_distribution,
                    "milestones": a.milestones, "patterns": a.patterns}
    except Exception as e:  # missing agent.log, malformed trace, etc.
        analyzer = {"error": f"{type(e).__name__}: {e}"}

    per_seed = [
        {"seed": s.seed, "status": s.status,
         "total_score": _read_grade(Path(s.seed_dir)).get("total_score"),
         "feedback_excerpt": (_read_grade(Path(s.seed_dir)).get("feedback") or "")[:_FEEDBACK_EXCERPT_CHARS]}
        for s in low.seeds
    ]
    worst_ref = next((s for s in low.seeds if s.seed_dir == low.worst_seed_dir), None)
    worst_grade = _read_grade(worst_dir)
    return {
        "task_id": low.task_id,
        "mean": low.mean,
        "stdev": low.stdev,
        "smoke_str": low.smoke_str,
        "scores": low.scores,
        "cross_seed": {"mean": low.mean, "stdev": low.stdev, "n": len(low.seeds)},
        "worst_seed": {
            "seed": worst_ref.seed if worst_ref else None,
            "total_score": worst_grade.get("total_score"),
            "feedback": worst_grade.get("feedback") or "",
        },
        "per_seed": per_seed,
        "instruction_excerpt": _read_instruction(worst_dir),
        "analyzer": analyzer,
    }


def prepare_triage_runs(bench_run_dir: Path, store: "EvolutionStore",
                        threshold: float = 3.0) -> list["EvolutionRun"]:
    """Create one `triage` EvolutionRun per low-scorer, each with its evidence bundle.

    This is the mechanical "review ALL low-scorers" step. Each run is left in
    status `triage_pending`; the agent then applies the `triage-bench-failure`
    skill to each (one-by-one) and records the verdict via `record_triage`.
    Does not classify or post.
    """
    runs: list["EvolutionRun"] = []
    for low in select_low_scorers(bench_run_dir, threshold):
        run = store.create_run(workflow="triage", input_kind="bench_run",
                               input_ref=low.worst_seed_dir)
        run.note = low.task_id
        store.write_stage(run, "triage_evidence", triage_evidence(low))
        run.status = "triage_pending"
        store.checkpoint(run)
        runs.append(run)
    return runs


def record_triage(store: "EvolutionStore", run: "EvolutionRun", *,
                  category: str, title: str, body: str) -> None:
    """Record the agent's triage verdict onto a `triage_pending` run.

    cat-1 / cat-3 → write exactly the artifacts the UNCHANGED post path reads
    (`issue_draft.md` + `stages/draft.json{title}` + `stages/rank.json{primary_bucket}`),
    so a subsequent `evolve issue --post` files an `evolving` issue on qdevBot with the
    right labels (cat-1→harness, cat-3→bug; both keep evolving+benchmark).
    cat-2 (broken task) → terminal in-module: the agent files it on the qdevbench
    upstream directly (or hands to audit-rubric-brittleness); we only record provenance.
    """
    run.triage_category = category
    if category in CATEGORY_BUCKET:
        store.write_text(run, "issue_draft.md", body)
        store.write_stage(run, "draft", {"title": title, "body": body})
        store.write_stage(run, "rank", {
            "classifications": [{"bucket": CATEGORY_BUCKET[category], "confidence": 1.0}],
            "primary_bucket": CATEGORY_BUCKET[category],
        })
        if "issue_draft.md" not in run.artifacts:
            run.artifacts.append("issue_draft.md")
        run.status = "issue_drafted"
    elif category == "cat-2":
        store.write_text(run, "upstream_issue_draft.md", body)
        run.status = "triage_routed_upstream"
    else:
        raise ValueError(f"unknown triage category: {category!r}")
    store.checkpoint(run)
