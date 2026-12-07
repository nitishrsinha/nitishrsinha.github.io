# nrs-researchnotes — private "Research Notes" podcast

A Cloudflare Worker separate from nrs-notes, with its own KV namespace (binding `RN`).
- `https://nrs-researchnotes.nitish-ranjan.workers.dev/`: player page, linked from `tools.html`. Log in with the
  password (`.password`) and a 6-digit code from the authenticator entry made from `.totp-secret` (both gitignored).
  A login lasts 12 hours; `/logout` ends it. 10 failed logins from one IP lock it out for 15 minutes.
- `/feed/<token>.xml`: private RSS feed per listener (podcast apps). Unknown tokens get a 404.

Episodes are the MP3 files in the Google Drive folder **Research Notes podcast**
(https://drive.google.com/drive/folders/1uVyvpkSlpMbE43cmB31f84ve6G0Zcim9, id in `wrangler.toml` as `DRIVE_FOLDER_ID`).
- Add an episode: drop an MP3 into the folder. Remove one: delete it or move it out.
- The worker re-reads the folder every 15 minutes (cron); **Refresh** on the player page does it at once.
- Title: the MP3's title tag, else the file name. Episode id (and feed guid): the file name, lowercased.
- Date: start the file name with it, e.g. `2026-12-04 coauthor-catchup-podcast.mp3`; the date is dropped from the
  id and title, so adding or changing it later keeps the same episode in podcast apps. Without one, the upload time.
- Description: the file's Description via the Drive API (the Drive web UI no longer shows the field); a first line
  `YYYY-MM-DD` there also sets the date.
- Duration is read from the MP3 itself. No size limit (files stream from Drive, not KV).
- Access: a Google Cloud service account (`.sa-key.json`, gitignored) with the folder shared to it as Viewer;
  the worker only reads. Keep the folder otherwise unshared: anyone who can add files to it can publish.

Secrets (set once): `PAGE_PASSWORD`, `TOTP_SECRET`, `SESSION_KEY`, `GOOGLE_SA_KEY` —
`printf '%s' "$(cat .password)" | npx wrangler@4 secret put PAGE_PASSWORD`, etc.;
`npx wrangler@4 secret put GOOGLE_SA_KEY < .sa-key.json`. Rotate `SESSION_KEY` to log out everywhere.

```bash
./listeners.sh add "Name" | list | remove "Name"  # secret feed links
npx wrangler@4 deploy                              # after editing worker.js
```

## Shared login (since 2026-12-04)

`.totp-secret` is the one authenticator key for nrs-notes (`TOTP_SECRET`), nrs-researchnotes (`TOTP_SECRET`),
voicememos (`VOICE_TOTP_SECRET`) and research-gate / Research Materials (`TOTP_SECRET`, code only, no password). `.password` is the shared password: nrs-notes and nrs-researchnotes `PAGE_PASSWORD`,
voicememos `VOICE_PASSWORD_HASH` (pbkdf2_sha256). Change the key or password on one, change it on all.
