# GrabNest — Brand Guide

> **GrabNest** — *Save anything. From everywhere.*

GrabNest is a fast, reliable, self-hosted Telegram bot that gathers video, photos and audio from
YouTube, TikTok, Instagram, Facebook, Pinterest, Snapchat, X and 1000+ sites — and keeps them safe in one nest.

## Brand idea

- **Nest** = a trusted, organised place where everything you grab is collected and kept (cache, queue, albums, history).
- **Play button** = media, instantly playable, front and centre.
- **Violet → cyan ribbons** = the many platforms flowing into one place; calm, modern, technical.
- **Amber-coral core** = energy, speed, the "grab" moment.

## Logo & files

| File | Size | Purpose |
|---|---|---|
| `assets/brand/profile.png` | 1024×1024 (transparent rounded square) | Telegram/Discord/GitHub org avatar, app icon |
| `assets/brand/banner.png` | 1280×640 | GitHub Social Preview + README hero banner |
| `assets/brand/features.png` | 1600×1080 | Feature overview poster for README/docs/social posts |
| `assets/brand/src/logo.svg` | vector | Source of the icon (editable SVG) |
| `assets/brand/src/banner.html` | — | Source layout for the banner (rendered with headless Chrome) |
| `assets/brand/src/features.html` | — | Source layout for the feature poster |

The sources are self-contained (no external fonts/CDNs). To re-render after editing:

```powershell
$chrome = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$ud = Join-Path $env:TEMP "grabnest-chrome-profile"
# Icon (1024×1024, transparent corners)
& $chrome --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 `
  --window-size=1024,1024 --default-background-color=00000000 --user-data-dir="$ud" `
  --screenshot="$PWD\assets\brand\profile.png" "file:///$((Resolve-Path assets\brand\src\logo.svg).Path -replace '\\','/')"
# Banner (1280×640)
& $chrome --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 `
  --window-size=1280,640 --user-data-dir="$ud" `
  --screenshot="$PWD\assets\brand\banner.png" "file:///$((Resolve-Path assets\brand\src\banner.html).Path -replace '\\','/')"
# Features poster (1600×1080)
& $chrome --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 `
  --window-size=1600,1080 --user-data-dir="$ud" `
  --screenshot="$PWD\assets\brand\features.png" "file:///$((Resolve-Path assets\brand\src\features.html).Path -replace '\\','/')"
```

## Colours

| Token | Hex | Use |
|---|---|---|
| Midnight | `#070B1C` → `#111845` | Background gradient (deep navy/indigo) |
| Violet | `#7C5CFF` / `#9A6BFF` | Primary brand colour, nest ribbons |
| Cyan | `#22D3EE` | Secondary accent, gradients, highlights |
| Amber | `#FFB454` → `#FF674D` | Play button, energy accents |
| Ink | `#F4F6FF` | Primary text on dark |
| Mist | `#A8B5DA` | Secondary text |
| Success | `#34D399` | Positive status (optional UI) |

Use gradients sparingly: violet→cyan for brand surfaces, amber→coral only for the play core or primary CTA-style accents.

## Typography

- **Display / wordmark:** Segoe UI ExtraBold/Black (`font-weight: 800`), tight tracking (-2 to -4px at large sizes).
  "Grab" is white; "Nest" uses the violet→cyan gradient.
- **Body:** Segoe UI / system-ui, regular 400–600, generous line-height (1.5–1.6).
- Avoid extra display fonts; consistency beats novelty.

## Voice & copy

- **Short, confident, helpful.** "Save anything. From everywhere." · "Grab it. Keep it." · "One link, every platform."
- Emojis are functional anchors (⚡ cache, 🎬 video, 🎵 audio, 🌐 languages, 🛡 protection), never decoration spam.
- Arabic is the reference UI language; English, Russian and Chinese mirror the same tone. Never translate command names,
  platform names in code, callback data or error codes.

## Usage rules

- Keep clear space around the icon of at least 12% of its size. Do not stretch, rotate, outline, recolour or add effects.
- Use `profile.png` on dark or neutral backgrounds; the icon already carries its own midnight squircle.
- Use `banner.png` at 1280×640 (GitHub → **Settings → Social preview → Upload an image**) and at the top of README files.
- Don't place text over the icon's play button or crop the nest ribbons.
- For light backgrounds, prefer the full banner/poster (which carry their own dark canvas) rather than placing the raw icon on white.

## GitHub Social Preview

GitHub does not expose social-preview upload through the REST API. After publishing the repository, open:

**Repository → Settings → General → Social preview → Upload an image → `assets/brand/banner.png` (1280×640, PNG).**

The same banner is embedded at the top of `README.md`, so the repo landing page is branded immediately.
