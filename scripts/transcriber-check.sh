#!/usr/bin/env bash
# Checks a transcriber image (text for voice messages) with the real model and
# exactly the limits of docker-compose.transcribe.yml: words, silence, a tone,
# five minutes without a pause, hostile files, a wrong token, two jobs at once,
# a caller that hangs up, too little memory, and that nothing said is logged.
# Nothing is played, nothing is published except on 127.0.0.1.
# Usage: scripts/transcriber-check.sh [image]   (default mnema-talk-transcriber:local)
#   TRANSCRIBER_RECORDINGS=<folder>  recordings to use instead of the two short
#                                    ones of the model's authors, see
#                                    internal/transcribe/image_test.go
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE="${1:-mnema-talk-transcriber:local}"
PROJECT="mnema-transcriber-check-$(openssl rand -hex 4)"
FORWARDER="alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e"
WORK="$(mktemp -d)"
export COMPOSE_PROFILES=transcribe TRANSCRIBE_IMAGE="$IMAGE" COMPOSE_FILE=
TRANSCRIBE_TOKEN="$(openssl rand -hex 32)"
export TRANSCRIBE_TOKEN
# The base file wants these; none of its services is started.
export POSTGRES_PASSWORD=unused S3_SECRET_KEY=unused-here JWT_SECRET=unused

compose() { # <normal|small> <arguments...>
  local which="$1"; shift
  docker compose -p "$PROJECT-$which" --env-file /dev/null \
    -f docker-compose.yml -f docker-compose.transcribe.yml -f "$WORK/$which.yml" "$@"
}

cleanup() {
  for which in normal small; do
    docker rm -f "$PROJECT-$which-forward" >/dev/null 2>&1 || true
    [ ! -f "$WORK/$which.yml" ] || compose "$which" down --timeout 5 >/dev/null 2>&1 || true
  done
  docker network rm "$PROJECT-outside" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# Starts one and leaves its address in $url (no subshell: a failure must end the script).
start() { # <normal|small> <memory limit, empty for the one in the file>
  local which="$1" name="$PROJECT-$1" port
  cat >"$WORK/$which.yml" <<EOF
services:
  transcriber:
    container_name: $name
${2:+    mem_limit: $2
    memswap_limit: $2}
networks:
  mnema-transcribe:
    name: $name
EOF
  compose "$which" up -d --no-build --pull never --wait --wait-timeout 60 transcriber
  # The container has no way out and no way in but its own network. A forwarder
  # beside it stands where the app would.
  docker run -d --name "$name-forward" --network "$PROJECT-outside" -p 127.0.0.1::8080 \
    "$FORWARDER" nc -lk -p 8080 -e nc transcriber 8080 >/dev/null
  docker network connect "$name" "$name-forward"
  port="$(docker port "$name-forward" 8080/tcp | head -1)"
  url="http://$port"
}

if [ -z "${TRANSCRIBER_RECORDINGS:-}" ]; then
  TRANSCRIBER_RECORDINGS="$WORK/recordings"
  mkdir "$TRANSCRIBER_RECORDINGS"
  from=https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/1b9656b62082e659d631466eedad15e7fa75b2e0/test_wavs
  for language in de en; do
    scripts/retry.sh -- curl -fsSL --max-time 60 -o "$TRANSCRIBER_RECORDINGS/$language.wav" "$from/$language.wav"
  done
  if command -v sha256sum >/dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
  (cd "$TRANSCRIBER_RECORDINGS" && "${sum[@]}" -c - >&2) <<'EOF'
36d3c4845b9808a1656a2a2e92d884590e2db94389e6fe559643291ae0cd3710  de.wav
148b936b43ce7c546a866e64da059f0458aee2d65e617f16e9d94f06e8d99ed6  en.wav
EOF
  # What is said in them.
  echo 'Alles hat ein Ende, nur die Wurst hat zwei.' >"$TRANSCRIBER_RECORDINGS/de.txt"
  echo 'Ask not what your country can do for you, ask what you can do for your country.' >"$TRANSCRIBER_RECORDINGS/en.txt"
fi

docker network create "$PROJECT-outside" >/dev/null
start normal ''
TRANSCRIBER_URL="$url"
start small 1g
TRANSCRIBER_SMALL_URL="$url"

if docker run --rm --network "container:$PROJECT-normal" "$FORWARDER" wget -q -T 3 -O /dev/null http://1.1.1.1 2>/dev/null; then
  echo "the transcriber can reach the internet" >&2
  exit 1
fi

export TRANSCRIBER_URL TRANSCRIBER_SMALL_URL TRANSCRIBER_RECORDINGS
export TRANSCRIBER_TOKEN="$TRANSCRIBE_TOKEN" TRANSCRIBER_CONTAINER="$PROJECT-normal"
go test -tags=transcriberimage -count=1 -timeout=30m -v -run "${TRANSCRIBER_RUN:-^TestImage\$}" ./internal/transcribe
