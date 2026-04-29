# Systematic Benchmark Harness for qdevBot — Design

**Date:** 2026-04-26
**Status:** Proposed
**Scope:** Phase 28 — turn the Phase 27 single-task Docker smoke harness into a systematic batch runner with grading, telemetry, and parallel execution.

## Goal

Make it possible to evaluate qdevBot against the qdevbench task suites (`benchmark_silver/`, `benchmark_golden/`) reproducibly and at scale. A single command should:

- run N tasks (sequentially or in parallel) inside Docker against the qdevbench instrMCP sidecar,
- record per-run telemetry (tool calls, latency, tokens) suitable for A/B comparison,
- separately invoke qdevbench's existing rubric grader on the captured artifacts,
- emit a single batch-level manifest that downstream tools (reports, regression checks) can read.

This is roadmap item #9 from `research.md` ("benchmark replay harness") combined with #11 ("telemetry export"). It does not duplicate qdevbench's grader, does not run Harbor, and does not add a long-running benchmark service.

## Non-goals

- Replacing qdevbench's grader. We import and call it.
- Replacing or running the Harbor framework. The harness shells `docker compose` directly, same as Phase 27.
- A web UI, persistent history database, or cross-batch comparison tooling. Manifests are JSON on disk; richer tooling is a follow-up.
- A new prompt-experimentation / coding-mode framework (research.md #5). Separate spec.
- CI integration. Separate spec; Phase 28 is run by hand or by ad-hoc scripts.

## Architecture

Three decoupled layers, each independently runnable and testable.

```
┌─────────────────────────────────────────────────────────────────────┐
│  qdevbot.bench (Python orchestrator) — qdevbot/bench/               │
│   • run_batch(task_ids, parallel=1)  → writes runs/<run-id>/        │
│   • grade_run(run_dir)               → adds grades to run dir       │
│   • CLI: qdevbot-bench run / grade / list / report / init           │
└──────────────┬──────────────────────────────────────┬───────────────┘
               │ shells out to                        │ imports
               ▼                                       ▼
┌──────────────────────────────────┐    ┌─────────────────────────────┐
│ docker/run_one.sh <task_dir>     │    │ qdevbench.grading           │
│ (refactor of run.sh, takes args) │    │  (LLMGrader / equivalent)   │
│  • spins up unique compose proj  │    │  • reads task.json rubric   │
│  • mounts task RO into sidecar   │    │  • reads run artifacts/log  │
│  • mounts artifacts dir RW       │    │  • returns rubric scores    │
│  • mounts trace file RW          │    └─────────────────────────────┘
│  • writes reward.txt, result.json│
└──────────────┬───────────────────┘
               │ runs
               ▼
┌──────────────────────────────────────────────────────────────────────┐
│ docker compose: agent (qdevBot) + instrmcp (qdevbench-sidecar-base)  │
│   Agent emits trace to /trace.jsonl (mounted from host run dir)      │
└──────────────────────────────────────────────────────────────────────┘
```

### Components added

1. **`qdevbot/bench/` Python package** — orchestration, grading adapter, manifest, CLI.
   - `runner.py` — `run_batch`, slot allocation, docker invocation, manifest assembly
   - `grader.py` — adapter that calls qdevbench's grader
   - `manifest.py` — JSON read/write, summary counts, resume-skip logic
   - `traces.py` — JSONL parsing helpers (used by report)
   - `cli.py` — argparse entrypoints; installed as `qdevbot-bench` console script
2. **`docker/run_one.sh`** — refactored `run.sh` taking `--task-dir`, `--run-id`, `--artifacts-dir`, `--trace-file`. Same two-container topology as Phase 27, parameterized.
3. **Trace emitter inside qdevBot Node code** — `src/telemetry/trace.ts`. Subscribes to session events, writes JSONL when `QDEVBOT_TRACE_FILE` is set; defaults to `~/.qdevbot/traces/<auto-id>.jsonl` when unset. Always-on so non-benchmark `qdevbot -m` runs are also replayable.
4. **Per-task instruction generator** — derives `instruction.md` + `agent_memory.md` from each task's `task.json` at runtime. Output goes into the per-task scratch dir, not committed to the repo.
5. **Results manifest** — `runs/<run-id>/manifest.json` recording per-task status, reward, duration, grade, paths.

### Components removed / superseded

- `benchmark/silver/QDB_11I1RKMGG/` — obsolete after the new path is verified; tasks now mounted from the qdevbench checkout. Delete after first green batch run.
- `docker/run.sh` — becomes a thin compatibility wrapper that calls `run_one.sh` against the canonical Phase 27 task. Keeps the existing smoke command working.
- The committed `instruction.md` / `agent_memory.md` pair under `benchmark/silver/QDB_11I1RKMGG/` — generated per run instead.

## Run lifecycle

```
qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG,QDB_2LXECTRRD --parallel 2
        │
        ▼
1. Resolve task dirs from $QDEVBENCH_ROOT/benchmark_silver/<id>/
2. Allocate run-id  =  run_2026-04-26_154212_silver
3. Create run dir   =  ~/.qdevbot/bench/runs/<run-id>/
4. For each task (up to N concurrent):
     a. Allocate slot-id (0..N-1) → unique compose project name
     b. Generate instruction.md + agent_memory.md from task.json into
        the per-task tmp dir (not committed to repo)
     c. Call docker/run_one.sh with task dir + per-task artifacts dir +
        per-task trace file
     d. On completion: read reward.txt, agent.log, result.json, trace
     e. Append a row to manifest.json
5. Write manifest.json summary line (counts: pass/fail/error)
6. (Optional) auto-invoke `grade` step if --grade was passed
```

## Directory layout (per batch run)

Single source of truth on disk — all batch state lives under one run dir.

```
~/.qdevbot/bench/runs/run_2026-04-26_154212_silver/
├── manifest.json                       # batch-level: tasks, status, durations, grades
├── batch.log                           # orchestrator's own log
└── tasks/
    ├── QDB_11I1RKMGG/
    │   ├── instruction.md              # generated from task.json at run time
    │   ├── agent_memory.md             # generated from task.json at run time
    │   ├── reward.txt                  # 0/1 from run_one.sh
    │   ├── result.json                 # exit_code, duration, db/png counts
    │   ├── agent.log                   # full qdevbot stdout/stderr
    │   ├── trace.jsonl                 # per-turn telemetry
    │   ├── grade.json                  # added by `bench grade`
    │   └── artifacts/                  # .db, .png, .ipynb produced by the agent
    └── QDB_2LXECTRRD/
        └── ... (same shape)
```

### `manifest.json` shape

```json
{
  "run_id": "run_2026-04-26_154212_silver",
  "tier": "silver",
  "qdevbench_root": "/Users/.../qdevbench",
  "qdevbench_commit": "abc123...",
  "qdevbot_commit": "def456...",
  "model": "custom-openai/gpt-5.4",
  "started_at": "2026-04-26T15:42:12Z",
  "finished_at": "2026-04-26T16:18:33Z",
  "parallel": 2,
  "summary": { "total": 20, "smoke_pass": 18, "smoke_fail": 1, "error": 1 },
  "tasks": [
    {
      "task_id": "QDB_11I1RKMGG",
      "status": "smoke_pass",
      "reward": 1,
      "duration_seconds": 599,
      "exit_code": 0,
      "db_count": 3, "png_count": 2,
      "trace_path": "tasks/QDB_11I1RKMGG/trace.jsonl",
      "grade": null
    }
  ]
}
```

`status` ∈ {`smoke_pass`, `smoke_fail`, `error`, `timeout`}.

### `trace.jsonl` shape (v1)

One JSON object per line, one line per session event.

```jsonl
{"t":1714145000.123,"type":"agent_start","model":"custom-openai/gpt-5.4"}
{"t":1714145002.456,"type":"tool_start","name":"instrmcp","args_bytes":124,"call_id":"c1"}
{"t":1714145045.789,"type":"tool_end","call_id":"c1","ok":true,"latency_ms":43333,"result_bytes":2104}
{"t":1714145046.012,"type":"message_end","role":"assistant","tokens_in":4521,"tokens_out":312,"context_pct":18}
{"t":1714145600.000,"type":"agent_end","status":"completed","total_tokens_in":52000,"total_tokens_out":3200}
```

V1 keeps the vocabulary minimal — agent_start/end, message_start/end, tool_start/end. Doom-loop markers, per-tool retry counts, etc. can be added later without breaking consumers (treat unknown event types as ignored).

## Parallel slot isolation

Each parallel slot must not collide on: docker compose project name, container names, networks, port bindings, artifact dirs, trace files, MCP session IDs.

| Resource | Isolation mechanism |
|---|---|
| Compose project name | `qdevbot-bench-<run-id>-<slot-id>` passed via `docker compose -p` |
| Container names | Compose adds project prefix automatically — no explicit names in `docker-compose.yml` |
| Network | Compose creates a default bridge per project; auto-isolated |
| Port bindings | No host-port bindings. Agent reaches sidecar via internal DNS at `instrmcp:8456`. Phase 27 already does this; verify before merging. |
| Sidecar artifacts dir | `runs/<run-id>/tasks/<task-id>/artifacts/` mounted into both containers as `/artifacts` and `/app/artifacts` (Phase 27 double-mount preserved) |
| Trace file | `runs/<run-id>/tasks/<task-id>/trace.jsonl` mounted into the agent at `/trace.jsonl`; `QDEVBOT_TRACE_FILE=/trace.jsonl` set in env |
| Task RO mount | Mounted directly from `$QDEVBENCH_ROOT/benchmark_silver/<task-id>/` (no copy) |
| Generated `instruction.md`/`agent_memory.md` | Written into the per-task scratch dir before launch, mounted into the agent at `/task/` (overlay-style: `task.json` from qdevbench mount, instructions from scratch) |
| MCP session ID | Per-process inside the agent — no cross-slot risk |

**Compose path-mount change:** `docker-compose.yml` currently hardcodes `./artifacts:`. It must read the path from an env var (`COMPOSE_ARTIFACTS_DIR`) so each slot can point at its own per-task artifacts dir. Both the `/app/artifacts` and `/artifacts` mounts must use that same variable.

**Worker pool:** `concurrent.futures.ThreadPoolExecutor(max_workers=N)` in the orchestrator. Threads (not processes) — Python work is pure I/O wait on docker. N capped at `min(--parallel, len(tasks))`; default `--parallel 1`.

**Failure containment:** A slot failure flips that slot's manifest row to `status: "error"` and records the captured stderr. Other slots keep going. The orchestrator only aborts on missing prerequisites (`.env`, sidecar image, `QDEVBENCH_ROOT`) detected upfront.

**Cleanup:** Each `run_one.sh` invocation ends with `docker compose -p <project> down -v` in a `trap`, so a crashed slot doesn't leak containers. `docker system prune` is *not* run automatically.

## Grading subsystem

Grading runs separately from the agent. One CLI command, one in-process Python call to qdevbench's grader, results merged back into the same `manifest.json` plus a per-task `grade.json`.

### CLI

```bash
qdevbot-bench grade <run-id>                                # all tasks in the run
qdevbot-bench grade <run-id> --task QDB_11I1RKMGG           # single task
qdevbot-bench grade <run-id> --judge-model claude-opus-4-7  # override judge

# Convenience:
qdevbot-bench run --tier silver --grade                     # run + grade in one go
```

### Inputs to the grader (per task)

- `task.json` (rubric + reference answer + evaluation criteria) — read from the same qdevbench checkout the runner used.
- `agent.log` — full transcript so the judge can score the agent's stated conclusion.
- `artifacts/` summary — file listing, row counts for `.db`, thumbnails or descriptions of `.png`, optional notebook tail.

### Adapter shape (illustrative)

```python
from qdevbench.grading.llm_grader import LLMGrader  # qdevbench package import

def grade_task(task_dir: Path, run_task_dir: Path, judge_model: str) -> dict:
    task_json = json.loads((task_dir / ".data" / "task.json").read_text())
    transcript = (run_task_dir / "agent.log").read_text()
    artifacts = collect_artifact_summary(run_task_dir / "artifacts")

    grader = LLMGrader(model=judge_model)
    result = grader.grade(
        rubric=task_json["rubrics"],
        reference_answer=task_json["answer"],
        evaluation_criteria=task_json["evaluation_criteria"],
        agent_response=transcript,
        artifact_summary=artifacts,
    )
    return {
        "score": result.score,
        "reasoning": result.reasoning,
        "judge_model": judge_model,
        "graded_at": datetime.utcnow().isoformat() + "Z",
    }
```

The exact qdevbench grader API (signature, return type) needs a 30-minute spike at plan time — it might be `grade_extracted()` or expect a Harbor result file. Whatever the actual surface, the adapter pattern is the same: one Python function, one call into qdevbench's existing code. We do not fork or reimplement grading logic.

### Re-grading is cheap and idempotent

`bench grade <run-id>` overwrites `grade.json` and refreshes the `grade` field on each manifest row. Re-running the agent is not required to try a new judge model or absorb a grader bugfix.

### Failure handling

- Judge LLM call fails → `grade.json` records `{ "status": "error", "error": "..." }`; manifest row stays `grade: null`; batch grade reports failures but exits 0 (a flaky judge must not nuke a multi-hour run).
- Task had `status: "error"` in the run → grading is skipped with `{ "status": "skipped", "reason": "run did not complete" }`. (`smoke_fail` is *not* skipped — the transcript may still be gradeable.)

### Reporting

`qdevbot-bench report <run-id>` prints a markdown table — task, status, reward, grade, duration. Cheap because the manifest already has all the data.

## Configuration

In order of precedence:

1. **CLI flags** — `--tier {silver,golden}`, `--tasks <ids>`, `--tasks-file <path>`, `--limit N`, `--parallel N`, `--timeout-sec`, `--model`, `--judge-model`, `--qdevbench-root <path>`, `--grade`, `--resume`
2. **`~/.qdevbot/bench.json`** — user defaults: `qdevbench_root`, `judge_model`, `parallel`, `timeout_sec`. Created on first `qdevbot-bench init`.
3. **Env vars** — `QDEVBENCH_ROOT`, `QDEVBOT_MODEL`, `QDEVBOT_JUDGE_MODEL`. For CI / scripted use.
4. **Hardcoded defaults** — `parallel=1`, `timeout_sec=900`, `qdevbench_root=~/Documents/GitHub/qdevbench`, `judge_model=<same as agent model>`.

No new config files inside the repo.

## Task selection

```bash
qdevbot-bench run --tier silver                          # all silver tasks
qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG    # one task
qdevbot-bench run --tier silver --tasks-file my.txt      # newline-delimited ids
qdevbot-bench run --tier silver --limit 5                # first 5 (sorted by id)
qdevbot-bench list --tier silver                         # show what's available
```

## Error handling

| Failure | Where caught | Effect |
|---|---|---|
| `qdevbench_root` missing or wrong layout | orchestrator startup | Exit 2 with "set QDEVBENCH_ROOT or pass --qdevbench-root" |
| `qdevbench-sidecar-base:latest` image not built | orchestrator startup | Exit 2 with build instructions (reuse Phase 27 message) |
| `docker/.env` missing | orchestrator startup | Exit 2 with copy-from-example hint |
| Per-task timeout | `timeout(1)` in `run_one.sh` | Manifest row `status: "timeout"`, batch continues |
| Per-task docker crash | `run_one.sh` non-zero | Manifest row `status: "error"`, stderr in `agent.log`, batch continues |
| No artifacts produced | reward check in `run_one.sh` | Manifest row `status: "smoke_fail"`, reward=0, grading still runs |
| Trace file empty / corrupt | manifest writer | Row gets `trace_path: null`, warning logged, batch continues |
| Judge LLM error | `bench grade` | Per-task `grade.json` records error, batch grade exits 0 |
| Orchestrator killed mid-batch | (no recovery in process) | Partial manifest survives; resume via `qdevbot-bench run --resume <run-id>`. Resume re-runs only tasks whose status is `error` or `timeout`, or that are missing from the manifest entirely. `smoke_pass` and `smoke_fail` rows are kept as-is. |

## Testing

### Python unit tests (`qdevbot/tests/test_bench_*.py`)

- `test_manifest.py` — manifest schema round-trip, summary counts, resume-skip logic.
- `test_traces.py` — JSONL parsing, malformed-line tolerance, unknown-event-type tolerance.
- `test_runner.py` — slot-id allocation, compose-project naming, env var assembly, no real docker calls (mocked subprocess).
- `test_grader.py` — adapter shape with a mocked `LLMGrader`; verifies grade.json schema and skip-on-error behavior.

### Node unit tests (`src/telemetry/`)

- Trace emitter writes well-formed JSONL when `QDEVBOT_TRACE_FILE` is set.
- When the trace path (env var or default) is unwritable: log one warning to stderr, then no-op for the rest of the session (must not crash the agent).
- Tolerates a session event subscription failure without taking down the agent.

### Integration / manual (`manual_test.md`)

- Single-task run via the new orchestrator → reward=1, `trace.jsonl` non-empty, `grade.json` populated.
- Two-task `--parallel 2` run → both succeed, no port/network conflicts, two distinct compose projects observable in `docker ps -a` then cleaned up.
- `bench grade <run-id>` re-run is idempotent (overwrites prior grade).
- `--resume` skips a task already present in manifest.

No new docker-in-docker tests — same rationale as Phase 27.

## Documentation

- `docker/README.md` — split into "single-task smoke (Phase 27)" and "batch benchmarking (Phase 28)" sections.
- New `qdevbot/bench/README.md` — CLI reference, manifest schema, trace schema.
- `TODO.md` — Phase 28 entry on completion.
- Update Phase 27 memory to point at the new layout / link to this spec.

## Cross-repo dependencies

- Imports `qdevbench` Python package (for grading) — added to `qdevbot/pyproject.toml` as a local path or git dep.
- Reads `$QDEVBENCH_ROOT/benchmark_silver/` and `benchmark_golden/` directly at runtime.
- Uses `qdevbench-sidecar-base:latest` image (built once from the qdevbench repo, same as Phase 27).

These dependencies are documented in `docker/README.md` and surfaced as actionable error messages on first run.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| qdevbench grader API differs from the illustrative shape above | 30-min spike at plan-writing time; lock the real signature into the plan before implementation. |
| Parallel slots collide on a resource we missed | First parallel test uses `--parallel 2` only; verify isolated compose projects, no port bindings, distinct artifacts. Scale up only after green. |
| Trace emitter slows the agent | Append-only JSONL writes are O(1); event volume is low (tens-to-hundreds per run). If profiling shows hot path issues, batch writes per N events. |
| Always-on traces fill `~/.qdevbot/traces/` over time | Document a manual cleanup; add `qdevbot-bench prune-traces --older-than 30d` as a low-priority follow-up. |
| Sidecar startup variance dominates wall-clock | Note in README; 20 silver tasks at sequential ~10 min/task = ~3.3 hours, hence the parallel option. |
| qdevbench checkout drift between graders and runners | Manifest records `qdevbench_commit`; report flags mismatched commits if a re-grade is run against a different checkout. |

## Open questions (resolved)

All locked from the brainstorm:

- Scope: batch + grading + telemetry. ✅
- Grading: shell out to qdevbench's grader, separate `grade` step. ✅
- Task source: mount qdevbench's checkout directly. ✅
- Concurrency: sequential default, opt-in `--parallel N`. ✅
- Orchestrator: Python under `qdevbot/bench/`. ✅
- Telemetry: always-on JSONL, harness overrides path per run. ✅

## Out of scope (deferred)

- Web dashboard / served UI (Phase 28b candidate).
- Persistent run-history database (manifests on disk are enough; SQLite indexer is a follow-up).
- Cross-batch comparison tooling (`bench diff <run-a> <run-b>`).
- CI integration (separate spec).
- A/B prompt experimentation framework / coding-mode flag (research.md #5 — separate spec).
- Trace-based doom-loop detector and other harness behaviors from research.md #6.
