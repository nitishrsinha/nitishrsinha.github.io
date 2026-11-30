#!/bin/bash
# Manage private podcast feed listeners.
#   ./listeners.sh add "Name"      -> prints that person's feed link
#   ./listeners.sh list            -> names and links
#   ./listeners.sh remove "Name"   -> revokes that person's link
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
BASE="https://nrs-notes.nitish-ranjan.workers.dev"
KV="npx --yes wrangler@4 kv key"
list_json() { $KV list --binding=NOTES --remote --prefix listener: 2>/dev/null; }
case "${1:-}" in
  add)
    NAME="${2:?Usage: ./listeners.sh add \"Name\"}"
    TOKEN=$(python3 -c "import secrets;print(secrets.token_urlsafe(24))")
    VALUE=$(python3 -c "import json,sys,datetime;print(json.dumps({'name':sys.argv[1],'created':datetime.datetime.now(datetime.timezone.utc).isoformat()}))" "$NAME")
    $KV put --binding=NOTES --remote "listener:$TOKEN" "$VALUE" >/dev/null 2>&1
    echo "$NAME: $BASE/feed/$TOKEN.xml"
    ;;
  list)
    for key in $(list_json | python3 -c "import json,sys;[print(k['name']) for k in json.load(sys.stdin)]"); do
      NAME=$($KV get --binding=NOTES --remote "$key" 2>/dev/null | python3 -c "import json,sys;print(json.load(sys.stdin)['name'])")
      echo "$NAME: $BASE/feed/${key#listener:}.xml"
    done
    ;;
  remove)
    NAME="${2:?Usage: ./listeners.sh remove \"Name\"}"; FOUND=0
    for key in $(list_json | python3 -c "import json,sys;[print(k['name']) for k in json.load(sys.stdin)]"); do
      N=$($KV get --binding=NOTES --remote "$key" 2>/dev/null | python3 -c "import json,sys;print(json.load(sys.stdin)['name'])")
      if [[ "$N" == "$NAME" ]]; then $KV delete --binding=NOTES --remote "$key" >/dev/null 2>&1; echo "Removed $NAME"; FOUND=1; fi
    done
    [[ $FOUND -eq 1 ]] || { echo "No listener named $NAME" >&2; exit 1; }
    ;;
  *) echo "Usage: ./listeners.sh add|list|remove [\"Name\"]" >&2; exit 1 ;;
esac
