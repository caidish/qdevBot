"""Manifest schema for one batch run.

A manifest is a JSON document that lives at <run-dir>/manifest.json. It
records every task in the batch (status, reward, paths) plus batch-level
metadata. Used by the orchestrator to write progress and by the grader and
report commands to read it back.
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Iterable, Literal, Optional

TaskStatus = Literal["smoke_pass", "smoke_fail", "error", "timeout"]


@dataclass
class TaskRow:
    task_id: str
    seed: int                            # 0..N-1; 0 for single-seed runs.
    status: TaskStatus
    reward: int
    duration_seconds: float
    exit_code: int
    db_count: int
    png_count: int
    trace_path: Optional[str]            # relative to run dir, or None if missing
    grade: Optional[dict]                # populated by `bench grade`

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "TaskRow":
        return cls(**d)


@dataclass
class Summary:
    total: int
    smoke_pass: int
    smoke_fail: int
    error: int
    timeout: int

    @classmethod
    def from_rows(cls, rows: Iterable[TaskRow]) -> "Summary":
        rows = list(rows)
        return cls(
            total=len(rows),
            smoke_pass=sum(1 for r in rows if r.status == "smoke_pass"),
            smoke_fail=sum(1 for r in rows if r.status == "smoke_fail"),
            error=sum(1 for r in rows if r.status == "error"),
            timeout=sum(1 for r in rows if r.status == "timeout"),
        )


@dataclass
class Manifest:
    run_id: str
    tier: str                            # "silver" | "golden"
    task_root: str                       # absolute path to <task-root> dir
    qdevbot_commit: Optional[str]
    model: str
    started_at: str                      # ISO8601 UTC
    finished_at: Optional[str]
    parallel: int
    seeds: int                           # how many seeds per task this run used
    note: Optional[str] = None           # free-text from --note
    tasks: list[TaskRow] = field(default_factory=list)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["tasks"] = [r.to_dict() for r in self.tasks]
        d["summary"] = Summary.from_rows(self.tasks).__dict__
        return d

    def write(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.to_dict(), indent=2), encoding="utf-8")

    @classmethod
    def read(cls, path: Path) -> "Manifest":
        d = json.loads(path.read_text(encoding="utf-8"))
        d.pop("summary", None)           # derived; never stored as truth
        d["tasks"] = [TaskRow.from_dict(r) for r in d.get("tasks", [])]
        return cls(**d)

    def upsert(self, row: TaskRow) -> None:
        """Replace any existing row with the same (task_id, seed); otherwise append."""
        for i, existing in enumerate(self.tasks):
            if existing.task_id == row.task_id and existing.seed == row.seed:
                self.tasks[i] = row
                return
        self.tasks.append(row)


def resume_filter(
    requested: list[tuple[str, int]],
    existing: list[TaskRow],
) -> list[tuple[str, int]]:
    """Return the subset of requested (task_id, seed) pairs that should be re-run.

    Per the spec: smoke_pass and smoke_fail are kept as-is; error and timeout
    are re-run; pairs not in the manifest at all are run for the first time.
    """
    keep_status = {"smoke_pass", "smoke_fail"}
    done = {(r.task_id, r.seed) for r in existing if r.status in keep_status}
    return [pair for pair in requested if pair not in done]
