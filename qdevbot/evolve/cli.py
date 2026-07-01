"""Command-line entrypoint for the evolver.

Subcommands:
  analyze    ingest a bench seed dir and write a local issue_draft.md
  list       list evolution runs
  show       print one run's summary + draft path
  issue      post (or dry-run) a drafted issue to GitHub
  reproduce  reproduce a GitHub issue in a sandbox
"""
from __future__ import annotations

import argparse
import json
import shlex
import sys
from pathlib import Path
from typing import Optional

from .store import EvolutionStore, DEFAULT_RUNS_ROOT, utcnow_iso
from .orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow
from .stages.ingest import find_latest_seed_dir
from .gateways.github import GhCliGitHubGateway, GitHubGateway
from .gateways.sandbox import Sandbox
from .gateways.coding_agent import CodexRunner, CodingAgentRunner, FakeCodingAgentRunner
from .stages.post import post_issue, AlreadyPostedError
from .stages.reproduce import reproduce_issue


def _make_github_gateway() -> GitHubGateway:
    """Seam for monkeypatching in tests — returns the real gh-CLI gateway."""
    return GhCliGitHubGateway()


def _make_coding_agent_runner(model: Optional[str] = None, agent_type: str = "codex") -> CodingAgentRunner:
    """Seam for monkeypatching in tests."""
    from .gateways.coding_agent import ClaudeCodeRunner
    if agent_type == "claude":
        return ClaudeCodeRunner()
    return CodexRunner()

DEFAULT_BENCH_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"


def cmd_analyze(args) -> int:
    if args.run_dir:
        seed_dir = Path(args.run_dir)
    else:
        bench_root = Path(args.bench_runs_root) if args.bench_runs_root else DEFAULT_BENCH_RUNS_ROOT
        try:
            seed_dir = find_latest_seed_dir(bench_root)
        except FileNotFoundError as e:
            print(str(e), file=sys.stderr)
            return 2
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref=str(seed_dir))
    ctx = EvolutionContext(run=run, store=store)
    result = run_workflow(ctx, bench_to_issue_workflow(seed_dir))
    draft = store.run_dir(result.run_id) / "issue_draft.md"
    if result.status == "error":
        err = next((s.error for s in result.stages if s.status == "error"), "unknown")
        print(f"run {result.run_id} failed: {err}", file=sys.stderr)
        return 1
    print(f"{result.run_id}: {result.status}")
    print(f"draft: {draft}")
    return 0


def cmd_list(args) -> int:
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    runs = store.list_runs()
    if not runs:
        print("(no evolution runs)")
        return 0
    for r in runs:
        print(f"{r.run_id}  {r.workflow}  {r.status}  {r.input_ref}")
    return 0


def cmd_show(args) -> int:
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    if not (store.run_dir(args.run_id) / "run.json").exists():
        print(f"run not found: {args.run_id}", file=sys.stderr)
        return 2
    run = store.load_run(args.run_id)
    print(f"run_id:   {run.run_id}")
    print(f"workflow: {run.workflow}")
    print(f"status:   {run.status}")
    print(f"input:    {run.input_ref}")
    print(f"stages:   {', '.join(f'{s.name}={s.status}' for s in run.stages)}")
    draft = store.run_dir(run.run_id) / "issue_draft.md"
    if draft.exists():
        print(f"draft:    {draft}")
        print()
        print(draft.read_text())
    return 0


def cmd_issue(args) -> int:
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    run_json = store.run_dir(args.run_id) / "run.json"
    if not run_json.exists():
        print(f"run not found: {args.run_id}", file=sys.stderr)
        return 2
    try:
        run = store.load_run(args.run_id)
    except Exception as e:
        print(f"error loading run {args.run_id}: {e}", file=sys.stderr)
        return 2

    dry_run = not args.post
    extra_labels = args.label if args.label else []

    if dry_run:
        # SAFETY: do not construct the gateway in the dry-run path at all.
        # We still call post_issue (dry_run=True) to compute title/labels;
        # it never touches a gateway, so pass None.
        try:
            result = post_issue(store, run, None, dry_run=True, extra_labels=extra_labels)
        except FileNotFoundError as e:
            print(f"error: {e}", file=sys.stderr)
            return 1
        # Build the gh command that WOULD be run, with --body-file - (stdin).
        argv = ["gh", "issue", "create", "--title", result.title, "--body-file", "-"]
        for lbl in result.labels:
            argv += ["--label", lbl]
        gh_cmd = shlex.join(argv)
        print("DRY RUN (use --post to file):")
        print(f"  Title:  {result.title}")
        print(f"  Labels: {', '.join(result.labels)}")
        print(f"  gh command: {gh_cmd}")
        draft_path = store.run_dir(run.run_id) / "issue_draft.md"
        body_lines = draft_path.read_text().splitlines()
        print("  Body preview (first 15 lines):")
        for line in body_lines[:15]:
            print(f"    {line}")
        return 0

    # --post path: construct the gateway only here.
    gateway = _make_github_gateway()
    try:
        result = post_issue(store, run, gateway, dry_run=False,
                            extra_labels=extra_labels, force=args.force)
    except FileNotFoundError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except AlreadyPostedError as e:
        print(f"run already posted at {e.url}; use --force to post again", file=sys.stderr)
        return 3
    except RuntimeError as e:
        print(f"error posting issue: {e}", file=sys.stderr)
        return 1

    print(result.issue_url)
    if result.record_error:
        print(f"warning: posted at {result.issue_url} but failed to record locally: "
              f"{result.record_error}", file=sys.stderr)
    return 0


def cmd_reproduce(args) -> int:
    from .schema import StageRecord
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref=args.issue)
    gateway = _make_github_gateway()
    sandbox = Sandbox()
    dry_run = not args.run_agent
    repo_root = Path(args.repo) if args.repo else Path(__file__).resolve().parents[2]
    commit = getattr(args, 'commit', None)
    keep_sandbox = getattr(args, 'keep_sandbox', False)

    # Fix 5: only construct runner when --run-agent is set
    runner = _make_coding_agent_runner(getattr(args, 'model', None)) if args.run_agent else None

    # Fix 4: load issue from JSON file if provided (skips gateway.view_issue)
    preloaded_issue = None
    if getattr(args, 'issue_json', None):
        with open(args.issue_json) as f:
            preloaded_issue = json.load(f)

    started_at = utcnow_iso()
    try:
        result = reproduce_issue(
            store, run, gateway, sandbox, runner,
            dry_run=dry_run, repo_root=repo_root, commit=commit,
            model=getattr(args, 'model', None),
            issue=preloaded_issue,
        )
    except Exception as e:
        # Fix 6: catch any error, record it, teardown partial sandbox, print message
        run.status = "error"
        run.stages.append(StageRecord(
            name="reproduce",
            status="error",
            started_at=started_at,
            finished_at=utcnow_iso(),
            error=str(e),
        ))
        store.checkpoint(run)
        if not keep_sandbox:
            try:
                dest = store.run_dir(run.run_id) / "sandbox"
                sandbox.teardown(dest, run_dir=store.run_dir(run.run_id))
            except Exception:
                pass
        print(f"error: {e}", file=sys.stderr)
        return 1

    if not dry_run and not keep_sandbox:
        dest = store.run_dir(run.run_id) / "sandbox"
        sandbox.teardown(dest, run_dir=store.run_dir(run.run_id))

    if dry_run:
        print("DRY RUN (use --run-agent to execute):")
        print(f"  classification: {result.classification}")
        # Read stage JSON that reproduce_issue already wrote
        stage_path = store.run_dir(run.run_id) / "stages" / "reproduce.json"
        stage_data = json.loads(stage_path.read_text())
        print("  sandbox commands:")
        for cmd in stage_data.get("sandbox_commands", []):
            print(f"    {cmd}")
        print("  reproduction prompt:")
        for line in stage_data.get("prompt", "").splitlines()[:20]:
            print(f"    {line}")
        return 0

    if result.status == "error":
        print(f"error: agent did not produce a clear verdict", file=sys.stderr)
        print(f"sandbox: {run.sandbox_path}")
        if result.transcript_path:
            print(f"transcript: {result.transcript_path}")
        return 1

    print(result.status)
    print(f"sandbox: {run.sandbox_path}")
    if result.transcript_path:
        print(f"transcript: {result.transcript_path}")
    return 0


def cmd_fix(args) -> int:
    from .schema import StageRecord
    from .gateways.validation import ValidationRunner
    from .stages.fix import fix_issue, build_fix_prompt, branch_name

    # Enforce flag dependencies
    if (args.validate or args.open_pr) and not args.run_agent:
        print("error: --validate and --open-pr require --run-agent", file=sys.stderr)
        return 2
    if args.open_pr and not args.validate:
        print("error: --open-pr requires --validate", file=sys.stderr)
        return 2

    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    run = store.create_run(workflow="issue_to_pr", input_kind="github_issue", input_ref=args.issue)
    gateway = _make_github_gateway()
    sandbox = Sandbox()
    dry_run = not args.run_agent
    repo_root = Path(args.repo) if args.repo else Path(__file__).resolve().parents[2]
    commit = getattr(args, 'commit', None)
    keep_sandbox = getattr(args, 'keep_sandbox', False)
    base = getattr(args, 'base', 'main')

    runner = _make_coding_agent_runner(getattr(args, 'model', None), getattr(args, 'agent', 'codex')) if args.run_agent else None
    validator = ValidationRunner() if (args.validate or dry_run) else None

    # Load issue from JSON file if provided
    preloaded_issue = None
    if getattr(args, 'issue_json', None):
        with open(args.issue_json) as f:
            preloaded_issue = json.load(f)

    if dry_run:
        # Need an issue for the plan — either preloaded or fetched
        if preloaded_issue is None:
            try:
                preloaded_issue = gateway.view_issue(args.issue)
            except Exception as e:
                print(f"error fetching issue: {e}", file=sys.stderr)
                return 1

        result = fix_issue(
            store, run, gateway, sandbox, runner, validator,
            dry_run=True, validate=args.validate, open_pr=args.open_pr,
            repo_root=repo_root, commit=commit, base=base, issue=preloaded_issue,
            model=getattr(args, 'model', None),
        )

        # Print dry-run plan
        print("DRY RUN (use --run-agent to execute):")
        print(f"  agent:      {getattr(args, 'agent', 'codex')}")
        print(f"  branch:     {result.branch}")
        print(f"  pr title:   fix: {preloaded_issue.get('title', '')} (#{preloaded_issue.get('number', '')})")
        print()
        print("  validation commands (if --validate):")
        if validator:
            for cmd in validator.plan(store.run_dir(run.run_id) / "sandbox", []):
                print(f"    {' '.join(cmd)}")
        print()
        stage_path = store.run_dir(run.run_id) / "stages" / "fix.json"
        stage_data = json.loads(stage_path.read_text())
        print("  fix prompt preview (first 10 lines):")
        for line in stage_data.get("prompt", "").splitlines()[:10]:
            print(f"    {line}")
        print()
        print("  PR body preview (first 10 lines):")
        for line in result.pr_body.splitlines()[:10]:
            print(f"    {line}")
        return 0

    # Non-dry-run
    started_at = utcnow_iso()
    try:
        result = fix_issue(
            store, run, gateway, sandbox, runner, validator,
            dry_run=False, validate=args.validate, open_pr=args.open_pr,
            repo_root=repo_root, commit=commit, base=base, issue=preloaded_issue,
            model=getattr(args, 'model', None),
        )
    except Exception as e:
        run.status = "error"
        run.stages.append(StageRecord(
            name="fix",
            status="error",
            started_at=started_at,
            finished_at=utcnow_iso(),
            error=str(e),
        ))
        store.checkpoint(run)
        if not keep_sandbox:
            try:
                dest = store.run_dir(run.run_id) / "sandbox"
                sandbox.teardown(dest, run_dir=store.run_dir(run.run_id))
            except Exception:
                pass
        print(f"error: {e}", file=sys.stderr)
        return 1

    if not dry_run and not keep_sandbox:
        dest = store.run_dir(run.run_id) / "sandbox"
        sandbox.teardown(dest, run_dir=store.run_dir(run.run_id))

    print(result.status)
    if result.branch:
        print(f"branch: {result.branch}")
    if result.pr_url:
        print(f"pr: {result.pr_url}")
    transcript_dir = store.run_dir(run.run_id) / "transcripts"
    if transcript_dir.exists():
        for f in transcript_dir.iterdir():
            print(f"transcript: {f}")
    return 0


def cmd_dashboard(args) -> int:
    """Launch the Textual TUI dashboard (requires textual extra)."""
    try:
        from .tui.app import run_dashboard
    except ModuleNotFoundError as e:
        # Only swallow the missing-textual case; re-raise anything else so a
        # real bug in tui.app is not hidden behind the install hint.
        if e.name == "textual" or (e.name or "").startswith("textual"):
            print(
                "textual not installed — run: pip install 'qdevbot[tui]'",
                file=sys.stderr,
            )
            return 2
        raise
    run_dashboard(args.out_root)
    return 0


def cmd_triage_run(args) -> int:
    """Enumerate low-scoring tasks from a bench run and prep per-task triage evidence.

    The agent then applies the `triage-bench-failure` skill to each pending run
    (one-by-one) and records the verdict via `triage-record`. This command never
    classifies or posts.
    """
    bench_root = Path(args.bench_runs_root) if args.bench_runs_root else DEFAULT_BENCH_RUNS_ROOT
    bench_run_dir = bench_root / args.bench_run_id
    if not (bench_run_dir / "manifest.json").exists():
        print(f"bench run not found: {bench_run_dir / 'manifest.json'}", file=sys.stderr)
        return 2
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    from .triage import prepare_triage_runs, select_low_scorers
    means = {ls.task_id: ls.mean for ls in select_low_scorers(bench_run_dir, args.threshold)}
    runs = prepare_triage_runs(bench_run_dir, store, threshold=args.threshold)
    print(f"[triage] {len(runs)} low-scorer(s) below {args.threshold} in {args.bench_run_id}:")
    for r in runs:
        print(f"  {r.note:18s}  mean={means.get(r.note)}  evo_run={r.run_id}  ({r.status})")
    if runs:
        print("Next per task: apply the `triage-bench-failure` skill, then "
              "`triage-record --run-id <id> --category cat-N ...`; for cat-1/cat-3 "
              "follow with `issue --run-id <id> --post`.")
    return 0


def cmd_triage_record(args) -> int:
    """Record the agent's triage verdict (category + drafted body) onto a triage run.

    cat-1/cat-3 leave the run `issue_drafted` (postable via `issue --post`);
    cat-2 routes upstream (terminal in-module — the agent files it on qdevbench).
    """
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    try:
        run = store.load_run(args.run_id)
    except Exception as e:
        print(f"error loading run {args.run_id}: {e}", file=sys.stderr)
        return 2
    body = sys.stdin.read() if args.body_file == "-" else Path(args.body_file).read_text()
    from .triage import record_triage
    try:
        record_triage(store, run, category=args.category, title=args.title, body=body)
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 1
    print(f"{run.run_id}: recorded {args.category} → {run.status}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="qdevbot-evolve", description="qdevBot self-evolving module")
    sub = p.add_subparsers(dest="cmd", required=True)

    pa = sub.add_parser("analyze", help="bench seed dir → local issue draft")
    g = pa.add_mutually_exclusive_group(required=True)
    g.add_argument("--run-dir", help="absolute path to a bench seed-N dir")
    g.add_argument("--latest", action="store_true", help="use the most recent bench run")
    pa.add_argument("--bench-runs-root", dest="bench_runs_root",
                    help=f"bench runs root for --latest (default: {DEFAULT_BENCH_RUNS_ROOT})")
    pa.add_argument("--out-root", dest="out_root",
                    help=f"evolution runs root (default: {DEFAULT_RUNS_ROOT})")
    pa.set_defaults(func=cmd_analyze)

    pl = sub.add_parser("list", help="list evolution runs")
    pl.add_argument("--out-root", dest="out_root")
    pl.set_defaults(func=cmd_list)

    ps = sub.add_parser("show", help="show one evolution run")
    ps.add_argument("run_id")
    ps.add_argument("--out-root", dest="out_root")
    ps.set_defaults(func=cmd_show)

    pi = sub.add_parser("issue", help="post (or dry-run) a drafted issue to GitHub")
    pi.add_argument("--run-id", dest="run_id", required=True,
                    help="run_id of a drafted evolution run")
    pi.add_argument("--out-root", dest="out_root",
                    help=f"evolution runs root (default: {DEFAULT_RUNS_ROOT})")
    pi.add_argument("--post", action="store_true",
                    help="actually post to GitHub (default: dry-run only)")
    pi.add_argument("--force", action="store_true",
                    help="post even if this run was already posted (re-post)")
    pi.add_argument("--label", action="append", metavar="LABEL",
                    help="extra label to add (repeatable)")
    pi.set_defaults(func=cmd_issue)

    pr = sub.add_parser("reproduce", help="reproduce a GitHub issue in a sandbox")
    pr.add_argument("--issue", required=True, help="GitHub issue number or ref")
    pr.add_argument("--repo", help="local repo root to clone (default: qdevBot repo)")
    pr.add_argument("--commit", help="specific commit to checkout in sandbox")
    pr.add_argument("--out-root", dest="out_root",
                    help=f"evolution runs root (default: {DEFAULT_RUNS_ROOT})")
    pr.add_argument("--run-agent", dest="run_agent", action="store_true",
                    help="actually run the coding agent (default: dry-run)")
    pr.add_argument("--model", help="model for coding agent")
    pr.add_argument("--keep-sandbox", dest="keep_sandbox", action="store_true",
                    help="keep sandbox dir after run")
    pr.add_argument("--issue-json", dest="issue_json",
                    help="path to a JSON file with issue fields (skips the gh issue view call)")
    pr.set_defaults(func=cmd_reproduce)

    pf = sub.add_parser("fix", help="fix a GitHub issue in a sandbox (Workflow A second half)")
    pf.add_argument("--issue", required=True, help="GitHub issue number or ref")
    pf.add_argument("--repo", help="local repo root to clone (default: qdevBot repo)")
    pf.add_argument("--commit", help="specific commit to checkout in sandbox")
    pf.add_argument("--base", default="main", help="base branch for PR (default: main)")
    pf.add_argument("--out-root", dest="out_root",
                    help=f"evolution runs root (default: {DEFAULT_RUNS_ROOT})")
    pf.add_argument("--run-agent", dest="run_agent", action="store_true",
                    help="actually run the coding agent (default: dry-run)")
    pf.add_argument("--validate", action="store_true",
                    help="run validation gates after agent (requires --run-agent)")
    pf.add_argument("--open-pr", dest="open_pr", action="store_true",
                    help="push branch and open PR (requires --run-agent)")
    pf.add_argument("--keep-sandbox", dest="keep_sandbox", action="store_true",
                    help="keep sandbox dir after run")
    pf.add_argument("--agent", default="codex", choices=["codex", "claude"],
                    help="which coding agent to use (default: codex)")
    pf.add_argument("--model", help="model for coding agent")
    pf.add_argument("--issue-json", dest="issue_json",
                    help="path to JSON file with issue fields (skips the gh issue view call)")
    pf.set_defaults(func=cmd_fix)

    pd = sub.add_parser("dashboard", help="launch read-only Textual TUI dashboard (requires [tui] extra)")
    pd.add_argument("--out-root", dest="out_root",
                    help=f"evolution runs root (default: {DEFAULT_RUNS_ROOT})")
    pd.set_defaults(func=cmd_dashboard)

    pt = sub.add_parser("triage-run",
                        help="enumerate low-scoring tasks from a bench run + prep triage evidence")
    pt.add_argument("--bench-run-id", dest="bench_run_id", required=True,
                    help="bench run id to enumerate low-scorers from")
    pt.add_argument("--bench-runs-root", dest="bench_runs_root",
                    help=f"bench runs root (default: {DEFAULT_BENCH_RUNS_ROOT})")
    pt.add_argument("--threshold", type=float, default=3.0,
                    help="per-task mean grade below which a task is a low-scorer (default 3.0)")
    pt.add_argument("--out-root", dest="out_root",
                    help=f"evolution runs root (default: {DEFAULT_RUNS_ROOT})")
    pt.set_defaults(func=cmd_triage_run)

    ptr = sub.add_parser("triage-record",
                         help="record a triage verdict (category + drafted body) onto a triage run")
    ptr.add_argument("--run-id", dest="run_id", required=True,
                     help="evolution run_id of a triage_pending run")
    ptr.add_argument("--category", required=True, choices=["cat-1", "cat-2", "cat-3"],
                     help="cat-1 harness-evolve | cat-2 config-faulty | cat-3 harness-weakness")
    ptr.add_argument("--title", required=True, help="issue title")
    ptr.add_argument("--body-file", dest="body_file", required=True,
                     help="path to the drafted body, or '-' for stdin")
    ptr.add_argument("--out-root", dest="out_root",
                     help=f"evolution runs root (default: {DEFAULT_RUNS_ROOT})")
    ptr.set_defaults(func=cmd_triage_record)

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
