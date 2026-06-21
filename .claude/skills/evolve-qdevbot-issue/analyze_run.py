#!/usr/bin/env python3
"""Analyze a qdevbot bench run and emit a structured failure report.

Thin shim over `qdevbot.evolve`: ingestion, analysis, and rendering live in the
module (`qdevbot/evolve/`). This script keeps the gh-posting + codex-review CLI.

Usage:
    python analyze_run.py --latest
    python analyze_run.py --run-dir <seed-dir> --format md
    python analyze_run.py --latest --post --yes
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Optional

# Make `qdevbot` importable when run as a standalone script from any cwd.
_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from qdevbot.evolve.stages.ingest import ingest_bench_run, find_latest_seed_dir
from qdevbot.evolve.stages.analyze import analyze
from qdevbot.evolve.stages.rank import rank_failures
from qdevbot.evolve.stages.draft import render_issue_draft, default_title

DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"


def create_issue(title: str, body: str, label: str = "evolving") -> str:
    # Re-redact at the posting boundary and pass the body via stdin (--body-file -)
    # so it never appears in the process argv. Mirrors qdevbot.evolve's GitHubGateway.
    from qdevbot.evolve.safety import env_secret_values, redact_secrets
    extra = env_secret_values()
    safe_title = redact_secrets(title, extra)
    safe_body = redact_secrets(body, extra)
    proc = subprocess.run(
        ["gh", "issue", "create", "--label", label, "--title", safe_title, "--body-file", "-"],
        input=safe_body, capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"gh issue create failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc.stdout.strip()


def review_with_codex(body: str, *, model: str = "gpt-5.5",
                      reasoning: str = "high", timeout_sec: int = 1200) -> tuple[str, bool]:
    prompt_path = Path(__file__).resolve().parent / "review_prompt.md"
    if not prompt_path.exists():
        raise FileNotFoundError(f"review prompt missing at {prompt_path}")
    full_prompt = prompt_path.read_text() + "\n\n" + body
    cmd = ["codex", "exec", "--skip-git-repo-check", "-m", model,
           "--config", f"model_reasoning_effort={reasoning}", "--sandbox", "read-only", "-"]
    proc = subprocess.run(cmd, input=full_prompt, capture_output=True,
                          text=True, timeout=timeout_sec, check=False)
    review = proc.stdout.strip()
    if proc.returncode != 0:
        review = (review + f"\n\n[codex exited {proc.returncode}; stderr: "
                  + proc.stderr.strip()[-500:] + "]")
    m = re.search(r"=== VERDICT ===\s*\n\s*(PASS|FAIL)", review)
    return review, bool(m and m.group(1) == "PASS")


def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--run-dir", help="absolute path to a seed-N dir")
    g.add_argument("--latest", action="store_true",
                   help=f"use the most recent run under {DEFAULT_RUNS_ROOT}")
    p.add_argument("--runs-root", default=str(DEFAULT_RUNS_ROOT),
                   help=f"override runs root (default: {DEFAULT_RUNS_ROOT})")
    p.add_argument("--format", choices=["json", "md"], default="json")
    p.add_argument("--post", action="store_true",
                   help="create a GitHub issue with the rendered body")
    p.add_argument("--yes", action="store_true",
                   help="skip the interactive confirmation when --post is set")
    p.add_argument("--title", help="issue title (default: auto-derived from run)")
    p.add_argument("--label", default="evolving", help="issue label (default: evolving)")
    p.add_argument("--review", action="store_true",
                   help="run the codex self-review on the body before posting; "
                        "gates --post on PASS unless --yes is set")
    p.add_argument("--review-model", default="gpt-5.5",
                   help="model for --review (default: gpt-5.5)")
    p.add_argument("--review-effort", default="high",
                   choices=["xhigh", "high", "medium"],
                   help="reasoning effort for --review. high (default) takes ~5–8 min "
                        "with multi-file verification; xhigh routinely times out at "
                        "20 min on this prompt size; medium is fast but shallower.")
    args = p.parse_args(argv)

    try:
        seed_dir = Path(args.run_dir) if args.run_dir else find_latest_seed_dir(Path(args.runs_root))
        bundle = ingest_bench_run(seed_dir)
    except FileNotFoundError as e:
        sys.stderr.write(f"error: {e}\n")
        return 1
    analyze_out = analyze(bundle)
    rank_out = rank_failures(bundle)
    draft = render_issue_draft(bundle, analyze_out, rank_out)
    body = draft.body
    title = args.title or default_title(bundle)

    review_text: Optional[str] = None
    review_passed: Optional[bool] = None
    if args.review:
        sys.stderr.write(f"\n[review] running codex {args.review_model} ({args.review_effort})...\n")
        sys.stderr.flush()
        try:
            review_text, review_passed = review_with_codex(
                body, model=args.review_model, reasoning=args.review_effort)
        except FileNotFoundError as e:
            sys.stderr.write(f"[review] {e}\n")
            return 2
        except subprocess.TimeoutExpired:
            sys.stderr.write("[review] codex timed out (20 min)\n")
            return 2

    if args.format == "json":
        out = {
            "run": bundle.to_legacy_run_dict(),
            "tool_distribution": analyze_out.tool_distribution,
            "milestones": analyze_out.milestones,
            "patterns": analyze_out.patterns,
            "title": title,
            "body": body,
        }
        if args.review:
            out["review"] = {"text": review_text, "passed": review_passed}
        print(json.dumps(out, indent=2, default=str))
    else:
        sys.stdout.write(body)

    if args.review:
        sys.stderr.write("\n=== codex review ===\n" + (review_text or "") + "\n")
        sys.stderr.flush()

    if args.post:
        if args.review and not review_passed and not args.yes:
            sys.stderr.write("\n[post] review not PASS; refusing. Use --yes to override.\n")
            return 1
        if not args.yes:
            sys.stderr.write(f"\nAbout to create issue: {title!r} with label {args.label!r}.\n"
                             "Continue? [y/N] ")
            sys.stderr.flush()
            if sys.stdin.readline().strip().lower() not in {"y", "yes"}:
                sys.stderr.write("Aborted.\n")
                return 1
        url = create_issue(title, body, label=args.label)
        sys.stderr.write(f"\nCreated: {url}\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
