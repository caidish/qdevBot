"""CLI tests for the 'reproduce' subcommand (MVP-3). Uses fakes only."""
import json
import subprocess
import sys
import pytest
from pathlib import Path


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
                       output="REPRO: PRESENT\nbug confirmed")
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


# --- Fix 1: default repo root ---
def test_default_repo_root_is_qdevbot_repo():
    import qdevbot.evolve.cli as cli_mod
    from pathlib import Path
    root = Path(cli_mod.__file__).resolve().parents[2]
    assert (root / "qdevbot").is_dir()
    assert (root / "pyproject.toml").exists() or (root / ".git").exists()


# --- Fix 4: --issue-json skips gateway ---
def test_cli_reproduce_issue_json_skips_gateway(tmp_path, monkeypatch):
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    import qdevbot.evolve.cli as cli_mod

    repo = make_git_repo(tmp_path)
    fake_gw = FakeGitHubGateway(issues={})  # empty — would fail if called
    fake_runner = FakeCodingAgentRunner(AgentRunResult(status="ok", exit_code=0,
                                                        transcript_path=None, output=""))
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    monkeypatch.setattr(cli_mod, "_make_coding_agent_runner", lambda model=None: fake_runner)

    issue_file = tmp_path / "issue.json"
    issue_file.write_text(json.dumps({
        "number": 7, "title": "Offline Bug", "body": "x",
        "labels": ["bug"], "state": "open", "url": "http://x"
    }))
    out_root = str(tmp_path / "runs")
    argv = ["reproduce", "--issue", "7", "--issue-json", str(issue_file),
            "--repo", str(repo), "--out-root", out_root]

    import io
    captured = io.StringIO()
    monkeypatch.setattr(sys, "stdout", captured)
    rc = cli_mod.main(argv)

    assert rc == 0
    assert fake_gw.calls == []  # gateway never called
    assert "DRY RUN" in captured.getvalue()


# --- Fix 6: CLI error handling ---
def test_cli_reproduce_error_handling(tmp_path, monkeypatch):
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.store import EvolutionStore
    import qdevbot.evolve.cli as cli_mod

    fake_gw = FakeGitHubGateway(issues={"42": {
        "number": 42, "title": "T", "body": "B",
        "labels": [], "state": "open", "url": "http://x"
    }})
    fake_runner = FakeCodingAgentRunner(AgentRunResult(status="ok", exit_code=0,
                                                        transcript_path=None,
                                                        output="REPRO: PRESENT\nbug confirmed"))
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)
    monkeypatch.setattr(cli_mod, "_make_coding_agent_runner", lambda model=None: fake_runner)

    out_root = str(tmp_path / "runs")
    bad_repo = str(tmp_path / "does_not_exist")
    argv = ["reproduce", "--issue", "42", "--repo", bad_repo,
            "--out-root", out_root, "--run-agent"]

    import io
    err = io.StringIO()
    monkeypatch.setattr(sys, "stderr", err)
    rc = cli_mod.main(argv)

    assert rc == 1
    assert "error" in err.getvalue().lower()
    # The run should not be left "running"
    store = EvolutionStore(runs_root=tmp_path / "runs")
    runs = store.list_runs()
    assert runs and runs[0].status == "error"
