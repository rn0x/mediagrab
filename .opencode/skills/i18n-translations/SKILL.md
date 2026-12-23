---
name: i18n Translations
description: "Add, edit or troubleshoot bot languages: locales/*.json catalogs, t() lookup, per-user language detection, localized texts/keyboards/notifications/errors, and parity tests. Use whenever changing user-facing text, adding a language, or changing admin messages."
---

# i18n / Translations

## Catalog format

- One JSON file per language in `locales/` (e.g. `locales/ar.json`, `en.json`, `ru.json`, `zh.json`). The loader
  (`src/i18n/index.mjs`) auto-discovers every `*.json` file at startup — dropping a new file in is all that is needed
  (restart required; Docker image copies `locales/`).
- Each file has `_meta`: `{ "code": "en", "name": "English", "nativeName": "English", "flag": "🇬🇧", "rtl": false, "order": 1 }`.
  `code` must match the filename and the key in `users.language` (lowercase, 2-8 letters). English has `order: 1` and Arabic `order: 2`.
- All other keys are **flat strings** with dot prefixes: `buttons.*`, `commands.*`, `common.*`, `start.*`, `quota.*`, `language.*`, `link.*`,
  `mode.*`, `stats.*`, `job.*`, `caption.*`, `errors.<ERROR_CODE>`, `toolsupd.*`, `tools.note.*`, `settings.<settingKey>.label|hint`,
  `settings.vals.*`, `settings.errors.*`, `admin.*`, `commands.*`, `common.*`, `platforms.<id>`.
- Placeholders are `{name}` and MUST be identical across translations (`tests/i18n.test.mjs` enforces key + placeholder parity).
- HTML is allowed (`<b>`, `<code>`, `<i>`) because messages are sent with `parse_mode: 'HTML'`. Values coming from users/platforms
  are escaped by the caller *before* interpolation; translations themselves must not add unescaped dynamic HTML.
- Shipped languages: `en` (default/fallback), `ar` (RTL), `ru`, `zh`.

## Runtime API (`src/i18n/index.mjs`)

- `t(lang, key, vars?)` → translated string. Normalizes variants (`en-US` → `en`, `zh-Hans` → `zh`), falls back to English (`FALLBACK_LANG = 'en'`),
  then returns the key unchanged if missing.
- `normalizeLanguage(code)` / `isSupportedLanguage(code)` / `detectLanguageFromTelegram(language_code)`.
- `availableLanguages()` (sorted by `order`), `languageCodes()`, `defaultLanguage()`, `getLanguageMeta(code)`, `getMessages(lang)`.
- `reloadLocales()` is for tests/tooling only.

## How language is chosen

1. **Per-user preference**: `users.language` (column added in DB migration v2).
2. **New users**: `upsertUser(..., { defaultLanguage, autoDetect })` uses `from.language_code` when it maps to a supported
   locale and `autoDetectLanguage` setting is true; otherwise `defaultLanguage` setting (default `en`). Existing users' language
   is never overwritten by later upserts.
3. **Bot context**: `setupBot` middleware sets `ctx.lang` from `resolveUserLanguage(ctx.userRow, deps.settings)` on every update.
   Handlers read `ctx.lang` (never hardcode `'ar'`/`'en'` for users — use `defaultLanguage()` for fallbacks).
4. **Admins** use their own `users.language` too (change via `/language` or the 🌐 button; independent of normal users).
5. **Worker / background tasks**: `worker._lang(job)` → `getUserLanguage(db, userId, settings)`. Status messages, captions,
   retries and error texts are rendered in the requester's language. Waiter jobs use each waiter's language.
6. **Admin notifications**: `Notifier.sendLocalized((lang) => html)` / `sendThrottledLocalized(key, (lang) => html)` evaluate the
   builder per admin using that admin's language (falls back to `en`). Tool update summaries use the same mechanism.
7. **Keyboards**: every builder in `src/bot/keyboards.mjs` takes `lang` as its first argument (except tiny utilities `btn`/`urlBtn`).
8. **Texts**: every builder in `src/bot/texts.mjs` takes `lang` as its first argument and only returns strings built from `t()`.
9. **Errors**: `AppError` keeps a code/type/retryable; `userMessageFor(code, lang)` resolves `errors.<CODE>` at display time
   (`worker` passes the user's language). `ERROR_DEFS.message` is only an Arabic fallback.
10. **Settings**: labels/hints come from `settingLabel(lang, key)` / `settingHint(lang, key)` (`settings.<key>.label|hint`),
    values from `describeSettingValue(key, value, lang)` (`settings.vals.*`), validation errors from `settings.errors.*`
    via `parseSettingValue(key, input, lang)` / `Settings.set(key, value, lang)`. `defaultLanguage` enum values are built
    from `languageCodes()`; call `refreshSettingSchemaLanguages()` if locales are reloaded at runtime.
11. **Platform names**: `t(lang, 'platforms.<id>')` (`platformName` helper in `texts.mjs` / `platformDisplayName` in `platforms.mjs`).
    `PLATFORMS` keeps emoji + Arabic fallback names only.

## Language UX

- `/language` command (any user) and the `🌐` button in the main menu (`langmenu`) open `texts.languageMenuText` with
  `kb.languageKeyboard(lang)`: one button per locale (`flag nativeName`, ✅ on current), callback `lang:<code>`, plus a back
  button (`me`).
- `handlers/callbacks.mjs` intercepts `langmenu` / `lang:*` before other prefixes and calls `handleLanguageCallback`
  (`handlers/user.mjs`), which updates `users.language`, sets `ctx.lang`, edits the menu in the new language and answers the
  callback with `language.changed`.
- `/start` (single help/landing menu), `/stats` and all panels show the selected language immediately; `/help` is only an unlisted alias of `/start`. Cached media captions built earlier stay in their original
  language (cache key does not include language; acceptable trade-off). If localized captions per requester are ever needed,
  rebuild caption from cached metadata or include language in the cache key (documented decision required).

## Adding a new language (e.g. Spanish)

1. Copy `locales/en.json` → `locales/es.json`.
2. Edit `_meta`: `code: "es"`, `name`, `nativeName: "Español"`, `flag`, `rtl: false`, `order: 5`.
3. Translate every value, preserving `{placeholders}`, HTML tags and newlines. Do not rename keys.
4. Run `npm test` — `tests/i18n.test.mjs` fails on missing/extra keys or placeholder mismatches; `tests/i18n.test.mjs` also
   validates that `SETTING_SCHEMA.defaultLanguage.values` includes the new code.
5. No code changes required. Restart the bot (Docker: rebuild so `COPY locales` picks up the file; `locales/` is NOT in `.dockerignore`).
6. Optionally add a small assertion in `tests/i18n.test.mjs` for the new code (the parity test already covers it automatically).

## Adding a new string

1. Pick a descriptive dot key; add it to `locales/ar.json` and every other `locales/*.json` in the same change.
2. Use it via `t(lang, 'key', vars)`; escape dynamic content with `escapeHtml()` in the caller and pass as a var (never concatenate raw user text into translated HTML).
3. Keep captions under ~1024 chars (Telegram limit) — builders truncate raw fields *before* escaping.
4. Avoid trailing periods/spacing inside placeholders; keep standalone inline lists (`join(' • ')`) in code, not in translations.
5. Run `npm run check` and `npm test`.

## Style rules

- English is the default/fallback language and reference for new keys; keep `en.json`, `ar.json`, `ru.json`, `zh.json` in parity.
  The `/start` copy must not mention the bot name (`MediaGrab`) — enforced by `tests/i18n.test.mjs`.
- Bot Telegram profile texts (name + short description + description) are managed in `src/bot/bot.mjs` (`setBotProfile`, SEO-focused, brand-free, English/target keywords, no emoji) and synced on startup for default + all `languageCodes()`.
- Russian: use «ё» normally, keep commands `/start`, `/stats`, `/language`, `/admin` untranslated.
- Chinese: Simplified; keep Latin terms like yt-dlp, gallery-dl, ffmpeg, deno, Telegram, IP, Cookies as-is; keep commands unchanged.
- Never translate `callback_data`, command names, platform ids, error codes or setting keys.
- Keep emojis out of catalogs and UI text entirely (plain `• — ✓ ×` symbols only). `tests/i18n.test.mjs` rejects any `Extended_Pictographic`/`Emoji_Presentation` character in locale strings and asserts the single-menu `/start` keys exist (no `help.*` catalog).

## Testing

```bash
npm test -- --test-name-pattern=i18n   # via node --test tests/i18n.test.mjs
node --test tests/i18n.test.mjs
```

The i18n test enforces: shipped languages present, catalog key parity, non-empty values, placeholder parity, lookup +
interpolation + fallbacks, auto-detection & persistence of `users.language`, localized settings/errors, localized texts,
keyboards and captions.
