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
FINAL_RESPONSE_FILE="$ARTIFACTS_DIR/final_response.txt"
TIMEOUT_SEC="${QDEVBOT_TIMEOUT_SEC:-900}"
MIN_RESPONSE_BYTES="${QDEVBOT_MIN_RESPONSE_BYTES:-200}"

mkdir -p "$ARTIFACTS_DIR"
: > "$FINAL_RESPONSE_FILE"

log() { printf '[entrypoint] %s\n' "$*" | tee -a "$LOG_FILE" >&2; }

fail() {
  local msg="$1"
  log "ERROR: $msg"
  printf '0\n' > "$REWARD_FILE"
  exit 1
}

# 1. Credentials sanity check.
# Accept either: (a) mounted host config at /host-config with a model.json, or
# (b) ANTHROPIC_API_KEY env var. At least one must be usable.
HOST_CONFIG_DIR="/host-config"
HAS_HOST_CONFIG=0
if [[ -d "$HOST_CONFIG_DIR" && -f "$HOST_CONFIG_DIR/model.json" ]]; then
  HAS_HOST_CONFIG=1
fi
if [[ $HAS_HOST_CONFIG -eq 0 && -z "${ANTHROPIC_API_KEY:-}" ]]; then
  fail "no credentials: neither /host-config/model.json nor ANTHROPIC_API_KEY is available"
fi

log "Task ID: ${TASK_ID:-unknown}"

# 2. Workspace onboard (idempotent; writes defaults, preserves existing configs).
log "Running qdevbot onboard"
qdevbot onboard >> "$LOG_FILE" 2>&1 || fail "qdevbot onboard failed"
mkdir -p "$CONFIG_DIR"

# 3. Config propagation + override.
if [[ $HAS_HOST_CONFIG -eq 1 ]]; then
  log "Copying host config from $HOST_CONFIG_DIR into $CONFIG_DIR"
  cp "$HOST_CONFIG_DIR"/*.json "$CONFIG_DIR/" 2>/dev/null || true
fi

log "Writing instrmcp.json pointing at sidecar (overrides any host value)"
cat > "$CONFIG_DIR/instrmcp.json" <<'JSON'
{
  "url": "http://instrmcp:8456/mcp"
}
JSON

if [[ -n "${QDEVBOT_MODEL:-}" ]]; then
  log "QDEVBOT_MODEL=$QDEVBOT_MODEL (not overwriting full model.json; set in model.json directly if needed)"
fi

# 4. Prompt assembly.
INSTR_DIR="${INSTRUCTIONS_DIR:-/instructions}"
if [[ ! -f "$INSTR_DIR/instruction.md" ]]; then
  fail "missing $INSTR_DIR/instruction.md"
fi
PROMPT="$(cat "$INSTR_DIR/instruction.md")"
if [[ -f "$INSTR_DIR/agent_memory.md" ]]; then
  PROMPT="$PROMPT

---

$(cat "$INSTR_DIR/agent_memory.md")"
fi
PROMPT_BYTES="${#PROMPT}"
log "Prompt assembled ($PROMPT_BYTES bytes) from $INSTR_DIR"

# 5. Run agent (bounded by timeout; never let set -e kill us on non-zero).
log "Running qdevbot -m (timeout=${TIMEOUT_SEC}s)"
START_TS=$(date +%s)
set +e
timeout --preserve-status "${TIMEOUT_SEC}" qdevbot -m "$PROMPT" >> "$LOG_FILE" 2>&1
EXIT_CODE=$?
set -e
END_TS=$(date +%s)
DURATION=$(( END_TS - START_TS ))
python3 - "$LOG_FILE" "$FINAL_RESPONSE_FILE" <<'PY' || true
import json
import sys
from pathlib import Path

log_path = Path(sys.argv[1])
out_path = Path(sys.argv[2])
text = log_path.read_text(errors="replace") if log_path.exists() else ""
decoder = json.JSONDecoder()
response = ""
idx = 0

while True:
    start = text.find("{", idx)
    if start < 0:
        break
    try:
        data, end = decoder.raw_decode(text, start)
    except json.JSONDecodeError:
        idx = start + 1
        continue
    if isinstance(data, dict) and "response" in data:
        response = str(data.get("response") or "")
    idx = max(end, start + 1)

out_path.write_text(response)
PY
RESPONSE_BYTES=$(wc -c < "$FINAL_RESPONSE_FILE" | tr -d ' ')
log "qdevbot exited with code $EXIT_CODE after ${DURATION}s"

# 6. Artifact collection.
# Count .db / .png files present in /artifacts (sidecar writes here via shared mount).
DB_COUNT=$(find "$ARTIFACTS_DIR" -maxdepth 4 -type f -name '*.db'  | wc -l | tr -d ' ')
PNG_COUNT=$(find "$ARTIFACTS_DIR" -maxdepth 4 -type f -name '*.png' | wc -l | tr -d ' ')
log "Artifacts found: .db=$DB_COUNT .png=$PNG_COUNT response_bytes=$RESPONSE_BYTES"

cat > "$RESULT_FILE" <<JSON
{
  "task_id": "${TASK_ID:-unknown}",
  "exit_code": $EXIT_CODE,
  "duration_seconds": $DURATION,
  "prompt_bytes": $PROMPT_BYTES,
  "db_count": $DB_COUNT,
  "png_count": $PNG_COUNT,
  "response_bytes": $RESPONSE_BYTES,
  "model": "${QDEVBOT_MODEL:-default}"
}
JSON

# 7. Reward.
if [[ $EXIT_CODE -eq 0 && ( $DB_COUNT -gt 0 || $PNG_COUNT -gt 0 || $RESPONSE_BYTES -ge $MIN_RESPONSE_BYTES ) ]]; then
  printf '1\n' > "$REWARD_FILE"
  log "SUCCESS reward=1"
  exit 0
else
  printf '0\n' > "$REWARD_FILE"
  log "FAIL reward=0 (exit=$EXIT_CODE, db=$DB_COUNT, png=$PNG_COUNT, response_bytes=$RESPONSE_BYTES)"
  exit 1
fi
