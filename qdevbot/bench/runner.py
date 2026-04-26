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
from .manifest import Manifest, TaskRow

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
    qdevbench_root: Path,
    runs_root: Path,
    model: str,
    parallel: int = 1,
    timeout_sec: int = 900,
    run_id: str | None = None,
    resume: bool = False,
) -> Manifest:
    """Run a batch of tasks. Returns the final on-disk Manifest.

    Tasks are dispatched to a thread pool of size `parallel`. Each task is
    assigned to a free slot_id in [0, parallel). Slot IDs are reused as
    workers complete their tasks.
    """
    qdevbench_root = Path(qdevbench_root)
    runs_root = Path(runs_root)
    bench_dir = qdevbench_root / f"benchmark_{tier}"

    # Resolve every task dir up-front; fail fast on missing tasks.
    task_dirs: dict[str, Path] = {}
    for tid in task_ids:
        td = bench_dir / tid
        if not (td / ".data" / "task.json").exists():
            raise FileNotFoundError(f"Task not found: {td}")
        task_dirs[tid] = td

    rid = run_id or _run_id(tier)
    run_dir = runs_root / rid
    run_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = run_dir / "manifest.json"

    if resume and manifest_path.exists():
        from .manifest import resume_filter
        manifest = Manifest.read(manifest_path)
        runnable = resume_filter(task_ids, manifest.tasks)
    else:
        manifest = Manifest(
            run_id=rid,
            tier=tier,
            qdevbench_root=str(qdevbench_root),
            qdevbench_commit=_git_commit(qdevbench_root),
            qdevbot_commit=_git_commit(REPO_ROOT),
            model=model,
            started_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            finished_at=None,
            parallel=parallel,
            tasks=[],
        )
        runnable = list(task_ids)

    manifest.write(manifest_path)
    lock = threading.Lock()

    # Slot pool: a queue of slot IDs, workers acquire/release.
    slot_q: Queue[int] = Queue()
    for i in range(parallel):
        slot_q.put(i)

    def worker(tid: str) -> TaskRow:
        slot_id = slot_q.get()
        try:
            res = run_one_task(
                task_dir=task_dirs[tid],
                task_id=tid,
                run_dir=run_dir,
                slot_id=slot_id,
                run_id=rid,
                timeout_sec=timeout_sec,
            )
            row = res.row
        except Exception as exc:           # never let one task kill the batch
            row = TaskRow(
                task_id=tid, status="error", reward=0,
                duration_seconds=0.0, exit_code=-1,
                db_count=0, png_count=0,
                trace_path=None, grade=None,
            )
            with (run_dir / "batch.log").open("a") as f:
                f.write(f"[{tid}] orchestrator error: {exc!r}\n")
        finally:
            slot_q.put(slot_id)
        with lock:
            manifest.upsert(row)
            manifest.write(manifest_path)
        return row

    with ThreadPoolExecutor(max_workers=max(1, parallel)) as pool:
        for _ in pool.map(worker, runnable):
            pass

    manifest.finished_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    manifest.write(manifest_path)
    return manifest
