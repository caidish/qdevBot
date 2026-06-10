"""Tests for qdevBot Python compatibility layer."""

import json
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from qdevbot.compat import ExecutionResult, PiAgentExecutor


class TestExecutionResult:
    """Tests for the ExecutionResult dataclass."""

    def test_default_values(self):
        result = ExecutionResult()
        assert result.notebook_path is None
        assert result.database_path is None
        assert result.figures == []
        assert result.logs == ""
        assert result.duration_seconds == 0.0
        assert result.success is False

    def test_custom_values(self):
        result = ExecutionResult(
            notebook_path=Path("/tmp/test.ipynb"),
            database_path=Path("/tmp/test.db"),
            figures=[Path("/tmp/fig1.png")],
            logs="test log",
            duration_seconds=5.0,
            success=True,
        )
        assert result.notebook_path == Path("/tmp/test.ipynb")
        assert result.success is True
        assert len(result.figures) == 1


class TestPiAgentExecutor:
    """Tests for the PiAgentExecutor class."""

    def test_get_name(self):
        executor = PiAgentExecutor()
        assert executor.get_name() == "qdevbot"

    def test_init_defaults(self):
        executor = PiAgentExecutor()
        assert executor.qdevbot_path == "qdevbot"
        assert executor.model is None
        assert executor.thinking_level == "high"
        assert executor.timeout_seconds == 600

    def test_init_custom(self):
        executor = PiAgentExecutor(
            qdevbot_path="/usr/local/bin/qdevbot",
            model="anthropic/claude-opus-4-5",
            thinking_level="medium",
            timeout_seconds=300,
        )
        assert executor.qdevbot_path == "/usr/local/bin/qdevbot"
        assert executor.model == "anthropic/claude-opus-4-5"
        assert executor.thinking_level == "medium"
        assert executor.timeout_seconds == 300

    def test_qdevbot_command_wraps_explicit_js_path_with_node(self, tmp_path):
        cli = tmp_path / "dist" / "cli.js"
        cli.parent.mkdir()
        cli.write_text("console.log('ok')\n", encoding="utf-8")

        executor = PiAgentExecutor(qdevbot_path=str(cli))
        cmd = executor._qdevbot_command()

        assert Path(cmd[0]).name.lower() in {"node", "node.exe"}
        assert cmd[1] == str(cli)

    def test_execute_handles_missing_process(self):
        """Execute should handle gracefully when qdevbot binary is not found."""
        executor = PiAgentExecutor(
            qdevbot_path="/nonexistent/qdevbot",
            timeout_seconds=5,
        )
        env = MagicMock()
        env.cwd = "/tmp"

        result = executor.execute(env, "test prompt")
        assert result.success is False
        assert "ERROR" in result.logs

    def test_find_artifact_no_matches(self, tmp_path):
        """_find_artifact should return None when no files match."""
        executor = PiAgentExecutor()
        result = executor._find_artifact(tmp_path, "*.ipynb")
        assert result is None

    def test_find_artifact_with_matches(self, tmp_path):
        """_find_artifact should return the most recently modified file."""
        # Create test files
        f1 = tmp_path / "old.ipynb"
        f1.write_text("{}")
        f2 = tmp_path / "new.ipynb"
        f2.write_text("{}")

        executor = PiAgentExecutor()
        result = executor._find_artifact(tmp_path, "*.ipynb")
        assert result is not None
        assert result.suffix == ".ipynb"
