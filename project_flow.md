# UNJ Menfess — Project Flow Overview

## What Is This?

An **anonymous Instagram confession bot** for Universitas Negeri Jakarta (UNJ). Users submit messages on a Next.js web form → messages are queued in a SQLite database → a separate background **worker** polls the queue, renders the message as an image using templates, and posts it to the UNJ Instagram account (feed + story).

---

## Architecture: Two Separate Processes

```
┌────────────────────────────┐      SQLite / Turso DB      ┌───────────────────────────────┐
│   Next.js Web App          │ ◄─────────────────────────► │   Worker Process              │
│   (Vercel / next dev)      │         (shared DB)          │   (Render.com / tsx watch)    │
│                            │                              │                               │
│  • Frontend (page.tsx)     │                              │  • Polls for pending jobs     │
│  • API: POST /api/menfess  │                              │  • Renders image slides       │
│  • API: GET  /api/menfess  │                              │  • Posts to Instagram         │
└────────────────────────────┘                              └───────────────────────────────┘
```

The Next.js app and the worker are **decoupled** — they only communicate through the shared database.

---

## 1. User Submission Flow (`POST /api/menfess`)

```
User fills form on page.tsx
        │
        ▼
POST /api/menfess/route.ts
        │
        ├─① Extract real client IP (Cloudflare CF-Connecting-IP → X-Real-IP → X-Forwarded-For)
        │   lib/security.ts → getClientIp()
        │
        ├─② Get or create anonymous session cookie (menfess_session_id)
        │   crypto.randomUUID() if missing
        │
        ├─③ Parse JSON body → { recipient, sender, message, turnstileToken, template }
        │
        ├─④ Validate message (non-empty, max 3000 chars)
        │
        ├─⑤ Rate limiting (max 3 messages per 10 min)
        │   lib/ratelimit.ts → checkSessionAndIpLimit()
        │   → Dual-layer: blocks by session cookie AND by hashed IP
        │   → IP is hashed via HMAC-SHA256 (never stored raw)
        │
        ├─⑥ Cloudflare Turnstile CAPTCHA verification (optional, if TURNSTILE_SECRET_KEY set)
        │
        ├─⑦ Split message into slides (max 10 slides, for carousel posts)
        │   lib/slides.ts → splitMessageIntoSlides()
        │
        ├─⑧ Insert menfess into DB with status="pending"
        │   Stores: recipient, sender, message, slideCount,
        │           senderIp (hashed), senderDevice (OS + template choice), senderUserAgent
        │
        ├─⑨ Calculate queue position (FIFO: oldest to newest by createdAt, id)
        │   lib/queue.ts → getQueuePosition()
        │
        └─⑩ Return JSON response with: id, slideCount, queuePosition, dailyLimit info
              + Set httpOnly session cookie (30-day expiry)
```

---

## 2. Worker Processing Flow (`src/worker/index.ts`)

The worker runs as a **separate long-lived Node.js process** (`npm run worker`). It also spins up a small HTTP server on port 10000 for Render.com uptime monitoring.

```
Worker starts
    │
    ├─ startWebServer() → GET / or /health for UptimeRobot / Render keep-alive
    │
    ├─ recoverHangingJobs()
    │   → Any job stuck in "processing" for >10 min → reset to "pending"
    │   (handles crash/restart recovery)
    │
    └─ while(true) loop:
            │
            ├─① Check bot halt status (DB: botStatuses table)
            │   → If isHalted: sleep 30s and skip (Instagram checkpoint/login failure)
            │
            ├─② Check BOT_PAUSED env flag
            │   → If true: sleep 30s and skip
            │
            ├─③ Check daily post limit (max 15 posts / WIB day by default)
            │   → If reached: sleep 30 minutes
            │
            ├─④ Check Instagram credentials exist (IG_SESSIONID or IG_USERNAME+PASSWORD or DEV_MOCK)
            │   → If none: sleep 30s (safe hold, doesn't fail messages)
            │
            ├─⑤ Fetch next pending menfess (FIFO order)
            │   lib/queue.ts → getNextPendingMenfess()
            │   → If none: sleep 10s and poll again
            │
            ├─⑥ Lock job → update status to "processing"
            │
            ├─⑦ Render image slides
            │   lib/template.ts → renderAllSlides()
            │   → Uses Satori + @resvg/resvg-js to render JSX→SVG→PNG
            │   → Supports 4 templates: "comic", "unj-classic", "cyber", "scrapbook"
            │   → Returns array of JPEG Buffers (1 per slide)
            │
            ├─⑧ Build caption
            │   lib/instagram.ts → buildCaption()
            │   → "To: {recipient}\nFrom: {sender}\n#menfessunj #unjmenfess #{id}"
            │
            ├─⑨ Post to Instagram Feed
            │   lib/instagram.ts → publishImage() or publishAlbum()
            │   │
            │   ├─ If IG_DEV_MOCK=true → simulate, return mock IDs
            │   ├─ If IG_SESSIONID set → Instagram Web API (rupload_igphoto + configure/)
            │   └─ Fallback → instagram-private-api (Mobile App API)
            │
            ├─⑩ Update DB: status="published", igMediaId, publishedAt, slideCount
            │
            ├─⑪ Auto-post to Instagram Story (SG) — reshares the feed post
            │   lib/template.ts → createStoryImageFromSlide()
            │   lib/instagram.ts → publishStory()
            │   → Story includes a link sticker back to the feed post
            │   → Failure here is non-fatal (feed post stays published)
            │
            ├─⑫ Error handling:
            │   → IgCheckpointError / IgLoginRequiredError
            │       → setBotHalted() → saves halt reason to DB → process.exit(1)
            │   → Other errors: increment retryCount, reset to "pending"
            │       → After 3 retries → status="failed"
            │
            └─⑬ Sleep random jitter delay (default 5–15 min) before next post
```

---

## 3. Database Schema

| Table | Purpose |
|---|---|
| `Menfess` | Queue of all messages. Key field: `status` (`pending` → `processing` → `published` / `failed`) |
| `User` | Admin accounts with scrypt-hashed passwords |
| `BannedIp` | IP ban list |
| `IgSession` | Persisted Instagram session (to survive worker restarts without re-login) |
| `BotStatus` | Single-row halt flag — persists across restarts so admin can inspect via `npm run admin status` |

---

## 4. Security Layers

| Layer | Implementation |
|---|---|
| IP extraction | Cloudflare → True-Client-IP → X-Real-IP → X-Forwarded-For (spoofing-resistant) |
| IP privacy | HMAC-SHA256 hash with secret salt — raw IPs never stored |
| Rate limiting | Dual-layer: session cookie + hashed IP, in-memory Map, 3 req/10 min |
| CAPTCHA | Cloudflare Turnstile (optional, activated via `TURNSTILE_SECRET_KEY`) |
| Password hashing | Scrypt (N=16384) + 32-byte random salt + server-side pepper |
| Session tokens | Custom HMAC-SHA256 "JWT-like" tokens with 7-day expiry |
| Admin passcode | Constant-time comparison (`timingSafeEqual`) to prevent timing attacks |

---

## 5. Image Rendering Pipeline

```
message (text)
    │
    ▼  lib/slides.ts
splitMessageIntoSlides()  →  string[]  (1 per slide, max 10)
    │
    ▼  lib/template.ts
renderAllSlides(recipient, sender, message, templateStyle)
    │  → For each slide:
    │     1. Build JSX element (React component for chosen template)
    │     2. Satori renders JSX → SVG
    │     3. @resvg/resvg-js renders SVG → PNG Buffer
    │     4. sharp converts PNG → JPEG Buffer
    │
    └──►  Buffer[]  (1 JPEG per slide)

For Story:
createStoryImageFromSlide(firstSlideBuffer, { menfessId, recipient, sender, templateStyle })
    → Creates 1080×1920 vertical story image
    → Adds "Swipe up" / "Lihat Postingan" CTA overlay
```

---

## 6. Instagram Publishing Paths

```
publishImage() / publishAlbum() / publishStory()
        │
        ├─ IG_DEV_MOCK=true  →  Mock (no real post, returns fake IDs)
        │
        ├─ IG_SESSIONID set  →  Web API path (browser-like session)
        │   uploadPhotoToWeb() → POST https://www.instagram.com/rupload_igphoto/{name}
        │   configure()       → POST /api/v1/media/configure/  (single)
        │                        POST /api/v1/media/configure_sidecar/  (album)
        │                        POST /api/v1/media/configure_to_story/  (story)
        │
        └─ IG_USERNAME+PASSWORD  →  instagram-private-api (Mobile App emulation)
            getAuthenticatedClient()
            → Tries to restore session from DB (igSessions table)
            → Falls back to ig.account.login() and saves new session
```

---

## 7. Key Environment Variables

| Variable | Purpose |
|---|---|
| `IG_SESSIONID` | Instagram web session ID (preferred auth method) |
| `IG_USERNAME` / `IG_PASSWORD` | Fallback login credentials |
| `IG_DEV_MOCK` | `true` = simulate posts without real Instagram |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | Turso (LibSQL) remote DB |
| `MIN_POST_DELAY_SECONDS` / `MAX_POST_DELAY_SECONDS` | Jitter between posts (default 300–900s) |
| `MAX_DAILY_POSTS` | Daily Instagram post cap (default 15) |
| `BOT_PAUSED` | Emergency pause without redeploying |
| `TURNSTILE_SECRET_KEY` | Cloudflare CAPTCHA (optional) |
| `SECURITY_PEPPER` | Server-side pepper for password hashing |
| `RATE_LIMIT_SALT` | Salt for IP hashing |
| `AUTO_POST_STORY` | `false` to disable auto Story uploads |

---

## 8. Admin CLI (`npm run admin`)

Thin CLI over `scripts/admin.ts` for managing the bot:
- `npm run admin status` — Show bot halt status, queue stats
- `npm run admin resume` — Clear halt flag so worker resumes
- `npm run admin pause` / `resume` — Toggle `BOT_PAUSED` flag
