"""Tests for qdevbot.bench.baseline."""
from __future__ import annotations
import json
from pathlib import Path

from qdevbot.bench.manifest import Manifest, TaskRow


def _make_run(runs_root: Path, run_id: str, *, finished: bool, tasks: list[TaskRow]) -> Path:
    rd = runs_root / run_id
    rd.mkdir(parents=True)
    m = Manifest(
        run_id=run_id, tier="silver", task_root="/repo/benchmark",
        qdevbot_commit=None, model="m",
        started_at="2026-05-01T00:00:00Z",
        finished_at="2026-05-01T01:00:00Z" if finished else None,
        parallel=1, seeds=1, note=None,
        tasks=tasks,
    )
    m.write(rd / "manifest.json")
    return rd


def _ok_grade() -> dict:
    return {"status": "ok", "total_score": 3.0, "max_score": 4.0, "percentage": 75.0,
            "judge_model": "gpt-5.2", "graded_at": "2026-05-01T00:00:00Z"}


def test_baseline_picks_most_recent_qualifying_run(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run

    runs_root = tmp_path / "runs"
    runs_root.mkdir()

    # Run 1: older, all tasks present + smoke_pass + ok grade + finished. Qualifies.
    _make_run(runs_root, "run_2026-04-30_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])

    # Run 2: newer, all tasks present + smoke_pass + ok grade + finished. Qualifies and is more recent.
    _make_run(runs_root, "run_2026-05-01_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])

    chosen = find_baseline_run(runs_root, {"A"})
    assert chosen == "run_2026-05-01_120000_silver"


def test_baseline_skips_unfinished_runs(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run

    runs_root = tmp_path / "runs"
    runs_root.mkdir()

    _make_run(runs_root, "run_2026-04-30_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])
    _make_run(runs_root, "run_2026-05-01_120000_silver", finished=False, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])

    # Newer run is not finished → falls back to older one.
    assert find_baseline_run(runs_root, {"A"}) == "run_2026-04-30_120000_silver"


def test_baseline_skips_runs_missing_required_task(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run

    runs_root = tmp_path / "runs"
    runs_root.mkdir()

    # Older run has both A and B graded.
    _make_run(runs_root, "run_2026-04-30_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
        TaskRow(task_id="B", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])
    # Newer run only has A.
    _make_run(runs_root, "run_2026-05-01_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])

    # Current task set is {A, B}; newer run lacks B → falls back to older.
    assert find_baseline_run(runs_root, {"A", "B"}) == "run_2026-04-30_120000_silver"


def test_baseline_returns_none_when_no_run_qualifies(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run

    runs_root = tmp_path / "runs"
    runs_root.mkdir()

    # All seeds errored — no graded ok seeds.
    _make_run(runs_root, "run_2026-05-01_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="error", reward=0, duration_seconds=0.0,
                exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
    ])

    assert find_baseline_run(runs_root, {"A"}) is None


def test_baseline_returns_none_when_runs_root_does_not_exist(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run
    assert find_baseline_run(tmp_path / "missing", {"A"}) is None
