# Systematic silver benchmark — design

**Status:** draft
**Date:** 2026-05-02
**Builds on:** `2026-05-01-in-repo-silver-eval-harness-design.md` (single-task harness, manifest, grader, `qdevbot-bench checkpoint`)

## Goal

Get a first systematic benchmark score for qdevbot across the **full 50-task qdevbench silver tier**, with cross-harness reference grades joined into the report.

Today: 1 silver task (`QDB_11I1RKMGG`) is imported and the existing `qdevbot-bench checkpoint` runs it end-to-end in Docker. We want the same flow over all 50 tasks, with as little new infrastructure as possible.

## Non-goals

- Multi-model sweeps. This benchmark uses qdevbot's current default model (`custom-openai/gpt-5.4`); model comparisons are a follow-up.
- Statistical robustness via multiple seeds. First pass is `seeds=1` for wall-time reasons; once we know which tasks reliably finish, a future run can crank seeds up.
- Workarounds for upstream qdevbench bugs. Per project memory (`feedback_qdevbench_upstream_issues.md`), broken upstream tasks get filed as GitHub issues against qdevbench, never papered over with shims here.

## Decisions made during brainstorming

| Question | Choice |
|---|---|
| Import method | Bulk script + auto-stub `.eval-meta.yaml`. Re-runnable. Hand-curated `.eval-meta.yaml` files preserved. |
| Run scale | 1 seed × all 50 tasks (smoke pass). |
| Parallelism | 4 parallel slots. |
| Storage | Selective git: commit `task.json`, station.yaml, task.ipynb, generations/ (small files), `.eval-meta.yaml`, CSVs ≤1 MB. Gitignore CSVs >1 MB under `.data/`. |
| Data fetch | `qdevbot-bench fetch-data` from `QDEVBENCH_ROOT` (defaults to `~/Documents/GitHub/qdevbench`). |
| Cross-harness comparison | Yes, side-by-side per task. Joined into the existing `comparison.md` report. |

## Architecture

Three new modules under `qdevbot/bench/`, plus updates to `cli.py` and `compare.py`. The existing `runner.py`, `manifest.py`, `grader.py`, `instructions.py` are untouched.

```
qdevbot/bench/
  importer.py        # NEW — bulk import of silver tasks from upstream
  fetcher.py         # NEW — copy heavy gitignored CSVs from upstream
  cross_harness.py   # NEW — load qdevbench reference grades, join into report
  cli.py             # UPDATED — 3 new subcommands; --cross-harness flag on `checkpoint` and `report`
  compare.py         # UPDATED — cross-harness column in markdown table
```

### Data flow

1. **One-time import** — `qdevbot-bench import-silver`
   - Reads `<QDEVBENCH_ROOT>/benchmark_silver/`.
   - Copies all 49 missing tasks into `benchmark/silver/`, skipping files >1 MB under `.data/` and any `__pycache__/` dirs.
   - Writes `.eval-meta.yaml` for each new task (auto-stub, see schema below).
   - Updates `.gitignore` allowlist for any small CSVs (≤1 MB) that should be committed.
2. **Per-machine fetch** — `qdevbot-bench fetch-data`
   - Walks `benchmark/silver/`, finds expected CSVs from `station.yaml` `data_file:` and `generations/devices/*/spec.json`.
   - Copies any missing CSV from `<QDEVBENCH_ROOT>/benchmark_silver/<id>/.data/<basename>`.
3. **Run + grade + report** — `qdevbot-bench checkpoint --seeds 1 --parallel 4 --cross-harness`
   - Pre-flight `fetch-data --check`; abort if anything missing.
   - Existing `run_batch` (4 worker threads, slot queue, Docker per task).
   - Existing grader (LLM judge, default `gpt-5.2`).
   - New cross-harness join → `comparison.md` + `cross_harness.json`.

## Component 1 — `importer.py` and `import-silver` command

### CLI

```
qdevbot-bench import-silver [--qdevbench-root PATH] [--dry-run] [--force]
```

- `--qdevbench-root PATH` — overrides `QDEVBENCH_ROOT` env var, defaults to `~/Documents/GitHub/qdevbench`.
- `--dry-run` — print plan, modify nothing.
- `--force` — re-import tasks that already exist (overwriting non-meta files; `.eval-meta.yaml` still preserved).

### Behavior

1. Resolve `QDEVBENCH_ROOT`. Fail if `<root>/benchmark_silver/` doesn't exist.
2. List `<root>/benchmark_silver/QDB_*/` directories.
3. For each task:
   - **Skip** if `benchmark/silver/<id>/` exists and `--force` not set.
   - **Validate** upstream `.data/task.json` exists and parses as JSON. If not, log to `Upstream issues to file` and skip.
   - **Copy** the tree into `benchmark/silver/<id>/`, omitting:
     - Any `*.csv` under `.data/` strictly larger than `1_048_576` bytes (1 MiB; files at exactly 1 MiB are committed).
     - Any `__pycache__/` directory.
   - **Write** `.eval-meta.yaml` if missing — never overwrite (preserves the hand-curated QDB_11I1RKMGG one).
   - **Update** `.gitignore` allowlist for each CSV ≤1 MB now present locally.
4. Print summary block:
   ```
   ## Imported
   - QDB_1Y32UGYAL ... (40 more)

   ## Skipped (already present)
   - QDB_11I1RKMGG (preserved hand-curated .eval-meta.yaml)

   ## Upstream issues to file
   - QDB_XXXXX: missing .data/task.json
   ```

### `.eval-meta.yaml` auto-stub schema

```yaml
added_at: 2026-05-02
added_in_commit: <upstream qdevbench HEAD sha at import time>
added_because: |
  Bulk import of qdevbench silver tier for systematic benchmarking.
  See docs/superpowers/specs/2026-05-02-systematic-silver-benchmark-design.md.
exercises: []   # populated later by hand if useful for filtering
```

Why this shape:
- `added_in_commit` makes the import reproducible — we know which upstream version we're testing against.
- Empty `exercises: []` invites hand-curation later but doesn't block import.
- Multi-line `added_because` matches the existing convention.

### `.gitignore` strategy

Add to `.gitignore`:

```
# Heavy benchmark data — fetched on demand via `qdevbot-bench fetch-data`.
benchmark/silver/*/.data/*.csv
```

Then maintain an allowlist of small CSVs (≤1 MB), one `!` line per file, regenerated by `import-silver`. Example:

```
!benchmark/silver/QDB_11I1RKMGG/.data/QDB-11I1RKMGG_panel_a.csv
!benchmark/silver/QDB_3S2OK4481/.data/QDB-3S2OK4481_xxx.csv
```

This keeps the repo small (~10 MB instead of 142 MB), commits the small CSVs that fit comfortably in git, and makes the heavy ones (3 files: 46 MB + 42 MB + 28 MB) explicit fetch-time dependencies.

## Component 2 — `fetcher.py` and `fetch-data` command

### CLI

```
qdevbot-bench fetch-data [--qdevbench-root PATH] [--task TASK_ID] [--check]
```

- `--qdevbench-root PATH` — same as importer.
- `--task QDB_XXX` — scope to one task for debugging.
- `--check` — report what would be fetched without copying. Exit 1 if anything missing — useful as pre-flight in CI.

### Behavior

1. For each task in `benchmark/silver/QDB_*/`, scan for required data files. Two sources of truth:
   - `station.yaml` — `data_file:` field (relative path under task dir).
   - `generations/devices/*/spec.json` — `data_file` field (note: may have absolute paths from upstream author's machine; we keep only the basename).
2. For each expected `.data/<basename>` not present locally:
   - Copy from `<QDEVBENCH_ROOT>/benchmark_silver/<id>/.data/<basename>`.
   - If source missing too, log to `Upstream issues to file`.
3. Report:
   ```
   Fetched: 3 files (116 MB)
   Already present: 47
   Missing upstream: 0
   ```

### Runner pre-flight

`runner.run_one_task` already validates `.data/task.json` exists. We extend this to also validate the data CSV referenced by `station.yaml`. If missing, set `status = "error"` with message `"data file not present — run qdevbot-bench fetch-data"`. This avoids wasting Docker cycles.

`cli.cmd_checkpoint` adds an early call to `fetcher.check_all()`. If anything missing:

```
[checkpoint] N tasks have missing data files. Run:
  qdevbot-bench fetch-data
Aborting.
```

## Component 3 — `cross_harness.py` and `--cross-harness` flag

### Source of truth

Per project memory (`reference_qdevbench_silver_grades.md`): graded results from other harnesses live under `<QDEVBENCH_ROOT>/results/`. Schema gotcha: some `feedback` columns contain NUL bytes that crash naive SQLite reads — must be sanitized.

### Loader

```python
def load_reference_grades(qdevbench_root: Path) -> dict[str, list[float]]:
    """
    Returns {task_id: [grade_from_each_harness, ...]}.
    Skips rows with malformed feedback. Tolerates missing corpus
    (returns empty dict + warning).
    """
```

For each task in our run, compute:
- `n_harnesses` — distinct harnesses that scored this task
- `median` — median of those grades
- `best` — max
- `delta` — qdevbot grade − median

### Caching

After loading, write `<run_dir>/cross_harness.json`:

```json
{
  "loaded_at": "2026-05-02T...",
  "qdevbench_commit": "...",
  "tasks": {
    "QDB_11I1RKMGG": {"median": 3.62, "best": 4.0, "n": 8},
    ...
  }
}
```

So `qdevbot-bench report --cross-harness <run_id>` doesn't re-scan upstream every call.

### Report shape

`compare.render_markdown` (and the new `--cross-harness` output) renders:

```markdown
| task          | qdevbot grade | xharness median | xharness best | delta vs median | duration |
|---------------|---------------|-----------------|---------------|-----------------|----------|
| QDB_11I1RKMGG | 3.5/4         | 3.62/4 (n=8)    | 4.0/4         | -0.12           | 540s     |
| QDB_1Y32UGYAL | error         | 2.8/4 (n=6)     | 3.5/4         | —               | 0s       |
```

Plus a summary block at the bottom:

```markdown
## Aggregate
- Tasks attempted: 50
- Smoke pass: 38 / 50
- Grade collected: 36 / 50
- Mean qdevbot grade (collected): 2.81/4
- Mean cross-harness median (same set): 3.04/4
- Tasks where qdevbot beat the median: 14
- Tasks where qdevbot underperformed median: 22

## Upstream issues to file
- QDB_XXXXX: missing .data/task.json
- QDB_YYYYY: NUL bytes in feedback field
```

## Failure handling

| Failure mode | Where caught | What happens |
|---|---|---|
| Upstream task missing `.data/task.json` | `import-silver` | Logged, skipped, surfaced in `Upstream issues to file` |
| Missing CSV at run time | `runner.run_one_task` pre-flight | Task marked `error` with clear message; check the rest |
| Task times out (900 s) | existing runner | Manifest `status = "timeout"` |
| Sidecar crash | existing runner via Docker exit code | `status = "error"` |
| Grader fails | existing `grader.py` | Manifest `grade.status = "error"` |
| Cross-harness corpus unreachable | `cross_harness.load_reference_grades` | Warning, report rendered without that column |
| 4-parallel rate-limit / network blip | Existing `--resume` flag on `qdevbot-bench run` | Resume from last manifest entry |

## Wall-time budget

- 50 tasks × 1 seed × ~10–15 min per task / 4 parallel slots = **~3 hours** (best case) to **~5 hours** (with grader latency and Docker startup).
- Resumable via existing `qdevbot-bench run --resume <run_id>` (`checkpoint` does not currently expose `--resume`; we may add it, see Open questions).

## Repo size impact

- Without selective gitignore: +142 MB.
- With selective gitignore (CSVs >1 MB excluded): +~10 MB. Three large CSVs (46 + 42 + 28 = 116 MB) stay out of git.

## Test plan

Unit tests (pytest, under `qdevbot/tests/`):
- `test_importer.py`
  - Idempotent: second run is a no-op.
  - Preserves existing `.eval-meta.yaml`.
  - Skips files >1 MB under `.data/`.
  - Records upstream-issues for tasks missing `task.json`.
  - `--dry-run` modifies nothing.
- `test_fetcher.py`
  - Detects required CSVs from `station.yaml`.
  - `--check` exits 1 when files missing.
  - Idempotent.
- `test_cross_harness.py`
  - Tolerates missing upstream corpus (warning, no error).
  - Sanitizes NUL bytes in `feedback`.
  - Computes median/best/delta correctly.

End-to-end manual verification (saved to `manual_test.md`):
- After import, `git status` shows ~10 MB of new files (mostly task.json + small CSVs + meta).
- `qdevbot-bench list --tier silver` lists all 50.
- `qdevbot-bench fetch-data --check` reports 3 missing CSVs (the heavy ones); `fetch-data` brings them in.
- `qdevbot-bench checkpoint --seeds 1 --parallel 4 --cross-harness` completes and writes `comparison.md` with the new columns.

## Open questions for follow-up (not blocking this design)

- Should `checkpoint` gain `--resume` like `run` already has? (Likely yes for any run >1 hour, but can ship without.)
- Should we gate import to a known-good upstream qdevbench commit, or always pull HEAD? (Default: HEAD; record sha in `.eval-meta.yaml` so we can recreate later.)
- After this benchmark, do we want to commit the report (`comparison.md`) into the repo as a baseline artifact, or keep it under `~/.qdevbot/bench/runs/`? (Default: keep under `~/.qdevbot/`; promote selected runs by hand.)
