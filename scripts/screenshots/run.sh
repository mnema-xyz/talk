#!/usr/bin/env bash
# Regenerates screenshots (doc/images/*.png at 1x, or website shots at 2x + clips)
# on a throwaway stack with invented demo data: builds the app, starts PostgreSQL
# and SeaweedFS on loopback ports, seeds Lantern Fox Studio, captures with headless
# Chromium (fake devices, muted audio) and tears everything down.
#
#   SKIP_BUILD=1              reuse web/dist and bin/mnema-talk-shots
#   SHOTS_SCALE=2             deviceScaleFactor for desktop shots (default 1)
#   SHOTS_OUT=/path/to/dir    output dir for PNGs (default doc/images)
#   SHOTS_CLIPS_OUT=/path     output dir for MP4/WebM clips (skipped if unset)
#   SHOTS_ONLY="chat roles"   capture only these targets (empty = default README set)
set -euo pipefail

cd "$(dirname "$0")/../.."
ROOT="$PWD"
source "$ROOT/scripts/free-port.sh"
UDP_MIN="$(free_port_range 51)"
# The ports are not bound yet, so each pick is told about the ones before it.
PG_PORT="${SHOTS_PG_PORT:-$(free_port "$UDP_MIN-$((UDP_MIN + 50))")}"
S3_PORT="${SHOTS_S3_PORT:-$(free_port "$UDP_MIN-$((UDP_MIN + 50))" "$PG_PORT")}"
APP_PORT="${SHOTS_APP_PORT:-$(free_port "$UDP_MIN-$((UDP_MIN + 50))" "$PG_PORT" "$S3_PORT")}"
BIN="$ROOT/bin/mnema-talk-shots"
LOG="$(mktemp)"
COMPOSE_PROJECT="${SHOTS_COMPOSE_PROJECT:-mnema-shots}"
COMPOSE=(docker compose -p "$COMPOSE_PROJECT" -f "$ROOT/e2e/docker-compose.yml")
export E2E_PG_PORT="$PG_PORT" E2E_S3_PORT="$S3_PORT" SHOTS_COMPOSE_PROJECT="$COMPOSE_PROJECT"
PASSWORD="shots-$(openssl rand -hex 8)"
SERVER_PID=""

cleanup() {
  status=$?
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; fi
  if [ "$status" -ne 0 ]; then tail -n 40 "$LOG" >&2 || true; fi
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$LOG"
  exit "$status"
}
trap cleanup EXIT

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  (cd web && npm ci --ignore-scripts --no-audit --no-fund && npm run build)
  mkdir -p bin
  CGO_ENABLED=0 go build -ldflags="-X github.com/mnema-xyz/talk/v4/internal/version.Version=$(cat version.txt)" -o "$BIN" ./cmd/server
fi
if [ "${SKIP_BUILD:-0}" != "1" ] || [ ! -d e2e/node_modules ]; then
  (cd e2e && npm ci --ignore-scripts --no-audit --no-fund)
fi
"${COMPOSE[@]}" up -d --wait postgres seaweedfs

# env -i keeps a developer's .env/shell secrets out of the demo server.
env -i PATH="$PATH" HOME="$HOME" APP_ENV=development PORT="$APP_PORT" BIND_ADDR=127.0.0.1 \
  PUBLIC_URL="http://127.0.0.1:$APP_PORT" JWT_SECRET="$(openssl rand -hex 32)" \
  ADMIN_USERNAME=maren ADMIN_INITIAL_PASSWORD="$PASSWORD" \
  DATABASE_URL="postgres://mnema:mnema@127.0.0.1:$PG_PORT/mnema_e2e?sslmode=disable" \
  S3_ENDPOINT="http://127.0.0.1:$S3_PORT" S3_BUCKET=mnema-shots S3_ACCESS_KEY=shotskey1 S3_SECRET_KEY=shotssecret12 S3_FORCE_PATH_STYLE=true \
  WEBHOOK_ALLOW_PRIVATE_TARGETS=127.0.0.0/8 LINK_PREVIEWS_ENABLED=false UPDATE_CHECK_ENABLED=false \
  WEBRTC_UDP_PORT_MIN="$UDP_MIN" WEBRTC_UDP_PORT_MAX=$((UDP_MIN + 50)) WEBRTC_NAT_1TO1_IP=127.0.0.1 \
  "$BIN" >"$LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:$APP_PORT/api/health" >/dev/null 2>&1 && break; sleep 1; done

export SHOTS_BASE_URL="http://127.0.0.1:$APP_PORT" SHOTS_ADMIN_PASSWORD="$PASSWORD"
node scripts/screenshots/seed.mjs
# shellcheck disable=SC2086
node scripts/screenshots/capture.mjs ${SHOTS_ONLY:-}
