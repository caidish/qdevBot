"""Textual TUI dashboard for the qdevBot self-evolving module.

This module requires textual. Import it lazily — never at top-level of
qdevbot.evolve or qdevbot.evolve.tui.
"""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from rich.markup import escape

from textual.app import App, ComposeResult
from textual.binding import Binding
from textual.widgets import DataTable, Footer, Header, Static
from textual.containers import Horizontal, Vertical

from ..store import EvolutionStore, DEFAULT_RUNS_ROOT
from .data import RunRow, RunDetail, run_rows, run_detail, read_artifact, status_style


class EvolveDashboard(App):
    """Read-only Textual dashboard over the evolution run store."""

    TITLE = "qdevBot Evolution Dashboard"
    CSS = """
    Screen {
        layout: vertical;
    }
    #top-pane {
        height: 1fr;
        layout: horizontal;
    }
    #run-table {
        width: 1fr;
        border: solid $primary;
    }
    #detail-panel {
        width: 2fr;
        border: solid $secondary;
        overflow-y: auto;
        padding: 1 2;
    }
    #artifact-panel {
        height: 1fr;
        border: solid $accent;
        overflow-y: auto;
        padding: 1 2;
    }
    """

    BINDINGS = [
        Binding("q", "quit", "Quit"),
        Binding("r", "refresh_runs", "Refresh"),
        Binding("a", "next_artifact", "Next artifact"),
    ]

    def __init__(self, store: EvolutionStore) -> None:
        super().__init__()
        self._store = store
        self._rows: list[RunRow] = []
        self._selected_run_id: Optional[str] = None
        self._detail: Optional[RunDetail] = None
        self._artifact_index: int = 0

    def compose(self) -> ComposeResult:
        yield Header()
        with Vertical():
            with Horizontal(id="top-pane"):
                yield DataTable(id="run-table", cursor_type="row")
                yield Static("Select a run →", id="detail-panel")
            yield Static("", id="artifact-panel")
        yield Footer()

    def on_mount(self) -> None:
        self._load_table()

    def _load_table(self) -> None:
        table: DataTable = self.query_one(DataTable)
        table.clear(columns=True)
        table.add_columns("ID", "Workflow", "Status", "Input", "Agent", "Issue/PR")
        self._rows = run_rows(self._store)
        for row in self._rows:
            issue_pr = row.issue_url or row.pr_url or ""
            table.add_row(
                row.run_id,
                row.workflow,
                row.status,
                row.input_ref[:40],
                row.agent or "",
                issue_pr[:50],
            )

    def on_data_table_row_selected(self, event: DataTable.RowSelected) -> None:
        idx = event.cursor_row
        if 0 <= idx < len(self._rows):
            run_id = self._rows[idx].run_id
            self._selected_run_id = run_id
            self._artifact_index = 0
            try:
                self._detail = run_detail(self._store, run_id)
            except Exception as e:
                self.query_one("#detail-panel", Static).update(f"Error loading run: {e}")
                return
            self._render_detail()

    def _render_detail(self) -> None:
        if self._detail is None:
            return
        d = self._detail
        # Escape every dynamic field; our own [color] tags are added afterwards.
        lines = [
            f"Run:      {escape(d.run_id)}",
            f"Workflow: {escape(d.workflow)}",
            f"Status:   [{status_style(d.status)}]{escape(d.status)}[/]",
            f"Input:    {escape(d.input_ref)}",
            f"Agent:    {escape(d.agent or '—')}",
            f"Branch:   {escape(d.branch or '—')}",
            f"Issue:    {escape(d.issue_url or '—')}",
            f"PR:       {escape(d.pr_url or '—')}",
            f"Note:     {escape(d.note or '—')}",
            "",
            "── Stages ──",
        ]
        for s in d.stages:
            dur = f" ({escape(s.duration)})" if s.duration else ""
            lines.append(f"  [{status_style(s.status)}]{escape(s.status)}[/] {escape(s.name)}{dur}")

        if d.artifacts:
            lines += ["", "── Artifacts ──"]
            for i, art in enumerate(d.artifacts):
                prefix = "► " if i == self._artifact_index else "  "
                lines.append(f"{prefix}{escape(art)}")
            lines += ["", r"Press \[a] to cycle artifacts, \[Enter] to view content."]

        self.query_one("#detail-panel", Static).update("\n".join(lines))
        self._render_artifact()

    def _render_artifact(self) -> None:
        panel = self.query_one("#artifact-panel", Static)
        if self._detail is None or not self._detail.artifacts:
            panel.update("")
            return
        rel_path = self._detail.artifacts[self._artifact_index]
        try:
            content = read_artifact(self._store, self._detail.run_id, rel_path)
            # Escape both path and content so diffs/logs/JSON with [..] render literally.
            panel.update(f"── {escape(rel_path)} ──\n{escape(content)}")
        except Exception as e:
            panel.update(f"Error reading {escape(rel_path)}: {escape(str(e))}")

    def action_refresh_runs(self) -> None:
        self._load_table()
        self.query_one("#detail-panel", Static).update("Refreshed. Select a run →")
        self.query_one("#artifact-panel", Static).update("")

    def action_next_artifact(self) -> None:
        if self._detail and self._detail.artifacts:
            self._artifact_index = (self._artifact_index + 1) % len(self._detail.artifacts)
            self._render_detail()


def run_dashboard(runs_root: Optional[str] = None) -> None:
    """Entry point: build store and launch the dashboard."""
    root = Path(runs_root) if runs_root else DEFAULT_RUNS_ROOT
    store = EvolutionStore(runs_root=root)
    EvolveDashboard(store).run()
