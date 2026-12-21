# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts components.json ./
COPY apps ./apps
RUN npm run typecheck && npm run build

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
COPY --from=build /build/apps/smbot-daemon/release/smbot-daemon.cjs ./apps/smbot-daemon/release/
COPY --chown=node:node prompts ./prompts
COPY --chown=node:node templates ./templates
COPY --chown=node:node eabot_config/smbot.config.example.json ./eabot_config/config.json
COPY deploy/cloud/daemon-entrypoint.sh deploy/cloud/app-health.mjs ./bin/
USER node
RUN dsh-acp --prefetch-runtime
CMD ["node", "dist/smbot/index.js"]
