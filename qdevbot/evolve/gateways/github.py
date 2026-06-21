"""GitHub gateway: protocol + real gh-CLI impl + fake test double.

All `gh` invocation is isolated here. Nothing else in the evolve module
shells out to `gh`. Tests use FakeGitHubGateway — real `gh` is never called.
"""
from __future__ import annotations

import subprocess
import typing


class GitHubGateway(typing.Protocol):
    def create_issue(self, title: str, body: str, labels: list[str]) -> str:
        """Create an issue and return its URL."""
        ...


class GhCliGitHubGateway:
    """Real implementation: delegates to the `gh` CLI."""

    def create_issue(self, title: str, body: str, labels: list[str]) -> str:
        argv = ["gh", "issue", "create", "--title", title, "--body", body]
        for lbl in labels:
            argv += ["--label", lbl]
        result = subprocess.run(argv, capture_output=True, text=True, check=False)
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip())
        return result.stdout.strip()


class FakeGitHubGateway:
    """Test double: records calls, returns deterministic fake URLs. Never shells out."""

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def create_issue(self, title: str, body: str, labels: list[str]) -> str:
        self.calls.append({"title": title, "body": body, "labels": labels})
        n = len(self.calls)
        return f"https://github.com/fake/repo/issues/{n}"
