# syntax=docker/dockerfile:1

# ---- production dependencies ------------------------------------------------
FROM node:26-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ---- build (server + admin SPA) --------------------------------------------
FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
COPY admin-ui ./admin-ui
RUN npm run build

# ---- runtime ----------------------------------------------------------------
FROM node:26-bookworm-slim AS runtime

ENV NODE_ENV=production \
    API_PORT=4300 \
    API_HOST=0.0.0.0 \
    MEDIA_ROOT=/media \
    TRACKER_DB_PATH=/data/media-tracker.sqlite

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/admin-ui/dist ./admin-ui/dist
COPY package.json ./

# /media is the karaoke library (curated renames write here); /data is the
# tracker's own SQLite volume. Admin secrets are supplied at runtime, never baked.
# The application itself stays root-owned and read-only for the runtime user.
RUN mkdir -p /media /data \
 && chown node:node /media /data

USER node
EXPOSE 4300

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.API_PORT || 4300) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
