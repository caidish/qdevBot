# Sandboxed agentic grader image: codex CLI + python data tools.
# Build from the repo root: `docker build -f docker/grader/Dockerfile -t qdevbot-grader:latest .`
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils ca-certificates jq \
      python3 python3-numpy python3-pandas \
    && rm -rf /var/lib/apt/lists/*

# Codex CLI, pinned to the host version for reproducibility.
ARG CODEX_VERSION=0.142.3
RUN npm install -g @openai/codex@${CODEX_VERSION}

# Grader assets. config.toml defines the physcai "crs" provider; the API key
# is NOT baked in — the host mounts ~/.codex/auth.json read-only at runtime.
RUN mkdir -p /opt/grader /root/.codex
COPY docker/grader/GRADE_PROMPT.md /opt/grader/GRADE_PROMPT.md
COPY docker/grader/schema.json     /opt/grader/schema.json
COPY docker/grader/config.toml     /root/.codex/config.toml
COPY docker/grader/grade.sh        /grade.sh
RUN chmod +x /grade.sh

ENTRYPOINT ["/grade.sh"]
