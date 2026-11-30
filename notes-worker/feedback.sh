#!/bin/bash
# Standing feedback for the morning briefing, returned by GET /api/memory.
#   ./feedback.sh show
#   ./feedback.sh set feedback.txt     (or: ./feedback.sh set - < feedback.txt)
#   ./feedback.sh clear
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
KV="npx --yes wrangler@4 kv key"
case "${1:-}" in
  show)  $KV get --binding=NOTES --remote briefing:feedback 2>/dev/null || echo "(no feedback set)" ;;
  set)   F="${2:?Usage: ./feedback.sh set <file|->}"; $KV put --binding=NOTES --remote briefing:feedback "$(cat "$F")" >/dev/null 2>&1; echo "Feedback saved" ;;
  clear) $KV delete --binding=NOTES --remote briefing:feedback >/dev/null 2>&1; echo "Feedback cleared" ;;
  *) echo "Usage: ./feedback.sh show|set <file|->|clear" >&2; exit 1 ;;
esac
