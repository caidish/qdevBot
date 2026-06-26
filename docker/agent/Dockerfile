# qdevBot E2E agent image.
# Built from repo root (`docker compose` sets the context to ..).
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils ca-certificates jq \
      python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install deps once; source changes should not invalidate this cached layer.
COPY package.json package-lock.json tsconfig.json ./
# @vscode/ripgrep downloads its prebuilt binary from GitHub releases on
# install; anonymous IPs hit GH API rate limits (HTTP 403). Pass a token
# through to bypass — the build still succeeds without it on warm caches
# but cold builds need it.
ARG GITHUB_TOKEN=
ENV GITHUB_TOKEN=$GITHUB_TOKEN
RUN npm ci --include=dev

# The harness bind-mounts host-built dist/ and workspace/ at runtime.
RUN printf '%s\n' '#!/usr/bin/env bash' 'exec node /app/dist/cli.js "$@"' > /usr/local/bin/qdevbot \
    && chmod +x /usr/local/bin/qdevbot

# Entrypoint lives under docker/agent/ in the repo.
COPY docker/agent/entrypoint.sh /entrypoint.sh
COPY docker/agent/extract_response.py /extract_response.py
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
