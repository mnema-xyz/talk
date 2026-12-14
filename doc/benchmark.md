# Benchmark

This page holds the capacity measurements of Mnema Talk on a small home server.
It answers one question: how much of a low-power machine do chat and voice use
at a given number of members? Each series ran on a single host; the newest one
(3.3.20) is the median of three runs with its raw output kept, the older ones are
mostly single runs, so read the figures as orders of magnitude, not as a guarantee.

**Every table and section names the server version it measures.** The sections
are in order of the measurements' versions, newest first. Older measurements
stay on this page as history and are labelled as such. A number from one version
is never carried over to another without saying so.

| Version measured | Section | Status |
|---|---|---|
| 3.3.20 | [Measured on 3.3.20 (December 2026)](#measured-on-3320-december-2026) | Latest measurement: three runs, raw output kept |
| 3.3.9 (the same build with and without the change) | [The mixed Talk holds: the socket's write lock](#the-mixed-talk-holds-the-sockets-write-lock) | Measurement of the change |
| 3.3.3 and 2.2.0; the chat lock fix (released in 3.3.5) | [Same generator, both versions](#same-generator-both-versions) | Comparison |
| 3.3.0 (and 2.2.0 for comparison) | [Repeat on 3.3.0](#repeat-on-330) | Full repeat of the six scenarios |
| 2.6.0 | [Opus DTX (2.6.0)](#opus-dtx-260) | Emulated talk pattern |
| 2.4.0 and 2.5.0 | [Sizing guide](#sizing-guide) | Basis of the sizing table and the Admin > Status panel |
| 2.2.0 | [Results on 2.2.0 (history)](#results-on-220-history) | History: the first run |

## Summary

- **3.3.20** (median of three runs, [raw output](benchmark/raw/2026-12/README.md)): an idle server
  uses 43 MB. 1,000 chat sessions used 0.67 cores and 112 MB, with
  95 % of the events delivered within 45 ms. One screen shared to 99 members used
  0.54 cores and 192 MB, and a video packet crossed the server in a median of
  15 ms. The mixed Talk (100 members, one screen, ten cameras, three speakers) used
  1.90 cores and 418 MB with no loss.
- **3.3.9:** the mixed Talk (100 members, one screen, ten cameras, three
  speakers) that did not hold on 3.3.0 holds with no loss at about 1.9 cores.
  Without the change, the same build lost 76.5 % of the screen's packets at
  about 1.4 cores.
- **3.3.0:** 1,000 chat sessions used 0.65 cores and 107 MB. One screen shared
  to 100 members used 0.56 cores and 181 MB directly, and 1.34 cores and 192 MB
  through the relay.
- **2.2.0 (history, first run):** 1,000 chat sessions used about two thirds of a
  core and 100 MB, and delivered every event within 190 ms. One screen shared to
  100 members used about half a core directly and 1.6 cores through the relay.
  The mixed Talk did not hold.

## Test system

| | |
|---|---|
| Server version | Named in each section; the published container image of that version |
| CPU | Intel N100, 4 cores, no hyper-threading |
| Memory | 16 GB |
| Storage | NVMe SSD (btrfs cache pool); PostgreSQL and the application data live on it |
| Operating system | Unraid 7.3.4, Linux 6.18 |
| Container runtime | Docker 29.8.2, the repository's `docker-compose.yml` (application, PostgreSQL 18, SeaweedFS) |
| Application memory limit | the default `APP_MEM_LIMIT=1g` |
| Network | loopback: the load generator ran on the same machine |
| Other load | first run (2.2.0): one real member was online during the run; the instance was otherwise idle. Later runs state their own setup. |

## Method

The tools are those of [`loadtest/`](../loadtest/README.md): static binaries run
by `loadtest/host-run.sh` on the server host. No browsers are involved. Members
are synthetic accounts that cannot sign in; they are created before and deleted
after the run, and a fingerprint of every database table before and after must
match.

**The load generator ran on the same host as the server.** Its CPU and memory
are part of what the machine spends, and it shares the four cores with the
server and the database. The tables list the server's own CPU; the generator's
CPU is given where it was significant. Numbers measured from a separate machine
would be somewhat better, and on a network they would also include the network.

CPU is the application process in cores (`process_cpu_seconds_total`), averaged
over the steady "hold" phase of each scenario; 4.0 would be the whole machine.
Memory is the peak resident set of the application process. The database ran
in its own container; its share is not included (it stayed below 0.1 core and
about 260 MB in all scenarios).

| Scenario | What it measures |
|----------|------------------|
| Chat, N sessions | N WebSocket sessions in one text channel. 10 % of the sessions write 0.2 messages per second each, with typing indicators; 5 % of the messages get a reaction and 3 % an edit. Everyone reads. Latency is measured from the start of the send request to the moment each session reads the event. Loss is the share of expected deliveries that never arrived. |
| Voice, direct | One shared screen (synthetic VP8, 1500 kbit/s, 15 fps) watched by 99 members, over direct UDP. |
| Voice, through the relay | The same screen and 3 speakers, 100 members; every member may use relayed candidates only, so all media goes through the built-in TURN relay. |
| Voice, mixed | One screen, 10 cameras (300 kbit/s, 24 fps) and 3 speakers; all 100 members watch the screen and all cameras. |

Each scenario held for two minutes after connecting. Voice media is synthetic
(valid packets sized to the bitrate, keyframes every three seconds); nothing is
captured, encoded or decoded.

## Measured on 3.3.20 (December 2026)

Measured on server 3.3.20, the published image `ghcr.io/mnema-xyz/mnema-talk@sha256:74e7335a763c…`
(the full digest is in the [raw record](benchmark/raw/2026-12/README.md)).

This series puts a number, its conditions and its raw output behind every performance
statement of this repository and of the website. It differs from the earlier series in
three ways: **every scenario ran three times** and the tables give the median with the
range (the smallest and the largest of the three runs); **the raw output is kept**
([`doc/benchmark/raw/2026-12/`](benchmark/raw/2026-12/README.md), with the exact
commands); and the charts and tables are generated from that output by scripts in
[`scripts/benchmark/`](../scripts/benchmark/), not typed. The three runs of a scenario are three
separate windows of about 35 minutes, one run of every scenario in each, on the same
stack, each starting with a freshly restarted application (`w1`, `w3`, `w4`). A further window (`w2-no-restart`) did not restart the
application first; it is kept in the record and used only for the packet-delay figures, because its memory figures carry what the window
before it left behind (see [Voice and screen share](#voice-and-screen-share)). Three runs
are enough to show how far a figure moves between runs, not to
bound it: read the range as "what we saw", not as a confidence interval.

**Conditions.**

- **Host:** the Intel N100 NAS of [Test system](#test-system), Unraid 7.3.4, Linux 6.18.58, Docker 29.8.2, the
  `performance` CPU governor. Over the windows the CPU package was at 56 °C on average and at most
  96 °C (the sensor's high mark is 105 °C) and the cores ran at 2,800 to 3,000 MHz (`host-state.tsv` in each window); the frequency never fell
  noticeably, so there is no sign of throttling. The test host was not otherwise tuned.
- **Stack:** a throwaway installation of its own (application, PostgreSQL 18, SeaweedFS), created by the image's
  own `setup` assistant, with `APP_MEM_LIMIT=1g` as installed. Update check, clock check, Web Push and link
  previews were switched off so that nothing leaves the host during a run. Media was announced on the host's address in
  the local network, as in the earlier series.
- **Other load:** the host's other services kept running, idle (seven containers, together about 0.02 of a core and
  about 0.75 GB in `docker stats`, `w1/environment.txt`). The community that normally runs on this host
  was stopped during the windows (four hours and 26 minutes, one stretch in all) so that nobody and nothing else competed for the four cores, and
  was started again afterwards.
- **Generator:** the repository's [load-test tools](../loadtest/README.md) on the same host, as in the earlier series
  (so its CPU is part of what the four cores spend; it is stated per scenario). A variant with the generator on a
  laptop is [below](#generator-on-another-machine).
- **What a figure means:** CPU is the application process in cores, averaged over the two-minute hold phase (4.0 is the whole
  host); memory is the process's peak resident memory; delivery latency is measured from the start of the send
  request to the moment each session reads the event.

### Idle

With nobody connected, three runs of five minutes each (a fresh container start, a 60 s warm-up, then a sample of the
server's own metrics every 5 s):

<!-- bench:idle -->
| Runs | Resident memory, MB | Go heap in use, MB | cgroup memory, MB | CPU, cores |
|---:|---:|---:|---:|---:|
| 3 | 43.1 (42.7 to 43.1) | 7.6 (7.5 to 7.8) | 19.2 (19.2 to 21.0) | 0.0026 (0.0025 to 0.0026) |
<!-- /bench:idle -->

![Idle memory and CPU of server 3.3.20](images/benchmark/2026-12/idle.svg)

The application process rests at about 43 MB resident (of which the Go heap in use is about
8 MB; the rest of the resident set was not itemised) and uses 0.26 % of one core. The container's own
cgroup counter reads lower (about 19 MB), which is also what `docker stats` shows. The idle figure is
for an installation with an empty database; an installation with a community's history was not measured in the series. For comparison, the production instance of the community that normally runs on this host showed
about 20 MB (`docker stats`) and 0.2 to 0.3 % of one core over ten samples taken before the windows started
(`live-before-stats.txt`). That is one observation of one running instance, not part of the series.

### Chat

N WebSocket sessions in one text channel; 10 % of them write 0.2 messages a second each with typing indicators, 5 % of
the messages get a reaction and 3 % an edit; everyone reads (the [method](#method) above).

<!-- bench:chat -->
| Sessions | Runs | Server CPU, cores | Memory, MB (peak resident) | Messages p50, ms | p95, ms | p99, ms | Loss | Generator CPU, cores |
|---|---:|---:|---:|---:|---:|---:|---|---:|
| 100 | 3 | 0.02 | 52 (50 to 52) | 12 | 18 (17 to 36) | 37 (36 to 105) | 0 % | 0.01 |
| 300 | 3 | 0.09 | 68 (67 to 69) | 13 | 18 (17 to 20) | 22 (22 to 71) | 0 % | 0.02 |
| 1,000 | 3 | 0.67 (0.67 to 0.68) | 112 (112 to 114) | 21 (21 to 22) | 45 (40 to 93) | 65 (52 to 147) | 0 % | 0.13 |
<!-- /bench:chat -->

![Chat: CPU and memory by number of sessions](images/benchmark/2026-12/chat-resources.svg)

![Chat: delivery latency by number of sessions](images/benchmark/2026-12/chat-latency.svg)

With 1,000 sessions the server used 0.67 (0.67 to 0.68) cores and 112 (112 to 114) MB, and delivered
2.35 million events per run without losing or duplicating one in any of the 3 runs.
A message reached every session in a median of 21 (21 to 22) ms, 95 % of the deliveries within
45 (40 to 93) ms and 99 % within 65 (52 to 147) ms (all numbers are medians of the per-run
percentiles, with the range of the runs). The generator itself used 0.13 cores of the
four. Compared with the 3.3.0 record (0.65 cores, 107 MB, p95 126 ms, p99 328 ms) the CPU and memory are the same
within the spread of the runs; delivery is faster, as the fix of the channel lock in 3.3.5 predicts (see
[Same generator, both versions](#same-generator-both-versions)). The 100 and 300 session runs show how it scales:
CPU grows roughly in proportion to the deliveries (sessions times messages), memory much more slowly.

### Voice and screen share

<!-- bench:voice -->
| Shape (100 members) | Runs | Server CPU, cores | Memory, MB (peak resident) | Screen loss | Camera loss | Audio loss | Members with a freeze | First video p50 / p95, ms | Egress packets in the window |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|
| one screen, 99 watching, direct | 3 | 0.54 (0.54 to 0.55) | 192 (189 to 193) | 0 % | n/a | n/a | 0 | 76 / 377 | 1.92 M |
| screen and 3 speakers, all through the relay | 3 | 1.22 (1.21 to 1.23) | 206 (204 to 206) | 0 % | n/a | 0 % | 0 | 2,057 / 2,075 | 3.55 M |
| screen, 10 cameras, 3 speakers | 3 | 1.90 (1.88 to 1.91) | 418 (417 to 424) | 0 % | 0 % | 0 % | 0 | 47 / 193 | 8.93 M |
<!-- /bench:voice -->

![Voice and screen share: CPU and memory](images/benchmark/2026-12/voice-resources.svg)

- **Direct** (one screen to 99 members): 0.54 (0.54 to 0.55) cores, 192 (189 to 193) MB, no packet lost and no freeze in any run.
  The 3.3.0 record was 0.56 cores and 181 MB.
- **Relay** (screen and 3 speakers, every member through the built-in TURN relay): 1.22 (1.21 to 1.23) cores,
  206 (204 to 206) MB, all 100 members through the relay, nothing lost, no freeze. The 3.3.0 record was 1.34 cores and 192 MB,
  and in that run one member's connection failed and froze for 43 s; in the 3 runs here none did.
- **Mixed** (screen, 10 cameras at 300 kbit/s, 3 speakers, 100 members watching all): 1.90 (1.88 to 1.91) cores,
  418 (417 to 424) MB (peak heap 315 (313 to 315) MB), no loss in any class and no freeze, in all 3 runs. This confirms
  the 3.3.9 section's 1.91 cores. The "406 MB" that [architecture.md](architecture.md#capacity) quotes for that run is 3 % below the median here, and
  below the lowest of the three runs; the 3.3.9 run is not in this record, so that figure cannot be traced and is not repeated.
  The 3.3.0 build lost 77 % of the screen's packets in this shape (see [the socket's write lock](#the-mixed-talk-holds-the-sockets-write-lock)).
- **A small screen** (640x360 at 20 fps, about 320 kbit/s, to 99 members; `small/`, three runs, not part of the table above): 0.18 cores
  (0.18 to 0.19), 187 MB (182 to 188), 338 kbit/s received per member, no loss; the delay through the server
  (as [below](#screen-share-delay-through-the-server)) was 2.6 ms at the median and 6.9 ms at p95. This is the shape the old
  0.7.5 sentence of [doc/architecture.md](architecture.md#capacity) described.

Memory is the peak resident memory of the process, and the scenarios ran one after the other on the same process (after a clean
start, in the order of the table above and the chat runs before), so a figure can contain what an earlier scenario left behind: Go hands
memory back to the system slowly. The second window of this series started without restarting the application after the full run before it and shows it: its 1,000-session chat run reads about 400 MB resident where the three clean-start runs read about
112 MB. That window is kept in the raw record (`w2-no-restart/`); it is not part of any median except the packet delay below, which memory does not touch.

### Screen-share delay through the server

"Low latency" needs a definition before it can be measured. What can be measured honestly with the tools here is
the **delay a video packet spends crossing the server**: with `TRANSIT_STAMP=1` the synthetic publishers write the time into
every video packet they send, and every viewer that reads a packet adds the time since then to a histogram
(`loadtest/viewer/transit.go`). Publishers and viewers run in the same process, so one clock measures both ends. It is the
time from the publisher's write through the server to the viewer's read, with the generator on the same four cores,
so it includes the generator's own queueing and it grows with load. It is **not** glass-to-glass latency: capture,
encoding, decoding, the browser's jitter buffer and the network are not in it, and over a network the two clocks differ, so
it cannot be measured with the generator on another machine. Three of the four windows carry the mark (`w2-no-restart`, `w3` and `w4`; `w1` ran before the mark existed), so three runs enter these figures:

<!-- bench:transit -->
| Shape | Runs with the mark | p50, ms | p95, ms | p99, ms |
|---|---:|---:|---:|---:|
| one screen, 99 watching, direct | 3 | 14.7 (14.7 to 15.3) | 56.4 (56.2 to 58.8) | 89.9 (89.9 to 92.6) |
| screen and 3 speakers, all through the relay | 3 | 12.7 (12.5 to 12.9) | 47.5 (43.8 to 48.6) | 79.0 (75.3 to 82.9) |
| screen, 10 cameras, 3 speakers | 3 | 6.2 (5.8 to 6.8) | 59.1 (49.8 to 65.4) | 150.8 (113.5 to 151.2) |
<!-- /bench:transit -->

![Packet delay through the server](images/benchmark/2026-12/screen-transit.svg)

With one screen watched by 99 members a video packet crossed the server in a median of 14.7 (14.7 to 15.3) ms, with 95 %
of the packets within 56 (56 to 59) ms and 99 % within 90 (90 to 93) ms (medians of the per-run percentiles, with the range
of the three runs; 2.45 million packets per run). Through the relay it was
12.7 (12.5 to 12.9) / 48 (44 to 49) / 79 (75 to 83) ms. The mixed shape reads lower at the median
(6.2 (5.8 to 6.8) ms), since most of its packets belong to small camera frames, and higher in the tail (151 (114 to 151) ms at p99),
where the server and the generator compete for the four cores (about 1.9 and 1.4 cores of them). This series did not separate the server's
share of the delay from the generator's. The likely causes of the size of the delay are that the synthetic screen writes each frame as a burst of packets
back to back and the server forwards every packet of the burst to 99 members, and that the generator's 100 members share the four cores with the server.
A real encoder spreads a frame over its encoding time and real viewers are not on the server's cores, so read these figures as an upper bound on what the
server adds, not as the latency a viewer sees. The site quotes the median and the tail of this delay instead of the unmeasured words "low latency".

### Sending a packet: the benchmark

The 3.3.9 section below says "a send costs about 14 µs, so the socket carried at most about 45,000 packets a second". Those two
numbers do not agree with each other (1 / 14 µs is about 71,000 a second), and the repository's own Go benchmark does not
reproduce either. `BenchmarkParallelSend` in `internal/fastudp` sends 1,200-byte datagrams to a receiver on loopback from
1, 2 and 4 goroutines through one socket, once with Go's default write path (one send at a time) and once with the
server's direct path. Run on this host, 10 runs of 3 s each, three windows:

<!-- bench:sendcost -->
| Write path | Goroutines | Time per send (median of runs), µs | Packets per second |
|---|---:|---:|---:|
| Go's default (one send at a time) | 1 | 5.06 (5.00 to 5.14, 30 runs) | 197,472 |
| Go's default (one send at a time) | 2 | 5.41 (5.33 to 5.57, 30 runs) | 184,945 |
| Go's default (one send at a time) | 4 | 6.53 (6.47 to 6.58, 30 runs) | 153,186 |
| server's direct path | 1 | 5.01 (4.93 to 5.06, 30 runs) | 199,760 |
| server's direct path | 2 | 2.63 (2.61 to 2.66, 30 runs) | 379,651 |
| server's direct path | 4 | 1.57 (1.54 to 1.63, 30 runs) | 637,755 |
<!-- /bench:sendcost -->

![Packets per second through one socket](images/benchmark/2026-12/send-cost.svg)

- **One send costs 5.1 µs** in this benchmark (single goroutine, both write paths alike: 5.00 to
  5.14 µs over 30 runs), not 14 µs. That is 197,472 packets a second from one goroutine.
- **Go's default path loses throughput as goroutines are added**: 184,945 packets a second with two goroutines and
  153,186 with four (the write lock of the socket, as the 3.3.9 section describes). The server's direct path
  scales the other way: 379,651 and 637,755 packets a second. At four goroutines it is
  4.2 times as fast.
- **The server's own cost per packet is higher than this benchmark's**, because a real packet also crosses the container network and the filter
  rules of the host, and is encrypted first. A 30 s CPU profile of the server during a mixed run (`w3/profrun/`, the server at about 1.8 cores)
  puts 49 % of its CPU time (26.9 of 55.1 s) in the UDP write path, and 45 % (25.0 s) in the `sendmsg` system call itself. With the 8.93
  million packets the run's counters show for its 110 s window (about 81,000 a second, taken as the rate of the 30 s of the profile), that is about **11 µs of CPU
  per packet in the write path, 10 µs of it in the system call**. The 14 µs of the 3.3.9 section is of that order; the benchmark above is not a model of the server's path.

So the two numbers of the 3.3.9 section are not corrected to one figure: "about 14 µs" is in the right range for the server (11 µs measured here), and the
**45,000 packets a second is not a derived ceiling**. It is what the server was seen to send before the change: the 3.3.9 table shows 4.35 million packets in the
window of the mixed Talk (about 40,000 a second over its 110 s), 4.48 million for the second shape. One send at a time at 11 µs would allow about 90,000 a second if the sends were
back to back; the rate before the change was less than half of that, and this series did not measure what the waiting goroutines cost. After the change the same Talk's
8.93 million packets in the window are 81,000 a second, and the host's CPU, not the socket, is the limit (the 3.3.9 section).

### Generator on another machine

The same scenarios, with the generator on a laptop (MacBook Pro, Apple M5, macOS 26.7.3) on Wi-Fi 6E (6 GHz, 160 MHz channel, about 5 ms
round trip to the NAS), instead of on the host. The laptop's own operating system refuses to let unsigned command-line programs and
the test browsers talk to the local network, so the generator ran in a Linux container of OrbStack on the laptop (the same static binaries
built for linux/arm64); the packets still cross the laptop's Wi-Fi to the NAS. **This is one run per scenario**, not three, and the memory of these
runs is not comparable (the application was not restarted before them), so only CPU, loss and latency are given.

| Scenario | Generator on the host (3 runs) | Generator on the laptop over Wi-Fi (1 run) |
|---|---|---|
| Chat, 1,000 sessions | 0.67 cores; delivery p50 / p95 / p99 21 / 45 / 65 ms | 0.82 cores; delivery p50 / p95 / p99 50 / 330 / 749 ms (maximum 3.5 s); nothing lost |
| One screen to 99 members, direct | 0.54 cores; no loss; first video p95 377 ms | 0.60 cores; no loss, no freeze; first video p95 1,120 ms |
| Mixed Talk (screen, 10 cameras, 3 speakers, 100 members) | 1.90 cores; no loss | 2.15 cores; screen and camera loss 0 %, audio loss 0.49 %, no freeze, about 450 Mbit/s of media over the Wi-Fi link |
| Screen and 3 speakers through the relay | 1.22 cores; no loss | not possible in this setup (below) |

The server needs more CPU when the packets leave the host: about 11 % more for the direct screen,
14 % more for the mixed Talk, 22 % more for chat, probably because the
send path then ends in the network card and not in a loopback (not investigated). Chat delivery is slower by the radio link and the laptop's virtual network, and its tail
(p99 749 ms, maximum 3.5 s) is that of a Wi-Fi link, not of the server. The relay run failed for a reason of this
setup, not of the server: the relayed address the built-in TURN relay hands out was an address in the server's Docker network, which another machine cannot
reach (all 100 members' allocations succeeded and none connected; `lan/l1/relay-not-working/`); we did not look for the setting that changes it.

### Real browsers

Real Chromium members (Playwright, headless) are the part of the test that decrypts and decodes media like a member's browser does. The loadtest's
`make load-test` profile `full` ([loadtest/README.md](../loadtest/README.md): one sharer, real browsers and lightweight viewers, in remote mode against this
stack) ran from the same laptop. Chromium also needs the local network, so the browsers and the lightweight viewers ran in a Linux container
of OrbStack on the laptop, reaching the server over Wi-Fi 6E, and the web app was opened as `http://localhost` through a forwarder in the container, because the
media keys need a secure context. The shared screen is the generator's canvas (640x360 at 20 fps, about 320 kbit/s), encoded by Chromium; it is not a real screen
capture. One run each, so there is no spread to state:

| Members | Result | Server CPU (hold) | Server memory (hold, peak) |
|---|---|---:|---:|
| 16 real browsers (1 sharer, 15 viewers) + 84 lightweight viewers = 100 | all thresholds met: 15 of 15 browsers decoding at about 20 fps, first frame 208 ms after "watch" (p50), lightweight viewers 0 never connected, 0 flaps, no packet lost | 0.45 cores | 310 MB |
| 1 sharer + 24 real browser viewers = 25 | all thresholds met: 24 of 24 decoding at about 19 fps, first frame 102 ms (p50) | 0.14 cores | 154 MB |
| 1 sharer + 48 real browser viewers = 49 | failed: 13 browsers did not get connected within 60 s, 9 never decoded a frame; the container VM that ran the browsers (10 CPUs) was at a load of about 139 | 0.15 cores | 333 MB |

What this says about the older statements of [Capacity](architecture.md#capacity): "with about 16 real browsers plus 84 lightweight members the app used about
1.6 cores" is not reproduced; on 3.3.20 the same shape used 0.45 cores (the old sentence names no version and has no record, so the difference cannot be
explained; the share here is a 320 kbit/s one). "Real E2EE browser clients were verified with up to 24 viewers in one call; beyond that the test machine, not the
server, was the limit" holds as written: 24 viewers worked, and with 48 the generator's machine failed while the server used 0.15 cores. The profile
`full` of `make load-test` passed its thresholds here, from a second machine; whether it does on a single machine was not tested again.

### Installing

A fresh installation as [doc/quick-start.md](quick-start.md) describes it ("Try it on one computer first"), in an empty folder of the test host, timed phase by phase:
`setup --local --non-interactive` (the assistant), `docker compose pull`, `docker compose up -d --wait`, and the first sign-in as the Owner with the generated password (the API call).
Five runs, each in a new empty folder, with the three images already on the host; the script moves the container names and ports (untimed), because this host already runs
other instances (`scripts` in the raw record).

<!-- bench:setup -->
| Phase | Median, s | Range, s | Runs |
|---|---:|---|---:|
| Setup assistant (`docker run ... setup`) | 0.7 | 0.6 to 0.7 | 5 |
| `docker compose pull` | 0.5 | 0.5 to 0.5 | 5 |
| `docker compose up -d --wait` | 17.8 | 17.8 to 17.9 | 5 |
| First sign-in (API) | 0.3 | 0.3 to 0.4 | 5 |
| Total of the medians | 19.4 | | |
<!-- /bench:setup -->

![Fresh install to first sign-in](images/benchmark/2026-12/setup-time.svg)

From an empty folder to the first sign-in took about **19 seconds** (the medians add to 19.4 s) with the images on the host. A first run that had to download the object-store image
spent 12.7 s on the pull instead of 0.5 s, which makes about 31 s; how long a download takes depends on the line of the host.
Almost all of the rest is `up --wait`, which returns when the health checks of the three containers pass. The statements of the site that were not backed by anything,
"about an hour the first time" and "ten minutes", are replaced by this measurement. What is **not** measured and cannot be on one machine: installing Docker, the domain name and its DNS record, the
certificate, the reverse proxy and the router's port forwarding. Those depend on the provider and the router, and they are what a first installation is usually slow at.

### What was not measured

These claims or figures could not be measured here, and what was done with each:

- **Real 4K at 60 FPS screen sharing.** Not measured. A real capture at 3840x2160 and 60 FPS needs a 4K display
  and a browser or desktop client that may capture it. The only machine available for this run was a laptop whose
  built-in display is 3024x1964 and which had no 4K display attached, and a browser started by the test tooling was
  refused the screen (`getDisplayMedia` failed with "Could not start video source", most likely because the operating system had not
  granted that browser screen recording, which only the machine's owner can grant; and a capture would have shown the
  owner's own, private screen). A synthetic source does not count, so the wording stays "built for up to 4K at 60
  FPS; real 4K/60 capture is not yet verified".
- **Glass-to-glass latency** of a screen share (capture to display). Only the delay through the server is measured
  ([above](#screen-share-delay-through-the-server)); the rest needs real capture and display hardware.
- **Raspberry Pi.** No Pi was available, so nothing is claimed for one. The image is built for arm64; that is all
  that is known.
- **The desktop client's memory per server page** ("about 110 to 260 MB", in the desktop client's own comment and
  [doc/desktop-trusted-client.md](desktop-trusted-client.md)). That needs the desktop app running on a real desktop
  with a signed-in server page, and measuring it here would have meant driving the owner's own desktop session; the
  figure stays as the desktop repository states it, unverified by this series.
- **DNS, certificate and router steps** of a first installation: they depend on the provider and the router and
  cannot be timed on one host. See [Installing](#installing).
- Everything the earlier [limits](#limits-and-caveats) already list: other hardware, several Talks at once,
  runs longer than a few minutes, real encoders and decoders, packet loss on a real uplink.

## The mixed Talk holds: the socket's write lock

Measured on server 3.3.9. "Before" is the same commit without the change, "after" with it.

The loss of the mixed shape at the server's ingress had one cause: the
server's own UDP socket. Every member's media leaves through the SFU's one
shared port, and Go lets one write at a time go through a socket for the whole
system call. On this host a send costs about 14 µs, so the socket carried at
most about 45,000 packets a second (the two numbers do not agree with each other; see [Sending a packet: the benchmark](#sending-a-packet-the-benchmark), which measures it again); the forwarding goroutines of all tracks
queued on its lock (all 14 of them, in every goroutine dump of the run), read
their publishers more slowly than they sent, and the tracks' receive buffers
overflowed. Those packets were dropped before the server counted them, which
is why the loss showed at the ingress while a third of the CPU was idle and the
kernel counted no drops. A counter for these drops was added in the same
change: `mnema_sfu_ingress_dropped_total{reason="buffer"}` (35,265 in the run
before the fix).

Since the fix the SFU's port and the built-in relay's port send from all
goroutines at once. This direct path exists on Linux only (the container image); other platforms keep Go's one-at-a-time path (see `internal/fastudp`). Same host, same throwaway
stack and generator, server built from the same commit with and without the
fix, one run each with a 120 s hold:

| Shape (100 members) | Version | Screen loss | Camera loss | Egress in the window | Server CPU (hold) | Generator |
|---|---|---:|---:|---:|---:|---:|
| screen, 10 cameras at 300 kbit/s, 3 speakers | before | 76.5 % | 11.8 % | 4.35 M packets | 1.38 cores | 1.19 cores |
| | after | 0.00 % | 0.00 % | 8.92 M packets | 1.91 cores | 1.42 cores |
| screen, 4 cameras at 1 Mbit/s, 3 speakers | before | 64.4 % | 49.5 % | 4.48 M packets | 1.38 cores | 1.17 cores |
| | after | 0.00 % | 0.00 % | 8.99 M packets | 1.91 cores | 1.40 cores |
| screen and 3 speakers, all through the relay | before | 0.00 % | | 3.56 M packets | 1.31 cores | 0.80 cores |
| | after | 0.00 % | | 3.55 M packets | 1.24 cores | 0.71 cores |

The server now sends twice the packets for 40 % more CPU: about 24 µs per
packet instead of 35. Audio lost nothing in any run. The relay shape was not
limited by the lock and is unchanged within noise; its flap in the 2.2.0 and 3.3.0
runs did not occur in either run.

The next limit is the CPU itself. With 120 members (screen, 10 cameras, 3
speakers) the server used 2.23 cores, the generator 1.46 and the host was 88 %
busy; the screen then lost 22 % of its packets, again in the tracks' receive
buffers. About half of the server's CPU in these runs is the kernel's send path
(the system call itself), the rest mostly Pion's per-packet interceptors;
encryption is about 5 %.

## Same generator, both versions

Measured on servers 2.2.0 and 3.3.3 with the same load generator, and on builds
with and without the channel lock fix (released in 3.3.5).

The chat run with 1,000 sessions was repeated on 2.2.0 and on 3.3.3 back to back,
with the same (current) load generator, on a throwaway stack on the same host
(fresh database for each; one run each, so differences of a few percent are
noise). This separates the change in the server from the change in the
generator.

| Version | Messages p50 / p95 / p99 / max | Server CPU (hold) | Memory (peak) | Loss |
|---|---|---:|---:|---:|
| 2.2.0 | 31 / 75 / 98 / 153 ms | 0.63 cores | 90 MB | 0 % |
| 3.3.3 | 38 / 120 / 196 / 345 ms | 0.64 cores | 99 MB | 0 % |

With the same generator, 3.3.3 delivers about 60 % slower at p95 and twice as
slow at p99 than 2.2.0, at the same CPU and about 10 % more memory; nothing is
lost. All deliveries still arrive within 350 ms. The 2.2.0 figures with the
newer generator (75 / 98 ms) are slightly better than those of the first run
(84 / 115 ms), so part of the gap in the 3.3.0 table below comes from the
generator and the shared host.

The cause of the remaining difference was the channel's lock. Since 3.0.10
(migration 0104) a post holds its channel's row from the number it draws to its
commit, so that `GET /api/read-state` can say exactly which messages its counts
include. Every post in the busy channel queued for it, and the lock was held
for 18 round trips to the database and through the WAL flush (about 5 ms on
this host's disk). Timing spans in the server on this host showed a median
hold of 13 to 15 ms and a wait for the lock of up to 110 ms (p99); the fan-out
itself took under 20 ms (p99). The fix commits the post asynchronously and
waits for the flush afterwards, before anybody hears of the message (concurrent
posts share it), and holds the lock for 7 round trips. The same run, two of
each back to back on fresh stacks:

| Version | Messages p50 / p95 / p99 / max | Server CPU (hold) | Memory (peak) | Loss |
|---|---|---:|---:|---:|
| 3.3.3 | 37 / 122 / 213 / 443 ms, 38 / 116 / 179 / 333 ms | 0.65 cores | 98 to 102 MB | 0 % |
| with the fix | 33 / 79 / 113 / 186 ms, 32 / 83 / 117 / 201 ms | 0.63 to 0.64 cores | 100 to 101 MB | 0 % |

p95 drops by about a third and p99 by about 40 %; both come within 10 to 20 % of 2.2.0; the
lock's ordering guarantee is kept.

## Repeat on 3.3.0

Measured on server 3.3.0, compared with the first run on 2.2.0.

The six scenarios were run again on server 3.3.0 (the published container
image, pinned by digest), with the same settings and the same host as above.
This run used a **throwaway stack on the same machine**: its own application,
PostgreSQL and SeaweedFS containers with fresh secrets and volumes, other
ports, and no real members, no push, no update check and no other load from
the instance. The production instance on the host was not involved. The load
generator was built from the repository at the time of the run, so it is newer
than the one used for 2.2.0. The announced address was the host's LAN address
instead of loopback. It is one run, like the first; differences of a few
percent are noise.

CPU is the average over the hold phase, memory the peak resident set of the
application process. Egress is what the server's media counters sent in the
run (not recorded for 2.2.0 except for the relay).

| Scenario | CPU 2.2.0 | CPU 3.3.0 | Memory 2.2.0 | Memory 3.3.0 | Egress 3.3.0 | Loss 2.2.0 | Loss 3.3.0 |
|---|---:|---:|---:|---:|---:|---|---|
| Chat, 100 sessions | 0.02 | 0.02 | 47 MB | 60 MB | n/a | 0 % | 0 % |
| Chat, 300 sessions | 0.09 | 0.08 | 62 MB | 65 MB | n/a | 0 % | 0 % |
| Chat, 1,000 sessions | 0.67 | 0.65 | 102 MB | 107 MB | n/a | 0 % | 0 % |
| Voice, direct | 0.56 | 0.56 | 312 MB | 181 MB | 2.7 GB | 0.00 % | 0.00 % |
| Voice, relay | 1.61 | 1.34 | 312 MB | 192 MB | 3.2 GB (3.3 GB through the relay) | 0.00 % | 0.00 % |
| Voice, mixed | 1.87 | 1.37 | 1044 MB | 423 MB | 3.8 GB | screen 81.6 %, camera 33.5 % | screen 76.9 %, camera 12.9 % |

- **Chat** is unchanged in CPU and a few MB larger. Delivery latency at 1,000
  sessions is higher: messages p50 / p95 / p99 were 33 / 84 / 115 ms and are
  now 38 / 126 / 328 ms (maximum 1.3 s). Nothing was lost or duplicated, and
  the 100 and 300 session runs match the first run within 2 ms at p95.
- **Voice, direct** costs the same CPU with 42 % less memory (heap 116 MB).
  No loss, no freezes.
- **Relay:** CPU is 17 % lower and memory 38 % lower. As in the first run one
  member failed the scenario's thresholds: this time one member's signalling
  failed, it connected without the relay and was frozen for 43 s (before: one
  member, 12.6 s). The other 99 members saw no freeze. Both runs show one
  flap in 100 members; we did not investigate the cause.
- **Mixed** did not hold on this host in this run (the cause was found and fixed
  in 3.3.9, see [the socket's write lock](#the-mixed-talk-holds-the-sockets-write-lock)): the screen loses 77 % of its
  packets and the cameras 13 %, with the generator at 1.17 cores. The loss is
  again at the server's ingress (generator sent 90,143 packets, the server
  counted 42,506), none after the server. CPU is 27 % lower and memory 59 %
  lower than on 2.2.0 and the server stays far from its 1 GB limit (peak heap
  320 MB). This matches the analysis in [Where the packet loss comes
  from](#where-the-packet-loss-comes-from): the generator and the shared host
  limit this shape, not the server.
- No goroutine leak: goroutines returned to 40 to 48 after every scenario, and
  the database fingerprint matched before and after.

## Opus DTX (2.6.0)

Measured on server 2.6.0.

Server 2.6.0 turns on Opus discontinuous transmission for the microphone, so a
member who is not speaking sends about five small packets a second instead of
fifty. The load generator can emulate this (`AUDIO_DTX=1`, with `AUDIO_TALK_PCT`
the share of time each speaker talks); it sends a 16-byte frame every 200 ms
while a speaker is silent, which is what Chrome sends. Two cells, 10 speakers
and the rest of the members listening, each run twice with a 120 s hold, with
speakers talking 30 % of the time:

| Members | DTX | Egress packets/s | Server CPU (cores) | Audio loss |
|---:|---|---:|---:|---:|
| 100 | off | 58,614 | 1.31 | 0 % |
| 100 | on, 30 % talk time | 22,372 | 0.58 | 0 % |
| 50 | off | 28,216 | 0.67 | 0 % |
| 50 | on, 30 % talk time | 10,443 | 0.28 | 0 % |

Packets fall by 62 to 63 % and server CPU by 56 to 58 %. This is an emulation with a
fixed talk pattern, not real people: real conversations have fewer speakers
talking at once than ten, so the saving in an ordinary call is smaller in
absolute terms, and music or a steady tone (which the encoder may treat as
silence) is why DTX is off when the noise filter is set to Off and can be
switched off in Audio settings. The sizing table below assumes continuous
speakers (50 packets/s each), which is the conservative case.

## Sizing guide

The model and the table are based on server 2.4.0 and 2.5.0 (the series below). They
predate the change of 3.3.9 to the SFU's socket, which altered the per-packet cost
(see [the socket's write lock](#the-mixed-talk-holds-the-sockets-write-lock)); they
have not been fitted again for later versions.

The question this section answers: how much hardware does a Talk of a given
size need? It comes from a second series on server 2.4.0 on the same host as
above: 27 shapes (3 speakers; plus a 1.5 Mbit/s screen share; plus 4 or 10
cameras at 300 kbit/s, or 4 cameras at 1 Mbit/s; 10, 25, 50 and 100 members;
direct and through the relay for the first two shapes), each run three times
with a 120 s hold (81 runs). The shapes with cameras were then measured again
on server 2.5.0, which changed how video memory and cameras are handled (two
runs of each; see [2.4.0 and 2.5.0](#240-and-250)). The generator ran on the same
host, as above.

### The model

Server CPU is well described by the number of packets the server handles. A
least-squares fit over 22 shapes that ran without packet loss (the shapes
without cameras from the 2.4.0 series, the shapes with cameras from the 2.5.0
series, repeats averaged) gives:

| Term | Cost |
|---|---|
| each packet sent to a member (egress) | 22 µs of one core |
| each packet received from a publisher (ingress) | 72 µs |
| each connected member | 0.57 ms per second (0.00057 cores) |
| each relayed egress packet (built-in TURN) | +12 µs |

The fit has R² = 0.997; the largest difference to a measurement is 0.04 cores,
and the standard deviation over the repeats of a shape is at most 0.03 cores.
(The per-packet costs of the first fit on 2.4.0 alone were 24 and 57 µs; the two
are not separable beyond that, because ingress and egress grow together.) The
packet rates follow from the shape, with K speakers (50 packets/s each at
20 ms), C cameras and S screen shares of bitrate b, and N members:

- ingress packets/s = 50·K + (C·b_camera + S·b_screen) / 6.5 kbit
- egress packets/s = (N − 1) · ingress packets/s
- upload ≈ 1.3 · (N − 1) · (K · 0.04 + C·b_camera + S·b_screen) Mbit/s (the
  factor covers packet headers, keyframes and retransmissions; measured 1.2 to 1.3)

6.5 kbit is the measured average video packet (about 800 bytes) of the
synthetic publishers. Real browsers send 720p cameras at up to 2.5 Mbit/s, so
use the real bitrate of your cameras.

Memory used to be the second limit: in 2.4.0 Pion kept a retransmission
history per video stream and member, and the live heap grew to 380 to 720 MB
with 4 to 10 cameras and 25 to 50 members. Server 2.5.0 sizes that history by
bytes and by the current load. In the same shapes the peak live heap was 82 to
246 MB, and 203 to 323 MB with 100 members (see the comparison below). The
process needs about 250 MB beyond the heap for the runtime and connections, so
the default `APP_MEM_LIMIT` of 1 GB was enough in every shape that was
measured on 2.5.0, with 1.3 times the heap plus 250 MB as the working rule.
Shapes with only a screen share were not measured again on 2.5.0; their peak
heap on 2.4.0 was 51 to 232 MB.

### Sizing table

CPU is in cores of this host's Intel N100. "To plan for" is twice the fit,
because bursts lose packets well before 100 % CPU. A modern server vCPU is
usually at least as fast as an N100 core, but we did not calibrate this on
another CPU, so treat it as an assumption. Upload is the connection
the server needs. The default `APP_MEM_LIMIT` of 1 GB covers every shape in
the table (see above; the application sets its Go memory limit to 85 % of it).
The last column says whether the shape itself was run on the test host and kept
all of its packets.

| Shape | Members | Egress packets/s | CPU, fitted (cores) | CPU to plan for (x2) | Upload (Mbit/s) | On the test host |
|---|---:|---:|---:|---:|---:|---|
| 3 speakers | 10 | 1,350 | 0.05 | 0.1 | 1 | measured, no loss |
| 3 speakers | 25 | 3,600 | 0.11 | 0.2 | 4 | measured, no loss |
| 3 speakers | 50 | 7,350 | 0.20 | 0.4 | 8 | measured, no loss |
| 3 speakers | 100 | 14,850 | 0.40 | 0.8 | 15 | measured, no loss |
| 3 speakers + 1 screen share (1.5 Mbit/s) | 10 | 3,427 | 0.11 | 0.2 | 19 | measured, no loss |
| 3 speakers + 1 screen share (1.5 Mbit/s) | 25 | 9,138 | 0.25 | 0.5 | 51 | measured, no loss |
| 3 speakers + 1 screen share (1.5 Mbit/s) | 50 | 18,658 | 0.47 | 0.9 | 103 | measured, no loss |
| 3 speakers + 1 screen share (1.5 Mbit/s) | 100 | 37,696 | 0.92 | 1.8 | 208 | measured, no loss |
| + 4 cameras (300 kbit/s each) | 10 | 5,088 | 0.16 | 0.3 | 33 | measured, no loss |
| + 4 cameras (300 kbit/s each) | 25 | 13,569 | 0.36 | 0.7 | 88 | measured, no loss |
| + 4 cameras (300 kbit/s each) | 50 | 27,704 | 0.69 | 1.4 | 180 | measured, no loss |
| + 4 cameras (300 kbit/s each) | 100 | 55,973 | 1.34 | 2.7 | 363 | measured, **packet loss** |
| + 4 cameras (1 Mbit/s each) | 10 | 8,965 | 0.28 | 0.6 | 66 | measured, no loss |
| + 4 cameras (1 Mbit/s each) | 25 | 23,908 | 0.62 | 1.2 | 175 | measured, no loss |
| + 4 cameras (1 Mbit/s each) | 50 | 48,812 | 1.19 | 2.4 | 358 | measured, no loss |
| + 4 cameras (1 Mbit/s each) | 100 | 98,619 | 2.33 | 4.7 (more than 4) | 723 | measured, **packet loss** |
| + 10 cameras (300 kbit/s each) | 25 | 20,215 | 0.53 | 1.1 | 144 | measured, no loss |
| + 10 cameras (300 kbit/s each) | 50 | 41,273 | 1.01 | 2.0 | 294 | measured, no loss |
| + 10 cameras (300 kbit/s each) | 100 | 83,388 | 1.98 | 4.0 | 595 | measured, **packet loss** |

Read the rows marked "packet loss" as "does not hold on this host", not as
the cost of the shape: the numbers in them are the model's, which is fitted
only on shapes without loss. They hold at most up to about 1.5 times the
largest shape that ran cleanly (the clean shapes reach 1.2 cores of server CPU), and only for one Talk at a time: several Talks at once were
not measured. The relay adds 60 to 70 % CPU for the screen-share shape.

### What was measured

Per shape, mean of three runs (server CPU is the average over the hold phase;
heap is the peak live heap; RSS is not shown because the process keeps memory
from earlier runs). The generator CPU column is the load generator on the same
host.

| Shape | Members | Path | Server CPU, cores (mean of 3, max spread) | Generator CPU | Heap peak MB | Egress packets/s | Egress Mbit/s | Worst media loss | Container `RcvbufErrors` | `memory.events` max |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 3 speakers | 10 | direct | 0.06 (±0.00) | 0.06 | 257 | 1,448 | 1 | 0.0 % | 0 | 0 |
| 3 speakers | 10 | relay | 0.09 (±0.00) | 0.06 | 103 | 1,484 | 1 | 0.0 % | 0 | 0 |
| 3 speakers + screen | 10 | direct | 0.10 (±0.00) | 0.10 | 51 | 3,146 | 16 | 0.0 % | 0 | 0 |
| 3 speakers + screen | 10 | relay | 0.17 (±0.00) | 0.10 | 52 | 3,225 | 17 | 0.0 % | 0 | 0 |
| + 4 cameras @ 300 kbit/s | 10 | direct | 0.15 (±0.00) | 0.15 | 267 | 5,058 | 29 | 0.0 % | 0 | 0 |
| + 4 cameras @ 1000 kbit/s | 10 | direct | 0.22 (±0.00) | 0.21 | 261 | 7,987 | 57 | 0.0 % | 0 | 0 |
| 3 speakers | 25 | direct | 0.12 (±0.00) | 0.11 | 40 | 3,997 | 4 | 0.0 % | 0 | 0 |
| 3 speakers | 25 | relay | 0.21 (±0.01) | 0.12 | 35 | 4,147 | 4 | 0.0 % | 0 | 0 |
| 3 speakers + screen | 25 | direct | 0.23 (±0.00) | 0.21 | 103 | 8,693 | 45 | 0.0 % | 0 | 0 |
| 3 speakers + screen | 25 | relay | 0.38 (±0.00) | 0.20 | 103 | 9,065 | 47 | 0.0 % | 0 | 0 |
| + 4 cameras @ 300 kbit/s | 25 | direct | 0.37 (±0.00) | 0.34 | 378 | 14,004 | 79 | 0.0 % | 0 | 0 |
| + 4 cameras @ 1000 kbit/s | 25 | direct | 0.55 (±0.00) | 0.51 | 377 | 22,145 | 157 | 0.0 % | 0 | 0 |
| + 10 cameras @ 300 kbit/s | 25 | direct | 0.58 (±0.01) | 0.54 | 711 | 21,971 | 130 | 0.0 % | 0 | 2 |
| 3 speakers | 50 | direct | 0.23 (±0.00) | 0.20 | 82 | 8,465 | 8 | 0.0 % | 0 | 0 |
| 3 speakers | 50 | relay | 0.39 (±0.01) | 0.21 | 56 | 8,993 | 8 | 0.0 % | 0 | 0 |
| 3 speakers + screen | 50 | direct | 0.45 (±0.00) | 0.40 | 154 | 18,541 | 97 | 0.0 % | 0 | 0 |
| 3 speakers + screen | 50 | relay | 0.77 (±0.01) | 0.41 | 149 | 19,803 | 103 | 0.0 % | 0 | 3 |
| + 4 cameras @ 300 kbit/s | 50 | direct | 0.79 (±0.01) | 0.68 | 542 | 29,866 | 170 | 0.0 % | 3 | 5 |
| + 4 cameras @ 1000 kbit/s | 50 | direct | 1.28 (±0.03) | 1.04 | 547 | 47,204 | 335 | 0.0 % | 49 | 5 |
| + 10 cameras @ 300 kbit/s | 50 | direct | 1.39 (±0.00) | 1.06 | 721 | 45,231 | 264 | 14.6 % | 31 | 4 |
| 3 speakers | 100 | direct | 0.46 (±0.01) | 0.39 | 128 | 18,168 | 17 | 0.0 % | 0 | 0 |
| 3 speakers | 100 | relay | 0.75 (±0.01) | 0.38 | 93 | 20,218 | 19 | 0.0 % | 0 | 0 |
| 3 speakers + screen | 100 | direct | 1.00 (±0.01) | 0.85 | 232 | 40,174 | 211 | 0.0 % | 0 | 0 |
| 3 speakers + screen | 100 | relay | 1.62 (±0.00) | 0.83 | 229 | 45,046 | 237 | 0.0 % | 0 | 0 |
| + 4 cameras @ 300 kbit/s | 100 | direct | 1.35 (±0.01) | 1.08 | 693 | 49,625 | 239 | 64.0 % | 76 | 17 |
| + 4 cameras @ 1000 kbit/s | 100 | direct | 1.41 (±0.01) | 1.10 | 664 | 48,714 | 285 | 68.1 % | 99 | 3 |
| + 10 cameras @ 300 kbit/s | 100 | direct | 3.11 (±0.00) | 0.73 | 815 | 28,277 | 155 | 81.4 % | 81 | 15 |

### 2.4.0 and 2.5.0

Server 2.5.0 brought the memory-bound retransmission history, a retransmission
budget per receiver, receiving only the cameras that are on screen (with a cap
of 24 per member), and camera layers with a thumbnail. The shapes with cameras
were run again on the same host under the same conditions (two runs each, mean
shown; worst loss is the worst media class of any run). The load generator
publishes each camera as one layer and subscribes to all cameras, so the
thumbnail layer is not exercised; "4 watched" shows only the first four cameras
(the others hidden through the existing opt-out), which is what a member whose
grid shows four tiles receives with the visible-cameras behaviour.

| Shape | Members | 2.4.0 CPU | 2.5.0 CPU | 2.4.0 heap MB | 2.5.0 heap MB | 2.4.0 worst loss | 2.5.0 worst loss | 2.5.0 generator CPU |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 4 cameras @ 300 kbit/s | 25 | 0.37 | 0.35 | 378 | 82 | 0.0 % | 0.0 % | 0.33 |
| 4 cameras @ 1000 kbit/s | 25 | 0.55 | 0.54 | 377 | 246 | 0.0 % | 0.0 % | 0.51 |
| 10 cameras @ 300 kbit/s | 25 | 0.58 | 0.55 | 711 | 168 | 0.0 % | 0.0 % | 0.52 |
| 10 cameras @ 300 kbit/s , 4 watched | 25 | 0.58 | 0.37 | 711 | 163 | 0.0 % | 0.0 % | 0.37 |
| 4 cameras @ 300 kbit/s | 50 | 0.79 | 0.73 | 542 | 107 | 0.0 % | 0.0 % | 0.66 |
| 4 cameras @ 1000 kbit/s | 50 | 1.28 | 1.17 | 547 | 113 | 0.0 % | 0.0 % | 1.01 |
| 10 cameras @ 300 kbit/s | 50 | 1.39 | 1.16 | 721 | 171 | 14.6 % | 0.0 % | 1.03 |
| 10 cameras @ 300 kbit/s , 4 watched | 50 | 1.39 | 0.77 | 721 | 122 | 14.6 % | 0.0 % | 0.72 |
| 4 cameras @ 300 kbit/s | 100 | 1.35 | 1.33 | 693 | 203 | 64.0 % | 54.1 % | 1.10 |
| 4 cameras @ 1000 kbit/s | 100 | 1.41 | 1.39 | 664 | 210 | 68.1 % | 66.0 % | 1.13 |
| 10 cameras @ 300 kbit/s | 100 | 3.11 | 1.38 | 815 | 323 | 81.4 % | 77.2 % | 1.15 |
| 10 cameras @ 300 kbit/s , 4 watched | 100 | 3.11 | 1.35 | 815 | 227 | 81.4 % | 60.4 % | 1.15 |

- **Memory:** the peak live heap fell by a factor of 1.5 to 5 in every shape
  (for example 721 MB to 171 MB at 50 members and 10 cameras).
- **CPU:** equal within noise up to 25 members, 8 to 17 % lower at 50, and far
  lower at 100 members with 10 cameras (3.1 to 1.4 cores), where 2.4.0 was
  spending its time on garbage collection against the memory limit.
- **Loss:** 50 members with 10 cameras no longer lose packets (15 % before).
  At 100 members the shapes with cameras still lose a large share of the
  screen's packets (54 to 77 %), with the generator at 1.1 cores; see below.
- **Only four cameras watched:** at 50 members CPU falls from 1.16 to 0.77
  cores and at 25 from 0.55 to 0.37, in line with the egress packets that are
  no longer sent.

### The scenarios in Admin > Status

The capacity panel of Admin > Status ([operations](operations.md#capacity))
turns the measurements above into one row per kind of Talk: the largest Talk of
N people whose CPU, memory and upload fit into what is free. Nothing in it is
measured anew; each row comes from the runs above, as follows (packets/s, with
6.5 kbit per video packet and 50 packets/s per speaker).

| Row | Ingress packets/s | Egress packets/s | Memory per person | Source |
|---|---|---|---|---|
| Text chat only | none | none | 61 kB resident | CPU fitted on the chat runs as 0.148 ms·N + 0.522 µs·N² per second (100 sessions 0.02 cores, 1,000 sessions 0.67; it predicts 0.09 for 300, as measured); memory from 47 MB at 100 to 102 MB at 1,000 sessions |
| Listening: 3 speakers | 150 | 150·(N−1) | 1.3 × 1.28 MB | the "3 speakers" rows; heap 128 MB at 100 members |
| Conversation: everyone talks | 50·N | 50·N·(N−1) | 1.3 × 1.28 MB | derived: N continuous speakers instead of 3 (with DTX real calls send fewer packets, see above) |
| Screen share + 3 speakers | 381 | 381·(N−1) | 1.3 × 2.32 MB | the "3 speakers + screen" rows; heap 232 MB at 100 members |
| Video call: every camera on | N·(50 + 485) | N·(50·(N−1) + 77·min(N−1, 24)) | 1.3 × 3.42 MB | derived: each camera sends all three layers at their caps (2.5 Mbit/s, 500 and 150 kbit/s, 485 packets/s together) and each member receives the others at the 360p layer (500 kbit/s, 77 packets/s), at most 24 cameras; heap per member from 10 cameras at 50 members on 2.5.0 (171 MB) |

CPU is the model above (22 µs per egress packet, 72 µs per ingress packet,
0.57 ms per member per second), scaled by the host's own factor when there is
enough traffic, against half of the cores minus what the server uses now.
Memory is 1.3 times the heap per person (the working rule above; the 250 MB
base is already in the server's resident memory) against 85 % of the
container limit minus the resident memory now. Upload is 1.3 times the media
the server sends; it limits a row only when `VOICE_UPLOAD_LIMIT_MBIT` says how
fast the line is. The first two rows and the screen share were run up to 100
members (chat up to 1,000); the panel says so when a figure goes beyond that.
The conversation and the video call were never run as such: their rows say
*derived*. On the N100 of this page, idle, with the default 1 GB memory limit
and no upload limit, that gives about 1,770 people in text chat (CPU), 450
listening (memory), 40 in a conversation (CPU), 210 watching a screen share
(CPU, needing about 440 Mbit/s of upload) and 20 in a video call (CPU, about
270 Mbit/s).

### Where the packet loss comes from

The shapes with loss all have a screen share and several cameras with 50 to
100 members: 4 cameras at 300 or 1000 kbit/s with 100 members (64 % and 68 %
loss in the worst media class) and 10 cameras with 50 and 100 members (15 %
and 81 %). The packet counters of the report split the path into three stages.
In these runs the packets are lost **on the way into the server**: for 100
members with 4 cameras at 1 Mbit/s the generator sent 90,769 packets in the
window, of which the server counted 42,634 at its ingress (53 % missing),
while 100 % of what the server forwarded arrived at the members. The kernel
counters in the same runs show a few dozen to about a hundred receive-buffer
errors in the container and 3 to 17 hits of the container memory limit
(`memory.events` `max`), and the generator used 1.1 cores (the plan allowed
at most 1.0), so the host was fully shared in these runs. We did not
determine the first bottleneck. Two causes are plausible and untested: the
generator cannot send as fast as it should while the server and database take
the other cores, and the 1 GB memory limit (the 100-member shape with 10
cameras reached a live heap of 815 MB and a resident set of up to 986 MB,
close to the 870 MB the application sets as its Go memory limit; its server
CPU of 3.1 cores for 28,000 packets/s is four times what the fit predicts at
that packet rate and fits garbage collection under that limit). A run with the generator on a second machine, and
one with a higher `APP_MEM_LIMIT`, would tell them apart; neither was done on 2.4.0.

On 2.5.0 the 100-member shape with 10 cameras uses 1.4 cores instead of 3.1
and its heap is 323 MB instead of 815 MB, which supports the explanation that
2.4.0 was collecting garbage against its memory limit; but the loss at the
server's ingress remains (77 % of the screen's packets), now with the server
far from its limit and the generator on 1.15 cores. That points at the load
generator and the shared host as the limit of these runs, not at the server,
but we have not shown it: a run with the generator on a second machine is
still missing. Later runs found the real cause, the server's socket: see
[the socket's write lock](#the-mixed-talk-holds-the-sockets-write-lock).

The 100-member shape of the first benchmark (screen, 10 cameras, 3 speakers)
lost 81 % of the screen's packets on 2.4.0 and 77 % on 2.5.0.
`net.core.rmem_max` and `wmem_max` on this host are already 4 MiB, which is
what the server requests, so a larger kernel limit alone would not have changed
anything.

## Results on 2.2.0 (history)

The first run, on server 2.2.0. The mixed Talk in this run did not hold; the
later sections say what changed.

### Chat

Delivery latency is over all receiving sessions, so the 1,000-session run is
2.36 million measured deliveries. No message, edit or reaction was lost or
duplicated in any run, and no send request failed.

| Sessions | Writers | Messages p50 / p95 / p99 | Edits p95 | Reactions p95 | Loss | Server CPU (hold / peak) | Server memory (peak) |
|---------:|--------:|-------------------------:|----------:|--------------:|-----:|-------------------------:|---------------------:|
| 100 | 10 | 12 / 18 / 26 ms | 30 ms | 13 ms | 0 % | 0.02 / 0.02 cores | 47 MB |
| 300 | 30 | 14 / 21 / 44 ms | 29 ms | 15 ms | 0 % | 0.09 / 0.10 cores | 62 MB |
| 1,000 | 100 | 33 / 84 / 115 ms | 147 ms | 65 ms | 0 % | 0.67 / 0.70 cores | 102 MB |

Connecting took 20 ms at most per session. Goroutines returned to their
starting value (about 60) after every run.

### Voice, direct

99 members received one screen at 1500 kbit/s.

| Members | Received per member | Loss | Freezes | Connect p50 / p95 | First video p50 / p95 | Server CPU (hold / peak) | Server memory (peak) |
|--------:|--------------------:|-----:|--------:|------------------:|----------------------:|-------------------------:|---------------------:|
| 100 | 1585 kbit/s (1532 to 1631) | 0.00 % | 0 | 31 / 55 ms | 66 / 374 ms | 0.56 / 0.73 cores | 312 MB |

Longest gap in any member's video: 67 ms. The generator used 0.54 cores.

### Voice, through the built-in TURN relay

| Members | Through the relay | Screen per member | Audio per member | Loss | Freezes | Connect p50 / p95 | Server CPU (hold / peak) | Server memory (peak) |
|--------:|------------------:|------------------:|-----------------:|-----:|--------:|------------------:|-------------------------:|---------------------:|
| 100 | 100 of 100 | 1601 kbit/s | 119 kbit/s (3 speakers) | 0.00 % | 1 member, one 12.6 s gap | 1038 / 1058 ms | 1.61 / 1.67 cores | 312 MB |

One member lost its connection once (a "flap") and was frozen for 12.6 seconds
before it recovered; the scenario's threshold allows no flaps, so it is
recorded as failed although the other 99 members saw no freeze. The generator
used 0.82 cores. About 3.3 GB left the server in the two minutes.

### Voice, mixed (does not hold)

One screen, 10 cameras and 3 speakers, every member watching everything:
roughly 4.5 Mbit/s of video per member, 450 Mbit/s in total out of one machine
that also runs the generator.

| Members | Screen received | Camera received (per track) | Screen loss | Camera loss | Audio loss | Server CPU (hold / peak) | Server memory (peak) |
|--------:|----------------:|----------------------------:|------------:|------------:|-----------:|-------------------------:|---------------------:|
| 100 | 200 kbit/s of 1500 | 134 kbit/s of 300 | 81.6 % | 33.5 % | 0.3 % | 1.87 / 2.06 cores | 1044 MB |

All members connected and none timed out, but most of the video did not arrive.
The server used about two cores and reached the 1 GB memory limit, and the
generator used 0.97 cores, so on this machine the run is limited by the shared
host. We did not determine whether the server, the generator or the loopback
path was the first bottleneck. Goroutines and heap returned to their starting
values afterwards, so there is no leak.

## Limits and caveats

- **One host.** The 3.3.20 series ran every scenario three times, the 2.4.0 sizing series
  each shape three times and the 3.3.3 comparison twice; the other figures are single runs. Never on other hardware.
  A different CPU, storage or kernel will differ.
- **Generator on the same host.** See above. It inflates latency a little and
  takes CPU the server could have used.
- **Loopback network.** No packet loss, jitter or bandwidth limit between the
  generator and the server. Real members on the internet add their own latency,
  and the relay figure does not include a real uplink.
- **Rate limits shape the setup, not the capacity.** In the first run (2.2.0) the server
  allowed 120 WebSocket upgrades per minute per address, so the chat test connected 100
  sessions a minute (1,000 sessions took ten minutes to connect), and the relay
  accepts 120 allocation requests per minute per member and holds 256
  allocations in total. These are configured
  limits, not what the machine could do. The test also stays under the API
  limit of 600 requests per minute per account.
- **Synthetic media.** Voice packets are not real encoded video, and there is
  no end-to-end encryption work on the generator side. A real browser decrypts
  and decodes every stream; the server only forwards packets, so server CPU is
  comparable but client CPU is not covered.
- **Short holds.** Each scenario ran for two minutes. Memory growth over hours
  was not measured here.
- **Not tested:** more than 1,000 chat sessions, more than 100 voice members,
  several Talks at once, mixed chat and voice at the same time, large
  attachments, and many members signing in at once.
- Push notifications reached the one real member who was online while the
  messages were sent (24 deliveries in each chat run).

## Reproduce

```sh
make load-test-host        # bin/loadtest-host/mnema-loadtest-linux-{amd64,arm64}.tar.gz
scp bin/loadtest-host/mnema-loadtest-linux-amd64.tar.gz <host>:
# on the host: tar xzf ... && cd mnema-loadtest-linux-amd64 && ./host-run.sh
```

Take a backup first and run it when nobody is using the instance. The full
procedure, every setting and the thresholds are in
[`loadtest/README.md`](../loadtest/README.md#on-the-host-capacity-test-without-browsers).
The capacity table in [doc/architecture.md](architecture.md#capacity) lists the
same figures in short form.
