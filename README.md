# FMLBot

Facepalm-style PFP generator delivered via Telegram bot
**[@fmlnews_bot](https://t.me/fmlnews_bot)**.

Two ways to use it:

1. **`/fmlpfp random`** → invents a random facepalm character (samurai, viking, cowboy, astronaut, etc.)
2. **Send a photo with `/fmlpfp` as the caption** → transforms the person/character in the photo into a facepalm version

For a celebrity facepalm, find their photo online and send it via PFP mode. Random mode CANNOT generate real people from a name (upstream content policy).

## 📖 Read this first

**[ARCHITECTURE.md](./ARCHITECTURE.md)** — complete project reference. Architecture, decisions, repo layout, operations, status, environment vars. If you're a new contributor or a fresh AI agent picking this up, read it top-to-bottom.

## Quick start (local CLI)

```bash
pip3 install -r requirements.txt
cp .env.example .env       # fill in KIE_API_KEY at minimum
python3 scripts/fmlbot.py path/to/photo.jpg -o previews/result.png
```

The CLI bypasses the production edge functions and calls the image model directly. Useful for testing prompt changes without deploying.

## Production deploy

```bash
supabase functions deploy fml-generate-pfp     --project-ref YOUR_PROJECT_REF --no-verify-jwt
supabase functions deploy fml-kie-callback     --project-ref YOUR_PROJECT_REF --no-verify-jwt
supabase functions deploy fml-telegram-webhook --project-ref YOUR_PROJECT_REF --no-verify-jwt
```

## Status

| Task | Status |
|---|---|
| Telegram bot live + working | ✅ |
| Both modes (PFP + random) working end-to-end | ✅ |
| Rate limiting + access control | ✅ |
| Auto-delete transient messages | ✅ |
| **fmlnews.co.uk web integration** | ⏳ blocked on team access |

See [ARCHITECTURE.md](./ARCHITECTURE.md) §11 for full status.
