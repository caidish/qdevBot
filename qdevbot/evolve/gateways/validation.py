"""Validation gateway: run tsc + vitest gates against a workspace."""
from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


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
        return [
            ["npx", "--no-install", "tsc", "--noEmit"],
            ["npx", "--no-install", "vitest", "run"],
        ]

    def run(self, workspace: Path, touched_files: list[str]) -> ValidationReport:
        gates: list[GateResult] = []

        # Gate 1: TypeScript compile (cheap)
        tsc_argv = ["npx", "--no-install", "tsc", "--noEmit"]
        try:
            r = subprocess.run(
                tsc_argv, cwd=str(workspace),
                capture_output=True, text=True, timeout=120,
            )
            tsc_ok = r.returncode == 0
            tsc_out = (r.stdout + r.stderr).strip()
        except subprocess.TimeoutExpired:
            tsc_ok = False
            tsc_out = "tsc timed out after 120s"
        except FileNotFoundError:
            tsc_ok = False
            tsc_out = "npx not found"
        gates.append(GateResult(name="tsc", ok=tsc_ok, output=tsc_out))

        # Gate 2: vitest (expensive) — run even if tsc fails, but report overall not-ok
        vitest_argv = ["npx", "--no-install", "vitest", "run"]
        try:
            r = subprocess.run(
                vitest_argv, cwd=str(workspace),
                capture_output=True, text=True, timeout=300,
            )
            vitest_ok = r.returncode == 0
            vitest_out = (r.stdout + r.stderr).strip()
        except subprocess.TimeoutExpired:
            vitest_ok = False
            vitest_out = "vitest timed out after 300s"
        except FileNotFoundError:
            vitest_ok = False
            vitest_out = "npx not found"
        gates.append(GateResult(name="vitest", ok=vitest_ok, output=vitest_out))

        return ValidationReport(gates=gates, ok=all(g.ok for g in gates))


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
