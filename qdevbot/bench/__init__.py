"""Systematic benchmark harness for qdevBot.

Public surface:
    run_batch(...)   — orchestrate a batch of qdevbench tasks in Docker
    grade_run(...)   — run qdevbench's LLM grader over a completed batch
"""

__all__ = ["run_batch", "grade_run"]
