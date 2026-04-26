"""Unit tests for qdevbot.bench.runner — no real docker calls."""
from __future__ import annotations
from pathlib import Path
from unittest.mock import patch
import json

from qdevbot.bench.runner import (
    compose_project_name,
    run_one_task,
    RunOneResult,
)


def test_compose_project_name_is_unique_per_slot():
    a = compose_project_name("run_2026-04-26_120000_silver", 0)
    b = compose_project_name("run_2026-04-26_120000_silver", 1)
    assert a != b
    assert a.startswith("qdevbot-bench-")
    # Compose project names must be lowercase + restricted charset.
    assert a.islower()
    assert all(c.isalnum() or c in "-_" for c in a)


def test_run_one_task_reads_reward_and_result(tmp_path: Path):
    """run_one_task should shell out to run_one.sh and parse the artifact dir."""
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({
        "id": "QDB_TEST",
        "prompt": "do the thing",
    }))

    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def fake_subprocess_run(cmd, **kwargs):
        # Simulate run_one.sh: write reward + result to the artifacts dir
        # whose path we can extract from the --artifacts-dir flag.
        i = cmd.index("--artifacts-dir")
        adir = Path(cmd[i + 1])
        adir.mkdir(parents=True, exist_ok=True)
        (adir / "reward.txt").write_text("1\n")
        (adir / "result.json").write_text(json.dumps({
            "task_id": "QDB_TEST",
            "exit_code": 0,
            "duration_seconds": 12.5,
            "prompt_bytes": 100,
            "db_count": 1,
            "png_count": 1,
            "model": "m",
        }))
        (adir / "agent.log").write_text("...")
        # touch trace
        i = cmd.index("--trace-file")
        Path(cmd[i + 1]).parent.mkdir(parents=True, exist_ok=True)
        Path(cmd[i + 1]).write_text('{"type": "agent_start"}\n')

        class R:
            returncode = 0
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=fake_subprocess_run):
        result = run_one_task(
            task_dir=task_dir,
            task_id="QDB_TEST",
            run_dir=run_dir,
            slot_id=0,
            run_id="run_x",
            timeout_sec=900,
        )
    assert isinstance(result, RunOneResult)
    assert result.row.task_id == "QDB_TEST"
    assert result.row.status == "smoke_pass"
    assert result.row.reward == 1
    assert result.row.duration_seconds == 12.5
    assert result.row.db_count == 1
    assert result.row.trace_path == "tasks/QDB_TEST/trace.jsonl"


def test_run_one_task_records_error_on_subprocess_failure(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "Q", "prompt": "x"}))
    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def boom(cmd, **kwargs):
        class R:
            returncode = 2
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=boom):
        result = run_one_task(
            task_dir=task_dir, task_id="Q", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900,
        )
    assert result.row.status == "error"
    assert result.row.reward == 0


def test_run_one_task_handles_malformed_reward_file(tmp_path: Path):
    """A garbage reward.txt should yield reward=0, not a crash."""
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "Q", "prompt": "x"}))
    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def garbage_reward(cmd, **kwargs):
        i = cmd.index("--artifacts-dir")
        adir = Path(cmd[i + 1])
        adir.mkdir(parents=True, exist_ok=True)
        (adir / "reward.txt").write_text("not a number\n")
        class R:
            returncode = 0
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=garbage_reward):
        result = run_one_task(
            task_dir=task_dir, task_id="Q", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900,
        )
    assert result.row.reward == 0
    assert result.row.status == "error"   # _classify returns "error" for non-0/1 reward strings
