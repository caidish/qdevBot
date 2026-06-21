"""CLI tests for the 'fix' subcommand (MVP-4). Uses fakes only — no real agents, gh, or npm."""
from __future__ import annotations

import io
import json
import subprocess
import sys
import pytest
from pathlib import Path


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def make_git_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "source_repo"
    repo.mkdir()
    subprocess.run(["git", "init", "--initial-branch=main", str(repo)], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "test@test.com"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True, capture_output=True)
    (repo / "hello.txt").write_text("hello world\n")
    subprocess.run(["git", "-C", str(repo), "add", "."], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-m", "init"], check=True, capture_output=True)
    return repo


FAKE_ISSUE = {
    "number": 42,
    "title": "CLI Test Bug",
    "body": "something is broken",
    "labels": ["bug"],
    "state": "open",
    "url": "https://github.com/x/y/issues/42",
}


# ---------------------------------------------------------------------------
# 1. test_cli_fix_dry_run_exits_0_prints_plan
# ---------------------------------------------------------------------------

def test_cli_fix_dry_run_exits_0_prints_plan(tmp_path, monkeypatch):
    """Default (no --run-agent): prints DRY RUN plan, exits 0, no agent/gh calls."""
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.stages.fix import FixOutput
    import qdevbot.evolve.cli as cli_mod

    repo = make_git_repo(tmp_path)

    fake_gw = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)

    # Monkeypatch fix_issue to return a canned FixOutput (avoids any real work)
    def fake_fix_issue(*args, **kwargs):
        return FixOutput(
            ran_agent=False,
            dry_run=True,
            status="planned",
            branch="evolve/issue-42-cli-test-bug",
            diff="",
            validation=None,
            pr_url=None,
            pr_body="## Reproduction Summary\n\nFixes #42",
        )

    import qdevbot.evolve.stages.fix as fix_mod
    monkeypatch.setattr(fix_mod, "fix_issue", fake_fix_issue)

    # Issue JSON so we skip the gateway.view_issue call path; still test plan
    issue_file = tmp_path / "issue.json"
    issue_file.write_text(json.dumps(FAKE_ISSUE))

    out_root = str(tmp_path / "runs")
    # We need to ensure the store/stage file exists for the dry_run path in cmd_fix
    # but since we monkeypatched fix_issue, the store write_stage won't be called.
    # Let's allow the real fix_issue path but monkeypatch just the runner.
    # Actually, let's unmonkeypatch fix_issue and test the full path via monkeypatching gateway + runner.

    # Reset: remove fix_issue monkeypatch and rely on real fix_issue + fake gateway + fake runner
    monkeypatch.undo()

    fake_gw2 = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw2)

    captured_out = io.StringIO()
    captured_err = io.StringIO()
    monkeypatch.setattr(sys, "stdout", captured_out)
    monkeypatch.setattr(sys, "stderr", captured_err)

    argv = ["fix", "--issue", "42", "--repo", str(repo),
            "--out-root", out_root, "--issue-json", str(issue_file)]
    rc = cli_mod.main(argv)
    output = captured_out.getvalue()

    assert rc == 0, f"Expected 0, got {rc}. stderr: {captured_err.getvalue()}"
    assert "DRY RUN" in output
    assert "branch" in output.lower()
    # No create_pr called
    create_pr_calls = [c for c in fake_gw2.calls if c.get("method") == "create_pr"]
    assert len(create_pr_calls) == 0


# ---------------------------------------------------------------------------
# 2. test_cli_fix_validate_without_run_agent_exits_2
# ---------------------------------------------------------------------------

def test_cli_fix_validate_without_run_agent_exits_2(tmp_path, monkeypatch):
    """--validate without --run-agent exits 2 with error message in stderr."""
    import qdevbot.evolve.cli as cli_mod

    out_root = str(tmp_path / "runs")
    captured_err = io.StringIO()
    monkeypatch.setattr(sys, "stderr", captured_err)

    argv = ["fix", "--issue", "42", "--validate", "--out-root", out_root]
    rc = cli_mod.main(argv)

    assert rc == 2
    assert "run-agent" in captured_err.getvalue() or "--run-agent" in captured_err.getvalue()


# ---------------------------------------------------------------------------
# 3. test_cli_fix_open_pr_without_run_agent_exits_2
# ---------------------------------------------------------------------------

def test_cli_fix_open_pr_without_run_agent_exits_2(tmp_path, monkeypatch):
    """--open-pr without --run-agent exits 2."""
    import qdevbot.evolve.cli as cli_mod

    out_root = str(tmp_path / "runs")
    captured_err = io.StringIO()
    monkeypatch.setattr(sys, "stderr", captured_err)

    argv = ["fix", "--issue", "42", "--open-pr", "--out-root", out_root]
    rc = cli_mod.main(argv)

    assert rc == 2
    assert "--run-agent" in captured_err.getvalue() or "run-agent" in captured_err.getvalue()


# ---------------------------------------------------------------------------
# 4. test_cli_fix_run_agent_exits_0
# ---------------------------------------------------------------------------

def test_cli_fix_run_agent_exits_0(tmp_path, monkeypatch):
    """--run-agent --issue-json: monkeypatched fakes, runs fix_issue, exits 0, prints status."""
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.coding_agent import AgentRunResult, AgentTask
    from qdevbot.evolve.gateways.validation import FakeValidationRunner
    import qdevbot.evolve.cli as cli_mod

    repo = make_git_repo(tmp_path)

    fake_gw = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: fake_gw)

    # Runner that writes a file so git diff is non-empty
    class WritingRunner:
        name = "fake"
        tasks: list = []

        def run(self, task: AgentTask) -> AgentRunResult:
            self.tasks.append(task)
            (task.workspace / "fix.txt").write_text("the fix\n")
            return AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="fixed")

    writing_runner = WritingRunner()
    monkeypatch.setattr(cli_mod, "_make_coding_agent_runner", lambda model=None, agent_type="codex": writing_runner)

    # FakeValidationRunner passes by default
    import qdevbot.evolve.stages.fix as fix_mod
    orig_validation_runner = fix_mod.__dict__.get("ValidationRunner", None)

    issue_file = tmp_path / "issue.json"
    issue_file.write_text(json.dumps(FAKE_ISSUE))

    out_root = str(tmp_path / "runs")

    captured_out = io.StringIO()
    captured_err = io.StringIO()
    monkeypatch.setattr(sys, "stdout", captured_out)
    monkeypatch.setattr(sys, "stderr", captured_err)

    argv = [
        "fix", "--issue", "42", "--repo", str(repo),
        "--out-root", out_root, "--run-agent",
        "--issue-json", str(issue_file), "--keep-sandbox",
    ]
    rc = cli_mod.main(argv)
    output = captured_out.getvalue()
    err = captured_err.getvalue()

    assert rc == 0, f"Expected 0, got {rc}. stdout: {output!r} stderr: {err!r}"
    assert "fix_committed" in output or "no_change" in output
    assert len(writing_runner.tasks) == 1


# ---------------------------------------------------------------------------
# 5. test_cli_fix_open_pr_without_validate_exits_2
# ---------------------------------------------------------------------------

def test_cli_fix_open_pr_without_validate_exits_2(tmp_path, monkeypatch):
    """--open-pr --run-agent without --validate exits 2 with clear error (SHOULD-FIX 4)."""
    import qdevbot.evolve.cli as cli_mod

    out_root = str(tmp_path / "runs")
    captured_err = io.StringIO()
    monkeypatch.setattr(sys, "stderr", captured_err)

    argv = ["fix", "--issue", "42", "--run-agent", "--open-pr", "--out-root", out_root]
    rc = cli_mod.main(argv)

    assert rc == 2
    err_text = captured_err.getvalue()
    assert "--open-pr requires --validate" in err_text or "--validate" in err_text
