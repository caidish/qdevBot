"""Command-line entrypoint for the evolver.

Subcommands:
  analyze   ingest a bench seed dir and write a local issue_draft.md
  list      list evolution runs
  show      print one run's summary + draft path
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .store import EvolutionStore, DEFAULT_RUNS_ROOT
from .orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow
from .stages.ingest import find_latest_seed_dir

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

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
