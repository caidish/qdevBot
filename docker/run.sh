#!/usr/bin/env bash
# Backwards-compatible Phase 27 smoke entrypoint.
# Delegates to run_one.sh with the canonical QDB_11I1RKMGG task path.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

TASK_ID="QDB_11I1RKMGG"
QDEVBENCH_ROOT="${QDEVBENCH_ROOT:-$HOME/Documents/GitHub/qdevbench}"
TASK_DIR="$QDEVBENCH_ROOT/benchmark_silver/$TASK_ID"

if [[ ! -d "$TASK_DIR" ]]; then
  echo "ERROR: task dir not found: $TASK_DIR" >&2
  echo "Set QDEVBENCH_ROOT to your qdevbench checkout." >&2
  exit 2
fi

# Generate instructions into the historical artifacts/ subtree so existing
# users still get a familiar layout.
ARTIFACTS_DIR="$HERE/artifacts"
INSTR_DIR="$ARTIFACTS_DIR/instructions"
TRACE_FILE="$ARTIFACTS_DIR/trace.jsonl"
mkdir -p "$INSTR_DIR"

python -c "
from pathlib import Path
from qdevbot.bench.instructions import generate_instruction_files
generate_instruction_files(Path('$TASK_DIR'), Path('$INSTR_DIR'))
" || { echo "ERROR: failed to generate instruction files. Is the qdevbot package installed (pip install -e qdevbot)?" >&2; exit 2; }

exec "$HERE/run_one.sh" \
  --task-dir       "$TASK_DIR" \
  --task-id        "$TASK_ID" \
  --instructions-dir "$INSTR_DIR" \
  --artifacts-dir  "$ARTIFACTS_DIR" \
  --trace-file     "$TRACE_FILE" \
  --project        "qdevbot-phase27-smoke"
