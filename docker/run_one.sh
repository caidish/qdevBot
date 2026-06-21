#!/usr/bin/env bash
# Run a single qdevbench task in Docker (agent + instrmcp sidecar).
#
# Required flags:
#   --task-dir          absolute path to a qdevbench task dir (contains .data/task.json)
#   --task-id           short id (e.g. QDB_11I1RKMGG) for naming + result.json
#   --instructions-dir  absolute path to dir containing instruction.md + agent_memory.md
#   --artifacts-dir     absolute path; will receive .db / .png / agent.log / result.json
#   --trace-file        absolute path to write the JSONL trace (will be touched if absent)
#   --project           docker compose project name (must be unique per parallel slot)
#
# Optional:
#   --timeout-sec       per-task timeout in seconds (default 900)
#   --seed              deterministic model sampling seed
#
# Exit code: 0 on smoke success (reward=1), 1 otherwise.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

TASK_DIR=""
TASK_ID=""
INSTR_DIR=""
ARTIFACTS_DIR=""
TRACE_FILE=""
PROJECT=""
TIMEOUT_SEC="${QDEVBOT_TIMEOUT_SEC:-900}"
SEED=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --task-dir) TASK_DIR="$2"; shift 2 ;;
    --task-id) TASK_ID="$2"; shift 2 ;;
    --instructions-dir) INSTR_DIR="$2"; shift 2 ;;
    --artifacts-dir) ARTIFACTS_DIR="$2"; shift 2 ;;
    --trace-file) TRACE_FILE="$2"; shift 2 ;;
    --project) PROJECT="$2"; shift 2 ;;
    --timeout-sec) TIMEOUT_SEC="$2"; shift 2 ;;
    --seed) SEED="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

for v in TASK_DIR TASK_ID INSTR_DIR ARTIFACTS_DIR TRACE_FILE PROJECT; do
  if [[ -z "${!v}" ]]; then echo "ERROR: --$(echo $v | tr '[:upper:]_' '[:lower:]-') is required" >&2; exit 2; fi
done

if [[ ! -f .env ]]; then
  echo "ERROR: $HERE/.env not found. cp .env.example .env && \$EDITOR .env" >&2
  exit 2
fi

if ! docker image inspect qdevbench-sidecar-base:latest >/dev/null 2>&1; then
  echo "ERROR: qdevbench-sidecar-base:latest not built. See docker/README.md." >&2
  exit 2
fi

mkdir -p "$ARTIFACTS_DIR"
mkdir -p "$(dirname "$TRACE_FILE")"
: > "$TRACE_FILE"   # truncate / create
rm -f "$ARTIFACTS_DIR/reward.txt" "$ARTIFACTS_DIR/result.json" "$ARTIFACTS_DIR/agent.log"

# Always tear down on exit, even on crash.
cleanup() {
  docker compose -p "$PROJECT" --env-file .env down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT

export COMPOSE_ARTIFACTS_DIR="$ARTIFACTS_DIR"
export COMPOSE_TASK_DIR="$TASK_DIR"
export COMPOSE_INSTRUCTIONS_DIR="$INSTR_DIR"
export COMPOSE_TRACE_FILE="$TRACE_FILE"
export TASK_ID="$TASK_ID"
export QDEVBOT_TIMEOUT_SEC="$TIMEOUT_SEC"
if [[ -n "$SEED" ]]; then
  export QDEVBOT_SEED="$SEED"
fi

echo "[run_one.sh] project=$PROJECT task=$TASK_ID timeout=${TIMEOUT_SEC}s seed=${QDEVBOT_SEED:-unset}"
docker compose -p "$PROJECT" --env-file .env up --build --abort-on-container-exit
EXIT=$?

if [[ -f "$ARTIFACTS_DIR/reward.txt" ]]; then
  REWARD="$(cat "$ARTIFACTS_DIR/reward.txt")"
  echo "[run_one.sh] reward=$REWARD"
else
  echo "[run_one.sh] no reward.txt produced"
fi

exit $EXIT
