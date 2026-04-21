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
