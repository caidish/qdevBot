# Docker E2E Benchmark for qdevBot — Design

**Date:** 2026-04-21
**Status:** Proposed
**Scope:** Phase 27 — stand up a Docker-based end-to-end benchmark harness to verify the qdevBot agent works against a real instrMCP sidecar and a silver-tier task.

## Goal

Reproducibly run qdevBot against a real quantum-measurement benchmark task inside Docker, so we can verify the agent:

- connects to an HTTP instrMCP sidecar,
- executes at least one MeasureIt sweep,
- produces measurement artifacts (`.db`, `.png`, updated `.ipynb`),
- exits cleanly within a bounded time budget.

Out of scope for this spec: scientific rubric grading, multi-task suites, CI integration. Those become follow-up phases once the harness is stable.

## Non-goals

- Replacing qdevbench. The qdevbench repo remains the authoritative benchmark runner for grading. This harness only asserts qdevBot's plumbing works end-to-end on one canonical task.
- Running the Harbor framework. We use qdevbench's sidecar image directly; we do not invoke Harbor.
- Grading scientific correctness. Success = artifacts exist and agent exits 0. Rubric judging is a later phase.

## Approach

Agent-in-Docker parity with qdevbench. Two containers wired by docker-compose:

- `instrmcp` — reuse `qdevbench-sidecar-base:latest` (built once from `~/Documents/GitHub/qdevbench/docker/sidecar-base/`). Mounts the benchmark task directory read-only. Auto-starts JupyterLab + instrMCP on port 8456.
- `agent` — built from a new `docker/agent/Dockerfile` in this repo. `node:22-slim` with qdevBot installed from source. Entrypoint is a shell script that reads the prompt, invokes `qdevbot -m ...`, and writes a reward file.

Agent invokes qdevBot via the one-shot CLI (`qdevbot --mode plain -m "<prompt>"`) — no new Node/Python runner code, no new RPC path. Success is a smoke check: at least one measurement artifact in the shared volume and agent exited 0.

## Directory layout

```
qdevBot/
├── docker/
│   ├── agent/
│   │   ├── Dockerfile              # node:22-slim; copies repo, builds, links qdevbot CLI
│   │   └── entrypoint.sh           # writes config, runs qdevbot, collects artifacts, writes reward
│   ├── docker-compose.yml          # agent + instrmcp services
│   ├── .env.example                # ANTHROPIC_API_KEY, QDEVBOT_MODEL
│   ├── run.sh                      # wrapper: docker compose up --build --abort-on-container-exit
│   └── README.md                   # setup + run instructions
├── benchmark/
│   └── silver/
│       └── QDB_11I1RKMGG/          # copied verbatim from qdevbench/benchmark_silver/QDB_11I1RKMGG
│           ├── .data/              # task.json + CSV gold data
│           ├── Databases/          # empty at start
│           ├── generations/        # qcodes device stub
│           ├── state/              # empty
│           ├── station.yaml        # qcodes station config
│           ├── task.ipynb          # notebook sidecar runs on init
│           ├── instruction.md      # NEW: agent-facing prompt extracted from .data/task.json
│           └── agent_memory.md     # NEW: short workflow hints (MeasureIt, save .db, plot R_xx)
```

No files outside `docker/` and `benchmark/` are modified. `TODO.md` gets a new Phase 27 block on completion.

## Docker topology

```
┌──────────────────────┐                 ┌────────────────────────────────┐
│  agent               │   HTTP MCP      │  instrmcp                      │
│  node:22-slim        │ ──────────────▶ │  qdevbench-sidecar-base        │
│  qdevbot CLI         │ http://instrmcp │  JupyterLab :8888 (internal)   │
│                      │  :8456/mcp      │  instrMCP :8123 → socat :8456  │
│  /task        (RO)   │                 │  /app/task      (RO) ◀─ bench  │
│  /artifacts   (RW)   │ ◀── shared vol ─│  /app/artifacts (RW)           │
└──────────────────────┘                 └────────────────────────────────┘
```

Compose details:

- Default bridge network; service DNS resolves `instrmcp` → sidecar.
- `instrmcp` healthcheck = its built-in `bash /app/healthcheck.sh`. Agent's `depends_on` uses `condition: service_healthy`.
- Task dir `./benchmark/silver/QDB_11I1RKMGG` mounted read-only into **both** containers: `/app/task` (sidecar) and `/task` (agent). Agent reads `instruction.md` and `agent_memory.md`; sidecar runs `task.ipynb`.
- `./docker/artifacts/` is a bind mount at `/artifacts` (agent) and `/app/artifacts` (sidecar) — writable from both, this is where all measurement outputs land. The sidecar's Jupyter kernel is configured to write `.db` / `.png` here (not into the RO task dir).
- Secrets and model choice come from `docker/.env` via `env_file:` on the `agent` service. `.env` is gitignored; `.env.example` is committed.

## Agent container

### Dockerfile (`docker/agent/Dockerfile`)

```dockerfile
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci && npx tsc && npm link

COPY docker/agent/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
```

Image size target: <500 MB. Build context must exclude `node_modules`, `dist`, `artifacts/`, `benchmark/` via `.dockerignore`.

### entrypoint.sh

Responsibilities, in order:

1. **Env validation.** Require `ANTHROPIC_API_KEY`; fail fast with a clear message if missing.
2. **Workspace onboard.** Run `qdevbot onboard` (idempotent per Phase 8 memory) so `~/.qdevbot/workspace/` and `~/.qdevbot/config/` exist with defaults.
3. **Config override.** Overwrite two files under `~/.qdevbot/config/`:
   - `instrmcp.json`: `{ "url": "http://instrmcp:8456/mcp" }`
   - `model.json`: if `QDEVBOT_MODEL` env is set, write that; otherwise leave onboard's default.
4. **Prompt assembly.** `cd /task`; `PROMPT="$(cat instruction.md)"`. If `agent_memory.md` exists, append it with a separator so the agent sees workflow hints. Fail fast if `instruction.md` missing.
5. **Run agent.** `timeout 900 qdevbot -m "$PROMPT" 2>&1 | tee /artifacts/agent.log`. The `-m` flag implies single-shot JSON mode (non-TUI), so logs are captured cleanly.
6. **Artifact collection.** The sidecar writes measurement outputs directly to `/app/artifacts/` (its view of the shared volume). The agent's view is `/artifacts/`. No copying between mounts is needed — we only ensure `agent.log` and a small summary JSON (`result.json`: prompt length, model, duration, exit code) land in `/artifacts/` too.
7. **Reward.** Write `/artifacts/reward.txt`:
   - `1` if qdevbot exited 0 AND at least one `.db` OR `.png` file exists in `/artifacts/`
   - `0` otherwise
8. **Exit.** Exit with `0` when `reward=1`, else exit `1`. This triggers `--abort-on-container-exit` to bring the sidecar down too.

The script is ~60 lines of bash, uses `set -euo pipefail`, and emits a short summary to stdout (prompt length, model, duration, reward).

## Benchmark task port

`benchmark/silver/QDB_11I1RKMGG/` is copied verbatim from `~/Documents/GitHub/qdevbench/benchmark_silver/QDB_11I1RKMGG/`. No changes to CSV data, `station.yaml`, `device.py`, or `task.ipynb`.

Two new files are added inside the task directory:

- **`instruction.md`** — agent-facing prompt. Content is the `prompt` field from `.data/task.json`, verbatim. If the field contains markdown it is preserved; no editing.
- **`agent_memory.md`** — short workflow hints appended to the prompt during runtime (~10–20 lines):
  - "Use MeasureIt for all sweeps; do not read CSV directly."
  - "Save measurement runs as `.db` in `Databases/`."
  - "Plot `R_xx(E, ν)` as a 2D heatmap saved as `.png`."
  - Include the task ID for traceability.

These files are in `benchmark/` (not copied into Docker separately) — they ship with the task directory.

## Running the E2E

```bash
# One-time: build the sidecar image from the qdevbench repo
cd ~/Documents/GitHub/qdevbench/docker/sidecar-base
docker build -t qdevbench-sidecar-base:latest .

# In qdevBot:
cd ~/Documents/GitHub/qdevBot/docker
cp .env.example .env
$EDITOR .env            # set ANTHROPIC_API_KEY
./run.sh                # or: docker compose --env-file .env up --build --abort-on-container-exit
# → artifacts land in ./docker/artifacts/
# → ./docker/artifacts/reward.txt shows 0 or 1
```

`run.sh` is thin (5–10 lines): sanity-check `.env` exists, verify `qdevbench-sidecar-base:latest` is available (`docker image inspect`), run `docker compose` with the right flags. Failure messages point the user at the README.

## Error handling

- **No `.env`.** `run.sh` refuses and prints the copy-from-example command.
- **No sidecar image.** `run.sh` prints the build command from the qdevbench path.
- **Missing ANTHROPIC_API_KEY.** `entrypoint.sh` checks and exits non-zero with a clear message before launching qdevbot.
- **Sidecar unhealthy.** Compose's `depends_on: service_healthy` prevents agent from starting; on healthcheck timeout, compose fails loudly.
- **qdevbot timeout.** 15-min cap via `timeout(1)`. Timeout → reward=0, exit 1.
- **qdevbot non-zero exit.** Logged, reward=0, exit 1. Agent logs captured via `docker logs` + saved to `/artifacts/agent.log`.
- **No artifacts.** reward=0, exit 1. This is the most common "smoke fail" case and the one we want to surface clearly.

## Testing

- **No unit tests** for Docker scaffolding; Docker-in-Docker is not worth the complexity here.
- **`manual_test.md` entry** documenting the setup commands, expected runtime (~12 min end-to-end including container build), and pass criteria (reward.txt == 1, at least one `.db` in artifacts, agent.log shows `instrmcp` tool calls).
- First manual pass replaces traditional CI for this spec.

## Risks and mitigations

| Risk | Mitigation |
|------|------------|
| Sidecar image build is user-specific (pulls qcodes, instrMCP at build time) | Document the one-time build; note the qdevbench commit used. |
| `qdevbot -m` in JSON mode might stream partial output that dockerd truncates | Pipe through `tee /artifacts/agent.log`; rely on the file, not stdout, for debugging. |
| Sidecar's Jupyter kernel writes `.db` files to notebook cwd by default, which is RO | Sidecar base image's `auto_init.py` must have (or be patched to have) a working dir pointing at `/app/artifacts`. Verify during first manual run; if broken, open a small PR against `qdevbench/docker/sidecar-base/auto_init.py`. |
| Agent runs without ever calling instrMCP and still produces a dummy `.png` | Enhance reward check: require the agent.log to contain at least one `instrmcp` tool call line. Add to v2 of the smoke check if false positives appear. |
| Cross-repo dependency on qdevbench image | README documents the path + build. Not a submodule — the image is a build artifact, not source. |
| `task.ipynb` expects Playwright-driven init that differs by dataset | Reusing QDB_11I1RKMGG verbatim — it is already proven to work with the sidecar. |

## Open questions

None for this first pass. Decisions locked:

- Agent in Docker (full parity). ✅
- Task = QDB_11I1RKMGG (single task). ✅
- Reuse `qdevbench-sidecar-base`. ✅
- Smoke-only success check. ✅
- `.env` file for secrets. ✅
- Layout: `docker/` + `benchmark/`. ✅
- Invocation: one-shot `qdevbot -m` CLI. ✅

## Follow-ups (not in this spec)

- Phase 27b: rubric grading via LLM judge against `task.json` rubrics.
- Phase 27c: multi-task silver suite (5–10 tasks) run sequentially.
- Phase 27d: CI integration (GitHub Actions with docker-compose).
- Artifact diffing against gold CSV for numerical checks.
