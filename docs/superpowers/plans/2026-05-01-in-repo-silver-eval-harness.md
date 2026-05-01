# In-Repo Silver Eval Harness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move qdevbench silver tasks into this repo as the canonical eval set, swap Phase 28's grader to qdevbench's two-stage extracted_grader, add seeded runs (default `--seeds 3`), and ship a `checkpoint` workflow with auto-discovered baseline + markdown delta report.

**Architecture:** Extends Phase 28's `qdevbot/bench/` Python orchestrator. Manifest schema gets one new field (`seed`) and a clean rename (`qdevbench_root` → `task_root`, drop `qdevbench_commit`). Runner loops seeds inside each batch run, writing into `seed-<n>/` subdirs. Two new modules (`baseline.py`, `compare.py`) plus two new CLI subcommands (`checkpoint`, `compare`) make the hill-climb workflow a one-liner.

**Tech Stack:** Python 3.10+, pytest (existing test infra), `dataclasses` (existing schema style), `subprocess` (existing docker invocation), `qdevbench` pip dep (already declared as `qdevbot[bench]` extra). No new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-05-01-in-repo-silver-eval-harness-design.md`

**Baseline:** `main` at `9f4d752` (the spec commit). All existing pytest tests pass: `cd qdevbot && pytest ../tests/test_bench_*.py -v` is green. We're working in the repo's main worktree (no separate phase branch — this is one PR).

---

## File Structure

**New files (6):**

| Path | Purpose |
|---|---|
| `qdevbot/bench/baseline.py` | `find_baseline_run(runs_root, current_task_set)` — auto-discovery |
| `qdevbot/bench/compare.py` | `compare_runs(runA, runB)` + `render_markdown(comparison)` |
| `qdevbot/bench/retrieval.py` | `build_agent_result()` + `write_summary()` — translate per-seed artifacts to qdevbench `summary/` layout (added Task 6b) |
| `tests/test_bench_baseline.py` | Baseline auto-discovery tests |
| `tests/test_bench_compare.py` | Compare + markdown rendering tests |
| `tests/test_bench_retrieval.py` | Retrieval tests (added Task 6b) |
| `benchmark/silver/QDB_11I1RKMGG/.eval-meta.yaml` | Self-documentation for the existing in-repo task |

**Modified files (8):**

| Path | Change |
|---|---|
| `qdevbot/bench/manifest.py` | `TaskRow.seed: int`; rename `qdevbench_root` → `task_root`; add `note`, `seeds` fields; drop `qdevbench_commit`; `resume_filter` keyed on `(task_id, seed)` |
| `qdevbot/bench/runner.py` | `run_one_task(seed=...)` writes to `seed-<n>/` subdir; `run_batch(seeds=3)` iterates seeds × tasks; drop `qdevbench_root` references |
| `qdevbot/bench/grader.py` | Swap `LLMGrader` for `ExtractedGrader`; expand `grade.json` with `analyzer_path`, `stage_costs`; verify upstream symbol name first |
| `qdevbot/bench/cli.py` | Drop `--qdevbench-root`/`QDEVBENCH_ROOT`; add `--task-root`/`QDEVBOT_TASK_ROOT`; default `--seeds 3`; add `checkpoint` and `compare` subcommands; rewrite `cmd_init` defaults |
| `tests/test_bench_manifest.py` | Update fixtures for new schema |
| `tests/test_bench_runner.py` | Update fixtures for new schema; add `seeds` test |
| `tests/test_bench_grader.py` | Update mock target from `LLMGrader` to `ExtractedGrader`; assert new grade.json fields |
| `docker/run.sh` | Repoint smoke target from `$QDEVBENCH_ROOT/benchmark_silver/QDB_11I1RKMGG` to `$REPO_ROOT/benchmark/silver/QDB_11I1RKMGG` |
| `qdevbot/bench/README.md` | Update for new defaults; remove sister-repo prerequisite |
| `docker/README.md` | Update Phase 28 section; new prerequisite list |
| `TODO.md` | Phase 5 — In-repo silver eval harness |

---

## Task 1: Manifest schema migration

Update the `TaskRow` and `Manifest` dataclasses for the new fields, drop the old qdevbench-specific ones, and extend `resume_filter` to be keyed on `(task_id, seed)`.

**Files:**
- Modify: `qdevbot/bench/manifest.py`
- Modify: `tests/test_bench_manifest.py`

- [ ] **Step 1: Write failing test for new TaskRow.seed field**

Replace the existing `test_taskrow_roundtrip` in `tests/test_bench_manifest.py` with:

```python
def test_taskrow_roundtrip():
    row = TaskRow(
        task_id="QDB_11I1RKMGG",
        seed=2,
        status="smoke_pass",
        reward=1,
        duration_seconds=599.0,
        exit_code=0,
        db_count=3,
        png_count=2,
        trace_path="tasks/QDB_11I1RKMGG/seed-2/trace.jsonl",
        grade=None,
    )
    d = row.to_dict()
    assert d["task_id"] == "QDB_11I1RKMGG"
    assert d["seed"] == 2
    assert d["status"] == "smoke_pass"
    assert TaskRow.from_dict(d) == row
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_manifest.py::test_taskrow_roundtrip -v`
Expected: FAIL with `TypeError: __init__() got an unexpected keyword argument 'seed'`.

- [ ] **Step 3: Add `seed: int` to TaskRow**

In `qdevbot/bench/manifest.py`, change the `TaskRow` dataclass:

```python
@dataclass
class TaskRow:
    task_id: str
    seed: int                            # NEW. 0..N-1; 0 for single-seed runs.
    status: TaskStatus
    reward: int
    duration_seconds: float
    exit_code: int
    db_count: int
    png_count: int
    trace_path: Optional[str]
    grade: Optional[dict]
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_manifest.py::test_taskrow_roundtrip -v`
Expected: PASS.

- [ ] **Step 5: Write failing test for Manifest schema rename**

Replace `test_manifest_write_read_roundtrip` in `tests/test_bench_manifest.py`:

```python
def test_manifest_write_read_roundtrip(tmp_path: Path):
    m = Manifest(
        run_id="run_x",
        tier="silver",
        task_root="/repo/benchmark",
        qdevbot_commit="def",
        model="m",
        started_at="2026-05-01T00:00:00Z",
        finished_at=None,
        parallel=1,
        seeds=3,
        note="baseline before retrieval",
        tasks=[],
    )
    path = tmp_path / "manifest.json"
    m.write(path)
    loaded = Manifest.read(path)
    assert loaded.run_id == "run_x"
    assert loaded.task_root == "/repo/benchmark"
    assert loaded.seeds == 3
    assert loaded.note == "baseline before retrieval"
    assert loaded.tasks == []
```

- [ ] **Step 6: Run test to verify it fails**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_manifest.py::test_manifest_write_read_roundtrip -v`
Expected: FAIL — `task_root` and `seeds` and `note` aren't valid kwargs yet.

- [ ] **Step 7: Update Manifest schema**

In `qdevbot/bench/manifest.py`, replace the `Manifest` dataclass:

```python
@dataclass
class Manifest:
    run_id: str
    tier: str                            # "silver" | "golden"
    task_root: str                       # absolute path to <task-root> dir
    qdevbot_commit: Optional[str]
    model: str
    started_at: str                      # ISO8601 UTC
    finished_at: Optional[str]
    parallel: int
    seeds: int                           # how many seeds per task this run used
    note: Optional[str] = None           # free-text from --note
    tasks: list[TaskRow] = field(default_factory=list)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["tasks"] = [r.to_dict() for r in self.tasks]
        d["summary"] = Summary.from_rows(self.tasks).__dict__
        return d

    def write(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.to_dict(), indent=2))

    @classmethod
    def read(cls, path: Path) -> "Manifest":
        d = json.loads(path.read_text())
        d.pop("summary", None)
        d["tasks"] = [TaskRow.from_dict(r) for r in d.get("tasks", [])]
        return cls(**d)

    def upsert(self, row: TaskRow) -> None:
        """Replace any existing row with the same (task_id, seed); otherwise append."""
        for i, existing in enumerate(self.tasks):
            if existing.task_id == row.task_id and existing.seed == row.seed:
                self.tasks[i] = row
                return
        self.tasks.append(row)
```

- [ ] **Step 8: Run test to verify it passes**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_manifest.py::test_manifest_write_read_roundtrip -v`
Expected: PASS.

- [ ] **Step 9: Write failing test for resume_filter keyed on (task_id, seed)**

Replace `test_resume_filter_skips_completed_tasks` in `tests/test_bench_manifest.py`:

```python
def test_resume_filter_skips_completed_task_seed_pairs():
    """Resume keys on (task_id, seed); only error/timeout pairs (or missing pairs) re-run."""
    from qdevbot.bench.manifest import resume_filter

    existing_rows = [
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0, exit_code=0, db_count=1, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="A", seed=1, status="error",      reward=0, duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="B", seed=0, status="smoke_fail", reward=0, duration_seconds=1.0, exit_code=1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="B", seed=1, status="timeout",    reward=0, duration_seconds=900.0, exit_code=124, db_count=0, png_count=0, trace_path=None, grade=None),
    ]
    requested = [("A", 0), ("A", 1), ("B", 0), ("B", 1), ("C", 0)]
    to_run = resume_filter(requested, existing_rows)
    # A/0 (smoke_pass) and B/0 (smoke_fail) kept; A/1 (error), B/1 (timeout), C/0 (missing) re-run.
    assert to_run == [("A", 1), ("B", 1), ("C", 0)]
```

- [ ] **Step 10: Run test to verify it fails**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_manifest.py::test_resume_filter_skips_completed_task_seed_pairs -v`
Expected: FAIL — `resume_filter` still expects `list[str]`.

- [ ] **Step 11: Update resume_filter signature**

Replace the `resume_filter` function in `qdevbot/bench/manifest.py`:

```python
def resume_filter(
    requested: list[tuple[str, int]],
    existing: list[TaskRow],
) -> list[tuple[str, int]]:
    """Return the subset of requested (task_id, seed) pairs that should be re-run.

    Per the spec: smoke_pass and smoke_fail are kept as-is; error and timeout
    are re-run; pairs not in the manifest at all are run for the first time.
    """
    keep_status = {"smoke_pass", "smoke_fail"}
    done = {(r.task_id, r.seed) for r in existing if r.status in keep_status}
    return [pair for pair in requested if pair not in done]
```

- [ ] **Step 12: Run test to verify it passes**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_manifest.py::test_resume_filter_skips_completed_task_seed_pairs -v`
Expected: PASS.

- [ ] **Step 13: Update remaining manifest tests for new schema**

In `tests/test_bench_manifest.py`, fix `test_manifest_summary_counts` so every TaskRow includes `seed=0`:

```python
def test_manifest_summary_counts():
    rows = [
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0, exit_code=0, db_count=1, png_count=1, trace_path=None, grade=None),
        TaskRow(task_id="B", seed=0, status="smoke_fail", reward=0, duration_seconds=2.0, exit_code=1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="C", seed=0, status="error",      reward=0, duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="D", seed=0, status="timeout",    reward=0, duration_seconds=900.0, exit_code=124, db_count=0, png_count=0, trace_path=None, grade=None),
    ]
    summary = Summary.from_rows(rows)
    assert summary.total == 4
    assert summary.smoke_pass == 1
    assert summary.smoke_fail == 1
    assert summary.error == 1
    assert summary.timeout == 1
```

- [ ] **Step 14: Run all manifest tests**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_manifest.py -v`
Expected: all 4 tests PASS.

- [ ] **Step 15: Commit**

```bash
git add qdevbot/bench/manifest.py tests/test_bench_manifest.py
git commit -m "feat(bench): manifest seed dimension + task_root rename"
```

---

## Task 2: Self-document the in-repo QDB_11I1RKMGG task

Add the `.eval-meta.yaml` file recording why this task is in our eval suite. No code logic consumes it; it's for human readers.

**Files:**
- Create: `benchmark/silver/QDB_11I1RKMGG/.eval-meta.yaml`

- [ ] **Step 1: Get the current commit SHA**

Run: `git -C /Users/caijiaqi/Documents/GitHub/qdevBot rev-parse HEAD`
Capture the output (e.g. `9f4d752...`) for the `added_in_commit` field.

- [ ] **Step 2: Write the file**

Create `benchmark/silver/QDB_11I1RKMGG/.eval-meta.yaml`:

```yaml
added_at: 2026-05-01
added_in_commit: <SHA from step 1>
added_because: |
  Phase 27 smoke target; first task we got the harness running on. Exercises
  a 2D R_xx(E, ν) sweep with masking of bad/overflow values — a representative
  measure-then-interpret task for the silver tier.
exercises:
  - sweep2d
  - mapping
  - masking-bad-data
```

- [ ] **Step 3: Verify YAML is well-formed**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && python -c "import yaml; print(yaml.safe_load(open('benchmark/silver/QDB_11I1RKMGG/.eval-meta.yaml')))"`
Expected: prints a dict with `added_at`, `added_in_commit`, `added_because`, `exercises` keys. No exceptions.

- [ ] **Step 4: Commit**

```bash
git add benchmark/silver/QDB_11I1RKMGG/.eval-meta.yaml
git commit -m "docs(bench): self-document QDB_11I1RKMGG with .eval-meta.yaml"
```

---

## Task 3: CLI — drop `--qdevbench-root`, add `--task-root`

Switch the CLI from the sister-repo flag/env-var/bench.json key to the new in-repo defaults. No backwards compatibility — old `bench.json` files with `qdevbench_root` will fail loudly.

**Files:**
- Modify: `qdevbot/bench/cli.py`

- [ ] **Step 1: Read the existing cli.py**

Open `qdevbot/bench/cli.py` and locate `_resolve_qdevbench_root`, `DEFAULT_QDEVBENCH_ROOT`, and the references in `cmd_list`, `_select_tasks`, `cmd_run`, `cmd_grade`, and `build_parser`'s `common` subparser.

- [ ] **Step 2: Replace top-level constants**

Replace the constants at the top of `qdevbot/bench/cli.py`:

```python
# Default <task-root> = <repo-root>/benchmark/. Repo root is two parents
# above this file: qdevbot/bench/cli.py → qdevbot/bench/ → qdevbot/ → REPO.
REPO_ROOT = Path(__file__).resolve().parent.parent.parent
DEFAULT_TASK_ROOT = REPO_ROOT / "benchmark"
DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"
DEFAULT_BENCH_JSON = Path.home() / ".qdevbot" / "bench.json"
```

- [ ] **Step 3: Replace `_resolve_qdevbench_root` with `_resolve_task_root`**

Replace the function in `qdevbot/bench/cli.py`:

```python
def _resolve_task_root(args, defaults) -> Path:
    return Path(_resolve(args, defaults, "task_root", "QDEVBOT_TASK_ROOT", DEFAULT_TASK_ROOT))
```

Delete the old `_resolve_qdevbench_root`. Delete `DEFAULT_QDEVBENCH_ROOT`.

- [ ] **Step 4: Update `_list_tasks` lookup to use tier dir directly**

Replace `_list_tasks` in `qdevbot/bench/cli.py`:

```python
def _list_tasks(tier_dir: Path) -> list[str]:
    if not tier_dir.exists():
        return []
    out = []
    for d in sorted(tier_dir.iterdir()):
        if d.is_dir() and d.name.startswith("QDB_"):
            if (d / ".data" / "task.json").exists():
                out.append(d.name)
    return out
```

- [ ] **Step 5: Update `cmd_list`**

Replace `cmd_list` in `qdevbot/bench/cli.py`:

```python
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
```

- [ ] **Step 6: Update `_select_tasks`**

Replace `_select_tasks` in `qdevbot/bench/cli.py`:

```python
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
```

- [ ] **Step 7: Update `cmd_run`**

In `qdevbot/bench/cli.py`, replace the body of `cmd_run`:

```python
def cmd_run(args, defaults) -> int:
    task_root = _resolve_task_root(args, defaults)
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    parallel = int(_resolve(args, defaults, "parallel", None, 1))
    timeout_sec = int(_resolve(args, defaults, "timeout_sec", None, 900))
    seeds = int(_resolve(args, defaults, "seeds", None, 3))
    model = _resolve(args, defaults, "model", "QDEVBOT_MODEL", "default")
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", model)
    note = getattr(args, "note", None)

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
        print("[bench] grading…")
        grade_run(run_dir=runs_root / manifest.run_id, judge_model=judge_model)

    return 0
```

- [ ] **Step 8: Update `cmd_init` defaults**

Replace `cmd_init` in `qdevbot/bench/cli.py`:

```python
def cmd_init(args, defaults) -> int:
    DEFAULT_BENCH_JSON.parent.mkdir(parents=True, exist_ok=True)
    if DEFAULT_BENCH_JSON.exists():
        print(f"{DEFAULT_BENCH_JSON} exists; not overwriting")
        return 0
    DEFAULT_BENCH_JSON.write_text(json.dumps({
        "task_root": str(DEFAULT_TASK_ROOT),
        "judge_model": "gpt-5.2",
        "parallel": 1,
        "timeout_sec": 900,
        "seeds": 3,
    }, indent=2))
    print(f"wrote {DEFAULT_BENCH_JSON}")
    return 0
```

- [ ] **Step 9: Update `build_parser` flags**

In `qdevbot/bench/cli.py`, find `common = argparse.ArgumentParser(add_help=False)` and replace the common args:

```python
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--task-root", dest="task_root")
    common.add_argument("--runs-root", dest="runs_root")
```

In the `pr = sub.add_parser("run", ...)` block, add `--seeds` and `--note`:

```python
    pr.add_argument("--seeds", type=int, help="seeds per task (default 3)")
    pr.add_argument("--note", help="free-text note stored in manifest")
```

- [ ] **Step 10: Run all CLI-touching tests**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_*.py -v 2>&1 | tail -30`
Expected: tests for `runner`/`grader` may FAIL (they still reference old schema); `manifest` tests PASS. We'll fix the others in their own tasks.

- [ ] **Step 11: Smoke-test the CLI surface manually**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && python -m qdevbot.bench.cli list --tier silver`
Expected: prints `QDB_11I1RKMGG` (the task in `benchmark/silver/`). No errors about missing `--qdevbench-root`.

- [ ] **Step 12: Commit**

```bash
git add qdevbot/bench/cli.py
git commit -m "feat(bench): CLI flips to in-repo task root, drops sister-repo coupling"
```

---

## Task 4: Runner — `seeds` parameter and per-seed dirs

Update the runner to loop seeds × tasks and write each seed's artifacts into a `seed-<n>/` subdirectory.

**Files:**
- Modify: `qdevbot/bench/runner.py`
- Modify: `tests/test_bench_runner.py`

- [ ] **Step 1: Read existing runner.py**

Open `qdevbot/bench/runner.py`. Locate `run_one_task` (lines ~63–121), `run_batch` (lines ~139–235), and the `_git_commit(qdevbench_root)` call inside `run_batch`. Note: the `_git_commit` call needs to go since we drop `qdevbench_commit` from the manifest.

- [ ] **Step 2: Write failing test for `run_one_task` with seed**

In `tests/test_bench_runner.py`, replace `test_run_one_task_reads_reward_and_result`:

```python
def test_run_one_task_reads_reward_and_result_for_specific_seed(tmp_path: Path):
    """run_one_task writes artifacts under seed-<n>/ and returns a TaskRow with seed."""
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "QDB_TEST", "prompt": "do the thing"}))

    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def fake_subprocess_run(cmd, **kwargs):
        i = cmd.index("--artifacts-dir")
        adir = Path(cmd[i + 1])
        adir.mkdir(parents=True, exist_ok=True)
        (adir / "reward.txt").write_text("1\n")
        (adir / "result.json").write_text(json.dumps({
            "task_id": "QDB_TEST", "exit_code": 0,
            "duration_seconds": 12.5, "db_count": 1, "png_count": 1, "model": "m",
        }))
        (adir / "agent.log").write_text("...")
        i = cmd.index("--trace-file")
        Path(cmd[i + 1]).parent.mkdir(parents=True, exist_ok=True)
        Path(cmd[i + 1]).write_text('{"type": "agent_start"}\n')
        class R: returncode = 0
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=fake_subprocess_run):
        result = run_one_task(
            task_dir=task_dir, task_id="QDB_TEST", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900, seed=2,
        )
    assert result.row.task_id == "QDB_TEST"
    assert result.row.seed == 2
    assert result.row.status == "smoke_pass"
    assert result.row.trace_path == "tasks/QDB_TEST/seed-2/trace.jsonl"
```

- [ ] **Step 3: Run test to verify it fails**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_runner.py::test_run_one_task_reads_reward_and_result_for_specific_seed -v`
Expected: FAIL — `seed` is not a kwarg; or path mismatch.

- [ ] **Step 4: Update `run_one_task` for seeds**

In `qdevbot/bench/runner.py`, replace `run_one_task`:

```python
def run_one_task(
    *,
    task_dir: Path,
    task_id: str,
    run_dir: Path,
    slot_id: int,
    run_id: str,
    timeout_sec: int,
    seed: int = 0,
) -> RunOneResult:
    """Run a single (task, seed) end-to-end. Caller writes the resulting TaskRow into the manifest."""
    seed_run_dir = run_dir / "tasks" / task_id / f"seed-{seed}"
    artifacts_dir = seed_run_dir / "artifacts"
    instructions_dir = seed_run_dir
    trace_file = seed_run_dir / "trace.jsonl"

    artifacts_dir.mkdir(parents=True, exist_ok=True)
    generate_instruction_files(task_dir, instructions_dir)

    project = compose_project_name(run_id, slot_id)

    cmd = [
        "bash", str(RUN_ONE_SH),
        "--task-dir", str(task_dir),
        "--task-id", task_id,
        "--instructions-dir", str(instructions_dir),
        "--artifacts-dir", str(artifacts_dir),
        "--trace-file", str(trace_file),
        "--project", project,
        "--timeout-sec", str(timeout_sec),
    ]
    proc = subprocess.run(cmd, check=False)

    reward_path = artifacts_dir / "reward.txt"
    result_path = artifacts_dir / "result.json"
    status = _classify(reward_path, proc.returncode)

    result_data: dict = {}
    if result_path.exists():
        try:
            result_data = json.loads(result_path.read_text())
        except json.JSONDecodeError:
            result_data = {}

    reward = _parse_reward(reward_path)

    row = TaskRow(
        task_id=task_id,
        seed=seed,
        status=status,
        reward=reward,
        duration_seconds=float(result_data.get("duration_seconds", 0.0)),
        exit_code=int(result_data.get("exit_code", proc.returncode)),
        db_count=int(result_data.get("db_count", 0)),
        png_count=int(result_data.get("png_count", 0)),
        trace_path=str(trace_file.relative_to(run_dir)) if trace_file.exists() else None,
        grade=None,
    )
    return RunOneResult(row=row, artifacts_dir=artifacts_dir, trace_path=trace_file)
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_runner.py::test_run_one_task_reads_reward_and_result_for_specific_seed -v`
Expected: PASS.

- [ ] **Step 6: Write failing test for `run_batch` iterating seeds × tasks**

In `tests/test_bench_runner.py`, replace `test_run_batch_writes_manifest_and_processes_all_tasks`:

```python
def test_run_batch_iterates_seeds_times_tasks(tmp_path: Path):
    """run_batch dispatches one (task, seed) pair per worker invocation."""
    from qdevbot.bench.runner import run_batch

    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B"]:
        td = silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    run_root = tmp_path / "runs"

    def fake_run_one(*, task_dir, task_id, run_dir, slot_id, run_id, timeout_sec, seed):
        from qdevbot.bench.manifest import TaskRow
        return RunOneResult(
            row=TaskRow(
                task_id=task_id, seed=seed, status="smoke_pass", reward=1,
                duration_seconds=10.0, exit_code=0,
                db_count=1, png_count=1, trace_path=None, grade=None,
            ),
            artifacts_dir=run_dir / "tasks" / task_id / f"seed-{seed}" / "artifacts",
            trace_path=run_dir / "tasks" / task_id / f"seed-{seed}" / "trace.jsonl",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=fake_run_one):
        manifest = run_batch(
            task_ids=["A", "B"],
            tier="silver",
            task_root=task_root,
            runs_root=run_root,
            model="m",
            parallel=1,
            timeout_sec=900,
            seeds=3,
        )

    # 2 tasks × 3 seeds = 6 rows
    assert len(manifest.tasks) == 6
    assert {(t.task_id, t.seed) for t in manifest.tasks} == {
        ("A", 0), ("A", 1), ("A", 2), ("B", 0), ("B", 1), ("B", 2),
    }
    assert manifest.seeds == 3
    assert manifest.task_root == str(task_root)
    manifest_path = run_root / manifest.run_id / "manifest.json"
    assert manifest_path.exists()
```

- [ ] **Step 7: Run test to verify it fails**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_runner.py::test_run_batch_iterates_seeds_times_tasks -v`
Expected: FAIL — `seeds` is not a kwarg of `run_batch`.

- [ ] **Step 8: Update `run_batch` for seeds and task_root**

In `qdevbot/bench/runner.py`, replace `run_batch`:

```python
def run_batch(
    *,
    task_ids: list[str],
    tier: str,
    task_root: Path,
    runs_root: Path,
    model: str,
    parallel: int = 1,
    timeout_sec: int = 900,
    seeds: int = 3,
    note: Optional[str] = None,
    run_id: str | None = None,
    resume: bool = False,
) -> Manifest:
    """Run a batch of (task, seed) pairs. Returns the final on-disk Manifest."""
    task_root = Path(task_root)
    runs_root = Path(runs_root)
    tier_dir = task_root / tier

    task_dirs: dict[str, Path] = {}
    for tid in task_ids:
        td = tier_dir / tid
        if not (td / ".data" / "task.json").exists():
            raise FileNotFoundError(f"Task not found: {td}")
        task_dirs[tid] = td

    rid = run_id or _run_id(tier)
    run_dir = runs_root / rid
    run_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = run_dir / "manifest.json"

    requested_pairs = [(tid, s) for tid in task_ids for s in range(seeds)]

    if resume and manifest_path.exists():
        from .manifest import resume_filter
        manifest = Manifest.read(manifest_path)
        runnable = resume_filter(requested_pairs, manifest.tasks)
    else:
        manifest = Manifest(
            run_id=rid,
            tier=tier,
            task_root=str(task_root),
            qdevbot_commit=_git_commit(REPO_ROOT),
            model=model,
            started_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            finished_at=None,
            parallel=parallel,
            seeds=seeds,
            note=note,
            tasks=[],
        )
        runnable = list(requested_pairs)

    manifest.write(manifest_path)
    lock = threading.Lock()

    slot_q: Queue[int] = Queue()
    for i in range(parallel):
        slot_q.put(i)

    def worker(pair: tuple[str, int]) -> TaskRow:
        tid, seed = pair
        slot_id = slot_q.get()
        try:
            res = run_one_task(
                task_dir=task_dirs[tid],
                task_id=tid,
                run_dir=run_dir,
                slot_id=slot_id,
                run_id=rid,
                timeout_sec=timeout_sec,
                seed=seed,
            )
            row = res.row
        except Exception as exc:
            row = TaskRow(
                task_id=tid, seed=seed, status="error", reward=0,
                duration_seconds=0.0, exit_code=-1,
                db_count=0, png_count=0,
                trace_path=None, grade=None,
            )
            with (run_dir / "batch.log").open("a") as f:
                f.write(f"[{tid}/seed-{seed}] orchestrator error: {exc!r}\n")
        finally:
            slot_q.put(slot_id)
        with lock:
            manifest.upsert(row)
            manifest.write(manifest_path)
        return row

    with ThreadPoolExecutor(max_workers=max(1, parallel)) as pool:
        for _ in pool.map(worker, runnable):
            pass

    manifest.finished_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    manifest.write(manifest_path)
    return manifest
```

Add `from typing import Optional` at the top of the file if not already imported.

- [ ] **Step 9: Run test to verify it passes**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_runner.py::test_run_batch_iterates_seeds_times_tasks -v`
Expected: PASS.

- [ ] **Step 10: Update remaining runner tests for new schema**

In `tests/test_bench_runner.py`, fix:
- `test_run_one_task_records_error_on_subprocess_failure` — add `seed=0` to the call and `seed=0` to assertions where TaskRow is constructed.
- `test_run_one_task_handles_malformed_reward_file` — same.
- `test_run_batch_parallel_uses_distinct_slots` — change `qdevbench_root=qdb_root` → `task_root=task_root`, restructure the task fixture to use `silver/` (not `benchmark_silver/`), pass `seeds=1` to keep the test fast.
- `test_run_batch_resume_skips_completed` — same task-dir restructure; add `seed=0` to all TaskRow constructions; assert seed-keyed resume behavior.

Concrete replacements:

```python
def test_run_one_task_records_error_on_subprocess_failure(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "Q", "prompt": "x"}))
    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def boom(cmd, **kwargs):
        class R: returncode = 2
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=boom):
        result = run_one_task(
            task_dir=task_dir, task_id="Q", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900, seed=0,
        )
    assert result.row.status == "error"
    assert result.row.reward == 0
    assert result.row.seed == 0


def test_run_one_task_handles_malformed_reward_file(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "Q", "prompt": "x"}))
    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def garbage_reward(cmd, **kwargs):
        i = cmd.index("--artifacts-dir")
        adir = Path(cmd[i + 1])
        adir.mkdir(parents=True, exist_ok=True)
        (adir / "reward.txt").write_text("not a number\n")
        class R: returncode = 0
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=garbage_reward):
        result = run_one_task(
            task_dir=task_dir, task_id="Q", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900, seed=0,
        )
    assert result.row.reward == 0
    assert result.row.status == "error"


def test_run_batch_parallel_uses_distinct_slots(tmp_path: Path):
    from qdevbot.bench.runner import run_batch
    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B", "C", "D"]:
        td = silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    seen_slots = set()
    def capture_slots(*, task_id, slot_id, seed, **kw):
        from qdevbot.bench.manifest import TaskRow
        seen_slots.add(slot_id)
        return RunOneResult(
            row=TaskRow(task_id=task_id, seed=seed, status="smoke_pass", reward=1,
                        duration_seconds=1.0, exit_code=0, db_count=0, png_count=0,
                        trace_path=None, grade=None),
            artifacts_dir=tmp_path, trace_path=tmp_path / "t",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=capture_slots):
        run_batch(
            task_ids=["A", "B", "C", "D"], tier="silver",
            task_root=task_root, runs_root=tmp_path / "runs",
            model="m", parallel=2, timeout_sec=900, seeds=1,
        )
    assert seen_slots == {0, 1}


def test_run_batch_resume_skips_completed(tmp_path: Path):
    from qdevbot.bench.runner import run_batch
    from qdevbot.bench.manifest import Manifest, TaskRow

    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B", "C"]:
        td = silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    runs_root = tmp_path / "runs"
    rid = "run_existing"
    rd = runs_root / rid
    rd.mkdir(parents=True)
    pre = Manifest(
        run_id=rid, tier="silver", task_root=str(task_root),
        qdevbot_commit=None, model="m",
        started_at="2026-05-01T00:00:00Z", finished_at=None, parallel=1,
        seeds=1, note=None,
        tasks=[
            TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1,
                    duration_seconds=1.0, exit_code=0, db_count=1, png_count=0,
                    trace_path=None, grade=None),
        ],
    )
    pre.write(rd / "manifest.json")

    called_with: list[tuple[str, int]] = []
    def fake_run_one(*, task_id, seed, **kw):
        called_with.append((task_id, seed))
        return RunOneResult(
            row=TaskRow(task_id=task_id, seed=seed, status="smoke_pass", reward=1,
                        duration_seconds=1.0, exit_code=0, db_count=0, png_count=0,
                        trace_path=None, grade=None),
            artifacts_dir=tmp_path, trace_path=tmp_path / "t",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=fake_run_one):
        m = run_batch(
            task_ids=["A", "B", "C"], tier="silver",
            task_root=task_root, runs_root=runs_root,
            model="m", parallel=1, timeout_sec=900, seeds=1,
            run_id=rid, resume=True,
        )

    # A/0 was already smoke_pass; only B/0 and C/0 should re-run.
    assert sorted(called_with) == [("B", 0), ("C", 0)]
    assert {(t.task_id, t.seed) for t in m.tasks} == {("A", 0), ("B", 0), ("C", 0)}
```

- [ ] **Step 11: Run all runner tests**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_runner.py -v`
Expected: all tests PASS.

- [ ] **Step 12: Commit**

```bash
git add qdevbot/bench/runner.py tests/test_bench_runner.py
git commit -m "feat(bench): runner iterates seeds × tasks, drops qdevbench coupling"
```

---

## Task 5: Repoint `docker/run.sh` to in-repo task path

The Phase 27 smoke shim currently hardcodes `$QDEVBENCH_ROOT/benchmark_silver/QDB_11I1RKMGG`. Repoint it at the in-repo copy so the smoke command keeps working without the sister repo.

**Files:**
- Modify: `docker/run.sh`

- [ ] **Step 1: Read existing run.sh**

Open `docker/run.sh` and locate the `QDEVBENCH_ROOT` block:

```bash
QDEVBENCH_ROOT="${QDEVBENCH_ROOT:-$HOME/Documents/GitHub/qdevbench}"
TASK_DIR="$QDEVBENCH_ROOT/benchmark_silver/$TASK_ID"
```

- [ ] **Step 2: Replace with in-repo lookup**

Replace those two lines in `docker/run.sh` with:

```bash
REPO_ROOT="$(cd "$HERE/.." && pwd)"
TASK_DIR="$REPO_ROOT/benchmark/silver/$TASK_ID"
```

Update the error-message hint immediately below to match:

```bash
if [[ ! -d "$TASK_DIR" ]]; then
  echo "ERROR: task dir not found: $TASK_DIR" >&2
  echo "Expected: <repo>/benchmark/silver/$TASK_ID. Add the task with cp -r from qdevbench." >&2
  exit 2
fi
```

- [ ] **Step 3: Verify the smoke shim still resolves**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && bash -n docker/run.sh && echo OK`
Expected: prints `OK`. Bash syntax checked, no execution.

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && ls -la benchmark/silver/QDB_11I1RKMGG/.data/task.json`
Expected: file exists.

- [ ] **Step 4: Commit**

```bash
git add docker/run.sh
git commit -m "feat(docker): point smoke shim at in-repo benchmark/silver/"
```

---

## Task 6: Grader swap to `ExtractedGrader` (two-stage)

Investigate the upstream symbol first (constructor + method shape may differ from `LLMGrader`), then swap the import and expand `grade.json` with `analyzer_path` and `stage_costs`.

**Files:**
- Modify: `qdevbot/bench/grader.py`
- Modify: `tests/test_bench_grader.py`

- [ ] **Step 1: Inspect the upstream `extracted_grader` symbol**

Run: `python -c "from qdevbench.grading import extracted_grader; import inspect; print([n for n in dir(extracted_grader) if not n.startswith('_')]); print(); print(inspect.getsource(extracted_grader.ExtractedGrader.__init__) if hasattr(extracted_grader, 'ExtractedGrader') else 'NO ExtractedGrader')"`

If the symbol is named differently (e.g. `TwoStageGrader`), capture the actual name. If `__init__` takes different kwargs than `(api_key=None, model="gpt-5.2")`, capture the signature. Use the captured info in subsequent steps.

If the import fails (`pip install qdevbench` not available), bail and ask the user — this task can't proceed without inspecting upstream.

- [ ] **Step 2: Write failing test for the swapped import + new grade.json fields**

In `tests/test_bench_grader.py`, replace `test_grade_task_calls_qdevbench_and_writes_grade_json`:

```python
def test_grade_task_calls_extracted_grader_and_writes_extended_grade_json(tmp_path: Path):
    task_dir = _make_task_dir(tmp_path, "QDB_X")
    run_task_dir = tmp_path / "runtask"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("agent output transcript")

    fake_grader_instance = MagicMock()
    fake_result = MagicMock()
    fake_result.total_score = 3.0
    fake_result.max_score = 4.0
    fake_result.percentage = 75.0
    fake_result.criteria_scores = {}
    fake_result.overall_feedback = "ok"
    fake_result.strengths = []
    fake_result.suggestions = []
    fake_result.error = None
    # ExtractedGrader's two-stage result also exposes per-stage usage:
    fake_result.analyzer_tokens = 1200
    fake_result.judge_tokens = 800
    fake_result.analyzer_cost_usd = 0.012
    fake_result.judge_cost_usd = 0.008
    fake_grader_instance.grade_response.return_value = fake_result

    with patch("qdevbot.bench.grader.ExtractedGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="gpt-5.2")

    assert grade["status"] == "ok"
    assert grade["total_score"] == 3.0
    assert grade["max_score"] == 4.0
    assert grade["judge_model"] == "gpt-5.2"
    assert grade["stage_costs"]["analyzer_tokens"] == 1200
    assert grade["stage_costs"]["judge_tokens"] == 800
    assert (run_task_dir / "grade.json").exists()
```

Also update the other two tests (`test_grade_task_records_error_on_grader_exception`, `test_grade_task_records_error_when_qdevbench_unavailable`) to patch `ExtractedGrader` instead of `LLMGrader`.

And update `test_grade_run_skips_error_status_tasks`:
- Restructure the task fixture from `qdb_root / "benchmark_silver"` to `task_root / "silver"`.
- Construct `Manifest` with `task_root=str(task_root)`, no `qdevbench_root`/`qdevbench_commit`, `seeds=1`.
- Add `seed=0` to all TaskRow constructions.
- Patch `ExtractedGrader` instead of `LLMGrader`.
- Update the per-task dir to use `seed-0/` subdirs.

```python
def test_grade_run_skips_error_status_tasks(tmp_path: Path):
    task_root = tmp_path / "benchmark"
    silver = task_root / "silver"
    for tid in ["A", "B"]:
        _make_task_dir(silver, tid)

    run_dir = tmp_path / "run"
    (run_dir / "tasks" / "A" / "seed-0" / "artifacts").mkdir(parents=True)
    (run_dir / "tasks" / "A" / "seed-0" / "agent.log").write_text("ok")
    (run_dir / "tasks" / "B" / "seed-0").mkdir(parents=True)

    m = Manifest(
        run_id="run_x", tier="silver", task_root=str(task_root),
        qdevbot_commit=None, model="m",
        started_at="2026-05-01T00:00:00Z", finished_at=None, parallel=1,
        seeds=1, note=None,
        tasks=[
            TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                    exit_code=0, db_count=1, png_count=0, trace_path=None, grade=None),
            TaskRow(task_id="B", seed=0, status="error", reward=0, duration_seconds=0.0,
                    exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        ],
    )
    m.write(run_dir / "manifest.json")

    fake_grader_instance = MagicMock()
    fake_result = MagicMock(total_score=4.0, max_score=4.0, percentage=100.0,
                           criteria_scores={}, overall_feedback="", strengths=[],
                           suggestions=[], error=None,
                           analyzer_tokens=0, judge_tokens=0,
                           analyzer_cost_usd=0.0, judge_cost_usd=0.0)
    fake_grader_instance.grade_response.return_value = fake_result

    with patch("qdevbot.bench.grader.ExtractedGrader", return_value=fake_grader_instance):
        m2 = grade_run(run_dir=run_dir, judge_model="x")

    a = next(t for t in m2.tasks if t.task_id == "A")
    b = next(t for t in m2.tasks if t.task_id == "B")
    assert a.grade is not None and a.grade["status"] == "ok"
    assert b.grade is not None and b.grade["status"] == "skipped"
```

- [ ] **Step 3: Run the new test to verify it fails**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_grader.py::test_grade_task_calls_extracted_grader_and_writes_extended_grade_json -v`
Expected: FAIL — `qdevbot.bench.grader` has no attribute `ExtractedGrader`.

- [ ] **Step 4: Update grader.py imports**

In `qdevbot/bench/grader.py`, replace the import block:

```python
try:
    from qdevbench.grading.extracted_grader import ExtractedGrader  # type: ignore[import-not-found]
except ImportError:
    ExtractedGrader = None  # type: ignore[assignment, misc]
```

If Step 1 revealed a different upstream symbol name, use that name everywhere instead of `ExtractedGrader`.

- [ ] **Step 5: Update grade.json schema**

In `qdevbot/bench/grader.py`, replace the body of `grade_task`:

```python
def grade_task(*, task_dir: Path, run_task_dir: Path, judge_model: str) -> dict:
    """Grade one task. Always writes grade.json (success or error). Never raises."""
    task_dir = Path(task_dir)
    run_task_dir = Path(run_task_dir)
    benchmark_path = task_dir / ".data" / "task.json"

    response_path = run_task_dir / "response.json"
    response_path.parent.mkdir(parents=True, exist_ok=True)
    response_path.write_text(json.dumps(_build_response_payload(run_task_dir)))

    grade_path = run_task_dir / "grade.json"
    if ExtractedGrader is None:
        grade = {
            "status": "error",
            "error": "ImportError: qdevbench is not installed (pip install qdevbot[bench])",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }
        grade_path.write_text(json.dumps(grade, indent=2))
        return grade
    try:
        grader = ExtractedGrader(api_key=os.getenv("OPENAI_API_KEY"), model=judge_model)
        result = grader.grade_response(
            response_path=response_path,
            benchmark_path=benchmark_path,
            model=judge_model,
        )
        grade = {
            "status": "ok",
            "total_score": float(result.total_score),
            "max_score": float(result.max_score),
            "percentage": float(result.percentage),
            "feedback": getattr(result, "overall_feedback", ""),
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
            "analyzer_path": str((run_task_dir / "analysis.md").relative_to(run_task_dir.parent.parent.parent))
                if (run_task_dir / "analysis.md").exists() else None,
            "stage_costs": {
                "analyzer_tokens": int(getattr(result, "analyzer_tokens", 0) or 0),
                "judge_tokens": int(getattr(result, "judge_tokens", 0) or 0),
                "analyzer_cost_usd": float(getattr(result, "analyzer_cost_usd", 0.0) or 0.0),
                "judge_cost_usd": float(getattr(result, "judge_cost_usd", 0.0) or 0.0),
            },
        }
    except Exception as exc:
        grade = {
            "status": "error",
            "error": f"{type(exc).__name__}: {exc}",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }

    grade_path.write_text(json.dumps(grade, indent=2))
    return grade
```

If Step 1 revealed that `grader.grade_response(...)` takes different kwargs or returns a result without the cost fields, adapt the call site and use `getattr` with defaults so missing attributes don't crash.

- [ ] **Step 5b: Update `grade_run` for task_root rename + seed-aware path**

Still in `qdevbot/bench/grader.py`, replace the body of `grade_run`:

```python
def grade_run(
    *,
    run_dir: Path,
    judge_model: str,
    only: list[str] | None = None,
) -> Manifest:
    """Grade every (task, seed) pair in a completed run. Returns the updated Manifest.

    Pairs with status `error` or `timeout` are skipped. Re-runs are
    idempotent: any prior grade.json is overwritten.
    """
    run_dir = Path(run_dir)
    manifest = Manifest.read(run_dir / "manifest.json")
    tier_dir = Path(manifest.task_root) / manifest.tier

    for row in manifest.tasks:
        if only and row.task_id not in only:
            continue
        run_task_dir = run_dir / "tasks" / row.task_id / f"seed-{row.seed}"
        if row.status in ("error", "timeout"):
            grade = {
                "status": "skipped",
                "reason": f"run did not complete (status={row.status})",
                "graded_at": _utc_iso(),
            }
            (run_task_dir / "grade.json").write_text(json.dumps(grade, indent=2))
        else:
            grade = grade_task(
                task_dir=tier_dir / row.task_id,
                run_task_dir=run_task_dir,
                judge_model=judge_model,
            )
        row.grade = grade

    manifest.write(run_dir / "manifest.json")
    return manifest
```

- [ ] **Step 6: Run all grader tests**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_grader.py -v`
Expected: all tests PASS.

- [ ] **Step 7: Commit**

```bash
git add qdevbot/bench/grader.py tests/test_bench_grader.py
git commit -m "feat(bench): swap to qdevbench two-stage ExtractedGrader; expand grade.json"
```

---

## Task 6b: Per-seed `summary/` retrieval module

**Why this task exists (added 2026-05-01 after upstream investigation):** Task 6 turned out to be interim. `qdevbench.grading.extracted_grader` exposes `ExtractedRunGrader` (not `ExtractedGrader`), and that class requires a `summary/` directory layout per run that we don't currently produce. qdevbench provides `qdevbench.extraction.ResultExtractor` which produces this layout from a single `agent_result.json` input file. Task 6b builds the translator that converts our per-seed artifacts (`result.json`, `agent.log`, `trace.jsonl`) into `agent_result.json` and delegates to `ResultExtractor`. Task 6c then swaps the grader to use the real `ExtractedRunGrader`.

**Files:**
- Create: `qdevbot/bench/retrieval.py`
- Create: `tests/test_bench_retrieval.py`

- [ ] **Step 1: Write failing test for build_agent_result**

Create `tests/test_bench_retrieval.py`:

```python
"""Tests for qdevbot.bench.retrieval — translates per-seed artifacts to
qdevbench's agent_result.json shape and produces summary/ via ResultExtractor."""
from __future__ import annotations
import json
from pathlib import Path
from unittest.mock import patch, MagicMock


def _make_seed_dir(tmp_path: Path) -> Path:
    """Build a fake seed-N/ dir with agent.log + trace.jsonl + result.json."""
    seed_dir = tmp_path / "tasks" / "QDB_X" / "seed-0"
    artifacts = seed_dir / "artifacts"
    artifacts.mkdir(parents=True)
    (artifacts / "result.json").write_text(json.dumps({
        "task_id": "QDB_X", "exit_code": 0,
        "duration_seconds": 12.5, "db_count": 1, "png_count": 1, "model": "test-model",
    }))
    (artifacts / "agent.log").write_text(json.dumps({
        "status": "completed",
        "response": "The R_xx feature near ν≈2 is field-dependent.",
    }))
    (seed_dir / "trace.jsonl").write_text(
        '{"type": "agent_start", "ts": 0}\n'
        '{"type": "tool_start", "name": "instrmcp", "ts": 1}\n'
        '{"type": "tool_end", "name": "instrmcp", "ts": 2}\n'
        '{"type": "message_end", "ts": 3}\n'
        '{"type": "agent_end", "ts": 4}\n'
    )
    return seed_dir


def test_build_agent_result_synthesizes_required_keys(tmp_path: Path):
    from qdevbot.bench.retrieval import build_agent_result
    seed_dir = _make_seed_dir(tmp_path)
    payload = build_agent_result(seed_dir, task_id="QDB_X", model="test-model")

    assert payload["task_id"] == "QDB_X"
    assert payload["agent_type"] == "qdevbot"
    assert payload["model"] == "test-model"
    assert payload["success"] is True
    assert "ν≈2" in payload["final_response"]
    assert payload["duration_seconds"] == 12.5
    # tool_calls_count counts tool_start events in trace
    assert payload["tool_calls_count"] == 1
    # turns counts message_end events
    assert payload["turns"] == 1
    # traces is the parsed trace event list
    assert isinstance(payload["traces"], list)
    assert payload["traces"][0]["type"] == "agent_start"


def test_build_agent_result_handles_missing_files(tmp_path: Path):
    from qdevbot.bench.retrieval import build_agent_result
    seed_dir = tmp_path / "empty"
    seed_dir.mkdir()
    payload = build_agent_result(seed_dir, task_id="QDB_E", model="m")
    # Missing result/log/trace → defaults, no crash
    assert payload["task_id"] == "QDB_E"
    assert payload["success"] is False         # default exit code is 1
    assert payload["final_response"] == ""
    assert payload["traces"] == []
    assert payload["duration_seconds"] == 0.0


def test_write_summary_writes_agent_result_and_calls_extractor(tmp_path: Path):
    """write_summary writes agent_result.json then invokes ResultExtractor.extract_run."""
    from qdevbot.bench.retrieval import write_summary
    seed_dir = _make_seed_dir(tmp_path)

    fake_extractor = MagicMock()
    fake_extractor.extract_run = MagicMock(return_value=None)
    with patch("qdevbot.bench.retrieval.ResultExtractor", return_value=fake_extractor):
        summary_path = write_summary(seed_dir, task_id="QDB_X", model="test-model")

    # agent_result.json was written
    agent_result_path = seed_dir / "agent_result.json"
    assert agent_result_path.exists()
    payload = json.loads(agent_result_path.read_text())
    assert payload["task_id"] == "QDB_X"

    # ResultExtractor.extract_run was called with the seed dir
    fake_extractor.extract_run.assert_called_once_with(seed_dir)

    # Returned path points at the (would-be) summary dir
    assert summary_path == seed_dir / "summary"


def test_write_summary_raises_when_qdevbench_unavailable(tmp_path: Path):
    """If qdevbench is not importable, write_summary raises ImportError clearly."""
    from qdevbot.bench.retrieval import write_summary
    seed_dir = _make_seed_dir(tmp_path)
    with patch("qdevbot.bench.retrieval.ResultExtractor", None):
        try:
            write_summary(seed_dir, task_id="QDB_X", model="m")
        except ImportError as exc:
            assert "qdevbench" in str(exc)
            return
    raise AssertionError("expected ImportError")
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_bench_retrieval.py -v`
Expected: ImportError on `qdevbot.bench.retrieval`.

- [ ] **Step 3: Implement retrieval.py**

Create `qdevbot/bench/retrieval.py`:

```python
"""Translate per-seed qdevbot artifacts into qdevbench's `summary/` layout.

qdevbench's `ExtractedRunGrader.grade_run(run_dir)` requires a `summary/`
subdir with at minimum `execution_summary.json` (with `task_id`) and
`final_response.md`. qdevbench's own `ResultExtractor.extract_run(run_dir)`
produces this layout from a single `agent_result.json` file. We synthesize
that JSON from our per-seed artifacts (`result.json` + `agent.log` +
`trace.jsonl`), then delegate to `ResultExtractor`.

This module is the bridge between qdevbot's per-seed output and qdevbench's
grading pipeline. Code analysis quality (Stage 1 of the two-stage grader)
is initially limited by what our trace events expose; richer code
extraction is a future improvement (Task 6d).
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

try:
    from qdevbench.extraction import ResultExtractor   # type: ignore[import-not-found]
except ImportError:
    ResultExtractor = None  # type: ignore[assignment, misc]


def _read_json_or(path: Path, default: dict) -> dict:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text())
    except (json.JSONDecodeError, OSError):
        return default


def _parse_trace(trace_path: Path) -> list[dict]:
    if not trace_path.exists():
        return []
    events: list[dict] = []
    for line in trace_path.read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return events


def _extract_final_response(agent_log_path: Path) -> str:
    """qdevbot -m mode writes JSON to stdout; pull the response field if present.

    Falls back to the raw log text if it doesn't parse as JSON or lacks a
    `response` key.
    """
    if not agent_log_path.exists():
        return ""
    text = agent_log_path.read_text()
    if not text.strip():
        return ""
    try:
        data = json.loads(text)
        if isinstance(data, dict) and "response" in data:
            return str(data["response"])
    except json.JSONDecodeError:
        pass
    return text


def build_agent_result(seed_run_dir: Path, *, task_id: str, model: str) -> dict[str, Any]:
    """Synthesize the agent_result.json shape qdevbench's extractor consumes.

    The shape mirrors qdevbench's expected schema (see
    qdevbench/extraction/extractor.py): task_id, agent_type, model, success,
    final_response, traces (list of event dicts), tool_calls_count, turns,
    duration_seconds, error.
    """
    seed_run_dir = Path(seed_run_dir)
    artifacts = seed_run_dir / "artifacts"
    result_data = _read_json_or(artifacts / "result.json", {})
    events = _parse_trace(seed_run_dir / "trace.jsonl")
    final_response = _extract_final_response(artifacts / "agent.log")

    return {
        "task_id": task_id,
        "agent_type": "qdevbot",
        "model": model,
        "success": int(result_data.get("exit_code", 1)) == 0,
        "final_response": final_response,
        "traces": events,
        "tool_calls_count": sum(1 for e in events if e.get("type") == "tool_start"),
        "turns": sum(1 for e in events if e.get("type") == "message_end"),
        "duration_seconds": float(result_data.get("duration_seconds", 0.0)),
        "error": result_data.get("error"),
    }


def write_summary(seed_run_dir: Path, *, task_id: str, model: str) -> Path:
    """Produce the per-seed `summary/` directory qdevbench's grader expects.

    Writes `agent_result.json` to `seed_run_dir`, then invokes
    `ResultExtractor.extract_run(seed_run_dir)` to populate `summary/`.

    Returns the path to the produced `summary/` directory.

    Raises ImportError if qdevbench is not installed.
    """
    seed_run_dir = Path(seed_run_dir)
    if ResultExtractor is None:
        raise ImportError("qdevbench is not installed (pip install qdevbot[bench])")

    payload = build_agent_result(seed_run_dir, task_id=task_id, model=model)
    (seed_run_dir / "agent_result.json").write_text(json.dumps(payload, indent=2))

    extractor = ResultExtractor()
    extractor.extract_run(seed_run_dir)
    return seed_run_dir / "summary"
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_bench_retrieval.py -v`
Expected: 4 PASS.

- [ ] **Step 5: Verify other bench tests still pass**

Run: `pytest tests/test_bench_*.py -v 2>&1 | tail -10`
Expected: 4 grader + 5 manifest + 8 runner + 4 retrieval = 21 PASS (assuming Task 4 added the parallel-seeds test). Plus instructions + traces tests = ~27 total.

- [ ] **Step 6: Commit**

```bash
git add qdevbot/bench/retrieval.py tests/test_bench_retrieval.py
git commit -m "feat(bench): retrieval module — synthesize qdevbench summary/ from per-seed artifacts"
```

---

## Task 6c: Switch grader to real `ExtractedRunGrader`

Replace the `LLMGrader as ExtractedGrader` alias with actual two-stage `ExtractedRunGrader.grade_run(seed_dir)`. Wire `write_summary()` from Task 6b into `grade_task` so the `summary/` is produced before grading. Map the resulting `GradeReport` to our `grade.json` schema.

**Files:**
- Modify: `qdevbot/bench/grader.py`
- Modify: `tests/test_bench_grader.py`

- [ ] **Step 1: Write failing test for ExtractedRunGrader call**

In `tests/test_bench_grader.py`, replace `test_grade_task_calls_extracted_grader_and_writes_extended_grade_json`:

```python
def test_grade_task_calls_extracted_run_grader_and_maps_grade_report(tmp_path: Path):
    """grade_task writes summary/ via retrieval, then calls ExtractedRunGrader.grade_run."""
    task_dir = _make_task_dir(tmp_path, "QDB_X")
    run_task_dir = tmp_path / "runtask" / "tasks" / "QDB_X" / "seed-0"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text(json.dumps({"response": "answer"}))

    # Mock GradeReport: 0-4 integer score, max=4
    fake_score = MagicMock(value=3, max=4)
    fake_feedback = MagicMock(overall="ok feedback")
    fake_report = MagicMock(score=fake_score, feedback=fake_feedback)

    fake_grader_instance = MagicMock()
    fake_grader_instance.grade_run.return_value = fake_report

    fake_summary_path = run_task_dir / "summary"
    with patch("qdevbot.bench.grader.write_summary", return_value=fake_summary_path) as ws, \
         patch("qdevbot.bench.grader.ExtractedRunGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="gpt-5.2")

    # write_summary was called with task_id (extracted from task.json) and a model string
    ws.assert_called_once()
    _, kwargs = ws.call_args
    assert kwargs["task_id"] == "QDB_X"

    # ExtractedRunGrader.grade_run called with run dir (seed dir)
    fake_grader_instance.grade_run.assert_called_once_with(run_task_dir)

    # GradeReport mapped to our grade.json schema
    assert grade["status"] == "ok"
    assert grade["total_score"] == 3.0
    assert grade["max_score"] == 4.0
    assert grade["percentage"] == 75.0
    assert grade["feedback"] == "ok feedback"
    assert grade["judge_model"] == "gpt-5.2"
```

Also update the other tests in `test_bench_grader.py`:
- `test_grade_task_records_error_on_grader_exception` — patch `qdevbot.bench.grader.ExtractedRunGrader` (not `ExtractedGrader`); side_effect on `grade_run`.
- `test_grade_task_records_error_when_qdevbench_unavailable` — patch `qdevbot.bench.grader.ExtractedRunGrader` to `None` AND `qdevbot.bench.grader.write_summary` to a no-op (since the import-error check comes from the grader, not retrieval).
- `test_grade_run_skips_error_status_tasks` — same patch target updates.

- [ ] **Step 2: Run new test to verify it fails**

Run: `pytest tests/test_bench_grader.py::test_grade_task_calls_extracted_run_grader_and_maps_grade_report -v`
Expected: FAIL — `qdevbot.bench.grader` has no `ExtractedRunGrader` (still the alias).

- [ ] **Step 3: Update grader.py imports**

In `qdevbot/bench/grader.py`, REPLACE the existing import block (the alias to `LLMGrader`):

```python
try:
    from qdevbench.grading.extracted_grader import ExtractedRunGrader   # type: ignore[import-not-found]
except ImportError:
    ExtractedRunGrader = None   # type: ignore[assignment, misc]

from .retrieval import write_summary
```

Remove the old `ExtractedGrader` alias and the now-stale comment block. Update the module docstring to reflect the real two-stage path.

- [ ] **Step 4: Rewrite `grade_task`**

Replace the body of `grade_task` in `qdevbot/bench/grader.py`:

```python
def grade_task(*, task_dir: Path, run_task_dir: Path, judge_model: str) -> dict:
    """Grade one (task, seed) end-to-end. Always writes grade.json. Never raises."""
    task_dir = Path(task_dir)
    run_task_dir = Path(run_task_dir)
    grade_path = run_task_dir / "grade.json"

    if ExtractedRunGrader is None:
        grade = {
            "status": "error",
            "error": "ImportError: qdevbench is not installed (pip install qdevbot[bench])",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }
        grade_path.write_text(json.dumps(grade, indent=2))
        return grade

    # Read task_id from the benchmark for the agent_result.json synthesis.
    task_json = json.loads((task_dir / ".data" / "task.json").read_text())
    task_id = task_json.get("id", task_dir.name)

    try:
        # Build summary/ via retrieval (writes agent_result.json + invokes ResultExtractor).
        write_summary(run_task_dir, task_id=task_id, model=judge_model)

        grader = ExtractedRunGrader(model=judge_model, api_key=os.getenv("OPENAI_API_KEY"))
        report = grader.grade_run(run_task_dir)

        score = float(report.score.value)
        max_score = float(report.score.max)
        grade = {
            "status": "ok",
            "total_score": score,
            "max_score": max_score,
            "percentage": (score / max_score * 100.0) if max_score else 0.0,
            "feedback": getattr(getattr(report, "feedback", None), "overall", ""),
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
            "analyzer_path": str((run_task_dir / "summary" / "technical_analysis.md")
                                 .relative_to(run_task_dir.parent.parent.parent))
                if (run_task_dir / "summary" / "technical_analysis.md").exists() else None,
        }
    except Exception as exc:
        grade = {
            "status": "error",
            "error": f"{type(exc).__name__}: {exc}",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }

    grade_path.write_text(json.dumps(grade, indent=2))
    return grade
```

Note: `stage_costs` field from Task 6 is removed — `ExtractedRunGrader` doesn't expose per-stage token/cost data on its `GradeReport`. If we want this later, we wrap the LLM gateway calls; for now drop the field.

- [ ] **Step 5: Run all grader tests**

Run: `pytest tests/test_bench_grader.py -v`
Expected: 4 PASS (with updated mocks).

- [ ] **Step 6: Verify other bench tests still pass**

Run: `pytest tests/test_bench_*.py -v 2>&1 | tail -10`
Expected: all bench tests green (5 manifest + 8 runner + 4 grader + 4 retrieval + others).

- [ ] **Step 7: Commit**

```bash
git add qdevbot/bench/grader.py tests/test_bench_grader.py
git commit -m "feat(bench): switch grader to qdevbench ExtractedRunGrader (real two-stage)"
```

---

## Task 7: Baseline auto-discovery module

New module `baseline.py` with `find_baseline_run(runs_root, current_task_set)` returning a run-id or `None`.

**Files:**
- Create: `qdevbot/bench/baseline.py`
- Create: `tests/test_bench_baseline.py`

- [ ] **Step 1: Write failing test for baseline auto-discovery**

Create `tests/test_bench_baseline.py`:

```python
"""Tests for qdevbot.bench.baseline."""
from __future__ import annotations
import json
from pathlib import Path

from qdevbot.bench.manifest import Manifest, TaskRow


def _make_run(runs_root: Path, run_id: str, *, finished: bool, tasks: list[TaskRow]) -> Path:
    rd = runs_root / run_id
    rd.mkdir(parents=True)
    m = Manifest(
        run_id=run_id, tier="silver", task_root="/repo/benchmark",
        qdevbot_commit=None, model="m",
        started_at="2026-05-01T00:00:00Z",
        finished_at="2026-05-01T01:00:00Z" if finished else None,
        parallel=1, seeds=1, note=None,
        tasks=tasks,
    )
    m.write(rd / "manifest.json")
    return rd


def _ok_grade() -> dict:
    return {"status": "ok", "total_score": 3.0, "max_score": 4.0, "percentage": 75.0,
            "judge_model": "gpt-5.2", "graded_at": "2026-05-01T00:00:00Z"}


def test_baseline_picks_most_recent_qualifying_run(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run

    runs_root = tmp_path / "runs"
    runs_root.mkdir()

    # Run 1: older, all tasks present + smoke_pass + ok grade + finished. Qualifies.
    _make_run(runs_root, "run_2026-04-30_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])

    # Run 2: newer, all tasks present + smoke_pass + ok grade + finished. Qualifies and is more recent.
    _make_run(runs_root, "run_2026-05-01_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])

    chosen = find_baseline_run(runs_root, {"A"})
    assert chosen == "run_2026-05-01_120000_silver"


def test_baseline_skips_unfinished_runs(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run

    runs_root = tmp_path / "runs"
    runs_root.mkdir()

    _make_run(runs_root, "run_2026-04-30_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])
    _make_run(runs_root, "run_2026-05-01_120000_silver", finished=False, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])

    # Newer run is not finished → falls back to older one.
    assert find_baseline_run(runs_root, {"A"}) == "run_2026-04-30_120000_silver"


def test_baseline_skips_runs_missing_required_task(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run

    runs_root = tmp_path / "runs"
    runs_root.mkdir()

    # Older run has both A and B graded.
    _make_run(runs_root, "run_2026-04-30_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
        TaskRow(task_id="B", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])
    # Newer run only has A.
    _make_run(runs_root, "run_2026-05-01_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="smoke_pass", reward=1, duration_seconds=1.0,
                exit_code=0, db_count=1, png_count=0, trace_path=None, grade=_ok_grade()),
    ])

    # Current task set is {A, B}; newer run lacks B → falls back to older.
    assert find_baseline_run(runs_root, {"A", "B"}) == "run_2026-04-30_120000_silver"


def test_baseline_returns_none_when_no_run_qualifies(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run

    runs_root = tmp_path / "runs"
    runs_root.mkdir()

    # All seeds errored — no graded ok seeds.
    _make_run(runs_root, "run_2026-05-01_120000_silver", finished=True, tasks=[
        TaskRow(task_id="A", seed=0, status="error", reward=0, duration_seconds=0.0,
                exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
    ])

    assert find_baseline_run(runs_root, {"A"}) is None


def test_baseline_returns_none_when_runs_root_does_not_exist(tmp_path: Path):
    from qdevbot.bench.baseline import find_baseline_run
    assert find_baseline_run(tmp_path / "missing", {"A"}) is None
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_baseline.py -v`
Expected: all FAIL with ImportError on `qdevbot.bench.baseline`.

- [ ] **Step 3: Implement baseline.py**

Create `qdevbot/bench/baseline.py`:

```python
"""Baseline auto-discovery for `qdevbot-bench checkpoint`.

Picks the most recent qualifying run from a runs root. A run qualifies if:
  1. Every task in `current_task_set` is present in the run's manifest.
  2. For every such task, at least one seed has status=smoke_pass AND grade.status=ok.
  3. The run's manifest finished_at is set (run wasn't aborted).
"""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from .manifest import Manifest


def find_baseline_run(runs_root: Path, current_task_set: set[str]) -> Optional[str]:
    """Return the run_id of the most recent qualifying baseline, or None."""
    runs_root = Path(runs_root)
    if not runs_root.exists():
        return None

    candidates: list[tuple[str, Manifest]] = []
    for run_dir in sorted(runs_root.iterdir(), reverse=True):
        if not run_dir.is_dir():
            continue
        manifest_path = run_dir / "manifest.json"
        if not manifest_path.exists():
            continue
        try:
            m = Manifest.read(manifest_path)
        except (KeyError, TypeError, ValueError):
            # Old-format manifest without required fields → not a candidate.
            continue
        if m.finished_at is None:
            continue
        present_tasks = {r.task_id for r in m.tasks}
        if not current_task_set.issubset(present_tasks):
            continue
        # For each required task, at least one seed must be smoke_pass + ok-graded.
        ok_per_task = {tid: False for tid in current_task_set}
        for r in m.tasks:
            if r.task_id not in current_task_set:
                continue
            if r.status == "smoke_pass" and r.grade and r.grade.get("status") == "ok":
                ok_per_task[r.task_id] = True
        if all(ok_per_task.values()):
            candidates.append((run_dir.name, m))

    if not candidates:
        return None
    # Sorted by reverse name above; run_ids encode timestamps so name-sort = time-sort.
    return candidates[0][0]
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_baseline.py -v`
Expected: all 5 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/baseline.py tests/test_bench_baseline.py
git commit -m "feat(bench): baseline auto-discovery (find_baseline_run)"
```

---

## Task 8: Compare module — manifest diff + markdown rendering

New module `compare.py` exposing `compare_runs(runA, runB)` returning a structured comparison dict, and `render_markdown(comparison)` returning a markdown string.

**Files:**
- Create: `qdevbot/bench/compare.py`
- Create: `tests/test_bench_compare.py`

- [ ] **Step 1: Write failing test for compare_runs and render_markdown**

Create `tests/test_bench_compare.py`:

```python
"""Tests for qdevbot.bench.compare."""
from __future__ import annotations
from pathlib import Path

from qdevbot.bench.manifest import Manifest, TaskRow


def _ok_grade(score: float) -> dict:
    return {"status": "ok", "total_score": score, "max_score": 4.0,
            "percentage": (score / 4.0) * 100, "judge_model": "gpt-5.2",
            "graded_at": "2026-05-01T00:00:00Z"}


def _make_run(tmp_path: Path, run_id: str, *, scores_per_task: dict[str, list[float | None]],
              note: str | None = None, model: str = "gpt-5.4",
              qdevbot_commit: str = "abc1234") -> Path:
    rd = tmp_path / run_id
    rd.mkdir(parents=True)
    rows: list[TaskRow] = []
    for tid, scores in scores_per_task.items():
        for seed, score in enumerate(scores):
            rows.append(TaskRow(
                task_id=tid, seed=seed,
                status="smoke_pass" if score is not None else "error",
                reward=1 if score is not None else 0,
                duration_seconds=10.0, exit_code=0,
                db_count=1, png_count=1, trace_path=None,
                grade=_ok_grade(score) if score is not None else None,
            ))
    m = Manifest(
        run_id=run_id, tier="silver", task_root="/repo/benchmark",
        qdevbot_commit=qdevbot_commit, model=model,
        started_at="2026-05-01T00:00:00Z", finished_at="2026-05-01T01:00:00Z",
        parallel=1, seeds=len(next(iter(scores_per_task.values()))),
        note=note, tasks=rows,
    )
    m.write(rd / "manifest.json")
    return rd


def test_compare_runs_per_task_aggregates(tmp_path: Path):
    from qdevbot.bench.compare import compare_runs

    a = _make_run(tmp_path, "runA",
                  scores_per_task={"QDB_X": [2.0, 3.0, 3.0]},  # mean 2.67
                  note="baseline")
    b = _make_run(tmp_path, "runB",
                  scores_per_task={"QDB_X": [3.0, 4.0, 3.0]},  # mean 3.33
                  note="after sem_search")

    cmp_ = compare_runs(a, b)
    assert cmp_["runA"]["run_id"] == "runA"
    assert cmp_["runB"]["run_id"] == "runB"
    assert cmp_["runA"]["note"] == "baseline"
    assert cmp_["runB"]["note"] == "after sem_search"

    rows = cmp_["rows"]
    assert len(rows) == 1
    row = rows[0]
    assert row["task_id"] == "QDB_X"
    assert row["mean_a"] == 2.667
    assert row["mean_b"] == 3.333
    assert row["delta"] == 0.667
    assert row["smoke_a"] == "3/3"
    assert row["smoke_b"] == "3/3"

    assert cmp_["summary"]["mean_a"] == 2.667
    assert cmp_["summary"]["mean_b"] == 3.333
    assert cmp_["summary"]["delta"] == 0.667


def test_compare_runs_handles_partially_failed_seeds(tmp_path: Path):
    from qdevbot.bench.compare import compare_runs

    a = _make_run(tmp_path, "runA",
                  scores_per_task={"QDB_X": [2.0, None, 3.0]})  # 1 seed errored
    b = _make_run(tmp_path, "runB",
                  scores_per_task={"QDB_X": [3.0, 3.0, 3.0]})

    cmp_ = compare_runs(a, b)
    row = cmp_["rows"][0]
    assert row["mean_a"] == 2.5  # mean over 2 graded seeds
    assert row["smoke_a"] == "2/3"
    assert row["smoke_b"] == "3/3"


def test_render_markdown_emits_table_and_summary(tmp_path: Path):
    from qdevbot.bench.compare import compare_runs, render_markdown

    a = _make_run(tmp_path, "runA", scores_per_task={"QDB_X": [2.0, 3.0, 3.0]}, note="baseline")
    b = _make_run(tmp_path, "runB", scores_per_task={"QDB_X": [3.0, 4.0, 3.0]}, note="after sem_search")
    cmp_ = compare_runs(a, b)
    md = render_markdown(cmp_)

    assert "# Bench compare" in md
    assert "runA" in md and "runB" in md
    assert "baseline" in md
    assert "after sem_search" in md
    assert "| QDB_X |" in md
    assert "+0.67" in md or "**+0.67**" in md   # delta formatting
    assert "Mean across tasks" in md
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_compare.py -v`
Expected: all FAIL with ImportError on `qdevbot.bench.compare`.

- [ ] **Step 3: Implement compare.py**

Create `qdevbot/bench/compare.py`:

```python
"""Manifest-vs-manifest comparison and markdown rendering for `bench compare`."""
from __future__ import annotations

from pathlib import Path
from statistics import mean
from typing import Optional

from .manifest import Manifest, TaskRow


def _round3(x: float) -> float:
    return round(x, 3)


def _seed_score(row: TaskRow) -> Optional[float]:
    """Return graded total_score if smoke_pass + grade.status=ok; else None."""
    if row.status != "smoke_pass":
        return None
    g = row.grade
    if not g or g.get("status") != "ok":
        return None
    s = g.get("total_score")
    return float(s) if s is not None else None


def _task_aggregate(rows: list[TaskRow]) -> dict:
    """Return {mean: float|None, smoke_str: 'K/N'} for one task's seeds."""
    scores = [s for s in (_seed_score(r) for r in rows) if s is not None]
    smoke_passes = sum(1 for r in rows if r.status == "smoke_pass")
    return {
        "mean": _round3(mean(scores)) if scores else None,
        "smoke_str": f"{smoke_passes}/{len(rows)}",
    }


def _format_delta(delta: float) -> str:
    sign = "+" if delta >= 0 else ""
    body = f"{sign}{delta:.2f}"
    return f"**{body}**" if abs(delta) >= 1.0 else body


def compare_runs(run_a_dir: Path, run_b_dir: Path) -> dict:
    """Build a structured comparison of two runs."""
    run_a_dir = Path(run_a_dir)
    run_b_dir = Path(run_b_dir)
    a = Manifest.read(run_a_dir / "manifest.json")
    b = Manifest.read(run_b_dir / "manifest.json")

    tasks = sorted({t.task_id for t in a.tasks} | {t.task_id for t in b.tasks})

    rows = []
    means_a, means_b = [], []
    for tid in tasks:
        rows_a = [r for r in a.tasks if r.task_id == tid]
        rows_b = [r for r in b.tasks if r.task_id == tid]
        agg_a = _task_aggregate(rows_a)
        agg_b = _task_aggregate(rows_b)
        delta = None
        if agg_a["mean"] is not None and agg_b["mean"] is not None:
            delta = _round3(agg_b["mean"] - agg_a["mean"])
            means_a.append(agg_a["mean"])
            means_b.append(agg_b["mean"])
        rows.append({
            "task_id": tid,
            "mean_a": agg_a["mean"],
            "mean_b": agg_b["mean"],
            "delta": delta,
            "smoke_a": agg_a["smoke_str"],
            "smoke_b": agg_b["smoke_str"],
        })

    summary_mean_a = _round3(mean(means_a)) if means_a else None
    summary_mean_b = _round3(mean(means_b)) if means_b else None
    summary_delta = _round3(summary_mean_b - summary_mean_a) if (means_a and means_b) else None

    smoke_a_total = sum(1 for r in a.tasks if r.status == "smoke_pass")
    smoke_b_total = sum(1 for r in b.tasks if r.status == "smoke_pass")

    return {
        "runA": {"run_id": a.run_id, "model": a.model,
                 "qdevbot_commit": a.qdevbot_commit, "seeds": a.seeds, "note": a.note},
        "runB": {"run_id": b.run_id, "model": b.model,
                 "qdevbot_commit": b.qdevbot_commit, "seeds": b.seeds, "note": b.note},
        "rows": rows,
        "summary": {
            "mean_a": summary_mean_a,
            "mean_b": summary_mean_b,
            "delta": summary_delta,
            "smoke_a_total": smoke_a_total,
            "smoke_b_total": smoke_b_total,
            "task_count_a": len(a.tasks),
            "task_count_b": len(b.tasks),
        },
    }


def render_markdown(comparison: dict) -> str:
    """Render compare_runs() output as a markdown report."""
    a, b, rows, s = comparison["runA"], comparison["runB"], comparison["rows"], comparison["summary"]

    def header_line(label: str, run: dict) -> str:
        commit = (run["qdevbot_commit"] or "?")[:7]
        note = f' — note: "{run["note"]}"' if run["note"] else ""
        return f'- {label}: `{run["run_id"]}` ({run["model"]}, harness {commit}, seeds={run["seeds"]}){note}'

    lines = [
        "# Bench compare",
        "",
        header_line("runA", a),
        header_line("runB", b),
        "",
        "| task | runA score | runB score | Δ | smoke A | smoke B |",
        "|---|---|---|---|---|---|",
    ]
    for row in rows:
        ma = f'{row["mean_a"]:.2f}' if row["mean_a"] is not None else "—"
        mb = f'{row["mean_b"]:.2f}' if row["mean_b"] is not None else "—"
        delta = _format_delta(row["delta"]) if row["delta"] is not None else "—"
        lines.append(f'| {row["task_id"]} | {ma} | {mb} | {delta} | {row["smoke_a"]} | {row["smoke_b"]} |')
    lines.append("")

    if s["mean_a"] is not None and s["mean_b"] is not None:
        lines.append(
            f'Mean across tasks: {s["mean_a"]:.2f} → {s["mean_b"]:.2f} '
            f'({_format_delta(s["delta"])}), '
            f'smoke pass-rate: {s["smoke_a_total"]}/{s["task_count_a"]} → '
            f'{s["smoke_b_total"]}/{s["task_count_b"]}.'
        )
    else:
        lines.append("Mean across tasks: insufficient graded data on one side.")
    return "\n".join(lines) + "\n"
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_compare.py -v`
Expected: all 3 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/compare.py tests/test_bench_compare.py
git commit -m "feat(bench): compare module — per-task aggregates + markdown rendering"
```

---

## Task 9: CLI — `compare` subcommand

Wire `compare_runs` + `render_markdown` into a new CLI subcommand.

**Files:**
- Modify: `qdevbot/bench/cli.py`

- [ ] **Step 1: Add `cmd_compare` function**

In `qdevbot/bench/cli.py`, add this function alongside the other `cmd_*` functions:

```python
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
```

- [ ] **Step 2: Wire it into `build_parser`**

In `qdevbot/bench/cli.py`, in `build_parser()`, after the `pp = sub.add_parser("report", ...)` block, add:

```python
    pc = sub.add_parser("compare", parents=[common])
    pc.add_argument("run_a")
    pc.add_argument("run_b")
    pc.set_defaults(func=cmd_compare)
```

- [ ] **Step 3: Smoke-test the new subcommand surface**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && python -m qdevbot.bench.cli compare --help`
Expected: prints argparse help showing `run_a` and `run_b` positional args.

- [ ] **Step 4: Commit**

```bash
git add qdevbot/bench/cli.py
git commit -m "feat(bench): qdevbot-bench compare <runA> <runB>"
```

---

## Task 10: CLI — `checkpoint` subcommand

The hill-climb entry point. Wires baseline auto-discovery + `run` + `grade` + `compare` into one command.

**Files:**
- Modify: `qdevbot/bench/cli.py`

- [ ] **Step 1: Add `cmd_checkpoint` function**

In `qdevbot/bench/cli.py`, add alongside the other `cmd_*` functions:

```python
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
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", model)
    note = getattr(args, "note", None)

    tier = "silver"
    task_ids = _list_tasks(task_root / tier)
    if not task_ids:
        print(f"No tasks found in {task_root / tier}", file=sys.stderr)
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

    print("[checkpoint] grading…")
    grade_run(run_dir=runs_root / manifest.run_id, judge_model=judge_model)

    if args.no_compare:
        return 0

    baseline_id = args.baseline or find_baseline_run(runs_root, set(task_ids))
    if baseline_id is None:
        print("\n[checkpoint] no baseline found — this run becomes the baseline.")
        return 0

    md = render_markdown(compare_runs(runs_root / baseline_id, runs_root / manifest.run_id))
    sys.stdout.write("\n" + md)
    (runs_root / manifest.run_id / "comparison.md").write_text(md)
    return 0
```

- [ ] **Step 2: Wire `checkpoint` into `build_parser`**

In `qdevbot/bench/cli.py`, in `build_parser()`, after the `pi = sub.add_parser("init")` block, add:

```python
    pck = sub.add_parser("checkpoint", parents=[common])
    pck.add_argument("--seeds", type=int, help="seeds per task (default 3)")
    pck.add_argument("--parallel", type=int)
    pck.add_argument("--timeout-sec", dest="timeout_sec", type=int)
    pck.add_argument("--model")
    pck.add_argument("--judge-model", dest="judge_model")
    pck.add_argument("--baseline", help="run_id to compare against (default: auto-discover)")
    pck.add_argument("--no-compare", action="store_true", help="skip the comparison step")
    pck.add_argument("--note", help="free-text note stored in manifest")
    pck.set_defaults(func=cmd_checkpoint)
```

- [ ] **Step 3: Smoke-test `--help`**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && python -m qdevbot.bench.cli checkpoint --help`
Expected: prints all the flags, including `--baseline`, `--no-compare`, `--note`, `--seeds`.

- [ ] **Step 4: Commit**

```bash
git add qdevbot/bench/cli.py
git commit -m "feat(bench): qdevbot-bench checkpoint — hill-climb entry point"
```

---

## Task 11: Documentation updates

Update the bench and docker READMEs for the new defaults; remove sister-repo prerequisites; document the new commands.

**Files:**
- Modify: `qdevbot/bench/README.md`
- Modify: `docker/README.md`
- Modify: `TODO.md`

- [ ] **Step 1: Update `qdevbot/bench/README.md`**

Open `qdevbot/bench/README.md`. Replace the "Prerequisites" section to remove the sister-repo task path requirement (keep `qdevbench-sidecar-base` image; that's still needed). Replace the "Quick start" section:

```markdown
## Quick start

```bash
qdevbot-bench init                                          # write defaults to ~/.qdevbot/bench.json
qdevbot-bench list --tier silver                            # list in-repo silver tasks
qdevbot-bench checkpoint --note "baseline before X"         # run all in-repo silver × 3 seeds, grade, compare
qdevbot-bench compare <runA> <runB>                         # diff two completed runs
qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG       # run one task only (no grading)
qdevbot-bench grade <run-id>                                # grade a completed run
qdevbot-bench report <run-id>                               # markdown summary of one run
```
```

Add a new section after "Quick start":

```markdown
## Hill-climb workflow

`qdevbot-bench checkpoint` is the intended entry point for evaluating harness changes:

1. Make a harness change (new tool, prompt edit, dep upgrade).
2. Run `qdevbot-bench checkpoint --note "what you changed"`.
3. Read the markdown comparison printed at the end (and saved to `~/.qdevbot/bench/runs/<run-id>/comparison.md`).
4. The baseline is auto-discovered: most recent run that grades all tasks in the current set.
```

Update the "Run output layout" tree to show seed subdirs:

```
~/.qdevbot/bench/runs/<run-id>/
├── manifest.json
├── batch.log
├── comparison.md   (only when checkpoint discovered a baseline)
└── tasks/<task-id>/seed-<n>/
    ├── instruction.md
    ├── agent_memory.md
    ├── reward.txt
    ├── result.json
    ├── agent.log
    ├── trace.jsonl
    ├── grade.json     (after `bench grade` or `checkpoint`)
    └── artifacts/     (.db, .png, .ipynb)
```

Update the "Manifest schema" section to list new fields (`task_root`, `seeds`, `note`, `TaskRow.seed`) and removed fields (`qdevbench_root`, `qdevbench_commit`).

Update the "Configuration precedence" line to reference `QDEVBOT_TASK_ROOT` instead of `QDEVBENCH_ROOT`.

- [ ] **Step 2: Update `docker/README.md`**

In `docker/README.md`, update the Phase 28 section:
- Remove the line about needing `~/Documents/GitHub/qdevbench` for tasks.
- Note that grading still needs `pip install qdevbench` (sister repo on PATH for the grader's import).

- [ ] **Step 3: Add Phase 5 entry to TODO.md**

In `TODO.md`, append at the end:

```markdown
## Phase 5 — In-repo silver eval harness (2026-05-01)

Spec: `docs/superpowers/specs/2026-05-01-in-repo-silver-eval-harness-design.md`
Plan: `docs/superpowers/plans/2026-05-01-in-repo-silver-eval-harness.md`

- [ ] Manifest schema: TaskRow.seed; task_root rename; drop qdevbench_root/qdevbench_commit; resume_filter keyed on (task_id, seed).
- [ ] `.eval-meta.yaml` for QDB_11I1RKMGG.
- [ ] CLI: drop `--qdevbench-root`, add `--task-root`, default `--seeds 3`.
- [ ] Runner: iterate seeds × tasks, write to `seed-<n>/` subdirs.
- [ ] `docker/run.sh` repointed at `<repo>/benchmark/silver/`.
- [ ] Grader swap: LLMGrader → ExtractedGrader; expanded grade.json (`analyzer_path`, `stage_costs`).
- [ ] `baseline.py`: auto-discover most recent qualifying run.
- [ ] `compare.py`: per-task aggregates + markdown rendering.
- [ ] CLI: `qdevbot-bench compare`.
- [ ] CLI: `qdevbot-bench checkpoint` (hill-climb entry point).
- [ ] Docs: bench/README + docker/README updated.
- [ ] End-to-end smoke (manual): `qdevbot-bench checkpoint --seeds 1` against QDB_11I1RKMGG.
- [ ] PRD candidates filed against qdevbench as we hit them (see spec section).
```

- [ ] **Step 4: Verify all docs render**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && head -60 qdevbot/bench/README.md`
Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && tail -20 TODO.md`
Expected: no broken markdown, all sections render cleanly.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/README.md docker/README.md TODO.md
git commit -m "docs(bench): update for in-repo eval harness, checkpoint workflow"
```

---

## Task 12: End-to-end smoke verification (manual)

A real run of the full pipeline against the only in-repo task. Verifies the docker entrypoint, task lookup, runner, grader, baseline (none on first run), and compare flow end-to-end.

This task is **manual** — agentic workers should pause and ask the user to run it, since it requires Docker, the sidecar image, and live LLM credentials.

**Files:** none modified.

- [ ] **Step 1: Verify all unit tests pass**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_*.py -v 2>&1 | tail -20`
Expected: all bench tests PASS (≥5 manifest, ≥4 runner, ≥4 grader, ≥5 baseline, ≥3 compare = ≥21 tests).

- [ ] **Step 2: Verify `qdevbot-bench list --tier silver` finds the task**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && python -m qdevbot.bench.cli list --tier silver`
Expected: prints `QDB_11I1RKMGG`. No errors about missing flags or sister-repo paths.

- [ ] **Step 3: Manual end-to-end run (asks the user)**

Ask the user:

> The unit tests are green. To verify the full pipeline end-to-end, please run:
>
> ```bash
> cd /Users/caijiaqi/Documents/GitHub/qdevBot
> pip install -e qdevbot[bench]
> qdevbot-bench checkpoint --seeds 1 --note "phase 5 smoke"
> ```
>
> Expected (~10–15 min wall time):
> - Docker compose builds, sidecar comes up healthy, agent runs to completion.
> - `~/.qdevbot/bench/runs/<run-id>/manifest.json` exists with one row (`QDB_11I1RKMGG/seed-0`, status `smoke_pass` or `smoke_fail`).
> - `tasks/QDB_11I1RKMGG/seed-0/grade.json` exists with either `status=ok` (and `total_score`, `stage_costs`) or `status=error` (with the qdevbench-side reason).
> - Output ends with "no baseline found — this run becomes the baseline."
>
> If grading fails with `ImportError: ExtractedGrader`, capture the actual upstream symbol name and report back — Task 6 may need to use a different name.

- [ ] **Step 4: Mark Phase 5 complete in TODO.md once smoke passes**

In `TODO.md`, mark each Phase 5 item `- [x]`.

- [ ] **Step 5: Commit**

```bash
git add TODO.md
git commit -m "chore: mark Phase 5 — In-repo silver eval harness complete"
```

---

## Self-Review Checklist (run after all tasks)

- All bench unit tests green: `pytest tests/test_bench_*.py -v`
- `python -m qdevbot.bench.cli --help` lists `checkpoint` and `compare` subcommands
- `python -m qdevbot.bench.cli list --tier silver` returns `QDB_11I1RKMGG`
- No remaining references to `qdevbench_root`, `QDEVBENCH_ROOT`, or `--qdevbench-root` in `qdevbot/bench/` or `tests/`:
  ```bash
  grep -RIn 'qdevbench_root\|QDEVBENCH_ROOT\|--qdevbench-root' qdevbot/ tests/ docker/ docs/superpowers/specs/2026-05-01* docs/superpowers/plans/2026-05-01* 2>/dev/null
  ```
  Expected: only spec/plan files reference these (in the "removed" / "PRD candidates" context); no live code references.
- `docker/run.sh` smoke target points at `benchmark/silver/QDB_11I1RKMGG`, not the sister repo.
- `benchmark/silver/QDB_11I1RKMGG/.eval-meta.yaml` exists and is valid YAML.
