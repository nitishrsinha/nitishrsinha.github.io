#!/bin/bash
# Add (or replace) an episode:  ./upload.sh <file.mp3> ["Title"] ["Description"]
# The episode id comes from the file name; uploading the same file name again replaces it.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
FILE="$(realpath "${1:?Usage: ./upload.sh <file.mp3> [\"Title\"] [\"Description\"]}")"
TAG=$(ffprobe -v error -show_entries format_tags=title -of default=nw=1:nk=1 "$FILE" || true)
BASE=$(basename "$FILE" .mp3)
TITLE="${2:-${TAG:-${BASE//_/ }}}"
DESC="${3:-$TITLE}"
ID=$(echo "$BASE" | tr 'A-Z' 'a-z' | sed -E 's/[^a-z0-9]+/-/g; s/^-+|-+$//g' | cut -c1-80)
BYTES=$(stat -c %s "$FILE")
(( BYTES < 25000000 )) || { echo "File over 25 MB (KV limit)" >&2; exit 1; }
SECONDS_=$(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "$FILE" | cut -d. -f1)
KV="npx --yes wrangler@4 kv key"
META=$(python3 -c "import json,sys,datetime;print(json.dumps({'title':sys.argv[1],'description':sys.argv[2],'bytes':int(sys.argv[3]),'seconds':int(sys.argv[4]),'created':datetime.datetime.now(datetime.timezone.utc).isoformat()}))" "$TITLE" "$DESC" "$BYTES" "$SECONDS_")
$KV put --binding=RN --remote "ep:$ID:audio" --path "$FILE" >/dev/null
$KV put --binding=RN --remote "ep:$ID:meta" "$META" >/dev/null
INDEX=$($KV get --binding=RN --remote index 2>/dev/null || echo '[]')
NEW=$(python3 -c "import json,sys
try: i=json.loads(sys.argv[1])
except Exception: i=[]
print(json.dumps([sys.argv[2]]+[x for x in i if x!=sys.argv[2]]))" "$INDEX" "$ID")
$KV put --binding=RN --remote index "$NEW" >/dev/null
echo "Published episode $ID: $TITLE"
