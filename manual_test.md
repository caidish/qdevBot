# Manual tests — systematic silver benchmark

Run from repo root with `instrMCPdev` activated:

```bash
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
cd /Users/caijiaqi/Documents/GitHub/qdevBot
```

(Or from inside the worktree at `.claude/worktrees/silver-bench-systematic`.)

---

## Test 1: import-silver dry-run lists all 49 missing tasks

**Precondition:** Upstream qdevbench checkout exists at `~/Documents/GitHub/qdevbench`.

**Steps:**
1. `python -m qdevbot.bench.cli import-silver --dry-run --qdevbench-root ~/Documents/GitHub/qdevbench`

**Expected:** `## Imported (49)` lists 49 task IDs; `## Skipped (already present) (1)` lists `QDB_11I1RKMGG (preserved hand-curated .eval-meta.yaml)`.

**Pass:** [ ]

---

## Test 2: fetch-data --check reports zero missing after import + fetch

**Precondition:** Test 1 passed; you've run `import-silver` and `fetch-data` for real (Task 9 of the implementation plan).

**Steps:**
1. `python -m qdevbot.bench.cli fetch-data --check --qdevbench-root ~/Documents/GitHub/qdevbench`
2. `echo "exit=$?"`

**Expected:**
- `Would fetch: 0 files (0.0 MiB)`
- `Already present: 50`
- exit code 0

**Pass:** [ ]

---

## Test 3: gitignore correctly excludes heavy CSVs but keeps small allowlisted ones

**Steps:**
1. Confirm no committed files exceed 1 MiB:
   ```bash
   find benchmark/silver -size +1M | xargs -I{} git ls-files --error-unmatch {} 2>&1 | grep -v "did not match" || echo "no tracked files >1M"
   ```
   Expected: `no tracked files >1M` (heavy CSVs are on disk but untracked).
2. Confirm a small allowlisted CSV is NOT gitignored:
   ```bash
   git check-ignore "benchmark/silver/QDB_11I1RKMGG/.data/QDB-11I1RKMGG_panel_a.csv"; echo "exit=$?"
   ```
   Expected: empty output, `exit=1`.
3. Confirm a heavy CSV IS gitignored:
   ```bash
   git check-ignore "benchmark/silver/QDB_LX8Z7WUKE/.data/QDB-LX8Z7WUKE_Fig. 3a.csv"; echo "exit=$?"
   ```
   Expected: prints the file path, `exit=0`.

**Pass:** [ ]

---

## Test 4: runner pre-flight catches missing CSV without invoking Docker

**Steps:**
1. Move a heavy CSV temporarily:
   ```bash
   mv "benchmark/silver/QDB_LX8Z7WUKE/.data/QDB-LX8Z7WUKE_Fig. 3a.csv" /tmp/
   ```
2. Run a single-task harness invocation:
   ```bash
   python -m qdevbot.bench.cli run --tier silver --tasks QDB_LX8Z7WUKE --seeds 1 --parallel 1
   ```
3. Inspect the produced artifacts:
   ```bash
   RUN_ID=$(ls -t ~/.qdevbot/bench/runs/ | head -1)
   cat ~/.qdevbot/bench/runs/$RUN_ID/tasks/QDB_LX8Z7WUKE/seed-0/artifacts/preflight_error.txt
   ```
4. Restore:
   ```bash
   mv "/tmp/QDB-LX8Z7WUKE_Fig. 3a.csv" "benchmark/silver/QDB_LX8Z7WUKE/.data/"
   ```

**Expected:**
- Step 2 finishes in seconds with status `error`.
- `preflight_error.txt` exists and mentions `qdevbot-bench fetch-data`.
- No Docker containers were spawned (check `docker ps -a` if uncertain).

**Pass:** [ ]

---

## Test 5: cross-harness column appears in report after a real run

**Precondition:** A graded checkpoint run exists with `cross_harness.json` cached (i.e., `qdevbot-bench checkpoint --cross-harness ...` completed for at least one task).

**Steps:**
1. Locate the latest run:
   ```bash
   RUN_ID=$(ls -t ~/.qdevbot/bench/runs/ | head -1)
   ```
2. Render the report with the cross-harness column:
   ```bash
   python -m qdevbot.bench.cli report --cross-harness "$RUN_ID"
   ```

**Expected:** Output includes a `xharness median (n)` column with realistic values for QDB_11I1RKMGG (currently `4.00 (n=50)` per the qdevbench corpus).

**Pass:** [ ]
