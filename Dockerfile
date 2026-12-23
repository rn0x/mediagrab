# syntax=docker/dockerfile:1

# ============================================================
#  MediaGrab - production image
#  Includes: Node.js 26, Python venv with yt-dlp + gallery-dl +
#  bgutil PO-token plugin, FFmpeg, Deno, aria2c.
# ============================================================
FROM node:26-bookworm-slim AS runtime

ARG TARGETARCH=amd64
ARG YTDLP_VERSION=2026.12.12
ARG GALLERYDL_VERSION=1.32.23
ARG BGUTIL_VERSION=2.0.2
ARG DENO_VERSION=2.9.10

ENV NODE_ENV=production \
    DATA_DIR=/data \
    TOOLS_PIP_VENV=/opt/venv \
    PATH="/opt/venv/bin:/usr/local/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    NODE_OPTIONS="--max-old-space-size=512"

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 python3-venv \
        ffmpeg aria2 \
        ca-certificates curl tar xz-utils unzip \
        tini procps \
    && rm -rf /var/lib/apt/lists/*

# Python toolchain inside a dedicated venv (writable by the runtime user so auto-updates persist in the container layer)
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/venv/bin/pip install --no-cache-dir \
        "yt-dlp[default,curl-cffi]==${YTDLP_VERSION}" \
        "gallery-dl==${GALLERYDL_VERSION}" \
        "bgutil-ytdlp-pot-provider==${BGUTIL_VERSION}" \
    && chown -R node:node /opt/venv

# Deno runtime (required by yt-dlp for YouTube JS challenges)
RUN set -eux; \
    arch="${TARGETARCH:-amd64}"; \
    case "$arch" in \
      amd64) deno_arch="x86_64" ;; \
      arm64) deno_arch="aarch64" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/denoland/deno/releases/download/v${DENO_VERSION}/deno-${deno_arch}-unknown-linux-gnu.zip" -o /tmp/deno.zip; \
    unzip -q /tmp/deno.zip -d /usr/local/bin; \
    chmod +x /usr/local/bin/deno; \
    rm -f /tmp/deno.zip; \
    deno --version

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY scripts ./scripts
COPY locales ./locales

RUN mkdir -p /data && chown -R node:node /app /data

USER node
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=10s --start-period=180s --retries=3 \
    CMD ["node", "scripts/healthcheck.mjs"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/index.mjs"]
