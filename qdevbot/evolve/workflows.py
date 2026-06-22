"""Workflow definitions: ordered (name, stage_fn) lists for the orchestrator.

Stage fns share live objects through `ctx.scratch` (single-process MVP-1).
Durable cross-process resume — re-hydrating a RunBundle from checkpoints — is
deferred past MVP-1; a restarted run re-executes from `ingest`.
"""
from __future__ import annotations

from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING, Optional

from .stages.analyze import analyze
from .stages.draft import render_issue_draft
from .stages.ingest import ingest_bench_run
from .stages.rank import rank_failures

if TYPE_CHECKING:
    from .orchestrator import EvolutionContext


def bench_to_issue_workflow(seed_dir: Path):
    seed_dir = Path(seed_dir)

    def _ingest(ctx: "EvolutionContext", prev: Optional[dict]) -> dict:
        bundle = ingest_bench_run(seed_dir)
        ctx.scratch["bundle"] = bundle
        return bundle.to_legacy_run_dict()

    def _rank(ctx: "EvolutionContext", prev: Optional[dict]) -> dict:
        out = rank_failures(ctx.scratch["bundle"])
        ctx.scratch["rank"] = out
        return asdict(out)

    def _analyze(ctx: "EvolutionContext", prev: Optional[dict]) -> dict:
        out = analyze(ctx.scratch["bundle"])
        ctx.scratch["analyze"] = out
        return asdict(out)

    def _draft(ctx: "EvolutionContext", prev: Optional[dict]) -> dict:
        d = render_issue_draft(ctx.scratch["bundle"], ctx.scratch["analyze"],
                               ctx.scratch["rank"])
        ctx.store.write_text(ctx.run, "issue_draft.md", d.body)
        if "issue_draft.md" not in ctx.run.artifacts:
            ctx.run.artifacts.append("issue_draft.md")
        ctx.run.status = "issue_drafted"
        return asdict(d)

    return [("ingest", _ingest), ("rank", _rank), ("analyze", _analyze), ("draft", _draft)]
