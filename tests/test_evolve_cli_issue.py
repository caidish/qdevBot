"""Tests for MVP-2: `qdevbot-evolve issue` CLI subcommand.

TDD: these tests are written BEFORE the implementation.
"""
import json
from pathlib import Path

import pytest

from qdevbot.evolve.cli import main
from qdevbot.evolve.store import EvolutionStore
from qdevbot.evolve.gateways.github import FakeGitHubGateway


def _make_drafted_run(tmp_path: Path):
    """Create a fully-drafted evolution run on disk and return (store, run, out_root)."""
    out_root = tmp_path / "evolve"
    store = EvolutionStore(runs_root=out_root)
    run = store.create_run(
        workflow="bench_to_issue",
        input_kind="bench_run",
        input_ref="/tmp/fake/seed-0",
    )
    run.status = "issue_drafted"
    store.write_stage(run, "rank", {
        "classifications": [{"bucket": "qdevbot_defect", "confidence": 0.9}],
        "primary_bucket": "qdevbot_defect",
    })
    store.write_stage(run, "draft", {
        "title": "QDB_TEST: agent never reaches templates",
        "body": "## Observation\nFailed.\n",
    })
    body_text = "## Observation\nFailed.\nLine 2\nLine 3\nLine 4\nLine 5\n"
    (store.run_dir(run.run_id) / "issue_draft.md").write_text(body_text)
    store.checkpoint(run)
    return store, run, out_root


# ---------------------------------------------------------------------------
# Dry-run (default — no --post flag)
# ---------------------------------------------------------------------------

def test_issue_dryrun_exits_0(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    rc = main(["issue", "--run-id", run.run_id, "--out-root", str(out_root)])
    assert rc == 0


def test_issue_dryrun_prints_DRY_RUN(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    main(["issue", "--run-id", run.run_id, "--out-root", str(out_root)])
    out = capsys.readouterr().out
    assert "DRY RUN" in out


def test_issue_dryrun_prints_gh_command(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    main(["issue", "--run-id", run.run_id, "--out-root", str(out_root)])
    out = capsys.readouterr().out
    assert "gh issue create" in out


def test_issue_dryrun_does_not_call_gateway(tmp_path: Path, capsys, monkeypatch):
    """SAFETY: dry-run CLI must not call the gateway."""
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    main(["issue", "--run-id", run.run_id, "--out-root", str(out_root)])
    assert len(fake_gw.calls) == 0, "dry-run CLI must NOT call the gateway"


# ---------------------------------------------------------------------------
# Real post (--post flag)
# ---------------------------------------------------------------------------

def test_issue_post_exits_0(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    rc = main(["issue", "--run-id", run.run_id, "--out-root", str(out_root), "--post"])
    assert rc == 0


def test_issue_post_prints_url(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    main(["issue", "--run-id", run.run_id, "--out-root", str(out_root), "--post"])
    out = capsys.readouterr().out
    assert "https://github.com/fake/repo/issues/1" in out


def test_issue_post_calls_gateway_once(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    main(["issue", "--run-id", run.run_id, "--out-root", str(out_root), "--post"])
    assert len(fake_gw.calls) == 1


# ---------------------------------------------------------------------------
# Missing run → exit 2
# ---------------------------------------------------------------------------

def test_issue_missing_run_exits_2(tmp_path: Path, capsys, monkeypatch):
    out_root = tmp_path / "evolve"
    out_root.mkdir(parents=True, exist_ok=True)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    rc = main(["issue", "--run-id", "nonexistent-run", "--out-root", str(out_root)])
    assert rc == 2


# ---------------------------------------------------------------------------
# Extra labels via --label flag
# ---------------------------------------------------------------------------

def test_issue_extra_label_passed_through(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    main(["issue", "--run-id", run.run_id, "--out-root", str(out_root),
          "--post", "--label", "phase-27"])
    assert len(fake_gw.calls) == 1
    assert "phase-27" in fake_gw.calls[0]["labels"]


# ---------------------------------------------------------------------------
# HARDENING: dry-run must NOT construct the gateway
# ---------------------------------------------------------------------------

def test_issue_dryrun_does_not_construct_gateway(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    constructed = {"count": 0}
    import qdevbot.evolve.cli as cli_mod

    def factory():
        constructed["count"] += 1
        return FakeGitHubGateway()

    monkeypatch.setattr(cli_mod, "_make_github_gateway", factory)
    rc = main(["issue", "--run-id", run.run_id, "--out-root", str(out_root)])
    assert rc == 0
    assert constructed["count"] == 0, "dry-run must not construct the gateway"


# ---------------------------------------------------------------------------
# HARDENING: duplicate guard via CLI → exit 3
# ---------------------------------------------------------------------------

def test_issue_already_posted_exits_3(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    # First post succeeds
    assert main(["issue", "--run-id", run.run_id, "--out-root", str(out_root), "--post"]) == 0
    capsys.readouterr()
    # Second post (no --force) is refused
    rc = main(["issue", "--run-id", run.run_id, "--out-root", str(out_root), "--post"])
    assert rc == 3
    err = capsys.readouterr().err
    assert "already posted" in err
    assert len(fake_gw.calls) == 1, "duplicate guard must not re-post"


def test_issue_force_reposts_exit_0(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    assert main(["issue", "--run-id", run.run_id, "--out-root", str(out_root), "--post"]) == 0
    capsys.readouterr()
    rc = main(["issue", "--run-id", run.run_id, "--out-root", str(out_root), "--post", "--force"])
    assert rc == 0
    assert len(fake_gw.calls) == 2


# ---------------------------------------------------------------------------
# HARDENING: dry-run command preview reflects --body-file -
# ---------------------------------------------------------------------------

def test_issue_dryrun_preview_uses_body_file(tmp_path: Path, capsys, monkeypatch):
    store, run, out_root = _make_drafted_run(tmp_path)
    fake_gw = FakeGitHubGateway()
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    main(["issue", "--run-id", run.run_id, "--out-root", str(out_root)])
    out = capsys.readouterr().out
    assert "--body-file -" in out
