"""Tests for MVP-2: gated GitHub issue posting (dry-run default).

TDD: these tests are written BEFORE the implementation.
"""
import json
from pathlib import Path

import pytest

from qdevbot.evolve.store import EvolutionStore
from qdevbot.evolve.gateways.github import FakeGitHubGateway
from qdevbot.evolve.labels import compute_labels
from qdevbot.evolve.stages.post import post_issue, AlreadyPostedError


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_drafted_run(tmp_path: Path, *, primary_bucket: str = "qdevbot_defect",
                      include_rank: bool = True, include_draft: bool = True,
                      include_issue_draft_md: bool = True,
                      body: str | None = None, title: str | None = None):
    """Create a fully-drafted evolution run on disk and return (store, run)."""
    store = EvolutionStore(runs_root=tmp_path / "runs")
    run = store.create_run(
        workflow="bench_to_issue",
        input_kind="bench_run",
        input_ref="/tmp/fake/seed-0",
    )
    run.status = "issue_drafted"
    draft_title = title or "QDB_11I1RKMGG: agent never reaches templates"
    draft_body = body if body is not None else (
        "## Observation\nAgent failed.\n## Analyze\nRoot cause.\n## Recommendation\nFix it.\n"
    )
    if include_rank:
        store.write_stage(run, "rank", {
            "classifications": [{"bucket": primary_bucket, "confidence": 0.9}],
            "primary_bucket": primary_bucket,
        })
    if include_draft:
        store.write_stage(run, "draft", {
            "title": draft_title,
            "body": draft_body,
        })
    if include_issue_draft_md:
        # Write the raw body directly (bypasses store redaction) so tests can
        # inject a token to assert the boundary re-redacts it.
        (store.run_dir(run.run_id) / "issue_draft.md").write_text(draft_body)
    store.checkpoint(run)
    return store, run


# ---------------------------------------------------------------------------
# FakeGitHubGateway
# ---------------------------------------------------------------------------

def test_fake_gateway_records_calls():
    gw = FakeGitHubGateway()
    url = gw.create_issue("Test title", "Test body", ["bug", "evolving"])
    assert url == "https://github.com/fake/repo/issues/1"
    assert len(gw.calls) == 1
    assert gw.calls[0] == {"title": "Test title", "body": "Test body", "labels": ["bug", "evolving"]}


def test_fake_gateway_increments_issue_number():
    gw = FakeGitHubGateway()
    url1 = gw.create_issue("A", "b", [])
    url2 = gw.create_issue("C", "d", [])
    assert url1 == "https://github.com/fake/repo/issues/1"
    assert url2 == "https://github.com/fake/repo/issues/2"


# ---------------------------------------------------------------------------
# compute_labels
# ---------------------------------------------------------------------------

def test_compute_labels_qdevbot_defect(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path, primary_bucket="qdevbot_defect")
    labels = compute_labels(store, run)
    assert labels == ["evolving", "benchmark", "bug"]


def test_compute_labels_harness_defect(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path, primary_bucket="harness_defect")
    labels = compute_labels(store, run)
    assert labels == ["evolving", "benchmark", "harness"]


def test_compute_labels_unknown_bucket(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path, primary_bucket="unknown")
    labels = compute_labels(store, run)
    assert labels == ["evolving", "benchmark", "needs-triage"]


def test_compute_labels_missing_rank_json(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path, include_rank=False)
    labels = compute_labels(store, run)
    assert labels == ["evolving", "benchmark", "needs-triage"]


def test_compute_labels_no_duplicates(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path, primary_bucket="qdevbot_defect")
    labels = compute_labels(store, run)
    assert len(labels) == len(set(labels)), "labels must be unique"


# ---------------------------------------------------------------------------
# post_issue — dry-run (default)
# ---------------------------------------------------------------------------

def test_post_issue_dry_run_returns_not_posted(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    result = post_issue(store, run, gw, dry_run=True)
    assert result.posted is False
    assert result.dry_run is True
    assert result.issue_url is None


def test_post_issue_dry_run_does_not_call_gateway(tmp_path: Path):
    """SAFETY: dry-run must NEVER call the gateway."""
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=True)
    assert len(gw.calls) == 0, "dry-run must not call the gateway"


def test_post_issue_dry_run_returns_title_and_labels(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    result = post_issue(store, run, gw, dry_run=True)
    assert result.title == "QDB_11I1RKMGG: agent never reaches templates"
    assert "evolving" in result.labels
    assert "benchmark" in result.labels


# ---------------------------------------------------------------------------
# post_issue — real post (--post)
# ---------------------------------------------------------------------------

def test_post_issue_real_returns_posted_true(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    result = post_issue(store, run, gw, dry_run=False)
    assert result.posted is True
    assert result.dry_run is False
    assert result.issue_url == "https://github.com/fake/repo/issues/1"


def test_post_issue_real_calls_gateway_once(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)
    assert len(gw.calls) == 1
    call = gw.calls[0]
    assert call["title"] == "QDB_11I1RKMGG: agent never reaches templates"
    assert "evolving" in call["labels"]


def test_post_issue_real_updates_run_status(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    result = post_issue(store, run, gw, dry_run=False)
    # Reload from disk to confirm persistence
    reloaded = store.load_run(run.run_id)
    assert reloaded.status == "issue_posted"
    assert reloaded.issue_url == "https://github.com/fake/repo/issues/1"


def test_post_issue_real_writes_post_stage(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)
    post_json_path = store.run_dir(run.run_id) / "stages" / "post.json"
    assert post_json_path.exists()
    data = json.loads(post_json_path.read_text())
    assert data["issue_url"] == "https://github.com/fake/repo/issues/1"
    assert data["dry_run"] is False


# ---------------------------------------------------------------------------
# post_issue — missing issue_draft.md
# ---------------------------------------------------------------------------

def test_post_issue_raises_if_no_issue_draft_md(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path, include_issue_draft_md=False)
    gw = FakeGitHubGateway()
    with pytest.raises(FileNotFoundError):
        post_issue(store, run, gw, dry_run=True)


# ---------------------------------------------------------------------------
# post_issue — extra_labels
# ---------------------------------------------------------------------------

def test_post_issue_extra_labels_appended(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    result = post_issue(store, run, gw, dry_run=True, extra_labels=["phase-27"])
    assert "phase-27" in result.labels


def test_post_issue_extra_labels_no_duplicates(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    # "evolving" is already in base labels — should not be duplicated
    result = post_issue(store, run, gw, dry_run=True, extra_labels=["evolving", "new-label"])
    assert result.labels.count("evolving") == 1
    assert "new-label" in result.labels


# ---------------------------------------------------------------------------
# HARDENING: boundary re-redaction
# ---------------------------------------------------------------------------

_FAKE_TOKEN = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"


def test_post_issue_redacts_secret_in_body_at_boundary(tmp_path: Path):
    """A token in a stale/edited issue_draft.md must be redacted before posting."""
    body = f"## Observation\nLeaked: {_FAKE_TOKEN}\n## Recommendation\nFix.\n"
    store, run = _make_drafted_run(tmp_path, body=body)
    # Confirm the raw token actually made it to disk (helper bypasses redaction)
    assert _FAKE_TOKEN in (store.run_dir(run.run_id) / "issue_draft.md").read_text()
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)
    posted_body = gw.calls[0]["body"]
    assert _FAKE_TOKEN not in posted_body
    assert "[REDACTED]" in posted_body


def test_post_issue_redacts_secret_in_title_at_boundary(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path, title=f"Leak {_FAKE_TOKEN}")
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)
    posted_title = gw.calls[0]["title"]
    assert _FAKE_TOKEN not in posted_title
    assert "[REDACTED]" in posted_title


# ---------------------------------------------------------------------------
# HARDENING: duplicate guard
# ---------------------------------------------------------------------------

def test_post_issue_raises_already_posted(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)  # first post
    # Second post (force=False) must refuse before touching the gateway
    with pytest.raises(AlreadyPostedError) as exc:
        post_issue(store, run, gw, dry_run=False)
    assert len(gw.calls) == 1, "duplicate guard must not call the gateway again"
    assert "https://github.com/fake/repo/issues/1" in str(exc.value)


def test_post_issue_force_reposts(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)
    result = post_issue(store, run, gw, dry_run=False, force=True)
    assert len(gw.calls) == 2, "force=True must post again"
    assert result.posted is True


def test_already_posted_error_carries_url(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)
    try:
        post_issue(store, run, gw, dry_run=False)
        assert False, "expected AlreadyPostedError"
    except AlreadyPostedError as e:
        assert e.url == "https://github.com/fake/repo/issues/1"


# ---------------------------------------------------------------------------
# HARDENING: post stage recorded as audit
# ---------------------------------------------------------------------------

def test_post_issue_records_stage_record(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)
    reloaded = store.load_run(run.run_id)
    post_records = [s for s in reloaded.stages if s.name == "post"]
    assert len(post_records) == 1
    assert post_records[0].status == "ok"
    assert post_records[0].output_path == "stages/post.json"


def test_post_issue_appends_stage_ok_event(tmp_path: Path):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()
    post_issue(store, run, gw, dry_run=False)
    events_path = store.run_dir(run.run_id) / "events.jsonl"
    events = [json.loads(line) for line in events_path.read_text().splitlines() if line.strip()]
    stage_ok = [e for e in events if e.get("event") == "stage_ok" and e.get("stage") == "post"]
    assert len(stage_ok) == 1


# ---------------------------------------------------------------------------
# HARDENING: post-then-persist safety (URL never swallowed)
# ---------------------------------------------------------------------------

def test_post_issue_persistence_failure_surfaces_url(tmp_path: Path, monkeypatch):
    store, run = _make_drafted_run(tmp_path)
    gw = FakeGitHubGateway()

    def boom(_run):
        raise OSError("disk full")

    monkeypatch.setattr(store, "checkpoint", boom)
    result = post_issue(store, run, gw, dry_run=False)
    # The post itself succeeded, so we must not lose the URL.
    assert result.posted is True
    assert result.issue_url == "https://github.com/fake/repo/issues/1"
    assert result.record_error is not None
    assert "disk full" in result.record_error
