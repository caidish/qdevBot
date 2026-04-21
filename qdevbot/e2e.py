"""
Docker-based end-to-end benchmark runner for qdevBot.

Wraps `docker/run.sh` so callers can launch the agent + instrMCP sidecar
and get a structured result back, instead of parsing shell output.

Example:

    from qdevbot import run_e2e
    result = run_e2e()
    assert result.reward == 1
    print(result.artifacts)
"""

from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass, field
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parent.parent
DOCKER_DIR = REPO_ROOT / "docker"
ARTIFACTS_DIR = DOCKER_DIR / "artifacts"


@dataclass
class E2EResult:
    """Outcome of a single `docker/run.sh` invocation."""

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
    Run the Docker E2E harness (`docker/run.sh`) and return a parsed result.

    Prerequisites handled by `run.sh` itself: `docker/.env` must exist and
    `qdevbench-sidecar-base:latest` must be available. See `docker/README.md`.

    Args:
        timeout_seconds: hard cap on the full docker compose run (build +
            sidecar startup + agent work). Default 25 min.

    Returns:
        E2EResult. reward is 0 on failure, 1 on smoke success.
    """
    subprocess.run(
        ["./run.sh"],
        cwd=DOCKER_DIR,
        timeout=timeout_seconds,
        check=False,
    )

    reward_file = ARTIFACTS_DIR / "reward.txt"
    result_file = ARTIFACTS_DIR / "result.json"

    reward = int(reward_file.read_text().strip()) if reward_file.exists() else 0
    result_json = json.loads(result_file.read_text()) if result_file.exists() else None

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
