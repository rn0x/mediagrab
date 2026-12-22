#!/usr/bin/env python3
"""Fetch a TikTok post's itemStruct (images + metadata) through yt-dlp's own TikTok extractor.

yt-dlp's TikTok extractor handles TikTok's web challenge and browser impersonation
(curl_cffi) and exposes photo-slideshow data (`imagePost.images`) that yt-dlp itself
does not download. This helper is invoked by the bot for TikTok /photo/ links.

Usage: tiktok_post.py <post_id> <username> [cookies.txt]
Exit codes: 0 ok (JSON on stdout), 2 no images/unavailable, 1 error.
"""
import json
import sys


def main():
    if len(sys.argv) < 3:
        print("usage: tiktok_post.py <post_id> <username> [cookies.txt]", file=sys.stderr)
        return 2
    post_id = sys.argv[1]
    user = sys.argv[2]
    cookies = sys.argv[3] if len(sys.argv) > 3 else None

    try:
        import yt_dlp
        from yt_dlp.extractor.tiktok import TikTokIE
    except Exception as exc:  # noqa: BLE001
        print(f"yt_dlp import failed: {exc}", file=sys.stderr)
        return 1

    opts = {"quiet": True, "no_warnings": True, "noprogress": True}
    if cookies:
        opts["cookiefile"] = cookies

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            ie = TikTokIE(ydl)
            url = ie._create_url(user, post_id)
            data, status = ie._extract_web_data_and_status(url, post_id, fatal=False)
    except Exception as exc:  # noqa: BLE001
        print(f"TikTok extraction failed: {exc}", file=sys.stderr)
        return 1

    if not data or status not in (0, None):
        print(f"TikTok post unavailable (status={status})", file=sys.stderr)
        return 2

    image_post = data.get("imagePost") or {}
    images = image_post.get("images") or []
    urls = []
    for image in images:
        url_list = ((image.get("imageURL") or {}).get("urlList")) or []
        if url_list and isinstance(url_list[0], str):
            urls.append(url_list[0])
    if not urls:
        print("No images found (not a photo post)", file=sys.stderr)
        return 2

    author = data.get("author") or {}
    music = data.get("music") or {}
    desc = (data.get("desc") or "").strip()
    result = {
        "type": "images",
        "id": str(data.get("id") or post_id),
        "title": desc,
        "description": desc,
        "uploader": author.get("uniqueId") or user,
        "nickname": author.get("nickname") or "",
        "images": urls,
        # Slideshow posts carry background audio when a music track is attached.
        "hasAudio": bool(music.get("playUrl") or music.get("id")),
        "musicTitle": music.get("title") or "",
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
