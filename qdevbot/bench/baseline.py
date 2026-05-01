"""Baseline auto-discovery for `qdevbot-bench checkpoint`.

Picks the most recent qualifying run from a runs root. A run qualifies if:
  1. Every task in `current_task_set` is present in the run's manifest.
  2. For every such task, at least one seed has status=smoke_pass AND grade.status=ok.
  3. The run's manifest finished_at is set (run wasn't aborted).
"""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from .manifest import Manifest


def find_baseline_run(runs_root: Path, current_task_set: set[str]) -> Optional[str]:
    """Return the run_id of the most recent qualifying baseline, or None."""
    runs_root = Path(runs_root)
    if not runs_root.exists():
        return None

    candidates: list[tuple[str, Manifest]] = []
    for run_dir in sorted(runs_root.iterdir(), reverse=True):
        if not run_dir.is_dir():
            continue
        manifest_path = run_dir / "manifest.json"
        if not manifest_path.exists():
            continue
        try:
            m = Manifest.read(manifest_path)
        except (KeyError, TypeError, ValueError):
            # Old-format manifest without required fields → not a candidate.
            continue
        if m.finished_at is None:
            continue
        present_tasks = {r.task_id for r in m.tasks}
        if not current_task_set.issubset(present_tasks):
            continue
        # For each required task, at least one seed must be smoke_pass + ok-graded.
        ok_per_task = {tid: False for tid in current_task_set}
        for r in m.tasks:
            if r.task_id not in current_task_set:
                continue
            if r.status == "smoke_pass" and r.grade and r.grade.get("status") == "ok":
                ok_per_task[r.task_id] = True
        if all(ok_per_task.values()):
            candidates.append((run_dir.name, m))

    if not candidates:
        return None
    # Sorted by reverse name above; run_ids encode timestamps so name-sort = time-sort.
    return candidates[0][0]
