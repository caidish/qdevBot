"""Grading adapter — calls qdevbench's LLMGrader and writes grade.json.

Inputs (per task):
  - task.json       — rubric + reference answer (from qdevbench checkout)
  - agent.log       — transcript captured during the run
  - artifacts/      — .db, .png, .ipynb the agent produced

Output (per task):
  - grade.json      — { status, total_score, max_score, percentage, ... }

The qdevbench LLMGrader expects two file paths: a `response_path` (JSON
containing the agent response) and a `benchmark_path` (the task.json with
rubric). We synthesize the response file from agent.log + artifacts.
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path

try:
    from qdevbench.grading.llm_grader import LLMGrader  # type: ignore[import-not-found]
except ImportError:
    LLMGrader = None  # type: ignore[assignment, misc]

from .manifest import Manifest


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _build_response_payload(run_task_dir: Path) -> dict:
    """Synthesize the JSON the grader will read as the agent response."""
    log_path = run_task_dir / "agent.log"
    artifacts = run_task_dir / "artifacts"
    transcript = log_path.read_text() if log_path.exists() else ""
    artifact_files = []
    if artifacts.exists():
        for p in sorted(artifacts.iterdir()):
            artifact_files.append({"name": p.name, "size": p.stat().st_size})
    return {
        "transcript": transcript,
        "artifacts": artifact_files,
    }


def grade_task(*, task_dir: Path, run_task_dir: Path, judge_model: str) -> dict:
    """Grade one task. Always writes grade.json (success or error). Never raises."""
    task_dir = Path(task_dir)
    run_task_dir = Path(run_task_dir)
    benchmark_path = task_dir / ".data" / "task.json"

    # Write a synthetic response.json that the qdevbench grader will read.
    response_path = run_task_dir / "response.json"
    response_path.parent.mkdir(parents=True, exist_ok=True)
    response_path.write_text(json.dumps(_build_response_payload(run_task_dir)))

    grade_path = run_task_dir / "grade.json"
    if LLMGrader is None:
        # Module wasn't importable at load time. The test mock would override
        # this attribute, so reaching here means the user is calling without
        # qdevbench installed (the optional `bench` extra).
        grade = {
            "status": "error",
            "error": "ImportError: qdevbench is not installed (pip install qdevbot[bench])",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }
        grade_path.write_text(json.dumps(grade, indent=2))
        return grade
    try:
        grader = LLMGrader(api_key=os.getenv("OPENAI_API_KEY"), model=judge_model)
        result = grader.grade_response(
            response_path=response_path,
            benchmark_path=benchmark_path,
            model=judge_model,
        )
        grade = {
            "status": "ok",
            "total_score": float(result.total_score),
            "max_score": float(result.max_score),
            "percentage": float(result.percentage),
            "feedback": getattr(result, "overall_feedback", ""),
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }
    except Exception as exc:                         # judge unreachable, etc.
        grade = {
            "status": "error",
            "error": f"{type(exc).__name__}: {exc}",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }

    grade_path.write_text(json.dumps(grade, indent=2))
    return grade


def grade_run(
    *,
    run_dir: Path,
    judge_model: str,
    only: list[str] | None = None,
) -> Manifest:
    """Grade every task in a completed run. Returns the updated Manifest.

    Tasks with status `error` or `timeout` are skipped. Re-runs are
    idempotent: any prior grade.json is overwritten.
    """
    run_dir = Path(run_dir)
    manifest = Manifest.read(run_dir / "manifest.json")
    qdb_bench = Path(manifest.qdevbench_root) / f"benchmark_{manifest.tier}"

    for row in manifest.tasks:
        if only and row.task_id not in only:
            continue
        run_task_dir = run_dir / "tasks" / row.task_id
        if row.status in ("error", "timeout"):
            grade = {
                "status": "skipped",
                "reason": f"run did not complete (status={row.status})",
                "graded_at": _utc_iso(),
            }
            (run_task_dir / "grade.json").write_text(json.dumps(grade, indent=2))
        else:
            grade = grade_task(
                task_dir=qdb_bench / row.task_id,
                run_task_dir=run_task_dir,
                judge_model=judge_model,
            )
        row.grade = grade

    manifest.write(run_dir / "manifest.json")
    return manifest
