#!/usr/bin/env bash
# Sandboxed agentic grader entrypoint.
#
# Runs codex (gpt-5.5, high reasoning by default) against a populated /grade
# directory and captures its structured verdict to /grade/out/last_message.json.
# The host wrapper (qdevbot/bench/codex_grader.py) populates /grade and parses
# the result back into the canonical grade.json schema.
set -euo pipefail

GRADE_DIR="${GRADE_DIR:-/grade}"
OUT_DIR="$GRADE_DIR/out"
MODEL="${QDEVBOT_GRADER_MODEL:-gpt-5.5}"
EFFORT="${QDEVBOT_GRADER_EFFORT:-high}"

mkdir -p "$OUT_DIR"

[[ -f "$GRADE_DIR/task.json" ]]     || { echo "[grader] ERROR: missing $GRADE_DIR/task.json" >&2; exit 2; }
[[ -f "$GRADE_DIR/response.txt" ]]  || { echo "[grader] ERROR: missing $GRADE_DIR/response.txt" >&2; exit 2; }

echo "[grader] model=$MODEL effort=$EFFORT cwd=$GRADE_DIR" >&2

# Container IS the sandbox → bypass codex's own (nested landlock/seccomp does
# not work in docker). stdin closed so codex does not block reading it.
set +e
codex exec \
  --dangerously-bypass-approvals-and-sandbox \
  --skip-git-repo-check \
  --ephemeral \
  -C "$GRADE_DIR" \
  -m "$MODEL" \
  -c model_reasoning_effort="$EFFORT" \
  --output-schema /opt/grader/schema.json \
  -o "$OUT_DIR/last_message.json" \
  "$(cat /opt/grader/GRADE_PROMPT.md)" </dev/null
CODEX_EXIT=$?
set -e
echo "[grader] codex exited $CODEX_EXIT" >&2

if [[ ! -s "$OUT_DIR/last_message.json" ]]; then
  echo "[grader] ERROR: no verdict written to $OUT_DIR/last_message.json" >&2
  exit "$([[ $CODEX_EXIT -ne 0 ]] && echo "$CODEX_EXIT" || echo 1)"
fi

echo "[grader] verdict: $(cat "$OUT_DIR/last_message.json")" >&2
exit 0
