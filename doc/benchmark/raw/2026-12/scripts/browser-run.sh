#!/usr/bin/env bash
# Real Chromium members from a laptop against the bench instance on the NAS (loadtest/run.sh, remote mode).
# Seeds loadtest-NNNN users and a voice Talk "Loadtest" over ssh, mints their tokens locally, runs the
# scenario with a side sampler of the server's CPU and memory (/api/metrics every 5 s), cleans up.
# Never run it against an instance with members. Usage: browser-run.sh OUTDIR BROWSERS PION HOLD_S
# env: HOST (ssh name of the NAS), LAN (its LAN address), REPO (the talk checkout)
set -eu
OUT=${1:?}; BROWSERS=${2:?}; PION=${3:?}; HOLD_S=${4:-120}
HOST=${HOST:?}; LAN=${LAN:?}; REPO=${REPO:?}
D=/mnt/cache/appdata/mnema-bench
N=$((1 + BROWSERS + PION))
env_of() { ssh "$HOST" "grep ^$1= $D/.env | cut -d= -f2-"; }
JWT_SECRET=$(env_of JWT_SECRET); METRICS_TOKEN=$(env_of METRICS_TOKEN)
PGU=$(env_of POSTGRES_USER); PGD=$(env_of POSTGRES_DB); : "${PGU:=mnema}"; : "${PGD:=mnema_talk}"
psql_db() { ssh "$HOST" "docker exec -i mnema-bench-postgres psql -U $PGU -d $PGD -v ON_ERROR_STOP=1 -X -At -F," ; }
mkdir -p "$OUT"; TOK=$(mktemp); trap 'rm -f "$TOK"; cleanup' EXIT
cleanup() {
  [ -n "${SAMPLER:-}" ] && kill "$SAMPLER" 2>/dev/null || true
  psql_db >/dev/null <<SQL || true
begin;
delete from audit_log where actor_id in (select id from users where username like 'loadtest-%') or channel_id in (select id from channels where name in ('Loadtest','Loadtest Chat'));
delete from outgoing_queue where channel_id in (select id from channels where name in ('Loadtest','Loadtest Chat'));
delete from channels where name in ('Loadtest','Loadtest Chat');
delete from users where username like 'loadtest-%';
commit;
SQL
}
psql_db >/dev/null <<SQL
-- created a year ago, so that the web app does not open its first-run welcome dialog over the Talk
insert into users (username, display_name, password_hash, rules_accepted_version, created_at)
select format('loadtest-%s', lpad(i::text, 4, '0')), format('Load %s', lpad(i::text, 4, '0')), '!loadtest-no-login',
       coalesce((select case when rules_text <> '' then rules_version else 0 end from instance_settings limit 1), 0), now() - interval '365 days'
from generate_series(0, $N - 1) i;
SQL
CH=$(echo "insert into channels (category_id, name, type, sort_order) select id, 'Loadtest', 'voice', 99 from categories order by sort_order, id limit 1 returning id" | psql_db | head -n1)
echo "select id, token_version from users where username like 'loadtest-%' order by username" | psql_db \
  | JWT_SECRET="$JWT_SECRET" OUT="$TOK" "$REPO/bin/mac/loadtest-mint" >/dev/null
# side sampler: server CPU seconds and resident memory
( echo -e "utc\tcpu_seconds\trss_bytes\tgoroutines" > "$OUT/server-samples.tsv"
  while :; do
    m=$(curl -fs -H "Authorization: Bearer $METRICS_TOKEN" "http://$LAN:18080/api/metrics" || true)
    g() { echo "$m" | awk -v k="$1" '$1==k {print $2; exit}'; }
    echo -e "$(date -u +%FT%TZ)\t$(g process_cpu_seconds_total)\t$(g process_resident_memory_bytes)\t$(g go_goroutines)" >> "$OUT/server-samples.tsv"
    sleep 5
  done ) & SAMPLER=$!
# The browsers reach the server as http://localhost:18080 (a TCP forwarder in the container; the app has
# CORS_ALLOWED_ORIGINS=http://localhost:18080 for it), because the media keys need a secure context.
# Real Chromium needs the local network too, and macOS blocks unsigned command-line programs from it: the scenario
# runs in a Linux container of OrbStack (the Playwright image; a copy of the repository without its Go toolchain: a shim
# stands in for `go build` and hands out the prebuilt Linux viewer).
ORB=${ORB:?}
env -u DOCKER_HOST docker run --rm --network host --shm-size=2g -v /private/tmp:/private/tmp -v /private/var/folders:/var/folders -v "$ORB":/work -w /work \
  -e PATH=/work/shim:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  -e BASE_URL="http://localhost:18080" -e TOKENS="$TOK" -e CHANNEL_ID="$CH" -e PROFILE=full -e BROWSERS="$BROWSERS" -e PION="$PION" \
  -e HOLD_S="$HOLD_S" -e RESULT_DIR="$OUT" \
  mcr.microsoft.com/playwright:v1.65.2-noble bash -c 'node /work/shim/proxy.mjs 18080 '"$LAN"' & sleep 1; loadtest/run.sh' < /dev/null 2>&1 | tee "$OUT/run.log"
