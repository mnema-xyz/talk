#!/usr/bin/env bash
# The same host-run.sh scenarios with the generator on a laptop (Wi-Fi 6E) instead of on the NAS.
# The script's docker calls reach the NAS through DOCKER_HOST=ssh://; the generator binaries are the macOS builds.
# usage: lan-run.sh OUTDIR "scenarios"      env: HOST, LAN, REPO
set -eu
OUT=${1:?}; SCEN=${2:?}
export DOCKER_HOST=ssh://${HOST:?}
cd "$REPO/loadtest"
APP_CONTAINER=mnema-bench-app DB_CONTAINER=mnema-bench-postgres BASE_URL="http://${LAN:?}:18080" \
  BIN_DIR="$REPO/bin/orb" RESULT_DIR="$OUT" SCENARIOS="$SCEN" \
  ./host-run.sh 2>&1 | tee "$OUT.log"
