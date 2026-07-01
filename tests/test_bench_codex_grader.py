"""Tests for the sandboxed agentic codex grader (qdevbot.bench.codex_grader).

The codex grader runs an agentic judge (codex / gpt-5.5-high) inside a docker
sandbox that can load the reference CSV and verify physics claims. These tests
cover the host-side glue — model resolution, verdict parsing, grade-dir prep,
and the grade.json mapping — with the docker subprocess mocked.
"""
from __future__ import annotations
import json
from pathlib import Path

import pytest

from qdevbot.bench.codex_grader import (
    _resolve_codex_model,
    _parse_codex_verdict,
    _aggregate_scores,
    _prepare_grade_dir,
    grade_task_codex,
)


def _make_task_dir(tmp_path: Path, tid: str = "QDB_X") -> Path:
    td = tmp_path / "silver" / tid
    (td / ".data").mkdir(parents=True)
    (td / ".data" / "task.json").write_text(json.dumps({
        "id": tid, "prompt": "p", "answer": "a",
        "evaluation_criteria": "ec", "rubrics": "the rubric markdown",
    }))
    (td / ".data" / f"{tid}_Bare.csv").write_text("z,f\n0,113\n9,0.02\n")
    return td


def _make_run_task_dir(tmp_path: Path) -> Path:
    rtd = tmp_path / "run" / "tasks" / "QDB_X" / "seed-0"
    (rtd / "artifacts").mkdir(parents=True)
    (rtd / "artifacts" / "final_response.txt").write_text("the agent's measured conclusion")
    (rtd / "summary").mkdir()
    (rtd / "summary" / "execution_summary.json").write_text('{"tool_calls_count": 12}')
    return rtd


# --- model/effort resolution ------------------------------------------------

def test_resolve_codex_model_defaults_to_gpt55_high():
    assert _resolve_codex_model(None) == ("gpt-5.5", "high")
    assert _resolve_codex_model("codex") == ("gpt-5.5", "high")


def test_resolve_codex_model_parses_model_and_effort():
    assert _resolve_codex_model("codex/gpt-5.5-high") == ("gpt-5.5", "high")
    assert _resolve_codex_model("codex/gpt-5.5-xhigh") == ("gpt-5.5", "xhigh")
    # no trailing effort token -> default effort
    assert _resolve_codex_model("codex/gpt-5.5") == ("gpt-5.5", "high")


# --- verdict parsing --------------------------------------------------------

def test_parse_codex_verdict_clean_json():
    score, reasoning = _parse_codex_verdict('{"score": 3, "reasoning": "ok"}')
    assert score == 3 and reasoning == "ok"


def test_parse_codex_verdict_strips_code_fences():
    score, reasoning = _parse_codex_verdict('```json\n{"score": 0, "reasoning": "wrong sign"}\n```')
    assert score == 0 and reasoning == "wrong sign"


def test_parse_codex_verdict_rejects_unparseable():
    with pytest.raises(ValueError):
        _parse_codex_verdict("not json at all")
    with pytest.raises(ValueError):
        _parse_codex_verdict('{"reasoning": "no score"}')


# --- self-consistency aggregation -------------------------------------------

def test_aggregate_scores_median():
    assert _aggregate_scores([4, 0, 4]) == 4.0          # odd: true median
    assert _aggregate_scores([0, 2, 4]) == 2.0
    assert _aggregate_scores([4]) == 4.0
    # even count: conservative lower median (don't round a split up)
    assert _aggregate_scores([2, 4]) == 2.0
    assert _aggregate_scores([0, 4]) == 0.0


# --- grade dir preparation --------------------------------------------------

def test_prepare_grade_dir_copies_needed_files(tmp_path: Path):
    task_dir = _make_task_dir(tmp_path)
    run_task_dir = _make_run_task_dir(tmp_path)
    dest = tmp_path / "grade"

    _prepare_grade_dir(task_dir=task_dir, run_task_dir=run_task_dir, dest=dest)

    assert (dest / "task.json").exists()
    assert json.loads((dest / "task.json").read_text())["rubrics"] == "the rubric markdown"
    assert (dest / "response.txt").read_text() == "the agent's measured conclusion"
    # reference CSV copied under data/
    assert (dest / "data" / "QDB_X_Bare.csv").exists()
    # execution summary carried over
    assert (dest / "summary" / "execution_summary.json").exists()
    # codex output dir created
    assert (dest / "out").is_dir()


# --- end-to-end orchestration (docker mocked) -------------------------------

def test_grade_task_codex_happy_path(tmp_path: Path, monkeypatch):
    task_dir = _make_task_dir(tmp_path)
    run_task_dir = _make_run_task_dir(tmp_path)

    import qdevbot.bench.codex_grader as cg

    def fake_run(*, grade_dir, model, effort, image, auth_json):
        assert model == "gpt-5.5" and effort == "high"
        (Path(grade_dir) / "out").mkdir(parents=True, exist_ok=True)
        (Path(grade_dir) / "out" / "last_message.json").write_text(
            '{"score": 4, "reasoning": "matches the +113 at z=0 sign reversal"}')
        class _CP:  # noqa: N801
            returncode = 0
            stderr = ""
        return _CP()

    monkeypatch.setattr(cg, "_run_codex_container", fake_run)

    grade = grade_task_codex(task_dir=task_dir, run_task_dir=run_task_dir,
                             judge_model="codex/gpt-5.5-high")

    assert grade["status"] == "ok"
    assert grade["total_score"] == 4.0
    assert grade["max_score"] == 4.0
    assert grade["percentage"] == 100.0
    assert "sign reversal" in grade["feedback"]
    assert grade["judge_model"] == "codex/gpt-5.5-high"
    assert grade["grader_backend"] == "codex"
    # grade.json persisted into the seed dir
    assert (run_task_dir / "grade.json").exists()
    assert json.loads((run_task_dir / "grade.json").read_text())["total_score"] == 4.0


def test_grade_task_codex_majority_vote(tmp_path: Path, monkeypatch):
    """samples>1 runs N independent grader containers and reports the median —
    averaging out the boundary coin-flip that destabilizes single-shot grades."""
    task_dir = _make_task_dir(tmp_path)
    run_task_dir = _make_run_task_dir(tmp_path)

    import qdevbot.bench.codex_grader as cg

    scores_by_sample = {0: 0, 1: 4, 2: 4}   # median = 4

    def fake_run(*, grade_dir, model, effort, image, auth_json):
        i = int(Path(grade_dir).name.split("-")[1])
        out = Path(grade_dir) / "out"
        out.mkdir(parents=True, exist_ok=True)
        (out / "last_message.json").write_text(
            json.dumps({"score": scores_by_sample[i], "reasoning": f"sample {i}"}))
        class _CP:  # noqa: N801
            returncode = 0
            stderr = ""
        return _CP()

    monkeypatch.setattr(cg, "_run_codex_container", fake_run)

    grade = grade_task_codex(task_dir=task_dir, run_task_dir=run_task_dir,
                             judge_model="codex/gpt-5.5-high", samples=3)

    assert grade["status"] == "ok"
    assert grade["total_score"] == 4.0
    assert sorted(grade["votes"]) == [0, 4, 4]
    assert grade["samples"] == 3
    assert "votes=" in grade["feedback"]


def test_grade_task_codex_records_error_on_container_failure(tmp_path: Path, monkeypatch):
    task_dir = _make_task_dir(tmp_path)
    run_task_dir = _make_run_task_dir(tmp_path)

    import qdevbot.bench.codex_grader as cg

    def fake_run(*, grade_dir, model, effort, image, auth_json):
        class _CP:  # noqa: N801
            returncode = 1
            stderr = "codex: connection refused"
        return _CP()   # writes no last_message.json

    monkeypatch.setattr(cg, "_run_codex_container", fake_run)

    grade = grade_task_codex(task_dir=task_dir, run_task_dir=run_task_dir,
                             judge_model="codex/gpt-5.5-high")

    assert grade["status"] == "error"
    assert "connection refused" in grade["error"] or "verdict" in grade["error"].lower()
    assert grade["grader_backend"] == "codex"
