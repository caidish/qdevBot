"""Run-level dataclasses for the evolver. `run.json` is an EvolutionRun."""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from typing import Optional


@dataclass
class StageRecord:
    name: str
    status: str                          # "ok" | "skipped" | "error" | "running"
    started_at: str
    finished_at: Optional[str] = None
    output_path: Optional[str] = None    # run-relative path to the stage checkpoint
    error: Optional[str] = None


@dataclass
class EvolutionRun:
    run_id: str
    workflow: str                        # "bench_to_issue" | "issue_to_pr"
    input_kind: str                      # "bench_run" | "github_issue"
    input_ref: str
    repo_commit: Optional[str] = None
    layer: Optional[str] = None          # "memory" | "tools" | "architecture"
    sandbox_path: Optional[str] = None
    branch: Optional[str] = None
    agent: Optional[str] = None
    status: str = "pending"
    stages: list[StageRecord] = field(default_factory=list)
    artifacts: list[str] = field(default_factory=list)
    score_delta: Optional[float] = None
    issue_url: Optional[str] = None
    pr_url: Optional[str] = None
    started_at: str = ""
    finished_at: Optional[str] = None
    note: Optional[str] = None
    triage_category: Optional[str] = None  # "cat-1" | "cat-2" | "cat-3" (triage workflow)

    def to_dict(self) -> dict:
        return asdict(self)

    def to_json(self) -> str:
        return json.dumps(self.to_dict(), indent=2)

    @classmethod
    def from_dict(cls, d: dict) -> "EvolutionRun":
        d = dict(d)
        d["stages"] = [StageRecord(**s) for s in d.get("stages", [])]
        return cls(**d)

    @classmethod
    def from_json(cls, text: str) -> "EvolutionRun":
        return cls.from_dict(json.loads(text))
