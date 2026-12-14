#!/usr/bin/env bash
# Idle footprint of the bench app: restart the container, wait WARM s, then sample
# /api/metrics every 5 s for DUR s with nobody connected. Usage: idle.sh OUTDIR RUNS
set -u
out=${1:?}; runs=${2:-3}; WARM=${WARM:-60}; DUR=${DUR:-300}
cd /mnt/cache/appdata/mnema-bench || exit 2
TOK=$(grep ^METRICS_TOKEN= .env | cut -d= -f2-)
URL=http://<lan-ip>:18080
mkdir -p "$out"
for r in $(seq 1 "$runs"); do
  docker restart mnema-bench-app >/dev/null
  until curl -fs $URL/api/health >/dev/null; do sleep 1; done
  echo "run $r: up $(date -u +%T), warm $WARM s"; sleep "$WARM"
  f="$out/idle-run$r.tsv"; echo -e "utc\trss_bytes\theap_inuse_bytes\tcpu_seconds\tgoroutines\tcgroup_bytes" > "$f"
  end=$(( $(date +%s) + DUR ))
  while [ "$(date +%s)" -lt "$end" ]; do
    m=$(curl -fs -H "Authorization: Bearer $TOK" $URL/api/metrics)
    g() { echo "$m" | awk -v k="$1" '$1==k {print $2; exit}'; }
    cg=$(docker exec mnema-bench-app cat /sys/fs/cgroup/memory.current 2>/dev/null)
    echo -e "$(date -u +%FT%TZ)\t$(g process_resident_memory_bytes)\t$(g go_memstats_heap_inuse_bytes)\t$(g process_cpu_seconds_total)\t$(g go_goroutines)\t$cg" >> "$f"
    sleep 5
  done
done
