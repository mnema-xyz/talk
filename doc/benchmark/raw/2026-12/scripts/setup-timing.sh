#!/usr/bin/env bash
# Times the quick start (doc/quick-start.md, "Try it on one computer first") on the bench host, phase by phase:
#   setup   docker run ... setup --local --non-interactive      (the assistant writes .env and the compose file)
#   pull    docker compose pull                                   ("cold" when the images are not on the host)
#   up      docker compose up -d --wait                           (until all three containers are healthy)
#   login   first POST /api/auth/login as the Owner with the generated password
# Between setup and pull the script moves the three container names and the ports (untimed), because this host already runs other
# instances (stopped containers with the default names, the default ports in use); a machine of its own needs neither edit.
# Usage: setup-timing.sh IMAGE RUNS OUTFILE      (IMAGE: the app image, pinned by digest)
set -u
IMG=${1:?}; RUNS=${2:-5}; OUT=${3:?}
DIR=/mnt/cache/appdata/mnema-bench-setup
ms() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }
printf 'run\tphase\tms\tnote\n' > "$OUT"
for r in $(seq 1 "$RUNS"); do
  rm -rf "$DIR"; mkdir -p "$DIR"; cd "$DIR" || exit 2
  s=$(date +%s%N)
  docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/out" "$IMG" setup --local --non-interactive --admin-username admin --language en --image "$IMG" >/dev/null 2>&1
  printf '%s\tsetup\t%s\t\n' "$r" "$(ms $s)" >> "$OUT"
  sed -i -e 's/container_name: mnema-talk$/container_name: mnema-setuptest-app/' -e 's/container_name: mnema-postgres$/container_name: mnema-setuptest-postgres/' -e 's/container_name: mnema-seaweedfs$/container_name: mnema-setuptest-seaweedfs/' docker-compose.yml
  sed -i -e 's|^PUBLIC_URL=.*|PUBLIC_URL=http://localhost:18081|' .env
  printf 'PORT=18081\nWEBRTC_UDP_PORT_MIN=52100\nWEBRTC_UDP_PORT_MAX=52150\nWEBRTC_BUILTIN_TURN_PORT=13480\n' >> .env
  s=$(date +%s%N); docker compose pull -q >/dev/null 2>&1; printf '%s\tpull\t%s\t%s\n' "$r" "$(ms $s)" "$([ "$r" = 1 ] && echo "cold: the database and object-store images were not on the host" || echo "images on the host")" >> "$OUT"
  s=$(date +%s%N); docker compose up -d --wait >/dev/null 2>&1; rc=$?; printf '%s\tup\t%s\trc=%s\n' "$r" "$(ms $s)" "$rc" >> "$OUT"
  PW=$(grep ^ADMIN_INITIAL_PASSWORD= .env | cut -d= -f2-)
  s=$(date +%s%N)
  code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'Origin: http://localhost:18081' -d "{\"username\":\"admin\",\"password\":\"$PW\"}" http://127.0.0.1:18081/api/auth/login)
  printf '%s\tlogin\t%s\thttp=%s\n' "$r" "$(ms $s)" "$code" >> "$OUT"
  docker compose down -v >/dev/null 2>&1
  cd /; rm -rf "$DIR"
done
cat "$OUT"
