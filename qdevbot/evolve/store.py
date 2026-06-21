"""Filesystem persistence for evolution runs (run dir + checkpoints + events)."""
from __future__ import annotations

import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from .schema import EvolutionRun
from .safety import env_secret_values, redact_secrets

DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "evolve" / "runs"

# A run_id must be a single safe path component (no separators, no traversal).
_RUN_ID_RE = re.compile(r"^[A-Za-z0-9_.-]+$")


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def make_run_id(workflow: str, now: Optional[datetime] = None) -> str:
    now = now or datetime.now(timezone.utc)
    return f"evo_{now.strftime('%Y-%m-%d_%H%M%S')}_{workflow}"


class EvolutionStore:
    def __init__(self, runs_root: Path = DEFAULT_RUNS_ROOT):
        self.runs_root = Path(runs_root)

    def run_dir(self, run_id: str) -> Path:
        if ".." in run_id or not _RUN_ID_RE.fullmatch(run_id):
            raise ValueError(f"unsafe run_id: {run_id!r}")
        return self.runs_root / run_id

    def create_run(self, *, workflow: str, input_kind: str, input_ref: str,
                   repo_commit: Optional[str] = None,
                   run_id: Optional[str] = None) -> EvolutionRun:
        rid = run_id or make_run_id(workflow)
        if run_id is None:
            # Auto-generated ids are second-precision; de-collide so two runs in
            # the same second never overwrite each other's run dir.
            base, n = rid, 1
            while self.run_dir(rid).exists():
                rid = f"{base}-{n}"
                n += 1
        run = EvolutionRun(
            run_id=rid, workflow=workflow, input_kind=input_kind,
            input_ref=input_ref, repo_commit=repo_commit,
            status="running", started_at=utcnow_iso(),
        )
        (self.run_dir(rid) / "stages").mkdir(parents=True, exist_ok=True)
        self.checkpoint(run)
        self.append_event(run, {"event": "run_created", "t": run.started_at})
        return run

    def checkpoint(self, run: EvolutionRun) -> None:
        d = self.run_dir(run.run_id)
        d.mkdir(parents=True, exist_ok=True)
        (d / "run.json").write_text(run.to_json())

    def write_stage(self, run: EvolutionRun, name: str, data: dict) -> str:
        d = self.run_dir(run.run_id) / "stages"
        d.mkdir(parents=True, exist_ok=True)
        payload = redact_secrets(json.dumps(data, indent=2, default=str), env_secret_values())
        (d / f"{name}.json").write_text(payload)
        return f"stages/{name}.json"

    def write_text(self, run: EvolutionRun, rel_path: str, text: str) -> str:
        run_dir = self.run_dir(run.run_id).resolve()
        p = (run_dir / rel_path).resolve()
        if not p.is_relative_to(run_dir):
            raise ValueError(f"rel_path escapes run dir: {rel_path!r}")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(redact_secrets(text, env_secret_values()))
        return rel_path

    def append_event(self, run: EvolutionRun, obj: dict) -> None:
        p = self.run_dir(run.run_id) / "events.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a") as f:
            f.write(json.dumps(obj, default=str) + "\n")

    def load_run(self, run_id: str) -> EvolutionRun:
        return EvolutionRun.from_json((self.run_dir(run_id) / "run.json").read_text())

    def list_runs(self) -> list[EvolutionRun]:
        if not self.runs_root.exists():
            return []
        out: list[EvolutionRun] = []
        for d in sorted(self.runs_root.iterdir(), reverse=True):
            rj = d / "run.json"
            if rj.exists():
                try:
                    out.append(EvolutionRun.from_json(rj.read_text()))
                except Exception as e:
                    print(f"warning: skipping unreadable run {d.name}: {e}", file=sys.stderr)
                    continue
        return out
