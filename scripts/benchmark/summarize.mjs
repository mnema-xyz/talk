#!/usr/bin/env node
// Reads the raw output of a benchmark series (doc/benchmark/raw/<series>/) and writes the
// summary the charts and the tables are made from (doc/benchmark/data/<series>/summary.json).
//
//   node scripts/benchmark/summarize.mjs doc/benchmark/raw/2026-12 doc/benchmark/data/2026-12/summary.json
//
// Layout of the raw directory (see its README.md):
//   <window>/hostrun/<scenario>.json   one load-test result per scenario (host-run.sh)
//   <window>/idle/idle-run<N>.tsv      idle samples
//   <window>/fastudp-bench.txt         go test -bench output
//   lan/<scenario>.json                the same scenarios with the generator on another machine
//   setup-timing.tsv                   fresh-install phases
// Windows are the directories named w1, w2, ... ; each holds one run of every scenario.
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

const [rawDir, outFile, metaFile] = process.argv.slice(2);
if (!rawDir || !outFile) {
  console.error('usage: summarize.mjs RAW_DIR OUT_JSON [META_JSON]');
  process.exit(2);
}

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const n = s.length;
  return n === 0 ? null : n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const round = (x, d = 3) => (x === null || x === undefined ? null : Math.round(x * 10 ** d) / 10 ** d);
const stat = (a, d = 3) => {
  const v = a.filter((x) => typeof x === 'number' && Number.isFinite(x));
  return v.length === 0
    ? null
    : { n: v.length, median: round(median(v), d), min: round(Math.min(...v), d), max: round(Math.max(...v), d), values: v.map((x) => round(x, d)) };
};
const readJSON = (f) => JSON.parse(readFileSync(f, 'utf8'));
const dirs = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []);

// One run of a chat scenario or a voice scenario, reduced to the figures the page uses.
function chatRun(r) {
  const m = r.messages;
  return {
    sessions: r.sessions.connected_peak,
    cpu: r.server.cpu_cores_hold,
    rss_mb: r.server.rss_peak_mb,
    heap_mb: r.server.heap_peak_mb,
    p50: m.latency.p50_ms,
    p95: m.latency.p95_ms,
    p99: m.latency.p99_ms,
    max: m.latency.max_ms,
    loss_pct: Math.max(m.loss_pct, r.edits.loss_pct, r.reactions.loss_pct),
    deliveries: m.delivered,
    generator_cpu: r.generator_cpu_cores,
    ok: r.ok,
  };
}
function voiceRun(r) {
  const media = r.media ?? {};
  const ps = r.packet_stages ?? {};
  return {
    members: r.members,
    cpu: r.server.cpu_cores_hold,
    rss_mb: r.server.rss_peak_mb,
    heap_mb: r.server.heap_peak_mb,
    screen_loss_pct: media.screen?.loss_pct ?? null,
    camera_loss_pct: media.camera?.loss_pct ?? null,
    audio_loss_pct: media.audio?.loss_pct ?? null,
    screen_kbps: media.screen?.kbps_per_member_avg ?? null,
    members_frozen: Object.values(media).reduce((a, c) => a + (c.members_frozen ?? 0), 0),
    first_video_p50: r.first_video_ms_p50,
    first_video_p95: r.first_video_ms_p95,
    flaps: r.flaps,
    never_connected: r.never_connected,
    egress_packets: ps.sfu_egress ?? null,
    window_s: ps.window_s ?? null,
    egress_missing_pct: ps.egress_missing_pct ?? null,
    ingress_missing_pct: ps.ingress_missing_pct ?? null,
    egress_bytes: r.server.counter_deltas?.mnema_sfu_egress_bytes_total ?? null,
    transit_p50: r.sfu_transit?.p50_ms ?? null,
    transit_p95: r.sfu_transit?.p95_ms ?? null,
    transit_p99: r.sfu_transit?.p99_ms ?? null,
    transit_samples: r.sfu_transit?.samples ?? null,
    generator_cpu: r.generator_cpu_cores,
    ok: r.ok,
  };
}

function collect(dirOfJson) {
  const out = {};
  for (const f of existsSync(dirOfJson) ? readdirSync(dirOfJson) : []) {
    if (!f.endsWith('.json') || f === 'summary.json') continue;
    const name = f.replace(/\.json$/, '');
    const r = readJSON(join(dirOfJson, f));
    (out[name] ??= []).push(name.startsWith('chat') ? chatRun(r) : voiceRun(r));
  }
  return out;
}

function aggregate(runs) {
  const keys = Object.keys(runs[0]).filter((k) => typeof runs[0][k] === 'number' || runs[0][k] === null);
  const o = { runs: runs.length };
  for (const k of keys) o[k] = stat(runs.map((r) => r[k]), k.endsWith('_pct') ? 4 : 3);
  o.all_ok = runs.every((r) => r.ok);
  return o;
}

const summary = { series: rawDir, meta: metaFile ? readJSON(metaFile) : {}, scenarios: {}, lan: {}, idle: null, sendcost: null, setup: null };

// Same-host runs: every window's hostrun directory is one run.
const perScenario = {};
for (const w of dirs(rawDir).filter((d) => /^w\d+$/.test(d)).sort()) {
  const c = collect(join(rawDir, w, 'hostrun'));
  for (const [name, runs] of Object.entries(c)) (perScenario[name] ??= []).push(...runs.map((r) => ({ ...r, window: w })));
}
for (const [name, runs] of Object.entries(perScenario)) summary.scenarios[name] = { ...aggregate(runs), per_run: runs };

// A window that started without restarting the application (w2-no-restart) shows memory left over from the
// window before it, so none of its memory figures is used. Its other figures are real: only the packet delay,
// which only the later windows measured, takes it in as a further run.
for (const w of dirs(rawDir).filter((d) => /^w\d+-no-restart$/.test(d)).sort()) {
  for (const [name, runs] of Object.entries(collect(join(rawDir, w, 'hostrun')))) {
    const sc = summary.scenarios[name];
    if (!sc || !runs[0] || runs[0].transit_p50 === null) continue;
    sc.per_run.push({ ...runs[0], window: w, rss_mb: null, heap_mb: null });
    for (const k of ['transit_p50', 'transit_p95', 'transit_p99', 'transit_samples'])
      sc[k] = stat(sc.per_run.map((r) => r[k]), 3);
    sc.transit_windows = sc.per_run.filter((r) => r.transit_p50 !== null).map((r) => r.window);
  }
}

// Generator on another machine.
for (const w of dirs(join(rawDir, 'lan'))) {
  const c = collect(join(rawDir, 'lan', w, 'hostrun'));
  for (const [name, runs] of Object.entries(c)) (summary.lan[name] ??= []).push(...runs);
}
for (const name of Object.keys(summary.lan)) summary.lan[name] = { ...aggregate(summary.lan[name]), per_run: summary.lan[name] };

// One screen of 640x360 at 20 fps (320 kbit/s) watched by 99 members, three runs (small/run<N>/).
const smallDir = join(rawDir, 'small');
if (existsSync(smallDir)) {
  const runs = [];
  for (const d of readdirSync(smallDir).filter((x) => /^run\d+$/.test(x)).sort()) {
    const f = readdirSync(join(smallDir, d)).find((x) => /^voice.*\.json$/.test(x) && x !== 'summary.json');
    if (f) runs.push({ ...voiceRun(readJSON(join(smallDir, d, f))), window: d });
  }
  if (runs.length) summary.small = { ...aggregate(runs), per_run: runs };
}

// Real browsers (browsers/<run>/): the report lines of loadtest/run.sh and the server's CPU over the hold phase from the side sampler.
const brDir = join(rawDir, 'browsers');
if (existsSync(brDir)) {
  summary.browsers = {};
  const ts = (t) => Date.parse(t) / 1000;
  for (const d of dirs(brDir).sort()) {
    const dir = join(brDir, d);
    const log = existsSync(join(dir, 'run.log')) ? readFileSync(join(dir, 'run.log'), 'utf8') : '';
    const m = log.match(/^browsers\s+(\d+) watching: join p50\/p95 (\d+)\/(\d+) ms, first frame after watch p50\/p95 (\d+)\/(\d+) ms, final (\{.*\})/m);
    const v = log.match(/^viewers\s+(\d+) lightweight: never connected (\d+), no video (\d+), flaps (\d+).*?connect p50\/p95 (\d+)\/(\d+) ms, first video p50\/p95 (\d+)\/(\d+) ms, max gap (\d+) ms, (\d+) kbit\/s each/m);
    const fin = m ? JSON.parse(m[6]) : null;
    const rec = {
      browser_viewers: m ? Number(m[1]) : null,
      lightweight_viewers: v ? Number(v[1]) : 0,
      ok: /^OK: all thresholds met/m.test(log),
      failure: (log.match(/^FAILED \(\d+\):\n((?:  - .*\n?)+)/m) ?? [])[1]?.trim().split('\n').map((x) => x.replace(/^  - /, '').slice(0, 200)) ?? null,
      join_ms_p50: m ? Number(m[2]) : null, join_ms_p95: m ? Number(m[3]) : null,
      first_frame_ms_p50: m ? Number(m[4]) : null, first_frame_ms_p95: m ? Number(m[5]) : null,
      connected_at_end: fin?.connected ?? null, decoding_at_end: fin?.decoding ?? null, avg_fps_at_end: fin?.avgFps ?? null, generator_host_load_at_end: fin?.hostLoad ?? null,
      lightweight: v ? { never_connected: Number(v[2]), no_video: Number(v[3]), flaps: Number(v[4]), connect_ms_p50: Number(v[5]), first_video_ms_p50: Number(v[7]), first_video_ms_p95: Number(v[8]), kbps_each: Number(v[10]) } : null,
    };
    const hw = existsSync(join(dir, 'hold-window.tsv')) ? Object.fromEntries(readFileSync(join(dir, 'hold-window.tsv'), 'utf8').trim().split('\n').map((l) => l.split('\t'))) : null;
    if (hw && existsSync(join(dir, 'server-samples.tsv'))) {
      const rows = readFileSync(join(dir, 'server-samples.tsv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t')).filter((r) => r[1]).map((r) => [ts(r[0]), Number(r[1]), Number(r[2])]);
      const hold = rows.filter((r) => r[0] >= ts(hw.hold_start) && r[0] <= ts(hw.hold_end));
      if (hold.length > 2) {
        rec.server_cpu_hold = round((hold.at(-1)[1] - hold[0][1]) / (hold.at(-1)[0] - hold[0][0]), 3);
        rec.server_rss_hold_max_mb = round(Math.max(...hold.map((r) => r[2])) / 1e6, 0);
      }
    }
    summary.browsers[d] = rec;
  }
}

// Idle: per run the median of the samples after the warm-up (the tsv holds only those).
const idle = [];
for (const w of dirs(rawDir).filter((d) => /^w\d+$/.test(d)).sort()) {
  const d = join(rawDir, w, 'idle');
  for (const f of existsSync(d) ? readdirSync(d).sort() : []) {
    if (!f.endsWith('.tsv')) continue;
    const rows = readFileSync(join(d, f), 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
    if (rows.length < 10) continue;
    const col = (i) => rows.map((r) => Number(r[i]));
    const rss = col(1).map((x) => x / 1e6);
    const heap = col(2).map((x) => x / 1e6);
    const cpu = col(3);
    const t = rows.map((r) => Date.parse(r[0]) / 1000);
    idle.push({
      window: w, file: f, samples: rows.length, seconds: round(t.at(-1) - t[0], 0),
      rss_mb_median: round(median(rss), 1), rss_mb_max: round(Math.max(...rss), 1),
      heap_mb_median: round(median(heap), 1),
      cgroup_mb_median: round(median(col(5).filter(Number.isFinite)) / 1e6, 1),
      cpu_cores: round((cpu.at(-1) - cpu[0]) / (t.at(-1) - t[0]), 4),
      goroutines: median(col(4)),
    });
  }
}
if (idle.length) {
  summary.idle = {
    runs: idle.length,
    rss_mb: stat(idle.map((r) => r.rss_mb_median), 1), rss_mb_max: stat(idle.map((r) => r.rss_mb_max), 1),
    heap_mb: stat(idle.map((r) => r.heap_mb_median), 1), cgroup_mb: stat(idle.map((r) => r.cgroup_mb_median), 1),
    cpu_cores: stat(idle.map((r) => r.cpu_cores), 4), per_run: idle,
  };
}

// Send cost: go test -bench lines "BenchmarkParallelSend/direct-4   123   2345 ns/op ..."
const sc = {};
for (const w of dirs(rawDir).filter((d) => /^w\d+(-no-restart)?$/.test(d)).sort()) {
  const f = join(rawDir, w, 'fastudp-bench.txt');
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^BenchmarkParallelSend\/(runtime|direct)(?:-(\d+))?\s+\d+\s+([\d.]+) ns\/op/);
    if (m) ((sc[m[1]] ??= {})[m[2] ?? '1'] ??= []).push(Number(m[3]));
  }
}
if (Object.keys(sc).length) {
  summary.sendcost = {};
  for (const [mode, byCpu] of Object.entries(sc)) {
    summary.sendcost[mode] = {};
    for (const [cpus, v] of Object.entries(byCpu)) {
      const s = stat(v, 0);
      summary.sendcost[mode][cpus] = { ...s, packets_per_s_median: Math.round(1e9 / s.median) };
    }
  }
}

// Setup timing: tsv "run  phase  ms"
const sf = join(rawDir, 'setup-timing.tsv');
if (existsSync(sf)) {
  const rows = readFileSync(sf, 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
  const phases = {};
  const cold = {};
  // Run 0 is the first, manual run, which had to pull an image; runs 1 and up are the scripted ones, images on the host.
  for (const [run, phase, ms, note] of rows) {
    if (run === '0') cold[phase] = Number(ms);
    else (phases[phase] ??= []).push({ run, ms: Number(ms), note });
  }
  summary.setup = { phases: Object.fromEntries(Object.entries(phases).map(([p, v]) => [p, { ...stat(v.map((x) => x.ms), 0), values_by_run: v }])), first_manual_run_ms: cold };
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n');
console.log(`wrote ${outFile}: ${Object.keys(summary.scenarios).join(', ')}`);
