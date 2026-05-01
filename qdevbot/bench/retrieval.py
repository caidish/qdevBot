"""Translate per-seed qdevbot artifacts into qdevbench's `summary/` layout.

qdevbench's `ExtractedRunGrader.grade_run(run_dir)` requires a `summary/`
subdir with at minimum `execution_summary.json` (with `task_id`) and
`final_response.md`. qdevbench's own `ResultExtractor.extract_run(run_dir)`
produces this layout from a single `agent_result.json` file. We synthesize
that JSON from our per-seed artifacts (`result.json` + `agent.log` +
`trace.jsonl`), then delegate to `ResultExtractor`.

This module is the bridge between qdevbot's per-seed output and qdevbench's
grading pipeline. Code analysis quality (Stage 1 of the two-stage grader)
is initially limited by what our trace events expose; richer code
extraction is a future improvement (Task 6d).
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

try:
    from qdevbench.extraction import ResultExtractor   # type: ignore[import-not-found]
except ImportError:
    ResultExtractor = None  # type: ignore[assignment, misc]


def _read_json_or(path: Path, default: dict) -> dict:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text())
    except (json.JSONDecodeError, OSError):
        return default


def _parse_trace(trace_path: Path) -> list[dict]:
    if not trace_path.exists():
        return []
    events: list[dict] = []
    for line in trace_path.read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return events


def _extract_final_response(agent_log_path: Path) -> str:
    """qdevbot -m mode writes JSON to stdout; pull the response field if present.

    Falls back to the raw log text if it doesn't parse as JSON or lacks a
    `response` key.
    """
    if not agent_log_path.exists():
        return ""
    text = agent_log_path.read_text()
    if not text.strip():
        return ""
    try:
        data = json.loads(text)
        if isinstance(data, dict) and "response" in data:
            return str(data["response"])
    except json.JSONDecodeError:
        pass
    return text


def build_agent_result(seed_run_dir: Path, *, task_id: str, model: str) -> dict[str, Any]:
    """Synthesize the agent_result.json shape qdevbench's extractor consumes.

    The shape mirrors qdevbench's expected schema (see
    qdevbench/extraction/extractor.py): task_id, agent_type, model, success,
    final_response, traces (list of event dicts), tool_calls_count, turns,
    duration_seconds, error.
    """
    seed_run_dir = Path(seed_run_dir)
    artifacts = seed_run_dir / "artifacts"
    result_data = _read_json_or(artifacts / "result.json", {})
    events = _parse_trace(seed_run_dir / "trace.jsonl")
    final_response = _extract_final_response(artifacts / "agent.log")

    return {
        "task_id": task_id,
        "agent_type": "qdevbot",
        "model": model,
        "success": int(result_data.get("exit_code", 1)) == 0,
        "final_response": final_response,
        "traces": events,
        "tool_calls_count": sum(1 for e in events if e.get("type") == "tool_start"),
        "turns": sum(1 for e in events if e.get("type") == "message_end"),
        "duration_seconds": float(result_data.get("duration_seconds", 0.0)),
        "error": result_data.get("error"),
    }


def write_summary(seed_run_dir: Path, *, task_id: str, model: str) -> Path:
    """Produce the per-seed `summary/` directory qdevbench's grader expects.

    Writes `agent_result.json` to `seed_run_dir`, then invokes
    `ResultExtractor.extract_run(seed_run_dir)` to populate `summary/`.

    Returns the path to the produced `summary/` directory.

    Raises ImportError if qdevbench is not installed.
    """
    seed_run_dir = Path(seed_run_dir)
    if ResultExtractor is None:
        raise ImportError("qdevbench is not installed (pip install qdevbot[bench])")

    payload = build_agent_result(seed_run_dir, task_id=task_id, model=model)
    (seed_run_dir / "agent_result.json").write_text(json.dumps(payload, indent=2))

    extractor = ResultExtractor()
    extractor.extract_run(seed_run_dir)
    return seed_run_dir / "summary"
