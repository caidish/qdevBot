"""Tests for MVP-4: fix_issue, build_fix_prompt, branch_name, render_pr_body, FakeValidationRunner, create_pr."""
from __future__ import annotations

import json
import os
import subprocess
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
    "title": "Test Bug Title",
    "body": "Steps to reproduce: do X then Y",
    "labels": ["bug"],
    "state": "open",
    "url": "https://github.com/x/y/issues/42",
}


def make_store_and_run(tmp_path: Path):
    from qdevbot.evolve.store import EvolutionStore
    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="42")
    return store, run


# ---------------------------------------------------------------------------
# 1. test_create_pr_fake_records
# ---------------------------------------------------------------------------

def test_create_pr_fake_records():
    from qdevbot.evolve.gateways.github import FakeGitHubGateway

    gw = FakeGitHubGateway()
    url = gw.create_pr("evolve/issue-1-test", "fix: Test", "body text", base="main", labels=["evolving"])
    assert url.startswith("https://github.com/fake/repo/pull/")
    assert len(gw.calls) == 1
    call = gw.calls[0]
    assert call["method"] == "create_pr"
    assert call["branch"] == "evolve/issue-1-test"
    assert call["title"] == "fix: Test"
    assert call["body"] == "body text"
    assert call["base"] == "main"
    assert call["labels"] == ["evolving"]


# ---------------------------------------------------------------------------
# 2. test_ghcli_create_pr_refuses_same_branch
# ---------------------------------------------------------------------------

def test_ghcli_create_pr_refuses_same_branch():
    from qdevbot.evolve.gateways.github import GhCliGitHubGateway

    gw = GhCliGitHubGateway()
    with pytest.raises(ValueError, match="same"):
        gw.create_pr("main", "fix: Test", "body", base="main")


# ---------------------------------------------------------------------------
# 3. test_build_fix_prompt
# ---------------------------------------------------------------------------

def test_build_fix_prompt():
    from qdevbot.evolve.stages.fix import build_fix_prompt

    prompt = build_fix_prompt(FAKE_ISSUE, "bug")
    assert isinstance(prompt, str)
    assert "42" in prompt          # issue number
    assert "Test Bug Title" in prompt  # title
    assert "bug" in prompt         # classification


# ---------------------------------------------------------------------------
# 4. test_branch_name
# ---------------------------------------------------------------------------

def test_branch_name_with_title():
    """branch_name is number-only — title is NOT included (SHOULD-FIX 7)."""
    from qdevbot.evolve.stages.fix import branch_name

    issue = {"number": 7, "title": "Some Crash Bug"}
    bname = branch_name(issue)
    assert bname == "evolve/issue-7"


def test_branch_name():
    """branch_name returns evolve/issue-<number> regardless of title (SHOULD-FIX 7)."""
    from qdevbot.evolve.stages.fix import branch_name

    assert branch_name({"number": 42, "title": "anything"}) == "evolve/issue-42"


def test_branch_name_empty_title():
    from qdevbot.evolve.stages.fix import branch_name

    issue = {"number": 99, "title": ""}
    bname = branch_name(issue)
    assert bname == "evolve/issue-99"


# ---------------------------------------------------------------------------
# 5. test_render_pr_body_basic
# ---------------------------------------------------------------------------

def test_render_pr_body_basic():
    from qdevbot.evolve.stages.fix import render_pr_body

    body = render_pr_body(FAKE_ISSUE, "bug", "--- a/file.py\n+++ b/file.py\n+x = 1", None)
    assert "42" in body
    assert "Test Bug Title" in body
    assert "bug" in body


# ---------------------------------------------------------------------------
# 6. test_render_pr_body_redacts_secret
# ---------------------------------------------------------------------------

def test_render_pr_body_redacts_secret(monkeypatch):
    from qdevbot.evolve.stages.fix import render_pr_body

    # Inject a fake secret via env
    monkeypatch.setenv("MY_API_KEY", "supersecretvalue123456")
    diff_with_secret = "--- a/cfg.py\n+++ b/cfg.py\n+API_KEY = 'supersecretvalue123456'"
    body = render_pr_body(FAKE_ISSUE, "bug", diff_with_secret, None)
    assert "supersecretvalue123456" not in body
    assert "[REDACTED]" in body


# ---------------------------------------------------------------------------
# 7. test_fake_validation_runner_records
# ---------------------------------------------------------------------------

def test_fake_validation_runner_records(tmp_path):
    from qdevbot.evolve.gateways.validation import FakeValidationRunner, ValidationReport, GateResult

    report = ValidationReport(
        gates=[GateResult(name="tsc", ok=True, output=""), GateResult(name="vitest", ok=True, output="")],
        ok=True,
    )
    runner = FakeValidationRunner(report)
    result = runner.run(tmp_path, ["src/foo.ts"])
    assert result.ok is True
    assert len(runner.calls) == 1
    assert runner.calls[0]["workspace"] == str(tmp_path)
    assert runner.calls[0]["touched_files"] == ["src/foo.ts"]


# ---------------------------------------------------------------------------
# 8. test_fix_issue_dry_run
# ---------------------------------------------------------------------------

def test_fix_issue_dry_run(tmp_path):
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.gateways.validation import FakeValidationRunner
    from qdevbot.evolve.stages.fix import fix_issue

    repo = make_git_repo(tmp_path)
    store, run = make_store_and_run(tmp_path)

    gateway = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    sandbox = Sandbox()
    runner = FakeCodingAgentRunner(AgentRunResult(status="ok", exit_code=0, transcript_path=None, output=""))
    validator = FakeValidationRunner()

    out = fix_issue(
        store, run, gateway, sandbox, runner, validator,
        dry_run=True, validate=False, open_pr=False,
        repo_root=repo, issue=FAKE_ISSUE,
    )

    # No sandbox created
    assert not (store.run_dir(run.run_id) / "sandbox").exists()
    # No runner called
    assert len(runner.tasks) == 0
    # No validator.run called
    assert len(validator.calls) == 0
    # No PR created
    create_pr_calls = [c for c in gateway.calls if c.get("method") == "create_pr"]
    assert len(create_pr_calls) == 0
    # Status "planned"
    assert out.status == "planned"
    assert out.dry_run is True
    # stages/fix.json written
    stage_path = store.run_dir(run.run_id) / "stages" / "fix.json"
    assert stage_path.exists()
    stage_data = json.loads(stage_path.read_text())
    assert stage_data["dry_run"] is True
    assert "prompt" in stage_data
    # run.status == "planned"
    reloaded = store.load_run(run.run_id)
    assert reloaded.status == "planned"


# ---------------------------------------------------------------------------
# 9. test_fix_issue_no_change
# ---------------------------------------------------------------------------

def test_fix_issue_no_change(tmp_path):
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.gateways.validation import FakeValidationRunner
    from qdevbot.evolve.stages.fix import fix_issue

    repo = make_git_repo(tmp_path)
    store, run = make_store_and_run(tmp_path)

    gateway = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    sandbox = Sandbox()
    # Runner returns ok but makes NO file changes in the workspace
    runner = FakeCodingAgentRunner(AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="done"))
    validator = FakeValidationRunner()

    out = fix_issue(
        store, run, gateway, sandbox, runner, validator,
        dry_run=False, validate=False, open_pr=False,
        repo_root=repo, issue=FAKE_ISSUE,
    )

    assert out.status == "no_change"
    assert run.status == "no_change"
    # No PR call
    create_pr_calls = [c for c in gateway.calls if c.get("method") == "create_pr"]
    assert len(create_pr_calls) == 0


# ---------------------------------------------------------------------------
# 10. test_fix_issue_fix_committed
# ---------------------------------------------------------------------------

def test_fix_issue_fix_committed(tmp_path):
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import AgentRunResult, AgentTask
    from qdevbot.evolve.gateways.validation import FakeValidationRunner
    from qdevbot.evolve.stages.fix import fix_issue

    repo = make_git_repo(tmp_path)
    store, run = make_store_and_run(tmp_path)

    gateway = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    sandbox = Sandbox()
    validator = FakeValidationRunner()

    # Runner writes a file change so git diff is non-empty
    class WritingRunner:
        name = "fake"
        tasks: list = []

        def run(self, task: AgentTask) -> AgentRunResult:
            self.tasks.append(task)
            (task.workspace / "fix.txt").write_text("the fix\n")
            return AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="fixed")

    writer = WritingRunner()

    out = fix_issue(
        store, run, gateway, sandbox, writer, validator,
        dry_run=False, validate=False, open_pr=False,
        repo_root=repo, issue=FAKE_ISSUE,
    )

    assert out.status == "fix_committed"
    assert out.branch == "evolve/issue-42"
    # run.branch set
    assert run.branch == out.branch
    # No create_pr called
    create_pr_calls = [c for c in gateway.calls if c.get("method") == "create_pr"]
    assert len(create_pr_calls) == 0
    # Verify branch exists in sandbox
    sandbox_dir = store.run_dir(run.run_id) / "sandbox"
    result = subprocess.run(
        ["git", "-C", str(sandbox_dir), "branch", "--list", out.branch],
        capture_output=True, text=True,
    )
    assert out.branch in result.stdout


# ---------------------------------------------------------------------------
# 11. test_fix_issue_validation_failed
# ---------------------------------------------------------------------------

def test_fix_issue_validation_failed(tmp_path):
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import AgentRunResult, AgentTask
    from qdevbot.evolve.gateways.validation import FakeValidationRunner, ValidationReport, GateResult
    from qdevbot.evolve.stages.fix import fix_issue

    repo = make_git_repo(tmp_path)
    store, run = make_store_and_run(tmp_path)

    gateway = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    sandbox = Sandbox()

    # Runner writes a file change
    class WritingRunner:
        name = "fake"
        tasks: list = []

        def run(self, task: AgentTask) -> AgentRunResult:
            self.tasks.append(task)
            (task.workspace / "fix.txt").write_text("broken fix\n")
            return AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="done")

    writer = WritingRunner()

    failing_report = ValidationReport(
        gates=[
            GateResult(name="tsc", ok=False, output="type error on line 5"),
            GateResult(name="vitest", ok=True, output=""),
        ],
        ok=False,
    )
    validator = FakeValidationRunner(failing_report)

    out = fix_issue(
        store, run, gateway, sandbox, writer, validator,
        dry_run=False, validate=True, open_pr=True,  # open_pr=True but validation fails first
        repo_root=repo, issue=FAKE_ISSUE,
    )

    assert out.status == "validation_failed"
    # create_pr NOT called even if open_pr=True
    create_pr_calls = [c for c in gateway.calls if c.get("method") == "create_pr"]
    assert len(create_pr_calls) == 0
    assert out.validation is not None
    assert out.validation["ok"] is False


# ---------------------------------------------------------------------------
# 12. test_fix_issue_open_pr
# ---------------------------------------------------------------------------

def test_fix_issue_open_pr(tmp_path, monkeypatch):
    """open_pr=True + validate=True: push_branch monkeypatched (no real push),
    create_pr called with cwd=sandbox, branch is number-only (MUST-FIX 1, 2, 7)."""
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import AgentRunResult, AgentTask
    from qdevbot.evolve.gateways.validation import FakeValidationRunner
    from qdevbot.evolve.stages.fix import fix_issue
    import qdevbot.evolve.stages.fix as fix_mod

    repo = make_git_repo(tmp_path)
    store, run = make_store_and_run(tmp_path)

    gateway = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    sandbox = Sandbox()

    class WritingRunner:
        name = "fake"
        tasks: list = []

        def run(self, task: AgentTask) -> AgentRunResult:
            self.tasks.append(task)
            (task.workspace / "fix.txt").write_text("the fix\n")
            return AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="fixed")

    writer = WritingRunner()
    validator = FakeValidationRunner()  # passes by default

    # Monkeypatch push_branch so NO real push happens
    push_calls: list = []

    def fake_push_branch(repo_root, sandbox_path, branch):
        push_calls.append({"repo_root": repo_root, "sandbox_path": sandbox_path, "branch": branch})

    monkeypatch.setattr(fix_mod, "push_branch", fake_push_branch)

    out = fix_issue(
        store, run, gateway, sandbox, writer, validator,
        dry_run=False, validate=True, open_pr=True,
        repo_root=repo, issue=FAKE_ISSUE, base="main",
    )

    assert out.status == "pr_drafted"
    assert out.pr_url is not None
    assert out.pr_url.startswith("https://github.com/fake/repo/pull/")
    # run.pr_url set
    assert run.pr_url == out.pr_url
    # push_branch called exactly once
    assert len(push_calls) == 1
    # create_pr called exactly once
    create_pr_calls = [c for c in gateway.calls if c.get("method") == "create_pr"]
    assert len(create_pr_calls) == 1
    call = create_pr_calls[0]
    # branch is number-only (SHOULD-FIX 7)
    assert call["branch"] == "evolve/issue-42"
    assert call["base"] == "main"
    assert "evolving" in (call["labels"] or [])
    # cwd is the sandbox path (MUST-FIX 2)
    sandbox_dir = store.run_dir(run.run_id) / "sandbox"
    assert call["cwd"] == str(sandbox_dir)


# ---------------------------------------------------------------------------
# 13. test_push_branch_refuses_local_origin
# ---------------------------------------------------------------------------

def test_push_branch_refuses_local_origin(tmp_path):
    """push_branch must raise RuntimeError when source origin is a local path (MUST-FIX 1)."""
    from qdevbot.evolve.stages.fix import push_branch

    # Create a source repo with a LOCAL path as origin
    source = tmp_path / "source"
    source.mkdir()
    subprocess.run(["git", "init", "--initial-branch=main", str(source)], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(source), "config", "user.email", "t@t.com"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(source), "config", "user.name", "T"], check=True, capture_output=True)
    (source / "f.txt").write_text("x")
    subprocess.run(["git", "-C", str(source), "add", "."], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(source), "commit", "-m", "init"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(source), "remote", "add", "origin", "/some/local/path"], check=True, capture_output=True)

    sandbox = tmp_path / "sandbox"
    sandbox.mkdir()

    with pytest.raises(RuntimeError, match="refusing to push"):
        push_branch(source, sandbox, "evolve/issue-1")


# ---------------------------------------------------------------------------
# 14. test_fix_issue_agent_error
# ---------------------------------------------------------------------------

def test_fix_issue_agent_error(tmp_path):
    """Agent returning status='error' → FixOutput status='error', no branch, no PR (MUST-FIX 3)."""
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.gateways.validation import FakeValidationRunner
    from qdevbot.evolve.stages.fix import fix_issue

    repo = make_git_repo(tmp_path)
    store, run = make_store_and_run(tmp_path)

    gateway = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    sandbox = Sandbox()
    runner = FakeCodingAgentRunner(AgentRunResult(status="error", exit_code=1, transcript_path=None, output="agent failed"))
    validator = FakeValidationRunner()

    out = fix_issue(
        store, run, gateway, sandbox, runner, validator,
        dry_run=False, validate=False, open_pr=False,
        repo_root=repo, issue=FAKE_ISSUE,
    )

    assert out.status == "error"
    assert run.status == "error"
    # No branch committed
    assert run.branch is None
    # No create_pr
    create_pr_calls = [c for c in gateway.calls if c.get("method") == "create_pr"]
    assert len(create_pr_calls) == 0
    # No evolve/issue-* branch in sandbox
    sandbox_dir = store.run_dir(run.run_id) / "sandbox"
    branch_result = subprocess.run(
        ["git", "-C", str(sandbox_dir), "branch", "--list", "evolve/issue-*"],
        capture_output=True, text=True,
    )
    assert branch_result.stdout.strip() == ""


# ---------------------------------------------------------------------------
# 15. test_fix_issue_open_pr_requires_validate
# ---------------------------------------------------------------------------

def test_fix_issue_open_pr_requires_validate(tmp_path):
    """fix_issue(open_pr=True, validate=False) raises RuntimeError (SHOULD-FIX 4)."""
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.gateways.validation import FakeValidationRunner
    from qdevbot.evolve.stages.fix import fix_issue

    repo = make_git_repo(tmp_path)
    store, run = make_store_and_run(tmp_path)

    gateway = FakeGitHubGateway(issues={"42": FAKE_ISSUE})
    sandbox = Sandbox()
    runner = FakeCodingAgentRunner(AgentRunResult(status="ok", exit_code=0, transcript_path=None, output=""))
    validator = FakeValidationRunner()

    with pytest.raises(RuntimeError, match="validate"):
        fix_issue(
            store, run, gateway, sandbox, runner, validator,
            dry_run=False, validate=False, open_pr=True,
            repo_root=repo, issue=FAKE_ISSUE,
        )


# ---------------------------------------------------------------------------
# 16. test_fix_issue_open_pr_redacts_title
# ---------------------------------------------------------------------------

def test_fix_issue_open_pr_redacts_title(tmp_path, monkeypatch):
    """PR title containing a secret token is redacted before create_pr (SHOULD-FIX 7)."""
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import AgentRunResult, AgentTask
    from qdevbot.evolve.gateways.validation import FakeValidationRunner
    from qdevbot.evolve.stages.fix import fix_issue
    import qdevbot.evolve.stages.fix as fix_mod

    # Inject a fake secret into env
    fake_token = "ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    monkeypatch.setenv("MY_SECRET_TOKEN", fake_token)

    # Create issue where title contains the secret
    issue_with_secret = {
        "number": 7,
        "title": f"Bug caused by {fake_token}",
        "body": "crash",
        "labels": [],
        "state": "open",
        "url": "https://github.com/x/y/issues/7",
    }

    repo = make_git_repo(tmp_path)
    store, run = make_store_and_run(tmp_path)

    gateway = FakeGitHubGateway(issues={"7": issue_with_secret})
    sandbox = Sandbox()

    class WritingRunner:
        name = "fake"
        tasks: list = []

        def run(self, task: AgentTask) -> AgentRunResult:
            self.tasks.append(task)
            (task.workspace / "fix.txt").write_text("fixed\n")
            return AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="ok")

    writer = WritingRunner()
    validator = FakeValidationRunner()

    # Monkeypatch push_branch
    monkeypatch.setattr(fix_mod, "push_branch", lambda *a, **kw: None)

    out = fix_issue(
        store, run, gateway, sandbox, writer, validator,
        dry_run=False, validate=True, open_pr=True,
        repo_root=repo, issue=issue_with_secret, base="main",
    )

    assert out.status == "pr_drafted"
    create_pr_calls = [c for c in gateway.calls if c.get("method") == "create_pr"]
    assert len(create_pr_calls) == 1
    pr_call = create_pr_calls[0]
    # The secret must NOT appear in the title
    assert fake_token not in pr_call["title"]
    assert "[REDACTED]" in pr_call["title"]
