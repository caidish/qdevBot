"""Bulk import of upstream qdevbench silver tasks into this repo.

Run via `qdevbot-bench import-silver`. Idempotent: tasks already present
locally are skipped, hand-curated `.eval-meta.yaml` files are preserved.
Heavy data files (>1 MiB CSVs under `.data/`) are intentionally omitted —
they are fetched on demand via `qdevbot-bench fetch-data`.
"""
from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Optional

ONE_MIB = 1024 * 1024
EVAL_META_TEMPLATE = """\
added_at: {today}
added_in_commit: {commit}
added_because: |
  Bulk import of qdevbench silver tier for systematic benchmarking.
  See docs/superpowers/specs/2026-05-02-systematic-silver-benchmark-design.md.
exercises: []
"""


@dataclass
class ImportReport:
    imported: list[str] = field(default_factory=list)
    skipped_existing: list[str] = field(default_factory=list)
    preserved_meta: list[str] = field(default_factory=list)
    upstream_issues: list[tuple[str, str]] = field(default_factory=list)
    small_csvs_added_to_allowlist: list[str] = field(default_factory=list)


def _upstream_commit(qdevbench_root: Path) -> str:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(qdevbench_root), "rev-parse", "HEAD"],
            stderr=subprocess.DEVNULL,
        )
        return out.decode().strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return "unknown"


def _copy_task(src: Path, dst: Path) -> None:
    """Copy src tree into dst, omitting big CSVs under .data/ and __pycache__/."""
    for src_path in src.rglob("*"):
        if "__pycache__" in src_path.parts:
            continue
        rel = src_path.relative_to(src)
        dst_path = dst / rel
        if src_path.is_dir():
            dst_path.mkdir(parents=True, exist_ok=True)
            continue
        # Skip CSVs strictly larger than 1 MiB under .data/.
        if (
            src_path.suffix == ".csv"
            and len(rel.parts) >= 2
            and rel.parts[0] == ".data"
            and src_path.stat().st_size > ONE_MIB
        ):
            continue
        dst_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_path, dst_path)


def import_silver(
    *,
    qdevbench_root: Path,
    repo_root: Path,
    force: bool = False,
    dry_run: bool = False,
) -> ImportReport:
    """Import all silver tasks from `qdevbench_root/benchmark_silver/` into
    `repo_root/benchmark/silver/`. See module docstring for invariants."""
    qdevbench_root = Path(qdevbench_root)
    repo_root = Path(repo_root)
    upstream_root = qdevbench_root / "benchmark_silver"
    if not upstream_root.is_dir():
        raise FileNotFoundError(f"qdevbench silver corpus not found at {upstream_root}")

    local_root = repo_root / "benchmark" / "silver"
    local_root.mkdir(parents=True, exist_ok=True)
    commit = _upstream_commit(qdevbench_root)
    report = ImportReport()

    for src in sorted(upstream_root.iterdir()):
        if not src.is_dir() or not src.name.startswith("QDB_"):
            continue
        task_id = src.name
        upstream_task_json = src / ".data" / "task.json"
        if not upstream_task_json.exists():
            report.upstream_issues.append((task_id, "missing .data/task.json"))
            continue

        dst = local_root / task_id
        already = dst.exists()
        if already and not force:
            report.skipped_existing.append(task_id)
            # Even on skip, note that we preserved any existing .eval-meta.yaml.
            if (dst / ".eval-meta.yaml").exists():
                report.preserved_meta.append(task_id)
            continue

        if not dry_run:
            _copy_task(src, dst)
            meta_path = dst / ".eval-meta.yaml"
            if not meta_path.exists():
                meta_path.write_text(EVAL_META_TEMPLATE.format(
                    today=date.today().isoformat(),
                    commit=commit,
                ))
            else:
                report.preserved_meta.append(task_id)

        report.imported.append(task_id)

    if not dry_run:
        _update_gitignore_allowlist(repo_root, report)
    return report


def _update_gitignore_allowlist(repo_root: Path, report: ImportReport) -> None:
    """Append `!`-allowlist entries for any small CSV under .data/ that we just imported."""
    gitignore = repo_root / ".gitignore"
    if not gitignore.exists():
        return
    existing = gitignore.read_text().splitlines()
    existing_set = set(existing)
    silver_dir = repo_root / "benchmark" / "silver"
    new_lines: list[str] = []
    for task_id in report.imported:
        data_dir = silver_dir / task_id / ".data"
        if not data_dir.is_dir():
            continue
        for csv in sorted(data_dir.glob("*.csv")):
            rel = csv.relative_to(repo_root).as_posix()
            line = f"!{rel}"
            if line in existing_set:
                continue
            new_lines.append(line)
            report.small_csvs_added_to_allowlist.append(rel)
    if new_lines:
        with gitignore.open("a") as f:
            f.write("\n".join(new_lines) + "\n")
