"""JSONL trace file helpers.

Trace events are emitted by the qdevBot Node process when QDEVBOT_TRACE_FILE
is set (or when the default `~/.qdevbot/traces/<id>.jsonl` is writable). One
JSON object per line. Unknown event types are tolerated — consumers should
treat the type field as a discriminator, not an exhaustive enum.
"""
from __future__ import annotations

import json
from collections import Counter
from pathlib import Path
from typing import Any


def parse_trace(path: Path) -> list[dict[str, Any]]:
    """Parse a JSONL trace file. Tolerates malformed lines and missing files."""
    if not Path(path).exists():
        return []
    out: list[dict[str, Any]] = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out


def summarize_trace(events: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute roll-up stats over a parsed trace."""
    tool_starts = [e for e in events if e.get("type") == "tool_start"]
    tool_ends = [e for e in events if e.get("type") == "tool_end"]
    by_name = Counter(e.get("name", "?") for e in tool_starts)
    return {
        "total_tool_calls": len(tool_starts),
        "tool_errors": sum(1 for e in tool_ends if not e.get("ok", True)),
        "tool_calls_by_name": dict(by_name),
        "total_tool_latency_ms": sum(int(e.get("latency_ms", 0)) for e in tool_ends),
    }
