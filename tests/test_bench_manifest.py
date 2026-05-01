"""Tests for qdevbot.bench.manifest."""
from __future__ import annotations
import json
from pathlib import Path

from qdevbot.bench.manifest import Manifest, TaskRow, Summary


def test_taskrow_roundtrip():
    row = TaskRow(
        task_id="QDB_11I1RKMGG",
        seed=2,
        status="smoke_pass",
        reward=1,
        duration_seconds=599.0,
        exit_code=0,
        db_count=3,
        png_count=2,
        trace_path="tasks/QDB_11I1RKMGG/seed-2/trace.jsonl",
        grade=None,
    )
    d = row.to_dict()
    assert d["task_id"] == "QDB_11I1RKMGG"
    assert d["seed"] == 2
    assert d["status"] == "smoke_pass"
    assert TaskRow.from_dict(d) == row


def test_manifest_summary_counts():
    rows = [
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0, exit_code=0, db_count=1, png_count=1, trace_path=None, grade=None),
        TaskRow(task_id="B", seed=0, status="smoke_fail", reward=0, duration_seconds=2.0, exit_code=1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="C", seed=0, status="error",      reward=0, duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="D", seed=0, status="timeout",    reward=0, duration_seconds=900.0, exit_code=124, db_count=0, png_count=0, trace_path=None, grade=None),
    ]
    summary = Summary.from_rows(rows)
    assert summary.total == 4
    assert summary.smoke_pass == 1
    assert summary.smoke_fail == 1
    assert summary.error == 1
    assert summary.timeout == 1


def test_manifest_write_read_roundtrip(tmp_path: Path):
    m = Manifest(
        run_id="run_x",
        tier="silver",
        task_root="/repo/benchmark",
        qdevbot_commit="def",
        model="m",
        started_at="2026-05-01T00:00:00Z",
        finished_at=None,
        parallel=1,
        seeds=3,
        note="baseline before retrieval",
        tasks=[],
    )
    path = tmp_path / "manifest.json"
    m.write(path)
    loaded = Manifest.read(path)
    assert loaded.run_id == "run_x"
    assert loaded.task_root == "/repo/benchmark"
    assert loaded.seeds == 3
    assert loaded.note == "baseline before retrieval"
    assert loaded.tasks == []


def test_upsert_keys_on_task_id_and_seed():
    m = Manifest(run_id="r", tier="silver", task_root="/t",
                 qdevbot_commit=None, model="m",
                 started_at="2026-05-01T00:00:00Z", finished_at=None,
                 parallel=1, seeds=3)
    row_a0 = TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1,
                     duration_seconds=1.0, exit_code=0, db_count=1, png_count=0,
                     trace_path=None, grade=None)
    row_a1 = TaskRow(task_id="A", seed=1, status="error", reward=0,
                     duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0,
                     trace_path=None, grade=None)
    row_a0_updated = TaskRow(task_id="A", seed=0, status="smoke_fail", reward=0,
                             duration_seconds=2.0, exit_code=1, db_count=0, png_count=0,
                             trace_path=None, grade=None)
    m.upsert(row_a0)
    m.upsert(row_a1)
    assert len(m.tasks) == 2         # seed=0 and seed=1 are distinct rows
    m.upsert(row_a0_updated)
    assert len(m.tasks) == 2         # same seed=0 replaced, not appended
    assert m.tasks[0] == row_a0_updated


def test_resume_filter_skips_completed_task_seed_pairs():
    """Resume keys on (task_id, seed); only error/timeout pairs (or missing pairs) re-run."""
    from qdevbot.bench.manifest import resume_filter

    existing_rows = [
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0, exit_code=0, db_count=1, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="A", seed=1, status="error",      reward=0, duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="B", seed=0, status="smoke_fail", reward=0, duration_seconds=1.0, exit_code=1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="B", seed=1, status="timeout",    reward=0, duration_seconds=900.0, exit_code=124, db_count=0, png_count=0, trace_path=None, grade=None),
    ]
    requested = [("A", 0), ("A", 1), ("B", 0), ("B", 1), ("C", 0)]
    to_run = resume_filter(requested, existing_rows)
    # A/0 (smoke_pass) and B/0 (smoke_fail) kept; A/1 (error), B/1 (timeout), C/0 (missing) re-run.
    assert to_run == [("A", 1), ("B", 1), ("C", 0)]
