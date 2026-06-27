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
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .traces import parse_trace as _parse_trace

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


def _epoch_to_iso(value: Any) -> str | None:
    """Epoch seconds (float/int) → the ISO form qdevbench's parse_timestamp accepts."""
    if not isinstance(value, (int, float)):
        return None
    try:
        return datetime.fromtimestamp(value, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    except (ValueError, OverflowError, OSError):
        return None


def _to_qdevbench_traces(events: list[dict]) -> list[dict]:
    """Translate qdevbot trace events into the schema qdevbench's ResultExtractor re-parses.

    qdevbench's `parse_tool_calls` (extractor.py) dispatches on `event_type` and never
    recognizes our native `tool_start`/`tool_end` events, so the execution summary it
    builds reports 0 tool calls — which makes the LLM judge score genuine work as
    "fabricated" (the 0/0/4 grading bug). We map our tool events onto qdevbench's
    agent-agnostic `tool_call`/`tool_result` shape; placing `tool_name` under `data`
    also makes `detect_agent_type` classify the run as "gemini", whose tool path parses
    these natively. (Not Harbor — our path is `ResultExtractor.extract_run`.)
    """
    out: list[dict] = []
    for e in events:
        etype = e.get("type")
        ts = _epoch_to_iso(e.get("t") if e.get("t") is not None else e.get("ts"))
        if etype == "tool_start":
            out.append({
                "event_type": "tool_call",
                "timestamp": ts,
                "data": {
                    "tool_name": e.get("name", ""),
                    "parameters": e.get("args") or {},
                    "tool_id": e.get("call_id"),
                },
            })
        elif etype == "tool_end":
            out.append({
                "event_type": "tool_result",
                "timestamp": ts,
                "data": {
                    "tool_id": e.get("call_id"),
                    "output": e.get("result_preview"),
                    "is_error": not e.get("ok", True),
                },
            })
    return out


def _extract_final_response(agent_log_path: Path) -> str:
    """Return agent.log text, with a synthetic-format JSON shortcut.

    In production, `agent.log` is the docker entrypoint's tee'd output:
    multi-line text starting with `[entrypoint]` lines, so the JSON branch
    below never fires and we return the raw text. The JSON branch exists
    for synthetic test fixtures and a future cleaner per-seed log format.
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
    # The entrypoint recovers the agent's clean answer into final_response.txt
    # (issue #14); prefer it over re-parsing the noisy agent.log.
    final_response_txt = artifacts / "final_response.txt"
    if final_response_txt.exists() and final_response_txt.read_text().strip():
        final_response = final_response_txt.read_text()
    else:
        final_response = _extract_final_response(artifacts / "agent.log")

    raw_exit = result_data.get("exit_code", 1)
    success = int(raw_exit if raw_exit is not None else 1) == 0

    return {
        "task_id": task_id,
        "agent_type": "qdevbot",
        "model": model,
        "success": success,
        "final_response": final_response,
        # Translate to qdevbench's event schema so its extractor re-parses the real
        # tool-call count (raw tool_start/tool_end events parse to 0 — the 0/0/4 bug).
        "traces": _to_qdevbench_traces(events),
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

    # Upstream ResultExtractor writes to ``output_base / task_id / run_dir.name``.
    # qdevbot's seed dir layout is ``.../tasks/<task_id>/seed-<n>``, so passing
    # ``seed_run_dir.parent.parent`` (== ``.../tasks``) plus the seed-N name as
    # run_dir lands the output back at seed_run_dir itself — which is what the
    # grader expects for ``summary/``.
    extractor = ResultExtractor(output_base=seed_run_dir.parent.parent, overwrite=True)
    extractor.extract_run(seed_run_dir)
    return seed_run_dir / "summary"
