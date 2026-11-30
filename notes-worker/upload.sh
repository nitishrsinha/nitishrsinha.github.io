#!/bin/bash
# Upload (or replace) one private page: ./upload.sh <id>
# Reads notes/<id>.html (gitignored) and serves it at https://nrs-notes.nitish-ranjan.workers.dev/<id>
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
ID="${1:?Usage: ./upload.sh <id>}"
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]] || { echo "Id must be lowercase letters, digits and dashes" >&2; exit 1; }
npx --yes wrangler@4 kv key put --binding=NOTES --remote "page:$ID" --path "notes/$ID.html"
echo "Uploaded $ID -> https://nrs-notes.nitish-ranjan.workers.dev/$ID"
