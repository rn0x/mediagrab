---
name: Telegram Admin UX
description: "Guidelines and registries for the Arabic Telegram bot UX: grammY handlers, callback data, admin panel actions, admin input sessions, texts/keyboards, and safe messaging. Use when adding or changing user-facing flows, buttons, admin controls, or notifications."
---

# Telegram Admin UX (Arabic, private-only)

## Ground rules

- **Multilingual UI (ar default, en, ru, zh + drop-in locales)**: every string lives in `locales/<lang>.json` (flat dot keys) and is read via `t(lang, key, vars)` from `src/i18n/index.mjs`. Do NOT hardcode user/admin text in handlers. `ctx.lang` is set by middleware for every update; text builders in `texts.mjs` and keyboard builders in `keyboards.mjs` take `lang` as their first argument. Admin notifications use `Notifier.sendLocalized((lang) => ...)`; worker status/caption text uses `worker._lang(job)`. Pass user/platform values already escaped (`escapeHtml`) as `vars`; placeholders must stay identical across all locale files (enforced by `tests/i18n.test.mjs`). Load the `i18n-translations` skill when adding keys or languages.
- **Clean text & single menu:** userland has only `/start` (everything: intro, steps, quota, required channels), `/stats`, `/language` and admin commands. `/help` is an unlisted alias of `/start`. No emojis in UI catalogs or generated text — only plain typographic symbols (`•`, `—`, `✓`/`×` in buttons); the i18n test rejects pictographic emojis. Do not expose internal/admin details (cookies, queue, POT, etc.) in user-facing start copy.
- **Concise, friendly tone** without emoji decoration; Arabic is the reference catalog.
- Always send with `parse_mode: 'HTML'` and `link_preview_options: { is_disabled: true }`. Escape dynamic values with `escapeHtml()`; build text with `truncate(raw, n)` **before** escaping. Never slice HTML after escaping (can break entities/tags).
- Use `safeReply` / `safeSend` / `safeAnswer` / `editMessageSafe` / `callTelegram` from `bot/helpers.mjs` and `download/deliver.mjs`. `callTelegram` retries 429 (`retry_after`, capped 30s) and 5xx twice.
- Every callback must be answered (`ctx.api.answerCallbackQuery`). Alerts use `{ show_alert: true }` for errors/quota; silent ack (`safeAnswer(ctx)`) for navigation.
- **Long work never blocks callbacks**: grammY processes updates sequentially, so tool updates and broadcasts are started as detached promises after answering the callback.
- Callback data limit is 64 bytes; use compact prefixes (`go:`, `no:`, `chk:`, `ad:`) and short random ids (`randomId(6)` ≈ 8 chars base64url).
- Admin identity: `config.adminIds` only (no DB admins table). Non-admin callbacks to `ad:*` are answered "غير مصرح." and ignored.
- Admin exemptions: `getQuotaFor()` returns an `unlimited` quota for admins (no membership checks); link/callback flows skip rate limiting, cooldown, maintenance mode, quota exhaustion, forced-join prompts and per-user active job limits. `JobQueue.enqueue()` receives `skipQuota: true, skipUserLimit: true`; global queue capacity still applies. Admin status texts use `quota.admin_unlimited` and `stats.status_admin`, and start/menu keyboards hide required channels for admins.

## Handler registration order (`src/bot/bot.mjs`)

1. Private-only filter, user upsert (`ctx.userRow`), blocked/temp-block check (admins bypass), admin session middleware.
2. `registerUserHandlers` (commands `/start`, alias `/help` → same panel, `/stats`, `/language`).
3. `registerAdminHandlers` (commands `/admin`, `/cancel`, `/block`, `/unblock`, `/info`).
4. `registerLinkHandler` (`bot.on('message:text')` — MUST be last among text handlers; matched commands do not fall through in grammY, but any unregistered command hits this handler and gets "أمر غير معروف").
5. `registerCallbackHandler` (`bot.on('callback_query:data')` — routes `ad:*` to `handleAdminCallback`).
6. `bot.catch` — log + throttled admin notification.

## Callback registry

### User side (`handlers/callbacks.mjs`)
| Data | Action |
|---|---|
| `me` | Edit the message to the single unified panel (`showUserMenu`/`showStartPanel` style): welcome/steps, today's quota, main menu keyboard |
| `subchk` | Force re-check required-channel membership; on success answer + edit message with refreshed stats/quota; otherwise alert with missing channels |
| `help` (legacy) | Old "Help" buttons from before the single-menu UX: edit message to the unified `/start` panel (not advertised anywhere) |
| `langmenu` | Edit message to language picker (`kb.languageKeyboard(lang)`, one button per `locales/*.json`, callback `lang:<code>`) |
| `lang:<code>` | Set `users.language = code`, set `ctx.lang`, edit menu in the new language, answer with `language.changed` |
| `go:<reqId>:video` | Validate pending request → mode availability → membership/quota → enqueue → edit card to queue/waiting text; label adapts to probed content (download photo(s)/video(s)/photos & videos) |
| `go:<reqId>:audio` | Same with audio mode; rejected with `link.audio_not_available_alert` when the probe found no audio (`has_audio = 0`) |
| `no:<reqId>` | Delete pending request, edit card to "تم إلغاء الطلب." |
| `chk:<reqId>` | Force re-check membership; success edits join prompt to verified text; failure alert lists missing chats |

Pending requests: created with 15 min TTL for link cards, 1h TTL for post-delivery toggle buttons. Quota is charged only when a job is actually enqueued; `pending_requests.used_at` is set inside the same transaction.

Quota UX:
- Card shows `حصتك اليوم: used/limit • المتبقي: remaining`; if zero and required chats exist, card warns and button press shows join prompt (`joinKeyboard(chats, reqId)` — URL buttons + «تحققت من الاشتراك»). Main menu keyboard (`mainMenuKeyboard(lang, {isAdmin, requiredChats})`) also includes required-channel URL buttons and a `subchk` button, so `/start` is the only screen users need.
- `/start` copy is user-facing only: intro, 3 usage steps, today's quota, optional required channels section + "higher quota" hint. Never mention cookies, admin tools, queue/POT internals, or implementation details there. No emojis in catalogs or UI strings (only plain symbols `• — ✓ ×`).
- Limits: free = `freeDailyQuota`, subscribed (member of ALL required chats) = `subscribedDailyQuota`. Day boundary uses settings `timezone` (`dayKey`).
- Failed jobs refund automatically (message includes the refund line from `job.refund_line`).

### Admin panel (`handlers/admin.mjs`)
| Data | Behavior |
|---|---|
| `ad:home` | Home panel: memory, uptime, queue counts, cache count/bytes, quotas, maintenance/auto-update status |
| `ad:stats` | Full stats (today, lifetime, per-platform, top users, tools, queue, cache, memory) with back button |
| `ad:users` | Top 10 users with counts + hints for `/info`, `/block`, `/unblock` |
| `ad:settings:<page>` | Paginated settings list (8/page); each row `ad:set:<key>` |
| `ad:set:<key>` | Starts session `set:<key>` + prompt text + cancel keyboard |
| `ad:chats` | List required chats (id, username, invite link) + delete/add buttons; warning that bot must be admin |
| `ad:chats:add` | Session `chat_add` + prompt |
| `ad:chats:del:<rowId>` | Delete row + invalidate membership cache + re-render |
| `ad:cookies` | 7 platforms status (exists/size/mtime) + set/delete buttons; note about `docs/COOKIES.md` |
| `ad:cookie:set:<platform>` | Session `cookie:<platform>` + prompt to upload Document |
| `ad:cookie:del:<platform>` | Delete `data/cookies/<platform>.txt` + re-render |
| `ad:tools` | Versions, update mode (pip/release), last checks, auto-update/channel settings |
| `ad:tools:update` | Answer immediately; detached `tools.checkForUpdates({manual:true, ffmpeg:true})`; send `toolsUpdateReportText` |
| `ad:cache` / `ad:cache:clear` | Cache stats / `cache.clearAll()` + re-render |
| `ad:blocked` / `ad:unblock:<userId>` | List blocked (latest 20) / unblock + limiter.unblock + re-render |
| `ad:broadcast` | Session `broadcast` + prompt; accepts text, photo, video, document with caption, or a photo/video album (2–10 items, collected via `broadcast_collect` + debounce) → sends preview + `broadcast_confirm` prompt |
| `ad:bconfirm` | Reads draft from `broadcast_confirm` session, validates, clears session, edits prompt to "publishing...", runs `runBroadcast` detached using stored file_ids/entities (~22 msg/s, 429 retry, 403 → mark blocked, final report) |
| `ad:bcancel` | Clears session, edits prompt to cancelled |
| `ad:errors` | Latest 15 `error_logs` rows |
| `ad:maint` | Toggle `maintenanceMode` + re-render home |
| `ad:sesscancel` | Clear session, edit prompt to cancelled |
| `ad:noop` | Pagination indicator dummy; silent ack |

Note: `handleAdminCallback` normalizes action `cookie` → `cookies` because callback data uses `ad:cookie:...` while the switch case is `cookies`.

### Admin sessions (`handlers/admin-session.mjs`)

`admin_sessions(admin_id PK, state, data, updated_at)`. Middleware runs for admin non-command messages/documents only when a session row exists; everything is cleared on success or error. Commands (`/cancel`, `/admin`, …) bypass the session middleware and are handled by command handlers.

| State | Accepts | Validation / effects |
|---|---|---|
| `set:<key>` | text | `settings.set(key, text)` → `{ok,error}`; on success reply with label + formatted value; clear session |
| `chat_add` | text `@username` or numeric id | `getChat` → require bot status `administrator`/`creator` → invite link = public username URL or `createChatInviteLink` (must succeed) → upsert `required_chats` → `subscriptions.invalidate()` |
| `cookie:<platform>` | Document ≤2MB | `getFile` → fetch via `apiRoot or api.telegram.org` `/file/bot<token>/<path>` → validate Netscape lines (7 tab columns, allow `#HttpOnly_`) → write `data/cookies/<platform>.txt` mode 0600 |
| `broadcast` | text / photo / video / document + caption / media group (photos+videos) | Builds draft (`src/core/broadcast.mjs`); validates ≤4096 text, ≤1024 caption, album ≤10; sends preview to admin, then state `broadcast_confirm` (no auto-publish) |
| `broadcast_collect` | album parts (same `media_group_id`) | Appends items, updates caption/entities from first captioned part, resets 1.3s debounce; finalize → preview → `broadcast_confirm` |
| `broadcast_confirm` | — | Any non-command message replies `admin.broadcast.confirm_hint`; only `ad:bconfirm` / `ad:bcancel` or `/cancel` resolve it |
| unknown | — | Clear session + hint to `/admin` |

## Texts & formatting conventions (`texts.mjs`)

- Quota line: `📊 حصتك اليوم: <b>used/limit</b> • المتبقي: <b>remaining</b>`.
- Status message flow (worker edits in place; `status_message_id` is the card message):
  `⏳ جاري تجهيز طلبك` → `⬇️ جاري التحميل... 45%` (throttled 2.5s, progress bar) → `📦 جاري تجهيز الملفات` → `📤 جاري الرفع إلى تلغرام` → `✅ تم التحميل والإرسال بنجاح` / `⚡ تم الإرسال فوراً من الذاكرة المؤقتة`.
- Error message: `❌ تعذّر تحميل المحتوى` + Arabic user message + `⚠️ الرمز: <code>CODE</code>` + refund line + job id; remove keyboard.
- Retry message: `🔁 تعذّر التحميل مؤقتاً (CODE)` + delay seconds.
- Captions (`buildCaption`): title (or `"<platform> — تم التحميل"`), uploader, description trimmed, `📦 n ملف • size`; single media gets optional toggle keyboard, album chunks only caption on the first item.
- Admin failure alert (`_notifyFailure`): `🚨 فشل طلب تحميل` with job id, user id/@username, platform, mode, error code/type, engine, truncated raw message, URL. Throttled by `jobfail:<code>:<platform>:<engine>` 10 min. Bot-level errors throttled 5 min by message prefix.

## Adding a button or flow — checklist

1. Add text helper in `texts.mjs` (escape user values; keep under ~3900 chars).
2. Add keyboard helper in `keyboards.mjs`; keep `callback_data` <= 64 bytes.
3. Register handling branch in the right handler; call `safeAnswer` early/once; use `editMessageSafe` to update panels.
4. If input is needed: `setSession(...)`, branch in `handleAdminInput`, validate with Arabic error replies (keep session on validation error so user can retry), `clearSession` on success; clear on `/cancel`.
5. Add permission check (`isAdmin`) for admin paths; user paths rely on ownership checks (`pending_requests.user_id === ctx.from.id`).
6. Throttle admin notifications by stable key; never let notification failures throw into handlers.
7. Manually reason through the stale-message cases: callback may reference an old menu; use `editMessageSafe` (ignores "message is not modified" / "message to edit not found").
8. Run `npm run check` and `npm test`.
