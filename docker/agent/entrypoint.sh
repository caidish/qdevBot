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
