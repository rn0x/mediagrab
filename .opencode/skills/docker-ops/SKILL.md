---
name: Docker and Release Ops
description: "Operate and modify the Docker image, docker-compose stack, environment variables, tool auto-updates, healthchecks, and production troubleshooting for the bot. Use when editing Dockerfile/compose, changing env config, updating pinned tool versions, or diagnosing deployment issues."
---

# Docker & Release Ops

## Image contents (`Dockerfile`)

- Base `node:26-bookworm-slim`, user `node` (non-root), `WORKDIR /app`, volume `/data`.
- apt: `python3 python3-venv ffmpeg aria2 ca-certificates curl tar xz-utils unzip tini procps`.
- `/opt/venv`: `yt-dlp[default,curl-cffi]==${YTDLP_VERSION}` + `gallery-dl==${GALLERYDL_VERSION}` + `bgutil-ytdlp-pot-provider==${BGUTIL_VERSION}`; `chown -R node:node /opt/venv` so runtime pip updates work. Exposed via `TOOLS_PIP_VENV=/opt/venv` and PATH.
- Deno from GitHub release zip (`DENO_VERSION`), installed at `/usr/local/bin/deno`.
- `COPY src ./src`, `COPY scripts ./scripts`, `COPY locales ./locales`; `.dockerignore` must never exclude `locales/` (translations are loaded at runtime from `/app/locales`). Adding/editing a locale file requires rebuilding the image (or mounting `locales/`).
- `npm ci --omit=dev` (only `grammy` + transitive deps).
- `ENTRYPOINT ["/usr/bin/tini","--"]`, `CMD ["node","src/index.mjs"]`.
- `HEALTHCHECK` runs `node scripts/healthcheck.mjs` → checks freshness (`HEARTBEAT_MAX_AGE_MS`, default 120s) of `/data/heartbeat`.
- Default `NODE_OPTIONS=--max-old-space-size=512`, `DATA_DIR=/data`.

Build args (defaults should stay in sync with the latest verified releases):
`YTDLP_VERSION=2026.12.12`, `GALLERYDL_VERSION=1.32.23`, `BGUTIL_VERSION=2.0.2`, `DENO_VERSION=2.9.10`, `TARGETARCH=amd64`.
When bumping `BGUTIL_VERSION`, bump the `pot-provider` image tag in `docker-compose.yml` to the **same** version (plugin and token server must match). `TARGETARCH=arm64` maps Deno asset to `aarch64`.

## docker-compose

- `bot` service builds from `.`, reads the same `.env` via variable interpolation (`${VAR:-default}`) — `env_file` is intentionally not used so missing `.env` yields a clear `${BOT_TOKEN:?...}` error.
- Volume `botdata:/data` holds SQLite DB (`bot.sqlite` + WAL), `files/` cache (24h), `work/` temp, `cookies/`, `tools/` (runtime-downloaded yt-dlp/deno/ffmpeg + state.json + venv), `logs/app.log`, `heartbeat`.
- `pot-provider` service: `brainicism/bgutil-ytdlp-pot-provider:2.0.2` (no published ports needed; bot reaches it at `http://pot-provider:4416`). Bot env `POT_PROVIDER_URL` defaults to that inside Compose. To disable: remove service + set `POT_PROVIDER_URL=` empty.
- `TELEGRAM_API_ROOT` is optional; when using a local Bot API server (`--local`), point it to that server. Auto upload limit becomes 2000MB (`config.autoMaxFileSizeMb`), otherwise 50MB. With `--local`, files are downloaded from Telegram via `<apiRoot>/file/bot<token>/<path>` for cookie uploads.
- `PROXY_URL` is passed to yt-dlp (`--proxy`) and gallery-dl (`--proxy`) and exported as HTTP(S)_PROXY for child processes. Tool-update fetches (GitHub/PyPI/pip) do NOT use it. A clean residential IP is the strongest fix for YouTube bot checks.

## Tool auto-update semantics

- Scheduler ticks `tools.tick()` 60s after startup, then every 30 min. `tick()` checks due times: tools every `AUTO_UPDATE_INTERVAL_HOURS` (24h), ffmpeg every `FFMPEG_UPDATE_INTERVAL_HOURS` (168h) if enabled. Only runs when `settings.autoUpdateTools` (admin setting) is true; ffmpeg additionally respects `AUTO_UPDATE_FFMPEG` env.
- Docker (`mode='pip'`): `pip install -U yt-dlp[default,curl-cffi] gallery-dl` in `/opt/venv` every daily check; Deno updated from GitHub if newer; FFmpeg updated from BtbN when the asset `digest` changes (baseline-skip on first scheduled check when a system ffmpeg exists; manual admin run bypasses baseline).
- Local (`mode='release'`): yt-dlp from GitHub assets (`SHA2-256SUMS` verification) into `data/tools`; gallery-dl venv (`data/tools/venv`) created with detected Python, updates comparison against `https://pypi.org/pypi/gallery-dl/json`; Deno into `data/tools`; all atomic replace after running `--version` validation.
- Updates never restart the bot; in-flight jobs keep using old binaries, new jobs spawn the new ones. pip updates inside a container are lost when the container is recreated from the image; the next scheduled check re-upgrades. Update notifications go to admins only when something changed or errored.
- `state.json` under `data/tools` persists `checkedAt`, `ffmpegCheckedAt`, `ffmpegDigest`, `lastUpdateSummary`.

## Environment checklist (keep in sync: `src/config.mjs` ↔ `.env.example` ↔ `compose` ↔ `README`)

`BOT_TOKEN`*, `ADMIN_IDS`*, `DATA_DIR`, `TELEGRAM_API_ROOT`, `PROXY_URL`, `POT_PROVIDER_URL`, `GITHUB_TOKEN`, `TOOLS_PIP_VENV`, `AUTO_UPDATE_TOOLS`, `AUTO_UPDATE_FFMPEG`, `AUTO_UPDATE_INTERVAL_HOURS`, `FFMPEG_UPDATE_INTERVAL_HOURS`, `WORKER_CONCURRENCY`, `LOG_LEVEL`, `TZ`, tool path overrides (`YTDLP_PATH`, `GALLERYDL_PATH`, `FFMPEG_PATH`, `FFPROBE_PATH`, `DENO_PATH`, `PYTHON_BIN`), `SKIP_TOOLS_BOOTSTRAP`. (`*` = required.)

## Deploy / upgrade runbook

```bash
# Build & start
docker compose up -d --build
docker compose ps
docker compose logs -f bot                 # JSON-ish log lines; expect "Bot is now receiving updates"
docker compose exec bot node scripts/doctor.mjs

# Upgrade pinned tool versions (edit args or pass env)
YTDLP_VERSION=2026.12.12 GALLERYDL_VERSION=1.32.23 BGUTIL_VERSION=2.0.2 DENO_VERSION=2.9.10 \
  docker compose up -d --build

# Backup persistent data (SQLite + files + cookies + state)
docker run --rm -v media-downloader_botdata:/data -v "$PWD:/backup" alpine \
  tar czf /backup/botdata-$(date +%F).tgz -C /data .

# Local Bot API (optional, separate container/host):
#   telegram-bot-api --api-id=... --api-hash=... --local --http-port=8081
#   then set TELEGRAM_API_ROOT=http://host:8081 and restart the bot.
```

Volume name is `<compose-project>_botdata` (default project = directory name, e.g. `mediagrab_botdata` when cloned as `mediagrab`). SQLite runs in WAL mode; stop the container or use `sqlite3 .backup` for consistent DB snapshots.

## Troubleshooting matrix

| Symptom | Checks |
|---|---|
| Container restarts / `bot.start failed` | invalid `BOT_TOKEN`, network egress to api.telegram.org, token revoked |
| Healthcheck unhealthy during first boot | local bootstrap/downloading tools too slow; increase `start-period` or prebuild; check heartbeat file `/data/heartbeat` |
| `Sign in to confirm you're not a bot` | `pot-provider` running & `POT_PROVIDER_URL` set; `/opt/venv` has `bgutil-ytdlp-pot-provider`; Deno installed; residential proxy via `PROXY_URL`; YouTube cookies |
| pip update permission denied | ensure image kept `chown -R node:node /opt/venv`; container not running as root/read-only fs |
| `TOOL_MISSING` for gallery-dl/deno | image build failed pip/Deno steps; check build logs; locally run bot once to bootstrap |
| Files not playing inline | codec not H.264/AAC → delivered as document by design (no slow transcode); raise `maxVideoHeight`? lower for size |
| Large files rejected | raise local Bot API 2000MB path (`TELEGRAM_API_ROOT`) or lower `maxVideoHeight`; height ladder auto-tries 720/480/360 |
| Cache not used | expired (`cacheTtlHours`), different output profile (cache key includes height/format), or invalid file_id caused invalidation |
| Disk filling up | check `data/files` vs TTL cleanup, `logs/app.log` rotation (10MB at startup), job temp cleanup; `docker system df` |

## Changing ops files safely

- Keep `.dockerignore` excluding `data`, `.env`, `tests`, `.opencode`, `node_modules`, `AGENTS.md`.
- After editing Dockerfile/compose, mentally verify: env var name matches `config.mjs`, path is under `/data`, permissions for `node` user, and no new build-time network dependency without fallback.
- Do not add Docker `init: true` duplicating tini unnecessarily on the bot service; `pot-provider` uses `init: true` because it has no tini entrypoint.
- Keep README + `.env.example` updated whenever adding/removing env vars or admin settings; `npm run check && npm test` before finishing.
