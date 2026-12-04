#!/bin/bash
# Remove an episode: ./remove.sh <episode-id>
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
ID="${1:?Usage: ./remove.sh <episode-id>}"
KV="npx --yes wrangler@4 kv key"
INDEX=$($KV get --binding=RN --remote index 2>/dev/null || echo '[]')
NEW=$(python3 -c "import json,sys;print(json.dumps([x for x in json.loads(sys.argv[1]) if x!=sys.argv[2]]))" "$INDEX" "$ID")
$KV put --binding=RN --remote index "$NEW" >/dev/null
$KV delete --binding=RN --remote "ep:$ID:audio" >/dev/null 2>&1 || true
$KV delete --binding=RN --remote "ep:$ID:meta" >/dev/null 2>&1 || true
echo "Removed $ID"
