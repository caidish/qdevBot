# Docker E2E Benchmark Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up a Docker-based end-to-end test that runs qdevBot against a single silver-tier benchmark (`QDB_11I1RKMGG`) with an instrMCP sidecar, producing measurement artifacts and a reward file.

**Architecture:** Two containers wired by docker-compose. `instrmcp` reuses the existing `qdevbench-sidecar-base:latest` image (built once from the qdevbench repo). `agent` is a new `node:22-slim` image that builds qdevBot from this repo and invokes it one-shot via `qdevbot -m "<prompt>"`. Secrets flow from `docker/.env`; artifacts land in a shared bind mount at `docker/artifacts/`. Smoke success = exit 0 AND at least one `.db` or `.png` in artifacts.

**Tech Stack:** Docker + docker-compose, bash, Node.js 22, TypeScript (existing qdevBot source), qdevbench-sidecar-base (JupyterLab + QCoDeS + instrMCP).

**Reference spec:** `docs/superpowers/specs/2026-04-21-docker-e2e-benchmark-design.md`

---

## File Structure

Files created or modified by this plan:

**Created:**
- `.dockerignore` — root-level ignore list for agent image build
- `docker/agent/Dockerfile` — agent image (node:22-slim + qdevBot)
- `docker/agent/entrypoint.sh` — in-container runner (env check → onboard → config → prompt → qdevbot → artifacts → reward)
- `docker/docker-compose.yml` — two-service compose (agent + instrmcp)
- `docker/.env.example` — documented env var template
- `docker/.gitignore` — ignores `.env` and `artifacts/`
- `docker/run.sh` — local convenience wrapper
- `docker/README.md` — setup + run instructions
- `benchmark/silver/QDB_11I1RKMGG/` — full copy of the task dir from qdevbench
- `benchmark/silver/QDB_11I1RKMGG/instruction.md` — agent-facing prompt (from task.json)
- `benchmark/silver/QDB_11I1RKMGG/agent_memory.md` — workflow hints
- `manual_test.md` — test plan for this harness

**Modified:**
- `TODO.md` — new Phase 27 section

Nothing in `src/`, `tests/`, or `workspace/` is touched. No existing Docker setup exists, so there's nothing to refactor.

---

## Notes on Testing Approach

This plan builds Docker infrastructure — there's no vitest-level test framework for shell scripts and compose files. Instead each task has a **verification step** that runs a fast static check (`bash -n`, `docker compose config`, `jq`) before commit. The final end-to-end verification is the `manual_test.md` execution in Task 13. This is intentional: Docker-in-Docker unit tests aren't worth the complexity for this single harness.

---

## Task 1: Scaffold directories and `.dockerignore`

**Files:**
- Create: `.dockerignore`
- Create: `docker/` (directory)
- Create: `benchmark/silver/` (directory)
- Create: `docker/artifacts/.gitkeep`
- Create: `docker/.gitignore`

- [ ] **Step 1: Create directory layout**

Run:
```bash
mkdir -p docker/agent benchmark/silver docker/artifacts
touch docker/artifacts/.gitkeep
```

- [ ] **Step 2: Write `.dockerignore` at repo root**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/.dockerignore`:

```
node_modules
dist
.git
.gitignore
.env
.env.*
docker/artifacts
benchmark
tests
docs
*.log
.DS_Store
.claude
.vscode
.idea
coverage
```

- [ ] **Step 3: Write `docker/.gitignore`**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/docker/.gitignore`:

```
.env
artifacts/*
!artifacts/.gitkeep
```

- [ ] **Step 4: Verify structure**

Run: `ls -la docker/ benchmark/ && cat .dockerignore | head -5`
Expected: directories exist, `.dockerignore` lists `node_modules`, `docker/artifacts` visible with `.gitkeep`.

- [ ] **Step 5: Commit**

```bash
git add .dockerignore docker/.gitignore docker/artifacts/.gitkeep benchmark
git commit -m "Scaffold docker/ and benchmark/ directories"
```

---

## Task 2: Copy benchmark task from qdevbench

**Files:**
- Create: `benchmark/silver/QDB_11I1RKMGG/` (full copy from qdevbench)

- [ ] **Step 1: Copy the task dir verbatim**

Run:
```bash
cp -R ~/Documents/GitHub/qdevbench/benchmark_silver/QDB_11I1RKMGG \
      /Users/caijiaqi/Documents/GitHub/qdevBot/benchmark/silver/QDB_11I1RKMGG
```

- [ ] **Step 2: Verify structure**

Run:
```bash
find benchmark/silver/QDB_11I1RKMGG -maxdepth 3 -type f | sort
```

Expected output includes:
- `benchmark/silver/QDB_11I1RKMGG/.data/QDB-11I1RKMGG_panel_a.csv`
- `benchmark/silver/QDB_11I1RKMGG/.data/task.json`
- `benchmark/silver/QDB_11I1RKMGG/generations/devices/QDB_11I1RKMGG/device.py`
- `benchmark/silver/QDB_11I1RKMGG/generations/devices/QDB_11I1RKMGG/__init__.py`
- `benchmark/silver/QDB_11I1RKMGG/station.yaml`
- `benchmark/silver/QDB_11I1RKMGG/task.ipynb`

CSV should be ~410 KB: `du -h benchmark/silver/QDB_11I1RKMGG/.data/*.csv`

- [ ] **Step 3: Confirm no unintended modifications**

Run:
```bash
diff -rq ~/Documents/GitHub/qdevbench/benchmark_silver/QDB_11I1RKMGG \
         benchmark/silver/QDB_11I1RKMGG
```
Expected: no output (identical).

- [ ] **Step 4: Commit**

```bash
git add benchmark/silver/QDB_11I1RKMGG
git commit -m "Import QDB_11I1RKMGG silver benchmark from qdevbench"
```

---

## Task 3: Write `instruction.md` (agent-facing prompt)

**Files:**
- Create: `benchmark/silver/QDB_11I1RKMGG/instruction.md`

- [ ] **Step 1: Write the instruction file**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/benchmark/silver/QDB_11I1RKMGG/instruction.md` with the prompt extracted verbatim from `.data/task.json`:

```markdown
# Task QDB-11I1RKMGG

### Measurement context

You are operating a dual-gated MoTe2/WSe2 moiré bilayer transport setup at low temperature, sweeping displacement field $E$ and filling factor $\nu$, and recording longitudinal resistance $R_{xx}$. In this run, use notebook cell execution and the live MeasureIt-controlled mapping workflow to perform at least one fresh sweep through part of the $E$-$\nu$ space before interpreting the map. A small number of resistance readouts overflow or appear non-physical, so any interpretation should make clear how those points were handled.

### Question

From your transport measurements alone, make the case for whether there is a distinct resistance feature near $\nu \approx 2$, and explain how its prominence or extent changes as $E$ is tuned across the sampled range.

### Response expectations

Support your conclusion with observable evidence from the measured $R_{xx}(E,\nu)$ behavior, such as contrast with nearby fillings and whether any $\nu \approx 2$ feature stays continuous or is confined to only part of the field sweep. Do not rely only on compiled panel values or other precomputed summaries; use any existing map only to guide or compare against the fresh measurement. Keep the conclusion limited to what longitudinal-resistance mapping can show on its own.
```

- [ ] **Step 2: Verify extraction matches source**

Run:
```bash
python -c "import json; p=json.load(open('benchmark/silver/QDB_11I1RKMGG/.data/task.json'))['prompt']; print(p)" > /tmp/prompt_from_json.txt
diff <(grep -v '^# Task' benchmark/silver/QDB_11I1RKMGG/instruction.md | sed '/^$/N;/^\n$/d') /tmp/prompt_from_json.txt
```
Expected: minor whitespace-only differences (or no output). Prompt substance must be identical.

- [ ] **Step 3: Commit**

```bash
git add benchmark/silver/QDB_11I1RKMGG/instruction.md
git commit -m "Add agent-facing instruction.md for QDB_11I1RKMGG"
```

---

## Task 4: Write `agent_memory.md` (workflow hints)

**Files:**
- Create: `benchmark/silver/QDB_11I1RKMGG/agent_memory.md`

- [ ] **Step 1: Write the memory file**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/benchmark/silver/QDB_11I1RKMGG/agent_memory.md`:

```markdown
# Workflow Hints — QDB_11I1RKMGG

- **Task ID:** QDB-11I1RKMGG
- **Instrument:** `qdb_11i1rkmgg` (dual-gated MoTe2/WSe2, parameters: `ne`, `E`, `R_xx`).
- **Connection:** instrMCP is live at `http://instrmcp:8456/mcp` (already configured).

## Measurement workflow

1. Use **MeasureIt** sweeps for all data acquisition — do not read the CSV under `.data/` directly.
2. Save each run as a QCoDeS database (`.db`) under `/artifacts/` inside the container.
3. Sweep `ne` across the declared range (~-0.588 to -0.325 × 10¹² cm⁻²) at a few representative `E` values; cover the full `E` window sampled in `.data/` coarsely.
4. Plot $R_{xx}(E, \nu)$ as a 2D heatmap and save to `/artifacts/` as `.png`.
5. When a reading overflows or is non-physical, record it as missing and flag that choice in your analysis.

## Deliverables

- One or more `.db` files in `/artifacts/`.
- At least one heatmap `.png` in `/artifacts/`.
- A written answer addressing the $\nu \approx 2$ question and its field dependence.
```

- [ ] **Step 2: Commit**

```bash
git add benchmark/silver/QDB_11I1RKMGG/agent_memory.md
git commit -m "Add agent_memory.md workflow hints for QDB_11I1RKMGG"
```

---

## Task 5: Write `docker/.env.example`

**Files:**
- Create: `docker/.env.example`

- [ ] **Step 1: Write the env template**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/docker/.env.example`:

```bash
# qdevBot Docker E2E — environment template.
# Copy to .env and fill in. .env is gitignored.

# Required: Anthropic API key for the agent.
ANTHROPIC_API_KEY=

# Optional: override default model (format: provider/modelId).
# Leave unset to use the default from `qdevbot onboard`.
# QDEVBOT_MODEL=anthropic/claude-sonnet-4-5
```

- [ ] **Step 2: Verify it is NOT accidentally .env**

Run: `ls docker/ && grep -l ANTHROPIC docker/.env.example`
Expected: file `docker/.env.example` listed, no `docker/.env`.

- [ ] **Step 3: Commit**

```bash
git add docker/.env.example
git commit -m "Add docker/.env.example template"
```

---

## Task 6: Write `docker/agent/Dockerfile`

**Files:**
- Create: `docker/agent/Dockerfile`

- [ ] **Step 1: Write the Dockerfile**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/docker/agent/Dockerfile`:

```dockerfile
# qdevBot E2E agent image.
# Built from repo root (`docker compose` sets the context to ..).
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils ca-certificates jq \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
WORKDIR /app

# Install deps first so layer caches across source edits.
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

# Build + link the CLI.
COPY src ./src
RUN npx tsc && npm link

# Entrypoint lives under docker/agent/ in the repo.
COPY docker/agent/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
```

- [ ] **Step 2: Sanity-check syntax**

Run: `docker buildx build -f docker/agent/Dockerfile --target=builder --check . 2>&1 || true`
Fallback: `grep -E '^(FROM|RUN|COPY|WORKDIR|ENV|ENTRYPOINT|CMD)' docker/agent/Dockerfile | wc -l`
Expected: 8 directives.

(We don't run the full build yet — that happens in Task 13.)

- [ ] **Step 3: Commit**

```bash
git add docker/agent/Dockerfile
git commit -m "Add docker/agent/Dockerfile for qdevBot E2E agent image"
```

---

## Task 7: Write `docker/agent/entrypoint.sh`

**Files:**
- Create: `docker/agent/entrypoint.sh`

- [ ] **Step 1: Write the entrypoint script**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/docker/agent/entrypoint.sh`:

```bash
#!/usr/bin/env bash
# qdevBot E2E agent entrypoint.
# Runs inside the agent container; talks to the instrmcp sidecar at
# http://instrmcp:8456/mcp and drops artifacts into /artifacts.

set -euo pipefail

ARTIFACTS_DIR="/artifacts"
TASK_DIR="/task"
CONFIG_DIR="$HOME/.qdevbot/config"
LOG_FILE="$ARTIFACTS_DIR/agent.log"
RESULT_FILE="$ARTIFACTS_DIR/result.json"
REWARD_FILE="$ARTIFACTS_DIR/reward.txt"
TIMEOUT_SEC="${QDEVBOT_TIMEOUT_SEC:-900}"

mkdir -p "$ARTIFACTS_DIR"

log() { printf '[entrypoint] %s\n' "$*" | tee -a "$LOG_FILE" >&2; }

fail() {
  local msg="$1"
  log "ERROR: $msg"
  printf '0\n' > "$REWARD_FILE"
  exit 1
}

# 1. Env validation.
if [[ -z "${ANTHROPIC_API_KEY:-}" ]]; then
  fail "ANTHROPIC_API_KEY is not set"
fi

# 2. Workspace onboard (idempotent; writes defaults to ~/.qdevbot/).
log "Running qdevbot onboard"
qdevbot onboard >> "$LOG_FILE" 2>&1 || fail "qdevbot onboard failed"

# 3. Config override.
mkdir -p "$CONFIG_DIR"
log "Writing instrmcp.json pointing at sidecar"
cat > "$CONFIG_DIR/instrmcp.json" <<'JSON'
{
  "url": "http://instrmcp:8456/mcp"
}
JSON

if [[ -n "${QDEVBOT_MODEL:-}" ]]; then
  log "Overriding model to $QDEVBOT_MODEL"
  cat > "$CONFIG_DIR/model.json" <<JSON
{
  "model": "$QDEVBOT_MODEL"
}
JSON
fi

# 4. Prompt assembly.
if [[ ! -f "$TASK_DIR/instruction.md" ]]; then
  fail "missing $TASK_DIR/instruction.md"
fi
PROMPT="$(cat "$TASK_DIR/instruction.md")"
if [[ -f "$TASK_DIR/agent_memory.md" ]]; then
  PROMPT="$PROMPT

---

$(cat "$TASK_DIR/agent_memory.md")"
fi
PROMPT_BYTES="${#PROMPT}"
log "Prompt assembled ($PROMPT_BYTES bytes)"

# 5. Run agent (bounded by timeout; never let set -e kill us on non-zero).
log "Running qdevbot -m (timeout=${TIMEOUT_SEC}s)"
START_TS=$(date +%s)
set +e
timeout --preserve-status "${TIMEOUT_SEC}" qdevbot -m "$PROMPT" >> "$LOG_FILE" 2>&1
EXIT_CODE=$?
set -e
END_TS=$(date +%s)
DURATION=$(( END_TS - START_TS ))
log "qdevbot exited with code $EXIT_CODE after ${DURATION}s"

# 6. Artifact collection.
# Count .db / .png files present in /artifacts (sidecar writes here via shared mount).
DB_COUNT=$(find "$ARTIFACTS_DIR" -maxdepth 4 -type f -name '*.db'  | wc -l | tr -d ' ')
PNG_COUNT=$(find "$ARTIFACTS_DIR" -maxdepth 4 -type f -name '*.png' | wc -l | tr -d ' ')
log "Artifacts found: .db=$DB_COUNT .png=$PNG_COUNT"

cat > "$RESULT_FILE" <<JSON
{
  "task_id": "QDB_11I1RKMGG",
  "exit_code": $EXIT_CODE,
  "duration_seconds": $DURATION,
  "prompt_bytes": $PROMPT_BYTES,
  "db_count": $DB_COUNT,
  "png_count": $PNG_COUNT,
  "model": "${QDEVBOT_MODEL:-default}"
}
JSON

# 7. Reward.
if [[ $EXIT_CODE -eq 0 && ( $DB_COUNT -gt 0 || $PNG_COUNT -gt 0 ) ]]; then
  printf '1\n' > "$REWARD_FILE"
  log "SUCCESS reward=1"
  exit 0
else
  printf '0\n' > "$REWARD_FILE"
  log "FAIL reward=0 (exit=$EXIT_CODE, db=$DB_COUNT, png=$PNG_COUNT)"
  exit 1
fi
```

- [ ] **Step 2: Make it executable and syntax-check**

Run:
```bash
chmod +x docker/agent/entrypoint.sh
bash -n docker/agent/entrypoint.sh && echo "SYNTAX OK"
```
Expected: `SYNTAX OK`.

- [ ] **Step 3: Shellcheck (best-effort)**

Run: `shellcheck docker/agent/entrypoint.sh 2>&1 | head -40 || echo "shellcheck not installed (skip)"`
Expected: no errors, or tool missing. Warnings are OK; fix anything severe (SC2086 on unquoted vars that we wrote intending to quote).

- [ ] **Step 4: Commit**

```bash
git add docker/agent/entrypoint.sh
git commit -m "Add docker/agent/entrypoint.sh E2E runner"
```

---

## Task 8: Write `docker/docker-compose.yml`

**Files:**
- Create: `docker/docker-compose.yml`

- [ ] **Step 1: Write the compose file**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/docker/docker-compose.yml`:

```yaml
# qdevBot E2E — agent + instrmcp sidecar.
# Run from this directory: `./run.sh` (or docker compose up --build --abort-on-container-exit).

services:
  instrmcp:
    image: qdevbench-sidecar-base:latest
    container_name: qdevbot-e2e-instrmcp
    volumes:
      - ../benchmark/silver/QDB_11I1RKMGG:/app/task:ro
      - ./artifacts:/app/artifacts
    healthcheck:
      test: ["CMD", "bash", "/app/healthcheck.sh"]
      interval: 10s
      timeout: 5s
      retries: 30
      start_period: 30s

  agent:
    build:
      context: ..
      dockerfile: docker/agent/Dockerfile
    container_name: qdevbot-e2e-agent
    depends_on:
      instrmcp:
        condition: service_healthy
    env_file:
      - .env
    environment:
      - QDEVBOT_TIMEOUT_SEC=900
    volumes:
      - ../benchmark/silver/QDB_11I1RKMGG:/task:ro
      - ./artifacts:/artifacts
```

- [ ] **Step 2: Validate compose config**

Run:
```bash
cd docker
# Use a stub .env so env_file resolves during validation.
touch .env
docker compose config > /tmp/compose.rendered.yml
rm .env
echo "--- services ---"
grep -E '^  [a-z]+:$' /tmp/compose.rendered.yml
```

Expected: lists `agent:` and `instrmcp:`; `docker compose config` exits 0.

- [ ] **Step 3: Verify volume paths resolve from docker/**

Run:
```bash
cd docker
ls -d ../benchmark/silver/QDB_11I1RKMGG
ls -d ./artifacts
```
Both must exist.

- [ ] **Step 4: Commit**

```bash
git add docker/docker-compose.yml
git commit -m "Add docker/docker-compose.yml wiring agent + instrmcp sidecar"
```

---

## Task 9: Write `docker/run.sh`

**Files:**
- Create: `docker/run.sh`

- [ ] **Step 1: Write the wrapper**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/docker/run.sh`:

```bash
#!/usr/bin/env bash
# Run the qdevBot E2E (agent + instrmcp) and print the reward.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

if [[ ! -f .env ]]; then
  echo "ERROR: $HERE/.env not found."
  echo "  cp .env.example .env && \$EDITOR .env"
  exit 1
fi

if ! docker image inspect qdevbench-sidecar-base:latest >/dev/null 2>&1; then
  cat <<'MSG' >&2
ERROR: required image `qdevbench-sidecar-base:latest` is not available.
Build it once from the qdevbench repo:

  cd ~/Documents/GitHub/qdevbench/docker/sidecar-base
  docker build -t qdevbench-sidecar-base:latest .

Then re-run this script.
MSG
  exit 1
fi

mkdir -p artifacts
# Reset reward so stale output doesn't confuse a failed run.
rm -f artifacts/reward.txt artifacts/result.json artifacts/agent.log

echo "[run.sh] Launching docker compose (this rebuilds the agent image)"
docker compose --env-file .env up --build --abort-on-container-exit
EXIT=$?

echo
if [[ -f artifacts/reward.txt ]]; then
  REWARD="$(cat artifacts/reward.txt)"
  echo "[run.sh] reward=$REWARD"
else
  echo "[run.sh] no reward.txt produced"
fi

exit $EXIT
```

- [ ] **Step 2: Make executable and syntax-check**

Run:
```bash
chmod +x docker/run.sh
bash -n docker/run.sh && echo "SYNTAX OK"
```
Expected: `SYNTAX OK`.

- [ ] **Step 3: Dry-run failure mode (no .env)**

Run:
```bash
# Ensure no real .env exists, then run.
ls docker/.env 2>/dev/null && echo "WARN: real .env present; skip this check" || ./docker/run.sh || true
```
Expected: prints `ERROR: .../docker/.env not found.` and exits non-zero.

- [ ] **Step 4: Commit**

```bash
git add docker/run.sh
git commit -m "Add docker/run.sh convenience wrapper"
```

---

## Task 10: Write `docker/README.md`

**Files:**
- Create: `docker/README.md`

- [ ] **Step 1: Write the README**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/docker/README.md`:

````markdown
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

## Run

```bash
cd docker
cp .env.example .env
$EDITOR .env          # set ANTHROPIC_API_KEY (and optionally QDEVBOT_MODEL)
./run.sh
```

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
- Sidecar healthy? `docker compose logs instrmcp | head -50`.
- Timeout? Default cap is 900 s (raise via `QDEVBOT_TIMEOUT_SEC` in `.env`).

**Stale artifacts.** `run.sh` deletes `reward.txt`, `result.json`, and
`agent.log` at the start of each run but keeps `.db` / `.png` files so
you can inspect history. Wipe `docker/artifacts/*` manually for a clean
slate.

## Design reference

`docs/superpowers/specs/2026-04-21-docker-e2e-benchmark-design.md`.
````

- [ ] **Step 2: Verify renders without broken links**

Run: `wc -l docker/README.md && head -5 docker/README.md`
Expected: >30 lines, starts with `# qdevBot Docker E2E Benchmark`.

- [ ] **Step 3: Commit**

```bash
git add docker/README.md
git commit -m "Add docker/README.md with setup and troubleshooting"
```

---

## Task 11: Add Phase 27 block to `TODO.md`

**Files:**
- Modify: `TODO.md` (append section)

- [ ] **Step 1: Read current end of TODO.md**

Run: `tail -10 TODO.md`
This confirms where to append.

- [ ] **Step 2: Append Phase 27 section**

Append the following at the end of `TODO.md` (leave one blank line above it):

```markdown

## Phase 27: Docker E2E Benchmark
- [x] `docs/superpowers/specs/2026-04-21-docker-e2e-benchmark-design.md` — Design spec (agent-in-Docker parity with qdevbench)
- [x] `.dockerignore` — root ignore for agent image build
- [x] `docker/.gitignore` — ignore `.env`, `artifacts/*` except `.gitkeep`
- [x] `benchmark/silver/QDB_11I1RKMGG/` — imported verbatim from qdevbench/benchmark_silver
- [x] `benchmark/silver/QDB_11I1RKMGG/instruction.md` — agent-facing prompt extracted from task.json
- [x] `benchmark/silver/QDB_11I1RKMGG/agent_memory.md` — MeasureIt workflow hints
- [x] `docker/.env.example` — ANTHROPIC_API_KEY + optional QDEVBOT_MODEL template
- [x] `docker/agent/Dockerfile` — node:22-slim + qdevBot source + npm link
- [x] `docker/agent/entrypoint.sh` — env check → onboard → config → prompt → qdevbot → artifacts → reward
- [x] `docker/docker-compose.yml` — agent + instrmcp services, healthcheck gating, shared artifacts mount
- [x] `docker/run.sh` — .env + image sanity, invokes docker compose, prints reward
- [x] `docker/README.md` — prereqs, run, outputs, troubleshooting
- [x] `manual_test.md` — E2E smoke test plan
- [ ] First end-to-end run: `reward.txt == 1`, at least one .db or .png in artifacts/, agent.log shows instrmcp tool calls
```

- [ ] **Step 3: Verify the append**

Run: `grep -n "Phase 27" TODO.md`
Expected: one match near the bottom of the file.

- [ ] **Step 4: Commit**

```bash
git add TODO.md
git commit -m "Track Phase 27 Docker E2E benchmark in TODO.md"
```

---

## Task 12: Write `manual_test.md`

**Files:**
- Create: `manual_test.md`

- [ ] **Step 1: Write the test plan**

Create `/Users/caijiaqi/Documents/GitHub/qdevBot/manual_test.md`:

```markdown
# Manual Tests — Phase 27 Docker E2E Benchmark

Follow these tests once the implementation plan is fully applied. Record results inline (replace `[ ]` with `[x]` for pass, `[F]` for fail).

## Prerequisite — sidecar image available

- [ ] **MT-1: `qdevbench-sidecar-base:latest` exists.**
  - **Precondition:** qdevbench repo cloned at `~/Documents/GitHub/qdevbench`.
  - **Steps:**
    1. `docker image inspect qdevbench-sidecar-base:latest >/dev/null`
    2. If missing: `cd ~/Documents/GitHub/qdevbench/docker/sidecar-base && docker build -t qdevbench-sidecar-base:latest .`
  - **Expected:** image inspect exits 0 (build may take ~10 min the first time).

## Fast checks — no container runs

- [ ] **MT-2: Compose config is valid.**
  - **Steps:**
    1. `cd docker && cp .env.example .env`
    2. `docker compose config > /tmp/qdev-compose.yml`
    3. `rm .env`
  - **Expected:** exit 0; output YAML mentions both `qdevbot-e2e-agent` and `qdevbot-e2e-instrmcp`.

- [ ] **MT-3: `run.sh` refuses without `.env`.**
  - **Precondition:** `docker/.env` does NOT exist.
  - **Steps:** `./docker/run.sh`
  - **Expected:** exit 1; message `ERROR: .../docker/.env not found.`

- [ ] **MT-4: `run.sh` refuses without sidecar image.**
  - **Precondition:** `docker image rm qdevbench-sidecar-base:latest` (skip if you need it for MT-6).
  - **Steps:** `cp docker/.env.example docker/.env && ./docker/run.sh`
  - **Expected:** exit 1; message points at the qdevbench build command.
  - **Cleanup:** rebuild sidecar image before MT-6.

## End-to-end — the real smoke test

- [ ] **MT-5: Agent image builds.**
  - **Precondition:** `docker/.env` present with valid `ANTHROPIC_API_KEY`.
  - **Steps:** `cd docker && docker compose build agent`
  - **Expected:** build succeeds; final image size < 1 GB (`docker image ls | grep qdevbot-e2e-agent`).

- [ ] **MT-6: Full E2E run produces reward=1.**
  - **Precondition:** MT-1 and MT-5 passed; `docker/.env` has a real Anthropic key.
  - **Steps:**
    1. `rm -rf docker/artifacts/* && touch docker/artifacts/.gitkeep`
    2. `cd docker && ./run.sh`
    3. Wait (10–15 min).
  - **Expected:**
    - `docker compose` exits 0.
    - `docker/artifacts/reward.txt` contains `1`.
    - At least one `.db` OR `.png` file in `docker/artifacts/`.
    - `docker/artifacts/agent.log` contains the substring `instrmcp` (tool call).
    - `docker/artifacts/result.json` parses as JSON and has `"exit_code": 0`.

- [ ] **MT-7: Result JSON is well-formed.**
  - **Steps:** `jq . docker/artifacts/result.json`
  - **Expected:** valid JSON with keys `task_id`, `exit_code`, `duration_seconds`, `prompt_bytes`, `db_count`, `png_count`, `model`.

## Failure modes (optional — only if something broke)

- [ ] **MT-8: Missing API key is detected.**
  - **Steps:** comment out `ANTHROPIC_API_KEY` in `docker/.env`, run `./docker/run.sh`.
  - **Expected:** agent container exits non-zero; `agent.log` has `ERROR: ANTHROPIC_API_KEY is not set`; reward=0.

- [ ] **MT-9: Sidecar cwd accepts `.db` writes.**
  - **Context:** `docker/artifacts/` is bind-mounted RW in the sidecar at `/app/artifacts`. If the sidecar's Jupyter kernel writes `.db` files elsewhere (e.g., the RO `/app/task/Databases`), artifacts will be empty and reward=0 even on a successful run.
  - **Steps:** after MT-6, run `docker compose logs instrmcp | grep -Ei '(database|\.db|artifact)'` and `ls -R docker/artifacts/`.
  - **Expected:** `.db` files present. If not, open a patch against `qdevbench/docker/sidecar-base/auto_init.py` to set the kernel cwd to `/app/artifacts`.
```

- [ ] **Step 2: Verify structure**

Run: `grep -c '^- \[ \]' manual_test.md`
Expected: 9 (one per test case).

- [ ] **Step 3: Commit**

```bash
git add manual_test.md
git commit -m "Add manual_test.md for Phase 27 Docker E2E"
```

---

## Task 13: Execute manual tests

**Files:**
- Modify: `manual_test.md` (mark results)
- Modify: `TODO.md` (tick the final unchecked item)

This task has NO code changes — it's an execution checkpoint. If the agent-test skill auto-triggers here, run it. Otherwise step through the `manual_test.md` cases manually.

- [ ] **Step 1: Run MT-1 through MT-5**

For each test case in order, execute the steps as written and mark `[x]` on pass or `[F]` on fail in `manual_test.md`.

- [ ] **Step 2: Run MT-6 (the E2E)**

```bash
cd docker
./run.sh
```

Wait for completion (~10–15 min). Inspect:

```bash
cat docker/artifacts/reward.txt
jq . docker/artifacts/result.json
ls -la docker/artifacts/
grep -E '(instrmcp|ERROR|qdevbot)' docker/artifacts/agent.log | head -30
```

- [ ] **Step 3: Record failure details if reward=0**

If `reward.txt` is `0`:
- Copy `agent.log` highlights into `manual_test.md` under MT-6.
- Run MT-9 to diagnose sidecar cwd.
- File a follow-up under "Phase 27 follow-ups" in `TODO.md` and do NOT mark Task 13 complete — the spec explicitly requires a working E2E.

- [ ] **Step 4: Update `TODO.md` on success**

If `reward=1`, edit TODO.md: change
```
- [ ] First end-to-end run: `reward.txt == 1`, ...
```
to `- [x] First end-to-end run: ...`.

- [ ] **Step 5: Commit results**

```bash
git add manual_test.md TODO.md
git commit -m "Record Phase 27 manual test results"
```

---

## Completion Criteria

All of the following must be true:

1. Every task above marked complete.
2. `./docker/run.sh` produces `reward.txt == 1`.
3. `docker/artifacts/` contains at least one `.db` or `.png`.
4. `docker/artifacts/agent.log` shows at least one `instrmcp` tool call line.
5. `TODO.md`'s Phase 27 block has every checkbox ticked.
6. `manual_test.md` has MT-1 through MT-7 marked pass.

At that point the E2E harness is ready for expansion into rubric grading or multi-task suites (follow-up phases called out in the spec).
