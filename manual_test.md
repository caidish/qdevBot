# Manual tests — Phase 28 systematic benchmark harness

## Test 1: Phase 27 smoke still passes via run.sh shim
- Precondition: `docker/.env` set, sidecar image present, qdevbench checkout at default path.
- Steps:
  1. `cd docker && ./run.sh`
- Expected: `artifacts/reward.txt` == 1, `artifacts/trace.jsonl` non-empty,
  at least one `.db` or `.png` in `artifacts/`.
- Pass: [ ]

## Test 2: Single-task run via qdevbot-bench
- Precondition: `pip install -e qdevbot` done, prereqs from Test 1.
- Steps:
  1. `qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG`
- Expected: a new `~/.qdevbot/bench/runs/<run-id>/` directory; manifest
  reports `smoke_pass`; `tasks/QDB_11I1RKMGG/trace.jsonl` is non-empty;
  artifacts present.
- Pass: [ ]

## Test 3: Two-task --parallel 2 run
- Precondition: enough RAM for two sidecars (~6 GB headroom).
- Steps:
  1. `qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG,QDB_2LXECTRRD --parallel 2`
  2. While running: `docker compose ls` — expect TWO distinct project names
     starting with `qdevbot-bench-…-s0` and `…-s1`.
- Expected: both tasks complete, no port conflicts, both manifest rows
  populated, both compose projects gone after the run finishes.
- Pass: [ ]

## Test 4: Grading is idempotent
- Precondition: completed run from Test 2 or 3, `OPENAI_API_KEY` exported.
- Steps:
  1. `qdevbot-bench grade <run-id>`
  2. Note the `total_score` of one task.
  3. `qdevbot-bench grade <run-id>` again.
- Expected: second invocation overwrites `grade.json`; manifest row
  `grade.graded_at` is updated.
- Pass: [ ]

## Test 5: --resume re-runs only error/timeout tasks
- Precondition: a manifest with at least one `smoke_pass` and one
  artificially-set `error` row. (To set up: complete a small batch, then
  hand-edit manifest.json to flip one row's status to "error" before
  invoking resume.)
- Steps:
  1. `qdevbot-bench run --tier silver --tasks <id1>,<id2> --resume <run-id>`
- Expected: only the `error` task is re-run; the `smoke_pass` row is kept.
- Pass: [ ]

## Test 6: report renders correctly
- Precondition: any completed run from Test 2/3 (graded or ungraded both work).
- Steps:
  1. `qdevbot-bench report <run-id>`
- Expected: markdown table with one row per task, including grade column.
- Pass: [ ]
