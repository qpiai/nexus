#!/usr/bin/env bash
# Safe deploy: build into the idle slot, then restart the server on it.
#   bash scripts/deploy.sh          (from llm-integration-platform; uses Node from PATH)
# Why: `next build` rewrites the folder a running server reads from. Any route the server had not loaded yet then
# fails with "Cannot find module …/route.js" (this is what broke "Save dataset" once). Two alternating slots
# (.next-a / .next-b) mean the live server's files are never touched while building.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-7777}"
LOG="${NEXUS_LOG:-/tmp/nexus-server.log}"
cur="$(cat .next-slot 2>/dev/null || echo .next-b)"
if [ "$cur" = ".next-a" ]; then new=.next-b; else new=.next-a; fi

echo "Building into $new (live server keeps running)…"
rm -rf "$new"
NEXT_DIST_DIR="$new" npm run build

echo "$new" > .next-slot
OLD="$(ss -ltnp 2>/dev/null | grep ":$PORT " | sed -E 's/.*pid=([0-9]+).*/\1/' | head -1 || true)"
# containers often have no `ss`: fall back to the process list (the server shows up as "next-server")
[ -z "${OLD:-}" ] && OLD="$(ps -eo pid,args | grep -E 'next-server' | grep -vE 'grep|defunct' | awk '{print $1}' | head -1 || true)"
if [ -n "${OLD:-}" ]; then kill "$OLD" || true; sleep 2; fi
NEXT_DIST_DIR="$new" PORT="$PORT" setsid nohup npx next start -p "$PORT" > "$LOG" 2>&1 &
for i in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT/login" || true)"
  [ "$code" = "200" ] && { echo "Server is up on $new (port $PORT)."; exit 0; }
  sleep 1
done
echo "Server did not answer on port $PORT — see $LOG" >&2; exit 1
