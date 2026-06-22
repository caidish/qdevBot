"""Tests for MVP-3: classify, build_repro_prompt, Sandbox, FakeCodingAgentRunner, reproduce_issue."""
import json
import subprocess
import pytest
from pathlib import Path


# --- Helper: create a real git repo under tmp_path ---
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


# --- classify_issue tests ---
def test_classify_bug_by_label():
    from qdevbot.evolve.classify import classify_issue
    issue = {"title": "foo", "body": "bar", "labels": ["bug"]}
    assert classify_issue(issue) == "bug"


def test_classify_feature_by_enhancement_label():
    from qdevbot.evolve.classify import classify_issue
    issue = {"title": "foo", "body": "bar", "labels": ["enhancement"]}
    assert classify_issue(issue) == "feature"


def test_classify_harness_by_keyword():
    from qdevbot.evolve.classify import classify_issue
    issue = {"title": "grader fails", "body": "sidecar error", "labels": []}
    assert classify_issue(issue) == "harness"


def test_classify_bug_by_keyword():
    from qdevbot.evolve.classify import classify_issue
    issue = {"title": "crash on startup", "body": "traceback here", "labels": []}
    assert classify_issue(issue) == "bug"


def test_classify_feature_by_keyword():
    from qdevbot.evolve.classify import classify_issue
    issue = {"title": "add support for X", "body": "would be nice", "labels": []}
    assert classify_issue(issue) == "feature"


def test_classify_duplicate():
    from qdevbot.evolve.classify import classify_issue
    issue = {"title": "dupe of #42", "body": "duplicate", "labels": []}
    assert classify_issue(issue) == "duplicate"


def test_classify_unclear():
    from qdevbot.evolve.classify import classify_issue
    issue = {"title": "something", "body": "nothing useful", "labels": []}
    assert classify_issue(issue) == "unclear"


# --- build_repro_prompt tests ---
def test_build_repro_prompt_contains_title():
    from qdevbot.evolve.stages.reproduce import build_repro_prompt
    issue = {"title": "My Bug Title", "body": "Steps to repro", "labels": ["bug"], "number": 42, "url": "http://x"}
    prompt = build_repro_prompt(issue, "bug")
    assert "My Bug Title" in prompt


def test_build_repro_prompt_contains_verdict_tokens():
    from qdevbot.evolve.stages.reproduce import build_repro_prompt
    issue = {"title": "T", "body": "B", "labels": [], "number": 1, "url": "http://x"}
    prompt = build_repro_prompt(issue, "unclear")
    assert "REPRO: PRESENT" in prompt
    assert "REPRO: ABSENT" in prompt


# --- Sandbox tests ---
def test_sandbox_create_clones_repo(tmp_path):
    repo = make_git_repo(tmp_path)
    dest = tmp_path / "sandbox_clone"
    from qdevbot.evolve.gateways.sandbox import Sandbox
    sb = Sandbox()
    info = sb.create(repo, dest)
    assert dest.exists()
    assert (dest / "hello.txt").read_text() == "hello world\n"
    assert info.path == str(dest)


def test_sandbox_plan_returns_commands_no_clone(tmp_path):
    repo = make_git_repo(tmp_path)
    dest = tmp_path / "would_be_clone"
    from qdevbot.evolve.gateways.sandbox import Sandbox
    sb = Sandbox()
    cmds = sb.plan(repo, dest)
    assert not dest.exists()  # plan doesn't clone
    assert len(cmds) >= 1
    assert any("clone" in cmd for cmd in cmds)


# --- FakeCodingAgentRunner tests ---
def test_fake_runner_records_task_shells_nothing():
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentTask, AgentRunResult
    result = AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="REPRO: ABSENT")
    runner = FakeCodingAgentRunner(result)
    task = AgentTask(prompt="test prompt", workspace=Path("/tmp/fake"))
    out = runner.run(task)
    assert out.status == "ok"
    assert len(runner.tasks) == 1
    assert runner.tasks[0].prompt == "test prompt"


# --- reproduce_issue dry-run tests ---
def test_reproduce_dry_run_no_clone(tmp_path):
    from qdevbot.evolve.store import EvolutionStore
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.stages.reproduce import reproduce_issue

    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="42")

    gateway = FakeGitHubGateway(issues={"42": {
        "number": 42, "title": "Test Bug", "body": "repro steps",
        "labels": ["bug"], "state": "open", "url": "https://github.com/x/y/issues/42"
    }})

    fake_result = AgentRunResult(status="ok", exit_code=0, transcript_path=None, output="")
    runner = FakeCodingAgentRunner(fake_result)
    sandbox = Sandbox()

    repo = make_git_repo(tmp_path)
    out = reproduce_issue(store, run, gateway, sandbox, runner, dry_run=True, repo_root=repo)

    # gateway.view_issue was called
    assert any(c.get("method") == "view_issue" for c in gateway.calls)
    # No clone happened
    assert not (store.run_dir(run.run_id) / "sandbox").exists()
    # Runner NOT called
    assert len(runner.tasks) == 0
    # Status is planned
    assert out.status == "planned"
    assert out.dry_run is True
    # Stage JSON was written
    stage_path = store.run_dir(run.run_id) / "stages" / "reproduce.json"
    assert stage_path.exists()
    stage_data = json.loads(stage_path.read_text())
    assert "sandbox_commands" in stage_data
    assert "prompt" in stage_data


# --- reproduce_issue non-dry-run tests ---
def test_reproduce_present(tmp_path):
    from qdevbot.evolve.store import EvolutionStore
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.stages.reproduce import reproduce_issue

    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="42")

    gateway = FakeGitHubGateway(issues={"42": {
        "number": 42, "title": "Crash Bug", "body": "crash when X",
        "labels": ["bug"], "state": "open", "url": "https://github.com/x/y/issues/42"
    }})
    fake_result = AgentRunResult(status="ok", exit_code=0, transcript_path=None,
                                  output="Some output\nREPRO: PRESENT\nsaw the crash")
    runner = FakeCodingAgentRunner(fake_result)
    sandbox = Sandbox()
    repo = make_git_repo(tmp_path)

    out = reproduce_issue(store, run, gateway, sandbox, runner, dry_run=False, repo_root=repo)

    assert out.status == "issue_reproduced"
    assert out.ran_agent is True
    # reload run and check status
    reloaded = store.load_run(run.run_id)
    assert reloaded.status == "issue_reproduced"
    assert reloaded.agent == "fake"
    assert reloaded.sandbox_path is not None
    # StageRecord in stages
    assert any(s.name == "reproduce" for s in reloaded.stages)


def test_reproduce_absent(tmp_path):
    from qdevbot.evolve.store import EvolutionStore
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.stages.reproduce import reproduce_issue

    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="10")

    gateway = FakeGitHubGateway(issues={"10": {
        "number": 10, "title": "Maybe Fixed", "body": "might be gone",
        "labels": [], "state": "open", "url": "https://github.com/x/y/issues/10"
    }})
    fake_result = AgentRunResult(status="ok", exit_code=0, transcript_path=None,
                                  output="Ran tests.\nREPRO: ABSENT\nno crash observed")
    runner = FakeCodingAgentRunner(fake_result)
    sandbox = Sandbox()
    repo = make_git_repo(tmp_path)

    out = reproduce_issue(store, run, gateway, sandbox, runner, dry_run=False, repo_root=repo)

    assert out.status == "issue_absent"
    reloaded = store.load_run(run.run_id)
    assert reloaded.status == "issue_absent"


# --- Fix 2: teardown containment tests ---
def test_teardown_refuses_outside_run_dir(tmp_path):
    from qdevbot.evolve.gateways.sandbox import Sandbox
    outside = tmp_path / "important_dir"
    outside.mkdir()
    (outside / "keep.txt").write_text("do not delete")
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    sb = Sandbox()
    with pytest.raises(ValueError):
        sb.teardown(outside, run_dir=run_dir)
    assert outside.exists()
    assert (outside / "keep.txt").exists()


def test_teardown_inside_run_dir_removes_it(tmp_path):
    from qdevbot.evolve.gateways.sandbox import Sandbox
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    sandbox_dir = run_dir / "sandbox"
    sandbox_dir.mkdir()
    (sandbox_dir / "file.txt").write_text("content")
    sb = Sandbox()
    sb.teardown(sandbox_dir, run_dir=run_dir)
    assert not sandbox_dir.exists()


# --- Fix 3: transcript survives teardown ---
def test_transcript_survives_teardown(tmp_path):
    from qdevbot.evolve.store import EvolutionStore
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import AgentRunResult, AgentTask
    from qdevbot.evolve.stages.reproduce import reproduce_issue

    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="42")
    gateway = FakeGitHubGateway(issues={"42": {
        "number": 42, "title": "T", "body": "B",
        "labels": ["bug"], "state": "open", "url": "http://x"
    }})
    repo = make_git_repo(tmp_path)
    sandbox = Sandbox()

    class TranscriptWritingRunner:
        name = "fake"
        def __init__(self):
            self.tasks = []
        def run(self, task):
            tp = task.workspace / ".codex-transcript.txt"
            tp.write_text("AGENT TRANSCRIPT EVIDENCE\nREPRO: PRESENT\nsaw it\n")
            self.tasks.append(task)
            return AgentRunResult(status="ok", exit_code=0, transcript_path=str(tp),
                                  output="REPRO: PRESENT\nsaw it")

    runner = TranscriptWritingRunner()
    out = reproduce_issue(store, run, gateway, sandbox, runner, dry_run=False, repo_root=repo)

    # Tear down the sandbox (simulating the CLI's default teardown)
    dest = store.run_dir(run.run_id) / "sandbox"
    sandbox.teardown(dest, run_dir=store.run_dir(run.run_id))

    # The transcript copy must survive
    saved = store.run_dir(run.run_id) / "transcripts" / "reproduce-transcript.txt"
    assert saved.exists()
    assert "AGENT TRANSCRIPT EVIDENCE" in saved.read_text()
    assert out.transcript_path == str(saved)


# --- Fix 8: dry-run sets run.status = "planned" ---
def test_dry_run_run_status_planned(tmp_path):
    from qdevbot.evolve.store import EvolutionStore
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.stages.reproduce import reproduce_issue

    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="42")
    gateway = FakeGitHubGateway(issues={"42": {
        "number": 42, "title": "T", "body": "B",
        "labels": ["bug"], "state": "open", "url": "http://x"
    }})
    repo = make_git_repo(tmp_path)
    sandbox = Sandbox()

    out = reproduce_issue(store, run, gateway, sandbox, None, dry_run=True, repo_root=repo)
    assert out.status == "planned"

    reloaded = store.load_run(run.run_id)
    assert reloaded.status == "planned"
    assert any(s.name == "reproduce" and s.status == "skipped" for s in reloaded.stages)


# --- Fix 7: stricter verdict parsing tests ---
def test_verdict_error_status_input(tmp_path):
    """result.status=error → stage status 'error' even if output has REPRO: PRESENT"""
    from qdevbot.evolve.store import EvolutionStore
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.stages.reproduce import reproduce_issue

    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="42")
    gateway = FakeGitHubGateway(issues={"42": {
        "number": 42, "title": "T", "body": "B",
        "labels": ["bug"], "state": "open", "url": "http://x"
    }})
    # status=error but output contains REPRO: PRESENT on its own line
    fake_result = AgentRunResult(status="error", exit_code=1, transcript_path=None,
                                  output="REPRO: PRESENT\nevidence here")
    runner = FakeCodingAgentRunner(fake_result)
    sandbox = Sandbox()
    repo = make_git_repo(tmp_path)

    out = reproduce_issue(store, run, gateway, sandbox, runner, dry_run=False, repo_root=repo)
    assert out.status == "error"


def test_verdict_last_wins(tmp_path):
    """ABSENT then PRESENT on own lines → issue_reproduced (last wins)"""
    from qdevbot.evolve.store import EvolutionStore
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.stages.reproduce import reproduce_issue

    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="42")
    gateway = FakeGitHubGateway(issues={"42": {
        "number": 42, "title": "T", "body": "B",
        "labels": ["bug"], "state": "open", "url": "http://x"
    }})
    fake_result = AgentRunResult(status="ok", exit_code=0, transcript_path=None,
                                  output="REPRO: ABSENT\nfirst attempt\nREPRO: PRESENT\nconfirmed")
    runner = FakeCodingAgentRunner(fake_result)
    sandbox = Sandbox()
    repo = make_git_repo(tmp_path)

    out = reproduce_issue(store, run, gateway, sandbox, runner, dry_run=False, repo_root=repo)
    assert out.status == "issue_reproduced"


def test_verdict_timeout(tmp_path):
    """result.status=timeout → stage status 'error'"""
    from qdevbot.evolve.store import EvolutionStore
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    from qdevbot.evolve.gateways.sandbox import Sandbox
    from qdevbot.evolve.gateways.coding_agent import FakeCodingAgentRunner, AgentRunResult
    from qdevbot.evolve.stages.reproduce import reproduce_issue

    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref="42")
    gateway = FakeGitHubGateway(issues={"42": {
        "number": 42, "title": "T", "body": "B",
        "labels": ["bug"], "state": "open", "url": "http://x"
    }})
    fake_result = AgentRunResult(status="timeout", exit_code=-1, transcript_path=None,
                                  output="partial output")
    runner = FakeCodingAgentRunner(fake_result)
    sandbox = Sandbox()
    repo = make_git_repo(tmp_path)

    out = reproduce_issue(store, run, gateway, sandbox, runner, dry_run=False, repo_root=repo)
    assert out.status == "error"
