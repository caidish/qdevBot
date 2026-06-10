"""
Docker-based end-to-end benchmark runner for qdevBot.

Launches the agent + instrMCP sidecar through Docker Compose and returns a
structured result instead of requiring callers to parse shell output.

Example:

    from qdevbot import run_e2e
    result = run_e2e()
    assert result.reward == 1
    print(result.artifacts)
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

from .bench.instructions import generate_instruction_files
from .bench.runner import run_compose_task

REPO_ROOT = Path(__file__).resolve().parent.parent
DOCKER_DIR = REPO_ROOT / "docker"
ARTIFACTS_DIR = DOCKER_DIR / "artifacts"


@dataclass
class E2EResult:
    """Outcome of a single Docker E2E invocation."""

    reward: int
    exit_code: int
    duration_seconds: float
    db_files: list[Path] = field(default_factory=list)
    png_files: list[Path] = field(default_factory=list)
    notebook: Path | None = None
    agent_log: Path | None = None
    result_json: dict | None = None


def run_e2e(timeout_seconds: int = 1500) -> E2EResult:
    """
    Run the Docker E2E harness and return a parsed result.

    Prerequisites: `docker/.env` must exist and
    `qdevbench-sidecar-base:latest` must be available. See `docker/README.md`.

    Args:
        timeout_seconds: hard cap on the full docker compose run (build +
            sidecar startup + agent work). Default 25 min.

    Returns:
        E2EResult. reward is 0 on failure, 1 on smoke success.
    """
    task_id = "QDB_11I1RKMGG"
    task_dir = REPO_ROOT / "benchmark" / "silver" / task_id
    if not task_dir.is_dir():
        raise FileNotFoundError(f"task dir not found: {task_dir}")

    instr_dir = ARTIFACTS_DIR / "instructions"
    trace_file = ARTIFACTS_DIR / "trace.jsonl"
    generate_instruction_files(task_dir, instr_dir)
    run_compose_task(
        task_dir=task_dir,
        task_id=task_id,
        instructions_dir=instr_dir,
        artifacts_dir=ARTIFACTS_DIR,
        trace_file=trace_file,
        project="qdevbot-phase27-smoke",
        timeout_sec=timeout_seconds,
    )

    reward_file = ARTIFACTS_DIR / "reward.txt"
    result_file = ARTIFACTS_DIR / "result.json"

    reward = int(reward_file.read_text(encoding="utf-8").strip()) if reward_file.exists() else 0
    result_json = json.loads(result_file.read_text(encoding="utf-8")) if result_file.exists() else None

    return E2EResult(
        reward=reward,
        exit_code=int(result_json.get("exit_code", -1)) if result_json else -1,
        duration_seconds=float(result_json.get("duration_seconds", 0.0)) if result_json else 0.0,
        db_files=sorted(ARTIFACTS_DIR.glob("*.db")),
        png_files=sorted(ARTIFACTS_DIR.glob("*.png")),
        notebook=next(iter(ARTIFACTS_DIR.glob("*.ipynb")), None),
        agent_log=ARTIFACTS_DIR / "agent.log" if (ARTIFACTS_DIR / "agent.log").exists() else None,
        result_json=result_json,
    )
