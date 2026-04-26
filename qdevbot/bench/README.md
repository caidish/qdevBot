# qdevbot-bench — systematic benchmark harness

Runs qdevBot against the qdevbench task suites (silver/golden) reproducibly,
with per-run telemetry and decoupled grading.

## Prerequisites

- `qdevbench-sidecar-base:latest` Docker image (built once from the qdevbench
  repo: `docker build -t qdevbench-sidecar-base:latest ~/Documents/GitHub/qdevbench/docker/sidecar-base/`)
- `docker/.env` (copy from `.env.example`, set `ANTHROPIC_API_KEY` /
  `QDEVBOT_MODEL` as needed)
- `OPENAI_API_KEY` exported in your shell when grading (used by qdevbench's
  judge LLM, not by the agent run)
- Local checkout of qdevbench at `~/Documents/GitHub/qdevbench` (or set
  `QDEVBENCH_ROOT`)
- `pip install -e qdevbot` from the qdevBot repo root

## Quick start

```bash
qdevbot-bench init                                          # write defaults
qdevbot-bench list --tier silver                            # show available tasks
qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG       # one task
qdevbot-bench run --tier silver --limit 5 --parallel 2      # five tasks, 2 at a time
qdevbot-bench grade run_2026-04-26_154212_silver            # grade a completed run
qdevbot-bench report run_2026-04-26_154212_silver           # markdown summary
```

## Run output layout

```
~/.qdevbot/bench/runs/<run-id>/
├── manifest.json
├── batch.log
└── tasks/<task-id>/
    ├── instruction.md
    ├── agent_memory.md
    ├── reward.txt
    ├── result.json
    ├── agent.log
    ├── trace.jsonl
    ├── grade.json     (after `bench grade`)
    └── artifacts/     (.db, .png, .ipynb)
```

## Manifest schema

See `qdevbot/bench/manifest.py`. Stable fields:
- `run_id`, `tier`, `model`, `parallel`, `started_at`, `finished_at`
- `qdevbench_root`, `qdevbench_commit`, `qdevbot_commit`
- `tasks: [TaskRow]` where each row has
  `task_id`, `status` (smoke_pass / smoke_fail / error / timeout),
  `reward`, `duration_seconds`, `exit_code`, `db_count`, `png_count`,
  `trace_path`, `grade`.

## Trace schema

JSONL, one event per line. v1 vocabulary: `agent_start`, `agent_end`,
`message_end`, `tool_start`, `tool_end`. Unknown event types are tolerated
by the parser. See `qdevbot/bench/traces.py`.

## Resume

`qdevbot-bench run --tier silver --resume <run-id>` re-runs only tasks
with status `error` or `timeout` (or tasks not yet present in the manifest).
`smoke_pass` and `smoke_fail` rows are kept as-is.

## Configuration precedence

CLI flag > `~/.qdevbot/bench.json` > env vars (`QDEVBENCH_ROOT`,
`QDEVBOT_MODEL`, `QDEVBOT_JUDGE_MODEL`) > built-in defaults.
