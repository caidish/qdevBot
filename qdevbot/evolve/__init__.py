"""qdevBot self-evolving module.

MVP-1 surface: ingest a bench run dir → local issue_draft.md.
MVP-2 surface: post (or dry-run) a drafted issue to GitHub.
"""
from .orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow
from .schema import EvolutionRun, StageRecord
from .store import EvolutionStore
from .gateways.github import GitHubGateway, GhCliGitHubGateway, FakeGitHubGateway
from .stages.post import post_issue, AlreadyPostedError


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
    # MVP-2
    "post_issue", "AlreadyPostedError",
    "GitHubGateway", "GhCliGitHubGateway", "FakeGitHubGateway",
]
