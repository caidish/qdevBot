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


def test_run_batch_writes_manifest_and_processes_all_tasks(tmp_path: Path):
    """run_batch should call run_one_task for each task and persist a manifest."""
    from qdevbot.bench.runner import run_batch

    qdb_root = tmp_path / "qdevbench"
    bench_silver = qdb_root / "benchmark_silver"
    for tid in ["A", "B"]:
        td = bench_silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    run_root = tmp_path / "runs"

    def fake_run_one(*, task_dir, task_id, run_dir, slot_id, run_id, timeout_sec):
        from qdevbot.bench.manifest import TaskRow
        return RunOneResult(
            row=TaskRow(
                task_id=task_id, status="smoke_pass", reward=1,
                duration_seconds=10.0, exit_code=0,
                db_count=1, png_count=1, trace_path=None, grade=None,
            ),
            artifacts_dir=run_dir / "tasks" / task_id / "artifacts",
            trace_path=run_dir / "tasks" / task_id / "trace.jsonl",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=fake_run_one):
        manifest = run_batch(
            task_ids=["A", "B"],
            tier="silver",
            qdevbench_root=qdb_root,
            runs_root=run_root,
            model="m",
            parallel=1,
            timeout_sec=900,
        )

    assert len(manifest.tasks) == 2
    assert {t.task_id for t in manifest.tasks} == {"A", "B"}
    assert all(t.status == "smoke_pass" for t in manifest.tasks)
    # manifest.json should be on disk
    manifest_path = run_root / manifest.run_id / "manifest.json"
    assert manifest_path.exists()


def test_run_batch_parallel_uses_distinct_slots(tmp_path: Path):
    """Parallel slots must get distinct slot IDs (and therefore distinct
    compose project names)."""
    from qdevbot.bench.runner import run_batch
    qdb_root = tmp_path / "qdevbench"
    bench_silver = qdb_root / "benchmark_silver"
    for tid in ["A", "B", "C", "D"]:
        td = bench_silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    seen_slots = set()

    def capture_slots(*, task_id, slot_id, **kw):
        from qdevbot.bench.manifest import TaskRow
        seen_slots.add(slot_id)
        return RunOneResult(
            row=TaskRow(
                task_id=task_id, status="smoke_pass", reward=1,
                duration_seconds=1.0, exit_code=0,
                db_count=0, png_count=0, trace_path=None, grade=None,
            ),
            artifacts_dir=tmp_path,
            trace_path=tmp_path / "t",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=capture_slots):
        run_batch(
            task_ids=["A", "B", "C", "D"],
            tier="silver",
            qdevbench_root=qdb_root,
            runs_root=tmp_path / "runs",
            model="m",
            parallel=2,
            timeout_sec=900,
        )
    # With parallel=2, slot IDs used must be exactly {0, 1}.
    assert seen_slots == {0, 1}


def test_run_batch_resume_skips_completed(tmp_path: Path):
    from qdevbot.bench.runner import run_batch
    from qdevbot.bench.manifest import Manifest, TaskRow

    qdb_root = tmp_path / "qdevbench"
    bench_silver = qdb_root / "benchmark_silver"
    for tid in ["A", "B", "C"]:
        td = bench_silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    runs_root = tmp_path / "runs"
    rid = "run_existing"
    rd = runs_root / rid
    rd.mkdir(parents=True)
    pre = Manifest(
        run_id=rid, tier="silver", qdevbench_root=str(qdb_root),
        qdevbench_commit=None, qdevbot_commit=None, model="m",
        started_at="2026-04-26T00:00:00Z", finished_at=None, parallel=1,
        tasks=[
            TaskRow(task_id="A", status="smoke_pass", reward=1,
                    duration_seconds=1.0, exit_code=0, db_count=1, png_count=0,
                    trace_path=None, grade=None),
        ],
    )
    pre.write(rd / "manifest.json")

    called_with: list[str] = []
    def fake_run_one(*, task_id, **kw):
        called_with.append(task_id)
        return RunOneResult(
            row=TaskRow(task_id=task_id, status="smoke_pass", reward=1,
                        duration_seconds=1.0, exit_code=0, db_count=0, png_count=0,
                        trace_path=None, grade=None),
            artifacts_dir=tmp_path, trace_path=tmp_path / "t",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=fake_run_one):
        m = run_batch(
            task_ids=["A", "B", "C"], tier="silver",
            qdevbench_root=qdb_root, runs_root=runs_root,
            model="m", parallel=1, timeout_sec=900,
            run_id=rid, resume=True,
        )

    # A was already smoke_pass; only B and C should re-run.
    assert sorted(called_with) == ["B", "C"]
    # All three rows must end up in the final manifest.
    assert {t.task_id for t in m.tasks} == {"A", "B", "C"}
