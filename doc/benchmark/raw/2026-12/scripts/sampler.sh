#!/usr/bin/env bash
# Background sampler of the host's state: CPU package temperature, mean core frequency,
# load average, every 10 s. Usage: sampler.sh OUTFILE   (kill it to stop)
out=${1:?}
echo -e "utc\ttemp_c\tmean_mhz\tload1\tgovernor" > "$out"
while :; do
  t=$(awk '{printf "%.1f",$1/1000}' /sys/class/hwmon/hwmon*/temp1_input 2>/dev/null | head -c 6)
  t=$(for f in /sys/class/hwmon/hwmon*/; do [ "$(cat $f/name 2>/dev/null)" = coretemp ] && awk '{printf "%.1f",$1/1000}' $f/temp1_input; done)
  mhz=$(cat /sys/devices/system/cpu/cpu[0-3]/cpufreq/scaling_cur_freq | awk '{s+=$1} END {printf "%d", s/NR/1000}')
  echo -e "$(date -u +%FT%TZ)\t$t\t$mhz\t$(cut -d' ' -f1 /proc/loadavg)\t$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor)" >> "$out"
  sleep 10
done
