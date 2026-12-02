# nrs-notes — private pages with live feeds

A small Cloudflare Worker, separate from the quiz and research-gate workers.

- Pages live only in KV (`page:<id>`), uploaded from `notes/<id>.html` (gitignored).
- Read at `https://nrs-notes.nitish-ranjan.workers.dev/<id>`: log in with the password
  (`.password`) and a 6-digit code from the authenticator entry made from `.totp-secret`.
  A login lasts 12 hours on that browser; `/logout` ends it early. Each code works once.
- `<!--LIVE:feeds-->` in a page is replaced by the newest items from `FEED_GROUPS`
  in `worker.js`, refreshed by cron every three hours.
- 10 failed logins from one IP lock it out for 15 minutes.

## Setup (done once)

```bash
npx wrangler@4 kv namespace create NOTES      # id -> wrangler.toml
printf '%s' "$(cat .password)" | npx wrangler@4 secret put PAGE_PASSWORD
printf '%s' "$(cat .totp-secret)" | npx wrangler@4 secret put TOTP_SECRET
printf '%s' "$(cat .session-key)" | npx wrangler@4 secret put SESSION_KEY   # rotate to log out everywhere
npx wrangler@4 deploy
```

## Editing

Edit `notes/<id>.html`, then `./upload.sh <id>`. Change sources in `FEED_GROUPS`, then `npx wrangler@4 deploy`.

## Daily podcast

- A scheduled Claude Code routine ("Morning briefing podcast", 6:07 AM New York) reads
  `GET /api/feeds`, writes a script and posts it to `POST /api/podcast`
  (`Authorization: Bearer` the token in `.podcast-token`).
- The worker voices it with Google Cloud Text-to-Speech (Chirp 3 HD, Charon) using
  `GOOGLE_TTS_KEY`, capped at `GOOGLE_MONTHLY_CHARS` per month; past the cap, or on a
  Google error, the episode uses Workers AI Aura-1 instead.
- The last 30 episodes are kept (`ep:<date>:*`, `podcast:index`) and shown on the page.

## Briefing memory

- The routine starts each run with `GET /api/memory` (same bearer token): today's New York date,
  standing staffer feedback, and the last 5 editions (`?n=` up to 30) with stories and handoff,
  plus the full script of the newest.
- It posts a `"handoff"` field with each episode (up to 6,000 characters): continuing stories and
  what to check next. Stored in the episode meta; never voiced, shown on the page, or put in the feed.
- A POST with `"edition": "afternoon"` is filed as `<date>-pm`, beside that day's morning episode
  (an afternoon summary); `/api/memory` reports each edition's `edition`.
- Feedback lives in KV `briefing:feedback`: `./feedback.sh show`, `./feedback.sh set feedback.txt`,
  `./feedback.sh clear`.

## Gemini app upload (two hosts, no Authorization header)

The Gemini app renders the episode itself and asks before any shell command that sends a
Bearer header, so it has key-in-path routes (keys in `.read-key` / `.upload-key`, secrets
`READ_KEY` / `UPLOAD_KEY`):

- `GET /r/<read key>/memory` and `/r/<read key>/feeds`: same JSON as `/api/memory`, `/api/feeds`;
  open with Gemini's web fetch, no shell.
- `POST /u/<upload key>/audio`: same fields as `POST /api/podcast/audio` (multipart `audio` MP3,
  `script`, `title`, `stories`, `voice`, `seconds`, `handoff`, `edition`). Returns 409 if
  today's edition already exists, unless the request includes `replace=true` (for test reruns).
- A wrong key returns 404 and counts toward the per-IP lockout.

```bash
printf '%s' "$(cat .read-key)" | npx wrangler@4 secret put READ_KEY
printf '%s' "$(cat .upload-key)" | npx wrangler@4 secret put UPLOAD_KEY
```

## Google Drive exchange (Gemini app, no approval prompts)

The Gemini scheduled task's prompt is kept in `gemini-prompt.txt` (no secrets in it).

Gemini asks before every shell call to an outside URL, but not before using Drive. Drive folder
**Notes podcast** (shared with the service account, Editor) holds:

- `briefing-memory.json`, `briefing-feeds.json`: overwritten by the worker every three hours
  (and memory again after each import). Same content as `/api/memory` and `/api/feeds`, plus
  `last_import` (result of the latest outbox import: `status`, `ok`/`error`, `date`, `title`).
- `outbox/`: Gemini saves `<date>.mp3` and `<date>.json` (New York date; `<date>-pm` for an afternoon edition; other names are skipped) (`title`, `script`, `stories` array,
  `voice`, `seconds`, `handoff`, `edition`, `replace`). Every ten minutes the worker imports
  each new pair with the upload-key rules (409 unless `replace` is true). Saving a pair again
  re-imports it.
- File ids are `[vars]` in `wrangler.toml`. A service account has no storage quota, so it only
  updates files you own; it never creates files.
- Run a sync now: `curl -X POST -H "Authorization: Bearer $(cat .podcast-token)" .../api/drive/sync`.
  Errors from the cron are kept in KV `drive:lastError`.

Setup: in the Google Cloud project, enable the Google Drive API, create a service account and a
JSON key, share the Notes podcast folder with the account's email as Editor, then
`npx wrangler@4 secret put GDRIVE_SA_KEY < key.json`.

## Private podcast feed

Each listener gets a secret feed link to add to a podcast app (Apple Podcasts:
Library → Follow a Show by URL; Overcast; Pocket Casts).

```bash
./listeners.sh add "Name"      # prints the person's feed link
./listeners.sh list
./listeners.sh remove "Name"   # their link stops working within about a minute
```
