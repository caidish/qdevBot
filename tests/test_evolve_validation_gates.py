"""Tests for language-aware validation gate selection and sandbox dep linking."""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

from qdevbot.evolve.gateways.validation import _select_gates, ValidationRunner
from qdevbot.evolve.gateways.sandbox import Sandbox


def test_select_gates_empty_runs_both():
    assert _select_gates([]) == (True, True)


def test_select_gates_ts_only():
    assert _select_gates(["src/cli.ts", "src/foo.tsx"]) == (True, False)


def test_select_gates_py_only():
    assert _select_gates(["qdevbot/bench/runner.py"]) == (False, True)


def test_select_gates_mixed():
    assert _select_gates(["src/cli.ts", "qdevbot/bench/runner.py"]) == (True, True)


def test_select_gates_noncode_runs_neither():
    assert _select_gates(["workspace/AGENTS.md", "docs/x.json"]) == (False, False)


def test_plan_reflects_selection():
    runner = ValidationRunner()
    ts = runner.plan(Path("/tmp"), ["a.ts"])
    assert ["npx", "--no-install", "tsc"] in ts
    assert not any("pytest" in c for c in ts)
    py = runner.plan(Path("/tmp"), ["a.py"])
    assert ["python", "-m", "pytest", "tests/", "-q"] in py
    assert not any("tsc" in c for c in py)


def test_noncode_change_passes_as_noop(tmp_path):
    report = ValidationRunner().run(tmp_path, ["README.md"])
    assert report.ok
    assert [g.name for g in report.gates] == ["noop"]


def test_pytest_gate_uses_sandbox_via_pythonpath(tmp_path):
    """A py change runs pytest with PYTHONPATH prepending the workspace."""
    ws = tmp_path / "ws"
    (ws / "tests").mkdir(parents=True)
    # A trivial passing test inside the workspace.
    (ws / "tests" / "test_smoke.py").write_text("def test_ok():\n    assert True\n")
    report = ValidationRunner().run(ws, ["qdevbot/foo.py"])
    names = [g.name for g in report.gates]
    assert names == ["pytest"]
    assert report.ok, report.gates[0].output


def _git(args, cwd):
    subprocess.run(["git", *args], cwd=str(cwd), check=True, capture_output=True)


def test_sandbox_symlinks_node_modules(tmp_path):
    src = tmp_path / "src_repo"
    src.mkdir()
    _git(["init"], src)
    _git(["config", "user.email", "t@t"], src)
    _git(["config", "user.name", "t"], src)
    (src / "f.txt").write_text("hi")
    # node_modules is gitignored (as in the real repo), so the clone won't contain it.
    (src / ".gitignore").write_text("node_modules/\n")
    (src / "node_modules").mkdir()
    (src / "node_modules" / "marker").write_text("dep")
    _git(["add", "-A"], src)
    _git(["commit", "-m", "init"], src)

    dest = tmp_path / "sandbox"
    Sandbox().create(src, dest)
    link = dest / "node_modules"
    assert link.is_symlink()
    assert (link / "marker").read_text() == "dep"
    # The symlink + agent transcripts must be excluded from git so `git add -A`
    # in the fix stage never commits them.
    exclude = (dest / ".git" / "info" / "exclude").read_text()
    assert "node_modules" in exclude
    assert ".codex-transcript.txt" in exclude
    # An agent transcript dropped in the workspace is not staged.
    (dest / ".codex-transcript.txt").write_text("noise")
    status = subprocess.run(["git", "status", "--porcelain"], cwd=str(dest),
                            capture_output=True, text=True)
    assert "node_modules" not in status.stdout
    assert ".codex-transcript.txt" not in status.stdout
