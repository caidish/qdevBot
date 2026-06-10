"""Fetch heavy gitignored CSVs from the upstream qdevbench checkout.

The runner needs every CSV referenced by `station.yaml`'s `data_file:` field
to be present locally — the sidecar's device.py reads them at simulation time.
This module makes that fetch explicit and idempotent so a fresh clone can run
the benchmark with one command.
"""
from __future__ import annotations

import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class FetchReport:
    fetched: list[tuple[str, str, int]] = field(default_factory=list)   # (task_id, basename, bytes)
    already_present: list[tuple[str, str]] = field(default_factory=list)
    missing_upstream: list[tuple[str, str]] = field(default_factory=list)


def _parse_data_file(station_yaml: Path) -> list[str]:
    """Return basenames referenced by `data_file:` lines in station.yaml.

    We deliberately use a regex instead of a YAML parser to avoid a runtime
    dep — station.yaml `data_file:` lines are flat strings.
    """
    if not station_yaml.exists():
        return []
    text = station_yaml.read_text(encoding="utf-8")
    out = []
    for m in re.finditer(r"^\s*data_file:\s*(.+?)\s*$", text, re.MULTILINE):
        raw = m.group(1).strip().strip('"').strip("'")
        out.append(Path(raw).name)
    return out


def required_csvs(silver_dir: Path) -> dict[str, list[str]]:
    """Return {task_id: [csv_basename, ...]} for every task in silver_dir."""
    silver_dir = Path(silver_dir)
    out: dict[str, list[str]] = {}
    if not silver_dir.is_dir():
        return out
    for task_dir in sorted(silver_dir.iterdir()):
        if not (task_dir.is_dir() and task_dir.name.startswith("QDB_")):
            continue
        names = _parse_data_file(task_dir / "station.yaml")
        if names:
            out[task_dir.name] = names
    return out


def fetch_data(
    *,
    qdevbench_root: Path,
    repo_root: Path,
    only_task: str | None = None,
    check_only: bool = False,
) -> FetchReport:
    """Copy missing CSVs into local task .data/ dirs from upstream qdevbench."""
    qdevbench_root = Path(qdevbench_root)
    repo_root = Path(repo_root)
    silver = repo_root / "benchmark" / "silver"
    upstream_silver = qdevbench_root / "benchmark_silver"
    report = FetchReport()

    needed = required_csvs(silver)
    for task_id, basenames in needed.items():
        if only_task and task_id != only_task:
            continue
        for name in basenames:
            local = silver / task_id / ".data" / name
            if local.exists():
                report.already_present.append((task_id, name))
                continue
            src = upstream_silver / task_id / ".data" / name
            if not src.exists():
                report.missing_upstream.append((task_id, name))
                continue
            if not check_only:
                local.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, local)
            report.fetched.append((task_id, name, src.stat().st_size))
    return report


def check_all(*, qdevbench_root: Path, repo_root: Path) -> FetchReport:
    """Convenience wrapper used by `cmd_checkpoint` pre-flight."""
    return fetch_data(qdevbench_root=qdevbench_root, repo_root=repo_root, check_only=True)
