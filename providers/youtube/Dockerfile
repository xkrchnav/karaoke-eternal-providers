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

# ---- yt-dlp -----------------------------------------------------------------
# Hash-locked install into a virtualenv that is copied into the runtime image, so
# pip, setuptools and the build tooling never ship. The PO-token plugin lives in
# the same environment, where yt-dlp discovers it.
FROM node:26-bookworm-slim AS ytdlp
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /tmp/requirements.txt
RUN python3 -m venv /opt/yt-dlp \
 && /opt/yt-dlp/bin/pip install --no-cache-dir --disable-pip-version-check \
      --require-hashes --only-binary=:all: -r /tmp/requirements.txt \
 && /opt/yt-dlp/bin/pip uninstall --yes --disable-pip-version-check pip setuptools

# ---- runtime ----------------------------------------------------------------
FROM node:26-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=3030 \
    MEDIA_ROOT=/mnt/karaoke \
    TMP_DIR=/tmp/karaoke-provider \
    PATH=/opt/yt-dlp/bin:$PATH

# ffmpeg pulls Mesa's OpenGL drivers (with LLVM and Z3 for them) and Intel's
# Quick Sync runtime. Nothing links them: they are only loaded for an OpenGL
# context or a QSV session, which yt-dlp's merging, the remux and the
# libx264/AAC fallback never create, so their files are not unpacked (~185 MB).
# The packages stay registered, so dpkg stays consistent; a missing library that
# ffmpeg did link would stop `ffmpeg -version`, which CI runs in the image.
RUN printf '%s\n' \
      'path-exclude /usr/lib/*/dri/*' \
      'path-exclude /usr/lib/*/libLLVM-*' \
      'path-exclude /usr/lib/*/libz3.so*' \
      'path-exclude /usr/lib/*/libmfxhw64.so*' \
      'path-exclude /usr/lib/*/libmfx-tracer.so*' \
      'path-exclude /usr/lib/*/mfx/*' \
      > /etc/dpkg/dpkg.cfg.d/karaoke-provider-slim \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      ffmpeg \
      python3 \
      tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=ytdlp /opt/yt-dlp /opt/yt-dlp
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
