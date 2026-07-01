"""Variance-based rubric audit.

Protocol (issue #51 follow-up): run every task × N seeds, grade each seed R
times, then mark tasks whose grades swing. A rubric that grades the *same*
answer inconsistently (e.g. QDB_XUZ7TT87U seed-0 -> [4, 0]) is brittle by
definition, independent of any single grader's opinion.

Two variance sources, both rubric-brittleness signals but distinct:
  - within-seed (R regrades of ONE answer): pure judge non-determinism on
    identical input -> the rubric is ambiguous. This is the strongest signal.
  - across-seed (different answers): agent variance + rubric phrasing-sensitivity.

`task_stats` is the pure scoring core (no I/O). `regrade_run` drives the
graders; `write_marking` emits the artifact. No rubric files are modified.
"""
from __future__ import annotations

import json
import statistics
from pathlib import Path

from .manifest import Manifest


def task_stats(task_id: str, seed_scores: dict[int, list[float | None]]) -> dict:
    """Per-task variance summary from {seed: [score per regrade]}.

    severity: severe  = some seed's regrades of one answer span >= 2 bands;
              moderate = overall spread >= 2 bands (but each seed is stable);
              minor    = spread of 1 band;
              ok       = all grades equal;
              no_data  = nothing graded successfully.
    flagged = severe or moderate.
    """
    per_seed = {s: [x for x in lst if x is not None] for s, lst in seed_scores.items()}
    all_scores = [x for lst in per_seed.values() for x in lst]

    if not all_scores:
        return {
            "task_id": task_id, "n": 0, "mean": None, "std": None,
            "min": None, "max": None, "overall_range": None,
            "max_within_seed_range": None, "distinct_scores": 0,
            "severity": "no_data", "flagged": False,
            "seed_scores": {str(s): v for s, v in seed_scores.items()},
        }

    within = [max(lst) - min(lst) for lst in per_seed.values() if len(lst) >= 2]
    max_within = max(within) if within else 0.0
    overall_range = max(all_scores) - min(all_scores)
    std = statistics.pstdev(all_scores) if len(all_scores) > 1 else 0.0

    if max_within >= 2:
        severity = "severe"
    elif overall_range >= 2:
        severity = "moderate"
    elif overall_range >= 1:
        severity = "minor"
    else:
        severity = "ok"

    return {
        "task_id": task_id,
        "n": len(all_scores),
        "mean": round(statistics.fmean(all_scores), 3),
        "std": round(std, 3),
        "min": min(all_scores),
        "max": max(all_scores),
        "overall_range": float(overall_range),
        "max_within_seed_range": float(max_within),
        "distinct_scores": len(set(all_scores)),
        "severity": severity,
        "flagged": severity in ("severe", "moderate"),
        "seed_scores": {str(s): v for s, v in seed_scores.items()},
    }


_SEVERITY_RANK = {"severe": 0, "moderate": 1, "minor": 2, "ok": 3, "no_data": 4}


def select_flagged(rows: list[dict]) -> list[dict]:
    """Flagged tasks, worst variance first."""
    flagged = [r for r in rows if r.get("flagged")]
    return sorted(
        flagged,
        key=lambda r: (_SEVERITY_RANK[r["severity"]],
                       -(r["max_within_seed_range"] or 0),
                       -(r["overall_range"] or 0)),
    )


def _grade_seed_n(*, task_dir: Path, run_task_dir: Path, judge_model: str,
                  repeats: int, grader_backend: str) -> list[float | None]:
    """Grade one seed `repeats` times; return the score from each pass."""
    from .grader import grade_task
    scores: list[float | None] = []
    for _ in range(repeats):
        if grader_backend == "codex":
            from .codex_grader import grade_task_codex
            g = grade_task_codex(task_dir=task_dir, run_task_dir=run_task_dir,
                                 judge_model=judge_model)
        else:
            g = grade_task(task_dir=task_dir, run_task_dir=run_task_dir,
                           judge_model=judge_model)
        scores.append(g.get("total_score") if g.get("status") == "ok" else None)
    return scores


def regrade_run(*, run_dir: Path, judge_model: str, repeats: int = 3,
                grader_backend: str = "llm", only: list[str] | None = None,
                concurrency: int = 6) -> list[dict]:
    """Grade every gradable seed `repeats` times and return per-task variance rows.

    Seeds are graded concurrently (distinct dirs — safe); the `repeats` regrades
    of one seed run sequentially (they share the seed dir). Writes per-seed
    scores to <seed>/grades.json and the report to <run_dir>/variance_report.json.
    """
    from concurrent.futures import ThreadPoolExecutor

    run_dir = Path(run_dir)
    manifest = Manifest.read(run_dir / "manifest.json")
    tier_dir = Path(manifest.task_root) / manifest.tier

    by_task: dict[str, dict[int, list[float | None]]] = {}
    jobs: list[tuple[str, int, Path]] = []
    for row in manifest.tasks:
        if only and row.task_id not in only:
            continue
        by_task.setdefault(row.task_id, {})
        run_task_dir = run_dir / "tasks" / row.task_id / f"seed-{row.seed}"
        if row.status in ("error", "timeout", "smoke_fail"):
            by_task[row.task_id][row.seed] = [None] * repeats
        else:
            jobs.append((row.task_id, row.seed, run_task_dir))

    def _run_job(job: tuple[str, int, Path]):
        tid, seed, rtd = job
        scores = _grade_seed_n(
            task_dir=tier_dir / tid, run_task_dir=rtd,
            judge_model=judge_model, repeats=repeats, grader_backend=grader_backend)
        (rtd / "grades.json").write_text(json.dumps(
            {"judge_model": judge_model, "grader_backend": grader_backend,
             "scores": scores}, indent=2))
        return tid, seed, scores

    if jobs:
        with ThreadPoolExecutor(max_workers=max(1, concurrency)) as ex:
            for tid, seed, scores in ex.map(_run_job, jobs):
                by_task[tid][seed] = scores

    rows: list[dict] = [task_stats(tid, seeds) for tid, seeds in by_task.items()]

    rows.sort(key=lambda r: (_SEVERITY_RANK[r["severity"]],
                             -(r.get("max_within_seed_range") or 0)))
    report = {
        "run_id": manifest.run_id, "judge_model": judge_model,
        "grader_backend": grader_backend, "repeats": repeats,
        "n_tasks": len(rows), "n_flagged": len(select_flagged(rows)),
        "tasks": rows,
    }
    (run_dir / "variance_report.json").write_text(json.dumps(report, indent=2))
    return rows


def progressive_mark(*, run_dir: Path, judge_model: str, repeats: int = 3,
                     grader_backend: str = "llm", concurrency: int = 6) -> tuple[list[dict], list[dict]]:
    """Incrementally mark tasks whose every seed has finished, without waiting
    for the whole run. Merges into `variance_report_progressive.{json,md}` so the
    marking exists and grows during the benchmark (and survives a late run death).

    Returns (newly_marked_rows, all_rows). A task is graded once all
    `manifest.seeds` of its seeds have a manifest row (i.e. completed). Already
    marked tasks are skipped (idempotent across repeated calls).
    """
    from concurrent.futures import ThreadPoolExecutor

    run_dir = Path(run_dir)
    manifest = Manifest.read(run_dir / "manifest.json")
    expected = manifest.seeds
    tier_dir = Path(manifest.task_root) / manifest.tier

    prog_json = run_dir / "variance_report_progressive.json"
    existing = json.loads(prog_json.read_text()).get("tasks", []) if prog_json.exists() else []
    marked = {r["task_id"] for r in existing}

    rows_by_task: dict[str, list] = {}
    for row in manifest.tasks:
        rows_by_task.setdefault(row.task_id, []).append(row)

    ready = [(tid, rows) for tid, rows in rows_by_task.items()
             if tid not in marked and len(rows) >= expected]

    seedmap: dict[str, dict[int, list[float | None]]] = {}
    jobs: list[tuple[str, int, Path]] = []
    for tid, rows in ready:
        seedmap[tid] = {}
        for row in rows:
            rtd = run_dir / "tasks" / tid / f"seed-{row.seed}"
            if row.status in ("error", "timeout", "smoke_fail"):
                seedmap[tid][row.seed] = [None] * repeats
            else:
                jobs.append((tid, row.seed, rtd))

    def _job(j):
        tid, seed, rtd = j
        scores = _grade_seed_n(task_dir=tier_dir / tid, run_task_dir=rtd,
                               judge_model=judge_model, repeats=repeats, grader_backend=grader_backend)
        (rtd / "grades.json").write_text(json.dumps(
            {"judge_model": judge_model, "grader_backend": grader_backend, "scores": scores}, indent=2))
        return tid, seed, scores

    if jobs:
        with ThreadPoolExecutor(max_workers=max(1, concurrency)) as ex:
            for tid, seed, scores in ex.map(_job, jobs):
                seedmap[tid][seed] = scores

    new_rows = [task_stats(tid, seedmap[tid]) for tid, _ in ready]
    all_rows = sorted(existing + new_rows,
                      key=lambda r: (_SEVERITY_RANK[r["severity"]], -(r.get("max_within_seed_range") or 0)))
    report = {
        "run_id": manifest.run_id, "judge_model": judge_model,
        "grader_backend": grader_backend, "repeats": repeats, "progressive": True,
        "n_tasks_marked": len(all_rows), "n_flagged": len(select_flagged(all_rows)),
        "tasks": all_rows,
    }
    prog_json.write_text(json.dumps(report, indent=2))
    (run_dir / "variance_report_progressive.md").write_text(
        render_marking_md(all_rows, run_id=manifest.run_id, judge_model=judge_model, repeats=repeats))
    return new_rows, all_rows


def render_marking_md(rows: list[dict], *, run_id: str, judge_model: str, repeats: int) -> str:
    """Human-readable marking: a ranked table flagging the brittle rubrics."""
    flagged = select_flagged(rows)
    out = [f"# Rubric variance audit — `{run_id}`", ""]
    out.append(f"- judge: `{judge_model}`  |  regrades per seed: {repeats}")
    out.append(f"- tasks audited: {len(rows)}  |  **flagged (brittle): {len(flagged)}**")
    out.append("")
    out.append("Severity: **severe** = the same answer regrades across >=2 bands; "
               "**moderate** = grades span >=2 bands across seeds. Flagged = severe or moderate.")
    out.append("")
    out.append("| task | severity | within-seed range | overall range | mean | distinct | seed scores |")
    out.append("|---|---|---:|---:|---:|---:|---|")
    for r in sorted(rows, key=lambda x: (_SEVERITY_RANK[x["severity"]],
                                         -(x.get("max_within_seed_range") or 0))):
        mark = "**" if r["flagged"] else ""
        ss = "; ".join(f"{k}:{v}" for k, v in r["seed_scores"].items())
        mean = "—" if r["mean"] is None else f"{r['mean']:.2f}"
        wr = "—" if r["max_within_seed_range"] is None else f"{r['max_within_seed_range']:.0f}"
        orr = "—" if r["overall_range"] is None else f"{r['overall_range']:.0f}"
        out.append(f"| {mark}{r['task_id']}{mark} | {r['severity']} | {wr} | {orr} | "
                   f"{mean} | {r['distinct_scores']} | {ss} |")
    return "\n".join(out) + "\n"
