"""Systematic benchmark harness for qdevBot.

Public surface:
    run_batch(...)   — orchestrate a batch of qdevbench tasks in Docker
    grade_run(...)   — run qdevbench's two-stage Code Analyzer → Judge
                       pipeline over a completed batch
"""
from .runner import run_batch
from .grader import grade_run

__all__ = ["run_batch", "grade_run"]
