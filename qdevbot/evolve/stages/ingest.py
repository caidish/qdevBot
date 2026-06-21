"""Ingest stage: normalize a qdevbot-bench seed dir into a RunBundle."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from ..patterns import ToolCall


@dataclass
class RunBundle:
    seed_dir: str
    run_dir: str
    run_id: Optional[str]
    task_id: str
    seed: int
    status: Optional[str]
    reward: Optional[int]
    duration_seconds: Optional[float]
    exit_code: Optional[int]
    db_count: Optional[int]
    png_count: Optional[int]
    model: Optional[str]
    qdevbot_commit: Optional[str]
    agent_start_t: Optional[float]
    agent_end_t: Optional[float]
    calls: list[ToolCall] = field(default_factory=list)

    def to_legacy_run_dict(self) -> dict:
        """The dict shape analyze_run.py's --format json used (minus `calls`)."""
        return {
            "seed_dir": self.seed_dir, "run_dir": self.run_dir, "run_id": self.run_id,
            "task_id": self.task_id, "seed": self.seed, "status": self.status,
            "reward": self.reward, "duration_seconds": self.duration_seconds,
            "exit_code": self.exit_code, "db_count": self.db_count,
            "png_count": self.png_count, "model": self.model,
            "qdevbot_commit": self.qdevbot_commit,
            "agent_start_t": self.agent_start_t, "agent_end_t": self.agent_end_t,
        }


def _find_json_end(text: str) -> int:
    depth = 0
    in_str = False
    esc = False
    for i, ch in enumerate(text):
        if esc:
            esc = False
            continue
        if ch == "\\" and in_str:
            esc = True
            continue
        if ch == '"':
            in_str = not in_str
            continue
        if in_str:
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i + 1
    return -1


def _regex_extract_tool_calls(log_text: str) -> list[dict]:
    out = []
    pattern = re.compile(
        r'\{\s*"id":\s*"([^"]+)",\s*"name":\s*"([^"]+)",\s*"args":\s*"((?:[^"\\]|\\.)*)",'
        r'\s*"result":\s*"((?:[^"\\]|\\.)*)",\s*"isError":\s*(true|false),'
        r'\s*"duration_ms":\s*(\d+)\s*\}',
        re.DOTALL,
    )
    for m in pattern.finditer(log_text):
        out.append({
            "id": m.group(1), "name": m.group(2),
            "args": m.group(3).encode().decode("unicode_escape"),
            "result": m.group(4).encode().decode("unicode_escape"),
            "isError": m.group(5) == "true", "duration_ms": int(m.group(6)),
        })
    return out


def ingest_bench_run(seed_dir: Path) -> RunBundle:
    seed_dir = Path(seed_dir)
    artifacts = seed_dir / "artifacts"
    trace_path = seed_dir / "trace.jsonl"
    log_path = artifacts / "agent.log"
    if not trace_path.exists():
        raise FileNotFoundError(f"trace.jsonl missing at {trace_path}")
    if not log_path.exists():
        raise FileNotFoundError(f"artifacts/agent.log missing at {log_path}")

    run_dir = seed_dir.parent.parent.parent  # seed-N → task_id → tasks → run_dir
    manifest_path = run_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    task_id = seed_dir.parent.name
    seed = int(seed_dir.name.removeprefix("seed-")) if seed_dir.name.startswith("seed-") else 0
    row = next((r for r in manifest.get("tasks", [])
                if r.get("task_id") == task_id and r.get("seed") == seed), {})

    events = []
    for line in trace_path.read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue

    call_times: dict[str, dict[str, float]] = {}
    for e in events:
        cid = e.get("call_id")
        if not cid:
            continue
        if e.get("type") == "tool_start":
            call_times.setdefault(cid, {})["t_start"] = e["t"]
        elif e.get("type") == "tool_end":
            call_times.setdefault(cid, {})["t_end"] = e["t"]

    log_text = log_path.read_text()
    json_start = log_text.find('{\n  "status":')
    if json_start < 0:
        json_start = log_text.find("{\n    \"status\":")
    if json_start < 0:
        m = re.search(r'\{\s*"status"', log_text)
        json_start = m.start() if m else -1
    tool_calls_raw: list[dict] = []
    if json_start >= 0:
        snippet = log_text[json_start:]
        end_idx = _find_json_end(snippet)
        if end_idx > 0:
            try:
                payload = json.loads(snippet[:end_idx])
                tool_calls_raw = payload.get("tool_calls", []) or []
            except json.JSONDecodeError:
                tool_calls_raw = []
    if not tool_calls_raw:
        tool_calls_raw = _regex_extract_tool_calls(log_text)

    agent_start_t = next((e["t"] for e in events if e.get("type") == "agent_start"), None)
    agent_end_t = next((e["t"] for e in events if e.get("type") == "agent_end"), None)
    calls: list[ToolCall] = []
    for tc in tool_calls_raw:
        cid = tc.get("id", "")
        ct = call_times.get(cid, {})
        calls.append(ToolCall(
            call_id=cid, name=tc.get("name", ""),
            args_str=tc.get("args", ""), result_str=tc.get("result", ""),
            is_error=bool(tc.get("isError", False)),
            duration_ms=int(tc.get("duration_ms", 0)),
            t_start=ct.get("t_start"), t_end=ct.get("t_end"),
        ))

    return RunBundle(
        seed_dir=str(seed_dir), run_dir=str(run_dir), run_id=manifest.get("run_id"),
        task_id=task_id, seed=seed, status=row.get("status"), reward=row.get("reward"),
        duration_seconds=row.get("duration_seconds"), exit_code=row.get("exit_code"),
        db_count=row.get("db_count"), png_count=row.get("png_count"),
        model=manifest.get("model"), qdevbot_commit=manifest.get("qdevbot_commit"),
        agent_start_t=agent_start_t, agent_end_t=agent_end_t, calls=calls,
    )


def find_latest_seed_dir(runs_root: Path) -> Path:
    runs_root = Path(runs_root)
    if not runs_root.exists():
        raise FileNotFoundError(f"runs root not found: {runs_root}")
    runs = sorted([d for d in runs_root.iterdir() if d.is_dir()], reverse=True)
    for run in runs:
        tasks_dir = run / "tasks"
        if not tasks_dir.exists():
            continue
        for task in sorted(tasks_dir.iterdir()):
            for seed in sorted(task.iterdir()):
                if (seed / "artifacts" / "agent.log").exists():
                    return seed
    raise FileNotFoundError(f"no run under {runs_root} has artifacts/agent.log")
