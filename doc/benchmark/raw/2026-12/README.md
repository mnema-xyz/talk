# Raw output of the December 2026 benchmark (server 3.3.20)

This directory is the unedited output of the runs that [doc/benchmark.md](../../../benchmark.md#measured-on-3320-december-2026)
reports, so that every figure there can be recomputed. Two things were changed after the fact: the host's name and
the addresses of the two machines on the local network are replaced by `bench-host`, `<lan-ip>` and `<laptop-ip>`,
and `environment.txt` lists the other containers of the host as a count and their combined idle load instead of by name.
Nothing else was edited. The summary is made from these files by
[`scripts/benchmark/summarize.mjs`](../../../../scripts/benchmark/summarize.mjs), the charts by
[`scripts/benchmark/charts.mjs`](../../../../scripts/benchmark/charts.mjs) and the tables of the page by
[`scripts/benchmark/tables.mjs`](../../../../scripts/benchmark/tables.mjs); the summary is
[`../../data/2026-12/summary.json`](../../data/2026-12/summary.json) and the charts are in
[`doc/images/benchmark/2026-12/`](../../../images/benchmark/2026-12/).

## What was run, and where

- **Server:** the published image `ghcr.io/mnema-xyz/mnema-talk@sha256:74e7335a763c91f61cb12653470f600f3e78accb388fcfa4cc74a2e64f35a1a7`
  (3.3.20), in a throwaway stack of its own (application, PostgreSQL 18 and SeaweedFS from the compose file the image's
  own `setup` wrote), with its own database, bucket and volumes, on ports away from every other service. Nobody else used it.
- **Host:** an Intel N100 NAS (4 cores, 16 GB, Unraid 7.3.4, Linux 6.18, Docker 29.8.2); see `w1/environment.txt`.
  The other services of the host kept running (a DNS filter, a password manager, a reverse proxy and a few more, idle:
  see `environment.txt`). The production community that normally runs on the host was stopped for the windows below, so
  that nothing else competed for the four cores; it was started again afterwards.
- **Load generator:** the repository's own tools ([`loadtest/`](../../../../loadtest/README.md)), built with `make load-test-host` from commit
  `554041485c7c` (the 3.3.20 release plus two dependency bumps) for window `w1`; `w2-no-restart`, `w3`, `w4` and `small` used the same tools plus the
  packet-delay mark of `loadtest/viewer/transit.go` (`TRANSIT_STAMP=1`, added by the change that holds this record), which only writes a few bytes of
  time stamp into the synthetic video packets and adds one histogram update per received video packet.

## Directories

| Directory | What it holds |
|---|---|
| `w1/` | `environment.txt`; `idle/` (three idle runs); `fastudp-bench.txt` (the send benchmark); `hostrun/` and `hostrun.log` (all six scenarios, `host-run.sh`); `host-state.tsv` (package temperature, mean core frequency and load every 10 s) |
| `w2-no-restart/` | the same without `idle/`; this window started without restarting the application after `w1`, so its memory figures are not comparable and only its packet delay (and the send benchmark) enter the summary |
| `w3/` | `fastudp-bench.txt`, `hostrun/` and `host-state.tsv` as above, plus `profrun/` (one more mixed run with the server's pprof listener on: CPU profile, allocs and heap, read with `go tool pprof`) |
| `w4/` | `hostrun/` and `host-state.tsv` (a clean start, then all six scenarios) |
| `small/` | `run1/` to `run3/`: one screen of 640x360 at 20 fps (320 kbit/s) to 99 members, `SCREEN_KBPS=320 SCREEN_FPS=20 voice:100:0:0:1` |
| `lan/` | the scenarios with the generator on a laptop over Wi-Fi 6E (`l1/`: direct screen, mixed Talk, and the relay run that could not work in `relay-not-working/`; `l1c/`: chat with 1,000 sessions); `laptop.txt` describes the laptop and the link |
| `browsers/` | real Chromium members from the laptop (`loadtest/run.sh`, remote mode, `PROFILE=full`): `b1` 16 browsers + 84 lightweight viewers, `b2` 25 browsers, `b3` 49 browsers (failed on the generator's side); each with the run's log, the loadtest's own summary and a side sampler of the server (`server-samples.tsv`, `hold-window.tsv` gives the hold phase) |
| `setup-timing.tsv` | the fresh-install timings (run 0 was done by hand at the start and had to pull an image; runs 1 to 5 are scripted) |
| `live-before-stats.txt` | ten `docker stats` samples of the production community's application container, taken before it was stopped (one observation, not part of the series) |
| `scripts/` | the scripts that ran on the host or the laptop, as they were run (addresses and the host's name replaced) |

Per scenario `hostrun/` holds `<scenario>.json` (the result), `<scenario>.log` (the console output), and
`<scenario>.docker-stats.tsv` (`docker stats` samples of the application and database containers), plus
`summary.json`, `fingerprint.before` and `fingerprint.after` (a count and an md5 of every row of every table, equal
before and after: the run left no trace in the database).

## The commands

On the host (the bench stack in its own directory, `.env` from the setup assistant with ports moved, the host's LAN
address announced for media and `UPDATE_CHECK_ENABLED`, `CLOCK_CHECK_ENABLED`, `PUSH_ENABLED` and
`LINK_PREVIEWS_ENABLED` set to false so that the idle figures contain no outgoing requests):

```sh
# window.sh: sampler.sh in the background, then the steps named in its arguments
./window.sh w1 "env idle micro pass"          # w2, w3: "micro pass" (w3 also "prof")
#   idle:  idle.sh   restart the app, wait 60 s, sample /api/metrics every 5 s for 300 s, three times
#   micro: go test -c ./internal/fastudp (GOOS=linux GOARCH=amd64), run with
#          -test.bench ParallelSend -test.benchtime 3s -test.count 10 -test.cpu 1,2,4
#   pass:  loadtest/host-run.sh with SCENARIOS="chat100 chat300 chat1000 voice relay mixed"
#          (APP_CONTAINER, DB_CONTAINER and BASE_URL pointing at the bench stack; 30 s between scenarios)
```

From the laptop (`lan/`): the same `host-run.sh`, with `DOCKER_HOST=ssh://<host>` so that the script's `docker` calls
reach the NAS, and `BIN_DIR` holding wrappers that run the linux/arm64 builds of the generator in a container of OrbStack (macOS does not let
unsigned command-line programs use the local network). Real browsers (`browsers/`): `browser-run.sh` seeds
users and a Talk over ssh, mints their tokens and calls `loadtest/run.sh` in remote mode with `PROFILE=full`,
`BROWSERS`, `PION` and `HOLD_S=120` inside a Playwright container of OrbStack.

Server CPU is `process_cpu_seconds_total` of the application over the hold phase, memory the peak resident set of the
application process (`process_resident_memory_bytes`), as in the earlier series. The database and SeaweedFS are not
included (about 0.1 core and 150 MB each in the busiest scenarios; `*.docker-stats.tsv`).
