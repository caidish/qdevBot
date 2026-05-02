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
