#!/usr/bin/env bash
# w5: one screen of 640x360 at 20 fps (320 kbit/s) watched by 99 members, three runs, on the host.
# The shape architecture.md's old "0.7.5" paragraph describes. Usage: window5.sh NAME
set -u
name=${1:?}; B=/mnt/cache/appdata/mnema-bench; R=$B/results/$name; mkdir -p "$R"; cd $B
$B/sampler.sh "$R/host-state.tsv" & SPID=$!
trap 'kill $SPID 2>/dev/null' EXIT
docker restart mnema-bench-app >/dev/null; until curl -fs http://<lan-ip>:18080/api/health >/dev/null; do sleep 1; done; sleep 60
for run in 1 2 3; do
  echo "$(date -u +%FT%TZ) small run $run start" >> "$R/window.log"
  cd $B/lt2/mnema-loadtest-linux-amd64 && SCREEN_KBPS=320 SCREEN_FPS=20 TRANSIT_STAMP=1 APP_CONTAINER=mnema-bench-app DB_CONTAINER=mnema-bench-postgres BASE_URL=http://<lan-ip>:18080 RESULT_DIR=$R/run$run SCENARIOS="voice:100:0:0:1" ./host-run.sh > "$R/run$run.log" 2>&1
  cd $B
done
echo "$(date -u +%FT%TZ) WINDOW DONE" >> "$R/window.log"
