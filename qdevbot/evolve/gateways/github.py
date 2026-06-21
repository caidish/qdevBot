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


class FakeGitHubGateway:
    """Test double: records calls, returns deterministic fake URLs. Never shells out."""

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def create_issue(self, title: str, body: str, labels: list[str]) -> str:
        self.calls.append({"title": title, "body": body, "labels": labels})
        n = len(self.calls)
        return f"https://github.com/fake/repo/issues/{n}"
