from __future__ import annotations
from pathlib import Path
from unittest.mock import MagicMock, patch
import json

from qdevbot.bench.grader import grade_task, grade_run
from qdevbot.bench.manifest import Manifest, TaskRow


def _make_task_dir(tmp_path: Path, tid: str) -> Path:
    td = tmp_path / tid
    (td / ".data").mkdir(parents=True)
    (td / ".data" / "task.json").write_text(json.dumps({
        "id": tid,
        "prompt": "p",
        "answer": "the answer",
        "evaluation_criteria": "ec",
        "rubrics": "the rubric markdown",
    }))
    return td


def test_grade_task_calls_qdevbench_and_writes_grade_json(tmp_path: Path):
    task_dir = _make_task_dir(tmp_path, "QDB_X")
    run_task_dir = tmp_path / "runtask"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("agent output transcript")

    fake_grader_instance = MagicMock()
    fake_result = MagicMock()
    fake_result.total_score = 3.0
    fake_result.max_score = 4.0
    fake_result.percentage = 75.0
    fake_result.criteria_scores = {}
    fake_result.overall_feedback = "ok"
    fake_result.strengths = []
    fake_result.suggestions = []
    fake_result.error = None
    fake_grader_instance.grade_response.return_value = fake_result

    with patch("qdevbot.bench.grader.LLMGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="gpt-5.2")

    assert grade["status"] == "ok"
    assert grade["total_score"] == 3.0
    assert grade["max_score"] == 4.0
    assert grade["percentage"] == 75.0
    assert grade["judge_model"] == "gpt-5.2"
    assert (run_task_dir / "grade.json").exists()


def test_grade_task_records_error_on_grader_exception(tmp_path: Path):
    task_dir = _make_task_dir(tmp_path, "QDB_Y")
    run_task_dir = tmp_path / "runtask"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("transcript")

    fake_grader_instance = MagicMock()
    fake_grader_instance.grade_response.side_effect = RuntimeError("judge unavailable")

    with patch("qdevbot.bench.grader.LLMGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="x")

    assert grade["status"] == "error"
    assert "judge unavailable" in grade["error"]


def test_grade_task_records_error_when_qdevbench_unavailable(tmp_path: Path):
    """If qdevbench is not installed, grading returns an error record, not a crash."""
    task_dir = _make_task_dir(tmp_path, "QDB_Z")
    run_task_dir = tmp_path / "runtask"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("transcript")

    with patch("qdevbot.bench.grader.LLMGrader", None):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="x")

    assert grade["status"] == "error"
    assert "ImportError" in grade["error"] or "qdevbench" in grade["error"]


def test_grade_run_skips_error_status_tasks(tmp_path: Path):
    qdb_root = tmp_path / "qdevbench"
    bench_silver = qdb_root / "benchmark_silver"
    for tid in ["A", "B"]:
        _make_task_dir(bench_silver, tid)

    run_dir = tmp_path / "run"
    (run_dir / "tasks" / "A" / "artifacts").mkdir(parents=True)
    (run_dir / "tasks" / "A" / "agent.log").write_text("ok")
    (run_dir / "tasks" / "B").mkdir(parents=True)

    m = Manifest(
        run_id="run_x", tier="silver", qdevbench_root=str(qdb_root),
        qdevbench_commit=None, qdevbot_commit=None, model="m",
        started_at="2026-04-26T00:00:00Z", finished_at=None, parallel=1,
        tasks=[
            TaskRow(task_id="A", status="smoke_pass", reward=1, duration_seconds=1.0,
                    exit_code=0, db_count=1, png_count=0, trace_path=None, grade=None),
            TaskRow(task_id="B", status="error", reward=0, duration_seconds=0.0,
                    exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        ],
    )
    m.write(run_dir / "manifest.json")

    fake_grader_instance = MagicMock()
    fake_result = MagicMock(total_score=4.0, max_score=4.0, percentage=100.0,
                           criteria_scores={}, overall_feedback="", strengths=[],
                           suggestions=[], error=None)
    fake_grader_instance.grade_response.return_value = fake_result

    with patch("qdevbot.bench.grader.LLMGrader", return_value=fake_grader_instance):
        m2 = grade_run(run_dir=run_dir, judge_model="x")

    a = next(t for t in m2.tasks if t.task_id == "A")
    b = next(t for t in m2.tasks if t.task_id == "B")
    assert a.grade is not None and a.grade["status"] == "ok"
    assert b.grade is not None and b.grade["status"] == "skipped"
