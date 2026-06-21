"""Sandbox gateway: clone a repo into an isolated directory for safe experimentation."""
from __future__ import annotations

import os
import shlex
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


# Gitignored build artifacts the validation gates need but `git clone` won't copy.
# Symlinked from the source repo so `npx --no-install tsc/vitest` resolves in the sandbox.
LINK_PATHS = ("node_modules",)


@dataclass
class SandboxInfo:
    path: str
    repo_root: str
    commit: Optional[str]


class Sandbox:
    def create(self, repo_root: Path, dest: Path, commit: Optional[str] = None,
               link_paths: tuple[str, ...] = LINK_PATHS) -> SandboxInfo:
        """Clone repo_root into dest using git clone --local --no-hardlinks. Optionally checkout commit.

        Gitignored build deps (node_modules) are symlinked from repo_root so the
        TypeScript validation gates can run without a fresh `npm ci`.
        """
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
        for name in link_paths:
            src = Path(repo_root) / name
            link = Path(dest) / name
            if src.exists() and not link.exists():
                try:
                    os.symlink(src.resolve(), link)
                except OSError:
                    pass  # best-effort: validation will surface a missing-deps failure
        # Keep sandbox-only noise out of `git add -A`: the symlinked deps (a symlink
        # file isn't matched by a `node_modules/` dir pattern) and agent transcripts.
        try:
            exclude = Path(dest) / ".git" / "info" / "exclude"
            if exclude.parent.is_dir():
                noise = list(link_paths) + [".codex-transcript.txt", ".claude-transcript.txt"]
                with exclude.open("a") as f:
                    f.write("\n# added by qdevbot.evolve sandbox\n" + "\n".join(noise) + "\n")
        except OSError:
            pass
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
