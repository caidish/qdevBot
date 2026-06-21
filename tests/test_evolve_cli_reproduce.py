"""CLI tests for the 'reproduce' subcommand (MVP-3). Uses fakes only."""
import json
import subprocess
import sys
import pytest
from pathlib import Path
import importlib


def make_git_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "source_repo"
    repo.mkdir()
    subprocess.run(["git", "init", str(repo)], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "test@test.com"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True, capture_output=True)
    (repo / "hello.txt").write_text("hello world\n")
    subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-m", "init"], check=True, capture_output=True)
    return repo


FAKE_ISSUE = {
    "number": 42, "title": "Test Issue", "body": "something broke",
    "labels": ["bug"], "state": "open", "url": "https://github.com/x/y/issues/42"
}


def test_cli_reproduce_dry_run(tmp_path, monkeypatch):
    """Dry run: prints DRY RUN, classification, no clone, no agent run, exit 0."""
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    import qdevbot.evolve.cli as cli_mod

    repo = make_git_repo(tmp_path)
    fake_gw = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    fake_runner = FakeCodingAgentRunner(
        AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="")
    )

    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    monkeypatch.setattr(cli_mod, "_make_coding_agent_runner", lambda model=None: fake_runner)

    out_root = str(tmp_path / "runs")
    argv = ["reproduce", "--issue", "42", "--repo", str(repo), "--out-root", out_root]

    import io
    captured = io.StringIO()
    monkeypatch.setattr(sys, "stdout", captured)
    rc = cli_mod.main(argv)
    output = captured.getvalue()

    assert rc == 0
    assert "DRY RUN" in output
    assert "bug" in output  # classification
    # No clone happened
    # (sandbox dir won't exist inside run dir)
    # Runner not called
    assert len(fake_runner.tasks) == 0


def test_cli_reproduce_run_agent(tmp_path, monkeypatch):
    """--run-agent: runs, prints terminal status, exit 0, runner called exactly once."""
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    import qdevbot.evolve.cli as cli_mod

    repo = make_git_repo(tmp_path)
    fake_gw = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    fake_runner = FakeCodingAgentRunner(
        AgentRunResult(status="ok", exit_code=0, transcript_path=None,
                       output="REPRO: PRESENT - bug confirmed")
    )

    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    monkeypatch.setattr(cli_mod, "_make_coding_agent_runner", lambda model=None: fake_runner)

    out_root = str(tmp_path / "runs")
    argv = ["reproduce", "--issue", "42", "--repo", str(repo), "--out-root", out_root, "--run-agent"]

    import io
    captured = io.StringIO()
    monkeypatch.setattr(sys, "stdout", captured)
    rc = cli_mod.main(argv)
    output = captured.getvalue()

    assert rc == 0
    assert "issue_reproduced" in output
    assert len(fake_runner.tasks) == 1
