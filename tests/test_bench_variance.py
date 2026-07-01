"""Tests for the variance-based rubric audit (qdevbot.bench.variance).

The audit grades each seed N times and marks tasks whose grades swing — the
empirical signature of a brittle rubric (e.g. QDB_XUZ7TT87U: the SAME answer
graded [4,0]). `task_stats` is the pure scoring core."""
from __future__ import annotations

from qdevbot.bench.variance import task_stats, select_flagged


def test_task_stats_severe_when_a_seed_regrades_span_two_bands():
    # seed-0's 3 regrades of ONE answer span 0..4 -> judge can't grade identical input
    st = task_stats("QDB_X", {0: [4.0, 0.0, 2.0], 1: [4.0, 4.0, 4.0], 2: [0.0, 0.0, 0.0]})
    assert st["max_within_seed_range"] == 4.0
    assert st["severity"] == "severe"
    assert st["flagged"] is True
    assert st["n"] == 9


def test_task_stats_robust_when_all_grades_agree():
    st = task_stats("QDB_R", {0: [4.0, 4.0, 4.0], 1: [4.0, 4.0, 4.0]})
    assert st["overall_range"] == 0.0
    assert st["severity"] == "ok"
    assert st["flagged"] is False


def test_task_stats_moderate_when_cross_seed_spread_but_seeds_internally_stable():
    # each seed is internally consistent, but seeds disagree by >=2 bands
    st = task_stats("QDB_M", {0: [4.0, 4.0, 4.0], 1: [2.0, 2.0, 2.0]})
    assert st["max_within_seed_range"] == 0.0
    assert st["overall_range"] == 2.0
    assert st["severity"] == "moderate"
    assert st["flagged"] is True


def test_task_stats_minor_spread_not_flagged():
    st = task_stats("QDB_m", {0: [4.0, 3.0, 4.0], 1: [4.0, 4.0, 3.0]})
    assert st["overall_range"] == 1.0
    assert st["severity"] == "minor"
    assert st["flagged"] is False


def test_task_stats_ignores_failed_grades_and_handles_no_data():
    st = task_stats("QDB_P", {0: [4.0, None, 4.0], 1: [None, None, None]})
    assert st["n"] == 2
    assert st["severity"] == "ok"
    st0 = task_stats("QDB_E", {0: [None, None]})
    assert st0["n"] == 0
    assert st0["severity"] == "no_data"
    assert st0["flagged"] is False


def test_select_flagged_sorts_severe_first():
    rows = [
        task_stats("A", {0: [4, 4, 4]}),                    # ok
        task_stats("B", {0: [4, 0, 2], 1: [4, 4, 4]}),      # severe
        task_stats("C", {0: [4, 4, 4], 1: [2, 2, 2]}),      # moderate
    ]
    flagged = select_flagged(rows)
    assert [r["task_id"] for r in flagged] == ["B", "C"]    # severe before moderate, ok dropped
