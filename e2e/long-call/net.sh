#!/usr/bin/env bash
# A network of its own for each of eight members (m1 to m8, 10.77.0.11 to .18), joined by a bridge to this machine (10.77.0.1).
# Only on a throwaway build machine: it changes the machine's network.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "only for GitHub's build machines" >&2; exit 64; }
sudo ip link add br-call type bridge stp_state 0 forward_delay 0
sudo ip addr add 10.77.0.1/24 dev br-call
sudo ip link set br-call up
for i in 1 2 3 4 5 6 7 8; do
  sudo ip netns add "m$i"
  sudo ip link add "h-m$i" type veth peer name eth0 netns "m$i"
  sudo ip link set "h-m$i" master br-call up
  sudo ip -n "m$i" link set lo up
  sudo ip -n "m$i" addr add "10.77.0.1$i/24" dev eth0
  sudo ip -n "m$i" link set eth0 up
  sudo ip -n "m$i" route add default via 10.77.0.1
done
# Members reach the server and nothing else.
sudo iptables -t raw -A PREROUTING -s 10.77.0.0/24 ! -d 10.77.0.1 -j DROP
echo "10.77.0.1 talk.test" | sudo tee -a /etc/hosts >/dev/null
