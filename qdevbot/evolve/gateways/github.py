"""GitHub gateway: protocol + real gh-CLI impl + fake test double.

All `gh` invocation is isolated here. Nothing else in the evolve module
shells out to `gh`. Tests use FakeGitHubGateway — real `gh` is never called.
"""
from __future__ import annotations

import json
import subprocess
import typing


class GitHubGateway(typing.Protocol):
    def create_issue(self, title: str, body: str, labels: list[str]) -> str:
        """Create an issue and return its URL."""
        ...

    def view_issue(self, ref: str) -> dict:
        """View an issue by number or ref. Returns dict with number, title, body, labels, state, url."""
        ...

    def create_pr(self, branch: str, title: str, body: str, base: str = "main", labels: list[str] | None = None, cwd: str | None = None) -> str:
        """Create a PR and return its URL."""
        ...


class GhCliGitHubGateway:
    """Real implementation: delegates to the `gh` CLI.

    The body is passed via `--body-file -` (stdin) so it never appears in argv
    (i.e. not visible in `ps`).
    """

    def create_issue(self, title: str, body: str, labels: list[str]) -> str:
        argv = ["gh", "issue", "create", "--title", title, "--body-file", "-"]
        for lbl in labels:
            argv += ["--label", lbl]
        try:
            result = subprocess.run(
                argv, input=body, capture_output=True, text=True,
                check=False, timeout=120,
            )
        except FileNotFoundError as e:
            raise RuntimeError("gh CLI not found; install GitHub CLI to post issues") from e
        except subprocess.TimeoutExpired as e:
            raise RuntimeError("gh issue create timed out after 120s") from e
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip())
        return result.stdout.strip()

    def view_issue(self, ref: str) -> dict:
        """Fetch issue details via gh CLI. Returns normalized dict."""
        argv = ["gh", "issue", "view", ref, "--json", "number,title,body,labels,state,url"]
        try:
            result = subprocess.run(
                argv, capture_output=True, text=True,
                check=False, timeout=60,
            )
        except FileNotFoundError as e:
            raise RuntimeError("gh CLI not found; install GitHub CLI to view issues") from e
        except subprocess.TimeoutExpired as e:
            raise RuntimeError("gh issue view timed out after 60s") from e
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip())
        data = json.loads(result.stdout)
        # gh returns labels as [{"name": "bug", ...}, ...] — normalize to list of strings
        labels = [lbl["name"] for lbl in data.get("labels", [])]
        return {
            "number": data["number"],
            "title": data["title"],
            "body": data.get("body", ""),
            "labels": labels,
            "state": data.get("state", ""),
            "url": data.get("url", ""),
        }

    def create_pr(self, branch: str, title: str, body: str, base: str = "main", labels: list[str] | None = None, cwd: str | None = None) -> str:
        """Create a PR and return its URL."""
        if branch == base:
            raise ValueError("refusing to create PR: branch and base are the same")
        argv = ["gh", "pr", "create", "--head", branch, "--base", base, "--title", title, "--body-file", "-"]
        for lbl in (labels or []):
            argv += ["--label", lbl]
        try:
            result = subprocess.run(
                argv, input=body, capture_output=True, text=True,
                check=False, timeout=120, cwd=cwd,
            )
        except FileNotFoundError as e:
            raise RuntimeError("gh CLI not found; install GitHub CLI to create PRs") from e
        except subprocess.TimeoutExpired as e:
            raise RuntimeError("gh pr create timed out after 120s") from e
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip())
        return result.stdout.strip()


class FakeGitHubGateway:
    """Test double: records calls, returns deterministic fake URLs. Never shells out."""

    def __init__(self, issues: dict[str, dict] | None = None) -> None:
        self.calls: list[dict] = []
        self._issues: dict[str, dict] = issues if issues is not None else {}

    def create_issue(self, title: str, body: str, labels: list[str]) -> str:
        self.calls.append({"title": title, "body": body, "labels": labels})
        n = len(self.calls)
        return f"https://github.com/fake/repo/issues/{n}"

    def view_issue(self, ref: str) -> dict:
        self.calls.append({"method": "view_issue", "ref": ref})
        key = str(ref)
        if key not in self._issues:
            raise RuntimeError(f"issue not found: {ref}")
        return self._issues[key]

    def create_pr(self, branch: str, title: str, body: str, base: str = "main", labels: list[str] | None = None, cwd: str | None = None) -> str:
        self.calls.append({"method": "create_pr", "branch": branch, "title": title, "body": body, "base": base, "labels": labels, "cwd": cwd})
        return f"https://github.com/fake/repo/pull/{len(self.calls)}"
