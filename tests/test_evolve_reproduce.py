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
                                  output="Some output\nREPRO: PRESENT - saw the crash")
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
                                  output="Ran tests.\nREPRO: ABSENT - no crash observed")
    runner = FakeCodingAgentRunner(fake_result)
    sandbox = Sandbox()
    repo = make_git_repo(tmp_path)

    out = reproduce_issue(store, run, gateway, sandbox, runner, dry_run=False, repo_root=repo)

    assert out.status == "issue_absent"
    reloaded = store.load_run(run.run_id)
    assert reloaded.status == "issue_absent"
