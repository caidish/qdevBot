"""Thin orchestrator: run an ordered stage list, checkpointing after each."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Optional

from .schema import EvolutionRun, StageRecord
from .store import EvolutionStore, utcnow_iso
from .workflows import bench_to_issue_workflow  # noqa: F401  (re-exported for callers)


@dataclass
class EvolutionContext:
    run: EvolutionRun
    store: EvolutionStore
    config: dict = field(default_factory=dict)
    scratch: dict = field(default_factory=dict)   # in-process stage hand-off


Stage = Callable[["EvolutionContext", Optional[dict]], dict]


def run_workflow(ctx: EvolutionContext, stages: list[tuple[str, Stage]]) -> EvolutionRun:
    prev: Optional[dict] = None
    for name, fn in stages:
        rec = StageRecord(name=name, status="running", started_at=utcnow_iso())
        try:
            data = fn(ctx, prev)
            rec.output_path = ctx.store.write_stage(ctx.run, name, data)
            rec.status = "ok"
            rec.finished_at = utcnow_iso()
            ctx.run.stages.append(rec)
            ctx.store.append_event(ctx.run, {"event": "stage_ok", "stage": name, "t": rec.finished_at})
            ctx.store.checkpoint(ctx.run)
            prev = data
        except Exception as e:  # record + stop; the run is resumable from here
            rec.status = "error"
            rec.error = str(e)
            rec.finished_at = utcnow_iso()
            ctx.run.stages.append(rec)
            ctx.run.status = "error"
            ctx.store.append_event(ctx.run, {"event": "stage_error", "stage": name,
                                             "error": str(e), "t": rec.finished_at})
            ctx.store.checkpoint(ctx.run)
            return ctx.run
    # The final stage sets the terminal run.status (e.g. "issue_drafted");
    # run_workflow only stamps finished_at on full success.
    ctx.run.finished_at = utcnow_iso()
    ctx.store.checkpoint(ctx.run)
    return ctx.run
