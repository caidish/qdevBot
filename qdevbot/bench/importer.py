"""Bulk import of curated silver tasks into this repo.

Source of truth is `qdevbench-delivery_2/` (35 main tasks) + optionally
`qdevbench-delivery_2-extras/` (8 v2-fixed tasks pending agentic validation).

Tasks the curators dropped (3 unfixable + 4 too-easy) are naturally absent from
both, so no allow/deny list lives here — we just mirror what the curators ship.

Run via `qdevbot-bench import-silver`. Idempotent: tasks already present
locally are skipped, hand-curated `.eval-meta.yaml` files are preserved (even
under --force, dst is wiped then the meta file is restored). Heavy data files
(>1 MiB CSVs under `.data/`) are intentionally omitted — they are fetched on
demand via `qdevbot-bench fetch-data`.
"""
from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

ONE_MIB = 1024 * 1024

DELIVERY_MAIN_DIRNAME = "qdevbench-delivery_2"
DELIVERY_EXTRAS_DIRNAME = "qdevbench-delivery_2-extras"
DELIVERABLE_SUBDIR = "benchmark_deliver"

EVAL_META_TEMPLATE_MAIN = """\
added_at: {today}
added_in_commit: {commit}
added_because: |
  Imported from qdevbench-delivery_2/benchmark_deliver/ — curated 35-task
  silver corpus (v2). See qdevbench-delivery_2/请先阅读此文档.md for selection
  rationale and the 14-task v2 audit.
exercises: []
source: delivery_2_main
"""

EVAL_META_TEMPLATE_EXTRAS = """\
added_at: {today}
added_in_commit: {commit}
added_because: |
  Imported from qdevbench-delivery_2-extras/benchmark_deliver/ — v2-fixed
  silver tasks (Tier 2/3/4 fixes) pending cross-harness agentic validation by
  newest models. See qdevbench-delivery_2-extras/diffs/<task_id>.md for v1→v2
  details. Tier 3 science-compromise caveat applies to E1L30LQ8Z / K0GC0X6P9 /
  U3QRIWSCO / UENCRLJI6 / VU4LQWH3Y.
exercises: []
source: delivery_2_extras
"""


@dataclass
class ImportReport:
    imported: list[str] = field(default_factory=list)
    skipped_existing: list[str] = field(default_factory=list)
    preserved_meta: list[str] = field(default_factory=list)
    upstream_issues: list[tuple[str, str]] = field(default_factory=list)
    small_csvs_added_to_allowlist: list[str] = field(default_factory=list)


def _upstream_commit(path: Path) -> str:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(path), "rev-parse", "HEAD"],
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
        if src_path.name == ".DS_Store":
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
    delivery_root: Path,
    repo_root: Path,
    force: bool = False,
    dry_run: bool = False,
    include_extras: bool = True,
) -> ImportReport:
    """Import curated silver tasks from `delivery_root/benchmark_deliver/`
    (and optionally `<delivery_root_parent>/qdevbench-delivery_2-extras/
    benchmark_deliver/`) into `repo_root/benchmark/silver/`.

    See module docstring for invariants.
    """
    delivery_root = Path(delivery_root)
    repo_root = Path(repo_root)

    main_root = delivery_root / DELIVERABLE_SUBDIR
    if not main_root.is_dir():
        raise FileNotFoundError(
            f"qdevbench-delivery_2 main corpus not found at {main_root}. "
            f"Pass --delivery-root pointing at the qdevbench-delivery_2/ directory."
        )

    sources: list[tuple[Path, str, str]] = [
        (main_root, EVAL_META_TEMPLATE_MAIN, "main"),
    ]
    if include_extras:
        extras_root = delivery_root.parent / DELIVERY_EXTRAS_DIRNAME / DELIVERABLE_SUBDIR
        if extras_root.is_dir():
            sources.append((extras_root, EVAL_META_TEMPLATE_EXTRAS, "extras"))
        # If extras dir is absent we silently skip — older deliveries may not
        # have an extras package. Not an error.

    local_root = repo_root / "benchmark" / "silver"
    local_root.mkdir(parents=True, exist_ok=True)
    commit = _upstream_commit(delivery_root)
    report = ImportReport()
    seen: dict[str, str] = {}  # task_id -> source label

    for src_root, meta_template, label in sources:
        for src in sorted(src_root.iterdir()):
            if not src.is_dir() or not src.name.startswith("QDB_"):
                continue
            task_id = src.name

            if task_id in seen:
                report.upstream_issues.append(
                    (task_id, f"duplicate: appears in both {seen[task_id]} and {label}")
                )
                continue
            seen[task_id] = label

            upstream_task_json = src / ".data" / "task.json"
            if not upstream_task_json.exists():
                report.upstream_issues.append((task_id, "missing .data/task.json"))
                continue

            dst = local_root / task_id
            already = dst.exists()
            if already and not force:
                report.skipped_existing.append(task_id)
                if (dst / ".eval-meta.yaml").exists():
                    report.preserved_meta.append(task_id)
                continue

            if not dry_run:
                # Back up .eval-meta.yaml (hand-curated provenance), wipe dst
                # so stale files from a prior task version disappear, copy, then
                # restore the meta file.
                meta_backup: str | None = None
                meta_path = dst / ".eval-meta.yaml"
                if meta_path.exists():
                    meta_backup = meta_path.read_text()
                if already:
                    shutil.rmtree(dst)
                _copy_task(src, dst)
                if meta_backup is not None:
                    meta_path.write_text(meta_backup)
                    report.preserved_meta.append(task_id)
                else:
                    meta_path.write_text(meta_template.format(
                        today=date.today().isoformat(),
                        commit=commit,
                    ))

            report.imported.append(task_id)

    if not dry_run:
        _update_gitignore_allowlist(repo_root, report)
    return report


_GITIGNORE_GLOB_META = "[]*?"


def _escape_gitignore_glob(path: str) -> str:
    """Escape gitignore glob metacharacters so a literal filename matches.
    `[ ]` are character-class delimiters and `* ?` are wildcards — a filename
    containing them must backslash-escape them or the pattern silently won't match."""
    return "".join("\\" + ch if ch in _GITIGNORE_GLOB_META else ch for ch in path)


def _update_gitignore_allowlist(repo_root: Path, report: ImportReport) -> None:
    """Add `!`-allowlist entries for any small CSV under .data/ that we just imported.

    Entries are glob-escaped (so bracketed filenames actually match) and inserted
    into the existing allowlist block right after the base rule, so the allowlist
    stays consolidated rather than accreting at EOF after unrelated sections.
    """
    gitignore = repo_root / ".gitignore"
    if not gitignore.exists():
        return
    lines = gitignore.read_text().splitlines()
    existing_set = set(lines)
    silver_dir = repo_root / "benchmark" / "silver"
    new_lines: list[str] = []
    for task_id in report.imported:
        data_dir = silver_dir / task_id / ".data"
        if not data_dir.is_dir():
            continue
        for csv in sorted(data_dir.glob("*.csv")):
            rel = csv.relative_to(repo_root).as_posix()
            line = "!" + _escape_gitignore_glob(rel)
            if line in existing_set:
                continue
            new_lines.append(line)
            report.small_csvs_added_to_allowlist.append(rel)
    if not new_lines:
        return
    base_rule = "benchmark/silver/*/.data/*.csv"
    if base_rule in lines:
        i = lines.index(base_rule)
        j = i + 1
        while j < len(lines) and lines[j].startswith("!benchmark/silver/"):
            j += 1
        block = sorted(set(lines[i + 1:j]) | set(new_lines))
        lines = lines[: i + 1] + block + lines[j:]
        gitignore.write_text("\n".join(lines) + "\n")
    else:
        with gitignore.open("a") as f:
            f.write("\n".join(new_lines) + "\n")
