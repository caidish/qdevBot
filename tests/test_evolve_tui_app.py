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
        # The detail panel Static should contain the run_id — assert via the
        # public render() API rather than reaching into Textual internals.
        detail_widget = app.query_one("#detail-panel", Static)
        rendered = str(detail_widget.render())
        assert "evo_2024-01-01_000000_bench" in rendered


@pytest.mark.asyncio
async def test_artifact_content_markup_is_escaped(tmp_path):
    """Artifact content with Rich-like markup is displayed literally, not parsed."""
    from qdevbot.evolve.tui.app import EvolveDashboard
    from textual.widgets import Static

    store = EvolutionStore(runs_root=tmp_path)
    run_id = "evo_2024-01-01_000000_bench"
    run = EvolutionRun(
        run_id=run_id, workflow="bench_to_issue", input_kind="bench_run",
        input_ref="run/abc", status="issue_posted", started_at="2024-01-01T00:00:00Z",
    )
    d = store.run_dir(run_id)
    d.mkdir(parents=True, exist_ok=True)
    (d / "stages").mkdir(exist_ok=True)
    (d / "run.json").write_text(run.to_json())
    (d / "issue_draft.md").write_text("[bold]not markup[/bold]")

    app = EvolveDashboard(store)
    async with app.run_test() as pilot:
        await pilot.press("down")
        await pilot.press("enter")
        await pilot.pause()
        panel = app.query_one("#artifact-panel", Static)
        rendered = str(panel.render())
        # The literal markup tags must survive (not be consumed by Rich parsing).
        assert "[bold]not markup[/bold]" in rendered


# ---------------------------------------------------------------------------
# CLI dashboard subcommand
# ---------------------------------------------------------------------------

def _patch_lazy_import(monkeypatch, exc):
    """Make `from .tui.app import run_dashboard` raise `exc`."""
    import builtins
    real_import = builtins.__import__

    def fake_import(name, globals=None, locals=None, fromlist=(), level=0):
        if name == "qdevbot.evolve.tui.app" or (
            level > 0 and "app" in (fromlist or ()) and name.endswith("tui")
        ):
            raise exc
        # Cover the relative-import shape: `from .tui.app import run_dashboard`
        if "run_dashboard" in (fromlist or ()):
            raise exc
        return real_import(name, globals, locals, fromlist, level)

    monkeypatch.setattr(builtins, "__import__", fake_import)


def test_cli_dashboard_missing_textual_exit2(tmp_path, monkeypatch, capsys):
    """ModuleNotFoundError('textual') → exit 2 + install hint."""
    import argparse

    _patch_lazy_import(monkeypatch, ModuleNotFoundError("No module named 'textual'", name="textual"))

    from qdevbot.evolve import cli
    args = argparse.Namespace(out_root=str(tmp_path))
    result = cli.cmd_dashboard(args)
    assert result == 2
    captured = capsys.readouterr()
    assert "pip install" in captured.err
    assert "textual not installed" in captured.err


def test_cli_dashboard_other_import_error_not_hidden(tmp_path, monkeypatch, capsys):
    """A non-textual ModuleNotFoundError must NOT print the textual hint."""
    import argparse

    _patch_lazy_import(monkeypatch, ModuleNotFoundError("No module named 'somethingelse'", name="somethingelse"))

    from qdevbot.evolve import cli
    args = argparse.Namespace(out_root=str(tmp_path))
    with pytest.raises(ModuleNotFoundError):
        cli.cmd_dashboard(args)
    captured = capsys.readouterr()
    assert "textual not installed" not in captured.err


def test_cli_dashboard_parses_without_crash(tmp_path):
    """dashboard subcommand appears in the parser without error."""
    from qdevbot.evolve.cli import build_parser
    p = build_parser()
    args = p.parse_args(["dashboard", "--out-root", str(tmp_path)])
    assert args.cmd == "dashboard"
    assert args.out_root == str(tmp_path)
