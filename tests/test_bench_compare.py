"""Tests for qdevbot.bench.compare."""
from __future__ import annotations
from pathlib import Path

from qdevbot.bench.manifest import Manifest, TaskRow


def _ok_grade(score: float) -> dict:
    return {"status": "ok", "total_score": score, "max_score": 4.0,
            "percentage": (score / 4.0) * 100, "judge_model": "gpt-5.2",
            "graded_at": "2026-05-01T00:00:00Z"}


def _make_run(tmp_path: Path, run_id: str, *, scores_per_task: dict[str, list[float | None]],
              note: str | None = None, model: str = "gpt-5.4",
              qdevbot_commit: str = "abc1234") -> Path:
    rd = tmp_path / run_id
    rd.mkdir(parents=True)
    rows: list[TaskRow] = []
    for tid, scores in scores_per_task.items():
        for seed, score in enumerate(scores):
            rows.append(TaskRow(
                task_id=tid, seed=seed,
                status="smoke_pass" if score is not None else "error",
                reward=1 if score is not None else 0,
                duration_seconds=10.0, exit_code=0,
                db_count=1, png_count=1, trace_path=None,
                grade=_ok_grade(score) if score is not None else None,
            ))
    m = Manifest(
        run_id=run_id, tier="silver", task_root="/repo/benchmark",
        qdevbot_commit=qdevbot_commit, model=model,
        started_at="2026-05-01T00:00:00Z", finished_at="2026-05-01T01:00:00Z",
        parallel=1, seeds=len(next(iter(scores_per_task.values()))),
        note=note, tasks=rows,
    )
    m.write(rd / "manifest.json")
    return rd


def test_compare_runs_per_task_aggregates(tmp_path: Path):
    from qdevbot.bench.compare import compare_runs

    a = _make_run(tmp_path, "runA",
                  scores_per_task={"QDB_X": [2.0, 3.0, 3.0]},  # mean 2.67
                  note="baseline")
    b = _make_run(tmp_path, "runB",
                  scores_per_task={"QDB_X": [3.0, 4.0, 3.0]},  # mean 3.33
                  note="after sem_search")

    cmp_ = compare_runs(a, b)
    assert cmp_["runA"]["run_id"] == "runA"
    assert cmp_["runB"]["run_id"] == "runB"
    assert cmp_["runA"]["note"] == "baseline"
    assert cmp_["runB"]["note"] == "after sem_search"

    rows = cmp_["rows"]
    assert len(rows) == 1
    row = rows[0]
    assert row["task_id"] == "QDB_X"
    assert row["mean_a"] == 2.667
    assert row["mean_b"] == 3.333
    assert row["delta"] == 0.667
    assert row["smoke_a"] == "3/3"
    assert row["smoke_b"] == "3/3"
    assert row["stdev_a"] >= 0
    assert row["stdev_b"] >= 0

    assert cmp_["summary"]["mean_a"] == 2.667
    assert cmp_["summary"]["mean_b"] == 3.333
    assert cmp_["summary"]["delta"] == 0.667


def test_compare_runs_handles_partially_failed_seeds(tmp_path: Path):
    from qdevbot.bench.compare import compare_runs

    a = _make_run(tmp_path, "runA",
                  scores_per_task={"QDB_X": [2.0, None, 3.0]})  # 1 seed errored
    b = _make_run(tmp_path, "runB",
                  scores_per_task={"QDB_X": [3.0, 3.0, 3.0]})

    cmp_ = compare_runs(a, b)
    row = cmp_["rows"][0]
    assert row["mean_a"] == 2.5  # mean over 2 graded seeds
    assert row["smoke_a"] == "2/3"
    assert row["smoke_b"] == "3/3"


def test_render_markdown_emits_table_and_summary(tmp_path: Path):
    from qdevbot.bench.compare import compare_runs, render_markdown

    a = _make_run(tmp_path, "runA", scores_per_task={"QDB_X": [2.0, 3.0, 3.0]}, note="baseline")
    b = _make_run(tmp_path, "runB", scores_per_task={"QDB_X": [3.0, 4.0, 3.0]}, note="after sem_search")
    cmp_ = compare_runs(a, b)
    md = render_markdown(cmp_)

    assert "# Bench compare" in md
    assert "runA" in md and "runB" in md
    assert "baseline" in md
    assert "after sem_search" in md
    assert "| QDB_X |" in md
    assert "±" in md
    assert "+0.67" in md or "**+0.67**" in md   # delta formatting
    assert "Mean across tasks" in md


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
