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


def test_write_and_read_cache_round_trip(tmp_path: Path):
    from qdevbot.bench.cross_harness import write_cache, read_cache

    grades = {"QDB_X": {"n": 3, "n_harnesses": 2, "median": 3.0, "best": 4.0, "max_score": 4.0}}
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    write_cache(run_dir=run_dir, qdevbench_root=tmp_path / "qb", grades=grades)
    assert read_cache(run_dir) == grades
