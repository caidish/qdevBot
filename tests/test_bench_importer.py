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
