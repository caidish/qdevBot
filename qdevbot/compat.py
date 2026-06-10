"""
PiAgentExecutor - qdevbench compatibility layer.

Implements qdevbench's CodeAgentExecutor ABC by launching qdevbot in RPC mode
as a subprocess and communicating via JSON-RPC over stdin/stdout.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


@dataclass
class ExecutionResult:
    """Result of an agent execution on a benchmark task."""

    notebook_path: Path | None = None
    database_path: Path | None = None
    figures: list[Path] = field(default_factory=list)
    logs: str = ""
    duration_seconds: float = 0.0
    success: bool = False


class PiAgentExecutor:
    """
    qdevBot executor for qdevbench benchmarks.

    Launches qdevbot in RPC mode as a subprocess and communicates via JSON-RPC.
    Implements the same interface as qdevbench's CodeAgentExecutor.

    Usage:
        executor = PiAgentExecutor(
            qdevbot_path="qdevbot",
            model="anthropic/claude-sonnet-4-5-20250929",
        )
        result = executor.execute(environment, task_prompt)
    """

    def __init__(
        self,
        qdevbot_path: str = "qdevbot",
        model: str | None = None,
        thinking_level: str = "high",
        timeout_seconds: int = 600,
    ):
        self.qdevbot_path = qdevbot_path
        self.model = model
        self.thinking_level = thinking_level
        self.timeout_seconds = timeout_seconds
        self._process: subprocess.Popen[str] | None = None
        self._request_id = 0

    def get_name(self) -> str:
        """Return agent identifier."""
        return "qdevbot"

    def _qdevbot_command(self) -> list[str]:
        """Resolve qdevbot in a Windows-aware way."""
        raw = self.qdevbot_path
        raw_path = Path(raw)
        if raw_path.suffix.lower() in {".js", ".mjs", ".cjs"}:
            return [_node_binary(), str(raw_path.expanduser().resolve())]
        if raw_path.parent != Path("."):
            if os.name == "nt" and not raw_path.suffix:
                for ext in (".cmd", ".exe", ".bat"):
                    candidate = raw_path.with_name(raw_path.name + ext)
                    if candidate.exists():
                        return [str(candidate.expanduser().resolve())]
            return [str(raw_path.expanduser().resolve())]
        if raw_path.suffix:
            return [raw]

        names = [raw]
        if os.name == "nt":
            names.extend([f"{raw}.cmd", f"{raw}.exe"])
        for name in names:
            found = shutil.which(name)
            if found:
                return [found]

        repo_cli = Path(__file__).resolve().parent.parent / "dist" / "cli.js"
        if repo_cli.exists():
            return [_node_binary(), str(repo_cli)]

        raise FileNotFoundError(
            f"Could not find {raw!r} on PATH. Run `npm install && npm run build` "
            "or pass qdevbot_path pointing to qdevbot.cmd / dist/cli.js."
        )

    def execute(self, environment: Any, task_prompt: str) -> ExecutionResult:
        """
        Execute the agent on a benchmark task.

        Args:
            environment: qdevbench environment object with cwd, mcp config, etc.
            task_prompt: The task prompt from task.json.

        Returns:
            ExecutionResult with collected artifacts.
        """
        start_time = time.time()
        logs: list[str] = []

        try:
            # Extract working directory from environment
            cwd = str(getattr(environment, "cwd", "."))

            # Launch qdevbot in RPC mode
            cmd = [*self._qdevbot_command(), "--mode", "rpc"]
            if self.model:
                cmd.extend(["--model", self.model])
            cmd.extend(["--thinking", self.thinking_level])
            cmd.extend(["--cwd", cwd])

            logger.info(f"Launching qdevbot: {' '.join(cmd)}")
            self._process = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                cwd=cwd,
            )
            if self._process.stderr:
                threading.Thread(target=_drain_stderr, args=(self._process.stderr, logs), daemon=True).start()

            # Wait for ready signal
            ready = self._read_event("ready")
            if not ready:
                raise RuntimeError("qdevbot RPC server did not send ready signal")
            logs.append(f"RPC server ready: {json.dumps(ready)}")

            # Initialize session
            init_result = self._send_request("initialize", {"cwd": cwd})
            logs.append(f"Session initialized: {json.dumps(init_result)}")

            # Send task prompt
            logs.append(f"Sending prompt: {task_prompt[:200]}...")
            result = self._send_request(
                "prompt",
                {"message": task_prompt},
                timeout=self.timeout_seconds,
            )
            logs.append(f"Prompt result: {json.dumps(result)}")

            # Shutdown
            self._send_request("shutdown", {})

        except Exception as e:
            logger.error(f"Execution failed: {e}")
            logs.append(f"ERROR: {e}")
            return ExecutionResult(
                logs="\n".join(logs),
                duration_seconds=time.time() - start_time,
                success=False,
            )
        finally:
            self._cleanup()

        duration = time.time() - start_time

        # Collect artifacts from the working directory
        cwd_path = Path(cwd)
        notebook_path = self._find_artifact(cwd_path, "*.ipynb")
        database_path = self._find_artifact(cwd_path, "*.db")
        figures = list(cwd_path.glob("**/*.png")) + list(cwd_path.glob("**/*.pdf"))

        return ExecutionResult(
            notebook_path=notebook_path,
            database_path=database_path,
            figures=figures,
            logs="\n".join(logs),
            duration_seconds=duration,
            success=True,
        )

    def _send_request(
        self,
        method: str,
        params: dict[str, Any],
        timeout: int | None = None,
    ) -> Any:
        """Send a JSON-RPC request and wait for the response."""
        if not self._process or not self._process.stdin or not self._process.stdout:
            raise RuntimeError("qdevbot process not running")

        self._request_id += 1
        request = {
            "jsonrpc": "2.0",
            "id": self._request_id,
            "method": method,
            "params": params,
        }

        self._process.stdin.write(json.dumps(request) + "\n")
        self._process.stdin.flush()

        # Read responses until we get one matching our request ID
        deadline = time.time() + (timeout or 30)
        while time.time() < deadline:
            line = self._process.stdout.readline()
            if not line:
                raise RuntimeError("qdevbot process terminated unexpectedly")

            try:
                msg = json.loads(line.strip())
            except json.JSONDecodeError:
                continue

            # Skip events (notifications without id)
            if "id" not in msg:
                logger.debug(f"Event: {msg.get('method')}: {msg.get('params')}")
                continue

            if msg.get("id") == self._request_id:
                if "error" in msg:
                    raise RuntimeError(
                        f"RPC error {msg['error']['code']}: {msg['error']['message']}"
                    )
                return msg.get("result")

        raise TimeoutError(f"Request '{method}' timed out after {timeout}s")

    def _read_event(self, event_name: str, timeout: int = 30) -> dict[str, Any] | None:
        """Read events until we find one with the given method name."""
        if not self._process or not self._process.stdout:
            return None

        deadline = time.time() + timeout
        while time.time() < deadline:
            line = self._process.stdout.readline()
            if not line:
                return None

            try:
                msg = json.loads(line.strip())
            except json.JSONDecodeError:
                continue

            if msg.get("method") == event_name:
                return msg.get("params", {})

        return None

    def _find_artifact(self, cwd: Path, pattern: str) -> Path | None:
        """Find the most recently modified file matching pattern."""
        matches = sorted(cwd.glob(f"**/{pattern}"), key=lambda p: p.stat().st_mtime)
        return matches[-1] if matches else None

    def _cleanup(self) -> None:
        """Clean up the subprocess."""
        if self._process:
            proc = self._process
            try:
                if proc.poll() is None:
                    try:
                        proc.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        _kill_process_tree(proc)
                        proc.wait(timeout=5)
            except (subprocess.TimeoutExpired, OSError):
                proc.kill()
            self._process = None


def _drain_stderr(stderr, logs: list[str]) -> None:
    for line in stderr:
        logs.append(f"stderr: {line.rstrip()}")


def _kill_process_tree(proc: subprocess.Popen[str]) -> None:
    if os.name == "nt" and proc.pid:
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
            return
        except OSError:
            pass
    proc.terminate()


def _node_binary() -> str:
    """Return a Node executable that subprocess can launch."""
    return shutil.which("node.exe" if os.name == "nt" else "node") or "node"
