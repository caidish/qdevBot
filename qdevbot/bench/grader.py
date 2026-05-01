"""Grading adapter — calls qdevbench's ExtractedGrader and writes grade.json.

Inputs (per task):
  - task.json       — rubric + reference answer (from task root)
  - agent.log       — transcript captured during the run
  - artifacts/      — .db, .png, .ipynb the agent produced

Output (per task):
  - grade.json      — { status, total_score, max_score, percentage,
                        stage_costs, analyzer_path, ... }

Upstream note: the qdevbench module `extracted_grader` exports
`ExtractedRunGrader` (a run-directory-centric two-stage grader) but NOT a
class named `ExtractedGrader`. The `grade_response(response_path,
benchmark_path, model)` API lives on `LLMGrader`. We import `LLMGrader`
under the alias `ExtractedGrader` so that (a) the module-level name reflects
the two-stage intent of this task and (b) tests can patch
`qdevbot.bench.grader.ExtractedGrader` consistently. The stage_costs block
uses `getattr` with defaults so it forward-compat with any richer result type
that does expose per-stage token/cost fields.

INTERIM: this is single-stage grading dressed up as two-stage. Tasks 6b
(retrieval) and 6c (switch to ExtractedRunGrader) replace this with the
real two-stage Code Analyzer → Judge pipeline. Until then, plumbing and
schema match the eventual two-stage shape so swapping the implementation
later is local to this file.
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path

try:
    from qdevbench.grading.llm_grader import LLMGrader as ExtractedGrader  # type: ignore[import-not-found]
except ImportError:
    ExtractedGrader = None  # type: ignore[assignment, misc]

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

    response_path = run_task_dir / "response.json"
    response_path.parent.mkdir(parents=True, exist_ok=True)
    response_path.write_text(json.dumps(_build_response_payload(run_task_dir)))

    grade_path = run_task_dir / "grade.json"
    if ExtractedGrader is None:
        grade = {
            "status": "error",
            "error": "ImportError: qdevbench is not installed (pip install qdevbot[bench])",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }
        grade_path.write_text(json.dumps(grade, indent=2))
        return grade
    try:
        grader = ExtractedGrader(api_key=os.getenv("OPENAI_API_KEY"), model=judge_model)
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
            "analyzer_path": str((run_task_dir / "analysis.md").relative_to(run_task_dir.parent.parent.parent))
                if (run_task_dir / "analysis.md").exists() else None,
            "stage_costs": {
                "analyzer_tokens": int(getattr(result, "analyzer_tokens", 0) or 0),
                "judge_tokens": int(getattr(result, "judge_tokens", 0) or 0),
                "analyzer_cost_usd": float(getattr(result, "analyzer_cost_usd", 0.0) or 0.0),
                "judge_cost_usd": float(getattr(result, "judge_cost_usd", 0.0) or 0.0),
            },
        }
    except Exception as exc:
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
    """Grade every (task, seed) pair in a completed run. Returns the updated Manifest.

    Pairs with status `error` or `timeout` are skipped. Re-runs are
    idempotent: any prior grade.json is overwritten.
    """
    run_dir = Path(run_dir)
    manifest = Manifest.read(run_dir / "manifest.json")
    tier_dir = Path(manifest.task_root) / manifest.tier

    for row in manifest.tasks:
        if only and row.task_id not in only:
            continue
        run_task_dir = run_dir / "tasks" / row.task_id / f"seed-{row.seed}"
        if row.status in ("error", "timeout"):
            grade = {
                "status": "skipped",
                "reason": f"run did not complete (status={row.status})",
                "graded_at": _utc_iso(),
            }
            (run_task_dir / "grade.json").write_text(json.dumps(grade, indent=2))
        else:
            grade = grade_task(
                task_dir=tier_dir / row.task_id,
                run_task_dir=run_task_dir,
                judge_model=judge_model,
            )
        row.grade = grade

    manifest.write(run_dir / "manifest.json")
    return manifest
