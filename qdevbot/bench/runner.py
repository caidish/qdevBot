"""Single-task and batch runners for the benchmark harness.

The single-task runner shells out to docker/run_one.sh. The batch runner
(added in a later task) wraps this in a thread pool with slot allocation.
"""
from __future__ import annotations

import json
import re
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from queue import Queue

from .instructions import generate_instruction_files
from .manifest import Manifest, TaskRow, resume_filter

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
    if returncode in (124, 143):                    # timeout(1) sentinels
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
    seed: int = 0,
) -> RunOneResult:
    """Run a single (task, seed) end-to-end. Caller writes the resulting TaskRow into the manifest."""
    seed_run_dir = run_dir / "tasks" / task_id / f"seed-{seed}"
    artifacts_dir = seed_run_dir / "artifacts"
    instructions_dir = seed_run_dir
    trace_file = seed_run_dir / "trace.jsonl"

    artifacts_dir.mkdir(parents=True, exist_ok=True)
    generate_instruction_files(task_dir, instructions_dir)

    # Pre-flight: every CSV referenced by station.yaml must exist locally.
    from .fetcher import _parse_data_file
    missing = [
        name for name in _parse_data_file(task_dir / "station.yaml")
        if not (task_dir / ".data" / name).exists()
    ]
    if missing:
        row = TaskRow(
            task_id=task_id, seed=seed, status="error", reward=0,
            duration_seconds=0.0, exit_code=-1,
            db_count=0, png_count=0,
            trace_path=None, grade=None,
        )
        (artifacts_dir / "preflight_error.txt").write_text(
            f"missing data files: {missing}. Run `qdevbot-bench fetch-data`.\n"
        )
        return RunOneResult(row=row, artifacts_dir=artifacts_dir, trace_path=trace_file)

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

    result_data: dict = {}
    reward_path = artifacts_dir / "reward.txt"
    result_path = artifacts_dir / "result.json"
    if result_path.exists():
        try:
            result_data = json.loads(result_path.read_text())
        except json.JSONDecodeError:
            result_data = {}

    exit_code = int(result_data.get("exit_code", proc.returncode))
    status = _classify(reward_path, proc.returncode)
    if exit_code == 143:
        status = "timeout"
    reward = _parse_reward(reward_path)

    row = TaskRow(
        task_id=task_id,
        seed=seed,
        status=status,
        reward=reward,
        duration_seconds=float(result_data.get("duration_seconds", 0.0)),
        exit_code=exit_code,
        db_count=int(result_data.get("db_count", 0)),
        png_count=int(result_data.get("png_count", 0)),
        trace_path=str(trace_file.relative_to(run_dir)) if trace_file.exists() else None,
        grade=None,
    )
    return RunOneResult(row=row, artifacts_dir=artifacts_dir, trace_path=trace_file)


def _run_id(tier: str) -> str:
    return f"run_{datetime.now(timezone.utc).strftime('%Y-%m-%d_%H%M%S')}_{tier}"


def _git_commit(path: Path) -> str | None:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(path), "rev-parse", "HEAD"],
            stderr=subprocess.DEVNULL,
        )
        return out.decode().strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return None


def run_batch(
    *,
    task_ids: list[str],
    tier: str,
    task_root: Path,
    runs_root: Path,
    model: str,
    parallel: int = 1,
    timeout_sec: int = 900,
    seeds: int = 3,
    note: str | None = None,
    run_id: str | None = None,
    resume: bool = False,
) -> Manifest:
    """Run a batch of (task, seed) pairs. Returns the final on-disk Manifest."""
    task_root = Path(task_root)
    runs_root = Path(runs_root)
    tier_dir = task_root / tier

    task_dirs: dict[str, Path] = {}
    for tid in task_ids:
        td = tier_dir / tid
        if not (td / ".data" / "task.json").exists():
            raise FileNotFoundError(f"Task not found: {td}")
        task_dirs[tid] = td

    rid = run_id or _run_id(tier)
    run_dir = runs_root / rid
    run_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = run_dir / "manifest.json"

    # Order: all seeds of task A, then all seeds of task B, ... — task-clustered.
    # With parallel>1, slow tasks may not interleave with the next task's seeds;
    # this is fine for our scale (≤10 tasks × 3 seeds, manual cadence).
    requested_pairs = [(tid, s) for tid in task_ids for s in range(seeds)]

    if resume and manifest_path.exists():
        manifest = Manifest.read(manifest_path)
        runnable = resume_filter(requested_pairs, manifest.tasks)
    else:
        manifest = Manifest(
            run_id=rid,
            tier=tier,
            task_root=str(task_root),
            qdevbot_commit=_git_commit(REPO_ROOT),
            model=model,
            started_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            finished_at=None,
            parallel=parallel,
            seeds=seeds,
            note=note,
            tasks=[],
        )
        runnable = list(requested_pairs)

    manifest.write(manifest_path)
    lock = threading.Lock()

    slot_q: Queue[int] = Queue()
    for i in range(parallel):
        slot_q.put(i)

    def worker(pair: tuple[str, int]) -> TaskRow:
        tid, seed = pair
        slot_id = slot_q.get()
        try:
            res = run_one_task(
                task_dir=task_dirs[tid],
                task_id=tid,
                run_dir=run_dir,
                slot_id=slot_id,
                run_id=rid,
                timeout_sec=timeout_sec,
                seed=seed,
            )
            row = res.row
            with lock:
                manifest.upsert(row)
                manifest.write(manifest_path)
        except Exception as exc:
            row = TaskRow(
                task_id=tid, seed=seed, status="error", reward=0,
                duration_seconds=0.0, exit_code=-1,
                db_count=0, png_count=0,
                trace_path=None, grade=None,
            )
            with lock:
                with (run_dir / "batch.log").open("a") as f:
                    f.write(f"[{tid}/seed-{seed}] orchestrator error: {exc!r}\n")
                manifest.upsert(row)
                manifest.write(manifest_path)
        finally:
            slot_q.put(slot_id)
        return row

    with ThreadPoolExecutor(max_workers=max(1, parallel)) as pool:
        for _ in pool.map(worker, runnable):
            pass

    manifest.finished_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    manifest.write(manifest_path)
    return manifest
