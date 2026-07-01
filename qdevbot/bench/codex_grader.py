"""Sandboxed agentic grader — grades one (task, seed) with codex in docker.

Unlike the single-shot LLM judge in ``grader.py`` (which scores blind from the
transcript), this grader runs an agentic judge (codex / gpt-5.5-high) inside a
docker sandbox that is handed the reference data CSV and can run python to
*verify* the agent's physics claims before scoring. That removes the structural
blind spot behind the unstable ``[4,4,2,4,0]`` deepseek grades on QDB_XUZ7TT87U
(issue #51): a judge that cannot see the data cannot check a sign-trend.

Flow (per task/seed):
  1. _prepare_grade_dir — stage the rubric (task.json), the agent's response,
     the reference data/, and the execution summary/ into a scratch dir.
  2. _run_codex_container — `docker run qdevbot-grader` over that dir; codex
     reads the files, inspects the CSV, and writes its structured verdict to
     out/last_message.json (forced by --output-schema).
  3. parse the verdict → write the canonical grade.json (same schema the LLM
     path emits, so report/compare are unchanged), plus grader_backend="codex".

The host wrapper never handles the API key: the container reads it from the
host's ~/.codex/auth.json, mounted read-only at runtime.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from .retrieval import build_agent_result

DEFAULT_GRADER_IMAGE = "qdevbot-grader:latest"
DEFAULT_GRADER_MODEL = "gpt-5.5"
DEFAULT_GRADER_EFFORT = "high"
_VALID_EFFORTS = {"low", "medium", "high", "xhigh", "max"}

# Leading ```lang fence or trailing ``` fence (reasoning models wrap JSON).
_CODE_FENCE = re.compile(r'^\s*```[a-zA-Z0-9]*\s*\n|\n?\s*```\s*$')


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _resolve_codex_model(judge_model: str | None) -> tuple[str, str]:
    """Map a judge_model label onto (codex_model, reasoning_effort).

    "codex/gpt-5.5-high" -> ("gpt-5.5", "high"); a missing/`codex`-only label
    defaults to ("gpt-5.5", "high"). A trailing token that is not a known effort
    is treated as part of the model name (default effort applies).
    """
    if not judge_model:
        return DEFAULT_GRADER_MODEL, DEFAULT_GRADER_EFFORT
    spec = judge_model.split("/", 1)[1] if judge_model.startswith("codex/") else judge_model
    if spec in ("", "codex"):
        return DEFAULT_GRADER_MODEL, DEFAULT_GRADER_EFFORT
    if "-" in spec:
        model, maybe_effort = spec.rsplit("-", 1)
        if maybe_effort in _VALID_EFFORTS and model:
            return model, maybe_effort
    return spec, DEFAULT_GRADER_EFFORT


def _parse_codex_verdict(text: str) -> tuple[int, str]:
    """Parse codex's structured verdict into (score, reasoning).

    Tolerates code fences and trailing prose; raises ValueError if no JSON
    object with a `score` can be recovered.
    """
    if not isinstance(text, str):
        raise ValueError("verdict is not text")
    stripped = _CODE_FENCE.sub("", text).strip()
    try:
        obj = json.loads(stripped)
    except json.JSONDecodeError as exc:
        match = re.search(r"\{.*\}", stripped, re.DOTALL)
        if not match:
            raise ValueError(f"no JSON object in verdict: {exc}")
        obj = json.loads(match.group(0))
    if not isinstance(obj, dict) or "score" not in obj:
        raise ValueError("verdict missing 'score'")
    return int(obj["score"]), str(obj.get("reasoning", ""))


def _aggregate_scores(scores: list[int]) -> float:
    """Median of the self-consistency votes. Even counts take the conservative
    lower median (a split decision should not round up to the higher band)."""
    s = sorted(scores)
    n = len(s)
    if n % 2 == 1:
        return float(s[n // 2])
    return float(s[n // 2 - 1])


def _prepare_grade_dir(*, task_dir: Path, run_task_dir: Path, dest: Path) -> None:
    """Stage everything the sandboxed grader needs into ``dest``.

    Layout: task.json (rubric+answer), response.txt (what is graded),
    data/ (reference CSVs), summary/ (execution trace, if present), out/.
    """
    task_dir = Path(task_dir)
    run_task_dir = Path(run_task_dir)
    dest = Path(dest)
    (dest / "out").mkdir(parents=True, exist_ok=True)

    # Rubric + reference answer.
    shutil.copy2(task_dir / ".data" / "task.json", dest / "task.json")

    # Reference data (everything in .data except the task.json itself).
    data_dir = dest / "data"
    data_dir.mkdir(exist_ok=True)
    for f in sorted((task_dir / ".data").iterdir()):
        if f.is_file() and f.name != "task.json":
            shutil.copy2(f, data_dir / f.name)

    # The agent response being graded (same source the LLM path uses).
    payload = build_agent_result(run_task_dir, task_id=task_dir.name, model="codex")
    (dest / "response.txt").write_text(payload.get("final_response", "") or "")

    # Execution trace, if a summary/ was already produced.
    summary_src = run_task_dir / "summary"
    if summary_src.is_dir():
        shutil.copytree(summary_src, dest / "summary", dirs_exist_ok=True)


def _run_codex_container(
    *, grade_dir: Path, model: str, effort: str, image: str, auth_json: Path
) -> subprocess.CompletedProcess:
    """`docker run` the grader image over ``grade_dir``. Returns the process.

    The container reads the physcai key from the mounted auth.json; the model
    and reasoning effort are passed via env.
    """
    timeout_sec = int(os.getenv("QDEVBOT_GRADER_TIMEOUT_SEC", "600"))
    cmd = [
        "docker", "run", "--rm",
        "-v", f"{grade_dir}:/grade",
        "-v", f"{auth_json}:/root/.codex/auth.json:ro",
        "-e", f"QDEVBOT_GRADER_MODEL={model}",
        "-e", f"QDEVBOT_GRADER_EFFORT={effort}",
        image,
    ]
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_sec)


def _grade_once(
    *, sample_dir: Path, task_dir: Path, run_task_dir: Path,
    model: str, effort: str, image: str, auth_json: Path,
) -> tuple[int, str]:
    """Stage + run codex once into ``sample_dir`` and parse the verdict."""
    _prepare_grade_dir(task_dir=task_dir, run_task_dir=run_task_dir, dest=sample_dir)
    cp = _run_codex_container(
        grade_dir=sample_dir, model=model, effort=effort, image=image, auth_json=auth_json)
    verdict_path = sample_dir / "out" / "last_message.json"
    if not verdict_path.exists() or not verdict_path.read_text().strip():
        stderr = (getattr(cp, "stderr", "") or "")[-400:]
        raise RuntimeError(
            f"codex grader produced no verdict (exit={cp.returncode}): {stderr}")
    return _parse_codex_verdict(verdict_path.read_text())


def grade_task_codex(
    *,
    task_dir: Path,
    run_task_dir: Path,
    judge_model: str,
    image: str = DEFAULT_GRADER_IMAGE,
    work_dir: Path | None = None,
    samples: int | None = None,
) -> dict:
    """Grade one (task, seed) with the sandboxed codex judge. Never raises.

    With ``samples`` > 1 (or env ``QDEVBOT_GRADER_SAMPLES``), runs that many
    independent grader containers concurrently and reports the **median** vote —
    self-consistency that averages out the rubric-boundary coin-flip behind
    single-shot score instability (issue #51). codex's data analysis is stable;
    only the final band call wobbles, so voting converges it.

    Writes grade.json into ``run_task_dir`` and returns the grade dict. Pass
    ``work_dir`` to keep the staged grade directories for inspection.
    """
    task_dir = Path(task_dir)
    run_task_dir = Path(run_task_dir)
    grade_path = run_task_dir / "grade.json"
    model, effort = _resolve_codex_model(judge_model)
    auth_json = Path.home() / ".codex" / "auth.json"
    n = int(samples if samples is not None else os.getenv("QDEVBOT_GRADER_SAMPLES", "1"))
    n = max(1, n)

    created_tmp = work_dir is None
    base = Path(work_dir) if work_dir else Path(tempfile.mkdtemp(prefix="qdevbot-grade-"))
    try:
        def _run(i: int) -> tuple[int, str]:
            return _grade_once(
                sample_dir=base / f"sample-{i}", task_dir=task_dir, run_task_dir=run_task_dir,
                model=model, effort=effort, image=image, auth_json=auth_json)

        pairs: list[tuple[int, str]] = []
        errors: list[str] = []
        if n == 1:
            pairs.append(_run(0))
        else:
            from concurrent.futures import ThreadPoolExecutor, as_completed
            with ThreadPoolExecutor(max_workers=min(n, 5)) as ex:
                futs = {ex.submit(_run, i): i for i in range(n)}
                for fut in as_completed(futs):
                    try:
                        pairs.append(fut.result())
                    except Exception as exc:  # one failed sample shouldn't sink the grade
                        errors.append(f"{type(exc).__name__}: {exc}")
            if not pairs:
                raise RuntimeError(f"all {n} grader samples failed: {errors[:2]}")

        votes = [s for s, _ in pairs]
        final_score = _aggregate_scores(votes)
        # Representative reasoning: a sample that voted the median.
        chosen = next((r for s, r in pairs if float(s) == final_score), pairs[0][1])
        feedback = chosen
        if n > 1:
            feedback = f"[self-consistency: votes={sorted(votes)}, median={int(final_score)}] {chosen}"
        grade = {
            "status": "ok",
            "total_score": final_score,
            "max_score": 4.0,
            "percentage": final_score / 4.0 * 100.0,
            "feedback": feedback,
            "judge_model": judge_model,
            "grader_backend": "codex",
            "samples": len(votes),
            "votes": votes,
            "graded_at": _utc_iso(),
        }
    except Exception as exc:
        grade = {
            "status": "error",
            "error": f"{type(exc).__name__}: {exc}",
            "judge_model": judge_model,
            "grader_backend": "codex",
            "graded_at": _utc_iso(),
        }
    finally:
        if created_tmp and base.exists():
            shutil.rmtree(base, ignore_errors=True)

    try:
        grade_path.write_text(json.dumps(grade, indent=2))
    except OSError as exc:
        import sys
        print(f"WARNING: failed to write {grade_path}: {exc!r}", file=sys.stderr)
    return grade
