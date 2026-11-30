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
