#!/usr/bin/env bash
# Validate before mutation. --verify uses an isolated disposable PostgreSQL
# container; it verifies SQL import and archive integrity, not application UX.
set -euo pipefail
# shellcheck source=scripts/backup-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/backup-common.sh"
# shellcheck source=scripts/backup-online.sh
source "$(dirname "${BASH_SOURCE[0]}")/backup-online.sh"
# An encrypted backup (<timestamp>.tar.age) is unpacked next to itself with
# BACKUP_AGE_IDENTITY=<age identity file>; the plain copy is removed at exit.
src=${1:?usage: restore.sh <folder|file.tar.age> [--yes|--verify] [--allow-legacy]}
shift
mode='' legacy=0
for arg in "$@"; do
  case "$arg" in
    --yes|--verify) [ -z "$mode" ] || backup_fail 'choose one restore mode'; mode=$arg ;;
    --allow-legacy) legacy=1 ;;
    *) backup_fail "unknown option: $arg" ;;
  esac
done
trap backup_discard_plain EXIT
if [ -f "$src" ]; then
  backup_decrypt "$src"
  src=$backup_src
fi
src=$(cd "$src" && pwd)
backup_validate "$src" "$legacy"
if [ "$mode" = --verify ]; then
  check_container='' media_container=''
  # shellcheck disable=SC2329 # Invoked by the EXIT trap.
  cleanup_verify() {
    status=$?
    trap - EXIT INT TERM
    if [ -n "$check_container" ]; then docker rm -f -v "$check_container" >/dev/null || status=1; fi
    if [ -n "$media_container" ]; then docker rm -f -v "$media_container" >/dev/null || status=1; fi
    backup_discard_plain
    exit "$status"
  }
  trap cleanup_verify EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # No published ports, network or live volumes. Trust auth is confined to
  # this throwaway container's Unix socket; all access uses docker exec.
  check_container=$(docker run --rm -d --network none --mount type=volume,dst=/var/lib/postgresql -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=mnema_verify postgres:18-alpine@sha256:898c60cb390d1085bc97bdd6a1ae968757421df394b071848b52b1c09c89d6a5)
  ready=false
  for _ in $(seq 1 60); do
    if docker exec "$check_container" sh -c '[ "$(cat /proc/1/comm)" = postgres ] && pg_isready -U postgres -d mnema_verify' </dev/null >/dev/null 2>&1; then ready=true; break; fi
    sleep 1
  done
  [ "$ready" = true ] || backup_fail 'isolated verification database did not become ready'
  gunzip -c "$src/postgres.sql.gz" | docker exec -i "$check_container" psql -U postgres -d mnema_verify -v ON_ERROR_STOP=1 -q >/dev/null
  docker exec "$check_container" psql -U postgres -d mnema_verify -At -v ON_ERROR_STOP=1 -c "SELECT 'users ' || count(*) FROM users UNION ALL SELECT 'channels ' || count(*) FROM channels UNION ALL SELECT 'messages ' || count(*) FROM messages UNION ALL SELECT 'media ' || count(*) FROM media UNION ALL SELECT 'migrations ' || count(*) FROM schema_migrations" </dev/null
  if [ -f "$src/media-keys.txt" ]; then online_verify_media "$src"; fi
  echo 'structural verification passed; test login, object retrieval and device recovery on a separate restored deployment'
  exit 0
fi
if [ "$mode" != --yes ]; then
  read -r -p 'Replace live database and media? Type restore: ' answer
  [ "$answer" = restore ] || backup_fail 'aborted'
fi
# The live database is about to be dropped. Keep a copy first: when the import
# below fails halfway (full disk, a dropped SSH session, a dump that only
# fails on this server), the restore point is the only other copy and the data
# written since it was made would be gone. A failing copy stops before anything
# is changed, and so does an unusable place for it (checked before any service stops).
safety_dir=${BACKUP_DIR:-$HOME/mnema-talk-backups}
backup_refuse_in_repo "$safety_dir" BACKUP_DIR
safety="$safety_dir/pre-restore-$(date -u +%Y%m%d-%H%M%S).sql.gz"
# Backups are encrypted when a recipient is set; this copy is made the same way.
# Without one it is still made (an emergency restore is not blocked): plain, in a
# directory only the owner can enter, files readable only by the owner.
recipient=${BACKUP_AGE_RECIPIENT:-}
[[ "$recipient" =~ [^[:space:]] ]] || recipient=''
age_args=()
if [ -n "$recipient" ]; then
  backup_recipients_ok "$recipient"
  for key in $recipient; do age_args+=(-r "$key"); done
  safety=$safety.age
fi
(umask 077 && mkdir -p "$safety_dir") || backup_fail "cannot create $safety_dir for the pre-restore copy"
save_live() {
  docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner' </dev/null | gzip |
    if [ -n "$recipient" ]; then age "${age_args[@]}" -o "$safety"; else cat > "$safety"; fi
}
maintenance_lock
app_resume=false seaweed_resume=false mutated=false
cleanup_restore() {
  status=$?
  trap - EXIT INT TERM
  storage_ready=true
  if [ "$mutated" = false ] || [ "$status" = 0 ]; then
    if [ "$seaweed_resume" = true ]; then
      if ! service_start seaweedfs; then
        status=1 storage_ready=false
        echo 'seaweedfs did not resume; app remains stopped' >&2
      fi
    fi
    if [ "$app_resume" = true ] && [ "$storage_ready" = true ]; then service_start app || status=1; fi
  else
    echo 'restore failed after mutation: services remain stopped; resolve or restore a complete backup before starting' >&2
  fi
  rmdir .mnema-maintenance.lock
  backup_discard_plain
  exit "$status"
}
trap cleanup_restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
app=$(service_id app)
seaweed=$(service_id seaweedfs)
postgres=$(service_id postgres)
[ "$(service_running "$postgres")" = true ] || backup_fail 'postgres must already be running'
app_resume=$(service_running "$app")
seaweed_resume=$(service_running "$seaweed")
if [ "$app_resume" = true ]; then docker compose stop -t 60 app >/dev/null; fi
if [ "$seaweed_resume" = true ]; then docker compose stop -t 60 seaweedfs >/dev/null; fi
[ "$(service_running "$app")" = false ] && [ "$(service_running "$seaweed")" = false ] || backup_fail 'writers did not stop'
if ! (umask 077 && save_live); then
  rm -f -- "$safety"
  backup_fail 'could not save the live database before replacing it; nothing was changed'
fi
if [ -n "$recipient" ]; then
  echo "live database saved, encrypted, to $safety (kept; delete it once the restored data is checked)"
else
  echo "WARNING: live database saved to $safety, NOT ENCRYPTED (no BACKUP_AGE_RECIPIENT); it holds all data of the community. Keep the folder private and delete the file as soon as the restored data is checked." >&2
fi
mutated=true
docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" --if-exists --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"' </dev/null
gunzip -c "$src/postgres.sql.gz" | docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -q' >/dev/null
docker run --rm --network none --volumes-from "$seaweed" -v "$src":/in:ro alpine:3.24.4@sha256:93b41ef40b1677fce8fcc64ff4af09daddfacf5040afde618bc46c1e2d1cc7d4 sh -c 'find /data -mindepth 1 -delete && tar xzf /in/seaweedfs.tar.gz -C /data'
# Plain pre-restore copies hold the whole database and nothing removes them on
# its own. Only when asked (PRUNE_PRE_RESTORE_DAYS=<days>), and only the plain
# ones older than that (encrypted copies and the one just made stay).
prune_days=${PRUNE_PRE_RESTORE_DAYS:-}
if [ -n "$prune_days" ]; then
  if [[ "$prune_days" =~ ^[0-9]+$ ]]; then
    find "$safety_dir" -mindepth 1 -maxdepth 1 -type f -name 'pre-restore-*.sql.gz' ! -path "$safety" -mtime +"$prune_days" -exec rm -f -- {} +
  else
    echo 'PRUNE_PRE_RESTORE_DAYS must be a nonnegative integer; nothing was pruned' >&2
  fi
fi
echo 'data restore complete; current .env and compose configuration were preserved. Review backed-up env/compose.yaml manually before changing secrets, endpoints or service definitions.'
