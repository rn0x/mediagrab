---
name: Media Bot Architecture
description: "Understand and safely extend this media downloader bot (queue, worker pipeline, cache dedupe, quotas, stats, settings). Use when changing core bot behavior, database schema, worker pipeline, or admin-configurable logic."
---

# Media Bot Architecture

This skill is the working map of the bot. Read `AGENTS.md` first; this file adds implementation-level detail and
safe-change recipes.

## Request lifecycle (happy path)

1. **Update arrives** → `setupBot()` middlewares in `src/bot/bot.mjs`:
   private-only filter → `upsertUser` (ctx.userRow) → blocked/temp-block filter (admins bypass) →
   admin-session middleware (admin + non-command message + session row) → handlers.
2. **Link message** (`handlers/link.mjs`):
   - `extractUrls(text)` (1 URL per message; multiple → hint; unknown `/cmd` → hint).
   - `RateLimiter.check(uid, {limit, windowMs:60s, cooldownMs})` for non-admins; on failure `recordViolation` (5 violations / 10 min → 10 min temp block + admin alert).
   - maintenance check (admins bypass) → `resolveShareUrl(raw)` (known shorteners only, 6.5s budget, falls back to raw) → `analyzeLink(resolved)`.
   - `getQuotaFor(uid, deps, { force: true })` (fresh required-chat check so leaving channels revokes the subscribed quota immediately; admins get `unlimited` without a membership check) → send temporary `link.analyzing` → `probeContent()` (no download; content kind + audio availability) → `createPendingRequest(..., mediaKind, hasAudio, itemCount, ttl 15m)` → edit placeholder to link card with `link.content_type`/`link.audio_status` and `linkCardKeyboard(reqId, probe)` (photo-only hides audio; dynamic labels; unknown keeps both buttons).
3. **Button `go:<reqId>:<mode>`** (`handlers/callbacks.mjs`):
   - Validate request ownership/expiry/used, maintenance (admins bypass), quota remaining (admins bypass; use `getQuotaFor(uid, deps, { force: true })` to re-check required channels at click time), and mode availability (`requestSupportsMode(req, 'audio')` rejects `has_audio = 0` with `link.audio_not_available_alert`).
   - If quota exhausted and required chats exist & user not subscribed → send join prompt (`joinKeyboard(chats, reqId)`), user presses `chk:<reqId>` after joining.
   - `buildCacheKey(platform, canonicalUrl, mode, settings)` → `hasFreshCache = Boolean(cache.get(key))`.
   - `queue.enqueue({...})` in ONE SQLite transaction: pending-request check → per-user active limit (skipped for admins) → queue size limit → quota check+increment (skipped for admins; `quota_day` NULL) → optional parent (in-flight dedupe → `waiting`) → insert job → mark pending request used.
   - Edit card → queued/waiting text; `incrementUserRequests`.
4. **Worker** (`services/worker.mjs`): claim queued job → cache fast path (`_serveFromCache`: media, description follow-up, toggle keyboard) OR
   (audio mode) extract audio locally from fresh cached video entry (`cache.findVideoEntry`, requires `meta_json`) OR download plan
   (`downloadMedia` returns `files` + `metaFiles`) → `readMetadata(metaFiles)` (+ caption-platform fallback: description=title, clear duplicate title) →
   move media to `data/files/<cacheKey>/` → `prepareMedia` (ffprobe, optional lossless remux) → `buildCaption` →
   `buildDescriptionMessage` (description sent directly, no header) → optional toggle keyboard (new pending request, 1h TTL) → `sendPrepared` → send description follow-up message →
   save `media_cache` with file_ids, `description` and `meta_json` → `queue.complete` → `stats.recordSuccess` → edit status → `_serveWaiters`
   (deliver cache result + description to duplicate jobs).
5. **Errors**: `_handleJobError` → shutdown? requeue (attempts decremented) → user blocked? mark blocked → retryable & attempts < max?
   `scheduleRetry` + edit "إعادة المحاولة" → else `_failJob` (refund once, fail row, stats failure, error_logs, edit user msg, promote waiters, throttled admin alert).

## Database schema cheat-sheet

Migration v1 in `src/db/database.mjs`. All timestamps are epoch milliseconds (INTEGER). Booleans are 0/1.

| Table | Key columns | Notes |
|---|---|---|
| `settings` | `key` PK, `value` JSON | `Settings` caches values in memory; `set()` validates + upserts + updates cache |
| `users` | `id` PK (Telegram id), profile fields, `language` (v2 migration; selected UI locale), `is_blocked`, `block_reason`, aggregate counters (`requests_count`, `downloads_count`, `failed_count`, `videos_count`, `photos_count`, `audios_count`, `items_count`, `bytes_total`) | `upsertUser` inserts + increments `daily_stats.new_users` on first seen |
| `quota_usage` | (`user_id`,`day`) PK, `used` | `day` = YYYY-MM-DD in settings timezone (`dayKey`) |
| `jobs` | `status` (`queued/processing/waiting/done/failed`), `mode` (`video/audio`), `cache_key`, `parent_job_id`, `attempts`, `max_attempts` (3), `quota_day`, `refunded`, `status_message_id`, progress, result counters, `error_*`, timestamps | `quota_day` lets refunds hit the original day |
| `media_cache` | `cache_key` PK, `items_json`, `caption`, counts, `has_video`, `has_audio`, `expires_at`, `hits` | `items_json` = `[{kind, send_type, file_id, file_unique_id, local_name, size, width, height, duration}]`; `kind` is semantic, `send_type` is Telegram method |
| `pending_requests` | `id` PK (base64url random 6 bytes), `user_id`, `chat_id`, `url`, `normalized_url`, `platform`, `media_kind`, `has_audio`, `item_count` (v4), `expires_at`, `used_at` | Consumed once in `queue.enqueue`; reusable as toggle token (1h TTL). `media_kind`/`has_audio`/`item_count` feed card mode validation (`requestSupportsMode`). |
| `required_chats` | `chat_id` UNIQUE, `title`, `username`, `invite_link` | Managed from admin panel; bot must be admin to verify |
| `admin_sessions` | `admin_id` PK, `state`, `data`, `updated_at` | States: `set:<key>`, `chat_add`, `cookie:<platform>`, `broadcast`, `broadcast_collect` (album parts collected with 1.3s debounce), `broadcast_confirm` (draft JSON awaiting preview confirmation) |
| `error_logs` | `created_at`, `user_id`, `job_id`, `platform`, `code`, `type`, `message`, `context` | Pruned to latest 2000 + 30 days |
| `platform_stats` | `platform` PK + counters | Lifetime per-platform (survives job-row pruning) |
| `daily_stats` | `day` PK + counters (`new_users`, `jobs_done`, `jobs_failed`, `videos`, `photos`, `audios`, `bytes`, `cache_hits`) | `cached` successes add `cache_hits` and 0 bytes |

Jobs older than 30 days and quota rows older than 14 days are pruned by `Scheduler.cleanup()`; aggregates remain intact.

## Cache & dedupe invariants

- Cache key includes output profile, so changing `maxVideoHeight`/audio format naturally misses old entries.
- `MediaCache.get(key)` returns null when expired (does not delete). `cleanup()` deletes expired rows + dirs every 10 min.
- Saving a cache entry resets `hits`. `touch()` increments hits. `invalidate()` deletes the row only (keeps files); `removeEntry()` deletes both.
- `sendCached` tries `file_id` first; on rejection falls back to local file if present; if impossible throws `CacheUnavailableError`/Grammy 400 → worker invalidates cache and re-downloads in the same job.
- Fresh download path saves **all** delivered files locally under `data/files/<cacheKey>/`; old dir is removed before moving new files.
- Toggle button: after a single video result → "🎵 تحميل الصوت فقط" (callback `go:<newReqId>:audio`); after audio → "🎬 تحميل الفيديو". Albums (media groups) cannot carry `reply_markup`, so a follow-up one-line message with the button is sent. If a new pending request is created for the toggle, it is a normal token: quota is charged again when used.

## Worker concurrency & memory rules

- `WorkerService._loop` runs one poll loop; concurrency = `settings.maxConcurrentJobs` (read every iteration), default from `WORKER_CONCURRENCY`.
- `_startJob` registers an `AbortController` in `active` map and a 15-min hard timeout (`JOB_TIMEOUT_MS`). Finally removes + `queue.notify()`.
- `queue.waitForWork(600)` resolves on `wake` event or timeout; retries with future `next_attempt_at` are picked up by the timeout poll.
- Never await long work inside callback handlers (grammY polling is sequential): tool updates and broadcasts run as detached promises after answering the callback.
- `runProcess` keeps only last 16KB of each stream tail + line-buffer capped at 64KB, kills full process tree (`taskkill /T /F` on Windows, negative PID group kill on POSIX) on timeout/abort, and never rejects.

## Safe-change recipes

### Add a runtime setting
1. Add entry to `SETTING_SCHEMA` in `src/core/settings.mjs` (type `int|bool|enum|string|timezone`, default, label/hint in Arabic).
2. Read with `settings.get('key')` (or destructure `settings.all()` in worker paths).
3. Admin UI updates automatically (`SETTING_KEYS` drives list + keyboard + validation). Add a test in `tests/settings-errors.test.mjs` only if you add a new validation type/edge.
4. If it affects cache output, include it in `buildCacheKey`.

### Add an admin action/session
1. Add button/keyboard in `src/bot/keyboards.mjs` (+ text helper in `texts.mjs`).
2. Handle in `handleAdminCallback` (`handlers/admin.mjs`) using `parts[1]`, `parts[2]`, `parts[3]`; remember the `cookie` → `cookies` action alias.
3. For multi-step input: `setSession(db, uid, '<state>')`, add branch in `handleAdminInput` (`handlers/admin-session.mjs`), always `clearSession` on success/failure, use `safeSend`, validate aggressively.
4. Keep callback data <= 64 bytes and answer every callback (`safeAnswer`).

### Add a delivery type
- Files: `deliver.mjs` `classifyByExtension()` maps extension → `{kind, ext}`; `prepareMedia()` sets `sendType` (+ remux logic for video); `sendViaMethod()` maps sendType → Telegram method; `sendSingleSource()` retries as document on 400 when local file exists.
- Cache items store both `kind` (stats) and `send_type` (resend). Update `countKinds()`/`deriveMediaType()` if a new semantic kind appears.

### Debug a failed job
- Inspect `jobs` row (`error_code`, `error_type`, `error_message`, `attempts`) and `error_logs.context` (engine, mode, url).
- Map code via `ERROR_DEFS` / `classifyFailure` patterns. Add a pattern in `src/core/errors.mjs` if a new tool error string appears, with a test.
- Raw tool output tail is in `error_logs.message` (max 1200 chars).

## Verification checklist

- [ ] `npm run check` (all `.mjs` parse)
- [ ] `npm test` (unit + DB/queue/cache + worker cache-path tests)
- [ ] `npm run doctor` when touching tool resolution/updater (uses `DATA_DIR`, no Telegram needed)
- [ ] No new dependency without strong reason (currently only `grammy`)
- [ ] No blocking sync I/O on hot paths beyond SQLite micro-queries
- [ ] Arabic user text escaped properly; admin notifications throttled
- [ ] README / `.env.example` / Docker docs updated for user-visible behavior
