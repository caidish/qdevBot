"""Pure data layer for the Textual TUI dashboard — no textual import.

All functions here are safe to import without textual installed.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Optional

from ..store import EvolutionStore
from ..schema import EvolutionRun, StageRecord

_MAX_ARTIFACT_BYTES = 200 * 1024  # 200 KB cap


# ---------------------------------------------------------------------------
# Dataclasses
# ---------------------------------------------------------------------------

@dataclass
class RunRow:
    run_id: str
    workflow: str
    status: str
    input_ref: str
    agent: Optional[str]
    issue_url: Optional[str]
    pr_url: Optional[str]
    started_at: str
    finished_at: Optional[str]


@dataclass
class StageLine:
    name: str
    status: str
    duration: str  # "Xs" if both timestamps present, else ""


@dataclass
class RunDetail:
    run_id: str
    workflow: str
    status: str
    input_ref: str
    agent: Optional[str]
    branch: Optional[str]
    issue_url: Optional[str]
    pr_url: Optional[str]
    note: Optional[str]
    stages: list[StageLine] = field(default_factory=list)
    artifacts: list[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Functions
# ---------------------------------------------------------------------------

def run_rows(store: EvolutionStore) -> list[RunRow]:
    """Return RunRow list from store, newest-first (mirrors list_runs order)."""
    runs = store.list_runs()
    return [
        RunRow(
            run_id=r.run_id,
            workflow=r.workflow,
            status=r.status,
            input_ref=r.input_ref,
            agent=r.agent,
            issue_url=r.issue_url,
            pr_url=r.pr_url,
            started_at=r.started_at,
            finished_at=r.finished_at,
        )
        for r in runs
    ]


def _stage_duration(stage: StageRecord) -> str:
    """Return human-readable duration string or empty string."""
    if not stage.started_at or not stage.finished_at:
        return ""
    try:
        fmt = "%Y-%m-%dT%H:%M:%SZ"
        t0 = datetime.strptime(stage.started_at, fmt)
        t1 = datetime.strptime(stage.finished_at, fmt)
        secs = int((t1 - t0).total_seconds())
        return f"{secs}s"
    except (ValueError, TypeError):
        return ""


def _discover_artifacts(run_dir: Path) -> list[str]:
    """Return sorted list of viewable artifact paths (relative) that exist."""
    candidates: list[Path] = []

    # Fixed locations
    for name in ("issue_draft.md", "events.jsonl"):
        p = run_dir / name
        if p.exists():
            candidates.append(p)

    # stages/*.json
    stages_dir = run_dir / "stages"
    if stages_dir.is_dir():
        candidates.extend(sorted(stages_dir.glob("*.json")))

    # transcripts/*
    transcripts_dir = run_dir / "transcripts"
    if transcripts_dir.is_dir():
        candidates.extend(sorted(transcripts_dir.iterdir()))

    return sorted(str(p.relative_to(run_dir)) for p in candidates if p.is_file())


def run_detail(store: EvolutionStore, run_id: str) -> RunDetail:
    """Load a run and build a RunDetail with stage lines and existing artifacts."""
    run = store.load_run(run_id)
    run_dir = store.run_dir(run_id).resolve()

    stages = [
        StageLine(name=s.name, status=s.status, duration=_stage_duration(s))
        for s in run.stages
    ]
    artifacts = _discover_artifacts(run_dir)

    return RunDetail(
        run_id=run.run_id,
        workflow=run.workflow,
        status=run.status,
        input_ref=run.input_ref,
        agent=run.agent,
        branch=run.branch,
        issue_url=run.issue_url,
        pr_url=run.pr_url,
        note=run.note,
        stages=stages,
        artifacts=artifacts,
    )


def read_artifact(store: EvolutionStore, run_id: str, rel_path: str) -> str:
    """Read a file under the run dir. Enforces containment and caps at 200 KB."""
    run_dir = store.run_dir(run_id).resolve()
    target = (run_dir / rel_path).resolve()

    if not target.is_relative_to(run_dir):
        raise ValueError(f"rel_path escapes run dir: {rel_path!r}")

    # Read at most cap+1 bytes so a huge file is never fully loaded into memory.
    with target.open("rb") as fh:
        raw = fh.read(_MAX_ARTIFACT_BYTES + 1)
    if len(raw) > _MAX_ARTIFACT_BYTES:
        text = raw[:_MAX_ARTIFACT_BYTES].decode("utf-8", errors="replace")
        return text + f"\n\n[... truncated at {_MAX_ARTIFACT_BYTES // 1024} KB ...]"
    return raw.decode("utf-8", errors="replace")


def status_style(status: str) -> str:
    """Map an EvolutionRun status to a Rich/Textual color name."""
    _GREEN = {"issue_posted", "pr_drafted", "issue_reproduced", "pr_merged", "completed"}
    _RED = {"error"}
    _YELLOW = {"running", "planned"}

    if status in _GREEN:
        return "green"
    if status in _RED:
        return "red"
    if status in _YELLOW:
        return "yellow"
    return "white"
