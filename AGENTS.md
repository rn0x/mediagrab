# AGENTS.md — MediaGrab

MediaGrab: English-default (fallback language) Telegram bot with Arabic / Russian / Chinese UI (private chats only) that downloads video / images / audio from YouTube, TikTok,
Instagram, Facebook, Pinterest, Snapchat, X and 1000+ sites. Node.js ESM (`.mjs`), no build step, no TypeScript.
UI strings live in `locales/*.json` (drop in a new JSON file to add a language — see `i18n-translations` skill).

## Commands

```bash
npm install                 # only dependency: grammy
npm test                    # node --test "tests/*.test.mjs"  (81 tests incl. i18n parity)
npm run check               # node --check on every .mjs file
npm run doctor              # environment / tools / DB health report
npm start                   # run the bot (needs BOT_TOKEN + ADMIN_IDS, or test with SKIP_TOOLS_BOOTSTRAP=true)
```

Toolchain: Node >= 22.13 (dev machine uses Node 26, `node:sqlite` built-in). Python >= 3.10 is needed only to
bootstrap/update `gallery-dl` in a venv. Docker: `docker compose up -d --build`.

## Project layout (read before changing code)

| Area | Files | Notes |
|---|---|---|
| Boot / DI | `src/index.mjs`, `src/config.mjs`, `src/logger.mjs` | Creates db, settings, cache, queue, stats, limiter, tools, bot, notifier, worker, scheduler; graceful shutdown |
| DB | `src/db/database.mjs` | `node:sqlite` (`DatabaseSync`) wrapper, sync `run/get/all/tx`, schema migration v1. **All DB code is synchronous.** |
| Platform/URL logic | `src/core/platforms.mjs` | URL extraction, share-link resolution, canonicalization, platform detection, kind classification, engine plans, cache key |
| Queue | `src/core/queue.mjs` | Durable job queue + in-flight dedupe (`waiting` jobs) + quota reservation/refund + crash recovery |
| Quota / users / stats | `src/core/quota.mjs`, `users.mjs`, `stats.mjs`, `requests.mjs`, `sessions.mjs` | Daily quota by timezone; aggregate counters in `users`, `platform_stats`, `daily_stats` |
| Cache | `src/core/cache.mjs` | `media_cache` rows + `data/files/<cacheKey>/`; 24h TTL default; file_id resend + local fallback |
| Settings | `src/core/settings.mjs` | `SETTING_SCHEMA` = single source of truth for admin-configurable values, defaults, validation, labels |
| Errors | `src/core/errors.mjs` | `AppError(code)` + `ERROR_DEFS` (type, retryable, Arabic user message) + `classifyFailure()` |
| Download pipeline | `src/download/*` | `runner.mjs` (spawn, bounded tails, timeouts, tree kill), `ytdlp.mjs`, `gallerydl.mjs`, `ffmpeg.mjs`, `dispatcher.mjs` (plan + fallbacks + height ladder), `deliver.mjs` (probe/remux, albums, captions, cache resend) |
| Worker | `src/services/worker.mjs` | Claims jobs, cache fast-path, download, prepare, send, cache save, waiters, errors/retries/refunds/admin alerts |
| Scheduler | `src/services/scheduler.mjs` | Heartbeat file, periodic cleanup, tool update ticks |
| Tools | `src/tools/manager.mjs` | Resolves binaries, bootstraps, checks/updates yt-dlp, gallery-dl, Deno, FFmpeg |
| i18n | `src/i18n/index.mjs`, `locales/ar.json`, `en.json`, `ru.json`, `zh.json` | Flat-key catalogs with `_meta`; English is the fallback/default language (`FALLBACK_LANG='en'`, `defaultLanguage()==='en'`); `t(lang, key, vars)`; per-user `users.language` (migration v2); `ctx.lang`, `worker._lang(job)`, `Notifier.sendLocalized` |
| Bot | `src/bot/bot.mjs`, `helpers.mjs`, `texts.mjs`, `keyboards.mjs`, `notify.mjs`, `handlers/*` | grammY, localized UI (`texts.*(lang, ...)`, `keyboards.*(lang, ...)`), long polling, private-only middleware; `setBotProfile()` keeps Telegram name/short description/description SEO-focused, brand-free and synced for all locales on boot |
| Ops | `Dockerfile`, `docker-compose.yml`, `scripts/*`, `docs/COOKIES.md`, `README.md` | Docker image pins tool versions; docs are Arabic |

## Non-negotiable invariants

1. **Private chats only.** `setupBot` ignores every non-private update; do not add group/channel support without an explicit request.
2. **Quota is reserved atomically** inside `JobQueue.enqueue()` (same SQLite transaction as job insert + pending-request consumption). Failures refund **at most once** via `queue.claimRefund(jobId)`. Never decrement quota elsewhere.
3. **Duplicate in-flight requests** become `status='waiting'` jobs with `parent_job_id`; a parent's success path **must** call `_serveWaiters()`. Waiters are never claimed directly. If a parent fails permanently, waiters are promoted to `queued` (own attempt).
4. **Cache key** = `buildCacheKey(platform, canonicalUrl, mode, settings)` (sha256 includes output profile: `video:h<height>` or `audio:<format>:<bitrate>`). Cache rows expire after `cacheTtlHours`; expired rows + `data/files/<key>/` dirs are deleted by `MediaCache.cleanup()`.
5. **Blocking work never runs on the event loop.** yt-dlp/gallery-dl/ffmpeg run as child processes through `runProcess` with timeout + `AbortSignal` + process-tree kill. Never buffer whole files or unbounded child output in memory.
6. **Every failure is an `AppError` with a code from `ERROR_DEFS`.** New error conditions need: a code in `ERROR_DEFS`, classification pattern in `classifyFailure` if from tool output, and a test. `retryable` errors are retried up to `job.max_attempts` with exponential backoff; permanent failures edit the user's status message, refund quota, log `error_logs`, and notify admins (throttled).
7. **Admin-configurable values live in `SETTING_SCHEMA`** — do not hardcode tunables in handlers. Add schema entry (label/hint in Arabic, validation, default), then read via `settings.get(key)` / `settings.all()`.
8. **No hardcoded UI strings.** Every user/admin-facing text comes from `locales/<lang>.json` via `t(lang, key, vars)` and is rendered through `src/bot/texts.mjs` (functions take `lang` first) or `keyboards.mjs` (builders take `lang` first). Add new keys to every `locales/*.json`; `tests/i18n.test.mjs` enforces key + placeholder parity. Always `escapeHtml()` user/platform-derived strings before passing them as vars; never slice HTML after escaping. Status/caption/error text uses the recipient's language (`ctx.lang`, `worker._lang(job)`, `Notifier.sendLocalized`), and `userMessageFor(code, lang)` localizes error codes.
9. **No secrets in logs.** Never log `BOT_TOKEN` or cookie contents. Cookie files live in `data/cookies/<platform>.txt` (mode 0600) and are passed via `tools.cookieFileFor(platform)`.
10. **Docker/local parity:** env vars read in `src/config.mjs` must be mirrored in `.env.example`, `README.md`, and `docker-compose.yml` when relevant.
11. **Admins (`config.adminIds`) are exempt from user limits:** `getQuotaFor()` returns `{ unlimited: true, limit: null, remaining: Infinity, used: 0 }` without membership checks; link/callback handlers skip rate limiting, cooldown, maintenance, quota and forced-join; `JobQueue.enqueue({ skipQuota: true, skipUserLimit: true })` leaves `jobs.quota_day = NULL` (so `claimRefund` is a no-op). The global `maxQueueSize` cap still applies. Any new user-limit check must guard `!isAdmin(...)` / use these helpers, and admin texts must handle `unlimited` (`quota.admin_unlimited`, `stats.status_admin`).

## Callback data registry

| Pattern | Handler | Purpose |
|---|---|---|
| `me` | `handlers/callbacks.mjs` | User stats + main menu (edit message); the single `/start` screen is the only help/landing panel |
| `subchk` | `handlers/callbacks.mjs` | Force re-check required-channel membership from the main menu; on success edits to fresh stats + new quota |
| `help` (legacy) | `handlers/callbacks.mjs` | Compatibility for old "Help" buttons: edits the message to the unified `/start` panel |
| `langmenu`, `lang:<code>` | `handlers/user.mjs` (routed from `callbacks.mjs`) | Language picker / switch `users.language` (supports ar, en, ru, zh, + any `locales/*.json`) |
| `go:<reqId>:video\|audio` | `handlers/callbacks.mjs` | Start download from a pending request (quota + membership + queue) |
| `no:<reqId>` | `handlers/callbacks.mjs` | Cancel pending request |
| `chk:<reqId>` | `handlers/callbacks.mjs` | Re-check force-join membership |
| `ad:home` | `handlers/admin.mjs` | Admin panel home |
| `ad:stats`, `ad:users`, `ad:errors` | admin | Read-only panels |
| `ad:settings:<page>`, `ad:set:<key>` | admin | Paginated settings / start input session `set:<key>` |
| `ad:chats`, `ad:chats:add`, `ad:chats:del:<rowId>` | admin | Required channels management (input session `chat_add`) |
| `ad:cookies`, `ad:cookie:set:<platform>`, `ad:cookie:del:<platform>` | admin | Cookie upload/delete (input session `cookie:<platform>`) |
| `ad:tools`, `ad:tools:update` | admin | Tool status / background update |
| `ad:cache`, `ad:cache:clear` | admin | Cache panel / clear |
| `ad:blocked`, `ad:unblock:<userId>` | admin | Blocked users list / unblock |
| `ad:broadcast` | admin | Broadcast input session `broadcast` (text / photo / video / document + caption / album) |
| `ad:bconfirm` | admin | Publish the previewed draft (`broadcast_confirm` session) in a detached `runBroadcast` |
| `ad:bcancel` | admin | Discard the previewed draft and clear the session |
| `ad:maint`, `ad:sesscancel`, `ad:noop` | admin | Toggle maintenance, cancel input session, no-op |

Callback data must stay <= 64 bytes. Long ops (tool updates, broadcasts) must run detached after answering the callback;
the grammY polling loop handles updates sequentially, so awaiting them blocks all users.

## Job / queue states

`queued → processing → done | failed`; `waiting` (duplicate attached to parent) `→ done | failed` or promoted to `queued`.
`attempts` increments on claim; retry allowed while `attempts < max_attempts` (3). Graceful shutdown aborts running jobs
and decrements attempts via `requeueForShutdown()`. Startup calls `queue.recover()`.

## Engine routing (`getDownloadPlan`)

- YouTube / Facebook: `[yt-dlp]`.
- TikTok: `/photo/` → `[tiktok-photos, gallery-dl]` (custom helper in `src/download/tiktok.mjs` + `scripts/tiktok_post.py` using yt-dlp's TikTok extractor to read `imagePost.images`); else `[yt-dlp, gallery-dl]`.
- Snapchat: all accepted public content (Spotlight `/spotlight/ID` and `/@u/spotlight/ID`, `/@u/highlight/ID`, `/@u/stories`, `/@u/<snapId>`, `story.snapchat.com/s/u/id`, `/add/u/id`, `/t/…`, `t.snapchat.com/…`) → `[snapchat-web, gallery-dl]`. `src/download/snapchat.mjs` fetches HTML and parses Next.js RSC (`self.__next_f.push` → `playback`/`sequence`) plus `og:video` fallback; this works around yt-dlp #18052 (SnapchatSpotlight "Unable to extract next.js data") and gallery-dl RSC JSONDecodeError. Bare profiles (`/@u`, `/add/u`) remain rejected (`PROFILE_LINK`) with a Snapchat-specific hint.
- Audio mode (converted with ffmpeg): YouTube direct `[yt-dlp]`; TikTok video → `[yt-dlp(audioFromVideo), yt-dlp(direct audio), gallery-dl(extractAudio)]`; TikTok `/photo/` → `[yt-dlp urlVariant=video]` (background sound); Snapchat → `[snapchat-web(audioFromVideo), gallery-dl(extractAudio)]`; Instagram/Pinterest/Twitter → video+ffmpeg attempts (`yt-dlp audioFromVideo` / `gallery-dl extractAudio`) in platform-specific order; Facebook/generic → direct audio first then `yt-dlp audioFromVideo`. If the same URL has a fresh cached video entry (with `meta_json`), the worker extracts audio locally from the cached video using ffmpeg without network.
- **Link card probe** (`src/download/probe.mjs` → `probeContent()`): before creating the pending request, `handlers/link.mjs` shows a temporary "analyzing" message and probes content without downloading: gallery-dl `-j` (photo/mixed/video via URL messages/extension), yt-dlp `-J` (formats vcodec/acodec, playlist entries), TikTok photo helper (`imagePost.images` + `hasAudio` music check), Snapchat web parser, and platform defaults for YouTube/Facebook. Result fields `{kind: photo|video|mixed|audio|unknown, hasAudio, photoCount, videoCount, itemCount}` are stored on `pending_requests` (migration v4: `media_kind`, `has_audio`, `item_count`). The card shows `link.content_type` + `link.audio_status` and `keyboards.linkCardKeyboard()` renders only applicable buttons (photo-only hides audio and labels "Download photo(s)"; silent video hides audio; mixed shows "Download photos & videos (N)"; unknown keeps the legacy two buttons). `callbacks.mjs` rejects audio clicks with `link.audio_not_available_alert` when `pending_requests.has_audio = 0`. Probe failure never blocks the link: it degrades to `unknown`.
- Metadata sidecars (`info.json`, gallery-dl `*.json`, `tiktok.info.json`, `snapchat.info.json`) are excluded from media files but returned as `metaFiles`; worker reads title/uploader/description, sends the full description as a follow-up message directly (no "Description" header, escaped/truncated ≤3900 chars) after the media (also on cache hits/waiters), and stores it with `meta_json` in `media_cache` (migration v3). For caption platforms, a description equal to the title clears the title to avoid duplication.
- `/start` (`showStartPanel` → `texts.startText`) includes public bot totals from `stats.publicTotals()` (`start.stats_*` keys: users, requested links, successful downloads, files, videos/photos/audio, total size). The `/start` copy must not mention the bot brand name (enforced in `tests/i18n.test.mjs`).
- Default/fallback language is English: `FALLBACK_LANG='en'`, `defaultLanguage()==='en'`, `SETTING_SCHEMA.defaultLanguage` defaults to English; user's `users.language` or supported Telegram `language_code` still overrides per user. `Notifier._langFor` falls back to `'en'`.
- `/start` `start.step2` copy is generic ("choose the suitable download type...") since the link card shows dynamic content-aware buttons.
- Admin limits: `getQuotaFor`/`link.mjs`/`callbacks.handleGo` re-check membership with `{ force: true }` so leaving required channels revokes the subscribed quota immediately (admins remain unlimited by design). The 60s `Subscriptions` cache is only for menu/display reads.
- When every engine fails, `downloadMedia` calls `selectDownloadFailure(failures, mode)`: audio mode prefers `NO_AUDIO` (and converts `NO_MEDIA`/`NO_FILES` to `NO_AUDIO`), otherwise the first meaningful error (not `UNSUPPORTED_URL`/`NO_FILES` from a fallback); all attempt errors are attached to `AppError.attempts` for logs/admin diagnostics. `extractAudioFiles` throws `NO_AUDIO` when ffmpeg finds no audio stream.
- Instagram: `/p/` → `[gallery-dl, yt-dlp]`; `/reel/`, `/tv/` → `[yt-dlp, gallery-dl]`; stories/other → `[gallery-dl, yt-dlp]`.
- Pinterest: `[gallery-dl, yt-dlp]`.
- X/Twitter: `[gallery-dl, yt-dlp]` (unresolved `t.co` → `[yt-dlp, gallery-dl]`).
- Generic: `[yt-dlp, gallery-dl]`. Profile/channel/board/playlist URLs are rejected before enqueue (`PROFILE_LINK`).
- `resolveShareUrl` follows every redirect hop (up to 5) once the initial URL is a known shortener/share host, validating each hop (http/https, public host). This is required for Snapchat `story.snapchat.com` → `/add/...` → `/@user/<snapId>` chains.

## Extending safely

- **New language:** copy `locales/en.json` → `locales/<code>.json`, edit `_meta` (`code`, `name`, `nativeName`, `flag`, `order`), translate values keeping `{placeholders}` identical; restart (Docker: rebuild so `COPY locales` includes it). No JS changes needed; run `npm test`.
- **New UI text:** add the key to `ar.json` and every other locale file, use `t(lang, 'key', vars)` in `texts.mjs`/handlers; escape user content in the caller. Never rename keys in only one locale.
- **New setting:** add to `SETTING_SCHEMA` (+ `settings.<key>.label`/`.hint` keys in every locale) → use in handler/worker → it automatically appears in the admin panel/tests. Update `.env.example` only if it is boot-level infra (not runtime setting).
- **New platform:** add to `PLATFORMS`, `detectPlatform`, `canonicalizeUrl`, `classifyKind`, `needsResolution` (if short domain), `getDownloadPlan`, `COOKIE_PLATFORMS`; add routing tests in `tests/platforms.test.mjs`; document in README/COOKIES.
- **New language/text change:** keep Arabic, keep HTML escaped, keep captions under 1024 chars, avoid cutting HTML entities when truncating.
- **Schema changes:** append a new migration object to `MIGRATIONS` in `src/db/database.mjs` (never edit shipped v1 SQL); bump `PRAGMA user_version`; rebuild dev DB or run against a fresh temp DATA_DIR.
- **UI/Admin flow:** add callback rows in `texts.mjs`/`keyboards.mjs`, handle in `handleAdminCallback`, register any new session state in `admin-session.mjs` (clear state on success & error).
- **Delivery changes:** keep per-item fallbacks (preferred type → document, media group → individual, file_id → local file → invalidate cache & re-download).

## Testing expectations

- Run `npm run check` and `npm test` before finishing. Add/adjust tests for pure logic and DB/queue/cache/worker-cache paths (`tests/*.test.mjs`).
- Network/platform calls are not part of unit tests. Test with a temp `DATA_DIR` and `SKIP_TOOLS_BOOTSTRAP=true` if you need to boot without downloading tools; `npm run doctor` validates a real tool setup.
- Local tool test data (if you bootstrap into a scratch dir like `data-test/`) must be deleted before finishing; never commit `data/` or `.env`.

## Project skills & agents

- Skills in `.opencode/skills/`:
  - `media-bot-architecture` — architecture, DB schema, pipeline invariants.
  - `platform-extractors` — yt-dlp/gallery-dl flags, cookies, PO tokens, error triage.
  - `telegram-admin-ux` — Arabic UX, callback map, admin sessions.
  - `docker-ops` — image, compose, tool updates, local Bot API, deployment troubleshooting.
  - `i18n-translations` — locale catalog format, adding/editing languages and texts, per-user language resolution.
- Subagents in `.opencode/agents/`: `reviewer` (read-only review), `qa-tester` (runs tests/checks, edits `tests/**`),
  `extractor-debugger` (read-only extraction/cookie diagnosis), `ops-engineer` (Docker/docs/env changes).
