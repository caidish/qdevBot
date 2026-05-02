# Systematic silver benchmark — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Import the remaining 49 silver tasks from qdevbench and run a first systematic benchmark across all 50, with cross-harness reference grades joined into the report.

**Architecture:** Three new Python modules under `qdevbot/bench/` (`importer.py`, `fetcher.py`, `cross_harness.py`), three new CLI subcommands (`import-silver`, `fetch-data`, plus a `--cross-harness` flag on `checkpoint`/`report`), one runner pre-flight check for missing CSVs, and one `.gitignore` rule that keeps heavy CSVs (>1 MB) out of git. All changes preserve the existing `qdevbot-bench` CLI surface.

**Tech Stack:** Python 3.10+, pytest, the existing `qdevbot.bench.*` modules, the upstream `qdevbench` CSV grade corpus at `responses_silver/grades_silver.csv/all_grades.csv`, Docker for the runner (unchanged).

**Spec:** `docs/superpowers/specs/2026-05-02-systematic-silver-benchmark-design.md`.

**Test environment:**
```bash
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
cd /Users/caijiaqi/Documents/GitHub/qdevBot
```
All `pytest` invocations run from the repo root after activating `instrMCPdev`.

---

## File structure

| Path | Action | Responsibility |
|---|---|---|
| `.gitignore` | Modify | Add `benchmark/silver/*/.data/*.csv` blanket rule + `!`-allowlist for the existing committed CSV |
| `qdevbot/bench/importer.py` | Create | Bulk import of upstream silver tasks; writes `.eval-meta.yaml`; updates gitignore allowlist |
| `qdevbot/bench/fetcher.py` | Create | Copies missing heavy CSVs from upstream into local task dirs; supports `--check` mode |
| `qdevbot/bench/cross_harness.py` | Create | Loads `responses_silver/grades_silver.csv/all_grades.csv`, computes per-task median/best/n |
| `qdevbot/bench/runner.py:73-94` | Modify | Pre-flight check: error early if any required CSV is missing |
| `qdevbot/bench/cli.py` | Modify | Add `import-silver` and `fetch-data` subcommands; add `--cross-harness` flag to `checkpoint` and `report` |
| `qdevbot/bench/compare.py` | Modify | Render cross-harness columns when comparison dict carries them |
| `tests/test_bench_importer.py` | Create | Unit tests for importer (idempotent, dry-run, preserve meta, upstream-issues, allowlist) |
| `tests/test_bench_fetcher.py` | Create | Unit tests for fetcher (detect CSVs, copy, --check mode, missing-upstream) |
| `tests/test_bench_cross_harness.py` | Create | Unit tests for cross-harness loader + caching |
| `manual_test.md` | Create | End-to-end test plan for the full run |
| `TODO.md` | Modify | Record completion at the end |

**Decomposition rationale:**
- One Python module per CLI subcommand keeps each file small (~150 LOC) and independently testable.
- The runner change is surgical (one new check inside `run_one_task`) — no need to split.
- Cross-harness logic is isolated from `compare.py` so the loader can be reused later (e.g., dashboard).

---

## Task 1: Gitignore convention for heavy CSVs

**Files:**
- Modify: `.gitignore`

The blanket rule excludes every CSV under `benchmark/silver/*/.data/`. The `!` allowlist keeps the existing committed CSV (and any future small ones the importer adds) tracked.

- [ ] **Step 1: Edit `.gitignore`**

Append this block after the existing `# Python` section:

```gitignore
# Heavy benchmark data — fetched on demand via `qdevbot-bench fetch-data`.
# Importer maintains the !-allowlist below for CSVs ≤1 MiB that we commit.
benchmark/silver/*/.data/*.csv
!benchmark/silver/QDB_11I1RKMGG/.data/QDB-11I1RKMGG_panel_a.csv
```

- [ ] **Step 2: Verify the existing committed CSV stays tracked**

Run:
```bash
git check-ignore -v benchmark/silver/QDB_11I1RKMGG/.data/QDB-11I1RKMGG_panel_a.csv
```
Expected output (the trailing `!` rule wins):
```
.gitignore:<line>:!benchmark/silver/QDB_11I1RKMGG/.data/QDB-11I1RKMGG_panel_a.csv  benchmark/silver/QDB_11I1RKMGG/.data/QDB-11I1RKMGG_panel_a.csv
```

Also verify `git status` shows only `.gitignore` modified (no CSV deletions).

- [ ] **Step 3: Commit**

```bash
git add .gitignore
git commit -m "chore(bench): gitignore heavy silver CSVs with allowlist"
```

---

## Task 2: `importer.py` — copy upstream tasks (TDD)

**Files:**
- Create: `qdevbot/bench/importer.py`
- Create: `tests/test_bench_importer.py`

The importer scans `<QDEVBENCH_ROOT>/benchmark_silver/QDB_*/`, copies each missing task into `benchmark/silver/`, omitting CSVs strictly larger than 1 MiB and any `__pycache__/` dirs. It writes a uniform `.eval-meta.yaml` for new tasks (never overwriting existing ones), updates the gitignore allowlist for committed CSVs, and returns an `ImportReport` capturing what happened — including upstream issues to file.

### Step 1: Write the failing test for the happy-path import

- [ ] **Step 1: Create `tests/test_bench_importer.py`**

```python
"""Tests for qdevbot.bench.importer."""
from __future__ import annotations

import json
from pathlib import Path

import pytest


def _fake_upstream_task(root: Path, task_id: str, *, big_csv_bytes: int = 0) -> Path:
    """Build a minimal upstream task tree under root/benchmark_silver/<task_id>/."""
    task_dir = root / "benchmark_silver" / task_id
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps(
        {"id": task_id.replace("_", "-"), "prompt": "test"}
    ))
    # Always include a small CSV (under 1 MiB) so we exercise the allowlist path.
    (task_dir / ".data" / f"{task_id}_small.csv").write_text("a,b\n1,2\n")
    if big_csv_bytes:
        # Strictly > 1 MiB to be skipped.
        (task_dir / ".data" / f"{task_id}_big.csv").write_bytes(b"x" * big_csv_bytes)
    (task_dir / "station.yaml").write_text("station: minimal\n")
    return task_dir


def test_import_silver_copies_task_and_skips_big_csv(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    upstream = tmp_path / "qdevbench"
    local_repo = tmp_path / "qdevbot"
    (local_repo / "benchmark" / "silver").mkdir(parents=True)
    (local_repo / ".gitignore").write_text(
        "benchmark/silver/*/.data/*.csv\n"
    )

    _fake_upstream_task(upstream, "QDB_NEW1", big_csv_bytes=2 * 1024 * 1024)

    report = import_silver(qdevbench_root=upstream, repo_root=local_repo)

    # The .data/task.json is required; small CSV copied; big CSV skipped.
    assert (local_repo / "benchmark" / "silver" / "QDB_NEW1" / ".data" / "task.json").exists()
    assert (local_repo / "benchmark" / "silver" / "QDB_NEW1" / ".data" / "QDB_NEW1_small.csv").exists()
    assert not (local_repo / "benchmark" / "silver" / "QDB_NEW1" / ".data" / "QDB_NEW1_big.csv").exists()
    assert (local_repo / "benchmark" / "silver" / "QDB_NEW1" / "station.yaml").exists()

    # .eval-meta.yaml auto-stub written.
    meta = (local_repo / "benchmark" / "silver" / "QDB_NEW1" / ".eval-meta.yaml").read_text()
    assert "added_at:" in meta
    assert "added_in_commit:" in meta
    assert "Bulk import" in meta

    # ImportReport surfaces what we did.
    assert report.imported == ["QDB_NEW1"]
    assert report.skipped_existing == []
    assert report.upstream_issues == []
```

- [ ] **Step 2: Run the test to confirm it fails with ImportError**

```bash
pytest tests/test_bench_importer.py::test_import_silver_copies_task_and_skips_big_csv -v
```
Expected: FAIL with `ModuleNotFoundError: No module named 'qdevbot.bench.importer'`.

### Step 3: Implement the minimal `importer.py`

- [ ] **Step 3: Create `qdevbot/bench/importer.py`**

```python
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
```

- [ ] **Step 4: Run the test to confirm it passes**

```bash
pytest tests/test_bench_importer.py::test_import_silver_copies_task_and_skips_big_csv -v
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/importer.py tests/test_bench_importer.py
git commit -m "feat(bench): importer for bulk silver task copy with auto .eval-meta.yaml"
```

### Step 6: Add idempotency test + verify it passes against the implementation

- [ ] **Step 6: Append the idempotency test to `tests/test_bench_importer.py`**

```python
def test_import_silver_is_idempotent(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    upstream = tmp_path / "qdevbench"
    local_repo = tmp_path / "qdevbot"
    (local_repo / "benchmark" / "silver").mkdir(parents=True)
    (local_repo / ".gitignore").write_text("benchmark/silver/*/.data/*.csv\n")

    _fake_upstream_task(upstream, "QDB_X")

    first = import_silver(qdevbench_root=upstream, repo_root=local_repo)
    second = import_silver(qdevbench_root=upstream, repo_root=local_repo)

    assert first.imported == ["QDB_X"]
    assert second.imported == []
    assert second.skipped_existing == ["QDB_X"]
```

- [ ] **Step 7: Run the new test**

```bash
pytest tests/test_bench_importer.py::test_import_silver_is_idempotent -v
```
Expected: PASS.

### Step 8: Add `.eval-meta.yaml` preservation test

- [ ] **Step 8: Append preservation test**

```python
def test_import_silver_preserves_existing_eval_meta(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    upstream = tmp_path / "qdevbench"
    local_repo = tmp_path / "qdevbot"
    silver = local_repo / "benchmark" / "silver"
    silver.mkdir(parents=True)
    (local_repo / ".gitignore").write_text("benchmark/silver/*/.data/*.csv\n")

    # Pre-existing local task with hand-curated meta.
    existing = silver / "QDB_OLD"
    (existing / ".data").mkdir(parents=True)
    (existing / ".eval-meta.yaml").write_text("added_because: |\n  HAND-CURATED\n")

    _fake_upstream_task(upstream, "QDB_OLD")

    report = import_silver(qdevbench_root=upstream, repo_root=local_repo, force=True)
    assert "QDB_OLD" in report.preserved_meta
    # Hand-curated content survives even with --force.
    assert "HAND-CURATED" in (existing / ".eval-meta.yaml").read_text()
```

- [ ] **Step 9: Run preservation test**

```bash
pytest tests/test_bench_importer.py::test_import_silver_preserves_existing_eval_meta -v
```
Expected: PASS.

### Step 10: Add upstream-issue capture test

- [ ] **Step 10: Append upstream-issue test**

```python
def test_import_silver_records_upstream_issue_for_missing_task_json(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    upstream = tmp_path / "qdevbench"
    local_repo = tmp_path / "qdevbot"
    (local_repo / "benchmark" / "silver").mkdir(parents=True)
    (local_repo / ".gitignore").write_text("benchmark/silver/*/.data/*.csv\n")

    # Upstream task without .data/task.json.
    broken = upstream / "benchmark_silver" / "QDB_BROKEN"
    broken.mkdir(parents=True)
    (broken / "station.yaml").write_text("x\n")

    report = import_silver(qdevbench_root=upstream, repo_root=local_repo)
    assert report.imported == []
    assert ("QDB_BROKEN", "missing .data/task.json") in report.upstream_issues
```

- [ ] **Step 11: Run upstream-issue test**

```bash
pytest tests/test_bench_importer.py::test_import_silver_records_upstream_issue_for_missing_task_json -v
```
Expected: PASS.

### Step 12: Add gitignore-allowlist test

- [ ] **Step 12: Append allowlist test**

```python
def test_import_silver_appends_small_csv_to_gitignore_allowlist(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    upstream = tmp_path / "qdevbench"
    local_repo = tmp_path / "qdevbot"
    (local_repo / "benchmark" / "silver").mkdir(parents=True)
    gitignore = local_repo / ".gitignore"
    gitignore.write_text("benchmark/silver/*/.data/*.csv\n")

    _fake_upstream_task(upstream, "QDB_AL1")

    report = import_silver(qdevbench_root=upstream, repo_root=local_repo)
    assert "benchmark/silver/QDB_AL1/.data/QDB_AL1_small.csv" in report.small_csvs_added_to_allowlist

    text = gitignore.read_text()
    assert "!benchmark/silver/QDB_AL1/.data/QDB_AL1_small.csv" in text
```

- [ ] **Step 13: Run allowlist test**

```bash
pytest tests/test_bench_importer.py::test_import_silver_appends_small_csv_to_gitignore_allowlist -v
```
Expected: PASS.

### Step 14: Add dry-run test

- [ ] **Step 14: Append dry-run test**

```python
def test_import_silver_dry_run_modifies_nothing(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    upstream = tmp_path / "qdevbench"
    local_repo = tmp_path / "qdevbot"
    (local_repo / "benchmark" / "silver").mkdir(parents=True)
    (local_repo / ".gitignore").write_text("benchmark/silver/*/.data/*.csv\n")

    _fake_upstream_task(upstream, "QDB_DRY")

    report = import_silver(qdevbench_root=upstream, repo_root=local_repo, dry_run=True)
    assert report.imported == ["QDB_DRY"]
    # Nothing actually written.
    assert not (local_repo / "benchmark" / "silver" / "QDB_DRY").exists()
```

- [ ] **Step 15: Run dry-run test**

```bash
pytest tests/test_bench_importer.py::test_import_silver_dry_run_modifies_nothing -v
```
Expected: PASS.

- [ ] **Step 16: Commit all importer tests**

```bash
git add tests/test_bench_importer.py
git commit -m "test(bench): cover importer idempotency, preservation, dry-run, allowlist"
```

---

## Task 3: Wire `import-silver` subcommand in `cli.py`

**Files:**
- Modify: `qdevbot/bench/cli.py`

- [ ] **Step 1: Add `cmd_import_silver` and parser entry in `cli.py`**

Append `cmd_import_silver` after `cmd_init`:

```python
def cmd_import_silver(args, defaults) -> int:
    from .importer import import_silver

    qdevbench_root = Path(_resolve(args, defaults, "qdevbench_root", "QDEVBENCH_ROOT",
                                   Path.home() / "Documents" / "GitHub" / "qdevbench"))
    repo_root = REPO_ROOT
    report = import_silver(
        qdevbench_root=qdevbench_root,
        repo_root=repo_root,
        force=bool(args.force),
        dry_run=bool(args.dry_run),
    )
    print(f"## Imported ({len(report.imported)})")
    for tid in report.imported:
        print(f"- {tid}")
    if report.skipped_existing:
        print(f"\n## Skipped (already present) ({len(report.skipped_existing)})")
        for tid in report.skipped_existing:
            note = " (preserved hand-curated .eval-meta.yaml)" if tid in report.preserved_meta else ""
            print(f"- {tid}{note}")
    if report.upstream_issues:
        print(f"\n## Upstream issues to file ({len(report.upstream_issues)})")
        for tid, reason in report.upstream_issues:
            print(f"- {tid}: {reason}")
    if report.small_csvs_added_to_allowlist:
        print(f"\n## Gitignore allowlist updated for {len(report.small_csvs_added_to_allowlist)} small CSVs")
    return 0
```

In `build_parser()`, before the final `return p`, add:

```python
    pis = sub.add_parser("import-silver", parents=[common])
    pis.add_argument("--qdevbench-root", dest="qdevbench_root")
    pis.add_argument("--force", action="store_true")
    pis.add_argument("--dry-run", dest="dry_run", action="store_true")
    pis.set_defaults(func=cmd_import_silver)
```

- [ ] **Step 2: Smoke-test the subcommand from the CLI**

```bash
python -m qdevbot.bench.cli import-silver --help
```
Expected: usage banner that includes `--qdevbench-root`, `--force`, `--dry-run`.

- [ ] **Step 3: Dry-run against the real upstream qdevbench checkout**

```bash
python -m qdevbot.bench.cli import-silver --dry-run \
    --qdevbench-root ~/Documents/GitHub/qdevbench
```
Expected: a list of ~49 task IDs under `## Imported`, with `QDB_11I1RKMGG` under `## Skipped (already present)`.

- [ ] **Step 4: Commit**

```bash
git add qdevbot/bench/cli.py
git commit -m "feat(bench): qdevbot-bench import-silver subcommand"
```

---

## Task 4: `fetcher.py` — copy missing heavy CSVs (TDD)

**Files:**
- Create: `qdevbot/bench/fetcher.py`
- Create: `tests/test_bench_fetcher.py`

The fetcher walks `benchmark/silver/`, parses `station.yaml` for `data_file:` references, and copies any missing CSV from `<QDEVBENCH_ROOT>/benchmark_silver/<id>/.data/<basename>`. `--check` mode reports without copying and exits non-zero if anything is missing.

### Step 1: Write the failing test for required-CSV detection

- [ ] **Step 1: Create `tests/test_bench_fetcher.py`**

```python
"""Tests for qdevbot.bench.fetcher."""
from __future__ import annotations
from pathlib import Path

import pytest


def _make_local_task(silver_dir: Path, task_id: str, *, station_csv: str) -> Path:
    """Build a local task tree with station.yaml referencing a CSV (which we don't create)."""
    task_dir = silver_dir / task_id
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / "station.yaml").write_text(
        f"station:\n  device:\n    data_file: .data/{station_csv}\n"
    )
    return task_dir


def _make_upstream_csv(upstream_root: Path, task_id: str, csv_name: str, content: bytes) -> Path:
    p = upstream_root / "benchmark_silver" / task_id / ".data" / csv_name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(content)
    return p


def test_required_csvs_lists_files_referenced_by_station_yaml(tmp_path: Path):
    from qdevbot.bench.fetcher import required_csvs

    silver = tmp_path / "benchmark" / "silver"
    silver.mkdir(parents=True)
    _make_local_task(silver, "QDB_F1", station_csv="QDB-F1_panel_a.csv")

    required = required_csvs(silver)
    assert required == {"QDB_F1": ["QDB-F1_panel_a.csv"]}
```

- [ ] **Step 2: Run the test to confirm it fails**

```bash
pytest tests/test_bench_fetcher.py::test_required_csvs_lists_files_referenced_by_station_yaml -v
```
Expected: FAIL with `ModuleNotFoundError`.

### Step 3: Implement `fetcher.py`

- [ ] **Step 3: Create `qdevbot/bench/fetcher.py`**

```python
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
    text = station_yaml.read_text()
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
```

- [ ] **Step 4: Run the test to confirm it passes**

```bash
pytest tests/test_bench_fetcher.py::test_required_csvs_lists_files_referenced_by_station_yaml -v
```
Expected: PASS.

### Step 5: Add tests for the fetch-and-skip behavior

- [ ] **Step 5: Append fetch-vs-skip tests**

```python
def test_fetch_data_copies_missing_csv(tmp_path: Path):
    from qdevbot.bench.fetcher import fetch_data

    upstream = tmp_path / "qdevbench"
    repo = tmp_path / "qdevbot"
    silver = repo / "benchmark" / "silver"
    silver.mkdir(parents=True)
    _make_local_task(silver, "QDB_F2", station_csv="QDB-F2_big.csv")
    _make_upstream_csv(upstream, "QDB_F2", "QDB-F2_big.csv", b"y" * 100)

    report = fetch_data(qdevbench_root=upstream, repo_root=repo)
    assert (silver / "QDB_F2" / ".data" / "QDB-F2_big.csv").read_bytes() == b"y" * 100
    assert ("QDB_F2", "QDB-F2_big.csv", 100) in report.fetched
    assert report.missing_upstream == []


def test_fetch_data_skips_already_present(tmp_path: Path):
    from qdevbot.bench.fetcher import fetch_data

    upstream = tmp_path / "qdevbench"
    repo = tmp_path / "qdevbot"
    silver = repo / "benchmark" / "silver"
    silver.mkdir(parents=True)
    task = _make_local_task(silver, "QDB_F3", station_csv="QDB-F3.csv")
    (task / ".data" / "QDB-F3.csv").write_bytes(b"local")
    _make_upstream_csv(upstream, "QDB_F3", "QDB-F3.csv", b"upstream")

    report = fetch_data(qdevbench_root=upstream, repo_root=repo)
    assert report.fetched == []
    assert ("QDB_F3", "QDB-F3.csv") in report.already_present
    # Local copy untouched.
    assert (task / ".data" / "QDB-F3.csv").read_bytes() == b"local"


def test_fetch_data_check_only_does_not_copy(tmp_path: Path):
    from qdevbot.bench.fetcher import fetch_data

    upstream = tmp_path / "qdevbench"
    repo = tmp_path / "qdevbot"
    silver = repo / "benchmark" / "silver"
    silver.mkdir(parents=True)
    _make_local_task(silver, "QDB_F4", station_csv="QDB-F4.csv")
    _make_upstream_csv(upstream, "QDB_F4", "QDB-F4.csv", b"z")

    report = fetch_data(qdevbench_root=upstream, repo_root=repo, check_only=True)
    assert ("QDB_F4", "QDB-F4.csv", 1) in report.fetched
    assert not (silver / "QDB_F4" / ".data" / "QDB-F4.csv").exists()


def test_fetch_data_records_missing_upstream(tmp_path: Path):
    from qdevbot.bench.fetcher import fetch_data

    upstream = tmp_path / "qdevbench"
    (upstream / "benchmark_silver").mkdir(parents=True)
    repo = tmp_path / "qdevbot"
    silver = repo / "benchmark" / "silver"
    silver.mkdir(parents=True)
    _make_local_task(silver, "QDB_F5", station_csv="QDB-F5.csv")

    report = fetch_data(qdevbench_root=upstream, repo_root=repo)
    assert ("QDB_F5", "QDB-F5.csv") in report.missing_upstream
    assert report.fetched == []
```

- [ ] **Step 6: Run all fetcher tests**

```bash
pytest tests/test_bench_fetcher.py -v
```
Expected: all 5 tests PASS.

- [ ] **Step 7: Commit**

```bash
git add qdevbot/bench/fetcher.py tests/test_bench_fetcher.py
git commit -m "feat(bench): fetcher for heavy CSVs from upstream qdevbench"
```

---

## Task 5: Wire `fetch-data` subcommand + `checkpoint` pre-flight

**Files:**
- Modify: `qdevbot/bench/cli.py`

- [ ] **Step 1: Add `cmd_fetch_data` to `cli.py`**

After `cmd_import_silver`, add:

```python
def cmd_fetch_data(args, defaults) -> int:
    from .fetcher import fetch_data

    qdevbench_root = Path(_resolve(args, defaults, "qdevbench_root", "QDEVBENCH_ROOT",
                                   Path.home() / "Documents" / "GitHub" / "qdevbench"))
    repo_root = REPO_ROOT
    report = fetch_data(
        qdevbench_root=qdevbench_root,
        repo_root=repo_root,
        only_task=getattr(args, "task", None),
        check_only=bool(args.check),
    )
    total_bytes = sum(b for _, _, b in report.fetched)
    verb = "Would fetch" if args.check else "Fetched"
    print(f"{verb}: {len(report.fetched)} files ({total_bytes / 1_048_576:.1f} MiB)")
    print(f"Already present: {len(report.already_present)}")
    if report.missing_upstream:
        print(f"\n## Upstream issues to file ({len(report.missing_upstream)})")
        for tid, name in report.missing_upstream:
            print(f"- {tid}: missing {name}")
    if args.check and report.fetched:
        return 1
    return 0
```

In `build_parser()`, add:

```python
    pf = sub.add_parser("fetch-data", parents=[common])
    pf.add_argument("--qdevbench-root", dest="qdevbench_root")
    pf.add_argument("--task", help="scope to one task id")
    pf.add_argument("--check", action="store_true",
                    help="report what would be fetched; exit 1 if anything missing")
    pf.set_defaults(func=cmd_fetch_data)
```

- [ ] **Step 2: Pre-flight in `cmd_checkpoint`**

In `cmd_checkpoint` (around line 200, just after the `task_ids` selection and before `print(f"[checkpoint] {len(task_ids)} ...`), add:

```python
    # Pre-flight: every task's required CSV must be present locally.
    from .fetcher import check_all
    qdevbench_root = Path(_resolve(args, defaults, "qdevbench_root", "QDEVBENCH_ROOT",
                                   Path.home() / "Documents" / "GitHub" / "qdevbench"))
    pf = check_all(qdevbench_root=qdevbench_root, repo_root=REPO_ROOT)
    if pf.fetched:
        print(f"[checkpoint] {len(pf.fetched)} tasks have missing data files. Run:")
        print(f"  qdevbot-bench fetch-data --qdevbench-root {qdevbench_root}")
        print("Aborting.")
        return 2
```

Also add `--qdevbench-root` to the `pck` parser:

```python
    pck.add_argument("--qdevbench-root", dest="qdevbench_root")
```

- [ ] **Step 3: Smoke-test fetch-data**

```bash
python -m qdevbot.bench.cli fetch-data --check \
    --qdevbench-root ~/Documents/GitHub/qdevbench
```
Expected: reports current state. Before importing the rest of the silver tasks, this will only know about QDB_11I1RKMGG; after import (Task 9), it should report 3 heavy CSVs would be fetched.

- [ ] **Step 4: Commit**

```bash
git add qdevbot/bench/cli.py
git commit -m "feat(bench): qdevbot-bench fetch-data + checkpoint pre-flight"
```

---

## Task 6: Runner pre-flight for missing CSV

**Files:**
- Modify: `qdevbot/bench/runner.py:73-94`

The runner already validates `task.json`. Add a parallel check for the CSV referenced by `station.yaml`. If missing, fail fast as `status="error"` instead of running Docker.

- [ ] **Step 1: Add a failing test in `tests/test_bench_runner.py`**

Read the existing `tests/test_bench_runner.py` first to match its fixtures. Append:

```python
def test_run_one_task_errors_when_required_csv_missing(tmp_path, monkeypatch):
    """If station.yaml references a CSV that isn't on disk, runner errors before invoking Docker."""
    from qdevbot.bench import runner

    # Build a fake task with task.json present but no .data/<csv>.
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text('{"id":"QDB-MISS","prompt":""}')
    (task_dir / "station.yaml").write_text("data_file: .data/QDB-MISS.csv\n")

    run_dir = tmp_path / "run"
    run_dir.mkdir()

    # Should never reach subprocess.run.
    def fake_run(*a, **kw):
        raise AssertionError("subprocess.run should not be called when CSV missing")

    monkeypatch.setattr(runner.subprocess, "run", fake_run)

    res = runner.run_one_task(
        task_dir=task_dir,
        task_id="QDB_MISS",
        run_dir=run_dir,
        slot_id=0,
        run_id="r",
        timeout_sec=10,
        seed=0,
    )
    assert res.row.status == "error"
    assert res.row.exit_code == -1
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pytest tests/test_bench_runner.py::test_run_one_task_errors_when_required_csv_missing -v
```
Expected: FAIL — current runner calls subprocess.run unconditionally.

- [ ] **Step 3: Add the pre-flight in `runner.py`**

Find the block around line 76 in `run_one_task`:

```python
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    generate_instruction_files(task_dir, instructions_dir)

    project = compose_project_name(run_id, slot_id)
```

Insert before `project = compose_project_name(...)`:

```python
    # Pre-flight: every CSV referenced by station.yaml must exist locally.
    from .fetcher import _parse_data_file
    missing = [
        name for name in _parse_data_file(task_dir / "station.yaml")
        if not (task_dir / ".data" / name).exists()
    ]
    if missing:
        row = TaskRow(
            task_id=task_id, seed=seed, status="error", reward=0,
            duration_seconds=0.0, exit_code=-1,
            db_count=0, png_count=0,
            trace_path=None, grade=None,
        )
        (artifacts_dir / "preflight_error.txt").write_text(
            f"missing data files: {missing}. Run `qdevbot-bench fetch-data`.\n"
        )
        return RunOneResult(row=row, artifacts_dir=artifacts_dir, trace_path=trace_file)
```

- [ ] **Step 4: Run the test to verify pass**

```bash
pytest tests/test_bench_runner.py::test_run_one_task_errors_when_required_csv_missing -v
```
Expected: PASS.

- [ ] **Step 5: Run the existing runner tests to confirm no regression**

```bash
pytest tests/test_bench_runner.py -v
```
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add qdevbot/bench/runner.py tests/test_bench_runner.py
git commit -m "feat(bench): runner pre-flight aborts when required CSV missing"
```

---

## Task 7: `cross_harness.py` — load reference grades (TDD)

**Files:**
- Create: `qdevbot/bench/cross_harness.py`
- Create: `tests/test_bench_cross_harness.py`

Loads `<QDEVBENCH_ROOT>/responses_silver/grades_silver.csv/all_grades.csv`. Per-task aggregates: `median`, `best`, `n_harnesses` (distinct run_id prefixes — the run_id encodes the harness name). Tolerates missing corpus.

### Step 1: Write the failing test

- [ ] **Step 1: Create `tests/test_bench_cross_harness.py`**

```python
"""Tests for qdevbot.bench.cross_harness."""
from __future__ import annotations
from pathlib import Path


CSV_HEADER = "task_id,run_id,score,letter_grade,graded_at,grading_model,feedback\n"


def _write_grades(qdevbench_root: Path, rows: list[str]) -> None:
    p = qdevbench_root / "responses_silver" / "grades_silver.csv" / "all_grades.csv"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(CSV_HEADER + "\n".join(rows) + ("\n" if rows else ""))


def test_load_reference_grades_returns_per_task_aggregates(tmp_path: Path):
    from qdevbot.bench.cross_harness import load_reference_grades

    _write_grades(tmp_path, [
        "QDB_X,claude-code_haiku_run1,3,B,2026-04-01T15:00:00Z,gpt-5.2,ok",
        "QDB_X,claude-code_haiku_run2,4,A,2026-04-01T15:00:01Z,gpt-5.2,ok",
        "QDB_X,codex_o4_run1,2,C,2026-04-01T15:00:02Z,gpt-5.2,ok",
        "QDB_Y,claude-code_haiku_run3,1,D,2026-04-01T15:00:03Z,gpt-5.2,ok",
    ])

    grades = load_reference_grades(qdevbench_root=tmp_path)
    assert "QDB_X" in grades
    # Three entries, two distinct harness prefixes ("claude-code", "codex").
    assert grades["QDB_X"]["n"] == 3
    assert grades["QDB_X"]["n_harnesses"] == 2
    assert grades["QDB_X"]["best"] == 4.0
    assert grades["QDB_X"]["median"] == 3.0
    assert grades["QDB_Y"]["n"] == 1
    assert grades["QDB_Y"]["best"] == 1.0


def test_load_reference_grades_tolerates_missing_corpus(tmp_path: Path):
    from qdevbot.bench.cross_harness import load_reference_grades

    grades = load_reference_grades(qdevbench_root=tmp_path)
    assert grades == {}


def test_load_reference_grades_skips_malformed_rows(tmp_path: Path):
    from qdevbot.bench.cross_harness import load_reference_grades

    _write_grades(tmp_path, [
        "QDB_Z,claude-code_run1,not-a-number,?,2026-04-01,gpt-5.2,ok",
        "QDB_Z,claude-code_run2,2,C,2026-04-01,gpt-5.2,ok",
    ])
    grades = load_reference_grades(qdevbench_root=tmp_path)
    assert grades["QDB_Z"]["n"] == 1
    assert grades["QDB_Z"]["best"] == 2.0
```

- [ ] **Step 2: Run tests to confirm fail**

```bash
pytest tests/test_bench_cross_harness.py -v
```
Expected: FAIL — `ModuleNotFoundError`.

### Step 3: Implement the loader

- [ ] **Step 3: Create `qdevbot/bench/cross_harness.py`**

```python
"""Load qdevbench's pre-computed cross-harness grades and join with our run.

Source: `<QDEVBENCH_ROOT>/responses_silver/grades_silver.csv/all_grades.csv`,
schema: task_id,run_id,score,letter_grade,graded_at,grading_model,feedback.

The run_id encodes the harness name in its leading underscore-segment
(e.g., `claude-code_claude-haiku-4-5_..._20260326_140334` → `claude-code`).
"""
from __future__ import annotations

import csv
import json
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from statistics import median


REL_GRADES_CSV = Path("responses_silver") / "grades_silver.csv" / "all_grades.csv"


def _harness_of(run_id: str) -> str:
    """First underscore-segment of the run_id is the harness identifier."""
    return run_id.split("_", 1)[0] if run_id else "?"


def load_reference_grades(*, qdevbench_root: Path) -> dict[str, dict]:
    """Return {task_id: {n, n_harnesses, median, best, max_score}}.

    Returns an empty dict (with a stderr warning) when the corpus is absent —
    we never want a missing reference to block the report.
    """
    qdevbench_root = Path(qdevbench_root)
    csv_path = qdevbench_root / REL_GRADES_CSV
    if not csv_path.exists():
        print(f"WARNING: cross-harness corpus not found at {csv_path}", file=sys.stderr)
        return {}

    rows: dict[str, list[tuple[float, str]]] = {}   # task_id -> [(score, harness)]
    with csv_path.open(newline="") as f:
        for r in csv.DictReader(f):
            try:
                score = float(r["score"])
            except (TypeError, ValueError):
                continue
            tid = r["task_id"]
            rows.setdefault(tid, []).append((score, _harness_of(r["run_id"])))

    out: dict[str, dict] = {}
    for tid, entries in rows.items():
        scores = [s for s, _ in entries]
        harnesses = {h for _, h in entries}
        out[tid] = {
            "n": len(scores),
            "n_harnesses": len(harnesses),
            "median": float(median(scores)),
            "best": float(max(scores)),
            "max_score": 4.0,   # qdevbench rubric is /4
        }
    return out


def write_cache(*, run_dir: Path, qdevbench_root: Path, grades: dict[str, dict]) -> Path:
    """Persist the join result so `report` can re-render without re-scanning upstream."""
    cache = {
        "loaded_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "qdevbench_root": str(qdevbench_root),
        "tasks": grades,
    }
    p = run_dir / "cross_harness.json"
    p.write_text(json.dumps(cache, indent=2))
    return p


def read_cache(run_dir: Path) -> dict[str, dict]:
    """Read cross_harness.json; return {} if absent."""
    p = run_dir / "cross_harness.json"
    if not p.exists():
        return {}
    return json.loads(p.read_text()).get("tasks", {})
```

- [ ] **Step 4: Run cross-harness tests**

```bash
pytest tests/test_bench_cross_harness.py -v
```
Expected: all 3 PASS.

### Step 5: Add caching round-trip test

- [ ] **Step 5: Append cache test**

```python
def test_write_and_read_cache_round_trip(tmp_path: Path):
    from qdevbot.bench.cross_harness import write_cache, read_cache

    grades = {"QDB_X": {"n": 3, "n_harnesses": 2, "median": 3.0, "best": 4.0, "max_score": 4.0}}
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    write_cache(run_dir=run_dir, qdevbench_root=tmp_path / "qb", grades=grades)
    assert read_cache(run_dir) == grades
```

- [ ] **Step 6: Run all cross_harness tests**

```bash
pytest tests/test_bench_cross_harness.py -v
```
Expected: all 4 PASS.

- [ ] **Step 7: Commit**

```bash
git add qdevbot/bench/cross_harness.py tests/test_bench_cross_harness.py
git commit -m "feat(bench): load qdevbench cross-harness reference grades"
```

---

## Task 8: `--cross-harness` flag in CLI + `compare.py` rendering

**Files:**
- Modify: `qdevbot/bench/cli.py`
- Modify: `qdevbot/bench/compare.py`

The `checkpoint` and `report` subcommands gain `--cross-harness`. When set, the report includes a `xharness median (n)` column and a summary line.

### Step 1: Extend `compare.render_markdown` with optional cross-harness columns

- [ ] **Step 1: Edit `qdevbot/bench/compare.py`**

Replace the existing `render_markdown` signature and table-building code with:

```python
def render_markdown(comparison: dict, *, cross_harness: dict[str, dict] | None = None) -> str:
    """Render compare_runs() output as a markdown report.

    If `cross_harness` is provided ({task_id: {median, best, n}}), an extra
    column appears between runB score and Δ.
    """
    a, b, rows, s = comparison["runA"], comparison["runB"], comparison["rows"], comparison["summary"]

    def header_line(label: str, run: dict) -> str:
        commit = (run["qdevbot_commit"] or "?")[:7]
        note = f' — note: "{run["note"]}"' if run["note"] else ""
        return f'- {label}: `{run["run_id"]}` ({run["model"]}, harness {commit}, seeds={run["seeds"]}){note}'

    if cross_harness:
        header = "| task | runA score | runB score | xharness median (n) | xharness best | Δ | smoke A | smoke B |"
        sep = "|---|---|---|---|---|---|---|---|"
    else:
        header = "| task | runA score | runB score | Δ | smoke A | smoke B |"
        sep = "|---|---|---|---|---|---|"

    lines = [
        "# Bench compare",
        "",
        header_line("runA", a),
        header_line("runB", b),
        "",
        header,
        sep,
    ]
    for row in rows:
        ma = (f'{row["mean_a"]:.2f} ± {row["stdev_a"]:.2f}'
              if row["mean_a"] is not None else "—")
        mb = (f'{row["mean_b"]:.2f} ± {row["stdev_b"]:.2f}'
              if row["mean_b"] is not None else "—")
        delta = _format_delta(row["delta"]) if row["delta"] is not None else "—"
        if cross_harness:
            xh = cross_harness.get(row["task_id"])
            xh_median = f'{xh["median"]:.2f} (n={xh["n"]})' if xh else "—"
            xh_best = f'{xh["best"]:.2f}' if xh else "—"
            lines.append(f'| {row["task_id"]} | {ma} | {mb} | {xh_median} | {xh_best} | {delta} | {row["smoke_a"]} | {row["smoke_b"]} |')
        else:
            lines.append(f'| {row["task_id"]} | {ma} | {mb} | {delta} | {row["smoke_a"]} | {row["smoke_b"]} |')
    lines.append("")

    if s["mean_a"] is not None and s["mean_b"] is not None:
        n_compared = sum(1 for r in rows if r["delta"] is not None)
        n_total = len(rows)
        scope_note = "" if n_compared == n_total else f" (over {n_compared}/{n_total} mutually-graded tasks)"
        lines.append(
            f'Mean across tasks{scope_note}: {s["mean_a"]:.2f} → {s["mean_b"]:.2f} '
            f'({_format_delta(s["delta"])}), '
            f'smoke pass-rate: {s["smoke_a_total"]}/{s["task_count_a"]} → '
            f'{s["smoke_b_total"]}/{s["task_count_b"]}.'
        )
    else:
        lines.append("Mean across tasks: insufficient graded data on one side.")

    if cross_harness:
        beats = sum(
            1 for r in rows
            if r["mean_b"] is not None and cross_harness.get(r["task_id"])
            and r["mean_b"] > cross_harness[r["task_id"]]["median"]
        )
        underperforms = sum(
            1 for r in rows
            if r["mean_b"] is not None and cross_harness.get(r["task_id"])
            and r["mean_b"] < cross_harness[r["task_id"]]["median"]
        )
        lines += [
            "",
            "## Cross-harness",
            f"- Tasks where runB beat the median: {beats}",
            f"- Tasks where runB underperformed median: {underperforms}",
        ]

    return "\n".join(lines) + "\n"
```

- [ ] **Step 2: Append a test verifying the cross-harness column renders**

In `tests/test_bench_compare.py`, append:

```python
def test_render_markdown_includes_cross_harness_columns(tmp_path: Path):
    from qdevbot.bench.compare import compare_runs, render_markdown

    a = _make_run(tmp_path, "runA", scores_per_task={"QDB_X": [3.0]})
    b = _make_run(tmp_path, "runB", scores_per_task={"QDB_X": [3.5]})
    cmp_ = compare_runs(a, b)

    xh = {"QDB_X": {"n": 4, "n_harnesses": 2, "median": 3.0, "best": 4.0, "max_score": 4.0}}
    md = render_markdown(cmp_, cross_harness=xh)
    assert "xharness median (n)" in md
    assert "3.00 (n=4)" in md
    assert "## Cross-harness" in md
```

- [ ] **Step 3: Run the test**

```bash
pytest tests/test_bench_compare.py -v
```
Expected: all PASS (existing tests still pass; new one passes).

### Step 4: Wire `--cross-harness` into `cmd_checkpoint` and `cmd_report`

- [ ] **Step 4: Edit `qdevbot/bench/cli.py`**

In `cmd_checkpoint`, replace the comparison-rendering block at the end with:

```python
    if args.no_compare:
        return 0

    baseline_id = args.baseline or find_baseline_run(runs_root, set(task_ids))
    if baseline_id is None:
        print("\n[checkpoint] no baseline found — this run becomes the baseline.")
        if args.cross_harness:
            from .cross_harness import load_reference_grades, write_cache
            grades = load_reference_grades(qdevbench_root=qdevbench_root)
            if grades:
                write_cache(run_dir=runs_root / manifest.run_id,
                            qdevbench_root=qdevbench_root, grades=grades)
                print(f"[checkpoint] cached cross-harness grades for {len(grades)} tasks")
        return 0

    xh = None
    if args.cross_harness:
        from .cross_harness import load_reference_grades, write_cache
        xh = load_reference_grades(qdevbench_root=qdevbench_root)
        if xh:
            write_cache(run_dir=runs_root / manifest.run_id,
                        qdevbench_root=qdevbench_root, grades=xh)

    md = render_markdown(compare_runs(runs_root / baseline_id, runs_root / manifest.run_id),
                         cross_harness=xh)
    sys.stdout.write("\n" + md)
    (runs_root / manifest.run_id / "comparison.md").write_text(md)
    return 0
```

In `build_parser()`, add to the `pck` parser:

```python
    pck.add_argument("--cross-harness", dest="cross_harness", action="store_true",
                     help="join qdevbench cross-harness reference grades into the report")
```

For `cmd_report`, replace the body to render with cached cross-harness data when present:

```python
def cmd_report(args, defaults) -> int:
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    manifest = Manifest.read(runs_root / args.run_id / "manifest.json")
    print(f"# Run {manifest.run_id}\n")
    print(f"- tier: `{manifest.tier}`")
    print(f"- model: `{manifest.model}`")
    print(f"- parallel: {manifest.parallel}")
    print(f"- started: {manifest.started_at}")
    print(f"- finished: {manifest.finished_at}\n")
    if getattr(args, "cross_harness", False):
        from .cross_harness import read_cache
        xh = read_cache(runs_root / args.run_id)
        if not xh:
            print("(no cached cross_harness.json — re-run checkpoint with --cross-harness)\n")
        header = "| task | status | reward | grade | xharness median (n) | duration |"
        sep = "|---|---|---|---|---|---|"
    else:
        xh = None
        header = "| task | status | reward | grade | duration |"
        sep = "|---|---|---|---|---|"
    print(header)
    print(sep)
    for t in manifest.tasks:
        g = "—"
        if t.grade and t.grade.get("status") == "ok":
            g = f"{t.grade['total_score']:.1f}/{t.grade['max_score']:.1f}"
        elif t.grade and t.grade.get("status") in ("error", "skipped"):
            g = t.grade["status"]
        if xh is not None:
            xh_row = xh.get(t.task_id)
            xh_str = f"{xh_row['median']:.2f} (n={xh_row['n']})" if xh_row else "—"
            print(f"| {t.task_id} | {t.status} | {t.reward} | {g} | {xh_str} | {t.duration_seconds:.0f}s |")
        else:
            print(f"| {t.task_id} | {t.status} | {t.reward} | {g} | {t.duration_seconds:.0f}s |")
    return 0
```

In `build_parser()`, add to the `pp` parser:

```python
    pp.add_argument("--cross-harness", dest="cross_harness", action="store_true",
                    help="add a column with cached qdevbench cross-harness median grade")
```

- [ ] **Step 5: Smoke-test the help output**

```bash
python -m qdevbot.bench.cli checkpoint --help | grep cross-harness
python -m qdevbot.bench.cli report --help | grep cross-harness
```
Expected: both list `--cross-harness`.

- [ ] **Step 6: Run all bench tests to confirm no regression**

```bash
pytest tests/test_bench_*.py -v
```
Expected: all PASS.

- [ ] **Step 7: Commit**

```bash
git add qdevbot/bench/cli.py qdevbot/bench/compare.py tests/test_bench_compare.py
git commit -m "feat(bench): --cross-harness flag joins qdevbench reference grades into report"
```

---

## Task 9: Run the actual import + fetch (operator step)

**Files (real, not test fixtures):**
- Modify: `benchmark/silver/QDB_*/` (49 new task dirs)
- Modify: `.gitignore` (allowlist updated by importer)

This is the first time we touch the real repo state. Do it as one careful sequence; commit between phases so we can roll back.

- [ ] **Step 1: Dry-run the import**

```bash
python -m qdevbot.bench.cli import-silver --dry-run \
    --qdevbench-root ~/Documents/GitHub/qdevbench
```
Expected: `## Imported (49)` lists every QDB_* except QDB_11I1RKMGG, which appears under `## Skipped (already present)`.

- [ ] **Step 2: Real import**

```bash
python -m qdevbot.bench.cli import-silver \
    --qdevbench-root ~/Documents/GitHub/qdevbench
```

- [ ] **Step 3: Verify repo state**

```bash
git status -s | head -20
du -sh benchmark/silver/
```
Expected: ~10 MB total under `benchmark/silver/`. `git status` shows new task dirs + an updated `.gitignore`.

Sanity-check that no big CSV slipped in:
```bash
find benchmark/silver -size +1M
```
Expected: empty output.

- [ ] **Step 4: Commit the imports**

```bash
git add .gitignore benchmark/silver/
git commit -m "chore(bench): import remaining 49 silver tasks from qdevbench

Auto-generated .eval-meta.yaml stubs reference the upstream qdevbench HEAD
sha at import time. Heavy CSVs (>1 MiB) intentionally omitted; fetched on
demand via \`qdevbot-bench fetch-data\`."
```

- [ ] **Step 5: Fetch heavy CSVs**

```bash
python -m qdevbot.bench.cli fetch-data \
    --qdevbench-root ~/Documents/GitHub/qdevbench
```
Expected: `Fetched: 3 files (~116 MiB)` (QDB_LX8Z7WUKE, QDB_8J6JBIRI0, QDB_GCL0BUDTE), `Already present: 47`, no upstream issues.

- [ ] **Step 6: Confirm the heavy CSVs are gitignored (not staged)**

```bash
git status -s
```
Expected: empty output — the heavy CSVs land under `.data/` and the blanket gitignore rule excludes them.

---

## Task 10: Run the systematic benchmark (operator step, long-running)

**No file changes — this runs the harness end-to-end.**

- [ ] **Step 1: Verify pre-flight passes**

```bash
python -m qdevbot.bench.cli fetch-data --check \
    --qdevbench-root ~/Documents/GitHub/qdevbench
echo "exit=$?"
```
Expected: `Already present: 50`, exit 0.

- [ ] **Step 2: Smoke a single task before going wide**

```bash
python -m qdevbot.bench.cli run --tier silver --tasks QDB_11I1RKMGG \
    --seeds 1 --parallel 1 --grade
```
Expected: completes in ~10 minutes with status `smoke_pass` and a graded `total_score`. If this fails, do NOT proceed to Step 3 — debug the single-task path first.

- [ ] **Step 3: Launch the systematic run**

```bash
python -m qdevbot.bench.cli checkpoint \
    --seeds 1 --parallel 4 --cross-harness \
    --qdevbench-root ~/Documents/GitHub/qdevbench \
    --note "first systematic silver run, 1 seed, 4 parallel"
```
Expected wall-time: ~3–5 hours. The command writes incremental updates to `~/.qdevbot/bench/runs/<run_id>/manifest.json` and ends by writing `comparison.md`.

If interrupted, resume with the run-id printed at the start:
```bash
python -m qdevbot.bench.cli run --tier silver \
    --seeds 1 --parallel 4 --grade --resume <run_id>
```

- [ ] **Step 4: Inspect the report**

```bash
RUN_ID=$(ls -t ~/.qdevbot/bench/runs/ | head -1)
cat ~/.qdevbot/bench/runs/$RUN_ID/comparison.md
```
Expected: a markdown table with 50 rows, a `xharness median (n)` column, and a `## Cross-harness` summary.

- [ ] **Step 5: Capture the report into the repo for archival**

```bash
RUN_ID=$(ls -t ~/.qdevbot/bench/runs/ | head -1)
mkdir -p docs/superpowers/results
cp ~/.qdevbot/bench/runs/$RUN_ID/comparison.md \
   docs/superpowers/results/$RUN_ID.md
git add docs/superpowers/results/$RUN_ID.md
git commit -m "docs(bench): archive first systematic silver run results

Run: $RUN_ID
Scope: 50 tasks × 1 seed, 4 parallel, model gpt-5.4."
```

---

## Task 11: Manual test plan

**Files:**
- Create: `manual_test.md`

Per `.claude/CLAUDE.md`, manual tests live at `manual_test.md` and the `agent-test` skill auto-runs them.

- [ ] **Step 1: Create `manual_test.md`**

```markdown
# Manual tests — systematic silver benchmark

Run from repo root with `instrMCPdev` activated.

## Test 1: import-silver dry-run lists all 49 missing tasks

**Precondition:** Upstream qdevbench checkout exists at `~/Documents/GitHub/qdevbench`.

**Steps:**
1. `python -m qdevbot.bench.cli import-silver --dry-run --qdevbench-root ~/Documents/GitHub/qdevbench`

**Expected:** `## Imported` lists 49 task IDs; `## Skipped` lists `QDB_11I1RKMGG`.

**Pass:** [ ]

## Test 2: fetch-data --check reports 3 missing heavy CSVs after import

**Precondition:** Test 1 passed; you've run `import-silver` for real.

**Steps:**
1. `python -m qdevbot.bench.cli fetch-data --check --qdevbench-root ~/Documents/GitHub/qdevbench`

**Expected:** `Would fetch: 3 files (~116 MiB)`. Exit code 1.

**Pass:** [ ]

## Test 3: gitignore correctly excludes big CSVs but keeps small ones

**Steps:**
1. `find benchmark/silver -size +1M` → empty.
2. `git check-ignore benchmark/silver/QDB_11I1RKMGG/.data/QDB-11I1RKMGG_panel_a.csv` → empty (NOT ignored).
3. `git check-ignore benchmark/silver/QDB_LX8Z7WUKE/.data/QDB-LX8Z7WUKE_Fig.\ 3a.csv` → prints the file (IS ignored).

**Pass:** [ ]

## Test 4: runner pre-flight catches missing CSV

**Steps:**
1. Temporarily move a heavy CSV: `mv benchmark/silver/QDB_LX8Z7WUKE/.data/*.csv /tmp/` (after Test 2 completes).
2. `python -m qdevbot.bench.cli run --tier silver --tasks QDB_LX8Z7WUKE --seeds 1 --parallel 1`
3. Inspect `~/.qdevbot/bench/runs/<run_id>/tasks/QDB_LX8Z7WUKE/seed-0/artifacts/preflight_error.txt`.
4. Restore: `mv /tmp/QDB-LX8Z7WUKE_Fig.\ 3a.csv benchmark/silver/QDB_LX8Z7WUKE/.data/`.

**Expected:** Step 2 finishes in seconds with status `error`; preflight_error.txt mentions `qdevbot-bench fetch-data`.

**Pass:** [ ]

## Test 5: cross-harness column appears in report after a real run

**Precondition:** Task 10 Step 2 (single-task smoke) completed.

**Steps:**
1. `python -m qdevbot.bench.cli report --cross-harness <run_id>`

**Expected:** Output includes a `xharness median (n)` column with `3.62 (n=...)` (or similar) for QDB_11I1RKMGG.

**Pass:** [ ]
```

- [ ] **Step 2: Commit**

```bash
git add manual_test.md
git commit -m "docs(bench): manual test plan for systematic silver harness"
```

---

## Task 12: TODO update + final integration check

- [ ] **Step 1: Mark in TODO.md**

Read `TODO.md` and add (under the appropriate phase / at the bottom):

```markdown
- [x] Phase: systematic silver benchmark — import all 50, run cross-harness checkpoint
  - importer.py + fetch-data + cross_harness.py shipped
  - 50 tasks imported, heavy CSVs gitignored
  - First systematic run archived under docs/superpowers/results/
```

- [ ] **Step 2: Run the full bench test suite one more time**

```bash
pytest tests/test_bench_*.py -v
```
Expected: all PASS.

- [ ] **Step 3: Final commit**

```bash
git add TODO.md
git commit -m "docs: TODO update for systematic silver benchmark milestone"
```

---

## Self-review checklist (run at the end)

- [ ] Spec coverage: every section of the design doc has a task — Component 1 → Tasks 2-3, Component 2 → Tasks 4-6, Component 3 → Tasks 7-8, gitignore → Task 1, real run → Tasks 9-10, manual test → Task 11.
- [ ] No placeholders: every code block is concrete; no "TBD" or "implement later".
- [ ] Type consistency: `ImportReport`, `FetchReport`, `RunOneResult` (existing) are used uniformly across modules; cross-harness dict shape `{n, n_harnesses, median, best, max_score}` is the same in loader, writer, and renderer.
- [ ] Failure modes: importer records upstream issues; fetcher records missing-upstream; runner pre-flight writes `preflight_error.txt`; cross-harness loader degrades gracefully.
