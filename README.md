# NIRAV Anime Server — سيرفر نيراف أنمي

Backend for the NIRAV Anime platform: manages the **owner's library** and the
sources he has rights to, and serves the viewer app. Zero npm dependencies
(Node ≥ 22 built-ins: `node:http`, `node:sqlite`, `node:crypto`).

## Run locally
```bash
cd server
node src/server.js          # listens on PORT (default 3000)
node test/smoke.js          # API smoke tests
node test/automation.js     # automation tests
node test/content-protection.js  # skip segments + adult/flagged
```

## First-run setup (owner)
1. Deploy/start the server.
2. Open the **admin app**, enter the server URL, tap «إعداد أول مرة».
3. Create the super-admin account (username + email + a strong password ≥ 10
   chars). The password is stored PBKDF2-hashed; nothing is hardcoded.
   Setup is permanently disabled after the first admin exists.

## Deploy on Render (free tier, like the Chain Escape service)
1. Push this `server/` folder to a GitHub repo.
2. Render → New → Web Service → connect repo.
   - Build command: *(leave empty — no dependencies)*
   - Start command: `node src/server.js`
   - Instance: Free.
3. Environment variables (Render → Environment):
   | Var | Purpose |
   |---|---|
   | `PUBLIC_BASE_URL` | Public URL of the service, e.g. `https://nirav-server.onrender.com` (used in uploaded-file links) |
   | `JWT_SECRET` | Optional; if unset, generated once and stored in DB |
   | `DATA_DIR` | DB + uploads location. **Free tier disk is ephemeral** — data resets on redeploy/restart. For permanence attach a Render Disk (paid) or move to Postgres + object storage. |
   | `MAX_UPLOAD_MB` | Upload size cap (default 500) |
   | `GOOGLE_DRIVE_API_KEY` | For Drive-folder ingest (see Automation) |
   | `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | For S3/R2 bucket ingest |
   | `INGEST_WEBHOOK_SECRET` | Secret for the ingest webhook |
| `FCM_SERVICE_ACCOUNT_PATH` | Firebase service-account JSON path for instant push (default `/etc/secrets/nirav-firebase-adminsdk.json` — upload as Render **Secret File** named exactly `nirav-firebase-adminsdk.json`). Alternative: `FCM_SERVICE_ACCOUNT_JSON` with the full JSON. Without either, push is inert and broadcast polling still delivers. |

## Instant push (FCM)
Broadcasts created in the admin app are pushed via FCM HTTP v1 to every
device registered through `POST /api/public/devices {deviceId, fcmToken,
platform}` — high priority, channel `broadcasts_v2`, default sound +
vibration, deep-link data (`broadcastId`, `serverAnimeId`,
`serverEpisodeId`). Invalid tokens (`UNREGISTERED`) are pruned.
Followers-audience broadcasts are **not** pushed (follows are
account-based, devices are guest-registered) — polling delivers them.
`/api/health` reports `push.configured` + registered device count.

### Honest free-tier limits
- Free web services sleep after ~15 min idle (first request 30–60 s).
- **Free tiers cannot host a large video library.** Episodes should live in
  object storage (Cloudflare R2 free tier = 10 GB, no egress fees; or S3/B2)
  and be registered as sources / ingested from the bucket. The server itself
  only stores metadata (SQLite, tiny) and optionally small uploads.

## Automation — episodes appear by themselves
The owner uploads episode files **once** to his own cloud folder; everything
else is automatic:

1. **AniList airing sync** (hourly by default): for catalog anime with an
   `anilist_id`, detects newly-aired episodes, creates «pending source»
   entries, pre-creates the next episode as scheduled, and notifies the admin:
   «حلقة جديدة صدرت — بانتظار المصدر».
2. **Owner ingest pipeline**: add an ingest source in the admin app
   (الأتمتة screen):
   - **Google Drive folder** — set `GOOGLE_DRIVE_API_KEY` env (Drive API key),
     share the folder "anyone with the link", paste the folder ID.
   - **S3 / Cloudflare R2 bucket** — set `S3_ACCESS_KEY_ID` /
     `S3_SECRET_ACCESS_KEY` env; configure endpoint, bucket, prefix, and the
     public base URL files are served from.
   - **RSS feed** of the owner's own uploads.
   - **Webhook** — POST `{files:[{name,url}]}` to `/api/ingest/webhook` with
     header `x-nirav-secret: <INGEST_WEBHOOK_SECRET>`.
   - **Local inbox** — drop files into `data/uploads/inbox/`.
   Files are matched by name (`Title - 05`, `Title S01E05`, `Title الحلقة 5`,
   optional `720p`/`1080p` quality tag) to catalog anime, and episode + source
   records are created automatically. **Auto-publish** is toggleable
   (publish immediately vs review-first queue).
3. **Scheduled auto-publish**: episodes with a release time publish themselves
   when due (if a source is attached).
4. **Viewer side**: followed anime carry an `auto_download` flag; the viewer
   polls `/api/public/new-episodes` and downloads new episodes automatically.

## Security
- PBKDF2-HMAC-SHA256 (210k iterations) password hashing; JWT sessions (12 h
  admin / 30 d viewer), token-version revocation (logout-all, password change).
- Login rate limiting + account lockout (5 fails → 15 min), login history.
- RBAC: super_admin, admin, anime_manager, episode_manager, streaming_manager,
  moderator, analytics_viewer. Last super admin cannot be removed/disabled.
- Full audit log; secrets only via env; never logged, never in the client.
- Staff accounts are created with a temporary password and forced to change it.

## API
See `../docs/API.md` — public viewer contract + admin API.

## AI assistant («مساعد نيراف الذكي»)
Admin-panel AI that helps manage the platform in Arabic: AniList/catalog
search, missing-episode reports, stats, schedule, automation status, web
info search, and — only after owner approval of an action card — adding
anime/episodes, attaching owner sources, homepage ordering, announcement
drafts, running automation jobs. It cannot fetch episode files or pirated
sources (refused by design); web search is metadata/info only.

Activate (free, ~2 minutes):
1. Create a free Gemini API key at https://aistudio.google.com/apikey
   (owner's own Google account).
2. Render → this service → Environment → add `GEMINI_API_KEY` = the key →
   save (auto-redeploys). Optional `AI_MODEL` to override the model.
3. Open «مساعد نيراف الذكي» in the admin app and talk to it.

Open-source alternative: set `AI_BASE_URL` + `AI_API_KEY` + `AI_MODEL` to any
OpenAI-compatible endpoint (e.g. OpenRouter free open models, or an
Ollama-compatible host). Truly self-hosting an open model needs GPU hosting,
which the free tier does not provide — the free Gemini key is the practical
smart route. Keys live only in server env: never in the APK, never in git.
Without a key the assistant shows setup guidance instead of fake replies.

## Employee WhatsApp welcome messages
Creating an employee (name, email, username, mobile, role, granular
permissions) generates a ready Arabic WhatsApp message with server link,
username, temporary password (forced change on first login), and steps.
- **Default (zero config):** the admin app opens a `wa.me` link to the
  employee's number with the message prefilled — one tap to send.
- **Automatic:** set `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_ID` (and ideally
  `WHATSAPP_TEMPLATE`, an approved template with 4 body params:
  name/username/temp password/server URL) from a Meta WhatsApp Business
  account. This requires Meta business verification and template approval;
  without it, automatic sending does not work and the app says so honestly.
  Free-form text only delivers inside the 24 h customer-service window —
  use an approved template for first contact.
Only temporary passwords are sent; sends are audit-logged without values.

## Permanent database persistence (free tier)
Render free disk is ephemeral: every redeploy wipes `nirav.db` (admin
account, catalog, settings — live incident 2026-12-12). Implemented
route: `src/persistence.js` snapshots SQLite (`VACUUM INTO`) every
`BACKUP_INTERVAL_SEC` (default 300) to the owner's S3/Cloudflare R2
bucket (free 10 GB) and `src/boot.js` restores it on boot when the
local DB is gone. Enable with env: `BACKUP_S3_ENDPOINT`,
`BACKUP_S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
(optional `BACKUP_S3_KEY`, `BACKUP_S3_REGION`). Inert until set.
Postgres (Neon/Supabase free) was evaluated and deferred: the server
has ~190 synchronous `db.prepare` call sites and zero dependencies;
a Postgres driver is async-only, so migration = full storage-layer
rewrite. Snapshot/restore gives the same durability outcome now;
revisit Postgres if write volume/concurrency ever demands it.

## Content protection (always on)
Sexual/immoral scenes are cut for **every** viewer (even 18+); there is no
disable toggle and whole titles are never blocked. Per episode:
`episodes.is_flagged` (admin: «حلقة فيها مشهد مخلّ» in the web upload
center catalog, or `is_flagged`/`isFlagged` on episode create/update) plus
rows in `episode_skip_segments` (`start_sec`, `end_sec`, `type`
adult|immoral|other, `label`) managed via
`GET/POST/DELETE /api/admin/episodes/:id/skip-segments` (perm `episodes`,
audit-logged). Flagged episode **with** segments plays with those ranges
auto-skipped; flagged with **no** segments is blocked by the viewer (that
episode only). `anime.is_adult` is a title-level signal only — flagged
titles stay visible. Public payloads carry `isAdult`, `isFlagged` and
`skipSegments:[{id,episodeId,startSec,endSec,type,label}]` (see
`../docs/API.md`). Schema changes are additive (`CREATE TABLE IF NOT
EXISTS` + guarded `ALTER TABLE`), so a restored backup snapshot gains them
on next boot.
