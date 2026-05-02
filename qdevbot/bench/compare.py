"""Manifest-vs-manifest comparison and markdown rendering for `bench compare`."""
from __future__ import annotations

from pathlib import Path
from statistics import mean, pstdev
from typing import Optional

from .manifest import Manifest, TaskRow


def _round3(x: float) -> float:
    return round(x, 3)


def _seed_score(row: TaskRow) -> Optional[float]:
    """Return graded total_score if smoke_pass + grade.status=ok; else None."""
    if row.status != "smoke_pass":
        return None
    g = row.grade
    if not g or g.get("status") != "ok":
        return None
    s = g.get("total_score")
    return float(s) if s is not None else None


def _task_aggregate(rows: list[TaskRow]) -> dict:
    """Return {mean, stdev, raw_mean, smoke_str} for one task's seeds."""
    scores = [s for s in (_seed_score(r) for r in rows) if s is not None]
    smoke_passes = sum(1 for r in rows if r.status == "smoke_pass")
    raw = mean(scores) if scores else None
    sd = pstdev(scores) if len(scores) >= 2 else (0.0 if scores else None)
    return {
        "mean": _round3(raw) if raw is not None else None,
        "stdev": _round3(sd) if sd is not None else None,
        "raw_mean": raw,
        "smoke_str": f"{smoke_passes}/{len(rows)}",
    }


def _format_delta(delta: float) -> str:
    sign = "+" if delta >= 0 else ""
    body = f"{sign}{delta:.2f}"
    return f"**{body}**" if abs(delta) >= 1.0 else body


def compare_runs(run_a_dir: Path, run_b_dir: Path) -> dict:
    """Build a structured comparison of two runs.

    Note on summary means: `summary["mean_a"]` and `summary["mean_b"]` are
    computed only over tasks that have at least one graded seed in BOTH runs.
    Tasks graded in only one run still appear in `rows` (with `delta=None`)
    but do not contribute to the summary mean. This keeps the across-task
    comparison apples-to-apples.
    """
    run_a_dir = Path(run_a_dir)
    run_b_dir = Path(run_b_dir)
    a = Manifest.read(run_a_dir / "manifest.json")
    b = Manifest.read(run_b_dir / "manifest.json")

    tasks = sorted({t.task_id for t in a.tasks} | {t.task_id for t in b.tasks})

    rows = []
    means_a, means_b = [], []
    for tid in tasks:
        rows_a = [r for r in a.tasks if r.task_id == tid]
        rows_b = [r for r in b.tasks if r.task_id == tid]
        agg_a = _task_aggregate(rows_a)
        agg_b = _task_aggregate(rows_b)
        delta = None
        if agg_a["raw_mean"] is not None and agg_b["raw_mean"] is not None:
            delta = _round3(agg_b["raw_mean"] - agg_a["raw_mean"])
            means_a.append(agg_a["raw_mean"])
            means_b.append(agg_b["raw_mean"])
        rows.append({
            "task_id": tid,
            "mean_a": agg_a["mean"],
            "stdev_a": agg_a["stdev"],
            "mean_b": agg_b["mean"],
            "stdev_b": agg_b["stdev"],
            "delta": delta,
            "smoke_a": agg_a["smoke_str"],
            "smoke_b": agg_b["smoke_str"],
        })

    raw_summary_a = mean(means_a) if means_a else None
    raw_summary_b = mean(means_b) if means_b else None
    summary_mean_a = _round3(raw_summary_a) if raw_summary_a is not None else None
    summary_mean_b = _round3(raw_summary_b) if raw_summary_b is not None else None
    summary_delta = _round3(raw_summary_b - raw_summary_a) if (raw_summary_a is not None and raw_summary_b is not None) else None

    smoke_a_total = sum(1 for r in a.tasks if r.status == "smoke_pass")
    smoke_b_total = sum(1 for r in b.tasks if r.status == "smoke_pass")

    return {
        "runA": {"run_id": a.run_id, "model": a.model,
                 "qdevbot_commit": a.qdevbot_commit, "seeds": a.seeds, "note": a.note},
        "runB": {"run_id": b.run_id, "model": b.model,
                 "qdevbot_commit": b.qdevbot_commit, "seeds": b.seeds, "note": b.note},
        "rows": rows,
        "summary": {
            "mean_a": summary_mean_a,
            "mean_b": summary_mean_b,
            "delta": summary_delta,
            "smoke_a_total": smoke_a_total,
            "smoke_b_total": smoke_b_total,
            "task_count_a": len(a.tasks),
            "task_count_b": len(b.tasks),
        },
    }


def render_markdown(comparison: dict, *, cross_harness: dict[str, dict] | None = None) -> str:
    """Render compare_runs() output as a markdown report.

    If `cross_harness` is provided ({task_id: {median, best, n}}), an extra
    column appears between runB score and Δ.
    """
    a, b, rows, s = comparison["runA"], comparison["runB"], comparison["rows"], comparison["summary"]

    def header_line(label: str, run: dict) -> str:
        commit = (run["qdevbot_commit"] or "?")[:7]
        note = f' — note: "{run["note"]}"' if run["note"] else ""
        return f'- {label}: `{run["run_id"]}` ({run["model"]}, harness {commit}, seeds={run["seeds"]}){note}'

    if cross_harness:
        header = "| task | runA score | runB score | xharness median (n) | xharness best | Δ | smoke A | smoke B |"
        sep = "|---|---|---|---|---|---|---|---|"
    else:
        header = "| task | runA score | runB score | Δ | smoke A | smoke B |"
        sep = "|---|---|---|---|---|---|"

    lines = [
        "# Bench compare",
        "",
        header_line("runA", a),
        header_line("runB", b),
        "",
        header,
        sep,
    ]
    for row in rows:
        ma = (f'{row["mean_a"]:.2f} ± {row["stdev_a"]:.2f}'
              if row["mean_a"] is not None else "—")
        mb = (f'{row["mean_b"]:.2f} ± {row["stdev_b"]:.2f}'
              if row["mean_b"] is not None else "—")
        delta = _format_delta(row["delta"]) if row["delta"] is not None else "—"
        if cross_harness:
            xh = cross_harness.get(row["task_id"])
            xh_median = f'{xh["median"]:.2f} (n={xh["n"]})' if xh else "—"
            xh_best = f'{xh["best"]:.2f}' if xh else "—"
            lines.append(f'| {row["task_id"]} | {ma} | {mb} | {xh_median} | {xh_best} | {delta} | {row["smoke_a"]} | {row["smoke_b"]} |')
        else:
            lines.append(f'| {row["task_id"]} | {ma} | {mb} | {delta} | {row["smoke_a"]} | {row["smoke_b"]} |')
    lines.append("")

    if s["mean_a"] is not None and s["mean_b"] is not None:
        n_compared = sum(1 for r in rows if r["delta"] is not None)
        n_total = len(rows)
        scope_note = "" if n_compared == n_total else f" (over {n_compared}/{n_total} mutually-graded tasks)"
        lines.append(
            f'Mean across tasks{scope_note}: {s["mean_a"]:.2f} → {s["mean_b"]:.2f} '
            f'({_format_delta(s["delta"])}), '
            f'smoke pass-rate: {s["smoke_a_total"]}/{s["task_count_a"]} → '
            f'{s["smoke_b_total"]}/{s["task_count_b"]}.'
        )
    else:
        lines.append("Mean across tasks: insufficient graded data on one side.")

    if cross_harness:
        beats = sum(
            1 for r in rows
            if r["mean_b"] is not None and cross_harness.get(r["task_id"])
            and r["mean_b"] > cross_harness[r["task_id"]]["median"]
        )
        underperforms = sum(
            1 for r in rows
            if r["mean_b"] is not None and cross_harness.get(r["task_id"])
            and r["mean_b"] < cross_harness[r["task_id"]]["median"]
        )
        lines += [
            "",
            "## Cross-harness",
            f"- Tasks where runB beat the median: {beats}",
            f"- Tasks where runB underperformed median: {underperforms}",
        ]

    return "\n".join(lines) + "\n"
