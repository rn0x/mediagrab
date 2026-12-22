---
name: Platform Extractors
description: "Diagnose and extend yt-dlp and gallery-dl extraction: platform routing, format selection, cookies, PO tokens, Deno runtime, and output error classification. Use when a platform link fails, returns no media, asks for login, or a new platform/short-link domain must be supported."
---

# Platform Extractors (yt-dlp + gallery-dl)

## Where things live

- URL parsing/canonicalization/routing: `src/core/platforms.mjs`
  - `extractUrls` (preserves text order, 10 max), `resolveShareUrl` (shortener allowlist only),
    `analyzeLink` (validates + canonicalizes + rejects profiles), `getDownloadPlan`, `buildCacheKey`.
- Engine invocation: `src/download/ytdlp.mjs`, `src/download/gallerydl.mjs`, `src/download/dispatcher.mjs`,
  `src/download/ffmpeg.mjs`, `src/download/runner.mjs`.
- Tool versions/updates: `src/tools/manager.mjs`.
- Cookies: `data/cookies/<platform>.txt` via `ToolManager.cookieFileFor(platform)` (Netscape format).
- Error mapping: `src/core/errors.mjs` (`ERROR_DEFS`, `classifyFailure`).

## Routing matrix (video mode)

| Platform | URL shape | Engine order | Why |
|---|---|---|---|
| youtube | watch / youtu.be / shorts / live (canonicalized to watch?v=ID) | `yt-dlp` | Needs Deno + bgutil PO token on servers |
| tiktok | `/@u/video/ID`, vm/vt short links | `yt-dlp → gallery-dl` | yt-dlp has native JS challenge solver (2026.01.29+), always impersonates via curl_cffi |
| tiktok | `/@u/photo/ID` | `tiktok-photos → gallery-dl` | Custom helper: yt-dlp's TikTok extractor reads `imagePost.images` (gallery-dl TikTok web extractor often gets 403) |
| instagram | `/reel/`, `/tv/` | `yt-dlp → gallery-dl` | Video/reel fast path |
| instagram | `/p/` | `gallery-dl → yt-dlp` | Carousels (photos/video/mixed) |
| instagram | `/stories/`, others | `gallery-dl → yt-dlp` | Needs cookies for stories |
| facebook | watch/reel/videos/share/fb.watch | `yt-dlp` | gallery-dl has no Facebook support |
| pinterest | `/pin/ID`, pin.it (resolved) | `gallery-dl → yt-dlp` | Handles image + video pins |
| snapchat | `/spotlight/` | `yt-dlp → gallery-dl` | Direct spotlight extraction |
| snapchat | `/t/`, `/stories/`, `/story/`, `/highlight/` | `gallery-dl → yt-dlp` | gallery-dl Snapchat extractor (since 2026-08) |
| twitter/x | `/<user>/status/<id>`, `/i/status/<id>` | `gallery-dl → yt-dlp` | gallery-dl handles photos + videos + mixed |
| twitter/x | unresolved `t.co` | `yt-dlp → gallery-dl` | yt-dlp follows redirect |
| generic | any other non-root URL | `yt-dlp → gallery-dl` | Broadest coverage first |

Audio mode: YouTube uses direct `yt-dlp` audio. Video-centric platforms (TikTok video, Instagram reels, Pinterest, Snapchat, X) download the clip and extract audio with ffmpeg (`audioFromVideo` / `extractAudio`); TikTok `/photo/` uses yt-dlp with URL variant `/video/` for the background sound; Facebook/generic try direct audio first then video+ffmpeg. If a fresh cached video exists for the URL (with `meta_json`), the worker extracts audio locally from it via ffmpeg first. Also see `tiktok.mjs` (`parseTikTokPostUrl`, `tiktokVideoVariantUrl`, `fetchTikTokPhotoPost`) and `scripts/tiktok_post.py`.

Profile/channel/board/playlist URLs are intentionally rejected (`PROFILE_LINK`) so quotas and queues stay bounded.
If product requirements change, cap items via `maxAlbumItems` + gallery-dl `--range` before allowing them.

## Tool flags that matter (do not regress)

**yt-dlp** (`buildYtDlpArgs`):
- `--ignore-config --no-playlist --newline --no-colors --no-mtime --socket-timeout 20 --retries 3 --fragment-retries 3 --extractor-retries 2`
- `-N <concurrentFragments>` (default 4) for HLS/DASH fragments; optional aria2c (`useAria2` setting + binary present) with `--downloader aria2c --downloader dash,m3u8:native --downloader-args "aria2c:-x 8 -s 8 -k 1M --max-tries=3 --retry-wait=2"`.
- Video selector (prefers Telegram-friendly H.264/AAC MP4, height-capped):
  `bv*[height<=H][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=H][ext=mp4]+ba[ext=m4a]/bv*[height<=H]+ba/b[height<=H]/b`
  + `--merge-output-format mp4 --remux-video mp4`.
- Audio: `-f ba/b -x --audio-format <mp3|m4a|opus> --audio-quality <128K..320K>`.
- `-P workDir -o "%(id)s.%(ext)s" --write-info-json` (metadata parsed by `readMetadata`, JSON excluded from delivery).
- Progress marker: `--progress-template "download:__YTDLP_PROGRESS__%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s"` parsed by `parseProgressLine`.
- If `POT_PROVIDER_URL` set: `--extractor-args youtubepot-bgutilhttp:base_url=<url>`.
- Cookies: `--cookies <file>`; proxy: `--proxy <PROXY_URL>`.

**gallery-dl** (`buildGalleryDlArgs`):
- `--config-ignore -w --no-colors --no-mtime --no-part -d <workDir> -R 2 --http-timeout 20 --range 1-<maxItems> --write-metadata`
- Cookies: `-C <file>`; proxy: `--proxy <url>`; audio fallback adds `--filter "extension in ('mp4','m4v','mov','webm','mkv')"`.
- Outputs + JSON metadata sidecars are scanned by `collectMediaFiles()` (filters json/txt/part/ytdl/temp/hidden) and `readMetadata()`.

**FFmpeg**: `prepareMedia()` uses ffprobe → if container not mp4/mov OR vcodec != h264 OR acodec not in (aac, mp3, none) → lossless `-c copy -movflags +faststart` remux; if still not friendly → send as document (never transcode). Gallery audio fallback uses libmp3lame / aac / libopus.

**Image size ladder** (dispatcher): if total bytes > max file size and mode=video, appends yt-dlp attempts at 720 → 480 → 360 below the current cap (or after a too-large gallery result). If all too large → `FILE_TOO_LARGE`.

## Cookies & auth

- One Netscape `cookies.txt` per platform: `youtube`, `tiktok`, `instagram`, `facebook`, `pinterest`, `snapchat`, `twitter`.
- Admin uploads via `/admin → 🍪 الكوكيز → platform → send as Document` (max 2MB, must have >=1 valid Netscape line; `#HttpOnly_` supported). Stored mode 0600.
- Instagram anonymous requests need `curl_cffi` impersonation (Docker image installs `yt-dlp[default,curl-cffi]`). If missing → error "attempting impersonation, but no impersonate target".
- YouTube servers need BOTH: JS runtime (Deno ≥2.3) and a PO Token provider (`bgutil`, plugin version must equal server image tag), plus ideally a non-datacenter IP (`PROXY_URL`) and/or cookies for restricted videos.
- Never log cookie contents. Never use personal accounts; docs recommend burner accounts (`docs/COOKIES.md`).

## Error triage playbook

Failure output is classified by `classifyFailure()` (stderr+stdout combined, last 2000 chars). Order matters:
RATE_LIMITED → LOGIN_REQUIRED → PRIVATE_CONTENT → GEO_BLOCKED → UNSUPPORTED_URL → NOT_FOUND → FORBIDDEN →
FORMAT_UNAVAILABLE → NO_MEDIA → DISK_FULL → TOOL_MISSING → TIMEOUT → NETWORK → EXTRACTOR_ERROR. Empty success => NO_FILES.

| Symptom in stderr | Code | Likely fix |
|---|---|---|
| `Sign in to confirm you're not a bot`, `Use --cookies`, `empty media response` | LOGIN_REQUIRED | cookies upload, PO provider, residential proxy, tool update |
| `Unsupported URL`, `No suitable extractor` | UNSUPPORTED_URL | add platform handling or reject (profiles already rejected earlier) |
| `No video formats found`, `There is no video in this post` | NO_MEDIA | fallback engine handles photo posts; if both fail confirm link has media |
| `HTTP Error 429`, `exceeded the rate-limit` | RATE_LIMITED | retryable; cookies + backoff + IP rotation (PROXY_URL) |
| `HTTP Error 403` | FORBIDDEN | cookies/POT/IP cleanliness; update tools |
| `Requested format is not available` | FORMAT_UNAVAILABLE | adjust height cap/selector, update yt-dlp |
| `Unable to extract`, `KeyError`, `Unexpected response` | EXTRACTOR_ERROR | update tools (automated daily); check platform breakage, report to admin |
| `No space left`, `ENOENT` | DISK_FULL / TOOL_MISSING | check volume, `npm run doctor` / bootstrap |
| empty output, exit 0 | NO_FILES | inspect gallery-dl filters/ranges, metadata-only response |

After a change to classification, add a row to the table in `tests/settings-errors.test.mjs`.

## Debugging a real link locally

```bash
# 1) Check tools/versions/paths
npm run doctor
# or using a scratch data dir:
#   PowerShell: $env:DATA_DIR="$PWD\data-test"; node scripts/doctor.mjs

# 2) Run the exact engine command the bot would build (tools in data/tools on local bootstrap)
#    Check what our code would do without downloading:
node --input-type=module -e "import { analyzeLink } from './src/core/platforms.mjs'; console.log(analyzeLink('https://vm.tiktok.com/XXXX/'))"

# 3) Verbose yt-dlp (write custom args with the same flags as src/download/ytdlp.mjs)
./data/tools/yt-dlp.exe -v --simulate -F "<URL>"     # Windows local bootstrap
#    In Docker: docker compose exec bot yt-dlp -v --simulate -F "<URL>"

# 4) gallery-dl extraction only (no download)
./data/tools/venv/Scripts/gallery-dl.exe -j "<URL>"  # or gallery-dl in Docker
```

Do not commit `data*` scratch directories. Unit tests must not depend on live platform calls; add pure tests for new URL patterns
in `tests/platforms.test.mjs`.

## Adding a new platform / short domain

1. `PLATFORMS` entry (Arabic name + emoji), `detectPlatform` host match.
2. `needsResolution` if it is a known short/share link + allow in `resolveShareUrl` (it already rejects private hosts and non-http).
3. `canonicalizeUrl` canonical form (strip tracking query, normalize path, unify host aliases) — used as cache key input.
4. `classifyKind` post vs profile (reject profiles).
5. `getDownloadPlan` ordering for video and audio; ensure gallery audio extraction is only planned for gallery-capable platforms.
6. `COOKIE_PLATFORMS` in `src/bot/texts.mjs`, README platform list, `docs/COOKIES.md` instructions.
7. Tests in `tests/platforms.test.mjs` (detection, canonicalization, profile rejection, plan order, cache key stability).

## Tool manager behavior (release vs pip)

- `TOOLS_PIP_VENV` set (Docker `/opt/venv`) → `mode='pip'`: update yt-dlp + gallery-dl via `<venv>/bin/python -m pip install -U ...`; binary resolution prefers venv.
- Otherwise `mode='release'`: yt-dlp downloaded from GitHub releases (stable `yt-dlp/yt-dlp`, nightly `yt-dlp/yt-dlp-nightly-builds`) with SHA2-256SUMS verification into `data/tools`; gallery-dl installed into managed venv `data/tools/venv` via pip (version compared against PyPI JSON); Deno zip from GitHub into `data/tools`; FFmpeg from `BtbN/FFmpeg-Builds` tag `latest` (asset digest verified) extracted with tar/unzip, only swapped in after `-version` validation. `atomicReplace` keeps a backup during swap.
- FFmpeg baseline rule: on first automated check, if system ffmpeg exists and no managed copy exists, record digest and skip download; update only when upstream asset digest changes. Manual admin check bypasses baseline.
- Version strings come from running each binary (`refreshVersions`, cached 60s). `bootstrap()` only installs what is missing and never crashes the bot; failures are surfaced to admins.
