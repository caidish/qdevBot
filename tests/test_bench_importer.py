"""Tests for qdevbot.bench.importer."""
from __future__ import annotations

import json
from pathlib import Path

import pytest


def _fake_delivery_task(
    delivery_root: Path,
    task_id: str,
    *,
    extras: bool = False,
    big_csv_bytes: int = 0,
    extra_files: dict[str, str] | None = None,
) -> Path:
    """Build a minimal task tree under <delivery_root>/benchmark_deliver/<task_id>/
    (or the extras sibling delivery if extras=True).
    """
    if extras:
        base = delivery_root.parent / "qdevbench-delivery_2-extras" / "benchmark_deliver"
    else:
        base = delivery_root / "benchmark_deliver"
    task_dir = base / task_id
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps(
        {"id": task_id.replace("_", "-"), "prompt": "test"}
    ))
    # Always include a small CSV (under 1 MiB) so we exercise the allowlist path.
    (task_dir / ".data" / f"{task_id}_small.csv").write_text("a,b\n1,2\n")
    if big_csv_bytes:
        (task_dir / ".data" / f"{task_id}_big.csv").write_bytes(b"x" * big_csv_bytes)
    (task_dir / "station.yaml").write_text("station: minimal\n")
    for rel, content in (extra_files or {}).items():
        target = task_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
    return task_dir


def _make_repo(tmp_path: Path) -> Path:
    local_repo = tmp_path / "qdevbot"
    (local_repo / "benchmark" / "silver").mkdir(parents=True)
    (local_repo / ".gitignore").write_text("benchmark/silver/*/.data/*.csv\n")
    return local_repo


def test_import_silver_copies_task_and_skips_big_csv(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(delivery, "QDB_NEW1", big_csv_bytes=2 * 1024 * 1024)

    report = import_silver(delivery_root=delivery, repo_root=local_repo)

    task = local_repo / "benchmark" / "silver" / "QDB_NEW1"
    assert (task / ".data" / "task.json").exists()
    assert (task / ".data" / "QDB_NEW1_small.csv").exists()
    assert not (task / ".data" / "QDB_NEW1_big.csv").exists()
    assert (task / "station.yaml").exists()

    meta = (task / ".eval-meta.yaml").read_text()
    assert "added_at:" in meta
    assert "added_in_commit:" in meta
    assert "delivery_2_main" in meta

    assert report.imported == ["QDB_NEW1"]
    assert report.skipped_existing == []
    assert report.upstream_issues == []


def test_import_silver_is_idempotent(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(delivery, "QDB_X")

    first = import_silver(delivery_root=delivery, repo_root=local_repo)
    second = import_silver(delivery_root=delivery, repo_root=local_repo)

    assert first.imported == ["QDB_X"]
    assert second.imported == []
    assert second.skipped_existing == ["QDB_X"]


def test_import_silver_preserves_existing_eval_meta_under_force(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    silver = local_repo / "benchmark" / "silver"

    existing = silver / "QDB_OLD"
    (existing / ".data").mkdir(parents=True)
    (existing / ".eval-meta.yaml").write_text("added_because: |\n  HAND-CURATED\n")

    _fake_delivery_task(delivery, "QDB_OLD")

    report = import_silver(delivery_root=delivery, repo_root=local_repo, force=True)
    assert "QDB_OLD" in report.preserved_meta
    assert "HAND-CURATED" in (existing / ".eval-meta.yaml").read_text()


def test_force_refresh_wipes_stale_files_but_keeps_eval_meta(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    silver = local_repo / "benchmark" / "silver"

    # Pre-existing dst with a stale file that's NOT in the new upstream.
    existing = silver / "QDB_REFRESH"
    (existing / ".data").mkdir(parents=True)
    (existing / "stale_file.txt").write_text("should be removed")
    (existing / ".eval-meta.yaml").write_text("added_because: |\n  KEEP-ME\n")

    _fake_delivery_task(delivery, "QDB_REFRESH")

    import_silver(delivery_root=delivery, repo_root=local_repo, force=True)

    # Stale file gone, meta preserved.
    assert not (existing / "stale_file.txt").exists()
    assert "KEEP-ME" in (existing / ".eval-meta.yaml").read_text()
    # Fresh content present.
    assert (existing / "station.yaml").exists()


def test_import_silver_records_upstream_issue_for_missing_task_json(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)

    broken = delivery / "benchmark_deliver" / "QDB_BROKEN"
    broken.mkdir(parents=True)
    (broken / "station.yaml").write_text("x\n")

    report = import_silver(delivery_root=delivery, repo_root=local_repo)
    assert report.imported == []
    assert ("QDB_BROKEN", "missing .data/task.json") in report.upstream_issues


def test_import_silver_appends_small_csv_to_gitignore_allowlist(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(delivery, "QDB_AL1")

    report = import_silver(delivery_root=delivery, repo_root=local_repo)
    assert "benchmark/silver/QDB_AL1/.data/QDB_AL1_small.csv" in report.small_csvs_added_to_allowlist

    text = (local_repo / ".gitignore").read_text()
    assert "!benchmark/silver/QDB_AL1/.data/QDB_AL1_small.csv" in text


def test_import_escapes_glob_chars_in_csv_allowlist(tmp_path: Path):
    """A CSV filename containing glob metacharacters ([ ] * ?) must be escaped in
    its `!`-allowlist entry, or the negation silently fails to match the literal
    filename (gitignore treats [ ] as a character class) and the CSV is dropped."""
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(
        delivery, "QDB_BR",
        extra_files={".data/QDB_BR_I[-110]_x.csv": "a,b\n1,2\n"},
    )

    import_silver(delivery_root=delivery, repo_root=local_repo)

    text = (local_repo / ".gitignore").read_text()
    assert r"!benchmark/silver/QDB_BR/.data/QDB_BR_I\[-110\]_x.csv" in text
    # the raw, unescaped form must NOT be written (it would be a dead entry)
    assert "!benchmark/silver/QDB_BR/.data/QDB_BR_I[-110]_x.csv" not in text


def test_import_inserts_allowlist_entry_in_block_not_eof(tmp_path: Path):
    """New `!`-allowlist entries must land in the allowlist block (right after the
    base rule), not get appended to EOF after unrelated sections — otherwise the
    allowlist gets scattered across the file on every import."""
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = tmp_path / "qdevbot"
    (local_repo / "benchmark" / "silver").mkdir(parents=True)
    (local_repo / ".gitignore").write_text(
        "benchmark/silver/*/.data/*.csv\n"
        "!benchmark/silver/QDB_OLD/.data/QDB_OLD_a.csv\n"
        "\n"
        "# IDE\n"
        ".vscode/\n"
    )
    _fake_delivery_task(delivery, "QDB_NEW")

    import_silver(delivery_root=delivery, repo_root=local_repo)

    lines = (local_repo / ".gitignore").read_text().splitlines()
    new_idx = lines.index("!benchmark/silver/QDB_NEW/.data/QDB_NEW_small.csv")
    ide_idx = lines.index(".vscode/")
    assert new_idx < ide_idx, "new allowlist entry must stay in the allowlist block, before later sections"


def test_import_silver_dry_run_modifies_nothing(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(delivery, "QDB_DRY")

    report = import_silver(delivery_root=delivery, repo_root=local_repo, dry_run=True)
    assert report.imported == ["QDB_DRY"]
    assert not (local_repo / "benchmark" / "silver" / "QDB_DRY").exists()


def test_import_silver_includes_extras_by_default(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(delivery, "QDB_MAIN1")
    _fake_delivery_task(delivery, "QDB_EXTRA1", extras=True)

    report = import_silver(delivery_root=delivery, repo_root=local_repo)
    assert set(report.imported) == {"QDB_MAIN1", "QDB_EXTRA1"}

    main_meta = (local_repo / "benchmark" / "silver" / "QDB_MAIN1" / ".eval-meta.yaml").read_text()
    extra_meta = (local_repo / "benchmark" / "silver" / "QDB_EXTRA1" / ".eval-meta.yaml").read_text()
    assert "delivery_2_main" in main_meta
    assert "delivery_2_extras" in extra_meta
    assert "Tier 3" in extra_meta  # caveat surfaces in stub


def test_import_silver_skips_extras_with_no_extras_flag(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(delivery, "QDB_MAIN1")
    _fake_delivery_task(delivery, "QDB_EXTRA1", extras=True)

    report = import_silver(delivery_root=delivery, repo_root=local_repo, include_extras=False)
    assert report.imported == ["QDB_MAIN1"]
    assert not (local_repo / "benchmark" / "silver" / "QDB_EXTRA1").exists()


def test_import_silver_flags_duplicate_between_main_and_extras(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(delivery, "QDB_DUP")
    _fake_delivery_task(delivery, "QDB_DUP", extras=True)

    report = import_silver(delivery_root=delivery, repo_root=local_repo)
    # Main wins; extras flagged.
    assert report.imported == ["QDB_DUP"]
    assert any(tid == "QDB_DUP" and "duplicate" in msg for tid, msg in report.upstream_issues)


def test_import_silver_errors_when_delivery_root_missing(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    local_repo = _make_repo(tmp_path)
    with pytest.raises(FileNotFoundError, match="qdevbench-delivery_2 main"):
        import_silver(delivery_root=tmp_path / "does-not-exist", repo_root=local_repo)


def test_import_silver_skips_macos_ds_store(tmp_path: Path):
    from qdevbot.bench.importer import import_silver

    delivery = tmp_path / "qdevbench-delivery_2"
    local_repo = _make_repo(tmp_path)
    _fake_delivery_task(delivery, "QDB_MAC", extra_files={".DS_Store": "junk"})

    import_silver(delivery_root=delivery, repo_root=local_repo)
    assert not (local_repo / "benchmark" / "silver" / "QDB_MAC" / ".DS_Store").exists()
