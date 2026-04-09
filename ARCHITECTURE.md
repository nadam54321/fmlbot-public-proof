# FMLBot Architecture

> Complete reference for what this project is, how it's built, why decisions
> were made, and how to operate it. Read this top-to-bottom if you're new.

---

## 1. What it is

A facepalm-style PFP generator delivered through a Telegram bot
(**[@fmlnews_bot](https://t.me/fmlnews_bot)**). End users have **two** ways to
use it:

| Mode | Trigger | What happens |
|---|---|---|
| **PFP mode** | Send a photo with `/fmlpfp` as the caption | The person/character in the photo gets transformed into a facepalm version, preserving the original style (real photo stays photo-realistic, cartoon stays cartoon, etc.) |
| **Random mode** | `/fmlpfp random` | An archetype character is invented (samurai, viking, cowboy, astronaut, etc.) and rendered as a facepalm PFP |

The output is a small JPEG (~570KB) the user can save and use as their PFP on
X, Discord, anywhere.

The bot is part of the FML News project ([fmlnews.co.uk](https://fmlnews.co.uk))
and will eventually also be embedded into their `makemypfp` page on the site
itself. That web integration is **not yet built** (Task 10).

---

## 2. The hard rules we landed on

These are non-obvious constraints discovered through testing — read carefully:

1. **Real-person likenesses are blocked from text-only generation.** Both
   Google's nano-banana-2 and ByteDance's seedream 5 lite enforce content
   policies that block generating recognizable celebrities/politicians from a
   name alone. This is enforced upstream — there's no prompt trick to bypass.
2. **The same models DO accept transformations of an existing celebrity
   photo** (PFP mode), because they're transforming pixels rather than
   imagining a likeness. Success rate ~85% — some specific photos still trip
   the safety filter.
3. **The bot rejects real-person random requests early** with a friendly
   message telling the user to upload a photo via PFP mode instead. The
   detection happens in OpenAI before we burn an image-model API call.
4. **Image model**: `nano-banana-2` (Google) on kie.ai. We landed here after
   testing seedream 5 lite (slower, sometimes failed on suit themes),
   `google/nano-banana-edit` (lower quality), and fal.ai seedream
   (also rejected celebrities). nano-banana-2 produces photo-realistic
   transforms in ~50-60s, outputs ~570KB JPEGs natively.
5. **No theme parameter**. Users tried things like `/fmlpfp jerry rat` which
   the LLM mis-classified as a real person, causing weird failures. We killed
   themed random entirely. The only random command is `/fmlpfp random` —
   the LLM picks an archetype with no user input.
6. **Bare `/fmlpfp` is a no-op.** Tapping the command from the Telegram bot
   menu used to fire a 60-second generation immediately and burn rate limit.
   Now it shows a usage hint instead.
7. **Auto-delete transient bot messages.** Help, errors, and usage hints
   self-destruct after 20-90s to keep the chat clean. Generated images and
   ack messages are NOT auto-deleted.
8. **Brand sanitization.** No upstream vendor names (Google, kie, openai,
   bytedance, seedream, etc.) are ever shown to users. Failure messages are
   sanitized through `sanitizeUpstreamError()` which detects content-policy
   keywords and replaces them with friendly equivalents.

---

## 3. System architecture

```
                                    ┌─────────────────────┐
   User (Telegram)                   │  fmlnews.co.uk      │
        │                            │  makemypfp page     │
        │  /fmlpfp random            │  (NOT YET BUILT)    │
        │  /fmlpfp + photo           └──────────┬──────────┘
        │                                       │
        ▼                                       ▼
┌──────────────────────┐              ┌────────────────────┐
│ fml-telegram-webhook │              │  (future: direct   │
│   (edge function)    │              │   call to API)     │
│                      │              └─────────┬──────────┘
│  • access control    │                        │
│  • rate limiting     │                        │
│  • Upstash redis     │                        │
│  • ack messages      │                        │
│  • ephemeral replies │                        │
└──────────┬───────────┘                        │
           │                                    │
           ▼                                    │
┌──────────────────────────────────────────┐    │
│         fml-generate-pfp                 │◄───┘
│         (edge function)                  │
│                                          │
│  PFP mode:                               │
│    image_input = [user_photo, master]    │
│    prompt = "Apply facepalm pose..."     │
│                                          │
│  Random mode:                            │
│    1. Call OpenAI gpt-5.4-mini           │
│       returns {title, character,         │
│                is_real_person}           │
│    2. If is_real_person → 422 reject     │
│    3. else: image_input = [master]       │
│       prompt = "...{character}..."       │
│                                          │
│  Always:                                 │
│    POST to kie.ai createTask             │
│    callback URL = fml-kie-callback       │
│    INSERT row in project_generations     │
│    return {taskId, title, ...}           │
└──────────┬───────────────────────────────┘
           │
           ▼ (kie.ai webhook when done)
┌──────────────────────────────────────────┐
│          fml-kie-callback                │
│          (edge function)                 │
│                                          │
│  • verify token                          │
│  • UPDATE project_generations.status     │
│  • if telegram source:                   │
│    - delete ack message                  │
│    - send sendPhoto(raw kie URL)         │
│    - sanitizeUpstreamError on failures   │
└──────────────────────────────────────────┘
```

### External services

| Service | What it's used for | Where keys live |
|---|---|---|
| **kie.ai** | Image generation (`nano-banana-2`) | Supabase secret `KIE_API_KEY` |
| **OpenAI** | Random-mode prompt generation (`gpt-5.4-mini`) | Supabase secret `OPENAI_API_KEY` |
| **Cloudflare R2** | Master reference image hosting | Supabase secrets `CLOUDFLARE_R2_*` |
| **Upstash Redis** | Rate limiting + cooldown counters | Supabase secrets `UPSTASH_REDIS_REST_*` |
| **Supabase Postgres** | Multi-tenant project schema, task log | `INTERNAL_SUPABASE_*` env on edge functions |
| **Telegram Bot API** | User interface | Bot token `TELEGRAM_BOT_TOKEN_FMLBOT` (Supabase secret) |

---

## 4. Supabase project structure

We **reuse** an existing Supabase project (`YOUR_PROJECT_REF`) that hosts
multiple meme bots — including `curry-nigga`, `naked-jim`, `willbur-bot`,
`artgen-bot`, and now `fmlbot`. This is the **meme-gen-service** platform
the user already operates. Source code reference repo:
`github.com/YOUR_ORG/YOUR_OTHER_REPO`.

### Why reuse?

The platform has:
- A multi-tenant `projects` table with rows for each bot
- Async kie.ai → callback → delivery pattern already battle-tested
- Telegram bot management (`telegram_bots`, `project_bot_triggers`)
- Rate-limit primitives via Upstash Redis
- R2 storage layout

Building parallel infra for fmlbot would have been ~1-2 weeks. Reusing took ~1
day. fmlbot adds three new edge functions (`fml-*`) that read/write the same
shared tables but never touch the other bots' rows.

### Database tables we use

All shared with the meme-gen-service platform. We do NOT create new tables —
we just insert rows.

| Table | What we put there | Filter |
|---|---|---|
| `projects` | One row for fmlbot | `slug = 'fmlbot'` |
| `project_reference_sets` | One row labeled `facepalm` | `project_id = fmlbot.id` |
| `project_reference_assets` | One row pointing to `master_v4.png` on R2 | `reference_set_id = ours` |
| `project_generations` | One row per generation request (PFP or random) | `project_id = fmlbot.id` |
| `telegram_bots` | One row for `@fmlnews_bot` | `bot_identifier = 'telegram:fmlbot'` |
| `project_bot_triggers` | Links our bot to fmlbot project | `telegram_bot_id = ours` |

### Edge functions

We have **three** new edge functions, all prefixed `fml-`. The shared
`generate-image`, `kie-callback`, `telegram-webhook`, etc. are NOT touched.

| Function | Path | What it does |
|---|---|---|
| `fml-telegram-webhook` | `/functions/v1/fml-telegram-webhook` | Receives Telegram updates. Handles `/start`, `/help`, `/fmlpfp` commands. Enforces rate limits + access control. Calls `fml-generate-pfp` to queue work. |
| `fml-generate-pfp` | `/functions/v1/fml-generate-pfp` | Builds the prompt + image input list, calls OpenAI for random mode, calls kie.ai createTask, logs to `project_generations`. |
| `fml-kie-callback` | `/functions/v1/fml-kie-callback` | Receives the kie.ai webhook when generation completes. Updates the DB row, sanitizes failures, delivers the photo to Telegram. |

---

## 5. Repo layout

```
fmlbot/
├── ARCHITECTURE.md         (this file)
├── README.md               (quick start)
│
├── scripts/                Python dev scripts + one-offs
│   ├── fmlbot.py             Local CLI: i2i generator (talks to kie.ai directly)
│   ├── generate_master.py    Evolve the master reference image
│   ├── recover_tasks.py      Recover lost outputs from kie.ai by task id
│   ├── upload_master_to_r2.py    One-off: upload master_v4.png to R2
│   ├── setup_fmlbot_project.py   One-off: insert fmlbot rows into shared DB
│   ├── setup_telegram_bot.py     One-off: insert telegram_bots + trigger rows
│   ├── configure_telegram_limits.py  Helper: switch rate-limit presets
│   ├── benchmark_kie_vs_fal.py   Benchmark seedream/nano-banana variants
│   └── test_*.py             Ad-hoc test scripts (kept for history)
│
├── supabase/               Production edge functions
│   ├── config.toml
│   └── functions/
│       ├── _shared/
│       │   └── telegram.ts          sendTelegramMessage / sendTelegramPhoto / deleteTelegramMessage helpers
│       ├── fml-telegram-webhook/
│       │   └── index.ts             ~750 lines, the webhook
│       ├── fml-generate-pfp/
│       │   └── index.ts             ~400 lines, the generator
│       └── fml-kie-callback/
│           └── index.ts             ~280 lines, the callback
│
├── references/             Master reference + comparison images
│   ├── master_v4.png         The CURRENT master (uploaded to R2 separately)
│   ├── lol_original.jpg      LOL project sample (input)
│   ├── lol_converted.jpg     LOL project sample (output - we matched this style)
│   └── lol_random_*.jpg      More LOL samples that informed the prompt design
│
├── previews/               Local test outputs (gitignored)
│
├── .env                    Local secrets (gitignored)
├── .env.example            Template
├── .gitignore
└── requirements.txt        Python deps for the dev scripts
```

### What's NOT in the repo

- **Master reference image as a file** is checked in (`references/master_v4.png`)
  but the **R2-hosted copy** at `https://YOUR_R2_PUBLIC_BUCKET.r2.dev/reference/fmlbot/facepalm/master_v4.png`
  is what production actually uses.
- **Edge function secrets** are set on the Supabase project, not in the repo.
- **Generated outputs** in `previews/` are gitignored.

---

## 6. The two modes in detail

### PFP mode (image-to-image)

Trigger: user sends a photo with `/fmlpfp` as the caption.

```
1. Webhook receives Telegram update with photo
2. Webhook downloads the photo URL from Telegram (getFile API)
3. enforceAccess() runs (whitelist check, rate limit, cooldown, pending limit)
4. Webhook sends ack message ("Generating your facepalm PFP. ~60 seconds...")
5. Webhook calls fml-generate-pfp:
   POST { userImageUrl: "<telegram file URL>", metadata: {...telegram routing...} }
6. fml-generate-pfp:
   - Loads fmlbot project + master reference asset from DB
   - Builds image_input = [userImageUrl, masterUrl]
   - Builds prompt = "Apply the facepalm pose from the second image to the
     character in the first image. Keep the first image's art style exactly.
     Use a clean solid or gradient background suitable for a PFP."
   - Calls kie.ai createTask with model=nano-banana-2
   - Logs row to project_generations with metadata.telegram = chat info
   - Returns { taskId }
7. Webhook starts cooldown for the user (skip for whitelisted)
8. (~50-60s later) kie.ai POSTs to fml-kie-callback
9. fml-kie-callback:
   - Validates KIE_CALLBACK_TOKEN
   - Updates project_generations.status = success/failed
   - Reads metadata.telegram, fetches bot token
   - Deletes the ack message
   - Sends photo to chat via sendPhoto with raw kie URL
   - Caption = "🤦 Your facepalm PFP" (from success_template)
```

### Random mode (text-only)

Trigger: `/fmlpfp random` (no other args allowed).

```
1. Webhook receives Telegram message "/fmlpfp random"
2. Parses isRandomCmd = true (anything other than "random" shows usage hint)
3. enforceAccess() runs
4. Webhook sends ack message
5. Webhook calls fml-generate-pfp:
   POST {} (no userImageUrl, no theme - LLM picks freely)
6. fml-generate-pfp:
   - Calls OpenAI gpt-5.4-mini with response_format=json_object
   - System prompt: "design a viral facepalm PFP character. Return JSON
     {title, character, is_real_person}"
   - User prompt: "Theme: surprise me with something creative."
   - Parses {title:"Samurai", character:"a samurai warrior wearing red lacquer
     armor with a topknot", is_real_person:false}
   - If is_real_person → return 422 "I can't generate X from a name alone..."
     (won't happen for random mode without a theme but the safety net stays)
   - Builds prompt by wrapping the character description with composition rules
   - Calls kie.ai with image_input = [masterUrl] only
   - Logs row
   - Returns { taskId, title, ... }
7-9. Same as PFP mode. Caption = "🤦 *Samurai*"
```

---

## 7. Master reference image

The master reference is `references/master_v4.png` — a 3D Pixar-style yellow
emoji facepalm character on a soft purple-blue gradient background. This image
is the *style anchor* — the model uses it to guide composition (background,
character pose, expression) for both modes.

We went through 4 iterations:
- v1: Original facepalm emoji from fmlnews.co.uk (white background, weak)
- v2: Wrong - LLM-generated, picked up LOL's laughing expression
- v3: Generated by editing v1 with seedream — added gradient bg, kept facepalm
- **v4: current** — refined v3 with slightly more emotive frowning expression

Hosted at: `https://YOUR_R2_PUBLIC_BUCKET.r2.dev/reference/fmlbot/facepalm/master_v4.png`

The R2 URL is read from the `project_reference_assets.source_url` column in
the shared Supabase DB.

---

## 8. Rate limiting + access control

All enforced in `fml-telegram-webhook` before queueing generation. Configured
via the `telegram_bots` row.

### Current production policy (testing-relaxed)

| Setting | Value | Effect |
|---|---|---|
| `default_user_cooldown_seconds` | 12 | ~5 generations per minute |
| `default_rate_limit_max` | 25 | 25 generations cap |
| `default_rate_limit_window_seconds` | 3600 | per hour |
| `max_pending_tasks` | 2 | max in-flight per user |
| `allow_private_chats` | true | DMs allowed (will switch to false later) |
| `allowed_chat_ids` | `[]` | no group restriction |
| `whitelist_usernames` | `["botondev", "botonmancer"]` | bypass-only list |
| `blacklist_usernames` | `[]` | none banned |

### How to flip presets

```bash
python3 scripts/configure_telegram_limits.py show          # current
python3 scripts/configure_telegram_limits.py open          # 1/min, 25/hour, public
python3 scripts/configure_telegram_limits.py testing       # 5/min, 25/hour, public (current)
python3 scripts/configure_telegram_limits.py group_only    # block DMs, must be in allowed groups
python3 scripts/configure_telegram_limits.py strict        # 10/hour + 120s cooldown + group-only
python3 scripts/configure_telegram_limits.py whitelist     # generous limits, only WHITELIST users
```

To restrict to specific groups: edit `ALLOWED_CHAT_IDS` in the script first,
then apply `group_only`.

### Whitelist semantics

Whitelist is **purely a bypass list**. Whitelisted users:
- Skip rate limit
- Skip cooldown
- Skip pending-task cap
- Can use the bot in DMs even if `allow_private_chats=false`
- Can use the bot in groups even if `allowed_chat_ids` is set

The whitelist NEVER restricts non-whitelisted users. To restrict access, use
`allowed_chat_ids` and/or `allow_private_chats=false` instead.

---

## 9. Telegram bot setup

| Field | Value |
|---|---|
| Bot username | `@fmlnews_bot` |
| Bot ID | `YOUR_BOT_ID` |
| Token secret | `TELEGRAM_BOT_TOKEN_FMLBOT` (Supabase) |
| Webhook URL | `https://YOUR_PROJECT_REF.supabase.co/functions/v1/fml-telegram-webhook` |
| Bot menu commands | `/fmlpfp`, `/help`, `/start` (registered via setMyCommands) |
| Description | "🤦 Turn any photo into a facepalm-style PFP — or generate a random one. Use /fmlpfp" |

The webhook was registered once via `setWebhook` and persists. Re-register it
if needed:
```bash
TOKEN="..." # bot token
WEBHOOK_URL="https://YOUR_PROJECT_REF.supabase.co/functions/v1/fml-telegram-webhook"
curl -s "https://api.telegram.org/bot${TOKEN}/setWebhook?url=${WEBHOOK_URL}&allowed_updates=%5B%22message%22%5D"
```

---

## 10. Common operations

### Deploy a function

```bash
supabase functions deploy fml-generate-pfp --project-ref YOUR_PROJECT_REF --no-verify-jwt
supabase functions deploy fml-kie-callback --project-ref YOUR_PROJECT_REF --no-verify-jwt
supabase functions deploy fml-telegram-webhook --project-ref YOUR_PROJECT_REF --no-verify-jwt
```

The CLI uses your local Supabase access token (via `supabase login`). DB
password is NOT needed for function deploys.

### Run the local CLI generator

```bash
python3 scripts/fmlbot.py path/to/photo.jpg -o previews/result.png
python3 scripts/fmlbot.py "https://some-url.com/photo.jpg"
```

This bypasses the edge function and calls kie.ai directly. Useful for testing
prompt changes without redeploying.

### Look at recent generations

```sql
-- via Supabase SQL editor or REST API
SELECT task_id, status, created_at, completed_at,
       metadata->'random_title' as title,
       metadata->'mode' as mode,
       metadata->'telegram'->>'username' as user
FROM project_generations
WHERE project_id = '4fdd45cd-ed8d-423c-b359-4bbe3d71aa4a'  -- fmlbot
ORDER BY created_at DESC
LIMIT 20;
```

### Switch the image model

Edit `FML_MODEL` in `supabase/functions/fml-generate-pfp/index.ts` and the
payload field names in `createKieTask` (different models use different field
names — see the conditional in git history). Then redeploy.

### Update the master reference

Replace `references/master_v4.png` locally, then:
```bash
python3 scripts/upload_master_to_r2.py
```
The R2 URL stays the same (we overwrite the same key) so no DB update needed.
To make a NEW version, change `STORAGE_KEY` in the upload script and update
`project_reference_assets.source_url` in the DB.

---

## 11. Status (Apr 6 2026)

| Task | Status |
|---|---|
| 1. Restructure repo into production layout | ✅ |
| 2. Lock in working prompt | ✅ |
| 3. Set up Supabase project | ✅ |
| 4. Upload master to R2 | ✅ |
| 5. Insert fmlbot rows into shared DB | ✅ |
| 6. Build `fml-generate-pfp` edge function | ✅ |
| 7. Build `fml-kie-callback` edge function | ✅ |
| 8. Deploy + test all functions end-to-end | ✅ |
| 9. Build Telegram bot (`fml-telegram-webhook`) | ✅ |
| 10. Integrate into fmlnews.co.uk makemypfp section | ⏳ **blocked on team** |

### Open work

- **Task 10**: Need access from the FML News team — either repo access, a
  contact who can deploy a JS snippet, or DNS rights. We have a draft message
  ready in the conversation history. Path forward depends on what the team
  says.

### Decisions we made and why

| Decision | Why |
|---|---|
| Reuse meme-gen-service Supabase project | Saves ~1-2 weeks of building parallel infra |
| Three `fml-*` functions instead of modifying shared ones | Zero risk to other bots on the platform |
| nano-banana-2 (Google) over seedream | Faster, smaller native JPEG output, photo-realistic celebrity transforms via PFP mode |
| Killed themed random mode | LLM mis-classified things like "jerry rat" as real people; only `/fmlpfp random` and PFP mode now |
| Bare `/fmlpfp` is no-op | Prevents accidental rate-limit burn from menu taps |
| Auto-delete transient bot replies | Keeps chat clean — only generated images persist |
| Brand sanitization on user-facing strings | Required by client for white-label feel |
| `wsrv.nl` wrapping removed | nano-banana-2 outputs are already small JPEGs and Cloudflare blocks wsrv on the new URL paths |
| Whitelist is bypass-only, never restrictive | Earlier bug locked everyone out except admins; fixed |
| OpenAI `gpt-5.4-mini` with `max_completion_tokens` (not `max_tokens`) | GPT-5 series API change |

### Known limitations

1. **~85% success rate on celebrity photos.** Some specific photos still trip
   the upstream content filter even in PFP mode. Users see a friendly retry
   message and try a different photo of the same person.
2. **No real people in random mode by design.** `/fmlpfp elon` is rejected
   with a hint to upload a photo instead.
3. **Generation takes ~50-60 seconds.** Inherent to the model. Ack message
   tells the user upfront.
4. **Web integration is blocked** on team access (Task 10).
5. **Whitelist hardcodes admin usernames** — to add new admins, update
   `WHITELIST` in `scripts/configure_telegram_limits.py` and re-apply a
   preset, OR PATCH the `telegram_bots.whitelist_usernames` field directly via
   REST.

---

## 12. Environment variables (full list)

See `.env.example`. Critical ones for local dev:

| Var | Used by | Notes |
|---|---|---|
| `KIE_API_KEY` | scripts + edge functions | kie.ai bearer token |
| `SUPABASE_URL` | scripts + edge functions | The shared project URL |
| `SUPABASE_ANON_KEY` | scripts | anon key for calling edge functions |
| `SUPABASE_SERVICE_ROLE_KEY` | scripts | bypasses RLS for DB inserts |
| `OPENAI_API_KEY` | edge functions | For random-mode prompt gen |
| `OPENAI_MODEL` | edge functions | Default `gpt-5.4-mini` |
| `CLOUDFLARE_R2_*` | scripts only | For uploading master ref to R2 |
| `R2_BUCKET_GENERATIONS` | scripts | Default `bloblet-user-generations` |
| `R2_PUBLIC_URL` | scripts | Default `https://YOUR_R2_PUBLIC_BUCKET.r2.dev` |
| `FML_MASTER_URL` | scripts | Full R2 URL of `master_v4.png` |
| `TELEGRAM_BOT_TOKEN` | scripts | Bot token (also stored as Supabase secret `TELEGRAM_BOT_TOKEN_FMLBOT`) |
| `FAL_KEY` | scripts only | For benchmark scripts |
| `UPSTASH_REDIS_REST_*` | edge functions | Rate limit + cooldown counters |
| `GITHUB_TOKEN` | scripts | For repo creation/push |
| `VERCEL_TOKEN` | scripts | For future web deploy |

The edge functions read most of these from **Supabase secrets** (set via
`supabase secrets set NAME=value --project-ref YOUR_PROJECT_REF`), not
from the local `.env`. Local `.env` is for the dev scripts in `scripts/`.

---

## 13. Pointers for a new agent picking this up

If you're starting a fresh session, do these in order:

1. **Read this file** end-to-end. Especially section 2 (hard rules) and
   section 11 (status).
2. **Read `scripts/fmlbot.py`** to see the simplest version of the
   image-generation flow without all the edge-function plumbing.
3. **Read `supabase/functions/fml-generate-pfp/index.ts`** — that's where the
   real prompt + model + payload logic lives.
4. **Read `supabase/functions/fml-telegram-webhook/index.ts`** if you need to
   change the user-facing bot behavior (commands, replies, rate limits).
5. **Read `supabase/functions/fml-kie-callback/index.ts`** if you need to
   change result delivery or failure handling.
6. **Test on the bot itself** — `@fmlnews_bot` on Telegram. The deployed
   functions are live; any change you push goes straight to production.
7. **Ask before adding NEW infrastructure** (new tables, new services,
   new vendors). The whole point of this stack is reuse + minimal surface area.

If you're confused about a past decision, check `git log --oneline` — every
non-trivial change has a commit message explaining why.
