# qdevBot E2E agent image.
# Built from repo root (`docker compose` sets the context to ..).
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils ca-certificates jq \
      python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install deps (including devDependencies — we need typescript to build the CLI).
COPY package.json package-lock.json tsconfig.json ./
# @vscode/ripgrep downloads its prebuilt binary from GitHub releases on
# install; anonymous IPs hit GH API rate limits (HTTP 403). Pass a token
# through to bypass — the build still succeeds without it on warm caches
# but cold builds need it.
ARG GITHUB_TOKEN=
ENV GITHUB_TOKEN=$GITHUB_TOKEN
RUN npm ci --include=dev

# Build + link the CLI.
# `workspace/` is the default template that `qdevbot onboard` copies into
# $HOME/.qdevbot/workspace — it MUST ship with the image.
COPY src ./src
COPY workspace ./workspace
RUN npx tsc && npm link

# Entrypoint lives under docker/agent/ in the repo.
COPY docker/agent/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
