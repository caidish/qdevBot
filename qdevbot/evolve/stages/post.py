"""Stage: post a drafted issue to GitHub.

Safety contract:
- dry_run=True (default): prints plan, NEVER calls gateway.
- dry_run=False: calls gateway exactly once, checkpoints run.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from ..labels import compute_labels
from ..store import EvolutionStore, utcnow_iso
from ..schema import EvolutionRun, StageRecord
from ..safety import env_secret_values, redact_secrets
from ..gateways.github import GitHubGateway


class AlreadyPostedError(Exception):
    """Raised when a run already has an issue_url and force was not set."""

    def __init__(self, url: str):
        super().__init__(f"run already posted at {url}")
        self.url = url


@dataclass
class PostOutput:
    posted: bool
    dry_run: bool
    issue_url: Optional[str]
    title: str
    labels: list[str]
    record_error: Optional[str] = None


def post_issue(
    store: EvolutionStore,
    run: EvolutionRun,
    gateway: GitHubGateway,
    *,
    dry_run: bool = True,
    extra_labels: Optional[list[str]] = None,
    force: bool = False,
) -> PostOutput:
    """Post (or dry-run) a drafted issue to GitHub.

    Raises FileNotFoundError if issue_draft.md is absent — callers must
    have run the draft stage first.
    Raises AlreadyPostedError if run.issue_url is already set and force=False.
    """
    run_dir: Path = store.run_dir(run.run_id)
    draft_path = run_dir / "issue_draft.md"
    if not draft_path.exists():
        raise FileNotFoundError(
            f"issue_draft.md not found for run {run.run_id!r}; "
            "run the draft stage first."
        )
    body = draft_path.read_text()

    # Title: prefer draft.json, fallback to input_ref
    title = _load_draft_title(store, run) or f"bench run: {run.input_ref}"

    # Labels: base + bucket + extras (de-duped, order-preserving)
    labels = compute_labels(store, run)
    if extra_labels:
        seen = set(labels)
        for lbl in extra_labels:
            if lbl not in seen:
                seen.add(lbl)
                labels.append(lbl)

    if dry_run:
        # SAFETY: do not touch gateway at all
        return PostOutput(posted=False, dry_run=True, issue_url=None,
                          title=title, labels=labels)

    # Duplicate guard — never double-post unless explicitly forced.
    if run.issue_url and not force:
        raise AlreadyPostedError(run.issue_url)

    # Re-redact at the external boundary in case issue_draft.md was edited or
    # is stale. The draft is redacted at render time, but the boundary is the
    # last line of defense before the irreversible external side effect.
    secrets = env_secret_values()
    safe_body = redact_secrets(body, secrets)
    safe_title = redact_secrets(title, secrets)

    url = gateway.create_issue(safe_title, safe_body, labels)

    # Post-then-persist safety: the issue is already created. If local
    # bookkeeping fails, we must NOT swallow the URL — surface it with a
    # record_error so the caller can tell the user.
    record_error: Optional[str] = None
    try:
        now = utcnow_iso()
        run.issue_url = url
        run.status = "issue_posted"
        output_path = store.write_stage(run, "post", {
            "issue_url": url,
            "title": safe_title,
            "labels": labels,
            "dry_run": False,
            "posted_at": now,
        })
        run.stages.append(StageRecord(
            name="post", status="ok", started_at=now, finished_at=now,
            output_path=output_path,
        ))
        store.checkpoint(run)
        store.append_event(run, {"event": "stage_ok", "stage": "post", "t": now})
    except Exception as e:  # noqa: BLE001 — never lose the URL on a persist failure
        record_error = str(e)

    return PostOutput(posted=True, dry_run=False, issue_url=url,
                      title=safe_title, labels=labels, record_error=record_error)


def _load_draft_title(store: EvolutionStore, run: EvolutionRun) -> Optional[str]:
    import json
    draft_json = store.run_dir(run.run_id) / "stages" / "draft.json"
    try:
        return json.loads(draft_json.read_text()).get("title")
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return None
