"""Sandbox gateway: clone a repo into an isolated directory for safe experimentation."""
from __future__ import annotations

import shlex
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


@dataclass
class SandboxInfo:
    path: str
    repo_root: str
    commit: Optional[str]


class Sandbox:
    def create(self, repo_root: Path, dest: Path, commit: Optional[str] = None) -> SandboxInfo:
        """Clone repo_root into dest using git clone --local --no-hardlinks. Optionally checkout commit."""
        try:
            subprocess.run(
                ["git", "clone", "--local", "--no-hardlinks", str(repo_root), str(dest)],
                check=True, capture_output=True, timeout=120,
            )
            if commit:
                subprocess.run(
                    ["git", "-C", str(dest), "checkout", commit],
                    check=True, capture_output=True, timeout=60,
                )
        except subprocess.CalledProcessError as e:
            stderr = e.stderr.decode() if isinstance(e.stderr, bytes) else (e.stderr or "")
            raise RuntimeError(f"git command failed: {stderr.strip()}") from e
        except subprocess.TimeoutExpired as e:
            raise RuntimeError(f"git command timed out") from e
        return SandboxInfo(
            path=str(dest),
            repo_root=str(repo_root),
            commit=commit,
        )

    def plan(self, repo_root: Path, dest: Path, commit: Optional[str] = None) -> list[str]:
        """Return the git commands that WOULD run, without executing."""
        cmds = [
            shlex.join(["git", "clone", "--local", "--no-hardlinks", str(repo_root), str(dest)]),
        ]
        if commit:
            cmds.append(shlex.join(["git", "-C", str(dest), "checkout", commit]))
        return cmds

    def teardown(self, sandbox_path: Path, *, run_dir: Path, keep: bool = False) -> None:
        """Remove sandbox only if it is inside run_dir. Refuse to delete anything outside."""
        if keep:
            return
        sandbox_path = Path(sandbox_path)
        run_dir = Path(run_dir)
        sp = sandbox_path.resolve()
        rd = run_dir.resolve()
        if not sp.is_relative_to(rd):
            raise ValueError(f"refusing to teardown path outside run_dir: {sandbox_path}")
        shutil.rmtree(sp, ignore_errors=True)
