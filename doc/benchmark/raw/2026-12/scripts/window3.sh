#!/usr/bin/env bash
# One measurement window on the bench host. Usage: window.sh NAME "STEPS"   STEPS: env idle micro pass
# Results go to /mnt/cache/appdata/mnema-bench/results/NAME/
set -u
name=${1:?}; steps=${2:?}
B=/mnt/cache/appdata/mnema-bench; R=$B/results/$name; mkdir -p "$R"; cd $B
$B/sampler.sh "$R/host-state.tsv" & SPID=$!
trap 'kill $SPID 2>/dev/null' EXIT
for s in $steps; do
  echo "$(date -u +%FT%TZ) step $s start" >> "$R/window.log"
  case $s in
    env) {
      echo "== uname"; uname -a; echo "== os"; cat /etc/unraid-version; echo "== docker"; docker version --format '{{.Server.Version}}'; docker info --format 'storage={{.Driver}} cgroup={{.CgroupVersion}} root={{.DockerRootDir}}'
      echo "== cpu"; lscpu | grep -E "Model name|Thread|Core|Socket|max MHz|min MHz|L2|L3|Flags" | cut -c1-120
      echo "== governor/turbo"; cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor /sys/devices/system/cpu/intel_pstate/status /sys/devices/system/cpu/intel_pstate/no_turbo
      echo "== mem"; free -m; echo "== sensors"; sensors 2>&1 | head -12
      echo "== disks"; df -hT /mnt/cache | tail -1; mount | grep " /mnt/cache " | cut -c1-120
      echo "== nic"; cat /sys/class/net/eth0/speed 2>&1; ip -br addr | head -5
      echo "== images"; docker inspect mnema-bench-app mnema-bench-postgres mnema-bench-seaweedfs --format '{{.Name}} {{.Config.Image}}'
      echo "== running containers (names, images, status)"; docker ps --format '{{.Names}}\t{{.Image}}\t{{.Status}}'
      echo "== container idle load (3 samples)"; for i in 1 2 3; do docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'; echo --; done
    } > "$R/environment.txt" 2>&1 ;;
    idle) OUT=$R WARM=60 DUR=300 $B/idle.sh "$R/idle" 3 > "$R/idle.log" 2>&1 ;;
    micro) $B/microbench.sh "$R/fastudp-bench.txt" > /dev/null 2>&1 ;;
    prof)
      # one mixed run with the server's pprof listener on (restarts the app with PPROF_ADDR, then restores it)
      cd $B && echo 'PPROF_ADDR=127.0.0.1:6060' >> .env && docker compose up -d app >/dev/null 2>&1
      until curl -fs http://<lan-ip>:18080/api/health >/dev/null; do sleep 1; done; sleep 20
      cd $B/lt2/mnema-loadtest-linux-amd64 && PPROF=1 TRANSIT_STAMP=1 APP_CONTAINER=mnema-bench-app DB_CONTAINER=mnema-bench-postgres BASE_URL=http://<lan-ip>:18080 RESULT_DIR=$R/profrun SCENARIOS="mixed" ./host-run.sh > "$R/profrun.log" 2>&1
      cd $B && sed -i '/^PPROF_ADDR=/d' .env && docker compose up -d app >/dev/null 2>&1
      until curl -fs http://<lan-ip>:18080/api/health >/dev/null; do sleep 1; done ;;
    pass) # a clean start, so that the peak resident memory of a scenario is not the leftover of an earlier run
      docker restart mnema-bench-app >/dev/null; until curl -fs http://<lan-ip>:18080/api/health >/dev/null; do sleep 1; done; sleep 60
      cd $B/lt2/mnema-loadtest-linux-amd64 && TRANSIT_STAMP=1 APP_CONTAINER=mnema-bench-app DB_CONTAINER=mnema-bench-postgres BASE_URL=http://<lan-ip>:18080 RESULT_DIR=$R/hostrun SCENARIOS="chat100 chat300 chat1000 voice relay mixed" ./host-run.sh > "$R/hostrun.log" 2>&1; cd $B ;;
  esac
  echo "$(date -u +%FT%TZ) step $s done" >> "$R/window.log"
done
echo "$(date -u +%FT%TZ) WINDOW DONE" >> "$R/window.log"
