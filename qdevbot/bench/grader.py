"""Grading adapter — calls qdevbench's ExtractedRunGrader and writes grade.json.

Two-stage pipeline:
  1. Code Analyzer  — reads artifacts and produces technical_analysis.md
  2. Judge          — scores against the rubric using the analysis

Inputs (per task/seed):
  - task.json       — rubric + reference answer (from task root)
  - agent.log       — transcript captured during the run
  - artifacts/      — .db, .png, .ipynb the agent produced

Output (per seed run dir):
  - summary/        — produced by write_summary() via retrieval.py
  - grade.json      — { status, total_score, max_score, percentage,
                        analyzer_path, feedback, judge_model, graded_at }
"""
from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

try:
    from qdevbench.grading.extracted_grader import ExtractedRunGrader   # type: ignore[import-not-found]
except ImportError:
    ExtractedRunGrader = None   # type: ignore[assignment, misc]

from .manifest import Manifest
from .retrieval import write_summary


def _make_local_rubric_grader_cls():
    """Subclass ExtractedRunGrader to resolve rubric/answer from a local task.json.

    Upstream globs its own install dir for `benchmark_*/<id>/.data/task.json`, which
    never holds qdevBot's silver tasks, so every grade fails with "Task not found in
    contributions". We override the golden-data lookup to read the run's own task.json
    (set via `grader._local_task_json`) which carries `rubrics` + `answer`.
    """
    if ExtractedRunGrader is None:
        return None

    class _LocalRubricGrader(ExtractedRunGrader):
        _local_task_json = None

        def _load_task_data_from_golden(self, task_id):
            p = self._local_task_json
            if p is not None and Path(p).exists():
                try:
                    return json.loads(Path(p).read_text())
                except Exception:
                    pass
            return super()._load_task_data_from_golden(task_id)

    return _LocalRubricGrader


_LocalRubricGrader = _make_local_rubric_grader_cls()


# A backslash that is NOT the start of a valid JSON escape (" \ / b f n r t u).
_INVALID_JSON_ESCAPE = re.compile(r'\\(?![\"\\/bfnrtu])')
_CODE_FENCE = re.compile(r'^\s*```[a-zA-Z0-9]*\s*\n|\n?\s*```\s*$')


def _repair_json_escapes(text: str) -> str:
    """Make a reasoning judge's JSON survive json.loads.

    Two deepseek-style quirks break the grader's parser:
    - markdown code fences (```json … ```) wrapping the object;
    - LaTeX like `\\(R_{xx}(E,\\nu)\\)` inside string values — `\\(` / `\\)` are
      illegal JSON escapes.
    We strip the fences and double only the *invalid* backslashes (valid escapes
    like `\\n` / `\\"` are left intact).
    """
    if not isinstance(text, str):
        return text
    stripped = _CODE_FENCE.sub('', text)
    return _INVALID_JSON_ESCAPE.sub(r'\\\\', stripped)


def _install_streaming_shim() -> None:
    """Force the qdevbench LLM gateway to stream + reassemble, and repair JSON.

    Streaming is kept for relays that reject non-streamed completions and to avoid
    timeouts on long reasoning outputs. We also repair invalid JSON escapes in the
    reassembled content (deepseek-style LaTeX) before it reaches the grader's parser.
    """
    try:
        import litellm
        import qdevbench.llm.gateway as gw
    except Exception:
        return
    # gpt-5 models reject temperature!=1; let litellm drop unsupported params.
    litellm.drop_params = True
    if getattr(gw, "_qdevbot_stream_shim", False):
        return

    def _wrap(orig):
        def _streamed(*args, **kwargs):
            if kwargs.get("stream"):
                return orig(*args, **kwargs)
            kwargs["stream"] = True
            chunks = list(orig(*args, **kwargs))
            resp = litellm.stream_chunk_builder(chunks, messages=kwargs.get("messages"))
            try:
                msg = resp.choices[0].message
                if isinstance(msg.content, str):
                    msg.content = _repair_json_escapes(msg.content)
            except Exception:
                pass
            return resp
        return _streamed

    if hasattr(gw, "completion"):
        gw.completion = _wrap(gw.completion)
    gw._qdevbot_stream_shim = True


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _recover_parse_failure_score(grade: dict) -> None:
    if grade.get("status") != "ok" or grade.get("total_score") != 0.0:
        return

    feedback = grade.get("feedback")
    if not isinstance(feedback, str):
        return
    if not feedback.startswith("Grading failed: Failed to parse LLM response as JSON"):
        return

    match = re.search(r'"value"\s*:\s*(\d+)', feedback)
    if not match:
        return

    score = float(match.group(1))
    max_score = float(grade.get("max_score") or 0.0)
    grade["total_score"] = score
    grade["percentage"] = (score / max_score * 100.0) if max_score else 0.0


def grade_task(*, task_dir: Path, run_task_dir: Path, judge_model: str) -> dict:
    """Grade one (task, seed) end-to-end. Always writes grade.json. Never raises."""
    task_dir = Path(task_dir)
    run_task_dir = Path(run_task_dir)
    grade_path = run_task_dir / "grade.json"

    if ExtractedRunGrader is None:
        grade = {
            "status": "error",
            "error": "ImportError: qdevbench is not installed (pip install qdevbot[bench])",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }
        grade_path.write_text(json.dumps(grade, indent=2))
        return grade

    try:
        _install_streaming_shim()
        # Judge auth via OpenRouter (deepseek v4 pro etc.): litellm reads OPENROUTER_API_KEY
        # from the env — the gateway calls litellm without threading api_key through.
        _or_key = os.getenv("OR_API_KEY")
        if _or_key:
            os.environ["OPENROUTER_API_KEY"] = _or_key
        # Use our canonical task_id (underscore form, matches the seed dir name)
        # so ResultExtractor writes summary/ back into the seed dir we read from.
        # Upstream's _normalize_task_id handles hyphen ↔ underscore for rubric lookup.
        task_id = task_dir.name

        # Build summary/ via retrieval (writes agent_result.json + invokes ResultExtractor).
        write_summary(run_task_dir, task_id=task_id, model=judge_model)

        grader = _LocalRubricGrader(
            model=judge_model,
            analyzer_model=judge_model,
            api_key=os.getenv("OR_API_KEY"),
            # qdevbot agents work via instrMCP tool calls, not written .py code, so the
            # code-analysis stage reconstructs nothing and feeds the judge "no code",
            # which it non-deterministically turns into a false "fabricated → 0". Skip it;
            # grade the final response + extracted data (which is the rubric's subject).
            skip_analysis=True,
        )
        # Upstream resolves rubric/answer by globbing its own install dir, which never
        # contains qdevBot's silver tasks → "Task not found in contributions". Point the
        # grader at THIS run's local task.json (which carries rubrics + answer).
        grader._local_task_json = task_dir / ".data" / "task.json"
        report = grader.grade_run(run_task_dir)

        score = float(report.score.value)
        max_score = float(report.score.max)
        grade = {
            "status": "ok",
            "total_score": score,
            "max_score": max_score,
            "percentage": (score / max_score * 100.0) if max_score else 0.0,
            "feedback": getattr(getattr(report, "feedback", None), "overall", "") or "",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
            "analyzer_path": str((run_task_dir / "summary" / "technical_analysis.md")
                                 .relative_to(run_task_dir.parent.parent.parent))
                if (run_task_dir / "summary" / "technical_analysis.md").exists() else None,
        }
        _recover_parse_failure_score(grade)
    except Exception as exc:
        grade = {
            "status": "error",
            "error": f"{type(exc).__name__}: {exc}",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }

    try:
        grade_path.write_text(json.dumps(grade, indent=2))
    except OSError as exc:
        # Last-resort: log a structured warning to stderr and return the
        # in-memory grade dict. The caller can still inspect it.
        import sys
        print(f"WARNING: failed to write {grade_path}: {exc!r}", file=sys.stderr)
    return grade


def grade_run(
    *,
    run_dir: Path,
    judge_model: str,
    only: list[str] | None = None,
    grader_backend: str = "llm",
    grader_samples: int | None = None,
) -> Manifest:
    """Grade every (task, seed) pair in a completed run. Returns the updated Manifest.

    ``grader_backend`` selects the judge: "llm" (default) is the single-shot
    deepseek/litellm path; "codex" is the sandboxed agentic grader that loads
    the reference data to verify claims (issue #51). Both write the same
    grade.json schema. Pairs with status `error`, `timeout`, or `smoke_fail`
    are skipped. Re-runs are idempotent: any prior grade.json is overwritten.
    """
    run_dir = Path(run_dir)
    manifest = Manifest.read(run_dir / "manifest.json")
    tier_dir = Path(manifest.task_root) / manifest.tier

    for row in manifest.tasks:
        if only and row.task_id not in only:
            continue
        run_task_dir = run_dir / "tasks" / row.task_id / f"seed-{row.seed}"
        if row.status in ("error", "timeout", "smoke_fail"):
            grade = {
                "status": "skipped",
                "reason": f"run did not complete or produced no artifact (status={row.status})",
                "graded_at": _utc_iso(),
            }
            (run_task_dir / "grade.json").write_text(json.dumps(grade, indent=2))
        elif grader_backend == "codex":
            from .codex_grader import grade_task_codex
            grade = grade_task_codex(
                task_dir=tier_dir / row.task_id,
                run_task_dir=run_task_dir,
                judge_model=judge_model,
                samples=grader_samples,
            )
        else:
            grade = grade_task(
                task_dir=tier_dir / row.task_id,
                run_task_dir=run_task_dir,
                judge_model=judge_model,
            )
        row.grade = grade

    manifest.write(run_dir / "manifest.json")
    return manifest
