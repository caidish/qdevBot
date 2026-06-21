"""Pure data-layer tests for qdevbot.evolve.tui.data — NO textual import."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from qdevbot.evolve.store import EvolutionStore
from qdevbot.evolve.schema import EvolutionRun, StageRecord


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_run(store: EvolutionStore, *, run_id: str, status: str = "issue_posted",
              workflow: str = "bench_to_issue", input_ref: str = "run/abc",
              agent: str | None = None, issue_url: str | None = None,
              pr_url: str | None = None, started_at: str = "2024-01-01T00:00:00Z",
              finished_at: str | None = None, stages: list | None = None,
              note: str | None = None, branch: str | None = None) -> EvolutionRun:
    """Write a run.json directly into the store without using create_run."""
    run = EvolutionRun(
        run_id=run_id, workflow=workflow, input_kind="bench_run",
        input_ref=input_ref, status=status, agent=agent,
        issue_url=issue_url, pr_url=pr_url, branch=branch,
        started_at=started_at, finished_at=finished_at,
        stages=stages or [], note=note,
    )
    d = store.run_dir(run_id)
    d.mkdir(parents=True, exist_ok=True)
    (d / "stages").mkdir(exist_ok=True)
    (d / "run.json").write_text(run.to_json())
    return run


# ---------------------------------------------------------------------------
# run_rows
# ---------------------------------------------------------------------------

class TestRunRows:
    def test_returns_newest_first(self, tmp_path):
        from qdevbot.evolve.tui.data import run_rows
        store = EvolutionStore(runs_root=tmp_path)
        _make_run(store, run_id="evo_2024-01-01_000000_bench", started_at="2024-01-01T00:00:00Z")
        _make_run(store, run_id="evo_2024-01-02_000000_bench", started_at="2024-01-02T00:00:00Z")
        rows = run_rows(store)
        # list_runs already sorts by dir name descending; rows must follow the same order
        assert rows[0].run_id == "evo_2024-01-02_000000_bench"
        assert rows[1].run_id == "evo_2024-01-01_000000_bench"

    def test_maps_fields_correctly(self, tmp_path):
        from qdevbot.evolve.tui.data import run_rows
        store = EvolutionStore(runs_root=tmp_path)
        _make_run(store, run_id="evo_2024-01-01_000000_bench",
                  status="error", workflow="bench_to_issue", input_ref="run/xyz",
                  agent="claude", issue_url="https://github.com/x/x/issues/1",
                  pr_url="https://github.com/x/x/pull/2",
                  started_at="2024-01-01T00:00:00Z", finished_at="2024-01-01T01:00:00Z")
        rows = run_rows(store)
        r = rows[0]
        assert r.run_id == "evo_2024-01-01_000000_bench"
        assert r.workflow == "bench_to_issue"
        assert r.status == "error"
        assert r.input_ref == "run/xyz"
        assert r.agent == "claude"
        assert r.issue_url == "https://github.com/x/x/issues/1"
        assert r.pr_url == "https://github.com/x/x/pull/2"
        assert r.started_at == "2024-01-01T00:00:00Z"
        assert r.finished_at == "2024-01-01T01:00:00Z"

    def test_empty_store_returns_empty_list(self, tmp_path):
        from qdevbot.evolve.tui.data import run_rows
        store = EvolutionStore(runs_root=tmp_path / "nonexistent")
        assert run_rows(store) == []

    def test_three_runs_ordered(self, tmp_path):
        from qdevbot.evolve.tui.data import run_rows
        store = EvolutionStore(runs_root=tmp_path)
        for day in ("01", "02", "03"):
            _make_run(store, run_id=f"evo_2024-01-{day}_000000_bench")
        rows = run_rows(store)
        assert [r.run_id for r in rows] == [
            "evo_2024-01-03_000000_bench",
            "evo_2024-01-02_000000_bench",
            "evo_2024-01-01_000000_bench",
        ]


# ---------------------------------------------------------------------------
# run_detail
# ---------------------------------------------------------------------------

class TestRunDetail:
    def _make_full_run(self, store: EvolutionStore, run_id: str) -> EvolutionRun:
        stages = [
            StageRecord(name="analyze", status="ok",
                        started_at="2024-01-01T00:00:00Z",
                        finished_at="2024-01-01T00:01:00Z"),
            StageRecord(name="post", status="error",
                        started_at="2024-01-01T00:01:00Z",
                        finished_at=None, error="network error"),
        ]
        run = _make_run(store, run_id=run_id, stages=stages,
                        workflow="bench_to_issue", status="error",
                        agent="claude", branch="fix/foo",
                        issue_url="https://example.com/issues/1",
                        note="some note",
                        started_at="2024-01-01T00:00:00Z")
        # Write artifacts that should be discovered
        run_dir = store.run_dir(run_id)
        (run_dir / "issue_draft.md").write_text("# Issue")
        (run_dir / "stages" / "analyze.json").write_text('{"result": "ok"}')
        return run

    def test_stage_lines(self, tmp_path):
        from qdevbot.evolve.tui.data import run_detail
        store = EvolutionStore(runs_root=tmp_path)
        self._make_full_run(store, "evo_2024-01-01_000000_bench")
        detail = run_detail(store, "evo_2024-01-01_000000_bench")
        assert len(detail.stages) == 2
        assert detail.stages[0].name == "analyze"
        assert detail.stages[0].status == "ok"
        assert detail.stages[0].duration == "60s"  # 60 seconds
        assert detail.stages[1].name == "post"
        assert detail.stages[1].duration == ""  # no finished_at

    def test_only_existing_artifacts(self, tmp_path):
        from qdevbot.evolve.tui.data import run_detail
        store = EvolutionStore(runs_root=tmp_path)
        self._make_full_run(store, "evo_2024-01-01_000000_bench")
        detail = run_detail(store, "evo_2024-01-01_000000_bench")
        # issue_draft.md and stages/analyze.json exist; events.jsonl does NOT
        assert "issue_draft.md" in detail.artifacts
        assert "stages/analyze.json" in detail.artifacts
        assert "events.jsonl" not in detail.artifacts

    def test_artifacts_sorted(self, tmp_path):
        from qdevbot.evolve.tui.data import run_detail
        store = EvolutionStore(runs_root=tmp_path)
        run_id = "evo_2024-01-01_000000_bench"
        self._make_full_run(store, run_id)
        run_dir = store.run_dir(run_id)
        (run_dir / "events.jsonl").write_text('{"event": "test"}\n')
        detail = run_detail(store, run_id)
        assert detail.artifacts == sorted(detail.artifacts)

    def test_metadata_fields(self, tmp_path):
        from qdevbot.evolve.tui.data import run_detail
        store = EvolutionStore(runs_root=tmp_path)
        self._make_full_run(store, "evo_2024-01-01_000000_bench")
        detail = run_detail(store, "evo_2024-01-01_000000_bench")
        assert detail.workflow == "bench_to_issue"
        assert detail.status == "error"
        assert detail.agent == "claude"
        assert detail.note == "some note"

    def test_transcripts_included_if_exist(self, tmp_path):
        from qdevbot.evolve.tui.data import run_detail
        store = EvolutionStore(runs_root=tmp_path)
        run_id = "evo_2024-01-01_000000_bench"
        self._make_full_run(store, run_id)
        run_dir = store.run_dir(run_id)
        (run_dir / "transcripts").mkdir()
        (run_dir / "transcripts" / "run.md").write_text("transcript content")
        detail = run_detail(store, run_id)
        assert "transcripts/run.md" in detail.artifacts


# ---------------------------------------------------------------------------
# read_artifact
# ---------------------------------------------------------------------------

class TestReadArtifact:
    def test_reads_file_content(self, tmp_path):
        from qdevbot.evolve.tui.data import read_artifact
        store = EvolutionStore(runs_root=tmp_path)
        run_id = "evo_2024-01-01_000000_bench"
        _make_run(store, run_id=run_id)
        run_dir = store.run_dir(run_id)
        (run_dir / "issue_draft.md").write_text("hello world")
        result = read_artifact(store, run_id, "issue_draft.md")
        assert result == "hello world"

    def test_traversal_raises_valueerror(self, tmp_path):
        from qdevbot.evolve.tui.data import read_artifact
        store = EvolutionStore(runs_root=tmp_path)
        run_id = "evo_2024-01-01_000000_bench"
        _make_run(store, run_id=run_id)
        with pytest.raises(ValueError, match="escapes"):
            read_artifact(store, run_id, "../../etc/passwd")

    def test_caps_large_file(self, tmp_path):
        from qdevbot.evolve.tui.data import read_artifact
        store = EvolutionStore(runs_root=tmp_path)
        run_id = "evo_2024-01-01_000000_bench"
        _make_run(store, run_id=run_id)
        run_dir = store.run_dir(run_id)
        # Write a file larger than 200 KB
        big = "x" * (210 * 1024)
        (run_dir / "big.txt").write_text(big)
        result = read_artifact(store, run_id, "big.txt")
        assert len(result) <= 200 * 1024 + 100  # allow small overhead for truncation note

    def test_large_file_truncation_notice(self, tmp_path):
        """A file over the cap returns capped content + a truncation notice."""
        from qdevbot.evolve.tui.data import read_artifact, _MAX_ARTIFACT_BYTES
        store = EvolutionStore(runs_root=tmp_path)
        run_id = "evo_2024-01-01_000000_bench"
        _make_run(store, run_id=run_id)
        run_dir = store.run_dir(run_id)
        big = "x" * (_MAX_ARTIFACT_BYTES + 50 * 1024)
        (run_dir / "big.txt").write_text(big)
        result = read_artifact(store, run_id, "big.txt")
        # A truncation notice is present.
        assert "truncated" in result
        # The on-disk content portion (leading 'x' run) must not exceed the cap.
        x_count = len(result) - len(result.lstrip("x"))
        assert x_count <= _MAX_ARTIFACT_BYTES

    def test_does_not_read_whole_large_file(self, tmp_path, monkeypatch):
        """The cap is applied while streaming — the whole file is not slurped."""
        from qdevbot.evolve.tui import data as data_mod
        from qdevbot.evolve.tui.data import read_artifact, _MAX_ARTIFACT_BYTES
        store = EvolutionStore(runs_root=tmp_path)
        run_id = "evo_2024-01-01_000000_bench"
        _make_run(store, run_id=run_id)
        run_dir = store.run_dir(run_id)
        big = "x" * (_MAX_ARTIFACT_BYTES * 3)
        (run_dir / "big.txt").write_text(big)
        # If read_bytes() (slurp-the-whole-file) were used, this would fail.
        from pathlib import Path as _P
        def _boom(self):  # noqa: ANN001
            raise AssertionError("read_bytes() must not be used — read with a cap")
        monkeypatch.setattr(_P, "read_bytes", _boom)
        result = read_artifact(store, run_id, "big.txt")
        assert "truncated" in result

    def test_reads_nested_file(self, tmp_path):
        from qdevbot.evolve.tui.data import read_artifact
        store = EvolutionStore(runs_root=tmp_path)
        run_id = "evo_2024-01-01_000000_bench"
        _make_run(store, run_id=run_id)
        run_dir = store.run_dir(run_id)
        (run_dir / "stages").mkdir(exist_ok=True)
        (run_dir / "stages" / "analyze.json").write_text('{"x": 1}')
        result = read_artifact(store, run_id, "stages/analyze.json")
        assert result == '{"x": 1}'


# ---------------------------------------------------------------------------
# status_style
# ---------------------------------------------------------------------------

class TestStatusStyle:
    @pytest.mark.parametrize("status,expected_color", [
        ("issue_posted", "green"),
        ("pr_drafted", "green"),
        ("issue_reproduced", "green"),
        ("error", "red"),
        ("running", "yellow"),
        ("planned", "yellow"),
        ("pending", "white"),
        ("unknown_status", "white"),
    ])
    def test_status_to_color(self, status, expected_color):
        from qdevbot.evolve.tui.data import status_style
        assert status_style(status) == expected_color
