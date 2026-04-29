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

DEFAULT_QDEVBENCH_ROOT = Path.home() / "Documents" / "GitHub" / "qdevbench"
DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"
DEFAULT_BENCH_JSON = Path.home() / ".qdevbot" / "bench.json"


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


def _resolve_qdevbench_root(args, defaults) -> Path:
    return Path(_resolve(args, defaults, "qdevbench_root", "QDEVBENCH_ROOT", DEFAULT_QDEVBENCH_ROOT))


def _list_tasks(bench_dir: Path) -> list[str]:
    if not bench_dir.exists():
        return []
    out = []
    for d in sorted(bench_dir.iterdir()):
        if d.is_dir() and d.name.startswith("QDB_"):
            if (d / ".data" / "task.json").exists():
                out.append(d.name)
    return out


def cmd_list(args, defaults) -> int:
    qdb_root = _resolve_qdevbench_root(args, defaults)
    bench_dir = qdb_root / f"benchmark_{args.tier}"
    tasks = _list_tasks(bench_dir)
    if not tasks:
        print(f"No tasks found in {bench_dir}", file=sys.stderr)
        return 2
    for t in tasks:
        print(t)
    return 0


def _select_tasks(args, defaults) -> list[str]:
    qdb_root = _resolve_qdevbench_root(args, defaults)
    available = _list_tasks(qdb_root / f"benchmark_{args.tier}")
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
    qdb_root = _resolve_qdevbench_root(args, defaults)
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    parallel = int(_resolve(args, defaults, "parallel", None, 1))
    timeout_sec = int(_resolve(args, defaults, "timeout_sec", None, 900))
    model = _resolve(args, defaults, "model", "QDEVBOT_MODEL", "default")
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", model)

    task_ids = _select_tasks(args, defaults)
    print(f"[bench] running {len(task_ids)} tasks (tier={args.tier}, parallel={parallel})")

    manifest = run_batch(
        task_ids=task_ids,
        tier=args.tier,
        qdevbench_root=qdb_root,
        runs_root=runs_root,
        model=model,
        parallel=parallel,
        timeout_sec=timeout_sec,
        run_id=args.resume,
        resume=bool(args.resume),
    )
    print(f"[bench] run_id={manifest.run_id}")
    s = manifest.to_dict()["summary"]
    print(f"[bench] summary: total={s['total']} smoke_pass={s['smoke_pass']} "
          f"smoke_fail={s['smoke_fail']} error={s['error']} timeout={s['timeout']}")

    if args.grade:
        print("[bench] grading…")
        grade_run(run_dir=runs_root / manifest.run_id, judge_model=judge_model)

    return 0


def cmd_grade(args, defaults) -> int:
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", "gpt-5.2")
    only = [args.task] if args.task else None
    m = grade_run(run_dir=runs_root / args.run_id, judge_model=judge_model, only=only)
    n_ok = sum(1 for t in m.tasks if t.grade and t.grade.get("status") == "ok")
    print(f"[bench] graded {n_ok}/{len(m.tasks)} successfully")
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
    print("| task | status | reward | grade | duration |")
    print("|---|---|---|---|---|")
    for t in manifest.tasks:
        g = "—"
        if t.grade and t.grade.get("status") == "ok":
            g = f"{t.grade['total_score']:.1f}/{t.grade['max_score']:.1f}"
        elif t.grade and t.grade.get("status") in ("error", "skipped"):
            g = t.grade["status"]
        print(f"| {t.task_id} | {t.status} | {t.reward} | {g} | {t.duration_seconds:.0f}s |")
    return 0


def cmd_init(args, defaults) -> int:
    DEFAULT_BENCH_JSON.parent.mkdir(parents=True, exist_ok=True)
    if DEFAULT_BENCH_JSON.exists():
        print(f"{DEFAULT_BENCH_JSON} exists; not overwriting")
        return 0
    DEFAULT_BENCH_JSON.write_text(json.dumps({
        "qdevbench_root": str(DEFAULT_QDEVBENCH_ROOT),
        "judge_model": "gpt-5.2",
        "parallel": 1,
        "timeout_sec": 900,
    }, indent=2))
    print(f"wrote {DEFAULT_BENCH_JSON}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="qdevbot-bench", description="qdevBot benchmark harness")
    sub = p.add_subparsers(dest="cmd", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--qdevbench-root", dest="qdevbench_root")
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
    pr.add_argument("--grade", action="store_true", help="run grader after batch")
    pr.add_argument("--resume", help="run-id of an existing run to resume")
    pr.set_defaults(func=cmd_run)

    pg = sub.add_parser("grade", parents=[common])
    pg.add_argument("run_id")
    pg.add_argument("--task", help="grade only this task id")
    pg.add_argument("--judge-model", dest="judge_model")
    pg.set_defaults(func=cmd_grade)

    pp = sub.add_parser("report", parents=[common])
    pp.add_argument("run_id")
    pp.set_defaults(func=cmd_report)

    pi = sub.add_parser("init")
    pi.set_defaults(func=cmd_init)

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    defaults = _load_defaults()
    return args.func(args, defaults)


if __name__ == "__main__":
    sys.exit(main())
