# qdevbot-bench — systematic benchmark harness

Runs qdevBot against the qdevbench task suites (silver/golden) reproducibly,
with per-run telemetry and decoupled grading.

## Prerequisites

- `qdevbench-sidecar-base:latest` Docker image (built once from the qdevbench
  repo: `docker build -t qdevbench-sidecar-base:latest ~/Documents/GitHub/qdevbench/docker/sidecar-base/`)
- `docker/.env` (copy from `.env.example`, set `ANTHROPIC_API_KEY` /
  `QDEVBOT_MODEL` as needed)
- `OR_API_KEY` (OpenRouter key) exported in your shell when grading — the judge
  defaults to `openrouter/deepseek/deepseek-v4-pro` (used by qdevbench's judge
  LLM, not by the agent run). Override the judge with `--judge-model`.
- `pip install qdevbench` (sister repo; needed by the **llm** grader's two-stage
  `ExtractedRunGrader` — not needed for task discovery, which is in-repo, nor by
  the **codex** grader)
- `pip install -e qdevbot` from the qdevBot repo root
- For the **codex** grader backend only: the `qdevbot-grader:latest` image
  (`docker build -f docker/grader/Dockerfile -t qdevbot-grader:latest .`) and a
  working `~/.codex/auth.json` (mounted read-only into the sandbox for the model key)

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

## Running against updated code or instrMCP (read this first)

Two pieces of code are versioned **outside** the bench harness; forgetting to refresh
either silently runs the OLD code and invalidates the result.

1. **The agent runs the host-built `dist/`** (the agent image bind-mounts host `dist/` +
   `workspace/` at runtime — see `docker/agent/Dockerfile`). It does **not** bake `src/`.
   → Run `npx tsc` before every bench run, or it tests stale agent code.
2. **The sidecar bakes instrMCP** at a pinned tag. `qdevbench-sidecar-base:latest` builds
   from `~/Documents/GitHub/qdevbench/docker/sidecar-base/Dockerfile`, which pins
   `ARG INSTRMCP_TAG`. After **any** instrMCP change you must rebuild the sidecar or the
   bench exercises the old instrMCP:
   ```bash
   # Rebuild PLAIN (not a BuildKit manifest-list — those break run_one.sh's
   # `docker image inspect` with error 18 under the containerd image store):
   docker buildx build --provenance=false --sbom=false --load \
     --build-arg INSTRMCP_TAG=<tag-or-branch> \
     -t qdevbench-sidecar-base:latest \
     ~/Documents/GitHub/qdevbench/docker/sidecar-base/
   docker image inspect qdevbench-sidecar-base:latest >/dev/null && echo OK   # must be exit 0
   ```
3. **Agent cold build needs a GitHub token** — `@vscode/ripgrep` fetches a prebuilt binary
   from the GitHub API on `npm ci`; anonymous IPs get HTTP 403 (→ empty traces, error 18).
   `export GITHUB_TOKEN=$(gh auth token)` before the run (compose forwards it as a build arg).

## Validating an infra fix (wedge-watch, no grading)

Quality grading and infra-fix validation are separate concerns. To check whether a
sidecar/instrMCP fix removed a failure mode, run **without** `--grade` and scan the traces
for the failure signature:

```bash
npx tsc && export GITHUB_TOKEN=$(gh auth token)
caffeinate -i qdevbot-bench run --tier silver --tasks <wedging-task-ids> --seeds 3 --parallel 3 --timeout-sec 3600
python /tmp/bridge_repro/scan_wedge.py ~/.qdevbot/bench/runs/<run-id>   # notebook-bridge wedge signature
```

Caveat: intermittent failures (the notebook-bridge wedge is ~5%, non-deterministic) need a
large seed count for a statistical comparison — a clean small subset is a smell test, not proof.

## Grading backends (`--grader`)

Two judges are available; both write the same `grade.json` schema, so `report`
and `compare` are backend-agnostic.

| backend | flag | judge | sees the data? |
|---|---|---|---|
| `llm` (default) | `--grader llm` | `openrouter/deepseek/deepseek-v4-pro` single-shot via litellm (`OR_API_KEY`) | no — scores blind from the transcript |
| `codex` | `--grader codex` | agentic codex (`gpt-5.5-high`) in a docker sandbox | **yes** — loads the reference CSV and runs python to verify claims |

The single-shot `llm` judge is fast but structurally blind: it cannot inspect
the reference measurement, so it grades a physics claim it can't check. On
QDB_XUZ7TT87U that produced unstable, partly-indefensible grades
(`[4,4,2,4,0]` across 5 equivalent seeds — issue #51). The `codex` grader is
handed the rubric, the agent's response, **and** `data/` (the reference CSVs);
it computes the ground-truth trend itself before applying the rubric, and its
`feedback` cites the values it derived.

```bash
# build the grader image once
docker build -f docker/grader/Dockerfile -t qdevbot-grader:latest .

# grade a completed run with the agentic backend
qdevbot-bench grade <run-id> --grader codex                 # judge defaults to codex/gpt-5.5-high
qdevbot-bench grade <run-id> --grader codex --judge-model codex/gpt-5.5-xhigh

# or grade inline after a run / checkpoint
qdevbot-bench run --tier silver --tasks QDB_XUZ7TT87U --grade --grader codex
```

### Self-consistency voting (`--grader-samples`)

Measured caveat: on a *genuinely ambiguous* response (one whose headline framing
half-matches the rubric), even a data-grounded single-shot grade is unstable —
both deepseek and single-shot codex swing 4↔0 on QDB_XUZ7TT87U seed-0. The swing
is in the final rubric-band call, not in the data analysis (codex computes the
same trend every time). So the fix is **self-consistency**: grade N times and
take the median.

```bash
qdevbot-bench grade <run-id> --grader codex --grader-samples 5   # median of 5 votes
```

The N samples run as concurrent containers; the chosen score is the median
(even counts take the conservative lower median), and `grade.json` records the
full `votes` list for auditability. Voting converges the boundary coin-flip onto
the defensible central value (seed-0: votes `[2,2,2,3,4]` → median **2**, the
correct partial-credit band). Use `--grader-samples 1` (default) for the fast
path; bump to 3–5 when a task sits on a rubric boundary.

The codex grader is self-contained (no `qdevbench` install needed) and per-grade
timeout is `QDEVBOT_GRADER_TIMEOUT_SEC` (default 600). Sandbox/design details:
`docker/grader/README.md`.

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
`QDEVBOT_MODEL`, `QDEVBOT_JUDGE_MODEL`, `QDEVBOT_GRADER`) > built-in defaults.

The grader backend resolves the same way (`--grader` > `bench.json` `grader` >
`QDEVBOT_GRADER` > `llm`). With `--grader codex`, a non-`codex/*` judge label is
coerced to `codex/gpt-5.5-high`.
