"""Tests for qdevbot.bench.manifest."""
from __future__ import annotations
import json
from pathlib import Path

from qdevbot.bench.manifest import Manifest, TaskRow, Summary


def test_taskrow_roundtrip():
    row = TaskRow(
        task_id="QDB_11I1RKMGG",
        status="smoke_pass",
        reward=1,
        duration_seconds=599.0,
        exit_code=0,
        db_count=3,
        png_count=2,
        trace_path="tasks/QDB_11I1RKMGG/trace.jsonl",
        grade=None,
    )
    d = row.to_dict()
    assert d["task_id"] == "QDB_11I1RKMGG"
    assert d["status"] == "smoke_pass"
    assert TaskRow.from_dict(d) == row


def test_manifest_summary_counts():
    rows = [
        TaskRow(task_id="A", status="smoke_pass", reward=1, duration_seconds=1.0, exit_code=0, db_count=1, png_count=1, trace_path=None, grade=None),
        TaskRow(task_id="B", status="smoke_fail", reward=0, duration_seconds=2.0, exit_code=1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="C", status="error", reward=0, duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="D", status="timeout", reward=0, duration_seconds=900.0, exit_code=124, db_count=0, png_count=0, trace_path=None, grade=None),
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
        qdevbench_root="/q",
        qdevbench_commit="abc",
        qdevbot_commit="def",
        model="m",
        started_at="2026-04-26T00:00:00Z",
        finished_at=None,
        parallel=1,
        tasks=[],
    )
    path = tmp_path / "manifest.json"
    m.write(path)
    loaded = Manifest.read(path)
    assert loaded.run_id == "run_x"
    assert loaded.tier == "silver"
    assert loaded.tasks == []


def test_resume_filter_skips_completed_tasks():
    """Resume re-runs only error/timeout tasks (or tasks missing from manifest)."""
    from qdevbot.bench.manifest import resume_filter

    existing_rows = [
        TaskRow(task_id="A", status="smoke_pass", reward=1, duration_seconds=1.0, exit_code=0, db_count=1, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="B", status="smoke_fail", reward=0, duration_seconds=1.0, exit_code=1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="C", status="error", reward=0, duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="D", status="timeout", reward=0, duration_seconds=900.0, exit_code=124, db_count=0, png_count=0, trace_path=None, grade=None),
    ]
    requested = ["A", "B", "C", "D", "E"]
    to_run = resume_filter(requested, existing_rows)
    # A and B are kept as-is; C, D, and missing E are re-run.
    assert to_run == ["C", "D", "E"]
