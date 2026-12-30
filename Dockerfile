# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS island
WORKDIR /build
COPY apps/island/package*.json apps/island/
RUN npm --prefix apps/island ci --ignore-scripts --no-audit --no-fund
COPY apps/island/ apps/island/
ARG ISLAND_BUILD
# Local images without a release number omit the desktop packages.
RUN --mount=type=secret,id=island_key \
    set -eu; mkdir -p dist/island runtimes; \
    if [ -n "$ISLAND_BUILD" ]; then \
      export ISLAND_SIGNING_KEY=/run/secrets/island_key; \
      for platform in win32-x64 darwin-arm64 darwin-x64 linux-x64; do \
        node apps/island/build.mjs "$platform"; \
        mkdir "runtimes/$platform"; \
        mv "dist/island/$platform/runtime.zip" "runtimes/$platform/"; \
      done; \
    fi

FROM node:22-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts components.json ./
COPY apps ./apps
RUN npm run typecheck && npm run build

# Low-space deployment for the verified 10268da3 runtime. The web dependencies
# are bundled by Vite. Server dependencies match the pinned image.
FROM ghcr.io/carlehyy/servicemanagerbot@sha256:6f62051c60471797515187832664fd315aa33a17226a4520cb4a5f3c7046dada AS cloud-patch
USER root
RUN rm -r /app/dist/smbot /app/dist/web
COPY --from=build /build/dist ./dist
# Preserve byte-identical Electron archives in the base layer.
RUN --mount=type=bind,from=island,source=/build/runtimes,target=/runtimes \
    set -eu; cd /runtimes; \
    for archive in */runtime.zip; do \
      test -s "$archive"; \
      dest="/app/dist/island/$archive"; \
      if [ ! -f "$dest" ] || [ "$(sha256sum < "$archive")" != "$(sha256sum < "$dest")" ]; then \
        install -D -m 644 "$archive" "$dest"; \
      fi; \
    done
COPY --link --from=island /build/dist/island/ /app/dist/island/
COPY --from=build /build/apps/smbot-daemon/release/ ./apps/smbot-daemon/release/
COPY package.json package-lock.json ./
COPY deploy/cloud/daemon-entrypoint.sh ./bin/
# Enable manifest installation. No HTTP connection without an operator-supplied policy.
ENV SMBOT_PLUGIN_HTTP_ENABLED=1 SMBOT_PLUGIN_HTTP_TARGETS_FILE=/app/eabot_config/personal-http-targets.json
USER node
RUN node -e 'require("node:assert/strict").equal(require("./node_modules/jose/package.json").version, "6.3.1"); import("./dist/smbot/admin/employee-editor.js")'

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
# 工作空间在平台本地转换文档，云端 Daemon 使用同一镜像读取 Git 状态。
RUN apt-get update \
    && apt-get install -y --no-install-recommends git libreoffice-writer libreoffice-calc libreoffice-impress fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    SMBOT_OFFICE_WARMUP=1 \
    DSH_ACP_CACHE_DIR=/opt/dsh-cache
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npm install --global --no-audit --no-fund @openma/deepseek-harness-acp@0.4.44 \
    && npm cache clean --force \
    && install -d -o node -g node /opt/dsh-cache /app/data /app/logs /app/eabot_config /work
COPY --from=build /build/dist ./dist
COPY --link --from=island /build/runtimes/ /app/dist/island/
COPY --link --from=island /build/dist/island/ /app/dist/island/
COPY --from=build /build/apps/smbot-daemon/release/ ./apps/smbot-daemon/release/
COPY --chown=node:node prompts ./prompts
COPY --chown=node:node templates ./templates
COPY --chown=node:node eabot_config/smbot.config.example.json ./eabot_config/config.json
COPY deploy/cloud/daemon-entrypoint.sh deploy/cloud/app-health.mjs ./bin/
# Enable manifest installation. No HTTP connection without an operator-supplied policy.
ENV SMBOT_PLUGIN_HTTP_ENABLED=1 SMBOT_PLUGIN_HTTP_TARGETS_FILE=/app/eabot_config/personal-http-targets.json
USER node
RUN dsh-acp --prefetch-runtime
CMD ["node", "dist/smbot/index.js"]
