from pathlib import Path
import json

from qdevbot.bench.traces import parse_trace, summarize_trace


def test_parse_trace_handles_well_formed(tmp_path: Path):
    p = tmp_path / "trace.jsonl"
    events = [
        {"t": 1.0, "type": "agent_start", "model": "m"},
        {"t": 2.0, "type": "tool_start", "name": "instrmcp", "args_bytes": 10, "call_id": "c1"},
        {"t": 5.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 3000, "result_bytes": 200},
        {"t": 6.0, "type": "agent_end", "status": "completed"},
    ]
    p.write_text("\n".join(json.dumps(e) for e in events) + "\n")
    parsed = parse_trace(p)
    assert len(parsed) == 4
    assert parsed[0]["type"] == "agent_start"


def test_parse_trace_tolerates_malformed_lines(tmp_path: Path):
    p = tmp_path / "trace.jsonl"
    p.write_text(
        '{"t": 1.0, "type": "agent_start"}\n'
        'this is not json\n'
        '{"t": 2.0, "type": "agent_end"}\n'
    )
    parsed = parse_trace(p)
    assert len(parsed) == 2
    assert [e["type"] for e in parsed] == ["agent_start", "agent_end"]


def test_summarize_trace_counts_tools_and_durations(tmp_path: Path):
    p = tmp_path / "trace.jsonl"
    events = [
        {"t": 0.0, "type": "agent_start", "model": "m"},
        {"t": 1.0, "type": "tool_start", "name": "bash", "args_bytes": 5, "call_id": "c1"},
        {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000, "result_bytes": 50},
        {"t": 3.0, "type": "tool_start", "name": "instrmcp", "args_bytes": 5, "call_id": "c2"},
        {"t": 6.0, "type": "tool_end", "call_id": "c2", "ok": False, "latency_ms": 3000, "result_bytes": 0},
        {"t": 6.5, "type": "agent_end", "status": "completed"},
    ]
    p.write_text("\n".join(json.dumps(e) for e in events) + "\n")
    s = summarize_trace(parse_trace(p))
    assert s["total_tool_calls"] == 2
    assert s["tool_errors"] == 1
    assert s["tool_calls_by_name"] == {"bash": 1, "instrmcp": 1}
    assert s["total_tool_latency_ms"] == 4000


def test_parse_trace_missing_file_returns_empty():
    assert parse_trace(Path("/nonexistent/path.jsonl")) == []
