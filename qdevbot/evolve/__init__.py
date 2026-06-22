"""qdevBot self-evolving module.

MVP-1 surface: ingest a bench run dir → local issue_draft.md.
MVP-2 surface: post (or dry-run) a drafted issue to GitHub.
MVP-3 surface: sandbox + Codex issue reproducer.
"""
from .orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow
from .schema import EvolutionRun, StageRecord
from .store import EvolutionStore
from .gateways.github import GitHubGateway, GhCliGitHubGateway, FakeGitHubGateway
from .gateways.sandbox import Sandbox, SandboxInfo
from .gateways.coding_agent import CodingAgentRunner, CodexRunner, ClaudeCodeRunner, FakeCodingAgentRunner, AgentTask, AgentRunResult
from .gateways.validation import ValidationRunner, FakeValidationRunner, GateResult, ValidationReport
from .classify import classify_issue
from .stages.post import post_issue, AlreadyPostedError
from .stages.reproduce import build_repro_prompt, reproduce_issue, ReproduceOutput
from .stages.fix import fix_issue, build_fix_prompt, branch_name, render_pr_body, FixOutput
from .tui.data import RunRow, RunDetail, StageLine, run_rows, run_detail, read_artifact, status_style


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
    # MVP-3
    "Sandbox", "SandboxInfo",
    "CodingAgentRunner", "CodexRunner", "FakeCodingAgentRunner", "AgentTask", "AgentRunResult",
    "classify_issue",
    "build_repro_prompt", "reproduce_issue", "ReproduceOutput",
    # MVP-4
    "ClaudeCodeRunner",
    "ValidationRunner", "FakeValidationRunner", "GateResult", "ValidationReport",
    "fix_issue", "build_fix_prompt", "branch_name", "render_pr_body", "FixOutput",
    # MVP-5 TUI data layer (pure, no textual required)
    "RunRow", "RunDetail", "StageLine",
    "run_rows", "run_detail", "read_artifact", "status_style",
]
