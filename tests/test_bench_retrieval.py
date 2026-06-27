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
    # traces is translated into qdevbench's event schema (event_type/data) so the
    # extractor's parse_tool_calls re-derives the real count (the 0/0/4 grading-bug fix).
    assert isinstance(payload["traces"], list)
    assert payload["traces"][0]["event_type"] == "tool_call"
    assert payload["traces"][0]["data"]["tool_name"] == "instrmcp"


def test_traces_are_parseable_by_qdevbench_extractor(tmp_path: Path):
    """Regression for the 0/0/4 grading bug: agent_result['traces'] must be in the
    event schema qdevbench's ResultExtractor re-parses (parse_tool_calls). Our raw
    tool_start/tool_end events were invisible to it → execution_summary showed 0 tool
    calls → the judge scored real work as 'fabricated'. The translated traces must
    yield the real tool-call count from qdevbench's own parser."""
    from qdevbot.bench.retrieval import build_agent_result
    from qdevbench.extraction.parsers import parse_tool_calls

    seed_dir = _make_seed_dir(tmp_path)  # trace has 1 tool_start/tool_end (instrmcp)
    payload = build_agent_result(seed_dir, task_id="QDB_X", model="m")

    tool_calls = parse_tool_calls(payload["traces"])
    assert len(tool_calls) == 1
    assert tool_calls[0].tool_name_raw == "instrmcp"


def test_build_agent_result_prefers_final_response_txt(tmp_path: Path):
    """When the entrypoint wrote a clean final_response.txt, the grader uses it
    instead of the noisy agent.log (issue #14)."""
    from qdevbot.bench.retrieval import build_agent_result
    seed_dir = _make_seed_dir(tmp_path)
    artifacts = seed_dir / "artifacts"
    # Production agent.log is interleaved entrypoint lines + JSON envelope.
    (artifacts / "agent.log").write_text(
        "[entrypoint] Running qdevbot -m\n"
        '{\n  "status": "completed",\n  "response": "envelope answer"\n}\n'
        "[entrypoint] FAIL reward=0\n"
    )
    (artifacts / "final_response.txt").write_text("clean recovered answer")
    payload = build_agent_result(seed_dir, task_id="QDB_X", model="m")
    assert payload["final_response"] == "clean recovered answer"


def test_build_agent_result_falls_back_to_log_without_final_response(tmp_path: Path):
    """No final_response.txt → keep the existing agent.log extraction behavior."""
    from qdevbot.bench.retrieval import build_agent_result
    seed_dir = _make_seed_dir(tmp_path)  # agent.log is pure-JSON envelope here
    payload = build_agent_result(seed_dir, task_id="QDB_X", model="m")
    assert "ν≈2" in payload["final_response"]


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
