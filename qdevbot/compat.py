"""
PiAgentExecutor - qdevbench compatibility layer.

Implements qdevbench's CodeAgentExecutor ABC by launching qdevbot in RPC mode
as a subprocess and communicating via JSON-RPC over stdin/stdout.
"""

from __future__ import annotations

import json
import logging
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from qdevbot.bench.instructions import with_structured_output_contract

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
            cmd = [self.qdevbot_path, "--mode", "rpc"]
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
                cwd=cwd,
            )

            # Wait for ready signal
            ready = self._read_event("ready")
            if not ready:
                raise RuntimeError("qdevbot RPC server did not send ready signal")
            logs.append(f"RPC server ready: {json.dumps(ready)}")

            # Initialize session
            init_result = self._send_request("initialize", {"cwd": cwd})
            logs.append(f"Session initialized: {json.dumps(init_result)}")

            # Send task prompt
            task_prompt = with_structured_output_contract(task_prompt)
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
            try:
                self._process.terminate()
                self._process.wait(timeout=5)
            except (subprocess.TimeoutExpired, OSError):
                self._process.kill()
            self._process = None
