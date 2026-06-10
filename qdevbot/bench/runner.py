"""Single-task and batch runners for the benchmark harness.

The single-task runner calls Docker Compose directly (no host Bash required).
The batch runner wraps this in a thread pool with slot allocation.
"""
from __future__ import annotations

import json
import os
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
DOCKER_DIR = REPO_ROOT / "docker"


def _norm_path(path: Path | str) -> Path:
    """Resolve ~ and environment variables so manifests survive cwd changes."""
    return Path(os.path.expandvars(str(path))).expanduser().resolve()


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
    reward = reward_path.read_text(encoding="utf-8").strip()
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
        val = int(reward_path.read_text(encoding="utf-8").strip())
    except ValueError:
        return 0
    return val if val in (0, 1) else 0


def run_compose_task(
    *,
    task_dir: Path,
    task_id: str,
    instructions_dir: Path,
    artifacts_dir: Path,
    trace_file: Path,
    project: str,
    timeout_sec: int,
) -> int:
    """Run the Docker Compose task harness without requiring host Bash.

    This mirrors docker/run_one.sh but uses Python subprocesses so native
    Windows can launch the benchmark path directly.
    """
    task_dir = _norm_path(task_dir)
    instructions_dir = _norm_path(instructions_dir)
    artifacts_dir = _norm_path(artifacts_dir)
    trace_file = _norm_path(trace_file)

    env_file = DOCKER_DIR / ".env"
    if not env_file.exists():
        raise RuntimeError(
            f"{env_file} not found. Copy docker/.env.example to docker/.env and configure credentials."
        )

    try:
        image_check = subprocess.run(
            ["docker", "image", "inspect", "qdevbench-sidecar-base:latest"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    except FileNotFoundError as exc:
        raise RuntimeError("Docker CLI not found on PATH. Install Docker Desktop/CLI before running benchmarks.") from exc
    if image_check.returncode != 0:
        raise RuntimeError("qdevbench-sidecar-base:latest not built. See docker/README.md.")

    artifacts_dir.mkdir(parents=True, exist_ok=True)
    trace_file.parent.mkdir(parents=True, exist_ok=True)
    trace_file.write_text("", encoding="utf-8")
    for name in ("reward.txt", "result.json", "agent.log"):
        try:
            (artifacts_dir / name).unlink()
        except FileNotFoundError:
            pass

    host_config_dir = _norm_path(os.getenv("QDEVBOT_CONFIG_DIR", Path.home() / ".qdevbot" / "config"))
    host_config_dir.mkdir(parents=True, exist_ok=True)

    env = os.environ.copy()
    env.update({
        "COMPOSE_ARTIFACTS_DIR": str(artifacts_dir),
        "COMPOSE_TASK_DIR": str(task_dir),
        "COMPOSE_INSTRUCTIONS_DIR": str(instructions_dir),
        "COMPOSE_TRACE_FILE": str(trace_file),
        "COMPOSE_HOST_CONFIG_DIR": str(host_config_dir),
        "TASK_ID": task_id,
        "QDEVBOT_TIMEOUT_SEC": str(timeout_sec),
        "HOME": env.get("HOME") or str(Path.home()),
    })

    print(f"[compose] project={project} task={task_id} timeout={timeout_sec}s")
    try:
        try:
            proc = subprocess.run(
                ["docker", "compose", "-p", project, "--env-file", ".env", "up", "--build", "--abort-on-container-exit"],
                cwd=DOCKER_DIR,
                env=env,
                check=False,
                timeout=timeout_sec,
            )
            return proc.returncode
        except subprocess.TimeoutExpired:
            return 124
    finally:
        subprocess.run(
            ["docker", "compose", "-p", project, "--env-file", ".env", "down", "-v"],
            cwd=DOCKER_DIR,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )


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
    task_dir = _norm_path(task_dir)
    run_dir = _norm_path(run_dir)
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
            f"missing data files: {missing}. Run `qdevbot-bench fetch-data`.\n",
            encoding="utf-8",
        )
        return RunOneResult(row=row, artifacts_dir=artifacts_dir, trace_path=trace_file)

    project = compose_project_name(run_id, slot_id)
    try:
        returncode = run_compose_task(
            task_dir=task_dir,
            task_id=task_id,
            instructions_dir=instructions_dir,
            artifacts_dir=artifacts_dir,
            trace_file=trace_file,
            project=project,
            timeout_sec=timeout_sec,
        )
    except RuntimeError as exc:
        (artifacts_dir / "preflight_error.txt").write_text(str(exc) + "\n", encoding="utf-8")
        returncode = 2

    reward_path = artifacts_dir / "reward.txt"
    result_path = artifacts_dir / "result.json"
    status = _classify(reward_path, returncode)

    result_data: dict = {}
    if result_path.exists():
        try:
            result_data = json.loads(result_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            result_data = {}

    reward = _parse_reward(reward_path)

    row = TaskRow(
        task_id=task_id,
        seed=seed,
        status=status,
        reward=reward,
        duration_seconds=float(result_data.get("duration_seconds", 0.0)),
        exit_code=int(result_data.get("exit_code", returncode)),
        db_count=int(result_data.get("db_count", 0)),
        png_count=int(result_data.get("png_count", 0)),
        trace_path=trace_file.relative_to(run_dir).as_posix() if trace_file.exists() else None,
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
    task_root = _norm_path(task_root)
    runs_root = _norm_path(runs_root)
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
                with (run_dir / "batch.log").open("a", encoding="utf-8") as f:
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
