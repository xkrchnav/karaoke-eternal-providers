# syntax=docker/dockerfile:1

# ---- dependencies -----------------------------------------------------------
FROM node:26-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ---- build ------------------------------------------------------------------
FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build

# ---- runtime ----------------------------------------------------------------
FROM node:26-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=3030 \
    MEDIA_ROOT=/mnt/karaoke \
    TMP_DIR=/tmp/karaoke-provider

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public

# The application stays root-owned and read-only for the runtime user. The media
# folder is a bind mount owned by PUID/PGID; the scratch folder is sticky and
# world-writable like /tmp, so any PUID can create its private job directories.
RUN mkdir -p /mnt/karaoke /tmp/karaoke-provider \
 && chown node:node /mnt/karaoke \
 && chmod 1777 /tmp/karaoke-provider

USER node
EXPOSE 3030

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3030) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
