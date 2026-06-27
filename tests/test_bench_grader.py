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


def test_grade_task_calls_extracted_run_grader_and_maps_grade_report(tmp_path: Path):
    """grade_task writes summary/ via retrieval, then calls ExtractedRunGrader.grade_run."""
    task_dir = _make_task_dir(tmp_path, "QDB_X")
    run_task_dir = tmp_path / "runtask" / "tasks" / "QDB_X" / "seed-0"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text(json.dumps({"response": "answer"}))

    # Mock GradeReport: 0-4 integer score, max=4
    fake_score = MagicMock(value=3, max=4)
    fake_feedback = MagicMock(overall="ok feedback")
    fake_report = MagicMock(score=fake_score, feedback=fake_feedback)

    fake_grader_instance = MagicMock()
    fake_grader_instance.grade_run.return_value = fake_report

    fake_summary_path = run_task_dir / "summary"
    with patch("qdevbot.bench.grader.write_summary", return_value=fake_summary_path) as ws, \
         patch("qdevbot.bench.grader._install_streaming_shim"), \
         patch("qdevbot.bench.grader._LocalRubricGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="gpt-5.2")

    # write_summary was called with run_task_dir (positional), task_id, and model
    ws.assert_called_once()
    args, kwargs = ws.call_args
    assert args[0] == run_task_dir
    assert kwargs["task_id"] == "QDB_X"
    assert kwargs["model"] == "gpt-5.2"

    # ExtractedRunGrader.grade_run called with run dir (seed dir)
    fake_grader_instance.grade_run.assert_called_once_with(run_task_dir)

    # GradeReport mapped to our grade.json schema
    assert grade["status"] == "ok"
    assert grade["total_score"] == 3.0
    assert grade["max_score"] == 4.0
    assert grade["percentage"] == 75.0
    assert grade["feedback"] == "ok feedback"
    assert grade["judge_model"] == "gpt-5.2"
    assert (run_task_dir / "grade.json").exists()


def test_grade_task_records_error_on_grader_exception(tmp_path: Path):
    task_dir = _make_task_dir(tmp_path, "QDB_Y")
    run_task_dir = tmp_path / "runtask"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("transcript")

    fake_grader_instance = MagicMock()
    fake_grader_instance.grade_run.side_effect = RuntimeError("judge unavailable")

    with patch("qdevbot.bench.grader.write_summary"), \
         patch("qdevbot.bench.grader._install_streaming_shim"), \
         patch("qdevbot.bench.grader._LocalRubricGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="x")

    assert grade["status"] == "error"
    assert "judge unavailable" in grade["error"]


def test_grade_task_records_error_when_qdevbench_unavailable(tmp_path: Path):
    """If qdevbench is not installed, grading returns an error record, not a crash."""
    task_dir = _make_task_dir(tmp_path, "QDB_Z")
    run_task_dir = tmp_path / "runtask"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("transcript")

    with patch("qdevbot.bench.grader.ExtractedRunGrader", None), \
         patch("qdevbot.bench.grader.write_summary", lambda *a, **kw: None):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="x")

    assert grade["status"] == "error"
    assert "ImportError" in grade["error"] or "qdevbench" in grade["error"]


def test_grade_task_recovers_score_from_json_parse_failure_feedback(tmp_path: Path):
    task_dir = _make_task_dir(tmp_path, "QDB_LATEX")
    run_task_dir = tmp_path / "runtask" / "tasks" / "QDB_LATEX" / "seed-0"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("transcript")

    feedback = (
        'Grading failed: Failed to parse LLM response as JSON: {\n'
        '  "score": {\n'
        '    "value": 3,\n'
        '    "reasoning": "The response frames \\(V_D(d)\\) correctly"\n'
        "  }\n"
        "}"
    )
    fake_score = MagicMock(value=0, max=4)
    fake_feedback = MagicMock(overall=feedback)
    fake_report = MagicMock(score=fake_score, feedback=fake_feedback)

    fake_grader_instance = MagicMock()
    fake_grader_instance.grade_run.return_value = fake_report

    with patch("qdevbot.bench.grader.write_summary"), \
         patch("qdevbot.bench.grader._install_streaming_shim"), \
         patch("qdevbot.bench.grader._LocalRubricGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="gpt-5.2")

    assert grade["status"] == "ok"
    assert grade["total_score"] == 3.0
    assert grade["percentage"] == 75.0


def test_grade_run_skips_error_timeout_smoke_fail_tasks(tmp_path: Path):
    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B", "C"]:
        _make_task_dir(silver, tid)

    run_dir = tmp_path / "run"
    (run_dir / "tasks" / "A" / "seed-0" / "artifacts").mkdir(parents=True)
    (run_dir / "tasks" / "A" / "seed-0" / "agent.log").write_text("ok")
    (run_dir / "tasks" / "B" / "seed-0").mkdir(parents=True)
    (run_dir / "tasks" / "C" / "seed-0").mkdir(parents=True)

    m = Manifest(
        run_id="run_x", tier="silver", task_root=str(task_root),
        qdevbot_commit=None, model="m",
        started_at="2026-05-01T00:00:00Z", finished_at=None, parallel=1,
        seeds=1, note=None,
        tasks=[
            TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                    exit_code=0, db_count=1, png_count=0, trace_path=None, grade=None),
            TaskRow(task_id="B", seed=0, status="error", reward=0, duration_seconds=0.0,
                    exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
            TaskRow(task_id="C", seed=0, status="smoke_fail", reward=0, duration_seconds=5.0,
                    exit_code=0, db_count=0, png_count=0, trace_path=None, grade=None),
        ],
    )
    m.write(run_dir / "manifest.json")

    fake_score = MagicMock(value=4, max=4)
    fake_feedback = MagicMock(overall="")
    fake_report = MagicMock(score=fake_score, feedback=fake_feedback)

    fake_grader_instance = MagicMock()
    fake_grader_instance.grade_run.return_value = fake_report

    with patch("qdevbot.bench.grader.write_summary"), \
         patch("qdevbot.bench.grader._install_streaming_shim"), \
         patch("qdevbot.bench.grader._LocalRubricGrader", return_value=fake_grader_instance):
        m2 = grade_run(run_dir=run_dir, judge_model="x")

    a = next(t for t in m2.tasks if t.task_id == "A")
    b = next(t for t in m2.tasks if t.task_id == "B")
    c = next(t for t in m2.tasks if t.task_id == "C")
    assert a.grade is not None and a.grade["status"] == "ok"
    assert b.grade is not None and b.grade["status"] == "skipped"
    assert c.grade is not None and c.grade["status"] == "skipped"


def test_repair_json_escapes_handles_fences_and_latex():
    """Reasoning judges (deepseek) wrap JSON in ```json fences and write LaTeX with
    invalid escapes; the sanitizer must make both parseable without touching clean JSON."""
    from qdevbot.bench.grader import _repair_json_escapes
    fenced_latex = '```json\n{"score": {"value": 3, "reasoning": "map \\(R_{xx}\\) feature"}}\n```'
    assert json.loads(_repair_json_escapes(fenced_latex))["score"]["value"] == 3
    assert _repair_json_escapes('{"a": 1}') == '{"a": 1}'   # clean JSON untouched
    assert _repair_json_escapes(None) is None               # non-str passthrough
