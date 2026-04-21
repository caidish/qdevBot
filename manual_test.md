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

- [x] **MT-6: Full E2E run produces reward=1.** (2026-04-21: 599s, 3 .db files, 2 .png heatmaps, model custom-openai/gpt-5.4)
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
