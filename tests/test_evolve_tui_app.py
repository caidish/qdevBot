"""Smoke tests for the Textual TUI app — skipped if textual not installed."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

textual = pytest.importorskip("textual")
pytest_asyncio = pytest.importorskip("pytest_asyncio")

import pytest_asyncio as _pa  # noqa: E402 (import after guard)

from qdevbot.evolve.store import EvolutionStore
from qdevbot.evolve.schema import EvolutionRun, StageRecord


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_run(store: EvolutionStore, *, run_id: str, status: str = "issue_posted",
              workflow: str = "bench_to_issue", input_ref: str = "run/abc") -> EvolutionRun:
    run = EvolutionRun(
        run_id=run_id, workflow=workflow, input_kind="bench_run",
        input_ref=input_ref, status=status, started_at="2024-01-01T00:00:00Z",
        stages=[
            StageRecord(name="analyze", status="ok",
                        started_at="2024-01-01T00:00:00Z",
                        finished_at="2024-01-01T00:01:00Z"),
        ],
    )
    d = store.run_dir(run_id)
    d.mkdir(parents=True, exist_ok=True)
    (d / "stages").mkdir(exist_ok=True)
    (d / "run.json").write_text(run.to_json())
    (d / "issue_draft.md").write_text("# Draft issue\n\nSome content.")
    return run


# ---------------------------------------------------------------------------
# App mount smoke test
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_dashboard_mounts_with_rows(tmp_path):
    """Dashboard mounts, DataTable has at least as many rows as runs."""
    from qdevbot.evolve.tui.app import EvolveDashboard
    from textual.widgets import DataTable

    store = EvolutionStore(runs_root=tmp_path)
    _make_run(store, run_id="evo_2024-01-02_000000_bench", status="issue_posted")
    _make_run(store, run_id="evo_2024-01-01_000000_bench", status="error")

    app = EvolveDashboard(store)
    async with app.run_test() as pilot:
        table = app.query_one(DataTable)
        # 2 data rows + 0 or 1 header row handled by Textual internally
        assert table.row_count == 2


@pytest.mark.asyncio
async def test_dashboard_quit_key(tmp_path):
    """Pressing q exits the app cleanly."""
    from qdevbot.evolve.tui.app import EvolveDashboard

    store = EvolutionStore(runs_root=tmp_path)
    _make_run(store, run_id="evo_2024-01-01_000000_bench")

    app = EvolveDashboard(store)
    async with app.run_test() as pilot:
        await pilot.press("q")
    # If we get here without exception, the quit binding worked


@pytest.mark.asyncio
async def test_dashboard_detail_updates_on_select(tmp_path):
    """Selecting a row shows run detail in the detail panel."""
    from qdevbot.evolve.tui.app import EvolveDashboard
    from textual.widgets import Static, DataTable

    store = EvolutionStore(runs_root=tmp_path)
    _make_run(store, run_id="evo_2024-01-01_000000_bench", status="issue_posted")

    app = EvolveDashboard(store)
    async with app.run_test() as pilot:
        # Move to first row and press Enter to fire RowSelected
        await pilot.press("down")
        await pilot.press("enter")
        await pilot.pause()
        # The detail panel Static should contain the run_id
        detail_widget = app.query_one("#detail-panel", Static)
        # Access the mangled __content attribute set by Static.update()
        content = str(detail_widget._Static__content)
        assert "evo_2024-01-01_000000_bench" in content


# ---------------------------------------------------------------------------
# CLI dashboard subcommand
# ---------------------------------------------------------------------------

def test_cli_dashboard_importerror_exit2(tmp_path, monkeypatch, capsys):
    """When tui.app is not importable, dashboard prints hint and returns 2."""
    import sys
    import argparse

    # Remove the tui.app module from sys.modules so the lazy import triggers
    # Then inject a broken sentinel to simulate ImportError
    monkeypatch.setitem(sys.modules, "qdevbot.evolve.tui.app", None)  # type: ignore[arg-type]

    from qdevbot.evolve import cli
    args = argparse.Namespace(out_root=str(tmp_path))
    result = cli.cmd_dashboard(args)
    assert result == 2
    captured = capsys.readouterr()
    assert "pip install" in captured.err


def test_cli_dashboard_parses_without_crash(tmp_path):
    """dashboard subcommand appears in the parser without error."""
    from qdevbot.evolve.cli import build_parser
    p = build_parser()
    args = p.parse_args(["dashboard", "--out-root", str(tmp_path)])
    assert args.cmd == "dashboard"
    assert args.out_root == str(tmp_path)
