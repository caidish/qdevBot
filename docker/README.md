# qdevBot Docker E2E Benchmark

End-to-end test that runs qdevBot against the `QDB_11I1RKMGG` silver task
with a live instrMCP sidecar. Smoke-only: pass = agent exited cleanly
and produced at least one measurement artifact (`.db` or `.png`).

## Prerequisites

1. Docker + `docker compose` v2.
2. The sidecar image, built once from the sibling qdevbench repo:

   ```bash
   cd ~/Documents/GitHub/qdevbench/docker/sidecar-base
   docker build -t qdevbench-sidecar-base:latest .
   ```

3. An Anthropic API key.

On native Windows PowerShell, use the same Docker build command from the
sidecar directory, for example:

```powershell
Set-Location "$HOME\Documents\GitHub\qdevbench\docker\sidecar-base"
docker build -t qdevbench-sidecar-base:latest .
```

## Run

```bash
cd docker
cp .env.example .env
$EDITOR .env          # set ANTHROPIC_API_KEY (and optionally QDEVBOT_MODEL)
./run.sh
```

PowerShell users can run the smoke test through Python without Git Bash:

```powershell
Copy-Item .\docker\.env.example .\docker\.env
notepad .\docker\.env
python -c "from qdevbot import run_e2e; print(run_e2e())"
```

The `run.sh` and `run_one.sh` scripts are kept for POSIX/Git Bash/WSL usage.

The run takes roughly 10–15 minutes: image build (~3 min, first time
only), sidecar startup (~1 min), agent measurement loop (~5–10 min).

## Outputs

All outputs land in `docker/artifacts/`:

- `reward.txt` — `1` on success, `0` on failure.
- `result.json` — exit code, duration, model, artifact counts.
- `agent.log` — full agent stdout/stderr.
- `*.db` / `*.png` — measurement artifacts from the sidecar.

## Troubleshooting

**`ERROR: docker/.env not found.`** — copy from `.env.example` and set
`ANTHROPIC_API_KEY`.

**`ERROR: required image qdevbench-sidecar-base:latest is not available.`**
— run the `docker build` in Prerequisites.

**`reward=0` with no `.db`/`.png`** — check `artifacts/agent.log`:

- Agent connecting? Look for `instrmcp` tool calls in the log.
- Sidecar healthy? `docker compose logs instrmcp | head -50`
  (PowerShell: `docker compose logs instrmcp | Select-Object -First 50`).
- Timeout? Default cap is 900 s (raise via `QDEVBOT_TIMEOUT_SEC` in `.env`).

**Stale artifacts.** `run.sh` deletes `reward.txt`, `result.json`, and
`agent.log` at the start of each run but keeps `.db` / `.png` files so
you can inspect history. Wipe `docker/artifacts/*` manually for a clean
slate (PowerShell: `Remove-Item .\docker\artifacts\* -Force`).

## Design reference

`docs/superpowers/specs/2026-04-21-docker-e2e-benchmark-design.md`.

---

## Phase 28 — Batch benchmarking

The `./run.sh` smoke harness above runs ONE canonical task. For systematic
batch runs across the in-repo silver tasks (with telemetry + grading), use
the Python orchestrator:

```bash
qdevbot-bench list --tier silver
qdevbot-bench checkpoint --note "baseline"              # run all × 3 seeds, grade, compare
qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG  # single task, no grading
qdevbot-bench grade <run-id>
qdevbot-bench report <run-id>
```

The Python orchestrator calls `docker compose` directly for each task, so it
works from native Windows without a host Bash dependency. Each parallel slot
uses a unique compose project name to avoid collisions. Task definitions are now in-repo under
`benchmark/silver/` — no local checkout of qdevbench is needed for running
tasks.

See `qdevbot/bench/README.md` for full CLI reference, manifest schema, and
trace schema.

Prerequisites: same as `./run.sh` (Docker + `qdevbench-sidecar-base:latest`
+ `.env`), plus `python -m pip install -e "./qdevbot[bench]"`, `pip install qdevbench`, and
`OPENAI_API_KEY` for the grading step. (`pip install qdevbench` is only
needed for grading — the two-stage `ExtractedRunGrader` lives in the sister
repo.)
