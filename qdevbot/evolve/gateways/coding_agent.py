"""Coding agent gateway: protocol + CodexRunner real impl + FakeCodingAgentRunner test double.

SAFETY: Real agent (CodexRunner) is NEVER called without explicit --run-agent flag.
Tests use FakeCodingAgentRunner only — no real codex is ever invoked in tests.
"""
from __future__ import annotations

import subprocess
import typing
from dataclasses import dataclass
from pathlib import Path
from typing import Optional, Callable


@dataclass
class AgentTask:
    prompt: str
    workspace: Path
    timeout_sec: int = 1800
    env: Optional[dict] = None
    model: Optional[str] = None


@dataclass
class AgentRunResult:
    status: str          # "ok" | "timeout" | "error"
    exit_code: int
    transcript_path: Optional[str]
    output: str


class CodingAgentRunner(typing.Protocol):
    name: str
    def run(self, task: AgentTask) -> AgentRunResult: ...


class CodexRunner:
    name = "codex"

    def run(self, task: AgentTask) -> AgentRunResult:
        # No model → let codex use its own configured default (config.toml). The old
        # hardcoded "gpt-4.1" is rejected by ChatGPT-account codex.
        argv = ["codex", "exec", "--skip-git-repo-check"]
        if task.model:
            argv += ["-m", task.model]
        argv += [
            "--sandbox", "workspace-write",
            "-C", str(task.workspace),
            "-",
        ]
        transcript_path = str(task.workspace / ".codex-transcript.txt")
        try:
            result = subprocess.run(
                argv,
                input=task.prompt,
                capture_output=True,
                text=True,
                timeout=task.timeout_sec,
                env=task.env,
            )
        except FileNotFoundError:
            return AgentRunResult(
                status="error",
                exit_code=-1,
                transcript_path=None,
                output="codex CLI not found",
            )
        except subprocess.TimeoutExpired as exc:
            # Decode partial output (may be bytes when capture_output=True, text=True won't reach here,
            # but guard anyway)
            partial_stdout = exc.stdout or ""
            partial_stderr = exc.stderr or ""
            if isinstance(partial_stdout, bytes):
                partial_stdout = partial_stdout.decode(errors="replace")
            if isinstance(partial_stderr, bytes):
                partial_stderr = partial_stderr.decode(errors="replace")
            transcript_content = partial_stdout + "\n--- STDERR ---\n" + partial_stderr
            try:
                Path(transcript_path).write_text(transcript_content)
            except Exception:
                transcript_path = None
            return AgentRunResult(
                status="timeout",
                exit_code=-1,
                transcript_path=transcript_path,
                output=partial_stdout,
            )

        stdout = result.stdout or ""
        stderr = result.stderr or ""
        transcript_content = stdout + "\n--- STDERR ---\n" + stderr
        # Write transcript (stdout + stderr)
        try:
            Path(transcript_path).write_text(transcript_content)
        except Exception:
            transcript_path = None

        status = "ok" if result.returncode == 0 else "error"
        return AgentRunResult(
            status=status,
            exit_code=result.returncode,
            transcript_path=transcript_path,
            output=stdout,
        )


class ClaudeCodeRunner:
    """Real Claude Code runner (gated behind --run-agent; untested here — fakes cover tests).

    SAFETY CAVEAT: unlike CodexRunner (which uses `--sandbox workspace-write`), the Claude CLI
    here has no built-in filesystem sandbox. cwd is set to the workspace and tools are limited to
    Edit/Write/Read, but for UNTRUSTED issues this runner should be wrapped in an external
    sandbox/container. Do not run it on untrusted input without isolation.
    """
    name = "claude-code"

    def run(self, task: AgentTask) -> AgentRunResult:
        model = task.model or "claude-sonnet-4-5"
        argv = [
            "claude", "-p",
            "--output-format", "text",
            "--permission-mode", "acceptEdits",
            "--allowedTools", "Edit,Write,Read",
            "--model", model,
        ]
        transcript_path = str(task.workspace / ".claude-transcript.txt")
        try:
            result = subprocess.run(
                argv,
                input=task.prompt,
                capture_output=True,
                text=True,
                timeout=task.timeout_sec,
                cwd=str(task.workspace),
                env=task.env,
            )
        except FileNotFoundError:
            return AgentRunResult(
                status="error",
                exit_code=-1,
                transcript_path=None,
                output="claude CLI not found",
            )
        except subprocess.TimeoutExpired as exc:
            partial_stdout = exc.stdout or ""
            partial_stderr = exc.stderr or ""
            if isinstance(partial_stdout, bytes):
                partial_stdout = partial_stdout.decode(errors="replace")
            if isinstance(partial_stderr, bytes):
                partial_stderr = partial_stderr.decode(errors="replace")
            transcript_content = partial_stdout + "\n--- STDERR ---\n" + partial_stderr
            try:
                Path(transcript_path).write_text(transcript_content)
            except Exception:
                transcript_path = None
            return AgentRunResult(
                status="timeout",
                exit_code=-1,
                transcript_path=transcript_path,
                output=partial_stdout,
            )

        stdout = result.stdout or ""
        stderr = result.stderr or ""
        transcript_content = stdout + "\n--- STDERR ---\n" + stderr
        try:
            Path(transcript_path).write_text(transcript_content)
        except Exception:
            transcript_path = None

        status = "ok" if result.returncode == 0 else "error"
        return AgentRunResult(
            status=status,
            exit_code=result.returncode,
            transcript_path=transcript_path,
            output=stdout,
        )


class FakeCodingAgentRunner:
    name = "fake"

    def __init__(self, result: AgentRunResult | Callable[[], AgentRunResult]):
        self._result = result
        self.tasks: list[AgentTask] = []

    def run(self, task: AgentTask) -> AgentRunResult:
        self.tasks.append(task)
        if callable(self._result):
            return self._result()
        return self._result
