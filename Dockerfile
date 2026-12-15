FROM node:20-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential python3 ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci
COPY web/ ./web/
COPY workspace-ui/ ./workspace-ui/
COPY shared/ ./shared/
RUN cd web \
    && npm run compile \
    && node -e "require('fs').cpSync('../workspace-ui','public',{recursive:true})" \
    && npm prune --omit=dev

FROM node:20-bookworm-slim AS runtime
ENV NODE_ENV=production \
    OPENTUI_NO_OPEN=1 \
    HOST=0.0.0.0 \
    PORT=7437 \
    OPENTUI_CACHE_DIR=/data/cache \
    DB_SQLITE_DIR=/data/db
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/cache /data/db /data/workspaces \
    && chown -R node:node /data /app
COPY --from=build --chown=node:node /app/web ./web
COPY --from=build --chown=node:node /app/workspace-ui ./workspace-ui
COPY --from=build --chown=node:node /app/shared ./shared
USER node
EXPOSE 7437
CMD ["sh", "-c", "node web/out/server.js --host 0.0.0.0 --port \"${PORT:-7437}\" --cwd /data/workspaces/project --no-open"]
