"""Tests for qdevbot.bench.retrieval — translates per-seed artifacts to
qdevbench's agent_result.json shape and produces summary/ via ResultExtractor."""
from __future__ import annotations
import json
from pathlib import Path
from unittest.mock import patch, MagicMock

import pytest


def _make_seed_dir(tmp_path: Path) -> Path:
    """Build a fake seed-N/ dir with agent.log + trace.jsonl + result.json."""
    seed_dir = tmp_path / "tasks" / "QDB_X" / "seed-0"
    artifacts = seed_dir / "artifacts"
    artifacts.mkdir(parents=True)
    (artifacts / "result.json").write_text(json.dumps({
        "task_id": "QDB_X", "exit_code": 0,
        "duration_seconds": 12.5, "db_count": 1, "png_count": 1, "model": "test-model",
    }))
    (artifacts / "agent.log").write_text(json.dumps({
        "status": "completed",
        "response": "The R_xx feature near ν≈2 is field-dependent.",
    }))
    (seed_dir / "trace.jsonl").write_text(
        '{"type": "agent_start", "ts": 0}\n'
        '{"type": "tool_start", "name": "instrmcp", "ts": 1}\n'
        '{"type": "tool_end", "name": "instrmcp", "ts": 2}\n'
        '{"type": "message_end", "ts": 3}\n'
        '{"type": "agent_end", "ts": 4}\n'
    )
    return seed_dir


def test_build_agent_result_synthesizes_required_keys(tmp_path: Path):
    from qdevbot.bench.retrieval import build_agent_result
    seed_dir = _make_seed_dir(tmp_path)
    payload = build_agent_result(seed_dir, task_id="QDB_X", model="test-model")

    assert payload["task_id"] == "QDB_X"
    assert payload["agent_type"] == "qdevbot"
    assert payload["model"] == "test-model"
    assert payload["success"] is True
    assert "ν≈2" in payload["final_response"]
    assert payload["duration_seconds"] == 12.5
    # tool_calls_count counts tool_start events in trace
    assert payload["tool_calls_count"] == 1
    # turns counts message_end events
    assert payload["turns"] == 1
    # traces is the parsed trace event list
    assert isinstance(payload["traces"], list)
    assert payload["traces"][0]["type"] == "agent_start"


def test_build_agent_result_handles_missing_files(tmp_path: Path):
    from qdevbot.bench.retrieval import build_agent_result
    seed_dir = tmp_path / "empty"
    seed_dir.mkdir()
    payload = build_agent_result(seed_dir, task_id="QDB_E", model="m")
    # Missing result/log/trace → defaults, no crash
    assert payload["task_id"] == "QDB_E"
    assert payload["success"] is False         # default exit code is 1
    assert payload["final_response"] == ""
    assert payload["traces"] == []
    assert payload["duration_seconds"] == 0.0


def test_build_agent_result_handles_null_exit_code(tmp_path: Path):
    """A null exit_code in result.json should yield success=False, not TypeError."""
    from qdevbot.bench.retrieval import build_agent_result
    seed_dir = tmp_path / "seed"
    artifacts = seed_dir / "artifacts"
    artifacts.mkdir(parents=True)
    (artifacts / "result.json").write_text(json.dumps({"task_id": "Q", "exit_code": None}))
    payload = build_agent_result(seed_dir, task_id="Q", model="m")
    assert payload["success"] is False


def test_build_agent_result_prefers_clean_final_response_file(tmp_path: Path):
    from qdevbot.bench.retrieval import build_agent_result

    seed_dir = tmp_path / "tasks" / "QDB_X" / "seed-0"
    artifacts = seed_dir / "artifacts"
    artifacts.mkdir(parents=True)
    (artifacts / "result.json").write_text(json.dumps({
        "task_id": "QDB_X", "exit_code": 0, "duration_seconds": 1.0,
    }))
    (artifacts / "agent.log").write_text(
        '[entrypoint] Running qdevbot -m\n'
        '{"status": "completed", "response": "noisy log copy"}\n'
        '[entrypoint] Artifacts found: .db=0 .png=0 response_bytes=27\n'
    )
    (artifacts / "final_response.txt").write_text("Clean peak answer for grading.")
    (seed_dir / "trace.jsonl").write_text("")

    payload = build_agent_result(seed_dir, task_id="QDB_X", model="m")

    assert payload["final_response"] == "Clean peak answer for grading."


def test_write_summary_writes_agent_result_and_calls_extractor(tmp_path: Path):
    """write_summary writes agent_result.json then invokes ResultExtractor.extract_run."""
    from qdevbot.bench.retrieval import write_summary
    seed_dir = _make_seed_dir(tmp_path)

    fake_extractor = MagicMock()
    fake_extractor.extract_run = MagicMock(return_value=None)
    with patch("qdevbot.bench.retrieval.ResultExtractor", return_value=fake_extractor):
        summary_path = write_summary(seed_dir, task_id="QDB_X", model="test-model")

    # agent_result.json was written
    agent_result_path = seed_dir / "agent_result.json"
    assert agent_result_path.exists()
    payload = json.loads(agent_result_path.read_text())
    assert payload["task_id"] == "QDB_X"

    # ResultExtractor.extract_run was called with the seed dir
    fake_extractor.extract_run.assert_called_once_with(seed_dir)

    # Returned path points at the (would-be) summary dir
    assert summary_path == seed_dir / "summary"


def test_write_summary_raises_when_qdevbench_unavailable(tmp_path: Path):
    """If qdevbench is not importable, write_summary raises ImportError clearly."""
    from qdevbot.bench.retrieval import write_summary
    seed_dir = _make_seed_dir(tmp_path)
    with patch("qdevbot.bench.retrieval.ResultExtractor", None):
        with pytest.raises(ImportError, match="qdevbench"):
            write_summary(seed_dir, task_id="QDB_X", model="m")
