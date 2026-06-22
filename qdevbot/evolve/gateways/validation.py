"""Validation gateway: run language-appropriate gates against a workspace.

TypeScript changes run `tsc --noEmit` + `vitest`; Python changes run `pytest`.
When the set of changed files is unknown (empty), all gates run.
"""
from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


def _select_gates(touched_files: list[str]) -> tuple[bool, bool]:
    """Return (run_ts, run_py) based on touched file extensions. Empty → run both."""
    if not touched_files:
        return True, True
    run_ts = any(f.endswith((".ts", ".tsx")) for f in touched_files)
    run_py = any(f.endswith(".py") for f in touched_files)
    if not run_ts and not run_py:
        # Non-code change (md/json/yaml/etc.) — run nothing heavy; treat as pass.
        return False, False
    return run_ts, run_py


@dataclass
class GateResult:
    name: str
    ok: bool
    output: str


@dataclass
class ValidationReport:
    gates: list[GateResult]
    ok: bool  # True iff all gates ok


class ValidationRunner:
    """Real validation: runs npx tsc then npx vitest in workspace."""

    def plan(self, workspace: Path, touched_files: list[str]) -> list[list[str]]:
        """Return the argv lists that WOULD be run (for dry-run display)."""
        run_ts, run_py = _select_gates(touched_files)
        cmds: list[list[str]] = []
        if run_ts:
            cmds.append(["npx", "--no-install", "tsc"])
            cmds.append(["npx", "--no-install", "vitest", "run"])
        if run_py:
            cmds.append(["python", "-m", "pytest", "tests/", "-q"])
        return cmds

    def run(self, workspace: Path, touched_files: list[str]) -> ValidationReport:
        gates: list[GateResult] = []
        run_ts, run_py = _select_gates(touched_files)

        if run_ts:
            # Gate: TypeScript build (type-check + EMIT dist/). Emitting is required so
            # vitest tests that spawn the built CLI (node dist/cli.js) see the fix.
            gates.append(self._shell("tsc", ["npx", "--no-install", "tsc"], workspace, 180))
            # Gate: vitest (expensive) — run even if tsc fails, report overall not-ok
            gates.append(self._shell("vitest", ["npx", "--no-install", "vitest", "run"], workspace, 300))

        if run_py:
            # Gate: pytest. PYTHONPATH prepends the sandbox so its qdevbot shadows
            # any editable-installed copy — we test the sandbox's code, not the host's.
            env = dict(os.environ)
            env["PYTHONPATH"] = str(workspace) + os.pathsep + env.get("PYTHONPATH", "")
            gates.append(self._shell("pytest", ["python", "-m", "pytest", "tests/", "-q"],
                                     workspace, 600, env=env))

        if not gates:
            # No code touched — nothing to validate; treat as a pass.
            gates.append(GateResult(name="noop", ok=True, output="no code files changed"))

        return ValidationReport(gates=gates, ok=all(g.ok for g in gates))

    @staticmethod
    def _shell(name: str, argv: list[str], workspace: Path, timeout: int,
               env: Optional[dict] = None) -> GateResult:
        try:
            r = subprocess.run(
                argv, cwd=str(workspace), capture_output=True, text=True,
                timeout=timeout, env=env,
            )
            return GateResult(name=name, ok=r.returncode == 0, output=(r.stdout + r.stderr).strip())
        except subprocess.TimeoutExpired:
            return GateResult(name=name, ok=False, output=f"{name} timed out after {timeout}s")
        except FileNotFoundError:
            return GateResult(name=name, ok=False, output=f"{argv[0]} not found")


class FakeValidationRunner:
    """Test double: scripted report, records calls, shells nothing."""

    def __init__(self, report: Optional[ValidationReport] = None) -> None:
        self._report = report or ValidationReport(
            gates=[GateResult(name="tsc", ok=True, output=""), GateResult(name="vitest", ok=True, output="")],
            ok=True,
        )
        self.calls: list[dict] = []

    def plan(self, workspace: Path, touched_files: list[str]) -> list[list[str]]:
        return [["npx", "--no-install", "tsc", "--noEmit"], ["npx", "--no-install", "vitest", "run"]]

    def run(self, workspace: Path, touched_files: list[str]) -> ValidationReport:
        self.calls.append({"workspace": str(workspace), "touched_files": touched_files})
        return self._report
