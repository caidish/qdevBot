# qdevBot E2E agent image.
# Built from repo root (`docker compose` sets the context to ..).
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils ca-certificates jq \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
WORKDIR /app

# Install deps first so layer caches across source edits.
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

# Build + link the CLI.
COPY src ./src
RUN npx tsc && npm link

# Entrypoint lives under docker/agent/ in the repo.
COPY docker/agent/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
