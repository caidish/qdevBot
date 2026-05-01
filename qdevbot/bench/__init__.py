"""qdevbot bench harness.

Public surface:
- run_batch(...) — run docker-orchestrated agent runs across (task, seed) pairs
- grade_run(...) — qdevbench's two-stage Code Analyzer → Judge over a completed batch
- find_baseline_run(...) — auto-discover the most recent fully-graded run
- compare_runs(...), render_markdown(...) — diff two runs and emit markdown
- write_summary(...) — synthesize qdevbench summary/ from per-seed artifacts
"""
from .runner import run_batch
from .grader import grade_run
from .baseline import find_baseline_run
from .compare import compare_runs, render_markdown
from .retrieval import write_summary

__all__ = [
    "run_batch", "grade_run",
    "find_baseline_run",
    "compare_runs", "render_markdown",
    "write_summary",
]
