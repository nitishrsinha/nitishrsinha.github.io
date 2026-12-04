# nrs-researchnotes — private "Research Notes" podcast

A Cloudflare Worker separate from nrs-notes, with its own KV namespace (binding `RN`).
- `https://nrs-researchnotes.nitish-ranjan.workers.dev/`: player page, linked from `tools.html`. Log in with the
  password (`.password`) and a 6-digit code from the authenticator entry made from `.totp-secret` (both gitignored).
  A login lasts 12 hours; `/logout` ends it. 10 failed logins from one IP lock it out for 15 minutes.
- `/feed/<token>.xml`: private RSS feed per listener (podcast apps). Unknown tokens get a 404.

Secrets (set once): `PAGE_PASSWORD`, `TOTP_SECRET`, `SESSION_KEY` — `printf '%s' "$(cat .password)" | npx wrangler@4 secret put PAGE_PASSWORD`, etc.
Rotate `SESSION_KEY` to log out everywhere.

```bash
./upload.sh file.mp3 ["Title"] ["Description"]   # add or replace (id comes from the file name; title defaults to the MP3 title tag)
./remove.sh <episode-id>
./listeners.sh add "Name" | list | remove "Name"  # secret feed links
npx wrangler@4 deploy                              # after editing worker.js
```

Episodes are stored in KV, so each file must be under 25 MB. Podcast apps pick up new episodes on their next refresh.

## Shared login (since 2026-12-04)

`.totp-secret` is the one authenticator key for nrs-notes (`TOTP_SECRET`), nrs-researchnotes (`TOTP_SECRET`),
voicememos (`VOICE_TOTP_SECRET`) and research-gate / Research Materials (`TOTP_SECRET`, code only, no password). `.password` is the shared password: nrs-notes and nrs-researchnotes `PAGE_PASSWORD`,
voicememos `VOICE_PASSWORD_HASH` (pbkdf2_sha256). Change the key or password on one, change it on all.
