#!/usr/bin/env bash
# PostgreSQL and SeaweedFS as local processes on a macOS build machine (no containers there).
set -euo pipefail
work="$(mktemp -d)"
initdb -D "$work/pg" -U mnema --auth=trust >/dev/null
pg_ctl -D "$work/pg" -o "-p 55432 -h 127.0.0.1 -k $work" -l "$work/pg.log" -w start >/dev/null
for name in mnema_safari mnema_webkit; do createdb -h 127.0.0.1 -p 55432 -U mnema "$name"; done
mkdir "$work/s3"
nohup weed server -ip=127.0.0.1 -dir="$work/s3" -s3 -s3.port=58333 >"$work/weed.log" 2>&1 &
for _ in $(seq 60); do curl -s -o /dev/null http://127.0.0.1:58333/ && exit 0; sleep 1; done
cat "$work/weed.log" >&2
exit 1
