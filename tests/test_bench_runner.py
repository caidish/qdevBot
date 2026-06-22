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


def test_run_one_task_reads_reward_and_result_for_specific_seed(tmp_path: Path):
    """run_one_task writes artifacts under seed-<n>/ and returns a TaskRow with seed."""
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "QDB_TEST", "prompt": "do the thing"}))

    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def fake_subprocess_run(cmd, **kwargs):
        i = cmd.index("--artifacts-dir")
        adir = Path(cmd[i + 1])
        adir.mkdir(parents=True, exist_ok=True)
        (adir / "reward.txt").write_text("1\n")
        (adir / "result.json").write_text(json.dumps({
            "task_id": "QDB_TEST", "exit_code": 0,
            "duration_seconds": 12.5, "db_count": 1, "png_count": 1, "model": "m",
        }))
        (adir / "agent.log").write_text("...")
        i = cmd.index("--trace-file")
        Path(cmd[i + 1]).parent.mkdir(parents=True, exist_ok=True)
        Path(cmd[i + 1]).write_text('{"type": "agent_start"}\n')
        class R: returncode = 0
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=fake_subprocess_run):
        result = run_one_task(
            task_dir=task_dir, task_id="QDB_TEST", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900, seed=2,
        )
    assert result.row.task_id == "QDB_TEST"
    assert result.row.seed == 2
    assert result.row.status == "smoke_pass"
    assert result.row.trace_path == "tasks/QDB_TEST/seed-2/trace.jsonl"


def test_run_one_task_records_error_on_subprocess_failure(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "Q", "prompt": "x"}))
    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def boom(cmd, **kwargs):
        class R: returncode = 2
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=boom):
        result = run_one_task(
            task_dir=task_dir, task_id="Q", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900, seed=0,
        )
    assert result.row.status == "error"
    assert result.row.reward == 0
    assert result.row.seed == 0


def test_run_one_task_records_sigterm_as_timeout(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "Q", "prompt": "x"}))
    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def timed_out(cmd, **kwargs):
        i = cmd.index("--artifacts-dir")
        adir = Path(cmd[i + 1])
        adir.mkdir(parents=True, exist_ok=True)
        (adir / "reward.txt").write_text("0\n")
        (adir / "result.json").write_text(json.dumps({
            "task_id": "Q", "exit_code": 143,
            "duration_seconds": 900.0, "db_count": 0, "png_count": 0, "model": "m",
        }))
        class R: returncode = 1
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=timed_out):
        result = run_one_task(
            task_dir=task_dir, task_id="Q", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900, seed=0,
        )
    assert result.row.status == "timeout"
    assert result.row.exit_code == 143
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
        class R: returncode = 0
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=garbage_reward):
        result = run_one_task(
            task_dir=task_dir, task_id="Q", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900, seed=0,
        )
    assert result.row.reward == 0
    assert result.row.status == "error"


def test_run_batch_iterates_seeds_times_tasks(tmp_path: Path):
    """run_batch dispatches one (task, seed) pair per worker invocation."""
    from qdevbot.bench.runner import run_batch

    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B"]:
        td = silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    run_root = tmp_path / "runs"

    def fake_run_one(*, task_dir, task_id, run_dir, slot_id, run_id, timeout_sec, seed):
        from qdevbot.bench.manifest import TaskRow
        return RunOneResult(
            row=TaskRow(
                task_id=task_id, seed=seed, status="smoke_pass", reward=1,
                duration_seconds=10.0, exit_code=0,
                db_count=1, png_count=1, trace_path=None, grade=None,
            ),
            artifacts_dir=run_dir / "tasks" / task_id / f"seed-{seed}" / "artifacts",
            trace_path=run_dir / "tasks" / task_id / f"seed-{seed}" / "trace.jsonl",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=fake_run_one):
        manifest = run_batch(
            task_ids=["A", "B"],
            tier="silver",
            task_root=task_root,
            runs_root=run_root,
            model="m",
            parallel=1,
            timeout_sec=900,
            seeds=3,
        )

    # 2 tasks × 3 seeds = 6 rows
    assert len(manifest.tasks) == 6
    assert {(t.task_id, t.seed) for t in manifest.tasks} == {
        ("A", 0), ("A", 1), ("A", 2), ("B", 0), ("B", 1), ("B", 2),
    }
    assert manifest.seeds == 3
    assert manifest.task_root == str(task_root)
    manifest_path = run_root / manifest.run_id / "manifest.json"
    assert manifest_path.exists()


def test_run_batch_parallel_uses_distinct_slots(tmp_path: Path):
    """Parallel slots must get distinct slot IDs (and therefore distinct compose project names)."""
    from qdevbot.bench.runner import run_batch
    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B", "C", "D"]:
        td = silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    seen_slots = set()
    def capture_slots(*, task_id, slot_id, seed, **kw):
        from qdevbot.bench.manifest import TaskRow
        seen_slots.add(slot_id)
        return RunOneResult(
            row=TaskRow(task_id=task_id, seed=seed, status="smoke_pass", reward=1,
                        duration_seconds=1.0, exit_code=0, db_count=0, png_count=0,
                        trace_path=None, grade=None),
            artifacts_dir=tmp_path, trace_path=tmp_path / "t",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=capture_slots):
        run_batch(
            task_ids=["A", "B", "C", "D"], tier="silver",
            task_root=task_root, runs_root=tmp_path / "runs",
            model="m", parallel=2, timeout_sec=900, seeds=1,
        )
    assert seen_slots == {0, 1}


def test_run_batch_resume_skips_completed(tmp_path: Path):
    from qdevbot.bench.runner import run_batch
    from qdevbot.bench.manifest import Manifest, TaskRow

    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B", "C"]:
        td = silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    runs_root = tmp_path / "runs"
    rid = "run_existing"
    rd = runs_root / rid
    rd.mkdir(parents=True)
    pre = Manifest(
        run_id=rid, tier="silver", task_root=str(task_root),
        qdevbot_commit=None, model="m",
        started_at="2026-05-01T00:00:00Z", finished_at=None, parallel=1,
        seeds=1, note=None,
        tasks=[
            TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1,
                    duration_seconds=1.0, exit_code=0, db_count=1, png_count=0,
                    trace_path=None, grade=None),
        ],
    )
    pre.write(rd / "manifest.json")

    called_with: list[tuple[str, int]] = []
    def fake_run_one(*, task_id, seed, **kw):
        called_with.append((task_id, seed))
        return RunOneResult(
            row=TaskRow(task_id=task_id, seed=seed, status="smoke_pass", reward=1,
                        duration_seconds=1.0, exit_code=0, db_count=0, png_count=0,
                        trace_path=None, grade=None),
            artifacts_dir=tmp_path, trace_path=tmp_path / "t",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=fake_run_one):
        m = run_batch(
            task_ids=["A", "B", "C"], tier="silver",
            task_root=task_root, runs_root=runs_root,
            model="m", parallel=1, timeout_sec=900, seeds=1,
            run_id=rid, resume=True,
        )

    # A/0 was already smoke_pass; only B/0 and C/0 should re-run.
    assert sorted(called_with) == [("B", 0), ("C", 0)]
    assert {(t.task_id, t.seed) for t in m.tasks} == {("A", 0), ("B", 0), ("C", 0)}


def test_run_batch_parallel_with_multiple_seeds_isolates_per_seed_dirs(tmp_path: Path):
    """parallel=2, seeds=2: each (task, seed) gets its own seed-N/ dir."""
    from qdevbot.bench.runner import run_batch
    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B"]:
        td = silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    seen_paths: set[Path] = set()
    lock = __import__("threading").Lock()

    def capture_paths(*, task_id, seed, run_dir, **kw):
        from qdevbot.bench.manifest import TaskRow
        seed_dir = run_dir / "tasks" / task_id / f"seed-{seed}"
        with lock:
            seen_paths.add(seed_dir)
        return RunOneResult(
            row=TaskRow(task_id=task_id, seed=seed, status="smoke_pass", reward=1,
                        duration_seconds=1.0, exit_code=0, db_count=0, png_count=0,
                        trace_path=None, grade=None),
            artifacts_dir=seed_dir / "artifacts", trace_path=seed_dir / "trace.jsonl",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=capture_paths):
        run_batch(
            task_ids=["A", "B"], tier="silver",
            task_root=task_root, runs_root=tmp_path / "runs",
            model="m", parallel=2, timeout_sec=900, seeds=2,
        )
    # 2 tasks × 2 seeds = 4 distinct seed-N/ dirs, no collision.
    assert len(seen_paths) == 4
    rels = {p.parts[-2:] for p in seen_paths}     # ("A", "seed-0"), etc.
    assert rels == {("A", "seed-0"), ("A", "seed-1"), ("B", "seed-0"), ("B", "seed-1")}


def test_run_one_task_errors_when_required_csv_missing(tmp_path, monkeypatch):
    """If station.yaml references a CSV that isn't on disk, runner errors before invoking Docker."""
    from qdevbot.bench import runner

    # Build a fake task with task.json present but no .data/<csv>.
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text('{"id":"QDB-MISS","prompt":""}')
    (task_dir / "station.yaml").write_text("data_file: .data/QDB-MISS.csv\n")

    run_dir = tmp_path / "run"
    run_dir.mkdir()

    # Should never reach subprocess.run.
    def fake_run(*a, **kw):
        raise AssertionError("subprocess.run should not be called when CSV missing")

    monkeypatch.setattr(runner.subprocess, "run", fake_run)

    res = runner.run_one_task(
        task_dir=task_dir,
        task_id="QDB_MISS",
        run_dir=run_dir,
        slot_id=0,
        run_id="r",
        timeout_sec=10,
        seed=0,
    )
    assert res.row.status == "error"
    assert res.row.exit_code == -1
