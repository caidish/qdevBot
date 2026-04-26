"""Single-task and batch runners for the benchmark harness.

The single-task runner shells out to docker/run_one.sh. The batch runner
(added in a later task) wraps this in a thread pool with slot allocation.
"""
from __future__ import annotations

import json
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .instructions import generate_instruction_files
from .manifest import TaskRow

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
RUN_ONE_SH = REPO_ROOT / "docker" / "run_one.sh"


def compose_project_name(run_id: str, slot_id: int) -> str:
    """Compose project names: lowercase, [a-z0-9_-]+."""
    sanitized = re.sub(r"[^a-z0-9_-]", "-", run_id.lower())
    return f"qdevbot-bench-{sanitized}-s{slot_id}"


@dataclass
class RunOneResult:
    row: TaskRow
    artifacts_dir: Path
    trace_path: Path


def _classify(reward_path: Path, returncode: int) -> str:
    """Map (returncode, reward) to a TaskStatus."""
    if returncode == 124:                           # timeout(1) sentinel
        return "timeout"
    if not reward_path.exists():
        return "error"
    reward = reward_path.read_text().strip()
    if reward == "1":
        return "smoke_pass"
    if reward == "0":
        return "smoke_fail"
    return "error"


def _parse_reward(reward_path: Path) -> int:
    """Read reward.txt as 0 or 1; return 0 on missing or non-numeric content."""
    if not reward_path.exists():
        return 0
    try:
        val = int(reward_path.read_text().strip())
    except ValueError:
        return 0
    return val if val in (0, 1) else 0


def run_one_task(
    *,
    task_dir: Path,
    task_id: str,
    run_dir: Path,
    slot_id: int,
    run_id: str,
    timeout_sec: int,
) -> RunOneResult:
    """Run a single task end-to-end. Caller is responsible for writing the
    resulting TaskRow into the manifest.
    """
    task_run_dir = run_dir / "tasks" / task_id
    artifacts_dir = task_run_dir / "artifacts"
    instructions_dir = task_run_dir
    trace_file = task_run_dir / "trace.jsonl"

    artifacts_dir.mkdir(parents=True, exist_ok=True)
    generate_instruction_files(task_dir, instructions_dir)

    project = compose_project_name(run_id, slot_id)

    cmd = [
        "bash", str(RUN_ONE_SH),
        "--task-dir", str(task_dir),
        "--task-id", task_id,
        "--instructions-dir", str(instructions_dir),
        "--artifacts-dir", str(artifacts_dir),
        "--trace-file", str(trace_file),
        "--project", project,
        "--timeout-sec", str(timeout_sec),
    ]
    proc = subprocess.run(cmd, check=False)

    reward_path = artifacts_dir / "reward.txt"
    result_path = artifacts_dir / "result.json"
    status = _classify(reward_path, proc.returncode)

    result_data: dict = {}
    if result_path.exists():
        try:
            result_data = json.loads(result_path.read_text())
        except json.JSONDecodeError:
            result_data = {}

    reward = _parse_reward(reward_path)

    row = TaskRow(
        task_id=task_id,
        status=status,
        reward=reward,
        duration_seconds=float(result_data.get("duration_seconds", 0.0)),
        exit_code=int(result_data.get("exit_code", proc.returncode)),
        db_count=int(result_data.get("db_count", 0)),
        png_count=int(result_data.get("png_count", 0)),
        trace_path=str(trace_file.relative_to(run_dir)) if trace_file.exists() else None,
        grade=None,
    )
    return RunOneResult(row=row, artifacts_dir=artifacts_dir, trace_path=trace_file)
