"""Command-line entrypoints for the benchmark harness.

Subcommands:
  list        list available tasks for a tier
  run         run a batch (sequential or parallel)
  grade       grade a completed run
  report      print a markdown summary of a run
  init        write default ~/.qdevbot/bench.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .manifest import Manifest
from .runner import run_batch
from .grader import grade_run

# Default <task-root> = <repo-root>/benchmark/. Repo root is three parents
# above this file: qdevbot/bench/cli.py → qdevbot/bench/ → qdevbot/ → REPO.
REPO_ROOT = Path(__file__).resolve().parent.parent.parent
DEFAULT_TASK_ROOT = REPO_ROOT / "benchmark"
DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"
DEFAULT_BENCH_JSON = Path.home() / ".qdevbot" / "bench.json"
# Default LLM judge for grading: deepseek v4 pro via OpenRouter (auth from OR_API_KEY).
DEFAULT_JUDGE_MODEL = "openrouter/deepseek/deepseek-v4-pro"
# Default judge label for the sandboxed agentic (codex) grader backend.
DEFAULT_CODEX_JUDGE = "codex/gpt-5.5-high"


def _resolve_grader(args, defaults, judge_model):
    """Resolve the grader backend ("llm" | "codex") and coerce the judge label.

    With --grader codex, a non-codex judge label (e.g. the deepseek default) is
    meaningless, so fall back to the codex default unless the user passed an
    explicit codex/* label.
    """
    grader = _resolve(args, defaults, "grader", "QDEVBOT_GRADER", "llm")
    if grader == "codex" and not str(judge_model).startswith("codex/"):
        judge_model = DEFAULT_CODEX_JUDGE
    return grader, judge_model


def _load_defaults() -> dict:
    if DEFAULT_BENCH_JSON.exists():
        try:
            return json.loads(DEFAULT_BENCH_JSON.read_text())
        except json.JSONDecodeError:
            return {}
    return {}


def _resolve(args, defaults: dict, key: str, env_key: str | None, fallback):
    """CLI flag > bench.json > env var > hardcoded fallback."""
    val = getattr(args, key, None)
    if val is not None:
        return val
    if key in defaults:
        return defaults[key]
    if env_key and os.getenv(env_key):
        return os.getenv(env_key)
    return fallback


def _resolve_task_root(args, defaults) -> Path:
    return Path(_resolve(args, defaults, "task_root", "QDEVBOT_TASK_ROOT", DEFAULT_TASK_ROOT))


def _list_tasks(tier_dir: Path) -> list[str]:
    if not tier_dir.exists():
        return []
    out = []
    for d in sorted(tier_dir.iterdir()):
        if d.is_dir() and d.name.startswith("QDB_"):
            if (d / ".data" / "task.json").exists():
                out.append(d.name)
    return out


def cmd_list(args, defaults) -> int:
    task_root = _resolve_task_root(args, defaults)
    tier_dir = task_root / args.tier
    tasks = _list_tasks(tier_dir)
    if not tasks:
        print(f"No tasks found in {tier_dir}", file=sys.stderr)
        return 2
    for t in tasks:
        print(t)
    return 0


def _select_tasks(args, defaults) -> list[str]:
    task_root = _resolve_task_root(args, defaults)
    available = _list_tasks(task_root / args.tier)
    if args.tasks_file:
        ids = [l.strip() for l in Path(args.tasks_file).read_text().splitlines() if l.strip()]
    elif args.tasks:
        ids = [t.strip() for t in args.tasks.split(",") if t.strip()]
    else:
        ids = available
    if args.limit:
        ids = ids[: args.limit]
    missing = [t for t in ids if t not in available]
    if missing:
        print(f"Unknown tasks for tier {args.tier}: {missing}", file=sys.stderr)
        sys.exit(2)
    return ids


def cmd_run(args, defaults) -> int:
    task_root = _resolve_task_root(args, defaults)
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    parallel = int(_resolve(args, defaults, "parallel", None, 1))
    timeout_sec = int(_resolve(args, defaults, "timeout_sec", None, 900))
    seeds = int(_resolve(args, defaults, "seeds", None, 3))
    model = _resolve(args, defaults, "model", "QDEVBOT_MODEL", "default")
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", DEFAULT_JUDGE_MODEL)
    note = getattr(args, "note", None)   # per-invocation only; bench.json keys are ignored

    task_ids = _select_tasks(args, defaults)
    print(f"[bench] running {len(task_ids)} tasks × {seeds} seeds (tier={args.tier}, parallel={parallel})")

    manifest = run_batch(
        task_ids=task_ids,
        tier=args.tier,
        task_root=task_root,
        runs_root=runs_root,
        model=model,
        parallel=parallel,
        timeout_sec=timeout_sec,
        seeds=seeds,
        note=note,
        run_id=args.resume,
        resume=bool(args.resume),
    )
    print(f"[bench] run_id={manifest.run_id}")
    s = manifest.to_dict()["summary"]
    print(f"[bench] summary: total={s['total']} smoke_pass={s['smoke_pass']} "
          f"smoke_fail={s['smoke_fail']} error={s['error']} timeout={s['timeout']}")

    if args.grade:
        grader, judge_model = _resolve_grader(args, defaults, judge_model)
        samples = int(_resolve(args, defaults, "grader_samples", "QDEVBOT_GRADER_SAMPLES", 1))
        print(f"[bench] grading… (backend={grader}, judge={judge_model}, samples={samples})")
        grade_run(run_dir=runs_root / manifest.run_id, judge_model=judge_model,
                  grader_backend=grader, grader_samples=samples)

    return 0


def cmd_grade(args, defaults) -> int:
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", DEFAULT_JUDGE_MODEL)
    grader, judge_model = _resolve_grader(args, defaults, judge_model)
    samples = int(_resolve(args, defaults, "grader_samples", "QDEVBOT_GRADER_SAMPLES", 1))
    only = [args.task] if args.task else None
    print(f"[bench] grading… (backend={grader}, judge={judge_model}, samples={samples})")
    m = grade_run(run_dir=runs_root / args.run_id, judge_model=judge_model, only=only,
                  grader_backend=grader, grader_samples=samples)
    n_ok = sum(1 for t in m.tasks if t.grade and t.grade.get("status") == "ok")
    print(f"[bench] graded {n_ok}/{len(m.tasks)} successfully")
    return 0


def cmd_variance(args, defaults) -> int:
    """Grade a completed run R times per seed and mark high-variance (brittle) rubrics."""
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", DEFAULT_JUDGE_MODEL)
    grader, judge_model = _resolve_grader(args, defaults, judge_model)
    repeats = int(_resolve(args, defaults, "repeats", None, 3))
    only = [args.task] if args.task else None
    from .variance import regrade_run, progressive_mark, render_marking_md, select_flagged

    if getattr(args, "progressive", False):
        print(f"[variance] progressive marking of completed tasks in {args.run_id} "
              f"x{repeats} (backend={grader}, judge={judge_model})")
        new_rows, rows = progressive_mark(run_dir=runs_root / args.run_id, judge_model=judge_model,
                                          repeats=repeats, grader_backend=grader)
        flagged = select_flagged(rows)
        print(f"[variance] +{len(new_rows)} newly marked; {len(rows)} total, "
              f"{len(flagged)} flagged brittle. Report: variance_report_progressive.md")
        for r in new_rows:
            print(f"  +{r['severity']:9} {r['task_id']}  within-seed={r['max_within_seed_range']} "
                  f"overall={r['overall_range']} scores={r['seed_scores']}")
        return 0

    print(f"[variance] regrading {args.run_id} x{repeats} per seed "
          f"(backend={grader}, judge={judge_model})")
    rows = regrade_run(run_dir=runs_root / args.run_id, judge_model=judge_model,
                       repeats=repeats, grader_backend=grader, only=only)
    md = render_marking_md(rows, run_id=args.run_id, judge_model=judge_model, repeats=repeats)
    (runs_root / args.run_id / "variance_report.md").write_text(md)
    flagged = select_flagged(rows)
    print(f"[variance] flagged {len(flagged)}/{len(rows)} tasks as brittle:")
    for r in flagged:
        print(f"  {r['severity']:9} {r['task_id']}  within-seed range={r['max_within_seed_range']:.0f} "
              f"overall range={r['overall_range']:.0f}  scores={r['seed_scores']}")
    print(f"[variance] wrote variance_report.json + .md under {runs_root / args.run_id}")
    return 0


def cmd_report(args, defaults) -> int:
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    manifest = Manifest.read(runs_root / args.run_id / "manifest.json")
    print(f"# Run {manifest.run_id}\n")
    print(f"- tier: `{manifest.tier}`")
    print(f"- model: `{manifest.model}`")
    print(f"- parallel: {manifest.parallel}")
    print(f"- started: {manifest.started_at}")
    print(f"- finished: {manifest.finished_at}\n")
    if getattr(args, "cross_harness", False):
        from .cross_harness import read_cache
        xh = read_cache(runs_root / args.run_id)
        if not xh:
            print("(no cached cross_harness.json — re-run checkpoint with --cross-harness)\n")
        header = "| task | status | reward | grade | xharness median (n) | duration |"
        sep = "|---|---|---|---|---|---|"
    else:
        xh = None
        header = "| task | status | reward | grade | duration |"
        sep = "|---|---|---|---|---|"
    print(header)
    print(sep)
    for t in manifest.tasks:
        g = "—"
        if t.grade and t.grade.get("status") == "ok":
            g = f"{t.grade['total_score']:.1f}/{t.grade['max_score']:.1f}"
        elif t.grade and t.grade.get("status") in ("error", "skipped"):
            g = t.grade["status"]
        if xh is not None:
            xh_row = xh.get(t.task_id)
            xh_str = f"{xh_row['median']:.2f} (n={xh_row['n']})" if xh_row else "—"
            print(f"| {t.task_id} | {t.status} | {t.reward} | {g} | {xh_str} | {t.duration_seconds:.0f}s |")
        else:
            print(f"| {t.task_id} | {t.status} | {t.reward} | {g} | {t.duration_seconds:.0f}s |")
    return 0


def cmd_compare(args, defaults) -> int:
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    from .compare import compare_runs, render_markdown
    a = runs_root / args.run_a
    b = runs_root / args.run_b
    if not (a / "manifest.json").exists():
        print(f"manifest not found: {a / 'manifest.json'}", file=sys.stderr)
        return 2
    if not (b / "manifest.json").exists():
        print(f"manifest not found: {b / 'manifest.json'}", file=sys.stderr)
        return 2
    md = render_markdown(compare_runs(a, b))
    sys.stdout.write(md)
    return 0


def cmd_checkpoint(args, defaults) -> int:
    """Run all in-repo silver tasks × N seeds, grade, and compare to baseline."""
    from .baseline import find_baseline_run
    from .compare import compare_runs, render_markdown

    task_root = _resolve_task_root(args, defaults)
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    parallel = int(_resolve(args, defaults, "parallel", None, 1))
    timeout_sec = int(_resolve(args, defaults, "timeout_sec", None, 900))
    seeds = int(_resolve(args, defaults, "seeds", None, 3))
    model = _resolve(args, defaults, "model", "QDEVBOT_MODEL", "default")
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", DEFAULT_JUDGE_MODEL)
    note = getattr(args, "note", None)

    tier = "silver"
    task_ids = _list_tasks(task_root / tier)
    if not task_ids:
        print(f"No tasks found in {task_root / tier}", file=sys.stderr)
        return 2

    # Pre-flight: every task's required CSV must be present locally.
    from .fetcher import check_all
    qdevbench_root = Path(_resolve(args, defaults, "qdevbench_root", "QDEVBENCH_ROOT",
                                   Path.home() / "Documents" / "GitHub" / "qdevbench"))
    pf = check_all(qdevbench_root=qdevbench_root, repo_root=REPO_ROOT)
    if pf.fetched:
        print(f"[checkpoint] {len(pf.fetched)} tasks have missing data files. Run:")
        print(f"  qdevbot-bench fetch-data --qdevbench-root {qdevbench_root}")
        print("Aborting.")
        return 2

    print(f"[checkpoint] {len(task_ids)} tasks × {seeds} seeds (tier={tier}, parallel={parallel})")

    manifest = run_batch(
        task_ids=task_ids,
        tier=tier,
        task_root=task_root,
        runs_root=runs_root,
        model=model,
        parallel=parallel,
        timeout_sec=timeout_sec,
        seeds=seeds,
        note=note,
    )
    print(f"[checkpoint] run_id={manifest.run_id}")

    grader, judge_model = _resolve_grader(args, defaults, judge_model)
    samples = int(_resolve(args, defaults, "grader_samples", "QDEVBOT_GRADER_SAMPLES", 1))
    print(f"[checkpoint] grading… (backend={grader}, judge={judge_model}, samples={samples})")
    grade_run(run_dir=runs_root / manifest.run_id, judge_model=judge_model,
              grader_backend=grader, grader_samples=samples)

    if args.no_compare:
        return 0

    baseline_id = args.baseline or find_baseline_run(runs_root, set(task_ids))
    if baseline_id is None:
        print("\n[checkpoint] no baseline found — this run becomes the baseline.")
        if args.cross_harness:
            from .cross_harness import load_reference_grades, write_cache
            grades = load_reference_grades(qdevbench_root=qdevbench_root)
            if grades:
                write_cache(run_dir=runs_root / manifest.run_id,
                            qdevbench_root=qdevbench_root, grades=grades)
                print(f"[checkpoint] cached cross-harness grades for {len(grades)} tasks")
        return 0

    xh = None
    if args.cross_harness:
        from .cross_harness import load_reference_grades, write_cache
        xh = load_reference_grades(qdevbench_root=qdevbench_root)
        if xh:
            write_cache(run_dir=runs_root / manifest.run_id,
                        qdevbench_root=qdevbench_root, grades=xh)

    md = render_markdown(compare_runs(runs_root / baseline_id, runs_root / manifest.run_id),
                         cross_harness=xh)
    sys.stdout.write("\n" + md)
    (runs_root / manifest.run_id / "comparison.md").write_text(md)
    return 0


def cmd_init(args, defaults) -> int:
    DEFAULT_BENCH_JSON.parent.mkdir(parents=True, exist_ok=True)
    if DEFAULT_BENCH_JSON.exists():
        print(f"{DEFAULT_BENCH_JSON} exists; not overwriting")
        return 0
    DEFAULT_BENCH_JSON.write_text(json.dumps({
        "task_root": str(DEFAULT_TASK_ROOT),
        "runs_root": str(DEFAULT_RUNS_ROOT),
        "judge_model": DEFAULT_JUDGE_MODEL,
        "parallel": 1,
        "timeout_sec": 900,
        "seeds": 3,
    }, indent=2))
    print(f"wrote {DEFAULT_BENCH_JSON}")
    return 0


def cmd_import_silver(args, defaults) -> int:
    from .importer import import_silver

    qdevbench_root = Path(_resolve(args, defaults, "qdevbench_root", "QDEVBENCH_ROOT",
                                   Path.home() / "Documents" / "GitHub" / "qdevbench"))
    delivery_root = (
        Path(args.delivery_root)
        if getattr(args, "delivery_root", None)
        else qdevbench_root / "qdevbench-delivery_2"
    )
    repo_root = REPO_ROOT
    report = import_silver(
        delivery_root=delivery_root,
        repo_root=repo_root,
        force=bool(args.force),
        dry_run=bool(args.dry_run),
        include_extras=not bool(getattr(args, "no_extras", False)),
    )
    print(f"## Imported ({len(report.imported)})")
    for tid in report.imported:
        print(f"- {tid}")
    if report.skipped_existing:
        print(f"\n## Skipped (already present) ({len(report.skipped_existing)})")
        for tid in report.skipped_existing:
            note = " (preserved hand-curated .eval-meta.yaml)" if tid in report.preserved_meta else ""
            print(f"- {tid}{note}")
    if report.upstream_issues:
        print(f"\n## Upstream issues to file ({len(report.upstream_issues)})")
        for tid, reason in report.upstream_issues:
            print(f"- {tid}: {reason}")
    if report.small_csvs_added_to_allowlist:
        print(f"\n## Gitignore allowlist updated for {len(report.small_csvs_added_to_allowlist)} small CSVs")
    return 0


def cmd_fetch_data(args, defaults) -> int:
    from .fetcher import fetch_data

    qdevbench_root = Path(_resolve(args, defaults, "qdevbench_root", "QDEVBENCH_ROOT",
                                   Path.home() / "Documents" / "GitHub" / "qdevbench"))
    repo_root = REPO_ROOT
    report = fetch_data(
        qdevbench_root=qdevbench_root,
        repo_root=repo_root,
        only_task=getattr(args, "task", None),
        check_only=bool(args.check),
    )
    total_bytes = sum(b for _, _, b in report.fetched)
    verb = "Would fetch" if args.check else "Fetched"
    print(f"{verb}: {len(report.fetched)} files ({total_bytes / 1_048_576:.1f} MiB)")
    print(f"Already present: {len(report.already_present)}")
    if report.missing_upstream:
        print(f"\n## Upstream issues to file ({len(report.missing_upstream)})")
        for tid, name in report.missing_upstream:
            print(f"- {tid}: missing {name}")
    if args.check and report.fetched:
        return 1
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="qdevbot-bench", description="qdevBot benchmark harness")
    sub = p.add_subparsers(dest="cmd", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--task-root", dest="task_root")
    common.add_argument("--runs-root", dest="runs_root")

    pl = sub.add_parser("list", parents=[common])
    pl.add_argument("--tier", choices=["silver", "golden"], required=True)
    pl.set_defaults(func=cmd_list)

    pr = sub.add_parser("run", parents=[common])
    pr.add_argument("--tier", choices=["silver", "golden"], required=True)
    pr.add_argument("--tasks", help="comma-separated task ids")
    pr.add_argument("--tasks-file", help="newline-delimited task ids")
    pr.add_argument("--limit", type=int)
    pr.add_argument("--parallel", type=int)
    pr.add_argument("--timeout-sec", dest="timeout_sec", type=int)
    pr.add_argument("--model")
    pr.add_argument("--judge-model", dest="judge_model")
    pr.add_argument("--grader", choices=["llm", "codex"],
                    help="grading backend: llm (deepseek single-shot) or codex (sandboxed agentic)")
    pr.add_argument("--grader-samples", dest="grader_samples", type=int,
                    help="codex grader: self-consistency votes per grade (median); default 1")
    pr.add_argument("--seeds", type=int, help="seeds per task (default 3)")
    pr.add_argument("--note", help="free-text note stored in manifest")
    pr.add_argument("--grade", action="store_true", help="run grader after batch")
    pr.add_argument("--resume", help="run-id of an existing run to resume")
    pr.set_defaults(func=cmd_run)

    pg = sub.add_parser("grade", parents=[common])
    pg.add_argument("run_id")
    pg.add_argument("--task", help="grade only this task id")
    pg.add_argument("--judge-model", dest="judge_model")
    pg.add_argument("--grader", choices=["llm", "codex"],
                    help="grading backend: llm (deepseek single-shot) or codex (sandboxed agentic)")
    pg.add_argument("--grader-samples", dest="grader_samples", type=int,
                    help="codex grader: self-consistency votes per grade (median); default 1")
    pg.set_defaults(func=cmd_grade)

    pv = sub.add_parser("variance", parents=[common])
    pv.add_argument("run_id")
    pv.add_argument("--repeats", type=int, help="regrades per seed (default 3)")
    pv.add_argument("--task", help="limit to one task id")
    pv.add_argument("--judge-model", dest="judge_model")
    pv.add_argument("--grader", choices=["llm", "codex"],
                    help="grading backend (default llm/deepseek)")
    pv.add_argument("--progressive", action="store_true",
                    help="incrementally mark only tasks whose seeds have all finished (mergeable)")
    pv.set_defaults(func=cmd_variance)

    pp = sub.add_parser("report", parents=[common])
    pp.add_argument("run_id")
    pp.add_argument("--cross-harness", dest="cross_harness", action="store_true",
                    help="add a column with cached qdevbench cross-harness median grade")
    pp.set_defaults(func=cmd_report)

    pc = sub.add_parser("compare", parents=[common])
    pc.add_argument("run_a")
    pc.add_argument("run_b")
    pc.set_defaults(func=cmd_compare)

    pi = sub.add_parser("init")
    pi.set_defaults(func=cmd_init)

    pck = sub.add_parser("checkpoint", parents=[common])
    pck.add_argument("--seeds", type=int, help="seeds per task (default 3)")
    pck.add_argument("--parallel", type=int)
    pck.add_argument("--timeout-sec", dest="timeout_sec", type=int)
    pck.add_argument("--model")
    pck.add_argument("--judge-model", dest="judge_model")
    pck.add_argument("--grader", choices=["llm", "codex"],
                     help="grading backend: llm (deepseek single-shot) or codex (sandboxed agentic)")
    pck.add_argument("--grader-samples", dest="grader_samples", type=int,
                     help="codex grader: self-consistency votes per grade (median); default 1")
    pck.add_argument("--baseline", help="run_id to compare against (default: auto-discover)")
    pck.add_argument("--no-compare", action="store_true", help="skip the comparison step")
    pck.add_argument("--note", help="free-text note stored in manifest")
    pck.add_argument("--qdevbench-root", dest="qdevbench_root")
    pck.add_argument("--cross-harness", dest="cross_harness", action="store_true",
                     help="join qdevbench cross-harness reference grades into the report")
    pck.set_defaults(func=cmd_checkpoint)

    pis = sub.add_parser("import-silver", parents=[common])
    pis.add_argument("--qdevbench-root", dest="qdevbench_root",
                     help="qdevbench repo root (used to resolve --delivery-root default)")
    pis.add_argument("--delivery-root", dest="delivery_root",
                     help="path to qdevbench-delivery_2/ (defaults to <qdevbench-root>/qdevbench-delivery_2)")
    pis.add_argument("--no-extras", dest="no_extras", action="store_true",
                     help="skip the 8 v2-pending tasks in qdevbench-delivery_2-extras/")
    pis.add_argument("--force", action="store_true")
    pis.add_argument("--dry-run", dest="dry_run", action="store_true")
    pis.set_defaults(func=cmd_import_silver)

    pf = sub.add_parser("fetch-data", parents=[common])
    pf.add_argument("--qdevbench-root", dest="qdevbench_root")
    pf.add_argument("--task", help="scope to one task id")
    pf.add_argument("--check", action="store_true",
                    help="report what would be fetched; exit 1 if anything missing")
    pf.set_defaults(func=cmd_fetch_data)

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    defaults = _load_defaults()
    return args.func(args, defaults)


if __name__ == "__main__":
    sys.exit(main())
