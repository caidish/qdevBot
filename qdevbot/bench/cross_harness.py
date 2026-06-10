"""Load qdevbench's pre-computed cross-harness grades and join with our run.

Source: `<QDEVBENCH_ROOT>/responses_silver/grades_silver.csv/all_grades.csv`,
schema: task_id,run_id,score,letter_grade,graded_at,grading_model,feedback.

The run_id encodes the harness name in its leading underscore-segment
(e.g., `claude-code_claude-haiku-4-5_..._20260326_140334` → `claude-code`).
"""
from __future__ import annotations

import csv
import json
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from statistics import median


REL_GRADES_CSV = Path("responses_silver") / "grades_silver.csv" / "all_grades.csv"


def _harness_of(run_id: str) -> str:
    """First underscore-segment of the run_id is the harness identifier."""
    return run_id.split("_", 1)[0] if run_id else "?"


def load_reference_grades(*, qdevbench_root: Path) -> dict[str, dict]:
    """Return {task_id: {n, n_harnesses, median, best, max_score}}.

    Returns an empty dict (with a stderr warning) when the corpus is absent —
    we never want a missing reference to block the report.
    """
    qdevbench_root = Path(qdevbench_root)
    csv_path = qdevbench_root / REL_GRADES_CSV
    if not csv_path.exists():
        print(f"WARNING: cross-harness corpus not found at {csv_path}", file=sys.stderr)
        return {}

    rows: dict[str, list[tuple[float, str]]] = {}   # task_id -> [(score, harness)]
    with csv_path.open(newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            try:
                score = float(r["score"])
            except (TypeError, ValueError):
                continue
            tid = r["task_id"]
            rows.setdefault(tid, []).append((score, _harness_of(r["run_id"])))

    out: dict[str, dict] = {}
    for tid, entries in rows.items():
        scores = [s for s, _ in entries]
        harnesses = {h for _, h in entries}
        out[tid] = {
            "n": len(scores),
            "n_harnesses": len(harnesses),
            "median": float(median(scores)),
            "best": float(max(scores)),
            "max_score": 4.0,   # qdevbench rubric is /4
        }
    return out


def write_cache(*, run_dir: Path, qdevbench_root: Path, grades: dict[str, dict]) -> Path:
    """Persist the join result so `report` can re-render without re-scanning upstream."""
    cache = {
        "loaded_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "qdevbench_root": str(qdevbench_root),
        "tasks": grades,
    }
    p = run_dir / "cross_harness.json"
    p.write_text(json.dumps(cache, indent=2), encoding="utf-8")
    return p


def read_cache(run_dir: Path) -> dict[str, dict]:
    """Read cross_harness.json; return {} if absent."""
    p = run_dir / "cross_harness.json"
    if not p.exists():
        return {}
    return json.loads(p.read_text(encoding="utf-8")).get("tasks", {})
