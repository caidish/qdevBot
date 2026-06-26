"""Tests for docker/agent/extract_response.py — the smoke-gate response parser.

The agent container's entrypoint must recover the agent's final answer from the
interleaved agent.log (entrypoint lines + [tool:start] lines + the CLI's final
JSON envelope) so analysis-only tasks that produce no .db/.png can still pass
the smoke gate. See issue #14.
"""
import importlib.util
from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent
_SPEC = importlib.util.spec_from_file_location(
    "extract_response", _REPO / "docker" / "agent" / "extract_response.py"
)
_MOD = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_MOD)
extract_response = _MOD.extract_response


def test_extracts_response_from_real_analysis_log():
    log = (_REPO / "tests" / "fixtures" / "agent_log_analysis_task.log").read_text()
    resp = extract_response(log)
    # The agent's actual final answer is recovered.
    assert "damping-like spin-orbit" in resp
    assert "xi ~ 0.06" in resp
    # It is substantial enough to clear a 200-byte smoke gate.
    assert len(resp.encode()) >= 200
    # And it is the clean answer, not the surrounding log noise.
    assert "[entrypoint]" not in resp
    assert "[tool:start]" not in resp
    assert '"tool_calls"' not in resp


def test_returns_empty_when_no_envelope():
    assert extract_response("[entrypoint] just logs\nno json here\n") == ""


def test_returns_empty_for_blank_input():
    assert extract_response("") == ""


def test_picks_last_envelope_when_multiple():
    log = (
        '{\n  "status": "completed",\n  "response": "first"\n}\n'
        '[entrypoint] something\n'
        '{\n  "status": "completed",\n  "response": "second"\n}\n'
    )
    assert extract_response(log) == "second"


def test_ignores_trailing_entrypoint_lines_after_envelope():
    log = (
        '{\n  "status": "completed",\n  "response": "the answer"\n}\n'
        "[entrypoint] qdevbot exited with code 0 after 430s\n"
        "[entrypoint] FAIL reward=0\n"
    )
    assert extract_response(log) == "the answer"
