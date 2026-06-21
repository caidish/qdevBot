"""qdevBot self-evolving module.

MVP-1 surface: ingest a bench run dir → local issue_draft.md.
"""
from .orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow
from .schema import EvolutionRun, StageRecord
from .store import EvolutionStore


def run_bench_to_issue(seed_dir, store: EvolutionStore) -> EvolutionRun:
    """Convenience: create a run and execute the bench_to_issue workflow."""
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref=str(seed_dir))
    ctx = EvolutionContext(run=run, store=store)
    return run_workflow(ctx, bench_to_issue_workflow(seed_dir))


__all__ = [
    "EvolutionRun", "StageRecord", "EvolutionStore",
    "EvolutionContext", "run_workflow", "bench_to_issue_workflow",
    "run_bench_to_issue",
]
