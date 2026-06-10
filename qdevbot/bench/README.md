# qdevbot-bench — systematic benchmark harness

Runs qdevBot against the qdevbench task suites (silver/golden) reproducibly,
with per-run telemetry and decoupled grading.

## Prerequisites

- `qdevbench-sidecar-base:latest` Docker image (built once from the qdevbench
  repo). PowerShell example:
  `docker build -t qdevbench-sidecar-base:latest "$HOME\Documents\GitHub\qdevbench\docker\sidecar-base"`
  Bash example:
  `docker build -t qdevbench-sidecar-base:latest ~/Documents/GitHub/qdevbench/docker/sidecar-base/`
- `docker/.env` (copy from `.env.example`, set `ANTHROPIC_API_KEY` /
  `QDEVBOT_MODEL` as needed)
- `OPENAI_API_KEY` exported in your shell when grading (used by qdevbench's
  judge LLM, not by the agent run)
- `pip install qdevbench` (sister repo; needed by the grader's two-stage
  `ExtractedRunGrader` — not needed for task discovery, which is in-repo)
- `python -m pip install -e "./qdevbot[bench]"` from the qdevBot repo root
  (PowerShell: `python -m pip install -e ".\qdevbot[bench]"`)

## Quick start

PowerShell and Bash both use the same CLI; replace paths with Windows paths as
needed. The harness calls `docker compose` directly and does not require host
Bash.

```bash
qdevbot-bench init                                          # write defaults to ~/.qdevbot/bench.json
qdevbot-bench list --tier silver                            # list in-repo silver tasks
qdevbot-bench checkpoint --note "baseline before X"         # run all in-repo silver × 3 seeds, grade, compare
qdevbot-bench compare <runA> <runB>                         # diff two completed runs
qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG       # run one task only (no grading)
qdevbot-bench grade <run-id>                                # grade a completed run
qdevbot-bench report <run-id>                               # markdown summary of one run
```

## Hill-climb workflow

`qdevbot-bench checkpoint` is the intended entry point for evaluating harness changes:

1. Make a harness change (new tool, prompt edit, dep upgrade).
2. Run `qdevbot-bench checkpoint --note "what you changed"`.
3. Read the markdown comparison printed at the end (and saved to `~/.qdevbot/bench/runs/<run-id>/comparison.md`).
4. The baseline is auto-discovered: most recent run that grades all tasks in the current set.

## Run output layout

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

## Manifest schema

See `qdevbot/bench/manifest.py`. Stable fields:
- `run_id`, `tier`, `model`, `parallel`, `started_at`, `finished_at`
- `task_root`, `seeds`, `note`, `qdevbot_commit`
- `tasks: [TaskRow]` where each row has
  `task_id`, `seed`, `status` (smoke_pass / smoke_fail / error / timeout),
  `reward`, `duration_seconds`, `exit_code`, `db_count`, `png_count`,
  `trace_path`, `grade`.

Removed fields (Phase 5): `qdevbench_root`, `qdevbench_commit` — tasks are
now discovered in-repo under `benchmark/silver/`.

## Trace schema

JSONL, one event per line. v1 vocabulary: `agent_start`, `agent_end`,
`message_end`, `tool_start`, `tool_end`. Unknown event types are tolerated
by the parser. See `qdevbot/bench/traces.py`.

## Resume

`qdevbot-bench run --tier silver --resume <run-id>` re-runs only tasks
with status `error` or `timeout` (or tasks not yet present in the manifest).
Resume filter is keyed on `(task_id, seed)` — a `(smoke_pass, seed=0)` row
does not block re-running the same task with `seed=1`.

## Configuration precedence

CLI flag > `~/.qdevbot/bench.json` > env vars (`QDEVBOT_TASK_ROOT`,
`QDEVBOT_MODEL`, `QDEVBOT_JUDGE_MODEL`) > built-in defaults.

Paths from CLI flags, `bench.json`, and env vars are expanded and stored as
absolute paths so Windows relative paths do not depend on the current working
directory during later grading/reporting.
