#!/usr/bin/env node
// Prints the markdown tables of doc/benchmark.md's 3.3.20 section from the summary (summarize.mjs),
// so no figure is copied by hand.   node scripts/benchmark/tables.mjs doc/benchmark/data/2026-12/summary.json
import { readFileSync, writeFileSync } from 'node:fs';
// With --inject FILE the tables replace what stands between <!-- bench:NAME --> and <!-- /bench:NAME --> in FILE.
const args = process.argv.slice(2);
const injectAt = args.indexOf('--inject');
const injectFile = injectAt >= 0 ? args.splice(injectAt, 2)[1] : null;
const S = JSON.parse(readFileSync(args[0], 'utf8'));
const f = (v, d = 2) => (v === null || v === undefined ? 'n/a' : Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
// "median (min to max)"
const r = (st, d = 2, unit = '') => (st ? (f(st.min, d) === f(st.max, d) ? `${f(st.median, d)}${unit}` : `${f(st.median, d)}${unit} (${f(st.min, d)} to ${f(st.max, d)})`) : 'n/a');
const sections = {};
let out = [];
const sec = (t) => { out = []; sections[t] = out; };

sec('chat');
out.push('| Sessions | Runs | Server CPU, cores | Memory, MB (peak resident) | Messages p50, ms | p95, ms | p99, ms | Loss | Generator CPU, cores |');
out.push('|---|---:|---:|---:|---:|---:|---:|---|---:|');
for (const n of ['chat100', 'chat300', 'chat1000']) {
  const c = S.scenarios[n];
  if (!c) continue;
  out.push(`| ${f(c.sessions.median, 0)} | ${c.runs} | ${r(c.cpu)} | ${r(c.rss_mb, 0)} | ${r(c.p50, 0)} | ${r(c.p95, 0)} | ${r(c.p99, 0)} | ${c.loss_pct.max === 0 ? '0 %' : `up to ${f(c.loss_pct.max, 3)} %`} | ${r(c.generator_cpu)} |`);
}
sec('voice');
out.push('| Shape (100 members) | Runs | Server CPU, cores | Memory, MB (peak resident) | Screen loss | Camera loss | Audio loss | Members with a freeze | First video p50 / p95, ms | Egress packets in the window |');
out.push('|---|---:|---:|---:|---:|---:|---:|---:|---|---:|');
const vlabel = { voice: 'one screen, 99 watching, direct', relay: 'screen and 3 speakers, all through the relay', mixed: 'screen, 10 cameras, 3 speakers' };
for (const n of ['voice', 'relay', 'mixed']) {
  const c = S.scenarios[n];
  if (!c) continue;
  const loss = (k) => (c[k] ? (c[k].max === 0 ? '0 %' : `${f(c[k].median, 2)} % (up to ${f(c[k].max, 2)})`) : 'n/a');
  out.push(`| ${vlabel[n]} | ${c.runs} | ${r(c.cpu)} | ${r(c.rss_mb, 0)} | ${loss('screen_loss_pct')} | ${loss('camera_loss_pct')} | ${loss('audio_loss_pct')} | ${r(c.members_frozen, 0)} | ${f(c.first_video_p50.median, 0)} / ${f(c.first_video_p95.median, 0)} | ${f(c.egress_packets?.median / 1e6, 2)} M |`);
}
sec('transit');
out.push('| Shape | Runs with the mark | p50, ms | p95, ms | p99, ms |');
out.push('|---|---:|---:|---:|---:|');
for (const n of ['voice', 'relay', 'mixed']) {
  const c = S.scenarios[n];
  if (!c?.transit_p50) continue;
  out.push(`| ${vlabel[n]} | ${c.transit_p50.n} | ${r(c.transit_p50, 1)} | ${r(c.transit_p95, 1)} | ${r(c.transit_p99, 1)} |`);
}
if (S.idle) {
  sec('idle');
  const i = S.idle;
  out.push('| Runs | Resident memory, MB | Go heap in use, MB | cgroup memory, MB | CPU, cores |');
  out.push('|---:|---:|---:|---:|---:|');
  out.push(`| ${i.runs} | ${r(i.rss_mb, 1)} | ${r(i.heap_mb, 1)} | ${r(i.cgroup_mb, 1)} | ${r(i.cpu_cores, 4)} |`);
}
if (S.sendcost) {
  sec('sendcost');
  out.push('| Write path | Goroutines | Time per send (median of runs), µs | Packets per second |');
  out.push('|---|---:|---:|---:|');
  for (const m of ['runtime', 'direct'])
    for (const [c, v] of Object.entries(S.sendcost[m] ?? {})) out.push(`| ${m === 'runtime' ? "Go's default (one send at a time)" : "server's direct path"} | ${c} | ${f(v.median / 1000, 2)} (${f(v.min / 1000, 2)} to ${f(v.max / 1000, 2)}, ${v.n} runs) | ${f(v.packets_per_s_median, 0)} |`);
}
if (S.setup) {
  sec('setup');
  out.push('| Phase | Median, s | Range, s | Runs |');
  out.push('|---|---:|---|---:|');
  const lab = { setup: 'Setup assistant (`docker run ... setup`)', pull: '`docker compose pull`', up: '`docker compose up -d --wait`', login: 'First sign-in (API)' };
  let tot = 0;
  for (const [k, v] of Object.entries(S.setup.phases)) {
    tot += v.median;
    out.push(`| ${lab[k] ?? k} | ${f(v.median / 1000, 1)} | ${f(v.min / 1000, 1)} to ${f(v.max / 1000, 1)} | ${v.n} |`);
  }
  out.push(`| Total of the medians | ${f(tot / 1000, 1)} | | |`);
}
if (injectFile) {
  let doc = readFileSync(injectFile, 'utf8');
  for (const [name, lines] of Object.entries(sections)) {
    const re = new RegExp(`(<!-- bench:${name} -->\\n)[\\s\\S]*?(<!-- /bench:${name} -->)`);
    if (!re.test(doc)) { console.error(`no marker bench:${name} in ${injectFile}`); continue; }
    doc = doc.replace(re, (_, a, b) => a + lines.join('\n') + '\n' + b);
  }
  writeFileSync(injectFile, doc);
} else {
  for (const [name, lines] of Object.entries(sections)) console.log(`\n<!-- bench:${name} -->\n${lines.join('\n')}\n<!-- /bench:${name} -->`);
}
